import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSnapshot,
  mapLegacySummary,
  mapLegacyList,
  normalizeDetail,
  normalizeEventsPage,
  normalizeEventStream,
  normalizeContentRead,
  normalizeDiscussionRead
} from '../ui/dto.js';
import { buildToolAction, normalizeTagInput, canonicalPayload, isAllowedUiTool } from '../ui/actions.js';
import { snapshotBody, card, digest, detailBody, attachmentItem, commentItem, eventPreview } from './ui-fixtures.mjs';

test('snapshot maps real attachment counts and preserves legacy list shape', () => {
  const raw = snapshotBody({ cards: [card('m1'), card('m1.1', { status: 'inprocess', attachmentsCount: 21, agent: 'developer-1', treeDigest: { parentId: 'm1', childrenCount: 0 } })], focus: { inProcessCount: 1, todoCount: 1 }, treeDigest: { byStatus: { todo: 1, inprocess: 1, completed: 0 } } });
  raw.snapshot.board.rootTaskIds = ['m1', 'm1.1'];
  const snapshot = normalizeSnapshot(raw);
  assert.equal(snapshot.incarnation, 'inc-1');
  assert.equal(snapshot.cursor, '5');
  assert.equal(snapshot.cards.length, 2);
  assert.equal(snapshot.cards[1].attachmentsCount, 21);
  assert.equal(snapshot.cards[1].attachmentsCountKnown, true);
  assert.equal(snapshot.cards[1].agent, 'developer-1');
  assert.equal(snapshot.cards[1].role, 'work');
  const legacy = mapLegacyList(snapshot);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.nodes.length, 2);
  assert.equal(legacy.nodes[1].id, 'm1.1');
  assert.equal(legacy.nodes[1].attachmentsCount, 21);
  assert.equal(legacy.nodes[1].status, 'inprocess');
  assert.equal(legacy.truncated, false);
  assert.ok(Array.isArray(legacy.nodes[1].waitFor));
});

test('snapshot refuses unknown attachment count and malformed duplicates instead of coercing to zero', () => {
  const missing = snapshotBody();
  delete missing.snapshot.taskCards[0].attachmentsCount;
  assert.throws(() => normalizeSnapshot(missing), (error) => error.code === 'invalid_response' && /附件计数/.test(error.message));
  const negative = snapshotBody();
  negative.snapshot.taskCards[0].attachmentsCount = -1;
  assert.throws(() => normalizeSnapshot(negative), (error) => error.code === 'invalid_response');
  const duplicate = snapshotBody({ cards: [card('m1'), card('m1')] });
  assert.throws(() => normalizeSnapshot(duplicate), (error) => error.code === 'invalid_snapshot');
  assert.throws(() => normalizeSnapshot({ incarnation: 'inc', rev: 1, cursor: '1' }), (error) => error.code === 'invalid_snapshot');
});

test('truncated snapshot is explicit and legacy derived work/container counts become unknown', () => {
  const raw = snapshotBody({ cards: [card('m1'), card('m2')], truncated: true, omittedCount: 77 });
  const snapshot = normalizeSnapshot(raw);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.omittedCount, 77);
  const legacy = mapLegacySummary(snapshot, { recentEvents: [eventPreview('ev1')] });
  assert.equal(legacy.legacyCompat.truncated, true);
  assert.equal(legacy.legacyCompat.omittedCount, 77);
  assert.equal(legacy.work.todo, null);
  assert.equal(legacy.container.total, null);
  assert.equal(legacy.counts.total, 2);
  assert.equal(legacy.recentEvents[0].eventId, 'ev1');
  assert.ok(legacy.legacyCompat.unknownFields.includes('work'));
  const complete = mapLegacySummary(normalizeSnapshot(snapshotBody({ cards: [card('m1'), card('c1', { kind: 'module', treeDigest: { childrenCount: 1, openChildrenCount: 1 } })] })));
  assert.equal(complete.work.todo, 1);
  assert.equal(complete.work.total, 1);
  assert.equal(complete.container.total, 1);
  assert.equal(complete.aggregate.stuck, 0);
});

test('detail maps attachment first page, tags and truncation flags without inventing totals', () => {
  const items = Array.from({ length: 20 }, (_, index) => attachmentItem(`att-${index + 1}`, { tags: [{ tagId: 'design', label: '设计' }, { tagId: 'spec', label: '规格' }] }));
  const detail = normalizeDetail(detailBody({
    attachments: { items, nextCursor: 'cursor-20', hasMore: true, truncated: true },
    comments: { items: [commentItem('c1', { ref: 'blob:discussion/abc', text: '预览' })], nextCursor: 'c-next', hasMore: true, truncated: true },
    children: [card('m1.1')],
    refs: [{ path: 'tasks/m1/report.md', kind: 'ref', bytes: 120, sha256: null }],
    reviews: [{ id: 'old-review', by: 'legacy', summary: '历史审核' }]
  }));
  assert.equal(detail.attachments.items.length, 20);
  assert.equal(detail.attachments.hasMore, true);
  assert.equal(detail.attachments.truncated, true);
  assert.equal(detail.attachments.nextCursor, 'cursor-20');
  assert.deepEqual(detail.attachments.items[0].tags.map((tag) => tag.label), ['设计', '规格']);
  assert.equal(detail.attachments.items[0].status, 'ready');
  assert.equal(detail.attachments.items[0].size, 12);
  assert.equal(Object.hasOwn(detail.attachments.items[0], 'blobRef'), false);
  assert.equal(detail.comments.items[0].ref, 'blob:discussion/abc');
  assert.equal(detail.comments.hasMore, true);
  assert.equal(detail.children[0].attachmentsCount, 0);
  assert.equal(detail.refs[0].path, 'tasks/m1/report.md');
  assert.equal(detail.reviews[0].legacy, true);
});

test('detail rejects malformed core and supports envelope unwrap', () => {
  assert.throws(() => normalizeDetail({ result: { ok: true, result: { core: { nope: true } } } }), (error) => error.code === 'invalid_response');
  const unwrapped = normalizeDetail({ ok: true, result: { core: { id: 'm9', title: 'x', status: 'todo' }, sections: ['core'] } });
  assert.equal(unwrapped.core.id, 'm9');
});

test('events content and discussion normalizers keep bounded safe previews', () => {
  const page = normalizeEventsPage({ items: [eventPreview('ev1'), { bad: true }], nextCursor: '9', hasMore: true, truncated: true, omittedCount: 3 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].preview, '更新了任务');
  assert.equal(page.hasMore, true);
  const stream = normalizeEventStream({ incarnation: 'inc-1', rev: 8, fromRev: 6, toRev: 8, events: [eventPreview('e1')], nextCursor: '8', hasMore: false, truncated: false, omittedCount: 0, fullSnapshotRequired: false, snapshotCursor: null });
  assert.equal(stream.events.length, 1);
  assert.equal(stream.fullSnapshotRequired, false);
  assert.throws(() => normalizeEventStream({ events: [] }), (error) => error.code === 'invalid_response');
  const chunk = normalizeContentRead({ ref: 'blob:discussion/a', offset: 0, nextOffset: 3, truncated: true, content: '你好', kind: 'text', totalBytes: 9, sha256: 'a', mime: 'text/plain' });
  assert.equal(chunk.content, '你好');
  assert.equal(chunk.truncated, true);
  const binary = normalizeContentRead({ ref: 'blob:attachments/team/a/v1-x.bin', offset: 0, nextOffset: null, truncated: false, content: null, kind: 'binary', totalBytes: 1024, sha256: 'b', mime: 'application/pdf' });
  assert.equal(binary.kind, 'binary');
  assert.equal(binary.content, null);
  const discussion = normalizeDiscussionRead({ hasBoard: true, round: { round: 2, title: '决策', status: 'open' }, items: [{ id: 'i1', title: '选方案', selection: 'single', options: [{ id: 'a', label: 'A' }] }], counts: { items: 1, answers: 0, resolved: 0 }, pendingCount: 1 });
  assert.equal(discussion.items[0].options[0].id, 'a');
  assert.equal(discussion.round.round, 2);
});

test('action builder maps frozen tool names and never sends ignored accept parameters', () => {
  assert.deepEqual(buildToolAction('create', { title: '新任务', weight: 4, kind: 'analysis', parentId: 'm1' }), { tool: 'dmt_create', args: { title: '新任务', weight: 4, kind: 'analysis', parentId: 'm1' } });
  assert.deepEqual(buildToolAction('edit', { taskId: 'm1', field: 'weight', value: '5', reason: '调权重' }), { tool: 'dmt_change', args: { taskId: 'm1', field: 'weight', value: 5, reason: '调权重' } });
  assert.deepEqual(buildToolAction('edit', { taskId: 'm1', field: 'delayedUntil', value: null }), { tool: 'dmt_change', args: { taskId: 'm1', field: 'delayedUntil', value: null, delayedUntil: null } });
  assert.deepEqual(buildToolAction('accept', { taskId: 'm1', comment: '通过', next: 'user', skipTo: 'end', force: true }), { tool: 'dmt_accept', args: { taskId: 'm1', comment: '通过' } });
  assert.deepEqual(buildToolAction('reopen', { taskId: 'm1', reason: '重做' }), { tool: 'dmt_reopen', args: { taskId: 'm1', reason: '重做' } });
  assert.deepEqual(buildToolAction('arrange', { taskId: 'm1', agent: 'developer-1' }), { tool: 'dmt_arrange', args: { taskId: 'm1', agent: 'developer-1' } });
  assert.deepEqual(buildToolAction('move', { taskId: 'm1', beforeId: 'm2' }), { tool: 'dmt_move', args: { taskId: 'm1', beforeId: 'm2' } });
  assert.deepEqual(buildToolAction('block', { taskId: 'm1', reason: '等确认', waitFor: ['user', 'user'] }), { tool: 'dmt_block', args: { taskId: 'm1', reason: '等确认', waitFor: ['user'] } });
  assert.deepEqual(buildToolAction('progress', { taskId: 'm1', value: '完成一半', mode: 'append' }), { tool: 'dmt_progress', args: { taskId: 'm1', field: 'reason', value: '完成一半', mode: 'append' } });
  assert.deepEqual(buildToolAction('submit', { taskId: 'm1', comment: '交活', coverageNote: '覆盖全部', confirmCoverage: true }), { tool: 'dmt_submit', args: { taskId: 'm1', comment: '交活', coverageNote: '覆盖全部', confirmCoverage: true } });
  assert.deepEqual(buildToolAction('comment', { taskId: 'm1', text: '  保留前后空白  ' }), { tool: 'dmt_comment', args: { taskId: 'm1', text: '  保留前后空白  ' } });
});

test('delay action maps to dmt_change delayedUntil with ISO validation and null clearing', () => {
  const iso = '2026-12-26T01:00:00Z';
  assert.deepEqual(buildToolAction('delay', { taskId: 'm1', until: iso }), { tool: 'dmt_change', args: { taskId: 'm1', field: 'delayedUntil', value: iso, delayedUntil: iso } });
  assert.deepEqual(buildToolAction('delay', { taskId: 'm1', field: 'delayedUntil', value: '2026-12-26T09:00:00+08:00' }), { tool: 'dmt_change', args: { taskId: 'm1', field: 'delayedUntil', value: '2026-12-26T09:00:00+08:00', delayedUntil: '2026-12-26T09:00:00+08:00' } });
  assert.deepEqual(buildToolAction('delay', { taskId: 'm1', until: '' }), { tool: 'dmt_change', args: { taskId: 'm1', field: 'delayedUntil', value: null, delayedUntil: null } });
  assert.deepEqual(buildToolAction('delay', { taskId: 'm1', value: null }), { tool: 'dmt_change', args: { taskId: 'm1', field: 'delayedUntil', value: null, delayedUntil: null } });
  assert.throws(() => buildToolAction('delay', { taskId: 'm1', until: 'tomorrow' }), (error) => error.code === 'invalid_action');
  assert.throws(() => buildToolAction('delay', { taskId: 'm1', until: 123 }), (error) => error.code === 'invalid_action');
  assert.throws(() => buildToolAction('edit', { taskId: 'm1', field: 'delayedUntil', value: 'not-iso' }), (error) => error.code === 'invalid_action');
});

test('destructive actions require explicit confirmation and purge-all needs a second token', () => {
  assert.throws(() => buildToolAction('remove', { taskId: 'm1' }), (error) => error.code === 'confirm_required');
  assert.deepEqual(buildToolAction('remove', { taskId: 'm1', reason: '重复', confirmed: true }), { tool: 'dmt_remove', args: { taskId: 'm1', reason: '重复' } });
  assert.deepEqual(buildToolAction('archive', { taskId: 'm1', dryRun: true }), { tool: 'dmt_archive', args: { id: 'm1', dryRun: true } });
  assert.throws(() => buildToolAction('archive', { taskId: 'm1', reason: '旧' }), (error) => error.code === 'confirm_required');
  assert.deepEqual(buildToolAction('archive', { taskId: 'm1', reason: '旧', confirmed: true }), { tool: 'dmt_archive', args: { id: 'm1', dryRun: false, reason: '旧' } });
  assert.throws(() => buildToolAction('purge', { days: 0, confirmed: true }), (error) => error.code === 'confirm_required');
  assert.deepEqual(buildToolAction('purge', { days: 0, confirmed: true, confirmPurgeAll: 'purge-all' }), { tool: 'dmt_purge', args: { days: 0, confirm: 'purge-all' } });
});

test('discussion write and allow-list validation stays bounded to fixed UI tools', () => {
  assert.deepEqual(buildToolAction('discussionWrite', { action: 'patch', baseRevision: 3, answers: [{ itemId: 'i1', selection: 'a' }] }), { tool: 'dmt_discussion_write', args: { action: 'patch', baseRevision: 3, answers: [{ itemId: 'i1', selection: 'a' }] } });
  assert.throws(() => buildToolAction('discussionWrite', { action: 'publish' }), (error) => error.code === 'invalid_action');
  assert.throws(() => buildToolAction('discussionWrite', { action: 'answer', baseRevision: 1 }), (error) => error.code === 'invalid_action');
  assert.equal(isAllowedUiTool('dmt_detail'), true);
  assert.equal(isAllowedUiTool('dmt_export'), false);
  assert.equal(isAllowedUiTool('host_shell'), false);
  assert.equal(canonicalPayload({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
});

test('tag normalization enforces NFC, whitespace, dedupe and limits', () => {
  assert.deepEqual(normalizeTagInput('  Spec , spec, 设计，规格 '), ['Spec', '设计', '规格']);
  assert.deepEqual(normalizeTagInput([{ label: 'e\u0301' }, { label: 'é' }]), ['é']);
  assert.throws(() => normalizeTagInput(Array.from({ length: 9 }, (_, index) => `t${index}`)), (error) => error.code === 'invalid_attachment');
  assert.throws(() => normalizeTagInput(['超'.repeat(33)]), (error) => error.code === 'invalid_attachment');
  assert.deepEqual(normalizeTagInput(''), []);
});
