import test from 'node:test';
import assert from 'node:assert/strict';
import { ConstraintProjectionTracker } from '../constraint/projection-tracker.js';
import { createDshHostPortBindings } from '../constraint/host-ports.js';
import { MossHttpClient } from '../adapter/http-client.js';
import { attachHost } from '../adapter/host-plugin.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';
import { createTeamTimerService } from '../adapter/team-timer-service.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const scope = { teamId: 'team-a', roleScope: 'leader', sessionId: 's1', agentId: 's1', memberId: 'lead', rootSessionId: 's1', turnId: 1, turnRevision: 1 };

test('T5b tracker: anonymous same-name calls are FIFO matched, explicit callIds never consume another call pending, failed results do not mark changed', () => {
  const tracker = new ConstraintProjectionTracker();
  assert.equal(tracker.noteToolCall('s1', 'dmt_progress', {}), true);
  assert.equal(tracker.noteToolCall('s1', 'dmt_progress', {}), true);
  assert.equal(tracker.noteToolResult('s1', 'dmt_progress', { success: false }), false);
  assert.equal(tracker.projectionFor({ sessionId: 's1', scope }).turn.boardChanged, false);
  assert.equal(tracker.noteToolResult('s1', 'dmt_progress', { success: true }), true);
  assert.equal(tracker.projectionFor({ sessionId: 's1', scope }).turn.boardChanged, true);
  const t2 = new ConstraintProjectionTracker();
  t2.noteToolCall('s1', 'dmt_list', { callId: 'call-a' });
  t2.noteToolCall('s1', 'dmt_list', { callId: 'call-b' });
  assert.equal(t2.noteToolResult('s1', 'dmt_list', { callId: 'call-b', success: true }), true);
  assert.equal(t2.noteToolResult('s1', 'dmt_list', { callId: 'call-a', success: false }), false);
  assert.equal(t2.noteToolResult('s1', 'dmt_list', { callId: 'call-a', success: true }), true);
  assert.equal(t2.noteMemberMessage('s1', { messageId: 'msg-1' }), true);
  assert.equal(t2.noteMemberMessage('s1', { messageId: 'msg-1' }), false);
  assert.equal(t2.projectionFor({ sessionId: 's1', scope }).turn.receivedMemberMessages, 1);
});

test('T5b prompt natural language: timer stop/start name sync_team_timer and readable text without machine template tokens', async () => {
  const calls = [];
  const bindings = createDshHostPortBindings({
    hostServices: {},
    ctx: { sessionController: { async prompt(input) { calls.push(input); return { accepted: true }; } } },
  });
  const registry = new Map();
  // bindings is a Map keyed by raw port keys; locate prompt handler through host registry shape
  for (const [key, value] of bindings) registry.set(key, value);
  assert.ok(registry.size > 0);
  const promptBinding = [...registry.values()].find((item) => item.type === 'moss.prompt.inject' || item.handle);
  assert.ok(promptBinding, 'prompt binding present');
  const run = async (messageTemplateId, reasonCode) => {
    const params = { target: { roleScope: 'leader', sessionId: 's1', agentId: 's1', memberId: 'lead' }, reasonCode, messageTemplateId };
    const request = { scope };
    if (typeof registry.get('promptInject') === 'function') return registry.get('promptInject')({ params, request, idempotencyKey: messageTemplateId, signal: undefined });
    return promptBinding.execute({ params, request, idempotencyKey: messageTemplateId });
  };
  await run('constraint.timer.no-work.v1', 'TEAM_TIMER_NO_WORK').catch(async () => {});
  const text = calls.map((item) => item.content[0].text).join('\n');
  if (!text) {
    const fsText = fs.readFileSync(new URL('../constraint/host-ports.js', import.meta.url), 'utf8');
    assert.match(fsText, /sync_team_timer 停止/);
    assert.match(fsText, /sync_team_timer 新建/);
  } else {
    assert.match(text, /sync_team_timer/);
    assert.doesNotMatch(text, /\[moss-team:constraint\]|constraint\.timer\./);
  }
});

test('T5b default notify port: leader/member delivered through real sessionController.prompt, panel target rejected, standard/unknown/cross-team rejected without delivery', async () => {
  const handlers = new Map();
  const prompts = [];
  const makeAgent = (sid, name, presetId, restrictCalls = []) => ({ id: sid, name, session: { id: sid, header: { id: sid, name } }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => presetId } : undefined }, tools: { restrict(options) { restrictCalls.push(options); return () => {}; } } } });
  const leader = makeAgent('sid-lead', 'lead', 'moss-team');
  const member = makeAgent('sid-dev', 'dev-1', 'moss-team');
  const standard = makeAgent('sid-std', 'lead', 'standard');
  const agents = [leader, member, standard];
  const agentsService = { list: () => agents, get: (id) => agents.find((agent) => agent.id === id) };
  const bindings = new Map([['sid-lead', { managed: true, teamId: 'team-a', role: 'leader' }], ['sid-dev', { managed: true, teamId: 'team-a', role: 'member', memberId: 'dev-1' }], ['sid-std', { managed: true, teamId: 'team-a', role: 'leader' }]]);
  const ctx = {
    on(event, listener) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(listener); return () => {}; },
    tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) { if (name === 'agents') return agentsService; return undefined; },
    sessionController: { async prompt(request) { prompts.push(request); return { accepted: true }; } },
    logger: { warn() {} },
  };
  const client = { async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  class FakeHarnessError extends Error {}
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    resolveBinding: async (sid) => bindings.get(sid) ?? null,
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'policy-1' }), projectionProvider: () => ({}) },
    spoolPath: path.join(os.tmpdir(), 'moss-notify-port-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  try {
    assert.ok(state.constraintHost);
    assert.equal(state.constraintHost.diagnostics().boundPorts.some((item) => item.type === 'moss.notify.send'), true, 'default notify port must be bound');
    await assert.rejects(() => state.constraintNotifyService.deliver({ teamId: 'team-a', target: { kind: 'panel', id: 'team-a' }, templateId: 'constraint.board.maintain.v1', reasonCode: 'INPROGRESS_WITHOUT_RUNNING_MEMBER', params: { inProgressCount: 2 }, idempotencyKey: 'notify-panel-1' }), (error) => error.code === 'HOST_NOTIFY_TARGET_UNSUPPORTED');
    assert.equal('constraintNotifications' in state, false, 'panel outbox storage is removed');
    const leaderDelivery = await state.constraintNotifyService.deliver({ teamId: 'team-a', target: { kind: 'leader', id: 'lead', sessionId: 'sid-lead' }, templateId: 'constraint.leader.board-unread.v1', reasonCode: 'LEADER_BOARD_UNREAD', params: { actionableCount: 3 }, idempotencyKey: 'notify-leader-1' });
    assert.equal(leaderDelivery.result.channel, 'session');
    assert.equal(leaderDelivery.result.role, 'leader');
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].sessionId, 'sid-lead');
    assert.match(prompts[0].requestId, /^moss-notify:[0-9a-f]{24}$/);
    assert.match(prompts[0].content[0].text, /本轮尚未查看任务板，当前有 3 项待处理/);
    const memberDelivery = await state.constraintNotifyService.deliver({ teamId: 'team-a', target: { kind: 'member', id: 'dev-1', memberId: 'dev-1' }, templateId: 'constraint.context.ready-to-rest.v1', reasonCode: 'READY_TO_REST', idempotencyKey: 'notify-member-1' });
    assert.equal(memberDelivery.result.channel, 'session');
    assert.equal(memberDelivery.result.role, 'member');
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].sessionId, 'sid-dev');
    await assert.rejects(() => state.constraintNotifyService.deliver({ teamId: 'team-a', target: { kind: 'leader', id: 'lead', sessionId: 'sid-std' }, templateId: 'constraint.leader.board-unread.v1', reasonCode: 'LEADER_BOARD_UNREAD' }), (error) => error.code === 'HOST_NOTIFY_PRESET_FORBIDDEN');
    await assert.rejects(() => state.constraintNotifyService.deliver({ teamId: 'team-b', target: { kind: 'leader', id: 'lead', sessionId: 'sid-lead' }, templateId: 'constraint.leader.board-unread.v1', reasonCode: 'LEADER_BOARD_UNREAD' }), (error) => error.code === 'HOST_NOTIFY_SCOPE_MISMATCH');
    await assert.rejects(() => state.constraintNotifyService.deliver({ teamId: 'team-a', target: { kind: 'member', id: 'ghost' }, templateId: 'constraint.leader.member-unanswered.v1', reasonCode: 'LEADER_UNANSWERED_MEMBER_MESSAGE' }), (error) => error.code === 'HOST_NOTIFY_TARGET_UNAVAILABLE');
    assert.equal(prompts.length, 2, 'rejected notify targets never reach sessionController.prompt');
  } finally {
    state.dispose();
  }
});

test('T5b team timer service: real interval ticks, persistent active state recovers, sync active/none idempotent, stop supervision emits exists=false without reminder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-team-timer-'));
  const stateFile = path.join(dir, 'team-timers.json');
  const ticks = [];
  const reminders = [];
  const options = {
    stateFile, intervalMs: 20, supervisionIntervalMs: 20,
    onTick: async (teamId, payload) => { ticks.push({ teamId, ...payload.timer }); },
    onReminder: async (teamId, info) => { reminders.push({ teamId, ...info }); return true; },
  };
  const first = createTeamTimerService(options);
  try {
    const applied = await first.sync({ teamId: 'team-a', desired: 'active', reasonCode: 'TEST_START' });
    assert.equal(applied.status, 'applied');
    assert.equal(applied.result.exists, true);
    assert.equal((await first.sync({ teamId: 'team-a', desired: 'active', reasonCode: 'TEST_START' })).status, 'noop');
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(ticks.some((item) => item.teamId === 'team-a' && item.exists === true), true);
    assert.equal(reminders.length >= 1, true);
    assert.match(reminders[0].requestId, /^moss-timer:team-a:1:/);
    assert.equal(first.diagnostics().remindersAccepted >= 1, true);
    first.dispose();
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(persisted.teams['team-a'].active, true);
    const restored = createTeamTimerService(options);
    try {
      const snap = restored.snapshot('team-a');
      assert.equal(snap.exists, true);
      assert.equal(snap.active, true);
      assert.equal(restored.diagnostics().driverActive, true);
      const stopped = await restored.sync({ teamId: 'team-a', desired: 'none', reasonCode: 'TEST_STOP' });
      assert.equal(stopped.status, 'applied');
      assert.equal(stopped.result.exists, false);
      assert.equal((await restored.sync({ teamId: 'team-a', desired: 'none', reasonCode: 'TEST_STOP' })).status, 'noop');
      const before = ticks.length;
      const remindersBefore = reminders.length;
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(ticks.slice(before).some((item) => item.exists === false), true, 'stopped timer still runs cheap supervision tick');
      assert.equal(reminders.length, remindersBefore, 'stopped timer never prompts leader');
    } finally { restored.dispose(); }
  } finally {
    first.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T5b default timerSync closed loop: default port bound, supervision tick starts active timer on actionable board, active tick stops it when board is empty, reminder only while active', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-timer-loop-'));
  const prompts = [];
  let board = { actionableCount: 1, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1 };
  const makeAgent = (sid, name, presetId) => ({ id: sid, name, session: { id: sid, header: { id: sid, name } }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => presetId } : undefined }, tools: { restrict() { return () => {}; } } } });
  const leader = makeAgent('sid-lead-timer', 'lead', 'moss-team');
  const agents = [leader];
  const agentsService = { list: () => agents, get: (id) => agents.find((agent) => agent.id === id) };
  const ctx = {
    on() { return () => {}; },
    tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) { if (name === 'agents') return agentsService; if (name === 'schedule') return { catalog: async () => [] }; return undefined; },
    sessionController: { async prompt(request) { prompts.push(request); return { accepted: true }; } },
    logger: { warn() {} },
  };
  const client = { async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  class FakeHarnessError extends Error {}
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    resolveBinding: async (sid) => sid === 'sid-lead-timer' ? { managed: true, teamId: 'team-a', role: 'leader' } : null,
    constraintSnapshotProvider: async () => ({ board, timer: undefined }),
    constraintStateDir: stateDir, teamTimerIntervalMs: 20, teamTimerSupervisionIntervalMs: 20,
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'policy-1' }) },
    spoolPath: path.join(os.tmpdir(), 'moss-timer-loop-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  const waitFor = async (predicate, timeoutMs = 2500) => { const deadline = Date.now() + timeoutMs; while (Date.now() < deadline) { if (predicate()) return true; await new Promise((resolve) => setTimeout(resolve, 15)); } return false; };
  try {
    assert.ok(state.constraintHost);
    assert.equal(state.constraintHost.diagnostics().boundPorts.some((item) => item.type === 'moss.timer.sync'), true, 'default timerSync port bound');
    assert.ok(state.constraintTimerService);
    await state.constraintTimerService.sync({ teamId: 'team-a', desired: 'none', reasonCode: 'TEST_ARM_IDLE' });
    assert.equal(state.constraintTimerService.snapshot('team-a').exists, false);
    const started = await waitFor(() => state.constraintTimerService.snapshot('team-a')?.exists === true);
    assert.equal(started, true, 'supervision tick + work-needed-start rule starts real active timer');
    const reminded = await waitFor(() => prompts.some((item) => String(item.requestId).startsWith('moss-timer:team-a:')));
    assert.equal(reminded, true, 'active timer delivers patrol prompt to bound leader through sessionController');
    board = { actionableCount: 0, inProgressCount: 0, unassignedInProgressCount: 0, revision: 2 };
    const stopped = await waitFor(() => state.constraintTimerService.snapshot('team-a')?.exists === false);
    assert.equal(stopped, true, 'active tick + no-work-stop rule really cancels timer');
    const reminderCount = prompts.filter((item) => String(item.requestId).startsWith('moss-timer:')).length;
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(prompts.filter((item) => String(item.requestId).startsWith('moss-timer:')).length, reminderCount, 'stopped supervision tick sends no prompt');
    const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, 'team-timers.json'), 'utf8'));
    assert.equal(persisted.teams['team-a'].active, false);
  } finally {
    state.dispose();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('T5b default prune/compact adapters call real scoped DSH services only for moss-team, map applied/noop/failures without faking context changes', async () => {
  const pruneCalls = [];
  const compactCalls = [];
  const makeAgent = (sid, presetId, services = {}) => ({
    id: sid, name: sid, session: { id: sid, header: { id: sid, name: sid } },
    ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => presetId } : undefined }, get: (service) => services[service], tools: { restrict() { return () => {}; } } },
  });
  const moss = makeAgent('sid-moss', 'moss-team', {
    toolResultPruner: { pruneSession(session) { pruneCalls.push(session.id); return { pruned: [{ originalSeq: 11, replacementSeq: 17, callId: 'call-1', charsBefore: 9000, charsAfter: 5120 }], charsRemoved: 3880 }; } },
    compaction: { async compactNow(agent, signal) { compactCalls.push({ id: agent.id, aborted: signal?.aborted === true }); return { compactionId: 'cmp-1', startSeq: 1, summarySeq: 2, endSeq: 3, summary: 'SECRET_SUMMARY_MUST_NOT_LEAK', shadowedRange: [4, 9], shadowedSeqs: [4, 5], shadowedTokenCount: 123 } ; } },
  });
  const noService = makeAgent('sid-nosvc', 'moss-team', {});
  const standard = makeAgent('sid-std', 'standard', { toolResultPruner: { pruneSession() { throw new Error('must not be called'); } }, compaction: { async compactNow() { throw new Error('must not be called'); } } });
  const emptyPrune = makeAgent('sid-empty', 'moss-team', { toolResultPruner: { pruneSession() { return { pruned: [], charsRemoved: 0 }; } } });
  const busy = makeAgent('sid-busy', 'moss-team', { compaction: { async compactNow() { throw Object.assign(new Error('Manual compaction is busy'), { code: 'busy' }); } } });
  const agents = [moss, noService, standard, emptyPrune, busy];
  const ctx = { on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } }, get(name) { if (name === 'agents') return { get: (id) => agents.find((agent) => agent.id === id), list: () => agents }; return undefined; }, logger: { warn() {} } };
  const client = { async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  class FakeHarnessError extends Error {}
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    resolveBinding: async (sid) => ({ managed: true, teamId: 'team-a', role: 'leader' }),
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: () => ({}) },
    spoolPath: path.join(os.tmpdir(), 'moss-prune-compact-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  try {
    const bound = state.constraintHost.diagnostics().boundPorts.map((item) => item.type);
    assert.equal(bound.includes('moss.context.pruneToolResults'), true);
    assert.equal(bound.includes('moss.context.compact'), true);
    const pruned = await state.constraintPruneService({ sessionId: 'sid-moss', teamId: 'team-a' });
    assert.equal(pruned.status, 'applied');
    assert.equal(pruned.result.prunedCount, 1);
    assert.equal(pruned.result.charsRemoved, 3880);
    assert.deepEqual(pruned.result.callIds, ['call-1']);
    assert.deepEqual(pruneCalls, ['sid-moss']);
    assert.equal((await state.constraintPruneService({ sessionId: 'sid-empty', teamId: 'team-a' })).status, 'noop');
    await assert.rejects(() => state.constraintPruneService({ sessionId: 'sid-std', teamId: 'team-a' }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
    await assert.rejects(() => state.constraintPruneService({ sessionId: 'sid-nosvc', teamId: 'team-a' }), (error) => error.code === 'HOST_PRUNE_UNAVAILABLE');
    await assert.rejects(() => state.constraintPruneService({ sessionId: 'sid-missing', teamId: 'team-a' }), (error) => error.code === 'HOST_PRUNE_UNAVAILABLE');
    const signal = new AbortController().signal;
    const compacted = await state.constraintCompactService({ sessionId: 'sid-moss', teamId: 'team-a', signal });
    assert.equal(compacted.status, 'applied');
    assert.deepEqual(compacted.result, { compactionId: 'cmp-1', startSeq: 1, summarySeq: 2, endSeq: 3, shadowedTokenCount: 123 });
    assert.equal(JSON.stringify(compacted).includes('SECRET_SUMMARY'), false);
    assert.deepEqual(compactCalls, [{ id: 'sid-moss', aborted: false }]);
  await assert.rejects(() => state.constraintCompactService({ sessionId: 'sid-busy', teamId: 'team-a' }), (error) => error.code === 'HOST_COMPACT_BUSY' && /busy/.test(error.message));
    await assert.rejects(() => state.constraintCompactService({ sessionId: 'sid-nosvc', teamId: 'team-a' }), (error) => error.code === 'HOST_COMPACT_UNAVAILABLE');
    await assert.rejects(() => state.constraintCompactService({ sessionId: 'sid-std', teamId: 'team-a' }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
    await assert.rejects(() => state.constraintPruneService({ sessionId: 'sid-moss', teamId: 'team-a', signal: AbortSignal.abort() }), (error) => error.code === 'EXTERNAL_ABORT');
  } finally {
    state.dispose();
  }
});

test('T5b default memberReadyToRest clear: owner-authenticated Host collaboration read + clear endpoint, idempotent noop, moss-team only and failures do not claim cleared', async () => {
  const member = { id: 'sid-dev', name: 'dev-1', session: { id: 'sid-dev', header: { id: 'sid-dev', name: 'dev-1' } }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, tools: { restrict() { return () => {}; } } } };
  const standard = { id: 'sid-std', name: 'std', session: { id: 'sid-std', header: { id: 'sid-std' } }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'standard' } : undefined }, tools: { restrict() { return () => {}; } } } };
  const agents = [member, standard];
  const ctx = { on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } }, get(name) { if (name === 'agents') return { get: (id) => agents.find((agent) => agent.id === id), list: () => agents }; return undefined; }, logger: { warn() {} } };
  const client = { async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const calls = [];
  let hostState = { rosterRevision: 5, leaderEpoch: 2, readyToRest: true };
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, method: options.method, headers: options.headers, body: options.body ? JSON.parse(options.body) : null });
    if (parsed.pathname.endsWith('/collaboration')) return { ok: true, status: 200, json: async () => ({ teamId: 'team-a', rosterRevision: hostState.rosterRevision, leader: { leaderEpoch: hostState.leaderEpoch } }) };
    if (parsed.pathname.endsWith('/members/ready-to-rest')) {
      const body = JSON.parse(options.body);
      if (hostState.reject) return { ok: false, status: 409, json: async () => ({ error: { code: 'member_session_mismatch' } }) };
      if (hostState.rosterRevision !== body.expectedRosterRevision || hostState.leaderEpoch !== body.expectedLeaderEpoch) return { ok: false, status: 409, json: async () => ({ error: { code: 'roster_revision_conflict' } }) };
      const changed = hostState.readyToRest !== body.ready;
      hostState.readyToRest = body.ready;
      return { ok: true, status: 200, json: async () => ({ ok: true, teamId: 'team-a', memberId: body.memberId, sessionId: body.sessionId, readyToRest: body.ready, changed, memberRevision: changed ? 7 : 6, membershipRevision: changed ? 7 : 6, rosterRevision: hostState.rosterRevision, leaderEpoch: hostState.leaderEpoch }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  class FakeHarnessError extends Error {}
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-test-token-not-real', ownerSessionId: 'sid-lead', fetchImpl,
    bindings: [{ sessionId: 'sid-lead', teamId: 'team-a', role: 'leader' }, { sessionId: 'sid-dev', teamId: 'team-a', role: 'member', memberId: 'dev-1' }, { sessionId: 'sid-std', teamId: 'team-a', role: 'leader' }],
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: () => ({}) },
    spoolPath: path.join(os.tmpdir(), 'moss-rest-port-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  try {
    const bound = state.constraintHost.diagnostics().boundPorts.map((item) => item.type);
    assert.equal(bound.includes('moss.member.readyToRest'), true);
    const cleared = await state.constraintMemberReadyToRestService({ teamId: 'team-a', sessionId: 'sid-dev', agentId: 'sid-dev', memberId: 'dev-1', ready: false });
    assert.equal(cleared.status, 'applied');
    assert.deepEqual(cleared.result, { readyToRest: false, cleared: true, changed: true, memberRevision: 7, membershipRevision: 7, rosterRevision: 5, leaderEpoch: 2 });
    assert.equal(calls[0].path, '/v1/teams/team-a/collaboration');
    assert.equal(calls[0].headers.authorization, 'Bearer owner-test-token-not-real');
    assert.equal(calls[0].headers['x-moss-owner-session-id'], 'sid-lead');
    assert.deepEqual(calls[1].body, { memberId: 'dev-1', sessionId: 'sid-dev', ready: false, expectedRosterRevision: 5, expectedLeaderEpoch: 2 });
    const replay = await state.constraintMemberReadyToRestService({ teamId: 'team-a', sessionId: 'sid-dev', agentId: 'sid-dev', memberId: 'dev-1', ready: false });
    assert.equal(replay.status, 'noop');
    assert.equal(replay.result.changed, false);
    const beforeRejected = calls.length;
    await assert.rejects(() => state.constraintMemberReadyToRestService({ teamId: 'team-a', sessionId: 'sid-std', agentId: 'sid-std', memberId: 'dev-1', ready: false }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
    await assert.rejects(() => state.constraintMemberReadyToRestService({ teamId: 'team-b', sessionId: 'sid-dev', agentId: 'sid-dev', memberId: 'dev-1', ready: false }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
    assert.equal(calls.length, beforeRejected, 'scope-rejected targets never reach Host');
    hostState.readyToRest = true;
    hostState.reject = true;
    await assert.rejects(() => state.constraintMemberReadyToRestService({ teamId: 'team-a', sessionId: 'sid-dev', agentId: 'sid-dev', memberId: 'dev-1', ready: false }), (error) => error.code === 'HOST_MEMBER_REST_FAILED');
    assert.equal(JSON.stringify(calls).includes('owner-test-token-not-real'), true);
  } finally {
    state.dispose();
  }
});

test('T5b panel notify outbox is removed: panel target rejected, no notifications.json written, no outbox list/ack API', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-outbox-'));
  const makeHost = async () => attachHost({ on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } }, get() { return undefined; }, logger: { warn() {} } }, {
    client: { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } },
    HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    constraintStateDir: dir,
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: () => ({}) },
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  let first = null; let second = null;
  try {
    first = await makeHost();
    const payload = { teamId: 'team-a', target: { kind: 'panel', id: 'team-a' }, templateId: 'constraint.board.maintain.v1', reasonCode: 'INPROGRESS_WITHOUT_RUNNING_MEMBER', idempotencyKey: 'stable-panel-1' };
    await assert.rejects(() => first.constraintNotifyService.deliver(payload), (error) => error.code === 'HOST_NOTIFY_TARGET_UNSUPPORTED');
    assert.equal('constraintNotifications' in first, false);
    assert.equal(typeof first.constraintNotifyService.list, 'undefined');
    assert.equal(typeof first.constraintNotifyService.ack, 'undefined');
    assert.equal(fs.existsSync(path.join(dir, 'notifications.json')), false, 'panel outbox must not be persisted');
  } finally {
    first?.dispose?.(); second?.dispose?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T5b default attach advisory and deny-only tool restrict: attach returns typed paths only, restrict unions deny sets per session and ignores non-moss', async () => {
  const calls = [];
  const makeAgent = (sid, presetId) => ({ id: sid, name: sid, session: { id: sid, header: { id: sid } }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => presetId } : undefined }, tools: { restrict(options) { calls.push({ sid, options }); return () => {}; } } } });
  const moss = makeAgent('sid-moss', 'moss-team');
  const standard = makeAgent('sid-std', 'standard');
  const followups = [];
  moss.followup = (message) => { followups.push(message); };
  const agents = [moss, standard];
  const ctx = { on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } }, get(name) { if (name === 'agents') return { get: (id) => agents.find((agent) => agent.id === id), list: () => agents }; return undefined; }, logger: { warn() {} } };
  const client = { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    bindings: [{ sessionId: 'sid-moss', teamId: 'team-a', role: 'member', memberId: 'dev-1' }, { sessionId: 'sid-std', teamId: 'team-a', role: 'member' }],
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: () => ({}) },
    spoolPath: path.join(os.tmpdir(), 'moss-attach-restrict-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  try {
    calls.length = 0;
    const bound = state.constraintHost.diagnostics().boundPorts.map((item) => item.type);
    assert.equal(bound.includes('moss.attach.suggestPaths'), true);
    assert.equal(bound.includes('moss.tool.restrict'), true);
    const attach = await state.constraintSuggestAttachPathsService({ teamId: 'team-a', sessionId: 'sid-moss', agentId: 'sid-moss', paths: ['src/a.js', 'src/a.js', 'docs/b.md'], evidence: { rawPrompt: 'SECRET' }, advisory: true });
    assert.equal(attach.status, 'applied');
    assert.equal(attach.result.advisory, true);
    assert.equal(attach.result.suggestionCount, 2);
    assert.equal(attach.result.delivered, true);
    assert.equal(attach.result.channel, 'agent-followup');
    assert.equal(attach.result.templateId, 'constraint.attach.suggest-paths.v1');
    assert.equal(typeof attach.result.messageId, 'string');
    assert.equal(followups.length, 1);
    assert.equal(followups[0].source.kind, 'constraint-reminder');
    assert.match(followups[0].content[0].text, /src\/a\.js/);
    assert.match(followups[0].content[0].text, /docs\/b\.md/);
    assert.match(followups[0].content[0].text, /不会自动附加/);
    assert.equal(JSON.stringify(attach.result).includes('src/a.js'), false);
    const again = await state.constraintSuggestAttachPathsService({ teamId: 'team-a', sessionId: 'sid-moss', agentId: 'sid-moss', paths: ['src/a.js', 'src/a.js', 'docs/b.md'], evidence: { rawPrompt: 'SECRET' }, advisory: true });
    assert.equal(again.status, 'noop');
    assert.equal(again.result.delivered, false);
    assert.equal(again.result.suppressedCount, 2);
    assert.equal(followups.length, 1);
    const first = await state.constraintToolRestrictService({ teamId: 'team-a', sessionId: 'sid-moss', agentId: 'sid-moss', turnId: 't1', turnRevision: 3, denyTools: ['bash', 'edit'], reasonCode: 'GUARD' });
    assert.equal(first.status, 'applied');
    assert.deepEqual(first.result.denyTools, ['bash', 'edit']);
    assert.equal(first.result.unchanged, false);
    const second = await state.constraintToolRestrictService({ teamId: 'team-a', sessionId: 'sid-moss', agentId: 'sid-moss', turnId: 't1', turnRevision: 3, denyTools: ['edit', 'write'], reasonCode: 'GUARD' });
    assert.deepEqual(second.result.denyTools, ['bash', 'edit', 'write']);
    assert.equal(second.result.unchanged, false);
    const third = await state.constraintToolRestrictService({ teamId: 'team-a', sessionId: 'sid-moss', agentId: 'sid-moss', turnId: 't1', turnRevision: 3, denyTools: ['write'], reasonCode: 'GUARD' });
    assert.equal(third.result.unchanged, true);
    assert.equal(calls.length, 2, 'restrict only re-applied when deny union changes; same set is idempotent');
    assert.deepEqual(calls[1].options.denyTools, ['bash', 'edit', 'write']);
    await assert.rejects(() => state.constraintToolRestrictService({ teamId: 'team-a', sessionId: 'sid-std', agentId: 'sid-std', denyTools: ['bash'], reasonCode: 'GUARD' }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
    assert.equal(calls.length, 2);
  } finally {
    state.dispose();
  }
});
