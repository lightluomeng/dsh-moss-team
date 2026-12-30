import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPolicyRuntime, ModelPolicyRuntimeError, parseModelPolicyResponse } from '../adapter/model-policy-runtime.js';
import { createOwnerBffPlugin } from '../adapter/owner-bff.js';

const flash = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' };
const pro = { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' };
const proDefault = { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' };
const availableModels = [
  { id: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash', defaultEffort: 'high', allowedEfforts: ['off', 'low', 'high', 'max'] },
  { id: 'deepseek-official/deepseek-v4-pro', provider: 'deepseek-official', model: 'deepseek-v4-pro', defaultEffort: 'high', allowedEfforts: ['off', 'low', 'high', 'max'] }
];

function roleResponse(revision = 1, leader = pro, member = flash) {
  return {
    ok: true, supported: true, schemaVersion: 1, revision, catalogRevision: 1, leaderEpoch: 1, canEdit: true, readOnly: false,
    catalogStatus: 'ready', catalogEmpty: false, availableModels,
    policy: { schemaVersion: 1, mode: 'role', roles: { leader: { ...leader }, member: { ...member } }, leader: { ...leader }, member: { ...member }, members: {} }
  };
}

function memberResponse(revision, members) {
  return {
    ok: true, supported: true, schemaVersion: 1, revision, catalogRevision: 1, leaderEpoch: 1, canEdit: true, readOnly: false,
    catalogStatus: 'ready', catalogEmpty: false, availableModels,
    policy: { schemaVersion: 1, mode: 'member', roles: { leader: null, member: null }, members }
  };
}

function clearResponse(revision) {
  return { ok: true, supported: true, schemaVersion: 1, revision, catalogRevision: 1, leaderEpoch: 1, canEdit: true, readOnly: false, catalogStatus: 'ready', catalogEmpty: false, availableModels, policy: null };
}

function createFakeRuntime({ descendants = [], failSelect = null, failLeader = null, failDescendants = null, providers = {} } = {}) {
  const state = {
    leaderCalls: [],
    memberCalls: [],
    listCalls: [],
    startCalls: [],
    descendants,
    failSelect,
    failLeader,
    failDescendants,
    providers
  };
  const sessionController = {
    async selectModel(request) {
      state.leaderCalls.push(request);
      if (state.failLeader) throw state.failLeader;
      return { selected: request.reasoningEffort === undefined ? { provider: request.provider, model: request.model } : { provider: request.provider, model: request.model, reasoningEffort: request.reasoningEffort } };
    }
  };
  const subagents = {
    async listDescendants(rootId, signal) {
      state.listCalls.push({ rootId, signalAborted: signal?.aborted === true });
      if (state.failDescendants) throw state.failDescendants;
      return state.descendants;
    },
    async selectModelByUser(request, signal) {
      state.memberCalls.push({ ...request, signalAborted: signal?.aborted === true });
      const failure = state.failSelect && state.failSelect(request);
      if (failure) throw failure;
      return { selected: request.reasoningEffort === undefined ? { provider: request.provider, model: request.model } : { provider: request.provider, model: request.model, reasoningEffort: request.reasoningEffort } };
    },
    async startActivation(spec) {
      state.startCalls.push(spec);
      return { childId: 'child-new', name: spec.name ?? 'agent-1' };
    },
    getProvider(name) {
      return state.providers[name];
    },
    rootOf(parent) {
      return parent.__root ?? parent;
    }
  };
  return { state, sessionController, subagents };
}

function createRuntime({ fake, loadPolicy, resolveBinding = async (sessionId) => sessionId === 'root-1' ? { managed: true, role: 'leader', teamId: 'team-a' } : null, timeoutMs = 1000 } = {}) {
  return createModelPolicyRuntime({
    sessionController: fake.sessionController,
    subagents: fake.subagents,
    resolveBinding,
    loadPolicy,
    timeoutMs,
    now: () => 1000
  });
}

test('role policy applies leader and every continuable member with exact selection and idempotent replay', async () => {
  const fake = createFakeRuntime({ descendants: [
    { kind: 'child', id: 'child-a', mode: 'continuable', parentId: 'root-1', depth: 1, name: 'dev' },
    { kind: 'child', id: 'child-b', mode: 'one-shot', parentId: 'root-1', depth: 1 },
    { kind: 'child', id: 'child-c', mode: 'continuable', parentId: 'root-1', depth: 1, name: 'rev' },
    { kind: 'diagnostic', id: 'bad', reason: 'corrupt' }
  ] });
  const runtime = createRuntime({ fake });
  const saved = roleResponse(1);
  const receipt = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response: saved });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.revision, 1);
  assert.equal(receipt.policyMode, 'role');
  assert.equal(receipt.applied, 3);
  assert.equal(receipt.failed, 0);
  assert.deepEqual(receipt.targets.map((target) => [target.target, target.sessionId, target.status]), [['leader', 'root-1', 'applied'], ['member', 'child-a', 'applied'], ['member', 'child-c', 'applied']]);
  assert.deepEqual(fake.state.leaderCalls, [{ sessionId: 'root-1', ...pro }]);
  assert.deepEqual(fake.state.memberCalls, [{ childSessionId: 'child-a', ...flash, signalAborted: false }, { childSessionId: 'child-c', ...flash, signalAborted: false }]);
  assert.equal(fake.state.listCalls.length, 1);

  const replay = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response: saved });
  assert.equal(replay.replayed, true);
  assert.equal(fake.state.leaderCalls.length, 1);
  assert.equal(fake.state.memberCalls.length, 2);
  assert.equal(runtime.snapshot('team-a').revision, 1);
});

test('member overrides take precedence over role defaults and non-switchable or leader targets fail truthfully', async () => {
  const fake = createFakeRuntime({ descendants: [
    { kind: 'child', id: 'child-a', mode: 'continuable', parentId: 'root-1', depth: 1 },
    { kind: 'child', id: 'child-b', mode: 'one-shot', parentId: 'root-1', depth: 1 },
    { kind: 'child', id: 'child-c', mode: 'continuable', parentId: 'root-1', depth: 1 }
  ] });
  const runtime = createRuntime({ fake });
  const response = roleResponse(3, pro, flash);
  response.policy.members = { 'child-a': { ...proDefault }, 'child-b': { ...flash }, 'root-1': { ...flash }, 'offline-child': { ...flash } };
  const receipt = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.targets.find((target) => target.sessionId === 'child-a').selection.model, 'deepseek-v4-pro');
  assert.equal(receipt.targets.find((target) => target.sessionId === 'child-c').selection.model, 'deepseek-flash');
  assert.equal(fake.state.memberCalls.find((call) => call.childSessionId === 'child-a').model, 'deepseek-v4-pro');
  assert.equal(fake.state.memberCalls.find((call) => call.childSessionId === 'child-c').model, 'deepseek-flash');
  assert.equal(fake.state.memberCalls.some((call) => call.childSessionId === 'child-b'), false);
  assert.equal(fake.state.memberCalls.some((call) => call.childSessionId === 'root-1'), false);
  assert.equal(receipt.targets.find((target) => target.sessionId === 'child-b').code, 'member_not_switchable');
  assert.equal(receipt.targets.find((target) => target.target === 'member' && target.sessionId === 'root-1').code, 'member_target_is_leader');
  assert.equal(receipt.targets.find((target) => target.sessionId === 'offline-child').status, 'applied');
  assert.equal(fake.state.leaderCalls.length, 1);
});

test('member mode only applies overrides and does not touch leader or unrelated members', async () => {
  const fake = createFakeRuntime({ descendants: [{ kind: 'child', id: 'child-a', mode: 'continuable', parentId: 'root-1', depth: 1 }, { kind: 'child', id: 'child-c', mode: 'continuable', parentId: 'root-1', depth: 1 }] });
  const runtime = createRuntime({ fake });
  const receipt = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response: memberResponse(2, { 'child-a': { ...pro } }) });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.policyMode, 'member');
  assert.equal(fake.state.leaderCalls.length, 0);
  assert.deepEqual(fake.state.memberCalls.map((call) => call.childSessionId), ['child-a']);
  assert.equal(receipt.applied, 1);
});

test('unknown model and invalid effort fail before runtime calls and keep the runtime untouched', async () => {
  const fake = createFakeRuntime({ descendants: [{ kind: 'child', id: 'child-a', mode: 'continuable', parentId: 'root-1', depth: 1 }] });
  const runtime = createRuntime({ fake });
  const response = roleResponse(1, { provider: 'deepseek-official', model: 'missing-model' }, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'extreme' });
  const receipt = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.applied, 0);
  assert.equal(receipt.targets.find((target) => target.target === 'leader').code, 'model_unavailable');
  assert.equal(receipt.targets.find((target) => target.sessionId === 'child-a').code, 'invalid_reasoning_effort');
  assert.equal(fake.state.leaderCalls.length, 0);
  assert.equal(fake.state.memberCalls.length, 0);
});

test('runtime failures are reported per target and retry only failed targets until success', async () => {
  const fake = createFakeRuntime({ descendants: [{ kind: 'child', id: 'child-a', mode: 'continuable', parentId: 'root-1', depth: 1 }], failLeader: Object.assign(new Error('leader route rejected'), { code: 'MODEL_UNAVAILABLE' }) });
  const runtime = createRuntime({ fake });
  const response = roleResponse(1);
  const first = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response });
  assert.equal(first.ok, false);
  assert.equal(first.applied, 1);
  assert.equal(first.failed, 1);
  assert.equal(first.targets.find((target) => target.target === 'leader').code, 'MODEL_UNAVAILABLE');
  assert.equal(fake.state.leaderCalls.length, 1);
  assert.equal(fake.state.memberCalls.length, 1);

  fake.state.failLeader = null;
  const retry = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response });
  assert.equal(retry.ok, true);
  assert.equal(retry.applied, 1);
  assert.equal(retry.cached, 1);
  assert.equal(fake.state.leaderCalls.length, 2);
  assert.equal(fake.state.memberCalls.length, 1);
  assert.equal(runtime.snapshot('team-a').result.ok, true);

  const replay = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response });
  assert.equal(replay.replayed, true);
  assert.equal(fake.state.leaderCalls.length, 2);
  assert.equal(fake.state.memberCalls.length, 1);
});

test('CAS revision update re-applies new policy and member discovery failure is explicit', async () => {
  const fake = createFakeRuntime({ descendants: [{ kind: 'child', id: 'child-a', mode: 'continuable', parentId: 'root-1', depth: 1 }, { kind: 'child', id: 'child-c', mode: 'continuable', parentId: 'root-1', depth: 1 }] });
  const runtime = createRuntime({ fake });
  assert.equal((await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response: roleResponse(1, pro, flash) })).ok, true);
  assert.equal(fake.state.leaderCalls.length, 1);
  assert.equal(fake.state.memberCalls.length, 2);
  const updated = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response: roleResponse(2, proDefault, pro) });
  assert.equal(updated.ok, true);
  assert.equal(updated.revision, 2);
  assert.equal(updated.applied, 3);
  assert.equal(fake.state.leaderCalls.at(-1).model, 'deepseek-v4-pro');
  assert.equal(fake.state.leaderCalls.at(-1).reasoningEffort, 'high');
  assert.deepEqual(fake.state.memberCalls.slice(-2).map((call) => call.reasoningEffort), ['max', 'max']);

  const failing = createFakeRuntime({ failDescendants: Object.assign(new Error('catalog read failed'), { code: 'CORRUPT' }) });
  const failingRuntime = createRuntime({ fake: failing });
  const receipt = await failingRuntime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response: roleResponse(1) });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.targets.find((target) => target.target === 'member_discovery').code, 'member_list_unavailable');
  assert.equal(failing.state.memberCalls.length, 0);
  assert.equal(failing.state.leaderCalls.length, 1);
});

test('clear policy makes no runtime calls and lets new members fall back to native inheritance', async () => {
  let current = roleResponse(1);
  const fake = createFakeRuntime({ descendants: [] });
  const runtime = createRuntime({ fake, loadPolicy: async () => current });
  await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response: roleResponse(1) });
  assert.equal(fake.state.leaderCalls.length, 1);
  const cleared = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response: clearResponse(2) });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.applied, 0);
  assert.equal(fake.state.leaderCalls.length, 1);
  assert.equal(runtime.attachSubagents(fake.subagents), true);
  current = clearResponse(2);
  const parent = { id: 'root-1' };
  await fake.subagents.startActivation({ provider: 'spawn', label: 'x', prompt: [{ type: 'text', text: 'hi' }], parent, signal: new AbortController().signal, delivery: 'parent', name: 'worker-1' });
  assert.equal(fake.state.startCalls.at(-1).agentOptions, undefined);

  current = roleResponse(3, pro, flash);
  await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'root-1', response: current });
  const inputSpec = { provider: 'spawn', label: 'x', prompt: [{ type: 'text', text: 'hi' }], parent, signal: new AbortController().signal, delivery: 'parent', name: 'worker-2', agentOptions: { maxTokens: 1200, provider: 'old', model: 'old', reasoningEffort: 'off' } };
  await fake.subagents.startActivation(inputSpec);
  const injected = fake.state.startCalls.at(-1);
  assert.deepEqual(injected.agentOptions, { ...flash, maxTokens: 1200 });
  assert.notEqual(injected, inputSpec);
  assert.equal(inputSpec.agentOptions.provider, 'old');
  runtime.dispose();
});

test('new member injection handles parent root resolution, invalid default and unsupported providers', async () => {
  let current = roleResponse(1, proDefault, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' });
  const fake = createFakeRuntime({ providers: { spawn: { name: 'spawn', capabilities: { agentOptions: true } }, limited: { name: 'limited', capabilities: { agentOptions: false } } } });
  const runtime = createRuntime({ fake, loadPolicy: async () => current });
  assert.equal(runtime.attachSubagents(fake.subagents), true);
  const parent = { id: 'member-parent', __root: { id: 'root-1' } };
  await fake.subagents.startActivation({ provider: 'spawn', label: 'x', prompt: [], parent, signal: new AbortController().signal, delivery: 'parent', name: 'worker-1' });
  assert.deepEqual(fake.state.startCalls.at(-1).agentOptions, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' });

  await assert.rejects(() => fake.subagents.startActivation({ provider: 'limited', label: 'x', prompt: [], parent, signal: new AbortController().signal, delivery: 'parent', name: 'worker-2' }), (error) => error instanceof ModelPolicyRuntimeError && error.code === 'member_model_injection_unsupported');
  current = roleResponse(2, proDefault, { provider: 'deepseek-official', model: 'missing-model' });
  await assert.rejects(() => fake.subagents.startActivation({ provider: 'spawn', label: 'x', prompt: [], parent, signal: new AbortController().signal, delivery: 'parent', name: 'worker-3' }), (error) => error.code === 'model_unavailable');
  assert.equal(fake.state.startCalls.some((spec) => spec.name === 'worker-2' || spec.name === 'worker-3'), false);
  await fake.subagents.startActivation({ provider: 'spawn', label: 'x', prompt: [], parent: { id: 'ordinary-root' }, signal: new AbortController().signal, delivery: 'parent', name: 'ordinary-1' });
  assert.equal(fake.state.startCalls.at(-1).agentOptions, undefined);
  runtime.dispose();
  assert.equal(typeof fake.subagents.startActivation, 'function');
  const calls = fake.state.startCalls.length;
  await fake.subagents.startActivation({ provider: 'spawn', label: 'x', prompt: [], parent, signal: new AbortController().signal, delivery: 'parent', name: 'after-dispose' });
  assert.equal(fake.state.startCalls.length, calls + 1);
  assert.equal(fake.state.startCalls.at(-1).agentOptions, undefined);
});

test('startup reconciliation applies persisted policy once and reports load failure without throwing', async () => {
  const fake = createFakeRuntime({ descendants: [{ kind: 'child', id: 'child-a', mode: 'continuable', parentId: 'root-1', depth: 1 }] });
  let loadCalls = 0;
  const runtime = createRuntime({ fake, loadPolicy: async (teamId, sid) => { loadCalls += 1; assert.equal(teamId, 'team-a'); assert.equal(sid, 'root-1'); return roleResponse(1); } });
  const first = await runtime.onAgentCreated('root-1', { source: 'resume' });
  assert.equal(first.ok, true);
  assert.equal(first.trigger, 'startup');
  assert.equal(fake.state.leaderCalls.length, 1);
  const second = await runtime.onAgentCreated('root-1', { source: 'resume' });
  assert.equal(second.replayed, true);
  assert.equal(fake.state.leaderCalls.length, 1);
  assert.equal(loadCalls, 2);
  const ordinary = await runtime.onAgentCreated('ordinary-session');
  assert.equal(ordinary, null);

  const failedRuntime = createModelPolicyRuntime({
    sessionController: fake.sessionController, subagents: fake.subagents, resolveBinding: async () => ({ managed: true, role: 'leader', teamId: 'team-fail' }), loadPolicy: async () => { throw new Error('unreachable'); }, timeoutMs: 1000
  });
  const failed = await failedRuntime.onAgentCreated('root-fail');
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'model_policy_unavailable');
  assert.equal(failed.trigger, 'startup');
});

test('parser accepts legacy and member policies and rejects malformed runtime policy documents', () => {
  const parsed = parseModelPolicyResponse(roleResponse(4));
  assert.equal(parsed.mode, 'role');
  assert.equal(parsed.leader.model, 'deepseek-v4-pro');
  assert.equal(parsed.member.reasoningEffort, 'low');
  assert.equal(parsed.cleared, false);
  assert.equal(parseModelPolicyResponse(clearResponse(5)).cleared, true);
  assert.throws(() => parseModelPolicyResponse({ ok: true, revision: 1, policy: { mode: 'role', roles: { leader: pro } } }), (error) => error.code === 'invalid_policy_response');
  assert.throws(() => parseModelPolicyResponse({ ok: false, error: { code: 'x' } }), (error) => error.code === 'invalid_policy_response');
  assert.throws(() => parseModelPolicyResponse({ ok: true, revision: 1, policy: { mode: 'member', members: {} } }), (error) => error.code === 'invalid_policy_response');
  assert.throws(() => parseModelPolicyResponse({ ok: true, revision: 1, policy: { mode: 'member', members: { 'child\u0000': flash } } }), (error) => error.code === 'invalid_policy');
});

function fakeRes() {
  return {
    status: null, headers: null, chunks: [], writableEnded: false, headersSent: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    write(chunk) { if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.from(chunk)); },
    end(chunk) { if (chunk !== undefined && chunk !== null && chunk.length > 0) this.chunks.push(Buffer.from(chunk)); this.writableEnded = true; },
    destroy() { this.writableEnded = true; }, on() {}, off() {},
    get body() { return Buffer.concat(this.chunks).toString('utf8'); }
  };
}

test('owner-bff invokes runtime consumer after successful policy save and attaches its receipt', async () => {
  const routes = new Map();
  const connection = { async admit() { return { peer: { id: 'root-1', principal: { kind: 'owner' }, signal: { aborted: false } } }; } };
  const webServer = { register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path); } };
  const seen = [];
  let failHook = false;
  const modelPolicyRuntime = {
    async onPolicySaved(input) {
      seen.push(input);
      if (failHook) throw new Error('hook exploded');
      return { ok: true, teamId: input.teamId, leaderSessionId: input.leaderSessionId, revision: input.response.revision, applied: 1, failed: 0, targets: [] };
    }
  };
  const plugin = createOwnerBffPlugin({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', panelToken: 'panel-secret', adapterToken: 'adapter-secret', connection, modelPolicyRuntime,
    fetchImpl: async (url, options) => {
      if (url.includes('/model-policy')) return new Response(JSON.stringify(url.endsWith('/catalog') ? { ok: true, changed: true } : roleResponse(2)), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  await plugin.apply({ webServer, connection });
  const settings = routes.get('/moss-team/client/settings');
  const invoke = async (request) => { const res = fakeRes(); await settings.handler(request, res); return res; };
  const headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json' };
  const saved = await invoke({ url: '/moss-team/client/settings/model-policy?teamId=team-a', method: 'POST', headers, body: Buffer.from(JSON.stringify({ expectedRevision: 1, commandId: 'cmd-1', policy: null })), on() {}, off() {} });
  assert.equal(saved.status, 200);
  const savedBody = JSON.parse(saved.body);
  assert.equal(savedBody.revision, 2);
  assert.equal(savedBody.runtimeApply.ok, true);
  assert.equal(savedBody.runtimeApply.leaderSessionId, 'root-1');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].teamId, 'team-a');
  assert.equal(seen[0].leaderSessionId, 'root-1');
  assert.equal(seen[0].response.revision, 2);

  const catalog = await invoke({ url: '/moss-team/client/settings/model-policy/catalog?teamId=team-a', method: 'POST', headers, body: Buffer.from(JSON.stringify({ catalog: { groups: [] } })), on() {}, off() {} });
  assert.equal(catalog.status, 200);
  assert.equal(seen.length, 1);
  const get = await invoke({ url: '/moss-team/client/settings/model-policy?teamId=team-a', method: 'GET', headers: { host: '127.0.0.1:3080' }, on() {}, off() {} });
  assert.equal(get.status, 200);
  assert.equal(JSON.parse(get.body).runtimeApply, undefined);
  failHook = true;
  const failedHook = await invoke({ url: '/moss-team/client/settings/model-policy?teamId=team-a', method: 'POST', headers, body: Buffer.from(JSON.stringify({ expectedRevision: 2, commandId: 'cmd-2', policy: null })), on() {}, off() {} });
  assert.equal(failedHook.status, 200);
  assert.equal(JSON.parse(failedHook.body).runtimeApply.ok, false);
  assert.equal(JSON.parse(failedHook.body).runtimeApply.error.code, 'runtime_apply_failed');
  plugin.state.dispose();
});
