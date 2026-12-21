import test from 'node:test';
import assert from 'node:assert/strict';
import { isTagRequest, SHADOW_KINGS_TAG } from '../discord-bot/tag-trigger.mjs';

test('recognizes standalone tag and !tag requests, case-insensitively', () => {
  for (const input of ['tag', 'TAG', '!tag', ' !TAG ', '\nTaG\t']) {
    assert.equal(isTagRequest(input), true, input);
  }
});

test('does not react to ordinary messages or different command forms', () => {
  for (const input of [
    '',
    null,
    '$tag',
    '!!tag',
    '/tag',
    'tag please',
    'the tag is Shadow Kings',
    '!tag please',
    'tag!',
  ]) {
    assert.equal(isTagRequest(input), false, String(input));
  }
});

test('exports the exact Shadow Kings tag for all response surfaces', () => {
  assert.equal(SHADOW_KINGS_TAG, 'Ѕᴋ↝');
});
