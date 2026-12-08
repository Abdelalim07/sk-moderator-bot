import { resolveNamedEntity, normalizeEntityName } from '../src/ai/names.mjs';

const SNOWFLAKE = /^\d{17,22}$/u;

export function parseRoleOperations(tokens = [], defaultAction = 'toggle') {
  if (!Array.isArray(tokens) || !tokens.length) throw new Error('Select at least one role.');
  if (!['add', 'remove', 'toggle'].includes(defaultAction)) throw new Error('Invalid default role action.');
  const operations = [];
  const seen = new Map();
  for (const tokenValue of tokens) {
    const token = String(tokenValue || '').trim();
    if (!token) continue;
    const marker = token[0];
    const action = marker === '+' ? 'add' : marker === '-' ? 'remove' : defaultAction;
    const rawToken = marker === '+' || marker === '-' ? token.slice(1).trim() : token;
    const raw = rawToken.replace(/^"(.*)"$/su, '$1').trim();
    if (!raw) throw new Error('A role operation cannot be empty.');
    const mention = /^<@&(\d{17,22})>$/u.exec(raw);
    const id = mention?.[1] || (SNOWFLAKE.test(raw) ? raw : null);
    const key = id ? 'id:' + id : 'name:' + normalizeEntityName(raw);
    if (!id && !normalizeEntityName(raw)) throw new Error('A role name cannot be empty.');
    const prior = seen.get(key);
    if (prior) {
      if (prior.action !== action) throw new Error('The same role was assigned conflicting operations. Specify it only once.');
      continue;
    }
    const operation = { action, raw, id, key };
    seen.set(key, operation);
    operations.push(operation);
  }
  if (!operations.length) throw new Error('Select at least one role.');
  if (operations.length > 20) throw new Error('Manage no more than 20 roles in one command.');
  return operations;
}

export function resolveRoleOperations(roles, operations = []) {
  const collection = roles?.cache || roles;
  const values = collection?.values ? [...collection.values()] : Array.isArray(collection) ? collection : [];
  return operations.map(operation => {
    let matches;
    if (operation.id) {
      const role = collection?.get?.(operation.id) || values.find(item => String(item.id) === operation.id);
      matches = role ? [role] : [];
    } else {
      const resolved = resolveNamedEntity(values, operation.raw, { getName: role => role.name });
      if (resolved.status === 'ambiguous') {
        throw new Error('Role name is ambiguous: ' + operation.raw + '. Choose one: ' + resolved.options.join(' / ') + '.');
      }
      matches = resolved.status === 'matched' ? [resolved.item] : [];
    }
    if (!matches.length) throw new Error('Role not found: ' + operation.raw);
    if (matches.length > 1) throw new Error('Role name is ambiguous: ' + operation.raw + '. Choose one: ' + matches.map(role => role.name).slice(0, 5).join(' / ') + '.');
    return { ...operation, role: matches[0] };
  });
}

export function roleHierarchyError({ guildId, guildOwnerId, target, actorMember, botMember, role, actorIsOwner = false, actorIsAdmin = false, protectedRoleIds = [] } = {}) {
  if (!target || !botMember || !role) return 'Could not resolve the target, bot member, or role.';
  if (target.id === guildOwnerId) return 'Discord does not allow bots to modify the actual server owner.';
  if (target.id === botMember.id) return 'The bot cannot manage its own roles.';
  if (!botMember.permissions?.has?.('ManageRoles')) return 'SK Moderator needs the Manage Roles permission.';
  const botPosition = Number(botMember.roles?.highest?.position ?? -1);
  const targetPosition = Number(target.roles?.highest?.position ?? -1);
  if (botPosition <= targetPosition) return 'Move the SK Moderator role above the target member\'s highest role first.';
  const actorPosition = Number(actorMember?.roles?.highest?.position ?? -1);
  if (!actorIsOwner && actorMember && targetPosition >= actorPosition)
    return 'You cannot manage a member whose highest role is equal to or above your own.';
  if (role.id === guildId) return 'The @everyone role cannot be assigned or removed.';
  if (role.managed) return 'This role is managed by an integration and cannot be changed by the bot.';
  if (Number(role.position ?? -1) >= botPosition) return 'Move the SK Moderator role above the selected role first.';
  if (!actorIsOwner && actorMember && Number(role.position ?? -1) >= actorPosition)
    return 'You cannot manage a role equal to or above your highest role.';
  if (protectedRoleIds.map(String).includes(String(role.id)) && !actorIsOwner)
    return 'This role is protected and can only be managed by the server owner.';
  const permissions = role.permissions;
  const administrator = permissions?.has?.('Administrator') || permissions?.has?.(8n);
  if (administrator && !actorIsOwner) return 'Only the actual server owner may assign or remove an Administrator role.';
  const sensitive = ['ManageGuild', 'ManageRoles', 'ManageChannels', 'BanMembers', 'KickMembers', 'ManageWebhooks'];
  const hasSensitive = sensitive.some(flag => permissions?.has?.(flag));
  if (hasSensitive && !actorIsOwner && !actorIsAdmin)
    return 'This privileged role requires Administrator-level authorization.';
  return null;
}

const memberLocks = new Map();
export async function withRoleMutationLock(key, operation) {
  const lockKey = String(key);
  const previous = memberLocks.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  memberLocks.set(lockKey, current);
  await previous.catch(() => {});
  try { return await operation(); }
  finally {
    release();
    if (memberLocks.get(lockKey) === current) memberLocks.delete(lockKey);
  }
}

export async function applyRoleOperations(member, operations, reason = 'SK Moderator role management') {
  const results = [];
  for (const operation of operations) {
    const role = operation.role;
    const hadRole = member.roles.cache.has(role.id);
    const desired = operation.action === 'add' ? true
      : operation.action === 'remove' ? false : !hadRole;
    if (desired === hadRole) {
      results.push({ role, action: operation.action, status: 'unchanged', hadRole, hasRole: hadRole });
      continue;
    }
    try {
      if (desired) await member.roles.add(role.id, reason);
      else await member.roles.remove(role.id, reason);
      results.push({ role, action: desired ? 'add' : 'remove', status: 'applied', hadRole, hasRole: desired });
    } catch (error) {
      results.push({ role, action: desired ? 'add' : 'remove', status: 'failed', hadRole, hasRole: member.roles.cache.has(role.id), code: Number(error?.code) || null });
    }
  }
  return results;
}

export function summarizeRoleResults(results = []) {
  const labels = { applied: '✅', unchanged: '↔️', failed: '❌' };
  return results.map(result => labels[result.status] + ' ' +
    (result.action === 'add' ? 'Added' : result.action === 'remove' ? 'Removed' : 'Unchanged') +
    ': **' + result.role.name + '**' +
    (result.status === 'failed' ? ' — Discord rejected the change' : result.status === 'unchanged' ? ' — already in the requested state' : '')).join('\n');
}
