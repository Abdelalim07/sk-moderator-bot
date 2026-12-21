const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export function ewma(previous, sample, alpha = 0.25) {
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 1) {
    throw new RangeError('EWMA alpha must be in (0, 1].');
  }
  if (!Number.isFinite(sample)) throw new TypeError('EWMA sample must be finite.');
  return Number.isFinite(previous) ? alpha * sample + (1 - alpha) * previous : sample;
}

function percentile(values, quantile) {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.max(0, Math.ceil(quantile * ordered.length) - 1)];
}

function median(values) {
  if (!values.length) return 0;
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

export function createRollingOutcomeMetrics({ capacity = 512 } = {}) {
  const maxSamples = Math.max(1, Math.min(10_000, Math.trunc(Number(capacity) || 512)));
  const samples = new Array(maxSamples);
  let size = 0;
  let next = 0;
  let totalObservations = 0;

  function snapshot() {
    const current = samples.slice(0, size).filter(Boolean);
    const latencies = current.map(item => item.latencyMs);
    const failures = current.reduce((count, item) => count + (item.success ? 0 : 1), 0);
    return {
      totalObservations,
      windowObservations: size,
      windowCapacity: maxSamples,
      failures,
      successes: size - failures,
      errorRate: size ? Number((failures / size).toFixed(4)) : 0,
      p50Ms: percentile(latencies, 0.50),
      p95Ms: percentile(latencies, 0.95),
      p99Ms: percentile(latencies, 0.99)
    };
  }

  return {
    record(success, latencyMs) {
      if (typeof success !== 'boolean') throw new TypeError('Outcome success must be boolean.');
      const latency = Number(latencyMs);
      if (!Number.isFinite(latency) || latency < 0) throw new RangeError('Outcome latency must be a non-negative finite number.');
      samples[next] = { success, latencyMs: latency };
      next = (next + 1) % maxSamples;
      size = Math.min(maxSamples, size + 1);
      totalObservations += 1;
      return snapshot();
    },
    snapshot,
    clear() {
      samples.fill(undefined);
      size = 0;
      next = 0;
    }
  };
}

export function createTokenBucket({
  capacity,
  refillPerSecond,
  now = Date.now,
  maxPending = 512
} = {}) {
  const size = Number(capacity);
  const rate = Number(refillPerSecond);
  if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(rate) || rate < 0) {
    throw new RangeError('Token bucket requires positive capacity and a non-negative refill rate.');
  }
  const identity = Symbol('token-bucket');
  let tokens = size;
  let lastRefillAt = Number(now());
  let nextId = 0;
  const pending = new Map();

  function refill(at) {
    const timestamp = Number.isFinite(Number(at)) ? Math.max(lastRefillAt, Number(at)) : lastRefillAt;
    const elapsedSeconds = (timestamp - lastRefillAt) / 1000;
    tokens = Math.min(size, tokens + elapsedSeconds * rate);
    lastRefillAt = timestamp;
  }

  function reserve(cost = 1, at = now()) {
    const amount = Number(cost);
    if (!Number.isFinite(amount) || amount <= 0 || amount > size) {
      throw new RangeError('Token reservation cost must be positive and no greater than capacity.');
    }
    refill(at);
    if (pending.size >= maxPending || tokens + Number.EPSILON < amount) {
      return { allowed: false, reason: pending.size >= maxPending ? 'reservation_limit' : 'rate_limited' };
    }
    tokens -= amount;
    const id = ++nextId;
    pending.set(id, amount);
    return { allowed: true, id, cost: amount, bucket: identity };
  }

  function commit(reservation) {
    if (reservation?.bucket !== identity || !pending.has(reservation.id)) return false;
    pending.delete(reservation.id);
    return true;
  }

  function rollback(reservation, at = now()) {
    if (reservation?.bucket !== identity || !pending.has(reservation.id)) return false;
    refill(at);
    tokens = Math.min(size, tokens + pending.get(reservation.id));
    pending.delete(reservation.id);
    return true;
  }

  return {
    reserve,
    commit,
    rollback,
    snapshot(at = now()) {
      refill(at);
      return { capacity: size, available: Number(tokens.toFixed(6)), refillPerSecond: rate, pending: pending.size };
    }
  };
}

export function createSlidingWindowCounter({
  limit,
  windowMs = 60_000,
  maxKeys = 2000,
  maxPending = 4096
} = {}) {
  const threshold = Number(limit);
  const duration = Number(windowMs);
  if (!Number.isFinite(threshold) || threshold <= 0 || !Number.isFinite(duration) || duration <= 0 ||
      !Number.isInteger(maxKeys) || maxKeys < 1 || !Number.isInteger(maxPending) || maxPending < 1) {
    throw new RangeError('Sliding-window limits and capacities must be positive.');
  }
  const identity = Symbol('sliding-window-counter');
  const states = new Map();
  const pending = new Map();
  const pendingByKey = new Map();
  let nextId = 0;

  function touch(key, state) {
    states.delete(key);
    states.set(key, state);
  }

  function getState(key, now) {
    let state = states.get(key);
    const windowId = Math.floor(now / duration);
    if (!state) {
      if (states.size >= maxKeys) {
        const evictable = [...states.keys()].find(candidate => !pendingByKey.has(candidate));
        if (evictable === undefined) return null;
        states.delete(evictable);
      }
      state = { windowId, currentCount: 0, previousCount: 0 };
    } else if (windowId > state.windowId) {
      const gap = windowId - state.windowId;
      state.previousCount = gap === 1 ? state.currentCount : 0;
      state.currentCount = 0;
      state.windowId = windowId;
    }
    touch(key, state);
    return state;
  }

  function reserve(keyValue, cost = 1, at = Date.now()) {
    const key = String(keyValue ?? '');
    const amount = Number(cost);
    const now = Number(at);
    if (!key || key.length > 256 || !Number.isFinite(amount) || amount <= 0 || amount > threshold ||
        !Number.isFinite(now) || now < 0) {
      throw new RangeError('Sliding-window reservation arguments are invalid.');
    }
    if (pending.size >= maxPending) return { allowed: false, reason: 'reservation_limit' };
    const state = getState(key, now);
    if (!state) return { allowed: false, reason: 'state_capacity' };
    const fraction = clamp((now - state.windowId * duration) / duration, 0, 1);
    const estimated = state.previousCount * (1 - fraction) + state.currentCount;
    if (estimated + amount > threshold + Number.EPSILON) {
      return { allowed: false, reason: 'rate_limited', estimated };
    }
    state.currentCount += amount;
    const id = ++nextId;
    pending.set(id, { key, amount, windowId: state.windowId });
    pendingByKey.set(key, (pendingByKey.get(key) || 0) + 1);
    return { allowed: true, id, key, cost: amount, windowId: state.windowId, counter: identity };
  }

  function finish(reservation, rollback) {
    if (reservation?.counter !== identity || !pending.has(reservation.id)) return false;
    const item = pending.get(reservation.id);
    if (rollback) {
      const state = states.get(item.key);
      if (state && state.windowId === item.windowId) state.currentCount = Math.max(0, state.currentCount - item.amount);
      else if (state && state.windowId === item.windowId + 1) state.previousCount = Math.max(0, state.previousCount - item.amount);
    }
    pending.delete(reservation.id);
    const remaining = (pendingByKey.get(item.key) || 1) - 1;
    if (remaining > 0) pendingByKey.set(item.key, remaining);
    else pendingByKey.delete(item.key);
    return true;
  }

  return {
    reserve,
    commit(reservation) { return finish(reservation, false); },
    rollback(reservation) { return finish(reservation, true); },
    snapshot() {
      return { keys: states.size, pending: pending.size, limit: threshold, windowMs: duration, maxKeys };
    },
    clear() {
      states.clear();
      pending.clear();
      pendingByKey.clear();
    }
  };
}

const DEFAULT_WEIGHTS = Object.freeze({
  availability: 0.30,
  recentSuccess: 0.35,
  latency: 0.20,
  quotaEfficiency: 0.15
});

function validateWeights(weights = DEFAULT_WEIGHTS) {
  const normalized = {};
  let total = 0;
  for (const key of Object.keys(DEFAULT_WEIGHTS)) {
    const value = Number(weights[key]);
    if (!Number.isFinite(value) || value < 0) throw new RangeError('Provider score weights must be non-negative finite numbers.');
    normalized[key] = value;
    total += value;
  }
  if (Math.abs(total - 1) > 1e-6) throw new RangeError('Provider score weights must sum to 1.');
  return normalized;
}

export function createRobustAnomalyDetector({
  capacity = 100,
  alpha = 0.2,
  robustThreshold = 3.5,
  minimumTrendDelta = 50
} = {}) {
  const maxSamples = Math.max(5, Math.trunc(Number(capacity) || 100));
  const samples = [];
  let average = null;

  return {
    observe(value) {
      const sample = Number(value);
      if (!Number.isFinite(sample)) throw new TypeError('Anomaly samples must be finite.');
      const center = median(samples);
      const deviations = samples.map(item => Math.abs(item - center));
      const mad = median(deviations);
      const scaleFloor = Math.max(1, Math.abs(center) * 0.01);
      const scale = mad > 0 ? mad : scaleFloor;
      const robustZ = samples.length < 5 ? 0 : 0.6745 * (sample - center) / scale;
      const nextAverage = ewma(average, sample, alpha);
      const trendDelta = Math.abs(sample - (average ?? center));
      const anomalous = samples.length >= 5 &&
        Math.abs(robustZ) >= robustThreshold &&
        trendDelta >= Math.max(minimumTrendDelta, Math.abs(average ?? center) * 0.25);

      samples.push(sample);
      if (samples.length > maxSamples) samples.shift();
      average = nextAverage;
      return {
        anomalous,
        value: sample,
        median: center,
        mad,
        robustZ: Number(robustZ.toFixed(3)),
        ewma: Number(nextAverage.toFixed(3)),
        trendDelta: Number(trendDelta.toFixed(3))
      };
    },
    snapshot() {
      return { samples: samples.length, capacity: maxSamples, ewma: average };
    }
  };
}

export function createProviderHealth({
  weights = DEFAULT_WEIGHTS,
  latencyTargetMs = 12_000,
  failureThreshold = 3,
  cooldownMs = 15_000,
  maxCooldownMs = 120_000,
  latencySampleCapacity = 512,
  now = Date.now,
  onChange = null,
  probeTimeoutMs = 35_000
} = {}) {
  const scoreWeights = validateWeights(weights);
  const providers = new Map();
  const incidents = new Map();
  const probeWaiters = new Map();
  const boundedProbeTimeoutMs = Math.max(1_000, Math.min(120_000, Math.trunc(Number(probeTimeoutMs) || 35_000)));
  let incidentSequence = 0;
  let recoveryDurationTotalMs = 0;
  let recoveryCount = 0;

  function notifyChanged() {
    if (typeof onChange === 'function') {
      try { onChange(snapshot()); } catch {}
    }
    for (const [provider, waiters] of [...probeWaiters.entries()]) {
      const state = providers.get(provider);
      if (state?.probeInFlight) continue;
      for (const waiter of [...waiters]) waiter.finish(true);
    }
  }

  function stateFor(provider) {
    const key = String(provider);
    let state = providers.get(key);
    if (!state) {
      state = {
        name: key,
        requests: 0,
        successes: 0,
        failures: 0,
        consecutiveFailures: 0,
        successEwma: null,
        latencyEwmaMs: null,
        latencies: [],
        latencyIndex: 0,
        statuses: Object.create(null),
        circuit: 'CLOSED',
        openedAt: null,
        openUntil: 0,
        openCount: 0,
        probeInFlight: false,
        probeStartedAt: null,
        hardBlockedReason: null,
        anomaly: createRobustAnomalyDetector()
      };
      providers.set(key, state);
    }
    return state;
  }

  function statusKey(status, category) {
    const code = Number(status);
    if (Number.isInteger(code) && code >= 100 && code <= 599) return 'http_' + code;
    return String(category || 'unknown').slice(0, 40);
  }

  function addIncident(provider, category, status, severity, timestamp) {
    const fingerprint = provider + ':' + category + ':' + (status || 'none');
    let incident = incidents.get(fingerprint);
    if (!incident) {
      if (incidents.size >= 100) {
        const first = incidents.keys().next().value;
        incidents.delete(first);
      }
      incident = {
        id: ++incidentSequence,
        fingerprint,
        subsystem: 'ai-provider',
        correlatedProvider: provider,
        firstObservedAt: new Date(timestamp).toISOString(),
        lastObservedAt: new Date(timestamp).toISOString(),
        occurrenceCount: 0,
        severity,
        recoveryStatus: 'open',
        recoveredAt: null
      };
      incidents.set(fingerprint, incident);
    }
    incident.lastObservedAt = new Date(timestamp).toISOString();
    incident.occurrenceCount += 1;
    if (severity === 'critical' || (severity === 'high' && incident.severity === 'medium')) incident.severity = severity;
    incident.recoveryStatus = 'open';
    incident.recoveredAt = null;
  }

  function closeIncidents(provider, timestamp) {
    for (const incident of incidents.values()) {
      if (incident.correlatedProvider !== provider || incident.recoveryStatus !== 'open') continue;
      incident.recoveryStatus = 'recovered';
      incident.recoveredAt = new Date(timestamp).toISOString();
    }
  }

  function record(provider, success, latencyMs, details = {}, at = now()) {
    const state = stateFor(provider);
    const timestamp = Number(at);
    const latency = Math.max(0, Number(latencyMs) || 0);
    state.requests += 1;
    state.successEwma = ewma(state.successEwma, success ? 1 : 0, 0.25);
    state.latencyEwmaMs = ewma(state.latencyEwmaMs, latency, 0.25);
    if (state.latencies.length < latencySampleCapacity) state.latencies.push(latency);
    else {
      state.latencies[state.latencyIndex] = latency;
      state.latencyIndex = (state.latencyIndex + 1) % latencySampleCapacity;
    }
    const category = String(details.category || (success ? 'success' : 'unknown')).slice(0, 40);
    const status = details.status ?? (success ? 200 : null);
    const key = statusKey(status, category);
    if (Object.keys(state.statuses).length < 24 || Object.hasOwn(state.statuses, key)) {
      state.statuses[key] = (state.statuses[key] || 0) + 1;
    } else {
      state.statuses.other = (state.statuses.other || 0) + 1;
    }

    const anomaly = state.anomaly.observe(latency);
    if (anomaly.anomalous) addIncident(String(provider), 'latency_spike', null, 'high', timestamp);
    if (success) {
      state.successes += 1;
      state.consecutiveFailures = 0;
      if (state.circuit !== 'CLOSED' || state.openedAt !== null) {
        if (state.openedAt !== null) {
          recoveryDurationTotalMs += Math.max(0, timestamp - state.openedAt);
          recoveryCount += 1;
        }
        state.circuit = 'CLOSED';
        state.openedAt = null;
        state.openUntil = 0;
        state.openCount = 0;
        state.probeInFlight = false;
        state.probeStartedAt = null;
        state.hardBlockedReason = null;
      }
      closeIncidents(String(provider), timestamp);
    } else {
      state.failures += 1;
      state.consecutiveFailures += 1;
      const statusCode = Number(status);
      const modelUnavailable = statusCode === 404 ||
        (category === 'invalid_request_or_model' &&
          /(?:model|deployment).{0,48}(?:not found|unsupported|invalid|unknown|does not exist)/iu.test(String(details.message || '')));
      const hardFailure = category === 'authentication' || modelUnavailable;
      const severity = hardFailure || statusCode === 429 ? 'high'
        : statusCode >= 500 || category === 'timeout' || category === 'network' ? 'medium' : 'low';
      addIncident(String(provider), category, status, severity, timestamp);
      if (hardFailure) state.hardBlockedReason = category;
      if (state.hardBlockedReason || state.circuit === 'HALF_OPEN' || state.consecutiveFailures >= failureThreshold) {
        state.openCount += 1;
        state.circuit = 'OPEN';
        state.openedAt = timestamp;
        state.openUntil = state.hardBlockedReason
          ? Number.POSITIVE_INFINITY
          : timestamp + Math.min(maxCooldownMs, cooldownMs * (2 ** Math.max(0, state.openCount - 1)));
        // Keep the half-open lease held until runProvider's finally block.
        // A transient first-attempt failure can still be retried by this same
        // request; other requests must wait for that complete probe outcome.
      }
    }
    notifyChanged();
    return anomaly;
  }

  function canAttempt(provider, at = now()) {
    const state = stateFor(provider);
    const timestamp = Number(at);
    if (state.probeInFlight) {
      const probeAge = timestamp - Number(state.probeStartedAt);
      if (Number.isFinite(probeAge) && probeAge >= boundedProbeTimeoutMs) {
        // A request that outlives its bounded provider timeout must not leave
        // the circuit permanently busy. Expire the lease and cool the circuit.
        state.probeInFlight = false;
        state.probeStartedAt = null;
        if (!state.hardBlockedReason) {
          state.openCount += 1;
          state.circuit = 'OPEN';
          state.openedAt = timestamp;
          state.openUntil = timestamp + Math.min(maxCooldownMs, cooldownMs * (2 ** Math.max(0, state.openCount - 1)));
          addIncident(String(provider), 'probe_lease_timeout', null, 'high', timestamp);
        }
        notifyChanged();
      } else if (!state.hardBlockedReason) {
        return { allowed: false, state: state.circuit, reason: 'probe_in_flight' };
      }
    }
    if (state.hardBlockedReason) return { allowed: false, state: state.circuit, reason: state.hardBlockedReason };
    if (state.circuit === 'OPEN') {
      if (timestamp < state.openUntil) return { allowed: false, state: 'OPEN', retryAt: state.openUntil };
      state.circuit = 'HALF_OPEN';
    }
    if (state.circuit === 'HALF_OPEN') {
      state.probeInFlight = true;
      state.probeStartedAt = timestamp;
      notifyChanged();
    }
    return { allowed: true, state: state.circuit };
  }

  function waitForProbe(provider, timeoutMs = 15_000) {
    const key = String(provider);
    const state = stateFor(key);
    if (!state.probeInFlight) return Promise.resolve(true);
    const timeout = Math.max(0, Math.min(60_000, Math.trunc(Number(timeoutMs) || 0)));
    if (timeout === 0) return Promise.resolve(false);
    return new Promise(resolve => {
      let waiters = probeWaiters.get(key);
      if (!waiters) {
        waiters = new Set();
        probeWaiters.set(key, waiters);
      }
      const waiter = {
        timer: null,
        finish(settled) {
          if (!waiters.has(waiter)) return;
          waiters.delete(waiter);
          if (!waiters.size) probeWaiters.delete(key);
          if (waiter.timer) clearTimeout(waiter.timer);
          resolve(Boolean(settled));
        }
      };
      waiters.add(waiter);
      waiter.timer = setTimeout(() => waiter.finish(false), timeout);
      // Recheck after registration; no probe completion may be missed.
      if (!stateFor(key).probeInFlight) waiter.finish(true);
    });
  }

  function score(provider, { quotaHeadroom = 1, costEfficiency = 1, taskAffinity = 0.5 } = {}) {
    const state = stateFor(provider);
    if (state.hardBlockedReason || state.circuit === 'OPEN') return 0;
    const availability = state.requests ? state.successes / state.requests : 0.5;
    const recentSuccess = state.successEwma ?? 0.5;
    const latencyScore = state.latencyEwmaMs === null
      ? 0.5
      : 1 - clamp(state.latencyEwmaMs / Math.max(1, latencyTargetMs), 0, 1);
    const quotaScore = clamp(quotaHeadroom, 0, 1) * clamp(costEfficiency, 0, 1);
    const healthScore = scoreWeights.availability * availability +
      scoreWeights.recentSuccess * recentSuccess +
      scoreWeights.latency * latencyScore +
      scoreWeights.quotaEfficiency * quotaScore;
    // Task affinity is intentionally a small tie-breaker; circuit, reliability,
    // latency and remaining quota remain the dominant routing signals.
    return healthScore + (clamp(taskAffinity, 0, 1) - 0.5) * 0.06;
  }

  function rank(candidates, options = {}) {
    return candidates.map((provider, index) => ({ provider, index, score: score(provider, options[provider] || {}) }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map(item => item.provider);
  }

  function snapshot() {
    return {
      sampledAt: new Date(Number(now())).toISOString(),
      providers: Object.fromEntries([...providers].map(([name, state]) => {
        const values = state.latencies;
        return [name, {
          requests: state.requests,
          successes: state.successes,
          failures: state.failures,
          availability: state.requests ? Number((state.successes / state.requests).toFixed(4)) : null,
          errorRate: state.requests ? Number((state.failures / state.requests).toFixed(4)) : 0,
          recentSuccessEwma: state.successEwma,
          latencyEwmaMs: state.latencyEwmaMs,
          p50Ms: percentile(values, 0.50),
          p95Ms: percentile(values, 0.95),
          p99Ms: percentile(values, 0.99),
          statusDistribution: { ...state.statuses },
          latencySamples: [...state.latencies],
          consecutiveFailures: state.consecutiveFailures,
          circuit: state.circuit,
          openedAt: state.openedAt === null ? null : new Date(state.openedAt).toISOString(),
          openUntilAt: Number.isFinite(state.openUntil) && state.openUntil > 0 ? new Date(state.openUntil).toISOString() : null,
          openCount: state.openCount,
          hardBlockedReason: state.hardBlockedReason
        }];
      })),
      incidents: [...incidents.values()].map(item => ({ ...item })),
      recovery: {
        count: recoveryCount,
        mttrMs: recoveryCount ? Math.round(recoveryDurationTotalMs / recoveryCount) : null
      }
    };
  }

  function restore(saved, { probeAuthenticationBlocks = false } = {}) {
    if (!saved || typeof saved !== 'object' || !saved.providers || typeof saved.providers !== 'object') return false;
    providers.clear();
    for (const [name, raw] of Object.entries(saved.providers).slice(0, 8)) {
      if (!/^[a-z][a-z0-9_-]{0,31}$/iu.test(name) || !raw || typeof raw !== 'object') continue;
      const state = stateFor(name);
      const count = value => Math.max(0, Math.min(1_000_000_000, Math.trunc(Number(value) || 0)));
      state.requests = count(raw.requests);
      state.successes = Math.min(state.requests, count(raw.successes));
      state.failures = Math.min(state.requests, count(raw.failures));
      state.consecutiveFailures = Math.min(1_000_000, count(raw.consecutiveFailures));
      state.successEwma = raw.recentSuccessEwma !== null && raw.recentSuccessEwma !== undefined && Number.isFinite(Number(raw.recentSuccessEwma))
        ? clamp(Number(raw.recentSuccessEwma), 0, 1) : null;
      state.latencyEwmaMs = raw.latencyEwmaMs !== null && raw.latencyEwmaMs !== undefined && Number.isFinite(Number(raw.latencyEwmaMs))
        ? Math.max(0, Number(raw.latencyEwmaMs)) : null;
      state.latencies = (Array.isArray(raw.latencySamples) ? raw.latencySamples : []).slice(-latencySampleCapacity)
        .map(Number).filter(value => Number.isFinite(value) && value >= 0);
      state.latencyIndex = state.latencies.length >= latencySampleCapacity ? 0 : state.latencies.length;
      state.statuses = Object.create(null);
      for (const [key, value] of Object.entries(raw.statusDistribution || {}).slice(0, 24)) {
        if (/^[a-z0-9_-]{1,40}$/iu.test(key)) state.statuses[key] = count(value);
      }
      state.circuit = ['CLOSED', 'OPEN', 'HALF_OPEN'].includes(raw.circuit) ? raw.circuit : 'CLOSED';
      state.openedAt = Number.isFinite(Date.parse(raw.openedAt)) ? Date.parse(raw.openedAt) : null;
      const openUntil = Date.parse(raw.openUntilAt);
      state.openUntil = Number.isFinite(openUntil) ? openUntil : (state.circuit === 'OPEN' ? Number(now()) + cooldownMs : 0);
      state.openCount = Math.min(1000, count(raw.openCount));
      state.hardBlockedReason = ['authentication', 'invalid_request_or_model', 'unsupported_model'].includes(raw.hardBlockedReason)
        ? raw.hardBlockedReason : null;
      if (probeAuthenticationBlocks && state.hardBlockedReason === 'authentication') {
        // Credentials are loaded from the current process environment. A prior
        // 401/403 must not remain an eternal block after an owner updates them
        // and restarts the service. Permit exactly one half-open validation probe.
        state.hardBlockedReason = null;
        state.circuit = 'HALF_OPEN';
        state.openUntil = 0;
      }
      if (state.hardBlockedReason) {
        state.circuit = 'OPEN';
        state.openUntil = Number.POSITIVE_INFINITY;
      } else if (state.circuit === 'OPEN' && state.openUntil <= Number(now())) {
        state.circuit = 'HALF_OPEN';
      }
      // Probe leases are process-local and never restored across restarts.
      state.probeInFlight = false;
      state.probeStartedAt = null;
    }
    incidents.clear();
    for (const item of (Array.isArray(saved.incidents) ? saved.incidents : []).slice(-100)) {
      if (!item || typeof item !== 'object' || typeof item.fingerprint !== 'string') continue;
      const fingerprint = item.fingerprint.slice(0, 180);
      incidents.set(fingerprint, {
        id: Number(item.id) || ++incidentSequence,
        fingerprint,
        subsystem: String(item.subsystem || 'ai-provider').slice(0, 40),
        correlatedProvider: String(item.correlatedProvider || '').slice(0, 32),
        firstObservedAt: String(item.firstObservedAt || ''),
        lastObservedAt: String(item.lastObservedAt || ''),
        occurrenceCount: Math.max(1, Math.trunc(Number(item.occurrenceCount) || 1)),
        severity: ['low', 'medium', 'high', 'critical'].includes(item.severity) ? item.severity : 'low',
        recoveryStatus: item.recoveryStatus === 'recovered' ? 'recovered' : 'open',
        recoveredAt: item.recoveredAt ? String(item.recoveredAt) : null
      });
      incidentSequence = Math.max(incidentSequence, Number(item.id) || 0);
    }
    recoveryCount = Math.max(0, Math.trunc(Number(saved.recovery?.count) || 0));
    recoveryDurationTotalMs = recoveryCount && Number.isFinite(Number(saved.recovery?.mttrMs))
      ? Math.max(0, Number(saved.recovery.mttrMs)) * recoveryCount : 0;
    return true;
  }

  function cancelAttempt(provider) {
    const state = stateFor(provider);
    if (state.probeInFlight) {
      state.probeInFlight = false;
      state.probeStartedAt = null;
      notifyChanged();
    }
    return true;
  }

  return {
    canAttempt,
    waitForProbe,
    restore,
    cancelAttempt,
    score,
    rank,
    recordSuccess(provider, latencyMs, status = 200, at = now()) {
      return record(provider, true, latencyMs, { status, category: 'success' }, at);
    },
    recordFailure(provider, latencyMs, details = {}, at = now()) {
      return record(provider, false, latencyMs, details, at);
    },
    snapshot
  };
}
