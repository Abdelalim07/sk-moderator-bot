const snowflake = value => typeof value === 'string' && /^\d{17,22}$/u.test(value);

export function normalizeDuelAccess(value = {}) {
  const normalize = rows => Array.isArray(rows)
    ? rows.filter(row => row && snowflake(String(row.id))).map(row => ({
      id: String(row.id),
      grantedAt: typeof row.grantedAt === 'string' ? row.grantedAt : null,
      grantedBy: snowflake(String(row.grantedBy || '')) ? String(row.grantedBy) : null,
    })).slice(0, 250)
    : [];
  return { users: normalize(value.users), roles: normalize(value.roles) };
}

export function isDuelAuthorized({ guildOwnerId, userId, roleIds = [], access = {} }) {
  if (userId && userId === guildOwnerId) return true;
  const grants = normalizeDuelAccess(access);
  return grants.users.some(row => row.id === userId) ||
    grants.roles.some(row => roleIds.includes(row.id));
}

export function grantDuelAccess(access, kind, id, grantedBy, now = new Date().toISOString()) {
  if (!['users', 'roles'].includes(kind) || !snowflake(id) || !snowflake(grantedBy))
    throw new Error('Invalid Duel access grant.');
  const next = normalizeDuelAccess(access);
  if (!next[kind].some(row => row.id === id))
    next[kind].push({ id, grantedAt: now, grantedBy });
  return next;
}

export function revokeDuelAccess(access, kind, id) {
  if (!['users', 'roles'].includes(kind) || !snowflake(id)) throw new Error('Invalid Duel access target.');
  const next = normalizeDuelAccess(access);
  next[kind] = next[kind].filter(row => row.id !== id);
  return next;
}

export function listDuelAccess(access) {
  return normalizeDuelAccess(access);
}
