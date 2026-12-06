import { EmbedBuilder } from 'discord.js';
import { getState, persist, addLog } from './storage.mjs';

const endpoint = process.env.SK_SERVERLIST_URL || 'https://sk-serverlist.pages.dev/';
const pollMs = Number(process.env.SK_POLL_MS || 12000);
let runtime;
let previousRoomIds = new Set();
let initialized = false;
const normalize = value => String(value || '').normalize('NFKC').replace(/^\[[^\]]+\]\s*/u, '').trim().toLowerCase();
const normalizeRooms = value => { const rows = Array.isArray(value) ? value : value?.rooms || value?.data?.rooms || []; return rows.map(row => ({ id: String(row.id || row.room_id || row.roomId || ''), mode: row.mode || row.type || 'Unknown', region: row.region || 'Unknown', count: Number(row.count || row.playerCount || 0), link: row.link || row.url || '', players: Array.isArray(row.players) ? row.players.map(player => typeof player === 'string' ? player : player.name || '') : [] })).filter(row => row.id); };
function embeddedJson(text) { for (const match of text.matchAll(/<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/giu)) { try { const parsed = normalizeRooms(JSON.parse(match[1])); if (parsed.length) return parsed; } catch {} } return []; }
function htmlRooms(text) {
  const rows = [];
  const pattern = /data-(?:room-id|room_id)=["']([^"']+)["'][^>]*data-(?:mode|type)=["']([^"']+)["'][^>]*data-region=["']([^"']+)["'][^>]*data-(?:count|players)=["'](\d+)["']/giu;
  for (const match of text.matchAll(pattern)) rows.push({ id: match[1], mode: match[2], region: match[3], count: Number(match[4]), link: '', players: [] });
  return rows;
}
async function fetchRooms() {
  const response = await fetch(endpoint, { headers: { accept: 'application/json,text/html' }, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`SK serverlist HTTP ${response.status}`);
  const text = await response.text();
  try { const rooms = normalizeRooms(JSON.parse(text)); if (rooms.length || text.trim().startsWith('{') || text.trim().startsWith('[')) return rooms; } catch {}
  const rooms = embeddedJson(text);
  if (rooms.length) return rooms;
  const cards = htmlRooms(text);
  if (cards.length) return cards;
  throw new Error('SK serverlist response contained no supported room data (JSON, embedded JSON, or data-room HTML)');
}
function channelFor(guild, reference) { if (!reference) return null; const normalized = String(reference).replace(/^#/, ''); return guild.channels.cache.get(normalized) || guild.channels.cache.find(channel => channel.name === normalized); }
async function announce(tracker, room, name) {
  const remaining = tracker.forever ? 'Forever' : `${Math.max(0, tracker.remaining - 1)} remaining`;
  const text = `**${name}** joined ${room.mode} · ${room.region} · ${room.count} players\n${room.link}\nTracker: ${remaining}`;
  const guild = runtime.client.guilds.cache.get(tracker.guildId);
  const channel = channelFor(guild, tracker.channelId);
  if (channel?.isTextBased()) await channel.send({ embeds: [new EmbedBuilder().setTitle('Tracked player detected').setDescription(text).setColor(0x23a55a).setTimestamp().setFooter({ text: 'SK Moderator • Shadow Kings' })] }).catch(() => {});
  const user = await runtime.client.users.fetch(tracker.requesterId).catch(() => null);
  if (user) await user.send({ embeds: [new EmbedBuilder().setTitle('Tracked player detected').setDescription(text).setColor(0x23a55a).setTimestamp().setFooter({ text: 'SK Moderator • Shadow Kings' })] }).catch(() => {});
}
async function announceNewGame(room) {
  for (const config of Object.values(getState().guilds)) {
    if (!config.newGameDetect?.enabled) continue;
    const guild = runtime.client.guilds.cache.get(config.id);
    const channel = channelFor(guild, config.newGameDetect.channelId);
    if (!channel?.isTextBased()) continue;
    const mention = config.newGameDetect.mention || '';
    await channel.send({ content: mention, embeds: [new EmbedBuilder().setTitle('New SK game detected').setDescription(`**${room.mode}** · ${room.region} · **${room.count}** players\n${room.link || 'Room link unavailable'}`).setColor(0x8b93ff).setTimestamp().setFooter({ text: 'SK Moderator • Shadow Kings' })] }).catch(() => {});
  }
}
async function poll() {
  try {
    const rooms = await fetchRooms();
    const state = getState();
    const roomIds = new Set(rooms.map(room => room.id));
    const newRooms = initialized ? rooms.filter(room => !previousRoomIds.has(room.id)) : [];
    for (const room of newRooms) { addLog({ type: 'new-game', roomId: room.id, mode: room.mode, region: room.region }); await announceNewGame(room); }
    const present = new Set();
    for (const tracker of [...state.trackers]) for (const room of rooms) {
      const name = room.players.find(player => normalize(player) === normalize(tracker.playerName));
      if (!name) continue;
      const dedup = `${room.id}:${normalize(name)}`;
      present.add(dedup);
      state.seen ??= [];
      if (state.seen.includes(dedup)) continue;
      state.seen.push(dedup);
      await announce(tracker, room, name);
      if (!tracker.forever) { tracker.remaining -= 1; if (tracker.remaining <= 0) state.trackers = state.trackers.filter(item => item.id !== tracker.id); }
    }
    state.seen = (state.seen || []).filter(key => present.has(key));
    previousRoomIds = roomIds;
    initialized = true;
    state.rooms = rooms;
    state.telemetry = { ...(state.telemetry || {}), skRooms: rooms.length, skLastSync: new Date().toISOString(), skLastError: null };
    await persist();
  } catch (error) { getState().telemetry = { ...(getState().telemetry || {}), skLastError: error.message }; await persist(); }
}
export function startTracker(context) { runtime = context; void poll(); const timer = setInterval(() => void poll(), pollMs); timer.unref?.(); return timer; }
export { poll, fetchRooms };
