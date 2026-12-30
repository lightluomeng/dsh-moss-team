import { uiError } from './errors.js';

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 512) => typeof value === 'string' ? value.slice(0, max) : '';
const nullableText = (value, max = 512) => typeof value === 'string' && value ? value.slice(0, max) : null;
const int = (value, fallback = 0) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;
const bool = (value, fallback = false) => typeof value === 'boolean' ? value : fallback;
const safeKey = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const list = (value, max = 256) => Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, max).map((item) => item.slice(0, 512)) : [];
const invalid = (message) => uiError('invalid_response', message, { retryable: true });
const requireRecord = (value, name) => {
  if (!isRecord(value)) throw invalid(`${name} 无法识别`);
  return value;
};
const TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const ROLE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const CONFIG_FIELD_TYPES = Object.freeze(['text', 'textarea', 'boolean', 'number', 'select', 'json']);
export const KNOWN_ROLES = Object.freeze(['leader', 'member', 'reviewer', 'analyst', 'owner']);
export const AUDIT_KINDS = Object.freeze(['', 'domain', 'discussion', 'finding', 'not_evaluated']);

function normalizeConfigValue(field, rawValue) {
  if (field.type === 'boolean') {
    if (typeof rawValue !== 'boolean') throw invalid(`配置字段 ${field.key} 必须是布尔值`);
    return rawValue;
  }
  if (field.type === 'number') {
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) throw invalid(`配置字段 ${field.key} 必须是数字`);
    return rawValue;
  }
  if (field.type === 'json') {
    if (rawValue !== null && typeof rawValue !== 'object') throw invalid(`配置字段 ${field.key} 必须是 JSON 对象或数组`);
    if (JSON.stringify(rawValue).length > 65536) throw invalid(`配置字段 ${field.key} 过大`);
    return JSON.parse(JSON.stringify(rawValue));
  }
  if (typeof rawValue !== 'string' || rawValue.length > 65536) throw invalid(`配置字段 ${field.key} 必须是字符串`);
  if (field.type === 'select' && field.options.length > 0 && !field.options.some(([value]) => value === rawValue)) throw invalid(`配置字段 ${field.key} 不在允许选项内`);
  return rawValue;
}

export function normalizeWorkspaceConfig(raw) {
  const body = requireRecord(raw, '团队配置');
  if (!Number.isSafeInteger(body.revision) || body.revision < 0) throw invalid('团队配置 revision 非法');
  if (!Array.isArray(body.fields) || body.fields.length > 200) throw invalid('团队配置字段列表非法');
  const seen = new Set();
  const fields = body.fields.map((entry) => {
    const field = requireRecord(entry, '配置字段');
    const key = text(field.key, 128);
    if (!safeKey.test(key) || seen.has(key)) throw invalid('团队配置字段键非法或重复');
    seen.add(key);
    const type = CONFIG_FIELD_TYPES.includes(field.type) ? field.type : 'text';
    const options = type === 'select'
      ? (Array.isArray(field.options) ? field.options.filter(isRecord).slice(0, 100).map((option) => [text(option.value, 256), text(option.label, 256) || text(option.value, 256)]).filter(([value]) => value !== '') : [])
      : [];
    const normalized = {
      key,
      label: text(field.label, 160) || key,
      type,
      options,
      help: text(field.help, 512),
      required: bool(field.required),
      readOnly: bool(field.readOnly),
      restartRequired: bool(field.restartRequired)
    };
    normalized.value = normalizeConfigValue(normalized, field.value);
    return normalized;
  });
  const restartRequiredFields = list(body.restartRequiredFields, 128).filter((key) => safeKey.test(key));
  return {
    revision: body.revision,
    source: text(body.source, 160) || '服务端团队配置',
    readOnly: bool(body.readOnly),
    restartRequiredFields,
    fields
  };
}

export function normalizeModelPolicy(raw) {
  const body = requireRecord(raw, '模型策略');
  if (!Number.isSafeInteger(body.revision) || body.revision < 0) throw invalid('模型策略 revision 非法');
  if (!Array.isArray(body.availableModels) || body.availableModels.length > 200) throw invalid('可用模型列表非法');
  const models = body.availableModels.map((entry) => {
    const model = requireRecord(entry, '模型');
    const id = text(model.id, 160);
    if (!id) throw invalid('模型缺少标识');
    return { id, label: text(model.label, 160) || id };
  });
  const seenModels = new Set();
  for (const model of models) {
    if (seenModels.has(model.id)) throw invalid('可用模型重复');
    seenModels.add(model.id);
  }
  const defaultModel = nullableText(body.defaultModel, 160);
  if (!Array.isArray(body.roles) || body.roles.length > 64) throw invalid('角色模型策略非法');
  const seenRoles = new Set();
  const roles = body.roles.map((entry) => {
    const role = requireRecord(entry, '角色模型策略');
    const name = text(role.role, 64);
    if (!ROLE_NAME.test(name) || seenRoles.has(name)) throw invalid('角色名称非法或重复');
    seenRoles.add(name);
    return {
      role: name,
      label: text(role.label, 80) || name,
      defaultModel: nullableText(role.defaultModel, 160),
      allowedModels: [...new Set(list(role.allowedModels, 160))]
    };
  });
  return {
    revision: body.revision,
    readOnly: bool(body.readOnly),
    defaultModel,
    availableModels: models,
    roles
  };
}

export function normalizeCommander(raw) {
  const body = requireRecord(raw, '指挥官状态');
  return {
    enabled: bool(body.enabled),
    ownerSessionId: nullableText(body.ownerSessionId, 128),
    leaderEpoch: int(body.leaderEpoch, 0),
    whitelistRevision: int(body.whitelistRevision, 0),
    whitelist: [...new Set(list(body.whitelist, 256).filter((name) => TOOL_NAME.test(name)))],
    defaultWhitelist: [...new Set(list(body.defaultWhitelist, 256).filter((name) => TOOL_NAME.test(name)))],
    updatedAtMs: int(body.updatedAtMs, 0),
    readOnly: bool(body.readOnly)
  };
}

export function normalizeCoop(raw) {
  const body = requireRecord(raw, '协同状态');
  return {
    enabled: bool(body.enabled),
    status: text(body.status, 32) || (body.enabled === true ? 'on' : 'off'),
    ownerSessionId: nullableText(body.ownerSessionId, 128),
    leaderEpoch: int(body.leaderEpoch, 0),
    expiresAtMs: Number.isSafeInteger(body.expiresAtMs) && body.expiresAtMs >= 0 ? body.expiresAtMs : null,
    ttlMs: int(body.ttlMs, 0),
    updatedAtMs: int(body.updatedAtMs, 0),
    readOnly: bool(body.readOnly)
  };
}

export function normalizeRuntimeSummary(raw) {
  const body = requireRecord(raw, '运行摘要');
  const patrolRaw = isRecord(body.patrol) ? body.patrol : {};
  const behaviorRaw = isRecord(body.behavior) ? body.behavior : {};
  const patrol = {
    enabled: bool(patrolRaw.enabled),
    want: bool(patrolRaw.want),
    own: int(patrolRaw.own, 0),
    ownPaused: int(patrolRaw.ownPaused, 0),
    boardOpen: int(patrolRaw.boardOpen, 0),
    nextDueAtMs: Number.isSafeInteger(patrolRaw.nextDueAtMs) && patrolRaw.nextDueAtMs >= 0 ? patrolRaw.nextDueAtMs : null,
    reason: text(patrolRaw.reason, 240),
    updatedAtMs: int(patrolRaw.updatedAtMs, 0)
  };
  const behavior = {
    enabled: bool(behaviorRaw.enabled),
    mode: text(behaviorRaw.mode, 64),
    updatedAtMs: int(behaviorRaw.updatedAtMs, 0)
  };
  const readouts = Array.isArray(body.readouts) ? body.readouts.filter(isRecord).slice(0, 64).map((item) => ({
    label: text(item.label, 120),
    value: text(item.value, 512)
  })).filter((item) => item.label) : [];
  return {
    leaderEpoch: int(body.leaderEpoch, 0),
    readOnly: bool(body.readOnly),
    patrol,
    behavior,
    readouts
  };
}

export function normalizeCollaboration(raw) {
  const body = requireRecord(raw, '协同状态');
  const leaderRaw = isRecord(body.leader) ? body.leader : {};
  const leader = {
    sessionId: nullableText(leaderRaw.sessionId, 128),
    memberId: nullableText(leaderRaw.memberId, 128),
    leaderEpoch: int(leaderRaw.leaderEpoch, 0),
    authoritySeq: int(leaderRaw.authoritySeq, 0),
    boundAtMs: int(leaderRaw.boundAtMs, 0)
  };
  const roles = Array.isArray(body.roles) ? body.roles.filter(isRecord).slice(0, 64).map((role) => {
    const name = text(role.role, 64);
    if (!ROLE_NAME.test(name)) throw invalid('角色名称非法');
    const permissions = [...new Set(list(role.permissions, 128))];
    const availablePermissions = [...new Set([...list(role.availablePermissions, 128), ...permissions])];
    return { role: name, label: text(role.label, 80) || name, permissions, availablePermissions };
  }) : [];
  const seenRoles = new Set();
  for (const role of roles) {
    if (seenRoles.has(role.role)) throw invalid('角色重复');
    seenRoles.add(role.role);
  }
  const members = Array.isArray(body.members) ? body.members.filter(isRecord).slice(0, 512).map((member) => {
    const memberId = text(member.memberId, 128);
    if (!MEMBER_ID.test(memberId)) throw invalid('成员标识非法');
    return {
      memberId,
      name: text(member.name, 120) || memberId,
      role: text(member.role, 64) || 'member',
      status: text(member.status, 32) || 'active',
      sessionId: nullableText(member.sessionId, 128),
      sessionBound: Boolean(member.sessionId),
      running: typeof member.running === 'boolean' ? member.running : null,
      lastSeenAtMs: Number.isSafeInteger(member.lastSeenAtMs) && member.lastSeenAtMs >= 0 ? member.lastSeenAtMs : null
    };
  }) : [];
  const seenMembers = new Set();
  for (const member of members) {
    if (seenMembers.has(member.memberId)) throw invalid('成员重复');
    seenMembers.add(member.memberId);
  }
  const sessionRaw = isRecord(body.currentSession) ? body.currentSession : {};
  return {
    rosterRevision: int(body.rosterRevision, 0),
    readOnly: bool(body.readOnly),
    leader,
    currentSession: {
      sessionId: nullableText(sessionRaw.sessionId, 128),
      memberId: nullableText(sessionRaw.memberId, 128),
      role: nullableText(sessionRaw.role, 64),
      bound: bool(sessionRaw.bound)
    },
    members,
    roles
  };
}

export function normalizeAuditDiagnostics(raw) {
  const body = requireRecord(raw, '审计诊断');
  return {
    teamId: text(body.teamId, 128),
    projectorVersion: text(body.projectorVersion, 64),
    throughFeedSeq: int(body.throughFeedSeq, 0),
    projectedEvents: int(body.projectedEvents, 0),
    projectedFacts: int(body.projectedFacts, 0),
    notEvaluatedCount: int(body.notEvaluatedCount, 0),
    duplicates: int(body.duplicates, 0),
    feedGaps: int(body.feedGaps, 0),
    lastErrorCode: nullableText(body.lastErrorCode, 128),
    ruleStateEntries: int(body.ruleStateEntries, 0),
    cooldownRuleIds: list(body.cooldownRuleIds, 128),
    revision: int(body.revision, 0)
  };
}

export function normalizeAuditQueryItem(raw) {
  const body = requireRecord(raw, '审计条目');
  const id = text(body.id, 256);
  const itemKind = text(body.itemKind, 32);
  if (!id || !itemKind) throw invalid('审计条目缺少标识');
  return {
    itemKind,
    id,
    key: `${itemKind}:${id}`,
    type: nullableText(body.type, 128),
    eventType: nullableText(body.eventType, 128),
    feedSeq: Number.isSafeInteger(body.feedSeq) ? body.feedSeq : null,
    occurredAtMs: int(body.occurredAtMs, 0),
    ruleId: nullableText(body.ruleId, 128),
    verdict: nullableText(body.verdict, 64),
    severity: nullableText(body.severity, 32),
    messageCode: nullableText(body.messageCode, 128),
    code: nullableText(body.code, 128),
    field: nullableText(body.field, 128),
    round: Number.isSafeInteger(body.round) ? body.round : null,
    revision: Number.isSafeInteger(body.revision) ? body.revision : null,
    discussionStatus: nullableText(body.discussionStatus, 64)
  };
}

export function normalizeAuditPage(raw) {
  const body = requireRecord(raw, '审计分页');
  if (!Array.isArray(body.items)) throw invalid('审计分页缺少条目');
  const allowed = body.allowed !== false;
  const items = allowed ? body.items.map(normalizeAuditQueryItem) : [];
  if (!allowed) {
    const code = text(body.errorCode, 128) || 'forbidden';
    throw uiError(code === 'invalid_cursor' ? 'cursor_invalid' : code === 'invalid_query' ? 'invalid_params' : 'forbidden', undefined, { retryable: false });
  }
  return {
    items,
    nextCursor: nullableText(body.nextCursor, 256),
    hasMore: bool(body.hasMore),
    limit: int(body.limit, 50),
    totalMatched: int(body.totalMatched, items.length)
  };
}

export function normalizeSaveAck(raw, { requireRevision = true } = {}) {
  const body = requireRecord(raw, '保存回执');
  if (body.ok !== true) throw invalid('保存未确认成功');
  return {
    ok: true,
    revision: requireRevision && (!Number.isSafeInteger(body.revision) || body.revision < 0) ? (() => { throw invalid('保存回执 revision 非法'); })() : (Number.isSafeInteger(body.revision) ? body.revision : null),
    changedFields: list(body.changedFields, 128),
    restartRequired: bool(body.restartRequired),
    executed: body.executed === false ? false : true
  };
}

export function normalizeStateAck(raw, normalizer, name) {
  const body = requireRecord(raw, '状态回执');
  if (body.ok !== true) throw invalid(`${name} 未确认成功`);
  return { state: normalizer(body.state), executed: body.executed === false ? false : true };
}

export const CONSOLE_CONTRACT = Object.freeze({
  proposedOwnerRoutes: Object.freeze({
    settings: Object.freeze([
      'GET /moss-team/client/settings/config',
      'POST /moss-team/client/settings/config',
      'GET /moss-team/client/settings/model-policy',
      'POST /moss-team/client/settings/model-policy',
      'GET /moss-team/client/settings/commander',
      'POST /moss-team/client/settings/commander',
      'GET /moss-team/client/settings/coop',
      'POST /moss-team/client/settings/coop',
      'GET /moss-team/client/settings/runtime',
      'POST /moss-team/client/settings/runtime'
    ]),
    collaboration: Object.freeze([
      'GET /moss-team/client/collaboration',
      'POST /moss-team/client/collaboration/members/upsert',
      'POST /moss-team/client/collaboration/members/role',
      'POST /moss-team/client/collaboration/roles/permissions'
    ]),
    audit: Object.freeze([
      'GET /moss-team/client/audit/diagnostics',
      'GET /moss-team/client/audit/query?kind=&cursor=&limit=&ruleId=&eventType=&fromFeedSeq=&toFeedSeq='
    ])
  })
});

const LEADER_TOOL_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,126}\*?$/;

export function normalizeLeaderMode(raw) {
  const body = requireRecord(raw, 'Leader 模式状态');
  const modes = list(body.modes, 8).filter((m) => ['normal', 'commander', 'hero'].includes(m));
  const commanderRaw = isRecord(body.commander) ? body.commander : {};
  const heroRaw = isRecord(body.hero) ? body.hero : {};
  const mode = typeof body.mode === 'string' ? body.mode : 'invalid';
  const valid = body.valid !== false && ['normal', 'commander', 'hero'].includes(mode);
  return {
    mode: valid ? mode : 'invalid',
    valid,
    modes: modes.length > 0 ? modes : ['normal', 'commander', 'hero'],
    ownerSessionId: nullableText(body.ownerSessionId, 128),
    leaderEpoch: int(body.leaderEpoch, 0),
    revision: int(body.revision, 0),
    updatedAtMs: int(body.updatedAtMs, 0),
    toolPolicyRevision: int(body.toolPolicyRevision, 0),
    readOnly: bool(body.readOnly),
    commander: {
      enabled: bool(commanderRaw.enabled),
      defaultWhitelist: [...new Set(list(commanderRaw.defaultWhitelist, 256).filter((name) => (TOOL_NAME.test(name) || LEADER_TOOL_PATTERN.test(name))))],
      whitelist: [...new Set(list(commanderRaw.whitelist, 256).filter((name) => (TOOL_NAME.test(name) || LEADER_TOOL_PATTERN.test(name))))],
      effectiveWhitelist: [...new Set(list(commanderRaw.effectiveWhitelist, 256).filter((name) => (TOOL_NAME.test(name) || LEADER_TOOL_PATTERN.test(name))))],
      whitelistRevision: int(commanderRaw.whitelistRevision, 0)
    },
    hero: {
      toolBlacklist: [...new Set(list(heroRaw.toolBlacklist, 64).map((name) => text(name, 64)).filter(Boolean))],
      fallbackToDefault: bool(heroRaw.fallbackToDefault),
      rejectedEntries: int(heroRaw.rejectedEntries, 0)
    }
  };
}

