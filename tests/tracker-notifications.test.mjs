import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType } from 'discord.js';
import { resolveTrackerNotificationChannel, trackerNotice } from '../discord-bot/tracker.mjs';
import {
  isVerifiedGameUrl,
  trackerDestinationChannelId,
  trackerSessionDurationMs,
  formatDuration,
} from '../discord-bot/tracker-core.mjs';

test('tracker destination keeps explicit per-tracker channel and otherwise uses the saved guild default', () => {
  const config = { tracking: { defaultChannelId: '1580179966505787404' } };
  assert.equal(trackerDestinationChannelId({ channelId: '123456789012345678' }, config), '123456789012345678');
  assert.equal(trackerDestinationChannelId({}, config), '1580179966505787404');
  const legacyDefaultTracker = { destination: 'channel', sourceChannelId: '987654321098765432' };
  assert.equal(trackerDestinationChannelId(legacyDefaultTracker, config), '1580179966505787404');
  config.tracking.defaultChannelId = '1580179966505787405';
  assert.equal(trackerDestinationChannelId(legacyDefaultTracker, config), '1580179966505787405');
  assert.equal(trackerDestinationChannelId({ channelId: '123456789012345678' }, config), '123456789012345678');
  assert.equal(trackerDestinationChannelId({}, {}), '1580179966505787404');
  assert.equal(trackerDestinationChannelId({ sourceChannelId: '987654321098765432' }, { tracking: { defaultChannelId: '' } }), '1580179966505787404');
});

test('Join Game accepts only HTTPS links on trusted Starblast or SK serverlist hosts', () => {
  assert.equal(isVerifiedGameUrl('https://starblast.io/#123@127.0.0.1:3000'), true);
  assert.equal(isVerifiedGameUrl('https://eu.starblast.io/'), true);
  assert.equal(isVerifiedGameUrl('https://sk-serverlist.pages.dev/room/123'), true);
  assert.equal(isVerifiedGameUrl('http://starblast.io/'), false);
  assert.equal(isVerifiedGameUrl('https://starblast.io.attacker.example/'), false);
  assert.equal(isVerifiedGameUrl('https://attacker.example/'), false);
  assert.equal(isVerifiedGameUrl('https://user:pass@starblast.io/'), false);
  assert.equal(isVerifiedGameUrl('not a URL'), false);
});

test('player session duration uses first and last observed presence timestamps', () => {
  assert.equal(trackerSessionDurationMs({
    observedAt: '2026-12-09T10:00:00.000Z',
    lastSeenAt: '2026-12-09T10:02:03.000Z',
  }), 123000);
  assert.equal(trackerSessionDurationMs({
    observedAt: '2026-12-09T10:02:00.000Z',
    lastSeenAt: '2026-12-09T10:00:00.000Z',
  }), 0);
  assert.equal(trackerSessionDurationMs({ observedAt: 'invalid', lastSeenAt: 'invalid' }), 0);
  assert.equal(formatDuration(123000), '00:02:03');
});


test('invalid default tracking channel falls back to the source channel and warns only once', async () => {
  const warnings = [];
  const source = {
    id: '987654321098765432',
    guildId: 'guild-1',
    type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }),
    send: async payload => { warnings.push(payload); return { id: 'warning' }; }
  };
  const guild = {
    id: 'guild-1',
    members: { me: {} },
    channels: { fetch: async id => id === source.id ? source : null }
  };
  const warned = new Set();
  const tracker = { guildId: 'guild-1', sourceChannelId: source.id };
  const config = { tracking: { defaultChannelId: '1580179966505787404' } };
  assert.equal(await resolveTrackerNotificationChannel(guild, tracker, config, warned), source);
  assert.equal(await resolveTrackerNotificationChannel(guild, tracker, config, warned), source);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].content, /temporarily/u);
  assert.deepEqual(warnings[0].allowedMentions, { parse: [] });
});

test('player detected embed uses the SK crimson style, trusted Join Game link, and no mentions; exit edits to session duration', () => {
  const room = {
    id: 'room-1', roomId: 'EU-1', name: 'EU', mode: 'team_mode',
    region: 'EU', count: 8, link: 'https://starblast.io/#room-1',
    durationSeconds: 90
  };
  const joined = trackerNotice({}, room, 'Pilot', '2026-12-09T20:00:00.000Z');
  const joinEmbed = joined.embeds[0].data;
  assert.equal(joinEmbed.title, 'Player Detected');
  assert.equal(joinEmbed.color, 0x941b2b);
  assert.deepEqual(joined.allowedMentions, { parse: [], repliedUser: false });
  assert.equal(joined.components[0].components[0].data.label, 'Join Game');
  assert.deepEqual(joinEmbed.fields.map(field => field.name), ['PLAYER', 'GAME', 'MODE', 'REGION', 'PLAYERS', 'GAME DURATION']);

  const left = trackerNotice({}, room, 'Pilot', '2026-12-09T20:00:00.000Z', { left: true, sessionDurationMs: 123000 });
  assert.equal(left.embeds[0].data.title, 'Player Left');
  assert.equal(left.components.length, 0);
  assert.equal(left.embeds[0].data.fields.at(-1).name, 'SESSION DURATION');
  assert.equal(left.embeds[0].data.fields.at(-1).value, '00:02:03');
});
