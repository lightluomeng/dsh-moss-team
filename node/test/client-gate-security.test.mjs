import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { attachHost } from '../adapter/host-plugin.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const bundleSource = fs.readFileSync(path.join(here, '..', 'client-bundle.js'), 'utf8');
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

class FakeHarnessError extends Error {}

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'moss-client-gate-test-')); }

class FakeBlocks {
  constructor() { this.values = new Map(); this.ops = []; }
  storeFor(sessionId) {
    return { getSnapshot: () => this.values.get(sessionId), subscribe: () => () => {} };
  }
  set(sessionId, block) {
    this.ops.push({ sessionId, reason: block ? block.reason : null });
    const current = this.values.get(sessionId);
    if (current?.reason === block?.reason) return;
    this.values.set(sessionId, block);
  }
}

function loadBundle(fetchImpl) {
  let definition = null;
  const sandbox = { console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, URL, Date, Promise, fetch: fetchImpl };
  sandbox.window = { __ModuleLoader__: { load(d) { definition = d; } }, addEventListener() {} };
  sandbox.document = { hidden: false, addEventListener() {} };
  vm.createContext(sandbox);
  vm.runInContext(bundleSource, sandbox);
  const exports = definition.factory(() => { throw new Error('no require'); });
  return { exports, sandbox };
}

function createHarness(initial = {}) {
  const state = {
    leaders: [], leadersStatus: 200, health: true, authorityReady: true, calls: [],
    sessionIds: ['sess-leader', 'sess-member', 'sess-reviewer', 'sess-nonteam', 'sess-unbound'],
    ...initial,
  };
  const fetchImpl = async (url) => {
    const target = String(url);
    state.calls.push(target);
    if (target.includes('/moss-team/client/leader-sessions')) {
      if (state.leadersStatus !== 200) return { status: state.leadersStatus, json: async () => ({ error: { code: 'leader_sessions_unavailable' } }) };
      return { status: 200, json: async () => ({ leaders: [...state.leaders] }) };
    }
    if (target.includes('/moss-team/client/health')) {
      return state.health ? { status: 200, json: async () => ({ status: 'ready' }) } : { status: 503, json: async () => ({ status: 'unhealthy', code: 'health_unavailable' }) };
    }
    if (target.includes('/moss-team/client/authority')) {
      const sid = new URL(target, 'http://x').searchParams.get('sessionId');
      if (sid === 'sess-leader' && state.authorityReady) {
        return { status: 200, json: async () => ({ sessionId: sid, role: 'leader', initialized: true, authorizable: true, code: 'authorizable', authoritySeq: 2, leaderEpoch: 2, leaderSessionId: sid }) };
      }
      if (sid === 'sess-member') {
        return { status: 200, json: async () => ({ sessionId: sid, role: 'member', initialized: true, authorizable: true, code: 'authorizable', authoritySeq: 2, leaderEpoch: 2, leaderSessionId: 'sess-leader' }) };
      }
      return { status: 404, json: async () => ({ error: { code: 'unknown_session' } }) };
    }
    throw new Error(`unexpected fetch ${target}`);
  };
  const blocks = new FakeBlocks();
  const sessions = { list: { getSnapshot: () => ({ ids: [...state.sessionIds] }), subscribe: () => () => {} } };
  let dispose = null;
  const ctx = {
    conversation: { blocks }, sessions,
    effect(fn) { dispose = fn(); return () => {}; },
    on() { return () => {}; },
  };
  const { exports, sandbox } = loadBundle(fetchImpl);
  return { state, blocks, sessions, ctx, dispose: () => dispose?.(), exports, sandbox };
}

async function waitFor(fn, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = fn();
    if (last) return last;
    await sleep(20);
  }
  return last;
}

test('client gate attaches only to trusted managed leader sessions and leaves member/reviewer/non-team/unbound untouched', async (t) => {
  const h = createHarness({ leaders: ['sess-leader'] });
  t.after(() => h.dispose());
  const api = h.exports.apply(h.ctx, { stableSuccesses: 1, intervalMs: 2000, failureIntervalMs: 1000, leaderPollMs: 200, fetchTimeoutMs: 500 });
  const ready = await waitFor(() => { const g = api.gates.get('sess-leader'); return g && g.state.lastCode === 'ready' && g.state.blocked === false; });
  assert.equal(Boolean(ready), true);
  assert.deepEqual([...api.gates.keys()], ['sess-leader']);
  assert.equal(h.blocks.ops.some(op => op.sessionId !== 'sess-leader'), false);
  assert.equal(h.blocks.ops.some(op => op.sessionId === 'sess-leader' && op.reason === h.exports.__test.ownReasons[2]), true);
  assert.equal(h.state.calls.some(url => url.includes('sess-member') || url.includes('sess-reviewer') || url.includes('sess-nonteam') || url.includes('sess-unbound')), false);
  for (const sid of ['sess-member', 'sess-reviewer', 'sess-nonteam', 'sess-unbound']) assert.equal(h.blocks.values.get(sid), undefined);
  h.dispose();
});

test('client gate tracks dynamic leader list, historical/non-team sessions, removal, and keeps gates across leader-list outage', async (t) => {
  const h = createHarness({ leaders: [] });
  t.after(() => h.dispose());
  const api = h.exports.apply(h.ctx, { stableSuccesses: 1, intervalMs: 2000, failureIntervalMs: 1000, leaderPollMs: 200, fetchTimeoutMs: 500 });
  await sleep(250);
  assert.equal(api.gates.size, 0);
  assert.equal(h.blocks.ops.length, 0);
  h.state.sessionIds = [...h.state.sessionIds, 'sess-history'];
  h.state.leaders = ['sess-leader'];
  await api.scan();
  assert.deepEqual([...api.gates.keys()], ['sess-leader']);
  const g = api.gates.get('sess-leader');
  assert.equal(g.state.blocked, true);
  assert.equal(h.blocks.ops.some(op => op.sessionId !== 'sess-leader'), false);
  await waitFor(() => g.state.lastCode === 'ready' && g.state.blocked === false);
  assert.equal(g.state.lastCode, 'ready');
  h.state.sessionIds = [...h.state.sessionIds, 'sess-new-history', 'sess-new-member'];
  await api.scan();
  assert.deepEqual([...api.gates.keys()], ['sess-leader']);
  assert.equal(h.blocks.values.get('sess-history'), undefined);
  assert.equal(h.blocks.values.get('sess-new-history'), undefined);
  h.state.leadersStatus = 503;
  await api.scan();
  assert.deepEqual([...api.gates.keys()], ['sess-leader']);
  assert.equal(api.gates.get('sess-leader').state.lastCode, 'ready');
  assert.equal(api.gates.get('sess-leader').state.stopped, false);
  h.state.leadersStatus = 200;
  h.state.leaders = [];
  await api.scan();
  assert.equal(api.gates.size, 0);
  assert.equal(h.blocks.values.get('sess-leader'), undefined);
  h.state.leaders = ['sess-leader'];
  await api.scan();
  assert.deepEqual([...api.gates.keys()], ['sess-leader']);
  await waitFor(() => api.gates.get('sess-leader')?.state.lastCode === 'ready');
  h.state.sessionIds = h.state.sessionIds.filter(id => id !== 'sess-leader');
  await api.scan();
  assert.equal(api.gates.size, 0);
  assert.equal(h.blocks.values.get('sess-leader'), undefined);
  assert.equal(h.blocks.ops.some(op => op.sessionId !== 'sess-leader'), false);
  h.dispose();
});

test('client gate never overwrites or clears a foreign composer block', async (t) => {
  const h = createHarness({ leaders: ['sess-leader'], authorityReady: false });
  t.after(() => h.dispose());
  const foreign = { reason: 'OTHER_PLUGIN_KEEP' };
  h.blocks.values.set('sess-leader', foreign);
  const api = h.exports.apply(h.ctx, { stableSuccesses: 1, intervalMs: 2000, failureIntervalMs: 1000, leaderPollMs: 200, fetchTimeoutMs: 500 });
  const g = await waitFor(() => api.gates.get('sess-leader') && api.gates.get('sess-leader').state.blocked && api.gates.get('sess-leader').state.checks >= 1 ? api.gates.get('sess-leader') : null);
  assert.equal(Boolean(g), true);
  assert.equal(g.state.foreignBlock, true);
  assert.equal(h.blocks.values.get('sess-leader')?.reason, 'OTHER_PLUGIN_KEEP');
  assert.equal(h.blocks.ops.length, 0);
  h.dispose();
  assert.equal(h.blocks.values.get('sess-leader')?.reason, 'OTHER_PLUGIN_KEEP');
});

test('client gate clears only its own block after another plugin takes over the slot', async (t) => {
  const h = createHarness({ leaders: ['sess-leader'], authorityReady: false });
  t.after(() => h.dispose());
  const api = h.exports.apply(h.ctx, { stableSuccesses: 1, intervalMs: 2000, failureIntervalMs: 1000, leaderPollMs: 200, fetchTimeoutMs: 500 });
  const g = await waitFor(() => api.gates.get('sess-leader') && h.blocks.ops.some(op => op.reason === h.exports.__test.ownReasons[3]) ? api.gates.get('sess-leader') : null);
  assert.equal(Boolean(g), true);
  assert.equal(h.blocks.values.get('sess-leader')?.reason, h.exports.__test.ownReasons[3]);
  h.blocks.values.set('sess-leader', { reason: 'OTHER_PLUGIN_KEEP' });
  h.state.authorityReady = true;
  g.refresh();
  await waitFor(() => g.state.blocked === false && g.state.lastCode === 'ready');
  assert.equal(g.state.blocked, false);
  assert.equal(h.blocks.values.get('sess-leader')?.reason, 'OTHER_PLUGIN_KEEP');
  h.dispose();
  assert.equal(h.blocks.values.get('sess-leader')?.reason, 'OTHER_PLUGIN_KEEP');
});

test('explicit leaderSessionIds are the only extra candidates gated; other sessions stay passthrough', async (t) => {
  const h = createHarness({ leaders: [] });
  t.after(() => h.dispose());
  h.state.sessionIds = ['sess-explicit', 'sess-other'];
  h.blocks.values.set('sess-explicit', undefined);
  const api = h.exports.apply(h.ctx, { leaderSessionId: 'sess-explicit', stableSuccesses: 1, intervalMs: 2000, failureIntervalMs: 1000, leaderPollMs: 200, fetchTimeoutMs: 500 });
  await sleep(200);
  assert.deepEqual([...api.gates.keys()], ['sess-explicit']);
  assert.equal(h.blocks.ops.some(op => op.sessionId === 'sess-other'), false);
  h.dispose();
});

function setFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return handler(String(url), options);
  };
  return { calls, restore() { globalThis.fetch = original; } };
}

async function mountHostProxy(config = {}, connection = undefined, hasConnection = true) {
  const routes = new Map();
  const webServer = {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
  };
  const ctx = {
    on() { return () => {}; },
    tools: { register() { return () => {}; } },
    webServer,
    get(name) {
      if (name === 'connection') return hasConnection ? connection : undefined;
      if (name === 'webServer') return webServer;
      return undefined;
    },
  };
  const client = { baseUrl: 'http://moss.invalid', async bootstrap() { return {}; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false,
    spoolPath: path.join(tempDir(), 'spool.jsonl'), ...config,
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

test('authority proxy fails closed 403 without DSH connection or admission API and never queries Moss', async () => {
  const mock = setFetch(async () => new Response(JSON.stringify({ sessionId: 'sess-leader', role: 'leader' }), { status: 200 }));
  try {
    for (const [label, connection, hasConnection] of [
      ['missing connection', undefined, false],
      ['connection without admit', { isTrustedRequest: () => true, isTrusted: () => true }, true],
    ]) {
      const mounted = await mountHostProxy({ panelToken: 'high-privilege-token' }, connection, hasConnection);
      const out = await invoke(mounted.routes.get('/moss-team/client/authority'), '/moss-team/client/authority?sessionId=sess-leader', { host: '127.0.0.1:3080' });
      assert.equal(out.status, 403, label);
      assert.equal(out.body.includes('sess-leader'), false, label);
      assert.equal(out.body.includes('leader'), false, label);
      assert.equal(mock.calls.length, 0, label);
      mounted.state.dispose();
    }
  } finally { mock.restore(); }
});

test('authority proxy rejects unauthenticated, rejected, erroring and non-owner admissions with 403 and no body leak', async () => {
  const mock = setFetch(async () => new Response(JSON.stringify({ sessionId: 'sess-leader', role: 'leader', leaderSessionId: 'sess-leader', authorizable: true }), { status: 200 }));
  try {
    const cases = [
      ['no cookie', { admit: async () => ({ rejection: 401 }) }],
      ['untrusted origin', { admit: async () => ({ rejection: 403 }) }],
      ['admit throws', { admit: async () => { throw new Error('boom'); } }],
      ['non-owner principal', { admit: async () => ({ peer: { principal: { kind: 'guest' }, signal: { aborted: false } } }) }],
      ['aborted peer', { admit: async () => ({ peer: { principal: { kind: 'owner' }, signal: { aborted: true } } }) }],
    ];
    for (const [label, connection] of cases) {
      const mounted = await mountHostProxy({ panelToken: 'high-privilege-token' }, connection, true);
      const out = await invoke(mounted.routes.get('/moss-team/client/authority'), '/moss-team/client/authority?sessionId=sess-leader', { host: '127.0.0.1:3080' });
      assert.equal(out.status, 403, label);
      assert.equal(out.body.includes('sess-leader'), false, label);
      assert.equal(out.body.includes('leaderSessionId'), false, label);
      assert.equal(mock.calls.length, 0, label);
      mounted.state.dispose();
    }
  } finally { mock.restore(); }
});

test('authority proxy forwards only after DSH admit returns a live owner peer and keeps service token server-side', async () => {
  const mock = setFetch(async () => new Response(JSON.stringify({ sessionId: 'sess-leader', role: 'leader', initialized: true, authorizable: true, authoritySeq: 2, leaderEpoch: 2, leaderSessionId: 'sess-leader' }), { status: 200, headers: { 'content-type': 'application/json' } }));
  try {
    let seen;
    const connection = { admit: async (request) => { seen = request; return { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }; } };
    const mounted = await mountHostProxy({ panelToken: 'high-privilege-token', adminToken: 'admin-token' }, connection, true);
    const out = await invoke(mounted.routes.get('/moss-team/client/authority'), '/moss-team/client/authority?sessionId=sess-leader', { host: '127.0.0.1:3080', cookie: 'dsh-auth-session=verified' });
    assert.equal(out.status, 200);
    assert.equal(JSON.parse(out.body).authorizable, true);
    assert.equal(seen.headers.cookie, 'dsh-auth-session=verified');
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].url, 'http://moss.invalid/v1/session/sess-leader/authority');
    assert.equal(mock.calls[0].options.headers.authorization, 'Bearer high-privilege-token');
  } finally { mock.restore(); }
});

test('leader-sessions route is owner-only and lists only trusted managed leader bindings', async () => {
  const dir = tempDir();
  const bindingsFile = path.join(dir, 'bindings.json');
  fs.writeFileSync(bindingsFile, JSON.stringify({
    'sess-leader': { managed: true, teamId: 'team-a', role: 'leader' },
    'sess-member': { managed: true, teamId: 'team-a', role: 'member', memberId: 'm-1' },
    'sess-reviewer': { managed: true, teamId: 'team-a', role: 'reviewer' },
    'sess-nonteam': { managed: false },
    'sess-other-leader': { managed: true, role: 'leader', teamId: 'team-b' },
    'sess-unbound': { role: 'member', teamId: 'team-a' },
  }));
  const mock = setFetch(async () => new Response('{}', { status: 200 }));
  try {
    const denied = await mountHostProxy({ bindingsFile }, undefined, false);
    const deniedOut = await invoke(denied.routes.get('/moss-team/client/leader-sessions'), '/moss-team/client/leader-sessions', { host: '127.0.0.1:3080' });
    assert.equal(deniedOut.status, 403);
    assert.equal(deniedOut.body.includes('sess-leader'), false);
    denied.state.dispose();
    const owner = { admit: async () => ({ peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }) };
    const allowed = await mountHostProxy({ bindingsFile }, owner, true);
    const out = await invoke(allowed.routes.get('/moss-team/client/leader-sessions'), '/moss-team/client/leader-sessions', { host: '127.0.0.1:3080' });
    assert.equal(out.status, 200);
    assert.deepEqual(JSON.parse(out.body), { leaders: ['sess-leader', 'sess-other-leader'] });
    allowed.state.dispose();
    fs.writeFileSync(bindingsFile, '{broken');
    const broken = await mountHostProxy({ bindingsFile }, owner, true);
    const brokenOut = await invoke(broken.routes.get('/moss-team/client/leader-sessions'), '/moss-team/client/leader-sessions', { host: '127.0.0.1:3080' });
    assert.equal(brokenOut.status, 503);
    assert.equal(brokenOut.body.includes('sess-leader'), false);
    broken.state.dispose();
  } finally { mock.restore(); }
});

test('health proxy stays public read-only and authority route requires internal DSH admission', async () => {
  const mock = setFetch(async () => new Response(JSON.stringify({ status: 'ready', code: 'ready' }), { status: 200, headers: { 'content-type': 'application/json' } }));
  try {
    const mounted = await mountHostProxy({}, undefined, false);
    assert.equal(mounted.routes.get('/moss-team/client/health').auth, 'anonymous');
    assert.equal(mounted.routes.get('/moss-team/client/authority').auth, 'anonymous');
    assert.equal(mounted.routes.get('/moss-team/client/leader-sessions').auth, 'anonymous');
    const health = await invoke(mounted.routes.get('/moss-team/client/health'), '/moss-team/client/health', {});
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).status, 'ready');
    assert.equal(mock.calls[0].url, 'http://moss.invalid/health/ready');
    assert.equal(mock.calls[0].options.headers.authorization, undefined);
    const authority = await invoke(mounted.routes.get('/moss-team/client/authority'), '/moss-team/client/authority?sessionId=sess-leader', {});
    assert.equal(authority.status, 403);
    assert.equal(mock.calls.length, 1);
    mounted.state.dispose();
  } finally { mock.restore(); }
});
