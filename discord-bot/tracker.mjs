import { ButtonBuilder, ButtonStyle, ActionRowBuilder, ChannelType, PermissionFlagsBits } from 'discord.js';
import { getState, persist, addLog } from './storage.mjs';
import { normalizeRooms, normalizePlayerName, gameDurationLabel, formatDuration, trackerDestinations, trackerDestinationChannelId, trackerSessionDurationMs, isVerifiedGameUrl, isDeliveryComplete, shouldRetryDelivery, missingTrackerSessions } from './tracker-core.mjs';
import { recordTiming, incrementCounter } from './performance.mjs';
import { createEmbed } from './embed-factory.mjs';
import { THEME } from './embed-theme.mjs';

const endpoint = process.env.SK_SERVERLIST_URL || 'https://sk-serverlist.pages.dev/';
const pollMs = Math.max(5000, Number(process.env.SK_POLL_MS || 5000));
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

async function fetchServerList(scoreRows, firstFeed) {
  let emptyResult = null;
  const failures = [];

  const inspectFeed = (path, data) => {
    const rows = serverRows(data);
    if (!rows) throw new Error('Unexpected server-list response shape.');
    // A non-empty host list is not proof that it contains any live game rooms.
    // Only accept a feed after it produces at least one normalized room.
    return normalizeRooms(data, scoreRows);
  };

  if (firstFeed?.error) {
    failures.push(serverFeedPaths[0] + ': ' + firstFeed.error.message);
  } else {
    try {
      const rooms = inspectFeed(serverFeedPaths[0], firstFeed.data);
      if (rooms.length) return rooms;
      emptyResult = rooms;
    } catch (error) {
      failures.push(serverFeedPaths[0] + ': ' + error.message);
    }
  }

  for (const path of serverFeedPaths.slice(1)) {
    try {
      const data = await fetchJson(path);
      const rooms = inspectFeed(path, data);
      if (rooms.length) return rooms;
      emptyResult = rooms;
    } catch (error) {
      failures.push(path + ': ' + error.message);
    }
  }

  if (emptyResult !== null) return emptyResult;
  throw new Error('All SK room-list sources failed: ' + failures.join(' | '));
}

async function fetchRooms() {
  const [scoreResult, firstFeed] = await Promise.all([
    fetchJson('/api/radar/pixel/games').catch(error => {
      throw new Error('SK player-score feed unavailable: ' + error.message);
    }),
    fetchJson(serverFeedPaths[0]).then(data => ({ data }), error => ({ error })),
  ]);
  const scoreRows = Array.isArray(scoreResult) ? scoreResult
    : Array.isArray(scoreResult?.games) ? scoreResult.games : null;
  if (!scoreRows) throw new Error('SK player-score feed returned an unsupported response shape.');

  const rooms = await fetchServerList(scoreRows, firstFeed);
  if (rooms.some(room => room.count > 0) && scoreRows.length > 0 && !rooms.some(room => room.players.length > 0)) {
    throw new Error('SK player-score feed contained no recognized player roster fields; retaining the last tracker snapshot.');
  }
  return rooms;
}

function channelFor(guild, reference) {
  if (!guild || !reference) return null;
  const normalized = String(reference).replace(/^<#?|>$/gu, '');
  return guild.channels.cache.get(normalized) || guild.channels.cache.find(channel => channel.name === normalized) || null;
}

function trackerNotice(tracker, room, playerName, observedAt, { left = false, sessionDurationMs = 0 } = {}) {
  const mode = String(room.mode || 'Unknown').replace(/[-_]/gu, ' ').replace(/\b\p{L}/gu, value => value.toUpperCase());
  const joinUrl = isVerifiedGameUrl(room.link) ? room.link : '';
  const avatar = runtime?.client?.user?.displayAvatarURL?.({ extension: 'png', size: 128 });
  const fields = [
    { name: 'PLAYER', value: '**' + String(playerName || 'Unknown').slice(0, 256) + '**' },
    { name: 'GAME', value: String(room.name || room.roomId || room.id || 'Unknown').slice(0, 1024) },
    { name: 'MODE', value: '`' + mode.slice(0, 128) + '`' },
    { name: 'REGION', value: String(room.region || 'Unknown').slice(0, 128) },
    { name: 'PLAYERS', value: '`' + String(Number.isFinite(room.count) ? room.count : 'Unknown') + '`' },
    {
      name: left ? 'SESSION DURATION' : 'GAME DURATION',
      value: '`' + (left ? formatDuration(sessionDurationMs) : gameDurationLabel(room, observedAt)) + '`',
    },
    {
      name: 'GAME LINK',
      value: joinUrl ? '[Open Game Room](' + joinUrl + ')' : 'Unavailable',
    },
  ];

  const card = createEmbed({
    authorName: 'SK MODERATOR • SHADOW KINGS',
    iconURL: avatar,
    title: left ? 'Player Left' : 'Player Joined',
    description: left
      ? 'The tracked player has left this game session.'
      : 'The tracked player has joined a live game session.',
    color: left ? THEME.danger : THEME.success,
    fields,
    footer: 'SK MODERATOR • LIVE RADAR',
  });

  // Keep the verified game link available after the same message is edited on exit.
  const components = joinUrl
    ? [new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setLabel(left ? 'Open Game' : 'Join Game')
          .setStyle(ButtonStyle.Link)
          .setURL(joinUrl),
        new ButtonBuilder()
          .setCustomId('sk-tracker-copy-link')
          .setLabel('Copy')
          .setEmoji('📋')
          .setStyle(ButtonStyle.Secondary)
      )]
    : [];

  return { embeds: [card], components, allowedMentions: { parse: [], repliedUser: false } };
}

async function resolveNotificationChannel(guild, channelId) {
  const id = String(channelId || '').trim();
  if (!guild || !/^\d{17,22}$/u.test(id)) return null;
  const channel = await guild.channels.fetch(id).catch(() => null);
  if (!channel || channel.guildId !== guild.id ||
      ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) return null;
  const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
  const permissions = botMember ? channel.permissionsFor(botMember) : null;
  if (!permissions?.has([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ])) return null;
  return channel;
}

async function deliverDestination(tracker, room, playerName, observedAt, destination) {
  const guild = runtime.client.guilds.cache.get(tracker.guildId);
  const notice = trackerNotice(tracker, room, playerName, observedAt);
  if (destination === 'channel') {
    const config = getState().guilds?.[tracker.guildId] || {};
    const preferredId = trackerDestinationChannelId(tracker, config);
    let channel = await resolveNotificationChannel(guild, preferredId);
    if (!channel && tracker.sourceChannelId && tracker.sourceChannelId !== preferredId) {
      channel = await resolveNotificationChannel(guild, tracker.sourceChannelId);
      if (channel) console.warn('[SK Tracker] Default alert channel unavailable; falling back to the tracker source channel.');
    }
    if (!channel) return { sent: false, status: 'channel-unavailable' };
    try {
      const sent = await channel.send(notice);
      return { sent: true, status: 'sent', messageId: sent.id, channelId: channel.id, isDM: false };
    } catch (error) {
      console.error('[SK Tracker] Channel delivery failed:', error);
      return { sent: false, status: 'failed' };
    }
  }
  const user = await runtime.client.users.fetch(tracker.requesterId).catch(() => null);
  if (!user?.send) return { sent: false, status: 'requester-unavailable' };
  try {
    const sent = await user.send(notice);
    return { sent: true, status: 'sent', messageId: sent.id, channelId: sent.channelId || sent.channel?.id || null, isDM: true };
  } catch (error) {
    const code = Number(error?.code ?? error?.rawError?.code);
    if (code === 50007) return { sent: false, status: 'recipient-unavailable' };
    console.warn('[SK Tracker] DM delivery failed for requester ' + tracker.requesterId + '.');
    return { sent: false, status: 'failed' };
  }
}

async function processTrackerPresence(state, tracker, room, playerName, now) {
  const key = tracker.id + ':' + room.id + ':' + normalizePlayerName(playerName);
  state.trackerSessions ||= {};
  const snapshot = {
    id: room.id, roomId: room.roomId, name: room.name, mode: room.mode,
    region: room.region, count: room.count, link: room.link,
    durationMs: room.durationMs, durationSeconds: room.durationSeconds, startedAt: room.startedAt,
  };
  const session = state.trackerSessions[key] ||= {
    trackerId: tracker.id, guildId: tracker.guildId, roomId: room.id, playerName,
    roomSnapshot: snapshot,
    observedAt: now.toISOString(), lastSeenAt: now.toISOString(),
    deliveries: {}, completedAt: null, finalizedAt: null,
  };
  session.lastSeenAt = now.toISOString();
  session.roomSnapshot = snapshot;
  for (const destination of trackerDestinations(tracker)) {
    const delivery = session.deliveries[destination] ||= { sent: false, attempts: 0, nextAttemptAt: 0, status: 'pending' };
    if (delivery.sent || !shouldRetryDelivery(delivery, now.getTime())) continue;
    const result = await deliverDestination(tracker, room, playerName, state.roomObservedAt?.[room.id] || session.observedAt, destination);
    delivery.attempts = Number(delivery.attempts || 0) + 1;
    delivery.status = result.status;
    if (result.sent) {
      delivery.sent = true;
      delivery.deliveredAt = now.toISOString();
      delivery.messageId = result.messageId || null;
      delivery.channelId = result.channelId || null;
      delivery.isDM = result.isDM === true;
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

async function finalizeTrackerSession(session, now) {
  if (session.finalizedAt) return true;
  const room = session.roomSnapshot || { id: session.roomId, name: session.roomId, mode: 'Unknown', region: 'Unknown', count: 'Unknown' };
  const update = trackerNotice(null, room, session.playerName, session.observedAt, {
    left: true,
    sessionDurationMs: trackerSessionDurationMs(session),
  });
  let complete = true;
  for (const delivery of Object.values(session.deliveries || {})) {
    if (!delivery?.messageId || !delivery.channelId || delivery.exitUpdatedAt) continue;
    try {
      const channel = await runtime.client.channels.fetch(String(delivery.channelId));
      const message = await channel?.messages?.fetch(String(delivery.messageId));
      if (!message?.edit) {
        complete = false;
        continue;
      }
      await message.edit(update);
      delivery.exitUpdatedAt = now.toISOString();
    } catch (error) {
      complete = false;
      console.warn('[SK Tracker] Could not update a player exit notice:', String(error?.message || 'Discord message unavailable').slice(0, 160));
    }
  }
  if (complete) session.finalizedAt = now.toISOString();
  return complete;
}

function newGameAlertEmbed(room) {
  return createEmbed({
    title: 'New SK Game Detected',
    description: 'A new live room is available on SK Server Radar.',
    color: THEME.primary,
    iconURL: runtime?.client?.user?.displayAvatarURL?.({ extension: 'png', size: 128 }),
    footer: 'SK MODERATOR • LIVE RADAR',
    fields: [
      { name: 'GAME', value: String(room.name || room.roomId || room.id || 'Unknown') },
      { name: 'MODE', value: String(room.mode || 'Unknown') },
      { name: 'REGION', value: String(room.region || 'Unknown') },
      { name: 'PLAYERS', value: String(room.count ?? 'Unknown') },
      { name: 'GAME LINK', value: isVerifiedGameUrl(room.link) ? '[Open Game Room](' + room.link + ')' : 'Unavailable' },
    ],
  });
}

async function announceNewGame(room, { state = getState(), client = runtime?.client } = {}) {
  if (!client) return false;
  state.newGameDelivered ||= {};
  let completed = true;
  for (const config of Object.values(state.guilds || {})) {
    const settings = config?.newGameDetect;
    if (!settings?.enabled) continue;
    const destination = String(settings.destination || 'channel').toLowerCase();
    if (!['channel', 'dm', 'both'].includes(destination)) {
      completed = false;
      continue;
    }

    const wantsChannel = destination === 'channel' || destination === 'both';
    const wantsDM = destination === 'dm' || destination === 'both';
    const delivered = new Set(state.newGameDelivered[room.id] || []);
    const embedPayload = { embeds: [newGameAlertEmbed(room)], allowedMentions: { parse: [] } };

    if (wantsChannel) {
      const channelKey = String(config.id) + ':channel';
      if (!delivered.has(channelKey) && !delivered.has(String(config.id))) {
        const guild = client.guilds?.cache?.get(String(config.id));
        const channel = channelFor(guild, settings.channelId);
        if (!channel?.isTextBased()) {
          completed = false;
        } else {
          const mention = String(settings.mention || '');
          try {
            await channel.send({
              ...embedPayload,
              content: mention,
              allowedMentions: { parse: mention === '@here' || mention === '@everyone' ? ['everyone'] : [] },
            });
            delivered.add(channelKey);
          } catch (error) {
            completed = false;
            console.error('[SK Tracker] New-game channel alert failed in guild ' + config.id + ':', error);
          }
        }
      }
    }

    if (wantsDM) {
      const recipientId = String(settings.recipientId || '');
      const dmKey = String(config.id) + ':dm:' + recipientId;
      if (!/^\d{17,20}$/u.test(recipientId)) {
        completed = false;
      } else if (!delivered.has(dmKey)) {
        try {
          const recipient = await client.users.fetch(recipientId);
          if (!recipient || recipient.bot || typeof recipient.send !== 'function') throw new Error('Configured DM recipient is unavailable.');
          await recipient.send(embedPayload);
          delivered.add(dmKey);
        } catch (error) {
          completed = false;
          console.error('[SK Tracker] New-game DM alert failed in guild ' + config.id + ':', error);
        }
      }
    }

    state.newGameDelivered[room.id] = [...delivered];
  }
  return completed;
}
async function detectNewGames(rooms, {
  state = getState(),
  previousRoomIds = new Set(),
  initialized: wasInitialized = false,
  client = runtime?.client,
} = {}) {
  const newRooms = wasInitialized
    ? rooms.filter(room => !previousRoomIds.has(room.id))
    : [];
  state.pendingNewGames ||= [];
  for (const room of newRooms) {
    addLog({ type: 'new-game', roomId: room.id, mode: room.mode, region: room.region });
    if (!state.pendingNewGames.some(item => item.id === room.id)) state.pendingNewGames.push(room);
  }
  for (const room of [...state.pendingNewGames]) {
    if (await announceNewGame(room, { state, client })) {
      state.pendingNewGames = state.pendingNewGames.filter(item => item.id !== room.id);
    }
  }
  return newRooms;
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

    await detectNewGames(rooms, { state, previousRoomIds, initialized, client: runtime?.client });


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
    for (const [key, session] of missingTrackerSessions(state.trackerSessions, presentSessions)) {
      if (await finalizeTrackerSession(session, now)) delete state.trackerSessions[key];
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
    void runtime?.onError?.(error, 'tracker-poll');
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
export { poll, fetchRooms, trackerNotice, announceNewGame, detectNewGames };
