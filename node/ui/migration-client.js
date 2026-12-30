const TEAM_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const COMMAND_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const PATH_RE = /^\.moss-team\/[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const CODE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const ROLE_RE = /^(legacy_tasks|legacy_meta|legacy_archived|legacy_backup)$/;
const FORMAT_RE = /^(json|jsonl)$/;

const MESSAGES = Object.freeze({
  cancelled: '请求已取消，可稍后重试',
  timeout: '请求超时，旧文件未被确认删除；请刷新后重试',
  network_error: '无法连接本地迁移服务，请稍后重试',
  invalid_response: '迁移服务返回的数据无法识别，请重试',
  request_failed: '操作未完成，请稍后重试',
  forbidden: '当前会话未通过本地 owner 认证',
  team_forbidden: '当前会话无权访问该团队',
  invalid_team: '团队标识非法',
  invalid_query: '请求参数非法',
  invalid_path: '请求路径非法',
  csrf_origin_required: '缺少同源 Origin，操作被拒绝',
  invalid_origin: '请求来源不可信，操作被拒绝',
  invalid_host: '仅允许本机访问',
  csrf_denied: '跨站请求被拒绝',
  unsupported_media_type: '仅接受 application/json 请求',
  request_too_large: '请求体过大',
  invalid_request: '请求内容不符合迁移接口约束',
  invalid_command_id: '操作标识非法',
  confirm_required: '请先显式确认此操作',
  no_legacy_board: '当前未检测到旧格式任务数据',
  migration_unavailable: '迁移服务尚未接入',
  workspace_unavailable: '无法定位团队工作区，请确认团队绑定',
  migration_state_unavailable: '本地迁移状态不可写，操作未执行',
  audit_unavailable: '本地迁移审计不可写，操作未执行',
  confirmation_invalid: '确认凭据无效，请刷新后重新确认',
  confirmation_replayed: '该确认凭据已使用，不会再次删除；请刷新状态',
  confirmation_expired: '确认已过期，未删除任何文件；请刷新后重新确认',
  confirmation_stale: '旧格式文件清单或内容已变化，未删除任何文件；请刷新后重新确认',
  confirmation_unavailable: '当前无法取得一次性确认凭据，请刷新后重试',
  command_id_conflict: '操作标识已被其他请求使用，请刷新后重试',
  leader_unavailable: '未找到 leader 对话入口，提示未发送',
  host_prompt_unavailable: '可信宿主提示接口不可用，提示未发送',
  prompt_timeout: '发送提示超时，未确认送达，请重试',
  prompt_cancelled: '发送提示已取消，可重试',
  prompt_failed: '宿主未接受提示，未确认送达；请重试',
  permission_denied: '权限不足，文件未删除',
  file_busy: '文件正被占用，未删除',
  file_changed: '文件在确认后发生变化，未删除',
  unsafe_entry: '条目不是旧板普通文件或路径不安全，未删除',
  delete_failed: '删除失败，文件可能仍在，请核对后重试',
  delete_partial: '部分旧文件未删除，请查看原因与未删清单后重新确认',
  migration_failed: '迁移操作未完成，请稍后重试',
});

export class MigrationUiError extends Error {
  constructor(code, { status = 0, retryable = false, cause = undefined } = {}) {
    super(migrationErrorMessage({ code }));
    this.name = 'MigrationUiError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    if (cause !== undefined) this.cause = cause;
  }
}

export function migrationErrorMessage(error) {
  const code = typeof error === 'string' ? error : error?.code;
  return MESSAGES[code] ?? MESSAGES.request_failed;
}

export function toMigrationError(error) {
  if (error instanceof MigrationUiError) return error;
  const code = typeof error?.code === 'string' && CODE_RE.test(error.code) ? error.code : 'request_failed';
  const status = Number.isInteger(error?.status) ? error.status : 0;
  if (error?.name === 'AbortError') return new MigrationUiError('cancelled', { status: 0, retryable: true, cause: error });
  if (error?.name === 'TimeoutError') return new MigrationUiError('timeout', { status: 0, retryable: true, cause: error });
  if (code === 'request_failed' && status >= 500) return new MigrationUiError('network_error', { status, retryable: true, cause: error });
  return new MigrationUiError(code, {
    status,
    retryable: typeof error?.retryable === 'boolean' ? error.retryable : (status >= 500 || status === 429),
    cause: error,
  });
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function invalid() {
  return new MigrationUiError('invalid_response', { retryable: true });
}

function safePath(value) {
  return typeof value === 'string' && PATH_RE.test(value) && !value.includes('..') && !value.endsWith('.');
}

function normalizeItems(value) {
  if (!Array.isArray(value)) throw invalid();
  return value.map(item => {
    if (!isRecord(item) || !safePath(item.path) || typeof item.role !== 'string' || !ROLE_RE.test(item.role) || typeof item.format !== 'string' || !FORMAT_RE.test(item.format)) throw invalid();
    if (typeof item.label !== 'string' || item.label.length === 0 || item.label.length > 80 || !Number.isInteger(item.sizeBytes) || item.sizeBytes < 0) throw invalid();
    return { path: item.path, role: item.role, format: item.format, label: item.label, sizeBytes: item.sizeBytes };
  });
}

function normalizeTime(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeFailure(value) {
  if (value === null || value === undefined) return null;
  if (!isRecord(value) || typeof value.code !== 'string' || !CODE_RE.test(value.code)) throw invalid();
  return {
    code: value.code,
    message: typeof value.message === 'string' ? value.message : '',
    retryable: value.retryable !== false,
    failedAtMs: normalizeTime(value.failedAtMs),
  };
}

export function normalizeMigrationStatus(raw) {
  if (!isRecord(raw) || typeof raw.detected !== 'boolean') throw invalid();
  if (raw.detected) {
    if (typeof raw.countKnown !== 'boolean' || typeof raw.corrupt !== 'boolean') throw invalid();
    if (raw.countKnown && (!Number.isInteger(raw.unfinishedCount) || raw.unfinishedCount < 0)) throw invalid();
    if (!raw.countKnown && raw.unfinishedCount !== null) throw invalid();
    if (typeof raw.promptText !== 'string' || raw.promptText.trim().length === 0 || raw.promptText.length > 4000) throw invalid();
    if (raw.promptHash !== null && (typeof raw.promptHash !== 'string' || !HASH_RE.test(raw.promptHash))) throw invalid();
  } else if (raw.items !== undefined && (!Array.isArray(raw.items) || raw.items.length > 0)) {
    throw invalid();
  }
  const items = raw.detected ? normalizeItems(raw.items) : [];
  let confirmation = null;
  if (raw.confirmation !== null && raw.confirmation !== undefined) {
    if (!raw.detected || !isRecord(raw.confirmation) || typeof raw.confirmation.token !== 'string' || !TOKEN_RE.test(raw.confirmation.token) || !Number.isFinite(raw.confirmation.expiresAtMs)) throw invalid();
    confirmation = { token: raw.confirmation.token, expiresAtMs: raw.confirmation.expiresAtMs };
  }
  if (!isRecord(raw.state)) throw invalid();
  const state = {
    promptedAtMs: normalizeTime(raw.state.promptedAtMs),
    sentAtMs: normalizeTime(raw.state.sentAtMs),
    sent: raw.state.sent === true,
    failed: raw.state.failed === true,
    lastFailure: normalizeFailure(raw.state.lastFailure),
    promptHash: raw.state.promptHash === null || raw.state.promptHash === undefined ? null : raw.state.promptHash,
    deliveryId: typeof raw.state.deliveryId === 'string' ? raw.state.deliveryId : null,
  };
  const warnings = Array.isArray(raw.warnings) ? raw.warnings.filter(code => typeof code === 'string' && CODE_RE.test(code)).slice(0, 16) : [];
  return {
    teamId: typeof raw.teamId === 'string' ? raw.teamId : '',
    detected: raw.detected,
    corrupt: raw.corrupt === true,
    countKnown: raw.countKnown === true,
    unfinishedCount: raw.detected && raw.countKnown ? raw.unfinishedCount : null,
    promptText: raw.detected ? raw.promptText : null,
    promptHash: raw.detected && typeof raw.promptHash === 'string' ? raw.promptHash : null,
    items,
    scanRevision: raw.detected && typeof raw.scanRevision === 'string' && HASH_RE.test(raw.scanRevision) ? raw.scanRevision : null,
    confirmation,
    state,
    warnings,
    blocking: false,
    newDatabaseDetected: raw.newDatabaseDetected === true,
  };
}

export function normalizeMigrationPromptResult(raw) {
  if (!isRecord(raw) || raw.ok !== true || typeof raw.sent !== 'boolean' || typeof raw.executed !== 'boolean') throw invalid();
  return {
    ok: true,
    sent: raw.sent,
    duplicate: raw.duplicate === true,
    alreadySent: raw.alreadySent === true,
    replayed: raw.replayed === true,
    executed: raw.executed,
    promptHash: typeof raw.promptHash === 'string' && HASH_RE.test(raw.promptHash) ? raw.promptHash : null,
    requestId: typeof raw.requestId === 'string' ? raw.requestId : null,
    deliveryId: typeof raw.deliveryId === 'string' ? raw.deliveryId : null,
    sentAtMs: normalizeTime(raw.sentAtMs),
    promptedAtMs: normalizeTime(raw.promptedAtMs),
    mode: raw.mode === 'queue' ? 'queue' : null,
    sourceKind: raw.sourceKind === 'user' ? 'user' : null,
    auditSinkFailed: raw.auditSinkFailed === true,
  };
}

function stringPaths(value, max = 64) {
  if (!Array.isArray(value) || value.length > max) throw invalid();
  return value.map(item => {
    if (!safePath(item)) throw invalid();
    return item;
  });
}

export function normalizeMigrationDeleteReceipt(raw) {
  if (!isRecord(raw) || typeof raw.ok !== 'boolean' || typeof raw.executed !== 'boolean') throw invalid();
  const deleted = stringPaths(raw.deleted);
  const alreadyAbsent = stringPaths(raw.alreadyAbsent ?? []);
  if (!Array.isArray(raw.failed) || raw.failed.length > 64) throw invalid();
  const failed = raw.failed.map(item => {
    if (!isRecord(item) || !safePath(item.path) || typeof item.code !== 'string' || !CODE_RE.test(item.code)) throw invalid();
    return {
      path: item.path,
      code: item.code,
      message: typeof item.message === 'string' ? item.message : '',
      retryable: item.retryable === true,
    };
  });
  const remaining = normalizeItems(raw.remaining ?? []);
  return {
    ok: raw.ok,
    partial: raw.partial === true,
    executed: raw.executed,
    alreadyDeleted: raw.alreadyDeleted === true,
    replayed: raw.replayed === true,
    deleted,
    alreadyAbsent,
    failed,
    remaining,
    commandId: typeof raw.commandId === 'string' ? raw.commandId : null,
    confirmationId: typeof raw.confirmationId === 'string' ? raw.confirmationId : null,
    auditSinkFailed: raw.auditSinkFailed === true,
    statePersistFailed: raw.statePersistFailed === true,
  };
}

export const MIGRATION_CLIENT_CONTRACT = Object.freeze({
  basePath: '/moss-team/client/migration',
  routes: Object.freeze({ status: '/status', prompt: '/prompt', delete: '/delete' }),
});

function validTeamId(value) {
  return typeof value === 'string' && TEAM_RE.test(value) && value !== '.' && value !== '..'
    && !value.startsWith('.') && !value.endsWith('.') && !value.includes('..');
}

export function createBrowserMigrationClient({ teamId, fetchImpl = globalThis.fetch, basePath = MIGRATION_CLIENT_CONTRACT.basePath, timeoutMs = 30000 } = {}) {
  if (!validTeamId(teamId)) throw new MigrationUiError('invalid_team', { retryable: false });
  if (typeof fetchImpl !== 'function') throw new MigrationUiError('migration_unavailable', { retryable: false });
  if (typeof basePath !== 'string' || !basePath.startsWith('/') || basePath.includes('..') || basePath.includes('?') || basePath.includes('#')) throw new MigrationUiError('invalid_request', { retryable: false });
  const root = basePath.replace(/\/+$/, '');
  const request = async (route, { method = 'GET', body = undefined, signal = undefined } = {}) => {
    const timeout = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
    const onAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener?.('abort', onAbort, { once: true });
    const headers = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    let text;
    try {
      response = await fetchImpl(`${root}${route}?teamId=${encodeURIComponent(teamId)}`, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) throw new MigrationUiError('cancelled', { retryable: true, cause: error });
      if (timedOut) throw new MigrationUiError('timeout', { retryable: true, cause: error });
      throw new MigrationUiError('network_error', { retryable: true, cause: error });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { /* invalid response */ }
    if (!response.ok) {
      const serverError = isRecord(payload) && isRecord(payload.error) ? payload.error : {};
      const code = typeof serverError.code === 'string' && CODE_RE.test(serverError.code) ? serverError.code : 'request_failed';
      throw new MigrationUiError(code, {
        status: Number.isInteger(response.status) ? response.status : 0,
        retryable: typeof serverError.retryable === 'boolean' ? serverError.retryable : response.status >= 500,
      });
    }
    if (!isRecord(payload)) throw invalid();
    return payload;
  };
  return {
    async getStatus({ signal = undefined } = {}) {
      return normalizeMigrationStatus(await request('/status', { signal }));
    },
    async sendPrompt({ commandId, resend = false, confirmed = true, signal = undefined } = {}) {
      if (confirmed !== true) throw new MigrationUiError('confirm_required', { retryable: false });
      if (typeof commandId !== 'string' || !COMMAND_RE.test(commandId) || typeof resend !== 'boolean') throw new MigrationUiError('invalid_command_id', { retryable: false });
      return normalizeMigrationPromptResult(await request('/prompt', { method: 'POST', body: { confirmed: true, commandId, resend }, signal }));
    },
    async deleteLegacy({ commandId, confirmationToken, confirmed = true, signal = undefined } = {}) {
      if (confirmed !== true) throw new MigrationUiError('confirm_required', { retryable: false });
      if (typeof commandId !== 'string' || !COMMAND_RE.test(commandId) || typeof confirmationToken !== 'string' || !TOKEN_RE.test(confirmationToken)) throw new MigrationUiError('confirmation_invalid', { retryable: false });
      return normalizeMigrationDeleteReceipt(await request('/delete', { method: 'POST', body: { confirmed: true, commandId, confirmationToken }, signal }));
    },
  };
}
