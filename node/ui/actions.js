import { uiError } from './errors.js';

export const UI_READ_TOOLS = Object.freeze([
  'dmt_summary', 'dmt_list', 'dmt_detail', 'dmt_tree', 'dmt_events', 'dmt_content_read',
  'dmt_discussion_read', 'dmt_archivable', 'dmt_board_maintain'
]);

export const UI_WRITE_TOOLS = Object.freeze([
  'dmt_create', 'dmt_change', 'dmt_comment', 'dmt_block', 'dmt_unblock', 'dmt_start',
  'dmt_progress', 'dmt_submit', 'dmt_complete', 'dmt_accept', 'dmt_reopen', 'dmt_stage_to',
  'dmt_arrange', 'dmt_move', 'dmt_remove', 'dmt_archive', 'dmt_purge', 'dmt_discussion_write',
  'dmt_board_init'
]);

const READ_SET = new Set(UI_READ_TOOLS);
const WRITE_SET = new Set(UI_WRITE_TOOLS);

const invalid = (detail) => uiError('invalid_action', detail ? `操作参数不正确：${detail}` : undefined, { retryable: false });
const requiredText = (value, name, { trim = true } = {}) => {
  if (typeof value !== 'string' || !(trim ? value.trim() : value)) throw invalid(name);
  return trim ? value.trim() : value;
};
const optionalText = (value) => typeof value === 'string' && value ? value : undefined;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const normalizeDelayedUntil = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw invalid('delayedUntil');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!ISO_DATE_TIME.test(trimmed) || !Number.isFinite(Date.parse(trimmed))) throw invalid('delayedUntil');
  return trimmed;
};
const put = (target, key, value) => {
  if (value !== undefined) target[key] = value;
};

export function buildToolAction(intent, payload = {}) {
  if (!intent || typeof intent !== 'string' || !payload || typeof payload !== 'object') throw invalid('intent');
  const taskId = () => requiredText(payload.taskId, 'taskId');
  switch (intent) {
    case 'create': {
      const title = requiredText(payload.title, 'title');
      const weight = typeof payload.weight === 'string' && payload.weight.trim() ? Number(payload.weight) : payload.weight;
      if (!Number.isInteger(weight) || weight < 1 || weight > 5) throw invalid('weight');
      const args = { title, weight, kind: optionalText(payload.kind) ?? 'impl' };
      put(args, 'parentId', optionalText(payload.parentId));
      put(args, 'brief', optionalText(payload.brief));
      put(args, 'detail', optionalText(payload.detail));
      put(args, 'agent', optionalText(payload.agent));
      put(args, 'flow', optionalText(payload.flow));
      put(args, 'delayedUntil', optionalText(payload.delayedUntil));
      if (payload.mailbox === true) args.mailbox = true;
      return { tool: 'dmt_create', args };
    }
    case 'edit':
    case 'change': {
      const field = requiredText(payload.field, 'field');
      if (!['title', 'brief', 'detail', 'outcome', 'agent', 'weight', 'refs', 'mailbox', 'delayedUntil', 'reason'].includes(field)) throw invalid('field');
      const args = { taskId: taskId(), field };
      let value = payload.value;
      if (field === 'weight') {
        value = typeof value === 'string' && value.trim() ? Number(value) : value;
        if (!Number.isInteger(value) || value < 1 || value > 5) throw invalid('weight');
      } else if (field === 'mailbox') {
        if (typeof value !== 'boolean') throw invalid('mailbox');
      } else if (field === 'refs') {
        if (value !== null && !Array.isArray(value) && typeof value !== 'string') throw invalid('refs');
      } else if (field === 'title') {
        value = requiredText(value, 'title');
      } else if (field === 'delayedUntil') {
        value = normalizeDelayedUntil(value);
        args.delayedUntil = value;
      } else {
        if (value !== null && typeof value !== 'string') throw invalid(field);
      }
      args.value = value;
      put(args, 'reason', optionalText(payload.reason));
      if (payload.mode === 'append') {
        if (field !== 'reason') throw invalid('mode');
        args.mode = 'append';
      }
      return { tool: 'dmt_change', args };
    }
    case 'delay': {
      const raw = payload.value !== undefined ? payload.value : payload.until;
      const value = normalizeDelayedUntil(raw);
      return { tool: 'dmt_change', args: { taskId: taskId(), field: 'delayedUntil', value, delayedUntil: value } };
    }
    case 'comment': {
      const text = requiredText(payload.text, 'text', { trim: false });
      if (!text.trim()) throw invalid('text');
      return { tool: 'dmt_comment', args: { taskId: taskId(), text } };
    }
    case 'block': {
      const reason = requiredText(payload.reason, 'reason');
      const waitFor = payload.waitFor === undefined ? ['leader'] : payload.waitFor;
      if (!Array.isArray(waitFor) || waitFor.length === 0 || waitFor.some((value) => !['user', 'leader', 'member'].includes(value))) throw invalid('waitFor');
      const args = { taskId: taskId(), reason, waitFor: [...new Set(waitFor)] };
      put(args, 'preTask', Array.isArray(payload.preTask) ? payload.preTask.filter((value) => typeof value === 'string' && value) : optionalText(payload.preTask) ? [payload.preTask] : undefined);
      return { tool: 'dmt_block', args };
    }
    case 'unblock':
      return { tool: 'dmt_unblock', args: { taskId: taskId(), reason: requiredText(payload.reason, 'reason') } };
    case 'start': {
      const args = { taskId: taskId() };
      put(args, 'reason', optionalText(payload.reason));
      return { tool: 'dmt_start', args };
    }
    case 'progress': {
      const field = optionalText(payload.field) ?? 'reason';
      if (!['reason', 'refs', 'status'].includes(field)) throw invalid('field');
      let value = payload.value;
      if (field === 'status') {
        if (value !== 'inprocess') throw invalid('status');
      } else if (field === 'reason') {
        value = requiredText(value, 'value', { trim: false });
      } else if (value !== null && typeof value !== 'string' && !Array.isArray(value)) throw invalid('refs');
      const args = { taskId: taskId(), field, value };
      put(args, 'mode', payload.mode === 'append' ? 'append' : undefined);
      put(args, 'reason', optionalText(payload.reason));
      return { tool: 'dmt_progress', args };
    }
    case 'submit':
    case 'complete': {
      const tool = intent === 'complete' ? 'dmt_complete' : 'dmt_submit';
      const args = { taskId: taskId() };
      put(args, 'comment', optionalText(payload.comment));
      put(args, 'coverageNote', optionalText(payload.coverageNote));
      if (payload.confirmCoverage === true) args.confirmCoverage = true;
      return { tool, args };
    }
    case 'accept': {
      const args = { taskId: taskId() };
      put(args, 'comment', optionalText(payload.comment));
      put(args, 'reason', optionalText(payload.reason));
      return { tool: 'dmt_accept', args };
    }
    case 'reopen':
      return { tool: 'dmt_reopen', args: { taskId: taskId(), reason: requiredText(payload.reason, 'reason') } };
    case 'stage':
      return { tool: 'dmt_stage_to', args: { taskId: taskId(), stage: requiredText(payload.stage, 'stage'), reason: requiredText(payload.reason, 'reason') } };
    case 'arrange': {
      const args = { taskId: taskId(), agent: requiredText(payload.agent, 'agent') };
      put(args, 'reason', optionalText(payload.reason));
      return { tool: 'dmt_arrange', args };
    }
    case 'move': {
      const beforeId = optionalText(payload.beforeId);
      const afterId = optionalText(payload.afterId);
      if (beforeId && afterId) throw invalid('beforeId/afterId');
      if (!beforeId && !afterId) throw invalid('beforeId/afterId');
      return { tool: 'dmt_move', args: { taskId: taskId(), ...(beforeId ? { beforeId } : { afterId }) } };
    }
    case 'remove': {
      if (payload.confirmed !== true) throw uiError('confirm_required', undefined, { retryable: false });
      const args = { taskId: taskId() };
      put(args, 'reason', optionalText(payload.reason));
      return { tool: 'dmt_remove', args };
    }
    case 'archive': {
      const id = taskId();
      if (payload.dryRun === true) {
        const args = { id, dryRun: true };
        put(args, 'reason', optionalText(payload.reason));
        return { tool: 'dmt_archive', args };
      }
      if (payload.confirmed !== true) throw uiError('confirm_required', undefined, { retryable: false });
      return { tool: 'dmt_archive', args: { id, dryRun: false, reason: requiredText(payload.reason, 'reason') } };
    }
    case 'purge': {
      const days = payload.days === undefined ? 7 : Number(payload.days);
      if (!Number.isInteger(days) || days < 0) throw invalid('days');
      if (payload.confirmed !== true) throw uiError('confirm_required', undefined, { retryable: false });
      const args = { days };
      if (days === 0) {
        if (payload.confirmPurgeAll !== 'purge-all') throw uiError('confirm_required', undefined, { retryable: false });
        args.confirm = 'purge-all';
      }
      return { tool: 'dmt_purge', args };
    }
    case 'discussionWrite': {
      const action = requiredText(payload.action, 'action');
      if (!['publish', 'patch', 'resolve', 'keep', 'remove'].includes(action)) throw invalid('action');
      if (!Number.isSafeInteger(payload.baseRevision) || payload.baseRevision < 0) throw invalid('baseRevision');
      const args = { action, baseRevision: payload.baseRevision };
      for (const key of ['round', 'mode', 'title', 'intro', 'expiresAt', 'itemIds', 'items', 'addItems', 'answers', 'resolution', 'note', 'reason', 'scope']) {
        if (payload[key] !== undefined) args[key] = payload[key];
      }
      return { tool: 'dmt_discussion_write', args };
    }
    default:
      throw invalid('intent');
  }
}

export function isAllowedUiTool(tool, { write = false } = {}) {
  if (typeof tool !== 'string') return false;
  return write ? WRITE_SET.has(tool) : (READ_SET.has(tool) || WRITE_SET.has(tool));
}

export function canonicalPayload(payload) {
  if (payload === null || typeof payload !== 'object') return JSON.stringify(payload);
  if (Array.isArray(payload)) return '[' + payload.map(canonicalPayload).join(',') + ']';
  const keys = Object.keys(payload).filter((key) => payload[key] !== undefined).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalPayload(payload[key])).join(',') + '}';
}

export function normalizeTagInput(input) {
  let raw = input;
  if (typeof raw === 'string') raw = raw.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
  if (!Array.isArray(raw)) raw = [];
  const seen = new Set();
  const tags = [];
  for (const entry of raw) {
    const value = typeof entry === 'string' ? entry : (entry && typeof entry.label === 'string' ? entry.label : '');
    const label = value.normalize('NFC').trim().replace(/\s+/g, ' ');
    if (!label) continue;
    if ([...label].length > 32) throw uiError('invalid_attachment', undefined, { retryable: false });
    const key = label.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(label);
    if (tags.length > 8) throw uiError('invalid_attachment', undefined, { retryable: false });
  }
  return tags;
}

export const ACTIONS = Object.freeze({
  buildToolAction,
  isAllowedUiTool,
  canonicalPayload,
  normalizeTagInput,
  UI_READ_TOOLS,
  UI_WRITE_TOOLS
});
