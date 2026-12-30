import test from 'node:test';
import assert from 'node:assert/strict';
import { CONSTRAINT_REMINDER_SOURCE_KIND, deliverConstraintMessage } from '../constraint/host-ports.js';

function makeCtx({ liveAgent = null, resolved = undefined, resolveThrows = false, flush = async () => true, promptResult = { accepted: true } } = {}) {
  const state = { resolveCalls: [], promptCalls: [], followups: [], flushes: [] };
  const agentCandidate = resolved === undefined ? null : resolved;
  const controller = {
    async resolveAgent(sessionId) {
      state.resolveCalls.push(sessionId);
      if (resolveThrows) throw new Error('activation unavailable');
      return { agent: agentCandidate };
    },
    async prompt(request, signal) {
      state.promptCalls.push({ request, hasSignal: Boolean(signal) });
      return promptResult;
    },
  };
  const agents = { get: (sessionId) => (liveAgent && liveAgent.session?.id === sessionId ? liveAgent : undefined) };
  const sessions = { async flush(session) { state.flushes.push(session?.id ?? null); return flush(session); } };
  const ctx = { get(name) { if (name === 'agents') return agents; if (name === 'sessionController') return controller; if (name === 'sessions') return sessions; return undefined; } };
  return { ctx, state };
}

function fakeAgent(sessionId) {
  const agent = {
    session: { id: sessionId },
    followup(message) { agent.messages.push(message); },
    messages: [],
  };
  return agent;
}

test('m363: rule reminders use agent.followup with constraint-reminder source when the session must be activated first', async () => {
  const agent = fakeAgent('session-leader');
  const { ctx, state } = makeCtx({ resolved: agent });
  const text = '请用 schedule_create 创建周期巡检定时任务';
  const delivered = await deliverConstraintMessage({ ctx, sessionId: 'session-leader', text, promptMode: 'queue' });
  assert.equal(delivered.channel, 'agent-followup');
  assert.deepEqual(state.resolveCalls, ['session-leader']);
  assert.equal(state.promptCalls.length, 0);
  assert.equal(agent.messages.length, 1);
  const message = agent.messages[0];
  assert.equal(message.id, delivered.messageId);
  assert.equal(message.role, 'user');
  assert.equal(message.content[0].text, text);
  assert.deepEqual(message.source, { kind: CONSTRAINT_REMINDER_SOURCE_KIND });
  assert.equal(CONSTRAINT_REMINDER_SOURCE_KIND, 'constraint-reminder');
  assert.deepEqual(state.flushes, ['session-leader']);
});

test('m363: rule reminders reuse a live agent without resolving again', async () => {
  const agent = fakeAgent('session-live');
  const { ctx, state } = makeCtx({ liveAgent: agent, resolved: null });
  const delivered = await deliverConstraintMessage({ ctx, sessionId: 'session-live', text: '巡检提醒', promptMode: 'queue' });
  assert.equal(delivered.channel, 'agent-followup');
  assert.equal(state.resolveCalls.length, 0);
  assert.equal(state.promptCalls.length, 0);
  assert.equal(agent.messages[0].source.kind, CONSTRAINT_REMINDER_SOURCE_KIND);
});

test('m363: rule reminders fall back to sessionController.prompt only when activation fails', async () => {
  const { ctx, state } = makeCtx({ resolveThrows: true });
  const delivered = await deliverConstraintMessage({ ctx, sessionId: 'session-cold', text: '巡检提醒', promptMode: 'queue', requestId: 'moss-timer:session-cold:1:0' });
  assert.equal(delivered.channel, 'session-controller');
  assert.equal(delivered.accepted, true);
  assert.deepEqual(state.resolveCalls, ['session-cold']);
  assert.equal(state.promptCalls.length, 1);
  assert.equal(state.promptCalls[0].request.mode, 'queue');
  assert.equal(state.promptCalls[0].request.requestId, 'moss-timer:session-cold:1:0');
  assert.equal(state.promptCalls[0].request.content[0].text, '巡检提醒');
});

test('m363: a failed persistence flush does not drop an already-enqueued trigger reminder', async () => {
  const agent = fakeAgent('session-flush');
  const { ctx, state } = makeCtx({ resolved: agent, flush: async () => { throw new Error('flush failed'); } });
  const delivered = await deliverConstraintMessage({ ctx, sessionId: 'session-flush', text: '巡检提醒', promptMode: 'queue' });
  assert.equal(delivered.channel, 'agent-followup');
  assert.equal(agent.messages.length, 1);
  assert.equal(state.flushes.length, 1);
});
