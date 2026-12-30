import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachHost } from '../adapter/host-plugin.js';
import { normalizeAuthority, evaluateLeaderTool } from '../adapter/leader-mode-policy.js';
import { HERO_SECTION_TITLE, attachPromptSections, createPromptAuthorityCache, buildPrompt } from '../adapter/prompt-composer.js';

class FakeHarnessError extends Error {
  constructor(message, code, options = undefined) {
    super(message, options);
    this.name = 'HarnessError';
    this.code = code;
  }
}

function response(requestId, outcome = 'continue') {
  return { protocolVersion: '1.0', requestId, outcome, source: 'orleans-authority', actions: [], effects: [], extensions: {} };
}

function makeBus() {
  const listeners = new Map();
  return {
    ctx: {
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
    async emitAsync(event, ...args) {
      return Promise.all([...(listeners.get(event) ?? [])].map((listener) => listener(...args)));
    },
  };
}

function settle(rounds = 8) {
  return new Promise((resolve) => {
    let left = rounds;
    const step = () => { left -= 1; if (left <= 0) resolve(); else setImmediate(step); };
    setImmediate(step);
  });
}

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m288-'));
}

function authorityFor(sid, extra = {}) {
  return {
    sessionId: sid,
    teamId: 'team-a',
    role: 'leader',
    memberId: 'lead',
    authorizable: true,
    code: 'authorizable',
    leaderMode: 'normal',
    leaderModeValid: true,
    leaderModeRevision: 1,
    toolPolicyRevision: 1,
    leaderEpoch: 1,
    commanderWhitelist: ['dmt_*', 'tdb_recall', 'team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'],
    heroToolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'],
    visibleFixedTools: ['dmt_list', 'dmt_create', 'dmt_arrange'],
    ...extra,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function agentFor(sid, name = undefined) {
  const agent = {
    id: sid,
    session: { id: sid },
    ctx: {
      tools: {
        restrictCalls: 0,
        liftCalls: 0,
        getAll() { return [{ name: 'dmt_list' }, { name: 'dmt_create' }, { name: 'run_code' }, { name: 'read' }]; },
        restrict() {
          this.restrictCalls += 1;
          return () => { this.liftCalls += 1; };
        },
      },
      systemPrompt: {
        current: null,
        section(opts) { this.current = opts; return () => { this.current = null; }; },
      },
      effect() {},
    },
  };
  if (name !== undefined) agent.name = name;
  return agent;
}

async function promptHost({ agents, current, counts, nowRef, config = {} }) {
  const root = tempRoot();
  const bus = makeBus();
  const warnings = [];
  const ctx = {
    ...bus.ctx,
    agents: { list: () => agents },
    logger: { warn(message) { warnings.push(String(message)); } },
    effect() {},
  };
  const client = {
    async authorityStatus(sid) {
      counts.set(sid, (counts.get(sid) ?? 0) + 1);
      const value = typeof current === 'function' ? current(sid) : current.get(sid);
      if (value instanceof Error) throw value;
      return typeof value === 'function' ? value(sid) : value;
    },
    async decideHook(envelope) { return response(envelope.requestId); },
    async observeHook(envelope) { return response(envelope.requestId); },
  };
  const state = await attachHost(ctx, {
    client,
    HarnessErrorCtor: FakeHarnessError,
    registerTools: false,
    forwardHooks: false,
    attachPrompts: true,
    promptPresetFilter: false,
    promptRefreshIntervalMs: 0,
    leaderModePolicy: false,
    teamAutoEnable: false,
    spoolPath: path.join(root, 'spool.jsonl'),
    now: () => nowRef.value,
    ...config,
  });
  const cleanup = () => {
    try { state.dispose?.(); } catch { /* best effort */ }
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { state, bus, warnings, cleanup };
}

test('m288 execution: one fresh authority snapshot per leader tool, member unchanged, no cache across calls or concurrent tools', async () => {
  const root = tempRoot();
  const bus = makeBus();
  let mode = 'normal';
  let script = null;
  const authorities = [];
  let decisions = 0;
  const client = {
    async decideHook(envelope) {
      decisions += 1;
      return response(envelope.requestId);
    },
    async observeHook(envelope) { return response(envelope.requestId); },
    authorityStatus(sid) {
      authorities.push(sid);
      if (script) return script(sid);
      return Promise.resolve(authorityFor(sid, { leaderMode: mode }));
    },
  };
  const leader = agentFor('s-leader');
  const member = agentFor('s-member');
  const state = await attachHost(bus.ctx, {
    client,
    HarnessErrorCtor: FakeHarnessError,
    registerTools: false,
    forwardHooks: true,
    attachPrompts: false,
    teamAutoEnable: false,
    spoolPath: path.join(root, 'spool.jsonl'),
    budgetMs: 1000,
    resolveBinding: async (sid) => sid === 's-leader'
      ? { managed: true, teamId: 'team-a', role: 'leader' }
      : { managed: true, teamId: 'team-a', role: 'member', memberId: 'developer-1' },
  });
  let invoked = 0;
  const next = async () => { invoked += 1; return { kind: 'allow' }; };
  try {
    assert.equal((await bus.emitAsync('tools/pre-execute', { callId: 'l1', name: 'dmt_list', arguments: {}, agent: leader }, next))[0].kind, 'allow');
    assert.equal(authorities.filter((sid) => sid === 's-leader').length, 1);
    assert.equal(leader.ctx.tools.restrictCalls, 0);
    assert.equal(invoked, 1);

    assert.equal((await bus.emitAsync('tools/pre-execute', { callId: 'l2', name: 'dmt_list', arguments: {}, agent: leader }, next))[0].kind, 'allow');
    assert.equal(authorities.filter((sid) => sid === 's-leader').length, 2, 'second call uses a new authority GET');
    assert.equal(invoked, 2);

    const both = await Promise.all([
      bus.emitAsync('tools/pre-execute', { callId: 'lc1', name: 'dmt_list', arguments: {}, agent: leader }, next),
      bus.emitAsync('tools/pre-execute', { callId: 'lc2', name: 'dmt_list', arguments: {}, agent: leader }, next),
    ]);
    assert.equal(both.every((result) => result[0].kind === 'allow'), true);
    assert.equal(authorities.filter((sid) => sid === 's-leader').length, 4, 'concurrent leader calls do not share authorization');
    assert.equal(invoked, 4);

    assert.equal((await bus.emitAsync('tools/pre-execute', { callId: 'm1', name: 'dmt_list', arguments: {}, agent: member }, next))[0].kind, 'allow');
    assert.equal(authorities.filter((sid) => sid === 's-member').length, 1);
    assert.equal(member.ctx.tools.restrictCalls, 0);
    assert.equal(invoked, 5);

    mode = 'commander';
    assert.equal((await bus.emitAsync('tools/pre-execute', { callId: 'l3', name: 'dmt_list', arguments: {}, agent: leader }, next))[0].kind, 'allow');
    assert.equal(authorities.filter((sid) => sid === 's-leader').length, 5);
    assert.equal(leader.ctx.tools.restrictCalls, 1);
    assert.equal(invoked, 6);
    assert.equal(decisions, 6);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m288 execution fail-closed matrix keeps nextInvoked zero and never applies invalid or unavailable authority', async () => {
  const root = tempRoot();
  const bus = makeBus();
  let nextAuthority = null;
  let gets = 0;
  let decisions = 0;
  const client = {
    async decideHook(envelope) { decisions += 1; return response(envelope.requestId); },
    async observeHook(envelope) { return response(envelope.requestId); },
    authorityStatus(sid) {
      gets += 1;
      const raw = nextAuthority;
      return typeof raw === 'function' ? raw(sid) : Promise.resolve(raw);
    },
  };
  const agent = agentFor('s-fail');
  const state = await attachHost(bus.ctx, {
    client,
    HarnessErrorCtor: FakeHarnessError,
    registerTools: false,
    forwardHooks: true,
    attachPrompts: false,
    teamAutoEnable: false,
    spoolPath: path.join(root, 'spool.jsonl'),
    budgetMs: 1000,
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }),
  });
  let invoked = 0;
  const next = async () => { invoked += 1; return { kind: 'allow' }; };
  const expectDenied = async (raw, codes, label) => {
    nextAuthority = raw;
    const before = gets;
    await assert.rejects(
      () => bus.emitAsync('tools/pre-execute', { callId: label, name: 'dmt_list', arguments: {}, agent }, next),
      (error) => codes.includes(error.mossCode || error.code),
      label,
    );
    assert.equal(gets, before + 1, label + ' uses one GET');
    assert.equal(invoked, 0, label + ' never invokes next');
    assert.equal(decisions, 0, label + ' never forwards to Host');
    assert.equal(agent.ctx.tools.restrictCalls, 0, label + ' never applies a restriction');
  };
  try {
    await expectDenied(authorityFor('s-fail', { authorizable: false, code: 'authority_stale' }), ['authority_stale'], 'stale');
    await expectDenied(authorityFor('s-fail', { authorizable: false, code: 'denied' }), ['denied'], 'deny');
    await expectDenied(authorityFor('s-fail', { leaderMode: 'hero', leaderModeValid: false }), ['leader_mode_state_invalid'], 'invalid');
    await expectDenied(authorityFor('s-fail', { leaderMode: 'commander', commanderWhitelist: null }), ['authority_unknown'], 'malformed-policy');
    await expectDenied(() => Promise.reject(Object.assign(new Error('timeout'), { code: 'authority_timeout' })), ['authority_unavailable'], 'timeout');
    await expectDenied(() => Promise.reject(new Error('unavailable')), ['authority_unavailable'], 'unavailable');
    await expectDenied(() => Promise.resolve(null), ['authority_unavailable'], 'malformed-response');
    await expectDenied({}, ['authority_unavailable'], 'empty-object');
    await expectDenied({ role: '' }, ['authority_unavailable'], 'empty-role');
    await expectDenied(authorityFor('s-fail', { role: 'owner' }), ['authority_unavailable'], 'unknown-role');
    await expectDenied({ role: 'member', authorizable: true, leaderMode: 'normal', leaderModeValid: true }, ['authority_unavailable'], 'missing-sid-team');
    await expectDenied(authorityFor('s-fail', { sessionId: '', role: 'member', memberId: 'developer-1' }), ['authority_unavailable'], 'empty-sid');
    await expectDenied(authorityFor('s-fail', { teamId: '', role: 'member', memberId: 'developer-1' }), ['authority_unavailable'], 'empty-team');
    await expectDenied(authorityFor('s-fail', { role: 'member', memberId: 42 }), ['authority_unavailable'], 'member-id-type');
    await expectDenied(authorityFor('s-fail', { role: 'member', memberId: 'developer-1', authorizable: false, code: 'denied' }), ['denied'], 'member-denied');
    await expectDenied({ ...authorityFor('s-fail', { role: 'member', memberId: 'developer-1' }), authorizable: undefined }, ['authority_stale'], 'missing-authorizable');
    await expectDenied(authorityFor('s-fail', { leaderMode: 'bogus', leaderModeValid: true }), ['leader_mode_state_invalid'], 'unknown-mode');
    await expectDenied(authorityFor('s-fail', { leaderMode: 42, leaderModeValid: true }), ['leader_mode_state_invalid'], 'non-string-mode');
    await expectDenied({ ...authorityFor('s-fail'), leaderModeValid: undefined }, ['leader_mode_state_invalid'], 'missing-mode-valid');
    await expectDenied(authorityFor('s-other'), ['authority_unavailable'], 'session-mismatch');
    for (const role of ['member', 'reviewer', 'analyst']) {
      const legal = normalizeAuthority(authorityFor('s-fail', { role, memberId: 'developer-1' }));
      assert.equal(evaluateLeaderTool(legal, 'dmt_list').allowed, true, role);
    }
    assert.equal(agent.ctx.tools.restrictCalls, 0);
    assert.equal(state.leaderSurface.applied.size, 0);
    nextAuthority = authorityFor('s-fail', { role: 'member', memberId: 'developer-1' });
    assert.equal((await bus.emitAsync('tools/pre-execute', { callId: 'legal-member', name: 'dmt_list', arguments: {}, agent }, next))[0].kind, 'allow');
    assert.equal(invoked, 1);
    assert.equal(decisions, 1);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m288 execution: abort, dispose, replacement and reentrant disposal reject without forwarding or next', async () => {
  const setup = async (sid, role = 'leader') => {
    const root = tempRoot();
    const bus = makeBus();
    const pending = [];
    let gets = 0;
    let decisions = 0;
    let invoked = 0;
    const client = {
      async decideHook(envelope) { decisions += 1; return response(envelope.requestId); },
      async observeHook(envelope) { return response(envelope.requestId); },
      authorityStatus(id) {
        gets += 1;
        return new Promise((resolve, reject) => pending.push({ id, resolve, reject }));
      },
    };
    const state = await attachHost(bus.ctx, {
      client,
      HarnessErrorCtor: FakeHarnessError,
      registerTools: false,
      forwardHooks: true,
      attachPrompts: false,
      teamAutoEnable: false,
      spoolPath: path.join(root, 'spool.jsonl'),
      budgetMs: 1000,
      resolveBinding: async () => ({ managed: true, teamId: 'team-a', role, memberId: role === 'leader' ? undefined : 'developer-1' }),
    });
    const next = async () => { invoked += 1; return { kind: 'allow' }; };
    const cleanup = async () => {
      try { await state.dispose(); } catch { /* best effort */ }
      fs.rmSync(root, { recursive: true, force: true });
    };
    return { state, bus, pending, next, cleanup, get gets() { return gets; }, get decisions() { return decisions; }, get invoked() { return invoked; } };
  };
  const terminal = (flags) => (error) => {
    const failure = error?.cause ?? error;
    const actualFlags = Array.isArray(failure?.flags) ? failure.flags : [];
    return (error?.mossCode || error?.code) === 'authority_unknown' && failure?.nonPolicy === true && failure?.retryable === false && actualFlags.includes('leader-mode') && flags.every((flag) => actualFlags.includes(flag));
  };
  const waitPending = async (s, count) => { while (s.pending.length < count) await settle(1); };

  const aborted = await setup('s-abort');
  try {
    const agent = agentFor('s-abort');
    const controller = new AbortController();
    const run = aborted.bus.emitAsync('tools/pre-execute', { callId: 'abort', name: 'dmt_list', arguments: {}, agent, signal: controller.signal }, aborted.next);
    await waitPending(aborted, 1);
    controller.abort();
    aborted.pending.shift().resolve(authorityFor('s-abort'));
    await assert.rejects(() => run, (error) => (error.mossCode || error.code) === 'cancelled' && (error.cause ?? error).nonPolicy === true && (error.cause ?? error).retryable === false && (error.cause ?? error).flags.includes('cancelled'));
    await settle();
    assert.equal(aborted.gets, 1);
    assert.equal(aborted.invoked, 0);
    assert.equal(aborted.decisions, 0);
    assert.equal(agent.ctx.tools.restrictCalls, 0);
    assert.equal(aborted.state.leaderSurface.applied.size, 0);
    assert.ok(aborted.state.stats.preError >= 1);
  } finally {
    await aborted.cleanup();
  }

  const disposed = await setup('s-disposed');
  try {
    const agent = agentFor('s-disposed');
    const run = disposed.bus.emitAsync('tools/pre-execute', { callId: 'disposed', name: 'dmt_list', arguments: {}, agent }, disposed.next);
    await waitPending(disposed, 1);
    await disposed.bus.emitAsync('agent/disposed', { agent });
    disposed.pending.shift().resolve(authorityFor('s-disposed'));
    await assert.rejects(() => run, terminal(['session_disposed']));
    await settle();
    assert.equal(disposed.gets, 1);
    assert.equal(disposed.invoked, 0);
    assert.equal(disposed.decisions, 0);
    assert.equal(agent.ctx.tools.restrictCalls, 0);
    assert.equal(disposed.state.leaderSurface.applied.size, 0);
    assert.equal(disposed.state.trackedAgentsCount, 0);
    assert.equal(disposed.state.leaderSurface.counters.skipped, 1);
    assert.ok(disposed.state.stats.preError >= 1);
  } finally {
    await disposed.cleanup();
  }

  const stopped = await setup('s-stopped');
  try {
    const agent = agentFor('s-stopped');
    const run = stopped.bus.emitAsync('tools/pre-execute', { callId: 'stopped', name: 'dmt_list', arguments: {}, agent }, stopped.next);
    await waitPending(stopped, 1);
    await stopped.state.dispose();
    stopped.pending.shift().resolve(authorityFor('s-stopped'));
    await assert.rejects(() => run, terminal(['session_disposed']));
    await settle();
    assert.equal(stopped.gets, 1);
    assert.equal(stopped.invoked, 0);
    assert.equal(stopped.decisions, 0);
    assert.equal(agent.ctx.tools.restrictCalls, 0);
    assert.equal(stopped.state.leaderSurface.applied.size, 0);
    assert.equal(stopped.state.trackedAgentsCount, 0);
    assert.equal(stopped.state.leaderSurface.counters.skipped, 1);
    assert.ok(stopped.state.stats.preError >= 1);
  } finally {
    await stopped.cleanup();
  }

  const memberDisposed = await setup('s-member-disposed', 'member');
  try {
    const agent = agentFor('s-member-disposed');
    const run = memberDisposed.bus.emitAsync('tools/pre-execute', { callId: 'member-disposed', name: 'dmt_list', arguments: {}, agent }, memberDisposed.next);
    await waitPending(memberDisposed, 1);
    await memberDisposed.bus.emitAsync('agent/disposed', { agent });
    memberDisposed.pending.shift().resolve(authorityFor('s-member-disposed', { role: 'member', memberId: 'developer-1' }));
    await assert.rejects(() => run, terminal(['session_disposed']));
    await settle();
    assert.equal(memberDisposed.gets, 1);
    assert.equal(memberDisposed.invoked, 0);
    assert.equal(memberDisposed.decisions, 0);
    assert.equal(agent.ctx.tools.restrictCalls, 0);
    assert.equal(memberDisposed.state.leaderSurface.applied.size, 0);
    assert.equal(memberDisposed.state.trackedAgentsCount, 0);
    assert.equal(memberDisposed.state.leaderSurface.counters.skipped, 1);
    assert.ok(memberDisposed.state.stats.preError >= 1);
  } finally {
    await memberDisposed.cleanup();
  }

  const replaced = await setup('s-replaced');
  try {
    const oldAgent = agentFor('s-replaced');
    const newAgent = agentFor('s-replaced');
    const oldRun = replaced.bus.emitAsync('tools/pre-execute', { callId: 'old', name: 'dmt_list', arguments: {}, agent: oldAgent }, replaced.next);
    const newRun = replaced.bus.emitAsync('tools/pre-execute', { callId: 'new', name: 'dmt_list', arguments: {}, agent: newAgent }, replaced.next);
    await waitPending(replaced, 2);
    const oldPending = replaced.pending.find((item) => item.resolve && replaced.pending.indexOf(item) === 0);
    const newPending = replaced.pending[1];
    newPending.resolve(authorityFor('s-replaced', { leaderMode: 'commander' }));
    const newResult = await newRun;
    assert.equal(newResult[0].kind, 'allow');
    assert.equal(replaced.invoked, 1);
    assert.equal(replaced.decisions, 1);
    assert.equal(newAgent.ctx.tools.restrictCalls, 1);
    assert.equal(oldAgent.ctx.tools.restrictCalls, 0);
    assert.equal(replaced.state.leaderSurface.applied.get('s-replaced').agent, newAgent);
    oldPending.resolve(authorityFor('s-replaced', { leaderMode: 'commander' }));
    await assert.rejects(() => oldRun, terminal(['session_disposed']));
    await settle();
    assert.equal(replaced.gets, 2);
    assert.equal(replaced.invoked, 1);
    assert.equal(replaced.decisions, 1);
    assert.equal(newAgent.ctx.tools.restrictCalls, 1);
    assert.equal(newAgent.ctx.tools.liftCalls, 0);
    assert.equal(oldAgent.ctx.tools.restrictCalls, 0);
    assert.equal(replaced.state.trackedAgentsCount, 1);
    assert.equal(replaced.state.leaderSurface.applied.get('s-replaced').agent, newAgent);
    assert.ok(replaced.state.stats.preError >= 1);
  } finally {
    await replaced.cleanup();
  }

  const reentrant = await setup('s-reentrant');
  try {
    const agent = agentFor('s-reentrant');
    let restrictCalls = 0;
    let liftCalls = 0;
    agent.ctx.tools.restrict = () => {
      restrictCalls += 1;
      void reentrant.bus.emitAsync('agent/disposed', { agent }).catch(() => {});
      return () => { liftCalls += 1; };
    };
    const run = reentrant.bus.emitAsync('tools/pre-execute', { callId: 'reentrant', name: 'dmt_list', arguments: {}, agent }, reentrant.next);
    await waitPending(reentrant, 1);
    reentrant.pending.shift().resolve(authorityFor('s-reentrant', { leaderMode: 'commander' }));
    await assert.rejects(() => run, terminal(['session_disposed']));
    await settle();
    assert.equal(reentrant.gets, 1);
    assert.equal(reentrant.invoked, 0);
    assert.equal(reentrant.decisions, 0);
    assert.equal(restrictCalls, 1);
    assert.equal(liftCalls, 1);
    assert.equal(reentrant.state.trackedAgentsCount, 0);
    assert.equal(reentrant.state.leaderSurface.applied.size, 0);
    assert.equal(reentrant.state.leaderSurface.counters.skipped, 1);
    assert.ok(reentrant.state.stats.preError >= 1);
  } finally {
    await reentrant.cleanup();
  }

  const reentrantDispose = await setup('s-reentrant-dispose');
  try {
    const agent = agentFor('s-reentrant-dispose');
    let restrictCalls = 0;
    let liftCalls = 0;
    agent.ctx.tools.restrict = () => {
      restrictCalls += 1;
      try { void reentrantDispose.state.dispose(); } catch { /* best effort */ }
      return () => { liftCalls += 1; };
    };
    const run = reentrantDispose.bus.emitAsync('tools/pre-execute', { callId: 'reentrant-dispose', name: 'dmt_list', arguments: {}, agent }, reentrantDispose.next);
    await waitPending(reentrantDispose, 1);
    reentrantDispose.pending.shift().resolve(authorityFor('s-reentrant-dispose', { leaderMode: 'commander' }));
    await assert.rejects(() => run, terminal(['session_disposed']));
    await settle();
    assert.equal(reentrantDispose.gets, 1);
    assert.equal(reentrantDispose.invoked, 0);
    assert.equal(reentrantDispose.decisions, 0);
    assert.equal(restrictCalls, 1);
    assert.equal(liftCalls, 1);
    assert.equal(reentrantDispose.state.trackedAgentsCount, 0);
    assert.equal(reentrantDispose.state.leaderSurface.applied.size, 0);
    assert.equal(reentrantDispose.state.leaderSurface.counters.skipped, 1);
    assert.ok(reentrantDispose.state.stats.preError >= 1);
  } finally {
    await reentrantDispose.cleanup();
  }
});
test('m288 prompt TTL: N=2/4/16/64 non-leader templates reuse within 5000ms across reconcile and events, refresh at boundary', async () => {
  for (const n of [2, 4, 16, 64]) {
    const agents = Array.from({ length: n }, (_, i) => agentFor('s-' + String(i).padStart(3, '0')));
    const counts = new Map();
    const nowRef = { value: 0 };
    const current = new Map(agents.map((agent, i) => [agent.id, authorityFor(agent.id, { role: 'member', memberId: 'developer-' + String(i + 1), leaderMode: 'normal' })]));
    const harness = await promptHost({ agents, current, counts, nowRef });
    const total = () => [...counts.values()].reduce((sum, value) => sum + value, 0);
    try {
      assert.equal(harness.state.promptSections.states.attached, n);
      assert.equal(total(), n, 'N=' + n + ' initial fresh prefetch once');
      assert.equal([...counts.values()].every((value) => value === 1), true);
      assert.ok(agents[0].ctx.systemPrompt.current.text().includes('你的角色是 developer'));

      nowRef.value = 2000;
      await harness.state.promptSections.refreshAll();
      assert.equal(total(), n, 'N=' + n + ' first steady tick uses TTL');

      nowRef.value = 4000;
      await harness.bus.emitAsync('tools/change', {});
      await harness.bus.emitAsync('agent-preset/selected', { sessionId: agents[0].id });
      await harness.state.promptSections.refreshAll();
      assert.equal(total(), n, 'N=' + n + ' tools/preset/mixed signals reuse resolved member templates');

      nowRef.value = 4999;
      await harness.state.promptSections.refreshAll();
      assert.equal(total(), n, 'N=' + n + ' 4999ms is still fresh');

      nowRef.value = 5000;
      await harness.state.promptSections.refreshAll();
      assert.equal(total(), n * 2, 'N=' + n + ' exact TTL boundary refreshes each identity once');
      assert.equal([...counts.values()].every((value) => value === 2), true);
      assert.equal(harness.state.promptSections.authorityCache.stats.expired >= n, true);
      assert.equal(harness.state.promptSections.authorityCache.stats.network, n * 2);

      nowRef.value = 5001;
      await harness.bus.emitAsync('tools/change', {});
      assert.equal(total(), n * 2);
    } finally {
      harness.cleanup();
    }
  }
});

test('m288 prompt roles: revocation is fail-closed during fresh GET, leader always revalidates, member promotion waits at most TTL', async () => {
  const n = 16;
  const agents = Array.from({ length: n }, (_, i) => agentFor('s-' + String(i).padStart(3, '0')));
  const counts = new Map();
  const nowRef = { value: 0 };
  const current = new Map(agents.map((agent, i) => [agent.id, i === 0
    ? authorityFor(agent.id, { role: 'leader', memberId: 'lead', leaderMode: 'hero' })
    : authorityFor(agent.id, { role: 'member', memberId: 'developer-' + String(i), leaderMode: 'normal' })]));
  let gate = null;
  let gatedSid = null;
  const harness = await promptHost({
    agents,
    nowRef,
    counts,
    current: (sid) => {
      const raw = current.get(sid);
      if (gate && sid === gatedSid) return gate.promise.then(() => raw);
      return raw;
    },
  });
  const total = () => [...counts.values()].reduce((sum, value) => sum + value, 0);
  const leader = agents[0];
  const ordinary = agents[1];
  try {
    assert.equal(total(), n);
    assert.ok(leader.ctx.systemPrompt.current.text().includes(HERO_SECTION_TITLE));
    assert.equal(ordinary.ctx.systemPrompt.current.text().includes(HERO_SECTION_TITLE), false);
    assert.ok(ordinary.ctx.systemPrompt.current.text().includes('你的角色是 developer'));

    nowRef.value = 300;
    await harness.state.promptSections.refreshAll();
    await harness.bus.emitAsync('tools/change', {});
    await harness.bus.emitAsync('agent-preset/selected', { sessionId: leader.id });
    assert.equal(total(), n + 3, 'each trigger freshly GETs only the leader; 15 resolved members reuse TTL');
    assert.equal(counts.get(leader.id), 4);
    assert.equal(counts.get(ordinary.id), 1);

    current.set(leader.id, authorityFor(leader.id, { role: 'member', memberId: 'developer-99', leaderMode: 'normal' }));
    gate = deferred();
    gatedSid = leader.id;
    const pendingEvent = harness.bus.emitAsync('tools/change', {});
    while (counts.get(leader.id) < 5) await settle(1);
    assert.equal(total(), n + 4);
    const whilePending = leader.ctx.systemPrompt.current.text();
    assert.equal(whilePending.includes(HERO_SECTION_TITLE), false);
    assert.equal(whilePending.includes('你的角色是 leader'), false);
    assert.ok(whilePending.includes('章节·纪律') && whilePending.includes('章节·团队'));
    gate.resolve();
    await pendingEvent;
    await settle();
    gate = null;
    const demoted = leader.ctx.systemPrompt.current.text();
    assert.equal(demoted.includes(HERO_SECTION_TITLE), false);
    assert.equal(demoted.includes('你的角色是 developer'), true);
    assert.equal(harness.state.promptSections.authorityCache.peek(leader.id, leader).role, 'member');

    current.set(leader.id, authorityFor(leader.id, { role: 'leader', memberId: 'lead', leaderMode: 'normal' }));
    nowRef.value = 400;
    await harness.bus.emitAsync('tools/change', {});
    assert.equal(total(), n + 4, 'fresh member template is not refreshed on event before TTL');
    const beforeExpiry = leader.ctx.systemPrompt.current.text();
    assert.equal(beforeExpiry.includes('你的角色是 developer'), true);
    assert.equal(beforeExpiry.includes('你的角色是 leader'), false);

    nowRef.value = 5300;
    await harness.state.promptSections.refreshAll();
    assert.equal(total(), n + 4 + n, 'all expired identities refresh once');
    assert.ok(leader.ctx.systemPrompt.current.text().includes('你的角色是 leader'));
    assert.equal(leader.ctx.systemPrompt.current.text().includes(HERO_SECTION_TITLE), false);

    current.set(ordinary.id, authorityFor(ordinary.id, { role: 'member', memberId: 'reviewer-1', leaderMode: 'normal' }));
    nowRef.value = 5301;
    await harness.bus.emitAsync('tools/change', {});
    assert.equal(ordinary.ctx.systemPrompt.current.text().includes('你的角色是 developer'), true);
    assert.equal(total(), n + 4 + n + 1, 'member developer->reviewer waits inside TTL while the leader still revalidates');
    nowRef.value = 10300;
    await harness.state.promptSections.refreshAll();
    assert.ok(ordinary.ctx.systemPrompt.current.text().includes('你的角色是 reviewer'));
    assert.equal(ordinary.ctx.systemPrompt.current.text().includes('你的角色是 developer'), false);
    assert.equal(total(), n + 4 + n + 1 + n);
    gate = null;
  } finally {
    gate?.resolve();
    harness.cleanup();
  }
});

test('m288 prompt all-leader fanout is deliberately not cached on triggers', async () => {
  const agents = [agentFor('s-a'), agentFor('s-b')];
  const current = new Map(agents.map((agent) => [agent.id, authorityFor(agent.id, { leaderMode: 'normal' })]));
  const counts = new Map();
  const nowRef = { value: 0 };
  const harness = await promptHost({ agents, current, counts, nowRef });
  try {
    assert.equal(counts.get('s-a'), 1);
    nowRef.value = 300;
    await harness.state.promptSections.refreshAll();
    await harness.bus.emitAsync('tools/change', {});
    await harness.bus.emitAsync('agent-preset/selected', { sessionId: 's-a' });
    assert.equal(counts.get('s-a'), 4);
    assert.equal(counts.get('s-b'), 4);
  } finally {
    harness.cleanup();
  }
});

test('m288 prompt failure matrix: unavailable, timeout, stale, invalid and malformed never replay old member or leader templates', async () => {
  const failures = [
    { name: 'unavailable', value: () => Promise.reject(new Error('down')) },
    { name: 'timeout', value: () => Promise.reject(Object.assign(new Error('timeout'), { code: 'authority_timeout' })) },
    { name: 'stale', value: (sid) => authorityFor(sid, { authorizable: false, code: 'authority_stale' }) },
    { name: 'invalid', value: (sid) => authorityFor(sid, { role: 'leader', leaderMode: 'hero', leaderModeValid: false }) },
    { name: 'unknown-mode-with-valid-flag', value: (sid) => authorityFor(sid, { role: 'leader', leaderMode: 'bogus', leaderModeValid: true }) },
    { name: 'member-unknown-mode', value: (sid) => authorityFor(sid, { role: 'member', memberId: 'developer-1', leaderMode: 'bogus', leaderModeValid: true }) },
    { name: 'non-string-mode', value: (sid) => authorityFor(sid, { role: 'leader', leaderMode: 42, leaderModeValid: true }) },
    { name: 'malformed-null', value: () => null },
    { name: 'malformed-empty', value: () => ({}) },
    { name: 'sid-mismatch', value: () => authorityFor('other-session', { role: 'leader', leaderMode: 'hero' }) },
  ];
  for (const item of failures) {
    const agents = [agentFor('s-fail')];
    const counts = new Map();
    const nowRef = { value: 0 };
    let current = authorityFor('s-fail', { role: 'member', memberId: 'developer-1', leaderMode: 'normal' });
    const harness = await promptHost({ agents, current: () => current, counts, nowRef });
    const text = () => agents[0].ctx.systemPrompt.current.text();
    try {
      assert.ok(text().includes('你的角色是 developer'), item.name);
      current = item.value;
      await harness.state.promptSections.reconcile({ forceRefresh: true });
      assert.equal(counts.get('s-fail'), 2, item.name + ' performs a fresh GET');
      const fallback = text();
      assert.ok(fallback.includes('章节·纪律') && fallback.includes('章节·团队'), item.name + ' falls back to shared contract');
      assert.equal(fallback.includes('你的角色是 developer'), false, item.name + ' drops old member prompt');
      assert.equal(fallback.includes('你的角色是 leader'), false, item.name + ' never promotes to leader');
      assert.equal(fallback.includes(HERO_SECTION_TITLE), false, item.name + ' never injects hero');
      assert.equal(harness.state.promptSections.authorityCache.peek('s-fail', agents[0]), null, item.name + ' drops old cache entry');
      await harness.bus.emitAsync('tools/change', {});
      assert.equal(counts.get('s-fail'), 3, item.name + ' has no negative cache');
      current = authorityFor('s-fail', { role: 'member', memberId: 'reviewer-1', leaderMode: 'normal' });
      await harness.bus.emitAsync('tools/change', {});
      assert.equal(counts.get('s-fail'), 4, item.name + ' recovers with a fresh GET');
      assert.ok(text().includes('你的角色是 reviewer'), item.name + ' recovery');
      if (item.name === 'sid-mismatch') assert.equal(harness.state.promptSections.authorityCache.stats.sidMismatch, 2);
    } finally {
      harness.cleanup();
    }
  }
});

test('m288 prompt leader hero failure invalidates immediately; invalid TTL falls back to 5000', async () => {
  for (const rawTtl of [-1, 'bad']) {
    const agents = [agentFor('s-leader')];
    const counts = new Map();
    const nowRef = { value: 0 };
    let current = () => authorityFor('s-leader', { role: 'leader', leaderMode: 'hero' });
    const harness = await promptHost({
      agents, current: () => current(), counts, nowRef,
      config: { promptAuthorityTtlMs: rawTtl, leaderModePolicy: false },
    });
    const text = () => agents[0].ctx.systemPrompt.current.text();
    try {
      assert.ok(text().includes(HERO_SECTION_TITLE));
      assert.equal(counts.get('s-leader'), 1);
      assert.equal(harness.state.promptSections.authorityCache.ttlMs, 5000);
      nowRef.value = 300;
      await harness.state.promptSections.refreshAll();
      assert.equal(counts.get('s-leader'), 2, 'leader revalidates on every trigger');
      current = () => Promise.reject(Object.assign(new Error('down'), { code: 'authority_unavailable' }));
      await harness.bus.emitAsync('tools/change', {});
      assert.equal(counts.get('s-leader'), 3);
      const fallback = text();
      assert.equal(fallback.includes(HERO_SECTION_TITLE), false);
      assert.equal(fallback.includes('你的角色是 leader'), false);
      assert.ok(fallback.includes('章节·纪律') && fallback.includes('章节·团队'));
      assert.equal(harness.state.promptSections.authorityCache.peek('s-leader', agents[0]), null);
    } finally {
      harness.cleanup();
    }
  }
});

test('m288 prompt TTL=0 disables both network reuse and readable cache entries', async () => {
  const agents = [agentFor('s-zero')];
  const counts = new Map();
  const nowRef = { value: 0 };
  let calls = 0;
  const raw = authorityFor('s-zero', { role: 'member', memberId: 'developer-1' });
  const harness = await promptHost({
    agents, current: () => { calls += 1; return raw; }, counts, nowRef,
    config: { promptAuthorityTtlMs: 0, leaderModePolicy: false },
  });
  try {
    assert.equal(harness.state.promptSections.authorityCache.ttlMs, 0);
    assert.equal(calls, 1);
    assert.equal(harness.state.promptSections.authorityCache.peek('s-zero', agents[0]), null);
    const initial = agents[0].ctx.systemPrompt.current.text();
    assert.ok(initial.includes('章节·纪律') && initial.includes('章节·团队'));
    assert.equal(initial.includes('你的角色是 developer'), false);
    nowRef.value = 300;
    await harness.state.promptSections.refreshAll();
    assert.equal(calls, 2);
    assert.equal(harness.state.promptSections.authorityCache.peek('s-zero', agents[0]), null);
    assert.equal(agents[0].ctx.systemPrompt.current.text().includes('你的角色是 developer'), false);
    nowRef.value = 301;
    await harness.bus.emitAsync('tools/change', {});
    assert.equal(calls, 3);
    assert.equal(harness.state.promptSections.authorityCache.peek('s-zero', agents[0]), null);
  } finally {
    harness.cleanup();
  }
  const agent = agentFor('s-zero');
  let directCalls = 0;
  const counted = createPromptAuthorityCache({ getAuthority: async (sid) => { directCalls += 1; return authorityFor(sid, { role: 'member', memberId: 'developer-1' }); }, ttlMs: 0 });
  await counted.refresh('s-zero', agent);
  assert.equal(counted.peek('s-zero', agent), null);
  await counted.refresh('s-zero', agent);
  assert.equal(directCalls, 2);
  assert.equal(counted.ttlMs, 0);
  assert.equal(counted.peek('s-zero', agent), null);
});

test('m288 prompt cache single-flight waiter abort leaves shared request alive; late/dispose/replacement cannot commit', async () => {
  const pending = [];
  let calls = 0;
  const getAuthority = (sid, agent, options = {}) => {
    calls += 1;
    return new Promise((resolve, reject) => pending.push({ sid, agent, signal: options.signal, resolve, reject }));
  };
  let nowMs = 0;
  const cache = createPromptAuthorityCache({ getAuthority, now: () => nowMs, ttlMs: 5000, maxEntries: 4 });
  const a = agentFor('s-shared');
  const controller = new AbortController();
  const first = cache.refresh('s-shared', a, { signal: controller.signal });
  const second = cache.refresh('s-shared', a);
  while (calls < 1) await settle(1);
  assert.equal(calls, 1);
  controller.abort();
  await assert.rejects(() => first, (error) => error.name === 'AbortError');
  assert.equal(pending[0].signal.aborted, false, 'one waiter abort does not abort the shared request');
  pending.shift().resolve(authorityFor('s-shared', { role: 'member', memberId: 'developer-1' }));
  const raw = await second;
  assert.equal(raw.memberId, 'developer-1');
  assert.equal(cache.stats.joins, 1);
  assert.equal(cache.stats.aborted, 1);
  assert.equal(cache.stats.network, 1);
  assert.equal(cache.peek('s-shared', a), raw);
  nowMs = 4999;
  assert.equal(await cache.refresh('s-shared', a), raw);
  assert.equal(calls, 1);
  nowMs = 5000;
  const refreshed = cache.refresh('s-shared', a);
  while (calls < 2) await settle(1);
  pending.shift().resolve(authorityFor('s-shared', { role: 'member', memberId: 'developer-2' }));
  assert.equal((await refreshed).memberId, 'developer-2');
  assert.equal(calls, 2);

  const agentA = agentFor('s-replace');
  const agentB = agentFor('s-replace');
  const oldRun = cache.refresh('s-replace', agentA);
  while (calls < 3) await settle(1);
  const old = pending.shift();
  const newRun = cache.refresh('s-replace', agentB);
  while (calls < 4) await settle(1);
  const replacement = pending.shift();
  assert.equal(old.signal.aborted, true);
  assert.equal(replacement.signal.aborted, false);
  old.resolve(authorityFor('s-replace', { role: 'leader', leaderMode: 'hero' }));
  await assert.rejects(() => oldRun, (error) => error.code === 'authority_stale_response');
  assert.equal(cache.peek('s-replace', agentA), null);
  replacement.resolve(authorityFor('s-replace', { role: 'member', memberId: 'reviewer-1' }));
  assert.equal((await newRun).memberId, 'reviewer-1');
  assert.equal(cache.peek('s-replace', agentB).memberId, 'reviewer-1');
  assert.equal(cache.peek('s-replace', agentA), null);

  nowMs = 10000;
  const doomed = cache.refresh('s-replace', agentB);
  while (calls < 5) await settle(1);
  const late = pending.shift();
  cache.clear();
  assert.equal(late.signal.aborted, true);
  late.resolve(authorityFor('s-replace', { role: 'leader', leaderMode: 'hero' }));
  await assert.rejects(() => doomed, (error) => error.code === 'authority_stale_response');
  assert.equal(cache.size(), 0);
  assert.equal(cache.stats.staleResponses >= 2, true);
  assert.equal(cache.stats.sidMismatch, 0);
});

test('m288 prompt cache bounds, prune, forget, pre-aborted waiter and session mismatch', async () => {
  const agents = [agentFor('s1'), agentFor('s2'), agentFor('s3')];
  let calls = 0;
  const cache = createPromptAuthorityCache({
    getAuthority: async (sid) => { calls += 1; return authorityFor(sid, { role: 'member', memberId: 'developer-1' }); },
    maxEntries: 2,
    ttlMs: 5000,
  });
  await cache.refresh('s1', agents[0]);
  await cache.refresh('s2', agents[1]);
  assert.equal(cache.size(), 2);
  await cache.refresh('s3', agents[2]);
  assert.equal(cache.size(), 2);
  assert.equal(cache.stats.evicted, 1);
  assert.equal(cache.peek('s1', agents[0]), null);
  cache.prune(new Set([agents[1]]));
  assert.equal(cache.size(), 1);
  assert.equal(cache.peek('s2', agents[1]).role, 'member');
  cache.forget(agents[1], 's2');
  assert.equal(cache.size(), 0);
  await assert.rejects(() => cache.refresh('s2', agents[1]), (error) => error.code === 'authority_identity_invalid');
  const before = calls;
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(() => cache.refresh('s3', agents[2], { signal: aborted.signal }), (error) => error.name === 'AbortError');
  assert.equal(calls, before);
  cache.clear();
  agents[0].ctx.systemPrompt.current = null;

  const mismatch = createPromptAuthorityCache({ getAuthority: async () => authorityFor('wrong-sid'), ttlMs: 5000 });
  const target = agentFor('right-sid');
  await assert.rejects(() => mismatch.refresh('right-sid', target), (error) => error.code === 'authority_session_mismatch');
  assert.equal(mismatch.size(), 0);
  assert.equal(mismatch.stats.sidMismatch, 1);
  assert.equal(mismatch.peek('right-sid', target), null);
});

test('m288 prompt agent disposal aborts pending authority and dispose clears all cache entries', async () => {
  const agents = [agentFor('s-dispose-a', 'developer-1'), agentFor('s-dispose-b', 'developer-2')];
  const presets = new Map(agents.map((agent) => [agent.ctx, 'moss-team']));
  const registry = { composedPreset: (target) => presets.get(target) };
  for (const agent of agents) agent.ctx.reflect = { get: (name) => name === 'agentPresets' ? registry : undefined };
  const bus = makeBus();
  const pending = [];
  const warnings = [];
  const ctx = {
    ...bus.ctx,
    agents: { list: () => agents },
    logger: { warn(message) { warnings.push(String(message)); } },
    effect() {},
  };
  const attached = attachPromptSections(ctx, {
    getAuthority: (sid, agent, options = {}) => new Promise((resolve, reject) => pending.push({ sid, agent, signal: options.signal, resolve, reject })),
    authorityCacheMaxEntries: 8,
    reconcileIntervalMs: 0,
    onWarning: (message) => warnings.push(message),
  });
  try {
    assert.equal(pending.length, 2);
    assert.equal(attached.authorityCache.size(), 2);
    const old = pending.find((item) => item.sid === 's-dispose-a');
    await bus.emitAsync('agent/disposed', { agent: agents[0] });
    assert.equal(old.signal.aborted, true);
    assert.equal(attached.authorityCache.size(), 1);
    assert.equal(attached.authorityCache.peek('s-dispose-a', agents[0]), null);
    old.resolve(authorityFor('s-dispose-a', { role: 'leader', leaderMode: 'hero' }));
    await settle();
    assert.equal(attached.authorityCache.peek('s-dispose-a', agents[0]), null);
    assert.equal(agents[0].ctx.systemPrompt.current, null);
    const remaining = pending.find((item) => item.sid === 's-dispose-b');
    remaining.resolve(authorityFor('s-dispose-b', { role: 'member', memberId: 'developer-1' }));
    await attached.whenIdle();
    assert.equal(attached.authorityCache.size(), 1);
    assert.equal(agents[1].ctx.systemPrompt.current.text().includes('你的角色是 developer'), true);
    attached.dispose();
    assert.equal(attached.authorityCache.size(), 0);
    assert.equal(agents[1].ctx.systemPrompt.current, null);
  } finally {
    attached.dispose();
  }
});

test('m288 execution never reads the prompt presentation cache', async () => {
  const root = tempRoot();
  const bus = makeBus();
  const agents = [agentFor('s-leader')];
  let current = authorityFor('s-leader', { role: 'leader', leaderMode: 'normal' });
  let gets = 0;
  let decisions = 0;
  const client = {
    async decideHook(envelope) { decisions += 1; return response(envelope.requestId); },
    async observeHook(envelope) { return response(envelope.requestId); },
    authorityStatus(sid) { gets += 1; return Promise.resolve(current); },
  };
  const ctx = {
    ...bus.ctx,
    agents: { list: () => agents },
    logger: { warn() {} },
    effect() {},
  };
  const state = await attachHost(ctx, {
    client,
    HarnessErrorCtor: FakeHarnessError,
    registerTools: false,
    forwardHooks: true,
    attachPrompts: true,
    promptPresetFilter: false,
    promptRefreshIntervalMs: 0,
    teamAutoEnable: false,
    spoolPath: path.join(root, 'spool.jsonl'),
    budgetMs: 1000,
    promptAuthorityTtlMs: 5000,
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }),
  });
  let invoked = 0;
  const next = async () => { invoked += 1; return { kind: 'allow' }; };
  try {
    assert.equal(gets, 1);
    assert.equal(state.promptSections.authorityCache.peek('s-leader', agents[0]).leaderMode, 'normal');
    current = authorityFor('s-leader', { role: 'leader', leaderMode: 'hero' });
    await assert.rejects(
      () => bus.emitAsync('tools/pre-execute', { callId: 'exec', name: 'team_member', arguments: {}, agent: agents[0] }, next),
      (error) => (error.mossCode || error.code) === 'hero-tool-forbidden',
    );
    assert.equal(gets, 2, 'execution performs a fresh GET instead of consuming the fresh prompt cache');
    assert.equal(invoked, 0);
    assert.equal(decisions, 0);
    assert.equal(state.promptSections.authorityCache.peek('s-leader', agents[0]).leaderMode, 'normal', 'failed execution itself does not forge prompt cache');
    await assert.rejects(
      () => bus.emitAsync('tools/pre-execute', { callId: 'exec2', name: 'team_member', arguments: {}, agent: agents[0] }, next),
      (error) => (error.mossCode || error.code) === 'hero-tool-forbidden',
    );
    assert.equal(gets, 3);
    assert.equal(invoked, 0);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m288 authority schema accepts Host HooksHttp success shapes for every valid role and rejects unbound or stale states', () => {
  const hostShape = (sid, role, extra = {}) => ({
    sessionId: sid,
    teamId: 'team-a',
    role,
    memberId: role === 'leader' ? null : 'member-1',
    initialized: true,
    authorizable: true,
    code: 'authorizable',
    flags: [],
    authoritySeq: 7,
    leaderEpoch: 3,
    leaderSessionId: 's-host-leader',
    leaderMode: 'normal',
    leaderModeValid: true,
    leaderModeRevision: 2,
    policyRevision: '11',
    toolPolicyRevision: 11,
    commanderWhitelist: ['dmt_*'],
    heroToolBlacklist: [],
    visibleFixedTools: ['dmt_list', 'dmt_create'],
    checkedAtMs: 1700000000000,
    ...extra,
  });
  for (const role of ['leader', 'member', 'reviewer', 'analyst']) {
    const sid = role === 'leader' ? 's-host-leader' : 's-host-' + role;
    const normalized = normalizeAuthority(hostShape(sid, role));
    assert.ok(normalized, role);
    assert.equal(normalized.role, role);
    assert.equal(normalized.memberId, role === 'leader' ? '' : 'member-1');
    assert.equal(evaluateLeaderTool(normalized, 'dmt_list').allowed, true, role);
  }
  for (const [code, extra] of [['authority_unbound', { authorizable: false }], ['authority_stale', { authorizable: false }]]) {
    const normalized = normalizeAuthority(hostShape('s-host-leader', 'leader', { code, ...extra }));
    assert.ok(normalized);
    const verdict = evaluateLeaderTool(normalized, 'dmt_list');
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.code, code);
  }
  const invalidMode = normalizeAuthority(hostShape('s-host-leader', 'leader', { leaderMode: 'invalid', leaderModeValid: false }));
  assert.ok(invalidMode);
  assert.equal(invalidMode.leaderModeValid, false);
  assert.equal(evaluateLeaderTool(invalidMode, 'dmt_list').allowed, false);
});
