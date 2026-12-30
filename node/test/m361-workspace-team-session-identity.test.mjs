import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkspaceTeamService, workspaceKeyOf, workspaceTeamIdOf, isSessionTeamId } from '../adapter/workspace-team.js';

const SESSION_A = 'session-11111111-2222-3333-4444-555555555555';
const SESSION_B = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SESSION_C = 'session-99999999-8888-7777-6666-555555555555';

function temp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

function makeWorkspace() {
  const root = temp('moss-m361-ws-');
  const workspace = path.join(root, '项目');
  fs.mkdirSync(workspace, { recursive: true });
  return { root, workspace };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function sessionServer({ pending = new Set() } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const sid = init.headers['x-moss-owner-session-id'];
    const body = JSON.parse(init.body);
    const key = workspaceKeyOf(body.workspaceRoot);
    calls.push({ url, sid, body, auth: init.headers.authorization });
    if (pending.has(sid)) {
      return jsonResponse(409, {
        error: { code: 'pending_claim', message: 'workspace already has a team owned by another session', retryable: false },
        pendingClaim: { workspaceRoot: body.workspaceRoot, candidates: [{ teamId: SESSION_A, leaderSessionId: SESSION_A, legacy: false }] },
      });
    }
    return jsonResponse(200, {
      ok: true,
      teamId: sid,
      workspaceRoot: body.workspaceRoot,
      workspaceKey: key,
      dbPath: `.moss-team/teams/${sid}/teams.sqlite`,
      created: true,
      leaderSessionId: sid,
      leaderEpoch: 1,
      authoritySeq: 0,
    });
  };
  return { calls, fetchImpl };
}

test('m361: session identity mode binds teamId to the requesting session id', async () => {
  const { root, workspace } = makeWorkspace();
  const { calls, fetchImpl } = sessionServer();
  const cacheFile = path.join(root, 'workspace-teams.json');
  const service = createWorkspaceTeamService({ baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-secret', fetchImpl, cacheFile, sessionIdentity: true, cacheTtlMs: 60000, resolveWorkspaceRoot: () => workspace });

  assert.equal(isSessionTeamId(SESSION_A), true);
  assert.equal(isSessionTeamId('ws-0123456789abcdef01234567'), false);

  const entryA = await service.resolveForSession(SESSION_A, { exec: { cwd: workspace } });
  const entryB = await service.resolveForSession(SESSION_B, { exec: { cwd: workspace } });
  assert.equal(entryA.teamId, SESSION_A);
  assert.equal(entryB.teamId, SESSION_B);
  assert.equal(entryA.leaderSessionId, SESSION_A);
  assert.equal(entryB.leaderSessionId, SESSION_B);
  assert.equal(entryA.workspaceKey, workspaceKeyOf(workspace));
  assert.equal(service.leaderForTeam(SESSION_A), SESSION_A);
  assert.equal(service.leaderForTeam(SESSION_B), SESSION_B);
  assert.equal(service.leaderForTeam(workspaceTeamIdOf(workspace)), null);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.sid).sort(), [SESSION_A, SESSION_B].sort());
  assert.ok(calls[0].url.endsWith('/v1/workspace-teams/ensure'));
  assert.equal(calls[0].auth, 'Bearer owner-secret');
  assert.equal(calls[0].body.workspaceRoot, entryA.workspaceRoot);

  const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cached.version, 1);
  const teams = Object.values(cached.workspaces).map((entry) => entry.teamId).sort();
  assert.deepEqual(teams, [SESSION_A, SESSION_B].sort());

  const hitA = await service.resolveForSession(SESSION_A, { exec: { cwd: workspace } });
  const hitB = await service.resolveForSession(SESSION_B, { exec: { cwd: workspace } });
  assert.equal(hitA.teamId, SESSION_A);
  assert.equal(hitB.teamId, SESSION_B);
  assert.equal(calls.length, 2);
  assert.ok(service.stats().cacheHits >= 2);
  assert.deepEqual(service.listTeams().map((team) => team.teamId).sort(), [SESSION_A, SESSION_B].sort());
});

test('m361: pending_claim from host surfaces to the caller without caching or backoff', async () => {
  const { root, workspace } = makeWorkspace();
  const pending = new Set([SESSION_C]);
  const { calls, fetchImpl } = sessionServer({ pending });
  const cacheFile = path.join(root, 'workspace-teams.json');
  const service = createWorkspaceTeamService({ baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-secret', fetchImpl, cacheFile, sessionIdentity: true, resolveWorkspaceRoot: () => workspace });

  await assert.rejects(
    () => service.resolveForSession(SESSION_C, { exec: { cwd: workspace } }),
    (error) => {
      assert.equal(error.code, 'pending_claim');
      assert.equal(error.status, 409);
      assert.equal(error.pendingClaim.candidates[0].teamId, SESSION_A);
      return true;
    });
  assert.equal(calls.length, 1);
  const stats = service.stats();
  assert.equal(stats.pendingClaims, 1);
  assert.equal(stats.failures, 0);
  assert.equal(stats.backoff, 0);
  assert.equal(fs.existsSync(cacheFile), false);

  pending.delete(SESSION_C);
  const entry = await service.resolveForSession(SESSION_C, { exec: { cwd: workspace } });
  assert.equal(entry.teamId, SESSION_C);
  assert.equal(calls.length, 2);
});

test('m361: legacy mode still expects the workspace-derived team id', async () => {
  const { root, workspace } = makeWorkspace();
  const key = workspaceKeyOf(workspace);
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(JSON.parse(init.body));
    return jsonResponse(200, { ok: true, teamId: workspaceTeamIdOf(workspace), workspaceRoot: body.workspaceRoot, workspaceKey: key, created: true, leaderSessionId: init.headers['x-moss-owner-session-id'], leaderEpoch: 1, authoritySeq: 0 });
  };
  const service = createWorkspaceTeamService({ baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-secret', fetchImpl, cacheFile: path.join(root, 'workspace-teams.json'), cacheTtlMs: 0, resolveWorkspaceRoot: () => workspace });
  const entry = await service.resolveForSession(SESSION_A, { exec: { cwd: workspace } });
  assert.equal(entry.teamId, workspaceTeamIdOf(workspace));
  assert.equal(entry.leaderSessionId, SESSION_A);
  assert.equal(calls.length, 1);
});

test('m361: rememberLeader in session mode keys cached entries per session', () => {
  const { root, workspace } = makeWorkspace();
  const cacheFile = path.join(root, 'workspace-teams.json');
  const service = createWorkspaceTeamService({ baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-secret', fetchImpl: async () => { throw new Error('no network expected'); }, cacheFile, sessionIdentity: true });
  const first = service.rememberLeader({ teamId: SESSION_A, workspaceRoot: workspace, sessionId: SESSION_A });
  const second = service.rememberLeader({ teamId: SESSION_B, workspaceRoot: workspace, sessionId: SESSION_B });
  assert.equal(first.teamId, SESSION_A);
  assert.equal(second.teamId, SESSION_B);
  assert.equal(service.leaderForTeam(SESSION_A), SESSION_A);
  assert.equal(service.leaderForTeam(SESSION_B), SESSION_B);
  assert.equal(service.listTeams().length, 2);
  assert.equal(service.forgetSession(SESSION_A), 1);
  assert.equal(service.leaderForTeam(SESSION_A), null);
  assert.equal(service.leaderForTeam(SESSION_B), SESSION_B);
});
test('m361: claimTeam takes over another session team and caches the new binding', async () => {
  const { root, workspace } = makeWorkspace();
  const pending = new Set([SESSION_B]);
  const calls = [];
  const fetchImpl = async (url, init) => {
    const sid = init.headers['x-moss-owner-session-id'];
    const body = JSON.parse(init.body);
    calls.push({ url, sid, body });
    if (url.endsWith('/v1/workspace-teams/claim')) {
      if (body.teamId === SESSION_A && sid === SESSION_B) {
        pending.delete(SESSION_B);
        return jsonResponse(200, { ok: true, claimed: true, alreadyOwned: false, teamId: SESSION_B, migratedFrom: SESSION_A, leaderSessionId: SESSION_B, leaderEpoch: 2, rewritten: 5, unmappedMembers: 0 });
      }
      return jsonResponse(409, { error: { code: 'claim_candidate_missing', message: 'claim candidate not found' } });
    }
    const key = workspaceKeyOf(body.workspaceRoot);
    if (pending.has(sid)) {
      return jsonResponse(409, { error: { code: 'pending_claim', message: 'workspace already has a team owned by another session' }, pendingClaim: { workspaceRoot: body.workspaceRoot, candidates: [{ teamId: SESSION_A, leaderSessionId: SESSION_A, legacy: false }] } });
    }
    return jsonResponse(200, { ok: true, teamId: sid, workspaceRoot: body.workspaceRoot, workspaceKey: key, created: false, leaderSessionId: sid, leaderEpoch: 2, authoritySeq: 1 });
  };
  const cacheFile = path.join(root, 'workspace-teams.json');
  const service = createWorkspaceTeamService({ baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-secret', fetchImpl, cacheFile, sessionIdentity: true, resolveWorkspaceRoot: () => workspace });

  await assert.rejects(() => service.resolveForSession(SESSION_B), (error) => error.code === 'pending_claim' && error.pendingClaim.candidates[0].teamId === SESSION_A);
  const beforeEnsureCalls = calls.filter((call) => call.url.endsWith('/ensure')).length;
  const result = await service.claimTeam(SESSION_A, SESSION_B, { workspaceRoot: workspace });
  assert.equal(result.entry.teamId, SESSION_B);
  assert.equal(result.entry.leaderSessionId, SESSION_B);
  assert.equal(result.entry.leaderEpoch, 2);
  assert.equal(result.migratedFrom, SESSION_A);
  assert.equal(result.alreadyOwned, false);
  const claimCall = calls.find((call) => call.url.endsWith('/claim'));
  assert.equal(claimCall.sid, SESSION_B);
  assert.deepEqual(claimCall.body, { teamId: SESSION_A });

  const entry = await service.resolveForSession(SESSION_B);
  assert.equal(entry.teamId, SESSION_B);
  assert.equal(calls.filter((call) => call.url.endsWith('/ensure')).length, beforeEnsureCalls);
  assert.equal(service.leaderForTeam(SESSION_B), SESSION_B);
  assert.equal(service.stats().claims, 1);
  const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.ok(Object.values(cached.workspaces).some((item) => item.teamId === SESSION_B && item.leaderSessionId === SESSION_B));

  await assert.rejects(() => service.claimTeam('session-missing', SESSION_B, { workspaceRoot: workspace }), (error) => error.code === 'claim_candidate_missing' && error.status === 409);
});

test('m361: host-plugin wires sessionIdentity and surfaces pending_claim diagnostics', () => {
  const source = fs.readFileSync(new URL('../adapter/host-plugin.js', import.meta.url), 'utf8');
  assert.ok(source.includes("sessionIdentity: workspaceIsolation.sessionTeamIdentity ?? config.sessionTeamIdentity ?? (process.env.MOSS_SESSION_TEAM_IDENTITY === '1')"));
  assert.ok(source.includes("warn('workspace_team_pending_claim'"));
});

test('m361: leader rebound claims the old team into the new leader session in session mode and skips the legacy kick', () => {
  const source = fs.readFileSync(new URL('../adapter/host-plugin.js', import.meta.url), 'utf8');
  assert.ok(source.includes('const sessionTeams = workspaceTeamService?.sessionIdentity === true;'));
  assert.ok(source.includes('const claimed = await workspaceTeamService.claimTeam(teamId, toSessionId, { workspaceRoot });'));
  assert.ok(source.includes('const hostMigrated = effectiveTeamId !== teamId;'));
  assert.ok(source.includes('if (!hostMigrated && sessionTeams && typeof workspaceTeamService?.claimTeam'));
  assert.ok(source.includes("warn('session_reset_claimed_team'"));
  assert.ok(source.includes("warn('session_reset_claim_failed'"));
  assert.ok(source.includes('if (!sessionTeams && constraintTimerService && typeof constraintTimerService.kick === "function") {'));
  const reboundBlock = source.slice(source.indexOf('onLeaderRebound: async'), source.indexOf("onWarning: (w) => warn('legacy_ui_bff_'"));
  assert.ok(reboundBlock.includes("await bootstrap([{ sessionId: toSessionId, teamId: effectiveTeamId, role: 'leader' }], adapterInstanceId);"));
  assert.ok(reboundBlock.includes('teamId: effectiveTeamId, role: \'leader\', workspaceRoot: effectiveWorkspaceRoot, workspaceKey: effectiveWorkspaceKey, workspaceAutoLeader: true, leaderSessionId: toSessionId'));
});

test('m361: host plugin runs the timer service on leader session ids in session identity mode', () => {
  const source = fs.readFileSync(new URL('../adapter/host-plugin.js', import.meta.url), 'utf8');
  assert.ok(source.includes('const workspaceIsolationConfig = config.workspaceIsolation === true ? {} : (isObject(config.workspaceIsolation) ? config.workspaceIsolation : null);'));
  assert.ok(source.includes("identity: sessionTimerMode ? 'leader' : 'team',"));
  assert.ok(source.includes("const teamId = sessionTimerMode ? timerKey : (typeof timer.teamId === 'string' && timer.teamId ? timer.teamId : timerKey);"));
  assert.ok(source.includes("if (sessionTimerMode) sessionId = timerKey;"));
  assert.ok(source.includes("...(sessionTimerMode ? { sessionId: timerKey } : {})"));
  assert.ok(source.includes("const { teamId: contextTeamId, workspaceKey: contextWorkspaceKey, ...timerPayload } = timer;"));
  assert.ok(source.includes("constraintTimerService?.migrateTeamKey?.(teamId, toSessionId, { workspaceKey: effectiveWorkspaceKey });"));
  assert.ok(source.includes("constraintTimerService?.migrateTeamKey?.(legacyTimerTeamId, sessionId, { workspaceKey: entry.workspaceKey });"));
});

test('m361: web claim callback migrates the legacy ws-team timer key to the claiming session id', () => {
  const source = fs.readFileSync(new URL('../adapter/host-plugin.js', import.meta.url), 'utf8');
  const claimedBlock = source.slice(source.indexOf('onTeamClaimed: async'), source.indexOf('resolvePluginPaths:', source.indexOf('onTeamClaimed: async')));
  assert.ok(claimedBlock.includes("if (workspaceTeamService?.sessionIdentity === true && typeof migratedFrom === 'string' && migratedFrom && migratedFrom !== toSessionId) constraintTimerService?.migrateTeamKey?.(migratedFrom, toSessionId, { workspaceKey: effectiveWorkspaceKey });"));
  const bff = fs.readFileSync(new URL('../adapter/legacy-ui-bff.js', import.meta.url), 'utf8');
  assert.ok(bff.includes('migratedFrom: outcome.migratedFrom'));
});

test('m361: claim bootstrap notifies the new leader to run dmt_board_init takeOver', () => {
  const source = fs.readFileSync(new URL('../adapter/host-plugin.js', import.meta.url), 'utf8');
  assert.ok(source.includes("deliverConstraintMessage({ ctx, sessionId: toSessionId, text: '你已接手此目录中未接手的面板：请调用 dmt_board_init({ takeOver: true }) 接手任务面板并继续工作。', promptMode: 'queue' })"));
  assert.ok(source.includes("warn('workspace_team_claim_notify_failed'"));
  assert.ok(source.includes("notified: claimNotified"));
});
