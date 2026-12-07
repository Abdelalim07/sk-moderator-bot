import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { readSharedState, redisConfigured, writeSharedState } from "./redis-rest.mjs";

const dataRoot = process.env.BOT_DATA_DIR || path.join(process.cwd(), "data");
const stateFile = path.join(dataRoot, "state.json");
const sharedStateKey = process.env.FAILOVER_STATE_KEY || "sk-moderator:state:v1";
const defaults = {
  guilds: {
    demo: {
      id: "demo",
      name: "SK Preview Server",
      prefix: "!",
      modRoles: [],
      logChannels: { all: "mod-logs", avatars: "avatar-logs", members: "member-logs", messages: "message-logs" },
      aliases: { ban: ["حظر"], clear: ["مسح"], mute: ["اسكات"] },
      commands: {},
      dmPunishments: true,
      newGameDetect: { enabled: true, channelId: "game-links", mention: "@here" },
    },
  },
  trackers: [{ id: "preview-1", guildId: "demo", playerName: "Abdelalim", forever: true, remaining: null, requesterId: "preview", channelId: "game-links", status: "Watching / Offline" }],
  logs: [],
  telemetry: { skRooms: 3, skLastSync: new Date().toISOString(), activeHost: process.env.HOST_ID || "cloud-preview", standbyHost: "not configured", botLatencyMs: 42 },
  rooms: [
    { id: "room-7F2A", mode: "Survival", region: "EU", count: 7, link: "https://sk-serverlist.pages.dev/room/room-7F2A" },
    { id: "room-A19C", mode: "Team Mode", region: "NA", count: 12, link: "https://sk-serverlist.pages.dev/room/room-A19C" },
    { id: "room-C042", mode: "Deathmatch", region: "AS", count: 4, link: "https://sk-serverlist.pages.dev/room/room-C042" },
  ],
};
let state = structuredClone(defaults);
let pending = Promise.resolve();

function mergeState(saved) {
  return {
    ...structuredClone(defaults),
    ...saved,
    guilds: saved.guilds && typeof saved.guilds === "object" ? saved.guilds : structuredClone(defaults.guilds),
    telemetry: { ...structuredClone(defaults.telemetry), ...(saved.telemetry || {}) },
  };
}

export async function loadState() {
  await mkdir(dataRoot, { recursive: true });
  if (redisConfigured()) {
    const shared = await readSharedState(sharedStateKey);
    if (shared && typeof shared === "object" && !Array.isArray(shared)) state = mergeState(shared);
    else await writeSharedState(state, sharedStateKey);
    return state;
  }
  try {
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) state = mergeState(saved);
  } catch {
    await persist();
  }
  return state;
}

export async function refreshState() {
  if (!redisConfigured()) return state;
  const shared = await readSharedState(sharedStateKey);
  if (shared && typeof shared === "object" && !Array.isArray(shared)) state = mergeState(shared);
  return state;
}

export function getState() {
  return state;
}

export function guildConfig(id) {
  state.guilds[id] ??= {
    id,
    name: id,
    prefix: "!",
    modRoles: [],
    logChannels: {},
    aliases: {},
    commands: {},
    dmPunishments: true,
  };
  return state.guilds[id];
}

export async function persist() {
  await mkdir(dataRoot, { recursive: true });
  pending = pending.then(async () => {
    if (redisConfigured()) await writeSharedState(state, sharedStateKey);
    else await writeFile(stateFile, JSON.stringify(state, null, 2), "utf8");
  });
  return pending;
}

export function addLog(entry) {
  state.logs.unshift({ ...entry, at: new Date().toISOString() });
  state.logs = state.logs.slice(0, 500);
  void persist();
}

export { dataRoot };
