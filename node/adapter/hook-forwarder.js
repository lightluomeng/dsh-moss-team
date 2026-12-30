import { PROTOCOL_VERSION, hookShortName } from './constants.js';
import { FailClosedError } from './errors.js';
import { MossHttpError, MossTransportError } from './http-client.js';

const RETRYABLE_CODES = new Set(['authority_unreachable', 'authority_timeout', 'authority_unavailable']);
const KNOWN_OUTCOMES = new Set(['continue', 'deny', 'prompt', 'warn', 'error']);
const KNOWN_CODES = new Set([
  'authority_unreachable', 'authority_timeout', 'authority_unavailable', 'authority_unknown', 'authority_stale',
  'health_not_ready', 'hook_protocol_unsupported', 'unsupported_hook', 'unsupported_hook_version',
]);
const VALID_ACTION_KINDS = new Set(['injectContext', 'emitAuditFinding', 'requestApproval', 'none', 'moss.context.replaceToolResult', 'moss.context.pruneToolResults']);
const PRUNE_TEMPLATES = new Set(['moss.pruned.tool-result.v1']);
export const DEFAULT_HOOK_BUDGET_MS = 5000;
export const DEFAULT_HOOK_ATTEMPT_TIMEOUT_MS = 3000;
export const DEFAULT_HOOK_MAX_ATTEMPTS = 2;
export const DEFAULT_HOOK_MIN_RETRY_REMAINING_MS = 150;
export const DEFAULT_HOOK_OBSERVATION_TIMEOUT_MS = 500;
export const DEFAULT_HOOK_RETRY_BASE_MS = 20;
export const DEFAULT_HOOK_RETRY_MAX_MS = 200;
export const MAX_HOOK_TIMEOUT_MS = 60000;
export const MAX_HOOK_ATTEMPTS = 4;

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 && value <= MAX_HOOK_TIMEOUT_MS ? value : fallback;
}

function validPruneAction(action) {
  if (action.kind === 'moss.context.replaceToolResult') {
    return Array.isArray(action.refs) && action.refs.length > 0 && action.refs.every((r) => typeof r === 'string' && r.length > 0 && r.length <= 160) && PRUNE_TEMPLATES.has(action.template) && action.version === 1 && typeof action.decisionId === 'string' && /^prune-[a-f0-9]{24}$/.test(action.decisionId) && typeof action.required === 'boolean';
  }
  if (action.kind === 'moss.context.pruneToolResults') {
    return Array.isArray(action.refs) && action.refs.length > 0 && action.refs.every((r) => typeof r === 'string' && r.length > 0 && r.length <= 160) && typeof action.decisionId === 'string' && /^prune-[a-f0-9]{24}$/.test(action.decisionId) && Number.isInteger(action.policyRevision) && Number.isInteger(action.pruned) && Number.isInteger(action.kept);
  }
  return true;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normaliseBinding(binding) {
  if (binding && binding.managed === false) return { managed: false };
  if (!binding || binding.managed !== true) {
    throw new FailClosedError('authority_unknown', '受管会话缺少可信绑定，操作未执行', { retryable: false, flags: ['binding_missing'] });
  }
  if (typeof binding.teamId !== 'string' || !binding.teamId || !['leader', 'member', 'reviewer'].includes(binding.role)) {
    throw new FailClosedError('authority_unknown', '可信会话绑定不完整，操作未执行', { retryable: false, flags: ['binding_invalid'] });
  }
  const trustedTeamBinding = { teamId: binding.teamId, role: binding.role };
  if (typeof binding.memberId === 'string' && binding.memberId) trustedTeamBinding.memberId = binding.memberId;
  return { managed: true, trustedTeamBinding };
}

export class HookForwarder {
  constructor({
    client,
    adapterVersion = '0.1.0-s1b',
    nodeVersion = process.version,
    adapterInstanceId = 's1b-adapter',
    now = () => Date.now(),
    defaultBudgetMs = DEFAULT_HOOK_BUDGET_MS,
    attemptTimeoutMs = DEFAULT_HOOK_ATTEMPT_TIMEOUT_MS,
    maxAttempts = DEFAULT_HOOK_MAX_ATTEMPTS,
    minRetryRemainingMs = DEFAULT_HOOK_MIN_RETRY_REMAINING_MS,
    observationTimeoutMs = DEFAULT_HOOK_OBSERVATION_TIMEOUT_MS,
    retryBaseMs = DEFAULT_HOOK_RETRY_BASE_MS,
    retryMaxMs = DEFAULT_HOOK_RETRY_MAX_MS,
    random = Math.random,
    sleep = (ms, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new FailClosedError('cancelled', '请求已取消', { retryable: false })); return; }
      const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
      timer.unref?.();
      const onAbort = () => { clearTimeout(timer); reject(new FailClosedError('cancelled', '请求已取消', { retryable: false })); };
      signal?.addEventListener?.('abort', onAbort, { once: true });
    }),
  } = {}) {
    if (!client) throw new Error('client required');
    this.client = client;
    this.adapterVersion = adapterVersion;
    this.nodeVersion = nodeVersion;
    this.adapterInstanceId = adapterInstanceId;
    this.now = now;
    this.defaultBudgetMs = positiveInteger(defaultBudgetMs, DEFAULT_HOOK_BUDGET_MS);
    this.attemptTimeoutMs = positiveInteger(attemptTimeoutMs, DEFAULT_HOOK_ATTEMPT_TIMEOUT_MS);
    this.maxAttempts = Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= MAX_HOOK_ATTEMPTS ? maxAttempts : DEFAULT_HOOK_MAX_ATTEMPTS;
    this.minRetryRemainingMs = Number.isInteger(minRetryRemainingMs) && minRetryRemainingMs >= 0 && minRetryRemainingMs <= MAX_HOOK_TIMEOUT_MS ? minRetryRemainingMs : DEFAULT_HOOK_MIN_RETRY_REMAINING_MS;
    this.observationTimeoutMs = positiveInteger(observationTimeoutMs, DEFAULT_HOOK_OBSERVATION_TIMEOUT_MS);
    this.retryBaseMs = Number.isInteger(retryBaseMs) && retryBaseMs >= 0 && retryBaseMs <= MAX_HOOK_TIMEOUT_MS ? retryBaseMs : DEFAULT_HOOK_RETRY_BASE_MS;
    this.retryMaxMs = Number.isInteger(retryMaxMs) && retryMaxMs >= 0 && retryMaxMs <= MAX_HOOK_TIMEOUT_MS ? Math.max(retryMaxMs, this.retryBaseMs) : Math.max(DEFAULT_HOOK_RETRY_MAX_MS, this.retryBaseMs);
    this.random = typeof random === 'function' ? random : Math.random;
    this.sleep = sleep;
    this.stats = { attempts: 0, retries: 0, backoffMs: 0 };
    this._seq = new Map();
  }

  forgetSession(sessionId) {
    this._seq.delete(sessionId);
  }

  clearSessions() {
    this._seq.clear();
  }

  nextSeq(sessionId) {
    const next = (this._seq.get(sessionId) ?? 0) + 1;
    this._seq.set(sessionId, next);
    return next;
  }

  makeEnvelope({ hookName, sessionId, binding, toolCall = undefined, payload = undefined, requestId = undefined, idempotencyKey = undefined, occurredAtMs = undefined, seq = undefined }) {
    const trusted = normaliseBinding(binding);
    if (!trusted.managed) return { unmanaged: true };
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new FailClosedError('authority_unknown', '缺少可信会话身份，操作未执行', { retryable: false, flags: ['session_missing'] });
    }
    const rid = requestId || `moss-${hookName.replaceAll('/', '-')}-${cryptoRandomId()}`;
    const session = { sessionId, trustedTeamBinding: trusted.trustedTeamBinding };
    const envelope = {
      protocolVersion: PROTOCOL_VERSION,
      requestId: rid,
      hookName,
      hook: hookShortName(hookName),
      session,
      occurredAtMs: occurredAtMs ?? this.now(),
      seq: seq ?? this.nextSeq(sessionId),
    };
    if (toolCall !== undefined) envelope.toolCall = toolCall;
    if (idempotencyKey !== undefined) envelope.idempotencyKey = idempotencyKey;
    else envelope.idempotencyKey = rid;
    return envelope;
  }

  async forwardPreExecute({ sessionId, binding, toolCall, requestId = undefined, idempotencyKey = undefined, signal = undefined, budgetMs = this.defaultBudgetMs, attemptTimeoutMs = this.attemptTimeoutMs }) {
    if (!isObject(toolCall) || typeof toolCall.callId !== 'string' || typeof toolCall.toolName !== 'string' || !toolCall.toolName) {
      throw new FailClosedError('authority_unknown', '工具调用上下文不完整，操作未执行', { retryable: false, flags: ['tool_call_invalid'] });
    }
    const envelope = this.makeEnvelope({
      hookName: 'tools/pre-execute', sessionId, binding, requestId, idempotencyKey,
      toolCall: { callId: toolCall.callId, toolName: toolCall.toolName, args: isObject(toolCall.args) ? toolCall.args : {} },
    });
    if (envelope.unmanaged) return { kind: 'passthrough', outcome: 'passthrough' };
    const decision = await this._decideWithRetry(envelope, { signal, budgetMs, attemptTimeoutMs });
    this._assertFreshDecision(signal, decision.deadline);
    const response = decision.response;
    if (response.outcome === 'continue' || response.outcome === 'warn') {
      return { kind: 'allow', outcome: response.outcome, response, authority: response.authority ?? null };
    }
    if (response.outcome === 'deny') {
      if (response.source !== 'orleans-authority' || !Array.isArray(response.actions) || response.actions.length !== 0) {
        throw new FailClosedError('authority_unknown', '收到非法拒绝响应，操作未执行', { retryable: false, flags: ['invalid_deny'] });
      }
      return {
        kind: 'deny', outcome: 'deny',
        reason: String(response.reasonCode || response.messageCode || 'policy denied'),
        messageCode: response.messageCode || null,
        info: { name: 'MOSS_TEAM_POLICY', code: response.messageCode || response.reasonCode || 'policy_denied' },
        authority: response.authority ?? null,
        response,
      };
    }
    if (response.outcome === 'error') {
      throw failureFromErrorOutcome(response);
    }
    throw new FailClosedError('authority_unknown', '授权服务返回不可用于 pre-execute 的决策，操作未执行', { retryable: false, flags: ['prompt_not_allowed'] });
  }

  async forwardDecision(hookName, { sessionId, binding, toolCall = undefined, payload = undefined, requestId = undefined, idempotencyKey = undefined, signal = undefined, budgetMs = this.defaultBudgetMs, attemptTimeoutMs = this.attemptTimeoutMs }) {
    const envelope = this.makeEnvelope({ hookName, sessionId, binding, toolCall, payload, requestId, idempotencyKey });
    if (envelope.unmanaged) return { kind: 'passthrough', outcome: 'passthrough' };
    const decision = await this._decideWithRetry(envelope, { signal, budgetMs, attemptTimeoutMs });
    this._assertFreshDecision(signal, decision.deadline);
    const { response } = decision;
    if (response.outcome === 'error') throw failureFromErrorOutcome(response);
    if (response.outcome === 'deny') {
      return { kind: 'deny', reason: String(response.reasonCode || response.messageCode || 'policy denied'), response };
    }
    if (response.outcome === 'prompt') return { kind: 'prompt', response };
    if (response.outcome === 'continue' || response.outcome === 'warn') return { kind: 'continue', outcome: response.outcome, response };
    throw new FailClosedError('authority_unknown', '授权服务返回未知决策', { retryable: false });
  }

  async forwardObservation(hookName, { sessionId, binding, payload = undefined, toolCall = undefined, eventId = undefined, occurredAtMs = undefined, seq = undefined, signal = undefined, timeoutMs = this.observationTimeoutMs }) {
    const buildEnvelope = (seqOverride = undefined) => this.makeEnvelope({
      hookName, sessionId, binding, payload, toolCall,
      requestId: eventId, idempotencyKey: eventId, occurredAtMs, seq: seqOverride ?? seq,
    });
    let envelope = buildEnvelope();
    if (envelope.unmanaged) return { kind: 'passthrough' };
    try {
      const response = await this.client.observeHook(envelope, { timeoutMs, signal });
      return { kind: 'ack', response, envelope };
    } catch (error) {
      if (error instanceof MossHttpError && error.status === 409 && error.body?.error?.code === 'idempotency_conflict') {
        const bumped = Math.max(Date.now(), (this._seq.get(sessionId) ?? 0) + 1);
        this._seq.set(sessionId, bumped);
        envelope = buildEnvelope(bumped);
        try {
          const response = await this.client.observeHook(envelope, { timeoutMs, signal });
          return { kind: 'ack', response, envelope };
        } catch (retryError) {
          error = retryError;
        }
      }
      const failure = classifyTransportOrHttp(error);
      const spoolable = failure.code === 'authority_unreachable' || failure.code === 'authority_timeout' ||
        (failure.code === 'authority_unavailable' && (failure.retryable === true || (failure.flags ?? []).some(f => f === 'http_401' || f === 'http_403')));
      return { kind: spoolable ? 'retry' : 'rejected', envelope, error: failure };
    }
  }

  async _decideWithRetry(envelope, { signal, budgetMs, attemptTimeoutMs }) {
    const start = this.now();
    const deadline = start + positiveInteger(budgetMs, this.defaultBudgetMs);
    const perAttemptCap = positiveInteger(attemptTimeoutMs, this.attemptTimeoutMs);
    let attempt = 0;
    let lastFailure = null;
    while (attempt < this.maxAttempts) {
      if (signal?.aborted) throw new FailClosedError('cancelled', '请求已取消', { retryable: false });
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      attempt += 1;
      this.stats.attempts += 1;
      try {
        const response = await this.client.decideHook(envelope, { timeoutMs: Math.max(1, Math.min(remaining, perAttemptCap)), signal });
        if (signal?.aborted) throw new FailClosedError('cancelled', '请求已取消，操作未执行', { retryable: false });
        if (this.now() >= deadline) throw new FailClosedError('authority_timeout', '授权服务响应超时，操作未执行', { retryable: true });
        const validated = this._validateResponse(response, envelope.requestId);
        if (validated.outcome === 'error') {
          const failure = failureFromErrorOutcome(validated);
          lastFailure = failure;
          if (failure.retryable && attempt < this.maxAttempts && this._remaining(deadline, start) >= this.minRetryRemainingMs) {
            if (!(await this._waitBeforeRetry(attempt, deadline, signal))) throw failure;
            continue;
          }
          throw failure;
        }
        return { response: validated, attempts: attempt, deadline };
      } catch (error) {
        if (error instanceof FailClosedError) {
          if (error.retryable && error.code !== 'authority_unknown' && attempt < this.maxAttempts && this._remaining(deadline, start) >= this.minRetryRemainingMs) {
            lastFailure = error;
            if (!(await this._waitBeforeRetry(attempt, deadline, signal))) throw error;
            continue;
          }
          throw error;
        }
        const failure = classifyTransportOrHttp(error);
        lastFailure = failure;
        const retryable = failure.retryable && RETRYABLE_CODES.has(failure.code);
        if (retryable && attempt < this.maxAttempts && this._remaining(deadline, start) >= this.minRetryRemainingMs) {
          if (!(await this._waitBeforeRetry(attempt, deadline, signal))) throw failure;
          continue;
        }
        throw failure;
      }
    }
    throw lastFailure ?? new FailClosedError('authority_timeout', '授权服务响应超时，操作未执行', { retryable: true });
  }

  _remaining(deadline, start) {
    return deadline - this.now();
  }

  async _waitBeforeRetry(attempt, deadline, signal) {
    if (signal?.aborted) throw new FailClosedError('cancelled', '请求已取消', { retryable: false });
    const expos = Math.max(0, attempt - 1);
    const jitter = 0.5 + Math.max(0, Math.min(1, Number(this.random()) || 0)) * 0.5;
    const budget = Math.max(0, deadline - this.now() - this.minRetryRemainingMs);
    const delay = Math.floor(Math.min(this.retryMaxMs, this.retryBaseMs * (2 ** Math.min(8, expos))) * jitter);
    const waitMs = Math.max(0, Math.min(delay, budget));
    if (waitMs > 0) await this.sleep(waitMs, signal);
    if (signal?.aborted) throw new FailClosedError('cancelled', '请求已取消', { retryable: false });
    if (this.now() >= deadline || this._remaining(deadline) < this.minRetryRemainingMs) return false;
    this.stats.retries += 1;
    this.stats.backoffMs += waitMs;
    return true;
  }

  _assertFreshDecision(signal, deadline) {
    if (signal?.aborted) throw new FailClosedError('cancelled', '请求已取消，操作未执行', { retryable: false });
    if (this.now() >= deadline) throw new FailClosedError('authority_timeout', '授权服务响应超时，操作未执行', { retryable: true });
  }

  _validateResponse(body, expectedRequestId) {
    if (!isObject(body)) throw new FailClosedError('authority_unknown', '授权服务响应格式非法，操作未执行', { retryable: false });
    if (body.protocolVersion !== PROTOCOL_VERSION) throw new FailClosedError('hook_protocol_unsupported', '授权服务协议版本不匹配，操作未执行', { retryable: false });
    if (body.requestId !== expectedRequestId) throw new FailClosedError('authority_unknown', '授权服务响应关联错误，操作未执行', { retryable: false });
    if (!KNOWN_OUTCOMES.has(body.outcome)) throw new FailClosedError('authority_unknown', '授权服务返回未知 outcome，操作未执行', { retryable: false });
    if (!Array.isArray(body.actions) || !Array.isArray(body.effects) || !isObject(body.extensions)) {
      throw new FailClosedError('authority_unknown', '授权服务响应结构不完整，操作未执行', { retryable: false });
    }
    for (const key of Object.keys(body.extensions)) {
      if (!/^x-[a-z0-9-]+$/.test(key)) throw new FailClosedError('authority_unknown', '授权响应包含非法扩展键，操作未执行', { retryable: false, flags: ['invalid_extension'] });
    }
    if (body.outcome === 'deny' && (body.source !== 'orleans-authority' || body.actions.length !== 0)) {
      throw new FailClosedError('authority_unknown', '拒绝响应不符合权威约束，操作未执行', { retryable: false });
    }
    if (body.outcome !== 'deny' && body.outcome !== 'error' && body.source !== 'orleans-authority') {
      throw new FailClosedError('authority_unknown', '非权威来源不能放行或注入，操作未执行', { retryable: false });
    }
    for (const action of body.actions) {
      if (!isObject(action) || !VALID_ACTION_KINDS.has(action.kind)) {
        throw new FailClosedError('authority_unknown', '授权响应包含未知动作，操作未执行', { retryable: false, flags: ['unknown_action'] });
      }
      if (action.kind.startsWith('moss.context.') && !validPruneAction(action)) {
        throw new FailClosedError('authority_unknown', '剪裁动作结构非法，未执行裁剪', { retryable: false, flags: ['invalid_prune_action'] });
      }
    }
    return body;
  }
}

function cryptoRandomId() {
  return globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function failureFromErrorOutcome(response) {
  const err = isObject(response.error) ? response.error : null;
  const rawCode = typeof err?.code === 'string' ? err.code : 'authority_unknown';
  const code = KNOWN_CODES.has(rawCode) ? rawCode : 'authority_unknown';
  return new FailClosedError(code, typeof response.message === 'string' && response.message ? response.message : '授权服务返回错误，操作未执行', {
    retryable: Boolean(err?.retryable),
    flags: Array.isArray(err?.flags) ? err.flags : (KNOWN_CODES.has(rawCode) ? [] : [rawCode]),
    source: response.source === 'orleans-authority' ? 'orleans-authority' : 'fail-closed',
  });
}

function classifyTransportOrHttp(error) {
  if (error instanceof FailClosedError) return error;
  if (error instanceof MossTransportError) {
    if (error.code === 'timeout') return new FailClosedError('authority_timeout', '授权服务超时，操作未执行，请稍后重试', { retryable: true, cause: error });
    if (error.code === 'cancelled') return new FailClosedError('cancelled', '请求已取消', { retryable: false, cause: error });
    return new FailClosedError('authority_unreachable', 'Orleans 授权服务不可达，操作未执行，请稍后重试', { retryable: true, cause: error });
  }
  if (error instanceof MossHttpError) {
    if (error.status === 401 || error.status === 403) {
      return new FailClosedError('authority_unavailable', '授权服务拒绝了适配器身份，操作未执行', { retryable: false, flags: [`http_${error.status}`], cause: error });
    }
    if (error.status === 429 || error.status === 408 || error.status === 502 || error.status === 503 || error.status === 504 || error.status >= 500) {
      const serverCode = error.body?.error?.code;
      const code = serverCode === 'health_not_ready' ? 'health_not_ready' : 'authority_unavailable';
      return new FailClosedError(code, serverCode === 'health_not_ready' ? 'Orleans 尚未就绪，操作未执行，请稍后重试' : 'Orleans 授权服务暂不可用，操作未执行，请稍后重试', {
        retryable: true, flags: serverCode ? [serverCode] : [`http_${error.status}`], cause: error,
      });
    }
    return new FailClosedError('authority_unavailable', '授权服务拒绝了请求，操作未执行', { retryable: false, flags: [`http_${error.status}`, String(error.code || '')].filter(Boolean), cause: error });
  }
  return new FailClosedError('authority_unknown', '授权服务返回无法识别的响应，操作未执行', { retryable: false, cause: error });
}
