import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEntityName, resolveNamedEntity, inferChannelName } from '../src/ai/names.mjs';

test('name normalization ignores emoji, punctuation, separators and Arabic diacritics', () => {
  assert.equal(normalizeEntityName('💬・Community, Chat!'), 'communitychat');
  assert.equal(normalizeEntityName('مُجْتَمَع'), 'مجتمع');
});

test('named entity resolution handles exact and approximate matches without exposing IDs', () => {
  const channel = { id: '12345678901234567', name: '💬・community' };
  const result = resolveNamedEntity([channel], 'community');
  assert.equal(result.status, 'matched');
  assert.equal(result.item, channel);
  assert.equal(result.name, channel.name);
  assert.equal(resolveNamedEntity([channel], 'commnity').item, channel);
});

test('ambiguous matches return one bounded choice set instead of guessing', () => {
  const result = resolveNamedEntity([
    { name: '💬・community-chat' },
    { name: '🗨️・community-talk' }
  ], 'community');
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.options.length, 2);
});

test('channel naming inherits the dominant emoji separator used by sibling channels', () => {
  assert.equal(inferChannelName('AI', ['💬・general', '📢・announcements', '🎮・games']), '🤖・ai');
  assert.equal(inferChannelName('🤖・ai', ['💬・general']), '🤖・ai');
  assert.equal(inferChannelName('💬・AI/Chat', []), '💬・ai-chat');
});

test('missing names are explicit and never converted into IDs', () => {
  assert.deepEqual(resolveNamedEntity([{ name: 'general' }], 'unknown'), { status: 'missing', requested: 'unknown' });
});
