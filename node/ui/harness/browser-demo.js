import { createTaskPanel } from '../index.js';
import { snapshotBody, card, detailBody, attachmentItem, commentItem } from '../../test/ui-fixtures.mjs';

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    const error = new Error('aborted');
    error.name = 'AbortError';
    reject(error);
    return;
  }
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    const error = new Error('aborted');
    error.name = 'AbortError';
    reject(error);
  }, { once: true });
});

export function startDemo(root) {
  const cards = [
    card('root', { title: 'S2 面板核心体验', kind: 'scenario', weight: 5, attachmentsCount: 21, treeDigest: { childrenCount: 3, openChildrenCount: 2, descendantCount: 3, openDescendantCount: 2 } }),
    card('m1', { title: '实现任务核心体验', descPreview: { text: '接入真实快照、事件流与附件计数，保持旧布局。', truncated: false }, agent: 'developer-3', attachmentsCount: 21, weight: 5, treeDigest: { parentId: 'root' } }),
    card('m2', { title: '等待用户确认方案', status: 'inprocess', blocked: true, waitFor: ['user'], agent: 'developer-1', attachmentsCount: 0, weight: 4, treeDigest: { parentId: 'root' }, latestEvent: { eventId: 'e2', type: 'task.blocked', at: '2026-12-25T00:02:00.000Z', by: 'developer-1', summary: 'task.blocked', preview: '等待用户确认', truncated: false } }),
    card('m3', { title: '冻结契约与夹具', status: 'completed', agent: 'analyst-1', attachmentsCount: 2, weight: 3, treeDigest: { parentId: 'root' }, latestEvent: { eventId: 'e3', type: 'task.completed', at: '2026-12-25T00:03:00.000Z', by: 'analyst-1', summary: 'task.completed', preview: '已完成', truncated: false } })
  ];
  const snapshot = snapshotBody({
    rev: 5,
    cards,
    discussion: { available: true, hasActiveRound: true, round: 2, revision: 3, totalCount: 2, pendingCount: 1, awaitingLeaderCount: 1 }
  });
  const attachmentItems = Array.from({ length: 20 }, (_, index) => attachmentItem(`att-${index + 1}`, {
    name: `规范-${index + 1}.md`,
    mime: 'text/markdown',
    size: 1200 + index,
    tags: [{ tagId: 'spec', label: '规格' }, { tagId: 's2', label: 'S2' }]
  }));
  const fullText = '你好🙂世界，这是通过 content_read 按 UTF-8 边界分片读取的完整评论。'.repeat(2);
  const split = '你好🙂';
  const splitBytes = new TextEncoder().encode(split).length;
  const totalBytes = new TextEncoder().encode(fullText).length;
  let commentSubmitted = false;
  let removed = false;
  let delayed = undefined;
  const changeCalls = [];
  const requests = [];
  const fakeFetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method ?? 'GET', authorization: init.headers?.authorization ?? null });
    if (String(url).includes('/events/snapshot')) {
      await sleep(20, init.signal);
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/events/long-poll')) {
      await sleep(120, init.signal);
      return new Response(JSON.stringify({ incarnation: 'inc-1', rev: 5, fromRev: 5, toRev: 5, events: [], nextCursor: '5', hasMore: false, truncated: false, omittedCount: 0, fullSnapshotRequired: false, snapshotCursor: null }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: { code: 'not_found', message: 'not found', retryable: false } }), { status: 404 });
  };
  const tools = {
    async call(name, args) {
      await sleep(8);
      if (name === 'dmt_detail') {
        if (args.sections?.length === 1 && args.sections[0] === 'attachments') {
          return { attachments: { items: [attachmentItem('att-21', { name: '最终验收.md', mime: 'text/markdown', size: 2048, tags: [{ tagId: 'spec', label: '规格' }] })], nextCursor: null, hasMore: false, truncated: false } };
        }
        return detailBody({
          core: { title: '实现任务核心体验', descPreview: { text: '接入真实快照、事件流与附件计数，保持旧布局。', truncated: false }, agent: 'developer-3', attachmentsCount: 21, weight: 5 },
          detail: '任务目标：接入 C1 owner-only events/snapshot 与长轮询，消费 B2 的真实附件计数和分页元数据。\n\n一、保留旧布局：任务板、树/平铺、活动多选、活动/已完成/全部筛选、详情抽屉与底部操作区。\n二、真实附件计数不被事件重复累加；附件首屏只显示前 20 条并明确标记仍有更多。\n三、长轮询慢消费者、429、取消与 incarnation 变化都走快照重建，不静默补洞。\n四、错误与 stale 数据均有明确提示与重试，不伪造成功。\n'.repeat(3),
          attachments: { items: attachmentItems, nextCursor: 'att-20', hasMore: true, truncated: true },
          comments: {
            items: [
              commentItem('c-short', { author: 'reviewer-1', text: '布局与真实计数已核对。' }),
              commentItem('c-long', { author: 'lead', text: '完整评论文本预览…', preview: '完整评论文本预览…', ref: 'blob:discussion/abc' })
            ],
            nextCursor: null,
            hasMore: false,
            truncated: false
          },
          children: [card('m1.1', { title: '子任务：长轮询状态机', attachmentsCount: 0 })],
          refs: [{ path: 'tasks/m129.53/report.md', kind: 'ref', bytes: 4096, sha256: null }],
          reviews: [{ id: 'legacy-1', by: 'reviewer-1', at: '2026-12-24T00:00:00.000Z', summary: '历史只读记录' }]
        });
      }
      if (name === 'dmt_content_read') {
        if (args.offset === 0) return { ref: args.ref, offset: 0, nextOffset: splitBytes, truncated: true, content: split, kind: 'text', totalBytes, sha256: 'a'.repeat(64), mime: 'text/plain' };
        return { ref: args.ref, offset: splitBytes, nextOffset: null, truncated: false, content: fullText.slice(split.length), kind: 'text', totalBytes, sha256: 'a'.repeat(64), mime: 'text/plain' };
      }
      if (name === 'dmt_comment') {
        commentSubmitted = true;
        return { commandId: args.commandId, taskId: args.taskId, commentId: 'c-new', preview: args.text, textLength: args.text.length };
      }
      if (name === 'dmt_change') {
        changeCalls.push({ taskId: args.taskId, field: args.field, value: args.value, delayedUntil: args.delayedUntil });
        if (args.field === 'delayedUntil') delayed = args.delayedUntil;
        return { commandId: args.commandId, taskId: args.taskId, changedFields: [args.field], rev: 9, affected: [], warnings: [] };
      }
      if (name === 'dmt_remove') {
        removed = true;
        return { taskId: args.taskId, removed: true, removalPlan: { id: args.taskId } };
      }
      if (name === 'dmt_discussion_read') {
        return {
          hasBoard: true,
          round: { round: 2, title: '发布前确认', intro: '确认新旧边界与条件。', status: 'open' },
          counts: { items: 1, answers: 0, resolved: 0 },
          pendingCount: 1,
          awaitingLeaderCount: 0,
          items: [{ id: 'i1', title: '是否接受当前 UI 首增量？', context: '旧布局回归与假代理边界已记录。', selection: 'single', options: [{ id: 'ok', label: '接受并进入复审' }, { id: 'hold', label: '暂缓' }], answer: null, disposition: null }]
        };
      }
      if (name === 'dmt_discussion_write') {
        return { revision: 4, action: 'patch', counts: { items: 1, answers: 1, pending: 0 }, pendingCount: 0, awaitingLeaderCount: 1 };
      }
      return { ok: true };
    }
  };
  const attachments = {
    async upload({ taskId, tags }) {
      await sleep(10);
      return { id: 'att-uploaded', taskId, status: 'ready', tags: tags.map((label, index) => ({ tagId: `tag-${index}`, label })) };
    }
  };
  const panel = createTaskPanel({ teamId: 'team-1', fetchImpl: fakeFetch, tools, attachments, waitMs: 1000, limit: 64, jitterRatio: 0 });
  const mounted = panel.mount(root);
  window.__uiDemo = {
    panel,
    controller: panel.controller,
    mounted,
    requests,
    fullText,
    state: () => ({ submitted: commentSubmitted, removed, delayed, changeCalls })
  };
  return window.__uiDemo;
}
