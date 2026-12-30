import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXED_TOOL_NAMES, LEADER_REST_TOOL_NAMES } from '../adapter/constants.js';
import {
  DEFAULT_ALLOWED_PRESETS, DMT_TOOL_NAMES, MOSS_SCOPED_TOOL_NAMES, ROLE_VISIBLE_TOOLS, ROLE_VISIBLE_SCOPED_TOOLS, TEAM_TASK_TOOL_NAMES, visibleToolsForRole, hiddenToolsForRole, visibleScopedToolsForRole, hiddenScopedToolsForRole, readAgentPreset, createDmtToolScope,
} from '../adapter/tool-scope.js';
import { attachHost } from '../adapter/host-plugin.js';
import { normalizeAuthority, restrictAllowList, evaluateLeaderTool } from '../adapter/leader-mode-policy.js';

test('tool scope is reentrancy-safe for synchronous tools/change emitters across restrict, lift, round-trip, multi-agent and dispose', async () => {
  const listeners = new Set();
  const emit = () => { for (const listener of [...listeners]) listener(); };
  const makeSyncAgent = (sessionId, presetId) => {
    const holder = { value: presetId };
    const calls = [];
    let depth = 0;
    let maxDepth = 0;
    const agent = {
      id: sessionId,
      session: { id: sessionId },
      ctx: {
        reflect: { get: service => service === 'agentPresets' ? { composedPreset: () => holder.value } : undefined },
        tools: {
          restrict(options) {
            depth += 1; maxDepth = Math.max(maxDepth, depth);
            calls.push({ kind: 'restrict', options: structuredClone(options) });
            emit();
            depth -= 1;
            return () => {
              depth += 1; maxDepth = Math.max(maxDepth, depth);
              calls.push({ kind: 'lift', options: structuredClone(options) });
              emit();
              depth -= 1;
            };
          },
        },
      },
    };
    return { agent, holder, calls, maxDepth: () => maxDepth };
  };
  const { ctx } = makeCtx();
  const first = makeSyncAgent('sync-a', 'moss-team');
  const second = makeSyncAgent('sync-b', 'moss-team');
  const agents = [first.agent, second.agent];
  let emitCount = 0;
  const roleBySid = { 'sync-a': 'developer', 'sync-b': 'developer' };
  const scope = createDmtToolScope({ ctx, getAgents: () => agents, resolveBinding: async sid => ({ managed: true, role: roleBySid[sid] }) });
  listeners.add(() => { emitCount += 1; void scope.syncAll(); });
  await scope.syncAgent(first.agent);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(first.maxDepth(), 1, 'synchronous restrict emitter must not recurse');
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0].kind, 'restrict');
  assert.equal(first.calls[0].options.deny.length > 0, true);
  const firstDiagnostics = scope.diagnostics();
  assert.equal(firstDiagnostics.restricted >= 1, true);
  assert.equal(firstDiagnostics.restrictFailed, 0);
  assert.equal(emitCount < 20, true, 'synchronous emitter event count stays bounded');
  const callsOnce = first.calls.length;
  const emitsOnce = emitCount;
  await scope.syncAll();
  await Promise.resolve();
  assert.equal(first.calls.length, callsOnce, 'same signature is a no-op after restrict');
  assert.equal(emitCount, emitsOnce, 'no extra emitter events for unchanged sync');
  roleBySid['sync-a'] = 'leader';
  await scope.syncAgent(first.agent);
  await scope.syncAll();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(first.calls.some(call => call.kind === 'lift'), true, 'changing role lifts previous restriction');
  assert.equal(first.calls.filter(call => call.kind === 'restrict').length, 1, 'leader role exposes all scoped tools so only lift is needed');
  assert.equal(first.maxDepth(), 1);
  roleBySid['sync-a'] = 'standard';
  first.holder.value = 'standard';
  await scope.syncAgent(first.agent);
  await Promise.resolve(); await Promise.resolve();
  const lastRestrict = first.calls.filter(call => call.kind === 'restrict').at(-1);
  assert.equal(lastRestrict.options.deny.length, ALL_SCOPED.length, 'unrestricted moss-team preset change restricts all scoped tools');
  first.holder.value = 'moss-team';
  await scope.syncAgent(first.agent);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(first.calls.filter(call => call.kind === 'restrict').length <= 3, true, 'standard/moss-team round-trips keep restrict calls bounded');
  assert.equal(first.maxDepth(), 1);
  await scope.syncAll();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(second.calls.length, 1, 'second agent synchronized once with synchronous emitter and stays restricted');
  assert.equal(second.maxDepth(), 1);
  assert.equal(emitCount < 40, true);
  scope.dispose();
  assert.equal(second.calls.at(-1).kind, 'lift');
  assert.equal(scope.diagnostics().trackedAgents, 0);
  await scope.syncAgent(first.agent);
  assert.equal(first.calls.at(-1).kind, 'lift', 'disposed scope does not re-restrict');
});

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const ALL_DMT = [...FIXED_TOOL_NAMES, ...LEADER_REST_TOOL_NAMES];
const ALL_SCOPED = [...MOSS_SCOPED_TOOL_NAMES];

function makeAgent(sessionId, presetId, { name = undefined, restrictEnabled = true, presetMode = 'ok', presetHolder = null } = {}) {
  const restrictCalls = [];
  const lifts = [];
  const holder = presetHolder ?? { value: presetId };
  const agent = {
    id: sessionId,
    name,
    session: { id: sessionId },
    ctx: {
      reflect: {
        get(service) {
          if (service !== 'agentPresets') return undefined;
          if (presetMode === 'unavailable') return undefined;
          if (presetMode === 'error-read') throw new Error('registry unavailable');
          return {
            composedPreset() {
              if (presetMode === 'error-call') throw new Error('composedPreset failed');
              if (presetMode === 'unknown') return undefined;
              return holder.value;
            },
          };
        },
      },
      tools: restrictEnabled
        ? {
            restrict(options) {
              restrictCalls.push(structuredClone(options));
              return () => { lifts.push(options); };
            },
          }
        : {},
    },
  };
  return { agent, restrictCalls, lifts, holder };
}

function makeCtx() {
  let guardFn = null;
  let guardDisposed = 0;
  const registered = [];
  const ctx = {
    tools: {
      register(def) { registered.push(def); return () => {}; },
      guard(fn) { guardFn = fn; return () => { guardDisposed += 1; }; },
    },
  };
  return { ctx, getGuard: () => guardFn, getGuardDisposed: () => guardDisposed, registered };
}

test('preset guard: only moss-team allowed; standard/other/unknown/error/unavailable/no-agent/child-standard fail closed; non-dmt untouched', async () => {
  const { ctx, getGuard, getGuardDisposed } = makeCtx();
  const warnings = [];
  const scope = createDmtToolScope({ ctx, resolveBinding: async () => null, onWarning: (code, message) => warnings.push({ code, message }) });
  assert.equal(scope.enabled, true);
  const guard = getGuard();
  assert.equal(typeof guard, 'function');
  assert.deepEqual([...DEFAULT_ALLOWED_PRESETS], ['moss-team']);
  assert.deepEqual(DMT_TOOL_NAMES, ALL_DMT);

  const standard = makeAgent('std-1', 'standard');
  const other = makeAgent('other-1', 'mypreset');
  const leader = makeAgent('lead-1', 'moss-team');
  const unknown = makeAgent('unk-1', undefined, { presetMode: 'unknown' });
  const errorCall = makeAgent('err-call', undefined, { presetMode: 'error-call' });
  const errorRead = makeAgent('err-read', undefined, { presetMode: 'error-read' });
  const unavailable = makeAgent('unavail', undefined, { presetMode: 'unavailable' });
  const childStandard = { ...makeAgent('child-std', 'standard').agent, parentSessionId: 'std-1', role: 'member' };

  assert.match(guard({ name: 'dmt_list', agent: standard.agent }), /不在预设/);
  assert.match(guard({ name: 'dmt_create', agent: other.agent }), /不在预设/);
  assert.match(guard({ name: 'dmt_summary', agent: unknown.agent }), /无法确认当前预设/);
  assert.match(guard({ name: 'dmt_list', agent: errorCall.agent }), /无法确认当前预设/);
  assert.match(guard({ name: 'dmt_list', agent: errorRead.agent }), /无法确认当前预设/);
  assert.match(guard({ name: 'dmt_list', agent: unavailable.agent }), /无法确认当前预设/);
  assert.match(guard({ name: 'dmt_list', agent: null }), /缺少可信 agent 上下文/);
  assert.match(guard({ name: 'dmt_list', agent: childStandard }), /不在预设/);
  assert.match(guard({ name: 'team_member', agent: standard.agent }), /不在预设/);
  assert.match(guard({ name: 'team_task_list', agent: standard.agent }), /不在预设/);
  assert.match(guard({ name: 'team_member', agent: childStandard }), /不在预设/);
  assert.match(guard({ name: 'team_member', agent: null }), /缺少可信 agent 上下文/);
  assert.equal(guard({ name: 'dmt_list', agent: leader.agent }), undefined);
  assert.equal(guard({ name: 'team_member', agent: leader.agent }), undefined);
  assert.equal(guard({ name: 'team_task_list', agent: leader.agent }), undefined);
  assert.equal(guard({ name: 'send_message', agent: standard.agent }), undefined, 'upstream shared subagent tools stay untouched');
  assert.equal(guard({ name: 'read', agent: standard.agent }), undefined);
  assert.equal(guard({ name: 'bash', agent: unknown.agent }), undefined);
  assert.equal(scope.diagnostics().guarded >= 9, true);

  const dmtNoAgent = await scope.syncAgent(null);
  assert.equal(dmtNoAgent.applied, false);
  assert.equal(scope.diagnostics().installed, true);
  scope.dispose();
  assert.equal(getGuardDisposed(), 1);
});

test('role visibility: standard/unknown deny all 36; moss leader all; member/reviewer narrowed with new read tools; unknown role degrades to member; restrict/lift idempotent', async () => {
  const { ctx, getGuard } = makeCtx();
  const bindings = new Map([
    ['lead', { managed: true, teamId: 'team-a', role: 'leader' }],
    ['dev', { managed: true, teamId: 'team-a', role: 'developer' }],
    ['ana', { managed: true, teamId: 'team-a', role: 'analyst' }],
    ['rev', { managed: true, teamId: 'team-a', role: 'reviewer' }],
    ['guest', { managed: true, teamId: 'team-a', role: 'guest' }],
  ]);
  const scope = createDmtToolScope({ ctx, resolveBinding: async (sid) => bindings.get(sid) ?? null });
  const guard = getGuard();

  const standard = makeAgent('std', 'standard');
  await scope.syncAgent(standard.agent, { role: 'leader' });
  assert.deepEqual(standard.restrictCalls.at(-1).deny, ALL_SCOPED);
  assert.match(guard({ name: 'dmt_list', agent: standard.agent }), /不在预设/);

  const unknownPreset = makeAgent('unk', undefined, { presetMode: 'unknown' });
  await scope.syncAgent(unknownPreset.agent);
  assert.deepEqual(unknownPreset.restrictCalls.at(-1).deny, ALL_SCOPED);
  assert.match(guard({ name: 'dmt_tree', agent: unknownPreset.agent }), /无法确认当前预设/);

  const leader = makeAgent('lead', 'moss-team');
  await scope.syncAgent(leader.agent);
  assert.equal(leader.restrictCalls.length, 0);
  for (const name of ALL_DMT) assert.equal(guard({ name, agent: leader.agent }), undefined, name);

  const member = makeAgent('dev', 'moss-team');
  await scope.syncAgent(member.agent);
  const memberDeny = member.restrictCalls.at(-1).deny;
  assert.equal(memberDeny.includes('dmt_list'), false);
  assert.equal(memberDeny.includes('dmt_tree'), false);
  assert.equal(memberDeny.includes('dmt_events'), false);
  assert.equal(memberDeny.includes('dmt_content_read'), false);
  for (const allowed of ['dmt_summary', 'dmt_list', 'dmt_detail', 'dmt_tree', 'dmt_events', 'dmt_content_read', 'dmt_start', 'dmt_progress', 'dmt_complete', 'dmt_submit', 'dmt_block', 'dmt_unblock', 'dmt_comment', 'dmt_report_bug']) {
    assert.equal(memberDeny.includes(allowed), false, 'member visible ' + allowed);
    assert.equal(guard({ name: allowed, agent: member.agent }), undefined, 'guard allows member ' + allowed);
  }
  for (const forbidden of ['dmt_create', 'dmt_change', 'dmt_arrange', 'dmt_move', 'dmt_remove', 'dmt_archive', 'dmt_accept', 'dmt_reopen', 'dmt_stage_to', 'dmt_discussion_read', 'dmt_discussion_write', 'dmt_export', 'dmt_session_reset', 'dmt_agent_archive', 'dmt_board_init', 'dmt_board_maintain', 'dmt_report_issue', 'dmt_archivable', 'dmt_purge', ...LEADER_REST_TOOL_NAMES]) {
    assert.equal(memberDeny.includes(forbidden), true, 'member hidden ' + forbidden);
    assert.match(guard({ name: forbidden, agent: member.agent }), /超出当前团队角色/, 'guard denies member ' + forbidden);
  }
  for (const name of TEAM_TASK_TOOL_NAMES) {
    assert.equal(memberDeny.includes(name), false);
    assert.equal(guard({ name, agent: member.agent }), undefined);
  }
  assert.equal(memberDeny.includes('team_member'), true);
  assert.match(guard({ name: 'team_member', agent: member.agent }), /超出当前团队角色/);
  assert.equal(guard({ name: 'send_message', agent: member.agent }), undefined, 'shared send_message is governed by upstream subagent service, not dmt guard');
  assert.equal(memberDeny.length, ALL_SCOPED.length - ROLE_VISIBLE_SCOPED_TOOLS.member.length);

  const analyst = makeAgent('ana', 'moss-team');
  await scope.syncAgent(analyst.agent);
  assert.deepEqual(analyst.restrictCalls.at(-1).deny, memberDeny);

  const reviewer = makeAgent('rev', 'moss-team');
  await scope.syncAgent(reviewer.agent);
  const reviewerDeny = reviewer.restrictCalls.at(-1).deny;
  for (const allowed of ['dmt_accept', 'dmt_reopen', 'dmt_list', 'dmt_tree', 'dmt_events', 'dmt_content_read', 'dmt_start', 'dmt_progress', 'dmt_complete', 'dmt_submit', 'dmt_block', 'dmt_unblock', 'dmt_comment', 'dmt_report_bug']) assert.equal(reviewerDeny.includes(allowed), false, 'reviewer visible ' + allowed);
  for (const forbidden of ['dmt_create', 'dmt_change', 'dmt_arrange', 'dmt_archive', 'dmt_purge', 'dmt_discussion_read', 'dmt_discussion_write', 'dmt_session_reset', 'dmt_board_maintain']) assert.equal(reviewerDeny.includes(forbidden), true, 'reviewer hidden ' + forbidden);
  assert.equal(guard({ name: 'dmt_accept', agent: reviewer.agent }), undefined);
  for (const name of TEAM_TASK_TOOL_NAMES) assert.equal(reviewerDeny.includes(name), false);
  assert.equal(reviewerDeny.includes('team_member'), true);
  assert.match(guard({ name: 'team_member', agent: reviewer.agent }), /超出当前团队角色/);
  assert.match(guard({ name: 'dmt_create', agent: reviewer.agent }), /超出当前团队角色/);

  const guest = makeAgent('guest', 'moss-team');
  await scope.syncAgent(guest.agent);
  assert.deepEqual(guest.restrictCalls.at(-1).deny, memberDeny);
  assert.match(guard({ name: 'dmt_create', agent: guest.agent }), /超出当前团队角色/);

  const before = member.restrictCalls.length;
  await scope.syncAgent(member.agent);
  assert.equal(member.restrictCalls.length, before, 'idempotent same signature');
  member.holder.value = 'standard';
  await scope.syncAgent(member.agent);
  assert.equal(member.lifts.length >= 1, true);
  assert.deepEqual(member.restrictCalls.at(-1).deny, ALL_SCOPED);
  assert.match(guard({ name: 'dmt_list', agent: member.agent }), /不在预设/);
  member.holder.value = 'moss-team';
  await scope.syncAgent(member.agent);
  assert.deepEqual(member.restrictCalls.at(-1).deny, memberDeny);
  scope.dispose();
  assert.equal(leader.restrictCalls.length, 0);
  assert.equal(member.lifts.length >= 2, true);
});

test('scope degradation: tools.restrict unavailable keeps execution guard role denial; tools.guard unavailable disables scope without affecting legacy fakes', async () => {
  const { ctx, getGuard } = makeCtx();
  const bindings = new Map([['dev-no-restrict', { managed: true, teamId: 'team-a', role: 'developer' }], ['lead-no-restrict', { managed: true, teamId: 'team-a', role: 'leader' }]]);
  const scope = createDmtToolScope({ ctx, resolveBinding: async (sid) => bindings.get(sid) ?? null, onWarning: () => {} });
  const guard = getGuard();
  const member = makeAgent('dev-no-restrict', 'moss-team', { restrictEnabled: false });
  const result = await scope.syncAgent(member.agent);
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'tools_restrict_unavailable');
  assert.match(guard({ name: 'dmt_create', agent: member.agent }), /超出当前团队角色/);
  assert.equal(guard({ name: 'dmt_list', agent: member.agent }), undefined);
  const leader = makeAgent('lead-no-restrict', 'moss-team', { restrictEnabled: false });
  const leaderResult = await scope.syncAgent(leader.agent);
  assert.equal(leaderResult.applied, true);
  assert.equal(leaderResult.restricted, false);
  assert.equal(guard({ name: 'dmt_create', agent: leader.agent }), undefined);
  assert.equal(scope.diagnostics().restrictFailed >= 1, true);
  scope.dispose();

  const plainCtx = { tools: { register() { return () => {}; } } };
  const plain = createDmtToolScope({ ctx: plainCtx });
  assert.equal(plain.enabled, false);
  assert.equal(plain.guard({ name: 'dmt_list', agent: member.agent }), undefined);
  assert.equal((await plain.syncAgent(member.agent)).applied, false);
  plain.dispose();
});

test('host-plugin wiring: existing/new agents sync visibility, preset changes lift and reapply, executing guard works, dispose cleans up', async () => {
  class FakeHarnessError extends Error {}
  const handlers = new Map();
  const on = (event, listener) => {
    if (!handlers.has(event)) handlers.set(event, []);
    handlers.get(event).push(listener);
    return () => {};
  };
  const { ctx: baseCtx, getGuard, getGuardDisposed, registered } = makeCtx();
  const leader = makeAgent('s-leader', 'moss-team');
  const standard = makeAgent('s-standard', 'standard');
  const agents = [leader.agent, standard.agent];
  const ctx = {
    ...baseCtx,
    on,
    get(name) {
      if (name === 'agents') return { list: () => agents };
      return undefined;
    },
  };
  const client = {
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async authorityStatus() { return null; },
  };
  const bindings = new Map([['s-leader', { managed: true, teamId: 'team-a', role: 'leader' }], ['s-standard', { managed: true, teamId: 'team-a', role: 'leader' }], ['s-new-member', { managed: true, teamId: 'team-a', role: 'developer' }]]);
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, forwardHooks: true, registerTools: true, attachPrompts: false, leaderModePolicy: false,
    resolveBinding: async (sid) => bindings.get(sid) ?? null, spoolPath: path.join(os.tmpdir(), 'moss-tool-scope-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  assert.equal(state.toolScope.enabled, true);
  assert.equal(registered.length, 37);
  assert.equal(state.toolDefinitions.length, 37);
  assert.deepEqual(standard.restrictCalls.at(-1).deny, ALL_SCOPED);
  assert.equal(leader.restrictCalls.length, 0);
  const guard = getGuard();
  assert.match(guard({ name: 'dmt_list', agent: standard.agent }), /不在预设/);
  assert.equal(guard({ name: 'dmt_list', agent: leader.agent }), undefined);

  const pre = handlers.get('tools/pre-execute')[0];
  const allowed = await pre({ callId: 'c-lead', name: 'dmt_list', arguments: { prompt: 'RAW_SHOULD_NOT_LEAK' }, agent: leader.agent }, async () => ({ kind: 'allow' }));
  assert.equal(allowed.kind, 'allow');

  const newMember = makeAgent('s-new-member', 'moss-team');
  agents.push(newMember.agent);
  for (const listener of handlers.get('agent/created') ?? []) listener({ agent: newMember.agent });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(newMember.restrictCalls.length >= 1, true);
  assert.equal(newMember.restrictCalls.at(-1).deny.includes('dmt_create'), true);
  assert.equal(newMember.restrictCalls.at(-1).deny.includes('dmt_list'), false);
  assert.match(guard({ name: 'dmt_create', agent: newMember.agent }), /超出当前团队角色/);

  standard.holder.value = 'moss-team';
  for (const hookName of ['tools/change', 'agent-preset/selected']) {
    for (const listener of handlers.get(hookName) ?? []) listener();
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(standard.lifts.length >= 1, true);
  assert.equal(standard.restrictCalls.length, 1, 'leader needs no role deny restriction after preset switch');
  assert.equal(guard({ name: 'dmt_create', agent: standard.agent }), undefined);
  assert.equal(guard({ name: 'dmt_list', agent: standard.agent }), undefined);

  state.dispose();
  assert.equal(getGuardDisposed(), 1);
  assert.equal(state.toolScope.diagnostics().trackedAgents, 0);
  assert.equal(newMember.lifts.length >= 1, true);
});

test('bundle patch static completeness: self-activating host entry + full moss-team preset with native tools, no unavailable package subpaths', () => {
  const patch = fs.readFileSync(path.join(nodeDir, 'cordis.patch.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal((patch.match(/- id: dsh-moss-team\b/g) ?? []).length, 1, 'exactly one global host entry');
  assert.match(patch, /id: dsh-moss-team\n\s+name: '@550w\/dsh-moss-team'/);
  const packageSubpaths = [...patch.matchAll(/@550w\/dsh-moss-team\/[A-Za-z0-9._-]+/g)].map(match => match[0]);
  assert.deepEqual(packageSubpaths.sort(), ['@550w/dsh-moss-team/preset-closing', '@550w/dsh-moss-team/preset-identity', '@550w/dsh-moss-team/tool-team-member'], 'only approved package subpaths are bundled');
  assert.equal((patch.match(/@550w\/dsh-moss-team\/tool-team-member/g) ?? []).length, 1);
  assert.match(patch, /- id: tool-subagent-control\s+name: '@deepseek-ai\/dsh-tool-subagent-control'\s+config:\s+interrupt: true/);
  assert.match(patch, /- id: tool-team-member\s+name: '@550w\/dsh-moss-team\/tool-team-member'/);
  assert.equal(patch.includes('@550w/dsh-moss-team/preset-compact'), false);
  assert.equal(patch.includes('@550w/dsh-moss-team/task-tool-guard'), false);
  assert.equal(patch.includes('moss-team-host'), false);
  assert.equal(patch.includes('moss-legacy-ui'), false);
  assert.match(patch, /id: preset-moss-team/);
  assert.match(patch, /name: '@deepseek-ai\/dsh-agent-preset'/);
  assert.match(patch, /id: moss-team/);
  assert.match(patch, /name: 团队模式/);
  const nativePlugins = [
    '@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-present',
    '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-subagent-control',
    '@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-tool-agent-team', '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-web',
    '@deepseek-ai/dsh-tool-cordis', '@deepseek-ai/dsh-tool-document', '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-command-compact', '@deepseek-ai/dsh-compaction-tool-result-pruner', '@deepseek-ai/dsh-terminal', '@deepseek-ai/dsh-terminal-bash',
    '@deepseek-ai/dsh-tool-bash-persistent', '@deepseek-ai/dsh-tool-pwsh-persistent',
    '@550w/dsh-moss-team/preset-identity', '@550w/dsh-moss-team/preset-closing', '@550w/dsh-moss-team/tool-team-member',
  ];
  for (const plugin of nativePlugins) assert.equal(patch.includes(`name: '${plugin}'`), true, 'missing preset plugin ' + plugin);
  assert.equal(patch.includes('workflowEngine: true'), true);
  assert.equal(patch.includes('planMode: true'), true);
  assert.equal(patch.includes('compaction: true'), true);
  assert.equal(patch.includes('toolResultPruner: true'), true);
  assert.equal(patch.includes('terminals: true'), true);
  assert.equal(patch.includes('process.platform !== \'win32\''), true);
});

test('static tool visibility matrix: moss-team leader/member/reviewer x modes normal/commander/hero vs standard/unknown preset', () => {
  const leaderVisible = new Set(visibleToolsForRole('leader'));
  const memberVisible = new Set(visibleToolsForRole('member'));
  const reviewerVisible = new Set(visibleToolsForRole('reviewer'));
  assert.equal(leaderVisible.size, 36);
  assert.equal(memberVisible.size, 14);
  assert.equal(reviewerVisible.size, 16);
  assert.equal([...memberVisible].every((name) => leaderVisible.has(name)), true);
  assert.equal([...reviewerVisible].every((name) => leaderVisible.has(name)), true);
  for (const role of ['leader', 'member', 'reviewer']) {
    const visible = visibleToolsForRole(role);
    const hidden = hiddenToolsForRole(role);
    assert.equal(visible.length + hidden.length, 36);
    assert.equal(visible.some((name) => hidden.includes(name)), false);
  }
  assert.equal(hiddenToolsForRole('guest').length, hiddenToolsForRole('member').length, 'unknown moss role degrades to member');
  assert.deepEqual(hiddenToolsForRole('leader'), []);
  assert.equal(hiddenToolsForRole('member').includes('dmt_tree'), false);
  assert.equal(hiddenToolsForRole('member').includes('dmt_events'), false);
  assert.equal(hiddenToolsForRole('member').includes('dmt_content_read'), false);
  assert.equal(hiddenToolsForRole('reviewer').includes('dmt_accept'), false);
  for (const name of LEADER_REST_TOOL_NAMES) {
    assert.equal(leaderVisible.has(name), true);
    assert.equal(hiddenToolsForRole('leader').includes(name), false);
    assert.equal(hiddenToolsForRole('member').includes(name), true);
    assert.equal(hiddenToolsForRole('reviewer').includes(name), true);
    assert.equal(hiddenScopedToolsForRole('member').includes(name), true);
    assert.equal(hiddenScopedToolsForRole('reviewer').includes(name), true);
  }
  assert.equal(hiddenToolsForRole('reviewer').includes('dmt_create'), true);
  assert.equal(visibleScopedToolsForRole('leader').length, 41);
  assert.equal(visibleScopedToolsForRole('member').length, 18);
  assert.equal(visibleScopedToolsForRole('reviewer').length, 20);
  assert.equal(hiddenScopedToolsForRole('member').includes('team_member'), true);
  assert.equal(hiddenScopedToolsForRole('member').includes('team_task_list'), false);
  assert.equal(hiddenScopedToolsForRole('reviewer').includes('team_member'), true);
  assert.equal(hiddenScopedToolsForRole('reviewer').includes('team_task_create'), false);
  assert.deepEqual(hiddenScopedToolsForRole('leader'), []);
  for (const role of ['leader', 'member', 'reviewer']) {
    const visible = visibleScopedToolsForRole(role);
    const hidden = hiddenScopedToolsForRole(role);
    assert.equal(visible.length + hidden.length, ALL_SCOPED.length);
    assert.equal(visible.some((name) => hidden.includes(name)), false);
  }

  const inherited = [...ALL_DMT, 'read', 'bash', 'team_member', 'send_message', 'run_code', 'tdb_recall'];
  const commanderAuthority = normalizeAuthority({ sessionId: 's-matrix', teamId: 'team-a', role: 'leader', authorizable: true, leaderMode: 'commander', leaderModeValid: true, commanderWhitelist: ['dmt_list', 'dmt_create', 'dmt_*', 'tdb_recall', 'run_code'], heroToolBlacklist: ['dmt_arrange', 'team_member'], visibleFixedTools: ['dmt_list', 'dmt_create', 'dmt_arrange'] });
  const commanderAllow = restrictAllowList(commanderAuthority, inherited);
  assert.equal(commanderAllow.includes('dmt_list'), true);
  assert.equal(commanderAllow.includes('dmt_create'), true);
  assert.equal(commanderAllow.includes('dmt_arrange'), true);
  assert.equal(commanderAllow.includes('tdb_recall'), true);
  assert.equal(commanderAllow.includes('read'), false);
  assert.equal(commanderAllow.includes('bash'), false);
  assert.equal(commanderAllow.includes('team_member'), false);
  assert.equal(commanderAllow.includes('run_code'), false);
  assert.equal(evaluateLeaderTool(commanderAuthority, 'run_code').code, 'commander-run-code-forbidden');
  assert.equal(evaluateLeaderTool(commanderAuthority, 'team_member').code, 'commander-tool-forbidden');

  const heroAuthority = normalizeAuthority({ sessionId: 's-matrix', teamId: 'team-a', role: 'leader', authorizable: true, leaderMode: 'hero', leaderModeValid: true, heroToolBlacklist: ['dmt_arrange', 'team_member', 'send_message'], commanderWhitelist: null });
  const heroAllow = restrictAllowList(heroAuthority, inherited);
  assert.equal(heroAllow.includes('dmt_list'), true);
  assert.equal(heroAllow.includes('dmt_arrange'), false);
  assert.equal(heroAllow.includes('team_member'), false);
  assert.equal(heroAllow.includes('send_message'), false);
  assert.equal(heroAllow.includes('read'), true);
  assert.equal(heroAllow.includes('bash'), true);
  assert.equal(heroAllow.includes('run_code'), true);
  assert.equal(evaluateLeaderTool(heroAuthority, 'dmt_arrange').code, 'hero-tool-forbidden');
  assert.equal(evaluateLeaderTool(heroAuthority, 'team_member').code, 'hero-tool-forbidden');
  assert.equal(evaluateLeaderTool(heroAuthority, 'dmt_list').allowed, true);

  const normalAuthority = normalizeAuthority({ sessionId: 's-matrix', teamId: 'team-a', role: 'leader', authorizable: true, leaderMode: 'normal', leaderModeValid: true });
  assert.equal(restrictAllowList(normalAuthority, inherited), null, 'normal keeps full inherited surface');
  assert.equal(evaluateLeaderTool(normalAuthority, 'run_code').allowed, true);
  const memberAuthority = normalizeAuthority({ sessionId: 's-matrix', teamId: 'team-a', role: 'member', authorizable: true, leaderMode: 'hero', leaderModeValid: true, heroToolBlacklist: ['dmt_list'] });
  assert.equal(restrictAllowList(memberAuthority, inherited), null, 'client/role mode policy does not narrow member roles');
  assert.equal(evaluateLeaderTool(memberAuthority, 'dmt_list').allowed, true);

  assert.equal(hiddenToolsForRole('leader').some((name) => name.startsWith('dmt_')), false);
  assert.equal(hiddenToolsForRole('member').length + ROLE_VISIBLE_TOOLS.member.length, DMT_TOOL_NAMES.length);
});

test('tool scope dispose during resolveBinding never restricts or retains state', async () => {
  const { ctx } = makeCtx();
  const made = makeAgent('dispose-resolve', 'moss-team');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const scope = createDmtToolScope({ ctx, resolveBinding: () => gate });
  const pending = scope.syncAgent(made.agent);
  scope.dispose();
  release({ role: 'developer', managed: true });
  const result = await pending;
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'disposed');
  assert.equal(made.restrictCalls.length, 0);
  assert.equal(scope.diagnostics().trackedAgents, 0);
});

test('tool scope dispose inside synchronous restrict emitter lifts returned disposer exactly once', async () => {
  const { ctx } = makeCtx();
  const made = makeAgent('dispose-restrict', 'moss-team');
  let scope;
  let restrictCalls = 0;
  let lifts = 0;
  made.agent.ctx.tools.restrict = (options) => {
    restrictCalls += 1;
    scope.dispose();
    return () => { lifts += 1; };
  };
  scope = createDmtToolScope({ ctx, resolveBinding: async () => ({ role: 'developer', managed: true }) });
  const result = await scope.syncAgent(made.agent);
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'disposed');
  assert.equal(restrictCalls, 1);
  assert.equal(lifts, 1);
  assert.equal(scope.diagnostics().trackedAgents, 0);
});

test('tool scope liftAgent suppresses synchronous lift emitter syncAll and late background sync until explicit reactivation', async () => {
  const { ctx } = makeCtx();
  const made = makeAgent('lift-reentry', 'moss-team');
  let scope;
  let emitted = 0;
  const emit = () => { emitted += 1; void scope.syncAll(); };
  made.agent.ctx.tools.restrict = (options) => {
    made.restrictCalls.push(structuredClone(options));
    emit();
    return () => { made.lifts.push(structuredClone(options)); emit(); };
  };
  scope = createDmtToolScope({ ctx, getAgents: () => [made.agent], resolveBinding: async () => ({ role: 'developer', managed: true }) });
  await scope.syncAgent(made.agent);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(made.restrictCalls.length, 1);
  scope.liftAgent(made.agent);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(made.lifts.length, 1);
  assert.equal(made.restrictCalls.length, 1);
  assert.equal(scope.diagnostics().trackedAgents, 0);
  assert.equal((await scope.syncAgent(made.agent)).reason, 'agent_lifted');
  assert.equal(made.restrictCalls.length, 1);
  const reactivated = await scope.syncAgent(made.agent, { reactivate: true });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(reactivated.applied, true);
  assert.equal(made.restrictCalls.length, 2);
  assert.equal(scope.diagnostics().trackedAgents, 1);
});

test('whenIdle resolves promptly on dispose and never leaves a hanging visibility waiter', async () => {
  const { ctx } = makeCtx();
  const made = makeAgent('idle-dispose', 'moss-team');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const scope = createDmtToolScope({ ctx, resolveBinding: () => gate });
  const pending = scope.syncAgent(made.agent);
  let settled = false;
  const idle = scope.whenIdle('idle-dispose').then(() => { settled = true; });
  scope.dispose();
  await Promise.race([idle, new Promise((_, reject) => setTimeout(() => reject(new Error('whenIdle hung after dispose')), 100))]);
  assert.equal(settled, true);
  release({ role: 'developer', managed: true });
  const result = await pending;
  assert.equal(result.reason, 'disposed');
  assert.equal(made.restrictCalls.length, 0);
  assert.equal(scope.diagnostics().trackedAgents, 0);
});

test('attachHost preExecute fails closed when synchronous restrict disposes the scope and never calls next', async () => {
  class FakeHarnessError extends Error {}
  const handlers = new Map();
  const on = (event, listener) => { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(listener); return () => {}; };
  const { ctx: baseCtx } = makeCtx();
  const member = makeAgent('s-dispose-pre', 'moss-team');
  const agents = [];
  const ctx = { ...baseCtx, on, get(name) { if (name === 'agents') return { list: () => agents }; return undefined; } };
  const client = {
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async authorityStatus() { return null; },
  };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, forwardHooks: true, registerTools: false, attachPrompts: false, leaderModePolicy: false,
    resolveBinding: async (sid) => sid === 's-dispose-pre' ? { managed: true, teamId: 'team-a', role: 'developer' } : null,
    spoolPath: path.join(os.tmpdir(), 'moss-tool-scope-dispose-pre-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  let lifted = 0;
  member.agent.ctx.tools.restrict = (options) => {
    member.restrictCalls.push(structuredClone(options));
    state.toolScope.dispose();
    return () => { lifted += 1; };
  };
  const pre = handlers.get('tools/pre-execute')[0];
  let nextCalled = 0;
  await assert.rejects(
    () => pre({ callId: 'c-dispose', name: 'dmt_create', arguments: {}, agent: member.agent }, async () => { nextCalled += 1; return { kind: 'allow' }; }),
    error => /停止|可见性/.test(String(error?.message || error)),
  );
  assert.equal(nextCalled, 0);
  assert.equal(member.restrictCalls.length, 1);
  assert.equal(lifted, 1);
  assert.equal(state.toolScope.diagnostics().trackedAgents, 0);
  state.dispose();
});

test('tool scope treats inactive Cordis context restrict as benign skip without hiding real restrict failures', async () => {
  const { ctx } = makeCtx();
  const made = makeAgent('inactive-scope', 'moss-team');
  let inactive = true;
  made.agent.ctx.tools.restrict = (options) => {
    if (inactive) throw new Error('cannot create effect on inactive context');
    made.restrictCalls.push(structuredClone(options));
    return () => { made.lifts.push(structuredClone(options)); };
  };
  const warnings = [];
  const scope = createDmtToolScope({ ctx, resolveBinding: async () => ({ role: 'developer', managed: true }), onWarning: (code) => warnings.push(code) });
  const skipped = await scope.syncAgent(made.agent);
  assert.equal(skipped.applied, false);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'agent_inactive');
  assert.equal(scope.diagnostics().restrictFailed, 0);
  assert.equal(scope.diagnostics().inactiveSkipped, 1);
  assert.equal(scope.diagnostics().trackedAgents, 0);
  assert.equal(warnings.includes('dmt_tool_scope_restrict_failed'), false);
  inactive = false;
  const recovered = await scope.syncAgent(made.agent);
  assert.equal(recovered.applied, true);
  assert.equal(scope.diagnostics().trackedAgents, 1);
  scope.liftAgent(made.agent);
  inactive = true;
  const again = makeAgent('real-failure', 'moss-team');
  again.agent.ctx.tools.restrict = () => { throw new Error('restriction backend exploded'); };
  const failed = await scope.syncAgent(again.agent);
  assert.equal(failed.applied, false);
  assert.equal(failed.reason, 'restrict_failed');
  assert.equal(scope.diagnostics().restrictFailed, 1);
  assert.equal(warnings.includes('dmt_tool_scope_restrict_failed'), true);
  scope.dispose();
});
