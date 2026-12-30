import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createFirstBoardBootstrap, readAgentPreset } from '../adapter/first-board.js';
import { FailClosedError } from '../adapter/errors.js';
import { createPromptBridge } from '../adapter/prompt-bridge.js';
import { MIGRATION_PROMPT_PREFIX } from '../adapter/constants.js';
import { MIGRATION_NOTICE_ROUTES, createMigrationNoticePlugin, createMigrationNoticeService } from '../adapter/migration-notice.js';
import { normalizeWorkspaceRoot, workspaceTeamIdOf } from '../adapter/workspace-team.js';
import { buildMigrationPromptText } from '../adapter/migration.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const OWNER_TOKEN = 'owner-t6-node-test-token-not-real';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function tempWorkspace(prefix = 'moss-t6-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function agentWithPreset(sessionId, preset) {
  return { session: { id: sessionId }, ctx: preset === undefined ? {} : { agentPresets: { composedPreset: () => preset } } };
}

function firstBoardHarness(overrides = {}) {
  const root = overrides.root ?? tempWorkspace();
  const teamId = workspaceTeamIdOf(root);
  const fetchCalls = [];
  const registerCalls = [];
  const boardCalls = [];
  let firstLeader = null;
  const controller = createFirstBoardBootstrap({
    baseUrl: 'http://127.0.0.1:39410',
    ownerToken: OWNER_TOKEN,
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url: String(url), method: init?.method, headers: init?.headers, body: init?.body });
      const parsed = JSON.parse(init.body);
      const session = init.headers['x-moss-owner-session-id'];
      await new Promise(resolve => setTimeout(resolve, 5));
      if (firstLeader !== null && firstLeader !== session) {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: { code: 'workspace_already_bound', message: 'bound', retryable: false } }) };
      }
      if (firstLeader === null) firstLeader = session;
      return { ok: true, status: 200, json: async () => ({ ok: true, teamId, workspaceRoot: parsed.workspaceRoot, workspaceKey: parsed.workspaceRoot.replace(/\\/g, '/').toLowerCase(), created: true, alreadyBound: firstLeader === session && fetchCalls.length > 1 ? true : false, initialized: true, leaderSessionId: session, leaderEpoch: 1, authoritySeq: 1 }) };
    },
    peekBinding: overrides.peekBinding ?? (async () => null),
    registerLeader: async info => { registerCalls.push(info); },
    callBoardInit: async ({ args, exec, binding }) => { boardCalls.push({ args, exec, binding }); return { ok: true, result: { ok: true, data: { created: true, taskId: 'm1', leaderBound: true, commandId: args?.commandId } } }; },
    resolveWorkspaceRoot: overrides.resolveWorkspaceRoot ?? (async () => root),
    allowedPresets: overrides.allowedPresets ?? ['moss-team'],
    enabled: overrides.enabled ?? true,
    dshHome: overrides.dshHome,
  });
  return { root, teamId, controller, fetchCalls, registerCalls, boardCalls };
}

test('T6 first-board preset matrix: only unbound moss-team can bootstrap; standard/other/unknown/error fail closed before any Host call', async () => {
  assert.deepEqual(readAgentPreset(null, agentWithPreset('s', 'moss-team')), { status: 'ok', presetId: 'moss-team' });
  assert.equal(readAgentPreset(null, agentWithPreset('s')).status, 'unavailable');
  for (const preset of ['standard', 'other', '', undefined]) {
    const h = firstBoardHarness();
    await assert.rejects(() => h.controller.tryExecute({ toolName: 'dmt_board_init', args: {}, exec: { agent: agentWithPreset('sess-x', preset || undefined) } }), error => {
      assert.ok(error instanceof FailClosedError);
      assert.equal(error.code, 'bootstrap_not_allowed');
      return true;
    });
    assert.equal(h.fetchCalls.length, 0, 'no Host bootstrap call for preset ' + String(preset));
    assert.equal(h.registerCalls.length, 0);
    assert.equal(h.boardCalls.length, 0);
    fs.rmSync(h.root, { recursive: true, force: true });
  }
  const broken = firstBoardHarness();
  await assert.rejects(() => broken.controller.tryExecute({ toolName: 'dmt_board_init', args: {}, exec: { agent: { session: { id: 'sess-error' }, ctx: { agentPresets: { composedPreset: () => { throw new Error('preset registry exploded'); } } } } } }), error => error.code === 'bootstrap_not_allowed');
  assert.equal(broken.fetchCalls.length, 0);
  fs.rmSync(broken.root, { recursive: true, force: true });
});

test('T6 first-board happy path: moss-team unbound session bootstraps once through owner-authenticated Host route, registers leader and dispatches real board init', async () => {
  const h = firstBoardHarness();
  try {
    const exec = { agent: agentWithPreset('sess-first', 'moss-team') };
    const attempt = await h.controller.tryExecute({ toolName: 'dmt_board_init', args: { title: 'My board', commandId: 'cmd-1' }, exec });
    assert.equal(attempt.handled, true);
    assert.equal(attempt.result.ok, true);
    assert.equal(attempt.result.result.data.created, true);
    assert.equal(attempt.result.result.data.leaderBound, true);
    assert.equal(h.fetchCalls.length, 1);
    assert.equal(h.fetchCalls[0].url, 'http://127.0.0.1:39410/v1/workspace-teams/bootstrap');
    assert.equal(h.fetchCalls[0].method, 'POST');
    assert.equal(h.fetchCalls[0].headers.authorization, 'Bearer ' + OWNER_TOKEN);
    assert.equal(h.fetchCalls[0].headers['x-moss-owner-session-id'], 'sess-first');
    assert.deepEqual(JSON.parse(h.fetchCalls[0].body), { workspaceRoot: normalizeWorkspaceRoot(h.root) });
    assert.equal(h.registerCalls.length, 1);
    assert.equal(h.registerCalls[0].sessionId, 'sess-first');
    assert.equal(h.registerCalls[0].teamId, h.teamId);
    assert.equal(h.registerCalls[0].role, 'leader');
    assert.equal(h.registerCalls[0].managed, true);
    assert.equal(h.registerCalls[0].bootstrap, true);
    assert.equal(h.boardCalls.length, 1);
    assert.equal(h.boardCalls[0].binding.teamId, h.teamId);
    assert.equal(h.boardCalls[0].binding.role, 'leader');
    assert.equal(h.boardCalls[0].binding.bootstrap, true);
    assert.equal(h.boardCalls[0].args.commandId, 'cmd-1');

    const otherTool = await h.controller.tryExecute({ toolName: 'dmt_list', args: {}, exec });
    assert.deepEqual(otherTool, { handled: false });
    const bound = firstBoardHarness({ peekBinding: async () => ({ managed: true, teamId: 't', role: 'leader' }) });
    try {
      const already = await bound.controller.tryExecute({ toolName: 'dmt_board_init', args: {}, exec });
      assert.deepEqual(already, { handled: false });
      assert.equal(bound.fetchCalls.length, 0);
    } finally { fs.rmSync(bound.root, { recursive: true, force: true }); }
  } finally { fs.rmSync(h.root, { recursive: true, force: true }); }
});

test('T6 first-board concurrency and failure honesty: same-session single-flight, other session conflict, missing owner/workspace rejected without fake success', async () => {
  const h = firstBoardHarness();
  try {
    const exec = { agent: agentWithPreset('sess-race', 'moss-team') };
    const [a, b] = await Promise.all([
      h.controller.tryExecute({ toolName: 'dmt_board_init', args: { commandId: 'c-a' }, exec }),
      h.controller.tryExecute({ toolName: 'dmt_board_init', args: { commandId: 'c-a' }, exec }),
    ]);
    assert.equal(a.handled, true);
    assert.equal(b.handled, true);
    assert.deepEqual(a.result, b.result);
    assert.equal(h.fetchCalls.length, 1, 'same session bootstrap single-flight');
    assert.equal(h.registerCalls.length, 1);
    assert.equal(h.boardCalls.length, 1);
    assert.equal(h.controller.pendingCount(), 0);
  } finally { fs.rmSync(h.root, { recursive: true, force: true }); }

  const shared = firstBoardHarness();
  try {
    const results = await Promise.allSettled([
      shared.controller.tryExecute({ toolName: 'dmt_board_init', args: {}, exec: { agent: agentWithPreset('sess-winner-a', 'moss-team') } }),
      shared.controller.tryExecute({ toolName: 'dmt_board_init', args: {}, exec: { agent: agentWithPreset('sess-winner-b', 'moss-team') } }),
    ]);
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    const rejected = results.find(item => item.status === 'rejected');
    assert.equal(rejected.reason.code, 'workspace_already_bound');
    assert.equal(shared.registerCalls.length, 1);
    assert.equal(shared.boardCalls.length, 1);
  } finally { fs.rmSync(shared.root, { recursive: true, force: true }); }

  const noRoot = firstBoardHarness({ resolveWorkspaceRoot: async () => null });
  const noToken = firstBoardHarness({ root: noRoot.root });
  try {
    await assert.rejects(() => noRoot.controller.tryExecute({ toolName: 'dmt_board_init', args: {}, exec: { agent: agentWithPreset('sess-no-root', 'moss-team') } }), error => error.code === 'workspace_unresolved');
    assert.equal(noRoot.fetchCalls.length, 0);
    const bare = createFirstBoardBootstrap({ baseUrl: 'http://127.0.0.1:39410', ownerToken: '', fetchImpl: async () => { throw new Error('must not fetch'); }, peekBinding: async () => null, registerLeader: async () => {}, callBoardInit: async () => ({ ok: true }), resolveWorkspaceRoot: async () => noRoot.root });
    await assert.rejects(() => bare.tryExecute({ toolName: 'dmt_board_init', args: {}, exec: { agent: agentWithPreset('sess-no-token', 'moss-team') } }), error => error.code === 'bootstrap_unavailable' && error.retryable === true);
  } finally { fs.rmSync(noRoot.root, { recursive: true, force: true }); fs.rmSync(noToken.root, { recursive: true, force: true }); }
});

test('T6 first-board resolves workspace only from trusted session cache when no explicit resolver is supplied', async () => {
  const home = tempWorkspace('moss-t6-home-');
  const workspace = tempWorkspace('moss-t6-cwd-');
  try {
    const sessionsDir = path.join(home, 'storages', 'session_projcache', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, 'sess-cache.json'), JSON.stringify({ record: { identity: { cwd: workspace } } }));
    const h = firstBoardHarness({ root: workspace, resolveWorkspaceRoot: undefined, dshHome: home });
    const attempt = await h.controller.tryExecute({ toolName: 'dmt_board_init', args: {}, exec: { agent: agentWithPreset('sess-cache', 'moss-team') } });
    assert.equal(attempt.handled, true);
    assert.equal(h.fetchCalls.length, 1);
    assert.equal(JSON.parse(h.fetchCalls[0].body).workspaceRoot, fs.realpathSync.native(workspace));
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(workspace, { recursive: true, force: true }); }
});

async function treeHashes(root) {
  const out = {};
  const walk = async dir => {
    for (const entry of (await fsp.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out[path.relative(root, full).replace(/\\/g, '/')] = sha256(await fsp.readFile(full));
    }
  };
  await walk(root);
  return out;
}

async function writeLegacyFixture(root, { tasks, meta, archived }) {
  const dir = path.join(root, '.moss-team');
  await fsp.mkdir(dir, { recursive: true });
  if (tasks !== null) await fsp.writeFile(path.join(dir, 'tasks.jsonl'), tasks);
  if (meta !== null) await fsp.writeFile(path.join(dir, 'tasks.meta.json'), meta);
  if (archived !== null) await fsp.writeFile(path.join(dir, 'tasks.archived.jsonl'), archived);
  return dir;
}

const LEGACY_TASKS = [JSON.stringify({ id: 'm1', title: '旧任务一', status: 'todo' }), JSON.stringify({ id: 'm2', title: '旧任务二', status: 'inprogress' }).replace('inprogress', 'inprocess'), JSON.stringify({ id: 'm3', title: '旧任务三', status: 'completed' }), ''].join('\n');
const LEGACY_META = JSON.stringify({ version: 1, title: '旧板', nextId: 4 });
const LEGACY_ARCHIVED = JSON.stringify({ id: 'old-1', status: 'completed' }) + '\n';

function noticeHarness({ root, leaders = ['sess-leader'], promptMode = { value: 'ok' }, admit = { value: 'owner' } } = {}) {
  const routes = new Map();
  const promptCalls = [];
  const fakeController = {
    async prompt(request, signal) {
      promptCalls.push({ request, signal });
      if (promptMode.value === 'throw') throw new Error('leader offline: sessionController.prompt rejected');
      if (promptMode.value === 'reject') return { accepted: false };
      return { accepted: true, requestId: request.requestId };
    },
  };
  const promptBridge = createPromptBridge({ sessionController: fakeController }, { defaultTimeoutMs: 500 });
  const webServer = { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } };
  const connection = { async admit() { if (admit.value === 'owner') return { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }; return { peer: { principal: { kind: 'guest' }, signal: { aborted: false } } }; } };
  const ctx = { webServer, connection };
  const plugin = createMigrationNoticePlugin({
    resolveWorkspaceRoot: async (sessionId) => (sessionId ? root : null),
    listManagedLeaders: async () => leaders,
    resolveBinding: async sessionId => leaders.includes(sessionId) ? { managed: true, teamId: 'team-t6', role: 'leader', workspaceRoot: root } : null,
    promptBridge,
    allowedHosts: [],
    onWarning: () => {},
  });
  return { routes, promptCalls, ctx, plugin, promptMode, admit };
}

async function callRoute(harness, method, routePath, { headers = {}, body = undefined, owner = true, sessionId = 'sess-leader' } = {}) {
  const route = harness.routes.get(routePath.split('?')[0]);
  assert.ok(route, 'route not registered: ' + routePath);
  const allHeaders = { host: '127.0.0.1:39410', ...headers };
  if (method === 'POST' && owner) { allHeaders.origin = allHeaders.origin ?? 'http://127.0.0.1:39410'; allHeaders['content-type'] = allHeaders['content-type'] ?? 'application/json'; allHeaders['sec-fetch-site'] = allHeaders['sec-fetch-site'] ?? 'same-origin'; }
  let url = routePath;
  let rawBody = body;
  if (sessionId) {
    url += (url.includes('?') ? '&' : '?') + 'sessionId=' + encodeURIComponent(sessionId);
    if (method === 'POST' && body && typeof body === 'object') rawBody = { sessionId, ...body };
  }
  const req = { method, url, headers: allHeaders, body: rawBody === undefined ? undefined : (typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody)), signal: new AbortController().signal };
  let status = 200;
  const res = { writableEnded: false, headers: {}, writeHead(code, value) { status = code; this.headers = value; }, end(data) { this.writableEnded = true; this.raw = String(data ?? ''); } };
  await route.handler(req, res);
  let json = null;
  try { json = JSON.parse(res.raw || 'null'); } catch { json = null; }
  return { status, json, raw: res.raw };
}

test('T6 migration notice: read-only detection summarizes legacy data, button sends fixed prompt once, old bytes stay identical and no new board data is created', async () => {
  const root = tempWorkspace('moss-t6-ws-');
  const h = noticeHarness({ root });
  try {
    await writeLegacyFixture(root, { tasks: LEGACY_TASKS, meta: LEGACY_META, archived: LEGACY_ARCHIVED });
    await fsp.writeFile(path.join(root, 'user-note.txt'), 'KEEP-ME');
    const before = await treeHashes(root);
    await h.plugin.apply(h.ctx);
    assert.equal(h.routes.size, 2);
    assert.deepEqual([...h.routes.keys()].sort(), [MIGRATION_NOTICE_ROUTES.status, MIGRATION_NOTICE_ROUTES.send].sort());

    const status = await callRoute(h, 'GET', MIGRATION_NOTICE_ROUTES.status);
    assert.equal(status.status, 200, status.raw);
    assert.equal(status.json.ok, true);
    assert.equal(status.json.detected, true);
    assert.equal(typeof status.json.round, 'string');
    assert.equal(status.json.summary.unfinishedCount, 2);
    assert.equal(status.json.summary.countKnown, true);
    assert.deepEqual(status.json.summary.items.map(item => item.role).sort(), ['legacy_archived', 'legacy_meta', 'legacy_tasks']);
    assert.equal(status.json.summary.newDatabaseDetected, false);
    assert.equal(status.json.automaticImport, false);
    assert.equal(status.json.automaticDelete, false);
    assert.equal(status.json.note.includes('不会自动导入'), true);
    assert.equal(status.json.note.includes('旧任务/归档/历史/设置'), true);
    assert.equal(JSON.stringify(status.json).includes('KEEP-ME'), false);

    const send = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status.json.round } });
    assert.equal(send.status, 200, send.raw);
    assert.equal(send.json.ok, true);
    assert.equal(send.json.sent, true);
    assert.equal(send.json.accepted, true);
    assert.equal(send.json.deduplicated, false);
    assert.equal(send.json.leaderSessionId, 'sess-leader');
    assert.equal(send.json.automaticImport, false);
    assert.equal(h.promptCalls.length, 1);
    const sent = h.promptCalls[0].request;
    assert.equal(sent.sessionId, 'sess-leader');
    assert.equal(sent.mode, 'queue');
    assert.match(sent.requestId, /^moss-prompt:migrate-[a-f0-9]{40}$/);
    assert.equal(sent.requestId, 'moss-prompt:' + send.json.deliveryId);
    assert.equal(sent.content.length, 1);
    assert.equal(sent.content[0].type, 'text');
    assert.equal(sent.content[0].text, MIGRATION_PROMPT_PREFIX + buildMigrationPromptText(2));
    assert.equal(sent.content[0].text.includes('旧数据不会被自动导入'), true);
    assert.equal(/(\/v1\/|Bearer |token|secret)/i.test(JSON.stringify(send.json)), false);

    const repeat = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status.json.round } });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.json.sent, true);
    assert.equal(repeat.json.deduplicated, true);
    assert.equal(h.promptCalls.length, 1, 'repeat click for same round must not send again');

    const after = await treeHashes(root);
    assert.deepEqual(after, before, 'old files bytes and workspace tree must stay identical (no import, no writes, no new SQLite)');
    assert.equal(fs.existsSync(path.join(root, '.moss-team', 'dsh-moss-team.sqlite')), false);
    assert.equal(fs.existsSync(path.join(root, '.moss-team', 'migration')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('T6 migration notice: no legacy data hides button, leader offline/unbound is honest retryable, prompt failure retries, concurrent clicks dedupe, CSRF/owner rejected', async () => {
  const emptyRoot = tempWorkspace('moss-t6-empty-');
  const empty = noticeHarness({ root: emptyRoot });
  try {
    await empty.plugin.apply(empty.ctx);
    const status = await callRoute(empty, 'GET', MIGRATION_NOTICE_ROUTES.status);
    assert.equal(status.status, 200);
    assert.equal(status.json.detected, false);
    assert.equal(status.json.round, null);
    assert.equal(status.json.automaticImport, false);
    const send = await callRoute(empty, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: {} });
    assert.equal(send.status, 409);
    assert.equal(send.json.error.code, 'no_legacy_data');
    assert.equal(empty.promptCalls.length, 0);

    const root = tempWorkspace('moss-t6-retry-');
    const leaders = [];
    const h = noticeHarness({ root, leaders });
    try {
      await writeLegacyFixture(root, { tasks: LEGACY_TASKS, meta: LEGACY_META, archived: null });
      const before = await treeHashes(root);
      await h.plugin.apply(h.ctx);
      const status2 = await callRoute(h, 'GET', MIGRATION_NOTICE_ROUTES.status);
      const unbound = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status2.json.round } });
      assert.equal(unbound.status, 409);
      assert.equal(unbound.json.ok, false);
      assert.equal(unbound.json.error.code, 'leader_unavailable');
      assert.equal(unbound.json.error.retryable, true);
      assert.equal(unbound.json.error.message.includes('未发送'), true);
      assert.equal(unbound.json.error.message.includes('不在线或尚未绑定'), true);
      assert.equal(h.promptCalls.length, 0);
      leaders.push('sess-leader');
      h.promptMode.value = 'throw';
      const failed = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status2.json.round } });
      assert.equal(failed.status, 503);
      assert.equal(failed.json.error.code, 'leader_unavailable');
      assert.equal(failed.json.error.message.includes('未发送'), true);
      assert.equal(h.promptCalls.length, 1, 'failed prompt attempted once, not recorded as sent');
      h.promptMode.value = 'reject';
      const rejected = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status2.json.round } });
      assert.equal(rejected.status, 503);
      assert.equal(h.promptCalls.length, 2);
      h.promptMode.value = 'ok';
      const [c1, c2] = await Promise.all([
        callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status2.json.round } }),
        callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status2.json.round } }),
      ]);
      assert.equal(c1.status, 200, c1.raw);
      assert.equal(c2.status, 200, c2.raw);
      assert.equal(h.promptCalls.length, 3, 'two concurrent clicks share one in-flight send');
      assert.equal(buildMigrationPromptText(2), '检测到 .moss-team 下存在旧格式任务数据（2 个未完成任务）。建议使用任务工具将未完成任务重新创建到新任务板，完成后删除旧任务文件（.moss-team 下的 tasks.jsonl、tasks.meta.json、tasks.archived.jsonl）；旧数据不会被自动导入。');
      assert.deepEqual(await treeHashes(root), before);

      const wrongRound = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: 'stale-round' } });
      assert.equal(wrongRound.status, 409);
      assert.equal(wrongRound.json.error.code, 'migration_round_changed');
      assert.equal(h.promptCalls.length, 3);
      const unknownField = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status2.json.round, teamId: 'evil' } });
      assert.equal(unknownField.status, 400);
      assert.equal(unknownField.json.error.code, 'invalid_request');
      const badJson = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: '{not-json' });
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json.error.code, 'invalid_json');
      const noOrigin = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status2.json.round }, headers: { origin: '' } });
      assert.equal(noOrigin.status, 403);
      assert.equal(noOrigin.json.error.code, 'csrf-origin-required');
      const badType = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status2.json.round }, headers: { 'content-type': 'text/plain' } });
      assert.equal(badType.status, 415);
      h.admit.value = 'guest';
      const forbidden = await callRoute(h, 'GET', MIGRATION_NOTICE_ROUTES.status);
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.json.error.code, 'forbidden');
      const forbiddenSend = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: status2.json.round } });
      assert.equal(forbiddenSend.status, 403);
      assert.equal(h.promptCalls.length, 3);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  } finally { fs.rmSync(emptyRoot, { recursive: true, force: true }); }
});

test('T6 migration notice: corrupt legacy files still produce only a generic read-only summary and no import', async () => {
  const root = tempWorkspace('moss-t6-corrupt-');
  const h = noticeHarness({ root });
  try {
    await writeLegacyFixture(root, { tasks: '{broken-json\n', meta: '{"ok":true}', archived: 'not-json\n' });
    const before = await treeHashes(root);
    await h.plugin.apply(h.ctx);
    const status = await callRoute(h, 'GET', MIGRATION_NOTICE_ROUTES.status);
    assert.equal(status.status, 200);
    assert.equal(status.json.detected, true);
    assert.equal(status.json.summary.corrupt, true);
    assert.equal(status.json.summary.countKnown, false);
    assert.equal(status.json.summary.unfinishedCount, null);
    assert.equal(/broken-json|SyntaxError|Unexpected/.test(status.raw), false);
    assert.deepEqual(await treeHashes(root), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test('T6 migration notice: detection is scoped to the given session workspace; no session or a resolved workspace without legacy data hides the notice', async () => {
  const legacyRoot = tempWorkspace('moss-t6-scope-');
  const cleanRoot = tempWorkspace('moss-t6-clean-');
  const h = noticeHarness({ root: legacyRoot });
  try {
    await writeLegacyFixture(legacyRoot, { tasks: LEGACY_TASKS, meta: LEGACY_META, archived: null });
    await h.plugin.apply(h.ctx);
    const noSession = await callRoute(h, 'GET', MIGRATION_NOTICE_ROUTES.status, { sessionId: null });
    assert.equal(noSession.status, 200);
    assert.equal(noSession.json.detected, false);
    assert.equal(noSession.json.workspaceResolved, false);
    assert.equal(noSession.json.reason, 'session_required');

    const other = noticeHarness({ root: cleanRoot });
    await other.plugin.apply(other.ctx);
    const clean = await callRoute(other, 'GET', MIGRATION_NOTICE_ROUTES.status);
    assert.equal(clean.status, 200);
    assert.equal(clean.json.detected, false);
    assert.equal(clean.json.workspaceResolved, true);

    const sendNoSession = await callRoute(h, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: { round: 'r1' }, sessionId: null });
    assert.equal(sendNoSession.status, 400);
    assert.equal(sendNoSession.json.error.code, 'invalid_request');
    assert.equal(h.promptCalls.length, 0);
  } finally { fs.rmSync(legacyRoot, { recursive: true, force: true }); fs.rmSync(cleanRoot, { recursive: true, force: true }); }
});

test('T6 migration notice: the notice follows active legacy content (new database present or not), and all-completed legacy tasks need no migration', async () => {
  const root = tempWorkspace('moss-t6-active-legacy-');
  const h = noticeHarness({ root });
  try {
    await writeLegacyFixture(root, { tasks: LEGACY_TASKS, meta: LEGACY_META, archived: LEGACY_ARCHIVED });
    await fsp.writeFile(path.join(root, '.moss-team', 'dsh-moss-team.sqlite'), 'new-format-placeholder');
    const before = await treeHashes(root);
    await h.plugin.apply(h.ctx);
    const status = await callRoute(h, 'GET', MIGRATION_NOTICE_ROUTES.status);
    assert.equal(status.status, 200);
    assert.equal(status.json.detected, true);
    assert.equal(status.json.workspaceResolved, true);
    assert.equal(status.json.summary.unfinishedCount, 2);
    assert.equal(status.json.summary.newDatabaseDetected, true);
    assert.equal(status.json.promptPreview.text.includes('删除旧任务文件'), true);
    assert.equal(h.promptCalls.length, 0);
    assert.deepEqual(await treeHashes(root), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }

  const doneRoot = tempWorkspace('moss-t6-completed-legacy-');
  const doneHarness = noticeHarness({ root: doneRoot });
  try {
    const completed = [JSON.stringify({ id: 'm1', title: 'done', status: 'completed' }), JSON.stringify({ id: 'm2', title: 'done too', status: 'completed' })].join('\n');
    await writeLegacyFixture(doneRoot, { tasks: completed, meta: LEGACY_META, archived: LEGACY_ARCHIVED });
    await doneHarness.plugin.apply(doneHarness.ctx);
    const doneStatus = await callRoute(doneHarness, 'GET', MIGRATION_NOTICE_ROUTES.status);
    assert.equal(doneStatus.status, 200);
    assert.equal(doneStatus.json.detected, false);
    assert.equal(doneStatus.json.reason, 'no_active_legacy');
    assert.equal(doneStatus.json.summary.unfinishedCount, 0);
    const send = await callRoute(doneHarness, 'POST', MIGRATION_NOTICE_ROUTES.send, { body: {} });
    assert.equal(send.status, 409);
    assert.equal(send.json.error.code, 'no_legacy_data');
    assert.equal(doneHarness.promptCalls.length, 0);
  } finally { fs.rmSync(doneRoot, { recursive: true, force: true }); }
});
