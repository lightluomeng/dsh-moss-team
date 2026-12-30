import { AsyncLocalStorage } from 'node:async_hooks';

const MEMBER_NAME_PATTERN = /^(developer|analyst|reviewer)-[1-9][0-9]*$/;
const MAX_DYNAMIC_BINDINGS = 256;
const creationContext = new AsyncLocalStorage();

export function runWithMemberCreation(meta, fn) {
  const parentSessionId = typeof meta?.parentSessionId === 'string' && meta.parentSessionId ? meta.parentSessionId : null;
  const name = typeof meta?.name === 'string' && meta.name ? meta.name : null;
  if (!name) return fn();
  return creationContext.run({ parentSessionId, name }, fn);
}

function catalogNameForChild(rootSessionId, childSessionId, getAgents, ctx) {
  const rootAgent = findAgentForSession(rootSessionId, undefined, { getAgents, ctx });
  const session = rootAgent?.session;
  let events = [];
  try {
    if (typeof session?.snapshotEvents === 'function') events = session.snapshotEvents() ?? [];
    else if (typeof session?.ownEvents === 'function') events = session.ownEvents() ?? [];
  } catch { events = []; }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'subagent/catalog' && event.data?.childId === childSessionId && typeof event.data?.name === 'string' && event.data.name) return event.data.name;
  }
  return null;
}

export function isValidTeamMemberName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 32 && MEMBER_NAME_PATTERN.test(name);
}

export function memberIdentityOf(name) {
  const raw = typeof name === 'string' ? name.trim() : '';
  if (!raw) return null;
  const leaf = raw.split('/').filter(Boolean).pop() ?? '';
  const match = MEMBER_NAME_PATTERN.exec(leaf);
  if (!match) return null;
  return { role: match[1] === 'reviewer' ? 'reviewer' : 'member', memberId: leaf, roleName: match[1] };
}

function sessionIdOf(agent) {
  const id = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;
  return typeof id === 'string' && id ? id : null;
}

export function hasSubagentIdentity(agent) {
  const header = agent?.session?.header;
  if (header?.origin === 'subagent') return true;
  if (typeof header?.parentSession === 'string' && header.parentSession) return true;
  if (typeof header?.parentSessionId === 'string' && header.parentSessionId) return true;
  const headerDepth = Number(header?.delegationDepth ?? 0);
  if (Number.isFinite(headerDepth) && headerDepth > 0) return true;
  if (typeof agent?.parentSessionId === 'string' && agent.parentSessionId) return true;
  const runtimeDepth = Number(agent?.options?.subagentDepth ?? 0);
  return Number.isFinite(runtimeDepth) && runtimeDepth > 0;
}

export function findAgentForSession(sessionId, exec, { getAgents = undefined, ctx = undefined } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  if (exec?.agent && sessionIdOf(exec.agent) === sessionId) return exec.agent;
  if (exec && exec.agent === undefined && sessionIdOf(exec) === sessionId && (exec.session || exec.ctx)) return exec;
  const candidates = [];
  try { candidates.push(typeof getAgents === 'function' ? getAgents() : undefined); } catch { /* ignore */ }
  try { candidates.push(ctx?.get?.('agents')); } catch { /* ignore */ }
  try { candidates.push(ctx?.agents); } catch { /* ignore */ }
  for (const agents of candidates) {
    if (!agents) continue;
    try {
      if (typeof agents.get === 'function') {
        const hit = agents.get(sessionId);
        if (hit) return hit;
      }
    } catch { /* list fallback */ }
    try {
      if (typeof agents.list === 'function') {
        const hit = (agents.list() ?? []).find((item) => sessionIdOf(item) === sessionId);
        if (hit) return hit;
      }
    } catch { /* ignore */ }
  }
  return null;
}

export function createMemberBindingResolver({ ctx, getAgents = undefined, bootstrap, resolveRootBinding, activateMember = undefined, onWarning = undefined, maxBindings = MAX_DYNAMIC_BINDINGS } = {}) {
  if (typeof bootstrap !== 'function') throw new Error('member binding resolver requires bootstrap');
  if (typeof resolveRootBinding !== 'function') throw new Error('member binding resolver requires resolveRootBinding');
  const cache = new Map();
  const inFlight = new Map();
  const warned = new Set();
  const counters = { resolved: 0, bound: 0, failed: 0, activationFailed: 0, skippedRoot: 0, skippedUnknownRole: 0, coalesced: 0, forgotten: 0 };

  const warnOnce = (code, message) => {
    const key = code + ':' + message;
    if (warned.has(key)) return;
    warned.add(key);
    try { onWarning?.(code, message); } catch { /* diagnostics only */ }
  };

  const service = (name) => {
    try {
      const hit = typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
      if (hit !== undefined && hit !== null) return hit;
    } catch { /* optional service lookup */ }
    try { return ctx?.[name]; } catch { return undefined; }
  };

  async function resolve(sessionId, exec = {}) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    if (cache.has(sessionId)) return cache.get(sessionId);
    if (inFlight.has(sessionId)) { counters.coalesced += 1; return inFlight.get(sessionId); }
    const pending = (async () => {
      const subagents = service('subagents');
      if (!subagents || typeof subagents.rootOf !== 'function') return null;
      const agent = findAgentForSession(sessionId, exec, { getAgents, ctx });
      if (!agent) return null;
      let root = null;
      try { root = subagents.rootOf(agent); } catch { root = null; }
      if (root === agent) { counters.skippedRoot += 1; return null; }
      const header = agent.session?.header ?? {};
      const parentSessionId = typeof header.parentSession === 'string' && header.parentSession
        ? header.parentSession
        : (typeof header.parentSessionId === 'string' && header.parentSessionId ? header.parentSessionId : null);
      let rootSessionId = root ? sessionIdOf(root) : null;
      if (!rootSessionId) {
        let cursor = parentSessionId;
        const visited = new Set();
        let hops = 0;
        while (cursor && !visited.has(cursor) && hops < 8) {
          visited.add(cursor);
          hops += 1;
          let parentHeader = findAgentForSession(cursor, undefined, { getAgents, ctx })?.session?.header ?? null;
          if (!parentHeader) {
            try { parentHeader = service('sessions')?.get?.(cursor)?.header ?? null; } catch { parentHeader = null; }
          }
          if (!parentHeader) break;
          const parentIsChild = parentHeader.origin === 'subagent' || Number(parentHeader.delegationDepth ?? 0) > 0;
          if (!parentIsChild) { rootSessionId = cursor; break; }
          cursor = parentHeader.parentSession ?? parentHeader.parentSessionId ?? null;
        }
        if (!rootSessionId && parentSessionId) rootSessionId = parentSessionId;
      }
      if (!rootSessionId) return null;
      let name = null;
      try { name = subagents.namesOf?.(agent)?.self ?? null; } catch { name = null; }
      if (!name) name = catalogNameForChild(rootSessionId, sessionId, getAgents, ctx);
      if (!name) {
        const creation = creationContext.getStore();
        if (creation && creation.name && (!creation.parentSessionId || creation.parentSessionId === parentSessionId)) name = creation.name;
      }
      name ??= agent.name ?? agent.options?.name ?? agent.options?.agentName ?? header.name ?? null;
      const identity = memberIdentityOf(name);
      if (!identity) { counters.skippedUnknownRole += 1; warnOnce('member_binding_role_unknown', 'member session name does not map to developer/analyst/reviewer-<n>; dmt tools stay hidden'); return null; }
      const rootAgent = root ?? findAgentForSession(rootSessionId, undefined, { getAgents, ctx });
      let rootBinding;
      try { rootBinding = await resolveRootBinding(rootSessionId, rootAgent); } catch { rootBinding = null; }
      if (!rootBinding || rootBinding.managed !== true || rootBinding.role !== 'leader' || typeof rootBinding.teamId !== 'string' || !rootBinding.teamId) return null;
      let body;
      try {
        body = await bootstrap([{ sessionId, teamId: rootBinding.teamId, role: identity.role, memberId: identity.memberId }]);
      } catch (error) {
        counters.failed += 1;
        warnOnce('member_binding_failed', 'member Host binding failed: ' + String(error?.message ?? error).slice(0, 160));
        return null;
      }
      if (!body || typeof body !== 'object' || !body.sessionTokens || typeof body.sessionTokens[sessionId] !== 'string' || !body.sessionTokens[sessionId]) {
        counters.failed += 1;
        warnOnce('member_binding_failed', 'member Host binding returned no session token');
        return null;
      }
      if (typeof activateMember === 'function') {
        const rosterRole = identity.roleName === 'analyst' ? 'analyst' : identity.roleName === 'reviewer' ? 'reviewer' : 'member';
        try {
          const activated = await activateMember({ sessionId, teamId: rootBinding.teamId, memberId: identity.memberId, role: rosterRole, rootSessionId });
          if (activated === false) {
            counters.activationFailed += 1;
            warnOnce('member_activation_failed', 'member roster activation rejected');
          }
        } catch (error) {
          counters.activationFailed += 1;
          warnOnce('member_activation_failed', 'member roster activation failed: ' + String(error?.message ?? error).slice(0, 160));
        }
      }
      const binding = Object.freeze({
        managed: true, teamId: rootBinding.teamId, role: identity.role, memberId: identity.memberId,
        dynamicMember: true, parentSessionId: rootSessionId,
      });
      cache.set(sessionId, binding);
      if (cache.size > maxBindings) cache.delete(cache.keys().next().value);
      counters.bound += 1;
      return binding;
    })();
    inFlight.set(sessionId, pending);
    try { return await pending; } finally { inFlight.delete(sessionId); counters.resolved += 1; }
  }

  function forget(sessionId) {
    if (typeof sessionId !== 'string') return false;
    const removed = cache.delete(sessionId);
    if (removed) counters.forgotten += 1;
    return removed;
  }

  function peek(sessionId) {
    return cache.get(sessionId) ?? null;
  }

  function dispose() {
    cache.clear();
    inFlight.clear();
  }

  return { resolve, forget, peek, dispose, counters: () => ({ ...counters, cached: cache.size, inFlight: inFlight.size }) };
}
