import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHealthResponse } from '../discord-bot/health.mjs';

test('readiness rejects startup, missing-token and reconnecting bot states', () => {
  for (const botState of [
    { ready: false, status: 'starting' },
    { ready: false, status: 'preview-mode' },
    { ready: false, status: 'reconnecting' },
    { ready: true, status: 'error' },
    null
  ]) {
    const health = buildHealthResponse({ botState, startedAt: 1_000, now: 6_000 });
    assert.equal(health.statusCode, 200);
    assert.equal(health.readinessStatusCode, 503);
    assert.equal(health.body.live, true);
    assert.equal(health.body.ready, false);
  }
});

test('readiness succeeds only after the Discord client is actually online', () => {
  const botState = {
    ready: true,
    status: 'online',
    username: 'SK Moderator#0001',
    guilds: 1,
    discordPresence: 'dnd'
  };
  const health = buildHealthResponse({
    botState,
    startedAt: 1_000,
    now: 61_400,
    commitSha: 'a'.repeat(40),
    aiState: { enabled: true, status: 'ready' }
  });
  assert.equal(health.statusCode, 200);
  assert.equal(health.readinessStatusCode, 200);
  assert.equal(health.body.live, true);
  assert.equal(health.body.ready, true);
  assert.equal(health.body.uptimeS, 60);
  assert.equal(health.body.commitSha, 'a'.repeat(40));
  assert.equal(health.body.railwayGitCommitSha, 'a'.repeat(40));
  assert.deepEqual(health.body.bot, botState);
  assert.deepEqual(health.body.aiState, { enabled: true, status: 'ready' });
});

test('health exposes disabled, starting, and failed AI lifecycle states without changing liveness', () => {
  for (const aiState of [
    { enabled: false, status: 'disabled' },
    { enabled: true, status: 'starting' },
    { enabled: true, status: 'error', errorCode: 'ERR_AI_INIT' }
  ]) {
    const health = buildHealthResponse({ botState: { ready: true, status: 'online' }, aiState });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.body.aiState, aiState);
  }
});
