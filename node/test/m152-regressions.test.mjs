import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { attachHost } from '../adapter/host-plugin.js';
import { createLegacyUiBffPlugin, legacyCsrfPolicy } from '../adapter/legacy-ui-bff.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeRoot = path.dirname(here);
const tempDir = () => path.join(os.tmpdir(), 'moss-m152-' + crypto.randomBytes(6).toString('hex'));

class FakeHarnessError extends Error {
  constructor(message, code, options = undefined) { super(message, options); this.name = 'HarnessError'; this.code = code; }
}

function leaderAuthority(sessionId, extra = {}) {
  return {
    sessionId, teamId: 'team-a', role: 'leader', authorizable: true, code: 'authorizable',
    leaderMode: 'normal', leaderModeValid: true, leaderModeRevision: 0, toolPolicyRevision: 0, leaderEpoch: 1,
    commanderWhitelist: ['dmt_*', 'tdb_recall'], heroToolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'],
    visibleFixedTools: ['dmt_list', 'dmt_create'], ...extra,
  };
}

test('m152 host plugin: unbound sessions pass through ordinary tools, block team tools with takeover guidance, and never invoke leader-mode denial or Host hooks', async () => {
  const handlers = new Map();
  const calls = { authority: 0, decide: 0, tool: 0 };
  const bindings = new Map([
    ['s-leader', { managed: true, teamId: 'team-a', role: 'leader' }],
    ['s-member', { managed: true, teamId: 'team-a', role: 'member', memberId: 'm-1' }],
  ]);
  const client = {
    async authorityStatus(sessionId) {
      calls.authority += 1;
      if (sessionId === 's-leader') return leaderAuthority(sessionId);
      if (sessionId === 's-member') return { sessionId, teamId: 'team-a', role: 'member', authorizable: true, code: 'authorizable', leaderMode: 'normal', leaderModeValid: true };
      throw Object.assign(new Error('HTTP 404 unknown_session'), { status: 404, code: 'unknown_session' });
    },
    async decideHook(env) { calls.decide += 1; return { protocolVersion: '1.0', requestId: env.requestId, outcome: 'continue', source: 'orleans-authority', reasonCode: 'allowed', actions: [], effects: [], extensions: {}, authority: { authoritySeq: 1, leaderEpoch: 1 } }; },
    async observeHook() { return { protocolVersion: '1.0', requestId: 'o', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async postBatch() { return { protocolVersion: '1.0', outcome: 'continue' }; },
    async callTool() { calls.tool += 1; return { ok: true, result: { ok: true, data: {} } }; },
  };
  const ctx = { on(event, listener) { handlers.set(event, listener); return () => {}; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true,
    spoolPath: path.join(tempDir(), 'spool.jsonl'), budgetMs: 1000,
    resolveBinding: async sessionId => bindings.get(sessionId) ?? null,
  });
  try {
    const pre = handlers.get('tools/pre-execute');
    const next = async () => ({ kind: 'allow' });
    const unboundAgent = { session: { id: 's-unbound' }, ctx: { tools: {} } };
    assert.equal((await pre({ callId: 'c-unbound', name: 'list_workspace_files', arguments: {}, agent: unboundAgent }, next)).kind, 'allow');
    assert.equal((await pre({ callId: 'c-unbound-pwsh', name: 'pwsh', arguments: {}, agent: unboundAgent }, next)).kind, 'allow');
    await assert.rejects(
      () => pre({ callId: 'c-unbound-dmt', name: 'dmt_list', arguments: {}, agent: unboundAgent }, next),
      error => {
        assert.equal(error.mossCode, 'authority_unknown');
        assert.match(error.message, /会话缺少可信团队绑定/);
        assert.match(error.message, /接手/);
        assert.equal(error.message.includes('Leader 模式禁止工具调用'), false);
        return true;
      },
    );
    assert.equal(calls.authority, 0, 'unbound session must not be evaluated as a leader-mode policy denial');
    assert.equal(calls.decide, 0);
    assert.equal(calls.tool, 0);
    await assert.rejects(
      () => state.toolExecutor('dmt_list', {}, { agent: unboundAgent }),
      error => {
        const code = error.mossCode ?? error.cause?.mossCode ?? error.code ?? error.cause?.code;
        assert.equal(code, 'authority_unknown');
        assert.match(String(error.message ?? ''), /会话缺少可信团队绑定/);
        assert.equal(String(error.message ?? '').includes('Leader 模式禁止工具调用'), false);
        return true;
      },
    );
    assert.equal(calls.authority, 0);
    assert.equal(calls.tool, 0);
    const leaderAgent = { session: { id: 's-leader' }, ctx: { tools: { restrict() { return () => {}; } } } };
    assert.equal((await pre({ callId: 'c-leader', name: 'dmt_list', arguments: {}, agent: leaderAgent }, next)).kind, 'allow');
    assert.equal(calls.authority, 1);
    assert.equal(calls.decide, 1);
    const memberAgent = { session: { id: 's-member' }, ctx: { tools: {} } };
    assert.equal((await pre({ callId: 'c-member', name: 'team_member', arguments: {}, agent: memberAgent }, next)).kind, 'allow');
    assert.equal(calls.decide, 2);
  } finally {
    state.dispose();
  }
});

function makeBff(options = {}) {
  const routes = new Map();
  const hostCalls = [];
  const bindings = new Map([
    ['sess-leader', { managed: true, teamId: 'team-a', role: 'leader' }],
    ['sess-member', { managed: true, teamId: 'team-a', role: 'member', memberId: 'm-1' }],
  ]);
  const plugin = createLegacyUiBffPlugin({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'legacy-owner-token',
    admitOwner: async () => true,
    resolveBinding: async sessionId => bindings.get(sessionId) ?? null,
    listManagedLeaders: async () => ['sess-leader'],
    allowedTeams: ['team-a'],
    fetchImpl: async (...args) => { hostCalls.push(args); return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200, headers: { 'content-type': 'application/json' } }); },
    ...options,
  });
  const ctx = { webServer: { register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path); } }, connection: { admit: async () => ({ peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }) } };
  return { plugin, ctx, routes, hostCalls };
}

async function callRoute(routes, method, url, body = undefined) {
  const pathname = url.split('?')[0];
  const handler = routes.get(pathname)?.handler;
  assert.ok(handler, 'route registered ' + pathname);
  const req = { method, url, headers: { host: '127.0.0.1:39410', origin: 'http://127.0.0.1:39410', 'content-type': 'application/json' }, ...(body !== undefined ? { body: Buffer.from(JSON.stringify(body), 'utf8') } : {}) };
  let status = null;
  let text = '';
  const res = { writableEnded: false, writeHead(code) { status = code; }, end(value) { text = value == null ? '' : String(value); this.writableEnded = true; } };
  await handler(req, res);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status, body: parsed, text };
}

test('m152 legacy BFF: unbound/member read routes return explicit unavailable guidance while unbound writes remain forbidden with zero Host calls', async () => {
  const bff = makeBff();
  await bff.plugin.apply(bff.ctx);
  try {
    const readPaths = [
      '/tasks-summary?sessionId=sess-unbound', '/tasks-list?sessionId=sess-unbound', '/tasks-detail?id=m1&sessionId=sess-unbound',
      '/tasks-events?sessionId=sess-unbound', '/tasks-attachment?id=m1&sessionId=sess-unbound', '/tasks-attachment-view?id=m1&name=a.md&source=deliverable&sessionId=sess-unbound',
      '/moss-team/config?sessionId=sess-unbound', '/moss-team/cooperative-mode?sessionId=sess-unbound',
      '/moss-team/model-policy?sessionId=sess-unbound', '/moss-team/discussion?sessionId=sess-unbound',
    ];
    for (const url of readPaths) {
      const response = await callRoute(bff.routes, 'GET', url);
      assert.equal(response.status, 403, url);
      assert.equal(response.body?.ok, false, url);
      assert.equal(response.body?.error?.code, 'session-unbound', url);
      assert.equal(response.body?.error?.retryable, true, url);
      assert.equal(response.body?.error?.status, 403, url);
      assert.match(response.body?.error?.message ?? '', /未绑定 MOSS 团队/, url);
      assert.match(response.body?.error?.message ?? '', /绑定.*会话|切换到已绑定/, url);
    }
    for (const url of ['/moss-team/commander-mode?sessionId=sess-unbound', '/moss-team/leader-mode?sessionId=sess-unbound']) {
      const response = await callRoute(bff.routes, 'GET', url);
      assert.equal(response.status, 200, url);
      assert.equal(response.body?.ok, true, url);
      assert.equal(response.body?.leader, false, url);
    }
    const resetState = await callRoute(bff.routes, 'GET', '/session-reset/state?sessionId=sess-unbound');
    assert.equal(resetState.status, 200);
    assert.equal(resetState.body?.ok, true);
    assert.equal(resetState.body?.hasPreset, false);
    assert.match(resetState.body?.reason ?? '', /sessionController 不可用/);
    const memberRead = await callRoute(bff.routes, 'GET', '/tasks-summary?sessionId=sess-member');
    assert.equal(memberRead.status, 403);
    assert.equal(memberRead.body?.error?.code, 'leader-required');
    assert.equal(memberRead.body?.error?.retryable, true);
    assert.match(memberRead.body?.error?.message ?? '', /不是 MOSS 团队 leader/);
    for (const [path, body] of [
      ['/tasks/set?sessionId=sess-unbound', { id: 'm1', field: 'status', value: 'completed' }],
      ['/tasks/accept?sessionId=sess-unbound', { id: 'm1', verdict: 'approved' }],
      ['/moss-team/cooperative-mode', { sessionId: 'sess-unbound', enabled: true }],
      ['/moss-team/commander-mode?sessionId=sess-unbound', { enabled: true }],
      ['/moss-team/leader-mode?sessionId=sess-unbound', { mode: 'hero' }],
      ['/moss-team/model-policy?sessionId=sess-unbound', { policy: null }],
      ['/moss-team/discussion/submit?sessionId=sess-unbound', { sessionId: 'sess-unbound', baseRevision: 1, answers: [] }],
    ]) {
      const response = await callRoute(bff.routes, 'POST', path, body);
      assert.equal(response.status, 403, path);
      assert.equal(response.body?.ok, false, path);
      assert.equal(response.body?.error?.code, 'forbidden', path);
      assert.equal(response.body?.error?.retryable, false, path);
      assert.equal(response.body?.error?.message, '当前会话没有团队 leader 绑定', path);
    }
    assert.equal(bff.hostCalls.length, 0, 'unbound reads and writes must never forward to Host');
  } finally {
    bff.plugin.state.dispose();
  }
});

test('m152 legacy client: original team model settings button is registered directly without optional services and manifest hash stays audited', () => {
  const sourcePath = path.join(nodeRoot, 'dsh-ui', 'legacy-client.js');
  const text = fs.readFileSync(sourcePath, 'utf8');
  assert.equal(text.includes('try { registerTeamModelSettings(ctx); } catch {}'), true);
  assert.equal(text.includes('ctx.inject(["modelDirectories", "remote", "remote.session", "remote.subagents"], (scope) => {'), false);
  for (const marker of [
    'const TEAM_MODEL_SLOT = "conversation.input.activity";',
    'const TEAM_MODEL_SLOT_ID = "moss-team-model-settings";',
    'function TeamModelSettingsButton(',
    'slots.inject(TEAM_MODEL_SLOT, function* () {',
    'yield slots.register({',
    '"data-moss-team-model-trigger": true',
    'function MossGlyph(',
    'function TeamModelSettingsDialog(',
  ]) assert.equal(text.includes(marker), true, 'legacy marker missing: ' + marker);
  const manifest = JSON.parse(fs.readFileSync(path.join(nodeRoot, 'dsh-ui', 'copy-patches.json'), 'utf8'));
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex'));
  assert.equal(manifest.patchedBytes, fs.statSync(sourcePath).size);
  assert.equal(manifest.patches.length, 60);
  assert.equal(manifest.patches[2].id, 'dsh-rc4-input-activity-registration-fallback');
  assert.equal(manifest.patches[2].textOnly, false);
  assert.equal(manifest.patches[3].id, 'dsh-rc4-team-preset-visibility-fallback');
  assert.equal(manifest.patches[3].textOnly, false);
  assert.equal(manifest.patches[4].id, 'settings-sync-overwrite-capability-gate');
  assert.equal(manifest.patches[4].textOnly, false);
  assert.equal(manifest.patches[5].id, 'reset-menu-unavailable-accurate-reason');
  assert.equal(manifest.patches[5].textOnly, false);
  assert.equal(manifest.patches[6].id, 'rc4-model-directory-scope-injection');
  assert.equal(manifest.patches[6].textOnly, false);
  assert.equal(text.includes('const team = teamModelProjectionValueOf(snap, sessionId, "agentTeam");'), false);
  assert.equal(text.includes('if (preset !== "moss-team") return false;'), true);
  assert.equal(manifest.patches[0].old, '保存后需重启 DSH 生效');
});

test('m152 legacy bff csrf accepts authorities trusted by the DSH connection fence', async () => {
  const publicHost = 'dsh-qihai.cloud-tree.net';
  const trusted = (req) => req?.headers?.host === publicHost;
  assert.deepEqual(legacyCsrfPolicy({ method: 'GET', headers: { host: publicHost } }, []), { ok: false, status: 403, code: 'invalid-host' });
  assert.deepEqual(legacyCsrfPolicy({ method: 'GET', headers: { host: publicHost, 'sec-fetch-site': 'same-origin' } }, [], { isTrustedRequest: trusted }), { ok: true });
  assert.deepEqual(legacyCsrfPolicy({ method: 'GET', headers: { host: publicHost, 'sec-fetch-site': 'cross-site' } }, [], { isTrustedRequest: trusted }), { ok: false, status: 403, code: 'csrf-denied' });
  assert.deepEqual(legacyCsrfPolicy({ method: 'GET', headers: { host: publicHost, origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' } }, [], { isTrustedRequest: trusted }), { ok: false, status: 403, code: 'invalid-origin' });

  const routes = new Map();
  const plugin = createLegacyUiBffPlugin({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'legacy-owner-token',
    fetchImpl: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    resolveBinding: async () => null,
  });
  await plugin.apply({
    webServer: { register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path); } },
    connection: {
      trustedHosts: [publicHost],
      isTrustedRequest: trusted,
      admit: async () => ({ peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }),
    },
  });
  try {
    const handler = routes.get('/workspace-team/claim-state')?.handler;
    assert.ok(handler);
    let status = null;
    let text = '';
    const res = { writableEnded: false, writeHead(code) { status = code; }, end(value) { text = value == null ? '' : String(value); this.writableEnded = true; } };
    await handler({ method: 'GET', url: `/workspace-team/claim-state?sessionId=session-11111111-2222-3333-4444-555555555555`, headers: { host: publicHost, 'sec-fetch-site': 'same-origin' } }, res);
    assert.equal(status, 200, text);
    assert.equal(JSON.parse(text).ok, true);
  } finally {
    plugin.state.dispose();
  }
});
