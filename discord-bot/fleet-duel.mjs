import { randomUUID } from 'node:crypto';

const PRESETS = Object.freeze({
  'EU-1': { region: 'Europe', name: 'EU-1' },
  'NA-1': { region: 'America', name: 'NA-1' },
  'AS-1': { region: 'Asia', name: 'AS-1' },
  EUROPE: { region: 'Europe', name: 'SK Shadow Kings Duel · Europe' },
  AMERICA: { region: 'America', name: 'SK Shadow Kings Duel · America' },
  ASIA: { region: 'Asia', name: 'SK Shadow Kings Duel · Asia' },
});

export function resolveDuelPreset(value) {
  const key = String(value || '').trim().toUpperCase();
  return PRESETS[key] ? { ...PRESETS[key] } : null;
}

export async function hostFleetDuel({ preset, guildId, discordUserId, requestId, fetchImpl = fetch, env = process.env }) {
  const selected = resolveDuelPreset(preset);
  if (!selected) throw Object.assign(new Error('Unknown Duel preset. Choose EU-1, NA-1, AS-1, Europe, America, or Asia.'), { code: 'INVALID_PRESET' });
  if (!/^\d{17,22}$/u.test(String(guildId)) || !/^\d{17,22}$/u.test(String(discordUserId)))
    throw Object.assign(new Error('Invalid Discord hosting identity.'), { code: 'INVALID_IDENTITY' });
  const endpoint = env.SK_FLEET_BOT_URL || 'https://sk-serverlist.pages.dev/api/bot/duel/host';
  const secret = env.SK_FLEET_BOT_SECRET;
  if (!secret) throw Object.assign(new Error('Fleet Duel hosting is not configured. Ask the bot operator to set SK_FLEET_BOT_SECRET.'), { code: 'NOT_CONFIGURED' });
  const idempotencyKey = requestId || randomUUID();
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        guildId, discordUserId, preset: String(preset).trim().toUpperCase(), requestId: idempotencyKey,
      }),
      signal: AbortSignal.timeout(82000),
    });
  } catch {
    throw Object.assign(new Error('The connection to Fleet was lost before hosting could be confirmed. Check Hosted Rooms, then retry the same preset to reuse the request ID.'), { code: 'NETWORK_UNCERTAIN', uncertain: true });
  }
  let payload;
  try { payload = await response.json(); }
  catch { throw Object.assign(new Error('Fleet hosting returned an unreadable response. Check Hosted Rooms before retrying.'), { code: 'INVALID_RESPONSE', uncertain: true }); }
  if (!response.ok) {
    const error = new Error(typeof payload?.error === 'string' ? payload.error.slice(0, 300) : `Fleet hosting failed (${response.status}).`);
    error.code = typeof payload?.code === 'string' ? payload.code : 'HOST_FAILED';
    error.status = response.status;
    throw error;
  }
  const room = payload?.room;
  if (!room || typeof room.id !== 'string' || room.status !== 'running' ||
      typeof room.invite !== 'string' || !/^https:\/\/starblast\.io\/#\d+@\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$/u.test(room.invite))
    throw Object.assign(new Error('Fleet did not confirm a valid live Duel invitation. Check Hosted Rooms before retrying.'), { code: 'UNCONFIRMED_HOST', uncertain: true });
  return room;
}
