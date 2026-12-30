import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachHost } from '../adapter/host-plugin.js';
import { createLeaderRestBridge } from '../adapter/leader-rest-tools.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const hostExe = path.resolve(here, '..', 'host', 'win-x64', 'DshMossTeam.Host.exe');

function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
}

async function startRealHost(root, workspaceRoot) {
  assert.equal(fs.existsSync(hostExe), true, 'bundled isolated Host exe is required for real-host integration test');
  const ownerToken = 'owner-' + crypto.randomBytes(18).toString('hex');
  const adapterToken = 'adapter-' + crypto.randomBytes(18).toString('hex');
  const panelToken = 'panel-' + crypto.randomBytes(18).toString('hex');
  const adminToken = 'admin-' + crypto.randomBytes(18).toString('hex');
  const httpPort = await freeLoopbackPort();
  const siloPort = await freeLoopbackPort();
  const gatewayPort = await freeLoopbackPort();
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(MOSS_TEAM_|DshMossTeam__|ASPNETCORE_URLS$|OPENAI|ANTHROPIC|DEEPSEEK|NPM_|PNPM_)/i.test(k)) continue;
    env[k] = v;
  }
  Object.assign(env, {
    DshMossTeam__ServiceId: 'dsh-moss-t5b-real-host-node-test',
    DshMossTeam__ClusterId: 'dsh-moss-t5b-real-host-' + crypto.randomUUID(),
    DshMossTeam__BindAddress: '127.0.0.1',
    DshMossTeam__Port: String(httpPort), DshMossTeam__SiloPort: String(siloPort), DshMossTeam__GatewayPort: String(gatewayPort),
    DshMossTeam__RegistryPath: path.join(root, 'host-data', 'registry', 'teams.json'),
    DshMossTeam__BackupDirectory: path.join(root, 'host-data', 'backups'),
    DshMossTeam__AuditSpoolDirectory: path.join(root, 'host-data', 'audit-spool'),
    DshMossTeam__HealthCheckIntervalMs: '100', DshMossTeam__StartupRetryDelayMs: '100', DshMossTeam__BusyTimeoutMs: '500',
    DshMossTeam__IntakeDrainTimeoutMs: '500', DshMossTeam__ShutdownGraceSeconds: '10',
    DshMossTeam__OwnerToken: ownerToken, MOSS_TEAM_OWNER_TOKEN: ownerToken,
    DshMossTeam__Hooks__AdapterToken: adapterToken, DshMossTeam__Hooks__PanelToken: panelToken, DshMossTeam__Hooks__AdminToken: adminToken,
  });
  const child = spawn(hostExe, [], { cwd: workspaceRoot, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.resume(); child.stderr.resume();
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  let exitState = null;
  exited.then(state => { exitState = state; });
  const baseUrl = `http://127.0.0.1:${httpPort}`;
  const deadline = Date.now() + 40000;
  let ready = false;
  while (Date.now() < deadline) {
    if (exitState) throw new Error('isolated real Host exited before ready');
    try { const res = await fetch(baseUrl + '/health/ready'); if (res.status === 200) { ready = true; break; } } catch { /* not listening yet */ }
    await new Promise(r => setTimeout(r, 150));
  }
  if (!ready) throw new Error('isolated real Host did not become ready in time');
  const ownerHeaders = { authorization: 'Bearer ' + ownerToken, 'x-moss-owner-session-id': 'sess-leader', 'content-type': 'application/json', accept: 'application/json' };
  async function ownerJson(method, route, body) {
    const response = await fetch(baseUrl + route, { method, headers: ownerHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await response.json().catch(() => null);
    return { status: response.status, json };
  }
  async function stop() {
    if (!exitState) {
      try { await fetch(baseUrl + '/v1/host/shutdown', { method: 'POST', headers: ownerHeaders }); } catch { /* best effort */ }
      await Promise.race([exited, new Promise(r => setTimeout(r, 15000))]);
    }
    if (!exitState) {
      try { child.kill(); } catch { /* best effort */ }
      await Promise.race([exited, new Promise(r => setTimeout(r, 5000))]);
    }
    if (!exitState) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else { try { child.kill('SIGKILL'); } catch { /* best effort */ } }
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
    }
    assert.ok(exitState, 'isolated real Host process must exit during cleanup');
  }
  return { baseUrl, ownerToken, ownerHeaders, ownerJson, stop, child };
}

async function integrateRealHost() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-t5b-real-host-node-'));
  const workspaceRoot = path.join(root, 'workspace');
  const constraintDir = path.join(root, 'constraint-state');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(path.join(root, 'host-data'), { recursive: true });
  fs.mkdirSync(constraintDir, { recursive: true });
  let host = null;
  let state = null;
  const archives = [];
  try {
    host = await startRealHost(root, workspaceRoot);
    const boot = await host.ownerJson('POST', '/v1/workspace-teams/bootstrap', { workspaceRoot });
    assert.equal(boot.status, 200);
    const teamId = boot.json.teamId;
    assert.match(teamId, /^ws-[a-f0-9]{24}$/);
    const collab = await host.ownerJson('GET', `/v1/teams/${teamId}/collaboration`);
    assert.equal(collab.status, 200);
    const epoch = collab.json.leader.leaderEpoch;
    const up1 = await host.ownerJson('POST', `/v1/teams/${teamId}/collaboration/members/upsert`, { memberId: 'dev-1', name: 'dev-1', role: 'member', sessionId: 'sid-dev', expectedRosterRevision: collab.json.rosterRevision, expectedLeaderEpoch: epoch, commandId: 'node-real-upsert-1' });
    assert.equal(up1.status, 200);
    const up2 = await host.ownerJson('POST', `/v1/teams/${teamId}/collaboration/members/upsert`, { memberId: 'dev-2', name: 'dev-2', role: 'member', sessionId: 'sid-dev2', expectedRosterRevision: up1.json.rosterRevision, expectedLeaderEpoch: epoch, commandId: 'node-real-upsert-2' });
    assert.equal(up2.status, 200);
    const roster = up2.json.rosterRevision;
    const mkAgent = (id, name, preset) => ({ id, name, session: { id, header: { id, name } }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => preset } : undefined }, tools: { restrict() { return () => {}; } } } });
    const agents = [mkAgent('sid-dev', 'dev-1', 'moss-team'), mkAgent('sid-dev2', 'dev-2', 'moss-team'), mkAgent('sid-std', 'std-1', 'standard')];
    const ctx = {
      on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } },
      get(name) { if (name === 'agents') return { list: () => agents, get: (id) => agents.find((agent) => agent.id === id) }; return undefined; },
      logger: { warn() {} },
      workspaceRegistry: { archivedSessionIds: [], async archiveSession(sessionId) { archives.push(sessionId); this.archivedSessionIds.push(sessionId); return { archived: true }; } },
    };
    const client = { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
    const binding = { managed: true, teamId, role: 'member', memberId: 'dev-1', sessionId: 'sid-dev' };
    const binding2 = { managed: true, teamId, role: 'member', memberId: 'dev-2', sessionId: 'sid-dev2' };
    state = await attachHost(ctx, {
      client, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
      baseUrl: host.baseUrl, ownerToken: host.ownerToken, ownerSessionId: 'sess-leader',
      bindings: [{ sessionId: 'sess-leader', teamId, role: 'leader' }, { sessionId: 'sid-dev', teamId, role: 'member', memberId: 'dev-1' }, { sessionId: 'sid-dev2', teamId, role: 'member', memberId: 'dev-2' }],
      constraintStateDir: constraintDir,
      constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: epoch, leaderMode: 'normal', policyRevision: 'p-1' }) },
      spoolPath: path.join(constraintDir, 'spool.jsonl'), maxAttempts: 1,
    });
    const getReady = (memberId, sessionId) => host.ownerJson('GET', `/v1/teams/${teamId}/members/ready-to-rest?memberId=${encodeURIComponent(memberId)}&sessionId=${encodeURIComponent(sessionId)}`);
    const setReady = (memberId, sessionId, ready) => host.ownerJson('POST', `/v1/teams/${teamId}/members/ready-to-rest`, { memberId, sessionId, ready, expectedRosterRevision: roster, expectedLeaderEpoch: epoch });
    async function cleanup() {
      try { state?.dispose?.(); } catch { /* best effort */ }
      try { await host?.stop(); } catch { /* best effort */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
    return { host, state, teamId, epoch, roster, binding, binding2, archives, getReady, setReady, cleanup };
  } catch (error) {
    try { state?.dispose?.(); } catch { /* best effort */ }
    try { await host?.stop(); } catch { /* best effort */ }
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

test('T5b Host->Node production default readyToRest projection uses real isolated Host owner HTTP: false/true/false revisions and member/preset isolation', async () => {
  const h = await integrateRealHost();
  try {
    assert.equal(typeof h.state.constraintHost.resolveProjection, 'function');
    const initialHost = await h.getReady('dev-1', 'sid-dev');
    assert.equal(initialHost.status, 200);
    assert.equal(initialHost.json.readyToRest, false);
    const rev0 = initialHost.json.membershipRevision;
    const p0 = await h.state.constraintHost.resolveProjection({ trigger: 'turn/start', sessionId: 'sid-dev', binding: h.binding, payload: {} });
    assert.equal(p0.member?.readyToRest, false);
    assert.equal(p0.member?.membershipRevision, rev0);

    const setTrue = await h.setReady('dev-1', 'sid-dev', true);
    assert.equal(setTrue.status, 200);
    assert.equal(setTrue.json.changed, true);
    const rev1 = setTrue.json.memberRevision;
    assert.ok(rev1 > rev0);
    const p1 = await h.state.constraintHost.resolveProjection({ trigger: 'turn/start', sessionId: 'sid-dev', binding: h.binding, payload: {} });
    assert.equal(p1.member?.readyToRest, true);
    assert.equal(p1.member?.membershipRevision, rev1);

    const pOther = await h.state.constraintHost.resolveProjection({ trigger: 'turn/start', sessionId: 'sid-dev2', binding: h.binding2, payload: {} });
    assert.equal(pOther.member?.readyToRest, false, 'other member must not inherit dev-1 ready state');
    const pUnknown = await h.state.constraintHost.resolveProjection({ trigger: 'turn/start', sessionId: 'sid-dev', binding: { managed: true, teamId: h.teamId, role: 'member', memberId: 'dev-unknown', sessionId: 'sid-dev' }, payload: {} });
    assert.notEqual(pUnknown.member?.readyToRest, true, 'unknown member binding must not leak ready state');
    const pStandard = await h.state.constraintHost.resolveProjection({ trigger: 'turn/start', sessionId: 'sid-std', binding: h.binding, payload: {} });
    assert.notEqual(pStandard.member?.readyToRest, true, 'standard preset agent must not receive moss member ready state');
    const pNonMember = await h.state.constraintHost.resolveProjection({ trigger: 'turn/start', sessionId: 'sid-dev', binding: { managed: true, teamId: h.teamId, role: 'leader', sessionId: 'sess-leader' }, payload: {} });
    assert.notEqual(pNonMember.member?.readyToRest, true, 'non-member binding must not receive member ready state');

    const setFalse = await h.setReady('dev-1', 'sid-dev', false);
    assert.equal(setFalse.status, 200);
    assert.equal(setFalse.json.changed, true);
    const rev2 = setFalse.json.memberRevision;
    assert.ok(rev2 > rev1);
    const pFalse = await h.state.constraintHost.resolveProjection({ trigger: 'turn/start', sessionId: 'sid-dev', binding: h.binding, payload: {} });
    assert.equal(pFalse.member?.readyToRest, false);
    assert.equal(pFalse.member?.membershipRevision, rev2);
  } finally { await h.cleanup(); }
});

test('T5b Host->Node default turn/start archive then clear drives real Host readyToRest clear (real owner HTTP)', async () => {
  const h = await integrateRealHost();
  try {
    const setTrue = await h.setReady('dev-1', 'sid-dev', true);
    assert.equal(setTrue.status, 200);
    const rev1 = setTrue.json.memberRevision;
    const outcome = await h.state.constraintHost.observe({ trigger: 'turn/start', sessionId: 'sid-dev', binding: h.binding, payload: {} });
    assert.equal(outcome.kind, 'evaluated');
    assert.ok(outcome.result);
    assert.deepEqual(h.archives, ['sid-dev'], 'default projection true must drive archive action for the member session');
    const after = await h.getReady('dev-1', 'sid-dev');
    assert.equal(after.status, 200);
    const clear = outcome.result.actions?.find(action => action.actionId === 'clear');
    assert.ok(clear, 'clear action record must exist');
    assert.equal(after.json.readyToRest, false, `default clear port must clear Host readyToRest via real owner HTTP (clearStatus=${clear.status}, reasonCode=${clear.reasonCode ?? ''}, hostReadyToRest=${after.json.readyToRest})`);
    assert.ok(after.json.membershipRevision > rev1, 'clear must increase membership revision on real Host');
  } finally { await h.cleanup(); }
});

test('m308 leader tools drive real isolated Host: list/set/clear/idempotency/revisions/session/archived/role boundaries over actual owner HTTP', async () => {
  const h = await integrateRealHost();
  try {
    const leaderExec = { callId: 'm308-list-1', agent: { id: 'sess-leader', name: 'lead', session: { id: 'sess-leader' } } };
    const memberExec = { callId: 'm308-list-2', agent: { id: 'sid-dev', name: 'dev-1', session: { id: 'sid-dev' } } };
    const bindings = new Map([['sess-leader', { managed: true, teamId: h.teamId, role: 'leader' }], ['sid-dev', { managed: true, teamId: h.teamId, role: 'member', memberId: 'dev-1' }]]);
    const authorities = new Map([
      ['sess-leader', { sessionId: 'sess-leader', teamId: h.teamId, role: 'leader', authorizable: true, leaderSessionId: 'sess-leader', leaderEpoch: h.epoch, leaderMode: 'normal' }],
      ['sid-dev', { sessionId: 'sid-dev', teamId: h.teamId, role: 'member', authorizable: true, leaderSessionId: 'sess-leader', leaderEpoch: h.epoch, leaderMode: 'normal' }],
    ]);
    const bridge = createLeaderRestBridge({
      baseUrl: h.host.baseUrl, getOwnerToken: () => h.host.ownerToken, fetchImpl: fetch,
      getAuthority: async (sid) => authorities.get(sid) ?? null,
      resolveBinding: async (sid) => bindings.get(sid) ?? null,
      isAllowedPreset: async () => true,
    });
    const listed0 = await bridge.execute('dmt_rest_list', {}, leaderExec);
    assert.equal(listed0.ok, true, JSON.stringify(listed0));
    assert.equal(listed0.data.teamId, h.teamId);
    assert.equal(listed0.data.rosterRevision, h.roster);
    assert.equal(listed0.data.leaderEpoch, h.epoch);
    assert.deepEqual(listed0.data.members.map((m) => [m.memberId, m.sessionId, m.status, m.readyToRest, m.readyStatusAvailable]), [['dev-1', 'sid-dev', 'active', false, true], ['dev-2', 'sid-dev2', 'active', false, true]]);

    const denied = await bridge.execute('dmt_rest_list', {}, memberExec);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'forbidden');
    const unbound = await bridge.execute('dmt_rest_set', { memberId: 'dev-1', sessionId: 'sid-dev', expectedRosterRevision: h.roster, expectedLeaderEpoch: h.epoch }, { callId: 'unbound', agent: { session: { id: 'sid-unknown' } } });
    assert.equal(unbound.error.code, 'authority_unknown');

    const setArgs = { memberId: 'dev-1', sessionId: 'sid-dev', expectedRosterRevision: h.roster, expectedLeaderEpoch: h.epoch };
    const set1 = await bridge.execute('dmt_rest_set', setArgs, leaderExec);
    assert.equal(set1.ok, true, JSON.stringify(set1));
    assert.equal(set1.data.readyToRest, true);
    assert.equal(set1.data.changed, true);
    const revSet = set1.data.memberRevision;
    const setReplay = await bridge.execute('dmt_rest_set', setArgs, { ...leaderExec, callId: 'm308-replay' });
    assert.equal(setReplay.ok, true);
    assert.equal(setReplay.data.changed, false);
    assert.equal(setReplay.data.alreadyInDesiredState, true);
    assert.equal(setReplay.data.memberRevision, revSet);
    const listedReady = await bridge.execute('dmt_rest_list', {}, leaderExec);
    assert.equal(listedReady.data.members.find((m) => m.memberId === 'dev-1').readyToRest, true);
    const rawReady = await h.getReady('dev-1', 'sid-dev');
    assert.equal(rawReady.json.readyToRest, true);
    assert.equal(rawReady.json.memberRevision, revSet);

    const staleRoster = await bridge.execute('dmt_rest_set', { ...setArgs, expectedRosterRevision: h.roster + 99 }, leaderExec);
    assert.equal(staleRoster.ok, false);
    assert.equal(staleRoster.error.code, 'roster_revision_conflict');
    authorities.set('sess-leader', { ...authorities.get('sess-leader'), leaderEpoch: h.epoch + 1 });
    const staleEpoch = await bridge.execute('dmt_rest_set', { ...setArgs, expectedLeaderEpoch: h.epoch + 1 }, leaderExec);
    assert.equal(staleEpoch.ok, false);
    assert.equal(staleEpoch.error.code, 'leader_epoch_conflict');
    authorities.set('sess-leader', { ...authorities.get('sess-leader'), leaderEpoch: h.epoch });
    const wrongSession = await bridge.execute('dmt_rest_set', { ...setArgs, sessionId: 'sid-dev2' }, leaderExec);
    assert.equal(wrongSession.ok, false);
    assert.equal(wrongSession.error.code, 'member_session_mismatch');
    const getAfterConflicts = await h.getReady('dev-1', 'sid-dev');
    assert.equal(getAfterConflicts.json.readyToRest, true);
    assert.equal(getAfterConflicts.json.memberRevision, revSet);

    const clear1 = await bridge.execute('dmt_rest_clear', setArgs, leaderExec);
    assert.equal(clear1.ok, true, JSON.stringify(clear1));
    assert.equal(clear1.data.readyToRest, false);
    assert.equal(clear1.data.changed, true);
    const clearReplay = await bridge.execute('dmt_rest_clear', setArgs, leaderExec);
    assert.equal(clearReplay.ok, true);
    assert.equal(clearReplay.data.changed, false);
    assert.equal((await h.getReady('dev-1', 'sid-dev')).json.readyToRest, false);

    const archive = await h.host.ownerJson('POST', `/v1/teams/${h.teamId}/collaboration/members/archive`, { memberId: 'dev-2', expectedRosterRevision: h.roster, expectedLeaderEpoch: h.epoch, commandId: 'm308-real-archive' });
    assert.equal(archive.status, 200);
    const newRoster = archive.json.rosterRevision;
    assert.ok(newRoster > h.roster);
    const listedArchived = await bridge.execute('dmt_rest_list', {}, leaderExec);
    assert.equal(listedArchived.ok, true);
    assert.equal(listedArchived.data.rosterRevision, newRoster);
    assert.deepEqual(listedArchived.data.members.find((m) => m.memberId === 'dev-2'), { memberId: 'dev-2', name: 'dev-2', role: 'member', status: 'archived', activeSessionIds: [], sessionId: null, revision: listedArchived.data.members.find((m) => m.memberId === 'dev-2').revision, readyToRest: null, readyStatusAvailable: false });
    const archivedStale = await bridge.execute('dmt_rest_set', { ...setArgs, memberId: 'dev-2', sessionId: 'sid-dev2' }, leaderExec);
    assert.equal(archivedStale.ok, false);
    assert.equal(archivedStale.error.code, 'roster_revision_conflict');
    const archivedRejected = await bridge.execute('dmt_rest_set', { ...setArgs, memberId: 'dev-2', sessionId: 'sid-dev2', expectedRosterRevision: newRoster }, leaderExec);
    assert.equal(archivedRejected.ok, false);
    assert.equal(['member_session_mismatch', 'member_archived'].includes(archivedRejected.error.code), true);
    const afterArchived = await h.host.ownerJson('POST', `/v1/teams/${h.teamId}/members/ready-to-rest`, { memberId: 'dev-2', sessionId: 'sid-dev2', ready: true, expectedRosterRevision: newRoster, expectedLeaderEpoch: h.epoch });
    assert.equal(afterArchived.status >= 400, true);
    assert.equal([ 'member_session_mismatch', 'member_archived' ].includes(afterArchived.json?.error?.code), true);
  } finally { await h.cleanup(); }
});
