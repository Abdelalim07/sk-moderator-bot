import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadState, getState, guildConfig, persist } from './discord-bot/storage.mjs';
import { createDiscordBot } from './discord-bot/bot-core.mjs';
import { bearerOrSession, oauthEnabled, oauthStart, oauthCallback, canManageGuild } from './discord-bot/dashboard-auth.mjs';

const port = Number(process.env.PORT || 3000);
const root = path.join(process.cwd(), 'public');
const failover = { nodeId: process.env.HOST_ID || 'cloud-preview', priority: Number(process.env.NODE_PRIORITY || 1), role: process.env.FAILOVER_ROLE || 'active', standbyHost: process.env.STANDBY_HOST || 'not configured', leaseTtlMs: Number(process.env.FAILOVER_LEASE_MS || 15000), handoffRequestedAt: null };
const state = { bot: { ready: false, status: process.env.DISCORD_TOKEN ? 'starting' : 'token-required', username: null, guilds: 0 }, failover, startedAt: Date.now() };
await loadState();
let bot;
if (process.env.DISCORD_TOKEN) { bot = createDiscordBot({ onStatus: status => { state.bot = { ...state.bot, ...status }; getState().telemetry = { ...(getState().telemetry || {}), botStatus: status.status, botLatencyMs: bot?.client?.ws?.ping ?? 0, activeHost: failover.nodeId }; } }); await bot.login(process.env.DISCORD_TOKEN).catch(error => { state.bot = { ...state.bot, status: 'login-failed', error: error.message }; }); }
else state.bot = { ...state.bot, status: 'preview-mode' };
function send(response, status, body, type = 'application/json', extra = {}) { response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...extra }); response.end(typeof body === 'string' ? body : JSON.stringify(body)); }
async function jsonBody(request) { const chunks = []; for await (const chunk of request) chunks.push(chunk); try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return null; } }
function cookie(request, name) { return (request.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(`${name}=`))?.slice(name.length + 1); }
function auth(request, write = false) { const identity = bearerOrSession(request); if (identity) return identity; return !write && !process.env.DASHBOARD_TOKEN && !oauthEnabled ? { type: 'preview' } : null; }
const guildMatch = pathname => /^\/api\/guilds\/([^/]+)\/config$/u.exec(pathname);
const staticFile = async (file, type, response) => send(response, 200, await readFile(path.join(root, file), 'utf8'), type);
const server = createServer(async (request, response) => {
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  if (url.pathname === '/health') return send(response, 200, { ready: true, bot: state.bot, failover: state.failover, uptimeS: Math.round((Date.now() - state.startedAt) / 1000) });
  if (url.pathname === '/auth/discord' && request.method === 'GET') { if (!oauthEnabled) return send(response, 503, { error: 'OAuth not configured' }); const oauth = oauthStart(); return response.writeHead(302, { location: oauth.url, 'set-cookie': `sk_oauth_state=${oauth.state}; HttpOnly; SameSite=None; Secure; Path=/; Max-Age=600` }).end(); }
  if (url.pathname === '/auth/discord/callback' && request.method === 'GET') { try { const result = await oauthCallback(url.searchParams.get('code'), url.searchParams.get('state') || cookie(request, 'sk_oauth_state')); return response.writeHead(302, { location: '/', 'set-cookie': `sk_session=${result.sessionId}; HttpOnly; SameSite=None; Secure; Path=/; Max-Age=86400` }).end(); } catch (error) { return send(response, 502, { error: error.message }); } }
  if (url.pathname.startsWith('/api/')) {
    const write = request.method !== 'GET';
    const identity = auth(request, write);
    if (!identity) return send(response, 401, { error: 'unauthorized', login: oauthEnabled ? '/auth/discord' : null });
    if (url.pathname === '/api/state' && request.method === 'GET') return send(response, 200, { ...getState(), bot: state.bot, failover: state.failover, oauthEnabled });
    if (url.pathname === '/api/failover/status' && request.method === 'GET') return send(response, 200, state.failover);
    if (url.pathname === '/api/guilds' && request.method === 'GET') return send(response, 200, Object.values(getState().guilds));
    const match = guildMatch(url.pathname);
    if (match && request.method === 'PATCH') {
      if (!canManageGuild(identity, match[1])) return send(response, 403, { error: 'guild_moderator_required' });
      const patch = await jsonBody(request) || {};
      const config = guildConfig(match[1]);
      for (const key of ['prefix', 'modRoles', 'logChannels', 'aliases', 'commands', 'dmPunishments', 'newGameDetect']) if (patch[key] !== undefined) config[key] = patch[key];
      await persist();
      return send(response, 200, config);
    }
    if (url.pathname === '/api/failover' && request.method === 'POST') {
      if (process.env.FAILOVER_ALLOW_SHUTDOWN !== 'true') return send(response, 409, { error: 'handoff_not_armed', message: 'Set FAILOVER_ALLOW_SHUTDOWN=true only after the standby host has acquired the lease.' });
      state.failover.handoffRequestedAt = new Date().toISOString();
      send(response, 202, { accepted: true, failover: state.failover });
      process.kill(process.pid, 'SIGTERM');
      return;
    }
    return send(response, 404, { error: 'not_found' });
  }
  if (url.pathname === '/' || url.pathname === '/index.html') return staticFile('index.html', 'text/html; charset=utf-8', response);
  if (url.pathname === '/app.js') return staticFile('app.js', 'text/javascript; charset=utf-8', response);
  if (url.pathname === '/styles.css') return staticFile('styles.css', 'text/css; charset=utf-8', response);
  if (url.pathname === '/manus-routes.json') return staticFile('manus-routes.json', 'application/json', response);
  return send(response, 404, 'Not found', 'text/plain');
});
server.listen(port, '0.0.0.0', () => console.log(`SK Moderator dashboard on :${port}`));
process.once('SIGTERM', async () => { await bot?.destroy(); server.close(() => process.exit(0)); });
