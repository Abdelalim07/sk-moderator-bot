import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { reserveTavilyCredit, reserveExaSearch, reserveJinaRequest } from './quota.mjs';

const clean = value => String(value || '').replace(/\s+/gu, ' ').trim();
const TRACKING_PARAMS = /^(?:utm_.+|fbclid|gclid|dclid|mc_cid|mc_eid|ref_src|igshid)$/iu;

function fail(message, code, status = null) {
  const error = new Error(message);
  error.code = code;
  if (status !== null) error.status = status;
  throw error;
}

function ipv6ToBigInt(input) {
  let address = String(input || '').toLowerCase().split('%')[0];
  if (address.includes('.')) {
    const colon = address.lastIndexOf(':');
    const ipv4 = address.slice(colon + 1).split('.').map(Number);
    if (ipv4.length !== 4 || ipv4.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return null;
    const first = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const second = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    address = address.slice(0, colon + 1) + first + ':' + second;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = halves.length === 2 ? [...left, ...Array(fill).fill('0'), ...right] : left;
  if (groups.length !== 8 || groups.some(group => !/^[a-f0-9]{1,4}$/u.test(group))) return null;
  return groups.reduce((value, group) => (value << 16n) | BigInt('0x' + group), 0n);
}

export function isPrivateOrReservedIp(address) {
  const value = String(address || '').replace(/^\[|\]$/gu, '').split('%')[0];
  const family = isIP(value);
  if (family === 4) {
    const octets = value.split('.').map(Number);
    const [a, b, c] = octets;
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0 && c === 113);
  }
  if (family !== 6) return true;
  const ip = ipv6ToBigInt(value);
  if (ip === null) return true;
  if ((ip >> 32n) === 0xffffn) {
    const v4 = Number(ip & 0xffffffffn);
    return isPrivateOrReservedIp([(v4 >>> 24) & 255, (v4 >>> 16) & 255, (v4 >>> 8) & 255, v4 & 255].join('.'));
  }
  const globalUnicast = (ip >> 125n) === 1n; // 2000::/3
  const documentation = (ip >> 96n) === 0x20010db8n;
  const sixToFour = (ip >> 112n) === 0x2002n;
  const protocolAssignments = (ip >> 105n) === 0x1000800n;
  return !globalUnicast || documentation || sixToFour || protocolAssignments;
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

function canonicalizeUrl(raw) {
  const url = new URL(validatePublicHttpsUrl(raw));
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/u, '');
  return url.toString();
}

async function validateResolvedHost(url, lookupImpl) {
  let records;
  try {
    records = await lookupImpl(url.hostname, { all: true, verbatim: true });
  } catch {
    throw new Error('The destination hostname could not be resolved safely.');
  }
  const addresses = Array.isArray(records) ? records : records ? [records] : [];
  if (!addresses.length || addresses.some(item => isPrivateOrReservedIp(item.address))) {
    throw new Error('The destination resolves to a private or reserved network address.');
  }
  return addresses;
}

function requestSignal(options, timeoutMs) {
  const signals = [];
  if (options?.signal) signals.push(options.signal);
  const deadline = Number(options?.deadline);
  const timeout = Number.isFinite(deadline) ? Math.min(timeoutMs, Math.max(1, deadline - Date.now())) : timeoutMs;
  signals.push(AbortSignal.timeout(Math.max(1, timeout)));
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

export async function validateRedirectChain(raw, {
  lookupImpl = dnsLookup,
  fetchImpl = fetch,
  maxRedirects = 5,
  signal,
  timeoutMs = 10_000
} = {}) {
  let current = canonicalizeUrl(raw);
  const visited = new Set();
  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
    if (visited.has(current)) throw new Error('The destination returned a redirect loop.');
    visited.add(current);
    const url = new URL(current);
    await validateResolvedHost(url, lookupImpl);
    const response = await fetchImpl(current, {
      method: 'HEAD',
      redirect: 'manual',
      signal: signal || AbortSignal.timeout(Math.max(1, timeoutMs))
    });
    const status = Number(response.status || 0);
    if (status >= 300 && status < 400) {
      const location = response.headers?.get?.('location');
      if (!location) return current;
      if (redirectCount === maxRedirects) throw new Error('The destination exceeded the redirect limit.');
      let redirected;
      try { redirected = new URL(location, current).toString(); } catch { throw new Error('The destination returned an invalid redirect.'); }
      current = canonicalizeUrl(redirected);
      continue;
    }
    return current;
  }
  throw new Error('The destination exceeded the redirect limit.');
}

export function createWebResearch({
  config,
  db,
  fetchImpl = fetch,
  lookupImpl = dnsLookup,
  promptGuard = async () => ({ signal: 'unverified' })
}) {
  async function tavily(query, options = {}) {
    if (!config.tavilyKey) fail('Tavily key is not configured.', 'ERR_TAVILY_KEY_MISSING');
    const quota = reserveTavilyCredit(db, config);
    if (!quota.allowed) fail(String(quota.reason || 'Tavily quota is exhausted.'), 'ERR_TAVILY_QUOTA_EXHAUSTED');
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
      signal: requestSignal(options, config.requestTimeoutMs || 10_000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) fail('Tavily returned HTTP ' + response.status, 'ERR_TAVILY_HTTP_' + response.status, response.status);
    return (data.results || []).slice(0, 5).map(item => ({
      title: clean(item.title).slice(0, 180),
      url: String(item.url || '').slice(0, 500),
      content: clean(item.content).slice(0, 900),
      publishedAt: item.published_date || item.publishedDate || null
    }));
  }

  async function exa(query, options = {}) {
    if (!config.exaKey) fail('Exa key is not configured.', 'ERR_EXA_KEY_MISSING');
    const quota = reserveExaSearch(db, config);
    if (!quota.allowed) fail(String(quota.reason || 'Exa quota is exhausted.'), 'ERR_EXA_QUOTA_EXHAUSTED');
    const response = await fetchImpl('https://api.exa.ai/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': config.exaKey },
      body: JSON.stringify({
        query: clean(query).slice(0, 300),
        type: 'lite',
        numResults: 5,
        contents: { highlights: { query: clean(query).slice(0, 200), maxCharacters: 900 } }
      }),
      signal: requestSignal(options, config.requestTimeoutMs || 10_000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) fail('Exa returned HTTP ' + response.status, 'ERR_EXA_HTTP_' + response.status, response.status);
    return (data.results || []).slice(0, 5).map(item => ({
      title: clean(item.title).slice(0, 180),
      url: String(item.url || '').slice(0, 500),
      content: clean((item.highlights || []).join(' ')).slice(0, 900),
      publishedAt: item.publishedDate || item.published_date || null
    }));
  }

  function normalizeResults(rawResults, query) {
    const byUrl = new Map();
    for (const item of rawResults) {
      let canonicalUrl;
      try { canonicalUrl = canonicalizeUrl(item.url); } catch { continue; }
      if (byUrl.has(canonicalUrl)) continue;
      byUrl.set(canonicalUrl, {
        title: clean(item.title) || canonicalUrl,
        url: canonicalUrl,
        canonicalUrl,
        content: clean(item.content).slice(0, 900),
        publishedAt: item.publishedAt || null,
        query,
        searched: true,
        read: false,
        retrievalStatus: 'search_result_unread',
        trustStatus: 'unverified'
      });
    }
    return [...byUrl.values()];
  }

  return {
    promptGuard: text => promptGuard(text),
    async search(query, { variants = [], signal, deadline } = {}) {
      if (!config.tavilyKey && !config.exaKey) {
        fail('Search unavailable: TAVILY_API_KEY and EXA_API_KEY are both missing. No search was run.', 'ERR_SEARCH_KEYS_MISSING');
      }
      const queries = [...new Set([clean(query), ...(Array.isArray(variants) ? variants : []).map(clean)].filter(Boolean))].slice(0, 3);
      const resultsByUrl = new Map();
      const failures = [];
      let usedProvider = null;
      for (const item of queries) {
        let rows = [];
        if (config.tavilyKey) {
          try {
            rows = normalizeResults(await tavily(item, { signal, deadline }), item);
            if (rows.length) usedProvider = usedProvider ? usedProvider + '+tavily' : 'tavily';
          } catch (error) {
            failures.push(error);
          }
        }
        if (!rows.length && config.exaKey) {
          try {
            rows = normalizeResults(await exa(item, { signal, deadline }), item);
            if (rows.length) usedProvider = usedProvider ? usedProvider + '+exa' : 'exa';
          } catch (error) {
            failures.push(error);
          }
        }
        for (const row of rows) if (!resultsByUrl.has(row.canonicalUrl)) resultsByUrl.set(row.canonicalUrl, row);
        if (signal?.aborted || (Number.isFinite(Number(deadline)) && Date.now() >= Number(deadline))) break;
      }
      if (!resultsByUrl.size && failures.length) {
        fail(failures.map(error => String(error.message || 'search failed')).join(' | '), 'ERR_SEARCH_PROVIDER_FAILURE');
      }
      return { provider: usedProvider || (config.tavilyKey ? 'tavily' : 'exa'), results: [...resultsByUrl.values()].slice(0, 15) };
    },
    async read(rawUrl, { signal, deadline } = {}) {
      const canonicalUrl = await validateRedirectChain(rawUrl, {
        lookupImpl,
        fetchImpl,
        signal: requestSignal({ signal, deadline }, config.requestTimeoutMs || 10_000)
      });
      const quota = reserveJinaRequest(db, config);
      if (!quota.allowed) fail(String(quota.reason || 'Jina quota is exhausted.'), 'ERR_JINA_QUOTA_EXHAUSTED');
      const response = await fetchImpl('https://r.jina.ai/' + canonicalUrl, {
        headers: { accept: 'text/plain' },
        signal: requestSignal({ signal, deadline }, config.requestTimeoutMs || 10_000)
      });
      if (!response.ok) fail('Jina Reader returned HTTP ' + response.status, 'ERR_JINA_HTTP_' + response.status, response.status);
      const text = String(await response.text()).slice(0, 9000);
      if (!text.trim()) {
        return {
          url: canonicalUrl, canonicalUrl, text: '', read: false, readAt: null,
          retrievalStatus: 'empty_page', trustStatus: 'unverified',
          promptGuard: { signal: 'unverified', reason: 'empty_page' }
        };
      }

      // Prompt Guard 2 has a 512-token context window. Scan bounded, overlapping
      // chunks so an injection later in the extracted page cannot bypass the check.
      const chunkSize = 1200;
      const chunkStep = 1040;
      const chunksScanned = [];
      for (let offset = 0; offset < text.length; offset += chunkStep) {
        const chunk = text.slice(offset, offset + chunkSize);
        let guard;
        try { guard = await promptGuard(chunk); }
        catch { guard = { signal: 'unavailable', reason: 'classifier_request_failed' }; }

        const signal = String(guard?.signal || '').trim().toLowerCase();
        const label = String(guard?.label || '').trim().toUpperCase();
        const safe = signal === 'safe' || (!signal && ['SAFE', 'BENIGN'].includes(label)) ||
          (signal === 'unverified' && ['SAFE', 'BENIGN'].includes(label));
        if (!safe) {
          const suspicious = signal === 'suspicious' || ['SUSPICIOUS', 'MALICIOUS', 'UNSAFE'].includes(label);
          const unavailable = ['unavailable', 'quota-limited'].includes(signal) ||
            ['UNAVAILABLE', 'QUOTA-LIMITED'].includes(label);
          return {
            url: canonicalUrl,
            canonicalUrl,
            text: '',
            read: false,
            readAt: null,
            retrievalStatus: 'prompt_guard_blocked',
            trustStatus: suspicious ? 'suspicious' : unavailable ? 'unavailable' : 'unverified',
            promptGuard: {
              signal: suspicious ? 'suspicious' : unavailable ? signal || 'unavailable' : 'unverified',
              reason: String(guard?.reason || (suspicious ? 'malicious_content' : 'classifier_unverified')).slice(0, 48),
              label: label.slice(0, 30),
              chunksScanned: chunksScanned.length + 1
            }
          };
        }
        chunksScanned.push({ signal: 'safe', label: label.slice(0, 30) });
      }
      return {
        url: canonicalUrl,
        canonicalUrl,
        text,
        read: true,
        readAt: new Date().toISOString(),
        retrievalStatus: 'read',
        trustStatus: 'verified_untrusted_data',
        promptGuard: { signal: 'safe', label: chunksScanned.at(-1)?.label || 'BENIGN', chunksScanned: chunksScanned.length }
      };
    }
  };
}

export { canonicalizeUrl, validatePublicHttpsUrl };