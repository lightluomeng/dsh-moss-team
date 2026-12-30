import { FIXED_TOOL_NAMES, LEADER_REST_TOOL_NAMES } from './constants.js';
import { hasSubagentIdentity } from './member-bindings.js';

export const DEFAULT_ALLOWED_PRESETS = Object.freeze(['moss-team']);
export const DMT_TOOL_NAMES = Object.freeze([...FIXED_TOOL_NAMES, ...LEADER_REST_TOOL_NAMES]);
export const TEAM_MEMBER_TOOL_NAMES = Object.freeze(['team_member']);
export const TEAM_TASK_TOOL_NAMES = Object.freeze(['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']);
export const MOSS_SCOPED_TOOL_NAMES = Object.freeze([...DMT_TOOL_NAMES, ...TEAM_MEMBER_TOOL_NAMES, ...TEAM_TASK_TOOL_NAMES]);

const READ_ONLY_TEAM_TOOLS = ['dmt_summary', 'dmt_list', 'dmt_detail', 'dmt_tree', 'dmt_events', 'dmt_content_read'];
const MEMBER_WORK_TOOLS = ['dmt_start', 'dmt_progress', 'dmt_complete', 'dmt_submit', 'dmt_block', 'dmt_unblock', 'dmt_comment', 'dmt_report_bug'];
const REVIEWER_ONLY_WORK_TOOLS = ['dmt_accept', 'dmt_reopen'];

export const ROLE_VISIBLE_TOOLS = Object.freeze({
  leader: Object.freeze([...FIXED_TOOL_NAMES, ...LEADER_REST_TOOL_NAMES]),
  member: Object.freeze([...READ_ONLY_TEAM_TOOLS, ...MEMBER_WORK_TOOLS]),
  reviewer: Object.freeze([...READ_ONLY_TEAM_TOOLS, ...REVIEWER_ONLY_WORK_TOOLS, ...MEMBER_WORK_TOOLS]),
});

export const ROLE_VISIBLE_SCOPED_TOOLS = Object.freeze({
  leader: MOSS_SCOPED_TOOL_NAMES,
  member: Object.freeze([...ROLE_VISIBLE_TOOLS.member, ...TEAM_TASK_TOOL_NAMES]),
  reviewer: Object.freeze([...ROLE_VISIBLE_TOOLS.reviewer, ...TEAM_TASK_TOOL_NAMES]),
});

export function normalizeTeamRole(role) {
  if (role === 'leader') return 'leader';
  if (role === 'reviewer') return 'reviewer';
  if (role === 'developer' || role === 'analyst' || role === 'member') return 'member';
  return null;
}

export function visibleToolsForRole(role) {
  return ROLE_VISIBLE_TOOLS[normalizeTeamRole(role) ?? 'member'];
}

export function hiddenToolsForRole(role) {
  const visible = new Set(visibleToolsForRole(role));
  return DMT_TOOL_NAMES.filter((name) => !visible.has(name));
}

export function visibleScopedToolsForRole(role) {
  return ROLE_VISIBLE_SCOPED_TOOLS[normalizeTeamRole(role) ?? 'member'];
}

export function hiddenScopedToolsForRole(role) {
  const visible = new Set(visibleScopedToolsForRole(role));
  return MOSS_SCOPED_TOOL_NAMES.filter((name) => !visible.has(name));
}

export function readAgentPreset(ctx, agent) {
  const holders = [agent?.ctx, ctx, agent?.ctx?.reflect, ctx?.reflect];
  let registry = null;
  let readError = false;
  for (const holder of holders) {
    if (!holder) continue;
    try {
      if (typeof holder.get === 'function') {
        const hit = holder.get('agentPresets', false) ?? holder.get('agentPresets');
        if (hit) { registry = hit; break; }
      }
    } catch { readError = true; }
    try {
      if (holder.agentPresets) { registry = holder.agentPresets; break; }
    } catch { readError = true; }
  }
  if (!registry || typeof registry.composedPreset !== 'function') return { status: readError ? 'error' : 'unavailable', presetId: undefined };
  try {
    const id = registry.composedPreset(agent?.ctx ?? agent);
    if (typeof id === 'string' && id.trim()) return { status: 'ok', presetId: id.trim().slice(0, 80) };
    return { status: 'unknown', presetId: undefined };
  } catch {
    return { status: 'error', presetId: undefined };
  }
}

function sessionIdOf(agent) {
  const id = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;
  return typeof id === 'string' && id ? id : null;
}

function isChildAgent(agent) {
  return hasSubagentIdentity(agent);
}

function denyText(reason, presetId) {
  if (reason === 'preset') return `MOSS 团队工具不在预设「${presetId}」里提供：任务板与成员协作只对 moss-team 预设开放`;
  if (reason === 'role') return 'MOSS 团队工具超出当前团队角色的静态可见面；请联系 leader 或在授权范围内操作';
  if (reason === 'no-agent') return 'MOSS 团队工具缺少可信 agent 上下文，按安全默认拒绝';
  return 'MOSS 团队工具无法确认当前预设，按安全默认拒绝：任务板与成员协作只对 moss-team 预设开放';
}

export function createDmtToolScope({ ctx, getAgents = undefined, resolveBinding = undefined, allowedPresets = DEFAULT_ALLOWED_PRESETS, onWarning = undefined, bootstrapBoardInit = false } = {}) {
  const tools = ctx?.tools;
  const enabled = typeof tools?.guard === 'function';
  const allowed = new Set(Array.isArray(allowedPresets) ? allowedPresets : DEFAULT_ALLOWED_PRESETS);
  const scopedSet = new Set(MOSS_SCOPED_TOOL_NAMES);
  const states = new Map();
  const warned = new Set();
  const counters = { enabled, guarded: 0, deniedPreset: 0, deniedUnknown: 0, deniedRole: 0, restricted: 0, lifted: 0, restrictFailed: 0, inactiveSkipped: 0, synced: 0 };
  let disposeGuard = null;
  let disposed = false;
  const syncing = new Set();
  const pendingSyncs = new Map();
  const lifted = new Set();
  const idleWaiters = new Map();
  const pendingRetries = new Map();
  const PENDING_RETRY_DELAYS = [100, 300, 1000];
  const clearPendingRetry = (sid) => {
    if (!sid) return;
    const pending = pendingRetries.get(sid);
    if (pending?.timer) { try { clearTimeout(pending.timer); } catch { /* best effort */ } }
    pendingRetries.delete(sid);
  };
  const schedulePendingRetry = (sid, agent) => {
    if (!sid || disposed || lifted.has(sid)) return;
    const current = pendingRetries.get(sid) ?? { attempts: 0, timer: null };
    if (current.timer) return;
    if (current.attempts >= PENDING_RETRY_DELAYS.length) { pendingRetries.delete(sid); return; }
    const delay = PENDING_RETRY_DELAYS[current.attempts];
    current.attempts += 1;
    current.timer = setTimeout(() => {
      current.timer = null;
      if (disposed || lifted.has(sid)) { pendingRetries.delete(sid); return; }
      void syncAgent(agent, { sessionId: sid }).catch(() => {});
    }, delay);
    current.timer?.unref?.();
    pendingRetries.set(sid, current);
  };
  const notifyIdle = (sid) => {
    if (!sid || syncing.has(sid) || pendingSyncs.has(sid)) return;
    const waiters = idleWaiters.get(sid);
    if (!waiters) return;
    idleWaiters.delete(sid);
    for (const resolve of waiters) resolve();
  };

  const warnOnce = (code, message) => {
    const key = code + ':' + message;
    if (warned.has(key)) return;
    warned.add(key);
    try { onWarning?.(code, message); } catch { /* diagnostics only */ }
  };

  function guard(exec) {
    const name = exec?.name;
    if (!name || !scopedSet.has(name)) return undefined;
    if (!enabled) return undefined;
    counters.guarded += 1;
    const agent = exec?.agent;
    if (!agent) { counters.deniedUnknown += 1; return denyText('no-agent'); }
    const preset = readAgentPreset(ctx, agent);
    if (preset.status !== 'ok') {
      counters.deniedUnknown += 1;
      warnOnce('dmt_tool_guard_' + preset.status, 'preset unresolved; fail-closed for moss-team tools');
      return denyText(preset.status === 'error' ? 'error' : 'unknown');
    }
    if (!allowed.has(preset.presetId)) {
      counters.deniedPreset += 1;
      warnOnce('dmt_tool_guard_preset_' + preset.presetId, `dmt_* tools hidden for preset ${preset.presetId}`);
      return denyText('preset', preset.presetId);
    }
    const sid = sessionIdOf(agent);
    const state = sid ? states.get(sid) : null;
    if (state && state.presetId === preset.presetId && state.hiddenSet?.has(name)) {
      counters.deniedRole += 1;
      return denyText('role');
    }
    return undefined;
  }

  function installGuard() {
    if (!enabled || disposeGuard) return Boolean(disposeGuard);
    try {
      const result = tools.guard(guard);
      disposeGuard = typeof result === 'function' ? result : () => {};
    } catch (error) {
      warnOnce('dmt_tool_guard_install_failed', 'dmt tool guard install failed: ' + String(error?.message ?? error).slice(0, 160));
      disposeGuard = null;
    }
    return Boolean(disposeGuard);
  }

  function liftState(state) {
    if (!state?.lift) return;
    try { state.lift(); counters.lifted += 1; } catch { /* best effort */ }
    state.lift = null;
  }

  async function syncAgent(agent, options = {}) {
    if (!enabled || !agent || typeof agent !== 'object') return { applied: false, reason: 'disabled_or_agent_missing' };
    if (disposed) return { applied: false, reason: 'disposed' };
    const sid = options.sessionId ?? sessionIdOf(agent) ?? '';
    if (sid && options.reactivate === true) lifted.delete(sid);
    if (sid && lifted.has(sid)) return { applied: false, reason: 'agent_lifted' };
    if (sid && syncing.has(sid)) {
      pendingSyncs.set(sid, { agent, options });
      return { applied: false, deferred: true, reason: 'sync_in_progress' };
    }
    if (sid) syncing.add(sid);
    try {
      return await syncAgentBody(agent, options);
    } finally {
      if (sid) {
        syncing.delete(sid);
        const pending = pendingSyncs.get(sid);
        if (pending) {
          pendingSyncs.delete(sid);
          if (!disposed && !lifted.has(sid)) void syncAgent(pending.agent, pending.options);
        }
        notifyIdle(sid);
      }
    }
  }

  async function syncAgentBody(agent, { sessionId = undefined, role = undefined, binding = undefined } = {}) {
    counters.synced += 1;
    const sid = sessionId ?? sessionIdOf(agent) ?? '';
    const preset = readAgentPreset(ctx, agent);
    let hidden;
    let effectiveRole = null;
    let presetId = preset.presetId ?? null;
    let effectiveBinding = binding && typeof binding === 'object' ? binding : null;
    let allowBootstrap = effectiveBinding?.bootstrap === true;

    if (preset.status === 'ok' && allowed.has(preset.presetId)) {
      let bindingRole = role ?? effectiveBinding?.role;
      if (!bindingRole && sid && typeof resolveBinding === 'function') {
        try {
          const resolved = await resolveBinding(sid, agent);
          if (resolved && typeof resolved === 'object') {
            bindingRole = resolved.role;
            effectiveBinding = resolved;
            if (resolved.bootstrap === true) allowBootstrap = true;
          }
        } catch { /* degrade below */ }
      }
      let pendingBinding = false;
      if (isChildAgent(agent)) {
        const normalizedRole = normalizeTeamRole(bindingRole);
        const trustedStaticLeader = bindingRole === 'leader' && effectiveBinding?.trustedStatic === true && effectiveBinding?.managed === true;
        if (!normalizedRole || (normalizedRole === 'leader' && !trustedStaticLeader)) {
          pendingBinding = !bindingRole;
          effectiveRole = pendingBinding ? 'pending-binding' : 'preset-denied';
          hidden = [...MOSS_SCOPED_TOOL_NAMES];
        } else {
          effectiveRole = normalizedRole;
          hidden = hiddenScopedToolsForRole(effectiveRole);
        }
      } else if (!bindingRole) {
        pendingBinding = true;
        effectiveRole = 'pending-binding';
        hidden = [...MOSS_SCOPED_TOOL_NAMES];
      } else {
        effectiveRole = normalizeTeamRole(bindingRole) ?? 'member';
        hidden = hiddenScopedToolsForRole(effectiveRole);
      }
      if (bootstrapBoardInit === true && allowBootstrap && effectiveRole === 'member' && hidden.includes('dmt_board_init')) hidden = hidden.filter((name) => name !== 'dmt_board_init');
      if (pendingBinding) schedulePendingRetry(sid, agent);
      else clearPendingRetry(sid);
    } else {
      clearPendingRetry(sid);
      effectiveRole = 'preset-denied';
      hidden = [...MOSS_SCOPED_TOOL_NAMES];
    }

    if (disposed) return { applied: false, reason: 'disposed' };
    if (sid && lifted.has(sid)) return { applied: false, reason: 'agent_lifted' };
    const signature = JSON.stringify({ presetStatus: preset.status, presetId, effectiveRole, hidden });
    const prior = sid ? states.get(sid) : null;
    const hiddenSet = new Set(hidden);
    const nextState = { sid, presetId, presetStatus: preset.status, role: effectiveRole, hidden, hiddenSet, signature, lift: prior?.lift ?? null, restricted: prior?.restricted === true };
    if (sid) states.set(sid, nextState);
    if (prior && prior.signature === signature && prior.restricted === true) return { applied: true, unchanged: true, presetId, role: effectiveRole, hidden };

    if (prior) liftState(prior);
    nextState.lift = null;
    nextState.restricted = false;
    const scopeTools = agent?.ctx?.tools;
    if (hidden.length === 0) return { applied: true, restricted: false, presetId, role: effectiveRole, hidden };
    if (typeof scopeTools?.restrict !== 'function') {
      counters.restrictFailed += 1;
      warnOnce('dmt_tool_scope_restrict_unavailable', 'agent tools.restrict unavailable; visibility restriction degraded (execution guard/Host permissions remain)');
      return { applied: false, degraded: true, reason: 'tools_restrict_unavailable', presetId, role: effectiveRole, hidden };
    }
    try {
      const lift = scopeTools.restrict({ deny: hidden });
      if (disposed || (sid && lifted.has(sid))) {
        if (typeof lift === 'function') {
          try { lift(); counters.lifted += 1; } catch { /* best effort */ }
        }
        return { applied: false, reason: disposed ? 'disposed' : 'agent_lifted' };
      }
      nextState.lift = typeof lift === 'function' ? lift : null;
      nextState.restricted = true;
      counters.restricted += 1;
      return { applied: true, restricted: true, presetId, role: effectiveRole, hidden };
    } catch (error) {
      const reasonText = String(error?.message ?? error);
      if (/cannot create effect on inactive context/i.test(reasonText)) {
        if (sid && states.get(sid) === nextState) states.delete(sid);
        nextState.lift = null;
        nextState.restricted = false;
        counters.inactiveSkipped += 1;
        return { applied: false, skipped: true, reason: 'agent_inactive', presetId, role: effectiveRole, hidden };
      }
      counters.restrictFailed += 1;
      warnOnce('dmt_tool_scope_restrict_failed', 'agent tools.restrict failed: ' + reasonText.slice(0, 160));
      return { applied: false, degraded: true, reason: 'restrict_failed', presetId, role: effectiveRole, hidden };
    }
  }

  async function syncAll() {
    if (!enabled) return { synced: 0, results: [] };
    let agents = [];
    try {
      const service = typeof getAgents === 'function' ? getAgents() : undefined;
      if (Array.isArray(service)) agents = service;
      else if (typeof service?.list === 'function') agents = service.list() ?? [];
    } catch { agents = []; }
    const results = [];
    for (const agent of agents) results.push(await syncAgent(agent));
    return { synced: results.length, results };
  }

  function liftAgent(agent) {
    const sid = sessionIdOf(agent);
    if (!sid || lifted.has(sid)) return;
    lifted.add(sid);
    pendingSyncs.delete(sid);
    clearPendingRetry(sid);
    const state = states.get(sid);
    if (state) {
      states.delete(sid);
      liftState(state);
    }
    notifyIdle(sid);
  }

  function whenIdle(sid) {
    if (!sid || disposed || lifted.has(sid) || (!syncing.has(sid) && !pendingSyncs.has(sid))) return Promise.resolve();
    return new Promise((resolve) => {
      const waiters = idleWaiters.get(sid) ?? new Set();
      waiters.add(resolve);
      idleWaiters.set(sid, waiters);
    });
  }

  function dispose() {
    disposed = true;
    pendingSyncs.clear();
    for (const sid of [...pendingRetries.keys()]) clearPendingRetry(sid);
    for (const waiters of idleWaiters.values()) for (const resolve of waiters) resolve();
    idleWaiters.clear();
    for (const state of states.values()) liftState(state);
    states.clear();
    syncing.clear();
    if (disposeGuard) { try { disposeGuard(); } catch { /* best effort */ } disposeGuard = null; }
  }

  if (enabled) {
    installGuard();
    if (!disposeGuard) { warnOnce('dmt_tool_guard_install_failed', 'dmt tool guard unavailable after install'); }
  }

  return {
    enabled: Boolean(enabled),
    guard,
    installGuard,
    syncAgent,
    syncAll,
    liftAgent,
    whenIdle,
    dispose,
    diagnostics() {
      return { ...counters, installed: Boolean(disposeGuard), trackedAgents: states.size, allowedPresets: [...allowed] };
    },
  };
}
