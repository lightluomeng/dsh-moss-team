import crypto from 'node:crypto';
import { normalizeDshModelCatalog } from './model-policy.js';

const TEAM_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const OWNER_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TOKEN_RE = /^[\x21-\x7e]{1,512}$/;
const UNSAFE_IDENTITY_KEYS = new Set([
  'teamid', 'owner', 'ownerid', 'ownersessionid', 'principal', 'actor', 'actorkind', 'actorsessionid', 'memberid', 'role', 'sessionid', 'userid',
]);
const BOOTSTRAP_KEYS = new Set(['toolVersion', 'arguments', 'commandId', 'requestId', 'correlationId', 'causationId', 'clientInfo']);
const TOOL_ENVELOPE_KEYS = new Set(['toolVersion', 'arguments', 'commandId', 'requestId', 'correlationId', 'causationId', 'clientInfo']);
const OWNER_TOOL_ALLOWLIST = new Set([
  'dmt_summary', 'dmt_list', 'dmt_detail', 'dmt_tree', 'dmt_events', 'dmt_content_read', 'dmt_discussion_read', 'dmt_archivable', 'dmt_board_maintain',
  'dmt_create', 'dmt_change', 'dmt_comment', 'dmt_block', 'dmt_unblock', 'dmt_start', 'dmt_progress', 'dmt_submit', 'dmt_complete',
  'dmt_accept', 'dmt_reopen', 'dmt_stage_to', 'dmt_arrange', 'dmt_move', 'dmt_remove', 'dmt_archive', 'dmt_purge', 'dmt_discussion_write',
]);

function validTeamId(value) {
  return TEAM_RE.test(value) && value !== '.' && value !== '..'
    && !value.startsWith('.') && !value.endsWith('.') && !value.includes('..');
}

const OPS_ROUTES = [
  { method: 'GET', re: /^\/health$/, host: () => '/health', query: [] },
  { method: 'GET', re: /^\/inventory$/, host: () => '/inventory', query: [] },
  { method: 'GET', re: /^\/recovery$/, host: () => '/recovery', query: [] },
  { method: 'GET', re: /^\/backups$/, host: () => '/backups', query: [] },
  { method: 'GET', re: /^\/exports$/, host: () => '/exports', query: [] },
  { method: 'POST', re: /^\/backups$/, host: () => '/backups', query: [], body: true },
  { method: 'POST', re: /^\/backups\/([^/]+)\/verify$/, host: m => `/backups/${m[1]}/verify`, query: [], body: true, id: 1 },
  { method: 'POST', re: /^\/restores\/preview$/, host: () => '/restores/preview', query: [], body: true },
  { method: 'POST', re: /^\/restores\/apply$/, host: () => '/restores/apply', query: [], body: true },
  { method: 'POST', re: /^\/exports$/, host: () => '/exports', query: [], body: true },
  { method: 'POST', re: /^\/cleanup$/, host: () => '/cleanup', query: [], body: true },
];

const settingsKeys = (keys) => new Set(keys);
const SETTINGS_ROUTES = [
  { method: 'GET', path: '/moss-team/client/settings/config', host: '/settings/config' },
  { method: 'POST', path: '/moss-team/client/settings/config', host: '/settings/config', body: true, keys: settingsKeys(['expectedRevision', 'commandId', 'patch', 'expectedLeaderEpoch']) },
  { method: 'GET', path: '/moss-team/client/settings/model-policy', host: '/settings/model-policy' },
  { method: 'POST', path: '/moss-team/client/settings/model-policy', host: '/settings/model-policy', body: true, keys: settingsKeys(['expectedRevision', 'commandId', 'policy', 'expectedLeaderEpoch']) },
  { method: 'POST', path: '/moss-team/client/settings/model-policy/catalog', host: '/settings/model-policy/catalog', body: true, keys: settingsKeys(['catalog', 'expectedLeaderEpoch']), normalizeCatalog: true },
  { method: 'GET', path: '/moss-team/client/settings/leader-mode', host: '/settings/leader-mode' },
  { method: 'POST', path: '/moss-team/client/settings/leader-mode', host: '/settings/leader-mode', body: true, keys: settingsKeys(['mode', 'expectedLeaderEpoch', 'commandId', 'heroToolBlacklist']) },
  { method: 'GET', path: '/moss-team/client/settings/commander', host: '/settings/commander' },
  { method: 'POST', path: '/moss-team/client/settings/commander', host: '/settings/commander', body: true, keys: settingsKeys(['enabled', 'whitelist', 'expectedLeaderEpoch', 'commandId']) },
  { method: 'GET', path: '/moss-team/client/settings/coop', host: '/settings/coop' },
  { method: 'POST', path: '/moss-team/client/settings/coop', host: '/settings/coop', body: true, keys: settingsKeys(['enabled', 'ttlMs', 'expectedLeaderEpoch', 'commandId']) },
  { method: 'GET', path: '/moss-team/client/settings/runtime', host: '/settings/runtime' },
  { method: 'GET', path: '/moss-team/client/settings/constraint-rules', host: '/settings/constraint-rules' },
  { method: 'POST', path: '/moss-team/client/settings/constraint-rules', host: '/settings/constraint-rules', body: true, keys: settingsKeys(['ruleId', 'enabled', 'expectedRevision', 'commandId', 'expectedLeaderEpoch']) },
  { method: 'GET', path: '/moss-team/client/settings/constraint-rules/prompt', host: '/settings/constraint-rules/prompt' },
  { method: 'POST', path: '/moss-team/client/settings/constraint-rules/prompt', host: '/settings/constraint-rules/prompt', body: true, keys: settingsKeys(['ruleId', 'promptText', 'expectedRevision', 'commandId', 'expectedLeaderEpoch']) },
];

const COLLAB_ROUTES = [
  { method: 'GET', path: '/moss-team/client/collaboration', host: '/collaboration' },
  { method: 'GET', path: '/moss-team/client/collaboration/members/ready-to-rest', host: '/members/ready-to-rest', query: ['memberId', 'sessionId'] },
  { method: 'POST', path: '/moss-team/client/collaboration/members/upsert', host: '/collaboration/members/upsert', body: true, keys: settingsKeys(['memberId', 'name', 'role', 'sessionId', 'expectedRosterRevision', 'expectedLeaderEpoch', 'commandId']) },
  { method: 'POST', path: '/moss-team/client/collaboration/members/role', host: '/collaboration/members/role', body: true, keys: settingsKeys(['memberId', 'role', 'expectedRosterRevision', 'expectedLeaderEpoch', 'commandId']) },
  { method: 'POST', path: '/moss-team/client/collaboration/members/session/bind', host: '/collaboration/members/session/bind', body: true, keys: settingsKeys(['memberId', 'sessionId', 'descriptor', 'expectedRosterRevision', 'expectedLeaderEpoch', 'commandId']) },
  { method: 'POST', path: '/moss-team/client/collaboration/members/session/unbind', host: '/collaboration/members/session/unbind', body: true, keys: settingsKeys(['memberId', 'sessionId', 'expectedRosterRevision', 'expectedLeaderEpoch', 'commandId']) },
  { method: 'POST', path: '/moss-team/client/collaboration/members/archive', host: '/collaboration/members/archive', body: true, keys: settingsKeys(['memberId', 'expectedRosterRevision', 'expectedLeaderEpoch', 'commandId']) },
  { method: 'POST', path: '/moss-team/client/collaboration/members/ready-to-rest', host: '/members/ready-to-rest', body: true, keys: settingsKeys(['memberId', 'sessionId', 'ready', 'expectedRosterRevision', 'expectedLeaderEpoch']) },
  { method: 'POST', path: '/moss-team/client/collaboration/roles/permissions', host: '/collaboration/roles/permissions', body: true, keys: settingsKeys(['role', 'permissions', 'expectedLeaderEpoch', 'commandId']) },
];

const AUDIT_ROUTES = [
  { method: 'GET', path: '/moss-team/client/audit/diagnostics', host: '/audit/diagnostics', query: [] },
  { method: 'GET', path: '/moss-team/client/audit/query', host: '/audit/query', query: ['kind', 'cursor', 'limit', 'ruleId', 'eventType', 'fromFeedSeq', 'toFeedSeq'] },
];

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const lower = name.toLowerCase();
  const raw = headers[lower] ?? headers[name] ?? headers[name.toUpperCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('owner bff baseUrl required');
  let url;
  try { url = new URL(value); } catch { throw new Error('owner bff baseUrl invalid'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('owner bff baseUrl invalid');
  if (url.pathname && url.pathname !== '/') throw new Error('owner bff baseUrl must not include path');
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname.toLowerCase())) throw new Error('owner bff baseUrl must be loopback');
  return url.origin;
}

function parseLoopbackHost(host) {
  if (typeof host !== 'string' || !host.trim()) return false;
  const value = host.trim().toLowerCase();
  let name = value;
  let port = '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return false;
    name = value.slice(0, end + 1);
    port = value.slice(end + 1);
    if (port && !/^:\d{1,5}$/.test(port)) return false;
  } else {
    const colon = value.lastIndexOf(':');
    if (colon >= 0) {
      if (value.indexOf(':') !== colon) return false;
      name = value.slice(0, colon);
      port = value.slice(colon);
      if (!/^:\d{1,5}$/.test(port)) return false;
    }
  }
  if (port) {
    const n = Number(port.slice(1));
    if (!Number.isInteger(n) || n < 1 || n > 65535) return false;
  }
  return ['localhost', '127.0.0.1', '[::1]'].includes(name);
}

export function csrfPolicy(req, allowedHosts = []) {
  const host = headerValue(req?.headers, 'host');
  const allowed = allowedHosts instanceof Set ? allowedHosts : new Set((Array.isArray(allowedHosts) ? allowedHosts : []).map(item => String(item).trim().toLowerCase()).filter(Boolean));
  if (!parseLoopbackHost(host) && !allowed.has(host.toLowerCase())) return { ok: false, status: 403, code: 'invalid_host' };
  const origin = headerValue(req?.headers, 'origin');
  if (origin) {
    let parsed;
    try { parsed = new URL(origin); } catch { return { ok: false, status: 403, code: 'invalid_origin' }; }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.host.toLowerCase() !== host.toLowerCase()) {
      return { ok: false, status: 403, code: 'invalid_origin' };
    }
  }
  const method = String(req?.method ?? '').toUpperCase();
  const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const site = headerValue(req?.headers, 'sec-fetch-site').toLowerCase();
  if (site && !['same-origin', 'none'].includes(site)) return { ok: false, status: 403, code: 'csrf_denied' };
  if (unsafe) {
    if (!origin) return { ok: false, status: 403, code: 'csrf_origin_required' };
    const contentType = headerValue(req?.headers, 'content-type').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') return { ok: false, status: 415, code: 'unsupported_media_type' };
  }
  return { ok: true };
}

function ownerSessionIdOf(admission) {
  const peer = admission?.peer;
  const principal = peer?.principal;
  if (!peer || peer.signal?.aborted === true || principal?.kind !== 'owner') return null;
  const candidates = [
    principal?.id, principal?.sessionId, principal?.userId, principal?.subject,
    peer.id, peer.sessionId, admission?.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && OWNER_SESSION_RE.test(candidate)) return candidate;
  }
  if (principal && typeof principal === 'object') {
    const extra = Object.keys(principal).filter(key => key !== 'kind').sort();
    if (extra.length > 0) return 'owner-' + sha256(JSON.stringify(principal)).slice(0, 32);
  }
  return null;
}

function validateToken(config) {
  const raw = config.ownerToken ?? process.env.MOSS_TEAM_OWNER_TOKEN ?? '';
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (!TOKEN_RE.test(token)) return { ok: false };
  const oldTokens = [config.panelToken, config.adminToken, config.adapterToken, config.client?.adapterToken]
    .filter(v => typeof v === 'string' && v.trim()).map(v => v.trim());
  if (oldTokens.some(old => old === token)) return { ok: false };
  return { ok: true, token };
}

function sendJsonError(res, status, code, message, retryable = false, extra = {}) {
  if (res?.writableEnded === true) return;
  if (res?.headersSent === true) {
    try { res.destroy?.(); } catch { /* cleanup */ }
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { code, message, retryable, ...extra } }));
}

function readBody(req, maxBytes) {
  if (req?.body !== undefined) {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body));
    return Promise.resolve(body.length > maxBytes ? { tooLarge: true } : { body });
  }
  if (typeof req?.[Symbol.asyncIterator] === 'function') {
    return (async () => {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) return { tooLarge: true };
        chunks.push(buf);
      }
      return { body: Buffer.concat(chunks) };
    })();
  }
  if (typeof req?.on === 'function') {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let done = false;
      const finish = value => { if (!done) { done = true; resolve(value); } };
      req.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) { finish({ tooLarge: true }); return; }
        chunks.push(buf);
      });
      req.on('end', () => finish({ body: Buffer.concat(chunks) }));
      req.on('error', reject);
      req.on('aborted', () => finish({ body: Buffer.concat(chunks) }));
    });
  }
  return Promise.resolve({ body: Buffer.alloc(0) });
}

function parseJsonObject(body) {
  if (!body || body.length === 0) return { ok: false };
  try {
    const text = body.toString('utf8');
    if (text.trim() === '') return { ok: false };
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
    return { ok: true, value };
  } catch { return { ok: false }; }
}

function hasIdentityOverride(value) {
  return Object.keys(value).some(key => UNSAFE_IDENTITY_KEYS.has(key.toLowerCase()));
}

function safeAttachmentId(segment) {
  return SAFE_ID_RE.test(segment) && !segment.includes('..') && !segment.endsWith('.');
}

function resolveAttachmentRoute(method, rawPath) {
  if (rawPath === '/moss-team/client/attachments') {
    if (method !== 'POST') return { error: 405 };
    return { hostPath: '/attachments', query: ['commandId', 'attachmentId', 'expectedVersion'], body: true };
  }
  if (rawPath === '/moss-team/client/attachments/tag-suggestions') {
    if (method !== 'GET') return { error: 405 };
    return { hostPath: '/attachments/tag-suggestions', query: ['q', 'limit'] };
  }
  const prefix = '/moss-team/client/attachments/';
  if (!rawPath.startsWith(prefix)) return { error: 404 };
  const rest = rawPath.slice(prefix.length);
  const tags = /^([^/]+)\/tags$/.exec(rest);
  if (tags) {
    if (method !== 'PATCH') return { error: 405 };
    if (!safeAttachmentId(tags[1])) return { error: 400 };
    return { hostPath: `/attachments/${tags[1]}/tags`, query: ['commandId'], body: true };
  }
  if (method === 'DELETE') {
    if (!safeAttachmentId(rest)) return { error: 400 };
    return { hostPath: `/attachments/${rest}`, query: ['commandId', 'expectedVersion'], body: true };
  }
  if (method !== 'GET') return { error: 405 };
  if (!safeAttachmentId(rest)) return { error: 400 };
  return { hostPath: `/attachments/${rest}`, query: [] };
}

function buildQuery(url, allowedKeys) {
  const search = new URLSearchParams();
  for (const key of allowedKeys) {
    for (const value of url.searchParams.getAll(key)) {
      if (value.length > 4096) return null;
      search.append(key, value);
    }
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

async function cancelResponseBody(response) {
  try { await response?.body?.cancel?.(); } catch { /* best effort */ }
}

async function pipeResponse(response, res, maxResponseBytes) {
  const contentType = response.headers?.get?.('content-type') || 'application/json; charset=utf-8';
  const headers = { 'content-type': contentType, 'cache-control': 'no-store' };
  const retryAfter = response.headers?.get?.('retry-after');
  if (retryAfter && /^\d+$/.test(retryAfter)) headers['retry-after'] = retryAfter;
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxResponseBytes) {
    await cancelResponseBody(response);
    sendJsonError(res, 502, 'upstream_response_too_large', 'upstream response too large', false);
    return;
  }
  res.writeHead(response.status, headers);
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxResponseBytes) {
      if (typeof res.destroy === 'function') res.destroy();
      else if (res.writableEnded !== true) res.end();
      return;
    }
    res.end(buf);
    return;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > maxResponseBytes) {
        try { await reader.cancel(); } catch { /* best effort */ }
        if (typeof res.destroy === 'function') res.destroy();
        else if (res.writableEnded !== true) res.end();
        return;
      }
      if (typeof res.write === 'function') res.write(buf);
      else chunks.push(buf);
    }
    res.end(chunks.length > 0 ? Buffer.concat(chunks) : undefined);
  } finally {
    try { reader.releaseLock?.(); } catch { /* cleanup */ }
  }
}

export function createOwnerBffPlugin(config = {}) {
  let state = null;
  const plugin = {
    name: 'moss-team-owner-bff',
    inject: ['webServer', 'connection', 'connection.authentication'],
    async apply(ctx) {
      const webServer = ctx?.webServer ?? ctx?.get?.('webServer');
      if (!webServer || typeof webServer.register !== 'function') throw new Error('webServer.register required');
      const connection = ctx?.connection ?? ctx?.get?.('connection');
      const baseUrl = normalizeBaseUrl(config.baseUrl ?? config.client?.baseUrl ?? process.env.MOSS_TEAM_URL ?? 'http://127.0.0.1:39410');
      const fetchImpl = config.fetchImpl ?? globalThis.fetch;
      if (typeof fetchImpl !== 'function') throw new Error('fetch implementation required');
      const auth = validateToken(config);
      const timeoutMs = Number.isInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 30000;
      const maxBodyBytes = Number.isInteger(config.maxBodyBytes) && config.maxBodyBytes > 0 ? config.maxBodyBytes : 16 * 1024 * 1024;
      const maxResponseBytes = Number.isInteger(config.maxResponseBytes) && config.maxResponseBytes > 0 ? config.maxResponseBytes : 32 * 1024 * 1024;
      const allowedCsrfHosts = new Set((Array.isArray(config.ownerAllowedHosts) ? config.ownerAllowedHosts : []).map(item => String(item).trim().toLowerCase()).filter(Boolean));
    const allowedTeams = Array.isArray(config.allowedTeams) && config.allowedTeams.length > 0 ? new Set(config.allowedTeams) : null;
    const workspaceIsolationEnabled = Object.prototype.hasOwnProperty.call(config, 'workspaceIsolationEnabled')
      ? config.workspaceIsolationEnabled === true
      : (config.workspaceIsolation === true || (config.workspaceIsolation && typeof config.workspaceIsolation === 'object' && config.workspaceIsolation.enabled === true));
      const warn = (code, detail) => { try { config.onWarning?.({ code, detail }); } catch { /* diagnostics only */ } };
      const modelPolicyRuntime = config.modelPolicyRuntime && typeof config.modelPolicyRuntime.onPolicySaved === 'function' ? config.modelPolicyRuntime : null;
      const routeDisposers = [];

      const admitOwner = async (req) => {
        if (!connection || typeof connection.admit !== 'function') return null;
        try {
          const admission = await connection.admit({
            headers: req?.headers ?? {}, method: req?.method, url: req?.url, signal: req?.signal, socket: req?.socket,
          });
          return ownerSessionIdOf(admission);
        } catch { return null; }
      };

      const forward = async (req, res, { teamId, hostPath, method, query, body, ownerSessionId, token }) => {
        const controller = new AbortController();
        let timedOut = false;
        let clientAborted = false;
        let headersWritten = false;
        const onReqAborted = () => { clientAborted = true; controller.abort(); };
        const onResClose = () => { if (res?.writableEnded !== true) { clientAborted = true; controller.abort(); } };
        req?.on?.('aborted', onReqAborted);
        res?.on?.('close', onResClose);
        if (req?.signal?.aborted) onReqAborted();
        else req?.signal?.addEventListener?.('abort', onReqAborted, { once: true });
        const timer = setTimeout(() => { if (!controller.signal.aborted) { timedOut = true; controller.abort(); } }, timeoutMs);
        try {
          const url = `${baseUrl}/v1/teams/${encodeURIComponent(teamId)}${hostPath}${query}`;
          const headers = {
            authorization: `Bearer ${token}`,
            'x-moss-owner-session-id': ownerSessionId,
            accept: 'application/json',
          };
          if (body && body.length > 0) headers['content-type'] = 'application/json';
          const response = await fetchImpl(url, {
            method, headers, body: body && body.length > 0 ? body : undefined, redirect: 'manual', signal: controller.signal,
          });
          if (response.status >= 300 && response.status < 400) {
            await cancelResponseBody(response);
            sendJsonError(res, 502, 'upstream_redirect_rejected', 'upstream redirect rejected', false);
            return;
          }
          if (modelPolicyRuntime && method === 'POST' && hostPath === '/settings/model-policy' && response.ok) {
            let raw;
            try { raw = Buffer.from(await response.arrayBuffer()); }
            catch {
              sendJsonError(res, 502, 'upstream_response_unavailable', 'upstream response unavailable', true);
              return;
            }
            if (raw.length > maxResponseBytes) {
              sendJsonError(res, 502, 'upstream_response_too_large', 'upstream response too large', false);
              return;
            }
            let parsed = null;
            try { parsed = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : null; } catch { parsed = null; }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              headersWritten = true;
              res.writeHead(response.status, { 'content-type': response.headers?.get?.('content-type') || 'application/json; charset=utf-8', 'cache-control': 'no-store' });
              res.end(raw);
              return;
            }
            let runtimeApply;
            try {
              runtimeApply = await modelPolicyRuntime.onPolicySaved({ teamId, leaderSessionId: ownerSessionId, response: parsed });
            } catch {
              runtimeApply = { ok: false, error: { code: 'runtime_apply_failed', message: 'runtime model policy application failed', retryable: true } };
            }
            parsed.runtimeApply = runtimeApply;
            headersWritten = true;
            res.writeHead(response.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            res.end(Buffer.from(JSON.stringify(parsed), 'utf8'));
            return;
          }
          headersWritten = true;
          await pipeResponse(response, res, maxResponseBytes);
    } catch (error) {
      const causeCode = error?.cause?.code ?? error?.cause?.name ?? error?.code ?? error?.name ?? 'error';
      warn('owner_bff_forward_failed', `${clientAborted ? 'client_aborted' : timedOut ? 'timeout' : headersWritten ? 'response_pipe' : 'upstream_fetch'}:${String(causeCode).slice(0, 80)}`);
      if (headersWritten) {
            try { res.destroy?.(); } catch { /* cleanup */ }
            return;
          }
          if (clientAborted || req?.signal?.aborted) {
            sendJsonError(res, 499, 'cancelled', 'request cancelled', false);
          } else if (timedOut) {
            sendJsonError(res, 504, 'upstream_timeout', 'Host request timed out', true);
          } else {
            sendJsonError(res, 502, 'host_unreachable', 'Host service unavailable', true);
          }
        } finally {
          clearTimeout(timer);
          req?.off?.('aborted', onReqAborted);
          res?.off?.('close', onResClose);
          req?.signal?.removeEventListener?.('abort', onReqAborted);
        }
      };

      const execute = async (req, res, kind) => {
        let ownerSessionId = await admitOwner(req);
        if (ownerSessionId) {
          const claimedLeader = headerValue(req?.headers, 'x-moss-leader-session-id');
          if (typeof claimedLeader === 'string' && OWNER_SESSION_RE.test(claimedLeader.trim())) ownerSessionId = claimedLeader.trim();
        }
        if (!ownerSessionId) {
          if (res?.writableEnded !== true) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end('forbidden'); }
          return;
        }
        if (!auth.ok) {
          sendJsonError(res, 503, 'owner_auth_unavailable', 'owner authentication unavailable', false);
          return;
        }
        const csrf = csrfPolicy(req, allowedCsrfHosts);
        if (!csrf.ok) { sendJsonError(res, csrf.status, csrf.code, 'request rejected', false); return; }
        const rawUrl = String(req?.url ?? '/');
        const rawPath = rawUrl.split('?')[0];
        if (/(^|\/)\.\.(\/|$)|%2e%2e|%2f|%5c/i.test(rawPath)) { sendJsonError(res, 400, 'invalid_path', 'invalid path', false); return; }
        let url;
        try { url = new URL(rawUrl, 'http://127.0.0.1'); } catch { sendJsonError(res, 400, 'invalid_request', 'invalid request', false); return; }
        const method = String(req?.method ?? '').toUpperCase();
    let teamId = url.searchParams.get('teamId') || '';
    if (workspaceIsolationEnabled) {
      if (typeof config.resolveBinding !== 'function') { sendJsonError(res, 403, 'workspace_binding_unavailable', 'workspace binding unavailable', false); return; }
      let binding = null;
      try { binding = await config.resolveBinding(ownerSessionId); } catch { sendJsonError(res, 503, 'workspace_binding_unavailable', 'workspace binding unavailable', true); return; }
      if (!(binding?.managed === true && typeof binding.workspaceKey === 'string' && binding.workspaceKey && typeof binding.teamId === 'string' && validTeamId(binding.teamId))) {
        sendJsonError(res, 403, 'workspace_binding_unavailable', 'workspace binding unavailable', false); return;
      }
      if (teamId && teamId !== binding.teamId && teamId !== 'team-a') { sendJsonError(res, 403, 'team_forbidden', 'team is not authorized', false); return; }
      teamId = binding.teamId;
    }
        if (!validTeamId(teamId)) { sendJsonError(res, 400, 'invalid_team', 'invalid teamId', false); return; }
        if (allowedTeams && !allowedTeams.has(teamId)) { sendJsonError(res, 403, 'team_forbidden', 'team is not authorized', false); return; }
        const pathname = url.pathname;
        let resolved;
        if (kind === 'ops') {
          const sub = pathname === '/moss-team/client/ops' ? '' : (pathname.startsWith('/moss-team/client/ops/') ? pathname.slice('/moss-team/client/ops'.length) : null);
          if (sub === null) { sendJsonError(res, 404, 'not_found', 'not found', false); return; }
          const allowedAny = OPS_ROUTES.filter(route => route.re.test(sub));
          if (allowedAny.length === 0) { sendJsonError(res, 404, 'not_found', 'not found', false); return; }
          const match = allowedAny.find(route => route.method === method);
          if (!match) { sendJsonError(res, 405, 'method_not_allowed', 'method not allowed', false); return; }
          const allowedQuery = ['teamId'];
          if ([...url.searchParams.keys()].some(key => !allowedQuery.includes(key))) { sendJsonError(res, 400, 'invalid_query', 'invalid query', false); return; }
          const captures = match.re.exec(sub);
          if (match.id && !safeAttachmentId(captures[match.id])) { sendJsonError(res, 400, 'invalid_id', 'invalid identifier', false); return; }
          const query = buildQuery(url, match.query);
          if (query === null) { sendJsonError(res, 400, 'invalid_query', 'invalid query', false); return; }
          resolved = { hostPath: `/ops${match.host(captures)}`, query, body: match.body === true };
        } else if (kind === 'attachments') {
          const route = resolveAttachmentRoute(method, pathname);
          if (route.error) {
            sendJsonError(res, route.error, route.error === 405 ? 'method_not_allowed' : route.error === 404 ? 'not_found' : 'invalid_id', 'request rejected', false);
            return;
          }
          const allowedQuery = ['teamId', ...route.query];
          if ([...url.searchParams.keys()].some(key => !allowedQuery.includes(key))) { sendJsonError(res, 400, 'invalid_query', 'invalid query', false); return; }
          const query = buildQuery(url, route.query);
          if (query === null) { sendJsonError(res, 400, 'invalid_query', 'invalid query', false); return; }
          resolved = { hostPath: route.hostPath, query, body: route.body === true };
        } else if (kind === 'settings' || kind === 'collaboration' || kind === 'audit') {
          const table = kind === 'settings' ? SETTINGS_ROUTES : kind === 'collaboration' ? COLLAB_ROUTES : AUDIT_ROUTES;
          const samePath = table.filter(route => route.path === pathname);
          if (samePath.length === 0) { sendJsonError(res, 404, 'not_found', 'not found', false); return; }
          const route = samePath.find(item => item.method === method);
          if (!route) { sendJsonError(res, 405, 'method_not_allowed', 'method not allowed', false); return; }
          const allowedQuery = ['teamId', ...(route.query ?? [])];
          if ([...url.searchParams.keys()].some(key => !allowedQuery.includes(key))) { sendJsonError(res, 400, 'invalid_query', 'invalid query', false); return; }
          const query = buildQuery(url, route.query ?? []);
          if (query === null) { sendJsonError(res, 400, 'invalid_query', 'invalid query', false); return; }
          resolved = { hostPath: route.host, query, body: route.body === true, strictKeys: route.keys ?? null, requireJson: route.body === true, normalizeCatalog: route.normalizeCatalog === true };
        } else if (kind === 'tools') {
          const prefix = '/moss-team/client/tools/';
          if (!pathname.startsWith(prefix)) { sendJsonError(res, 404, 'not_found', 'not found', false); return; }
          const toolName = pathname.slice(prefix.length);
          if (toolName.length === 0 || toolName.includes('/')) { sendJsonError(res, 404, 'not_found', 'not found', false); return; }
          if (!OWNER_TOOL_ALLOWLIST.has(toolName)) { sendJsonError(res, 403, 'owner_tool_not_allowed', 'tool not allowed', false); return; }
          if (method !== 'POST') { sendJsonError(res, 405, 'method_not_allowed', 'method not allowed', false); return; }
          if ([...url.searchParams.keys()].some(key => key !== 'teamId')) { sendJsonError(res, 400, 'invalid_query', 'invalid query', false); return; }
          resolved = { hostPath: `/owner-tools/${toolName}`, query: '', body: true, tools: true, toolName };
        } else {
          if (pathname !== '/moss-team/client/bootstrap') { sendJsonError(res, 404, 'not_found', 'not found', false); return; }
          if (method !== 'POST') { sendJsonError(res, 405, 'method_not_allowed', 'method not allowed', false); return; }
          if ([...url.searchParams.keys()].some(key => key !== 'teamId')) { sendJsonError(res, 400, 'invalid_query', 'invalid query', false); return; }
          resolved = { hostPath: '/tools/dmt_board_init', query: '', body: true, bootstrap: true };
        }
        let body = Buffer.alloc(0);
        if (resolved.body) {
          const declared = Number(headerValue(req?.headers, 'content-length'));
          if (Number.isFinite(declared) && declared > maxBodyBytes) { sendJsonError(res, 413, 'request_too_large', 'request body too large', false); return; }
          let read;
          try { read = await readBody(req, maxBodyBytes); }
          catch { sendJsonError(res, 400, 'invalid_request', 'invalid request', false); return; }
          if (read.tooLarge) { sendJsonError(res, 413, 'request_too_large', 'request body too large', false); return; }
          body = read.body;
          if (body.length > 0) {
            const parsed = parseJsonObject(body);
            if (!parsed.ok) { sendJsonError(res, 400, 'invalid_request', 'JSON object body required', false); return; }
            if (!resolved.strictKeys && hasIdentityOverride(parsed.value)) { sendJsonError(res, 400, 'invalid_request', 'identity override is not allowed', false); return; }
            if (resolved.strictKeys && Object.keys(parsed.value).some(key => !resolved.strictKeys.has(key))) { sendJsonError(res, 400, 'invalid_request', 'invalid request', false); return; }
            if (resolved.bootstrap) {
              if (Object.keys(parsed.value).some(key => !BOOTSTRAP_KEYS.has(key))) { sendJsonError(res, 400, 'invalid_request', 'invalid bootstrap request', false); return; }
            }
            if (resolved.tools) {
              if (Object.keys(parsed.value).some(key => !TOOL_ENVELOPE_KEYS.has(key))) { sendJsonError(res, 400, 'invalid_request', 'invalid tool envelope', false); return; }
              const commandId = parsed.value.commandId;
              if (typeof commandId !== 'string' || commandId.trim() === '') {
                body = Buffer.from(JSON.stringify({ ...parsed.value, commandId: `owner-${resolved.toolName}-${crypto.randomUUID()}` }), 'utf8');
              }
            }
            if (resolved.normalizeCatalog) {
              try {
                const epoch = parsed.value.expectedLeaderEpoch;
                if (epoch !== undefined && (!Number.isSafeInteger(epoch) || epoch <= 0)) { sendJsonError(res, 400, 'invalid_field', 'expectedLeaderEpoch must be a positive integer', false); return; }
                const normalized = normalizeDshModelCatalog(parsed.value.catalog, { now: Date.now(), source: 'dsh-model-catalog' });
                body = Buffer.from(JSON.stringify(epoch !== undefined ? { catalog: normalized, expectedLeaderEpoch: epoch } : { catalog: normalized }), 'utf8');
              } catch (error) {
                const code = error?.code === 'catalog_too_large' ? 'catalog_too_large' : 'invalid_catalog';
                sendJsonError(res, 400, code, 'invalid model catalog', false);
                return;
              }
            }
          } else if (resolved.bootstrap) {
            sendJsonError(res, 400, 'invalid_request', 'JSON object body required', false);
            return;
          } else if (resolved.tools || resolved.requireJson) {
            sendJsonError(res, 400, 'invalid_request', 'JSON object body required', false);
            return;
          }
        }
        await forward(req, res, {
          teamId, hostPath: resolved.hostPath, method, query: resolved.query, body, ownerSessionId, token: auth.token,
        });
      };

      const register = (kind, routePath, prefix) => {
        try {
          const dispose = webServer.register({
            kind: prefix ? 'prefix' : 'exact', path: routePath, auth: 'anonymous',
            handler: async (req, res) => {
              try { await execute(req, res, kind); }
              catch {
                warn('owner_bff_proxy_failed', 'request_failed');
                if (res?.writableEnded !== true) sendJsonError(res, 502, 'bff_proxy_failed', 'owner proxy failed', true);
              }
            },
          });
          if (typeof dispose === 'function') routeDisposers.push(dispose);
        } catch { warn('owner_bff_register_failed', 'route_register_failed'); }
      };
      register('ops', '/moss-team/client/ops', true);
      register('attachments', '/moss-team/client/attachments', true);
      register('bootstrap', '/moss-team/client/bootstrap', false);
      register('tools', '/moss-team/client/tools', true);
      register('settings', '/moss-team/client/settings', true);
      register('collaboration', '/moss-team/client/collaboration', true);
      register('audit', '/moss-team/client/audit', true);
      const dispose = () => { for (const off of routeDisposers.splice(0)) { try { if (typeof off === 'function') off(); } catch { /* cleanup */ } } };
      if (typeof ctx?.effect === 'function') { try { ctx.effect(() => dispose, 'moss-team:owner-bff'); } catch { /* optional */ } }
      state = { baseUrl, dispose, routes: routeDisposers.length, ownerAuthAvailable: auth.ok };
    },
    get state() { return state; },
  };
  return plugin;
}
