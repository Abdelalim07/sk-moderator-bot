const utcDay = (date = new Date()) => date.toISOString().slice(0, 10);
const utcMonth = (date = new Date()) => date.toISOString().slice(0, 7);
const groqWindowsByDatabase = new WeakMap();

export function reserveGroqRequest(db, estimatedTokens, config, now = Date.now()) {
  if (!db || (typeof db !== 'object' && typeof db !== 'function')) throw new TypeError('A database instance is required for Groq quota accounting.');
  const groqWindow = groqWindowsByDatabase.get(db) || [];
  while (groqWindow.length && now - groqWindow[0].at >= 60_000) groqWindow.shift();
  const rolling = groqWindow.reduce((sum, item) => sum + item.tokens, 0);
  const nextTokens = Math.max(1, Math.ceil(estimatedTokens));
  const minutePeriod = String(Math.floor(now / 60_000));
  const observedTokenLimit = db.getUsage('groq', 'limit_tokens', minutePeriod);
  const observedTokenRemaining = db.getUsage('groq', 'remaining_tokens', minutePeriod);
  const tokenLimit = observedTokenLimit > 0 ? Math.min(config.groqTpmLimit, Math.floor(observedTokenLimit * 0.9)) : config.groqTpmLimit;
  if ((observedTokenLimit > 0 && observedTokenRemaining / observedTokenLimit <= 0.1) || rolling + nextTokens > tokenLimit) return { allowed: false, reason: 'Groq 90% TPM safety threshold reached.' };
  const period = utcDay(new Date(now));
  const used = db.getUsage('groq', 'requests', period);
  const observedRequestLimit = db.getUsage('groq', 'limit_requests', period);
  const observedRequestRemaining = db.getUsage('groq', 'remaining_requests', period);
  const dailyLimit = observedRequestLimit > 0 ? Math.min(config.groqDailyLimit, Math.floor(observedRequestLimit * 0.9)) : config.groqDailyLimit;
  if ((observedRequestLimit > 0 && observedRequestRemaining / observedRequestLimit <= 0.1) || used >= dailyLimit) return { allowed: false, reason: 'Groq 90% daily request safety threshold reached.' };
  db.incrementUsage('groq', 'requests', period, 1);
  const windowEntry = { at: now, tokens: nextTokens };
  groqWindow.push(windowEntry);
  groqWindowsByDatabase.set(db, groqWindow);
  return { allowed: true, used: used + 1, limit: config.groqDailyLimit, windowEntry };
}

export function reconcileGroqRequest(reservation, usage) {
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
  return true;
}

export function reserveTavilyCredit(db, config, now = new Date()) {
  const period = utcMonth(now);
  const used = db.getUsage('tavily', 'credits', period);
  if (used + 1 > config.tavilyMonthlyLimit) return { allowed: false, reason: 'Tavily 90% monthly safety threshold reached.' };
  db.incrementUsage('tavily', 'credits', period, 1);
  return { allowed: true, used: used + 1, limit: config.tavilyMonthlyLimit };
}

export function reserveExaSearch(db, config, now = new Date()) {
  const period = utcMonth(now);
  const used = db.getUsage('exa', 'micros_usd', period);
  const requestCost = 4000;
  if (used + requestCost > config.exaMonthlyMicrosLimit) return { allowed: false, reason: 'Exa 90% monthly credit safety threshold reached.' };
  db.incrementUsage('exa', 'micros_usd', period, requestCost);
  return { allowed: true, usedMicros: used + requestCost, limitMicros: config.exaMonthlyMicrosLimit };
}

export function reserveJinaRequest(db, config, now = Date.now()) {
  const period = String(Math.floor(now / 60_000));
  const used = db.getUsage('jina', 'requests', period);
  if (used + 1 > config.jinaRpmLimit) return { allowed: false, reason: 'Jina 90% per-minute safety threshold reached.' };
  db.incrementUsage('jina', 'requests', period, 1);
  return { allowed: true, used: used + 1, limit: config.jinaRpmLimit };
}

export function estimateCloudflareNeurons(inputTokens, outputTokens, config) {
  const inputNeurons = Math.max(0, Number(inputTokens) || 0) * config.cfInputNeuronsPerMillion / 1_000_000;
  const outputNeurons = Math.max(0, Number(outputTokens) || 0) * config.cfOutputNeuronsPerMillion / 1_000_000;
  return Math.max(1, Math.ceil(inputNeurons + outputNeurons));
}

export function reserveCloudflareRequest(db, estimatedInputTokens, maxOutputTokens, config, now = new Date()) {
  const period = utcDay(now);
  const used = db.getUsage('cloudflare', 'neurons', period);
  const estimate = estimateCloudflareNeurons(estimatedInputTokens, maxOutputTokens, config);
  if (used + estimate > config.cfDailyNeuronLimit) return { allowed: false, reason: 'Cloudflare 90% daily neuron safety threshold reached.' };
  db.incrementUsage('cloudflare', 'neurons', period, estimate);
  return { allowed: true, period, reservedNeurons: estimate, used: used + estimate, limit: config.cfDailyNeuronLimit };
}
