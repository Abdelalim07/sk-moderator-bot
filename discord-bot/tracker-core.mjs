const firstDefined = (...values) => values.find(value => value !== undefined && value !== null && value !== '');

export function normalizePlayerName(value) {
  return String(value || '').normalize('NFKC').replace(/^\[[^\]]+\]\s*/u, '').trim().toLocaleLowerCase('en-US');
}

function toIso(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

export function normalizeRooms(value) {
  const rows = Array.isArray(value) ? value : value?.rooms || value?.data?.rooms || [];
  if (!Array.isArray(rows)) return [];
  return rows.map(row => {
    if (!row || typeof row !== 'object') return null;
    const id = String(firstDefined(row.id, row.room_id, row.roomId, row.gameId, row.game_id, '')).trim();
    const playersRaw = firstDefined(row.players, row.playerNames, row.player_names, row.participants, []);
    const players = Array.isArray(playersRaw) ? playersRaw.map(player =>
      typeof player === 'string' ? player : String(firstDefined(player?.name, player?.username, player?.nick, ''))
    ).filter(Boolean) : [];
    const startedAt = toIso(firstDefined(row.startedAt, row.startTime, row.start_time, row.createdAt, row.created_at, row.started_at));
    const durationMsValue = firstDefined(row.durationMs, row.duration_ms);
    const durationSecondsValue = firstDefined(row.durationSeconds, row.duration_seconds);
    const durationMs = Number(durationMsValue);
    const durationSeconds = Number(durationSecondsValue);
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
      startedAt,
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
  if (Number.isFinite(room?.durationMs) && room.durationMs >= 0) return `Game duration: ${formatDuration(room.durationMs)}`;
  if (Number.isFinite(room?.durationSeconds) && room.durationSeconds >= 0) return `Game duration: ${formatDuration(room.durationSeconds * 1000)}`;
  if (room?.startedAt) {
    const start = new Date(room.startedAt).getTime();
    if (Number.isFinite(start) && start <= now) return `Game running for: ${formatDuration(now - start)}`;
  }
  const observed = new Date(observedAt || now).getTime();
  return `Observed by SK for: ${formatDuration(now - (Number.isFinite(observed) ? observed : now))}`;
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
