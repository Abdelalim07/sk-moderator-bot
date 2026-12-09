import test from 'node:test';
import assert from 'node:assert/strict';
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
