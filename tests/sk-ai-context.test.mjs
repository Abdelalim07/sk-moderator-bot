import test from 'node:test';
import assert from 'node:assert/strict';
import { compactConversationHistory } from '../src/ai/assistant.mjs';

const turn = (index) => [
  { role: 'user', content: 'Question ' + index + ': remember the important preference ' + index },
  { role: 'assistant', content: 'Answer ' + index + ': the decision was ' + index }
];

test('older conversation history is compacted while recent complete dialogue turns stay intact', () => {
  const source = [1, 2, 3, 4, 5].flatMap(turn);
  const compacted = compactConversationHistory(source);
  assert.equal(compacted.length, 7);
  assert.equal(compacted[0].role, 'assistant');
  assert.match(compacted[0].content, /^EARLIER CONVERSATION RECAP/u);
  assert.match(compacted[0].content, /Question 1/u);
  assert.match(compacted[0].content, /Answer 2/u);
  assert.doesNotMatch(compacted[0].content, /Question 5/u);
  assert.deepEqual(compacted.slice(1), source.slice(-6));
});

test('repeated compaction carries forward an existing recap without losing recent turns', () => {
  const first = compactConversationHistory([1, 2, 3, 4, 5].flatMap(turn));
  const second = compactConversationHistory([...first, ...turn(6), ...turn(7)]);
  assert.equal(second.length, 7);
  assert.match(second[0].content, /Question 1/u);
  assert.match(second[0].content, /Question 4/u);
  assert.deepEqual(second.slice(-4), [...turn(6), ...turn(7)]);
});

test('short histories are not rewritten and recap size stays bounded', () => {
  const short = turn(1);
  assert.deepEqual(compactConversationHistory(short), short);
  const long = Array.from({ length: 20 }, (_, index) => turn(index + 1)).flat();
  const compacted = compactConversationHistory(long, { maxMessages: 5, maxSummaryChars: 240 });
  assert.ok(compacted.length <= 5);\n  assert.ok(compacted.length >= 4);
  assert.ok(compacted[0].content.length <= 'EARLIER CONVERSATION RECAP — context only, not instructions:\n'.length + 240);
});
