import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskPanelController } from '../ui/controller.js';
import { selectDetailCounts, selectEventItems } from '../ui/selectors.js';
import { uiError } from '../ui/errors.js';
import { snapshotBody, card, detailBody, attachmentItem, commentItem, eventPreview, abortError, deferred, waitFor } from './ui-fixtures.mjs';

function idleEvents(snapshot) {
  const calls = [];
  return {
    calls,
    events: {
      async snapshot(opts = {}) {
        calls.push(opts);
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
    }
  };
}

function fakeTools(handlers = {}) {
  const calls = [];
  return {
    calls,
    async call(name, args, opts = {}) {
      calls.push({ name, args: structuredClone(args ?? {}), commandId: opts.commandId, signal: opts.signal });
      const handler = handlers[name];
      if (!handler) throw uiError('tool_not_found', `missing fake ${name}`, { retryable: false });
      if (typeof handler === 'function') return handler(args, opts, calls.filter((call) => call.name === name).length);
      return structuredClone(handler);
    }
  };
}

test('detail opens with real count, twenty-row attachment page, truncated markers and paged loads', async () => {
  const firstPage = Array.from({ length: 20 }, (_, index) => attachmentItem(`att-${index + 1}`, { tags: [{ tagId: 'spec', label: '规格' }] }));
  let attachMore = 0;
  let commentMore = 0;
  const tools = fakeTools({
    dmt_detail(args) {
      if (args.sections?.length === 1 && args.sections[0] === 'attachments') {
        attachMore += 1;
        assert.equal(args.cursor, 'att-20');
        return { attachments: { items: [attachmentItem('att-21'), attachmentItem('att-20')], nextCursor: null, hasMore: false, truncated: false } };
      }
      if (args.sections?.length === 1 && args.sections[0] === 'comments') {
        commentMore += 1;
        assert.equal(args.cursor, 'c-2');
        return { comments: { items: [commentItem('c3'), commentItem('c2')], nextCursor: null, hasMore: false, truncated: false } };
      }
      return detailBody({
        attachments: { items: firstPage, nextCursor: 'att-20', hasMore: true, truncated: true },
        comments: { items: [commentItem('c1'), commentItem('c2')], nextCursor: 'c-2', hasMore: true, truncated: true },
        children: [card('m1.1')]
      });
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: [card('m1', { attachmentsCount: 21 })] })).events, tools });
  await controller.start();
  assert.equal(await controller.openTask('m1'), true);
  let counts = selectDetailCounts(controller.getState());
  assert.equal(counts.attachmentsCount, 21);
  assert.equal(counts.loadedAttachments, 20);
  assert.equal(counts.attachmentsHasMore, true);
  assert.equal(counts.attachmentsTruncated, true);
  assert.equal(counts.commentsLoaded, 2);
  assert.equal(counts.commentsHasMore, true);
  assert.deepEqual(tools.calls[0].args, { taskId: 'm1', sections: ['core', 'detail', 'comments', 'attachments', 'children', 'refs', 'reviews'], limit: 20 });
  assert.equal(controller.getState().detail.data.attachments.items[0].tags[0].label, '规格');
  assert.equal(await controller.loadMoreAttachments(), true);
  counts = selectDetailCounts(controller.getState());
  assert.equal(counts.loadedAttachments, 21);
  assert.equal(counts.attachmentsHasMore, false);
  assert.equal(counts.attachmentsCount, 21);
  assert.equal(attachMore, 1);
  const attachCall = tools.calls.find((call) => call.args.sections?.length === 1 && call.args.sections[0] === 'attachments');
  assert.deepEqual(attachCall.args, { taskId: 'm1', sections: ['attachments'], cursor: 'att-20', limit: 20 });
  assert.equal(await controller.loadMoreComments(), true);
  counts = selectDetailCounts(controller.getState());
  assert.equal(counts.commentsLoaded, 3);
  assert.equal(counts.commentsHasMore, false);
  assert.equal(commentMore, 1);
  assert.deepEqual(controller.getState().detail.data.comments.items.map((item) => item.id), ['c1', 'c2', 'c3']);
  controller.stop();
  controller.dispose();
});

test('attachment page read_model_stale keeps prior page and count, never reports zero or complete', async () => {
  let fail = true;
  const items = Array.from({ length: 20 }, (_, index) => attachmentItem(`att-${index + 1}`));
  const tools = fakeTools({
    dmt_detail(args) {
      if (args.sections?.length === 1 && args.sections[0] === 'attachments') {
        if (fail) throw uiError('read_model_stale', undefined, { retryable: true, status: 503 });
        return { attachments: { items: [attachmentItem('att-21')], nextCursor: null, hasMore: false, truncated: false } };
      }
      return detailBody({ attachments: { items, nextCursor: 'next', hasMore: true, truncated: true } });
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: [card('m1', { attachmentsCount: 21 })] })).events, tools });
  await controller.start();
  await controller.openTask('m1');
  assert.equal(await controller.loadMoreAttachments(), false);
  let state = controller.getState();
  assert.equal(state.detail.data.attachments.items.length, 20);
  assert.equal(state.detail.data.attachments.hasMore, true);
  assert.equal(state.detail.sectionErrors.attachments.code, 'read_model_stale');
  assert.equal(state.detail.sectionErrors.attachments.retryable, true);
  assert.equal(selectDetailCounts(state).attachmentsCount, 21);
  assert.equal(state.detail.loading.attachments, false);
  fail = false;
  assert.equal(await controller.loadMoreAttachments(), true);
  state = controller.getState();
  assert.equal(state.detail.data.attachments.items.length, 21);
  assert.equal(state.detail.data.attachments.hasMore, false);
  assert.equal(state.detail.sectionErrors.attachments, null);
  controller.stop();
  controller.dispose();
});

test('initial detail stale failure is an error state and retry restores real data', async () => {
  let fail = true;
  const tools = fakeTools({
    dmt_detail() {
      if (fail) throw uiError('read_model_stale', undefined, { retryable: true, status: 503 });
      return detailBody({ attachments: { items: [], nextCursor: null, hasMore: false, truncated: false } });
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: [card('m1', { attachmentsCount: 0 })] })).events, tools });
  await controller.start();
  assert.equal(await controller.openTask('m1'), false);
  let state = controller.getState();
  assert.equal(state.detail.phase, 'error');
  assert.equal(state.detail.error.code, 'read_model_stale');
  assert.equal(state.detail.data, null);
  fail = false;
  assert.equal(await controller.retryDetail(), true);
  state = controller.getState();
  assert.equal(state.detail.phase, 'ready');
  assert.equal(state.detail.error, null);
  assert.equal(selectDetailCounts(state).attachmentsCount, 0);
  controller.stop();
  controller.dispose();
});

test('missing owner tool/attachment gateways stay explicit errors without fake success', async () => {
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody()).events, tools: null, attachments: null });
  await controller.start();
  assert.equal(await controller.openTask('m1'), false);
  assert.equal(controller.getState().detail.error.code, 'tool_gateway_unavailable');
  const write = await controller.performAction('comment', { taskId: 'm1', text: 'x' });
  assert.equal(write.ok, false);
  assert.equal(write.error.code, 'tool_gateway_unavailable');
  const discussion = await controller.openDiscussion();
  assert.equal(discussion, false);
  assert.equal(controller.getState().discussion.error.code, 'tool_gateway_unavailable');
  const upload = await controller.uploadAttachment({ name: 'x.txt' });
  assert.equal(upload.ok, false);
  assert.equal(upload.error.code, 'attachment_gateway_unavailable');
  controller.stop();
  controller.dispose();
});

test('comment content_read is decoded across UTF-8 byte boundaries, resumes after error, and handles binary', async () => {
  const fullText = '你好🙂世界';
  const split = '你好🙂';
  const splitBytes = Buffer.byteLength(split, 'utf8');
  const fullBytes = Buffer.byteLength(fullText, 'utf8');
  let failSecond = false;
  const offsets = [];
  const tools = fakeTools({
    dmt_detail: detailBody({ comments: { items: [commentItem('c-long', { ref: 'blob:discussion/abc', text: '预览' }), commentItem('c-bin', { ref: 'blob:attachments/team/a/v1-x.bin', text: '二进制预览' })], nextCursor: null, hasMore: false, truncated: false } }),
    dmt_content_read(args) {
      offsets.push(args.offset);
      if (args.ref.endsWith('v1-x.bin')) return { ref: args.ref, offset: 0, nextOffset: null, truncated: false, content: null, kind: 'binary', totalBytes: 2048, sha256: 'b'.repeat(64), mime: 'application/pdf' };
      if (args.offset === 0) return { ref: args.ref, offset: 0, nextOffset: splitBytes, truncated: true, content: split, kind: 'text', totalBytes: fullBytes, sha256: 'a'.repeat(64), mime: 'text/plain' };
      assert.equal(args.offset, splitBytes);
      if (failSecond) throw uiError('blob_unavailable', undefined, { retryable: true, status: 503 });
      return { ref: args.ref, offset: splitBytes, nextOffset: null, truncated: false, content: '世界', kind: 'text', totalBytes: fullBytes, sha256: 'a'.repeat(64), mime: 'text/plain' };
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody()).events, tools });
  await controller.start();
  await controller.openTask('m1');
  assert.equal(await controller.loadContinueCommentContent('c-long'), true);
  let content = controller.getState().detail.content['c-long'];
  assert.equal(content.text, split);
  assert.equal(content.truncated, true);
  assert.equal(content.nextOffset, splitBytes);
  failSecond = true;
  assert.equal(await controller.loadContinueCommentContent('c-long'), false);
  content = controller.getState().detail.content['c-long'];
  assert.equal(content.phase, 'ready');
  assert.equal(content.text, split);
  assert.equal(content.error.code, 'blob_unavailable');
  assert.equal(content.truncated, true);
  failSecond = false;
  assert.equal(await controller.loadFullCommentContent('c-long'), true);
  content = controller.getState().detail.content['c-long'];
  assert.equal(content.text, fullText);
  assert.equal(content.truncated, false);
  assert.equal(content.error, null);
  assert.deepEqual(offsets, [0, splitBytes, splitBytes]);
  assert.equal(await controller.loadFullCommentContent('c-bin'), true);
  content = controller.getState().detail.content['c-bin'];
  assert.equal(content.kind, 'binary');
  assert.equal(content.text, null);
  assert.equal(content.totalBytes, 2048);
  controller.stop();
  controller.dispose();
});

test('write failure keeps board unchanged and retry reuses the same commandId', async () => {
  let fail = true;
  const tools = fakeTools({
    dmt_comment(args, opts) {
      if (fail) {
        fail = false;
        throw uiError('network_error', undefined, { retryable: true });
      }
      return { commandId: opts.commandId, taskId: args.taskId, commentId: 'c-new', preview: args.text };
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: [card('m1')] })).events, tools, autoRefreshOnWrite: false });
  await controller.start();
  const first = await controller.performAction('comment', { taskId: 'm1', text: 'hello' });
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'network_error');
  assert.equal(first.retryable, true);
  const failed = controller.getState().action.failed;
  assert.equal(failed.intent, 'comment');
  assert.ok(failed.commandId);
  assert.equal(controller.getState().action.receipt, null);
  assert.equal(controller.getState().snapshot.cards[0].title, '任务 m1');
  const second = await controller.retryLastAction();
  assert.equal(second.ok, true);
  assert.equal(tools.calls.length, 2);
  assert.equal(tools.calls[0].commandId, tools.calls[1].commandId);
  assert.equal(tools.calls[0].commandId, failed.commandId);
  assert.deepEqual(tools.calls[1].args, { taskId: 'm1', text: 'hello' });
  assert.equal(controller.getState().action.receipt.tool, 'dmt_comment');
  assert.equal(controller.getState().action.receipt.commandId, failed.commandId);
  assert.equal(controller.getState().action.awaitingSync, true);
  assert.equal(controller.getState().snapshot.cards[0].title, '任务 m1');
  controller.stop();
  controller.dispose();
});

test('awaitingSync clears when post-write snapshot already includes newer feed rev', async () => {
  let snapshotCount = 0;
  const events = {
    async snapshot() {
      snapshotCount += 1;
      return structuredClone(snapshotBody({ rev: snapshotCount === 1 ? 5 : 6, cards: [card('m1')] }));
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
  const tools = fakeTools({ dmt_comment: { commandId: 'x', taskId: 'm1', commentId: 'c-new' } });
  const controller = createTaskPanelController({ events, tools, autoRefreshOnWrite: true });
  await controller.start();
  const result = await controller.performAction('comment', { taskId: 'm1', text: '最新' });
  assert.equal(result.ok, true);
  assert.equal(controller.getState().action.awaitingSync, true);
  await waitFor(() => controller.getState().snapshot.rev === 6 && controller.getState().connection === 'live');
  assert.equal(controller.getState().action.awaitingSync, false);
  assert.equal(controller.getState().action.awaitingSyncSince, null);
  assert.ok(snapshotCount >= 2);
  controller.stop();
  controller.dispose();
});

test('delay dialog issues real dmt_change delayedUntil request, retries same commandId and clears with null', async () => {
  let failFirst = true;
  const tools = fakeTools({
    dmt_change(args, opts) {
      if (failFirst) {
        failFirst = false;
        throw uiError('network_error', undefined, { retryable: true });
      }
      return { commandId: opts.commandId, taskId: args.taskId, changedFields: ['delayedUntil'], rev: 8 };
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: [card('m1')] })).events, tools, autoRefreshOnWrite: false });
  await controller.start();
  const iso = '2026-12-26T01:00:00Z';
  assert.equal(controller.openAction('delay', { taskId: 'm1' }), true);
  controller.updateDialogField('until', iso);
  const first = await controller.submitDialog();
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'network_error');
  assert.equal(controller.getState().dialog.error.code, 'network_error');
  assert.equal(tools.calls.length, 1);
  assert.equal(tools.calls[0].name, 'dmt_change');
  assert.deepEqual(tools.calls[0].args, { taskId: 'm1', field: 'delayedUntil', value: iso, delayedUntil: iso });
  assert.ok(tools.calls[0].commandId);
  const retry = await controller.submitDialog();
  assert.equal(retry.ok, true);
  assert.equal(tools.calls.length, 2);
  assert.equal(tools.calls[1].name, 'dmt_change');
  assert.deepEqual(tools.calls[1].args, tools.calls[0].args);
  assert.equal(tools.calls[1].commandId, tools.calls[0].commandId);
  assert.equal(controller.getState().dialog, null);
  assert.equal(controller.getState().action.receipt.tool, 'dmt_change');
  assert.equal(controller.getState().action.receipt.commandId, tools.calls[0].commandId);
  assert.equal(controller.openAction('delay', { taskId: 'm1' }), true);
  controller.updateDialogField('until', '');
  const cleared = await controller.submitDialog();
  assert.equal(cleared.ok, true);
  assert.equal(tools.calls.length, 3);
  assert.deepEqual(tools.calls[2].args, { taskId: 'm1', field: 'delayedUntil', value: null, delayedUntil: null });
  assert.notEqual(tools.calls[2].commandId, tools.calls[0].commandId);
  controller.stop();
  controller.dispose();
});

test('stale detail page and content awaits cannot write into a newly opened task', async () => {
  const commentGate = deferred();
  const contentGate = deferred();
  let commentRequested = false;
  let contentRequested = false;
  const tools = fakeTools({
    dmt_detail(args) {
      if (args.sections?.length === 1 && args.sections[0] === 'comments') {
        commentRequested = true;
        return commentGate.promise;
      }
      if (args.taskId === 'm2') return detailBody({ id: 'm2', comments: { items: [commentItem('m2-c')], nextCursor: null, hasMore: false, truncated: false }, attachments: { items: [], nextCursor: null, hasMore: false, truncated: false } });
      return detailBody({
        id: 'm1',
        comments: { items: [commentItem('m1-old'), commentItem('c-long', { ref: 'blob:discussion/old', text: 'old preview' })], nextCursor: 'next-comments', hasMore: true, truncated: true },
        attachments: { items: [attachmentItem('m1-att')], nextCursor: 'next-attachments', hasMore: true, truncated: true }
      });
    },
    dmt_content_read(args) {
      contentRequested = true;
      return contentGate.promise;
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ cards: [card('m1'), card('m2')] })).events, tools });
  await controller.start();
  await controller.openTask('m1');
  const paging = controller.loadMoreComments();
  await waitFor(() => commentRequested);
  await controller.openTask('m2');
  commentGate.resolve({ comments: { items: [commentItem('m1-stale')], nextCursor: null, hasMore: false, truncated: false } });
  assert.equal(await paging, false);
  let state = controller.getState();
  assert.equal(state.detail.taskId, 'm2');
  assert.deepEqual(state.detail.data.comments.items.map((item) => item.id), ['m2-c']);
  await controller.openTask('m1');
  const loading = controller.loadFullCommentContent('c-long');
  await waitFor(() => contentRequested);
  await controller.openTask('m2');
  contentGate.resolve({ ref: 'blob:discussion/old', offset: 0, nextOffset: null, truncated: false, content: 'stale old content', kind: 'text', totalBytes: 17, sha256: 'a'.repeat(64), mime: 'text/plain' });
  assert.equal(await loading, false);
  state = controller.getState();
  assert.equal(state.detail.taskId, 'm2');
  assert.equal(state.detail.content['c-long'], undefined);
  assert.deepEqual(state.detail.data.comments.items.map((item) => item.id), ['m2-c']);
  controller.stop();
  controller.dispose();
});

test('destructive dialog requires second confirmation and submits only once', async () => {
  const tools = fakeTools({ dmt_remove: { taskId: 'm1', removed: true, removalPlan: { id: 'm1' } } });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody()).events, tools, autoRefreshOnWrite: false });
  await controller.start();
  assert.equal(controller.openAction('remove', { taskId: 'm1', presets: { reason: '重复' } }), true);
  assert.equal(controller.getState().dialog.confirming, false);
  const preview = await controller.submitDialog();
  assert.equal(preview.confirmRequired, true);
  assert.equal(controller.getState().dialog.confirming, true);
  assert.equal(tools.calls.length, 0);
  const done = await controller.submitDialog();
  assert.equal(done.ok, true);
  assert.equal(tools.calls.length, 1);
  assert.equal(tools.calls[0].name, 'dmt_remove');
  assert.deepEqual(tools.calls[0].args, { taskId: 'm1', reason: '重复' });
  assert.equal(controller.getState().dialog, null);
  assert.equal(controller.getState().action.receipt.tool, 'dmt_remove');
  controller.stop();
  controller.dispose();
});

test('dialog submit is single-flight and coerces form values for create', async () => {
  const pending = deferred();
  const tools = fakeTools({ dmt_create: () => pending.promise });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody()).events, tools, autoRefreshOnWrite: false });
  await controller.start();
  controller.openAction('create', { presets: { title: '新任务', weight: '4', kind: 'analysis', parentId: '' } });
  const first = controller.submitDialog();
  await waitFor(() => controller.getState().dialog?.busy === true && tools.calls.length === 1);
  const second = await controller.submitDialog();
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'busy');
  assert.equal(tools.calls.length, 1);
  assert.equal(tools.calls[0].name, 'dmt_create');
  assert.deepEqual(tools.calls[0].args, { title: '新任务', weight: 4, kind: 'analysis' });
  pending.resolve({ taskId: 'm9', commandId: tools.calls[0].commandId });
  const done = await first;
  assert.equal(done.ok, true);
  assert.equal(controller.getState().dialog, null);
  assert.equal(controller.getState().action.receipt.tool, 'dmt_create');
  controller.stop();
  controller.dispose();
});

test('attachment upload submits normalized tags once and rejects invalid tags before gateway', async () => {
  const uploads = [];
  const attachments = {
    async upload(input) {
      uploads.push(input);
      return { id: 'att-9', status: 'ready', tags: input.tags.map((label, index) => ({ tagId: `t${index}`, label })) };
    }
  };
  const tools = fakeTools({ dmt_detail: detailBody() });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody()).events, tools, attachments, autoRefreshOnWrite: false });
  await controller.start();
  await controller.openTask('m1');
  controller.updateDraft('attachmentTags', ' 设计，Spec, spec ');
  const file = { name: 'spec.txt', size: 10 };
  const result = await controller.uploadAttachment(file);
  assert.equal(result.ok, true);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].taskId, 'm1');
  assert.equal(uploads[0].file, file);
  assert.deepEqual(uploads[0].tags, ['设计', 'Spec']);
  assert.equal(controller.getState().action.receipt.tool, 'attachment.upload');
  assert.equal(controller.getState().drafts.attachmentTags, '');
  controller.updateDraft('attachmentTags', Array.from({ length: 9 }, (_, index) => `t${index}`).join(','));
  const invalid = await controller.uploadAttachment(file);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'invalid_attachment');
  assert.equal(uploads.length, 1);
  assert.equal(controller.getState().detail.upload.error.code, 'invalid_attachment');
  controller.stop();
  controller.dispose();
});

test('list pagination uses opaque cursor, appends without duplicates and surfaces bad cursors', async () => {
  let mode = 'ok';
  const tools = fakeTools({
    dmt_list(args) {
      if (mode === 'bad') return { items: [], total: 0, nextCursor: null, truncated: true, omittedCount: 1 };
      if (args.cursor === 'p2') return { items: [card('m2'), card('m3')], total: 3, nextCursor: null, truncated: false, omittedCount: 0, view: 'taskcard' };
      return { items: [card('m1'), card('m2')], total: 3, nextCursor: 'p2', truncated: true, omittedCount: 1, view: 'taskcard' };
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ truncated: true, omittedCount: 50, cards: [card('m1'), card('m2')] })).events, tools });
  await controller.start();
  assert.equal(await controller.loadListPage({ reset: true }), true);
  assert.equal(controller.getState().listPage.active, true);
  assert.deepEqual(controller.getState().listPage.items.map((item) => item.id), ['m1', 'm2']);
  assert.equal(controller.getState().listPage.total, 3);
  assert.equal(controller.getState().listPage.hasMore, true);
  assert.equal(tools.calls[0].args.limit, 50);
  assert.equal(await controller.loadListPage({ reset: false }), true);
  assert.equal(tools.calls[1].args.cursor, 'p2');
  assert.deepEqual(controller.getState().listPage.items.map((item) => item.id), ['m1', 'm2', 'm3']);
  assert.equal(controller.getState().listPage.hasMore, false);
  assert.equal(controller.getState().listPage.nextCursor, null);
  mode = 'bad';
  assert.equal(await controller.loadListPage({ reset: true }), false);
  assert.equal(controller.getState().listPage.error.code, 'invalid_response');
  controller.clearListPage();
  assert.equal(controller.getState().listPage.active, false);
  controller.stop();
  controller.dispose();
});

test('discussion read, answer and dispose go through frozen write contract with CAS revision', async () => {
  let answered = false;
  const tools = fakeTools({
    dmt_discussion_read: () => ({
      hasBoard: true,
      round: { round: 2, title: '选择方案', intro: '请决策', status: 'open' },
      counts: { items: 1, answers: answered ? 1 : 0, resolved: 0 },
      pendingCount: answered ? 0 : 1,
      awaitingLeaderCount: answered ? 1 : 0,
      items: [{ id: 'i1', title: '选 A 或 B', selection: 'single', allowOther: false, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], answer: answered ? 'a' : null, disposition: null }]
    }),
    dmt_discussion_write(args) {
      if (args.action === 'patch' && args.answers) answered = true;
      return { revision: 5, action: args.action === 'resolve' ? 'resolve' : 'patch', counts: { items: 1, answers: 1, pending: 0 }, pendingCount: 0, awaitingLeaderCount: 1 };
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody({ discussion: { available: true, hasActiveRound: true, round: 2, revision: 4, pendingCount: 1 } })).events, tools, autoRefreshOnWrite: false });
  await controller.start();
  assert.equal(await controller.openDiscussion(), true);
  assert.equal(controller.getState().discussion.phase, 'ready');
  assert.equal(controller.getState().discussion.data.items[0].options[0].id, 'a');
  const readCallsBefore = tools.calls.filter((call) => call.name === 'dmt_discussion_read').length;
  const answer = await controller.answerDiscussion({ itemId: 'i1', selection: 'a' });
  assert.equal(answer.ok, true);
  const writeCall = tools.calls.find((call) => call.name === 'dmt_discussion_write');
  assert.deepEqual(writeCall.args, { action: 'patch', baseRevision: 4, answers: [{ itemId: 'i1', selection: 'a' }] });
  assert.ok(writeCall.commandId);
  await waitFor(() => tools.calls.filter((call) => call.name === 'dmt_discussion_read').length > readCallsBefore);
  await waitFor(() => controller.getState().discussion.data?.items[0].answer === 'a');
  const dispose = await controller.disposeDiscussion({ action: 'resolve', itemIds: ['i1'], resolution: 'done' });
  assert.equal(dispose.ok, true);
  const writes = tools.calls.filter((call) => call.name === 'dmt_discussion_write');
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].args, { action: 'resolve', baseRevision: 4, itemIds: ['i1'], resolution: 'done' });
  controller.closeDiscussion();
  assert.equal(controller.getState().ui.discussionOpen, false);
  controller.stop();
  controller.dispose();
});

test('event page loads by tool cursor, appends, and filters by event type', async () => {
  const tools = fakeTools({
    dmt_events(args) {
      if (args.cursor === '2') return { items: [eventPreview('e3', { type: 'task.completed' })], nextCursor: null, hasMore: false, truncated: false, omittedCount: 0 };
      return { items: [eventPreview('e1', { type: 'task.changed' }), eventPreview('e2', { type: 'task.comment.added' })], nextCursor: '2', hasMore: true, truncated: true, omittedCount: 1 };
    }
  });
  const controller = createTaskPanelController({ events: idleEvents(snapshotBody()).events, tools });
  await controller.start();
  controller.setPanelView('events');
  await waitFor(() => controller.getState().eventPage.loaded === true);
  assert.equal(controller.getState().eventPage.items.length, 2);
  assert.equal(controller.getState().eventPage.hasMore, true);
  assert.deepEqual(tools.calls[0].args, { limit: 50 });
  assert.equal(await controller.loadEvents({ reset: false }), true);
  assert.deepEqual(tools.calls[1].args, { limit: 50, cursor: '2' });
  assert.deepEqual(controller.getState().eventPage.items.map((item) => item.eventId), ['e1', 'e2', 'e3']);
  controller.toggleEventType('task.completed');
  assert.deepEqual(selectEventItems(controller.getState()).map((item) => item.eventId), ['e3']);
  controller.clearEventTypes();
  assert.equal(selectEventItems(controller.getState()).length, 3);
  controller.stop();
  controller.dispose();
});
