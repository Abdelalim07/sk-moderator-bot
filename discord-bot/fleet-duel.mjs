import { randomUUID } from 'node:crypto';
import { recordTiming, incrementCounter } from './performance.mjs';

const PRESETS = Object.freeze({
  'EU-1': { region: 'Europe', name: 'EU' },
  'NA-1': { region: 'America', name: 'US' },
  'AS-1': { region: 'Asia', name: 'Asia' },
});

const PRESET_ALIASES = Object.freeze({
  EU: 'EU-1', EUROPE: 'EU-1',
  US: 'NA-1', NA: 'NA-1', AMERICA: 'NA-1',
  ASIA: 'AS-1', AS: 'AS-1',
  'EU-1': 'EU-1', 'NA-1': 'NA-1', 'AS-1': 'AS-1'
});

export function canonicalDuelPreset(value) {
  const key = String(value || '').trim().toUpperCase();
  return PRESET_ALIASES[key] || null;
}

export function resolveDuelPreset(value) {
  const canonical = canonicalDuelPreset(value);
  return canonical ? { ...PRESETS[canonical] } : null;
}

export function publicDuelPresetName(value) {
  return resolveDuelPreset(value)?.name || null;
}

export function normalizeDuelChannelName(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  if (typeof value !== 'string') throw Object.assign(new Error('Channel name must be text.'), { code: 'INVALID_CHANNEL_NAME' });
  const normalized = value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (!normalized || normalized.length > 64 || /[\u0000-\u001f\u007f]/u.test(normalized))
    throw Object.assign(new Error('Channel name must contain 1–64 printable characters.'), { code: 'INVALID_CHANNEL_NAME' });
  return normalized;
}

export function parseDuelHostArgs(args = []) {
  const values = [...args];
  const preset = String(values.shift() || '').trim().toUpperCase();
  let channelName;
  const marker = values.findIndex(value => ['--channel-name', '--name'].includes(String(value).toLowerCase()));
  if (marker >= 0) {
    if (!values[marker + 1]) throw new Error('Provide a channel name after --channel-name.');
    channelName = values[marker + 1];
    values.splice(marker, 2);
  }
  if (values.length) throw new Error('Unexpected Duel hosting arguments. Use --channel-name "your room name".');
  return { preset, channelName };
}

export async function hostFleetDuel({ preset, channelName, guildId, discordUserId, requestId, fetchImpl = fetch, env = process.env }) {
  const canonicalPreset = canonicalDuelPreset(preset);
  const selected = resolveDuelPreset(canonicalPreset);
  if (!selected) throw Object.assign(new Error('Unknown Duel region. Choose EU, US, or Asia.'), { code: 'INVALID_PRESET' });
  const roomName = normalizeDuelChannelName(channelName, selected.name);
  if (!/^\d{17,22}$/u.test(String(guildId)) || !/^\d{17,22}$/u.test(String(discordUserId)))
    throw Object.assign(new Error('Invalid Discord hosting identity.'), { code: 'INVALID_IDENTITY' });
  const endpoint = env.SK_FLEET_BOT_URL || 'https://sk-serverlist.pages.dev/api/bot/duel/host';
  const secret = env.SK_FLEET_BOT_SECRET;
  if (!secret) throw Object.assign(new Error('Fleet Duel hosting is not configured. Ask the bot operator to set SK_FLEET_BOT_SECRET.'), { code: 'NOT_CONFIGURED' });
  const idempotencyKey = requestId || randomUUID();
  let response;
  const requestStartedAt = performance.now();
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
        guildId, discordUserId, preset: canonicalPreset,
        channel_name: roomName, requestId: idempotencyKey,
      }),
      signal: AbortSignal.timeout(82000),
    });
  } catch (error) {
    recordTiming('fleet.request', performance.now() - requestStartedAt);
    incrementCounter('fleet.errors');
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') incrementCounter('fleet.timeouts');
    throw Object.assign(new Error('The connection to Fleet was lost before hosting could be confirmed. Check Hosted Rooms, then retry the same preset to reuse the request ID.'), { code: 'NETWORK_UNCERTAIN', uncertain: true });
  }
  let payload;
  try { payload = await response.json(); }
  catch {
    recordTiming('fleet.request', performance.now() - requestStartedAt);
    incrementCounter('fleet.errors');
    throw Object.assign(new Error('Fleet hosting returned an unreadable response. Check Hosted Rooms before retrying.'), { code: 'INVALID_RESPONSE', uncertain: true });
  }
  recordTiming('fleet.request', performance.now() - requestStartedAt);
  if (!response.ok) {
    incrementCounter('fleet.errors');
    const error = new Error(typeof payload?.error === 'string' ? payload.error.slice(0, 300) : 'Fleet hosting failed (' + response.status + ').');
    error.code = typeof payload?.code === 'string' ? payload.code : 'HOST_FAILED';
    error.status = response.status;
    throw error;
  }
  const room = payload?.room;
  if (!room || typeof room.id !== 'string' || room.status !== 'running' ||
      typeof room.invite !== 'string' || !/^https:\/\/starblast\.io\/#\d+@\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$/u.test(room.invite)) {
    incrementCounter('fleet.errors');
    throw Object.assign(new Error('Fleet did not confirm a valid live Duel invitation. Check Hosted Rooms before retrying.'), { code: 'UNCONFIRMED_HOST', uncertain: true });
  }
  return room;
}
