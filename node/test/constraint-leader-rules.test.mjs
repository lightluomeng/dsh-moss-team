import test from 'node:test';
import assert from 'node:assert/strict';
import { createBuiltinRuleSet, getBuiltinRuleSet, BUILTIN_RULE_SET_REVISION } from '../constraint/builtins/first-batch.js';
import { compileRuleSet, canonicalRuleSetHash } from '../constraint/rule-set.js';
import { createConstraintEngine } from '../constraint/engine.js';
import { createConstraintHostDispatcher, createHostPortBindings } from '../constraint/host-adapter.js';
import { createDshHostPortBindings } from '../constraint/host-ports.js';
import { ConstraintProjectionTracker, createConstraintProjectionProvider, sanitizeProjectionSnapshot } from '../constraint/projection-tracker.js';
import { makeScope, makeLeaderScope, createHarness } from './support/constraint-fixtures.mjs';
import { systemScope } from '../constraint/scope.js';
import { attachHost } from '../adapter/host-plugin.js';
import os from 'node:os';
import path from 'node:path';

const NOW = 1766500000000;
const RULE_IDS = [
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

function configFor(overrides, configRevision = 7) {
  return { protocolVersion: '1.0', teamId: 'team-a', configRevision, ruleSetRevision: BUILTIN_RULE_SET_REVISION, overrides };
}

function timerProjection({ timer = { exists: false, desired: 'none', revision: 1 }, board = { actionableCount: 0, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1 }, roster = { available: true, members: [] } } = {}) {
  return { timer, board, roster };
}

function systemTick(h, teamId, projection, extra = {}) {
  const scope = makeLeaderScope({ teamId, sessionId: 's-tick-' + teamId, agentId: 'a-tick-' + teamId, rootSessionId: 's-tick-' + teamId });
  const { supports, ...rest } = extra;
  return h.send({ trigger: 'turn/end', scope, payload: {}, projection, ...(supports ? { supports } : {}), ...rest });
}

function leaderProjection(overrides = {}) {
  const turn = { turnId: 1, roleAtStart: 'leader', receivedMemberMessages: 0, repliedToMember: true, boardChanged: false, toolCallCount: 1, taskToolCalled: true, discussionToolCalled: true, ...(overrides.turn ?? {}) };
  return { turn, board: { actionableCount: 1, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1, ...(overrides.board ?? {}) }, ...overrides.rest };
}

function leaderBinding(sessionId = 's-leader', agentId = 'a-leader') {
  return { managed: true, teamId: 'team-a', role: 'leader', roleScope: 'leader', sessionId, agentId, memberId: 'm-leader', rootSessionId: sessionId };
}

function makeDispatcher({ tracker, snapshotProvider, mode = 'enforce', prompt = undefined } = {}) {
  const reminders = [];
  const portBindings = createHostPortBindings({
    promptInject: async ({ params, request }) => {
      reminders.push({ params: structuredClone(params), scope: { ...request.scope } });
      return { status: 'applied', result: { delivered: true } };
    },
    notify: async ({ params }) => ({ status: 'applied', result: { delivered: true, templateId: params.templateId } }),
  });
  const dispatcher = createConstraintHostDispatcher({
    ruleSet: getBuiltinRuleSet(),
    constraints: { enabled: true, mode },
    authorityProvider: async () => ({ authoritySeq: 9, leaderEpoch: 3, leaderMode: 'normal', policyRevision: 'policy-r9' }),
    projectionProvider: createConstraintProjectionProvider({ tracker, snapshotProvider }),
    portBindings,
    now: () => NOW,
  });
  return { dispatcher, reminders };
}

test('user rules 1-2 timer sync reminder: turn/end mismatch prompts leader to dmt_sync_team_timer, with cooldown, negatives, missing fields, shadow and disable', async () => {
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const leader = makeLeaderScope({ sessionId: 's-timer-sync', agentId: 'a-timer-sync', rootSessionId: 's-timer-sync' });
  const mismatchStop = () => leaderProjection({ board: { actionableCount: 0, inProgressCount: 0 }, rest: { timerSync: { outOfSync: true } } });
  const stopped = await h.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW + 1000, projection: mismatchStop() });
  assert.deepEqual(stopped.matched, ['moss.attention.leader.timer-sync']);
  assert.equal(stopped.actions[0].type, 'moss.prompt.inject');
  assert.equal(stopped.actions[0].params.messageTemplateId, 'constraint.leader.timer-sync.v1');
  assert.equal(stopped.actions[0].params.reasonCode, 'LEADER_TIMER_SYNC');
  assert.deepEqual(stopped.actions[0].params.params, { actionableCount: 0, inProgressCount: 0 });
  const replay = await h.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW + 2000, projection: mismatchStop() });
  assert.equal(replay.skipped.some((item) => item.ruleId === 'moss.attention.leader.timer-sync' && item.reason === 'suppressed_cooldown'), true);
  const start = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-timer-start', agentId: 'a-timer-start', rootSessionId: 's-timer-start' }, occurredAtMs: NOW + 1000, projection: leaderProjection({ board: { actionableCount: 3, inProgressCount: 0 }, rest: { timerSync: { outOfSync: true } } }) });
  assert.deepEqual(start.matched, ['moss.attention.leader.timer-sync']);
  assert.deepEqual(start.actions[0].params.params, { actionableCount: 3, inProgressCount: 0 });
  for (const [index, projection] of [
    leaderProjection({ board: { actionableCount: 1, inProgressCount: 0 }, rest: { timerSync: { outOfSync: false } } }),
    leaderProjection({ board: { actionableCount: 0, inProgressCount: 0 }, rest: { timerSync: { outOfSync: false } } }),
    leaderProjection({ board: { actionableCount: 0, inProgressCount: 1 }, rest: { timerSync: { outOfSync: false } } }),
  ].entries()) {
    const negative = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-timer-neg-' + index, agentId: 'a-timer-neg-' + index, rootSessionId: 's-timer-neg-' + index }, occurredAtMs: NOW + 1000 + index, projection });
    assert.equal(negative.matched.includes('moss.attention.leader.timer-sync'), false);
  }
  const missing = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-timer-missing', agentId: 'a-timer-missing', rootSessionId: 's-timer-missing' }, occurredAtMs: NOW + 1000, projection: leaderProjection({ board: {}, rest: {} }) });
  assert.equal(missing.skipped.some((item) => item.ruleId === 'moss.attention.leader.timer-sync' && item.reason === 'not_evaluated'), true);
  const shadowH = createHarness({ ruleSet: getBuiltinRuleSet(), config: configFor([{ ruleId: 'moss.attention.leader.timer-sync', shadow: true }]), now: () => NOW });
  const shadow = await shadowH.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW + 1000, projection: mismatchStop() });
  assert.equal(shadow.trace.rules.find((rule) => rule.ruleId === 'moss.attention.leader.timer-sync').status, 'shadow_matched');
  const disabledH = createHarness({ ruleSet: getBuiltinRuleSet(), config: configFor([{ ruleId: 'moss.attention.leader.timer-sync', enabled: false }], 8), now: () => NOW });
  const disabled = await disabledH.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW + 1000, projection: mismatchStop() });
  assert.equal(disabled.skipped.some((item) => item.ruleId === 'moss.attention.leader.timer-sync' && item.reason === 'disabled'), true);
});
test('user rules 3-4 running members claim work and zero-running board maintenance: global conditions, roster availability, missing/disabled/degraded paths', async () => {
  const running = { memberId: 'm1', sessionId: 's1', agentId: 'a1', roleScope: 'developer', running: true, hasInProgressTask: false, readyToRest: false };
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const idle = await systemTick(h, 'team-a', timerProjection({ roster: { available: true, members: [running] } }));
  assert.deepEqual(idle.matched, ['moss.state.member.idle-running']);
  assert.equal(idle.actions[0].actionId, 'notify-leader');
  assert.equal(idle.actions[0].params.target.kind, 'leader');
  assert.equal(idle.actions[0].params.target.id, 'team-a');
  assert.equal(idle.actions[0].params.templateId, 'constraint.member.idle-running.v1');
  const staleFlag = await systemTick(createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW }), 'team-stale', timerProjection({ roster: { available: true, members: [{ ...running, hasInProgressTask: true }] } }));
  assert.equal(staleFlag.matched.includes('moss.state.member.idle-running'), true);
  for (const [roster, inProgress] of [
    [{ available: true, members: [] }, 0],
    [{ available: true, members: [{ ...running, running: false }] }, 0],
    [{ available: true, members: [running] }, 1],
    [{ available: false, members: [running] }, 0],
  ]) {
    const result = await systemTick(createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW }), 'team-neg-' + Math.random().toString(16).slice(2), timerProjection({ roster, board: { actionableCount: 0, inProgressCount: inProgress, unassignedInProgressCount: 0, revision: 1 } }));
    assert.equal(result.matched.includes('moss.state.member.idle-running'), false);
  }
  const missingRoster = await systemTick(createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW }), 'team-missing', { timer: { exists: false, desired: 'none', revision: 1 }, board: { actionableCount: 0, inProgressCount: 0, revision: 1 } });
  assert.equal(missingRoster.skipped.some((item) => item.ruleId === 'moss.state.member.idle-running' && item.reason === 'not_evaluated'), true);

  const mh = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const missingRunnerProjection = timerProjection({ timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 1, unassignedInProgressCount: 0, revision: 1 }, roster: { available: true, members: [{ ...running, running: false }] } });
  const missingRunner = await systemTick(mh, 'team-m', missingRunnerProjection);
  assert.deepEqual(missingRunner.matched, ['moss.state.board.missing-runner']);
  assert.equal(missingRunner.actions[0].type, 'moss.notify.send');
  assert.equal(missingRunner.actions[0].params.params.inProgressCount, 1);
  const missingRunnerCooldown = await systemTick(mh, 'team-m', missingRunnerProjection, { occurredAtMs: NOW + 30000 });
  assert.equal(missingRunnerCooldown.skipped.some((item) => item.ruleId === 'moss.state.board.missing-runner' && item.reason === 'suppressed_cooldown'), true);
  await systemTick(mh, 'team-m', missingRunnerProjection, { occurredAtMs: NOW + 60000 });
  assert.equal(mh.engine.portHost.store.notifications.filter((n) => n.teamId === 'team-m').length, 2);
  for (const [roster, inProgress] of [
    [{ available: true, members: [{ ...running, running: true }] }, 1],
    [{ available: false, members: [] }, 1],
    [{ available: true, members: [] }, 0],
  ]) {
    const result = await systemTick(createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW }), 'team-mneg-' + Math.random().toString(16).slice(2), timerProjection({ timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: inProgress, unassignedInProgressCount: 1, revision: 1 }, roster }));
    assert.equal(result.matched.includes('moss.state.board.missing-runner'), false);
  }
  const missingAvailable = await systemTick(createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW }), 'team-mnoavail', timerProjection({ timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 1, revision: 1 }, roster: { members: [] } }));
  assert.equal(missingAvailable.skipped.some((item) => item.ruleId === 'moss.state.board.missing-runner' && item.reason === 'not_evaluated'), true);
  const disabled = createHarness({ ruleSet: getBuiltinRuleSet(), config: configFor([{ ruleId: 'moss.state.board.missing-runner', enabled: false }], 12), now: () => NOW });
  const skipped = await systemTick(disabled, 'team-dis', missingRunnerProjection);
  assert.equal(skipped.skipped.some((item) => item.ruleId === 'moss.state.board.missing-runner' && item.reason === 'disabled'), true);
  const noCap = await systemTick(createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW }), 'team-nocap', missingRunnerProjection, { supports: [{ type: 'moss.timer.sync', version: 1 }] });
  assert.equal(noCap.skipped.some((item) => item.ruleId === 'moss.state.board.missing-runner' && item.reason === 'capability_unavailable'), true);
  const failing = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW, faults: { 'moss.notify.send': ['fail', 'fail'] } });
  const failed = await systemTick(failing, 'team-fail', missingRunnerProjection);
  assert.equal(failed.actions[0].status, 'failed');
  assert.equal(failing.engine.portHost.store.notifications.length, 0);
});

test('user rule 5 board attention: task read tools satisfy taskToolCalled (no write required), unread still reminds, cooldown/replay/shadow/dry-run/privacy', async () => {
  const tracker = new ConstraintProjectionTracker();
  const snapshot = () => ({ board: { actionableCount: 2, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1 } });
  const { dispatcher, reminders } = makeDispatcher({ tracker, snapshotProvider: snapshot });
  const binding = leaderBinding();
  tracker.noteTurnStart('s-leader');
  await dispatcher.observe({ trigger: 'turn/start', sessionId: 's-leader', binding });
  const unread = await dispatcher.observe({ trigger: 'turn/end', sessionId: 's-leader', binding });
  assert.equal(unread.result.outcome, 'prompt');
  assert.equal(unread.result.matched.includes('moss.attention.leader.board-unread'), true);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].params.messageTemplateId, 'constraint.leader.board-unread.v1');
  assert.equal(reminders[0].params.params.actionableCount, 2);

  for (const toolName of ['dmt_list', 'dmt_summary', 'dmt_detail', 'dmt_tree', 'dmt_events', 'dmt_archivable', 'dmt_export', 'dmt_change']) {
    tracker.noteTurnStart('s-leader');
    await dispatcher.observe({ trigger: 'turn/start', sessionId: 's-leader', binding });
    assert.equal(tracker.noteToolCall('s-leader', toolName, { callId: 'c-' + toolName }), true);
    const readResult = await dispatcher.observe({ trigger: 'turn/end', sessionId: 's-leader', binding });
    assert.equal(readResult.result.matched.includes('moss.attention.leader.board-unread'), false, toolName + ' must count as task tool call');
  }
  tracker.noteTurnStart('s-leader');
  await dispatcher.observe({ trigger: 'turn/start', sessionId: 's-leader', binding });
  tracker.noteToolCall('s-leader', 'dmt_discussion_read', { callId: 'c-disc' });
  tracker.noteToolCall('s-leader', 'send_message', { callId: 'c-send' });
  const noTaskTool = await dispatcher.observe({ trigger: 'turn/end', sessionId: 's-leader', binding });
  assert.equal(noTaskTool.result.skipped.some((item) => item.ruleId === 'moss.attention.leader.board-unread' && item.reason === 'suppressed_cooldown'), true);
  const rawArgs = { prompt: 'RAW_PROMPT_SECRET', body: 'RAW_BODY_SECRET', token: 'RAW_TOKEN_SECRET' };
  tracker.noteTurnStart('s-leader');
  tracker.noteToolCall('s-leader', 'dmt_list', { callId: 'c-priv' });
  const dumped = JSON.stringify(tracker.snapshot()) + JSON.stringify(dispatcher.diagnostics());
  assert.equal(dumped.includes('RAW_PROMPT_SECRET') || dumped.includes('RAW_BODY_SECRET') || dumped.includes('RAW_TOKEN_SECRET'), false);
  void rawArgs;

  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const leader = makeLeaderScope({ sessionId: 's-leader-h', agentId: 'a-leader-h' });
  const project = leaderProjection({ turn: { taskToolCalled: false, discussionToolCalled: true }, board: { actionableCount: 1 } });
  const request = h.nextRequest({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW, projection: project });
  const first = await h.engine.evaluate(request);
  assert.equal(first.matched.includes('moss.attention.leader.board-unread'), true);
  const replay = await h.engine.evaluate(request);
  assert.equal(replay.replayed, true);
  assert.equal(h.engine.portHost.store.reminders.length, 1);
  assert.equal(h.engine.portHost.store.reminders[0].params.actionableCount, 1);
  const suppressed = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 2 }, occurredAtMs: NOW + 30000, projection: project });
  assert.equal(suppressed.skipped.some((item) => item.ruleId === 'moss.attention.leader.board-unread' && item.reason === 'suppressed_cooldown'), true);
  const boundary = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 3 }, occurredAtMs: NOW + 120000, projection: project });
  assert.equal(boundary.matched.includes('moss.attention.leader.board-unread'), true);
  const missing = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 4 }, occurredAtMs: NOW + 130000, projection: { turn: { receivedMemberMessages: 0 }, board: { actionableCount: 2, inProgressCount: 0, revision: 1 } } });
  assert.equal(missing.skipped.some((item) => item.ruleId === 'moss.attention.leader.board-unread' && item.reason === 'not_evaluated'), true);
  const dry = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 5 }, occurredAtMs: NOW + 300000, projection: project, options: { dryRun: true } });
  assert.equal(dry.actions.find((a) => a.ruleId === 'moss.attention.leader.board-unread').status, 'planned');
});

test('user rule 6 discussion attention: read/write tools satisfy discussionToolCalled; all-answered awaiting-leader boundaries; replay/cooldown', async () => {
  const tracker = new ConstraintProjectionTracker();
  const snapshot = { discussion: { available: true, hasActiveRound: true, roundRevision: 7, total: 3, pending: 0, awaitingLeader: 2 } };
  const { dispatcher, reminders } = makeDispatcher({ tracker, snapshotProvider: () => snapshot });
  const binding = leaderBinding();
  tracker.noteTurnStart('s-leader');
  await dispatcher.observe({ trigger: 'turn/start', sessionId: 's-leader', binding });
  const unread = await dispatcher.observe({ trigger: 'turn/end', sessionId: 's-leader', binding });
  assert.equal(unread.result.matched.includes('moss.attention.leader.discussion-unread'), true);
  assert.equal(reminders.some((r) => r.params.reasonCode === 'LEADER_DISCUSSION_UNREAD'), true);
  for (const tool of ['dmt_discussion_read', 'dmt_discussion_write']) {
    tracker.noteTurnStart('s-leader');
    await dispatcher.observe({ trigger: 'turn/start', sessionId: 's-leader', binding });
    tracker.noteToolCall('s-leader', tool, { callId: 'c-' + tool });
    assert.equal(tracker.get('s-leader').discussionToolCalled, true);
    assert.equal(tracker.get('s-leader').taskToolCalled, false);
    const result = await dispatcher.observe({ trigger: 'turn/end', sessionId: 's-leader', binding });
    assert.equal(result.result.matched.includes('moss.attention.leader.discussion-unread'), false);
  }
  const leader = makeLeaderScope({ sessionId: 's-disc', agentId: 'a-disc' });
  for (const [discussion, expected] of [
    [{ available: true, hasActiveRound: true, roundRevision: 1, total: 1, pending: 0, awaitingLeader: 1, discussionToolCalled: false }, true],
    [{ available: true, hasActiveRound: true, roundRevision: 1, total: 1, pending: 1, awaitingLeader: 0, discussionToolCalled: false }, false],
    [{ available: true, hasActiveRound: true, roundRevision: 1, total: 1, pending: 0, awaitingLeader: 0, discussionToolCalled: false }, false],
    [{ available: true, hasActiveRound: true, roundRevision: 1, total: 0, pending: 0, awaitingLeader: 1, discussionToolCalled: false }, false],
    [{ available: true, hasActiveRound: false, roundRevision: 1, total: 1, pending: 0, awaitingLeader: 1, discussionToolCalled: false }, false],
    [{ available: false, hasActiveRound: true, roundRevision: 1, total: 1, pending: 0, awaitingLeader: 1, discussionToolCalled: false }, false],
    [{ available: true, hasActiveRound: true, roundRevision: 1, total: 1, pending: 0, awaitingLeader: 1, discussionToolCalled: true }, false],
  ]) {
    const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
    const result = await h.send({ trigger: 'turn/end', scope: leader, projection: leaderProjection({ turn: { discussionToolCalled: discussion.discussionToolCalled, repliedToMember: true }, rest: { discussion } }) });
    assert.equal(result.matched.includes('moss.attention.leader.discussion-unread'), expected);
  }
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const project = leaderProjection({ turn: { discussionToolCalled: false, repliedToMember: true }, rest: { discussion: { available: true, hasActiveRound: true, roundRevision: 2, total: 2, pending: 0, awaitingLeader: 1 } } });
  const req = h.nextRequest({ trigger: 'turn/end', scope: leader, projection: project });
  await h.engine.evaluate(req);
  const replay = await h.engine.evaluate(req);
  assert.equal(replay.replayed, true);
  assert.equal(h.engine.portHost.store.reminders.length, 1);
  const missing = await h.send({ trigger: 'turn/end', scope: leader, projection: leaderProjection({ turn: { discussionToolCalled: false }, rest: { discussion: { available: true, hasActiveRound: true, total: 1, awaitingLeader: 1 } } }) });
  assert.equal(missing.skipped.some((item) => item.ruleId === 'moss.attention.leader.discussion-unread' && item.reason === 'not_evaluated'), true);
});

test('user rule 7 cooperative non-user decision attention: actor/target role table, coop/event filters, dedupe/idempotency, failure no state', async () => {
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const leader = makeLeaderScope({ sessionId: 's-coop', agentId: 'a-coop' });
  const make = (coop, overrides = {}) => leaderProjection({ turn: { repliedToMember: true, taskToolCalled: true, discussionToolCalled: true, ...(overrides.turn ?? {}) }, rest: { coop } });
  for (const [coop, expected] of [
    [{ enabled: true, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 1 }, true],
    [{ enabled: true, eventKind: 'task-accept', actorRole: 'developer', targetRole: 'user', turnId: 1 }, true],
    [{ enabled: true, eventKind: 'task-submit', actorRole: 'leader', targetRole: 'developer', turnId: 1 }, true],
    [{ enabled: true, eventKind: 'task-submit', actorRole: 'leader', targetRole: 'user', turnId: 1 }, false],
    [{ enabled: true, eventKind: 'task-accept', actorRole: 'user', targetRole: 'user', turnId: 1 }, false],
    [{ enabled: false, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 1 }, false],
    [{ enabled: true, eventKind: 'none', actorRole: 'leader', targetRole: 'developer', turnId: 1 }, false],
  ]) {
    const result = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-coop-' + Math.random().toString(16).slice(2) }, projection: make(coop) });
    assert.equal(result.matched.includes('moss.attention.coop.nonuser-decision'), expected, JSON.stringify(coop));
  }
  const positive = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-coop-pos' }, projection: make({ enabled: true, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 5 }) });
  assert.equal(positive.matched.includes('moss.attention.coop.nonuser-decision'), true);
  const replayCount = h.engine.portHost.store.reminders.length;
  const dedupe = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-coop-pos', turnId: 2 }, projection: make({ enabled: true, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 5 }) });
  assert.equal(dedupe.skipped.some((item) => item.ruleId === 'moss.attention.coop.nonuser-decision' && item.reason === 'suppressed_dedupe'), true);
  assert.equal(h.engine.portHost.store.reminders.length, replayCount);
  const nonLeader = await h.send({ trigger: 'turn/end', scope: makeScope({ roleScope: 'developer', sessionId: 's-dev-coop2', agentId: 'a-dev-coop2' }), projection: make({ enabled: true, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 5 }) });
  assert.equal(nonLeader.matched.includes('moss.attention.coop.nonuser-decision'), false);
  const missing = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-coop-miss' }, projection: make({ enabled: true, eventKind: 'task-accept', targetRole: 'leader', turnId: 1 }) });
  assert.equal(missing.skipped.some((item) => item.ruleId === 'moss.attention.coop.nonuser-decision' && item.reason === 'not_evaluated'), true);
  const failing = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW, faults: { 'moss.prompt.inject': ['fail', 'fail'] } });
  const failed = await failing.send({ trigger: 'turn/end', scope: leader, projection: make({ enabled: true, eventKind: 'task-submit', actorRole: 'leader', targetRole: 'developer', turnId: 7 }) });
  assert.equal(failed.actions[0].status, 'failed');
  assert.equal(failing.engine.portHost.store.reminders.length, 0);
});

test('user rule 9 experimental local-path attach suggestion: advisory only, required typed path reaches port, no path/raw leak in trace/evidence', async () => {
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const leader = makeLeaderScope({ sessionId: 's-attach', agentId: 'a-attach' });
  const secretPath = 'workspace-only/docs/private-plan.md';
  const result = await h.send({ trigger: 'turn/end', scope: leader, projection: leaderProjection({ rest: { attachments: { attachedCount: 1, unattachedPaths: [secretPath] } } }) });
  assert.equal(result.outcome, 'warn');
  assert.deepEqual(result.matched, ['moss.experiment.attach.suggest-local-paths']);
  assert.equal(result.actions[0].type, 'moss.attach.suggestPaths');
  assert.equal(result.actions[0].status, 'applied');
  assert.equal(result.actions[0].params.advisory, true);
  assert.equal(result.actions[0].params.paths, undefined, 'raw local paths must not be kept in action params or durable receipts');
  assert.equal(JSON.stringify(result.actions).includes(secretPath), false);
  assert.deepEqual(result.actions[0].params.evidence, {});
  assert.equal(JSON.stringify(result.trace).includes(secretPath), false);
  assert.equal(h.engine.portHost.store.attachmentSuggestions.length, 1);
  assert.equal(h.engine.portHost.store.restrictions.length, 0);
  const missing = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-attach-miss' }, projection: leaderProjection({ rest: { attachments: {} } }) });
  assert.equal(missing.skipped.some((item) => item.ruleId === 'moss.experiment.attach.suggest-local-paths' && item.reason === 'not_evaluated'), true);
  const dev = await h.send({ trigger: 'turn/end', scope: makeScope({ roleScope: 'developer', sessionId: 's-attach-dev', agentId: 'a-attach-dev' }), projection: leaderProjection({ rest: { attachments: { unattachedPaths: [secretPath] } } }) });
  assert.equal(dev.matched.includes('moss.experiment.attach.suggest-local-paths'), false);
  const noCap = await h.send({ trigger: 'turn/end', scope: { ...leader, sessionId: 's-attach-nocap' }, projection: leaderProjection({ rest: { attachments: { unattachedPaths: [secretPath] } } }), supports: [] });
  assert.equal(noCap.skipped.some((item) => item.ruleId === 'moss.experiment.attach.suggest-local-paths' && item.reason === 'capability_unavailable'), true);
  const calls = [];
  const bindings = createDshHostPortBindings({ hostServices: { suggestAttachPaths: async (args) => { calls.push(args); return { status: 'applied', result: { suggested: args.paths.length } }; } } });
  assert.equal(bindings.has('moss.attach.suggestPaths'), true);
  const port = await bindings.get('moss.attach.suggestPaths').execute({ type: 'moss.attach.suggestPaths', version: 1, params: { paths: [secretPath], evidence: {}, advisory: true }, request: { scope: { teamId: 'team-a', roleScope: 'leader', sessionId: 's-attach', agentId: 'a-attach' } }, action: { actionId: 'suggest-paths' }, idempotencyKey: 'k', receiptId: 'r', nowMs: NOW });
  assert.equal(port.status, 'applied');
  assert.equal(calls[0].advisory, true);
  assert.deepEqual(calls[0].paths, [secretPath]);
  const notifyCalls = [];
  const withNotify = createDshHostPortBindings({ hostServices: { notify: async (args) => { notifyCalls.push(args); return { status: 'applied', result: { delivered: true } }; } } });
  assert.equal(withNotify.has('moss.notify.send'), true);
  await withNotify.get('moss.notify.send').execute({ type: 'moss.notify.send', version: 1, params: { target: { kind: 'panel', id: 'team-a' }, templateId: 'constraint.board.maintain.v1', reasonCode: 'INPROGRESS_WITHOUT_RUNNING_MEMBER', params: { inProgressCount: 1 } }, request: { scope: makeScope({ teamId: 'team-a', roleScope: 'system', sessionId: 'sys', agentId: 'sys', memberId: 'sys' }) }, idempotencyKey: 'notify-k', nowMs: NOW });
  assert.equal(notifyCalls.length, 1);
  assert.equal(notifyCalls[0].templateId, 'constraint.board.maintain.v1');
  assert.equal(notifyCalls[0].params.inProgressCount, 1);
});

test('user rule 10 unanswered member message: message-id dedupe, replied/boardChanged success semantics, source-independent turn/end, replay/cooldown', async () => {
  const tracker = new ConstraintProjectionTracker();
  const snapshot = { board: { actionableCount: 1, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1 } };
  const { dispatcher, reminders } = makeDispatcher({ tracker, snapshotProvider: () => snapshot });
  const binding1 = leaderBinding('s-un1', 'a-un1');
  tracker.noteTurnStart('s-un1');
  tracker.noteToolCall('s-un1', 'dmt_summary', { callId: 'summary-ok' });
  tracker.noteToolResult('s-un1', 'dmt_summary', { callId: 'summary-ok', success: true });
  tracker.noteMemberMessage('s-un1', { messageId: 'msg-1' });
  tracker.noteMemberMessage('s-un1', { messageId: 'msg-1' });
  tracker.noteMemberMessage('s-un1', { messageId: 'msg-2' });
  assert.equal(tracker.get('s-un1').receivedMemberMessages, 2);
  await dispatcher.observe({ trigger: 'turn/start', sessionId: 's-un1', binding: binding1 });
  const unanswered = await dispatcher.observe({ trigger: 'turn/end', sessionId: 's-un1', binding: binding1 });
  assert.equal(unanswered.result.outcome, 'warn');
  assert.equal(unanswered.result.matched.includes('moss.attention.leader.unanswered-member'), true);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].params.params.receivedMemberMessages, 2);

  const binding2 = leaderBinding('s-un2', 'a-un2');
  tracker.noteTurnStart('s-un2');
  await dispatcher.observe({ trigger: 'turn/start', sessionId: 's-un2', binding: binding2 });
  tracker.noteMemberMessage('s-un2', { messageId: 'msg-3' });
  assert.equal(tracker.noteToolCall('s-un2', 'send_message', { callId: 'send-ok' }), true);
  assert.equal(tracker.noteToolResult('s-un2', 'send_message', { callId: 'send-ok', success: true }), true);
  assert.equal(tracker.get('s-un2').repliedToMember, true);
  const repliedResult = await dispatcher.observe({ trigger: 'turn/end', sessionId: 's-un2', binding: binding2 });
  assert.equal(repliedResult.result.matched.includes('moss.attention.leader.unanswered-member'), false);

  const binding3 = leaderBinding('s-un3', 'a-un3');
  tracker.noteTurnStart('s-un3');
  await dispatcher.observe({ trigger: 'turn/start', sessionId: 's-un3', binding: binding3 });
  tracker.noteMemberMessage('s-un3', { messageId: 'msg-4' });
  tracker.noteToolCall('s-un3', 'dmt_change', { callId: 'chg-fail' });
  assert.equal(tracker.noteToolResult('s-un3', 'dmt_change', { callId: 'chg-fail', success: false }), false);
  assert.equal(tracker.get('s-un3').boardChanged, false);
  const stillUnanswered = await dispatcher.observe({ trigger: 'turn/end', sessionId: 's-un3', binding: binding3 });
  assert.equal(stillUnanswered.result.matched.includes('moss.attention.leader.unanswered-member'), true);

  const binding4 = leaderBinding('s-un4', 'a-un4');
  tracker.noteTurnStart('s-un4');
  await dispatcher.observe({ trigger: 'turn/start', sessionId: 's-un4', binding: binding4 });
  tracker.noteMemberMessage('s-un4', { messageId: 'msg-5' });
  tracker.noteToolCall('s-un4', 'dmt_comment', { callId: 'cmt-ok' });
  assert.equal(tracker.noteToolResult('s-un4', 'dmt_comment', { callId: 'cmt-ok', success: true }), true);
  const changed = await dispatcher.observe({ trigger: 'turn/end', sessionId: 's-un4', binding: binding4 });
  assert.equal(changed.result.matched.includes('moss.attention.leader.unanswered-member'), false);

  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const leader = makeLeaderScope({ sessionId: 's-unans', agentId: 'a-unans' });
  const project = leaderProjection({ turn: { receivedMemberMessages: 2, repliedToMember: false, boardChanged: false, repliedToMember: false } });
  const req = h.nextRequest({ trigger: 'turn/end', scope: leader, projection: project });
  await h.engine.evaluate(req);
  const replay = await h.engine.evaluate(req);
  assert.equal(replay.replayed, true);
  assert.equal(h.engine.portHost.store.reminders.length, 1);
  const cooldown = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 2 }, occurredAtMs: NOW + 30000, projection: project });
  assert.equal(cooldown.skipped.some((item) => item.ruleId === 'moss.attention.leader.unanswered-member' && item.reason === 'suppressed_cooldown'), true);
  const missing = await h.send({ trigger: 'turn/end', scope: { ...leader, turnId: 3 }, occurredAtMs: NOW + 200000, projection: { turn: { receivedMemberMessages: 1, repliedToMember: false } } });
  assert.equal(missing.skipped.some((item) => item.ruleId === 'moss.attention.leader.unanswered-member' && item.reason === 'not_evaluated'), true);
});

test('user rule 11 ready-to-rest member: turn/start archive then clear ordering, failure keeps flag (no clear), degraded archive, missing/replay/disabled', async () => {
  const scope = makeScope({ roleScope: 'developer', sessionId: 's-rest', agentId: 'a-rest', memberId: 'm-rest' });
  const projection = { member: { readyToRest: true, running: false, hasInProgressTask: false, membershipRevision: 5 }, turn: { turnId: 1, roleAtStart: 'developer' } };
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const first = await h.send({ trigger: 'turn/start', scope, projection });
  assert.deepEqual(first.matched, ['moss.context.member.ready-to-rest-archive']);
  assert.deepEqual(first.actions.map((a) => a.type), ['moss.context.archive', 'moss.member.readyToRest']);
  assert.deepEqual(first.actions.map((a) => a.status), ['applied', 'applied']);
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-rest|a-rest|m-rest'], 1);
  assert.equal(h.engine.portHost.store.memberFlags['team-a|m-rest|s-rest|a-rest'], false);
  const req = h.nextRequest({ trigger: 'turn/start', scope, projection });
  const second = await h.engine.evaluate(req);
  assert.equal(second.matched.includes('moss.context.member.ready-to-rest-archive'), true);
  assert.deepEqual(second.actions.map((a) => a.status), ['replayed', 'replayed']);
  const replay = await h.engine.evaluate(req);
  assert.equal(replay.replayed, true);
  assert.equal(h.engine.portHost.store.archiveCounts['team-a|developer|s-rest|a-rest|m-rest'], 1);
  const cleared = await h.send({ trigger: 'turn/start', scope: { ...scope, turnId: 2 }, projection: { member: { readyToRest: false, membershipRevision: 6 }, turn: { turnId: 2, roleAtStart: 'developer' } } });
  assert.equal(cleared.matched.includes('moss.context.member.ready-to-rest-archive'), false);
  const negative = await h.send({ trigger: 'turn/start', scope: makeScope({ roleScope: 'developer', sessionId: 's-rest-no', agentId: 'a-rest-no', memberId: 'm-rest-no' }), projection: { member: { readyToRest: false, membershipRevision: 1 }, turn: { turnId: 1, roleAtStart: 'developer' } } });
  assert.equal(negative.matched.includes('moss.context.member.ready-to-rest-archive'), false);
  const missing = await h.send({ trigger: 'turn/start', scope: makeScope({ roleScope: 'developer', sessionId: 's-rest-miss', agentId: 'a-rest-miss', memberId: 'm-rest-miss' }), projection: { member: { running: false, membershipRevision: 1 }, turn: { turnId: 1, roleAtStart: 'developer' } } });
  assert.equal(missing.skipped.some((item) => item.ruleId === 'moss.context.member.ready-to-rest-archive' && item.reason === 'not_evaluated'), true);
  const disabled = createHarness({ ruleSet: getBuiltinRuleSet(), config: configFor([{ ruleId: 'moss.context.member.ready-to-rest-archive', enabled: false }], 9), now: () => NOW });
  const skipped = await disabled.send({ trigger: 'turn/start', scope, projection });
  assert.equal(skipped.skipped.some((item) => item.ruleId === 'moss.context.member.ready-to-rest-archive' && item.reason === 'disabled'), true);
  const failing = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW, faults: { 'moss.context.archive': ['fail', 'fail'] } });
  const failed = await failing.send({ trigger: 'turn/start', scope, projection });
  assert.equal(failed.actions[0].status, 'failed');
  assert.equal(failed.actions[1].status, 'skipped');
  assert.equal(failed.actions[1].reasonCode, 'prior_action_failed');
  assert.equal(failing.engine.portHost.store.memberFlags['team-a|m-rest|s-rest|a-rest'], undefined);
});

test('user rules 12-13 prune/compact by role: n-turn boundaries, defaults, overrides, missing/capability/dedupe/replay/failure no throttle', async () => {
  for (const [role, keep] of [['leader', 25], ['developer', 8], ['analyst', 8], ['reviewer', 8]]) {
    const scope = role === 'leader' ? makeLeaderScope({ sessionId: 's-ctx-' + role, agentId: 'a-ctx-' + role }) : makeScope({ roleScope: role, sessionId: 's-ctx-' + role, agentId: 'a-ctx-' + role, memberId: 'm-ctx-' + role });
    const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
    const atBoundary = await h.send({ trigger: 'context/prepare', scope, projection: { context: { toolResultCount: 0, oldestToolResultAgeTurns: keep, estimatedTokens: 1, tokenBudget: 200000, compactionGeneration: 0, totalTurns: keep, contextRevision: 1 } } });
    assert.equal(atBoundary.matched.includes('moss.context.compact.by-role'), false, role + ' at boundary');
    const beyond = await h.send({ trigger: 'context/prepare', scope: { ...scope, turnId: 2 }, projection: { context: { toolResultCount: 0, oldestToolResultAgeTurns: keep, estimatedTokens: 1, tokenBudget: 200000, compactionGeneration: 0, totalTurns: keep + 1, contextRevision: 2 } } });
    assert.equal(beyond.matched.includes('moss.context.compact.by-role'), true, role + ' beyond keepTurns with low token count');
    assert.equal(beyond.actions.find((a) => a.type === 'moss.context.compact').params.keepTurns, keep);
    const prune = await h.send({ trigger: 'context/prepare', scope: { ...scope, turnId: 3 }, projection: { context: { toolResultCount: 2, oldestToolResultAgeTurns: keep + 1, estimatedTokens: 1, tokenBudget: 200000, compactionGeneration: 0, totalTurns: keep, contextRevision: 3 } } });
    assert.equal(prune.matched.includes('moss.context.prune.by-role'), true, role + ' prune beyond role turns');
    assert.equal(prune.actions.find((a) => a.type === 'moss.context.pruneToolResults').params.keepTurns, keep);
    const pruneBoundary = await h.send({ trigger: 'context/prepare', scope: { ...scope, turnId: 4 }, projection: { context: { toolResultCount: 2, oldestToolResultAgeTurns: keep - 1, estimatedTokens: 1, tokenBudget: 200000, compactionGeneration: 0, totalTurns: keep, contextRevision: 4 } } });
    assert.equal(pruneBoundary.matched.includes('moss.context.prune.by-role'), false, role + ' prune at boundary');
  }
  const dev = makeScope({ roleScope: 'developer', sessionId: 's-ctx-ov', agentId: 'a-ctx-ov', memberId: 'm-ctx-ov' });
  const override = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW, config: configFor([{ ruleId: 'moss.context.compact.by-role', params: { thresholdTokensByRole: { leader: 100, developer: 5000, analyst: 100, reviewer: 100 }, keepTurnsByRole: { leader: 5, developer: 2, analyst: 5, reviewer: 5 } } }], 9) });
  const tokenSuppressed = await override.send({ trigger: 'context/prepare', scope: dev, projection: { context: { toolResultCount: 0, oldestToolResultAgeTurns: 2, estimatedTokens: 4999, tokenBudget: 200000, compactionGeneration: 0, totalTurns: 3, contextRevision: 1 } } });
  assert.equal(tokenSuppressed.matched.includes('moss.context.compact.by-role'), false);
  const tokenAllowed = await override.send({ trigger: 'context/prepare', scope: { ...dev, turnId: 2 }, projection: { context: { toolResultCount: 0, oldestToolResultAgeTurns: 2, estimatedTokens: 5000, tokenBudget: 200000, compactionGeneration: 0, totalTurns: 3, contextRevision: 2 } } });
  assert.equal(tokenAllowed.matched.includes('moss.context.compact.by-role'), true);
  assert.equal(tokenAllowed.actions.find((a) => a.type === 'moss.context.compact').params.keepTurns, 2);
  const h = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
  const missing = await h.send({ trigger: 'context/prepare', scope: dev, projection: { context: { toolResultCount: 0, estimatedTokens: 1, contextRevision: 1 } } });
  assert.equal(missing.skipped.some((item) => item.ruleId === 'moss.context.compact.by-role' && item.reason === 'not_evaluated'), true);
  const project = { context: { toolResultCount: 2, oldestToolResultAgeTurns: 9, estimatedTokens: 10, tokenBudget: 200000, compactionGeneration: 0, totalTurns: 9, contextRevision: 11 } };
  const req = h.nextRequest({ trigger: 'context/prepare', scope: dev, projection: project });
  await h.engine.evaluate(req);
  const replay = await h.engine.evaluate(req);
  assert.equal(replay.replayed, true);
  const dedupe = await h.send({ trigger: 'context/prepare', scope: { ...dev, turnId: 2 }, projection: project });
  assert.equal(dedupe.skipped.filter((item) => item.reason === 'suppressed_dedupe').length, 2);
  const noCap = await h.send({ trigger: 'context/prepare', scope: { ...dev, turnId: 3 }, projection: { ...project, context: { ...project.context, contextRevision: 12 } }, supports: [] });
  assert.equal(noCap.skipped.some((item) => item.ruleId === 'moss.context.compact.by-role' && item.reason === 'capability_unavailable'), true);
  const failing = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW, faults: { 'moss.context.compact': ['fail', 'fail'] } });
  const failed = await failing.send({ trigger: 'context/prepare', scope: dev, projection: project });
  assert.equal(failed.actions.find((a) => a.type === 'moss.context.compact').status, 'failed');
  assert.equal(failing.engine.portHost.store.compactions.length, 0);
  const retrySameRevision = await failing.send({ trigger: 'context/prepare', scope: dev, projection: project, occurredAtMs: NOW + 1000 });
  assert.equal(retrySameRevision.matched.includes('moss.context.compact.by-role'), true);
});

test('projection sanitizer/tracker: typed whitelist only, no raw prompt/body/args/path leak, bounds and per-session isolation', async () => {
  const raw = {
    board: { actionableCount: 2, inProgressCount: 1, revision: 3, prompt: 'RAW_PROMPT', body: 'RAW_BODY' },
    turn: { taskToolCalled: true, prompt: 'RAW', body: 'RAW', toolNames: ['dmt_list', 'bad name'], toolCategoryCounts: { 'task-read': 1, raw: 9 } },
    roster: { available: true, members: [{ memberId: 'm1', running: true, hasInProgressTask: false, roleScope: 'developer', session: 'RAW_SESSION' }] },
    attachments: { unattachedPaths: ['docs/a.md', 'x'.repeat(2000), 'b\0ad'], attachedCount: 1 },
    coop: { enabled: true, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 2, prompt: 'RAW' },
    history: { events: [{ seq: 1, atMs: NOW, turnId: 1, body: 'RAW_HISTORY_BODY', prompt: 'RAW_HISTORY_PROMPT' }], toolCalls: [{ seq: 1, atMs: NOW, turnId: 1, toolName: 'dmt_list', toolCategory: 'task-read', outcome: 'success', status: 'applied', args: { secret: 'RAW_HISTORY_ARGS' } }] },
    patrol: { want: true },
    rawPrompt: 'RAW_PROMPT',
  };
  const sanitized = sanitizeProjectionSnapshot(raw);
  const dumped = JSON.stringify(sanitized);
  assert.equal(dumped.includes('RAW_PROMPT') || dumped.includes('RAW_BODY') || dumped.includes('RAW_SESSION'), false);
  assert.equal(dumped.includes('RAW_HISTORY'), false);
  assert.deepEqual(sanitized.history.events, [{ seq: 1, atMs: NOW, turnId: 1 }]);
  assert.deepEqual(sanitized.history.toolCalls, [{ seq: 1, atMs: NOW, turnId: 1, toolName: 'dmt_list', toolCategory: 'task-read', outcome: 'success', status: 'applied' }]);
  assert.equal('patrol' in sanitized, false);
  assert.equal('rawPrompt' in sanitized, false);
  assert.equal(sanitized.attachments.unattachedPaths.length, 1);
  assert.deepEqual(sanitized.turn.toolNames, ['dmt_list']);
  assert.deepEqual(sanitized.turn.toolCategoryCounts, { 'task-read': 1 });
  const tracker = new ConstraintProjectionTracker({ maxSessions: 2 });
  assert.equal(tracker.noteToolCall('s1', 'dmt_list', { callId: 'c1' }), true);
  assert.equal(tracker.noteToolCall('s1', 'dmt_list', { callId: 'c1' }), false);
  tracker.noteToolCall('s1', 'dmt_detail', { callId: 'c2' });
  assert.equal(tracker.get('s1').toolCallCount, 2);
  tracker.noteToolCall('s2', 'dmt_discussion_read', { callId: 'c3' });
  assert.equal(tracker.get('s2').discussionToolCalled, true);
  assert.equal(tracker.get('s2').taskToolCalled, false);
  const provider = createConstraintProjectionProvider({ tracker, snapshotProvider: () => raw });
  const projection = await provider({ sessionId: 's1', scope: makeLeaderScope({ sessionId: 's1' }) });
  assert.equal(projection.turn.taskToolCalled, true);
  assert.equal(projection.board.actionableCount, 2);
  assert.equal(JSON.stringify(projection).includes('RAW_'), false);
  tracker.noteTurnStart('s1');
  assert.equal(tracker.get('s1').toolCallCount, 0);
  assert.equal(tracker.get('s1').taskToolCalled, false);
  tracker.noteTurnStart('s1');
  tracker.noteMemberMessage('s2', { messageId: 'm1' });
  tracker.noteMemberMessage('s2', { messageId: 'm1' });
  assert.equal(tracker.get('s2').receivedMemberMessages, 1);
  tracker.noteTurnStart('s3');
  assert.equal(tracker.sessions.size, 2);
});

test('response extensibility: a new typed effect/port is added via registry + host binding only, with no AST/evaluator changes and no new disposition', async () => {
  const basePortRegistry = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../constraint/spec/registry/port-registry.v1.json', import.meta.url), 'utf8'));
  const examplePort = {
    type: 'moss.example.sample-effect', version: 1, effectClass: 'host_delivery', execution: 'bounded_sync', timeoutMsDefault: 500, timeoutMsMax: 2000,
    retryableFailureCodes: ['HOST_UNAVAILABLE'], receiptRetentionMs: 300000,
    paramsSchema: { type: 'object', additionalProperties: false, required: ['label'], properties: { label: { type: 'string', minLength: 1, maxLength: 32 } } },
  };
  const customPorts = { ports: [...basePortRegistry.ports, examplePort] };
  const ruleSet = {
    schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: 'test.example-effect.v1',
    rules: [{
      ruleId: 'moss.example.use-sample-effect', ruleVersion: '1.0.0', title: 'Example effect rule', trigger: 'turn/end', scope: { roles: ['leader'] }, priority: 50,
      when: { compare: { field: 'projection.turn.boardChanged', op: 'eq', value: false } }, disposition: 'continue', severity: 'info', reasonCode: 'EXAMPLE_EFFECT',
      actions: [{ actionId: 'sample', type: 'moss.example.sample-effect', version: 1, params: { label: 'sample-label' }, idempotencyKey: '${rule.ruleId}:${scope.teamId}:${request.eventId}' }],
      autoExecutable: true, params: {}, requires: [{ type: 'moss.example.sample-effect', version: 1 }], fallback: { onMissingFields: 'not_evaluated', onError: 'observe', onCapabilityUnavailable: 'skip' },
    }],
  };
  const sealTest = (doc) => ({ ...doc, sourceHash: canonicalRuleSetHash(doc) });
  const sealedRuleSet = sealTest(ruleSet);
  const compiled = compileRuleSet(sealedRuleSet, { portRegistry: customPorts });
  assert.equal(compiled.rules.length, 1);
  const execCalls = [];
  const portHost = {
    execute: async (type, version, params, context) => {
      execCalls.push({ type, version, params, idempotencyKey: context.idempotencyKey });
      return { status: 'applied', result: { tag: params.label } };
    },
  };
  const authority = { valid: true, authoritySeq: 1, leaderEpoch: 0, leaderMode: 'normal', ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'policy-1', configRevision: compiled.configRevision ?? 0 };
  const engine = createConstraintEngine({ compiledRuleSet: compiled, portRegistry: customPorts, portHost, authoritySnapshot: authority, now: () => NOW });
  const exampleScope = makeLeaderScope({ sessionId: 's-example', agentId: 'a-example' });
  const request = {
    protocolVersion: '1.0', engine: 'moss-team/constraint-engine', requestId: 'req-1', eventId: 'evt-1', trigger: 'turn/end', occurredAtMs: NOW, seq: 1,
    scope: exampleScope,
    identity: { kind: 'leader', roleScope: 'leader', sessionId: exampleScope.sessionId, agentId: exampleScope.agentId, memberId: exampleScope.memberId, leaderEpoch: 0 },
    authority, capabilities: { engineProtocolVersion: '1.0', host: 'test', supports: [{ type: 'moss.example.sample-effect', version: 1 }] },
    payload: {}, projection: { turn: { boardChanged: false } }, options: { traceDetail: 'summary' },
  };
  const result = await engine.evaluate(request);
  assert.equal(result.outcome, 'continue');
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].type, 'moss.example.sample-effect');
  assert.equal(result.actions[0].status, 'applied');
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0].params, { label: 'sample-label' });
  const unsupported = createConstraintEngine({ compiledRuleSet: compiled, portRegistry: customPorts, portHost, authoritySnapshot: authority, now: () => NOW });
  const missingCap = await unsupported.evaluate({ ...request, requestId: 'req-2', eventId: 'evt-2', seq: 2, capabilities: { engineProtocolVersion: '1.0', host: 'test', supports: [] } });
  assert.equal(missingCap.skipped.some((item) => item.ruleId === 'moss.example.use-sample-effect' && item.reason === 'capability_unavailable'), true);
  const unknownAction = { ...ruleSet, ruleSetRevision: 'test.unknown.v1', rules: [{ ...ruleSet.rules[0], ruleId: 'moss.example.unknown', actions: [{ ...ruleSet.rules[0].actions[0], type: 'moss.example.not-registered' }], requires: [{ type: 'moss.example.sample-effect', version: 1 }] }] };
  const unknownCompiled = compileRuleSet(sealTest(unknownAction), { portRegistry: customPorts });
  assert.equal(unknownCompiled.warnings.some((item) => item.code === 'ACTION_UNKNOWN'), true);
  const unknownEngine = createConstraintEngine({ compiledRuleSet: unknownCompiled, portRegistry: customPorts, portHost, authoritySnapshot: { ...authority, ruleSetRevision: unknownCompiled.ruleSetRevision, ruleSetSourceHash: unknownCompiled.sourceHash }, now: () => NOW });
  const unknownResult = await unknownEngine.evaluate({ ...request, requestId: 'req-unknown', eventId: 'evt-unknown', authority: { ...authority, ruleSetRevision: unknownCompiled.ruleSetRevision, ruleSetSourceHash: unknownCompiled.sourceHash } });
  assert.equal(unknownResult.outcome, 'continue');
  assert.equal(unknownResult.matched.includes('moss.example.unknown'), false);
  assert.equal(unknownResult.actions.length, 0);
  assert.equal(unknownResult.skipped.some((item) => item.ruleId === 'moss.example.unknown' && item.reason === 'required_action_unavailable'), true);
  assert.equal(unknownResult.warnings.some((item) => item.code === 'ACTION_UNKNOWN'), true);
  assert.equal(execCalls.length, 1);
  const invalidControl = { ...ruleSet, rules: [{ ...ruleSet.rules[0], disposition: 'execute' }] };
  assert.throws(() => compileRuleSet(sealTest(invalidControl), { portRegistry: customPorts }));
  const dispatcherReminders = [];
  const manualBindings = new Map([['moss.example.sample-effect', { type: 'moss.example.sample-effect', version: 1, descriptor: examplePort, execute: async ({ params, request }) => { dispatcherReminders.push(params.label); return { status: 'applied', result: { tag: params.label, scope: request.scope.teamId } }; } }]]);
  const dispatcher = createConstraintHostDispatcher({ ruleSet: sealedRuleSet, portRegistry: customPorts, constraints: { enabled: true, mode: 'enforce' }, authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 0, leaderMode: 'normal', policyRevision: 'policy-1' }), projectionProvider: () => ({ turn: { boardChanged: false } }), portBindings: manualBindings, now: () => NOW });
  const observed = await dispatcher.observe({ trigger: 'turn/end', sessionId: 's-example', binding: leaderBinding('s-example', 'a-example') });
  assert.equal(observed.kind, 'evaluated');
  assert.equal(observed.result.actions[0].status, 'applied');
  assert.deepEqual(dispatcherReminders, ['sample-label']);
  assert.equal(canonicalRuleSetHash(getBuiltinRuleSet()), getBuiltinRuleSet().sourceHash);
  assert.equal(getBuiltinRuleSet().rules.length, RULE_IDS.length);
});

test('host-plugin wiring: default projectionProvider tracks read tools, member messages and raw-safe prompts from real hook listeners', async () => {
  class FakeHarnessError extends Error {}
  const handlers = new Map();
  const on = (event, listener) => {
    if (!handlers.has(event)) handlers.set(event, []);
    handlers.get(event).push(listener);
    return () => {};
  };
  const prompts = [];
  const ctx = {
    on,
    tools: { register() { return () => {}; } },
    sessionController: { async prompt(request) { prompts.push(request); return { accepted: true }; } },
    workspaceRegistry: { archivedSessionIds: [], async archiveSession() {} },
  };
  const client = {
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const config = {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, resolveBinding: async () => binding, maxAttempts: 1, budgetMs: 500,
    spoolPath: path.join(os.tmpdir(), 'moss-constraint-host-wiring-' + process.pid + '.jsonl'),
    constraints: {
      enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(),
      authorityProvider: async () => ({ authoritySeq: 7, leaderEpoch: 3, leaderMode: 'normal', policyRevision: 'policy-r1' }),
      snapshotProvider: async () => ({ board: { actionableCount: 2, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1 }, discussion: { available: false, hasActiveRound: false, roundRevision: 0, total: 0, pending: 0, awaitingLeader: 0 } }),
    },
  };
  const state = await attachHost(ctx, config);
  assert.ok(state.constraintHost);
  state.constraintTimerService?.sync({ teamId: 'team-a', desired: 'active', reasonCode: 'test-wiring' });
  const sessionId = 's-host-wire';
  const emit = async (event, payload) => {
    const results = [];
    for (const listener of handlers.get(event) ?? []) results.push(await listener(payload));
    return results;
  };
  const waitFor = async (predicate, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('condition not reached in time');
  };
  await emit('turn/start', { agent: { session: { id: sessionId } }, resumed: false });
  await waitFor(() => state.constraintProjectionTracker.get(sessionId) !== undefined);
  const exec = { callId: 'call-read-1', name: 'dmt_list', arguments: { rawPrompt: 'RAW_HOST_PROMPT', rawBody: 'RAW_HOST_BODY' }, agent: { session: { id: sessionId } } };
  let preResults = [];
  for (const listener of handlers.get('tools/pre-execute') ?? []) preResults.push(await listener(exec, async () => ({ kind: 'allow' })));
  assert.equal(preResults.some((item) => item?.kind === 'deny'), false);
  assert.equal(state.constraintProjectionTracker.get(sessionId).taskToolCalled, true);
  for (const listener of handlers.get('tools/post-execute') ?? []) await listener(exec, { isError: false }, async () => undefined);
  await emit('turn/end', { agent: { session: { id: sessionId } } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(prompts.length, 0);
  await emit('turn/start', { agent: { session: { id: sessionId } }, resumed: false });
  await waitFor(() => state.constraintProjectionTracker.get(sessionId).taskToolCalled === false);
  await emit('turn/end', { agent: { session: { id: sessionId } } });
  await waitFor(() => prompts.length === 1);
  assert.match(prompts[0].content[0].text, /本轮尚未查看任务板，当前有 2 项待处理/);
  assert.doesNotMatch(prompts[0].content[0].text, /constraint\.leader\.board-unread\.v1|actionableCount=/);
  assert.equal(JSON.stringify(prompts[0]).includes('RAW_HOST_PROMPT') || JSON.stringify(prompts[0]).includes('RAW_HOST_BODY'), false);
  const sessionId2 = 's-host-wire-2';
  await emit('turn/start', { agent: { session: { id: sessionId2 } }, resumed: false });
  await waitFor(() => state.constraintProjectionTracker.get(sessionId2) !== undefined);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await emit('member/message', { sessionId: sessionId2, messageId: 'host-msg-1', fromSessionId: 's-member', fromAgentId: 'a-member' });
  await waitFor(() => state.constraintProjectionTracker.get(sessionId2).receivedMemberMessages === 1);
  await emit('member/message', { sessionId: sessionId2, messageId: 'host-msg-1', fromSessionId: 's-member', fromAgentId: 'a-member' });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(state.constraintProjectionTracker.get(sessionId2).receivedMemberMessages, 1);
  const stateMessage = state.constraintProjectionTracker;
  stateMessage.noteMemberMessage(sessionId2, { messageId: 'host-msg-2' });
  await emit('turn/end', { agent: { session: { id: sessionId2 } } });
  await waitFor(() => prompts.some((item) => JSON.stringify(item).includes('有成员消息（2 条）尚未回复')));
  const unansweredPrompt = prompts.find((item) => JSON.stringify(item).includes('有成员消息（2 条）尚未回复'));
  assert.match(unansweredPrompt.content[0].text, /有成员消息（2 条）尚未回复/);
  assert.equal(JSON.stringify(unansweredPrompt).includes('RAW_HOST_PROMPT'), false);
  state.dispose();
});

test('attention rules mode matrix: disabled, shadow and dry-run produce no side effects and explain suppression for board/discussion/unanswered/coop reminders', async () => {
  const leader = makeLeaderScope({ sessionId: 's-mode', agentId: 'a-mode' });
  const cases = [
    { ruleId: 'moss.attention.leader.board-unread', projection: leaderProjection({ turn: { taskToolCalled: false, discussionToolCalled: true, repliedToMember: true }, board: { actionableCount: 1 } }) },
    { ruleId: 'moss.attention.leader.discussion-unread', projection: leaderProjection({ turn: { discussionToolCalled: false, repliedToMember: true }, rest: { discussion: { available: true, hasActiveRound: true, roundRevision: 1, total: 1, pending: 0, awaitingLeader: 1 } } }) },
    { ruleId: 'moss.attention.leader.unanswered-member', projection: leaderProjection({ turn: { receivedMemberMessages: 1, repliedToMember: false, boardChanged: false, taskToolCalled: true, discussionToolCalled: true } }) },
    { ruleId: 'moss.attention.coop.nonuser-decision', projection: leaderProjection({ turn: { repliedToMember: true, taskToolCalled: true, discussionToolCalled: true }, rest: { coop: { enabled: true, eventKind: 'task-accept', actorRole: 'leader', targetRole: 'user', turnId: 1 } } }) },
  ];
  for (const item of cases) {
    const disabled = createHarness({ ruleSet: getBuiltinRuleSet(), config: configFor([{ ruleId: item.ruleId, enabled: false }], 21), now: () => NOW });
    const off = await disabled.send({ trigger: 'turn/end', scope: leader, projection: item.projection });
    assert.equal(off.matched.includes(item.ruleId), false, item.ruleId + ' disabled');
    assert.equal(off.skipped.some((entry) => entry.ruleId === item.ruleId && entry.reason === 'disabled'), true, item.ruleId + ' disabled reason');
    assert.equal(disabled.engine.portHost.store.reminders.length, 0);

    const shadow = createHarness({ ruleSet: getBuiltinRuleSet(), config: configFor([{ ruleId: item.ruleId, shadow: true }], 22), now: () => NOW });
    const shadowed = await shadow.send({ trigger: 'turn/end', scope: leader, projection: item.projection });
    assert.equal(shadowed.matched.includes(item.ruleId), false, item.ruleId + ' shadow');
    assert.equal(shadowed.trace.rules.find((entry) => entry.ruleId === item.ruleId).status, 'shadow_matched', item.ruleId + ' shadow trace');
    assert.equal(shadow.engine.portHost.store.reminders.length, 0);

    const dry = createHarness({ ruleSet: getBuiltinRuleSet(), now: () => NOW });
    const planned = await dry.send({ trigger: 'turn/end', scope: leader, projection: item.projection, options: { dryRun: true } });
    assert.equal(planned.source, 'dry-run');
    assert.equal(planned.matched.includes(item.ruleId), true, item.ruleId + ' dry-run matched');
    assert.equal(planned.actions.find((action) => action.ruleId === item.ruleId).status, 'planned', item.ruleId + ' dry-run planned');
    assert.equal(dry.engine.portHost.portLog.length, 0);
    assert.equal(dry.engine.portHost.store.reminders.length, 0);
  }
});

test('m364 timer-maintain reminder removed: idle board no longer prompts the leader; timer is auto-maintained by state rules', async () => {
  const document = getBuiltinRuleSet();
  assert.equal(document.rules.some((rule) => rule.ruleId === 'moss.attention.leader.timer-maintain'), false);
  const h = createHarness({ ruleSet: document, now: () => NOW });
  const leader = makeLeaderScope({ sessionId: 's-timer-idle', agentId: 'a-timer-idle' });
  const blocked = leaderProjection({ board: { actionableCount: 0, inProgressCount: 0 }, turn: { turnId: 1 } });
  const res = await h.send({ trigger: 'turn/end', scope: leader, occurredAtMs: NOW + 1000, projection: blocked });
  assert.equal(res.matched.includes('moss.attention.leader.timer-maintain'), false);
  assert.equal(h.engine.portHost.store.reminders.length, 0);
});
