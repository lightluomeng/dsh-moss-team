import crypto from 'node:crypto';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PERF_SCHEMA = 'moss.perf@1';
const MODULES = new Set(['debug-hook', 'tool-http', 'http', 'grain', 'tx', 'sqlite', 'longpoll', 'outbox', 'segment', 'projection', 'migration', 'resource']);

function sanitize(value, max = 64) {
  const text = String(value ?? '');
  let out = '';
  for (const ch of text) {
    if (out.length >= max) break;
    out += /[A-Za-z0-9_.:/-]/.test(ch) ? ch : '_';
  }
  return out.length > 0 ? out : 'other';
}

export function hashPerfId(id) {
  if (id === undefined || id === null || String(id).length === 0) return '';
  return crypto.createHash('sha256').update(String(id), 'utf8').digest('hex').slice(0, 12);
}

function percentile(sorted, rank) {
  if (sorted.length === 0) return 0;
  let idx = Math.ceil(rank * sorted.length) - 1;
  if (idx < 0) idx = 0;
  if (idx >= sorted.length) idx = sorted.length - 1;
  return sorted[idx];
}

function round(value) { return Math.round(value * 1000) / 1000; }

export function createPerfObserver(options = {}) {
  const enabled = options.enabled === true;
  const windowMs = Math.min(60000, Math.max(1000, Number(options.windowMs) > 0 ? Number(options.windowMs) : 5000));
  const maxWindows = Math.min(100, Math.max(1, Number(options.maxWindows) > 0 ? Number(options.maxWindows) : 20));
  const maxBytesPerFile = Math.max(1024, Number(options.maxBytesPerFile) > 0 ? Number(options.maxBytesPerFile) : 2 * 1024 * 1024);
  const maxRotatedFiles = Math.min(10, Math.max(0, Number.isFinite(Number(options.maxRotatedFiles)) ? Number(options.maxRotatedFiles) : 1));
  const maxLineBytes = Math.min(4096, Math.max(256, Number(options.maxLineBytes) > 0 ? Number(options.maxLineBytes) : 4096));
  const minSamples = Math.max(1, Number(options.minSamples) > 0 ? Number(options.minSamples) : 5);
  const maxSamplesPerKey = Math.min(65536, Math.max(1, Number(options.maxSamplesPerKey) > 0 ? Number(options.maxSamplesPerKey) : 2048));
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const dir = options.dir || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'dsh-moss-team', 'logs');
  const fileName = path.basename(String(options.fileName || 'perf-debug.jsonl')).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || 'perf-debug.jsonl';
  const fsImpl = options.fsImpl || fs;

  if (!enabled) {
    const noop = () => {};
    const snapshot = () => ({ enabled: false, schema: PERF_SCHEMA, windowMs, maxWindows, maxBytesPerFile, maxRotatedFiles, fileName, linesWritten: 0, rotations: 0, writeErrors: 0, droppedLines: 0, recordedCalls: 0, flushes: 0, windows: [], routeHits: {} });
    return { enabled: false, record: noop, recordRouteHit: noop, flush: () => snapshot(), start: noop, close: () => snapshot(), snapshot };
  }

  const startedAtMs = now();
  const current = new Map();
  const ring = [];
  const routeHits = new Map();
  let linesWritten = 0, rotations = 0, writeErrors = 0, droppedLines = 0, recordedCalls = 0, flushes = 0, warned = false;
  let timer = null, closed = false, stream = null, bytesInFile = 0, flushDone = false;
  let loopDelay = null;
  let cpuPrev = process.cpuUsage();
  let cpuWallPrev = performance.now();
  let eluPrev = typeof performance.eventLoopUtilization === 'function' ? performance.eventLoopUtilization() : null;
  let queue = Promise.resolve();

  function record(module, op, outcome, durationMs, counters = {}) {
    if (!enabled || closed) return;
    recordedCalls += 1;
    const toolName = counters.toolName ? sanitize(counters.toolName) : '';
    const commandId = counters.commandId ? hashPerfId(counters.commandId) : '';
    const correlationId = counters.correlationId ? hashPerfId(counters.correlationId) : '';
    const key = [module, op, outcome, toolName, commandId, correlationId].join('|');
    let agg = current.get(key);
    if (!agg) {
      agg = { module: MODULES.has(module) ? module : 'resource', op: sanitize(op), outcome: sanitize(outcome, 48), toolName, commandId, correlationId, count: 0, errors: 0, timeout: 0, retries: 0, queueDepth: 0, bytes: 0, rows: 0, backpressure: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, sampleCount: 0, percentilesReason: 'insufficient-samples', samples: [], max: 0 };
      current.set(key, agg);
    }
    agg.count += 1;
    agg.errors += Math.max(0, counters.errors ?? 0);
    agg.timeout += Math.max(0, counters.timeout ?? 0);
    agg.retries += Math.max(0, counters.retries ?? 0);
    agg.bytes += Math.max(0, counters.bytes ?? 0);
    agg.rows += Math.max(0, counters.rows ?? 0);
    agg.queueDepth = Math.max(agg.queueDepth, Math.max(0, counters.queueDepth ?? 0));
    agg.backpressure += Math.max(0, counters.backpressure ?? 0);
    const ms = Number.isFinite(durationMs) && durationMs >= 0 ? round(durationMs) : 0;
    if (agg.samples.length < maxSamplesPerKey) agg.samples.push(ms);
    if (ms > agg.max) agg.max = ms;
  }

  function recordRouteHit(routeKey) { if (!enabled || closed || !routeKey) return; routeHits.set(routeKey, (routeHits.get(routeKey) ?? 0) + 1); }

  function finish(agg) {
    const sorted = agg.samples.slice().sort((a, b) => a - b);
    const enough = agg.samples.length >= minSamples && agg.count >= minSamples;
    const out = {
      schema: PERF_SCHEMA, module: agg.module, op: agg.op, outcome: agg.outcome, count: agg.count, errors: agg.errors, timeout: agg.timeout, retries: agg.retries,
      queueDepth: agg.queueDepth, p50Ms: enough ? percentile(sorted, 0.50) : null, p95Ms: enough ? percentile(sorted, 0.95) : null, p99Ms: enough ? percentile(sorted, 0.99) : null,
      maxMs: agg.count === 0 ? null : agg.max, sampleCount: agg.samples.length, bytes: agg.bytes, rows: agg.rows, backpressure: agg.backpressure,
      percentilesReason: enough ? undefined : 'insufficient-samples',
      ...(agg.commandId ? { commandId: agg.commandId } : {}), ...(agg.correlationId ? { correlationId: agg.correlationId } : {}), ...(agg.toolName ? { toolName: agg.toolName } : {}),
    };
    return out;
  }

  function resourceLine(atMs) {
    const mu = process.memoryUsage();
    const cpu = process.cpuUsage(cpuPrev);
    const wallMs = performance.now() - cpuWallPrev;
    const cpuPercent = wallMs > 0 ? round(((cpu.user + cpu.system) / 1000) / wallMs * 100) : null;
    cpuPrev = process.cpuUsage();
    cpuWallPrev = performance.now();
    let eluUtilization = null;
    if (typeof performance.eventLoopUtilization === 'function') {
      const elu = performance.eventLoopUtilization(eluPrev);
      eluPrev = performance.eventLoopUtilization();
      eluUtilization = round(elu.utilization ?? 0);
    }
    let delayP95 = null, delayMax = null, delayReason = 'not-monitored';
    if (loopDelay) {
      try {
        delayP95 = round(loopDelay.percentile(95) / 1e6);
        delayMax = round(loopDelay.max / 1e6);
        delayReason = 'histogram';
        loopDelay.reset();
      } catch { delayP95 = null; delayMax = null; delayReason = 'not-monitored'; }
    }
    return { schema: PERF_SCHEMA, module: 'resource', atMs, windowMs, op: 'sample', outcome: 'observed', count: 1, errors: 0, timeout: 0, retries: 0, queueDepth: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, sampleCount: 1, bytes: 0, rows: 0, backpressure: 0, percentilesReason: 'not-applicable', memory: { rssBytes: mu.rss, heapUsedBytes: mu.heapUsed, heapTotalBytes: mu.heapTotal, externalBytes: mu.external, cpuPercent, cpuUserMs: round(cpu.user / 1000), cpuSystemMs: round(cpu.system / 1000), cpuIntervalMs: round(wallMs), eluUtilization, eventLoopDelayP95Ms: delayP95, eventLoopDelayMaxMs: delayMax, eventLoopDelayReason: delayReason } };
  }

  function trimLine(line) {
    if (Buffer.byteLength(line, 'utf8') <= maxLineBytes) return line;
    return JSON.stringify({ schema: PERF_SCHEMA, atMs: now(), windowMs, op: 'truncated', outcome: 'line_too_long', module: 'resource', count: 1, errors: 0, timeout: 0, retries: 0, queueDepth: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, sampleCount: 1, bytes: 0, rows: 0, backpressure: 0, percentilesReason: 'not-applicable' });
  }

  function writeLine(line) {
    queue = queue.then(() => {
      if (closed) return;
      try {
        const target = path.join(dir, fileName);
        if (!stream) {
          fsImpl.mkdirSync(dir, { recursive: true });
          stream = fsImpl.openSync(target, 'a');
          bytesInFile = fsImpl.fstatSync(stream).size;
        }
        const payload = line + '\n';
        const len = Buffer.byteLength(payload, 'utf8');
        if (bytesInFile > 0 && bytesInFile + len > maxBytesPerFile) {
          try { fsImpl.closeSync(stream); } catch { /* ignore */ }
          stream = null;
          if (maxRotatedFiles > 0) {
            for (let i = maxRotatedFiles; i >= 1; i--) {
              const from = i === 1 ? target : target + '.' + (i - 1);
              const to = target + '.' + i;
              if (fsImpl.existsSync(from)) { try { fsImpl.rmSync(to, { force: true }); } catch { /* ignore */ } fsImpl.renameSync(from, to); }
            }
          } else if (fsImpl.existsSync(target)) fsImpl.rmSync(target, { force: true });
          rotations += 1;
          fsImpl.mkdirSync(dir, { recursive: true });
          stream = fsImpl.openSync(target, 'a');
          bytesInFile = 0;
        }
        fsImpl.writeSync(stream, payload);
        bytesInFile += len;
        linesWritten += 1;
      } catch (error) {
        writeErrors += 1;
        droppedLines += 1;
        try { if (stream) fsImpl.closeSync(stream); } catch { /* ignore */ }
        stream = null;
        if (!warned) { warned = true; try { options.onWarning?.('perf_write_failed'); } catch { /* diagnostic only */ } }
      }
    });
    return queue;
  }

  function flush() {
    if (closed) return snapshot();
    const atMs = now();
    const entries = [];
    for (const agg of current.values()) entries.push(finish(agg));
    current.clear();
    ring.push({ atMs, windowMs, entries });
    while (ring.length > maxWindows) ring.shift();
    flushes += 1;
    flushDone = true;
    for (const entry of entries) writeLine(trimLine(JSON.stringify({ schema: PERF_SCHEMA, atMs, windowMs, ...entry })));
    writeLine(trimLine(JSON.stringify(resourceLine(atMs))));
    return snapshot();
  }

  function snapshot() {
    return { enabled, schema: PERF_SCHEMA, pid: process.pid, startedAtMs, windowMs, maxWindows, maxBytesPerFile, maxRotatedFiles, fileName, linesWritten, rotations, writeErrors, droppedLines, recordedCalls, flushes, windows: ring.map(w => ({ atMs: w.atMs, windowMs: w.windowMs })), routeHits: Object.fromEntries(routeHits) };
  }

  function start() {
    if (timer || closed) return;
    if (!loopDelay && typeof monitorEventLoopDelay === 'function') {
      try { loopDelay = monitorEventLoopDelay({ resolution: 20 }); loopDelay.enable(); } catch { loopDelay = null; }
    }
    timer = setInterval(() => { try { flush(); } catch { /* never break business path */ } }, windowMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  async function close() {
    if (closed) return snapshot();
    if (timer) { clearInterval(timer); timer = null; }
    if (!flushDone) flush();
    await queue.catch(() => {});
    closed = true;
    if (loopDelay) { try { loopDelay.disable(); } catch { /* ignore */ } loopDelay = null; }
    try { if (stream) fsImpl.closeSync(stream); } catch { /* ignore */ }
    stream = null;
    return snapshot();
  }

  return { enabled: true, record, recordRouteHit, flush, start, close, snapshot };
}
