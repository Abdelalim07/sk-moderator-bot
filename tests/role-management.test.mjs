import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRoleOperations, resolveRoleOperations, roleHierarchyError,
  applyRoleOperations, withRoleMutationLock,
} from '../discord-bot/role-management.mjs';

const makeRole = (id, name, position = 1, flags = []) => ({
  id, name, position, managed: false,
  permissions: { has: value => flags.includes(String(value)) || flags.includes(String(value) === 'Administrator' ? '8' : String(value)) },
});
const makeMember = (id, roleIds = [], position = 1, permissions = []) => ({
  id, roles: {
    cache: new Map(roleIds.map(role => [role, {}])),
    highest: { position },
  },
  permissions: { has: value => permissions.includes(String(value)) },
});

test('parses add, remove and default toggle operations in one command', () => {
  assert.deepEqual(parseRoleOperations(['+Leader', '-Commander', 'Bestplayer']).map(x => [x.action, x.raw]), [
    ['add', 'Leader'], ['remove', 'Commander'], ['toggle', 'Bestplayer'],
  ]);
});
test('supports quoted multi-word names, role mentions and IDs', () => {
  const result = parseRoleOperations(['+"Best Player"', '<@&12345678901234567>', '12345678901234568']);
  assert.deepEqual(result.map(x => [x.action, x.raw, x.id]), [
    ['add', 'Best Player', null],
    ['toggle', '<@&12345678901234567>', '12345678901234567'],
    ['toggle', '12345678901234568', '12345678901234568'],
  ]);
});
test('rejects conflicting duplicate role operations and excessive batches', () => {
  assert.throws(() => parseRoleOperations(['+Leader', '-Leader']), /conflicting/);
  assert.throws(() => parseRoleOperations(Array.from({ length: 21 }, (_, i) => 'Role' + i)), /20 roles/);
});
test('resolves role names case-insensitively and rejects ambiguous names', () => {
  const roles = { cache: new Map([['1', makeRole('1', 'Leader')], ['2', makeRole('2', 'Commander')], ['3', makeRole('3', 'Leader')]]) };
  assert.equal(resolveRoleOperations(roles, parseRoleOperations(['Commander']))[0].role.id, '2');
  assert.throws(() => resolveRoleOperations(roles, parseRoleOperations(['Leader'])), /ambiguous/);
  assert.throws(() => resolveRoleOperations(roles, parseRoleOperations(['Missing'])), /not found/);
});
test('resolves role names while ignoring emoji and separators, and reports fuzzy ambiguity', () => {
  const roles = { cache: new Map([
    ['1', makeRole('1', '🛡・Moderator')],
    ['2', makeRole('2', '🎮・Training')],
    ['3', makeRole('3', 'Moderator Team')],
  ]) };
  assert.equal(resolveRoleOperations(roles, parseRoleOperations(['moderator']))[0].role.id, '1');
  assert.equal(resolveRoleOperations(roles, parseRoleOperations(['TRAINING']))[0].role.id, '2');
  assert.throws(() => resolveRoleOperations(roles, parseRoleOperations(['moder'])), /ambiguous|not found/i);
  assert.throws(() => resolveRoleOperations(roles, parseRoleOperations(['missing'])), /not found/i);
});

test('hierarchy allows Administrator targets below the bot, but not the guild owner or equal roles', () => {
  const bot = { ...makeMember('bot', ['bot'], 20, ['ManageRoles']) };
  const role = makeRole('r', 'Leader', 10);
  const adminTarget = makeMember('admin-target', ['admin'], 15, ['Administrator']);
  const higherStaff = makeMember('higher-staff', [], 18);
  assert.equal(roleHierarchyError({ guildId: 'g', guildOwnerId: 'owner', target: adminTarget, actorMember: higherStaff, botMember: bot, role }), null);
  assert.match(roleHierarchyError({ guildId: 'g', guildOwnerId: 'owner', target: adminTarget, actorMember: makeMember('lower-staff', [], 12), botMember: bot, role }), /equal to or above your own/);
  assert.match(roleHierarchyError({ guildId: 'g', guildOwnerId: 'owner', target: makeMember('owner', [], 0), actorMember: higherStaff, botMember: bot, role }), /server owner/);
  assert.match(roleHierarchyError({ guildId: 'g', guildOwnerId: 'owner', target: makeMember('peer', [], 20), botMember: bot, role }), /above the target/);
});
test('enforces the invoking moderator hierarchy while preserving the server-owner exception', () => {
  const bot = makeMember('bot', [], 30, ['ManageRoles']);
  const target = makeMember('target', [], 12);
  const actor = makeMember('actor', [], 15);
  const safeRole = makeRole('safe', 'Safe', 10);
  const peerRole = makeRole('peer-role', 'PeerRole', 15);
  const highRole = makeRole('high-role', 'HighRole', 18);
  assert.equal(roleHierarchyError({ guildId: 'g', guildOwnerId: 'owner', target, actorMember: actor, botMember: bot, role: safeRole }), null);
  assert.match(roleHierarchyError({ guildId: 'g', guildOwnerId: 'owner', target, actorMember: actor, botMember: bot, role: peerRole }), /equal to or above your highest role/);
  assert.match(roleHierarchyError({ guildId: 'g', guildOwnerId: 'owner', target, actorMember: actor, botMember: bot, role: highRole }), /equal to or above your highest role/);
  const protectedAdmin = makeRole('admin-role', 'Administrator', 18, ['Administrator']);
  assert.equal(roleHierarchyError({ guildId: 'g', guildOwnerId: 'owner', target, actorMember: makeMember('owner', [], 1), botMember: bot, role: protectedAdmin, actorIsOwner: true, protectedRoleIds: ['admin-role'] }), null);
});

test('rejects unmanageable, managed, everyone and protected roles', () => {
  const target = makeMember('target', [], 1);
  const bot = makeMember('bot', [], 20, ['ManageRoles']);
  assert.match(roleHierarchyError({ guildId: 'g', target, botMember: bot, role: makeRole('g', '@everyone') }), /@everyone/);
  assert.match(roleHierarchyError({ guildId: 'g', target, botMember: bot, role: { ...makeRole('managed', 'Integration'), managed: true } }), /integration/);
  assert.match(roleHierarchyError({ guildId: 'g', target, botMember: bot, role: makeRole('high', 'High', 20) }), /selected role/);
  assert.match(roleHierarchyError({ guildId: 'g', target, botMember: bot, role: makeRole('protected', 'Protected'), protectedRoleIds: ['protected'] }), /protected/);
  assert.match(roleHierarchyError({ guildId: 'g', target, botMember: bot, role: makeRole('admin', 'Admin', 1, ['Administrator']) }), /server owner/);
});
test('applies explicit operations and toggles per current state', async () => {
  const r1 = makeRole('1', 'Leader'), r2 = makeRole('2', 'Commander'), r3 = makeRole('3', 'Bestplayer');
  const member = {
    roles: {
      cache: new Map([['2', r2]]),
      async add(id) { this.cache.set(id, [r1, r2, r3].find(x => x.id === id)); },
      async remove(id) { this.cache.delete(id); },
    },
  };
  const operations = [
    { action: 'add', role: r1 },
    { action: 'remove', role: r2 },
    { action: 'toggle', role: r3 },
  ];
  const results = await applyRoleOperations(member, operations);
  assert.deepEqual(results.map(x => x.status), ['applied', 'applied', 'applied']);
  assert.deepEqual([...member.roles.cache.keys()], ['1', '3']);
});
test('serializes concurrent operations for the same member key', async () => {
  const order = [];
  await Promise.all([
    withRoleMutationLock('g:u', async () => { order.push('first-start'); await new Promise(r => setTimeout(r, 10)); order.push('first-end'); }),
    withRoleMutationLock('g:u', async () => { order.push('second-start'); order.push('second-end'); }),
  ]);
  assert.deepEqual(order, ['first-start', 'first-end', 'second-start', 'second-end']);
});

test('delegated bot owner bypasses actor role hierarchy while real owner and bot hierarchy remain enforced',()=>{const bot=makeMember('bot',[],20,['ManageRoles']);const delegate=makeMember('delegate',[],2);const target=makeMember('target',[],10);const role=makeRole('r','Leader',8);assert.equal(roleHierarchyError({guildId:'g',guildOwnerId:'real-owner',target,actorMember:delegate,botMember:bot,role,actorIsOwner:true,actorIsAdmin:true}),null);assert.match(roleHierarchyError({guildId:'g',guildOwnerId:'real-owner',target:makeMember('real-owner',[],0),actorMember:delegate,botMember:bot,role,actorIsOwner:true,actorIsAdmin:true}),/actual server owner/);assert.match(roleHierarchyError({guildId:'g',guildOwnerId:'real-owner',target:makeMember('too-high',[],21),actorMember:delegate,botMember:bot,role,actorIsOwner:true,actorIsAdmin:true}),/above the target/);});
