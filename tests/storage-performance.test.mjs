import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'sk-moderator-storage-test-'));
process.env.BOT_DATA_DIR = dataRoot;
const { loadState, getState, persist, closeStateStore } = await import('../discord-bot/storage.mjs');
test.after(async () => { await closeStateStore(); await rm(dataRoot, { recursive: true, force: true }); });
const { performanceSnapshot, recordTiming } = await import('../discord-bot/performance.mjs');

test('loads and atomically persists state under concurrent save requests', async () => {
  await loadState();
  const state = getState();
  state.telemetry.storageTestMarker = 'latest-state';
  await Promise.all([persist(), persist(), persist()]);

  const saved = JSON.parse(await readFile(path.join(dataRoot, 'state.json'), 'utf8'));
  const files = await readdir(dataRoot);
  const metrics = performanceSnapshot();

  assert.equal(saved.telemetry.storageTestMarker, 'latest-state');
  assert.ok(files.includes('state.json'));
  assert.equal(files.includes('state.json.tmp'), false);
  assert.ok(metrics.timings['storage.load']?.count >= 1);
  assert.ok(metrics.timings['storage.persist']?.count >= 4);
  assert.equal(metrics.counters['storage.load_errors'], undefined);
  recordTiming('ai.request', 12);
  recordTiming('ai.request', 250);
  recordTiming('ai.request', 2500);
  const withLatency = performanceSnapshot();
  assert.equal(withLatency.timings['ai.request'].p50Ms, 250);
  assert.equal(withLatency.timings['ai.request'].p95Ms, 2500);
  assert.equal(withLatency.timings['ai.request'].p99Ms, 2500);
  assert.ok(withLatency.process.bootId);
  assert.ok(withLatency.process.startedAt);
  assert.ok(withLatency.process.logicalCores >= 1);
  const cpuSample = performanceSnapshot();
  assert.ok(cpuSample.process.cpuSampleIntervalMs >= 0);
  assert.ok(cpuSample.process.cpuUtilizationPercent === null || cpuSample.process.cpuUtilizationPercent >= 0);
});

test('drops the legacy hardcoded bot latency from persisted telemetry', async () => {
  getState().telemetry.botLatencyMs = 42;
  await persist();
  await loadState();
  assert.equal(getState().telemetry.botLatencyMs, undefined);
});
