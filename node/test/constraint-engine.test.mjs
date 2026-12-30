import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, makeRules, makeLeaderScope, makeScope, makeRequest, systemRequest } from './support/constraint-fixtures.mjs';
import { compileRuleSet, sealRuleSet, canonicalRuleSetHash } from '../constraint/rule-set.js';
import { createConstraintEngine } from '../constraint/engine.js';
import { FakePortHost } from '../constraint/ports.js';
import { InMemoryReceiptStore, InMemoryThrottleStore, InMemoryRequestCache, InMemorySequenceTracker } from '../constraint/state.js';
import { systemScope } from '../constraint/scope.js';

const NOW = 1766500000000;

function systemSender(h, prefix = 'sys') {
  let n = 0;
  return (overrides = {}) => {
    n += 1;
    return h.engine.evaluate(systemRequest(h.ruleSet, {
      seq: 100 + n,
      requestId: prefix + '-req-' + n,
      eventId: prefix + '-evt-' + n,
      ...overrides,
    }));
  };
}

test('pre-execute guard: deny out-of-range, allow boundaries, other tool not matched, missing required field fail-closed', async () => {
  const h = createHarness();
  const scope = makeLeaderScope();
  const call = (weight, toolName = 'dmt_create', extra = {}) => ({ callId: 'call-' + Math.random().toString(16).slice(2), toolName, args: weight === undefined ? { title: 'x' } : { title: 'x', weight } , ...extra });
  const denied = await h.send({ trigger: 'tools/pre-execute', scope, toolCall: call(0) });
  assert.equal(denied.outcome, 'deny');
  assert.deepEqual(denied.matched, ['moss.guard.tool.args.create-weight-range']);
  assert.deepEqual(denied.actions, []);
  assert.equal(denied.trace.evaluatedCount, 1);
  assert.deepEqual(denied.trace.selectedRuleIds, ['moss.guard.tool.args.create-weight-range']);
  assert.equal(denied.trace.rules[0].status, 'matched');
  assert.equal(denied.trace.rules[0].ruleVersion, '1.0.0');
  assert.ok(denied.trace.rules[0].evidence.some((item) => item.field === 'toolCall.args.weight' && item.actual === 0 && item.ok === true));
  assert.equal(h.engine.portHost.portLog.length, 0);

  for (const weight of [1, 5]) {
    const boundary = await h.send({ trigger: 'tools/pre-execute', scope, toolCall: call(weight) });
    assert.equal(boundary.outcome, 'continue');
    assert.deepEqual(boundary.matched, []);
    assert.equal(boundary.trace.rules[0].status, 'not_matched');
    assert.equal(boundary.actions.length, 0);
  }
  const other = await h.send({ trigger: 'tools/pre-execute', scope, toolCall: call(99, 'dmt_list') });
  assert.equal(other.outcome, 'continue');
  assert.deepEqual(other.matched, []);
  const missing = await h.send({ trigger: 'tools/pre-execute', scope, toolCall: call(undefined) });
  assert.equal(missing.outcome, 'error');
  assert.equal(missing.error.code, 'MISSING_FIELD');
  assert.equal(missing.error.source, 'fail-closed');
  assert.equal(missing.actions.length, 0);
  assert.equal(h.engine.portHost.portLog.length, 0);
});

test('state sync: timer stop/start, negative in-progress, no-work-no-timer boundary and team isolation', async () => {
  const h = createHarness();
  const sys = systemSender(h);
  h.engine.portHost.store.timers['team-a'] = { exists: true, desired: 'active', revision: 1 };
  const stopped = await sys({
    scope: systemScope('team-a'),
    projection: { timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 0, revision: 1 } },
  });
  assert.equal(stopped.outcome, 'continue');
  assert.deepEqual(stopped.matched, ['moss.state.timer.no-work-stop']);
  assert.equal(stopped.actions[0].status, 'applied');
  assert.equal(stopped.actions[0].type, 'moss.timer.sync');
  assert.equal(stopped.actions[0].params.desired, 'none');
  assert.equal(stopped.trace.rules[0].status, 'matched');
  assert.equal(stopped.trace.rules[0].throttle.decision, 'allowed');
  assert.deepEqual(h.engine.portHost.store.timers['team-a'], { exists: false, desired: 'none', revision: 2 });
  assert.equal(h.engine.portHost.portLog.length, 1);

  const start = await sys({
    scope: systemScope('team-b'),
    projection: { timer: { exists: false, desired: 'none', revision: 1 }, board: { actionableCount: 2, inProgressCount: 1, revision: 1 } },
  });
  assert.deepEqual(start.matched, ['moss.state.timer.work-needed-start']);
  assert.equal(start.actions[0].status, 'applied');
  assert.deepEqual(h.engine.portHost.store.timers['team-b'], { exists: true, desired: 'active', revision: 1 });
  assert.deepEqual(h.engine.portHost.store.timers['team-a'], { exists: false, desired: 'none', revision: 2 });

  const negative = await sys({
    scope: systemScope('team-c'),
    projection: { timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 1, revision: 1 } },
  });
  assert.equal(negative.outcome, 'continue');
  assert.deepEqual(negative.matched, []);
  assert.equal(h.engine.portHost.portLog.length, 2);

  const boundary = await sys({
    scope: systemScope('team-d'),
    projection: { timer: { exists: false, desired: 'none', revision: 1 }, board: { actionableCount: 0, inProgressCount: 0, revision: 1 } },
  });
  assert.deepEqual(boundary.matched, []);
  assert.equal(boundary.actions.length, 0);
  assert.equal(h.engine.portHost.portLog.length, 2);
});

test('attention: unanswered member reminder, negatives, boundary, cooldown boundary and multi-session/agent isolation', async () => {
  const document = structuredClone(makeRules());
  document.rules = document.rules.filter((rule) => rule.ruleId !== 'moss.test.notify-dedupe');
  document.sourceHash = canonicalRuleSetHash(document);
  const h = createHarness({ ruleSet: document });
  const leader = makeLeaderScope();
  const projection = (overrides = {}) => ({ turn: { receivedMemberMessages: 1, repliedToMember: false, boardChanged: false, ...overrides } });
  const first = await h.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW, projection: projection() });
  assert.equal(first.outcome, 'warn');
  assert.deepEqual(first.matched, ['moss.attention.leader.unanswered-member']);
  assert.equal(first.actions[0].status, 'applied');
  assert.equal(first.actions[0].type, 'moss.prompt.inject');
  assert.equal(first.actions[0].params.target.sessionId, leader.sessionId);
  assert.equal(first.actions[0].params.messageTemplateId, 'constraint.leader.member-unanswered.v1');
  assert.equal(h.engine.portHost.store.reminders.length, 1);
  assert.equal(first.trace.rules[0].throttle.decision, 'allowed');

  for (const negative of [{ repliedToMember: true }, { boardChanged: true }, { receivedMemberMessages: 0 }]) {
    const result = await h.send({ trigger: 'turn/end', scope: makeLeaderScope({ sessionId: 's-neg-' + Object.keys(negative).join(''), agentId: 'a-neg' + Object.keys(negative).join('') }), occurredAtMs: NOW, projection: projection(negative) });
    assert.equal(result.outcome, 'continue');
    assert.equal(result.actions.length, 0);
  }
  const suppressed = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 2 }, occurredAtMs: NOW + 30000, projection: projection() });
  assert.equal(suppressed.outcome, 'continue');
  assert.deepEqual(suppressed.matched, []);
  assert.equal(suppressed.skipped[0].reason, 'suppressed_cooldown');
  assert.equal(suppressed.skipped[0].remainingMs, 90000);
  assert.equal(suppressed.trace.rules[0].throttle.decision, 'suppressed_cooldown');
  assert.equal(h.engine.portHost.store.reminders.length, 1);
  const boundary = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 3 }, occurredAtMs: NOW + 120000, projection: projection() });
  assert.equal(boundary.outcome, 'warn');
  assert.equal(boundary.actions[0].status, 'applied');
  assert.equal(h.engine.portHost.store.reminders.length, 2);

  const otherSession = { ...leader, sessionId: 's-leader-2' };
  const isolatedSession = await h.send({ trigger: 'turn/end', scope: otherSession, occurredAtMs: NOW + 1000, projection: projection() });
  assert.equal(isolatedSession.outcome, 'warn');
  const otherAgent = { ...leader, agentId: 'agent-leader-2' };
  const isolatedAgent = await h.send({ trigger: 'turn/end', scope: otherAgent, occurredAtMs: NOW + 1000, projection: projection() });
  assert.equal(isolatedAgent.outcome, 'warn');
  assert.equal(h.engine.portHost.store.reminders.length, 4);
});

test('context lifecycle: ready-to-rest archive then clear flag; timeout retry retains flag; session isolation', async () => {
  const h = createHarness();
  h.engine.portHost.injectFaults('moss.context.archive', ['timeout', 'timeout']);
  const scope = makeScope({ roleScope: 'developer', sessionId: 's-dev-1', agentId: 'a-dev-1', memberId: 'm-dev-1' });
  const first = await h.send({ trigger: 'turn/start', scope, projection: { member: { readyToRest: true, membershipRevision: 5 } } });
  assert.equal(first.outcome, 'continue');
  assert.deepEqual(first.matched, ['moss.context.member.ready-to-rest-archive']);
  assert.equal(first.actions[0].status, 'timeout');
  assert.equal(first.actions[0].reasonCode, 'HOST_TIMEOUT');
  assert.equal(first.actions[0].attempts, 2);
  assert.equal(first.actions[1].status, 'skipped');
  assert.equal(first.actions[1].reasonCode, 'prior_action_failed');
  assert.deepEqual(h.engine.portHost.store.memberFlags, {});
  assert.deepEqual(h.engine.portHost.store.archiveCounts, {});
  assert.ok(first.warnings.some((item) => item.code === 'HOST_TIMEOUT'));
  assert.equal(h.engine.portHost.portLog.length, 0);

  const second = await h.send({ trigger: 'turn/start', scope: { ...scope, turnId: 2 }, projection: { member: { readyToRest: true, membershipRevision: 5 } } });
  assert.equal(second.actions[0].status, 'applied');
  assert.equal(second.actions[0].attempts, 1);
  assert.equal(second.actions[1].status, 'applied');
  assert.deepEqual(h.engine.portHost.store.memberFlags, { 'team-a|m-dev-1|s-dev-1|a-dev-1': false });
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-dev-1|a-dev-1|m-dev-1'], 1);
  assert.equal(h.engine.portHost.portLog.length, 2);
  assert.deepEqual(h.engine.portHost.portLog.map((item) => item.type), ['moss.context.archive', 'moss.member.readyToRest']);

  const negative = await h.send({ trigger: 'turn/start', scope: makeScope({ sessionId: 's-neg', agentId: 'a-neg', memberId: 'm-neg' }), projection: { member: { readyToRest: false, membershipRevision: 1 } } });
  assert.deepEqual(negative.matched, []);
  assert.equal(negative.actions.length, 0);

  const other = makeScope({ roleScope: 'developer', sessionId: 's-dev-2', agentId: 'a-dev-2', memberId: 'm-dev-2' });
  const isolated = await h.send({ trigger: 'turn/start', scope: other, projection: { member: { readyToRest: true, membershipRevision: 8 } } });
  assert.equal(isolated.actions[0].status, 'applied');
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-dev-2|a-dev-2|m-dev-2'], 1);
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-dev-1|a-dev-1|m-dev-1'], 1);
});

test('retry succeeds on same idempotency key after a retryable failure', async () => {
  const h = createHarness();
  h.engine.portHost.injectFaults('moss.context.archive', ['timeout']);
  const scope = makeScope({ sessionId: 's-retry', agentId: 'a-retry', memberId: 'm-retry' });
  const result = await h.send({ trigger: 'turn/start', scope, projection: { member: { readyToRest: true, membershipRevision: 3 } } });
  assert.equal(result.actions[0].status, 'applied');
  assert.equal(result.actions[0].attempts, 2);
  assert.equal(result.actions[1].status, 'applied');
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-retry|a-retry|m-retry'], 1);
  assert.equal(h.engine.portHost.portLog.length, 2);
});

test('context prepare: role prune threshold, boundary, override, disabled and missing capability degrade', async () => {
  const run = async (h, overrides = {}) => {
    const scope = makeScope({ roleScope: 'developer', sessionId: overrides.sessionId ?? 's-prune', agentId: overrides.agentId ?? 'a-prune', memberId: 'm-prune' });
    return h.send({
      trigger: 'context/prepare',
      scope,
      projection: { context: { toolResultCount: 2, oldestToolResultAgeTurns: 8, contextRevision: 1, ...(overrides.context ?? {}) } },
      ...(overrides.request ?? {}),
    });
  };
  const positiveHarness = createHarness();
  const positive = await run(positiveHarness);
  assert.equal(positive.actions[0].status, 'applied');
  assert.equal(positive.actions[0].params.keepTurns, 8);
  assert.equal(positive.actions[0].params.roleScope, 'developer');
  assert.equal(positiveHarness.engine.portHost.store.prunes.length, 1);
  assert.equal(positiveHarness.engine.portHost.portLog.length, 1);

  const boundary = await run(createHarness(), { context: { oldestToolResultAgeTurns: 7 } });
  assert.deepEqual(boundary.matched, []);
  assert.equal(boundary.actions.length, 0);

  const config = { protocolVersion: '1.0', teamId: 'team-a', configRevision: 7, ruleSetRevision: 'moss.test.v1', overrides: [{ ruleId: 'moss.context.prune.by-role', params: { keepTurnsByRole: { leader: 25, developer: 2, analyst: 8, reviewer: 8 }, minToolResultCount: 1 } }] };
  const overrideHarness = createHarness({ config });
  const override = await run(overrideHarness, { context: { oldestToolResultAgeTurns: 2, toolResultCount: 1, contextRevision: 2 } });
  assert.equal(override.actions[0].status, 'applied');
  assert.equal(override.actions[0].params.keepTurns, 2);
  assert.equal(override.trace.configRevision, 7);

  const disabledConfig = { ...config, configRevision: 8, overrides: [{ ruleId: 'moss.context.prune.by-role', enabled: false }] };
  const disabledHarness = createHarness({ config: disabledConfig });
  const disabled = await run(disabledHarness);
  assert.equal(disabled.outcome, 'continue');
  assert.deepEqual(disabled.matched, []);
  assert.equal(disabled.skipped[0].reason, 'disabled');
  assert.equal(disabled.trace.evaluatedCount, 0);
  assert.equal(disabledHarness.engine.portHost.portLog.length, 0);

  const missingHarness = createHarness();
  const missing = await run(missingHarness, { request: { supports: [{ type: 'moss.timer.sync', version: 1 }] } });
  assert.equal(missing.outcome, 'continue');
  assert.deepEqual(missing.matched, []);
  assert.equal(missing.skipped[0].reason, 'capability_unavailable');
  assert.ok(missing.warnings.some((item) => item.code === 'CAPABILITY_UNAVAILABLE'));
  assert.equal(missing.trace.evaluatedCount, 0);
  assert.equal(missingHarness.engine.portHost.portLog.length, 0);
});

test('dry-run and shadow have zero side effects; autoExecutable=false only plans actions', async () => {
  const h = createHarness();
  const scope = makeScope({ sessionId: 's-dry', agentId: 'a-dry', memberId: 'm-dry' });
  const dry = await h.send({ trigger: 'turn/start', scope, projection: { member: { readyToRest: true, membershipRevision: 5 } }, options: { dryRun: true } });
  assert.equal(dry.source, 'dry-run');
  assert.equal(dry.trace.decision, 'dry-run');
  assert.deepEqual(dry.matched, ['moss.context.member.ready-to-rest-archive']);
  assert.deepEqual(dry.actions.map((item) => item.status), ['planned', 'planned']);
  assert.equal(h.engine.portHost.portLog.length, 0);
  assert.deepEqual(h.engine.portHost.store.archiveCounts, {});
  assert.deepEqual(h.engine.portHost.store.memberFlags, {});
  assert.equal(h.engine.receiptStore.records.size, 0);
  assert.equal(h.engine.throttleStore.buckets.size, 0);
  const actual = await h.send({ trigger: 'turn/start', scope: { ...scope, turnId: 2 }, projection: { member: { readyToRest: true, membershipRevision: 5 } } });
  assert.deepEqual(actual.actions.map((item) => item.status), ['applied', 'applied']);
  assert.equal(h.engine.portHost.portLog.length, 2);

  const shadowConfig = { protocolVersion: '1.0', teamId: 'team-a', configRevision: 11, ruleSetRevision: 'moss.test.v1', overrides: [{ ruleId: 'moss.attention.leader.unanswered-member', shadow: true }] };
  const shadowHarness = createHarness({ config: shadowConfig });
  const shadow = await shadowHarness.send({ trigger: 'turn/end', scope: makeLeaderScope(), projection: { turn: { receivedMemberMessages: 1, repliedToMember: false, boardChanged: false } } });
  assert.equal(shadow.outcome, 'continue');
  assert.deepEqual(shadow.matched, []);
  assert.equal(shadow.actions.length, 0);
  assert.equal(shadow.trace.rules[0].status, 'shadow_matched');
  assert.equal(shadowHarness.engine.portHost.store.reminders.length, 0);
  assert.equal(shadowHarness.engine.throttleStore.buckets.size, 0);

  const document = structuredClone(makeRules());
  const timerRule = document.rules.find((rule) => rule.ruleId === 'moss.state.timer.no-work-stop');
  timerRule.autoExecutable = false;
  document.sourceHash = canonicalRuleSetHash(document);
  const plannedHarness = createHarness({ ruleSet: document });
  plannedHarness.engine.portHost.store.timers['team-a'] = { exists: true, desired: 'active', revision: 1 };
  const planned = await systemSender(plannedHarness)({ scope: systemScope('team-a'), projection: { timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 0 } } });
  assert.deepEqual(planned.matched, ['moss.state.timer.no-work-stop']);
  assert.equal(planned.actions[0].status, 'planned');
  assert.equal(plannedHarness.engine.portHost.portLog.length, 0);
  assert.deepEqual(plannedHarness.engine.portHost.store.timers['team-a'], { exists: true, desired: 'active', revision: 1 });
  assert.equal(plannedHarness.engine.throttleStore.buckets.size, 0);
});

test('dedupe suppresses repeated notify in window and allows after window', async () => {
  const h = createHarness();
  const scope = makeLeaderScope();
  const projection = { turn: { boardChanged: true } };
  const first = await h.send({ trigger: 'turn/end', scope, occurredAtMs: NOW, projection });
  assert.equal(first.outcome, 'warn');
  assert.deepEqual(first.matched, ['moss.test.notify-dedupe']);
  assert.equal(first.actions[0].status, 'applied');
  assert.equal(h.engine.portHost.store.notifications.length, 1);
  const second = await h.send({ trigger: 'turn/end', scope: { ...scope, turnId: 2 }, occurredAtMs: NOW + 1000, projection });
  assert.equal(second.outcome, 'continue');
  assert.equal(second.skipped[0].reason, 'suppressed_dedupe');
  assert.equal(second.skipped[0].remainingMs, 59000);
  assert.equal(h.engine.portHost.store.notifications.length, 1);
  const third = await h.send({ trigger: 'turn/end', scope: { ...scope, turnId: 3 }, occurredAtMs: NOW + 60000, projection });
  assert.equal(third.outcome, 'warn');
  assert.equal(third.actions[0].status, 'applied');
  assert.equal(h.engine.portHost.store.notifications.length, 2);
});

test('failed port does not commit cooldown; next event retries and succeeds', async () => {
  const h = createHarness();
  const sys = systemSender(h);
  h.engine.portHost.store.timers['team-a'] = { exists: true, desired: 'active', revision: 1 };
  h.engine.portHost.injectFaults('moss.timer.sync', ['fail']);
  const projection = { timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 0 } };
  const failed = await sys({ scope: systemScope('team-a'), projection, occurredAtMs: NOW });
  assert.equal(failed.actions[0].status, 'failed');
  assert.equal(failed.actions[0].reasonCode, 'HOST_UNAVAILABLE');
  assert.deepEqual(h.engine.portHost.store.timers['team-a'], { exists: true, desired: 'active', revision: 1 });
  assert.equal(h.engine.throttleStore.buckets.size, 0);
  const retried = await sys({ scope: systemScope('team-a'), projection, occurredAtMs: NOW + 1000 });
  assert.equal(retried.actions[0].status, 'applied');
  assert.deepEqual(h.engine.portHost.store.timers['team-a'], { exists: false, desired: 'none', revision: 2 });
  assert.equal(h.engine.portHost.portLog.length, 1);
});

test('replay: same requestId returns cached result without duplicate rule execution or ports; conflicting content rejected', async () => {
  const h = createHarness();
  const scope = makeScope({ sessionId: 's-replay', agentId: 'a-replay', memberId: 'm-replay' });
  const request = h.nextRequest({ trigger: 'turn/start', scope, projection: { member: { readyToRest: true, membershipRevision: 5 } } });
  const first = await h.engine.evaluate(request);
  const second = await h.engine.evaluate(request);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(second.source, 'cache-replay');
  assert.equal(second.trace.decision, 'replayed');
  assert.deepEqual(second.matched, first.matched);
  assert.equal(second.actions[0].receiptId, first.actions[0].receiptId);
  assert.equal(h.engine.portHost.portLog.length, 2);
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-replay|a-replay|m-replay'], 1);
  const conflict = await h.engine.evaluate({ ...request, projection: { member: { readyToRest: true, membershipRevision: 6 } } });
  assert.equal(conflict.outcome, 'error');
  assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
  assert.equal(h.engine.portHost.portLog.length, 2);
});

test('receipt idempotency across restart: replayed action has no new port call; same key different params rejected', async () => {
  const h = createHarness();
  const scope = makeScope({ roleScope: 'developer', sessionId: 's-receipt', agentId: 'a-receipt', memberId: 'm-receipt' });
  const projection = { context: { toolResultCount: 2, oldestToolResultAgeTurns: 8, contextRevision: 4 } };
  const first = await h.send({ trigger: 'context/prepare', scope, projection });
  assert.equal(first.actions[0].status, 'applied');
  assert.equal(h.engine.portHost.portLog.length, 1);
  const receiptSnapshot = h.engine.receiptStore.snapshot();
  const throttleSnapshot = h.engine.throttleStore.snapshot();
  const receiptStore = new InMemoryReceiptStore();
  receiptStore.restore(receiptSnapshot);
  const restarted = createConstraintEngine({
    compiledRuleSet: h.ruleSet,
    authoritySnapshot: { valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: h.ruleSet.ruleSetRevision, ruleSetSourceHash: h.ruleSet.sourceHash, policyRevision: 'policy-r7', configRevision: h.ruleSet.configRevision ?? 4 },
    receiptStore,
    throttleStore: (() => { const store = new InMemoryThrottleStore(); store.restore(throttleSnapshot); return store; })(),
    portHost: new FakePortHost({ store: structuredClone(h.engine.portHost.store) }),
    sleep: async () => {},
  });
  const replayRequest = makeRequest(h.ruleSet, { trigger: 'context/prepare', scope: { ...scope, turnId: 2 }, seq: 2, requestId: 'req-after-restart', eventId: 'evt-after-restart', projection });
  const replayed = await restarted.evaluate(replayRequest);
  assert.equal(replayed.actions[0].status, 'replayed');
  assert.equal(replayed.actions[0].originalReceiptId, first.actions[0].receiptId);
  assert.equal(restarted.portHost.portLog.length, 0);
  assert.equal(restarted.portHost.store.prunes.length, 1);
  const conflicting = makeRequest(h.ruleSet, { trigger: 'context/prepare', scope: { ...scope, turnId: 3 }, seq: 3, requestId: 'req-conflict-key', eventId: 'evt-conflict-key', projection: { context: { toolResultCount: 9, oldestToolResultAgeTurns: 8, contextRevision: 4 } } });
  const reused = await restarted.evaluate(conflicting);
  assert.equal(reused.actions[0].status, 'failed');
  assert.equal(reused.actions[0].reasonCode, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(restarted.portHost.portLog.length, 0);
  assert.equal(restarted.portHost.store.prunes.length, 1);
});

test('recovery after restart retains cooldown state and receipt state', async () => {
  const h = createHarness();
  const leader = makeLeaderScope({ sessionId: 's-recover', agentId: 'a-recover', memberId: 'm-recover' });
  const projection = { turn: { receivedMemberMessages: 1, repliedToMember: false, boardChanged: false } };
  const first = await h.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW, projection });
  assert.equal(first.actions[0].status, 'applied');
  assert.equal(h.engine.portHost.store.reminders.length, 1);
  const receiptStore = new InMemoryReceiptStore();
  receiptStore.restore(h.engine.receiptStore.snapshot());
  const throttleStore = new InMemoryThrottleStore();
  throttleStore.restore(h.engine.throttleStore.snapshot());
  const sequenceTracker = new InMemorySequenceTracker();
  sequenceTracker.restore(h.engine.sequenceTracker.snapshot());
  const restarted = createConstraintEngine({
    compiledRuleSet: h.ruleSet,
    authoritySnapshot: { valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: h.ruleSet.ruleSetRevision, ruleSetSourceHash: h.ruleSet.sourceHash, policyRevision: 'policy-r7', configRevision: h.ruleSet.configRevision ?? 4 },
    receiptStore,
    throttleStore,
    sequenceTracker,
    portHost: new FakePortHost({ store: structuredClone(h.engine.portHost.store) }),
    sleep: async () => {},
  });
  const suppressed = await restarted.evaluate(makeRequest(h.ruleSet, { trigger: 'turn/end', scope: { ...leader, turnId: 2 }, seq: 2, requestId: 'rec-2', eventId: 'rec-e2', occurredAtMs: NOW + 30000, projection }));
  assert.equal(suppressed.outcome, 'continue');
  assert.equal(suppressed.skipped[0].reason, 'suppressed_cooldown');
  assert.equal(restarted.portHost.store.reminders.length, 1);
  const allowed = await restarted.evaluate(makeRequest(h.ruleSet, { trigger: 'turn/end', scope: { ...leader, turnId: 3 }, seq: 3, requestId: 'rec-3', eventId: 'rec-e3', occurredAtMs: NOW + 120000, projection }));
  assert.equal(allowed.outcome, 'warn');
  assert.equal(allowed.actions[0].status, 'applied');
  assert.equal(restarted.portHost.store.reminders.length, 2);
});

test('concurrent same-scope requests serialize and do not duplicate side effects', async () => {
  const h = createHarness();
  const scope = makeScope({ sessionId: 's-concurrent', agentId: 'a-concurrent', memberId: 'm-concurrent' });
  const projection = { member: { readyToRest: true, membershipRevision: 9 } };
  const r1 = h.nextRequest({ trigger: 'turn/start', scope, projection });
  const r2 = h.nextRequest({ trigger: 'turn/start', scope: { ...scope, turnId: 2 }, projection });
  const [a, b] = await Promise.all([h.engine.evaluate(r1), h.engine.evaluate(r2)]);
  assert.equal(a.actions[0].status, 'applied');
  assert.equal(b.actions[0].status, 'replayed');
  assert.equal(b.actions[1].status, 'replayed');
  assert.equal(h.engine.portHost.portLog.length, 2);
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-concurrent|a-concurrent|m-concurrent'], 1);
  assert.equal(h.engine.portHost.store.memberFlags['team-a|m-concurrent|s-concurrent|a-concurrent'], false);
});

test('protocol fail-closed paths: unsupported version/trigger, invalid scope, authority mismatch, stale/out-of-order events', async () => {
  const h = createHarness();
  const scope = makeLeaderScope();
  const generic = { trigger: 'turn/end', scope, projection: { turn: { boardChanged: false } } };
  const bad = (name, overrides) => h.engine.evaluate(makeRequest(h.ruleSet, { ...generic, requestId: 'req-' + name, eventId: 'evt-' + name, ...overrides }));
  const badVersion = await bad('version', { protocolVersion: '2.0' });
  assert.equal(badVersion.error.code, 'UNSUPPORTED_PROTOCOL_VERSION');
  const badCap = await bad('cap', { capabilities: { engineProtocolVersion: '9.0', supports: [] } });
  assert.equal(badCap.error.code, 'UNSUPPORTED_PROTOCOL_VERSION');
  const badTrigger = await bad('trigger', { trigger: 'unknown/trigger' });
  assert.equal(badTrigger.error.code, 'UNSUPPORTED_TRIGGER');
  const badIdentity = await bad('identity', { identity: { ...makeRequest(h.ruleSet, generic).identity, sessionId: 'other-session' } });
  assert.equal(badIdentity.error.code, 'INVALID_SCOPE_IDENTITY');
  const badSystem = await bad('system', { trigger: 'turn/end', scope: systemScope('team-a'), identity: { kind: 'timer', roleScope: 'system', sessionId: 'system:timer:team-a', agentId: 'system', memberId: null, leaderEpoch: 3 }, projection: {} });
  assert.equal(badSystem.error.code, 'INVALID_SCOPE_IDENTITY');
  const badTurn = await bad('turn', { trigger: 'turn/end', scope: { ...scope, turnId: 0 } });
  assert.equal(badTurn.error.code, 'INVALID_SCOPE_IDENTITY');
  const authority = makeRequest(h.ruleSet, generic).authority;
  const invalidAuthority = await bad('authority-invalid', { authority: { ...authority, valid: false } });
  assert.equal(invalidAuthority.error.code, 'AUTHORITY_INVALID');
  const staleAuthority = await bad('authority-stale', { authority: { ...authority, ruleSetRevision: 'old-revision' } });
  assert.equal(staleAuthority.error.code, 'AUTHORITY_STALE');
  const badHash = await bad('authority-hash', { authority: { ...authority, ruleSetSourceHash: 'sha256:' + 'f'.repeat(64) } });
  assert.equal(badHash.error.code, 'RULE_SET_HASH_MISMATCH');
  assert.equal(h.engine.portHost.portLog.length, 0);

  const seqHarness = createHarness();
  await seqHarness.engine.evaluate(makeRequest(seqHarness.ruleSet, { trigger: 'turn/end', scope, seq: 5, requestId: 'seq-5', eventId: 'seq-e5', projection: { turn: { boardChanged: false } } }));
  const stale = await seqHarness.engine.evaluate(makeRequest(seqHarness.ruleSet, { trigger: 'turn/end', scope, seq: 3, requestId: 'seq-3', eventId: 'seq-e3', projection: { turn: { boardChanged: false } } }));
  assert.equal(stale.error.code, 'STALE_EVENT');
  const duplicateSeq = await seqHarness.engine.evaluate(makeRequest(seqHarness.ruleSet, { trigger: 'turn/end', scope, seq: 5, requestId: 'seq-5b', eventId: 'seq-e5b', projection: { turn: { boardChanged: false } } }));
  assert.equal(duplicateSeq.error.code, 'OUT_OF_ORDER_EVENT');

  const trusted = createHarness({ authoritySnapshot: { valid: true, authoritySeq: 1, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: 'moss.test.v1', ruleSetSourceHash: h.ruleSet.sourceHash, policyRevision: 'policy-r7', configRevision: 4 } });
  const mismatch = await trusted.send({ trigger: 'turn/end', scope, projection: { turn: { boardChanged: false } } });
  assert.equal(mismatch.error.code, 'AUTHORITY_STALE');
});

test('trace detail, evidence redaction and result schema stay valid across engine outputs', async () => {
  const h = createHarness();
  const secret = 'SECRET-SENTINEL-value';
  const denied = await h.send({ trigger: 'tools/pre-execute', scope: makeLeaderScope(), toolCall: { callId: 'c-secret', toolName: 'dmt_create', args: { title: secret, weight: 0 } }, options: { traceDetail: 'full' } });
  assert.equal(denied.outcome, 'deny');
  assert.equal(JSON.stringify(denied).includes(secret), false);
  const summary = await h.send({ trigger: 'turn/end', scope: makeLeaderScope({ sessionId: 's-summary', agentId: 'a-summary' }), projection: { turn: { receivedMemberMessages: 1, repliedToMember: true, boardChanged: false } }, options: { traceDetail: 'summary' } });
  assert.equal(summary.trace.rules.length, 0);
  const none = await h.send({ trigger: 'turn/end', scope: makeLeaderScope({ sessionId: 's-none', agentId: 'a-none' }), projection: { turn: { receivedMemberMessages: 1, repliedToMember: false, boardChanged: false } }, options: { traceDetail: 'none' } });
  assert.equal(none.outcome, 'warn');
  assert.equal(none.trace.rules.length, 0);
  assert.equal(none.matched.length, 1);
  assert.equal(none.actions.length, 1);
});
