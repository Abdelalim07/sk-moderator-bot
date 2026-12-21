import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduleResponseCleanup } from '../discord-bot/response-cleanup.mjs';

test('temporary clear response and command invocation are deleted after the success window', async () => {
  let callback;
  const deleted = [];
  const source = { delete: async () => deleted.push('source') };
  const sent = { delete: async () => deleted.push('reply') };
  scheduleResponseCleanup({
    message: source,
    sent,
    deleteInvocation: true,
    delayMs: 4_000,
    setTimeoutImpl: fn => { callback = fn; return { unref() {} }; },
  });
  assert.deepEqual(deleted, []);
  callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(deleted.sort(), ['reply', 'source']);
});

test('temporary slash response deletes the ephemeral interaction reply', async () => {
  let callback;
  let deleted = false;
  scheduleResponseCleanup({
    message: { commandName: 'purge', deleteReply: async () => { deleted = true; } },
    sent: { delete: async () => { throw new Error('Should use deleteReply for slash commands.'); } },
    setTimeoutImpl: fn => { callback = fn; return { unref() {} }; },
  });
  callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(deleted, true);
});
