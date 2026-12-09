import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PermissionFlagsBits } from 'discord.js';
import { DatabaseSync } from 'node:sqlite';
import { openAIDatabase } from '../src/ai/database.mjs';
import { getAIConfig } from '../src/ai/config.mjs';
import { createProviderRouter } from '../src/ai/providers.mjs';
import { createToolExecutor, executeConfirmedAction, AI_TOOL_ALLOWLIST } from '../src/ai/tools.mjs';
import { confirmPendingAction } from '../src/ai/actions.mjs';
import { createAIAssistant } from '../src/ai/assistant.mjs';
import { inferRoleDMCampaignIntent } from '../src/ai/campaigns.mjs';

const OWNER_ID = '11111111111111111';
const ADMIN_ID = '22222222222222222';
const BOT_ID = '33333333333333333';
const SHADOW_ROLE_ID = '44444444444444444';
const ALLIES_ROLE_ID = '55555555555555555';
const OTHER_ROLE_ID = '66666666666666666';
const GUILD_ID = '77777777777777777';

async function withDatabase(run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-ai-campaign-test-'));
  const db = await openAIDatabase(directory);
  try {
    await run(db, directory);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function makeMember(id, roleIds, {
  username = id,
  bot = false,
  status = 'online',
  activities = [],
  send = async () => ({ id: 'dm-' + id })
} = {}) {
  const sent = [];
  const user = {
    id,
    username,
    bot,
    send: async payload => {
      sent.push(payload);
      return send(payload);
    }
  };
  return {
    id,
    user,
    displayName: username,
    roles: { cache: new Set(roleIds.map(String)) },
    presence: status ? { status, activities } : null,
    sent
  };
}

function makeFixture({ roster = [], ownerId = OWNER_ID, actorId = ownerId, duplicateAlliesRole = false, duplicateShadowRole = false } = {}) {
  const roles = [
    { id: SHADOW_ROLE_ID, name: 'Shadow kings', position: 2, managed: false },
    { id: ALLIES_ROLE_ID, name: 'Allies', position: 1, managed: false },
    { id: OTHER_ROLE_ID, name: 'Visitors', position: 1, managed: false }
  ];
  if (duplicateAlliesRole) roles.push({ id: '88888888888888888', name: 'Allies', position: 1, managed: false });
  if (duplicateShadowRole) roles.push({ id: '88999999999999999', name: 'Shadow', position: 1, managed: false });

  const actor = {
    id: actorId,
    user: { id: actorId, username: actorId, bot: false },
    permissions: { has: permission => actorId === ADMIN_ID && permission === PermissionFlagsBits.Administrator },
    roles: { highest: { position: 10 } }
  };
  const botMember = {
    id: BOT_ID,
    user: { id: BOT_ID, username: 'sk-moderator', bot: true },
    permissions: { has: () => false },
    roles: { highest: { position: 20 } }
  };
  const memberMap = new Map([[actor.id, actor], [BOT_ID, botMember], ...roster.map(member => [member.id, member])]);
  const guild = {
    id: GUILD_ID,
    ownerId,
    name: 'Shadow Kings',
    members: {
      cache: memberMap,
      fetch: async options => {
        if (options?.user) {
          const member = memberMap.get(String(options.user));
          if (!member) throw new Error('Unknown member');
          return member;
        }
        return new Map(roster.map(member => [member.id, member]));
      },
      fetchMe: async () => botMember
    },
    roles: {
      cache: new Map(roles.map(role => [role.id, { ...role, guild: { id: GUILD_ID } }])),
      fetch: async () => new Map(roles.map(role => [role.id, { ...role, guild: { id: GUILD_ID } }]))
    },
    channels: { cache: new Map() }
  };
  const getGuildConfig = () => ({});
  const isAdmin = member => member?.id === ADMIN_ID;
  return { guild, actor, botMember, roster, getGuildConfig, isAdmin };
}

function campaignArgs(roleNames, overrides = {}) {
  return {
    role_names: roleNames,
    active_only: true,
    message: '🌌 Survival is approaching. Stay ready!',
    personalize_mention: true,
    ...overrides
  };
}

function executorFor(fixture, db, options = {}) {
  return createToolExecutor({
    webResearch: {},
    getGuildConfig: fixture.getGuildConfig,
    isAdmin: fixture.isAdmin,
    db,
    ...options
  });
}

async function executeOwnerCampaign(fixture, db, args, options = {}) {
  // Owner campaign success fixtures explicitly opt into the now-default-OFF confirmation bypass.
  db.setOwnerAutoConfirm(fixture.guild.id, true, fixture.guild.ownerId);
  const executor = executorFor(fixture, db, options);
  return executor('send_role_dm_campaign', JSON.stringify(args), {
    guild: fixture.guild,
    actorId: fixture.actor.id,
    getGuildConfig: fixture.getGuildConfig,
    isAdmin: fixture.isAdmin,
    discordMentions: options.discordMentions || { people: [], channels: [], roles: [] }
  });
}

test('campaign tool exists and owner can target the exact Shadow kings role', async () => {
  await withDatabase(async db => {
    const shadow = makeMember('90000000000000001', [SHADOW_ROLE_ID]);
    const allies = makeMember('90000000000000002', [ALLIES_ROLE_ID]);
    const fixture = makeFixture({ roster: [shadow, allies] });
    const result = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']));
    assert.ok(AI_TOOL_ALLOWLIST.some(tool => tool.function.name === 'send_role_dm_campaign'));
    assert.equal(result.status, 'completed');
    assert.equal(result.result.sent, 1);
    assert.equal(shadow.sent.length, 1);
    assert.equal(allies.sent.length, 0);
  });
});

test('campaign can target Allies independently without including other roles', async () => {
  await withDatabase(async db => {
    const shadow = makeMember('90000000000000003', [SHADOW_ROLE_ID]);
    const allies = makeMember('90000000000000004', [ALLIES_ROLE_ID]);
    const fixture = makeFixture({ roster: [shadow, allies] });
    const result = await executeOwnerCampaign(fixture, db, campaignArgs(['Allies']));
    assert.equal(result.result.sent, 1);
    assert.equal(shadow.sent.length, 0);
    assert.equal(allies.sent.length, 1);
  });
});

test('multiple campaign roles use OR logic and members with both roles receive one DM', async () => {
  await withDatabase(async db => {
    const both = makeMember('90000000000000005', [SHADOW_ROLE_ID, ALLIES_ROLE_ID]);
    const shadow = makeMember('90000000000000006', [SHADOW_ROLE_ID]);
    const allies = makeMember('90000000000000007', [ALLIES_ROLE_ID]);
    const visitor = makeMember('90000000000000008', [OTHER_ROLE_ID]);
    const fixture = makeFixture({ roster: [both, shadow, allies, visitor] });
    const result = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings', 'Allies']));
    assert.equal(result.result.sent, 3);
    assert.equal(both.sent.length, 1);
    assert.equal(shadow.sent.length, 1);
    assert.equal(allies.sent.length, 1);
    assert.equal(visitor.sent.length, 0);
  });
});

test('active-only uses online/idle Discord presence and excludes offline, DND and unknown status', async () => {
  await withDatabase(async db => {
    const online = makeMember('90000000000000009', [SHADOW_ROLE_ID], { status: 'online' });
    const idle = makeMember('90000000000000010', [SHADOW_ROLE_ID], { status: 'idle' });
    const dnd = makeMember('90000000000000011', [SHADOW_ROLE_ID], { status: 'dnd' });
    const offline = makeMember('90000000000000012', [SHADOW_ROLE_ID], { status: 'offline' });
    const unknown = makeMember('90000000000000013', [SHADOW_ROLE_ID], { status: null });
    const fixture = makeFixture({ roster: [online, idle, dnd, offline, unknown] });
    const result = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']));
    assert.equal(result.result.sent, 2);
    assert.equal(result.result.inactiveSkipped, 3);
    assert.equal(result.result.activitySource, 'discord_presence_online_idle_proxy');
  });
});

test('bot accounts and invalid non-member entries are excluded from delivery', async () => {
  await withDatabase(async db => {
    const human = makeMember('90000000000000014', [SHADOW_ROLE_ID]);
    const bot = makeMember('90000000000000015', [SHADOW_ROLE_ID], { bot: true });
    const malformed = { id: '90000000000000099', roles: { cache: new Set([SHADOW_ROLE_ID]) } };
    const fixture = makeFixture({ roster: [human, bot, malformed] });
    const result = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']));
    assert.equal(result.result.sent, 1);
    assert.equal(result.result.botSkipped, 1);
    assert.equal(result.result.invalidSkipped, 1);
    assert.equal(bot.sent.length, 0);
  });
});

test('outgoing DMs are individually personalized and allow only that recipient mention', async () => {
  await withDatabase(async db => {
    const member = makeMember('90000000000000016', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [member] });
    await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings'], {
      message: '@everyone @here <@99999999999999999> <@&55555555555555555> prepare for Survival'
    }));
    const payload = member.sent[0];
    assert.match(payload.content, new RegExp('<@' + member.id + '>'));
    assert.match(payload.content, /@everyone @here/u);
    assert.deepEqual(payload.allowedMentions, {
      parse: [],
      users: [member.id],
      roles: [],
      repliedUser: false
    });
  });
});

test('a member with closed DMs fails independently and delivery continues to other recipients', async () => {
  await withDatabase(async db => {
    const closed = makeMember('90000000000000017', [SHADOW_ROLE_ID], {
      send: async () => { const error = new Error('Cannot send messages to this user'); error.code = 50007; throw error; }
    });
    const available = makeMember('90000000000000018', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [closed, available] });
    const result = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']));
    assert.equal(result.result.sent, 1);
    assert.equal(result.result.failed, 1);
    assert.equal(result.result.dmUnavailable, 1);
    assert.equal(available.sent.length, 1);
  });
});

test('campaign delivery concurrency is bounded to two in-flight DMs', async () => {
  await withDatabase(async db => {
    let inFlight = 0;
    let peak = 0;
    const roster = Array.from({ length: 9 }, (_, index) => makeMember('9100000000000000' + index, [SHADOW_ROLE_ID], {
      send: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setTimeout(resolve, 3));
        inFlight -= 1;
        return { id: 'sent-' + index };
      }
    }));
    const fixture = makeFixture({ roster });
    const result = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']));
    assert.equal(result.result.sent, 9);
    assert.ok(peak <= 2, 'peak concurrency was ' + peak);
  });
});

test('repeated campaign tool calls are idempotent and audience cooldown blocks a changed message', async () => {
  await withDatabase(async db => {
    const member = makeMember('90000000000000019', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [member] });
    const first = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']));
    const second = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']));
    const changed = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings'], { message: 'A different message.' }));
    assert.equal(first.result.sent, 1);
    assert.equal(second.result.status, 'duplicate');
    assert.equal(changed.result.status, 'cooldown');
    assert.equal(member.sent.length, 1);
  });
});

test('owner campaign bypasses confirmation only after auto-confirm is enabled; admin remains confirmation-gated', async () => {
  await withDatabase(async db => {
    const ownerTarget = makeMember('90000000000000020', [SHADOW_ROLE_ID]);
    const ownerFixture = makeFixture({ roster: [ownerTarget] });
    db.setOwnerAutoConfirm(ownerFixture.guild.id, true, ownerFixture.guild.ownerId);
    const ownerResult = await executeOwnerCampaign(ownerFixture, db, campaignArgs(['Shadow kings']));
    assert.equal(ownerResult.status, 'completed');
    assert.equal(ownerTarget.sent.length, 1);

    const adminTarget = makeMember('90000000000000021', [ALLIES_ROLE_ID]);
    const adminFixture = makeFixture({ roster: [adminTarget], actorId: ADMIN_ID });
    const adminExecutor = executorFor(adminFixture, db);
    const proposal = await adminExecutor('send_role_dm_campaign', JSON.stringify(campaignArgs(['Allies'])), {
      guild: adminFixture.guild,
      actorId: ADMIN_ID,
      getGuildConfig: adminFixture.getGuildConfig,
      isAdmin: adminFixture.isAdmin,
      discordMentions: { people: [], channels: [], roles: [] }
    });
    assert.equal(proposal.status, 'awaiting_confirmation');
    assert.equal(adminTarget.sent.length, 0);
    const confirmed = await confirmPendingAction({
      id: proposal.pendingAction.id,
      guildId: adminFixture.guild.id,
      requesterId: ADMIN_ID,
      authorize: async () => ({ ok: true }),
      execute: item => executeConfirmedAction({
        guild: adminFixture.guild,
        actorId: ADMIN_ID,
        item,
        getGuildConfig: adminFixture.getGuildConfig,
        isAdmin: adminFixture.isAdmin,
        db
      })
    });
    assert.equal(confirmed.ok, true);
    assert.equal(adminTarget.sent.length, 1);
  });
});

test('non-admin cannot impersonate owner by supplying an owner-like tool request', async () => {
  await withDatabase(async db => {
    const target = makeMember('90000000000000022', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [target], actorId: '99999999999999991' });
    const executor = executorFor(fixture, db);
    await assert.rejects(
      executor('send_role_dm_campaign', JSON.stringify(campaignArgs(['Shadow kings'])), {
        guild: fixture.guild,
        actorId: '99999999999999991',
        getGuildConfig: fixture.getGuildConfig,
        isAdmin: () => false,
        discordMentions: { people: [], channels: [], roles: [] }
      }),
      /Administrator access is required/u
    );
    assert.equal(target.sent.length, 0);
  });
});

test('native Discord role mention resolves to its exact role even when duplicate names exist', async () => {
  await withDatabase(async db => {
    const target = makeMember('90000000000000023', [ALLIES_ROLE_ID]);
    const duplicateTarget = makeMember('90000000000000024', ['88888888888888888']);
    const fixture = makeFixture({ roster: [target, duplicateTarget], duplicateAlliesRole: true });
    db.setOwnerAutoConfirm(fixture.guild.id, true, fixture.guild.ownerId);
    const executor = executorFor(fixture, db);
    const result = await executor('send_role_dm_campaign', JSON.stringify(campaignArgs(['Allies'])), {
      guild: fixture.guild,
      actorId: OWNER_ID,
      getGuildConfig: fixture.getGuildConfig,
      isAdmin: fixture.isAdmin,
      discordMentions: { people: [], channels: [], roles: [{ id: ALLIES_ROLE_ID, name: 'Allies' }] }
    });
    assert.equal(result.result.sent, 1);
    assert.equal(target.sent.length, 1);
    assert.equal(duplicateTarget.sent.length, 0);
  });
});

test('ambiguous duplicate role names without a native mention fail closed', async () => {
  await withDatabase(async db => {
    const target = makeMember('90000000000000025', [ALLIES_ROLE_ID]);
    const fixture = makeFixture({ roster: [target], duplicateAlliesRole: true });
    await assert.rejects(
      executeOwnerCampaign(fixture, db, campaignArgs(['Allies'])),
      /more than one server role is named/u
    );
    assert.equal(target.sent.length, 0);
  });
});

test('Starblast-specific activity mode requires a visible Starblast activity', async () => {
  await withDatabase(async db => {
    const playing = makeMember('90000000000000026', [SHADOW_ROLE_ID], {
      status: 'online',
      activities: [{ name: 'Starblast.io', type: 0 }]
    });
    const idle = makeMember('90000000000000027', [SHADOW_ROLE_ID], { status: 'online', activities: [] });
    const fixture = makeFixture({ roster: [playing, idle] });
    const result = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']), {
      campaignActiveFallback: 'starblast_activity'
    });
    assert.equal(result.result.sent, 1);
    assert.equal(idle.sent.length, 0);
    assert.equal(result.result.activitySource, 'discord_starblast_activity');
  });
});

test('active-only fails closed when no reliable activity signal is configured', async () => {
  await withDatabase(async db => {
    const target = makeMember('90000000000000028', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [target] });
    await assert.rejects(
      executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']), { campaignActiveFallback: 'none' }),
      /no verified activity source/u
    );
    assert.equal(target.sent.length, 0);
  });
});

test('campaign refuses to send when complete member or presence fetch fails', async () => {
  await withDatabase(async db => {
    const target = makeMember('90000000000000029', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [target] });
    fixture.guild.members.fetch = async options => {
      if (options?.user) return fixture.actor;
      throw new Error('Missing GuildMembers intent');
    };
    await assert.rejects(
      executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings'])),
      /complete current server member list/u
    );
    assert.equal(target.sent.length, 0);
  });
});

test('owner natural-language campaign intent selects exact roles, activity filter and personalized mentions', async () => {
  const fixture = makeFixture();
  const intent = await inferRoleDMCampaignIntent({
    guild: fixture.guild,
    prompt: 'Send a msg to dm all active players with Shadow kings role or Allies role to tell them to be active and ready for the next survival make the msg decorated and with mention.',
    discordMentions: { people: [], channels: [], roles: [] }
  });
  assert.deepEqual(intent.role_names, ['Shadow kings', 'Allies']);
  assert.equal(intent.active_only, true);
  assert.equal(intent.personalize_mention, true);
  assert.match(intent.message, /SURVIVAL|COMMUNITY ALERT/u);
  assert.match(intent.message, /Be active and ready for the next survival/u);
});

test('exact original owner request executes the campaign end-to-end instead of returning the bulk-DM refusal', async () => {
  await withDatabase(async (_db, directory) => {
    const shadow = makeMember('90000000000000030', [SHADOW_ROLE_ID]);
    const allies = makeMember('90000000000000031', [ALLIES_ROLE_ID]);
    const fixture = makeFixture({ roster: [shadow, allies] });
    const previousEnv = {
      enabled: process.env.SK_AI_ENABLED,
      groqKey: process.env.GROQ_API_KEY,
      groqConfirmed: process.env.SK_AI_GROQ_ZDR_CONFIRMED
    };
    process.env.SK_AI_ENABLED = 'true';
    process.env.GROQ_API_KEY = 'mock-groq-key';
    process.env.SK_AI_GROQ_ZDR_CONFIRMED = 'true';
    let assistant;
    let replyPayload;
    try {
      assistant = await createAIAssistant({
        client: { user: { id: BOT_ID } },
        dataRoot: directory,
        getGuildConfig: fixture.getGuildConfig,
        isAdmin: fixture.isAdmin,
        fetchImpl: async (url, options) => {
          assert.ok(String(url).includes('groq.com'));
          const body = JSON.parse(options.body);
          const canSetOwnerConfirm = (body.tools || []).some(tool => tool.function?.name === 'set_owner_auto_confirm');
          const lastMessage = body.messages?.at(-1);
          if (canSetOwnerConfirm && lastMessage?.role === 'user' && /turn owner auto-confirm on/iu.test(String(lastMessage.content || ''))) {
            return {
              ok: true, status: 200, headers: { get: () => null },
              json: async () => ({
                choices: [{
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{
                      id: 'call-owner-auto-confirm',
                      type: 'function',
                      function: { name: 'set_owner_auto_confirm', arguments: JSON.stringify({ enabled: true }) }
                    }]
                  }
                }],
                usage: { prompt_tokens: 120, completion_tokens: 20 }
              })
            };
          }
          return {
            ok: true, status: 200, headers: { get: () => null },
            json: async () => ({
              choices: [{
                finish_reason: 'stop',
                message: { role: 'assistant', content: 'Owner auto-confirm is ON.' }
              }],
              usage: { prompt_tokens: 120, completion_tokens: 20 }
            })
          };
        }
      });
      const botUser = { id: BOT_ID, username: 'sk-moderator', bot: true };
      const mentions = { users: new Map([[BOT_ID, botUser]]), members: new Map(), channels: new Map(), roles: new Map() };

      await assistant.handleMessage({
        guild: fixture.guild,
        author: { id: OWNER_ID, bot: false },
        channel: { id: 'channel-campaign-test' },
        mentions,
        content: '<@' + BOT_ID + '> turn owner auto-confirm on',
        reply: async payload => { replyPayload = payload; }
      });
      assert.ok(replyPayload);
      assert.match(replyPayload.content, /owner auto-confirm is on/iu);
      replyPayload = undefined;

      await assistant.handleMessage({
        guild: fixture.guild,
        author: { id: OWNER_ID, bot: false },
        channel: { id: 'channel-campaign-test' },
        mentions,
        content: '<@' + BOT_ID + '> Send a msg to dm all active players with Shadow kings role or Allies role to tell them to be active and ready for the next survival make the msg decorated and with mention.',
        reply: async payload => { replyPayload = payload; }
      });
      assert.ok(replyPayload);
      assert.match(replyPayload.content, /Campaign completed/u);
      assert.match(replyPayload.content, /Sent: 2/u);
      assert.match(replyPayload.content, /Skipped: 0/u);
      assert.equal(replyPayload.components.length, 0);
      assert.equal(shadow.sent.length, 1);
      assert.equal(allies.sent.length, 1);
      assert.ok(shadow.sent[0].content.includes('<@' + shadow.id + '>'));
      assert.ok(allies.sent[0].content.includes('<@' + allies.id + '>'));
    } finally {
      assistant?.close();
      if (previousEnv.enabled === undefined) delete process.env.SK_AI_ENABLED;
      else process.env.SK_AI_ENABLED = previousEnv.enabled;
      if (previousEnv.groqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = previousEnv.groqKey;
      if (previousEnv.groqConfirmed === undefined) delete process.env.SK_AI_GROQ_ZDR_CONFIRMED;
      else process.env.SK_AI_GROQ_ZDR_CONFIRMED = previousEnv.groqConfirmed;
    }
  });
});

test('Discord 429 retry_after is respected once and never retried indefinitely', async () => {
  await withDatabase(async db => {
    let calls = 0;
    const member = makeMember('90000000000000032', [SHADOW_ROLE_ID], {
      send: async () => {
        calls += 1;
        if (calls === 1) {
          const error = new Error('Rate limited');
          error.status = 429;
          error.retryAfter = 0.001;
          throw error;
        }
        return { id: 'dm-after-rate-limit' };
      }
    });
    const fixture = makeFixture({ roster: [member] });
    const result = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']));
    assert.equal(result.result.sent, 1);
    assert.equal(calls, 2);
  });
});

test('Discord 429 without a safe bounded retry value is recorded as failed and later recipients continue', async () => {
  await withDatabase(async db => {
    let attempts = 0;
    const limited = makeMember('90000000000000033', [SHADOW_ROLE_ID], {
      send: async () => {
        attempts += 1;
        const error = new Error('Rate limited');
        error.status = 429;
        throw error;
      }
    });
    const next = makeMember('90000000000000034', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [limited, next] });
    const result = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']));
    assert.equal(attempts, 1);
    assert.equal(result.result.sent, 1);
    assert.equal(result.result.failed, 1);
    assert.equal(result.result.rateLimitedFailures, 1);
    assert.equal(next.sent.length, 1);
  });
});

test('Cloudflare fallback preserves campaign tool arrays and can return the campaign tool call', async () => {
  await withDatabase(async db => {
    const requests = [];
    const config = {
      groqKey: 'mock-only-test-key',
      groqModel: 'openai/gpt-oss-120b',
      cloudflareAccountId: 'mock-account',
      cloudflareToken: 'mock-cloudflare-token',
      cloudflareModel: '@cf/openai/gpt-oss-20b',
      maxOutputTokens: 450,
      groqDailyLimit: 900,
      groqTpmLimit: 7200,
      cfDailyNeuronLimit: 9000,
      cfInputNeuronsPerMillion: 18182,
      cfOutputNeuronsPerMillion: 27273,
      requestTimeoutMs: 1000
    };
    const fetchImpl = async (url, options) => {
      requests.push({ url: String(url), body: JSON.parse(options.body) });
      if (String(url).includes('groq.com')) {
        return new Response(JSON.stringify({ error: { message: 'mock Groq unavailable' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0' }
        });
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call-campaign',
              type: 'function',
              function: {
                name: 'send_role_dm_campaign',
                arguments: JSON.stringify({
                  role_names: ['Shadow kings', 'Allies'],
                  active_only: true,
                  message: 'Stay ready for Survival.',
                  personalize_mention: true
                })
              }
            }]
          }
        }],
        usage: { prompt_tokens: 100, completion_tokens: 40 }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const router = createProviderRouter({ config, db, fetchImpl, sleepImpl: async () => {}, random: () => 0 });
    const campaignTool = AI_TOOL_ALLOWLIST.find(tool => tool.function.name === 'send_role_dm_campaign');
    const prompt = 'Send a DM to all active players with Shadow kings or Allies role.';
    const result = await router.complete([{ role: 'system', content: 'Use tools accurately.' }, { role: 'user', content: prompt }], [campaignTool]);
    assert.equal(result.provider, 'cloudflare');
    assert.equal(requests.length, 3, 'Groq must retry once before Cloudflare fallback.');
    assert.match(requests[0].url, /groq\.com/u);
    assert.match(requests[1].url, /groq\.com/u);
    assert.match(requests[2].url, /cloudflare\.com/u);
    assert.equal(requests[2].body.messages[1].content, prompt);
    const schema = requests[2].body.tools[0].function.parameters;
    assert.equal(schema.properties.role_names.maxItems, 5);
    assert.equal(result.choices[0].message.tool_calls[0].function.name, 'send_role_dm_campaign');
  });
});

test('overlapping role names select the longest exact role phrase instead of its shorter substring', async () => {
  await withDatabase(async db => {
    const longRoleMember = makeMember('92000000000000001', [SHADOW_ROLE_ID]);
    const shortRoleMember = makeMember('92000000000000002', ['88999999999999999']);
    const fixture = makeFixture({ roster: [longRoleMember, shortRoleMember], duplicateShadowRole: true });
    const intent = await inferRoleDMCampaignIntent({
      guild: fixture.guild,
      prompt: 'DM all active players with Shadow kings role.',
      discordMentions: { roles: [], people: [], channels: [] }
    });
    assert.deepEqual(intent.role_names, ['Shadow kings']);
    const result = await executeOwnerCampaign(fixture, db, intent);
    assert.equal(result.result.sent, 1);
    assert.equal(longRoleMember.sent.length, 1);
    assert.equal(shortRoleMember.sent.length, 0);
  });
});

test('model-supplied role IDs are ignored unless resolved from a real Discord role mention', async () => {
  await withDatabase(async db => {
    const shadow = makeMember('92000000000000003', [SHADOW_ROLE_ID]);
    const allies = makeMember('92000000000000004', [ALLIES_ROLE_ID]);
    const fixture = makeFixture({ roster: [shadow, allies] });
    db.setOwnerAutoConfirm(fixture.guild.id, true, fixture.guild.ownerId);
    const executor = executorFor(fixture, db);
    const result = await executor('send_role_dm_campaign', JSON.stringify({
      ...campaignArgs(['Shadow kings']),
      roleIds: [ALLIES_ROLE_ID]
    }), {
      guild: fixture.guild,
      actorId: OWNER_ID,
      getGuildConfig: fixture.getGuildConfig,
      isAdmin: fixture.isAdmin,
      discordMentions: { people: [], channels: [], roles: [] }
    });
    assert.equal(result.result.sent, 1);
    assert.equal(shadow.sent.length, 1);
    assert.equal(allies.sent.length, 0);
  });
});

test('campaign recipient safety cap blocks delivery before reserving or sending', async () => {
  await withDatabase(async db => {
    const first = makeMember('92000000000000005', [SHADOW_ROLE_ID]);
    const second = makeMember('92000000000000006', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [first, second] });
    await assert.rejects(
      executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']), { campaignMaxRecipients: 1 }),
      /above the configured safety cap of 1/u
    );
    assert.equal(first.sent.length, 0);
    assert.equal(second.sent.length, 0);
  });
});

test('campaign persistence records only role scope and aggregate outcomes, never DM text or recipient profiles', async () => {
  await withDatabase(async db => {
    const privateBody = 'This unique private announcement should not be stored in campaign records.';
    const member = makeMember('92000000000000007', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [member] });
    await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings'], { message: privateBody }));
    const inspector = new DatabaseSync(db.path);
    try {
      const campaign = inspector.prepare('SELECT * FROM ai_dm_campaigns LIMIT 1').get();
      const audit = inspector.prepare('SELECT actor_id, action, status, details_json FROM ai_audit WHERE action = ? LIMIT 1').get('send_role_dm_campaign');
      const columns = inspector.prepare('PRAGMA table_info(ai_dm_campaigns)').all().map(row => row.name);
      assert.ok(campaign);
      assert.ok(audit);
      assert.equal(JSON.stringify(campaign).includes(privateBody), false);
      assert.equal(audit.details_json.includes(privateBody), false);
      assert.equal(audit.actor_id, OWNER_ID);
      assert.equal(audit.action, 'send_role_dm_campaign');
      assert.equal(audit.status, 'completed');
      assert.match(audit.details_json, /"sent":1/u);
      assert.match(audit.details_json, /"authorizationMode":"guild_owner_direct"/u);
      assert.equal(columns.includes('member_id'), false);
      assert.equal(columns.includes('username'), false);
      assert.equal(columns.includes('content'), false);
    } finally {
      inspector.close();
    }
  });
});

test('short natural-language requests that name an exact role route without needing the word role', async () => {
  const fixture = makeFixture();
  const intent = await inferRoleDMCampaignIntent({
    guild: fixture.guild,
    prompt: 'Notify every active Shadow Kings player and mention each person.',
    discordMentions: { people: [], channels: [], roles: [] }
  });
  assert.deepEqual(intent.role_names, ['Shadow kings']);
  assert.equal(intent.active_only, true);
  assert.equal(intent.personalize_mention, true);
});

test('campaign activity and safety settings have bounded, explicit environment configuration', () => {
  const defaults = getAIConfig({});
  assert.equal(defaults.dmActiveFallback, 'discord_presence');
  assert.equal(defaults.dmCampaignCooldownMs, 600000);
  assert.equal(defaults.dmCampaignMaxRecipients, 500);

  const configured = getAIConfig({
    SK_AI_DM_ACTIVE_FALLBACK: 'starblast_activity',
    SK_AI_DM_CAMPAIGN_COOLDOWN_MS: '120000',
    SK_AI_DM_CAMPAIGN_MAX_RECIPIENTS: '750'
  });
  assert.equal(configured.dmActiveFallback, 'starblast_activity');
  assert.equal(configured.dmCampaignCooldownMs, 120000);
  assert.equal(configured.dmCampaignMaxRecipients, 750);

  const invalid = getAIConfig({
    SK_AI_DM_ACTIVE_FALLBACK: 'invented',
    SK_AI_DM_CAMPAIGN_COOLDOWN_MS: '1',
    SK_AI_DM_CAMPAIGN_MAX_RECIPIENTS: '5000'
  });
  assert.equal(invalid.dmActiveFallback, 'discord_presence');
  assert.equal(invalid.dmCampaignCooldownMs, 60000);
  assert.equal(invalid.dmCampaignMaxRecipients, 1000);
});

test('post-delivery outcome persistence failure is reported honestly and duplicate sends stay blocked', async () => {
  await withDatabase(async db => {
    const member = makeMember('93000000000000001', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [member] });
    const failingDb = {
      ...db,
      completeDMCampaign: () => { throw new Error('simulated SQLite write failure'); }
    };
    const first = await executeOwnerCampaign(fixture, failingDb, campaignArgs(['Shadow kings']));
    assert.equal(first.result.status, 'persistence_failed');
    assert.equal(first.result.sent, 1);
    assert.equal(member.sent.length, 1);
    const second = await executeOwnerCampaign(fixture, db, campaignArgs(['Shadow kings']));
    assert.equal(second.result.status, 'duplicate');
    assert.equal(member.sent.length, 1);
  });
});

test('audit persistence failure is distinct from campaign outcome persistence failure', async () => {
  await withDatabase(async db => {
    const member = makeMember('93000000000000002', [SHADOW_ROLE_ID]);
    const fixture = makeFixture({ roster: [member] });
    const failingDb = {
      ...db,
      audit: () => { throw new Error('simulated audit write failure'); }
    };
    const result = await executeOwnerCampaign(fixture, failingDb, campaignArgs(['Shadow kings']));
    assert.equal(result.result.status, 'audit_failed');
    assert.equal(result.result.sent, 1);
    assert.equal(member.sent.length, 1);
    const inspector = new DatabaseSync(db.path);
    try {
      const row = inspector.prepare('SELECT status, sent_count FROM ai_dm_campaigns LIMIT 1').get();
      assert.equal(row.status, 'completed');
      assert.equal(row.sent_count, 1);
    } finally {
      inspector.close();
    }
  });
});

test('mixed Egyptian Arabic and English campaign requests resolve role, activity and mention intent', async () => {
  const fixture = makeFixture();
  const intent = await inferRoleDMCampaignIntent({
    guild: fixture.guild,
    prompt: 'ابعت DM لكل الactive players اللي معاهم Shadow kings role أو Allies role وخلي الرسالة decorated ومعاها mention عشان survival الجاية.',
    discordMentions: { people: [], channels: [], roles: [] }
  });
  assert.deepEqual(intent.role_names, ['Shadow kings', 'Allies']);
  assert.equal(intent.active_only, true);
  assert.equal(intent.personalize_mention, true);
  assert.match(intent.message, /Survival/u);
});
