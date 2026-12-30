import test from 'node:test';
import assert from 'node:assert/strict';
import { createLeaderRestBridge, createLeaderRestToolDefinitions } from '../adapter/leader-rest-tools.js';
import { LEADER_REST_TOOL_NAMES } from '../adapter/constants.js';

const LEADER = 'session-leader';
const OWNER_SECRET = 'owner-secret-do-not-leak';
const exec = (extra = {}) => ({ name: 'dmt_rest_list', callId: 'call-1', agent: { session: { id: LEADER } }, ...extra });
const authority = (overrides = {}) => ({ initialized: true, authorizable: true, role: 'leader', sessionId: LEADER, leaderSessionId: LEADER, teamId: 'team-a', leaderEpoch: 7, leaderMode: 'normal', leaderModeValid: true, ...overrides });
const json = (status, body) => ({ status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), headers: new Headers({ 'content-type': 'application/json' }) });
const errorBody = (code, retryable = false) => ({ error: { code, retryable } });

function createWorld({ bindings = new Map([[LEADER, { managed: true, teamId: 'team-a', role: 'leader' }]]), auth = authority(), token = OWNER_SECRET, fetchOverride = null } = {}) {
  const state = {
    teamId: 'team-a', leaderSessionId: LEADER, rosterRevision: 11, leaderEpoch: 7,
    members: [
      { memberId: 'dev-1', name: 'Dev One', role: 'developer', status: 'active', activeSessionIds: ['sid-dev1'], rev: 3, readyToRest: false },
      { memberId: 'dev-2', name: 'Dev Two', role: 'developer', status: 'active', activeSessionIds: ['sid-dev2', 'sid-dev2b'], rev: 4, readyToRest: true },
      { memberId: 'rev-1', name: 'Rev One', role: 'reviewer', status: 'active', activeSessionIds: [], rev: 2, readyToRest: false },
      { memberId: 'dev-old', name: 'Old One', role: 'developer', status: 'archived', activeSessionIds: [], rev: 5, readyToRest: false },
    ],
    calls: [],
  };
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    const method = options.method ?? 'GET';
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined;
    state.calls.push({ method, path: parsed.pathname, search: Object.fromEntries(parsed.searchParams), headers: { ...options.headers }, body, signal: options.signal });
    if (options.headers?.authorization !== 'Bearer ' + token || options.headers?.['x-moss-owner-session-id'] !== LEADER) return json(401, errorBody('owner_auth_unavailable'));
    if (fetchOverride) { const replaced = await fetchOverride({ method, parsed, body, state }); if (replaced !== undefined) return replaced; }
    if (parsed.pathname === '/v1/teams/team-a/collaboration' && method === 'GET') {
      return json(200, {
        rosterRevision: state.rosterRevision, readOnly: false,
        leader: { memberId: 'lead', bound: state.leaderSessionId !== '', leaderEpoch: state.leaderEpoch },
        currentSession: options.headers?.['x-moss-owner-session-id'] ?? null,
        members: state.members.map((m) => ({ memberId: m.memberId, name: m.name, role: m.role, status: m.status, activeSessionIds: [...m.activeSessionIds], rev: m.rev, updatedAtMs: 1 })),
      });
    }
    if (parsed.pathname === '/v1/teams/team-a/members/ready-to-rest' && method === 'GET') {
      if (options.headers?.['x-moss-owner-session-id'] !== state.leaderSessionId) return json(403, errorBody('forbidden'));
      const member = state.members.find((m) => m.memberId === parsed.searchParams.get('memberId'));
      const sessionId = parsed.searchParams.get('sessionId');
      if (!member) return json(404, errorBody('member_not_found'));
      if (!member.activeSessionIds.includes(sessionId)) return json(409, errorBody('member_session_mismatch'));
      return json(200, { ok: true, teamId: state.teamId, memberId: member.memberId, sessionId, readyToRest: member.readyToRest, memberRevision: member.rev, membershipRevision: member.rev, rosterRevision: state.rosterRevision, leaderEpoch: state.leaderEpoch });
    }
    if (parsed.pathname === '/v1/teams/team-b/collaboration' && method === 'GET') return json(404, errorBody('unknown_team'));
    if (parsed.pathname === '/v1/teams/team-a/members/ready-to-rest' && method === 'POST') {
      if (options.headers?.['x-moss-owner-session-id'] !== state.leaderSessionId) return json(403, errorBody('forbidden'));
      if (!body || Object.keys(body).sort().join() !== 'expectedLeaderEpoch,expectedRosterRevision,memberId,ready,sessionId' || typeof body.ready !== 'boolean') return json(400, errorBody('invalid_request'));
      if (body.expectedRosterRevision !== state.rosterRevision) return json(409, errorBody('roster_revision_conflict'));
      if (body.expectedLeaderEpoch !== state.leaderEpoch) return json(409, errorBody('leader_epoch_conflict'));
      const member = state.members.find((m) => m.memberId === body.memberId);
      if (!member) return json(404, errorBody('member_not_found'));
      if (!member.activeSessionIds.includes(body.sessionId)) return json(409, errorBody('member_session_mismatch'));
      if (member.status !== 'active') return json(400, errorBody('member_archived'));
      const before = member.readyToRest;
      if (before !== body.ready) { member.readyToRest = body.ready; member.rev += 1; }
      return json(200, { ok: true, teamId: state.teamId, memberId: body.memberId, sessionId: body.sessionId, readyToRest: member.readyToRest, changed: before !== member.readyToRest, memberRevision: member.rev, membershipRevision: member.rev, rosterRevision: state.rosterRevision, leaderEpoch: state.leaderEpoch });
    }
    return json(404, errorBody('unknown_route'));
  };
  let authorityCalls = 0;
  const bridge = createLeaderRestBridge({
    baseUrl: 'http://127.0.0.1:45678/',
    getOwnerToken: () => token,
    fetchImpl,
    getAuthority: async (sessionId) => { authorityCalls += 1; assert.equal(sessionId, LEADER); return auth; },
    resolveBinding: async (sessionId) => bindings.get(sessionId) ?? null,
    isAllowedPreset: async () => true,
    timeoutMs: 500,
    now: () => 1700000000000,
  });
  return { state, bridge, getAuthorityCalls: () => authorityCalls };
}

test('dmt_rest_list: trusted leader reads roster and per-member host readyToRest through owner token + caller header; no mutation; inactive states are explicitly unavailable', async () => {
  const { state, bridge, getAuthorityCalls } = createWorld();
  const result = await bridge.execute('dmt_rest_list', {}, exec());
  assert.equal(result.ok, true);
  assert.equal(getAuthorityCalls(), 1);
  assert.equal(state.calls.length, 3);
  assert.deepEqual(state.calls.map((c) => c.method + ' ' + c.path), [
    'GET /v1/teams/team-a/collaboration',
    'GET /v1/teams/team-a/members/ready-to-rest',
    'GET /v1/teams/team-a/members/ready-to-rest',
  ]);
  for (const call of state.calls) {
    assert.equal(call.headers.authorization, 'Bearer ' + OWNER_SECRET);
    assert.equal(call.headers['x-moss-owner-session-id'], LEADER);
    assert.equal(call.body, undefined);
  }
  assert.deepEqual(state.calls[1].search, { memberId: 'dev-1', sessionId: 'sid-dev1' });
  assert.deepEqual(state.calls[2].search, { memberId: 'dev-2', sessionId: 'sid-dev2' });
  assert.equal(JSON.stringify(result).includes(OWNER_SECRET), false);
  assert.deepEqual(result.data, {
    teamId: 'team-a', rosterRevision: 11, leaderEpoch: 7, checkedAtMs: 1700000000000,
    members: [
      { memberId: 'dev-1', name: 'Dev One', role: 'developer', status: 'active', activeSessionIds: ['sid-dev1'], sessionId: 'sid-dev1', revision: 3, readyToRest: false, readyStatusAvailable: true },
      { memberId: 'dev-2', name: 'Dev Two', role: 'developer', status: 'active', activeSessionIds: ['sid-dev2', 'sid-dev2b'], sessionId: 'sid-dev2', revision: 4, readyToRest: true, readyStatusAvailable: true },
      { memberId: 'rev-1', name: 'Rev One', role: 'reviewer', status: 'active', activeSessionIds: [], sessionId: null, revision: 2, readyToRest: null, readyStatusAvailable: false },
      { memberId: 'dev-old', name: 'Old One', role: 'developer', status: 'archived', activeSessionIds: [], sessionId: null, revision: 5, readyToRest: null, readyStatusAvailable: false },
    ],
  });
});

test('dmt_rest_set/clear: real owner POST uses trusted caller session, desired state and revisions; transitions reflect in list; repeated desired state is idempotent changed:false', async () => {
  const { state, bridge } = createWorld();
  const args = { memberId: 'dev-1', sessionId: 'sid-dev1', expectedRosterRevision: 11, expectedLeaderEpoch: 7 };
  const set1 = await bridge.execute('dmt_rest_set', args, exec());
  assert.equal(set1.ok, true);
  assert.deepEqual(set1.data, { teamId: 'team-a', memberId: 'dev-1', sessionId: 'sid-dev1', action: 'set', readyToRest: true, changed: true, alreadyInDesiredState: false, memberRevision: 4, membershipRevision: 4, rosterRevision: 11, leaderEpoch: 7 });
  const post1 = state.calls.at(-1);
  assert.equal(post1.method, 'POST');
  assert.equal(post1.path, '/v1/teams/team-a/members/ready-to-rest');
  assert.equal(post1.headers['x-moss-owner-session-id'], LEADER);
  assert.equal(post1.headers['content-type'], 'application/json');
  assert.deepEqual(post1.body, { memberId: 'dev-1', sessionId: 'sid-dev1', ready: true, expectedRosterRevision: 11, expectedLeaderEpoch: 7 });
  assert.equal(state.members[0].readyToRest, true);
  const listSet = await bridge.execute('dmt_rest_list', {}, exec());
  assert.equal(listSet.data.members[0].readyToRest, true);
  assert.equal(listSet.data.members[0].revision, 4);
  const set2 = await bridge.execute('dmt_rest_set', args, exec({ callId: 'call-2' }));
  assert.equal(set2.ok, true);
  assert.equal(set2.data.changed, false);
  assert.equal(set2.data.alreadyInDesiredState, true);
  assert.equal(set2.data.memberRevision, 4);
  assert.equal(state.members[0].readyToRest, true);
  const clear1 = await bridge.execute('dmt_rest_clear', args, exec({ callId: 'call-3' }));
  assert.equal(clear1.ok, true);
  assert.equal(clear1.data.action, 'clear');
  assert.equal(clear1.data.readyToRest, false);
  assert.equal(clear1.data.changed, true);
  assert.equal(clear1.data.memberRevision, 5);
  assert.equal(state.calls.at(-1).body.ready, false);
  const clear2 = await bridge.execute('dmt_rest_clear', args, exec({ callId: 'call-4' }));
  assert.equal(clear2.ok, true);
  assert.equal(clear2.data.changed, false);
  assert.equal(clear2.data.readyToRest, false);
  assert.equal(clear2.data.memberRevision, 5);
  const listClear = await bridge.execute('dmt_rest_list', {}, exec({ callId: 'call-5' }));
  assert.equal(listClear.data.members[0].readyToRest, false);
  assert.equal(state.members[0].readyToRest, false);
});

test('dmt_rest_clear on an already-ready member clears the existing Host flag; list sees all members status without inventing a new state', async () => {
  const { state, bridge } = createWorld();
  const result = await bridge.execute('dmt_rest_clear', { memberId: 'dev-2', sessionId: 'sid-dev2', expectedRosterRevision: 11, expectedLeaderEpoch: 7 }, exec());
  assert.equal(result.ok, true);
  assert.equal(result.data.readyToRest, false);
  assert.equal(result.data.changed, true);
  assert.equal(state.members[1].readyToRest, false);
  assert.equal(state.members[1].status, 'active');
  assert.deepEqual(state.members[1].activeSessionIds, ['sid-dev2', 'sid-dev2b']);
});

test('non-leader, missing/unmanaged binding, non-moss preset, stale/wrong authority and unavailable owner credentials are rejected before any Host request', async () => {
  const worlds = [];
  const check = async (setup, code) => {
    const w = createWorld(setup);
    worlds.push(w);
    const result = await w.bridge.execute('dmt_rest_list', {}, exec());
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
    assert.equal(w.state.calls.length, 0);
    assert.equal(JSON.stringify(result).includes(OWNER_SECRET), false);
  };
  await check({ auth: authority({ role: 'member' }) }, 'forbidden');
  await check({ auth: authority({ authorizable: false, code: 'authority_stale' }) }, 'authority_stale');
  await check({ auth: authority({ leaderSessionId: 'session-other' }) }, 'authority_stale');
  await check({ auth: authority({ leaderEpoch: -1 }) }, 'authority_stale');
  await check({ auth: authority({ leaderMode: 'invalid' }) }, 'authority_stale');
  await check({ auth: authority({ teamId: 'team-b' }) }, 'authority_unknown');
  await check({ auth: authority({ sessionId: 'session-other' }) }, 'authority_unknown');
  await check({ token: '' }, 'authority_unavailable');
  await check({ auth: null }, 'authority_unknown');
  const member = createWorld({ auth: authority({ role: 'member' }), bindings: new Map([[LEADER, { managed: true, teamId: 'team-a', role: 'member' }]]) });
  const denied = await member.bridge.execute('dmt_rest_list', {}, exec());
  assert.equal(denied.error.code, 'forbidden');
  assert.equal(member.state.calls.length, 0);
  const missing = createWorld({ bindings: new Map() });
  assert.equal((await missing.bridge.execute('dmt_rest_list', {}, exec())).error.code, 'authority_unknown');
  assert.equal(missing.state.calls.length, 0);
  const missingAgent = createWorld();
  assert.equal((await missingAgent.bridge.execute('dmt_rest_list', {}, exec({ agent: {} }))).error.code, 'authority_unknown');
  assert.equal(missingAgent.state.calls.length, 0);
  const standard = createLeaderRestBridge({ resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }), getAuthority: async () => authority(), getOwnerToken: () => OWNER_SECRET, isAllowedPreset: () => false, fetchImpl: async () => { throw new Error('must not fetch'); } });
  assert.equal((await standard.execute('dmt_rest_list', {}, exec())).error.code, 'forbidden');
  const throwing = createLeaderRestBridge({ resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }), getAuthority: async () => { throw new Error('down'); }, getOwnerToken: () => OWNER_SECRET, fetchImpl: async () => { throw new Error('must not fetch'); } });
  const down = await throwing.execute('dmt_rest_list', {}, exec());
  assert.equal(down.error.code, 'authority_unavailable');
  assert.equal(down.error.retryable, true);
});

test('argument validation is strict for reads and writes and rejects identity/team injection before authority or network access', async () => {
  const { state, bridge, getAuthorityCalls } = createWorld();
  const base = { memberId: 'dev-1', sessionId: 'sid-dev1', expectedRosterRevision: 11, expectedLeaderEpoch: 7 };
  const bad = [
    ['dmt_rest_list', { teamId: 'team-b' }, '不接受参数'],
    ['dmt_rest_list', [], 'arguments'],
    ['dmt_rest_set', { ...base, teamId: 'team-b' }, '未知参数'],
    ['dmt_rest_set', { ...base, callerSessionId: 'session-other' }, '未知参数'],
    ['dmt_rest_set', { ...base, ready: 'yes' }, '未知参数'],
    ['dmt_rest_set', { ...base, memberId: '' }, 'memberId'],
    ['dmt_rest_set', { ...base, memberId: ' dev-1' }, 'memberId'],
    ['dmt_rest_set', { ...base, memberId: 'x'.repeat(129) }, 'memberId'],
    ['dmt_rest_set', { ...base, sessionId: '../etc' }, 'sessionId'],
    ['dmt_rest_set', { ...base, sessionId: 'sid dev1' }, 'sessionId'],
    ['dmt_rest_set', { ...base, sessionId: 's'.repeat(129) }, 'sessionId'],
    ['dmt_rest_set', { ...base, expectedRosterRevision: -1 }, 'expectedRosterRevision'],
    ['dmt_rest_set', { ...base, expectedRosterRevision: 1.5 }, 'expectedRosterRevision'],
    ['dmt_rest_set', { ...base, expectedRosterRevision: '11' }, 'expectedRosterRevision'],
    ['dmt_rest_set', { ...base, expectedLeaderEpoch: Number.MAX_SAFE_INTEGER + 1 }, 'expectedLeaderEpoch'],
    ['dmt_rest_clear', { memberId: 'dev-1' }, 'sessionId'],
    ['dmt_rest_clear', [], 'arguments'],
  ];
  for (const [name, args, fragment] of bad) {
    const result = await bridge.execute(name, args, exec());
    assert.equal(result.ok, false, name + ' ' + JSON.stringify(args));
    assert.equal(result.error.code, 'invalid_params');
    assert.equal(result.error.message.includes(fragment), true, name + ' ' + JSON.stringify(args) + ' expected fragment ' + fragment + ' got ' + result.error.message);
  }
  assert.equal(getAuthorityCalls(), 0);
  assert.equal(state.calls.length, 0);
});

test('stale expectedLeaderEpoch and stale expectedRosterRevision conflict without changing the member; backend epoch races also fail closed', async () => {
  const { state, bridge } = createWorld();
  const base = { memberId: 'dev-1', sessionId: 'sid-dev1', expectedRosterRevision: 11, expectedLeaderEpoch: 7 };
  const staleEpoch = await bridge.execute('dmt_rest_set', { ...base, expectedLeaderEpoch: 6 }, exec());
  assert.equal(staleEpoch.ok, false);
  assert.equal(staleEpoch.error.code, 'leader_epoch_conflict');
  assert.equal(staleEpoch.error.source, 'conflict');
  assert.equal(state.calls.length, 0);
  const staleRoster = await bridge.execute('dmt_rest_set', { ...base, expectedRosterRevision: 10 }, exec());
  assert.equal(staleRoster.error.code, 'roster_revision_conflict');
  assert.equal(staleRoster.error.retryable, false);
  assert.equal(state.members[0].readyToRest, false);
  assert.equal(state.members[0].rev, 3);
  const raced = createWorld({ auth: authority({ leaderEpoch: 7 }) });
  raced.state.leaderEpoch = 8;
  const epochRace = await raced.bridge.execute('dmt_rest_set', base, exec());
  assert.equal(epochRace.ok, false);
  assert.equal(epochRace.error.code, 'leader_epoch_conflict');
  assert.equal(raced.state.members[0].readyToRest, false);
});

test('member/session/archived/cross-team errors from authoritative Host are surfaced and never claim success', async () => {
  const { state, bridge } = createWorld();
  const base = { memberId: 'dev-1', sessionId: 'sid-dev1', expectedRosterRevision: 11, expectedLeaderEpoch: 7 };
  for (const [name, args, code, source] of [
    ['dmt_rest_set', { ...base, sessionId: 'sid-dev2' }, 'member_session_mismatch', 'conflict'],
    ['dmt_rest_clear', { ...base, sessionId: 'sid-dev2' }, 'member_session_mismatch', 'conflict'],
    ['dmt_rest_set', { ...base, memberId: 'ghost', sessionId: 'sid-ghost' }, 'member_not_found', 'not_found'],
    ['dmt_rest_set', { ...base, memberId: 'dev-old', sessionId: 'sid-old' }, 'member_session_mismatch', 'conflict'],
    ['dmt_rest_set', { ...base, sessionId: 'sid-rev1' }, 'member_session_mismatch', 'conflict'],
  ]) {
    const before = JSON.stringify(state.members);
    const result = await bridge.execute(name, args, exec());
    assert.equal(result.ok, false);
    assert.equal(result.data, null);
    assert.equal(result.error.code, code);
    assert.equal(result.error.source, source);
    assert.equal(JSON.stringify(state.members), before);
  }
  assert.equal(state.members[0].readyToRest, false);
  const archived = createWorld();
  archived.state.members[0].status = 'archived';
  archived.state.members[0].activeSessionIds = ['sid-dev1'];
  const archivedResult = await archived.bridge.execute('dmt_rest_set', base, exec());
  assert.equal(archivedResult.ok, false);
  assert.equal(archivedResult.error.code, 'member_archived');
  assert.equal(archivedResult.error.source, 'conflict');
  assert.equal(archived.state.members[0].readyToRest, false);
  const cross = createWorld({ bindings: new Map([[LEADER, { managed: true, teamId: 'team-b', role: 'leader' }]]) });
  const crossResult = await cross.bridge.execute('dmt_rest_set', base, exec());
  assert.equal(crossResult.error.code, 'authority_unknown');
  assert.equal(cross.state.calls.length, 0);
});

test('backend leader revocation, unavailable service, malformed success and network/timeout failures are fail-closed with no token disclosure', async () => {
  const { state, bridge } = createWorld();
  const args = { memberId: 'dev-1', sessionId: 'sid-dev1', expectedRosterRevision: 11, expectedLeaderEpoch: 7 };
  state.leaderSessionId = 'session-new-leader';
  const listRevoked = await bridge.execute('dmt_rest_list', {}, exec());
  assert.equal(listRevoked.ok, false);
  assert.equal(listRevoked.error.code, 'forbidden');
  assert.equal(JSON.stringify(listRevoked).includes(OWNER_SECRET), false);
  state.leaderSessionId = LEADER;

  for (const [label, override, code, retryable, source] of [
    ['503', async () => json(503, errorBody('authority_unavailable', true)), 'authority_unavailable', true, 'authority'],
    ['forbidden', async () => json(403, errorBody('forbidden')), 'forbidden', false, 'authority'],
    ['invalid success', async () => json(200, { ok: true, readyToRest: false, changed: true, memberRevision: 4, rosterRevision: 11, leaderEpoch: 7 }), 'rest_invalid_response', false, 'fail_closed'],
    ['missing changed', async () => json(200, { ok: true, readyToRest: true, memberRevision: 4, rosterRevision: 11, leaderEpoch: 7 }), 'rest_invalid_response', false, 'fail_closed'],
    ['wrong revision', async () => json(200, { ok: true, readyToRest: true, changed: true, memberRevision: 4, rosterRevision: 12, leaderEpoch: 7 }), 'rest_invalid_response', false, 'fail_closed'],
    ['bad json', async () => json(200, '{bad'), 'rest_invalid_response', false, 'fail_closed'],
    ['network', async () => { throw new Error('ECONNRESET token=' + OWNER_SECRET); }, 'authority_unavailable', true, 'authority'],
  ]) {
    const world = createWorld({ fetchOverride: override });
    const result = await world.bridge.execute('dmt_rest_set', args, exec());
    assert.equal(result.ok, false, label);
    assert.equal(result.data, null, label);
    assert.equal(result.error.code, code, label);
    assert.equal(result.error.retryable, retryable, label);
    assert.equal(result.error.source, source, label);
    assert.equal(JSON.stringify(result).includes(OWNER_SECRET), false, label);
    assert.equal(world.state.members[0].readyToRest, false, label);
  }

  const slow = createLeaderRestBridge({ baseUrl: 'http://127.0.0.1:9', getOwnerToken: () => OWNER_SECRET, getAuthority: async () => authority(), resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }), timeoutMs: 20, fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); }) });
  const timedOut = await slow.execute('dmt_rest_list', {}, exec());
  assert.equal(timedOut.error.code, 'authority_unavailable');
  assert.equal(timedOut.error.retryable, true);
  const controller = new AbortController();
  controller.abort();
  const cancelled = await bridge.execute('dmt_rest_list', {}, exec({ signal: controller.signal }));
  assert.equal(cancelled.error.code, 'cancelled');
});

test('list rejects malformed roster/state responses and roster or epoch changes during per-member reads instead of returning partial or fabricated status', async () => {
  for (const [label, override, code] of [
    ['roster missing', async () => json(200, { leader: { bound: true, leaderEpoch: 7 } }), 'rest_invalid_response'],
    ['unbound team', async () => json(200, { rosterRevision: 11, leader: { bound: false, leaderEpoch: 7 }, currentSession: LEADER, members: [] }), 'team_unbound'],
    ['wrong session', async () => json(200, { rosterRevision: 11, leader: { bound: true, leaderEpoch: 7 }, currentSession: 'session-other', members: [] }), 'authority_unknown'],
    ['stale authority epoch', async () => json(200, { rosterRevision: 11, leader: { bound: true, leaderEpoch: 6 }, currentSession: LEADER, members: [] }), 'authority_stale'],
    ['roster moved', async ({ method, parsed }) => { if (method === 'GET' && parsed.pathname.endsWith('/members/ready-to-rest')) return json(200, { ok: true, memberId: 'dev-1', sessionId: 'sid-dev1', readyToRest: false, memberRevision: 3, rosterRevision: 12, leaderEpoch: 7 }); }, 'roster_revision_conflict'],
    ['epoch moved', async ({ method, parsed }) => { if (method === 'GET' && parsed.pathname.endsWith('/members/ready-to-rest')) return json(200, { ok: true, memberId: 'dev-1', sessionId: 'sid-dev1', readyToRest: false, memberRevision: 3, rosterRevision: 11, leaderEpoch: 8 }); }, 'leader_epoch_conflict'],
    ['bad member state', async ({ method, parsed }) => { if (method === 'GET' && parsed.pathname.endsWith('/members/ready-to-rest')) return json(200, { ok: true, memberId: 'dev-2', sessionId: 'sid-dev1', readyToRest: 'false', memberRevision: 3, rosterRevision: 11, leaderEpoch: 7 }); }, 'rest_invalid_response'],
    ['state session mismatch', async ({ method, parsed }) => { if (method === 'GET' && parsed.pathname.endsWith('/members/ready-to-rest')) return json(409, errorBody('member_session_mismatch')); }, 'member_session_mismatch'],
  ]) {
    const world = createWorld({ fetchOverride: override });
    const result = await world.bridge.execute('dmt_rest_list', {}, exec());
    assert.equal(result.ok, false, label);
    assert.equal(result.data, null, label);
    assert.equal(result.error.code, code, label);
  }
});

test('leader tool definitions have explicit schemas, are strictly leader-only scoped, and register/execute through the host executor', async () => {
  assert.deepEqual([...LEADER_REST_TOOL_NAMES], ['dmt_rest_list', 'dmt_rest_set', 'dmt_rest_clear']);
  const registered = [];
  const calls = [];
  const definitions = createLeaderRestToolDefinitions({ register: (def) => registered.push(def), executeTool: async (name, args, execArg) => { calls.push({ name, args, execArg }); return { ok: true, data: {} }; } });
  assert.equal(definitions.length, 3);
  assert.deepEqual(registered.map((d) => d.name), [...LEADER_REST_TOOL_NAMES]);
  assert.deepEqual(definitions[0].parameters, { type: 'object', properties: {}, additionalProperties: false });
  for (const def of definitions) {
    assert.equal(def.description.includes('仅受管团队当前 leader 可用'), true);
    assert.equal(def.output.render({}, { ok: true })[0].text, '{"ok":true}');
    assert.equal(def.parameters.type, 'object');
    assert.equal(def.parameters.additionalProperties, false);
  }
  for (const def of definitions.slice(1)) {
    assert.deepEqual(def.parameters.required, ['memberId', 'sessionId', 'expectedRosterRevision', 'expectedLeaderEpoch']);
    assert.equal(def.parameters.properties.expectedRosterRevision.minimum, 0);
    assert.equal(def.parameters.properties.expectedLeaderEpoch.minimum, 0);
    assert.equal(Object.keys(def.parameters.properties).length, 4);
  }
  const context = exec();
  await definitions[1].execute({ memberId: 'dev-1' }, context);
  assert.equal(calls[0].name, 'dmt_rest_set');
  assert.deepEqual(calls[0].args, { memberId: 'dev-1' });
  assert.equal(calls[0].execArg, context);
  assert.equal(await createWorld().bridge.execute('dmt_list', {}, context), null);
});
