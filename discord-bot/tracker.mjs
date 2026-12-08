import { EmbedBuilder } from 'discord.js';
import { getState, persist, addLog } from './storage.mjs';
import { sendSafeDM } from './policy.mjs';
import { normalizeRooms, normalizePlayerName, gameDurationLabel, trackerDestinations, isDeliveryComplete, shouldRetryDelivery, trackerSessionExpired } from './tracker-core.mjs';
import { recordTiming, incrementCounter } from './performance.mjs';

const endpoint = process.env.SK_SERVERLIST_URL || 'https://sk-serverlist.pages.dev/';
const pollMs = Math.max(5000, Number(process.env.SK_POLL_MS || 12000));
const serverFeedPaths = [
  '/api/radar/official/simstatus',
  '/api/radar/community/simstatus',
  '/api/radar/pixel/simstatus',
  '/api/radar/site/servers',
];
let runtime;
let previousRoomIds = new Set();
let initialized = false;
let polling = false;
let lastPollErrorLoggedAt = 0;

function endpointUrl(path) {
  return new URL(path, endpoint).toString();
}

async function fetchJson(path) {
  const response = await fetch(endpointUrl(path), {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('SK Serverlist API ' + path + ' returned HTTP ' + response.status);
  const text = await response.text();
  if (text.length > 8 * 1024 * 1024) throw new Error('SK Serverlist response exceeded the 8 MB safety limit.');
  try { return JSON.parse(text); }
  catch { throw new Error('SK Serverlist API ' + path + ' returned invalid JSON.'); }
}

function serverRows(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.servers)) return value.servers;
  if (Array.isArray(value?.data?.servers)) return value.data.servers;
  return null;
}

async function fetchServerList() {
  let emptyResult = null;
  const failures = [];
  for (const path of serverFeedPaths) {
    try {
      const data = await fetchJson(path);
      const rows = serverRows(data);
      if (!rows) throw new Error('Unexpected server-list response shape.');
      if (rows.length) return data;
      emptyResult = data;
    } catch (error) {
      failures.push(path + ': ' + error.message);
    }
  }
  if (emptyResult) return emptyResult;
  throw new Error('All SK room-list sources failed: ' + failures.join(' | '));
}

async function fetchRooms() {
  const [serverList, scoreResult] = await Promise.all([
    fetchServerList(),
    fetchJson('/api/radar/pixel/games').catch(error => {
      throw new Error('SK player-score feed unavailable: ' + error.message);
    }),
  ]);
  if (!Array.isArray(scoreResult)) throw new Error('SK player-score feed returned an unsupported response shape.');
  const rooms = normalizeRooms(serverList, scoreResult);
  if (rooms.some(room => room.count > 0) && scoreResult.length > 0 && !rooms.some(room => room.players.length > 0)) {
    throw new Error('SK player-score feed contained no recognized player roster fields; retaining the last tracker snapshot.');
  }
  return rooms;
}

function channelFor(guild, reference) {
  if (!guild || !reference) return null;
  const normalized = String(reference).replace(/^<#?|>$/gu, '');
  return guild.channels.cache.get(normalized) || guild.channels.cache.find(channel => channel.name === normalized) || null;
}

function trackerNotice(tracker, room, playerName, observedAt) {
  const mode = String(room.mode || 'Unknown').replace(/[-_]/gu, ' ').replace(/\b\p{L}/gu, value => value.toUpperCase());
  const fields = [
    { name: 'PLAYER', value: '**' + playerName + '**', inline: true },
    { name: 'GAME', value: String(room.name || room.roomId || room.id).slice(0, 1024), inline: true },
    { name: 'GAME MODE', value: mode.slice(0, 1024), inline: true },
    { name: 'REGION', value: String(room.region || 'Unknown').slice(0, 1024), inline: true },
    { name: 'PLAYERS', value: String(Number.isFinite(room.count) ? room.count : 'Unknown'), inline: true },
    { name: 'GAME DURATION', value: gameDurationLabel(room, observedAt), inline: true },
  ];
  return {
    embeds: [new EmbedBuilder()
      .setAuthor({ name: 'SK MODERATOR  /  LIVE RADAR' })
      .setTitle('PLAYER JOINED A GAME')
      .setDescription(room.link ? '[Open Game Room](' + room.link + ')' : 'A direct room link is not available in the current serverlist response.')
      .addFields(fields)
      .setColor(0x941b2b)
      .setTimestamp()
      .setFooter({ text: 'DEV BY ABDELALIM  •  SHADOW KINGS' })],
    allowedMentions: { parse: [], repliedUser: false },
  };
}

async function deliverDestination(tracker, room, playerName, observedAt, destination) {
  const guild = runtime.client.guilds.cache.get(tracker.guildId);
  const notice = trackerNotice(tracker, room, playerName, observedAt);
  if (destination === 'channel') {
    const channel = channelFor(guild, tracker.channelId);
    if (!channel?.isTextBased()) return { sent: false, status: 'channel-unavailable' };
    try { await channel.send(notice); return { sent: true, status: 'sent' }; }
    catch (error) { console.error('[SK Tracker] Channel delivery failed:', error); return { sent: false, status: 'failed' }; }
  }
  const user = await runtime.client.users.fetch(tracker.requesterId).catch(() => null);
  if (!user) return { sent: false, status: 'requester-unavailable' };
  const result = await sendSafeDM(user, notice);
  return { sent: result.sent, status: result.status };
}

async function processTrackerPresence(state, tracker, room, playerName, now) {
  const key = tracker.id + ':' + room.id + ':' + normalizePlayerName(playerName);
  state.trackerSessions ||= {};
  const session = state.trackerSessions[key] ||= {
    trackerId: tracker.id, roomId: room.id, playerName,
    observedAt: now.toISOString(), lastSeenAt: now.toISOString(),
    deliveries: {}, completedAt: null,
  };
  session.lastSeenAt = now.toISOString();
  for (const destination of trackerDestinations(tracker)) {
    const delivery = session.deliveries[destination] ||= { sent: false, attempts: 0, nextAttemptAt: 0, status: 'pending' };
    if (delivery.sent || !shouldRetryDelivery(delivery, now.getTime())) continue;
    const result = await deliverDestination(tracker, room, playerName, state.roomObservedAt?.[room.id] || session.observedAt, destination);
    delivery.attempts = Number(delivery.attempts || 0) + 1;
    delivery.status = result.status;
    if (result.sent) {
      delivery.sent = true;
      delivery.deliveredAt = now.toISOString();
      delivery.nextAttemptAt = 0;
    } else {
      const backoffMs = Math.min(900000, 30000 * (2 ** Math.min(delivery.attempts - 1, 4)));
      delivery.nextAttemptAt = now.getTime() + backoffMs;
    }
  }
  if (!session.completedAt && isDeliveryComplete(tracker, session.deliveries)) {
    session.completedAt = now.toISOString();
    if (!tracker.forever) {
      tracker.remaining = Math.max(0, Number(tracker.remaining || 1) - 1);
      if (tracker.remaining <= 0) state.trackers = state.trackers.filter(item => item.id !== tracker.id);
    }
    addLog({
      type: 'tracked-player-join', guildId: tracker.guildId, action: 'notification-delivered',
      playerName, roomId: room.id, trackerId: tracker.id, destination: tracker.destination || 'both',
    });
  }
}

async function announceNewGame(room) {
  const state = getState();
  state.newGameDelivered ||= {};
  let completed = true;
  for (const config of Object.values(state.guilds)) {
    if (!config.newGameDetect?.enabled) continue;
    const guild = runtime.client.guilds.cache.get(config.id);
    const channel = channelFor(guild, config.newGameDetect.channelId);
    if (!channel?.isTextBased()) { completed = false; continue; }
    const sentGuilds = new Set(state.newGameDelivered[room.id] || []);
    if (sentGuilds.has(config.id)) continue;
    const mention = config.newGameDetect.mention || '';
    try {
      await channel.send({
        content: mention,
        allowedMentions: { parse: mention === '@here' || mention === '@everyone' ? ['everyone'] : [] },
        embeds: [new EmbedBuilder()
          .setTitle('NEW SK GAME DETECTED')
          .setDescription('**' + (room.name || room.roomId || room.id) + '** · ' + room.mode + ' · ' + room.region + ' · **' + room.count + '** players\n' + (room.link ? '[Open Game Room](' + room.link + ')' : 'Room link unavailable'))
          .setColor(0x941b2b)
          .setTimestamp()
          .setFooter({ text: 'DEV BY ABDELALIM  •  SHADOW KINGS' })],
      });
      sentGuilds.add(config.id);
      state.newGameDelivered[room.id] = [...sentGuilds];
    } catch (error) {
      completed = false;
      console.error('[SK Tracker] New-game alert failed in guild ' + config.id + ':', error);
    }
  }
  return completed;
}

async function poll() {
  if (polling) return;
  polling = true;
  const startedAt = performance.now();
  try {
    const rooms = await fetchRooms();
    const state = getState();
    const now = new Date();
    const roomIds = new Set(rooms.map(room => room.id));
    state.roomObservedAt ||= {};
    for (const room of rooms) if (!state.roomObservedAt[room.id]) state.roomObservedAt[room.id] = now.toISOString();

    const newRooms = initialized ? rooms.filter(room => !previousRoomIds.has(room.id)) : [];
    state.pendingNewGames ||= [];
    for (const room of newRooms) {
      addLog({ type: 'new-game', roomId: room.id, mode: room.mode, region: room.region });
      if (!state.pendingNewGames.some(item => item.id === room.id)) state.pendingNewGames.push(room);
    }
    for (const room of [...state.pendingNewGames]) {
      if (await announceNewGame(room)) state.pendingNewGames = state.pendingNewGames.filter(item => item.id !== room.id);
    }

    const presentSessions = new Set();
    const trackerSnapshot = [...state.trackers];
    for (const tracker of trackerSnapshot) {
      if (!state.trackers.some(item => item.id === tracker.id)) continue;
      for (const room of rooms) {
        if (!state.trackers.some(item => item.id === tracker.id)) break;
        const matched = room.players.find(player => normalizePlayerName(player) === normalizePlayerName(tracker.playerName));
        if (!matched) continue;
        const key = tracker.id + ':' + room.id + ':' + normalizePlayerName(matched);
        presentSessions.add(key);
        await processTrackerPresence(state, tracker, room, matched, now);
      }
    }

    state.trackerSessions ||= {};
    const leaveGraceMs = Math.max(24_000, pollMs * 2);
    for (const [key, session] of Object.entries(state.trackerSessions)) {
      if (!presentSessions.has(key) && trackerSessionExpired(session, now.getTime(), leaveGraceMs)) delete state.trackerSessions[key];
    }
    state.pendingNewGames = state.pendingNewGames.slice(-100);
    state.roomObservedAt = Object.fromEntries(Object.entries(state.roomObservedAt).filter(([id]) => roomIds.has(id)));
    const keepRoomIds = new Set([...state.pendingNewGames.map(item => item.id), ...roomIds]);
    state.newGameDelivered = Object.fromEntries(Object.entries(state.newGameDelivered || {}).filter(([id]) => keepRoomIds.has(id)));
    previousRoomIds = roomIds;
    initialized = true;
    state.rooms = rooms;
    state.telemetry = { ...(state.telemetry || {}), skRooms: rooms.length, skLastSync: now.toISOString(), skLastError: null };
    lastPollErrorLoggedAt = 0;
    await persist();
  } catch (error) {
    const state = getState();
    const previousError = state.telemetry?.skLastError || null;
    state.telemetry = { ...(state.telemetry || {}), skLastError: error.message };
    incrementCounter('tracker.poll_errors');
    const now = Date.now();
    if (previousError !== error.message) {
      await persist();
      lastPollErrorLoggedAt = now;
      console.error('[SK Tracker] Poll failed; the next cycle will retry:', error);
    } else if (now - lastPollErrorLoggedAt >= 300_000) {
      lastPollErrorLoggedAt = now;
      console.error('[SK Tracker] Poll is still failing; retaining the last successful snapshot:', error.message);
    }
  } finally {
    polling = false;
    recordTiming('tracker.poll', performance.now() - startedAt);
  }
}
export function startTracker(context) {
  runtime = context;
  void poll();
  const timer = setInterval(() => void poll(), pollMs);
  timer.unref?.();
  return timer;
}
export { poll, fetchRooms, trackerNotice };
