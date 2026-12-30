import { uiErrorMessage } from './errors.js';
import { selectBoardRows, selectEventItems, selectDetailCounts } from './selectors.js';

export function h(tag, props, ...children) {
  const flat = [];
  const push = (value) => {
    if (value === null || value === undefined || value === false || value === true) return;
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return;
    }
    flat.push(value);
  };
  for (const child of children) push(child);
  return { tag, props: props && typeof props === 'object' ? props : {}, children: flat };
}

export function text(value) {
  return { text: String(value ?? '') };
}

const STATUS_LABEL = Object.freeze({ todo: '待办', inprocess: '进行中', completed: '已完成' });
const KIND_LABEL = Object.freeze({ scenario: '场景', module: '模块', analysis: '分析', impl: '实现', report: '汇报', verify: '验收' });
const CONNECTION_LABEL = Object.freeze({
  idle: '未连接',
  connecting: '连接中',
  live: '实时同步',
  retrying: '重连中',
  resyncing: '重建快照中',
  error: '连接异常',
  stopped: '已停止'
});
const RESYNC_LABEL = Object.freeze({
  slow_consumer: '事件流积压，正在重建快照',
  snapshot_required: '增量已不可用，正在重建快照',
  incarnation_changed: '数据代际已变化，正在重建快照',
  delta: '正在同步最新任务',
  manual_refresh: '正在刷新任务',
  initial: '正在读取任务',
  resync: '正在重建快照'
});
const FILTER_LABEL = Object.freeze({ active: '活动', completed: '已完成', all: '全部' });
const ACTIVITY_LABEL = Object.freeze({ todo: '待办', inprocess: '进行中', blocked: '受阻' });
const FOCUS_LABEL = Object.freeze({ ready: '可推进', blocked: '受阻', inprocess: '进行中', unassigned: '未分配' });
const ACTION_LABEL = Object.freeze({
  start: '开始',
  progress: '更新进度',
  submit: '提交',
  accept: '验收',
  block: '标记受阻',
  unblock: '解除阻塞',
  arrange: '委派',
  edit: '编辑',
  delay: '延迟',
  move: '调整顺序',
  reopen: '打回重做',
  remove: '删除',
  archive: '归档',
  create: '新建任务'
});

export function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

export function kindLabel(kind) {
  if (!kind) return '';
  return KIND_LABEL[kind] ?? kind;
}

function statusLabel(status) {
  return STATUS_LABEL[status] ?? status;
}

function cx(...values) {
  return values.filter(Boolean).join(' ');
}

function button({ className = '', label, onClick, title = undefined, ...attrs }, ...children) {
  return h('button', {
    type: 'button',
    className: cx('moss-button', className),
    title,
    onClick,
    ...attrs
  }, label === undefined ? children : label);
}

function renderConnection(state, actions) {
  const label = CONNECTION_LABEL[state.connection] ?? state.connection;
  return h('div', { className: 'moss-header' },
    h('div', { className: 'moss-header-title' }, h('span', { className: 'moss-title' }, '任务'), h('span', { className: `moss-connection moss-connection-${state.connection}`, 'data-moss-connection': state.connection, role: 'status' }, label)),
    h('div', { className: 'moss-header-actions' },
      state.snapshot?.discussion?.available
        ? button({ className: 'moss-discussion-trigger', label: `讨论${state.snapshot.discussion.pendingCount > 0 ? ` ${state.snapshot.discussion.pendingCount}` : ''}`, title: '打开讨论板', 'data-moss-discussion-open': true, onClick: () => actions.openDiscussion?.({ round: state.snapshot?.discussion?.round || null }) })
        : null,
      button({ label: state.refreshing ? '刷新中…' : '刷新', title: '重新获取快照', 'data-moss-refresh': true, disabled: state.refreshing, onClick: () => actions.refresh?.() })
    )
  );
}

function renderMetrics(state, actions) {
  const snapshot = state.snapshot;
  if (!snapshot) return null;
  const focus = snapshot.focus;
  const complete = snapshot.truncated !== true;
  const workCards = complete ? snapshot.cards.filter((card) => card.role === 'work') : null;
  const workingCount = workCards ? workCards.filter((card) => card.status === 'inprocess').length : focus.inProcessCount;
  const todoWorkCount = workCards ? workCards.filter((card) => card.status === 'todo').length : focus.todoCount;
  const activeFocus = state.view.focusFilter;
  const metric = (key, label, value, onClick, pressed = undefined) => h('button', {
    type: 'button',
    className: cx('moss-metric', pressed === true && 'is-active'),
    'data-moss-metric': key,
    'data-moss-focus': key === 'workInprocess' ? 'inprocess' : key === 'workTodo' ? 'ready' : key === 'stuck' ? 'blocked' : key === 'unassigned' ? 'unassigned' : undefined,
    'aria-pressed': pressed === undefined ? undefined : pressed ? 'true' : 'false',
    title: onClick ? '按此分组查看' : undefined,
    onClick
  },
  h('span', { className: 'moss-metric-label' }, label),
  h('span', { className: 'moss-metric-value' }, String(value ?? '-')));
  const toggleFocus = (filter) => actions.setFocusFilter?.(activeFocus === filter ? null : filter);
  return h('div', { className: 'moss-metrics', 'data-moss-metrics': true },
    metric('workInprocess', '在做', workingCount, () => toggleFocus('inprocess'), activeFocus === 'inprocess'),
    metric('workTodo', '待办', todoWorkCount, () => toggleFocus('ready'), activeFocus === 'ready'),
    metric('stuck', '阻塞', focus.blockedCount, () => toggleFocus('blocked'), activeFocus === 'blocked'),
    metric('processed', '已处理', snapshot.treeDigest.completedCount, () => actions.setFilter?.('completed'), state.view.filter === 'completed'),
    metric('ready', '可推进', focus.readyCount, () => toggleFocus('ready'), activeFocus === 'ready'),
    metric('unassigned', '未分配', focus.unassignedCount, () => toggleFocus('unassigned'), activeFocus === 'unassigned')
  );
}

function renderBanners(state, actions) {
  const banners = [];
  if (state.softError) {
    banners.push(h('div', { className: 'moss-banner moss-banner-warn', 'data-moss-banner': 'stale', role: 'alert' },
      h('span', null, `显示的是上次确认的数据；${uiErrorMessage(state.softError)}`),
      state.softError.retryable ? button({ className: 'moss-link-button', label: '重试', 'data-moss-retry': 'snapshot', onClick: () => actions.refresh?.() }) : null));
  } else if (state.lastError && state.connection === 'retrying') {
    banners.push(h('div', { className: 'moss-banner moss-banner-warn', 'data-moss-banner': 'reconnect', role: 'status' },
      h('span', null, `实时同步中断；${uiErrorMessage(state.lastError)}`),
      state.lastError.retryable ? button({ className: 'moss-link-button', label: '立即重试', 'data-moss-retry': 'events', onClick: () => actions.refresh?.() }) : null));
  }
  if (state.connection === 'resyncing') {
    banners.push(h('div', { className: 'moss-banner moss-banner-info', 'data-moss-banner': 'resyncing', role: 'status' }, RESYNC_LABEL[state.resyncReason] ?? '正在重建快照'));
  }
  if (state.snapshot?.truncated) {
    banners.push(h('div', { className: 'moss-banner moss-banner-warn', 'data-moss-banner': 'truncated', role: 'status' },
      h('span', null, `当前仅加载前 ${state.snapshot.cards.length} 个可见任务，另有 ${state.snapshot.omittedCount} 个未加载；列表并未显示全部。`),
      state.capabilities.tools && !state.listPage.active ? button({ className: 'moss-link-button', label: '分页加载', 'data-moss-load-list-page': true, onClick: () => actions.loadListPage?.({ reset: true }) }) : null));
  }
  if (state.action.awaitingSync) {
    banners.push(h('div', { className: 'moss-banner moss-banner-info', 'data-moss-banner': 'syncing', role: 'status' }, '操作已提交，等待事件同步…'));
  } else if (state.action.receipt) {
    banners.push(h('div', { className: 'moss-banner moss-banner-ok', 'data-moss-receipt': state.action.receipt.tool, role: 'status' },
      h('span', null, `已提交：${state.action.receipt.tool}`),
      button({ className: 'moss-link-button', label: '知道了', 'data-moss-receipt-dismiss': true, onClick: () => actions.clearReceipt?.() })));
  }
  if (state.action.error && !state.dialog) {
    banners.push(h('div', { className: 'moss-banner moss-banner-error', 'data-moss-action-error': state.action.error.code, role: 'alert' },
      h('span', null, uiErrorMessage(state.action.error)),
      state.action.failed && state.action.failed.error?.retryable
        ? button({ className: 'moss-link-button', label: '重试', 'data-moss-action-retry': true, onClick: () => actions.retryLastAction?.() })
        : null,
      button({ className: 'moss-link-button', label: '关闭', 'data-moss-action-error-dismiss': true, onClick: () => actions.clearActionError?.() })));
  }
  return h('div', { className: banners.length ? 'moss-banners' : 'moss-banners is-empty', 'data-moss-banners': true }, banners);
}

function renderToolbar(state, actions, { eventView = false } = {}) {
  const selected = new Set(state.view.activityFilters);
  const activityText = selected.size === 0 ? '活动筛选' : [...selected].map((id) => ACTIVITY_LABEL[id]).join('、');
  if (eventView) {
    const types = [...new Set((state.eventPage.items ?? []).map((event) => event.type))];
    const chosen = new Set(state.ui.eventTypes);
    return h('div', { className: 'moss-toolbar', 'data-moss-list-toolbar': true },
      h('div', { className: 'moss-toolbar-group' },
        button({ label: '任务列表', className: state.ui.panelView === 'board' ? 'is-active' : '', 'data-moss-panel-view': 'board', 'aria-pressed': state.ui.panelView === 'board' ? 'true' : 'false', onClick: () => actions.setPanelView?.('board') }),
        button({ label: '事件流', className: state.ui.panelView === 'events' ? 'is-active' : '', 'data-moss-panel-view': 'events', 'aria-pressed': state.ui.panelView === 'events' ? 'true' : 'false', onClick: () => actions.setPanelView?.('events') })
      ),
      types.length > 0 ? h('div', { className: 'moss-event-types', 'data-moss-events-filter': true, role: 'group', 'aria-label': '事件类型筛选' },
        types.map((type) => button({
          label: type,
          className: chosen.has(type) ? 'is-active moss-event-type' : 'moss-event-type',
          'data-moss-event-type': type,
          'aria-pressed': chosen.has(type) ? 'true' : 'false',
          onClick: () => actions.toggleEventType?.(type)
        })),
        chosen.size > 0 ? button({ label: '清除筛选', className: 'moss-link-button', 'data-moss-event-types-clear': true, onClick: () => actions.clearEventTypes?.() }) : null
      ) : null
    );
  }
  return h('div', { className: 'moss-toolbar', 'data-moss-list-toolbar': true },
    h('div', { className: 'moss-toolbar-group', role: 'group', 'aria-label': '主筛选' },
      ['active', 'completed', 'all'].map((value) => button({
        label: FILTER_LABEL[value],
        className: state.view.filter === value ? 'is-active' : '',
        'data-moss-filter': value,
        'aria-pressed': state.view.filter === value ? 'true' : 'false',
        onClick: () => actions.setFilter?.(value)
      })),
      h('div', { className: 'moss-activity-wrap' },
        button({
          label: `${activityText}${selected.size > 0 ? ` (${selected.size})` : ''}`,
          className: cx('moss-activity-trigger', selected.size > 0 && 'is-active'),
          'data-moss-activity-trigger': true,
          'aria-haspopup': 'menu',
          'aria-expanded': state.ui.activityMenuOpen ? 'true' : 'false',
          onClick: () => actions.setActivityMenuOpen?.(!state.ui.activityMenuOpen)
        }),
        state.ui.activityMenuOpen ? h('div', { className: 'moss-activity-menu', role: 'menu', 'data-moss-activity-menu': true },
          ['todo', 'inprocess', 'blocked'].map((id) => h('button', {
            type: 'button',
            role: 'menuitemcheckbox',
            className: cx('moss-activity-option', selected.has(id) && 'is-active'),
            'data-moss-activity-option': id,
            'aria-checked': selected.has(id) ? 'true' : 'false',
            onClick: () => actions.toggleActivityFilter?.(id)
          }, `${ACTIVITY_LABEL[id]}${selected.has(id) ? ' ✓' : ''}`)),
          selected.size > 0 ? button({ label: '清除多选', className: 'moss-link-button', 'data-moss-activity-clear': true, onClick: () => actions.clearActivityFilters?.() }) : null
        ) : null
      ),
      state.view.focusFilter ? h('span', { className: 'moss-chip moss-chip-focus', 'data-moss-focus-chip': state.view.focusFilter },
        `${FOCUS_LABEL[state.view.focusFilter]} ×`,
        h('button', { type: 'button', className: 'moss-chip-close', 'aria-label': '清除分组筛选', 'data-moss-focus-clear': true, onClick: () => actions.setFocusFilter?.(null) }, '×')) : null
    ),
    h('div', { className: 'moss-toolbar-group' },
      h('div', { className: 'moss-segmented', role: 'group', 'aria-label': '列表视图' },
        button({ label: '平铺', className: state.view.mode === 'flat' ? 'is-active' : '', 'data-moss-view': 'flat', 'aria-pressed': state.view.mode === 'flat' ? 'true' : 'false', onClick: () => actions.setViewMode?.('flat') }),
        button({ label: '树形', className: state.view.mode === 'tree' ? 'is-active' : '', 'data-moss-view': 'tree', 'aria-pressed': state.view.mode === 'tree' ? 'true' : 'false', onClick: () => actions.setViewMode?.('tree') })
      ),
      button({ label: '事件', 'data-moss-panel-view': 'events', onClick: () => actions.setPanelView?.('events') }),
      button({ label: '新建', 'data-moss-create-task': true, onClick: () => actions.openAction?.('create') })
    )
  );
}

function renderTaskRow(row, state, actions) {
  const card = row.card;
  const selected = state.selectedTaskId === card.id && state.drawerOpen;
  const progress = card.treeDigest.childrenCount > 0 ? `${card.completedChildCount}/${card.treeDigest.childrenCount}` : null;
  const toggle = () => actions.toggleCollapsed?.(card.id);
  return h('div', {
    className: cx('moss-row', selected && 'is-selected', card.blocked && 'is-blocked', card.status === 'completed' && 'is-completed'),
    role: 'treeitem',
    'data-moss-task-row': card.id,
    'data-moss-task-status': card.status,
    'data-moss-task-kind': card.kind ?? '',
    'data-moss-task-depth': String(row.depth),
    'data-moss-task-selected': selected ? 'true' : undefined,
    'data-moss-row-blocked': card.blocked ? 'true' : undefined,
    'aria-level': row.depth + 1,
    'aria-expanded': row.hasLoadedChildren ? (!row.collapsed).toString() : undefined,
    'aria-selected': selected ? 'true' : undefined,
    style: { '--moss-depth': String(row.depth) }
  },
  h('div', { className: 'moss-row-title-cell' },
    row.hasLoadedChildren
      ? button({ className: 'moss-row-caret', label: row.collapsed ? '▸' : '▾', title: row.collapsed ? '展开子项' : '折叠子项', 'data-moss-toggle-id': card.id, 'aria-label': row.collapsed ? '展开子项' : '折叠子项', 'aria-expanded': row.collapsed ? 'false' : 'true', onClick: toggle })
      : h('span', { className: 'moss-row-caret-placeholder', 'aria-hidden': 'true' }),
    h('div', { className: 'moss-row-main' },
      h('div', { className: 'moss-row-title-line' },
        button({ className: 'moss-row-title', label: card.title, title: card.titleTruncated ? `${card.title}（标题已截断）` : card.title, 'data-moss-task-open': card.id, 'data-moss-task-title': true, onClick: () => actions.openTask?.(card.id) }),
        card.kind ? h('span', { className: 'moss-chip moss-kind-chip', 'data-moss-kind-chip': card.kind }, kindLabel(card.kind)) : null,
        card.flow && card.stage ? h('span', { className: 'moss-chip moss-flow-chip', 'data-moss-flow-chip': `${card.flow}:${card.stage}`, title: `流程 ${card.flow} / 阶段 ${card.stage}` }, `${card.flow} · ${card.stage}`) : null,
        card.titleTruncated ? h('span', { className: 'moss-truncated-mark', title: '标题已截断' }, '…') : null
      ),
      card.descPreview.text ? h('div', { className: 'moss-row-brief', 'data-moss-task-brief': true, title: card.descPreview.truncated ? '简介已截断' : undefined }, card.descPreview.text) : null
    )
  ),
  h('div', { className: 'moss-row-status' },
    h('span', { className: `moss-status moss-status-${card.status}`, 'data-moss-task-status-label': card.status }, statusLabel(card.status)),
    card.blocked ? h('span', { className: 'moss-block-mark', 'data-moss-row-blocked-mark': true, title: `受阻${card.waitFor.length ? `，等待 ${card.waitFor.join('/')}` : ''}` }, card.waitFor.length ? `⛔ ${card.waitFor.join('/')}` : '⛔') : null
  ),
  h('div', { className: 'moss-row-meta' },
    progress ? h('span', { className: 'moss-row-progress', 'data-moss-task-progress': progress, title: '直接子项完成进度' }, progress) : null,
    card.weight !== null ? h('span', { className: 'moss-row-weight', title: `权重 ${card.weight}` }, `W${card.weight}`) : null,
    h('span', { className: 'moss-row-agent', 'data-moss-task-agent': card.agent ?? card.assignTo ?? '', title: '执行者' }, card.agent || card.assignTo || '未分配'),
    h('span', { className: 'moss-attachment-count', 'data-moss-attachments-count': String(card.attachmentsCount), title: '可信附件计数（实时值可能领先事件 rev）' }, `附件 ${card.attachmentsCount}`),
    row.childrenUnloaded > 0 ? h('span', { className: 'moss-children-unloaded', 'data-moss-children-unloaded': card.id, title: `还有 ${row.childrenUnloaded} 个直接子项未加载` }, `未载子项 ${row.childrenUnloaded}`) : null
  ));
}

function renderTaskList(state, actions) {
  const snapshot = state.snapshot;
  const paged = state.listPage.active;
  const cards = paged ? state.listPage.items : snapshot.cards;
  const { rows, matchedCount } = selectBoardRows(cards, { view: state.view, focus: snapshot.focus, byId: snapshot.byId });
  const emptyBoard = snapshot.treeDigest.visibleNodes === 0;
  if (rows.length === 0) {
    if (paged && state.listPage.loading && cards.length === 0) return h('div', { className: 'moss-empty', 'data-moss-empty': 'loading' }, '正在加载任务分页…');
    if (paged && state.listPage.error && cards.length === 0) return h('div', { className: 'moss-error', 'data-moss-list-page-error': state.listPage.error.code, role: 'alert' },
      h('div', null, `任务分页加载失败：${uiErrorMessage(state.listPage.error)}`),
      button({ label: '重试', 'data-moss-load-list-page-retry': true, onClick: () => actions.loadListPage?.({ reset: true }) }));
    return h('div', { className: 'moss-empty', 'data-moss-empty': emptyBoard ? 'board' : 'filter' },
      h('div', { className: 'moss-empty-title' }, emptyBoard ? '任务板为空' : '当前筛选下没有任务'),
      h('div', { className: 'moss-empty-hint' }, emptyBoard ? '可以从新建任务开始。' : `已加载 ${cards.length} 个任务，命中 ${matchedCount} 个。`),
      emptyBoard ? button({ label: '新建任务', 'data-moss-empty-create': true, onClick: () => actions.openAction?.('create') }) : button({ label: '查看全部', 'data-moss-empty-all': true, onClick: () => actions.setFilter?.('all') })
    );
  }
  return h('div', { className: 'moss-list-wrap' },
    h('div', { className: 'moss-paging-slot', 'data-moss-paging-slot': true },
    paged ? h('div', { className: 'moss-paging-bar', 'data-moss-list-page': true },
      h('span', null, `分页列表：已加载 ${cards.length}${state.listPage.total !== null ? ` / ${state.listPage.total}` : ''}${state.listPage.hasMore ? '，仍有更多未加载' : '，已加载全部'}`),
      state.listPage.error ? h('span', { className: 'moss-inline-error', 'data-moss-list-page-error': state.listPage.error.code }, uiErrorMessage(state.listPage.error)) : null,
      state.listPage.hasMore ? button({ label: state.listPage.loading ? '加载中…' : '加载更多', 'data-moss-load-more-list': true, disabled: state.listPage.loading, onClick: () => actions.loadListPage?.({ reset: false }) }) : null,
      button({ label: '返回快照列表', 'data-moss-clear-list-page': true, onClick: () => actions.clearListPage?.() })
    ) : null),
    h('div', { className: 'moss-list', role: 'tree', 'data-moss-task-list': true, 'data-moss-list-view': state.view.mode }, rows.map((row) => renderTaskRow(row, state, actions)))
  );
}

function renderEventView(state, actions) {
  const items = selectEventItems(state);
  const page = state.eventPage;
  const body = [];
  if (page.loading && items.length === 0) body.push(h('div', { className: 'moss-empty', 'data-moss-events-loading': true }, '正在读取事件…'));
  else if (page.error && items.length === 0) body.push(h('div', { className: 'moss-error', 'data-moss-events-error': page.error.code, role: 'alert' },
    h('div', null, `事件读取失败：${uiErrorMessage(page.error)}`),
    button({ label: '重试', 'data-moss-events-retry': true, onClick: () => actions.loadEvents?.({ reset: true }) })));
  else if (items.length === 0) body.push(h('div', { className: 'moss-empty', 'data-moss-empty': 'events' }, '暂无可见事件'));
  else {
    body.push(h('div', { className: 'moss-event-list', 'data-moss-event-list': true },
      items.map((event) => h('div', { className: 'moss-event-row', 'data-moss-event-row': event.eventId, 'data-moss-event-type': event.type },
        h('div', { className: 'moss-event-head' },
          h('span', { className: 'moss-event-type', 'data-moss-event-type-label': true }, event.type),
          event.at ? h('time', { className: 'moss-event-time', dateTime: event.at }, formatTime(event.at)) : null,
          event.by ? h('span', { className: 'moss-event-by' }, event.by) : null
        ),
        h('div', { className: 'moss-event-preview' }, event.preview),
        event.truncated ? h('span', { className: 'moss-truncated-mark' }, '预览已截断') : null
      ))));
    if (page.error) body.push(h('div', { className: 'moss-inline-error', 'data-moss-events-error': page.error.code }, uiErrorMessage(page.error)));
    if (page.hasMore) body.push(h('div', { className: 'moss-load-more-row' },
      button({ label: page.loading ? '加载中…' : '加载更多事件', 'data-moss-events-load-more': true, disabled: page.loading, onClick: () => actions.loadEvents?.({ reset: false }) })));
    else if (page.loaded) body.push(h('div', { className: 'moss-list-end', 'data-moss-events-end': true }, '已加载当前可见事件'));
  }
  return h('div', { className: 'moss-events-view', 'data-moss-events-view': true }, renderToolbar(state, actions, { eventView: true }), h('div', { className: 'moss-events-scroll', 'data-moss-events-scroll': true }, body));
}

function renderTextBlock(value, { key, expanded, onToggle, className = '', dataAttr = {} }) {
  const isLong = value.length > 600 || value.split('\n').length > 8;
  return h('div', { className: cx('moss-text-block', className), ...dataAttr },
    h('pre', { className: cx('moss-pre', isLong && !expanded && 'is-collapsed') }, value),
    isLong ? button({ className: 'moss-link-button', label: expanded ? '收起' : '展开全文', 'data-moss-expand': key, 'aria-expanded': expanded ? 'true' : 'false', onClick: onToggle }) : null
  );
}

function renderCommentItem(comment, state, actions) {
  const content = state.detail.content?.[comment.id];
  const expandedKey = `comment:${comment.id}`;
  let body;
  if (!comment.ref) {
    body = h('pre', { className: 'moss-pre', 'data-moss-comment-text': comment.id }, comment.text || comment.preview);
  } else if (!content || content.phase === 'idle') {
    body = h('div', { className: 'moss-comment-preview' },
      h('pre', { className: 'moss-pre', 'data-moss-comment-preview': comment.id }, comment.text || comment.preview),
      button({ label: '展开全文', className: 'moss-link-button', 'data-moss-comment-expand': comment.id, onClick: () => actions.loadFullCommentContent?.(comment.id) }));
  } else if (content.phase === 'loading' && !content.text) {
    body = h('div', { className: 'moss-loading-inline', 'data-moss-comment-loading': comment.id }, '正在读取全文…');
  } else if (content.kind === 'binary') {
    body = h('div', { className: 'moss-muted', 'data-moss-comment-binary': comment.id }, `二进制内容 ${formatBytes(content.totalBytes)} ${content.mime ?? ''}`);
  } else {
    body = h('div', { className: 'moss-comment-full' },
      h('pre', { className: 'moss-pre', 'data-moss-comment-text': comment.id }, content.text),
      content.error ? h('div', { className: 'moss-inline-error', 'data-moss-comment-error': content.error.code, role: 'alert' },
        `全文读取中断：${uiErrorMessage(content.error)}`,
        button({ label: '重试', className: 'moss-link-button', 'data-moss-comment-retry': comment.id, onClick: () => actions.loadContinueCommentContent?.(comment.id) })) : null,
      content.truncated ? button({ label: '继续加载全文', className: 'moss-link-button', 'data-moss-comment-more': comment.id, onClick: () => actions.loadContinueCommentContent?.(comment.id) }) : null
    );
  }
  return h('div', { className: 'moss-comment-row', 'data-moss-comment-row': comment.id },
    h('div', { className: 'moss-comment-head' },
      h('span', { className: 'moss-comment-author' }, comment.author ?? '未知作者'),
      comment.createdAt ? h('time', { dateTime: comment.createdAt }, formatTime(comment.createdAt)) : null
    ),
    body
  );
}

function renderCommentsSection(state, actions) {
  const page = state.detail.data?.comments;
  if (!page) return null;
  const sectionError = state.detail.sectionErrors?.comments;
  return h('section', { className: 'moss-detail-section', 'data-moss-detail-section': 'comments' },
    h('h3', { className: 'moss-section-title' }, '评论'),
    h('div', { className: 'moss-slot', 'data-moss-comments-list-slot': true },
      page.items.length === 0 ? h('div', { className: 'moss-muted', 'data-moss-comments-empty': true }, '暂无评论') : h('div', { className: 'moss-comment-list' }, page.items.map((comment) => renderCommentItem(comment, state, actions)))),
    h('div', { className: 'moss-slot', 'data-moss-comments-page-slot': true },
      page.hasMore || page.truncated ? h('div', { className: 'moss-page-note', 'data-moss-comments-truncated': true },
      `已加载 ${page.items.length} 条，仍有更多评论未加载`,
      button({ label: state.detail.loading?.comments ? '加载中…' : '加载更多评论', 'data-moss-load-more-comments': true, disabled: state.detail.loading?.comments === true, onClick: () => actions.loadMoreComments?.() })) : null),
    h('div', { className: 'moss-slot', 'data-moss-comments-error-slot': true },
      sectionError ? h('div', { className: 'moss-inline-error', 'data-moss-comments-error': sectionError.code, role: 'alert' },
      `评论分页失败：${uiErrorMessage(sectionError)}`,
      button({ label: '重试', className: 'moss-link-button', 'data-moss-retry-comments': true, onClick: () => actions.loadMoreComments?.() })) : null),
    h('div', { className: 'moss-comment-composer' },
      h('textarea', {
        className: 'moss-textarea',
        'data-moss-comment-input': true,
        rows: '3',
        placeholder: '写评论…',
        'aria-label': '评论内容',
        value: state.drafts.comment,
        onInput: (event) => actions.updateDraft?.('comment', event?.target?.value ?? '')
      }),
      h('div', { className: 'moss-composer-actions' },
        button({ label: '发表评论', 'data-moss-comment-submit': true, disabled: !state.drafts.comment.trim() || state.action.pending?.phase === 'sending', onClick: () => actions.submitComment?.() })))
  );
}

function renderAttachmentSection(state, actions) {
  const page = state.detail.data?.attachments;
  const counts = selectDetailCounts(state);
  const sectionError = state.detail.sectionErrors?.attachments;
  const upload = state.detail.upload ?? { busy: false, error: null };
  const countText = counts.attachmentsCount === null ? '附件计数未知' : `共 ${counts.attachmentsCount} 个附件`;
  return h('section', { className: 'moss-detail-section', 'data-moss-detail-section': 'attachments' },
    h('div', { className: 'moss-section-head' },
      h('h3', { className: 'moss-section-title' }, '附件'),
      h('span', { className: 'moss-section-count', 'data-moss-attachment-total': counts.attachmentsCount === null ? '' : String(counts.attachmentsCount) }, countText)
    ),
    h('div', { className: 'moss-slot', 'data-moss-attachments-list-slot': true },
    page && page.items.length > 0 ? h('div', { className: 'moss-attachment-list' }, page.items.map((item) => h('div', { className: 'moss-attachment-row', 'data-moss-attachment-row': item.id },
      h('div', { className: 'moss-attachment-main' },
        h('span', { className: 'moss-attachment-name' }, item.name),
        h('span', { className: 'moss-attachment-meta' }, `${formatBytes(item.size)}${item.mime ? ` · ${item.mime}` : ''}${item.version !== null ? ` · v${item.version}` : ''}${item.status ? ` · ${item.status}` : ''}`),
        item.tags.length > 0 ? h('div', { className: 'moss-tag-list', 'data-moss-attachment-tags': true }, item.tags.map((tag) => h('span', { className: 'moss-tag', 'data-moss-attachment-tag': tag.tagId, title: tag.tagId }, tag.label))) : null
      ),
      state.capabilities.attachments ? button({ label: '查看', title: '打开附件', 'data-moss-attachment-open': item.id, onClick: () => actions.openAttachment?.(item) }) : h('span', { className: 'moss-muted', 'data-moss-attachment-view-unavailable': true }, '预览代理未接入')
    ))) : h('div', { className: 'moss-muted', 'data-moss-attachments-empty': true }, page ? '暂无已加载的附件' : '附件尚未读取')),
    h('div', { className: 'moss-slot', 'data-moss-attachments-page-slot': true },
    page && (page.hasMore || page.truncated) ? h('div', { className: 'moss-page-note', 'data-moss-attachments-truncated': true },
      `已加载 ${page.items.length} 条，仍有更多附件未加载；当前页不是全部附件`,
      button({ label: state.detail.loading?.attachments ? '加载中…' : '加载更多附件', 'data-moss-load-more-attachments': true, disabled: state.detail.loading?.attachments === true, onClick: () => actions.loadMoreAttachments?.() })) : null,
    page && !page.hasMore && !page.truncated && page.items.length > 0 ? h('div', { className: 'moss-page-note', 'data-moss-attachments-complete': true }, `已加载全部 ${page.items.length} 条附件`) : null),
    h('div', { className: 'moss-slot', 'data-moss-attachments-error-slot': true },
      sectionError ? h('div', { className: 'moss-inline-error', 'data-moss-attachments-error': sectionError.code, role: 'alert' },
      `附件读取失败：${uiErrorMessage(sectionError)}；已有列表与计数未被当作零或全部`,
      button({ label: '重试', className: 'moss-link-button', 'data-moss-retry-attachments': true, onClick: () => actions.loadMoreAttachments?.() })) : null),
    h('div', { className: 'moss-attachment-composer' },
      h('input', { type: 'file', 'data-moss-attachment-file': true, 'aria-label': '选择附件文件', onChange: (event) => actions.uploadAttachment?.(event?.target?.files?.[0], {}) }),
      h('input', { type: 'text', className: 'moss-input', 'data-moss-attachment-tags-input': true, placeholder: '标签（逗号分隔，最多 8 个）', 'aria-label': '附件标签', value: state.drafts.attachmentTags, onInput: (event) => actions.updateDraft?.('attachmentTags', event?.target?.value ?? '') }),
      state.capabilities.attachments
        ? h('span', { className: 'moss-muted', 'data-moss-attachment-ready': true }, upload.busy ? '上传中…' : '上传时一并提交标签')
        : h('span', { className: 'moss-muted', 'data-moss-attachment-unavailable': true }, '上传代理尚未接入（m129.76）'),
      upload.error ? h('div', { className: 'moss-inline-error', 'data-moss-attachment-upload-error': upload.error.code, role: 'alert' }, uiErrorMessage(upload.error)) : null
    )
  );
}

function renderRefsSection(state) {
  const refs = state.detail.data?.refs;
  if (!refs || refs.length === 0) return null;
  return h('section', { className: 'moss-detail-section', 'data-moss-detail-section': 'refs' },
    h('h3', { className: 'moss-section-title' }, '引用与产物'),
    h('div', { className: 'moss-ref-list' }, refs.map((ref) => h('div', { className: 'moss-ref-row', 'data-moss-ref': ref.path },
      h('span', { className: 'moss-ref-kind' }, ref.kind === 'detail_ref' ? '详情引用' : '引用'),
      h('span', { className: 'moss-ref-path' }, ref.path),
      ref.bytes !== null ? h('span', { className: 'moss-muted' }, formatBytes(ref.bytes)) : null)))
  );
}

function renderChildrenSection(state, actions) {
  const children = state.detail.data?.children;
  if (!children || children.length === 0) return null;
  return h('section', { className: 'moss-detail-section', 'data-moss-detail-section': 'children' },
    h('h3', { className: 'moss-section-title' }, '直接子项'),
    h('div', { className: 'moss-child-list' }, children.map((child) => h('button', {
      type: 'button',
      className: 'moss-child-row',
      'data-moss-child-open': child.id,
      onClick: () => actions.openTask?.(child.id)
    }, h('span', { className: 'moss-child-title' }, child.title), h('span', { className: `moss-status moss-status-${child.status}` }, statusLabel(child.status)), child.blocked ? h('span', { className: 'moss-block-mark' }, '⛔') : null)))
  );
}

function renderReviewsSection(state) {
  const reviews = state.detail.data?.reviews;
  if (!reviews || reviews.length === 0) return null;
  return h('section', { className: 'moss-detail-section', 'data-moss-detail-section': 'reviews' },
    h('h3', { className: 'moss-section-title' }, '历史审核（只读）'),
    h('div', { className: 'moss-review-list' }, reviews.map((review, index) => h('div', { className: 'moss-review-row', 'data-moss-legacy-review': review.id ?? String(index) },
      h('span', null, review.by ?? '历史记录'), review.at ? h('time', { dateTime: review.at }, formatTime(review.at)) : null, review.summary ? h('span', null, review.summary) : null)))
  );
}

function renderActionBar(state, actions) {
  const card = state.snapshot?.byId.get(state.selectedTaskId);
  if (!card) return null;
  const buttons = [];
  const add = (kind, data = {}) => buttons.push(button({ label: ACTION_LABEL[kind], 'data-moss-action': kind, disabled: state.action.pending?.phase === 'sending', onClick: () => actions.openAction?.(kind, { taskId: state.selectedTaskId, ...data }) }));
  if (card.status === 'todo') add('start');
  if (card.status === 'inprocess') add('progress');
  if (card.status === 'todo' || card.status === 'inprocess') add('submit');
  if (card.status === 'completed') add('accept');
  if (card.blocked) add('unblock'); else add('block');
  add('arrange');
  add('edit');
  add('delay');
  add('move');
  if (card.status !== 'todo') add('reopen');
  if (card.status === 'completed') add('archive');
  add('remove');
  return h('div', { className: 'moss-action-bar', 'data-moss-actions': true }, buttons);
}

function renderDrawerLayer(state, actions) {
  if (!state.drawerOpen) return null;
  const detail = state.detail;
  const card = state.snapshot?.byId.get(state.selectedTaskId);
  const data = detail.data;
  const title = data?.core?.title ?? card?.title ?? '任务详情';
  const id = state.selectedTaskId ?? data?.core?.id ?? '…';
  const wide = (state.ui.containerWidth ?? 1024) >= 900;
  let body;
  if (detail.phase === 'loading') body = h('div', { className: 'moss-empty', 'data-moss-detail-loading': true }, '正在读取任务详情…');
  else if (detail.phase === 'error') {
    body = h('div', { className: 'moss-error', 'data-moss-detail-error': detail.error?.code ?? 'error', role: 'alert' },
      h('div', null, `详情读取失败：${uiErrorMessage(detail.error)}`),
      button({ label: '重试', 'data-moss-detail-retry': true, onClick: () => actions.retryDetail?.() }));
  } else if (data) {
    const core = data.core;
    const detailText = typeof data.detail === 'string' ? data.detail : '';
    body = [
      h('div', { className: 'moss-slot', 'data-moss-detail-status-slot': true },
        detail.error ? h('div', { className: 'moss-inline-error', 'data-moss-detail-stale': detail.error.code, role: 'status' }, `刷新失败，显示的是上次读取的详情：${uiErrorMessage(detail.error)}`) : null),
      h('section', { className: 'moss-detail-section', 'data-moss-detail-section': 'core' },
        h('div', { className: 'moss-detail-core' },
          h('span', { className: `moss-status moss-status-${core.status}`, 'data-moss-detail-status': core.status }, statusLabel(core.status)),
          core.kind ? h('span', { className: 'moss-chip' }, kindLabel(core.kind)) : null,
          core.flow && core.stage ? h('span', { className: 'moss-chip' }, `${core.flow} · ${core.stage}`) : null,
          core.weight !== null ? h('span', { className: 'moss-chip' }, `权重 ${core.weight}`) : null,
          h('span', { className: 'moss-chip' }, `执行者 ${core.agent || core.assignTo || '未分配'}`),
          core.blocked ? h('span', { className: 'moss-chip moss-chip-danger' }, `受阻${core.waitFor.length ? ` · 等 ${core.waitFor.join('/')}` : ''}`) : null
        ),
        core.blockReason ? h('div', { className: 'moss-detail-block-reason' }, `受阻原因：${core.blockReason}`) : null,
        core.descPreview?.text ? h('div', { className: 'moss-detail-brief', 'data-moss-detail-brief': true }, core.descPreview.text) : null,
        core.updatedAt ? h('div', { className: 'moss-muted', 'data-moss-detail-updated': core.updatedAt }, `最近更新：${formatTime(core.updatedAt)}`) : null
      ),
      h('section', { className: 'moss-detail-section', 'data-moss-detail-section': 'detail' },
        h('h3', { className: 'moss-section-title' }, '详情'),
        detailText ? renderTextBlock(detailText, { key: 'detail', expanded: state.ui.expanded?.detail === true, onToggle: () => actions.toggleExpanded?.('detail'), className: 'moss-detail-text', dataAttr: { 'data-moss-detail-text': true } }) : h('div', { className: 'moss-muted', 'data-moss-detail-empty': true }, '暂无详情')
      ),
      renderCommentsSection(state, actions),
      renderAttachmentSection(state, actions),
      renderRefsSection(state),
      renderChildrenSection(state, actions),
      renderReviewsSection(state)
    ];
  } else {
    body = h('div', { className: 'moss-empty' }, '暂无详情');
  }
  return h('div', { className: 'moss-drawer-layer' },
    h('div', { className: 'moss-drawer-scrim', 'data-moss-drawer-scrim': true, onClick: () => actions.closeDrawer?.() }),
    h('aside', {
      className: cx('moss-drawer', wide ? 'moss-drawer-wide' : 'moss-drawer-narrow'),
      role: 'dialog',
      'aria-modal': 'false',
      'aria-label': `任务详情 ${title}`,
      'data-moss-drawer': id,
      'data-moss-drawer-mode': wide ? 'wide' : 'narrow',
      'data-moss-drawer-width': String(Math.min(900, Math.max(0, Math.round((state.ui.containerWidth ?? 1024) * 0.75)))),
      'data-moss-drawer-fullscreen': wide ? 'false' : 'true',
      'data-moss-drawer-sections': 'core,detail,comments,attachments,refs,children,reviews'
    },
    h('div', { className: 'moss-drawer-header', 'data-moss-drawer-header': true },
      h('div', { className: 'moss-drawer-title-box' },
        h('div', { className: 'moss-drawer-id', 'data-moss-drawer-id': true }, id),
        h('div', { className: 'moss-drawer-title' }, title)),
      button({ className: 'moss-drawer-close', label: wide ? '✕' : '← 返回', title: '关闭详情', 'aria-label': wide ? '关闭详情' : '返回', 'data-moss-drawer-close': true, onClick: () => actions.closeDrawer?.() })),
    h('div', { className: 'moss-drawer-body', 'data-moss-drawer-body': true, tabIndex: 0 }, body),
    renderActionBar(state, actions))
  );
}

function renderDialogLayer(state, actions) {
  const dialog = state.dialog;
  if (!dialog) return null;
  return h('div', { className: 'moss-dialog-layer' },
    h('div', { className: 'moss-dialog-scrim', onClick: () => actions.closeDialog?.() }),
    h('div', { className: 'moss-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': dialog.title, 'data-moss-dialog': dialog.kind },
      h('div', { className: 'moss-dialog-header' },
        h('h2', { className: 'moss-dialog-title' }, dialog.title),
        button({ className: 'moss-dialog-close', label: '✕', 'aria-label': '关闭', 'data-moss-dialog-close': true, disabled: dialog.busy, onClick: () => actions.closeDialog?.() })),
      h('div', { className: 'moss-dialog-body' },
        dialog.confirming ? h('div', { className: 'moss-dialog-confirm', 'data-moss-dialog-confirm': true, role: 'alert' }, dialog.confirmText) : null,
        dialog.fields.map((field) => {
          const value = dialog.values[field.name] ?? '';
          const id = `moss-dialog-${dialog.kind}-${field.name}`;
          let control;
          if (field.type === 'select') control = h('select', { id, className: 'moss-input', 'data-moss-dialog-field': field.name, value, disabled: dialog.busy, onChange: (event) => actions.updateDialogField?.(field.name, event?.target?.value ?? '') }, field.options.map(([optionValue, label]) => h('option', { value: optionValue, selected: value === optionValue }, label)));
          else if (field.type === 'textarea') control = h('textarea', { id, className: 'moss-textarea', rows: '3', 'data-moss-dialog-field': field.name, value, disabled: dialog.busy, onInput: (event) => actions.updateDialogField?.(field.name, event?.target?.value ?? '') });
          else if (field.type === 'checkbox') control = h('input', { id, type: 'checkbox', 'data-moss-dialog-field': field.name, checked: value === true, disabled: dialog.busy, onChange: (event) => actions.updateDialogField?.(field.name, event?.target?.checked === true) });
          else control = h('input', { id, type: field.type === 'number' ? 'number' : 'text', className: 'moss-input', 'data-moss-dialog-field': field.name, value: String(value), disabled: dialog.busy, onInput: (event) => actions.updateDialogField?.(field.name, event?.target?.value ?? '') });
          return h('label', { className: 'moss-field', htmlFor: id },
            h('span', { className: 'moss-field-label' }, field.label, field.required ? ' *' : ''),
            control);
        }),
        dialog.error ? h('div', { className: 'moss-inline-error', 'data-moss-dialog-error': dialog.error.code, role: 'alert' },
          uiErrorMessage(dialog.error),
          dialog.error.retryable ? button({ label: '重试', className: 'moss-link-button', 'data-moss-dialog-retry': true, disabled: dialog.busy, onClick: () => actions.submitDialog?.() }) : null) : null
      ),
      h('div', { className: 'moss-dialog-actions' },
        button({ label: '取消', 'data-moss-dialog-cancel': true, disabled: dialog.busy, onClick: () => actions.closeDialog?.() }),
        button({ label: dialog.confirming ? (dialog.kind === 'remove' ? '确认删除' : '确认归档') : '确定', className: 'moss-button-primary', 'data-moss-dialog-submit': true, disabled: dialog.busy, onClick: () => actions.submitDialog?.() })))
  );
}

function renderDiscussionLayer(state, actions) {
  if (!state.ui.discussionOpen) return null;
  const discussion = state.discussion;
  const data = discussion.data;
  let body;
  if (discussion.phase === 'loading' && !data) body = h('div', { className: 'moss-empty', 'data-moss-discussion-loading': true }, '正在读取讨论板…');
  else if (discussion.error && !data) body = h('div', { className: 'moss-error', 'data-moss-discussion-error': discussion.error.code, role: 'alert' },
    h('div', null, `讨论板读取失败：${uiErrorMessage(discussion.error)}`),
    button({ label: '重试', 'data-moss-discussion-retry': true, onClick: () => actions.loadDiscussion?.({ round: discussion.round, includeArchived: discussion.includeArchived }) }));
  else if (data) {
    body = [
      discussion.error ? h('div', { className: 'moss-inline-error', 'data-moss-discussion-stale': discussion.error.code }, uiErrorMessage(discussion.error)) : null,
      h('div', { className: 'moss-discussion-summary', 'data-moss-discussion-summary': true },
        h('span', null, `待处理 ${data.pendingCount}`),
        h('span', null, `等待 leader ${data.awaitingLeaderCount}`),
        h('span', null, `已解决 ${data.counts.resolved}`),
        h('span', null, `回答 ${data.counts.answers}`)),
      !data.hasBoard ? h('div', { className: 'moss-empty', 'data-moss-discussion-empty': true }, '当前没有讨论板') : [
        data.round.title ? h('h3', { className: 'moss-discussion-title' }, data.round.title) : null,
        data.round.intro ? h('div', { className: 'moss-discussion-intro' }, data.round.intro) : null,
        h('div', { className: 'moss-discussion-items' }, data.items.map((item) => h('div', { className: 'moss-discussion-item', 'data-moss-discussion-item': item.id, 'data-moss-disposition': item.disposition ?? '' },
          h('div', { className: 'moss-discussion-item-title' }, item.title),
          item.context ? h('div', { className: 'moss-discussion-item-context' }, item.context) : null,
          item.answer ? h('div', { className: 'moss-discussion-answer', 'data-moss-discussion-answer-value': item.id }, `回答：${item.answer}`) : h('div', { className: 'moss-muted', 'data-moss-discussion-unanswered': item.id }, '尚未回答'),
          item.options.length > 0 && !item.answer ? h('div', { className: 'moss-discussion-options' },
            item.options.map((option) => button({ label: option.label, 'data-moss-discussion-option': option.id, disabled: state.action.pending?.phase === 'sending', onClick: () => actions.answerDiscussion?.({ itemId: item.id, selection: option.id }) }))) : null,
          item.answer && item.disposition !== 'resolved' && item.disposition !== 'kept' && item.disposition !== 'removed' ? h('div', { className: 'moss-discussion-dispose' },
            button({ label: '解决', 'data-moss-discussion-resolve': item.id, disabled: state.action.pending?.phase === 'sending', onClick: () => actions.disposeDiscussion?.({ action: 'resolve', itemIds: [item.id] }) }),
            button({ label: '保留', 'data-moss-discussion-keep': item.id, disabled: state.action.pending?.phase === 'sending', onClick: () => actions.disposeDiscussion?.({ action: 'keep', itemIds: [item.id] }) }),
            button({ label: '移除', 'data-moss-discussion-remove': item.id, disabled: state.action.pending?.phase === 'sending', onClick: () => actions.disposeDiscussion?.({ action: 'remove', itemIds: [item.id] }) })) : null
        )))
      ]
    ];
  } else body = h('div', { className: 'moss-empty' }, '暂无讨论');
  return h('div', { className: 'moss-discussion-layer' },
    h('div', { className: 'moss-drawer-scrim', onClick: () => actions.closeDiscussion?.() }),
    h('aside', { className: 'moss-discussion-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': '讨论板', 'data-moss-discussion': true },
      h('div', { className: 'moss-drawer-header' },
        h('div', { className: 'moss-drawer-title' }, '讨论板'),
        button({ className: 'moss-drawer-close', label: '✕', title: '关闭讨论板', 'aria-label': '关闭讨论板', 'data-moss-discussion-close': true, onClick: () => actions.closeDiscussion?.() })),
      h('div', { className: 'moss-drawer-body' }, body))
  );
}

function renderDrawer(state, actions) {
  return h('div', { className: 'moss-overlay-slot', 'data-moss-drawer-slot': true }, state.drawerOpen ? renderDrawerLayer(state, actions) : null);
}

function renderDiscussion(state, actions) {
  return h('div', { className: 'moss-overlay-slot', 'data-moss-discussion-slot': true }, state.ui.discussionOpen ? renderDiscussionLayer(state, actions) : null);
}

function renderDialog(state, actions) {
  return h('div', { className: 'moss-overlay-slot', 'data-moss-dialog-slot': true }, state.dialog ? renderDialogLayer(state, actions) : null);
}

export function renderPanel(state, actions = {}) {
  const rootAttrs = {
    className: cx('moss-panel', `moss-panel-${state.connection}`),
    'data-moss-panel': true,
    'data-moss-phase': state.phase,
    'data-moss-connection': state.connection,
    'data-moss-view-mode': state.view.mode
  };
  let content;
  if (state.phase === 'loading' && !state.snapshot) content = h('div', { className: 'moss-empty moss-loading', 'data-moss-loading': true }, '正在读取任务…');
  else if (state.phase === 'error' && !state.snapshot) {
    content = h('div', { className: 'moss-error', 'data-moss-error': state.error?.code ?? 'error', role: 'alert' },
      h('div', null, `任务读取失败：${uiErrorMessage(state.error)}`),
      state.error?.retryable !== false ? button({ label: '重试', 'data-moss-error-retry': true, onClick: () => actions.refresh?.() }) : null);
  } else if (state.snapshot) {
    content = [
      renderMetrics(state, actions),
      state.ui.panelView === 'events' ? renderEventView(state, actions) : [renderToolbar(state, actions), renderTaskList(state, actions)]
    ];
  } else content = h('div', { className: 'moss-empty', 'data-moss-empty': 'idle' }, '等待加载任务');
  return h('div', rootAttrs,
    renderConnection(state, actions),
    renderBanners(state, actions),
    h('div', { className: 'moss-panel-content', 'data-moss-panel-content': true }, content),
    renderDrawer(state, actions),
    renderDiscussion(state, actions),
    renderDialog(state, actions)
  );
}

export const UI_VIEW = Object.freeze({
  h, text, renderPanel, formatTime, formatBytes, kindLabel,
  labels: { STATUS_LABEL, KIND_LABEL, CONNECTION_LABEL, ACTION_LABEL, FILTER_LABEL, ACTIVITY_LABEL, FOCUS_LABEL }
});
