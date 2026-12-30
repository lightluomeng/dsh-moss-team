import test from 'node:test';
import assert from 'node:assert/strict';
import { compileRuleSet, sealRuleSet } from '../constraint/rule-set.js';
import { createConstraintEngine } from '../constraint/engine.js';
import { makeRequest, makeLeaderScope, ALL_CAPABILITIES } from './support/constraint-fixtures.mjs';

const NOW = 1766500000000;
const timerAction = (overrides = {}) => ({
  actionId: 'sync-timer', type: 'moss.timer.sync', version: 1,
  params: { desired: 'active', reasonCode: 'E11_TIMER', evidence: {} },
  idempotencyKey: 'e11:${request.requestId}:timer', timeoutMs: 500, ...overrides,
});
const readyAction = (overrides = {}) => ({
  actionId: 'ready-member', type: 'moss.member.readyToRest', version: 1,
  params: { target: { roleScope: '${scope.roleScope}', sessionId: '${scope.sessionId}', agentId: '${scope.agentId}', memberId: '${scope.memberId}' }, ready: true, reasonCode: 'E11_READY' },
  idempotencyKey: 'e11:${request.requestId}:ready', timeoutMs: 500, ...overrides,
});
const rule = (overrides = {}) => ({
  ruleId: 'moss.test.e11-required', ruleVersion: '1.0.0', title: 'E11 required action capability semantics', trigger: 'turn/end', scope: { roles: ['leader'] }, priority: 10,
  when: { compare: { field: 'projection.turn.receivedMemberMessages', op: 'gte', value: 1 } },
  disposition: 'warn', severity: 'medium', reasonCode: 'E11_PROBE', autoExecutable: true, params: {},
  actions: [timerAction()],
  ...overrides,
});
const build = ({ rules = [rule()], revision = 'moss.test.e11.v1', supports = undefined, now = () => NOW } = {}) => {
  const document = sealRuleSet({ schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: revision, rules });
  const compiled = compileRuleSet(document);
  const authority = { valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'policy-e11', configRevision: compiled.configRevision ?? 4 };
  const engine = createConstraintEngine({ compiledRuleSet: compiled, authoritySnapshot: authority, now });
  const request = (overrides = {}) => makeRequest(compiled, {
    requestId: 'req-e11-1', eventId: 'evt-e11-1', seq: 1, projection: { turn: { receivedMemberMessages: 1 } },
    authority,
    supports: (overrides.supports ?? supports ?? ALL_CAPABILITIES).map((item) => ({ ...item })), ...overrides,
  });
  return { compiled, engine, request };
};
const without = (...types) => ALL_CAPABILITIES.filter((item) => !types.includes(item.type));
const warning = (result, code, actionId = undefined) => result.warnings.some((item) => item.code === code && (actionId === undefined || item.actionId === actionId));
const ruleSkipped = (result, ruleId, reason = 'required_action_unavailable') => result.skipped.some((item) => item.ruleId === ruleId && item.reason === reason);

test('E11 required unknown effect action is rule-level skipped+warning with no matched/outcome/port/throttle and cache replay stays idempotent', async () => {
  const unknown = { actionId: 'future-action', type: 'moss.future.unknown', version: 1, params: {}, idempotencyKey: 'e11:${request.requestId}:unknown', required: true };
  const h = build({ rules: [rule({ actions: [unknown], cooldown: { key: '${rule.ruleId}:${scope.teamId}', ms: 60000 }, dedupe: { key: '${scope.sessionId}:${request.eventId}', windowMs: 60000 } })] });
  assert.equal(h.compiled.warnings.some((item) => item.code === 'ACTION_UNKNOWN'), true);
  const first = await h.engine.evaluate(h.request());
  assert.equal(first.outcome, 'continue', JSON.stringify(first));
  assert.deepEqual(first.matched, []);
  assert.equal(first.actions.length, 0);
  assert.equal(ruleSkipped(first, 'moss.test.e11-required'), true);
  assert.equal(warning(first, 'ACTION_UNKNOWN', 'future-action'), true);
  assert.equal(first.warnings.find((item) => item.code === 'ACTION_UNKNOWN').details.required, true);
  assert.equal(first.trace.evaluatedCount, 1);
  assert.equal(first.trace.rules.some((item) => item.ruleId === 'moss.test.e11-required' && item.status === 'skipped' && item.reason === 'required_action_unavailable'), true);
  assert.equal(h.engine.portHost.portLog.length, 0);
  assert.equal(h.engine.throttleStore.buckets.size, 0);
  assert.equal(h.engine.throttleStore.reservedKeys.size, 0);
  assert.equal(h.engine.receiptStore.records.size, 0);
  const replay = await h.engine.evaluate(h.request());
  assert.equal(replay.replayed, true);
  assert.equal(replay.source, 'cache-replay');
  assert.deepEqual(replay.matched, []);
  assert.equal(replay.actions.length, 0);
  assert.equal(ruleSkipped(replay, 'moss.test.e11-required'), true);
  assert.equal(h.engine.portHost.portLog.length, 0);
  assert.equal(h.engine.throttleStore.buckets.size, 0);
});

test('E11 required version mismatch and missing capability are rule-level skipped with distinct warning codes', async () => {
  const version = build({ revision: 'moss.test.e11.version.v1', rules: [rule({ actions: [timerAction({ version: 2 })] })] });
  assert.equal(version.compiled.warnings.some((item) => item.code === 'ACTION_VERSION_UNSUPPORTED'), true);
  const versionResult = await version.engine.evaluate(version.request());
  assert.equal(versionResult.outcome, 'continue');
  assert.deepEqual(versionResult.matched, []);
  assert.equal(versionResult.actions.length, 0);
  assert.equal(ruleSkipped(versionResult, 'moss.test.e11-required'), true);
  assert.equal(warning(versionResult, 'ACTION_VERSION_UNSUPPORTED', 'sync-timer'), true);
  assert.equal(version.engine.portHost.portLog.length, 0);

  const capability = build({ revision: 'moss.test.e11.cap.v1', rules: [rule({ actions: [readyAction()], cooldown: { key: '${rule.ruleId}', ms: 60000 } })], supports: without('moss.member.readyToRest') });
  const capResult = await capability.engine.evaluate(capability.request());
  assert.equal(capResult.outcome, 'continue');
  assert.deepEqual(capResult.matched, []);
  assert.equal(capResult.actions.length, 0);
  assert.equal(ruleSkipped(capResult, 'moss.test.e11-required'), true);
  assert.equal(warning(capResult, 'CAPABILITY_UNAVAILABLE', 'ready-member'), true);
  assert.equal(capResult.warnings.find((item) => item.code === 'CAPABILITY_UNAVAILABLE' && item.actionId === 'ready-member').details.required, true);
  assert.equal(capability.engine.portHost.portLog.length, 0);
  assert.equal(capability.engine.throttleStore.buckets.size, 0);
  assert.equal(capability.engine.throttleStore.reservedKeys.size, 0);
});

test('E11 required:false missing action degrades to action skipped+warning while rule remains matched and contributes outcome', async () => {
  const h = build({ revision: 'moss.test.e11.optional.v1', rules: [rule({ disposition: 'warn', actions: [readyAction({ required: false })] })], supports: without('moss.member.readyToRest') });
  const result = await h.engine.evaluate(h.request());
  assert.equal(result.outcome, 'warn');
  assert.deepEqual(result.matched, ['moss.test.e11-required']);
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].status, 'skipped');
  assert.equal(result.actions[0].reasonCode, 'CAPABILITY_UNAVAILABLE');
  assert.equal(ruleSkipped(result, 'moss.test.e11-required'), false);
  assert.equal(warning(result, 'CAPABILITY_UNAVAILABLE', 'ready-member'), true);
  assert.equal(result.warnings.filter((item) => item.code === 'CAPABILITY_UNAVAILABLE' && item.actionId === 'ready-member').length, 1);
  assert.equal(result.trace.rules.some((item) => item.ruleId === 'moss.test.e11-required' && item.status === 'matched'), true);
  assert.equal(h.engine.portHost.portLog.length, 0);
  assert.equal(h.engine.receiptStore.records.size, 0);
});

test('E11 deny and non-deny fail_closed keep controlled error for required unavailable actions without calling ports', async () => {
  const deny = build({ revision: 'moss.test.e11.deny.v1', rules: [rule({ trigger: 'tools/pre-execute', disposition: 'deny', fallback: { onCapabilityUnavailable: 'fail_closed' }, actions: [timerAction({ type: 'moss.future.denied', version: 1, params: {}, idempotencyKey: 'deny:${request.requestId}' })] })] });
  const denyResult = await deny.engine.evaluate(deny.request({ trigger: 'tools/pre-execute', toolCall: { callId: 'call-deny', toolName: 'dmt_create', args: {} } }));
  assert.equal(denyResult.outcome, 'error');
  assert.equal(denyResult.error.code, 'ACTION_UNKNOWN');
  assert.equal(denyResult.error.source, 'fail-closed');
  assert.equal(denyResult.actions.length, 0);
  assert.equal(denyResult.matched.length, 0);
  assert.equal(deny.engine.portHost.portLog.length, 0);

  const failClosed = build({ revision: 'moss.test.e11.failclosed.v1', rules: [rule({ disposition: 'warn', fallback: { onCapabilityUnavailable: 'fail_closed' }, actions: [readyAction()] })], supports: without('moss.member.readyToRest') });
  const failResult = await failClosed.engine.evaluate(failClosed.request());
  assert.equal(failResult.outcome, 'error');
  assert.equal(failResult.error.code, 'CAPABILITY_UNAVAILABLE');
  assert.equal(failResult.error.source, 'fail-closed');
  assert.equal(failResult.actions.length, 0);
  assert.equal(failResult.matched.length, 0);
  assert.equal(failClosed.engine.portHost.portLog.length, 0);

  const denyOptional = build({ revision: 'moss.test.e11.deny-optional.v1', rules: [rule({ trigger: 'tools/pre-execute', disposition: 'deny', fallback: { onCapabilityUnavailable: 'fail_closed' }, actions: [timerAction(), readyAction({ actionId: 'ready-optional', required: false })] })], supports: without('moss.member.readyToRest') });
  const denyOptionalResult = await denyOptional.engine.evaluate(denyOptional.request({ trigger: 'tools/pre-execute', toolCall: { callId: 'call-deny-optional', toolName: 'dmt_create', args: {} } }));
  assert.equal(denyOptionalResult.outcome, 'deny');
  assert.deepEqual(denyOptionalResult.matched, ['moss.test.e11-required']);
  assert.equal(warning(denyOptionalResult, 'CAPABILITY_UNAVAILABLE', 'ready-optional'), true);
  assert.equal(denyOptional.engine.portHost.portLog.length, 0);
});

test('E11 multi-action rule with any required unavailable is wholly skipped before any port or throttle effect', async () => {
  const rules = [
    rule({ ruleId: 'moss.test.e11-partial-required', disposition: 'warn', cooldown: { key: '${rule.ruleId}:${scope.teamId}', ms: 60000 }, actions: [timerAction({ actionId: 'optional-timer', required: false }), readyAction({ actionId: 'required-ready', required: true })] }),
    rule({ ruleId: 'moss.test.e11-other-match', disposition: 'prompt', when: { compare: { field: 'projection.turn.receivedMemberMessages', op: 'gte', value: 1 } }, actions: [readyAction({ actionId: 'ready-only' })] }),
  ];
  const h = build({ revision: 'moss.test.e11.multi.v1', rules, supports: without('moss.member.readyToRest') });
  const result = await h.engine.evaluate(h.request());
  assert.equal(result.outcome, 'continue');
  assert.deepEqual(result.matched, []);
  assert.equal(result.actions.length, 0);
  assert.equal(result.skipped.filter((item) => item.reason === 'required_action_unavailable').length, 2);
  assert.equal(warning(result, 'CAPABILITY_UNAVAILABLE', 'required-ready'), true);
  assert.equal(h.engine.portHost.portLog.length, 0);
  assert.deepEqual(h.engine.portHost.store.timers, {});
  assert.equal(h.engine.throttleStore.buckets.size, 0);
  assert.equal(h.engine.throttleStore.reservedKeys.size, 0);
});

test('E11 skipped rule does not affect outcome from other matched rules; only available rule ports execute', async () => {
  const rules = [
    rule({ ruleId: 'moss.test.e11-unavailable-warn', disposition: 'warn', actions: [readyAction()] }),
    rule({ ruleId: 'moss.test.e11-available-prompt', disposition: 'prompt', actions: [timerAction({ idempotencyKey: 'e11:${request.requestId}:available' })] }),
  ];
  const h = build({ revision: 'moss.test.e11.mixed.v1', rules, supports: without('moss.member.readyToRest') });
  const result = await h.engine.evaluate(h.request());
  assert.equal(result.outcome, 'prompt');
  assert.deepEqual(result.matched, ['moss.test.e11-available-prompt']);
  assert.equal(ruleSkipped(result, 'moss.test.e11-unavailable-warn'), true);
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].ruleId, 'moss.test.e11-available-prompt');
  assert.equal(result.actions[0].status, 'applied');
  assert.equal(h.engine.portHost.portLog.length, 1);
  assert.equal(h.engine.portHost.portLog[0].type, 'moss.timer.sync');
  assert.equal(result.trace.rules.find((item) => item.ruleId === 'moss.test.e11-unavailable-warn').status, 'skipped');
  assert.equal(result.trace.rules.find((item) => item.ruleId === 'moss.test.e11-available-prompt').status, 'matched');
});

test('E11 shadow unavailable required action is skipped+warning instead of shadow_matched; no port side effect', async () => {
  const h = build({ revision: 'moss.test.e11.shadow.v1', rules: [rule({ shadow: true, actions: [readyAction()] })], supports: without('moss.member.readyToRest') });
  const result = await h.engine.evaluate(h.request({ options: { dryRun: true, traceDetail: 'full' } }));
  assert.equal(result.outcome, 'continue');
  assert.deepEqual(result.matched, []);
  assert.equal(result.actions.length, 0);
  assert.equal(ruleSkipped(result, 'moss.test.e11-required'), true);
  assert.equal(result.trace.rules.some((item) => item.status === 'shadow_matched'), false);
  assert.equal(h.engine.portHost.portLog.length, 0);
});
