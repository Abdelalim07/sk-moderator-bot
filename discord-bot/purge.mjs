const MAX_COUNT = 1000;
const BULK_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const FILTERS = new Set(['any','user','match','not','startswith','endswith','links','invites','images','mentions','embeds','bots','humans','text','after']);
const SNOWFLAKE = /^\d{17,20}$/u;
const URL_PATTERN = /https?:\/\/[^\s<>()]+/iu;
const INVITE_PATTERN = /(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)/iu;
const IMAGE_PATTERN = /\.(?:png|jpe?g|gif|webp|avif)(?:\?|$)/iu;

export function extractMessageId(input) {
  const value = String(input || '').trim();
  const matches = [...value.matchAll(/\d{17,20}/gu)];
  const id = matches.at(-1)?.[0] || value;
  if (!SNOWFLAKE.test(id)) throw new Error('Provide a valid Discord message ID or message link.');
  return id;
}

export function parsePurgeArguments(args = []) {
  const parts = [...args].map(value => String(value ?? '').trim()).filter(Boolean);
  const type = String(parts.shift() || 'any').toLowerCase();
  if (!FILTERS.has(type)) throw new Error('Choose any, user, match, not, startswith, endswith, links, invites, images, mentions, embeds, bots, humans, text, or after.');
  let value = null;
  let rawCount = null;
  if (type === 'user') {
    value = parts.shift() || '';
    value = value.replace(/[<@!>]/gu, '');
    if (!SNOWFLAKE.test(value)) throw new Error('Mention a server member for the user filter.');
    rawCount = parts.shift();
  } else if (['match','not','startswith','endswith'].includes(type)) {
    if (parts.length > 1 && /^\d+$/u.test(parts.at(-1))) rawCount = parts.pop();
    value = parts.join(' ').trim();
    if (!value) throw new Error('Enter the text to match.');
  } else if (type === 'after') {
    value = extractMessageId(parts.shift());
    rawCount = parts.shift();
  } else { rawCount = parts.shift(); }
  const count = rawCount == null ? MAX_COUNT : Number(rawCount);
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) throw new Error('Count must be between 1 and 1,000.');
  return { type, value, count };
}

export function matchesPurgeFilter(message, filter = { type: 'any' }) {
  const type = String(filter.type || 'any');
  const content = String(message.content || '');
  const lower = content.toLocaleLowerCase('en-US');
  const value = String(filter.value || '');
  if (type === 'any') return true;
  if (type === 'user') return String(message.author?.id) === value;
  if (type === 'match') return lower.includes(value.toLocaleLowerCase('en-US'));
  if (type === 'not') return !lower.includes(value.toLocaleLowerCase('en-US'));
  if (type === 'startswith') return lower.startsWith(value.toLocaleLowerCase('en-US'));
  if (type === 'endswith') return lower.endsWith(value.toLocaleLowerCase('en-US'));
  if (type === 'links') return URL_PATTERN.test(content);
  if (type === 'invites') return INVITE_PATTERN.test(content);
  if (type === 'images') return [...(message.attachments?.values?.() || [])].some(item => String(item.contentType || '').startsWith('image/') || IMAGE_PATTERN.test(String(item.url || ''))) || Boolean(message.embeds?.some(embed => embed.image || embed.thumbnail));
  if (type === 'mentions') return Boolean(message.mentions?.users?.size || message.mentions?.roles?.size || message.mentions?.channels?.size || message.mentions?.everyone);
  if (type === 'embeds') return Boolean(message.embeds?.length);
  if (type === 'bots') return Boolean(message.author?.bot);
  if (type === 'humans') return !message.author?.bot;
  if (type === 'text') return Boolean(content.trim()) && !message.attachments?.size && !message.embeds?.length;
  if (type === 'after') return BigInt(message.id) > BigInt(value);
  return false;
}

export async function purgeMessages(channel, filter, { now = Date.now, maxScan = 10_000 } = {}) {
  if (!channel?.messages?.fetch || typeof channel.bulkDelete !== 'function') throw new Error('This channel does not support message deletion.');
  const type = String(filter?.type || 'any');
  if (!FILTERS.has(type)) throw new Error('Unsupported purge filter.');
  const count = Number(filter?.count || MAX_COUNT);
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) throw new Error('Count must be between 1 and 1,000.');
  if (type === 'after') filter = { ...filter, value: extractMessageId(filter.value) };
  const scanLimit = type === 'any' ? count : Math.max(count, Math.min(50_000, maxScan));
  const selected = [];
  const excluded = new Set((filter?.excludeIds || []).map(String));
  let scanned = 0;
  let before;
  let markerFound = type !== 'after';
  while (selected.length < count && scanned < scanLimit) {
    const page = await channel.messages.fetch({ limit: Math.min(100, scanLimit - scanned), ...(before ? { before } : {}) });
    const messages = [...(page?.values?.() || [])].sort((a, b) => BigInt(b.id) > BigInt(a.id) ? 1 : -1);
    if (!messages.length) break;
    scanned += messages.length;
    for (const message of messages) {
      if (type === 'after' && BigInt(message.id) <= BigInt(filter.value)) markerFound = true;
      if (type === 'after' && BigInt(message.id) <= BigInt(filter.value)) continue;
      if (!excluded.has(String(message.id)) && matchesPurgeFilter(message, filter)) selected.push(message);
      if (selected.length >= count) break;
    }
    const oldest = messages[messages.length - 1];
    before = oldest.id;
    if (type === 'after' && BigInt(oldest.id) <= BigInt(filter.value)) break;
    if (messages.length < Math.min(100, scanLimit - (scanned - messages.length))) break;
  }
  if (type === 'after' && !markerFound) return { requested: count, scanned, matched: 0, deleted: 0, failed: 0, markerFound: false, olderThan14Days: 0 };
  const timestamp = now();
  const recent = selected.filter(message => timestamp - Number(message.createdTimestamp || 0) < BULK_WINDOW_MS);
  const older = selected.filter(message => timestamp - Number(message.createdTimestamp || 0) >= BULK_WINDOW_MS);
  let deleted = 0;
  let failed = 0;
  for (let index = 0; index < recent.length; index += 100) {
    const batch = recent.slice(index, index + 100);
    if (batch.length === 1) {
      try { await batch[0].delete(); deleted += 1; }
      catch { failed += 1; }
      continue;
    }
    const removed = await channel.bulkDelete(batch, true);
    deleted += Number(removed?.size ?? 0);
    failed += Math.max(0, batch.length - Number(removed?.size ?? 0));
  }
  for (const message of older) {
    try { await message.delete(); deleted += 1; }
    catch { failed += 1; }
  }
  return { requested: count, scanned, matched: selected.length, deleted, failed, markerFound, olderThan14Days: older.length };
}

export const MAX_PURGE_COUNT = MAX_COUNT;