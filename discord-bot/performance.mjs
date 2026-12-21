import { monitorEventLoopDelay } from 'node:perf_hooks';
import { availableParallelism } from 'node:os';
import { randomUUID } from 'node:crypto';

const COMMAND_NAMES = ['ping', 'help', 'ban', 'unban', 'kick', 'mute', 'unmute', 'warn', 'warnings', 'removewarn', 'clear', 'lock', 'unlock', 'slowmode', 'nick', 'role', 'move', 'track', 'tracklist', 'untrack', 'logs', 'logchannel', 'newgamedetect', 'prefix', 'alias', 'announce', 'duel'];
const TIMING_NAMES = new Set([
  ...COMMAND_NAMES.map(name => 'command.' + name),
  'command.prefix',
  'command.slash',
  'interaction.ack',
  'interaction.total',
  'fleet.request',
  'storage.load',
  'storage.persist',
  'tracker.poll',
  'gateway.event',
  'database.operation',
  'scheduler.job',
  'moderation.operation',
  'campaign.delivery',
  'ai.request',
  'ai.turn',
  'ai.tool',
  'self_repair.attempt',
  'self_repair.queue',
]);
const COUNTER_NAMES = new Set([
  'command.errors',
  'interaction.errors',
  'interaction.ack_errors',
  'fleet.errors',
  'fleet.timeouts',
  'storage.load_errors',
  'storage.persist_errors',
  'tracker.poll_errors',
  'gateway.errors',
  'gateway.reconnects',
  'database.errors',
  'database.busy',
  'scheduler.errors',
  'campaign.errors',
  'moderation.errors',
  'ai.request_errors',
  'self_repair.errors',
  'self_repair.retries',
]);
const BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, Infinity];
const timings = new Map();
const counters = Object.create(null);
const eventLoop = monitorEventLoopDelay({ resolution: 20 });
eventLoop.enable();
const PROCESS_BOOT_ID = randomUUID();
const PROCESS_STARTED_AT = new Date().toISOString();
const CPU_CORES = Math.max(1, Number(availableParallelism()) || 1);
let priorCpuSample = null;

function finiteMs(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export function recordTiming(name, durationMs) {
  if (!TIMING_NAMES.has(name)) return;
  const value = finiteMs(durationMs);
  let metric = timings.get(name);
  if (!metric) {
    metric = { count: 0, totalMs: 0, maxMs: 0, buckets: Array(BUCKETS.length).fill(0) };
    timings.set(name, metric);
  }
  metric.count += 1;
  metric.totalMs += value;
  metric.maxMs = Math.max(metric.maxMs, value);
  const index = BUCKETS.findIndex(limit => value <= limit);
  metric.buckets[index < 0 ? BUCKETS.length - 1 : index] += 1;
}

export function incrementCounter(name, amount = 1) {
  if (!COUNTER_NAMES.has(name)) return;
  const value = Number.isFinite(amount) && amount > 0 ? Math.floor(amount) : 1;
  counters[name] = (counters[name] || 0) + value;
}

function percentile(metric, quantile) {
  if (!metric.count) return null;
  const target = Math.max(1, Math.ceil(metric.count * quantile));
  let seen = 0;
  for (let index = 0; index < metric.buckets.length; index += 1) {
    seen += metric.buckets[index];
    if (seen >= target) return Number.isFinite(BUCKETS[index]) ? BUCKETS[index] : Math.round(metric.maxMs);
  }
  return Math.round(metric.maxMs);
}

function sampleProcessCpu() {
  const nowNs = process.hrtime.bigint();
  const usage = process.cpuUsage();
  let utilizationPercent = null;
  let elapsedMs = null;
  if (priorCpuSample) {
    elapsedMs = Number(nowNs - priorCpuSample.atNs) / 1e6;
    const cpuDeltaMs = Math.max(0,
      (usage.user - priorCpuSample.user) / 1000 +
      (usage.system - priorCpuSample.system) / 1000
    );
    if (elapsedMs > 0) {
      utilizationPercent = Number(Math.min(100, Math.max(0, cpuDeltaMs / (elapsedMs * CPU_CORES) * 100)).toFixed(2));
    }
  }
  priorCpuSample = { atNs: nowNs, user: usage.user, system: usage.system };
  return {
    userMs: Math.round(usage.user / 1000),
    systemMs: Math.round(usage.system / 1000),
    utilizationPercent,
    sampleIntervalMs: elapsedMs === null ? null : Number(elapsedMs.toFixed(2)),
    logicalCores: CPU_CORES
  };
}

export function performanceSnapshot({ gatewayPingMs = null } = {}) {
  const memory = process.memoryUsage();
  const cpu = sampleProcessCpu();
  const meanNs = eventLoop.mean;
  const p50Ns = eventLoop.percentile(50);
  const p95Ns = eventLoop.percentile(95);
  const p99Ns = eventLoop.percentile(99);
  const maxNs = eventLoop.max;
  const toMs = value => Number.isFinite(value) ? Number((value / 1e6).toFixed(2)) : null;

  return {
    sampledAt: new Date().toISOString(),
    gatewayPingMs: Number.isFinite(gatewayPingMs) && gatewayPingMs >= 0 ? Math.round(gatewayPingMs) : null,
    process: {
      bootId: PROCESS_BOOT_ID,
      startedAt: PROCESS_STARTED_AT,
      uptimeSeconds: Math.round(process.uptime()),
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
      cpuUserMs: cpu.userMs,
      cpuSystemMs: cpu.systemMs,
      cpuUtilizationPercent: cpu.utilizationPercent,
      cpuSampleIntervalMs: cpu.sampleIntervalMs,
      logicalCores: cpu.logicalCores
    },
    eventLoop: {
      meanMs: toMs(meanNs),
      p50Ms: toMs(p50Ns),
      p95Ms: toMs(p95Ns),
      p99Ms: toMs(p99Ns),
      maxMs: toMs(maxNs),
    },
    timings: Object.fromEntries([...timings].map(([name, metric]) => [name, {
      count: metric.count,
      averageMs: Number((metric.totalMs / metric.count).toFixed(2)),
      p50Ms: percentile(metric, 0.50),
      p95Ms: percentile(metric, 0.95),
      p99Ms: percentile(metric, 0.99),
      maxMs: Number(metric.maxMs.toFixed(2)),
    }])),
    counters: { ...counters },
  };
}

export function stopPerformanceMonitoring() {
  eventLoop.disable();
}
