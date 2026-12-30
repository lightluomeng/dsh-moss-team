import { uiError, toUiError, isAbortError } from './errors.js';
import { isAllowedUiTool } from './actions.js';

const TEAM_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

function unwrapToolResult(value) {
  let current = value;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return current;
    if (current.ok === false) {
      const error = current.error && typeof current.error === 'object' ? current.error : {};
      throw uiError(
        typeof error.code === 'string' && error.code ? error.code : 'ui_error',
        undefined,
        { retryable: error.retryable === true, status: Number.isInteger(error.status) ? error.status : 0 }
      );
    }
    if (current.ok === true && Object.prototype.hasOwnProperty.call(current, 'result')) {
      current = current.result;
      continue;
    }
    if (current.ok === true && Object.prototype.hasOwnProperty.call(current, 'data')) {
      current = current.data;
      continue;
    }
    return current;
  }
  return current;
}

function parseErrorBody(body, status) {
  const error = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : {};
  let code = typeof error.code === 'string' && error.code ? error.code : '';
  if (!code) code = status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : status === 429 ? 'waiter_limit_exceeded' : status >= 500 ? 'network_error' : 'ui_error';
  const retryable = typeof error.retryable === 'boolean' ? error.retryable : status === 429 || status >= 500;
  const retryAfterMs = Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? Math.floor(error.retryAfterMs) : null;
  return uiError(code, undefined, { retryable, status, retryAfterMs });
}

export function createBrowserUiTransport({ teamId, fetchImpl = globalThis.fetch, basePath = '/moss-team/client', defaultTimeoutMs = 10000, waitGraceMs = 5000 } = {}) {
  if (typeof teamId !== 'string' || !TEAM_PATTERN.test(teamId)) throw uiError('invalid_params', '团队标识非法', { retryable: false });
  if (typeof fetchImpl !== 'function') throw uiError('invalid_params', '缺少 fetch', { retryable: false });
  const root = String(basePath).replace(/\/+$/, '');
  const eventsUrl = `${root}/events`;
  const toolsUrl = `${root}/tools`;
  const query = (params) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      search.set(key, String(value));
    }
    return search.toString();
  };
  const request = async (url, { method = 'GET', body = undefined, signal = undefined, timeoutMs = defaultTimeoutMs } = {}) => {
    if (signal?.aborted) throw uiError('cancelled', undefined, { retryable: false });
    const controller = new AbortController();
    let timedOut = false;
    const timeout = Math.max(1, Math.floor(timeoutMs));
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      const headers = { accept: 'application/json' };
      if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8';
      let response;
      try {
        response = await fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal
        });
      } catch (error) {
        if (timedOut) throw uiError('timeout', undefined, { retryable: true });
        if (signal?.aborted || isAbortError(error)) throw uiError('cancelled', undefined, { retryable: false });
        throw toUiError(error);
      }
      let text = '';
      try {
        text = await response.text();
      } catch (error) {
        if (timedOut) throw uiError('timeout', undefined, { retryable: true });
        if (signal?.aborted || isAbortError(error)) throw uiError('cancelled', undefined, { retryable: false });
        throw toUiError(error);
      }
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          throw uiError('invalid_response', undefined, { retryable: response.status >= 500, status: response.status });
        }
      }
      if (!response.ok) throw parseErrorBody(parsed, response.status);
      return parsed;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  };
  const events = {
    async snapshot({ incarnation = undefined, sinceRev = undefined, cursor = undefined, signal = undefined } = {}) {
      const qs = query({ teamId, incarnation, sinceRev, cursor });
      return request(`${eventsUrl}/snapshot?${qs}`, { signal });
    },
    async longPoll({ sinceRev, incarnation, waitMs = 25000, limit = 64, signal = undefined } = {}) {
      if (!incarnation) throw uiError('invalid_params', 'incarnation 不能为空', { retryable: false });
      if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30000) throw uiError('invalid_params', 'waitMs 非法', { retryable: false });
      if (!Number.isInteger(limit) || limit < 1 || limit > 256) throw uiError('invalid_params', 'limit 非法', { retryable: false });
      const qs = query({ teamId, sinceRev, incarnation, waitMs, limit });
      return request(`${eventsUrl}/long-poll?${qs}`, { signal, timeoutMs: Math.max(defaultTimeoutMs, waitMs + waitGraceMs) });
    }
  };
  const tools = {
    async call(toolName, args = {}, { signal = undefined, commandId = undefined, timeoutMs = 30000 } = {}) {
      if (!isAllowedUiTool(toolName)) throw uiError('invalid_action', '该工具不在界面允许范围内', { retryable: false });
      const normalizedArgs = { ...args };
      if (commandId) normalizedArgs.commandId = commandId;
      const envelope = commandId ? { arguments: normalizedArgs, commandId } : { arguments: normalizedArgs };
      const body = await request(`${toolsUrl}/${encodeURIComponent(toolName)}`, {
        method: 'POST',
        body: envelope,
        signal,
        timeoutMs
      });
      try {
        return unwrapToolResult(body);
      } catch (error) {
        throw toUiError(error);
      }
    }
  };
  return { teamId, events, tools };
}
