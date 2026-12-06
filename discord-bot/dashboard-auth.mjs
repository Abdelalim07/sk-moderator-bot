import { randomUUID } from 'node:crypto';
const sessions = new Map();
const oauthStates = new Map();
const config = { clientId: process.env.DISCORD_CLIENT_ID || '', clientSecret: process.env.DISCORD_CLIENT_SECRET || '', redirectUri: process.env.DISCORD_REDIRECT_URI || '' };
export const oauthEnabled = Boolean(config.clientId && config.clientSecret && config.redirectUri);
export function bearerOrSession(request) { const expected = process.env.DASHBOARD_TOKEN || process.env.STATUS_TOKEN; if (expected && request.headers.authorization === `Bearer ${expected}`) return { type: 'token' }; const cookie = (request.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith('sk_session='))?.slice(11); return cookie && sessions.has(cookie) ? { type: 'oauth', ...sessions.get(cookie) } : null; }
export function oauthStart() { const state = randomUUID(); oauthStates.set(state, { createdAt: Date.now() }); const query = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code', scope: 'identify guilds', state }); return { state, url: `https://discord.com/oauth2/authorize?${query}` }; }
export async function oauthCallback(code, state) {
  const saved = oauthStates.get(state); oauthStates.delete(state);
  if (!code || !saved || Date.now() - saved.createdAt > 10 * 60 * 1000) throw new Error('Invalid or expired OAuth state');
  const body = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, grant_type: 'authorization_code', code, redirect_uri: config.redirectUri });
  const tokenResponse = await fetch('https://discord.com/api/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  if (!tokenResponse.ok) throw new Error('Discord OAuth token exchange failed');
  const token = await tokenResponse.json();
  const headers = { authorization: `${token.token_type} ${token.access_token}` };
  const userResponse = await fetch('https://discord.com/api/users/@me', { headers });
  const guildResponse = await fetch('https://discord.com/api/users/@me/guilds', { headers });
  if (!userResponse.ok || !guildResponse.ok) throw new Error('Discord identity lookup failed');
  const user = await userResponse.json();
  const guilds = await guildResponse.json();
  const sessionId = randomUUID();
  sessions.set(sessionId, { id: user.id, username: user.username, guilds: Array.isArray(guilds) ? guilds.map(guild => ({ id: guild.id, permissions: String(guild.permissions || '0') })) : [], createdAt: Date.now() });
  return { sessionId, user };
}
export function canManageGuild(identity, guildId) { if (identity?.type !== 'oauth') return true; const guild = identity.guilds?.find(item => item.id === guildId); if (!guild) return false; const permissions = BigInt(guild.permissions || '0'); return (permissions & 0x8n) === 0x8n || (permissions & 0x20n) === 0x20n; }
