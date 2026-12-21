import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";

// Load Wispbyte's protected .env file before importing modules that read config at startup.
try {
  process.loadEnvFile();
} catch (error) {
  if (error?.code !== "ENOENT") {
    console.error("[SK Config] Failed to load .env:", error?.message || "Unknown error");
  }
}

// Dynamic imports ensure module-level configuration sees values loaded from .env.
const { ChannelType, PermissionFlagsBits } = await import("discord.js");
const { loadState, refreshState, getState, guildConfig, persist } = await import("./discord-bot/storage.mjs");
const { createDiscordBot } = await import("./discord-bot/bot-core.mjs");
const { performanceSnapshot, stopPerformanceMonitoring } = await import("./discord-bot/performance.mjs");
const { buildHealthResponse, resolveReleaseCommitSha } = await import("./discord-bot/health.mjs");
const { bearerOrSession, oauthEnabled, oauthStart, oauthCallback, canManageGuild } = await import("./discord-bot/dashboard-auth.mjs");

const port = Number(process.env.SERVER_PORT || process.env.PORT || 3000);
const root = path.join(process.cwd(), "public");
const DEFAULT_TRACKING_CHANNEL_ID = "1580179966505787404";
const token = String(process.env.DISCORD_TOKEN || "").trim();
const aiEnabled = String(process.env.SK_AI_ENABLED || '').toLowerCase() === 'true';
const state = {
  bot: { ready: false, status: token ? "starting" : "token-required", username: null, guilds: 0 },
  aiState: { enabled: aiEnabled, status: aiEnabled ? (token ? 'starting' : 'waiting-for-discord') : 'disabled' },
  startedAt: Date.now(),
};

await loadState();
let bot;

function updateBotStatus(status) {
  const { aiState, ...botStatus } = status || {};
  state.bot = { ...state.bot, ...botStatus };
  if (aiState && typeof aiState === 'object') state.aiState = { ...state.aiState, ...aiState };
  const shared = getState();
  shared.telemetry = {
    ...(shared.telemetry || {}),
    botStatus: state.bot.status,
  };
}

async function startDiscordClient() {
  if (!token) throw new Error("DISCORD_TOKEN is not configured.");
  state.bot = { ready: false, status: "connecting", username: null, guilds: 0 };
  const instance = createDiscordBot({ onStatus: updateBotStatus });
  bot = instance;
  try {
    await instance.login(token);
  } catch (error) {
    try { await instance.destroy(); } catch {}
    if (bot === instance) bot = undefined;
    throw error;
  }
}

async function stopDiscordClient(reason = "standby") {
  const instance = bot;
  bot = undefined;
  if (instance) {
    try { await instance.destroy(); } catch {}
  }
  state.bot = { ready: false, status: reason === "shutdown" ? "stopped" : "standby", username: null, guilds: 0 };
}

if (!token) {
  console.error("[SK Discord] DISCORD_TOKEN is missing. Set it in Wispbyte Startup → Environment Variables or in the server root .env file.");
  state.bot = { ready: false, status: "preview-mode", username: null, guilds: 0 };
} else {
  void startDiscordClient().catch(error => {
    console.error("[SK Discord] Startup/login failed:", error?.code || "UNKNOWN", error?.message || "Discord login failed.");
    updateBotStatus({
      status: "error",
      lastError: error?.message || "Discord login failed.",
      aiState: { enabled: aiEnabled, status: aiEnabled ? 'error' : 'disabled', checkedAt: new Date().toISOString(), errorCode: String(error?.code || 'ERR_DISCORD_STARTUP').slice(0, 48) }
    });
  });
}

function send(response, status, body, type = "application/json", extra = {}) {
  response.writeHead(status, { "content-type": type, "cache-control": "no-store", ...extra });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function jsonBody(request, maxBytes = 1_048_576) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
  catch { return null; }
}

function cookie(request, name) {
  return (request.headers.cookie || "")
    .split(";")
    .map(value => value.trim())
    .find(value => value.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

function auth(request, write = false) {
  const identity = bearerOrSession(request);
  if (identity && !(write && identity.type === "status-token")) return identity;
  return !write && !process.env.DASHBOARD_TOKEN && !process.env.STATUS_TOKEN && !oauthEnabled ? { type: "preview" } : null;
}

function visibleState(identity) {
  const snapshot = getState();
  if (identity?.type !== "oauth") return snapshot;
  const guilds = Object.fromEntries(Object.entries(snapshot.guilds || {}).filter(([id]) => canManageGuild(identity, id)));
  const ids = new Set(Object.keys(guilds));
  return {
    ...snapshot,
    guilds,
    trackers: (snapshot.trackers || []).filter(item => ids.has(item.guildId)),
    logs: (snapshot.logs || []).filter(item => !item.guildId || ids.has(item.guildId)),
  };
}

function asObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function cleanString(value, field, max = 100) {
  if (typeof value !== "string" || value.length > max) throw Object.assign(new Error(`Invalid ${field}`), { statusCode: 400 });
  return value.trim();
}
function cleanList(value, field, maxItems = 100, maxLength = 100) {
  if (!Array.isArray(value) || value.length > maxItems) throw Object.assign(new Error(`Invalid ${field}`), { statusCode: 400 });
  return [...new Set(value.map(item => cleanString(String(item), field, maxLength)).filter(Boolean))];
}
function sanitizeConfigPatch(patch) {
  if (!asObject(patch)) throw Object.assign(new Error("Configuration must be an object"), { statusCode: 400 });
  const clean = {};
  if (patch.prefix !== undefined) {
    clean.prefix = cleanString(patch.prefix, "prefix", 3);
    if (!clean.prefix || /\s/u.test(clean.prefix)) throw Object.assign(new Error("Prefix must be 1–3 non-space characters"), { statusCode: 400 });
  }
  if (patch.dmPunishments !== undefined) {
    if (typeof patch.dmPunishments !== "boolean") throw Object.assign(new Error("dmPunishments must be boolean"), { statusCode: 400 });
    clean.dmPunishments = patch.dmPunishments;
  }
  if (patch.modRoles !== undefined) clean.modRoles = cleanList(patch.modRoles, "modRoles");
  if (patch.adminRoles !== undefined) {
    clean.adminRoles = cleanList(patch.adminRoles, "adminRoles", 100, 24);
    if (clean.adminRoles.some(id => !/^\d{17,20}$/u.test(id))) throw Object.assign(new Error("Administrator roles must be valid Discord role IDs"), { statusCode: 400 });
  }
  if (patch.protectedRoleIds !== undefined) {
    clean.protectedRoleIds = cleanList(patch.protectedRoleIds, "protectedRoleIds", 100, 24);
    if (clean.protectedRoleIds.some(id => !/^\d{17,20}$/u.test(id))) throw Object.assign(new Error("Protected roles must be valid Discord role IDs"), { statusCode: 400 });
  }
  if (patch.logChannels !== undefined) {
    if (!asObject(patch.logChannels)) throw Object.assign(new Error("logChannels must be an object"), { statusCode: 400 });
    clean.logChannels = {};
    for (const key of ["all", "avatars", "members", "messages", "moderation", "announcements", "duel", "tracking"]) if (patch.logChannels[key] !== undefined) clean.logChannels[key] = cleanString(patch.logChannels[key], `logChannels.${key}`);
  }
  if (patch.aliases !== undefined) {
    if (!asObject(patch.aliases)) throw Object.assign(new Error("aliases must be an object"), { statusCode: 400 });
    clean.aliases = {};
    for (const [name, values] of Object.entries(patch.aliases)) {
      if (!/^[a-z0-9_-]{1,32}$/iu.test(name)) throw Object.assign(new Error("Invalid alias command"), { statusCode: 400 });
      clean.aliases[name] = cleanList(values, `aliases.${name}`, 25, 32);
    }
  }
  if (patch.commands !== undefined) {
    if (!asObject(patch.commands)) throw Object.assign(new Error("commands must be an object"), { statusCode: 400 });
    clean.commands = {};
    for (const [name, rule] of Object.entries(patch.commands)) {
      if (!/^[a-z0-9_-]{1,32}$/iu.test(name) || !asObject(rule)) throw Object.assign(new Error("Invalid command rule"), { statusCode: 400 });
      const next = {};
      for (const key of ["enabled", "autoDelete", "dm"]) if (rule[key] !== undefined) {
        if (typeof rule[key] !== "boolean") throw Object.assign(new Error(`commands.${name}.${key} must be boolean`), { statusCode: 400 });
        next[key] = rule[key];
      }
      for (const key of ["allowedRoles", "ignoredRoles", "allowedChannels", "ignoredChannels"]) if (rule[key] !== undefined) next[key] = cleanList(rule[key], `commands.${name}.${key}`);
      clean.commands[name] = next;
    }
  }
  if (patch.newGameDetect !== undefined) {
    if (!asObject(patch.newGameDetect)) throw Object.assign(new Error("newGameDetect must be an object"), { statusCode: 400 });
    const next = {};
    if (patch.newGameDetect.enabled !== undefined) {
      if (typeof patch.newGameDetect.enabled !== "boolean") throw Object.assign(new Error("newGameDetect.enabled must be boolean"), { statusCode: 400 });
      next.enabled = patch.newGameDetect.enabled;
    }
    if (patch.newGameDetect.destination !== undefined) {
      next.destination = cleanString(patch.newGameDetect.destination, "newGameDetect.destination", 16).toLowerCase();
      if (!["channel", "dm", "both"].includes(next.destination)) throw Object.assign(new Error("New-game destination must be channel, dm, or both"), { statusCode: 400 });
    }
    if (patch.newGameDetect.channelId !== undefined) {
      next.channelId = cleanString(patch.newGameDetect.channelId, "newGameDetect.channelId", 22);
      if (next.channelId && !/^\d{17,22}$/u.test(next.channelId)) throw Object.assign(new Error("newGameDetect.channelId must be a Discord channel ID"), { statusCode: 400 });
    }
    if (patch.newGameDetect.recipientId !== undefined) {
      next.recipientId = cleanString(patch.newGameDetect.recipientId, "newGameDetect.recipientId", 20);
      if (next.recipientId && !/^\d{17,20}$/u.test(next.recipientId)) throw Object.assign(new Error("newGameDetect.recipientId must be a Discord user ID"), { statusCode: 400 });
    }
    if (patch.newGameDetect.mention !== undefined) {
      next.mention = cleanString(patch.newGameDetect.mention, "newGameDetect.mention", 32);
      if (!["", "@here", "@everyone"].includes(next.mention)) throw Object.assign(new Error("Mention must be blank, @here, or @everyone"), { statusCode: 400 });
    }
    clean.newGameDetect = next;
  }
  if (patch.tracking !== undefined) {
    if (!asObject(patch.tracking)) throw Object.assign(new Error("tracking must be an object"), { statusCode: 400 });
    const next = {};
    if (patch.tracking.defaultChannelId !== undefined) {
      next.defaultChannelId = cleanString(patch.tracking.defaultChannelId, "tracking.defaultChannelId", 22);
      if (next.defaultChannelId && !/^\d{17,22}$/u.test(next.defaultChannelId)) {
        throw Object.assign(new Error("tracking.defaultChannelId must be a Discord channel ID"), { statusCode: 400 });
      }
    }
    clean.tracking = next;
  }
  return clean;
}

const guildMatch = pathname => /^\/api\/guilds\/([^/]+)\/config$/u.exec(pathname);

async function staticFile(file, type, response) {
  return send(response, 200, await readFile(path.join(root, file), "utf8"), type);
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    if (url.pathname === "/health" || url.pathname === "/ready") {
      const health = buildHealthResponse({
        botState: state.bot,
        startedAt: state.startedAt,
        commitSha: resolveReleaseCommitSha(process.env),
        aiState: state.aiState,
      });
      const statusCode = url.pathname === "/ready"
        ? health.readinessStatusCode
        : health.statusCode;
      return send(response, statusCode, health.body);
    }

    if (url.pathname === "/auth/discord" && request.method === "GET") {
      if (!oauthEnabled) return send(response, 503, { error: "OAuth not configured" });
      const oauth = oauthStart();
      return response.writeHead(302, {
        location: oauth.url,
        "set-cookie": `sk_oauth_state=${oauth.state}; HttpOnly; SameSite=Lax; Secure; Path=/; Max-Age=600`,
      }).end();
    }

    if (url.pathname === "/auth/discord/callback" && request.method === "GET") {
      try {
        const result = await oauthCallback(url.searchParams.get("code"), url.searchParams.get("state") || cookie(request, "sk_oauth_state"));
        return response.writeHead(302, {
          location: "/",
          "set-cookie": `sk_session=${result.sessionId}; HttpOnly; SameSite=Lax; Secure; Path=/; Max-Age=86400`,
        }).end();
      } catch (error) {
        return send(response, 502, { error: error.message });
      }
    }

    if (url.pathname.startsWith("/api/")) {
      const write = request.method !== "GET";
      const identity = auth(request, write);
      if (!identity) return send(response, 401, { error: "unauthorized", login: oauthEnabled ? "/auth/discord" : null });

      if (url.pathname === "/api/state" && request.method === "GET") {
        await refreshState();
        return send(response, 200, {
          ...visibleState(identity),
          bot: state.bot,
          performance: performanceSnapshot({ gatewayPingMs: bot?.client?.ws?.ping }),
          oauthEnabled,
        });
      }

      if (url.pathname === "/api/guilds" && request.method === "GET") {
        await refreshState();
        return send(response, 200, Object.values(visibleState(identity).guilds));
      }

      const match = guildMatch(url.pathname);
      if (match && request.method === "PATCH") {
        if (!canManageGuild(identity, match[1])) return send(response, 403, { error: "guild_moderator_required" });
        await refreshState();
        const body = await jsonBody(request);
        if (!body) return send(response, 400, { error: "invalid_json" });
        const patch = sanitizeConfigPatch(body);
        const config = guildConfig(match[1]);
        if (patch.tracking?.defaultChannelId !== undefined) {
          const guild = bot?.client?.guilds?.cache?.get(match[1]);
          if (!guild) return send(response, 503, { error: "bot_not_ready_to_validate_tracking_channel" });
          const candidate = patch.tracking.defaultChannelId || DEFAULT_TRACKING_CHANNEL_ID;
          const channel = await guild.channels.fetch(candidate).catch(() => null);
          const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
          const permissions = channel && botMember ? channel.permissionsFor(botMember) : null;
          const validType = channel && channel.guildId === guild.id &&
            [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type);
          const hasPermissions = permissions?.has([
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.EmbedLinks,
          ]);
          if (!validType || !hasPermissions) {
            return send(response, 400, { error: "tracking_channel_invalid_or_missing_view_send_embed_permissions" });
          }
          patch.tracking.defaultChannelId = candidate;
        }
        for (const key of ["prefix", "modRoles", "adminRoles", "protectedRoleIds", "dmPunishments"]) if (patch[key] !== undefined) config[key] = patch[key];
        if (patch.logChannels) config.logChannels = { ...(config.logChannels || {}), ...patch.logChannels };
        if (patch.aliases) config.aliases = { ...(config.aliases || {}), ...patch.aliases };
        if (patch.commands) {
          config.commands ||= {};
          for (const [name, rule] of Object.entries(patch.commands)) config.commands[name] = { ...(config.commands[name] || {}), ...rule };
        }
        if (patch.newGameDetect) {
          const nextNewGameDetect = { ...(config.newGameDetect || {}), ...patch.newGameDetect };
          const destination = String(nextNewGameDetect.destination || 'channel').toLowerCase();
          const needsChannel = destination === 'channel' || destination === 'both';
          const needsDM = destination === 'dm' || destination === 'both';
          if (nextNewGameDetect.enabled === true && !['channel', 'dm', 'both'].includes(destination)) {
            return send(response, 400, { error: "new_game_destination_invalid" });
          }
          if (nextNewGameDetect.enabled === true && needsChannel && !/^\d{17,22}$/u.test(String(nextNewGameDetect.channelId || ''))) {
            return send(response, 400, { error: "new_game_channel_required" });
          }
          if (nextNewGameDetect.enabled === true && needsDM && !/^\d{17,20}$/u.test(String(nextNewGameDetect.recipientId || ''))) {
            return send(response, 400, { error: "new_game_dm_recipient_required" });
          }
          config.newGameDetect = nextNewGameDetect;
        }
        if (patch.tracking) config.tracking = { ...(config.tracking || {}), ...patch.tracking };
        await persist();
        return send(response, 200, config);
      }

      return send(response, 404, { error: "not_found" });
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return await staticFile("index.html", "text/html; charset=utf-8", response);
    }
    if (url.pathname === "/app.js") return await staticFile("app.js", "text/javascript; charset=utf-8", response);
    if (url.pathname === "/styles.css") return await staticFile("styles.css", "text/css; charset=utf-8", response);
    if (url.pathname === "/manus-routes.json") return await staticFile("manus-routes.json", "application/json", response);
    return send(response, 404, "Not found", "text/plain");
  } catch (error) {
    console.error("[SK Server] Request failed:", error);
    if (!Number.isInteger(error?.statusCode) || error.statusCode >= 500) {
      void bot?.recordRuntimeError(error, "http-server-request");
    }
    return send(response, error?.statusCode || 503, {
      error: error?.statusCode === 413 ? "request_too_large" : error?.statusCode === 400 ? "invalid_request" : "service_unavailable",
    });
  }
});

server.listen(port, "0.0.0.0", () => console.log(`SK Moderator dashboard on :${port}`));

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const closed = new Promise(resolve => server.close(resolve));
  server.closeIdleConnections?.();
  await stopDiscordClient("shutdown");
  await closed;
  stopPerformanceMonitoring();
}
process.once("SIGTERM", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });
