import { MossHttpClient, MossHttpError, MossTransportError } from './http-client.js';

function jsonError(status, code, message, retryable = false, extra = {}) {
  return { status, body: { error: { code, message, retryable, ...extra } } };
}

export function createBffEventsClient({ client, token = undefined, defaultTimeoutMs = 10000 } = {}) {
  if (!client || typeof client.requestJson !== 'function') throw new Error('MossHttpClient required');
  const authToken = token ?? client.adapterToken;
  const query = (params) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      search.set(key, String(value));
    }
    const text = search.toString();
    return text ? `?${text}` : '';
  };
  return {
    async longPoll({ teamId, sinceRev = undefined, incarnation = undefined, waitMs = 25000, limit = 64, signal = undefined, timeoutMs = undefined } = {}) {
      if (typeof teamId !== 'string' || !teamId) throw new Error('teamId required');
      const effectiveTimeout = timeoutMs ?? Math.max(defaultTimeoutMs, Number(waitMs || 0) + 5000);
      const result = await client.requestJson(`/v1/teams/${encodeURIComponent(teamId)}/events/long-poll${query({ sinceRev, incarnation, waitMs, limit })}`, {
        method: 'GET', token: authToken, signal, timeoutMs: effectiveTimeout,
      });
      if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
      return result.body;
    },
    async snapshot({ teamId, incarnation = undefined, sinceRev = undefined, cursor = undefined, signal = undefined, timeoutMs = defaultTimeoutMs } = {}) {
      if (typeof teamId !== 'string' || !teamId) throw new Error('teamId required');
      const result = await client.requestJson(`/v1/teams/${encodeURIComponent(teamId)}/events/snapshot${query({ incarnation, sinceRev, cursor })}`, {
        method: 'GET', token: authToken, signal, timeoutMs,
      });
      if (result.status !== 200) throw new MossHttpError(result.status, result.body, result.headers);
      return result.body;
    },
  };
}

export function createBffEventsPlugin(config = {}) {
  let state = null;
  const plugin = {
    name: 'moss-team-c1-bff-events',
    inject: ['webServer', 'connection', 'connection.authentication'],
    async apply(ctx) {
      const webServer = ctx?.webServer ?? ctx?.get?.('webServer');
      const connection = ctx?.connection ?? ctx?.get?.('connection');
      const baseUrl = config.baseUrl ?? process.env.MOSS_TEAM_URL ?? 'http://127.0.0.1:39410';
      const adapterToken = config.adapterToken ?? process.env.MOSS_TEAM_ADAPTER_TOKEN ?? '';
      const client = config.client ?? new MossHttpClient({ baseUrl, adapterToken, fetchImpl: config.fetchImpl });
      const token = config.panelToken ?? config.adminToken ?? config.adapterToken ?? client.adapterToken ?? '';
      const events = createBffEventsClient({ client, token, defaultTimeoutMs: config.timeoutMs ?? 10000 });
      const routeDisposers = [];
      const warn = (code, detail) => { try { config.onWarning?.({ code, detail }); } catch { /* diagnostics only */ } };
      const admitOwner = async (req) => {
        if (!connection || typeof connection.admit !== 'function') return false;
        try {
          const admission = await connection.admit({
            headers: req?.headers ?? {}, method: req?.method, url: req?.url, signal: req?.signal, socket: req?.socket,
          });
          return Boolean(admission && admission.peer && admission.peer.signal?.aborted !== true && admission.peer.principal?.kind === 'owner');
        } catch {
          return false;
        }
      };
      const register = (routePath, handler) => {
        try {
          const dispose = webServer.register({
            kind: 'exact', path: routePath, auth: 'anonymous',
            handler: async (req, res) => {
              if (!(await admitOwner(req))) {
                res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
                res.end('forbidden');
                return;
              }
              try { await handler(req, res); }
              catch (error) {
                warn('bff_events_proxy_failed', error?.message || String(error));
                if (res?.writableEnded !== true) {
                  const failure = error instanceof MossHttpError
                    ? jsonError(error.status, error.body?.error?.code || error.code || 'events_error', error.body?.error?.message || 'events request failed', Boolean(error.body?.error?.retryable), error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {})
                    : error instanceof MossTransportError
                      ? (() => {
                          const retryable = error.retryable !== false;
                          const status = retryable ? 503 : (error.code === 'cancelled' ? 499 : 502);
                          return jsonError(status, error.code || 'events_unreachable', error.message || '事件流暂不可用', retryable);
                        })()
                      : jsonError(502, 'bff_proxy_failed', 'BFF 请求失败', true);
                  res.writeHead(failure.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                  res.end(JSON.stringify(failure.body));
                }
              }
            },
          });
          if (typeof dispose === 'function') routeDisposers.push(dispose);
        } catch (error) { warn('bff_events_register_failed', error?.message || String(error)); }
      };
      const handle = (kind) => async (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const teamId = url.searchParams.get('teamId') || '';
        if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(teamId)) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: { code: 'invalid_team', message: 'invalid teamId', retryable: false } }));
          return;
        }
        const controller = new AbortController();
        const abort = () => controller.abort();
        req?.on?.('aborted', abort);
        req?.on?.('close', abort);
        if (req?.signal?.aborted) abort();
        else req?.signal?.addEventListener?.('abort', abort, { once: true });
        const signal = controller.signal;
        try {
          let body;
          if (kind === 'long-poll') {
            const sinceRev = url.searchParams.has('sinceRev') ? url.searchParams.get('sinceRev') : undefined;
            const incarnation = url.searchParams.get('incarnation') || undefined;
            const waitMs = url.searchParams.has('waitMs') ? Number(url.searchParams.get('waitMs')) : undefined;
            const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
            if (waitMs !== undefined && (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30000)) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
              res.end(JSON.stringify({ error: { code: 'invalid_wait', message: 'waitMs must be 0..30000', retryable: false } }));
              return;
            }
            if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 256)) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
              res.end(JSON.stringify({ error: { code: 'invalid_limit', message: 'limit must be 1..256', retryable: false } }));
              return;
            }
            body = await events.longPoll({ teamId, sinceRev, incarnation, waitMs, limit, signal });
          } else {
            const incarnation = url.searchParams.get('incarnation') || undefined;
            const sinceRev = url.searchParams.has('sinceRev') ? url.searchParams.get('sinceRev') : undefined;
            const cursor = url.searchParams.get('cursor') || url.searchParams.get('snapshotCursor') || undefined;
            body = await events.snapshot({ teamId, incarnation, sinceRev, cursor, signal });
          }
          if (res?.writableEnded === true) return;
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify(body));
        } finally {
          req?.off?.('aborted', abort);
          req?.off?.('close', abort);
          req?.signal?.removeEventListener?.('abort', abort);
        }
      };
      register('/moss-team/client/events/long-poll', handle('long-poll'));
      register('/moss-team/client/events/snapshot', handle('snapshot'));
      const dispose = () => { for (const off of routeDisposers.splice(0)) { try { if (typeof off === 'function') off(); } catch { /* cleanup */ } } };
      if (typeof ctx?.effect === 'function') { try { ctx.effect(() => dispose, 'moss-team:c1-bff-events'); } catch { /* optional */ } }
      state = { client, events, dispose };
    },
    get state() { return state; },
  };
  return plugin;
}
