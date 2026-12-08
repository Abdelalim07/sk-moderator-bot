import { monitorEventLoopDelay } from 'node:perf_hooks';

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
]);
const BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, Infinity];
const timings = new Map();
const counters = Object.create(null);
const eventLoop = monitorEventLoopDelay({ resolution: 20 });
eventLoop.enable();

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

function percentile95(metric) {
  if (!metric.count) return null;
  const target = Math.ceil(metric.count * 0.95);
  let seen = 0;
  for (let i = 0; i < metric.buckets.length; i += 1) {
    seen += metric.buckets[i];
    if (seen >= target) return Number.isFinite(BUCKETS[i]) ? BUCKETS[i] : Math.round(metric.maxMs);
  }
  return Math.round(metric.maxMs);
}

export function performanceSnapshot({ gatewayPingMs = null } = {}) {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  const meanNs = eventLoop.mean;
  const p95Ns = eventLoop.percentile(95);
  const maxNs = eventLoop.max;
  const toMs = value => Number.isFinite(value) ? Number((value / 1e6).toFixed(2)) : null;

  return {
    sampledAt: new Date().toISOString(),
    gatewayPingMs: Number.isFinite(gatewayPingMs) && gatewayPingMs >= 0 ? Math.round(gatewayPingMs) : null,
    process: {
      uptimeSeconds: Math.round(process.uptime()),
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
      cpuUserMs: Math.round(cpu.user / 1000),
      cpuSystemMs: Math.round(cpu.system / 1000),
    },
    eventLoop: {
      meanMs: toMs(meanNs),
      p95Ms: toMs(p95Ns),
      maxMs: toMs(maxNs),
    },
    timings: Object.fromEntries([...timings].map(([name, metric]) => [name, {
      count: metric.count,
      averageMs: Number((metric.totalMs / metric.count).toFixed(2)),
      p95Ms: percentile95(metric),
      maxMs: Number(metric.maxMs.toFixed(2)),
    }])),
    counters: { ...counters },
  };
}

export function stopPerformanceMonitoring() {
  eventLoop.disable();
}
