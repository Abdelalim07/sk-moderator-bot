import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ewma,
  createTokenBucket,
  createSlidingWindowCounter,
  createRollingOutcomeMetrics,
  createRobustAnomalyDetector,
  createProviderHealth
} from '../src/ai/engineering.mjs';
import { getAIConfig } from '../src/ai/config.mjs';
import { createProviderRouter } from '../src/ai/providers.mjs';

test('EWMA validates alpha and follows the weighted recurrence', () => {
  assert.equal(ewma(null, 10, 0.25), 10);
  assert.equal(ewma(10, 20, 0.25), 12.5);
  assert.throws(() => ewma(1, 2, 0), RangeError);
  assert.throws(() => ewma(1, Number.NaN), TypeError);
});

test('bounded rolling tool metrics retain failure rate and latency percentiles without unbounded history', () => {
  const metrics = createRollingOutcomeMetrics({ capacity: 3 });
  metrics.record(true, 10);
  metrics.record(false, 20);
  metrics.record(true, 30);
  const current = metrics.record(false, 40);
  assert.equal(current.totalObservations, 4);
  assert.equal(current.windowObservations, 3);
  assert.equal(current.failures, 2);
  assert.equal(current.successes, 1);
  assert.ok(Math.abs(current.errorRate - (2 / 3)) < 0.0001);
  assert.equal(current.p50Ms, 30);
  assert.equal(current.p95Ms, 40);
  assert.equal(current.p99Ms, 40);
  metrics.clear();
  assert.equal(metrics.snapshot().windowObservations, 0);
  assert.equal(metrics.snapshot().totalObservations, 4);
});

test('token bucket reservations are atomic and rollback restores only pending tokens', () => {
  let now = 0;
  const bucket = createTokenBucket({ capacity: 2, refillPerSecond: 1, now: () => now });
  const first = bucket.reserve(1);
  const second = bucket.reserve(1);
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
  assert.equal(bucket.reserve(0.1).allowed, false);
  assert.equal(bucket.rollback(first), true);
  assert.equal(bucket.rollback(first), false);
  assert.equal(bucket.snapshot().available, 1);
  assert.equal(bucket.commit(second), true);
  now = 1000;
  assert.equal(bucket.snapshot().available, 2);
  const invalid = () => bucket.reserve(3);
  assert.throws(invalid, RangeError);
});

test('sliding window counter accounts for the previous bucket and rolls back reservations', () => {
  const counter = createSlidingWindowCounter({ limit: 5, windowMs: 60_000, maxKeys: 8 });
  const initial = counter.reserve('guild:user', 2, 10_000);
  assert.equal(initial.allowed, true);
  assert.equal(counter.commit(initial), true);

  const pending = counter.reserve('guild:user', 2, 10_000);
  assert.equal(pending.allowed, true);
  assert.equal(counter.rollback(pending), true);
  assert.equal(counter.rollback(pending), false);

  const nearBoundary = counter.reserve('guild:user', 3, 61_000);
  assert.equal(nearBoundary.allowed, true);
  counter.commit(nearBoundary);
  assert.equal(counter.reserve('guild:user', 1, 61_000).allowed, false);
  assert.equal(counter.snapshot().pending, 0);
});

test('sliding window key storage stays bounded and evicts least-recently-used idle keys', () => {
  const counter = createSlidingWindowCounter({ limit: 2, windowMs: 60_000, maxKeys: 2 });
  const one = counter.reserve('one', 1, 1_000);
  counter.commit(one);
  const two = counter.reserve('two', 1, 1_000);
  counter.commit(two);
  const three = counter.reserve('three', 1, 1_000);
  assert.equal(three.allowed, true);
  counter.commit(three);
  assert.equal(counter.snapshot().keys, 2);
  assert.equal(counter.reserve('one', 1, 1_000).allowed, true);
});

test('robust anomaly detector handles zero MAD and requires both outlier and trend evidence', () => {
  const detector = createRobustAnomalyDetector({ capacity: 12, robustThreshold: 3.5, minimumTrendDelta: 50 });
  for (const sample of [100, 100, 100, 100, 100]) {
    assert.equal(detector.observe(sample).anomalous, false);
  }
  const spike = detector.observe(400);
  assert.equal(spike.mad, 0);
  assert.equal(spike.anomalous, true);
  assert.ok(spike.robustZ > 3.5);

  const noise = createRobustAnomalyDetector({ capacity: 12, minimumTrendDelta: 100 });
  for (const sample of [10, 11, 10, 11, 10, 12]) {
    assert.equal(noise.observe(sample).anomalous, false);
  }
});

test('provider health opens the circuit, permits one recovery probe, and measures recovery', () => {
  let now = 0;
  const health = createProviderHealth({
    failureThreshold: 2,
    cooldownMs: 1_000,
    maxCooldownMs: 4_000,
    latencyTargetMs: 1_000,
    now: () => now
  });
  health.recordFailure('groq', 250, { category: 'transient_http', status: 503 }, now);
  now = 10;
  health.recordFailure('groq', 300, { category: 'transient_http', status: 503 }, now);
  assert.equal(health.snapshot().providers.groq.circuit, 'OPEN');
  assert.equal(health.canAttempt('groq', 999).allowed, false);
  const probe = health.canAttempt('groq', 1_010);
  assert.deepEqual(probe, { allowed: true, state: 'HALF_OPEN' });
  assert.equal(health.canAttempt('groq', 1_011).allowed, false);
  now = 1_110;
  health.recordSuccess('groq', 1_200, 200, now);

  const snapshot = health.snapshot();
  assert.equal(snapshot.providers.groq.circuit, 'CLOSED');
  assert.equal(snapshot.providers.groq.p50Ms, 300);
  assert.equal(snapshot.providers.groq.p95Ms, 1_200);
  assert.equal(snapshot.providers.groq.p99Ms, 1_200);
  assert.ok(Math.abs(snapshot.providers.groq.errorRate - (2 / 3)) < 0.0001);
  assert.equal(snapshot.providers.groq.statusDistribution.http_503, 2);
  assert.equal(snapshot.recovery.count, 1);
  assert.equal(snapshot.recovery.mttrMs, 1_100);
  assert.ok(snapshot.incidents.some(item => item.recoveryStatus === 'recovered'));
});

test('provider authentication and unsupported models hard-block; ordinary schema 400 stays eligible', () => {
  const health = createProviderHealth();
  health.recordFailure('cloudflare', 5, { category: 'authentication', status: 401 }, 100);
  assert.deepEqual(health.canAttempt('cloudflare', 100), {
    allowed: false,
    state: 'OPEN',
    reason: 'authentication'
  });

  const schemaFailure = createProviderHealth();
  schemaFailure.recordFailure('cloudflare', 5, {
    category: 'invalid_request_or_model',
    status: 400,
    message: 'Invalid function parameter schema.'
  }, 100);
  assert.equal(schemaFailure.canAttempt('cloudflare', 100).allowed, true);

  const unsupportedModel = createProviderHealth();
  unsupportedModel.recordFailure('cloudflare', 5, {
    category: 'invalid_request_or_model',
    status: 400,
    message: 'The configured model is unsupported.'
  }, 100);
  assert.deepEqual(unsupportedModel.canAttempt('cloudflare', 100), {
    allowed: false,
    state: 'OPEN',
    reason: 'invalid_request_or_model'
  });

  assert.equal(health.rank(['cloudflare', 'groq'])[0], 'groq');
  assert.throws(() => createProviderHealth({
    weights: { availability: 0.5, recentSuccess: 0.5, latency: 0.5, quotaEfficiency: 0.5 }
  }), RangeError);
});

test('provider ranking adapts to measured success and latency while preserving stable ties', () => {
  let now = 10_000;
  const health = createProviderHealth({ latencyTargetMs: 1_000, now: () => now });
  assert.deepEqual(health.rank(['groq', 'cloudflare']), ['groq', 'cloudflare']);
  health.recordFailure('groq', 900, { category: 'timeout' }, now);
  now += 1;
  health.recordSuccess('cloudflare', 100, 200, now);
  assert.equal(health.rank(['groq', 'cloudflare'])[0], 'cloudflare');
});

test('provider routing config falls back to valid normalized weights and bounds thresholds', () => {
  const defaults = getAIConfig({});
  assert.deepEqual(defaults.providerScoreWeights, {
    availability: 0.30,
    recentSuccess: 0.35,
    latency: 0.20,
    quotaEfficiency: 0.15
  });
  const invalid = getAIConfig({
    SK_AI_PROVIDER_WEIGHT_AVAILABILITY: '0.8',
    SK_AI_PROVIDER_WEIGHT_RECENT_SUCCESS: '0.8',
    SK_AI_PROVIDER_WEIGHT_LATENCY: '0.2',
    SK_AI_PROVIDER_WEIGHT_QUOTA: '0.1',
    SK_AI_PROVIDER_CIRCUIT_FAILURE_THRESHOLD: '0',
    SK_AI_PROVIDER_BUCKET_CAPACITY: '999'
  });
  assert.deepEqual(invalid.providerScoreWeights, defaults.providerScoreWeights);
  assert.equal(invalid.providerCircuitFailureThreshold, 1);
  assert.equal(invalid.providerBucketCapacity, 64);
});

test('provider router skips an open circuit and serves fallback without another primary attempt', async () => {
  const usage = new Map();
  const db = {
    getUsage(provider, metric, period) {
      return usage.get([provider, metric, period].join(':')) || 0;
    },
    incrementUsage(provider, metric, period, amount) {
      const key = [provider, metric, period].join(':');
      usage.set(key, this.getUsage(provider, metric, period) + amount);
    },
    setUsage(provider, metric, period, amount) {
      usage.set([provider, metric, period].join(':'), amount);
    },
    reserveUsageLimit(provider, metric, period, amount, limit) {
      const used = this.getUsage(provider, metric, period);
      if (used + amount > limit) return { allowed: false, used, limit };
      this.setUsage(provider, metric, period, used + amount);
      return { allowed: true, used: used + amount, limit };
    },
    reconcileUsageReservation(provider, metric, period, reserved, actual) {
      const next = Math.max(0, this.getUsage(provider, metric, period) - reserved + actual);
      this.setUsage(provider, metric, period, next);
      return next;
    },
    reserveQuotaWindow({ provider, metric, amount, limit, windowMs, now = Date.now() }) {
      for (const [id, item] of pending) if (item.expiresAt <= now) pending.delete(id);
      const active = [...pending.values()].filter(item => item.provider === provider && item.metric === metric);
      const used = active.reduce((sum, item) => sum + item.amount, 0);
      if (used + amount > limit) {
        return { allowed: false, used, limit, retryAt: Math.min(...active.map(item => item.expiresAt), now + windowMs) };
      }
      const id = String(++reservationSequence);
      const expiresAt = now + windowMs;
      pending.set(id, { provider, metric, amount, expiresAt });
      return { allowed: true, id, amount, used: used + amount, limit, expiresAt };
    },
    reconcileQuotaWindow(id, amount) {
      const item = pending.get(String(id));
      if (!item) return false;
      item.amount = amount;
      return true;
    },
    releaseQuotaWindow(id) {
      return pending.delete(String(id));
    }
  };
  const pending = new Map();
  let reservationSequence = 0;
  const config = {
    groqKey: 'test-groq-key',
    groqModel: 'openai/gpt-oss-120b',
    cloudflareAccountId: 'test-account',
    cloudflareToken: 'test-cloudflare-token',
    cloudflareModel: '@cf/test/model',
    anthropicKey: '',
    maxOutputTokens: 80,
    groqDailyLimit: 900,
    groqTpmLimit: 7200,
    cfDailyNeuronLimit: 9000,
    cfInputNeuronsPerMillion: 18182,
    cfOutputNeuronsPerMillion: 27273,
    requestTimeoutMs: 1_000,
    providerCircuitFailureThreshold: 1,
    providerCircuitCooldownMs: 60_000
  };
  let groqCalls = 0;
  let cloudflareCalls = 0;
  const router = createProviderRouter({
    config,
    db,
    sleepImpl: async () => {},
    random: () => 0,
    fetchImpl: async url => {
      if (String(url).includes('api.groq.com')) {
        groqCalls += 1;
        return Response.json({ error: { message: 'temporary upstream outage' } }, { status: 503 });
      }
      cloudflareCalls += 1;
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Fallback is healthy.' } }],
        usage: { prompt_tokens: 20, completion_tokens: 8 }
      });
    }
  });

  const first = await router.complete([{ role: 'user', content: 'hello' }], []);
  assert.equal(first.provider, 'cloudflare');
  assert.equal(groqCalls, 2, 'the primary gets its bounded retry before opening the circuit');
  assert.equal(cloudflareCalls, 1);
  const firstSnapshot = router.getHealthSnapshot();
  assert.equal(firstSnapshot.providers.groq.circuit, 'OPEN');
  assert.equal(firstSnapshot.providers.groq.quota.dailyRequestsUsed, 2);
  assert.ok(firstSnapshot.providers.cloudflare.quota.dailyNeuronsUsed > 0);
  assert.ok(firstSnapshot.providers.cloudflare.quota.dailyNeuronHeadroom < 1);

  const second = await router.complete([{ role: 'user', content: 'hello again' }], []);
  assert.equal(second.provider, 'cloudflare');
  assert.equal(groqCalls, 2, 'the open primary is not called again before its recovery probe time');
  assert.equal(cloudflareCalls, 2);
  assert.equal(router.getHealthSnapshot().providers.cloudflare.circuit, 'CLOSED');
});


test('provider task affinity is a small tie-breaker and cannot beat an open circuit', () => {
  const health = createProviderHealth();
  const casual = {
    groq: { taskAffinity: 0.48 },
    cloudflare: { taskAffinity: 0.62 }
  };
  const technical = {
    groq: { taskAffinity: 0.66 },
    cloudflare: { taskAffinity: 0.50 }
  };
  assert.equal(health.rank(['groq', 'cloudflare'], casual)[0], 'cloudflare');
  assert.equal(health.rank(['cloudflare', 'groq'], technical)[0], 'groq');

  health.recordFailure('cloudflare', 900, { category: 'timeout', status: 503 }, 1);
  health.recordFailure('cloudflare', 900, { category: 'timeout', status: 503 }, 2);
  health.recordFailure('cloudflare', 900, { category: 'timeout', status: 503 }, 3);
  assert.equal(health.rank(['cloudflare', 'groq'], casual)[0], 'groq');
});


test('persisted authentication hard-block allows one controlled probe after restart and re-blocks on failure', () => {
  const original = createProviderHealth();
  original.recordFailure('groq', 12, { category: 'authentication', status: 401 }, 100);

  const restored = createProviderHealth({ now: () => 500 });
  restored.restore(original.snapshot(), { probeAuthenticationBlocks: true });

  const state = restored.snapshot().providers.groq;
  assert.equal(state.hardBlockedReason, null);
  assert.equal(state.circuit, 'HALF_OPEN');
  assert.deepEqual(restored.canAttempt('groq', 500), { allowed: true, state: 'HALF_OPEN' });
  assert.deepEqual(restored.canAttempt('groq', 501), {
    allowed: false,
    state: 'HALF_OPEN',
    reason: 'probe_in_flight'
  });

  restored.recordFailure('groq', 12, { category: 'authentication', status: 401 }, 600);
  assert.equal(restored.snapshot().providers.groq.hardBlockedReason, 'authentication');
  assert.deepEqual(restored.canAttempt('groq', 700), {
    allowed: false,
    state: 'OPEN',
    reason: 'authentication'
  });
});


test('provider probe waiters remain queued through a retryable failure until the full probe is released', async () => {
  let now = 1_000;
  const health = createProviderHealth({
    failureThreshold: 1,
    cooldownMs: 1_000,
    maxCooldownMs: 4_000,
    probeTimeoutMs: 5_000,
    now: () => now
  });
  health.recordFailure('groq', 20, { category: 'transient_http', status: 503 }, now);
  now += 1_001;
  assert.deepEqual(health.canAttempt('groq', now), { allowed: true, state: 'HALF_OPEN' });

  const waiting = health.waitForProbe('groq', 250);
  now += 1;
  health.recordFailure('groq', 20, { category: 'transient_http', status: 503 }, now);
  assert.deepEqual(health.canAttempt('groq', now + 1), {
    allowed: false,
    state: 'OPEN',
    reason: 'probe_in_flight'
  });

  health.cancelAttempt('groq');
  assert.equal(await waiting, true);
  const afterRelease = health.canAttempt('groq', now + 2);
  assert.equal(afterRelease.allowed, false);
  assert.equal(afterRelease.state, 'OPEN');
});

test('provider probe waiters time out without releasing the active probe lease', async () => {
  let now = 1_000;
  const health = createProviderHealth({
    failureThreshold: 1,
    cooldownMs: 1_000,
    probeTimeoutMs: 5_000,
    now: () => now
  });
  health.recordFailure('groq', 10, { category: 'transient_http', status: 503 }, now);
  now = 2_001;
  assert.deepEqual(health.canAttempt('groq', now), { allowed: true, state: 'HALF_OPEN' });
  assert.equal(await health.waitForProbe('groq', 5), false);
  assert.deepEqual(health.canAttempt('groq', now + 1), {
    allowed: false,
    state: 'HALF_OPEN',
    reason: 'probe_in_flight'
  });
  health.cancelAttempt('groq');
});
