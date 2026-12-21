import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBanCommandArguments, MAX_BAN_DM_MESSAGE_LENGTH } from '../discord-bot/ban-args.mjs';

test('ban command parses a custom DM after the reason without changing the reason', () => {
  assert.deepEqual(parseBanCommandArguments([
    '@Gucci', 'Repeated', 'spam', '--dm', 'You were banned from Shadow Kings.'
  ]), {
    target: '@Gucci',
    reason: 'Repeated spam',
    dmMessage: 'You were banned from Shadow Kings.'
  });
});

test('ban command supports a DM-only option and the long flag alias', () => {
  assert.deepEqual(parseBanCommandArguments(['@Gucci', '--dm-message', 'Please contact staff.']), {
    target: '@Gucci',
    reason: 'No reason provided',
    dmMessage: 'Please contact staff.'
  });
});

test('ban command leaves ordinary reason text unchanged when no DM option is present', () => {
  assert.deepEqual(parseBanCommandArguments(['@Gucci', 'Repeated spam']), {
    target: '@Gucci',
    reason: 'Repeated spam',
    dmMessage: ''
  });
});

test('ban command rejects empty, duplicate, or oversized custom DM messages', () => {
  assert.throws(() => parseBanCommandArguments(['@Gucci', '--dm']), /Add the message after --dm/u);
  assert.throws(() => parseBanCommandArguments(['@Gucci', '--dm', 'first', '--dm', 'second']), /only one DM option/u);
  assert.throws(() => parseBanCommandArguments(['@Gucci', '--dm', 'x'.repeat(MAX_BAN_DM_MESSAGE_LENGTH + 1)]), /at most 1800 characters/u);
});
