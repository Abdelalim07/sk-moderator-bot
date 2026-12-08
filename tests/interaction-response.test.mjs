import test from 'node:test';
import assert from 'node:assert/strict';
import { deferInteraction, replyToInteraction } from '../discord-bot/interaction-response.mjs';

test('defers a slash interaction once and never acknowledges it twice', async () => {
  const calls = [];
  const interaction = {
    deferred: false,
    replied: false,
    async deferReply(options) { calls.push(['deferReply', options]); this.deferred = true; },
  };
  assert.equal(await deferInteraction(interaction, 64), true);
  assert.equal(await deferInteraction(interaction, 64), false);
  assert.deepEqual(calls, [['deferReply', { flags: 64 }]]);
});

test('edits an acknowledged interaction instead of sending a second initial response', async () => {
  const calls = [];
  const interaction = {
    deferred: true,
    replied: false,
    async editReply(payload) { calls.push(['editReply', payload]); },
    async reply(payload) { calls.push(['reply', payload]); },
    async followUp(payload) { calls.push(['followUp', payload]); },
  };
  await replyToInteraction(interaction, { content: 'Completed', ephemeral: true }, 64);
  assert.deepEqual(calls, [['editReply', { content: 'Completed' }]]);
});

test('uses one ephemeral initial response when the interaction was not deferred', async () => {
  const calls = [];
  const interaction = {
    deferred: false,
    replied: false,
    async reply(payload) { calls.push(['reply', payload]); this.replied = true; },
    async followUp(payload) { calls.push(['followUp', payload]); },
    async editReply(payload) { calls.push(['editReply', payload]); },
  };
  await replyToInteraction(interaction, { content: 'Result' }, 64);
  assert.deepEqual(calls, [['reply', { content: 'Result', flags: 64 }]]);
});
