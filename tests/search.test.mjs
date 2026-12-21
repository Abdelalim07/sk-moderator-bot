import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebResearch } from '../src/ai/search.mjs';

function fakeDb() {
  const values = new Map();
  return {
    getUsage(provider, metric, period) { return values.get([provider, metric, period].join(':')) || 0; },
    incrementUsage(provider, metric, period, amount) {
      const key = [provider, metric, period].join(':');
      values.set(key, (values.get(key) || 0) + amount);
    },
    reserveUsageLimit(provider, metric, period, amount, limit) {
      const key = [provider, metric, period].join(':');
      const used = values.get(key) || 0;
      if (used + amount > limit) return { allowed: false, used, limit };
      values.set(key, used + amount);
      return { allowed: true, used: used + amount, limit };
    }
  };
}

test('missing Tavily and Exa keys return the exact setup error', async () => {
  const web = createWebResearch({
    config: { tavilyKey: '', exaKey: '', requestTimeoutMs: 1000 },
    db: fakeDb(),
    fetchImpl: async () => { throw new Error('Unexpected network request'); },
    promptGuard: async () => ({})
  });
  await assert.rejects(web.search('Starblast news'), {
    code: 'ERR_SEARCH_KEYS_MISSING',
    message: 'Search unavailable: TAVILY_API_KEY and EXA_API_KEY are both missing. No search was run.'
  });
});

test('Tavily 429 falls back directly to Exa', async () => {
  const urls = [];
  const web = createWebResearch({
    config: { tavilyKey: 'tavily-test', exaKey: 'exa-test', requestTimeoutMs: 1000, tavilyMonthlyLimit: 900, exaMonthlyMicrosLimit: 9000000 },
    db: fakeDb(),
    fetchImpl: async url => {
      urls.push(String(url));
      if (String(url).includes('tavily')) return { ok: false, status: 429, json: async () => ({}) };
      return { ok: true, json: async () => ({ results: [{ title: 'Exa fallback', url: 'https://example.com', highlights: ['retrieved snippet'] }] }) };
    },
    promptGuard: async () => ({})
  });
  const result = await web.search('Starblast news');
  assert.equal(result.provider, 'exa');
  assert.equal(result.results[0].url, 'https://example.com/');
  assert.deepEqual(urls, ['https://api.tavily.com/search', 'https://api.exa.ai/search']);
});

test('Tavily quota exhaustion skips Tavily and falls back to Exa', async () => {
  const urls = [];
  const web = createWebResearch({
    config: { tavilyKey: 'tavily-test', exaKey: 'exa-test', requestTimeoutMs: 1000, tavilyMonthlyLimit: 0, exaMonthlyMicrosLimit: 9000000 },
    db: fakeDb(),
    fetchImpl: async url => {
      urls.push(String(url));
      return { ok: true, json: async () => ({ results: [{ title: 'Exa fallback', url: 'https://example.org', highlights: ['retrieved snippet'] }] }) };
    },
    promptGuard: async () => ({})
  });
  const result = await web.search('quota fallback');
  assert.equal(result.provider, 'exa');
  assert.deepEqual(urls, ['https://api.exa.ai/search']);
});
