import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ModelPolicyAdapterError,
  normalizeDshModelCatalog,
  loadDshModelCatalog,
  createModelPolicyAdapter
} from '../adapter/model-policy.js';
import { createOwnerBffPlugin } from '../adapter/owner-bff.js';

const rawCatalog = {
  groups: [
    { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', description: 'General', reasoning: { defaultEffort: 'medium', efforts: ['low', 'medium', 'high'] } }] },
    { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-a', name: 'GPT A' }] }
  ],
  default: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' }
};

const rc4RuntimeCatalog = {
  status: 'ready',
  current: { provider: 'deepseek-official', model: 'deepseek-flash' },
  groups: [
    {
      id: 'deepseek-official',
      name: 'DeepSeek API',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek-V4.1-Flash',
          reasoning: {
            efforts: [
              { id: 'off', name: 'Off', description: 'Use for simple tasks that do not need reasoning.' },
              { id: 'low', name: 'Low', description: 'Prefer for routine or latency-sensitive tasks.' },
              { id: 'high', name: 'High', description: 'The default balance for most tasks.' },
              { id: 'max', name: 'Max', description: 'Reserve for the hardest quality-first tasks.' }
            ],
            defaultEffort: 'high'
          }
        },
        {
          id: 'deepseek-v4-pro',
          name: 'DeepSeek-V4-Pro',
          description: 'Stronger agentic coding, knowledge, and difficult reasoning; suited to complex or quality-critical tasks at higher cost.',
          reasoning: {
            efforts: [
              { id: 'off', name: 'Off', description: 'Use for simple tasks that do not need reasoning.' },
              { id: 'low', name: 'Low', description: 'Prefer for routine or latency-sensitive tasks.' },
              { id: 'high', name: 'High', description: 'The default balance for most tasks.' },
              { id: 'max', name: 'Max', description: 'Reserve for the hardest quality-first tasks.' }
            ],
            defaultEffort: 'high'
          }
        }
      ]
    }
  ]
};

const ownerHeaders = { host: '127.0.0.1:3080' };
const mutationHeaders = { ...ownerHeaders, origin: 'http://127.0.0.1:3080', 'content-type': 'application/json' };

function fakeRes() {
  return {
    status: null, headers: null, chunks: [], writableEnded: false, headersSent: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    write(chunk) { if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.from(chunk)); },
    end(chunk) { if (chunk !== undefined && chunk !== null && chunk.length > 0) this.chunks.push(Buffer.from(chunk)); this.writableEnded = true; },
    destroy() { this.destroyed = true; this.writableEnded = true; },
    on() {}, off() {},
    get body() { return Buffer.concat(this.chunks).toString('utf8'); }
  };
}

function req(url, { method = 'GET', headers = ownerHeaders, body = undefined } = {}) {
  return { url, method, headers, body, on() {}, off() {} };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

test('DSH catalog normalizer accepts raw groups/default and remote models.catalog wrapper without fabricating models', () => {
  const normalized = normalizeDshModelCatalog(rawCatalog, { now: 5000 });
  assert.equal(normalized.schemaVersion, 1);
  assert.equal(normalized.source, 'dsh-model-catalog');
  assert.equal(normalized.capturedAtMs, 5000);
  assert.deepEqual(normalized.default, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' });
  assert.deepEqual(normalized.groups.map((group) => group.id), ['deepseek', 'openai']);
  assert.equal(normalized.groups[0].models[0].reasoning.defaultEffort, 'medium');
  assert.deepEqual(normalized.groups[0].models[0].reasoning.efforts, ['low', 'medium', 'high']);
  const wrapped = normalizeDshModelCatalog({ ok: true, value: rawCatalog }, { now: 6000 });
  assert.equal(wrapped.capturedAtMs, 6000);
  assert.equal(wrapped.groups.length, 2);
  assert.equal(normalizeDshModelCatalog({ groups: [] }).groups.length, 0);
  assert.throws(() => normalizeDshModelCatalog({}), (error) => error instanceof ModelPolicyAdapterError && error.code === 'invalid_catalog');
  assert.throws(() => normalizeDshModelCatalog({ groups: [{ id: 'p', models: [{ id: 'x' }, { id: 'x' }] }] }), (error) => error.code === 'invalid_catalog');
  assert.throws(() => normalizeDshModelCatalog({ groups: [{ id: 'p', models: [{ id: 'x', name: 'bad\u0000name' }] }] }), (error) => error.code === 'invalid_catalog');
  assert.throws(() => normalizeDshModelCatalog({ groups: Array.from({ length: 129 }, (_, i) => ({ id: `p${i}`, models: [] })) }), (error) => error.code === 'catalog_too_large');
  assert.throws(() => normalizeDshModelCatalog({ groups: [{ id: 'p', models: [{ id: 'x', reasoning: { defaultEffort: 'high', efforts: Array.from({ length: 65 }, (_, i) => `e${i}`) } }] }] }), (error) => error.code === 'catalog_too_large');
  assert.throws(() => normalizeDshModelCatalog({ groups: [{ id: 'p', models: [{ id: 'x', description: 'bad\u0007desc' }] }] }), (error) => error.code === 'invalid_catalog');
  const mixed = normalizeDshModelCatalog({ groups: [{ id: 'p', models: [{ id: 'x', reasoning: { defaultEffort: 'high', efforts: ['low', { id: 'high', name: 'High' }, { id: 'high', name: 'Duplicate' }, { id: 'max' }] } }] }] }, { now: 7000 });
  assert.deepEqual(mixed.groups[0].models[0].reasoning.efforts, ['low', 'high', 'max']);
  assert.equal(mixed.groups[0].models[0].reasoning.defaultEffort, 'high');
  assert.throws(() => normalizeDshModelCatalog({ groups: [{ id: 'p', models: [{ id: 'x', reasoning: { efforts: [{ name: 'missing id' }] } }] }] }), (error) => error.code === 'invalid_catalog' && error.message.includes('efforts[].id'));
  assert.throws(() => normalizeDshModelCatalog({ groups: [{ id: 'p', models: [{ id: 'x', reasoning: { efforts: [{ id: '' }] } }] }] }), (error) => error.code === 'invalid_catalog');
  assert.throws(() => normalizeDshModelCatalog({ groups: [{ id: 'p', models: [{ id: 'x', reasoning: { efforts: [{ id: 'x'.repeat(257) }] } }] }] }), (error) => error.code === 'invalid_catalog');
  assert.throws(() => normalizeDshModelCatalog({ groups: [{ id: 'p', models: [{ id: 'x', reasoning: { efforts: [{ id: 'bad\u0000id' }] } }] }] }), (error) => error.code === 'invalid_catalog');
  assert.throws(() => normalizeDshModelCatalog({ groups: [{ id: 'p', models: [{ id: 'x', reasoning: { defaultEffort: 'medium', efforts: [{ id: 'low' }, { id: 'high' }] } }] }] }), (error) => error.code === 'invalid_catalog' && error.message.includes('defaultEffort'));
});

test('real DSH rc.4 object efforts normalize through loadDshModelCatalog and product syncCatalogFromRuntime without mapping', async () => {
  const runtime = {
    modelDirectories: {
      directoryFor(id) {
        assert.equal(id, 'root-rc4');
        return { async load() { return rc4RuntimeCatalog; } };
      }
    },
    remote: { models: { async catalog() { return { ok: true, value: rc4RuntimeCatalog }; } } }
  };
  const loaded = await loadDshModelCatalog(runtime, 'root-rc4');
  assert.equal(loaded.status, 'ready');
  assert.equal(loaded.source, 'dsh-model-directory');
  assert.equal(loaded.empty, false);
  assert.equal(loaded.modelCount, 2);
  assert.deepEqual(loaded.current, { provider: 'deepseek-official', model: 'deepseek-flash' });
  const normalized = normalizeDshModelCatalog({ schemaVersion: 1, source: loaded.source, capturedAtMs: 9000, groups: loaded.groups, default: loaded.current });
  assert.equal(normalized.groups[0].id, 'deepseek-official');
  assert.deepEqual(normalized.groups[0].models.map((model) => model.id), ['deepseek-flash', 'deepseek-v4-pro']);
  for (const model of normalized.groups[0].models) {
    assert.equal(model.reasoning.defaultEffort, 'high');
    assert.deepEqual(model.reasoning.efforts, ['off', 'low', 'high', 'max']);
  }
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return jsonResponse(200, {
      ok: true, supported: true, executed: true, changed: true, catalogRevision: 1, catalogStatus: 'ready', catalogEmpty: false,
      catalog: { source: 'dsh-model-directory', modelCount: 2, empty: false, default: loaded.current, groups: normalized.groups },
      availableModels: [{ id: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash', defaultEffort: 'high', allowedEfforts: ['off', 'low', 'high', 'max'] }]
    });
  };
  const adapter = createModelPolicyAdapter({ teamId: 'team-a', fetchImpl, now: () => 9000 });
  const synced = await adapter.syncCatalogFromRuntime(runtime, 'root-rc4', { expectedLeaderEpoch: 3 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/moss-team/client/settings/model-policy/catalog?teamId=team-a');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].body.expectedLeaderEpoch, 3);
  assert.equal(calls[0].body.catalog.source, 'dsh-model-directory');
  assert.equal(calls[0].body.catalog.capturedAtMs, 9000);
  assert.deepEqual(calls[0].body.catalog.default, { provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.equal(calls[0].body.catalog.groups[0].id, 'deepseek-official');
  assert.deepEqual(calls[0].body.catalog.groups[0].models[0].reasoning.efforts, ['off', 'low', 'high', 'max']);
  assert.equal(calls[0].body.catalog.groups[0].models[0].reasoning.defaultEffort, 'high');
  assert.equal(synced.changed, true);
  assert.equal(synced.catalogEmpty, false);
  assert.equal(synced.catalog.modelCount, 2);
  const viaRemote = await loadDshModelCatalog({ remote: runtime.remote }, 'root-rc4');
  assert.equal(viaRemote.source, 'dsh-model-catalog');
  assert.equal(viaRemote.modelCount, 2);
  assert.equal(viaRemote.empty, false);
});

test('ready runtime catalog with zero provider models is explicit empty and never reports selectable models', async () => {
  const runtime = { modelDirectories: { directoryFor() { return { async load() { return { status: 'ready', groups: [], current: null }; } }; } } };
  const loaded = await loadDshModelCatalog(runtime, 'root-empty');
  assert.equal(loaded.status, 'ready');
  assert.equal(loaded.empty, true);
  assert.equal(loaded.modelCount, 0);
  assert.deepEqual(loaded.groups, []);
  const calls = [];
  const adapter = createModelPolicyAdapter({
    teamId: 'team-a', now: () => 1000,
    fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body)); return jsonResponse(200, { ok: true, catalogStatus: 'ready', catalogEmpty: true, availableModels: [], reason: 'catalog_empty', catalog: { modelCount: 0, empty: true, groups: [] } }); }
  });
  const synced = await adapter.syncCatalogFromRuntime(runtime, 'root-empty');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].catalog.groups, []);
  assert.equal(synced.catalogEmpty, true);
  assert.deepEqual(synced.availableModels, []);
  assert.equal(synced.reason, 'catalog_empty');
});

test('DSH runtime catalog loader prefers real model directory and falls back to remote.models.catalog', async () => {
  const fromDirectory = await loadDshModelCatalog({
    modelDirectories: { directoryFor(id) { assert.equal(id, 'root-1'); return { async load() { return { groups: rawCatalog.groups, current: rawCatalog.default, status: 'ready' }; } }; } },
    remote: { models: { async catalog() { throw new Error('should not be called'); } } }
  }, 'root-1');
  assert.equal(fromDirectory.source, 'dsh-model-directory');
  assert.equal(fromDirectory.groups.length, 2);
  assert.deepEqual(fromDirectory.current, rawCatalog.default);
  const fromRemote = await loadDshModelCatalog({
    modelDirectories: { directoryFor() { return { async load() { return { groups: [], status: 'error', error: 'directory failed' }; } }; } },
    remote: { models: { async catalog() { return { ok: true, value: rawCatalog }; } } }
  }, 'root-1');
  assert.equal(fromRemote.source, 'dsh-model-catalog');
  assert.equal(fromRemote.default.provider, 'deepseek');
  await assert.rejects(() => loadDshModelCatalog({}, 'root-1'), (error) => error.code === 'catalog_unavailable' && error.retryable === true);
  await assert.rejects(() => loadDshModelCatalog({ remote: { models: { async catalog() { return { ok: false, error: { code: 'unavailable', message: 'raw /secret' } }; } } } }, 'root-1'), (error) => error.code === 'catalog_unavailable' && !error.message.includes('/secret'));
});

test('model policy adapter uses same-origin owner routes, normalizes catalog sync, preserves CAS/commandId and maps safe errors', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    if (url.includes('/catalog')) return jsonResponse(200, { ok: true, executed: true, changed: true, catalogRevision: 1, availableModels: [{ id: 'deepseek/deepseek-chat' }] });
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      if (body.commandId === 'cmd-model-unavailable') return jsonResponse(409, { ok: false, error: { code: 'model_unavailable', message: 'raw internal /secret', retryable: false } });
      return jsonResponse(200, { ok: true, executed: true, revision: body.expectedRevision + 1, policy: body.policy });
    }
    return jsonResponse(200, { ok: true, supported: true, revision: 3, catalogStatus: 'ready', policy: null });
  };
  const adapter = createModelPolicyAdapter({ teamId: 'team-a', fetchImpl, now: () => 1234 });
  const got = await adapter.getPolicy();
  assert.equal(got.revision, 3);
  assert.equal(calls[0].url, '/moss-team/client/settings/model-policy?teamId=team-a');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.authorization, undefined);
  assert.equal(calls[0].init.headers['x-moss-owner-session-id'], undefined);
  assert.equal(calls[0].init.credentials, 'same-origin');
  const synced = await adapter.syncCatalog(rawCatalog, { expectedLeaderEpoch: 2 });
  assert.equal(synced.changed, true);
  assert.equal(calls[1].url, '/moss-team/client/settings/model-policy/catalog?teamId=team-a');
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].init.headers.authorization, undefined);
  assert.equal(calls[1].body.expectedLeaderEpoch, 2);
  assert.equal(calls[1].body.catalog.schemaVersion, 1);
  assert.equal(calls[1].body.catalog.source, 'dsh-model-catalog');
  assert.equal(calls[1].body.catalog.capturedAtMs, 1234);
  assert.equal(calls[1].body.catalog.default.model, 'deepseek-chat');
  const saved = await adapter.savePolicy({ mode: 'role', leader: { provider: 'deepseek', model: 'deepseek-chat' }, member: { provider: 'deepseek', model: 'deepseek-chat' } }, { expectedRevision: 3, commandId: 'cmd-save', expectedLeaderEpoch: 2 });
  assert.equal(saved.revision, 4);
  assert.equal(calls[2].body.commandId, 'cmd-save');
  assert.equal(calls[2].body.expectedRevision, 3);
  assert.equal(calls[2].body.expectedLeaderEpoch, 2);
  assert.equal(calls[2].body.policy.mode, 'role');
  const cleared = await adapter.clearPolicy({ expectedRevision: 4, commandId: 'cmd-clear' });
  assert.equal(cleared.revision, 5);
  assert.equal(calls[3].body.policy, null);
  assert.equal(calls[3].body.expectedRevision, 4);
  await assert.rejects(() => adapter.savePolicy(null, { expectedRevision: 5, commandId: 'cmd-model-unavailable' }), (error) => {
    assert.equal(error.code, 'model_unavailable');
    assert.equal(error.status, 409);
    assert.equal(error.message.includes('/secret'), false);
    assert.equal(error.message.includes('selected model is not available'), true);
    return true;
  });
  await assert.rejects(() => adapter.savePolicy({}, { expectedRevision: 5, commandId: '../bad' }), (error) => error.code === 'invalid_command_id');
  await assert.rejects(() => adapter.savePolicy({}, { expectedRevision: -1, commandId: 'ok-id' }), (error) => error.code === 'invalid_params');
  assert.throws(() => createModelPolicyAdapter({ teamId: '../bad', fetchImpl }), (error) => error.code === 'invalid_params');
  const runtimeSynced = await adapter.syncCatalogFromRuntime({ remote: { models: { async catalog() { return { ok: true, value: rawCatalog }; } } } }, 'root-1', { expectedLeaderEpoch: 2 });
  assert.equal(runtimeSynced.changed, true);
  assert.equal(calls.at(-1).body.catalog.groups[0].models[0].id, 'deepseek-chat');
  const leaderAdapter = createModelPolicyAdapter({ teamId: 'team-a', leaderSessionId: 'session-leader-1', fetchImpl });
  await leaderAdapter.getPolicy();
  assert.equal(calls.at(-1).init.headers['x-moss-leader-session-id'], 'session-leader-1');
  assert.throws(() => createModelPolicyAdapter({ teamId: 'team-a', leaderSessionId: '../bad', fetchImpl }), (error) => error.code === 'invalid_params');
});

test('owner-bff exposes owner-only catalog sync route, normalizes raw DSH catalog and rejects malformed/extra fields before Host', async () => {
  const calls = [];
  const routes = new Map();
  const connection = { async admit() { return { peer: { id: 'peer-owner', principal: { kind: 'owner' }, signal: { aborted: false } } }; } };
  const webServer = { register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path); } };
  const plugin = createOwnerBffPlugin({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', panelToken: 'panel-secret', adapterToken: 'adapter-secret', connection,
    fetchImpl: async (url, options) => { calls.push({ url, options }); return jsonResponse(200, { ok: true, supported: true, executed: true, changed: true, echo: true }); }
  });
  await plugin.apply({ webServer, connection });
  const settings = routes.get('/moss-team/client/settings');
  const invoke = async (request) => {
    const res = fakeRes();
    await settings.handler(request, res);
    return res;
  };
  const raw = JSON.stringify({ catalog: rawCatalog, expectedLeaderEpoch: 2 });
  const synced = await invoke(req('/moss-team/client/settings/model-policy/catalog?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: raw }));
  assert.equal(synced.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:39410/v1/teams/team-a/settings/model-policy/catalog');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.authorization, 'Bearer owner-secret');
  assert.equal(calls[0].options.headers['x-moss-owner-session-id'], 'peer-owner');
  const forwarded = JSON.parse(calls[0].options.body.toString('utf8'));
  assert.equal(forwarded.expectedLeaderEpoch, 2);
  assert.equal(forwarded.catalog.schemaVersion, 1);
  assert.equal(forwarded.catalog.source, 'dsh-model-catalog');
  assert.deepEqual(forwarded.catalog.groups.map((group) => group.id), ['deepseek', 'openai']);
  assert.equal(forwarded.catalog.default.model, 'deepseek-chat');
  assert.equal(forwarded.owner, undefined);
  assert.equal(forwarded.teamId, undefined);

  const before = calls.length;
  const badCatalog = await invoke(req('/moss-team/client/settings/model-policy/catalog?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: JSON.stringify({ catalog: { groups: [{ id: 'p', models: [{ id: 'm' }, { id: 'm' }] }] } }) }));
  assert.equal(badCatalog.status, 400);
  assert.equal(JSON.parse(badCatalog.body).error.code, 'invalid_catalog');
  const spoof = await invoke(req('/moss-team/client/settings/model-policy/catalog?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: JSON.stringify({ catalog: rawCatalog, owner: 'spoof' }) }));
  assert.equal(spoof.status, 400);
  const badEpoch = await invoke(req('/moss-team/client/settings/model-policy/catalog?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: JSON.stringify({ catalog: rawCatalog, expectedLeaderEpoch: '2' }) }));
  assert.equal(badEpoch.status, 400);
  assert.equal(calls.length, before, 'invalid catalog requests must not reach Host');

  const save = await invoke(req('/moss-team/client/settings/model-policy?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{"expectedRevision":0,"commandId":"cmd-1","expectedLeaderEpoch":2,"policy":{"mode":"role","leader":{"provider":"deepseek","model":"deepseek-chat"},"member":{"provider":"deepseek","model":"deepseek-chat"}}}' }));
  assert.equal(save.status, 200);
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/team-a/settings/model-policy');
  assert.equal(JSON.parse(calls.at(-1).options.body.toString('utf8')).expectedLeaderEpoch, 2);
  const spoofPolicy = await invoke(req('/moss-team/client/settings/model-policy?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{"expectedRevision":0,"commandId":"cmd-2","policy":null,"owner":"spoof"}' }));
  assert.equal(spoofPolicy.status, 400);
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/team-a/settings/model-policy');
  plugin.state.dispose();
});
