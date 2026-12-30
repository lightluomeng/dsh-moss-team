import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMemberTruth, planMemberRosterSync, createMemberStatusSync } from '../adapter/member-status-sync.js';
import { createWorkspaceTeamService } from '../adapter/workspace-team.js';

const LEADER = 's-leader';

function child(id, name, options = {}) {
  return { id, kind: options.kind ?? 'child', mode: options.mode ?? 'continuable', parentId: options.parentId ?? LEADER, depth: options.depth ?? 1, path: name };
}

function makeBackend(options = {}) {
  const state = {
    leaderSessionId: options.leaderSessionId ?? LEADER,
    rosterRevision: options.rosterRevision ?? 5,
    leaderEpoch: options.leaderEpoch ?? 2,
    members: (options.members ?? []).map((member) => ({ status: 'active', ...member, activeSessionIds: [...(member.activeSessionIds ?? [])] })),
    ready: { ...(options.ready ?? {}) },
    descendants: options.descendants ?? [],
    treeError: options.treeError ?? null,
    treeAvailable: options.treeAvailable !== false,
    requests: [],
  };
  let intercept = null;
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const snapshot = () => ({
    ok: true,
    rosterRevision: state.rosterRevision,
    leader: { leaderEpoch: state.leaderEpoch },
    members: state.members.map((member) => ({ memberId: member.memberId, name: member.name, role: member.role, status: member.status, activeSessionIds: [...member.activeSessionIds], rev: 1 })),
  });
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const req = { url: String(url), path: parsed.pathname, search: parsed.search, method, headers: init.headers || {}, body, query: Object.fromEntries(parsed.searchParams) };
    state.requests.push(req);
    if (intercept) {
      const out = await intercept(req);
      if (out) return out;
    }
    if (method === 'GET' && req.path === '/v1/teams/team-a/collaboration') return json(snapshot());
    if (method === 'GET' && req.path === '/v1/teams/team-a/members/ready-to-rest') {
      return json({ ok: true, teamId: 'team-a', memberId: req.query.memberId, sessionId: req.query.sessionId, readyToRest: state.ready[`${req.query.memberId}|${req.query.sessionId}`] === true });
    }
    if (method === 'POST' && req.path === '/v1/teams/team-a/members/ready-to-rest') {
      if (body.expectedRosterRevision !== state.rosterRevision || body.expectedLeaderEpoch !== state.leaderEpoch) return json({ error: { code: 'roster_revision_conflict' } }, 409);
      state.ready[`${body.memberId}|${body.sessionId}`] = body.ready === true;
      state.rosterRevision += 1;
      return json({ ok: true, rosterRevision: state.rosterRevision, changed: true });
    }
    if (method === 'POST' && req.path === '/v1/teams/team-a/collaboration/members/session/unbind') {
      if (body.expectedRosterRevision !== state.rosterRevision || body.expectedLeaderEpoch !== state.leaderEpoch) return json({ error: { code: 'roster_revision_conflict' } }, 409);
      const member = state.members.find((row) => row.memberId === body.memberId);
      if (member) member.activeSessionIds = member.activeSessionIds.filter((id) => id !== body.sessionId);
      state.rosterRevision += 1;
      return json({ ok: true, rosterRevision: state.rosterRevision, executed: true });
    }
    if (method === 'POST' && req.path === '/v1/teams/team-a/collaboration/members/upsert') {
      if (body.expectedRosterRevision !== state.rosterRevision || body.expectedLeaderEpoch !== state.leaderEpoch) return json({ error: { code: 'roster_revision_conflict' } }, 409);
      let member = state.members.find((row) => row.memberId === body.memberId);
      if (!member) { member = { memberId: body.memberId, name: body.name, role: body.role, status: 'active', activeSessionIds: [] }; state.members.push(member); }
      member.name = body.name;
      member.role = body.role;
      if (body.sessionId && !member.activeSessionIds.includes(body.sessionId)) member.activeSessionIds.push(body.sessionId);
      state.rosterRevision += 1;
      return json({ ok: true, rosterRevision: state.rosterRevision, executed: true });
    }
    if (method === 'POST' && req.path === '/v1/teams/team-a/collaboration/members/archive') {
      if (body.expectedRosterRevision !== state.rosterRevision || body.expectedLeaderEpoch !== state.leaderEpoch) return json({ error: { code: 'roster_revision_conflict' } }, 409);
      const member = state.members.find((row) => row.memberId === body.memberId);
      if (!member) return json({ error: { code: 'member_not_found' } }, 404);
      member.status = 'archived';
      member.activeSessionIds = [];
      state.rosterRevision += 1;
      return json({ ok: true, rosterRevision: state.rosterRevision, executed: true });
    }
    return json({ error: { code: 'not_found' } }, 404);
  };
  const ctx = {
    get(name) {
      if (name !== 'subagents') return undefined;
      return {
        listDescendants: async (leaderSessionId) => {
          if (leaderSessionId !== state.leaderSessionId) return [];
          if (!state.treeAvailable) return undefined;
          if (state.treeError) throw state.treeError;
          return state.descendants;
        },
        rootOf: () => null,
      };
    },
  };
  return { state, ctx, fetchImpl, setIntercept: (fn) => { intercept = fn; } };
}

function createSync(backend, options = {}) {
  const warns = [];
  const forgotten = [];
  const timers = [];
  const sync = createMemberStatusSync({
    ctx: backend?.ctx ?? null,
    config: options.config ?? {},
    baseUrl: 'http://127.0.0.1:39410',
    ownerToken: options.ownerToken ?? 'tok',
    fetchImpl: backend?.fetchImpl,
    warn: (code, detail) => warns.push({ code, detail }),
    forgetLocalSession: (sessionId) => forgotten.push(sessionId),
    setIntervalImpl: (fn, ms) => { const handle = { fn, ms, cleared: false, unrefed: false, unref() { handle.unrefed = true; return handle; } }; timers.push(handle); return handle; },
    clearIntervalImpl: (handle) => { handle.cleared = true; },
    now: () => 1000,
    ...options.extra,
  });
  return { sync, warns, forgotten, timers };
}

test('m338 truth: direct continuable developer/analyst/reviewer children are members, nested/one-shot/archived excluded, diagnostic kept, live overlay wins', () => {
  const truth = buildMemberTruth({
    leaderSessionId: LEADER,
    descendants: [
      child('s-dev1', 'developer-1'),
      { ...child('s-ana1', 'analyst-1'), path: undefined, name: 'analyst-1' },
      child('s-rev1', 'reviewer-1'),
      child('s-grand', 'developer-7', { parentId: 's-dev1', depth: 2 }),
      child('s-one', 'developer-8', { mode: 'one-shot' }),
      { id: 's-diag', kind: 'diagnostic', path: 'diagnostic-1' },
      child('s-arch', 'developer-9'),
      { id: 's-not-name', kind: 'child', mode: 'continuable', parentId: LEADER, depth: 1, path: 'helper-1' },
    ],
    liveMembers: [
      { sessionId: 's-live', name: 'developer-5' },
      { sessionId: 's-diag', name: 'developer-6' },
      { sessionId: 's-dev1', name: 'developer-1' },
    ],
    archivedSessionIds: ['s-arch'],
  });
  assert.equal(truth.treeAvailable, true);
  assert.deepEqual([...truth.members.keys()].sort(), ['s-ana1', 's-dev1', 's-live', 's-rev1']);
  assert.deepEqual(truth.members.get('s-dev1'), { sessionId: 's-dev1', memberId: 'developer-1', roleName: 'developer', rosterRole: 'member' });
  assert.deepEqual(truth.members.get('s-ana1'), { sessionId: 's-ana1', memberId: 'analyst-1', roleName: 'analyst', rosterRole: 'analyst' });
  assert.deepEqual(truth.members.get('s-rev1'), { sessionId: 's-rev1', memberId: 'reviewer-1', roleName: 'reviewer', rosterRole: 'reviewer' });
  assert.equal(truth.members.get('s-live').rosterRole, 'member');
  assert.equal(truth.members.has('s-diag'), false);
  assert.equal(truth.diagnosticSessionIds.has('s-diag'), true);
  assert.equal(truth.presentSessionIds.has('s-diag'), true);
  assert.equal(truth.presentSessionIds.has('s-one'), true);
  assert.equal(truth.members.has('s-one'), false);
  assert.equal(truth.members.has('s-grand'), false);
  assert.equal(truth.presentSessionIds.has('s-arch'), false);
  assert.equal(truth.members.has('s-arch'), false);
  const offline = buildMemberTruth({ leaderSessionId: LEADER, treeAvailable: false });
  assert.equal(offline.treeAvailable, false);
});

test('m338 plan: stale sessions unbind, missing/mismatched members upsert with mapped role, archived and diagnostic rows are kept', () => {
  const truth = buildMemberTruth({
    leaderSessionId: LEADER,
    descendants: [
      child('s-dev1', 'developer-1'),
      child('s-ana1', 'analyst-1'),
      child('s-rev1', 'reviewer-1'),
      child('s-diag', 'developer-4', { kind: 'diagnostic' }),
    ],
    liveMembers: [
      { sessionId: 's-new2', name: 'developer-2' },
      { sessionId: 's-x', name: 'developer-3' },
      { sessionId: 's-live', name: 'analyst-2' },
      { sessionId: 's-new5', name: 'developer-5' },
    ],
  });
  const collaboration = {
    rosterRevision: 7,
    leader: { leaderEpoch: 3 },
    members: [
      { memberId: 'developer-1', name: 'Dev One', role: 'member', status: 'active', activeSessionIds: ['s-stale', 's-dev1'] },
      { memberId: 'analyst-1', name: 'analyst-1', role: 'analyst', status: 'active', activeSessionIds: ['s-ana1'] },
      { memberId: 'reviewer-1', name: 'reviewer-1', role: 'reviewer', status: 'active', activeSessionIds: ['s-rev1'] },
      { memberId: 'developer-3', name: 'Dev Three', role: 'analyst', status: 'active', activeSessionIds: ['s-x'] },
      { memberId: 'developer-5', name: 'Dev Five', role: 'member', status: 'active', activeSessionIds: ['s-dev1'] },
      { memberId: 'developer-9', name: 'Dev Nine', role: 'member', status: 'archived', activeSessionIds: ['s-arch-old'] },
      { memberId: 'developer-4', name: 'Dev Four', role: 'member', status: 'active', activeSessionIds: ['s-diag'] },
    ],
  };
  const plan = planMemberRosterSync({ collaboration, truth });
  assert.equal(plan.ok, true);
  assert.equal(plan.rosterRevision, 7);
  assert.equal(plan.leaderEpoch, 3);
  assert.deepEqual(plan.unbind, [
    { memberId: 'developer-1', sessionId: 's-stale' },
    { memberId: 'developer-5', sessionId: 's-dev1' },
  ]);
  assert.deepEqual(plan.readyClearCandidates, [
    { memberId: 'developer-1', sessionId: 's-stale' },
    { memberId: 'developer-5', sessionId: 's-dev1' },
  ]);
  assert.deepEqual(plan.bind, [
    { memberId: 'developer-2', name: 'developer-2', role: 'member', sessionId: 's-new2' },
    { memberId: 'developer-3', name: 'Dev Three', role: 'member', sessionId: 's-x' },
    { memberId: 'analyst-2', name: 'analyst-2', role: 'analyst', sessionId: 's-live' },
    { memberId: 'developer-5', name: 'Dev Five', role: 'member', sessionId: 's-new5' },
  ]);
  assert.equal(plan.unchangedCount, 3);
  assert.deepEqual(plan.skippedArchived, [{ memberId: 'developer-9', sessionId: 's-arch-old', reason: 'member_archived' }]);
  assert.equal(plan.unbind.some((row) => row.sessionId === 's-diag'), false);
});

test('m338 plan: unavailable tree only unbinds goneSessionIds, gone overrides diagnostic keep, invalid collaboration fails closed', () => {
  const truth = buildMemberTruth({ leaderSessionId: LEADER, treeAvailable: false });
  const collaboration = {
    rosterRevision: 2,
    leaderEpoch: 1,
    members: [
      { memberId: 'developer-1', name: 'developer-1', role: 'member', status: 'active', activeSessionIds: ['s-keep', 's-gone'] },
      { memberId: 'developer-4', name: 'developer-4', role: 'member', status: 'active', activeSessionIds: ['s-diag'] },
    ],
  };
  const plan = planMemberRosterSync({ collaboration, truth, goneSessionIds: ['s-gone', 's-diag'] });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.unbind, [
    { memberId: 'developer-1', sessionId: 's-gone' },
    { memberId: 'developer-4', sessionId: 's-diag' },
  ]);
  assert.deepEqual(plan.bind, []);
  const invalid = planMemberRosterSync({ collaboration: { members: [] }, truth });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'collaboration_invalid');
  const missing = planMemberRosterSync({ collaboration: null, truth });
  assert.equal(missing.ok, false);
});

test('m338 syncTeam: clears readyToRest before unbind, unbinds stale, upserts live member, sends leader owner header, forgets local sessions', async () => {
  const backend = makeBackend({
    members: [{ memberId: 'developer-1', name: 'Developer One', role: 'member', activeSessionIds: ['s-stale'] }],
    ready: { 'developer-1|s-stale': true },
    descendants: [child('s-new', 'developer-1')],
  });
  const { sync, warns, forgotten } = createSync(backend);
  const out = await sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER, reason: 'heartbeat' });
  sync.dispose();
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.treeAvailable, true);
  assert.deepEqual(out.unbound, [{ memberId: 'developer-1', sessionId: 's-stale' }]);
  assert.deepEqual(out.bound, [{ memberId: 'developer-1', role: 'member', sessionId: 's-new' }]);
  assert.deepEqual(out.readyCleared, [{ memberId: 'developer-1', sessionId: 's-stale' }]);
  assert.deepEqual(out.errors, []);
  assert.deepEqual(forgotten, ['s-stale']);
  assert.equal(warns.some((row) => row.code === 'member_sync_tree_unavailable'), false);
  const calls = backend.state.requests;
  assert.deepEqual(calls.map((row) => `${row.method} ${row.path}`), [
    'GET /v1/teams/team-a/collaboration',
    'GET /v1/teams/team-a/collaboration',
    'GET /v1/teams/team-a/members/ready-to-rest',
    'POST /v1/teams/team-a/members/ready-to-rest',
    'GET /v1/teams/team-a/collaboration',
    'POST /v1/teams/team-a/collaboration/members/session/unbind',
    'GET /v1/teams/team-a/collaboration',
    'POST /v1/teams/team-a/collaboration/members/upsert',
  ]);
  for (const call of calls) {
    assert.equal(call.headers.authorization, 'Bearer tok');
    assert.equal(call.headers['x-moss-owner-session-id'], LEADER);
  }
  const readyPost = calls.find((row) => row.method === 'POST' && row.path.endsWith('/members/ready-to-rest'));
  assert.deepEqual(readyPost.body, { memberId: 'developer-1', sessionId: 's-stale', ready: false, expectedRosterRevision: 5, expectedLeaderEpoch: 2 });
  const unbind = calls.find((row) => row.path.endsWith('/session/unbind'));
  assert.equal(unbind.body.memberId, 'developer-1');
  assert.equal(unbind.body.sessionId, 's-stale');
  assert.equal(unbind.body.expectedRosterRevision, 6);
  assert.equal(unbind.body.expectedLeaderEpoch, 2);
  assert.match(unbind.body.commandId, /^member-heartbeat-unbind-/);
  const upsert = calls.find((row) => row.path.endsWith('/members/upsert'));
  assert.deepEqual({ ...upsert.body, commandId: undefined }, {
    memberId: 'developer-1', name: 'Developer One', role: 'member', sessionId: 's-new',
    expectedRosterRevision: 7, expectedLeaderEpoch: 2, commandId: undefined,
  });
  assert.match(upsert.body.commandId, /^member-heartbeat-upsert-/);
  assert.deepEqual(backend.state.members[0].activeSessionIds, ['s-new']);
  assert.equal(backend.state.ready['developer-1|s-stale'], false);
});

test('m338 syncTeam: CAS 409 retries with fresh revision, exhausted retries degrade to errors without throwing, 403 stops remaining actions', async () => {
  const retry = makeBackend({
    members: [{ memberId: 'developer-1', name: 'developer-1', role: 'member', activeSessionIds: ['s-stale'] }],
  });
  let conflicts = 0;
  retry.setIntercept((req) => {
    if (req.method === 'POST' && req.path.endsWith('/session/unbind') && conflicts === 0) {
      conflicts += 1;
      return new Response(JSON.stringify({ error: { code: 'roster_revision_conflict', message: 'stale' } }), { status: 409, headers: { 'content-type': 'application/json' } });
    }
    return null;
  });
  const retrySync = createSync(retry);
  const okOut = await retrySync.sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER });
  retrySync.sync.dispose();
  assert.equal(okOut.ok, true, JSON.stringify(okOut));
  assert.equal(retry.state.requests.filter((row) => row.method === 'POST' && row.path.endsWith('/session/unbind')).length, 2);
  assert.deepEqual(okOut.unbound, [{ memberId: 'developer-1', sessionId: 's-stale' }]);

  const exhausted = makeBackend({
    members: [{ memberId: 'developer-1', name: 'developer-1', role: 'member', activeSessionIds: ['s-stale'] }],
  });
  exhausted.setIntercept((req) => {
    if (req.method === 'POST' && req.path.endsWith('/session/unbind')) {
      return new Response(JSON.stringify({ error: { code: 'leader_epoch_stale', message: 'stale' } }), { status: 409, headers: { 'content-type': 'application/json' } });
    }
    return null;
  });
  const exhaustedSync = createSync(exhausted);
  const badOut = await exhaustedSync.sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER });
  exhaustedSync.sync.dispose();
  assert.equal(badOut.ok, false);
  assert.equal(exhausted.state.requests.filter((row) => row.method === 'POST' && row.path.endsWith('/session/unbind')).length, 3);
  assert.deepEqual(badOut.errors.map((row) => row.code), ['leader_epoch_stale']);
  assert.equal(exhaustedSync.warns.some((row) => row.code === 'member_sync_failed'), true);
  assert.deepEqual(exhaustedSync.forgotten, []);

  const forbidden = makeBackend({
    members: [{ memberId: 'developer-1', name: 'developer-1', role: 'member', activeSessionIds: ['s-stale'] }],
    descendants: [child('s-new', 'developer-1')],
  });
  forbidden.setIntercept((req) => {
    if (req.method === 'POST' && req.path.endsWith('/session/unbind')) {
      return new Response(JSON.stringify({ error: { code: 'forbidden', message: 'leader authority required' } }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    return null;
  });
  const forbiddenSync = createSync(forbidden);
  const forbiddenOut = await forbiddenSync.sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER });
  forbiddenSync.sync.dispose();
  assert.equal(forbiddenOut.ok, false);
  assert.equal(forbiddenOut.forbidden, true);
  assert.equal(forbidden.state.requests.some((row) => row.path.endsWith('/members/upsert')), false);
  assert.equal(forbiddenSync.warns.some((row) => row.code === 'member_sync_forbidden'), true);
});

test('m338 syncTeam: listDescendants failure warns and skips unbind unless goneSessionIds names the session; missing service behaves the same', async () => {
  const backend = makeBackend({
    members: [{ memberId: 'developer-1', name: 'developer-1', role: 'member', activeSessionIds: ['s-orphan'] }],
    treeError: new Error('tree boom'),
  });
  const { sync, warns, forgotten } = createSync(backend);
  const first = await sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.treeAvailable, false);
  assert.deepEqual(first.unbound, []);
  assert.equal(first.warnings.includes('tree_unavailable_unbind_skipped'), true);
  assert.equal(warns.some((row) => row.code === 'member_sync_tree_unavailable'), true);
  assert.equal(backend.state.requests.some((row) => row.path.endsWith('/session/unbind')), false);

  const second = await sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER, goneSessionIds: ['s-orphan'], reason: 'session-reset' });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.treeAvailable, false);
  assert.deepEqual(second.unbound, [{ memberId: 'developer-1', sessionId: 's-orphan' }]);
  assert.deepEqual(forgotten, ['s-orphan']);

  const noService = makeBackend({ members: [{ memberId: 'developer-1', name: 'developer-1', role: 'member', activeSessionIds: ['s-dev1'] }] });
  const noServiceSync = createSync({ ctx: { get: () => undefined }, fetchImpl: noService.fetchImpl });
  const out = await noServiceSync.sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER });
  noServiceSync.sync.dispose();
  assert.equal(out.ok, true);
  assert.equal(out.treeAvailable, false);
  assert.deepEqual(out.unbound, []);
  assert.equal(noServiceSync.warns.some((row) => row.code === 'member_sync_tree_unavailable'), true);
});

test('m338 syncTeam: collaboration 403 and malformed roster fail without writes', async () => {
  const backend = makeBackend({});
  backend.setIntercept((req) => {
    if (req.method === 'GET' && req.path.endsWith('/collaboration')) {
      return new Response(JSON.stringify({ error: { code: 'forbidden', message: 'leader authority required' } }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    return null;
  });
  const { sync, warns } = createSync(backend);
  const out = await sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER });
  sync.dispose();
  assert.equal(out.ok, false);
  assert.equal(out.forbidden, true);
  assert.equal(warns.some((row) => row.code === 'member_sync_forbidden'), true);
  assert.equal(backend.state.requests.some((row) => row.method === 'POST'), false);
});

test('m338 scheduler: defaults to 45s unrefed timer, honours custom interval, disabled sends no requests, stop/start/dispose lifecycle', async () => {
  const defaultBackend = makeBackend({});
  const defaults = createSync(defaultBackend);
  assert.equal(defaults.sync.enabled, true);
  assert.equal(defaults.sync.intervalMs, 45000);
  assert.equal(defaults.timers.length, 1);
  assert.equal(defaults.timers[0].ms, 45000);
  assert.equal(defaults.timers[0].unrefed, true);
  assert.equal(defaults.sync.status().started, true);
  defaults.sync.stop();
  assert.equal(defaults.timers[0].cleared, true);
  assert.equal(defaults.sync.status().started, false);
  assert.equal(defaults.sync.start(), true);
  assert.equal(defaults.timers.length, 2);
  defaults.sync.dispose();
  assert.equal(defaults.timers[1].cleared, true);
  assert.equal(defaults.sync.status().stopped, true);
  const afterDispose = await defaults.sync.tick();
  assert.equal(afterDispose.skipped, true);
  assert.equal(afterDispose.reason, 'disposed');

  const customBackend = makeBackend({});
  const custom = createSync(customBackend, { config: { memberHeartbeatIntervalMs: 1234 } });
  assert.equal(custom.sync.intervalMs, 1234);
  assert.equal(custom.timers[0].ms, 1234);
  custom.sync.dispose();
  const tooSmall = createSync(makeBackend({}), { config: { memberHeartbeatIntervalMs: 9 } });
  assert.equal(tooSmall.sync.intervalMs, 45000);
  tooSmall.sync.dispose();

  const disabledBackend = makeBackend({});
  const disabled = createSync(disabledBackend, { config: { memberHeartbeatEnabled: false } });
  assert.equal(disabled.sync.enabled, false);
  assert.equal(disabled.timers.length, 0);
  assert.equal(disabled.sync.status().started, false);
  const skippedTick = await disabled.sync.tick();
  assert.equal(skippedTick.skipped, true);
  assert.equal(skippedTick.reason, 'disabled');
  const skippedSync = await disabled.sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER });
  assert.equal(skippedSync.ok, true);
  assert.equal(skippedSync.skipped, true);
  assert.equal(disabledBackend.state.requests.length, 0);
  disabled.sync.dispose();
});

test('m338 scheduler: tick syncs every listed team, tracks counters and status, and skips re-entrant ticks', async () => {
  const backend = makeBackend({
    members: [
      { memberId: 'developer-1', name: 'developer-1', role: 'member', activeSessionIds: ['s-stale'] },
    ],
    descendants: [child('s-new', 'developer-1')],
  });
  const releases = [];
  let gate = null;
  let blockOnce = true;
  backend.setIntercept(async (req) => {
    if (req.method === 'GET' && req.path === '/v1/teams/team-empty/collaboration') {
      return new Response(JSON.stringify({ ok: true, rosterRevision: 1, leader: { leaderEpoch: 1 }, members: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (req.method === 'GET' && req.path.endsWith('/collaboration') && blockOnce) {
      blockOnce = false;
      gate = new Promise((resolve) => releases.push(resolve));
      await gate;
    }
    return null;
  });
  const { sync, timers } = createSync(backend, {
    extra: { listTeams: async () => [{ teamId: 'team-a', leaderSessionId: LEADER }, { teamId: 'team-empty', leaderSessionId: 's-none' }] },
  });
  const firstTick = sync.tick();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const secondTick = await sync.tick();
  assert.equal(secondTick.skipped, true);
  assert.equal(secondTick.reason, 'in_flight');
  assert.equal(sync.status().running, true);
  assert.equal(sync.status().inFlightTeams.includes('team-a'), true);
  releases.shift()();
  const first = await firstTick;
  assert.equal(first.ok, true);
  assert.equal(first.teams, 2);
  const status = sync.status();
  assert.equal(status.counters.ticks, 1);
  assert.equal(status.counters.teams, 2);
  assert.equal(status.counters.syncAttempted, 2);
  assert.equal(status.counters.syncOk, 2);
  assert.equal(status.counters.unbound, 1);
  assert.equal(status.counters.bound, 1);
  assert.equal(status.lastRunAt, 1000);
  assert.equal(status.teams.length, 2);
  sync.dispose();
  assert.equal(timers[0].cleared, true);

  timers[0].fn();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(sync.status().counters.ticks, 1, 'disposed timer callback must be a no-op');
});

test('m338 scheduler: runNow accepts a team id or target object, unknown team and missing token/list failures stay contained', async () => {
  const backend = makeBackend({
    members: [{ memberId: 'developer-1', name: 'developer-1', role: 'member', activeSessionIds: ['s-stale'] }],
  });
  const teams = [{ teamId: 'team-a', leaderSessionId: LEADER }];
  const { sync, warns } = createSync(backend, { extra: { listTeams: async () => teams } });
  const byObject = await sync.runNow({ teamId: 'team-a', leaderSessionId: LEADER });
  assert.equal(byObject.ok, true);
  assert.equal(byObject.reason, 'manual');
  const byId = await sync.runNow('team-a');
  assert.equal(byId.ok, true);
  const unknown = await sync.runNow('team-missing');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'team_not_found');
  assert.equal(sync.status().counters.syncOk, 2);
  sync.dispose();

  const noToken = createSync(makeBackend({}), { ownerToken: '', extra: { getOwnerToken: () => '' } });
  const noTokenTick = await noToken.sync.tick();
  assert.equal(noTokenTick.skipped, true);
  assert.equal(noTokenTick.reason, 'token_unavailable');
  noToken.sync.dispose();

  let listCalls = 0;
  const listFail = createSync(makeBackend({}), { extra: { listTeams: async () => { listCalls += 1; throw new Error('list boom'); } } });
  const failedTick = await listFail.sync.tick();
  assert.equal(failedTick.ok, false);
  assert.equal(failedTick.error, 'list boom');
  assert.equal(listFail.sync.status().counters.errors, 1);
  assert.equal(listFail.warns.some((row) => row.code === 'member_heartbeat_list_failed'), true);
  listFail.sync.dispose();
  assert.equal(listCalls, 1);
  assert.equal(warns.length, 0);
});

test('m338 workspace-team listTeams: exposes persisted leaders, skips entries without leaderSessionId, and prefers memory overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m338-wt-'));
  try {
    const cacheFile = path.join(dir, 'workspace-teams.json');
    fs.writeFileSync(cacheFile, JSON.stringify({
      version: 1,
      workspaces: {
        a: { teamId: 'team-a', leaderSessionId: 's-a', workspaceRoot: dir },
        b: { teamId: 'team-b', workspaceRoot: dir },
        c: { teamId: 'team-c', leaderSessionId: 's-c-old', workspaceRoot: dir },
      },
    }));
    const service = createWorkspaceTeamService({ baseUrl: 'http://127.0.0.1:1', ownerToken: 't', fetchImpl: async () => { throw new Error('no network'); }, cacheFile });
    const initial = service.listTeams().sort((x, y) => x.teamId.localeCompare(y.teamId));
    assert.deepEqual(initial, [
      { teamId: 'team-a', leaderSessionId: 's-a', workspaceRoot: dir },
      { teamId: 'team-c', leaderSessionId: 's-c-old', workspaceRoot: dir },
    ]);
    service.rememberLeader({ teamId: 'team-c', workspaceRoot: dir, workspaceKey: 'm338-key-c', sessionId: 's-c-new' });
    const after = service.listTeams().sort((x, y) => x.teamId.localeCompare(y.teamId));
    assert.deepEqual(after, [
      { teamId: 'team-a', leaderSessionId: 's-a', workspaceRoot: dir },
      { teamId: 'team-c', leaderSessionId: 's-c-new', workspaceRoot: dir },
    ]);
    assert.equal(service.leaderForTeam('team-c'), 's-c-new');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('m359 resetMembers: archives every active roster member before unbind/sync', async () => {
  const backend = makeBackend({
    members: [
      { memberId: 'developer-1', name: 'developer-1', role: 'member', activeSessionIds: ['s-old-1'] },
      { memberId: 'developer-9', name: 'developer-9', role: 'member', activeSessionIds: [] },
    ],
    descendants: [],
  });
  const { sync, warns } = createSync(backend);
  const out = await sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER, goneSessionIds: ['s-old-1'], reason: 'session-reset', resetMembers: true });
  assert.equal(out.ok, true);
  assert.deepEqual(out.archived, ['developer-1', 'developer-9']);
  assert.equal(out.unbound.length, 0);
  assert.ok(backend.state.members.every((member) => member.status === 'archived' && member.activeSessionIds.length === 0));
  const archiveRequests = backend.state.requests.filter((req) => req.path.endsWith('/collaboration/members/archive'));
  assert.equal(archiveRequests.length, 2);
  assert.ok(archiveRequests.every((req) => req.headers['x-moss-owner-session-id'] === LEADER));
  assert.equal(warns.filter((item) => /member_reset_archive_failed|member_sync_failed/.test(item.code)).length, 0);
});

test('m359 heartbeat (no resetMembers) never archives active roster members', async () => {
  const backend = makeBackend({
    members: [{ memberId: 'developer-1', name: 'developer-1', role: 'member', activeSessionIds: ['s-old-1'] }],
    descendants: [],
  });
  const { sync } = createSync(backend);
  const out = await sync.syncTeam({ teamId: 'team-a', leaderSessionId: LEADER, reason: 'heartbeat' });
  assert.equal(out.ok, true);
  assert.deepEqual(out.archived, []);
  assert.equal(backend.state.requests.filter((req) => req.path.endsWith('/collaboration/members/archive')).length, 0);
  assert.equal(backend.state.members[0].status, 'active');
});
