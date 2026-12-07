import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadState, refreshState, getState, guildConfig, persist } from "./discord-bot/storage.mjs";
import { createDiscordBot } from "./discord-bot/bot-core.mjs";
import { bearerOrSession, oauthEnabled, oauthStart, oauthCallback, canManageGuild } from "./discord-bot/dashboard-auth.mjs";

const port = Number(process.env.PORT || 3000);
const root = path.join(process.cwd(), "public");
const token = String(process.env.DISCORD_TOKEN || "").trim();
const state = {
  bot: { ready: false, status: token ? "starting" : "token-required", username: null, guilds: 0 },
  startedAt: Date.now(),
};

await loadState();
let bot;

function updateBotStatus(status) {
  state.bot = { ...state.bot, ...status };
  const shared = getState();
  shared.telemetry = {
    ...(shared.telemetry || {}),
    botStatus: state.bot.status,
    botLatencyMs: bot?.client?.ws?.ping ?? 0,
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
  state.bot = { ready: false, status: "preview-mode", username: null, guilds: 0 };
} else {
  void startDiscordClient().catch(error => updateBotStatus({ status: "error", lastError: error?.message || "Discord login failed." }));
}

function send(response, status, body, type = "application/json", extra = {}) {
  response.writeHead(status, { "content-type": type, "cache-control": "no-store", ...extra });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function jsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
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
  if (identity) return identity;
  return !write && !process.env.DASHBOARD_TOKEN && !oauthEnabled ? { type: "preview" } : null;
}

const guildMatch = pathname => /^\/api\/guilds\/([^/]+)\/config$/u.exec(pathname);

async function staticFile(file, type, response) {
  return send(response, 200, await readFile(path.join(root, file), "utf8"), type);
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    if (url.pathname === "/health") {
      return send(response, 200, {
        ready: true,
        bot: state.bot,
        uptimeS: Math.round((Date.now() - state.startedAt) / 1000),
      });
    }

    if (url.pathname === "/auth/discord" && request.method === "GET") {
      if (!oauthEnabled) return send(response, 503, { error: "OAuth not configured" });
      const oauth = oauthStart();
      return response.writeHead(302, {
        location: oauth.url,
        "set-cookie": `sk_oauth_state=${oauth.state}; HttpOnly; SameSite=None; Secure; Path=/; Max-Age=600`,
      }).end();
    }

    if (url.pathname === "/auth/discord/callback" && request.method === "GET") {
      try {
        const result = await oauthCallback(url.searchParams.get("code"), url.searchParams.get("state") || cookie(request, "sk_oauth_state"));
        return response.writeHead(302, {
          location: "/",
          "set-cookie": `sk_session=${result.sessionId}; HttpOnly; SameSite=None; Secure; Path=/; Max-Age=86400`,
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
          ...getState(),
          bot: state.bot,
          oauthEnabled,
        });
      }

      if (url.pathname === "/api/guilds" && request.method === "GET") {
        await refreshState();
        return send(response, 200, Object.values(getState().guilds));
      }

      const match = guildMatch(url.pathname);
      if (match && request.method === "PATCH") {
        if (!canManageGuild(identity, match[1])) return send(response, 403, { error: "guild_moderator_required" });
        await refreshState();
        const patch = await jsonBody(request) || {};
        const config = guildConfig(match[1]);
        for (const key of ["prefix", "modRoles", "logChannels", "aliases", "commands", "dmPunishments", "newGameDetect"]) {
          if (patch[key] !== undefined) config[key] = patch[key];
        }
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
    // Avoid returning provider responses or environment values that may contain secrets.
    return send(response, 503, { error: "service_unavailable", message: error?.message || "The request could not be completed." });
  }
});

server.listen(port, "0.0.0.0", () => console.log(`SK Moderator dashboard on :${port}`));

async function shutdown() {
  await stopDiscordClient("shutdown");
  server.close(() => process.exit(0));
}
process.once("SIGTERM", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });
