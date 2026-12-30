import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachHost } from '../adapter/host-plugin.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitUntil = async (predicate, timeoutMs = 2500) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return true; await sleep(8); }
  return Boolean(await predicate());
};

async function makeHarness({ sessions = ['sid-a'], compactImpl = null, pruneImpl = null, initialBackoffMs = 20, maxBackoffMs = 80, timeoutMs = 1000, readEvents = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-e-remaining-'));
  const listeners = new Map();
  const disposed = new Set();
  const calls = Object.fromEntries(sessions.map(id => [id, { compact: 0, prune: 0 }]));
  const visible = Object.fromEntries(sessions.map(id => [id, []]));
  const agents = Object.fromEntries(sessions.map(id => [id, {
    id, name: 'dev-' + id, status: 'idle',
    session: { id, header: { id, name: 'dev-' + id }, seq: 1, deriveMessages: () => visible[id], readEvents: async () => (typeof readEvents[id] === 'function' ? await readEvents[id]() : (readEvents[id] ?? [])) },
    ctx: {
      reflect: { get: service => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined },
      get: service => {
        if (service === 'tokenMeter') return { async measure() { return { totalTokens: 1000.7 }; }, async contextPressure() { return { contextWindow: 8000 }; } };
        if (service === 'compaction') return { async compactNow(_target, signal) { calls[id].compact += 1; const attempt = calls[id].compact; if (!compactImpl) return { compactionId: `${id}-${attempt}` }; return await compactImpl({ sid: id, attempt, emit: event => emit(id, event), signal }); } };
        if (service === 'toolResultPruner') return { pruneSession(session) { calls[id].prune += 1; if (!pruneImpl) return { pruned: [{ callId: 'c-default' }], charsRemoved: 3 }; return pruneImpl({ sid: id, session, attempt: calls[id].prune }); } };
        return undefined;
      },
      tools: { restrict() { return () => {}; } },
    },
  }]));
  const ctx = {
    on(event, listener) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(listener); return () => {}; },
    tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) { if (name === 'agents') return { list: () => sessions.filter(id => !disposed.has(id)).map(id => agents[id]), get: id => disposed.has(id) ? undefined : agents[id] }; return undefined; },
    logger: { warn() {} },
  };
  const client = {
    async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const bindings = sessions.map(id => ({ managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-' + id, sessionId: id }));
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, forwardHooks: true, registerTools: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    bindings, constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }) },
    constraintMaintenanceInitialBackoffMs: initialBackoffMs, constraintMaintenanceMaxBackoffMs: maxBackoffMs, constraintMaintenanceTimeoutMs: timeoutMs,
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  const emit = async (sid, event, source = null) => {
    const agent = agents[sid];
    if (source !== null) for (const listener of listeners.get('agent/created') ?? []) await listener({ agent, source });
    for (const listener of listeners.get('session/event') ?? []) await listener(agent.session, event);
    await tick();
  };
  const fire = async (kind, payload) => {
    if (kind === 'agent/disposed') { const id = payload?.agent?.id ?? payload?.sessionId ?? payload?.id; if (id) disposed.add(id); }
    for (const listener of listeners.get(kind) ?? []) await listener(payload);
    await tick();
  };
  const projection = sid => state.constraintProjectionProvider({ sessionId: sid, binding: bindings[sessions.indexOf(sid)] });
  const status = sid => state.constraintContextMaintenance.status(sid);
  const cleanup = () => { try { state.dispose(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
  return { dir, state, agents, calls, visible, listeners, emit, fire, projection, status, cleanup };
}

test('E remaining: replaying the oldest evicted successful compactionId id-0 must not advance generation or regress baseline', async () => {
  const h = await makeHarness({ sessions: ['sid-set'] });
  try {
    const sid = 'sid-set';
    await h.projection(sid);
    let seq = 1;
    await h.emit(sid, { type: 'turn/start', seq: seq++, data: { turn: 1 } });
    for (let index = 0; index < 520; index += 1) {
      const id = 'evict-' + index;
      const turn = 2 + index;
      await h.emit(sid, { type: 'compaction/start', seq: seq++, data: { compactionId: id, turn } });
      await h.emit(sid, { type: 'compaction/summary', seq: seq++, data: { compactionId: id, summary: [] } });
      await h.emit(sid, { type: 'compaction/end', seq: seq++, data: { compactionId: id, turn } });
    }
    let p = await h.projection(sid);
    assert.equal(p.context.compactionGeneration, 520);
    assert.equal(p.context.totalTurns, 0, 'baseline advances to latest compacted turn 521');
    await h.emit(sid, { type: 'turn/start', seq: seq++, data: { turn: 530 } });
    p = await h.projection(sid);
    assert.equal(p.context.compactionGeneration, 520);
    assert.equal(p.context.totalTurns, 9, '530 - baseline 521');

    const evicted = 'evict-0';
    await h.emit(sid, { type: 'compaction/start', seq: seq++, data: { compactionId: evicted, turn: 2 } });
    await h.emit(sid, { type: 'compaction/summary', seq: seq++, data: { compactionId: evicted, summary: [] } });
    await h.emit(sid, { type: 'compaction/end', seq: seq++, data: { compactionId: evicted, turn: 2 } });
    p = await h.projection(sid);
    assert.equal(p.context.compactionGeneration, 520, 'Set512 eviction must not make an already-successful oldest id countable again');
    assert.equal(p.context.totalTurns, 9, 'replaying old id-0 must not regress baseline from 521');
    await h.emit(sid, { type: 'turn/start', seq: seq++, data: { turn: 540 } });
    p = await h.projection(sid);
    assert.equal(p.context.compactionGeneration, 520);
    assert.equal(p.context.totalTurns, 19, '540 - baseline 521 after rejected replay');
  } finally { h.cleanup(); }
});

test('E remaining: automatic timers drive multiple compaction generations, failed new-generation API backs off then retries, same generation dedupes', async () => {
  const h = await makeHarness({ sessions: ['sid-auto'], initialBackoffMs: 25, maxBackoffMs: 50, compactImpl: async ({ sid, attempt, emit }) => {
    if (attempt === 2) throw Object.assign(new Error('writer busy'), { code: 'busy' });
    const id = 'auto-gen-' + attempt;
    await emit({ type: 'compaction/start', data: { compactionId: id, turn: null } });
    await emit({ type: 'compaction/summary', data: { compactionId: id, summary: [{ type: 'text', text: 'summary' }] } });
    await emit({ type: 'compaction/end', data: { compactionId: id, turn: null } });
    return { compactionId: id };
  } });
  try {
    const sid = 'sid-auto';
    await h.emit(sid, { type: 'turn/start', seq: 1, data: { turn: 9 } });
    await h.emit(sid, { type: 'turn/end', seq: 2, data: { turn: 9 } });
    assert.equal(await waitUntil(async () => h.calls[sid].compact >= 1 && h.status(sid)?.lastOutcome === 'compact-applied' && h.status(sid)?.running === false), true);
    let st = h.status(sid);
    assert.equal(st.generation, 1);
    assert.equal(st.attempts, 0);
    let p = await h.projection(sid);
    assert.equal(p.context.compactionGeneration, 1);
    assert.equal(p.context.totalTurns, 0);
    await h.emit(sid, { type: 'turn/start', seq: 3, data: { turn: 18 } });
    await h.emit(sid, { type: 'turn/end', seq: 4, data: { turn: 18 } });
    assert.equal(await waitUntil(async () => h.calls[sid].compact >= 2 && h.status(sid)?.lastOutcome === 'failed' && h.status(sid)?.running === false), true);
    st = h.status(sid);
    assert.equal(h.calls[sid].compact, 2);
    assert.equal(st.lastError, 'HOST_COMPACT_BUSY');
    assert.equal(st.attempts, 1);
    assert.equal(st.backoffMs, 25);
    assert.equal(st.timer, true);
    p = await h.projection(sid);
    assert.equal(p.context.compactionGeneration, 1, 'failed new-generation compact does not advance lineage');
    assert.equal(p.context.totalTurns, 9, 'failed compact keeps baseline at 9');
    assert.equal(await waitUntil(async () => h.calls[sid].compact >= 3 && h.status(sid)?.generation === 2 && h.status(sid)?.lastOutcome === 'compact-applied' && h.status(sid)?.running === false, 3000), true);
    st = h.status(sid);
    assert.equal(st.lastError, null);
    assert.equal(st.attempts, 0);
    assert.equal(st.backoffMs, 25);
    p = await h.projection(sid);
    assert.equal(p.context.compactionGeneration, 2);
    assert.equal(p.context.totalTurns, 0);
    await h.emit(sid, { type: 'turn/start', seq: 5, data: { turn: 20 } });
    await h.emit(sid, { type: 'turn/end', seq: 6, data: { turn: 20 } });
    await sleep(80);
    assert.equal(h.calls[sid].compact, 3, 'same generation below keep threshold must not compact again');
    assert.equal(h.status(sid).generation, 2);
  } finally { h.cleanup(); }
});

test('E remaining: persistence failure after successful end backs off automatically without duplicate compaction and later clears lastError', async () => {
  const h = await makeHarness({ sessions: ['sid-persist'], initialBackoffMs: 25, maxBackoffMs: 50, compactImpl: async ({ sid, emit }) => {
    await emit({ type: 'compaction/start', data: { compactionId: 'persist-once', turn: null } });
    await emit({ type: 'compaction/summary', data: { compactionId: 'persist-once', summary: [] } });
    await emit({ type: 'compaction/end', data: { compactionId: 'persist-once', turn: null } });
    throw Object.assign(new Error('persistence flush failed'), { code: 'persistence' });
  } });
  try {
    const sid = 'sid-persist';
    await h.emit(sid, { type: 'turn/start', seq: 1, data: { turn: 9 } });
    await h.state.constraintContextMaintenance.runNow(sid, { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-' + sid, sessionId: sid });
    let st = h.status(sid);
    assert.equal(h.calls[sid].compact, 1);
    assert.equal(st.lastOutcome, 'failed');
    assert.equal(st.lastError, 'HOST_COMPACT_PERSISTENCE');
    assert.equal(st.attempts, 1);
    assert.equal(st.backoffMs, 25);
    assert.equal(st.timer, true);
    let p = await h.projection(sid);
    assert.equal(p.context.compactionGeneration, 1, 'logged successful end counts exactly once despite API failure');
    assert.equal(p.context.totalTurns, 0);
    assert.equal(await waitUntil(async () => { const s = h.status(sid); return s && s.running === false && s.timer === false && s.attempts === 0 && s.lastError === null; }, 2000), true);
    st = h.status(sid);
    assert.equal(st.lastOutcome, 'evaluated');
    assert.equal(st.generation, 0, 'scheduler API-success generation stays 0 when persistence failed; lineage projection carries the durable success');
    assert.equal(h.calls[sid].compact, 1, 'backoff retry must not invoke compactNow again');
    p = await h.projection(sid);
    assert.equal(p.context.compactionGeneration, 1);
    assert.equal(p.context.totalTurns, 0);
  } finally { h.cleanup(); }
});

test('E remaining: agent/disposed clears only target scheduler/native state and leaves other session auto scheduling and lineage independent', async () => {
  const h = await makeHarness({ sessions: ['sid-one', 'sid-two'], initialBackoffMs: 60, maxBackoffMs: 120, compactImpl: async ({ sid, attempt, emit }) => {
    if (sid === 'sid-one' && attempt === 1) throw Object.assign(new Error('busy'), { code: 'busy' });
    const id = `${sid}-gen-${attempt}`;
    await emit({ type: 'compaction/start', data: { compactionId: id, turn: null } });
    await emit({ type: 'compaction/summary', data: { compactionId: id, summary: [] } });
    await emit({ type: 'compaction/end', data: { compactionId: id, turn: null } });
    return { compactionId: id };
  } });
  try {
    for (const sid of ['sid-one', 'sid-two']) {
      await h.emit(sid, { type: 'turn/start', seq: 1, data: { turn: 9 } });
      await h.emit(sid, { type: 'turn/end', seq: 2, data: { turn: 9 } });
    }
    assert.equal(await waitUntil(async () => h.calls['sid-one'].compact >= 1 && h.calls['sid-two'].compact >= 1 && h.status('sid-two')?.lastOutcome === 'compact-applied' && h.status('sid-two')?.running === false && h.status('sid-one')?.lastOutcome === 'failed'), true);
    assert.equal(h.status('sid-one').lastError, 'HOST_COMPACT_BUSY');
    assert.equal(h.status('sid-one').timer, true);
    const twoBefore = await h.projection('sid-two');
    assert.equal(twoBefore.context.compactionGeneration, 1);
    assert.equal(twoBefore.context.totalTurns, 0);
    await h.fire('agent/disposed', { agent: h.agents['sid-one'] });
    assert.equal(h.status('sid-one'), null, 'disposing agent sid-one clears only its scheduler/timer');
    assert.equal(h.status('sid-two').generation, 1, 'other session scheduler remains intact');
    assert.equal(h.status('sid-two').timer, false);
    assert.equal(h.state.constraintContextMaintenance.status('sid-two')?.lastOutcome, 'compact-applied');
    await h.emit('sid-two', { type: 'turn/start', seq: 3, data: { turn: 18 } });
    await h.emit('sid-two', { type: 'turn/end', seq: 4, data: { turn: 18 } });
    assert.equal(await waitUntil(async () => h.calls['sid-two'].compact >= 2 && h.status('sid-two')?.generation === 2 && h.status('sid-two')?.lastOutcome === 'compact-applied' && h.status('sid-two')?.running === false, 3000), true);
    const twoAfter = await h.projection('sid-two');
    assert.equal(twoAfter.context.compactionGeneration, 2);
    assert.equal(twoAfter.context.totalTurns, 0);
    assert.equal(h.calls['sid-one'].compact, 1, 'disposed target timer must not retry later');
  } finally { h.cleanup(); }
});

test('E remaining: rule12 prune throw backs off without breaking later automatic maintenance/new generation', async () => {
  let mode = 'throw';
  const h = await makeHarness({ sessions: ['sid-prune'], initialBackoffMs: 25, maxBackoffMs: 50, initialPruneBackoff: 25,
    compactImpl: async ({ sid, attempt, emit }) => {
      const id = `prune-gen-${attempt}`;
      await emit({ type: 'compaction/start', data: { compactionId: id, turn: null } });
      await emit({ type: 'compaction/summary', data: { compactionId: id, summary: [] } });
      await emit({ type: 'compaction/end', data: { compactionId: id, turn: null } });
      return { compactionId: id };
    },
    pruneImpl: () => {
      if (mode === 'throw') throw Object.assign(new Error('pruner denied'), { code: 'pruner denied' });
      return { pruned: [], charsRemoved: 0 };
    },
  });
  try {
    const sid = 'sid-prune';
    h.visible[sid] = [{ role: 'tool', toolCallId: 'c-old' }];
    await h.emit(sid, { type: 'tool/result', seq: 1, data: { turn: 1, message: { toolCallId: 'c-old' } } });
    await h.emit(sid, { type: 'turn/start', seq: 2, data: { turn: 9 } });
    const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-' + sid, sessionId: sid };
    await h.state.constraintContextMaintenance.runNow(sid, binding);
    assert.equal(h.calls[sid].prune, 1);
    let st = h.status(sid);
    assert.equal(st.lastOutcome, 'failed');
    assert.equal(st.timer, true);
    assert.equal(st.attempts, 1);
    assert.equal(st.lastError, 'HOST_PRUNE_FAILED');
    mode = 'skip';
    assert.equal(await waitUntil(async () => { const s = h.status(sid); return s && s.running === false && s.attempts === 0 && s.timer === false && s.lastOutcome === 'evaluated'; }, 2500), true, JSON.stringify({ status: h.status(sid), calls: h.calls[sid] }));
    st = h.status(sid);
    assert.equal(st.lastError, null);
    assert.equal(st.backoffMs, 25);
    const afterRecovery = await h.projection(sid);
    assert.equal(afterRecovery.context.totalTurns, 0);
    const compactBeforeNextGen = h.calls[sid].compact;
    const pruneBeforeNextGen = h.calls[sid].prune;
    h.agents[sid].session.seq = 100;
    await h.emit(sid, { type: 'turn/start', seq: 3, data: { turn: 18 } });
    await h.emit(sid, { type: 'turn/end', seq: 4, data: { turn: 18 } });
    assert.equal(await waitUntil(async () => h.calls[sid].compact > compactBeforeNextGen && h.status(sid)?.lastOutcome === 'compact-applied' && h.status(sid)?.running === false, 3000), true, JSON.stringify({ status: h.status(sid), calls: h.calls[sid] }));
    assert.equal(h.calls[sid].prune, pruneBeforeNextGen + 1);
    assert.equal(h.status(sid).attempts, 0);
    assert.equal(h.status(sid).lastError, null);
    const p = await h.projection(sid);
    assert.equal(p.context.compactionGeneration, 2);
    assert.equal(p.context.totalTurns, 0);
  } finally { h.cleanup(); }
});

test('E remaining: rejected readEvents clears seed single-flight/buffer and a later projection retries without double seeding', async () => {
  let attempts = 0;
  let rejectSeed = true;
  const history = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'compaction/start', seq: 2, data: { compactionId: 'seed-ok', turn: null } },
    { type: 'compaction/summary', seq: 3, data: { compactionId: 'seed-ok', summary: [] } },
    { type: 'compaction/end', seq: 4, data: { compactionId: 'seed-ok', turn: null } },
    { type: 'turn/start', seq: 5, data: { turn: 5 } },
  ];
  const h = await makeHarness({ sessions: ['sid-seed'], readEvents: { 'sid-seed': async () => { attempts += 1; await tick(); if (rejectSeed) throw new Error('readEvents rejected'); return history; } } });
  try {
    const [a, b] = await Promise.all([h.projection('sid-seed'), h.projection('sid-seed')]);
    assert.equal(attempts, 1, 'concurrent projections share one in-flight seed even when it rejects');
    assert.equal(a.context.compactionGeneration ?? undefined, undefined);
    assert.equal(b.context.compactionGeneration ?? undefined, undefined);
    assert.equal(h.status('sid-seed'), null, 'seed failure alone creates no maintenance scheduler/timer');
    rejectSeed = false;
    const retry = await h.projection('sid-seed');
    assert.equal(attempts, 2, 'failed seed released in-flight map so later projection retries');
    assert.equal(retry.context.compactionGeneration, 1);
    assert.equal(retry.context.totalTurns, 4);
    await h.emit('sid-seed', { type: 'turn/start', seq: 6, data: { turn: 6 } });
    const live = await h.projection('sid-seed');
    assert.equal(live.context.compactionGeneration, 1, 'live turn after retry does not double count seeded success');
    assert.equal(live.context.totalTurns, 5);
    assert.equal(attempts, 2, 'initialized session does not re-read events on every projection');
    assert.equal(h.status('sid-seed'), null);
  } finally { h.cleanup(); }
});
