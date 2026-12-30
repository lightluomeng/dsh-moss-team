import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachHost, validateHostAttachmentsProjection } from '../adapter/host-plugin.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const hostExe = path.resolve(here, '..', 'host', 'win-x64', 'DshMossTeam.Host.exe');
const freePort = () => new Promise((resolve, reject) => { const server = net.createServer(); server.once('error', reject); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });

async function startRealHost(root, workspaceRoot) {
  assert.equal(fs.existsSync(hostExe), true, 'bundled isolated Host exe is required');
  const ownerToken = 'owner-' + crypto.randomBytes(18).toString('hex');
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(MOSS_TEAM_|DshMossTeam__|ASPNETCORE_URLS$|OPENAI|ANTHROPIC|DEEPSEEK|NPM_|PNPM_)/i.test(k)) env[k] = v;
  const httpPort = await freePort(); const siloPort = await freePort(); const gatewayPort = await freePort();
  Object.assign(env, {
    DshMossTeam__ServiceId: 'dsh-moss-t5b-snapshot-real-host', DshMossTeam__ClusterId: 'dsh-moss-t5b-snapshot-' + crypto.randomUUID(),
    DshMossTeam__BindAddress: '127.0.0.1', DshMossTeam__Port: String(httpPort), DshMossTeam__SiloPort: String(siloPort), DshMossTeam__GatewayPort: String(gatewayPort),
    DshMossTeam__RegistryPath: path.join(root, 'host-data', 'registry', 'teams.json'), DshMossTeam__BackupDirectory: path.join(root, 'host-data', 'backups'), DshMossTeam__AuditSpoolDirectory: path.join(root, 'host-data', 'audit-spool'),
    DshMossTeam__HealthCheckIntervalMs: '100', DshMossTeam__StartupRetryDelayMs: '100', DshMossTeam__BusyTimeoutMs: '500', DshMossTeam__IntakeDrainTimeoutMs: '500', DshMossTeam__ShutdownGraceSeconds: '10',
    DshMossTeam__OwnerToken: ownerToken, MOSS_TEAM_OWNER_TOKEN: ownerToken,
  });
  const child = spawn(hostExe, [], { cwd: workspaceRoot, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.resume(); child.stderr.resume();
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  let exitState = null; exited.then(state => { exitState = state; });
  const baseUrl = `http://127.0.0.1:${httpPort}`;
  const deadline = Date.now() + 60000;
  let ready = false;
  while (Date.now() < deadline) {
    if (exitState) throw new Error('isolated real Host exited before ready');
    try { const res = await fetch(baseUrl + '/health/ready'); if (res.status === 200) { ready = true; break; } } catch { /* not ready */ }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  if (!ready) throw new Error('isolated real Host did not become ready in 60s');
  const headers = { authorization: 'Bearer ' + ownerToken, 'x-moss-owner-session-id': 'sess-leader', 'content-type': 'application/json', accept: 'application/json' };
  const ownerJson = async (method, route, body) => { const response = await fetch(baseUrl + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: response.status, json: await response.json().catch(() => null) }; };
  async function stop() {
    if (!exitState) { try { await fetch(baseUrl + '/v1/host/shutdown', { method: 'POST', headers }); } catch { /* best effort */ } await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 15000))]); }
    if (!exitState) { try { child.kill(); } catch { /* best effort */ } await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))]); }
    if (!exitState && process.platform === 'win32') { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]); }
    assert.ok(exitState, 'isolated real Host process must exit during cleanup');
  }
  return { baseUrl, ownerToken, ownerJson, stop };
}

test('T5b Host->Node default projection reads real Host constraint snapshot for board/discussion/member with no fake fetch', { timeout: 120000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-t5b-snapshot-real-host-'));
  const workspaceRoot = path.join(root, 'workspace');
  const constraintDir = path.join(root, 'constraint-state');
  fs.mkdirSync(workspaceRoot, { recursive: true }); fs.mkdirSync(path.join(root, 'host-data'), { recursive: true }); fs.mkdirSync(constraintDir, { recursive: true });
  let host = null; let state = null;
  try {
    host = await startRealHost(root, workspaceRoot);
    const boot = await host.ownerJson('POST', '/v1/workspace-teams/bootstrap', { workspaceRoot });
    assert.equal(boot.status, 200, JSON.stringify(boot.json));
    const teamId = boot.json.teamId;
    const collab = await host.ownerJson('GET', `/v1/teams/${teamId}/collaboration`);
    assert.equal(collab.status, 200);
    const epoch = collab.json.leader.leaderEpoch;
    const up = await host.ownerJson('POST', `/v1/teams/${teamId}/collaboration/members/upsert`, { memberId: 'dev-1', name: 'dev-1', role: 'member', sessionId: 'sid-dev', expectedRosterRevision: collab.json.rosterRevision, expectedLeaderEpoch: epoch, commandId: 'node-snapshot-upsert-1' });
    assert.equal(up.status, 200, JSON.stringify(up.json));
    const agent = { id: 'sid-dev', name: 'dev-1', status: 'idle', session: { id: 'sid-dev', header: { id: 'sid-dev', name: 'dev-1' }, seq: 7, deriveMessages: () => [] }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, tools: { restrict() { return () => {}; } } } };
    const ctx = { on() { return () => {}; }, tools: { register() { return () => {}; }, guard() { return () => {}; } }, get(name) { if (name === 'agents') return { list: () => [agent], get: (id) => id === 'sid-dev' ? agent : undefined }; return undefined; }, logger: { warn() {} } };
    const client = { async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; }, async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; } };
    const binding = { managed: true, teamId, role: 'member', memberId: 'dev-1', sessionId: 'sid-dev' };
    state = await attachHost(ctx, {
      client, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
      baseUrl: host.baseUrl, ownerToken: host.ownerToken, ownerSessionId: 'sess-leader',
      bindings: [{ sessionId: 'sess-leader', teamId, role: 'leader' }, { sessionId: 'sid-dev', teamId, role: 'member', memberId: 'dev-1' }],
      constraintStateDir: constraintDir, constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: epoch, leaderMode: 'normal', policyRevision: 'p-1' }) },
      spoolPath: path.join(constraintDir, 'spool.jsonl'), maxAttempts: 1,
    });
    const projection = await state.constraintHost.resolveProjection({ trigger: 'turn/start', sessionId: 'sid-dev', binding, payload: {} });
    assert.deepEqual(projection.board, { actionableCount: 0, inProgressCount: 0, unassignedInProgressCount: 0, revision: 0 });
    assert.deepEqual(projection.discussion, { available: true, hasActiveRound: false, roundRevision: 0, total: 0, pending: 0, awaitingLeader: 0 });
    assert.equal(projection.member.running, false);
    assert.equal(projection.member.hasInProgressTask, false);
    assert.equal(projection.member.readyToRest, false);
    assert.equal(projection.attachments, undefined, 'candidate extraction is not wired, so attachments projection must stay absent');
    const attachmentBody = Buffer.from('REAL_NODE_HTTP_ATTACHMENT').toString('base64');
    const created = await host.ownerJson('POST', `/v1/teams/${teamId}/owner-tools/dmt_create`, { arguments: { title: 'Node attachment task', weight: 1, kind: 'scenario' }, commandId: 'node-real-create-1' });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const uploaded = await host.ownerJson('POST', `/v1/teams/${teamId}/attachments?commandId=node-real-att-1&attachmentId=att-node-ready-1`, { operation: 'upload', taskId: 'm1', name: 'node-ready-plan.md', mime: 'text/plain', size: Buffer.byteLength('REAL_NODE_HTTP_ATTACHMENT'), contentBase64: attachmentBody });
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json));
    assert.equal(uploaded.json.status, 'ready');
    const snapshotWithAttachments = await host.ownerJson('GET', `/v1/teams/${teamId}/constraint/snapshot?includeAttachments=1`);
    assert.equal(snapshotWithAttachments.status, 200);
    const checkedAttachments = validateHostAttachmentsProjection(snapshotWithAttachments.json.attachments);
    assert.equal(checkedAttachments.ok, true, JSON.stringify(snapshotWithAttachments.json.attachments));
    assert.equal(checkedAttachments.value.attachedCount, 1);
    assert.equal(checkedAttachments.value.items.length, 1);
    assert.equal(checkedAttachments.value.items[0].attachmentId, 'att-node-ready-1');
    assert.equal(checkedAttachments.value.items[0].taskId, 'm1');
    assert.equal(checkedAttachments.value.items[0].name, 'node-ready-plan.md');
    assert.equal(checkedAttachments.value.items[0].mime, 'text/plain');
    assert.equal(checkedAttachments.value.items[0].status, 'ready');
    assert.deepEqual(Object.keys(checkedAttachments.value.items[0]).sort(), ['attachmentId', 'mime', 'name', 'size', 'status', 'taskId', 'version']);
    assert.equal(snapshotWithAttachments.json.attachments.totalReady, undefined);
    assert.equal(snapshotWithAttachments.json.attachments.tasks, undefined);
    const rosterMember = projection.roster.members.find((member) => member.memberId === 'dev-1');
    assert.equal(rosterMember.running, false);
    assert.equal(rosterMember.hasInProgressTask, false);
    assert.equal(projection.roster.runningCount, 0);
    assert.equal(projection.roster.running, 0);
    assert.equal(projection.context.contextRevision, 7);
  } finally {
    try { state?.dispose?.(); } catch { /* best effort */ }
    try { await host?.stop(); } catch { /* best effort */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
