import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';
import { compileRuleSet } from '../constraint/rule-set.js';
import { renderConstraintMessage, createDshHostPortBindings } from '../constraint/host-ports.js';
import { createOrleansConstraintSupply } from '../constraint/orleans-supply.js';
import { attachHost } from '../adapter/host-plugin.js';

const document = getBuiltinRuleSet();
const compiled = compileRuleSet(document);

test('m331 builtin rule set v14: Chinese titles and descriptions for all 11 rules, promptText only for the 8 renderable rules', () => {
  assert.equal(document.ruleSetRevision, 'moss.builtin.first-batch.v14');
  assert.equal(document.rules.length, 11);
  assert.match(document.sourceHash, /^sha256:[0-9a-f]{64}$/);
  for (const rule of document.rules) {
    assert.match(rule.title, /[\u4e00-\u9fff]/, rule.ruleId + ' title is Chinese');
    assert.equal(typeof rule.description, 'string');
    assert.ok(rule.description.length >= 10, rule.ruleId + ' description present');
  }
  const customizable = document.rules.filter((rule) => typeof rule.promptText === 'string');
  assert.deepEqual(customizable.map((rule) => rule.ruleId).sort(), [
    'moss.attention.coop.nonuser-decision',
    'moss.attention.leader.board-unread',
    'moss.attention.leader.discussion-unread',
    'moss.attention.leader.timer-sync',
    'moss.attention.leader.unanswered-member',
    'moss.experiment.attach.suggest-local-paths',
    'moss.state.board.missing-runner',
    'moss.state.member.idle-running',
  ]);
  for (const rule of customizable) assert.ok(rule.templateId && rule.promptText.trim().length > 0, rule.ruleId);
  assert.match(document.rules.find((rule) => rule.ruleId === 'moss.experiment.attach.suggest-local-paths').promptText, /新建一个交付任务/);
  assert.equal(compiled.rules.length, 11);
});

test('m331 renderConstraintMessage: override > rule-set default > hardcoded fallback, typed placeholder substitution only for whitelisted params', () => {
  const params = { messageTemplateId: 'constraint.leader.board-unread.v1', reasonCode: 'LEADER_BOARD_UNREAD', params: { actionableCount: 4 } };
  const fallback = renderConstraintMessage(params);
  assert.equal(fallback, '本轮尚未查看任务板，当前有 4 项待处理；请先查看任务树/事件，再决定派单或回复。');
  const ruleDefault = document.rules.find((rule) => rule.ruleId === 'moss.attention.leader.board-unread').promptText;
  assert.equal(renderConstraintMessage(params, { defaultText: ruleDefault }), fallback);
  assert.equal(renderConstraintMessage(params, { overrideText: '自定义：还有 {actionableCount} 项待办 {unknownKey} {nested}', defaultText: ruleDefault }), '自定义：还有 4 项待办 {unknownKey} {nested}');
  assert.equal(renderConstraintMessage(params, { overrideText: '   ', defaultText: ruleDefault }), fallback);
  assert.equal(renderConstraintMessage(params, { overrideText: 'bad\nline', defaultText: ruleDefault }), fallback);
  assert.equal(renderConstraintMessage(params, { overrideText: 'x'.repeat(501), defaultText: ruleDefault }), fallback);
  assert.equal(renderConstraintMessage(params, null), fallback);

  const missing = renderConstraintMessage({ messageTemplateId: 'constraint.leader.member-unanswered.v1', reasonCode: 'LEADER_UNANSWERED_MEMBER_MESSAGE', params: {} }, { defaultText: '有成员消息（{receivedMemberMessages} 条）尚未回复' });
  assert.equal(missing, '有成员消息（ 条）尚未回复');
  const coop = renderConstraintMessage({ messageTemplateId: 'constraint.coop.nonuser-decision.v1', reasonCode: 'COOP_NONUSER_ACCEPT_OR_ASSIGN', params: { eventKind: 'task-submit', actorRole: 'leader', targetRole: 'leader', secret: 'raw text' } }, { defaultText: '{eventKind}/{actorRole}/{targetRole}/{secret}/{turnId}' });
  assert.equal(coop, 'task-submit/leader/leader/{secret}/');
  const unsafeEnum = renderConstraintMessage({ messageTemplateId: 'constraint.coop.nonuser-decision.v1', reasonCode: 'COOP_NONUSER_ACCEPT_OR_ASSIGN', params: { eventKind: 'bad value with spaces' } }, { defaultText: '[{eventKind}]' });
  assert.equal(unsafeEnum, '[]');
  const notifyDefault = renderConstraintMessage({ messageTemplateId: 'constraint.board.maintain.v1', reasonCode: 'INPROGRESS_WITHOUT_RUNNING_MEMBER', params: { inProgressCount: 2 } }, { defaultText: document.rules.find((rule) => rule.ruleId === 'moss.state.board.missing-runner').promptText });
  assert.equal(notifyDefault, '任务与成员状态不一致：有 2 项进行中的任务，但没有正在运行的成员；请检查任务归属与成员状态。');
});

test('m331 createDshHostPortBindings promptInject prefers resolvePromptText and falls back to built-in rendering', async () => {
  const prompts = [];
  const ctx = { sessionController: { async prompt(input) { prompts.push(input); return { accepted: true }; } } };
  const scope = { teamId: 'team-a', roleScope: 'leader', sessionId: 's1', agentId: 's1', memberId: 'lead', rootSessionId: 's1', turnId: 1, turnRevision: 1 };
  const params = { target: { roleScope: 'leader', sessionId: 's1', agentId: 's1', memberId: 'lead' }, reasonCode: 'LEADER_BOARD_UNREAD', messageTemplateId: 'constraint.leader.board-unread.v1', params: { actionableCount: 2 } };
  const bindings = createDshHostPortBindings({ ctx, hostServices: {}, resolvePromptText: (teamId, p) => teamId === 'team-a' ? renderConstraintMessage(p, { overrideText: '团队定制 {actionableCount}' }) : null });
  await bindings.get('moss.prompt.inject').execute({ params, request: { scope }, idempotencyKey: 'k1', signal: undefined });
  assert.equal(prompts[0].content[0].text, '团队定制 2');
  const failing = createDshHostPortBindings({ ctx, hostServices: {}, resolvePromptText: () => { throw new Error('boom'); } });
  await failing.get('moss.prompt.inject').execute({ params, request: { scope }, idempotencyKey: 'k2', signal: undefined });
  assert.equal(prompts[1].content[0].text, '本轮尚未查看任务板，当前有 2 项待处理；请先查看任务树/事件，再决定派单或回复。');
});

test('m331 orleans supply parses and validates promptOverrides without touching ruleConfig or compiled rule set', async () => {
  const makeRaw = (overrides = {}) => ({
    sessionId: 's-orleans-1', teamId: 'team-a', role: 'leader', memberId: 'm-leader', initialized: true, authorizable: true, code: 'authorizable', flags: [],
    authoritySeq: 10, leaderEpoch: 3, leaderMode: 'normal', leaderModeValid: true, toolPolicyRevision: 4,
    ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'policy-r9', configRevision: 5,
    constraintCapabilities: { ports: [{ type: 'moss.prompt.inject', version: 1 }] }, ruleSetDocument: document, ...overrides,
  });
  let raw = makeRaw();
  const supply = createOrleansConstraintSupply({ client: { async constraintSupply() { return raw; } }, sessionId: 's-orleans-1', teamId: 'team-a' });
  const base = await supply.fetch();
  assert.deepEqual(base.promptOverrides, {});
  raw = makeRaw({ promptOverrides: { 'constraint.leader.board-unread.v1': '  自定义提示  ', 'Bad Key': 'x', 'constraint.leader.discussion-unread.v1': 'bad\nline', 'constraint.leader.unanswered-member.v1': 'x'.repeat(501), 'constraint.coop.nonuser-decision.v1': 42, 'constraint.other.v1': '保留' } });
  const fetched = await supply.fetch();
  assert.deepEqual(fetched.promptOverrides, { 'constraint.leader.board-unread.v1': '自定义提示', 'constraint.other.v1': '保留' });
  assert.equal(fetched.ruleSet.sourceHash, compiled.sourceHash);
  assert.equal(fetched.ruleSet.configRevision, null);
  raw = makeRaw({ promptOverrides: ['not', 'object'] });
  await assert.rejects(() => supply.fetch(), (error) => error.code === 'ORLEANS_PROMPT_OVERRIDES_INVALID');
  raw = makeRaw({ promptOverrides: null });
  assert.deepEqual((await supply.fetch()).promptOverrides, {});
});

test('m331 host-plugin wires team prompt overrides and rule-set defaults into notify rendering', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-prompt-'));
  const prompts = [];
  const makeAgent = (sid, name, presetId) => ({ id: sid, name, session: { id: sid, header: { id: sid, name } }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => presetId } : undefined }, tools: { restrict() { return () => {}; } } } });
  const leader = makeAgent('sid-lead', 'lead', 'moss-team');
  const agentsService = { list: () => [leader], get: (id) => id === 'sid-lead' ? leader : null };
  const ctx = {
    on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) { if (name === 'agents') return agentsService; return undefined; },
    sessionController: { async prompt(request) { prompts.push(request); return { accepted: true }; } },
    logger: { warn() {} },
  };
  let raw = {
    sessionId: 'sid-lead', teamId: 'team-a', role: 'leader', memberId: 'm-lead', initialized: true, authorizable: true, code: 'authorizable', flags: [],
    authoritySeq: 10, leaderEpoch: 3, leaderMode: 'normal', leaderModeValid: true, toolPolicyRevision: 4,
    ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'policy-r9', configRevision: 5,
    constraintCapabilities: { ports: [{ type: 'moss.prompt.inject', version: 1 }, { type: 'moss.notify.send', version: 1 }] }, ruleSetDocument: document,
    promptOverrides: { 'constraint.board.maintain.v1': '面板定制：有 {inProgressCount} 项进行中' },
  };
  const client = {
    async constraintSupply() { return raw; },
    async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    resolveBinding: async (sid) => sid === 'sid-lead' ? { managed: true, teamId: 'team-a', role: 'leader' } : null,
    constraintStateDir: dir,
    constraints: { enabled: true, mode: 'enforce', supply: { mode: 'orleans', sessionId: 'sid-lead', teamId: 'team-a' }, projectionProvider: () => ({}) },
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  try {
    const custom = await state.constraintNotifyService.deliver({ teamId: 'team-a', target: { kind: 'leader', id: 'lead', sessionId: 'sid-lead' }, templateId: 'constraint.board.maintain.v1', reasonCode: 'INPROGRESS_WITHOUT_RUNNING_MEMBER', params: { inProgressCount: 3 }, idempotencyKey: 'm331-leader-override-1' });
    assert.equal(custom.status, 'applied');
    assert.equal(prompts.at(-1).content[0].text, '面板定制：有 3 项进行中');
    const memberDefault = await state.constraintNotifyService.deliver({ teamId: 'team-a', target: { kind: 'leader', id: 'lead', sessionId: 'sid-lead' }, templateId: 'constraint.leader.board-unread.v1', reasonCode: 'LEADER_BOARD_UNREAD', params: { actionableCount: 2 }, idempotencyKey: 'm331-leader-1' });
    assert.equal(memberDefault.status, 'applied');
    assert.equal(prompts.at(-1).content[0].text, '本轮尚未查看任务板，当前有 2 项待处理；请先查看任务树/事件，再决定派单或回复。');
  } finally {
    state.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('m331 settings UI exposes Chinese description and independent prompt editor markers', () => {
  const source = fs.readFileSync(new URL('../dsh-ui/legacy-client.js', import.meta.url), 'utf8');
  for (const marker of [
    '"data-moss-rule-description": rule.ruleId', '"data-moss-rule-prompt": rule.ruleId', '"data-moss-rule-prompt-input": rule.ruleId',
    '"data-moss-rule-prompt-state": rule.ruleId', '"data-moss-rule-prompt-save": rule.ruleId', '"data-moss-rule-prompt-reset": rule.ruleId',
    'placeholder: rule.defaultPromptText || "留空使用内置默认提示"', 'rule.promptOverridden === true ? "已定制" : "默认"',
    'validateConstraintPrompt', 'saveConstraintPrompt', 'resetConstraintPrompt', '"/moss-team/constraint-prompt"', 'Array.from(text).length > 500',
    'promptDraft', 'promptBusy', 'promptNotice',
  ]) assert.equal(source.includes(marker), true, marker);
  assert.equal(source.includes('promptText: checked.promptText, revision: rules.configRevision'), true);
  assert.equal(source.includes('rule.promptCustomizable === true && editingPrompt ? h("div", { "data-moss-rule-prompt": rule.ruleId'), true);
});
