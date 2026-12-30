import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachHost, coopDecisionFromToolResult, toolResultSucceeded } from '../adapter/host-plugin.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';
import { renderConstraintMessage } from '../constraint/host-ports.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function harness({ coop = 'on', followup = true, sessionController = false, now = () => Date.now(), cooldownMs = 300000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m343-'));
  const listeners = new Map();
  const followups = [];
  const prompts = [];
  const agent = {
    id: 'sid-lead', name: 'leader', status: 'idle',
    session: { id: 'sid-lead', header: { id: 'sid-lead', name: 'leader' }, seq: 1, deriveMessages: () => [], readEvents: async () => [] },
    ctx: {
      reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined },
      get: (service) => service === 'tokenMeter' ? { async measure() { return { totalTokens: 1 }; }, async contextPressure() { return { contextWindow: 1000 }; } } : undefined,
      tools: { restrict() { return () => {}; } },
    },
  };
  if (followup) agent.followup = (message) => { followups.push(message); };
  const ctx = {
    on(event, listener) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(listener); return () => {}; },
    tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) {
      if (name === 'agents') return { list: () => [agent], get: (id) => id === 'sid-lead' ? agent : undefined };
      if (name === 'sessionController' && sessionController) return { async prompt(request) { prompts.push(request); return { accepted: true }; } };
      return undefined;
    },
    logger: { warn() {} },
  };
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/collaboration') && options.method === 'GET') return { ok: true, status: 200, json: async () => ({ teamId: 'team-a', rosterRevision: 3, leader: { leaderEpoch: 2 }, members: [] }) };
    if (parsed.pathname.endsWith('/settings/coop')) return { ok: true, status: 200, json: async () => (coop === 'on' ? { status: 'on' } : { enabled: false }) };
    if (parsed.pathname.endsWith('/constraint/snapshot')) return { ok: true, status: 200, json: async () => ({ ok: true, teamId: 'team-a', board: { actionableCount: 0, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1 }, discussion: { available: true, hasActiveRound: false, roundRevision: 0, total: 0, pending: 0, awaitingLeader: 0 }, inProgressByAssignee: {} }) };
    if (parsed.pathname.endsWith('/members/ready-to-rest') && options.method === 'GET') return { ok: true, status: 200, json: async () => ({ ok: true, readyToRest: false, membershipRevision: 1, rosterRevision: 3, leaderEpoch: 2 }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const client = {
    async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-test-token-not-real', ownerSessionId: 'sid-lead', fetchImpl,
    bindings: [{ sessionId: 'sid-lead', teamId: 'team-a', role: 'leader' }],
    constraintStateDir: dir, now, attachSuggestionCooldownMs: cooldownMs,
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: undefined },
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  const emitHook = async (hookName, ...args) => { for (const listener of listeners.get(hookName) ?? []) await listener(...args); };
  return {
    state, agent, followups, prompts, emitHook,
    cleanup() { state.dispose(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

const failureResult = { isError: false, value: { ok: false, data: null, error: { code: 'invalid_transition', message: 'must start before submit', retryable: false, source: 'validation' }, commandId: 'dsh:call-1' }, content: [{ type: 'text', text: '{"ok":false,"data":null,"error":{"code":"invalid_transition","message":"must start before submit","retryable":false,"source":"validation"},"commandId":"dsh:call-1"}' }] };
const successResult = (flow = 'imp', stage = 'review') => ({ isError: false, value: { ok: true, result: { ok: true, data: { commandId: 'dsh:call-2', taskId: 'm1', status: 'todo', flow, stage } }, commandId: 'dsh:call-2' }, content: [{ type: 'text', text: JSON.stringify({ ok: true, result: { ok: true, data: { taskId: 'm1', status: 'todo', flow, stage } } }) }] });

test('m343 tool result success detection covers outer flags, canonical value and JSON content business failures', () => {
  assert.equal(toolResultSucceeded(undefined), true);
  assert.equal(toolResultSucceeded(null), true);
  assert.equal(toolResultSucceeded({ isError: false }), true);
  assert.equal(toolResultSucceeded({ isError: true }), false);
  assert.equal(toolResultSucceeded({ ok: false, error: { code: 'x' } }), false);
  assert.equal(toolResultSucceeded(failureResult), false);
  assert.equal(toolResultSucceeded({ isError: false, content: [{ type: 'text', text: failureResult.content[0].text }] }), false);
  assert.equal(toolResultSucceeded({ isError: false, value: { ok: true, result: { ok: false, error: { code: 'invalid_transition' } } } }), false);
  assert.equal(toolResultSucceeded(successResult()), true);
  assert.equal(toolResultSucceeded({ isError: false, content: [{ type: 'text', text: 'plain tool output' }] }), true);
  assert.equal(toolResultSucceeded({ isError: false, content: [{ type: 'text', text: '[1,2,3]' }] }), true);
});

test('m343 coop decision rejects failed submit/complete/accept results and keeps success paths', () => {
  const binding = { managed: true, teamId: 'team-a', role: 'leader' };
  for (const tool of ['dmt_submit', 'dmt_complete', 'dmt_accept']) {
    assert.equal(coopDecisionFromToolResult(tool, binding, failureResult), null, tool);
    assert.equal(coopDecisionFromToolResult(tool, binding, { isError: true, content: [{ type: 'text', text: 'Error: denied' }] }), null, tool + ' outer error');
  }
  assert.deepEqual(coopDecisionFromToolResult('dmt_submit', binding, successResult('imp', 'review')), { eventKind: 'task-submit', actorRole: 'leader', targetRole: 'leader' });
  assert.deepEqual(coopDecisionFromToolResult('dmt_submit', binding, successResult('scenario', 'delivery')), { eventKind: 'task-submit', actorRole: 'leader', targetRole: 'user' });
  assert.deepEqual(coopDecisionFromToolResult('dmt_accept', binding, { isError: false, value: { ok: true, result: { ok: true, data: { accepted: true } } } }), { eventKind: 'task-accept', actorRole: 'leader', targetRole: 'leader' });
});

test('m343 failed tool results do not mark boardChanged/repliedToMember or emit coop decisions; success still does', async () => {
  const h = await harness();
  try {
    h.state.constraintProjectionTracker.noteTurnStart('sid-lead');
    h.state.constraintProjectionTracker.noteToolCall('sid-lead', 'dmt_submit', { callId: 'c-fail' });
    await h.emitHook('tools/post-execute', { agent: h.agent, name: 'dmt_submit', arguments: { id: 'm1' }, callId: 'c-fail' }, failureResult, undefined);
    assert.equal(h.state.constraintProjectionTracker.get('sid-lead').boardChanged, false);
    h.state.constraintProjectionTracker.noteToolCall('sid-lead', 'send_message', { callId: 'r-fail' });
    await h.emitHook('tools/post-execute', { agent: h.agent, name: 'send_message', arguments: {}, callId: 'r-fail' }, { isError: false, content: [{ type: 'text', text: '{"ok":false,"error":{"code":"delivery_failed"}}' }] }, undefined);
    assert.equal(h.state.constraintProjectionTracker.get('sid-lead').repliedToMember, false);
    const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'lead' };
    const failedTurn = await h.state.constraintHost.observe({ trigger: 'turn/end', sessionId: 'sid-lead', binding, payload: {} });
    assert.equal((failedTurn.result.matched ?? []).includes('moss.attention.coop.nonuser-decision'), false, JSON.stringify(failedTurn.result));
    assert.equal(h.followups.some((m) => JSON.stringify(m).includes('协作模式')), false);

    h.state.constraintProjectionTracker.noteTurnStart('sid-lead');
    h.state.constraintProjectionTracker.noteToolCall('sid-lead', 'dmt_submit', { callId: 'c-ok' });
    await h.emitHook('tools/post-execute', { agent: h.agent, name: 'dmt_submit', arguments: { id: 'm2' }, callId: 'c-ok' }, successResult('imp', 'review'), undefined);
    assert.equal(h.state.constraintProjectionTracker.get('sid-lead').boardChanged, true);
    h.state.constraintProjectionTracker.noteToolCall('sid-lead', 'send_message', { callId: 'r-ok' });
    await h.emitHook('tools/post-execute', { agent: h.agent, name: 'send_message', arguments: {}, callId: 'r-ok' }, { isError: false, content: [{ type: 'text', text: 'delivered' }] }, undefined);
    assert.equal(h.state.constraintProjectionTracker.get('sid-lead').repliedToMember, true);
    const okTurn = await h.state.constraintHost.observe({ trigger: 'turn/end', sessionId: 'sid-lead', binding, payload: {} });
    assert.equal((okTurn.result.matched ?? []).includes('moss.attention.coop.nonuser-decision'), true, JSON.stringify(okTurn.result));
    assert.equal(h.followups.some((m) => JSON.stringify(m).includes('协作模式')), true);
  } finally { h.cleanup(); }
});

test('m343 attach suggestion delivers constraint-reminder via followup with paths text, per-path cooldown and no path leakage in result', async () => {
  const clock = { value: 1798600000000 };
  const h = await harness({ now: () => clock.value });
  try {
    const first = await h.state.constraintSuggestAttachPathsService({ teamId: 'team-a', sessionId: 'sid-lead', agentId: 'sid-lead', paths: ['src/a.js', 'src/a.js', 'docs/b.md'], evidence: { rawPrompt: 'SECRET' }, advisory: true, idempotencyKey: 'idem-1' });
    assert.equal(first.status, 'applied');
    assert.equal(first.result.advisory, true);
    assert.equal(first.result.suggestionCount, 2);
    assert.equal(first.result.suppressedCount, 0);
    assert.equal(first.result.delivered, true);
    assert.equal(first.result.channel, 'agent-followup');
    assert.equal(first.result.templateId, 'constraint.attach.suggest-paths.v1');
    assert.equal(typeof first.result.messageId, 'string');
    assert.equal(JSON.stringify(first.result).includes('src/a.js'), false);
    assert.equal(JSON.stringify(first.result).includes('docs/b.md'), false);
    assert.equal(h.followups.length, 1);
    assert.equal(h.followups[0].source.kind, 'constraint-reminder');
    const text = h.followups[0].content[0].text;
    assert.match(text, /src\/a\.js/);
    assert.match(text, /docs\/b\.md/);
    assert.match(text, /不会自动附加/);
    assert.match(text, /附件/);
    const second = await h.state.constraintSuggestAttachPathsService({ teamId: 'team-a', sessionId: 'sid-lead', agentId: 'sid-lead', paths: ['src/a.js', 'docs/b.md'], evidence: {}, advisory: true });
    assert.equal(second.status, 'noop');
    assert.equal(second.result.delivered, false);
    assert.equal(second.result.suppressedCount, 2);
    assert.equal(h.followups.length, 1);
    const partial = await h.state.constraintSuggestAttachPathsService({ teamId: 'team-a', sessionId: 'sid-lead', agentId: 'sid-lead', paths: ['src/a.js', 'docs/new.md'], evidence: {}, advisory: true });
    assert.equal(partial.status, 'applied');
    assert.equal(partial.result.suggestionCount, 1);
    assert.equal(partial.result.suppressedCount, 1);
    assert.equal(h.followups.length, 2);
    assert.match(h.followups[1].content[0].text, /docs\/new\.md/);
    assert.doesNotMatch(h.followups[1].content[0].text, /src\/a\.js/);
    clock.value += 300001;
    const later = await h.state.constraintSuggestAttachPathsService({ teamId: 'team-a', sessionId: 'sid-lead', agentId: 'sid-lead', paths: ['docs/new.md'], evidence: {}, advisory: true });
    assert.equal(later.status, 'applied');
    assert.equal(later.result.suggestionCount, 1);
    assert.equal(h.followups.length, 3);
  } finally { h.cleanup(); }
});

test('m343 attach suggestion falls back to sessionController.prompt and fails retryably without any delivery channel', async () => {
  const fallback = await harness({ followup: false, sessionController: true });
  try {
    const out = await fallback.state.constraintSuggestAttachPathsService({ teamId: 'team-a', sessionId: 'sid-lead', agentId: 'sid-lead', paths: ['docs/fallback.md'], evidence: {}, advisory: true, idempotencyKey: 'idem-fallback' });
    assert.equal(out.status, 'applied');
    assert.equal(out.result.delivered, true);
    assert.equal(out.result.channel, 'session-controller');
    assert.equal(out.result.accepted, true);
    assert.equal(fallback.prompts.length, 1);
    assert.match(JSON.stringify(fallback.prompts[0]), /docs\/fallback\.md/);
    assert.match(JSON.stringify(fallback.prompts[0]), /不会自动附加/);
    assert.equal(JSON.stringify(out.result).includes('docs/fallback.md'), false);
  } finally { fallback.cleanup(); }
  const unavailable = await harness({ followup: false, sessionController: false });
  try {
    await assert.rejects(
      () => unavailable.state.constraintSuggestAttachPathsService({ teamId: 'team-a', sessionId: 'sid-lead', agentId: 'sid-lead', paths: ['docs/lost.md'], evidence: {}, advisory: true }),
      (error) => error.code === 'HOST_ATTACH_DELIVERY_UNAVAILABLE' && error.retryable === true,
    );
  } finally { unavailable.cleanup(); }
});

test('m343 attach suggestion template renders paths and supports override placeholder', () => {
  const defaultText = renderConstraintMessage({ messageTemplateId: 'constraint.attach.suggest-paths.v1', reasonCode: 'ATTACHMENT_PATHS_UNATTACHED', params: { paths: ['D:\\a\\b.md', 'C:\\c\\d.txt'] } });
  assert.match(defaultText, /D:\\a\\b\.md/);
  assert.match(defaultText, /C:\\c\\d\.txt/);
  assert.match(defaultText, /不会自动附加/);
  const override = renderConstraintMessage({ messageTemplateId: 'constraint.attach.suggest-paths.v1', reasonCode: 'ATTACHMENT_PATHS_UNATTACHED', params: { paths: ['D:\\a\\b.md'] } }, { overrideText: '请附上：{paths}' });
  assert.equal(override, '请附上：- D:\\a\\b.md');
});
