import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { mapDetailPayload } from '../adapter/legacy-ui-bff.js';
import { verifyCopyPatchManifest } from '../dsh-ui/replay-copy-patches.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const repo = path.resolve(nodeDir, '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('m160 legacy model settings: rc.4 model directory scope is captured with remote.models while original component and fallback stay intact', () => {
  const source = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  assert.equal(source.includes('const runtime = { sessions, modelDirectories: null, remote: null };'), true);
  assert.equal(source.includes('ctx.inject(["modelDirectories", "remote", "remote.models", "remote.session", "remote.subagents"], (modelScope) => {'), true);
  assert.equal(source.includes('runtime.modelDirectories = serviceOf(injected, "modelDirectories") ?? serviceOf(ctx, "modelDirectories");'), true);
  assert.equal(source.includes('runtime.remote = serviceOf(injected, "remote") ?? serviceOf(ctx, "remote");'), true);
  assert.equal(source.includes('const modelDirectories = readService("modelDirectories");'), false);
  assert.equal(source.includes('const remote = readService("remote");'), false);
  for (const marker of ['function TeamModelSettingsDialog(', 'data-moss-team-model-dialog', 'data-moss-team-model-select']) assert.equal(source.includes(marker), true, marker);
  const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));
  assert.equal(manifest.patches.length, 57);
  assert.equal(manifest.patches.reduce((total, patch) => total + patch.edits.length, 0), 189);
  const m160 = manifest.patches[6];
  assert.equal(m160.id, 'rc4-model-directory-scope-injection');
  assert.equal(m160.audit, 'complete_replay_block_not_marker');
  assert.equal(m160.edits.length, 2);
  assert.equal(m160.edits.every(edit => edit.old.length > 0 && edit.new.length > 0 && edit.occurrences === 1), true);
  assert.equal(manifest.patches.every(patch => patch.edits.length > 0 && patch.edits.every(edit => edit.old.length > 0 && typeof edit.new === 'string' && edit.occurrences >= 1)), true);
  const baseline = 'D:/DEV/yunshu-station/Copilots/dsh-plugins/dsh-moss-team/ui/lib/client.js';
  if (fs.existsSync(baseline)) {
    const verified = verifyCopyPatchManifest(fs.readFileSync(baseline, 'utf8'), manifest);
    assert.equal(verified.patches, 57);
    assert.equal(verified.edits, 189);
    assert.equal(verified.sha256, manifest.patchedSha256);
    assert.equal(verified.bytes, manifest.patchedBytes);
  }
});

test('m160 blockReason detail mapping preserves persisted Host reason and legacy blocked event context', () => {
  const hostDetail = {
    core: { id: 'm1.1', title: '受阻任务', status: 'todo', kind: 'impl', weight: 4, blocked: true, blockReason: '等待确认后续步骤', agent: 'developer-1', updatedAt: '2026-12-26T14:00:00.000Z', treeDigest: { parentId: 'm1', childrenCount: 0, openChildrenCount: 0 } },
    detail: '详情正文',
    events: { items: [{ eventId: 'e2', type: 'task.blocked', at: '2026-12-26T14:00:00.000Z', by: 'user:owner', preview: '等待确认后续步骤' }], hasMore: false, nextCursor: null },
    comments: { items: [] }, children: [], refs: [],
  };
  const mapped = mapDetailPayload(hostDetail, []);
  assert.equal(mapped.node.block, true);
  assert.equal(mapped.node.blockReason, '等待确认后续步骤');
  assert.equal(mapped.node.events.items[0].type, 'blocked');
  assert.equal(mapped.node.events.items[0].comment, '等待确认后续步骤');
  assert.equal(mapped.node.events.items[0].blockReason, '等待确认后续步骤');
  const cleared = mapDetailPayload({ ...hostDetail, core: { ...hostDetail.core, blocked: false, blockReason: null }, events: { items: [{ eventId: 'e3', type: 'task.unblocked', at: '2026-12-26T14:01:00.000Z', by: 'user:owner', preview: '已确认' }], hasMore: false, nextCursor: null } }, []);
  assert.equal(cleared.node.block, false);
  assert.equal(cleared.node.blockReason, null);
  assert.equal(cleared.node.events.items.some(item => item.type === 'blocked'), false);
});

function loadGate() {
  const source = fs.readFileSync(path.join(nodeDir, 'client-gate-entry.js'), 'utf8');
  let definition = null;
  const sandbox = { console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, URL, Date, Promise };
  sandbox.window = { __ModuleLoader__: { load(value) { definition = value; } }, addEventListener() {} };
  sandbox.document = { hidden: false, addEventListener() {} };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { exports: definition.factory(() => { throw new Error('no require'); }), sandbox };
}

test('m160 gate verifies twice quickly on the initial verifying state without faking readiness and still blocks failures', async t => {
  const { exports: gateExports, sandbox } = loadGate();
  const blocks = new Map();
  const blockApi = { storeFor: id => ({ getSnapshot: () => blocks.get(id) }), set: (id, value) => { if (value === undefined) blocks.delete(id); else blocks.set(id, value); } };
  let authorityCalls = 0;
  let healthy = true;
  const calls = [];
  const fetchImpl = async url => {
    const target = String(url);
    if (target.includes('/moss-team/client/leader-sessions')) return { status: 200, json: async () => ({ leaders: ['sess-leader'] }) };
    if (target.includes('/moss-team/client/health')) return { status: 200, json: async () => ({ status: 'ready' }) };
    if (target.includes('/moss-team/client/authority')) {
      authorityCalls += 1;
      calls.push(Date.now());
      if (!healthy) return { status: 403, json: async () => ({ code: 'authority_unavailable' }) };
      return { status: 200, json: async () => ({ sessionId: 'sess-leader', role: 'leader', initialized: true, authorizable: true, code: 'authorizable', authoritySeq: 3, leaderEpoch: 4, leaderSessionId: 'sess-leader' }) };
    }
    throw new Error('unexpected ' + target);
  };
  sandbox.fetch = fetchImpl;
  let dispose = () => {};
  const ctx = { conversation: { blocks: blockApi }, sessions: { list: { getSnapshot: () => ({ ids: ['sess-leader'] }), subscribe: () => () => {} } }, effect(fn) { dispose = fn() ?? dispose; return () => {}; }, on() { return () => {}; } };
  t.after(() => dispose());
  const started = Date.now();
  const api = gateExports.apply(ctx, { stableSuccesses: 2, intervalMs: 5000, failureIntervalMs: 20, verificationIntervalMs: 30, leaderPollMs: 50, fetchTimeoutMs: 500 });
  try {
    let ready = false;
    for (let i = 0; i < 180; i++) {
      const gate = api.gates.get('sess-leader');
      if (gate && gate.state.blocked === false && gate.state.lastCode === 'ready') { ready = true; break; }
      await sleep(10);
    }
    assert.equal(ready, true);
    assert.ok(Date.now() - started < 1000, 'initial verification should not wait the 5s steady interval');
    assert.ok(authorityCalls >= 2, 'readiness still requires consecutive authoritative checks');
    assert.equal(blocks.has('sess-leader'), false);
    healthy = false;
    api.gates.get('sess-leader').refresh();
    let reblocked = false;
    for (let i = 0; i < 120; i++) {
      const gate = api.gates.get('sess-leader');
      if (gate && gate.state.blocked === true) { reblocked = true; break; }
      await sleep(10);
    }
    assert.equal(reblocked, true);
    assert.equal(blocks.get('sess-leader')?.reason, gateExports.__test.ownReasons[3]);
  } finally { api.gates.get('sess-leader')?.stop(); }
});
