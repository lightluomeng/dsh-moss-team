import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONSTRAINT_REMINDER_SOURCE_KIND, createConstraintReminderMessage, createDshHostPortBindings, deliverConstraintMessage, renderConstraintMessage } from '../constraint/host-ports.js';
import { makeLeaderScope } from './support/constraint-fixtures.mjs';
import { createTeamTimerService } from '../adapter/team-timer-service.js';
import { createWorkspaceTeamService } from '../adapter/workspace-team.js';
import { attachHost } from '../adapter/host-plugin.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(15);
  }
  return false;
};

test('m332 host ports bind real cordis services lazily so prompt/archive work after late service activation', async () => {
  const services = { sessionController: undefined, workspaceRegistry: undefined };
  const prompts = [];
  const signals = [];
  const ctx = { inject() {}, get(name) { return services[name]; } };
  const bindings = createDshHostPortBindings({ ctx });
  assert.equal(bindings.has('moss.prompt.inject'), true);
  assert.equal(bindings.has('moss.context.archive'), true);
  const scope = makeLeaderScope({ sessionId: 's-late', agentId: 'a-late', memberId: 'm-late', turnId: 1, turnRevision: 1 });
  const request = { scope };
  await assert.rejects(
    () => bindings.get('moss.prompt.inject').execute({ params: { target: { sessionId: scope.sessionId }, reasonCode: 'LEADER_BOARD_UNREAD', messageTemplateId: 'constraint.leader.board-unread.v1' }, request, idempotencyKey: 'late-prompt' }),
    (error) => error.code === 'HOST_PROMPT_UNAVAILABLE' && error.retryable === true,
  );
  await assert.rejects(
    () => bindings.get('moss.context.archive').execute({ params: { target: { sessionId: scope.sessionId }, reasonCode: 'READY_TO_REST' }, request }),
    (error) => error.code === 'HOST_ARCHIVE_UNAVAILABLE' && error.retryable === true,
  );
  services.sessionController = { async prompt(input, signal) { prompts.push(input); signals.push(signal); return { accepted: true }; } };
  services.workspaceRegistry = {
    archivedSessionIds: [],
    async archiveSession(id) { this.archivedSessionIds.push(id); },
  };
  const prompted = await bindings.get('moss.prompt.inject').execute({ params: { target: { sessionId: scope.sessionId }, reasonCode: 'LEADER_BOARD_UNREAD', messageTemplateId: 'constraint.leader.board-unread.v1', params: { actionableCount: 2 } }, request, idempotencyKey: 'late-prompt-2' });
  assert.equal(prompted.status, 'applied');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].sessionId, scope.sessionId);
  assert.match(prompts[0].content[0].text, /本轮尚未查看任务板/);
  assert.equal(typeof signals[0]?.throwIfAborted, 'function', 'promptInject must hand sessionController.prompt a live AbortSignal');
  const archived = await bindings.get('moss.context.archive').execute({ params: { target: { sessionId: scope.sessionId }, reasonCode: 'READY_TO_REST' }, request });
  assert.equal(archived.status, 'applied');
  assert.deepEqual([...services.workspaceRegistry.archivedSessionIds], [scope.sessionId]);
  const noop = await bindings.get('moss.context.archive').execute({ params: { target: { sessionId: scope.sessionId }, reasonCode: 'READY_TO_REST' }, request });
  assert.equal(noop.status, 'noop');
  assert.equal(createDshHostPortBindings({ ctx: { get: () => undefined } }).size, 0);
});

test('m332 team timer ensureTeam arms supervision ticks for a team before any active timer exists', async () => {
  const ticks = [];
  const service = createTeamTimerService({
    intervalMs: 15,
    supervisionIntervalMs: 15,
    onTick: async (teamId, payload) => { ticks.push({ teamId, exists: payload.timer.exists }); },
    onReminder: async () => true,
  });
  try {
    assert.equal(service.snapshot('team-x'), null);
    service.ensureTeam('team-x');
    assert.equal(service.snapshot('team-x').exists, false);
    assert.equal(await waitFor(() => ticks.some((item) => item.teamId === 'team-x' && item.exists === false)), true);
    assert.equal(await service.sync({ teamId: 'team-x', desired: 'active', reasonCode: 'TEST_START' }).then((r) => r.status), 'applied');
    assert.equal(await waitFor(() => ticks.some((item) => item.teamId === 'team-x' && item.exists === true)), true);
    assert.equal(service.diagnostics().driverActive, true);
  } finally {
    service.dispose();
  }
});

test('m332 constraint evaluation arms timer supervision and the supervision tick starts the real team timer', async () => {
  class FakeHarnessError extends Error {}
  const prompts = [];
  const promptSignals = [];
  const leadAgent = {
    id: 'sid-lead-arm', name: 'lead', status: 'idle',
    session: { id: 'sid-lead-arm', header: { id: 'sid-lead-arm', name: 'lead' } },
  };
  const agentsService = { list: () => [leadAgent], get: (id) => (id === 'sid-lead-arm' ? leadAgent : undefined) };
  const presetRegistry = { composedPreset: () => 'moss-team' };
  let sessionControllerLive = false;
  const sessionController = {
    async prompt(request, signal) {
      if (typeof signal?.throwIfAborted !== 'function') throw new TypeError("Cannot read properties of undefined (reading 'throwIfAborted')");
      promptSignals.push(signal);
      prompts.push(request);
      return { accepted: true };
    },
  };
  const ctx = {
    on() { return () => {}; },
    tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) {
      if (name === 'agents') return agentsService;
      if (name === 'agentPresets') return presetRegistry;
      if (name === 'schedule') return { catalog: async () => [] };
      if (sessionControllerLive) {
        if (name === 'sessionController') return sessionController;
        if (name === 'sessionController.prompt') return sessionController;
      }
      return undefined;
    },
  };
  const client = {
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const stateDir = path.join(os.tmpdir(), 'moss-m332-timer-arm-' + process.pid + '-' + Date.now());
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    resolveBinding: async () => binding,
    constraintSnapshotProvider: async () => ({ board: { actionableCount: 1, inProgressCount: 0 } }),
    constraintStateDir: stateDir, teamTimerIntervalMs: 20, teamTimerSupervisionIntervalMs: 20,
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'policy-1' }) },
    spoolPath: path.join(os.tmpdir(), 'moss-m332-timer-arm-spool-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  try {
    assert.ok(state.constraintHost);
    assert.equal(state.constraintTimerService.snapshot('team-a'), null);
    sessionControllerLive = true;
    await state.constraintHost.observe({ trigger: 'turn/end', sessionId: 'sid-lead-arm', binding, payload: {} });
    assert.ok(state.constraintTimerService.snapshot('team-a'), 'constraint evaluation registers the team for timer supervision');
    assert.equal(state.constraintTimerService.snapshot('team-a').exists, false);
    assert.equal(await waitFor(() => prompts.some((request) => request.sessionId === 'sid-lead-arm'), 2000), true, 'turn/end timer mismatch injects a sync_team_timer reminder through sessionController.prompt');
    assert.ok(promptSignals.length > 0);
    assert.ok(promptSignals.every((signal) => typeof signal?.throwIfAborted === 'function'));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(state.constraintTimerService.snapshot('team-a').exists, false, 'timer/tick supervision no longer auto-starts the team timer');
  } finally {
    state.dispose();
  }
});

test('m332 prune/compact resolve isolated preset services through the agent preset registry', async () => {
  class FakeHarnessError extends Error {}
  const pruneCalls = [];
  const compactCalls = [];
  const pruner = { pruneSession(session) { pruneCalls.push(session.id); return { pruned: [{ callId: 'call-1' }], charsRemoved: 12 }; } };
  const compaction = { async compactNow(agent, signal) { compactCalls.push({ id: agent.id, aborted: signal?.aborted === true }); return { compactionId: 'cmp-1', startSeq: 1, summarySeq: 2, endSeq: 3, shadowedTokenCount: 7 }; } };
  const presetRegistry = {
    composedPreset: () => 'moss-team',
    serviceFor: (agent, name) => (name === 'toolResultPruner' ? pruner : (name === 'compaction' ? compaction : undefined)),
  };
  const agent = {
    id: 'sid-moss', name: 'lead', status: 'idle',
    session: { id: 'sid-moss', header: { id: 'sid-moss', name: 'lead' } },
    ctx: { get(name) { if (name === 'agentPresets') return presetRegistry; return undefined; } },
  };
  const agents = [agent];
  const agentsService = { list: () => agents, get: (id) => agents.find((item) => item.id === id) };
  const ctx = {
    on() { return () => {}; },
    tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) {
      if (name === 'agents') return agentsService;
      if (name === 'agentPresets') return presetRegistry;
      return undefined;
    },
    logger: { warn() {} },
  };
  const client = {
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }),
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: () => ({}) },
    spoolPath: path.join(os.tmpdir(), 'moss-m332-scoped-svc-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  try {
    const pruned = await state.constraintPruneService({ sessionId: 'sid-moss', teamId: 'team-a' });
    assert.equal(pruned.status, 'applied');
    assert.equal(pruned.result.prunedCount, 1);
    assert.deepEqual(pruneCalls, ['sid-moss']);
    const compacted = await state.constraintCompactService({ sessionId: 'sid-moss', teamId: 'team-a' });
    assert.equal(compacted.status, 'applied');
    assert.equal(compacted.result.compactionId, 'cmp-1');
    assert.equal(compacted.result.shadowedTokenCount, 7);
    assert.deepEqual(compactCalls, [{ id: 'sid-moss', aborted: false }]);
  } finally {
    state.dispose();
  }
});

test('m332 workspace team cache resolves a leader session by teamId for timer reminders without a live agent', () => {
  const cacheFile = path.join(os.tmpdir(), 'moss-m332-workspace-team-' + process.pid + '-' + Date.now() + '.json');
  fs.writeFileSync(cacheFile, JSON.stringify({ workspaces: {
    'd:/x': { teamId: 'team-x', workspaceRoot: 'D:/x', workspaceKey: 'd:/x', leaderSessionId: 'sess-lead-x', verifiedAtMs: Date.now() },
  } }), 'utf8');
  try {
    const service = createWorkspaceTeamService({ baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-test', cacheFile });
    assert.equal(service.leaderForTeam('team-x'), 'sess-lead-x');
    assert.equal(service.leaderForTeam('team-unknown'), null);
  } finally {
    try { fs.unlinkSync(cacheFile); } catch { /* temp cleanup */ }
  }
});

test('m332 timer heartbeat renders an actionable Chinese instruction without private codes', () => {
  const heartbeatText = '你还没有为当前会话创建周期巡检定时任务。请用 schedule_create 创建一个：target 选 this_session，rrule 设为周期巡检间隔（例如每 10 分钟一次；按工具说明写 DTSTART + RRULE 两行）。到点后请查看任务板（dmt_summary）确认待办、进行中任务与成员状态；有可推进的事项就安排处理（分派/评论/置挡），见无变化可直接结束本轮。';
  for (const params of [
    { messageTemplateId: 'constraint.timer.heartbeat.v1', reasonCode: 'TEAM_TIMER_PATROL', params: {} },
    { messageTemplateId: 'constraint.notify', reasonCode: 'TEAM_TIMER_PATROL', params: {} },
    { messageTemplateId: 'constraint.timer.heartbeat.v1', reasonCode: 'OTHER', params: {} },
  ]) {
    const text = renderConstraintMessage(params);
    assert.equal(text, heartbeatText);
    assert.equal(text.startsWith('你还没有为当前会话创建周期巡检定时任务。'), true);
    for (const privateCode of ['TEAM_TIMER_PATROL', 'constraint.timer.heartbeat.v1', '团队约束提醒']) assert.equal(text.includes(privateCode), false, 'heartbeat text must not expose ' + privateCode);
    for (const action of ['schedule_create', 'this_session', 'rrule', 'DTSTART + RRULE', 'dmt_summary', '分派', '评论', '置挡', '结束本轮']) assert.equal(text.includes(action), true, 'heartbeat text must mention ' + action);
    assert.equal(text.includes('every_seconds'), false, 'DSH 0.4 schedule_create takes rrule, not every_seconds');
  }
  assert.equal(renderConstraintMessage({ messageTemplateId: 'constraint.timer.heartbeat.v1', reasonCode: 'TEAM_TIMER_PATROL' }, { overrideText: '团队自定义巡检提示' }), '团队自定义巡检提示');
  assert.equal(renderConstraintMessage({ messageTemplateId: 'constraint.unknown.v1', reasonCode: 'UNKNOWN_REASON', params: {} }), '团队约束提醒：UNKNOWN_REASON。');
});

test('m332 constraint reminder delivery prefers agents.get(sessionId).followup with a producer-owned source kind and falls back to sessionController.prompt', async () => {
  const followups = [];
  const prompts = [];
  const controller = { async prompt(request, signal) { prompts.push({ request, hasSignal: typeof signal?.throwIfAborted === 'function' }); return { accepted: true }; } };
  const leader = { id: 'sid-live', followup(message) { followups.push(message); } };
  const ctx = { agents: { get: (id) => (id === 'sid-live' ? leader : undefined) }, sessionController: controller };
  const text = '你还没有为当前会话创建周期巡检定时任务。请用 schedule_create 创建一个：target 选 this_session，rrule 设为周期巡检间隔（例如每 10 分钟一次；按工具说明写 DTSTART + RRULE 两行）。到点后请查看任务板（dmt_summary）确认待办、进行中任务与成员状态；有可推进的事项就安排处理（分派/评论/置挡），见无变化可直接结束本轮。';
  const primary = await deliverConstraintMessage({ ctx, sessionId: 'sid-live', text, requestId: 'moss-constraint:aaaa', promptMode: 'steer' });
  assert.equal(primary.channel, 'agent-followup');
  assert.equal(followups.length, 1);
  assert.equal(prompts.length, 0, 'followup path must not also call sessionController.prompt');
  const message = followups[0];
  assert.equal(typeof message.id, 'string');
  assert.ok(message.id.length > 0);
  assert.equal(message.role, 'user');
  assert.deepEqual(message.content, [{ type: 'text', text }]);
  assert.deepEqual(message.source, { kind: CONSTRAINT_REMINDER_SOURCE_KIND });
  assert.equal(CONSTRAINT_REMINDER_SOURCE_KIND, 'constraint-reminder');
  assert.equal(Object.isFrozen(message), true);
  assert.deepEqual(createConstraintReminderMessage('x', 'fixed-id'), { id: 'fixed-id', role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'constraint-reminder' } });

  const fallback = await deliverConstraintMessage({ ctx, sessionId: 'sid-offline', text, requestId: 'moss-constraint:bbbb', promptMode: 'queue' });
  assert.equal(fallback.channel, 'session-controller');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].request.sessionId, 'sid-offline');
  assert.equal(prompts[0].request.mode, 'queue');
  assert.equal(prompts[0].request.requestId, 'moss-constraint:bbbb');
  assert.equal(prompts[0].request.content[0].text, text);
  assert.equal(prompts[0].hasSignal, true, 'fallback prompt must carry a live AbortSignal');

  const noFollowup = { agents: { get: () => ({ id: 'sid-old' }) }, sessionController: controller };
  const oldAgent = await deliverConstraintMessage({ ctx: noFollowup, sessionId: 'sid-old', text, requestId: 'moss-constraint:cccc' });
  assert.equal(oldAgent.channel, 'session-controller');
  assert.equal(prompts.length, 2);

  const throwingFollowup = { agents: { get: () => ({ followup() { throw new Error('disposed'); } }) }, sessionController: controller };
  const recovered = await deliverConstraintMessage({ ctx: throwingFollowup, sessionId: 'sid-disposed', text, requestId: 'moss-constraint:dddd' });
  assert.equal(recovered.channel, 'session-controller');
  assert.equal(prompts.length, 3);

  await assert.rejects(() => deliverConstraintMessage({ ctx: { agents: {}, sessionController: {} }, sessionId: 'sid-none', text }), (error) => error.code === 'HOST_PROMPT_UNAVAILABLE' && error.retryable === true);
  await assert.rejects(() => deliverConstraintMessage({ ctx: { agents: {}, sessionController: {} }, sessionId: 'sid-none', text, unavailableCode: 'HOST_NOTIFY_UNAVAILABLE' }), (error) => error.code === 'HOST_NOTIFY_UNAVAILABLE' && error.retryable === true);
  const aborted = { get aborted() { return true; } };
  await assert.rejects(() => deliverConstraintMessage({ ctx, sessionId: 'sid-live', text, signal: aborted }), (error) => error.code === 'EXTERNAL_ABORT');
  assert.equal(followups.length, 1, 'aborted signal must not queue a followup');
});

test('m332 promptInject uses agents.followup with m331 override text and keeps fallback rendering', async () => {
  const followups = [];
  const ctx = {
    agents: { get: (id) => (id === 's-followup' ? { followup(message) { followups.push(message); } } : undefined) },
  };
  const bindings = createDshHostPortBindings({ ctx, resolvePromptText: (teamId, p) => renderConstraintMessage(p, { overrideText: '团队定制巡检：{actionableCount} 项待办' }) });
  const scope = { teamId: 'team-a', roleScope: 'leader', sessionId: 's-followup', agentId: 's-followup', memberId: 'lead', rootSessionId: 's-followup', turnId: 1, turnRevision: 1 };
  const out = await bindings.get('moss.prompt.inject').execute({ params: { target: { sessionId: scope.sessionId }, reasonCode: 'LEADER_BOARD_UNREAD', messageTemplateId: 'constraint.leader.board-unread.v1', params: { actionableCount: 2 } }, request: { scope }, idempotencyKey: 'followup-1' });
  assert.equal(out.status, 'applied');
  assert.equal(out.result.channel, 'agent-followup');
  assert.equal(out.result.mode, 'followup');
  assert.match(out.result.requestId, /^moss-constraint:[a-f0-9]{24}$/);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].content[0].text, '团队定制巡检：2 项待办');
  assert.deepEqual(followups[0].source, { kind: 'constraint-reminder' });

  const promptOnly = [];
  const fallback = createDshHostPortBindings({ ctx: { sessionController: { async prompt(request) { promptOnly.push(request); return { accepted: true }; } } } });
  const out2 = await fallback.get('moss.prompt.inject').execute({ params: { target: { sessionId: 's-fallback' }, reasonCode: 'TEAM_TIMER_PATROL', messageTemplateId: 'constraint.timer.heartbeat.v1' }, request: { scope: { ...scope, sessionId: 's-fallback', agentId: 's-fallback', memberId: 'lead' } }, idempotencyKey: 'fallback-1' });
  assert.equal(out2.result.channel, 'session-controller');
  assert.equal(out2.result.mode, 'steer');
  assert.equal(promptOnly.length, 1);
  assert.match(promptOnly[0].content[0].text, /^你还没有为当前会话创建周期巡检定时任务。请用 schedule_create 创建一个/);
  assert.equal(promptOnly[0].content[0].text.includes('TEAM_TIMER_PATROL'), false);
});

test('m332 constraint notify deliver (timer heartbeat) uses agents.followup and returns the readable reminder', async () => {
  class FakeHarnessError extends Error {}
  const followups = [];
  const prompts = [];
  const leader = {
    id: 'sid-lead', name: 'lead', status: 'idle',
    session: { id: 'sid-lead', header: { id: 'sid-lead', name: 'lead' } },
    followup(message) { followups.push(message); },
    ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined } },
  };
  const agentsService = { list: () => [leader], get: (id) => (id === 'sid-lead' ? leader : undefined) };
  const ctx = {
    on() { return () => {}; },
    tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) { if (name === 'agents') return agentsService; if (name === 'sessionController') return { async prompt(request) { prompts.push(request); return { accepted: true }; } }; return undefined; },
  };
  const client = { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }),
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: () => ({}) },
    spoolPath: path.join(os.tmpdir(), 'moss-m332-followup-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  try {
    const result = await state.constraintNotifyService.deliver({ teamId: 'team-a', target: { kind: 'leader', id: 'lead', sessionId: 'sid-lead' }, templateId: 'constraint.timer.heartbeat.v1', reasonCode: 'TEAM_TIMER_PATROL', idempotencyKey: 'heartbeat-1' });
    assert.equal(result.status, 'applied');
    assert.equal(result.result.delivered, true);
    assert.equal(result.result.transport, 'agent-followup');
    assert.equal(followups.length, 1);
    assert.equal(prompts.length, 0);
    assert.equal(followups[0].role, 'user');
    assert.equal(followups[0].source.kind, 'constraint-reminder');
    assert.equal(followups[0].content[0].text, '你还没有为当前会话创建周期巡检定时任务。请用 schedule_create 创建一个：target 选 this_session，rrule 设为周期巡检间隔（例如每 10 分钟一次；按工具说明写 DTSTART + RRULE 两行）。到点后请查看任务板（dmt_summary）确认待办、进行中任务与成员状态；有可推进的事项就安排处理（分派/评论/置挡），见无变化可直接结束本轮。');
  } finally {
    state.dispose();
  }
});
