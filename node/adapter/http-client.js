const DEFAULT_TIMEOUT_MS = 1000;
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;
export const CONSTRAINT_SUPPLY_MAX_DOCUMENT_BYTES = 1_500_000;
export const CONSTRAINT_SUPPLY_MAX_RESPONSE_BYTES = 4_000_000;

function perfTarget(path) {
  const raw = String(path).split('?')[0];
  if (raw === '/v1/hooks/batch') return { module: 'debug-hook', op: 'batch' };
  if (raw.startsWith('/v1/hooks/')) return { module: 'debug-hook', op: raw.slice('/v1/hooks/'.length).split('/')[0] || 'hook' };
  if (raw.startsWith('/v1/teams/')) {
    const parts = raw.split('/');
    if (parts[4] === 'tools' && parts[5]) return { module: 'tool-http', op: parts[5], toolName: parts[5] };
    if (parts[4] === 'owner-tools' && parts[5]) return { module: 'tool-http', op: parts[5], toolName: parts[5] };
  }
  if (raw.startsWith('/v1/tools/')) return { module: 'tool-http', op: raw.slice('/v1/tools/'.length).split('/')[0] || 'tool', toolName: raw.slice('/v1/tools/'.length).split('/')[0] || 'tool' };
  return { module: 'http', op: 'request' };
}

export class MossTransportError extends Error {
  constructor(code, message, { cause = undefined, retryable = true } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'MossTransportError';
    this.code = code;
    this.retryable = retryable;
  }
}

export class MossHttpError extends Error {
  constructor(status, body, headers) {
    const code = body?.error?.code || `http_${status}`;
    super(body?.error?.message || `HTTP ${status}`);
    this.name = 'MossHttpError';
    this.status = status;
    this.body = body;
    this.headers = headers;
    this.code = code;
    this.retryable = Boolean(body?.error?.retryable) || status >= 500 || status === 429;
    const retryAfter = headers?.get?.('retry-after');
    this.retryAfterMs = Number.isFinite(body?.error?.retryAfterMs)
      ? body.error.retryAfterMs
      : (retryAfter && Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : null);
  }
}

export class MossHttpClient {
  constructor({ baseUrl, adapterToken = '', fetchImpl = globalThis.fetch, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES, perf = null } = {}) {
    if (!baseUrl) throw new Error('baseUrl required');
    if (typeof fetchImpl !== 'function') throw new Error('fetch implementation required');
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.adapterToken = adapterToken;
    this.fetchImpl = fetchImpl;
    this.maxResponseBytes = maxResponseBytes;
    this.perf = perf && perf.enabled === true ? perf : null;
  }

  async requestJson(path, { method = 'GET', body = undefined, token = this.adapterToken, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS, signal = undefined, maxResponseBytes = this.maxResponseBytes } = {}) {
    const perf = this.perf;
    const perfStarted = perf ? performance.now() : 0;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1, timeoutMs));
    const onAbort = () => controller.abort(signal.reason);
    if (signal) {
      if (signal.aborted) { clearTimeout(timer); throw new MossTransportError('cancelled', '请求已取消', { retryable: false }); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const requestHeaders = { accept: 'application/json', ...headers };
      if (token) requestHeaders.authorization = `Bearer ${token}`;
      if (body !== undefined) requestHeaders['content-type'] = 'application/json; charset=utf-8';
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
      });
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > maxResponseBytes) {
        throw new MossTransportError('response_too_large', '服务响应超过大小限制', { retryable: false });
      }
      let parsed = null;
      if (text.length > 0) {
        try { parsed = JSON.parse(text); } catch { parsed = null; }
      }
      if (perf) { const t = perfTarget(path); perf.record(t.module, t.op, response.status >= 500 ? 'server-error' : response.status >= 400 ? 'client-error' : 'ok', performance.now() - perfStarted, { errors: response.status >= 400 ? 1 : 0, bytes: Buffer.byteLength(text, 'utf8'), rows: response.status >= 400 ? 0 : 1, toolName: t.toolName }); }
      return { status: response.status, headers: response.headers, body: parsed, text };
    } catch (error) {
      if (perf) { const t = perfTarget(path); const outcome = timedOut ? 'timeout' : signal?.aborted ? 'cancelled' : error instanceof MossTransportError ? error.code : 'network'; perf.record(t.module, t.op, outcome, performance.now() - perfStarted, { errors: timedOut ? 0 : 1, timeout: timedOut ? 1 : 0, toolName: t.toolName }); }
      if (error instanceof MossTransportError) throw error;
      if (timedOut) throw new MossTransportError('timeout', '请求授权服务超时', { cause: error, retryable: true });
      if (signal?.aborted) throw new MossTransportError('cancelled', '请求已取消', { cause: error, retryable: false });
      throw new MossTransportError('network', '无法连接授权服务', { cause: error, retryable: true });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async bootstrap({ adapterInstanceId, bindings, timeoutMs = 1000, signal } = {}) {
    const result = await this.requestJson('/v1/bootstrap', {
      method: 'POST', body: { adapterInstanceId, bindings }, timeoutMs, signal,
    });
    if (result.status !== 200 || !result.body || typeof result.body !== 'object') throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async info({ timeoutMs = 1000, signal } = {}) {
    const result = await this.requestJson('/v1/info', { timeoutMs, signal });
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async decideHook(envelope, { timeoutMs = 1000, signal } = {}) {
    const result = await this.requestJson(`/v1/hooks/${envelope.hookName}`, {
      method: 'POST', body: envelope, timeoutMs, signal,
    });
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async observeHook(envelope, { timeoutMs = 1000, signal } = {}) {
    return this.decideHook(envelope, { timeoutMs, signal });
  }

  async postBatch(items, { timeoutMs = 1000, signal } = {}) {
    const result = await this.requestJson('/v1/hooks/batch', {
      method: 'POST', body: { items }, timeoutMs, signal,
    });
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async callTool({ sessionId, teamId = undefined, toolName, arguments: args = {}, sessionToken = undefined, commandId = undefined, timeoutMs = 5000, signal = undefined } = {}) {
    const path = teamId
      ? `/v1/teams/${encodeURIComponent(teamId)}/tools/${encodeURIComponent(toolName)}`
      : `/v1/tools/${encodeURIComponent(toolName)}`;
    const headers = {};
    let token = sessionToken;
    if (!token) { token = this.adapterToken; headers['x-moss-session-id'] = sessionId; }
    const body = { arguments: args };
    if (commandId !== undefined) body.commandId = commandId;
    const result = await this.requestJson(path, { method: 'POST', body, token, headers, timeoutMs, signal });
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async listPendingDeliveries({ teamId, limit = 50, includeFailed = false, timeoutMs = 5000, signal = undefined } = {}) {
    const result = await this.requestJson(`/v1/teams/${encodeURIComponent(teamId)}/pending-deliveries?limit=${encodeURIComponent(limit)}${includeFailed ? '&includeFailed=1' : ''}`, { timeoutMs, signal });
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async getPendingRequest({ teamId, requestId, timeoutMs = 5000, signal = undefined } = {}) {
    const result = await this.requestJson(`/v1/teams/${encodeURIComponent(teamId)}/pending-deliveries/${encodeURIComponent(requestId)}`, { timeoutMs, signal });
    if (result.status === 404) return null;
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async claimPendingDelivery({ teamId, requestId, deliveryId, attempt, timeoutMs = 5000, signal = undefined } = {}) {
    const result = await this.requestJson(`/v1/teams/${encodeURIComponent(teamId)}/pending-deliveries/${encodeURIComponent(requestId)}/claim`, {
      method: 'POST', body: { deliveryId, attempt }, timeoutMs, signal,
    });
    if (result.status === 404) return null;
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async recordDeliveryOutcome({ teamId, requestId, deliveryId, attempt, status, errorCode = undefined, error = undefined, providerMessageId = undefined, timeoutMs = 5000, signal = undefined } = {}) {
    const body = { deliveryId, attempt, status };
    if (errorCode !== undefined) body.errorCode = errorCode;
    if (error !== undefined) body.error = error;
    if (providerMessageId !== undefined) body.providerMessageId = providerMessageId;
    const result = await this.requestJson(`/v1/teams/${encodeURIComponent(teamId)}/pending-deliveries/${encodeURIComponent(requestId)}/outcome`, {
      method: 'POST', body, timeoutMs, signal,
    });
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async authorityStatus(sessionId, { timeoutMs = 1500, signal = undefined } = {}) {
    const result = await this.requestJson(`/v1/session/${encodeURIComponent(sessionId)}/authority`, { timeoutMs, signal });
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async constraintSupply(sessionId, { timeoutMs = 1500, signal = undefined, maxResponseBytes = CONSTRAINT_SUPPLY_MAX_RESPONSE_BYTES } = {}) {
    const result = await this.requestJson(`/v1/session/${encodeURIComponent(sessionId)}/constraint-supply`, { timeoutMs, signal, maxResponseBytes });
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async listOutboxPendingDeliveries({ teamId, timeoutMs = 5000, signal = undefined } = {}) {
    const result = await this.requestJson(`/v1/teams/${encodeURIComponent(teamId)}/outbox/pending-deliveries`, { timeoutMs, signal });
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }

  async requeueOutboxDeadLetter({ teamId, batchId, timeoutMs = 5000, signal = undefined } = {}) {
    const result = await this.requestJson(`/v1/teams/${encodeURIComponent(teamId)}/outbox/dead-letter/${encodeURIComponent(batchId)}/requeue`, { method: 'POST', body: {}, timeoutMs, signal });
    if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
    return result.body;
  }
}
