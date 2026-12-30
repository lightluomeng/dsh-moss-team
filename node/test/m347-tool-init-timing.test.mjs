import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachHost } from '../adapter/host-plugin.js';
import { createDmtToolScope, MOSS_SCOPED_TOOL_NAMES, ROLE_VISIBLE_SCOPED_TOOLS } from '../adapter/tool-scope.js';
import { createMemberBindingResolver, runWithMemberCreation } from '../adapter/member-bindings.js';
import { workspaceKeyOf, workspaceTeamIdOf } from '../adapter/workspace-team.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BASE_TOOL_COUNT = 31;
const baseToolNames = Array.from({ length: BASE_TOOL_COUNT }, (_, index) => 'base-' + index);

function makeToolAgent(sessionId, { cwd = undefined, preset = 'moss-team', header = undefined } = {}) {
  const restrictCalls = [];
  const lifts = [];
  let visible = [...baseToolNames, ...MOSS_SCOPED_TOOL_NAMES];
  const sessionHeader = header ?? { id: sessionId, ...(cwd ? { cwd } : {}) };
  const agent = {
    id: sessionId,
    name: 'lead',
    status: 'idle',
    session: { id: sessionId, header: sessionHeader },
    inbox: { nextTurn: [], nextStep: [] },
    options: {},
    ctx: {
      reflect: { get: (service) => (service === 'agentPresets' ? { composedPreset: () => preset } : undefined) },
      tools: {
        restrict({ deny }) {
          restrictCalls.push([...deny]);
          const prior = visible.slice();
          visible = visible.filter((name) => !deny.includes(name));
          return () => { visible = prior; lifts.push(true); };
        },
        getAll() { return visible.map((name) => ({ name })); },
      },
    },
  };
  return { agent, restrictCalls, lifts, snapshot: () => visible.slice() };
}

function fakeClient() {
  const bootstraps = [];
  return {
    bootstraps,
    async bootstrap({ bindings }) {
      bootstraps.push(structuredClone(bindings));
      return { sessionTokens: Object.fromEntries(bindings.map((item) => [item.sessionId, 'tok-' + item.sessionId])) };
    },
    async authorityStatus() { return null; },
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
}

test('m347 new workspace leader: agent/created awaits live-header root binding before first tool snapshot (72 tools, no restrict)', async () => {
  class FakeHarnessError extends Error {}
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m347-root-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m347-home-'));
  const ensured = [];
  const handlers = new Map();
  const leader = makeToolAgent('sid-new-leader', { cwd: rootDir });
  const agents = [];
  let guard = null;
  const ctx = {
    on(event, listener) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(listener); return () => {}; },
    get(name) {
      if (name === 'agents') return { list: () => agents, get: (id) => agents.find((agent) => agent.id === id) };
      if (name === 'agentPresets') return { composedPreset: () => 'moss-team' };
      return undefined;
    },
    tools: { guard(fn) { guard = fn; return () => {}; }, register() { return () => {}; } },
  };
  const client = fakeClient();
  const fetchImpl = async (url, options = {}) => {
    const target = String(url);
    if (target.endsWith('/v1/workspace-teams/ensure')) {
      const body = JSON.parse(options.body || '{}');
      ensured.push(body.workspaceRoot);
      await sleep(45);
      return { ok: true, status: 200, json: async () => ({ ok: true, teamId: workspaceTeamIdOf(body.workspaceRoot), workspaceRoot: body.workspaceRoot, workspaceKey: workspaceKeyOf(body.workspaceRoot), created: true }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    baseUrl: 'http://127.0.0.1:59821',
    workspaceIsolation: { enabled: true, ownerToken: 'owner-secret', dshHome: home, cacheFile: path.join(home, 'cache.json') },
    fetchImpl, spoolPath: path.join(home, 'spool.jsonl'), maxAttempts: 1,
  });
  try {
    assert.equal(fs.existsSync(path.join(home, 'storages', 'session_projcache', 'sessions', 'sid-new-leader.json')), false, 'no persisted projcache exists for the new session');
    agents.push(leader.agent);
    const listeners = handlers.get('agent/created') ?? [];
    assert.ok(listeners.length > 0);
    const promises = listeners.map((listener) => listener({ agent: leader.agent }));
    const early = await Promise.race([Promise.all(promises).then(() => 'resolved'), sleep(15).then(() => 'pending')]);
    assert.equal(early, 'pending', 'agent/created serial listener stays pending until async binding sync + restrict decision finishes');
    assert.equal(leader.restrictCalls.length, 0, 'no premature hide-all restrict while workspace binding is being resolved');
    await Promise.all(promises);
    assert.deepEqual(ensured.map((root) => workspaceKeyOf(root)), [workspaceKeyOf(rootDir)], 'workspace root came from live session.header.cwd, not projcache');
    assert.equal(client.bootstraps.some((batch) => batch.some((item) => item.sessionId === 'sid-new-leader' && item.role === 'leader')), true);
    assert.equal(leader.restrictCalls.length, 0, 'leader never receives an all-hidden MOSS restriction');
    const firstSnapshot = leader.snapshot();
    assert.equal(firstSnapshot.length, 72, 'first captured tool set has 31 base + 41 MOSS tools');
    for (const name of ['dmt_summary', 'dmt_create', 'dmt_board_init', 'team_member', 'team_task_create']) assert.equal(firstSnapshot.includes(name), true, 'first snapshot includes ' + name);
    assert.equal(guard({ name: 'dmt_create', agent: leader.agent }), undefined);
    const resolved = await state.resolveBinding('sid-new-leader', leader.agent);
    assert.equal(resolved.role, 'leader');
    assert.equal(workspaceKeyOf(resolved.workspaceRoot), workspaceKeyOf(rootDir));
  } finally {
    state.dispose();
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('m347 pending-binding: unresolved moss-team sync stays fail-closed then bounded retry lifts to full visibility', async () => {
  let bound = false;
  let resolveCalls = 0;
  let guard = null;
  const ctx = {
    tools: { guard(fn) { guard = fn; return () => {}; } },
    get(name) { return name === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined; },
  };
  const scope = createDmtToolScope({
    ctx,
    resolveBinding: async () => { resolveCalls += 1; return bound ? { managed: true, teamId: 'team-a', role: 'leader' } : null; },
  });
  const entry = makeToolAgent('sid-pending');
  try {
    const first = await scope.syncAgent(entry.agent, { reactivate: true });
    assert.equal(first.role, 'pending-binding');
    assert.deepEqual(entry.restrictCalls[0], [...MOSS_SCOPED_TOOL_NAMES], 'unresolved binding still hides all MOSS tools');
    assert.equal(entry.snapshot().length, 31);
    assert.match(guard({ name: 'dmt_summary', agent: entry.agent }), /超出当前团队角色/, 'pending binding stays fail-closed in guard');
    bound = true;
    await sleep(170);
    assert.equal(resolveCalls >= 2, true, 'pending retry re-attempted binding resolution');
    assert.equal(entry.lifts.length >= 1, true, 'recovered binding lifts the temporary hide-all restriction');
    assert.equal(entry.snapshot().length, 72);
    assert.equal(guard({ name: 'dmt_summary', agent: entry.agent }), undefined);
  } finally {
    scope.dispose();
  }
});

test('m347 member binding resolves during first activation via creation context and on re-activation via durable catalog; first snapshot has 49 tools', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m347-member-'));
  const agents = new Map();
  const root = { id: 'sid-root', name: 'lead', session: { id: 'sid-root', header: { id: 'sid-root', cwd: rootDir }, snapshotEvents: () => [] } };
  const child = makeToolAgent('sid-child', { header: { id: 'sid-child', parentSession: 'sid-root', origin: 'subagent', delegationDepth: 1 } });
  agents.set(root.id, root);
  agents.set(child.agent.id, child.agent);
  const subagents = { rootOf() { throw new Error('agent has no active runtime owner'); }, namesOf() { throw new Error('agent has no active runtime owner'); } };
  const ctx = { get(name) { if (name === 'subagents') return subagents; if (name === 'agents') return { get: (id) => agents.get(id), list: () => [...agents.values()] }; return undefined; } };
  const bindings = [];
  const activations = [];
  const makeResolver = () => createMemberBindingResolver({
    ctx,
    getAgents: () => ({ get: (id) => agents.get(id), list: () => [...agents.values()] }),
    bootstrap: async (request) => { bindings.push(structuredClone(request)); return { sessionTokens: Object.fromEntries(request.map((item) => [item.sessionId, 'tok-' + item.sessionId])) }; },
    resolveRootBinding: async (rootSessionId) => (rootSessionId === 'sid-root' ? { managed: true, teamId: 'team-a', role: 'leader' } : null),
    activateMember: async (input) => { activations.push(structuredClone(input)); return true; },
    onWarning: () => {},
  });
  let guard = null;
  const firstResolver = makeResolver();
  const memberScope = createDmtToolScope({
    ctx: { tools: { guard(fn) { guard = fn; return () => {}; } }, get(name) { return name === 'agentPresets' ? { composedPreset: () => 'moss-team' } : (name === 'subagents' ? subagents : undefined); } },
    resolveBinding: (sid, exec) => firstResolver.resolve(sid, exec),
  });
  try {
    const firstBinding = await runWithMemberCreation({ parentSessionId: 'sid-root', name: 'analyst-1' }, async () => {
      await Promise.resolve();
      const resolved = await memberScope.syncAgent(child.agent, { reactivate: true });
      return resolved;
    });
    assert.equal(firstBinding.role, 'member', 'creation context resolves analyst-1 before subagent resident is published');
    assert.equal(firstBinding.applied, true);
    assert.equal(bindings.length, 1);
    assert.deepEqual(bindings[0], [{ sessionId: 'sid-child', teamId: 'team-a', role: 'member', memberId: 'analyst-1' }]);
    assert.deepEqual(activations[0], { sessionId: 'sid-child', teamId: 'team-a', memberId: 'analyst-1', role: 'analyst', rootSessionId: 'sid-root' });
    assert.equal(child.restrictCalls.at(-1).length, MOSS_SCOPED_TOOL_NAMES.length - ROLE_VISIBLE_SCOPED_TOOLS.member.length);
    const firstSnapshot = child.snapshot();
    assert.equal(firstSnapshot.length, 49, 'member first snapshot has 31 base + 18 member MOSS tools');
    for (const name of ['dmt_start', 'dmt_comment', 'dmt_submit', 'dmt_summary', 'team_task_create']) assert.equal(firstSnapshot.includes(name), true, 'member first snapshot includes ' + name);
    for (const name of ['dmt_arrange', 'dmt_create', 'dmt_board_init', 'team_member']) assert.equal(firstSnapshot.includes(name), false, 'member first snapshot excludes ' + name);
    assert.match(guard({ name: 'dmt_create', agent: child.agent }), /超出当前团队角色/);
    assert.equal(guard({ name: 'dmt_start', agent: child.agent }), undefined);

    root.session.snapshotEvents = () => [{ type: 'subagent/catalog', data: { childId: 'sid-child', name: 'reviewer-2' } }];
    const secondResolver = makeResolver();
    const second = await secondResolver.resolve('sid-child', child.agent);
    assert.equal(second.memberId, 'reviewer-2', 'resumed activation resolves member name from parent durable catalog');
    assert.equal(second.role, 'reviewer');
    assert.equal(second.dynamicMember, true);
  } finally {
    memberScope.dispose();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('m347 session reset rebound explicitly syncs the new leader before prompt; old restriction is lifted to full 72-tool visibility', async () => {
  class FakeHarnessError extends Error {}
  const newLeader = makeToolAgent('sid-reset-leader');
  const agents = [newLeader.agent];
  let guard = null;
  const ctx = {
    on() { return () => {}; },
    get(name) {
      if (name === 'agents') return { list: () => agents, get: (id) => agents.find((agent) => agent.id === id) };
      if (name === 'agentPresets') return { composedPreset: () => 'moss-team' };
      return undefined;
    },
    tools: { guard(fn) { guard = fn; return () => {}; }, register() { return () => {}; } },
  };
  const state = await attachHost(ctx, {
    client: fakeClient(), HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    resolveBinding: async () => null,
    spoolPath: path.join(os.tmpdir(), 'moss-m347-reset-' + process.pid + '.jsonl'), maxAttempts: 1,
  });
  try {
    await state.toolScope.syncAgent(newLeader.agent, { reactivate: true });
    assert.equal(newLeader.snapshot().length, 31, 'simulated reset new leader starts restricted before rebound binding');
    const rebound = { managed: true, teamId: 'team-a', role: 'leader', workspaceRoot: 'C:/ws', workspaceKey: 'c:/ws', leaderSessionId: 'sid-reset-leader', workspaceAutoLeader: true };
    assert.equal(await state.syncLeaderVisibilityAfterRebound('sid-reset-leader', rebound), true);
    assert.equal(newLeader.restrictCalls.length >= 1, true);
    assert.equal(newLeader.lifts.length >= 1, true, 'rebound sync lifts the pending/reset restriction');
    assert.equal(newLeader.snapshot().length, 72, 'new leader has full 72-tool visibility immediately after rebound sync');
    assert.equal(guard({ name: 'dmt_summary', agent: newLeader.agent }), undefined);
    assert.equal(await state.syncLeaderVisibilityAfterRebound('sid-not-live', rebound), false);
    const hostSource = fs.readFileSync(new URL('../adapter/host-plugin.js', import.meta.url), 'utf8');
    assert.equal(hostSource.includes('await syncLeaderVisibilityAfterRebound(toSessionId, reboundBinding)'), true, 'onLeaderRebound awaits leader visibility sync before returning to reset prompt');
  } finally {
    state.dispose();
  }
});

test('m347 team_member creation context reaches the member resolver while startActivation creates the child', async () => {
  const toolMember = await import('../adapter/tool-team-member.js');
  const root = { id: 'sid-root', name: 'lead', session: { id: 'sid-root', header: { id: 'sid-root' }, snapshotEvents: () => [] } };
  const child = { id: 'sid-child', session: { id: 'sid-child', header: { id: 'sid-child', parentSession: 'sid-root', origin: 'subagent', delegationDepth: 1 } } };
  const agents = new Map([[root.id, root], [child.id, child]]);
  const subagents = { rootOf() { throw new Error('agent has no active runtime owner'); }, namesOf() { throw new Error('agent has no active runtime owner'); } };
  const ctx = {
    logger: { warn() {} },
    tools: { register(definition) { ctx.definition = definition; return () => {}; } },
    on() { return () => {}; },
    effect(fn) { return fn(); },
    get(name) {
      if (name === 'subagents') return subagents;
      if (name === 'agents') return { get: (id) => agents.get(id), list: () => [...agents.values()] };
      return undefined;
    },
    systemPrompt: { getSectionOrder() { return 2800; }, getContextOrder() { return 120; }, section() { return () => {}; }, context() { return () => {}; } },
    subagents: {
      maxActiveSubagents: 4,
      resolveMaxDepth() { return 2; },
      getProvider(name) { return name === 'spawn' ? { name: 'spawn', capabilities: { agentOptions: true }, continuable: true } : undefined; },
      async startActivation(spec) {
        await Promise.resolve();
        const resolved = await resolver.resolve('sid-child', child);
        ctx.bound = resolved;
        return { name: spec.name, messageId: 'msg-1', activationId: 'act-1' };
      },
    },
  };
  const resolver = createMemberBindingResolver({
    ctx,
    getAgents: () => ({ get: (id) => agents.get(id), list: () => [...agents.values()] }),
    bootstrap: async (request) => ({ sessionTokens: Object.fromEntries(request.map((item) => [item.sessionId, 'tok-' + item.sessionId])) }),
    resolveRootBinding: async (rootSessionId) => (rootSessionId === 'sid-root' ? { managed: true, teamId: 'team-a', role: 'leader' } : null),
    onWarning: () => {},
  });
  assert.equal(toolMember.apply(ctx), true);
  assert.ok(ctx.definition);
  const result = await ctx.definition.execute({ name: 'analyst-1', prompt: '请只回复 READY' }, { agent: root, signal: new AbortController().signal });
  assert.deepEqual(result, { kind: 'activation', name: 'analyst-1' });
  assert.equal(ctx.bound?.memberId, 'analyst-1');
  assert.equal(ctx.bound?.role, 'member');
  assert.equal(ctx.bound?.parentSessionId, 'sid-root');
});
