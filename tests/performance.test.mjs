import test from 'node:test';
import assert from 'node:assert/strict';
import { recordTiming, incrementCounter, performanceSnapshot } from '../discord-bot/performance.mjs';

test('aggregates command timing and exposes bounded runtime diagnostics', () => {
  const before = performanceSnapshot();
  recordTiming('command.slash', 4);
  recordTiming('command.slash', 18);
  recordTiming('command.slash', 100);
  incrementCounter('command.errors');

  const after = performanceSnapshot({ gatewayPingMs: 42 });
  const metric = after.timings['command.slash'];
  assert.equal(metric.count, (before.timings['command.slash']?.count || 0) + 3);
  assert.ok(metric.averageMs >= 40 && metric.averageMs <= 41);
  assert.ok(metric.p95Ms >= 100);
  assert.equal(after.gatewayPingMs, 42);
  assert.ok(Number.isFinite(after.process.rssBytes));
  assert.ok(after.eventLoop);
  assert.ok(after.counters['command.errors'] >= 1);
});

test('does not invent a Gateway Ping when the heartbeat measurement is unavailable', () => {
  assert.equal(performanceSnapshot().gatewayPingMs, null);
});

test('ignores unapproved metric labels to keep aggregation bounded', () => {
  const before = performanceSnapshot();
  recordTiming('command.private-user-id-123', 1);
  incrementCounter('private-payload-content');
  const after = performanceSnapshot();
  assert.equal(after.timings['command.private-user-id-123'], undefined);
  assert.equal(after.counters['private-payload-content'], undefined);
  assert.equal(after.timings['command.slash']?.count || 0, before.timings['command.slash']?.count || 0);
});
