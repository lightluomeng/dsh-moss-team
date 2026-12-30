import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPerfObserver, PERF_SCHEMA, hashPerfId } from '../adapter/perf-observer.js';
import { MossHttpClient } from '../adapter/http-client.js';

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'moss-node-perf-')); }

test('node perf observer off is a no-op with no timer, file or samples', () => {
  const dir = tempDir();
  const observer = createPerfObserver({ enabled: false, dir });
  assert.equal(observer.enabled, false);
  for (let i = 0; i < 50; i++) observer.record('http', 'GET', 'ok', 1.2);
  observer.recordRouteHit('GET /x');
  const snap = observer.flush();
  assert.equal(snap.enabled, false);
  assert.equal(snap.recordedCalls, 0);
  assert.deepEqual(snap.windows, []);
  assert.equal(fs.existsSync(path.join(dir, 'perf-debug.jsonl')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('node perf observer on aggregates windows, percentiles, rotation and redaction', async () => {
  const dir = tempDir();
  const observer = createPerfObserver({ enabled: true, dir, windowMs: 1000000, maxWindows: 2, maxBytesPerFile: 1800, maxRotatedFiles: 1, minSamples: 5 });
  for (let i = 1; i <= 10; i++) observer.record('tool-http', 'dmt_list', 'ok', i, { bytes: 100, rows: i, toolName: 'dmt_list', commandId: 'raw-secret-command-id-0001' });
  observer.record('http', 'request', 'server-error', 50, { errors: 1, timeout: 1 });
  observer.flush();
  await new Promise(r => setTimeout(r, 20));
  const snap = observer.snapshot();
  assert.equal(snap.linesWritten > 0, true);
  const file = path.join(dir, 'perf-debug.jsonl');
  assert.equal(fs.existsSync(file), true);
  for (const f of fs.readdirSync(dir)) {
    const raw = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.equal(raw.includes('raw-secret-command-id-0001'), false, 'raw commandId must not be written');
    assert.equal(raw.includes(dir), false, 'raw paths must not be written');
    for (const line of raw.split('\n').filter(Boolean)) {
      assert.equal(Buffer.byteLength(line, 'utf8') <= 4096, true);
      const obj = JSON.parse(line);
      assert.equal(obj.schema, PERF_SCHEMA);
      for (const key of ['module', 'atMs', 'windowMs', 'op', 'outcome', 'count', 'errors', 'timeout', 'retries', 'queueDepth', 'p50Ms', 'p95Ms', 'p99Ms', 'maxMs', 'sampleCount', 'bytes', 'rows', 'backpressure']) assert.equal(key in obj, true, 'missing ' + key);
    }
  }
  const lines = fs.readdirSync(dir).flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean));
  const tool = lines.map(JSON.parse).find(o => o.module === 'tool-http' && o.op === 'dmt_list');
  assert.ok(tool);
  assert.equal(tool.count, 10);
  assert.equal(tool.p50Ms, 5);
  assert.equal(tool.p99Ms, 10);
  assert.equal(tool.maxMs, 10);
  assert.equal(tool.commandId, hashPerfId('raw-secret-command-id-0001'));
  assert.equal(tool.toolName, 'dmt_list');
  const resource = lines.map(JSON.parse).find(o => o.module === 'resource' && o.op === 'sample');
  assert.ok(resource.memory.rssBytes > 0);
  assert.equal(typeof resource.memory.heapUsedBytes, 'number');
  assert.equal(typeof resource.memory.heapTotalBytes, 'number');
  assert.equal(typeof resource.memory.externalBytes, 'number');
  assert.equal(typeof resource.memory.cpuUserMs, 'number');
  assert.equal(typeof resource.memory.cpuSystemMs, 'number');
  assert.equal(typeof resource.memory.cpuPercent, 'number');
  assert.ok(resource.memory.cpuPercent >= 0);
  assert.equal(typeof resource.memory.eluUtilization, 'number');
  assert.ok(resource.memory.eluUtilization >= 0 && resource.memory.eluUtilization <= 1);
  assert.equal(resource.memory.eventLoopDelayP95Ms, null, 'not started -> monitor absent, value is null not fabricated');
  assert.equal(resource.memory.eventLoopDelayMaxMs, null);
  assert.equal(resource.memory.eventLoopDelayReason, 'not-monitored');
  // fill more windows to force rotation
  for (let round = 0; round < 8; round++) {
    for (let i = 0; i < 12; i++) observer.record('http', 'route-' + round + '-' + i, 'ok', 1, { bytes: 10 });
    observer.flush();
    await new Promise(r => setTimeout(r, 2));
  }
  await observer.close();
  assert.equal(fs.existsSync(path.join(dir, 'perf-debug.jsonl.1')), true, 'rotation expected');
  assert.equal(fs.readdirSync(dir).filter(f => f.startsWith('perf-debug.jsonl')).length <= 2, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('node http client records hook/tool/http only when a perf observer is provided', async () => {
  const dir = tempDir();
  const perf = createPerfObserver({ enabled: true, dir, windowMs: 1000000, maxWindows: 4 });
  const responses = [
    { status: 200, body: { ok: true, data: {} } },
    { status: 200, body: { ok: true, data: {} } },
    { status: 500, body: { error: { code: 'boom' } } },
  ];
  let call = 0;
  const client = new MossHttpClient({ baseUrl: 'http://127.0.0.1:1', adapterToken: 't', perf, fetchImpl: async () => { const r = responses[call++]; return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } }); } });
  await client.decideHook({ hookName: 'tool.before', toolName: 'dmt_list' });
  await client.callTool({ sessionId: 's1', teamId: 'team-a', toolName: 'dmt_list', arguments: {} });
  await assert.rejects(() => client.postBatch([{ a: 1 }]), (e) => e.code === 'boom');
  const snap = await perf.close();
  assert.equal(snap.recordedCalls, 3);
  const lines = fs.readFileSync(path.join(dir, 'perf-debug.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const hook = lines.find(o => o.module === 'debug-hook');
  assert.ok(hook, 'hook record present');
  assert.equal(hook.op, 'tool.before');
  assert.equal(hook.outcome, 'ok');
  const tool = lines.find(o => o.module === 'tool-http');
  assert.ok(tool, 'tool record present');
  assert.equal(tool.op, 'dmt_list');
  assert.equal(tool.bytes > 0, true);
  const batch = lines.find(o => o.module === 'debug-hook' && o.op === 'batch');
  assert.ok(batch, 'batch error record present');
  assert.equal(batch.errors, 1);
  assert.equal(batch.outcome, 'server-error');
  fs.rmSync(dir, { recursive: true, force: true });
  // without perf: no observer, no recording, still works
  const plain = new MossHttpClient({ baseUrl: 'http://127.0.0.1:1', adapterToken: 't', fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) });
  assert.equal(plain.perf, null);
  const res = await plain.callTool({ sessionId: 's1', toolName: 'dmt_list' });
  assert.deepEqual(res, { ok: true });
});

test('host plugin composes optional perf observer only when enabled', async () => {
  const { createHostPlugin } = await import('../adapter/host-plugin.js');
  const dir = tempDir();
  const makeCtx = () => ({ tools: { register() { return () => {}; } }, webServer: { register() { return () => {}; } }, connection: { admit: async () => ({ peer: { id: 'p', principal: { kind: 'owner' } } }) }, connectionAuthentication: {}, effect: () => {} });
  const off = createHostPlugin({ baseUrl: 'http://127.0.0.1:1', adapterToken: 't' });
  await off.apply(makeCtx());
  assert.equal(off.state.perf.enabled, false);
  const on = createHostPlugin({ baseUrl: 'http://127.0.0.1:1', adapterToken: 't', debugPerf: { enabled: true, dir, windowMs: 1000000 } });
  await on.apply(makeCtx());
  assert.equal(on.state.perf.enabled, true);
  on.state.perf.record('http', 'GET', 'ok', 2.5);
  const snap = on.state.perf.snapshot();
  assert.equal(snap.recordedCalls, 1);
  on.state.dispose();
  off.state.dispose();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.existsSync(path.join(dir, 'perf-debug.jsonl')), true);
  fs.rmSync(dir, { recursive: true, force: true });
});
