const firstDefined = (...values) => values.find(value => value !== undefined && value !== null && value !== '');
const GAME_URL = 'https://starblast.io/';

function toIso(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value < 10_000_000_000 ? value * 1000 : value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function rosterFrom(value) {
  const entries = Array.isArray(value) ? value
    : value && typeof value === 'object' ? Object.values(value) : [];
  return entries.map(player => typeof player === 'string' ? player
    : String(firstDefined(player?.player_name, player?.name, player?.username, player?.nick, '')))
    .filter(name => name.trim()).slice(0, 256);
}

function validAddress(value) {
  if (typeof value !== 'string' || value.length > 25) return false;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/u.exec(value);
  if (!match) return false;
  const octets = match.slice(1, 5).map(Number);
  const port = Number(match[5]);
  return octets.every(part => part >= 0 && part <= 255) && port >= 1 && port <= 65535;
}

function scoreIndex(scoreRows) {
  const rows = Array.isArray(scoreRows) ? scoreRows : Array.isArray(scoreRows?.games) ? scoreRows.games : [];
  const index = new Map();
  for (const row of rows) {
    const key = String(firstDefined(row?.compositeId, row?.composite_id, ''));
    if (!/^\d{1,12}@(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}$/u.test(key)) continue;
    const updatedAt = toIso(row.updatedAt ?? row.updated_at);
    if (updatedAt && Date.now() - Date.parse(updatedAt) > 90_000) continue;
    index.set(key, row);
  }
  return index;
}

function normalizeSystemRoom(server, system, scores) {
  if (!validAddress(server?.address) || !system || typeof system !== 'object') return null;
  if (!Number.isSafeInteger(system.id) || system.id < 1 ||
      typeof system.name !== 'string' || typeof system.mode !== 'string') return null;
  const key = String(system.id) + '@' + server.address;
  const score = scores.get(key);
  const players = rosterFrom(score?.players ?? system.playerRoster ?? system.player_roster ?? system.hostedRoster);
  const count = typeof system.players === 'number' && Number.isFinite(system.players) && system.players >= 0
    ? system.players : players.length;
  const durationSeconds = typeof system.time === 'number' && Number.isFinite(system.time) && system.time >= 0
    ? system.time : null;
  return {
    id: key,
    roomId: String(system.id),
    serverAddress: server.address,
    name: system.name.trim() || key,
    mode: system.mode,
    region: String(firstDefined(server.location, server.region, 'Unknown')),
    count,
    link: GAME_URL + '#' + encodeURIComponent(String(system.id)) + '@' + server.address,
    players,
    durationSeconds,
    startedAt: toIso(firstDefined(system.startedAt, system.startTime, system.start_time, system.createdAt, system.created_at)),
    unlisted: system.unlisted === true,
    sourceUpdatedAt: toIso(score?.updatedAt ?? score?.updated_at),
  };
}

function normalizeGroupedServers(servers, scores) {
  const rows = [];
  for (const server of servers) {
    if (!server || !Array.isArray(server.systems)) continue;
    for (const system of server.systems) {
      const room = normalizeSystemRoom(server, system, scores);
      if (room) rows.push(room);
    }
  }
  return rows;
}

function normalizeFlatServers(servers, scores) {
  const grouped = new Map();
  for (const row of servers) {
    if (!row || typeof row !== 'object') continue;
    const address = firstDefined(row.serverAddress, row.server_address, row.address);
    const id = firstDefined(row.id, row.roomId, row.room_id);
    if (!validAddress(address) || id === undefined || id === null) continue;
    if (!grouped.has(address)) grouped.set(address, {
      address,
      location: String(firstDefined(row.region, row.location, 'Unknown')),
      systems: [],
    });
    grouped.get(address).systems.push({
      id: Number(id),
      name: String(firstDefined(row.name, row.gameName, row.game_name, '')),
      mode: String(firstDefined(row.mode, row.type, 'Unknown')),
      players: Number(firstDefined(row.players, row.playerCount, row.player_count, 0)),
      time: Number(firstDefined(row.time, row.durationSeconds, row.duration_seconds, 0)),
    });
  }
  return normalizeGroupedServers([...grouped.values()], scores);
}

export function normalizePlayerName(value) {
  return String(value || '').normalize('NFKC').replace(/^\[[^\]]+\]\s*/u, '').trim().toLocaleLowerCase('en-US');
}

export function isValidTrackerName(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.normalize('NFKC').trim();
  if (!trimmed || trimmed.length > 64 || /^(?:undefined|null|nan|\[object object\])$/iu.test(trimmed)) return false;
  return Boolean(normalizePlayerName(trimmed));
}

export function normalizeRooms(value, scoreRows = []) {
  const servers = Array.isArray(value) ? value
    : Array.isArray(value?.servers) ? value.servers
      : Array.isArray(value?.data?.servers) ? value.data.servers : null;
  const scores = scoreIndex(scoreRows);
  if (servers) {
    if (!servers.length) return [];
    if (servers.some(server => Array.isArray(server?.systems))) return normalizeGroupedServers(servers, scores);
    return normalizeFlatServers(servers, scores);
  }
  const rows = Array.isArray(value) ? value : value?.rooms || value?.data?.rooms || [];
  if (!Array.isArray(rows)) return [];
  return rows.map(row => {
    if (!row || typeof row !== 'object') return null;
    const id = String(firstDefined(row.id, row.room_id, row.roomId, row.gameId, row.game_id, '')).trim();
    const playersRaw = firstDefined(row.players, row.playerNames, row.player_names, row.participants, []);
    const players = rosterFrom(playersRaw);
    const durationMs = Number(firstDefined(row.durationMs, row.duration_ms));
    const durationSeconds = Number(firstDefined(row.durationSeconds, row.duration_seconds, row.time));
    const rawUrl = String(firstDefined(row.link, row.url, row.roomUrl, row.room_url, '')).trim();
    let link = '';
    try { const parsed = new URL(rawUrl); if (['http:', 'https:'].includes(parsed.protocol)) link = parsed.href; } catch {}
    return {
      id,
      name: String(firstDefined(row.name, row.gameName, row.game_name, row.serverName, row.server_name, '')).trim(),
      mode: String(firstDefined(row.mode, row.type, row.gameMode, row.game_mode, 'Unknown')),
      region: String(firstDefined(row.region, row.serverRegion, row.server_region, 'Unknown')),
      count: Number(firstDefined(row.count, row.playerCount, row.player_count, players.length, 0)) || 0,
      link,
      players,
      startedAt: toIso(firstDefined(row.startedAt, row.startTime, row.start_time, row.createdAt, row.created_at, row.started_at)),
      durationMs: Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null,
      durationSeconds: Number.isFinite(durationSeconds) && durationSeconds >= 0 ? durationSeconds : null,
    };
  }).filter(row => row && row.id);
}

export function formatDuration(milliseconds) {
  const seconds = Math.max(0, Math.floor(Number(milliseconds || 0) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return [hours, minutes, remainder].map(value => String(value).padStart(2, '0')).join(':');
}

export function gameDurationLabel(room, observedAt, now = Date.now()) {
  if (Number.isFinite(room?.durationMs) && room.durationMs >= 0) return 'Game duration: ' + formatDuration(room.durationMs);
  if (Number.isFinite(room?.durationSeconds) && room.durationSeconds >= 0) return 'Game duration: ' + formatDuration(room.durationSeconds * 1000);
  if (room?.startedAt) {
    const start = new Date(room.startedAt).getTime();
    if (Number.isFinite(start) && start <= now) return 'Game running for: ' + formatDuration(now - start);
  }
  const observed = new Date(observedAt || now).getTime();
  return 'Observed by SK for: ' + formatDuration(now - (Number.isFinite(observed) ? observed : now));
}

export function isVerifiedGameUrl(value) {
  try {
    const url = new URL(String(value || ''));
    const host = url.hostname.toLowerCase();
    const trusted = host === 'starblast.io' || host.endsWith('.starblast.io') || host === 'sk-serverlist.pages.dev';
    return url.protocol === 'https:' && trusted && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Extracts a verified room URL from the tracker embed's GAME LINK field.
 * The copy button deliberately reads the embed, not user-controlled button data.
 */
export function extractVerifiedGameLink(fieldValue) {
  const text = String(fieldValue || '').trim();
  const prefix = '[Open Game Room](';
  if (!text.startsWith(prefix) || !text.endsWith(')')) return null;
  const url = text.slice(prefix.length, -1);
  return isVerifiedGameUrl(url) ? url : null;
}

export const DEFAULT_TRACKER_CHANNEL_ID = '1580179966505787404';

export function trackerDestinationChannelId(tracker, guildConfig = {}) {
  const explicit = String(tracker?.channelId || tracker?.destinationChannelId || '').trim();
  if (explicit) return explicit;
  return String(guildConfig?.tracking?.defaultChannelId || DEFAULT_TRACKER_CHANNEL_ID).trim();
}

export function trackerSessionDurationMs(session) {
  const first = Date.parse(session?.observedAt || '');
  const last = Date.parse(session?.lastSeenAt || '');
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return 0;
  return last - first;
}

export function trackerDestinations(tracker) {
  const destination = String(tracker?.destination || 'both').toLowerCase();
  return destination === 'channel' ? ['channel'] : destination === 'dm' ? ['dm'] : ['channel', 'dm'];
}

export function isDeliveryComplete(tracker, delivery = {}) {
  return trackerDestinations(tracker).every(destination => delivery[destination]?.sent === true);
}

export function shouldRetryDelivery(record, now = Date.now()) {
  return !record?.sent && Number(record?.nextAttemptAt || 0) <= now;
}

export function trackerSessionExpired(session, now = Date.now(), graceMs = 0) {
  const lastSeen = new Date(session?.lastSeenAt || session?.observedAt || 0).getTime();
  return !Number.isFinite(lastSeen) || now - lastSeen > graceMs;
}


/**
 * Returns every tracked room session absent from the latest successful radar
 * snapshot. The caller can finalize immediately without a time-based grace.
 */
export function missingTrackerSessions(sessions = {}, presentSessionKeys = new Set()) {
  return Object.entries(sessions || {}).filter(([key]) => !presentSessionKeys.has(key));
}
