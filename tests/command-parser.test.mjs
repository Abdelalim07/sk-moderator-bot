import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, tokenizeCommand } from '../discord-bot/command-parser.mjs';
import { parseRoleOperations } from '../discord-bot/role-management.mjs';

const commands = { role: ['role', 'give'] };

test('tokenizes signed quoted multi-word role names without losing the sign or quotes', () => {
  const parsed = parseCommand('!role @user +"Best Player" -"Guest Role" PlainRole', { prefix: '!' }, commands);
  assert.deepEqual(parsed.args, ['@user', '+Best Player', '-Guest Role', 'PlainRole']);
  assert.deepEqual(parseRoleOperations(parsed.args.slice(1)).map(({ action, raw }) => ({ action, raw })), [
    { action: 'add', raw: 'Best Player' },
    { action: 'remove', raw: 'Guest Role' },
    { action: 'toggle', raw: 'PlainRole' },
  ]);
});

test('keeps unsigned quoted arguments and quoted Duel channel names intact', () => {
  assert.deepEqual(tokenizeCommand('track "Player With Spaces" forever both'), ['track', 'Player With Spaces', 'forever', 'both']);
  assert.deepEqual(tokenizeCommand('duel host EU-1 --channel-name "SK Private Scrim"'), ['duel', 'host', 'EU-1', '--channel-name', 'SK Private Scrim']);
});
