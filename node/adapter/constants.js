export const PROTOCOL_VERSION = '1.0';
export const CONTRACT_VERSION = 'moss-team/hooks/v1';
export const MIGRATION_PROMPT_PREFIX = '【MOSS 迁移提示（用户确认）】';
export const PENDING_PROMPT_PREFIX = '【MOSS 团队通知】';
export const HOOK_NAMES = Object.freeze([
  'tools/pre-execute',
  'tools/post-execute',
  'agent/pre-step',
  'session/event',
  'agent/created',
  'tools/change',
  'tools/result',
  'turn/start',
  'turn/end',
  'agent/idle',
  'agent/closed',
  'facts',
]);
export const OBSERVATION_HOOKS = Object.freeze([
  'session/event',
  'tools/change',
  'tools/result',
  'turn/start',
  'turn/end',
  'agent/idle',
  'agent/closed',
  'agent/created',
  'facts',
]);
export const FIXED_TOOL_NAMES = Object.freeze([
  'dmt_summary', 'dmt_list', 'dmt_detail', 'dmt_create', 'dmt_change', 'dmt_comment', 'dmt_block', 'dmt_unblock',
  'dmt_start', 'dmt_progress', 'dmt_submit', 'dmt_complete', 'dmt_accept', 'dmt_reopen', 'dmt_stage_to', 'dmt_arrange',
  'dmt_move', 'dmt_remove', 'dmt_archive', 'dmt_archivable', 'dmt_purge', 'dmt_board_init', 'dmt_board_maintain',
  'dmt_export', 'dmt_discussion_read', 'dmt_discussion_write', 'dmt_agent_archive', 'dmt_session_reset', 'dmt_report_issue',
  'dmt_report_bug', 'dmt_tree', 'dmt_events', 'dmt_content_read',
]);
export const HOST_RETAINED_TOOLS = Object.freeze(['dmt_agent_archive', 'dmt_session_reset']);
export const LEADER_REST_TOOL_NAMES = Object.freeze(['dmt_rest_list', 'dmt_rest_set', 'dmt_rest_clear']);
export const MOSS_ERROR_CODE = Object.freeze({
  UNAVAILABLE: 'MOSS_AUTHORITY_UNAVAILABLE',
  TIMEOUT: 'MOSS_AUTHORITY_TIMEOUT',
  UNKNOWN: 'MOSS_AUTHORITY_UNKNOWN',
  STALE: 'MOSS_AUTHORITY_STALE',
  HEALTH: 'MOSS_HEALTH_NOT_READY',
  PROTOCOL_UNSUPPORTED: 'MOSS_HOOK_PROTOCOL_UNSUPPORTED',
  UNSAFE: 'MOSS_FAIL_CLOSED',
});
export function hookShortName(hookName) {
  if (hookName === 'tools/pre-execute') return 'pre-execute';
  if (hookName === 'tools/post-execute') return 'post-execute';
  if (hookName === 'agent/pre-step') return 'pre-step';
  return hookName;
}
