import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachHost } from '../adapter/host-plugin.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';

test('T5b readyToRest default projection from Host: turn/start reads Host MemberState through default projection, archives then clears via Host owner endpoints', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-ready-rest-'));
  const archives = [];
  const calls = [];
  let ready = true;
  const member = { id: 'sid-dev', name: 'dev-1', session: { id: 'sid-dev', header: { id: 'sid-dev', name: 'dev-1' } }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, tools: { restrict() { return () => {}; } } } };
  const agents = [member];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, method: options.method, query: parsed.search, headers: options.headers, body: options.body ? JSON.parse(options.body) : null });
    if (parsed.pathname.endsWith('/collaboration') && options.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ teamId: 'team-a', rosterRevision: 3, leader: { leaderEpoch: 2 } }) };
    }
    if (parsed.pathname.endsWith('/members/ready-to-rest') && options.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, readyToRest: ready, membershipRevision: 4, rosterRevision: 3, leaderEpoch: 2 }) };
    }
    if (parsed.pathname.endsWith('/members/ready-to-rest') && options.method === 'POST') {
      const body = JSON.parse(options.body);
      const changed = ready !== body.ready;
      ready = body.ready;
      return { ok: true, status: 200, json: async () => ({ ok: true, readyToRest: ready, changed, memberRevision: changed ? 5 : 4, membershipRevision: changed ? 5 : 4, rosterRevision: 3, leaderEpoch: 2 }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const ctx = {
    on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) { if (name === 'agents') return { list: () => agents, get: (id) => agents.find((agent) => agent.id === id) }; return undefined; },
    logger: { warn() {} },
    workspaceRegistry: { archivedSessionIds: [], async archiveSession(sessionId) { archives.push(sessionId); this.archivedSessionIds.push(sessionId); const index = agents.findIndex((agent) => agent.id === sessionId); if (index >= 0) agents.splice(index, 1); return { archived: true }; } },
  };
  const client = { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-test-token-not-real', ownerSessionId: 'sid-lead', fetchImpl,
    bindings: [{ sessionId: 'sid-lead', teamId: 'team-a', role: 'leader' }, { sessionId: 'sid-dev', teamId: 'team-a', role: 'member', memberId: 'dev-1' }],
    constraintStateDir: dir,
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: undefined },
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  try {
    const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-1', sessionId: 'sid-dev' };
    const outcome = await state.constraintHost.observe({ trigger: 'turn/start', sessionId: 'sid-dev', binding, payload: {} });
    assert.equal(outcome.kind, 'evaluated');
    assert.ok(outcome.result, 'rule evaluated using default projection');
    const gets = calls.filter((call) => call.path.endsWith('/members/ready-to-rest') && call.method === 'GET');
    assert.ok(gets.length >= 1, 'default projection reads Host MemberState over owner-authenticated endpoint');
    assert.match(gets[0].query, /memberId=dev-1/);
    assert.match(gets[0].query, /sessionId=sid-dev/);
    assert.equal(gets[0].headers.authorization, 'Bearer owner-test-token-not-real');
    assert.deepEqual(archives, ['sid-dev'], JSON.stringify(outcome).slice(0, 1800));
    const posts = calls.filter((call) => call.path.endsWith('/members/ready-to-rest') && call.method === 'POST');
    assert.equal(posts.length, 1, JSON.stringify(outcome).slice(0, 2400));
    assert.deepEqual(posts[0].body, { memberId: 'dev-1', sessionId: 'sid-dev', ready: false, expectedRosterRevision: 3, expectedLeaderEpoch: 2 });
    assert.equal(ready, false);
  } finally {
    state.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T5b default projection live runtime: AgentRegistry status drives member/roster running, archived filtered, multi-session anyRunning and missing live omitted; tokenMeter/deriveMessages/seq drive context', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-runtime-proj-'));
  const makeAgent = (sid, status, extra = {}) => ({ id: sid, name: sid, status, session: { id: sid, seq: 42, deriveMessages: () => [{ role: 'user' }, { role: 'tool' }, { role: 'tool' }], ...extra.session }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, get: (service) => extra.services?.[service], tools: { restrict() { return () => {}; } } } });
  const running = makeAgent('sid-run', 'running', { services: { tokenMeter: { async measure() { return { totalTokens: 1234 }; }, async contextPressure() { return { pressureTokens: 500, contextWindow: 8000 }; } } } });
  const idle = makeAgent('sid-idle', 'idle');
  const agents = [running, idle];
  const ctx = { on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } }, get(name) { if (name === 'agents') return { list: () => agents, get: (id) => agents.find((agent) => agent.id === id) }; return undefined; }, logger: { warn() {} } };
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/collaboration')) return { ok: true, status: 200, json: async () => ({ rosterRevision: 4, leader: { leaderEpoch: 1 }, members: [
      { memberId: 'dev-1', role: 'member', status: 'active', activeSessionIds: ['sid-run', 'sid-idle'] },
      { memberId: 'dev-2', role: 'member', status: 'active', activeSessionIds: ['sid-missing'] },
      { memberId: 'dev-3', role: 'member', status: 'archived', activeSessionIds: ['sid-idle'] },
      { memberId: 'dev-4', role: 'member', status: 'active', activeSessionIds: ['sid-idle'] },
    ] }) };
    if (parsed.pathname.endsWith('/members/ready-to-rest')) return { ok: true, status: 200, json: async () => ({ ok: true, readyToRest: true, membershipRevision: 7, rosterRevision: 4, leaderEpoch: 1 }) };
    if (parsed.pathname.endsWith('/settings/coop')) return { ok: true, status: 200, json: async () => ({ enabled: false }) };
    if (parsed.pathname.endsWith('/constraint/snapshot')) return { ok: true, status: 200, json: async () => ({ ok: true, teamId: 'team-a', board: { actionableCount: 3, inProgressCount: 2, unassignedInProgressCount: 1, revision: 9 }, discussion: { available: true, hasActiveRound: false, roundRevision: 0, total: 0, pending: 0, awaitingLeader: 0 }, inProgressByAssignee: { 'dev-1': 1 } }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const client = { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-test-token-not-real', ownerSessionId: 'sid-lead', fetchImpl,
    bindings: [{ sessionId: 'sid-lead', teamId: 'team-a', role: 'leader' }, { sessionId: 'sid-run', teamId: 'team-a', role: 'member', memberId: 'dev-1' }],
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: undefined },
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  try {
    const projection = await state.constraintProjectionProvider({ sessionId: 'sid-run', binding: { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-1', sessionId: 'sid-run' } });
    assert.equal(projection.member.running, true);
    assert.equal(projection.member.readyToRest, true);
    assert.equal(projection.member.membershipRevision, 7);
    const byId = Object.fromEntries(projection.roster.members.map((member) => [member.memberId, member]));
    assert.equal(byId['dev-1'].running, true);
    assert.equal(byId['dev-2'].running, undefined, 'member with no live agent must omit running rather than false');
    assert.equal(byId['dev-3'], undefined, 'archived member excluded');
    assert.equal(byId['dev-4'].running, false);
    assert.equal(byId['dev-1'].sessionId, 'sid-run');
    assert.equal(projection.board.actionableCount, 3);
    assert.equal(projection.board.inProgressCount, 2);
    assert.equal(projection.board.unassignedInProgressCount, 1);
    assert.equal(projection.board.revision, 9);
    assert.deepEqual(projection.discussion, { available: true, hasActiveRound: false, roundRevision: 0, total: 0, pending: 0, awaitingLeader: 0 });
    assert.equal(projection.roster.members[0].hasInProgressTask, true);
    assert.equal(projection.roster.members.find((member) => member.memberId === 'dev-4').hasInProgressTask, false);
    assert.equal(projection.roster.runningCount, undefined, 'incomplete live status must omit runningCount');
    assert.equal(projection.member.hasInProgressTask, true);
    assert.deepEqual(projection.context, { contextRevision: 42, toolResultCount: 2, estimatedTokens: 1234, tokenBudget: 8000 });
    assert.equal(projection.coop.enabled, false);
  } finally {
    state.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T5b native rc.4 hooks: session/event turn/start and tool/result feed totalTurns and oldestToolResultAgeTurns; pre-step forwards decision without running maintenance compaction', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-native-hooks-'));
  const handlers = new Map();
  const observed = [];
  const decided = [];
  const agent = { id: 'sid-dev', name: 'dev-1', status: 'idle', session: { id: 'sid-dev', seq: 60, deriveMessages: () => [{ role: 'tool', toolCallId: 'c1' }, { role: 'tool', toolCallId: 'c2' }] }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, tools: { restrict() { return () => {}; } } } };
  const ctx = {
    on(event, listener) { handlers.set(event, listener); return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) { if (name === 'agents') return { list: () => [agent], get: (id) => id === 'sid-dev' ? agent : undefined }; return undefined; }, logger: { warn() {} },
  };
  const client = { async decideHook(e) { decided.push(e); return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { observed.push(e); return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    bindings: [{ sessionId: 'sid-lead', teamId: 'team-a', role: 'leader' }, { sessionId: 'sid-dev', teamId: 'team-a', role: 'member', memberId: 'dev-1' }],
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: undefined },
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  try {
    assert.equal(typeof handlers.get('session/event'), 'function');
    assert.equal(typeof handlers.get('agent/pre-step'), 'function');
    const session = { id: 'sid-dev', seq: 60, session: { id: 'sid-dev' }, agent };
    await handlers.get('session/event')(session, { type: 'turn/start', data: { turn: 1 } });
    await handlers.get('session/event')(session, { type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c1' } } });
    await handlers.get('session/event')(session, { type: 'tool/result', data: { turn: 2, message: { toolCallId: 'c2' } } });
    await handlers.get('session/event')(session, { type: 'turn/start', data: { turn: 4 } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const projection = await state.constraintProjectionProvider({ sessionId: 'sid-dev', binding: { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-1', sessionId: 'sid-dev' } });
    assert.equal(projection.context.contextRevision, 60);
    assert.equal(projection.context.totalTurns, 4);
    assert.equal(projection.context.oldestToolResultAgeTurns, 3);
    let nextCalled = false;
    await handlers.get('agent/pre-step')({ agent, turn: 4, step: 2 }, async () => { nextCalled = true; return 'next'; });
    assert.equal(nextCalled, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(decided.some((item) => item?.hook === 'agent/pre-step' || item?.hookName === 'agent/pre-step'), true, JSON.stringify(decided).slice(0, 500));
  } finally {
    state.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T5b context resume initialization reads historical session events once and ages only current visible surface tool results', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-resume-context-'));
  let visible = [{ role: 'user' }, { role: 'tool', toolCallId: 'c-old-visible' }];
  const agent = {
    id: 'sid-resume', name: 'dev-1', status: 'idle',
    session: {
      id: 'sid-resume', seq: 91,
      deriveMessages: () => visible,
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'tool/result', seq: 2, data: { turn: 1, message: { toolCallId: 'c-old-visible' } } },
        { type: 'tool/result', seq: 3, data: { turn: 1, message: { toolCallId: 'c-removed-or-compacted' } } },
        { type: 'compaction/start', seq: 4, data: { compactionId: 'cmp-resume-1', turn: 3 } },
        { type: 'compaction/summary', seq: 5, data: { compactionId: 'cmp-resume-1', summary: [{ type: 'text', text: 'summary' }], shadowedSeqs: [1, 2] } },
        { type: 'compaction/end', seq: 6, data: { compactionId: 'cmp-resume-1', turn: 3 } },
        { type: 'turn/start', seq: 7, data: { turn: 4 } },
      ],
    },
    ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, get: () => undefined, tools: { restrict() { return () => {}; } } },
  };
  const ctx = { on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } }, get(name) { if (name === 'agents') return { list: () => [agent], get: (id) => id === 'sid-resume' ? agent : undefined }; return undefined; }, logger: { warn() {} } };
  const client = { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    bindings: [{ sessionId: 'sid-resume', teamId: 'team-a', role: 'member', memberId: 'dev-1' }],
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: undefined },
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  try {
    const projection = await state.constraintProjectionProvider({ sessionId: 'sid-resume', binding: { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-1', sessionId: 'sid-resume' } });
    assert.equal(projection.context.totalTurns, 1, 'resume derives compaction baseline/gen from the latest successful compaction log event ' + JSON.stringify(projection.context));
    assert.equal(projection.context.compactionGeneration, 1);
    assert.equal(projection.context.contextRevision, 91);
    assert.equal(projection.context.toolResultCount, 1);
    assert.equal(projection.context.oldestToolResultAgeTurns, 3, 'only current visible surface toolCallId counts; removed c-removed-or-compacted excluded');
    visible = [{ role: 'user' }];
    const noTools = await state.constraintProjectionProvider({ sessionId: 'sid-resume', binding: { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-1', sessionId: 'sid-resume' } });
    assert.equal(noTools.context.oldestToolResultAgeTurns, undefined, 'empty visible tool surface must not fall back to historical tool results');
    assert.equal(noTools.context.toolResultCount, 0);
    visible = [{ role: 'tool', toolCallId: 'c-old-visible' }, { role: 'tool', toolCallId: 'c-unmapped' }];
    const partial = await state.constraintProjectionProvider({ sessionId: 'sid-resume', binding: { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-1', sessionId: 'sid-resume' } });
    assert.equal(partial.context.oldestToolResultAgeTurns, undefined, 'any visible tool message without produced-turn mapping must omit oldest age as a whole');
  } finally {
    state.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T5b idle context maintenance scheduler runs rule13 compactNow only when idle, resets baseline after success and does not repeat for the same lineage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-idle-scheduler-'));
  const handlers = new Map();
  let status = 'running';
  let compactCalls = 0;
  let compactError = null;
  let tokenError = null;
  let pruneCalls = 0;
  let visible = [];
  const order = [];
  let sessionListener = null;
  const agent = {
    id: 'sid-idle', name: 'dev-idle', get status() { return status; },
    session: { id: 'sid-idle', header: { id: 'sid-idle', name: 'dev-idle' }, seq: 100, deriveMessages: () => visible, readEvents: async () => [] },
    ctx: {
      reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined },
      get: (service) => {
        if (service === 'tokenMeter') return { async measure() { if (tokenError) throw tokenError; return { totalTokens: 1000.7 }; }, async contextPressure() { return { contextWindow: 8000 }; } };
        if (service === 'compaction') return { async compactNow(_target, signal) {
          if (signal?.aborted) throw new Error('aborted');
          compactCalls += 1; order.push('compact');
          if (compactError) throw compactError;
          const id = 'cmp-' + compactCalls;
          await sessionListener(agent.session, { type: 'compaction/start', data: { compactionId: id, turn: null } });
          await sessionListener(agent.session, { type: 'compaction/summary', data: { compactionId: id, summary: [{ type: 'text', text: 'summary' }] } });
          await sessionListener(agent.session, { type: 'compaction/end', data: { compactionId: id, turn: null } });
          await new Promise((resolve) => setTimeout(resolve, 15));
          return { compactionId: id };
        } };
        if (service === 'toolResultPruner') return { pruneSession: (session) => { assert.equal(session, agent.session); pruneCalls += 1; order.push('prune'); return { pruned: [{ callId: 'c-old' }], charsRemoved: 5 }; } };
        return undefined;
      },
      tools: { restrict() { return () => {}; } },
    },
  };
  const ctx = {
    on(event, listener) { handlers.set(event, listener); return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) { if (name === 'agents') return { list: () => [agent], get: (id) => id === 'sid-idle' ? agent : undefined }; return undefined; }, logger: { warn() {} },
  };
  const client = { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const binding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-1', sessionId: 'sid-idle' };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    bindings: [{ sessionId: 'sid-idle', teamId: 'team-a', role: 'member', memberId: 'dev-1' }],
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: undefined },
    constraintMaintenanceInitialBackoffMs: 60000, constraintMaintenanceMaxBackoffMs: 120000, constraintMaintenanceTimeoutMs: 1000,
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  try {
    sessionListener = handlers.get('session/event');
    assert.equal(typeof sessionListener, 'function');
    const sendSessionEvent = async (event) => { const listener = handlers.get('session/event'); assert.equal(typeof listener, 'function', 'native session/event hook must be registered'); await listener(agent.session, event); await new Promise((resolve) => setTimeout(resolve, 20)); };
    visible = [{ role: 'tool', toolCallId: 'c-old' }];
    await sendSessionEvent({ type: 'tool/result', seq: 99, data: { turn: 1, message: { toolCallId: 'c-old' } } });
    await sendSessionEvent({ type: 'turn/start', seq: 100, data: { turn: 9 } });
    const before = await state.constraintProjectionProvider({ sessionId: 'sid-idle', binding });
    assert.equal(before.context.totalTurns, 9);
    assert.equal(before.context.oldestToolResultAgeTurns, 8);
    status = 'idle';
    await state.constraintContextMaintenance.runNow('sid-idle', binding);
    assert.equal(compactCalls, 1, 'idle scheduler must execute real compaction.compactNow through rule13 status=' + JSON.stringify(state.constraintContextMaintenance.status('sid-idle')) + ' projection=' + JSON.stringify(await state.constraintHost.resolveProjection({ trigger: 'context/prepare', sessionId: 'sid-idle', binding, payload: {} })));
    assert.equal(pruneCalls, 1, 'rule12 must execute real toolResultPruner.pruneSession before compaction');
    assert.deepEqual(order, ['prune', 'compact']);
    assert.equal(state.constraintContextMaintenance.status('sid-idle').lastOutcome, 'compact-applied');
    assert.equal(state.constraintContextMaintenance.status('sid-idle').generation, 1);
    const after = await state.constraintProjectionProvider({ sessionId: 'sid-idle', binding });
    assert.equal(after.context.totalTurns, 0, 'successful compaction resets baseline to currentTurn');
    agent.session.seq = 101;
    await sendSessionEvent({ type: 'turn/start', seq: 101, data: { turn: 10 } });
    await state.constraintContextMaintenance.runNow('sid-idle', binding);
    assert.equal(compactCalls, 1, 'same lineage must not compact again until totalTurns exceeds keep again');
    assert.equal(pruneCalls, 2, 'rule12 may prune again on the new revision without compacting');
    const oneMore = await state.constraintProjectionProvider({ sessionId: 'sid-idle', binding });
    assert.equal(oneMore.context.totalTurns, 1);

    agent.session.seq = 102;
    await sendSessionEvent({ type: 'turn/start', seq: 102, data: { turn: 19 } });
    compactError = Object.assign(new Error('busy'), { code: 'busy' });
    await state.constraintContextMaintenance.runNow('sid-idle', binding);
    assert.equal(compactCalls, 2);
    const failedStatus = state.constraintContextMaintenance.status('sid-idle');
    assert.equal(failedStatus.lastOutcome, 'failed');
    assert.equal(failedStatus.attempts, 1);
    assert.equal(failedStatus.backoffMs, 60000);
    assert.equal(failedStatus.timer, true, 'failed maintenance must arm bounded backoff timer rather than spin');
    assert.equal(pruneCalls, 3);
    const failedProjection = await state.constraintProjectionProvider({ sessionId: 'sid-idle', binding });
    assert.equal(failedProjection.context.totalTurns, 10, 'failed busy compaction must not advance baseline');
    assert.equal(state.constraintContextMaintenance.status('sid-idle').generation, 1);
    tokenError = Object.assign(new Error('meter unavailable'), { code: 'METER_DOWN' });
    agent.session.seq = 103;
    await sendSessionEvent({ type: 'turn/start', seq: 103, data: { turn: 20 } });
    await state.constraintContextMaintenance.runNow('sid-idle', binding);
    assert.equal(compactCalls, 2, 'missing token measurement omits rule13 instead of writing zero or calling compactNow');
    assert.equal(pruneCalls, 4, 'rule12 prune still executes when tokenMeter is unavailable');
    const missingTokenProjection = await state.constraintProjectionProvider({ sessionId: 'sid-idle', binding });
    assert.equal(missingTokenProjection.context.estimatedTokens, undefined);
    assert.equal(missingTokenProjection.context.totalTurns, 11);
    tokenError = null;
    compactError = null;
    agent.session.seq = 104;
    await sendSessionEvent({ type: 'turn/start', seq: 104, data: { turn: 29 } });
    await state.constraintContextMaintenance.runNow('sid-idle', binding);
    assert.equal(compactCalls, 3, 'new compaction generation must be eligible again after exceeding keepTurns without being suppressed by previous generation dedupe');
    assert.equal(state.constraintContextMaintenance.status('sid-idle').generation, 2);
    const secondGeneration = await state.constraintProjectionProvider({ sessionId: 'sid-idle', binding });
    assert.equal(secondGeneration.context.compactionGeneration, 2);
    assert.equal(secondGeneration.context.totalTurns, 0);
  } finally {
    state.dispose();
    assert.equal(state.constraintContextMaintenance.status('sid-idle'), null, 'dispose clears timers and scheduler state');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T5b resume baseline stays conservative when compaction end failed or summary is non-terminal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-resume-conservative-'));
  const agent = {
    id: 'sid-cons', name: 'dev-cons', status: 'idle',
    session: {
      id: 'sid-cons', seq: 12, deriveMessages: () => [],
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 2 } },
        { type: 'compaction/end', seq: 2, data: { status: 'failed', error: 'busy', summary: 'partial' } },
        { type: 'compaction/summary', seq: 3, data: { status: 'completed', turn: 2, summary: 'not terminal' } },
        { type: 'turn/start', seq: 4, data: { turn: 5 } },
        { type: 'turn/end', seq: 5, data: { turn: 5 } },
      ],
    },
    ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, get: () => undefined, tools: { restrict() { return () => {}; } } },
  };
  const ctx = { on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } }, get(name) { if (name === 'agents') return { list: () => [agent], get: (id) => id === 'sid-cons' ? agent : undefined }; return undefined; }, logger: { warn() {} } };
  const client = { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    bindings: [{ sessionId: 'sid-cons', teamId: 'team-a', role: 'member', memberId: 'dev-cons' }],
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: undefined },
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  try {
    const projection = await state.constraintProjectionProvider({ sessionId: 'sid-cons', binding: { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-cons', sessionId: 'sid-cons' } });
    assert.equal(projection.context.compactionGeneration, 0, 'failed compaction/end and non-terminal summary must not advance generation');
    assert.equal(projection.context.totalTurns, 0, 'non-empty history with no verified successful compaction must use conservative baseline=currentTurn');
    assert.equal(projection.context.contextRevision, 12);
  } finally {
    state.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
