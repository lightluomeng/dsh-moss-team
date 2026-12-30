import { toUiError, isAbortError, uiError } from './errors.js';
import {
  normalizeSnapshot,
  normalizeEventStream,
  normalizeDetail,
  normalizeEventsPage,
  normalizeContentRead,
  normalizeDiscussionRead,
  mapAttachmentPage,
  mapCommentsPage
} from './dto.js';
import { buildToolAction, canonicalPayload, normalizeTagInput } from './actions.js';

const DEFAULT_SECTIONS = ['core', 'detail', 'comments', 'attachments', 'children', 'refs', 'reviews'];
const VALID_FILTERS = new Set(['active', 'completed', 'all']);
const VALID_ACTIVITY = new Set(['todo', 'inprocess', 'blocked']);
const VALID_FOCUS = new Set([null, 'ready', 'blocked', 'inprocess', 'unassigned']);

const emptyDetail = () => ({
  phase: 'closed',
  taskId: null,
  data: null,
  error: null,
  sectionErrors: {},
  loading: {},
  content: {},
  upload: { busy: false, error: null }
});

const initialState = (capabilities) => ({
  phase: 'idle',
  connection: 'idle',
  refreshing: false,
  resyncReason: null,
  incarnation: null,
  cursor: null,
  rev: null,
  snapshot: null,
  softError: null,
  error: null,
  lastError: null,
  retry: { attempt: 0, nextRetryAtMs: null },
  events: [],
  action: { pending: null, failed: null, receipt: null, error: null, awaitingSync: false, awaitingSyncSince: null },
  view: { filter: 'active', activityFilters: [], mode: 'flat', collapsed: new Set(), focusFilter: null },
  ui: { activityMenuOpen: false, panelView: 'board', expanded: {}, containerWidth: 1024, discussionOpen: false, eventTypes: [] },
  selectedTaskId: null,
  drawerOpen: false,
  detail: emptyDetail(),
  discussion: { phase: 'closed', data: null, error: null, round: null, includeArchived: false },
  listPage: { active: false, items: [], total: null, nextCursor: null, hasMore: false, omittedCount: 0, loading: false, error: null },
  eventPage: { items: [], nextCursor: null, hasMore: false, loading: false, error: null, loaded: false },
  drafts: { comment: '', attachmentTags: '' },
  dialog: null,
  capabilities
});

const DIALOGS = Object.freeze({
  create: {
    title: '新建任务',
    fields: [
      { name: 'title', label: '标题', type: 'text', required: true },
      { name: 'kind', label: '类型', type: 'select', options: [['impl', '实现'], ['analysis', '分析'], ['report', '汇报'], ['scenario', '场景'], ['module', '模块']], value: 'impl' },
      { name: 'weight', label: '权重', type: 'number', value: '3', required: true },
      { name: 'parentId', label: '父任务', type: 'text' },
      { name: 'brief', label: '简述', type: 'text' },
      { name: 'agent', label: '负责人', type: 'text' }
    ]
  },
  edit: {
    title: '编辑任务',
    fields: [
      { name: 'field', label: '字段', type: 'select', options: [['title', '标题'], ['brief', '简述'], ['detail', '详情'], ['agent', '负责人'], ['weight', '权重'], ['outcome', '结果']], value: 'title' },
      { name: 'value', label: '新值', type: 'textarea' },
      { name: 'reason', label: '原因', type: 'text' }
    ]
  },
  start: { title: '开始任务', fields: [{ name: 'reason', label: '说明', type: 'text' }] },
  progress: {
    title: '更新进度',
    fields: [
      { name: 'reason', label: '进度说明', type: 'textarea', required: true },
      { name: 'append', label: '追加到已有进度', type: 'checkbox', value: false }
    ]
  },
  block: {
    title: '标记受阻',
    fields: [
      { name: 'reason', label: '受阻原因', type: 'textarea', required: true },
      { name: 'waitFor', label: '等待对象', type: 'select', options: [['leader', 'leader'], ['user', 'user'], ['member', 'member']], value: 'leader' }
    ]
  },
  unblock: { title: '解除阻塞', fields: [{ name: 'reason', label: '解除说明', type: 'textarea', required: true }] },
  submit: {
    title: '提交任务',
    fields: [
      { name: 'comment', label: '交活说明', type: 'textarea' },
      { name: 'coverageNote', label: '容器覆盖说明', type: 'textarea' }
    ]
  },
  accept: { title: '验收', fields: [{ name: 'comment', label: '验收说明', type: 'textarea' }] },
  reopen: { title: '打回重做', fields: [{ name: 'reason', label: '打回原因', type: 'textarea', required: true }] },
  arrange: {
    title: '委派任务',
    fields: [
      { name: 'agent', label: '负责人', type: 'text', required: true },
      { name: 'reason', label: '说明', type: 'text' }
    ]
  },
  delay: {
    title: '延迟执行',
    fields: [
      { name: 'until', label: '到期时间（ISO，留空清除）', type: 'text' }
    ]
  },
  move: {
    title: '调整顺序',
    fields: [
      { name: 'beforeId', label: '移到此前', type: 'text' },
      { name: 'afterId', label: '移到此后', type: 'text' }
    ]
  },
  remove: {
    title: '删除任务',
    requiresConfirm: true,
    confirmText: '确认删除此任务？删除后保留历史，叶子任务方可删除。',
    fields: [{ name: 'reason', label: '删除原因', type: 'text' }]
  },
  archive: {
    title: '归档任务',
    requiresConfirm: true,
    confirmText: '确认归档此任务？归档后从活动列表移出。',
    fields: [{ name: 'reason', label: '归档原因', type: 'textarea', required: true }]
  }
});

function stableRandomId(prefix) {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return `${prefix}-${globalThis.crypto.randomUUID()}`;
  } catch {}
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function normalizeValue(error) {
  if (error instanceof TypeError && !error.code) return toUiError({ code: 'network_error', retryable: true, cause: error });
  return toUiError(error);
}

export function createTaskPanelController({
  events,
  tools = null,
  attachments = null,
  waitMs = 25000,
  limit = 64,
  retryBaseMs = 250,
  retryMaxMs = 10000,
  jitterRatio = 0,
  random = Math.random,
  now = () => Date.now(),
  maxEvents = 200,
  autoRefreshOnWrite = true
} = {}) {
  if (!events || typeof events.snapshot !== 'function' || typeof events.longPoll !== 'function') throw uiError('invalid_params', '缺少事件客户端', { retryable: false });
  const state = initialState({ tools: Boolean(tools), attachments: Boolean(attachments && typeof attachments.upload === 'function') });
  const listeners = new Set();
  let started = false;
  let runToken = 0;
  let runAbort = null;
  let readyResolve = null;
  let detailToken = 0;
  let detailAbort = null;
  let discussionToken = 0;
  let discussionAbort = null;
  let pageAbort = null;
  let actionController = null;
  let disposed = false;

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
  const update = (patch) => {
    Object.assign(state, patch);
    emit();
  };
  const updateDetail = (patch) => {
    state.detail = { ...state.detail, ...patch };
    emit();
  };
  const actionReceipt = (tool, intent, commandId, result, extra = {}) => ({
    tool,
    intent,
    commandId,
    result: result && typeof result === 'object' ? result : {},
    atMs: now(),
    ...extra
  });

  const retryDelay = (error, attempt) => {
    if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs !== null) return Math.max(0, error.retryAfterMs);
    const base = error.code === 'waiter_limit_exceeded' ? Math.max(1000, retryBaseMs) : retryBaseMs;
    const calculated = Math.min(retryMaxMs, base * (2 ** Math.min(attempt, 12)));
    const jitter = jitterRatio > 0 ? Math.floor(calculated * jitterRatio * random()) : 0;
    return Math.max(0, Math.min(retryMaxMs, calculated + jitter));
  };

  const sleepAbort = (ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer = null;
    const finish = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    };
    const onAbort = () => finish();
    timer = setTimeout(finish, Math.max(0, ms));
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });

  const abortController = (controller) => {
    try {
      controller?.abort();
    } catch {}
  };

  const ancestorsOf = (id, byId) => {
    const result = [];
    const visited = new Set();
    let current = id;
    while (current && !visited.has(current)) {
      visited.add(current);
      const card = byId.get(current);
      if (!card || !card.parentId) break;
      result.push(card.parentId);
      current = card.parentId;
    }
    return result;
  };

  const expandAncestors = () => {
    const snapshot = state.snapshot;
    if (!snapshot) return;
    const filter = state.view.filter;
    const matches = (card) => {
      const active = card.status !== 'completed' || card.block;
      if (filter === 'active') {
        if (!active) return false;
        if (state.view.focusFilter) return focusMatches(card, state.view.focusFilter);
        if (state.view.activityFilters.length === 0) return true;
        return state.view.activityFilters.some((id) => activityMatches(card, id));
      }
      if (filter === 'completed') return card.status === 'completed' && card.role === 'work';
      return true;
    };
    const keep = new Set(state.view.collapsed);
    for (const card of snapshot.cards) {
      if (!matches(card)) continue;
      for (const ancestor of ancestorsOf(card.id, snapshot.byId)) keep.delete(ancestor);
    }
    state.view.collapsed = keep;
  };

  const activityMatches = (card, id) => {
    if (id === 'blocked') return card.blocked;
    if (id === 'todo') return card.role === 'work' && card.status === 'todo';
    if (id === 'inprocess') return card.role === 'work' && card.status === 'inprocess';
    return false;
  };

  const focusMatches = (card, filter) => {
    const focus = state.snapshot?.focus;
    if (!focus) return true;
    if (filter === 'ready') return focus.readyTaskIds.includes(card.id) || (!card.blocked && card.status === 'todo');
    if (filter === 'blocked') return focus.blockedTaskIds.includes(card.id) || card.blocked;
    if (filter === 'inprocess') return focus.inProcessTaskIds.includes(card.id) || card.status === 'inprocess';
    if (filter === 'unassigned') return !card.agent && !card.assignTo;
    return true;
  };

  const applySnapshot = (snapshot, { initial = false } = {}) => {
    const previousIncarnation = state.incarnation;
    const changedGeneration = previousIncarnation !== null && previousIncarnation !== snapshot.incarnation;
    state.snapshot = snapshot;
    state.phase = 'ready';
    state.connection = 'live';
    state.refreshing = false;
    state.resyncReason = null;
    state.incarnation = snapshot.incarnation;
    state.cursor = snapshot.cursor;
    state.rev = snapshot.rev;
    state.softError = null;
    state.error = null;
    state.lastError = null;
    state.retry = { attempt: 0, nextRetryAtMs: null };
    if (state.action.awaitingSync && state.action.awaitingSyncSince && state.action.awaitingSyncSince.incarnation === snapshot.incarnation
      && (snapshot.rev > state.action.awaitingSyncSince.rev || snapshot.cursor !== state.action.awaitingSyncSince.cursor)) {
      state.action = { ...state.action, awaitingSync: false, awaitingSyncSince: null };
    }
    state.listPage = { active: false, items: [], total: null, nextCursor: null, hasMore: false, omittedCount: 0, loading: false, error: null };
    if (changedGeneration) {
      state.events = [];
      state.eventPage = { ...state.eventPage, items: [], nextCursor: null, hasMore: false, error: null, loaded: false };
      state.action = { ...state.action, awaitingSync: false, awaitingSyncSince: null };
      if (state.drawerOpen && state.selectedTaskId && tools) void loadDetail(state.selectedTaskId, { silent: true });
    }
    if (changedGeneration || initial) {
      state.view.collapsed = new Set();
    }
    if (state.detail.phase === 'ready' && state.detail.taskId === state.selectedTaskId) {
      const card = snapshot.byId.get(state.selectedTaskId);
      if (card && state.detail.data?.core) {
        state.detail = {
          ...state.detail,
          data: { ...state.detail.data, core: { ...state.detail.data.core, attachmentsCount: card.attachmentsCount } }
        };
      }
      if (!changedGeneration && state.drawerOpen && tools) void loadDetail(state.selectedTaskId, { silent: true });
    } else if (state.drawerOpen && state.selectedTaskId && tools && !changedGeneration && !initial) {
      void loadDetail(state.selectedTaskId, { silent: state.detail.phase === 'ready' });
    }
    emit();
  };

  const appendLiveEvents = (incoming) => {
    const seen = new Set();
    const merged = [];
    for (const event of [...incoming].reverse()) {
      if (seen.has(event.eventId)) continue;
      seen.add(event.eventId);
      merged.push(event);
    }
    for (const event of state.events) {
      if (seen.has(event.eventId)) continue;
      seen.add(event.eventId);
      merged.push(event);
    }
    state.events = merged.slice(0, maxEvents);
    if (state.eventPage.loaded || state.eventPage.items.length > 0) {
      const pageSeen = new Set(state.eventPage.items.map((event) => event.eventId));
      const additions = state.events.filter((event) => !pageSeen.has(event.eventId));
      if (additions.length > 0) state.eventPage = { ...state.eventPage, items: [...additions, ...state.eventPage.items].slice(0, maxEvents) };
    }
  };

  const applyDelta = (stream) => {
    appendLiveEvents(stream.events);
    state.incarnation = stream.incarnation ?? state.incarnation;
    state.cursor = stream.nextCursor;
    state.rev = stream.rev;
    state.connection = 'live';
    state.lastError = null;
    state.retry = { attempt: 0, nextRetryAtMs: null };
    state.action = { ...state.action, awaitingSync: false };
    state.action = { ...state.action, awaitingSyncSince: null };
    emit();
  };

  const fetchSnapshotWithRetry = async (reason, signal, token, initialEmpty) => {
    let attempt = 0;
    while (!signal.aborted && token === runToken) {
      const hasData = Boolean(state.snapshot);
      state.connection = hasData ? 'resyncing' : 'connecting';
      state.resyncReason = reason;
      state.refreshing = true;
      if (!hasData) state.phase = 'loading';
      emit();
      try {
        const raw = await events.snapshot({ signal });
        if (signal.aborted || token !== runToken) return false;
        const snapshot = normalizeSnapshot(raw);
        applySnapshot(snapshot, { initial: initialEmpty });
        return true;
      } catch (error) {
        if (signal.aborted || token !== runToken) return false;
        if (isAbortError(error)) return false;
        const normalized = normalizeValue(error);
        state.lastError = normalized;
        state.refreshing = false;
        if (!state.snapshot) {
          state.phase = 'error';
          state.error = normalized;
        } else {
          state.softError = normalized;
        }
        state.connection = normalized.retryable ? 'retrying' : 'error';
        if (!normalized.retryable) {
          state.retry = { attempt, nextRetryAtMs: null };
          emit();
          return false;
        }
        const delay = retryDelay(normalized, attempt);
        attempt += 1;
        state.retry = { attempt, nextRetryAtMs: now() + delay };
        emit();
        await sleepAbort(delay, signal);
      }
    }
    return false;
  };

  const runLoop = async (token, signal, initialReason, ready) => {
    let reason = initialReason;
    let settled = false;
    const settle = (ok) => {
      if (settled) return;
      settled = true;
      ready?.(ok);
    };
    try {
      while (!signal.aborted && token === runToken) {
        const firstEmpty = !state.snapshot;
        const ok = await fetchSnapshotWithRetry(reason, signal, token, firstEmpty);
        if (!ok || signal.aborted || token !== runToken) {
          settle(false);
          return;
        }
        settle(true);
        let lpAttempt = 0;
        let resyncReason = null;
        while (!signal.aborted && token === runToken) {
          if (!state.incarnation || state.cursor === null) {
            resyncReason = 'snapshot_required';
            break;
          }
          try {
            const raw = await events.longPoll({
              sinceRev: state.cursor,
              incarnation: state.incarnation,
              waitMs,
              limit,
              signal
            });
            if (signal.aborted || token !== runToken) return;
            const stream = normalizeEventStream(raw);
            if (stream.fullSnapshotRequired) {
              resyncReason = stream.truncated || stream.hasMore || stream.events.length > 0 ? 'slow_consumer' : 'snapshot_required';
              state.connection = 'resyncing';
              state.resyncReason = resyncReason;
              state.refreshing = true;
              emit();
              break;
            }
            if (!stream.incarnation || stream.incarnation !== state.incarnation || stream.rev === null) {
              resyncReason = 'incarnation_changed';
              state.connection = 'resyncing';
              state.resyncReason = resyncReason;
              emit();
              break;
            }
            if (stream.events.length > 0) {
              if (!stream.nextCursor) {
                resyncReason = 'snapshot_required';
                state.connection = 'resyncing';
                state.resyncReason = resyncReason;
                emit();
                break;
              }
              applyDelta(stream);
              resyncReason = 'delta';
              state.connection = 'resyncing';
              state.resyncReason = resyncReason;
              state.refreshing = true;
              emit();
              break;
            }
            if (stream.nextCursor !== null && stream.nextCursor !== state.cursor) {
              resyncReason = 'snapshot_required';
              state.connection = 'resyncing';
              state.resyncReason = resyncReason;
              emit();
              break;
            }
            if (stream.rev !== state.rev) {
              resyncReason = 'snapshot_required';
              state.connection = 'resyncing';
              state.resyncReason = resyncReason;
              emit();
              break;
            }
            lpAttempt = 0;
            state.connection = 'live';
            state.lastError = null;
            state.retry = { attempt: 0, nextRetryAtMs: null };
            emit();
          } catch (error) {
            if (signal.aborted || token !== runToken) return;
            if (isAbortError(error)) continue;
            const normalized = normalizeValue(error);
            state.lastError = normalized;
            state.connection = normalized.retryable ? 'retrying' : 'error';
            if (!normalized.retryable) {
              state.retry = { attempt: lpAttempt, nextRetryAtMs: null };
              emit();
              return;
            }
            const delay = retryDelay(normalized, lpAttempt);
            lpAttempt += 1;
            state.retry = { attempt: lpAttempt, nextRetryAtMs: now() + delay };
            emit();
            await sleepAbort(delay, signal);
          }
        }
        if (resyncReason === null) return;
        reason = resyncReason;
      }
    } catch (error) {
      if (signal.aborted || token !== runToken) return;
      const normalized = normalizeValue(error);
      state.lastError = normalized;
      state.refreshing = false;
      state.connection = normalized.retryable ? 'retrying' : 'error';
      if (!state.snapshot) {
        state.phase = 'error';
        state.error = normalized;
      } else {
        state.softError = normalized;
      }
      emit();
      settle(false);
    } finally {
      settle(false);
    }
  };

  const launch = (reason) => {
    if (disposed) return Promise.resolve(false);
    abortController(runAbort);
    runToken += 1;
    const token = runToken;
    runAbort = new AbortController();
    state.refreshing = true;
    if (!state.snapshot && state.phase !== 'error') state.phase = 'loading';
    emit();
    return new Promise((resolve) => {
      readyResolve = resolve;
      void runLoop(token, runAbort.signal, reason, (ok) => {
        if (readyResolve === resolve) readyResolve = null;
        resolve(ok);
      });
    });
  };

  const start = () => {
    if (started) return Promise.resolve(state.phase === 'ready');
    if (disposed) return Promise.resolve(false);
    started = true;
    return launch('initial');
  };
  const stop = () => {
    started = false;
    runToken += 1;
    abortController(runAbort);
    runAbort = null;
    state.refreshing = false;
    state.connection = 'stopped';
    emit();
  };
  const dispose = () => {
    disposed = true;
    stop();
    abortController(detailAbort);
    abortController(discussionAbort);
    abortController(pageAbort);
    abortController(actionController);
    listeners.clear();
  };
  const refresh = async () => {
    if (disposed) return false;
    started = true;
    return launch(state.snapshot ? 'manual_refresh' : 'initial');
  };

  const setFilter = (filter) => {
    if (!VALID_FILTERS.has(filter)) return;
    state.view = { ...state.view, filter, focusFilter: null };
    expandAncestors();
    emit();
  };
  const toggleActivityFilter = (id) => {
    if (!VALID_ACTIVITY.has(id)) return;
    const current = new Set(state.view.activityFilters);
    if (current.has(id)) current.delete(id);
    else current.add(id);
    state.view = { ...state.view, filter: 'active', activityFilters: ['todo', 'inprocess', 'blocked'].filter((value) => current.has(value)), focusFilter: null };
    expandAncestors();
    emit();
  };
  const clearActivityFilters = () => {
    state.view = { ...state.view, activityFilters: [], focusFilter: null };
    expandAncestors();
    emit();
  };
  const setFocusFilter = (filter) => {
    if (!VALID_FOCUS.has(filter)) return;
    state.view = { ...state.view, filter: 'active', focusFilter: filter };
    expandAncestors();
    emit();
  };
  const setViewMode = (mode) => {
    if (mode !== 'flat' && mode !== 'tree') return;
    state.view = { ...state.view, mode };
    emit();
  };
  const toggleCollapsed = (id) => {
    if (typeof id !== 'string' || !id) return;
    const next = new Set(state.view.collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    state.view = { ...state.view, collapsed: next };
    emit();
  };
  const setActivityMenuOpen = (open) => {
    state.ui = { ...state.ui, activityMenuOpen: open === true };
    emit();
  };
  const setUiContainerWidth = (width) => {
    const value = Number(width);
    if (!Number.isFinite(value) || value <= 0) return;
    if (state.ui.containerWidth === Math.round(value)) return;
    state.ui = { ...state.ui, containerWidth: Math.round(value) };
    emit();
  };
  const toggleExpanded = (key) => {
    if (typeof key !== 'string' || !key) return;
    state.ui = { ...state.ui, expanded: { ...state.ui.expanded, [key]: !state.ui.expanded[key] } };
    emit();
  };
  const toggleEventType = (type) => {
    if (typeof type !== 'string' || !type) return;
    const current = new Set(state.ui.eventTypes);
    if (current.has(type)) current.delete(type);
    else current.add(type);
    state.ui = { ...state.ui, eventTypes: [...current].sort() };
    emit();
  };
  const clearEventTypes = () => {
    state.ui = { ...state.ui, eventTypes: [] };
    emit();
  };
  const updateDraft = (name, value) => {
    if (name !== 'comment' && name !== 'attachmentTags') return;
    state.drafts = { ...state.drafts, [name]: typeof value === 'string' ? value : String(value ?? '') };
    emit();
  };

  const loadDetail = async (taskId, { silent = false } = {}) => {
    if (typeof taskId !== 'string' || !taskId) return false;
    if (!tools || typeof tools.call !== 'function') {
      detailToken += 1;
      abortController(detailAbort);
      state.detail = { ...emptyDetail(), phase: 'error', taskId, error: uiError('tool_gateway_unavailable', undefined, { retryable: true }) };
      state.selectedTaskId = taskId;
      state.drawerOpen = true;
      emit();
      return false;
    }
    detailToken += 1;
    const token = detailToken;
    abortController(detailAbort);
    detailAbort = new AbortController();
    const sameTask = state.detail.taskId === taskId && state.detail.data;
    const previous = sameTask ? state.detail : null;
    state.selectedTaskId = taskId;
    state.drawerOpen = true;
    if (!silent || !previous) {
      state.detail = { ...emptyDetail(), phase: 'loading', taskId };
      emit();
    }
    try {
      const raw = await tools.call('dmt_detail', { taskId, sections: DEFAULT_SECTIONS, limit: 20 }, { signal: detailAbort.signal });
      if (token !== detailToken) return false;
      const data = normalizeDetail(raw);
      const card = state.snapshot?.byId.get(taskId);
      if (card) data.core.attachmentsCount = card.attachmentsCount;
      const preserved = previous ? {
        content: previous.content,
        sectionErrors: {},
        loading: previous.loading
      } : { content: {}, sectionErrors: {}, loading: {} };
      state.detail = { ...emptyDetail(), phase: 'ready', taskId, data, ...preserved };
      emit();
      return true;
    } catch (error) {
      if (token !== detailToken || isAbortError(error)) return false;
      const normalized = normalizeValue(error);
      if (previous) {
        state.detail = { ...previous, taskId, error: normalized, sectionErrors: { ...previous.sectionErrors } };
        emit();
      } else {
        state.detail = { ...emptyDetail(), phase: 'error', taskId, error: normalized };
        emit();
      }
      return false;
    }
  };

  const openTask = async (taskId) => {
    if (typeof taskId !== 'string' || !taskId) return false;
    state.drafts = { ...state.drafts, comment: '' };
    state.selectedTaskId = taskId;
    state.drawerOpen = true;
    emit();
    return loadDetail(taskId);
  };
  const closeDrawer = () => {
    detailToken += 1;
    abortController(detailAbort);
    state.drawerOpen = false;
    state.selectedTaskId = null;
    state.detail = emptyDetail();
    state.dialog = null;
    state.drafts = { ...state.drafts, comment: '' };
    emit();
  };
  const retryDetail = () => state.selectedTaskId ? loadDetail(state.selectedTaskId) : Promise.resolve(false);

  const appendUnique = (existing, incoming, key = 'id') => {
    const seen = new Set(existing.map((item) => item[key]));
    const merged = [...existing];
    for (const item of incoming) {
      if (seen.has(item[key])) continue;
      seen.add(item[key]);
      merged.push(item);
    }
    return merged;
  };

  const loadMoreComments = async () => {
    if (!tools || state.detail.phase !== 'ready' || !state.detail.data?.comments) return false;
    const page = state.detail.data.comments;
    if (!page.hasMore || !page.nextCursor || state.detail.loading.comments) return false;
    const token = detailToken;
    const taskId = state.detail.taskId;
    state.detail = { ...state.detail, loading: { ...state.detail.loading, comments: true }, sectionErrors: { ...state.detail.sectionErrors, comments: null } };
    emit();
    try {
      const raw = await tools.call('dmt_detail', { taskId, sections: ['comments'], cursor: page.nextCursor, limit: 20 }, { signal: detailAbort?.signal });
      if (token !== detailToken || state.detail.taskId !== taskId || state.detail.phase !== 'ready' || !state.detail.data?.comments) return false;
      const next = mapCommentsPage(raw?.comments);
      if (next.hasMore && !next.nextCursor) throw uiError('invalid_response', '评论分页游标缺失', { retryable: true });
      state.detail = {
        ...state.detail,
        data: { ...state.detail.data, comments: { ...next, items: appendUnique(page.items, next.items), truncated: next.truncated || next.hasMore } },
        loading: { ...state.detail.loading, comments: false }
      };
      emit();
      return true;
    } catch (error) {
      if (isAbortError(error)) return false;
      if (token !== detailToken || state.detail.taskId !== taskId) return false;
      state.detail = {
        ...state.detail,
        loading: { ...state.detail.loading, comments: false },
        sectionErrors: { ...state.detail.sectionErrors, comments: normalizeValue(error) }
      };
      emit();
      return false;
    }
  };

  const loadMoreAttachments = async () => {
    if (!tools || state.detail.phase !== 'ready' || !state.detail.data?.attachments) return false;
    const page = state.detail.data.attachments;
    if (!page.hasMore || !page.nextCursor || state.detail.loading.attachments) return false;
    const token = detailToken;
    const taskId = state.detail.taskId;
    state.detail = { ...state.detail, loading: { ...state.detail.loading, attachments: true }, sectionErrors: { ...state.detail.sectionErrors, attachments: null } };
    emit();
    try {
      const raw = await tools.call('dmt_detail', { taskId, sections: ['attachments'], cursor: page.nextCursor, limit: 20 }, { signal: detailAbort?.signal });
      if (token !== detailToken || state.detail.taskId !== taskId || state.detail.phase !== 'ready' || !state.detail.data?.attachments) return false;
      const next = mapAttachmentPage(raw?.attachments);
      if (next.hasMore && !next.nextCursor) throw uiError('invalid_response', '附件分页游标缺失', { retryable: true });
      state.detail = {
        ...state.detail,
        data: { ...state.detail.data, attachments: { ...next, items: appendUnique(page.items, next.items), truncated: next.truncated || next.hasMore } },
        loading: { ...state.detail.loading, attachments: false }
      };
      emit();
      return true;
    } catch (error) {
      if (isAbortError(error)) return false;
      if (token !== detailToken || state.detail.taskId !== taskId) return false;
      state.detail = {
        ...state.detail,
        loading: { ...state.detail.loading, attachments: false },
        sectionErrors: { ...state.detail.sectionErrors, attachments: normalizeValue(error) }
      };
      emit();
      return false;
    }
  };

  const contentFor = (id) => state.detail.content[id] ?? { phase: 'idle', text: '', nextOffset: null, truncated: false, error: null, kind: 'text' };
  const loadCommentContent = async (commentId, { full = false } = {}) => {
    if (!tools || state.detail.phase !== 'ready') return false;
    const comment = state.detail.data?.comments?.items?.find((item) => item.id === commentId);
    if (!comment || !comment.ref) return false;
    if (state.detail.content[commentId]?.phase === 'loading') return false;
    const token = detailToken;
    const taskId = state.detail.taskId;
    let current = contentFor(commentId);
    if (current.phase === 'ready' && !current.truncated) return false;
    const startFresh = current.phase === 'error' && current.text === '';
    if (startFresh) current = { phase: 'loading', text: '', nextOffset: null, truncated: false, error: null, kind: 'text' };
    state.detail = { ...state.detail, content: { ...state.detail.content, [commentId]: { ...current, phase: 'loading', error: null } } };
    emit();
    let guard = 0;
    try {
      while (true) {
        guard += 1;
        if (guard > 128) throw uiError('invalid_response', '内容分片过多', { retryable: false });
        const offset = current.nextOffset ?? 0;
        const raw = await tools.call('dmt_content_read', { ref: comment.ref, offset, maxBytes: 65536 }, { signal: detailAbort?.signal });
        if (token !== detailToken || state.detail.taskId !== taskId || state.detail.phase !== 'ready') return false;
        const chunk = normalizeContentRead(raw);
        if (chunk.offset !== offset) throw uiError('invalid_response', '内容分片偏移不匹配', { retryable: true });
        if (chunk.kind === 'binary') {
          current = { phase: 'ready', text: null, nextOffset: null, truncated: false, error: null, kind: 'binary', totalBytes: chunk.totalBytes, mime: chunk.mime, sha256: chunk.sha256 };
          break;
        }
        if (chunk.truncated && (chunk.nextOffset === null || chunk.nextOffset <= offset)) throw uiError('invalid_response', '内容分片缺少后续偏移', { retryable: true });
        current = {
          phase: 'ready',
          text: `${current.text}${chunk.content}`,
          nextOffset: chunk.nextOffset,
          truncated: chunk.truncated,
          error: null,
          kind: 'text',
          totalBytes: chunk.totalBytes,
          mime: chunk.mime,
          sha256: chunk.sha256
        };
        if (!full || !chunk.truncated) break;
      }
      state.detail = { ...state.detail, content: { ...state.detail.content, [commentId]: current } };
      emit();
      return true;
    } catch (error) {
      if (isAbortError(error)) return false;
      if (token !== detailToken || state.detail.taskId !== taskId) return false;
      const next = { ...current, phase: current.text ? 'ready' : 'error', error: normalizeValue(error) };
      state.detail = { ...state.detail, content: { ...state.detail.content, [commentId]: next } };
      emit();
      return false;
    }
  };

  const loadFullCommentContent = (commentId) => loadCommentContent(commentId, { full: true });
  const loadContinueCommentContent = (commentId) => loadCommentContent(commentId, { full: false });

  const generateCommandId = () => stableRandomId('ui');
  const performAction = async (intent, payload = {}, { signal = undefined } = {}) => {
    let built;
    try {
      built = buildToolAction(intent, payload);
    } catch (error) {
      const normalized = normalizeValue(error);
      state.action = { ...state.action, error: normalized };
      emit();
      return { ok: false, error: normalized, retryable: normalized.retryable };
    }
    if (state.action.pending?.phase === 'sending') return { ok: false, error: uiError('busy', undefined, { retryable: true }), retryable: true };
    if (!tools || typeof tools.call !== 'function') {
      const unavailable = uiError('tool_gateway_unavailable', undefined, { retryable: true });
      state.action = { ...state.action, error: unavailable };
      emit();
      return { ok: false, error: unavailable, retryable: true };
    }
    const fingerprint = `${intent}:${canonicalPayload(payload)}`;
    const failed = state.action.failed;
    const commandId = failed && failed.intent === intent && failed.fingerprint === fingerprint ? failed.commandId : generateCommandId();
    state.action = {
      ...state.action,
      pending: { intent, commandId, phase: 'sending' },
      error: null
    };
    emit();
    actionController = new AbortController();
    const onCallerAbort = () => abortController(actionController);
    signal?.addEventListener?.('abort', onCallerAbort, { once: true });
    try {
      const result = await tools.call(built.tool, built.args, { signal: actionController.signal, commandId });
      signal?.removeEventListener?.('abort', onCallerAbort);
      const normalizedResult = result && typeof result === 'object' ? result : {};
      state.action = {
        pending: null,
        failed: null,
        receipt: actionReceipt(built.tool, intent, commandId, normalizedResult),
        error: null,
        awaitingSync: true,
        awaitingSyncSince: state.action.awaitingSync ? state.action.awaitingSyncSince : { incarnation: state.incarnation, rev: state.rev, cursor: state.cursor }
      };
      emit();
      if (intent === 'discussionWrite' && state.ui.discussionOpen) void loadDiscussion({ round: state.discussion.round, includeArchived: state.discussion.includeArchived });
      if (autoRefreshOnWrite) {
        queueMicrotask(() => {
          if (!disposed) void refresh();
        });
      }
      return { ok: true, receipt: state.action.receipt, commandId };
    } catch (error) {
      signal?.removeEventListener?.('abort', onCallerAbort);
      const normalized = normalizeValue(error);
      state.action = {
        ...state.action,
        pending: null,
        failed: { intent, payload, fingerprint, commandId, error: normalized },
        error: normalized
      };
      emit();
      return { ok: false, error: normalized, retryable: normalized.retryable, commandId };
    }
  };

  const retryLastAction = () => {
    const failed = state.action.failed;
    if (!failed) return Promise.resolve({ ok: false, error: uiError('invalid_action', '没有可重试的操作', { retryable: false }) });
    return performAction(failed.intent, failed.payload);
  };
  const clearActionError = () => {
    state.action = { ...state.action, error: null, failed: null };
    emit();
  };
  const clearReceipt = () => {
    state.action = { ...state.action, receipt: null };
    emit();
  };

  const openAction = (kind, { taskId = state.selectedTaskId, presets = {} } = {}) => {
    const definition = DIALOGS[kind];
    if (!definition) return false;
    if (kind !== 'create' && (typeof taskId !== 'string' || !taskId)) return false;
    const values = {};
    for (const field of definition.fields) values[field.name] = field.value ?? '';
    if (kind === 'edit') {
      const card = state.snapshot?.byId.get(taskId);
      if (card) {
        if (card.title) values.value = card.title;
        if (card.agent) values.agent = card.agent;
      }
    }
    Object.assign(values, presets);
    state.dialog = {
      kind,
      taskId: kind === 'create' ? null : taskId,
      title: definition.title,
      fields: definition.fields,
      values,
      error: null,
      busy: false,
      requiresConfirm: definition.requiresConfirm === true,
      confirming: false,
      confirmText: definition.confirmText ?? ''
    };
    emit();
    return true;
  };
  const closeDialog = () => {
    if (state.dialog?.busy) return;
    state.dialog = null;
    emit();
  };
  const updateDialogField = (name, value) => {
    if (!state.dialog || state.dialog.busy) return;
    state.dialog = { ...state.dialog, values: { ...state.dialog.values, [name]: value }, error: null, confirming: false };
    emit();
  };
  const dialogPayload = (dialog) => {
    const values = dialog.values;
    const taskId = dialog.taskId;
    switch (dialog.kind) {
      case 'create': {
        const payload = { title: values.title, kind: values.kind, weight: values.weight };
        for (const key of ['parentId', 'brief', 'agent']) if (typeof values[key] === 'string' && values[key].trim()) payload[key] = values[key].trim();
        return payload;
      }
      case 'edit': {
        let value = values.value;
        if (values.field === 'weight') value = typeof value === 'string' && value.trim() ? Number(value) : value;
        return { taskId, field: values.field, value, ...(values.reason ? { reason: values.reason } : {}) };
      }
      case 'start': return { taskId, ...(values.reason ? { reason: values.reason } : {}) };
      case 'progress': return { taskId, field: 'reason', value: values.reason, ...(values.append ? { mode: 'append' } : {}) };
      case 'block': return { taskId, reason: values.reason, waitFor: [values.waitFor] };
      case 'unblock': return { taskId, reason: values.reason };
      case 'submit': {
        const payload = { taskId };
        if (values.comment) payload.comment = values.comment;
        if (values.coverageNote) {
          payload.coverageNote = values.coverageNote;
          payload.confirmCoverage = true;
        }
        return payload;
      }
      case 'accept': return { taskId, ...(values.comment ? { comment: values.comment } : {}) };
      case 'reopen': return { taskId, reason: values.reason };
      case 'arrange': return { taskId, agent: values.agent, ...(values.reason ? { reason: values.reason } : {}) };
      case 'delay': return { taskId, field: 'delayedUntil', value: values.until ?? null };
      case 'move': return { taskId, ...(values.beforeId ? { beforeId: values.beforeId } : {}), ...(!values.beforeId && values.afterId ? { afterId: values.afterId } : {}) };
      case 'remove': return { taskId, ...(values.reason ? { reason: values.reason } : {}), confirmed: dialog.confirming === true };
      case 'archive': return { taskId, reason: values.reason, confirmed: dialog.confirming === true };
      default: return null;
    }
  };
  const submitDialog = async () => {
    const dialog = state.dialog;
    if (!dialog || dialog.busy) return { ok: false, error: uiError('busy', undefined, { retryable: true }) };
    if (dialog.requiresConfirm && !dialog.confirming) {
      state.dialog = { ...dialog, confirming: true, error: null };
      emit();
      return { ok: false, confirmRequired: true };
    }
    const payload = dialogPayload(dialog);
    state.dialog = { ...state.dialog, busy: true, error: null };
    emit();
    const result = await performAction(dialog.kind, payload);
    if (state.dialog) {
      state.dialog = { ...state.dialog, busy: false, error: result.ok ? null : result.error, confirming: result.ok ? false : state.dialog.confirming };
    }
    if (result.ok) {
      state.dialog = null;
      emit();
    } else {
      emit();
    }
    return result;
  };

  const submitComment = async () => {
    const taskId = state.selectedTaskId;
    const text = state.drafts.comment;
    if (!taskId || !text.trim()) return { ok: false, error: uiError('invalid_action', '评论内容不能为空', { retryable: false }) };
    const result = await performAction('comment', { taskId, text });
    if (result.ok) {
      state.drafts = { ...state.drafts, comment: '' };
      emit();
      if (tools) void loadDetail(taskId, { silent: true });
    }
    return result;
  };

  const uploadAttachment = async (file, { tags = undefined } = {}) => {
    const taskId = state.selectedTaskId;
    if (!taskId || !file) return { ok: false, error: uiError('invalid_action', '缺少任务或附件', { retryable: false }) };
    if (!attachments || typeof attachments.upload !== 'function') {
      const error = uiError('attachment_gateway_unavailable', undefined, { retryable: true });
      state.detail = { ...state.detail, upload: { busy: false, error } };
      emit();
      return { ok: false, error };
    }
    if (state.detail.upload.busy) return { ok: false, error: uiError('busy', undefined, { retryable: true }) };
    let parsedTags;
    try {
      parsedTags = normalizeTagInput(tags ?? state.drafts.attachmentTags);
    } catch (error) {
      const normalized = normalizeValue(error);
      state.detail = { ...state.detail, upload: { busy: false, error: normalized } };
      emit();
      return { ok: false, error: normalized };
    }
    state.detail = { ...state.detail, upload: { busy: true, error: null } };
    emit();
    try {
      const result = await attachments.upload({ taskId, file, tags: parsedTags });
      state.detail = { ...state.detail, upload: { busy: false, error: null } };
      state.action = {
        pending: null,
        failed: null,
        receipt: actionReceipt('attachment.upload', 'uploadAttachment', null, result && typeof result === 'object' ? result : {}, { taskId, tags: parsedTags }),
        error: null,
        awaitingSync: true,
        awaitingSyncSince: state.action.awaitingSync ? state.action.awaitingSyncSince : { incarnation: state.incarnation, rev: state.rev, cursor: state.cursor }
      };
      state.drafts = { ...state.drafts, attachmentTags: '' };
      emit();
      if (tools) void loadDetail(taskId, { silent: true });
      return { ok: true, receipt: state.action.receipt };
    } catch (error) {
      const normalized = normalizeValue(error);
      state.detail = { ...state.detail, upload: { busy: false, error: normalized } };
      emit();
      return { ok: false, error: normalized, retryable: normalized.retryable };
    }
  };

  const loadEvents = async ({ reset = false } = {}) => {
    if (!tools || state.eventPage.loading) return false;
    if (!reset && !state.eventPage.hasMore && state.eventPage.loaded) return false;
    if (reset) state.eventPage = { items: [], nextCursor: null, hasMore: false, loading: true, error: null, loaded: false };
    else state.eventPage = { ...state.eventPage, loading: true, error: null };
    state.ui = { ...state.ui, panelView: 'events' };
    emit();
    try {
      const args = { limit: 50 };
      if (!reset && state.eventPage.nextCursor) args.cursor = state.eventPage.nextCursor;
      const raw = await tools.call('dmt_events', args, { signal: pageAbort?.signal });
      const page = normalizeEventsPage(raw);
      if (page.hasMore && !page.nextCursor) throw uiError('invalid_response', '事件分页游标缺失', { retryable: true });
      const merged = reset ? page.items : appendUnique(state.eventPage.items, page.items, 'eventId');
      const live = state.events.filter((event) => !merged.some((item) => item.eventId === event.eventId));
      state.eventPage = { items: [...live, ...merged].slice(0, maxEvents), nextCursor: page.nextCursor, hasMore: page.hasMore, loading: false, error: null, loaded: true };
      emit();
      return true;
    } catch (error) {
      if (isAbortError(error)) return false;
      state.eventPage = { ...state.eventPage, loading: false, error: normalizeValue(error) };
      emit();
      return false;
    }
  };
  const setPanelView = (view) => {
    if (view !== 'board' && view !== 'events') return;
    state.ui = { ...state.ui, panelView: view };
    emit();
    if (view === 'events' && !state.eventPage.loaded && tools) void loadEvents({ reset: true });
  };

  const loadListPage = async ({ reset = false } = {}) => {
    if (!tools || state.listPage.loading) return false;
    if (!reset && !state.listPage.nextCursor) return false;
    const previous = reset ? [] : state.listPage.items;
    state.listPage = { ...state.listPage, active: true, loading: true, error: null, ...(reset ? { items: [], nextCursor: null, total: null, hasMore: false, omittedCount: 0 } : {}) };
    emit();
    try {
      const args = { limit: 50 };
      if (reset) {
        if (state.view.filter === 'completed') args.statuses = ['completed'];
        else if (state.view.filter === 'active') {
          args.statuses = state.view.activityFilters.includes('blocked') && state.view.activityFilters.length === 1
            ? ['todo', 'inprocess', 'completed']
            : state.view.activityFilters.length > 0
              ? state.view.activityFilters.filter((value) => value !== 'blocked')
              : ['todo', 'inprocess'];
          if (state.view.activityFilters.includes('blocked')) args.blocked = true;
        }
      } else args.cursor = state.listPage.nextCursor;
      const raw = await tools.call('dmt_list', args, { signal: pageAbort?.signal });
      if (!raw || !Array.isArray(raw.items)) throw uiError('invalid_response', '任务分页缺少 items', { retryable: true });
      const hasMore = raw.truncated === true || Boolean(raw.nextCursor);
      if (hasMore && !raw.nextCursor) throw uiError('invalid_response', '任务分页游标缺失', { retryable: true });
      const items = raw.items.map((item) => ({ ...item, attachmentsCount: Number.isSafeInteger(item.attachmentsCount) && item.attachmentsCount >= 0 ? item.attachmentsCount : null }));
      const mapped = items.map((item) => {
        const row = normalizeSnapshot({
          incarnation: state.incarnation ?? 'pagination',
          rev: 0,
          cursor: '0',
          snapshot: { board: {}, treeDigest: {}, focus: {}, discussion: {}, taskCards: [item] },
          truncated: false,
          omittedCount: 0
        }).cards[0];
        return row;
      });
      state.listPage = {
        active: true,
        items: appendUnique(previous, mapped),
        total: Number.isSafeInteger(raw.total) ? raw.total : null,
        nextCursor: raw.nextCursor ?? null,
        hasMore,
        omittedCount: Number.isSafeInteger(raw.omittedCount) ? raw.omittedCount : 0,
        loading: false,
        error: null
      };
      emit();
      return true;
    } catch (error) {
      if (isAbortError(error)) return false;
      state.listPage = { ...state.listPage, loading: false, error: normalizeValue(error) };
      emit();
      return false;
    }
  };
  const clearListPage = () => {
    state.listPage = { active: false, items: [], total: null, nextCursor: null, hasMore: false, omittedCount: 0, loading: false, error: null };
    emit();
  };

  const loadDiscussion = async ({ round = null, includeArchived = false } = {}) => {
    if (!tools) {
      state.discussion = { phase: 'error', data: null, error: uiError('tool_gateway_unavailable', undefined, { retryable: true }), round, includeArchived };
      state.ui = { ...state.ui, discussionOpen: true };
      emit();
      return false;
    }
    discussionToken += 1;
    const token = discussionToken;
    abortController(discussionAbort);
    discussionAbort = new AbortController();
    state.discussion = { ...state.discussion, phase: state.discussion.data ? 'ready' : 'loading', error: null, round, includeArchived };
    state.ui = { ...state.ui, discussionOpen: true };
    emit();
    try {
      const args = { includeArchived, includeRequests: true };
      if (Number.isInteger(round) && round >= 0) args.round = round;
      const raw = await tools.call('dmt_discussion_read', args, { signal: discussionAbort.signal });
      if (token !== discussionToken) return false;
      const data = normalizeDiscussionRead(raw);
      state.discussion = { phase: 'ready', data, error: null, round: data.round.round, includeArchived };
      emit();
      return true;
    } catch (error) {
      if (token !== discussionToken || isAbortError(error)) return false;
      const normalized = normalizeValue(error);
      state.discussion = { ...state.discussion, phase: state.discussion.data ? 'ready' : 'error', error: normalized };
      emit();
      return false;
    }
  };
  const openDiscussion = (options = {}) => loadDiscussion(options);
  const closeDiscussion = () => {
    discussionToken += 1;
    abortController(discussionAbort);
    state.ui = { ...state.ui, discussionOpen: false };
    emit();
  };
  const writeDiscussion = (payload) => performAction('discussionWrite', payload);
  const discussionRevision = () => {
    const revision = state.snapshot?.discussion?.revision;
    if (Number.isSafeInteger(revision) && revision >= 0) return revision;
    const roundRevision = state.discussion.data?.round?.revision;
    return Number.isSafeInteger(roundRevision) && roundRevision >= 0 ? roundRevision : null;
  };
  const answerDiscussion = ({ itemId, selection, otherText = undefined, note = undefined } = {}) => {
    if (typeof itemId !== 'string' || !itemId || selection === undefined || selection === null) return Promise.resolve({ ok: false, error: uiError('invalid_action', '答案不完整', { retryable: false }) });
    const baseRevision = discussionRevision();
    if (baseRevision === null) return Promise.resolve({ ok: false, error: uiError('invalid_action', '缺少讨论版本', { retryable: true }) });
    const answer = { itemId, selection };
    if (typeof otherText === 'string' && otherText) answer.otherText = otherText;
    return performAction('discussionWrite', { action: 'patch', baseRevision, answers: [answer], ...(typeof note === 'string' && note ? { note } : {}) });
  };
  const disposeDiscussion = ({ action, itemIds, resolution = undefined, note = undefined, reason = undefined } = {}) => {
    const baseRevision = discussionRevision();
    if (!['resolve', 'keep', 'remove'].includes(action) || !Array.isArray(itemIds) || itemIds.length === 0 || baseRevision === null) {
      return Promise.resolve({ ok: false, error: uiError('invalid_action', '处置参数不完整', { retryable: false }) });
    }
    const payload = { action, baseRevision, itemIds };
    if (action === 'resolve' && typeof resolution === 'string') payload.resolution = resolution;
    if (action === 'keep' && typeof note === 'string') payload.note = note;
    if (action === 'remove' && typeof reason === 'string') payload.reason = reason;
    return performAction('discussionWrite', payload);
  };

  const controller = {
    getState,
    subscribe,
    start,
    stop,
    dispose,
    refresh,
    setFilter,
    toggleActivityFilter,
    clearActivityFilters,
    setFocusFilter,
    setViewMode,
    toggleCollapsed,
    setActivityMenuOpen,
    setUiContainerWidth,
    toggleExpanded,
    toggleEventType,
    clearEventTypes,
    updateDraft,
    openTask,
    closeDrawer,
    retryDetail,
    loadMoreComments,
    loadMoreAttachments,
    loadCommentContent,
    loadFullCommentContent,
    loadContinueCommentContent,
    performAction,
    retryLastAction,
    clearActionError,
    clearReceipt,
    openAction,
    updateDialogField,
    submitDialog,
    closeDialog,
    submitComment,
    uploadAttachment,
    loadEvents,
    setPanelView,
    loadListPage,
    clearListPage,
    loadDiscussion,
    openDiscussion,
    closeDiscussion,
    writeDiscussion,
    answerDiscussion,
    disposeDiscussion
  };
  return controller;
}

export const UI_DIALOG_DEFINITIONS = DIALOGS;
