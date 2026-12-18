/**
 * Lightweight Production-Safe Performance Telemetry
 * Tracks sliding-window HTTP latencies (p50/p95/p99), slow requests,
 * checkout latencies, Node.js event-loop delay, memory usage, and DB pool stats.
 * Never records PII, raw tokens, or credentials.
 */

const { monitorEventLoopDelay } = require('perf_hooks');

const WINDOW_SIZE = 500;
const requestDurations = [];
const checkoutDurations = [];
let totalRequests = 0;
let slowRequests = 0;
let errorResponses5xx = 0;

let loopMonitor = null;
try {
  loopMonitor = monitorEventLoopDelay({ resolution: 20 });
  loopMonitor.enable();
} catch {
  loopMonitor = null;
}

function pushBounded(arr, val) {
  arr.push(val);
  if (arr.length > WINDOW_SIZE) {
    arr.shift();
  }
}

function recordHttpRequest({ durationMs, statusCode, path = '' }) {
  totalRequests += 1;
  if (Number.isFinite(durationMs)) {
    pushBounded(requestDurations, durationMs);
    if (durationMs >= 300) slowRequests += 1;
    if (
      statusCode < 400 &&
      (path.includes('/checkout') || path.endsWith('/billing/invoices'))
    ) {
      pushBounded(checkoutDurations, durationMs);
    }
  }
  if (statusCode >= 500) {
    errorResponses5xx += 1;
  }
}

function computeStats(arr) {
  if (!arr || arr.length === 0) {
    return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...arr].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
  return {
    count: sorted.length,
    p50: Number(pick(50).toFixed(2)),
    p95: Number(pick(95).toFixed(2)),
    p99: Number(pick(99).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2))
  };
}

function getPerformanceSnapshot({ poolMetrics = null, realtimeMetrics = null } = {}) {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  return {
    uptimeSeconds: Math.round(process.uptime()),
    http: {
      totalRequests,
      slowRequestsOver300ms: slowRequests,
      errorResponses5xx,
      latencyMs: computeStats(requestDurations),
      checkoutLatencyMs: computeStats(checkoutDurations)
    },
    eventLoopDelayMs: loopMonitor
      ? {
          p50: Number((loopMonitor.percentile(50) / 1e6).toFixed(2)),
          p95: Number((loopMonitor.percentile(95) / 1e6).toFixed(2)),
          p99: Number((loopMonitor.percentile(99) / 1e6).toFixed(2)),
          max: Number((loopMonitor.max / 1e6).toFixed(2))
        }
      : null,
    memoryMb: {
      rss: Number((mem.rss / 1048576).toFixed(1)),
      heapUsed: Number((mem.heapUsed / 1048576).toFixed(1)),
      heapTotal: Number((mem.heapTotal / 1048576).toFixed(1))
    },
    cpuUserMs: Math.round(cpu.user / 1000),
    dbPool: poolMetrics,
    realtime: realtimeMetrics
  };
}

module.exports = {
  recordHttpRequest,
  getPerformanceSnapshot
};
