import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSessionResetCompat, RESET_FIRST_MESSAGE, RESET_CONFIRM, resetTitleOf, deleteSessionDirs, isSessionIdShape } from '../adapter/session-reset-compat.js';
import { createLegacyUiBffPlugin } from '../adapter/legacy-ui-bff.js';

const OLD = 'session-11111111-2222-3333-4444-555555555555';
const NEW = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CHILD = 'session-22222222-2222-3333-4444-555555555555';
const GRANDCHILD = 'session-33333333-2222-3333-4444-555555555555';
const KEEP = 'session-44444444-2222-3333-4444-555555555555';
const OTHER = 'session-99999999-2222-3333-4444-555555555555';
const OWNER_TOKEN = 'owner-reset-token';

function makeWorld(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m303-'));
  const dshHome = path.join(root, 'dsh-home');
  const sessionsRoot = path.join(dshHome, 'sessions');
  const archivedRoot = path.join(dshHome, 'sessions-archived');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(path.join(sessionsRoot, 'slug'), { recursive: true });
  fs.mkdirSync(archivedRoot, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const dirOf = (id) => path.join(sessionsRoot, 'slug', id);
  for (const id of [OLD, CHILD, GRANDCHILD, KEEP, OTHER]) {
    fs.mkdirSync(dirOf(id), { recursive: true });
    fs.writeFileSync(path.join(dirOf(id), 'session.v4.jsonl.zstd'), 'x');
  }

  const state = {
    archived: [],
    archivedCalls: [],
    created: [],
    renamed: [],
    prompts: [],
    detached: [],
    host: [],
    rebound: [],
    syncCalls: [],
    fail: {},
    migratedTeamId: options.migratedTeamId ?? null,
    summaries: [
      { sessionId: OLD, cwd: workspaceRoot, updatedAt: 5 },
      { sessionId: CHILD, parentSessionId: OLD, origin: 'subagent', cwd: workspaceRoot, projections: { values: { title: 'developer-1' } } },
      { sessionId: GRANDCHILD, parentSessionId: CHILD, origin: 'subagent', cwd: workspaceRoot },
      { sessionId: KEEP, parentSessionId: OLD, origin: 'subagent', cwd: workspaceRoot, projections: { values: { title: 'analyst-1' } } },
      { sessionId: OTHER, cwd: workspaceRoot },
    ],
    projections: {
      [OLD]: { agentPreset: 'moss-team', title: '我的会话' },
      [OTHER]: { agentPreset: 'standard' },
    },
  };
  const workspace = {
    id: 'ws-1', sessionIds: [OLD, CHILD, GRANDCHILD, KEEP],
    async detachSession(id) { state.detached.push(id); workspace.sessionIds = workspace.sessionIds.filter((item) => item !== id); },
  };
  const registry = {
    archivedSessionIds: state.archived,
    list: () => [workspace],
    get: (id) => (id === 'ws-1' ? workspace : undefined),
    resolveBySession: (id) => (workspace.sessionIds.includes(id) ? workspace : undefined),
    resolveByPath: async () => workspace,
    async archiveSession(id, opts) {
      state.archivedCalls.push({ id, opts });
      if (state.fail.archive) throw new Error('archive boom');
      if (!state.archived.includes(id)) state.archived.push(id);
    },
  };
  const controller = {
    async list() { return state.summaries.map((row) => ({ ...row })); },
    async projections({ sessionId }) { return { values: state.projections[sessionId] ?? null }; },
    async create(request) {
      state.created.push(request);
      if (state.fail.create) throw new Error('create boom');
      state.summaries.push({ sessionId: NEW, cwd: workspaceRoot, updatedAt: 9 });
      state.projections[NEW] = { agentPreset: request.agentPreset, title: '我的会话' };
      workspace.sessionIds.push(NEW);
      return { sessionId: NEW, agentPreset: request.agentPreset };
    },
    async rename(request) {
      state.renamed.push(request);
      if (state.fail.rename) throw new Error('rename boom');
      return { title: request.title, seq: 1 };
    },
    async prompt(request, signal) {
      state.prompts.push({ request, signal: Boolean(signal) });
      if (state.fail.prompt) throw new Error('prompt boom');
      return { accepted: true };
    },
  };
  const bindings = new Map(options.unboundOld ? [] : [[OLD, { managed: true, teamId: 'team-a', role: 'leader', workspaceRoot }]]);
  const fakeFetch = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    const headers = init.headers || {};
    const body = init.body ? JSON.parse(String(init.body)) : null;
    state.host.push({ url: target, method, headers, body });
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'GET' && target.endsWith('/v1/teams/team-a/settings/runtime')) return json({ leaderEpoch: 7, status: 'ok' });
    if (method === 'GET' && target.endsWith('/v1/teams/team-a/collaboration')) return json({ ok: true, members: [{ memberId: 'developer-1', activeSessionIds: [CHILD] }] });
    if (method === 'POST' && target.endsWith('/v1/workspace-teams/leader-takeover')) {
      if (state.fail.takeover) return json({ error: { code: 'leader_changed', message: 'team leader is no longer the expected session; takeover refused' } }, 409);
      const to = headers['x-moss-owner-session-id'];
      if (to !== NEW && to !== OLD) return json({ error: { code: 'bad_owner', message: 'unexpected owner header' } }, 400);
      if (to === NEW) { bindings.delete(OLD); bindings.delete(NEW); bindings.set(NEW, { managed: true, teamId: 'team-a', role: 'leader', workspaceRoot }); }
      else { bindings.delete(NEW); bindings.delete(OLD); bindings.set(OLD, { managed: true, teamId: 'team-a', role: 'leader', workspaceRoot }); }
      const teamId = to === NEW && state.migratedTeamId ? state.migratedTeamId : 'team-a';
      return json({ ok: true, teamId, leaderSessionId: to, leaderEpoch: to === NEW ? 8 : 9, alreadyLeader: false });
    }
    return json({ error: { code: 'not_found', message: 'not found' } }, 404);
  };
  const compat = createSessionResetCompat({
    ctx: {
      get(name) { if (name === 'sessionController') return controller; if (name === 'workspaceRegistry') return registry; return undefined; },
      sessionController: controller, workspaceRegistry: registry,
    },
    config: options.workspaceTeamService ? { workspaceTeamService: options.workspaceTeamService } : {},
    resolveBinding: async (sid) => bindings.get(sid) ?? null, fetchImpl: fakeFetch, baseUrl: 'http://127.0.0.1:39410', ownerToken: OWNER_TOKEN,
    dshHome, sessionsRoot, archivedSessionsRoot: archivedRoot, now: () => Date.UTC(2026, 11, 28, 12, 0, 0),
    onLeaderRebound: async (payload) => { state.rebound.push(payload); },
    onMembersSync: typeof options.onMembersSync === 'function' ? async (payload) => { state.syncCalls.push(payload); return options.onMembersSync(payload); } : undefined,
  });
  return { root, dshHome, sessionsRoot, archivedRoot, workspaceRoot, state, registry, controller, workspace, bindings, compat, fakeFetch };
}

test('m303 reset compat: session id shape, title fallback, and session directory deletion stay scoped to the dsh home', () => {
  assert.equal(isSessionIdShape(OLD), true);
  assert.equal(isSessionIdShape('session-' + OLD.slice('session-'.length)), true);
  assert.equal(isSessionIdShape('sess-leader'), false);
  assert.equal(isSessionIdShape('../escape'), false);
  assert.equal(resetTitleOf('  我的会话  '), '我的会话');
  assert.match(resetTitleOf(''), /^重置-\d{8}-\d{4}$/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m303-dirs-'));
  const sessionsRoot = path.join(root, 'sessions');
  fs.mkdirSync(path.join(sessionsRoot, 'slug', OLD), { recursive: true });
  fs.writeFileSync(path.join(sessionsRoot, 'slug', OLD, 'session.v4.jsonl.zstd'), 'x');
  const out = deleteSessionDirs(OLD, { dshHome: root, sessionsRoot, archivedSessionsRoot: path.join(root, 'sessions-archived') });
  assert.equal(out.ok, true);
  assert.equal(fs.existsSync(path.join(sessionsRoot, 'slug', OLD)), false);
  const refused = deleteSessionDirs('../../etc', { dshHome: root, sessionsRoot, archivedSessionsRoot: path.join(root, 'sessions-archived') });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'delete-failed');
});

test('m303 reset compat: state probe answers for the leader, explains disabled rows for member/unbound/archived, and validates the id', async () => {
  const w = makeWorld();
  const leader = await w.compat.stateOf(OLD);
  assert.equal(leader.ok, true);
  assert.equal(leader.hasPreset, true);
  assert.equal(leader.agentPreset, 'moss-team');
  assert.equal(leader.archived, false);
  assert.equal(leader.role, 'leader');
  assert.equal(leader.teamId, 'team-a');
  assert.equal(leader.cwd, w.workspaceRoot);

  const other = await w.compat.stateOf(OTHER);
  assert.equal(other.ok, true);
  assert.equal(other.hasPreset, false);
  assert.match(other.reason, /团队模式/);
  const child = await w.compat.stateOf(CHILD);
  assert.equal(child.hasPreset, false);
  const missing = await w.compat.stateOf('bad id!');
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'invalid-input');

  w.state.archived.push(OLD);
  const archived = await w.compat.stateOf(OLD);
  assert.equal(archived.ok, true);
  assert.equal(archived.archived, true);
  assert.equal(archived.hasPreset, false);
  assert.equal(w.state.host.length, 0, 'state probe must not touch Host');
});

test('m303 reset compat: an unbound moss-team session inherits the workspace panel when the recorded leader is stale, but not when it is active', async () => {
  const STALE = 'session-77777777-2222-3333-4444-555555555555';
  const pending = (leaderSessionId) => ({
    async resolveForSession() {
      const error = new Error('workspace already has a team owned by another session; explicit claim is required');
      error.code = 'pending_claim';
      error.pendingClaim = { workspaceRoot: 'unused', mode: 'legacy', candidates: [{ teamId: 'team-a', leaderSessionId, legacy: true }] };
      throw error;
    },
  });

  const stale = makeWorld({ unboundOld: true, workspaceTeamService: pending(STALE) });
  const preview = await stale.compat.preview({ sessionId: OLD });
  assert.equal(preview.ok, true);
  assert.match(preview.message, /新会话会接手该面板/);
  assert.equal(stale.state.host.length, 0);
  const out = await stale.compat.execute({ sessionId: OLD, confirm: RESET_CONFIRM });
  assert.equal(out.ok, true, JSON.stringify(out.error ?? out));
  assert.equal(out.leaderRebound.ok, true);
  assert.equal(out.leaderRebound.inherited, true);
  assert.equal(out.leaderRebound.teamId, 'team-a');
  const takeover = stale.state.host.find((call) => call.url.endsWith('/v1/workspace-teams/leader-takeover'));
  assert.equal(takeover.body.fromSessionId, STALE);
  assert.equal(takeover.body.teamId, 'team-a');
  assert.equal(takeover.headers['x-moss-owner-session-id'], NEW);
  assert.equal(stale.state.rebound[0].fromSessionId, STALE);
  assert.equal(stale.state.rebound[0].toSessionId, NEW);

  const active = makeWorld({ unboundOld: true, workspaceTeamService: pending(OTHER) });
  const activePreview = await active.compat.preview({ sessionId: OLD });
  assert.equal(activePreview.ok, true);
  assert.match(activePreview.message, /重置不做 leader 交接/);
  const activeOut = await active.compat.execute({ sessionId: OLD, confirm: RESET_CONFIRM });
  assert.equal(activeOut.ok, true, JSON.stringify(activeOut.error ?? activeOut));
  assert.equal(activeOut.leaderRebound.skipped, true);
  assert.equal(active.state.host.some((call) => call.url.endsWith('/v1/workspace-teams/leader-takeover')), false);
});

test('m303 reset compat: preview lists lineage and roster sub-agent sessions as planned, honours keepSessions, and uses the requested title', async () => {
  const w = makeWorld();
  const preview = await w.compat.preview({ sessionId: OLD, title: '  接手：我的会话  ', keepSessions: [KEEP] });
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.title, '接手：我的会话');
  assert.equal(preview.target.agentPreset, 'moss-team');
  assert.equal(preview.target.titleSource, 'request');
  assert.deepEqual(preview.planned.map((row) => row.sessionId), [CHILD, GRANDCHILD]);
  assert.equal(preview.planned.find((row) => row.sessionId === CHILD).title, 'developer-1');
  assert.equal(preview.planned.every((row) => row.reason === 'lineage' || row.reason === 'roster+lineage'), true);
  assert.deepEqual(preview.kept.map((row) => row.sessionId), [KEEP]);
  assert.equal(preview.newSessionId, null);
  assert.equal(preview.membersNeedRespawn, true);
  assert.equal(w.state.created.length, 0);
  assert.equal(w.state.archivedCalls.length, 0);
  assert.equal(w.state.prompts.length, 0);
  assert.equal(fs.existsSync(path.join(w.workspaceRoot, '.moss-team')), false);

  const stamp = await w.compat.preview({ sessionId: OLD });
  assert.equal(stamp.title, resetTitleOf('', Date.UTC(2026, 11, 28, 12, 0, 0)));
  assert.equal(stamp.target.titleSource, 'fallback-stamp');

  const notLeader = await w.compat.preview({ sessionId: OTHER });
  assert.equal(notLeader.ok, false);
  assert.equal(notLeader.error.code, 'team-mode-only');
});

test('m303 reset compat: execute archives the old leader, creates and names the replacement, delivers the first message, rebinds leader and deletes sub-agent sessions', async () => {
  const w = makeWorld();
  const missingConfirm = await w.compat.execute({ sessionId: OLD, title: '我的会话' });
  assert.equal(missingConfirm.ok, false);
  assert.equal(missingConfirm.error.code, 'confirm-required');
  assert.equal(w.state.created.length, 0);

  const result = await w.compat.execute({ sessionId: OLD, confirm: RESET_CONFIRM, title: '我的会话', keepSessions: [KEEP] });
  assert.equal(result.ok, true, JSON.stringify(result.error ?? {}));
  assert.equal(result.newSessionId, NEW);
  assert.equal(result.title, '我的会话');
  assert.equal(result.agentPreset, 'moss-team');
  assert.equal(result.delivered, true);

  assert.deepEqual(w.state.created, [{ workspaceId: 'ws-1', agentPreset: 'moss-team' }]);
  assert.deepEqual(w.state.renamed, [{ sessionId: NEW, title: '我的会话' }]);
  assert.equal(w.state.prompts.length, 1);
  assert.equal(w.state.prompts[0].request.sessionId, NEW);
  assert.equal(w.state.prompts[0].request.mode, 'queue');
  assert.equal(w.state.prompts[0].request.content[0].text, RESET_FIRST_MESSAGE);
  assert.equal(w.state.prompts[0].signal, true);

  const takeover = w.state.host.find((call) => call.url.endsWith('/v1/workspace-teams/leader-takeover'));
  assert.equal(Boolean(takeover), true);
  assert.equal(takeover.headers['x-moss-owner-session-id'], NEW);
  assert.equal(takeover.headers.authorization, 'Bearer ' + OWNER_TOKEN);
  assert.equal(takeover.body.workspaceRoot, w.workspaceRoot);
  assert.equal(takeover.body.fromSessionId, OLD);
  assert.equal(takeover.body.expectedLeaderEpoch, 7);
  assert.equal(takeover.body.reason, 'session-reset');
  assert.equal(takeover.body.teamId, 'team-a');
  assert.equal(w.state.rebound.length, 1);
  assert.equal(w.state.rebound[0].toSessionId, NEW);
  assert.equal(w.state.rebound[0].newTeamId, 'team-a');

  assert.deepEqual(w.state.archivedCalls, [{ id: OLD, opts: { stopActivity: true } }]);
  assert.equal(result.archivedOld.ok, true);
  assert.deepEqual(result.deleted.map((row) => row.sessionId), [CHILD, GRANDCHILD]);
  assert.equal(fs.existsSync(path.join(w.sessionsRoot, 'slug', CHILD)), false);
  assert.equal(fs.existsSync(path.join(w.sessionsRoot, 'slug', GRANDCHILD)), false);
  assert.equal(fs.existsSync(path.join(w.sessionsRoot, 'slug', OLD)), true, 'old session directory is archived not deleted');
  assert.equal(fs.existsSync(path.join(w.sessionsRoot, 'slug', KEEP)), true);
  assert.equal(fs.existsSync(path.join(w.sessionsRoot, 'slug', OTHER)), true);
  assert.deepEqual(result.failed, []);
  assert.equal(result.steps.every((step) => step.ok === true), true, JSON.stringify(result.steps));
  const stepIndex = (name) => result.steps.findIndex((step) => step.name === name);
  assert.equal(stepIndex('rebind-leader') < stepIndex('prompt'), true, 'leader rebind and tool sync happen before the first reset prompt is delivered');
  assert.equal(typeof result.manifest, 'string');
  const manifest = JSON.parse(fs.readFileSync(result.manifest, 'utf8'));
  assert.equal(manifest.tool, 'session_reset');
  assert.equal(manifest.archivedSession.sessionId, OLD);
  assert.equal(manifest.firstMessage, RESET_FIRST_MESSAGE);
  assert.deepEqual(manifest.sessions.map((row) => row.sessionId), [CHILD, GRANDCHILD]);
  assert.match(result.message, /已归档/);
  assert.match(result.message, /接任本工作区 team leader/);

  const after = await w.compat.stateOf(NEW);
  assert.equal(after.hasPreset, true);
  assert.equal(after.role, 'leader');
});

test('m303 reset compat: host session-team migration result switches the rebound target to the new session team and passes the requested team id', async () => {
  const w = makeWorld({ migratedTeamId: NEW, onMembersSync: async () => ({ ok: true }) });
  const result = await w.compat.execute({ sessionId: OLD, confirm: RESET_CONFIRM, title: 't' });
  assert.equal(result.ok, true, JSON.stringify(result.error ?? {}));
  const takeover = w.state.host.find((call) => call.url.endsWith('/v1/workspace-teams/leader-takeover'));
  assert.equal(takeover.body.teamId, 'team-a');
  assert.equal(w.state.rebound.length, 1);
  assert.equal(w.state.rebound[0].teamId, 'team-a');
  assert.equal(w.state.rebound[0].newTeamId, NEW);
  assert.equal(result.leaderRebound.teamId, NEW);
  assert.equal(w.state.syncCalls.length, 1);
  assert.equal(w.state.syncCalls[0].teamId, NEW);
});

test('m303 reset compat: create failure aborts before anything else and archive failure is reported without rollback', async () => {
  const createFail = makeWorld();
  createFail.state.fail.create = true;
  const failed = await createFail.compat.execute({ sessionId: OLD, confirm: RESET_CONFIRM, title: 't' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'create-failed');
  assert.equal(createFail.state.archivedCalls.length, 0);
  assert.equal(createFail.state.renamed.length, 0);
  assert.equal(createFail.state.prompts.length, 0);
  assert.equal(createFail.state.rebound.length, 0);
  assert.equal(createFail.state.host.filter((call) => call.url.endsWith('/leader-takeover')).length, 0);

  const archiveFail = makeWorld();
  archiveFail.state.fail.archive = true;
  const partial = await archiveFail.compat.execute({ sessionId: OLD, confirm: RESET_CONFIRM, title: 't' });
  assert.equal(partial.ok, true);
  assert.equal(partial.archivedOld.ok, false);
  assert.equal(partial.archivedOld.code, 'archive-failed');
  assert.equal(partial.steps.find((step) => step.name === 'archive-old').ok, false);
  assert.equal(partial.newSessionId, NEW);
  assert.equal(archiveFail.state.rebound.length, 1, 'leader stays rebound to the new session even when archive fails');
  assert.equal(fs.existsSync(path.join(archiveFail.sessionsRoot, 'slug', CHILD)), false);
});

test('m338 reset compat: onMembersSync runs after prompt and before archive with goneSessionIds, and preview never calls it', async () => {
  const order = [];
  const w = makeWorld({
    onMembersSync: async (payload) => {
      order.push({ kind: 'sync', payload });
      return { ok: true, unbound: [{ memberId: 'developer-1', sessionId: CHILD }], bound: [] };
    },
  });
  const preview = await w.compat.preview({ sessionId: OLD, title: 't' });
  assert.equal(preview.ok, true);
  assert.equal(w.state.syncCalls.length, 0);
  const result = await w.compat.execute({ sessionId: OLD, confirm: RESET_CONFIRM, title: 't', keepSessions: [KEEP] });
  assert.equal(result.ok, true, JSON.stringify(result.error ?? {}));
  assert.equal(w.state.syncCalls.length, 1);
  assert.deepEqual(w.state.syncCalls[0], {
    teamId: 'team-a',
    workspaceRoot: w.workspaceRoot,
    fromSessionId: OLD,
    toSessionId: NEW,
    goneSessionIds: [CHILD, GRANDCHILD],
    reason: 'session-reset',
  });
  const stepIndex = (name) => result.steps.findIndex((step) => step.name === name);
  assert.equal(stepIndex('rebind-leader') < stepIndex('prompt'), true);
  assert.equal(stepIndex('prompt') < stepIndex('sync-members'), true);
  assert.equal(stepIndex('sync-members') < stepIndex('archive-old'), true);
  const syncStep = result.steps[stepIndex('sync-members')];
  assert.equal(syncStep.ok, true);
  assert.equal(syncStep.result.ok, true);
  assert.equal(result.steps.every((step) => step.ok === true), true, JSON.stringify(result.steps));
});

test('m338 reset compat: member sync failure or throw never blocks reset or archives', async () => {
  for (const [label, handler, expectedCode] of [
    ['throws', async () => { throw new Error('sync boom'); }, 'member-sync-failed'],
    ['ok-false', async () => ({ ok: false, forbidden: true, error: { code: 'member_sync_forbidden', message: 'not leader' } }), 'member_sync_forbidden'],
  ]) {
    const w = makeWorld({ onMembersSync: handler });
    const result = await w.compat.execute({ sessionId: OLD, confirm: RESET_CONFIRM, title: 't' });
    assert.equal(result.ok, true, label);
    assert.equal(result.archivedOld.ok, true, label);
    assert.equal(fs.existsSync(path.join(w.sessionsRoot, 'slug', CHILD)), false, label);
    const step = result.steps.find((item) => item.name === 'sync-members');
    assert.equal(Boolean(step), true, label);
    assert.equal(step.ok, false, label);
    assert.equal(step.code, expectedCode, label);
  }
});

test('m338 reset compat: prompt failure rollback happens before member sync, so no member is unbound', async () => {
  const w = makeWorld({ onMembersSync: async () => ({ ok: true }) });
  w.state.fail.prompt = true;
  const out = await w.compat.execute({ sessionId: OLD, confirm: RESET_CONFIRM, title: 't' });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'prompt-failed');
  assert.equal(w.state.syncCalls.length, 0);
  assert.equal(out.steps.some((step) => step.name === 'sync-members'), false);
  assert.equal(out.steps.find((step) => step.name === 'rebind-rollback')?.ok, true);
});

test('m303 reset compat: rename, prompt and leader takeover failures roll the replacement session back and leave the old leader untouched', async () => {
  for (const [name, failKey, expectedCode] of [['rename', 'rename', 'rename-failed'], ['prompt', 'prompt', 'prompt-failed'], ['takeover', 'takeover', 'leader-rebind-failed']]) {
    const w = makeWorld();
    w.state.fail[failKey] = true;
    fs.mkdirSync(path.join(w.sessionsRoot, 'slug', NEW), { recursive: true });
    w.workspace.sessionIds = w.workspace.sessionIds.filter((id) => id !== NEW);
    const out = await w.compat.execute({ sessionId: OLD, confirm: RESET_CONFIRM, title: 't' });
    assert.equal(out.ok, false, name);
    assert.equal(out.error.code, expectedCode, name);
    assert.equal(out.newSessionId, null, name);
    assert.equal(out.rolledBack, true, name);
    assert.equal(w.state.archivedCalls.length, 0, name + ': old leader must not be archived');
    assert.equal(fs.existsSync(path.join(w.sessionsRoot, 'slug', CHILD)), true, name + ': sub-agent sessions must stay');
    assert.equal(fs.existsSync(path.join(w.sessionsRoot, 'slug', OLD)), true, name);
    assert.equal(out.steps.find((step) => step.name === 'rollback')?.ok, true, name + ': rollback step');
    assert.equal(w.state.detached.includes(NEW), true, name + ': new session detached from workspace');
  }
});

function makeRouteHarness(options = {}) {
  const w = makeWorld();
  const routes = new Map();
  const webServer = { register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path); } };
  const connection = { async admit(req) { return req.headers['x-test-owner'] === 'no' ? { peer: { principal: { kind: 'guest' }, signal: { aborted: false } } } : { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } } } };
  const bindingsMap = w.bindings;
  const plugin = createLegacyUiBffPlugin({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: OWNER_TOKEN, fetchImpl: w.fakeFetch,
    resolveBinding: async (sid) => bindingsMap.get(sid) ?? null, listManagedLeaders: async () => [OLD],
    allowedTeams: ['team-a'], dshHome: w.dshHome, sessionsRoot: w.sessionsRoot, archivedSessionsRoot: w.archivedRoot,
    onLeaderRebound: async (payload) => { w.state.rebound.push(payload); },
    onMembersSync: typeof options.onMembersSync === 'function' ? options.onMembersSync : undefined,
    onWarning: () => {}, onTrace: () => {},
  });
  const ctx = { webServer, connection, get(name) { if (name === 'sessionController') return w.controller; if (name === 'workspaceRegistry') return w.registry; return undefined; }, sessionController: w.controller, workspaceRegistry: w.registry };
  return { w, routes, plugin, ctx };
}

async function callRoute(h, method, url, headers = {}, bodyValue = undefined) {
  const pathname = url.split('?')[0];
  const handler = h.routes.get(pathname)?.handler;
  assert.ok(handler, 'route registered ' + pathname);
  const req = { method, url, headers: { host: '127.0.0.1:39410', origin: 'http://127.0.0.1:39410', 'content-type': 'application/json', 'x-test-owner': 'yes', ...headers }, ...(bodyValue !== undefined ? { body: Buffer.from(JSON.stringify(bodyValue), 'utf8') } : {}) };
  let status = null; let text = '';
  const res = { writableEnded: false, writeHead(code) { status = code; }, end(value) { text = value == null ? '' : String(value); this.writableEnded = true; } };
  await handler(req, res);
  let body = null; try { body = JSON.parse(text); } catch { body = null; }
  return { status, body, text };
}

test('m303 legacy-ui-bff routes: state, preview and execute run through the compat service with owner admission and CSRF', async () => {
  const h = makeRouteHarness();
  await h.plugin.apply(h.ctx);
  try {
    const denied = await callRoute(h, 'GET', `/session-reset/state?sessionId=${OLD}`, { 'x-test-owner': 'no' });
    assert.equal(denied.status, 403);
    const state = await callRoute(h, 'GET', `/session-reset/state?sessionId=${OLD}`);
    assert.equal(state.status, 200);
    assert.equal(state.body.ok, true);
    assert.equal(state.body.hasPreset, true);
    assert.equal(state.body.agentPreset, 'moss-team');

    const badCsrf = await callRoute(h, 'POST', `/session/reset?sessionId=${OLD}`, { origin: 'https://evil.example' }, { sessionId: OLD, confirm: 'reset' });
    assert.equal(badCsrf.status, 403);
    assert.equal(h.w.state.created.length, 0);

    const preview = await callRoute(h, 'POST', `/session-reset/preview?sessionId=${OLD}`, {}, { sessionId: OLD, title: '新标题', keepSessions: [KEEP] });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.ok, true);
    assert.equal(preview.body.title, '新标题');
    assert.deepEqual(preview.body.planned.map((row) => row.sessionId), [CHILD, GRANDCHILD]);

    const exec = await callRoute(h, 'POST', `/session/reset?sessionId=${OLD}`, {}, { sessionId: OLD, confirm: 'reset', title: '新标题', keepSessions: [KEEP] });
    assert.equal(exec.status, 200);
    assert.equal(exec.body.ok, true, JSON.stringify(exec.body.error ?? {}));
    assert.equal(exec.body.newSessionId, NEW);
    assert.equal(exec.body.archivedOld.ok, true);
    assert.equal(h.w.state.rebound.length, 1);
    assert.deepEqual(h.w.state.rebound[0].fromSessionId, OLD);

    const after = await callRoute(h, 'GET', `/session-reset/state?sessionId=${OLD}`);
    assert.equal(after.body.archived, true);
    assert.equal(after.body.hasPreset, false);
    const next = await callRoute(h, 'GET', `/session-reset/state?sessionId=${NEW}`);
    assert.equal(next.body.hasPreset, true);
    assert.equal(next.body.role, 'leader');
  } finally {
    h.plugin.state.dispose();
  }
});

test('m338 legacy-ui-bff routes: onMembersSync is forwarded through reset execute with the new leader and gone session ids', async () => {
  const calls = [];
  const h = makeRouteHarness({ onMembersSync: async (payload) => { calls.push(payload); return { ok: true, unbound: [{ memberId: 'developer-1', sessionId: CHILD }] }; } });
  await h.plugin.apply(h.ctx);
  try {
    const exec = await callRoute(h, 'POST', `/session/reset?sessionId=${OLD}`, {}, { sessionId: OLD, confirm: 'reset', title: '新标题', keepSessions: [KEEP] });
    assert.equal(exec.status, 200);
    assert.equal(exec.body.ok, true, JSON.stringify(exec.body.error ?? {}));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].teamId, 'team-a');
    assert.equal(calls[0].toSessionId, NEW);
    assert.deepEqual(calls[0].goneSessionIds, [CHILD, GRANDCHILD]);
    const step = exec.body.steps.find((item) => item.name === 'sync-members');
    assert.equal(step?.ok, true);
    assert.deepEqual(step.result.unbound, [{ memberId: 'developer-1', sessionId: CHILD }]);
  } finally {
    h.plugin.state.dispose();
  }
});

test('m303 wiring: host-plugin hands legacy-ui-bff the dsh home and the leader-rebound callback, and the reset gate shows backend reasons', () => {
  const nodeDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const hostPlugin = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
  for (const marker of ['dshHome: embeddedRuntime?.dshHome ?? config.dshHome,', 'onLeaderRebound: async ({ teamId, newTeamId, workspaceRoot, workspaceKey, fromSessionId, toSessionId }) => {', 'workspaceTeamService?.rememberLeader?.({ teamId: effectiveTeamId, workspaceRoot: effectiveWorkspaceRoot, workspaceKey: effectiveWorkspaceKey, sessionId: toSessionId })', "await bootstrap([{ sessionId: toSessionId, teamId: effectiveTeamId, role: 'leader' }], adapterInstanceId)", 'onMembersSync: async (args) => {', 'leaderSessionId: args?.toSessionId,', 'memberStatusSync', 'try { memberStatusSync?.dispose?.(); } catch { /* best effort */ }', 'createMemberStatusSync({', 'workspaceTeamService?.listTeams?.()']) {
    assert.equal(hostPlugin.includes(marker), true, 'host-plugin missing: ' + marker);
  }
  const bff = fs.readFileSync(path.join(nodeDir, 'adapter', 'legacy-ui-bff.js'), 'utf8');
  for (const marker of ['createSessionResetCompat', "pathname === '/session-reset/state' || pathname === '/session-reset/preview' || pathname === '/session/reset'", 'sessionResetService.execute({ ...input, confirm: body.confirm })', "onMembersSync: typeof config.onMembersSync === 'function' ? config.onMembersSync : undefined"]) {
    assert.equal(bff.includes(marker), true, 'legacy-ui-bff missing: ' + marker);
  }
  assert.equal(bff.includes('当前重构后端尚未提供旧会话重置能力'), false, 'old 501 wording must be gone');
  const client = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  assert.equal(client.includes('reason: typeof state.reason === "string" && state.reason ? state.reason : RESET_GATE_TEXT.preset'), true);
  const unified = fs.readFileSync(path.join(nodeDir, 'client-unified.js'), 'utf8');
  assert.equal(unified.includes('session-reset/state'), true);
  assert.equal(unified.includes('typeof state.reason === "string" && state.reason ? state.reason : RESET_GATE_TEXT.preset'), true);
});
