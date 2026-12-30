import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRules, makeLeaderScope, makeScope } from './support/constraint-fixtures.mjs';
import { createConstraintHostDispatcher, createHostPortBindings, resolveConstraintHostConfig } from '../constraint/host-adapter.js';
import { resolveHostConfig } from '../adapter/host-config.js';
import { attachHost } from '../adapter/host-plugin.js';
import os from 'node:os';
import path from 'node:path';

const NOW = 1766500000000;

function baseAuthority() {
  return { authoritySeq: 9, leaderEpoch: 3, leaderMode: 'normal', policyRevision: 'policy-r9' };
}

function makeBindings(calls, overrides = {}) {
  const defaultExecute = (name) => async ({ params, request, action }) => {
    calls.push({ name, params: structuredClone(params), scope: { ...request.scope }, actionId: action.actionId });
    return { status: 'applied', result: { ok: true } };
  };
  return createHostPortBindings({
    timerSync: overrides.timerSync ?? defaultExecute('timer.sync'),
    promptInject: overrides.promptInject ?? defaultExecute('prompt.inject'),
    notify: overrides.notify ?? defaultExecute('notify.send'),
    archiveContext: overrides.archiveContext ?? defaultExecute('archive'),
    pruneToolResults: overrides.pruneToolResults ?? defaultExecute('prune'),
    compactContext: overrides.compactContext ?? defaultExecute('compact'),
    memberReadyToRest: overrides.memberReadyToRest ?? defaultExecute('member.ready'),
    suggestAttachPaths: overrides.suggestAttachPaths ?? defaultExecute('attach.suggest'),
    toolRestrict: overrides.toolRestrict ?? defaultExecute('tool.restrict'),
  });
}

function makeDispatcher({ bindings, mode = 'enforce', teamIds = [], projection = () => ({}), authority = baseAuthority, constraints = {}, now = () => NOW } = {}) {
  const calls = [];
  const portBindings = bindings ?? makeBindings(calls);
  const dispatcher = createConstraintHostDispatcher({
    ruleSet: makeRules(),
    constraints: { enabled: true, mode, teamIds, ...constraints },
    authorityProvider: authority,
    projectionProvider: typeof projection === 'function' ? projection : () => projection,
    portBindings,
    now,
    sleep: async () => {},
    onWarning: () => {},
  });
  return { dispatcher, calls };
}

test('constraint host config defaults enabled/enforce, can opt out or shadow, validates fields and preserves host config shape', () => {
  const defaults = resolveHostConfig({}).config.constraints;
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.mode, 'enforce');
  assert.deepEqual([...defaults.teamIds], []);
  const layered = resolveHostConfig({ global: { constraints: { enabled: true, mode: 'enforce', teamIds: ['team-a', 'team-a'] } }, workspace: { constraints: { mode: 'shadow', teamIds: ['team-b'] } } });
  assert.equal(layered.config.constraints.enabled, true);
  assert.equal(layered.config.constraints.mode, 'shadow');
  assert.deepEqual(layered.config.constraints.teamIds, ['team-b']);
  const invalid = resolveHostConfig({ workspace: { constraints: { enabled: 'yes', mode: 'invalid', teamIds: ['ok', 1], memberRoleScope: 'admin', ruleSet: 'bad' } } });
  assert.equal(invalid.config.constraints.enabled, true);
  assert.equal(invalid.config.constraints.mode, 'enforce');
  assert.ok(invalid.warnings.length >= 5);
  const merged = resolveConstraintHostConfig(layered.config.constraints, { enabled: true, mode: 'enforce', teamIds: ['team-c'], authorityProvider: () => baseAuthority() });
  assert.equal(merged.enabled, true);
  assert.equal(merged.mode, 'enforce');
  assert.deepEqual(merged.teamIds, ['team-c']);
  assert.equal(typeof merged.authorityProvider, 'function');
});

test('host dispatcher enforce pre-execute denies runtime argument violation; shadow never blocks or calls ports', async () => {
  const enforce = makeDispatcher({ mode: 'enforce' });
  const leaderBinding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const call = { callId: 'call-1', toolName: 'dmt_create', args: { title: 'x', weight: 0 } };
  const denied = await enforce.dispatcher.preExecute({ sessionId: 's-leader-1', binding: leaderBinding, toolCall: call });
  assert.equal(denied.kind, 'deny');
  assert.equal(denied.reason, 'TOOL_ARG_WEIGHT_OUT_OF_RANGE');
  assert.equal(denied.result.trace.evaluatedCount, 1);
  assert.equal(enforce.calls.length, 0);
  assert.equal(enforce.dispatcher.stats.preExecuteDenies, 1);
  const allowed = await enforce.dispatcher.preExecute({ sessionId: 's-leader-1', binding: leaderBinding, toolCall: { ...call, callId: 'call-2', args: { title: 'x', weight: 3 } } });
  assert.equal(allowed.kind, 'continue');
  assert.equal(enforce.dispatcher.stats.preExecuteEvaluated, 2);

  const shadow = makeDispatcher({ mode: 'shadow' });
  const shadowResult = await shadow.dispatcher.preExecute({ sessionId: 's-leader-1', binding: leaderBinding, toolCall: call });
  assert.equal(shadowResult.kind, 'shadow');
  assert.equal(shadowResult.wouldDeny, true);
  assert.equal(shadowResult.result.source, 'dry-run');
  assert.equal(shadow.dispatcher.stats.preExecuteShadowDenies, 1);
  assert.equal(shadow.dispatcher.stats.preExecuteDenies, 0);
  assert.equal(shadow.calls.length, 0);
});

test('host dispatcher team allowlist, missing authority fail-closed in enforce and warning-only in shadow', async () => {
  const allow = makeDispatcher({ mode: 'enforce', teamIds: ['team-a'] });
  const call = { callId: 'c1', toolName: 'dmt_create', args: { weight: 0 } };
  const skipped = await allow.dispatcher.preExecute({ sessionId: 's-b', binding: { managed: true, teamId: 'team-b', role: 'leader' }, toolCall: call });
  assert.equal(skipped.kind, 'skipped');
  assert.equal(skipped.reason, 'disabled');
  assert.equal(allow.calls.length, 0);
  const enforceNoAuthority = makeDispatcher({ mode: 'enforce', authority: null });
  await assert.rejects(() => enforceNoAuthority.dispatcher.preExecute({ sessionId: 's-leader-1', binding: { managed: true, teamId: 'team-a', role: 'leader' }, toolCall: call }), (error) => error.code === 'AUTHORITY_INVALID');
  const shadowNoAuthority = makeDispatcher({ mode: 'shadow', authority: null });
  const shadowResult = await shadowNoAuthority.dispatcher.preExecute({ sessionId: 's-leader-1', binding: { managed: true, teamId: 'team-a', role: 'leader' }, toolCall: call });
  assert.equal(shadowResult.kind, 'shadow_error');
  assert.equal(shadowResult.error.code, 'AUTHORITY_INVALID');
});

test('representative ports: timer.sync, prompt.inject, archive+clear, prune execute through host bindings with capability negotiation', async () => {
  const projection = { current: {} };
  let currentTime = NOW;
  const make = (extra = {}) => makeDispatcher({ mode: 'enforce', projection: () => projection.current, now: () => currentTime, ...extra });
  const h = make();
  const calls = h.calls;

  projection.current = { timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 0, revision: 1 } };
  const tick1 = await h.dispatcher.timerTick({ teamId: 'team-a', payload: { tickId: 't1' } });
  assert.equal(tick1.kind, 'evaluated');
  assert.equal(tick1.result.outcome, 'continue');
  assert.deepEqual(tick1.result.matched, ['moss.state.timer.no-work-stop']);
  assert.equal(calls.at(-1).name, 'timer.sync');
  assert.equal(calls.at(-1).params.desired, 'none');
  assert.deepEqual(calls.at(-1).scope, { teamId: 'team-a', roleScope: 'system', rootSessionId: 'system', parentSessionId: null, sessionId: 'system:timer:team-a', agentId: 'system', memberId: null, turnId: 0, turnRevision: 0 });
  currentTime += 1000;
  const tick2 = await h.dispatcher.timerTick({ teamId: 'team-a', payload: { tickId: 't2' } });
  assert.equal(tick2.result.outcome, 'continue');
  assert.equal(tick2.result.skipped[0].reason, 'suppressed_cooldown');
  assert.equal(calls.filter((item) => item.name === 'timer.sync').length, 1);
  assert.equal(h.dispatcher.stats.actionsApplied, 1);

  const noCapability = make({ bindings: createHostPortBindings({}) });
  projection.current = { timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 0 } };
  const skippedTimer = await noCapability.dispatcher.timerTick({ teamId: 'team-a', payload: { tickId: 't1' } });
  assert.equal(skippedTimer.kind, 'evaluated');
  assert.deepEqual(skippedTimer.result.matched, []);
  assert.equal(skippedTimer.result.skipped[0].reason, 'capability_unavailable');
  assert.ok(skippedTimer.result.warnings.some((item) => item.code === 'CAPABILITY_UNAVAILABLE'));
  assert.equal(noCapability.calls.length, 0);
  assert.ok(noCapability.dispatcher.stats.capabilityMissing >= 1);

  const promptHarness = make();
  projection.current = { turn: { receivedMemberMessages: 1, repliedToMember: false, boardChanged: false } };
  const leaderBinding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const prompted = await promptHarness.dispatcher.observe({ trigger: 'turn/end', sessionId: 's-leader-1', binding: leaderBinding });
  assert.equal(prompted.kind, 'evaluated');
  assert.equal(prompted.result.outcome, 'warn');
  const promptCall = promptHarness.calls.at(-1);
  assert.equal(promptCall.name, 'prompt.inject');
  assert.equal(promptCall.params.target.sessionId, 's-leader-1');
  assert.equal(promptCall.params.target.agentId, 's-leader-1');
  assert.equal(promptCall.params.messageTemplateId, 'constraint.leader.member-unanswered.v1');

  let archiveAttempts = 0;
  const archiveCalls = [];
  const faultArchive = createHostPortBindings({
    archiveContext: async ({ params }) => {
      archiveAttempts += 1;
      archiveCalls.push({ name: 'archive', params: structuredClone(params) });
      if (archiveAttempts <= 2) throw Object.assign(new Error('archive timeout'), { code: 'HOST_TIMEOUT', retryable: true });
      return { status: 'applied', result: { archived: true } };
    },
    memberReadyToRest: async ({ params }) => {
      archiveCalls.push({ name: 'member.ready', params: structuredClone(params) });
      return { status: 'applied', result: { ready: params.ready } };
    },
  });
  const archiveHarness = make({ bindings: faultArchive });
  projection.current = { member: { readyToRest: true, membershipRevision: 5 } };
  const devBinding = { managed: true, teamId: 'team-a', role: 'member', roleScope: 'developer', memberId: 'm-dev', agentId: 'a-dev', rootSessionId: 's-root', parentSessionId: 's-leader-1' };
  const failedArchive = await archiveHarness.dispatcher.observe({ trigger: 'turn/start', sessionId: 's-dev', binding: devBinding, payload: { resumed: false } });
  assert.equal(failedArchive.result.actions[0].status, 'timeout');
  assert.equal(failedArchive.result.actions[0].attempts, 2);
  assert.equal(failedArchive.result.actions[1].status, 'skipped');
  assert.equal(failedArchive.result.actions[1].reasonCode, 'prior_action_failed');
  assert.equal(archiveCalls.filter((item) => item.name === 'member.ready').length, 0);
  archiveAttempts = 3;
  const successfulArchive = await archiveHarness.dispatcher.observe({ trigger: 'turn/start', sessionId: 's-dev', binding: devBinding, payload: { resumed: false } });
  const archiveAction = successfulArchive.result.actions.find((item) => item.type === 'moss.context.archive');
  assert.equal(archiveAction.status, 'applied');
  assert.equal(successfulArchive.result.actions.find((item) => item.type === 'moss.member.readyToRest').status, 'applied');
  const readyCall = archiveCalls.findLast((item) => item.name === 'member.ready');
  assert.equal(readyCall.params.ready, false);
  assert.equal(readyCall.params.target.memberId, 'm-dev');

  const pruneHarness = make();
  projection.current = { context: { toolResultCount: 3, oldestToolResultAgeTurns: 8, contextRevision: 11 } };
  const pruned = await pruneHarness.dispatcher.observe({ trigger: 'context/prepare', sessionId: 's-dev-2', binding: { ...devBinding, sessionId: 's-dev-2', agentId: 'a-dev-2' } });
  assert.equal(pruned.kind, 'evaluated');
  assert.equal(pruned.result.actions[0].type, 'moss.context.pruneToolResults');
  assert.equal(pruned.result.actions[0].status, 'applied');
  const pruneCall = pruneHarness.calls.at(-1);
  assert.equal(pruneCall.name, 'prune');
  assert.equal(pruneCall.params.roleScope, 'developer');
  assert.equal(pruneCall.params.keepTurns, 8);
  assert.equal(pruneCall.params.contextRevision, 11);
  assert.equal(pruneHarness.dispatcher.diagnostics().boundPorts.length, 9);
});

test('host port bindings reject unknown ports or invalid results; unknown effects degrade without host mutation', async () => {
  assert.throws(() => createHostPortBindings({ futurePort: async () => ({ status: 'applied' }) }), /unknown constraint port binding/);
  assert.throws(() => createHostPortBindings({ 'moss.timer.sync': { version: 2, execute: async () => ({ status: 'applied' }) } }), /unsupported constraint port binding version/);
  const calls = [];
  const bindings = makeBindings(calls, { notify: async () => ({ status: 'weird' }) });
  const h = makeDispatcher({ bindings, projection: () => ({ turn: { boardChanged: true } }) });
  const leader = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const result = await h.dispatcher.observe({ trigger: 'turn/end', sessionId: 's-leader-1', binding: leader });
  assert.equal(result.result.actions[0].status, 'failed');
  assert.equal(result.result.actions[0].reasonCode, 'PORT_FAILED');
  assert.equal(result.result.outcome, 'warn');
  assert.equal(h.dispatcher.stats.actionsFailed, 1);
});

test('host plugin integration: explicit opt-out keeps existing hook behavior; enabled enforce denies before next runs and shadow only counts', async () => {
  const makeClient = () => ({
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  });
  class FakeHarnessError extends Error {}
  const makeCtx = (handlers) => ({ on(event, listener) { handlers.set(event, listener); return () => {}; }, tools: { register() { return () => {}; } } });
  const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const baseOptions = { client: makeClient(), HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, resolveBinding: async () => binding, spoolPath: path.join(os.tmpdir(), 'moss-constraint-host-' + process.pid + '.jsonl') };
  const offHandlers = new Map();
  const off = await attachHost(makeCtx(offHandlers), { ...baseOptions, constraints: { enabled: false } });
  assert.equal(off.constraintHost, null);
  let offNext = 0;
  const offResult = await offHandlers.get('tools/pre-execute')({ callId: 'c-off', name: 'dmt_create', arguments: { weight: 0 }, agent: { session: { id: 's-leader-1' } } }, async () => { offNext += 1; return { kind: 'allow' }; });
  assert.equal(offResult.kind, 'allow');
  assert.equal(offNext, 1);
  off.dispose();

  const enforceHandlers = new Map();
  const enforce = await attachHost(makeCtx(enforceHandlers), {
    ...baseOptions,
    constraints: { enabled: true, mode: 'enforce', ruleSet: makeRules(), authorityProvider: () => baseAuthority(), projectionProvider: () => ({}), portBindings: createHostPortBindings({}) },
  });
  assert.ok(enforce.constraintHost);
  let deniedNext = 0;
  const denied = await enforceHandlers.get('tools/pre-execute')({ callId: 'c-enforce', name: 'dmt_create', arguments: { weight: 0 }, agent: { session: { id: 's-leader-1' } } }, async () => { deniedNext += 1; return { kind: 'allow' }; });
  assert.equal(denied.kind, 'deny');
  assert.equal(denied.reason, 'TOOL_ARG_WEIGHT_OUT_OF_RANGE');
  assert.equal(deniedNext, 0);
  assert.equal(enforce.stats.constraintDenies, 1);
  const allowed = await enforceHandlers.get('tools/pre-execute')({ callId: 'c-enforce-ok', name: 'dmt_create', arguments: { weight: 3 }, agent: { session: { id: 's-leader-1' } } }, async () => ({ kind: 'allow' }));
  assert.equal(allowed.kind, 'allow');
  enforce.dispose();

  const shadowHandlers = new Map();
  const shadow = await attachHost(makeCtx(shadowHandlers), {
    ...baseOptions,
    constraints: { enabled: true, mode: 'shadow', ruleSet: makeRules(), authorityProvider: () => baseAuthority(), projectionProvider: () => ({}), portBindings: createHostPortBindings({}) },
  });
  let shadowNext = 0;
  const shadowResult = await shadowHandlers.get('tools/pre-execute')({ callId: 'c-shadow', name: 'dmt_create', arguments: { weight: 0 }, agent: { session: { id: 's-leader-1' } } }, async () => { shadowNext += 1; return { kind: 'allow' }; });
  assert.equal(shadowResult.kind, 'allow');
  assert.equal(shadowNext, 1);
  assert.equal(shadow.stats.constraintShadowDenies, 1);
  assert.equal(shadow.stats.constraintDenies, 0);
  shadow.dispose();

  const builtinHandlers = new Map();
  const builtin = await attachHost(makeCtx(builtinHandlers), {
    ...baseOptions,
    constraints: { enabled: true, mode: 'enforce', authorityProvider: () => baseAuthority(), projectionProvider: () => ({}) },
  });
  assert.equal(builtin.constraintHost.diagnostics().rules, 11);
  assert.equal(builtin.constraintHost.diagnostics().ruleSetRevision, 'moss.builtin.first-batch.v14');
  const builtinDenied = await builtinHandlers.get('tools/pre-execute')({ callId: 'c-builtin', name: 'dmt_create', arguments: { weight: 0 }, agent: { session: { id: 's-leader-1' } } }, async () => ({ kind: 'allow' }));
  assert.equal(builtinDenied.kind, 'allow');
  builtin.dispose();
});
