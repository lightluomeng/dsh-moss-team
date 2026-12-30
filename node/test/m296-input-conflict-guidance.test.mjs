import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

function gateHarness({ sessionId, leaderSessionId, authority }) {
  const blocks = new Map();
  const blockApi = { storeFor: id => ({ getSnapshot: () => blocks.get(id) }), set: (id, value) => { if (value === undefined) blocks.delete(id); else blocks.set(id, value); } };
  const state = { authority };
  const fetchImpl = async url => {
    const target = String(url);
    if (target.includes('/moss-team/client/leader-sessions')) return { status: 200, json: async () => ({ leaders: [leaderSessionId] }) };
    if (target.includes('/moss-team/client/health')) return { status: 200, json: async () => ({ status: 'ready' }) };
    if (target.includes('/moss-team/client/authority')) return { status: 200, json: async () => state.authority };
    throw new Error('unexpected ' + target);
  };
  return { blocks, blockApi, state, fetchImpl };
}

test('m296 gate conflict: displaced leader sees conflict guidance in the composer block and recovers once authorized again', async t => {
  const { exports: gateExports, sandbox } = loadGate();
  const sessionId = 'session-cb7f7ddd-leader';
  const otherLeader = 'session-12439c1b-usurper';
  const harness = gateHarness({ sessionId, leaderSessionId: sessionId, authority: null });
  harness.state.authority = { sessionId, role: 'leader', initialized: true, authorizable: false, code: 'authority_stale', flags: ['leader_mismatch'], authoritySeq: 5, leaderEpoch: 4, leaderSessionId: otherLeader };
  sandbox.fetch = harness.fetchImpl;
  let dispose = () => {};
  const ctx = { conversation: { blocks: harness.blockApi }, sessions: { list: { getSnapshot: () => ({ ids: [sessionId] }), subscribe: () => () => {} } }, effect(fn) { dispose = fn() ?? dispose; return () => {}; }, on() { return () => {}; } };
  t.after(() => dispose());
  const api = gateExports.apply(ctx, { stableSuccesses: 2, intervalMs: 40, failureIntervalMs: 20, verificationIntervalMs: 20, leaderPollMs: 30, fetchTimeoutMs: 500 });
  try {
    let conflictSeen = false;
    for (let i = 0; i < 200; i++) {
      const gate = api.gates.get(sessionId);
      if (gate && gate.state.conflict === 'leader_lost' && harness.blocks.has(sessionId)) { conflictSeen = true; break; }
      await sleep(10);
    }
    assert.equal(conflictSeen, true, 'displaced leader should enter leader_lost conflict');
    const gate = api.gates.get(sessionId);
    assert.equal(gate.state.blocked, true);
    assert.equal(gate.state.blockedCode, 'authority_stale');
    assert.equal(gate.state.conflictLeaderSessionId, otherLeader);
    const reason = harness.blocks.get(sessionId).reason;
    assert.equal(reason.startsWith('会话冲突：'), true, reason);
    assert.equal(reason.includes('session-12439c1b…'), true, reason);
    assert.equal(reason.includes('回到当前 leader 会话'), true, reason);
    assert.equal(gateExports.__test.isOwnReason(reason), true);

    harness.state.authority = { sessionId, role: 'leader', initialized: true, authorizable: true, code: 'authorizable', flags: [], authoritySeq: 6, leaderEpoch: 5, leaderSessionId: sessionId };
    gate.refresh();
    let recovered = false;
    for (let i = 0; i < 200; i++) {
      if (gate.state.blocked === false && gate.state.conflict === null && !harness.blocks.has(sessionId)) { recovered = true; break; }
      await sleep(10);
    }
    assert.equal(recovered, true, 'conflict block must clear once authority is verified again');
    assert.equal(gate.state.blockedCode, null);
  } finally { api.gates.get(sessionId)?.stop(); }
});

test('m296 gate conflict: role conflict and unavailable authority are told apart in the composer block', async t => {
  const { exports: gateExports, sandbox } = loadGate();
  const sessionId = 'session-member-bound-leader';
  const harness = gateHarness({ sessionId, leaderSessionId: sessionId, authority: null });
  harness.state.authority = { sessionId, role: 'leader', initialized: true, authorizable: false, code: 'authority_stale', flags: ['binding_role_conflict'], authoritySeq: 9, leaderEpoch: 3, leaderSessionId: 'session-other' };
  sandbox.fetch = harness.fetchImpl;
  let dispose = () => {};
  const ctx = { conversation: { blocks: harness.blockApi }, sessions: { list: { getSnapshot: () => ({ ids: [sessionId] }), subscribe: () => () => {} } }, effect(fn) { dispose = fn() ?? dispose; return () => {}; }, on() { return () => {}; } };
  t.after(() => dispose());
  const api = gateExports.apply(ctx, { stableSuccesses: 2, intervalMs: 40, failureIntervalMs: 20, verificationIntervalMs: 20, leaderPollMs: 30, fetchTimeoutMs: 500 });
  try {
    let roleConflict = false;
    for (let i = 0; i < 200; i++) {
      const gate = api.gates.get(sessionId);
      if (gate && gate.state.conflict === 'role_conflict' && harness.blocks.has(sessionId)) { roleConflict = true; break; }
      await sleep(10);
    }
    assert.equal(roleConflict, true);
    const reason = harness.blocks.get(sessionId).reason;
    assert.equal(reason.startsWith('会话冲突：'), true, reason);
    assert.equal(reason.includes('角色与当前 leader 绑定冲突'), true, reason);

    harness.state.authority = { sessionId, role: 'leader', initialized: true, authorizable: false, code: 'authority_unavailable', flags: ['authority_unbound'], authoritySeq: 9, leaderEpoch: 3 };
    api.gates.get(sessionId).refresh();
    let unavailable = false;
    for (let i = 0; i < 200; i++) {
      const gate = api.gates.get(sessionId);
      if (gate && gate.state.blockedCode === 'authority_unavailable' && gate.state.conflict === null) { unavailable = true; break; }
      await sleep(10);
    }
    assert.equal(unavailable, true);
    assert.equal(harness.blocks.get(sessionId).reason, gateExports.__test.ownReasons[3]);
  } finally { api.gates.get(sessionId)?.stop(); }
});

test('m296 gate conflict: conflict kinds map only from authority conflict codes and flags', () => {
  const { exports: gateExports } = loadGate();
  const pure = gateExports.__test;
  assert.equal(pure.conflictKindOf('leader_session_changed', []), 'leader_lost');
  assert.equal(pure.conflictKindOf('authority_stale', ['leader_mismatch']), 'leader_lost');
  assert.equal(pure.conflictKindOf('authority_stale', ['leader_epoch_changed']), 'leader_epoch_changed');
  assert.equal(pure.conflictKindOf('authority_stale', ['binding_role_conflict']), 'role_conflict');
  assert.equal(pure.conflictKindOf('binding_role_mismatch', []), 'role_conflict');
  assert.equal(pure.conflictKindOf('authority_stale', []), null);
  assert.equal(pure.conflictKindOf('authority_unavailable', ['authority_unbound']), null);
  assert.equal(pure.conflictKindOf('authority_http_404', []), null);
  assert.equal(pure.conflictKindOf('authority_unknown', []), null);
  const lost = pure.conflictReasonOf('leader_lost', 'session-0123456789abcdef-tail', 'session-a');
  assert.equal(lost.includes('session-01234567…'), true, lost);
  assert.equal(pure.conflictKindOf('authority_stale', ['leader_mismatch']), 'leader_lost');
  const epoch = pure.conflictReasonOf('leader_epoch_changed', null, 'session-a');
  assert.equal(epoch.startsWith(pure.CONFLICT_PREFIX), true);
  assert.equal(epoch.includes('刷新本页'), true);
  assert.equal(pure.conflictReasonOf(null, null, 'session-a'), pure.ownReasons[3]);
  assert.equal(pure.isOwnReason(pure.ownReasons[3]), true);
  assert.equal(pure.isOwnReason(lost), true);
  assert.equal(pure.isOwnReason('其他插件写入的阻断原因'), false);
  assert.equal(pure.isOwnReason(undefined), false);
});
