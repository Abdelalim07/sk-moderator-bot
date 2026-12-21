import test from 'node:test';
import assert from 'node:assert/strict';
import { createBotPrefixInvocation } from '../discord-bot/invocation.mjs';

const botId = '123456789012345678';

test('Bot, Bot. and Bot hi behave like a real bot mention', () => {
  const message = { content: 'Bot. help me', mentions: { users: new Map() } };
  const result = createBotPrefixInvocation(message, botId);
  assert.ok(result);
  assert.match(result.content, /^<@123456789012345678> help me$/u);
  assert.equal(result.mentions.users.has(botId), true);
  assert.equal(result.mentions.users.has('223456789012345678'), false);
  assert.equal(message.content, 'Bot. help me');

  const plain = createBotPrefixInvocation({ content: 'Bot hi', mentions: { users: new Map() } }, botId);
  assert.equal(plain.mentions.users.has(botId), true);
  assert.match(plain.content, / hi$/u);

  const exact = createBotPrefixInvocation({ content: 'Bot', mentions: { users: new Map() } }, botId);
  assert.match(exact.content, / Hi$/u);
});

test('Bot trigger does not consume words that merely begin with bot', () => {
  for (const content of ['botany is fun', 'my bot is here', 'bottle']) {
    assert.equal(createBotPrefixInvocation({ content, mentions: { users: new Map() } }, botId), null);
  }
});
