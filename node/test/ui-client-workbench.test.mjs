import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'client-bundle.js'), 'utf8');

test('sidebar wordmark is a legacy suffix after the title, not a leading prefix', () => {
  assert.equal(source.includes('register("sidebar.session.row.leading"'), false);
  assert.ok(source.includes('data-moss-team-wordmark-mode", "bridge"'));
  assert.ok(source.includes('title.nextElementSibling'));
  assert.ok(source.includes('row.insertBefore(mark, title.nextSibling)'));
  assert.ok(source.includes('>[data-moss-team-title="moss-team"]{flex:0 1 auto!important;margin-right:0!important;min-width:0!important;overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important}'));
  assert.ok(source.includes('[data-moss-team-wordmark-mode="bridge"]{display:inline-flex;align-items:center;justify-content:flex-start;flex:1 0 auto;min-width:0;height:20px;margin:0;padding:0 6px 0 5px'));
  assert.ok(source.includes('transform:skewX(-9deg)'));
  assert.equal(source.includes('register("sidebar.session.row.leading", "moss-team.session-row-wordmark"'), false);
});

test('task workbench contains six legacy stat cards and view controls', () => {
  for (const label of ['在做', '待办', '阻塞', '已处理', '容器', '空容器']) assert.ok(source.includes(`["${label}"`), `missing stat ${label}`);
  for (const attr of ['data-moss-stat-grid', 'data-moss-view-flat', 'data-moss-view-tree', 'data-moss-expand-all', 'data-moss-collapse-all', 'data-moss-filter', 'data-moss-activity-toggle']) assert.ok(source.includes(attr), `missing ${attr}`);
});

test('task rows expose meta/status/agent/menu and full detail page', () => {
  for (const attr of ['data-moss-list-header', 'data-moss-task-caret', 'data-moss-task-open', 'data-moss-task-item-agent', 'data-moss-task-more', 'data-moss-task-menu', 'data-moss-task-action', 'data-moss-task-detail-page', 'data-moss-detail-back', 'data-moss-detail-block']) assert.ok(source.includes(attr), `missing ${attr}`);
  assert.ok(source.includes('W" + String(item.weight == null ? "-" : item.weight) + " · " + wbKindLabel(item.kind)'));
  assert.ok(source.includes('标记受阻'));
  assert.ok(source.includes('dmt_block'));
});

test('legacy header/events/settings gear and Leader dialog placement are present', () => {
  for (const attr of ['data-moss-wb-tab', 'data-moss-events-title', 'data-moss-events-empty', 'data-moss-cooperative-toggle', 'data-moss-discussion-entry', 'data-moss-open-settings', 'data-moss-gear-icon', 'data-moss-settings-title', 'data-moss-settings-field', 'data-moss-settings-save', 'data-moss-settings-reload', 'data-moss-settings-copy', 'data-moss-settings-backup', 'data-moss-team-model-trigger', 'data-moss-team-model-dialog', 'data-moss-team-model-close', 'conversation.input.activity']) assert.ok(source.includes(attr), `missing ${attr}`);
  assert.ok(source.includes('全板事件流 · 最近 24 小时'));
  assert.ok(source.includes('最近 24 小时没有事件；更早的历史请打开具体节点看它的时间线。'));
  assert.ok(source.includes('MOSS 团队设置'));
  assert.ok(source.includes('MossModePanel'));
  assert.equal(source.includes('["leader", "Leader 模式"]'), false);
  assert.equal(source.includes('data-moss-wb-tab": "leader"'), false);
  assert.ok(source.includes('h(MossGlyph, { size: 20 })'));
  assert.ok(source.includes('h(MossModePanel, { sessionId: props.sid })'));
  assert.ok(source.includes('viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8'));
  assert.ok(source.includes('M19.4 15a1.65 1.65 0 0 0 .33 1.82'));
});

test('workbench uses real owner tools and responsive/dark variables without legacy write shortcuts', () => {
  for (const tool of ['dmt_summary', 'dmt_list', 'dmt_detail', 'dmt_events', 'dmt_discussion_read', 'dmt_discussion_write']) assert.ok(source.includes(`"${tool}"`), `missing ${tool}`);
  assert.equal(source.includes('data-moss-task-create-btn'), false);
  assert.equal(source.includes('data-moss-new-toggle'), false);
  assert.ok(source.includes('data-moss-tool-icon'));
  assert.ok(source.includes('M11.5h1') || source.includes('M2.5 4.5h1'));
  assert.ok(source.includes('data-moss-discussion-overlay'));
  assert.ok(source.includes('data-moss-discussion-dialog'));
  for (const attr of ['data-moss-discussion-submit-all', 'data-moss-discussion-footer', 'data-moss-discussion-footer-hint', 'data-moss-discussion-action', 'data-moss-discussion-note', 'data-moss-discussion-draft-status', 'data-moss-discussion-item-dirty', 'data-moss-discussion-choices', 'data-moss-discussion-saved', 'data-moss-discussion-footer-close']) assert.ok(source.includes(attr), `missing ${attr}`);
  for (const removed of ['data-moss-discussion-publish', 'data-moss-discussion-submit-answer', 'data-moss-discussion-resolve', 'data-moss-discussion-keep', 'data-moss-discussion-remove', 'data-moss-discussion-add-submit']) assert.equal(source.includes(removed), false, `unexpected ${removed}`);
  assert.ok(source.includes('data-moss-discussion-round'));
  assert.ok(source.includes('创建团队备份') === false);
  assert.ok(source.includes('grid-template-columns:repeat(3,minmax(0,1fr))'));
  assert.ok(source.includes('body[data-ds-dark-theme] .moss-wb'));
  assert.ok(source.includes('focus-visible'));
  assert.ok(source.includes('"data-moss-detail-start"'));
  assert.ok(source.includes('"data-moss-detail-submit"'));
});

test('review fixes: legal block payload, settings proof, real copy/backup, menu keyboard/actions, event filter', () => {
  assert.ok(!source.includes('blockedBy'));
  assert.ok(source.includes('"data-moss-detail-block"'));
  assert.ok(source.includes('runAction("dmt_block", { id: detail.id, reason: text, waitFor: ["user"] }, "已标记受阻")'));
  assert.ok(source.includes('runAction("dmt_block", { id: m.id, reason: reason, waitFor: ["user"] }, "已标记受阻")'));
  assert.ok(source.includes('x-moss-leader-session-id'));
  assert.ok(source.includes('navigator.clipboard.writeText(JSON.stringify(settings.values))'));
  assert.ok(source.includes('.catch(function (e) {') && source.includes('复制失败：'));
  assert.ok(source.includes('/moss-team/client/ops/backups?teamId='));
  assert.ok(source.includes('/verify?teamId='));
  assert.ok(source.includes('备份已创建并校验'));
  assert.ok(source.includes('document.addEventListener("keydown", onKey, true)'));
  assert.ok(source.includes('wbMenuNav'));
  assert.ok(source.includes('data-moss-discussion-view'));
  assert.ok(source.includes('data-moss-review-view'));
  assert.ok(source.includes('data-moss-events-type-option') === false);
  assert.ok(source.includes('selectOption') === false);
  assert.ok(source.includes('h("select", { "data-moss-events-filter": true'));
  assert.ok(source.includes('data-moss-events-filter-clear'));
  assert.ok(source.includes('analysis: "分析", report: "报告"'));
});

test('legacy status SVG icons and button border/active grammar are copied verbatim', () => {
  const legacy = fs.readFileSync(path.join(root, 'dsh-ui', 'legacy-client.js'), 'utf8');
  const blockDoc = 'M18.35 8.3A4.9 4.9 0 0 0 12.6 13Q10.8 14.1 10.8 16.65v3q0 1 .5 2H5.2a2.6 2.6 0 0 1-2.6-2.6V5a2.6 2.6 0 0 1 2.6-2.6h10.55a2.6 2.6 0 0 1 2.6 2.6ZM6.8000 6.3000L13.0000 6.3000a0.85 0.85 0 0 1 -0.0000 1.7000L6.8000 8.0000a0.85 0.85 0 0 1 0.0000 -1.7000ZM6.8000 10.3500L9.3500 10.3500a0.85 0.85 0 0 1 -0.0000 1.7000L6.8000 12.0500a0.85 0.85 0 0 1 0.0000 -1.7000Z';
  const blockLock = 'M14 14.6v-1.85a3.375 3.375 0 0 1 6.75 0v1.85h-1.8v-1.85a1.575 1.575 0 0 0-3.15 0v1.85Z';
  const userDoc = 'M2.05 20.85V5.4a2.65 2.65 0 0 1 2.65-2.65h14.6a2.65 2.65 0 0 1 2.65 2.65v5.15a5.4 5.4 0 0 0-9.05 5.9q-2.1 1.1-2.7 3.15H8l-4.32 2.25q-1.63.84-1.63-1ZM6.6500 6.5500L12.1500 6.5500a0.85 0.85 0 0 1 -0.0000 1.7000L6.6500 8.2500a0.85 0.85 0 0 1 0.0000 -1.7000ZM6.6500 10.5000L9.1000 10.5000a0.85 0.85 0 0 1 -0.0000 1.7000L6.6500 12.2000a0.85 0.85 0 0 1 0.0000 -1.7000Z';
  const userBadge = 'M12.05 20.92c.4-1.86 2.45-2.95 5.1-2.95s4.7 1.09 5.1 2.95a.9.9 0 0 1-.88 1.08h-8.44a.9.9 0 0 1-.88-1.08Z';
  const mailbox = 'M10.5571 13.423C11.017 13.6907 11.5069 13.823 12.005 13.823C12.5023 13.823 12.9921 13.6906 13.4231 13.4405L22.15 7.88288V18C22.15 19.1874 21.1874 20.15 20 20.15H3.99998C2.81258 20.15 1.84998 19.1874 1.84998 18V7.88198L10.5571 13.423ZM22.1464 5.92908L12.5658 12.0312C12.4151 12.1178 12.2108 12.173 12.005 12.173C11.7983 12.173 11.594 12.1179 11.4141 12.0135L1.85358 5.92858C1.88918 4.77388 2.83668 3.84998 3.99998 3.84998H20C21.1635 3.84998 22.1111 4.77418 22.1464 5.92908Z';
  for (const pathText of [blockDoc, blockLock, userDoc, userBadge, mailbox]) {
    assert.ok(legacy.includes(pathText), 'expected legacy SVG path missing');
    assert.ok(source.includes(pathText), 'copied SVG path drifted: ' + pathText.slice(0, 24));
  }
  for (const text of ['LegacyBlockIcon', 'LegacyUserIcon', 'LegacyMailboxIcon', 'data-moss-icon": "block"', 'data-moss-icon": "user"', 'data-moss-icon": "mailbox"', 'data-moss-event-block-mark', 'data-moss-mailbox-mark', 'data-moss-block-mark', 'data-moss-user-mark', 'width: "1.35em", height: "1.35em", color: "#8c2f1e"', 'width: "1.35em", height: "1.35em", color: "#a16207"', 'background:#475569', 'body[data-ds-dark-theme] .moss-wb-mailbox-mark{background:transparent}', 'background:#fefce8', 'background:#fdecea']) assert.ok(source.includes(text), 'missing ' + text);
  assert.equal(source.includes('"⛔"'), false);
  for (const text of ['--wb-ctl-border:var(--dsw-alias-border-l1', '--wb-ctl-active-bg:', '--wb-ctl-halo:', 'border:1px solid var(--wb-ctl-border)!important', 'border-radius:4px!important', 'box-shadow:var(--wb-ctl-halo)!important', 'border-color:var(--wb-ctl-border)!important', 'data-moss-team-model-trigger]{border:1px solid']) assert.ok(source.includes(text), 'missing button rule ' + text);
  assert.ok(source.includes('.moss-wb-status-cell{display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:72px'));
  assert.ok(source.includes('@media (max-width:640px){.moss-wb-status-cell{min-width:0}}'));
});

test('m136 task lifecycle writes use real owner tools with ok/error feedback, refresh, blockReason and modal reason flow', () => {
  for (const tool of ['dmt_start', 'dmt_progress', 'dmt_submit', 'dmt_accept', 'dmt_reopen', 'dmt_unblock', 'dmt_block', 'dmt_comment', 'dmt_change', 'dmt_move', 'dmt_archive', 'dmt_remove']) assert.ok(source.includes(`"${tool}"`), `missing lifecycle tool ${tool}`);
  for (const attr of ['data-moss-detail-start', 'data-moss-detail-progress', 'data-moss-detail-progress-input', 'data-moss-detail-submit', 'data-moss-detail-submit-comment', 'data-moss-detail-reject', 'data-moss-detail-accept', 'data-moss-detail-unblock', 'data-moss-detail-comment', 'data-moss-detail-unblock-reason', 'data-moss-detail-block', 'data-moss-detail-block-reason', 'data-moss-detail-edit-save', 'data-moss-edit-title', 'data-moss-edit-weight', 'data-moss-edit-agent', 'data-moss-edit-brief', 'data-moss-detail-op-feedback', 'data-moss-block-reason', 'data-moss-detail-rev', 'data-moss-task-modal', 'data-moss-archive-reason', 'data-moss-archive-confirm', 'data-moss-remove-confirm', 'data-moss-review-note', 'data-moss-review-accept', 'data-moss-review-reject', 'data-moss-block-confirm']) assert.ok(source.includes(attr), `missing lifecycle attr ${attr}`);
  assert.ok(source.includes('runAction("dmt_start", { id: detail.id }'));
  assert.ok(source.includes('runAction("dmt_progress", { id: detail.id, field: "reason", value: text, mode: "append" }'));
  assert.ok(source.includes('runAction("dmt_submit", args'));
  assert.ok(source.includes('runAction(kind === "reject" ? "dmt_reopen" : "dmt_accept", args'));
  assert.ok(source.includes('runAction("dmt_unblock", { id: detail.id, reason: text }'));
  assert.ok(source.includes('runAction("dmt_comment", { id: detail.id, text: text }'));
  assert.ok(source.includes('runAction("dmt_block", { id: detail.id, reason: text, waitFor: ["user"] }, "已标记受阻")'));
  assert.ok(source.includes('runAction("dmt_block", { id: m.id, reason: reason, waitFor: ["user"] }, "已标记受阻")'));
  assert.ok(source.includes('runAction("dmt_archive", { id: m.id, reason: reason }'));
  assert.ok(source.includes('runAction("dmt_remove", { id: m.id }'));
  assert.ok(source.includes('runAction("dmt_move", { id: dragId, beforeId: item.id }'));
  assert.ok(source.includes('callTool(view.teamId, "dmt_change", { id: detail.id, field: ch.field, value: ch.value })'));
  assert.equal(source.includes('reason: "owner UI 归档"'), false);
  assert.equal(source.includes('reason: "owner UI 删除"'), false);
  assert.equal(source.includes('window.prompt("受阻原因（必填）"'), false);
  assert.ok(source.includes('err.code + "："') && source.includes('操作失败：'));
  assert.ok(source.includes('detailNode.blockReason || "（未返回受阻原因）"'));
  assert.ok(source.includes('const detailReview = detailNode ? detailNode.stage === "review"'));
  assert.ok(source.includes('detailNode.rev != null ? h("div", { "data-moss-detail-rev": true'));
  assert.ok(source.includes('openPanelModal({ kind: "archive", id: item.id, title: item.title || "", reason: "", busy: false, error: null }, trigger)'));
  assert.ok(source.includes('openPanelModal({ kind: "block", id: item.id, title: item.title || "", reason: "", busy: false, error: null }, trigger)'));
  assert.ok(source.includes('openPanelModal({ kind: "remove", id: item.id, title: item.title || "", reason: "", busy: false, error: null }, trigger)'));
  assert.ok(source.includes('MOSS_LIFECYCLE_CSS') && source.includes('.moss-wb-modal-overlay{position:fixed'));
});

test('m136 review fixes: edit preflight and truthful partial save, modal focus trap/Escape restore, feedback ownership', () => {
  for (const text of ['保存失败（未写入任何字段）：', 'invalid_weight：weight must be 1..5', 'invalid_agent：agent exceeds 64 code points or contains control characters', 'invalid_title：title must be 1-200 code points', 'invalid_brief：brief exceeds 2000 code points', '部分保存：已保存 ', ' 保存失败：', '{ fields: keepFields, values: snapshot }', 'selectTask(detail.id, detail.mode || "overview", true, { fields: keepFields, values: snapshot })']) assert.ok(source.includes(text), 'missing edit safety ' + text);
  assert.equal(source.includes('chain.then(function (r) {'), false);
  assert.ok(source.includes('keepFields.indexOf("weight") >= 0'));
  assert.ok(source.includes('if (epoch !== contextEpochRef.current) { setOpBusy(false); return; }'));
  for (const text of ['const clearOpFeedback = function ()', 'contextEpochRef.current += 1', 'function useMossDialogFocus(options)', 'ref: modalRef', 'const openPanelModal = function', 'modalTriggerRef.current = trigger', 'wasOpenRef.current = true', 'target.focus({ preventScroll: true })', 'document.addEventListener("keydown", onKey, true)', 'if (e.key === "Escape")', 'if (e.key === "Tab")', 'nodes.indexOf(active) < 0', 'e.shiftKey && active === first', '!e.shiftKey && active === last', 'modalTriggerRef.current = null; setPanelModal(null)']) assert.ok(source.includes(text), 'missing modal focus/trap/Escape ' + text);
  assert.ok(source.includes('openPanelModal({ kind: "review", intent: "reject", id: detail.id, title: detailNode.title || "", note: "", busy: false, error: null }, e.currentTarget)'));
  assert.ok(source.includes('openPanelModal({ kind: "review", intent: "accept", id: detail.id, title: detailNode.title || "", note: "", busy: false, error: null }, e.currentTarget)'));
  assert.ok(source.includes('if (keepDrafts !== true) { setBlockReason(""); setProgressText(""); setSubmitComment(""); setUnblockReason(""); setSavedComment(null); setPanelModal(null); clearOpFeedback(); }'));
  for (const text of ['setDetail(null); clearOpFeedback(); setTab("settings")', 'setDetail(null); clearOpFeedback(); setTab("tasks")', 'setDetail(null); clearOpFeedback(); setTab("events")', 'setDetail(null); clearOpFeedback(); } }, "← 返回")', 'clearOpFeedback(); setViewMode("flat")', 'clearOpFeedback(); setViewMode("tree")', 'clearOpFeedback(); setFilter("completed")', 'clearOpFeedback(); setFilter("all")', 'clearOpFeedback(); setFilter("active")']) assert.ok(source.includes(text), 'missing context feedback clear ' + text);
  assert.ok(source.includes('const current = epoch === contextEpochRef.current'));
  assert.ok(source.includes('if (detail && detail.id && current)'));
  assert.ok(source.includes('if (alive.current && current) setOpMsg({ ok: false, text: text })'));
  assert.ok(source.includes('if (alive.current && epoch === contextEpochRef.current) selectTask(detail.id, detail.mode || "overview", true)'));
});

test('m136 second review fixes: shared modal focus covers discussion/team-model/task dialogs and detail request epoch discards stale responses', () => {
  for (const text of [
    'function useMossDialogFocus(options)',
    'useMossDialogFocus({ dialogRef: dialogRef, busy: busy, onClose: props.onClose, triggerRef: props.triggerRef })',
    'useMossDialogFocus({ dialogRef: dialogRef, triggerRef: props.triggerRef, busy: submitting, onClose: requestClose })',
    'useMossDialogFocus({ open: !!panelModal, dialogRef: modalRef, busy: !!(panelModal && panelModal.busy), onClose: function () { setPanelModal(null); }, triggerRef: modalTriggerRef })',
    'const triggerRef = React.useRef(null);',
    'ref: triggerRef, "data-moss-team-model-trigger": true',
    'open ? h(TeamModelSettingsDialog, { sid: sid, triggerRef: triggerRef, onClose: function () { setOpen(false); } }) : null',
    'ref: dialogRef, tabIndex: -1, role: "dialog", "aria-modal": "true", "aria-labelledby": "moss-team-model-title", "data-moss-team-model-dialog": true',
    '"data-moss-discussion-dialog": true, role: "dialog", "aria-modal": "true", "aria-label": "讨论板", ref: dialogRef, tabIndex: -1',
    'const openDiscussion = function (payload, trigger)',
    'openDiscussion({ mode: "discussion", taskId: null }, e.currentTarget)',
    'openDiscussion({ mode: "discussion", taskId: item.id }, trigger)',
    'openDiscussion({ mode: "review", taskId: item.id }, trigger)',
    'triggerRef: discussionTriggerRef',
    'const requestId = ++detailRequestRef.current;',
    'function mossRequestCurrent(alive, requestId, latestId, epoch, currentEpoch)',
    'mossRequestCurrent(alive.current, requestId, detailRequestRef.current, epoch, contextEpochRef.current)',
    'if (!isCurrent()) return { ok: false, stale: true };',
    'if (isCurrent()) setDetail({ id: id, mode: detailMode, loading: false, data: null, error: errText });',
    'const requestId = ++loadRequestRef.current;',
    'if (!alive.current || requestId !== loadRequestRef.current) return;',
    'const token = ++readTokenRef.current;',
    'if (!alive.current || token !== readTokenRef.current) return;',
    'if (alive.current && token === readTokenRef.current) setState({ loading: false, error: String(e && e.message || e), data: null });',
    "const moreId = trigger.getAttribute('data-moss-task-more');",
    '[open, opts.busy]'
  ]) assert.ok(source.includes(text), 'missing second-review fix ' + text);
  assert.equal(source.includes('window.addEventListener("keydown", onKey)'), false);
  assert.equal(source.includes('document.addEventListener("keydown", onKey);'), false);
  let definition = null;
  const sandbox = { console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, URL, Date, Promise, TextEncoder, fetch: async () => { throw new Error('unused'); } };
  sandbox.window = { __ModuleLoader__: { load(d) { definition = d; } }, addEventListener() {} };
  sandbox.document = { hidden: false, addEventListener() {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'client-bundle.js' });
  const exportsObject = definition.factory(() => { throw new Error('unexpected require'); });
  const guard = exportsObject.__test.mossRequestCurrent;
  assert.equal(typeof guard, 'function');
  assert.equal(guard(true, 1, 1, 3, 3), true);
  assert.equal(guard(true, 1, 2, 3, 3), false, 'older request id must be discarded');
  assert.equal(guard(true, 2, 2, 3, 4), false, 'changed context epoch must be discarded');
  assert.equal(guard(false, 2, 2, 3, 3), false, 'unmounted component response must be discarded');
});

test('m136 third review fixes: runAction exposes current/epoch/targetId to handlers; coop/settings async callbacks use request tokens and context epoch', () => {
  for (const text of [
    'const activeDetailIdRef = React.useRef(null);',
    'activeDetailIdRef.current = detail && detail.id ? detail.id : null;',
    'const targetId = args && typeof args.id === "string" ? String(args.id) : null;',
    'const current = alive.current && epoch === contextEpochRef.current && (activeDetailIdRef.current === null || activeDetailIdRef.current === targetId);',
    'return { ok: ok, text: text, data: ok ? (res.body.data || {}) : null, current: current, stale: !current, epoch: epoch, targetId: targetId };',
    'return { ok: false, text: text, data: null, current: current, stale: !current, epoch: epoch, targetId: targetId };',
    'if (r.ok && r.current && alive.current) setProgressText("");',
    'if (r.ok && r.current && alive.current) setSubmitComment("");',
    'if (r.ok && r.current && alive.current) setUnblockReason("");',
    'if (r.ok && r.current && alive.current) setBlockReason("");',
    'if (r.ok && r.current && alive.current) { setSavedComment({ text: text, commentId: r.data && r.data.commentId }); setUnblockReason(""); }',
    'const settingsRequestRef = React.useRef(0);',
    'const settingsCopyRef = React.useRef(0);',
    'const coopRequestRef = React.useRef(0);',
    'const requestId = ++coopRequestRef.current;',
    'const requestId = ++settingsRequestRef.current; const epoch = contextEpochRef.current;',
    'const copyId = ++settingsCopyRef.current; const token = settingsRequestRef.current; const epoch = contextEpochRef.current;',
    'const current = function () { return alive.current && requestId === settingsRequestRef.current && epoch === contextEpochRef.current; };',
    'const current = function () { return alive.current && copyId === settingsCopyRef.current && token === settingsRequestRef.current && epoch === contextEpochRef.current; };',
    'if (!alive.current || requestId !== coopRequestRef.current) return;',
    'const st = res.body.state || {};',
    'setCoop(function (c) { return Object.assign({}, c, { loading: false, busy: false, enabled: st.enabled === true, expiresAtMs: st.expiresAtMs == null ? null : st.expiresAtMs, leaderEpoch: st.leaderEpoch == null ? c.leaderEpoch : st.leaderEpoch, status: st.status, error: null }); });',
    'if (current) { setCoop(function (c) { return Object.assign({}, c, { busy: false, error: msg }); }); setOpMsg({ ok: false, text: "协同模式切换失败：" + msg }); }',
    'const epoch = contextEpochRef.current;',
    'const current = alive.current && epoch === contextEpochRef.current;'
  ]) assert.ok(source.includes(text), 'missing third-review fix ' + text);
  assert.equal((source.match(/\.then\(function \(r\) \{ if \(!alive\.current \|\| !r\.current\) return;/g) || []).length, 4, 'all four modal runners must check r.current');
  assert.equal(source.includes('if (r.ok && alive.current) setSavedComment'), false);
  assert.equal(source.includes('if (alive.current) setSettings(function (s) { return Object.assign({}, s, { saved: "配置已复制"'), false);
});

test('m137 team model dialog: real DSH catalog sync and model-policy GET/POST controls replace the dialogInputs=0 placeholder', () => {
  for (const text of [
    'mossCaptureModelRuntime(ctx);',
    'ctx.inject(["modelDirectories", "remote", "remote.models", "remote.session", "remote.subagents", "sessions"], mossCaptureModelRuntime)',
    'const directory = runtime.modelDirectories.directoryFor(sessionId);',
    'const response = await runtime.remote.models.catalog();',
    'source: "dsh-model-directory"',
    'source: "dsh-model-catalog"',
    'const url = "/moss-team/client/settings/model-policy" + (suffix || "") + "?teamId=" + encodeURIComponent(teamId);',
    'const plainError = !parsed && plain && plain.charAt(0) !== "{" && plain.charAt(0) !== "[" && plain.charAt(0) !== "<";',
    'plainError ? { code: response.status === 401 ? "unauthorized" : response.status === 403 ? "forbidden" : ("http_" + response.status), message: plain.slice(0, 160), retryable: false }',
    'headers = { accept: "application/json", "x-moss-leader-session-id": sid };',
    'const authority = await fetch("/moss-team/client/authority?sessionId=" + encodeURIComponent(sid)',
    'const syncRes = await mossModelPolicyFetch(teamId, sid, "POST", "/catalog", { catalog: catalog, expectedLeaderEpoch: data.leaderEpoch });',
    'const catalog = { schemaVersion: 1, source: loaded.source, capturedAtMs: Date.now(), groups: loaded.groups };',
    'if (loaded.default) catalog.default = loaded.default;',
    'res = await mossModelPolicyFetch(teamId, sid, "GET");',
    'const catalogEmptyNow = data.catalogEmpty === true || !!(data.catalog && (data.catalog.empty === true || data.catalog.modelCount === 0)) || !!(data.catalog && Array.isArray(data.catalog.groups) && data.catalog.groups.length === 0);',
    'if (!readOnly && (data.catalogStatus !== "ready" || (forceSync && catalogEmptyNow))) {',
    'const data = panel.status === "ready" ? panel.data : null;',
    'const catalogReady = !!(data && data.catalogStatus === "ready" && data.catalogEmpty !== true && choices.list.length > 0);',
    'const catalogEmpty = !!(data && data.catalogStatus === "ready" && (data.catalogEmpty === true || choices.list.length === 0));',
    'policy = { schemaVersion: 1, mode: "role", roles: { leader: mossSelectionPayload(draft.leader), member: mossSelectionPayload(draft.member) } }; resultKind = "saved-role";',
    'policy = { schemaVersion: 1, mode: "member", members: members }; resultKind = "saved-member";',
    'expectedRevision: Number(data.revision) || 0, commandId: commandId, expectedLeaderEpoch: data.leaderEpoch, policy: policy',
    'const commandId = "dsh-model-policy-" + (kind === "clear" ? "clear" : mode) + "-" + Date.now()',
    'if (res.status === 409) {',
    'setBaseline(latestParsed.baseline);',
    '你的草稿仍保留，未自动覆盖。',
    'const latestParsed = mossPolicyStateFromData(latest.body);',
    'setPanel({ status: "ready", data: latest.body, error: null }); setBaseline(latestParsed.baseline);',
    'setPanel({ status: "ready", data: nextData, error: null });',
    'setBaseline(parsed.baseline); setDraft({ leader: parsed.leader, member: parsed.member, members: parsed.members }); setMode(parsed.mode);',
    '模型策略读取失败：" + panel.error.code + "：" + panel.error.message + "；为避免误改模式，应用已禁用。',
    '模型目录加载失败：" + panel.error.code + "：" + panel.error.message',
    '暂无可用模型：模型目录为空，请检查模型配置后重试。',
    '当前为只读：仅可查看模型目录与策略，不能保存/清除。',
    '策略保存失败：" + code + "：" + message + "；已中止，未保存策略。',
    'retryLoad(true)',
    'retryLoad(false)',
    '"data-moss-team-model-overlay": true',
    '"data-moss-team-model-dialog": true',
    '"data-moss-team-model-close": true',
    '"data-moss-team-model-mode": "role"',
    '"data-moss-team-model-mode": "member"',
    '"data-moss-team-model-select": key',
    '"data-moss-team-model-effort": key',
    '"data-moss-team-model-leader": true',
    '"data-moss-team-model-role-members": true',
    '"data-moss-team-model-member-id": member.sessionId',
    '"data-moss-team-model-policy": true',
    '"data-moss-team-model-policy-status": policy ? (policy.mode === "member" ? "member" : "role") : "none"',
    '"data-moss-team-model-apply": true',
    '"data-moss-team-model-clear": true',
    '"data-moss-team-model-cancel": true',
    '"data-moss-team-model-retry": true',
    '"data-moss-team-model-policy-retry": true',
    '"data-moss-team-model-policy-error": true',
    '"data-moss-team-model-error": true',
    '"data-moss-team-model-empty": true',
    'const eventsRequestRef = React.useRef(0);',
    'const requestId = ++eventsRequestRef.current;',
    'if (!alive.current || requestId !== eventsRequestRef.current) return;',
    'if (alive.current && requestId === eventsRequestRef.current) setEvents({ loading: false, error: String(e && e.message || e), items: [] });',
    '"data-moss-team-model-readonly": true',
    '"data-moss-team-model-policy-save-error": true',
    '"data-moss-team-model-policy-result": outcome.kind.indexOf("saved") === 0 ? "saved" : "cleared"',
    '"data-moss-team-model-revision": String(data.revision == null ? "" : data.revision)',
    '"data-moss-team-model-catalog-revision": String(data.catalogRevision == null ? "" : data.catalogRevision)',
    '"data-moss-team-model-model-count": String(choices.list.length)',
    'h(MossModePanel, { sessionId: props.sid })',
    'data-moss-team-model-section-title": true }, "模型配置")',
    '推理档位按所选模型的可用档位',
    '保存后持久化团队策略，运行时应用结果按 runtimeApply targets 逐项显示；部分失败不回滚已持久化策略，不伪称跨会话原子切换。',
    '尚未保存团队模型策略：当前没有持久化的角色默认或逐成员覆盖。',
    '已持久化角色模型策略：Leader ',
    '已持久化逐成员模型策略：',
    '已持久化策略：',
    '尚未持久化覆盖',
    '已持久化的逐成员覆盖',
    '已持久化策略引用的模型不在可用目录中',
    '按角色：保存 Leader 与成员的角色模型默认到团队策略；保存后由运行时应用到回执 targets 中的现有目标，新成员默认仅在创建时由运行时注入（不在保存 targets 内）。',
    '逐成员：只为已选择的成员保存模型覆盖；保存后由运行时按回执 targets 应用到可切换成员，未列入 targets 的成员不在本次回执内。',
    '保存后由运行时应用到回执 targets 中的现有目标；新成员默认仅在创建时由运行时注入，不在保存回执 targets 内。',
    '当前团队没有可切换成员；保存后运行时 targets 仅含 Leader 或现有可切换成员；新成员创建时由运行时按 roles.member 默认注入。',
    '），团队策略已持久化。',
    '项覆盖），团队策略已持久化。',
    '），团队策略持久化状态已更新；已同步模型目录保留。',
    '模型目录与模型策略由团队后端真实持久化；运行时应用结果以每次保存响应的 runtimeApply 逐项目标回执为准。',
    '保存只持久化团队策略并由运行时按回执应用 targets；不修改历史消息、不停止/重启正在运行成员，不伪称跨会话原子切换。',
    '策略已持久化；运行时应用状态未知：当前读取未包含 runtimeApply 回执，以最近一次保存回执为准，不推定已应用。',
    '团队策略已持久化；本次保存响应未包含 runtimeApply 回执，运行时应用状态未知，未推定已应用。',
    '策略已持久化，但部分目标未应用',
    '已应用到 ',
    '已缓存（此前已应用） ',
    '未应用 ',
    '"data-moss-team-model-runtime-apply": true',
    '"data-moss-team-model-runtime-status": runtimeView.status',
    '"data-moss-team-model-runtime-target": target.target',
    '"data-moss-team-model-runtime-target-status": target.status',
    '"data-moss-team-model-runtime-target-code": target.code',
    '"data-moss-team-model-runtime-replayed": runtimeView.replayed ? "true" : "false"',
    '"data-moss-team-model-runtime-cleared": runtimeView.cleared ? "true" : "false"',
    '"data-moss-team-model-empty": true'
  ]) assert.ok(source.includes(text), 'missing m137 model dialog wiring ' + text);
  assert.equal(source.includes('action: "syncCatalogFromRuntime"'), false);
  const dialogStart = source.indexOf('function TeamModelSettingsDialog(props) {');
  const dialogEnd = source.indexOf('function MossTaskBoard(props) {', dialogStart);
  assert.ok(dialogStart > 0 && dialogEnd > dialogStart);
  const dialogSource = source.slice(dialogStart, dialogEnd);
  assert.ok(dialogSource.includes('await mossModelPolicyFetch(teamId, sid, "GET")'));
  assert.ok(dialogSource.includes('await mossModelPolicyFetch(teamId, sid, "POST", "", { expectedRevision:'));
  assert.ok(dialogSource.includes('submittingKind === "clear" ? "正在清除策略…" : "正在保存策略…"'));
  assert.ok(dialogSource.includes('"data-moss-team-model-no-members": true'));
  assert.ok(dialogSource.includes('"data-moss-team-model-policy-incomplete": true'));
  assert.equal(dialogSource.includes('dialogInputs=0'), false);
  for (const forbidden of [
    '已生效',
    '将使用',
    '也会使用',
    '新成员将使用',
    '新建成员将使用',
    '新建成员也会使用',
    '新建成员按 DSH 原生继承',
    '跟随创建者当前模型',
    '当前无角色模型默认',
    '不设置角色默认',
    '下一模型请求生效',
    '不自动切换正在运行的会话模型'
  ]) assert.equal(dialogSource.includes(forbidden), false, 'user-visible model dialog copy must not claim effect: ' + forbidden);
  assert.ok(dialogSource.includes('const [runtimeReceipt, setRuntimeReceipt] = React.useState(null);'));
  assert.ok(dialogSource.includes('setRuntimeReceipt({ source: "save", receivedAt: Date.now(), actionKind: resultKind, runtimeApply: applyReceipt });'));
  assert.ok(dialogSource.includes('setRuntimeReceipt(readReceipt ? { source: "get", receivedAt: Date.now(), runtimeApply: readReceipt } : null);'));
  assert.ok(dialogSource.includes('setRuntimeReceipt(null);'));
  assert.ok(dialogSource.includes('const runtimeView = mossRuntimeReceiptView(runtimeReceipt, { policy: policy, revision: data && data.revision != null ? data.revision : null });'));
  assert.ok(dialogSource.includes('const runtimeBox = panel.status === "ready" ? h("div",'));
  assert.ok(dialogSource.includes('policyBox,') && dialogSource.includes('runtimeBox,'));
});

test('m139 runtimeApply receipt view: applied/cached/failed/partial/cleared/error/missing/unknown/reload semantics and per-target copy', () => {
  let definition = null;
  const sandbox = { console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, URL, Date, Promise, TextEncoder, fetch: async () => { throw new Error('unused'); } };
  sandbox.window = { __ModuleLoader__: { load(d) { definition = d; } }, addEventListener() {} };
  sandbox.document = { hidden: false, addEventListener() {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'client-bundle.js' });
  const exportsObject = definition.factory(() => { throw new Error('unexpected require'); });
  const runtimeView = exportsObject.__test.mossRuntimeReceiptView;
  assert.equal(typeof runtimeView, 'function');
  const leaderSelection = { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' };
  const memberSelection = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' };
  const leaderTarget = { target: 'leader', role: 'leader', sessionId: 'root-1', selection: leaderSelection, status: 'applied', selected: leaderSelection };
  const memberTarget = { target: 'member', role: 'member', sessionId: 'child-1', selection: memberSelection, status: 'applied', selected: memberSelection };
  const baseReceipt = { ok: true, teamId: 'team-a', leaderSessionId: 'root-1', trigger: 'policy-save', revision: 1, policyMode: 'role', cleared: false, replayed: false, applied: 1, cached: 0, failed: 0, targets: [leaderTarget] };
  const applied = runtimeView({ source: 'save', receivedAt: Date.UTC(2026, 11, 26, 8, 0, 0), actionKind: 'saved-role', runtimeApply: baseReceipt }, { policy: { mode: 'role' }, revision: 1 });
  assert.equal(applied.status, 'applied');
  assert.equal(applied.tone, 'success');
  assert.deepEqual({ applied: applied.counts.applied, cached: applied.counts.cached, failed: applied.counts.failed, targets: applied.counts.targets }, { applied: 1, cached: 0, failed: 0, targets: 1 });
  assert.ok(applied.summary.includes('策略已持久化（revision 1）') && applied.summary.includes('已应用到以下目标'));
  assert.equal(applied.summary.includes('已生效'), false);
  assert.equal(applied.summary.includes('将使用'), false);
  assert.equal(applied.targets[0].heading, '已应用到 Leader');
  assert.ok(applied.targets[0].detail.includes('deepseek-official / deepseek-v4-pro（max）'));
  assert.ok(applied.sourceNote.includes('最近一次保存响应 runtimeApply') && applied.sourceNote.includes('作用范围') && applied.sourceNote.includes('2026-12-26T08:00:00.000Z'));
  assert.ok(applied.notes.some(n => n.includes('新成员创建时由运行时按 roles.member 默认注入') && n.includes('不在本次 targets 逐项回执内')));
  assert.ok(applied.countsText.includes('applied 1') && applied.countsText.includes('cached 0') && applied.countsText.includes('failed 0') && applied.countsText.includes('targets 1'));
  const appliedTwo = runtimeView({ source: 'save', receivedAt: 1, runtimeApply: { ...baseReceipt, applied: 2, targets: [leaderTarget, memberTarget] } }, { revision: 1 });
  assert.equal(appliedTwo.status, 'applied');
  assert.deepEqual(appliedTwo.targets.map(t => t.heading), ['已应用到 Leader', '已应用到 成员 child-1']);
  const cached = runtimeView({ source: 'save', receivedAt: 1, runtimeApply: { ...baseReceipt, applied: 0, cached: 1, targets: [{ ...memberTarget, status: 'cached' }] } }, { revision: 1 });
  assert.equal(cached.status, 'cached');
  assert.ok(cached.summary.includes('cached 1') && cached.summary.includes('缓存目标此前已应用，本次未重复切换'));
  assert.equal(cached.targets[0].heading, '已缓存（此前已应用） 成员 child-1');
  assert.ok(cached.targets[0].detail.includes('本次未重复切换'));
  const partialReceipt = { ...baseReceipt, ok: false, revision: 3, policyMode: 'member', applied: 1, cached: 0, failed: 1, targets: [{ ...memberTarget, status: 'applied', selected: memberSelection }, { target: 'member', role: 'member', sessionId: 'missing-1', selection: leaderSelection, status: 'failed', code: 'subagent/not-resumable', message: 'subagent does not support model selection' }] };
  const partial = runtimeView({ source: 'save', receivedAt: 1, runtimeApply: partialReceipt }, { policy: { mode: 'member' }, revision: 3 });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.tone, 'warning');
  assert.deepEqual({ applied: partial.counts.applied, cached: partial.counts.cached, failed: partial.counts.failed, targets: partial.counts.targets }, { applied: 1, cached: 0, failed: 1, targets: 2 });
  assert.ok(partial.summary.includes('策略已持久化，但部分目标未应用（revision 3）') && partial.summary.includes('已应用 1') && partial.summary.includes('失败 1'));
  assert.deepEqual(partial.targets.map(t => [t.target, t.sessionId, t.status, t.heading]), [['member', 'child-1', 'applied', '已应用到 成员 child-1'], ['member', 'missing-1', 'failed', '未应用 成员 missing-1']]);
  assert.ok(partial.targets[1].detail.includes('subagent/not-resumable') && partial.targets[1].detail.includes('subagent does not support model selection'));
  assert.ok(partial.notes.some(n => n.includes('逐成员模式') && n.includes('未列出的新成员不在本次回执范围')));
  assert.equal(partial.notes.some(n => n.includes('roles.member 默认注入')), false);
  assert.equal(/已生效|将使用|也会使用/.test(JSON.stringify(partial)), false);
  const failed = runtimeView({ source: 'save', receivedAt: 1, runtimeApply: { ...partialReceipt, applied: 0, failed: 1, targets: [partialReceipt.targets[1]] } }, { revision: 3 });
  assert.equal(failed.status, 'failed');
  assert.ok(failed.summary.includes('策略已持久化，但运行时应用失败（revision 3）') && failed.summary.includes('已应用 0') && failed.summary.includes('失败 1'));
  const partialCached = runtimeView({ source: 'save', receivedAt: 1, runtimeApply: { ...partialReceipt, applied: 0, cached: 1, failed: 1, targets: [{ ...memberTarget, status: 'cached' }, partialReceipt.targets[1]] } }, { revision: 3 });
  assert.equal(partialCached.status, 'partial');
  const cleared = runtimeView({ source: 'save', receivedAt: 1, runtimeApply: { ok: true, teamId: 'team-a', leaderSessionId: 'root-1', trigger: 'policy-save', revision: 6, policyMode: null, cleared: true, replayed: false, applied: 0, cached: 0, failed: 0, targets: [] } }, { policy: null, revision: 6 });
  assert.equal(cleared.status, 'cleared');
  assert.ok(cleared.summary.includes('策略已清除并持久化（revision 6）') && cleared.summary.includes('cleared=true') && cleared.summary.includes('applied 0') && cleared.summary.includes('targets 0') && cleared.summary.includes('清除不回滚既有会话或成员的当前模型'));
  assert.equal(cleared.targets.length, 0);
  assert.equal(cleared.notes.length, 0);
  const hookError = runtimeView({ source: 'save', receivedAt: 1, runtimeApply: { ok: false, error: { code: 'runtime_apply_failed', message: 'runtime model policy application failed', retryable: true } } }, { revision: 3 });
  assert.equal(hookError.status, 'error');
  assert.ok(hookError.summary.includes('策略已持久化，但运行时应用失败：runtime_apply_failed：runtime model policy application failed') && hookError.summary.includes('未收到逐项目标回执，运行时应用状态未知'));
  assert.equal(hookError.targets.length, 0);
  const replayed = runtimeView({ source: 'save', receivedAt: 1, runtimeApply: { ...baseReceipt, replayed: true } }, { revision: 1 });
  assert.ok(replayed.notes.some(n => n.includes('runtimeApply.replayed=true') && n.includes('运行时未重复切换目标')));
  const missing = runtimeView({ source: 'save', receivedAt: Date.UTC(2026, 11, 26, 8, 1, 0), actionKind: 'saved-role', runtimeApply: null }, { policy: { mode: 'role' }, revision: 7 });
  assert.equal(missing.status, 'missing');
  assert.ok(missing.summary.includes('团队策略已持久化；本次保存响应未包含 runtimeApply 回执，运行时应用状态未知，未推定已应用'));
  assert.equal(missing.targets.length, 0);
  const reloadedUnknown = runtimeView(null, { policy: { mode: 'role' }, revision: 7 });
  assert.equal(reloadedUnknown.status, 'unknown');
  assert.ok(reloadedUnknown.summary.includes('策略已持久化；运行时应用状态未知：当前读取未包含 runtimeApply 回执，以最近一次保存回执为准，不推定已应用'));
  assert.equal(reloadedUnknown.targets.length, 0);
  assert.equal(/已应用到|已生效|将使用|也会使用/.test(reloadedUnknown.summary), false);
  const none = runtimeView(null, { policy: null, revision: 0 });
  assert.equal(none.status, 'none');
  assert.ok(none.summary.includes('尚未保存团队策略，暂无运行时应用回执'));
  assert.equal(none.targets.length, 0);
});
