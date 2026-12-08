import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { isAIEnabled, getAIConfig } from '../src/ai/config.mjs';
import { openAIDatabase } from '../src/ai/database.mjs';
import { reserveGroqRequest, reserveTavilyCredit, reserveExaSearch, reserveJinaRequest, reserveCloudflareRequest, estimateCloudflareNeurons } from '../src/ai/quota.mjs';
import { createPendingAction, confirmPendingAction, cancelPendingAction } from '../src/ai/actions.mjs';
import { validatePublicHttpsUrl } from '../src/ai/search.mjs';
import { createProviderRouter } from '../src/ai/providers.mjs';
import { AI_TOOL_ALLOWLIST, createToolExecutor, executeConfirmedAction } from '../src/ai/tools.mjs';
import { createFleetClient } from '../src/ai/fleet.mjs';
import { createAIAssistant } from '../src/ai/assistant.mjs';

async function withDatabase(run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-ai-test-'));
  const db = await openAIDatabase(directory);
  try {
    await run(db, directory);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function quotaConfig(overrides = {}) {
  return {
    groqDailyLimit: 2,
    groqTpmLimit: 100,
    tavilyMonthlyLimit: 1,
    exaMonthlyMicrosLimit: 4000,
    jinaRpmLimit: 1,
    cfDailyNeuronLimit: 10,
    cfInputNeuronsPerMillion: 18182,
    cfOutputNeuronsPerMillion: 27273,
    ...overrides
  };
}

test('AI feature is disabled by default and uses only the approved model defaults', () => {
  assert.equal(isAIEnabled({}), false);
  assert.equal(isAIEnabled({ SK_AI_ENABLED: 'true' }), true);
  const config = getAIConfig({});
  assert.equal(config.groqModel, 'openai/gpt-oss-120b');
  assert.equal(config.cloudflareModel, '@cf/openai/gpt-oss-20b');
  assert.equal(getAIConfig({ GROQ_API_KEY: 'placeholder-key' }).groqKey, '');
  assert.equal(getAIConfig({ GROQ_API_KEY: 'placeholder-key', SK_AI_GROQ_ZDR_CONFIRMED: 'true' }).groqKey, 'placeholder-key');
});

test('SQLite stores server instructions, usage and audit without member-profile tables', async () => {
  await withDatabase(async (db, directory) => {
    assert.equal(db.getGuildSettings('guild-1'), null);
    db.setGuildInstructions('guild-1', 'Use Egyptian Arabic and be concise.', 'admin-1');
    assert.equal(db.getGuildSettings('guild-1').instructions, 'Use Egyptian Arabic and be concise.');
    assert.equal(db.incrementUsage('groq', 'requests', '2026-12-08', 1), 1);
    db.audit({ guildId: 'guild-1', actorId: 'admin-1', action: 'test-action', status: 'completed' });
    assert.ok(db.path.startsWith(directory));
    const inspect = new DatabaseSync(db.path);
    const tables = inspect.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
    inspect.close();
    assert.deepEqual(tables.sort(), ['ai_access_settings', 'ai_allowed_senders', 'ai_audit', 'ai_guild_settings', 'ai_server_memory', 'ai_usage', 'sqlite_sequence'].sort());
  });
});

test('quota reservations stop at the configured 90 percent safety limits', async () => {
  await withDatabase(async db => {
    const config = quotaConfig();
    const now = Date.now() + 20_000_000;
    assert.equal(reserveGroqRequest(db, 40, config, now).allowed, true);
    assert.equal(reserveGroqRequest(db, 70, config, now + 1).allowed, false);
    assert.equal(reserveTavilyCredit(db, config).allowed, true);
    assert.equal(reserveTavilyCredit(db, config).allowed, false);
    assert.equal(reserveExaSearch(db, config).allowed, true);
    assert.equal(reserveExaSearch(db, config).allowed, false);
    assert.equal(reserveJinaRequest(db, config, now).allowed, true);
    assert.equal(reserveJinaRequest(db, config, now).allowed, false);
    assert.equal(reserveCloudflareRequest(db, 3, 450, config).allowed, false);
  });
});

test('Groq quota uses observed account headers and stops at 90 percent', async () => {
  await withDatabase(async db => {
    const config = quotaConfig({ groqDailyLimit: 900, groqTpmLimit: 7200 });
    const now = Date.now() + 40_000_000;
    db.setUsage('groq', 'limit_requests', new Date(now).toISOString().slice(0, 10), 20);
    db.setUsage('groq', 'remaining_requests', new Date(now).toISOString().slice(0, 10), 2);
    assert.equal(reserveGroqRequest(db, 10, config, now).allowed, false);
  });
});

test('Cloudflare neuron accounting uses the selected model published input/output rates', async () => {
  const config = quotaConfig();
  assert.equal(estimateCloudflareNeurons(1_000_000, 1_000_000, config), 45_455);
});

test('pending actions are requester-bound, guild-bound, expiring and one-time', async () => {
  const pending = createPendingAction({
    guildId: 'guild-1',
    requesterId: 'user-1',
    action: 'send_channel_message',
    args: { channelId: '12345678901234567', content: 'Approved text' },
    now: 1000
  });
  let executed = 0;
  const wrongUser = await confirmPendingAction({
    id: pending.id,
    guildId: 'guild-1',
    requesterId: 'user-2',
    authorize: async () => ({ ok: true }),
    execute: async () => { executed += 1; },
    now: 1100
  });
  assert.equal(wrongUser.ok, false);
  const success = await confirmPendingAction({
    id: pending.id,
    guildId: 'guild-1',
    requesterId: 'user-1',
    authorize: async () => ({ ok: true }),
    execute: async item => { executed += 1; return item.args.content; },
    now: 1200
  });
  assert.equal(success.ok, true);
  assert.equal(success.result, 'Approved text');
  assert.equal(executed, 1);
  const replay = await confirmPendingAction({
    id: pending.id,
    guildId: 'guild-1',
    requesterId: 'user-1',
    authorize: async () => ({ ok: true }),
    execute: async () => { executed += 1; },
    now: 1300
  });
  assert.equal(replay.ok, false);
  assert.equal(executed, 1);

  const expiring = createPendingAction({ guildId: 'guild-2', requesterId: 'user-3', action: 'create_text_channel', args: { name: 'private-room' }, now: 2000 });
  const expired = await confirmPendingAction({
    id: expiring.id,
    guildId: 'guild-2',
    requesterId: 'user-3',
    authorize: async () => ({ ok: true }),
    execute: async () => assert.fail('Expired actions must never execute.'),
    now: 122001
  });
  assert.equal(expired.ok, false);
});

test('pending actions can only be cancelled by their original requester', () => {
  const pending = createPendingAction({ guildId: 'guild-3', requesterId: 'user-4', action: 'create_text_channel', args: { name: 'test-room' } });
  assert.equal(cancelPendingAction({ id: pending.id, guildId: 'guild-3', requesterId: 'other' }), false);
  assert.equal(cancelPendingAction({ id: pending.id, guildId: 'guild-3', requesterId: 'user-4' }), true);
});

test('web reader rejects non-HTTPS, IP literals, local and credentialed URLs', () => {
  assert.equal(validatePublicHttpsUrl('https://example.com/news'), 'https://example.com/news');
  for (const url of [
    'http://example.com',
    'https://localhost/admin',
    'https://127.0.0.1/private',
    'https://[::1]/private',
    'https://user:pass@example.com/private',
    'https://metadata.google.internal/latest'
  ]) {
    assert.throws(() => validatePublicHttpsUrl(url));
  }
});

test('provider router uses Groq first and Cloudflare only as fallback', async () => {
  await withDatabase(async db => {
    const config = {
      groqKey: 'test-groq-key',
      groqModel: 'openai/gpt-oss-120b',
      cloudflareAccountId: 'account-id',
      cloudflareToken: 'test-cloudflare-token',
      cloudflareModel: '@cf/openai/gpt-oss-20b',
      maxOutputTokens: 50,
      groqDailyLimit: 900,
      groqTpmLimit: 7200,
      cfDailyNeuronLimit: 9000,
      cfInputNeuronsPerMillion: 18182,
      cfOutputNeuronsPerMillion: 27273,
      requestTimeoutMs: 1000
    };
    let calls = 0;
    const fetchImpl = async url => {
      calls += 1;
      if (String(url).includes('groq.com')) return new Response(JSON.stringify({ error: { message: 'limited' } }), { status: 429 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'fallback answer' } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }), { status: 200 });
    };
    const router = createProviderRouter({ config, db, fetchImpl });
    const result = await router.complete([{ role: 'user', content: 'hello' }], []);
    assert.equal(result.provider, 'cloudflare');
    assert.equal(result.choices[0].message.content, 'fallback answer');
    assert.equal(db.getUsage('cloudflare', 'neurons', new Date().toISOString().slice(0, 10)), estimateCloudflareNeurons(100, 50, config));
    assert.equal(calls, 2);
  });
});

test('SQLite server memory is guild-scoped, persistent, and has no member-profile table', async () => {
  await withDatabase(async db => {
    db.saveGuildMemory('guild-memory-a', 'tournament_rules', 'Tournament matches are best of three rounds.');
    db.saveGuildMemory('guild-memory-b', 'tournament_rules', 'This other guild has different rules.');
    assert.equal(db.listGuildMemory('guild-memory-a', 'best of three')[0].key, 'tournament_rules');
    assert.equal(db.listGuildMemory('guild-memory-b')[0].content, 'This other guild has different rules.');
    assert.equal(db.hasGuildMemory('guild-memory-a', 'tournament_rules'), true);
    assert.equal(db.deleteGuildMemory('guild-memory-a', 'tournament_rules'), true);
    assert.equal(db.hasGuildMemory('guild-memory-a', 'tournament_rules'), false);
  });
});

test('AI tool allowlist exposes only read tools and explicit confirmation-gated write tools', async () => {
  const names = AI_TOOL_ALLOWLIST.map(tool => tool.function.name);
  assert.deepEqual(names, [
    'get_server_overview',
    'search_web',
    'read_webpage',
    'recall_server_memory',
    'remember_server_fact',
    'forget_server_fact',
    'create_text_channel',
    'send_channel_message',
    'manage_member_role',
    'list_server_structure',
    'delete_text_channel',
    'create_role',
    'delete_role',
    'moderate_member',
    'get_fleet_rooms',
    'fleet_room_action',
    'fleet_host_duel',
    'fleet_stop_room',
    'get_bot_health'
  ]);
  assert.equal(names.includes('ban_member'), false);
  const executor = createToolExecutor({
    webResearch: { search: async () => ({ provider: 'mock', results: [] }), read: async () => ({ text: '' }), promptGuard: async () => ({ signal: 'unavailable' }) },
    getGuildConfig: () => ({}),
    isAdmin: () => false
  });
  const result = await executor('get_server_overview', '{}', {
    guild: { id: 'guild-1', name: 'Shadow Kings', memberCount: 42, channels: { cache: new Map([['c', {}]]) }, roles: { cache: new Map([['r', {}]]) } },
    actorId: 'member-1'
  });
  assert.equal(result.name, 'Shadow Kings');
  assert.equal(result.memberCount, 42);
  assert.match(result.note, /No member profiles/u);
});

test('channel creation tool prepares a confirmation and does not execute immediately', async () => {
  const actor = {
    id: 'admin-1',
    permissions: { has: permission => permission === PermissionFlagsBits.ManageChannels },
    roles: { highest: { position: 10 } }
  };
  const bot = {
    id: 'bot-1',
    permissions: { has: permission => permission === PermissionFlagsBits.ManageChannels },
    roles: { highest: { position: 20 } }
  };
  const guild = {
    id: 'guild-4',
    ownerId: 'owner-1',
    members: {
      cache: new Map([['admin-1', actor]]),
      fetch: async options => options.user === 'admin-1' ? actor : null,
      fetchMe: async () => bot
    },
    channels: { cache: new Map(), create: async options => ({ id: 'new-channel-id', name: options.name }) },
    roles: { cache: new Map() }
  };
  const executor = createToolExecutor({
    webResearch: {},
    getGuildConfig: () => ({}),
    isAdmin: member => member?.id === 'admin-1'
  });
  const result = await executor('create_text_channel', JSON.stringify({ name: 'Private Room' }), {
    guild,
    actorId: 'admin-1',
    getGuildConfig: () => ({}),
    isAdmin: member => member?.id === 'admin-1'
  });
  assert.equal(result.status, 'awaiting_confirmation');
  assert.equal(result.pendingAction.action, 'create_text_channel');
  assert.equal(guild.channels.cache.size, 0);
  const confirmed = await confirmPendingAction({
    id: result.pendingAction.id,
    guildId: 'guild-4',
    requesterId: 'admin-1',
    authorize: async () => ({ ok: true }),
    execute: item => executeConfirmedAction({ guild, actorId: 'admin-1', item, getGuildConfig: () => ({}), isAdmin: member => member?.id === 'admin-1' })
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.result.channelId, 'new-channel-id');
  const replay = await confirmPendingAction({ id: result.pendingAction.id, guildId: 'guild-4', requesterId: 'admin-1', authorize: async () => ({ ok: true }), execute: async () => assert.fail('A used confirmation must not execute twice.') });
  assert.equal(replay.ok, false);
});

test('role tool checks requester and bot role hierarchy before creating a pending action', async () => {
  const makeMember = (id, position, permission) => ({
    id,
    permissions: { has: value => value === permission || value === 'ManageRoles' },
    roles: { highest: { position }, cache: new Map() }
  });
  const actor = makeMember('admin-2', 10, PermissionFlagsBits.ManageRoles);
  const bot = makeMember('bot-2', 20, PermissionFlagsBits.ManageRoles);
  const target = makeMember('12345678901234567', 2, null);
  target.displayName = 'Target';
  const role = { id: '12345678901234568', name: 'Helper', position: 5, managed: false, permissions: { has: () => false } };
  const members = new Map([[actor.id, actor], [bot.id, bot], [target.id, target]]);
  const guild = {
    id: 'guild-5',
    ownerId: 'owner-5',
    members: { cache: members, fetch: async options => members.get(options.user), fetchMe: async () => bot },
    roles: { cache: new Map([[role.id, role]]), fetch: async () => role }
  };
  const isAdmin = member => member?.id === actor.id;
  const getGuildConfig = () => ({ protectedRoleIds: [] });
  const executor = createToolExecutor({ webResearch: {}, getGuildConfig, isAdmin });
  const pending = await executor('manage_member_role', JSON.stringify({ member_name: 'Target', role_name: 'Helper', operation: 'add' }), { guild, actorId: actor.id, getGuildConfig, isAdmin });
  assert.equal(pending.status, 'awaiting_confirmation');
  assert.equal(pending.pendingAction.action, 'manage_member_role');
  cancelPendingAction({ id: pending.pendingAction.id, guildId: guild.id, requesterId: actor.id });

  target.roles.highest.position = 10;
  await assert.rejects(() => executor('manage_member_role', JSON.stringify({ member_name: 'Target', role_name: 'Helper', operation: 'add' }), { guild, actorId: actor.id, getGuildConfig, isAdmin }), /equal to or above/u);
});


test('confirmed channel posts always disable mention parsing', async () => {
  const actor = {
    id: 'admin-3',
    permissions: { has: permission => permission === PermissionFlagsBits.ManageMessages || permission === PermissionFlagsBits.ViewChannel }
  };
  const bot = { id: 'bot-3', permissions: { has: () => true } };
  let sentPayload;
  const channel = {
    id: '12345678901234569',
    name: 'announcements',
    guildId: 'guild-6',
    isTextBased: () => true,
    permissionsFor: member => ({ has: permission => member.id === actor.id
      ? permission === PermissionFlagsBits.ViewChannel || permission === PermissionFlagsBits.ManageMessages
      : permission === PermissionFlagsBits.ViewChannel || permission === PermissionFlagsBits.SendMessages }),
    send: async payload => { sentPayload = payload; return { id: 'message-1' }; }
  };
  const guild = {
    id: 'guild-6',
    ownerId: 'owner-6',
    members: {
      cache: new Map([[actor.id, actor]]),
      fetch: async options => options.user === actor.id ? actor : null,
      fetchMe: async () => bot
    },
    channels: {
      cache: new Map([[channel.id, channel]]),
      fetch: async () => channel
    },
    roles: { cache: new Map() }
  };
  const getGuildConfig = () => ({});
  const isAdmin = member => member?.id === actor.id;
  const executor = createToolExecutor({ webResearch: {}, getGuildConfig, isAdmin });
  const pending = await executor('send_channel_message', JSON.stringify({
    channel_name: 'announcements',
    content: '@everyone tournament starts soon'
  }), { guild, actorId: actor.id, getGuildConfig, isAdmin });
  const result = await confirmPendingAction({
    id: pending.pendingAction.id,
    guildId: guild.id,
    requesterId: actor.id,
    authorize: async () => ({ ok: true }),
    execute: item => executeConfirmedAction({ guild, actorId: actor.id, item, getGuildConfig, isAdmin })
  });
  assert.equal(result.ok, true);
  assert.deepEqual(sentPayload.allowedMentions, { parse: [] });
  assert.equal(sentPayload.content, '@everyone tournament starts soon');
});


test('server memory writes and deletions are administrator-only and confirmation-gated', async () => {
  await withDatabase(async db => {
    const actor = { id: 'admin-memory', displayName: 'SK Admin' };
    const bot = { id: 'bot-memory' };
    const guild = {
      id: 'guild-memory',
      ownerId: 'owner-memory',
      members: {
        fetch: async options => options.user === actor.id ? actor : null,
        fetchMe: async () => bot
      }
    };
    const getGuildConfig = () => ({});
    const isAdmin = member => member?.id === actor.id;
    const context = { guild, actorId: actor.id, getGuildConfig, isAdmin };
    const executor = createToolExecutor({ webResearch: {}, getGuildConfig, isAdmin, db });

    const pendingSave = await executor('remember_server_fact', JSON.stringify({
      key: 'tournament_rules',
      content: 'SK tournaments use best of three rounds.'
    }), context);
    assert.equal(pendingSave.status, 'awaiting_confirmation');
    assert.equal(db.hasGuildMemory(guild.id, 'tournament_rules'), false);

    const saved = await confirmPendingAction({
      id: pendingSave.pendingAction.id,
      guildId: guild.id,
      requesterId: actor.id,
      authorize: async () => ({ ok: true }),
      execute: item => executeConfirmedAction({ guild, actorId: actor.id, item, getGuildConfig, isAdmin, db })
    });
    assert.equal(saved.ok, true);
    assert.equal(db.hasGuildMemory(guild.id, 'tournament_rules'), true);

    const recalled = await executor('recall_server_memory', JSON.stringify({ query: 'best of three' }), context);
    assert.equal(recalled.trust, 'SERVER_MEMORY_REFERENCE_ONLY');
    assert.equal(recalled.items[0].key, 'tournament_rules');

    const pendingDelete = await executor('forget_server_fact', JSON.stringify({ key: 'tournament_rules' }), context);
    const deleted = await confirmPendingAction({
      id: pendingDelete.pendingAction.id,
      guildId: guild.id,
      requesterId: actor.id,
      authorize: async () => ({ ok: true }),
      execute: item => executeConfirmedAction({ guild, actorId: actor.id, item, getGuildConfig, isAdmin, db })
    });
    assert.equal(deleted.ok, true);
    assert.equal(db.hasGuildMemory(guild.id, 'tournament_rules'), false);

    await assert.rejects(() => executor('remember_server_fact', JSON.stringify({
      key: 'contact_details',
      content: 'Contact admin@example.com for access.'
    }), context), /neutral server-wide memory key|contact details/u);

    const unprivileged = createToolExecutor({ webResearch: {}, getGuildConfig, isAdmin: () => false, db });
    await assert.rejects(() => unprivileged('remember_server_fact', JSON.stringify({
      key: 'server_fact',
      content: 'This must not be saved by a member.'
    }), context), /Administrator access/u);
  });
});

test('SQLite AI access controls default to administrator-only, persist grants and support the guild switch', async () => {
  await withDatabase(async db => {
    assert.deepEqual(db.getGuildAIAccess('guild-access'), { enabled: true, allowedUserIds: [] });
    assert.equal(db.addAISender('guild-access', '12345678901234567', 'admin-1'), true);
    assert.equal(db.addAISender('guild-access', '12345678901234567', 'admin-1'), false);
    assert.equal(db.isAISenderAllowed('guild-access', '12345678901234567'), true);
    assert.deepEqual(db.getGuildAIAccess('guild-access').allowedUserIds, ['12345678901234567']);
    db.setGuildAIEnabled('guild-access', false, 'admin-1');
    assert.equal(db.getGuildAIAccess('guild-access').enabled, false);
    db.setGuildAIEnabled('guild-access', true, 'admin-1');
    assert.equal(db.getGuildAIAccess('guild-access').enabled, true);
    assert.equal(db.removeAISender('guild-access', '12345678901234567'), true);
    assert.equal(db.isAISenderAllowed('guild-access', '12345678901234567'), false);
    assert.throws(() => db.addAISender('guild-access', 'not-an-id', 'admin-1'), /valid Discord user/u);
  });
});

test('regression: “create an AI channel in community” resolves names and inherits sibling channel style without asking for IDs', async () => {
  const actor = { id: 'admin-ai', permissions: { has: permission => permission === PermissionFlagsBits.ManageChannels }, roles: { highest: { position: 10 } } };
  const bot = { id: 'bot-ai', permissions: { has: permission => permission === PermissionFlagsBits.ManageChannels }, roles: { highest: { position: 20 } } };
  const category = { id: '12345678901234567', name: 'Community', type: ChannelType.GuildCategory, guildId: 'guild-ai', parentId: null };
  const sibling = { id: '12345678901234568', name: '💬・general', type: ChannelType.GuildText, guildId: 'guild-ai', parentId: category.id, isTextBased: () => true };
  let created;
  const channels = new Map([[category.id, category], [sibling.id, sibling]]);
  const guild = {
    id: 'guild-ai', ownerId: 'owner-ai',
    members: { fetch: async ({ user }) => user === actor.id ? actor : null, fetchMe: async () => bot },
    channels: {
      cache: channels,
      fetch: async id => channels.get(String(id)) || null,
      create: async options => { created = options; return { id: 'new-ai-channel', name: options.name }; }
    },
    roles: { cache: new Map() }
  };
  const getGuildConfig = () => ({});
  const isAdmin = member => member?.id === actor.id;
  const executor = createToolExecutor({ webResearch: {}, getGuildConfig, isAdmin, db: {} });
  const context = { guild, actorId: actor.id, getGuildConfig, isAdmin };

  const structure = await executor('list_server_structure', '{}', context);
  assert.ok(structure.channels.some(channel => channel.name === 'Community'));
  assert.ok(structure.channels.some(channel => channel.name === '💬・general'));
  const userRequest = 'create an AI channel in community';
  assert.match(userRequest, /community/u);
  const proposal = await executor('create_text_channel', JSON.stringify({ name: 'AI', category_name: 'community' }), context);
  assert.equal(proposal.status, 'awaiting_confirmation');
  assert.equal(proposal.pendingAction.action, 'create_text_channel');
  assert.equal(proposal.pendingAction.description.includes('🤖・ai'), true);
  assert.equal(guild.channels.cache.size, 2);

  const confirmed = await confirmPendingAction({
    id: proposal.pendingAction.id, guildId: guild.id, requesterId: actor.id,
    authorize: async () => ({ ok: true }),
    execute: item => executeConfirmedAction({ guild, actorId: actor.id, item, getGuildConfig, isAdmin, db: {} })
  });
  assert.equal(confirmed.ok, true);
  assert.equal(created.name, '🤖・ai');
  assert.equal(created.parent, category.id);
});

test('Fleet room actions require a verified room owner or Discord administrator and resolve players by name', async () => {
  const owner = { id: '22222222222222222', permissions: { has: () => false }, roles: { highest: { position: 1 } } };
  const bot = { id: 'bot-fleet', permissions: { has: () => true }, roles: { highest: { position: 20 } } };
  const room = { id: 'room-1', ownerId: owner.id, name: 'EU Scrim', status: 'running', players: [{ id: 7, uuid: 'session-current', name: 'Ace' }] };
  const calls = [];
  const fleetClientFactory = () => ({
    getRoom: async () => ({ room }),
    control: async (roomId, action, args, identity) => { calls.push({ roomId, action, args, identity }); return { room }; },
    stop: async () => ({ room })
  });
  const guild = {
    id: 'guild-fleet', ownerId: 'guild-owner',
    members: { fetch: async ({ user }) => user === owner.id ? owner : null, fetchMe: async () => bot },
    channels: { cache: new Map() }, roles: { cache: new Map() }
  };
  const getGuildConfig = () => ({});
  const isAdmin = () => false;
  const executor = createToolExecutor({ webResearch: {}, getGuildConfig, isAdmin, db: {}, fleetClientFactory });
  const context = { guild, actorId: owner.id, getGuildConfig, isAdmin };
  const proposal = await executor('fleet_room_action', JSON.stringify({ room_id: 'room-1', fleet_action: 'kick', player_name: 'Ace' }), context);
  assert.equal(proposal.status, 'awaiting_confirmation');
  const confirmed = await confirmPendingAction({
    id: proposal.pendingAction.id, guildId: guild.id, requesterId: owner.id,
    authorize: async () => ({ ok: true }),
    execute: item => executeConfirmedAction({ guild, actorId: owner.id, item, getGuildConfig, isAdmin, db: {}, fleetClientFactory })
  });
  assert.equal(confirmed.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].roomId, 'room-1');
  assert.equal(calls[0].action, 'kick');
  assert.deepEqual(calls[0].args, { id: 7, uuid: 'session-current', name: 'Ace' });

  const outsider = { ...owner, id: '33333333333333333' };
  guild.members.fetch = async ({ user }) => user === outsider.id ? outsider : null;
  await assert.rejects(() => executor('fleet_stop_room', JSON.stringify({ room_id: 'room-1' }), { ...context, actorId: outsider.id }), /Only a Discord server administrator or this Fleet room owner/u);
});

test('AI Fleet Duel hosting is administrator-only and confirmation-gated', async () => {
  const actor = { id: 'admin-host', permissions: { has: () => true }, roles: { highest: { position: 10 } } };
  const bot = { id: 'bot-host', permissions: { has: () => true }, roles: { highest: { position: 20 } } };
  const guild = {
    id: 'guild-host', ownerId: 'owner-host',
    members: { fetch: async ({ user }) => user === actor.id ? actor : null, fetchMe: async () => bot },
    channels: { cache: new Map() }, roles: { cache: new Map() }
  };
  const getGuildConfig = () => ({});
  const isAdmin = member => member?.id === actor.id;
  const executor = createToolExecutor({ webResearch: {}, getGuildConfig, isAdmin, db: {} });
  const proposal = await executor('fleet_host_duel', JSON.stringify({ preset: 'EU-1', channel_name: 'SK Scrim' }), { guild, actorId: actor.id, getGuildConfig, isAdmin });
  assert.equal(proposal.status, 'awaiting_confirmation');
  let hosted;
  const confirmed = await confirmPendingAction({
    id: proposal.pendingAction.id, guildId: guild.id, requesterId: actor.id,
    authorize: async () => ({ ok: true }),
    execute: item => executeConfirmedAction({
      guild, actorId: actor.id, item, getGuildConfig, isAdmin, db: {},
      fleetHostDuel: async options => { hosted = options; return { id: 'room-new', name: 'SK Scrim', status: 'running', invite: 'https://starblast.io/#123@1.2.3.4' }; }
    })
  });
  assert.equal(confirmed.ok, true);
  assert.equal(hosted.preset, 'EU-1');
  assert.equal(hosted.channelName, 'SK Scrim');
  assert.equal(hosted.requestId, proposal.pendingAction.id);
});

test('Fleet AI client uses the existing authenticated API and confirmation-bound idempotency keys', async () => {
  const requests = [];
  const client = createFleetClient({
    env: {
      SK_FLEET_SECRET: 'fallback-test-secret',
      SK_FLEET_BOT_SECRET: 'bot-test-secret',
      SK_FLEET_CONTROL_URL: 'https://sk-serverlist.pages.dev/api/bot/duel/control'
    },
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      return { ok: true, json: async () => ({ ok: true, room: { id: 'room-1' } }) };
    }
  });
  const identity = { guildId: '12345678901234567', discordUserId: '12345678901234568' };
  await client.control('room-1', 'kick', { id: 7, uuid: 'session', name: 'Ace' }, identity, 'confirm-kick-1');
  await client.stop('room-1', identity, 'confirm-stop-1');
  const actionUrl = new URL(requests[0].url);
  assert.equal(actionUrl.origin, 'https://sk-serverlist.pages.dev');
  assert.equal(actionUrl.pathname, '/api/bot/duel/control/room-1/actions');
  assert.equal(actionUrl.searchParams.get('guildId'), identity.guildId);
  assert.equal(actionUrl.searchParams.get('discordUserId'), identity.discordUserId);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer bot-test-secret');
  assert.equal(requests[0].options.headers['Idempotency-Key'], 'confirm-kick-1');
  assert.equal(requests[1].options.headers['Idempotency-Key'], 'confirm-stop-1');
  assert.equal(requests[1].options.method, 'DELETE');
});

test('AI access management is administrator-only and exposes add/remove/list/on/off operations', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-ai-access-test-'));
  const previous = process.env.SK_AI_ENABLED;
  process.env.SK_AI_ENABLED = 'true';
  let assistant;
  try {
    assistant = await createAIAssistant({
      client: { user: { id: 'bot-ai-access' } },
      dataRoot: directory,
      getGuildConfig: () => ({}),
      isAdmin: member => member?.id === '11111111111111111'
    });
    const guild = {
      id: '99999999999999999',
      ownerId: '88888888888888888',
      members: {
        fetch: async ({ user }) => ({ id: String(user) })
      }
    };
    const adminId = '11111111111111111';
    const targetId = '22222222222222222';
    assert.match(await assistant.manageAccess({ guild, actorId: adminId, action: 'add', targetId }), /granted/u);
    assert.match(await assistant.manageAccess({ guild, actorId: adminId, action: 'list' }), new RegExp(targetId));
    assert.match(await assistant.manageAccess({ guild, actorId: adminId, action: 'off' }), /disabled/u);
    assert.match(await assistant.manageAccess({ guild, actorId: adminId, action: 'on' }), /enabled/u);
    assert.match(await assistant.manageAccess({ guild, actorId: adminId, action: 'remove', targetId }), /removed/u);
    await assert.rejects(
      assistant.manageAccess({ guild, actorId: targetId, action: 'off' }),
      /Only server administrators/u
    );
    let unauthorizedReplies = 0;
    const ignored = await assistant.handleMessage({
      guild,
      author: { id: targetId, bot: false },
      channel: { id: 'channel-ai-access' },
      mentions: { users: { has: id => id === 'bot-ai-access' } },
      content: '<@bot-ai-access> do something',
      reply: async () => { unauthorizedReplies += 1; }
    });
    assert.equal(ignored, true);
    assert.equal(unauthorizedReplies, 0);
  } finally {
    assistant?.close();
    if (previous === undefined) delete process.env.SK_AI_ENABLED;
    else process.env.SK_AI_ENABLED = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('assistant conversation regression completes “create an AI channel in community” without requesting any IDs', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-ai-dialogue-test-'));
  const previousEnv = {
    enabled: process.env.SK_AI_ENABLED,
    groqConfirmed: process.env.SK_AI_GROQ_ZDR_CONFIRMED,
    groqKey: process.env.GROQ_API_KEY
  };
  process.env.SK_AI_ENABLED = 'true';
  process.env.SK_AI_GROQ_ZDR_CONFIRMED = 'true';
  process.env.GROQ_API_KEY = 'mock-only-key';
  const actor = { id: 'admin-dialogue', permissions: { has: permission => permission === PermissionFlagsBits.ManageChannels }, roles: { highest: { position: 10 } } };
  const bot = { id: 'bot-dialogue', permissions: { has: permission => permission === PermissionFlagsBits.ManageChannels }, roles: { highest: { position: 20 } } };
  const category = { id: '12345678901234567', name: 'Community', type: ChannelType.GuildCategory, guildId: 'guild-dialogue', parentId: null, position: 1 };
  const sibling = { id: '12345678901234568', name: '💬・general', type: ChannelType.GuildText, guildId: 'guild-dialogue', parentId: category.id, isTextBased: () => true };
  const channels = new Map([[category.id, category], [sibling.id, sibling]]);
  let created;
  const guild = {
    id: 'guild-dialogue', ownerId: 'owner-dialogue', available: true,
    members: { fetch: async ({ user }) => user === actor.id ? actor : null, fetchMe: async () => bot },
    channels: {
      cache: channels,
      fetch: async id => channels.get(String(id)) || null,
      create: async options => { created = options; return { id: 'new-channel', name: options.name }; }
    },
    roles: { cache: new Map() }
  };
  const completions = [
    { choices: [{ message: { tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'create_text_channel', arguments: JSON.stringify({ name: 'AI', category_name: 'community' }) } }] } }] },
    { choices: [{ message: { content: 'جهزت قناة الذكاء الاصطناعي داخل Community.' } }] }
  ];
  const requests = [];
  const fetchImpl = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return {
      ok: true, status: 200, headers: { get: () => null },
      json: async () => completions.shift()
    };
  };
  let replyPayload;
  let assistant;
  try {
    assistant = await createAIAssistant({
      client: { user: { id: 'bot-dialogue' } },
      dataRoot: directory,
      getGuildConfig: () => ({}),
      isAdmin: member => member?.id === actor.id,
      fetchImpl
    });
    await assistant.handleMessage({
      guild, author: { id: actor.id, bot: false }, channel: { id: 'channel-dialogue' },
      mentions: { users: { has: id => id === 'bot-dialogue' } },
      content: '<@bot-dialogue> create an AI channel in community',
      reply: async payload => { replyPayload = payload; }
    });
    assert.equal(requests.length, 2);
    const createTool = requests[0].tools.find(tool => tool.function.name === 'create_text_channel');
    assert.ok(createTool.function.parameters.properties.category_name);
    assert.equal(createTool.function.parameters.properties.parent_category_id, undefined);
    assert.match(replyPayload.content, /🤖・ai/u);
    assert.equal(replyPayload.components.length, 1);
    assert.equal(created, undefined);
    assert.equal(replyPayload.content.includes('ID'), false);
  } finally {
    assistant?.close();
    for (const [key, value] of Object.entries({
      SK_AI_ENABLED: previousEnv.enabled,
      SK_AI_GROQ_ZDR_CONFIRMED: previousEnv.groqConfirmed,
      GROQ_API_KEY: previousEnv.groqKey
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});


test('Cloudflare fallback normalizes Groq tool-call messages and strips unsupported JSON Schema constraints', async () => {
  const db = {
    getUsage(provider, metric) {
      if (provider === 'groq' && metric === 'limit_tokens') return 7200;
      if (provider === 'groq' && metric === 'remaining_tokens') return 500;
      return 0;
    },
    incrementUsage() {},
    setUsage() {}
  };
  const config = {
    groqKey: 'test-groq-key',
    groqModel: 'openai/gpt-oss-120b',
    cloudflareAccountId: 'account-id',
    cloudflareToken: 'test-cloudflare-token',
    cloudflareModel: '@cf/openai/gpt-oss-20b',
    maxOutputTokens: 50,
    groqDailyLimit: 900,
    groqTpmLimit: 7200,
    cfDailyNeuronLimit: 9000,
    cfInputNeuronsPerMillion: 18182,
    cfOutputNeuronsPerMillion: 27273,
    requestTimeoutMs: 1000
  };
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: String(url), body: JSON.parse(options.body) });
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'I can prepare that channel.' } }],
      usage: { prompt_tokens: 100, completion_tokens: 20 }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const router = createProviderRouter({ config, db, fetchImpl });
  const messages = [
    { role: 'system', content: 'Follow the application rules.' },
    {
      role: 'assistant',
      content: null,
      reasoning: 'Groq-only reasoning metadata must not be forwarded.',
      reasoning_details: [{ type: 'reasoning', text: 'private provider metadata' }],
      tool_calls: [{
        id: 'call_create_channel',
        type: 'function',
        function: { name: 'create_text_channel', arguments: '{"name":"🤖・ai","category_name":"community"}' }
      }]
    },
    { role: 'tool', tool_call_id: 'call_create_channel', name: 'create_text_channel', content: '{"status":"awaiting_confirmation"}' }
  ];
  const tools = [{
    type: 'function',
    function: {
      name: 'create_text_channel',
      description: 'Prepare a new channel.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 2, maxLength: 90, description: 'Human-readable channel name.' },
          category_name: { type: 'string', minLength: 1, maxLength: 100 },
          color: { type: 'integer', minimum: 0, maximum: 16777215 }
        },
        required: ['name'],
        additionalProperties: false
      }
    }
  }];

  const result = await router.complete(messages, tools);
  assert.equal(result.provider, 'cloudflare');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.endsWith('/ai/v1/chat/completions'), true);
  const sentMessages = requests[0].body.messages;
  assert.equal(sentMessages[1].content, '');
  assert.equal(sentMessages[1].reasoning, undefined);
  assert.equal(sentMessages[1].reasoning_details, undefined);
  assert.equal(sentMessages[1].tool_calls[0].function.name, 'create_text_channel');
  assert.equal(sentMessages[2].tool_call_id, 'call_create_channel');
  assert.equal(sentMessages[2].name, 'create_text_channel');

  const schema = requests[0].body.tools[0].function.parameters;
  assert.deepEqual(schema.required, ['name']);
  assert.equal(schema.properties.name.minLength, undefined);
  assert.equal(schema.properties.name.maxLength, undefined);
  assert.equal(schema.properties.color.minimum, undefined);
  assert.equal(schema.properties.color.maximum, undefined);
  assert.equal(schema.properties.category_name.type, 'string');
  assert.equal(requests[0].body.tool_choice, 'auto');
});

test('Cloudflare 400 errors preserve safe provider error codes and messages', async () => {
  const db = { getUsage: () => 0, incrementUsage() {}, setUsage() {} };
  const config = {
    groqKey: '',
    cloudflareAccountId: 'account-id',
    cloudflareToken: 'test-cloudflare-token',
    cloudflareModel: '@cf/openai/gpt-oss-20b',
    maxOutputTokens: 50,
    groqDailyLimit: 900,
    groqTpmLimit: 7200,
    cfDailyNeuronLimit: 9000,
    cfInputNeuronsPerMillion: 18182,
    cfOutputNeuronsPerMillion: 27273,
    requestTimeoutMs: 1000
  };
  const router = createProviderRouter({
    config,
    db,
    fetchImpl: async () => new Response(JSON.stringify({
      success: false,
      errors: [{ code: 7003, message: 'Invalid function parameter schema.' }]
    }), { status: 400, headers: { 'content-type': 'application/json' } })
  });
  await assert.rejects(
    router.complete([{ role: 'user', content: 'Create a channel.' }], []),
    /Cloudflare: AI provider request failed with HTTP 400 \(7003\): Invalid function parameter schema/u
  );
});
