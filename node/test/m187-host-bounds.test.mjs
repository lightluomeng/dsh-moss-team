import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ObservationDispatcher } from '../adapter/observation-spool.js';
import { HookForwarder } from '../adapter/hook-forwarder.js';
import { MossTransportError } from '../adapter/http-client.js';
import { attachHost } from '../adapter/host-plugin.js';
import { createLeaderModeSurface } from '../adapter/leader-mode-policy.js';

function response(requestId, outcome = 'continue') {
  return { protocolVersion: '1.0', requestId, outcome, source: 'orleans-authority', actions: [], effects: [], extensions: {} };
}

function makeBus() {
  const listeners = new Map();
  return {
    ctx: {
      tools: undefined,
      on(event, listener) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {
          const index = list.indexOf(listener);
          if (index >= 0) list.splice(index, 1);
        };
      },
    },
    async emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) await listener(...args);
    },
  };
}

function tempSpool(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m187-'));
  return { root, file: path.join(root, name) };
}

function commanderAuthority(sessionId) {
  return {
    sessionId, teamId: 'team-a', role: 'leader', authorizable: true, code: 'authorizable',
    leaderMode: 'commander', leaderModeValid: true, leaderModeRevision: 1, toolPolicyRevision: 1, leaderEpoch: 1,
    commanderWhitelist: ['dmt_*', 'tdb_recall'], heroToolBlacklist: [], visibleFixedTools: ['dmt_list', 'dmt_create'],
  };
}

function waitFor(predicate, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timed out waiting for test condition'));
      }
    }, 2);
  });
}

async function settle(rounds = 5) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('m187 observation dispatcher bounds concurrency and queue, counts drops, and aborts pending work on dispose', async () => {
  const started = [];
  const drops = [];
  const dispatcher = new ObservationDispatcher({ maxConcurrency: 2, maxPending: 3, onDrop: (key, pending) => drops.push({ key, pending }) });
  const accepted = [];
  for (let i = 0; i < 6; i += 1) {
    accepted.push(dispatcher.enqueue(`s\nh${i}`, (signal) => new Promise((resolve, reject) => {
      started.push({ i, signal, resolve, reject });
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })));
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(accepted, [true, true, true, false, false, false]);
  assert.equal(started.length, 2);
  assert.equal(dispatcher.diagnostics().active, 2);
  assert.equal(dispatcher.diagnostics().queued, 1);
  assert.equal(dispatcher.diagnostics().dropped, 3);
  assert.equal(dispatcher.diagnostics().peakActive, 2);
  assert.equal(dispatcher.diagnostics().peakPending, 3);
  assert.equal(drops.length, 3);
  assert.ok(drops.every((item) => item.pending === 3));
  started[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started.length, 3);
  assert.equal(dispatcher.diagnostics().pending, 2);
  started[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  started[2].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  const final = dispatcher.diagnostics();
  assert.equal(final.completed, 3);
  assert.equal(final.active, 0);
  assert.equal(final.queued, 0);

  const activeTasks = [];
  const bounded = new ObservationDispatcher({ maxConcurrency: 1, maxPending: 4 });
  for (let i = 0; i < 4; i += 1) {
    bounded.enqueue(`session-a\nhook${i}`, (signal) => new Promise((resolve, reject) => {
      activeTasks.push({ signal, resolve, reject });
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(activeTasks.length, 1);
  bounded.cancelSession('session-b');
  assert.equal(bounded.diagnostics().queued, 3);
  bounded.dispose();
  assert.equal(bounded.diagnostics().queued, 0);
  assert.equal(bounded.diagnostics().cancelled, 4);
  assert.ok(activeTasks[0].signal.aborted);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bounded.diagnostics().active, 0);
  assert.equal(bounded.diagnostics().completed, 0);
  assert.equal(bounded.diagnostics().failed, 0);
  assert.equal(bounded.enqueue('session-c\nhook', async () => {}), false);

  const failures = [];
  const accounting = new ObservationDispatcher({ maxConcurrency: 1, onError: (error, key) => failures.push(`${key}:${error.message}`) });
  assert.equal(accounting.enqueue('s\nbad', async () => { throw new Error('boom'); }), true);
  assert.equal(accounting.enqueue('s\nok', async () => {}), true);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const accounted = accounting.diagnostics();
  assert.equal(accounted.started, 2);
  assert.equal(accounted.completed, 1);
  assert.equal(accounted.failed, 1);
  assert.equal(accounted.cancelled, 0);
  assert.equal(accounted.pending, 0);
  assert.deepEqual(failures, ['s\nbad:boom']);

  const scopedTasks = [];
  const scoped = new ObservationDispatcher({ maxConcurrency: 1, maxPending: 4 });
  for (let i = 0; i < 3; i += 1) {
    scoped.enqueue(`session-a\nhook${i}`, (signal) => new Promise((resolve, reject) => {
      scopedTasks.push({ signal, resolve, reject });
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
  }
  scoped.enqueue('session-b\nhook', async () => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scoped.diagnostics().active, 1);
  assert.equal(scoped.diagnostics().queued, 3);
  assert.equal(scoped.cancelSession('session-a'), 2);
  assert.equal(scoped.diagnostics().cancelled, 3);
  assert.equal(scoped.diagnostics().queued, 1);
  assert.equal(scopedTasks[0].signal.aborted, true);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const scopedFinal = scoped.diagnostics();
  assert.equal(scopedFinal.active, 0);
  assert.equal(scopedFinal.pending, 0);
  assert.equal(scopedFinal.completed, 1);
  assert.equal(scopedFinal.failed, 0);
  assert.equal(scopedFinal.cancelled, 3);
});

test('m187 session lifecycle releases tracked agents, session tokens, sequence state and clears on dispose', async () => {
  const { root, file } = tempSpool('spool.jsonl');
  const bus = makeBus();
  const bindings = {
    's-1': { managed: true, teamId: 'team-a', role: 'leader' },
    's-2': { managed: true, teamId: 'team-a', role: 'leader' },
    's-3': { managed: true, teamId: 'team-a', role: 'leader' },
  };
  const client = {
    async decideHook(envelope) { return response(envelope.requestId); },
    async observeHook(envelope) { return response(envelope.requestId); },
    async authorityStatus(sessionId) {
      return { sessionId, teamId: 'team-a', role: 'leader', authorizable: true, leaderMode: 'normal', leaderModeValid: true };
    },
    async bootstrap({ bindings: rows }) {
      return { protocolVersion: '1.0', sessionTokens: Object.fromEntries(rows.map((row, i) => [row.sessionId, `token-${i}`])) };
    },
  };
  const state = await attachHost(bus.ctx, {
    client, registerTools: false, forwardHooks: true, spoolPath: file,
    autoBootstrap: true, bindings: Object.values(bindings).map((b, i) => ({ ...b, sessionId: Object.keys(bindings)[i] })),
    resolveBinding: async (sessionId) => bindings[sessionId], adapterInstanceId: 'm187-test',
    sessionTokenMaxEntries: 2, toolsChangeSyncThrottleMs: 1000,
  });
  try {
    assert.equal(state.sessionTokens.size, 2);
    assert.deepEqual([...state.sessionTokens.keys()], ['s-2', 's-3']);
    const agents = Object.fromEntries(Object.keys(bindings).map((sid) => [sid, { session: { id: sid }, ctx: {} }]));
    for (const sid of ['s-1', 's-2', 's-3']) {
      const result = await bus.emit('tools/pre-execute', { callId: `call-${sid}`, name: 'dmt_summary', arguments: {}, agent: agents[sid] }, async () => ({ kind: 'allow' }));
      assert.equal(result, undefined);
    }
    assert.equal(state.trackedAgentsCount, 3);
    assert.equal(state.forwarder._seq.size, 3);
    assert.ok(state.forwarder._seq.get('s-2') >= 1);
    await bus.emit('agent/disposed', { agent: agents['s-2'] });
    assert.equal(state.trackedAgentsCount, 2);
    assert.equal(state.sessionTokens.has('s-2'), false);
    assert.equal(state.sessionTokens.has('s-3'), true);
    assert.equal(state.forwarder._seq.has('s-2'), false);
    assert.equal(state.forwarder._seq.has('s-3'), true);
    await state.dispose();
    assert.equal(state.trackedAgentsCount, 0);
    assert.equal(state.sessionTokens.size, 0);
    assert.equal(state.forwarder._seq.size, 0);
    assert.equal(state.observationDiagnostics().disposed, true);
    assert.equal(state.leaderSurfaceSync().disposed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m187 host observation forwarding is bounded while local hook completion remains non-blocking', async () => {
  const { root, file } = tempSpool('spool.jsonl');
  const bus = makeBus();
  const calls = [];
  let decideCalls = 0;
  const client = {
    async decideHook(envelope) { decideCalls += 1; return response(envelope.requestId); },
    observeHook(_envelope, options = {}) {
      return new Promise((resolve, reject) => {
        const record = { resolve, reject, signal: options.signal, aborted: false };
        calls.push(record);
        options.signal?.addEventListener('abort', () => { record.aborted = true; reject(Object.assign(new Error('aborted'), { code: 'cancelled' })); }, { once: true });
      });
    },
  };
  const state = await attachHost(bus.ctx, {
    client, registerTools: false, forwardHooks: true, leaderModePolicy: false, spoolPath: file,
    observationMaxConcurrency: 2, observationMaxPending: 3, resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }),
  });
  try {
    for (let i = 0; i < 10; i += 1) {
      const startedAt = Date.now();
      await bus.emit('turn/start', { session: { id: 's-obs' }, agent: { session: { id: 's-obs' } } });
      assert.ok(Date.now() - startedAt < 100);
    }
    await new Promise((resolve) => setImmediate(resolve));
    const diagnostics = state.observationDiagnostics();
    assert.equal(decideCalls, 0);
    assert.equal(state.stats.observation, 10);
    assert.equal(state.stats.observationDropped, 7);
    assert.equal(calls.length, 2);
    assert.equal(diagnostics.active, 2);
    assert.equal(diagnostics.queued, 1);
    assert.equal(diagnostics.pending, 3);
    assert.equal(diagnostics.peakActive, 2);
    assert.equal(diagnostics.peakPending, 3);
    assert.equal(diagnostics.dropped, 7);
    assert.equal(state.warnings.filter((warning) => warning.code === 'observation_backpressure').length, 1);
    calls[0].resolve({});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 3);
    assert.equal(state.observationDiagnostics().active, 2);
    await state.dispose();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.observationDiagnostics().disposed, true);
    assert.equal(state.observationDiagnostics().pending, 0);
    assert.equal(state.observationDiagnostics().completed, 1);
    assert.equal(state.observationDiagnostics().failed, 0);
    assert.equal(state.observationDiagnostics().cancelled, 2);
    assert.ok(calls.filter((call) => call.aborted).length >= 1);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m187 tools/change leader surface sync is coalesced, throttled, skips disposed sessions, and clears its timer', async () => {
  const { root, file } = tempSpool('spool.jsonl');
  const bus = makeBus();
  let authorityCalls = 0;
  const client = {
    async decideHook(envelope) { return response(envelope.requestId); },
    async observeHook(envelope) { return response(envelope.requestId); },
    async authorityStatus(sessionId) {
      authorityCalls += 1;
      return { sessionId, teamId: 'team-a', role: 'leader', authorizable: true, leaderMode: 'normal', leaderModeValid: true };
    },
  };
  const bindings = {
    's-a': { managed: true, teamId: 'team-a', role: 'leader' },
    's-b': { managed: true, teamId: 'team-a', role: 'leader' },
    's-c': { managed: true, teamId: 'team-a', role: 'leader' },
  };
  const state = await attachHost(bus.ctx, {
    client, registerTools: false, forwardHooks: true, spoolPath: file,
    resolveBinding: async (sessionId) => bindings[sessionId], toolsChangeSyncThrottleMs: 20,
  });
  try {
    const agents = Object.fromEntries(Object.keys(bindings).map((sid) => [sid, { session: { id: sid }, ctx: {} }]));
    for (const sid of Object.keys(bindings)) {
      await bus.emit('tools/pre-execute', { callId: `call-${sid}`, name: 'dmt_summary', arguments: {}, agent: agents[sid] }, async () => ({ kind: 'allow' }));
    }
    assert.equal(state.trackedAgentsCount, 3);
    const baseline = authorityCalls;
    for (let i = 0; i < 10; i += 1) await bus.emit('tools/change', {});
    assert.equal(state.leaderSurfaceSync().sweeps, 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(authorityCalls - baseline, 3);
    let sync = state.leaderSurfaceSync();
    assert.equal(sync.sweeps, 1);
    assert.equal(sync.requested, 10);
    assert.equal(sync.coalesced, 9);
    assert.equal(sync.inFlight, false);
    assert.equal(sync.failed, 0);
    const beforeStale = authorityCalls;
    for (let i = 0; i < 6; i += 1) await bus.emit('tools/change', {});
    await bus.emit('agent/disposed', { agent: agents['s-a'] });
    await bus.emit('agent/disposed', { agent: agents['s-b'] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(authorityCalls - beforeStale, 1);
    assert.equal(state.trackedAgentsCount, 1);
    sync = state.leaderSurfaceSync();
    assert.equal(sync.sweeps, 2);
    assert.equal(sync.requested, 16);
    assert.equal(sync.coalesced, 14);
    for (let i = 0; i < 4; i += 1) await bus.emit('tools/change', {});
    await state.dispose();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(state.leaderSurfaceSync().sweeps, 2);
    assert.equal(state.leaderSurfaceSync().timer, null);
    assert.equal(state.leaderSurfaceSync().disposed, true);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m187 hook retry uses bounded jittered exponential backoff without extra attempts and cancels wait on abort', async () => {
  const calls = [];
  const sleeps = [];
  const retrying = {
    async decideHook(envelope) {
      calls.push(envelope.requestId);
      if (calls.length < 4) return { ...response(envelope.requestId, 'error'), error: { code: 'authority_unavailable', retryable: true } };
      return response(envelope.requestId);
    },
  };
  const forwarder = new HookForwarder({ client: retrying, now: () => 1000, maxAttempts: 4, retryBaseMs: 20, retryMaxMs: 30, random: () => 0.5, sleep: async (ms) => { sleeps.push(ms); } });
  const decision = await forwarder.forwardPreExecute({ sessionId: 's', binding: { managed: true, teamId: 'team-a', role: 'leader' }, toolCall: { callId: 'c', toolName: 'dmt_summary' }, budgetMs: 5000 });
  assert.equal(decision.kind, 'allow');
  assert.equal(calls.length, 4);
  assert.deepEqual(sleeps, [15, 22, 22]);
  assert.deepEqual(forwarder.stats, { attempts: 4, retries: 3, backoffMs: 59 });
  assert.equal(new Set(calls).size, 1);

  const abortCalls = [];
  let firstCall;
  const firstSeen = new Promise((resolve) => { firstCall = resolve; });
  const hanging = {
    async decideHook(envelope) {
      abortCalls.push(envelope.requestId);
      firstCall();
      throw new MossTransportError('network', 'down');
    },
  };
  const controller = new AbortController();
  const cancelForwarder = new HookForwarder({ client: hanging, now: Date.now, retryBaseMs: 500, retryMaxMs: 500, random: () => 1 });
  const pending = cancelForwarder.forwardPreExecute({ sessionId: 's-abort', binding: { managed: true, teamId: 'team-a', role: 'leader' }, toolCall: { callId: 'c2', toolName: 'dmt_summary' }, signal: controller.signal, budgetMs: 3000 });
  await firstSeen;
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(() => pending, (error) => error.code === 'cancelled' && error.retryable === false);
  assert.equal(abortCalls.length, 1);
  assert.equal(cancelForwarder.stats.attempts, 1);
  assert.equal(cancelForwarder.stats.retries, 0);
  assert.equal(cancelForwarder.stats.backoffMs, 0);

  let fakeNow = 1000;
  const boundarySleeps = [];
  const exhausted = {
    async decideHook(envelope) {
      return { ...response(envelope.requestId, 'error'), error: { code: 'authority_unavailable', retryable: true } };
    },
  };
  const exhaustedForwarder = new HookForwarder({
    client: exhausted, now: () => fakeNow, maxAttempts: 2, minRetryRemainingMs: 150, retryBaseMs: 900, retryMaxMs: 900, random: () => 1,
    sleep: async (ms) => { boundarySleeps.push(ms); fakeNow += ms + 0.5; },
  });
  await assert.rejects(() => exhaustedForwarder.forwardPreExecute({ sessionId: 's', binding: { managed: true, teamId: 'team-a', role: 'leader' }, toolCall: { callId: 'c3', toolName: 'dmt_summary' }, budgetMs: 1000 }), (error) => error.code === 'authority_unavailable');
  assert.deepEqual(boundarySleeps, [850]);
  assert.equal(exhaustedForwarder.stats.attempts, 1);
  assert.equal(exhaustedForwarder.stats.retries, 0);
  assert.equal(exhaustedForwarder.stats.backoffMs, 0);
});

test('m187 late authority response during tools/change sweep cannot re-restrict a disposed agent or clear a newer generation', async () => {
  const { root, file } = tempSpool('spool.jsonl');
  const bus = makeBus();
  const sid = 's-leader-race';
  const binding = { managed: true, teamId: 'team-a', role: 'leader' };
  let deferred = false;
  const pending = [];
  const client = {
    async decideHook(envelope) { return response(envelope.requestId); },
    async observeHook(envelope) { return response(envelope.requestId); },
    authorityStatus(sessionId) {
      if (!deferred) return Promise.resolve(commanderAuthority(sessionId));
      return new Promise((resolve, reject) => pending.push({ sessionId, resolve, reject }));
    },
  };
  const state = await attachHost(bus.ctx, {
    client, registerTools: false, forwardHooks: true, spoolPath: file, attachPrompts: false, teamAutoEnable: false,
    resolveBinding: async (sessionId) => sessionId === sid ? binding : null, toolsChangeSyncThrottleMs: 15,
  });
let restrictCalls = 0;
let liftCalls = 0;
const makeAgent = () => ({
    session: { id: sid },
    ctx: { tools: { getAll() { return [{ name: 'dmt_summary' }, { name: 'read' }]; }, restrict() { restrictCalls += 1; return () => { liftCalls += 1; }; } } },
  });
  try {
    const first = makeAgent();
    await bus.emit('tools/pre-execute', { callId: 'c-first', name: 'dmt_summary', arguments: {}, agent: first }, async () => ({ kind: 'allow' }));
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 1);
    assert.equal(restrictCalls, 1);
    assert.equal(liftCalls, 0);
    deferred = true;
    await bus.emit('tools/change', {});
    await waitFor(() => pending.length === 1);
    const late = pending.shift();
    await bus.emit('agent/disposed', { agent: first });
    assert.equal(state.trackedAgentsCount, 0);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(restrictCalls, 1);
    assert.equal(liftCalls, 1);
    assert.equal(state.leaderSurfaceSync().inFlight, true);
    late.resolve(commanderAuthority(sid));
    await settle();
    assert.equal(state.trackedAgentsCount, 0);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(restrictCalls, 1);
    assert.equal(liftCalls, 1);
    assert.equal(state.leaderSurface.counters.skipped, 1);
    assert.equal(state.authoritySnapshotCount, 0);
    const sync = state.leaderSurfaceSync();
    assert.equal(sync.sweeps, 1);
    assert.equal(sync.inFlight, false);
    assert.equal(sync.failed, 0);
    assert.equal(sync.staleSkipped, 1);

    deferred = false;
    state.leaderSurface.counters.skipped = 0;
    const second = makeAgent();
    await bus.emit('tools/pre-execute', { callId: 'c-second', name: 'dmt_summary', arguments: {}, agent: second }, async () => ({ kind: 'allow' }));
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 1);
    assert.equal(restrictCalls, 2);
    await bus.emit('agent/disposed', { agent: first });
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 1);
    assert.equal(liftCalls, 1);
    assert.equal(state.leaderSurface.counters.skipped, 0);
    deferred = true;
    await bus.emit('tools/change', {});
    await waitFor(() => pending.length === 1);
    const lateSecond = pending.shift();
    await bus.emit('agent/disposed', { agent: second });
    assert.equal(state.trackedAgentsCount, 0);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(liftCalls, 2);
    lateSecond.resolve(commanderAuthority(sid));
    await settle();
    assert.equal(restrictCalls, 2);
    assert.equal(liftCalls, 2);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(state.leaderSurfaceSync().sweeps, 2);
    assert.equal(state.leaderSurfaceSync().inFlight, false);

    deferred = false;
    state.leaderSurface.counters.skipped = 0;
    const third = makeAgent();
    await bus.emit('tools/pre-execute', { callId: 'c-third', name: 'dmt_summary', arguments: {}, agent: third }, async () => ({ kind: 'allow' }));
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 1);
    assert.equal(restrictCalls, 3);
    deferred = true;
    await bus.emit('tools/change', {});
    await waitFor(() => pending.length === 1);
    const lateThird = pending.shift();
    await state.dispose();
    assert.equal(state.trackedAgentsCount, 0);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(restrictCalls, 3);
    assert.equal(liftCalls, 3);
    assert.equal(state.authoritySnapshotCount, 0);
    assert.equal(state.leaderSurfaceSync().disposed, true);
    assert.equal(state.leaderSurfaceSync().inFlight, true);
    lateThird.resolve(commanderAuthority(sid));
    await settle();
    assert.equal(state.trackedAgentsCount, 0);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(restrictCalls, 3);
    assert.equal(liftCalls, 3);
    assert.equal(state.authoritySnapshotCount, 0);
    assert.equal(state.leaderSurface.counters.skipped, 1);
    assert.equal(state.leaderSurfaceSync().sweeps, 3);
    assert.equal(state.leaderSurfaceSync().inFlight, false);
    assert.equal(state.leaderSurfaceSync().timer, null);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m187 late authority response during direct preExecute leaderSurface sync is skipped after dispose', async () => {
  const { root, file } = tempSpool('spool.jsonl');
  const bus = makeBus();
  const sid = 's-direct-race';
  const binding = { managed: true, teamId: 'team-a', role: 'leader' };
  let authorityCalls = 0;
  const pending = [];
  const client = {
    async decideHook(envelope) { return response(envelope.requestId); },
    async observeHook(envelope) { return response(envelope.requestId); },
    authorityStatus(sessionId) {
      authorityCalls += 1;
      return new Promise((resolve, reject) => pending.push({ sessionId, resolve, reject }));
    },
  };
  const state = await attachHost(bus.ctx, {
    client, registerTools: false, forwardHooks: true, spoolPath: file, attachPrompts: false, teamAutoEnable: false,
    resolveBinding: async (sessionId) => sessionId === sid ? binding : null,
  });
let restrictCalls = 0;
let liftCalls = 0;
let nextCalls = 0;
const agent = { session: { id: sid }, ctx: { tools: { restrict() { restrictCalls += 1; return () => { liftCalls += 1; }; } } } };
  try {
    const running = bus.emit('tools/pre-execute', { callId: 'c-direct', name: 'dmt_summary', arguments: {}, agent }, async () => { nextCalls += 1; return { kind: 'allow' }; });
    await waitFor(() => pending.length === 1);
    assert.equal(authorityCalls, 1);
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(restrictCalls, 0);
    await bus.emit('agent/disposed', { agent });
    assert.equal(state.trackedAgentsCount, 0);
    assert.equal(state.leaderSurface.applied.size, 0);
    pending.shift().resolve(commanderAuthority(sid));
    await assert.rejects(() => running, (error) => (error.mossCode || error.code) === 'authority_unknown' && error.nonPolicy === true);
    await settle();
    assert.equal(nextCalls, 0);
    assert.equal(state.trackedAgentsCount, 0);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(restrictCalls, 0);
    assert.equal(liftCalls, 0);
    assert.equal(state.leaderSurface.counters.skipped, 1);
    assert.ok(state.stats.preError >= 1);
    assert.equal(state.authoritySnapshotCount, 0);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m187 leader surface rechecks lifecycle after restrict and immediately lifts a restriction disposed reentrantly', async () => {
  let allow = true;
  let restrictCalls = 0;
  let liftCalls = 0;
  const warnings = [];
  const surface = createLeaderModeSurface({
    getAuthority: async () => commanderAuthority('s-reentrant'),
    canApply: () => allow,
    onWarning: (code) => warnings.push(code),
    inheritedNamesOf: () => ['dmt_summary', 'dmt_list', 'read'],
  });
  const agent = {
    session: { id: 's-reentrant' },
    ctx: { tools: { restrict() { restrictCalls += 1; allow = false; return () => { liftCalls += 1; }; } } },
  };
  const result = await surface.sync(agent, 's-reentrant');
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'session_disposed');
  assert.equal(restrictCalls, 1);
  assert.equal(liftCalls, 1);
  assert.equal(surface.applied.size, 0);
  assert.equal(surface.counters.restricted, 1);
  assert.equal(surface.counters.lifted, 1);
  assert.equal(surface.counters.skipped, 1);
  assert.deepEqual(warnings, []);
});

test('m187 default session token cap bounds 257 bootstrap entries and does not silently refresh an evicted live token', async () => {
  const { root, file } = tempSpool('spool.jsonl');
  const bus = makeBus();
  const bindings = Array.from({ length: 257 }, (_, i) => ({ sessionId: `s-${i}`, teamId: 'team-a', role: 'member', memberId: `m-${i}` }));
  let bootstrapCalls = 0;
  const toolCalls = [];
  const client = {
    async bootstrap({ bindings: rows }) {
      bootstrapCalls += 1;
      return { protocolVersion: '1.0', sessionTokens: Object.fromEntries(rows.map((row, i) => [row.sessionId, `token-${i}`])) };
    },
    async callTool(request) { toolCalls.push(request); return { ok: true, result: { ok: true, data: {} } }; },
  };
  const state = await attachHost(bus.ctx, {
    client, registerTools: false, forwardHooks: false, leaderModePolicy: false, spoolPath: file,
    attachPrompts: false, teamAutoEnable: false, autoBootstrap: true, bindings, adapterInstanceId: 'm187-cap',
  });
  try {
    assert.equal(bootstrapCalls, 1);
    assert.equal(state.sessionTokens.size, 256);
    assert.equal(state.sessionTokens.has('s-0'), false);
    assert.equal(state.sessionTokens.get('s-1'), 'token-1');
    assert.equal(state.sessionTokens.get('s-256'), 'token-256');
    const result = await state.toolExecutor('dmt_summary', {}, { agent: { session: { id: 's-0' } } });
    assert.equal(result.ok, true);
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].sessionId, 's-0');
    assert.equal(toolCalls[0].sessionToken, undefined);
    assert.equal(bootstrapCalls, 1);
    await state.bootstrap([{ sessionId: 's-1', teamId: 'team-a', role: 'member', memberId: 'm-1' }]);
    assert.deepEqual([...state.sessionTokens.keys()].slice(-2), ['s-256', 's-1']);
    assert.equal(state.sessionTokens.get('s-1'), 'token-0');
    await state.bootstrap([{ sessionId: 's-257', teamId: 'team-a', role: 'member', memberId: 'm-257' }]);
    assert.equal(state.sessionTokens.size, 256);
    assert.equal(state.sessionTokens.has('s-2'), false);
    assert.equal(state.sessionTokens.has('s-1'), true);
    assert.equal(state.sessionTokens.get('s-257'), 'token-0');
    assert.equal(bootstrapCalls, 3);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m187 dispose clears native turn seeding state and buffered events', async () => {
  const { root, file } = tempSpool('spool.jsonl');
  const bus = makeBus();
  let release;
  const readEvents = () => new Promise((resolve) => { release = resolve; });
  const agent = { id: 's-seed', status: 'running', session: { id: 's-seed', readEvents }, ctx: {} };
  bus.ctx.get = (name) => name === 'agents' ? { list: () => [agent], get: (id) => id === 's-seed' ? agent : undefined } : undefined;
  const client = { async decideHook(envelope) { return response(envelope.requestId); }, async observeHook(envelope) { return response(envelope.requestId); } };
  const state = await attachHost(bus.ctx, {
    client, registerTools: false, forwardHooks: true, leaderModePolicy: false, spoolPath: file,
    attachPrompts: false, teamAutoEnable: false, constraints: { enabled: false }, constraintDurableDir: path.join(root, 'constraint'),
  });
  let projection;
  try {
    assert.equal(typeof state.constraintProjectionProvider, 'function');
    projection = state.constraintProjectionProvider({ sessionId: 's-seed', binding: { managed: true, teamId: 'team-a', role: 'leader' }, scope: { sessionId: 's-seed' } }).catch(() => null);
    await waitFor(() => state.nativeTurnSeedSizes.seeding === 1);
    assert.equal(state.nativeTurnSeedSizes.buffers, 1);
    await state.dispose();
    assert.deepEqual(state.nativeTurnSeedSizes, { seeding: 0, buffers: 0 });
    release([]);
    await projection;
    assert.deepEqual(state.nativeTurnSeedSizes, { seeding: 0, buffers: 0 });
  } finally {
    if (typeof release === 'function') release([]);
    await state.dispose();
    await projection;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m187 replacing a tracked generation releases the previous leader restriction even when the new generation never syncs', async () => {
  const { root, file } = tempSpool('spool.jsonl');
  const bus = makeBus();
  const sid = 's-overlap';
  let role = 'leader';
  const client = {
    async decideHook(envelope) { return response(envelope.requestId); },
    async observeHook(envelope) { return response(envelope.requestId); },
    async authorityStatus(sessionId) {
      if (role === 'member') return { sessionId, teamId: 'team-a', role: 'member', authorizable: true, code: 'authorizable', leaderMode: 'normal', leaderModeValid: true };
      return commanderAuthority(sessionId);
    },
  };
  let restrictCalls = 0;
  let liftCalls = 0;
  const makeAgent = () => ({ session: { id: sid }, ctx: { tools: { getAll() { return [{ name: 'dmt_summary' }, { name: 'read' }]; }, restrict() { restrictCalls += 1; return () => { liftCalls += 1; }; } } } });
  const first = makeAgent();
  const second = makeAgent();
  const state = await attachHost(bus.ctx, {
    client, registerTools: false, forwardHooks: true, spoolPath: file, attachPrompts: false, teamAutoEnable: false,
    resolveBinding: async (sessionId, exec) => sessionId === sid ? { managed: true, teamId: 'team-a', role: exec?.agent === second ? role : 'leader' } : null,
  });
  try {
    await bus.emit('tools/pre-execute', { callId: 'c-overlap-a', name: 'dmt_summary', arguments: {}, agent: first }, async () => ({ kind: 'allow' }));
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 1);
    assert.equal(state.leaderSurface.applied.get(sid).agent, first);
    assert.equal(restrictCalls, 1);
    assert.equal(liftCalls, 0);
    role = 'member';
    await bus.emit('tools/pre-execute', { callId: 'c-overlap-b', name: 'dmt_summary', arguments: {}, agent: second }, async () => ({ kind: 'allow' }));
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(restrictCalls, 1);
    assert.equal(liftCalls, 1);
    assert.equal(state.leaderSurface.counters.lifted, 1);
    await bus.emit('agent/disposed', { agent: first });
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(liftCalls, 1);
    await bus.emit('agent/disposed', { agent: first });
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(liftCalls, 1);
    role = 'leader';
    await bus.emit('tools/pre-execute', { callId: 'c-overlap-b-leader', name: 'dmt_summary', arguments: {}, agent: second }, async () => ({ kind: 'allow' }));
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 1);
    assert.equal(state.leaderSurface.applied.get(sid).agent, second);
    assert.equal(restrictCalls, 2);
    assert.equal(liftCalls, 1);
    await bus.emit('agent/disposed', { agent: first });
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 1);
    assert.equal(state.leaderSurface.applied.get(sid).agent, second);
    assert.equal(liftCalls, 1);
    assert.equal(state.leaderSurface.counters.lifted, 1);
    await bus.emit('agent/disposed', { agent: second });
    assert.equal(state.trackedAgentsCount, 0);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(liftCalls, 2);
    assert.equal(state.leaderSurface.counters.lifted, 2);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m187 previous leader restriction is lifted before a replacement generation fails preExecute authority', async () => {
  const { root, file } = tempSpool('spool.jsonl');
  const bus = makeBus();
  const sid = 's-overlap-fail';
  let authorityCalls = 0;
  const client = {
    async decideHook(envelope) { return response(envelope.requestId); },
    async observeHook(envelope) { return response(envelope.requestId); },
    async authorityStatus(sessionId) {
      authorityCalls += 1;
      if (authorityCalls <= 1) return commanderAuthority(sessionId);
      return { ...commanderAuthority(sessionId), authorizable: false, code: 'authority_stale' };
    },
  };
  let restrictCalls = 0;
  let liftCalls = 0;
  const makeAgent = () => ({ session: { id: sid }, ctx: { tools: { restrict() { restrictCalls += 1; return () => { liftCalls += 1; }; } } } });
  const first = makeAgent();
  const second = makeAgent();
  const state = await attachHost(bus.ctx, {
    client, registerTools: false, forwardHooks: true, spoolPath: file, attachPrompts: false, teamAutoEnable: false,
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }),
  });
  try {
    await bus.emit('tools/pre-execute', { callId: 'c-fail-a', name: 'dmt_summary', arguments: {}, agent: first }, async () => ({ kind: 'allow' }));
    assert.equal(state.leaderSurface.applied.size, 1);
    assert.equal(state.leaderSurface.applied.get(sid).agent, first);
    assert.equal(restrictCalls, 1);
    await assert.rejects(() => bus.emit('tools/pre-execute', { callId: 'c-fail-b', name: 'dmt_summary', arguments: {}, agent: second }, async () => ({ kind: 'allow' })), (error) => error.code === 'authority_stale' || error.mossCode === 'authority_stale' || String(error.message || '').includes('stale'));
    assert.equal(state.trackedAgentsCount, 1);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(restrictCalls, 1);
    assert.equal(liftCalls, 1);
    await state.dispose();
    assert.equal(state.trackedAgentsCount, 0);
    assert.equal(state.leaderSurface.applied.size, 0);
    assert.equal(liftCalls, 1);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m187 leader surface clearApplied lifts every remaining owner restriction once', async () => {
  let restrictCalls = 0;
  let liftCalls = 0;
  const surface = createLeaderModeSurface({ getAuthority: async () => commanderAuthority('s-clear'), inheritedNamesOf: () => ['dmt_summary', 'read'] });
  const agent = { session: { id: 's-clear' }, ctx: { tools: { restrict() { restrictCalls += 1; return () => { liftCalls += 1; }; } } } };
  await surface.sync(agent);
  assert.equal(surface.applied.size, 1);
  assert.equal(restrictCalls, 1);
  surface.clearApplied();
  assert.equal(surface.applied.size, 0);
  assert.equal(liftCalls, 1);
  assert.equal(surface.counters.lifted, 1);
  surface.clearApplied();
  assert.equal(liftCalls, 1);
  assert.equal(surface.counters.lifted, 1);
});
