import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deliverConstraintMessage } from '../constraint/host-ports.js';
import { withConstraintPromptBatch } from '../constraint/prompt-batch.js';

const nodeDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function makeCtx() {
  const calls = [];
  const agents = new Map();
  const agentFor = (sessionId) => {
    if (!agents.has(sessionId)) agents.set(sessionId, { session: { id: sessionId }, followup(message) { calls.push({ sessionId, text: message.content.map((part) => part.text).join('') }); } });
    return agents.get(sessionId);
  };
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: (sessionId) => agentFor(sessionId) };
      if (name === 'sessions') return { flush: async () => {} };
      return undefined;
    },
  };
  return { ctx, calls };
}

test('constraint prompts delivered in the same trigger batch merge into one followup per session', async () => {
  const { ctx, calls } = makeCtx();
  await withConstraintPromptBatch(async () => {
    const first = await deliverConstraintMessage({ ctx, sessionId: 'sid-a', text: '第一条提醒', promptMode: 'queue' });
    const second = await deliverConstraintMessage({ ctx, sessionId: 'sid-a', text: '第二条提醒', promptMode: 'queue' });
    await deliverConstraintMessage({ ctx, sessionId: 'sid-b', text: '另一个会话', promptMode: 'queue' });
    assert.equal(first.channel, 'prompt-batch');
    assert.equal(second.channel, 'prompt-batch');
  });
  assert.equal(calls.filter((item) => item.sessionId === 'sid-a').length, 1);
  assert.equal(calls.find((item) => item.sessionId === 'sid-a').text, '第一条提醒\n\n第二条提醒');
  assert.equal(calls.filter((item) => item.sessionId === 'sid-b').length, 1);
  assert.equal(calls.find((item) => item.sessionId === 'sid-b').text, '另一个会话');
});

test('constraint prompts outside a trigger batch keep the direct delivery channel', async () => {
  const { ctx, calls } = makeCtx();
  const delivered = await deliverConstraintMessage({ ctx, sessionId: 'sid-a', text: '单独提醒', promptMode: 'queue' });
  assert.equal(delivered.channel, 'agent-followup');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, '单独提醒');
});

test('host plugin short-circuits the turn-end trigger after a turn-start constraint prompt or archive fired', () => {
  const source = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
  assert.ok(source.includes('const constraintOutcomeShortCircuitsTurn = (outcome) =>'));
  assert.ok(source.includes("'moss.prompt.inject', 'moss.notify.send', 'moss.attach.suggestPaths'"));
  assert.ok(source.includes('triggerTypes.has(action.type)'));
  assert.ok(source.includes('const promptPendingTurns = new Set();'));
  assert.ok(source.includes('const promptStartedTurns = new Map();'));
  assert.ok(source.includes('setConstraintPromptDeliveredHook((sessionId) => { promptPendingTurns.add(sessionId); });'));
  assert.ok(source.includes('const skipTurnEndObservation = userAbortedTurn || selfEndedTurn || promptStartedTurn;'));
  assert.ok(source.includes("if (skipTurnEndObservation) return;"));
  assert.ok(source.includes("if (!(hookName === 'turn/end' && skipTurnEndObservation))"));
  assert.ok(source.includes("if (!(nativeEvent.type === 'turn/end' && skipTurnEndObservation))"));
});
