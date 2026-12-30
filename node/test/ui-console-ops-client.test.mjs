import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBrowserOpsClient,
  toOpsError,
  isSafeOpsId,
  normalizeOpsHealth,
  normalizeOpsInventory,
  normalizeOpsRecovery,
  normalizeOpsBackups,
  normalizeOpsExports,
  normalizeOpsVerifyResult,
  normalizeOpsRestorePreview,
  normalizeOpsRestoreResult,
  normalizeOpsCleanupResult,
  normalizeOpsBackupCreateResult,
  normalizeOpsExportCreateResult,
  OPS_CONTRACT
} from '../ui/ops-client.js';
import { uiErrorMessage } from '../ui/errors.js';

function jsonResponse(body, { status = 200 } = {}) {
  return { ok: status >= 200 && status < 300, status, async text() { return typeof body === 'string' ? body : JSON.stringify(body); } };
}

test('browser ops client uses frozen owner-only paths, same-origin and no browser tokens', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/backups/') && url.endsWith('/verify?teamId=team-1')) return jsonResponse({ ok: true, coreValid: true, degraded: false, state: 'verified', errors: [], warnings: [], missingMaterialRefs: [], executed: false });
    if (url.includes('/restores/preview')) return jsonResponse({ ok: true, backupId: 'b1', teamId: 'team-1', canApply: true, coreValid: true, degraded: false, state: 'ready-to-restore', proposedIncarnation: 'inc-new', currentIncarnation: 'inc-old', errors: [], warnings: [], executed: false });
    if (url.includes('/restores/apply')) return jsonResponse({ ok: true, applied: true, backupId: 'b1', teamId: 'team-1', incarnation: 'inc-new', previousIncarnation: 'inc-old', degraded: false, state: 'restored', tokensInvalidated: true, snapshotRequired: true, warnings: [], executed: true });
    if (url.includes('/cleanup')) return jsonResponse({ ok: true, mode: 'backups', removed: 2, kept: 2, protected: 1, failed: 0, removedIds: ['old-1', 'old-2'], executed: true });
    if (url.includes('/exports') && init.method === 'POST') return jsonResponse({ ok: true, job: { exportId: 'e1', teamId: 'team-1', commandId: 'cmd-1', format: 'jsonl', state: 'queued', attempts: 0, maxAttempts: 3, maxRows: 100, maxBytes: 1024, rowCount: 0, bytes: 0, restricted: true, source: 'inventory-summary-only' }, executed: true });
    if (url.includes('/exports')) return jsonResponse({ items: [], count: 0 });
    if (url.includes('/backups') && init.method === 'POST') return jsonResponse({ ok: true, backup: { backupId: 'b-new', teamId: 'team-1', createdAtMs: 1, dbSchemaVersion: 3, incarnation: 'inc-1', sourceAuthoritySeq: 2, leaderEpoch: 1, grainRows: 4, fileCount: 2, totalBytes: 200, materials: [], includesOutboxLedgerProof: true }, executed: true });
    if (url.includes('/backups')) return jsonResponse({ items: [], count: 0 });
    if (url.includes('/health')) return jsonResponse({ teamId: 'team-1', status: 'ready', code: 'ready', retryable: false, coreReady: true, degraded: false, reason: 'ready', backupBarrierActive: false, legacyBoardDetected: false, schemaVersion: 3, incarnation: 'inc-1', recovery: null });
    if (url.includes('/inventory')) return jsonResponse({ teamId: 'team-1', capturedAtMs: 1, schemaVersion: 3, incarnation: 'inc-1', lastShutdown: 'clean', journalMode: 'wal', grainRows: 4, walSizeBytes: 10, dbSizeBytes: 128, tables: ['grain_state'], grainStateCounts: { team: 1 }, migrationVersions: [1, 2], legacyBoardDetected: false });
    return jsonResponse({ teamId: 'team-1', incarnation: 'inc-1', backupId: 'b1', phase: 'active', tokensInvalidated: true, snapshotRequired: true, degradedMaterials: false, materialWarnings: [] });
  };
  const client = createBrowserOpsClient({ teamId: 'team-1', fetchImpl });
  await client.getHealth();
  await client.getInventory();
  await client.getRecovery();
  await client.getBackups();
  await client.getExports();
  await client.createBackup({ backupId: 'b-new', reason: '发布前' });
  await client.verifyBackup('b1');
  await client.previewRestore('b1');
  await client.applyRestore({ backupId: 'b1', confirm: true, confirmTeamId: 'team-1' });
  await client.createExport({ commandId: 'cmd-1', exportId: 'e1', maxRows: 100, maxBytes: 1024, maxAttempts: 3 });
  await client.cleanup({ mode: 'backups', keepCount: 2, protectedBackupIds: ['b1'] });
  assert.equal(calls.length, 11);
  for (const { url, init } of calls) {
    assert.ok(url.startsWith('/moss-team/client/ops/'));
    assert.ok(url.includes('teamId=team-1'));
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.headers.authorization, undefined);
    assert.equal(/token|owner-session/i.test(JSON.stringify(init.headers)), false);
  }
  assert.equal(calls[0].url, '/moss-team/client/ops/health?teamId=team-1');
  assert.equal(calls[5].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[5].init.body), { backupId: 'b-new', reason: '发布前' });
  assert.equal(calls[6].url, '/moss-team/client/ops/backups/b1/verify?teamId=team-1');
  assert.deepEqual(JSON.parse(calls[6].init.body), {});
  assert.deepEqual(JSON.parse(calls[7].init.body), { backupId: 'b1' });
  assert.deepEqual(JSON.parse(calls[8].init.body), { backupId: 'b1', confirm: true, confirmTeamId: 'team-1' });
  assert.deepEqual(JSON.parse(calls[9].init.body), { commandId: 'cmd-1', format: 'jsonl', exportId: 'e1', maxRows: 100, maxBytes: 1024, maxAttempts: 3 });
  assert.deepEqual(JSON.parse(calls[10].init.body), { mode: 'backups', keepCount: 2, protectedBackupIds: ['b1'] });
  assert.equal(OPS_CONTRACT.routes.length, 11);
});

test('ops client preserves audit_sink_failed executed flags and retry metadata without leaking raw text', async () => {
  const fetchImpl = async () => jsonResponse({ error: { code: 'audit_sink_failed', message: 'C:/secret/path', retryable: true, executed: true, httpStatus: 503, requestId: 'req-1', targetId: 'b1', idempotencyKey: 'b1' } }, { status: 503 });
  const client = createBrowserOpsClient({ teamId: 'team-1', fetchImpl });
  await assert.rejects(() => client.createBackup({ backupId: 'b1' }), (error) => {
    assert.equal(error.name, 'OpsError');
    assert.equal(error.code, 'audit_sink_failed');
    assert.equal(error.retryable, true);
    assert.equal(error.executed, true);
    assert.equal(error.status, 503);
    assert.equal(error.requestId, 'req-1');
    assert.equal(error.targetId, 'b1');
    assert.equal(error.idempotencyKey, 'b1');
    assert.equal(uiErrorMessage(error).includes('secret'), false);
    return true;
  });
  const notExecuted = createBrowserOpsClient({ teamId: 'team-1', fetchImpl: async () => jsonResponse({ error: { code: 'audit_sink_failed', retryable: true, executed: false, requestId: 'req-2' } }, { status: 503 }) });
  await assert.rejects(() => notExecuted.applyRestore({ backupId: 'b1', confirm: true }), (error) => error.executed === false && error.requestId === 'req-2');
  const restore = createBrowserOpsClient({ teamId: 'team-1', fetchImpl: async () => jsonResponse({ error: { code: 'restore_rollback_failed', retryable: true, executed: true, requestId: 'req-3' } }, { status: 503 }) });
  await assert.rejects(() => restore.applyRestore({ backupId: 'b1', confirm: true }), (error) => error.code === 'restore_rollback_failed' && error.executed === true);
});

test('ops client timeout, abort, network and malformed response become typed errors', async () => {
  const hanging = async (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }, { once: true }));
  const timed = createBrowserOpsClient({ teamId: 'team-1', fetchImpl: hanging, defaultTimeoutMs: 15 });
  await assert.rejects(() => timed.getHealth(), (error) => error.code === 'timeout' && error.retryable === true && error.executed === undefined);
  const controller = new AbortController();
  const aborted = createBrowserOpsClient({ teamId: 'team-1', fetchImpl: hanging });
  const pending = aborted.getInventory({ signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, (error) => error.code === 'cancelled' && error.retryable === false);
  const network = createBrowserOpsClient({ teamId: 'team-1', fetchImpl: async () => { throw new TypeError('failed'); } });
  await assert.rejects(() => network.getBackups(), (error) => error.code === 'network_error' && error.retryable === true);
  const bad = createBrowserOpsClient({ teamId: 'team-1', fetchImpl: async () => jsonResponse('{bad', { status: 500 }) });
  await assert.rejects(() => bad.getExports(), (error) => error.code === 'invalid_response' && error.retryable === true);
  assert.throws(() => createBrowserOpsClient({ teamId: '../bad', fetchImpl: hanging }), (error) => error.code === 'invalid_params');
  assert.equal(toOpsError({ code: 'unknown_team', status: 404 }).code, 'unknown_team');
  assert.equal(isSafeOpsId('backup-1'), true);
  assert.equal(isSafeOpsId('../escape'), false);
  assert.equal(isSafeOpsId('CON'), false);
  assert.equal(isSafeOpsId('com1.backup'), false);
});

test('ops DTO normalizes frozen owner responses and rejects malformed payloads', () => {
  const recovery = normalizeOpsRecovery({ teamId: 'team-1', incarnation: 'inc2', previousIncarnation: 'inc1', backupId: 'b1', restoredAtMs: 10, degradedMaterials: true, materialWarnings: ['material_missing_or_changed:r1'], phase: 'active', tokensInvalidated: true, snapshotRequired: true, tokensInvalidBeforeMs: 10, authorityCacheInvalidBeforeMs: 10 });
  assert.equal(recovery.degradedMaterials, true);
  assert.deepEqual(recovery.materialWarnings, ['material_missing_or_changed:r1']);
  const health = normalizeOpsHealth({ teamId: 'team-1', status: 'degraded-materials', code: 'degraded-materials', retryable: false, coreReady: true, degraded: true, reason: 'materials missing', backupBarrierActive: false, legacyBoardDetected: true, schemaVersion: 3, incarnation: 'inc2', recovery });
  assert.equal(health.coreReady, true);
  assert.equal(health.degraded, true);
  assert.equal(health.legacyBoardDetected, true);
  assert.equal(health.recovery.phase, 'active');
  const inventory = normalizeOpsInventory({ teamId: 'team-1', capturedAtMs: 11, schemaVersion: 3, incarnation: 'inc2', lastShutdown: 'clean', journalMode: 'wal', grainRows: 9, walSizeBytes: 12, dbSizeBytes: 345, tables: ['grain_state', 'team_meta'], grainStateCounts: { task: 7, bad: -1 }, migrationVersions: [1, 2, 'x'], legacyBoardDetected: false, raw: 'must not pass' });
  assert.equal(inventory.grainRows, 9);
  assert.equal(inventory.grainStateCounts.task, 7);
  assert.equal(inventory.grainStateCounts.bad, undefined);
  assert.deepEqual(inventory.migrationVersions, [1, 2]);
  assert.equal(inventory.raw, undefined);
  const backups = normalizeOpsBackups({ items: [{ backupId: 'b1', teamId: 'team-1', createdAtMs: 1, dbSchemaVersion: 3, incarnation: 'inc1', sourceAuthoritySeq: 2, fileCount: 3, totalBytes: 300, materials: [{ refId: 'r1', strategy: 'included', bytes: 5, sha256: 'a', required: true }] }], count: 1 });
  assert.equal(backups.items[0].backupId, 'b1');
  assert.equal(backups.items[0].materials[0].refId, 'r1');
  assert.throws(() => normalizeOpsBackups({ items: [{}] }), (error) => error.code === 'invalid_response');
  const exports = normalizeOpsExports({ items: [{ exportId: 'e1', teamId: 'team-1', commandId: 'cmd1', format: 'jsonl', state: 'completed', attempts: 1, maxAttempts: 3, maxRows: 100, maxBytes: 1024, rowCount: 2, bytes: 30, sha256: 'b'.repeat(64), restricted: true, source: 'inventory-summary-only' }], count: 1 });
  assert.equal(exports.items[0].state, 'completed');
  assert.equal(exports.items[0].restricted, true);
  const verify = normalizeOpsVerifyResult({ ok: false, coreValid: true, degraded: true, state: 'degraded-materials', errors: [], warnings: ['material_missing_or_changed:r1'], missingMaterialRefs: ['r1'], executed: false });
  assert.equal(verify.coreValid, true);
  assert.equal(verify.ok, false);
  assert.deepEqual(verify.missingMaterialRefs, ['r1']);
  const preview = normalizeOpsRestorePreview({ ok: true, backupId: 'b1', teamId: 'team-1', canApply: true, coreValid: true, degraded: true, state: 'degraded-materials', proposedIncarnation: 'inc2', currentIncarnation: 'inc1', errors: [], warnings: ['w'], executed: false });
  assert.equal(preview.canApply, true);
  assert.equal(preview.executed, false);
  const restored = normalizeOpsRestoreResult({ ok: true, alreadyApplied: true, backupId: 'b1', teamId: 'team-1', incarnation: 'inc2', previousIncarnation: 'inc1', degraded: false, state: 'restored', snapshotRequired: true, executed: false });
  assert.equal(restored.executed, false);
  assert.equal(restored.applied, false);
  const cleanup = normalizeOpsCleanupResult({ ok: true, mode: 'backups', removed: 2, kept: 1, protected: 1, failed: 1, removedIds: ['a', 'b'], executed: true });
  assert.equal(cleanup.removed, 2);
  assert.equal(cleanup.failed, 1);
  assert.equal(normalizeOpsBackupCreateResult({ ok: true, backup: { backupId: 'b1' }, executed: true }).executed, true);
  assert.equal(normalizeOpsExportCreateResult({ ok: true, job: { exportId: 'e1' }, executed: true }).job.restricted, true);
});
