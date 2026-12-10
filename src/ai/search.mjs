import { isIP } from 'node:net';
import { reserveTavilyCredit, reserveExaSearch, reserveJinaRequest } from './quota.mjs';

const clean = value => String(value || '').replace(/\s+/gu, ' ').trim();

async function readJson(response) {
  return response.json().catch(() => ({}));
}

function validatePublicHttpsUrl(raw) {
  let url;
  try { url = new URL(String(raw || '')); } catch { throw new Error('Provide a valid public HTTPS URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Only public HTTPS URLs are allowed.');
  const host = url.hostname.toLowerCase();
  const unwrappedHost = host.replace(/^\[|\]$/gu, '');
  if (isIP(unwrappedHost) || host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home') ||
      host.endsWith('.lan') || host.endsWith('.onion') || host.endsWith('.test') ||
      host === 'metadata.google.internal') {
    throw new Error('Private and local network addresses are not allowed.');
  }
  return url.toString();
}

export function createWebResearch({ config, db, fetchImpl = fetch, promptGuard }) {
  async function tavily(query) {
    if (!config.tavilyKey) throw new Error('Tavily key is not configured.');
    const quota = reserveTavilyCredit(db, config);
    if (!quota.allowed) throw new Error(quota.reason);
    const response = await fetchImpl('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: config.tavilyKey,
        query: clean(query).slice(0, 300),
        search_depth: 'basic',
        max_results: 5,
        include_answer: false,
        include_raw_content: false
      }),
      signal: AbortSignal.timeout(config.requestTimeoutMs)
    });
    const data = await readJson(response);
    if (!response.ok) throw new Error('Tavily returned HTTP ' + response.status);
    return (data.results || []).slice(0, 5).map(item => ({
      title: clean(item.title).slice(0, 180),
      url: String(item.url || '').slice(0, 500),
      content: clean(item.content).slice(0, 900)
    }));
  }

  async function exa(query) {
    if (!config.exaKey) throw new Error('Exa key is not configured.');
    const quota = reserveExaSearch(db, config);
    if (!quota.allowed) throw new Error(quota.reason);
    const response = await fetchImpl('https://api.exa.ai/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': config.exaKey },
      body: JSON.stringify({
        query: clean(query).slice(0, 300),
        type: 'lite',
        numResults: 5,
        contents: { highlights: { query: clean(query).slice(0, 200), maxCharacters: 900 } }
      }),
      signal: AbortSignal.timeout(config.requestTimeoutMs)
    });
    const data = await readJson(response);
    if (!response.ok) throw new Error('Exa returned HTTP ' + response.status);
    return (data.results || []).slice(0, 5).map(item => ({
      title: clean(item.title).slice(0, 180),
      url: String(item.url || '').slice(0, 500),
      content: clean((item.highlights || []).join(' ')).slice(0, 900)
    }));
  }

  return {
    promptGuard: text => promptGuard(text),
    async search(query) {
      const failures = [];
      if (config.tavilyKey) {
        try { return { provider: 'tavily', results: await tavily(query) }; }
        catch (error) { failures.push('Tavily: ' + error.message); }
      }
      if (config.exaKey) {
        try { return { provider: 'exa', results: await exa(query) }; }
        catch (error) { failures.push('Exa: ' + error.message); }
      }
      throw new Error(failures.join(' | ') || 'No free web-search provider is configured.');
    },

    async read(url) {
      const safeUrl = validatePublicHttpsUrl(url);
      const quota = reserveJinaRequest(db, config);
      if (!quota.allowed) throw new Error(quota.reason);
      const response = await fetchImpl('https://r.jina.ai/' + safeUrl, {
        headers: { accept: 'text/plain' },
        signal: AbortSignal.timeout(config.requestTimeoutMs)
      });
      if (!response.ok) throw new Error('Jina Reader returned HTTP ' + response.status);
      const text = (await response.text()).slice(0, 9000);
      const signal = await promptGuard(text);
      return { url: safeUrl, text, promptGuard: signal };
    }
  };
}

export { validatePublicHttpsUrl };
