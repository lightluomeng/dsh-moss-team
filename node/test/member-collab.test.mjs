import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as toolMember from '../adapter/tool-team-member.js';
import { attachTeamAutoEnable } from '../adapter/team-auto-enable.js';
import { memberIdentityOf, isValidTeamMemberName, createMemberBindingResolver } from '../adapter/member-bindings.js';
import { attachHost } from '../adapter/host-plugin.js';
import { MOSS_SCOPED_TOOL_NAMES, TEAM_TASK_TOOL_NAMES, createDmtToolScope } from '../adapter/tool-scope.js';
import { workspaceTeamIdOf, workspaceKeyOf } from '../adapter/workspace-team.js';
import { DEFAULT_PROMPTS_DIR, normalizePromptRole } from '../adapter/prompt-composer.js';

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const seed = (name) => fs.readFileSync(path.join(DEFAULT_PROMPTS_DIR, name), 'utf8').trim();

function eventBus() {
  const handlers = new Map();
  return {
    handlers,
    on(event, callback) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(callback);
      return () => { handlers.get(event)?.delete(callback); if (handlers.get(event)?.size === 0) handlers.delete(event); };
    },
    emit(event, payload) { for (const callback of [...(handlers.get(event) ?? [])]) callback(payload); },
    async emitAsync(event, payload) { return Promise.all([...(handlers.get(event) ?? [])].map((callback) => callback(payload))); },
  };
}

function makeMemberAgent(sessionId, presetId, { name = undefined, events = [], sections = [] } = {}) {
  const restrictCalls = [];
  const lifts = [];
  const holder = { value: presetId };
  const agent = {
    id: sessionId,
    name,
    session: { id: sessionId, header: { name }, snapshotEvents: () => events },
    ctx: {
      reflect: {
        get(service) {
          if (service !== 'agentPresets') return undefined;
          return { composedPreset: () => holder.value };
        },
      },
      tools: {
        restrict(options) { restrictCalls.push(structuredClone(options)); return () => { lifts.push(options); }; },
      },
      systemPrompt: {
        section(options) { sections.push(options); return () => {}; },
      },
    },
  };
  return { agent, holder, restrictCalls, lifts, sections };
}

test('member identity: strict developer/analyst/reviewer-<n> names map to Host role + memberId; leader/unknown rejected', () => {
  assert.deepEqual(memberIdentityOf('developer-1'), { role: 'member', memberId: 'developer-1', roleName: 'developer' });
  assert.deepEqual(memberIdentityOf('analyst-2'), { role: 'member', memberId: 'analyst-2', roleName: 'analyst' });
  assert.deepEqual(memberIdentityOf('reviewer-3'), { role: 'reviewer', memberId: 'reviewer-3', roleName: 'reviewer' });
  assert.deepEqual(memberIdentityOf('lead/reviewer-4'), { role: 'reviewer', memberId: 'reviewer-4', roleName: 'reviewer' });
  for (const bad of ['lead', 'leader-1', 'developer-0', 'developer-x', 'analyst', '', null, undefined, 'developer-']) assert.equal(memberIdentityOf(bad), null, String(bad));
  for (const good of ['developer-1', 'analyst-2', 'reviewer-3']) assert.equal(isValidTeamMemberName(good), true, good);
  for (const bad of ['foo/developer-1', 'lead/reviewer-4', ' developer-1', 'developer-1 ', 'developer-1\n', 'developer-' + '1'.repeat(23), 'developer-' + '1'.repeat(33), 'developer-01', 'lead-1', '', null, undefined]) assert.equal(isValidTeamMemberName(bad), false, String(bad));
});

test('tool-team-member: real team_member handler calls subagents.startActivation(spawn), validates names/route/depth, fails closed without provider', async () => {
  assert.equal(toolMember.name, 'tool-team-member');
  assert.deepEqual(toolMember.inject, ['tools', 'subagents', 'systemPrompt']);
  assert.equal(toolMember.TEAM_MEMBER_TOOL, 'team_member');
  assert.equal(toolMember.TEAM_MEMBER_PROVIDER, 'spawn');
  const registered = [];
  const effects = [];
  const starts = [];
  const sections = [];
  const contexts = [];
  const handlers = new Map();
  let failStart = null;
  let invalidStarted = null;
  const provider = { name: 'spawn', capabilities: { agentOptions: true }, continuable: true };
  const ctx = {
    logger: { warnings: [], warn(message) { this.warnings.push(message); } },
    tools: { register(definition) { registered.push(definition); return () => {}; } },
    on(event, listener) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(listener); return () => {}; },
    effect(fn, label) { effects.push(label); return fn(); },
    get(name) { if (name === 'subagentModelSelection') return { defaultRoute: () => ({ provider: 'provider-a', model: 'model-a' }) }; return undefined; },
    systemPrompt: {
      getSectionOrder(order) { return order === 'TOOL_SUBAGENT' ? 2800 : undefined; },
      getContextOrder(order) { return order === 'SUBAGENT_DELEGATION' ? 120 : undefined; },
      section(options) { sections.push(options); return () => {}; },
      context(options) { contexts.push(options); return () => {}; },
    },
    subagents: {
      maxActiveSubagents: 4,
      resolveMaxDepth() { return 2; },
      getProvider(name) { return name === 'spawn' ? provider : undefined; },
      async startActivation(spec) {
        if (failStart) throw failStart;
        if (invalidStarted) return invalidStarted;
        starts.push(spec);
        return { name: spec.name, messageId: 'msg-1', activationId: 'act-1' };
      },
    },
  };
  assert.equal(toolMember.apply(ctx), true);
  assert.equal(registered.length, 1);
  const definition = registered[0];
  assert.equal(definition.name, 'team_member');
  assert.equal(typeof definition.execute, 'function');
  assert.equal(definition.guidance.section, 'tool:subagent');
  const parent = { id: 'parent-1', session: { id: 'sid-parent' } };
  const signal = new AbortController().signal;
  const result = await definition.execute({ name: 'developer-1', prompt: 'implement feature' }, { agent: parent, signal });
  assert.deepEqual(result, { kind: 'activation', name: 'developer-1' });
  assert.equal(starts.length, 1);
  assert.equal(starts[0].provider, 'spawn');
  assert.equal(starts[0].delivery, 'parent');
  assert.equal(starts[0].label, '');
  assert.equal(starts[0].name, 'developer-1');
  assert.deepEqual(starts[0].prompt, [{ type: 'text', text: 'implement feature' }]);
  assert.equal(starts[0].parent, parent);
  assert.equal(starts[0].signal, signal);
  assert.equal(starts[0].maxDepth, 2);
  assert.deepEqual(starts[0].agentOptions, { provider: 'provider-a', model: 'model-a' });

  await assert.rejects(() => definition.execute({ name: 'lead-1', prompt: 'x' }, { agent: parent }), /member name must be/);
  await assert.rejects(() => definition.execute({ name: 'developer-0', prompt: 'x' }, { agent: parent }), /member name must be/);
  for (const bad of ['foo/developer-1', 'lead/reviewer-4', ' developer-1', 'developer-1 ', 'developer-' + '1'.repeat(23), 'developer-' + '1'.repeat(33)]) {
    await assert.rejects(() => definition.execute({ name: bad, prompt: 'x' }, { agent: parent }), /member name must be a 1-32 character string/, bad);
  }
  await assert.rejects(() => definition.execute({ name: 'developer-1', prompt: 'x' }, {}), /requires a calling agent/);
  assert.equal(starts.length, 1, 'invalid calls never reach subagents.startActivation');
  failStart = new Error('capacity exceeded');
  await assert.rejects(() => definition.execute({ name: 'analyst-1', prompt: 'x' }, { agent: parent }), /capacity exceeded/);
  failStart = null;
  invalidStarted = {};
  await assert.rejects(() => definition.execute({ name: 'developer-2', prompt: 'x' }, { agent: parent }), /no activation name/);
  invalidStarted = null;
  assert.equal(typeof contexts[0].text, 'function');

  const noProviderRegistered = [];
  const noProviderHandlers = new Map();
  const unattached = {
    logger: { warnings: [], warn(message) { this.warnings.push(message); } },
    tools: { register(definition2) { noProviderRegistered.push(definition2); return () => {}; } },
    on(event, listener) { if (!noProviderHandlers.has(event)) noProviderHandlers.set(event, []); noProviderHandlers.get(event).push(listener); return () => {}; },
    effect(fn) { return fn(); },
    subagents: { getProvider() { return undefined; } },
  };
  assert.equal(toolMember.apply(unattached), false);
  assert.equal(noProviderRegistered.length, 0, 'no shell registration when spawn provider is absent');
  assert.equal(unattached.logger.warnings.some((message) => message.includes('spawn provider unavailable')), true);
  for (const listener of noProviderHandlers.get('subagent/provider-added') ?? []) listener(provider);
  assert.equal(noProviderRegistered.length, 1);
  for (const listener of noProviderHandlers.get('subagent/provider-removed') ?? []) listener('spawn');
  const afterAdd = noProviderRegistered.length;
  for (const listener of noProviderHandlers.get('subagent/provider-added') ?? []) listener('fork');
  assert.equal(noProviderRegistered.length, afterAdd, 'only spawn provider mounts team_member');
});

test('team-auto-enable: enables only moss-team roots through real agentTeams.setEnabled, skips standard/subagent/user-disabled/already-enabled, records failures', async () => {
  const bus = eventBus();
  const enabledCalls = [];
  const enabledSet = new Set();
  const services = { agentTeams: null, subagents: null, agents: null };
  const ctx = {
    on: bus.on,
    logger: { warn() {} },
    get(name) { return services[name] ?? undefined; },
  };
  const leader = makeMemberAgent('sid-leader', 'moss-team', { name: 'lead' });
  const standard = makeMemberAgent('sid-standard', 'standard', { name: 'lead' });
  const disabled = makeMemberAgent('sid-disabled', 'moss-team', { name: 'lead', events: [{ type: 'team/mode', data: { enabled: false } }] });
  const already = makeMemberAgent('sid-already', 'moss-team', { name: 'lead' });
  const child = makeMemberAgent('sid-child', 'moss-team', { name: 'developer-1' });
  const agents = [leader.agent, standard.agent, disabled.agent, already.agent, child.agent];
  services.agents = { list: () => agents };
  services.subagents = { rootOf(agent) { return agent === child.agent ? leader.agent : agent; } };
  enabledSet.add('sid-already');
  let failNext = false;
  services.agentTeams = {
    isEnabled(agent) { return enabledSet.has(agent.session.id); },
    async setEnabled(agent, enabled) {
      if (failNext) { failNext = false; throw new Error('flush failed'); }
      enabledCalls.push([agent.session.id, enabled]);
      enabledSet.add(agent.session.id);
    },
  };
  const auto = attachTeamAutoEnable(ctx, { getAgents: () => services.agents, onWarning: () => {} });
  assert.equal(auto.ok, true);
  await tick(30);
  assert.deepEqual(enabledCalls, [['sid-leader', true]]);
  let stats = auto.stats();
  assert.equal(stats.enabled, 1);
  assert.equal(stats.alreadyEnabled, 1);
  assert.equal(stats.userDisabled, 1);
  assert.equal(stats.skippedSubagent, 1);
  assert.equal(stats.skippedNotTeam, 1);

  const newRoot = makeMemberAgent('sid-new', 'moss-team', { name: 'lead' });
  agents.push(newRoot.agent);
  bus.emit('agent/created', { agent: newRoot.agent });
  await tick(30);
  assert.deepEqual(enabledCalls, [['sid-leader', true], ['sid-new', true]]);
  assert.equal(auto.stats().enabled, 2);

  const failRoot = makeMemberAgent('sid-fail', 'moss-team', { name: 'lead' });
  agents.push(failRoot.agent);
  failNext = true;
  bus.emit('agent/created', { agent: failRoot.agent });
  await tick(30);
  stats = auto.stats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.lastError, 'flush failed');
  assert.equal(stats.decisions.some((row) => row.action === 'failed' && row.id === 'sid-fail'), true);

  const slow = makeMemberAgent('sid-coalesce', 'moss-team', { name: 'lead' });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let slowCalls = 0;
  const slowServices = {
    agents: { list: () => [slow.agent] },
    subagents: { rootOf: (agent) => agent },
    agentTeams: {
      isEnabled: () => false,
      async setEnabled(agent) { slowCalls += 1; await gate; enabledSet.add(agent.session.id); },
    },
  };
  const slowCtx = { on: () => () => {}, get: (name) => slowServices[name] ?? undefined };
  const slowAuto = attachTeamAutoEnable(slowCtx, { getAgents: () => slowServices.agents });
  const first = slowAuto.sync(slow.agent);
  const secondPromise = slowAuto.sync(slow.agent);
  release();
  await first;
  const second = await secondPromise;
  assert.equal(second.enabled, true);
  assert.equal(slowCalls, 1, 'initial sweep and coalesced explicit sync share one in-flight enable per root');

  const noService = attachTeamAutoEnable({ on: () => () => {}, get: (name) => name === 'subagents' ? { rootOf: (agent) => agent } : undefined }, { getAgents: () => ({ list: () => [makeMemberAgent('sid-x', 'moss-team').agent] }) });
  await tick(20);
  assert.equal(noService.stats().noService >= 1, true);
  auto.dispose();
  slowAuto.dispose();
  noService.dispose();
});

test('member binding resolver: child sessions map to Host binding with root team/role/memberId, fail closed on unknown/failure, cache and forget', async () => {
  const bindings = [];
  const agentsById = new Map();
  const rootOfMap = new Map();
  const names = new Map();
  const ctx = { get(name) { if (name === 'subagents') return subagents; if (name === 'agents') return { get: (id) => agentsById.get(id) }; return undefined; } };
  const subagents = { rootOf: (agent) => rootOfMap.get(agent.id) ?? agent, namesOf: (agent) => ({ self: names.get(agent.id) }) };
  const root = { id: 'root', session: { id: 'root' } };
  const child = { id: 'child', session: { id: 'child' } };
  const unknown = { id: 'unknown', session: { id: 'unknown' } };
  const leaderOnly = { id: 'leaderChild', session: { id: 'leaderChild' } };
  for (const agent of [root, child, unknown, leaderOnly]) { agentsById.set(agent.id, agent); rootOfMap.set(agent.id, agent === root ? root : root); }
  names.set('child', 'developer-1'); names.set('unknown', 'qa-1'); names.set('leaderChild', 'leader-2');
  let failBootstrap = false;
  let resolveCalls = 0;
  const resolver = createMemberBindingResolver({
    ctx, getAgents: () => ({ get: (id) => agentsById.get(id) }),
    resolveRootBinding: async () => { resolveCalls += 1; return { managed: true, teamId: 'team-a', role: 'leader' }; },
    bootstrap: async (request) => {
      if (failBootstrap) throw new Error('host down');
      bindings.push(request);
      return { sessionTokens: Object.fromEntries(request.map((item) => [item.sessionId, 'tok-' + Math.random()])) };
    },
    onWarning: () => {},
  });
  const binding = await resolver.resolve('child');
  assert.deepEqual(binding, { managed: true, teamId: 'team-a', role: 'member', memberId: 'developer-1', dynamicMember: true, parentSessionId: 'root' });
  assert.deepEqual(bindings[0], [{ sessionId: 'child', teamId: 'team-a', role: 'member', memberId: 'developer-1' }]);
  assert.equal(resolver.peek('child'), binding);
  const cached = await resolver.resolve('child');
  assert.equal(cached, binding);
  assert.equal(bindings.length, 1);
  names.set('child', 'reviewer-2');
  const reviewer = await resolver.resolve('child');
  assert.equal(reviewer, binding, 'cached binding is stable');
  assert.equal(await resolver.resolve('root'), null, 'root never becomes a dynamic member');
  assert.equal(await resolver.resolve('unknown'), null);
  assert.equal(await resolver.resolve('leaderChild'), null);
  assert.equal(resolver.counters().skippedUnknownRole, 2);
  failBootstrap = true;
  const fresh = { id: 'fresh', session: { id: 'fresh' } };
  agentsById.set('fresh', fresh); rootOfMap.set('fresh', root); names.set('fresh', 'analyst-1');
  assert.equal(await resolver.resolve('fresh'), null);
  assert.equal(resolver.peek('fresh'), null);
  assert.equal(resolver.counters().failed, 1);
  failBootstrap = false;
  const analyst = await resolver.resolve('fresh');
  assert.equal(analyst.memberId, 'analyst-1');
  assert.equal(analyst.role, 'member');
  assert.equal(resolver.forget('fresh'), true);
  assert.equal(resolver.peek('fresh'), null);
  assert.equal(resolveCalls >= 3, true);
  resolver.dispose();
});

test('member binding resolver: activation callback maps roster roles, runs once per session, and fails open with warning', async () => {
  const agents = new Map();
  const rootOf = new Map();
  const names = new Map();
  const root = { id: 'root', session: { id: 'root' } };
  agents.set('root', root);
  for (const [id, name] of [['dev', 'developer-1'], ['ana', 'analyst-2'], ['rev', 'reviewer-3'], ['fail', 'developer-4'], ['reject', 'analyst-5'], ['down', 'developer-6']]) {
    agents.set(id, { id, session: { id } });
    rootOf.set(id, root);
    names.set(id, name);
  }
  const subagents = { rootOf: (agent) => rootOf.get(agent.id) ?? agent, namesOf: (agent) => ({ self: names.get(agent.id) }) };
  const ctx = { get(name) { if (name === 'subagents') return subagents; if (name === 'agents') return { get: (id) => agents.get(id) }; return undefined; } };
  const activations = [];
  const warnings = [];
  let failBootstrap = null;
  const resolver = createMemberBindingResolver({
    ctx, getAgents: () => ({ get: (id) => agents.get(id) }),
    resolveRootBinding: async (rootSessionId) => rootSessionId === 'root' ? { managed: true, teamId: 'team-a', role: 'leader' } : null,
    bootstrap: async (request) => {
      if (request[0].sessionId === failBootstrap) throw new Error('bootstrap unavailable');
      return { sessionTokens: Object.fromEntries(request.map((item) => [item.sessionId, 'tok-' + item.sessionId])) };
    },
    activateMember: async (input) => {
      activations.push(structuredClone(input));
      if (input.sessionId === 'fail') throw new Error('roster upsert failed: 409 roster_revision_conflict');
      if (input.sessionId === 'reject') return false;
      return true;
    },
    onWarning: (code, message) => warnings.push({ code, message }),
  });
  const developer = await resolver.resolve('dev');
  const analyst = await resolver.resolve('ana');
  const reviewer = await resolver.resolve('rev');
  assert.deepEqual(developer, { managed: true, teamId: 'team-a', role: 'member', memberId: 'developer-1', dynamicMember: true, parentSessionId: 'root' });
  assert.deepEqual(analyst, { managed: true, teamId: 'team-a', role: 'member', memberId: 'analyst-2', dynamicMember: true, parentSessionId: 'root' });
  assert.deepEqual(reviewer, { managed: true, teamId: 'team-a', role: 'reviewer', memberId: 'reviewer-3', dynamicMember: true, parentSessionId: 'root' });
  assert.deepEqual(activations, [
    { sessionId: 'dev', teamId: 'team-a', memberId: 'developer-1', role: 'member', rootSessionId: 'root' },
    { sessionId: 'ana', teamId: 'team-a', memberId: 'analyst-2', role: 'analyst', rootSessionId: 'root' },
    { sessionId: 'rev', teamId: 'team-a', memberId: 'reviewer-3', role: 'reviewer', rootSessionId: 'root' },
  ]);
  assert.equal(resolver.peek('dev'), developer);
  assert.equal(await resolver.resolve('dev'), developer);
  assert.equal(activations.length, 3, 'cached binding does not repeat activation');
  const failed = await resolver.resolve('fail');
  assert.equal(failed?.memberId, 'developer-4');
  assert.equal(activations.filter((item) => item.sessionId === 'fail').length, 1);
  assert.equal(warnings.some((item) => item.code === 'member_activation_failed' && item.message.includes('roster_revision_conflict')), true);
  const rejected = await resolver.resolve('reject');
  assert.equal(rejected?.memberId, 'analyst-5');
  assert.equal(warnings.some((item) => item.code === 'member_activation_failed' && item.message.includes('rejected')), true);
  failBootstrap = 'down';
  assert.equal(await resolver.resolve('down'), null);
  assert.equal(activations.some((item) => item.sessionId === 'down'), false, 'bootstrap failure skips roster activation');
  assert.equal(resolver.counters().activationFailed, 2);
  resolver.dispose();
});

test('prompt role/memberId mapping and host integration: derived child gets role/memberId and developer/analyst/reviewer seed, leader keeps leader seed, standard has none', async () => {
  assert.equal(normalizePromptRole({ role: 'member', memberId: 'developer-1' }), 'developer');
  assert.equal(normalizePromptRole({ role: 'member', memberId: 'analyst-2' }), 'analyst');
  assert.equal(normalizePromptRole({ role: 'reviewer', memberId: 'reviewer-3' }), 'reviewer');
  assert.equal(normalizePromptRole({ role: 'leader' }), 'leader');
  assert.equal(normalizePromptRole({ role: 'member', memberId: 'qa-1' }), null);
  class FakeHarnessError extends Error {}
  const bus = eventBus();
  const agents = [];
  const byId = new Map();
  const rootMap = new Map();
  const selfNames = new Map();
  const add = (entry, root = null) => { agents.push(entry.agent); byId.set(entry.agent.id, entry.agent); rootMap.set(entry.agent.id, root ?? entry.agent); return entry; };
  const leader = add(makeMemberAgent('sid-leader', 'moss-team', { name: 'lead' }));
  const standard = add(makeMemberAgent('sid-standard', 'standard', { name: 'lead' }));
  const child = add(makeMemberAgent('sid-child', 'moss-team', { name: 'developer-1' }), leader.agent);
  const reviewer = add(makeMemberAgent('sid-reviewer', 'moss-team', { name: 'reviewer-1' }), leader.agent);
  const orphan = makeMemberAgent('sid-orphan', 'moss-team', { name: 'qa-1' });
  orphan.agent.parentSessionId = 'sid-leader';
  add(orphan, leader.agent);
  selfNames.set('sid-child', 'developer-1'); selfNames.set('sid-reviewer', 'reviewer-1');
  const subagents = { rootOf: (agent) => rootMap.get(agent.id) ?? agent, namesOf: (agent) => ({ self: selfNames.get(agent.id) ?? agent.name }) };
  const agentsService = { list: () => agents, get: (id) => byId.get(id) };
  const registered = new Map();
  const bootstrapCalls = [];
  const client = {
    async bootstrap({ adapterInstanceId, bindings }) {
      assert.equal(typeof adapterInstanceId, 'string');
      bootstrapCalls.push(structuredClone(bindings));
      for (const binding of bindings) registered.set(binding.sessionId, binding);
      return { sessionTokens: Object.fromEntries(bindings.map((binding) => [binding.sessionId, 'tok-' + binding.sessionId])) };
    },
    async authorityStatus(sid) {
      const binding = registered.get(sid);
      if (!binding) return null;
      return { sessionId: sid, teamId: binding.teamId, role: binding.role, memberId: binding.memberId ?? '', authorizable: true, code: 'authorizable', leaderMode: 'normal', leaderModeValid: true, leaderModeRevision: 1, toolPolicyRevision: 1, leaderEpoch: 1, commanderWhitelist: [], heroToolBlacklist: [], visibleFixedTools: [] };
    },
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const registeredTools = [];
  let guardFn = null;
  let guardDisposed = 0;
  const ctx = {
    on: bus.on,
    get(name) { if (name === 'agents') return agentsService; if (name === 'subagents') return subagents; return undefined; },
    tools: { register(definition) { registeredTools.push(definition); return () => {}; }, guard(fn) { guardFn = fn; return () => { guardDisposed += 1; }; } },
    logger: { warn() {} },
  };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, forwardHooks: false, registerTools: true, attachPrompts: true, leaderModePolicy: false,
    teamAutoEnable: false, autoBootstrap: true, bindings: [{ sessionId: 'sid-leader', teamId: 'team-a', role: 'leader' }],
    spoolPath: path.join(os.tmpdir(), 'moss-member-collab-' + process.pid + '.jsonl'), maxAttempts: 1, promptRefreshIntervalMs: 0,
  });
  await tick(30);
  assert.ok(state.memberBindingResolver);
  assert.equal(state.memberBindingResolver.peek('sid-child').memberId, 'developer-1');
  assert.equal(state.memberBindingResolver.peek('sid-child').role, 'member');
  assert.equal(state.memberBindingResolver.peek('sid-reviewer').role, 'reviewer');
  assert.equal(state.memberBindingResolver.peek('sid-reviewer').memberId, 'reviewer-1');
  assert.equal(state.memberBindingResolver.peek('sid-orphan'), null);
  assert.equal(state.sessionTokens.get('sid-child'), 'tok-sid-child');
  assert.equal(bootstrapCalls.some((call) => call.length === 1 && call[0].sessionId === 'sid-child' && call[0].role === 'member' && call[0].memberId === 'developer-1'), true);
  assert.equal(bootstrapCalls.some((call) => call.length === 1 && call[0].sessionId === 'sid-reviewer' && call[0].role === 'reviewer' && call[0].memberId === 'reviewer-1'), true);
  assert.equal(child.sections.some((section) => section.name === 'dsh-moss-team:role'), true);
  assert.equal(child.sections.find((section) => section.name === 'dsh-moss-team:role').order, -900);
  const childText = child.sections.find((section) => section.name === 'dsh-moss-team:role').text();
  assert.ok(childText.includes(seed('developer.md')));
  assert.equal(childText.includes(seed('leader.md')), false);
  const reviewerText = reviewer.sections.find((section) => section.name === 'dsh-moss-team:role').text();
  assert.ok(reviewerText.includes(seed('reviewer.md')));
  assert.equal(reviewerText.includes(seed('leader.md')), false);
  const leaderText = leader.sections.find((section) => section.name === 'dsh-moss-team:role').text();
  assert.ok(leaderText.includes(seed('leader.md')));
  assert.equal(standard.sections.length, 0, 'standard never gets team role prompt');

  const analyst = makeMemberAgent('sid-analyst', 'moss-team', { name: 'analyst-1' });
  add(analyst, leader.agent);
  selfNames.set('sid-analyst', 'analyst-1');
  await bus.emitAsync('agent/created', { agent: analyst.agent, source: 'fresh' });
  await tick(40);
  assert.equal(state.memberBindingResolver.peek('sid-analyst').memberId, 'analyst-1');
  const analystText = analyst.sections.find((section) => section.name === 'dsh-moss-team:role').text();
  assert.ok(analystText.includes(seed('analyst.md')));
  assert.equal(analystText.includes(seed('leader.md')), false);

  const guard = guardFn;
  assert.match(guard({ name: 'team_member', agent: child.agent }), /超出当前团队角色/);
  assert.equal(guard({ name: 'team_member', agent: leader.agent }), undefined);
  assert.equal(guard({ name: 'team_task_list', agent: child.agent }), undefined);
  assert.match(guard({ name: 'team_member', agent: standard.agent }), /不在预设/);
  assert.match(guard({ name: 'dmt_list', agent: standard.agent }), /不在预设/);
  assert.equal(guard({ name: 'send_message', agent: standard.agent }), undefined);
  assert.deepEqual(orphan.restrictCalls.at(-1).deny, [...MOSS_SCOPED_TOOL_NAMES], 'unknown-role child fails closed with zero scoped tools');
  assert.match(guard({ name: 'dmt_list', agent: orphan.agent }), /超出当前团队角色/);
  assert.equal(child.restrictCalls.at(-1).deny.includes('team_member'), true);
  assert.equal(TEAM_TASK_TOOL_NAMES.every((name) => child.restrictCalls.at(-1).deny.includes(name) === false), true);
  assert.equal(MOSS_SCOPED_TOOL_NAMES.length, 41);
  await bus.emitAsync('agent/disposed', { agent: child.agent });
  assert.equal(state.memberBindingResolver.peek('sid-child'), null);
  state.dispose();
  assert.equal(guardDisposed, 1);
  assert.equal(registeredTools.length, 37);
});

test('bundle/package static wiring: T7 exports, preset rows, interrupt:true, auto-enable binding wiring, manifest count 28 and no fake team service', () => {
  const nodeDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(nodeDir, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./tool-team-member'], './adapter/tool-team-member.js');
  assert.equal(pkg.exports['./team-auto-enable'], './adapter/team-auto-enable.js');
  assert.equal(pkg.files.includes('adapter/*.js'), true);
  const patch = fs.readFileSync(path.join(nodeDir, 'cordis.patch.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(patch, /- id: tool-subagent-control\s+name: '@deepseek-ai\/dsh-tool-subagent-control'\s+config:\s+interrupt: true/);
  assert.match(patch, /- id: tool-team-member\s+name: '@550w\/dsh-moss-team\/tool-team-member'/);
  assert.match(patch, /- id: workflow-ptc\s+name: '@deepseek-ai\/dsh-workflow-ptc'\s+disabled: !!js "[^"]+"\s+config:\s+provider: spawn/);
  assert.match(patch, /- id: tool-workflow\s+name: '@deepseek-ai\/dsh-tool-workflow'\s+disabled: !!js "[^"]+"/);
  assert.equal((patch.match(/@550w\/dsh-moss-team\/tool-team-member/g) ?? []).length, 1);
  assert.equal(patch.includes('dsh-moss-team/task-tool-guard'), false);
  const hostSource = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
  assert.equal(hostSource.includes('createMemberBindingResolver'), true);
  assert.equal(hostSource.includes('attachTeamAutoEnable'), true);
  const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'runtime-assets.manifest.json'), 'utf8'));
  assert.equal(manifest.counts.adapter, 37);
  assert.equal(manifest.counts.toolsParams, 33);
  assert.equal(manifest.counts.prompts, 6);
  for (const file of ['adapter/tool-team-member.js', 'adapter/team-auto-enable.js', 'adapter/member-bindings.js']) assert.equal(fs.existsSync(path.join(nodeDir, file)), true, file);
  for (const seedName of ['discipline.md', 'team.md', 'leader.md', 'analyst.md', 'developer.md', 'reviewer.md']) assert.equal(seed(seedName).length > 100, true, seedName);
});

test('leader mode inherited names: DSH tools.getAll snapshot feeds commander/hero allow-lists so native read/bash/team tools stay visible and mode changes reuse baseline', async () => {
  class FakeHarnessError extends Error {}
  const bus = eventBus();
  let mode = 'commander';
  const visible = ['read', 'bash', 'team_member', 'send_message', 'run_code', 'dmt_list', 'tdb_recall'];
  let restrictCalls = 0;
  const agent = {
    id: 'sid-mode', name: 'lead', session: { id: 'sid-mode' },
    ctx: {
      reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined },
      tools: {
        getAll() { return visible.map((name) => ({ name })); },
        restrict(options) { restrictCalls += 1; if (Array.isArray(options.allow)) visible.splice(0, visible.length, ...options.allow); return () => {}; },
      },
    },
  };
  const agents = [agent];
  const client = {
    async authorityStatus(sid) {
      return { sessionId: sid, teamId: 'team-a', role: 'leader', authorizable: true, code: 'authorizable', leaderMode: mode, leaderModeValid: true, leaderModeRevision: 1, toolPolicyRevision: 1, leaderEpoch: 1, commanderWhitelist: ['dmt_*', 'read', 'bash', 'team_member', 'send_message', 'tdb_recall', 'run_code'], heroToolBlacklist: ['team_member', 'dmt_arrange'], visibleFixedTools: ['dmt_list'] };
    },
    async decideHook() { return { protocolVersion: '1.0', requestId: 'r', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook() { return { protocolVersion: '1.0', requestId: 'r', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async bootstrap() { return { sessionTokens: {} }; },
  };
  const ctx = { on: bus.on, get: (name) => name === 'agents' ? { list: () => agents, get: (id) => agents.find((item) => item.id === id) } : undefined, logger: { warn() {} } };
  const state = await attachHost(ctx, { client, HarnessErrorCtor: FakeHarnessError, forwardHooks: false, registerTools: false, attachPrompts: false, teamAutoEnable: false, spoolPath: path.join(os.tmpdir(), 'moss-leader-mode-' + process.pid + '.jsonl'), maxAttempts: 1 });
  assert.ok(state.leaderSurface);
  const commander = await state.leaderSurface.sync(agent, 'sid-mode');
  assert.equal(commander.restricted, true);
  assert.ok(commander.allow.includes('read') && commander.allow.includes('bash') && commander.allow.includes('team_member') && commander.allow.includes('send_message') && commander.allow.includes('tdb_recall'));
  assert.equal(commander.allow.includes('run_code'), false);
  assert.equal(commander.allow.includes('dmt_list'), true);
  assert.equal(restrictCalls, 1);
  mode = 'hero';
  const hero = await state.leaderSurface.sync(agent, 'sid-mode');
  assert.equal(hero.restricted, true);
  assert.ok(hero.allow.includes('read') && hero.allow.includes('bash') && hero.allow.includes('send_message'));
  assert.equal(hero.allow.includes('team_member'), false);
  assert.equal(hero.allow.includes('run_code'), true);
  mode = 'normal';
  const normal = await state.leaderSurface.sync(agent, 'sid-mode');
  assert.equal(normal.restricted, false);
  state.dispose();
});

function workspaceEntry(sessionId, presetId, { name = undefined, header = undefined } = {}) {
  const entry = makeMemberAgent(sessionId, presetId, { name });
  entry.agent.session.header = header ?? { id: sessionId, ...(name ? { name } : {}) };
  return entry;
}

async function workspaceFixture({ failBootstrap = () => false, extraAgents = [], extraSessions = new Map(), activation = {} } = {}) {
  class FakeHarnessError extends Error {}
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-t7-ws-'));
  const bus = eventBus();
  const root = workspaceEntry('sid-root', 'moss-team', { name: 'lead' });
  const developer = workspaceEntry('sid-dev', 'moss-team', { name: 'developer-1', header: { id: 'sid-dev', parentSession: 'sid-root', origin: 'subagent', delegationDepth: 1 } });
  const analyst = workspaceEntry('sid-ana', 'moss-team', { name: 'analyst-1', header: { id: 'sid-ana', parentSession: 'sid-root', origin: 'subagent', delegationDepth: 1 } });
  const reviewer = workspaceEntry('sid-rev', 'moss-team', { name: 'reviewer-1', header: { id: 'sid-rev', parentSession: 'sid-root', origin: 'subagent', delegationDepth: 1 } });
  const unknown = workspaceEntry('sid-unknown', 'moss-team', { name: 'qa-1', header: { id: 'sid-unknown', parentSession: 'sid-root', origin: 'subagent', delegationDepth: 1 } });
  const ghost = workspaceEntry('sid-ghost', 'moss-team', { name: 'qa-2', header: { id: 'sid-ghost' } });
  const entries = [root, developer, analyst, reviewer, unknown, ghost, ...extraAgents];
  const agents = entries.map((entry) => entry.agent);
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const roots = new Map([[root.agent, root.agent], [developer.agent, root.agent], [analyst.agent, root.agent], [reviewer.agent, root.agent], [unknown.agent, root.agent], [ghost.agent, root.agent], ...extraAgents.map((entry) => [entry.agent, entry.rootAgent ?? root.agent])]);
  const selfNames = new Map([[root.agent, 'lead'], [developer.agent, 'developer-1'], [analyst.agent, 'analyst-1'], [reviewer.agent, 'reviewer-1'], [unknown.agent, 'qa-1'], [ghost.agent, 'qa-2']]);
  const subagents = {
    rootOf(agent) {
      if (!roots.has(agent)) throw Object.assign(new Error('agent has no active runtime owner'), { code: 'UNAUTHORIZED' });
      return roots.get(agent);
    },
    namesOf(agent) { return { self: selfNames.get(agent) ?? agent.name ?? agent.id }; },
  };
  const agentsService = { list: () => agents, get: (id) => byId.get(id) };
  const bootstrapCalls = [];
  const registered = new Map();
  const teamId = workspaceTeamIdOf(rootDir);
  const roster = { revision: activation.initialRosterRevision ?? 0, leaderEpoch: activation.leaderEpoch ?? 1, members: new Map((activation.members ?? []).map((item) => [item.memberId, { ...item, activeSessionIds: [...(item.activeSessionIds ?? [])] }])) };
  const activationRequests = [];
  let activationConflicts = activation.conflicts ?? 0;
  const client = {
    async bootstrap({ adapterInstanceId, bindings }) {
      assert.equal(typeof adapterInstanceId, 'string');
      for (const binding of bindings) {
        const attempt = { ...structuredClone(binding), _failed: false };
        bootstrapCalls.push(attempt);
        if (failBootstrap(binding)) { attempt._failed = true; throw Object.assign(new Error('Host bootstrap failed'), { code: 'bootstrap_failed' }); }
        registered.set(binding.sessionId, binding);
      }
      return { sessionTokens: Object.fromEntries(bindings.map((binding) => [binding.sessionId, 'ws-token-' + binding.sessionId])) };
    },
    async authorityStatus(sid) {
      const binding = registered.get(sid);
      if (!binding) return null;
      return { sessionId: sid, teamId: binding.teamId, role: binding.role, memberId: binding.memberId ?? '', authorizable: true, code: 'authorizable', leaderMode: 'normal', leaderModeValid: true, leaderModeRevision: 1, toolPolicyRevision: 1, leaderEpoch: 1, commanderWhitelist: [], heroToolBlacklist: [], visibleFixedTools: [] };
    },
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  let guardFn = null;
  const ctx = {
    on: bus.on,
    get(name) {
      if (name === 'agents') return agentsService;
      if (name === 'subagents') return subagents;
      if (name === 'sessions') return { get: (sid) => extraSessions.get(sid) };
      return undefined;
    },
    tools: { guard(fn) { guardFn = fn; return () => {}; } },
    logger: { warn() {} },
  };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, forwardHooks: false, registerTools: false, attachPrompts: false, leaderModePolicy: false,
    teamAutoEnable: false, workspaceIsolation: { enabled: true, ownerToken: 'owner-secret', resolveWorkspaceRoot: () => rootDir },
    fetchImpl: async (url, options = {}) => {
      const target = String(url);
      const method = options.method ?? 'GET';
      if (target.endsWith('/v1/teams/' + teamId + '/collaboration') && method === 'GET') {
        activationRequests.push({ kind: 'get', url: target, headers: { ...(options.headers ?? {}) } });
        if (activation.failGet) return { ok: false, status: 504, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ rosterRevision: roster.revision, leader: { bound: true, leaderEpoch: roster.leaderEpoch }, members: [...roster.members.values()].map((item) => ({ ...item, activeSessionIds: [...item.activeSessionIds] })) }) };
      }
      if (target.endsWith('/v1/teams/' + teamId + '/collaboration/members/upsert') && method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        activationRequests.push({ kind: 'upsert', url: target, headers: { ...(options.headers ?? {}) }, body });
        if (activation.failUpsert) return { ok: false, status: 500, json: async () => ({ error: { code: 'internal' } }) };
        if (activationConflicts > 0) { activationConflicts -= 1; roster.revision += 1; return { ok: false, status: 409, json: async () => ({ error: { code: 'roster_revision_conflict' } }) }; }
        if (body.expectedRosterRevision !== roster.revision || body.expectedLeaderEpoch !== roster.leaderEpoch) return { ok: false, status: 409, json: async () => ({ error: { code: 'roster_revision_conflict' } }) };
        roster.members.set(body.memberId, { memberId: body.memberId, name: body.name, role: body.role, status: 'active', activeSessionIds: [body.sessionId] });
        roster.revision += 1;
        return { ok: true, status: 200, json: async () => ({ ok: true, rosterRevision: roster.revision, executed: true }) };
      }
      const body = JSON.parse(options.body || '{}');
      if (!target.endsWith('/v1/workspace-teams/ensure')) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ ok: true, teamId: workspaceTeamIdOf(body.workspaceRoot), workspaceRoot: body.workspaceRoot, workspaceKey: workspaceKeyOf(body.workspaceRoot), created: true }) };
    },
    spoolPath: path.join(os.tmpdir(), 'moss-t7-ws-spool-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.jsonl'), maxAttempts: 1,
  });
  return { state, root, developer, analyst, reviewer, unknown, ghost, entries, bootstrapCalls, client, guard: () => guardFn, rootDir, registered, teamId, roster, activationRequests };
}

test('workspaceIsolation security: root stays workspace leader, valid member children resolve role/memberId, unknown/header-only/rootOf children fail closed with no leader bootstrap or tools', async () => {
  const sessionOnlyChild = { id: 'sid-session-child', session: { id: 'sid-session-child', header: { id: 'sid-session-child', parentSession: 'sid-root', origin: 'subagent', delegationDepth: 1 } } };
  const fx = await workspaceFixture({ extraSessions: new Map([['sid-session-child', { header: { id: 'sid-session-child', parentSession: 'sid-root', origin: 'subagent', delegationDepth: 1 } }]]) });
  try {
    const { state, root, developer, analyst, reviewer, unknown, ghost, bootstrapCalls, guard } = fx;
    const rootBinding = await state.resolveBinding('sid-root');
    assert.equal(rootBinding.managed, true);
    assert.equal(rootBinding.role, 'leader');
    assert.equal(rootBinding.teamId, workspaceTeamIdOf(fx.rootDir));
    assert.equal(rootBinding.workspaceAutoLeader, true);
    assert.notEqual(rootBinding.trustedStatic, true);
    assert.equal(root.restrictCalls.length, 0);
    assert.equal(guard()({ name: 'team_member', agent: root.agent }), undefined);
    assert.equal(guard()({ name: 'dmt_create', agent: root.agent }), undefined);

    for (const [entry, role, memberId, seedName] of [[developer, 'member', 'developer-1', 'developer'], [analyst, 'member', 'analyst-1', 'analyst'], [reviewer, 'reviewer', 'reviewer-1', 'reviewer']]) {
      const binding = await state.resolveBinding(entry.agent.session.id, entry.agent);
      assert.equal(binding.managed, true);
      assert.equal(binding.role, role);
      assert.equal(binding.memberId, memberId);
      assert.equal(binding.dynamicMember, true);
      assert.equal(binding.trustedStatic, undefined);
      assert.equal(state.sessionTokens.get(entry.agent.session.id), 'ws-token-' + entry.agent.session.id);
      const deny = entry.restrictCalls.at(-1).deny;
      assert.equal(deny.includes('team_member'), true);
      assert.equal(deny.includes('dmt_create'), true);
      assert.equal(deny.includes('dmt_list'), false);
      assert.equal(deny.includes('team_task_list'), false);
      assert.match(guard()({ name: 'team_member', agent: entry.agent }), /超出当前团队角色/);
      assert.match(guard()({ name: 'dmt_create', agent: entry.agent }), /超出当前团队角色/);
      if (seedName === 'reviewer') assert.equal(deny.includes('dmt_accept'), false);
    }

    for (const entry of [unknown, ghost]) {
      assert.equal(await state.resolveBinding(entry.agent.session.id, entry.agent), null);
      assert.equal(state.memberBindingResolver.peek(entry.agent.session.id), null);
      assert.equal(state.sessionTokens.has(entry.agent.session.id), false);
      assert.deepEqual(entry.restrictCalls.at(-1).deny, [...MOSS_SCOPED_TOOL_NAMES]);
      assert.match(guard()({ name: 'dmt_list', agent: entry.agent }), /超出当前团队角色/);
      assert.match(guard()({ name: 'team_member', agent: entry.agent }), /超出当前团队角色/);
      assert.equal(bootstrapCalls.some((call) => call.sessionId === entry.agent.session.id), false, 'unknown child never calls Host bootstrap');
    }
    assert.equal(await state.resolveBinding('sid-session-child'), null, 'session header child with no live agent still cannot use workspace leader fallback');
    assert.equal(state.sessionTokens.has('sid-session-child'), false);
    assert.equal(bootstrapCalls.some((call) => call.sessionId === 'sid-session-child'), false);
    assert.equal(bootstrapCalls.filter((call) => call.role === 'leader').every((call) => call.sessionId === 'sid-root'), true, 'only the real root may request leader bootstrap');
    assert.equal(bootstrapCalls.filter((call) => call.role === 'leader' && call.sessionId === 'sid-root').length, 1, 'root leader bootstrap is shared/bound once');
    assert.equal(bootstrapCalls.some((call) => call._failed), false);
  } finally {
    fx.state.dispose();
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test('dynamic member activation: Host roster upsert uses owner leader header, maps analyst/reviewer roles, retries CAS conflict, and caches', async () => {
  const fx = await workspaceFixture({ activation: { conflicts: 1 } });
  try {
    const { state, developer, analyst, reviewer, activationRequests, roster, teamId } = fx;
    const binding = await state.resolveBinding('sid-dev', developer.agent);
    assert.equal(binding.managed, true);
    assert.equal(binding.memberId, 'developer-1');
    assert.equal(binding.role, 'member');
    const devUpserts = () => activationRequests.filter((item) => item.kind === 'upsert' && item.body?.memberId === 'developer-1');
    const firstUpserts = devUpserts();
    assert.equal(firstUpserts.length, 2);
    assert.equal(activationRequests.filter((item) => item.kind === 'get').length >= 2, true);
    assert.equal(firstUpserts[0].headers.authorization, 'Bearer owner-secret');
    assert.equal(firstUpserts[0].headers['x-moss-owner-session-id'], 'sid-root');
    assert.equal(firstUpserts[0].url.endsWith(`/v1/teams/${teamId}/collaboration/members/upsert`), true);
    assert.equal(firstUpserts[0].body.memberId, 'developer-1');
    assert.equal(firstUpserts[0].body.name, 'developer-1');
    assert.equal(firstUpserts[0].body.role, 'member');
    assert.equal(firstUpserts[0].body.sessionId, 'sid-dev');
    assert.match(firstUpserts[0].body.commandId, /^member-activation-/);
    assert.notEqual(firstUpserts[0].body.commandId, firstUpserts[1].body.commandId);
    assert.deepEqual([firstUpserts[0].body.expectedRosterRevision, firstUpserts[1].body.expectedRosterRevision], [0, 1]);
    assert.deepEqual(roster.members.get('developer-1').activeSessionIds, ['sid-dev']);
    assert.equal(await state.resolveBinding('sid-dev', developer.agent), binding);
    assert.equal(devUpserts().length, 2, 'cached binding does not re-activate');
    await state.resolveBinding('sid-ana', analyst.agent);
    assert.equal(activationRequests.filter((item) => item.kind === 'upsert' && item.body?.memberId === 'analyst-1').at(-1).body.role, 'analyst');
    await state.resolveBinding('sid-rev', reviewer.agent);
    assert.equal(activationRequests.filter((item) => item.kind === 'upsert' && item.body?.memberId === 'reviewer-1').at(-1).body.role, 'reviewer');
  } finally {
    fx.state.dispose();
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test('workspaceIsolation failures: child dynamic bootstrap failure and root bootstrap failure never fall back to leader; untrusted/trusted static child leader tool-scope defense', async () => {
  const childFail = await workspaceFixture({ failBootstrap: (binding) => binding.sessionId === 'sid-dev' });
  try {
    const { state, root, developer, bootstrapCalls, guard } = childFail;
    assert.equal((await state.resolveBinding('sid-root', root.agent)).role, 'leader');
    assert.equal(await state.resolveBinding('sid-dev', developer.agent), null);
    assert.equal(state.memberBindingResolver.peek('sid-dev'), null);
    assert.equal(state.sessionTokens.has('sid-dev'), false);
    assert.equal(bootstrapCalls.some((call) => call.role === 'leader' && call.sessionId === 'sid-dev'), false);
    assert.equal(bootstrapCalls.some((call) => call.sessionId === 'sid-dev' && call._failed === true), true);
    assert.deepEqual(developer.restrictCalls.at(-1).deny, [...MOSS_SCOPED_TOOL_NAMES]);
    assert.match(guard()({ name: 'dmt_list', agent: developer.agent }), /超出当前团队角色/);
    assert.match(guard()({ name: 'team_member', agent: developer.agent }), /超出当前团队角色/);
  } finally {
    childFail.state.dispose();
    fs.rmSync(childFail.rootDir, { recursive: true, force: true });
  }

  const rootFail = await workspaceFixture({ failBootstrap: (binding) => binding.role === 'leader' });
  try {
    const { state, root, developer, bootstrapCalls, guard } = rootFail;
    assert.equal(await state.resolveBinding('sid-root', root.agent), null);
    assert.equal(await state.resolveBinding('sid-dev', developer.agent), null);
    assert.equal(state.sessionTokens.size, 0);
    assert.equal(bootstrapCalls.some((call) => call.sessionId === 'sid-dev'), false, 'child never bootstrapped when root binding fails');
    assert.match(guard()({ name: 'dmt_list', agent: root.agent }), /超出当前团队角色/);
    assert.match(guard()({ name: 'team_member', agent: root.agent }), /超出当前团队角色/);
    assert.deepEqual(developer.restrictCalls.at(-1).deny, [...MOSS_SCOPED_TOOL_NAMES]);
    assert.match(guard()({ name: 'dmt_list', agent: developer.agent }), /超出当前团队角色/);
    assert.equal(root.restrictCalls.at(-1).deny.includes('team_member'), true);
  } finally {
    rootFail.state.dispose();
    fs.rmSync(rootFail.rootDir, { recursive: true, force: true });
  }

  let guardFn = null;
  const scopeCtx = { tools: { guard(fn) { guardFn = fn; return () => {}; } } };
  const child = makeMemberAgent('sid-defense', 'moss-team', { name: 'developer-1' });
  child.agent.session.header = { id: 'sid-defense', parentSession: 'sid-root', origin: 'subagent', delegationDepth: 1 };
  const untrusted = createDmtToolScope({ ctx: scopeCtx, resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader', workspaceAutoLeader: true }) });
  await untrusted.syncAgent(child.agent);
  assert.deepEqual(child.restrictCalls.at(-1).deny, [...MOSS_SCOPED_TOOL_NAMES]);
  assert.match(guardFn({ name: 'dmt_list', agent: child.agent }), /超出当前团队角色/);
  assert.match(guardFn({ name: 'team_member', agent: child.agent }), /超出当前团队角色/);
  untrusted.dispose();
  const trusted = createDmtToolScope({ ctx: { tools: { guard(fn) { guardFn = fn; return () => {}; } } }, resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader', trustedStatic: true }) });
  const beforeTrusted = child.restrictCalls.length;
  await trusted.syncAgent(child.agent);
  assert.equal(child.restrictCalls.length, beforeTrusted, 'leader needs no deny restriction');
  assert.equal(child.lifts.length >= 1, true, 'prior deny lifted for trusted static child leader');
  assert.equal(guardFn({ name: 'team_member', agent: child.agent }), undefined);
  trusted.dispose();
});
