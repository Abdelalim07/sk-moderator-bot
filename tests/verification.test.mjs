import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyExecutedAction } from '../src/ai/verification.mjs';

test('public-chat mutation is verified with a fresh SQLite read', async () => {
  let reads = 0;
  const result = await verifyExecutedAction({
    guild: { id: 'guild-123' },
    item: { action: 'set_public_chat_access', args: { enabled: false } },
    result: {},
    db: { getAIChannelAccess(guildId, channelId, fallback) { reads += 1; assert.equal(fallback, false); return false; } },
    publicChatChannelId: 'channel-456'
  });
  assert.equal(result.verified, true);
  assert.equal(result.method, 'sqlite-read-after-write');
  assert.equal(reads, 1);
});

test('mismatching state after re-fetch fails closed', async () => {
  await assert.rejects(verifyExecutedAction({
    guild: { id: 'guild-123' },
    item: { action: 'set_public_chat_access', args: { enabled: false } },
    result: {},
    db: { getAIChannelAccess: () => true },
    publicChatChannelId: 'channel-456'
  }), { code: 'ERR_POST_ACTION_VERIFICATION_FAILED' });
});

test('unsupported writes cannot be reported as successful', async () => {
  await assert.rejects(verifyExecutedAction({
    guild: { id: 'guild-123' },
    item: { action: 'unknown_write', args: {} },
    result: {},
    db: {}
  }), { code: 'ERR_POST_ACTION_VERIFICATION_FAILED' });
});

test('role campaign is checked against persisted SQLite aggregate', async () => {
  const campaignKey = 'a'.repeat(64);
  const result = await verifyExecutedAction({
    guild: { id: 'guild-123' },
    item: { action: 'send_role_dm_campaign', args: {} },
    result: { campaignKey, status: 'completed', sent: 2, skipped: 1, failed: 0 },
    db: { getDMCampaign: key => ({ campaignKey: key, status: 'completed', sent_count: 2, skipped_count: 1, failed_count: 0 }) }
  });
  assert.equal(result.verified, true);
  assert.equal(result.method, 'sqlite-campaign-refetch');
});
