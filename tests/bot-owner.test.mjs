import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBotOwnerAuthority, resolveUniqueOperatorMember } from '../discord-bot/bot-owner.mjs';

const GUILD_ID = '1480312403877957713';
const OWNER_ID = '157000000000000001';
const OTHER_ID = '157000000000000002';
const member = (id, username) => ({ id, user: { id, username } });
const silentLogger = { info() {}, warn() {}, error() {} };

test('delegated owner bootstrap pins the exact username to one stable Discord Snowflake', async () => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'sk-bot-owner-'));
  try {
    const authority = createBotOwnerAuthority({
      dataRoot,
      env: { SK_BOT_OWNER_GUILD_IDS: GUILD_ID, SK_BOT_OWNER_USERNAMES: 'abdelalim_1' },
      logger: silentLogger
    });
    const members = new Map([
      [OWNER_ID, member(OWNER_ID, 'abdelalim_1')],
      [OTHER_ID, member(OTHER_ID, 'someone_else')]
    ]);
    const guild = {
      id: GUILD_ID,
      ownerId: '157000000000000099',
      members: { fetch: async () => members }
    };
    const client = { guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const result = await authority.initialize(client);
    assert.deepEqual(result, { bound: 1, skipped: 0, reason: null });
    assert.equal(authority.isBotOwner(member(OWNER_ID, 'abdelalim_1'), guild), true);
    assert.equal(authority.isBotOwner(member(OTHER_ID, 'someone_else'), guild), false);
    assert.equal(authority.isBotOwner(member(OWNER_ID, 'renamed_username'), { ...guild, id: '1480312403877957722' }), false);

    const stored = JSON.parse(await readFile(path.join(dataRoot, 'bot-owner-bindings.json'), 'utf8'));
    assert.equal(stored.bindings[GUILD_ID].userId, OWNER_ID);
    assert.equal(stored.bindings[GUILD_ID].username, 'abdelalim_1');

    const restarted = createBotOwnerAuthority({
      dataRoot,
      env: { SK_BOT_OWNER_GUILD_IDS: GUILD_ID, SK_BOT_OWNER_USERNAMES: 'different_username' },
      logger: silentLogger
    });
    await restarted.initialize(client);
    assert.equal(restarted.isBotOwner(member(OWNER_ID, 'renamed_username'), guild), true);
    assert.equal(restarted.isBotOwner(member(OTHER_ID, 'abdelalim_1'), guild), false);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('username bootstrap fails closed when the configured account is missing or ambiguous', async () => {
  assert.equal(resolveUniqueOperatorMember([member(OTHER_ID, 'other')], ['abdelalim_1']), null);
  assert.equal(resolveUniqueOperatorMember([
    member(OWNER_ID, 'abdelalim_1'),
    member(OTHER_ID, 'abdelalim_1')
  ], ['abdelalim_1']), null);
});

test('delegated owner access is guild-scoped; explicit Snowflake override and real owner remain recognized', async () => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'sk-bot-owner-'));
  try {
    const authority = createBotOwnerAuthority({
      dataRoot,
      env: { SK_BOT_OWNER_GUILD_IDS: GUILD_ID, SK_BOT_OWNER_USERNAMES: 'abdelalim_1', SK_BOT_OWNER_IDS: OTHER_ID },
      logger: silentLogger
    });
    const realGuildOwner = '157000000000000099';
    const guild = { id: GUILD_ID, ownerId: realGuildOwner, members: { fetch: async () => new Map([[OWNER_ID, member(OWNER_ID, 'abdelalim_1')]]) } };
    await authority.initialize({ guilds: { cache: new Map([[GUILD_ID, guild]]) } });
    assert.equal(authority.isBotOwner(OWNER_ID, guild), true);
    assert.equal(authority.isActualGuildOwner(OWNER_ID, guild), false);
    assert.equal(authority.isAuthorizedBotOperator(OWNER_ID, guild), true);
    assert.equal(authority.isBotOwner(OTHER_ID, { id: '1480312403877957722', ownerId: realGuildOwner }), true);
    assert.equal(authority.isActualGuildOwner(OTHER_ID, { id: '1480312403877957722', ownerId: realGuildOwner }), false);
    assert.equal(authority.isAuthorizedBotOperator(OTHER_ID, { id: '1480312403877957722', ownerId: realGuildOwner }), true);
    assert.equal(authority.isBotOwner(realGuildOwner, guild), true);
    assert.equal(authority.isActualGuildOwner(realGuildOwner, guild), true);
    assert.equal(authority.isAuthorizedBotOperator(realGuildOwner, guild), false);
    assert.equal(authority.isBotOwner('157000000000000003', guild), false);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('invalid persisted bindings fail closed and are not overwritten', async () => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'sk-bot-owner-'));
  try {
    const filePath = path.join(dataRoot, 'bot-owner-bindings.json');
    await writeFile(filePath, JSON.stringify({ version: 9, bindings: {} }), 'utf8');
    const authority = createBotOwnerAuthority({
      dataRoot,
      env: { SK_BOT_OWNER_GUILD_IDS: GUILD_ID, SK_BOT_OWNER_USERNAMES: 'abdelalim_1' },
      logger: silentLogger
    });
    const guild = { id: GUILD_ID, ownerId: '157000000000000099', members: { fetch: async () => new Map([[OWNER_ID, member(OWNER_ID, 'abdelalim_1')]]) } };
    const result = await authority.initialize({ guilds: { cache: new Map([[GUILD_ID, guild]]) } });
    assert.equal(result.reason, 'invalid-binding-file');
    assert.equal(authority.isBotOwner(OWNER_ID, guild), false);
    assert.equal(JSON.parse(await readFile(filePath, 'utf8')).version, 9);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
