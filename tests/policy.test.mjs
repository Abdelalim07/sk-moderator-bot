import test from 'node:test';
import assert from 'node:assert/strict';
import { friendlyDiscordError, hasTimeoutPermission, isCommandAllowed, isModerator, sendSafeDM, targetSafetyError } from '../discord-bot/policy.mjs';
const member=(id,roleIds,position,permissions=[])=>({id,permissions:{has:value=>permissions.includes(value)},roles:{cache:new Map(roleIds.map(role=>[role,{}])),highest:{position}}});
test('Moderate Members allows timeout without granting general moderator access', () => {
  const timeoutOnly = member('timeout-only', [], 1, ['ModerateMembers']);
  assert.equal(hasTimeoutPermission(timeoutOnly), true);
  assert.equal(isModerator(timeoutOnly, {}), false);
  assert.equal(hasTimeoutPermission(member('no-timeout', [], 1)), false);
});

test('moderator access accepts Discord permissions and configured mod roles',()=>{assert.equal(isModerator(member('a',[],1,['ManageGuild']),{}),true);assert.equal(isModerator(member('b',['mod'],1),{modRoles:['mod']}),true);assert.equal(isModerator(member('c',[],1),{}),false);});
test('per-command roles and channels are enforced',()=>{const m={member:member('u',['staff'],1),channel:{id:'mods'}};const c={commands:{warn:{allowedRoles:['staff'],ignoredRoles:['muted'],allowedChannels:['mods']}}};assert.equal(isCommandAllowed(m,c,'warn'),true);assert.equal(isCommandAllowed(m,{commands:{warn:{enabled:false}}},'warn'),false);assert.equal(isCommandAllowed({...m,channel:{id:'general'}},c,'warn'),false);assert.equal(isCommandAllowed({member:member('u',['staff','muted'],1),channel:{id:'mods'}},c,'warn'),false);});
test('role hierarchy blocks self, owner, equal and higher roles',()=>{const a=member('mod',['mod'],5),b=member('bot',['bot'],10);assert.match(targetSafetyError({actor:a,target:a,botMember:b,guildOwnerId:'owner'}),/yourself/);assert.match(targetSafetyError({actor:a,target:member('owner',[],0),botMember:b,guildOwnerId:'owner'}),/owner/);assert.match(targetSafetyError({actor:a,target:member('peer',[],5),botMember:b,guildOwnerId:'owner'}),/equal to or above/);assert.equal(targetSafetyError({actor:a,target:member('low',[],1),botMember:b,guildOwnerId:'owner'}),null);assert.match(targetSafetyError({actor:member('owner',[],20),target:member('high',[],11),botMember:b,guildOwnerId:'owner'}),/SK Moderator role/);});
test('DM sender reports delivered, disabled, blocked and failed cases',async()=>{assert.equal((await sendSafeDM({id:'u',send:async()=>{}},{})).status,'sent');assert.equal((await sendSafeDM({id:'u',send:async()=>{throw {code:50007};}},{})).status,'recipient-unavailable');assert.equal((await sendSafeDM({id:'u',send:async()=>{}},{},{enabled:false})).status,'disabled');assert.equal((await sendSafeDM({id:'u',send:async()=>{throw {code:50013};}},{},{logger:{warn(){}}})).status,'failed');});
test('Discord permission errors return actionable guidance',()=>assert.match(friendlyDiscordError({code:50013}),/missing a required permission/));

test('delegated bot owner may pass actor role hierarchy but cannot target the real Discord owner or outrank the bot',()=>{const delegated=member('delegate',['junior'],1),bot=member('bot',['bot'],10),high=member('high',[],8);assert.equal(targetSafetyError({actor:delegated,target:high,botMember:bot,guildOwnerId:'owner',actorIsBotOwner:true}),null);assert.match(targetSafetyError({actor:delegated,target:member('owner',[],0),botMember:bot,guildOwnerId:'owner',actorIsBotOwner:true}),/actual Discord server owner is protected/);assert.match(targetSafetyError({actor:delegated,target:member('above-bot',[],11),botMember:bot,guildOwnerId:'owner',actorIsBotOwner:true}),/SK Moderator role above/);});

test('DM sender accepts a Discord GuildMember and sends through its User', async () => {
  const payload = { content: 'You were banned for repeated spam.' };
  const delivered = [];
  const guildMember = {
    id: 'guild-member-id',
    user: {
      id: 'discord-user-id',
      send: async message => delivered.push(message)
    }
  };

  const result = await sendSafeDM(guildMember, payload);

  assert.deepEqual(result, { sent: true, status: 'sent' });
  assert.deepEqual(delivered, [payload]);
});

test('DM sender reports closed DMs when the target is a GuildMember', async () => {
  const guildMember = {
    id: 'guild-member-id',
    user: {
      id: 'discord-user-id',
      send: async () => { throw { code: 50007 }; }
    }
  };
  const result = await sendSafeDM(guildMember, {}, { logger: { info() {} } });
  assert.equal(result.status, 'recipient-unavailable');
});
