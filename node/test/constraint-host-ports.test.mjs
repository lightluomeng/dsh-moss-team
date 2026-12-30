import test from 'node:test';
import assert from 'node:assert/strict';
import { createDshHostPortBindings } from '../constraint/host-ports.js';
import { createHostPortBindings } from '../constraint/host-adapter.js';
import { createConstraintHostDispatcher } from '../constraint/host-adapter.js';
import { makeRules, makeLeaderScope, makeScope } from './support/constraint-fixtures.mjs';
import { attachHost } from '../adapter/host-plugin.js';
import { sealRuleSet, compileRuleSet } from '../constraint/rule-set.js';
import os from 'node:os';
import path from 'node:path';

const NOW = 1766500000000;
const baseAuthority = () => ({ authoritySeq: 7, leaderEpoch: 3, leaderMode: 'normal', policyRevision: 'policy-r1' });
const makeRuleSet = (rules) => sealRuleSet({ schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: 'moss.test.host-ports.v1', rules });
const promptRule = (overrides = {}) => ({
  ruleId: 'moss.test.host-prompt', ruleVersion: '1.0.0', trigger: 'turn/end', scope: { roles: ['leader'] },
  when: { compare: { field: 'projection.turn.receivedMemberMessages', op: 'gte', value: 1 } },
  disposition: 'continue', severity: 'info', reasonCode: 'HOST_PROMPT_PROBE',
  actions: [{ actionId: 'remind', type: 'moss.prompt.inject', version: 1, timeoutMs: 500, params: { target: { roleScope: '${scope.roleScope}', sessionId: '${scope.sessionId}', agentId: '${scope.agentId}', memberId: '${scope.memberId}' }, reasonCode: 'LEADER_UNANSWERED_MEMBER_MESSAGE', messageTemplateId: 'constraint.leader.member-unanswered.v1', params: { receivedMemberMessages: { $field: 'projection.turn.receivedMemberMessages' } } }, idempotencyKey: 'prompt:${scope.teamId}:${scope.memberId}' }],
  autoExecutable: true, params: {}, ...overrides,
});

test('real DSH host ports: sessionController.prompt and workspaceRegistry.archiveSession bind with strict target scope and stable advisory delivery', async () => {
  const ctx = {
    sessionController: {
      prompts: [],
      async prompt(request, signal) { this.prompts.push({ request, aborted: signal?.aborted === true }); return { accepted: true }; },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      archived: [],
      async archiveSession(sessionId, options) { this.archived.push({ sessionId, options }); if (!this.archivedSessionIds.includes(sessionId)) this.archivedSessionIds.push(sessionId); },
    },
  };
  const bindings = createDshHostPortBindings({ ctx });
  assert.deepEqual([...bindings.keys()].sort(), ['moss.context.archive', 'moss.prompt.inject']);
  const scope = makeLeaderScope({ sessionId: 's-host-real', agentId: 'a-host-real', memberId: 'm-host-real', turnId: 1, turnRevision: 1 });
  const request = { scope };
  const prompt = bindings.get('moss.prompt.inject');
  const p1 = await prompt.execute({ params: { target: { roleScope: 'leader', sessionId: scope.sessionId, agentId: scope.agentId, memberId: scope.memberId }, reasonCode: 'LEADER_UNANSWERED_MEMBER_MESSAGE', messageTemplateId: 'constraint.leader.member-unanswered.v1', params: { receivedMemberMessages: 2, note: 'TOP_SECRET_USER_BODY' } }, request, idempotencyKey: 'prompt:stable', signal: undefined });
  assert.equal(p1.status, 'applied');
  assert.equal(p1.result.advisory, true);
  assert.equal(ctx.sessionController.prompts.length, 1);
  const sent = ctx.sessionController.prompts[0].request;
  assert.equal(sent.sessionId, scope.sessionId);
  assert.equal(sent.mode, 'steer');
  assert.equal(p1.result.mode, 'steer');
  assert.match(sent.requestId, /^moss-constraint:[a-f0-9]{24}$/);
  assert.equal(sent.requestId, p1.result.requestId);
  assert.match(sent.content[0].text, /有成员消息（2 条）尚未回复/);
  assert.equal(JSON.stringify(sent).includes('TOP_SECRET_USER_BODY'), false);
  const p2 = await prompt.execute({ params: { target: { sessionId: scope.sessionId }, reasonCode: 'LEADER_BOARD_UNREAD', messageTemplateId: 'constraint.leader.board-unread.v1', params: { actionableCount: 3 } }, request, idempotencyKey: 'prompt:stable' });
  assert.equal(p2.result.requestId, p1.result.requestId);
  await assert.rejects(() => prompt.execute({ params: { target: { sessionId: 'other-session' }, reasonCode: 'LEADER_BOARD_UNREAD', messageTemplateId: 'constraint.leader.board-unread.v1' }, request, idempotencyKey: 'prompt:wrong' }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
  for (const wrong of [{ roleScope: 'developer' }, { agentId: 'agent-other' }, { memberId: 'member-other' }]) {
    await assert.rejects(() => prompt.execute({ params: { target: { roleScope: scope.roleScope, sessionId: scope.sessionId, agentId: scope.agentId, memberId: scope.memberId, ...wrong }, reasonCode: 'LEADER_BOARD_UNREAD', messageTemplateId: 'constraint.leader.board-unread.v1' }, request, idempotencyKey: 'prompt:wrong-scope' }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
  }
  assert.equal(ctx.sessionController.prompts.length, 2);

  const archive = bindings.get('moss.context.archive');
  const a1 = await archive.execute({ params: { target: { sessionId: scope.sessionId }, reasonCode: 'READY_TO_REST', preserveAuditEvidence: true }, request });
  assert.equal(a1.status, 'applied');
  assert.equal(a1.result.archived, true);
  assert.deepEqual(ctx.workspaceRegistry.archived, [{ sessionId: scope.sessionId, options: { stopActivity: true } }]);
  const a2 = await archive.execute({ params: { target: { sessionId: scope.sessionId }, reasonCode: 'READY_TO_REST' }, request });
  assert.equal(a2.status, 'noop');
  assert.equal(a2.result.alreadyArchived, true);
  await assert.rejects(() => archive.execute({ params: { target: { sessionId: 'other-session' }, reasonCode: 'READY_TO_REST' }, request }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
  await assert.rejects(() => archive.execute({ params: { target: { roleScope: 'developer', sessionId: scope.sessionId, agentId: scope.agentId, memberId: scope.memberId }, reasonCode: 'READY_TO_REST' }, request }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
  await assert.rejects(() => archive.execute({ params: { target: { roleScope: 'leader', sessionId: scope.sessionId, agentId: 'agent-other', memberId: scope.memberId }, reasonCode: 'READY_TO_REST' }, request }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
  assert.equal(ctx.workspaceRegistry.archived.length, 1);
});

test('host service port bindings: timer.sync and pruneToolResults use real service interfaces, scope checks and signal/deadline; absent services remain unbound', async () => {
  const calls = [];
  const services = {
    async timerSync(args) { calls.push({ kind: 'timer', args }); return { status: 'applied', result: { revision: 2 } }; },
    async pruneToolResults(args) { calls.push({ kind: 'prune', args }); return { status: 'applied', result: { pruned: 1 } }; },
  };
  const bindings = createDshHostPortBindings({ hostServices: services });
  assert.deepEqual([...bindings.keys()].sort(), ['moss.context.pruneToolResults', 'moss.timer.sync']);
  const timer = bindings.get('moss.timer.sync');
  const controller = new AbortController();
  const systemScope = makeScope({ teamId: 'team-a', roleScope: 'system', sessionId: 'sys', agentId: 'sys', memberId: 'sys', turnId: 1, turnRevision: 1 });
  const timerResult = await timer.execute({ params: { desired: 'active', reasonCode: 'TEAM_TIMER_WORK_NEEDED', evidence: { actionableCount: 2 } }, request: { scope: systemScope }, idempotencyKey: 'timer:k1', signal: controller.signal, deadlineMs: NOW + 500 });
  assert.equal(timerResult.status, 'applied');
  assert.equal(calls[0].kind, 'timer');
  assert.equal(calls[0].args.teamId, 'team-a');
  assert.equal(calls[0].args.desired, 'active');
  assert.equal(calls[0].args.idempotencyKey, 'timer:k1');
  assert.equal(calls[0].args.signal, controller.signal);
  assert.equal(calls[0].args.deadlineMs, NOW + 500);
  await assert.rejects(() => timer.execute({ params: { desired: 'active', reasonCode: 'TEAM_TIMER_WORK_NEEDED' }, request: { scope: makeLeaderScope() }, idempotencyKey: 'timer:bad' }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
  const prune = bindings.get('moss.context.pruneToolResults');
  const devScope = makeScope({ teamId: 'team-a', roleScope: 'developer', sessionId: 's-dev-real', agentId: 'a-dev-real', memberId: 'm-dev-real', turnId: 1, turnRevision: 1 });
  const pruneResult = await prune.execute({ params: { roleScope: 'developer', keepTurns: 8, contextRevision: 11, candidateCount: 5, oldestToolResultAgeTurns: 12, reasonCode: 'TOOL_RESULTS_PRUNE_BY_ROLE' }, request: { scope: devScope }, idempotencyKey: 'prune:k1', signal: controller.signal, deadlineMs: NOW + 500 });
  assert.equal(pruneResult.status, 'applied');
  assert.equal(calls[1].kind, 'prune');
  assert.equal(calls[1].args.sessionId, 's-dev-real');
  assert.equal(calls[1].args.agentId, 'a-dev-real');
  assert.equal(calls[1].args.keepTurns, 8);
  assert.equal(calls[1].args.contextRevision, 11);
  await assert.rejects(() => prune.execute({ params: { roleScope: 'analyst', keepTurns: 8, contextRevision: 11, reasonCode: 'TOOL_RESULTS_PRUNE_BY_ROLE' }, request: { scope: devScope }, idempotencyKey: 'prune:bad' }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
  assert.equal(createDshHostPortBindings({}).size, 0);
});

test('host-plugin enabled constraints auto-binds real DSH prompt/archive services when explicit bindings are omitted, default off stays unbound', async () => {
  class FakeHarnessError extends Error {}
  const handlers = new Map();
  const ctx = {
    on(event, listener) { handlers.set(event, listener); return () => {}; },
    tools: { register() { return () => {}; } },
    sessionController: { async prompt() { return { accepted: true }; } },
    workspaceRegistry: { archivedSessionIds: [], async archiveSession() {} },
  };
  const client = { async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const authorityProvider = () => ({ authoritySeq: 7, leaderEpoch: 3, leaderMode: 'normal', policyRevision: 'policy-r1' });
  const baseConfig = (constraints) => ({ client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, resolveBinding: async () => binding, constraints, maxAttempts: 1, budgetMs: 500, spoolPath: path.join(os.tmpdir(), 'moss-constraint-host-ports-' + process.pid + '.jsonl') });
  const enabled = await attachHost(ctx, baseConfig({ enabled: true, mode: 'shadow', ruleSet: makeRules(), authorityProvider, projectionProvider: () => ({}) }));
  const bound = enabled.constraintHost.diagnostics().boundPorts.map((item) => item.type).sort();
  assert.deepEqual(bound, ['moss.attach.suggestPaths', 'moss.context.archive', 'moss.context.compact', 'moss.context.pruneToolResults', 'moss.member.readyToRest', 'moss.notify.send', 'moss.prompt.inject', 'moss.timer.sync', 'moss.tool.restrict']);
  enabled.dispose();
  const disabled = await attachHost(ctx, baseConfig({ enabled: false }));
  assert.equal(disabled.constraintHost, null);
  disabled.dispose();
});

const waitFor = async (predicate, timeoutMs = 500) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test('default off/shadow/teamIds: off preserves old hook and never touches real ports; shadow dry-run zero prompt side effects; enforce only allowlisted teams; pre-abort zero calls', async () => {
  class FakeHarnessError extends Error {}
  const prompts = [];
  const handlers = new Map();
  const ctx = {
    on(event, listener) { handlers.set(event, listener); return () => {}; },
    tools: { register() { return () => {}; } },
    sessionController: { async prompt(request) { prompts.push(request); return { accepted: true }; } },
  };
  const client = { async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
  const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const authorityProvider = baseAuthority;
  const projectionProvider = () => ({ turn: { receivedMemberMessages: 1 } });
  const config = (constraints) => ({ client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, resolveBinding: async () => binding, constraints, maxAttempts: 1, budgetMs: 500, projectionProvider, spoolPath: path.join(os.tmpdir(), 'moss-constraint-off-' + process.pid + '.jsonl') });
  const off = await attachHost(ctx, config({ enabled: false }));
  assert.equal(off.constraintHost, null);
  let offNext = 0;
  const offDecision = await handlers.get('tools/pre-execute')({ callId: 'off', name: 'dmt_create', arguments: { weight: 3 }, agent: { session: { id: 's-off' } } }, async () => { offNext += 1; return { kind: 'allow' }; });
  assert.equal(offDecision.kind, 'allow');
  assert.equal(offNext, 1);
  handlers.get('turn/end')({ agent: { session: { id: 's-off' } } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(prompts.length, 0);
  off.dispose();

  const shadow = await attachHost(ctx, config({ enabled: true, mode: 'shadow', ruleSet: makeRuleSet([promptRule()]), authorityProvider, projectionProvider }));
  handlers.get('turn/end')({ agent: { session: { id: 's-shadow' } } });
  await waitFor(() => shadow.constraintHost.diagnostics().observations >= 1);
  assert.equal(prompts.length, 0);
  assert.equal(shadow.constraintHost.diagnostics().actionsApplied, 0);
  shadow.dispose();

  const enforced = await attachHost(ctx, config({ enabled: true, mode: 'enforce', teamIds: ['team-a'], ruleSet: makeRuleSet([promptRule()]), authorityProvider, projectionProvider }));
  handlers.get('turn/end')({ agent: { session: { id: 's-enforced' } } });
  await waitFor(() => prompts.length === 1);
  assert.match(prompts[0].content[0].text, /有成员消息（1 条）尚未回复/);
  assert.equal(prompts[0].sessionId, 's-enforced');
  handlers.get('turn/end')({ agent: { session: { id: 's-enforced' } } });
  await waitFor(() => enforced.constraintHost.diagnostics().observations >= 2);
  assert.equal(prompts.length, 1);
  const outsider = await enforced.constraintHost.observe({ trigger: 'turn/end', sessionId: 's-outsider', binding: { ...binding, teamId: 'team-b', memberId: 'm-outsider' }, payload: {}, projection: { turn: { receivedMemberMessages: 1 } } });
  assert.equal(outsider.kind, 'skipped');
  const cancelled = new AbortController();
  cancelled.abort(new Error('pre-cancelled'));
  const aborted = await enforced.constraintHost.observe({ trigger: 'turn/end', sessionId: 's-enforced', binding, payload: {}, projection: { turn: { receivedMemberMessages: 1 } }, signal: cancelled.signal });
  assert.equal(aborted.result.outcome, 'error');
  assert.equal(aborted.result.error.code, 'EXTERNAL_ABORT');
  assert.equal(prompts.length, 1);
  enforced.dispose();
});

test('real archive+clear host-port path: archive failure skips clear, success clears only after archive, repeated archive noop remains safe', async () => {
  const events = [];
  const registry = {
    archivedSessionIds: [],
    failNext: true,
    async archiveSession(sessionId, options) {
      events.push('archive:' + sessionId + ':' + (options?.stopActivity === true));
      if (this.failNext) { this.failNext = false; throw new Error('archive store unavailable'); }
      if (!this.archivedSessionIds.includes(sessionId)) this.archivedSessionIds.push(sessionId);
    },
  };
  const rule = {
    ruleId: 'moss.test.host-archive-clear', ruleVersion: '1.0.0', trigger: 'turn/start', scope: { roles: ['developer'] },
    when: { compare: { field: 'projection.member.readyToRest', op: 'eq', value: true } },
    disposition: 'continue', severity: 'info', reasonCode: 'READY_TO_REST_ARCHIVE',
    actions: [
      { actionId: 'archive', type: 'moss.context.archive', version: 1, params: { target: { roleScope: '${scope.roleScope}', sessionId: '${scope.sessionId}', agentId: '${scope.agentId}', memberId: '${scope.memberId}' }, reasonCode: 'READY_TO_REST', preserveAuditEvidence: true }, idempotencyKey: 'archive:${scope.teamId}:${scope.memberId}' },
      { actionId: 'clear', type: 'moss.member.readyToRest', version: 1, dependsOn: ['archive'], requiresStatus: ['applied', 'noop'], params: { target: { memberId: '${scope.memberId}', sessionId: '${scope.sessionId}', agentId: '${scope.agentId}' }, ready: false, reasonCode: 'READY_TO_REST_ARCHIVED' }, idempotencyKey: 'clear:${scope.teamId}:${scope.memberId}:${request.eventId}' },
    ],
    autoExecutable: true, params: {},
  };
  const ruleSet = makeRuleSet([rule]);
  const bindings = createDshHostPortBindings({ ctx: { workspaceRegistry: registry }, hostServices: { async memberReadyToRest(args) { events.push('clear:' + args.memberId + ':' + String(args.ready)); return { status: 'applied', result: { ready: false } }; } } });
  const binding = { managed: true, teamId: 'team-a', role: 'developer', roleScope: 'developer', agentId: 'a-dev-real', memberId: 'm-dev-real' };
  const makeDispatcher = () => createConstraintHostDispatcher({ ruleSet, constraints: { enabled: true, mode: 'enforce' }, authorityProvider: baseAuthority, projectionProvider: () => ({ member: { readyToRest: true } }), portBindings: bindings, now: () => NOW });
  const d1 = makeDispatcher();
  const failed = await d1.observe({ trigger: 'turn/start', sessionId: 's-dev-real', binding, payload: {} });
  assert.equal(failed.result.actions[0].status, 'failed');
  assert.equal(failed.result.actions[1].status, 'skipped');
  assert.equal(failed.result.actions[1].reasonCode, 'prior_action_failed');
  assert.deepEqual(events, ['archive:s-dev-real:true']);
  const succeeded = await d1.observe({ trigger: 'turn/start', sessionId: 's-dev-real', binding, payload: {} });
  assert.equal(succeeded.result.actions[0].status, 'applied');
  assert.equal(succeeded.result.actions[1].status, 'applied');
  assert.deepEqual(events, ['archive:s-dev-real:true', 'archive:s-dev-real:true', 'clear:m-dev-real:false']);
  const d2 = makeDispatcher();
  const repeated = await d2.observe({ trigger: 'turn/start', sessionId: 's-dev-real', binding, payload: {} });
  assert.equal(repeated.result.actions[0].status, 'noop');
  assert.equal(repeated.result.actions[1].status, 'applied');
  assert.equal(events.length, 4);
  assert.equal(events[2], 'clear:m-dev-real:false');
  assert.equal(events[3], 'clear:m-dev-real:false');
});

test('C1/C2 on real host-port path: timeout signal reaches prompt and is aborted; pre-abort zero calls; between-action abort preserves receipt progress and retry replays only first; retry backoff abort is prompt', async () => {
  const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const run = async (rule, promptImpl, options = {}) => {
    const ctx = { sessionController: { prompt: promptImpl } };
    const bindings = createDshHostPortBindings({ ctx });
    const dispatcher = createConstraintHostDispatcher({ ruleSet: makeRuleSet([rule]), constraints: { enabled: true, mode: 'enforce' }, authorityProvider: baseAuthority, projectionProvider: () => ({ turn: { receivedMemberMessages: 1 } }), portBindings: bindings, now: () => NOW, sleep: options.sleep, receiptStore: options.receiptStore });
    return { dispatcher, ctx };
  };

  let capturedSignal;
  const timedRule = promptRule({ ruleId: 'moss.test.host-timeout', actions: [{ actionId: 'remind', type: 'moss.prompt.inject', version: 1, timeoutMs: 25, params: { target: { roleScope: '${scope.roleScope}', sessionId: '${scope.sessionId}', agentId: '${scope.agentId}', memberId: '${scope.memberId}' }, reasonCode: 'LEADER_UNANSWERED_MEMBER_MESSAGE', messageTemplateId: 'constraint.leader.member-unanswered.v1', params: { receivedMemberMessages: 1 } }, idempotencyKey: 'timeout:${scope.memberId}' }] });
  const timeoutRun = await run(timedRule, (request, signal) => { capturedSignal = signal; return new Promise(() => {}); });
  const timeoutResult = await timeoutRun.dispatcher.observe({ trigger: 'turn/end', sessionId: 's-host-timeout', binding, payload: {} });
  assert.equal(timeoutResult.result.actions[0].status, 'timeout');
  assert.equal(timeoutResult.result.actions[0].reasonCode, 'HOST_TIMEOUT');
  assert.equal(capturedSignal?.aborted, true);
  assert.equal(timeoutRun.dispatcher.engine.receiptStore.records.size, 0);

  let preCalls = 0;
  const preRun = await run(promptRule({ ruleId: 'moss.test.host-preabort', actions: [{ ...promptRule().actions[0], idempotencyKey: 'pre:${scope.memberId}' }] }), async () => { preCalls += 1; return { accepted: true }; });
  const preController = new AbortController();
  preController.abort(new Error('pre'));
  const preResult = await preRun.dispatcher.observe({ trigger: 'turn/end', sessionId: 's-host-preabort', binding, payload: {}, signal: preController.signal });
  assert.equal(preResult.result.outcome, 'error');
  assert.equal(preResult.result.error.code, 'EXTERNAL_ABORT');
  assert.equal(preCalls, 0);
  assert.equal(preRun.dispatcher.engine.receiptStore.records.size, 0);

  const promptAction = (actionId, key) => ({ actionId, type: 'moss.prompt.inject', version: 1, timeoutMs: 500, params: { target: { roleScope: '${scope.roleScope}', sessionId: '${scope.sessionId}', agentId: '${scope.agentId}', memberId: '${scope.memberId}' }, reasonCode: 'LEADER_UNANSWERED_MEMBER_MESSAGE', messageTemplateId: 'constraint.leader.member-unanswered.v1', params: { receivedMemberMessages: 1 } }, idempotencyKey: key });
  let betweenCalls = 0;
  const betweenRule = promptRule({ ruleId: 'moss.test.host-between', actions: [promptAction('first', 'host-between:first'), promptAction('second', 'host-between:second')] });
  const betweenRun = await run(betweenRule, async () => { betweenCalls += 1; return { accepted: true }; });
  const betweenController = new AbortController();
  const originalCommit = betweenRun.dispatcher.engine.receiptStore.commit.bind(betweenRun.dispatcher.engine.receiptStore);
  betweenRun.dispatcher.engine.receiptStore.commit = (...args) => { const out = originalCommit(...args); betweenController.abort(new Error('between')); return out; };
  const first = await betweenRun.dispatcher.observe({ trigger: 'turn/end', sessionId: 's-host-between', binding, payload: {}, signal: betweenController.signal });
  assert.equal(first.result.outcome, 'error');
  assert.equal(first.result.error.code, 'EXTERNAL_ABORT');
  assert.equal(first.result.actions.length, 1);
  assert.equal(first.result.actions[0].actionId, 'first');
  assert.equal(first.result.actions[0].status, 'applied');
  assert.equal(first.result.matched.includes('moss.test.host-between'), true);
  assert.equal(first.result.trace.rules.some((item) => item.ruleId === 'moss.test.host-between'), true);
  assert.equal(first.result.error.details.partial.completedReceipts[0].actionId, 'first');
  assert.equal(first.result.error.details.partial.completedReceipts[0].receiptId, first.result.actions[0].receiptId);
  assert.equal(betweenCalls, 1);
  const replayRun = await run(betweenRule, async () => { betweenCalls += 1; return { accepted: true }; }, { receiptStore: betweenRun.dispatcher.engine.receiptStore });
  const retried = await replayRun.dispatcher.observe({ trigger: 'turn/end', sessionId: 's-host-between', binding, payload: {} });
  assert.equal(retried.result.outcome, 'continue');
  assert.equal(retried.result.actions[0].status, 'replayed');
  assert.equal(retried.result.actions[0].receiptId, first.result.actions[0].receiptId);
  assert.equal(retried.result.actions[1].status, 'applied');
  assert.equal(betweenCalls, 2);

  let backoffCalls = 0;
  const backoffRule = promptRule({ ruleId: 'moss.test.host-backoff', retry: { maxAttempts: 2, backoffMs: 120 }, actions: [promptAction('remind', 'host-backoff:${scope.memberId}')] });
  const backoffRun = await run(backoffRule, async () => { backoffCalls += 1; const error = new Error('prompt temporarily unavailable'); error.code = 'HOST_UNAVAILABLE'; error.retryable = true; throw error; });
  const backoffController = new AbortController();
  setTimeout(() => backoffController.abort(new Error('backoff abort')), 10);
  const started = performance.now();
  const backoffResult = await backoffRun.dispatcher.observe({ trigger: 'turn/end', sessionId: 's-host-backoff', binding, payload: {}, signal: backoffController.signal });
  const elapsed = performance.now() - started;
  assert.equal(backoffResult.result.outcome, 'error');
  assert.equal(backoffResult.result.error.code, 'EXTERNAL_ABORT');
  assert.equal(elapsed < 80, true, 'host backoff abort elapsed=' + elapsed);
  assert.equal(backoffCalls, 1);
  assert.equal(backoffResult.result.actions.length, 1);
  assert.equal(backoffResult.result.actions[0].status, 'failed');
  assert.equal(backoffResult.result.actions[0].reasonCode, 'HOST_UNAVAILABLE');
  assert.equal(backoffResult.result.actions[0].attempts, 1);
  assert.equal(backoffResult.result.warnings.some((item) => item.code === 'HOST_UNAVAILABLE' && item.actionId === 'remind'), true);
  assert.equal(backoffRun.dispatcher.engine.receiptStore.records.size, 0);
  assert.equal(backoffRun.dispatcher.engine.receiptStore.reservedKeys.size, 0);
});

test('Orleans supply integration: host-plugin loads rule set and authority only from supply, filters ports by manifest, defaults off untouched, enforce fails closed without supply, shadow warns without side effects', async () => {
  class FakeHarnessError extends Error {}
  const built = makeRuleSet([promptRule({ ruleId: 'moss.test.supply-prompt' })]);
  const compiled = compileRuleSet(built);
  const rawSupply = () => ({
    sessionId: 's-supply', teamId: 'team-a', role: 'leader', memberId: 'm-leader', initialized: true, authorizable: true, code: 'authorizable', flags: [],
    authoritySeq: 10, leaderEpoch: 3, leaderMode: 'normal', leaderModeValid: true, toolPolicyRevision: 4,
    policyRevision: 9, configRevision: 5, ruleSetRevision: built.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash,
    constraintCapabilities: { ports: [{ type: 'moss.prompt.inject', version: 1 }, { type: 'moss.workspace.write', version: 1 }] },
    ruleSetDocument: built,
  });
  let supplyMode = 'ok';
  let supplyCalls = 0;
  const prompts = [];
  const handlers = new Map();
  const ctx = {
    on(event, listener) { handlers.set(event, listener); return () => {}; },
    tools: { register() { return () => {}; } },
    sessionController: { async prompt(request) { prompts.push(request); return { accepted: true }; } },
  };
  const client = {
    async constraintSupply(sessionId) {
      supplyCalls += 1;
      assert.equal(sessionId, 's-supply');
      if (supplyMode === 'fail') throw new Error('constraint-supply unavailable');
      if (supplyMode === 'changed') return { ...rawSupply(), authoritySeq: 11, ruleSetDocument: { ...built, sourceHash: 'sha256:' + 'f'.repeat(64) } };
      return rawSupply();
    },
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const config = (constraints) => ({ client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, resolveBinding: async () => binding, constraints, maxAttempts: 1, budgetMs: 500, projectionProvider: () => ({ turn: { receivedMemberMessages: 1 } }), spoolPath: path.join(os.tmpdir(), 'moss-constraint-supply-host-' + process.pid + '.jsonl') });
  const off = await attachHost(ctx, config({ enabled: false, supply: { mode: 'orleans', sessionId: 's-supply', teamId: 'team-a' } }));
  assert.equal(off.constraintHost, null);
  assert.equal(supplyCalls, 0);
  off.dispose();

  const enabled = await attachHost(ctx, config({ enabled: true, mode: 'enforce', supply: { mode: 'orleans', sessionId: 's-supply', teamId: 'team-a' } }));
  assert.ok(enabled.constraintHost);
  assert.equal(enabled.constraintSupply.loadedRevision, built.ruleSetRevision);
  assert.deepEqual(enabled.constraintHost.diagnostics().boundPorts.map((item) => item.type), ['moss.prompt.inject']);
  assert.equal(enabled.constraintHost.diagnostics().ruleSetRevision, built.ruleSetRevision);
  const observeBinding = { ...binding, agentId: 'a-supply' };
  const okResult = await enabled.constraintHost.observe({ trigger: 'turn/end', sessionId: 's-supply', binding: observeBinding, payload: {}, projection: { turn: { receivedMemberMessages: 1 } } });
  assert.equal(okResult.result.outcome, 'continue');
  assert.equal(okResult.result.actions[0].status, 'applied');
  assert.equal(prompts.length, 1);
  supplyMode = 'fail';
  const failed = await enabled.constraintHost.observe({ trigger: 'turn/end', sessionId: 's-supply', binding: observeBinding, payload: {}, projection: { turn: { receivedMemberMessages: 1 } } });
  assert.equal(failed.kind, 'error');
  assert.equal(failed.error.code, 'AUTHORITY_INVALID');
  assert.equal(prompts.length, 1);
  assert.match(enabled.constraintSupply.lastError, /ORLEANS_SUPPLY_UNAVAILABLE|constraint supply unavailable/);
  let blockedNext = 0;
  await assert.rejects(() => handlers.get('tools/pre-execute')({ callId: 'supply-enforce', name: 'dmt_create', arguments: { weight: 3 }, agent: { session: { id: 's-supply' } } }, async () => { blockedNext += 1; return { kind: 'allow' }; }));
  assert.equal(blockedNext, 0);
  enabled.dispose();

  const shadowFail = await attachHost(ctx, config({ enabled: true, mode: 'shadow', supply: { mode: 'orleans', sessionId: 's-supply', teamId: 'team-a' } }));
  assert.equal(shadowFail.constraintHost, null);
  assert.equal(shadowFail.warnings.some((item) => item.code === 'constraint_host_disabled'), true);
  let shadowNext = 0;
  const shadowDecision = await handlers.get('tools/pre-execute')({ callId: 'supply-shadow', name: 'dmt_create', arguments: { weight: 3 }, agent: { session: { id: 's-supply' } } }, async () => { shadowNext += 1; return { kind: 'allow' }; });
  assert.equal(shadowDecision.kind, 'allow');
  assert.equal(shadowNext, 1);
  assert.equal(prompts.length, 1);
  shadowFail.dispose();

  supplyMode = 'fail';
  const enforceStartupFail = await attachHost(ctx, config({ enabled: true, mode: 'enforce', supply: { mode: 'orleans', sessionId: 's-supply', teamId: 'team-a' } }));
  assert.equal(enforceStartupFail.constraintHost, null);
  let enforceNext = 0;
  await assert.rejects(() => handlers.get('tools/pre-execute')({ callId: 'supply-startup-fail', name: 'dmt_create', arguments: { weight: 3 }, agent: { session: { id: 's-supply' } } }, async () => { enforceNext += 1; return { kind: 'allow' }; }));
  assert.equal(enforceNext, 0);
  assert.equal(enforceStartupFail.stats.constraintErrors, 1);
  enforceStartupFail.dispose();
});

test('automatic constraint events: enabled plugin feeds turn/context/member/timer events from host listeners; default off does not register constraint-only listeners', async () => {
  class FakeHarnessError extends Error {}
  const handlers = new Map();
  const on = (event, listener) => {
    if (!handlers.has(event)) handlers.set(event, []);
    handlers.get(event).push(listener);
    return () => {};
  };
  const ctx = { on, tools: { register() { return () => {}; } } };
  const client = {
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const config = (constraints) => ({ client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, resolveBinding: async () => binding, constraints, maxAttempts: 1, budgetMs: 500, spoolPath: path.join(os.tmpdir(), 'moss-constraint-events-' + process.pid + '.jsonl') });
  const off = await attachHost(ctx, config({ enabled: false }));
  assert.equal(handlers.has('context/prepare'), false);
  assert.equal(handlers.has('member/message'), false);
  assert.equal(handlers.has('timer/tick'), false);
  assert.equal(handlers.has('turn/start'), true);
  off.dispose();
  handlers.clear();

  const state = await attachHost(ctx, config({ enabled: true, mode: 'shadow', ruleSet: makeRuleSet([promptRule()]), authorityProvider: baseAuthority, projectionProvider: () => ({ turn: { receivedMemberMessages: 1 } }) }));
  const observed = [];
  const timers = [];
  state.constraintHost.observe = async (input) => { observed.push(input.trigger); return { kind: 'shadow' }; };
  state.constraintHost.timerTick = async (input) => { timers.push(input.teamId); return { kind: 'shadow' }; };
  const emit = async (event, payload) => { for (const listener of handlers.get(event) ?? []) listener(payload); };
  await emit('turn/start', { agent: { session: { id: 's-events' } }, resumed: false });
  await emit('turn/end', { agent: { session: { id: 's-events' } } });
  await emit('context/prepare', { sessionId: 's-events', contextRevision: 2 });
  await emit('member/message', { sessionId: 's-events', memberId: 'm-leader' });
  await emit('timer/tick', { teamId: 'team-a', revision: 3 });
  await waitFor(() => observed.includes('timer/tick') === false && observed.includes('context/prepare') && observed.includes('member/message') && observed.includes('turn/start') && observed.includes('turn/end') && timers.includes('team-a'));
  assert.equal(observed.includes('turn/start'), true);
  assert.equal(observed.includes('turn/end'), true);
  assert.equal(observed.includes('context/prepare'), true);
  assert.equal(observed.includes('member/message'), true);
  assert.deepEqual(timers, ['team-a']);
  state.dispose();
});

test('Orleans supply changed revision/rollback/policy drift marks invalidated AUTH_STALE with invalidated warning; in-flight refresh is aborted and clients cleared on dispose', async () => {
  class FakeHarnessError extends Error {}
  const builtV1 = makeRuleSet([promptRule({ ruleId: 'moss.test.supply-prompt' })]);
  const compiledV1 = compileRuleSet(builtV1);
  const builtV2 = sealRuleSet({ schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: 'moss.test.host-ports.v2', rules: [promptRule({ ruleId: 'moss.test.supply-prompt-v2' })] });
  const compiledV2 = compileRuleSet(builtV2);
  const raw = (doc, compiled, overrides = {}) => ({
    sessionId: 's-supply', teamId: 'team-a', role: 'leader', memberId: 'm-leader', initialized: true, authorizable: true, code: 'authorizable', flags: [],
    authoritySeq: 10, leaderEpoch: 3, leaderMode: 'normal', leaderModeValid: true, toolPolicyRevision: 4, policyRevision: 'policy-r1', configRevision: 5,
    ruleSetRevision: doc.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash,
    constraintCapabilities: { ports: [{ type: 'moss.prompt.inject', version: 1 }] }, ruleSetDocument: doc, ...overrides,
  });
  let mode = 'ok';
  let capturedSignal = null;
  let lastSupplySignal = null;
  const handlers = new Map();
  const ctx = { on(event, listener) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(listener); return () => {}; }, tools: { register() { return () => {}; } } };
  const client = {
    async constraintSupply(sessionId, options = {}) {
      if (options?.signal) lastSupplySignal = options.signal;
      if (mode === 'hang') return await new Promise((_, reject) => { capturedSignal = options.signal; options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }); });
      if (mode === 'changed') return raw(builtV2, compiledV2, { authoritySeq: 10 });
      if (mode === 'rollback') return raw(builtV1, compiledV1, { authoritySeq: 11 });
      if (mode === 'policy') return raw(builtV1, compiledV1, { authoritySeq: 10, policyRevision: 'policy-r2' });
      return raw(builtV1, compiledV1);
    },
    async decideHook() { return { protocolVersion: '1.0', requestId: 'r', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook() { return { protocolVersion: '1.0', requestId: 'r', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const config = (constraints) => ({ client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, resolveBinding: async () => binding, constraints, maxAttempts: 1, budgetMs: 500, projectionProvider: () => ({ turn: { receivedMemberMessages: 1 } }), spoolPath: path.join(os.tmpdir(), 'moss-constraint-changed-' + process.pid + '.jsonl') });
  const state = await attachHost(ctx, config({ enabled: true, mode: 'shadow', supply: { mode: 'orleans', sessionId: 's-supply', teamId: 'team-a', refreshIntervalMs: 1000 } }));
  assert.ok(state.constraintHost);
  const observeInput = { trigger: 'turn/end', sessionId: 's-supply', binding: { ...binding, agentId: 'a-supply' }, payload: {}, projection: { turn: { receivedMemberMessages: 1 } } };
  const requestController = new AbortController();
  const initial = await state.constraintHost.observe({ ...observeInput, signal: requestController.signal });
  assert.equal(initial.result.outcome, 'continue');
  assert.deepEqual(initial.result.matched, []);
  assert.equal(initial.result.actions.length, 0);
  assert.equal(initial.result.skipped.some((item) => item.ruleId === 'moss.test.supply-prompt' && item.reason === 'required_action_unavailable'), true);
  assert.equal(initial.result.warnings.some((item) => item.code === 'CAPABILITY_UNAVAILABLE' && item.actionId === 'remind'), true);
  assert.equal(lastSupplySignal, requestController.signal);
  mode = 'changed';
  const changed = await state.constraintHost.observe(observeInput);
  assert.equal(changed.kind, 'error');
  assert.equal(changed.error.code, 'AUTHORITY_STALE');
  assert.equal(state.constraintSupply.invalidated, true);
  assert.equal(state.constraintSupply.lastError, 'ORLEANS_RULE_SET_CHANGED');
  await new Promise((resolve) => setTimeout(resolve, 1120));
  assert.equal(state.warnings.some((item) => item.code === 'constraint_supply_invalidated' && item.message === 'ORLEANS_RULE_SET_CHANGED'), true, JSON.stringify(state.warnings));
  mode = 'rollback';
  const rollback = await state.constraintHost.observe(observeInput);
  assert.equal(rollback.kind, 'error');
  assert.equal(rollback.error.code, 'AUTHORITY_STALE');
  assert.equal(state.constraintSupply.invalidated, true);
  state.dispose();

  mode = 'ok';
  const policy = await attachHost(ctx, config({ enabled: true, mode: 'shadow', supply: { mode: 'orleans', sessionId: 's-supply', teamId: 'team-a' } }));
  await policy.constraintHost.observe(observeInput);
  mode = 'policy';
  const drift = await policy.constraintHost.observe(observeInput);
  assert.equal(drift.kind, 'error');
  assert.equal(drift.error.code, 'AUTHORITY_STALE');
  assert.equal(policy.constraintSupply.invalidated, true);
  assert.equal(policy.constraintSupply.lastError, 'ORLEANS_AUTHORITY_STALE');
  policy.dispose();

  mode = 'ok';
  const hang = await attachHost(ctx, config({ enabled: true, mode: 'shadow', supply: { mode: 'orleans', sessionId: 's-supply', teamId: 'team-a', refreshIntervalMs: 1000 } }));
  mode = 'hang';
  await new Promise((resolve) => setTimeout(resolve, 1120));
  assert.ok(capturedSignal);
  assert.equal(capturedSignal.aborted, false);
  hang.dispose();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(capturedSignal.aborted, true);
  assert.equal(hang.warnings.some((item) => item.code === 'constraint_supply_refresh_failed'), false);
});

test('host-adapter passes exec.signal to per-request authorityProvider so tool cancellation can abort supply fetch', async () => {
  let captured = null;
  const dispatcher = createConstraintHostDispatcher({
    ruleSet: makeRuleSet([promptRule()]), constraints: { enabled: true, mode: 'enforce' },
    authorityProvider: async ({ signal }) => { captured = signal; return baseAuthority(); },
    projectionProvider: () => ({ turn: { receivedMemberMessages: 1 } }), portBindings: new Map(), now: () => NOW,
  });
  const controller = new AbortController();
  const result = await dispatcher.preExecute({
    sessionId: 's-tool-signal', binding: { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' },
    toolCall: { callId: 'call-signal', name: 'dmt_create', arguments: { weight: 3 } }, exec: { signal: controller.signal }, signal: controller.signal,
  });
  assert.equal(captured, controller.signal);
  assert.ok(result && typeof result.kind === 'string');
});

test('DSH host port bindings resolve Cordis services through ctx.get without direct property injection', async () => {
  const archivedSessionIds = [];
  const registry = { archivedSessionIds, async archiveSession(id) { archivedSessionIds.push(id); } };
  const sessionController = { async prompt() { return { accepted: true }; } };
  const ctx = { get(name) { if (name === 'workspaceRegistry') return registry; if (name === 'sessionController') return sessionController; throw new Error('unknown service'); } };
  for (const name of ['workspaceRegistry', 'sessionController']) Object.defineProperty(ctx, name, { get() { throw new Error(`cannot get property "${name}" without inject`); } });
  const bindings = createDshHostPortBindings({ ctx });
  assert.equal(bindings.has('moss.context.archive'), true);
  assert.equal(bindings.has('moss.prompt.inject'), true);
  const scope = { roleScope: 'developer', sessionId: 's-port', agentId: 'a-port', memberId: 'm-port' };
  const result = await bindings.get('moss.context.archive').execute({ request: { scope }, params: { target: { ...scope } }, signal: new AbortController().signal, deadlineMs: Date.now() + 1000 });
  assert.equal(result.status, 'applied');
  assert.deepEqual(archivedSessionIds, ['s-port']);
  const noop = await bindings.get('moss.context.archive').execute({ request: { scope }, params: { target: { ...scope } }, signal: new AbortController().signal, deadlineMs: Date.now() + 1000 });
  assert.equal(noop.status, 'noop');
  await assert.rejects(() => bindings.get('moss.context.archive').execute({ request: { scope }, params: { target: { ...scope } }, signal: AbortSignal.abort(), deadlineMs: Date.now() + 1000 }), error => error.code === 'EXTERNAL_ABORT');
});
