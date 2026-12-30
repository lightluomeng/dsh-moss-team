import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { estimateSessionMemory, createSessionMemoryProbe, SESSION_MEMORY_DEFAULT_LIMIT_BYTES } from '../adapter/session-memory.js';
import { attachHost } from '../adapter/host-plugin.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

async function waitFor(check, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = check();
    if (last) return last;
    await sleep(20);
  }
  return last;
}

function fakeReact() {
  return {
    createElement: (...args) => args,
    Fragment: 'Fragment',
    Component: class Component {},
    createContext: () => ({ Provider: null, Consumer: null }),
    useContext: () => null,
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (callback) => callback,
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: (subscribe) => subscribe(),
    memo: (component) => component,
    forwardRef: (component) => component,
    lazy: (factory) => factory(),
  };
}

function loadGate(requireFn) {
  const source = fs.readFileSync(path.join(nodeDir, 'client-gate-entry.js'), 'utf8');
  let definition = null;
  const sandbox = { console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, URL, Date, Promise };
  sandbox.window = { __ModuleLoader__: { load(value) { definition = value; } }, addEventListener() {} };
  sandbox.document = { hidden: false, addEventListener() {} };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { exports: definition.factory(requireFn ?? (() => { throw new Error('no require'); })), sandbox };
}

class FakeBlocks {
  constructor() { this.values = new Map(); this.ops = []; }
  storeFor(sessionId) { return { getSnapshot: () => this.values.get(sessionId) }; }
  set(sessionId, block) {
    this.ops.push({ sessionId, reason: block ? block.reason : null });
    if (block === undefined) this.values.delete(sessionId);
    else this.values.set(sessionId, block);
  }
}

function fakeSlots() {
  const registered = [];
  return {
    registered,
    inject(name, generator) {
      const iterator = generator();
      let next = iterator.next();
      while (!next.done) { registered.push(next.value); next = iterator.next(); }
      return () => {};
    },
    register(meta, render) { return { name: meta.name, meta, render }; },
  };
}

test('session memory estimate converts compressed log size to a heap estimate against the 4 GiB threshold', () => {
  assert.equal(SESSION_MEMORY_DEFAULT_LIMIT_BYTES, 4 * 1024 * 1024 * 1024);
  const sample = estimateSessionMemory(1000);
  assert.deepEqual(sample, { compressedBytes: 1000, uncompressedBytes: 3200, estimatedBytes: 5760, thresholdBytes: SESSION_MEMORY_DEFAULT_LIMIT_BYTES, exceeded: false });
  const below = estimateSessionMemory(700_000_000);
  assert.equal(below.exceeded, false);
  assert.ok(below.estimatedBytes > 3_800_000_000 && below.estimatedBytes < SESSION_MEMORY_DEFAULT_LIMIT_BYTES);
  const above = estimateSessionMemory(760_000_000);
  assert.equal(above.exceeded, true);
  assert.ok(above.estimatedBytes > SESSION_MEMORY_DEFAULT_LIMIT_BYTES);
  assert.equal(estimateSessionMemory(1000, { limitBytes: 5000 }).exceeded, true);
  assert.equal(estimateSessionMemory(0).exceeded, false);
});

test('session memory probe reads the session log size by session id (with or without the session- prefix)', () => {
  const home = tempDir('moss-mem-home-');
  const dir = path.join(home, 'sessions', '--D-ws--', 'session-abc');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(200));
  const probe = createSessionMemoryProbe({ dshHome: home, limitBytes: 1000 });
  const viaFull = probe.probe('session-abc');
  assert.equal(viaFull.ok, true);
  assert.equal(viaFull.compressedBytes, 200);
  assert.equal(viaFull.estimatedBytes, 1152);
  assert.equal(viaFull.thresholdBytes, 1000);
  assert.equal(viaFull.exceeded, true);
  const viaBare = probe.probe('abc');
  assert.equal(viaBare.ok, true);
  assert.equal(viaBare.exceeded, true);
  const missing = probe.probe('session-unknown');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'session_log_missing');
  assert.equal(missing.exceeded, false);
  const invalid = probe.probe('bad id!');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'invalid_session');
  const dflt = createSessionMemoryProbe({ dshHome: home }).probe('session-abc');
  assert.equal(dflt.ok, true);
  assert.equal(dflt.exceeded, false);
  assert.equal(dflt.thresholdBytes, SESSION_MEMORY_DEFAULT_LIMIT_BYTES);
});

async function mountHostProxy(config = {}, connection = undefined) {
  const routes = new Map();
  const webServer = { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } };
  const ctx = {
    on() { return () => {}; },
    tools: { register() { return () => {}; } },
    webServer,
    get(name) {
      if (name === 'connection') return connection;
      if (name === 'webServer') return webServer;
      return undefined;
    },
  };
  const client = { baseUrl: 'http://moss.invalid', async bootstrap() { return {}; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false,
    spoolPath: path.join(tempDir('moss-mem-spool-'), 'spool.jsonl'), ...config,
  });
  return { routes, state };
}

async function invoke(route, url, headers = {}) {
  const captured = { status: null, headers: {}, body: '' };
  const res = {
    writableEnded: false,
    writeHead(status, responseHeaders) { captured.status = status; captured.headers = responseHeaders || {}; },
    end(body) { captured.body = body ?? ''; captured.writableEnded = true; },
  };
  await route.handler({ url, method: 'GET', headers, socket: {} }, res);
  return captured;
}

test('session memory route is owner-only and reports the per-session estimate without touching the harness', async () => {
  const home = tempDir('moss-mem-route-');
  const dir = path.join(home, 'sessions', '--D-ws--', 'session-abc');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(200));
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = async () => { upstreamCalls += 1; throw new Error('should not be called'); };
  try {
    const denied = await mountHostProxy({ dshHome: home, sessionMemoryLimitBytes: 1000 }, undefined);
    const deniedOut = await invoke(denied.routes.get('/moss-team/client/session-memory'), '/moss-team/client/session-memory?sessionId=session-abc', { host: '127.0.0.1:3080' });
    assert.equal(deniedOut.status, 403);
    assert.equal(deniedOut.body.includes('session-abc'), false);
    denied.state.dispose();

    const owner = { admit: async () => ({ peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }) };
    const mounted = await mountHostProxy({ dshHome: home, sessionMemoryLimitBytes: 1000 }, owner);
    const route = mounted.routes.get('/moss-team/client/session-memory');
    assert.equal(route.auth, 'anonymous');
    const ok = await invoke(route, '/moss-team/client/session-memory?sessionId=session-abc', {});
    assert.equal(ok.status, 200);
    const body = JSON.parse(ok.body);
    assert.equal(body.ok, true);
    assert.equal(body.sessionId, 'session-abc');
    assert.equal(body.compressedBytes, 200);
    assert.equal(body.estimatedBytes, 1152);
    assert.equal(body.thresholdBytes, 1000);
    assert.equal(body.exceeded, true);
    const missing = await invoke(route, '/moss-team/client/session-memory?sessionId=session-missing', {});
    assert.equal(missing.status, 200);
    assert.equal(JSON.parse(missing.body).ok, false);
    assert.equal(JSON.parse(missing.body).code, 'session_log_missing');
    const invalid = await invoke(route, '/moss-team/client/session-memory?sessionId=bad%20id!', {});
    assert.equal(invalid.status, 400);
    assert.equal(JSON.parse(invalid.body).code, 'invalid_session');
    assert.equal(upstreamCalls, 0);
    mounted.state.dispose();
  } finally { globalThis.fetch = originalFetch; }
});

function gateHarness({ sessionIds, byId, leaders, memoryFor, memory }) {
  const blocks = new FakeBlocks();
  const state = { memory };
  const calls = [];
  const fetchImpl = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.includes('/moss-team/client/leader-sessions')) return { status: 200, json: async () => ({ leaders: [...leaders] }) };
    if (target.includes('/moss-team/client/health')) return { status: 200, json: async () => ({ status: 'ready' }) };
    if (target.includes('/moss-team/client/authority')) {
      const sid = new URL(target, 'http://x').searchParams.get('sessionId');
      return { status: 200, json: async () => ({ sessionId: sid, role: 'leader', initialized: true, authorizable: true, code: 'authorizable', authoritySeq: 2, leaderEpoch: 2, leaderSessionId: leaders[0] ?? sid }) };
    }
    if (target.includes('/moss-team/client/session-memory')) {
      const sid = new URL(target, 'http://x').searchParams.get('sessionId');
      const override = memoryFor?.(sid);
      const value = override ?? state.memory;
      if (value === 'missing') return { status: 200, json: async () => ({ ok: false, sessionId: sid, code: 'session_log_missing', exceeded: false }) };
      return { status: 200, json: async () => ({ ok: true, sessionId: sid, ...value }) };
    }
    throw new Error('unexpected fetch ' + target);
  };
  const sessions = { list: { getSnapshot: () => ({ ids: [...sessionIds], byId: byId ?? undefined }), subscribe: () => () => {} } };
  const slots = fakeSlots();
  const disposers = [];
  const ctx = {
    conversation: { blocks }, sessions, slots,
    effect(fn) { const result = fn(); if (typeof result === "function") disposers.push(result); return () => {}; },
    on() { return () => {}; },
    get(name) { return name === 'slots' ? slots : undefined; },
  };
  const release = () => { for (const dispose of disposers.splice(0)) { try { dispose(); } catch { /* already released */ } } };
  return { blocks, state, calls, fetchImpl, sessions, slots, ctx, release };
}

test('leader gate blocks on an over-threshold per-session estimate and clears once the estimate is back under the limit', async (t) => {
  const sessionId = 'sess-leader';
  const harness = gateHarness({ sessionIds: [sessionId], leaders: [sessionId], memory: { exceeded: true, estimatedBytes: 5 * 1024 * 1024 * 1024, thresholdBytes: 4 * 1024 * 1024 * 1024 } });
  const { exports: gate, sandbox } = loadGate((id) => { if (id === 'react') return fakeReact(); throw new Error('no module ' + id); });
  sandbox.fetch = harness.fetchImpl;
  const api = gate.apply(harness.ctx, { stableSuccesses: 1, intervalMs: 2000, failureIntervalMs: 1000, leaderPollMs: 100, fetchTimeoutMs: 500, memoryPollMs: 100 });
  t.after(() => { for (const g of [...api.gates.values(), ...api.memoryGates.values()]) g.stop?.(); harness.release(); });
  const blocked = await waitFor(() => { const g = api.gates.get(sessionId); const block = harness.blocks.values.get(sessionId); return g && block && String(block.reason).startsWith(gate.__test.MEMORY_PREFIX) ? g : null; });
  assert.equal(Boolean(blocked), true);
  assert.equal(blocked.state.blockedCode, 'memory_exceeded');
  const reason = harness.blocks.values.get(sessionId).reason;
  assert.match(reason, /5 GB/);
  assert.match(reason, /4 GB/);
  assert.match(reason, /重置会话/);
  assert.equal(gate.__test.isOwnReason(reason), true);
  assert.ok(api.memoryGates.size === 0, 'leader sessions are handled by their authority gate, not a second memory gate');
  assert.ok(harness.slots.registered.some((entry) => entry.meta.id === 'moss-memory-reset' && entry.meta.name === 'conversation.input.dock'), 'memory reset dock registers into the conversation input dock slot');

  harness.state.memory = { exceeded: false, estimatedBytes: 1024, thresholdBytes: 4 * 1024 * 1024 * 1024 };
  const cleared = await waitFor(() => { const g = api.gates.get(sessionId); return g && g.state.blocked === false && harness.blocks.values.get(sessionId) === undefined ? g : null; });
  assert.equal(Boolean(cleared), true);
  assert.equal(cleared.state.lastCode, 'ready');
});

test('memory gate covers only main sessions held by the main view: subagent sessions are never blocked or polled', async (t) => {
  const mainId = 'sess-main';
  const subId = 'sess-sub';
  const harness = gateHarness({
    sessionIds: [mainId, subId], leaders: [],
    byId: {
      [mainId]: { id: mainId, origin: 'user', retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'moss-team' } },
      [subId]: { id: subId, origin: 'subagent', retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'moss-team' } },
      'sess-standard': { id: 'sess-standard', origin: 'user', retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'standard' } },
    },
    memory: { exceeded: false, estimatedBytes: 1, thresholdBytes: 4 * 1024 * 1024 * 1024 },
    memoryFor: (sid) => (sid === mainId ? { exceeded: true, estimatedBytes: 6 * 1024 * 1024 * 1024, thresholdBytes: 4 * 1024 * 1024 * 1024 } : 'missing'),
  });
  const { exports: gate, sandbox } = loadGate((id) => { if (id === 'react') return fakeReact(); throw new Error('no module ' + id); });
  sandbox.fetch = harness.fetchImpl;
  const api = gate.apply(harness.ctx, { stableSuccesses: 1, intervalMs: 2000, failureIntervalMs: 1000, leaderPollMs: 100, fetchTimeoutMs: 500, memoryPollMs: 100 });
  t.after(() => { for (const g of [...api.gates.values(), ...api.memoryGates.values()]) g.stop?.(); harness.release(); });
  const blocked = await waitFor(() => { const g = api.memoryGates.get(mainId); const block = harness.blocks.values.get(mainId); return g && block && String(block.reason).startsWith(gate.__test.MEMORY_PREFIX) ? g : null; });
  assert.equal(Boolean(blocked), true);
  assert.equal(api.gates.size, 0);
  assert.deepEqual([...api.memoryGates.keys()], [mainId]);
  assert.equal(harness.blocks.values.get(subId), undefined);
  assert.equal(harness.blocks.values.get('sess-standard'), undefined);
  assert.equal(harness.calls.some((url) => url.includes(subId)), false);
  assert.equal(harness.calls.some((url) => url.includes('sess-standard')), false);
});

test('unified client and host carry the memory gate, reset dock and session-memory route markers', () => {
  const gateSource = fs.readFileSync(path.join(nodeDir, 'client-gate-entry.js'), 'utf8');
  for (const marker of ['MEMORY_PREFIX', 'memoryReasonOf', 'createMemoryGate', 'registerMemoryResetDock', 'moss-memory-reset', 'conversation.input.dock', 'startSession', 'uiWorkspace']) {
    assert.equal(gateSource.includes(marker), true, 'gate source missing: ' + marker);
  }
  const hostSource = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
  for (const marker of ["from './session-memory.js'", '/moss-team/client/session-memory', 'sessionMemoryProbe']) {
    assert.equal(hostSource.includes(marker), true, 'host source missing: ' + marker);
  }
  const unified = fs.readFileSync(path.join(nodeDir, 'client-unified.js'), 'utf8');
  for (const marker of ['moss-memory-reset', 'MEMORY_PREFIX', 'session-memory']) {
    assert.equal(unified.includes(marker), true, 'unified client missing: ' + marker);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(nodeDir, 'package.json'), 'utf8'));
  assert.equal(pkg.files.some((pattern) => pattern === 'adapter/*.js'), true);
});
