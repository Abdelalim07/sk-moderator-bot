import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PURGE_COUNT, matchesPurgeFilter, parsePurgeArguments, purgeMessages } from '../discord-bot/purge.mjs';

const id = value => String(100000000000000000n + BigInt(value));
function makeMessage(number, { content = '', authorId = 'u1', bot = false, createdTimestamp = Date.now() - 60_000, embeds = [], attachments = [], mentions = {} } = {}, store) {
  const message = {
    id: id(number),
    content,
    author: { id: authorId, bot },
    createdTimestamp,
    embeds,
    attachments: new Map(attachments.map((item, index) => [String(index), item])),
    mentions: {
      users: { size: mentions.users || 0 },
      roles: { size: mentions.roles || 0 },
      channels: { size: mentions.channels || 0 },
      everyone: false,
    },
    delete: async () => { store.delete(message.id); return message; },
  };
  return message;
}
function fakeChannel(messages) {
  const store = new Map(messages.map(message => [message.id, message]));
  for (const message of store.values()) {
    message.delete = async () => { store.delete(message.id); return message; };
  }
  const channel = {
    messages: {
      fetch: async ({ limit = 100, before } = {}) => {
        const values = [...store.values()]
          .filter(message => !before || BigInt(message.id) < BigInt(before))
          .sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1)
          .slice(0, limit);
        return new Map(values.map(message => [message.id, message]));
      },
    },
    bulkDelete: async values => {
      const deleted = new Map();
      for (const message of values) {
        if (store.delete(message.id)) deleted.set(message.id, message);
      }
      return deleted;
    },
    store,
  };
  return channel;
}

test('purge argument parser supports all requested filters and caps count at 1000', () => {
  assert.equal(MAX_PURGE_COUNT, 1000);
  assert.deepEqual(parsePurgeArguments(['any', '1000']), { type: 'any', value: null, count: 1000 });
  assert.deepEqual(parsePurgeArguments(['user', '<@123456789012345678>', '25']), { type: 'user', value: '123456789012345678', count: 25 });
  assert.deepEqual(parsePurgeArguments(['match', 'spam', '40']), { type: 'match', value: 'spam', count: 40 });
  assert.deepEqual(parsePurgeArguments(['match', 'hello', 'multiple', 'words', '40']), { type: 'match', value: 'hello multiple words', count: 40 });
  assert.deepEqual(parsePurgeArguments(['startswith', 'hello', 'world']), { type: 'startswith', value: 'hello world', count: 1000 });
  assert.equal(parsePurgeArguments(['after', 'https://discord.com/channels/1/2/123456789012345678', '10']).value, '123456789012345678');
  assert.throws(() => parsePurgeArguments(['any', '1001']), /1,000/u);
  assert.throws(() => parsePurgeArguments(['user', 'bad']), /Mention/u);
});

test('purge filters match text, links, invites, images, mentions, embeds, bots and humans', () => {
  const user = makeMessage(1, { authorId: 'user1', content: 'hello spam world' });
  const link = makeMessage(2, { content: 'read https://example.com' });
  const invite = makeMessage(3, { content: 'join discord.gg/test' });
  const image = makeMessage(4, { attachments: [{ contentType: 'image/png', url: 'https://cdn.example/a.png' }] });
  const mention = makeMessage(5, { mentions: { users: 1 } });
  const embed = makeMessage(6, { embeds: [{ title: 'card' }] });
  const bot = makeMessage(7, { bot: true });
  assert.equal(matchesPurgeFilter(user, { type: 'match', value: 'SPAM' }), true);
  assert.equal(matchesPurgeFilter(user, { type: 'startswith', value: 'hello' }), true);
  assert.equal(matchesPurgeFilter(user, { type: 'endswith', value: 'world' }), true);
  assert.equal(matchesPurgeFilter(user, { type: 'not', value: 'spam' }), false);
  assert.equal(matchesPurgeFilter(link, { type: 'links' }), true);
  assert.equal(matchesPurgeFilter(invite, { type: 'invites' }), true);
  assert.equal(matchesPurgeFilter(image, { type: 'images' }), true);
  assert.equal(matchesPurgeFilter(mention, { type: 'mentions' }), true);
  assert.equal(matchesPurgeFilter(embed, { type: 'embeds' }), true);
  assert.equal(matchesPurgeFilter(bot, { type: 'bots' }), true);
  assert.equal(matchesPurgeFilter(user, { type: 'humans' }), true);
  assert.equal(matchesPurgeFilter(user, { type: 'text' }), true);
});

test('purge deletes one recent message individually because Discord bulk delete requires at least two', async () => {
  const now = Date.now();
  const channel = fakeChannel([makeMessage(1, { createdTimestamp: now - 1000 })]);
  const result = await purgeMessages(channel, { type: 'any', count: 1 }, { now: () => now });
  assert.equal(result.deleted, 1);
  assert.equal(result.failed, 0);
  assert.equal(channel.store.size, 0);
});

test('purge deletes recent messages in bulk and old messages individually', async () => {
  const now = Date.now();
  const messages = [
    makeMessage(1, { createdTimestamp: now - 1000 }),
    makeMessage(2, { createdTimestamp: now - 1000 }),
    makeMessage(3, { createdTimestamp: now - 15 * 86_400_000 }),
  ];
  const channel = fakeChannel(messages);
  const result = await purgeMessages(channel, { type: 'any', count: 3 }, { now: () => now });
  assert.equal(result.deleted, 3);
  assert.equal(result.olderThan14Days, 1);
  assert.equal(channel.store.size, 0);
});

test('purge after deletes only messages newer than the supplied message ID', async () => {
  const now = Date.now();
  const messages = [1,2,3,4].map(number => makeMessage(number, { createdTimestamp: now - 1000 }));
  const channel = fakeChannel(messages);
  const result = await purgeMessages(channel, { type: 'after', value: id(2), count: 100 }, { now: () => now });
  assert.equal(result.markerFound, true);
  assert.equal(result.deleted, 2);
  assert.equal(channel.store.has(id(1)), true);
  assert.equal(channel.store.has(id(2)), true);
  assert.equal(channel.store.has(id(3)), false);
  assert.equal(channel.store.has(id(4)), false);
});
