import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceConsoleController } from '../ui/console-controller.js';
import { renderConsole } from '../ui/console-view.js';
import { uiError } from '../ui/errors.js';

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  visit(node);
  if (node.children) for (const child of node.children) walk(child, visit);
}
function findAll(root, predicate) {
  const out = [];
  walk(root, (node) => {
    if (node.props && predicate(node)) out.push(node);
  });
  return out;
}
function byAttr(name, value) {
  return (node) => value === undefined ? node.props[name] !== undefined : node.props[name] === value;
}
function textOf(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (Object.prototype.hasOwnProperty.call(node, 'text')) return node.text;
  return (node.children ?? []).map(textOf).join('');
}

test('console header exposes four tabs and missing gateways stay explicit unavailable states', () => {
  const controller = createWorkspaceConsoleController({ teamId: 'team-1' });
  const tree = renderConsole(controller.getState(), controller);
  assert.equal(findAll(tree, byAttr('data-moss-console')).length, 1);
  assert.equal(findAll(tree, byAttr('data-moss-console')).at(0).props['data-moss-section'], 'settings');
  assert.deepEqual(findAll(tree, byAttr('data-moss-console-tab')).map((node) => node.props['data-moss-console-tab']), ['settings', 'collaboration', 'ops', 'audit']);
  assert.equal(findAll(tree, byAttr('data-moss-settings-unavailable')).length, 1);
  const clicked = [];
  const actions = { ...controller, setSection: (section) => clicked.push(section), refreshCurrent: () => clicked.push('refresh') };
  const tree2 = renderConsole(controller.getState(), actions);
  findAll(tree2, byAttr('data-moss-console-tab', 'ops'))[0].props.onClick();
  findAll(tree2, byAttr('data-moss-console-refresh'))[0].props.onClick();
  assert.deepEqual(clicked, ['ops', 'refresh']);
  const state = controller.getState();
  state.section = 'collaboration';
  assert.equal(findAll(renderConsole(state, actions), byAttr('data-moss-collab-unavailable')).length, 1);
  state.section = 'ops';
  assert.equal(findAll(renderConsole(state, actions), byAttr('data-moss-ops-unavailable')).length, 1);
  state.section = 'audit';
  assert.equal(findAll(renderConsole(state, actions), byAttr('data-moss-audit-unavailable')).length, 1);
  controller.dispose();
});

test('settings view renders config editor, model policy, commander, coop and runtime diagnostics', () => {
  const controller = createWorkspaceConsoleController({ teamId: 'team-1' });
  const state = controller.getState();
  state.capabilities.settings = true;
  state.section = 'settings';
  state.settings.phase = 'ready';
  state.settings.config = {
    revision: 4,
    source: 'Orleans TeamGrain config',
    readOnly: false,
    restartRequiredFields: ['modelPolicyId'],
    fields: [
      { key: 'modelPolicyId', label: '模型策略', type: 'text', value: 'balanced', help: '重启后生效', required: false, readOnly: false, restartRequired: true, options: [] },
      { key: 'maxMembers', label: '最大成员', type: 'number', value: 12, help: '', required: false, readOnly: false, restartRequired: false, options: [] },
      { key: 'allowExternal', label: '外部工具', type: 'boolean', value: true, help: '', required: false, readOnly: false, restartRequired: false, options: [] },
      { key: 'mode', label: '模式', type: 'select', value: 'strict', help: '', required: false, readOnly: false, restartRequired: false, options: [['strict', '严格'], ['open', '开放']] },
      { key: 'readonlyNote', label: '只读说明', type: 'textarea', value: '固定', help: '', required: false, readOnly: true, restartRequired: false, options: [] }
    ]
  };
  state.settings.configDraft = {
    values: { modelPolicyId: 'strict-v2', maxMembers: 'abc', allowExternal: true, mode: 'strict', readonlyNote: '固定' },
    fieldErrors: { maxMembers: '请输入有效数字' },
    error: uiError('invalid_action', '请修正标记的配置字段', { retryable: false }),
    pending: false,
    receipt: { tool: 'settings.config', revision: 4, changedFields: ['modelPolicyId'], restartRequired: true, executed: true },
    failed: null,
    reloadRequired: false,
    copiedKey: 'modelPolicyId',
    focusField: 'maxMembers',
    noop: false
  };
  state.settings.modelPolicy = { revision: 2, readOnly: false, defaultModel: 'm1', availableModels: [{ id: 'm1', label: 'One' }, { id: 'm2', label: 'Two' }], roles: [{ role: 'leader', label: 'Leader', defaultModel: 'm1', allowedModels: ['m1'] }, { role: 'member', label: 'Member', defaultModel: null, allowedModels: ['m1', 'm2'] }] };
  state.settings.modelDraft = { defaultModel: 'm1', roles: { leader: { defaultModel: 'm1', allowedModels: ['m1'] }, member: { defaultModel: 'm2', allowedModels: ['m1', 'm2'] } }, error: null, pending: false, receipt: { revision: 3, executed: true }, failed: null, noop: false };
  state.settings.commander = { enabled: true, ownerSessionId: 'leader-sess', leaderEpoch: 5, whitelistRevision: 3, whitelist: ['dmt_*', 'tdb_recall'], defaultWhitelist: ['dmt_*', 'tdb_recall'], updatedAtMs: 1000, readOnly: false };
  state.settings.commanderAction = { pending: false, error: uiError('network_error', undefined, { retryable: true }), receipt: { enabled: true }, failed: { payload: { enabled: false } }, whitelistDraft: 'dmt_*\ntdb_recall', whitelistDirty: true };
  state.settings.coop = { enabled: false, status: 'expired', ownerSessionId: null, leaderEpoch: 5, expiresAtMs: 1000, ttlMs: 600000, updatedAtMs: 2000, readOnly: false };
  state.settings.coopAction = { pending: false, error: null, receipt: { enabled: false }, failed: null, ttlSeconds: '120' };
  state.settings.runtime = { leaderEpoch: 5, readOnly: false, patrol: { enabled: true, want: true, own: 1, ownPaused: 0, boardOpen: 2, nextDueAtMs: 5000, reason: 'due', updatedAtMs: 1000 }, behavior: { enabled: false, mode: 'audit-only', updatedAtMs: 1000 }, readouts: [{ label: 'TurnAudit 提醒', value: '2 条 / 冷却 1' }] };
  state.settings.runtimeAction = { pending: false, error: null, receipt: null, failed: null };
  const tree = renderConsole(state, controller);
  const config = findAll(tree, byAttr('data-moss-settings-config'))[0];
  assert.ok(config);
  assert.equal(findAll(config, byAttr('data-moss-config-revision', '4')).length, 1);
  assert.equal(textOf(findAll(config, byAttr('data-moss-config-source'))[0]).includes('Orleans TeamGrain config'), true);
  assert.equal(findAll(config, byAttr('data-moss-config-field')).length, 5);
  assert.equal(findAll(config, byAttr('data-moss-config-field-wrap', 'modelPolicyId'))[0].props['data-moss-config-dirty'], 'true');
  assert.equal(findAll(config, byAttr('data-moss-config-field-wrap', 'readonlyNote'))[0].props['data-moss-config-readonly'], 'true');
  assert.equal(findAll(config, byAttr('data-moss-config-field-error', 'maxMembers')).length, 1);
  assert.equal(findAll(config, byAttr('data-moss-config-error-link', 'maxMembers')).length, 1);
  assert.equal(findAll(config, byAttr('data-moss-config-restart-hint')).length, 1);
  assert.equal(findAll(config, byAttr('data-moss-config-field', 'maxMembers'))[0].props['data-moss-focus-target'], 'true');
  assert.equal(findAll(config, byAttr('data-moss-config-copy', 'modelPolicyId')).length, 1);
  assert.equal(findAll(config, byAttr('data-moss-config-save')).length, 1);
  const model = findAll(tree, byAttr('data-moss-settings-model-policy'))[0];
  assert.deepEqual(findAll(model, byAttr('data-moss-model-role')).map((node) => node.props['data-moss-model-role']), ['__default__', 'leader', 'member']);
  assert.equal(findAll(model, byAttr('data-moss-model-default', 'member'))[0].props.value, 'm2');
  assert.equal(findAll(model, byAttr('data-moss-model-allowed', 'member:m2'))[0].props.checked, true);
  assert.equal(findAll(model, byAttr('data-moss-model-receipt')).length, 1);
  const commander = findAll(tree, byAttr('data-moss-settings-commander'))[0];
  assert.equal(findAll(commander, byAttr('data-moss-commander-toggle'))[0].props['aria-pressed'], 'true');
  assert.equal(findAll(commander, byAttr('data-moss-commander-whitelist-dirty')).length, 1);
  assert.equal(findAll(commander, byAttr('data-moss-commander-error', 'network_error')).length, 1);
  assert.equal(findAll(commander, byAttr('data-moss-commander-retry')).length, 1);
  const coop = findAll(tree, byAttr('data-moss-settings-coop'))[0];
  assert.equal(findAll(coop, byAttr('data-moss-coop-status', 'expired')).length, 1);
  assert.equal(findAll(coop, byAttr('data-moss-coop-ttl'))[0].props.value, '120');
  const runtime = findAll(tree, byAttr('data-moss-settings-runtime'))[0];
  assert.equal(findAll(runtime, byAttr('data-moss-runtime-toggle', 'patrol')).length, 1);
  assert.equal(findAll(runtime, byAttr('data-moss-runtime-toggle', 'behavior')).length, 1);
  assert.equal(findAll(runtime, byAttr('data-moss-runtime-readout')).length, 1);
  assert.equal(textOf(findAll(runtime, byAttr('data-moss-runtime-readout'))[0]).includes('TurnAudit'), true);
  controller.dispose();
});

test('settings view shows conflict reload, empty save notice and read-only markers', () => {
  const controller = createWorkspaceConsoleController({ teamId: 'team-1' });
  const state = controller.getState();
  state.capabilities.settings = true;
  state.settings.phase = 'ready';
  state.settings.config = { revision: 5, source: '服务端团队配置', readOnly: true, restartRequiredFields: [], fields: [{ key: 'a', label: 'A', type: 'text', value: 'x', help: '', required: false, readOnly: false, restartRequired: false, options: [] }] };
  state.settings.configDraft = { values: { a: 'y' }, fieldErrors: {}, error: uiError('revision_conflict', undefined, { retryable: false }), pending: false, receipt: null, failed: null, reloadRequired: true, copiedKey: null, focusField: null, noop: false };
  let tree = renderConsole(state, controller);
  const config = findAll(tree, byAttr('data-moss-settings-config'))[0];
  assert.equal(findAll(config, byAttr('data-moss-config-conflict')).length, 1);
  assert.equal(findAll(config, byAttr('data-moss-config-reload')).length, 1);
  assert.equal(findAll(config, byAttr('data-moss-config-readonly-banner')).length, 1);
  assert.equal(findAll(config, byAttr('data-moss-config-save'))[0].props.disabled, true);
  state.settings.configDraft.reloadRequired = false;
  state.settings.configDraft.error = null;
  state.settings.configDraft.noop = true;
  tree = renderConsole(state, controller);
  assert.equal(findAll(tree, byAttr('data-moss-config-noop')).length, 1);
  controller.dispose();
});

function collaborationData() {
  return {
    rosterRevision: 7, readOnly: false,
    leader: { sessionId: 'leader-sess', memberId: 'leader-1', leaderEpoch: 5, authoritySeq: 9, boundAtMs: 100 },
    currentSession: { sessionId: 'leader-sess', memberId: 'leader-1', role: 'leader', bound: true },
    members: [
      { memberId: 'leader-1', name: 'Leader', role: 'leader', status: 'active', sessionId: 'leader-sess', running: true },
      { memberId: 'dev-1', name: 'Developer 1', role: 'member', status: 'active', sessionId: 'sess-dev1', running: null }
    ],
    roles: [{ role: 'leader', label: 'Leader', permissions: ['team.manage'], availablePermissions: ['team.manage', 'task.write', 'audit.read'] }, { role: 'member', label: 'Member', permissions: ['task.write'], availablePermissions: ['task.write', 'task.create'] }]
  };
}

test('collaboration view renders leader, roster, session bindings, role permissions and dialogs', () => {
  const controller = createWorkspaceConsoleController({ teamId: 'team-1' });
  const state = controller.getState();
  state.section = 'collaboration';
  state.capabilities.collaboration = true;
  state.collaboration.phase = 'ready';
  state.collaboration.data = collaborationData();
  state.collaboration.action = { pending: false, error: uiError('roster_revision_conflict', undefined, { retryable: false }), receipt: { tool: 'collaboration.member.upsert', executed: true, rosterRevision: 7 }, failed: null, reloadRequired: true };
  let tree = renderConsole(state, controller);
  const root = findAll(tree, byAttr('data-moss-collaboration'))[0];
  assert.ok(root);
  assert.equal(findAll(root, byAttr('data-moss-collab-roster-revision', '7')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-collab-leader-session', 'leader-sess')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-member-row')).length, 2);
  assert.equal(findAll(root, byAttr('data-moss-member-edit', 'dev-1')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-member-role-edit', 'dev-1')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-member-session', 'sess-dev1')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-role-row')).length, 2);
  assert.equal(findAll(root, byAttr('data-moss-role-permission', 'task.write')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-session-row')).length, 2);
  assert.equal(findAll(root, byAttr('data-moss-collab-reload')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-collab-receipt')).length, 1);
  state.collaboration.dialog = { kind: 'memberUpsert', title: '编辑成员', memberId: 'dev-1', fields: [{ name: 'memberId', label: '成员 ID', type: 'text', value: 'dev-1', readOnly: true }, { name: 'name', label: '名称', type: 'text', value: 'Developer 1' }, { name: 'role', label: '角色', type: 'select', options: [['leader', 'Leader'], ['member', 'Member']], value: 'member' }, { name: 'sessionId', label: '绑定会话', type: 'text', value: 'sess-dev1' }], values: { memberId: 'dev-1', name: 'Developer 1', role: 'member', sessionId: 'sess-dev1' }, error: uiError('roster_revision_conflict', undefined, { retryable: false }), busy: false, failed: { commandId: 'c1' } };
  tree = renderConsole(state, controller);
  const dialog = findAll(tree, byAttr('data-moss-collab-dialog', 'memberUpsert'))[0];
  assert.ok(dialog);
  assert.equal(findAll(dialog, byAttr('data-moss-collab-field')).length, 4);
  assert.equal(findAll(dialog, byAttr('data-moss-collab-dialog-error', 'roster_revision_conflict')).length, 1);
  state.collaboration.dialog = { kind: 'rolePermissions', title: '编辑权限', role: 'member', availablePermissions: ['task.write', 'task.create'], permissions: ['task.write'], error: null, busy: false };
  tree = renderConsole(state, controller);
  const roleDialog = findAll(tree, byAttr('data-moss-collab-dialog', 'rolePermissions'))[0];
  assert.equal(findAll(roleDialog, byAttr('data-moss-role-permission-option')).length, 2);
  assert.equal(findAll(roleDialog, byAttr('data-moss-role-permission-option', 'task.write'))[0].props.checked, true);
  assert.equal(findAll(roleDialog, byAttr('data-moss-role-permission-option', 'task.create'))[0].props.checked, false);
  controller.dispose();
});

function opsState(controller) {
  const s = controller.getState();
  s.section = 'ops';
  s.ops = {
    available: true,
    resources: {
      health: { phase: 'ready', error: null, data: { teamId: 'team-1', status: 'degraded-materials', code: 'degraded-materials', retryable: false, coreReady: true, degraded: true, reason: '材料缺失', backupBarrierActive: false, legacyBoardDetected: true, schemaVersion: 3, incarnation: 'inc2', recovery: null } },
      recovery: { phase: 'ready', error: null, data: { teamId: 'team-1', incarnation: 'inc2', previousIncarnation: 'inc1', backupId: 'b1', restoredAtMs: 100, degradedMaterials: true, materialWarnings: ['material_missing_or_changed:r1'], phase: 'active', tokensInvalidated: true, snapshotRequired: true, tokensInvalidBeforeMs: 100, authorityCacheInvalidBeforeMs: 100 } },
      inventory: { phase: 'ready', error: null, data: { teamId: 'team-1', capturedAtMs: 100, schemaVersion: 3, incarnation: 'inc2', lastShutdown: 'restored', journalMode: 'wal', grainRows: 8, walSizeBytes: 10, dbSizeBytes: 4096, tables: ['grain_state', 'team_meta'], grainStateCounts: { team: 1, task: 7 }, migrationVersions: [1, 2, 3], legacyBoardDetected: true } },
      backups: { phase: 'ready', error: null, data: { items: [{ backupId: 'b1', teamId: 'team-1', createdAtMs: 10, dbSchemaVersion: 3, incarnation: 'inc1', sourceAuthoritySeq: 1, leaderEpoch: 1, grainRows: 8, fileCount: 2, totalBytes: 4096, materials: [{ refId: 'r1', strategy: 'external-ref', bytes: 5, sha256: 'a', required: true }], includesOutboxLedgerProof: true }], count: 1 } },
      exports: { phase: 'ready', error: null, data: { items: [{ exportId: 'e1', teamId: 'team-1', commandId: 'cmd-e1', format: 'jsonl', state: 'completed', attempts: 1, maxAttempts: 3, maxRows: 100, maxBytes: 4096, rowCount: 3, bytes: 120, sha256: 'a'.repeat(64), restricted: true, source: 'inventory-summary-only' }], count: 1 } }
    },
    refreshing: false,
    lastAttemptAtMs: 100,
    lastRefreshAtMs: 100,
    dialog: null,
    action: { pending: false, failed: null, error: Object.assign(uiError('audit_sink_failed', undefined, { retryable: true }), { executed: true }), receipt: null, reconcileNeeded: true, reconciled: true },
    verification: { b1: { phase: 'ready', result: { ok: false, coreValid: true, degraded: true, state: 'degraded-materials', errors: [], warnings: ['material_missing_or_changed:r1'], missingMaterialRefs: ['r1'], manifest: null, executed: false }, error: null } }
  };
  return s;
}

test('ops view renders health/recovery/inventory/backups/exports, verification degradation, errors and receipts', () => {
  const controller = createWorkspaceConsoleController({ teamId: 'team-1' });
  const state = opsState(controller);
  let tree = renderConsole(state, controller);
  const root = findAll(tree, byAttr('data-moss-ops'))[0];
  assert.ok(root);
  assert.equal(findAll(root, byAttr('data-moss-health-status', 'degraded-materials')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-health-core', 'ready')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-health-legacy')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-recovery-phase', 'active')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-recovery-tokens-invalidated')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-recovery-snapshot-required')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-inventory-schema', '3')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-ops-backup', 'b1')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-ops-verify', 'b1')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-ops-restore', 'b1')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-ops-verification', 'b1')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-verify-degraded')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-verify-core', 'valid')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-ops-export', 'e1')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-export-state', 'completed')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-ops-error', 'audit_sink_failed'))[0].props['data-moss-ops-executed'], 'true');
  assert.equal(findAll(root, byAttr('data-moss-ops-reconcile-needed')).length, 1);
  state.ops.action = { pending: false, failed: null, error: null, receipt: { kind: 'cleanup', tool: 'ops.cleanup', executed: true, result: { mode: 'backups', removed: 2, kept: 2, protected: 1, failed: 1, removedIds: [] }, atMs: 200 }, reconcileNeeded: false, reconciled: false };
  tree = renderConsole(state, controller);
  const receipt = findAll(tree, byAttr('data-moss-ops-receipt', 'ops.cleanup'))[0];
  assert.ok(receipt);
  assert.equal(findAll(tree, byAttr('data-moss-ops-partial-failure', '1')).length, 1);
  state.ops.action = { pending: false, failed: null, error: null, receipt: { kind: 'restoreApply', tool: 'ops.restore.apply', executed: true, result: { state: 'restored', incarnation: 'inc3', alreadyApplied: false, snapshotRequired: true }, atMs: 300 }, reconcileNeeded: false, reconciled: false };
  tree = renderConsole(state, controller);
  assert.equal(findAll(tree, byAttr('data-moss-ops-restore-snapshot-required')).length, 1);
  state.ops.resources.recovery = { phase: 'ready', data: null, error: null, absent: true };
  tree = renderConsole(state, controller);
  assert.equal(findAll(tree, byAttr('data-moss-ops-recovery-absent')).length, 1);
  controller.dispose();
});

test('ops restore preview/confirm, cleanup confirm/filter and executed error markers render', () => {
  const controller = createWorkspaceConsoleController({ teamId: 'team-1' });
  const state = opsState(controller);
  state.ops.action = { pending: false, failed: null, error: null, receipt: null, reconcileNeeded: false, reconciled: false };
  state.ops.dialog = { kind: 'restore', title: '从备份恢复', backupId: 'b1', step: 'ready', preview: { backupId: 'b1', teamId: 'team-1', canApply: true, coreValid: true, degraded: true, state: 'degraded-materials', proposedIncarnation: 'inc-new', currentIncarnation: 'inc-old', errors: [], warnings: ['material_missing_or_changed:r1'], executed: false }, previewError: null, confirming: false, confirmText: '确认恢复？旧令牌/游标将失效。', busy: false, error: Object.assign(uiError('audit_sink_failed', undefined, { retryable: true }), { executed: true }) };
  let tree = renderConsole(state, controller);
  const dialog = findAll(tree, byAttr('data-moss-ops-dialog', 'restore'))[0];
  assert.ok(dialog);
  assert.equal(findAll(dialog, byAttr('data-moss-ops-restore-backup', 'b1')).length, 1);
  assert.equal(findAll(dialog, byAttr('data-moss-preview-can-apply', 'true')).length, 1);
  assert.equal(findAll(dialog, byAttr('data-moss-preview-degraded')).length, 1);
  assert.equal(findAll(dialog, byAttr('data-moss-ops-restore-apply')).length, 1);
  assert.equal(textOf(findAll(dialog, byAttr('data-moss-ops-restore-apply'))[0]), '准备恢复');
  assert.equal(findAll(dialog, byAttr('data-moss-ops-dialog-error', 'audit_sink_failed'))[0].props['data-moss-ops-dialog-executed'], 'true');
  state.ops.dialog.confirming = true;
  state.ops.dialog.error = null;
  tree = renderConsole(state, controller);
  const confirming = findAll(tree, byAttr('data-moss-ops-dialog', 'restore'))[0];
  assert.equal(textOf(findAll(confirming, byAttr('data-moss-ops-restore-apply'))[0]), '确认恢复');
  assert.equal(findAll(confirming, byAttr('data-moss-ops-confirm')).length, 1);
  state.ops.dialog = { kind: 'cleanup', title: '清理运维产物', requiresConfirm: true, confirming: true, confirmText: '确认清理？', busy: false, error: null, fields: [{ name: 'mode', label: '清理对象', type: 'select', options: [['backups', '备份'], ['exports', '导出'], ['staging', '暂存']], value: 'exports' }, { name: 'keepCount', label: '保留备份', type: 'text', value: '2' }, { name: 'retentionMs', label: '导出保留', type: 'text', value: '5000' }, { name: 'protectedExportIds', label: '受保护导出', type: 'text', value: 'e1' }, { name: 'staleAfterMs', label: '暂存过期', type: 'text', value: '' }] };
  tree = renderConsole(state, controller);
  const cleanup = findAll(tree, byAttr('data-moss-ops-dialog', 'cleanup'))[0];
  assert.equal(findAll(cleanup, byAttr('data-moss-ops-field')).length, 3);
  assert.deepEqual(findAll(cleanup, byAttr('data-moss-ops-field')).map((node) => node.props['data-moss-ops-field']), ['mode', 'retentionMs', 'protectedExportIds']);
  assert.equal(findAll(cleanup, byAttr('data-moss-ops-confirm')).length, 1);
  assert.equal(textOf(findAll(cleanup, byAttr('data-moss-ops-dialog-submit'))[0]), '确认清理');
  controller.dispose();
});

test('audit view renders diagnostics, cooldown rules, kind filter and paged audit items', () => {
  const controller = createWorkspaceConsoleController({ teamId: 'team-1' });
  const state = controller.getState();
  state.section = 'audit';
  state.capabilities.audit = true;
  state.audit = {
    phase: 'ready',
    error: null,
    diagnostics: { teamId: 'team-1', projectorVersion: 's2-v1', throughFeedSeq: 42, projectedEvents: 20, projectedFacts: 17, notEvaluatedCount: 2, duplicates: 1, feedGaps: 0, lastErrorCode: null, ruleStateEntries: 3, cooldownRuleIds: ['audit-patrol-mismatch'], revision: 4 },
    query: {
      kind: 'finding',
      cursor: 's2:2',
      items: [
        { itemKind: 'finding', id: 'f1', key: 'finding:f1', type: null, eventType: 'task.changed', feedSeq: 40, occurredAtMs: 1000, ruleId: 'audit-patrol-mismatch', verdict: 'warn', severity: 'medium', messageCode: 'patrol_mismatch', code: null, field: null, round: null, revision: null, discussionStatus: null },
        { itemKind: 'discussion', id: 'd1', key: 'discussion:d1', type: null, eventType: 'discussion.updated', feedSeq: 41, occurredAtMs: 1002, ruleId: null, verdict: null, severity: null, messageCode: null, code: null, field: 'round', round: 2, revision: 3, discussionStatus: 'open' }
      ],
      nextCursor: 's2:3',
      hasMore: true,
      loading: false,
      error: null,
      loaded: true,
      totalMatched: 3
    }
  };
  const tree = renderConsole(state, controller);
  const root = findAll(tree, byAttr('data-moss-audit'))[0];
  assert.ok(root);
  assert.equal(findAll(root, byAttr('data-moss-audit-projector', 's2-v1')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-audit-rule-state', '3')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-audit-cooldown-rule', 'audit-patrol-mismatch')).length, 1);
  assert.equal(findAll(root, byAttr('data-moss-audit-item')).length, 2);
  assert.equal(findAll(root, byAttr('data-moss-audit-item', 'finding:f1'))[0].props['data-moss-audit-rule'], 'audit-patrol-mismatch');
  assert.equal(findAll(root, byAttr('data-moss-audit-kind'))[0].props.value, 'finding');
  assert.equal(findAll(root, byAttr('data-moss-audit-load-more')).length, 1);
  state.audit.query.hasMore = false;
  state.audit.query.nextCursor = null;
  state.audit.query.loaded = true;
  const complete = renderConsole(state, controller);
  assert.equal(findAll(complete, byAttr('data-moss-audit-load-more')).length, 0);
  assert.equal(findAll(complete, byAttr('data-moss-audit-end')).length, 1);
  state.audit.query.error = uiError('forbidden', undefined, { retryable: false });
  assert.equal(findAll(renderConsole(state, controller), byAttr('data-moss-audit-query-error', 'forbidden')).length, 1);
  controller.dispose();
});
