import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskPanelController } from '../ui/controller.js';
import { renderPanel, h } from '../ui/view.js';
import { selectBoardRows, selectDetailCounts } from '../ui/selectors.js';
import { uiError } from '../ui/errors.js';
import { snapshotBody, card, detailBody, attachmentItem, commentItem, eventPreview, abortError, deferred, waitFor } from './ui-fixtures.mjs';

function idleEvents(snapshot) {
  let resolver = null;
  const events = {
    async snapshot() {
      if (typeof snapshot === 'function') return snapshot();
      return structuredClone(snapshot);
    },
    async longPoll(opts = {}) {
      return new Promise((resolve, reject) => {
        if (opts.signal?.aborted) {
          reject(abortError());
          return;
        }
        opts.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
  };
  return { events };
}

function fakeTools(handlers = {}) {
  const calls = [];
  return {
    calls,
    async call(name, args, opts = {}) {
      calls.push({ name, args: structuredClone(args ?? {}), commandId: opts.commandId });
      const handler = handlers[name];
      if (!handler) throw uiError('tool_not_found', `missing fake ${name}`, { retryable: false });
      if (typeof handler === 'function') return handler(args, opts);
      return structuredClone(handler);
    }
  };
}

function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (typeof node === 'string' || typeof node === 'number') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  visit(node);
  if (node.children) for (const child of node.children) walk(child, visit);
}

function findAll(root, predicate) {
  const found = [];
  walk(root, (node) => {
    if (node && node.props && predicate(node)) found.push(node);
  });
  return found;
}

function textOf(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (Object.prototype.hasOwnProperty.call(node, 'text')) return node.text;
  return (node.children ?? []).map(textOf).join('');
}

function byAttr(name, value) {
  return (node) => value === undefined ? node.props[name] !== undefined : node.props[name] === value;
}

function boardCards() {
  return [
    card('root', { title: '总场景', kind: 'scenario', treeDigest: { childrenCount: 3, openChildrenCount: 2, descendantCount: 3, openDescendantCount: 2 } }),
    card('m1', { title: '实现核心', descPreview: { text: '实现核心体验', truncated: true }, agent: 'developer-1', attachmentsCount: 3, treeDigest: { parentId: 'root' } }),
    card('m2', { title: '等待确认', status: 'inprocess', blocked: true, waitFor: ['user'], weight: 5, treeDigest: { parentId: 'root' }, latestEvent: { eventId: 'e2', type: 'task.blocked', at: '2026-12-25T00:02:00.000Z', summary: 'task.blocked', preview: '等待用户' } }),
    card('m3', { title: '已完成任务', status: 'completed', treeDigest: { parentId: 'root' }, latestEvent: { eventId: 'e3', type: 'task.completed', at: '2026-12-25T00:03:00.000Z', summary: 'task.completed', preview: '已完成' } })
  ];
}

test('loading and initial error states render explicit placeholders and retry', async () => {
  const pending = deferred();
  const loadingController = createTaskPanelController({ events: idleEvents(() => pending.promise).events });
  const starting = loadingController.start();
  const loadingTree = renderPanel(loadingController.getState(), loadingController);
  assert.equal(findAll(loadingTree, byAttr('data-moss-loading')).length, 1);
  assert.equal(findAll(loadingTree, byAttr('data-moss-panel')).length, 1);
  assert.equal(findAll(loadingTree, byAttr('data-moss-task-list')).length, 0);
  loadingController.stop();
  pending.resolve(snapshotBody());
  await starting;
  const failing = createTaskPanelController({ events: { async snapshot() { throw uiError('unauthorized', undefined, { retryable: false, status: 401 }); }, async longPoll() { throw abortError(); } } });
  await failing.start();
  const errorTree = renderPanel(failing.getState(), failing);
  assert.equal(findAll(errorTree, byAttr('data-moss-error', 'unauthorized')).length, 1);
  assert.equal(findAll(errorTree, byAttr('data-moss-error-retry')).length, 0);
  assert.equal(textOf(errorTree).includes('当前会话未通过认证'), true);
  failing.dispose();
  loadingController.dispose();
});

test('old board layout markers, metrics, rows, progress and attachment counts render in order', async () => {
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: boardCards() })).events });
  await controller.start();
  const tree = renderPanel(controller.getState(), controller);
  const panel = findAll(tree, byAttr('data-moss-panel'))[0];
  assert.equal(panel.props['data-moss-phase'], 'ready');
  assert.equal(panel.props['data-moss-connection'], 'live');
  assert.equal(panel.props['data-moss-view-mode'], 'flat');
  assert.equal(findAll(tree, byAttr('data-moss-connection', 'live')).length, 2);
  assert.equal(findAll(tree, byAttr('data-moss-refresh')).length, 1);
  assert.equal(findAll(tree, byAttr('data-moss-create-task')).length, 1);
  const metrics = findAll(tree, byAttr('data-moss-metric')).map((node) => [node.props['data-moss-metric'], textOf(node)]);
  assert.deepEqual(metrics.map(([key]) => key), ['workInprocess', 'workTodo', 'stuck', 'processed', 'ready', 'unassigned']);
  assert.equal(textOf(findAll(tree, byAttr('data-moss-metric', 'workInprocess'))[0]).includes('1'), true);
  assert.equal(textOf(findAll(tree, byAttr('data-moss-metric', 'workTodo'))[0]).includes('1'), true);
  assert.equal(textOf(findAll(tree, byAttr('data-moss-metric', 'stuck'))[0]).includes('1'), true);
  assert.equal(textOf(findAll(tree, byAttr('data-moss-metric', 'processed'))[0]).includes('1'), true);
  const rows = findAll(tree, byAttr('data-moss-task-row'));
  assert.deepEqual(rows.map((node) => node.props['data-moss-task-row']), ['root', 'm1', 'm2']);
  assert.equal(rows[0].props['data-moss-task-depth'], '0');
  assert.equal(rows[1].props['data-moss-task-depth'], '1');
  assert.equal(rows[1].props['aria-level'], 2);
  assert.equal(rows[1].props['data-moss-task-kind'], 'impl');
  assert.equal(findAll(rows[0], byAttr('data-moss-task-progress', '1/3')).length, 1);
  assert.equal(findAll(rows[1], byAttr('data-moss-task-title')).length, 1);
  assert.equal(findAll(rows[1], byAttr('data-moss-task-brief')).length, 1);
  assert.equal(findAll(rows[1], byAttr('data-moss-attachments-count', '3')).length, 1);
  assert.equal(findAll(rows[2], byAttr('data-moss-row-blocked-mark')).length, 1);
  assert.equal(rows[2].props['data-moss-row-blocked'], 'true');
  assert.equal(findAll(tree, byAttr('data-moss-children-unloaded')).length, 0);
  assert.equal(findAll(tree, byAttr('data-moss-filter')).map((node) => node.props['data-moss-filter']).join(','), 'active,completed,all');
  assert.equal(findAll(tree, byAttr('data-moss-view')).map((node) => node.props['data-moss-view']).join(','), 'flat,tree');
  assert.equal(findAll(tree, byAttr('data-moss-activity-trigger')).length, 1);
  controller.stop();
  controller.dispose();
});

test('filters preserve ancestors, multi-select activity intersects rows, and tree collapse is independent from flat', async () => {
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: boardCards() })).events });
  await controller.start();
  controller.setFilter('completed');
  let rows = selectBoardRows(controller.getState().snapshot.cards, { view: controller.getState().view, focus: controller.getState().snapshot.focus, byId: controller.getState().snapshot.byId });
  assert.deepEqual(rows.rows.map((row) => row.id), ['root', 'm3']);
  assert.equal(rows.rows[1].depth, 1);
  let tree = renderPanel(controller.getState(), controller);
  assert.deepEqual(findAll(tree, byAttr('data-moss-task-row')).map((node) => node.props['data-moss-task-row']), ['root', 'm3']);
  assert.equal(findAll(tree, byAttr('data-moss-filter', 'completed'))[0].props['aria-pressed'], 'true');
  controller.setFilter('all');
  rows = selectBoardRows(controller.getState().snapshot.cards, { view: controller.getState().view, focus: controller.getState().snapshot.focus, byId: controller.getState().snapshot.byId });
  assert.deepEqual(rows.rows.map((row) => row.id), ['root', 'm1', 'm2', 'm3']);
  controller.setFilter('active');
  controller.toggleActivityFilter('todo');
  rows = selectBoardRows(controller.getState().snapshot.cards, { view: controller.getState().view, focus: controller.getState().snapshot.focus, byId: controller.getState().snapshot.byId });
  assert.deepEqual(rows.rows.map((row) => row.id), ['root', 'm1']);
  controller.toggleActivityFilter('inprocess');
  assert.deepEqual(controller.getState().view.activityFilters, ['todo', 'inprocess']);
  rows = selectBoardRows(controller.getState().snapshot.cards, { view: controller.getState().view, focus: controller.getState().snapshot.focus, byId: controller.getState().snapshot.byId });
  assert.deepEqual(rows.rows.map((row) => row.id), ['root', 'm1', 'm2']);
  tree = renderPanel(controller.getState(), controller);
  assert.equal(findAll(tree, byAttr('data-moss-activity-trigger'))[0].props['aria-expanded'], 'false');
  controller.setActivityMenuOpen(true);
  tree = renderPanel(controller.getState(), controller);
  assert.equal(findAll(tree, byAttr('data-moss-activity-menu')).length, 1);
  assert.deepEqual(findAll(tree, byAttr('data-moss-activity-option')).map((node) => [node.props['data-moss-activity-option'], node.props['aria-checked']]).slice(0, 2), [['todo', 'true'], ['inprocess', 'true']]);
  controller.setActivityMenuOpen(false);
  controller.clearActivityFilters();
  controller.setViewMode('tree');
  controller.toggleCollapsed('root');
  rows = selectBoardRows(controller.getState().snapshot.cards, { view: controller.getState().view, focus: controller.getState().snapshot.focus, byId: controller.getState().snapshot.byId });
  assert.deepEqual(rows.rows.map((row) => row.id), ['root']);
  assert.equal(rows.rows[0].collapsed, true);
  tree = renderPanel(controller.getState(), controller);
  assert.equal(findAll(tree, byAttr('data-moss-toggle-id', 'root'))[0].props['aria-expanded'], 'false');
  controller.setViewMode('flat');
  rows = selectBoardRows(controller.getState().snapshot.cards, { view: controller.getState().view, focus: controller.getState().snapshot.focus, byId: controller.getState().snapshot.byId });
  assert.deepEqual(rows.rows.map((row) => row.id), ['root', 'm1', 'm2']);
  controller.setFilter('completed');
  assert.equal(controller.getState().view.collapsed.has('root'), false);
  controller.stop();
  controller.dispose();
});

test('click handlers invoke filter, open and refresh actions from rendered controls', async () => {
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: boardCards() })).events });
  await controller.start();
  const calls = [];
  const actions = {
    refresh: () => calls.push('refresh'),
    setFilter: (value) => calls.push(`filter:${value}`),
    openTask: (id) => calls.push(`open:${id}`),
    setViewMode: (mode) => calls.push(`view:${mode}`),
    openAction: (kind, opts) => calls.push(`action:${kind}:${opts?.taskId ?? ''}`)
  };
  const tree = renderPanel(controller.getState(), actions);
  findAll(tree, byAttr('data-moss-refresh'))[0].props.onClick();
  findAll(tree, byAttr('data-moss-filter', 'all'))[0].props.onClick();
  findAll(tree, byAttr('data-moss-task-open', 'm1'))[0].props.onClick();
  findAll(tree, byAttr('data-moss-view', 'tree'))[0].props.onClick();
  findAll(tree, byAttr('data-moss-create-task'))[0].props.onClick();
  assert.deepEqual(calls, ['refresh', 'filter:all', 'open:m1', 'view:tree', 'action:create:']);
  controller.stop();
  controller.dispose();
});

test('banners expose stale, reconnect, resyncing, truncation, receipt, syncing and HarnessError states', async () => {
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: boardCards(), truncated: true, omittedCount: 42 })).events, tools: fakeTools({ dmt_comment: () => { const error = new Error('/secret/must-not-leak'); error.name = 'HarnessError'; error.retryable = true; throw error; } }), autoRefreshOnWrite: false });
  await controller.start();
  let state = controller.getState();
  state.softError = uiError('network_error', undefined, { retryable: true });
  state.connection = 'retrying';
  state.lastError = state.softError;
  let tree = renderPanel(state, controller);
  assert.equal(findAll(tree, byAttr('data-moss-banner', 'stale')).length, 1);
  assert.equal(findAll(tree, byAttr('data-moss-banner', 'truncated')).length, 1);
  assert.equal(textOf(findAll(tree, byAttr('data-moss-banner', 'truncated'))[0]).includes('42'), true);
  assert.equal(findAll(tree, byAttr('data-moss-load-list-page')).length, 1);
  state.softError = null;
  state.connection = 'retrying';
  state.lastError = uiError('waiter_limit_exceeded', undefined, { retryable: true, status: 429 });
  tree = renderPanel(state, controller);
  assert.equal(findAll(tree, byAttr('data-moss-banner', 'reconnect')).length, 1);
  assert.equal(textOf(findAll(tree, byAttr('data-moss-banner', 'reconnect'))[0]).includes('当前查看人数较多'), true);
  state.lastError = null;
  state.connection = 'resyncing';
  state.resyncReason = 'slow_consumer';
  tree = renderPanel(state, controller);
  assert.equal(textOf(findAll(tree, byAttr('data-moss-banner', 'resyncing'))[0]).includes('事件流积压'), true);
  state.connection = 'live';
  state.resyncReason = null;
  const result = await controller.performAction('comment', { taskId: 'm1', text: 'x' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'harness_error');
  tree = renderPanel(controller.getState(), controller);
  const actionError = findAll(tree, byAttr('data-moss-action-error', 'harness_error'))[0];
  assert.ok(actionError);
  assert.equal(textOf(actionError).includes('/secret'), false);
  assert.equal(textOf(actionError).includes('操作未完成'), true);
  assert.equal(findAll(actionError, byAttr('data-moss-action-retry')).length, 1);
  state.action.error = null;
  state.action.failed = null;
  state.action.awaitingSync = true;
  tree = renderPanel(state, controller);
  assert.equal(findAll(tree, byAttr('data-moss-banner', 'syncing')).length, 1);
  state.action.awaitingSync = false;
  state.action.receipt = { tool: 'dmt_comment', intent: 'comment', commandId: 'cmd', result: {}, atMs: 1 };
  tree = renderPanel(state, controller);
  assert.equal(findAll(tree, byAttr('data-moss-receipt', 'dmt_comment')).length, 1);
  controller.stop();
  controller.dispose();
});

test('drawer keeps legacy section order, responsive width, real counts and attachment truncation', async () => {
  const items = Array.from({ length: 20 }, (_, index) => attachmentItem(`att-${index + 1}`, { tags: [{ tagId: 'spec', label: '规格' }] }));
  const tools = fakeTools({
    dmt_detail: detailBody({
      attachments: { items, nextCursor: 'next', hasMore: true, truncated: true },
      comments: { items: [commentItem('c1', { ref: 'blob:discussion/abc', text: '评论预览' })], nextCursor: null, hasMore: false, truncated: false },
      children: [card('m1.1')],
      refs: [{ path: 'tasks/m1/report.md', kind: 'ref', bytes: 120, sha256: null }],
      reviews: [{ id: 'old', by: 'legacy', summary: '历史只读' }],
      detail: '长'.repeat(700)
    })
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: [card('m1', { attachmentsCount: 21 })] })).events, tools });
  await controller.start();
  controller.setUiContainerWidth(1024);
  await controller.openTask('m1');
  let tree = renderPanel(controller.getState(), controller);
  let drawer = findAll(tree, byAttr('data-moss-drawer', 'm1'))[0];
  assert.ok(drawer);
  assert.equal(drawer.props['data-moss-drawer-mode'], 'wide');
  assert.equal(drawer.props['data-moss-drawer-width'], '768');
  assert.equal(drawer.props['data-moss-drawer-fullscreen'], 'false');
  assert.equal(drawer.props['data-moss-drawer-sections'], 'core,detail,comments,attachments,refs,children,reviews');
  assert.deepEqual(findAll(drawer, (node) => node.props['data-moss-detail-section']).map((node) => node.props['data-moss-detail-section']), ['core', 'detail', 'comments', 'attachments', 'refs', 'children', 'reviews']);
  assert.equal(findAll(drawer, byAttr('data-moss-drawer-header')).length, 1);
  assert.equal(findAll(drawer, byAttr('data-moss-drawer-body')).length, 1);
  assert.equal(findAll(drawer, byAttr('data-moss-actions')).length, 1);
  assert.equal(findAll(drawer, byAttr('data-moss-attachment-row')).length, 20);
  assert.equal(findAll(drawer, byAttr('data-moss-attachment-tags')).length, 20);
  assert.equal(findAll(drawer, byAttr('data-moss-attachment-tag', 'spec')).length, 20);
  assert.equal(findAll(drawer, byAttr('data-moss-attachment-total', '21')).length, 1);
  assert.equal(textOf(findAll(drawer, byAttr('data-moss-attachment-total'))[0]).includes('共 21 个附件'), true);
  assert.equal(findAll(drawer, byAttr('data-moss-attachments-truncated')).length, 1);
  assert.equal(textOf(findAll(drawer, byAttr('data-moss-attachments-truncated'))[0]).includes('当前页不是全部附件'), true);
  assert.equal(findAll(drawer, byAttr('data-moss-load-more-attachments')).length, 1);
  assert.equal(findAll(drawer, byAttr('data-moss-comment-row', 'c1')).length, 1);
  assert.equal(findAll(drawer, byAttr('data-moss-comment-expand', 'c1')).length, 1);
  assert.equal(findAll(drawer, byAttr('data-moss-comment-input')).length, 1);
  assert.equal(findAll(drawer, byAttr('data-moss-comment-submit')).length, 1);
  assert.equal(findAll(drawer, byAttr('data-moss-expand', 'detail')).length, 1);
  assert.equal(findAll(drawer, byAttr('data-moss-attachment-ready')).length, 0);
  assert.equal(findAll(drawer, byAttr('data-moss-attachment-unavailable')).length, 1);
  assert.equal(findAll(drawer, byAttr('data-moss-legacy-review', 'old')).length, 1);
  assert.equal(findAll(drawer, (node) => /verify|tasks-review|tasks-reopen/i.test(String(node.props['data-moss-action'] ?? ''))).length, 0);
  controller.toggleExpanded('detail');
  tree = renderPanel(controller.getState(), controller);
  drawer = findAll(tree, byAttr('data-moss-drawer', 'm1'))[0];
  const detailPre = findAll(drawer, (node) => node.tag === 'pre' && node.props.className?.includes('moss-pre')).find((node) => textOf(node).startsWith('长长长'));
  assert.equal(detailPre.props.className.includes('is-collapsed'), false);
  controller.setUiContainerWidth(390);
  tree = renderPanel(controller.getState(), controller);
  drawer = findAll(tree, byAttr('data-moss-drawer', 'm1'))[0];
  assert.equal(drawer.props['data-moss-drawer-mode'], 'narrow');
  assert.equal(drawer.props['data-moss-drawer-fullscreen'], 'true');
  assert.equal(textOf(findAll(drawer, byAttr('data-moss-drawer-close'))[0]).includes('返回'), true);
  findAll(drawer, byAttr('data-moss-drawer-close'))[0].props.onClick();
  assert.equal(controller.getState().drawerOpen, false);
  assert.equal(findAll(renderPanel(controller.getState(), controller), byAttr('data-moss-drawer')).length, 0);
  controller.stop();
  controller.dispose();
});

test('drawer detail error, inline attachment failure and action buttons are rendered', async () => {
  let failDetail = true;
  const tools = fakeTools({
    dmt_detail(args) {
      if (args.sections?.length === 1 && args.sections[0] === 'attachments') throw uiError('read_model_stale', undefined, { retryable: true, status: 503 });
      if (failDetail) throw uiError('read_model_stale', undefined, { retryable: true, status: 503 });
      return detailBody({ attachments: { items: [attachmentItem('att-1')], nextCursor: 'next', hasMore: true, truncated: true } });
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: [card('m1', { attachmentsCount: 1 })] })).events, tools });
  await controller.start();
  await controller.openTask('m1');
  let tree = renderPanel(controller.getState(), controller);
  assert.equal(findAll(tree, byAttr('data-moss-detail-error', 'read_model_stale')).length, 1);
  assert.equal(findAll(tree, byAttr('data-moss-detail-retry')).length, 1);
  failDetail = false;
  await controller.retryDetail();
  await controller.loadMoreAttachments();
  tree = renderPanel(controller.getState(), controller);
  assert.equal(findAll(tree, byAttr('data-moss-attachments-error', 'read_model_stale')).length, 1);
  assert.equal(findAll(tree, byAttr('data-moss-attachment-row', 'att-1')).length, 1);
  const actionKinds = findAll(tree, byAttr('data-moss-action')).map((node) => node.props['data-moss-action']);
  for (const expected of ['start', 'submit', 'block', 'arrange', 'edit', 'delay', 'move', 'remove']) assert.equal(actionKinds.includes(expected), true, expected);
  assert.equal(actionKinds.includes('accept'), false);
  assert.equal(actionKinds.includes('archive'), false);
  await controller.performAction('comment', { taskId: 'm1', text: 'x' }).catch(() => {});
  controller.stop();
  controller.dispose();
});

test('dialog renders fields, confirmation step, inline errors, and never exposes verify buttons', async () => {
  const tools = fakeTools({ dmt_remove(args) { throw uiError('revision_conflict', undefined, { retryable: false }); } });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: boardCards() })).events, tools, autoRefreshOnWrite: false });
  await controller.start();
  controller.openAction('remove', { taskId: 'm1', presets: { reason: '重复' } });
  let tree = renderPanel(controller.getState(), controller);
  let dialog = findAll(tree, byAttr('data-moss-dialog', 'remove'))[0];
  assert.ok(dialog);
  assert.equal(dialog.props.role, 'dialog');
  assert.equal(dialog.props['aria-modal'], 'true');
  assert.equal(findAll(dialog, byAttr('data-moss-dialog-field', 'reason')).length, 1);
  assert.equal(findAll(dialog, byAttr('data-moss-dialog-confirm')).length, 0);
  assert.equal(textOf(findAll(dialog, byAttr('data-moss-dialog-submit'))[0]), '确定');
  await controller.submitDialog();
  tree = renderPanel(controller.getState(), controller);
  dialog = findAll(tree, byAttr('data-moss-dialog', 'remove'))[0];
  assert.equal(findAll(dialog, byAttr('data-moss-dialog-confirm')).length, 1);
  assert.equal(textOf(findAll(dialog, byAttr('data-moss-dialog-submit'))[0]), '确认删除');
  assert.equal(textOf(findAll(dialog, byAttr('data-moss-dialog-confirm'))[0]).includes('确认删除此任务'), true);
  await controller.submitDialog();
  tree = renderPanel(controller.getState(), controller);
  dialog = findAll(tree, byAttr('data-moss-dialog', 'remove'))[0];
  assert.ok(dialog);
  assert.equal(findAll(dialog, byAttr('data-moss-dialog-error', 'revision_conflict')).length, 1);
  assert.equal(controller.getState().dialog.busy, false);
  findAll(dialog, byAttr('data-moss-dialog-cancel'))[0].props.onClick();
  assert.equal(controller.getState().dialog, null);
  controller.stop();
  controller.dispose();
});

test('discussion drawer shows summary, options and disposition actions', async () => {
  const tools = fakeTools({
    dmt_discussion_read: {
      hasBoard: true,
      round: { round: 3, title: '选择方案', intro: '需要用户确认', status: 'open' },
      counts: { items: 2, answers: 1, resolved: 0 },
      pendingCount: 1,
      awaitingLeaderCount: 1,
      items: [
        { id: 'i1', title: '选项题', context: '上下文', selection: 'single', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], answer: null, disposition: null },
        { id: 'i2', title: '已答题', selection: 'single', options: [{ id: 'x', label: 'X' }], answer: 'x', disposition: null }
      ]
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ discussion: { available: true, hasActiveRound: true, round: 3, revision: 2, pendingCount: 1 } })).events, tools });
  await controller.start();
  await controller.openDiscussion();
  const tree = renderPanel(controller.getState(), controller);
  const panel = findAll(tree, byAttr('data-moss-discussion'))[0];
  assert.ok(panel);
  assert.equal(findAll(panel, byAttr('data-moss-discussion-item', 'i1')).length, 1);
  assert.equal(findAll(panel, byAttr('data-moss-discussion-option', 'a')).length, 1);
  assert.equal(findAll(panel, byAttr('data-moss-discussion-option', 'x')).length, 0);
  assert.equal(findAll(panel, byAttr('data-moss-discussion-resolve', 'i2')).length, 1);
  assert.equal(findAll(panel, byAttr('data-moss-discussion-keep', 'i2')).length, 1);
  assert.equal(findAll(panel, byAttr('data-moss-discussion-remove', 'i2')).length, 1);
  assert.equal(findAll(panel, byAttr('data-moss-discussion-answer-value', 'i2')).length, 1);
  findAll(panel, byAttr('data-moss-discussion-option', 'a'))[0].props.onClick();
  await waitFor(() => controller.getState().action.error?.code === 'tool_not_found');
  assert.equal(controller.getState().action.failed.intent, 'discussionWrite');
  controller.closeDiscussion();
  controller.stop();
  controller.dispose();
});
