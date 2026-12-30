const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,96}$/;
const MEMBER_ROLES = new Set(['leader', 'developer', 'analyst', 'reviewer']);
const COOP_ROLES = new Set(['leader', 'developer', 'analyst', 'reviewer', 'user', 'system']);
const COOP_EVENTS = new Set(['task-submit', 'task-accept', 'none']);
const TIMER_DESIRED = new Set(['none', 'active', 'keep', 'unknown']);

const TASK_READ_TOOLS = new Set(['summary', 'list', 'detail', 'tree', 'events', 'archivable', 'export', 'board_maintain']);
const TASK_WRITE_TOOLS = new Set(['create', 'arrange', 'start', 'complete', 'submit', 'accept', 'reopen', 'stage_to', 'change', 'comment', 'block', 'unblock', 'progress', 'remove', 'move', 'archive', 'purge', 'board_init']);
const DISCUSSION_TOOLS = new Set(['discussion_read', 'discussion_write']);
const REPLY_TOOLS = new Set(['send_message']);
const TOOL_CATEGORIES = new Set(['task-read', 'task-write', 'team-reply', 'discussion-read', 'discussion-write', 'other']);

function internalToolName(name) {
  if (typeof name !== 'string') return '';
  const trimmed = name.trim();
  if (!TOOL_NAME_PATTERN.test(trimmed)) return '';
  const lower = trimmed.toLowerCase();
  return lower.startsWith('dmt_') ? lower.slice(4) : lower;
}

function nonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function bool(value) {
  return typeof value === 'boolean' ? value : undefined;
}

function assignIf(obj, key, value) {
  if (value !== undefined) obj[key] = value;
}

function sanitizeTurn(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (nonNegativeInt(raw.turnId)) out.turnId = raw.turnId;
  if (MEMBER_ROLES.has(raw.roleAtStart)) out.roleAtStart = raw.roleAtStart;
  for (const key of ['receivedMemberMessages', 'toolCallCount']) {
    if (nonNegativeInt(raw[key])) out[key] = raw[key];
  }
  for (const key of ['repliedToMember', 'boardChanged', 'taskToolCalled', 'discussionToolCalled']) {
    assignIf(out, key, bool(raw[key]));
  }
  if (Array.isArray(raw.toolNames)) {
    const names = [];
    for (const name of raw.toolNames) {
      if (typeof name === 'string' && TOOL_NAME_PATTERN.test(name) && !names.includes(name)) names.push(name);
      if (names.length >= 128) break;
    }
    out.toolNames = names;
  }
  if (raw.toolCategoryCounts && typeof raw.toolCategoryCounts === 'object' && !Array.isArray(raw.toolCategoryCounts)) {
    const categories = {};
    for (const [key, value] of Object.entries(raw.toolCategoryCounts)) {
      if (TOOL_CATEGORIES.has(key) && nonNegativeInt(value)) categories[key] = value;
    }
    if (Object.keys(categories).length) out.toolCategoryCounts = categories;
  }
  return out;
}

function sanitizeRosterMember(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of ['memberId', 'sessionId', 'agentId']) {
    if (typeof raw[key] === 'string' && raw[key].length > 0 && raw[key].length <= 128) out[key] = raw[key];
  }
  if (MEMBER_ROLES.has(raw.roleScope)) out.roleScope = raw.roleScope;
  for (const key of ['running', 'hasInProgressTask', 'readyToRest']) assignIf(out, key, bool(raw[key]));
  return Object.keys(out).length ? out : null;
}

export function sanitizeProjectionSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (raw.timer && typeof raw.timer === 'object' && !Array.isArray(raw.timer)) {
    const timer = {};
    assignIf(timer, 'exists', bool(raw.timer.exists));
    if (TIMER_DESIRED.has(raw.timer.desired)) timer.desired = raw.timer.desired;
    if (nonNegativeInt(raw.timer.revision)) timer.revision = raw.timer.revision;
    if (Object.keys(timer).length) out.timer = timer;
  }
  if (raw.board && typeof raw.board === 'object' && !Array.isArray(raw.board)) {
    const board = {};
    for (const key of ['actionableCount', 'inProgressCount', 'unassignedInProgressCount', 'revision']) {
      if (nonNegativeInt(raw.board[key])) board[key] = raw.board[key];
    }
    if (Object.keys(board).length) out.board = board;
  }
  if (raw.turn !== undefined) {
    const turn = sanitizeTurn(raw.turn);
    if (Object.keys(turn).length) out.turn = turn;
  }
  if (raw.member && typeof raw.member === 'object' && !Array.isArray(raw.member)) {
    const member = {};
    for (const key of ['readyToRest', 'running', 'hasInProgressTask']) assignIf(member, key, bool(raw.member[key]));
    if (nonNegativeInt(raw.member.membershipRevision)) member.membershipRevision = raw.member.membershipRevision;
    if (Object.keys(member).length) out.member = member;
  }
  if (raw.context && typeof raw.context === 'object' && !Array.isArray(raw.context)) {
    const context = {};
    for (const key of ['contextRevision', 'toolResultCount', 'oldestToolResultAgeTurns', 'estimatedTokens', 'tokenBudget', 'totalTurns', 'compactionGeneration']) {
      if (nonNegativeInt(raw.context[key])) context[key] = raw.context[key];
    }
    if (Object.keys(context).length) out.context = context;
  }
  if (raw.discussion && typeof raw.discussion === 'object' && !Array.isArray(raw.discussion)) {
    const discussion = {};
    for (const key of ['available', 'hasActiveRound']) assignIf(discussion, key, bool(raw.discussion[key]));
    for (const key of ['roundRevision', 'total', 'pending', 'awaitingLeader']) {
      if (nonNegativeInt(raw.discussion[key])) discussion[key] = raw.discussion[key];
    }
    if (Object.keys(discussion).length) out.discussion = discussion;
  }
  if (raw.roster && typeof raw.roster === 'object' && !Array.isArray(raw.roster)) {
    const roster = {};
    assignIf(roster, 'available', bool(raw.roster.available));
    for (const key of ['running', 'runningCount']) {
      if (nonNegativeInt(raw.roster[key])) roster[key] = raw.roster[key];
    }
    if (Array.isArray(raw.roster.members)) {
      const members = [];
      for (const item of raw.roster.members) {
        const member = sanitizeRosterMember(item);
        if (member) members.push(member);
        if (members.length >= 256) break;
      }
      roster.members = members;
    }
    if (Object.keys(roster).length) out.roster = roster;
  }
  if (raw.attachments && typeof raw.attachments === 'object' && !Array.isArray(raw.attachments)) {
    const attachments = {};
    if (nonNegativeInt(raw.attachments.attachedCount)) attachments.attachedCount = raw.attachments.attachedCount;
    if (Array.isArray(raw.attachments.unattachedPaths)) {
      const paths = [];
      for (const item of raw.attachments.unattachedPaths) {
        if (typeof item === 'string' && item.length > 0 && item.length <= 1024 && !item.includes('\0') && !item.includes('\n') && !item.includes('\r')) paths.push(item);
        if (paths.length >= 32) break;
      }
      attachments.unattachedPaths = paths;
    }
    if (Object.keys(attachments).length) out.attachments = attachments;
  }
  if (raw.coop && typeof raw.coop === 'object' && !Array.isArray(raw.coop)) {
    const coop = {};
    assignIf(coop, 'enabled', bool(raw.coop.enabled));
    if (COOP_EVENTS.has(raw.coop.eventKind)) coop.eventKind = raw.coop.eventKind;
    if (COOP_ROLES.has(raw.coop.actorRole)) coop.actorRole = raw.coop.actorRole;
    if (COOP_ROLES.has(raw.coop.targetRole)) coop.targetRole = raw.coop.targetRole;
    if (nonNegativeInt(raw.coop.turnId)) coop.turnId = raw.coop.turnId;
    if (Object.keys(coop).length) out.coop = coop;
  }
  if (raw.history && typeof raw.history === 'object' && !Array.isArray(raw.history)) {
    const history = {};
    if (Array.isArray(raw.history.events)) {
      history.events = [];
      for (const item of raw.history.events) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const event = {};
        for (const key of ['seq', 'atMs', 'turnId']) if (nonNegativeInt(item[key])) event[key] = item[key];
        if (typeof item.eventId === 'string' && item.eventId.length <= 128) event.eventId = item.eventId;
        if (typeof item.eventType === 'string' && TOOL_NAME_PATTERN.test(item.eventType)) event.eventType = item.eventType;
        if (Object.keys(event).length) history.events.push(event);
        if (history.events.length >= 10000) break;
      }
    }
    if (Array.isArray(raw.history.toolCalls)) {
      history.toolCalls = [];
      for (const item of raw.history.toolCalls) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const call = {};
        for (const key of ['seq', 'atMs', 'turnId']) if (nonNegativeInt(item[key])) call[key] = item[key];
        if (typeof item.toolName === 'string' && TOOL_NAME_PATTERN.test(item.toolName)) call.toolName = item.toolName;
        if (typeof item.toolCategory === 'string' && TOOL_CATEGORIES.has(item.toolCategory)) call.toolCategory = item.toolCategory;
        for (const key of ['outcome', 'status']) if (typeof item[key] === 'string' && TOOL_NAME_PATTERN.test(item[key])) call[key] = item[key];
        if (typeof item.decisionId === 'string' && item.decisionId.length <= 128) call.decisionId = item.decisionId;
        if (Object.keys(call).length) history.toolCalls.push(call);
        if (history.toolCalls.length >= 10000) break;
      }
    }
    if (Object.keys(history).length) out.history = history;
  }
  return out;
}

function freshState() {
  return {
    toolCallCount: 0,
    toolNames: [],
    taskToolCalled: false,
    discussionToolCalled: false,
    receivedMemberMessages: 0,
    repliedToMember: false,
    boardChanged: false,
    toolCategoryCounts: {},
    callIds: new Set(),
    pendingCalls: new Map(),
    anonymousSeq: 0,
    messageIds: new Set(),
    turnClosed: false,
    pendingMemberMessages: 0,
  };
}

export class ConstraintProjectionTracker {
  constructor({ maxSessions = 512, maxTrackedCalls = 256, maxTrackedMessages = 256 } = {}) {
    this.maxSessions = maxSessions;
    this.maxTrackedCalls = maxTrackedCalls;
    this.maxTrackedMessages = maxTrackedMessages;
    this.sessions = new Map();
  }

  get(sessionId) {
    return this.sessions.get(String(sessionId ?? ''));
  }

  ensure(sessionId) {
    const key = String(sessionId ?? '');
    let state = this.sessions.get(key);
    if (!state) {
      state = freshState();
      this.sessions.set(key, state);
      if (this.sessions.size > this.maxSessions) this.sessions.delete(this.sessions.keys().next().value);
    }
    return state;
  }

  noteTurnStart(sessionId, _input = {}) {
    const key = String(sessionId ?? '');
    const prior = this.sessions.get(key);
    const state = freshState();
    if (prior && prior.turnClosed) {
      state.receivedMemberMessages = prior.pendingMemberMessages;
      for (const id of prior.messageIds) state.messageIds.add(id);
    }
    this.sessions.delete(key);
    this.sessions.set(key, state);
    if (this.sessions.size > this.maxSessions) this.sessions.delete(this.sessions.keys().next().value);
  }

  noteTurnEnd(sessionId) {
    const state = this.get(sessionId);
    if (state) state.turnClosed = true;
  }

  noteToolCall(sessionId, toolName, { callId = undefined } = {}) {
    const name = internalToolName(toolName);
    if (!name) return false;
    const state = this.ensure(sessionId);
    const key = typeof callId === 'string' && callId.length > 0 && callId.length <= 128 ? callId : null;
    if (key !== null && state.callIds.has(key)) return false;
    if (key !== null) state.callIds.add(key);
    state.toolCallCount += 1;
    if (typeof toolName === 'string' && TOOL_NAME_PATTERN.test(toolName.trim()) && !state.toolNames.includes(toolName.trim())) {
      if (state.toolNames.length < 128) state.toolNames.push(toolName.trim());
    }
    const categories = [];
    if (TASK_READ_TOOLS.has(name)) {
      state.taskToolCalled = true;
      categories.push('task-read');
    } else if (TASK_WRITE_TOOLS.has(name)) {
      state.taskToolCalled = true;
      categories.push('task-write');
    } else if (DISCUSSION_TOOLS.has(name)) {
      state.discussionToolCalled = true;
      categories.push(name === 'discussion_write' ? 'discussion-write' : 'discussion-read');
    } else if (REPLY_TOOLS.has(name)) {
      categories.push('team-reply');
    } else {
      categories.push('other');
    }
    for (const category of categories) state.toolCategoryCounts[category] = (state.toolCategoryCounts[category] ?? 0) + 1;
    const pendingKey = key !== null ? key : 'anonymous:' + String(++state.anonymousSeq);
    state.pendingCalls.set(pendingKey, { name, taskWrite: TASK_WRITE_TOOLS.has(name), reply: REPLY_TOOLS.has(name), anonymous: key === null });
    if (state.pendingCalls.size > this.maxTrackedCalls) state.pendingCalls.delete(state.pendingCalls.keys().next().value);
    return true;
  }

  noteToolResult(sessionId, toolName, { callId = undefined, success = undefined } = {}) {
    if (success !== true) return false;
    const state = this.get(sessionId);
    if (!state) return false;
    let pending = null;
    const key = typeof callId === 'string' && callId.length > 0 ? callId : null;
    if (key !== null) {
      pending = state.pendingCalls.get(key) ?? null;
      if (pending) state.pendingCalls.delete(key);
    }
    if (!pending) {
      const wanted = internalToolName(toolName);
      for (const [pendingKey, value] of state.pendingCalls) {
        if (value.name !== wanted) continue;
        if (key !== null && value.anonymous !== true) continue;
        pending = value; state.pendingCalls.delete(pendingKey); break;
      }
    }
    if (!pending) return false;
    if (pending.taskWrite) state.boardChanged = true;
    if (pending.reply) state.repliedToMember = true;
    return true;
  }

  noteMemberMessage(sessionId, { messageId = undefined } = {}) {
    const keySession = String(sessionId ?? '');
    let state = this.get(sessionId);
    if (!state) {
      state = freshState();
      state.turnClosed = true;
      this.sessions.set(keySession, state);
      if (this.sessions.size > this.maxSessions) this.sessions.delete(this.sessions.keys().next().value);
    }
    const key = typeof messageId === 'string' && messageId.length > 0 && messageId.length <= 128 ? messageId : null;
    if (key !== null) {
      if (state.messageIds.has(key)) return false;
      state.messageIds.add(key);
      if (state.messageIds.size > this.maxTrackedMessages) state.messageIds.delete(state.messageIds.values().next().value);
    }
    state.receivedMemberMessages += 1;
    if (state.turnClosed) state.pendingMemberMessages += 1;
    return true;
  }

  projectionFor({ sessionId, scope }) {
    const state = this.get(sessionId);
    if (!state) return {};
    const turn = {
      receivedMemberMessages: state.receivedMemberMessages,
      repliedToMember: state.repliedToMember,
      boardChanged: state.boardChanged,
      toolCallCount: state.toolCallCount,
      taskToolCalled: state.taskToolCalled,
      discussionToolCalled: state.discussionToolCalled,
      toolNames: [...state.toolNames],
      toolCategoryCounts: { ...state.toolCategoryCounts },
    };
    if (scope && nonNegativeInt(scope.turnId) && scope.turnId >= 1) turn.turnId = scope.turnId;
    if (scope && MEMBER_ROLES.has(scope.roleScope)) turn.roleAtStart = scope.roleScope;
    return { turn };
  }

  snapshot() {
    return [...this.sessions.entries()].map(([sessionId, state]) => ({
      sessionId,
      toolCallCount: state.toolCallCount,
      toolNames: [...state.toolNames],
      taskToolCalled: state.taskToolCalled,
      discussionToolCalled: state.discussionToolCalled,
      receivedMemberMessages: state.receivedMemberMessages,
      repliedToMember: state.repliedToMember,
      boardChanged: state.boardChanged,
      toolCategoryCounts: { ...state.toolCategoryCounts },
    }));
  }
}

export function createConstraintProjectionProvider({ tracker = undefined, snapshotProvider = undefined } = {}) {
  if (tracker !== undefined && !(tracker instanceof ConstraintProjectionTracker)) throw new Error('constraint projection tracker required');
  if (snapshotProvider !== undefined && typeof snapshotProvider !== 'function') throw new Error('constraint snapshotProvider must be a function');
  return async ({ sessionId, scope, binding, trigger, payload, exec } = {}) => {
    let raw = {};
    if (snapshotProvider) raw = await snapshotProvider({ sessionId, scope, binding, trigger, payload, exec });
    const projection = sanitizeProjectionSnapshot(raw);
    if (tracker) {
      const tracked = tracker.projectionFor({ sessionId: sessionId ?? binding?.sessionId ?? scope?.sessionId, scope });
      if (tracked.turn) {
        projection.turn = { ...(projection.turn ?? {}), ...tracked.turn };
      }
    }
    return projection;
  };
}
