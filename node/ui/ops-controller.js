import { uiError } from './errors.js';
import {
  OpsError,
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
  normalizeOpsExportCreateResult
} from './ops-client.js';

const RESOURCE_NAMES = ['health', 'inventory', 'recovery', 'backups', 'exports'];
const CLEANUP_MODES = new Set(['backups', 'exports', 'staging']);
const MAX_EXPORT_ROWS = 10000;
const MAX_EXPORT_BYTES = 32 * 1024 * 1024;
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const initialResource = () => ({ phase: 'idle', data: null, error: null, absent: false });
const initialOpsState = (available) => ({
  available,
  resources: { health: initialResource(), inventory: initialResource(), recovery: initialResource(), backups: initialResource(), exports: initialResource() },
  refreshing: false,
  lastAttemptAtMs: null,
  lastRefreshAtMs: null,
  dialog: null,
  action: { pending: false, failed: null, error: null, receipt: null, reconcileNeeded: false, reconciled: false },
  verification: {}
});

function normalizeError(error) {
  const normalized = toOpsError(error);
  if (isRecord(error?.fields)) {
    const fields = {};
    for (const [key, value] of Object.entries(error.fields)) if (typeof value === 'string' && value) fields[key] = value;
    if (Object.keys(fields).length > 0) normalized.fields = fields;
  }
  return normalized;
}

function commandIdOf(prefix, randomId) {
  return `${prefix}-${randomId()}`;
}

function generatedBackupId(nowMs) {
  const date = new Date(nowMs);
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
  return `backup-${stamp}`;
}

function parseOptionalInteger(value, { min, max, name, required = false }) {
  if (value === undefined || value === null || String(value).trim() === '') {
    if (required) throw uiError('invalid_action', `${name} 不能为空`, { retryable: false });
    return undefined;
  }
  const number = Number(String(value).trim());
  if (!Number.isInteger(number) || number < min || number > max) throw uiError('invalid_action', `${name} 必须是 ${min}..${max} 的整数`, { retryable: false });
  return number;
}

function parseOptionalIdList(value, name) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return undefined;
  const ids = raw.split(/[,\n，]/).map((item) => item.trim()).filter(Boolean);
  if (ids.length === 0) return undefined;
  if (ids.length > 256) throw uiError('invalid_action', `${name} 过多`, { retryable: false });
  for (const id of ids) if (!isSafeOpsId(id)) throw uiError('invalid_action', `${name} 含非法标识`, { retryable: false });
  return [...new Set(ids)];
}

function parseMaterialsText(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw uiError('invalid_action', '材料声明必须是 JSON 数组', { retryable: false });
  }
  if (!Array.isArray(parsed) || parsed.length > 32) throw uiError('invalid_action', '材料声明必须是最多 32 项的数组', { retryable: false });
  const allowed = new Set(['refId', 'relativePath', 'copyIntoBackup', 'required']);
  const seen = new Set();
  return parsed.map((item) => {
    if (!isRecord(item) || Object.keys(item).some((key) => !allowed.has(key))) throw uiError('invalid_action', '材料声明字段非法', { retryable: false });
    if (!isSafeOpsId(item.refId)) throw uiError('invalid_action', '材料 refId 非法', { retryable: false });
    if (seen.has(item.refId)) throw uiError('invalid_action', '材料 refId 重复', { retryable: false });
    seen.add(item.refId);
    if (typeof item.relativePath !== 'string' || !item.relativePath.trim()) throw uiError('invalid_action', '材料 relativePath 不能为空', { retryable: false });
    return {
      refId: item.refId,
      relativePath: item.relativePath,
      copyIntoBackup: item.copyIntoBackup === true,
      required: item.required !== false
    };
  });
}

export function createOpsController({ client = null, teamId = undefined, now = () => Date.now(), generateId = () => Math.random().toString(36).slice(2, 10), onRestored = undefined } = {}) {
  const state = initialOpsState(Boolean(client));
  const listeners = new Set();
  const getState = () => state;
  const subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const emit = () => {
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {}
    }
  };
  const replaceState = (next) => {
    Object.assign(state, next);
    emit();
  };
  const ensureClient = () => {
    if (!client) throw uiError('tool_gateway_unavailable', '运维代理尚未接入，无法读取或执行运维操作', { retryable: true });
    return client;
  };
  const updateDialog = (patch) => {
    if (!state.dialog) return;
    state.dialog = { ...state.dialog, ...patch };
    emit();
  };
  const updateAction = (patch) => {
    state.action = { ...state.action, ...patch };
    emit();
  };

  const loadOne = async (name) => {
    if (!RESOURCE_NAMES.includes(name)) return false;
    if (!client) {
      state.resources = { ...state.resources, [name]: { phase: 'error', data: null, error: uiError('tool_gateway_unavailable', undefined, { retryable: true }), absent: false } };
      emit();
      return false;
    }
    const previous = state.resources[name];
    state.resources = { ...state.resources, [name]: { ...previous, phase: previous.data ? previous.phase : 'loading', error: null } };
    emit();
    try {
      let data;
      if (name === 'health') data = normalizeOpsHealth(await client.getHealth());
      else if (name === 'inventory') data = normalizeOpsInventory(await client.getInventory());
      else if (name === 'recovery') data = normalizeOpsRecovery(await client.getRecovery());
      else if (name === 'backups') data = normalizeOpsBackups(await client.getBackups());
      else data = normalizeOpsExports(await client.getExports());
      state.resources = { ...state.resources, [name]: { phase: 'ready', data, error: null, absent: false } };
      emit();
      return true;
    } catch (error) {
      if (name === 'recovery' && error?.code === 'recovery_not_available') {
        state.resources = { ...state.resources, recovery: { phase: 'ready', data: null, error: null, absent: true } };
        emit();
        return true;
      }
      const normalized = normalizeError(error);
      state.resources = { ...state.resources, [name]: { phase: 'error', data: previous.data, error: normalized, absent: false } };
      emit();
      return false;
    }
  };

  const refreshAll = async () => {
    state.refreshing = true;
    state.lastAttemptAtMs = now();
    emit();
    const results = await Promise.all(RESOURCE_NAMES.map((name) => loadOne(name)));
    state.refreshing = false;
    if (results.every(Boolean)) state.lastRefreshAtMs = now();
    emit();
    return results.every(Boolean);
  };

  const loadRecovery = () => loadOne('recovery');
  const loadBackups = () => loadOne('backups');
  const loadExports = () => loadOne('exports');
  const loadHealth = () => loadOne('health');
  const loadInventory = () => loadOne('inventory');

  const closeDialog = () => {
    if (state.dialog?.busy) return;
    state.dialog = null;
    emit();
  };
  const openCreateBackup = () => {
    state.dialog = {
      kind: 'createBackup',
      title: '创建备份',
      requiresConfirm: true,
      confirming: false,
      confirmText: '备份期间该团队新写入会短暂被屏障阻挡；确认创建此一致性备份？',
      busy: false,
      error: null,
      lastFingerprint: null,
      fields: [
        { name: 'backupId', label: '备份 ID', type: 'text', value: generatedBackupId(now()), required: true },
        { name: 'reason', label: '原因', type: 'text', value: '' },
        { name: 'materialsText', label: '外部材料声明（JSON 数组，可选）', type: 'textarea', value: '' }
      ]
    };
    emit();
    return true;
  };
  const openCreateExport = () => {
    state.dialog = {
      kind: 'createExport',
      title: '创建导出任务',
      requiresConfirm: true,
      confirming: false,
      confirmText: '确认创建导出任务？任务异步执行；仅输出受限的 inventory 摘要，不包含任务正文或密钥。',
      busy: false,
      error: null,
      commandId: commandIdOf('export', generateId),
      lastFingerprint: null,
      fields: [
        { name: 'exportId', label: '导出 ID（可选，留空由服务端生成）', type: 'text', value: '' },
        { name: 'maxRows', label: '最大行数（1..10000，可选）', type: 'text', value: '' },
        { name: 'maxBytes', label: '最大字节数（1..33554432，可选）', type: 'text', value: '' },
        { name: 'maxAttempts', label: '最大尝试次数（可选）', type: 'text', value: '' }
      ]
    };
    emit();
    return true;
  };
  const openCleanup = (mode = 'backups') => {
    const selected = CLEANUP_MODES.has(mode) ? mode : 'backups';
    state.dialog = {
      kind: 'cleanup',
      title: '清理运维产物',
      requiresConfirm: true,
      confirming: false,
      confirmText: selected === 'backups'
        ? '将永久删除超出保留数量的旧备份；最新 keepCount 个与受保护引用始终保留。确认清理？'
        : selected === 'exports'
          ? '将删除过期且未受保护的已完成导出产物，排队/运行中的任务不会被删除。确认清理？'
          : '将清理过期的暂存目录与临时文件。确认清理？',
      busy: false,
      error: null,
      fields: [
        { name: 'mode', label: '清理对象', type: 'select', options: [['backups', '备份'], ['exports', '导出产物'], ['staging', '暂存文件']], value: selected },
        { name: 'keepCount', label: '保留最新备份数（>=1）', type: 'text', value: '2' },
        { name: 'olderThanMs', label: '仅早于（毫秒，可选）', type: 'text', value: '' },
        { name: 'protectedBackupIds', label: '受保护备份 ID（逗号分隔，可选）', type: 'text', value: '' },
        { name: 'retentionMs', label: '导出保留时长（毫秒）', type: 'text', value: '604800000' },
        { name: 'protectedExportIds', label: '受保护导出 ID（逗号分隔，可选）', type: 'text', value: '' },
        { name: 'staleAfterMs', label: '暂存过期时长（毫秒，可选）', type: 'text', value: '' }
      ]
    };
    emit();
    return true;
  };
  const updateDialogField = (name, value) => {
    const dialog = state.dialog;
    if (!dialog || dialog.busy || dialog.kind === 'restore') return;
    if (!dialog.fields.some((field) => field.name === name)) return;
    dialog.fields = dialog.fields.map((field) => field.name === name ? { ...field, value: typeof value === 'boolean' ? value : String(value ?? '') } : field);
    dialog.confirming = false;
    dialog.error = null;
    if (dialog.kind === 'cleanup' && name === 'mode') {
      dialog.confirmText = value === 'backups'
        ? '将永久删除超出保留数量的旧备份；最新 keepCount 个与受保护引用始终保留。确认清理？'
        : value === 'exports'
          ? '将删除过期且未受保护的已完成导出产物，排队/运行中的任务不会被删除。确认清理？'
          : '将清理过期的暂存目录与临时文件。确认清理？';
    }
    emit();
  };
  const fieldValue = (dialog, name) => dialog.fields.find((field) => field.name === name)?.value ?? '';

  const previewRestore = async () => {
    const dialog = state.dialog;
    if (!dialog || dialog.kind !== 'restore') return false;
    const backupId = dialog.backupId;
    updateDialog({ step: 'previewing', preview: null, previewError: null, error: null, confirming: false });
    try {
      if (!client) throw uiError('tool_gateway_unavailable', undefined, { retryable: true });
      if (!isSafeOpsId(backupId)) throw uiError('invalid_backup_id', undefined, { retryable: false });
      const preview = normalizeOpsRestorePreview(await client.previewRestore(backupId));
      if (!state.dialog || state.dialog.kind !== 'restore' || state.dialog.backupId !== backupId) return false;
      updateDialog({ step: 'ready', preview, previewError: null });
      return true;
    } catch (error) {
      if (!state.dialog || state.dialog.kind !== 'restore' || state.dialog.backupId !== backupId) return false;
      updateDialog({ step: 'preview-error', preview: null, previewError: normalizeError(error) });
      return false;
    }
  };
  const openRestoreDialog = async (backupId) => {
    if (!isSafeOpsId(backupId)) return false;
    state.dialog = {
      kind: 'restore',
      title: '从备份恢复',
      backupId,
      step: 'previewing',
      preview: null,
      previewError: null,
      confirming: false,
      confirmText: '恢复会替换当前团队数据库、轮换 incarnation 并使旧会话/游标失效；必须从新快照重建。确认恢复？',
      busy: false,
      error: null
    };
    emit();
    return previewRestore();
  };
  const setConfirming = (checked) => {
    if (!state.dialog || state.dialog.busy || state.dialog.kind === 'restore') return;
    state.dialog.confirming = checked === true;
    state.dialog.error = null;
    emit();
  };

  const reconcileAfterUnknown = async (names) => {
    updateAction({ reconcileNeeded: true, reconciled: false });
    const result = await Promise.all(names.map((name) => loadOne(name)));
    updateAction({ reconciled: result.every(Boolean) });
  };

  const finishFailure = async (dialog, error, reconcileNames, failedInfo = null) => {
    const normalized = normalizeError(error);
    dialog.busy = false;
    dialog.confirming = false;
    dialog.error = normalized;
    state.dialog = dialog;
    state.action = {
      ...state.action,
      pending: false,
      failed: failedInfo,
      error: normalized,
      reconcileNeeded: normalized.executed !== false
    };
    emit();
    if (normalized.executed !== false && reconcileNames.length > 0) await reconcileAfterUnknown(reconcileNames);
    return { ok: false, error: normalized, executed: normalized.executed };
  };

  const submitCreateBackup = async (dialog) => {
    const backupId = String(fieldValue(dialog, 'backupId')).trim();
    if (!isSafeOpsId(backupId)) throw uiError('invalid_action', '备份 ID 只能包含 ASCII 字母、数字、点、下划线、连字符，且不能以点结尾', { retryable: false });
    const reason = String(fieldValue(dialog, 'reason')).trim();
    const materials = parseMaterialsText(fieldValue(dialog, 'materialsText'));
    const body = { backupId, ...(reason ? { reason } : {}), ...(materials ? { materials } : {}) };
    const response = normalizeOpsBackupCreateResult(await client.createBackup(body));
    return { response, successPatch: { kind: 'createBackup', tool: 'ops.backup.create', executed: response.executed, result: response, atMs: now() }, refresh: ['backups', 'health', 'inventory'], failedInfo: null };
  };
  const submitCreateExport = async (dialog) => {
    const exportId = String(fieldValue(dialog, 'exportId')).trim();
    if (exportId && !isSafeOpsId(exportId)) throw uiError('invalid_action', '导出 ID 非法', { retryable: false });
    const maxRows = parseOptionalInteger(fieldValue(dialog, 'maxRows'), { min: 1, max: MAX_EXPORT_ROWS, name: '最大行数' });
    const maxBytes = parseOptionalInteger(fieldValue(dialog, 'maxBytes'), { min: 1, max: MAX_EXPORT_BYTES, name: '最大字节数' });
    const maxAttempts = parseOptionalInteger(fieldValue(dialog, 'maxAttempts'), { min: 1, max: 100, name: '最大尝试次数' });
    const fingerprint = JSON.stringify([exportId, maxRows ?? null, maxBytes ?? null, maxAttempts ?? null]);
    if (dialog.lastFingerprint && dialog.lastFingerprint !== fingerprint) dialog.commandId = commandIdOf('export', generateId);
    dialog.lastFingerprint = fingerprint;
    const request = { commandId: dialog.commandId, format: 'jsonl', ...(exportId ? { exportId } : {}), ...(maxRows !== undefined ? { maxRows } : {}), ...(maxBytes !== undefined ? { maxBytes } : {}), ...(maxAttempts !== undefined ? { maxAttempts } : {}) };
    const response = normalizeOpsExportCreateResult(await client.createExport(request));
    return { response, successPatch: { kind: 'createExport', tool: 'ops.export.create', executed: response.executed, result: response, atMs: now() }, refresh: ['exports'], failedInfo: { commandId: dialog.commandId, request } };
  };
  const submitCleanup = async (dialog) => {
    const mode = fieldValue(dialog, 'mode');
    if (!CLEANUP_MODES.has(mode)) throw uiError('invalid_action', '清理对象非法', { retryable: false });
    let body;
    if (mode === 'backups') {
      const keepCount = parseOptionalInteger(fieldValue(dialog, 'keepCount'), { min: 1, max: 1000, name: 'keepCount', required: true });
      const olderThanMs = parseOptionalInteger(fieldValue(dialog, 'olderThanMs'), { min: 0, max: Number.MAX_SAFE_INTEGER, name: 'olderThanMs' });
      const protectedBackupIds = parseOptionalIdList(fieldValue(dialog, 'protectedBackupIds'), 'protectedBackupIds');
      body = { mode, keepCount, ...(olderThanMs !== undefined ? { olderThanMs } : {}), ...(protectedBackupIds ? { protectedBackupIds } : {}) };
    } else if (mode === 'exports') {
      const retentionMs = parseOptionalInteger(fieldValue(dialog, 'retentionMs'), { min: 0, max: Number.MAX_SAFE_INTEGER, name: 'retentionMs' });
      const protectedExportIds = parseOptionalIdList(fieldValue(dialog, 'protectedExportIds'), 'protectedExportIds');
      body = { mode, ...(retentionMs !== undefined ? { retentionMs } : {}), ...(protectedExportIds ? { protectedExportIds } : {}) };
    } else {
      const staleAfterMs = parseOptionalInteger(fieldValue(dialog, 'staleAfterMs'), { min: 0, max: Number.MAX_SAFE_INTEGER, name: 'staleAfterMs' });
      body = { mode, ...(staleAfterMs !== undefined ? { staleAfterMs } : {}) };
    }
    const response = normalizeOpsCleanupResult(await client.cleanup(body));
    return { response, successPatch: { kind: 'cleanup', tool: 'ops.cleanup', executed: response.executed, result: response, atMs: now() }, refresh: [mode === 'backups' ? 'backups' : mode === 'exports' ? 'exports' : 'inventory'], failedInfo: null };
  };
  const submitRestore = async (dialog) => {
    const preview = dialog.preview;
    if (!preview || preview.canApply !== true) throw uiError('restore_blocked', undefined, { retryable: false });
    const request = { backupId: dialog.backupId, confirm: true, confirmTeamId: teamId ?? client.teamId ?? undefined };
    const response = normalizeOpsRestoreResult(await client.applyRestore(request, { signal: undefined }));
    return { response, successPatch: { kind: 'restoreApply', tool: 'ops.restore.apply', executed: response.executed, result: response, atMs: now() }, refresh: ['health', 'inventory', 'recovery', 'backups', 'exports'], failedInfo: null, restored: true };
  };

  const submitDialog = async () => {
    const dialog = state.dialog;
    if (!dialog) return { ok: false, error: uiError('invalid_action', '没有待提交的运维操作', { retryable: false }) };
    if (dialog.busy || state.action.pending) return { ok: false, error: uiError('busy', undefined, { retryable: true }) };
    if (dialog.kind === 'restore') {
      if (dialog.step === 'previewing') return { ok: false, error: uiError('busy', '正在生成恢复预览', { retryable: true }) };
      if (dialog.step === 'preview-error' || !dialog.preview?.canApply) {
        const error = dialog.previewError ?? uiError('restore_blocked', undefined, { retryable: false });
        updateDialog({ error, confirming: false });
        return { ok: false, error };
      }
      if (!dialog.confirming) {
        updateDialog({ confirming: true, error: null });
        return { ok: false, confirmRequired: true };
      }
    } else if (dialog.requiresConfirm && !dialog.confirming) {
      updateDialog({ confirming: true, error: null });
      return { ok: false, confirmRequired: true };
    }
    if (!client) {
      const error = uiError('tool_gateway_unavailable', '运维代理尚未接入', { retryable: true });
      updateDialog({ error });
      return { ok: false, error };
    }
    state.dialog = { ...dialog, busy: true, error: null };
    state.action = { ...state.action, pending: true, error: null, reconcileNeeded: false, reconciled: false };
    emit();
    try {
      let outcome;
      if (dialog.kind === 'createBackup') outcome = await submitCreateBackup(dialog);
      else if (dialog.kind === 'createExport') outcome = await submitCreateExport(dialog);
      else if (dialog.kind === 'cleanup') outcome = await submitCleanup(dialog);
      else if (dialog.kind === 'restore') outcome = await submitRestore(dialog);
      else throw uiError('invalid_action', '未知运维操作', { retryable: false });
      state.dialog = null;
      state.action = { pending: false, failed: null, error: null, receipt: outcome.successPatch, reconcileNeeded: false, reconciled: false };
      emit();
      await Promise.all(outcome.refresh.map((name) => loadOne(name)));
      if (outcome.restored) {
        state.action = { ...state.action, reconcileNeeded: false, reconciled: true };
        emit();
        try {
          onRestored?.(outcome.successPatch.result);
        } catch {}
      }
      return { ok: true, receipt: state.action.receipt };
    } catch (error) {
      const normalized = normalizeError(error);
      if (!(error instanceof OpsError) && normalized.executed === undefined && ['invalid_action', 'invalid_backup_id', 'invalid_export_id', 'restore_blocked'].includes(normalized.code)) normalized.executed = false;
      const failedInfo = dialog.kind === 'createExport' ? { ...dialog, payloadFingerprint: JSON.stringify(dialog.fields.map((field) => [field.name, field.value])) } : null;
      const reconcile = dialog.kind === 'restore' ? RESOURCE_NAMES : dialog.kind === 'createBackup' || dialog.kind === 'cleanup' ? ['backups', 'health', 'inventory', 'exports'] : ['exports'];
      return finishFailure(dialog, normalized, normalized.executed !== false ? reconcile : [], failedInfo);
    }
  };

  const verifyBackup = async (backupId) => {
    if (!isSafeOpsId(backupId)) {
      state.verification = { ...state.verification, [backupId]: { phase: 'error', result: null, error: uiError('invalid_backup_id', undefined, { retryable: false }) } };
      emit();
      return false;
    }
    state.verification = { ...state.verification, [backupId]: { phase: 'loading', result: null, error: null } };
    emit();
    try {
      if (!client) throw uiError('tool_gateway_unavailable', undefined, { retryable: true });
      const result = normalizeOpsVerifyResult(await client.verifyBackup(backupId));
      state.verification = { ...state.verification, [backupId]: { phase: 'ready', result, error: null } };
      emit();
      return true;
    } catch (error) {
      const normalized = normalizeError(error);
      state.verification = { ...state.verification, [backupId]: { phase: 'error', result: null, error: normalized } };
      state.action = { ...state.action, error: normalized };
      emit();
      return false;
    }
  };

  const clearError = () => {
    state.action = { ...state.action, error: null, failed: null, reconcileNeeded: false, reconciled: false };
    emit();
  };
  const clearReceipt = () => {
    state.action = { ...state.action, receipt: null };
    emit();
  };

  return {
    getState,
    subscribe,
    refreshAll,
    loadOne,
    loadHealth,
    loadInventory,
    loadRecovery,
    loadBackups,
    loadExports,
    openCreateBackup,
    openCreateExport,
    openCleanup,
    openRestoreDialog,
    previewRestore,
    updateDialogField,
    setConfirming,
    closeDialog,
    submitDialog,
    verifyBackup,
    clearError,
    clearReceipt
  };
}

export const OPS_CONTROLLER = Object.freeze({ createOpsController, RESOURCE_NAMES, CLEANUP_MODES });
