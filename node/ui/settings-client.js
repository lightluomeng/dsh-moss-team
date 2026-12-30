import { UiError, uiError } from './errors.js';

const TEAM_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function validTeamId(value) { return typeof value === 'string' && TEAM_RE.test(value) && value !== '.' && value !== '..' && !value.startsWith('.') && !value.endsWith('.') && !value.includes('..'); }

export function createBrowserSettingsClient({ teamId, fetchImpl = globalThis.fetch, basePath = '/moss-team/client/settings', timeoutMs = 15000 } = {}) {
  if (!validTeamId(teamId)) throw uiError('invalid_team', '团队标识非法', { retryable: false });
  if (typeof fetchImpl !== 'function') throw uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true });
  const root = String(basePath).replace(/\/+$/, '');
  const request = async (route, { method = 'GET', body = undefined, signal = undefined } = {}) => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1, timeoutMs));
    const onAbort = () => controller.abort();
    if (signal?.aborted) controller.abort(); else signal?.addEventListener?.('abort', onAbort, { once: true });
    let response;
    let payload = null;
    try {
      response = await fetchImpl(root + route + '?teamId=' + encodeURIComponent(teamId), {
        method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
      });
      const text = await response.text();
      try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
    } catch (error) {
      if (signal?.aborted) throw uiError('cancelled', '请求已取消', { retryable: true });
      if (timedOut) throw uiError('timeout', '设置请求超时', { retryable: true });
      throw uiError('network_error', '无法连接本地设置服务', { retryable: true });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
    if (!response.ok) {
      const serverError = payload && typeof payload === 'object' && payload.error && typeof payload.error === 'object' ? payload.error : {};
      const code = typeof serverError.code === 'string' && serverError.code ? serverError.code : 'request_failed';
      throw uiError(code, typeof serverError.message === 'string' && serverError.message ? serverError.message : '设置请求失败', { retryable: typeof serverError.retryable === 'boolean' ? serverError.retryable : response.status >= 500, status: response.status });
    }
    return payload;
  };
  return {
    async getLeaderMode({ signal = undefined } = {}) { return request('/leader-mode', { signal }); },
    async setLeaderMode({ mode, expectedLeaderEpoch, commandId, heroToolBlacklist = undefined, signal = undefined } = {}) {
      const body = { mode, expectedLeaderEpoch, commandId };
      if (Array.isArray(heroToolBlacklist)) body.heroToolBlacklist = heroToolBlacklist;
      return request('/leader-mode', { method: 'POST', body, signal });
    }
  };
}
