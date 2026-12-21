import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SNOWFLAKE = /^\d{17,22}$/u;
const DEFAULT_OWNER_GUILD_ID = '1480312403877957713';
const DEFAULT_OWNER_USERNAME = 'abdelalim_1';
const commaSeparated = value => String(value || '').split(',').map(item => item.trim()).filter(Boolean);

function normalizeBindings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
      !value.bindings || typeof value.bindings !== 'object' || Array.isArray(value.bindings)) {
    throw new Error('Invalid bot-owner bindings file. Delegated owner access is disabled until it is repaired.');
  }
  const normalized = {};
  for (const [guildId, binding] of Object.entries(value.bindings)) {
    if (!SNOWFLAKE.test(guildId) || !binding || typeof binding !== 'object' ||
        !SNOWFLAKE.test(String(binding.userId || '')) ||
        typeof binding.username !== 'string' || !binding.username.trim()) {
      throw new Error('Invalid bot-owner binding entry. Delegated owner access is disabled until it is repaired.');
    }
    normalized[guildId] = {
      userId: String(binding.userId),
      username: binding.username.trim().toLowerCase(),
      boundAt: typeof binding.boundAt === 'string' ? binding.boundAt : null
    };
  }
  return normalized;
}

export function resolveUniqueOperatorMember(members, expectedUsernames) {
  const expected = new Set([...expectedUsernames].map(value => String(value).trim().toLowerCase()).filter(Boolean));
  const values = members?.values ? [...members.values()] : Array.isArray(members) ? members : [];
  const matches = values.filter(member => expected.has(String(member?.user?.username || '').trim().toLowerCase()));
  return matches.length === 1 ? matches[0] : null;
}

export function createBotOwnerAuthority({ dataRoot = path.join(process.cwd(), 'data'), env = process.env, logger = console } = {}) {
  const filePath = path.join(dataRoot, 'bot-owner-bindings.json');
  const configuredGuildIds = commaSeparated(env.SK_BOT_OWNER_GUILD_IDS || DEFAULT_OWNER_GUILD_ID).filter(value => SNOWFLAKE.test(value));
  const configuredUsernames = commaSeparated(env.SK_BOT_OWNER_USERNAMES || DEFAULT_OWNER_USERNAME)
    .map(value => value.toLowerCase());
  const explicitOwnerIds = new Set(commaSeparated(env.SK_BOT_OWNER_IDS).filter(value => SNOWFLAKE.test(value)));
  let bindings = {};
  let loaded = false;
  let loadError = null;

  async function loadBindings() {
    if (loaded) return;
    loaded = true;
    try {
      bindings = normalizeBindings(JSON.parse(await readFile(filePath, 'utf8')));
    } catch (error) {
      if (error?.code === 'ENOENT') {
        bindings = {};
        return;
      }
      loadError = error;
      bindings = {};
      logger.error?.('[SK Owner] Delegated owner binding file is invalid; owner bootstrap is disabled.');
    }
  }

  async function saveBindings() {
    await mkdir(dataRoot, { recursive: true });
    const temporaryPath = filePath + '.' + process.pid + '.' + Date.now() + '.tmp';
    await writeFile(temporaryPath, JSON.stringify({ version: 1, bindings }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await rename(temporaryPath, filePath);
  }

  async function initialize(client) {
    await loadBindings();
    if (loadError) return { bound: 0, skipped: configuredGuildIds.length, reason: 'invalid-binding-file' };
    let bound = 0;
    let skipped = 0;
    for (const guildId of configuredGuildIds) {
      if (bindings[guildId]) continue;
      const guild = client?.guilds?.cache?.get?.(guildId);
      if (!guild) {
        skipped++;
        logger.warn?.('[SK Owner] Configured bot-owner guild is not in the connected guild cache; no delegated owner was bound.');
        continue;
      }
      try {
        const members = await guild.members.fetch();
        const match = resolveUniqueOperatorMember(members, configuredUsernames);
        if (!match?.id || !SNOWFLAKE.test(String(match.id))) {
          skipped++;
          logger.warn?.('[SK Owner] Could not resolve exactly one configured bot-owner account in the target guild; access remains closed.');
          continue;
        }
        bindings[guildId] = {
          userId: String(match.id),
          username: String(match.user.username).toLowerCase(),
          boundAt: new Date().toISOString()
        };
        await saveBindings();
        bound++;
        logger.info?.('[SK Owner] Delegated bot-owner identity pinned for the configured account in the target guild.');
      } catch (error) {
        skipped++;
        logger.warn?.('[SK Owner] Could not fetch guild members for bot-owner identity binding:', error?.message || 'unknown error');
      }
    }
    return { bound, skipped, reason: null };
  }

  function identityId(identity) {
    const user = identity?.user || identity;
    return typeof identity === 'string' || typeof identity === 'number' ? String(identity) : String(user?.id || '');
  }
  function isActualGuildOwner(identity, guild) {
    const userId = identityId(identity);
    return Boolean(SNOWFLAKE.test(userId) && guild?.ownerId && userId === String(guild.ownerId));
  }
  function isAuthorizedBotOperator(identity, guild) {
    const userId = identityId(identity), guildId = String(guild?.id || '');
    if (!SNOWFLAKE.test(userId) || !guildId || isActualGuildOwner(userId, guild)) return false;
    return explicitOwnerIds.has(userId) || bindings[guildId]?.userId === userId;
  }
  // Compatibility helper for non-owner operator workflows. Owner-only controls
  // must use isActualGuildOwner rather than this combined predicate.
  function isBotOwner(identity, guild) {
    return isActualGuildOwner(identity, guild) || isAuthorizedBotOperator(identity, guild);
  }

  return {
    initialize,
    isBotOwner,
    isActualGuildOwner,
    isAuthorizedBotOperator,
    getBindings() {
      return structuredClone(bindings);
    }
  };
}
