export function digest(overrides = {}) {
  return {
    parentId: null,
    childrenCount: 0,
    openChildrenCount: 0,
    descendantCount: 0,
    openDescendantCount: 0,
    unownedOpenCount: 0,
    blockedCount: 0,
    topChildren: [],
    hasMoreChildren: false,
    ...overrides
  };
}

export function card(id = 'm1', overrides = {}) {
  const { treeDigest = {}, descPreview = {}, latestEvent = undefined, ...rest } = overrides;
  return {
    id,
    title: `任务 ${id}`,
    titleTruncated: false,
    descPreview: { text: `摘要 ${id}`, truncated: false, ...descPreview },
    status: 'todo',
    kind: 'impl',
    weight: 3,
    flow: 'imp',
    stage: 'development',
    assignTo: null,
    agent: null,
    attachmentsCount: 0,
    blocked: false,
    waitFor: [],
    latestEvent: latestEvent === undefined ? { eventId: `ev-${id}`, type: 'task.created', at: '2026-12-25T00:00:00.000Z', by: 'leader', summary: 'task.created', preview: 'created', truncated: false } : latestEvent,
    updatedAt: '2026-12-25T00:00:00.000Z',
    treeDigest: digest(treeDigest),
    ...rest
  };
}

export function snapshotBody({ incarnation = 'inc-1', rev = 5, cards = [card()], truncated = false, omittedCount = 0, discussion = {}, focus = {}, treeDigest = {}, board = {} } = {}) {
  const visible = cards.filter((item) => item.status !== 'archived');
  const roots = cards.filter((item) => !item.treeDigest?.parentId).map((item) => item.id);
  return {
    incarnation,
    rev,
    cursor: String(rev),
    snapshot: {
      board: { teamId: 'team-1', treeRev: 7, totalNodes: cards.length, visibleNodes: visible.length, rootCount: roots.length, rootTaskIds: roots, ...board },
      taskCards: cards,
      treeDigest: {
        treeRev: 7,
        totalNodes: cards.length,
        visibleNodes: visible.length,
        rootCount: roots.length,
        archivedCount: 0,
        removedCount: 0,
        blockedCount: cards.filter((item) => item.blocked).length,
        unassignedCount: cards.filter((item) => !item.agent && !item.assignTo).length,
        unfinishedCount: cards.filter((item) => item.status !== 'completed').length,
        completedCount: cards.filter((item) => item.status === 'completed').length,
        maxDepth: 1,
        byStatus: { todo: cards.filter((item) => item.status === 'todo').length, inprocess: cards.filter((item) => item.status === 'inprocess').length, completed: cards.filter((item) => item.status === 'completed').length },
        byKind: { impl: cards.length },
        byStage: { development: cards.length },
        digestHash: 'hash',
        ...treeDigest
      },
      focus: {
        totalVisible: visible.length,
        readyCount: cards.filter((item) => !item.blocked && item.status === 'todo').length,
        inProcessCount: cards.filter((item) => item.status === 'inprocess').length,
        blockedCount: cards.filter((item) => item.blocked).length,
        waitingCount: cards.filter((item) => item.blocked).length,
        todoCount: cards.filter((item) => item.status === 'todo').length,
        completedCount: cards.filter((item) => item.status === 'completed').length,
        unassignedCount: cards.filter((item) => !item.agent && !item.assignTo).length,
        delayedCount: 0,
        readyTaskIds: cards.filter((item) => !item.blocked && item.status === 'todo').map((item) => item.id),
        blockedTaskIds: cards.filter((item) => item.blocked).map((item) => item.id),
        inProcessTaskIds: cards.filter((item) => item.status === 'inprocess').map((item) => item.id),
        ...focus
      },
      discussion: {
        available: true,
        hasActiveRound: false,
        round: 0,
        revision: 0,
        status: null,
        mode: null,
        totalCount: 0,
        pendingCount: 0,
        awaitingLeaderCount: 0,
        updatedAtMs: null,
        ...discussion
      }
    },
    truncated,
    omittedCount
  };
}

export function longPollBody({ incarnation = 'inc-1', rev = 5, fromRev = rev, toRev = rev, events = [], nextCursor = undefined, hasMore = false, truncated = false, omittedCount = 0, fullSnapshotRequired = false, snapshotCursor = null } = {}) {
  return {
    incarnation,
    rev,
    fromRev,
    toRev,
    events,
    nextCursor: nextCursor === undefined ? (events.length > 0 ? String(toRev) : String(rev)) : nextCursor,
    hasMore,
    truncated,
    omittedCount,
    fullSnapshotRequired,
    snapshotCursor
  };
}

export function eventPreview(id = 'ev1', overrides = {}) {
  return { eventId: id, type: 'task.changed', at: '2026-12-25T00:01:00.000Z', by: 'leader', summary: 'task.changed', preview: '更新了任务', taskId: 'm1', panelVisible: true, truncated: false, ...overrides };
}

export function attachmentItem(id = 'att-1', overrides = {}) {
  return {
    id,
    attachmentId: id,
    taskId: 'm1',
    version: 1,
    status: 'ready',
    name: `${id}.txt`,
    mime: 'text/plain',
    size: 12,
    sha256: 'a'.repeat(64),
    tagIds: ['tag-1'],
    tags: [{ tagId: 'tag-1', label: '规格' }],
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    ...overrides
  };
}

export function commentItem(id = 'c1', overrides = {}) {
  return { id, author: 'leader', text: `评论 ${id}`, preview: `评论 ${id}`, ref: null, createdAt: '2026-12-25T00:00:00.000Z', updatedAt: null, ...overrides };
}

export function detailBody({ id = 'm1', attachments = { items: [attachmentItem()], nextCursor: null, hasMore: false, truncated: false }, comments = { items: [commentItem()], nextCursor: null, hasMore: false, truncated: false }, children = [], refs = [], reviews = [], detail = '详情正文', core = {}, ...rest } = {}) {
  return {
    core: {
      id,
      title: `任务 ${id}`,
      titleTruncated: false,
      descPreview: { text: `摘要 ${id}`, truncated: false },
      status: 'todo',
      kind: 'impl',
      weight: 3,
      flow: 'imp',
      stage: 'development',
      agent: null,
      assignTo: null,
      blocked: false,
      waitFor: [],
      blockReason: null,
      createdAt: null,
      updatedAt: '2026-12-25T00:00:00.000Z',
      done: null,
      removed: false,
      rev: 9,
      ...core
    },
    sections: ['core', 'detail', 'comments', 'attachments', 'children', 'refs', 'reviews'],
    detail,
    comments,
    attachments,
    children,
    refs,
    reviews,
    ...rest
  };
}

export function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function waitFor(predicate, { timeoutMs = 1500, intervalMs = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      let value;
      try {
        value = predicate();
      } catch (error) {
        reject(error);
        return;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('waitFor timeout'));
        return;
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
}
