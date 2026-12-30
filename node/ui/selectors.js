const ACTIVITY_IDS = ['todo', 'inprocess', 'blocked'];

export function isActiveCard(card) {
  return card.status !== 'completed' || card.blocked === true;
}

export function activityMatches(card, id) {
  if (id === 'blocked') return card.blocked === true;
  if (id === 'todo') return card.role === 'work' && card.status === 'todo';
  if (id === 'inprocess') return card.role === 'work' && card.status === 'inprocess';
  return false;
}

export function focusMatches(card, filter, focus = null) {
  if (!filter) return true;
  if (filter === 'ready') return focus?.readyTaskIds?.includes(card.id) || (!card.blocked && card.status === 'todo');
  if (filter === 'blocked') return focus?.blockedTaskIds?.includes(card.id) || card.blocked === true;
  if (filter === 'inprocess') return focus?.inProcessTaskIds?.includes(card.id) || card.status === 'inprocess';
  if (filter === 'unassigned') return !card.agent && !card.assignTo;
  return true;
}

export function cardMatchesView(card, view, focus = null) {
  const filter = view?.filter ?? 'active';
  if (filter === 'completed') return card.status === 'completed' && card.role === 'work';
  if (filter === 'all') return true;
  if (!isActiveCard(card)) return false;
  if (view?.focusFilter) return focusMatches(card, view.focusFilter, focus);
  const selected = ACTIVITY_IDS.filter((id) => Array.isArray(view?.activityFilters) && view.activityFilters.includes(id));
  if (selected.length === 0) return true;
  return selected.some((id) => activityMatches(card, id));
}

function effectiveTimeOf(card) {
  const latest = card.latestEvent?.at;
  const value = latest ?? card.updatedAt ?? card.updateTime;
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : 0;
}

export function selectBoardRows(cards, { view, focus = null, byId = null } = {}) {
  const list = Array.isArray(cards) ? cards : [];
  const map = new Map(list.map((card) => [card.id, card]));
  const lookup = byId instanceof Map ? byId : map;
  const matched = list.filter((card) => cardMatchesView(card, view, focus));
  const keep = new Set(matched.map((card) => card.id));
  for (const card of matched) {
    let parentId = card.parentId;
    const guard = new Set();
    while (parentId && !guard.has(parentId)) {
      guard.add(parentId);
      const parent = lookup.get(parentId);
      if (!parent) break;
      keep.add(parentId);
      parentId = parent.parentId;
    }
  }
  const keptCards = list.filter((card) => keep.has(card.id));
  const children = new Map();
  const roots = [];
  const loadedChildrenCount = new Map();
  for (const card of keptCards) {
    const parentId = card.parentId;
    if (parentId && keep.has(parentId) && map.has(parentId)) {
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId).push(card);
    } else roots.push(card);
  }
  for (const card of list) {
    if (card.parentId && map.has(card.parentId)) loadedChildrenCount.set(card.parentId, (loadedChildrenCount.get(card.parentId) ?? 0) + 1);
  }
  if (view?.filter === 'completed') {
    roots.sort((a, b) => effectiveTimeOf(b) - effectiveTimeOf(a) || String(b.id).localeCompare(String(a.id)));
    for (const kids of children.values()) kids.sort((a, b) => effectiveTimeOf(b) - effectiveTimeOf(a) || String(b.id).localeCompare(String(a.id)));
  }
  const collapsed = view?.collapsed instanceof Set ? view.collapsed : new Set();
  const treeMode = view?.mode === 'tree';
  const rows = [];
  const visit = (card, depth) => {
    const kids = children.get(card.id) ?? [];
    const isCollapsed = treeMode && collapsed.has(card.id);
    rows.push({
      card,
      id: card.id,
      depth,
      hasLoadedChildren: kids.length > 0,
      loadedChildrenCount: kids.length,
      childrenUnloaded: Math.max(0, card.treeDigest.childrenCount - (loadedChildrenCount.get(card.id) ?? 0)),
      collapsed: isCollapsed,
      active: isActiveCard(card),
      matched: matched.some((item) => item.id === card.id)
    });
    if (isCollapsed) return;
    for (const child of kids) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  return { rows, matchedCount: matched.length, keptCount: rows.length };
}

export function selectEventItems(state) {
  const seen = new Set();
  const items = [];
  for (const event of [...(state.events ?? []), ...(state.eventPage?.items ?? [])]) {
    if (!event || seen.has(event.eventId)) continue;
    seen.add(event.eventId);
    items.push(event);
  }
  const types = Array.isArray(state.ui?.eventTypes) ? state.ui.eventTypes : [];
  return types.length ? items.filter((event) => types.includes(event.type)) : items;
}

export function selectDetailCounts(state) {
  const card = state.selectedTaskId ? state.snapshot?.byId?.get(state.selectedTaskId) : null;
  const detailCount = state.detail.data?.core?.attachmentsCount;
  const attachmentCount = card ? card.attachmentsCount : (Number.isSafeInteger(detailCount) && detailCount >= 0 ? detailCount : null);
  const page = state.detail.data?.attachments;
  return {
    attachmentsCount: attachmentCount,
    loadedAttachments: page?.items?.length ?? 0,
    attachmentsHasMore: page?.hasMore === true,
    attachmentsTruncated: page?.truncated === true,
    commentsLoaded: state.detail.data?.comments?.items?.length ?? 0,
    commentsHasMore: state.detail.data?.comments?.hasMore === true
  };
}

export const UI_SELECTORS = Object.freeze({
  isActiveCard,
  activityMatches,
  focusMatches,
  cardMatchesView,
  selectBoardRows,
  selectEventItems,
  selectDetailCounts
});
