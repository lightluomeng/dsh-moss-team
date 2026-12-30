import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { normalizeWorkspaceRoot, workspaceKeyOf, workspaceTeamIdOf, readSessionWorkspace, createWorkspaceTeamService } from '../adapter/workspace-team.js';
import { attachHost } from '../adapter/host-plugin.js';

const temp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('workspace path normalization unifies case, slashes, trailing separators and spaces', () => {
  const root = temp('moss-ws-');
  const a = path.join(root, 'Alpha 目录');
  const b = path.join(root, 'Beta 子目录', '测试 B');
  fs.mkdirSync(a, { recursive: true });
  fs.mkdirSync(b, { recursive: true });
  const keyA = workspaceKeyOf(a);
  assert.equal(keyA, workspaceKeyOf(a + path.sep));
  assert.equal(keyA, workspaceKeyOf(a.replace(/\\/g, '/') + '//'));
  assert.equal(keyA, workspaceKeyOf(a.toUpperCase()));
  assert.notEqual(keyA, workspaceKeyOf(b));
  assert.equal(workspaceTeamIdOf(a), workspaceTeamIdOf(a.toUpperCase()));
  assert.match(workspaceTeamIdOf(a), /^ws-[0-9a-f]{24}$/);
  assert.notEqual(workspaceTeamIdOf(a), workspaceTeamIdOf(b));
  assert.throws(() => normalizeWorkspaceRoot(path.join(root, 'missing')), error => error.code === 'workspace_missing');
  assert.throws(() => normalizeWorkspaceRoot(''), error => error.code === 'invalid_workspace');
});

test('workspace junction resolves to the same canonical workspace key', t => {
  const root = temp('moss-ws-link-');
  const target = path.join(root, 'target');
  const link = path.join(root, 'alias');
  fs.mkdirSync(target, { recursive: true });
  try { fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); } catch { t.skip('symlink/junction unavailable'); return; }
  assert.equal(workspaceKeyOf(link), workspaceKeyOf(target));
  assert.equal(workspaceTeamIdOf(link), workspaceTeamIdOf(target));
});

test('session workspace comes from DSH session cache identity cwd and rejects traversal', () => {
  const home = temp('moss-ws-home-');
  const dir = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const workspace = path.join(temp('moss-ws-cwd-'), '目录 A');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session-A.json'), JSON.stringify({ version: 7, record: { identity: { cwd: workspace } } }));
  assert.equal(workspaceKeyOf(readSessionWorkspace('session-A', { dshHome: home })), workspaceKeyOf(workspace));
  assert.equal(readSessionWorkspace('../session-A', { dshHome: home }), null);
  assert.equal(readSessionWorkspace('session-none', { dshHome: home }), null);
});

test('workspace team service authenticates owner, sends workspace cwd and rejects host workspace mismatch', async () => {
  const root = temp('moss-ws-svc-');
  const a = path.join(root, 'Alpha 目录');
  fs.mkdirSync(a, { recursive: true });
  const home = temp('moss-ws-svc-home-');
  const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'session-A.json'), JSON.stringify({ record: { identity: { cwd: a } } }));
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      calls.push({ url: req.url, auth: req.headers.authorization, session: req.headers['x-moss-owner-session-id'], body: JSON.parse(body || '{}') });
      const key = workspaceKeyOf(JSON.parse(body).workspaceRoot);
      if (calls.length === 1) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, teamId: workspaceTeamIdOf(a), workspaceKey: key, workspaceRoot: normalizeWorkspaceRoot(a), dbPath: 'db', created: true })); }
      else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, teamId: 'ws-wrong', workspaceKey: key, workspaceRoot: normalizeWorkspaceRoot(a) })); }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const service = createWorkspaceTeamService({ baseUrl, ownerToken: 'owner-secret', dshHome: home, cacheFile: path.join(root, 'cache.json'), cacheTtlMs: 0 });
    const entry = await service.resolveForSession('session-A');
    assert.equal(entry.teamId, workspaceTeamIdOf(a));
    assert.equal(entry.workspaceKey, workspaceKeyOf(a));
    assert.equal(calls[0].url, '/v1/workspace-teams/ensure');
    assert.equal(calls[0].auth, 'Bearer owner-secret');
    assert.equal(calls[0].session, 'session-A');
    assert.equal(calls[0].body.workspaceRoot, normalizeWorkspaceRoot(a));
    assert.match(JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, 'cache.json'), 'utf8')).workspaces), new RegExp(entry.teamId));
    await assert.rejects(() => service.resolveForSession('session-A'), error => error.code === 'workspace_mismatch');
  } finally { server.close(); }
});

test('host plugin workspaceIsolation resolves per-session cwd teams and fails closed on ensure error; default mode unchanged', async () => {
  const home = temp('moss-ws-plugin-home-');
  const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(cacheDir, { recursive: true });
  const rootA = path.join(temp('moss-ws-plugin-a-'), 'Alpha 目录');
  const rootB = path.join(temp('moss-ws-plugin-b-'), 'Beta 目录');
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'session-A.json'), JSON.stringify({ record: { identity: { cwd: rootA } } }));
  fs.writeFileSync(path.join(cacheDir, 'session-B.json'), JSON.stringify({ record: { identity: { cwd: rootB } } }));
  const ensured = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/v1/workspace-teams/ensure') {
        const request = JSON.parse(body || '{}');
        ensured.push(request.workspaceRoot);
        if (request.workspaceRoot.includes('Beta')) { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'workspace_backend_down' } })); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, teamId: workspaceTeamIdOf(request.workspaceRoot), workspaceRoot: request.workspaceRoot, workspaceKey: workspaceKeyOf(request.workspaceRoot), created: true }));
        return;
      }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  class FakeClient {
    constructor() { this.bootstraps = []; }
    async bootstrap({ adapterInstanceId, bindings }) { this.bootstraps.push({ adapterInstanceId, bindings }); return { protocolVersion: '1.0', sessionTokens: Object.fromEntries(bindings.map(b => [b.sessionId, 'tok-' + b.sessionId])) }; }
  }
  try {
    const fakeClient = new FakeClient();
    const state = await attachHost({}, { client: fakeClient, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, bindings: { 'session-static': { teamId: 'team-a', role: 'leader' } }, baseUrl, workspaceIsolation: { enabled: true, ownerToken: 'owner-secret', dshHome: home } });
    const bindingA = await state.resolveBinding('session-A');
    assert.equal(bindingA.managed, true);
    assert.equal(bindingA.teamId, workspaceTeamIdOf(rootA));
    assert.equal(bindingA.role, 'leader');
    assert.equal(bindingA.workspaceKey, workspaceKeyOf(rootA));
    assert.equal(fakeClient.bootstraps.length, 1);
    assert.equal(fakeClient.bootstraps[0].bindings[0].teamId, workspaceTeamIdOf(rootA));
    await state.resolveBinding('session-A');
    assert.equal(fakeClient.bootstraps.length, 1);
    const bindingB = await state.resolveBinding('session-B');
    assert.equal(bindingB, null);
    assert.equal(await state.resolveBinding('session-unknown'), null);
    assert.equal(await state.resolveBinding('session-static'), null);
    const defaultState = await attachHost({}, { client: new FakeClient(), HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, bindings: { 'session-static': { teamId: 'team-a', role: 'leader' } } });
    const defaultBinding = await defaultState.resolveBinding('session-static');
    assert.equal(defaultBinding.teamId, 'team-a');
    assert.equal(ensured.length, 2);
    assert.equal(ensured.filter(item => item.includes('Alpha')).length, 1);
    assert.equal(ensured.filter(item => item.includes('Beta')).length, 1);
  } finally { server.close(); }
});
