import test from 'node:test';
import assert from 'node:assert/strict';
import { createBuiltinRuleSet, getBuiltinRuleSet, BUILTIN_RULE_SET_REVISION, BUILTIN_LEGACY_MIGRATION } from '../constraint/builtins/first-batch.js';
import { compileRuleSet, selectRules, canonicalRuleSetHash } from '../constraint/rule-set.js';
import { systemScope } from '../constraint/scope.js';
import { makeScope, makeLeaderScope, createHarness } from './support/constraint-fixtures.mjs';

const NOW = 1766500000000;
const EXPECTED_RULE_IDS = [
  'moss.attention.leader.timer-sync',
  'moss.state.member.idle-running',
  'moss.state.board.missing-runner',
  'moss.attention.leader.board-unread',
  'moss.attention.leader.discussion-unread',
  'moss.attention.leader.unanswered-member',
  'moss.attention.coop.nonuser-decision',
  'moss.context.member.ready-to-rest-archive',
  'moss.context.prune.by-role',
  'moss.context.compact.by-role',
  'moss.experiment.attach.suggest-local-paths',
];

function timerProjection({ timer = { exists: false, desired: 'none', revision: 1 }, board = { actionableCount: 0, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1 }, roster = { members: [] } } = {}) {
  return { timer, board, roster };
}

function systemTick(h, teamId, projection, extra = {}) {
  const scope = makeLeaderScope({ teamId, sessionId: 's-tick-' + teamId, agentId: 'a-tick-' + teamId, rootSessionId: 's-tick-' + teamId });
  const { supports, ...rest } = extra;
  return h.send({
    trigger: 'turn/end',
    scope,
    payload: {},
    projection,
    ...(supports ? { supports } : {}),
    ...rest,
  });
}

function configFor(overrides, configRevision = 7) {
  return { protocolVersion: '1.0', teamId: 'team-a', configRevision, ruleSetRevision: BUILTIN_RULE_SET_REVISION, overrides };
}

test('builtin catalog: frozen declarative v1 rule set, canonical hash, 11 rules and scoped indexes', () => {
  const builtin = getBuiltinRuleSet();
  assert.equal(getBuiltinRuleSet(), builtin);
  assert.equal(builtin.ruleSetRevision, BUILTIN_RULE_SET_REVISION);
  assert.equal(builtin.protocolVersion, '1.0');
  assert.equal(builtin.sourceHash, canonicalRuleSetHash(builtin));
  assert.ok(builtin.sourceHash.startsWith('sha256:'));
  assert.equal(Object.isFrozen(builtin), true);
  assert.equal(Object.isFrozen(builtin.rules[0]), true);
  assert.deepEqual(builtin.rules.map((rule) => rule.ruleId).sort(), [...EXPECTED_RULE_IDS].sort());
  const compiled = compileRuleSet(builtin);
  assert.equal(compiled.rules.length, 11);
  assert.deepEqual(compiled.warnings, []);
  assert.deepEqual(compiled.rules.map((rule) => rule.ruleId).sort(), [...EXPECTED_RULE_IDS].sort());
  assert.equal(selectRules(compiled, 'timer/tick', 'leader').length, 0);
  assert.equal(selectRules(compiled, 'timer/tick', 'system').length, 0);
  assert.equal(selectRules(compiled, 'tools/pre-execute', 'leader').length, 0);
  assert.equal(selectRules(compiled, 'tools/pre-execute', 'reviewer').length, 0);
  assert.equal(compiled.rules.filter((rule) => rule.trigger === 'timer/tick').every((rule) => rule.scope.roles.length === 1 && rule.scope.roles[0] === 'system'), true);
  for (const ruleId of ['moss.state.member.idle-running', 'moss.state.board.missing-runner']) {
    const rule = compiled.rules.find((item) => item.ruleId === ruleId);
    assert.equal(rule.trigger, 'turn/end');
    assert.deepEqual(rule.scope.roles, ['leader']);
  }
  assert.equal(compiled.rules.some((rule) => /blacklist|whitelist|tool-blacklist|tool-whitelist/i.test(rule.ruleId)), false);
  const fresh = createBuiltinRuleSet();
  assert.notEqual(fresh, builtin);
  assert.equal(fresh.sourceHash, builtin.sourceHash);
  const subset = createBuiltinRuleSet({ ruleIds: ['moss.attention.leader.timer-sync'] });
  assert.equal(subset.rules.length, 1);
  assert.equal(subset.sourceHash, canonicalRuleSetHash(subset));
  const noTimer = createBuiltinRuleSet({ excludeRuleIds: ['moss.attention.leader.timer-sync'] });
  assert.equal(noTimer.rules.length, 10);
});

test('builtin legacy migration metadata maps old ids to concrete v1 rules and keeps unmapped/static guards explicit', () => {
  const compiled = compileRuleSet(getBuiltinRuleSet());
  const byId = new Map(compiled.rules.map((rule) => [rule.ruleId, rule]));
  assert.equal(Object.isFrozen(BUILTIN_LEGACY_MIGRATION), true);
  const ids = new Set(BUILTIN_LEGACY_MIGRATION.map((entry) => entry.legacyId));
  for (const legacyId of [
    'maintain.timer.reconcile', 'audit-board-not-empty', 'audit-board-members-mismatch', 'audit-patrol-mismatch',
    'audit-without-write-or-reply-to-member', 'audit-discussion-awaiting-leader', 'guard-leader-ask-non-coop',
    'readyToRest.archive-and-clear', 'auto-compact.by-role', 'experiment.attach-local-path-suggestion',
  ]) assert.equal(ids.has(legacyId), true, legacyId);
  for (const entry of BUILTIN_LEGACY_MIGRATION) {
    for (const ruleId of entry.ruleIds) {
      const rule = byId.get(ruleId);
      assert.ok(rule, entry.legacyId + ' -> ' + ruleId);
      assert.equal(rule.ruleVersion, entry.ruleVersion);
      if (entry.trigger) assert.equal(rule.trigger, entry.trigger);
      for (const action of entry.actions) {
        const [type, version] = action.split('@');
        assert.equal(rule.actions.some((item) => item.type === type && item.version === Number(version)), true, ruleId + ' ' + action);
      }
    }
    for (const templateId of entry.templates) {
      const mappedRules = entry.ruleIds.map((ruleId) => byId.get(ruleId)).filter(Boolean);
      assert.equal(mappedRules.some((rule) => rule.templateId === templateId || rule.actions.some((item) => item.params.messageTemplateId === templateId || item.params.templateId === templateId)), true, entry.legacyId + ' ' + templateId);
    }
  }
  const localGuard = BUILTIN_LEGACY_MIGRATION.find((entry) => entry.legacyId === 'guard-leader-ask-non-coop');
  assert.equal(localGuard.status, 'unmapped-retain-local');
  assert.deepEqual(localGuard.ruleIds, []);
  const staticSurface = BUILTIN_LEGACY_MIGRATION.find((entry) => entry.legacyId === 'static-tool-blacklist-role-preset');
  assert.equal(staticSurface.status, 'out-of-scope');
  assert.equal(byId.has('moss.guard.tool.runtime-state'), false);
});

test('builtin state rules #3/#4 notify the bound team leader and no builtin rule targets a panel outbox', () => {
  const builtin = getBuiltinRuleSet();
  const byId = new Map(builtin.rules.map((rule) => [rule.ruleId, rule]));
  const expectations = [
    ['moss.state.member.idle-running', 'constraint.member.idle-running.v1', 'MEMBER_IDLE_RUNNING'],
    ['moss.state.board.missing-runner', 'constraint.board.maintain.v1', 'INPROGRESS_WITHOUT_RUNNING_MEMBER'],
  ];
  for (const [ruleId, templateId, reasonCode] of expectations) {
    const rule = byId.get(ruleId);
    assert.ok(rule, ruleId);
    assert.doesNotMatch(rule.description, /提醒|通知/);
    const action = rule.actions[0];
    assert.equal(action.actionId, 'notify-leader');
    assert.equal(action.type, 'moss.notify.send');
    assert.deepEqual(action.params.target, { kind: 'leader', id: '${scope.teamId}' });
    assert.equal(action.params.templateId, templateId);
    assert.equal(action.params.reasonCode, reasonCode);
    assert.equal(action.params.templateRevision, '1');
    assert.match(action.idempotencyKey, /^\$\{rule\.ruleId\}:\$\{rule\.ruleVersion\}:\$\{scope\.teamId\}:\$\{action\.actionId\}:\$\{request\.eventId\}$/);
    assert.ok(rule.dedupe || rule.cooldown, ruleId + ' keeps its dedupe/cooldown');
  }
  assert.deepEqual(byId.get('moss.state.member.idle-running').dedupe, { key: '${rule.ruleId}:${scope.teamId}', windowMs: 300000, max: 1 });
  assert.deepEqual(byId.get('moss.state.board.missing-runner').cooldown, { key: '${rule.ruleId}:${scope.teamId}', ms: 60000 });
  assert.deepEqual(byId.get('moss.state.board.missing-runner').actions[0].params.params, { inProgressCount: { $field: 'projection.board.inProgressCount' } });
  for (const rule of builtin.rules) {
    for (const action of rule.actions) assert.notEqual(action.params?.target?.kind, 'panel', rule.ruleId + ' must not target a panel outbox');
  }
});

test('builtin timer sync reminder: turn/end mismatch prompts the leader to run dmt_sync_team_timer; boundaries, cooldown, missing fields, shadow', async () => {
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const leader = makeLeaderScope({ sessionId: 's-timer-sync', agentId: 'a-timer-sync', rootSessionId: 's-timer-sync' });
  const mismatchStop = () => leaderProjection({ board: { actionableCount: 0, inProgressCount: 0 }, rest: { timerSync: { outOfSync: true } } });
  const mismatchStart = () => leaderProjection({ board: { actionableCount: 2, inProgressCount: 1 }, rest: { timerSync: { outOfSync: true } } });
  const stop = await h.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW + 1000, projection: mismatchStop() });
  assert.equal(stop.outcome, 'prompt');
  assert.deepEqual(stop.matched, ['moss.attention.leader.timer-sync']);
  assert.equal(stop.actions[0].type, 'moss.prompt.inject');
  assert.equal(stop.actions[0].params.messageTemplateId, 'constraint.leader.timer-sync.v1');
  assert.equal(stop.actions[0].params.reasonCode, 'LEADER_TIMER_SYNC');
  assert.deepEqual(stop.actions[0].params.params, { actionableCount: 0, inProgressCount: 0 });
  assert.equal(Object.keys(h.engine.portHost.store.timers).length, 0);
  const cooldown = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 2 }, occurredAtMs: NOW + 30000, projection: mismatchStop() });
  assert.equal(cooldown.matched.includes('moss.attention.leader.timer-sync'), false);
  assert.equal(cooldown.skipped.some((item) => item.ruleId === 'moss.attention.leader.timer-sync' && item.reason === 'suppressed_cooldown'), true);
  const start = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-timer-start', agentId: 'a-timer-start', rootSessionId: 's-timer-start' }, occurredAtMs: NOW + 1000, projection: mismatchStart() });
  assert.equal(start.matched.includes('moss.attention.leader.timer-sync'), true);
  assert.deepEqual(start.actions[0].params.params, { actionableCount: 2, inProgressCount: 1 });
  for (const [index, projection] of [
    leaderProjection({ board: { actionableCount: 2, inProgressCount: 0 }, rest: { timerSync: { outOfSync: false } } }),
    leaderProjection({ board: { actionableCount: 0, inProgressCount: 0 }, rest: { timerSync: { outOfSync: false } } }),
    leaderProjection({ board: { actionableCount: 0, inProgressCount: 1 }, rest: { timerSync: { outOfSync: false } } }),
    leaderProjection({ board: { actionableCount: 0, inProgressCount: 1 }, rest: { timerSync: { outOfSync: false } } }),
  ].entries()) {
    const negative = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-timer-neg-' + index, agentId: 'a-timer-neg-' + index, rootSessionId: 's-timer-neg-' + index }, occurredAtMs: NOW + 1000 + index, projection });
    assert.equal(negative.matched.includes('moss.attention.leader.timer-sync'), false);
  }
  const missing = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-timer-missing', agentId: 'a-timer-missing', rootSessionId: 's-timer-missing' }, occurredAtMs: NOW + 1000, projection: leaderProjection({ board: {}, rest: {} }) });
  assert.equal(missing.skipped.some((item) => item.ruleId === 'moss.attention.leader.timer-sync' && item.reason === 'not_evaluated'), true);
  const shadowH = createHarness({ ruleSet: getBuiltinRuleSet(), config: configFor([{ ruleId: 'moss.attention.leader.timer-sync', shadow: true }]), now: () => NOW });
  const shadow = await shadowH.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW + 1000, projection: mismatchStop() });
  assert.equal(shadow.matched.includes('moss.attention.leader.timer-sync'), false);
  assert.equal(shadow.trace.rules.find((rule) => rule.ruleId === 'moss.attention.leader.timer-sync').status, 'shadow_matched');
});
function leaderProjection(overrides = {}) {
  const turn = {
    turnId: 1,
    roleAtStart: 'leader',
    receivedMemberMessages: 0,
    repliedToMember: true,
    boardChanged: false,
    toolCallCount: 1,
    taskToolCalled: true,
    discussionToolCalled: true,
    ...(overrides.turn ?? {}),
  };
  return { turn, board: { actionableCount: 1, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1, ...(overrides.board ?? {}) }, ...overrides.rest };
}

test('builtin ready-to-rest archive: archive then clear, retries, clear retry, isolation, capability, disabled and dry-run', async () => {
  const scope = makeScope({ roleScope: 'developer', sessionId: 's-dev-1', agentId: 'a-dev-1', memberId: 'm-dev-1' });
  const memberProjection = (overrides = {}) => ({ member: { readyToRest: true, running: false, hasInProgressTask: false, membershipRevision: 5, ...(overrides.member ?? {}) }, turn: { turnId: overrides.turnId ?? scope.turnId, roleAtStart: 'developer', toolCallCount: 0 } });
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const first = await h.send({ trigger: 'turn/start', scope, projection: memberProjection() });
  assert.equal(first.outcome, 'continue');
  assert.deepEqual(first.matched, ['moss.context.member.ready-to-rest-archive']);
  assert.deepEqual(first.actions.map((action) => action.type), ['moss.context.archive', 'moss.member.readyToRest']);
  assert.deepEqual(first.actions.map((action) => action.status), ['applied', 'applied']);
  assert.equal(first.actions[0].params.target.sessionId, 's-dev-1');
  assert.equal(first.actions[0].params.preserveAuditEvidence, true);
  assert.equal(first.actions[1].params.ready, false);
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-dev-1|a-dev-1|m-dev-1'], 1);
  assert.equal(h.engine.portHost.store.memberFlags['team-a|m-dev-1|s-dev-1|a-dev-1'], false);
  assert.equal(h.engine.portHost.portLog.length, 2);

  const negativeFlag = await h.send({ trigger: 'turn/start', scope: { ...scope, turnId: 2 }, projection: memberProjection({ turnId: 2, member: { readyToRest: false, membershipRevision: 5 } }) });
  assert.deepEqual(negativeFlag.matched, []);
  assert.equal(negativeFlag.actions.length, 0);
  const negativeMissing = await h.send({ trigger: 'turn/start', scope: { ...scope, turnId: 3 }, projection: { member: { membershipRevision: 5 }, turn: { turnId: 3, roleAtStart: 'developer' } } });
  assert.deepEqual(negativeMissing.matched, []);
  assert.equal(negativeMissing.actions.length, 0);

  const retry = await h.send({ trigger: 'turn/start', scope: { ...scope, turnId: 4 }, projection: memberProjection({ turnId: 4 }) });
  assert.equal(retry.actions[0].status, 'replayed');
  assert.equal(retry.actions[1].status, 'replayed');
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-dev-1|a-dev-1|m-dev-1'], 1);
  assert.equal(h.engine.portHost.portLog.length, 2);
  const nextCycle = await h.send({ trigger: 'turn/start', scope: { ...scope, turnId: 5 }, projection: memberProjection({ turnId: 5, member: { membershipRevision: 6 } }) });
  assert.deepEqual(nextCycle.actions.map((action) => action.status), ['applied', 'noop']);
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-dev-1|a-dev-1|m-dev-1'], 2);
  assert.equal(h.engine.portHost.store.memberFlags['team-a|m-dev-1|s-dev-1|a-dev-1'], false);
  assert.equal(h.engine.portHost.portLog.length, 4);

  const timeoutHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  timeoutHarness.engine.portHost.injectFaults('moss.context.archive', ['timeout', 'timeout']);
  const timingOut = await timeoutHarness.send({ trigger: 'turn/start', scope, projection: memberProjection() });
  assert.equal(timingOut.outcome, 'continue');
  assert.equal(timingOut.actions[0].status, 'timeout');
  assert.equal(timeoutHarness.engine.portHost.portLog.length, 0);
  assert.deepEqual(timeoutHarness.engine.portHost.store.memberFlags, {});
  assert.ok(timeoutHarness.engine.portHost.store.archiveCounts['team-a|developer|s-dev-1|a-dev-1|m-dev-1'] === undefined);
  const timeoutNext = await timeoutHarness.send({ trigger: 'turn/start', scope: { ...scope, turnId: 2 }, projection: memberProjection({ turnId: 2 }) });
  assert.deepEqual(timeoutNext.actions.map((action) => action.status), ['applied', 'applied']);
  assert.equal(timeoutHarness.engine.portHost.portLog.length, 2);

  const clearHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  clearHarness.engine.portHost.injectFaults('moss.member.readyToRest', ['timeout', 'timeout']);
  const clearTimeout = await clearHarness.send({ trigger: 'turn/start', scope, projection: memberProjection() });
  assert.equal(clearTimeout.actions[0].status, 'applied');
  assert.equal(clearTimeout.actions[1].status, 'timeout');
  assert.equal(clearHarness.engine.portHost.store.archiveCounts['team-a|developer|s-dev-1|a-dev-1|m-dev-1'], 1);
  assert.deepEqual(clearHarness.engine.portHost.store.memberFlags, {});
  assert.equal(clearHarness.engine.portHost.portLog.length, 1);
  const clearRetry = await clearHarness.send({ trigger: 'turn/start', scope: { ...scope, turnId: 2 }, projection: memberProjection({ turnId: 2 }) });
  assert.equal(clearRetry.actions[0].status, 'replayed');
  assert.equal(clearRetry.actions[1].status, 'applied');
  assert.equal(clearHarness.engine.portHost.store.archiveCounts['team-a|developer|s-dev-1|a-dev-1|m-dev-1'], 1);
  assert.equal(clearHarness.engine.portHost.store.memberFlags['team-a|m-dev-1|s-dev-1|a-dev-1'], false);
  assert.equal(clearHarness.engine.portHost.portLog.length, 2);

  const iso = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const secondAgent = makeScope({ roleScope: 'developer', sessionId: 's-dev-2', agentId: 'a-dev-2', memberId: 'm-dev-2' });
  const sameMemberOtherSession = makeScope({ roleScope: 'developer', sessionId: 's-dev-3', agentId: 'a-dev-1', memberId: 'm-dev-1' });
  for (const target of [scope, secondAgent, sameMemberOtherSession]) {
    const result = await iso.send({ trigger: 'turn/start', scope: target, projection: memberProjection({ turnId: target.turnId }) });
    assert.deepEqual(result.actions.map((action) => action.status), ['applied', 'applied']);
  }
  assert.deepEqual(iso.engine.portHost.store.archiveCounts, {
    'team-a|developer|s-dev-1|a-dev-1|m-dev-1': 1,
    'team-a|developer|s-dev-2|a-dev-2|m-dev-2': 1,
    'team-a|developer|s-dev-3|a-dev-1|m-dev-1': 1,
  });

  const capabilityHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const missingCapability = await capabilityHarness.send({
    trigger: 'turn/start', scope, projection: memberProjection(),
    supports: [{ type: 'moss.context.archive', version: 1 }],
  });
  assert.deepEqual(missingCapability.matched, []);
  assert.equal(missingCapability.actions.length, 0);
  assert.equal(missingCapability.skipped.some((item) => item.reason === 'capability_unavailable'), true);
  assert.equal(capabilityHarness.engine.portHost.portLog.length, 0);

  const disabledHarness = createHarness({
    ruleSet: getBuiltinRuleSet(),
    config: configFor([{ ruleId: 'moss.context.member.ready-to-rest-archive', enabled: false }], 9),
    now: () => NOW,
  });
  const disabled = await disabledHarness.send({ trigger: 'turn/start', scope, projection: memberProjection() });
  assert.deepEqual(disabled.matched, []);
  assert.equal(disabled.skipped.some((item) => item.reason === 'disabled'), true);
  assert.equal(disabledHarness.engine.portHost.portLog.length, 0);

  const dryHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const dry = await dryHarness.send({ trigger: 'turn/start', scope, projection: memberProjection(), options: { dryRun: true } });
  assert.equal(dry.source, 'dry-run');
  assert.deepEqual(dry.actions.map((action) => action.status), ['planned', 'planned']);
  assert.equal(dryHarness.engine.portHost.portLog.length, 0);
  assert.deepEqual(dryHarness.engine.portHost.store.memberFlags, {});
});

test('builtin attention: leader board/discussion/unanswered reminders with boundaries, cooldown, dedupe and isolation', async () => {
  const leader = makeLeaderScope({ sessionId: 's-leader-att', agentId: 'a-leader-att' });
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const boardUnread = await h.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW, projection: leaderProjection({ turn: { taskToolCalled: false, discussionToolCalled: true, repliedToMember: true }, board: { actionableCount: 2 } }) });
  assert.equal(boardUnread.outcome, 'prompt');
  assert.deepEqual(boardUnread.matched, ['moss.attention.leader.board-unread']);
  assert.equal(boardUnread.actions[0].type, 'moss.prompt.inject');
  assert.equal(boardUnread.actions[0].status, 'applied');
  assert.equal(boardUnread.actions[0].params.messageTemplateId, 'constraint.leader.board-unread.v1');
  assert.equal(boardUnread.actions[0].params.reasonCode, 'LEADER_BOARD_UNREAD');
  assert.equal(boardUnread.actions[0].params.target.sessionId, 's-leader-att');
  assert.equal(boardUnread.actions[0].params.params.actionableCount, 2);
  assert.equal(h.engine.portHost.store.reminders.length, 1);
  const boardCooldown = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 2 }, occurredAtMs: NOW + 30000, projection: leaderProjection({ turn: { turnId: 2, taskToolCalled: false, discussionToolCalled: true, repliedToMember: true }, board: { actionableCount: 2 } }) });
  assert.equal(boardCooldown.outcome, 'continue');
  assert.equal(boardCooldown.matched.includes('moss.attention.leader.board-unread'), false);
  assert.equal(boardCooldown.skipped.some((item) => item.ruleId === 'moss.attention.leader.board-unread' && item.reason === 'suppressed_cooldown' && item.remainingMs === 90000), true);
  const boardBoundary = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-leader-boundary', agentId: 'a-boundary', rootSessionId: 's-leader-boundary' }, occurredAtMs: NOW + 120000, projection: leaderProjection({ turn: { taskToolCalled: false, discussionToolCalled: true, repliedToMember: true }, board: { actionableCount: 0 } }) });
  assert.equal(boardBoundary.matched.includes('moss.attention.leader.board-unread'), false);
  const boardAfterCooldown = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 3 }, occurredAtMs: NOW + 120000, projection: leaderProjection({ turn: { turnId: 3, taskToolCalled: false, discussionToolCalled: true, repliedToMember: true }, board: { actionableCount: 1 } }) });
  assert.equal(boardAfterCooldown.matched.includes('moss.attention.leader.board-unread'), true);
  assert.equal(boardAfterCooldown.actions[0].status, 'applied');
  assert.equal(h.engine.portHost.store.reminders.length, 2);
  const otherLeader = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-leader-other', agentId: 'a-leader-other' }, occurredAtMs: NOW + 130000, projection: leaderProjection({ turn: { taskToolCalled: false, discussionToolCalled: true, repliedToMember: true }, board: { actionableCount: 1 } }) });
  assert.equal(otherLeader.matched.includes('moss.attention.leader.board-unread'), true);
  const otherAgent = await h.send({ trigger: 'turn/end', scope: { ...leader, agentId: 'a-leader-other-agent' }, occurredAtMs: NOW + 140000, projection: leaderProjection({ turn: { taskToolCalled: false, discussionToolCalled: true, repliedToMember: true }, board: { actionableCount: 1 } }) });
  assert.equal(otherAgent.matched.includes('moss.attention.leader.board-unread'), true);

  const d = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const discussionPositive = await d.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW, projection: leaderProjection({ turn: { discussionToolCalled: false, repliedToMember: true }, rest: { discussion: { available: true, hasActiveRound: true, roundRevision: 7, total: 3, pending: 0, awaitingLeader: 2 } } }) });
  assert.equal(discussionPositive.outcome, 'prompt');
  assert.deepEqual(discussionPositive.matched, ['moss.attention.leader.discussion-unread']);
  assert.equal(discussionPositive.actions[0].params.messageTemplateId, 'constraint.leader.discussion-unread.v1');
  assert.equal(discussionPositive.actions[0].params.reasonCode, 'LEADER_DISCUSSION_UNREAD');
  assert.deepEqual(discussionPositive.actions[0].params.params, { total: 3, awaitingLeader: 2, roundRevision: 7 });
  const discussionReminderCount = d.engine.portHost.store.reminders.length;
  for (const negativeDiscussion of [
    { pending: 1 },
    { awaitingLeader: 0 },
    { total: 0 },
    { hasActiveRound: false },
    { available: false },
  ]) {
    const result = await d.send({
      trigger: 'turn/end',
      scope: { ...leader, sessionId: 's-disc-neg-' + Object.keys(negativeDiscussion).join(''), agentId: 'a-disc-neg', rootSessionId: 's-disc-neg' },
      projection: leaderProjection({ turn: { discussionToolCalled: false, repliedToMember: true }, rest: { discussion: { available: true, hasActiveRound: true, roundRevision: 7, total: 1, pending: 0, awaitingLeader: 1, ...negativeDiscussion } } }),
    });
    assert.equal(result.matched.includes('moss.attention.leader.discussion-unread'), false);
  }
  const discussionAlreadyRead = await d.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-disc-read', agentId: 'a-disc-read', rootSessionId: 's-disc-read' }, projection: leaderProjection({ turn: { discussionToolCalled: true, repliedToMember: true }, rest: { discussion: { available: true, hasActiveRound: true, roundRevision: 7, total: 2, pending: 0, awaitingLeader: 1 } } }) });
  assert.equal(discussionAlreadyRead.matched.includes('moss.attention.leader.discussion-unread'), false);
  assert.equal(d.engine.portHost.store.reminders.length, discussionReminderCount);

  const u = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const unanswered = await u.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW, projection: leaderProjection({ turn: { receivedMemberMessages: 2, repliedToMember: false, boardChanged: false, taskToolCalled: true, discussionToolCalled: true } }) });
  assert.equal(unanswered.outcome, 'warn');
  assert.deepEqual(unanswered.matched, ['moss.attention.leader.unanswered-member']);
  assert.equal(unanswered.actions[0].params.messageTemplateId, 'constraint.leader.member-unanswered.v1');
  assert.equal(unanswered.actions[0].params.reasonCode, 'LEADER_UNANSWERED_MEMBER_MESSAGE');
  assert.equal(unanswered.actions[0].params.params.receivedMemberMessages, 2);
  const uCount = u.engine.portHost.store.reminders.length;
  for (const negativeTurn of [{ repliedToMember: true }, { boardChanged: true }, { receivedMemberMessages: 0 }]) {
    const result = await u.send({ trigger: 'turn/end', scope: makeLeaderScope({ sessionId: 's-unans-' + Object.keys(negativeTurn).join(''), agentId: 'a-unans', rootSessionId: 's-unans' }), projection: leaderProjection({ turn: { receivedMemberMessages: 1, repliedToMember: false, boardChanged: false, ...negativeTurn } }) });
    assert.equal(result.matched.includes('moss.attention.leader.unanswered-member'), false);
  }
  assert.equal(u.engine.portHost.store.reminders.length, uCount);
  const unansweredCooldown = await u.send({ trigger: 'turn/end', scope: { ...leader, turnId: 2 }, occurredAtMs: NOW + 30000, projection: leaderProjection({ turn: { turnId: 2, receivedMemberMessages: 1, repliedToMember: false, boardChanged: false } }) });
  assert.equal(unansweredCooldown.matched.includes('moss.attention.leader.unanswered-member'), false);
  assert.equal(unansweredCooldown.skipped.some((item) => item.ruleId === 'moss.attention.leader.unanswered-member' && item.reason === 'suppressed_cooldown'), true);
  const unansweredOtherSession = await u.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-unans-other', agentId: 'a-unans-other' }, occurredAtMs: NOW + 31000, projection: leaderProjection({ turn: { receivedMemberMessages: 1, repliedToMember: false, boardChanged: false } }) });
  assert.equal(unansweredOtherSession.matched.includes('moss.attention.leader.unanswered-member'), true);
  const unansweredOtherAgent = await u.send({ trigger: 'turn/end', scope: { ...leader, agentId: 'a-unans-other-agent' }, occurredAtMs: NOW + 32000, projection: leaderProjection({ turn: { receivedMemberMessages: 1, repliedToMember: false, boardChanged: false } }) });
  assert.equal(unansweredOtherAgent.matched.includes('moss.attention.leader.unanswered-member'), true);

  const c = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const coop = (coopFields, extra = {}) => {
    const turnId = coopFields.turnId ?? 1;
    return c.send({ trigger: 'turn/end', scope: { ...leader, turnId }, projection: leaderProjection({ turn: { turnId, repliedToMember: true, taskToolCalled: true, discussionToolCalled: true }, rest: { coop: { enabled: true, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId, ...coopFields } } }), ...extra });
  };
  const acceptByLeader = await coop({ eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 5 });
  assert.equal(acceptByLeader.outcome, 'prompt');
  assert.deepEqual(acceptByLeader.matched, ['moss.attention.coop.nonuser-decision']);
  assert.equal(acceptByLeader.actions[0].params.messageTemplateId, 'constraint.coop.nonuser-decision.v1');
  assert.equal(acceptByLeader.actions[0].params.params.eventKind, 'task-accept');
  assert.equal(acceptByLeader.actions[0].params.params.actorRole, 'leader');
  const remindersAfterAccept = c.engine.portHost.store.reminders.length;
  const sameAcceptTurn = await coop({ eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 5 }, { occurredAtMs: NOW + 1000 });
  assert.equal(sameAcceptTurn.matched.includes('moss.attention.coop.nonuser-decision'), false);
  assert.equal(sameAcceptTurn.skipped.some((item) => item.ruleId === 'moss.attention.coop.nonuser-decision' && item.reason === 'suppressed_dedupe'), true);
  assert.equal(c.engine.portHost.store.reminders.length, remindersAfterAccept);
  const submitToLeader = await coop({ eventKind: 'task-submit', actorRole: 'leader', targetRole: 'leader', turnId: 6 });
  assert.equal(submitToLeader.matched.includes('moss.attention.coop.nonuser-decision'), true);
  const acceptByUser = await coop({ eventKind: 'task-accept', actorRole: 'user', targetRole: 'user', turnId: 7 });
  assert.equal(acceptByUser.matched.includes('moss.attention.coop.nonuser-decision'), false);
  const submitToUser = await coop({ eventKind: 'task-submit', actorRole: 'leader', targetRole: 'user', turnId: 8 });
  assert.equal(submitToUser.matched.includes('moss.attention.coop.nonuser-decision'), false);
  const coopDisabled = await coop({ enabled: false, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 9 });
  assert.equal(coopDisabled.matched.includes('moss.attention.coop.nonuser-decision'), false);
  const coopNone = await coop({ eventKind: 'none', actorRole: 'leader', targetRole: 'user', turnId: 10 });
  assert.equal(coopNone.matched.includes('moss.attention.coop.nonuser-decision'), false);
  const nonLeaderCoop = await c.send({ trigger: 'turn/end', scope: makeScope({ roleScope: 'developer', sessionId: 's-dev-coop', agentId: 'a-dev-coop' }), projection: leaderProjection({ rest: { coop: { enabled: true, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 11 } } }) });
  assert.equal(nonLeaderCoop.matched.includes('moss.attention.coop.nonuser-decision'), false);
  const noPrompt = await c.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-coop-nocap', agentId: 'a-coop-nocap', rootSessionId: 's-coop-nocap' }, projection: leaderProjection({ rest: { coop: { enabled: true, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 12 } } }), supports: [{ type: 'moss.timer.sync', version: 1 }] });
  assert.equal(noPrompt.matched.includes('moss.attention.coop.nonuser-decision'), false);
  assert.equal(noPrompt.skipped.some((item) => item.ruleId === 'moss.attention.coop.nonuser-decision' && item.reason === 'capability_unavailable'), true);
});

test('builtin context prune and compact: role thresholds, config overrides, dedupe, capability, disabled, dry-run and shared prepare', async () => {
  const dev = makeScope({ roleScope: 'developer', sessionId: 's-prune-dev', agentId: 'a-prune-dev', memberId: 'm-prune-dev' });
  const ctx = (overrides = {}) => ({ context: { toolResultCount: 2, oldestToolResultAgeTurns: 8, estimatedTokens: 1000, tokenBudget: 120000, totalTurns: 8, contextRevision: 11, compactionGeneration: 0, ...overrides } });
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const prune = await h.send({ trigger: 'context/prepare', scope: dev, projection: ctx() });
  assert.equal(prune.outcome, 'continue');
  assert.deepEqual(prune.matched, ['moss.context.prune.by-role']);
  assert.equal(prune.actions[0].type, 'moss.context.pruneToolResults');
  assert.equal(prune.actions[0].status, 'applied');
  assert.equal(prune.actions[0].params.keepTurns, 8);
  assert.equal(prune.actions[0].params.roleScope, 'developer');
  assert.equal(prune.actions[0].params.contextRevision, 11);
  assert.equal(h.engine.portHost.store.prunes.length, 1);
  assert.equal(h.engine.portHost.portLog.length, 1);
  const pruneDedupe = await h.send({ trigger: 'context/prepare', scope: { ...dev, turnId: 2 }, projection: ctx() });
  assert.equal(pruneDedupe.matched.includes('moss.context.prune.by-role'), false);
  assert.equal(pruneDedupe.skipped.some((item) => item.ruleId === 'moss.context.prune.by-role' && item.reason === 'suppressed_dedupe'), true);
  assert.equal(h.engine.portHost.store.prunes.length, 1);
  const pruneNextRevision = await h.send({ trigger: 'context/prepare', scope: { ...dev, turnId: 3 }, projection: ctx({ contextRevision: 12 }) });
  assert.equal(pruneNextRevision.actions[0].status, 'applied');
  assert.equal(h.engine.portHost.store.prunes.length, 2);
  for (const [role, keep] of [['leader', 25], ['developer', 8], ['analyst', 8], ['reviewer', 8]]) {
    const roleHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
    const scope = makeScope({ roleScope: role, sessionId: 's-role-' + role, agentId: 'a-role-' + role, memberId: 'm-role-' + role });
    const hit = await roleHarness.send({ trigger: 'context/prepare', scope, projection: ctx({ oldestToolResultAgeTurns: keep, toolResultCount: 1, contextRevision: 1 }) });
    assert.equal(hit.actions[0].params.keepTurns, keep);
    const missHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
    const miss = await missHarness.send({ trigger: 'context/prepare', scope, projection: ctx({ oldestToolResultAgeTurns: keep - 1, toolResultCount: 1, contextRevision: 1 }) });
    assert.equal(miss.matched.includes('moss.context.prune.by-role'), false);
  }
  const zeroToolHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const zeroTool = await zeroToolHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx({ toolResultCount: 0, oldestToolResultAgeTurns: 99, contextRevision: 1 }) });
  assert.equal(zeroTool.matched.includes('moss.context.prune.by-role'), false);
  const zeroAgeHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const zeroAge = await zeroAgeHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx({ toolResultCount: 1, oldestToolResultAgeTurns: 0, contextRevision: 1 }) });
  assert.equal(zeroAge.matched.includes('moss.context.prune.by-role'), false);

  const overrideHarness = createHarness({
    ruleSet: getBuiltinRuleSet(),
    config: configFor([{ ruleId: 'moss.context.prune.by-role', params: { keepTurnsByRole: { leader: 25, developer: 2, analyst: 8, reviewer: 8 }, minToolResultCount: 1 } }], 7),
    now: () => NOW,
  });
  const overridden = await overrideHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx({ oldestToolResultAgeTurns: 2, toolResultCount: 1, contextRevision: 2 }) });
  assert.equal(overridden.actions[0].params.keepTurns, 2);
  assert.equal(overridden.trace.configRevision, 7);

  const disabledHarness = createHarness({
    ruleSet: getBuiltinRuleSet(),
    config: configFor([{ ruleId: 'moss.context.prune.by-role', enabled: false }], 8),
    now: () => NOW,
  });
  const disabled = await disabledHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx() });
  assert.equal(disabled.matched.includes('moss.context.prune.by-role'), false);
  assert.equal(disabled.skipped.some((item) => item.ruleId === 'moss.context.prune.by-role' && item.reason === 'disabled'), true);

  const capHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const missingPruneCap = await capHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx(), supports: [{ type: 'moss.context.compact', version: 1 }] });
  assert.equal(missingPruneCap.matched.includes('moss.context.prune.by-role'), false);
  assert.equal(missingPruneCap.skipped.some((item) => item.ruleId === 'moss.context.prune.by-role' && item.reason === 'capability_unavailable'), true);
  assert.equal(capHarness.engine.portHost.portLog.length, 0);

  const compactHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const compact = await compactHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx({ estimatedTokens: 97000, totalTurns: 9, toolResultCount: 0, contextRevision: 21 }) });
  assert.equal(compact.outcome, 'continue');
  assert.deepEqual(compact.matched, ['moss.context.compact.by-role']);
  assert.equal(compact.actions[0].type, 'moss.context.compact');
  assert.equal(compact.actions[0].status, 'applied');
  assert.equal(compact.actions[0].params.keepTurns, 8);
  assert.equal(compact.actions[0].params.roleScope, 'developer');
  assert.equal(compact.actions[0].params.contextRevision, 21);
  assert.equal(compact.actions[0].params.reasonCode, 'CONTEXT_COMPACT_BY_ROLE');
  assert.equal(compactHarness.engine.portHost.store.compactions.length, 1);
  const compactDedupe = await compactHarness.send({ trigger: 'context/prepare', scope: { ...dev, turnId: 2 }, projection: ctx({ estimatedTokens: 97000, totalTurns: 9, toolResultCount: 0, contextRevision: 21 }) });
  assert.equal(compactDedupe.matched.includes('moss.context.compact.by-role'), false);
  assert.equal(compactDedupe.skipped.some((item) => item.ruleId === 'moss.context.compact.by-role' && item.reason === 'suppressed_dedupe'), true);
  const compactNextRevision = await compactHarness.send({ trigger: 'context/prepare', scope: { ...dev, turnId: 3 }, projection: ctx({ estimatedTokens: 97000, totalTurns: 9, toolResultCount: 0, contextRevision: 22, compactionGeneration: 1 }) });
  assert.equal(compactNextRevision.actions[0].status, 'applied');
  assert.equal(compactHarness.engine.portHost.store.compactions.length, 2);
  const turnsBoundaryHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const turnsBoundary = await turnsBoundaryHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx({ estimatedTokens: 96000, totalTurns: 9, toolResultCount: 0, contextRevision: 3 }) });
  assert.equal(turnsBoundary.matched.includes('moss.context.compact.by-role'), true);
  const turnsBoundaryMissHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const turnsBoundaryMiss = await turnsBoundaryMissHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx({ estimatedTokens: 97000, totalTurns: 8, toolResultCount: 0, contextRevision: 3 }) });
  assert.equal(turnsBoundaryMiss.matched.includes('moss.context.compact.by-role'), false);
  const leaderCompactHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const leaderScope = makeLeaderScope({ sessionId: 's-compact-leader', agentId: 'a-compact-leader' });
  const leaderCompact = await leaderCompactHarness.send({ trigger: 'context/prepare', scope: leaderScope, projection: { context: { estimatedTokens: 120001, totalTurns: 26, toolResultCount: 0, contextRevision: 1, compactionGeneration: 0 } } });
  assert.equal(leaderCompact.actions[0].params.keepTurns, 25);
  assert.equal(leaderCompact.actions[0].params.roleScope, 'leader');
  const overrideCompactHarness = createHarness({
    ruleSet: getBuiltinRuleSet(),
    config: configFor([{ ruleId: 'moss.context.compact.by-role', params: { thresholdTokensByRole: { leader: 100, developer: 1000, analyst: 100, reviewer: 100 }, keepTurnsByRole: { leader: 5, developer: 2, analyst: 5, reviewer: 5 } } }], 9),
    now: () => NOW,
  });
  const overrideCompact = await overrideCompactHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx({ estimatedTokens: 1001, totalTurns: 3, toolResultCount: 0, contextRevision: 4 }) });
  assert.equal(overrideCompact.actions[0].params.keepTurns, 2);
  assert.equal(overrideCompact.trace.configRevision, 9);

  const sharedHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const sharedProjection = ctx({ estimatedTokens: 97000, totalTurns: 9, contextRevision: 31 });
  const both = await sharedHarness.send({ trigger: 'context/prepare', scope: dev, projection: sharedProjection });
  assert.deepEqual(both.matched, ['moss.context.prune.by-role', 'moss.context.compact.by-role']);
  assert.deepEqual(both.actions.map((action) => action.type), ['moss.context.pruneToolResults', 'moss.context.compact']);
  assert.deepEqual(both.actions.map((action) => action.status), ['applied', 'applied']);
  assert.equal(sharedHarness.engine.portHost.store.prunes.length, 1);
  assert.equal(sharedHarness.engine.portHost.store.compactions.length, 1);
  const bothSameRevision = await sharedHarness.send({ trigger: 'context/prepare', scope: { ...dev, turnId: 2 }, projection: sharedProjection });
  assert.equal(bothSameRevision.matched.length, 0);
  assert.equal(bothSameRevision.skipped.filter((item) => item.reason === 'suppressed_dedupe').length, 2);
  assert.equal(sharedHarness.engine.portHost.store.prunes.length, 1);
  assert.equal(sharedHarness.engine.portHost.store.compactions.length, 1);
  const compactOnlyHarness = createHarness({
    ruleSet: getBuiltinRuleSet(),
    config: configFor([{ ruleId: 'moss.context.prune.by-role', enabled: false }], 10),
    now: () => NOW,
  });
  const compactOnly = await compactOnlyHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx({ estimatedTokens: 97000, totalTurns: 9, contextRevision: 32 }) });
  assert.deepEqual(compactOnly.matched, ['moss.context.compact.by-role']);
  assert.equal(compactOnlyHarness.engine.portHost.store.prunes.length, 0);
  assert.equal(compactOnlyHarness.engine.portHost.store.compactions.length, 1);
  const dryHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const dry = await dryHarness.send({ trigger: 'context/prepare', scope: dev, projection: ctx({ estimatedTokens: 97000, totalTurns: 9, contextRevision: 33 }), options: { dryRun: true } });
  assert.deepEqual(dry.actions.map((action) => action.status), ['planned', 'planned']);
  assert.equal(dryHarness.engine.portHost.portLog.length, 0);

  const pruneIsolation = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const p1 = makeScope({ roleScope: 'developer', sessionId: 's-prune-iso-1', agentId: 'a-prune-iso-1', memberId: 'm-prune-iso' });
  const p2 = makeScope({ roleScope: 'developer', sessionId: 's-prune-iso-2', agentId: 'a-prune-iso-2', memberId: 'm-prune-iso' });
  const p3 = makeScope({ roleScope: 'developer', sessionId: 's-prune-iso-1', agentId: 'a-prune-iso-3', memberId: 'm-prune-iso' });
  for (const target of [p1, p2, p3]) {
    const result = await pruneIsolation.send({ trigger: 'context/prepare', scope: target, projection: ctx({ estimatedTokens: 1000, totalTurns: 2, toolResultCount: 1, oldestToolResultAgeTurns: 8, contextRevision: 1 }) });
    assert.equal(result.actions.some((action) => action.status === 'applied' && action.type === 'moss.context.pruneToolResults'), true);
  }
  assert.equal(pruneIsolation.engine.portHost.store.prunes.length, 3);
  assert.equal(pruneIsolation.engine.portHost.portLog.length, 3);
});

test('builtin experimental attach advisory: boundaries, dedupe, permissions, missing fields and capabilities', async () => {
  const leader = makeLeaderScope({ sessionId: 's-attach-leader', agentId: 'a-attach-leader' });
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const suggestion = await h.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW, projection: leaderProjection({ turn: { repliedToMember: true, taskToolCalled: true, discussionToolCalled: true }, rest: { attachments: { unattachedPaths: ['docs/a.md', 'docs/b.md'], attachedCount: 0 } } }) });
  assert.equal(suggestion.outcome, 'warn');
  assert.deepEqual(suggestion.matched, ['moss.experiment.attach.suggest-local-paths']);
  assert.equal(suggestion.actions[0].type, 'moss.attach.suggestPaths');
  assert.equal(suggestion.actions[0].status, 'applied');
  assert.equal(suggestion.actions[0].params.paths, undefined, 'raw attachment paths must not be kept in action params or durable receipts');
  assert.equal(suggestion.actions[0].params.advisory, true);
  assert.deepEqual(suggestion.actions[0].params.evidence, {});
  assert.equal(h.engine.portHost.store.attachmentSuggestions.length, 1);
  assert.equal(h.engine.portHost.store.restrictions.length, 0);
  assert.equal(h.engine.portHost.store.attachmentSuggestions[0].target, undefined);
  const suggestionDedupe = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 2 }, occurredAtMs: NOW + 1000, projection: leaderProjection({ turn: { turnId: 2, repliedToMember: true, taskToolCalled: true, discussionToolCalled: true }, rest: { attachments: { unattachedPaths: ['docs/c.md'], attachedCount: 0 } } }) });
  assert.equal(suggestionDedupe.matched.includes('moss.experiment.attach.suggest-local-paths'), false);
  assert.equal(suggestionDedupe.skipped.some((item) => item.ruleId === 'moss.experiment.attach.suggest-local-paths' && item.reason === 'suppressed_dedupe'), true);
  assert.equal(h.engine.portHost.store.attachmentSuggestions.length, 1);
  const suggestionAfterWindow = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 3 }, occurredAtMs: NOW + 300000, projection: leaderProjection({ turn: { turnId: 3, repliedToMember: true, taskToolCalled: true, discussionToolCalled: true }, rest: { attachments: { unattachedPaths: ['docs/d.md'], attachedCount: 0 } } }) });
  assert.equal(suggestionAfterWindow.matched.includes('moss.experiment.attach.suggest-local-paths'), true);
  assert.equal(h.engine.portHost.store.attachmentSuggestions.length, 2);
  const suggestOtherSession = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-attach-other', agentId: 'a-attach-other' }, occurredAtMs: NOW + 1000, projection: leaderProjection({ turn: { repliedToMember: true, taskToolCalled: true, discussionToolCalled: true }, rest: { attachments: { unattachedPaths: ['docs/e.md'], attachedCount: 0 } } }) });
  assert.equal(suggestOtherSession.matched.includes('moss.experiment.attach.suggest-local-paths'), true);
  const emptyPaths = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-attach-empty', agentId: 'a-attach-empty' }, projection: leaderProjection({ rest: { attachments: { unattachedPaths: [], attachedCount: 2 } } }) });
  assert.equal(emptyPaths.matched.includes('moss.experiment.attach.suggest-local-paths'), false);
  const missingPaths = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-attach-missing', agentId: 'a-attach-missing' }, projection: leaderProjection({ rest: { attachments: {} } }) });
  assert.equal(missingPaths.matched.includes('moss.experiment.attach.suggest-local-paths'), false);
  const developerSuggestion = await h.send({ trigger: 'turn/end', scope: makeScope({ roleScope: 'developer', sessionId: 's-attach-dev', agentId: 'a-attach-dev' }), projection: leaderProjection({ rest: { attachments: { unattachedPaths: ['docs/a.md'] } } }) });
  assert.equal(developerSuggestion.matched.includes('moss.experiment.attach.suggest-local-paths'), false);
  const noAttachCap = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-attach-nocap', agentId: 'a-attach-nocap' }, projection: leaderProjection({ rest: { attachments: { unattachedPaths: ['docs/a.md'] } } }), supports: [{ type: 'moss.prompt.inject', version: 1 }] });
  assert.equal(noAttachCap.matched.includes('moss.experiment.attach.suggest-local-paths'), false);
  assert.equal(noAttachCap.skipped.some((item) => item.ruleId === 'moss.experiment.attach.suggest-local-paths' && item.reason === 'capability_unavailable'), true);
  const attachDisabled = await createHarness({ ruleSet: getBuiltinRuleSet(), config: configFor([{ ruleId: 'moss.experiment.attach.suggest-local-paths', enabled: false }], 11), now: () => NOW }).send({ trigger: 'turn/end', scope: leader, projection: leaderProjection({ rest: { attachments: { unattachedPaths: ['docs/a.md'] } } }) });
  assert.equal(attachDisabled.matched.length, 0);

  assert.equal(getBuiltinRuleSet().rules.some((rule) => rule.trigger === 'tools/pre-execute'), false);
  const g = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const outOfRange = await g.send({ trigger: 'tools/pre-execute', scope: makeLeaderScope(), toolCall: { callId: 'call-weight-0', toolName: 'dmt_create', args: { title: 'x', weight: 0 } } });
  assert.equal(outOfRange.outcome, 'continue');
  assert.equal(outOfRange.matched.length, 0);
  assert.equal(g.engine.portHost.portLog.length, 0);
});

test('builtin state member idle and board missing-runner: aggregate advisories, dedupe/cooldown, boundaries and degradation', async () => {
  const roster = (members, available = true) => ({ available, members });
  const idleMember = { memberId: 'm-idle', sessionId: 's-idle', agentId: 'a-idle', roleScope: 'developer', running: true, hasInProgressTask: false, readyToRest: false };
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const idle = await systemTick(h, 'team-a', timerProjection({ roster: roster([idleMember]), board: { actionableCount: 0, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1 } }));
  assert.equal(idle.outcome, 'prompt');
  assert.deepEqual(idle.matched, ['moss.state.member.idle-running']);
  assert.equal(idle.actions[0].type, 'moss.notify.send');
  assert.equal(idle.actions[0].status, 'applied');
  assert.equal(idle.actions[0].actionId, 'notify-leader');
  assert.equal(idle.actions[0].params.target.kind, 'leader');
  assert.equal(idle.actions[0].params.target.id, 'team-a');
  assert.equal(idle.actions[0].params.templateId, 'constraint.member.idle-running.v1');
  assert.deepEqual(idle.actions[0].params.params, {});
  assert.equal(h.engine.portHost.store.notifications.length, 1);
  const idleDedupe = await systemTick(h, 'team-a', timerProjection({ roster: roster([idleMember]) }));
  assert.equal(idleDedupe.matched.includes('moss.state.member.idle-running'), false);
  assert.equal(idleDedupe.skipped.some((item) => item.ruleId === 'moss.state.member.idle-running' && item.reason === 'suppressed_dedupe'), true);
  const idleOtherTeam = await systemTick(h, 'team-b', timerProjection({ roster: roster([idleMember]) }));
  assert.equal(idleOtherTeam.matched.includes('moss.state.member.idle-running'), true);
  for (const negative of [
    { roster: roster([]), inProgressCount: 0 },
    { roster: roster([{ ...idleMember, running: false }]), inProgressCount: 0 },
    { roster: roster([idleMember]), inProgressCount: 1 },
  ]) {
    const negHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
    const result = await systemTick(negHarness, 'team-neg', timerProjection({ roster: negative.roster, board: { actionableCount: 0, inProgressCount: negative.inProgressCount, unassignedInProgressCount: 0, revision: 1 } }));
    assert.equal(result.matched.includes('moss.state.member.idle-running'), false);
  }
  const runningButStaleFlagHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const runningButStaleFlag = await systemTick(runningButStaleFlagHarness, 'team-neg-stale', timerProjection({ roster: roster([{ ...idleMember, hasInProgressTask: true }]) }));
  assert.equal(runningButStaleFlag.matched.includes('moss.state.member.idle-running'), true);
  const idleNoCap = await systemTick(createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW }), 'team-nocap', timerProjection({ roster: roster([idleMember]) }), { supports: [{ type: 'moss.timer.sync', version: 1 }] });
  assert.equal(idleNoCap.matched.includes('moss.state.member.idle-running'), false);
  assert.equal(idleNoCap.skipped.some((item) => item.ruleId === 'moss.state.member.idle-running' && item.reason === 'capability_unavailable'), true);

  const missingRunnerHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  missingRunnerHarness.engine.portHost.store.timers['team-a'] = { exists: true, desired: 'active', revision: 1 };
  const missingRunnerMember = { ...idleMember, memberId: 'm-runnerless', running: false, hasInProgressTask: true };
  const boardProjection = { timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 1, unassignedInProgressCount: 0, revision: 1 }, roster: roster([missingRunnerMember]) };
  const missingRunner = await systemTick(missingRunnerHarness, 'team-a', boardProjection);
  assert.equal(missingRunner.outcome, 'prompt');
  assert.deepEqual(missingRunner.matched, ['moss.state.board.missing-runner']);
  assert.equal(missingRunner.actions[0].type, 'moss.notify.send');
  assert.equal(missingRunner.actions[0].status, 'applied');
  assert.equal(missingRunner.actions[0].actionId, 'notify-leader');
  assert.equal(missingRunner.actions[0].params.target.kind, 'leader');
  assert.equal(missingRunner.actions[0].params.target.id, 'team-a');
  assert.equal(missingRunner.actions[0].params.templateId, 'constraint.board.maintain.v1');
  assert.equal(missingRunner.actions[0].params.params.inProgressCount, 1);
  assert.deepEqual(Object.keys(missingRunner.actions[0].params.params), ['inProgressCount']);
  assert.equal(missingRunnerHarness.engine.portHost.store.timers['team-a'].exists, true);
  const missingRunnerCooldown = await systemTick(missingRunnerHarness, 'team-a', boardProjection, { occurredAtMs: NOW + 30000 });
  assert.equal(missingRunnerCooldown.matched.includes('moss.state.board.missing-runner'), false);
  assert.equal(missingRunnerCooldown.skipped.some((item) => item.ruleId === 'moss.state.board.missing-runner' && item.reason === 'suppressed_cooldown'), true);
  const missingRunnerAfter = await systemTick(missingRunnerHarness, 'team-a', boardProjection, { occurredAtMs: NOW + 60000 });
  assert.equal(missingRunnerAfter.matched.includes('moss.state.board.missing-runner'), true);
  const unassignedHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const unassigned = await systemTick(unassignedHarness, 'team-u', timerProjection({ timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 1, unassignedInProgressCount: 1, revision: 1 }, roster: roster([]) }));
  assert.equal(unassigned.matched.includes('moss.state.board.missing-runner'), true);
  const runningWithUnassignedHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const runningWithUnassigned = await systemTick(runningWithUnassignedHarness, 'team-u-run', timerProjection({ timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 1, unassignedInProgressCount: 1, revision: 1 }, roster: roster([{ ...missingRunnerMember, running: true }]) }));
  assert.equal(runningWithUnassigned.matched.includes('moss.state.board.missing-runner'), false);
  const rosterUnavailableHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const rosterUnavailable = await systemTick(rosterUnavailableHarness, 'team-u-unavail', timerProjection({ timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 1, unassignedInProgressCount: 0, revision: 1 }, roster: roster([missingRunnerMember], false) }));
  assert.equal(rosterUnavailable.matched.includes('moss.state.board.missing-runner'), false);
  const allRunningHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const allRunning = await systemTick(allRunningHarness, 'team-ok', timerProjection({ timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 1, unassignedInProgressCount: 0, revision: 1 }, roster: roster([{ ...missingRunnerMember, running: true }]) }));
  assert.equal(allRunning.matched.includes('moss.state.board.missing-runner'), false);
  const boundaryHarness = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const boundary = await systemTick(boundaryHarness, 'team-zero', timerProjection({ timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1 }, roster: roster([missingRunnerMember]) }));
  assert.equal(boundary.matched.includes('moss.state.board.missing-runner'), false);
  const boardDisabled = await createHarness({ ruleSet: getBuiltinRuleSet(), config: configFor([{ ruleId: 'moss.state.board.missing-runner', enabled: false }], 12), now: () => NOW }).send({ trigger: 'timer/tick', scope: systemScope('team-dis'), payload: { tickId: 'tick-dis' }, projection: boardProjection });
  assert.equal(boardDisabled.matched.includes('moss.state.board.missing-runner'), false);
});

test('builtin safety: safe key variables, no sensitive template fields, strict override validation and tri-state missing roster fields', async () => {
  const builtin = getBuiltinRuleSet();
  const allowedTemplateVars = new Set([
    'rule.ruleId', 'rule.ruleVersion', 'scope.teamId', 'scope.roleScope', 'scope.rootSessionId', 'scope.parentSessionId',
    'scope.sessionId', 'scope.agentId', 'scope.memberId', 'scope.turnId', 'scope.turnRevision',
    'request.requestId', 'request.eventId', 'action.actionId', 'action.type', 'action.version',
    'projection.timer.revision', 'projection.member.membershipRevision', 'projection.context.contextRevision', 'projection.context.compactionGeneration',
    'projection.coop.eventKind', 'projection.coop.turnId',
  ]);
  const varsOf = (template) => [...template.matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1].trim());
  const keyTemplates = [];
  const actionFieldRefs = [];
  const collectFields = (value) => {
    if (Array.isArray(value)) { value.forEach(collectFields); return; }
    if (!value || typeof value !== 'object') return;
    if (typeof value.$field === 'string') actionFieldRefs.push(value.$field);
    if (value.$map?.table) actionFieldRefs.push(value.$map.table);
    Object.values(value).forEach(collectFields);
  };
  for (const rule of builtin.rules) {
    if (rule.cooldown?.key) keyTemplates.push(['cooldown', rule.ruleId, rule.cooldown.key]);
    if (rule.dedupe?.key) keyTemplates.push(['dedupe', rule.ruleId, rule.dedupe.key]);
    for (const action of rule.actions) {
      keyTemplates.push(['idempotency', rule.ruleId, action.idempotencyKey]);
      collectFields(action.params);
    }
  }
  assert.equal(keyTemplates.length > 20, true);
  for (const [kind, ruleId, template] of keyTemplates) {
    for (const name of varsOf(template)) assert.equal(allowedTemplateVars.has(name), true, kind + ' ' + ruleId + ' uses ' + name);
    assert.equal(/toolCall|payload|prompt|attachments|path|args|secret|token/i.test(template), false, kind + ' ' + ruleId + ' ' + template);
  }
  const sensitiveField = /(^|\.)(prompt|body|content|text|secret|token|password|authorization|cookie|args|result|message|summary|raw|preview)(\.|$)/i;
  for (const field of actionFieldRefs) {
    assert.equal(/^(projection|scope|rule\.params)\./.test(field), true, field);
    assert.equal(sensitiveField.test(field), false, field);
  }
  assert.equal(actionFieldRefs.includes('projection.attachments.unattachedPaths'), true);

  for (const params of [
    { minToolResultCount: '1' },
    { keepTurnsByRole: 7 },
    { keepTurnsByRole: { leader: 25, developer: 'x', analyst: 8, reviewer: 8 } },
  ]) {
    assert.throws(() => compileRuleSet(getBuiltinRuleSet(), { config: configFor([{ ruleId: 'moss.context.prune.by-role', params }], 13) }), /override|parameter|RULE_COMPILE_ERROR/i);
  }

  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const incompleteIdle = { memberId: 'm-idle-incomplete', sessionId: 's-incomplete', agentId: 'a-incomplete', roleScope: 'developer', readyToRest: false };
  const idleMissing = await systemTick(h, 'team-missing-idle', timerProjection({ roster: { members: [incompleteIdle] } }));
  assert.equal(idleMissing.outcome, 'continue');
  assert.equal(idleMissing.matched.includes('moss.state.member.idle-running'), false);
  assert.equal(idleMissing.actions.length, 0);
  assert.equal(h.engine.portHost.portLog.length, 0);
  const missingRunnerIncomplete = await systemTick(h, 'team-missing-runner', timerProjection({
    timer: { exists: true, desired: 'active', revision: 1 },
    board: { actionableCount: 0, inProgressCount: 1, unassignedInProgressCount: 0, revision: 1 },
    roster: { members: [incompleteIdle] },
  }));
  assert.equal(missingRunnerIncomplete.outcome, 'continue');
  assert.equal(missingRunnerIncomplete.matched.includes('moss.state.board.missing-runner'), false);
  assert.equal(missingRunnerIncomplete.actions.length, 0);

  const leader = makeLeaderScope({ sessionId: 's-trace-leader', agentId: 'a-trace-leader' });
  const t = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const suggestion = await t.send({ trigger: 'turn/end', scope: leader, projection: leaderProjection({ turn: { repliedToMember: true, taskToolCalled: true, discussionToolCalled: true }, rest: { attachments: { unattachedPaths: ['docs/local-secret-notes.md'], attachedCount: 0 } } }) });
  assert.equal(suggestion.matched.includes('moss.experiment.attach.suggest-local-paths'), true);
  assert.equal(suggestion.actions[0].status, 'applied');
  assert.equal(JSON.stringify(suggestion.trace).includes('docs/local-secret-notes.md'), false);
  assert.equal(suggestion.actions[0].idempotencyKey.includes('docs/local-secret-notes.md'), false);
  assert.equal(t.engine.portHost.portLog[0].idempotencyKey.includes('docs/local-secret-notes.md'), false);
});
