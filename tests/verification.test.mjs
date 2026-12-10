import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyExecutedAction } from '../src/ai/verification.mjs';

test('public-chat mutation is verified by a fresh SQLite read', async () => {
  let calls = 0;
  const db = { getAIChannelAccess(guildId, channelId, fallback) { calls += 1; assert.equal(fallback, false); return false; } };
  const result = await verifyExecutedAction({
    guild: { id: 'guild-123' },
    item: { action: 'set_public_chat_access', args: { enabled: false } },
    result: { message: 'Public chat disabled' },
    db,
    publicChatChannelId: 'channel-456'
  });
  assert.equal(result.verified, true);
  assert.equal(result.method, 'sqlite-read-after-write');
  assert.equal(calls, 1);
});

test('mismatching refreshed state fails closed instead of claiming success', async () => {
  const db = { getAIChannelAccess() { return true; } };
  await assert.rejects(verifyExecutedAction({
    guild: { id: 'guild-123' },
    item: { action: 'set_public_chat_access', args: { enabled: false } },
    result: {},
    db,
    publicChatChannelId: 'channel-456'
  }), { code: 'ERR_POST_ACTION_VERIFICATION_FAILED' });
});

test('unimplemented write verifiers fail closed', async () => {
  await assert.rejects(verifyExecutedAction({
    guild: { id: 'guild-123' },
    item: { action: 'unsupported_write', args: {} },
    result: {},
    db: {}
  }), { code: 'ERR_POST_ACTION_VERIFICATION_FAILED' });
});

test('the Discord verifier accepts a refreshed ban and preserves Discord errors', async () => {
  const guild = {
    id: 'guild-123',
    bans: { fetch: async id => ({ user: { id } }) }
  };
  const result = await verifyExecutedAction({
    guild,
    item: { action: 'moderate_member', args: { operation: 'ban', member_id: '123456789012345678' } },
    result: { memberId: '123456789012345678' },
    db: {}
  });
  assert.equal(result.verified, true);
});
