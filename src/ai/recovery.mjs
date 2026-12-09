const QUOTA_CODE = 'ERR_PROVIDER_QUOTA_EXHAUSTED';

export function classifyRecoveryFailure(error) {
  const message = String(error?.message || error || '');
  if (error?.failureCategory === 'quota_exhausted' || error?.code === QUOTA_CODE ||
      /(?:90%.*(?:quota|TPM|neuron)|(?:quota|capacity).*(?:exhausted|temporarily unavailable))/iu.test(message)) {
    return {
      category: 'capacity_exhausted',
      retryable: true,
      retryAt: Number.isFinite(Number(error?.retryAt)) ? Number(error.retryAt) : null,
      userMessage: 'AI capacity is temporarily unavailable. No code or Discord action was executed.'
    };
  }
  if (error?.code === 'SQLITE_BUSY' || error?.code === 'SQLITE_LOCKED' ||
      /database is (?:busy|locked)/iu.test(message)) {
    return { category: 'storage_contention', retryable: true, retryAt: null };
  }
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' ||
      ['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'ENETUNREACH', 'EAI_AGAIN'].includes(String(error?.code || ''))) {
    return { category: 'transient_transport', retryable: true, retryAt: null };
  }
  if (/authentication|invalid api key|unauthorized/iu.test(message) || [401, 403].includes(Number(error?.status))) {
    return { category: 'credential_or_permission', retryable: false, retryAt: null };
  }
  return { category: 'unknown', retryable: false, retryAt: null };
}

export function computeRecoveryDelay(attempt, {
  baseDelayMs = 2_000,
  maxDelayMs = 15 * 60_000,
  random = Math.random,
  jitterRatio = 0.2
} = {}) {
  const count = Math.max(1, Math.min(30, Math.trunc(Number(attempt) || 1)));
  const base = Math.max(100, Number(baseDelayMs) || 2_000);
  const cap = Math.max(base, Number(maxDelayMs) || 15 * 60_000);
  const spread = Math.min(0.5, Math.max(0, Number(jitterRatio) || 0));
  const raw = Math.min(cap, base * (2 ** (count - 1)));
  const sample = Number(random());
  const boundedRandom = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  return Math.min(cap, Math.max(100, Math.round(raw * (1 - spread + 2 * spread * boundedRandom))));
}

export function createRecoveryEngine({ db, now = Date.now, random = Math.random } = {}) {
  if (!db || typeof db.enqueueJob !== 'function' || typeof db.claimJob !== 'function') {
    throw new TypeError('The durable job database is required for recovery orchestration.');
  }

  return {
    schedule({ type, key, payload = {}, retryAt = null, maxAttempts = 6 } = {}) {
      const current = Number(now());
      const hasRetryAt = retryAt !== null && retryAt !== undefined && Number.isFinite(Number(retryAt));
      const notBefore = hasRetryAt ? Math.max(current, Number(retryAt)) : current + 5_000;
      return db.enqueueJob({
        type,
        idempotencyKey: String(key || ''),
        payload,
        availableAt: notBefore,
        maxAttempts
      });
    },
    claim(workerId, leaseMs = 60_000) {
      db.recoverExpiredJobs(Number(now()));
      return db.claimJob({ workerId, leaseMs, now: Number(now()) });
    },
    complete(job, workerId) {
      return db.completeJob(job.id, workerId, Number(now()));
    },
    retry(job, workerId, error) {
      const delay = computeRecoveryDelay(job.attempts, { random });
      return db.failJob(job.id, workerId, error, {
        now: Number(now()),
        delayMs: delay,
        maxDelayMs: 15 * 60_000
      });
    },
    deferUntil(job, workerId, error, retryAt) {
      const current = Number(now());
      const requestedAt = Number(retryAt);
      if (!Number.isFinite(requestedAt) || requestedAt <= current) return this.retry(job, workerId, error);
      return db.failJob(job.id, workerId, error, {
        now: current,
        delayMs: requestedAt - current,
        maxDelayMs: 7 * 24 * 60 * 60_000
      });
    },
    failPermanent(job, workerId, error) {
      return db.failJob(job.id, workerId, error, {
        now: Number(now()),
        permanent: true,
        maxDelayMs: 1_000
      });
    },
    classify: classifyRecoveryFailure
  };
}

export const PROVIDER_QUOTA_ERROR_CODE = QUOTA_CODE;
