export class UiError extends Error {
  constructor(code, message, { retryable = false, status = 0, retryAfterMs = null, cause = undefined } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'UiError';
    this.code = code;
    this.retryable = retryable;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const MESSAGES = Object.freeze({
  cancelled: '请求已取消',
  timeout: '请求超时，请稍后重试',
  network_error: '无法连接服务，请检查连接后重试',
  invalid_response: '服务返回的数据无法识别，请重试',
  invalid_snapshot: '快照数据不完整或格式不正确，请重试',
  waiter_limit_exceeded: '当前查看人数较多，稍后会自动重试',
  events_feed_unavailable: '事件流暂不可用，正在重试',
  read_model_stale: '读模型或附件索引暂不可用，内容未显示为零；请重试',
  read_model_unavailable: '读模型暂不可用，请稍后重试',
  read_model_incarnation_changed: '数据版本已更新，正在重新获取快照',
  read_model_cursor_invalid: '分页游标已失效，请重新加载',
  cursor_invalid: '分页游标已失效，请重新加载',
  retention_compacted: '事件历史已压缩，正在重新获取快照',
  unauthorized: '当前会话未通过认证，请重新登录',
  forbidden: '当前会话无权执行此操作',
  loopback_required: '仅允许本机访问',
  harness_error: '操作未完成，请稍后重试',
  attachment_gateway_unavailable: '附件代理尚未接入，无法上传或预览',
  tool_gateway_unavailable: '操作代理尚未接入，当前仅可查看已加载数据',
  confirm_required: '请先确认此操作',
  busy: '上一项操作仍在处理中，请稍候',
  invalid_action: '操作参数不完整或格式不正确',
  invalid_attachment: '附件标签不符合要求',
  invalid_params: '请求参数不正确',
  task_not_found: '任务不存在或已被移除',
  not_found: '内容不存在或不可读',
  revision_conflict: '数据已被其他操作更新，请重新读取后再试',
  conflict: '数据版本冲突，请重新读取后再试',
  text_encoding_invalid: '文本内容不是有效的 UTF-8，无法显示',
  blob_integrity_failed: '内容完整性校验失败，无法显示',
  blob_unavailable: '内容存储暂不可用，请重试',
  unsupported_ref: '不支持读取该引用内容',
  host_required: '该操作需要宿主环境完成',
  host_retained: '该操作需要宿主环境完成',
  recovery_not_available: '尚未发生恢复操作',
  restore_confirm_required: '恢复操作需要再次明确确认',
  restore_team_mismatch: '恢复确认的团队不匹配',
  restore_blocked: '备份核心校验未通过，不能恢复',
  restore_rollback_failed: '恢复失败且无法确认已回滚，请立即核对健康与恢复状态',
  restore_in_progress: '恢复尚未提交完成或仍在进行，请核对恢复状态',
  restore_failed: '恢复失败，请核对健康、恢复状态与备份列表',
  backup_exists: '备份 ID 已存在，未重复创建',
  backup_barrier_timeout: '备份屏障等待超时，操作未执行，请稍后重试',
  backup_barrier_conflict: '当前团队已有运维屏障，请稍后重试',
  export_idempotency_conflict: '导出幂等键已用于不同请求，请调整后重试',
  export_in_progress: '导出任务正在被其他工作器处理',
  export_capacity: '导出任务容量已满',
  export_limit_invalid: '导出上限参数非法',
  export_format_unsupported: '仅支持 jsonl 导出格式',
  invalid_backup_id: '备份 ID 非法',
  invalid_export_id: '导出 ID 非法',
  invalid_command_id: 'commandId 非法',
  invalid_cleanup_request: '清理请求参数非法',
  invalid_retention: '保留数量参数非法',
  invalid_material_ref: '材料声明非法',
  unsafe_path: '路径不符合安全策略，操作被拒绝',
  unknown_team: '未知团队',
  owner_auth_unavailable: '当前会话未通过 owner 认证，请重新登录',
  upstream_timeout: '服务处理超时，请核对操作状态后重试',
  audit_sink_failed: '审计回执写入失败，请核对操作是否已执行',
  read_only: '当前配置为只读，不能修改',
  revision_conflict: '配置已被其他操作更新，请重新载入后再试',
  stale_leader_epoch: 'leader 身份已变化，已重新读取权威状态，请确认后再操作',
  leader_epoch_required: '缺少当前 leader 身份，已重新读取权威状态',
  roster_revision_conflict: '成员名册已被其他操作更新，请重新载入后再试',
  member_name_conflict: '成员名称已被占用',
  session_already_bound: '该会话已绑定到其他成员',
  member_not_found: '成员不存在',
  copy_failed: '复制失败，请手动选择文本复制'
});

export function uiError(code, message = undefined, options = {}) {
  const safeCode = typeof code === 'string' && code ? code : 'ui_error';
  return new UiError(safeCode, message ?? MESSAGES[safeCode] ?? '操作未完成，请稍后重试', options);
}

export function isAbortError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.code === 'cancelled' || error.cancelled === true));
}

export function toUiError(error) {
  if (error instanceof UiError) return error;
  if (isAbortError(error)) return uiError('cancelled', undefined, { retryable: false });
  if (error && error.name === 'HarnessError') {
    return uiError('harness_error', undefined, { retryable: error.retryable !== false, status: Number.isInteger(error.status) ? error.status : 0, cause: error });
  }
  const status = Number.isInteger(error?.status) ? error.status : (Number.isInteger(error?.statusCode) ? error.statusCode : 0);
  let code = typeof error?.code === 'string' && error.code ? error.code : '';
  if (!code && status === 429) code = 'waiter_limit_exceeded';
  if (!code && status === 401) code = 'unauthorized';
  if (!code && status === 403) code = 'forbidden';
  if (!code && status >= 500) code = 'network_error';
  if (!code && error instanceof TypeError) code = 'network_error';
  if (!code) code = 'ui_error';
  const retryable = typeof error?.retryable === 'boolean'
    ? error.retryable
    : (status === 408 || status === 425 || status === 429 || status >= 500 || code === 'network_error' || code === 'timeout');
  const retryAfterMs = Number.isFinite(error?.retryAfterMs) && error.retryAfterMs >= 0 ? Math.floor(error.retryAfterMs) : null;
  return uiError(code, undefined, { retryable, status, retryAfterMs, cause: error });
}

export function uiErrorMessage(error) {
  const normalized = toUiError(error);
  return normalized.message || MESSAGES[normalized.code] || '操作未完成，请稍后重试';
}

export function isRetryableError(error) {
  return toUiError(error).retryable === true;
}
