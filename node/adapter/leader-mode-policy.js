import { FailClosedError } from './errors.js';

const MODES = new Set(['normal', 'commander', 'hero']);
const AUTHORITY_ROLES = new Set(['leader', 'member', 'reviewer', 'analyst']);
const RUN_CODE_TOOLS = new Set(['run_code', 'runCode', 'execute_code', 'ptc_run_code']);

function denialMessage(code) {
  switch (code) {
    case 'authority_stale': return '授权快照已过期或与当前 Leader 不一致（authority_stale），操作未执行，请稍后重试';
    case 'authority_unknown': return '团队授权状态未知（authority_unknown），操作未执行，请稍后重试';
    case 'authority_unavailable': return '授权服务暂不可用（authority_unavailable），操作未执行，请稍后重试';
    case 'authority_unbound': return '当前会话尚未绑定团队 Leader（authority_unbound），操作未执行';
    case 'leader_mode_state_invalid': return '当前 Leader 模式状态无效（leader_mode_state_invalid），操作未执行';
    case 'forbidden': return '当前角色无权调用该工具（forbidden），操作未执行';
    default: return 'Leader 模式禁止工具调用，操作未执行';
  }
}

function matchesPattern(pattern, toolName) {
  if (typeof pattern !== 'string' || !pattern) return false;
  if (pattern.endsWith('*') && pattern.length > 1) return toolName.startsWith(pattern.slice(0, -1));
  return pattern === toolName;
}

export function matchesAny(patterns, toolName) {
  if (!Array.isArray(patterns)) return false;
  return patterns.some((pattern) => matchesPattern(pattern, toolName));
}

export function normalizeAuthority(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.sessionId !== 'string' || !raw.sessionId.trim()) return null;
  if (typeof raw.teamId !== 'string' || !raw.teamId.trim()) return null;
  if (typeof raw.role !== 'string' || !AUTHORITY_ROLES.has(raw.role)) return null;
  if (raw.memberId !== undefined && raw.memberId !== null && typeof raw.memberId !== 'string') return null;
  const role = raw.role;
  const authorizable = raw.authorizable === true;
  const rawMode = typeof raw.leaderMode === 'string' ? raw.leaderMode : '';
  const modeValid = raw.leaderModeValid === true && MODES.has(rawMode);
  const mode = modeValid ? rawMode : 'invalid';
  return {
    sessionId: raw.sessionId,
    teamId: raw.teamId,
    role,
    memberId: typeof raw.memberId === 'string' ? raw.memberId : '',
    authorizable,
    code: typeof raw.code === 'string' ? raw.code : '',
    leaderMode: modeValid ? mode : 'invalid',
    leaderModeValid: modeValid,
    leaderModeRevision: Number.isFinite(raw.leaderModeRevision) ? raw.leaderModeRevision : null,
    toolPolicyRevision: Number.isFinite(raw.toolPolicyRevision) ? raw.toolPolicyRevision : null,
    leaderEpoch: Number.isFinite(raw.leaderEpoch) ? raw.leaderEpoch : null,
    commanderWhitelist: Array.isArray(raw.commanderWhitelist) ? raw.commanderWhitelist.filter((x) => typeof x === 'string') : null,
    heroToolBlacklist: Array.isArray(raw.heroToolBlacklist) ? raw.heroToolBlacklist.filter((x) => typeof x === 'string') : null,
    visibleFixedTools: Array.isArray(raw.visibleFixedTools) ? raw.visibleFixedTools.filter((x) => typeof x === 'string') : null,
  };
}

export function evaluateLeaderTool(authority, toolName) {
  if (!authority) return { allowed: false, code: 'authority_unavailable', retryable: true, degraded: true };
  if (!authority.authorizable) return { allowed: false, code: authority.code && !['authorizable'].includes(authority.code) ? authority.code : 'authority_stale', retryable: true };
  if (!authority.leaderModeValid) return { allowed: false, code: 'leader_mode_state_invalid', retryable: false };
  if (authority.role !== 'leader') return { allowed: true, code: null };
  const name = String(toolName || '');
  if (authority.leaderMode === 'commander') {
    if (RUN_CODE_TOOLS.has(name)) return { allowed: false, code: 'commander-run-code-forbidden', retryable: false };
    if (authority.commanderWhitelist === null) return { allowed: false, code: 'authority_unknown', retryable: false, degraded: true };
    if (Array.isArray(authority.visibleFixedTools) && !matchesAny(authority.commanderWhitelist, name) && authority.visibleFixedTools.includes(name)) return { allowed: false, code: 'commander-tool-forbidden', retryable: false };
    if (!matchesAny(authority.commanderWhitelist, name)) return { allowed: false, code: 'commander-tool-forbidden', retryable: false };
    return { allowed: true, code: null };
  }
  if (authority.leaderMode === 'hero') {
    if (authority.heroToolBlacklist === null) return { allowed: false, code: 'authority_unknown', retryable: false, degraded: true };
    if (matchesAny(authority.heroToolBlacklist, name)) return { allowed: false, code: 'hero-tool-forbidden', retryable: false };
    return { allowed: true, code: null };
  }
  return { allowed: true, code: null };
}

function heroDenyNames(blacklist, inheritedNames) {
  const deny = new Set();
  for (const pattern of blacklist) {
    if (typeof pattern !== 'string' || !pattern) continue;
    if (pattern.endsWith('*') && pattern.length > 1) {
      const prefix = pattern.slice(0, -1);
      for (const name of inheritedNames) if (name.startsWith(prefix)) deny.add(name);
    } else {
      deny.add(pattern);
    }
  }
  return [...deny];
}

export function restrictFilterOf(authority, inheritedNames) {
  if (!authority || authority.role !== 'leader') return null;
  const names = Array.isArray(inheritedNames) ? inheritedNames.filter((n) => typeof n === 'string' && n.length > 0) : [];
  if (!authority.authorizable || !authority.leaderModeValid) return { allow: [] };
  if (authority.leaderMode === 'commander') {
    if (authority.commanderWhitelist === null) return { allow: [] };
    return { allow: names.filter((name) => !RUN_CODE_TOOLS.has(name) && matchesAny(authority.commanderWhitelist, name)) };
  }
  if (authority.leaderMode === 'hero') {
    if (authority.heroToolBlacklist === null) return { allow: [] };
    const deny = heroDenyNames(authority.heroToolBlacklist, names);
    return deny.length === 0 ? null : { deny };
  }
  return null;
}

export function restrictAllowList(authority, inheritedNames) {
  const filter = restrictFilterOf(authority, inheritedNames);
  if (filter === null) return null;
  if (Array.isArray(filter.allow)) return filter.allow;
  const names = Array.isArray(inheritedNames) ? inheritedNames.filter((n) => typeof n === 'string' && n.length > 0) : [];
  const denied = new Set(filter.deny);
  return names.filter((name) => !denied.has(name));
}

export function createLeaderModeSurface({ getAuthority, onWarning = undefined, isEnabled = true, inheritedNamesOf = undefined, canApply = undefined } = {}) {
  const applied = new Map();
  const counters = { synced: 0, restricted: 0, lifted: 0, denied: 0, failed: 0, stale: 0, skipped: 0 };
  const warn = (code, message) => { try { onWarning?.(code, message); } catch { /* diagnostics only */ } };
  const warned = new Set();
  const warnOnce = (code, message) => { if (warned.has(code)) return; warned.add(code); warn(code, message); };

  async function fetchAuthority(sessionId, agent = undefined) {
    if (!isEnabled || typeof getAuthority !== 'function') return null;
    try {
      const normalized = normalizeAuthority(await getAuthority(sessionId, agent));
      if (normalized && normalized.sessionId !== sessionId) {
        warnOnce('leader_mode_authority_identity_mismatch', 'leader mode authority session mismatch');
        return null;
      }
      return normalized;
    } catch (error) {
      warnOnce('leader_mode_authority_unavailable', 'leader mode authority unavailable: ' + (error?.code || error?.name || 'error'));
      return null;
    }
  }

  function inheritedNames(agent, fallback = []) {
    try {
      if (typeof inheritedNamesOf === 'function') {
        const names = inheritedNamesOf(agent);
        if (Array.isArray(names)) return names.filter((n) => typeof n === 'string');
      }
    } catch { /* ignore */ }
    return Array.isArray(fallback) ? fallback.filter((n) => typeof n === 'string') : [];
  }

  function sidOf(agent) {
    const id = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;
    return typeof id === 'string' && id ? id : '';
  }

  function lifecycleAllows(agent, sessionId) {
    if (typeof canApply !== 'function') return true;
    try { return canApply(agent, sessionId) !== false; } catch { return false; }
  }

  function skippedResult(reason) {
    counters.skipped += 1;
    return { applied: false, restricted: false, degraded: true, reason };
  }

  function liftEntry(sid, entry) {
    try { if (typeof entry?.lift === 'function') entry.lift(); } catch { /* best effort */ }
    if (sid) applied.delete(sid);
  }

  function lift(agent) {
    const sid = sidOf(agent);
    const entry = sid ? applied.get(sid) : null;
    if (!entry) return;
    liftEntry(sid, entry);
  }

  function forget(agent, sessionId = undefined) {
    const sid = sessionId || sidOf(agent);
    const entry = sid ? applied.get(sid) : null;
    if (!entry) return;
    if (agent && typeof agent === 'object' && entry.agent && entry.agent !== agent) return;
    liftEntry(sid, entry);
    counters.lifted += 1;
  }

  function clearApplied() {
    for (const [sid, entry] of [...applied]) {
      liftEntry(sid, entry);
      counters.lifted += 1;
    }
  }

  function applyAgent(agent, authority, inherited = undefined) {
    if (!agent || typeof agent !== 'object') return { applied: false, degraded: true, reason: 'agent_missing' };
    const sid = sidOf(agent) || authority?.sessionId || '';
    if (!lifecycleAllows(agent, sid)) return skippedResult('session_disposed');
    const filter = restrictFilterOf(authority, inherited ?? inheritedNames(agent));
    if (filter === null) { lift(agent); counters.lifted += 1; return { applied: true, restricted: false, allow: null }; }
    const tools = agent?.ctx?.tools;
    const prev = sid ? applied.get(sid) : null;
    const signature = JSON.stringify({ mode: authority?.leaderMode, valid: authority?.leaderModeValid, filter, rev: authority?.toolPolicyRevision, epoch: authority?.leaderEpoch });
    if (prev && prev.agent === agent && prev.signature === signature && prev.restricted === true) return { applied: true, restricted: true, allow: prev.allow, filter: prev.filter, cached: true };
    lift(agent);
    if (typeof tools?.restrict !== 'function') {
      counters.failed += 1;
      warnOnce('leader_mode_restrict_failed', 'leader mode restrict unavailable: tools.restrict missing; execution-layer denial stays effective');
      return { applied: false, restricted: false, degraded: true, reason: 'tools_restrict_unavailable' };
    }
    try {
      const liftFn = tools.restrict(filter);
      counters.restricted += 1;
      if (!lifecycleAllows(agent, sid)) {
        try { if (typeof liftFn === 'function') liftFn(); } catch { /* best effort */ }
        counters.lifted += 1;
        return skippedResult('session_disposed');
      }
      if (sid) applied.set(sid, { signature, restricted: true, allow: Array.isArray(filter.allow) ? filter.allow : null, filter, agent, lift: typeof liftFn === 'function' ? liftFn : null });
      return { applied: true, restricted: true, allow: Array.isArray(filter.allow) ? filter.allow : null, filter };
    } catch (error) {
      counters.failed += 1;
      if (!lifecycleAllows(agent, sid)) return skippedResult('session_disposed');
      warnOnce('leader_mode_restrict_failed', 'leader mode restrict failed: ' + (error?.message || error));
      return { applied: false, restricted: false, degraded: true, reason: 'restrict_failed', allow: names };
    }
  }

  async function sync(agent, sessionId = undefined) {
    const sid = sessionId || sidOf(agent);
    if (!sid) return { applied: false, degraded: true };
    counters.synced += 1;
    const authority = await fetchAuthority(sid, agent);
    if (!lifecycleAllows(agent, sid)) return skippedResult('session_disposed');
    return applyAgent(agent, authority);
  }

  async function assertAllowed(sessionId, toolName, agent = undefined, options = {}) {
    const authority = await fetchAuthority(sessionId, agent);
    if (options?.signal?.aborted) {
      counters.skipped += 1;
      throw new FailClosedError('cancelled', '请求已取消，操作未执行', { retryable: false, flags: ['leader-mode', 'cancelled'] });
    }
    const verdict = evaluateLeaderTool(authority, toolName);
    if (!verdict.allowed) {
      counters.denied += 1;
      const code = verdict.code || 'leader_tool_forbidden';
      throw new FailClosedError(code, denialMessage(code), { retryable: verdict.retryable === true, flags: ['leader-mode', code] });
    }
    if (agent && typeof agent === 'object' && !lifecycleAllows(agent, sessionId)) {
      counters.skipped += 1;
      throw new FailClosedError('authority_unknown', '授权主体已失效，操作未执行', { retryable: false, flags: ['leader-mode', 'session_disposed'] });
    }
    return verdict;
  }

  async function authorizeAndApply(sessionId, toolName, agent = undefined, options = {}) {
    const authority = await fetchAuthority(sessionId, agent);
    if (options?.signal?.aborted) {
      counters.skipped += 1;
      throw new FailClosedError('cancelled', '请求已取消，操作未执行', { retryable: false, flags: ['leader-mode', 'cancelled'] });
    }
    const verdict = evaluateLeaderTool(authority, toolName);
    if (!verdict.allowed) {
      counters.denied += 1;
      const code = verdict.code || 'leader_tool_forbidden';
      throw new FailClosedError(code, denialMessage(code), { retryable: verdict.retryable === true, flags: ['leader-mode', code] });
    }
    if (!lifecycleAllows(agent, sessionId)) {
      counters.skipped += 1;
      throw new FailClosedError('authority_unknown', '授权主体已失效，操作未执行', { retryable: false, flags: ['leader-mode', 'session_disposed'] });
    }
    counters.synced += 1;
    const applied = applyAgent(agent, authority);
    if (applied?.applied !== true && (applied?.reason === 'session_disposed' || applied?.reason === 'agent_missing')) {
      if (applied.reason === 'agent_missing') counters.skipped += 1;
      throw new FailClosedError('authority_unknown', '授权主体已失效，操作未执行', { retryable: false, flags: ['leader-mode', applied.reason] });
    }
    return { ...verdict, applied };
  }

  return { sync, assertAllowed, authorizeAndApply, evaluate: async (sessionId, toolName) => evaluateLeaderTool(await fetchAuthority(sessionId), toolName), applyAgent, lift, forget, clearApplied, fetchAuthority, counters, applied };
}
