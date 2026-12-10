import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebResearch } from '../src/ai/search.mjs';

function fakeDb({ tavilyUsed = 0, exaUsed = 0 } = {}) {
  const values = { tavily: tavilyUsed, exa: exaUsed };
  return {
    getUsage(provider) { return values[provider] || 0; },
    incrementUsage(provider, metric, period, amount) { values[provider] = (values[provider] || 0) + amount; }
  };
}

test('missing search credentials return an exact, coded setup error', async () => {
  const web = createWebResearch({
    config: { tavilyKey: '', exaKey: '', requestTimeoutMs: 1000 },
    db: fakeDb(),
    fetchImpl: async () => { throw new Error('Unexpected network request'); },
    promptGuard: async () => ({ signal: 'unavailable' })
  });
  await assert.rejects(web.search('Starblast news'), {
    code: 'ERR_SEARCH_KEYS_MISSING',
    message: 'Search unavailable: TAVILY_API_KEY and EXA_API_KEY are both missing. No search was run.'
  });
});

test('Tavily 429 falls back directly to Exa', async () => {
  const requested = [];
  const web = createWebResearch({
    config: { tavilyKey: 'tavily-test', exaKey: 'exa-test', requestTimeoutMs: 1000, tavilyMonthlyLimit: 100, exaMonthlyMicrosLimit: 100000 },
    db: fakeDb(),
    fetchImpl: async url => {
      requested.push(String(url));
      if (String(url).includes('tavily')) return { ok: false, status: 429, json: async () => ({}) };
      return { ok: true, json: async () => ({ results: [{ title: 'Example', url: 'https://example.com', highlights: ['Retrieved snippet'] }] }) };
    },
    promptGuard: async () => ({ signal: 'unavailable' })
  });
  const result = await web.search('Starblast news');
  assert.equal(result.provider, 'exa');
  assert.equal(result.results[0].url, 'https://example.com');
  assert.deepEqual(requested, ['https://api.tavily.com/search', 'https://api.exa.ai/search']);
});

test('Tavily quota exhaustion does not call Tavily and advances to Exa', async () => {
  const requested = [];
  const web = createWebResearch({
    config: { tavilyKey: 'tavily-test', exaKey: 'exa-test', requestTimeoutMs: 1000, tavilyMonthlyLimit: 0, exaMonthlyMicrosLimit: 100000 },
    db: fakeDb(),
    fetchImpl: async url => {
      requested.push(String(url));
      return { ok: true, json: async () => ({ results: [{ title: 'Fallback', url: 'https://example.org', highlights: ['Exa snippet'] }] }) };
    },
    promptGuard: async () => ({ signal: 'unavailable' })
  });
  const result = await web.search('fallback test');
  assert.equal(result.provider, 'exa');
  assert.deepEqual(requested, ['https://api.exa.ai/search']);
});
