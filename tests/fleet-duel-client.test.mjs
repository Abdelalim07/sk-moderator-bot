import test from 'node:test';
import assert from 'node:assert/strict';
import { hostFleetDuel } from '../discord-bot/fleet-duel.mjs';

const guildId = '11111111111111111';
const userId = '22222222222222222';
const key = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const room = { id: 'room-1', name: 'EU-1', status: 'running', invite: 'https://starblast.io/#123456@1.2.3.4' };

test('sends an authenticated, idempotent Fleet preset request', async () => {
  let request;
  const result = await hostFleetDuel({
    preset: 'EU-1', guildId, discordUserId: userId, requestId: key,
    env: { SK_FLEET_BOT_SECRET: 'test-secret' },
    fetchImpl: async (url, options) => {
      request = { url, options };
      return Response.json({ room });
    },
  });
  assert.equal(result.id, room.id);
  assert.equal(request.url, 'https://sk-serverlist.pages.dev/api/bot/duel/host');
  assert.equal(request.options.headers.Authorization, 'Bearer test-secret');
  assert.equal(request.options.headers['Idempotency-Key'], key);
  assert.deepEqual(JSON.parse(request.options.body), {
    guildId, discordUserId: userId, preset: 'EU-1', region: 'Europe', name: 'EU-1', requestId: key,
  });
});

test('does not accept an unconfirmed or malformed room invite as success', async () => {
  await assert.rejects(() => hostFleetDuel({
    preset: 'EU-1', guildId, discordUserId: userId, requestId: key,
    env: { SK_FLEET_BOT_SECRET: 'test-secret' },
    fetchImpl: async () => Response.json({ room: { id: 'room-1', status: 'running', invite: 'https://evil.example/' } }),
  }), /valid live Duel invitation/);
});

test('rejects an unknown preset before making a network request', async () => {
  let called = false;
  await assert.rejects(() => hostFleetDuel({
    preset: 'EU-9', guildId, discordUserId: userId,
    env: { SK_FLEET_BOT_SECRET: 'test-secret' },
    fetchImpl: async () => { called = true; },
  }), /Unknown Duel preset/);
  assert.equal(called, false);
});
