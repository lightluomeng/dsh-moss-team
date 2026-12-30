import { LEADER_REST_TOOL_NAMES } from './constants.js';
import { sessionIdOfAgent } from './tool-registry.js';

const LIST_TOOL = 'dmt_rest_list';
const SET_TOOL = 'dmt_rest_set';
const CLEAR_TOOL = 'dmt_rest_clear';
const WRITE_ARGS = new Set(['memberId', 'sessionId', 'expectedRosterRevision', 'expectedLeaderEpoch']);

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isRevision = (value) => Number.isSafeInteger(value) && value >= 0;

function ok(data) {
  return { ok: true, data };
}

function fail(code, message, { retryable = false, source = 'authority' } = {}) {
  return { ok: false, data: null, error: { code, message, retryable, source } };
}

function invalid(message) {
  return Object.assign(new Error(message), { code: 'invalid_params' });
}

function parseArguments(toolName, rawArgs) {
  const args = rawArgs ?? {};
  if (!isObject(args)) throw invalid('arguments 必须是对象');
  const keys = Object.keys(args);
  if (toolName === LIST_TOOL) {
    if (keys.length > 0) throw invalid('dmt_rest_list 不接受参数');
    return {};
  }
  for (const key of keys) if (!WRITE_ARGS.has(key)) throw invalid(`未知参数：${key}`);
  const memberId = args.memberId;
  if (typeof memberId !== 'string' || !memberId || memberId.length > 128 || memberId.trim() !== memberId || /[\u0000-\u001f\u007f]/.test(memberId)) throw invalid('memberId 必须是 1–128 字符且无首尾空白的成员标识');
  const sessionId = args.sessionId;
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionId)) throw invalid('sessionId 必须是有效的成员会话标识');
  if (!isRevision(args.expectedRosterRevision)) throw invalid('expectedRosterRevision 必须是非负整数');
  if (!isRevision(args.expectedLeaderEpoch)) throw invalid('expectedLeaderEpoch 必须是非负整数');
  return { memberId, sessionId, expectedRosterRevision: args.expectedRosterRevision, expectedLeaderEpoch: args.expectedLeaderEpoch };
}

function malformedResponse(message) {
  return fail('rest_invalid_response', message, { source: 'fail_closed' });
}

function upstreamFailure(response) {
  const status = response.status;
  const rawCode = response.body && isObject(response.body.error) ? response.body.error.code : null;
  const code = typeof rawCode === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(rawCode) ? rawCode : (status === 401 || status === 403 ? 'forbidden' : (status >= 500 || status === 429 || status === 408 ? 'authority_unavailable' : `rest_http_${status}`));
  const retryable = response.body && response.body.error && response.body.error.retryable === true || status >= 500 || status === 429 || status === 408;
  const source = status === 401 || status === 403 || code === 'forbidden' || code === 'owner_auth_unavailable' || status === 503
    ? 'authority'
    : status === 404 || code === 'member_not_found' || code === 'unknown_team'
      ? 'not_found'
      : status === 409 || code.includes('conflict') || code.includes('mismatch') || code === 'member_archived' || code === 'team_unbound'
        ? 'conflict'
        : retryable ? 'fail_closed' : 'validation';
  const message = status === 401 || status === 403 || code === 'forbidden' || code === 'owner_auth_unavailable'
    ? '团队成员服务拒绝了本次 leader 授权请求，操作未执行'
    : status >= 500 || status === 429 || status === 408
      ? '团队成员服务暂不可用；写入结果未确认，请先用 dmt_rest_list 核对当前状态'
      : `团队成员服务拒绝了请求（${code}），操作未执行`;
  return fail(code, message, { retryable, source });
}

export function createLeaderRestBridge({
  baseUrl,
  getOwnerToken,
  fetchImpl = globalThis.fetch,
  getAuthority,
  resolveBinding,
  isAllowedPreset = undefined,
  timeoutMs = 5000,
  now = () => Date.now(),
} = {}) {
  const root = typeof baseUrl === 'string' ? baseUrl.replace(/\/+$/, '') : '';
  const budget = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000;

  async function requestJson(method, pathname, { body = undefined, signal = undefined, callerSessionId, token } = {}) {
    const headers = { accept: 'application/json', authorization: 'Bearer ' + token, 'x-moss-owner-session-id': callerSessionId };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    timer?.unref?.();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      if (signal?.aborted) return { status: 0, cancelled: true, body: null };
      const response = await fetchImpl(root + pathname, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: combined });
      let text = '';
      try { text = await response.text(); } catch { return { status: 0, body: null, retryable: true }; }
      let parsed = null;
      try { parsed = text.length > 0 ? JSON.parse(text) : null; } catch { parsed = null; }
      return { status: typeof response.status === 'number' ? response.status : 0, body: parsed, hasBody: text.length > 0 };
    } catch {
      if (signal?.aborted) return { status: 0, cancelled: true, body: null };
      return { status: 0, body: null, retryable: true };
    } finally {
      clearTimeout(timer);
    }
  }

  function transportFailure(response) {
    if (response?.cancelled) return fail('cancelled', '请求已取消，操作未执行', { source: 'host' });
    return fail('authority_unavailable', '无法连接本机团队成员服务；写入结果未确认，请先用 dmt_rest_list 核对当前状态', { retryable: true, source: 'authority' });
  }

  async function resolveCaller(exec) {
    const agent = exec?.agent ?? exec?.exec?.agent ?? null;
    const callerSessionId = sessionIdOfAgent(agent);
    if (!callerSessionId) return { failure: fail('authority_unknown', '工具调用缺少可信会话身份', { source: 'authority' }) };
    if (typeof resolveBinding !== 'function' || typeof getAuthority !== 'function') return { failure: fail('authority_unknown', 'leader 工具授权服务未配置', { source: 'authority' }) };
    let binding;
    try { binding = await resolveBinding(callerSessionId, exec); } catch { binding = null; }
    if (!binding || binding.managed !== true || typeof binding.teamId !== 'string' || !binding.teamId) return { failure: fail('authority_unknown', '工具调用缺少受管团队绑定', { source: 'authority' }) };
    if (binding.role !== 'leader') return { failure: fail('forbidden', '仅受管团队 leader 可使用成员准备休息工具', { source: 'authority' }) };
    if (typeof isAllowedPreset === 'function') {
      let allowed = false;
      try { allowed = await isAllowedPreset(agent, exec); } catch { allowed = false; }
      if (allowed !== true) return { failure: fail('forbidden', '仅 moss-team 预设的 leader 可使用成员准备休息工具', { source: 'authority' }) };
    }
    let token = null;
    try { token = typeof getOwnerToken === 'function' ? getOwnerToken() : null; } catch { token = null; }
    if (typeof token !== 'string' || !token || !root || typeof fetchImpl !== 'function') return { failure: fail('authority_unavailable', 'leader 工具的团队授权通道不可用', { retryable: true, source: 'authority' }) };
    let authority;
    try { authority = await getAuthority(callerSessionId, { signal: exec?.signal }); } catch { return { failure: fail('authority_unavailable', '无法确认 leader 授权状态，操作未执行', { retryable: true, source: 'authority' }) }; }
    if (!isObject(authority) || authority.sessionId !== callerSessionId || authority.teamId !== binding.teamId) return { failure: fail('authority_unknown', '授权快照与会话或团队不匹配，操作未执行', { source: 'authority' }) };
    if (authority.role !== 'leader') return { failure: fail('forbidden', '仅当前可授权 leader 可使用成员准备休息工具', { source: 'authority' }) };
    if (authority.authorizable !== true || authority.leaderSessionId !== callerSessionId || !isRevision(authority.leaderEpoch) || !['normal', 'commander', 'hero'].includes(authority.leaderMode)) return { failure: fail('authority_stale', '当前 leader 授权已失效或待刷新，操作未执行；请刷新授权后重试', { retryable: true, source: 'authority' }) };
    return { callerSessionId, binding, token, authority };
  }

  async function list({ callerSessionId, binding, token, authority, signal }) {
    const teamSegment = encodeURIComponent(binding.teamId);
    const collabResponse = await requestJson('GET', `/v1/teams/${teamSegment}/collaboration`, { signal, callerSessionId, token });
    if (collabResponse.status === 0) return transportFailure(collabResponse);
    if (collabResponse.status !== 200) return upstreamFailure(collabResponse);
    const collab = collabResponse.body;
    if (!isObject(collab) || !Array.isArray(collab.members) || !isRevision(collab.rosterRevision) || !isObject(collab.leader) || !isRevision(collab.leader.leaderEpoch)) return malformedResponse('成员名单响应格式非法，未执行操作');
    if (collab.leader.bound !== true) return fail('team_unbound', '当前团队尚未绑定 leader', { source: 'conflict' });
    if (collab.currentSession !== callerSessionId) return fail('authority_unknown', '成员名单所属会话与调用者不一致，操作未执行', { source: 'authority' });
    if (collab.leader.leaderEpoch !== authority.leaderEpoch) return fail('authority_stale', 'leader 授权已变化，请重新调用 dmt_rest_list', { retryable: true, source: 'authority' });
    const members = [];
    for (const raw of collab.members) {
      if (!isObject(raw) || typeof raw.memberId !== 'string' || !raw.memberId) return malformedResponse('成员名单响应格式非法，未执行操作');
      const activeSessionIds = Array.isArray(raw.activeSessionIds) ? raw.activeSessionIds.filter((sid) => typeof sid === 'string' && sid) : [];
      const sessionId = activeSessionIds.length > 0 ? activeSessionIds[0] : null;
      let readyToRest = null;
      let memberRevision = Number.isInteger(raw.rev) ? raw.rev : null;
      if (sessionId) {
        const query = new URLSearchParams({ memberId: raw.memberId, sessionId }).toString();
        const stateResponse = await requestJson('GET', `/v1/teams/${teamSegment}/members/ready-to-rest?${query}`, { signal, callerSessionId, token });
        if (stateResponse.status === 0) return transportFailure(stateResponse);
        if (stateResponse.status !== 200) return upstreamFailure(stateResponse);
        const state = stateResponse.body;
        if (!isObject(state) || state.ok !== true || typeof state.readyToRest !== 'boolean' || state.memberId !== raw.memberId || state.sessionId !== sessionId) return malformedResponse('成员准备休息状态响应格式非法，未执行操作');
        if (!isRevision(state.rosterRevision) || !isRevision(state.leaderEpoch)) return malformedResponse('成员准备休息状态响应缺少修订号，未执行操作');
        if (state.rosterRevision !== collab.rosterRevision) return fail('roster_revision_conflict', '成员名单已变化，请重新调用 dmt_rest_list', { source: 'conflict' });
        if (state.leaderEpoch !== collab.leader.leaderEpoch) return fail('leader_epoch_conflict', 'leader 已变化，请重新调用 dmt_rest_list', { source: 'conflict' });
        readyToRest = state.readyToRest;
        if (Number.isInteger(state.memberRevision)) memberRevision = state.memberRevision;
        else if (Number.isInteger(state.membershipRevision)) memberRevision = state.membershipRevision;
      }
      members.push({
        memberId: raw.memberId,
        name: typeof raw.name === 'string' ? raw.name : null,
        role: typeof raw.role === 'string' ? raw.role : null,
        status: typeof raw.status === 'string' ? raw.status : null,
        activeSessionIds,
        sessionId,
        revision: memberRevision,
        readyToRest,
        readyStatusAvailable: typeof readyToRest === 'boolean',
      });
    }
    return ok({ teamId: binding.teamId, rosterRevision: collab.rosterRevision, leaderEpoch: collab.leader.leaderEpoch, checkedAtMs: now(), members });
  }

  async function change({ toolName, args, callerSessionId, binding, token, authority, signal }) {
    if (args.expectedLeaderEpoch !== authority.leaderEpoch) return fail('leader_epoch_conflict', 'expectedLeaderEpoch 不是当前 leaderEpoch，请重新调用 dmt_rest_list', { source: 'conflict' });
    const ready = toolName === SET_TOOL;
    const response = await requestJson('POST', `/v1/teams/${encodeURIComponent(binding.teamId)}/members/ready-to-rest`, {
      signal, callerSessionId, token,
      body: { memberId: args.memberId, sessionId: args.sessionId, ready, expectedRosterRevision: args.expectedRosterRevision, expectedLeaderEpoch: args.expectedLeaderEpoch },
    });
    if (response.status === 0) return transportFailure(response);
    if (response.status !== 200) return upstreamFailure(response);
    const body = response.body;
    if (!isObject(body) || body.ok !== true || typeof body.readyToRest !== 'boolean' || body.readyToRest !== ready || typeof body.changed !== 'boolean' || (body.memberId !== undefined && body.memberId !== args.memberId) || (body.sessionId !== undefined && body.sessionId !== args.sessionId) || !isRevision(body.rosterRevision) || !isRevision(body.leaderEpoch)) return malformedResponse('成员准备休息结果响应格式非法，写入结果未确认；请重新调用 dmt_rest_list 核对');
    if (body.leaderEpoch !== args.expectedLeaderEpoch || body.rosterRevision !== args.expectedRosterRevision) return malformedResponse('成员准备休息结果修订号与请求不一致，写入结果未确认；请重新调用 dmt_rest_list 核对');
    const memberRevision = Number.isInteger(body.memberRevision) ? body.memberRevision : (Number.isInteger(body.membershipRevision) ? body.membershipRevision : null);
    if (memberRevision === null) return malformedResponse('成员准备休息结果缺少成员修订号，写入结果未确认；请重新调用 dmt_rest_list 核对');
    return ok({
      teamId: binding.teamId,
      memberId: args.memberId,
      sessionId: args.sessionId,
      action: ready ? 'set' : 'clear',
      readyToRest: body.readyToRest,
      changed: body.changed,
      alreadyInDesiredState: body.changed === false,
      memberRevision,
      membershipRevision: Number.isInteger(body.membershipRevision) ? body.membershipRevision : memberRevision,
      rosterRevision: body.rosterRevision,
      leaderEpoch: body.leaderEpoch,
    });
  }

  async function execute(toolName, rawArgs, exec) {
    if (!LEADER_REST_TOOL_NAMES.includes(toolName)) return null;
    if (exec?.signal?.aborted) return fail('cancelled', '请求已取消，操作未执行', { source: 'host' });
    let args;
    try { args = parseArguments(toolName, rawArgs); } catch (error) { return fail(error.code || 'invalid_params', error.message || '参数非法', { source: 'validation' }); }
    const caller = await resolveCaller(exec);
    if (caller.failure) return caller.failure;
    try {
      return toolName === LIST_TOOL
        ? await list({ ...caller, signal: exec?.signal })
        : await change({ toolName, args, ...caller, signal: exec?.signal });
    } catch {
      return fail('authority_unavailable', '团队成员工具执行异常，写入结果未确认；请先用 dmt_rest_list 核对当前状态', { retryable: true, source: 'authority' });
    }
  }

  return { execute };
}

const WRITE_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    memberId: { type: 'string', description: '目标成员 memberId，取自 dmt_rest_list。' },
    sessionId: { type: 'string', description: '目标成员当前活动会话 id，取自 dmt_rest_list 的 sessionId；必须是该成员的活动会话。' },
    expectedRosterRevision: { type: 'integer', minimum: 0, description: 'dmt_rest_list 返回的当前 rosterRevision；服务端会校验，过期则返回 roster_revision_conflict。' },
    expectedLeaderEpoch: { type: 'integer', minimum: 0, description: 'dmt_rest_list 返回的当前 leaderEpoch；服务端会校验，过期则返回 leader_epoch_conflict。' },
  },
  required: ['memberId', 'sessionId', 'expectedRosterRevision', 'expectedLeaderEpoch'],
  additionalProperties: false,
});

const DEFINITIONS = Object.freeze({
  [LIST_TOOL]: Object.freeze({
    description: '仅受管团队当前 leader 可用。只读查询本团队成员的准备休息（ready-to-rest）状态、当前 rosterRevision 与 leaderEpoch。返回每个成员的 memberId、name、role、status、activeSessionIds、sessionId、revision、readyToRest；无活动会话的成员 readyToRest 为 null 且 readyStatusAvailable=false。用返回的 sessionId 与修订号调用 dmt_rest_set / dmt_rest_clear。不修改成员、任务或归档。',
    parameters: Object.freeze({ type: 'object', properties: {}, additionalProperties: false }),
  }),
  [SET_TOOL]: Object.freeze({
    description: '仅受管团队当前 leader 可用。把指定活动成员标记为 ready-to-rest（准备休息）。需先用 dmt_rest_list 取得 memberId、该成员活动 sessionId、expectedRosterRevision、expectedLeaderEpoch；服务端校验当前 leader 授权、团队、成员会话与修订号。重复标记已休息成员为幂等成功 changed:false。仅设置标记，不直接归档或解绑；既有约束在成员下一回合开始时归档其会话上下文并清除标记。成功返回更新后的 readyToRest、changed、memberRevision 与修订号；冲突返回 roster_revision_conflict / leader_epoch_conflict / member_session_mismatch 等。',
    parameters: WRITE_PARAMETERS,
  }),
  [CLEAR_TOOL]: Object.freeze({
    description: '仅受管团队当前 leader 可用。取消指定活动成员的 ready-to-rest（恢复可工作）。需当前 memberId、活动 sessionId、expectedRosterRevision、expectedLeaderEpoch；服务端校验当前 leader 授权、团队、成员会话与修订号。对未处于准备休息的成员为幂等成功 changed:false。只清除标记，不归档、不解绑。',
    parameters: WRITE_PARAMETERS,
  }),
});

export function createLeaderRestToolDefinitions({ executeTool, register = undefined } = {}) {
  const definitions = LEADER_REST_TOOL_NAMES.map((name) => ({
    name,
    description: DEFINITIONS[name].description,
    parameters: DEFINITIONS[name].parameters,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args, exec) {
      return executeTool(name, args ?? {}, exec);
    },
  }));
  if (typeof register === 'function') for (const definition of definitions) register(definition);
  return definitions;
}
