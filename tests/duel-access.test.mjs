import test from 'node:test';
import assert from 'node:assert/strict';
import { grantDuelAccess, isDuelAuthorized, listDuelAccess, revokeDuelAccess } from '../discord-bot/duel-access.mjs';
import { resolveDuelPreset } from '../discord-bot/fleet-duel.mjs';

const owner = '11111111111111111', user = '22222222222222222', role = '33333333333333333', other = '44444444444444444';

test('only the server owner is authorized by default', () => {
  assert.equal(isDuelAuthorized({ guildOwnerId: owner, userId: owner }), true);
  assert.equal(isDuelAuthorized({ guildOwnerId: owner, userId: user }), false);
  assert.equal(isDuelAuthorized({ guildOwnerId: owner, userId: user, access: { admin: true } }), false);
});

test('owner-granted user and role access works and persists as plain data', () => {
  let access = grantDuelAccess({}, 'users', user, owner, '2026-12-07T00:00:00.000Z');
  access = grantDuelAccess(access, 'roles', role, owner);
  assert.equal(isDuelAuthorized({ guildOwnerId: owner, userId: user, access }), true);
  assert.equal(isDuelAuthorized({ guildOwnerId: owner, userId: other, roleIds: [role], access }), true);
  assert.equal(listDuelAccess(access).users[0].grantedAt, '2026-12-07T00:00:00.000Z');
});

test('revoking user and role grants denies access', () => {
  let access = grantDuelAccess({}, 'users', user, owner);
  access = grantDuelAccess(access, 'roles', role, owner);
  access = revokeDuelAccess(access, 'users', user);
  access = revokeDuelAccess(access, 'roles', role);
  assert.equal(isDuelAuthorized({ guildOwnerId: owner, userId: user, roleIds: [role], access }), false);
});

test('Duel presets map to the same Fleet region options', () => {
  assert.deepEqual(resolveDuelPreset('EU-1'), { region: 'Europe', name: 'EU-1' });
  assert.deepEqual(resolveDuelPreset('NA-1'), { region: 'America', name: 'NA-1' });
  assert.deepEqual(resolveDuelPreset('AS-1'), { region: 'Asia', name: 'AS-1' });
  assert.equal(resolveDuelPreset('EU-9'), null);
});
