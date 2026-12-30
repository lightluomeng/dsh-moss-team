import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HookForwarder } from '../adapter/hook-forwarder.js';
import { FailClosedError, toHarnessError } from '../adapter/errors.js';
import { MossHttpClient, MossHttpError, MossTransportError } from '../adapter/http-client.js';
import { ObservationSpool } from '../adapter/observation-spool.js';
import { attachHost, createHostPlugin } from '../adapter/host-plugin.js';
import { createFixedToolDefinitions } from '../adapter/tool-registry.js';
import { createPromptBridge } from '../adapter/prompt-bridge.js';
import { FIXED_TOOL_NAMES, LEADER_REST_TOOL_NAMES, MIGRATION_PROMPT_PREFIX } from '../adapter/constants.js';
import { createAuthorityVerifier, LeaderHealthGate } from '../client-gate-plugin.js';

class FakeHarnessError extends Error {
  constructor(message, code, options = undefined) { super(message, options); this.name = 'HarnessError'; this.code = code; }
}

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'moss-s1b-test-')); }

function response(requestId, outcome, extra = {}) {
  return { protocolVersion: '1.0', requestId, outcome, source: outcome === 'error' ? 'fail-closed' : 'orleans-authority', actions: [], effects: [], extensions: {}, ...extra };
}

class FakeClient {
  constructor(handler) { this.handler = handler; this.calls = []; }
  async decideHook(envelope, options) { this.calls.push({ envelope, options }); return this.handler(envelope, this.calls.length); }
  async observeHook(envelope, options) { this.calls.push({ envelope, options }); return this.handler(envelope, this.calls.length); }
  async postBatch(items) { this.calls.push({ items }); return this.handler(items, this.calls.length); }
  async bootstrap({ adapterInstanceId, bindings }) {
    this.calls.push({ bootstrap: true, adapterInstanceId, bindings });
    return { protocolVersion: '1.0', sessionTokens: Object.fromEntries(bindings.map((b, i) => [b.sessionId, `token-${i}`])) };
  }
  async callTool(req) { this.calls.push({ tool: req }); return this.handler(req, this.calls.length); }
}

const leaderBinding = { managed: true, teamId: 'team-a', role: 'leader' };
const memberBinding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'm-1' };

test('forwarder allow continue/warn calls next and deny maps to DSH deny without retry', async () => {
  const allowClient = new FakeClient((env) => response(env.requestId, 'continue', { reasonCode: 'allowed', authority: { authoritySeq: 5, leaderEpoch: 2 } }));
  const forwarder = new HookForwarder({ client: allowClient, now: () => 1000 });
  const decision = await forwarder.forwardPreExecute({ sessionId: 's-leader', binding: leaderBinding, toolCall: { callId: 'c1', toolName: 'dmt_summary', args: {} } });
  assert.equal(decision.kind, 'allow');
  assert.equal(decision.authority.authoritySeq, 5);
  assert.equal(allowClient.calls[0].envelope.requestId, allowClient.calls[0].envelope.idempotencyKey);
  assert.equal(allowClient.calls[0].envelope.session.trustedTeamBinding.teamId, 'team-a');

  const denyClient = new FakeClient((env) => response(env.requestId, 'deny', { reasonCode: 'forbidden', messageCode: 'ROLE_FORBIDDEN', authority: { authoritySeq: 5, leaderEpoch: 2 } }));
  const denyForwarder = new HookForwarder({ client: denyClient, now: () => 1000 });
  const denied = await denyForwarder.forwardPreExecute({ sessionId: 's-member', binding: memberBinding, toolCall: { callId: 'c2', toolName: 'dmt_archive', args: {} } });
  assert.equal(denied.kind, 'deny');
  assert.equal(denied.reason, 'forbidden');
  assert.deepEqual(denied.info, { name: 'MOSS_TEAM_POLICY', code: 'ROLE_FORBIDDEN' });
  assert.equal(denyClient.calls.length, 1);
});

test('forwarder retries retryable 200 error once with same requestId then throws fail-closed', async () => {
  const client = new FakeClient((env, n) => response(env.requestId, 'error', { reasonCode: 'authority_unavailable', error: { kind: 'non-policy-error', code: 'authority_unavailable', retryable: true } }));
  const forwarder = new HookForwarder({ client, now: () => 1000, defaultBudgetMs: 1000 });
  await assert.rejects(() => forwarder.forwardPreExecute({ sessionId: 's-leader', binding: leaderBinding, toolCall: { callId: 'c1', toolName: 'dmt_summary' }, budgetMs: 1000 }), (e) => {
    assert.equal(e instanceof FailClosedError, true);
    assert.equal(e.code, 'authority_unavailable');
    assert.equal(e.nonPolicy, true);
    return true;
  });
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[0].envelope.requestId, client.calls[1].envelope.requestId);
  assert.equal(client.calls[0].envelope.idempotencyKey, client.calls[1].envelope.idempotencyKey);
});

test('forwarder denies never retry and transport failures/timeouts become non-policy errors', async () => {
  const denyClient = new FakeClient((env) => response(env.requestId, 'deny', { reasonCode: 'forbidden', messageCode: 'ROLE_FORBIDDEN' }));
  const downClient = new FakeClient(() => { throw new MossTransportError('network', 'down'); });
  await assert.rejects(() => new HookForwarder({ client: downClient, now: () => 1000 }).forwardPreExecute({ sessionId: 's', binding: leaderBinding, toolCall: { callId: 'c', toolName: 'bash' } }), (e) => e.code === 'authority_unreachable' && e.retryable === true);

  const timeoutClient = new FakeClient(() => { throw new MossTransportError('timeout', 'timeout'); });
  const f2 = new HookForwarder({ client: timeoutClient, now: (() => { let t = 0; return () => { t += 100; return t; }; })() });
  await assert.rejects(() => f2.forwardPreExecute({ sessionId: 's', binding: leaderBinding, toolCall: { callId: 'c', toolName: 'bash' }, budgetMs: 1000 }), (e) => e.code === 'authority_timeout' && e.retryable === true && e.nonPolicy === true);

  const deny = await new HookForwarder({ client: denyClient, now: () => 1000 }).forwardPreExecute({ sessionId: 's', binding: leaderBinding, toolCall: { callId: 'c', toolName: 'bash' } });
  assert.equal(deny.kind, 'deny');
  assert.equal(denyClient.calls.length, 1);
});

test('forwarder rejects malformed, unknown outcome, invalid deny and prompt on pre-execute', async () => {
  const cases = [
    { name: 'unknown outcome', body: (rid) => ({ ...response(rid, 'continue'), outcome: 'maybe' }) },
    { name: 'missing arrays', body: (rid) => { const b = response(rid, 'continue'); delete b.actions; return b; } },
    { name: 'deny wrong source', body: (rid) => ({ ...response(rid, 'deny', { reasonCode: 'x' }), source: 'fail-closed' }) },
    { name: 'deny with actions', body: (rid) => response(rid, 'deny', { reasonCode: 'x', actions: [{ kind: 'injectContext' }] }) },
    { name: 'prompt on pre-execute', body: (rid) => ({ ...response(rid, 'prompt'), prompt: { messages: [] } }) },
    { name: 'requestId mismatch', body: () => response('other', 'continue') },
  ];
  for (const c of cases) {
    const client = new FakeClient((env) => c.body(env.requestId));
    const f = new HookForwarder({ client, now: () => 1000 });
    await assert.rejects(() => f.forwardPreExecute({ sessionId: 's', binding: leaderBinding, toolCall: { callId: 'c', toolName: 'bash' } }), (e) => e instanceof FailClosedError && e.code !== 'deny' && e.code !== 'continue', c.name);
    assert.equal(client.calls.length, 1, c.name);
  }
});

test('binding: explicit unmanaged passthrough; missing or invalid binding fail-closed', async () => {
  const client = new FakeClient((env) => response(env.requestId, 'continue'));
  const f = new HookForwarder({ client, now: () => 1000 });
  const passthrough = await f.forwardPreExecute({ sessionId: 'normal', binding: { managed: false }, toolCall: { callId: 'c', toolName: 'bash' } });
  assert.equal(passthrough.kind, 'passthrough');
  assert.equal(client.calls.length, 0);
  await assert.rejects(() => f.forwardPreExecute({ sessionId: 's', binding: undefined, toolCall: { callId: 'c', toolName: 'bash' } }), (e) => e instanceof FailClosedError && e.retryable === false);
  await assert.rejects(() => f.forwardPreExecute({ sessionId: 's', binding: { managed: true }, toolCall: { callId: 'c', toolName: 'bash' } }), (e) => e instanceof FailClosedError);
  assert.equal(client.calls.length, 0);
});

test('host pre-execute: deny returns DSH deny and does not execute next; error throws HarnessError and next not run', async () => {
  const handlers = new Map();
  const fakeCtx = {
    on(event, listener) { handlers.set(event, listener); return () => {}; },
    tools: { register(def) { (this.defs ??= []).push(def); return () => {}; } },
  };
  const allowClient = new FakeClient((env) => response(env.requestId, 'continue'));
  const stateAllow = await attachHost(fakeCtx, {
    client: allowClient, HarnessErrorCtor: FakeHarnessError, forwardHooks: false,
    resolveBinding: async () => leaderBinding, spoolPath: path.join(tempDir(), 'spool.jsonl'),
  });
  assert.equal(stateAllow.toolDefinitions.length, 37);
  assert.deepEqual(stateAllow.toolDefinitions.map(d => d.name), [...FIXED_TOOL_NAMES, 'dmt_sync_team_timer', ...LEADER_REST_TOOL_NAMES]);
  let nextCalls = 0;
  const allowCtx = await attachHost({ ...fakeCtx, tools: undefined, on(event, listener) { handlers.set(event, listener); return () => {}; } }, {
    client: allowClient, HarnessErrorCtor: FakeHarnessError, registerTools: false, spoolPath: path.join(tempDir(), 'spool.jsonl'),
    resolveBinding: async () => leaderBinding,
  });
  const allowResult = await handlers.get('tools/pre-execute')({ callId: 'c1', name: 'bash', arguments: {}, agent: { session: { id: 's-leader' } } }, async () => { nextCalls += 1; return { kind: 'allow' }; });
  assert.deepEqual(allowResult, { kind: 'allow' });
  assert.equal(nextCalls, 1);
  assert.equal(allowClient.calls[0].tool, undefined);
  assert.equal(allowClient.calls[0].envelope.toolCall.toolName, 'bash');

  const denyHandlers = new Map();
  const denyCtx = { on(e, l) { denyHandlers.set(e, l); return () => {}; } };
  const denyClient = new FakeClient((env) => response(env.requestId, 'deny', { reasonCode: 'forbidden', messageCode: 'ROLE_FORBIDDEN' }));
  await attachHost(denyCtx, { client: denyClient, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, spoolPath: path.join(tempDir(), 's.jsonl'), resolveBinding: async () => memberBinding });
  let deniedNext = 0;
  const denyDecision = await denyHandlers.get('tools/pre-execute')({ callId: 'c2', name: 'dmt_archive', arguments: {}, agent: { session: { id: 's-member' } } }, async () => { deniedNext += 1; return { kind: 'allow' }; });
  assert.equal(denyDecision.kind, 'deny');
  assert.equal(denyDecision.reason, 'forbidden');
  assert.equal(denyDecision.info.code, 'ROLE_FORBIDDEN');
  assert.equal(deniedNext, 0);

  const errHandlers = new Map();
  const errCtx = { on(e, l) { errHandlers.set(e, l); return () => {}; } };
  const errClient = new FakeClient(() => { throw new MossTransportError('network', 'down'); });
  await attachHost(errCtx, { client: errClient, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, spoolPath: path.join(tempDir(), 's.jsonl'), resolveBinding: async () => leaderBinding, budgetMs: 1 });
  let errorNext = 0;
  await assert.rejects(() => errHandlers.get('tools/pre-execute')({ callId: 'c3', name: 'bash', arguments: {}, signal: undefined, agent: { session: { id: 's-leader' } } }, async () => { errorNext += 1; return { kind: 'allow' }; }), (e) => {
    assert.equal(e instanceof FakeHarnessError, true);
    assert.equal(e.code, 'MOSS_AUTHORITY_UNAVAILABLE');
    assert.equal(e.message.includes('policy'), false);
    return true;
  });
  assert.equal(errorNext, 0);
  assert.equal(FIXED_TOOL_NAMES.length, 33);
});

test('unmanaged passthrough and post/pre-step failures never block original flow', async () => {
  const handlers = new Map();
  const ctx = { on(e, l) { handlers.set(e, l); return () => {}; } };
  const client = new FakeClient(() => { throw new MossTransportError('network', 'down'); });
  await attachHost(ctx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, spoolPath: path.join(tempDir(), 's.jsonl'), budgetMs: 1, resolveBinding: async () => ({ managed: false }) });
  let next = 0;
  const r = await handlers.get('tools/pre-execute')({ callId: 'c', name: 'bash', arguments: {}, agent: { session: { id: 'normal' } } }, async () => { next += 1; return { kind: 'allow' }; });
  assert.deepEqual(r, { kind: 'allow' });
  assert.equal(next, 1);
  assert.equal(client.calls.length, 0);

  const h2 = new Map();
  await attachHost({ on(e, l) { h2.set(e, l); return () => {}; } }, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, spoolPath: path.join(tempDir(), 's.jsonl'), budgetMs: 1, resolveBinding: async () => leaderBinding });
  let postNext = 0;
  await h2.get('tools/post-execute')({ callId: 'c', name: 'bash', arguments: {}, agent: { session: { id: 's' } } }, { ok: true }, async () => { postNext += 1; return { kind: 'accept' }; });
  assert.equal(postNext, 1);
  let stepNext = 0;
  await h2.get('agent/pre-step')({ agent: { session: { id: 's' } } }, async () => { stepNext += 1; return { kind: 'continue' }; });
  assert.equal(stepNext, 1);
});

test('fixed tools use HTTP with trusted binding, never model args as identity', async () => {
  const seen = [];
  const client = new FakeClient((req) => { seen.push(req); return { ok: true, result: { ok: true, data: {} } }; });
  const defs = createFixedToolDefinitions({
    executeTool: async (name, args, exec) => {
      const toolExecutor = createFixedToolExecutorForTest(client, exec);
      return toolExecutor(name, args, exec);
    },
  });
  function createFixedToolExecutorForTest(c, exec) {
    return async (toolName, args) => {
      assert.equal(exec.agent.session.id, 's-leader');
      return c.callTool({ sessionId: exec.agent.session.id, teamId: 'team-a', toolName, arguments: args, sessionToken: 'sess-token', signal: exec.signal });
    };
  }
  const result = await defs.find(d => d.name === 'dmt_summary').execute({ sessionId: 'forged-session', teamId: 'forged-team' }, { agent: { session: { id: 's-leader' } } });
  assert.equal(result.ok, true);
  assert.equal(seen[0].sessionId, 's-leader');
  assert.equal(seen[0].teamId, 'team-a');
  assert.equal(seen[0].arguments.sessionId, 'forged-session');

  const ctx = { tools: { register() { return () => {}; } } };
  const state = await attachHost(ctx, { client, HarnessErrorCtor: FakeHarnessError, forwardHooks: false, spoolPath: path.join(tempDir(), 's.jsonl'), resolveBinding: async () => memberBinding, autoBootstrap: true, bindings: [{ sessionId: 's-member', teamId: 'team-a', role: 'member', memberId: 'm-1' }], adapterInstanceId: 'a1' });
  const summary = await state.toolExecutor('dmt_summary', {}, { agent: { session: { id: 's-member' } } });
  assert.equal(summary.ok, true);
  const last = seen.at(-1);
  assert.equal(last.sessionToken, 'token-0');
  assert.equal(last.teamId, 'team-a');
  assert.equal(state.sessionTokens.get('s-member'), 'token-0');
});

test('prompt bridge sends ordinary user message with explicit prefix and stable requestId', async () => {
  const calls = [];
  const ctx = { sessionController: { async prompt(request, signal) { calls.push({ request, signal }); return { accepted: true }; } } };
  const bridge = createPromptBridge(ctx);
  await assert.rejects(() => bridge.sendConfirmedMigrationPrompt({ leaderSessionId: 'leader-1', deliveryId: 'd-1', text: 'hello' }), /confirmation/);
  await assert.rejects(() => bridge.sendConfirmedMigrationPrompt({ confirmed: true, leaderSessionId: 'leader-1', deliveryId: 'd-steer', text: 'hello', mode: 'steer' }), /queue mode/);
  assert.equal(calls.length, 0);
  const r1 = await bridge.sendConfirmedMigrationPrompt({ confirmed: true, leaderSessionId: 'leader-1', deliveryId: 'd-1', text: '迁移提示正文', clientTimeZone: 'Asia/Shanghai' });
  const r2 = await bridge.sendConfirmedMigrationPrompt({ confirmed: true, leaderSessionId: 'leader-1', deliveryId: 'd-1', text: '迁移提示正文' });
  assert.equal(r1.accepted, true);
  assert.equal(r1.sourceKind, 'user');
  assert.equal(r1.requestId, 'moss-prompt:d-1');
  assert.equal(r2.requestId, r1.requestId);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].request.mode, 'queue');
  assert.equal(calls[0].request.sessionId, 'leader-1');
  assert.equal(calls[0].request.content[0].type, 'text');
  assert.equal(calls[0].request.content[0].text, `${MIGRATION_PROMPT_PREFIX}迁移提示正文`);
  assert.equal(calls[0].request.clientTimeZone, 'Asia/Shanghai');
await assert.rejects(() => createPromptBridge({}).sendConfirmedMigrationPrompt({ confirmed: true, leaderSessionId: 'x', deliveryId: 'd', text: 'x' }), /unavailable/);
});

test('prompt bridge prefers injected ctx.get sessionController when direct property access is forbidden', async () => {
  const calls = [];
  const controller = { async prompt(request) { calls.push(request); return { accepted: true }; } };
  const ctx = {
    get(name) { if (name === 'sessionController') return controller; return undefined; },
    get sessionController() { throw new Error('cannot get property "sessionController" without inject'); },
  };
  const bridge = createPromptBridge(ctx);
  const result = await bridge.sendConfirmedMigrationPrompt({ confirmed: true, leaderSessionId: 'leader-1', deliveryId: 'd-get', text: '迁移提示正文' });
  assert.equal(result.accepted, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, 'leader-1');
  assert.equal(calls[0].mode, 'queue');
});

test('observation spool persists retries, dedupes ack and never gates admission', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'spool.jsonl');
  let fail = true;
  let sent = [];
  const client = {
    async postBatch(items) {
      sent.push(items);
      if (fail) throw Object.assign(new Error('down'), { code: 'down' });
      return { results: items.map(it => ({ eventId: it.requestId, status: it.requestId === 'evt-2' ? 'duplicate' : 'accepted' })) };
    },
  };
  let t = 1000;
  const spool = new ObservationSpool({ filePath: file, client, now: () => t, retryBaseMs: 100, retryMaxMs: 1000 });
  spool.enqueue({ requestId: 'evt-1', hookName: 'session/event' });
  spool.enqueue({ requestId: 'evt-2', hookName: 'turn/end' });
  await spool.drain();
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2);
  const first = await spool.flush();
  assert.equal(first.acked, 0);
  assert.equal(spool.entries.length, 2);
  assert.equal(spool.stats.failedFlushes, 1);
  assert.equal(spool.warnings.length > 0, true);
  fail = false;
  t = 5000;
  const second = await spool.flush();
  assert.equal(second.acked, 2);
  assert.equal(spool.entries.length, 0);
  assert.equal(spool.stats.acked, 1);
  assert.equal(spool.stats.duplicate, 1);
  const reloaded = new ObservationSpool({ filePath: file, client, now: () => t });
  assert.equal(reloaded.entries.length, 0);
  assert.equal(sent.length, 2);
});

test('client gate blocks leader on failure, revalidates authority, unblocks only after stable successes', async () => {
  const states = new Map();
  const blocks = {
    set(sessionId, value) { if (value === undefined) states.delete(sessionId); else states.set(sessionId, value); },
    storeFor(sessionId) { return states.get(sessionId); },
  };
  let healthOk = false;
  let authorityOk = false;
  const healthGate = { ok: false };
  const fetchImpl = async (url) => {
    assert.match(url, /\/health\/ready$/);
    return { status: healthGate.ok ? 200 : 503, async json() { return healthGate.ok ? { status: 'ready' } : { status: 'unhealthy', code: 'dependency_failed' }; } };
  };
  const gate = new LeaderHealthGate({
    sessionId: 'leader-1', healthUrl: 'http://127.0.0.1:39410/health/ready', fetchImpl, blocks,
    verifyAuthority: async () => authorityOk ? { ok: true } : { ok: false, code: 'authority_unbound' },
    stableSuccesses: 2, failureIntervalMs: 10, maxBackoffMs: 80, intervalMs: 20, now: () => 1000, setTimeoutImpl: () => ({ unref() {} }), clearTimeoutImpl: () => {},
  });
  await gate.checkNow();
  assert.equal(gate.blocked, true);
  assert.match(states.get('leader-1').reason, /已暂停 leader 输入/);
  assert.equal(states.has('other-session'), false);
  healthGate.ok = true;
  authorityOk = false;
  await gate.checkNow();
  assert.equal(gate.blocked, true);
  assert.equal(states.has('leader-1'), true);
  authorityOk = true;
  await gate.checkNow();
  assert.equal(gate.blocked, true);
  assert.equal(gate.consecutiveSuccesses, 1);
  assert.equal(states.has('leader-1'), true);
  await gate.checkNow();
  assert.equal(gate.blocked, false);
  assert.equal(states.has('leader-1'), false);
  healthGate.ok = false;
  await gate.checkNow();
  assert.equal(gate.blocked, true);
  gate.stop();
  assert.equal(states.has('leader-1'), false);
});

test('authority verifier requires initialized authorizable snapshot and matching binding', async () => {
  const good = { authorizable: true, initialized: true, authoritySeq: 3, leaderEpoch: 2, leaderSessionId: 'leader-1', teamId: 'team-a', role: 'leader', sessionId: 'leader-1' };
  let body = good;
  let status = 200;
  const fetchImpl = async () => ({ status, async json() { return body; } });
  const verify = createAuthorityVerifier({ baseUrl: 'http://127.0.0.1:1', sessionId: 'leader-1', token: 't', fetchImpl, expectedTeamId: 'team-a', expectedRole: 'leader', expectedLeaderSessionId: 'leader-1' });
  assert.equal((await verify()).ok, true);
  for (const bad of [
    { ...good, authorizable: false }, { ...good, initialized: false }, { ...good, authoritySeq: 0 }, { ...good, leaderEpoch: 0 },
    { ...good, leaderSessionId: '' }, { ...good, teamId: 'team-b' }, { ...good, role: 'member' }, { ...good, sessionId: 'other' },
  ]) {
    body = bad;
    assert.equal((await verify()).ok, false, JSON.stringify(bad));
  }
  body = good; status = 503;
  assert.equal((await verify()).ok, false);
});

test('FailClosedError converts to HarnessError-compatible error', () => {
  const e = toHarnessError(new FailClosedError('authority_timeout', 'timeout'), FakeHarnessError);
  assert.equal(e instanceof FakeHarnessError, true);
  assert.equal(e.code, 'MOSS_AUTHORITY_TIMEOUT');
  const fallback = toHarnessError(new FailClosedError('health_not_ready', 'not ready'));
  assert.equal(fallback.name, 'HarnessError');
  assert.equal(fallback.code, 'MOSS_HEALTH_NOT_READY');
});

test('response actions/extensions cannot smuggle unknown action or non-namespaced extension', async () => {
  for (const bad of [
    (rid) => response(rid, 'continue', { actions: [{ kind: 'allowTool' }] }),
    (rid) => response(rid, 'continue', { extensions: { override: true } }),
    (rid) => ({ ...response(rid, 'continue'), source: 'fail-closed' }),
    (rid) => ({ protocolVersion: '1.0', requestId: rid, outcome: 'warn', reasonCode: 'accepted', actions: [], effects: [], extensions: {} }),
  ]) {
    const client = new FakeClient(env => bad(env.requestId));
    await assert.rejects(() => new HookForwarder({ client, now: () => 1000 }).forwardPreExecute({ sessionId: 's', binding: leaderBinding, toolCall: { callId: 'c', toolName: 'bash' } }), (e) => e instanceof FailClosedError && e.code === 'authority_unknown');
  }
});

test('parallel adapter listener calls are independently forwarded; deny only blocks its call', async () => {
  const handlers = new Map();
  const ctx = { on(e, l) { handlers.set(e, l); return () => {}; } };
  const seen = [];
  const client = new FakeClient((env) => {
    seen.push({ session: env.session.sessionId, tool: env.toolCall.toolName, seq: env.seq, requestId: env.requestId });
    if (env.session.sessionId === 'sess-member' && env.toolCall.toolName === 'dmt_archive') {
      return response(env.requestId, 'deny', { reasonCode: 'forbidden', messageCode: 'ROLE_FORBIDDEN' });
    }
    return response(env.requestId, 'continue');
  });
  const bindings = {
    'sess-leader': { managed: true, teamId: 'team-a', role: 'leader' },
    'sess-member': { managed: true, teamId: 'team-a', role: 'member' },
  };
  await attachHost(ctx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, spoolPath: path.join(tempDir(), 's.jsonl'), resolveBinding: async sid => bindings[sid] });
  const nexts = [];
  const calls = [
    ['sess-leader', 'bash'], ['sess-leader', 'edit'], ['sess-member', 'dmt_summary'], ['sess-member', 'dmt_archive'],
  ];
  const results = await Promise.all(calls.map(([sid, tool], i) => handlers.get('tools/pre-execute')({
    callId: `parallel-${i}`, name: tool, arguments: {}, agent: { session: { id: sid } },
  }, async () => { nexts.push(`${sid}:${tool}`); return { kind: 'allow' }; })));
  assert.equal(seen.length, 4);
  assert.equal(nexts.length, 3);
  assert.equal(nexts.includes('sess-member:dmt_archive'), false);
  assert.equal(results.filter(r => r.kind === 'deny').length, 1);
  assert.equal(new Set(seen.map(x => x.requestId)).size, 4);
  assert.deepEqual(seen.filter(x => x.session === 'sess-member').map(x => x.seq).sort(), [1, 2]);
});

test('observation ack is never an allow and unknown-session rejection is not spoolable', async () => {
  const ackClient = new FakeClient((env) => ({ protocolVersion: '1.0', requestId: env.requestId, outcome: 'warn', reasonCode: 'accepted', actions: [], effects: [], extensions: {} }));
  const ack = await new HookForwarder({ client: ackClient, now: () => 1000 }).forwardObservation('session/event', { sessionId: 'sess-leader', binding: leaderBinding, eventId: 'evt-1' });
  assert.equal(ack.kind, 'ack');
  assert.notEqual(ack.response.outcome, 'continue');
  assert.equal(ack.response.source, undefined);
  const rejectedClient = new FakeClient(() => { throw new MossHttpError(409, { error: { code: 'unknown_session', retryable: false } }, new Headers()); });
  const rejected = await new HookForwarder({ client: rejectedClient, now: () => 1000 }).forwardObservation('session/event', { sessionId: 'sess-ghost', binding: leaderBinding, eventId: 'evt-2' });
  assert.equal(rejected.kind, 'rejected');
  assert.equal(rejected.error.code, 'authority_unavailable');
  const downClient = new FakeClient(() => { throw new MossTransportError('network', 'down'); });
  const spoolable = await new HookForwarder({ client: downClient, now: () => 1000 }).forwardObservation('session/event', { sessionId: 'sess-leader', binding: leaderBinding, eventId: 'evt-3' });
  assert.equal(spoolable.kind, 'retry');
});
