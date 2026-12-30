import crypto from 'node:crypto';
import { createSessionResetCompat } from './session-reset-compat.js';

const TEAM_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TASK_ID_RE = /^m[1-9][0-9]*(\.[1-9][0-9]*)*$/;
const CONTAINER_KINDS = new Set(['scenario', 'module']);
const WAIT_FOR_PRIORITY = ['user', 'leader', 'member'];
const MAX_LIST_PAGES = 80;
const MAX_BODY_BYTES = 1024 * 1024;

export const LEGACY_FLOWS = Object.freeze({
  common: Object.freeze({ stages: Object.freeze([Object.freeze({ code: 'container', label: '事项' })]) }),
  imp: Object.freeze({ stages: Object.freeze([Object.freeze({ code: 'development', label: '开发' }), Object.freeze({ code: 'review', label: '验收' })]) }),
  report: Object.freeze({ stages: Object.freeze([Object.freeze({ code: 'development', label: '开发' }), Object.freeze({ code: 'review', label: '验收' }), Object.freeze({ code: 'delivery', label: '交付' })]) }),
  scenario: Object.freeze({ stages: Object.freeze([Object.freeze({ code: 'development', label: '开发' }), Object.freeze({ code: 'delivery', label: '交付' })]) }),
});

export const LEGACY_KIND_LABELS = Object.freeze({
  display: Object.freeze({ scenario: '场景', project: '场景', module: '模块', analysis: '调研', impl: '实现', report: '汇报', verify: '验收' }),
  choice: Object.freeze({ impl: '实现', report: '汇报' }),
});

const HOST_TO_LEGACY_EVENT_TYPE = Object.freeze({
  'task.created': 'created',
  'task.agent.assigned': 'arranged',
  'task.agent.unassigned': 'changed',
  'task.comment.added': 'comment',
  'task.started': 'changed',
  'task.progressed': 'changed',
  'task.blocked': 'blocked',
  'task.unblocked': 'unblocked',
  'task.submitted': 'completed',
  'task.reviewed': 'reviewed',
  'task.accepted': 'accept',
  'task.reopened': 'reopened',
  'task.field.changed': 'changed',
  'task.moved': 'changed',
  'task.reparented': 'changed',
  'task.archived': 'changed',
  'task.unarchived': 'changed',
  'task.restored': 'changed',
  'task.delay.set': 'changed',
  'task.delay.cleared': 'changed',
  'task.stage.changed': 'stage-changed',
  'task.removed': 'removed',
});

const LEGACY_TO_HOST_EVENT_TYPES = Object.freeze({
  created: ['task.created'],
  arranged: ['task.agent.assigned'],
  completed: ['task.submitted'],
  reopened: ['task.reopened'],
  reviewed: ['task.reviewed'],
  reviewed_to: ['task.reviewed'],
  skipped: [],
  blocked: ['task.blocked'],
  unblocked: ['task.unblocked'],
  changed: ['task.agent.unassigned', 'task.started', 'task.progressed', 'task.field.changed', 'task.moved', 'task.reparented', 'task.archived', 'task.unarchived', 'task.restored', 'task.delay.set', 'task.delay.cleared'],
  comment: ['task.comment.added'],
  removed: ['task.removed'],
  'stage-changed': ['task.stage.changed'],
});

export function normalizeHostEventType(type) {
  const raw = typeof type === 'string' ? type.trim() : '';
  return HOST_TO_LEGACY_EVENT_TYPE[raw] ?? (raw || 'other');
}

export function legacyEventTypeQuery(types = []) {
  const out = [];
  for (const raw of Array.isArray(types) ? types : []) {
    const type = typeof raw === 'string' ? raw.trim() : '';
    if (!type) continue;
    const mapped = LEGACY_TO_HOST_EVENT_TYPES[type];
    const list = mapped ?? [type];
    for (const item of list) if (!out.includes(item)) out.push(item);
  }
  return out;
}

function validTeamId(value) {
  return typeof value === 'string' && TEAM_RE.test(value) && !['.', '..'].includes(value) && !value.startsWith('.') && !value.endsWith('.') && !value.includes('..');
}

function cleanSessionId(value) {
  const sid = typeof value === 'string' ? value.trim() : '';
  if (!sid || sid === 'panel') return '';
  return SESSION_RE.test(sid) ? sid : '';
}

function digestOf(card) {
  return card && card.treeDigest && typeof card.treeDigest === 'object' ? card.treeDigest : {};
}

function parentIdOf(card) {
  const digest = digestOf(card);
  const value = digest.parentId ?? card?.parentId ?? null;
  return typeof value === 'string' && value ? value : null;
}

function childCountsOf(card) {
  const digest = digestOf(card);
  const childCount = Number.isFinite(Number(digest.childrenCount)) ? Number(digest.childrenCount) : (Number.isFinite(Number(card?.childCount)) ? Number(card.childCount) : 0);
  const openChildCount = Number.isFinite(Number(digest.openChildrenCount)) ? Number(digest.openChildrenCount) : (Number.isFinite(Number(card?.openChildCount)) ? Number(card.openChildCount) : 0);
  return { childCount: Math.max(0, childCount), openChildCount: Math.max(0, openChildCount) };
}

export function computeDepths(cards = []) {
  const byId = new Map();
  for (const card of Array.isArray(cards) ? cards : []) if (card && typeof card.id === 'string') byId.set(card.id, card);
  const depths = new Map();
  const resolve = (id, seen = new Set()) => {
    if (depths.has(id)) return depths.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    const parent = parentIdOf(byId.get(id));
    const depth = parent && byId.has(parent) ? resolve(parent, seen) + 1 : 0;
    depths.set(id, depth);
    return depth;
  };
  for (const id of byId.keys()) resolve(id);
  return depths;
}

export function orderCardsTree(cards = []) {
  const list = Array.isArray(cards) ? cards.filter(card => card && typeof card.id === 'string') : [];
  const byId = new Map(list.map(card => [card.id, card]));
  const childrenOf = new Map();
  const roots = [];
  for (const card of list) {
    const parent = parentIdOf(card);
    if (parent && parent !== card.id && byId.has(parent)) {
      const siblings = childrenOf.get(parent) ?? [];
      siblings.push(card);
      childrenOf.set(parent, siblings);
    } else {
      roots.push(card);
    }
  }
  const ordered = [];
  const seen = new Set();
  const visit = card => {
    if (seen.has(card.id)) return;
    seen.add(card.id);
    ordered.push(card);
    for (const child of childrenOf.get(card.id) ?? []) visit(child);
  };
  for (const root of roots) visit(root);
  for (const card of list) visit(card);
  return ordered;
}

export function legacyExecutorOf(card) {
  if (!card || typeof card !== 'object') return null;
  const counts = childCountsOf(card);
  if (counts.childCount > 0) return null;
  const blocked = card.blocked === true || card.block === true;
  const waitFor = Array.isArray(card.waitFor) ? card.waitFor.map(String) : [];
  if (blocked) {
    for (const role of WAIT_FOR_PRIORITY) if (waitFor.includes(role)) return { kind: 'waiting', who: role };
    return null;
  }
  const agent = typeof card.agent === 'string' ? card.agent.trim() : '';
  const assigned = typeof card.assignTo === 'string' ? card.assignTo.trim() : '';
  const who = agent || assigned;
  if (card.status === 'inprocess') return who ? { kind: 'acting', who } : null;
  if (card.status === 'todo') return who ? { kind: 'waiting', who } : null;
  return null;
}

export function mapTaskRow(card, depth = 0, extra = {}) {
  const digest = digestOf(card);
  const parentId = parentIdOf(card);
  const { childCount, openChildCount } = childCountsOf(card);
  const blocked = card.blocked === true || card.block === true;
  const desc = card.descPreview && typeof card.descPreview.text === 'string' ? card.descPreview.text : '';
  const brief = desc || (typeof card.brief === 'string' ? card.brief : '');
  const waitFor = Array.isArray(card.waitFor) ? card.waitFor.map(String) : [];
  const role = openChildCount > 0 ? 'container' : childCount > 0 ? 'group' : 'work';
  const status = typeof card.status === 'string' && card.status ? card.status : 'todo';
  let reviewed = null;
  if (role === 'work') {
    if (status === 'completed') reviewed = 'accepted';
    else if (!blocked && (card.stage === 'review' || card.stage === 'delivery') && card.flow && card.flow !== 'common' && card.flow !== 'scenario') reviewed = 'pending';
  }
  const row = {
    id: card.id,
    title: typeof card.title === 'string' ? card.title : '',
    status,
    kind: card.kind ?? null,
    weight: card.weight ?? null,
    agent: card.agent ?? null,
    assignTo: card.assignTo ?? null,
    flow: card.flow ?? null,
    stage: card.stage ?? null,
    block: blocked,
    mailbox: card.mailbox === true,
    waitFor,
    blockReason: typeof card.blockReason === 'string' && card.blockReason ? card.blockReason : null,
    section: extra.section ?? 'active',
    archivedOn: extra.archivedOn ?? null,
    parentId,
    parent: extra.parent !== undefined ? extra.parent : parentId,
    depth,
    reason: null,
    refs: [],
    completeTime: null,
    done: null,
    updateTime: card.updatedAt ?? card.updateTime ?? null,
    updatedAt: card.updatedAt ?? card.updateTime ?? null,
    role,
    executor: legacyExecutorOf(card),
    childCount,
    openChildCount,
    reviewed,
  };
  if (Number.isInteger(card.rev) && card.rev >= 0) row.rev = card.rev;
  if (brief) row.brief = brief;
  if (card.removed === true) row.removed = true;
  return row;
}

export function mapListPayload(cards = []) {
  const list = Array.isArray(cards) ? cards.filter(card => card && typeof card.id === 'string') : [];
  const depths = computeDepths(list);
  return { ok: true, nodes: orderCardsTree(list).map(card => mapTaskRow(card, depths.get(card.id) ?? 0)), flows: LEGACY_FLOWS, kindLabels: LEGACY_KIND_LABELS };
}

export function mapSummaryPayload(hostSummary, cards = []) {
  const summary = hostSummary && typeof hostSummary === 'object' ? hostSummary : {};
  const list = Array.isArray(cards) ? cards : [];
  const counts = summary.counts && typeof summary.counts === 'object' ? summary.counts : {};
  const aggregate = summary.aggregate && typeof summary.aggregate === 'object' ? summary.aggregate : {};
  const container = summary.container && typeof summary.container === 'object' ? summary.container : {};
  const work = summary.work && typeof summary.work === 'object' ? summary.work : {};
  const containerTotal = Number(container.open ?? 0) + Number(container.closed ?? 0);
  const todoLeaves = list.filter(card => {
    const kind = typeof card.kind === 'string' ? card.kind : '';
    const { childCount } = childCountsOf(card);
    return card.status === 'todo' && !CONTAINER_KINDS.has(kind) && childCount === 0;
  }).length;
  return {
    ok: true,
    counts: {
      todo: Number(counts.todo ?? 0),
      inprocess: Number(counts.inprocess ?? 0),
      completed: Number(counts.completed ?? 0),
      archived: Number(counts.archived ?? 0),
      total: Number(counts.total ?? 0),
    },
    aggregate: {
      inProgress: Number(aggregate.inProgress ?? 0),
      pending: Number(aggregate.pending ?? aggregate.pendingReview ?? 0),
      blocked: Number(aggregate.blocked ?? 0),
      stuck: Number(aggregate.blocked ?? 0),
      processed: Number(aggregate.processed ?? counts.completed ?? 0),
      inProgressLeaves: Number(aggregate.inProgressLeaves ?? summary.leaf?.open ?? work.inprocess ?? 0),
    },
    container: {
      open: Number(container.open ?? 0),
      closed: Number(container.closed ?? 0),
      empty: Number(container.empty ?? 0),
      total: containerTotal,
    },
    work: {
      inprocess: Number(work.inprocess ?? 0),
      todo: todoLeaves,
    },
  };
}

export const DELAY_WARNING_CODES = Object.freeze(['delayed_without_timer', 'delayed_timer_inactive', 'delayed_timer_mismatch', 'timer_without_delayed_task']);

export function delayWarningsOf(maintain) {
  const items = Array.isArray(maintain?.inconsistencies) ? maintain.inconsistencies : [];
  const warnings = [];
  for (const item of items) {
    const code = typeof item?.code === 'string' ? item.code : '';
    if (!DELAY_WARNING_CODES.includes(code)) continue;
    warnings.push({
      code,
      nodeId: typeof item.nodeId === 'string' && item.nodeId ? item.nodeId : null,
      message: typeof item.message === 'string' ? item.message : '',
    });
  }
  return warnings;
}

function legacyEventItem(raw, context = {}) {
  const evt = raw && typeof raw === 'object' ? raw : {};
  const type = normalizeHostEventType(evt.type);
  const preview = typeof evt.preview === 'string' ? evt.preview : '';
  const comment = preview && preview !== evt.type && preview !== type ? preview : (typeof evt.comment === 'string' ? evt.comment : null);
  const item = {
    type,
    eventType: type,
    at: evt.at ?? null,
    by: evt.by ?? null,
    ...(evt.eventId ? { seq: evt.eventId } : {}),
    ...(comment ? { comment } : {}),
  };
  if (context.nodeId || evt.taskId || evt.nodeId) item.nodeId = context.nodeId ?? evt.taskId ?? evt.nodeId ?? null;
  const title = context.title ?? (typeof evt.title === 'string' ? evt.title : null);
  if (title !== null && title !== undefined) item.title = title;
  const kind = context.kind ?? (typeof evt.kind === 'string' ? evt.kind : null);
  if (kind !== null && kind !== undefined) item.kind = kind;
  if (type === 'blocked' && typeof (context.blockReason ?? evt.blockReason) === 'string') item.blockReason = context.blockReason ?? evt.blockReason;
  return item;
}

export function mapEventsPayload(hostEvents, cardLookup = new Map()) {
  const source = hostEvents && typeof hostEvents === 'object' ? hostEvents : {};
  const itemsRaw = Array.isArray(source.items) ? source.items : (Array.isArray(source.events) ? source.events : []);
  const lookup = cardLookup instanceof Map ? cardLookup : new Map();
  const items = itemsRaw.map(evt => {
    const taskId = evt?.taskId ?? evt?.nodeId ?? null;
    const card = taskId ? lookup.get(taskId) : null;
    return legacyEventItem(evt, { nodeId: taskId, title: card?.title ?? null, kind: card?.kind ?? null });
  });
  return {
    ok: true,
    items,
    hasMore: source.hasMore === true,
    nextCursor: source.nextCursor ?? null,
    source: 'index',
    limit: 100,
  };
}

export function mapDetailPayload(hostDetail, cards = []) {
  const data = hostDetail && typeof hostDetail === 'object' ? hostDetail : {};
  const core = data.core && typeof data.core === 'object' ? data.core : (data.node && typeof data.node === 'object' ? data.node : data);
  const list = Array.isArray(cards) ? cards : [];
  const lookup = new Map(list.map(card => [card.id, card]));
  const contextCard = lookup.get(core.id) ?? null;
  const mergedCore = {
    ...(contextCard ?? {}),
    ...core,
    treeDigest: core.treeDigest ?? contextCard?.treeDigest ?? { parentId: contextCard?.treeDigest?.parentId ?? null, childrenCount: contextCard?.treeDigest?.childrenCount ?? 0, openChildrenCount: contextCard?.treeDigest?.openChildrenCount ?? 0 },
    updatedAt: core.updatedAt ?? contextCard?.updatedAt ?? null,
  };
  const depths = computeDepths(list);
  const node = mapTaskRow(mergedCore, depths.get(core.id) ?? 0, { section: core.removed === true ? 'removed' : 'active' });
  const detailText = typeof data.detail === 'string' && data.detail.trim() ? data.detail : (typeof node.detail === 'string' && node.detail.trim() ? node.detail : null);
  if (detailText) node.detail = detailText;
  if (typeof node.brief !== 'string' || !node.brief) delete node.brief;
  const commentItems = Array.isArray(data.comments?.items) ? data.comments.items : [];
  const reasonText = commentItems.map(item => typeof item?.text === 'string' ? item.text : (typeof item?.preview === 'string' ? item.preview : '')).filter(Boolean).join('\n\n');
  if (reasonText) node.reason = reasonText;
  const rawEvents = data.events && typeof data.events === 'object' ? data.events : {};
  const eventsItems = Array.isArray(rawEvents.items) ? rawEvents.items.map(evt => legacyEventItem(evt, { nodeId: core.id, blockReason: core.blockReason ?? null })) : [];
  const eventsPage = {
    items: eventsItems,
    hasMore: rawEvents.hasMore === true,
    nextCursor: rawEvents.nextCursor ?? null,
  };
  if (Number.isFinite(Number(rawEvents.total))) eventsPage.total = Number(rawEvents.total);
  node.events = eventsPage;
  const refs = Array.isArray(data.refs) ? data.refs.map(ref => typeof ref === 'string' ? ref : (typeof ref?.path === 'string' ? ref.path : '')).filter(Boolean) : [];
  node.refs = refs;
  const childrenRaw = Array.isArray(data.children) ? data.children : [];
  const children = childrenRaw.filter(child => child && typeof child.id === 'string').map(child => mapTaskRow(child, (depths.get(core.id) ?? 0) + 1));
  if (children.length > 0) node.children = children;
  const response = {
    ok: true,
    node,
    events: eventsPage,
    refs,
    refInfo: [],
    children,
    decisions: { canApprove: node.reviewed === 'pending', canReject: node.reviewed === 'pending', canUnblock: node.block === true },
    flows: LEGACY_FLOWS,
    kindLabels: LEGACY_KIND_LABELS,
  };
  return response;
}

export function mapCoopPayload(hostCoop) {
  const source = hostCoop && typeof hostCoop === 'object' ? hostCoop : {};
  const status = typeof source.status === 'string' ? source.status : null;
  const enabled = source.enabled === true && status !== 'expired';
  const configuredMinutes = Number(source.configuredTtlMinutes);
  const totalTtl = Number.isFinite(configuredMinutes) && configuredMinutes > 0 ? configuredMinutes * 60000 : (Number.isFinite(Number(source.ttlMs)) && Number(source.ttlMs) > 0 ? Number(source.ttlMs) : 3600000);
  const expiresAt = source.expiresAtMs ?? source.expiresAt ?? null;
  return {
    ok: true,
    state: {
      enabled,
      status,
      expiresAt,
      ttlMs: totalTtl,
      configuredTtlMinutes: Number.isFinite(configuredMinutes) ? configuredMinutes : null,
      ttlSource: source.ttlSource ?? null,
      warnings: Array.isArray(source.warnings) ? source.warnings : [],
    },
    now: Date.now(),
  };
}

export class LegacyBffError extends Error {
  constructor(status, code, message, retryable = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

function legacyErrorCode(code) {
  return typeof code === 'string' && code ? code.replace(/_/g, '-') : 'legacy_error';
}

export function legacyErrorBody(status, body, fallbackMessage = '') {
  const err = body && typeof body === 'object' ? (body.error && typeof body.error === 'object' ? body.error : body) : {};
  const code = legacyErrorCode(err.code || (status === 403 ? 'forbidden' : status === 404 ? 'not-found' : status === 409 ? 'revision-conflict' : 'legacy-error'));
  const message = typeof err.message === 'string' && err.message ? err.message : (fallbackMessage || `HTTP ${status}`);
  return { ok: false, error: { code, message, retryable: err.retryable === true, status } };
}

export function legacyAppendedComment(value, currentReason = '') {
  const next = typeof value === 'string' ? value : '';
  const previous = typeof currentReason === 'string' ? currentReason : '';
  if (previous && next.startsWith(previous)) {
    const appended = next.slice(previous.length).replace(/^\s+/, '');
    return appended;
  }
  return next.trim();
}

export function legacyTaskWritePlan(pathname, body, currentReason = '') {
  const b = body && typeof body === 'object' ? body : {};
  const taskId = String(b.id ?? b.taskId ?? '').trim();
  const requireId = () => {
    if (!taskId) throw new LegacyBffError(400, 'invalid-input', '缺少节点 id');
    return taskId;
  };
  if (pathname === '/tasks/add') {
    const title = String(b.title ?? '').trim();
    if (!title) throw new LegacyBffError(400, 'invalid_params', 'title 不能为空');
    let weight = 2;
    if (b.weight !== undefined && b.weight !== null && b.weight !== '') {
      weight = Number(b.weight);
      if (!Number.isInteger(weight)) throw new LegacyBffError(400, 'invalid_params', 'weight 必须是整数');
    }
    const args = { title, weight };
    for (const key of ['parentId', 'kind', 'brief', 'detail', 'agent', 'flow', 'delayedUntil', 'mailbox']) {
      if (b[key] !== undefined && b[key] !== null && b[key] !== '') args[key] = b[key];
    }
    return { tool: 'dmt_create', args };
  }
  if (pathname === '/tasks/set') {
    const id = requireId();
    const field = typeof b.field === 'string' ? b.field.trim() : '';
    if (!field) throw new LegacyBffError(400, 'invalid_params', 'field 不能为空');
    if (field === 'block') {
      if (b.value === true) return { tool: 'dmt_block', args: { id, reason: String(b.blockReason ?? b.reason ?? '').trim(), waitFor: ['user'] } };
      if (b.value === false) return { tool: 'dmt_unblock', args: { id, reason: String(b.reason ?? b.unblockReason ?? '').trim() } };
      throw new LegacyBffError(400, 'invalid_params', 'field=block 的 value 必须是布尔值');
    }
    if (field === 'reason') {
      const text = legacyAppendedComment(b.value, currentReason);
      if (!text) throw new LegacyBffError(400, 'invalid_params', '评论不能为空');
      return { tool: 'dmt_comment', args: { id, text } };
    }
    if (field === 'status') return { tool: 'dmt_progress', args: { id, field: 'status', value: b.value } };
    if (field === 'stage' || field === 'flow') return { tool: 'dmt_change', args: { id, field, value: b.value, reason: typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim() : `change ${field}` } };
    if (['title', 'brief', 'detail', 'outcome', 'agent', 'weight', 'refs', 'mailbox', 'delayedUntil'].includes(field)) {
      const args = { id, field, value: b.value };
      if (typeof b.reason === 'string' && b.reason) args.reason = b.reason;
      if (field === 'delayedUntil' && b.delayedUntil !== undefined) args.delayedUntil = b.delayedUntil;
      return { tool: 'dmt_change', args };
    }
    throw new LegacyBffError(400, 'invalid_params', `不支持的字段: ${field}`);
  }
  if (pathname === '/tasks/move') {
    const id = requireId();
    const beforeId = typeof b.beforeId === 'string' && b.beforeId.trim() ? b.beforeId.trim() : null;
    const afterId = typeof b.afterId === 'string' && b.afterId.trim() ? b.afterId.trim() : null;
    if (!beforeId && !afterId) throw new LegacyBffError(400, 'invalid_params', '缺少 beforeId 或 afterId');
    if (b.parentId !== undefined && b.parentId !== null) throw new LegacyBffError(400, 'invalid_params', '跨父移动不在当前适配范围');
    return { tool: 'dmt_move', args: { id, ...(beforeId ? { beforeId } : {}), ...(afterId ? { afterId } : {}) } };
  }
  if (pathname === '/tasks/archive') {
    const id = requireId();
    const reason = String(b.reason ?? '').trim();
    if (!reason) throw new LegacyBffError(400, 'reason-required', '归档必须填写理由（为什么现在归档）');
    return { tool: 'dmt_archive', args: { id, reason } };
  }
  if (pathname === '/tasks/remove') {
    const id = requireId();
    return { tool: 'dmt_remove', args: { id, ...(typeof b.reason === 'string' && b.reason.trim() ? { reason: b.reason.trim() } : {}) } };
  }
  if (pathname === '/tasks/accept') {
    const id = requireId();
    const args = { id };
    if (typeof b.comment === 'string' && b.comment.trim()) args.comment = b.comment.trim();
    return { tool: 'dmt_accept', args };
  }
  if (pathname === '/tasks/reject') {
    const id = requireId();
    return { tool: 'dmt_reopen', args: { id, reason: String(b.reason ?? '').trim() } };
  }
  if (pathname === '/tasks/reopen') {
    const id = requireId();
    return { tool: 'dmt_reopen', args: { id, reason: String(b.reason ?? '').trim() } };
  }
  return null;
}

const THRESHOLD_FIELD_KEYS = ['thresholds.stallTurns', 'thresholds.reminderCooldown', 'thresholds.auditWindow', 'thresholds.maxReminders', 'thresholds.squeezeAfterMiss',
  'context.prune.keepTurns.leader', 'context.prune.keepTurns.developer', 'context.prune.keepTurns.analyst', 'context.prune.keepTurns.reviewer', 'context.prune.minToolResultCount',
  'context.compact.keepTurns.leader', 'context.compact.keepTurns.developer', 'context.compact.keepTurns.analyst', 'context.compact.keepTurns.reviewer',
  'context.compact.thresholdTokens.leader', 'context.compact.thresholdTokens.developer', 'context.compact.thresholdTokens.analyst', 'context.compact.thresholdTokens.reviewer'];
const TEXT_FIELD_KEYS = ['patrol.prompt', 'constraints.text', 'issues.destination'];
const TAG_BUILTINS = ['调查', '交付', '验收'];

function setLegacyPath(target, dotted, value) {
  const parts = String(dotted).split('.');
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!cursor[part] || typeof cursor[part] !== 'object') cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
}

function getLegacyPath(source, dotted) {
  let cursor = source;
  for (const part of String(dotted).split('.')) {
    if (!cursor || typeof cursor !== 'object' || !(part in cursor)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

function legacyTagList(raw) {
  if (Array.isArray(raw)) return raw.map(item => String(item ?? '').trim()).filter(Boolean);
  return String(raw ?? '').split(/[,，]/).map(item => item.trim()).filter(Boolean);
}

export function mapLegacyConfigView(hostConfig, options = {}) {
  const host = hostConfig && typeof hostConfig === 'object' ? hostConfig : {};
  const promptsDirValue = typeof options?.promptsDir === 'string' ? options.promptsDir.trim() : '';
  const tasksPathValue = typeof options?.tasksPath === 'string' ? options.tasksPath.trim() : '';
  const fields = Array.isArray(host.fields) ? host.fields : [];
  const byKey = new Map(fields.filter(f => f && typeof f.key === 'string').map(f => [f.key, f]));
  const workflow = {};
  const numbers = [];
  const texts = [];
  const explicit = field => field && field.source === 'team-config';
  const numberOr = (value, fallback) => { const n = Number(value); return value !== null && value !== undefined && value !== '' && Number.isFinite(n) ? n : fallback; };
  const storedOnlySuffix = field => field && field.effective === false ? '（仅存取，尚未生效）' : '';
  const descriptionOf = (field, fallback) => `${typeof field?.description === 'string' && field.description ? field.description : fallback}${storedOnlySuffix(field)}`;
  const labelOf = (field, fallback) => `${field?.label || fallback || ''}${field && field.effective === false ? '（仅保存，尚未生效）' : ''}`;
  const sourceOf = field => field?.source === 'env' ? 'env' : 'default';
  const ttl = byKey.get('cooperativeMode.ttlMinutes');
  if (ttl) {
    numbers.push({ key: ttl.key, label: ttl.label || '协同模式 TTL（分钟）', min: numberOr(ttl.min, 1), max: numberOr(ttl.max, 1440), default: numberOr(ttl.default, 60), defaultSource: sourceOf(ttl), description: descriptionOf(ttl, '') });
    if (explicit(ttl) && String(ttl.value ?? '').trim() !== '') setLegacyPath(workflow, ttl.key, Number(ttl.value));
  }
  for (const key of THRESHOLD_FIELD_KEYS) {
    const field = byKey.get(key);
    if (!field || field.effective === false) continue;
    const item = { key, label: labelOf(field, key), default: numberOr(field.default, 0), defaultSource: sourceOf(field), description: descriptionOf(field, '') };
    const min = numberOr(field.min, null);
    const max = numberOr(field.max, null);
    if (min !== null) item.min = min;
    if (max !== null) item.max = max;
    numbers.push(item);
    if (explicit(field) && String(field.value ?? '').trim() !== '') {
      const parsed = numberOr(field.value, null);
      if (parsed !== null) setLegacyPath(workflow, key, parsed);
    }
  }
  for (const key of TEXT_FIELD_KEYS) {
    const field = byKey.get(key);
    if (!field || field.effective === false) continue;
    texts.push({ key, label: labelOf(field, key), allowEmpty: true, multiline: key !== 'issues.destination', default: typeof field.default === 'string' ? field.default : '', defaultSource: sourceOf(field), description: descriptionOf(field, '') });
    if (explicit(field) && typeof field.value === 'string' && field.value !== '') setLegacyPath(workflow, key, field.value);
  }
  const storedOnly = [];
  for (const field of fields) {
    if (!field || typeof field.key !== 'string' || field.effective !== false || field.aliasOf) continue;
    if (!explicit(field) || String(field.value ?? '').trim() === '') continue;
    storedOnly.push({ key: field.key, label: field.label || field.key, value: String(field.value) });
  }
  const assets = byKey.get('team.assetsDir');
  const teamDirEditable = Boolean(assets && assets.effective !== false);
  const teamDir = teamDirEditable && explicit(assets) && typeof assets.value === 'string' ? assets.value : '';
  const tagField = byKey.get('attachments.tagLibrary');
  const customTags = legacyTagList(tagField?.value).filter(tag => !TAG_BUILTINS.includes(tag));
  const attachmentTagLibrary = {
    label: tagField?.label || '附件标签库',
    builtins: [...TAG_BUILTINS],
    custom: customTags,
    max: 32,
    maxTagLength: 32,
    description: descriptionOf(tagField, '逗号分隔的自定义标签；显式非空启用白名单，空值沿用自由标签。'),
  };
  return {
    ok: true,
    configPath: '团队配置（Host settings/config；仅展示当前生效的字段，旧线遗留字段只读列在下方）',
    exists: true,
    configRevision: Number(host.revision ?? 0),
    configSource: host.source || 'team-config',
    schemaVersion: host.schemaVersion ?? null,
    effectiveKeys: Array.isArray(host.effectiveKeys) ? host.effectiveKeys : [],
    storedOnlyKeys: Array.isArray(host.storedOnlyKeys) ? host.storedOnlyKeys : [],
    capabilities: { configSave: true, configRead: true, configSync: false, configOverwriteBackup: false, teamDirEditor: teamDirEditable },
    capabilityNotes: { configSync: '当前重构后端未提供保存并复制到工作区/备份 .bak，此操作已禁用；请使用保存配置写入 Host' },
    warnings: Array.isArray(host.warnings) ? host.warnings : [],
    config: { workflow, teamDir },
    storedOnly,
    defaults: { teamDirFallback: 'Copilots/prompts', teamRoot: '—', workspace: null },
    editable: { numbers, texts, bools: [], attachmentTagLibrary },
    checks: {},
    roles: [],
    bugReport: [],
    effective: { tasksPath: tasksPathValue || '—', tasksPathSource: tasksPathValue ? 'config' : undefined, promptsDir: promptsDirValue || '—', workflow: { path: 'Host TeamSettings（settings/config）', source: 'team-config' } },
    source: { promptsDir: promptsDirValue ? 'config' : 'default' },
    sourceLabels: { 'team-config': '团队配置', config: '插件配置', default: '内建默认', env: '环境覆盖' },
  };
}

export function mapLegacyConstraintRules(hostRules) {
  const h = hostRules && typeof hostRules === 'object' ? hostRules : {};
  const rules = Array.isArray(h.rules) ? h.rules : [];
  return {
    available: h.available === true,
    ruleSetRevision: typeof h.ruleSetRevision === 'string' ? h.ruleSetRevision : null,
    configRevision: Number(h.configRevision ?? 0),
    rules: rules.filter(rule => rule && typeof rule.ruleId === 'string' && rule.ruleId).map(rule => ({
      ruleId: rule.ruleId,
      title: typeof rule.title === 'string' && rule.title ? rule.title : rule.ruleId,
      trigger: typeof rule.trigger === 'string' ? rule.trigger : '',
      checkpointLabel: typeof rule.checkpointLabel === 'string' ? rule.checkpointLabel : '',
      conditionText: typeof rule.conditionText === 'string' ? rule.conditionText : '',
      disposition: typeof rule.disposition === 'string' ? rule.disposition : '',
      severity: typeof rule.severity === 'string' ? rule.severity : '',
      roleScopes: Array.isArray(rule.roleScopes) ? rule.roleScopes.filter(item => typeof item === 'string') : [],
      actions: Array.isArray(rule.actions) ? rule.actions.filter(item => item && typeof item === 'object').map(item => {
        const out = { actionId: String(item.actionId ?? ''), type: String(item.type ?? '') };
        if (typeof item.label === 'string' && item.label) out.label = item.label;
        if (item.content === true) out.content = true;
        return out;
      }) : [],
      enabled: rule.enabled === true,
      enabledByDefault: rule.enabledByDefault !== false,
      overridden: rule.overridden === true,
      description: typeof rule.description === 'string' ? rule.description : '',
      templateId: typeof rule.templateId === 'string' && rule.templateId ? rule.templateId : null,
      promptCustomizable: rule.promptCustomizable === true,
      defaultPromptText: typeof rule.defaultPromptText === 'string' ? rule.defaultPromptText : '',
      promptText: typeof rule.promptText === 'string' ? rule.promptText : '',
      promptOverridden: rule.promptOverridden === true,
    })),
  };
}

export function legacyConfigPatchFromBody(body, hostConfig) {
  const b = body && typeof body === 'object' ? body : {};
  const workflow = b.workflow && typeof b.workflow === 'object' && !Array.isArray(b.workflow) ? b.workflow : {};
  const patch = {};
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const ttlSection = workflow.cooperativeMode;
  if (ttlSection !== undefined) {
    if (ttlSection && typeof ttlSection === 'object' && !Array.isArray(ttlSection)) {
      if (has(ttlSection, 'ttlMinutes')) patch['cooperativeMode.ttlMinutes'] = ttlSection.ttlMinutes === null ? null : String(ttlSection.ttlMinutes);
      else if (Object.keys(ttlSection).length === 0) patch['cooperativeMode.ttlMinutes'] = null;
    } else if (ttlSection === null) patch['cooperativeMode.ttlMinutes'] = null;
  }
  const thresholds = workflow.thresholds;
  if (thresholds !== undefined) {
    if (thresholds && typeof thresholds === 'object' && !Array.isArray(thresholds)) {
      if (Object.keys(thresholds).length === 0) {
        for (const key of THRESHOLD_FIELD_KEYS) patch[key] = null;
      } else {
        for (const key of THRESHOLD_FIELD_KEYS) {
          const short = key.slice('thresholds.'.length);
          if (has(thresholds, short)) patch[key] = thresholds[short] === null ? null : String(thresholds[short]);
        }
      }
    } else if (thresholds === null) {
      for (const key of THRESHOLD_FIELD_KEYS) patch[key] = null;
    }
  }
  for (const key of TEXT_FIELD_KEYS) {
    const value = getLegacyPath(workflow, key);
    if (value !== undefined) patch[key] = value === null ? null : String(value);
  }
  if (has(workflow, 'attachmentTagLibrary')) {
    const value = workflow.attachmentTagLibrary;
    if (Array.isArray(value)) patch['attachments.tagLibrary'] = value.map(item => String(item ?? '').trim()).filter(Boolean).join(',');
    else if (typeof value === 'string') patch['attachments.tagLibrary'] = value.trim();
    else if (value === null) patch['attachments.tagLibrary'] = null;
  }
  if (typeof b.teamDir === 'string') patch['team.assetsDir'] = b.teamDir.trim();
  const allowed = new Set(Array.isArray(hostConfig?.fields) ? hostConfig.fields.filter(field => !field.aliasOf).map(field => field.key) : []);
  for (const key of Object.keys(patch)) if (allowed.size > 0 && !allowed.has(key)) delete patch[key];
  return patch;
}

export function attachmentBlobRefOf(teamId, item) {
  const attachmentId = String(item?.attachmentId ?? item?.id ?? '').trim();
  const version = Number(item?.version);
  const sha = typeof item?.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(attachmentId) || !Number.isInteger(version) || version < 1 || !/^[a-f0-9]{64}$/.test(sha)) return null;
return `blob:attachments/${teamId}/${attachmentId}/v${version}-${sha}.bin`;
}

export const LEGACY_INLINE_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const LEGACY_INLINE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

export function legacyInlineAssetNameOf(raw) {
 const asset = typeof raw === 'string' ? raw.trim() : '';
 if (!asset || asset.length > 255) return { ok: false, status: 400, code: 'invalid-input', message: '内嵌资源名无效，未读取' };
 if (asset === '.' || asset.includes('..') || asset.includes('/') || asset.includes('\\') || asset.includes(':') || /[\u0000-\u001f\u007f]/.test(asset) || /%2e|%2f|%5c|%00/i.test(asset)) return { ok: false, status: 400, code: 'invalid-input', message: '内嵌资源名无效：禁止路径或编码穿越，未读取' };
 return { ok: true, name: asset };
}

export function legacyInlineImageDescriptorOf(teamId, item) {
 const attachmentId = String(item?.attachmentId ?? item?.id ?? '').trim();
 const version = Number(item?.version);
 const sha256 = typeof item?.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
 const mime = typeof item?.mime === 'string' ? item.mime.toLowerCase().split(';')[0].trim() : '';
 const size = Number(item?.size);
 const blobRef = attachmentBlobRefOf(teamId, item);
 if (!blobRef || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isInteger(size) || size < 0) return { ok: false, status: 422, code: 'invalid-attachment', message: '附件内容元数据不完整，无法读取' };
 if (!LEGACY_INLINE_IMAGE_MIMES.includes(mime)) return { ok: false, status: 415, code: 'unsupported-media-type', message: '内嵌查看仅支持安全图片类型（image/png、image/jpeg、image/webp、image/gif），未读取字节' };
 if (size > LEGACY_INLINE_IMAGE_MAX_BYTES) return { ok: false, status: 413, code: 'attachment-too-large', message: '图片附件超过 8 MiB，暂不内联读取' };
 return { ok: true, descriptor: { attachmentId, version, sha256, mime, size, blobRef } };
}

export function mapLegacyAttachmentsPayload(detail, teamId, tagField = null) {
  const items = Array.isArray(detail?.attachments?.items) ? detail.attachments.items : [];
  const files = [];
  for (const item of items) {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
    if (item.status && item.status !== 'ready') continue;
    const attachmentId = String(item.attachmentId ?? item.id ?? '').trim();
    if (!attachmentId) continue;
    const tags = Array.isArray(item.tags) ? item.tags.map(tag => typeof tag === 'string' ? tag : (typeof tag?.label === 'string' ? tag.label : '')).filter(Boolean) : [];
    files.push({
      name: item.name,
      exists: true,
      isDirectory: false,
      bytes: Number.isFinite(Number(item.size)) ? Number(item.size) : null,
      path: `attachments/${teamId}/${attachmentId}/${item.name}`,
      tags,
      metadata: { attachmentId, version: item.version ?? null, sha256: item.sha256 ?? null, mime: item.mime ?? null, status: item.status ?? 'ready', createdAt: item.createdAt ?? null, updatedAt: item.updatedAt ?? null },
    });
  }
  const custom = legacyTagList(tagField?.value).filter(tag => !TAG_BUILTINS.includes(tag));
  return { ok: true, files, tagLibrary: { builtins: [...TAG_BUILTINS], custom } };
}

export function legacyAttachmentViewKindOf(name) {
  const lower = String(name ?? '').toLowerCase();
  if (/\.(md|markdown)$/.test(lower)) return 'markdown';
  if (/\.(png|jpe?g|webp|gif|bmp|avif)$/.test(lower)) return 'image';
  return null;
}

export function mapLegacyDiscussionRead(host) {
  let rich = null;
  for (const candidate of [host, host?.data]) {
    if (candidate?.extensions && candidate.extensions['x-moss-discussion-ui']) { rich = candidate.extensions['x-moss-discussion-ui']; break; }
  }
  if (!rich && host?.data && typeof host.data === 'object' && Array.isArray(host.data.items)) rich = host.data;
  if (!rich && host && typeof host === 'object' && Array.isArray(host.items)) rich = host;
  const source = rich ?? {};
  const items = (Array.isArray(source.items) ? source.items : []).map(item => {
    const detail = item && typeof item.answerDetail === 'object' && item.answerDetail ? item.answerDetail : null;
    const answer = detail ? { kind: detail.kind ?? 'choose', selected: Array.isArray(detail.selected) ? detail.selected : [], otherText: detail.otherText ?? null, note: detail.note ?? null, ...(detail.answerRevision !== undefined ? { answerRevision: detail.answerRevision } : {}), ...(detail.answeredAtMs !== undefined ? { answeredAtMs: detail.answeredAtMs } : {}) } : null;
    return { ...item, answer };
  });
  const rawCounts = source.counts && typeof source.counts === 'object' ? source.counts : {};
  const total = Number.isFinite(Number(rawCounts.total)) ? Number(rawCounts.total) : (Number.isFinite(Number(rawCounts.items)) ? Number(rawCounts.items) : items.length);
  const counts = { ...rawCounts, total };
  const rawDelivery = source.delivery && typeof source.delivery === 'object' ? source.delivery : {};
  let lastRequest = rawDelivery.lastRequest && typeof rawDelivery.lastRequest === 'object' ? rawDelivery.lastRequest : null;
  if (!lastRequest && rawDelivery.lastRequestId) lastRequest = { requestId: rawDelivery.lastRequestId, requestKey: rawDelivery.lastRequestId, action: rawDelivery.lastRequestKind ?? 'deliver-result', status: rawDelivery.lastRequestStatus ?? 'pending', attempts: rawDelivery.attempts ?? 0, errorCode: rawDelivery.lastErrorCode ?? null, error: rawDelivery.lastError ?? null, transport: rawDelivery.transport ?? null };
  return {
    ok: true,
    hasBoard: source.hasBoard === true,
    round: source.round ?? null,
    revision: Number(source.revision ?? 0),
    isArchived: source.isArchived === true,
    rounds: Array.isArray(source.rounds) ? source.rounds : [],
    mode: source.mode ?? null,
    title: source.title ?? null,
    intro: source.intro ?? null,
    status: source.status ?? null,
    scope: source.scope ?? null,
    expiresAt: source.expiresAt ?? null,
    publishedAtMs: source.publishedAtMs ?? null,
    updatedAtMs: source.updatedAtMs ?? null,
    readOnly: source.readOnly === true,
    expiredNow: source.expiredNow === true,
    counts,
    pendingCount: Number(source.pendingCount ?? counts.pending ?? 0),
    awaitingLeaderCount: Number(source.awaitingLeaderCount ?? 0),
    items,
    requests: Array.isArray(source.requests) ? source.requests : [],
    delivery: { ...rawDelivery, lastRequest },
    leader: { bound: true },
    includeArchived: source.includeArchived === true,
    includeRequests: source.includeRequests === true,
  };
}

export function legacyDiscussionAnswersFromBody(body, ifMatch = null) {
  const b = body && typeof body === 'object' ? body : {};
  const ifMatchText = String(ifMatch ?? '').replace(/^"|"$/g, '').trim();
  const rawRevision = b.baseRevision !== undefined && b.baseRevision !== null ? Number(b.baseRevision) : (ifMatchText ? Number(ifMatchText) : NaN);
  if (!Number.isInteger(rawRevision) || rawRevision < 0) throw new LegacyBffError(400, 'invalid-input', 'baseRevision 必填且必须是非负整数');
  const answers = Array.isArray(b.answers) ? b.answers : [];
  if (answers.length === 0) throw new LegacyBffError(400, 'invalid-input', 'answers 必须是非空数组');
  const mapped = answers.map(entry => {
    const itemId = String(entry?.itemId ?? entry?.id ?? '').trim();
    if (!itemId) throw new LegacyBffError(400, 'invalid-input', 'answers[].itemId 必填');
    const answer = entry?.answer && typeof entry.answer === 'object' ? entry.answer : entry;
    const kind = answer?.kind === 'exclude' || answer?.kind === 'shelve' || answer?.kind === 'explain' ? answer.kind : 'choose';
    const out = { itemId, kind, selected: Array.isArray(answer?.selected) ? answer.selected.filter(value => typeof value === 'string') : [] };
    if (typeof answer?.otherText === 'string' && answer.otherText.trim()) out.otherText = answer.otherText.trim();
    if (typeof answer?.note === 'string' && answer.note.trim()) out.note = answer.note.trim();
    return out;
  });
  return { baseRevision: rawRevision, answers: mapped };
}

export function legacyDiscussionSubmitCommandId(submissionKey) {
  const key = typeof submissionKey === 'string' ? submissionKey.trim() : '';
  if (!key) return null;
  return `legacy-discussion-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
}

export function mapLegacyCommanderView(host) {
  const raw = host && typeof host === 'object' ? (host.state && typeof host.state === 'object' ? host.state : host) : {};
  const known = ['normal', 'commander', 'hero'];
  const valid = raw.valid !== false && known.includes(raw.mode);
  const mode = valid ? raw.mode : 'invalid';
  const commander = raw.commander && typeof raw.commander === 'object' ? raw.commander : {};
  return {
    ok: true,
    leader: true,
    enabled: commander.enabled === true || mode === 'commander',
    mode,
    heroEnabled: mode === 'hero',
    effective: valid ? (mode === 'normal' ? 'off' : 'on') : 'invalid',
    config: commander,
    heroConfig: raw.hero && typeof raw.hero === 'object' ? raw.hero : null,
    applied: null,
    updatedAt: Number.isFinite(Number(raw.updatedAtMs)) ? new Date(Number(raw.updatedAtMs)).toISOString() : null,
    error: valid ? null : { code: 'invalid', message: 'Leader 模式状态无效' },
    revision: raw.revision ?? null,
    leaderEpoch: raw.leaderEpoch ?? null,
    modes: Array.isArray(raw.modes) ? raw.modes : known,
  };
}

export function mapLegacyModelPolicyGet(host) {
  const raw = host && typeof host === 'object' ? host : {};
  const policy = raw.policy && typeof raw.policy === 'object' ? raw.policy : null;
  if (!policy) return { ok: true, policy: null, revision: raw.revision ?? null, leaderEpoch: raw.leaderEpoch ?? null };
  return { ok: true, policy: { mode: policy.mode ?? 'role', leader: policy.leader ?? null, member: policy.member ?? null }, revision: raw.revision ?? null, leaderEpoch: raw.leaderEpoch ?? null };
}

export function legacyModelPolicyDocument(bodyPolicy, host) {
  if (bodyPolicy === null || bodyPolicy === undefined) return null;
  if (typeof bodyPolicy !== 'object' || Array.isArray(bodyPolicy) || bodyPolicy.mode !== 'role') throw new LegacyBffError(400, 'invalid_policy', '旧 UI 仅支持 mode=role 的模型策略');
  const pick = selection => {
    const s = selection && typeof selection === 'object' ? selection : {};
    const provider = typeof s.provider === 'string' ? s.provider.trim() : '';
    const model = typeof s.model === 'string' ? s.model.trim() : '';
    if (!provider || !model) throw new LegacyBffError(400, 'invalid_policy', '模型策略必须包含 provider 与 model');
    const out = { provider, model };
    if (typeof s.reasoningEffort === 'string' && s.reasoningEffort.trim()) out.reasoningEffort = s.reasoningEffort.trim();
    return out;
  };
  const current = host?.policy && typeof host.policy === 'object' ? host.policy : null;
  const doc = { schemaVersion: Number(current?.schemaVersion ?? 1), mode: 'role', leader: pick(bodyPolicy.leader), member: pick(bodyPolicy.member) };
  if (current?.members && typeof current.members === 'object' && !Array.isArray(current.members) && Object.keys(current.members).length > 0) doc.members = current.members;
  return doc;
}

function sendJson(res, status, payload) {
  if (res?.writableEnded === true) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function sendLegacyError(res, status, code, message, retryable = false) {
  sendJson(res, status, { ok: false, error: { code, message, retryable, status } });
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const lower = name.toLowerCase();
  const raw = headers[lower] ?? headers[name] ?? headers[name.toUpperCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

function parseLoopbackHost(host) {
  const raw = typeof host === 'string' ? host.trim().toLowerCase() : '';
  if (!raw) return false;
  let name = raw;
  let port = '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return false;
    name = raw.slice(0, end + 1);
    port = raw.slice(end + 1);
  } else {
    const colon = raw.lastIndexOf(':');
    if (colon >= 0) {
      if (raw.indexOf(':') !== colon) return false;
      name = raw.slice(0, colon);
      port = raw.slice(colon);
    }
  }
  if (port && (!/^:\d{1,5}$/.test(port) || Number(port.slice(1)) < 1 || Number(port.slice(1)) > 65535)) return false;
  return ['localhost', '127.0.0.1', '[::1]'].includes(name);
}

export function legacyCsrfPolicy(req, allowedHosts = [], options = {}) {
const host = headerValue(req?.headers, 'host');
const allowed = allowedHosts instanceof Set ? allowedHosts : new Set((Array.isArray(allowedHosts) ? allowedHosts : []).map(item => String(item).trim().toLowerCase()).filter(Boolean));
const trustedByHost = typeof options.isTrustedRequest === 'function' && options.isTrustedRequest(req) === true;
if (!parseLoopbackHost(host) && !allowed.has(host.toLowerCase()) && !trustedByHost) return { ok: false, status: 403, code: 'invalid-host' };
  const origin = headerValue(req?.headers, 'origin');
  if (origin) {
    let parsed;
    try { parsed = new URL(origin); } catch { return { ok: false, status: 403, code: 'invalid-origin' }; }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.host.toLowerCase() !== host.toLowerCase()) return { ok: false, status: 403, code: 'invalid-origin' };
  }
  const site = headerValue(req?.headers, 'sec-fetch-site').toLowerCase();
  if (site && !['same-origin', 'none'].includes(site)) return { ok: false, status: 403, code: 'csrf-denied' };
  const method = String(req?.method ?? '').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    if (!origin) return { ok: false, status: 403, code: 'csrf-origin-required' };
    const contentType = headerValue(req?.headers, 'content-type').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') return { ok: false, status: 415, code: 'unsupported-media-type' };
  }
  return { ok: true };
}

function readBody(req, maxBytes) {
  if (req?.body !== undefined) {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body), 'utf8');
    return Promise.resolve({ tooLarge: body.length > maxBytes, body });
  }
  if (typeof req?.[Symbol.asyncIterator] === 'function') {
    return (async () => {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        total += part.length;
        if (total > maxBytes) return { tooLarge: true, body: Buffer.alloc(0) };
        chunks.push(part);
      }
      return { tooLarge: false, body: Buffer.concat(chunks) };
    })();
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += part.length;
      if (total > maxBytes) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(part);
    });
    req.on('end', () => resolve({ tooLarge, body: Buffer.concat(chunks) }));
    req.on('error', reject);
  });
}

function ownerAdmitted(admission) {
  const peer = admission?.peer;
  return Boolean(peer && peer.signal?.aborted !== true && peer.principal?.kind === 'owner');
}

const LEGACY_PATHS = [
  '/tasks-summary', '/tasks-list', '/tasks-detail', '/tasks-events', '/tasks-attachment', '/tasks-attachment-view', '/tasks-attachment-tags',
  '/tasks/set', '/tasks/add', '/tasks/move', '/tasks/archive', '/tasks/separate', '/tasks/remove', '/tasks/accept', '/tasks/reject', '/tasks/complete', '/tasks/reopen', '/tasks/review', '/tasks/patrol-backfill',
  '/moss-team/config', '/moss-team/constraint-rule', '/moss-team/constraint-prompt', '/moss-team/cooperative-mode', '/moss-team/commander-mode', '/moss-team/leader-mode', '/moss-team/model-policy',
  '/moss-team/discussion', '/moss-team/discussion/answer', '/moss-team/discussion/submit', '/moss-team/discussion/request',
  '/session-reset/state', '/session-reset/preview', '/session/reset',
  '/workspace-team/claim-state', '/workspace-team/claim', '/workspace-team/create-own',
];

const LEGACY_WRITE_PATHS = new Set(['/tasks/set', '/tasks/add', '/tasks/move', '/tasks/archive', '/tasks/accept', '/tasks/reject', '/tasks/remove', '/tasks/reopen']);

export function createLegacyUiBffPlugin(config = {}) {
  let state = null;
  const plugin = {
    name: 'moss-team-legacy-ui-bff',
    inject: ['webServer', 'connection'],
    async apply(ctx) {
      const webServer = ctx?.webServer ?? (typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined);
      if (!webServer || typeof webServer.register !== 'function') throw new Error('webServer.register required');
      const connection = ctx?.connection ?? (typeof ctx?.get === 'function' ? ctx.get('connection') : undefined);
      const baseUrl = String(config.baseUrl ?? config.client?.baseUrl ?? '').replace(/\/+$/, '');
      if (!baseUrl || !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(baseUrl)) throw new Error('legacy bff baseUrl must be loopback http origin');
      const ownerToken = typeof config.ownerToken === 'string' ? config.ownerToken.trim() : '';
      const fetchImpl = config.fetchImpl ?? globalThis.fetch;
      if (typeof fetchImpl !== 'function') throw new Error('fetch implementation required');
const modelPolicyRuntime = config.modelPolicyRuntime && typeof config.modelPolicyRuntime.onPolicySaved === 'function' ? config.modelPolicyRuntime : null;
const allowedCsrfHosts = new Set((Array.isArray(config.allowedHosts) ? config.allowedHosts : []).map(item => String(item).trim().toLowerCase()).filter(Boolean));
const resolveBinding = typeof config.resolveBinding === 'function' ? config.resolveBinding : async () => null;
      const onBoardMutated = typeof config.onBoardMutated === 'function' ? config.onBoardMutated : null;
      const onDiscussionSubmitted = typeof config.onDiscussionSubmitted === 'function' ? config.onDiscussionSubmitted : null;
      const onTaskUnblocked = typeof config.onTaskUnblocked === 'function' ? config.onTaskUnblocked : null;
      const notifyBoardMutated = (context) => {
        if (!onBoardMutated) return;
        try { Promise.resolve(onBoardMutated(context)).catch(() => {}); } catch { /* best effort */ }
      };
      const notifyDiscussionSubmitted = (context, info) => {
        if (!onDiscussionSubmitted) return;
        try { Promise.resolve(onDiscussionSubmitted(context, info)).catch(() => {}); } catch { /* best effort */ }
      };
      const notifyTaskUnblocked = (context, info) => {
        if (!onTaskUnblocked) return;
        try { Promise.resolve(onTaskUnblocked(context, info)).catch(() => {}); } catch { /* best effort */ }
      };
      const listManagedLeaders = typeof config.listManagedLeaders === 'function' ? config.listManagedLeaders : async () => [];
      const discussionOpenSignal = typeof config.discussionOpenSignal === 'function' ? config.discussionOpenSignal : null;
      const allowedTeams = Array.isArray(config.allowedTeams) && config.allowedTeams.length > 0 ? new Set(config.allowedTeams) : null;
      const timeoutMs = Number.isInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 10000;
      const warn = (code, detail) => { try { config.onWarning?.({ code, detail }); } catch {} };
      const trace = entry => { try { config.onTrace?.(entry); } catch {} };
      const sessionResetService = createSessionResetCompat({
        ctx, config, resolveBinding, fetchImpl, baseUrl, ownerToken,
        dshHome: config.dshHome, now: () => (typeof config.now === 'function' ? config.now() : Date.now()), trace, warn,
        onLeaderRebound: typeof config.onLeaderRebound === 'function' ? config.onLeaderRebound : undefined,
        onMembersSync: typeof config.onMembersSync === 'function' ? config.onMembersSync : undefined,
        timeoutMs,
      });
      const routeDisposers = [];
      const now = typeof config.now === 'function' ? config.now : () => Date.now();
      const admitOwner = async req => {
        if (typeof config.admitOwner === 'function') return Boolean(await config.admitOwner(req));
        if (!connection || typeof connection.admit !== 'function') return false;
        try {
          const admission = await connection.admit({ headers: req?.headers ?? {}, method: req?.method, url: req?.url, signal: req?.signal, socket: req?.socket });
          return ownerAdmitted(admission);
        } catch { return false; }
      };
      const resolveContext = async (sessionIdRaw, { readOnly = false } = {}) => {
        const sid = cleanSessionId(sessionIdRaw);
        let leaderSessionId = sid;
        let binding = null;
        const unboundError = () => readOnly
          ? new LegacyBffError(403, 'session_unbound', '当前会话尚未绑定 MOSS 团队，无法读取任务数据。请先在预览中把当前会话绑定到团队，或切换到已绑定的团队会话后重试。', true)
          : new LegacyBffError(403, 'forbidden', '当前会话没有团队 leader 绑定');
        const requireLeader = binding => {
          if (binding && binding.managed === true && binding.role !== 'leader' && readOnly) {
            throw new LegacyBffError(403, 'leader_required', '当前会话不是 MOSS 团队 leader，旧版团队工作台仅允许 leader 会话读取。请切换到已绑定的 leader 会话后重试。', true);
          }
          if (binding && binding.managed === true && binding.role === 'leader') return;
          throw unboundError();
        };
        if (leaderSessionId) {
          binding = await resolveBinding(leaderSessionId);
          requireLeader(binding);
        } else {
          let leaders = [];
          try { leaders = await listManagedLeaders(allowedTeams && allowedTeams.size === 1 ? [...allowedTeams][0] : undefined); } catch { leaders = []; }
          if (leaders.length !== 1) throw new LegacyBffError(400, 'invalid-workspace', '无法从当前请求确定唯一的团队 leader 会话');
          leaderSessionId = leaders[0];
          binding = await resolveBinding(leaderSessionId);
          requireLeader(binding);
        }
        const teamId = typeof binding.teamId === 'string' ? binding.teamId : '';
        if (!validTeamId(teamId)) throw new LegacyBffError(403, 'forbidden', '无效的团队绑定');
        if (allowedTeams && !allowedTeams.has(teamId)) throw new LegacyBffError(403, 'team-forbidden', '团队未授权');
        if (!ownerToken) throw new LegacyBffError(503, 'owner-auth-unavailable', 'owner 凭据未配置');
        return { teamId, leaderSessionId, binding };
      };
      const callTool = async (context, toolName, args = {}, commandIdOverride = null) => {
        const commandId = commandIdOverride || `legacy-${toolName}-${crypto.randomUUID()}`;
        let response;
        try {
          response = await fetchImpl(`${baseUrl}/v1/teams/${encodeURIComponent(context.teamId)}/owner-tools/${encodeURIComponent(toolName)}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${ownerToken}`, 'x-moss-owner-session-id': context.leaderSessionId, accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ toolVersion: '1', arguments: args, commandId }),
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          throw new LegacyBffError(502, 'host-unreachable', `Host 服务不可用：${String(error?.message || error)}`, true);
        }
        const text = await response.text();
        let payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
        trace({ at: now(), kind: 'host_call', tool: toolName, teamId: context.teamId, leaderSessionId: context.leaderSessionId, args, status: response.status });
        if (!response.ok || !payload || payload.ok !== true) {
          const err = payload?.error && typeof payload.error === 'object' ? payload.error : {};
          const status = response.status >= 400 && response.status < 500 ? response.status : 502;
          throw new LegacyBffError(status, legacyErrorCode(err.code || `host-http-${response.status}`), typeof err.message === 'string' && err.message ? err.message : `Host ${toolName} HTTP ${response.status}`, err.retryable === true);
        }
        const data = payload.data ?? {};
        if (payload.extensions && typeof payload.extensions === 'object' && data && typeof data === 'object' && !Array.isArray(data)) return { ...data, extensions: payload.extensions };
        return data;
      };
      const listAllActiveCards = async context => {
        const cards = [];
        let cursor = null;
        for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
          const args = { status: 'active', limit: 50 };
          if (cursor) args.cursor = cursor;
          const data = await callTool(context, 'dmt_list', args);
          const items = Array.isArray(data.items) ? data.items : [];
          cards.push(...items);
          cursor = typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
          if (!cursor || data.truncated !== true) break;
        }
        return cards;
      };
      const fetchCoop = async context => {
        let response;
        try {
          response = await fetchImpl(`${baseUrl}/v1/teams/${encodeURIComponent(context.teamId)}/settings/coop`, {
            headers: { authorization: `Bearer ${ownerToken}`, 'x-moss-owner-session-id': context.leaderSessionId, accept: 'application/json' },
            redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          throw new LegacyBffError(502, 'host-unreachable', `Host 服务不可用：${String(error?.message || error)}`, true);
        }
        const text = await response.text();
        let payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
        trace({ at: now(), kind: 'host_call', tool: 'settings.coop.get', teamId: context.teamId, leaderSessionId: context.leaderSessionId, status: response.status });
        if (!response.ok || !payload) throw new LegacyBffError(response.status >= 400 && response.status < 500 ? response.status : 502, legacyErrorCode(payload?.error?.code || 'coop-unavailable'), payload?.error?.message || `Host coop HTTP ${response.status}`);
        return payload.state && typeof payload.state === 'object' ? payload.state : payload;
      };
const hostSettingsRequest = async (context, hostPath, method = 'GET', body = undefined) => {
        let response;
        try {
          response = await fetchImpl(`${baseUrl}/v1/teams/${encodeURIComponent(context.teamId)}${hostPath}`, {
            method,
            headers: { authorization: `Bearer ${ownerToken}`, 'x-moss-owner-session-id': context.leaderSessionId, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          throw new LegacyBffError(502, 'host-unreachable', `Host 服务不可用：${String(error?.message || error)}`, true);
        }
        const text = await response.text();
        let payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
        trace({ at: now(), kind: 'host_call', tool: `settings${hostPath}`, method, teamId: context.teamId, leaderSessionId: context.leaderSessionId, status: response.status });
        if (!response.ok || !payload || (method !== 'GET' && payload.ok !== true)) {
          const err = payload?.error && typeof payload.error === 'object' ? payload.error : {};
          const status = response.status >= 400 && response.status < 500 ? response.status : 502;
          const code = legacyErrorCode(err.code || `settings-http-${response.status}`);
          throw new LegacyBffError(status, code, `${code}：${typeof err.message === 'string' && err.message ? err.message : `Host ${hostPath} HTTP ${response.status}`}`, err.retryable === true);
        }
return payload;
};
const fetchInlineImage = async (context, descriptor) => {
if (!ownerToken) throw new LegacyBffError(503, 'owner-auth-unavailable', 'owner 凭据未配置');
let response;
try {
response = await fetchImpl(`${baseUrl}/v1/teams/${encodeURIComponent(context.teamId)}/attachments/${encodeURIComponent(descriptor.attachmentId)}/content?expectedVersion=${descriptor.version}&expectedSha256=${encodeURIComponent(descriptor.sha256)}`, {
method: 'GET',
headers: { authorization: `Bearer ${ownerToken}`, 'x-moss-owner-session-id': context.leaderSessionId, accept: descriptor.mime },
redirect: 'manual',
signal: AbortSignal.timeout(timeoutMs),
});
} catch {
throw new LegacyBffError(502, 'host-unreachable', '附件内容服务暂不可用，未读取', true);
}
trace({ at: now(), kind: 'host_call', tool: 'attachment.content', method: 'GET', teamId: context.teamId, attachmentId: descriptor.attachmentId, status: response.status });
if (!response.ok) {
if (response.status === 409) throw new LegacyBffError(409, 'attachment-conflict', '附件版本或内容已变化，请刷新后重试', true);
if (response.status === 415) throw new LegacyBffError(415, 'unsupported-media-type', '附件类型不允许内联查看，未读取');
if (response.status === 413) throw new LegacyBffError(413, 'attachment-too-large', '附件超过 8 MiB，暂不内联读取');
if (response.status === 404) throw new LegacyBffError(404, 'not-found', '附件内容不存在，未读取');
if (response.status === 403) throw new LegacyBffError(403, 'forbidden', '当前会话无权读取该附件内容');
throw new LegacyBffError(502, 'host-content-unavailable', '附件内容服务暂不可用，未读取', true);
}
const contentType = (response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
if (contentType !== descriptor.mime || !LEGACY_INLINE_IMAGE_MIMES.includes(contentType)) throw new LegacyBffError(502, 'invalid-upstream-media', '附件内容服务返回的类型不符合预期，未展示');
const declaredLength = response.headers?.get?.('content-length');
if (declaredLength !== null && declaredLength !== undefined && declaredLength !== '' && Number(declaredLength) !== descriptor.size) throw new LegacyBffError(502, 'attachment-integrity-failed', '附件字节长度与元数据不一致，未展示');
let bytes;
try { bytes = Buffer.from(await response.arrayBuffer()); }
catch { throw new LegacyBffError(502, 'host-content-unavailable', '附件内容读取失败，未读取', true); }
if (bytes.length !== descriptor.size || bytes.length > LEGACY_INLINE_IMAGE_MAX_BYTES) throw new LegacyBffError(502, 'attachment-integrity-failed', '附件字节长度与元数据不一致，未展示');
const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
if (actualSha !== descriptor.sha256) throw new LegacyBffError(502, 'attachment-integrity-failed', '附件字节与元数据不一致，未展示');
return { bytes, mime: contentType };
};
const readJsonObject = async req => {
        const read = await readBody(req, MAX_BODY_BYTES);
        if (read.tooLarge) throw new LegacyBffError(413, 'payload-too-large', '请求体过大');
        if (!read.body || read.body.length === 0) return {};
        let parsed;
        try { parsed = JSON.parse(read.body.toString('utf8')); } catch { throw new LegacyBffError(400, 'invalid-request', 'JSON 请求体无效'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new LegacyBffError(400, 'invalid-request', 'JSON 请求体必须是对象');
        return parsed;
      };
      const currentLegacyReason = async (context, id) => {
        const detail = await callTool(context, 'dmt_detail', { id, sections: ['comments'], limit: 50 });
        const items = Array.isArray(detail?.comments?.items) ? detail.comments.items : [];
        return items.map(item => typeof item?.text === 'string' ? item.text : (typeof item?.preview === 'string' ? item.preview : '')).filter(Boolean).join('\n\n');
      };
      const handleSessionReset = async (pathname, method, url, req, res) => {
        if (pathname === '/session-reset/state') {
          const payload = await sessionResetService.stateOf(url.searchParams.get('sessionId') || '');
          trace({ at: Date.now(), kind: 'legacy_mapping', path: pathname, tool: 'session-reset.state', ok: payload?.ok === true, hasPreset: payload?.hasPreset === true, archived: payload?.archived === true });
          sendJson(res, 200, payload);
          return;
        }
        let body;
        try { body = await readJsonObject(req); }
        catch (error) {
          if (error instanceof LegacyBffError) { sendLegacyError(res, error.status, legacyErrorCode(error.code), error.message, error.retryable); return; }
          throw error;
        }
        const fromQuery = url.searchParams.get('sessionId') || '';
        const fromBody = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        const input = { sessionId: fromBody || fromQuery, title: body.title, keepSessions: body.keepSessions };
        if (pathname === '/session-reset/preview') {
          const out = await sessionResetService.preview(input);
          trace({ at: Date.now(), kind: 'legacy_mapping', path: pathname, tool: 'session-reset.preview', ok: out?.ok === true, code: out?.error?.code ?? null, planned: Array.isArray(out?.planned) ? out.planned.length : null });
          sendJson(res, 200, out);
          return;
        }
        const out = await sessionResetService.execute({ ...input, confirm: body.confirm });
        if (out?.ok !== true) trace({ at: Date.now(), kind: 'legacy_write', path: pathname, tool: 'session-reset', ok: false, code: out?.error?.code ?? null });
        sendJson(res, 200, out);
      };
      const workspaceTeamService = config.workspaceTeamService ?? null;
      const handleWorkspaceTeamClaim = async (pathname, method, url, req, res) => {
        if (!workspaceTeamService) { sendJson(res, 200, { ok: true, enabled: false }); return; }
        const sessionTeams = workspaceTeamService.sessionIdentity === true;
        if (pathname === '/workspace-team/claim-state') {
          const sid = cleanSessionId(url.searchParams.get('sessionId') || '');
          if (!sid) { sendJson(res, 200, { ok: true, enabled: true, bound: false }); return; }
          try {
            const entry = await workspaceTeamService.resolveForSession(sid, {});
            sendJson(res, 200, { ok: true, enabled: true, bound: Boolean(entry?.teamId), teamId: entry?.teamId ?? null, workspaceRoot: entry?.workspaceRoot ?? null });
          } catch (error) {
            if (error?.code === 'pending_claim') {
              sendJson(res, 200, { ok: true, enabled: true, bound: false, pendingClaim: error.pendingClaim ?? null });
              return;
            }
            sendJson(res, 200, { ok: true, enabled: true, bound: false, error: { code: String(error?.code ?? 'workspace_team_unavailable'), message: String(error?.message ?? error).slice(0, 200) } });
          }
          return;
        }
        if (pathname === '/workspace-team/create-own') {
          if (method !== 'POST') { sendLegacyError(res, 405, 'method-not-allowed', '仅支持 POST', false); return; }
          let body;
          try { body = await readJsonObject(req); }
          catch (error) {
            if (error instanceof LegacyBffError) { sendLegacyError(res, error.status, legacyErrorCode(error.code), error.message, error.retryable); return; }
            throw error;
          }
          const sid = cleanSessionId(typeof body.sessionId === 'string' ? body.sessionId.trim() : (url.searchParams.get('sessionId') || ''));
          const workspaceRoot = typeof body.workspaceRoot === 'string' ? body.workspaceRoot.trim() : '';
          if (!sid) { sendLegacyError(res, 400, 'invalid-request', 'sessionId 必填', false); return; }
          if (typeof workspaceTeamService.createOwnTeam !== 'function') { sendLegacyError(res, 501, 'create_own_unavailable', '当前版本不支持新建独立面板', false); return; }
          try {
            const entry = await workspaceTeamService.createOwnTeam(sid, workspaceRoot ? { workspaceRoot } : {});
            sendJson(res, 200, { ok: true, created: true, teamId: entry.teamId, workspaceRoot: entry.workspaceRoot ?? workspaceRoot ?? null });
          } catch (error) {
            const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 409;
            sendLegacyError(res, status, String(error?.code ?? 'workspace_create_failed'), String(error?.message ?? error).slice(0, 200), true);
          }
          return;
        }
        if (method !== 'POST') { sendLegacyError(res, 405, 'method-not-allowed', '仅支持 POST', false); return; }
        let body;
        try { body = await readJsonObject(req); }
        catch (error) {
          if (error instanceof LegacyBffError) { sendLegacyError(res, error.status, legacyErrorCode(error.code), error.message, error.retryable); return; }
          throw error;
        }
        const sid = cleanSessionId(typeof body.sessionId === 'string' ? body.sessionId.trim() : (url.searchParams.get('sessionId') || ''));
        const sourceTeamId = typeof body.teamId === 'string' ? body.teamId.trim() : '';
        const workspaceRoot = typeof body.workspaceRoot === 'string' ? body.workspaceRoot.trim() : '';
        if (!sid || !validTeamId(sourceTeamId)) { sendLegacyError(res, 400, 'invalid-request', 'sessionId 与 teamId 必填', false); return; }
        try {
          if (sessionTeams) {
            const outcome = await workspaceTeamService.claimTeam(sourceTeamId, sid, workspaceRoot ? { workspaceRoot } : {});
            try { await config.onTeamClaimed?.({ sessionId: sid, teamId: outcome.entry.teamId, workspaceRoot: outcome.entry.workspaceRoot, workspaceKey: outcome.entry.workspaceKey, migratedFrom: outcome.migratedFrom }); } catch (error) { warn('workspace_team_claimed_callback_failed', String(error?.message ?? error).slice(0, 160)); }
            sendJson(res, 200, { ok: true, claimed: true, teamId: outcome.entry.teamId, migratedFrom: outcome.migratedFrom, alreadyOwned: outcome.alreadyOwned });
            return;
          }
          let fromSessionId = typeof body.fromSessionId === 'string' ? body.fromSessionId.trim() : '';
          let effectiveWorkspaceRoot = workspaceRoot;
          try {
            const entry = await workspaceTeamService.resolveForSession(sid, {});
            if (entry?.teamId === sourceTeamId && entry?.leaderSessionId === sid) {
              sendJson(res, 200, { ok: true, claimed: true, teamId: entry.teamId, migratedFrom: null, alreadyOwned: true });
              return;
            }
          } catch (error) {
            if (error?.code === 'pending_claim') {
              const candidates = Array.isArray(error.pendingClaim?.candidates) ? error.pendingClaim.candidates : [];
              const hit = candidates.find((candidate) => candidate && String(candidate.teamId || '').toLowerCase() === sourceTeamId.toLowerCase());
              if (!fromSessionId && typeof hit?.leaderSessionId === 'string') fromSessionId = hit.leaderSessionId.trim();
              if (!effectiveWorkspaceRoot && typeof error.pendingClaim?.workspaceRoot === 'string') effectiveWorkspaceRoot = error.pendingClaim.workspaceRoot;
            }
          }
          if (!effectiveWorkspaceRoot) { sendLegacyError(res, 409, 'workspace_root_missing', '工作区根路径未知，无法接手；请刷新面板后重试', true); return; }
          if (!fromSessionId) { sendLegacyError(res, 409, 'leader_session_missing', '找不到原 leader 会话，无法接手；请刷新面板后重试', true); return; }
          let response;
          try {
            response = await fetchImpl(`${baseUrl}/v1/workspace-teams/leader-takeover`, {
              method: 'POST',
              headers: { authorization: `Bearer ${ownerToken}`, 'x-moss-owner-session-id': sid, accept: 'application/json', 'content-type': 'application/json' },
              body: JSON.stringify({ workspaceRoot: effectiveWorkspaceRoot, teamId: sourceTeamId, fromSessionId, reason: 'workspace-takeover' }),
              signal: AbortSignal.timeout(timeoutMs),
            });
          } catch (error) {
            sendLegacyError(res, 503, 'leader_takeover_unreachable', `Host 不可达：${String(error?.message ?? error).slice(0, 160)}`, true);
            return;
          }
          const payload = await response.json().catch(() => null);
          if (!response.ok || !payload || payload.ok !== true) {
            const code = typeof payload?.error?.code === 'string' && payload.error.code ? payload.error.code : 'leader_takeover_failed';
            const message = typeof payload?.error?.message === 'string' && payload.error.message ? payload.error.message.slice(0, 200) : code;
            sendLegacyError(res, Number.isInteger(response.status) && response.status >= 400 && response.status < 600 ? response.status : 409, code, message, true);
            return;
          }
          const claimedTeamId = typeof payload.teamId === 'string' && payload.teamId ? payload.teamId : sourceTeamId;
          const previousLeader = typeof payload.previousLeaderSessionId === 'string' && payload.previousLeaderSessionId ? payload.previousLeaderSessionId : fromSessionId;
          const entry = workspaceTeamService.rememberLeader({ teamId: claimedTeamId, workspaceRoot: effectiveWorkspaceRoot, sessionId: sid });
          try { await config.onTeamClaimed?.({ sessionId: sid, teamId: entry?.teamId ?? claimedTeamId, workspaceRoot: entry?.workspaceRoot ?? effectiveWorkspaceRoot, workspaceKey: entry?.workspaceKey, migratedFrom: previousLeader }); } catch (error) { warn('workspace_team_claimed_callback_failed', String(error?.message ?? error).slice(0, 160)); }
          sendJson(res, 200, { ok: true, claimed: true, teamId: claimedTeamId, migratedFrom: previousLeader, alreadyOwned: payload.alreadyLeader === true });
        } catch (error) {
          const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 409;
          sendLegacyError(res, status, String(error?.code ?? 'workspace_team_claim_failed'), String(error?.message ?? error).slice(0, 200), true);
        }
      };
      const execute = async (req, res) => {
        if (!(await admitOwner(req))) {
          if (res?.writableEnded !== true) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end('forbidden'); }
          return;
        }
        const csrf = legacyCsrfPolicy(req, allowedCsrfHosts, {
          isTrustedRequest: (request) => {
            try { return Boolean(connection && typeof connection.isTrustedRequest === 'function' && connection.isTrustedRequest(request)); } catch { return false; }
          },
        });
        if (!csrf.ok) { sendJson(res, csrf.status, { ok: false, error: { code: csrf.code, message: 'request rejected', retryable: false, status: csrf.status } }); return; }
        const rawUrl = String(req?.url ?? '/');
        let url;
        try { url = new URL(rawUrl, 'http://127.0.0.1'); } catch { sendLegacyError(res, 400, 'invalid-request', 'invalid request'); return; }
        const pathname = url.pathname;
        const method = String(req?.method ?? 'GET').toUpperCase();
        if (pathname === '/session-reset/state' || pathname === '/session-reset/preview' || pathname === '/session/reset') {
          await handleSessionReset(pathname, method, url, req, res);
          return;
        }
        if (pathname === '/workspace-team/claim-state' || pathname === '/workspace-team/claim' || pathname === '/workspace-team/create-own') {
          await handleWorkspaceTeamClaim(pathname, method, url, req, res);
          return;
        }
        let sessionId = url.searchParams.get('sessionId') || '';
        let preReadBody = null;
        if (method === 'POST' && (pathname === '/moss-team/cooperative-mode' || pathname === '/moss-team/constraint-rule' || pathname === '/moss-team/constraint-prompt')) {
          preReadBody = await readJsonObject(req);
          if (typeof preReadBody.sessionId === 'string' && preReadBody.sessionId.trim() && preReadBody.sessionId.trim() !== 'panel') sessionId = preReadBody.sessionId.trim();
        }
        let context;
        try { context = await resolveContext(sessionId, { readOnly: method === 'GET' }); }
        catch (error) {
          if (error instanceof LegacyBffError) {
            if (method === 'GET' && (pathname === '/moss-team/commander-mode' || pathname === '/moss-team/leader-mode')
              && error.status === 403 && ['session_unbound', 'leader_required', 'forbidden'].includes(error.code)) {
              sendJson(res, 200, { ok: true, leader: false, enabled: false, mode: 'normal', effective: 'off' });
              return;
            }
            sendLegacyError(res, error.status, legacyErrorCode(error.code), error.message, error.retryable); return;
          }
          warn('legacy_ui_context_failed', String(error?.message || error));
          sendLegacyError(res, 503, 'legacy-context-unavailable', '无法解析团队会话绑定', true);
          return;
        }
        try {
          if (method === 'GET' && pathname === '/moss-team/config') {
            const hostConfig = await hostSettingsRequest(context, '/settings/config', 'GET');
            let pluginPaths = null;
            try { pluginPaths = typeof config.resolvePluginPaths === 'function' ? config.resolvePluginPaths(context) : null; } catch { pluginPaths = null; }
            const payload = mapLegacyConfigView(hostConfig, { promptsDir: pluginPaths?.promptsDir, tasksPath: pluginPaths?.tasksPath });
            try {
              payload.constraintRules = mapLegacyConstraintRules(await hostSettingsRequest(context, '/settings/constraint-rules', 'GET'));
            } catch (error) {
              trace({ at: now(), kind: 'legacy_constraint_rules_unavailable', path: pathname, teamId: context.teamId, code: error?.code ?? 'unavailable' });
            }
            trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, revision: payload.configRevision, numbers: payload.editable.numbers.length, texts: payload.editable.texts.length, customTags: payload.editable.attachmentTagLibrary.custom.length });
            sendJson(res, 200, payload);
            return;
          }
          if (method === 'POST' && pathname === '/moss-team/constraint-rule') {
            const body = preReadBody ?? await readJsonObject(req);
            const ruleId = typeof body.ruleId === 'string' ? body.ruleId.trim() : '';
            if (!ruleId || ruleId.length > 96) throw new LegacyBffError(400, 'invalid-input', 'ruleId 无效');
            if (typeof body.enabled !== 'boolean') throw new LegacyBffError(400, 'invalid-input', 'enabled 必须是布尔值');
            const runtime = await hostSettingsRequest(context, '/settings/runtime', 'GET');
            const revisionInput = Number(body.revision);
            const expectedRevision = Number.isInteger(revisionInput) && revisionInput >= 0 ? revisionInput : null;
            if (expectedRevision === null) throw new LegacyBffError(400, 'invalid-input', '缺少 revision');
            const hostBody = { ruleId, enabled: body.enabled, expectedRevision, commandId: `legacy-rule-${crypto.randomUUID()}` };
            const epoch = Number(runtime?.leaderEpoch);
            if (Number.isInteger(epoch) && epoch > 0) hostBody.expectedLeaderEpoch = epoch;
            const saved = await hostSettingsRequest(context, '/settings/constraint-rules', 'POST', hostBody);
            trace({ at: now(), kind: 'legacy_write', path: pathname, teamId: context.teamId, tool: 'settings.constraint-rule', ruleId, enabled: body.enabled, revision: Number(saved.revision ?? 0) });
            sendJson(res, 200, {
              ok: true, ruleId: typeof saved.changedRuleId === 'string' ? saved.changedRuleId : ruleId, enabled: saved.enabled === true,
              overridden: saved.overridden === true, revision: Number(saved.revision ?? 0),
              constraintRules: mapLegacyConstraintRules(saved.state),
            });
            return;
          }
          if (method === 'POST' && pathname === '/moss-team/constraint-prompt') {
            const body = preReadBody ?? await readJsonObject(req);
            const ruleId = typeof body.ruleId === 'string' ? body.ruleId.trim() : '';
            if (!ruleId || ruleId.length > 96) throw new LegacyBffError(400, 'invalid-input', 'ruleId 无效');
            if (body.promptText !== null && typeof body.promptText !== 'string') throw new LegacyBffError(400, 'invalid-input', 'promptText 必须是字符串或 null');
            let promptText = body.promptText === null ? null : body.promptText.trim();
            if (promptText === '') promptText = null;
            if (promptText !== null && Array.from(promptText).length > 500) throw new LegacyBffError(400, 'invalid-input', '提示文案不能超过 500 个字符');
            if (promptText !== null && /[\u0000-\u001f\u007f-\u009f]/.test(promptText)) throw new LegacyBffError(400, 'invalid-input', '提示文案不能包含换行或控制字符');
            const runtime = await hostSettingsRequest(context, '/settings/runtime', 'GET');
            const revisionInput = Number(body.revision);
            const expectedRevision = Number.isInteger(revisionInput) && revisionInput >= 0 ? revisionInput : null;
            if (expectedRevision === null) throw new LegacyBffError(400, 'invalid-input', '缺少 revision');
            const hostBody = { ruleId, promptText, expectedRevision, commandId: `legacy-rule-prompt-${crypto.randomUUID()}` };
            const epoch = Number(runtime?.leaderEpoch);
            if (Number.isInteger(epoch) && epoch > 0) hostBody.expectedLeaderEpoch = epoch;
            const saved = await hostSettingsRequest(context, '/settings/constraint-rules/prompt', 'POST', hostBody);
            trace({ at: now(), kind: 'legacy_write', path: pathname, teamId: context.teamId, tool: 'settings.constraint-rule-prompt', ruleId, promptOverridden: saved.promptOverridden === true, revision: Number(saved.revision ?? 0) });
            sendJson(res, 200, {
              ok: true, ruleId: typeof saved.changedRuleId === 'string' ? saved.changedRuleId : ruleId,
              promptText: typeof saved.promptText === 'string' ? saved.promptText : '',
              promptOverridden: saved.promptOverridden === true, revision: Number(saved.revision ?? 0),
              constraintRules: mapLegacyConstraintRules(saved.state),
            });
            return;
          }
          if (method === 'POST' && pathname === '/moss-team/config') {
            const body = await readJsonObject(req);
            if (body.sync === true) throw new LegacyBffError(501, 'legacy-capability-missing', '当前重构后端未提供保存并复制到工作区/备份 .bak，此操作已禁用；请使用保存配置写入 Host；本次未保存');
            const current = await hostSettingsRequest(context, '/settings/config', 'GET');
            const patch = legacyConfigPatchFromBody(body, current);
            const runtime = await hostSettingsRequest(context, '/settings/runtime', 'GET');
            const revisionInput = Number(body.revision);
            const expectedRevision = Number.isInteger(revisionInput) && revisionInput >= 0 ? revisionInput : Number(current.revision ?? 0);
            const commandId = `legacy-config-${crypto.randomUUID()}`;
            const hostBody = { expectedRevision, commandId, patch };
            const epoch = Number(runtime?.leaderEpoch);
            if (Number.isInteger(epoch) && epoch > 0) hostBody.expectedLeaderEpoch = epoch;
            const saved = await hostSettingsRequest(context, '/settings/config', 'POST', hostBody);
            const revision = Number(saved.revision ?? saved.state?.revision ?? expectedRevision);
            trace({ at: now(), kind: 'legacy_write', path: pathname, teamId: context.teamId, tool: 'settings.config', revision, changedFields: Array.isArray(saved.changedFields) ? saved.changedFields : [], patchKeys: Object.keys(patch) });
            sendJson(res, 200, { ok: true, revision, changedFields: Array.isArray(saved.changedFields) ? saved.changedFields : [], restartRequired: saved.restartRequired === true, restartRequiredFields: Array.isArray(saved.state?.restartRequiredFields) ? saved.state.restartRequiredFields : [], executed: saved.executed === true, savedAt: new Date(now()).toISOString() });
            return;
          }
          if (method === 'POST' && pathname === '/tasks/complete') {
            const body = await readJsonObject(req);
            const id = typeof body.id === 'string' ? body.id.trim() : '';
            if (!TASK_ID_RE.test(id) || id.length > 128) throw new LegacyBffError(400, 'invalid-input', 'id 参数无效');
            const rawComment = body.comment;
            if (rawComment !== undefined && rawComment !== null && typeof rawComment !== 'string') throw new LegacyBffError(400, 'invalid-input', 'comment 必须是字符串');
            const comment = typeof rawComment === 'string' ? rawComment.trim() : '';
            if (comment && (Array.from(comment).length > 500 || /[\u0000-\u001f\u007f-\u009f]/.test(comment))) throw new LegacyBffError(400, 'invalid-input', '交付说明不能超过 500 个字符或包含控制字符');
            let expectedRev;
            if (body.expectedRev !== undefined && body.expectedRev !== null) {
              const rev = Number(body.expectedRev);
              if (!Number.isInteger(rev) || rev < 1) throw new LegacyBffError(400, 'invalid-input', 'expectedRev 无效');
              expectedRev = rev;
            }
            const hostBody = { commandId: `legacy-complete-${crypto.randomUUID()}` };
            if (comment) hostBody.comment = comment;
            if (expectedRev !== undefined) hostBody.expectedRev = expectedRev;
            const saved = await hostSettingsRequest(context, `/tasks/${encodeURIComponent(id)}/user-complete`, 'POST', hostBody);
            notifyBoardMutated(context);
            trace({ at: now(), kind: 'legacy_write', path: pathname, teamId: context.teamId, tool: 'tasks.user-complete', taskId: id, rev: Number(saved.rev ?? 0), replayed: saved.replayed === true });
            sendJson(res, 200, {
              ok: true, taskId: typeof saved.taskId === 'string' ? saved.taskId : id, status: typeof saved.status === 'string' ? saved.status : 'completed',
              stage: typeof saved.stage === 'string' ? saved.stage : 'delivery', flow: typeof saved.flow === 'string' ? saved.flow : 'scenario',
              rev: Number(saved.rev ?? 0), replayed: saved.replayed === true, eventTypes: Array.isArray(saved.eventTypes) ? saved.eventTypes : [],
              ...(saved.subtreeReview && typeof saved.subtreeReview === 'object' ? { subtreeReview: saved.subtreeReview } : {}),
            });
            return;
          }
          if (method === 'POST' && LEGACY_WRITE_PATHS.has(pathname)) {
            const body = await readJsonObject(req);
            let previousReason = '';
            if (pathname === '/tasks/set' && body.field === 'reason') {
              const id = String(body.id ?? body.taskId ?? '').trim();
              if (!id) throw new LegacyBffError(400, 'invalid-input', '缺少节点 id');
              previousReason = await currentLegacyReason(context, id);
            }
            const plan = legacyTaskWritePlan(pathname, body, previousReason);
            const data = await callTool(context, plan.tool, plan.args);
            notifyBoardMutated(context);
            if (plan.tool === 'dmt_unblock') notifyTaskUnblocked(context, { taskId: plan.args?.id ?? plan.args?.taskId ?? data?.taskId ?? '', result: data });
            trace({ at: now(), kind: 'legacy_write', path: pathname, teamId: context.teamId, tool: plan.tool, taskId: plan.args.id ?? data?.taskId ?? null });
            sendJson(res, 200, { ok: true, ...(data && typeof data === 'object' ? data : {}), legacyTool: plan.tool });
            return;
          }
          if (method === 'GET' && pathname === '/tasks-summary') {
            const [summary, cards, maintain] = await Promise.all([
              callTool(context, 'dmt_summary', { status: 'active', cardsLimit: 0, recentEventsLimit: 0 }),
              listAllActiveCards(context),
              callTool(context, 'dmt_board_maintain', { dryRun: true }).catch((error) => { trace({ at: now(), kind: 'legacy_delay_check_failed', path: pathname, teamId: context.teamId, code: error?.code ?? 'unavailable' }); return null; }),
            ]);
            const payload = mapSummaryPayload(summary, cards);
            const delayWarnings = delayWarningsOf(maintain);
            if (delayWarnings.length > 0) {
              payload.delayWarnings = delayWarnings;
              trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, counts: payload.counts, work: payload.work, aggregate: payload.aggregate, delayWarnings: delayWarnings.length });
              sendJson(res, 200, payload);
              return;
            }
            trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, counts: payload.counts, work: payload.work, aggregate: payload.aggregate });
            sendJson(res, 200, payload);
            return;
          }
          if (method === 'GET' && pathname === '/tasks-list') {
            const cards = await listAllActiveCards(context);
            const payload = mapListPayload(cards);
            trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, nodes: payload.nodes.length });
            sendJson(res, 200, payload);
            return;
          }
          if (method === 'GET' && pathname === '/tasks-detail') {
            const id = (url.searchParams.get('id') || '').trim();
            if (!TASK_ID_RE.test(id)) { sendLegacyError(res, 400, 'invalid-input', 'id 参数无效'); return; }
            const cursor = url.searchParams.get('cursor') || undefined;
            const args = { id, sections: ['core', 'detail', 'events', 'comments', 'children', 'refs', 'reviews'] };
            if (cursor) args.cursor = cursor;
            const [detail, cards] = await Promise.all([callTool(context, 'dmt_detail', args), listAllActiveCards(context)]);
            const payload = mapDetailPayload(detail, cards);
            trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, taskId: id, events: payload.node.events.items.length, children: payload.children.length });
            sendJson(res, 200, payload);
            return;
          }
          if (method === 'GET' && pathname === '/tasks-events') {
            const rawTypes = (url.searchParams.get('types') || '').split(',').map(value => value.trim()).filter(Boolean);
            const hostTypes = legacyEventTypeQuery(rawTypes);
            const args = { limit: 50 };
            if (hostTypes.length > 0) args.types = hostTypes;
            const cursor = url.searchParams.get('cursor') || '';
            if (cursor) args.cursor = cursor;
            const fetchEvents = async () => {
              const items = [];
              let pageArgs = args;
              let hasMore = false;
              let nextCursor = null;
              while (items.length < 100) {
                const page = await callTool(context, 'dmt_events', { ...pageArgs, limit: Math.min(50, 100 - items.length) });
                const pageItems = Array.isArray(page?.items) ? page.items : [];
                items.push(...pageItems);
                hasMore = page?.hasMore === true;
                nextCursor = page?.nextCursor ?? null;
                if (!hasMore || !nextCursor || pageItems.length === 0) break;
                pageArgs = { ...pageArgs, cursor: nextCursor };
              }
              return { items, hasMore, nextCursor };
            };
            const [events, cards] = await Promise.all([fetchEvents(), listAllActiveCards(context)]);
            const lookup = new Map(cards.map(card => [card.id, card]));
            const payload = mapEventsPayload(events, lookup);
            trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, types: rawTypes, hostTypes, events: payload.items.length });
            sendJson(res, 200, payload);
            return;
          }
          if (method === 'GET' && pathname === '/moss-team/cooperative-mode') {
            const coop = await fetchCoop(context);
            const payload = mapCoopPayload(coop);
            trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, enabled: payload.state.enabled, ttlSource: payload.state.ttlSource });
            sendJson(res, 200, payload);
            return;
          }
          if (method === 'GET' && pathname === '/tasks-attachment') {
            const id = (url.searchParams.get('id') || '').trim();
            if (!TASK_ID_RE.test(id)) { sendLegacyError(res, 400, 'invalid-input', 'id 参数无效'); return; }
            const detail = await callTool(context, 'dmt_detail', { id, sections: ['attachments'] });
            let tagField = null;
            try {
              const config = await hostSettingsRequest(context, '/settings/config', 'GET');
              tagField = Array.isArray(config.fields) ? config.fields.find(field => field.key === 'attachments.tagLibrary') ?? null : null;
            } catch { tagField = null; }
            const payload = mapLegacyAttachmentsPayload(detail, context.teamId, tagField);
            trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, taskId: id, files: payload.files.length });
            sendJson(res, 200, payload);
            return;
          }
          if (method === 'GET' && pathname === '/tasks-attachment-view') {
            const id = (url.searchParams.get('id') || '').trim();
            const source = (url.searchParams.get('source') || '').trim();
            const name = (url.searchParams.get('name') || '').trim();
            const asset = (url.searchParams.get('asset') || '').trim();
            if (!TASK_ID_RE.test(id) || !name) { sendLegacyError(res, 400, 'invalid-input', '附件读取参数无效'); return; }
            if (source !== 'deliverable') { sendLegacyError(res, 501, 'legacy-capability-missing', '旧引用文件查看器尚未接入重构后端，未读取'); return; }
            const kind = legacyAttachmentViewKindOf(name);
            if (!asset && kind !== 'markdown' && kind !== 'image') { sendLegacyError(res, 415, 'unsupported-media-type', '仅支持读取 Markdown 与安全图片附件（png/jpeg/webp/gif）'); return; }
            let assetName = null;
            if (asset) {
            const safeAsset = legacyInlineAssetNameOf(asset);
            if (!safeAsset.ok) { sendLegacyError(res, safeAsset.status, safeAsset.code, safeAsset.message); return; }
            assetName = safeAsset.name;
            }
            const detail = await callTool(context, 'dmt_detail', { id, sections: ['attachments'] });
            const items = Array.isArray(detail?.attachments?.items) ? detail.attachments.items : [];
            if (!asset && kind === 'markdown') {
            const item = items.find(entry => entry && entry.name === name && (!entry.status || entry.status === 'ready'));
            if (!item) { sendLegacyError(res, 404, 'not-found', `附件不存在：${name}`); return; }
            const blobRef = attachmentBlobRefOf(context.teamId, item);
            if (!blobRef) { sendLegacyError(res, 422, 'invalid-attachment', '附件内容引用不完整，无法读取'); return; }
            let offset = 0;
            const chunks = [];
            for (let index = 0; index < 16; index += 1) {
            const page = await callTool(context, 'dmt_content_read', { ref: blobRef, offset, maxBytes: 65536 });
            if ((page?.kind && page.kind !== 'text') || typeof page?.content !== 'string') { sendLegacyError(res, 415, 'unsupported-media-type', '附件内容不是可读文本'); return; }
            chunks.push(page.content);
            const next = Number(page.nextOffset);
            if (page.truncated !== true || !Number.isFinite(next) || next <= offset) break;
            if (index === 15) { sendLegacyError(res, 413, 'attachment-too-large', 'Markdown 附件超过 1 MiB，暂不内联读取'); return; }
            offset = next;
            }
            const mime = typeof item.mime === 'string' && item.mime.toLowerCase().startsWith('text/') ? item.mime.toLowerCase().split(';')[0].trim() : 'text/markdown';
            trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, taskId: id, attachmentId: item.attachmentId ?? item.id, name, bytes: chunks.join('').length });
            res.writeHead(200, { 'content-type': `${mime}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
            res.end(chunks.join(''));
            return;
            }
            const targetName = assetName ?? name;
            const item = items.find(entry => entry && entry.name === targetName && (!entry.status || entry.status === 'ready'));
            if (!item) { sendLegacyError(res, 404, 'not-found', `附件不存在：${targetName}`); return; }
            if (assetName && legacyAttachmentViewKindOf(assetName) !== 'image') { sendLegacyError(res, 415, 'unsupported-media-type', '内嵌查看仅支持安全图片类型（image/png、image/jpeg、image/webp、image/gif），未读取字节'); return; }
            const descriptorResult = legacyInlineImageDescriptorOf(context.teamId, item);
            if (!descriptorResult.ok) { sendLegacyError(res, descriptorResult.status, descriptorResult.code, descriptorResult.message); return; }
            const image = await fetchInlineImage(context, descriptorResult.descriptor);
            trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, taskId: id, attachmentId: descriptorResult.descriptor.attachmentId, variant: assetName ? 'asset' : 'image', bytes: image.bytes.length });
            res.writeHead(200, { 'content-type': image.mime, 'content-length': String(image.bytes.length), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
            res.end(image.bytes);
            return;
            }
                      if (pathname === '/moss-team/cooperative-mode') {
            const body = preReadBody ?? await readJsonObject(req);
            if (typeof body.enabled !== 'boolean') throw new LegacyBffError(400, 'invalid_field', 'enabled 必须是布尔值');
            const runtime = await hostSettingsRequest(context, '/settings/runtime', 'GET');
            const epoch = Number(runtime?.leaderEpoch);
            if (!Number.isInteger(epoch) || epoch <= 0) throw new LegacyBffError(502, 'leader-epoch-unavailable', '无法读取当前 leader epoch，未执行');
            const saved = await hostSettingsRequest(context, '/settings/coop', 'POST', { enabled: body.enabled, expectedLeaderEpoch: epoch, commandId: `legacy-coop-${crypto.randomUUID()}` });
            const stateSource = { ...(saved.state && typeof saved.state === 'object' ? saved.state : {}), ...(saved.ttlSource !== undefined ? { ttlSource: saved.ttlSource } : {}), ...(saved.configuredTtlMinutes !== undefined ? { configuredTtlMinutes: saved.configuredTtlMinutes } : {}) };
            const payload = mapCoopPayload(stateSource);
            trace({ at: now(), kind: 'legacy_write', path: pathname, teamId: context.teamId, tool: 'settings.coop', enabled: payload.state.enabled, ttlSource: payload.state.ttlSource, configuredTtlMinutes: payload.state.configuredTtlMinutes });
            sendJson(res, 200, payload);
            return;
          }
          if (pathname === '/tasks-attachment-tags') {
            sendLegacyError(res, 501, 'legacy-capability-missing', '旧附件标签独立端点尚未接入，未执行');
            return;
          }
          if (method === 'GET' && pathname === '/moss-team/discussion') {
            const query = { includeArchived: false, includeRequests: true };
            const round = url.searchParams.get('round');
            if (round !== null && round !== '') { const parsed = Number(round); if (Number.isInteger(parsed) && parsed >= 0) query.round = parsed; }
            const host = await callTool(context, 'dmt_discussion_read', query);
            const payload = mapLegacyDiscussionRead(host);
            if (discussionOpenSignal) { try { const signal = discussionOpenSignal(context.leaderSessionId); if (signal && Number.isInteger(signal.seq) && signal.seq > 0) payload.discussOpen = { seq: signal.seq, atMs: signal.atMs ?? null }; } catch { /* optional */ } }
            trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, hasBoard: payload.hasBoard, round: payload.round, revision: payload.revision, items: payload.items.length });
            sendJson(res, 200, payload);
            return;
          }
          if (method === 'POST' && (pathname === '/moss-team/discussion/submit' || pathname === '/moss-team/discussion/answer')) {
            const body = await readJsonObject(req);
            const ifMatch = typeof req?.headers?.['if-match'] === 'string' ? req.headers['if-match'] : null;
            const mapped = legacyDiscussionAnswersFromBody(body, ifMatch);
            const commandId = legacyDiscussionSubmitCommandId(body.submissionKey);
            const receipt = await callTool(context, 'dmt_discussion_write', { action: 'patch', baseRevision: mapped.baseRevision, answers: mapped.answers }, commandId);
            const fresh = mapLegacyDiscussionRead(await callTool(context, 'dmt_discussion_read', { includeArchived: false, includeRequests: true }));
            const changedIds = new Set(Array.isArray(receipt?.answers?.itemIds) ? receipt.answers.itemIds : []);
            if (changedIds.size === 0) for (const answer of mapped.answers) changedIds.add(answer.itemId);
            notifyDiscussionSubmitted(context, { round: fresh.round, answers: mapped.answers.length, pendingCount: fresh.pendingCount, itemIds: [...changedIds] });
            const snapshots = fresh.items.filter(item => changedIds.has(item.id)).map(item => ({ ...item, itemId: item.id }));
            trace({ at: now(), kind: 'legacy_write', path: pathname, teamId: context.teamId, tool: 'dmt_discussion_write', action: 'patch', revision: fresh.revision, answers: mapped.answers.length });
            sendJson(res, 200, { ok: true, revision: fresh.revision, round: fresh.round, counts: fresh.counts, pendingCount: fresh.pendingCount, answers: snapshots, items: fresh.items, board: { revision: fresh.revision } });
            return;
          }
          if (pathname === '/moss-team/discussion/request') {
            const body = method === 'POST' ? await readJsonObject(req) : {};
            const rawAction = body?.action;
            const action = typeof rawAction === 'string' ? rawAction.trim() : '';
            const labels = new Map([
              ['prepare-discussion', '准备工作（prepare-discussion）'],
              ['prepare-review', '复核准备工作（prepare-review）'],
              ['deliver-result', '结果通知（deliver-result）'],
              ['expired-reorganize', '过期重组请求（expired-reorganize）'],
            ]);
            if (!action || !labels.has(action)) {
              const invalidLabel = typeof rawAction === 'string' && action ? action.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80) : '空或非法';
              trace({ at: now(), kind: 'legacy_request_rejected', path: pathname, teamId: context.teamId, action: 'invalid-input' });
              sendLegacyError(res, 400, 'invalid-input', `不支持的旧讨论请求动作：${invalidLabel}；未执行`);
              return;
            }
            trace({ at: now(), kind: 'legacy_request_rejected', path: pathname, teamId: context.teamId, action });
            sendLegacyError(res, 501, 'legacy-capability-missing', `旧讨论${labels.get(action)}尚未接入重构后端，未执行；当前仅支持读取与作答已有讨论板。`);
            return;
          }
          if (pathname === '/moss-team/discussion' || pathname.startsWith('/moss-team/discussion/')) {
            sendLegacyError(res, 501, 'legacy-capability-missing', '旧讨论接口尚未接入，未执行');
            return;
          }
          if ((method === 'GET' || method === 'POST') && (pathname === '/moss-team/commander-mode' || pathname === '/moss-team/leader-mode')) {
            if (method === 'GET') {
              const view = await hostSettingsRequest(context, '/settings/leader-mode', 'GET');
              const payload = mapLegacyCommanderView(view);
              trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, mode: payload.mode, enabled: payload.enabled });
              sendJson(res, 200, payload);
              return;
            }
            const body = await readJsonObject(req);
            const runtime = await hostSettingsRequest(context, '/settings/runtime', 'GET');
            const epoch = Number(runtime?.leaderEpoch);
            if (!Number.isInteger(epoch) || epoch <= 0) throw new LegacyBffError(502, 'leader-epoch-unavailable', '无法读取当前 leader epoch，未执行');
            if (pathname === '/moss-team/commander-mode') {
              if (typeof body.enabled !== 'boolean') throw new LegacyBffError(400, 'invalid_field', 'enabled 必须是布尔值');
              await hostSettingsRequest(context, '/settings/leader-mode', 'POST', { mode: body.enabled ? 'commander' : 'normal', expectedLeaderEpoch: epoch, commandId: `legacy-leader-mode-${crypto.randomUUID()}` });
            } else {
              const mode = typeof body.mode === 'string' ? body.mode.trim() : '';
              if (!['normal', 'commander', 'hero'].includes(mode)) throw new LegacyBffError(400, 'invalid_field', 'mode 必须是 normal / commander / hero');
              await hostSettingsRequest(context, '/settings/leader-mode', 'POST', { mode, expectedLeaderEpoch: epoch, commandId: `legacy-leader-mode-${crypto.randomUUID()}` });
            }
            const payload = mapLegacyCommanderView(await hostSettingsRequest(context, '/settings/leader-mode', 'GET'));
            trace({ at: now(), kind: 'legacy_write', path: pathname, teamId: context.teamId, tool: 'settings.leader-mode', mode: payload.mode, enabled: payload.enabled, revision: payload.revision });
            sendJson(res, 200, payload);
            return;
          }
          if ((method === 'GET' || method === 'POST') && pathname === '/moss-team/model-policy') {
            if (method === 'GET') {
              const view = await hostSettingsRequest(context, '/settings/model-policy', 'GET');
              const payload = mapLegacyModelPolicyGet(view);
              trace({ at: now(), kind: 'legacy_mapping', path: pathname, teamId: context.teamId, hasPolicy: payload.policy !== null, revision: payload.revision });
              sendJson(res, 200, payload);
              return;
            }
            if (!modelPolicyRuntime) {
              trace({ at: now(), kind: 'legacy_write_rejected', path: pathname, teamId: context.teamId, tool: 'settings.model-policy', reason: 'runtime_unavailable' });
              sendLegacyError(res, 501, 'legacy-capability-missing', '模型策略运行时消费者未接入，未保存，未执行');
              return;
            }
            const body = await readJsonObject(req);
            const current = await hostSettingsRequest(context, '/settings/model-policy', 'GET');
            const policy = legacyModelPolicyDocument(body.policy, current);
            const runtime = await hostSettingsRequest(context, '/settings/runtime', 'GET');
            const epoch = Number(runtime?.leaderEpoch ?? current?.leaderEpoch);
            if (!Number.isInteger(epoch) || epoch <= 0) throw new LegacyBffError(502, 'leader-epoch-unavailable', '无法读取当前 leader epoch，未执行');
            const saved = await hostSettingsRequest(context, '/settings/model-policy', 'POST', { expectedRevision: Number(current?.revision ?? 0), commandId: `legacy-model-policy-${crypto.randomUUID()}`, policy, expectedLeaderEpoch: epoch });
            let runtimeApply;
            try {
              runtimeApply = await modelPolicyRuntime.onPolicySaved({ teamId: context.teamId, leaderSessionId: context.leaderSessionId, response: saved });
            } catch (error) {
              runtimeApply = { ok: false, applied: 0, cached: 0, failed: 1, targets: [], error: { code: typeof error?.code === 'string' && error.code ? error.code : 'runtime_apply_failed', message: typeof error?.message === 'string' && error.message ? error.message : 'runtime model policy application failed', retryable: error?.retryable === true } };
            }
            if (!runtimeApply || runtimeApply.ok !== true) {
              const revision = Number(saved?.revision ?? current?.revision ?? 0);
              const failedTargets = Array.isArray(runtimeApply?.targets) ? runtimeApply.targets.filter(target => target?.status === 'failed').map(target => ({ target: target.target, ...(target.sessionId ? { sessionId: target.sessionId } : {}), ...(target.code ? { code: target.code } : {}), ...(target.message ? { message: target.message } : {}) })) : [];
              const detail = runtimeApply?.error?.message || failedTargets.map(target => `${target.target}${target.sessionId ? '/' + target.sessionId : ''}:${target.code || 'failed'}`).join('; ') || 'runtime apply failed';
              trace({ at: now(), kind: 'legacy_write', path: pathname, teamId: context.teamId, tool: 'settings.model-policy', hasPolicy: policy !== null, revision, runtimeApply: { ok: false, applied: Number(runtimeApply?.applied ?? 0), cached: Number(runtimeApply?.cached ?? 0), failed: Number(runtimeApply?.failed ?? 1), error: runtimeApply?.error ?? null } });
              sendJson(res, 502, { ok: false, error: { code: 'runtime-apply-failed', message: `策略已持久化（revision ${revision}），但运行时应用未完全成功：${detail}`, retryable: runtimeApply?.error?.retryable === true, status: 502 }, persisted: true, revision, runtimeApply });
              return;
            }
            const payload = { ...mapLegacyModelPolicyGet(saved), runtimeApply };
            trace({ at: now(), kind: 'legacy_write', path: pathname, teamId: context.teamId, tool: 'settings.model-policy', hasPolicy: payload.policy !== null, revision: payload.revision, runtimeApply: { ok: true, applied: Number(runtimeApply.applied ?? 0), cached: Number(runtimeApply.cached ?? 0), failed: Number(runtimeApply.failed ?? 0), replayed: runtimeApply.replayed === true } });
            sendJson(res, 200, payload);
            return;
          }
          if (pathname.startsWith('/tasks/')) {
            sendLegacyError(res, 501, 'legacy-capability-missing', '旧 UI 适配层尚未接入此任务写端点，未执行');
            return;
          }
          sendLegacyError(res, 404, 'not-found', 'not found');
        } catch (error) {
          if (error instanceof LegacyBffError) { sendLegacyError(res, error.status, legacyErrorCode(error.code), error.message, error.retryable); return; }
          warn('legacy_ui_request_failed', `${pathname}:${String(error?.message || error)}`);
          sendLegacyError(res, 502, 'legacy-proxy-failed', '旧 UI 数据适配失败', true);
        }
      };
      for (const routePath of LEGACY_PATHS) {
        try {
          const dispose = webServer.register({
            kind: 'exact', path: routePath, auth: 'anonymous',
            handler: async (req, res) => {
              try { await execute(req, res); }
              catch (error) {
                warn('legacy_ui_proxy_failed', String(error?.message || error));
                if (res?.writableEnded !== true) sendLegacyError(res, 502, 'legacy-proxy-failed', '旧 UI 数据适配失败', true);
              }
            },
          });
          if (typeof dispose === 'function') routeDisposers.push(dispose);
        } catch (error) { warn('legacy_ui_register_failed', `${routePath}:${String(error?.message || error)}`); }
      }
      const dispose = () => { for (const off of routeDisposers.splice(0)) { try { if (typeof off === 'function') off(); } catch {} } };
      if (typeof ctx?.effect === 'function') { try { ctx.effect(() => dispose, 'moss-team:legacy-ui-bff'); } catch {} }
      state = { baseUrl, dispose, routes: routeDisposers.length };
      return state;
    },
    get state() { return state; },
  };
  return plugin;
}
