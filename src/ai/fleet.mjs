import { randomUUID } from 'node:crypto';

const ID = /^\d{17,22}$/u;
const ROOM_ID = /^[a-zA-Z0-9-]{1,100}$/u;
const CONTROL_ACTIONS = new Set([
  'kick', 'ban', 'unban', 'force_spec', 'give_admin', 'remove_admin', 'ghost',
  'give_ship', 'private_message', 'chat_invite', 'set_public', 'bf_ban',
  'start_ranked_duel', 'stop_ranked_duel', 'require_ship', 'unrequire_ship',
  'afk_on', 'afk_off', 'force_spec_all', 'broadcast', 'set_tick_throttle', 'set_rate_limit'
]);

function endpointFromEnv(env = process.env) {
  const raw = String(env.SK_FLEET_CONTROL_URL || 'https://sk-serverlist.pages.dev/api/bot/duel/control').trim();
  let url;
  try { url = new URL(raw); } catch { throw new Error('Fleet control URL is invalid.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Fleet control URL must be a clean HTTPS URL.');
  return url;
}

function assertIdentity(guildId, discordUserId) {
  if (!ID.test(String(guildId)) || !ID.test(String(discordUserId))) throw new Error('Invalid Fleet identity.');
}

function assertRoomId(roomId) {
  if (!ROOM_ID.test(String(roomId || ''))) throw new Error('Invalid Fleet room ID.');
}

function cleanPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Fleet payload must be an object.');
  if (Object.keys(value).length > 10) throw new Error('Fleet action payload contains too many fields.');
  return value;
}

export function createFleetClient({ env = process.env, fetchImpl = fetch } = {}) {
  const secret = String(env.SK_FLEET_BOT_SECRET || env.SK_FLEET_SECRET || '').trim();
  const base = endpointFromEnv(env);
  if (!secret) throw Object.assign(new Error('Fleet control is not configured. Set SK_FLEET_BOT_SECRET.'), { code: 'ERR_FLEET_NOT_CONFIGURED' });

  async function request(method, path, body, identity, idempotencyKey = randomUUID()) {
    assertIdentity(identity.guildId, identity.discordUserId);
    const url = new URL(base);
    const queryIndex = String(path).indexOf('?');
    const routePath = queryIndex < 0 ? String(path) : String(path).slice(0, queryIndex);
    const query = queryIndex < 0 ? '' : String(path).slice(queryIndex);
    url.pathname = url.pathname.replace(/\/$/u, '') + routePath;
    url.search = query;
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${secret}`,
      'Idempotency-Key': String(idempotencyKey || randomUUID())
    };
    const response = await fetchImpl(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(String(payload?.error || `Fleet control failed (${response.status}).`).slice(0, 400)), { code: 'ERR_FLEET_HTTP_' + response.status, status: response.status });
    return payload;
  }

  return {
    async listRooms(identity) {
      return request('GET', `?guildId=${encodeURIComponent(identity.guildId)}&discordUserId=${encodeURIComponent(identity.discordUserId)}`, undefined, identity);
    },
    async getRoom(roomId, identity) {
      assertRoomId(roomId);
      return request('GET', `/${encodeURIComponent(roomId)}?guildId=${encodeURIComponent(identity.guildId)}&discordUserId=${encodeURIComponent(identity.discordUserId)}`, undefined, identity);
    },
    async control(roomId, action, args, identity, idempotencyKey) {
      assertRoomId(roomId);
      if (!CONTROL_ACTIONS.has(String(action))) throw new Error('Unsupported Fleet control action.');
      return request('POST', `/${encodeURIComponent(roomId)}/actions?guildId=${encodeURIComponent(identity.guildId)}&discordUserId=${encodeURIComponent(identity.discordUserId)}`, { action: String(action), ...cleanPayload(args) }, identity, idempotencyKey);
    },
    async stop(roomId, identity, idempotencyKey) {
      assertRoomId(roomId);
      return request('DELETE', `/${encodeURIComponent(roomId)}?guildId=${encodeURIComponent(identity.guildId)}&discordUserId=${encodeURIComponent(identity.discordUserId)}`, undefined, identity, idempotencyKey);
    }
  };
}

export { CONTROL_ACTIONS };
