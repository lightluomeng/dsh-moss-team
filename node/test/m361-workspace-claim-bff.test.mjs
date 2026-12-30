import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLegacyUiBffPlugin } from '../adapter/legacy-ui-bff.js';
import { createWorkspaceTeamService, workspaceKeyOf, workspaceTeamIdOf } from '../adapter/workspace-team.js';

const OWNER_TOKEN = 'm361-owner-secret';
const SESSION_A = 'session-11111111-2222-3333-4444-555555555555';
const SESSION_B = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function callRoute(registered, method, url, bodyValue = undefined) {
  const pathname = url.split('?')[0];
  const handler = registered.get(pathname)?.handler;
  assert.ok(handler, 'route registered ' + pathname);
  const req = { method, url, headers: { host: '127.0.0.1:39410', ...(method === 'POST' ? { origin: 'http://127.0.0.1:39410', 'content-type': 'application/json' } : {}) }, ...(bodyValue !== undefined ? { body: Buffer.from(JSON.stringify(bodyValue), 'utf8') } : {}) };
  let status = null;
  let body = null;
  let text = '';
  const res = {
    writableEnded: false,
    writeHead(code, headers) { status = code; this.headers = headers || {}; this.writableEnded = false; },
    end(value) {
      if (Buffer.isBuffer(value) || value instanceof Uint8Array) { text = Buffer.from(value).toString('utf8'); } else { text = value == null ? '' : String(value); }
      try { body = JSON.parse(text); } catch { body = null; }
      this.writableEnded = true;
    },
  };
  await handler(req, res);
  return { status, body, text };
}

test('m361: bff exposes pending claim state and claims the workspace team on confirmation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m361-bff-'));
  try {
    const workspace = path.join(root, '项目');
    fs.mkdirSync(workspace, { recursive: true });
    const pending = new Set([SESSION_B]);
    const hostCalls = [];
    const fakeHostFetch = async (url, init) => {
      const sid = init.headers['x-moss-owner-session-id'];
      const payload = JSON.parse(init.body);
      hostCalls.push({ url: String(url), sid, payload });
      if (String(url).endsWith('/v1/workspace-teams/claim')) {
        if (payload.teamId === SESSION_A && sid === SESSION_B) {
          pending.delete(SESSION_B);
          return jsonResponse(200, { ok: true, claimed: true, alreadyOwned: false, teamId: SESSION_B, migratedFrom: SESSION_A, leaderSessionId: SESSION_B, leaderEpoch: 2, rewritten: 3 });
        }
        return jsonResponse(409, { error: { code: 'claim_candidate_missing', message: 'claim candidate not found' } });
      }
      const key = workspaceKeyOf(payload.workspaceRoot);
      if (payload.createNew === true) {
        pending.delete(sid);
        return jsonResponse(200, { ok: true, teamId: sid, workspaceRoot: payload.workspaceRoot, workspaceKey: key, created: true, leaderSessionId: sid, leaderEpoch: 1, authoritySeq: 0 });
      }
      if (pending.has(sid)) {
        return jsonResponse(409, { error: { code: 'pending_claim', message: 'workspace already has a team owned by another session' }, pendingClaim: { workspaceRoot: payload.workspaceRoot, candidates: [{ teamId: SESSION_A, leaderSessionId: SESSION_A, legacy: false }] } });
      }
      return jsonResponse(200, { ok: true, teamId: sid, workspaceRoot: payload.workspaceRoot, workspaceKey: key, created: payload.workspaceRoot !== undefined && sid === SESSION_A, leaderSessionId: sid, leaderEpoch: 1, authoritySeq: 0 });
    };
    const service = createWorkspaceTeamService({ baseUrl: 'http://127.0.0.1:39410', ownerToken: OWNER_TOKEN, fetchImpl: fakeHostFetch, cacheFile: path.join(root, 'workspace-teams.json'), sessionIdentity: true, resolveWorkspaceRoot: () => workspace });
    await service.resolveForSession(SESSION_A);

    const registered = new Map();
    const claimed = [];
    const plugin = createLegacyUiBffPlugin({
      baseUrl: 'http://127.0.0.1:39410', ownerToken: OWNER_TOKEN,
      fetchImpl: async () => jsonResponse(200, { ok: true }),
      resolveBinding: async () => null,
      listManagedLeaders: async () => [],
      dshHome: root,
      workspaceTeamService: service,
      onTeamClaimed: async (args) => { claimed.push(args); },
    });
    const ctx = {
      webServer: { register(route) { registered.set(route.path, route); return () => registered.delete(route.path); } },
      connection: { async admit() { return { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }; } },
    };
    await plugin.apply(ctx);
    assert.equal(registered.has('/workspace-team/claim-state'), true);
    assert.equal(registered.has('/workspace-team/claim'), true);
    assert.equal(registered.has('/workspace-team/create-own'), true);

    const state = await callRoute(registered, 'GET', `/workspace-team/claim-state?sessionId=${encodeURIComponent(SESSION_B)}`);
    assert.equal(state.status, 200);
    assert.equal(state.body.ok, true);
    assert.equal(state.body.enabled, true);
    assert.equal(state.body.bound, false);
    assert.equal(state.body.pendingClaim.candidates[0].teamId, SESSION_A);
    assert.equal(claimed.length, 0);

    const invalid = await callRoute(registered, 'POST', '/workspace-team/claim', { sessionId: SESSION_B });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error.code, 'invalid-request');

    const missing = await callRoute(registered, 'POST', '/workspace-team/claim', { sessionId: SESSION_A, teamId: 'session-missing', workspaceRoot: workspace });
    assert.equal(missing.status, 409);
    assert.equal(missing.body.error.code, 'claim_candidate_missing');

    const claim = await callRoute(registered, 'POST', '/workspace-team/claim', { sessionId: SESSION_B, teamId: SESSION_A, workspaceRoot: workspace });
    assert.equal(claim.status, 200);
    assert.equal(claim.body.ok, true);
    assert.equal(claim.body.claimed, true);
    assert.equal(claim.body.teamId, SESSION_B);
    assert.equal(claim.body.migratedFrom, SESSION_A);
    assert.equal(claim.body.alreadyOwned, false);
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].sessionId, SESSION_B);
    assert.equal(claimed[0].teamId, SESSION_B);
    assert.equal(claimed[0].migratedFrom, SESSION_A);
    assert.equal(claimed[0].workspaceKey, workspaceKeyOf(workspace));
    const claimHostCall = hostCalls.find((call) => call.url.endsWith('/v1/workspace-teams/claim') && call.sid === SESSION_B);
    assert.equal(claimHostCall.sid, SESSION_B);
    assert.deepEqual(claimHostCall.payload, { teamId: SESSION_A });

    const bound = await callRoute(registered, 'GET', `/workspace-team/claim-state?sessionId=${encodeURIComponent(SESSION_B)}`);
    assert.equal(bound.status, 200);
    assert.equal(bound.body.bound, true);
    assert.equal(bound.body.teamId, SESSION_B);
    const ensureCallsForB = hostCalls.filter((call) => call.url.endsWith('/v1/workspace-teams/ensure') && call.sid === SESSION_B).length;
    assert.equal(ensureCallsForB, 1);

    const createOwn = await callRoute(registered, 'POST', '/workspace-team/create-own', { sessionId: SESSION_A, workspaceRoot: workspace });
    assert.equal(createOwn.status, 200);
    assert.equal(createOwn.body.ok, true);
    assert.equal(createOwn.body.created, true);
    assert.equal(createOwn.body.teamId, SESSION_A);
    const createOwnHostCall = hostCalls.find((call) => call.url.endsWith('/v1/workspace-teams/ensure') && call.sid === SESSION_A && call.payload.createNew === true);
    assert.ok(createOwnHostCall, 'decline/create-own reaches host ensure with createNew=true');
    const ownState = await callRoute(registered, 'GET', `/workspace-team/claim-state?sessionId=${encodeURIComponent(SESSION_A)}`);
    assert.equal(ownState.status, 200);
    assert.equal(ownState.body.bound, true);
    assert.equal(ownState.body.teamId, SESSION_A);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test('m361: legacy workspace claim state reports pending takeover and claim rebinds the leader on the host', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m361-bff-legacy-'));
  try {
    const workspace = path.join(root, '项目');
    fs.mkdirSync(workspace, { recursive: true });
    const legacyTeamId = workspaceTeamIdOf(workspace);
    const hostCalls = [];
    const claimed = [];
    const fakeHostFetch = async (url, init) => {
      const sid = init.headers['x-moss-owner-session-id'];
      const payload = JSON.parse(init.body);
      hostCalls.push({ url: String(url), sid, payload });
      if (String(url).endsWith('/v1/workspace-teams/leader-takeover')) {
        if (payload.teamId === legacyTeamId && payload.fromSessionId === SESSION_A && sid === SESSION_B) {
          return jsonResponse(200, { ok: true, teamId: legacyTeamId, leaderSessionId: SESSION_B, leaderEpoch: 2, previousLeaderSessionId: SESSION_A, alreadyLeader: false });
        }
        return jsonResponse(409, { error: { code: 'leader_changed', message: 'leader changed' } });
      }
      if (String(url).endsWith('/v1/workspace-teams/ensure')) {
        return jsonResponse(409, { error: { code: 'pending_claim', message: 'workspace already has a team owned by another session' }, pendingClaim: { workspaceRoot: payload.workspaceRoot, mode: 'legacy', candidates: [{ teamId: legacyTeamId, leaderSessionId: SESSION_A, legacy: true }] } });
      }
      return jsonResponse(404, { error: { code: 'not_found' } });
    };
    const registered = new Map();
    const service = createWorkspaceTeamService({ baseUrl: 'http://127.0.0.1:39410', ownerToken: OWNER_TOKEN, fetchImpl: fakeHostFetch, cacheFile: path.join(root, 'workspace-teams.json'), sessionIdentity: false, resolveWorkspaceRoot: () => workspace });
    const plugin = createLegacyUiBffPlugin({
      baseUrl: 'http://127.0.0.1:39410', ownerToken: OWNER_TOKEN,
      fetchImpl: fakeHostFetch,
      resolveBinding: async () => null,
      listManagedLeaders: async () => [],
      dshHome: root,
      workspaceTeamService: service,
      onTeamClaimed: async (args) => { claimed.push(args); },
    });
    await plugin.apply({
      webServer: { register(route) { registered.set(route.path, route); return () => registered.delete(route.path); } },
      connection: { async admit() { return { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }; } },
    });
    const state = await callRoute(registered, 'GET', `/workspace-team/claim-state?sessionId=${SESSION_B}`);
    assert.equal(state.status, 200);
    assert.equal(state.body.ok, true);
    assert.equal(state.body.enabled, true);
    assert.equal(state.body.bound, false);
    assert.equal(state.body.pendingClaim.mode, 'legacy');
    assert.deepEqual(state.body.pendingClaim.candidates, [{ teamId: legacyTeamId, leaderSessionId: SESSION_A, legacy: true }]);

    const claim = await callRoute(registered, 'POST', '/workspace-team/claim', { sessionId: SESSION_B, teamId: legacyTeamId, workspaceRoot: workspace });
    assert.equal(claim.status, 200);
    assert.equal(claim.body.ok, true);
    assert.equal(claim.body.claimed, true);
    assert.equal(claim.body.teamId, legacyTeamId);
    assert.equal(claim.body.migratedFrom, SESSION_A);
    const takeover = hostCalls.find((call) => call.url.endsWith('/v1/workspace-teams/leader-takeover'));
    assert.equal(takeover.sid, SESSION_B);
    assert.deepEqual(takeover.payload, { workspaceRoot: workspace, teamId: legacyTeamId, fromSessionId: SESSION_A, reason: 'workspace-takeover' });
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].sessionId, SESSION_B);
    assert.equal(claimed[0].teamId, legacyTeamId);
    assert.equal(claimed[0].migratedFrom, SESSION_A);

    const bound = await callRoute(registered, 'GET', `/workspace-team/claim-state?sessionId=${SESSION_B}`);
    assert.equal(bound.status, 200);
    assert.equal(bound.body.bound, true);
    assert.equal(bound.body.teamId, legacyTeamId);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});
