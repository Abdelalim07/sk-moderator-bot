import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStateSnapshotStore } from '../discord-bot/state-store.mjs';
import { openAIDatabase } from '../src/ai/database.mjs';
import { createSelfRepairStore } from '../src/ai/error-store.mjs';
import { createProviderHealth } from '../src/ai/engineering.mjs';
import { reserveGroqRequest, reconcileGroqRequest, reserveCloudflareRequest } from '../src/ai/quota.mjs';
import { classifyRecoveryFailure, computeRecoveryDelay, createRecoveryEngine } from '../src/ai/recovery.mjs';
import { createProviderRouter } from '../src/ai/providers.mjs';

async function withTempDirectory(fn) {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-prof-recovery-'));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('SQLite state snapshots validate checksums and fall back to the last valid revision', async () => {
  await withTempDirectory(async directory => {
    const store = await openStateSnapshotStore(directory);
    try {
      store.save({ revisionLabel: 'first', settings: { prefix: '!' } });
      store.save({ revisionLabel: 'second', settings: { prefix: '?' } });

      const tamper = new DatabaseSync(store.path);
      try {
        tamper.prepare("UPDATE app_state_snapshots SET payload_json = ? WHERE revision = 2")
          .run(JSON.stringify({ revisionLabel: 'tampered' }));
      } finally {
        tamper.close();
      }

      assert.throws(() => store.save({ payload: 'x'.repeat(10 * 1024 * 1024 + 1) }), /10 MiB safety limit/u);
      const loaded = store.load();
      assert.equal(loaded.state.revisionLabel, 'first');
      assert.equal(loaded.recoveredFromHistory, true);
      assert.equal(store.integrityCheck(), true);
      const saved = store.save({ revisionLabel: 'recovered', settings: { prefix: '$' } });
      assert.equal(saved.revision, 3);
      assert.equal(store.load().state.revisionLabel, 'recovered');
    } finally {
      store.close();
    }
  });
});

test('legacy AI and repair SQLite databases migrate into one shared database without deleting sources', async () => {
  await withTempDirectory(async directory => {
    const legacyAiPath = path.join(directory, 'sk-ai.sqlite');
    const legacyAi = new DatabaseSync(legacyAiPath);
    legacyAi.exec(
      'CREATE TABLE ai_usage (provider TEXT NOT NULL, metric TEXT NOT NULL, period TEXT NOT NULL, value REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY(provider, metric, period));' +
      'CREATE TABLE ai_guild_settings (guild_id TEXT PRIMARY KEY, instructions TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);' +
      "INSERT INTO ai_usage VALUES ('groq', 'requests', '2026-12-10', 17, '2026-12-10T00:00:00.000Z');" +
      "INSERT INTO ai_guild_settings VALUES ('guild-1', 'Keep the existing server rules.', 'owner-1', '2026-12-10T00:00:00.000Z');"
    );
    legacyAi.close();

    const legacyRepairPath = path.join(directory, 'sk-ai-repair.sqlite');
    const legacyRepair = new DatabaseSync(legacyRepairPath);
    legacyRepair.exec(
      'CREATE TABLE ai_runtime_errors (fingerprint TEXT PRIMARY KEY, occurrence_count INTEGER NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, error_name TEXT NOT NULL, message_redacted TEXT NOT NULL, stack_redacted TEXT NOT NULL, last_source TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'open\');' +
      'CREATE TABLE ai_runtime_error_events (id INTEGER PRIMARY KEY AUTOINCREMENT, fingerprint TEXT NOT NULL, guild_id TEXT, source TEXT NOT NULL, occurred_at TEXT NOT NULL);' +
      'CREATE TABLE ai_runtime_error_notifications (fingerprint TEXT NOT NULL, guild_id TEXT NOT NULL, notified_at TEXT NOT NULL, notified_count INTEGER NOT NULL, PRIMARY KEY(fingerprint, guild_id));' +
      'CREATE TABLE ai_repair_requests (id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, owner_id TEXT NOT NULL, error_fingerprint TEXT, title TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL, pr_number INTEGER, pr_url TEXT, head_branch TEXT, head_sha TEXT, ci_status TEXT, merged_sha TEXT, approved_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT \'{}\');' +
      "INSERT INTO ai_runtime_errors VALUES ('fingerprint-1', 3, '2026-12-09T00:00:00.000Z', '2026-12-10T00:00:00.000Z', 'TypeError', 'safe message', 'safe stack', 'runtime', 'open');" +
      "INSERT INTO ai_runtime_error_events(fingerprint, guild_id, source, occurred_at) VALUES ('fingerprint-1', 'guild-1', 'runtime', '2026-12-10T00:00:00.000Z');" +
      "INSERT INTO ai_repair_requests(id, guild_id, owner_id, title, summary, status, created_at, updated_at, details_json) VALUES ('repair-1', 'guild-1', 'owner-1', 'Repair proposal title', 'A sufficiently detailed repair summary for migration.', 'awaiting_approval', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z', '{}');"
    );
    legacyRepair.close();

    const db = await openAIDatabase(directory);
    const repair = createSelfRepairStore(directory);
    try {
      assert.equal(path.basename(db.path), 'sk-moderator.sqlite');
      assert.equal(repair.path, db.path);
      assert.equal(db.getUsage('groq', 'requests', '2026-12-10'), 17);
      assert.equal(db.getGuildSettings('guild-1').instructions, 'Keep the existing server rules.');
      assert.equal(repair.getError('fingerprint-1').occurrenceCount, 3);
      assert.equal(repair.getRepairRequest('repair-1').status, 'awaiting_approval');
      assert.equal(db.getUsage('groq', 'requests', '2026-12-10'), 17);

      const markers = new DatabaseSync(db.path);
      try {
        const names = markers.prepare('SELECT name FROM app_data_migrations ORDER BY name').all().map(row => row.name);
        assert.ok(names.includes('legacy-sk-ai-sqlite-v1'));
        assert.ok(names.includes('legacy-sk-ai-repair-sqlite-v1'));
      } finally {
        markers.close();
      }
      await access(legacyAiPath);
      await access(legacyRepairPath);
    } finally {
      repair.close();
      db.close();
    }
  });
});

test('durable quota reservations are shared across database connections and recover after expiry', async () => {
  await withTempDirectory(async directory => {
    const first = await openAIDatabase(directory);
    const second = await openAIDatabase(directory);
    try {
      const now = 1_800_000_000_000;
      const firstReservation = first.reserveQuotaWindow({
        provider: 'groq', metric: 'tokens', amount: 65, limit: 100, windowMs: 60_000, now
      });
      const blocked = second.reserveQuotaWindow({
        provider: 'groq', metric: 'tokens', amount: 40, limit: 100, windowMs: 60_000, now
      });
      assert.equal(firstReservation.allowed, true);
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.used, 65);

      assert.equal(first.reconcileQuotaWindow(firstReservation.id, 35), true);
      const afterReconcile = second.reserveQuotaWindow({
        provider: 'groq', metric: 'tokens', amount: 60, limit: 100, windowMs: 60_000, now
      });
      assert.equal(afterReconcile.allowed, true);

      const nextWindow = first.reserveQuotaWindow({
        provider: 'groq', metric: 'tokens', amount: 100, limit: 100, windowMs: 60_000, now: now + 60_001
      });
      assert.equal(nextWindow.allowed, true);
    } finally {
      second.close();
      first.close();
    }
  });
});

test('daily provider usage reservations are atomic across connections', async () => {
  await withTempDirectory(async directory => {
    const first = await openAIDatabase(directory);
    const second = await openAIDatabase(directory);
    try {
      const period = '2026-12-10';
      const results = [];
      for (let index = 0; index < 9; index += 1) {
        const db = index % 2 ? first : second;
        results.push(db.reserveUsageLimit('cloudflare', 'neurons', period, 2, 10, 1_800_000_000_000 + index));
      }
      assert.equal(results.filter(result => result.allowed).length, 5);
      assert.equal(first.getUsage('cloudflare', 'neurons', period), 10);
    } finally {
      second.close();
      first.close();
    }
  });
});

test('provider circuit state persists and an expired recovery probe is safely reissued after restart', async () => {
  await withTempDirectory(async directory => {
    const db = await openAIDatabase(directory);
    try {
      const firstHealth = createProviderHealth({
        failureThreshold: 1,
        cooldownMs: 100,
        maxCooldownMs: 1_000,
        now: () => 1_000,
        onChange: snapshot => db.setProviderHealthSnapshot(snapshot)
      });
      firstHealth.recordFailure('groq', 250, { category: 'transient_http', status: 503 }, 1_000);
      assert.equal(db.getProviderHealthSnapshot().providers.groq.circuit, 'OPEN');

      const restored = createProviderHealth({
        failureThreshold: 1,
        cooldownMs: 100,
        maxCooldownMs: 1_000,
        now: () => 1_500,
        onChange: snapshot => db.setProviderHealthSnapshot(snapshot)
      });
      assert.equal(restored.restore(db.getProviderHealthSnapshot()), true);
      assert.equal(restored.snapshot().providers.groq.circuit, 'HALF_OPEN');
      const probe = restored.canAttempt('groq', 1_500);
      assert.deepEqual(probe, { allowed: true, state: 'HALF_OPEN' });
      assert.equal(restored.canAttempt('groq', 1_501).allowed, false);

      const restartSnapshot = restored.snapshot();
      const afterCrash = createProviderHealth({ now: () => 1_510 });
      afterCrash.restore(restartSnapshot);
      assert.equal(afterCrash.canAttempt('groq', 1_510).allowed, true);
      assert.equal(afterCrash.canAttempt('groq', 1_511).allowed, false);
    } finally {
      db.close();
    }
  });
});

test('durable jobs deduplicate, lease exclusively and recover an interrupted worker', async () => {
  await withTempDirectory(async directory => {
    const first = await openAIDatabase(directory);
    const second = await openAIDatabase(directory);
    try {
      const now = 1_800_000_000_000;
      const queued = first.enqueueJob({
        type: 'self_repair.generate',
        idempotencyKey: 'guild-1:error-1:minute-1',
        payload: { guildId: 'guild-1', errorFingerprint: 'error-1' },
        availableAt: now,
        maxAttempts: 3
      });
      const duplicate = second.enqueueJob({
        type: 'self_repair.generate',
        idempotencyKey: 'guild-1:error-1:minute-1',
        payload: { guildId: 'guild-1', errorFingerprint: 'error-1' },
        availableAt: now,
        maxAttempts: 3
      });
      assert.equal(duplicate.id, queued.id);
      assert.equal(duplicate.deduplicated, true);

      const claimed = first.claimJob({ workerId: 'worker-a', leaseMs: 1_000, now });
      assert.equal(claimed.id, queued.id);
      assert.equal(second.claimJob({ workerId: 'worker-b', leaseMs: 1_000, now }), null);
      assert.equal(second.recoverExpiredJobs(now + 1_001), 1);
      const recovered = second.claimJob({ workerId: 'worker-b', leaseMs: 5_000, now: now + 1_001 });
      assert.equal(recovered.id, queued.id);
      assert.equal(recovered.attempts, 2);
      assert.equal(second.completeJob(recovered.id, 'worker-b', now + 1_002), true);
      assert.equal(first.getJob(queued.id).state, 'completed');
    } finally {
      second.close();
      first.close();
    }
  });
});

test('local provider quota exhaustion is not recorded as provider downtime or a circuit failure', async () => {
  await withTempDirectory(async directory => {
    const db = await openAIDatabase(directory);
    let outboundCalls = 0;
    const router = createProviderRouter({
      db,
      config: {
        groqKey: 'test-groq-key',
        groqModel: 'openai/gpt-oss-120b',
        cloudflareAccountId: '',
        cloudflareToken: '',
        cloudflareModel: '',
        maxOutputTokens: 32,
        groqDailyLimit: 0,
        groqTpmLimit: 7_200,
        cfDailyNeuronLimit: 9_000,
        cfInputNeuronsPerMillion: 18_182,
        cfOutputNeuronsPerMillion: 27_273,
        requestTimeoutMs: 1_000,
        providerCircuitFailureThreshold: 1,
        providerCircuitCooldownMs: 1_000,
        providerCircuitMaxCooldownMs: 5_000,
        providerBucketCapacity: 4,
        providerBucketRefillPerSecond: 2
      },
      fetchImpl: async () => {
        outboundCalls += 1;
        throw new Error('A local quota rejection must happen before network I/O.');
      }
    });
    try {
      await assert.rejects(router.complete([{ role: 'user', content: 'hello' }], []), error => {
        assert.equal(error.failureCategory, 'quota_exhausted');
        assert.equal(error.providerFailures[0].category, 'quota_exhausted');
        return true;
      });
      const health = router.getHealthSnapshot().providers.groq;
      assert.equal(outboundCalls, 0);
      assert.equal(health.circuit, 'CLOSED');
      assert.equal(health.requests, 0);
      assert.equal(health.failures, 0);
    } finally {
      db.close();
    }
  });
});

test('recovery queue defers quota-limited repair until the provider eligibility timestamp', async () => {
  await withTempDirectory(async directory => {
    const db = await openAIDatabase(directory);
    try {
      let now = 1_800_000_000_000;
      const recovery = createRecoveryEngine({ db, now: () => now, random: () => 0.5 });
      const queued = recovery.schedule({
        type: 'self_repair.generate',
        key: 'quota-defer-test',
        payload: { guildId: 'guild-1' },
        retryAt: now,
        maxAttempts: 5
      });
      const claimed = recovery.claim('worker-a', 30_000);
      assert.equal(claimed.id, queued.id);
      const nextProviderWindow = now + 24 * 60 * 60_000;
      recovery.deferUntil(claimed, 'worker-a', 'daily provider quota exhausted', nextProviderWindow);
      assert.equal(db.getJob(queued.id).state, 'retry_wait');
      assert.equal(db.getJob(queued.id).availableAt, nextProviderWindow);
      assert.equal(recovery.claim('worker-b', 30_000), null);
      now = nextProviderWindow;
      const eligible = recovery.claim('worker-b', 30_000);
      assert.equal(eligible.id, queued.id);
      assert.equal(recovery.failPermanent(eligible, 'worker-b', 'credentials invalid').state, 'dead');
    } finally {
      db.close();
    }
  });
});

test('recovery classifier recognizes quota exhaustion as retryable capacity, not a code defect', () => {
  const quota = classifyRecoveryFailure(Object.assign(new Error('all providers unavailable'), {
    failureCategory: 'quota_exhausted',
    retryAt: 1_800_000_000_000
  }));
  assert.equal(quota.category, 'capacity_exhausted');
  assert.equal(quota.retryable, true);
  assert.equal(quota.retryAt, 1_800_000_000_000);
  assert.equal(classifyRecoveryFailure(Object.assign(new Error('bad credentials'), { status: 401 })).retryable, false);
  assert.equal(computeRecoveryDelay(1, { random: () => 0.5 }), 2_000);
  assert.equal(computeRecoveryDelay(100, { random: () => 1 }), 15 * 60_000);
});

test('Groq and Cloudflare admission use durable bounded quota reservations', async () => {
  await withTempDirectory(async directory => {
    const first = await openAIDatabase(directory);
    const second = await openAIDatabase(directory);
    const config = {
      groqTpmLimit: 100,
      groqDailyLimit: 20,
      cfDailyNeuronLimit: 100,
      cfInputNeuronsPerMillion: 1_000_000,
      cfOutputNeuronsPerMillion: 1_000_000
    };
    try {
      const now = 1_800_000_000_000;
      const groqA = reserveGroqRequest(first, 60, config, now);
      const groqBlocked = reserveGroqRequest(second, 60, config, now);
      assert.equal(groqA.allowed, true);
      assert.equal(groqBlocked.allowed, false);
      assert.equal(reconcileGroqRequest(groqA, { total_tokens: 30 }, first), true);
      const groqAfterActualUsage = reserveGroqRequest(second, 70, config, now);
      assert.equal(groqAfterActualUsage.allowed, true);

      const cloudA = reserveCloudflareRequest(first, 70, 0, config, new Date(now));
      const cloudBlocked = reserveCloudflareRequest(second, 40, 0, config, new Date(now));
      assert.equal(cloudA.allowed, true);
      assert.equal(cloudBlocked.allowed, false);
    } finally {
      second.close();
      first.close();
    }
  });
});
