import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpsController } from '../ui/ops-controller.js';
import { OpsError } from '../ui/ops-client.js';

function fixtureData() {
  return {
    health: { teamId: 'team-1', status: 'ready', code: 'ready', retryable: false, coreReady: true, degraded: false, reason: 'ready', backupBarrierActive: false, legacyBoardDetected: false, schemaVersion: 3, incarnation: 'inc-1', recovery: null },
    inventory: { teamId: 'team-1', capturedAtMs: 100, schemaVersion: 3, incarnation: 'inc-1', lastShutdown: 'clean', journalMode: 'wal', grainRows: 8, walSizeBytes: 10, dbSizeBytes: 4096, tables: ['grain_state', 'team_meta'], grainStateCounts: { team: 1, task: 7 }, migrationVersions: [1, 2, 3], legacyBoardDetected: false },
    recovery: { teamId: 'team-1', incarnation: 'inc-2', previousIncarnation: 'inc-1', backupId: 'b1', restoredAtMs: 200, degradedMaterials: true, materialWarnings: ['material_missing_or_changed:r1'], phase: 'active', tokensInvalidated: true, snapshotRequired: true, tokensInvalidBeforeMs: 200, authorityCacheInvalidBeforeMs: 200 },
    backups: { items: [{ backupId: 'b1', teamId: 'team-1', createdAtMs: 10, dbSchemaVersion: 3, incarnation: 'inc-1', sourceAuthoritySeq: 1, leaderEpoch: 1, grainRows: 8, fileCount: 2, totalBytes: 4096, materials: [], includesOutboxLedgerProof: true }], count: 1 },
    exports: { items: [{ exportId: 'e1', teamId: 'team-1', commandId: 'cmd-e1', format: 'jsonl', state: 'completed', attempts: 1, maxAttempts: 3, maxRows: 100, maxBytes: 4096, rowCount: 3, bytes: 120, sha256: 'a'.repeat(64), restricted: true, source: 'inventory-summary-only' }], count: 1 }
  };
}

function fakeOps(overrides = {}) {
  const data = fixtureData();
  const calls = [];
  const client = {
    teamId: 'team-1',
    async getHealth() { calls.push('getHealth'); return structuredClone(data.health); },
    async getInventory() { calls.push('getInventory'); return structuredClone(data.inventory); },
    async getRecovery() { calls.push('getRecovery'); return structuredClone(data.recovery); },
    async getBackups() { calls.push('getBackups'); return structuredClone(data.backups); },
    async getExports() { calls.push('getExports'); return structuredClone(data.exports); },
    async createBackup(body) { calls.push(['createBackup', body]); return { ok: true, backup: { ...data.backups.items[0], backupId: body.backupId }, executed: true }; },
    async verifyBackup(id) { calls.push(['verifyBackup', id]); return { ok: true, coreValid: true, degraded: false, state: 'verified', errors: [], warnings: [], missingMaterialRefs: [], executed: false }; },
    async previewRestore(id) { calls.push(['previewRestore', id]); return { ok: true, backupId: id, teamId: 'team-1', canApply: true, coreValid: true, degraded: false, state: 'ready-to-restore', proposedIncarnation: 'inc-new', currentIncarnation: 'inc-old', errors: [], warnings: [], executed: false }; },
    async applyRestore(body) { calls.push(['applyRestore', body]); return { ok: true, applied: true, backupId: body.backupId, teamId: 'team-1', incarnation: 'inc-new', previousIncarnation: 'inc-old', degraded: false, state: 'restored', tokensInvalidated: true, snapshotRequired: true, warnings: [], executed: true }; },
    async createExport(body) { calls.push(['createExport', body]); return { ok: true, job: { ...data.exports.items[0], exportId: body.exportId ?? 'export-server', commandId: body.commandId, state: 'queued', attempts: 0 }, executed: true }; },
    async cleanup(body) { calls.push(['cleanup', body]); return { ok: true, mode: body.mode, removed: 2, kept: 2, protected: 1, failed: 0, removedIds: ['old-1', 'old-2'], executed: true }; }
  };
  for (const [name, fn] of Object.entries(overrides)) client[name] = fn.bind(client);
  return { client, calls, data };
}

test('ops refresh loads frozen owner resources, treats absent recovery as normal, and keeps stale data on partial error', async () => {
  const { client, calls } = fakeOps({ async getRecovery() { calls.push('getRecovery'); throw new OpsError('recovery_not_available', undefined, { retryable: false, status: 404 }); } });
  const ops = createOpsController({ client, now: () => 1000 });
  assert.equal(await ops.refreshAll(), true);
  assert.equal(ops.getState().resources.recovery.phase, 'ready');
  assert.equal(ops.getState().resources.recovery.absent, true);
  assert.equal(ops.getState().resources.health.data.status, 'ready');
  assert.equal(ops.getState().resources.backups.data.items.length, 1);
  assert.equal(ops.getState().lastRefreshAtMs, 1000);
  let fail = false;
  const second = fakeOps({ async getHealth() { calls.push('getHealth'); if (fail) throw new OpsError('network_error', undefined, { retryable: true }); return { ...fixtureData().health }; } });
  const ops2 = createOpsController({ client: second.client, now: () => 2000 });
  await ops2.refreshAll();
  assert.equal(ops2.getState().resources.health.data.status, 'ready');
  fail = true;
  assert.equal(await ops2.loadOne('health'), false);
  assert.equal(ops2.getState().resources.health.phase, 'error');
  assert.equal(ops2.getState().resources.health.data.status, 'ready');
  assert.equal(ops2.getState().resources.health.error.code, 'network_error');
  assert.ok(calls.includes('getHealth'));
});

test('missing ops gateway is explicit unavailable and never fabricates data or success', async () => {
  const ops = createOpsController({ client: null });
  assert.equal(ops.getState().available, false);
  assert.equal(await ops.refreshAll(), false);
  assert.equal(ops.getState().resources.health.error.code, 'tool_gateway_unavailable');
  ops.openCreateBackup();
  await ops.submitDialog();
  await ops.submitDialog();
  const result = await ops.submitDialog();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'tool_gateway_unavailable');
  assert.equal(ops.getState().action.receipt, null);
});

test('backup create requires two confirmations, validates safe ID/materials, refreshes evidence', async () => {
  const { client, calls, data } = fakeOps();
  const ops = createOpsController({ client, now: () => 500, generateId: () => 'abc123' });
  ops.openCreateBackup();
  assert.equal(ops.getState().dialog.kind, 'createBackup');
  const generatedId = ops.getState().dialog.fields.find((field) => field.name === 'backupId').value;
  assert.match(generatedId, /^backup-\d{8}-\d{6}$/);
  ops.updateDialogField('backupId', 'backup-20261225-1');
  ops.updateDialogField('reason', '发布前');
  ops.updateDialogField('materialsText', JSON.stringify([{ refId: 'spec', relativePath: 'docs/spec.md', copyIntoBackup: true, required: true }]));
  const first = await ops.submitDialog();
  assert.equal(first.confirmRequired, true);
  assert.equal(calls.length, 0);
  const second = await ops.submitDialog();
  assert.equal(second.ok, true);
  const createCall = calls.find((call) => Array.isArray(call) && call[0] === 'createBackup');
  assert.deepEqual(createCall[1], { backupId: 'backup-20261225-1', reason: '发布前', materials: [{ refId: 'spec', relativePath: 'docs/spec.md', copyIntoBackup: true, required: true }] });
  assert.equal(ops.getState().dialog, null);
  assert.equal(ops.getState().action.receipt.tool, 'ops.backup.create');
  assert.equal(ops.getState().action.receipt.executed, true);
  assert.equal(ops.getState().action.receipt.result.backup.backupId, 'backup-20261225-1');
  assert.equal(calls.includes('getBackups'), true);
  assert.equal(calls.includes('getHealth'), true);
  assert.equal(calls.includes('getInventory'), true);
  assert.equal(ops.getState().resources.backups.phase, 'ready');
  assert.ok(data.backups.items.length === 1);
});

test('backup local validation errors do not call server or trigger reconciliation', async () => {
  const { client, calls } = fakeOps();
  const ops = createOpsController({ client });
  ops.openCreateBackup();
  ops.updateDialogField('backupId', '../escape');
  await ops.submitDialog();
  const before = calls.length;
  const result = await ops.submitDialog();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid_action');
  assert.equal(result.error.executed, false);
  assert.equal(calls.length, before);
  assert.equal(ops.getState().action.reconcileNeeded, false);
  assert.equal(ops.getState().dialog.error.code, 'invalid_action');
});

test('audit_sink_failed executed:true keeps error and reconciles lists; executed:false does not reconcile', async () => {
  let failExecuted = true;
  const { client, calls, data } = fakeOps({
    async createBackup(body) {
      calls.push(['createBackup', body]);
      if (failExecuted) {
        data.backups.items.unshift({ ...data.backups.items[0], backupId: body.backupId });
        throw new OpsError('audit_sink_failed', undefined, { retryable: true, status: 503, executed: true, requestId: 'req-1', targetId: body.backupId });
      }
      return { ok: true, backup: { ...data.backups.items[0], backupId: body.backupId }, executed: true };
    }
  });
  const ops = createOpsController({ client });
  ops.openCreateBackup();
  ops.updateDialogField('backupId', 'b-created-despite-audit-fail');
  await ops.submitDialog();
  const result = await ops.submitDialog();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'audit_sink_failed');
  assert.equal(result.error.executed, true);
  assert.equal(ops.getState().dialog.error.executed, true);
  assert.equal(ops.getState().dialog.confirming, false);
  assert.equal(ops.getState().action.receipt, null);
  assert.equal(ops.getState().action.reconcileNeeded, true);
  assert.equal(ops.getState().action.reconciled, true);
  assert.equal(ops.getState().resources.backups.data.items[0].backupId, 'b-created-despite-audit-fail');
  assert.equal(ops.getState().resources.health.data.status, 'ready');
  const executedFalse = fakeOps({ async createBackup() { throw new OpsError('audit_sink_failed', undefined, { retryable: true, status: 503, executed: false, requestId: 'req-2' }); } });
  const ops2 = createOpsController({ client: executedFalse.client });
  ops2.openCreateBackup();
  await ops2.submitDialog();
  const failed = await ops2.submitDialog();
  assert.equal(failed.error.executed, false);
  assert.equal(ops2.getState().action.reconcileNeeded, false);
  assert.equal(executedFalse.calls.includes('getBackups'), false);
});

test('export create is idempotent on retry and gets a new commandId after changing parameters', async () => {
  let attempts = 0;
  let succeed = false;
  const { client, calls } = fakeOps({
    async createExport(body) {
      calls.push(['createExport', body]);
      attempts += 1;
      if (!succeed) throw new OpsError('network_error', undefined, { retryable: true });
      return { ok: true, job: { exportId: body.exportId ?? 'export-server', teamId: 'team-1', commandId: body.commandId, format: 'jsonl', state: 'queued', attempts: 0, maxAttempts: body.maxAttempts ?? 3, maxRows: body.maxRows ?? 0, maxBytes: body.maxBytes ?? 0, rowCount: 0, bytes: 0, restricted: true, source: 'inventory-summary-only' }, executed: true };
    }
  });
  let seq = 0;
  const ops = createOpsController({ client, generateId: () => `id${++seq}`, now: () => 100 });
  ops.openCreateExport();
  ops.updateDialogField('exportId', 'exp-1');
  ops.updateDialogField('maxRows', '100');
  ops.updateDialogField('maxBytes', '4096');
  await ops.submitDialog();
  const fail1 = await ops.submitDialog();
  assert.equal(fail1.ok, false);
  const firstCommand = calls.find((call) => Array.isArray(call) && call[0] === 'createExport')[1].commandId;
  assert.match(firstCommand, /^export-/);
  assert.equal(ops.getState().dialog.error.code, 'network_error');
  assert.equal(ops.getState().action.reconcileNeeded, true);
  assert.equal(calls.includes('getExports'), true);
  succeed = true;
  await ops.submitDialog();
  const ok = await ops.submitDialog();
  assert.equal(ok.ok, true);
  const exportCalls = calls.filter((call) => Array.isArray(call) && call[0] === 'createExport');
  assert.equal(exportCalls.length, 2);
  assert.equal(exportCalls[0][1].commandId, exportCalls[1][1].commandId);
  assert.deepEqual(exportCalls[1][1], { commandId: firstCommand, format: 'jsonl', exportId: 'exp-1', maxRows: 100, maxBytes: 4096 });
  assert.equal(ops.getState().action.receipt.tool, 'ops.export.create');
  assert.equal(ops.getState().action.receipt.result.job.restricted, true);
  succeed = false;
  ops.openCreateExport();
  ops.updateDialogField('maxRows', '50');
  await ops.submitDialog();
  await ops.submitDialog();
  const thirdCommand = calls.filter((call) => Array.isArray(call) && call[0] === 'createExport').at(-1)[1].commandId;
  ops.updateDialogField('maxRows', '60');
  assert.equal(ops.getState().dialog.confirming, false);
  succeed = true;
  await ops.submitDialog();
  await ops.submitDialog();
  const fourthCommand = calls.filter((call) => Array.isArray(call) && call[0] === 'createExport').at(-1)[1].commandId;
  assert.notEqual(fourthCommand, thirdCommand);
  assert.equal(attempts, 4);
});

test('cleanup requires destructive confirmation, mode-specific validation and reports partial failure', async () => {
  const { client, calls } = fakeOps({ async cleanup(body) { calls.push(['cleanup', body]); return { ok: true, mode: body.mode, removed: 2, kept: 2, protected: 2, failed: 1, removedIds: ['old-1', 'old-2'], executed: true }; } });
  const ops = createOpsController({ client });
  ops.openCleanup('backups');
  ops.updateDialogField('keepCount', '0');
  await ops.submitDialog();
  const invalid = await ops.submitDialog();
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'invalid_action');
  assert.equal(calls.length, 0);
  ops.updateDialogField('keepCount', '2');
  ops.updateDialogField('olderThanMs', '1000');
  ops.updateDialogField('protectedBackupIds', 'b1, b2');
  await ops.submitDialog();
  const ok = await ops.submitDialog();
  assert.equal(ok.ok, true);
  const call = calls.find((item) => Array.isArray(item) && item[0] === 'cleanup');
  assert.deepEqual(call[1], { mode: 'backups', keepCount: 2, olderThanMs: 1000, protectedBackupIds: ['b1', 'b2'] });
  assert.equal(ops.getState().action.receipt.result.failed, 1);
  assert.equal(ops.getState().action.receipt.executed, true);
  ops.openCleanup('exports');
  ops.updateDialogField('retentionMs', '5000');
  ops.updateDialogField('protectedExportIds', 'e1');
  await ops.submitDialog();
  const exports = await ops.submitDialog();
  assert.equal(exports.ok, true);
  assert.deepEqual(calls.filter((item) => Array.isArray(item) && item[0] === 'cleanup')[1][1], { mode: 'exports', retentionMs: 5000, protectedExportIds: ['e1'] });
});

test('restore previews without mutation, applies only after second confirmation, and reconciles unknown errors', async () => {
  const { client, calls } = fakeOps({
    async previewRestore(id) { calls.push(['previewRestore', id]); return { ok: true, backupId: id, teamId: 'team-1', canApply: true, coreValid: true, degraded: true, state: 'degraded-materials', proposedIncarnation: 'inc-new', currentIncarnation: 'inc-old', errors: [], warnings: ['material_missing_or_changed:r1'], executed: false }; }
  });
  let restored = null;
  const ops = createOpsController({ client, teamId: 'team-1', onRestored: (result) => { restored = result; } });
  await ops.refreshAll();
  calls.length = 0;
  assert.equal(await ops.openRestoreDialog('b1'), true);
  assert.equal(ops.getState().dialog.kind, 'restore');
  assert.equal(ops.getState().dialog.step, 'ready');
  assert.equal(ops.getState().dialog.preview.canApply, true);
  assert.equal(ops.getState().dialog.preview.degraded, true);
  assert.equal(calls.some((call) => Array.isArray(call) && call[0] === 'applyRestore'), false);
  const first = await ops.submitDialog();
  assert.equal(first.confirmRequired, true);
  assert.equal(calls.some((call) => Array.isArray(call) && call[0] === 'applyRestore'), false);
  const applied = await ops.submitDialog();
  assert.equal(applied.ok, true);
  const applyCall = calls.find((call) => Array.isArray(call) && call[0] === 'applyRestore');
  assert.deepEqual(applyCall[1], { backupId: 'b1', confirm: true, confirmTeamId: 'team-1' });
  assert.equal(ops.getState().dialog, null);
  assert.equal(ops.getState().action.receipt.tool, 'ops.restore.apply');
  assert.equal(ops.getState().action.receipt.executed, true);
  assert.equal(ops.getState().action.receipt.result.snapshotRequired, true);
  assert.equal(restored.snapshotRequired, true);
  assert.equal(calls.includes('getHealth'), true);
  assert.equal(calls.includes('getRecovery'), true);
  assert.equal(calls.includes('getBackups'), true);
  assert.equal(calls.includes('getExports'), true);
  assert.equal(calls.includes('getInventory'), true);

  const blocked = fakeOps({ async previewRestore(id) { calls.push(['previewRestore', id]); return { ok: false, backupId: id, teamId: 'team-1', canApply: false, coreValid: false, degraded: false, state: 'blocked', proposedIncarnation: '', currentIncarnation: 'inc-old', errors: ['team_db_hash_mismatch'], warnings: [], executed: false }; } });
  const blockedOps = createOpsController({ client: blocked.client });
  await blockedOps.openRestoreDialog('bad-backup');
  assert.equal(blockedOps.getState().dialog.preview.canApply, false);
  const refused = await blockedOps.submitDialog();
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'restore_blocked');
  assert.equal(blocked.calls.some((call) => Array.isArray(call) && call[0] === 'applyRestore'), false);

  const failApply = fakeOps({ async applyRestore(body) { calls.push(['applyRestore', body]); throw new OpsError('audit_sink_failed', undefined, { retryable: true, status: 503, executed: true, requestId: 'req-restore' }); } });
  const failOps = createOpsController({ client: failApply.client, teamId: 'team-1' });
  await failOps.openRestoreDialog('b1');
  await failOps.submitDialog();
  const failure = await failOps.submitDialog();
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'audit_sink_failed');
  assert.equal(failure.error.executed, true);
  assert.equal(failOps.getState().dialog.error.executed, true);
  assert.equal(failOps.getState().dialog.confirming, false);
  assert.equal(failOps.getState().action.reconcileNeeded, true);
  assert.equal(failOps.getState().action.reconciled, true);
  assert.equal(failOps.getState().action.receipt, null);
  assert.ok(failApply.calls.includes('getRecovery'));
  assert.ok(failApply.calls.includes('getHealth'));
});

test('backup verify stores degraded or failed result without mutating list', async () => {
  const { client, calls } = fakeOps({ async verifyBackup(id) { calls.push(['verifyBackup', id]); return { ok: false, coreValid: true, degraded: true, state: 'degraded-materials', errors: [], warnings: ['material_missing_or_changed:r1'], missingMaterialRefs: ['r1'], executed: false }; } });
  const ops = createOpsController({ client });
  await ops.refreshAll();
  assert.equal(await ops.verifyBackup('b1'), true);
  const result = ops.getState().verification.b1;
  assert.equal(result.phase, 'ready');
  assert.equal(result.result.coreValid, true);
  assert.equal(result.result.degraded, true);
  assert.deepEqual(result.result.missingMaterialRefs, ['r1']);
  assert.equal(ops.getState().resources.backups.data.items[0].backupId, 'b1');
  const failing = fakeOps({ async verifyBackup() { throw new OpsError('manifest_missing', undefined, { retryable: false, status: 404 }); } });
  const ops2 = createOpsController({ client: failing.client });
  assert.equal(await ops2.verifyBackup('missing'), false);
  assert.equal(ops2.getState().verification.missing.error.code, 'manifest_missing');
});
