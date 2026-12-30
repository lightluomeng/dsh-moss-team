import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHostActionBridge, HOST_ACTION_TOOLS } from '../adapter/host-actions.js';
import { attachHost } from '../adapter/host-plugin.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'moss-b3-host-'));
}
function exportClient(handler) {
  return { calls: [], async callTool(request) { this.calls.push(request); return handler(request, this.calls.length); } };
}
function hostContext(overrides = {}) {
  const archived = [];
  const archiveCalls = [];
  const registry = {
    archivedSessionIds: archived,
    sessionIds: ['sess-leader'],
    list() { return [{ id: 'ws-1', sessionIds: ['sess-leader'] }]; },
    async archiveSession(sessionId, options) {
      archiveCalls.push({ sessionId, options });
      if (sessionId === 'sess-unknown') throw Object.assign(new Error('unknown'), { name: 'WorkspaceUnknownSessionError' });
      if (!archived.includes(sessionId)) archived.push(sessionId);
    },
  };
  const sessionItems = [
    { sessionId: 'sess-leader', parentSessionId: undefined, cwd: '/workspace' },
    { sessionId: 'sess-child', parentSessionId: 'sess-leader' },
    { sessionId: 'sess-grandchild', parentSessionId: 'sess-child' },
    { sessionId: 'sess-keep', parentSessionId: 'sess-leader' },
    { sessionId: 'sess-other', parentSessionId: undefined },
  ];
  const created = [];
  const renamed = [];
  const prompts = [];
  const sessionController = {
    async list() { return { items: sessionItems }; },
    async create(request) { created.push(request); return { sessionId: 'sess-new' }; },
    async rename(request) { renamed.push(request); return { title: request.title, seq: 1 }; },
    async prompt(request, signal) { prompts.push({ request, signal }); return { accepted: true }; },
  };
  return {
    ctx: { workspaceRegistry: registry, sessionController },
    registry, archiveCalls, archived, created, renamed, prompts,
    ...overrides,
  };
}
const bindings = {
  'sess-leader': { managed: true, teamId: 'team-a', role: 'leader' },
  'sess-member': { managed: true, teamId: 'team-a', role: 'member', memberId: 'm-1' },
  'sess-target': { managed: true, teamId: 'team-a', role: 'member', memberId: 'm-2' },
  'sess-unknown': { managed: true, teamId: 'team-a', role: 'member', memberId: 'm-3' },
  'sess-other-team': { managed: true, teamId: 'team-b', role: 'leader' },
};
const leaderExec = (callId = 'call-1') => ({ callId, agent: { session: { id: 'sess-leader' } } });
function makeDirLink(target, link) {
  if (process.platform === 'win32') fs.symlinkSync(path.resolve(target), link, 'junction');
  else fs.symlinkSync(target, link, 'dir');
}
function removeDirLink(link) {
  try { fs.unlinkSync(link); } catch { try { fs.rmdirSync(link); } catch { /* ignore */ } }
}

test('host action tools are exactly the three host-retained boundaries', () => {
  assert.deepEqual([...HOST_ACTION_TOOLS].sort(), ['dmt_agent_archive', 'dmt_export', 'dmt_session_reset']);
});

test('dmt_export renders from service reads, writes atomically under the trusted export dir, validates paths, and replays idempotently across restarts', async () => {
  const root = tempRoot();
  try {
    let treeCalls = 0;
    const client = exportClient((request) => {
      if (request.toolName === 'dmt_tree') {
        treeCalls += 1;
        return { ok: true, result: { ok: true, data: { nodes: [
          { id: 'm1', title: 'Root <module>', status: 'todo', kind: 'scenario', weight: 3, parentId: null, depth: 1, blocked: false, waitFor: [] },
          { id: 'm1.1', title: 'Child\nline', status: 'inprocess', kind: 'impl', weight: 2, parentId: 'm1', depth: 2, blocked: true, agent: 'dev-1', waitFor: ['leader'] },
        ], hasMore: false, nextCursor: null } } };
      }
      throw new Error(`unexpected service call ${request.toolName}`);
    });
    const sessionTokens = new Map([['sess-leader', 'tok-1']]);
    const { ctx } = hostContext();
    const config = { workspaceRoot: root };
    const bridge = createHostActionBridge(ctx, { config, resolveBinding: async id => bindings[id], client, sessionTokens, now: () => 1700000000000 });
    const args = { to: 'board.md', commandId: 'export-1' };
    const result = await bridge.execute('dmt_export', args, leaderExec('call-exp'));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.data.path, '.moss-team/exports/board.md');
    assert.equal(result.data.format, 'md');
    assert.equal(result.data.count, 2);
    assert.equal(result.data.summary.totalNodes, 2);
    assert.equal(result.data.summary.roots, 1);
    const file = path.join(root, '.moss-team', 'exports', 'board.md');
    const bytes = fs.readFileSync(file);
    const text = bytes.toString('utf8');
    assert.equal(result.data.bytes, bytes.length);
    assert.equal(result.data.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.match(text, /Root &lt;module&gt;|Root module/);
    assert.match(text, /Child line/);
    assert.doesNotMatch(text, /\/workspace|tok-1/);
    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0].sessionId, 'sess-leader');
    assert.equal(client.calls[0].sessionToken, 'tok-1');

    const replay = await bridge.execute('dmt_export', args, leaderExec('call-exp-2'));
    assert.deepEqual(replay, result);
    assert.equal(treeCalls, 1);
    const conflict = await bridge.execute('dmt_export', { to: 'other.md', commandId: 'export-1' }, leaderExec('call-exp-3'));
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.code, 'idempotency_conflict');
    const traversal = await bridge.execute('dmt_export', { to: '../escape.md' }, leaderExec('call-exp-4'));
    assert.equal(traversal.ok, false);
    assert.equal(traversal.error.code, 'invalid_export_path');
    const slash = await bridge.execute('dmt_export', { to: 'sub/x.md' }, leaderExec('call-exp-5'));
    assert.equal(slash.error.code, 'invalid_export_path');

    const freshClient = exportClient(() => { throw new Error('must not call service on durable replay'); });
    const restarted = createHostActionBridge(ctx, { config, resolveBinding: async id => bindings[id], client: freshClient, sessionTokens, now: () => 1700000000001 });
    const durableReplay = await restarted.execute('dmt_export', args, leaderExec('call-exp-restart'));
    assert.deepEqual(durableReplay, result);
    assert.equal(freshClient.calls.length, 0);

    fs.mkdirSync(path.join(root, '.moss-team', 'exports', 'blocked.md'), { recursive: true });
    const failed = await bridge.execute('dmt_export', { to: 'blocked.md', commandId: 'export-blocked' }, leaderExec('call-exp-6'));
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'invalid_export_path');
    assert.equal(fs.readdirSync(path.join(root, '.moss-team', 'exports')).filter(name => name.endsWith('.tmp')).length, 0);
    const defaultNamed = await bridge.execute('dmt_export', { commandId: 'export-default' }, leaderExec('call-exp-default'));
    assert.equal(defaultNamed.ok, true, JSON.stringify(defaultNamed));
    assert.match(defaultNamed.data.path, /^\.moss-team\/exports\/tasks-[A-Za-z0-9.-]+\.md$/);
    assert.equal(fs.existsSync(path.join(root, ...defaultNamed.data.path.split('/'))), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dmt_export rejects ADS, Windows reserved devices, trailing dots/spaces, and Unicode-confusable basenames before service or file writes', async () => {
  const root = tempRoot();
  try {
    const client = exportClient(() => { throw new Error('service must not be called for an invalid filename'); });
    const { ctx } = hostContext();
    const bridge = createHostActionBridge(ctx, { config: { workspaceRoot: root }, resolveBinding: async id => bindings[id], client, sessionTokens: new Map([['sess-leader', 'tok']]), now: () => 1700000000000 });
    const badNames = ['report.md:secret', 'report.md::$DATA', 'CON', 'con.txt', 'PrN.md', 'AUX', 'NUL.log', 'COM1', 'com9.txt', 'LPT1', 'lpt9.tar.gz', 'report.md.', 'report.md ', '..', '.', 'a..b', 'a/b', 'a\\b', '\u202Ereport.md', 'ｃｏｎ.txt', ' lead.md', 'a\u0000b', ''];
    let index = 0;
    for (const name of badNames) {
      const result = await bridge.execute('dmt_export', { to: name, commandId: `bad-name-${index++}` }, leaderExec());
      assert.equal(result.ok, false, `${JSON.stringify(name)} unexpectedly accepted`);
      assert.equal(result.error.code, 'invalid_export_path', `${JSON.stringify(name)}: ${JSON.stringify(result)}`);
      assert.equal(result.error.source, 'validation');
      assert.equal(result.error.message.includes(root), false);
    }
    assert.equal(client.calls.length, 0);
    assert.equal(fs.existsSync(path.join(root, '.moss-team', 'exports')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dmt_export rejects exports/.moss-team/workspace/target symlink or junction redirection and cleans up on target swap', async () => {
  const roots = [];
  const outsides = [];
  const links = [];
  const rootAndOutside = () => {
    const root = tempRoot();
    const outside = tempRoot();
    roots.push(root); outsides.push(outside);
    return { root, outside };
  };
  const bridgeFor = (root, client, fsOverrides = undefined) => {
    const { ctx } = hostContext();
    return createHostActionBridge(ctx, { config: { workspaceRoot: root }, resolveBinding: async id => bindings[id], client, sessionTokens: new Map([['sess-leader', 'tok']]), fs: fsOverrides, now: () => 1700000000000 });
  };
  const treeClient = () => exportClient(() => ({ ok: true, result: { ok: true, data: { nodes: [{ id: 'm1', title: 'Task', status: 'todo', kind: 'impl', weight: 2, parentId: null, depth: 1 }], hasMore: false } } }));
  try {
    {
      const { root, outside } = rootAndOutside();
      fs.mkdirSync(path.join(root, '.moss-team'));
      const linked = path.join(root, '.moss-team', 'exports');
      makeDirLink(outside, linked); links.push(linked);
      const result = await bridgeFor(root, treeClient()).execute('dmt_export', { to: 'escape.md', commandId: 'sym-exports' }, leaderExec());
      assert.equal(result.ok, false); assert.equal(result.error.code, 'invalid_export_path');
      assert.deepEqual(fs.readdirSync(outside), []);
      assert.equal(result.error.message.includes(root) || result.error.message.includes(outside), false);
    }
    {
      const { root, outside } = rootAndOutside();
      const linked = path.join(root, '.moss-team');
      makeDirLink(outside, linked); links.push(linked);
      const result = await bridgeFor(root, treeClient()).execute('dmt_export', { to: 'escape.md', commandId: 'sym-team' }, leaderExec());
      assert.equal(result.ok, false); assert.equal(result.error.code, 'invalid_export_path');
      assert.deepEqual(fs.readdirSync(outside), []);
    }
    {
      const { root, outside } = rootAndOutside();
      const exportDir = path.join(root, '.moss-team', 'exports');
      fs.mkdirSync(exportDir, { recursive: true });
      fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'KEEP');
      const targetLink = path.join(exportDir, 'report.md');
      makeDirLink(outside, targetLink); links.push(targetLink);
      const result = await bridgeFor(root, treeClient()).execute('dmt_export', { to: 'report.md', commandId: 'sym-target' }, leaderExec());
      assert.equal(result.ok, false); assert.equal(result.error.code, 'invalid_export_path');
      assert.equal(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8'), 'KEEP');
      assert.deepEqual(fs.readdirSync(outside), ['sentinel.txt']);
      assert.equal(fs.readdirSync(exportDir).filter(name => name.endsWith('.tmp')).length, 0);
    }
    {
      const realRoot = tempRoot();
      const disguised = path.join(tempRoot(), 'workspace-link');
      roots.push(realRoot, path.dirname(disguised));
      fs.mkdirSync(path.dirname(disguised), { recursive: true });
      makeDirLink(realRoot, disguised); links.push(disguised);
      const result = await bridgeFor(disguised, treeClient()).execute('dmt_export', { to: 'x.md', commandId: 'sym-root' }, leaderExec());
      assert.equal(result.ok, false); assert.equal(result.error.code, 'workspace_unavailable');
      assert.deepEqual(fs.readdirSync(realRoot), []);
    }
    {
      const { root, outside } = rootAndOutside();
      const exportDir = path.join(root, '.moss-team', 'exports');
      let swapped = false;
      const fsOverrides = {
        open: async (file, flags, mode) => {
          const handle = await fsp.open(file, flags, mode);
          if (!swapped) {
            swapped = true;
            fs.mkdirSync(exportDir, { recursive: true });
            const targetLink = path.join(exportDir, 'swap.md');
            makeDirLink(outside, targetLink); links.push(targetLink);
          }
          return handle;
        },
      };
      const result = await bridgeFor(root, treeClient(), fsOverrides).execute('dmt_export', { to: 'swap.md', commandId: 'swap-target' }, leaderExec());
      assert.equal(result.ok, false); assert.equal(result.error.code, 'invalid_export_path');
      assert.deepEqual(fs.readdirSync(outside), []);
      assert.equal(fs.readdirSync(exportDir).filter(name => name.endsWith('.tmp')).length, 0);
    }
    {
      const { root, outside } = rootAndOutside();
      const exportDir = path.join(root, '.moss-team', 'exports');
      const fsOverrides = {
        lstat: async target => {
          const stat = await fsp.lstat(target);
          if (path.basename(path.resolve(target)) === 'exports' && path.basename(path.dirname(path.resolve(target))) === '.moss-team') {
            return new Proxy(stat, { get(object, property) { if (property === 'isSymbolicLink') return () => true; const value = object[property]; return typeof value === 'function' ? value.bind(object) : value; } });
          }
          return stat;
        },
      };
      const result = await bridgeFor(root, treeClient(), fsOverrides).execute('dmt_export', { to: 'reparse.md', commandId: 'reparse-exports' }, leaderExec());
      assert.equal(result.ok, false); assert.equal(result.error.code, 'invalid_export_path');
      assert.deepEqual(fs.existsSync(exportDir) ? fs.readdirSync(exportDir) : [], []);
      assert.deepEqual(fs.readdirSync(outside), []);
    }
  } finally {
    for (const link of links.reverse()) removeDirLink(link);
    for (const dir of [...roots, ...outsides]) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
});

test('host-retained authorization rejects member/cross-team targets and archive actions never claim fake deletion', async () => {
  const root = tempRoot();
  try {
    const { ctx, registry, archiveCalls, archived } = hostContext();
    const bridge = createHostActionBridge(ctx, { config: { workspaceRoot: root }, resolveBinding: async id => bindings[id], client: exportClient(() => ({})), sessionTokens: new Map(), now: () => 1700000000000 });
    const member = await bridge.execute('dmt_agent_archive', { sessionId: 'sess-target', commandId: 'a-1' }, { callId: 'c', agent: { session: { id: 'sess-member' } } });
    assert.equal(member.ok, false);
    assert.equal(member.error.code, 'forbidden');
    const cross = await bridge.execute('dmt_agent_archive', { sessionId: 'sess-other-team', commandId: 'a-2' }, leaderExec());
    assert.equal(cross.ok, false);
    assert.equal(cross.error.code, 'forbidden_target');
    assert.equal(archiveCalls.length, 0);
    const defer = await bridge.execute('dmt_agent_archive', { sessionId: 'sess-target', defer: true, commandId: 'a-3' }, leaderExec());
    assert.equal(defer.ok, false);
    assert.equal(defer.error.code, 'defer_unavailable');
    assert.equal(archiveCalls.length, 0);
    const unknown = await bridge.execute('dmt_agent_archive', { sessionId: 'sess-unknown', commandId: 'a-4' }, leaderExec());
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, 'host_session_not_found');
    const archivedResult = await bridge.execute('dmt_agent_archive', { sessionId: 'sess-target', action: 'archive', note: 'SECRET-NOTE-SHOULD-NOT-BE-AUDITED', commandId: 'a-5' }, leaderExec());
    assert.equal(archivedResult.ok, true, JSON.stringify(archivedResult));
    assert.equal(archivedResult.data.status, 'archived');
    assert.equal(archivedResult.data.archivedOld, true);
    assert.deepEqual(archived, ['sess-target']);
    const again = await bridge.execute('dmt_agent_archive', { sessionId: 'sess-target', action: 'archive', commandId: 'a-6' }, leaderExec());
    assert.equal(again.data.status, 'already_archived');
    const status = await bridge.execute('dmt_agent_archive', { sessionId: 'sess-target', action: 'status', commandId: 'a-7' }, leaderExec());
    assert.equal(status.data.status, 'archived');
    const cancel = await bridge.execute('dmt_agent_archive', { sessionId: 'sess-target', action: 'cancel', commandId: 'a-8' }, leaderExec());
    assert.equal(cancel.data.status, 'cancelled');
    assert.deepEqual(registry.archivedSessionIds, ['sess-target']);
    const ledger = fs.readFileSync(path.join(root, '.moss-team', 'host-actions.jsonl'), 'utf8');
    assert.ok(ledger.includes('dmt_agent_archive'));
    assert.doesNotMatch(ledger, /SECRET-NOTE-SHOULD-NOT-BE-AUDITED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dmt_session_reset dry-run/confirm creates a new session, archives old and subagents, keeps requested sessions, and reports partial limits', async () => {
  const root = tempRoot();
  try {
    const { ctx, registry, archived, created, renamed, prompts } = hostContext();
    const bridge = createHostActionBridge(ctx, { config: { workspaceRoot: root, sessionResetTitle: '新 leader 会话' }, resolveBinding: async id => bindings[id], client: exportClient(() => ({})), sessionTokens: new Map(), now: () => 1700000000000 });
    const dry = await bridge.execute('dmt_session_reset', { target: 'leader', dryRun: true, keepSessions: ['sess-keep'], commandId: 'r-dry' }, leaderExec());
    assert.equal(dry.ok, true, JSON.stringify(dry));
    assert.equal(dry.data.status, 'dryRun');
    assert.equal(dry.data.newSessionId, null);
    assert.equal(dry.data.archivedOld, false);
    assert.equal(dry.data.plan.archiveSessionId, 'sess-leader');
    assert.deepEqual(dry.data.plan.keepSessions, ['sess-keep']);
    assert.ok(dry.data.plan.deleteSessionIds.includes('sess-child') && dry.data.plan.deleteSessionIds.includes('sess-grandchild') && dry.data.plan.deleteSessionIds.includes('sess-keep'));
    assert.equal(created.length, 0);
    assert.equal(archived.length, 0);
    const missingConfirm = await bridge.execute('dmt_session_reset', { target: 'leader', commandId: 'r-0' }, leaderExec());
    assert.equal(missingConfirm.ok, false);
    assert.equal(missingConfirm.error.code, 'confirm_required');
    assert.equal(created.length, 0);
    const result = await bridge.execute('dmt_session_reset', { target: 'leader', confirm: 'reset', keepSessions: ['sess-keep'], commandId: 'r-1' }, leaderExec());
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.data.status, 'reset');
    assert.equal(result.data.newSessionId, 'sess-new');
    assert.equal(result.data.archivedOld, true);
    assert.equal(created.length, 1);
    assert.deepEqual(created[0], { workspaceId: 'ws-1' });
    assert.equal(renamed[0].sessionId, 'sess-new');
    assert.equal(renamed[0].title, '新 leader 会话');
    assert.deepEqual(archived, ['sess-leader', 'sess-child', 'sess-grandchild']);
    assert.equal(archived.includes('sess-keep'), false);
    assert.ok(result.data.steps.some(step => step.name === 'archive_old' && step.ok));
    assert.ok(result.data.steps.some(step => step.name === 'archive_subagent:sess-child' && step.ok));
    assert.ok(result.data.notices.some(notice => notice.includes('不提供物理删除')));
    assert.equal(prompts.length, 0);
    const stale = await bridge.execute('dmt_session_reset', { target: 'leader', confirm: 'reset', commandId: 'r-2' }, leaderExec());
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, 'session_archived');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('host plugin intercepts host-retained tools before HTTP, keeps 33 fixed forms, and leaves native/team tools untouched', async () => {
  const root = tempRoot();
  try {
    const { ctx } = hostContext();
    const client = exportClient((request) => {
      if (request.toolName === 'dmt_tree') return { ok: true, result: { ok: true, data: { nodes: [{ id: 'm1', title: 'Task', status: 'todo', kind: 'impl', weight: 2, parentId: null, depth: 1 }], hasMore: false } } };
      throw new Error(`unexpected HTTP tool ${request.toolName}`);
    });
    const state = await attachHost(ctx, {
      client,
      HarnessErrorCtor: class HarnessError extends Error { constructor(message, code, opts) { super(message, opts); this.code = code; } },
      forwardHooks: false, registerTools: false, spoolPath: path.join(root, 'spool.jsonl'),
      resolveBinding: async id => bindings[id],
      workspaceRoot: root, now: () => 1700000000000,
    });
    state.sessionTokens.set('sess-leader', 'tok');
    const definitions = (await import('../adapter/tool-registry.js')).createFixedToolDefinitions({ executeTool: state.toolExecutor });
    assert.equal(definitions.length, 33);
    assert.equal(definitions.some(def => def.name === 'team_member' || def.name === 'tdb_recall'), false);
    const result = await state.toolExecutor('dmt_export', { to: 'from-plugin.md' }, leaderExec('call-plugin-1'));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.data.path, '.moss-team/exports/from-plugin.md');
    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0].toolName, 'dmt_tree');
    const replay = await state.toolExecutor('dmt_export', { to: 'from-plugin.md' }, leaderExec('call-plugin-1'));
    assert.deepEqual(replay, result);
    assert.equal(client.calls.length, 1);
    state.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('host actions refuse pre-start abort with zero side effects and export abort before rename leaves no target while same-key retry/replay stays single-effect', async () => {
  const root = tempRoot();
  try {
    const { ctx, archiveCalls, created } = hostContext();
    const client = exportClient(() => ({ ok: true, result: { ok: true, data: { nodes: [{ id: 'm1', title: 'Task', status: 'todo', kind: 'impl', weight: 2, parentId: null, depth: 1 }], hasMore: false } } }));
    const makeBridge = (fsOverrides = undefined) => createHostActionBridge(ctx, {
      config: { workspaceRoot: root }, resolveBinding: async id => bindings[id], client, sessionTokens: new Map([['sess-leader', 'tok']]), fs: fsOverrides, now: () => 1700000000000,
    });
    const bridge = makeBridge();
    const aborted = new AbortController();
    aborted.abort();
    const exportDir = path.join(root, '.moss-team', 'exports');
    const exportAborted = await bridge.execute('dmt_export', { to: 'late.md', commandId: 'abort-export' }, { ...leaderExec('abort-export'), signal: aborted.signal });
    assert.equal(exportAborted.ok, false);
    assert.equal(exportAborted.error.code, 'cancelled');
    assert.equal(client.calls.length, 0);
    assert.equal(fs.existsSync(path.join(exportDir, 'late.md')), false);
    const archiveAborted = await bridge.execute('dmt_agent_archive', { sessionId: 'sess-target', action: 'archive', commandId: 'abort-archive' }, { ...leaderExec('abort-archive'), signal: aborted.signal });
    assert.equal(archiveAborted.ok, false);
    assert.equal(archiveAborted.error.code, 'cancelled');
    assert.equal(archiveCalls.length, 0);
    const resetAborted = await bridge.execute('dmt_session_reset', { target: 'leader', confirm: 'reset', commandId: 'abort-reset' }, { ...leaderExec('abort-reset'), signal: aborted.signal });
    assert.equal(resetAborted.ok, false);
    assert.equal(resetAborted.error.code, 'cancelled');
    assert.equal(created.length, 0);

    const mid = new AbortController();
    const midBridge = makeBridge({
      open: async (file, flags, mode) => {
        const handle = await fsp.open(file, flags, mode);
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'sync') return async () => { mid.abort(); return target.sync(); };
            const value = target[property];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    });
    const midResult = await midBridge.execute('dmt_export', { to: 'mid.md', commandId: 'mid-export' }, { ...leaderExec('mid-export'), signal: mid.signal });
    assert.equal(midResult.ok, false);
    assert.equal(midResult.error.code, 'cancelled');
    assert.equal(fs.existsSync(path.join(exportDir, 'mid.md')), false);
    assert.equal(fs.existsSync(exportDir) ? fs.readdirSync(exportDir).filter(name => name.endsWith('.tmp')).length : 0, 0);

    const retry = await makeBridge().execute('dmt_export', { to: 'mid.md', commandId: 'mid-export' }, { ...leaderExec('mid-export'), signal: new AbortController().signal });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    const target = path.join(exportDir, 'mid.md');
    assert.equal(fs.existsSync(target), true);
    const ledgerFile = path.join(root, '.moss-team', 'host-actions.jsonl');
    const ledgerBeforeReplay = fs.readFileSync(ledgerFile, 'utf8');
    const statBeforeReplay = fs.statSync(target);
    const replay = await makeBridge().execute('dmt_export', { to: 'mid.md', commandId: 'mid-export' }, { ...leaderExec('mid-export'), signal: new AbortController().signal });
    assert.deepEqual(replay, retry);
    assert.equal(fs.statSync(target).mtimeMs, statBeforeReplay.mtimeMs);
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), ledgerBeforeReplay);
    const restarted = await makeBridge().execute('dmt_export', { to: 'mid.md', commandId: 'mid-export' }, { ...leaderExec('mid-export'), signal: new AbortController().signal });
    assert.deepEqual(restarted, retry);
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), ledgerBeforeReplay);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function intentFileFor(root, commandId, teamId = 'team-a', toolName = 'dmt_export') {
  const key = `${teamId}|${toolName}|${commandId}`;
  const name = crypto.createHash('sha256').update(key).digest('hex') + '.json';
  return path.join(root, '.moss-team', 'host-actions-intents', name);
}

function exportTreeClient() {
  return exportClient(() => ({ ok: true, result: { ok: true, data: { nodes: [{ id: 'm1', title: 'Task', status: 'todo', kind: 'impl', weight: 2, parentId: null, depth: 1 }], hasMore: false } } }));
}

function readLedgerEntries(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

test('export intent reconciles committed target after ledger append failure and replays once across restart and concurrent retry', async () => {
  const root = tempRoot();
  try {
    const client = exportTreeClient();
    const makeBridge = (fsOverrides = undefined) => createHostActionBridge(hostContext().ctx, {
      config: { workspaceRoot: root }, resolveBinding: async id => bindings[id], client, sessionTokens: new Map([['sess-leader', 'tok']]), fs: fsOverrides, now: () => 1700000000000,
    });
    const failLedgerOpen = { open: async (file, flags, mode) => { if (path.basename(file) === 'host-actions.jsonl') throw Object.assign(new Error('simulated ledger append failure'), { code: 'EIO' }); return fsp.open(file, flags, mode); } };
    const pending = await makeBridge(failLedgerOpen).execute('dmt_export', { to: 'atomic.md', commandId: 'atomic-1' }, leaderExec('atomic-1'));
    assert.equal(pending.ok, false);
    assert.equal(pending.error.code, 'host_action_receipt_pending');
    assert.equal(pending.error.retryable, true);
    const target = path.join(root, '.moss-team', 'exports', 'atomic.md');
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.existsSync(intentFileFor(root, 'atomic-1')), true);
    const targetBefore = fs.readFileSync(target, 'utf8');
    const statBefore = fs.statSync(target);
    const ledgerFile = path.join(root, '.moss-team', 'host-actions.jsonl');
    assert.equal(readLedgerEntries(ledgerFile).filter(item => item.kind === 'result' || item.kind === 'audit').length, 0);

    const recovered = await makeBridge().execute('dmt_export', { to: 'atomic.md', commandId: 'atomic-1' }, leaderExec('atomic-1'));
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.data.sha256, crypto.createHash('sha256').update(targetBefore).digest('hex'));
    assert.equal(fs.readFileSync(target, 'utf8'), targetBefore);
    assert.equal(fs.statSync(target).mtimeMs, statBefore.mtimeMs);
    assert.equal(fs.existsSync(intentFileFor(root, 'atomic-1')), false);
    let entries = readLedgerEntries(ledgerFile);
    assert.equal(entries.filter(item => item.kind === 'result' && item.key === 'team-a|dmt_export|atomic-1').length, 1);
    assert.equal(entries.filter(item => item.kind === 'audit' && item.key === 'team-a|dmt_export|atomic-1').length, 1);
    const ledgerAfterRecovery = fs.readFileSync(ledgerFile, 'utf8');
    const replay = await makeBridge().execute('dmt_export', { to: 'atomic.md', commandId: 'atomic-1' }, leaderExec('atomic-1'));
    assert.deepEqual(replay, recovered);
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), ledgerAfterRecovery);
    assert.equal(fs.statSync(target).mtimeMs, statBefore.mtimeMs);

    const concurrentBridge = makeBridge();
    const [first, second] = await Promise.all([
      concurrentBridge.execute('dmt_export', { to: 'same.md', commandId: 'atomic-same' }, leaderExec('atomic-same')),
      concurrentBridge.execute('dmt_export', { to: 'same.md', commandId: 'atomic-same' }, leaderExec('atomic-same')),
    ]);
    assert.equal(first.ok, true);
    assert.deepEqual(first, second);
    entries = readLedgerEntries(ledgerFile);
    assert.equal(entries.filter(item => item.kind === 'result' && item.key === 'team-a|dmt_export|atomic-same').length, 1);
    assert.equal(entries.filter(item => item.kind === 'audit' && item.key === 'team-a|dmt_export|atomic-same').length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('export intent fails closed on target hash mismatch or corrupt intent and never overwrites the target', async () => {
  for (const mode of ['target-mismatch', 'intent-corrupt']) {
    const root = tempRoot();
    try {
      const client = exportTreeClient();
      const makeBridge = (fsOverrides = undefined) => createHostActionBridge(hostContext().ctx, {
        config: { workspaceRoot: root }, resolveBinding: async id => bindings[id], client, sessionTokens: new Map([['sess-leader', 'tok']]), fs: fsOverrides, now: () => 1700000000000,
      });
      const failLedgerOpen = { open: async (file, flags, mode) => { if (path.basename(file) === 'host-actions.jsonl') throw Object.assign(new Error('simulated ledger append failure'), { code: 'EIO' }); return fsp.open(file, flags, mode); } };
      const pending = await makeBridge(failLedgerOpen).execute('dmt_export', { to: 'conflict.md', commandId: 'conflict-1' }, leaderExec('conflict-1'));
      assert.equal(pending.error.code, 'host_action_receipt_pending');
      const target = path.join(root, '.moss-team', 'exports', 'conflict.md');
      const original = fs.readFileSync(target, 'utf8');
      if (mode === 'target-mismatch') fs.writeFileSync(target, 'tampered-target\n', 'utf8');
      else fs.writeFileSync(intentFileFor(root, 'conflict-1'), '{broken', 'utf8');
      const result = await makeBridge().execute('dmt_export', { to: 'conflict.md', commandId: 'conflict-1' }, leaderExec('conflict-1'));
      assert.equal(result.ok, false);
      assert.equal(result.error.code, mode === 'target-mismatch' ? 'host_action_recovery_conflict' : 'host_action_intent_invalid');
      assert.equal(fs.readFileSync(target, 'utf8'), mode === 'target-mismatch' ? 'tampered-target\n' : original);
      assert.equal(readLedgerEntries(path.join(root, '.moss-team', 'host-actions.jsonl')).filter(item => item.kind === 'result').length, 0);
      assert.equal(fs.existsSync(intentFileFor(root, 'conflict-1')), true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('export intent completes audit-only recovery after partial ledger write and retries once after abort before rename with temp cleanup', async () => {
  const root = tempRoot();
  try {
    const client = exportTreeClient();
    const makeBridge = (fsOverrides = undefined) => createHostActionBridge(hostContext().ctx, {
      config: { workspaceRoot: root }, resolveBinding: async id => bindings[id], client, sessionTokens: new Map([['sess-leader', 'tok']]), fs: fsOverrides, now: () => 1700000000000,
    });
    const ledgerFile = path.join(root, '.moss-team', 'host-actions.jsonl');
    const partialLedgerOpen = {
      open: async (file, flags, mode) => {
        const handle = await fsp.open(file, flags, mode);
        if (path.basename(file) !== 'host-actions.jsonl') return handle;
        return new Proxy(handle, { get(target, property) {
          if (property === 'writeFile') return async (data, ...args) => {
            const firstLine = String(data).split('\n')[0];
            await target.writeFile(firstLine + '\n', ...args);
            throw Object.assign(new Error('simulated crash after result line'), { code: 'EIO' });
          };
          const value = target[property];
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      },
    };
    const pending = await makeBridge(partialLedgerOpen).execute('dmt_export', { to: 'partial.md', commandId: 'partial-1' }, leaderExec('partial-1'));
    assert.equal(pending.ok, false);
    assert.equal(pending.error.code, 'host_action_receipt_pending');
    assert.equal(fs.existsSync(intentFileFor(root, 'partial-1')), true);
    let entries = readLedgerEntries(ledgerFile);
    assert.equal(entries.filter(item => item.kind === 'result').length, 1);
    assert.equal(entries.filter(item => item.kind === 'audit').length, 0);
    const recovered = await makeBridge().execute('dmt_export', { to: 'partial.md', commandId: 'partial-1' }, leaderExec('partial-1'));
    assert.equal(recovered.ok, true);
    entries = readLedgerEntries(ledgerFile);
    assert.equal(entries.filter(item => item.kind === 'result').length, 1);
    assert.equal(entries.filter(item => item.kind === 'audit' && item.key === 'team-a|dmt_export|partial-1').length, 1);
    assert.equal(fs.existsSync(intentFileFor(root, 'partial-1')), false);
    const beforeReplay = fs.readFileSync(ledgerFile, 'utf8');
    assert.deepEqual(await makeBridge().execute('dmt_export', { to: 'partial.md', commandId: 'partial-1' }, leaderExec('partial-1')), recovered);
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), beforeReplay);

    const controller = new AbortController();
    const exportDir = path.join(root, '.moss-team', 'exports');
    let tempUnlinkAttempts = 0;
    const abortBeforeRename = {
      open: async (file, flags, mode) => {
        const handle = await fsp.open(file, flags, mode);
        if (path.basename(path.dirname(file)) !== 'host-actions-intents') return handle;
        return new Proxy(handle, { get(target, property) {
          if (property === 'sync') return async () => { const value = await target.sync(); controller.abort(); return value; };
          const value = target[property];
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      },
      unlink: async file => {
        if (path.dirname(file) === exportDir && file.endsWith('.tmp') && tempUnlinkAttempts++ === 0) throw Object.assign(new Error('simulated temp cleanup failure'), { code: 'EIO' });
        return fsp.unlink(file);
      },
    };
    const cancelled = await makeBridge(abortBeforeRename).execute('dmt_export', { to: 'retry-once.md', commandId: 'retry-once' }, { ...leaderExec('retry-once'), signal: controller.signal });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, 'cancelled');
    assert.equal(fs.existsSync(path.join(exportDir, 'retry-once.md')), false);
    assert.equal(fs.readdirSync(exportDir).filter(name => name.endsWith('.tmp')).length, 0);
    assert.equal(fs.existsSync(intentFileFor(root, 'retry-once')), false);
    const retried = await makeBridge().execute('dmt_export', { to: 'retry-once.md', commandId: 'retry-once' }, leaderExec('retry-once'));
    assert.equal(retried.ok, true);
    entries = readLedgerEntries(ledgerFile);
    assert.equal(entries.filter(item => item.kind === 'result' && item.key === 'team-a|dmt_export|retry-once').length, 1);
    assert.equal(entries.filter(item => item.kind === 'audit' && item.key === 'team-a|dmt_export|retry-once' && item.outcome === 'ok').length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('archive intent recovers archived side effect after ledger failure without repeating archive and fails closed on corrupt intent', async () => {
  const root = tempRoot();
  try {
    const ctxBundle = hostContext();
    const makeBridge = (fsOverrides = undefined) => createHostActionBridge(ctxBundle.ctx, {
      config: { workspaceRoot: root }, resolveBinding: async id => bindings[id], client: exportClient(() => ({})), sessionTokens: new Map([['sess-leader', 'tok']]), fs: fsOverrides, now: () => 1700000000000,
    });
    const failLedgerOpen = { open: async (file, flags, mode) => { if (path.basename(file) === 'host-actions.jsonl') throw Object.assign(new Error('simulated ledger append failure'), { code: 'EIO' }); return fsp.open(file, flags, mode); } };
    const pending = await makeBridge(failLedgerOpen).execute('dmt_agent_archive', { sessionId: 'sess-target', action: 'archive', commandId: 'arch-recover' }, leaderExec('arch-recover'));
    assert.equal(pending.ok, false);
    assert.equal(pending.error.code, 'host_action_receipt_pending');
    assert.equal(ctxBundle.archiveCalls.length, 1);
    assert.deepEqual(ctxBundle.archived, ['sess-target']);
    assert.equal(fs.existsSync(intentFileFor(root, 'arch-recover', 'team-a', 'dmt_agent_archive')), true);
    const ledgerFile = path.join(root, '.moss-team', 'host-actions.jsonl');
    assert.equal(readLedgerEntries(ledgerFile).filter(item => item.kind === 'result' || item.kind === 'audit').length, 0);
    const recovered = await makeBridge().execute('dmt_agent_archive', { sessionId: 'sess-target', action: 'archive', commandId: 'arch-recover' }, leaderExec('arch-recover'));
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.data.status, 'archived');
    assert.equal(recovered.data.sessionId, 'sess-target');
    assert.equal(ctxBundle.archiveCalls.length, 1);
    assert.equal(fs.existsSync(intentFileFor(root, 'arch-recover', 'team-a', 'dmt_agent_archive')), false);
    let entries = readLedgerEntries(ledgerFile);
    assert.equal(entries.filter(item => item.kind === 'result' && item.key === 'team-a|dmt_agent_archive|arch-recover').length, 1);
    assert.equal(entries.filter(item => item.kind === 'audit' && item.key === 'team-a|dmt_agent_archive|arch-recover').length, 1);
    const beforeReplay = fs.readFileSync(ledgerFile, 'utf8');
    assert.deepEqual(await makeBridge().execute('dmt_agent_archive', { sessionId: 'sess-target', action: 'archive', commandId: 'arch-recover' }, leaderExec('arch-recover')), recovered);
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), beforeReplay);
    assert.equal(ctxBundle.archiveCalls.length, 1);

    const pendingCorrupt = await makeBridge(failLedgerOpen).execute('dmt_agent_archive', { sessionId: 'sess-member', action: 'archive', commandId: 'arch-corrupt' }, leaderExec('arch-corrupt'));
    assert.equal(pendingCorrupt.error.code, 'host_action_receipt_pending');
    assert.equal(ctxBundle.archiveCalls.length, 2);
    fs.writeFileSync(intentFileFor(root, 'arch-corrupt', 'team-a', 'dmt_agent_archive'), '{broken', 'utf8');
    const corrupt = await makeBridge().execute('dmt_agent_archive', { sessionId: 'sess-member', action: 'archive', commandId: 'arch-corrupt' }, leaderExec('arch-corrupt'));
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.error.code, 'host_action_intent_invalid');
    assert.equal(ctxBundle.archiveCalls.length, 2);
    assert.equal(fs.existsSync(intentFileFor(root, 'arch-corrupt', 'team-a', 'dmt_agent_archive')), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ledger rotation failed append keeps export intent recoverable without rewriting target or duplicating receipt', async () => {
  const root = tempRoot();
  try {
    const client = exportTreeClient();
    const makeBridge = (fsOverrides = undefined) => createHostActionBridge(hostContext().ctx, {
      config: { workspaceRoot: root }, resolveBinding: async id => bindings[id], client, sessionTokens: new Map([['sess-leader', 'tok']]), fs: fsOverrides, now: () => 1700000000000,
    });
    const ledgerFile = path.join(root, '.moss-team', 'host-actions.jsonl');
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    fs.writeFileSync(ledgerFile, JSON.stringify({ kind: 'audit', pad: 'x'.repeat(2 * 1024 * 1024 + 100) }) + '\n', 'utf8');
    const failAfterRotation = { open: async (file, flags, mode) => { if (path.basename(file) === 'host-actions.jsonl') throw Object.assign(new Error('simulated crash after rotation before append'), { code: 'EIO' }); return fsp.open(file, flags, mode); } };
    const pending = await makeBridge(failAfterRotation).execute('dmt_export', { to: 'rotated.md', commandId: 'rotated-1' }, leaderExec('rotated-1'));
    assert.equal(pending.ok, false);
    assert.equal(pending.error.code, 'host_action_receipt_pending');
    assert.equal(fs.existsSync(ledgerFile + '.1'), true);
    assert.equal(fs.statSync(ledgerFile + '.1').size > 2 * 1024 * 1024, true);
    assert.equal(fs.existsSync(ledgerFile), false);
    assert.equal(fs.existsSync(intentFileFor(root, 'rotated-1')), true);
    const target = path.join(root, '.moss-team', 'exports', 'rotated.md');
    const targetBefore = fs.readFileSync(target, 'utf8');
    const statBefore = fs.statSync(target);
    const recovered = await makeBridge().execute('dmt_export', { to: 'rotated.md', commandId: 'rotated-1' }, leaderExec('rotated-1'));
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(fs.readFileSync(target, 'utf8'), targetBefore);
    assert.equal(fs.statSync(target).mtimeMs, statBefore.mtimeMs);
    assert.equal(fs.existsSync(intentFileFor(root, 'rotated-1')), false);
    assert.equal(fs.statSync(ledgerFile + '.1').size > 2 * 1024 * 1024, true);
    const entries = readLedgerEntries(ledgerFile);
    assert.equal(entries.filter(item => item.kind === 'result' && item.key === 'team-a|dmt_export|rotated-1').length, 1);
    assert.equal(entries.filter(item => item.kind === 'audit' && item.key === 'team-a|dmt_export|rotated-1').length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cross-process same-key host actions use a file lock so only one side effect and receipt are committed', async () => {
  const root = tempRoot();
  try {
    const adapterUrl = new URL('../adapter/host-actions.js', import.meta.url).href;
    const childCode = [
      'import fs from "node:fs";',
      `import { createHostActionBridge } from ${JSON.stringify(adapterUrl)};`,
      'const [root, out, commandId] = process.argv.slice(1);',
      'const client = { async callTool() { await new Promise(resolve => setTimeout(resolve, 250)); return { ok: true, result: { ok: true, data: { nodes: [{ id: "m1", title: "Task", status: "todo", kind: "impl", weight: 2, parentId: null, depth: 1 }], hasMore: false } } }; } };',
      'const ctx = { workspaceRegistry: { archivedSessionIds: [] }, sessionController: {} };',
      'const bridge = createHostActionBridge(ctx, { config: { workspaceRoot: root }, resolveBinding: async () => ({ managed: true, teamId: "team-a", role: "leader" }), client, sessionTokens: new Map([["sess-leader", "tok"]]), now: () => 1700000000000 });',
      'const result = await bridge.execute("dmt_export", { to: "cross.md", commandId }, { callId: commandId, agent: { session: { id: "sess-leader" } } });',
      'fs.writeFileSync(out, JSON.stringify(result));',
    ].join('\n');
    const runChild = (out, commandId) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, root, out, commandId], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stderr = '';
      child.stderr.on('data', data => { stderr += data.toString(); });
      child.on('error', reject);
      child.on('exit', code => { if (code !== 0) reject(new Error('child exit ' + code + ': ' + stderr)); else resolve(JSON.parse(fs.readFileSync(out, 'utf8'))); });
    });
    const outA = path.join(root, 'out-a.json');
    const outB = path.join(root, 'out-b.json');
    const [a, b] = await Promise.all([runChild(outA, 'cross-1'), runChild(outB, 'cross-1')]);
    for (const result of [a, b]) {
      if (!result.ok) {
        assert.equal(result.error.code, 'host_action_busy');
        assert.equal(result.error.retryable, true);
      }
    }
    const successes = [a, b].filter(result => result.ok);
    assert.ok(successes.length >= 1);
    if (successes.length === 2) assert.deepEqual(successes[0], successes[1]);
    const ledgerFile = path.join(root, '.moss-team', 'host-actions.jsonl');
    assert.equal(readLedgerEntries(ledgerFile).filter(item => item.kind === 'result' && item.key === 'team-a|dmt_export|cross-1').length, 1);
    assert.equal(readLedgerEntries(ledgerFile).filter(item => item.kind === 'audit' && item.key === 'team-a|dmt_export|cross-1').length, 1);
    const target = path.join(root, '.moss-team', 'exports', 'cross.md');
    const before = fs.readFileSync(target, 'utf8');
    const statBefore = fs.statSync(target);
    assert.equal(fs.existsSync(path.join(root, '.moss-team', 'host-actions.lock')), false);
    const retry = await runChild(path.join(root, 'out-c.json'), 'cross-1');
    assert.equal(retry.ok, true);
    if (successes.length >= 1) assert.deepEqual(retry, successes[0]);
    assert.equal(fs.readFileSync(target, 'utf8'), before);
    assert.equal(fs.statSync(target).mtimeMs, statBefore.mtimeMs);
    assert.equal(readLedgerEntries(ledgerFile).filter(item => item.kind === 'result' && item.key === 'team-a|dmt_export|cross-1').length, 1);
    assert.equal(readLedgerEntries(ledgerFile).filter(item => item.kind === 'audit' && item.key === 'team-a|dmt_export|cross-1').length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('session reset intent recovers create/archive result after ledger failure without creating or archiving again', async () => {
  const root = tempRoot();
  try {
    const bundle = hostContext();
    const makeBridge = (fsOverrides = undefined) => createHostActionBridge(bundle.ctx, {
      config: { workspaceRoot: root, sessionResetTitle: '新 leader 会话' }, resolveBinding: async id => bindings[id], client: exportClient(() => ({})), sessionTokens: new Map(), fs: fsOverrides, now: () => 1700000000000,
    });
    const failLedgerOpen = { open: async (file, flags, mode) => { if (path.basename(file) === 'host-actions.jsonl') throw Object.assign(new Error('simulated ledger append failure'), { code: 'EIO' }); return fsp.open(file, flags, mode); } };
    const pending = await makeBridge(failLedgerOpen).execute('dmt_session_reset', { target: 'leader', confirm: 'reset', keepSessions: ['sess-keep'], commandId: 'reset-ledger' }, leaderExec('reset-ledger'));
    assert.equal(pending.ok, false);
    assert.equal(pending.error.code, 'host_action_receipt_pending');
    assert.equal(pending.error.retryable, true);
    assert.equal(bundle.created.length, 1);
    assert.deepEqual(bundle.archived, ['sess-leader', 'sess-child', 'sess-grandchild']);
    assert.equal(bundle.renamed.length, 1);
    const intentPath = intentFileFor(root, 'reset-ledger', 'team-a', 'dmt_session_reset');
    assert.equal(fs.existsSync(intentPath), true);
    assert.equal(JSON.parse(fs.readFileSync(intentPath, 'utf8')).stage, 'executed');
    const ledgerFile = path.join(root, '.moss-team', 'host-actions.jsonl');
    assert.equal(readLedgerEntries(ledgerFile).filter(item => item.kind === 'result' || item.kind === 'audit').length, 0);
    const recovered = await makeBridge().execute('dmt_session_reset', { target: 'leader', confirm: 'reset', keepSessions: ['sess-keep'], commandId: 'reset-ledger' }, leaderExec('reset-ledger'));
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.data.status, 'reset');
    assert.equal(recovered.data.newSessionId, 'sess-new');
    assert.equal(recovered.data.archivedOld, true);
    assert.equal(bundle.created.length, 1);
    assert.equal(bundle.renamed.length, 1);
    assert.equal(bundle.archiveCalls.length, 3);
    assert.equal(fs.existsSync(intentPath), false);
    let entries = readLedgerEntries(ledgerFile);
    assert.equal(entries.filter(item => item.kind === 'result' && item.key === 'team-a|dmt_session_reset|reset-ledger').length, 1);
    assert.equal(entries.filter(item => item.kind === 'audit' && item.key === 'team-a|dmt_session_reset|reset-ledger').length, 1);
    const beforeReplay = fs.readFileSync(ledgerFile, 'utf8');
    assert.deepEqual(await makeBridge().execute('dmt_session_reset', { target: 'leader', confirm: 'reset', keepSessions: ['sess-keep'], commandId: 'reset-ledger' }, leaderExec('reset-ledger')), recovered);
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), beforeReplay);
    assert.equal(bundle.created.length, 1);
    assert.equal(bundle.archiveCalls.length, 3);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('session reset intent resumes created checkpoint after partial archive failure without duplicate create', async () => {
  const root = tempRoot();
  try {
    const bundle = hostContext();
    const originalArchive = bundle.registry.archiveSession;
    let failOldOnce = true;
    bundle.registry.archiveSession = async (id, options) => {
      if (id === 'sess-leader' && failOldOnce) {
        failOldOnce = false;
        throw new Error('simulated archive_old failure after create checkpoint');
      }
      return originalArchive.call(bundle.registry, id, options);
    };
    const makeBridge = () => createHostActionBridge(bundle.ctx, {
      config: { workspaceRoot: root, sessionResetTitle: '新 leader 会话' }, resolveBinding: async id => bindings[id], client: exportClient(() => ({})), sessionTokens: new Map(), now: () => 1700000000000,
    });
    const partial = await makeBridge().execute('dmt_session_reset', { target: 'leader', confirm: 'reset', keepSessions: ['sess-keep'], commandId: 'reset-partial' }, leaderExec('reset-partial'));
    assert.equal(partial.ok, false);
    assert.equal(partial.error.code, 'host_archive_failed');
    assert.equal(bundle.created.length, 1);
    assert.deepEqual(bundle.archived, []);
    const intentPath = intentFileFor(root, 'reset-partial', 'team-a', 'dmt_session_reset');
    assert.equal(fs.existsSync(intentPath), true);
    assert.equal(JSON.parse(fs.readFileSync(intentPath, 'utf8')).stage, 'created');
    const recovered = await makeBridge().execute('dmt_session_reset', { target: 'leader', confirm: 'reset', keepSessions: ['sess-keep'], commandId: 'reset-partial' }, leaderExec('reset-partial'));
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.data.newSessionId, 'sess-new');
    assert.equal(recovered.data.status, 'reset');
    assert.equal(bundle.created.length, 1);
    assert.deepEqual(bundle.archived, ['sess-leader', 'sess-child', 'sess-grandchild']);
    assert.equal(fs.existsSync(intentPath), false);
    const entries = readLedgerEntries(path.join(root, '.moss-team', 'host-actions.jsonl'));
    assert.equal(entries.filter(item => item.kind === 'result' && item.key === 'team-a|dmt_session_reset|reset-partial').length, 1);
    assert.equal(entries.filter(item => item.kind === 'audit' && item.key === 'team-a|dmt_session_reset|reset-partial' && item.outcome === 'ok').length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('session reset planned checkpoint and corrupt intent fail closed without replaying create', async () => {
  const root = tempRoot();
  try {
    const bundle = hostContext();
    let createAttempts = 0;
    const originalCreate = bundle.ctx.sessionController.create;
    bundle.ctx.sessionController.create = async request => {
      createAttempts += 1;
      if (createAttempts === 1) throw new Error('simulated create failure before returning session');
      return originalCreate.call(bundle.ctx.sessionController, request);
    };
    const makeBridge = () => createHostActionBridge(bundle.ctx, {
      config: { workspaceRoot: root, sessionResetTitle: '新 leader 会话' }, resolveBinding: async id => bindings[id], client: exportClient(() => ({})), sessionTokens: new Map(), now: () => 1700000000000,
    });
    const failed = await makeBridge().execute('dmt_session_reset', { target: 'leader', confirm: 'reset', keepSessions: ['sess-keep'], commandId: 'reset-planned' }, leaderExec('reset-planned'));
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'host_action_manual_reconcile_required');
    const intentPath = intentFileFor(root, 'reset-planned', 'team-a', 'dmt_session_reset');
    assert.equal(JSON.parse(fs.readFileSync(intentPath, 'utf8')).stage, 'planned');
    assert.equal(createAttempts, 1);
    const manual = await makeBridge().execute('dmt_session_reset', { target: 'leader', confirm: 'reset', keepSessions: ['sess-keep'], commandId: 'reset-planned' }, leaderExec('reset-planned'));
    assert.equal(manual.ok, false);
    assert.equal(manual.error.code, 'host_action_manual_reconcile_required');
    assert.equal(createAttempts, 1);
    assert.equal(bundle.created.length, 0);
    assert.equal(fs.existsSync(intentPath), true);
    fs.writeFileSync(intentPath, '{broken', 'utf8');
    const corrupt = await makeBridge().execute('dmt_session_reset', { target: 'leader', confirm: 'reset', keepSessions: ['sess-keep'], commandId: 'reset-planned' }, leaderExec('reset-planned'));
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.error.code, 'host_action_intent_invalid');
    assert.equal(createAttempts, 1);
    assert.equal(fs.existsSync(intentPath), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('host actions resolve real DSH services through ctx.get without direct Cordis property injection', async () => {
  const root = tempRoot();
  try {
    const bundle = hostContext();
    const ctx = {
      get(name) {
        if (name === 'workspaceRegistry') return bundle.registry;
        if (name === 'sessionController') return bundle.ctx.sessionController;
        throw new Error('unknown service');
      },
    };
    for (const name of ['workspaceRegistry', 'sessionController']) {
      Object.defineProperty(ctx, name, { get() { throw new Error(`cannot get property "${name}" without inject`); } });
    }
    const bridge = createHostActionBridge(ctx, {
      config: { workspaceRoot: root, sessionResetTitle: 'Cordis probe reset' }, resolveBinding: async id => bindings[id], client: exportClient(() => ({})), sessionTokens: new Map(), now: () => 1700000000000,
    });
    const archived = await bridge.execute('dmt_agent_archive', { sessionId: 'sess-target', action: 'archive', commandId: 'cordis-archive' }, leaderExec('cordis-archive'));
    assert.equal(archived.ok, true, JSON.stringify(archived));
    assert.equal(archived.data.status, 'archived');
    const reset = await bridge.execute('dmt_session_reset', { target: 'leader', confirm: 'reset', keepSessions: [], commandId: 'cordis-reset' }, leaderExec('cordis-reset'));
    assert.equal(reset.ok, true, JSON.stringify(reset));
    assert.equal(reset.data.status, 'reset');
    assert.equal(reset.data.newSessionId, 'sess-new');
    assert.equal(bundle.created.length, 1);
    assert.ok(bundle.archiveCalls.some(call => call.sessionId === 'sess-leader'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
