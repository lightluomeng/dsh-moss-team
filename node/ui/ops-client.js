import { UiError, uiError, isAbortError } from './errors.js';

const TEAM_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 512) => typeof value === 'string' ? value.slice(0, max) : '';
const nullableText = (value, max = 512) => typeof value === 'string' && value ? value.slice(0, max) : null;
const count = (value, fallback = 0) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;
const bool = (value, fallback = false) => typeof value === 'boolean' ? value : fallback;
const stringList = (value, max = 256) => Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, max).map((item) => item.slice(0, 512)) : [];

export class OpsError extends UiError {
  constructor(code, message, { retryable = false, status = 0, retryAfterMs = null, executed = undefined, requestId = null, targetId = null, idempotencyKey = null, cause = undefined } = {}) {
    super(code, message, { retryable, status, retryAfterMs, cause });
    this.name = 'OpsError';
    this.executed = executed === true || executed === false ? executed : undefined;
    this.requestId = nullableText(requestId, 128);
    this.targetId = nullableText(targetId, 128);
    this.idempotencyKey = nullableText(idempotencyKey, 128);
  }
}

export function toOpsError(error) {
  if (error instanceof OpsError) return error;
  if (error instanceof UiError) {
    return new OpsError(error.code, error.message, { retryable: error.retryable, status: error.status, retryAfterMs: error.retryAfterMs, executed: error.executed, cause: error });
  }
  if (isAbortError(error)) return new OpsError('cancelled', '请求已取消', { retryable: false });
  const status = Number.isInteger(error?.status) ? error.status : 0;
  let code = typeof error?.code === 'string' && error.code ? error.code : (status === 429 ? 'waiter_limit_exceeded' : status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : status >= 500 ? 'network_error' : error instanceof TypeError ? 'network_error' : 'ops_failed');
  return new OpsError(code, undefined, {
    retryable: typeof error?.retryable === 'boolean' ? error.retryable : (code === 'network_error' || status === 429 || status >= 500),
    status,
    retryAfterMs: Number.isFinite(error?.retryAfterMs) ? Math.floor(error.retryAfterMs) : null,
    executed: error?.executed,
    cause: error
  });
}

function opsErrorFromBody(body, status) {
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  let code = text(error.code, 128);
  if (!code) code = status === 401 ? 'owner_auth_unavailable' : status === 403 ? 'forbidden' : status === 429 ? 'waiter_limit_exceeded' : status >= 500 ? 'ops_failed' : 'ops_failed';
  const retryable = typeof error.retryable === 'boolean' ? error.retryable : status === 429 || status >= 500;
  const retryAfterMs = Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? Math.floor(error.retryAfterMs) : null;
  const executed = error.executed === true ? true : error.executed === false ? false : undefined;
  return new OpsError(code, undefined, {
    retryable,
    status,
    retryAfterMs,
    executed,
    requestId: error.requestId,
    targetId: error.targetId,
    idempotencyKey: error.idempotencyKey
  });
}

export function isSafeOpsId(value) {
  if (typeof value !== 'string' || !SAFE_ID.test(value) || value.includes('..') || value.endsWith('.')) return false;
  const base = value.split('.')[0].toUpperCase();
  if (['CON', 'PRN', 'AUX', 'NUL'].includes(base) || /^(COM|LPT)[1-9]$/.test(base)) return false;
  return true;
}

export function createBrowserOpsClient({ teamId, fetchImpl = globalThis.fetch, basePath = '/moss-team/client/ops', defaultTimeoutMs = 15000, restoreTimeoutMs = 120000 } = {}) {
  if (typeof teamId !== 'string' || !TEAM_PATTERN.test(teamId)) throw uiError('invalid_params', '团队标识非法', { retryable: false });
  if (typeof fetchImpl !== 'function') throw uiError('invalid_params', '缺少 fetch', { retryable: false });
  const root = String(basePath).replace(/\/+$/, '');
  const request = async (path, { method = 'GET', body = undefined, signal = undefined, timeoutMs = defaultTimeoutMs } = {}) => {
    if (signal?.aborted) throw new OpsError('cancelled', '请求已取消', { retryable: false });
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, timeoutMs));
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      const headers = { accept: 'application/json' };
      if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8';
      let response;
      try {
        response = await fetchImpl(`${root}${path}${path.includes('?') ? '&' : '?'}teamId=${encodeURIComponent(teamId)}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal
        });
      } catch (error) {
        if (timedOut) throw new OpsError('timeout', '请求超时，请核对操作状态后重试', { retryable: true });
        if (signal?.aborted || isAbortError(error)) throw new OpsError('cancelled', '请求已取消', { retryable: false });
        throw toOpsError(error);
      }
      let raw = '';
      try {
        raw = await response.text();
      } catch (error) {
        if (timedOut) throw new OpsError('timeout', '请求超时，请核对操作状态后重试', { retryable: true });
        if (signal?.aborted || isAbortError(error)) throw new OpsError('cancelled', '请求已取消', { retryable: false });
        throw toOpsError(error);
      }
      let parsed = null;
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new OpsError('invalid_response', '运维响应无法识别', { retryable: response.status >= 500, status: response.status });
        }
      }
      if (!response.ok) throw opsErrorFromBody(parsed, response.status);
      if (!isRecord(parsed)) throw new OpsError('invalid_response', '运维响应无法识别', { retryable: false, status: response.status });
      return parsed;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  };
  return {
    teamId,
    getHealth: (opts = {}) => request('/health', { signal: opts.signal }),
    getInventory: (opts = {}) => request('/inventory', { signal: opts.signal }),
    getRecovery: (opts = {}) => request('/recovery', { signal: opts.signal }),
    getBackups: (opts = {}) => request('/backups', { signal: opts.signal }),
    getExports: (opts = {}) => request('/exports', { signal: opts.signal }),
    createBackup: ({ backupId, reason = undefined, materials = undefined } = {}, opts = {}) => request('/backups', { method: 'POST', body: { backupId, ...(reason ? { reason } : {}), ...(materials ? { materials } : {}) }, signal: opts.signal }),
    verifyBackup: (backupId, opts = {}) => request(`/backups/${encodeURIComponent(backupId)}/verify`, { method: 'POST', body: {}, signal: opts.signal }),
    previewRestore: (backupId, opts = {}) => request('/restores/preview', { method: 'POST', body: { backupId }, signal: opts.signal }),
    applyRestore: ({ backupId, confirm, confirmTeamId = undefined } = {}, opts = {}) => request('/restores/apply', { method: 'POST', body: { backupId, confirm: confirm === true, ...(confirmTeamId ? { confirmTeamId } : {}) }, signal: opts.signal, timeoutMs: restoreTimeoutMs }),
    createExport: ({ commandId, exportId = undefined, format = 'jsonl', maxRows = undefined, maxBytes = undefined, maxAttempts = undefined } = {}, opts = {}) => request('/exports', { method: 'POST', body: { commandId, format, ...(exportId ? { exportId } : {}), ...(Number.isInteger(maxRows) ? { maxRows } : {}), ...(Number.isSafeInteger(maxBytes) ? { maxBytes } : {}), ...(Number.isInteger(maxAttempts) ? { maxAttempts } : {}) }, signal: opts.signal }),
    cleanup: (body, opts = {}) => request('/cleanup', { method: 'POST', body, signal: opts.signal })
  };
}

function requireRecord(value, name) {
  if (!isRecord(value)) throw uiError('invalid_response', `${name} 无法识别`, { retryable: true });
  return value;
}

export function normalizeOpsRecovery(raw) {
  const state = requireRecord(raw, '恢复状态');
  return {
    teamId: text(state.teamId, 128),
    incarnation: text(state.incarnation, 256),
    previousIncarnation: text(state.previousIncarnation, 256),
    backupId: text(state.backupId, 128),
    restoredAtMs: count(state.restoredAtMs, 0),
    degradedMaterials: bool(state.degradedMaterials),
    materialWarnings: stringList(state.materialWarnings, 64),
    phase: text(state.phase, 32) || 'active',
    tokensInvalidated: bool(state.tokensInvalidated),
    snapshotRequired: bool(state.snapshotRequired),
    tokensInvalidBeforeMs: count(state.tokensInvalidBeforeMs, 0),
    authorityCacheInvalidBeforeMs: count(state.authorityCacheInvalidBeforeMs, 0)
  };
}

export function normalizeOpsHealth(raw) {
  const health = requireRecord(raw, '健康状态');
  return {
    teamId: text(health.teamId, 128),
    status: text(health.status, 64) || 'unknown',
    code: text(health.code, 128) || 'unknown',
    retryable: bool(health.retryable),
    coreReady: bool(health.coreReady),
    degraded: bool(health.degraded),
    reason: text(health.reason, 512),
    backupBarrierActive: bool(health.backupBarrierActive),
    legacyBoardDetected: bool(health.legacyBoardDetected),
    schemaVersion: count(health.schemaVersion, 0),
    incarnation: text(health.incarnation, 256),
    recovery: health.recovery === null || health.recovery === undefined ? null : normalizeOpsRecovery(health.recovery)
  };
}

export function normalizeOpsInventory(raw) {
  const inventory = requireRecord(raw, '清册');
  const grainStateCounts = {};
  if (isRecord(inventory.grainStateCounts)) {
    for (const [key, value] of Object.entries(inventory.grainStateCounts)) {
      if (typeof key === 'string' && key && Number.isSafeInteger(value) && value >= 0) grainStateCounts[key] = value;
    }
  }
  return {
    teamId: text(inventory.teamId, 128),
    capturedAtMs: count(inventory.capturedAtMs, 0),
    schemaVersion: count(inventory.schemaVersion, 0),
    incarnation: text(inventory.incarnation, 256),
    lastShutdown: text(inventory.lastShutdown, 128),
    journalMode: text(inventory.journalMode, 64),
    grainRows: count(inventory.grainRows, 0),
    walSizeBytes: count(inventory.walSizeBytes, 0),
    dbSizeBytes: count(inventory.dbSizeBytes, 0),
    tables: stringList(inventory.tables, 256),
    grainStateCounts,
    migrationVersions: Array.isArray(inventory.migrationVersions) ? inventory.migrationVersions.filter((value) => Number.isInteger(value)).slice(0, 256) : [],
    legacyBoardDetected: bool(inventory.legacyBoardDetected)
  };
}

export function normalizeOpsBackupSummary(raw) {
  const backup = requireRecord(raw, '备份');
  const backupId = text(backup.backupId, 128);
  if (!backupId) throw uiError('invalid_response', '备份缺少标识', { retryable: true });
  const materials = Array.isArray(backup.materials) ? backup.materials.filter(isRecord).slice(0, 256).map((item) => ({
    refId: text(item.refId, 128),
    strategy: text(item.strategy, 32),
    bytes: count(item.bytes, 0),
    sha256: nullableText(item.sha256, 128),
    required: bool(item.required)
  })).filter((item) => item.refId) : [];
  return {
    backupId,
    teamId: text(backup.teamId, 128),
    createdAtMs: count(backup.createdAtMs, 0),
    dbSchemaVersion: count(backup.dbSchemaVersion, 0),
    incarnation: text(backup.incarnation, 256),
    sourceAuthoritySeq: count(backup.sourceAuthoritySeq, 0),
    leaderEpoch: count(backup.leaderEpoch, 0),
    grainRows: count(backup.grainRows, 0),
    fileCount: count(backup.fileCount, 0),
    totalBytes: count(backup.totalBytes, 0),
    materials,
    includesOutboxLedgerProof: bool(backup.includesOutboxLedgerProof)
  };
}

export function normalizeOpsBackups(raw) {
  const body = requireRecord(raw, '备份列表');
  if (!Array.isArray(body.items)) throw uiError('invalid_response', '备份列表缺少条目', { retryable: true });
  const items = body.items.map(normalizeOpsBackupSummary);
  return { items, count: count(body.count, items.length) };
}

export function normalizeOpsExportJob(raw) {
  const job = requireRecord(raw, '导出任务');
  const exportId = text(job.exportId, 128);
  if (!exportId) throw uiError('invalid_response', '导出任务缺少标识', { retryable: true });
  return {
    exportId,
    teamId: text(job.teamId, 128),
    commandId: text(job.commandId, 128),
    format: text(job.format, 32) || 'jsonl',
    state: text(job.state, 32) || 'unknown',
    attempts: count(job.attempts, 0),
    maxAttempts: count(job.maxAttempts, 0),
    maxRows: count(job.maxRows, 0),
    maxBytes: count(job.maxBytes, 0),
    rowCount: count(job.rowCount, 0),
    bytes: count(job.bytes, 0),
    sha256: nullableText(job.sha256, 128),
    errorCode: nullableText(job.errorCode, 128),
    retryable: bool(job.retryable),
    createdAtMs: count(job.createdAtMs, 0),
    updatedAtMs: count(job.updatedAtMs, 0),
    nextAttemptAtMs: count(job.nextAttemptAtMs, 0),
    completedAtMs: Number.isSafeInteger(job.completedAtMs) ? job.completedAtMs : null,
    restricted: true,
    source: text(job.source, 64) || 'inventory-summary-only'
  };
}

export function normalizeOpsExports(raw) {
  const body = requireRecord(raw, '导出列表');
  if (!Array.isArray(body.items)) throw uiError('invalid_response', '导出列表缺少条目', { retryable: true });
  const items = body.items.map(normalizeOpsExportJob);
  return { items, count: count(body.count, items.length) };
}

function executedOf(raw, fallback = undefined) {
  return raw.executed === true ? true : raw.executed === false ? false : fallback;
}

export function normalizeOpsVerifyResult(raw) {
  const body = requireRecord(raw, '备份校验');
  return {
    ok: bool(body.ok),
    coreValid: bool(body.coreValid),
    degraded: bool(body.degraded),
    state: text(body.state, 64) || 'unknown',
    errors: stringList(body.errors, 64),
    warnings: stringList(body.warnings, 64),
    missingMaterialRefs: stringList(body.missingMaterialRefs, 64),
    manifest: body.manifest === null || body.manifest === undefined ? null : normalizeOpsBackupSummary(body.manifest),
    executed: executedOf(body, false)
  };
}

export function normalizeOpsRestorePreview(raw) {
  const body = requireRecord(raw, '恢复预览');
  return {
    backupId: text(body.backupId, 128),
    teamId: text(body.teamId, 128),
    canApply: bool(body.canApply),
    coreValid: bool(body.coreValid),
    degraded: bool(body.degraded),
    state: text(body.state, 64) || 'unknown',
    proposedIncarnation: text(body.proposedIncarnation, 256),
    currentIncarnation: text(body.currentIncarnation, 256),
    errors: stringList(body.errors, 64),
    warnings: stringList(body.warnings, 64),
    executed: executedOf(body, false)
  };
}

export function normalizeOpsRestoreResult(raw) {
  const body = requireRecord(raw, '恢复结果');
  const alreadyApplied = bool(body.alreadyApplied);
  return {
    ok: body.ok === true,
    applied: body.applied === undefined ? !alreadyApplied : bool(body.applied),
    alreadyApplied,
    backupId: text(body.backupId, 128),
    teamId: text(body.teamId, 128),
    incarnation: text(body.incarnation, 256),
    previousIncarnation: text(body.previousIncarnation, 256),
    degraded: bool(body.degraded),
    state: text(body.state, 64) || (bool(body.degraded) ? 'degraded-materials' : 'restored'),
    tokensInvalidated: bool(body.tokensInvalidated),
    snapshotRequired: bool(body.snapshotRequired, true),
    warnings: stringList(body.warnings, 64),
    executed: executedOf(body, !alreadyApplied)
  };
}

export function normalizeOpsCleanupResult(raw) {
  const body = requireRecord(raw, '清理结果');
  return {
    ok: body.ok === true,
    mode: text(body.mode, 32),
    removed: count(body.removed, 0),
    kept: count(body.kept, 0),
    protected: count(body.protected, 0),
    failed: count(body.failed, 0),
    removedIds: stringList(body.removedIds, 512),
    executed: executedOf(body, true)
  };
}

export function normalizeOpsBackupCreateResult(raw) {
  const body = requireRecord(raw, '备份创建结果');
  return { ok: body.ok === true, backup: normalizeOpsBackupSummary(body.backup), executed: executedOf(body, true) };
}

export function normalizeOpsExportCreateResult(raw) {
  const body = requireRecord(raw, '导出创建结果');
  return { ok: body.ok === true, job: normalizeOpsExportJob(body.job), executed: executedOf(body, true) };
}

export const OPS_CONTRACT = Object.freeze({
  routes: Object.freeze([
    'GET /moss-team/client/ops/health',
    'GET /moss-team/client/ops/inventory',
    'GET /moss-team/client/ops/recovery',
    'GET /moss-team/client/ops/backups',
    'GET /moss-team/client/ops/exports',
    'POST /moss-team/client/ops/backups',
    'POST /moss-team/client/ops/backups/{backupId}/verify',
    'POST /moss-team/client/ops/restores/preview',
    'POST /moss-team/client/ops/restores/apply',
    'POST /moss-team/client/ops/exports',
    'POST /moss-team/client/ops/cleanup'
  ]),
  createBrowserOpsClient,
  isSafeOpsId
});
