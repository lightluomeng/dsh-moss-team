import test from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_SOURCE_REGISTRY, createConstraintEventBridge } from '../constraint/event-sources.js';

test('event source registry separates native DSH events from custom MOSS triggers and never marks custom triggers available by default', () => {
  for (const trigger of ['tools/pre-execute', 'tools/post-execute', 'turn/start', 'turn/end', 'agent/created']) {
    assert.equal(EVENT_SOURCE_REGISTRY[trigger].kind, 'native');
    assert.equal(EVENT_SOURCE_REGISTRY[trigger].custom, false);
  }
  for (const trigger of ['context/prepare', 'member/message', 'timer/tick']) {
    assert.equal(EVENT_SOURCE_REGISTRY[trigger].kind, 'custom');
    assert.equal(EVENT_SOURCE_REGISTRY[trigger].status, 'unavailable-until-real-source');
    assert.equal(EVENT_SOURCE_REGISTRY[trigger].custom, true);
  }
});

test('custom event bridge is disabled by default and enforces authentication, source, team, sequence, duplicate, and scope validation before dispatch', async () => {
  const calls = [];
  const host = { async observe(input) { calls.push({ type: 'observe', input }); return { kind: 'evaluated' }; }, async timerTick(input) { calls.push({ type: 'timer', input }); return { kind: 'evaluated' }; } };
  const auth = (envelope) => envelope.auth?.token === 'ok';
  const disabled = createConstraintEventBridge({ constraintHost: host, authenticate: auth });
  const timer = { kind: 'timer/tick', source: 'moss-host.timer-scheduler', teamId: 'team-a', revision: 2, eventId: 'timer-1', seq: 1, auth: { verified: true, token: 'ok' }, payload: { observedAtMs: 1 } };
  await assert.rejects(() => disabled.timerTick(timer), (error) => error.code === 'EVENT_BRIDGE_DISABLED');
  assert.equal(calls.length, 0);

  const bridge = createConstraintEventBridge({ constraintHost: host, authenticate: auth, enabledKinds: ['context/prepare', 'member/message', 'timer/tick'], teamIds: ['team-a'], now: () => 1234 });
  const context = { kind: 'context/prepare', source: 'moss-adapter.context-build', teamId: 'team-a', sessionId: 's-leader', roleScope: 'leader', agentId: 'a-leader', memberId: 'm-leader', turnId: 1, turnRevision: 2, contextRevision: 5, eventId: 'ctx-1', seq: 1, auth: { verified: true, token: 'ok' }, payload: { contextRevision: 5 }, projection: { context: { contextRevision: 5 } } };
  const first = await bridge.contextPrepare(context);
  assert.equal(first.accepted, true);
  assert.equal(first.source, 'moss-adapter.context-build');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'observe');
  assert.equal(calls[0].input.trigger, 'context/prepare');
  assert.equal(calls[0].input.binding.managed, true);
  assert.equal(calls[0].input.binding.teamId, 'team-a');
  assert.equal(calls[0].input.binding.roleScope, 'leader');
  assert.equal(calls[0].input.payload.eventSource, 'moss-adapter.context-build');
  assert.equal(calls[0].input.payload.contextRevision, 5);
  assert.equal(calls[0].input.payload.emittedAtMs, 1234);
  const duplicate = await bridge.contextPrepare({ ...context });
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(calls.length, 1);
  await assert.rejects(() => bridge.contextPrepare({ ...context, eventId: 'ctx-old', seq: 0 }), (error) => error.code === 'EVENT_OUT_OF_ORDER');
  await assert.rejects(() => bridge.contextPrepare({ ...context, eventId: 'ctx-bad-auth', seq: 2, auth: { verified: false, token: 'ok' } }), (error) => error.code === 'EVENT_UNAUTHENTICATED');
  await assert.rejects(() => bridge.contextPrepare({ ...context, eventId: 'ctx-bad-source', seq: 2, source: 'moss-host.timer-scheduler' }), (error) => error.code === 'EVENT_SOURCE_INVALID');
  await assert.rejects(() => bridge.contextPrepare({ ...context, eventId: 'ctx-bad-team', seq: 2, teamId: 'team-b' }), (error) => error.code === 'EVENT_TEAM_FORBIDDEN');
  await assert.rejects(() => bridge.contextPrepare({ ...context, eventId: 'ctx-no-revision', seq: 2, contextRevision: undefined }), (error) => error.code === 'EVENT_SCOPE_INVALID');
  await assert.rejects(() => bridge.contextPrepare({ ...context, eventId: 'ctx-no-turn', seq: 2, turnId: undefined }), (error) => error.code === 'EVENT_SCOPE_INVALID');

  const member = { kind: 'member/message', source: 'moss-host.member-stream', teamId: 'team-a', sessionId: 's-member', roleScope: 'developer', agentId: 'a-member', memberId: 'm-member', eventId: 'msg-1', seq: 1, auth: { verified: true, token: 'ok' }, payload: { messageId: 'msg-1' } };
  const memberResult = await bridge.memberMessage(member);
  assert.equal(memberResult.accepted, true);
  assert.equal(calls[1].input.trigger, 'member/message');
  assert.equal(calls[1].input.binding.memberId, 'm-member');
  await assert.rejects(() => bridge.memberMessage({ ...member, eventId: 'msg-no-agent', seq: 2, agentId: undefined }), (error) => error.code === 'EVENT_SCOPE_INVALID');

  const timerResult = await bridge.timerTick({ ...timer, seq: 1 });
  assert.equal(timerResult.accepted, true);
  assert.equal(calls[2].type, 'timer');
  assert.equal(calls[2].input.teamId, 'team-a');
  assert.equal(calls[2].input.payload.teamId, 'team-a');
  assert.equal(calls[2].input.payload.revision, 2);
  assert.equal(calls[2].input.payload.eventSource, 'moss-host.timer-scheduler');
  await assert.rejects(() => bridge.timerTick({ ...timer, eventId: 'timer-no-team', seq: 3, teamId: undefined }), (error) => error.code === 'EVENT_SCOPE_INVALID');
  await assert.rejects(() => bridge.timerTick({ ...timer, eventId: 'timer-no-rev', seq: 3, revision: undefined }), (error) => error.code === 'EVENT_SCOPE_INVALID');
});
