import { FailClosedError } from './errors.js';
import { readAgentPreset } from './tool-scope.js';
export { readAgentPreset };
import { normalizeWorkspaceRoot, readSessionWorkspace, workspaceKeyOf, workspaceTeamIdOf } from './workspace-team.js';

function sessionIdOfAgent(agent) {
  const id = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;
  return typeof id === 'string' && id ? id : null;
}

function bootstrapError(code, message, { retryable = false, flags = [] } = {}) {
  return new FailClosedError(code, message, { retryable, flags });
}

export function createFirstBoardBootstrap({
  ctx = null,
  baseUrl,
  ownerToken = '',
  fetchImpl = globalThis.fetch,
  peekBinding,
  registerLeader,
  callBoardInit,
  resolveWorkspaceRoot,
  dshHome = undefined,
  sessionCacheDir = undefined,
  allowedPresets = ['moss-team'],
  enabled = true,
  onWarning = undefined,
} = {}) {
  const allowed = new Set(Array.isArray(allowedPresets) ? allowedPresets : ['moss-team']);
  const inflight = new Map();
  const warn = (code, detail) => { try { onWarning?.(code, detail); } catch { /* diagnostics only */ } };

  const resolveRoot = async (sessionId, exec) => {
    try {
      if (typeof resolveWorkspaceRoot === 'function') {
        const value = await resolveWorkspaceRoot(sessionId, exec);
        if (typeof value === 'string' && value.trim()) return normalizeWorkspaceRoot(value);
        if (value !== undefined) return null;
      }
    } catch (error) {
      warn('bootstrap_workspace_resolve_failed', String(error?.code ?? error?.message ?? error).slice(0, 160));
      return null;
    }
    try {
      const cached = readSessionWorkspace(sessionId, { dshHome, sessionCacheDir });
      return cached ? normalizeWorkspaceRoot(cached) : null;
    } catch {
      return null;
    }
  };

  async function tryExecute({ toolName, args, exec } = {}) {
    if (enabled === false || toolName !== 'dmt_board_init') return { handled: false };
    const agent = exec?.agent ?? exec?.exec?.agent ?? null;
    const sessionId = sessionIdOfAgent(agent);
    if (!sessionId) return { handled: false };
    let existing = null;
    try { existing = await peekBinding(sessionId, exec); } catch { existing = null; }
    if (existing) return { handled: false };
    const preset = readAgentPreset(ctx, agent);
    if (preset.status !== 'ok' || !allowed.has(preset.presetId)) {
      const suffix = preset.status === 'ok' ? `（当前预设 ${preset.presetId}）` : '';
      throw bootstrapError('bootstrap_not_allowed', `首建板仅对 moss-team 预设的未绑定会话开放${suffix}; 操作未执行`, { flags: [preset.status] });
    }
    const root = await resolveRoot(sessionId, exec);
    if (!root) throw bootstrapError('workspace_unresolved', '无法从当前会话解析工作区，首建板未执行', { flags: ['workspace_unresolved'] });
    const token = typeof ownerToken === 'string' ? ownerToken.trim() : '';
    if (!token) throw bootstrapError('bootstrap_unavailable', '首建板需要宿主 owner 凭据（T4 启动器注入），当前不可用，操作未执行', { retryable: true });
    if (typeof fetchImpl !== 'function') throw bootstrapError('bootstrap_unavailable', '首建板网络通道不可用，操作未执行', { retryable: true });
    const teamKey = workspaceKeyOf(root);
    const expectedTeamId = workspaceTeamIdOf(root);
    const key = sessionId + '\n' + teamKey;
    if (inflight.has(key)) return { handled: true, result: await inflight.get(key) };
    const pending = (async () => {
      let response;
      try {
        response = await fetchImpl(String(baseUrl).replace(/\/+$/, '') + '/v1/workspace-teams/bootstrap', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'x-moss-owner-session-id': sessionId, 'content-type': 'application/json' },
          body: JSON.stringify({ workspaceRoot: root }),
        });
      } catch {
        throw bootstrapError('bootstrap_unavailable', '首建板请求未送达 Host，操作未执行，请稍后重试', { retryable: true });
      }
      const body = await response?.json?.().catch(() => null);
      if (!response?.ok || !body || body.ok !== true) {
        const code = typeof body?.error?.code === 'string' && body.error.code ? body.error.code : 'bootstrap_failed';
        const retryable = body?.error?.retryable === true || (Number(response?.status) >= 500);
        const message = code === 'workspace_already_bound'
          ? '该工作区已绑定其它 leader 会话，未更改绑定，首建板未执行'
          : (code === 'invalid_workspace' || code === 'workspace_missing' || code === 'invalid_request')
            ? '工作区无效或不存在，首建板未执行'
            : '首建板失败，操作未执行，请稍后重试';
        throw bootstrapError(code, message, { retryable });
      }
      const teamId = typeof body.teamId === 'string' ? body.teamId : '';
      if (!teamId || teamId !== expectedTeamId) throw bootstrapError('workspace_mismatch', '工作区绑定与本地标识不一致，首建板未执行');
      if (body.leaderSessionId !== sessionId) throw bootstrapError('binding_mismatch', '首建板返回的 leader 绑定与当前会话不一致，操作未执行');
      const binding = { managed: true, teamId, role: 'leader', workspaceRoot: typeof body.workspaceRoot === 'string' && body.workspaceRoot ? body.workspaceRoot : root, workspaceKey: typeof body.workspaceKey === 'string' && body.workspaceKey ? body.workspaceKey : teamKey, bootstrap: true };
      await registerLeader({ ...binding, sessionId, created: body.created === true, alreadyBound: body.alreadyBound === true });
      return await callBoardInit({ args: args ?? {}, exec, binding });
    })();
    inflight.set(key, pending);
    try { return { handled: true, result: await pending }; }
    finally { if (inflight.get(key) === pending) inflight.delete(key); }
  }

  return { tryExecute, pendingCount: () => inflight.size };
}

export { sessionIdOfAgent };
