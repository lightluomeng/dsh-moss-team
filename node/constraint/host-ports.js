import { createHash, randomUUID } from 'node:crypto';
import { createHostPortBindings } from './host-adapter.js';
import { PortError } from './ports.js';
import { enqueueConstraintPrompt, noteConstraintPromptDelivered, setConstraintPromptBatchFlush } from './prompt-batch.js';

const templatePattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const promptParamKeys = new Set(['actionableCount', 'total', 'awaitingLeader', 'roundRevision', 'receivedMemberMessages', 'eventKind', 'actorRole', 'targetRole', 'turnId', 'inProgressCount']);
const controlChars = /[\u0000-\u001f\u007f-\u009f]/;
const promptTextLimit = 500;
const defaultPromptTextLimit = 1000;
const promptEnumKeys = new Set(['eventKind', 'actorRole', 'targetRole']);

function scopeTarget(params, request, field = 'sessionId') {
  const target = params?.target;
  if (!target || typeof target !== 'object') throw new PortError('PORT_SCOPE_MISMATCH', 'target is required', { retryable: false });
  for (const key of ['roleScope', 'sessionId', 'agentId', 'memberId']) {
    if (target[key] !== undefined && target[key] !== request.scope[key]) throw new PortError('PORT_SCOPE_MISMATCH', 'target ' + key + ' must match request scope', { retryable: false });
  }
  const actual = params?.target?.[field];
  if (typeof actual !== 'string' || !actual || actual !== request.scope[field]) throw new PortError('PORT_SCOPE_MISMATCH', 'target must match request scope', { retryable: false });
}

function assertActive(signal) {
  if (signal?.aborted) throw new PortError('EXTERNAL_ABORT', 'constraint host port aborted before side effect', { retryable: false });
}

function ctxService(ctx, name) {
  try { const value = typeof ctx?.get === 'function' ? ctx.get(name) : undefined; if (value) return value; } catch { /* direct property may still be provided by a test context */ }
  try { return ctx?.[name]; } catch { return undefined; }
}

function normalizePromptText(value, maxLength) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || controlChars.test(trimmed)) return null;
  return Array.from(trimmed).length <= maxLength ? trimmed : null;
}

export const CONSTRAINT_REMINDER_SOURCE_KIND = 'constraint-reminder';

/** Same durable shape as dsh-llm createUserMessage: identified, frozen user-role message with a producer-owned source kind. */
export function createConstraintReminderMessage(text, id = randomUUID()) {
  return Object.freeze({
    id,
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: CONSTRAINT_REMINDER_SOURCE_KIND }),
  });
}

async function deliverConstraintMessageNow({
  ctx,
  sessionId,
  text,
  signal = undefined,
  promptMode = 'steer',
  requestId = undefined,
  timeoutMs = 10000,
  unavailableCode = 'HOST_PROMPT_UNAVAILABLE',
  rejectedCode = 'HOST_PROMPT_REJECTED',
} = {}) {
  assertActive(signal);
  const agents = ctxService(ctx, 'agents');
  const controller = ctxService(ctx, 'sessionController');
  let agent = null;
  try { agent = typeof agents?.get === 'function' ? agents.get(sessionId) : null; } catch { agent = null; }
  if ((!agent || typeof agent.followup !== 'function') && typeof controller?.resolveAgent === 'function') {
    try {
      const resolved = await controller.resolveAgent(sessionId);
      const candidate = resolved && typeof resolved === 'object' && 'agent' in resolved ? resolved.agent : resolved;
      if (candidate && typeof candidate.followup === 'function') agent = candidate;
    } catch { /* keep the prompt fallback when the session cannot be activated */ }
  }
  let followupError = null;
  if (agent && typeof agent.followup === 'function') {
    try {
      const message = createConstraintReminderMessage(text);
      agent.followup(message);
      try {
        const sessions = ctxService(ctx, 'sessions');
        if (typeof sessions?.flush === 'function' && agent.session) await sessions.flush(agent.session);
      } catch { /* persistence flush is best effort */ }
      noteConstraintPromptDelivered(sessionId);
      return { channel: 'agent-followup', messageId: message.id };
    } catch (error) {
      followupError = error;
    }
  }
  if (typeof controller?.prompt !== 'function') {
    if (followupError) throw followupError;
    throw new PortError(unavailableCode, 'agents.followup and sessionController.prompt unavailable', { retryable: true });
  }
  const promptSignal = signal && typeof signal.throwIfAborted === 'function' ? signal : AbortSignal.timeout(Number.isInteger(timeoutMs) && timeoutMs >= 100 ? timeoutMs : 10000);
  const result = await controller.prompt({ ...(requestId ? { requestId } : {}), sessionId, mode: promptMode, content: [{ type: 'text', text }] }, promptSignal);
  if (!result || result.accepted !== true) throw new PortError(rejectedCode, 'host did not accept constraint prompt', { retryable: false });
  noteConstraintPromptDelivered(sessionId);
  return { channel: 'session-controller', accepted: true };
}

export async function flushConstraintPromptBatch(items = []) {
  const groups = new Map();
  for (const item of items) {
    if (!item || typeof item.sessionId !== 'string' || !item.sessionId || typeof item.text !== 'string') continue;
    const text = item.text.trim();
    if (!text) continue;
    let group = groups.get(item.sessionId);
    if (!group) { group = { first: item, texts: [], seen: new Set() }; groups.set(item.sessionId, group); }
    if (group.seen.has(text)) continue;
    group.seen.add(text);
    group.texts.push(text);
  }
  for (const group of groups.values()) {
    const merged = group.texts.join('\n\n');
    try { await deliverConstraintMessageNow({ ...group.first, text: merged }); }
    catch {
      for (const text of group.texts) {
        try { await deliverConstraintMessageNow({ ...group.first, text }); } catch { /* best effort per text when merged delivery fails */ }
      }
    }
  }
}

setConstraintPromptBatchFlush(flushConstraintPromptBatch);

export async function deliverConstraintMessage(args = {}) {
  const { bypassPromptBatch = false, ...rest } = args ?? {};
  if (!bypassPromptBatch && typeof rest.sessionId === 'string' && rest.sessionId && typeof rest.text === 'string' && rest.text.trim()) {
    if (enqueueConstraintPrompt(rest)) return { channel: 'prompt-batch', queued: true };
  }
  return deliverConstraintMessageNow(rest);
}

function formatPromptParam(value, key) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  if (promptEnumKeys.has(key) && typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,48}$/.test(value)) return value;
  return '';
}

function renderPromptTemplate(text, p) {
  return text.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (match, key) => {
    if (!promptParamKeys.has(key)) return match;
    return formatPromptParam(p[key], key);
  });
}

export function renderConstraintMessage(params, options = {}) {
  const template = typeof params.messageTemplateId === 'string' && templatePattern.test(params.messageTemplateId) ? params.messageTemplateId : 'constraint.reminder';
  const reason = typeof params.reasonCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(params.reasonCode) ? params.reasonCode : 'CONSTRAINT_REMINDER';
  const p = params.params && typeof params.params === 'object' && !Array.isArray(params.params) ? params.params : {};
  const opts = options && typeof options === 'object' ? options : {};
  const customText = normalizePromptText(opts.overrideText, promptTextLimit) ?? normalizePromptText(opts.defaultText, defaultPromptTextLimit);
  const attachPaths = Array.isArray(p.paths) ? p.paths.filter((item) => typeof item === 'string' && item.length > 0).slice(0, 8) : [];
  const attachPathList = attachPaths.length > 0
    ? attachPaths.map((item) => '- ' + item).join('\n') + (Array.isArray(p.paths) && p.paths.length > attachPaths.length ? `\n- 另有 ${p.paths.length - attachPaths.length} 个路径未列出` : '')
    : '（未提供路径）';
  const attachTemplate = template === 'constraint.attach.suggest-paths.v1' || reason === 'ATTACHMENT_PATHS_UNATTACHED';
  if (customText !== null) {
    if (attachTemplate && customText.includes('{paths}')) return customText.replaceAll('{paths}', attachPathList);
    return renderPromptTemplate(customText, p);
  }
  if (attachTemplate) return `本轮回复引用了尚未附加到任务或消息的本地文件：\n${attachPathList}\n\n请按以下方式处理：\n1. 属于已有任务的交付物：调用 dmt_attach_local_file(taskId, path) 将文件附加到对应任务，并在任务评论中说明文件用途；\n2. 尚无对应任务的新交付物：先新建一个交付任务（承载交付说明与验收要求），再用 dmt_attach_local_file 把文件附加到该任务，并将任务移交给用户验收；\n3. 仅用于过程说明、无需交付的文件可忽略本条提醒。`;
  if (template === 'constraint.leader.timer-sync.v1' || reason === 'LEADER_TIMER_SYNC') return '任务板状态与团队定时器不一致，请立即调用 dmt_sync_team_timer 同步：有可执行工作时 action=start，没有可执行或进行中工作时 action=stop。';
  if (template === 'constraint.leader.member-unanswered.v1' || reason === 'LEADER_UNANSWERED_MEMBER_MESSAGE') {
    const count = typeof p.receivedMemberMessages === 'number' ? '（' + p.receivedMemberMessages + ' 条）' : '';
    return '有成员消息' + count + '尚未回复，请尽快回复成员或说明处理安排。';
  }
  if (template === 'constraint.leader.board-unread.v1' || reason === 'LEADER_BOARD_UNREAD') {
    const count = typeof p.actionableCount === 'number' ? '，当前有 ' + p.actionableCount + ' 项待处理' : '';
    return '本轮尚未查看任务板' + count + '；请先查看任务树/事件，再决定派单或回复。';
  }
  if (template === 'constraint.leader.discussion-unread.v1' || reason === 'LEADER_DISCUSSION_UNREAD') return '讨论区有待 leader 处理的消息，请查看并作出决定。';
  if (reason === 'MEMBER_IDLE_RUNNING' || reason === 'INPROGRESS_WITHOUT_RUNNING_MEMBER') return '任务与成员状态不一致：有进行中任务但没有正在运行的成员，或成员空闲却显示运行中；请检查任务归属与成员状态。';
  if (reason === 'MEMBER_READY_TO_REST' || template.includes('ready-to-rest') || template.includes('member.ready')) return '成员已准备休息；请先归档其会话上下文，再清理成员绑定/运行状态。';
  if (template.includes('coop') || reason.includes('COOP')) return '协作模式存在需要确认的决定，请查看讨论并明确处理。';
  if (template === 'constraint.timer.heartbeat.v1' || reason === 'TEAM_TIMER_PATROL') return '你还没有为当前会话创建周期巡检定时任务。请用 schedule_create 创建一个：target 选 this_session，rrule 设为周期巡检间隔（例如每 10 分钟一次；按工具说明写 DTSTART + RRULE 两行）。到点后请查看任务板（dmt_summary）确认待办、进行中任务与成员状态；有可推进的事项就安排处理（分派/评论/置挡），见无变化可直接结束本轮。';
  const entries = [];
  if (params.params && typeof params.params === 'object' && !Array.isArray(params.params)) {
    for (const key of Object.keys(params.params).sort()) {
      if (!promptParamKeys.has(key)) continue;
      const value = params.params[key];
      if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') entries.push(key + '=' + String(value));
      else if (promptEnumKeys.has(key) && typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,48}$/.test(value)) entries.push(key + '=' + value);
    }
  }
  const details = entries.map((entry) => entry.replace(/^([A-Za-z]+)=/, (_, key) => ({ actionableCount: '待处理数', total: '总数', awaitingLeader: '待 leader 处理数', roundRevision: '讨论轮次', receivedMemberMessages: '成员消息数', eventKind: '事件', actorRole: '操作角色', targetRole: '目标角色', turnId: '轮次' }[key] ?? key) + '=')).join('，');
  return '团队约束提醒：' + reason + (details ? '（' + details + '）' : '') + '。';
}

function normalizeServiceResult(value, fallbackStatus = 'applied') {
  if (value === false) throw new PortError('HOST_REJECTED', 'host service rejected constraint action', { retryable: false });
  if (value && typeof value === 'object' && (value.status === 'applied' || value.status === 'noop' || value.status === 'unsupported')) return value;
  return { status: fallbackStatus, result: value && typeof value === 'object' ? value : {} };
}

async function callService(service, args, code) {
  try {
    return normalizeServiceResult(await service(args));
  } catch (error) {
    if (error instanceof PortError) throw error;
    throw new PortError(code, String(error?.message ?? error).slice(0, 180), { retryable: Boolean(error?.retryable) });
  }
}

export function createDshHostPortBindings({ ctx = undefined, hostServices = {}, onWarning = undefined, promptInjectMode = 'steer', resolvePromptText = undefined } = {}) {
  const handlers = {};
  const sessionController = ctxService(ctx, 'sessionController');
  const promptMode = promptInjectMode === 'queue' ? 'queue' : 'steer';
  const lazyHostLookup = typeof ctx?.inject === 'function';
  const agentsService = ctxService(ctx, 'agents');
  if (typeof sessionController?.prompt === 'function' || typeof agentsService?.get === 'function' || lazyHostLookup) {
    handlers.promptInject = async ({ params, request, idempotencyKey, signal }) => {
      scopeTarget(params, request, 'sessionId');
      assertActive(signal);
      const sessionId = request.scope.sessionId;
      const deliveryId = createHash('sha256').update(String(idempotencyKey)).digest('hex').slice(0, 24);
      const requestId = 'moss-constraint:' + deliveryId;
      let text = null;
      if (typeof resolvePromptText === 'function') {
        try { const resolved = resolvePromptText(request.scope.teamId, params); if (typeof resolved === 'string' && resolved) text = resolved; } catch { text = null; }
      }
      if (!text) text = renderConstraintMessage(params);
      const delivered = await deliverConstraintMessage({ ctx, sessionId, text, signal, promptMode, requestId, unavailableCode: 'HOST_PROMPT_UNAVAILABLE', rejectedCode: 'HOST_PROMPT_REJECTED' });
      const mode = delivered.channel === 'agent-followup' ? 'followup' : promptMode;
      return { status: 'applied', result: { accepted: true, requestId, sessionId, mode, advisory: true, channel: delivered.channel, ...(delivered.messageId ? { messageId: delivered.messageId } : {}) } };
    };
  }
  const registry = ctxService(ctx, 'workspaceRegistry');
  const archivedIdsOf = (target) => {
    try { return Array.isArray(target?.archivedSessionIds) ? target.archivedSessionIds : null; } catch { return null; }
  };
  if (typeof registry?.archiveSession === 'function' || lazyHostLookup) {
    handlers.archiveContext = async ({ params, request, signal }) => {
      const target = ctxService(ctx, 'workspaceRegistry');
      if (typeof target?.archiveSession !== 'function') throw new PortError('HOST_ARCHIVE_UNAVAILABLE', 'workspaceRegistry.archiveSession unavailable', { retryable: true });
      scopeTarget(params, request, 'sessionId');
      assertActive(signal);
      const sessionId = request.scope.sessionId;
      const before = archivedIdsOf(target);
      if (before && before.includes(sessionId)) return { status: 'noop', result: { archived: true, alreadyArchived: true, sessionId } };
      await target.archiveSession(sessionId, { stopActivity: true });
      const after = archivedIdsOf(target);
      if (after && !after.includes(sessionId)) throw new PortError('HOST_ARCHIVE_FAILED', 'session archive was not observed', { retryable: false });
      return { status: 'applied', result: { archived: true, sessionId } };
    };
  }
  if (typeof hostServices.timerSync === 'function') {
    handlers.timerSync = async ({ params, request, idempotencyKey, signal, deadlineMs }) => {
      if (request.scope.roleScope !== 'system') throw new PortError('PORT_SCOPE_MISMATCH', 'timer sync requires system scope', { retryable: false });
      if (!['active', 'none'].includes(params.desired)) throw new PortError('PORT_INVALID_PARAMS', 'timer desired must be active or none', { retryable: false });
      assertActive(signal);
      return callService(hostServices.timerSync, { teamId: request.scope.teamId, desired: params.desired, reasonCode: params.reasonCode, evidence: params.evidence ?? {}, idempotencyKey, signal, deadlineMs }, 'HOST_TIMER_FAILED');
    };
  }
  if (typeof hostServices.notify === 'function') {
    handlers.notify = async ({ params, request, idempotencyKey, signal, deadlineMs, nowMs }) => {
      assertActive(signal);
      return callService(hostServices.notify, {
        teamId: request.scope.teamId, target: params.target, templateId: params.templateId, templateRevision: params.templateRevision ?? null,
        reasonCode: params.reasonCode, params: params.params ?? {}, idempotencyKey, signal, deadlineMs, nowMs,
      }, 'HOST_NOTIFY_FAILED');
    };
  }
  if (typeof hostServices.pruneToolResults === 'function') {
    handlers.pruneToolResults = async ({ params, request, signal, deadlineMs }) => {
      if (params.roleScope !== request.scope.roleScope) throw new PortError('PORT_SCOPE_MISMATCH', 'prune target must match request scope', { retryable: false });
      assertActive(signal);
      return callService(hostServices.pruneToolResults, { teamId: request.scope.teamId, roleScope: request.scope.roleScope, sessionId: request.scope.sessionId, agentId: request.scope.agentId, memberId: request.scope.memberId, keepTurns: params.keepTurns, maxResults: params.maxResults ?? null, candidateCount: params.candidateCount ?? null, oldestToolResultAgeTurns: params.oldestToolResultAgeTurns ?? null, contextRevision: params.contextRevision, reasonCode: params.reasonCode, signal, deadlineMs }, 'HOST_PRUNE_FAILED');
    };
  }
  if (typeof hostServices.compactContext === 'function') {
    handlers.compactContext = async ({ params, request, signal, deadlineMs }) => {
      if (params.roleScope !== request.scope.roleScope) throw new PortError('PORT_SCOPE_MISMATCH', 'compact target must match request scope', { retryable: false });
      assertActive(signal);
      return callService(hostServices.compactContext, { teamId: request.scope.teamId, roleScope: request.scope.roleScope, sessionId: request.scope.sessionId, agentId: request.scope.agentId, memberId: request.scope.memberId, keepTurns: params.keepTurns, contextRevision: params.contextRevision, reasonCode: params.reasonCode, signal, deadlineMs }, 'HOST_COMPACT_FAILED');
    };
  }
  if (typeof hostServices.memberReadyToRest === 'function') {
    handlers.memberReadyToRest = async ({ params, request, signal, deadlineMs }) => {
      if (params.target?.memberId !== request.scope.memberId || params.target?.sessionId !== request.scope.sessionId || params.target?.agentId !== request.scope.agentId) throw new PortError('PORT_SCOPE_MISMATCH', 'member target must match request scope', { retryable: false });
      assertActive(signal);
      return callService(hostServices.memberReadyToRest, { teamId: request.scope.teamId, memberId: request.scope.memberId, sessionId: request.scope.sessionId, agentId: request.scope.agentId, ready: params.ready, reasonCode: params.reasonCode, signal, deadlineMs }, 'HOST_MEMBER_FAILED');
    };
  }
  if (typeof hostServices.suggestAttachPaths === 'function') {
    handlers.suggestAttachPaths = async ({ params, request, idempotencyKey, signal, deadlineMs }) => {
      if (!Array.isArray(params.paths)) throw new PortError('PORT_INVALID_PARAMS', 'paths required', { retryable: false });
      assertActive(signal);
      return callService(hostServices.suggestAttachPaths, { teamId: request.scope.teamId, sessionId: request.scope.sessionId, agentId: request.scope.agentId, paths: params.paths, evidence: params.evidence ?? {}, advisory: params.advisory === true, idempotencyKey, signal, deadlineMs }, 'HOST_ATTACH_FAILED');
    };
  }
  if (typeof hostServices.toolRestrict === 'function') {
    handlers.toolRestrict = async ({ params, request, signal, deadlineMs }) => {
      assertActive(signal);
      return callService(hostServices.toolRestrict, { teamId: request.scope.teamId, roleScope: request.scope.roleScope, sessionId: request.scope.sessionId, agentId: request.scope.agentId, turnId: request.scope.turnId, turnRevision: request.scope.turnRevision, denyTools: params.denyTools, reasonCode: params.reasonCode, expiresAtTurnRevision: params.expiresAtTurnRevision, signal, deadlineMs }, 'HOST_RESTRICT_FAILED');
    };
  }
  void onWarning;
  return createHostPortBindings(handlers);
}
