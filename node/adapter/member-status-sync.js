import crypto from 'node:crypto';
import { memberIdentityOf } from './member-bindings.js';

const DEFAULT_INTERVAL_MS = 45000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const CAS_RETRYABLE = /(revision|epoch|stale|conflict)/i;

function identityOrNull(value) {
  return memberIdentityOf(typeof value === 'string' ? value : '');
}

function rosterRoleOf(roleName) {
  if (roleName === 'analyst') return 'analyst';
  if (roleName === 'reviewer') return 'reviewer';
  return 'member';
}

function iterableList(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value[Symbol.iterator] === 'function') {
    try { return [...value]; } catch { return []; }
  }
  return [];
}

function extractEpoch(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const direct = payload.leaderEpoch;
  if (Number.isInteger(direct)) return direct;
  const nested = payload.leader?.leaderEpoch;
  return Number.isInteger(nested) ? nested : null;
}

function errorSummary(error) {
  return String(error?.code ?? error?.message ?? error ?? 'member_sync_error').slice(0, 160);
}

export function buildMemberTruth({ leaderSessionId = '', descendants = [], liveMembers = [], archivedSessionIds = [], treeAvailable = true } = {}) {
  const archived = new Set(iterableList(archivedSessionIds).filter((id) => typeof id === 'string' && id));
  const members = new Map();
  const presentSessionIds = new Set();
  const diagnosticSessionIds = new Set();
  for (const entry of Array.isArray(descendants) ? descendants : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = typeof entry.id === 'string' ? entry.id : '';
    if (!id || archived.has(id)) continue;
    if (entry.kind === 'diagnostic') {
      presentSessionIds.add(id);
      diagnosticSessionIds.add(id);
      continue;
    }
    if (entry.kind !== 'child' && entry.kind !== undefined) continue;
    presentSessionIds.add(id);
    if (entry.mode !== 'continuable') continue;
    const direct = entry.parentId === leaderSessionId || entry.depth === 1;
    if (!direct) continue;
    const name = typeof entry.path === 'string' && entry.path ? entry.path : (typeof entry.name === 'string' ? entry.name : '');
    const identity = identityOrNull(name);
    if (!identity) continue;
    members.set(id, { sessionId: id, memberId: identity.memberId, roleName: identity.roleName, rosterRole: rosterRoleOf(identity.roleName) });
  }
  for (const entry of Array.isArray(liveMembers) ? liveMembers : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = typeof entry.sessionId === 'string' ? entry.sessionId : '';
    if (!id || id === leaderSessionId || archived.has(id)) continue;
    if (diagnosticSessionIds.has(id)) continue;
    const identity = identityOrNull(typeof entry.name === 'string' ? entry.name : '');
    if (!identity) continue;
    presentSessionIds.add(id);
    members.set(id, { sessionId: id, memberId: identity.memberId, roleName: identity.roleName, rosterRole: rosterRoleOf(identity.roleName) });
  }
  return { members, presentSessionIds, diagnosticSessionIds, archivedSessionIds: archived, treeAvailable: treeAvailable !== false };
}

export function planMemberRosterSync({ collaboration = null, truth = null, goneSessionIds = [] } = {}) {
  const collab = collaboration && typeof collaboration === 'object' ? collaboration : null;
  const rosterRevision = collab && Number.isInteger(collab.rosterRevision) ? collab.rosterRevision : null;
  const leaderEpoch = extractEpoch(collab);
  if (!collab || rosterRevision === null || leaderEpoch === null || !Array.isArray(collab.members)) {
    return { ok: false, error: { code: 'collaboration_invalid', message: 'collaboration roster missing revision/epoch/members' } };
  }
  const gone = new Set(iterableList(goneSessionIds).filter((id) => typeof id === 'string' && id));
  const truthMembers = truth && truth.members instanceof Map ? truth.members : new Map();
  const diagnosticIds = truth && truth.diagnosticSessionIds instanceof Set ? truth.diagnosticSessionIds : new Set();
  const treeAvailable = !truth || truth.treeAvailable !== false;
  const roster = collab.members.filter((member) => member && typeof member === 'object' && typeof member.memberId === 'string' && member.memberId);
  const allMembers = new Map(roster.map((member) => [member.memberId, member]));
  const activeSessionsOf = (member) => Array.isArray(member?.activeSessionIds) ? member.activeSessionIds.filter((id) => typeof id === 'string' && id) : [];
  const staleFor = (memberId, sessionId) => {
    if (gone.has(sessionId)) return true;
    const truthEntry = truthMembers.get(sessionId);
    if (truthEntry) return truthEntry.memberId !== memberId;
    if (diagnosticIds.has(sessionId)) return false;
    if (!treeAvailable) return false;
    return true;
  };
  const unbind = [];
  const readyClearCandidates = [];
  const skippedArchived = [];
  const staleByMember = new Map();
  for (const member of roster) {
    const sessionIds = activeSessionsOf(member);
    for (const sessionId of sessionIds) {
      if (!staleFor(member.memberId, sessionId)) continue;
      if (member.status === 'archived') {
        skippedArchived.push({ memberId: member.memberId, sessionId, reason: 'member_archived' });
        continue;
      }
      unbind.push({ memberId: member.memberId, sessionId });
      if (!staleByMember.has(member.memberId)) staleByMember.set(member.memberId, []);
      staleByMember.get(member.memberId).push(sessionId);
    }
  }
  for (const [memberId, sessionIds] of staleByMember) readyClearCandidates.push({ memberId, sessionId: sessionIds[0] });
  const remainingSessionsOf = (member) => {
    const stale = new Set(unbind.filter((item) => item.memberId === member.memberId).map((item) => item.sessionId));
    return activeSessionsOf(member).filter((id) => !stale.has(id));
  };
  const bind = [];
  let unchangedCount = 0;
  for (const entry of truthMembers.values()) {
    const existing = allMembers.get(entry.memberId);
    if (existing && existing.status === 'archived') {
      skippedArchived.push({ memberId: entry.memberId, sessionId: entry.sessionId, reason: 'member_archived' });
      continue;
    }
    if (existing) {
      const remaining = remainingSessionsOf(existing);
      if (existing.role === entry.rosterRole && remaining.includes(entry.sessionId)) {
        unchangedCount += 1;
        continue;
      }
      bind.push({
        memberId: entry.memberId,
        name: typeof existing.name === 'string' && existing.name ? existing.name : entry.memberId,
        role: entry.rosterRole,
        sessionId: entry.sessionId,
      });
    } else {
      bind.push({ memberId: entry.memberId, name: entry.memberId, role: entry.rosterRole, sessionId: entry.sessionId });
    }
  }
  return { ok: true, rosterRevision, leaderEpoch, unbind, readyClearCandidates, bind, skippedArchived, unchangedCount };
}

export function createMemberStatusSync({
  ctx = null,
  config = {},
  baseUrl = '',
  ownerToken = '',
  getOwnerToken = undefined,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  listTeams = undefined,
  getLiveMembers = undefined,
  getArchivedSessionIds = undefined,
  forgetLocalSession = undefined,
  warn = () => {},
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
} = {}) {
  const enabled = config.memberHeartbeatEnabled !== false;
  const intervalMs = Number.isFinite(config.memberHeartbeatIntervalMs) && config.memberHeartbeatIntervalMs >= 10 ? Math.floor(config.memberHeartbeatIntervalMs) : DEFAULT_INTERVAL_MS;
  const requestTimeoutMs = Number.isFinite(config.memberHeartbeatRequestTimeoutMs) && config.memberHeartbeatRequestTimeoutMs >= 100 ? Math.floor(config.memberHeartbeatRequestTimeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS;
  const rootUrl = String(baseUrl ?? '').replace(/\/+$/, '');
  const serviceOf = (name) => {
    try { const hit = typeof ctx?.get === 'function' ? ctx.get(name) : undefined; if (hit !== undefined && hit !== null) return hit; } catch { /* optional */ }
    try { return ctx?.[name]; } catch { return undefined; }
  };
  const tokenNow = () => {
    try { const value = typeof getOwnerToken === 'function' ? getOwnerToken() : ownerToken; return typeof value === 'string' ? value.trim() : ''; } catch { return ''; }
  };
  const counters = { ticks: 0, teams: 0, syncAttempted: 0, syncOk: 0, syncFailed: 0, errors: 0, unbound: 0, bound: 0, readyCleared: 0 };
  let timer = null;
  let started = false;
  let stopped = false;
  let tickInFlight = false;
  let lastRunAt = null;
  let lastError = null;
  const teamInFlight = new Map();
  const activeControllers = new Set();
  const lastByTeam = new Map();

  const requestJson = async (pathname, method = 'GET', body = undefined, signal = undefined, ownerSessionId = '') => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    timeout?.unref?.();
    const forwardAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener?.('abort', forwardAbort, { once: true });
    }
    try {
      const headers = { authorization: 'Bearer ' + tokenNow(), accept: 'application/json' };
      if (typeof ownerSessionId === 'string' && ownerSessionId) headers['x-moss-owner-session-id'] = ownerSessionId;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetchImpl(rootUrl + pathname, {
        method, headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      let payload = null;
      try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
      return { status: response.status, ok: response.ok === true, payload };
    } finally {
      clearTimeout(timeout);
      try { signal?.removeEventListener?.('abort', forwardAbort); } catch { /* best effort */ }
    }
  };

  const fetchCollab = async (teamId, leaderSessionId, signal) => {
    let response;
    try {
      response = await requestJson(`/v1/teams/${encodeURIComponent(teamId)}/collaboration`, 'GET', undefined, signal, leaderSessionId);
    } catch (error) {
      return { ok: false, error: { code: 'collaboration_unavailable', message: errorSummary(error) } };
    }
    if (response.status === 403) return { ok: false, forbidden: true, error: { code: 'member_sync_forbidden', status: 403, message: 'leader is not authorized for team roster' } };
    const payload = response.payload;
    const epoch = extractEpoch(payload);
    if (!response.ok || !payload || typeof payload !== 'object' || !Array.isArray(payload.members) || !Number.isInteger(payload.rosterRevision) || epoch === null) {
      return { ok: false, error: { code: 'collaboration_invalid', status: response.status, message: 'collaboration roster unavailable or malformed' } };
    }
    return { ok: true, payload, rosterRevision: payload.rosterRevision, leaderEpoch: epoch };
  };

  const syncTeam = async ({ teamId, leaderSessionId, goneSessionIds = [], reason = 'heartbeat', resetMembers = false, signal = undefined } = {}) => {
    if (!enabled) return { ok: true, skipped: true, reason: 'disabled', teamId };
    if (stopped) return { ok: true, skipped: true, reason: 'disposed', teamId };
    if (typeof teamId !== 'string' || !teamId || typeof leaderSessionId !== 'string' || !leaderSessionId) {
      return { ok: false, teamId, error: { code: 'invalid_target', message: 'teamId and leaderSessionId are required' } };
    }
    if (!tokenNow()) return { ok: false, teamId, leaderSessionId, error: { code: 'member_sync_unavailable', message: 'owner token unavailable' } };
    if (typeof fetchImpl !== 'function') return { ok: false, teamId, leaderSessionId, error: { code: 'member_sync_unavailable', message: 'fetch unavailable' } };
    let initial = await fetchCollab(teamId, leaderSessionId, signal);
    if (initial.forbidden) {
      lastError = 'member_sync_forbidden';
      warn('member_sync_forbidden', `leader ${leaderSessionId.slice(0, 24)} is not current leader for team ${teamId}`);
      return { ok: false, forbidden: true, teamId, leaderSessionId, error: initial.error };
    }
    if (!initial.ok) {
      lastError = initial.error?.code ?? 'collaboration_invalid';
      warn('member_sync_collaboration_failed', `${teamId}: ${initial.error?.message ?? 'unavailable'}`);
      return { ok: false, teamId, leaderSessionId, error: initial.error };
    }
    const archived = [];
    if (resetMembers) {
      for (let round = 0; round < 50 && !stopped; round += 1) {
        const fresh = await fetchCollab(teamId, leaderSessionId, signal);
        if (fresh.forbidden) {
          lastError = 'member_sync_forbidden';
          warn('member_sync_forbidden', `leader ${leaderSessionId.slice(0, 24)} is not current leader for team ${teamId}`);
          return { ok: false, forbidden: true, teamId, leaderSessionId, error: fresh.error };
        }
        if (!fresh.ok) {
          lastError = fresh.error?.code ?? 'collaboration_invalid';
          warn('member_sync_collaboration_failed', `${teamId}: ${fresh.error?.message ?? 'unavailable'}`);
          return { ok: false, teamId, leaderSessionId, error: fresh.error };
        }
        initial = fresh;
        const active = fresh.payload.members.filter((row) => row && typeof row.memberId === 'string' && row.memberId && (!row.status || row.status === 'active'));
        if (active.length === 0) break;
        const target = active[0];
        let archivedThis = false;
        for (let attempt = 0; attempt < 3 && !archivedThis && !stopped; attempt += 1) {
          const latest = attempt === 0 ? fresh : await fetchCollab(teamId, leaderSessionId, signal);
          if (latest.forbidden) {
            lastError = 'member_sync_forbidden';
            return { ok: false, forbidden: true, teamId, leaderSessionId, error: latest.error };
          }
          if (!latest.ok) break;
          initial = latest;
          let response;
          try {
            response = await requestJson(`/v1/teams/${encodeURIComponent(teamId)}/collaboration/members/archive`, 'POST', {
              memberId: target.memberId, expectedRosterRevision: latest.rosterRevision, expectedLeaderEpoch: latest.leaderEpoch,
              commandId: 'member-reset-archive-' + crypto.randomUUID(),
            }, signal, leaderSessionId);
          } catch (error) { warn('member_reset_archive_failed', `${teamId}: ${errorSummary(error)}`); break; }
          if (response.status === 403) {
            lastError = 'member_sync_forbidden';
            return { ok: false, forbidden: true, teamId, leaderSessionId, error: { code: 'member_sync_forbidden', status: 403 } };
          }
          if (response.ok && response.payload?.ok === true) { archived.push(target.memberId); archivedThis = true; break; }
          const code = String(response.payload?.error?.code ?? response.status);
          if (response.status === 409 && CAS_RETRYABLE.test(code)) continue;
          warn('member_reset_archive_failed', `${teamId}: ${target.memberId} ${code.slice(0, 64)}`);
          break;
        }
        if (!archivedThis) break;
      }
    }
    let descendants = [];
    let treeAvailable = true;
    const subagents = serviceOf('subagents');
    if (!subagents || typeof subagents.listDescendants !== 'function') {
      treeAvailable = false;
      warn('member_sync_tree_unavailable', `${teamId}: subagents.listDescendants unavailable`);
    } else {
      try {
        const listed = await subagents.listDescendants(leaderSessionId, signal);
        descendants = Array.isArray(listed) ? listed : [];
      } catch (error) {
        treeAvailable = false;
        warn('member_sync_tree_unavailable', `${teamId}: ${errorSummary(error)}`);
      }
    }
    let liveMembers = [];
    try {
      const listed = typeof getLiveMembers === 'function' ? await getLiveMembers(leaderSessionId) : [];
      liveMembers = Array.isArray(listed) ? listed : [];
    } catch (error) {
      warn('member_sync_live_unavailable', `${teamId}: ${errorSummary(error)}`);
    }
    let archivedSessionIds = [];
    try {
      const listed = typeof getArchivedSessionIds === 'function' ? await getArchivedSessionIds() : [];
      archivedSessionIds = iterableList(listed);
    } catch { archivedSessionIds = []; }
    const truth = buildMemberTruth({ leaderSessionId, descendants, liveMembers, archivedSessionIds, treeAvailable });
    const plan = planMemberRosterSync({ collaboration: initial.payload, truth, goneSessionIds });
    if (!plan.ok) {
      warn('member_sync_plan_failed', `${teamId}: ${plan.error?.message ?? 'invalid collaboration'}`);
      return { ok: false, teamId, leaderSessionId, error: plan.error };
    }
    const result = {
      ok: true, teamId, leaderSessionId, reason, treeAvailable,
      unbindPlanned: plan.unbind.length, bindPlanned: plan.bind.length,
      unbound: [], bound: [], readyCleared: [], archived, skippedArchived: [...plan.skippedArchived],
      errors: [], warnings: [],
    };
    if (!treeAvailable && goneSessionIds.length === 0) result.warnings.push('tree_unavailable_unbind_skipped');
    let forbidden = false;
    const forget = (sessionId) => { try { forgetLocalSession?.(sessionId); } catch { /* best effort */ } };

    for (const item of plan.readyClearCandidates) {
      if (forbidden || stopped) break;
      try {
        let cleared = false;
        let casExhausted = null;
        for (let attempt = 0; attempt < 3 && !cleared && !forbidden && !stopped; attempt += 1) {
          casExhausted = null;
          const fresh = await fetchCollab(teamId, leaderSessionId, signal);
          if (fresh.forbidden) { forbidden = true; result.error = fresh.error; break; }
          if (!fresh.ok) { result.warnings.push('ready_clear_refresh_failed:' + (fresh.error?.code ?? 'unknown')); break; }
          const member = fresh.payload.members.find((row) => row && row.memberId === item.memberId);
          if (!member || member.status === 'archived') break;
          const active = Array.isArray(member.activeSessionIds) ? member.activeSessionIds.filter((id) => typeof id === 'string' && id) : [];
          const sessionId = active.includes(item.sessionId) ? item.sessionId : active[0];
          if (!sessionId) break;
          let readyRes;
          try {
            readyRes = await requestJson(`/v1/teams/${encodeURIComponent(teamId)}/members/ready-to-rest?memberId=${encodeURIComponent(item.memberId)}&sessionId=${encodeURIComponent(sessionId)}`, 'GET', undefined, signal, leaderSessionId);
          } catch (error) { result.warnings.push('ready_clear_get_failed:' + errorSummary(error)); break; }
          if (readyRes.status === 403) { forbidden = true; result.error = { code: 'member_sync_forbidden', status: 403 }; break; }
          if (!readyRes.ok || readyRes.payload?.readyToRest !== true) break;
          let response;
          try {
            response = await requestJson(`/v1/teams/${encodeURIComponent(teamId)}/members/ready-to-rest`, 'POST', {
              memberId: item.memberId, sessionId, ready: false,
              expectedRosterRevision: fresh.rosterRevision, expectedLeaderEpoch: fresh.leaderEpoch,
            }, signal, leaderSessionId);
          } catch (error) { result.warnings.push('ready_clear_post_failed:' + errorSummary(error)); break; }
          if (response.status === 403) { forbidden = true; result.error = { code: 'member_sync_forbidden', status: 403 }; break; }
          if (response.ok && response.payload?.ok === true) {
            result.readyCleared.push({ memberId: item.memberId, sessionId });
            cleared = true;
            break;
          }
          const code = String(response.payload?.error?.code ?? response.status);
          if (response.status === 409 && CAS_RETRYABLE.test(code)) { casExhausted = code; continue; }
          result.warnings.push('ready_clear_failed:' + code.slice(0, 64));
          break;
        }
        if (!cleared && !forbidden && !stopped && casExhausted) result.warnings.push('ready_clear_failed:' + casExhausted.slice(0, 64));
      } catch (error) {
        result.warnings.push('ready_clear_failed:' + errorSummary(error));
      }
    }

    for (const action of plan.unbind) {
      if (forbidden || stopped) break;
      let done = false;
      let lastCode = null;
      for (let attempt = 0; attempt < 3 && !done && !forbidden && !stopped; attempt += 1) {
        const fresh = await fetchCollab(teamId, leaderSessionId, signal);
        if (fresh.forbidden) { forbidden = true; result.error = fresh.error; break; }
        if (!fresh.ok) { result.errors.push({ action: 'unbind', memberId: action.memberId, sessionId: action.sessionId, code: fresh.error?.code ?? 'collaboration_invalid' }); lastCode = 'recorded'; break; }
        const member = fresh.payload.members.find((row) => row && row.memberId === action.memberId);
        const active = Array.isArray(member?.activeSessionIds) ? member.activeSessionIds : [];
        if (!member || !active.includes(action.sessionId)) { forget(action.sessionId); done = true; break; }
        if (member.status === 'archived') {
          result.skippedArchived.push({ memberId: action.memberId, sessionId: action.sessionId, reason: 'member_archived' });
          forget(action.sessionId);
          done = true;
          break;
        }
        let response;
        try {
          response = await requestJson(`/v1/teams/${encodeURIComponent(teamId)}/collaboration/members/session/unbind`, 'POST', {
            memberId: action.memberId, sessionId: action.sessionId,
            expectedRosterRevision: fresh.rosterRevision, expectedLeaderEpoch: fresh.leaderEpoch,
            commandId: 'member-heartbeat-unbind-' + crypto.randomUUID(),
          }, signal, leaderSessionId);
        } catch (error) {
          result.errors.push({ action: 'unbind', memberId: action.memberId, sessionId: action.sessionId, code: errorSummary(error) });
          lastCode = 'recorded';
          break;
        }
        if (response.status === 403) { forbidden = true; result.error = { code: 'member_sync_forbidden', status: 403 }; break; }
        if (response.ok && response.payload?.ok === true) {
          result.unbound.push({ memberId: action.memberId, sessionId: action.sessionId });
          forget(action.sessionId);
          done = true;
          break;
        }
        const code = String(response.payload?.error?.code ?? response.status);
        if (response.status === 409 && CAS_RETRYABLE.test(code)) { lastCode = code; continue; }
        result.errors.push({ action: 'unbind', memberId: action.memberId, sessionId: action.sessionId, code: code.slice(0, 64) });
        lastCode = 'recorded';
        break;
      }
      if (!done && !forbidden && !stopped && lastCode !== 'recorded') {
        result.errors.push({ action: 'unbind', memberId: action.memberId, sessionId: action.sessionId, code: lastCode ?? 'cas_retry_exhausted' });
      }
    }

    for (const action of plan.bind) {
      if (forbidden || stopped) break;
      let done = false;
      let lastCode = null;
      for (let attempt = 0; attempt < 3 && !done && !forbidden && !stopped; attempt += 1) {
        const fresh = await fetchCollab(teamId, leaderSessionId, signal);
        if (fresh.forbidden) { forbidden = true; result.error = fresh.error; break; }
        if (!fresh.ok) { result.errors.push({ action: 'bind', memberId: action.memberId, sessionId: action.sessionId, code: fresh.error?.code ?? 'collaboration_invalid' }); lastCode = 'recorded'; break; }
        const existing = fresh.payload.members.find((row) => row && row.memberId === action.memberId);
        if (existing && existing.status === 'archived') {
          result.skippedArchived.push({ memberId: action.memberId, sessionId: action.sessionId, reason: 'member_archived' });
          done = true;
          break;
        }
        const active = Array.isArray(existing?.activeSessionIds) ? existing.activeSessionIds : [];
        if (existing && existing.role === action.role && active.includes(action.sessionId)) { done = true; break; }
        let response;
        try {
          response = await requestJson(`/v1/teams/${encodeURIComponent(teamId)}/collaboration/members/upsert`, 'POST', {
            memberId: action.memberId,
            name: existing && typeof existing.name === 'string' && existing.name ? existing.name : action.name,
            role: action.role, sessionId: action.sessionId,
            expectedRosterRevision: fresh.rosterRevision, expectedLeaderEpoch: fresh.leaderEpoch,
            commandId: 'member-heartbeat-upsert-' + crypto.randomUUID(),
          }, signal, leaderSessionId);
        } catch (error) {
          result.errors.push({ action: 'bind', memberId: action.memberId, sessionId: action.sessionId, code: errorSummary(error) });
          lastCode = 'recorded';
          break;
        }
        if (response.status === 403) { forbidden = true; result.error = { code: 'member_sync_forbidden', status: 403 }; break; }
        if (response.ok && response.payload?.ok === true) {
          result.bound.push({ memberId: action.memberId, role: action.role, sessionId: action.sessionId });
          done = true;
          break;
        }
        const code = String(response.payload?.error?.code ?? response.status);
        if (response.status === 409 && CAS_RETRYABLE.test(code)) { lastCode = code; continue; }
        if (/archived/i.test(code)) {
          result.skippedArchived.push({ memberId: action.memberId, sessionId: action.sessionId, reason: code.slice(0, 64) });
          done = true;
          break;
        }
        result.errors.push({ action: 'bind', memberId: action.memberId, sessionId: action.sessionId, code: code.slice(0, 64) });
        lastCode = 'recorded';
        break;
      }
      if (!done && !forbidden && !stopped && lastCode !== 'recorded') {
        result.errors.push({ action: 'bind', memberId: action.memberId, sessionId: action.sessionId, code: lastCode ?? 'cas_retry_exhausted' });
      }
    }

    if (forbidden) result.forbidden = true;
    result.ok = result.errors.length === 0 && !forbidden;
    if (!result.ok) lastError = forbidden ? 'member_sync_forbidden' : (result.errors[0]?.code ?? 'member_sync_failed');
    if (!result.ok && forbidden) warn('member_sync_forbidden', `${teamId}: leader is not authorized for team roster`);
    else if (!result.ok) warn('member_sync_failed', `${teamId}: ${result.errors.map((item) => item.code).join(',')}`);
    return result;
  };

  const tick = async () => {
    if (!enabled || stopped || tickInFlight) return { ok: true, skipped: true, reason: stopped ? 'disposed' : (!enabled ? 'disabled' : 'in_flight') };
    if (!tokenNow()) return { ok: true, skipped: true, reason: 'token_unavailable' };
    tickInFlight = true;
    counters.ticks += 1;
    try {
      let teams = [];
      try {
        const listed = typeof listTeams === 'function' ? await listTeams() : [];
        teams = Array.isArray(listed) ? listed : [];
      } catch (error) {
        counters.errors += 1;
        lastError = errorSummary(error);
        warn('member_heartbeat_list_failed', lastError);
        return { ok: false, error: lastError };
      }
      let ran = 0;
      for (const candidate of teams) {
        if (stopped) break;
        const teamId = typeof candidate?.teamId === 'string' ? candidate.teamId : '';
        const leaderSessionId = typeof candidate?.leaderSessionId === 'string' ? candidate.leaderSessionId : '';
        if (!teamId || !leaderSessionId || teamInFlight.has(teamId)) continue;
        const controller = new AbortController();
        activeControllers.add(controller);
        const run = (async () => {
          counters.syncAttempted += 1;
          counters.teams += 1;
          const out = await syncTeam({ teamId, leaderSessionId, reason: 'heartbeat', signal: controller.signal });
          if (out?.ok) counters.syncOk += 1; else counters.syncFailed += 1;
          counters.unbound += Array.isArray(out?.unbound) ? out.unbound.length : 0;
          counters.bound += Array.isArray(out?.bound) ? out.bound.length : 0;
          counters.readyCleared += Array.isArray(out?.readyCleared) ? out.readyCleared.length : 0;
          lastByTeam.set(teamId, { at: now(), ok: out?.ok === true, unbound: out?.unbound?.length ?? 0, bound: out?.bound?.length ?? 0, errors: out?.errors?.length ?? 0, treeAvailable: out?.treeAvailable !== false });
          return out;
        })();
        teamInFlight.set(teamId, run);
        try { await run; ran += 1; }
        catch (error) { counters.errors += 1; lastError = errorSummary(error); warn('member_heartbeat_team_failed', `${teamId}: ${lastError}`); }
        finally { teamInFlight.delete(teamId); activeControllers.delete(controller); }
      }
      lastRunAt = now();
      return { ok: true, teams: ran };
    } finally {
      tickInFlight = false;
    }
  };

  const start = () => {
    if (!enabled || stopped || started) return false;
    started = true;
    timer = setIntervalImpl(() => { void tick(); }, intervalMs);
    timer?.unref?.();
    return true;
  };

  const stop = () => {
    started = false;
    if (timer !== null) {
      try { clearIntervalImpl(timer); } catch { /* best effort */ }
      timer = null;
    }
    for (const controller of activeControllers) { try { controller.abort(); } catch { /* best effort */ } }
    activeControllers.clear();
  };

  const runNow = async (target = undefined) => {
    if (!enabled) return { ok: true, skipped: true, reason: 'disabled' };
    if (stopped) return { ok: true, skipped: true, reason: 'disposed' };
    if (target && typeof target === 'object' && target.teamId && target.leaderSessionId) {
      const out = await syncTeam({ reason: 'manual', ...target });
      if (out?.ok) counters.syncOk += 1; else counters.syncFailed += 1;
      counters.unbound += out?.unbound?.length ?? 0;
      counters.bound += out?.bound?.length ?? 0;
      counters.readyCleared += out?.readyCleared?.length ?? 0;
      return out;
    }
    if (typeof target === 'string' && target) {
      let teams = [];
      try { teams = typeof listTeams === 'function' ? await listTeams() : []; } catch (error) { return { ok: false, error: { code: 'member_sync_list_failed', message: errorSummary(error) } }; }
      const team = Array.isArray(teams) ? teams.find((item) => item && item.teamId === target) : null;
      if (!team) return { ok: false, error: { code: 'team_not_found', message: 'no live leader session for team' } };
      return runNow({ teamId: team.teamId, leaderSessionId: team.leaderSessionId, reason: 'manual' });
    }
    return tick();
  };

  const status = () => ({
    enabled, intervalMs, requestTimeoutMs, started, stopped, running: tickInFlight,
    inFlightTeams: [...teamInFlight.keys()],
    counters: { ...counters },
    lastRunAt,
    lastError,
    teams: [...lastByTeam.entries()].map(([teamId, value]) => ({ teamId, ...value })),
  });

  const dispose = () => {
    stop();
    stopped = true;
    teamInFlight.clear();
    lastByTeam.clear();
  };

  start();

  return { enabled, intervalMs, start, stop, dispose, tick, runNow, syncTeam, status };
}
