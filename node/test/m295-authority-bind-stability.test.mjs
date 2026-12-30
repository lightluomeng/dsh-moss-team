import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { attachHost } from '../adapter/host-plugin.js';
import { createWorkspaceTeamService, workspaceKeyOf, workspaceTeamIdOf, normalizeWorkspaceRoot } from '../adapter/workspace-team.js';
import { attachPromptSections } from '../adapter/prompt-composer.js';
import { createLeaderModeSurface } from '../adapter/leader-mode-policy.js';
import { toHarnessError } from '../adapter/errors.js';

class FakeHarnessError extends Error {
  constructor(message, code, options = undefined) {
    super(message, options);
    this.name = 'HarnessError';
    this.code = code;
  }
}

function temp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSession(home, sid, cwd) {
  const dir = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, sid + '.json'), JSON.stringify({ record: { identity: { cwd } } }));
}

function legacyHost() {
  const state = { leader: null, epoch: 0, seq: 0, ensures: [], authorityGets: [], failNext: 0, failCode: 'workspace_backend_down' };
  let baseUrl = '';
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/v1/workspace-teams/ensure' && req.method === 'POST') {
        const body = JSON.parse(raw || '{}');
        const sid = req.headers['x-moss-owner-session-id'];
        if (state.failNext > 0) { state.failNext -= 1; state.ensures.push({ sid, failed: state.failCode }); send(503, { error: { code: state.failCode, retryable: true } }); return; }
        const root = normalizeWorkspaceRoot(body.workspaceRoot);
        const key = workspaceKeyOf(root);
        const existed = Boolean(state.leader);
        if (!state.leader) { state.leader = sid; state.epoch = Math.max(1, state.epoch + 1); state.seq = Math.max(1, state.seq + 1); }
        else if (state.leader === sid) { /* refresh is read-only: no bind, no epoch/seq bump */ }
        else {
          state.ensures.push({ sid, pending: true, leader: state.leader });
          send(409, { error: { code: 'pending_claim', message: 'workspace already has a team owned by another session; explicit claim is required', retryable: false }, pendingClaim: { workspaceRoot: root, mode: 'legacy', candidates: [{ teamId: workspaceTeamIdOf(root), leaderSessionId: state.leader, legacy: true }] } });
          return;
        }
        state.ensures.push({ sid, leader: state.leader, epoch: state.epoch, seq: state.seq });
        send(200, { ok: true, teamId: workspaceTeamIdOf(root), workspaceWorkspaceKey: key, workspaceKey: key, workspaceRoot: root, dbPath: 'db', created: !existed, leaderSessionId: state.leader, leaderEpoch: state.epoch, authoritySeq: state.seq });
        return;
      }
      const authority = /^\/v1\/session\/([^/]+)\/authority$/.exec(req.url);
      if (authority) {
        const sid = decodeURIComponent(authority[1]);
        state.authorityGets.push(sid);
        const leader = state.leader === sid;
        send(200, { sessionId: sid, teamId: 'ws-test', role: 'leader', memberId: null, authorizable: leader, code: leader ? 'authorizable' : 'authority_stale', flags: leader ? [] : ['authority_stale'], leaderMode: 'normal', leaderModeValid: true, leaderModeRevision: 1, policyRevision: '1', toolPolicyRevision: 1, authoritySeq: state.seq, leaderEpoch: state.epoch, leaderSessionId: state.leader, commanderWhitelist: ['dmt_*', 'tdb_recall', 'team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'], heroToolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'], visibleFixedTools: ['dmt_list', 'dmt_create', 'dmt_arrange'] });
        return;
      }
      send(404, { error: { code: 'not_found' } });
    });
  });
  return {
    state,
    async start() { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); baseUrl = `http://127.0.0.1:${server.address().port}`; return baseUrl; },
    close() { server.close(); },
    get url() { return baseUrl; },
  };
}

function serviceFor(host, home, root, extra = {}) {
  return createWorkspaceTeamService({ baseUrl: host.url, ownerToken: 'owner-secret', dshHome: home, cacheFile: path.join(root, 'workspace-cache.json'), ...extra });
}

function agentFor(sid, preset) {
  const agent = {
    id: sid,
    session: { id: sid },
    ctx: {
      tools: {
        getAll() { return [{ name: 'dmt_list' }, { name: 'dmt_create' }, { name: 'read' }, { name: 'run_code' }]; },
        restrict() { return () => {}; },
      },
      systemPrompt: { section() { return () => {}; } },
      effect() {},
      reflect: { get: (name) => name === 'agentPresets' ? { composedPreset: () => preset } : undefined },
    },
  };
  return agent;
}

function busWithAgents(agents) {
  const listeners = new Map();
  const ctx = {
    on(event, listener) { const list = listeners.get(event) ?? []; list.push(listener); listeners.set(event, list); return () => { const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1); }; },
    get(name) { return name === 'agents' ? { list: () => agents, get: (sid) => agents.find(agent => agent.session.id === sid) ?? null } : undefined; },
    logger: { warn() {} },
    effect() {},
  };
  return { ctx, async emit(event, ...args) { const list = listeners.get(event) ?? []; return Promise.all(list.map(fn => fn(...args))); } };
}

test('m295 workspace binding cache: one ensure per workspace, other sessions fail closed without rebinding, leader refresh does not bump epoch', async () => {
  const host = legacyHost();
  const root = temp('moss-m295-root-');
  const home = temp('moss-m295-home-');
  const ws = path.join(root, 'shared');
  fs.mkdirSync(ws, { recursive: true });
  for (const sid of ['s-A', 's-B', 's-C']) writeSession(home, sid, ws);
  await host.start();
  let clock = 1000;
  try {
    const service = serviceFor(host, home, root, { cacheTtlMs: 30000, errorBackoffMs: 5000, maxErrorBackoffMs: 20000, now: () => clock });
    const a1 = await service.resolveForSession('s-A');
    assert.equal(a1.leaderSessionId, 's-A');
    assert.equal(host.state.ensures.length, 1);
    assert.equal(host.state.epoch, 1);
    for (let i = 0; i < 8; i += 1) {
      assert.equal((await service.resolveForSession('s-A')).teamId, a1.teamId);
      await assert.rejects(() => service.resolveForSession('s-B'), error => error.code === 'pending_claim');
      await assert.rejects(() => service.resolveForSession('s-C'), error => error.code === 'pending_claim');
    }
    assert.equal(host.state.ensures.length, 2, 'the first refused session asks host once; later sessions reuse the short pending-claim cache');
    assert.equal(host.state.leader, 's-A');
    assert.equal(host.state.epoch, 1);
    assert.equal(service.stats().cacheHits >= 8, true);
    assert.equal(service.stats().refusedOtherLeader >= 16, true);
    clock += 30001;
    const refreshed = await service.resolveForSession('s-A');
    assert.equal(refreshed.teamId, a1.teamId);
    assert.equal(host.state.ensures.length, 3, 'leader TTL refresh only for same verified leader');
    assert.equal(host.state.leader, 's-A');
    assert.equal(host.state.epoch, 1, 'same-leader refresh must not bump leader epoch');
    await assert.rejects(() => service.resolveForSession('s-B'), error => error.code === 'pending_claim');
    assert.equal(host.state.ensures.length, 4);
  } finally { host.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); }
});

test('m295 workspace binding race: concurrent sessions in one workspace share one ensure and only the winner binds', async () => {
  const host = legacyHost();
  const root = temp('moss-m295-race-');
  const home = temp('moss-m295-race-home-');
  const ws = path.join(root, 'shared');
  fs.mkdirSync(ws, { recursive: true });
  for (const sid of ['s-A', 's-B', 's-C', 's-D']) writeSession(home, sid, ws);
  await host.start();
  try {
    const service = serviceFor(host, home, root, { now: () => 5000 });
    const results = await Promise.allSettled(['s-A', 's-B', 's-C', 's-D'].map(sid => service.resolveForSession(sid)));
    assert.equal(host.state.ensures.length, 1);
    assert.equal(host.state.epoch, 1);
    const winners = results.filter(item => item.status === 'fulfilled').map(item => item.value);
    assert.equal(winners.length, 1);
    assert.equal(results.filter(item => item.status === 'rejected' && item.reason?.code === 'pending_claim').length, 3);
    assert.equal(host.state.leader, winners[0].leaderSessionId);
    assert.equal(service.stats().coalesced >= 3, true);
    for (const sid of ['s-A', 's-B', 's-C', 's-D']) {
      if (sid === host.state.leader) assert.equal((await service.resolveForSession(sid)).leaderSessionId, sid);
      else await assert.rejects(() => service.resolveForSession(sid), error => error.code === 'pending_claim');
    }
    assert.equal(host.state.ensures.length, 1);
    assert.equal(host.state.epoch, 1);
  } finally { host.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); }
});

test('m295 workspace binding failure: ensure errors back off, do not storm ticks, and recover only after backoff', async () => {
  const host = legacyHost();
  const root = temp('moss-m295-backoff-');
  const home = temp('moss-m295-backoff-home-');
  const ws = path.join(root, 'shared');
  fs.mkdirSync(ws, { recursive: true });
  for (const sid of ['s-A', 's-B']) writeSession(home, sid, ws);
  await host.start();
  let clock = 10000;
  const diagnostics = [];
  try {
    const service = serviceFor(host, home, root, { errorBackoffMs: 1000, maxErrorBackoffMs: 4000, now: () => clock, onDiagnostic: (event) => diagnostics.push(event) });
    host.state.failNext = 1;
    await assert.rejects(() => service.resolveForSession('s-A'), error => error.code === 'workspace_backend_down');
    assert.equal(host.state.ensures.length, 1);
    for (let i = 0; i < 10; i += 1) {
      assert.equal(await service.resolveForSession('s-A'), null);
      assert.equal(await service.resolveForSession('s-B'), null);
    }
    assert.equal(host.state.ensures.length, 1, 'backoff must suppress retry storm');
    assert.equal(service.stats().backoffSkips >= 20, true);
    clock += 1001;
    const entry = await service.resolveForSession('s-A');
    assert.equal(entry.leaderSessionId, 's-A');
    assert.equal(host.state.ensures.length, 2);
    assert.equal(host.state.epoch, 1);
    assert.equal(diagnostics.includes('workspace_team_ensure_failed'), true);
    assert.equal(diagnostics.includes('workspace_team_ensure_backoff'), true);
  } finally { host.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); }
});

test('m295 workspace binding lifecycle: persisted binding refuses another session; released leader allows explicit next onboarding', async () => {
  const host = legacyHost();
  const root = temp('moss-m295-life-');
  const home = temp('moss-m295-life-home-');
  const ws = path.join(root, 'shared');
  fs.mkdirSync(ws, { recursive: true });
  for (const sid of ['s-A', 's-B']) writeSession(home, sid, ws);
  await host.start();
  try {
    let clock = 20000;
    const first = serviceFor(host, home, root, { now: () => clock });
    assert.equal((await first.resolveForSession('s-A')).leaderSessionId, 's-A');
    assert.equal(host.state.ensures.length, 1);
    clock = 21000;
    const restarted = serviceFor(host, home, root, { now: () => clock });
    assert.equal(restarted.stats().persisted, 1);
    await assert.rejects(() => restarted.resolveForSession('s-B'), error => error.code === 'pending_claim');
    assert.equal(host.state.ensures.length, 2, 'persisted cache is only a hint; host refuses a different session after restart');
    assert.equal((await restarted.resolveForSession('s-A')).leaderSessionId, 's-A');
    assert.equal(host.state.ensures.length, 2);
    assert.equal(restarted.forgetSession('s-A'), 1);
    await assert.rejects(() => restarted.resolveForSession('s-B'), error => error.code === 'pending_claim');
    assert.equal(host.state.leader, 's-A', 'forgetting the local cache never overrides the host leader');
    host.state.leader = null;
    clock += 30001;
    const handed = await restarted.resolveForSession('s-B');
    assert.equal(handed.leaderSessionId, 's-B');
    assert.equal(host.state.ensures.length, 4);
    assert.equal(host.state.epoch, 2);
  } finally { host.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); }
});

test('m295 prompt 2s ticks with multiple sessions keep one leader and current-session tool execution succeeds without ensure storm', { timeout: 20000 }, async () => {
  const host = legacyHost();
  const root = temp('moss-m295-tick-');
  const home = temp('moss-m295-tick-home-');
  const ws = path.join(root, 'shared');
  fs.mkdirSync(ws, { recursive: true });
  const agents = [agentFor('s-A', 'moss-team'), agentFor('s-B', 'moss-team'), agentFor('s-C', 'moss-team'), agentFor('s-std', 'standard')];
  for (const agent of agents) writeSession(home, agent.session.id, ws);
  await host.start();
  const bus = busWithAgents(agents);
  const warnings = [];
  const client = {
    async bootstrap({ bindings }) { return { protocolVersion: '1.0', sessionTokens: Object.fromEntries(bindings.map(b => [b.sessionId, 'tok-' + b.sessionId])) }; },
    async authorityStatus(sid) { const response = await fetch(host.url + '/v1/session/' + encodeURIComponent(sid) + '/authority'); return response.json(); },
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', reasonCode: 'allowed', actions: [], effects: [], extensions: {}, authority: { authoritySeq: host.state.seq, leaderEpoch: host.state.epoch } }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async postBatch() { return { protocolVersion: '1.0', outcome: 'continue' }; },
    async callTool() { return { ok: true, result: { ok: true, data: {} } }; },
  };
  let state;
  try {
    state = await attachHost(bus.ctx, {
      client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, attachPrompts: true,
      promptRefreshIntervalMs: 2000, promptAuthorityTtlMs: 0, promptPresetFilter: true, allowedPromptPresets: ['moss-team'],
      leaderModePolicy: true, teamAutoEnable: false, spoolPath: path.join(root, 'spool.jsonl'), budgetMs: 1000,
      baseUrl: host.url, workspaceIsolation: { enabled: true, ownerToken: 'owner-secret', dshHome: home, cacheFile: path.join(root, 'cache.json'), cacheTtlMs: 30000 },
      onWarning: (code, detail) => warnings.push({ code, detail }),
    });
    const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    await wait(6200);
    assert.equal(host.state.ensures.length, 1, '2s ticks across four sessions must not cause ensure storm');
    assert.equal(host.state.leader, 's-A');
    assert.equal(host.state.epoch, 1);
    assert.equal(host.state.authorityGets.includes('s-std'), false, 'standard preset must not trigger prompt authority refresh');
    assert.equal(host.state.authorityGets.filter(sid => sid !== 's-std' && sid !== 's-A').length > 0, true);
    const next = async () => ({ kind: 'allow' });
    for (let i = 0; i < 4; i += 1) {
      const results = await bus.emit('tools/pre-execute', { callId: 'm295-' + i, name: 'dmt_list', arguments: {}, agent: agents[0] }, next);
      assert.equal(results[0].kind, 'allow');
    }
    assert.equal(host.state.ensures.length, 1);
    assert.equal(host.state.leader, 's-A');
    assert.equal(host.state.epoch, 1);
    assert.equal(state.stats.preError, 0);
    assert.equal(state.stats.authorityStale, 0);
    await assert.rejects(() => bus.emit('tools/pre-execute', { callId: 'm295-b', name: 'dmt_list', arguments: {}, agent: agents[1] }, next), error => /会话缺少可信团队绑定/.test(String(error?.message || '')));
  } finally {
    try { state?.dispose?.(); } catch { /* best effort */ }
    host.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('m295 stale error keeps real MOSS_AUTHORITY_STALE code and does not mislabel leader-mode denial', async () => {
  const surface = createLeaderModeSurface({ getAuthority: async (sid) => ({ sessionId: sid, teamId: 'team-a', role: 'leader', authorizable: false, code: 'authority_stale', leaderMode: 'normal', leaderModeValid: true, leaderModeRevision: 1, policyRevision: '1', toolPolicyRevision: 1, authoritySeq: 2, leaderEpoch: 2, leaderSessionId: 's-other' }) });
  const error = await surface.assertAllowed('s-current', 'dmt_list', { id: 's-current', session: { id: 's-current' }, ctx: {} }).catch(error => error);
  assert.equal(error.code, 'authority_stale');
  assert.equal(error.message.includes('Leader 模式禁止工具调用'), false);
  assert.match(error.message, /authority_stale/);
  assert.match(error.message, /授权快照已过期或与当前 Leader 不一致/);
  assert.equal(error.retryable, true);
  assert.equal(error.nonPolicy, true);
  const harness = toHarnessError(error, FakeHarnessError);
  assert.equal(harness.code, 'MOSS_AUTHORITY_STALE');
  assert.match(harness.message, /authority_stale/);
  assert.equal(harness.message.includes('Leader 模式禁止工具调用'), false);
  const policy = await surface.assertAllowed('s-current', 'run_code', { id: 's-current', session: { id: 's-current' }, ctx: {} }).catch(error => error);
  assert.equal(policy.message.includes('Leader 模式禁止工具调用'), false);
});

test('m295 stale persisted cache is only a hint: a new session recovers when the host allows rebinding', async () => {
  const root = temp('moss-m295-recover-');
  const workspace = path.join(root, 'shared');
  fs.mkdirSync(workspace, { recursive: true });
  const cacheFile = path.join(root, 'workspace-cache.json');
  const teamId = workspaceTeamIdOf(workspace);
  fs.writeFileSync(cacheFile, JSON.stringify({ version: 1, workspaces: { [workspaceKeyOf(workspace)]: { teamId, workspaceRoot: workspace, workspaceKey: workspaceKeyOf(workspace), leaderSessionId: 'session-old', verifiedAtMs: 1 } } }));
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, sid: init.headers['x-moss-owner-session-id'], body });
    return { ok: true, status: 200, json: async () => ({ ok: true, teamId, workspaceRoot: body.workspaceRoot, workspaceKey: workspaceKeyOf(workspace), created: false, leaderSessionId: init.headers['x-moss-owner-session-id'], leaderEpoch: 2, authoritySeq: 1 }) };
  };
  const service = createWorkspaceTeamService({ baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-secret', fetchImpl, cacheFile, resolveWorkspaceRoot: () => workspace, now: () => 1000 });
  const entry = await service.resolveForSession('s-new');
  assert.equal(entry.leaderSessionId, 's-new');
  assert.equal(calls.length, 1, 'stale cache must not short-circuit host authority');
  const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cached.workspaces[workspaceKeyOf(workspace)].leaderSessionId, 's-new');
  fs.rmSync(root, { recursive: true, force: true });
});
