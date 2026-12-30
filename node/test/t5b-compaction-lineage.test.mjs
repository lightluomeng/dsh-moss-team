import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachHost } from '../adapter/host-plugin.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function harness({ compactImpl = null, timeoutMs = 1000, disabled = false, initialBackoffMs = 60000, maxBackoffMs = 120000, readEvents = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-lineage-'));
  const listeners = new Map();
  let emit = async () => {};
  let compactCalls = 0;
  const agent = {
    id: 'sid-lin', name: 'dev-lin', status: 'idle',
    session: { id: 'sid-lin', header: { id: 'sid-lin', name: 'dev-lin' }, seq: 10, deriveMessages: () => [], readEvents: async () => (typeof readEvents === 'function' ? await readEvents() : readEvents) },
    ctx: {
      reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined },
      get: (service) => {
        if (service === 'tokenMeter') return { async measure() { return { totalTokens: 100 }; }, async contextPressure() { return { contextWindow: 1000 }; } };
        if (service === 'compaction') return { async compactNow(_target, signal) { compactCalls += 1; if (!compactImpl) return { compactionId: 'default-id' }; return compactImpl({ emit, signal }); } };
        if (service === 'toolResultPruner') return { pruneSession: () => ({ pruned: [], charsRemoved: 0 }) };
        return undefined;
      },
      tools: { restrict() { return () => {}; } },
    },
  };
  const ctx = {
    on(event, listener) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(listener); return () => {}; },
    tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) { if (name === 'agents') return { list: () => [agent], get: (id) => id === 'sid-lin' ? agent : undefined }; return undefined; }, logger: { warn() {} },
  };
  const client = { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    bindings: [{ sessionId: 'sid-lin', teamId: 'team-a', role: 'member', memberId: 'dev-lin' }],
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: undefined },
    constraintContextMaintenance: !disabled, constraintMaintenanceInitialBackoffMs: initialBackoffMs, constraintMaintenanceMaxBackoffMs: maxBackoffMs, constraintMaintenanceTimeoutMs: timeoutMs,
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  emit = async (event, source = null) => {
    if (source !== null) for (const listener of listeners.get('agent/created') ?? []) await listener({ agent, source });
    for (const listener of listeners.get('session/event') ?? []) await listener(agent.session, event);
    await sleep(12);
  };
  const projection = () => state.constraintProjectionProvider({ sessionId: 'sid-lin', binding });
  const fire = async (event, payload) => { for (const listener of listeners.get(event) ?? []) await listener(payload); await sleep(12); };
  return { dir, state, agent, emit, fire, projection, calls: () => compactCalls, cleanup: () => { state.dispose(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('T5b compaction lineage counts only matched errorless end, dedupes ids, uses manual-null and automatic turn, ignores failures/unpaired/prune', async () => {
  const h = await harness();
  try {
    await h.emit({ type: 'agent/created' }, 'startup');
    await h.emit({ type: 'turn/start', seq: 1, data: { turn: 1 } });
    await h.emit({ type: 'compaction/start', seq: 2, data: { compactionId: 'a', turn: null } });
    await h.emit({ type: 'compaction/summary', seq: 3, data: { compactionId: 'a', summary: [] } });
    await h.emit({ type: 'compaction/end', seq: 4, data: { compactionId: 'a', turn: null, error: 'busy' } });
    let p = await h.projection();
    assert.equal(p.context.compactionGeneration, 0); assert.equal(p.context.totalTurns, 1);
    await h.emit({ type: 'compaction/start', seq: 5, data: { compactionId: 'b', turn: null } });
    await h.emit({ type: 'compaction/summary', seq: 6, data: { compactionId: 'b', summary: [] } });
    await h.emit({ type: 'compaction/end', seq: 7, data: { compactionId: 'b', turn: null } });
    p = await h.projection();
    assert.equal(p.context.compactionGeneration, 1, 'manual end.turn=null uses currentTurn=1');
    assert.equal(p.context.totalTurns, 0);
    await h.emit({ type: 'compaction/end', seq: 8, data: { compactionId: 'b', turn: null } });
    await h.emit({ type: 'compaction/end', seq: 9, data: { compactionId: 'unpaired-c', turn: null } });
    await h.emit({ type: 'compaction/prune', seq: 10, data: { shadowedSeqs: [1] } });
    p = await h.projection();
    assert.equal(p.context.compactionGeneration, 1, 'duplicate end id and prune must not advance');
    await h.emit({ type: 'turn/start', seq: 11, data: { turn: 5 } });
    await h.emit({ type: 'compaction/start', seq: 12, data: { compactionId: 'd', turn: 5 } });
    await h.emit({ type: 'compaction/summary', seq: 13, data: { compactionId: 'd', summary: [] } });
    await h.emit({ type: 'compaction/end', seq: 14, data: { compactionId: 'd', turn: 5 } });
    p = await h.projection();
    assert.equal(p.context.compactionGeneration, 2); assert.equal(p.context.totalTurns, 0, 'automatic end.turn=5 sets baseline=max(1,5)');
    await h.emit({ type: 'turn/start', seq: 15, data: { turn: 7 } });
    p = await h.projection();
    assert.equal(p.context.totalTurns, 2); assert.equal(p.context.compactionGeneration, 2);
  } finally { h.cleanup(); }
});

test('T5b persistence API failure after successful end advances lineage exactly once, backs off, and null compact is noop with no lineage advance', async () => {
  const h = await harness({ compactImpl: async ({ emit }) => {
    await emit({ type: 'compaction/start', data: { compactionId: 'persist-1', turn: null } });
    await emit({ type: 'compaction/summary', data: { compactionId: 'persist-1', summary: [] } });
    await emit({ type: 'compaction/end', data: { compactionId: 'persist-1', turn: null } });
    throw Object.assign(new Error('persistence'), { code: 'persistence' });
  } });
  try {
    await h.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    await h.state.constraintContextMaintenance.runNow('sid-lin', { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' });
    assert.equal(h.calls(), 1);
    const status = h.state.constraintContextMaintenance.status('sid-lin');
    assert.equal(status.lastOutcome, 'failed'); assert.equal(status.attempts, 1); assert.equal(status.backoffMs, 60000); assert.equal(status.timer, true);
    let p = await h.projection();
    assert.equal(p.context.compactionGeneration, 1, 'successful logged end counts once even though API threw persistence');
    assert.equal(p.context.totalTurns, 0, 'baseline from logged end is not rolled back or double counted');
    await h.state.constraintContextMaintenance.runNow('sid-lin', { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' });
    assert.equal(h.calls(), 1, 'already compacted lineage is not eligible again');
  } finally { h.cleanup(); }
  const n = await harness({ compactImpl: async () => null });
  try {
    await n.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    for (let i = 0; i < 200 && (n.calls() < 1 || n.state.constraintContextMaintenance.status('sid-lin')?.running); i += 1) await sleep(10);
    assert.equal(n.calls(), 1);
    const p = await n.projection();
    assert.equal(p.context.compactionGeneration, 0, 'null compact result (no range) must not advance lineage');
    assert.equal(p.context.totalTurns, 9);
    const noopStatus = n.state.constraintContextMaintenance.status('sid-lin');
    assert.equal(noopStatus.generation, 0, 'noop is not a successful compression and must not increment compressed count');
    assert.equal(noopStatus.lastOutcome, 'noop');
    assert.equal(noopStatus.backoffMs, 60000, 'noop must not reset failure backoff');
  } finally { n.cleanup(); }
});

test('T5b maintenance timeout aborts signal passed to compactNow without lineage progress; disabled config never schedules', async () => {
  let aborted = false;
  const h = await harness({ timeoutMs: 25, compactImpl: ({ signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }); }) });
  try {
    await h.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    await h.state.constraintContextMaintenance.runNow('sid-lin', { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' });
    assert.equal(aborted, true);
    const status = h.state.constraintContextMaintenance.status('sid-lin');
    assert.equal(status.lastOutcome, 'failed'); assert.equal(status.backoffMs, 60000); assert.equal(status.timer, true);
    const p = await h.projection();
    assert.equal(p.context.compactionGeneration, 0); assert.equal(p.context.totalTurns, 9);
  } finally { h.cleanup(); }
  const off = await harness({ disabled: true });
  try {
    await off.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    await off.emit({ type: 'turn/end', seq: 2, data: { turn: 9 } });
    await sleep(30);
    assert.equal(off.state.constraintContextMaintenance.status('sid-lin'), null);
    assert.equal(off.calls(), 0);
  } finally { off.cleanup(); }
});

test('T5b automatic turn/start timer schedules without runNow and closed-turn runs defer with backoff until the next turn opens', async () => {
  const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' };
  const success = async ({ emit }) => {
    await emit({ type: 'compaction/start', data: { compactionId: 'auto-ok', turn: null } });
    await emit({ type: 'compaction/summary', data: { compactionId: 'auto-ok', summary: [] } });
    await emit({ type: 'compaction/end', data: { compactionId: 'auto-ok', turn: null } });
    return { compactionId: 'auto-ok' };
  };
  const auto = await harness({ compactImpl: success, initialBackoffMs: 15, maxBackoffMs: 40 });
  try {
    await auto.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    await auto.emit({ type: 'turn/end', seq: 2, data: { turn: 9 } });
    const deadline = Date.now() + 1500;
    while ((auto.calls() === 0 || auto.state.constraintContextMaintenance.status('sid-lin')?.running) && Date.now() < deadline) await sleep(15);
    assert.equal(auto.calls(), 1, 'status=' + JSON.stringify(auto.state.constraintContextMaintenance.status('sid-lin')));
    const p = await auto.projection();
    assert.equal(p.context.compactionGeneration, 1, JSON.stringify({ p: p.context, st: auto.state.constraintContextMaintenance.status('sid-lin') }));
    assert.equal(p.context.totalTurns, 0);
    assert.equal(auto.state.constraintContextMaintenance.status('sid-lin').lastOutcome, 'compact-applied');
  } finally { auto.cleanup(); }
  const deferred = await harness({ compactImpl: success, initialBackoffMs: 25, maxBackoffMs: 50 });
  try {
    await deferred.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    await deferred.emit({ type: 'turn/end', seq: 2, data: { turn: 9 } });
    for (let i = 0; i < 200 && (deferred.calls() < 1 || deferred.state.constraintContextMaintenance.status('sid-lin')?.running); i += 1) await sleep(10);
    await deferred.state.constraintContextMaintenance.runNow('sid-lin', { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' });
    assert.equal(deferred.state.constraintContextMaintenance.status('sid-lin').lastOutcome, 'deferred-turn-closed');
    assert.equal(deferred.state.constraintContextMaintenance.status('sid-lin').timer, true);
    await deferred.emit({ type: 'turn/start', seq: 3, data: { turn: 10 } });
    await deferred.emit({ type: 'turn/end', seq: 4, data: { turn: 10 } });
    const deadline = Date.now() + 1500;
    while (((deferred.state.constraintContextMaintenance.status('sid-lin')?.lastOutcome === 'deferred-turn-closed') || deferred.state.constraintContextMaintenance.status('sid-lin')?.running) && Date.now() < deadline) await sleep(15);
    const st = deferred.state.constraintContextMaintenance.status('sid-lin');
    assert.equal(st.lastOutcome, 'evaluated', 'maintenance runs again inside the next turn; status=' + JSON.stringify(st));
    const p = await deferred.projection();
    assert.equal(p.context.compactionGeneration, 1);
    assert.equal(p.context.totalTurns, 1);
    assert.equal(st.timer, false, 'no maintenance timer is armed after turn/end');
    assert.ok(binding.managed);
  } finally { deferred.cleanup(); }
});

test('T5b dispose cancels pending scheduler timer; startup fresh history stays cumulative while resume without success is conservative', async () => {
  const pending = await harness({ compactImpl: async () => { throw new Error('boom'); }, initialBackoffMs: 200, maxBackoffMs: 200 });
  try {
    await pending.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    await pending.emit({ type: 'turn/end', seq: 2, data: { turn: 9 } });
    assert.equal(pending.state.constraintContextMaintenance.status('sid-lin').timer, true);
    pending.state.dispose();
    assert.equal(pending.state.constraintContextMaintenance.status('sid-lin'), null);
    const callsBefore = pending.calls();
    await sleep(260);
    assert.equal(pending.calls(), callsBefore, 'disposed scheduler must not fire pending timer');
  } finally { pending.cleanup(); }
  const history = [{ type: 'turn/start', seq: 1, data: { turn: 1 } }];
  const fresh = await harness({ readEvents: history });
  try {
    await fresh.emit({ type: 'agent/created' }, 'startup');
    let p = await fresh.projection();
    assert.equal(p.context.totalTurns, 1, 'fresh startup with only turn/start keeps baseline 0');
    assert.equal(p.context.compactionGeneration, 0);
  } finally { fresh.cleanup(); }
  const resume = await harness({ readEvents: history });
  try {
    await resume.emit({ type: 'agent/created' }, 'resume');
    const p = await resume.projection();
    assert.equal(p.context.totalTurns, 0, 'resume history without successful end uses conservative baseline=currentTurn');
    assert.equal(p.context.compactionGeneration, 0);
  } finally { resume.cleanup(); }
});

test('T5b live partial stats are purely reseeded from full history, evict/reseed is deterministic and errorless end counts once', async () => {
  const history = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'compaction/start', seq: 2, data: { compactionId: 'cmp-h', turn: null } },
    { type: 'compaction/summary', seq: 3, data: { compactionId: 'cmp-h', summary: [] } },
    { type: 'compaction/end', seq: 4, data: { compactionId: 'cmp-h', turn: null } },
    { type: 'turn/start', seq: 5, data: { turn: 5 } },
    { type: 'turn/start', seq: 6, data: { turn: 7 } },
  ];
  const h = await harness({ readEvents: history });
  try {
    await h.emit({ type: 'agent/created' }, 'resume');
    await h.emit({ type: 'turn/start', seq: 6, data: { turn: 7 } });
    let p = await h.projection();
    assert.equal(p.context.compactionGeneration, 1, 'partial live stats must not hide historical successful end');
    assert.equal(p.context.totalTurns, 6, 'currentTurn=7 baseline=1 from event-time currentTurn at manual null end');
    await h.fire('agent/disposed', { agent: h.agent });
    p = await h.projection();
    assert.equal(p.context.compactionGeneration, 1, 'evict/reseed replays full log idempotently');
    assert.equal(p.context.totalTurns, 6);
    await h.fire('agent/disposed', { agent: h.agent });
    await h.emit({ type: 'agent/created' }, 'resume');
    p = await h.projection();
    assert.equal(p.context.compactionGeneration, 1);
    assert.equal(p.context.totalTurns, 6);
  } finally { h.cleanup(); }
});

test('T5b same-session concurrent schedule/runNow is single-flight and consecutive failures back off exponentially up to cap then reset on success', async () => {
  let release = null;
  const h = await harness({ compactImpl: () => new Promise((resolve) => { release = resolve; }), initialBackoffMs: 1000, maxBackoffMs: 8000 });
  try {
    const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' };
    await h.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    const first = h.state.constraintContextMaintenance.runNow('sid-lin', binding);
    const second = h.state.constraintContextMaintenance.runNow('sid-lin', binding);
    h.state.constraintContextMaintenance.schedule('sid-lin', binding, 0);
    await sleep(20);
    assert.equal(h.calls(), 1, 'concurrent runNow/schedule must not re-enter compactNow for the same session');
    assert.equal(h.state.constraintContextMaintenance.status('sid-lin').running, true);
    release({ compactionId: 'sf-1' });
    await Promise.all([first, second]);
    assert.equal(h.calls(), 1);
    assert.equal(h.state.constraintContextMaintenance.status('sid-lin').lastOutcome, 'compact-applied');
  } finally { h.cleanup(); }
  let fail = true;
  const b = await harness({ compactImpl: async () => { if (fail) throw Object.assign(new Error('busy'), { code: 'busy' }); return { compactionId: 'ok-reset' }; }, initialBackoffMs: 1000, maxBackoffMs: 8000 });
  try {
    const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' };
    await b.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    for (let i = 0; i < 200 && (b.calls() < 1 || b.state.constraintContextMaintenance.status('sid-lin')?.running); i += 1) await sleep(10);
    assert.equal(b.state.constraintContextMaintenance.status('sid-lin').lastOutcome, 'failed');
    assert.equal(b.state.constraintContextMaintenance.status('sid-lin').attempts, 1);
    const expected = [2000, 4000, 8000, 8000];
    for (let i = 0; i < expected.length; i += 1) {
      await b.state.constraintContextMaintenance.runNow('sid-lin', binding);
      const st = b.state.constraintContextMaintenance.status('sid-lin');
      assert.equal(st.attempts, i + 2);
      assert.equal(st.backoffMs, expected[i], 'backoff sequence doubles and caps at max');
      assert.equal(st.lastOutcome, 'failed');
      assert.equal(st.timer, true);
    }
    fail = false;
    await b.state.constraintContextMaintenance.runNow('sid-lin', binding);
    const ok = b.state.constraintContextMaintenance.status('sid-lin');
    assert.equal(ok.attempts, 0);
    assert.equal(ok.backoffMs, 1000, 'success resets backoff to initial value');
    assert.equal(ok.timer, false);
    const p = await b.projection();
    assert.equal(p.context.compactionGeneration, 0, 'API applied without logged successful end does not advance lineage');
    assert.equal(p.context.totalTurns, 9);
  } finally { b.cleanup(); }
});

test('T5b live events arriving while readEvents is pending are buffered and merged with seeded history without loss or duplicate lineage', async () => {
  let resolveHistory;
  const gate = new Promise((resolve) => { resolveHistory = resolve; });
  const h = await harness({ readEvents: () => gate.then(() => [{ type: 'turn/start', seq: 1, data: { turn: 1 } }]) });
  try {
    const pendingProjection = h.projection();
    await sleep(20);
    await h.emit({ type: 'turn/start', seq: 3, data: { turn: 9 } });
    await h.emit({ type: 'compaction/start', seq: 4, data: { compactionId: 'live-during-seed', turn: null } });
    await h.emit({ type: 'compaction/summary', seq: 5, data: { compactionId: 'live-during-seed', summary: [] } });
    await h.emit({ type: 'compaction/end', seq: 6, data: { compactionId: 'live-during-seed', turn: null } });
    resolveHistory();
    const p = await pendingProjection;
    assert.equal(p.context.contextRevision, 10);
    assert.equal(p.context.totalTurns, 0, 'seeded snapshot turn1 plus buffered live turn9 and successful end(null) yield currentTurn9 baseline9');
    assert.equal(p.context.compactionGeneration, 1, 'live successful end during seed is not lost or double-counted');
    const again = await h.projection();
    assert.equal(again.context.compactionGeneration, 1);
    assert.equal(again.context.totalTurns, 0);
  } finally { h.cleanup(); }
});

test('T5b concurrent projections share one in-flight seed Promise and both read full context; failed seed releases single-flight for retry', async () => {
  let reads = 0;
  let resolveGate;
  const gate = new Promise((resolve) => { resolveGate = resolve; });
  const history = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'compaction/start', seq: 2, data: { compactionId: 'sf-seed', turn: null } },
    { type: 'compaction/summary', seq: 3, data: { compactionId: 'sf-seed', summary: [] } },
    { type: 'compaction/end', seq: 4, data: { compactionId: 'sf-seed', turn: null } },
    { type: 'turn/start', seq: 5, data: { turn: 5 } },
  ];
  const h = await harness({ readEvents: () => { reads += 1; return gate.then(() => history); } });
  try {
    const p1 = h.projection();
    const p2 = h.projection();
    await sleep(20);
    assert.equal(reads, 1, 'concurrent projections must share one readEvents call');
    resolveGate();
    const [a, b] = await Promise.all([p1, p2]);
    assert.equal(reads, 1);
    assert.deepEqual(a.context, b.context);
    assert.equal(a.context.compactionGeneration, 1);
    assert.equal(a.context.totalTurns, 4);
    assert.equal(b.context.compactionGeneration, 1);
    assert.equal(b.context.totalTurns, 4);
  } finally { h.cleanup(); }
  let attempts = 0;
  const r = await harness({ readEvents: async () => { attempts += 1; if (attempts === 1) throw new Error('log unavailable'); return history; } });
  try {
    const [a, b] = await Promise.all([r.projection(), r.projection()]);
    assert.equal(attempts, 1, 'failed shared seed is not duplicated by concurrent waiters');
    assert.equal(a.context.compactionGeneration ?? undefined, undefined);
    assert.equal(b.context.compactionGeneration ?? undefined, undefined);
    const retry = await r.projection();
    assert.equal(attempts, 2, 'failed seed clears in-flight so a later projection retries');
    assert.equal(retry.context.compactionGeneration, 1);
    assert.equal(retry.context.totalTurns, 4);
  } finally { r.cleanup(); }
});

test('T5b invalid end.turn types never count and long distinct sequence accumulates monotonically', async () => {
  const h = await harness();
  try {
    await h.emit({ type: 'agent/created' }, 'startup');
    await h.emit({ type: 'turn/start', seq: 1, data: { turn: 1 } });
    let seq = 2;
    for (const [index, turn] of ['3', 1.5, {}, [], true].entries()) {
      const id = 'bad-turn-' + index;
      await h.emit({ type: 'compaction/start', seq: seq++, data: { compactionId: id, turn: null } });
      await h.emit({ type: 'compaction/summary', seq: seq++, data: { compactionId: id, summary: [] } });
      await h.emit({ type: 'compaction/end', seq: seq++, data: { compactionId: id, turn } });
    }
    let p = await h.projection();
    assert.equal(p.context.compactionGeneration, 0);
    assert.equal(p.context.totalTurns, 1);
    for (let index = 0; index < 520; index++) {
      const id = 'long-' + index;
      const turn = 2 + index;
      await h.emit({ type: 'compaction/start', seq: seq++, data: { compactionId: id, turn } });
      await h.emit({ type: 'compaction/summary', seq: seq++, data: { compactionId: id, summary: [] } });
      await h.emit({ type: 'compaction/end', seq: seq++, data: { compactionId: id, turn } });
    }
    p = await h.projection();
    assert.equal(p.context.compactionGeneration, 520);
    assert.equal(p.context.totalTurns, 0);
    const lastTurn = 2 + 519;
    await h.emit({ type: 'compaction/start', seq: seq++, data: { compactionId: 'long-519', turn: lastTurn } });
    await h.emit({ type: 'compaction/summary', seq: seq++, data: { compactionId: 'long-519', summary: [] } });
    await h.emit({ type: 'compaction/end', seq: seq++, data: { compactionId: 'long-519', turn: lastTurn } });
    p = await h.projection();
    assert.equal(p.context.compactionGeneration, 520, 'recent successful id replay after bounded-set eviction must not double count');
    await h.emit({ type: 'compaction/start', seq: seq++, data: { compactionId: 'long-0', turn: lastTurn } });
    await h.emit({ type: 'compaction/summary', seq: seq++, data: { compactionId: 'long-0', summary: [] } });
    await h.emit({ type: 'compaction/end', seq: seq++, data: { compactionId: 'long-0', turn: lastTurn } });
    p = await h.projection();
    assert.equal(p.context.compactionGeneration, 520, 'replaying an evicted oldest successful id must remain exactly deduplicated');
    assert.equal(p.context.totalTurns, 0);
    await h.emit({ type: 'turn/start', seq: seq++, data: { turn: 530 } });
    p = await h.projection();
    assert.equal(p.context.compactionGeneration, 520);
    assert.equal(p.context.totalTurns, 9);
  } finally { h.cleanup(); }
});

test('T5b timeout schedules a backoff retry that automatically succeeds without manual runNow', async () => {
  let calls = 0;
  const h = await harness({
    timeoutMs: 25, initialBackoffMs: 40, maxBackoffMs: 40,
    compactImpl: async ({ signal }) => {
      calls += 1;
      if (calls === 1) return await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled-timeout')), { once: true }));
      return { compactionId: 'after-timeout-retry' };
    },
  });
  try {
    const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' };
    await h.emit({ type: 'agent/created' }, 'startup');
    await h.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    await h.state.constraintContextMaintenance.runNow('sid-lin', binding);
    let st = h.state.constraintContextMaintenance.status('sid-lin');
    assert.equal(st.lastOutcome, 'failed');
    assert.equal(st.lastError, 'EXTERNAL_ABORT');
    assert.equal(st.attempts, 1);
    for (let waited = 0; waited < 400 && calls < 2; waited += 10) await sleep(10);
    await sleep(40);
    st = h.state.constraintContextMaintenance.status('sid-lin');
    assert.equal(calls, 2, 'backoff timer must automatically retry the aborted compaction');
    assert.equal(st.lastOutcome, 'compact-applied');
    assert.equal(st.lastError, null);
    assert.equal(st.attempts, 0);
    assert.equal(st.generation, 1);
  } finally { h.cleanup(); }
});

test('T5b compaction failures map each host error code without lineage or apply progress', async () => {
  const cases = [
    ['persistence flush failed', 'HOST_COMPACT_PERSISTENCE'],
    ['summary generation failed', 'HOST_COMPACT_SUMMARY'],
    ['context changed during compaction', 'HOST_COMPACT_CHANGED'],
    ['operation cancelled', 'HOST_COMPACT_CANCELLED'],
    ['commit rejected', 'HOST_COMPACT_COMMIT'],
    ['writer busy', 'HOST_COMPACT_BUSY'],
    ['unexpected upstream failure', 'HOST_COMPACT_FAILED'],
  ];
  for (const [message, expectedCode] of cases) {
    const h = await harness({ initialBackoffMs: 60000, compactImpl: async () => { throw new Error(message); } });
    try {
      const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' };
      await h.emit({ type: 'agent/created' }, 'startup');
      await h.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
      for (let i = 0; i < 200 && (h.state.constraintContextMaintenance.status('sid-lin')?.lastOutcome === null || h.state.constraintContextMaintenance.status('sid-lin')?.running); i += 1) await sleep(10);
      const st = h.state.constraintContextMaintenance.status('sid-lin');
      assert.equal(st.lastOutcome, 'failed');
      assert.equal(st.lastError, expectedCode);
      assert.equal(st.attempts, 1);
      assert.equal(st.generation, 0);
      assert.equal(st.timer, true);
      const p = await h.projection();
      assert.equal(p.context.compactionGeneration, 0);
      assert.equal(p.context.totalTurns, 9);
    } finally { h.cleanup(); }
  }
});

test('T5b thrown compaction after start and summary but without successful end advances neither scheduler apply nor lineage', async () => {
  const h = await harness({
    initialBackoffMs: 60000,
    compactImpl: async ({ emit }) => {
      await emit({ type: 'compaction/start', seq: 2, data: { compactionId: 'lost-end', turn: null } });
      await emit({ type: 'compaction/summary', seq: 3, data: { compactionId: 'lost-end', summary: [] } });
      throw new Error('commit ack lost while appending end');
    },
  });
  try {
    const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' };
    await h.emit({ type: 'agent/created' }, 'startup');
    await h.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    await h.state.constraintContextMaintenance.runNow('sid-lin', binding);
    const st = h.state.constraintContextMaintenance.status('sid-lin');
    assert.equal(st.lastOutcome, 'failed');
    assert.equal(st.lastError, 'HOST_COMPACT_COMMIT');
    assert.equal(st.generation, 0);
    assert.equal(st.attempts, 1);
    const p = await h.projection();
    assert.equal(p.context.compactionGeneration, 0);
    assert.equal(p.context.totalTurns, 9);
  } finally { h.cleanup(); }
});

test('T5b agent disposal clears only the target scheduler timer and prevents late retries', async () => {
  const h = await harness({ initialBackoffMs: 60, maxBackoffMs: 60, compactImpl: async () => { throw new Error('busy'); } });
  try {
    const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-lin', sessionId: 'sid-lin' };
    await h.emit({ type: 'agent/created' }, 'startup');
    await h.emit({ type: 'turn/start', seq: 1, data: { turn: 9 } });
    await h.state.constraintContextMaintenance.runNow('sid-lin', binding);
    assert.equal(h.state.constraintContextMaintenance.status('sid-lin').lastError, 'HOST_COMPACT_BUSY');
    assert.equal(h.state.constraintContextMaintenance.status('sid-lin').timer, true);
    await h.fire('agent/disposed', { agent: h.agent });
    assert.equal(h.state.constraintContextMaintenance.status('sid-lin'), null);
    const callsAtDispose = h.calls();
    await sleep(140);
    assert.equal(h.calls(), callsAtDispose, 'disposed target must not be retried by an orphaned timer');
    assert.equal(h.state.constraintContextMaintenance.status('sid-lin'), null);
  } finally { h.cleanup(); }
});
