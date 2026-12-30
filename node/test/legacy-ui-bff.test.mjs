import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createModelPolicyRuntime } from '../adapter/model-policy-runtime.js';
import { replayCopyPatches, textSha256, verifyCopyPatchManifest } from '../dsh-ui/replay-copy-patches.mjs';
import {
  LEGACY_FLOWS, LEGACY_KIND_LABELS, mapTaskRow, mapListPayload, mapSummaryPayload,
  mapDetailPayload, mapEventsPayload, mapCoopPayload, legacyEventTypeQuery, normalizeHostEventType,
  mapLegacyConstraintRules, legacyErrorBody, legacyCsrfPolicy, legacyAppendedComment, legacyTaskWritePlan, mapLegacyConfigView, legacyConfigPatchFromBody, attachmentBlobRefOf, legacyInlineAssetNameOf, legacyInlineImageDescriptorOf, mapLegacyAttachmentsPayload, legacyAttachmentViewKindOf,
  mapLegacyDiscussionRead, legacyDiscussionAnswersFromBody, legacyDiscussionSubmitCommandId, mapLegacyCommanderView, mapLegacyModelPolicyGet, legacyModelPolicyDocument, createLegacyUiBffPlugin,
} from '../adapter/legacy-ui-bff.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const nodeDir = path.join(repo, 'node');

function card(id, extra = {}) {
  const digest = { parentId: extra.parentId ?? null, childrenCount: extra.childrenCount ?? extra.childCount ?? 0, openChildrenCount: extra.openChildrenCount ?? extra.openChildCount ?? 0 };
  return {
    id, title: extra.title ?? `Title ${id}`, descPreview: { text: extra.desc ?? '', truncated: false },
    status: extra.status ?? 'todo', kind: extra.kind ?? 'impl', weight: extra.weight ?? 2,
    flow: extra.flow ?? 'imp', stage: extra.stage ?? 'development', agent: extra.agent ?? null, assignTo: extra.assignTo ?? extra.agent ?? null,
    blocked: extra.blocked === true, waitFor: extra.waitFor ?? [], mailbox: extra.mailbox === true, updatedAt: extra.updatedAt ?? '2026-12-26T10:00:00.000Z',
    treeDigest: Object.assign({}, digest, extra.treeDigest ?? {}), ...(extra.removed === true ? { removed: true } : {}),
  };
}

const cards = [
  card('m1', { title: '场景根', kind: 'scenario', flow: 'common', stage: 'container', status: 'inprocess', childCount: 2, openChildCount: 2 }),
  card('m1.1', { parentId: 'm1', title: '实现任务', status: 'inprocess', agent: 'developer-1', desc: '这是真实的 brief 片段' }),
  card('m1.2', { parentId: 'm1', title: '等待用户', status: 'todo', blocked: true, waitFor: ['user', 'leader'] }),
  card('m2', { title: '待办任务', status: 'todo', agent: 'developer-2' }),
  card('m3', { title: '已完成任务', status: 'completed', kind: 'report', flow: 'report', stage: 'delivery' }),
];

const summary = {
  counts: { todo: 2, inprocess: 2, completed: 1, archived: 0, total: 5 },
  aggregate: { inProgress: 1, pendingReview: 0, blocked: 1, processed: 1 },
  container: { open: 1, closed: 0, empty: 0 }, leaf: { total: 4, open: 3, unownedOpen: 1 }, work: { inprocess: 1 },
};

test('legacy DTO mapper: list rows/tree depth/executor/role/flows match old UI projection from Host cards', () => {
  const payload = mapListPayload(cards);
  assert.equal(payload.ok, true);
  assert.equal(payload.nodes.length, 5);
  assert.deepEqual(payload.flows, LEGACY_FLOWS);
  assert.deepEqual(payload.kindLabels, LEGACY_KIND_LABELS);
  const root = payload.nodes.find(n => n.id === 'm1');
  const child = payload.nodes.find(n => n.id === 'm1.1');
  const waiting = payload.nodes.find(n => n.id === 'm1.2');
  const todoAgent = payload.nodes.find(n => n.id === 'm2');
  const completed = payload.nodes.find(n => n.id === 'm3');
  assert.equal(root.depth, 0);
  assert.equal(root.parentId, null);
  assert.equal(root.role, 'container');
  assert.equal(root.executor, null);
  assert.equal(child.depth, 1);
  assert.equal(child.parentId, 'm1');
  assert.equal(child.parent, 'm1');
  assert.equal(child.brief, '这是真实的 brief 片段');
  assert.deepEqual(child.executor, { kind: 'acting', who: 'developer-1' });
  assert.equal(child.flow, 'imp');
  assert.equal(child.stage, 'development');
  assert.equal(waiting.block, true);
  assert.deepEqual(waiting.waitFor, ['user', 'leader']);
  assert.deepEqual(waiting.executor, { kind: 'waiting', who: 'user' });
  assert.deepEqual(todoAgent.executor, { kind: 'waiting', who: 'developer-2' });
  assert.equal(completed.executor, null);
  assert.equal(completed.kind, 'report');
  assert.equal(completed.status, 'completed');
  assert.equal('brief' in todoAgent, false);
  assert.equal(root.childCount, 2);
  assert.equal(root.openChildCount, 2);
  assert.equal(root.updateTime, '2026-12-26T10:00:00.000Z');
  assert.equal(root.reason, null);
  assert.deepEqual(root.refs, []);
  assert.equal(root.completeTime, null);
  assert.equal(mapTaskRow(cards[1], 1).executor.who, 'developer-1');
});

test('legacy DTO mapper: summary fills work.todo/stuck/container.total from Host summary plus real card list', () => {
  const payload = mapSummaryPayload(summary, cards);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.counts, { todo: 2, inprocess: 2, completed: 1, archived: 0, total: 5 });
  assert.equal(payload.work.inprocess, 1);
  assert.equal(payload.work.todo, 2);
  assert.equal(payload.aggregate.stuck, 1);
  assert.equal(payload.aggregate.blocked, 1);
  assert.equal(payload.aggregate.pending, 0);
  assert.equal(payload.aggregate.processed, 1);
  assert.equal(payload.container.total, 1);
  assert.equal(payload.container.open, 1);
  assert.equal(payload.container.empty, 0);
  const excluded = mapSummaryPayload({ ...summary, container: { open: 2, closed: 1, empty: 1 } }, [...cards, card('m4', { kind: 'module', status: 'todo' })]);
  assert.equal(excluded.work.todo, 2);
  assert.equal(excluded.container.total, 3);
});

test('legacy DTO mapper: detail maps core/detail/comments/events/children/refs without inventing attachments or file existence', () => {
  const detail = {
    core: { id: 'm1.1', title: '实现任务', kind: 'impl', weight: 2, status: 'inprocess', agent: 'developer-1', assignTo: 'developer-1', blocked: false, waitFor: [], blockReason: null, mailbox: false, removed: false, updatedAt: '2026-12-26T10:01:00.000Z', descPreview: { text: '这是真实的 brief 片段', truncated: false } },
    detail: '# 详情正文\n\n真实 Markdown',
    comments: { items: [{ id: 'c1', author: 'user:x', text: '第一条评论', createdAt: '2026-12-26T10:02:00.000Z' }, { id: 'c2', text: '第二条评论' }], nextCursor: null, hasMore: false },
    events: { items: [{ eventId: 'evt-1', type: 'task.created', at: '2026-12-26T10:00:00.000Z', by: 'leader:s1', preview: '实现任务' }, { eventId: 'evt-2', type: 'task.comment.added', at: '2026-12-26T10:02:00.000Z', by: 'user:x', preview: '第一条评论' }, { eventId: 'evt-3', type: 'task.blocked', at: '2026-12-26T10:03:00.000Z', by: 'leader:s1', preview: '等用户' }], hasMore: true, nextCursor: 'cursor-2' },
    children: [card('m1.1.1', { parentId: 'm1.1', title: '子任务' })],
    refs: [{ path: 'tasks/m1.1/report.md', kind: 'ref', bytes: null, sha256: null }],
  };
  const payload = mapDetailPayload(detail, cards);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.flows, LEGACY_FLOWS);
  assert.deepEqual(payload.kindLabels, LEGACY_KIND_LABELS);
  assert.equal(payload.node.id, 'm1.1');
  assert.equal(payload.node.brief, '这是真实的 brief 片段');
  assert.equal(payload.node.detail, '# 详情正文\n\n真实 Markdown');
  assert.equal(payload.node.reason, '第一条评论\n\n第二条评论');
  assert.equal(payload.node.updateTime, '2026-12-26T10:01:00.000Z');
  assert.deepEqual(payload.node.executor, { kind: 'acting', who: 'developer-1' });
  assert.equal(payload.node.refs[0], 'tasks/m1.1/report.md');
  assert.deepEqual(payload.refInfo, []);
  assert.equal(payload.node.events.items.length, 3);
  assert.deepEqual(payload.node.events.items.map(e => e.type), ['created', 'comment', 'blocked']);
  assert.equal(payload.node.events.items[1].comment, '第一条评论');
  assert.equal(payload.node.events.items[0].seq, 'evt-1');
  assert.equal(payload.node.events.hasMore, true);
  assert.equal(payload.node.events.nextCursor, 'cursor-2');
  assert.equal(payload.children.length, 1);
  assert.equal(payload.children[0].id, 'm1.1.1');
  assert.equal(payload.node.children[0].parentId, 'm1.1');
  assert.equal(payload.node.children[0].depth, 2);
  assert.equal('attachments' in payload, false);
  const empty = mapDetailPayload({ core: { id: 'm2', title: '待办任务', status: 'todo', kind: 'impl' }, detail: null, events: { items: [], hasMore: false, nextCursor: null }, comments: { items: [] }, children: [], refs: [] }, cards);
  assert.equal('detail' in empty.node, false);
  assert.equal(empty.node.reason, null);
  assert.equal('children' in empty.node, false);
  assert.equal(empty.refInfo.length, 0);
});

test('legacy DTO mapper: event stream maps Host task.* types back to old type vocabulary/filter query', () => {
  assert.equal(normalizeHostEventType('task.created'), 'created');
  assert.equal(normalizeHostEventType('task.comment.added'), 'comment');
  assert.equal(normalizeHostEventType('task.stage.changed'), 'stage-changed');
  assert.equal(normalizeHostEventType('task.removed'), 'removed');
  assert.equal(normalizeHostEventType('created'), 'created');
  assert.deepEqual(legacyEventTypeQuery(['created', 'blocked', 'removed']), ['task.created', 'task.blocked', 'task.removed']);
  assert.deepEqual(legacyEventTypeQuery(['changed']).includes('task.field.changed'), true);
  assert.deepEqual(legacyEventTypeQuery(['skipped']), []);
  const lookup = new Map(cards.map(c => [c.id, c]));
  const payload = mapEventsPayload({ items: [{ eventId: 'evt-1', taskId: 'm1.1', title: 'ignored', type: 'task.comment.added', at: '2026-12-26T10:02:00.000Z', by: 'user:x', preview: '评论预览' }, { eventId: 'evt-2', type: 'task.created', taskId: 'm1', at: '2026-12-26T10:00:00.000Z', by: 'leader:s1', preview: '场景根' }], hasMore: true, nextCursor: 'c2' }, lookup);
  assert.equal(payload.ok, true);
  assert.equal(payload.source, 'index');
  assert.equal(payload.windowHours, 24);
  assert.equal(payload.hasMore, true);
  assert.equal(payload.nextCursor, 'c2');
  assert.equal(payload.items.length, 2);
  assert.equal(payload.items[0].type, 'comment');
  assert.equal(payload.items[0].nodeId, 'm1.1');
  assert.equal(payload.items[0].title, '实现任务');
  assert.equal(payload.items[0].kind, 'impl');
  assert.equal(payload.items[0].comment, '评论预览');
  assert.equal(payload.items[1].type, 'created');
  assert.equal(payload.items[1].title, '场景根');
  assert.equal(payload.items[1].kind, 'scenario');
});

test('legacy DTO mapper: coop GET and error envelopes are truthful', () => {
  const on = mapCoopPayload({ enabled: true, status: 'on', expiresAtMs: 123456, ttlMs: 59000, configuredTtlMinutes: 5, ttlSource: 'team-config', warnings: ['w'] });
  assert.equal(on.ok, true);
  assert.equal(on.state.enabled, true);
  assert.equal(on.state.expiresAt, 123456);
  assert.equal(on.state.ttlMs, 300000);
  assert.equal(on.state.configuredTtlMinutes, 5);
  assert.equal(on.state.ttlSource, 'team-config');
  assert.deepEqual(on.state.warnings, ['w']);
  const expired = mapCoopPayload({ enabled: true, status: 'expired', expiresAtMs: 1, configuredTtlMinutes: 1, ttlSource: 'team-config' });
  assert.equal(expired.state.enabled, false);
  assert.equal(expired.state.status, 'expired');
  assert.equal(expired.state.ttlMs, 60000);
  const fallback = mapCoopPayload({ enabled: false, status: 'off', ttlSource: 'default' });
  assert.equal(fallback.state.ttlMs, 3600000);
  assert.deepEqual(legacyErrorBody(409, { error: { code: 'revision_conflict', message: 'conflict', retryable: false } }), { ok: false, error: { code: 'revision-conflict', message: 'conflict', retryable: false, status: 409 } });
  assert.deepEqual(legacyErrorBody(404, null), { ok: false, error: { code: 'not-found', message: 'HTTP 404', retryable: false, status: 404 } });
});

test('m149 legacy task write plan maps old UI payloads to real Host tools without identity override', () => {
  assert.deepEqual(legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'block', value: true, blockReason: '等用户确认', sessionId: 'panel' }), { tool: 'dmt_block', args: { id: 'm1', reason: '等用户确认', waitFor: ['user'] } });
  assert.deepEqual(legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'block', value: false, reason: '已确认', sessionId: 'panel' }), { tool: 'dmt_unblock', args: { id: 'm1', reason: '已确认' } });
  assert.throws(() => legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'block', value: 'yes' }), /布尔值/);
  assert.equal(legacyAppendedComment('旧评论\n\n【评论 · 2026-12-26】新评论', '旧评论'), '【评论 · 2026-12-26】新评论');
  assert.equal(legacyAppendedComment('【评论 · 2026-12-26】新评论', ''), '【评论 · 2026-12-26】新评论');
  assert.equal(legacyAppendedComment('独立评论', '旧评论'), '独立评论');
  assert.deepEqual(legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'reason', value: '旧评论\n\n【评论 · 2026-12-26】新评论' }, '旧评论'), { tool: 'dmt_comment', args: { id: 'm1', text: '【评论 · 2026-12-26】新评论' } });
  assert.throws(() => legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'reason', value: '旧评论' }, '旧评论'), /评论不能为空/);
  assert.deepEqual(legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'status', value: 'inprocess' }), { tool: 'dmt_progress', args: { id: 'm1', field: 'status', value: 'inprocess' } });
  assert.deepEqual(legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'title', value: '新标题', reason: '改名' }), { tool: 'dmt_change', args: { id: 'm1', field: 'title', value: '新标题', reason: '改名' } });
  assert.deepEqual(legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'weight', value: 4 }), { tool: 'dmt_change', args: { id: 'm1', field: 'weight', value: 4 } });
  assert.deepEqual(legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'stage', value: 'review', reason: '到验收' }), { tool: 'dmt_change', args: { id: 'm1', field: 'stage', value: 'review', reason: '到验收' } });
  assert.throws(() => legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'reviewed', value: 'pending' }), /不支持的字段/);
  assert.deepEqual(legacyTaskWritePlan('/tasks/add', { parentId: 'm1', title: '新子任务', kind: 'impl', weight: '3', brief: '摘要', detail: '正文', agent: 'developer-2', sessionId: 'panel' }), { tool: 'dmt_create', args: { title: '新子任务', weight: 3, parentId: 'm1', kind: 'impl', brief: '摘要', detail: '正文', agent: 'developer-2' } });
  assert.deepEqual(legacyTaskWritePlan('/tasks/add', { title: '默认权重' }), { tool: 'dmt_create', args: { title: '默认权重', weight: 2 } });
  assert.throws(() => legacyTaskWritePlan('/tasks/add', { title: 'x', weight: 1.5 }), /weight 必须是整数/);
  assert.deepEqual(legacyTaskWritePlan('/tasks/move', { id: 'm1.1', beforeId: 'm1.2', sessionId: 'panel' }), { tool: 'dmt_move', args: { id: 'm1.1', beforeId: 'm1.2' } });
  assert.deepEqual(legacyTaskWritePlan('/tasks/move', { id: 'm1.1', afterId: 'm1.2' }), { tool: 'dmt_move', args: { id: 'm1.1', afterId: 'm1.2' } });
  assert.throws(() => legacyTaskWritePlan('/tasks/move', { id: 'm1.1' }), /缺少 beforeId 或 afterId/);
  assert.throws(() => legacyTaskWritePlan('/tasks/move', { id: 'm1.1', beforeId: 'm1.2', parentId: 'm2' }), /跨父移动/);
  assert.deepEqual(legacyTaskWritePlan('/tasks/archive', { id: 'm5', reason: '已完成并归档', sessionId: 'panel' }), { tool: 'dmt_archive', args: { id: 'm5', reason: '已完成并归档' } });
  assert.throws(() => legacyTaskWritePlan('/tasks/archive', { id: 'm5', reason: ' ' }), /归档必须填写理由/);
  assert.deepEqual(legacyTaskWritePlan('/tasks/remove', { id: 'm4', confirm: true, sessionId: 'panel' }), { tool: 'dmt_remove', args: { id: 'm4' } });
  assert.deepEqual(legacyTaskWritePlan('/tasks/accept', { id: 'm2', comment: '通过', next: 'leader', skipTo: 'end', force: true, sessionId: 'panel' }), { tool: 'dmt_accept', args: { id: 'm2', comment: '通过' } });
  assert.deepEqual(legacyTaskWritePlan('/tasks/accept', { id: 'm2', comment: '  ', next: 'member' }), { tool: 'dmt_accept', args: { id: 'm2' } });
  assert.deepEqual(legacyTaskWritePlan('/tasks/reject', { id: 'm2', reason: '不满足验收口径', sessionId: 'panel' }), { tool: 'dmt_reopen', args: { id: 'm2', reason: '不满足验收口径' } });
  assert.deepEqual(legacyTaskWritePlan('/tasks/reopen', { id: 'm2', reason: '重做' }), { tool: 'dmt_reopen', args: { id: 'm2', reason: '重做' } });
  assert.throws(() => legacyTaskWritePlan('/tasks/archive', { reason: 'x' }), /缺少节点 id/);
  assert.deepEqual(legacyTaskWritePlan('/tasks/set', { id: 'm1', field: 'block', value: true, blockReason: '', reason: 'x' }), { tool: 'dmt_block', args: { id: 'm1', reason: '', waitFor: ['user'] } });
  assert.equal(legacyTaskWritePlan('/tasks/separate', { id: 'm1' }), null);
});

const settingsHostConfig = {
  revision: 4, schemaVersion: 1, source: 'team-config', readOnly: false, restartRequiredFields: [], effectiveKeys: ['cooperativeMode.ttlMinutes', 'attachments.tagLibrary'], storedOnlyKeys: ['team.assetsDir', 'thresholds.stallTurns', 'thresholds.reminderCooldown', 'thresholds.auditWindow', 'thresholds.maxReminders', 'thresholds.squeezeAfterMiss', 'patrol.prompt', 'constraints.text', 'issues.destination'], warnings: [],
  fields: [
    { key: 'cooperativeMode.ttlMinutes', label: '协同模式 TTL（分钟）', type: 'integer', value: '5', effective: true, source: 'team-config', default: '60', min: 1, max: 1440, restartRequired: false, description: '协同模式开启后的有效时长（1–1440 分钟，默认 60）；保存后对新的开启或续期生效，不追溯调整已有到期时间。' },
    { key: 'coop.ttlMinutes', label: '协同模式 TTL（分钟）', type: 'integer', value: '5', effective: true, source: 'team-config', default: '60', min: 1, max: 1440, aliasOf: 'cooperativeMode.ttlMinutes' },
    { key: 'team.assetsDir', label: '团队资产目录（相对工作区）', type: 'string', value: 'assets-lab', effective: false, source: 'team-config', default: '', description: '留空使用工作区内建目录。' },
    { key: 'thresholds.stallTurns', label: '连续干活判定间隔（轮）', type: 'integer', value: '7', effective: false, source: 'team-config', default: '5', description: '连续多轮无进展才判定停滞。' },
    { key: 'thresholds.reminderCooldown', label: '提醒冷却（轮）', type: 'integer', value: '3', effective: false, source: 'default', default: '3', description: '两次提醒之间的最小轮数。' },
    { key: 'thresholds.auditWindow', label: '审计窗口（轮）', type: 'integer', value: '10', effective: false, source: 'default', default: '10', description: '巡检/审计观察窗口。' },
    { key: 'thresholds.maxReminders', label: '窗口内最多提醒次数', type: 'integer', value: '3', effective: false, source: 'default', default: '3', description: '同一窗口内提醒上限。' },
    { key: 'thresholds.squeezeAfterMiss', label: '错过几窗后放宽压缩（0=不补）', type: 'integer', value: '0', effective: false, source: 'default', default: '0', description: '0 表示不自动放宽。' },
    { key: 'patrol.prompt', label: '巡检提示词', type: 'string', value: '旧巡检词', effective: false, source: 'team-config', default: '', description: '留空使用内置巡检提示词。' },
    { key: 'constraints.text', label: '约束/纪律文案补充', type: 'string', value: '', effective: false, source: 'default', default: '', description: '留空使用内置团队纪律。' },
    { key: 'attachments.tagLibrary', label: '附件标签库', type: 'string', value: '评审,紧急', effective: true, source: 'team-config', default: '', description: '逗号分隔的自定义标签（最多32个，每个1–32码点，不含内置 调查/交付/验收）；配置后附件新标签仅允许内置+自定义或本附件已有标签，留空沿用自由标签。' },
    { key: 'issues.destination', label: '插件问题落点', type: 'string', value: '', effective: false, source: 'default', default: '', description: '留空使用默认落点。' },
  ],
};

test('m149 legacy settings view maps real Host config to old editable groups and translates old saves back to Host patch', () => {
  const view = mapLegacyConfigView(settingsHostConfig);
  assert.equal(view.ok, true);
  assert.equal(view.exists, true);
  assert.equal(view.configRevision, 4);
  assert.equal(view.config.teamDir, '');
  assert.deepEqual(view.config.workflow.cooperativeMode, { ttlMinutes: 5 });
  assert.equal(view.config.workflow.thresholds, undefined);
  assert.equal(view.config.workflow.patrol, undefined);
  assert.equal(view.config.workflow.constraints, undefined);
  assert.deepEqual(view.editable.numbers.map(item => item.key), ['cooperativeMode.ttlMinutes']);
  assert.equal(view.editable.numbers[0].default, 60);
  assert.equal(view.editable.numbers[0].min, 1);
  assert.equal(view.editable.numbers[0].max, 1440);
  assert.equal(view.editable.numbers[0].description.includes('仅存取'), false);
  assert.equal(view.editable.numbers[0].description.includes('保存后对新的开启或续期生效'), true);
  assert.equal(view.editable.numbers[0].label.includes('尚未生效'), false);
  assert.deepEqual(view.editable.texts, []);
  assert.equal(view.editable.bools.length, 0);
  assert.deepEqual(view.storedOnly.map(item => item.key), ['team.assetsDir', 'thresholds.stallTurns', 'patrol.prompt']);
  assert.equal(view.storedOnly.find(item => item.key === 'thresholds.stallTurns').value, '7');
  assert.deepEqual(view.editable.attachmentTagLibrary.builtins, ['调查', '交付', '验收']);
  assert.deepEqual(view.editable.attachmentTagLibrary.custom, ['评审', '紧急']);
  assert.equal(view.editable.attachmentTagLibrary.description.includes('留空沿用自由标签'), true);
  assert.equal(view.editable.attachmentTagLibrary.description.includes('仅存取'), false);
  assert.equal(view.configPath.includes('仅展示当前生效的字段'), true);
  assert.deepEqual(view.capabilities, { configSave: true, configRead: true, configSync: false, configOverwriteBackup: false, teamDirEditor: false });
  assert.equal(view.capabilityNotes.configSync.includes('当前重构后端未提供保存并复制到工作区/备份 .bak'), true);
  assert.equal(view.capabilityNotes.configSync.includes('请使用保存配置写入 Host'), true);
  assert.equal(JSON.stringify(view).includes('coop.ttlMinutes'), false);
  const patch = legacyConfigPatchFromBody({ revision: 4, teamDir: 'assets-next', workflow: { cooperativeMode: { ttlMinutes: 15 }, thresholds: { stallTurns: 9, reminderCooldown: 4 }, patrol: { prompt: '新巡检词' }, constraints: { text: '约束补充' }, attachmentTagLibrary: ['评审', '新标签'], toolBlacklistMessages: { leader: 'ignored' }, turnRules: {} } }, settingsHostConfig);
  assert.deepEqual(patch, { 'cooperativeMode.ttlMinutes': '15', 'thresholds.stallTurns': '9', 'thresholds.reminderCooldown': '4', 'patrol.prompt': '新巡检词', 'constraints.text': '约束补充', 'attachments.tagLibrary': '评审,新标签', 'team.assetsDir': 'assets-next' });
  assert.equal('coop.ttlMinutes' in patch, false);
  const reset = legacyConfigPatchFromBody({ revision: 4, workflow: { cooperativeMode: {}, thresholds: {}, attachmentTagLibrary: [] } }, settingsHostConfig);
  assert.deepEqual(reset, { 'cooperativeMode.ttlMinutes': null, 'thresholds.stallTurns': null, 'thresholds.reminderCooldown': null, 'thresholds.auditWindow': null, 'thresholds.maxReminders': null, 'thresholds.squeezeAfterMiss': null, 'attachments.tagLibrary': '' });
  const clears = legacyConfigPatchFromBody({ revision: 4, workflow: { patrol: { prompt: '' }, constraints: { text: '' }, issues: { destination: '' } } }, settingsHostConfig);
  assert.deepEqual(clears, { 'patrol.prompt': '', 'constraints.text': '', 'issues.destination': '' });
  assert.deepEqual(legacyConfigPatchFromBody({ revision: 4, workflow: {} }, settingsHostConfig), {});
});

test('m149 legacy attachments mapper uses typed attachments and content blob refs without path probing', () => {
  const sha = 'a'.repeat(64);
  const detail = { attachments: { items: [
    { id: 'att-report', attachmentId: 'att-report', taskId: 'm1.1', version: 2, status: 'ready', name: 'report.md', mime: 'text/markdown', size: 42, sha256: sha, tags: [{ tagId: 't1', label: '交付' }] },
    { id: 'att-pending', attachmentId: 'att-pending', taskId: 'm1.1', version: 1, status: 'uploading', name: 'pending.md', mime: 'text/markdown', size: 5, sha256: sha, tags: [] },
  ] } };
  const payload = mapLegacyAttachmentsPayload(detail, 'team-a', { key: 'attachments.tagLibrary', value: '评审,紧急' });
  assert.equal(payload.ok, true);
  assert.equal(payload.files.length, 1);
  assert.deepEqual(payload.files[0], { name: 'report.md', exists: true, isDirectory: false, bytes: 42, path: 'attachments/team-a/att-report/report.md', tags: ['交付'], metadata: { attachmentId: 'att-report', version: 2, sha256: sha, mime: 'text/markdown', status: 'ready', createdAt: null, updatedAt: null } });
  assert.deepEqual(payload.tagLibrary, { builtins: ['调查', '交付', '验收'], custom: ['评审', '紧急'] });
  assert.equal(attachmentBlobRefOf('team-a', detail.attachments.items[0]), `blob:attachments/team-a/att-report/v2-${sha}.bin`);
  assert.equal(attachmentBlobRefOf('team-a', { attachmentId: '../x', version: 1, sha256: sha }), null);
  assert.equal(attachmentBlobRefOf('team-a', { attachmentId: 'att-1', version: 0, sha256: sha }), null);
  assert.equal(attachmentBlobRefOf('team-a', { attachmentId: 'att-1', version: 1, sha256: 'bad' }), null);
  assert.equal(legacyAttachmentViewKindOf('report.md'), 'markdown');
  assert.equal(legacyAttachmentViewKindOf('diagram.PNG'), 'image');
  assert.equal(legacyAttachmentViewKindOf('notes.txt'), null);
});

const OWNER_TOKEN = 'legacy-owner-secret-for-test';
const ADAPTER_TOKEN = 'adapter-secret-must-not-leak';

function responseJson(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function makeHarness(options = {}) {
  const registered = new Map();
  const webServer = { register(route) { registered.set(route.path, route); return () => registered.delete(route.path); } };
  const connection = { async admit(req) {
    if (req.headers['x-test-owner'] === 'no') return { peer: { principal: { kind: 'user' }, signal: { aborted: false } } };
    return { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } };
  } };
  const bindings = options.bindings ?? { 'sess-leader': { managed: true, teamId: 'team-a', role: 'leader' }, 'sess-member': { managed: true, teamId: 'team-a', role: 'member' }, 'sess-other-team': { managed: true, teamId: 'team-b', role: 'leader' } };
  const resolveBinding = async sid => bindings[sid] ?? null;
  const listManagedLeaders = async teamId => Object.entries(bindings).filter(([, b]) => b.managed === true && b.role === 'leader' && (!teamId || b.teamId === teamId)).map(([sid]) => sid).sort();
  const calls = [];
  const settingsWrites = [];
  const coopWrites = [];
  const m150Writes = [];
  const ruleWrites = [];
  const promptWrites = [];
  const completeWrites = [];
  const ruleState = { ok: true, available: true, teamId: 'team-a', configRevision: 4, ruleSetRevision: 'moss.test.rules.v1', sourceHash: 'sha256:' + 'a'.repeat(64), rules: [
    { ruleId: 'moss.test.alpha', title: 'Rule alpha', description: '规则 alpha 的中文描述', templateId: 'constraint.test.alpha.v1', promptCustomizable: true, defaultPromptText: '默认提示 {actionableCount}', promptText: '', promptOverridden: false, trigger: 'turn/end', disposition: 'continue', severity: 'info', roleScopes: ['leader'], actions: [{ actionId: 'remind', type: 'moss.prompt.inject' }], enabledByDefault: true, enabled: true, overridden: false },
    { ruleId: 'moss.test.beta', title: 'Rule beta', description: '', templateId: null, promptCustomizable: false, defaultPromptText: '', promptText: '', promptOverridden: false, trigger: 'timer/tick', disposition: 'warn', severity: 'info', roleScopes: ['leader', 'developer'], actions: [], enabledByDefault: false, enabled: false, overridden: false },
  ], overrides: [] };
  const extraAttachments = Array.isArray(options.extraAttachments) ? options.extraAttachments : [];
  const imageContents = options.imageContents ?? {};
  const m150 = { discussion: { revision: 3, answered: false }, leaderMode: { mode: 'normal', valid: true, modes: ['normal', 'commander', 'hero'], leaderEpoch: 3, revision: 1, updatedAtMs: 1000, commander: { enabled: false, whitelist: ['dmt_*'] }, hero: { toolBlacklist: ['read'] } }, modelPolicy: { revision: 2, leaderEpoch: 3, policy: null } };
  const fetchImpl = options.fetchImpl ?? (async (url, init) => {
    calls.push({ url: String(url), init, body: init?.body ? JSON.parse(String(init.body)) : null, headers: init?.headers ?? {} });
    const pathname = new URL(url).pathname;
    if (options.hostErrorStatus) return responseJson({ ok: false, error: { code: options.hostErrorCode ?? 'task_not_found', message: options.hostErrorMessage ?? 'task missing', retryable: false } }, options.hostErrorStatus);
    const completeMatch = /^\/v1\/teams\/[^/]+\/tasks\/([^/]+)\/user-complete$/.exec(pathname);
    if (completeMatch) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      completeWrites.push({ taskId: completeMatch[1], body, headers: init.headers ?? {} });
      if (options.completeError) return responseJson({ error: { code: options.completeError.code, message: options.completeError.message ?? 'complete failed', retryable: false } }, options.completeError.status);
      return responseJson({ ok: true, taskId: completeMatch[1], status: 'completed', stage: 'delivery', flow: 'scenario', rev: 8, eventTypes: ['task.submitted'], replayed: false, subtreeReview: { taskId: completeMatch[1], childCount: 1, unclosedCount: 1, childIds: ['m1.1.1'] } });
    }
    if (pathname.endsWith('/owner-tools/dmt_summary')) return responseJson({ ok: true, data: summary });
    if (pathname.endsWith('/owner-tools/dmt_list')) {
      const body = JSON.parse(String(init.body));
      if (body.arguments.cursor === 'page-2') return responseJson({ ok: true, data: { items: cards.slice(3), total: 5, nextCursor: null, truncated: false } });
      return responseJson({ ok: true, data: { items: cards.slice(0, 3), total: 5, nextCursor: 'page-2', truncated: true } });
    }
    if (pathname.endsWith('/owner-tools/dmt_detail')) return responseJson({ ok: true, data: { core: { id: 'm1.1', title: '实现任务', kind: 'impl', weight: 2, status: 'inprocess', agent: 'developer-1', assignTo: 'developer-1', blocked: false, waitFor: [], mailbox: false, removed: false, updatedAt: '2026-12-26T10:01:00.000Z', descPreview: { text: '这是真实的 brief 片段', truncated: false } }, detail: '# 详情正文', events: { items: [{ eventId: 'evt-1', type: 'task.created', at: '2026-12-26T10:00:00.000Z', by: 'leader:sess-leader', preview: '实现任务' }], hasMore: false, nextCursor: null }, comments: { items: [{ id: 'c-old', author: 'leader:sess-leader', text: '旧评论' }] }, attachments: { items: [{ id: 'att-report', attachmentId: 'att-report', taskId: 'm1.1', version: 2, status: 'ready', name: 'report.md', mime: 'text/markdown', size: 42, sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', tags: [{ tagId: 't1', label: '交付' }] }, ...extraAttachments] }, children: [], refs: [] } });
    if (pathname.endsWith('/owner-tools/dmt_content_read')) return responseJson({ ok: true, data: { ref: JSON.parse(String(init.body)).arguments.ref, offset: 0, nextOffset: null, truncated: false, content: '# 真实报告\n\n来自 Host 的 Markdown', kind: 'text', mime: 'text/markdown; charset=utf-8', totalBytes: 42 } });
    if (pathname.endsWith('/owner-tools/dmt_events')) return responseJson({ ok: true, data: { items: [{ eventId: 'evt-1', taskId: 'm1.1', type: 'task.comment.added', at: '2026-12-26T10:02:00.000Z', by: 'user:x', preview: '评论预览' }], hasMore: false, nextCursor: null } });
    if (pathname.endsWith('/settings/coop')) {
      if (String(init?.method ?? 'GET').toUpperCase() === 'GET') return responseJson({ enabled: true, status: 'on', expiresAtMs: 123456, ttlMs: 59000, configuredTtlMinutes: 5, ttlSource: 'team-config', warnings: [] });
      const body = JSON.parse(String(init.body));
      coopWrites.push({ body, headers: init.headers });
      return responseJson({ ok: true, state: { enabled: body.enabled === true, status: body.enabled === true ? 'on' : 'off', expiresAtMs: body.enabled === true ? 123500 : null, ttlMs: body.enabled === true ? 59000 : null, leaderEpoch: 3, updatedAtMs: 64500, configuredTtlMinutes: 5, ttlSource: 'team-config', warnings: [] }, executed: true, effectiveTtlMs: body.enabled === true ? 300000 : null, ttlSource: 'team-config', configuredTtlMinutes: 5 });
    }
    if (pathname.endsWith('/settings/config')) {
      if (String(init?.method ?? 'GET').toUpperCase() === 'GET') return responseJson(settingsHostConfig);
      const body = JSON.parse(String(init.body));
      settingsWrites.push({ url: String(url), body, headers: init.headers });
      return responseJson({ ok: true, revision: 5, changedFields: Object.keys(body.patch), restartRequired: false, executed: true, state: { revision: 5, restartRequiredFields: [], effectiveKeys: settingsHostConfig.effectiveKeys, storedOnlyKeys: settingsHostConfig.storedOnlyKeys, warnings: [], fields: settingsHostConfig.fields } });
    }
    if (pathname.endsWith('/settings/runtime')) return responseJson({ leaderEpoch: 3, status: 'ok' });
    if (pathname.endsWith('/settings/constraint-rules/prompt')) {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      promptWrites.push({ body, headers: init.headers });
      const target = ruleState.rules.find(rule => rule.ruleId === body?.ruleId);
      if (!target) return responseJson({ error: { code: 'unknown_rule', message: 'unknown constraint rule', retryable: false } }, 404);
      if (target.promptCustomizable !== true) return responseJson({ error: { code: 'rule_not_customizable', message: 'constraint rule has no customizable prompt', retryable: false } }, 400);
      if (body.expectedRevision !== ruleState.configRevision) return responseJson({ error: { code: 'revision_conflict', message: 'revision conflict', retryable: false } }, 409);
      target.promptText = body.promptText === null ? '' : String(body.promptText).trim();
      target.promptOverridden = body.promptText !== null && String(body.promptText).trim() !== '';
      ruleState.configRevision += 1;
      return responseJson({ ok: true, revision: ruleState.configRevision, changedRuleId: target.ruleId, promptText: target.promptText, defaultPromptText: target.defaultPromptText, promptOverridden: target.promptOverridden, state: ruleState });
    }
    if (pathname.endsWith('/settings/constraint-rules')) {
      if (String(init?.method ?? 'GET').toUpperCase() === 'GET') return responseJson(ruleState);
      const body = JSON.parse(String(init.body));
      ruleWrites.push({ body, headers: init.headers });
      const target = ruleState.rules.find(rule => rule.ruleId === body.ruleId);
      if (!target) return responseJson({ error: { code: 'unknown_rule', message: 'unknown constraint rule', retryable: false } }, 404);
      if (body.expectedRevision !== ruleState.configRevision) return responseJson({ error: { code: 'revision_conflict', message: 'revision conflict', retryable: false } }, 409);
      target.enabled = body.enabled === true;
      target.overridden = target.enabled !== target.enabledByDefault;
      ruleState.configRevision += 1;
      ruleState.overrides = ruleState.rules.filter(rule => rule.overridden).map(rule => ({ ruleId: rule.ruleId, enabled: rule.enabled }));
      return responseJson({ ok: true, revision: ruleState.configRevision, changedRuleId: target.ruleId, enabled: target.enabled, overridden: target.overridden, state: ruleState });
    }
    if (pathname.endsWith('/owner-tools/dmt_discussion_read')) {
      const rich = { hasBoard: true, round: 1, revision: m150.discussion.revision, isArchived: false, rounds: [{ round: 1, title: '交付决策', status: 'active', mode: 'discussion' }], mode: 'discussion', title: '交付决策', intro: '请选择是否继续', status: 'active', scope: { taskIds: ['m1'], includeDescendants: true }, expiresAt: null, readOnly: false, expiredNow: false, counts: { items: 1, answers: m150.discussion.answered ? 1 : 0, pending: 1, answered: m150.discussion.answered ? 1 : 0 }, pendingCount: 1, awaitingLeaderCount: 1, items: [{ id: 'q1', order: 1, title: '是否继续', context: '真实上下文', sourceRefs: ['m1'], selection: 'single', allowOther: true, options: [{ id: 'a', label: '继续', description: '按原计划' }, { id: 'b', label: '暂停' }], answer: m150.discussion.answered ? '继续' : null, answerDetail: m150.discussion.answered ? { kind: 'choose', selected: ['a'], otherText: null, note: '同意', answerRevision: 1, answeredAtMs: 100 } : null, disposition: 'open', displayState: m150.discussion.answered ? 'answered' : 'pending' }], requests: [], delivery: { pendingCount: 0, lastRequestId: 'req-1', lastRequestKind: 'deliver-result', lastRequestStatus: 'delivered', lastRequestAtMs: 100 }, includeArchived: false, includeRequests: true };
      return responseJson({ ok: true, data: { hasBoard: true, round: 1, revision: m150.discussion.revision, items: [{ id: 'q1', answer: rich.items[0].answer }], counts: { items: 1 } }, extensions: { 'x-moss-discussion-ui': rich } });
    }
    if (pathname.endsWith('/owner-tools/dmt_discussion_write')) {
      const body = JSON.parse(String(init.body));
      m150Writes.push({ kind: 'discussion', body });
      if (body.arguments.baseRevision !== m150.discussion.revision) return responseJson({ ok: false, error: { code: 'revision_conflict', message: '讨论板已被更新', retryable: false } }, 409);
      m150.discussion.answered = true; m150.discussion.revision += 1;
      return responseJson({ ok: true, data: { commandId: body.commandId, revision: m150.discussion.revision, round: 1, action: 'patch', answers: { received: body.arguments.answers.length, itemIds: ['q1'] }, counts: { items: 1, answers: 1, pending: 1 }, pendingCount: 1 } });
    }
    if (pathname.endsWith('/settings/leader-mode')) {
      if ((init?.method ?? 'GET').toUpperCase() === 'POST') { const body = JSON.parse(String(init.body)); m150Writes.push({ kind: 'leader-mode', body }); m150.leaderMode = { ...m150.leaderMode, mode: body.mode, revision: m150.leaderMode.revision + 1, updatedAtMs: 2000, commander: { ...m150.leaderMode.commander, enabled: body.mode === 'commander' || body.mode === 'hero' } }; return responseJson({ ok: true, state: m150.leaderMode, executed: true }); }
      return responseJson(m150.leaderMode);
    }
    if (pathname.endsWith('/settings/commander')) {
      const body = JSON.parse(String(init.body)); m150Writes.push({ kind: 'commander', body });
      const mode = body.enabled ? 'commander' : (m150.leaderMode.mode === 'commander' ? 'normal' : m150.leaderMode.mode);
      m150.leaderMode = { ...m150.leaderMode, mode, commander: { ...m150.leaderMode.commander, enabled: body.enabled }, revision: m150.leaderMode.revision + 1, updatedAtMs: 2500 };
      return responseJson({ ok: true, state: { enabled: body.enabled, mode, revision: m150.leaderMode.revision }, executed: true });
    }
    if (pathname.endsWith('/settings/model-policy')) {
      if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
        const body = JSON.parse(String(init.body)); m150Writes.push({ kind: 'model-policy', body });
        m150.modelPolicy = { ...m150.modelPolicy, revision: m150.modelPolicy.revision + 1, policy: body.policy === null ? null : { schemaVersion: 1, mode: 'role', leader: body.policy.leader, member: body.policy.member } };
        return responseJson({ ok: true, ...m150.modelPolicy, executed: true, changed: true, cleared: body.policy === null });
      }
      return responseJson({ ok: true, ...m150.modelPolicy, supported: true, readOnly: false, canEdit: true });
    }
    const contentMatch = /^\/v1\/teams\/[^/]+\/attachments\/([^/]+)\/content$/.exec(pathname);
    if (contentMatch) {
      const fixture = imageContents[contentMatch[1]];
      if (!fixture) return responseJson({ error: { code: 'not_found', message: 'attachment content not found' } }, 404);
      if (fixture.status) return responseJson({ error: { code: fixture.code ?? 'conflict', message: 'fixture content error' } }, fixture.status);
      const bytes = fixture.overrideBytes ?? fixture.bytes;
      const headers = { 'content-type': fixture.responseMime ?? fixture.mime, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
      if (fixture.contentLength !== undefined) headers['content-length'] = String(fixture.contentLength);
      return new Response(bytes, { status: 200, headers });
    }
    if (pathname.includes('/owner-tools/')) { const tool = pathname.split('/').pop(); return responseJson({ ok: true, data: { taskId: 'm1', status: 'completed', rev: 2, legacyTestTool: tool } }); }
    return responseJson({ ok: false, error: { code: 'not_found', message: 'not found' } }, 404);
  });
  const runtimeCalls = [];
  const defaultRuntime = { onPolicySaved: async args => { const response = args?.response ?? {}; runtimeCalls.push({ teamId: args.teamId, leaderSessionId: args.leaderSessionId, responseRevision: response.revision, responsePolicy: response.policy }); return { ok: true, teamId: args.teamId, leaderSessionId: args.leaderSessionId, trigger: 'policy-save', revision: Number(response.revision ?? 0), cleared: response.policy === null, replayed: false, applied: 1, cached: 0, failed: 0, targets: [{ target: 'leader', role: 'leader', sessionId: args.leaderSessionId, status: 'applied', selected: { provider: response.policy?.leader?.provider, model: response.policy?.leader?.model } }] }; } };
  const selectedRuntime = options.modelPolicyRuntime !== undefined ? options.modelPolicyRuntime : defaultRuntime;
  const plugin = createLegacyUiBffPlugin({ baseUrl: 'http://127.0.0.1:39410', ownerToken: OWNER_TOKEN, fetchImpl, resolveBinding, listManagedLeaders, allowedTeams: ['team-a'], ...(Array.isArray(options.allowedHosts) ? { allowedHosts: options.allowedHosts } : {}), ...(typeof options.resolvePluginPaths === 'function' ? { resolvePluginPaths: options.resolvePluginPaths } : {}), onWarning: () => {}, ...(selectedRuntime ? { modelPolicyRuntime: selectedRuntime } : {}) });
  const ctx = { webServer, connection };
  return { plugin, ctx, registered, calls, settingsWrites, coopWrites, m150Writes, ruleWrites, promptWrites, completeWrites, ruleState, m150, runtimeCalls };
}

let seq = 0;
async function callRoute(harness, method, url, headers = {}, bodyValue = undefined) {
  const pathname = url.split('?')[0];
  const handler = harness.registered.get(pathname)?.handler;
  assert.ok(handler, 'route registered ' + pathname);
  const req = { method, url, headers: { host: '127.0.0.1:39410', 'x-test-owner': 'yes', ...headers }, ...(bodyValue !== undefined ? { body: Buffer.from(JSON.stringify(bodyValue), 'utf8') } : {}) };
  let status = null; let body = null; let text = ''; let headersOut = {};
  let rawBytes = null;
  const res = { writableEnded: false, writeHead(code, headers) { status = code; headersOut = headers || {}; this.writableEnded = false; }, end(value) { if (Buffer.isBuffer(value) || value instanceof Uint8Array) { rawBytes = Buffer.from(value); text = rawBytes.toString('utf8'); body = null; } else { text = value == null ? '' : String(value); rawBytes = Buffer.from(text, 'utf8'); try { body = JSON.parse(text); } catch { body = null; } } this.writableEnded = true; } };
  await handler(req, res);
  return { status, body, text, headers: headersOut, bytes: rawBytes };
}

test('legacy-ui-bff route integration: owner admission, real Host owner-tools mapping, pagination, coop and explicit Phase B degradation', async () => {
  const h = makeHarness();
  await h.plugin.apply(h.ctx);
  assert.equal(h.plugin.state.routes, h.registered.size);
  assert.equal(h.registered.has('/tasks-summary'), true);
  assert.equal(h.registered.has('/moss-team/client/settings/config'), false);
  const denied = await callRoute(h, 'GET', '/tasks-summary?sessionId=sess-leader', { 'x-test-owner': 'no' });
  assert.equal(denied.status, 403);
  assert.equal(denied.text, 'forbidden');
  assert.equal(h.calls.length, 0);
    const nonLeader = await callRoute(h, 'GET', '/tasks-summary?sessionId=sess-member');
    assert.equal(nonLeader.status, 403);
    assert.equal(nonLeader.body.ok, false);
    assert.equal(nonLeader.body.error.code, 'leader-required');
    assert.equal(nonLeader.body.error.retryable, true);
    const unbound = await callRoute(h, 'GET', '/tasks-summary?sessionId=sess-unknown');
    assert.equal(unbound.status, 403);
    assert.equal(unbound.body.error.code, 'session-unbound');
    assert.equal(unbound.body.error.retryable, true);
    assert.match(unbound.body.error.message, /尚未绑定 MOSS 团队/);
  const otherTeam = await callRoute(h, 'GET', '/tasks-list?sessionId=sess-other-team');
  assert.equal(otherTeam.status, 403);
  assert.equal(otherTeam.body.error.code, 'team-forbidden');
  assert.equal(h.calls.length, 0);
  const listed = await callRoute(h, 'GET', '/tasks-list?sessionId=sess-leader&status=active&fields=id,title,reason');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.ok, true);
  assert.equal(listed.body.nodes.length, 5);
  assert.equal(listed.body.nodes.find(n => n.id === 'm1.1').depth, 1);
  assert.equal(listed.body.nodes.find(n => n.id === 'm1.2').executor.who, 'user');
  assert.deepEqual(listed.body.flows.imp.stages.map(s => s.label), ['开发', '验收']);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].body.arguments.cursor, undefined);
  assert.equal(h.calls[1].body.arguments.cursor, 'page-2');
  for (const call of h.calls) {
    assert.equal(call.url.startsWith('http://127.0.0.1:39410/v1/teams/team-a/owner-tools/'), true);
    assert.equal(call.headers.authorization, `Bearer ${OWNER_TOKEN}`);
    assert.equal(call.headers['x-moss-owner-session-id'], 'sess-leader');
    assert.equal(call.body.toolVersion, '1');
    assert.equal(typeof call.body.commandId, 'string');
    assert.equal(call.headers['x-moss-leader-session-id'], undefined);
  }
  const summaryResp = await callRoute(h, 'GET', '/tasks-summary?sessionId=sess-leader&status=active');
  assert.equal(summaryResp.status, 200);
  assert.equal(summaryResp.body.ok, true);
  assert.equal(summaryResp.body.work.todo, 2);
  assert.equal(summaryResp.body.aggregate.stuck, 1);
  assert.equal(summaryResp.body.container.total, 1);
  const detailResp = await callRoute(h, 'GET', '/tasks-detail?id=m1.1&sessionId=sess-leader&cursor=cursor-2');
  assert.equal(detailResp.status, 200);
  assert.equal(detailResp.body.node.id, 'm1.1');
  assert.equal(detailResp.body.node.detail, '# 详情正文');
  assert.equal(detailResp.body.node.events.items[0].type, 'created');
  const detailCall = h.calls.find(c => c.url.includes('/owner-tools/dmt_detail'));
  assert.deepEqual(detailCall.body.arguments, { id: 'm1.1', sections: ['core', 'detail', 'events', 'comments', 'children', 'refs', 'reviews'], cursor: 'cursor-2' });
  const invalidDetail = await callRoute(h, 'GET', '/tasks-detail?id=../x&sessionId=sess-leader');
  assert.equal(invalidDetail.status, 400);
  assert.equal(invalidDetail.body.error.code, 'invalid-input');
  const eventsResp = await callRoute(h, 'GET', '/tasks-events?sessionId=sess-leader&types=comment,blocked&cursor=c1');
  assert.equal(eventsResp.status, 200);
  assert.equal(eventsResp.body.source, 'index');
  assert.equal(eventsResp.body.windowHours, 24);
  assert.equal(eventsResp.body.items[0].type, 'comment');
  assert.equal(eventsResp.body.items[0].title, '实现任务');
  const eventsCall = h.calls.find(c => c.url.includes('/owner-tools/dmt_events'));
  assert.deepEqual(eventsCall.body.arguments.types, ['task.comment.added', 'task.blocked']);
  assert.equal(eventsCall.body.arguments.cursor, 'c1');
  assert.equal(eventsCall.body.arguments.limit, 50);
  assert.equal(typeof eventsCall.body.arguments.since, 'string');
  const coopResp = await callRoute(h, 'GET', '/moss-team/cooperative-mode?sessionId=sess-leader');
  assert.equal(coopResp.status, 200);
  assert.equal(coopResp.body.state.enabled, true);
  assert.equal(coopResp.body.state.ttlMs, 300000);
  assert.equal(coopResp.body.state.ttlSource, 'team-config');
  const coopCall = h.calls.find(c => c.url.endsWith('/settings/coop'));
  assert.equal(coopCall.headers.authorization, `Bearer ${OWNER_TOKEN}`);
  assert.equal(coopCall.headers['x-moss-owner-session-id'], 'sess-leader');
  const resetState = await callRoute(h, 'GET', '/session-reset/state?sessionId=sess-leader');
  assert.equal(resetState.status, 200);
  assert.equal(resetState.body.ok, true);
  assert.equal(resetState.body.sessionId, 'sess-leader');
  assert.equal(resetState.body.role, 'leader');
  assert.equal(resetState.body.teamId, 'team-a');
  assert.equal(resetState.body.hasPreset, false);
  assert.equal(resetState.body.reason.includes('sessionController'), true);
  const requestGet = await callRoute(h, 'GET', '/moss-team/discussion/request?sessionId=sess-leader');
  assert.equal(requestGet.status, 400);
  assert.equal(requestGet.body.error.code, 'invalid-input');
  assert.equal(requestGet.body.error.message, '不支持的旧讨论请求动作：空或非法；未执行');
  const unsafeHeaders = { origin: 'http://127.0.0.1:39410', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const writeCases = [
    ['/tasks/set', { id: 'm1', field: 'block', value: true, blockReason: '等用户确认' }, 'dmt_block', { id: 'm1', reason: '等用户确认', waitFor: ['user'] }],
    ['/tasks/set', { id: 'm1', field: 'block', value: false, reason: '已确认继续' }, 'dmt_unblock', { id: 'm1', reason: '已确认继续' }],
    ['/tasks/set', { id: 'm1', field: 'reason', value: '旧评论\n\n【评论 · 2026-12-26】新评论', sessionId: 'panel' }, 'dmt_comment', { id: 'm1', text: '【评论 · 2026-12-26】新评论' }],
    ['/tasks/set', { id: 'm1', field: 'title', value: '新标题' }, 'dmt_change', { id: 'm1', field: 'title', value: '新标题' }],
    ['/tasks/add', { parentId: 'm1', title: '新子任务', weight: 2, kind: 'impl', sessionId: 'panel' }, 'dmt_create', { title: '新子任务', weight: 2, parentId: 'm1', kind: 'impl' }],
    ['/tasks/move', { id: 'm1.1', beforeId: 'm1.2', sessionId: 'panel' }, 'dmt_move', { id: 'm1.1', beforeId: 'm1.2' }],
    ['/tasks/archive', { id: 'm5', reason: '已完成并归档', sessionId: 'panel' }, 'dmt_archive', { id: 'm5', reason: '已完成并归档' }],
    ['/tasks/accept', { id: 'm2', comment: '通过', next: 'leader', force: true, sessionId: 'panel' }, 'dmt_accept', { id: 'm2', comment: '通过' }],
    ['/tasks/reject', { id: 'm2', reason: '不满足验收口径', sessionId: 'panel' }, 'dmt_reopen', { id: 'm2', reason: '不满足验收口径' }],
    ['/tasks/remove', { id: 'm4', confirm: true, sessionId: 'panel' }, 'dmt_remove', { id: 'm4' }],
  ];
  for (const [route, body, tool, expectedArgs] of writeCases) {
    const resp = await callRoute(h, 'POST', route + '?sessionId=sess-leader', { ...unsafeHeaders }, body);
    assert.equal(resp.status, 200, route + ' ' + JSON.stringify(resp.body));
    assert.equal(resp.body.ok, true);
    assert.equal(resp.body.legacyTool, tool);
    const call = h.calls.filter(c => c.url.includes('/owner-tools/')).at(-1);
    assert.equal(call.url.endsWith('/owner-tools/' + tool), true);
    assert.equal(call.headers.authorization, `Bearer ${OWNER_TOKEN}`);
    assert.equal(call.headers['x-moss-owner-session-id'], 'sess-leader');
    assert.deepEqual(call.body.arguments, expectedArgs);
    assert.equal(JSON.stringify(call.body.arguments).includes('"next"'), false);
    assert.equal(JSON.stringify(call.body.arguments).includes('"force"'), false);
    assert.equal(JSON.stringify(call.body.arguments).includes('"sessionId"'), false);
  }
  for (const route of ['/tasks/separate', '/tasks/review', '/tasks/patrol-backfill']) {
    const resp = await callRoute(h, 'POST', route + '?sessionId=sess-leader', unsafeHeaders, { id: 'm1' });
    assert.equal(resp.status, 501);
    assert.equal(resp.body.error.code, 'legacy-capability-missing');
  }
  const coopPost = await callRoute(h, 'POST', '/moss-team/cooperative-mode?sessionId=sess-leader', unsafeHeaders, { enabled: true });
  assert.equal(coopPost.status, 200);
  assert.equal(coopPost.body.ok, true);
  assert.equal(coopPost.body.state.enabled, true);
  assert.equal(coopPost.body.state.ttlMs, 300000);
  assert.equal(coopPost.body.state.configuredTtlMinutes, 5);
  assert.equal(coopPost.body.state.ttlSource, 'team-config');
  assert.equal(h.coopWrites.length, 1);
  assert.equal(h.coopWrites[0].headers.authorization, `Bearer ${OWNER_TOKEN}`);
  assert.equal(h.coopWrites[0].body.enabled, true);
  assert.equal(h.coopWrites[0].body.expectedLeaderEpoch, 3);
  assert.equal(h.coopWrites[0].body.commandId.startsWith('legacy-coop-'), true);
  assert.equal('ttlMs' in h.coopWrites[0].body, false);
  const configGet = await callRoute(h, 'GET', '/moss-team/config?sessionId=sess-leader');
  assert.equal(configGet.status, 200);
  assert.equal(configGet.body.ok, true);
  assert.equal(configGet.body.configRevision, 4);
  assert.equal(configGet.body.config.workflow.cooperativeMode.ttlMinutes, 5);
  assert.deepEqual(configGet.body.editable.attachmentTagLibrary.custom, ['评审', '紧急']);
  const configPost = await callRoute(h, 'POST', '/moss-team/config?sessionId=sess-leader', unsafeHeaders, { revision: 4, teamDir: 'assets-next', workflow: { cooperativeMode: { ttlMinutes: 15 }, thresholds: { stallTurns: 9 }, attachmentTagLibrary: ['评审', '新标签'], patrol: { prompt: '新巡检词' } }, sessionId: 'panel' });
  assert.equal(configPost.status, 200, JSON.stringify(configPost.body));
  assert.equal(configPost.body.ok, true);
  assert.equal(configPost.body.revision, 5);
  assert.equal(configPost.body.restartRequired, false);
  assert.equal(h.settingsWrites.length, 1);
  assert.equal(h.settingsWrites[0].url.endsWith('/v1/teams/team-a/settings/config'), true);
  assert.equal(h.settingsWrites[0].headers.authorization, `Bearer ${OWNER_TOKEN}`);
  assert.equal(h.settingsWrites[0].headers['x-moss-owner-session-id'], 'sess-leader');
  assert.equal(h.settingsWrites[0].body.expectedRevision, 4);
  assert.equal(h.settingsWrites[0].body.expectedLeaderEpoch, 3);
  assert.equal(h.settingsWrites[0].body.commandId.startsWith('legacy-config-'), true);
  assert.deepEqual(h.settingsWrites[0].body.patch, { 'cooperativeMode.ttlMinutes': '15', 'thresholds.stallTurns': '9', 'patrol.prompt': '新巡检词', 'attachments.tagLibrary': '评审,新标签', 'team.assetsDir': 'assets-next' });
  const syncPost = await callRoute(h, 'POST', '/moss-team/config?sessionId=sess-leader', unsafeHeaders, { revision: 5, workflow: { cooperativeMode: { ttlMinutes: 20 } }, sync: true, overwrite: true });
  assert.equal(syncPost.status, 501);
  assert.equal(syncPost.body.error.code, 'legacy-capability-missing');
  assert.equal(syncPost.body.error.message.includes('当前重构后端未提供保存并复制到工作区/备份 .bak，此操作已禁用；请使用保存配置写入 Host；本次未保存'), true);
  assert.equal(h.settingsWrites.length, 1);
  const attachmentsList = await callRoute(h, 'GET', '/tasks-attachment?id=m1.1&sessionId=sess-leader');
  assert.equal(attachmentsList.status, 200);
  assert.equal(attachmentsList.body.ok, true);
  assert.equal(attachmentsList.body.files.length, 1);
  assert.equal(attachmentsList.body.files[0].name, 'report.md');
  assert.equal(attachmentsList.body.files[0].bytes, 42);
  assert.deepEqual(attachmentsList.body.files[0].tags, ['交付']);
  assert.deepEqual(attachmentsList.body.tagLibrary, { builtins: ['调查', '交付', '验收'], custom: ['评审', '紧急'] });
  const attachmentView = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=report.md&sessionId=sess-leader');
  assert.equal(attachmentView.status, 200);
  assert.equal(attachmentView.text, '# 真实报告\n\n来自 Host 的 Markdown');
  assert.equal(attachmentView.headers['content-type'].startsWith('text/markdown'), true);
  const contentCall = h.calls.find(c => c.url.includes('/owner-tools/dmt_content_read'));
  assert.deepEqual(contentCall.body.arguments, { ref: `blob:attachments/team-a/att-report/v2-${'a'.repeat(64)}.bin`, offset: 0, maxBytes: 65536 });
  const refView = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=ref&name=report.md&sessionId=sess-leader');
  assert.equal(refView.status, 501);
  assert.equal(refView.body.error.code, 'legacy-capability-missing');
  const imageView = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=diagram.png&sessionId=sess-leader');
  assert.equal(imageView.status, 404);
  assert.equal(imageView.body.error.code, 'not-found');
  const assetView = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=report.md&asset=a.png&sessionId=sess-leader');
  assert.equal(assetView.status, 404);
  assert.equal(assetView.body.error.code, 'not-found');
  const missingAttachment = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=missing.md&sessionId=sess-leader');
  assert.equal(missingAttachment.status, 404);
  assert.equal(missingAttachment.body.error.code, 'not-found');
  const badArchive = await callRoute(h, 'POST', '/tasks/archive?sessionId=sess-leader', unsafeHeaders, { id: 'm5', reason: '  ' });
  assert.equal(badArchive.status, 400);
  assert.equal(badArchive.body.error.code, 'reason-required');
  const discussionGet = await callRoute(h, 'GET', '/moss-team/discussion?sessionId=sess-leader');
  assert.equal(discussionGet.status, 200);
  assert.equal(discussionGet.body.ok, true);
  assert.equal(discussionGet.body.revision, 3);
  assert.equal(discussionGet.body.items[0].answer, null);
  assert.deepEqual(discussionGet.body.leader, { bound: true });
  assert.equal(discussionGet.body.counts.total, 1);
  const discussionPost = await callRoute(h, 'POST', '/moss-team/discussion/submit?sessionId=sess-leader', { ...unsafeHeaders, 'if-match': '"3"' }, { baseRevision: 3, submissionKey: 'submit:lab-1', answers: [{ itemId: 'q1', answer: { kind: 'choose', selected: ['a'], note: '同意' } }] });
  assert.equal(discussionPost.status, 200, JSON.stringify(discussionPost.body));
  assert.equal(discussionPost.body.ok, true);
  assert.equal(discussionPost.body.revision, 4);
  assert.equal(discussionPost.body.answers[0].itemId, 'q1');
  assert.deepEqual(discussionPost.body.answers[0].answer.selected, ['a']);
  const discussionWrite = h.calls.find(c => c.url.endsWith('/owner-tools/dmt_discussion_write'));
  assert.deepEqual(discussionWrite.body.arguments, { action: 'patch', baseRevision: 3, answers: [{ itemId: 'q1', kind: 'choose', selected: ['a'], note: '同意' }] });
  assert.equal(discussionWrite.body.commandId, legacyDiscussionSubmitCommandId('submit:lab-1'));
  const discussionStale = await callRoute(h, 'POST', '/moss-team/discussion/submit?sessionId=sess-leader', unsafeHeaders, { baseRevision: 3, submissionKey: 'submit:lab-1', answers: [{ itemId: 'q1', answer: { kind: 'choose', selected: ['b'] } }] });
  assert.equal(discussionStale.status, 409);
  assert.equal(discussionStale.body.error.code, 'revision-conflict');
  assert.equal(h.m150.discussion.revision, 4);
  const requestUnsupported = await callRoute(h, 'POST', '/moss-team/discussion/request?sessionId=sess-leader', unsafeHeaders, { action: 'prepare-discussion', requestKey: 'r1', scope: { rootId: 'm1' } });
  assert.equal(requestUnsupported.status, 501);
  assert.equal(requestUnsupported.body.error.code, 'legacy-capability-missing');
  const commanderGet = await callRoute(h, 'GET', '/moss-team/commander-mode?sessionId=sess-leader');
  assert.equal(commanderGet.status, 200);
  assert.equal(commanderGet.body.mode, 'normal');
  assert.equal(commanderGet.body.enabled, false);
  assert.equal(commanderGet.body.leader, true);
  assert.equal(commanderGet.body.applied, null);
  const commanderPost = await callRoute(h, 'POST', '/moss-team/commander-mode?sessionId=sess-leader', unsafeHeaders, { sessionId: 'sess-leader', enabled: true });
  assert.equal(commanderPost.status, 200);
  assert.equal(commanderPost.body.mode, 'commander');
  assert.equal(commanderPost.body.enabled, true);
  const commanderWrite = h.m150Writes.find(w => w.kind === 'leader-mode' && w.body.mode === 'commander');
  assert.equal(commanderWrite.body.mode, 'commander');
  assert.equal(commanderWrite.body.expectedLeaderEpoch, 3);
  assert.equal(commanderWrite.body.commandId.startsWith('legacy-leader-mode-'), true);
  const leaderPost = await callRoute(h, 'POST', '/moss-team/leader-mode?sessionId=sess-leader', unsafeHeaders, { sessionId: 'sess-leader', mode: 'hero' });
  assert.equal(leaderPost.status, 200);
  assert.equal(leaderPost.body.mode, 'hero');
  assert.equal(leaderPost.body.heroEnabled, true);
  assert.equal(leaderPost.body.effective, 'on');
  const leaderWrite = h.m150Writes.find(w => w.kind === 'leader-mode' && w.body.mode === 'hero');
  assert.equal(leaderWrite.body.mode, 'hero');
  assert.equal(leaderWrite.body.expectedLeaderEpoch, 3);
  assert.equal(leaderWrite.body.commandId.startsWith('legacy-leader-mode-'), true);
  const policyGet = await callRoute(h, 'GET', '/moss-team/model-policy?sessionId=sess-leader');
  assert.equal(policyGet.status, 200);
  assert.equal(policyGet.body.policy, null);
  const policyPost = await callRoute(h, 'POST', '/moss-team/model-policy?sessionId=sess-leader', unsafeHeaders, { sessionId: 'sess-leader', policy: { mode: 'role', leader: { provider: 'p2', model: 'm4' }, member: { provider: 'p2', model: 'm5', reasoningEffort: 'low' } } });
  assert.equal(policyPost.status, 200, JSON.stringify(policyPost.body));
  assert.deepEqual(policyPost.body.policy, { mode: 'role', leader: { provider: 'p2', model: 'm4' }, member: { provider: 'p2', model: 'm5', reasoningEffort: 'low' } });
  const policyWrite = h.m150Writes.find(w => w.kind === 'model-policy');
  assert.equal(policyWrite.body.expectedRevision, 2);
  assert.equal(policyWrite.body.expectedLeaderEpoch, 3);
  assert.equal(policyWrite.body.commandId.startsWith('legacy-model-policy-'), true);
  assert.deepEqual(policyWrite.body.policy, { schemaVersion: 1, mode: 'role', leader: { provider: 'p2', model: 'm4' }, member: { provider: 'p2', model: 'm5', reasoningEffort: 'low' } });
  assert.equal(policyPost.body.runtimeApply.ok, true);
  assert.equal(policyPost.body.runtimeApply.leaderSessionId, 'sess-leader');
  assert.equal(policyPost.body.runtimeApply.applied, 1);
  assert.equal(policyPost.body.runtimeApply.cached, 0);
  assert.equal(policyPost.body.runtimeApply.failed, 0);
  assert.equal(policyPost.body.runtimeApply.replayed, false);
  assert.equal(policyPost.body.runtimeApply.revision, 3);
  assert.equal(h.runtimeCalls.length, 1);
  assert.equal(h.runtimeCalls[0].teamId, 'team-a');
  assert.equal(h.runtimeCalls[0].leaderSessionId, 'sess-leader');
  assert.equal(h.runtimeCalls[0].responseRevision, 3);
  assert.equal(h.runtimeCalls[0].responsePolicy.leader.model, 'm4');
  assert.equal(h.calls.length, 53);
  assert.equal(h.calls.some(c => c.url.endsWith('/owner-tools/dmt_board_maintain')), true);
  assert.equal(h.calls.every(c => c.url.startsWith('http://127.0.0.1:39410/v1/teams/team-a/')), true);
  assert.equal(h.calls.some(c => c.url.includes('/settings/config')), true);
});

test('legacy-ui-bff route integration: missing session resolves single managed leader, ambiguity is explicit, CSRF rejects unsafe writes, Host errors keep real message', async () => {
  const h = makeHarness();
  await h.plugin.apply(h.ctx);
  const noSid = await callRoute(h, 'GET', '/tasks-summary?status=active');
  assert.equal(noSid.status, 200);
  assert.equal(h.calls.at(-1).headers['x-moss-owner-session-id'], 'sess-leader');
  const ambiguous = makeHarness({ bindings: { s1: { managed: true, teamId: 'team-a', role: 'leader' }, 'sess-leader': { managed: true, teamId: 'team-a', role: 'leader' } } });
  await ambiguous.plugin.apply(ambiguous.ctx);
  const amb = await callRoute(ambiguous, 'GET', '/tasks-summary?status=active');
  assert.equal(amb.status, 400);
  assert.equal(amb.body.error.code, 'invalid-workspace');
  assert.equal(ambiguous.calls.length, 0);
  const noOrigin = await callRoute(h, 'POST', '/tasks/set?sessionId=sess-leader', { 'content-type': 'application/json' });
  assert.equal(noOrigin.status, 403);
  assert.equal(noOrigin.body.error.code, 'csrf-origin-required');
  const badType = await callRoute(h, 'POST', '/tasks/set?sessionId=sess-leader', { origin: 'http://127.0.0.1:39410', 'content-type': 'text/plain' });
  assert.equal(badType.status, 415);
  assert.equal(badType.body.error.code, 'unsupported-media-type');
  assert.equal(legacyCsrfPolicy({ method: 'GET', headers: { host: '127.0.0.1:39410' } }).ok, true);
  assert.equal(legacyCsrfPolicy({ method: 'GET', headers: { host: 'p-dsh-qihai.cloud-tree.net' } }).ok, false);
  assert.equal(legacyCsrfPolicy({ method: 'GET', headers: { host: 'p-dsh-qihai.cloud-tree.net' } }, ['p-dsh-qihai.cloud-tree.net']).ok, true);
  assert.equal(legacyCsrfPolicy({ method: 'POST', headers: { host: 'p-dsh-qihai.cloud-tree.net', origin: 'https://p-dsh-qihai.cloud-tree.net', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' } }, ['p-dsh-qihai.cloud-tree.net']).ok, true);
  assert.equal(legacyCsrfPolicy({ method: 'POST', headers: { host: 'p-dsh-qihai.cloud-tree.net', origin: 'https://evil.example', 'content-type': 'application/json' } }, ['p-dsh-qihai.cloud-tree.net']).code, 'invalid-origin');
  const pubH = makeHarness({ allowedHosts: ['p-dsh-qihai.cloud-tree.net'] });
  await pubH.plugin.apply(pubH.ctx);
  const pubDenied = await callRoute(pubH, 'GET', '/tasks-summary?sessionId=sess-leader', { host: 'other.cloud-tree.net' });
  assert.equal(pubDenied.status, 403);
  assert.equal(pubDenied.body.error.code, 'invalid-host');
  const pubOk = await callRoute(pubH, 'GET', '/tasks-summary?sessionId=sess-leader', { host: 'p-dsh-qihai.cloud-tree.net' });
  assert.equal(pubOk.status, 200);
  const errH = makeHarness({ hostErrorStatus: 404, hostErrorCode: 'task_not_found', hostErrorMessage: 'task m9 not found' });
  await errH.plugin.apply(errH.ctx);
  const errResp = await callRoute(errH, 'GET', '/tasks-detail?id=m9&sessionId=sess-leader');
  assert.equal(errResp.status, 404);
  assert.equal(errResp.body.ok, false);
  assert.equal(errResp.body.error.code, 'task-not-found');
  assert.equal(errResp.body.error.message, 'task m9 not found');
  const noOwnerToken = createLegacyUiBffPlugin({ baseUrl: 'http://127.0.0.1:39410', ownerToken: '', resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }), fetchImpl: async () => { throw new Error('must not call'); } });
  const reg = new Map(); await noOwnerToken.apply({ webServer: { register(r) { reg.set(r.path, r); return () => {}; } }, connection: { async admit() { return { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }; } } });
  const saved = h.registered; h.registered = reg;
  const missingToken = await callRoute(h, 'GET', '/tasks-summary?sessionId=sess-leader');
  h.registered = saved;
  assert.equal(missingToken.status, 503);
  assert.equal(missingToken.body.error.code, 'owner-auth-unavailable');
});

test('m150 discussion mapper maps real Host rich extension to old DTO and submit answers to dmt_discussion_write patch', () => {
  const host = {
    ok: true,
    data: { hasBoard: true, round: 1, items: [{ id: 'q1', answer: 'A' }], counts: { items: 1 } },
    extensions: { 'x-moss-discussion-ui': {
      hasBoard: true, round: 1, revision: 3, isArchived: false, rounds: [{ round: 1, title: '交付决策', status: 'active', mode: 'discussion' }],
      mode: 'discussion', title: '交付决策', intro: '请选择', status: 'active', scope: { taskIds: ['m1'], includeDescendants: true }, expiresAt: null, readOnly: false, expiredNow: false,
      counts: { items: 2, answers: 1, pending: 2, answered: 1, resolved: 0 }, pendingCount: 2, awaitingLeaderCount: 1,
      items: [
        { id: 'q1', order: 1, title: '是否继续', context: '上下文', sourceRefs: ['m1'], selection: 'single', allowOther: true, options: [{ id: 'a', label: '继续', description: '按原计划' }, { id: 'b', label: '暂停' }], answer: '继续', answerDetail: { kind: 'choose', selected: ['a'], otherText: null, note: '备注', answerRevision: 1, answeredAtMs: 100 }, disposition: 'open', displayState: 'answered' },
        { id: 'q2', order: 2, title: '优先级', options: [], answer: null, answerDetail: null, disposition: 'open', displayState: 'pending' },
      ],
      requests: [], delivery: { pendingCount: 0, lastRequestId: 'req1', lastRequestKind: 'deliver-result', lastRequestStatus: 'delivered', lastRequestAtMs: 100 },
    } },
  };
  const mapped = mapLegacyDiscussionRead(host);
  assert.equal(mapped.ok, true);
  assert.equal(mapped.hasBoard, true);
  assert.equal(mapped.revision, 3);
  assert.equal(mapped.round, 1);
  assert.deepEqual(mapped.leader, { bound: true });
  assert.deepEqual(mapped.counts, { items: 2, answers: 1, pending: 2, answered: 1, resolved: 0, total: 2 });
  assert.equal(mapped.items.length, 2);
  assert.deepEqual(mapped.items[0].answer, { kind: 'choose', selected: ['a'], otherText: null, note: '备注', answerRevision: 1, answeredAtMs: 100 });
  assert.equal(mapped.items[1].answer, null);
  assert.equal(mapped.delivery.lastRequest.action, 'deliver-result');
  assert.equal(mapped.delivery.lastRequest.status, 'delivered');
  const direct = mapLegacyDiscussionRead({ ok: true, data: { hasBoard: false, revision: 0, items: [], counts: { items: 0, pending: 0 } } });
  assert.equal(direct.hasBoard, false);
  assert.equal(direct.items.length, 0);
  assert.equal(direct.leader.bound, true);
  assert.deepEqual(legacyDiscussionAnswersFromBody({ baseRevision: 3, answers: [{ itemId: 'q1', answer: { kind: 'choose', selected: ['a'], note: ' 依据 ' } }, { itemId: 'q2', answer: { kind: 'explain', note: '不理解范围' } }] }), { baseRevision: 3, answers: [{ itemId: 'q1', kind: 'choose', selected: ['a'], note: '依据' }, { itemId: 'q2', kind: 'explain', selected: [], note: '不理解范围' }] });
  assert.deepEqual(legacyDiscussionAnswersFromBody({ answers: [{ itemId: 'q2', answer: { kind: 'exclude' } }] }, '"4"'), { baseRevision: 4, answers: [{ itemId: 'q2', kind: 'exclude', selected: [] }] });
  assert.throws(() => legacyDiscussionAnswersFromBody({ baseRevision: 3, answers: [] }), /answers 必须是非空数组/);
  assert.throws(() => legacyDiscussionAnswersFromBody({ answers: [{ itemId: 'q1', answer: { kind: 'choose', selected: ['a'] } }] }), /baseRevision/);
  assert.equal(legacyDiscussionSubmitCommandId('submit:abc'), legacyDiscussionSubmitCommandId('submit:abc'));
  assert.notEqual(legacyDiscussionSubmitCommandId('submit:abc'), legacyDiscussionSubmitCommandId('submit:def'));
  assert.equal(legacyDiscussionSubmitCommandId(''), null);
});

test('m150 governance mappers preserve Host modes/policy semantics without fake runtimeApply', () => {
  const normal = mapLegacyCommanderView({ mode: 'normal', valid: true, modes: ['normal', 'commander', 'hero'], leaderEpoch: 3, revision: 2, updatedAtMs: 1000, commander: { enabled: false, whitelist: [] }, hero: { toolBlacklist: [] } });
  assert.equal(normal.leader, true);
  assert.equal(normal.mode, 'normal');
  assert.equal(normal.enabled, false);
  assert.equal(normal.effective, 'off');
  assert.equal(normal.applied, null);
  const commander = mapLegacyCommanderView({ mode: 'commander', valid: true, leaderEpoch: 3, revision: 3, updatedAtMs: 2000, commander: { enabled: true, whitelist: ['dmt_*'] }, hero: { toolBlacklist: ['read'] } });
  assert.equal(commander.mode, 'commander');
  assert.equal(commander.enabled, true);
  assert.equal(commander.effective, 'on');
  assert.equal(commander.heroEnabled, false);
  assert.equal(commander.applied, null);
  const hero = mapLegacyCommanderView({ state: { mode: 'hero', valid: true, commander: { enabled: false }, hero: { toolBlacklist: ['read'] } } });
  assert.equal(hero.mode, 'hero');
  assert.equal(hero.heroEnabled, true);
  assert.equal(hero.effective, 'on');
  const invalid = mapLegacyCommanderView({ mode: 'bogus', valid: false, commander: { enabled: false } });
  assert.equal(invalid.mode, 'invalid');
  assert.equal(invalid.effective, 'invalid');
  assert.equal(invalid.error.code, 'invalid');
  const hostPolicy = { ok: true, revision: 7, leaderEpoch: 3, policy: { schemaVersion: 1, mode: 'role', leader: { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, member: { provider: 'p1', model: 'm2' }, members: { 'sess-member': { provider: 'p1', model: 'm3' } } } };
  const got = mapLegacyModelPolicyGet(hostPolicy);
  assert.deepEqual(got, { ok: true, policy: { mode: 'role', leader: { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, member: { provider: 'p1', model: 'm2' } }, revision: 7, leaderEpoch: 3 });
  assert.deepEqual(mapLegacyModelPolicyGet({ ok: true, policy: null, revision: 2 }), { ok: true, policy: null, revision: 2, leaderEpoch: null });
  const doc = legacyModelPolicyDocument({ mode: 'role', leader: { provider: 'p2', model: 'm4' }, member: { provider: 'p2', model: 'm5', reasoningEffort: 'low' } }, hostPolicy);
  assert.deepEqual(doc, { schemaVersion: 1, mode: 'role', leader: { provider: 'p2', model: 'm4' }, member: { provider: 'p2', model: 'm5', reasoningEffort: 'low' }, members: { 'sess-member': { provider: 'p1', model: 'm3' } } });
  assert.equal(legacyModelPolicyDocument(null, hostPolicy), null);
  assert.throws(() => legacyModelPolicyDocument({ mode: 'member', leader: { provider: 'p1', model: 'm1' }, member: { provider: 'p1', model: 'm2' } }, hostPolicy), /mode=role/);
  assert.throws(() => legacyModelPolicyDocument({ mode: 'role', leader: { provider: '', model: 'm1' }, member: { provider: 'p1', model: 'm2' } }, hostPolicy), /provider 与 model/);
});

test('m148/m149/m150 active client packaging: legacy UI-only copy keeps loader id, original baseline untouched, approved copy patches audited; adapter client export is gate-only and preset bundle packaged', () => {
  const nodePkg = JSON.parse(fs.readFileSync(path.join(nodeDir, 'package.json'), 'utf8'));
  assert.equal(nodePkg.exports['./client'], './client-unified.js');
  assert.equal(nodePkg.dsh.bundle.patch, './cordis.patch.yml');
  const presetPatch = fs.readFileSync(path.join(nodeDir, 'cordis.patch.yml'), 'utf8');
  for (const needle of ["- id: preset-moss-team", "@deepseek-ai/dsh-agent-preset", "id: moss-team", "name: 团队模式", "@deepseek-ai/dsh-persona", "@deepseek-ai/dsh-agent-instructions", "@deepseek-ai/dsh-time-context", "@deepseek-ai/dsh-tool-ask-user"]) assert.equal(presetPatch.includes(needle), true, 'adapter bundle patch must declare formal moss-team preset: ' + needle);
  const gate = fs.readFileSync(path.join(nodeDir, 'client-gate-entry.js'), 'utf8');
  assert.equal(gate.includes('window.__ModuleLoader__.load({'), true);
  assert.equal(gate.includes('id: "@moss-team/dsh-adapter"'), true);
  assert.equal(gate.includes('function createGate'), true);
  assert.equal(gate.includes('__MOSS_CLIENT_GATE__'), true);
  for (const forbidden of ['mountDshUi', 'MossTaskBoard', 'MossTeamTab', 'moss-team-modes', '.moss-wb', 'MOSS_WORKBENCH_CSS', 'data-moss-task-panel', 'rightTabs.register']) assert.equal(gate.includes(forbidden), false, 'gate entry must not embed self UI: ' + forbidden);
  const legacyPkg = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'package.json'), 'utf8'));
  assert.equal(legacyPkg.name, '@550w/dsh-moss-team');
  assert.equal(legacyPkg.exports['./client'], './legacy-client.js');
  assert.equal(legacyPkg.exports['.'], './server-stub.js');
  assert.equal(legacyPkg.dsh.client.platform, 'web');
  assert.equal(legacyPkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'), true);
  const stub = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'server-stub.js'), 'utf8');
  assert.equal(stub.includes('webServer'), false);
  assert.equal(stub.includes('register'), false);
  const legacy = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'));
  const legacySha = crypto.createHash('sha256').update(legacy).digest('hex');
  const copyManifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));
  assert.equal(copyManifest.originalSha256, 'c02d6a4068e6ec9c89d90c0ca5786f5407dcc14ba69b589f11715fcc462eb45c');
  assert.equal(copyManifest.patchedSha256, legacySha);
  assert.equal(legacy.length, copyManifest.patchedBytes);
  assert.equal(legacy.length - copyManifest.originalBytes, copyManifest.patchedBytes - copyManifest.originalBytes);
  assert.equal(copyManifest.patches.length, 58);
  assert.deepEqual(copyManifest.patches.map(item => item.occurrences), [4, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  assert.equal(copyManifest.patches.slice(0, 2).every(item => item.textOnly === true), true);
  assert.equal(copyManifest.patches.slice(2).every(item => item.textOnly === false), true);
  const externalBaseline = 'D:/DEV/yunshu-station/Copilots/dsh-plugins/dsh-moss-team/ui/lib/client.js';
  if (fs.existsSync(externalBaseline)) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(externalBaseline)).digest('hex'), copyManifest.originalSha256);
  assert.equal(copyManifest.replayable, true);
  assert.equal(copyManifest.audit.method, 'sequential_exact_edits');
  assert.equal(copyManifest.patches.reduce((total, patch) => total + patch.edits.length, 0), 189);
  for (const patch of copyManifest.patches) {
    assert.equal(Array.isArray(patch.edits) && patch.edits.length > 0, true, 'every manifest patch must have replay edits: ' + patch.id);
    assert.equal(patch.edits.some(edit => edit.old === patch.old && edit.new === patch.new && edit.occurrences === patch.occurrences), true, 'primary old/new must be a complete edit: ' + patch.id);
  }
  if (fs.existsSync(externalBaseline)) {
    const originalText = fs.readFileSync(externalBaseline, 'utf8');
    const replayed = replayCopyPatches(originalText, copyManifest);
    assert.equal(replayed, legacy.toString('utf8'));
    assert.equal(textSha256(replayed), legacySha);
    assert.equal(Buffer.byteLength(replayed, 'utf8'), copyManifest.patchedBytes);
    const proof = verifyCopyPatchManifest(originalText, copyManifest);
    assert.deepEqual({ bytes: proof.bytes, sha256: proof.sha256, patches: proof.patches, edits: proof.edits }, { bytes: copyManifest.patchedBytes, sha256: legacySha, patches: 57, edits: 189 });
  }
  assert.throws(() => replayCopyPatches('abc', { patches: [{ id: 'missing-edits', old: 'a', new: 'b' }] }), /no replay edits/);
  assert.throws(() => replayCopyPatches('abc', { patches: [{ id: 'wrong-count', edits: [{ old: 'z', new: 'b', occurrences: 1 }] }] }), /expected 1 occurrence/);
  assert.throws(() => replayCopyPatches('abc', { patches: [{ id: 'bad-count', edits: [{ old: 'a', new: 'b', occurrences: 2 }] }] }), /expected 2 occurrence/);
  const text = legacy.toString('utf8');
  for (const [index, rule] of copyManifest.patches.entries()) {
    const superseded = copyManifest.patches.slice(index + 1).some(later => later.edits.some(edit => rule.new.includes(edit.old) || rule.new.includes(edit.old.trim()) || edit.old.includes(rule.new) || edit.old.includes(rule.new.trim())));
    if (!superseded) assert.equal(text.includes(rule.new), true, 'patched copy must contain approved new copy: ' + rule.id);
    assert.equal(text.includes(rule.old), false, 'stale copy must be removed: ' + rule.id);
  }
  assert.equal(text.includes('保存后需重启 DSH 生效'), false);
  assert.equal(text.includes('板 / 提示词 / 工作流路径的变更需重启 DSH'), false);
  assert.equal(text.includes('保存后立即生效，无需重启 DSH'), true);
  assert.equal(text.includes('协同模式 TTL 与附件标签库保存后立即生效，无需重启 DSH。'), true);
  assert.equal(copyManifest.patches[4].id, 'settings-sync-overwrite-capability-gate');
  assert.equal(copyManifest.patches[4].textOnly, false);
  assert.equal(text.includes('const configSyncAvailable = view?.capabilities?.configSync === true;'), true);
  assert.equal(text.includes('disabled: busy || !configSyncAvailable'), true);
  assert.equal(text.includes('disabled: busy, onClick: () => submit({ sync: true, overwrite: draft.overwrite === true })'), false);
  assert.equal(text.includes('data-moss-config-sync-unavailable'), true);
  assert.equal(text.includes('if (extra?.sync === true && !configSyncAvailable) { setError(configSyncDisabledReason); return; }'), true);
  assert.equal(copyManifest.patches[5].id, 'reset-menu-unavailable-accurate-reason');
  assert.equal(copyManifest.patches[5].textOnly, false);
  assert.equal(copyManifest.patches[6].id, 'rc4-model-directory-scope-injection');
  assert.equal(copyManifest.patches[6].textOnly, false);
  assert.equal(copyManifest.patches[6].edits.length, 2);
  assert.equal(copyManifest.patches[7].id, 'm297-empty-board-state');
  assert.equal(copyManifest.patches[7].textOnly, false);
  assert.equal(copyManifest.patches[7].edits.length, 4);
  assert.equal(copyManifest.patches[8].id, 'm300-delay-warning');
  assert.equal(copyManifest.patches[8].textOnly, false);
  assert.equal(copyManifest.patches[8].edits.length, 5);
  assert.equal(copyManifest.patches[9].id, 'm301-collapsed-inline-note');
  assert.equal(copyManifest.patches[9].textOnly, false);
  assert.equal(copyManifest.patches[9].edits.length, 10);
  assert.equal(copyManifest.patches[10].id, 'm307-migration-notice-in-input-dock');
  assert.equal(copyManifest.patches[10].textOnly, false);
  assert.equal(copyManifest.patches[10].edits.length, 3);
  assert.equal(text.includes('if (code === "legacy-capability-missing") return { pending: false, hidden: false, canReset: false, reason: state.error.message || "当前重构后端尚未提供旧会话重置能力，此操作已禁用" };'), true);
  assert.equal(text.startsWith('window.__ModuleLoader__.load({'), true);
  assert.equal(text.includes('id: "@550w/dsh-moss-team"'), true);
  assert.equal(text.includes('rightTabs.register({'), true);
  assert.equal(text.includes('id: KIND'), true);
  assert.equal(text.includes('sidebar.right.pane.tab.title'), true);
  assert.equal(text.includes('const KIND = "moss-tasks"'), true);
});

test('m150-R1 legacy model-policy POST uses the real runtime hook: partial failure is an explicit persisted error, hook throw is explicit, missing runtime is 501 no-write', async () => {
  const unsafeHeaders = { origin: 'http://127.0.0.1:39410', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const policyBody = { sessionId: 'sess-leader', policy: { mode: 'role', leader: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' }, member: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' } } };
  const partialCalls = [];
  const partial = makeHarness({ modelPolicyRuntime: { onPolicySaved: async args => { partialCalls.push({ teamId: args.teamId, leaderSessionId: args.leaderSessionId, responseRevision: args.response?.revision, responsePolicy: args.response?.policy }); return { ok: false, teamId: args.teamId, leaderSessionId: args.leaderSessionId, trigger: 'policy-save', revision: args.response?.revision, applied: 0, cached: 0, failed: 1, targets: [{ target: 'leader', role: 'leader', sessionId: 'sess-leader', status: 'failed', code: 'session_model_api_unavailable', message: 'session model selection API is unavailable' }], error: null }; } } });
  await partial.plugin.apply(partial.ctx);
  const partialResp = await callRoute(partial, 'POST', '/moss-team/model-policy?sessionId=sess-leader', unsafeHeaders, policyBody);
  assert.equal(partialCalls.length, 1);
  assert.equal(partialCalls[0].teamId, 'team-a');
  assert.equal(partialCalls[0].leaderSessionId, 'sess-leader');
  assert.equal(partialCalls[0].responseRevision, 3);
  assert.equal(partialCalls[0].responsePolicy.leader.model, 'deepseek-v4-pro');
  assert.equal(partialResp.status, 502);
  assert.equal(partialResp.body.ok, false);
  assert.equal(partialResp.body.error.code, 'runtime-apply-failed');
  assert.equal(partialResp.body.error.status, 502);
  assert.equal(partialResp.body.error.message.includes('策略已持久化（revision 3）'), true);
  assert.equal(partialResp.body.error.message.includes('leader/sess-leader:session_model_api_unavailable'), true);
  assert.equal(partialResp.body.persisted, true);
  assert.equal(partialResp.body.revision, 3);
  assert.equal(partialResp.body.runtimeApply.ok, false);
  assert.equal(partialResp.body.runtimeApply.applied, 0);
  assert.equal(partialResp.body.runtimeApply.failed, 1);
  assert.equal(partialResp.body.runtimeApply.targets[0].status, 'failed');
  assert.equal(partialResp.body.runtimeApply.targets[0].code, 'session_model_api_unavailable');
  assert.equal(partial.m150.modelPolicy.revision, 3);
  assert.equal(partial.m150.modelPolicy.policy.leader.model, 'deepseek-v4-pro');
  const threw = makeHarness({ modelPolicyRuntime: { onPolicySaved: async () => { throw Object.assign(new Error('hook exploded'), { code: 'runtime_hook_failed', retryable: true }); } } });
  await threw.plugin.apply(threw.ctx);
  const threwResp = await callRoute(threw, 'POST', '/moss-team/model-policy?sessionId=sess-leader', unsafeHeaders, policyBody);
  assert.equal(threwResp.status, 502);
  assert.equal(threwResp.body.ok, false);
  assert.equal(threwResp.body.error.code, 'runtime-apply-failed');
  assert.equal(threwResp.body.error.retryable, true);
  assert.equal(threwResp.body.persisted, true);
  assert.equal(threwResp.body.runtimeApply.ok, false);
  assert.equal(threwResp.body.runtimeApply.error.code, 'runtime_hook_failed');
  assert.equal(threwResp.body.runtimeApply.error.message, 'hook exploded');
  assert.equal(threw.m150.modelPolicy.revision, 3);
  const missing = makeHarness({ modelPolicyRuntime: null });
  await missing.plugin.apply(missing.ctx);
  const missingGet = await callRoute(missing, 'GET', '/moss-team/model-policy?sessionId=sess-leader');
  assert.equal(missingGet.status, 200);
  assert.equal(missingGet.body.policy, null);
  const callsBefore = missing.calls.length;
  const missingResp = await callRoute(missing, 'POST', '/moss-team/model-policy?sessionId=sess-leader', unsafeHeaders, policyBody);
  assert.equal(missingResp.status, 501);
  assert.equal(missingResp.body.ok, false);
  assert.equal(missingResp.body.error.code, 'legacy-capability-missing');
  assert.equal(missingResp.body.error.message.includes('未保存'), true);
  assert.equal(missing.calls.length, callsBefore);
  assert.equal(missing.m150.modelPolicy.revision, 2);
  assert.equal(missing.m150.modelPolicy.policy, null);
});

test('m150-R1 same revision/digest runtime replay is idempotent: second onPolicySaved returns replayed true and does not reselect the leader model', async () => {
  const selections = [];
  const runtime = createModelPolicyRuntime({
    now: () => 1000,
    timeoutMs: 1000,
    services: {
      sessionController: () => ({ selectModel: async payload => { selections.push(payload); return { selected: { provider: payload.provider, model: payload.model, ...(payload.reasoningEffort !== undefined ? { reasoningEffort: payload.reasoningEffort } : {}) } }; } }),
      subagents: () => ({ listDescendants: async () => [], selectModelByUser: async () => null }),
    },
  });
  const hostResponse = { ok: true, revision: 1, policy: { mode: 'role', leader: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' }, member: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' }, members: {} } };
  const first = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'sess-leader', response: hostResponse });
  const second = await runtime.onPolicySaved({ teamId: 'team-a', leaderSessionId: 'sess-leader', response: hostResponse });
  assert.equal(first.ok, true);
  assert.equal(first.applied, 1);
  assert.equal(first.failed, 0);
  assert.equal(first.replayed, false);
  assert.equal(second.ok, true);
  assert.equal(second.replayed, true);
  assert.equal(second.revision, 1);
  assert.equal(second.targets[0].status, 'applied');
  assert.equal(selections.length, 1);
  assert.deepEqual(selections[0], { sessionId: 'sess-leader', provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' });
  runtime.dispose();
});

test('m154 P1 explicit capability/limitation responses: config sync disabled without Host write, discussion request actions accurate 501, attachment media errors explicit', async () => {
  const h = makeHarness();
  await h.plugin.apply(h.ctx);
  const unsafeHeaders = { origin: 'http://127.0.0.1:39410', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const cfg = await callRoute(h, 'GET', '/moss-team/config?sessionId=sess-leader');
  assert.equal(cfg.status, 200);
  assert.deepEqual(cfg.body.capabilities, { configSave: true, configRead: true, configSync: false, configOverwriteBackup: false, teamDirEditor: false });
  assert.equal(cfg.body.capabilityNotes.configSync, '当前重构后端未提供保存并复制到工作区/备份 .bak，此操作已禁用；请使用保存配置写入 Host');
  const callsBeforeSync = h.calls.length;
  const sync = await callRoute(h, 'POST', '/moss-team/config?sessionId=sess-leader', unsafeHeaders, { revision: cfg.body.configRevision, workflow: { cooperativeMode: { ttlMinutes: 30 } }, sync: true, overwrite: true });
  assert.equal(sync.status, 501);
  assert.equal(sync.body.ok, false);
  assert.equal(sync.body.error.code, 'legacy-capability-missing');
  assert.equal(sync.body.error.message, '当前重构后端未提供保存并复制到工作区/备份 .bak，此操作已禁用；请使用保存配置写入 Host；本次未保存');
  assert.equal(h.settingsWrites.length, 0);
  assert.equal(h.calls.length, callsBeforeSync);
  const syncNoOverwrite = await callRoute(h, 'POST', '/moss-team/config?sessionId=sess-leader', unsafeHeaders, { revision: cfg.body.configRevision, workflow: { cooperativeMode: { ttlMinutes: 30 } }, sync: true });
  assert.equal(syncNoOverwrite.status, 501);
  assert.equal(h.settingsWrites.length, 0);
  const callsBeforeRequests = h.calls.length;
  const requestCases = [
    ['prepare-discussion', '准备工作（prepare-discussion）'],
    ['prepare-review', '复核准备工作（prepare-review）'],
    ['deliver-result', '结果通知（deliver-result）'],
    ['expired-reorganize', '过期重组请求（expired-reorganize）'],
  ];
  for (const [action, label] of requestCases) {
    const resp = await callRoute(h, 'POST', '/moss-team/discussion/request?sessionId=sess-leader', unsafeHeaders, { action, requestKey: 'test-' + action, scope: { rootId: 'm1' } });
    assert.equal(resp.status, 501, action);
    assert.equal(resp.body.ok, false);
    assert.equal(resp.body.error.code, 'legacy-capability-missing');
    assert.equal(resp.body.error.message, `旧讨论${label}尚未接入重构后端，未执行；当前仅支持读取与作答已有讨论板。`);
    assert.equal(resp.body.error.retryable, false);
  }
  assert.equal(h.calls.length, callsBeforeRequests);
  const unknownAction = await callRoute(h, 'POST', '/moss-team/discussion/request?sessionId=sess-leader', unsafeHeaders, { action: 'make-tea', requestKey: 'x' });
  assert.equal(unknownAction.status, 400);
  assert.equal(unknownAction.body.error.code, 'invalid-input');
  assert.equal(unknownAction.body.error.message.includes('不支持的旧讨论请求动作：make-tea；未执行'), true);
  assert.equal(h.calls.length, callsBeforeRequests);
  for (const action of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
    const boundary = await callRoute(h, 'POST', '/moss-team/discussion/request?sessionId=sess-leader', unsafeHeaders, { action, requestKey: 'proto-' + action });
    assert.equal(boundary.status, 400, action);
    assert.equal(boundary.body.ok, false);
    assert.equal(boundary.body.error.code, 'invalid-input');
    assert.equal(boundary.body.error.message, `不支持的旧讨论请求动作：${action}；未执行`);
    assert.equal(boundary.body.error.message.includes('function'), false);
    assert.equal(boundary.body.error.message.includes('[object'), false);
  }
  for (const [label, payload] of [
    ['不支持的旧讨论请求动作：空或非法；未执行', {}],
    ['不支持的旧讨论请求动作：空或非法；未执行', { action: '' }],
    ['不支持的旧讨论请求动作：空或非法；未执行', { action: '   ' }],
    ['不支持的旧讨论请求动作：空或非法；未执行', { action: null }],
    ['不支持的旧讨论请求动作：空或非法；未执行', { action: 42 }],
    ['不支持的旧讨论请求动作：空或非法；未执行', { action: { toString: 'x' } }],
    ['不支持的旧讨论请求动作：空或非法；未执行', { action: ['prepare-discussion'] }],
    ['不支持的旧讨论请求动作：空或非法；未执行', { action: true }],
  ]) {
    const invalid = await callRoute(h, 'POST', '/moss-team/discussion/request?sessionId=sess-leader', unsafeHeaders, payload);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.ok, false);
    assert.equal(invalid.body.error.code, 'invalid-input');
    assert.equal(invalid.body.error.message, label);
  }
  assert.equal(h.calls.length, callsBeforeRequests);
  const image = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=diagram.png&sessionId=sess-leader');
  assert.equal(image.status, 404);
  assert.equal(image.body.error.code, 'not-found');
  assert.equal(image.body.error.message, '附件不存在：diagram.png');
  const ref = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=ref&name=report.md&sessionId=sess-leader');
  assert.equal(ref.status, 501);
  assert.equal(ref.body.error.message.includes('旧引用文件查看器尚未接入重构后端，未读取'), true);
  const asset = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=report.md&asset=a.png&sessionId=sess-leader');
  assert.equal(asset.status, 404);
  assert.equal(asset.body.error.code, 'not-found');
  assert.equal(asset.body.error.message, '附件不存在：a.png');
  const txt = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=notes.txt&sessionId=sess-leader');
  assert.equal(txt.status, 415);
  assert.equal(txt.body.error.code, 'unsupported-media-type');
  assert.equal(txt.body.error.message.includes('仅支持读取 Markdown 与安全图片附件（png/jpeg/webp/gif）'), true);
  const legacyText = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  assert.equal(legacyText.includes('/tasks-attachment-upload'), false);
  assert.equal(legacyText.includes('data-moss-attachment-upload'), false);
  assert.equal(legacyText.includes('data-moss-attachment-tag-edit'), false);
});

test('m303 reset gate: state probe answers from the session-reset compat service and preview/exec fail explicitly without a host sessionController', async () => {
  const h = makeHarness();
  await h.plugin.apply(h.ctx);
  const unsafeHeaders = { origin: 'http://127.0.0.1:39410', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const callsBefore = h.calls.length;
  const state = await callRoute(h, 'GET', '/session-reset/state?sessionId=sess-leader');
  assert.equal(state.status, 200);
  assert.equal(state.body.ok, true);
  assert.equal(state.body.sessionId, 'sess-leader');
  assert.equal(state.body.archived, false);
  assert.equal(state.body.hasPreset, false);
  assert.equal(state.body.reason.includes('sessionController'), true);
  const member = await callRoute(h, 'GET', '/session-reset/state?sessionId=sess-member');
  assert.equal(member.status, 200);
  assert.equal(member.body.ok, true);
  assert.equal(member.body.hasPreset, false);
  assert.equal(member.body.reason.includes('leader'), true);
  const invalid = await callRoute(h, 'GET', '/session-reset/state?sessionId=bad%20id!');
  assert.equal(invalid.status, 200);
  assert.equal(invalid.body.ok, false);
  assert.equal(invalid.body.error.code, 'invalid-input');
  const preview = await callRoute(h, 'POST', '/session-reset/preview?sessionId=sess-leader', unsafeHeaders, { sessionId: 'sess-leader' });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.ok, false);
  assert.equal(preview.body.error.code, 'host-capability-unavailable');
  const exec = await callRoute(h, 'POST', '/session/reset?sessionId=sess-leader', unsafeHeaders, { sessionId: 'sess-leader', confirm: 'reset' });
  assert.equal(exec.status, 200);
  assert.equal(exec.body.ok, false);
  assert.equal(exec.body.error.code, 'host-capability-unavailable');
  assert.equal(h.calls.length, callsBefore);
});

test('m156 safe inline images and assets: only current task typed metadata, expected version/sha to Host, exact bytes, traversal and disallowed types rejected', async () => {
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=', 'base64');
  const assetBytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const fixture = (id, name, mime, bytes, extra = {}) => ({ id, attachmentId: id, taskId: 'm1.1', version: 1, status: 'ready', name, mime, size: bytes.length, sha256: sha(bytes), tags: [], ...extra });
  const attachments = [
    fixture('att-png', 'pixel.png', 'image/png', png),
    fixture('att-asset', 'asset.png', 'image/png', assetBytes),
    fixture('att-evil', 'evil.png', 'image/svg+xml', Buffer.from('<svg></svg>')),
    fixture('att-huge', 'huge.png', 'image/png', png, { size: 8 * 1024 * 1024 + 1 }),
  ];
  const imageContents = { 'att-png': { bytes: png, mime: 'image/png' }, 'att-asset': { bytes: assetBytes, mime: 'image/png' } };
  const h = makeHarness({ extraAttachments: attachments, imageContents });
  await h.plugin.apply(h.ctx);
  const list = await callRoute(h, 'GET', '/tasks-attachment?id=m1.1&sessionId=sess-leader');
  assert.equal(list.status, 200);
  assert.equal(list.body.files.some(file => file.name === 'pixel.png' && file.metadata.attachmentId === 'att-png' && file.metadata.version === 1 && file.metadata.sha256 === sha(png) && file.metadata.mime === 'image/png'), true);
  assert.equal(list.body.files.some(file => file.name === 'report.md'), true, 'existing markdown attachment listing stays');
  const image = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=pixel.png&sessionId=sess-leader');
  assert.equal(image.status, 200, JSON.stringify(image.body));
  assert.deepEqual(image.bytes, png);
  assert.equal(image.headers['content-type'], 'image/png');
  assert.equal(image.headers['cache-control'], 'no-store');
  assert.equal(image.headers['x-content-type-options'], 'nosniff');
  assert.equal(image.headers['content-length'], String(png.length));
  assert.equal(image.text.includes('blobs'), false);
  assert.equal(image.text.includes('.moss-team'), false);
  const contentCalls = h.calls.filter(call => call.url.includes('/attachments/att-png/content'));
  assert.equal(contentCalls.length, 1);
  const contentUrl = new URL(contentCalls[0].url);
  assert.equal(contentUrl.pathname, '/v1/teams/team-a/attachments/att-png/content');
  assert.equal(contentUrl.searchParams.get('expectedVersion'), '1');
  assert.equal(contentUrl.searchParams.get('expectedSha256'), sha(png));
  assert.equal(contentCalls[0].headers.authorization, `Bearer ${OWNER_TOKEN}`);
  assert.equal(contentCalls[0].headers['x-moss-owner-session-id'], 'sess-leader');
  assert.equal(contentCalls[0].headers.accept, 'image/png');
  assert.equal(contentCalls[0].init.redirect, 'manual');
  assert.equal(contentUrl.toString().includes('blob:'), false);
  const assetView = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=report.md&asset=asset.png&sessionId=sess-leader');
  assert.equal(assetView.status, 200, JSON.stringify(assetView.body));
  assert.deepEqual(assetView.bytes, assetBytes);
  assert.equal(assetView.headers['content-type'], 'image/png');
  const assetCalls = h.calls.filter(call => call.url.includes('/attachments/att-asset/content'));
  assert.equal(assetCalls.length, 1);
  assert.equal(new URL(assetCalls[0].url).searchParams.get('expectedSha256'), sha(assetBytes));
  const callsBeforeUnsafe = h.calls.length;
  for (const unsafe of ['../secret.png', '..%2fsecret.png', '%2e%2e%2fsecret.png', 'a/b.png', 'a\\b.png', 'C:\\secret.png', '..\\secret.png', 'sub/../x.png', './x.png']) {
    const resp = await callRoute(h, 'GET', `/tasks-attachment-view?id=m1.1&source=deliverable&name=report.md&asset=${encodeURIComponent(unsafe)}&sessionId=sess-leader`);
    assert.equal(resp.status, 400, unsafe);
    assert.equal(resp.body.error.code, 'invalid-input', unsafe);
    assert.equal(resp.body.error.message.includes('禁止路径或编码穿越'), true, unsafe);
    assert.equal(resp.body.error.message.includes('secret.png'), false, unsafe);
  }
  assert.equal(h.calls.length, callsBeforeUnsafe, 'unsafe asset names must be rejected before any Host detail/content read');
  const nonImageAsset = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=report.md&asset=report.md&sessionId=sess-leader');
  assert.equal(nonImageAsset.status, 415);
  assert.equal(nonImageAsset.body.error.code, 'unsupported-media-type');
  assert.equal(nonImageAsset.body.error.message.includes('安全图片类型'), true);
  const svg = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=evil.png&sessionId=sess-leader');
  assert.equal(svg.status, 415);
  assert.equal(svg.body.error.message.includes('安全图片类型'), true);
  assert.equal(h.calls.some(call => call.url.includes('/attachments/att-evil/content')), false);
  const huge = await callRoute(h, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=huge.png&sessionId=sess-leader');
  assert.equal(huge.status, 413);
  assert.equal(huge.body.error.code, 'attachment-too-large');
  assert.equal(huge.body.error.message.includes('8 MiB'), true);
  assert.equal(h.calls.some(call => call.url.includes('/attachments/att-huge/content')), false);
  assert.equal(legacyInlineAssetNameOf('../x.png').ok, false);
  assert.equal(legacyInlineAssetNameOf('%2e%2e%2fx.png').ok, false);
  assert.equal(legacyInlineAssetNameOf('safe image.png').ok, true);
  assert.equal(legacyInlineImageDescriptorOf('team-a', attachments[2]).status, 415);
  const conflict = makeHarness({ extraAttachments: attachments, imageContents: { 'att-png': { status: 409, code: 'version_conflict' } } });
  await conflict.plugin.apply(conflict.ctx);
  const conflictResp = await callRoute(conflict, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=pixel.png&sessionId=sess-leader');
  assert.equal(conflictResp.status, 409);
  assert.equal(conflictResp.body.error.code, 'attachment-conflict');
  assert.equal(conflictResp.body.error.message.includes('版本或内容已变化'), true);
  assert.equal(conflictResp.text.includes('iVBOR'), false);
  const corrupt = makeHarness({ extraAttachments: attachments, imageContents: { 'att-png': { bytes: Buffer.from('bad'), mime: 'image/png' } } });
  await corrupt.plugin.apply(corrupt.ctx);
  const corruptResp = await callRoute(corrupt, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=pixel.png&sessionId=sess-leader');
  assert.equal(corruptResp.status, 502);
  assert.equal(corruptResp.body.error.code, 'attachment-integrity-failed');
  assert.equal(corruptResp.bytes?.includes(png), false);
  const wrongMime = makeHarness({ extraAttachments: attachments, imageContents: { 'att-png': { bytes: png, mime: 'image/png', responseMime: 'image/jpeg' } } });
  await wrongMime.plugin.apply(wrongMime.ctx);
  const wrongMimeResp = await callRoute(wrongMime, 'GET', '/tasks-attachment-view?id=m1.1&source=deliverable&name=pixel.png&sessionId=sess-leader');
  assert.equal(wrongMimeResp.status, 502);
  assert.equal(wrongMimeResp.body.error.code, 'invalid-upstream-media');
});

test('m298 constraint rules: settings view merges Host rule list and POST /moss-team/constraint-rule toggles through Host with revision CAS', async () => {
  const csrf = { origin: 'http://127.0.0.1:39410', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const h = makeHarness();
  await h.plugin.apply(h.ctx);
  const view = await callRoute(h, 'GET', '/moss-team/config?sessionId=sess-leader');
  assert.equal(view.status, 200);
  assert.equal(view.body.constraintRules.available, true);
  assert.equal(view.body.constraintRules.ruleSetRevision, 'moss.test.rules.v1');
  assert.equal(view.body.constraintRules.configRevision, 4);
  assert.deepEqual(view.body.constraintRules.rules.map(rule => [rule.ruleId, rule.enabled, rule.overridden]), [['moss.test.alpha', true, false], ['moss.test.beta', false, false]]);
  assert.equal(view.body.constraintRules.rules[0].title, 'Rule alpha');
  assert.equal(view.body.constraintRules.rules[0].trigger, 'turn/end');
  assert.deepEqual(view.body.constraintRules.rules[0].roleScopes, ['leader']);
  assert.deepEqual(view.body.constraintRules.rules[0].actions, [{ actionId: 'remind', type: 'moss.prompt.inject' }]);

  const off = await callRoute(h, 'POST', '/moss-team/constraint-rule?sessionId=sess-leader', csrf, { ruleId: 'moss.test.alpha', enabled: false, revision: 4 });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.ok, true);
  assert.equal(off.body.ruleId, 'moss.test.alpha');
  assert.equal(off.body.enabled, false);
  assert.equal(off.body.overridden, true);
  assert.equal(off.body.revision, 5);
  assert.equal(off.body.constraintRules.configRevision, 5);
  assert.deepEqual(off.body.constraintRules.rules.map(rule => [rule.ruleId, rule.enabled, rule.overridden]), [['moss.test.alpha', false, true], ['moss.test.beta', false, false]]);
  assert.equal(h.ruleWrites.length, 1);
  assert.equal(h.ruleWrites[0].headers.authorization, `Bearer ${OWNER_TOKEN}`);
  assert.equal(h.ruleWrites[0].headers['x-moss-owner-session-id'], 'sess-leader');
  assert.equal(h.ruleWrites[0].body.ruleId, 'moss.test.alpha');
  assert.equal(h.ruleWrites[0].body.enabled, false);
  assert.equal(h.ruleWrites[0].body.expectedRevision, 4);
  assert.equal(h.ruleWrites[0].body.expectedLeaderEpoch, 3);
  assert.equal(h.ruleWrites[0].body.commandId.startsWith('legacy-rule-'), true);

  const stale = await callRoute(h, 'POST', '/moss-team/constraint-rule?sessionId=sess-leader', csrf, { ruleId: 'moss.test.alpha', enabled: true, revision: 4 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.ok, false);
  assert.equal(stale.body.error.code, 'revision-conflict');
  const unknown = await callRoute(h, 'POST', '/moss-team/constraint-rule?sessionId=sess-leader', csrf, { ruleId: 'moss.test.unknown', enabled: true, revision: 5 });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, 'unknown-rule');
  const missingRevision = await callRoute(h, 'POST', '/moss-team/constraint-rule?sessionId=sess-leader', csrf, { ruleId: 'moss.test.alpha', enabled: true });
  assert.equal(missingRevision.status, 400);
  assert.equal(missingRevision.body.error.code, 'invalid-input');
  const badEnabled = await callRoute(h, 'POST', '/moss-team/constraint-rule?sessionId=sess-leader', csrf, { ruleId: 'moss.test.alpha', enabled: 'yes', revision: 5 });
  assert.equal(badEnabled.status, 400);
  const badRule = await callRoute(h, 'POST', '/moss-team/constraint-rule?sessionId=sess-leader', csrf, { ruleId: '', enabled: true, revision: 5 });
  assert.equal(badRule.status, 400);
  const reread = await callRoute(h, 'GET', '/moss-team/config?sessionId=sess-leader');
  assert.equal(reread.body.constraintRules.rules[0].enabled, false);
  assert.equal(reread.body.constraintRules.rules[0].overridden, true);
});

test('m332 constraint rules: POST accepts sessionId in body (no query) and config view reports real promptsDir/tasksPath', async () => {
  const csrf = { origin: 'http://127.0.0.1:39410', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const h = makeHarness({
    bindings: {
      'sess-leader': { managed: true, teamId: 'team-a', role: 'leader' },
      'sess-leader-2': { managed: true, teamId: 'team-a', role: 'leader' },
      'sess-member': { managed: true, teamId: 'team-a', role: 'member' },
    },
    resolvePluginPaths: () => ({ promptsDir: 'D:/prompts/moss', tasksPath: 'D:/workspace/.moss-team' }),
  });
  await h.plugin.apply(h.ctx);
  const noSession = await callRoute(h, 'POST', '/moss-team/constraint-rule', csrf, { ruleId: 'moss.test.alpha', enabled: false, revision: 4 });
  assert.equal(noSession.status, 400);
  assert.equal(noSession.body.error.code, 'invalid-workspace');
  const withBody = await callRoute(h, 'POST', '/moss-team/constraint-rule', csrf, { sessionId: 'sess-leader-2', ruleId: 'moss.test.alpha', enabled: false, revision: 4 });
  assert.equal(withBody.status, 200, JSON.stringify(withBody.body));
  assert.equal(withBody.body.ok, true);
  assert.equal(withBody.body.enabled, false);
  assert.equal(h.ruleWrites.length, 1);
  assert.equal(h.ruleWrites[0].headers['x-moss-owner-session-id'], 'sess-leader-2');
  const cfg = await callRoute(h, 'GET', '/moss-team/config?sessionId=sess-leader');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.effective.promptsDir, 'D:/prompts/moss');
  assert.equal(cfg.body.source.promptsDir, 'config');
  assert.equal(cfg.body.sourceLabels.config, '插件配置');
  assert.equal(cfg.body.effective.tasksPath, 'D:/workspace/.moss-team');
  assert.equal(cfg.body.effective.tasksPathSource, 'config');
});

test('m332 mapLegacyConfigView keeps dash/default without plugin paths and fills them when given', () => {
  const bare = mapLegacyConfigView(settingsHostConfig);
  assert.equal(bare.effective.promptsDir, '—');
  assert.equal(bare.source.promptsDir, 'default');
  assert.equal(bare.effective.tasksPath, '—');
  const filled = mapLegacyConfigView(settingsHostConfig, { promptsDir: 'D:/prompts/moss', tasksPath: 'D:/workspace/.moss-team' });
  assert.equal(filled.effective.promptsDir, 'D:/prompts/moss');
  assert.equal(filled.source.promptsDir, 'config');
  assert.equal(filled.effective.tasksPath, 'D:/workspace/.moss-team');
  assert.equal(filled.effective.tasksPathSource, 'config');
});

test('m331 mapLegacyConstraintRules exposes description/template/prompt fields with legacy defaults', () => {
  const mapped = mapLegacyConstraintRules({ ok: true, available: true, rules: [
    { ruleId: 'moss.test.alpha', title: '规则', description: '描述', templateId: 'constraint.test.alpha.v1', promptCustomizable: true, defaultPromptText: '默认', promptText: '定制', promptOverridden: true, enabled: true, enabledByDefault: true, overridden: false },
    { ruleId: 'moss.test.old', title: '旧规则', enabled: false },
  ] });
  assert.equal(mapped.rules[0].description, '描述');
  assert.equal(mapped.rules[0].templateId, 'constraint.test.alpha.v1');
  assert.equal(mapped.rules[0].promptCustomizable, true);
  assert.equal(mapped.rules[0].defaultPromptText, '默认');
  assert.equal(mapped.rules[0].promptText, '定制');
  assert.equal(mapped.rules[0].promptOverridden, true);
  assert.equal(mapped.rules[1].description, '');
  assert.equal(mapped.rules[1].templateId, null);
  assert.equal(mapped.rules[1].promptCustomizable, false);
  assert.equal(mapped.rules[1].defaultPromptText, '');
  assert.equal(mapped.rules[1].promptText, '');
  assert.equal(mapped.rules[1].promptOverridden, false);
});

test('m331 constraint prompt route: GET config exposes new fields, POST /moss-team/constraint-prompt forwards to Host with revision CAS and null clears the override', async () => {
  const csrf = { origin: 'http://127.0.0.1:39410', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const h = makeHarness();
  await h.plugin.apply(h.ctx);
  const view = await callRoute(h, 'GET', '/moss-team/config?sessionId=sess-leader');
  assert.equal(view.status, 200);
  assert.equal(view.body.constraintRules.rules[0].description, '规则 alpha 的中文描述');
  assert.equal(view.body.constraintRules.rules[0].templateId, 'constraint.test.alpha.v1');
  assert.equal(view.body.constraintRules.rules[0].promptCustomizable, true);
  assert.equal(view.body.constraintRules.rules[0].defaultPromptText, '默认提示 {actionableCount}');
  assert.equal(view.body.constraintRules.rules[0].promptText, '');
  assert.equal(view.body.constraintRules.rules[0].promptOverridden, false);

  const saved = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: 'moss.test.alpha', promptText: '  自定义提示 {actionableCount}  ', revision: 4 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.ruleId, 'moss.test.alpha');
  assert.equal(saved.body.promptText, '自定义提示 {actionableCount}');
  assert.equal(saved.body.promptOverridden, true);
  assert.equal(saved.body.revision, 5);
  assert.equal(saved.body.constraintRules.configRevision, 5);
  assert.equal(saved.body.constraintRules.rules[0].promptText, '自定义提示 {actionableCount}');
  assert.equal(saved.body.constraintRules.rules[0].promptOverridden, true);
  assert.equal(h.promptWrites.length, 1);
  assert.equal(h.promptWrites[0].headers.authorization, `Bearer ${OWNER_TOKEN}`);
  assert.equal(h.promptWrites[0].headers['x-moss-owner-session-id'], 'sess-leader');
  assert.equal(h.promptWrites[0].body.ruleId, 'moss.test.alpha');
  assert.equal(h.promptWrites[0].body.promptText, '自定义提示 {actionableCount}');
  assert.equal(h.promptWrites[0].body.expectedRevision, 4);
  assert.equal(h.promptWrites[0].body.expectedLeaderEpoch, 3);
  assert.equal(h.promptWrites[0].body.commandId.startsWith('legacy-rule-prompt-'), true);

  const cleared = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: 'moss.test.alpha', promptText: null, revision: 5 });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.promptText, '');
  assert.equal(cleared.body.promptOverridden, false);
  assert.equal(h.promptWrites[1].body.promptText, null);
  assert.equal(cleared.body.constraintRules.rules[0].promptOverridden, false);

  const requestsBefore = h.promptWrites.length;
  const blank = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: 'moss.test.alpha', promptText: '   ', revision: 6 });
  assert.equal(blank.status, 200);
  assert.equal(h.promptWrites.at(-1).body.promptText, null);
  const tooLong = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: 'moss.test.alpha', promptText: 'x'.repeat(501), revision: 6 });
  assert.equal(tooLong.status, 400);
  const newline = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: 'moss.test.alpha', promptText: 'a\nb', revision: 6 });
  assert.equal(newline.status, 400);
  const badType = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: 'moss.test.alpha', promptText: 5, revision: 6 });
  assert.equal(badType.status, 400);
  const badRule = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: '', promptText: 'x', revision: 6 });
  assert.equal(badRule.status, 400);
  const missingRevision = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: 'moss.test.alpha', promptText: 'x' });
  assert.equal(missingRevision.status, 400);
  assert.equal(h.promptWrites.length, requestsBefore + 1, 'invalid input never reaches Host');

  const stale = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: 'moss.test.alpha', promptText: 'x', revision: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'revision-conflict');
  const notCustomizable = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: 'moss.test.beta', promptText: 'x', revision: 6 });
  assert.equal(notCustomizable.status, 400);
  assert.equal(notCustomizable.body.error.code, 'rule-not-customizable');
  const unknown = await callRoute(h, 'POST', '/moss-team/constraint-prompt', csrf, { sessionId: 'sess-leader', ruleId: 'moss.test.unknown', promptText: 'x', revision: 6 });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, 'unknown-rule');
});

test('m333 legacy flows: scenario has development/delivery labels and mapTaskRow keeps L1 delivery out of pending review', () => {
  assert.deepEqual(LEGACY_FLOWS.scenario.stages.map((stage) => stage.code), ['development', 'delivery']);
  assert.deepEqual(LEGACY_FLOWS.scenario.stages.map((stage) => stage.label), ['开发', '交付']);
  const scenarioDelivery = mapTaskRow({ id: 'm3', title: '场景', status: 'todo', kind: 'scenario', flow: 'scenario', stage: 'delivery', rev: 12 });
  assert.equal(scenarioDelivery.reviewed, null);
  assert.equal(scenarioDelivery.rev, 12);
  assert.equal(mapTaskRow({ id: 'm4', title: '实现', status: 'inprocess', kind: 'impl', flow: 'imp', stage: 'review' }).reviewed, 'pending');
  assert.equal(mapTaskRow({ id: 'm5', title: '汇报', status: 'todo', kind: 'report', flow: 'report', stage: 'delivery' }).reviewed, 'pending');
  assert.equal(mapTaskRow({ id: 'm6', title: '旧场景', status: 'todo', kind: 'scenario', flow: 'common', stage: 'container' }).reviewed, null);
});

test('m333 POST /tasks/complete forwards to Host user-complete with owner auth, commandId, optional comment/expectedRev and passes response through', async () => {
  const csrf = { origin: 'http://127.0.0.1:39410', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const h = makeHarness();
  await h.plugin.apply(h.ctx);
  const ok = await callRoute(h, 'POST', '/tasks/complete?sessionId=sess-leader', csrf, { id: 'm1.1', comment: '  已核对交付物  ', expectedRev: 7 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.taskId, 'm1.1');
  assert.equal(ok.body.status, 'completed');
  assert.equal(ok.body.stage, 'delivery');
  assert.equal(ok.body.flow, 'scenario');
  assert.equal(ok.body.rev, 8);
  assert.equal(ok.body.replayed, false);
  assert.deepEqual(ok.body.eventTypes, ['task.submitted']);
  assert.deepEqual(ok.body.subtreeReview, { taskId: 'm1.1', childCount: 1, unclosedCount: 1, childIds: ['m1.1.1'] });
  assert.equal(h.completeWrites.length, 1);
  assert.equal(h.completeWrites[0].taskId, 'm1.1');
  assert.equal(h.completeWrites[0].headers.authorization, `Bearer ${OWNER_TOKEN}`);
  assert.equal(h.completeWrites[0].headers['x-moss-owner-session-id'], 'sess-leader');
  assert.equal(h.completeWrites[0].body.commandId.startsWith('legacy-complete-'), true);
  assert.equal(h.completeWrites[0].body.comment, '已核对交付物');
  assert.equal(h.completeWrites[0].body.expectedRev, 7);
  assert.equal(Object.prototype.hasOwnProperty.call(h.completeWrites[0].body, 'actorKind'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(h.completeWrites[0].body, 'sessionId'), false);

  const bare = await callRoute(h, 'POST', '/tasks/complete?sessionId=sess-leader', csrf, { id: 'm1.2' });
  assert.equal(bare.status, 200);
  assert.deepEqual(Object.keys(h.completeWrites[1].body).sort(), ['commandId']);
  for (const [label, body] of [['bad-id', { id: '../x' }], ['long-comment', { id: 'm1.1', comment: 'x'.repeat(501) }], ['newline', { id: 'm1.1', comment: 'a\nb' }], ['bad-rev', { id: 'm1.1', expectedRev: 0 }], ['bad-comment-type', { id: 'm1.1', comment: 5 }]]) {
    const before = h.completeWrites.length;
    const res = await callRoute(h, 'POST', '/tasks/complete?sessionId=sess-leader', csrf, body);
    assert.equal(res.status, 400, label);
    assert.equal(h.completeWrites.length, before, label + ' must not reach Host');
  }
  const member = await callRoute(h, 'POST', '/tasks/complete?sessionId=sess-member', csrf, { id: 'm1.1' });
  assert.equal(member.status, 403);
  assert.equal(h.completeWrites.length, 2);
});

test('m333 POST /tasks/complete propagates Host errors (user-completion-required 403, invalid-transition 409) and owner admission rejection', async () => {
  const csrf = { origin: 'http://127.0.0.1:39410', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const forbidden = makeHarness({ completeError: { status: 403, code: 'user_completion_required', message: 'L1 task delivery stage can only be completed by the user on the panel' } });
  await forbidden.plugin.apply(forbidden.ctx);
  const denied = await callRoute(forbidden, 'POST', '/tasks/complete?sessionId=sess-leader', csrf, { id: 'm1.1' });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.ok, false);
  assert.equal(denied.body.error.code, 'user-completion-required');
  const conflict = makeHarness({ completeError: { status: 409, code: 'invalid_transition', message: 'task is already completed' } });
  await conflict.plugin.apply(conflict.ctx);
  const stale = await callRoute(conflict, 'POST', '/tasks/complete?sessionId=sess-leader', csrf, { id: 'm1.1' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'invalid-transition');
  const writesBefore = conflict.completeWrites.length;
  const notOwner = await callRoute(conflict, 'POST', '/tasks/complete?sessionId=sess-leader', { ...csrf, 'x-test-owner': 'no' }, { id: 'm1.1' });
  assert.equal(notOwner.status, 403);
  assert.equal(conflict.completeWrites.length, writesBefore, 'denied owner never reaches Host');
});
