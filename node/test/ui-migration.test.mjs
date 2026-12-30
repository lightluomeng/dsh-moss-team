import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserMigrationClient, createMigrationController, MigrationUiError, normalizeMigrationStatus, normalizeMigrationPromptResult, normalizeMigrationDeleteReceipt } from '../ui/index.js';
import { renderMigrationView } from '../ui/migration-view.js';
import { mountMigrationPanel, MIGRATION_CSS } from '../ui/migration-dom.js';
import { createMigrationPanel } from '../ui/index.js';

const HASH = 'a'.repeat(64);
const TOKEN = 'T'.repeat(43);
const ITEM_A = { path: '.moss-team/tasks.jsonl', role: 'legacy_tasks', format: 'jsonl', label: '旧任务', sizeBytes: 120 };
const ITEM_B = { path: '.moss-team/tasks.meta.json', role: 'legacy_meta', format: 'json', label: '旧元数据', sizeBytes: 40 };

function status(overrides = {}) {
  return {
    teamId: 'team-a', detected: true, corrupt: false, countKnown: true, unfinishedCount: 2,
    promptText: '检测到旧格式任务数据（2 个未完成任务）。', promptHash: HASH,
    items: [ITEM_A, ITEM_B], scanRevision: HASH,
    confirmation: { token: TOKEN, expiresAtMs: 100_000 },
    state: { promptedAtMs: null, sentAtMs: null, sent: false, failed: false, lastFailure: null, promptHash: null, deliveryId: null },
    warnings: [], blocking: false, newDatabaseDetected: false,
    ...overrides,
  };
}
function promptReceipt(extra = {}) {
  return { ok: true, sent: true, duplicate: false, alreadySent: false, replayed: false, executed: true, promptHash: HASH, requestId: 'req-1', deliveryId: 'delivery-1', sentAtMs: 5, promptedAtMs: 5, mode: 'queue', sourceKind: 'user', auditSinkFailed: false, ...extra };
}
function deleteReceipt(extra = {}) {
  return { ok: true, partial: false, executed: true, alreadyDeleted: false, replayed: false, deleted: [ITEM_A.path, ITEM_B.path], alreadyAbsent: [], failed: [], remaining: [], commandId: 'ui-1', confirmationId: 'conf-1', auditSinkFailed: false, statePersistFailed: false, ...extra };
}
function response(statusCode, body) { return new Response(JSON.stringify(body), { status: statusCode, headers: { 'content-type': 'application/json' } }); }

function walk(node, visit) { if (!node || typeof node !== 'object') return; if (Array.isArray(node)) { for (const c of node) walk(c, visit); return; } visit(node); if (node.children) for (const c of node.children) walk(c, visit); }
function findAll(root, pred) { const out = []; walk(root, (n) => { if (n.props && pred(n)) out.push(n); }); return out; }
const byAttr = (name, value) => (n) => value === undefined ? n.props[name] !== undefined : n.props[name] === value;
const textOf = (node) => { if (node === null || node === undefined) return ''; if (typeof node === 'string' || typeof node === 'number') return String(node); if (Array.isArray(node)) return node.map(textOf).join(''); if (Object.prototype.hasOwnProperty.call(node, 'text')) return node.text; return (node.children ?? []).map(textOf).join(''); };

function fakeClient({ current = status(), sendPromptImpl = undefined, deleteImpl = undefined } = {}) {
  const calls = [];
  let currentStatus = current;
  return {
    calls,
    async getStatus() { calls.push({ op: 'status' }); return currentStatus; },
    async sendPrompt(req) { calls.push({ op: 'prompt', req }); if (sendPromptImpl) return sendPromptImpl(req, calls); currentStatus = { ...currentStatus, state: { ...currentStatus.state, sent: true, sentAtMs: 5, promptedAtMs: 5 } }; return promptReceipt(); },
    async deleteLegacy(req) { calls.push({ op: 'delete', req }); if (deleteImpl) return deleteImpl(req, calls, (next) => { currentStatus = next; }); return deleteReceipt(); },
    setStatus(next) { currentStatus = next; },
  };
}

test('migration client calls fixed routes with same-origin JSON and maps server/local errors', async () => {
  const calls = [];
  const client = createBrowserMigrationClient({ teamId: 'team-a', fetchImpl: async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/status')) return response(200, status());
    if (url.includes('/prompt')) return response(200, promptReceipt());
    if (url.includes('/delete')) return response(200, deleteReceipt());
    return response(404, { error: { code: 'not_found', retryable: false } });
  } });
  const st = await client.getStatus();
  assert.equal(st.detected, true);
  assert.equal(st.items.length, 2);
  assert.equal(st.items[0].path, ITEM_A.path);
  assert.equal(calls[0].url, '/moss-team/client/migration/status?teamId=team-a');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers.authorization, undefined);
  assert.equal(calls[0].init.headers.cookie, undefined);
  const sent = await client.sendPrompt({ commandId: 'ui-cmd-1' });
  assert.equal(sent.sent, true);
  assert.equal(sent.executed, true);
  assert.equal(calls[1].url, '/moss-team/client/migration/prompt?teamId=team-a');
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[1].init.body), { confirmed: true, commandId: 'ui-cmd-1', resend: false });
  const deleted = await client.deleteLegacy({ commandId: 'ui-cmd-2', confirmationToken: TOKEN });
  assert.equal(deleted.ok, true);
  assert.deepEqual(deleted.deleted, [ITEM_A.path, ITEM_B.path]);
  assert.deepEqual(JSON.parse(calls[2].init.body), { confirmed: true, commandId: 'ui-cmd-2', confirmationToken: TOKEN });
  assert.equal(calls[2].url, '/moss-team/client/migration/delete?teamId=team-a');
  await assert.rejects(() => client.sendPrompt({ confirmed: false, commandId: 'ui-cmd-3' }), (e) => e instanceof MigrationUiError && e.code === 'confirm_required');
  await assert.rejects(() => client.deleteLegacy({ confirmed: true, commandId: 'ui-cmd-3', confirmationToken: 'bad' }), (e) => e.code === 'confirmation_invalid');
  assert.throws(() => createBrowserMigrationClient({ teamId: '../bad', fetchImpl: async () => response(200, {}) }), (e) => e.code === 'invalid_team');

  const expired = createBrowserMigrationClient({ teamId: 'team-a', fetchImpl: async () => response(409, { error: { code: 'confirmation_expired', retryable: false } }) });
  await assert.rejects(() => expired.deleteLegacy({ commandId: 'ui-cmd-4', confirmationToken: TOKEN }), (e) => e instanceof MigrationUiError && e.code === 'confirmation_expired' && e.status === 409 && e.retryable === false);
  const invalid = createBrowserMigrationClient({ teamId: 'team-a', fetchImpl: async () => response(200, { nonsense: true }) });
  await assert.rejects(() => invalid.getStatus(), (e) => e.code === 'invalid_response' && /迁移服务返回的数据无法识别/.test(e.message));
  const pendingFetch = async (_url, init) => { if (init.signal.aborted) throw new DOMException('aborted', 'AbortError'); return new Promise((_resolve, reject) => { init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); }); };
  const timeout = createBrowserMigrationClient({ teamId: 'team-a', timeoutMs: 20, fetchImpl: pendingFetch });
  await assert.rejects(() => timeout.getStatus(), (e) => e.code === 'timeout' && e.retryable === true);
  const aborted = new AbortController(); aborted.abort();
  const cancelClient = createBrowserMigrationClient({ teamId: 'team-a', fetchImpl: pendingFetch });
  await assert.rejects(() => cancelClient.getStatus({ signal: aborted.signal }), (e) => e.code === 'cancelled');
});

test('migration controller: refresh, send prompt/retry same commandId, confirm/cancel delete, stale/partial handling', async () => {
  const client = fakeClient();
  let now = 50_000;
  let seq = 0;
  const ctrl = createMigrationController({ teamId: 'team-a', client, now: () => now, generateId: () => 'cmd-' + (++seq) });
  assert.equal(ctrl.getState().available, true);
  assert.equal(await ctrl.refresh(), true);
  assert.equal(ctrl.getState().phase, 'ready');
  assert.equal(ctrl.getState().status.detected, true);
  const receipt = await ctrl.sendPrompt();
  assert.equal(receipt.sent, true);
  const promptCall = client.calls.find((c) => c.op === 'prompt');
  assert.deepEqual(promptCall.req, { confirmed: true, commandId: 'ui-cmd-1', resend: false });
  assert.equal(ctrl.getState().prompt.error, null);
  assert.equal(ctrl.getState().prompt.failedCommand, null);

  // retryable send failure retains commandId + resend for retry
  let failOnce = true;
  const retryClient = fakeClient({ sendPromptImpl: async (req) => { if (failOnce) { failOnce = false; throw new MigrationUiError('prompt_timeout', { retryable: true }); } return promptReceipt(); } });
  let seq2 = 0;
  const retryCtrl = createMigrationController({ teamId: 'team-a', client: retryClient, now: () => 50_000, generateId: () => 'r-' + (++seq2) });
  await retryCtrl.refresh();
  assert.equal(await retryCtrl.sendPrompt(), null);
  const failed = retryCtrl.getState().prompt.failedCommand;
  assert.equal(failed.id, 'ui-r-1');
  assert.equal(failed.resend, false);
  assert.equal(retryCtrl.getState().prompt.error.code, 'prompt_timeout');
  const retryReceipt = await retryCtrl.sendPrompt();
  assert.equal(retryReceipt.sent, true);
  assert.deepEqual(retryClient.calls.filter((c) => c.op === 'prompt').map((c) => c.req), [{ confirmed: true, commandId: 'ui-r-1', resend: false }, { confirmed: true, commandId: 'ui-r-1', resend: false }]);

  // delete dialog confirmation, cancel, expiry, success
  assert.equal(ctrl.openDeleteDialog(), true);
  assert.equal(ctrl.getState().delete.dialog.items.length, 2);
  assert.equal(ctrl.cancelDelete(), true);
  assert.equal(ctrl.getState().delete.dialog, null);
  now = 100_000;
  assert.equal(ctrl.openDeleteDialog(), false);
  assert.equal(ctrl.getState().delete.error.code, 'confirmation_expired');
  now = 50_000;
  const client2 = fakeClient({ deleteImpl: async (_req, _calls, setStatus) => { setStatus(status({ detected: false, items: [], confirmation: null, countKnown: false, unfinishedCount: null, promptText: null, promptHash: null })); return deleteReceipt(); } });
  const ctrl2 = createMigrationController({ teamId: 'team-a', client: client2, now: () => 50_000, generateId: () => 'd-1' });
  await ctrl2.refresh();
  assert.equal(ctrl2.openDeleteDialog(), true);
  const delReceipt = await ctrl2.confirmDelete();
  assert.equal(delReceipt.ok, true);
  const delCall = client2.calls.find((c) => c.op === 'delete');
  assert.deepEqual(delCall.req, { confirmed: true, commandId: 'ui-d-1', confirmationToken: TOKEN });
  assert.equal(ctrl2.getState().delete.dialog, null);
  assert.equal(ctrl2.getState().status.detected, false);

  // stale token closes dialog and surfaces typed error
  const staleClient = fakeClient({ deleteImpl: async () => { throw new MigrationUiError('confirmation_stale', { retryable: false, status: 409 }); } });
  const ctrl3 = createMigrationController({ teamId: 'team-a', client: staleClient, now: () => 50_000, generateId: () => 's-1' });
  await ctrl3.refresh(); ctrl3.openDeleteDialog();
  assert.equal(await ctrl3.confirmDelete(), null);
  assert.equal(ctrl3.getState().delete.dialog, null);
  assert.equal(ctrl3.getState().delete.error.code, 'confirmation_stale');

  // partial receipt remains explicit and retryable
  const partialReceipt = deleteReceipt({ ok: false, partial: true, deleted: [ITEM_A.path], failed: [{ path: ITEM_B.path, code: 'file_busy', message: '占用', retryable: true }], remaining: [ITEM_B] });
  const partialClient = fakeClient({ deleteImpl: async () => partialReceipt });
  const ctrl4 = createMigrationController({ teamId: 'team-a', client: partialClient, now: () => 50_000, generateId: () => 'p-1' });
  await ctrl4.refresh(); ctrl4.openDeleteDialog();
  const partial = await ctrl4.confirmDelete();
  assert.equal(partial.ok, false);
  assert.equal(partial.partial, true);
  assert.equal(ctrl4.getState().delete.error.code, 'delete_partial');
  assert.equal(ctrl4.getState().delete.receipt.deleted[0], ITEM_A.path);

  // unavailable client stays explicit
  const missing = createMigrationController({ teamId: 'team-a' });
  assert.equal(await missing.refresh(), false);
  assert.equal(missing.getState().error.code, 'migration_unavailable');
});

test('migration view renders banner/template/count, corrupted unknown count, delete dialog and partial receipt', () => {
  const client = fakeClient();
  const ctrl = createMigrationController({ teamId: 'team-a', client, now: () => 50_000, generateId: () => 'v-1' });
  return ctrl.refresh().then(() => {
    const actions = { refresh: () => {}, sendPrompt: () => {}, openDeleteDialog: () => {}, cancelDelete: () => {}, confirmDelete: () => {} };
    const tree = renderMigrationView(ctrl.getState(), actions);
    assert.equal(findAll(tree, byAttr('data-moss-migration')).length, 1);
    assert.equal(findAll(tree, byAttr('data-moss-migration-banner')).length, 1);
    assert.equal(findAll(tree, byAttr('data-moss-migration-count'))[0].props['data-moss-migration-count'], '2');
    assert.match(textOf(findAll(tree, byAttr('data-moss-migration-template'))[0]), /2 个未完成任务/);
    const send = findAll(tree, byAttr('data-moss-migration-send'))[0];
    assert.equal(send.props.disabled, false);
    assert.equal(send.props.title.includes('不会执行工具、导入旧数据或修改任务板'), true);
    assert.ok(send.props.onClick);
    const del = findAll(tree, byAttr('data-moss-migration-delete'))[0];
    assert.equal(Boolean(del.props.disabled), false);

    // corrupt + unknown count, no confirmation -> delete disabled, no guessed count
    const state = ctrl.getState();
    state.status = status({ corrupt: true, countKnown: false, unfinishedCount: null, confirmation: null });
    const tree2 = renderMigrationView(state, actions);
    const banner = findAll(tree2, byAttr('data-moss-migration-banner'))[0];
    assert.equal(banner.props['data-moss-migration-count'], 'unknown');
    assert.equal(banner.props['data-moss-migration-corrupt'], 'true');
    assert.equal(findAll(tree2, byAttr('data-moss-migration-unknown-count')).length, 1);
    assert.equal(Boolean(findAll(tree2, byAttr('data-moss-migration-delete'))[0].props.disabled), true);

    // dialog with confirm items and cancel/confirm handlers
    state.status = status();
    assert.equal(ctrl.openDeleteDialog(), true);
    const clicked = [];
    const tree3 = renderMigrationView(state, { ...actions, cancelDelete: () => clicked.push('cancel'), confirmDelete: () => clicked.push('confirm') });
    assert.equal(findAll(tree3, byAttr('data-moss-migration-dialog')).length, 1);
    assert.equal(findAll(tree3, byAttr('data-moss-migration-confirm-item')).length, 2);
    findAll(tree3, byAttr('data-moss-migration-confirm-delete'))[0].props.onClick();
    findAll(tree3, byAttr('data-moss-migration-cancel', 'button'))[0].props.onClick();
    assert.deepEqual(clicked, ['confirm', 'cancel']);

    // partial receipt display: deleted list, failed reason, remaining, audit warning, retry
    state.delete.dialog = null;
    state.delete.receipt = deleteReceipt({ ok: false, partial: true, deleted: [ITEM_A.path], failed: [{ path: ITEM_B.path, code: 'file_busy', message: '占用', retryable: true }], remaining: [ITEM_B], auditSinkFailed: true });
    state.delete.error = new MigrationUiError('delete_partial', { retryable: true });
    const tree4 = renderMigrationView(state, actions);
    assert.equal(findAll(tree4, byAttr('data-moss-migration-delete-result', 'partial')).length, 1);
    assert.equal(findAll(tree4, byAttr('data-moss-migration-deleted')).length, 1);
    assert.equal(findAll(tree4, byAttr('data-moss-migration-failed', ITEM_B.path)).length, 1);
    assert.equal(findAll(tree4, byAttr('data-moss-migration-remaining')).length, 1);
    assert.equal(findAll(tree4, byAttr('data-moss-migration-delete-audit-warning')).length, 1);
    assert.equal(findAll(tree4, byAttr('data-moss-migration-delete-retry')).length, 1);
    assert.match(textOf(tree4), /部分旧文件未删除/);
  });
});

function fakeDom() {
  const doc = {};
  const make = (tag) => {
    const el = {
      nodeType: 1, tagName: String(tag).toUpperCase(), ownerDocument: doc, _attrs: new Map(), children: [], parentNode: null, style: {}, listeners: {}, disabled: false, textContent: '',
      setAttribute(k, v) { this._attrs.set(k, String(v)); }, getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }, removeAttribute(k) { this._attrs.delete(k); }, hasAttribute(k) { return this._attrs.has(k); },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
      replaceChildren(...nodes) { for (const c of this.children) c.parentNode = null; this.children = []; for (const n of nodes) { if (n !== undefined && n !== null) { n.parentNode = this; this.children.push(n); } } },
      remove() { if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); this.parentNode = null; } },
      addEventListener(name, fn) { (this.listeners[name] ??= []).push(fn); }, removeEventListener() {},
      click() { for (const fn of this.listeners.click ?? []) fn({ preventDefault() {}, stopPropagation() {} }); },
      get textContentAll() { return this.textContent + this.children.map((c) => c.textContentAll ?? c.textContent ?? '').join(''); },
      set textContentAll(v) {},
    };
    return el;
  };
  doc.createElement = (tag) => { const el = make(tag); Object.defineProperty(el, 'textContent', { get() { return el._text ?? ''; }, set(v) { el._text = String(v); }, configurable: true }); return el; };
  doc.createTextNode = (text) => ({ nodeType: 3, textContent: String(text), parentNode: null });
  doc.documentElement = make('html'); doc.head = make('head'); doc.documentElement.appendChild(doc.head);
  doc.querySelector = (sel) => sel === 'style[data-moss-migration-styles]' ? (doc.head.children.find((c) => c.tagName === 'STYLE' && c.hasAttribute('data-moss-migration-styles')) ?? null) : null;
  return doc;
}
function collectAttrs(node, attr, out = []) { if (!node || typeof node !== 'object') return out; if (node._attrs?.has(attr)) out.push(node); for (const c of node.children ?? []) collectAttrs(c, attr, out); return out; }
function collectText(node) { if (node === null || node === undefined) return ''; if (typeof node === 'string' || typeof node === 'number') return String(node); if (Array.isArray(node)) return node.map(collectText).join(''); return String(node._text ?? node.textContent ?? '') + (node.children ?? []).map(collectText).join(''); }

test('migration DOM mount injects styles, renders actions, auto-refreshes, and cleans up on unmount', async () => {
  const doc = fakeDom();
  const container = doc.createElement('div');
  const client = fakeClient();
  const ctrl = createMigrationController({ teamId: 'team-a', client, now: () => 50_000, generateId: () => 'm-1' });
  const mounted = mountMigrationPanel(container, ctrl, { document: doc, autoStart: true });
  await new Promise((r) => setTimeout(r, 20));
  const style = doc.head.children.find((c) => c.tagName === 'STYLE' && c.hasAttribute('data-moss-migration-styles'));
  assert.ok(style);
  assert.ok(style.textContent.includes('.moss-migration-panel'));
  assert.ok(style.textContent.includes(MIGRATION_CSS));
  assert.equal(client.calls.filter((c) => c.op === 'status').length >= 1, true);
  assert.equal(collectAttrs(container, 'data-moss-migration').length, 1);
  assert.match(collectText(container), /检测到旧格式任务数据/);
  const sendButtons = collectAttrs(container, 'data-moss-migration-send');
  assert.equal(sendButtons.length, 1);
  sendButtons[0].click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(client.calls.some((c) => c.op === 'prompt' && c.req.confirmed === true), true);
  assert.equal(collectAttrs(container, 'data-moss-migration-sent').length, 1);
  mounted.unmount();
  assert.equal(container.children.length, 0);
  assert.equal(doc.head.children.filter((c) => c.hasAttribute('data-moss-migration-styles')).length, 0);
});

test('createMigrationPanel composes browser client, controller and mount helper', async () => {
  const app = createMigrationPanel({ teamId: 'team-a', fetchImpl: async () => response(200, status()), generateId: () => 'app-1' });
  assert.equal(typeof app.client.getStatus, 'function');
  assert.equal(typeof app.controller.refresh, 'function');
  assert.equal(typeof app.mount, 'function');
  await app.controller.refresh();
  assert.equal(app.controller.getState().phase, 'ready');
  app.controller.dispose();
});
