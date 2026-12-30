import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDurableConstraintState, DEFAULT_PORT_RECOVERY_POLICIES } from '../constraint/durable-state.js';
import { createConstraintEngine } from '../constraint/engine.js';
import { createConstraintHostDispatcher, createHostPortBindings } from '../constraint/host-adapter.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';
import { compileRuleSet, sealRuleSet } from '../constraint/rule-set.js';
import { PortError } from '../constraint/ports.js';
import { makeRequest, ALL_CAPABILITIES } from './support/constraint-fixtures.mjs';
import { verifyMinimalAclSync } from '../host/acl.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = path.join(here, 'support', 'durable-child-worker.mjs');
const NOW = 1766500000000;
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'moss-durable-test-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const rule = (overrides = {}) => ({
  ruleId: 'moss.test.durable.timer', ruleVersion: '1.0.0', title: 'Durable timer effect', trigger: 'turn/end', scope: { roles: ['leader'] }, priority: 10,
  when: { compare: { field: 'projection.turn.receivedMemberMessages', op: 'gte', value: 1 } },
  disposition: 'warn', severity: 'medium', reasonCode: 'DURABLE_TIMER', autoExecutable: true, params: {},
  actions: [{ actionId: 'sync', type: 'moss.timer.sync', version: 1, params: { desired: 'active', reasonCode: 'DURABLE_TIMER', evidence: {} }, idempotencyKey: 'durable:${rule.ruleId}:${scope.teamId}:${request.requestId}', timeoutMs: 500 }],
  cooldown: { key: '${rule.ruleId}:${scope.teamId}', ms: 60000 },
  ...overrides,
});
const setup = ({ dataDir, clock, rules = [rule()], revision = 'moss.test.durable.v1', portHost = undefined, stateOptions = {} }) => {
  const document = sealRuleSet({ schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: revision, rules });
  const compiled = compileRuleSet(document);
  const authority = { valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'policy-durable', configRevision: compiled.configRevision ?? 4 };
  const state = createDurableConstraintState({ dataDir, now: () => clock.value, ...stateOptions });
  const engine = createConstraintEngine({ compiledRuleSet: compiled, authoritySnapshot: authority, durableState: state, portHost, now: () => clock.value });
  const request = (overrides = {}) => makeRequest(compiled, {
    requestId: 'req-durable-1', eventId: 'evt-durable-1', seq: 1, occurredAtMs: clock.value, authority,
    projection: { turn: { receivedMemberMessages: 1 } }, supports: ALL_CAPABILITIES.map(item => ({ ...item })), ...overrides,
  });
  return { compiled, authority, state, engine, request };
};
const waitForFile = async (file, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).pop());
    await sleep(40);
  }
  throw new Error('worker_marker_timeout:' + path.basename(file));
};
const effectsCount = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length : 0;
const runCrashWorker = async (mode, dataDir, root) => {
  const marker = path.join(root, `${mode}.marker`);
  const child = spawn(process.execPath, [worker, mode, dataDir, root], { cwd: path.join(here, '..'), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  try {
    const hit = await waitForFile(marker);
    process.kill(child.pid, 'SIGKILL');
    await new Promise(resolve => child.once('exit', resolve));
    return hit;
  } finally {
    if (child.exitCode === null) { try { process.kill(child.pid, 'SIGKILL'); } catch {} }
    void stderr;
  }
};
const recover = (mode, dataDir, root) => {
  const result = spawnSync(process.execPath, [worker, mode, dataDir, root], { cwd: path.join(here, '..'), encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  const lines = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
};

test('durable SQLite state uses protected WAL/FULL storage, survives reopen and never persists raw request markers', async () => {
  const dir = tempDir();
  const clock = { value: NOW };
  let h = null;
  try {
    h = setup({ dataDir: dir, clock, portHost: { async execute() { return { status: 'applied', result: { applied: true } }; } } });
    const result = await h.engine.evaluate(h.request({ payload: { marker: 'RAW_PAYLOAD_MARKER_7f90', authorization: 'Bearer RAW_REQUEST_TOKEN_8a10', text: 'RAW_PAYLOAD_BODY_MARKER_9b20' } }));
    assert.equal(result.outcome, 'warn', JSON.stringify({ code: result.error?.code, details: result.error?.details, message: result.error?.message, warnings: result.warnings }));
    assert.equal(result.actions[0].status, 'applied');
    const stats = h.state.stats();
    assert.equal(stats.receipts, 1);
    assert.equal(stats.throttleBuckets, 1);
    assert.equal(stats.requestCache, 1);
    assert.equal(stats.sequences, 1);
    assert.equal(stats.reservations, 0);
    assert.equal(stats.journalMode, 'wal');
    assert.equal(stats.synchronous, 2);
    if (process.platform === 'win32') {
      assert.equal(verifyMinimalAclSync(dir), true);
      assert.equal(verifyMinimalAclSync(path.join(dir, 'state.sqlite')), true);
    }
    await assert.rejects(async () => h.state.requestCache.set('scope', 'bad', 'fingerprint', { action: { token: 'must-not-persist' } }), error => error.code === 'DURABLE_SENSITIVE_CONTENT_REJECTED');
    await assert.rejects(async () => h.state.receiptStore.commit({ teamId: 'team-a', type: 'moss.timer.sync', version: 1, idempotencyKey: 'sensitive', fingerprint: 'fp', receipt: { receiptId: 'r', result: { body: 'must-not-persist' } }, retentionMs: 1000, nowMs: NOW }), error => error.code === 'DURABLE_SENSITIVE_CONTENT_REJECTED' || error.code === 'IDEMPOTENCY_IN_FLIGHT');
    h.state.close();
    const db = new DatabaseSync(path.join(dir, 'state.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM receipts').get().count, 1); } finally { db.close(); }
    for (const name of fs.readdirSync(dir)) {
      const raw = fs.readFileSync(path.join(dir, name));
      for (const marker of ['RAW_PAYLOAD_MARKER_7f90', 'RAW_REQUEST_TOKEN_8a10', 'RAW_PAYLOAD_BODY_MARKER_9b20']) assert.equal(raw.includes(Buffer.from(marker)), false, `${name} leaked ${marker}`);
    }
    const reopened = createDurableConstraintState({ dataDir: dir, now: () => clock.value });
    assert.equal(reopened.stats().receipts, 1);
    reopened.close();
    h = null;
  } finally { try { h?.state.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
});

test('constraint dispatcher keeps generated request and event identities unique across restarts that reuse a configured instanceId and durable directory', async () => {
  const dir = tempDir();
  let state = null;
  const binding = { managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' };
  const makeDispatcher = () => {
    state = createDurableConstraintState({ dataDir: dir });
    return createConstraintHostDispatcher({
      ruleSet: getBuiltinRuleSet(),
      constraints: { enabled: true, mode: 'enforce' },
      authorityProvider: async () => ({ authoritySeq: 9, leaderEpoch: 3, leaderMode: 'normal', policyRevision: 'policy-r9' }),
      projectionProvider: () => ({}),
      portBindings: createHostPortBindings({}),
      instanceId: 'stable-adapter-instance',
      durableState: state,
      onWarning: () => {},
    });
  };
  try {
    const firstDispatcher = makeDispatcher();
    const firstResult = await firstDispatcher.preExecute({ sessionId: 's-leader-1', binding, toolCall: { callId: 'call-1', toolName: 'dmt_list', args: {} } });
    assert.equal(firstResult.kind, 'continue', JSON.stringify(firstResult.result?.error));
    state.close();
    state = null;
    const secondDispatcher = makeDispatcher();
    const secondResult = await secondDispatcher.preExecute({ sessionId: 's-leader-1', binding, toolCall: { callId: 'call-2', toolName: 'dmt_rest_list', args: {} } });
    assert.equal(secondResult.kind, 'continue', JSON.stringify(secondResult.result?.error));
    const first = firstResult.result;
    const second = secondResult.result;
    assert.equal(first.source, 'engine');
    assert.equal(second.source, 'engine');
    assert.equal(first.outcome, 'continue');
    assert.equal(second.outcome, 'continue');
    assert.notEqual(first.requestId, second.requestId);
    assert.notEqual(firstDispatcher.requestNamespace, secondDispatcher.requestNamespace);
    for (const id of [first.requestId, second.requestId]) {
      assert.equal(id.startsWith('stable-adapter-instance-'), true);
      assert.equal(id.length <= 128, true);
      assert.match(id, /-req-\d{6}$/);
    }
    assert.equal(first.requestId.startsWith(firstDispatcher.requestNamespace + '-req-'), true);
    assert.equal(second.requestId.startsWith(secondDispatcher.requestNamespace + '-req-'), true);
    assert.equal(state.stats().requestCache, 2);
  } finally {
    try { state?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('durable receipts and request cache sanitize typed attachment path params and port results across reopen without losing replay', async () => {
  const dir = tempDir();
  const clock = { value: NOW };
  const marker = 'SECRET_PATH_MARKER_T5B_7f3a';
  const secretPath = 'C:\\Users\\private-owner\\' + marker + '\\draft.md';
  let portCalls = 0;
  let state = null;
  try {
    const attachRule = rule({
      ruleId: 'moss.test.durable.attach', ruleVersion: '1.0.0', reasonCode: 'DURABLE_ATTACH',
      when: { count: { over: 'projection.attachments.unattachedPaths', op: 'gt', value: 0 } },
      actions: [{ actionId: 'suggest', type: 'moss.attach.suggestPaths', version: 1, params: { paths: { $field: 'projection.attachments.unattachedPaths' }, evidence: {}, advisory: true }, idempotencyKey: 'durable:attach:${request.requestId}', timeoutMs: 500 }],
      requires: [{ type: 'moss.attach.suggestPaths', version: 1 }],
      cooldown: { key: '${rule.ruleId}', ms: 0 },
    });
    const portHost = { async execute(type, version, params) { portCalls += 1; assert.deepEqual(params.paths, [secretPath]); return { status: 'applied', result: { advisory: true, suggestionCount: 1, paths: params.paths } }; } };
    let h = setup({ dataDir: dir, clock, rules: [attachRule], portHost, stateOptions: { recoveryPolicies: { 'moss.attach.suggestPaths': 'replay-safe' } } });
    state = h.state;
    const request = h.request({ requestId: 'req-attach-1', eventId: 'evt-attach-1', seq: 1, projection: { attachments: { unattachedPaths: [secretPath] } } });
    const first = await h.engine.evaluate(request);
    assert.equal(first.outcome, 'warn');
    assert.equal(portCalls, 1);
    assert.equal(JSON.stringify(first).includes(marker), false, 'result actions must not expose raw path');
    const action = first.actions.find((item) => item.type === 'moss.attach.suggestPaths');
    assert.ok(action, 'action record present');
    assert.equal(JSON.stringify(action).includes(marker), false);
    assert.equal(JSON.stringify(action.params ?? {}).includes(marker), false);
    const replay = await h.engine.evaluate(request);
    assert.equal(replay.replayed, true);
    assert.equal(portCalls, 1, 'cache replay must not re-invoke port');
    assert.equal(JSON.stringify(replay).includes(marker), false);
    h.state.close(); state = null;
    for (const name of fs.readdirSync(dir)) {
      const raw = fs.readFileSync(path.join(dir, name));
      assert.equal(raw.includes(Buffer.from(marker)), false, 'no raw path marker in durable file ' + name);
      assert.equal(raw.includes(Buffer.from('private-owner')), false, 'no raw path segment in durable file ' + name);
    }
    const reopened = createDurableConstraintState({ dataDir: dir, now: () => clock.value, recoveryPolicies: { 'moss.attach.suggestPaths': 'replay-safe' } });
    state = reopened;
    const compiled = h.compiled;
    const engine2 = createConstraintEngine({ compiledRuleSet: compiled, authoritySnapshot: h.authority, durableState: reopened, portHost: { async execute() { portCalls += 1; return { status: 'applied', result: { advisory: true, suggestionCount: 1 } }; } }, now: () => clock.value });
    const replay2 = await engine2.evaluate({ ...request, occurredAtMs: clock.value });
    assert.equal(portCalls, 1, 'replay after reopen must use cached result without port call');
    assert.equal(JSON.stringify(replay2).includes(marker), false);
  } finally { try { state?.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
});

test('durable receipts and cooldown replay across close/reopen: same request cache replay, cooldown suppresses, expiry allows new effect', async () => {
  const dir = tempDir();
  const clock = { value: NOW };
  let h1 = null;
  let h2 = null;
  try {
    h1 = setup({ dataDir: dir, clock });
    const first = await h1.engine.evaluate(h1.request());
    assert.equal(first.outcome, 'warn');
    assert.equal(first.actions[0].status, 'applied');
    assert.equal(h1.engine.portHost.portLog.length, 1);
    const receiptId = first.actions[0].receiptId;
    h1.state.close();
    h1 = null;
    clock.value = NOW + 1000;
    h2 = setup({ dataDir: dir, clock });
    assert.equal(h2.state.stats().receipts, 1);
    assert.equal(h2.state.stats().throttleBuckets, 1);
    const same = await h2.engine.evaluate(h2.request({ occurredAtMs: NOW }));
    assert.equal(same.replayed, true);
    assert.equal(same.source, 'cache-replay');
    assert.equal(same.actions[0].receiptId, receiptId);
    assert.equal(h2.engine.portHost.portLog.length, 0);
    const suppressed = await h2.engine.evaluate(h2.request({ requestId: 'req-durable-2', eventId: 'evt-durable-2', seq: 2, occurredAtMs: NOW + 1000 }));
    assert.equal(suppressed.outcome, 'continue');
    assert.deepEqual(suppressed.matched, []);
    assert.equal(suppressed.skipped.some(item => item.ruleId === 'moss.test.durable.timer' && item.reason === 'suppressed_cooldown' && item.remainingMs === 59000), true);
    assert.equal(h2.engine.portHost.portLog.length, 0);
    clock.value = NOW + 60001;
    const afterExpiry = await h2.engine.evaluate(h2.request({ requestId: 'req-durable-3', eventId: 'evt-durable-3', seq: 3, occurredAtMs: NOW + 60001 }));
    assert.equal(afterExpiry.outcome, 'warn');
    assert.equal(afterExpiry.actions[0].status, 'applied');
    assert.equal(h2.engine.portHost.portLog.length, 1);
    assert.equal(h2.state.stats().receipts, 2);
    h2.state.close();
    h2 = null;
  } finally { try { h1?.state.close(); } catch {} try { h2?.state.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
});

test('durable failed action commits neither receipt nor throttle; definite failure releases reservation and later retry can apply once', async () => {
  const dir = tempDir();
  const clock = { value: NOW };
  let h = null;
  try {
    let calls = 0;
    const portHost = { async execute() { calls += 1; if (calls === 1) throw new PortError('HOST_REJECTED', 'definite reject', { retryable: false }); return { status: 'applied', result: { applied: true } }; } };
    h = setup({ dataDir: dir, clock, portHost });
    const failed = await h.engine.evaluate(h.request());
    assert.equal(failed.outcome, 'warn');
    assert.equal(failed.actions[0].status, 'failed');
    assert.equal(failed.actions[0].reasonCode, 'HOST_REJECTED');
    let stats = h.state.stats();
    assert.equal(stats.receipts, 0);
    assert.equal(stats.throttleBuckets, 0);
    assert.equal(stats.reservations, 0);
    assert.equal(stats.throttleReservations, 0);
    const retry = await h.engine.evaluate(h.request({ requestId: 'req-durable-retry', eventId: 'evt-durable-retry', seq: 2, occurredAtMs: NOW + 100 }));
    assert.equal(retry.actions[0].status, 'applied');
    assert.equal(calls, 2);
    stats = h.state.stats();
    assert.equal(stats.receipts, 1);
    assert.equal(stats.throttleBuckets, 1);
    assert.equal(stats.reservations, 0);
    h.state.close();
    h = null;
  } finally { try { h?.state.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
});

test('durable retryable port failure retries same in-flight idempotency key and commits one receipt on eventual success', async () => {
  const dir = tempDir();
  const clock = { value: NOW };
  let h = null;
  try {
    let calls = 0;
    const portHost = { async execute() { calls += 1; if (calls === 1) throw new PortError('HOST_UNAVAILABLE', 'transient', { retryable: true }); return { status: 'applied', result: { applied: true } }; } };
    const retrying = rule({ retry: { maxAttempts: 2, backoffMs: 0 } });
    h = setup({ dataDir: dir, clock, portHost, rules: [retrying], revision: 'moss.test.durable.retry.v1' });
    const result = await h.engine.evaluate(h.request());
    assert.equal(result.actions[0].status, 'applied');
    assert.equal(result.actions[0].attempts, 2);
    assert.equal(calls, 2);
    assert.equal(h.state.stats().receipts, 1);
    assert.equal(h.state.stats().inflight, 0);
    h.state.close();
    h = null;
  } finally { try { h?.state.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
});

test('real child process crashes before attempt, before effect, after effect before receipt, and after receipt before throttle recover without duplicate effect', async () => {
  const root = tempDir();
  try {
    const reserved = { mode: 'after-reservation', dir: path.join(root, 'reserved'), effects: path.join(root, 'timer-effects.jsonl') };
    reserved.stateDir = reserved.dir; fs.mkdirSync(reserved.dir, { recursive: true });
    const stageReserved = await runCrashWorker('after-reservation', reserved.dir, root);
    assert.equal(stageReserved.stage, 'reserved-before-begin-attempt');
    assert.equal(effectsCount(reserved.effects), 0);
    const recoverReserved = recover('recover-timer-after-reservation', reserved.dir, root);
    assert.equal(recoverReserved.actions[0].status, 'applied');
    assert.equal(recoverReserved.portCalls, 1);
    assert.equal(recoverReserved.effects, 1);
    assert.equal(recoverReserved.stats.reservations, 0);

    fs.rmSync(reserved.effects, { force: true });
    const beforeDir = path.join(root, 'before-effect'); fs.mkdirSync(beforeDir, { recursive: true });
    const stageBefore = await runCrashWorker('before-effect', beforeDir, root);
    assert.equal(stageBefore.stage, 'inflight-before-port-effect');
    assert.equal(effectsCount(reserved.effects), 0);
    const recoverBefore = recover('recover-timer-before-effect', beforeDir, root);
    assert.equal(recoverBefore.actions[0].status, 'applied');
    assert.equal(recoverBefore.portCalls, 1);
    assert.equal(recoverBefore.effects, 1);
    assert.equal(recoverBefore.stats.receipts, 1);
    assert.equal(recoverBefore.stats.inflight, 0);
    fs.rmSync(reserved.effects, { force: true });

    const afterDir = path.join(root, 'after-effect'); fs.mkdirSync(afterDir, { recursive: true });
    const stageAfter = await runCrashWorker('after-effect-before-commit', afterDir, root);
    assert.equal(stageAfter.stage, 'effect-observed-before-receipt-commit');
    assert.equal(effectsCount(reserved.effects), 1);
    const recoverAfter = recover('recover-timer-after-effect-before-commit', afterDir, root);
    assert.equal(recoverAfter.actions[0].status, 'noop');
    assert.equal(recoverAfter.portCalls, 1);
    assert.equal(recoverAfter.effects, 1);
    assert.equal(recoverAfter.stats.receipts, 1);
    assert.equal(recoverAfter.stats.inflight, 0);
    fs.rmSync(reserved.effects, { force: true });

    const throttleDir = path.join(root, 'after-receipt'); fs.mkdirSync(throttleDir, { recursive: true });
    const stageThrottle = await runCrashWorker('after-receipt-before-throttle', throttleDir, root);
    assert.equal(stageThrottle.stage, 'receipt-committed-before-throttle-commit');
    assert.equal(effectsCount(reserved.effects), 1);
    const recoverThrottle = recover('recover-timer-after-receipt-before-throttle', throttleDir, root);
    assert.equal(recoverThrottle.actions[0].status, 'replayed');
    assert.equal(recoverThrottle.portCalls, 0);
    assert.equal(recoverThrottle.effects, 1);
    assert.equal(recoverThrottle.stats.receipts, 1);
    assert.equal(recoverThrottle.stats.throttleBuckets, 1);
    assert.equal(recoverThrottle.stats.throttleReservations, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('non-idempotent notify after-effect crash is not resent on restart and fails closed with outcome unknown', async () => {
  const root = tempDir();
  try {
    const dir = path.join(root, 'notify'); fs.mkdirSync(dir, { recursive: true });
    const stage = await runCrashWorker('notify-after-effect-before-commit', dir, root);
    assert.equal(stage.stage, 'effect-observed-before-receipt-commit');
    const effects = path.join(root, 'notify-effects.jsonl');
    assert.equal(effectsCount(effects), 1);
    const recovered = recover('recover-notify-after-effect-before-commit', dir, root);
    assert.equal(recovered.outcome, 'error');
    assert.equal(recovered.errorCode, 'IDEMPOTENCY_OUTCOME_UNKNOWN');
    assert.equal(recovered.portCalls, 0);
    assert.equal(effectsCount(effects), 1);
    assert.equal(recovered.stats.receipts, 0);
    assert.equal(recovered.stats.inflight, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('durable concurrent evaluations write one effect and one receipt; exclusive state lock rejects second live opener', async () => {
  const dir = tempDir();
  const clock = { value: NOW };
  let h = null;
  let other = null;
  try {
    let calls = 0;
    const portHost = { async execute() { calls += 1; await sleep(25); return { status: 'applied', result: { applied: true } }; } };
    h = setup({ dataDir: dir, clock, portHost });
    assert.throws(() => createDurableConstraintState({ dataDir: dir, now: () => clock.value }), error => error.code === 'CONSTRAINT_STATE_LOCKED');
    const first = h.engine.evaluate(h.request({ requestId: 'req-concurrent-a', eventId: 'evt-concurrent-a', seq: 1 }));
    const second = h.engine.evaluate(h.request({ requestId: 'req-concurrent-a', eventId: 'evt-concurrent-a', seq: 1 }));
    const [a, b] = await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.equal([a.replayed, b.replayed].sort().join(','), 'false,true');
    assert.equal(a.actions[0].status, 'applied');
    assert.equal(b.actions[0].status, 'applied');
    assert.equal(h.state.stats().receipts, 1);
    assert.equal(h.state.stats().reservations, 0);
    assert.equal(h.state.stats().inflight, 0);
    h.state.close();
    h = null;
    other = createDurableConstraintState({ dataDir: dir, now: () => clock.value });
    assert.equal(other.stats().receipts, 1);
    other.close();
    other = null;
  } finally { try { h?.state.close(); } catch {} try { other?.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
});

test('durable storage fails closed on missing path, corrupt database, closed state and conflicting in-memory store; never silently falls back', async () => {
  const dir = tempDir();
  const clock = { value: NOW };
  let state = null;
  try {
    const document = sealRuleSet({ schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: 'moss.test.durable.fail.v1', rules: [rule()] });
    const compiled = compileRuleSet(document);
    const authority = { valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'policy-durable', configRevision: compiled.configRevision ?? 4 };
    assert.throws(() => createConstraintEngine({ compiledRuleSet: compiled, authoritySnapshot: authority, durable: true }), error => error.code === 'CONSTRAINT_STATE_PATH_REQUIRED');
    state = createDurableConstraintState({ dataDir: dir, now: () => clock.value });
    assert.throws(() => createConstraintEngine({ compiledRuleSet: compiled, authoritySnapshot: authority, durableState: state, receiptStore: new Map() }), error => error.code === 'CONSTRAINT_DURABLE_CONFIG_CONFLICT');
    const h = setup({ dataDir: path.join(dir, 'closed'), clock });
    h.state.close();
    const result = await h.engine.evaluate(h.request());
    assert.equal(result.outcome, 'error');
    assert.equal(result.error.code, 'CONSTRAINT_STATE_CLOSED');
    assert.equal(h.engine.portHost.portLog.length, 0);
    state.close();
    state = null;
    const corruptDir = path.join(dir, 'corrupt'); fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'state.sqlite'), 'this is not a sqlite database');
    assert.throws(() => createDurableConstraintState({ dataDir: corruptDir, now: () => clock.value }), error => error.code === 'CONSTRAINT_STATE_CORRUPT' || error.code === 'CONSTRAINT_STATE_UNAVAILABLE');
    assert.equal(fs.existsSync(path.join(corruptDir, 'constraint-state.lock')), false);
  } finally { try { state?.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
});

test('durable request cache and sequence survive restart; conflicting requestId and stale/duplicate sequence still fail closed', async () => {
  const dir = tempDir();
  const clock = { value: NOW };
  let h1 = null;
  let h2 = null;
  try {
    let h2Calls = 0;
    h1 = setup({ dataDir: dir, clock, portHost: { async execute() { return { status: 'applied', result: { applied: true } }; } } });
    const first = await h1.engine.evaluate(h1.request({ seq: 5, eventId: 'evt-durable-5' }));
    assert.equal(first.actions[0].status, 'applied');
    h1.state.close();
    h1 = null;
    h2 = setup({ dataDir: dir, clock, portHost: { async execute() { h2Calls += 1; return { status: 'applied', result: { applied: true } }; } } });
    assert.equal(h2.state.stats().requestCache, 1);
    assert.equal(h2.state.stats().sequences, 1);
    const replay = await h2.engine.evaluate(h2.request({ seq: 5, eventId: 'evt-durable-5' }));
    assert.equal(replay.replayed, true);
    assert.equal(replay.source, 'cache-replay');
    assert.equal(h2Calls, 0);
    const conflict = await h2.engine.evaluate(h2.request({ seq: 5, eventId: 'evt-durable-5', projection: { turn: { receivedMemberMessages: 2 } } }));
    assert.equal(conflict.outcome, 'error');
    assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
    const duplicateSeq = await h2.engine.evaluate(h2.request({ requestId: 'req-durable-new', eventId: 'evt-durable-new', seq: 5, projection: { turn: { receivedMemberMessages: 2 } } }));
    assert.equal(duplicateSeq.outcome, 'error');
    assert.equal(duplicateSeq.error.code, 'OUT_OF_ORDER_EVENT');
    const stale = await h2.engine.evaluate(h2.request({ requestId: 'req-durable-old', eventId: 'evt-durable-old', seq: 4 }));
    assert.equal(stale.outcome, 'error');
    assert.equal(stale.error.code, 'STALE_EVENT');
    const next = await h2.engine.evaluate(h2.request({ requestId: 'req-durable-2', eventId: 'evt-durable-2', seq: 6, occurredAtMs: clock.value + 60001 }));
    assert.equal(next.outcome, 'warn');
    assert.equal(next.actions[0].status, 'applied');
    assert.equal(h2.state.stats().sequences, 1);
    h2.state.close();
    h2 = null;
  } finally { try { h1?.state.close(); } catch {} try { h2?.state.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
});

test('durable per-port recovery policy registry is explicit and overridable; sensitive port result is rejected fail-closed', async () => {
  assert.equal(DEFAULT_PORT_RECOVERY_POLICIES['moss.prompt.inject'], 'replay-safe');
  assert.equal(DEFAULT_PORT_RECOVERY_POLICIES['moss.timer.sync'], 'replay-safe');
  assert.equal(DEFAULT_PORT_RECOVERY_POLICIES['moss.context.archive'], 'replay-safe');
  assert.equal(DEFAULT_PORT_RECOVERY_POLICIES['moss.context.pruneToolResults'], 'replay-safe');
  assert.equal(DEFAULT_PORT_RECOVERY_POLICIES['moss.context.compact'], 'replay-safe');
  assert.equal(DEFAULT_PORT_RECOVERY_POLICIES['moss.member.readyToRest'], 'replay-safe');
  assert.equal(DEFAULT_PORT_RECOVERY_POLICIES['moss.tool.restrict'], 'replay-safe');
  assert.equal(DEFAULT_PORT_RECOVERY_POLICIES['moss.notify.send'], 'no-retry');
  assert.equal(DEFAULT_PORT_RECOVERY_POLICIES['moss.attach.suggestPaths'], 'no-retry');
  assert.equal(DEFAULT_PORT_RECOVERY_POLICIES['moss.unknown.future'], undefined);
  const dir = tempDir();
  const clock = { value: NOW };
  let h = null;
  try {
    h = setup({ dataDir: dir, clock, portHost: { async execute() { return { status: 'applied', result: { token: 'PORT_SECRET_MUST_NOT_PERSIST', body: 'RAW_BODY_MUST_NOT_PERSIST' } }; } } });
    const result = await h.engine.evaluate(h.request());
    assert.equal(result.outcome, 'error');
    assert.equal(result.error.code, 'DURABLE_SENSITIVE_CONTENT_REJECTED');
    assert.equal(h.state.stats().receipts, 0);
    assert.equal(h.state.stats().inflight, 1);
    h.state.close();
    for (const name of fs.readdirSync(dir)) {
      const raw = fs.readFileSync(path.join(dir, name));
      assert.equal(raw.includes(Buffer.from('PORT_SECRET_MUST_NOT_PERSIST')), false);
      assert.equal(raw.includes(Buffer.from('RAW_BODY_MUST_NOT_PERSIST')), false);
    }
    h = null;
    const override = createDurableConstraintState({ dataDir: path.join(dir, 'override'), recoveryPolicies: { 'moss.notify.send': 'replay-safe' }, now: () => clock.value });
    assert.equal(override.policyFor('moss.notify.send'), 'replay-safe');
    assert.equal(override.policyFor('moss.attach.suggestPaths'), 'no-retry');
    override.close();
  } finally { try { h?.state.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
});
