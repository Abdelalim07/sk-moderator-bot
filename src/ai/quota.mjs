const utcDay = (date = new Date()) => date.toISOString().slice(0, 10);
const utcMonth = (date = new Date()) => date.toISOString().slice(0, 7);
const groqWindowsByDatabase = new WeakMap();

export function reserveGroqRequest(db, estimatedTokens, config, now = Date.now()) {
  if (!db || typeof db.reserveQuotaWindow !== 'function' || typeof db.reserveUsageLimit !== 'function') {
    throw new TypeError('The durable quota store is required for Groq request admission.');
  }
  const nextTokens = Math.max(1, Math.ceil(estimatedTokens));
  const minutePeriod = String(Math.floor(now / 60_000));
  const observedTokenLimit = db.getUsage('groq', 'limit_tokens', minutePeriod);
  const observedTokenRemaining = db.getUsage('groq', 'remaining_tokens', minutePeriod);
  const tokenLimit = observedTokenLimit > 0 ? Math.min(config.groqTpmLimit, Math.floor(observedTokenLimit * 0.9)) : config.groqTpmLimit;
  const nextMinute = Math.floor(now / 60_000) * 60_000 + 60_000;
  if (observedTokenLimit > 0 && observedTokenRemaining / observedTokenLimit <= 0.1) {
    return { allowed: false, category: 'quota_exhausted', retryAt: nextMinute, reason: 'Groq token capacity is temporarily exhausted.' };
  }
  const tokenReservation = db.reserveQuotaWindow({
    provider: 'groq', metric: 'tokens', amount: nextTokens, limit: tokenLimit, windowMs: 60_000, now
  });
  if (!tokenReservation.allowed) {
    return { allowed: false, category: 'quota_exhausted', retryAt: tokenReservation.retryAt || nextMinute, reason: 'Groq token capacity is temporarily exhausted.' };
  }

  const period = utcDay(new Date(now));
  const observedRequestLimit = db.getUsage('groq', 'limit_requests', period);
  const observedRequestRemaining = db.getUsage('groq', 'remaining_requests', period);
  const dailyLimit = observedRequestLimit > 0 ? Math.min(config.groqDailyLimit, Math.floor(observedRequestLimit * 0.9)) : config.groqDailyLimit;
  const nextDay = Date.parse(period + 'T00:00:00.000Z') + 86_400_000;
  if (observedRequestLimit > 0 && observedRequestRemaining / observedRequestLimit <= 0.1) {
    db.releaseQuotaWindow(tokenReservation.id);
    return { allowed: false, category: 'quota_exhausted', retryAt: nextDay, reason: 'Groq daily request capacity is temporarily exhausted.' };
  }
  const daily = db.reserveUsageLimit('groq', 'requests', period, 1, dailyLimit, now);
  if (!daily.allowed) {
    db.releaseQuotaWindow(tokenReservation.id);
    return { allowed: false, category: 'quota_exhausted', retryAt: nextDay, reason: 'Groq daily request capacity is temporarily exhausted.' };
  }
  const windowEntry = { id: tokenReservation.id, at: now, tokens: nextTokens, expiresAt: tokenReservation.expiresAt };
  return { allowed: true, used: daily.used, limit: config.groqDailyLimit, windowEntry, period };
}

export function estimateAnthropicCostMicros({ inputTokens = 0, outputTokens = 0, cacheCreationInputTokens = 0, cacheReadInputTokens = 0 } = {}) {
  const input = Math.max(0, Number(inputTokens) || 0);
  const output = Math.max(0, Number(outputTokens) || 0);
  const cacheWrite = Math.max(0, Number(cacheCreationInputTokens) || 0);
  const cacheRead = Math.max(0, Number(cacheReadInputTokens) || 0);
  // Claude Sonnet 5.5 standard API rates, expressed as micro-USD per token.
  return Math.ceil(input * 2 + cacheWrite * 2.5 + cacheRead * 0.1 + output * 10);
}

export function reserveAnthropicRequest(db, estimatedInputTokens, maxOutputTokens, config, now = new Date()) {
  if (!db || typeof db.getUsage !== 'function' || typeof db.incrementUsage !== 'function') {
    throw new TypeError('A database instance is required for Anthropic spend accounting.');
  }
  const cap = Math.max(0, Number(config.anthropicMonthlyCapMicros) || 0);
  if (cap <= 0) return { allowed: false, reason: 'Anthropic is disabled because its monthly spend cap is zero.' };
  const period = utcMonth(now);
  // Reserve at the higher cache-write rate and full configured output budget.
  const reservedMicros = estimateAnthropicCostMicros({
    cacheCreationInputTokens: Math.max(1, Number(estimatedInputTokens) || 0),
    outputTokens: Math.max(1, Number(maxOutputTokens) || 0)
  });
  const reservation = db.reserveUsageLimit('anthropic', 'micro_usd', period, reservedMicros, cap, now.getTime());
  if (!reservation.allowed) {
    return { allowed: false, category: 'quota_exhausted', reason: 'Anthropic monthly spend capacity is exhausted; using configured alternate providers.' };
  }
  return { allowed: true, period, reservedMicros, used: reservation.used, cap };
}

export function reconcileAnthropicRequest(db, reservation, usage) {
  if (!reservation?.allowed || !reservation.period || !usage || typeof usage !== 'object') return false;
  const inputTokens = Number(usage.input_tokens);
  const outputTokens = Number(usage.output_tokens);
  const cacheCreationInputTokens = Number(usage.cache_creation_input_tokens || 0);
  const cacheReadInputTokens = Number(usage.cache_read_input_tokens || 0);
  if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens) ||
      inputTokens < 0 || outputTokens < 0 ||
      !Number.isFinite(cacheCreationInputTokens) || !Number.isFinite(cacheReadInputTokens)) return false;
  const actualMicros = estimateAnthropicCostMicros({
    inputTokens, outputTokens, cacheCreationInputTokens, cacheReadInputTokens
  });
  db.reconcileUsageReservation('anthropic', 'micro_usd', reservation.period, reservation.reservedMicros, actualMicros);
  return true;
}

export function releaseGroqRequest(db, reservation) {
  const id = reservation?.windowEntry?.id;
  if (!id || typeof db?.releaseQuotaWindow !== 'function') return false;
  return db.releaseQuotaWindow(id);
}

export function reconcileGroqRequest(reservation, usage, db = null) {
  const entry = reservation?.windowEntry;
  if (!entry || !usage || typeof usage !== 'object') return false;
  const total = Number(usage.total_tokens);
  const prompt = Number(usage.prompt_tokens);
  const completion = Number(usage.completion_tokens);
  const measured = Number.isFinite(total) && total > 0
    ? total
    : Number.isFinite(prompt) && prompt >= 0 && Number.isFinite(completion) && completion >= 0
      ? prompt + completion
      : NaN;
  if (!Number.isFinite(measured) || measured <= 0) return false;
  // Replace the conservative preflight reservation with the usage the API actually reported.
  entry.tokens = Math.max(1, Math.ceil(measured));
  if (typeof db?.reconcileQuotaWindow === 'function') db.reconcileQuotaWindow(entry.id, entry.tokens);
  return true;
}

export function reserveTavilyCredit(db, config, now = new Date()) {
  const period = utcMonth(now);
  const reservation = db.reserveUsageLimit('tavily', 'credits', period, 1, Number(config.tavilyMonthlyLimit) || 0, now instanceof Date ? now.getTime() : Number(now));
  if (!reservation.allowed) return { allowed: false, reason: 'Tavily monthly credit capacity is exhausted.', used: reservation.used, limit: reservation.limit };
  return { allowed: true, used: reservation.used, limit: reservation.limit };
}

export function reserveExaSearch(db, config, now = new Date()) {
  const period = utcMonth(now);
  const requestCost = 4000;
  const reservation = db.reserveUsageLimit('exa', 'micros_usd', period, requestCost, Number(config.exaMonthlyMicrosLimit) || 0, now instanceof Date ? now.getTime() : Number(now));
  if (!reservation.allowed) return { allowed: false, reason: 'Exa monthly credit capacity is exhausted.', usedMicros: reservation.used, limitMicros: reservation.limit };
  return { allowed: true, usedMicros: reservation.used, limitMicros: reservation.limit };
}

export function reserveJinaRequest(db, config, now = Date.now()) {
  const period = String(Math.floor(Number(now) / 60_000));
  const reservation = db.reserveUsageLimit('jina', 'requests', period, 1, Number(config.jinaRpmLimit) || 0, Number(now));
  if (!reservation.allowed) return { allowed: false, reason: 'Jina per-minute request capacity is exhausted.', used: reservation.used, limit: reservation.limit };
  return { allowed: true, used: reservation.used, limit: reservation.limit };
}

export function estimateCloudflareNeurons(inputTokens, outputTokens, config) {
  const inputNeurons = Math.max(0, Number(inputTokens) || 0) * config.cfInputNeuronsPerMillion / 1_000_000;
  const outputNeurons = Math.max(0, Number(outputTokens) || 0) * config.cfOutputNeuronsPerMillion / 1_000_000;
  return Math.max(1, Math.ceil(inputNeurons + outputNeurons));
}

export function reserveCloudflareRequest(db, estimatedInputTokens, maxOutputTokens, config, now = new Date()) {
  const instant = now instanceof Date ? now.getTime() : Number(now);
  const period = utcDay(new Date(instant));
  const estimate = estimateCloudflareNeurons(estimatedInputTokens, maxOutputTokens, config);
  const limit = Math.max(0, Number(config.cfDailyNeuronLimit) || 0);
  const reservation = db.reserveUsageLimit('cloudflare', 'neurons', period, estimate, limit, instant);
  if (!reservation.allowed) {
    const nextDay = Date.parse(period + 'T00:00:00.000Z') + 86_400_000;
    return { allowed: false, category: 'quota_exhausted', retryAt: nextDay, reason: 'Cloudflare daily inference capacity is temporarily exhausted.' };
  }
  return { allowed: true, period, reservedNeurons: estimate, used: reservation.used, limit };
}
