import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 86_400_000;
const MAX_REMINDER_MS = 365 * DAY_MS;
const clone = value => JSON.parse(JSON.stringify(value));
const emptyData = () => ({ version: 1, guilds: {}, reminders: [] });
const utcDay = timestamp => new Date(timestamp).toISOString().slice(0, 10);

const TIME_UNITS = Object.freeze({
  s: 1000, m: 60_000, h: 3_600_000, d: DAY_MS, w: 7 * DAY_MS, mo: 30 * DAY_MS, y: 365 * DAY_MS,
});

export function parseReminderDuration(input) {
  const value = String(input || '').trim().toLowerCase();
  if (!value || !/^(?:\d+\s*(?:mo|y|w|d|h|m|s)\s*)+$/u.test(value)) {
    throw new Error('Use a time such as 10m, 2h, 1d, 1w, 1mo, 1y, or 1d2h.');
  }
  const tokens = [...value.matchAll(/(\d+)\s*(mo|y|w|d|h|m|s)/gu)];
  const milliseconds = tokens.reduce((total, token) => total + Number(token[1]) * TIME_UNITS[token[2]], 0);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 10_000 || milliseconds > MAX_REMINDER_MS) {
    throw new Error('Reminder time must be at least 10 seconds and no more than 365 days.');
  }
  return milliseconds;
}

export function periodStart(period, now = Date.now()) {
  const date = new Date(now);
  date.setUTCHours(0, 0, 0, 0);
  const normalized = String(period || 'week').toLowerCase();
  if (['day', 'd'].includes(normalized)) return date.getTime();
  if (['week', 'w', 'weak'].includes(normalized)) {
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    return date.getTime();
  }
  if (['month', 'mo'].includes(normalized)) { date.setUTCDate(1); return date.getTime(); }
  if (['year', 'y'].includes(normalized)) { date.setUTCMonth(0, 1); return date.getTime(); }
  throw new Error('Choose day, week, month, or year.');
}

function ensureGuild(data, guildId) {
  const id = String(guildId);
  data.guilds[id] ||= { messages: {}, voiceSeconds: {}, afk: {} };
  const guild = data.guilds[id];
  guild.messages ||= {};
  guild.voiceSeconds ||= {};
  guild.afk ||= {};
  return guild;
}

function addVoiceSeconds(guild, userId, startAt, endAt) {
  let cursor = Math.max(0, startAt);
  while (cursor < endAt) {
    const date = utcDay(cursor);
    const midnight = Date.parse(date + 'T00:00:00.000Z') + DAY_MS;
    const segmentEnd = Math.min(endAt, midnight);
    const seconds = Math.max(0, (segmentEnd - cursor) / 1000);
    guild.voiceSeconds[userId] ||= {};
    guild.voiceSeconds[userId][date] = Number(guild.voiceSeconds[userId][date] || 0) + seconds;
    cursor = segmentEnd;
  }
}

export function createCommunityManager({ client, dataFile, now = Date.now, logger = console, pollMs = 10_000 } = {}) {
  if (!dataFile) throw new Error('Community data file path is required.');
  let data = emptyData();
  let initialized = false;
  let dirty = false;
  let saveTimer = null;
  let reminderTimer = null;
  let writeQueue = Promise.resolve();
  const voiceSessions = new Map();
  const reminderInFlight = new Set();

  const voiceKey = (guildId, userId) => String(guildId) + ':' + String(userId);

  function scheduleSave() {
    dirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void flush().catch(error => logger.error?.('[SK Community] Persistence failed:', error?.message || error));
    }, 750);
    saveTimer.unref?.();
  }

  async function flush() {
    if (!dirty) return writeQueue;
    dirty = false;
    const snapshot = JSON.stringify(data);
    const temporary = dataFile + '.tmp';
    writeQueue = writeQueue.catch(() => {}).then(async () => {
      await mkdir(path.dirname(dataFile), { recursive: true });
      await writeFile(temporary, snapshot, 'utf8');
      await rename(temporary, dataFile);
    });
    await writeQueue;
    if (dirty && !saveTimer) scheduleSave();
  }

  async function initialize() {
    await mkdir(path.dirname(dataFile), { recursive: true });
    try {
      const saved = JSON.parse(await readFile(dataFile, 'utf8'));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        data = { ...emptyData(), ...saved, guilds: saved.guilds && typeof saved.guilds === 'object' ? saved.guilds : {}, reminders: Array.isArray(saved.reminders) ? saved.reminders : [] };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.error?.('[SK Community] Saved community data could not be read; keeping a clean in-memory state:', error?.message || error);
      }
    }
    for (const [guildId, guild] of Object.entries(data.guilds)) ensureGuild(data, guildId);
    initialized = true;
    syncVoiceSessions();
    return true;
  }

  function requireInitialized() {
    if (!initialized) throw new Error('Community manager is not initialized.');
  }

  function recordMessage(guildId, userId, timestamp = now()) {
    requireInitialized();
    if (!guildId || !userId) return false;
    const guild = ensureGuild(data, guildId);
    const day = utcDay(timestamp);
    guild.messages[userId] ||= {};
    guild.messages[userId][day] = Number(guild.messages[userId][day] || 0) + 1;
    scheduleSave();
    return true;
  }

  function setAfk(guildId, userId, reason = '', timestamp = now()) {
    requireInitialized();
    const guild = ensureGuild(data, guildId);
    const entry = { reason: String(reason || 'AFK').trim().slice(0, 300) || 'AFK', since: timestamp };
    guild.afk[userId] = entry;
    scheduleSave();
    return entry;
  }

  function getAfk(guildId, userId) {
    requireInitialized();
    return ensureGuild(data, guildId).afk[userId] || null;
  }

  function clearAfk(guildId, userId) {
    requireInitialized();
    const guild = ensureGuild(data, guildId);
    const previous = guild.afk[userId] || null;
    if (previous) { delete guild.afk[userId]; scheduleSave(); }
    return previous;
  }

  function handleIncomingMessage(message) {
    requireInitialized();
    if (!message?.guild || !message.author?.id) return { returned: null, mentioned: [] };
    const guild = ensureGuild(data, message.guild.id);
    const returned = guild.afk[message.author.id] || null;
    if (returned) { delete guild.afk[message.author.id]; scheduleSave(); }
    const mentioned = [];
    const users = message.mentions?.users;
    const values = users?.values ? [...users.values()] : [];
    for (const user of values) {
      if (!user?.id || user.id === message.author.id) continue;
      const status = guild.afk[user.id];
      if (status) mentioned.push({ userId: user.id, reason: status.reason, since: status.since });
    }
    return { returned, mentioned };
  }

  function syncVoiceSessions() {
    if (!client?.guilds?.cache?.values) return;
    const timestamp = now();
    for (const guild of client.guilds.cache.values()) {
      for (const member of guild.members?.cache?.values?.() || []) {
        if (member.user?.bot || !member.voice?.channelId) continue;
        voiceSessions.set(voiceKey(guild.id, member.id), { guildId: guild.id, userId: member.id, joinedAt: timestamp });
      }
    }
  }

  function voiceStateUpdate(oldState, newState) {
    if (!initialized) return false;
    const guildId = newState?.guild?.id || oldState?.guild?.id;
    const userId = newState?.id || oldState?.id;
    if (!guildId || !userId) return false;
    const member = newState?.member || oldState?.member;
    if (member?.user?.bot) return false;
    const oldChannelId = oldState?.channelId || null;
    const newChannelId = newState?.channelId || null;
    if (!oldChannelId && newChannelId) {
      voiceSessions.set(voiceKey(guildId, userId), { guildId, userId, joinedAt: now() });
      return true;
    }
    if (oldChannelId && !newChannelId) {
      const key = voiceKey(guildId, userId);
      const session = voiceSessions.get(key);
      if (session) {
        addVoiceSeconds(ensureGuild(data, guildId), userId, session.joinedAt, now());
        voiceSessions.delete(key);
        scheduleSave();
      }
      return Boolean(session);
    }
    return false;
  }

  function getLeaderboard(guildId, kind = 'chat', period = 'week', limit = 10) {
    requireInitialized();
    if (!['chat', 'voice'].includes(kind)) throw new Error('Leaderboard type must be chat or voice.');
    const start = periodStart(period, now());
    const startDay = utcDay(start);
    const guild = ensureGuild(data, guildId);
    const source = kind === 'chat' ? guild.messages : guild.voiceSeconds;
    const totals = new Map();
    for (const [userId, days] of Object.entries(source)) {
      let total = 0;
      for (const [day, value] of Object.entries(days || {})) if (day >= startDay) total += Number(value || 0);
      if (total > 0) totals.set(userId, total);
    }
    if (kind === 'voice') {
      const currentTime = now();
      for (const session of voiceSessions.values()) {
        if (session.guildId !== String(guildId)) continue;
        const seconds = Math.max(0, currentTime - Math.max(session.joinedAt, start)) / 1000;
        totals.set(session.userId, Number(totals.get(session.userId) || 0) + seconds);
      }
    }
    return [...totals.entries()]
      .map(([userId, value]) => ({ userId, value: kind === 'chat' ? Math.floor(value) : Math.floor(value) }))
      .sort((a, b) => b.value - a.value || a.userId.localeCompare(b.userId))
      .slice(0, Math.max(1, Math.min(25, Number(limit) || 10)));
  }

  function addReminder({ guildId, channelId, userId, duration, text }) {
    requireInitialized();
    const milliseconds = parseReminderDuration(duration);
    const reminderText = String(text || '').trim().slice(0, 500);
    if (!reminderText) throw new Error('Write the reminder text after the time.');
    const activeCount = data.reminders.filter(item => item.guildId === String(guildId) && item.userId === String(userId)).length;
    if (activeCount >= 20) throw new Error('You already have 20 pending reminders in this server.');
    const reminder = {
      id: String(now()) + '-' + Math.random().toString(36).slice(2, 10),
      guildId: String(guildId), channelId: String(channelId), userId: String(userId),
      text: reminderText, createdAt: now(), dueAt: now() + milliseconds, retryAt: 0, attempts: 0,
    };
    data.reminders.push(reminder);
    scheduleSave();
    return { ...reminder, durationMs: milliseconds };
  }

  function getReminders(guildId, userId) {
    requireInitialized();
    return data.reminders.filter(item => item.guildId === String(guildId) && item.userId === String(userId)).sort((a, b) => a.dueAt - b.dueAt);
  }

  async function sendReminder(reminder) {
    const payload = {
      content: '⏰ <@' + reminder.userId + '> Reminder: ' + reminder.text,
      allowedMentions: { parse: [], users: [reminder.userId] },
    };
    const channel = await client?.channels?.fetch?.(reminder.channelId).catch(() => null);
    if (channel?.isTextBased?.() && typeof channel.send === 'function') {
      try { await channel.send(payload); return true; } catch { /* Try the user's DM below. */ }
    }
    const user = await client?.users?.fetch?.(reminder.userId).catch(() => null);
    if (!user?.send) return false;
    try { await user.send(payload); return true; } catch { return false; }
  }

  async function processDueReminders() {
    requireInitialized();
    const timestamp = now();
    let delivered = 0;
    for (const reminder of [...data.reminders]) {
      if (reminder.dueAt > timestamp || Number(reminder.retryAt || 0) > timestamp || reminderInFlight.has(reminder.id)) continue;
      reminderInFlight.add(reminder.id);
      try {
        if (await sendReminder(reminder)) {
          data.reminders = data.reminders.filter(item => item.id !== reminder.id);
          delivered += 1;
        } else {
          reminder.attempts = Number(reminder.attempts || 0) + 1;
          reminder.retryAt = timestamp + 60_000;
        }
        scheduleSave();
      } finally { reminderInFlight.delete(reminder.id); }
    }
    if (dirty) await flush();
    return delivered;
  }

  function start() {
    requireInitialized();
    if (reminderTimer) return;
    void processDueReminders().catch(error => logger.error?.('[SK Reminder] Due reminders check failed:', error?.message || error));
    reminderTimer = setInterval(() => {
      void processDueReminders().catch(error => logger.error?.('[SK Reminder] Scheduler failed:', error?.message || error));
    }, pollMs);
    reminderTimer.unref?.();
  }

  async function stop() {
    if (reminderTimer) clearInterval(reminderTimer);
    reminderTimer = null;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    const timestamp = now();
    for (const [key, session] of voiceSessions.entries()) {
      addVoiceSeconds(ensureGuild(data, session.guildId), session.userId, session.joinedAt, timestamp);
      voiceSessions.delete(key);
    }
    dirty = true;
    await flush();
  }

  return {
    initialize, start, stop, flush, recordMessage, setAfk, getAfk, clearAfk, handleIncomingMessage,
    voiceStateUpdate, getLeaderboard, addReminder, getReminders, processDueReminders, syncVoiceSessions,
  };
}

export function formatVoiceDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours >= 24) return Math.floor(hours / 24) + 'd ' + (hours % 24) + 'h';
  if (hours) return hours + 'h ' + minutes + 'm';
  if (minutes) return minutes + 'm';
  return total + 's';
}