import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits } from 'discord.js';
import { AI_TOOL_ALLOWLIST, executeConfirmedAction } from '../src/ai/tools.mjs';

const OWNER_ID = '11111111111111111';
const BOT_ID = '22222222222222222';
const MEMBER_ID = '33333333333333333';

function makeBanFixture(config = {}) {
  const sent = [];
  const banCalls = [];
  const events = [];
  const member = {
    id: MEMBER_ID,
    displayName: 'Gucci',
    roles: { highest: { position: 1 } },
    user: {
      id: MEMBER_ID,
      username: 'Gucci',
      send: async payload => {
        sent.push(payload);
        events.push('dm');
        return { id: 'dm-message-1' };
      }
    },
    ban: async options => { banCalls.push(options); events.push('ban'); }
  };
  const actor = {
    id: OWNER_ID,
    roles: { highest: { position: 10 } },
    permissions: { has: () => false },
    user: { id: OWNER_ID, username: 'Owner' }
  };
  const botMember = {
    id: BOT_ID,
    roles: { highest: { position: 20 } },
    permissions: { has: permission => permission === PermissionFlagsBits.BanMembers }
  };
  const memberMap = new Map([[OWNER_ID, actor], [BOT_ID, botMember], [MEMBER_ID, member]]);
  const guild = {
    id: '44444444444444444',
    name: 'Shadow Kings',
    ownerId: OWNER_ID,
    members: {
      cache: memberMap,
      fetch: async options => {
        const id = String(options?.user || options);
        const found = memberMap.get(id);
        if (!found) throw new Error('Unknown member');
        return found;
      },
      fetchMe: async () => botMember
    }
  };
  return {
    guild, member, sent, banCalls, events,
    getGuildConfig: () => config
  };
}

test('AI ban tool exposes an optional DM message field', () => {
  const tool = AI_TOOL_ALLOWLIST.find(item => item.function.name === 'moderate_member');
  assert.equal(tool.function.parameters.properties.dm_message.type, 'string');
  assert.equal(tool.function.parameters.properties.dm_message.maxLength, 1800);
});

test('confirmed AI ban sends the requested custom DM without enabling mentions', async () => {
  const fixture = makeBanFixture();
  const result = await executeConfirmedAction({
    guild: fixture.guild,
    actorId: OWNER_ID,
    getGuildConfig: fixture.getGuildConfig,
    item: {
      id: 'ban-test-1',
      action: 'moderate_member',
      args: {
        operation: 'ban',
        member_name: 'Gucci',
        reason: 'Repeated spam',
        dm_message: 'You were banned from Shadow Kings.'
      }
    }
  });

  assert.equal(fixture.banCalls.length, 1);
  assert.equal(fixture.banCalls[0].reason, 'Repeated spam');
  assert.equal(fixture.sent.length, 1);
  const notice = fixture.sent[0].embeds[0].toJSON();
  assert.equal(notice.description, 'You were banned from Shadow Kings.');
  assert.match(notice.title, /𝐁𝐀𝐍 𝐍𝐎𝐓𝐈𝐂𝐄/u);
  assert.deepEqual(fixture.sent[0].allowedMentions, { parse: [], users: [], roles: [], repliedUser: false });
  assert.deepEqual(fixture.events, ['dm', 'ban'], 'the custom embed must be sent before the ban API is called');
  assert.equal(result.dmStatus, 'sent');
  assert.match(result.message, /Custom DM sent before the ban/u);
});

test('AI ban succeeds but does not send the custom DM when server ban DMs are disabled', async () => {
  const fixture = makeBanFixture({ dmPunishments: false });
  const result = await executeConfirmedAction({
    guild: fixture.guild,
    actorId: OWNER_ID,
    getGuildConfig: fixture.getGuildConfig,
    item: {
      id: 'ban-test-disabled',
      action: 'moderate_member',
      args: {
        operation: 'ban',
        member_name: 'Gucci',
        reason: 'Repeated spam',
        dm_message: 'You were banned.'
      }
    }
  });

  assert.equal(fixture.banCalls.length, 1);
  assert.equal(fixture.sent.length, 0);
  assert.equal(result.dmStatus, 'disabled');
  assert.match(result.message, /DM disabled by server settings/u);
});

test('AI moderation rejects custom DM messages on actions other than a ban', async () => {
  const fixture = makeBanFixture();
  await assert.rejects(executeConfirmedAction({
    guild: fixture.guild,
    actorId: OWNER_ID,
    getGuildConfig: fixture.getGuildConfig,
    item: {
      id: 'timeout-with-dm',
      action: 'moderate_member',
      args: {
        operation: 'timeout',
        member_name: 'Gucci',
        reason: 'spam',
        dm_message: 'You were timed out.'
      }
    }
  }), /only supported for a ban/u);
});
