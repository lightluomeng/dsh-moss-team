import { uiError } from './errors.js';

const STATUSES = new Set(['todo', 'inprocess', 'completed']);
const WORK_KINDS = new Set(['analysis', 'impl', 'report', 'verify']);
const KIND_LABELS = Object.freeze({ scenario: '场景', module: '模块', analysis: '分析', impl: '实现', report: '汇报', verify: '验收' });
const MAX_TEXT = 16384;

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const asText = (value, max = MAX_TEXT) => typeof value === 'string' ? value.slice(0, max) : '';
const nullableText = (value) => typeof value === 'string' && value ? value : null;
const asBool = (value, fallback = false) => typeof value === 'boolean' ? value : fallback;
const asNonNegativeInt = (value, fallback = null) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;

function invalid(code = 'invalid_response', message = undefined) {
  return uiError(code, message, { retryable: true });
}

function requireObject(value, name) {
  if (!isRecord(value)) throw invalid('invalid_response', `${name} 无法识别`);
  return value;
}

function mapEvent(raw, fallback = null) {
  if (!isRecord(raw)) return fallback;
  const eventId = asText(raw.eventId, 256);
  const type = asText(raw.type, 128);
  if (!eventId || !type) return fallback;
  return {
    eventId,
    type,
    at: nullableText(raw.at),
    by: nullableText(raw.by),
    summary: asText(raw.summary, 240) || type,
    preview: asText(raw.preview, 512) || type,
    taskId: nullableText(raw.taskId),
    panelVisible: raw.panelVisible === undefined ? null : asBool(raw.panelVisible),
    truncated: asBool(raw.truncated)
  };
}

function mapDigest(raw) {
  const digest = isRecord(raw) ? raw : {};
  const childrenCount = asNonNegativeInt(digest.childrenCount, 0);
  const openChildrenCount = Math.min(asNonNegativeInt(digest.openChildrenCount, 0), childrenCount);
  const topChildren = Array.isArray(digest.topChildren) ? digest.topChildren.filter(isRecord).slice(0, 3).map((child) => ({
    id: asText(child.id, 128),
    title: asText(child.title, 240),
    status: STATUSES.has(child.status) ? child.status : 'todo',
    kind: nullableText(child.kind)
  })).filter((child) => child.id) : [];
  return {
    parentId: nullableText(digest.parentId),
    childrenCount,
    openChildrenCount,
    descendantCount: asNonNegativeInt(digest.descendantCount, 0),
    openDescendantCount: asNonNegativeInt(digest.openDescendantCount, 0),
    unownedOpenCount: asNonNegativeInt(digest.unownedOpenCount, 0),
    blockedCount: asNonNegativeInt(digest.blockedCount, 0),
    topChildren,
    hasMoreChildren: asBool(digest.hasMoreChildren, childrenCount > topChildren.length)
  };
}

export function mapTaskCard(raw) {
  const card = requireObject(raw, 'taskCard');
  const id = asText(card.id, 128);
  if (!id) throw invalid('invalid_snapshot', '任务卡缺少标识');
  if (!STATUSES.has(card.status)) throw invalid('invalid_snapshot', '任务卡状态无法识别');
  if (!Number.isSafeInteger(card.attachmentsCount) || card.attachmentsCount < 0) {
    throw invalid('invalid_response', '附件计数缺失，不能按 0 显示');
  }
  const digest = mapDigest(card.treeDigest);
  const descRaw = isRecord(card.descPreview) ? card.descPreview : {};
  const descPreview = { text: asText(descRaw.text, 1024), truncated: asBool(descRaw.truncated) };
  const waitFor = Array.isArray(card.waitFor) ? [...new Set(card.waitFor.filter((item) => item === 'user' || item === 'leader' || item === 'member'))] : [];
  const latestEvent = mapEvent(card.latestEvent, null);
  const row = {
    id,
    title: asText(card.title, 512) || id,
    titleTruncated: asBool(card.titleTruncated),
    brief: descPreview.text,
    descPreview,
    status: card.status,
    kind: nullableText(card.kind),
    weight: Number.isSafeInteger(card.weight) && card.weight >= 1 && card.weight <= 5 ? card.weight : null,
    flow: nullableText(card.flow),
    stage: nullableText(card.stage),
    agent: nullableText(card.agent),
    assignTo: nullableText(card.assignTo),
    attachmentsCount: card.attachmentsCount,
    attachmentsCountKnown: true,
    block: asBool(card.blocked),
    blocked: asBool(card.blocked),
    mailbox: null,
    waitFor,
    latestEvent,
    updateTime: nullableText(card.updatedAt),
    updatedAt: nullableText(card.updatedAt),
    treeDigest: digest,
    parentId: digest.parentId,
    parent: null,
    depth: 0,
    section: 'active',
    role: digest.childrenCount > 0 ? 'container' : 'work',
    childCount: digest.childrenCount,
    openChildCount: digest.openChildrenCount,
    completedChildCount: Math.max(0, digest.childrenCount - digest.openChildrenCount),
    executor: null,
    blockReason: null,
    reviewed: null,
    delayedUntil: null,
    delayed: false,
    delayedRemainingMs: null,
    delayTimer: null,
    refs: [],
    reason: null
  };
  return row;
}

function mapBoard(raw) {
  const board = isRecord(raw) ? raw : {};
  return {
    teamId: asText(board.teamId, 128),
    treeRev: asNonNegativeInt(board.treeRev, 0),
    totalNodes: asNonNegativeInt(board.totalNodes, 0),
    visibleNodes: asNonNegativeInt(board.visibleNodes, 0),
    rootCount: asNonNegativeInt(board.rootCount, 0),
    rootTaskIds: Array.isArray(board.rootTaskIds) ? board.rootTaskIds.filter((id) => typeof id === 'string' && id).slice(0, 10000) : []
  };
}

function mapTreeDigest(raw) {
  const digest = isRecord(raw) ? raw : {};
  const numberMap = (value) => {
    if (!isRecord(value)) return {};
    const out = {};
    for (const [key, count] of Object.entries(value)) {
      if (typeof key === 'string' && key && Number.isSafeInteger(count) && count >= 0) out[key] = count;
    }
    return out;
  };
  return {
    treeRev: asNonNegativeInt(digest.treeRev, 0),
    totalNodes: asNonNegativeInt(digest.totalNodes, 0),
    visibleNodes: asNonNegativeInt(digest.visibleNodes, 0),
    rootCount: asNonNegativeInt(digest.rootCount, 0),
    archivedCount: asNonNegativeInt(digest.archivedCount, 0),
    removedCount: asNonNegativeInt(digest.removedCount, 0),
    blockedCount: asNonNegativeInt(digest.blockedCount, 0),
    unassignedCount: asNonNegativeInt(digest.unassignedCount, 0),
    unfinishedCount: asNonNegativeInt(digest.unfinishedCount, 0),
    completedCount: asNonNegativeInt(digest.completedCount, 0),
    maxDepth: asNonNegativeInt(digest.maxDepth, 0),
    byStatus: numberMap(digest.byStatus),
    byKind: numberMap(digest.byKind),
    byStage: numberMap(digest.byStage),
    digestHash: asText(digest.digestHash, 256)
  };
}

function mapFocus(raw) {
  const focus = isRecord(raw) ? raw : {};
  const ids = (value) => Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id).slice(0, 1000) : [];
  return {
    totalVisible: asNonNegativeInt(focus.totalVisible, 0),
    readyCount: asNonNegativeInt(focus.readyCount, 0),
    inProcessCount: asNonNegativeInt(focus.inProcessCount, 0),
    blockedCount: asNonNegativeInt(focus.blockedCount, 0),
    waitingCount: asNonNegativeInt(focus.waitingCount, 0),
    todoCount: asNonNegativeInt(focus.todoCount, 0),
    completedCount: asNonNegativeInt(focus.completedCount, 0),
    unassignedCount: asNonNegativeInt(focus.unassignedCount, 0),
    delayedCount: asNonNegativeInt(focus.delayedCount, 0),
    readyTaskIds: ids(focus.readyTaskIds),
    blockedTaskIds: ids(focus.blockedTaskIds),
    inProcessTaskIds: ids(focus.inProcessTaskIds)
  };
}

function mapDiscussionSummary(raw) {
  const discussion = isRecord(raw) ? raw : {};
  return {
    available: asBool(discussion.available),
    hasActiveRound: asBool(discussion.hasActiveRound),
    round: asNonNegativeInt(discussion.round, 0),
    revision: asNonNegativeInt(discussion.revision, 0),
    status: nullableText(discussion.status),
    mode: nullableText(discussion.mode),
    totalCount: asNonNegativeInt(discussion.totalCount, 0),
    pendingCount: asNonNegativeInt(discussion.pendingCount, 0),
    awaitingLeaderCount: asNonNegativeInt(discussion.awaitingLeaderCount, 0),
    updatedAtMs: Number.isFinite(discussion.updatedAtMs) ? discussion.updatedAtMs : null
  };
}

export function normalizeSnapshot(raw) {
  if (!isRecord(raw)) throw invalid('invalid_snapshot', '快照无法识别');
  const body = raw;
  if (typeof body.incarnation !== 'string' || !body.incarnation || body.incarnation.length > 256) throw invalid('invalid_snapshot', '快照缺少 incarnation');
  if (!Number.isSafeInteger(body.rev) || body.rev < 0) throw invalid('invalid_snapshot', '快照 rev 非法');
  if (typeof body.cursor !== 'string' || !/^\d+$/.test(body.cursor)) throw invalid('invalid_snapshot', '快照 cursor 非法');
  if (!isRecord(body.snapshot)) throw invalid('invalid_snapshot', '快照数据不完整');
  const root = body.snapshot;
  if (!Array.isArray(root.taskCards)) throw invalid('invalid_snapshot', '快照缺少任务卡');
  const cards = root.taskCards.map(mapTaskCard);
  const seen = new Set();
  for (const card of cards) {
    if (seen.has(card.id)) throw invalid('invalid_snapshot', '快照包含重复任务');
    seen.add(card.id);
  }
  const board = mapBoard(root.board);
  const treeDigest = mapTreeDigest(root.treeDigest);
  const focus = mapFocus(root.focus);
  const discussion = mapDiscussionSummary(root.discussion);
  const byId = new Map(cards.map((card) => [card.id, card]));
  for (const card of cards) {
    const parent = card.parentId ? byId.get(card.parentId) : null;
    card.parent = parent ? parent.id : null;
  }
  const truncated = asBool(body.truncated);
  const omittedCount = asNonNegativeInt(body.omittedCount, 0);
  return {
    incarnation: body.incarnation,
    rev: body.rev,
    cursor: body.cursor,
    board,
    treeDigest,
    focus,
    discussion,
    cards,
    byId,
    truncated,
    omittedCount,
    totals: {
      rows: board.totalNodes,
      live: Math.max(0, board.totalNodes - treeDigest.removedCount),
      removed: treeDigest.removedCount,
      completed: treeDigest.completedCount,
      active: Math.max(0, board.visibleNodes - treeDigest.completedCount),
      containers: null
    }
  };
}

export function mapLegacySummary(snapshot, { recentEvents = [] } = {}) {
  const complete = snapshot.truncated !== true;
  const workCards = snapshot.cards.filter((card) => card.treeDigest.childrenCount === 0 && WORK_KINDS.has(card.kind));
  const containerKinds = ['scenario', 'module'];
  const work = complete
    ? {
        total: workCards.length,
        todo: workCards.filter((card) => card.status === 'todo').length,
        inprocess: workCards.filter((card) => card.status === 'inprocess').length,
        completed: workCards.filter((card) => card.status === 'completed').length
      }
    : { total: null, todo: null, inprocess: null, completed: null };
  const container = complete
    ? {
        total: snapshot.cards.filter((card) => card.treeDigest.childrenCount > 0 || containerKinds.includes(card.kind)).length,
        open: snapshot.cards.filter((card) => (card.treeDigest.childrenCount > 0 || containerKinds.includes(card.kind)) && card.status !== 'completed').length,
        empty: snapshot.cards.filter((card) => containerKinds.includes(card.kind) && card.treeDigest.childrenCount === 0).length,
        closed: snapshot.cards.filter((card) => (card.treeDigest.childrenCount > 0 || containerKinds.includes(card.kind)) && card.status === 'completed').length
      }
    : { total: null, open: null, empty: null, closed: null };
  const leaf = complete
    ? {
        total: snapshot.cards.filter((card) => card.treeDigest.childrenCount === 0).length,
        todo: snapshot.cards.filter((card) => card.treeDigest.childrenCount === 0 && card.status === 'todo').length,
        inprocess: snapshot.cards.filter((card) => card.treeDigest.childrenCount === 0 && card.status === 'inprocess').length,
        completed: snapshot.cards.filter((card) => card.treeDigest.childrenCount === 0 && card.status === 'completed').length
      }
    : { total: null, todo: null, inprocess: null, completed: null };
  const counts = {
    todo: snapshot.focus.todoCount,
    inprocess: snapshot.focus.inProcessCount,
    completed: snapshot.focus.completedCount,
    doing: snapshot.focus.inProcessCount,
    done: snapshot.focus.completedCount,
    verified: 0,
    review: 0,
    blocked: snapshot.focus.blockedCount,
    archived: snapshot.treeDigest.archivedCount,
    total: snapshot.treeDigest.visibleNodes
  };
  return {
    ok: true,
    section: 'active',
    counts,
    totals: { ...snapshot.totals, containers: complete ? container.total : null },
    aggregate: {
      inProgress: snapshot.focus.inProcessCount,
      review: 0,
      processed: snapshot.treeDigest.completedCount,
      stuck: snapshot.focus.blockedCount,
      pending: snapshot.focus.todoCount,
      archived: snapshot.treeDigest.archivedCount,
      inProgressLeaves: work.inprocess,
      archiveCandidates: null,
      refMissing: null,
      lostArtifacts: null
    },
    work,
    leaf,
    container,
    mailbox: { total: null, todo: null, inprocess: null, completed: null },
    focus: {
      ...snapshot.focus,
      needMe: [],
      needUser: [],
      ready: snapshot.focus.readyTaskIds,
      waiting: snapshot.focus.blockedTaskIds,
      orphan: [],
      blockedNoOwner: [],
      stale: [],
      justUnblocked: [],
      mismatch: [],
      unboarded: []
    },
    nextAction: snapshot.focus.blockedCount > 0
      ? `${snapshot.focus.blockedCount} 个任务受阻`
      : snapshot.focus.readyCount > 0
        ? `${snapshot.focus.readyCount} 个任务可推进`
        : '当前没有需要处理的任务',
    recentEvents: recentEvents.map((event) => ({ ...event })),
    discussion: snapshot.discussion,
    legacyCompat: {
      truncated: snapshot.truncated,
      omittedCount: snapshot.omittedCount,
      unknownFields: complete ? ['mailbox', 'blockReason', 'reviewed', 'delayedUntil', 'executor'] : ['work', 'leaf', 'container', 'mailbox', 'blockReason', 'reviewed', 'delayedUntil', 'executor']
    }
  };
}

export function mapLegacyList(snapshot) {
  return {
    ok: true,
    section: 'active',
    nodes: snapshot.cards.map((card) => ({
      ...card,
      descPreview: { ...card.descPreview },
      waitFor: [...card.waitFor],
      treeDigest: { ...card.treeDigest, topChildren: card.treeDigest.topChildren.map((child) => ({ ...child })) }
    })),
    flows: null,
    kindLabels: { ...KIND_LABELS },
    total: snapshot.treeDigest.visibleNodes,
    truncated: snapshot.truncated,
    omittedCount: snapshot.omittedCount
  };
}

export function normalizeEventsPage(raw) {
  const body = requireObject(raw, 'events');
  if (!Array.isArray(body.items)) throw invalid('invalid_response', '事件页缺少 items');
  return {
    items: body.items.map((item) => mapEvent(item)).filter(Boolean),
    nextCursor: nullableText(body.nextCursor),
    hasMore: asBool(body.hasMore),
    truncated: asBool(body.truncated),
    omittedCount: asNonNegativeInt(body.omittedCount, 0)
  };
}

function mapTags(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const tags = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.tagId !== 'string' || typeof item.label !== 'string') continue;
    if (!item.tagId || !item.label || seen.has(item.tagId)) continue;
    seen.add(item.tagId);
    tags.push({ tagId: item.tagId, label: item.label.slice(0, 64) });
  }
  return tags;
}

export function mapAttachmentItem(raw) {
  const item = requireObject(raw, 'attachment');
  const id = asText(item.id, 256) || asText(item.attachmentId, 256);
  if (!id) throw invalid('invalid_response', '附件缺少标识');
  const status = asText(item.status, 32) || 'unknown';
  return {
    id,
    attachmentId: asText(item.attachmentId, 256) || id,
    taskId: asText(item.taskId, 128),
    version: asNonNegativeInt(item.version, null),
    status,
    name: asText(item.name, 512) || id,
    mime: nullableText(item.mime),
    size: asNonNegativeInt(item.size, null),
    sha256: nullableText(item.sha256),
    tagIds: Array.isArray(item.tagIds) ? item.tagIds.filter((value) => typeof value === 'string' && value) : [],
    tags: mapTags(item.tags),
    createdAt: nullableText(item.createdAt),
    updatedAt: nullableText(item.updatedAt)
  };
}

export function mapAttachmentPage(raw) {
  const page = requireObject(raw, 'attachments');
  if (!Array.isArray(page.items)) throw invalid('invalid_response', '附件页缺少 items');
  const hasMore = asBool(page.hasMore) || asBool(page.truncated);
  return {
    items: page.items.map(mapAttachmentItem),
    nextCursor: nullableText(page.nextCursor),
    hasMore,
    truncated: asBool(page.truncated) || hasMore
  };
}

function mapComment(raw) {
  const item = requireObject(raw, 'comment');
  const id = asText(item.id, 256);
  if (!id) throw invalid('invalid_response', '评论缺少标识');
  return {
    id,
    author: nullableText(item.author),
    text: asText(item.text, MAX_TEXT),
    preview: asText(item.preview, 1024),
    ref: nullableText(item.ref),
    createdAt: nullableText(item.createdAt),
    updatedAt: nullableText(item.updatedAt)
  };
}

export function mapCommentsPage(raw) {
  const page = requireObject(raw, 'comments');
  if (!Array.isArray(page.items)) throw invalid('invalid_response', '评论页缺少 items');
  const hasMore = asBool(page.hasMore) || asBool(page.truncated);
  return {
    items: page.items.map(mapComment),
    nextCursor: nullableText(page.nextCursor),
    hasMore,
    truncated: asBool(page.truncated) || hasMore
  };
}

export function normalizeContentRead(raw) {
  const body = requireObject(raw, 'content');
  const kind = body.kind === 'binary' ? 'binary' : 'text';
  return {
    ref: asText(body.ref, 512),
    offset: asNonNegativeInt(body.offset, 0),
    nextOffset: body.nextOffset === null || body.nextOffset === undefined ? null : asNonNegativeInt(body.nextOffset, null),
    truncated: asBool(body.truncated),
    content: kind === 'text' ? (typeof body.content === 'string' ? body.content : '') : null,
    kind,
    totalBytes: asNonNegativeInt(body.totalBytes, null),
    sha256: nullableText(body.sha256),
    mime: nullableText(body.mime)
  };
}

export function normalizeDetail(raw) {
  let body = requireObject(raw, 'detail');
  if (isRecord(body.result) && (body.ok === true || body.ok === false)) body = requireObject(body.result, 'detail');
  const coreRaw = requireObject(body.core, 'detail.core');
  const id = asText(coreRaw.id, 128);
  if (!id) throw invalid('invalid_response', '详情缺少任务标识');
  const core = {
    id,
    title: asText(coreRaw.title, 512) || id,
    titleTruncated: asBool(coreRaw.titleTruncated),
    descPreview: { text: asText(coreRaw.descPreview?.text, 1024), truncated: asBool(coreRaw.descPreview?.truncated) },
    status: STATUSES.has(coreRaw.status) ? coreRaw.status : 'todo',
    kind: nullableText(coreRaw.kind),
    weight: Number.isSafeInteger(coreRaw.weight) ? coreRaw.weight : null,
    flow: nullableText(coreRaw.flow),
    stage: nullableText(coreRaw.stage),
    agent: nullableText(coreRaw.agent),
    assignTo: nullableText(coreRaw.assignTo),
    blocked: asBool(coreRaw.blocked),
    waitFor: Array.isArray(coreRaw.waitFor) ? coreRaw.waitFor.filter((value) => typeof value === 'string') : [],
    blockReason: nullableText(coreRaw.blockReason),
    createdAt: nullableText(coreRaw.createdAt),
    updatedAt: nullableText(coreRaw.updatedAt),
    done: nullableText(coreRaw.done),
    removed: asBool(coreRaw.removed),
    rev: Number.isFinite(coreRaw.rev) ? coreRaw.rev : null,
    attachmentsCount: Number.isSafeInteger(coreRaw.attachmentsCount) && coreRaw.attachmentsCount >= 0 ? coreRaw.attachmentsCount : null
  };
  const sections = Array.isArray(body.sections) ? body.sections.filter((value) => typeof value === 'string') : ['core'];
  const result = { core, sections };
  if (body.detail !== undefined) result.detail = typeof body.detail === 'string' ? body.detail : null;
  if (body.comments !== undefined) result.comments = mapCommentsPage(body.comments);
  if (body.attachments !== undefined) result.attachments = mapAttachmentPage(body.attachments);
  if (body.children !== undefined) result.children = Array.isArray(body.children) ? body.children.map(mapTaskCard) : [];
  if (body.tree !== undefined) result.tree = Array.isArray(body.tree) ? body.tree.filter(isRecord).map((node) => ({
    id: asText(node.id, 128),
    title: asText(node.title, 512),
    kind: nullableText(node.kind),
    status: STATUSES.has(node.status) ? node.status : 'todo',
    depth: asNonNegativeInt(node.depth, 1),
    parentId: nullableText(node.parentId),
    childrenCount: asNonNegativeInt(node.childrenCount, 0),
    hasMoreChildren: asBool(node.hasMoreChildren),
    attachmentsCount: asNonNegativeInt(node.attachmentsCount, null)
  })).filter((node) => node.id) : [];
  if (body.refs !== undefined) result.refs = Array.isArray(body.refs) ? body.refs.filter(isRecord).map((ref) => ({
    path: asText(ref.path, 1024),
    kind: asText(ref.kind, 64) || 'ref',
    bytes: asNonNegativeInt(ref.bytes, null),
    sha256: nullableText(ref.sha256)
  })).filter((ref) => ref.path) : [];
  if (body.reviews !== undefined) result.reviews = Array.isArray(body.reviews) ? body.reviews.filter(isRecord).map((review) => ({
    id: nullableText(review.id),
    by: nullableText(review.by),
    at: nullableText(review.at),
    summary: asText(review.summary, 512),
    legacy: true
  })) : [];
  return result;
}

export function normalizeDiscussionRead(raw) {
  const body = requireObject(raw, 'discussion');
  const round = isRecord(body.round) ? body.round : {};
  const counts = isRecord(body.counts) ? body.counts : {};
  return {
    hasBoard: asBool(body.hasBoard),
    round: {
      round: asNonNegativeInt(round.round, null),
      title: asText(round.title, 240),
      intro: asText(round.intro, 4000),
      status: nullableText(round.status),
      mode: nullableText(round.mode),
      expiresAt: nullableText(round.expiresAt),
      revision: Number.isFinite(round.revision) ? round.revision : null
    },
    rounds: Array.isArray(body.rounds) ? body.rounds.filter(isRecord).map((item) => ({
      round: asNonNegativeInt(item.round, null),
      title: asText(item.title, 240),
      status: nullableText(item.status)
    })) : [],
    counts: {
      items: asNonNegativeInt(counts.items, 0),
      answers: asNonNegativeInt(counts.answers, 0),
      resolved: asNonNegativeInt(counts.resolved, 0),
      pending: asNonNegativeInt(counts.pending, 0)
    },
    pendingCount: asNonNegativeInt(body.pendingCount, 0),
    awaitingLeaderCount: asNonNegativeInt(body.awaitingLeaderCount, 0),
    items: Array.isArray(body.items) ? body.items.filter(isRecord).map((item) => ({
      id: asText(item.id, 128),
      title: asText(item.title, 512),
      context: asText(item.context, 4000),
      selection: nullableText(item.selection),
      allowOther: asBool(item.allowOther),
      options: Array.isArray(item.options) ? item.options.filter(isRecord).map((option) => ({
        id: asText(option.id, 128),
        label: asText(option.label, 240)
      })) : [],
      answer: nullableText(item.answer),
      disposition: nullableText(item.disposition)
    })).filter((item) => item.id) : [],
    requests: Array.isArray(body.requests) ? body.requests.filter(isRecord).map((request) => ({
      kind: asText(request.kind, 64),
      status: nullableText(request.status),
      at: nullableText(request.at)
    })) : [],
    includeArchived: asBool(body.includeArchived),
    includeRequests: asBool(body.includeRequests, true)
  };
}

export function normalizeEventStream(raw) {
  const body = requireObject(raw, 'eventStream');
  if (typeof body.fullSnapshotRequired !== 'boolean') throw invalid('invalid_response', '事件响应缺少 fullSnapshotRequired');
  if (!Array.isArray(body.events)) throw invalid('invalid_response', '事件响应缺少 events');
  return {
    incarnation: typeof body.incarnation === 'string' ? body.incarnation : null,
    rev: Number.isSafeInteger(body.rev) && body.rev >= 0 ? body.rev : null,
    fromRev: Number.isSafeInteger(body.fromRev) ? body.fromRev : null,
    toRev: Number.isSafeInteger(body.toRev) ? body.toRev : null,
    events: body.events.map((event) => mapEvent(event)).filter(Boolean),
    nextCursor: body.nextCursor === null || body.nextCursor === undefined ? null : String(body.nextCursor),
    hasMore: asBool(body.hasMore),
    truncated: asBool(body.truncated),
    omittedCount: asNonNegativeInt(body.omittedCount, 0),
    fullSnapshotRequired: body.fullSnapshotRequired,
    snapshotCursor: body.snapshotCursor === null || body.snapshotCursor === undefined ? null : String(body.snapshotCursor)
  };
}

export const UI_DTO = Object.freeze({
  mapTaskCard,
  normalizeSnapshot,
  mapLegacySummary,
  mapLegacyList,
  normalizeEventsPage,
  mapAttachmentItem,
  mapAttachmentPage,
  mapCommentsPage,
  normalizeContentRead,
  normalizeDetail,
  normalizeDiscussionRead,
  normalizeEventStream
});
