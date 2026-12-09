import test from 'node:test';
import assert from 'node:assert/strict';
import { hostFleetDuel, normalizeDuelChannelName, parseDuelHostArgs, resolveDuelPreset, canonicalDuelPreset, publicDuelPresetName } from '../discord-bot/fleet-duel.mjs';
import { performanceSnapshot } from '../discord-bot/performance.mjs';

const guildId = '11111111111111111';
const userId = '22222222222222222';
const key = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const room = { id: 'room-1', name: 'EU', status: 'running', invite: 'https://starblast.io/#123456@1.2.3.4' };

test('internal presets preserve their regions and expose clean display names', () => {
  assert.deepEqual(resolveDuelPreset('EU-1'), { region: 'Europe', name: 'EU' });
  assert.deepEqual(resolveDuelPreset('NA-1'), { region: 'America', name: 'US' });
  assert.deepEqual(resolveDuelPreset('AS-1'), { region: 'Asia', name: 'Asia' });
  assert.deepEqual(resolveDuelPreset('EU'), resolveDuelPreset('EU-1'));
  assert.deepEqual(resolveDuelPreset('US'), resolveDuelPreset('NA-1'));
  assert.deepEqual(resolveDuelPreset('Asia'), resolveDuelPreset('AS-1'));
  assert.equal(canonicalDuelPreset('EU'), 'EU-1');
  assert.equal(canonicalDuelPreset('US'), 'NA-1');
  assert.equal(canonicalDuelPreset('Asia'), 'AS-1');
  assert.equal(publicDuelPresetName('NA-1'), 'US');
  assert.equal(publicDuelPresetName('AS'), 'Asia');
  assert.equal(resolveDuelPreset('EU-9'), null);
});
test('custom room names are normalized without changing the selected preset', () => {
  assert.equal(normalizeDuelChannelName('  Scrim   Europe  ', 'EU'), 'Scrim Europe');
  assert.equal(normalizeDuelChannelName('', 'EU'), 'EU');
  assert.throws(() => normalizeDuelChannelName('x'.repeat(65), 'EU'), /1–64/);
  assert.deepEqual(parseDuelHostArgs(['EU-1', '--channel-name', 'Scrim Europe']), { preset: 'EU-1', channelName: 'Scrim Europe' });
  assert.deepEqual(parseDuelHostArgs(['EU-1']), { preset: 'EU-1', channelName: undefined });
});
test('sends an authenticated, idempotent Fleet preset request with a clean default name', async () => {
  let request;
  await hostFleetDuel({
    preset: 'EU', guildId, discordUserId: userId, requestId: key,
    env: { SK_FLEET_BOT_SECRET: 'test-secret' },
    fetchImpl: async (url, options) => {
      request = { url, options };
      return Response.json({ room });
    },
  });
  assert.equal(request.url, 'https://sk-serverlist.pages.dev/api/bot/duel/host');
  assert.equal(request.options.headers.Authorization, 'Bearer test-secret');
  assert.equal(request.options.headers['Idempotency-Key'], key);
  assert.deepEqual(JSON.parse(request.options.body), {
    guildId, discordUserId: userId, preset: 'EU-1', channel_name: 'EU', requestId: key,
  });
});
test('forwards a custom channel name while preserving EU-1 routing', async () => {
  let payload;
  await hostFleetDuel({
    preset: 'EU', channelName: 'SK Scrim 04', guildId, discordUserId: userId, requestId: key,
    env: { SK_FLEET_BOT_SECRET: 'test-secret' },
    fetchImpl: async (_url, options) => {
      payload = JSON.parse(options.body);
      return Response.json({ room: { ...room, name: 'SK Scrim 04' } });
    },
  });
  assert.equal(payload.preset, 'EU-1');
  assert.equal(payload.channel_name, 'SK Scrim 04');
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
  }), /Unknown Duel region/);
  assert.equal(called, false);
});

test('records Fleet timeout latency without retrying a non-confirmed host request', async () => {
  let calls = 0;
  const before = performanceSnapshot();
  await assert.rejects(() => hostFleetDuel({
    preset: 'EU-1', guildId, discordUserId: userId, requestId: key,
    env: { SK_FLEET_BOT_SECRET: 'test-secret' },
    fetchImpl: async (_url, options) => {
      calls += 1;
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.signal.aborted, false);
      const error = new Error('simulated timeout');
      error.name = 'TimeoutError';
      throw error;
    },
  }), error => error.code === 'NETWORK_UNCERTAIN' && error.uncertain === true);
  const after = performanceSnapshot();
  assert.equal(calls, 1);
  assert.equal(after.counters['fleet.timeouts'], (before.counters['fleet.timeouts'] || 0) + 1);
  assert.equal(after.timings['fleet.request'].count, (before.timings['fleet.request']?.count || 0) + 1);
});
