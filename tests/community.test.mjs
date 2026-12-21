import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCommunityManager, formatVoiceDuration, parseReminderDuration, periodStart } from '../discord-bot/community.mjs';

test('reminder duration parser uses shared s/m/h/d/w/mo/y conversions and combined durations', () => {
  assert.equal(parseReminderDuration('10s'), 10_000);
  assert.equal(parseReminderDuration('10m'), 600_000);
  assert.equal(parseReminderDuration('2h'), 7_200_000);
  assert.equal(parseReminderDuration('1d2h'), 26 * 3_600_000);
  assert.equal(parseReminderDuration('1w'), 7 * 86_400_000);
  assert.equal(parseReminderDuration('1h30m'), 90 * 60_000);
  assert.equal(parseReminderDuration('1mo'), 30 * 86_400_000);
  assert.equal(parseReminderDuration('1y'), 365 * 86_400_000);
  assert.throws(() => parseReminderDuration('0m'), /at least 10 seconds/u);
  assert.throws(() => parseReminderDuration('400d'), /365 days/u);
  assert.throws(() => parseReminderDuration('tomorrow'), /Use a time/u);
});

test('leaderboard period windows use UTC calendar day, Monday week, month and year', () => {
  const now = Date.parse('2026-12-21T11:30:00.000Z');
  assert.equal(new Date(periodStart('day', now)).toISOString(), '2026-12-21T00:00:00.000Z');
  assert.equal(new Date(periodStart('week', now)).toISOString(), '2026-12-21T00:00:00.000Z');
  assert.equal(new Date(periodStart('month', now)).toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(new Date(periodStart('year', now)).toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(formatVoiceDuration(3661), '1h 1m');
  assert.equal(formatVoiceDuration(90061), '1d 1h');
});

test('chat and voice leaderboards persist daily totals and AFK clears on return', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'sk-community-'));
  const file = path.join(folder, 'community.json');
  let timestamp = Date.parse('2026-12-21T10:00:00.000Z');
  const manager = createCommunityManager({ dataFile: file, now: () => timestamp, pollMs: 60_000 });
  try {
    await manager.initialize();
    manager.recordMessage('guild', 'user1');
    manager.recordMessage('guild', 'user1');
    manager.recordMessage('guild', 'user2');
    manager.setAfk('guild', 'user2', 'taking a break');
    const statuses = manager.handleIncomingMessage({
      guild: { id: 'guild' },
      author: { id: 'user1' },
      mentions: { users: new Map([['user2', { id: 'user2' }]]) },
    });
    assert.equal(statuses.returned, null);
    assert.equal(statuses.mentioned[0].reason, 'taking a break');
    const returning = manager.handleIncomingMessage({
      guild: { id: 'guild' },
      author: { id: 'user2' },
      mentions: { users: new Map() },
    });
    assert.equal(returning.returned.reason, 'taking a break');
    assert.equal(manager.getAfk('guild', 'user2'), null);

    const user3 = { id: 'user3', user: { bot: false } };
    manager.voiceStateUpdate(
      { id: user3.id, guild: { id: 'guild' }, member: user3, channelId: null },
      { id: user3.id, guild: { id: 'guild' }, member: user3, channelId: 'voice' },
    );
    timestamp += 3_600_000;
    manager.voiceStateUpdate(
      { id: user3.id, guild: { id: 'guild' }, member: user3, channelId: 'voice' },
      { id: user3.id, guild: { id: 'guild' }, member: user3, channelId: null },
    );

    assert.equal(manager.getLeaderboard('guild', 'chat', 'day')[0].userId, 'user1');
    assert.equal(manager.getLeaderboard('guild', 'chat', 'day')[0].value, 2);
    assert.equal(manager.getLeaderboard('guild', 'voice', 'day')[0].userId, 'user3');
    assert.equal(manager.getLeaderboard('guild', 'voice', 'day')[0].value, 3600);
    await manager.flush();

    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.guilds.guild.messages.user1['2026-12-21'], 2);
    assert.equal(saved.guilds.guild.afk.user2, undefined);
  } finally {
    await manager.stop();
    await rm(folder, { recursive: true, force: true });
  }
});

test('reminders deliver in their channel, fall back to DM, and persist only until delivered', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'sk-reminder-'));
  const file = path.join(folder, 'community.json');
  let timestamp = Date.parse('2026-12-21T10:00:00.000Z');
  const channelMessages = [];
  const dmMessages = [];
  let channelWorks = false;
  const client = {
    channels: { fetch: async () => ({
      isTextBased: () => true,
      send: async payload => {
        if (!channelWorks) throw new Error('channel unavailable');
        channelMessages.push(payload);
      },
    }) },
    users: { fetch: async () => ({ send: async payload => dmMessages.push(payload) }) },
  };
  const manager = createCommunityManager({ client, dataFile: file, now: () => timestamp });
  try {
    await manager.initialize();
    const reminder = manager.addReminder({ guildId: 'g', channelId: 'c', userId: 'u', duration: '10s', text: 'Check the room' });
    timestamp = reminder.dueAt;
    assert.equal(await manager.processDueReminders(), 1);
    assert.equal(channelMessages.length, 0);
    assert.equal(dmMessages.length, 1);
    assert.match(dmMessages[0].content, /Check the room/u);
    assert.equal(manager.getReminders('g', 'u').length, 0);

    manager.addReminder({ guildId: 'g', channelId: 'c', userId: 'u', duration: '1m', text: 'second reminder' });
    assert.equal(manager.getReminders('g', 'u').length, 1);
  } finally {
    await manager.stop();
    await rm(folder, { recursive: true, force: true });
  }
});
