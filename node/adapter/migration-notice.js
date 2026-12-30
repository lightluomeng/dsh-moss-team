import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { buildMigrationPromptText, scanLegacyWorkspace } from './migration.js';
import { legacyCsrfPolicy } from './legacy-ui-bff.js';

export const MIGRATION_NOTICE_ROUTES = Object.freeze({
  status: '/moss-team/client/migration/notice',
  send: '/moss-team/client/migration/notice/send',
});

const MAX_BODY_BYTES = 16 * 1024;
const NOTE = '旧任务/归档/历史/设置不会自动导入或自动出现；本按钮只向 leader 发送一次迁移提示，不修改旧数据。';

export class MigrationNoticeError extends Error {
  constructor(status, code, message, retryable = false) {
    super(message);
    this.name = 'MigrationNoticeError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeRoot(root) {
  if (typeof root !== 'string' || !root.trim()) return null;
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameRoot(a, b) {
  const left = normalizeRoot(a);
  const right = normalizeRoot(b);
  return Boolean(left && right && left === right);
}

function publicSummary(scan) {
  return {
    unfinishedCount: Number.isInteger(scan.unfinishedCount) ? scan.unfinishedCount : null,
    countKnown: scan.countKnown === true,
    corrupt: scan.corrupt === true,
    newDatabaseDetected: scan.newDatabaseDetected === true,
    warnings: Array.isArray(scan.warnings) ? [...scan.warnings] : [],
    items: (Array.isArray(scan.items) ? scan.items : []).map(item => ({
      role: String(item.role ?? ''),
      label: String(item.label ?? ''),
      format: String(item.format ?? ''),
      sizeBytes: Number.isFinite(item.sizeBytes) ? item.sizeBytes : null,
    })),
  };
}

export function createMigrationNoticeService({
  promptBridge,
  listManagedLeaders,
  resolveBinding,
  fsOps = undefined,
  now = () => Date.now(),
  onWarning = undefined,
} = {}) {
  const sent = new Map();
  const inflight = new Map();
  const warn = (code, detail) => { try { onWarning?.(code, detail); } catch { /* diagnostics only */ } };

  async function inspect({ workspaceRoot } = {}) {
    const root = normalizeRoot(workspaceRoot);
    if (!root) return { ok: true, detected: false, workspaceResolved: false, reason: 'workspace_unresolved', automaticImport: false, automaticDelete: false, note: NOTE };
    let scan;
    try {
      scan = await scanLegacyWorkspace(root, fsOps ? { fsOps } : undefined);
    } catch (error) {
      if (error?.name === 'MigrationServiceError') throw new MigrationNoticeError(error.status || 503, error.code || 'workspace_unavailable', '工作区暂不可读，未检测旧数据', error.retryable === true);
      throw new MigrationNoticeError(503, 'workspace_unavailable', '工作区暂不可读，未检测旧数据', true);
    }
    if (scan.detected !== true) return { ok: true, detected: false, workspaceResolved: true, round: null, summary: { unfinishedCount: null, countKnown: false, corrupt: false, newDatabaseDetected: scan.newDatabaseDetected === true, warnings: Array.isArray(scan.warnings) ? [...scan.warnings] : [], items: [] }, automaticImport: false, automaticDelete: false, note: NOTE };
    const hasLegacyTasks = Array.isArray(scan.items) && scan.items.some(item => item?.role === 'legacy_tasks');
    const noActiveLegacy = (scan.countKnown === true && scan.unfinishedCount === 0) || (scan.countKnown !== true && scan.corrupt !== true && !hasLegacyTasks);
    if (noActiveLegacy) {
      return { ok: true, detected: false, workspaceResolved: true, reason: 'no_active_legacy', round: null, summary: publicSummary(scan), automaticImport: false, automaticDelete: false, note: NOTE };
    }
    return { ok: true, detected: true, workspaceResolved: true, round: scan.scanRevision, summary: publicSummary(scan), promptPreview: { text: buildMigrationPromptText(scan.unfinishedCount), fixed: true }, automaticImport: false, automaticDelete: false, note: NOTE };
  }

  async function findLeader(workspaceRoot) {
    let leaders = [];
    try { leaders = typeof listManagedLeaders === 'function' ? (await listManagedLeaders()) : []; } catch (error) { warn('migration_notice_leaders_failed', String(error?.code ?? error?.message ?? error).slice(0, 120)); leaders = []; }
    for (const leaderSessionId of Array.isArray(leaders) ? leaders : []) {
      if (typeof leaderSessionId !== 'string' || !leaderSessionId) continue;
      let binding = null;
      try { binding = typeof resolveBinding === 'function' ? await resolveBinding(leaderSessionId) : null; } catch { binding = null; }
      if (!binding || binding.managed !== true || binding.role !== 'leader') continue;
      if (typeof binding.workspaceRoot === 'string' && binding.workspaceRoot && !sameRoot(binding.workspaceRoot, workspaceRoot)) continue;
      return leaderSessionId;
    }
    return null;
  }

  async function send({ workspaceRoot, round = undefined } = {}) {
    const root = normalizeRoot(workspaceRoot);
    if (!root) throw new MigrationNoticeError(409, 'workspace_unresolved', '无法解析当前工作区，迁移提示未发送', true);
    const status = await inspect({ workspaceRoot: root });
    if (status.detected !== true) throw new MigrationNoticeError(409, 'no_legacy_data', '未检测到旧格式任务数据，无需发送迁移提示', false);
    if (typeof round === 'string' && round && round !== status.round) throw new MigrationNoticeError(409, 'migration_round_changed', '旧数据摘要已变化，请刷新提示后重试', true);
    const leaderSessionId = await findLeader(root);
    if (!leaderSessionId) throw new MigrationNoticeError(409, 'leader_unavailable', 'leader 当前不在线或尚未绑定团队，迁移提示未发送；请稍后重试', true);
    if (!promptBridge || typeof promptBridge.sendConfirmedMigrationPrompt !== 'function') throw new MigrationNoticeError(503, 'leader_unavailable', '消息通道不可用，迁移提示未发送；请稍后重试', true);
    const key = leaderSessionId + '|' + root + '|' + status.round;
    if (sent.has(key)) return { ...sent.get(key), deduplicated: true };
    if (inflight.has(key)) {
      try { return await inflight.get(key); } catch { throw new MigrationNoticeError(503, 'leader_unavailable', 'leader 当前不在线或消息通道不可用，迁移提示未发送；请稍后重试', true); }
    }
    const deliveryId = 'migrate-' + sha256(key).slice(0, 40);
    const pending = (async () => {
      const text = buildMigrationPromptText(status.summary.unfinishedCount);
      const result = await promptBridge.sendConfirmedMigrationPrompt({ confirmed: true, leaderSessionId, deliveryId, text });
      if (result?.accepted !== true) throw new Error('prompt not accepted');
      const record = {
        ok: true, sent: true, accepted: true, deduplicated: false, leaderSessionId, round: status.round, deliveryId,
        requestId: typeof result.requestId === 'string' ? result.requestId : `moss-prompt:${deliveryId}`,
        acceptedAtMs: now(), automaticImport: false, automaticDelete: false, note: NOTE,
      };
      sent.set(key, { ...record });
      return record;
    })();
    inflight.set(key, pending);
    try {
      return await pending;
    } catch (error) {
      warn('migration_notice_prompt_failed', String(error?.code ?? error?.message ?? error).slice(0, 120));
      throw new MigrationNoticeError(503, 'leader_unavailable', 'leader 当前不在线或消息通道不可用，迁移提示未发送；请稍后重试', true);
    } finally {
      if (inflight.get(key) === pending) inflight.delete(key);
    }
  }

  return { inspect, send, state: () => ({ sent: sent.size, inflight: inflight.size }) };
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const lower = name.toLowerCase();
  const raw = headers[lower] ?? headers[name] ?? headers[name.toUpperCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

function sendJson(res, status, payload) {
  if (res?.writableEnded === true) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function sendError(res, status, code, message, retryable = false) {
  sendJson(res, status, { ok: false, error: { code, message, retryable } });
}

function readBody(req) {
  if (req?.body !== undefined) {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body), 'utf8');
    return Promise.resolve({ tooLarge: body.length > MAX_BODY_BYTES, body });
  }
  if (typeof req?.[Symbol.asyncIterator] === 'function') {
    return (async () => {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        total += part.length;
        if (total > MAX_BODY_BYTES) return { tooLarge: true, body: Buffer.alloc(0) };
        chunks.push(part);
      }
      return { tooLarge: false, body: Buffer.concat(chunks) };
    })();
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += part.length;
      if (total > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(part);
    });
    req.on('end', () => resolve({ tooLarge, body: Buffer.concat(chunks) }));
    req.on('error', reject);
  });
}

function ownerAdmitted(admission) {
  const peer = admission?.peer;
  return Boolean(peer && peer.signal?.aborted !== true && peer.principal?.kind === 'owner');
}

export function createMigrationNoticePlugin(config = {}) {
  let state = null;
  const service = config.service ?? createMigrationNoticeService({
    promptBridge: config.promptBridge,
    listManagedLeaders: config.listManagedLeaders,
    resolveBinding: config.resolveBinding,
    fsOps: config.fsOps,
    now: config.now,
    onWarning: config.onWarning,
  });
  const plugin = {
    name: 'moss-team-migration-notice',
    inject: ['webServer', 'connection'],
    async apply(ctx) {
      const webServer = ctx?.webServer ?? (typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined);
      if (!webServer || typeof webServer.register !== 'function') throw new Error('webServer.register required');
      const connection = ctx?.connection ?? (typeof ctx?.get === 'function' ? ctx.get('connection') : undefined);
      const allowedHosts = Array.isArray(config.allowedHosts) ? config.allowedHosts : [];
      const warn = (code, detail) => { try { config.onWarning?.(code, detail); } catch { /* diagnostics */ } };
      const routes = [];
      const admitOwner = async req => {
        if (typeof config.admitOwner === 'function') return Boolean(await config.admitOwner(req));
        if (!connection || typeof connection.admit !== 'function') return false;
        try {
          const admission = await connection.admit({ headers: req?.headers ?? {}, method: req?.method, url: req?.url, signal: req?.signal, socket: req?.socket });
          return ownerAdmitted(admission);
        } catch { return false; }
      };
      const resolveWorkspaceRoot = async (sessionId) => {
        try { return typeof config.resolveWorkspaceRoot === 'function' ? await config.resolveWorkspaceRoot(sessionId) : null; } catch { return null; }
      };
      const parseSessionId = (raw) => (typeof raw === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(raw) ? raw : null);
      const unresolved = (reason) => ({ ok: true, detected: false, workspaceResolved: false, reason, round: null, summary: { unfinishedCount: null, countKnown: false, corrupt: false, newDatabaseDetected: false, warnings: [], items: [] }, automaticImport: false, automaticDelete: false, note: NOTE });
      const handleStatus = async (req, res) => {
        if (req?.method !== 'GET') { sendError(res, 405, 'method_not_allowed', '仅支持 GET', false); return; }
        const csrf = legacyCsrfPolicy(req, allowedHosts);
        if (!csrf.ok) { sendError(res, csrf.status, csrf.code, '请求被拒绝', false); return; }
        if (!(await admitOwner(req))) { sendError(res, 403, 'forbidden', '需要 owner 身份', false); return; }
        let sessionId = null;
        try { sessionId = parseSessionId(new URL(String(req?.url ?? '/'), 'http://127.0.0.1').searchParams.get('sessionId')); } catch { sessionId = null; }
        if (!sessionId) { sendJson(res, 200, unresolved('session_required')); return; }
        const root = await resolveWorkspaceRoot(sessionId);
        if (!root) { sendJson(res, 200, unresolved('workspace_unresolved')); return; }
        try { sendJson(res, 200, await service.inspect({ workspaceRoot: root })); }
        catch (error) {
          if (error instanceof MigrationNoticeError) { sendError(res, error.status, error.code, error.message, error.retryable); return; }
          warn('migration_notice_inspect_failed', String(error?.message ?? error).slice(0, 120));
          sendError(res, 503, 'workspace_unavailable', '工作区暂不可读，未检测旧数据', true);
        }
      };
      const handleSend = async (req, res) => {
        if (req?.method !== 'POST') { sendError(res, 405, 'method_not_allowed', '仅支持 POST', false); return; }
        const csrf = legacyCsrfPolicy(req, allowedHosts);
        if (!csrf.ok) { sendError(res, csrf.status, csrf.code, '请求被拒绝', false); return; }
        if (!(await admitOwner(req))) { sendError(res, 403, 'forbidden', '需要 owner 身份', false); return; }
        const read = await readBody(req);
        if (read.tooLarge) { sendError(res, 413, 'request_too_large', '请求体过大', false); return; }
        let body = {};
        if (read.body.length > 0) {
          try { body = JSON.parse(read.body.toString('utf8')); } catch { sendError(res, 400, 'invalid_json', '请求体必须是合法 JSON', false); return; }
          if (!body || typeof body !== 'object' || Array.isArray(body)) { sendError(res, 400, 'invalid_request', '请求体必须是对象', false); return; }
        }
        for (const key of Object.keys(body)) if (key !== 'round' && key !== 'sessionId') { sendError(res, 400, 'invalid_request', '未知字段: ' + key, false); return; }
        if (body.round !== undefined && (typeof body.round !== 'string' || body.round.length > 128)) { sendError(res, 400, 'invalid_request', 'round 必须是短字符串', false); return; }
        const sessionId = parseSessionId(body.sessionId);
        if (!sessionId) { sendError(res, 400, 'invalid_request', '缺少有效的 sessionId，迁移提示未发送', false); return; }
        const root = await resolveWorkspaceRoot(sessionId);
        if (!root) { sendError(res, 409, 'workspace_unresolved', '无法解析当前工作区，迁移提示未发送', true); return; }
        try { sendJson(res, 200, await service.send({ workspaceRoot: root, round: body.round })); }
        catch (error) {
          if (error instanceof MigrationNoticeError) { sendError(res, error.status, error.code, error.message, error.retryable); return; }
          warn('migration_notice_send_failed', String(error?.message ?? error).slice(0, 120));
          sendError(res, 503, 'leader_unavailable', 'leader 当前不在线或消息通道不可用，迁移提示未发送；请稍后重试', true);
        }
      };
      for (const [routePath, handler] of [[MIGRATION_NOTICE_ROUTES.status, handleStatus], [MIGRATION_NOTICE_ROUTES.send, handleSend]]) {
        const dispose = webServer.register({
          kind: 'exact', path: routePath, auth: 'anonymous',
          handler: async (req, res) => {
            try { await handler(req, res); }
            catch (error) {
              warn('migration_notice_route_failed', String(error?.message ?? error).slice(0, 120));
              if (res?.writableEnded !== true) sendError(res, 503, 'notice_unavailable', '迁移提示服务暂不可用', true);
            }
          },
        });
        if (typeof dispose === 'function') routes.push(dispose);
      }
      const disposeAll = () => { for (const off of routes.splice(0)) { try { off(); } catch { /* best effort */ } } };
      if (typeof ctx?.effect === 'function') { try { ctx.effect(() => disposeAll, 'moss-team:migration-notice'); } catch { /* optional */ } }
      state = { dispose: disposeAll, routes: routes.length, service };
      return state;
    },
    get state() { return state; },
  };
  return plugin;
}
