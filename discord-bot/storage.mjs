import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { recordTiming, incrementCounter } from "./performance.mjs";
import { isValidTrackerName } from "./tracker-core.mjs";

const dataRoot = process.env.BOT_DATA_DIR || path.join(process.cwd(), "data");
const stateFile = path.join(dataRoot, "state.json");
const defaults = {
  guilds: {
    demo: {
      id: "demo",
      name: "SK Preview Server",
      prefix: "!",
      modRoles: [],
      adminRoles: [],
      protectedRoleIds: [],
      duelAccess: { users: [], roles: [] },
      logChannels: { all: "mod-logs", avatars: "avatar-logs", members: "member-logs", messages: "message-logs", moderation: "mod-logs", announcements: "mod-logs", duel: "mod-logs", tracking: "mod-logs" },
      tracking: { defaultChannelId: "1580179966505787404" },
      aliases: { ban: ["حظر"], clear: ["مسح"], mute: ["اسكات"] },
      commands: {},
      dmPunishments: true,
      newGameDetect: { enabled: true, channelId: "game-links", mention: "@here" },
    },
  },
  trackers: [{ id: "preview-1", guildId: "demo", playerName: "Abdelalim", forever: true, remaining: null, requesterId: "preview", channelId: "game-links", status: "Watching / Offline" }],
  logs: [],
  telemetry: { skRooms: 3, skLastSync: new Date().toISOString() },
  rooms: [
    { id: "room-7F2A", mode: "Survival", region: "EU", count: 7, link: "https://sk-serverlist.pages.dev/room/room-7F2A" },
    { id: "room-A19C", mode: "Team Mode", region: "NA", count: 12, link: "https://sk-serverlist.pages.dev/room/room-A19C" },
    { id: "room-C042", mode: "Deathmatch", region: "AS", count: 4, link: "https://sk-serverlist.pages.dev/room/room-C042" },
  ],
};
let state = structuredClone(defaults);
let pending = Promise.resolve();

function normalizeGuild(id, saved = {}) {
  const base = structuredClone(defaults.guilds.demo);
  return {
    ...base,
    ...saved,
    id,
    name: saved.name || id,
    modRoles: Array.isArray(saved.modRoles) ? saved.modRoles : [],
    adminRoles: Array.isArray(saved.adminRoles) ? saved.adminRoles : [],
    protectedRoleIds: Array.isArray(saved.protectedRoleIds) ? saved.protectedRoleIds : [],
    duelAccess: {
      users: Array.isArray(saved.duelAccess?.users) ? saved.duelAccess.users : [],
      roles: Array.isArray(saved.duelAccess?.roles) ? saved.duelAccess.roles : [],
    },
    logChannels: { ...base.logChannels, ...(saved.logChannels || {}) },
    tracking: { ...base.tracking, ...(saved.tracking || {}) },
    aliases: { ...base.aliases, ...(saved.aliases || {}) },
    commands: saved.commands && typeof saved.commands === "object" ? saved.commands : {},
    newGameDetect: { ...base.newGameDetect, ...(saved.newGameDetect || {}) },
    warnings: saved.warnings && typeof saved.warnings === "object" ? saved.warnings : {},
  };
}

function mergeState(saved) {
  const sourceGuilds = saved.guilds && typeof saved.guilds === "object" ? saved.guilds : defaults.guilds;
  const telemetry = { ...structuredClone(defaults.telemetry), ...(saved.telemetry || {}) };
  delete telemetry.botLatencyMs;
  return {
    ...structuredClone(defaults),
    ...saved,
    guilds: Object.fromEntries(Object.entries(sourceGuilds).map(([id, guild]) => [id, normalizeGuild(id, guild)])),
    trackers: Array.isArray(saved.trackers) ? saved.trackers.filter(item => item && typeof item === "object" && isValidTrackerName(item.playerName)) : structuredClone(defaults.trackers),
    logs: Array.isArray(saved.logs) ? saved.logs : [],
    rooms: Array.isArray(saved.rooms) ? saved.rooms : structuredClone(defaults.rooms),
    telemetry,
  };
}

export async function loadState() {
  const startedAt = performance.now();
  await mkdir(dataRoot, { recursive: true });
  try {
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      const merged = mergeState(saved);
      const removedMalformedTrackers = Array.isArray(saved.trackers) && merged.trackers.length !== saved.trackers.length;
      state = merged;
      if (removedMalformedTrackers) {
        const validTrackerIds = new Set(state.trackers.map(item => item.id).filter(Boolean));
        if (state.trackerSessions && typeof state.trackerSessions === "object") {
          state.trackerSessions = Object.fromEntries(Object.entries(state.trackerSessions).filter(([, session]) => validTrackerIds.has(session?.trackerId)));
        }
        await persist();
      }
    }
  } catch (error) {
    if (error?.code !== "ENOENT") incrementCounter("storage.load_errors");
    await persist();
  } finally {
    recordTiming("storage.load", performance.now() - startedAt);
  }
  return state;
}

export async function refreshState() {
  return state;
}

export function getState() {
  return state;
}

export function guildConfig(id) {
  if (!state.guilds[id]) state.guilds[id] = normalizeGuild(id, { name: id });
  else state.guilds[id] = normalizeGuild(id, state.guilds[id]);
  return state.guilds[id];
}

export async function persist() {
  const queuedAt = performance.now();
  try {
    await mkdir(dataRoot, { recursive: true });
    const operation = pending.catch(() => {}).then(async () => {
      const temporaryFile = `${stateFile}.tmp`;
      await writeFile(temporaryFile, JSON.stringify(state, null, 2), "utf8");
      await rename(temporaryFile, stateFile);
    });
    pending = operation;
    await operation;
    recordTiming("storage.persist", performance.now() - queuedAt);
  } catch (error) {
    incrementCounter("storage.persist_errors");
    throw error;
  }
}

export function addLog(entry) {
  state.logs.unshift({ ...entry, at: new Date().toISOString() });
  state.logs = state.logs.slice(0, 500);
  void persist().catch(error => console.error("[SK Storage] Could not persist audit log:", error));
}

export { dataRoot };
