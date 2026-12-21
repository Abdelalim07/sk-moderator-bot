import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDuration,
  parseDurationPrefix,
  extractDuration,
  parseTimeoutCommand,
  timeoutExpiryTimestamp,
} from '../discord-bot/duration.mjs';

test('duration abbreviations convert to the requested units', () => {
  assert.equal(parseDuration('3s'), 3_000);
  assert.equal(parseDuration('3m'), 180_000);
  assert.equal(parseDuration('2h'), 7_200_000);
  assert.equal(parseDuration('1d'), 86_400_000);
  assert.equal(parseDuration('1w'), 7 * 86_400_000);
  assert.equal(parseDuration('1mo'), 30 * 86_400_000);
  assert.equal(parseDuration('1y'), 365 * 86_400_000);
});

test('durations accept combined parts, spacing and full unit names', () => {
  assert.equal(parseDuration('1h30m'), 90 * 60_000);
  assert.equal(parseDuration('1h 30m'), 90 * 60_000);
  assert.equal(parseDuration('1w 2d'), 9 * 86_400_000);
  assert.equal(parseDuration('2 weeks 3 days'), 17 * 86_400_000);
  assert.equal(parseDuration('1 month'), 30 * 86_400_000);
  assert.equal(parseDuration('1 year'), 365 * 86_400_000);
});

test('bare numbers require an explicit command-specific default unit', () => {
  assert.equal(parseDuration('3', { defaultUnit: 'm' }), 180_000);
  assert.equal(parseDuration('3', { defaultUnit: 's' }), 3_000);
  assert.throws(() => parseDuration('3'), /Use s .* m .* h/u);
});

test('duration prefixes preserve trailing moderation reasons', () => {
  assert.deepEqual(parseDurationPrefix('3s spamming', {
    defaultUnit: 'm',
    minMs: 1_000,
    maxMs: 28 * 86_400_000,
  }), {
    milliseconds: 3_000,
    duration: '3s',
    remainder: 'spamming',
    consumed: 3,
  });
  assert.deepEqual(parseDurationPrefix('3 warning spam', { defaultUnit: 'm' }), {
    milliseconds: 180_000,
    duration: '3',
    remainder: 'warning spam',
    consumed: 1,
  });
  assert.equal(parseDurationPrefix('spamming', { defaultUnit: 'm' }), null);
  assert.equal(parseDurationPrefix('3secondsx', { defaultUnit: 'm' }), null);
});

test('natural-language duration extraction leaves target and reason intact', () => {
  assert.deepEqual(extractDuration('Ahmed for 3s because spam'), {
    milliseconds: 3_000,
    duration: '3s',
    before: 'Ahmed for',
    after: 'because spam',
  });
  assert.equal(extractDuration('Ahmed 1w2d for repeated spam')?.milliseconds, 9 * 86_400_000);
});

test('invalid, too-short and over-limit values are rejected instead of defaulting', () => {
  assert.throws(() => parseDuration('3x'), /Use s .* m .* h/u);
  assert.throws(() => parseDuration('0s'), /minimum/u);
  assert.throws(() => parseDuration('29d', { maxMs: 28 * 86_400_000 }), /maximum/u);
  assert.throws(() => parseDuration('3s', { minMs: 10_000 }), /minimum/u);
});

test('timeout command parses 3m as exactly 180 seconds and preserves its reason', () => {
  assert.deepEqual(parseTimeoutCommand('3m test'), { durationMs: 180_000, reason: 'test' });
  assert.deepEqual(parseTimeoutCommand('3 test'), { durationMs: 180_000, reason: 'test' });
  assert.deepEqual(parseTimeoutCommand('test'), { durationMs: 600_000, reason: 'test' });
  assert.equal(timeoutExpiryTimestamp(180_000, 1_700_000_000_000), 1_700_000_180_000);
  assert.throws(() => timeoutExpiryTimestamp(180_000, 0), /timestamp/u);
});
