import { mkdir, readFile, writeFile, rename, copyFile, access } from 'node:fs/promises';
import path from 'node:path';
import { recordTiming, incrementCounter } from './performance.mjs';
import { isValidTrackerName } from './tracker-core.mjs';
import { openStateSnapshotStore } from './state-store.mjs';

const dataRoot = process.env.BOT_DATA_DIR || path.join(process.cwd(), 'data');
const stateFile = path.join(dataRoot, 'state.json');
const defaults = {
  guilds: {
    demo: {
      id: 'demo', name: 'SK Preview Server', prefix: '!', modRoles: [], adminRoles: [],
      protectedRoleIds: [], duelAccess: { users: [], roles: [] },
      logChannels: { all: 'mod-logs', avatars: 'avatar-logs', members: 'member-logs', messages: 'message-logs', moderation: 'mod-logs', announcements: 'mod-logs', duel: 'mod-logs', tracking: 'mod-logs' },
      tracking: { defaultChannelId: '1580179966505787404' },
      aliases: { ban: ['حظر'], clear: ['مسح'], mute: ['اسكات'] }, commands: {},
      dmPunishments: true, newGameDetect: { enabled: false, destination: 'channel', channelId: '', recipientId: '', mention: '' }
    }
  },
  trackers: [{ id: 'preview-1', guildId: 'demo', playerName: 'Abdelalim', forever: true, remaining: null, requesterId: 'preview', channelId: 'game-links', status: 'Watching / Offline' }],
  logs: [],
  telemetry: { skRooms: 3, skLastSync: new Date().toISOString() },
  rooms: [
    { id: 'room-7F2A', mode: 'Survival', region: 'EU', count: 7, link: 'https://sk-serverlist.pages.dev/room/room-7F2A' },
    { id: 'room-A19C', mode: 'Team Mode', region: 'NA', count: 12, link: 'https://sk-serverlist.pages.dev/room/room-A19C' },
    { id: 'room-C042', mode: 'Deathmatch', region: 'AS', count: 4, link: 'https://sk-serverlist.pages.dev/room/room-C042' }
  ]
};
let state = structuredClone(defaults);
let stateStore = null;
let pending = Promise.resolve();

function normalizeGuild(id, saved = {}) {
  const base = structuredClone(defaults.guilds.demo);
  const newGameDetect = { ...base.newGameDetect, ...(saved.newGameDetect || {}) };
  if (!['channel', 'dm', 'both'].includes(String(newGameDetect.destination || '').toLowerCase())) newGameDetect.destination = 'channel';
  if (!/^\d{17,22}$/u.test(String(newGameDetect.channelId || ''))) newGameDetect.channelId = '';
  if (!/^\d{17,20}$/u.test(String(newGameDetect.recipientId || ''))) newGameDetect.recipientId = '';
  const needsChannel = newGameDetect.destination === 'channel' || newGameDetect.destination === 'both';
  const needsDM = newGameDetect.destination === 'dm' || newGameDetect.destination === 'both';
  if ((needsChannel && !newGameDetect.channelId) || (needsDM && !newGameDetect.recipientId)) newGameDetect.enabled = false;
  return {
    ...base, ...saved, id, name: saved.name || id,
    modRoles: Array.isArray(saved.modRoles) ? saved.modRoles : [],
    adminRoles: Array.isArray(saved.adminRoles) ? saved.adminRoles : [],
    protectedRoleIds: Array.isArray(saved.protectedRoleIds) ? saved.protectedRoleIds : [],
    duelAccess: {
      users: Array.isArray(saved.duelAccess?.users) ? saved.duelAccess.users : [],
      roles: Array.isArray(saved.duelAccess?.roles) ? saved.duelAccess.roles : []
    },
    logChannels: { ...base.logChannels, ...(saved.logChannels || {}) },
    tracking: { ...base.tracking, ...(saved.tracking || {}) },
    aliases: { ...base.aliases, ...(saved.aliases || {}) },
    commands: saved.commands && typeof saved.commands === 'object' ? saved.commands : {},
    newGameDetect,
    warnings: saved.warnings && typeof saved.warnings === 'object' ? saved.warnings : {}
  };
}

function mergeState(saved) {
  const sourceGuilds = saved.guilds && typeof saved.guilds === 'object' ? saved.guilds : defaults.guilds;
  const telemetry = { ...structuredClone(defaults.telemetry), ...(saved.telemetry || {}) };
  const trackers = Array.isArray(saved.trackers) ? saved.trackers.filter(item => item && typeof item === 'object' && isValidTrackerName(item.playerName)) : structuredClone(defaults.trackers);
  const validTrackerIds = new Set(trackers.map(item => String(item.id || '')).filter(Boolean));
  delete telemetry.botLatencyMs;
  return {
    ...structuredClone(defaults), ...saved,
    guilds: Object.fromEntries(Object.entries(sourceGuilds).map(([id, guild]) => [id, normalizeGuild(id, guild)])),
    trackers,
    trackerSessions: saved.trackerSessions && typeof saved.trackerSessions === 'object' && !Array.isArray(saved.trackerSessions)
      ? Object.fromEntries(Object.entries(saved.trackerSessions).filter(([, session]) => session && validTrackerIds.has(String(session.trackerId))))
      : {},
    logs: Array.isArray(saved.logs) ? saved.logs.slice(0, 500) : [],
    rooms: Array.isArray(saved.rooms) ? saved.rooms : structuredClone(defaults.rooms),
    telemetry
  };
}

async function fileExists(file) {
  try { await access(file); return true; } catch { return false; }
}

async function readLegacyState() {
  const candidates = [stateFile, stateFile + '.bak', stateFile + '.tmp'];
  let corruptPrimary = false;
  let recovered = null;
  for (const candidate of candidates) {
    if (!await fileExists(candidate)) continue;
    try {
      const saved = JSON.parse(await readFile(candidate, 'utf8'));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('State root is not an object.');
      recovered = { saved, source: candidate };
      break;
    } catch {
      if (candidate === stateFile) corruptPrimary = true;
    }
  }
  if (corruptPrimary) {
    const archive = stateFile + '.corrupt-' + Date.now();
    await rename(stateFile, archive);
    if (!recovered) {
      throw new Error('The legacy state JSON was corrupt and was preserved at ' + archive + '. No defaults were written over it.');
    }
    console.error('[SK Storage] Recovered legacy state from ' + recovered.source + '; corrupted primary preserved at ' + archive);
  }
  return recovered
    ? { ...recovered, corruptPrimary }
    : { saved: null, source: null, corruptPrimary: false };
}

async function writeLegacyMirror(snapshot) {
  const temporary = stateFile + '.tmp';
  await writeFile(temporary, JSON.stringify(snapshot, null, 2), 'utf8');
  if (await fileExists(stateFile)) {
    await copyFile(stateFile, stateFile + '.bak').catch(() => {});
  }
  await rename(temporary, stateFile);
}

export async function loadState() {
  const startedAt = performance.now();
  await mkdir(dataRoot, { recursive: true });
  if (!stateStore) stateStore = await openStateSnapshotStore(dataRoot);

  try {
    const stored = stateStore.load();
    if (stored.state) {
      state = mergeState(stored.state);
      if (stored.recoveredFromHistory) {
        stateStore.save(state);
        await writeLegacyMirror(state).catch(error => console.error('[SK Storage] Snapshot mirror refresh failed:', error.message));
      }
    } else {
      const legacy = await readLegacyState();
      if (legacy.saved) state = mergeState(legacy.saved);
      else if (stored.hasCorruptSnapshots) {
        throw new Error('All application state snapshots failed checksum validation. Preserve the database and restore from a verified backup.');
      } else state = structuredClone(defaults);

      const initialPersistStarted = performance.now();
      stateStore.save(state);
      await writeLegacyMirror(state).catch(error => console.error('[SK Storage] Legacy mirror write failed:', error.message));
      recordTiming('storage.persist', performance.now() - initialPersistStarted);
    }

    const malformedTrackers = Array.isArray(state.trackers) &&
      (state.trackers.length !== (stored.state?.trackers?.length ?? state.trackers.length));
    if (malformedTrackers) await persist();
  } catch (error) {
    incrementCounter('storage.load_errors');
    throw error;
  } finally {
    recordTiming('storage.load', performance.now() - startedAt);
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
  const operation = pending.catch(() => {}).then(async () => {
    if (!stateStore) stateStore = await openStateSnapshotStore(dataRoot);
    stateStore.save(state);
    await writeLegacyMirror(state).catch(error => {
      console.error('[SK Storage] SQLite commit succeeded; JSON compatibility mirror refresh failed:', error.message);
    });
    recordTiming('storage.persist', performance.now() - queuedAt);
  });
  pending = operation;
  try {
    await operation;
  } catch (error) {
    incrementCounter('storage.persist_errors');
    throw error;
  }
}

export async function closeStateStore() {
  await pending.catch(() => {});
  stateStore?.close();
  stateStore = null;
}

export function addLog(entry) {
  state.logs.unshift({ ...entry, at: new Date().toISOString() });
  state.logs = state.logs.slice(0, 500);
  void persist().catch(error => console.error('[SK Storage] Could not persist audit log:', error));
}

export { dataRoot };
