import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,160}$/;

export function normalizeWorkspaceRoot(input, { fsImpl = fs } = {}) {
  if (typeof input !== 'string') throw workspaceError('invalid_workspace', 'workspace path must be a string');
  let raw = input.trim();
  if (!raw || raw.includes('\0')) throw workspaceError('invalid_workspace', 'workspace path is empty or invalid');
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) raw = raw.slice(1, -1).trim();
  if (!raw) throw workspaceError('invalid_workspace', 'workspace path is empty');
  let absolute = path.resolve(raw);
  let real = absolute;
  try {
    real = fsImpl.realpathSync.native(absolute);
  } catch {
    if (fsImpl.existsSync && !fsImpl.existsSync(absolute)) throw workspaceError('workspace_missing', 'workspace does not exist');
  }
  const stripped = real.length > path.parse(real).root.length ? real.replace(/[\\/]+$/, '') : real;
  return process.platform === 'win32' ? stripped.replace(/\//g, '\\') : stripped;
}

export function workspaceKeyOf(root) {
  const normalized = normalizeWorkspaceRoot(root);
  const replaced = normalized.replace(/\\/g, '/').replace(/\/+$/, '');
  return (process.platform === 'win32' ? replaced.toLowerCase() : replaced);
}

export function workspaceTeamIdOf(root) {
  const digest = crypto.createHash('sha256').update(workspaceKeyOf(root), 'utf8').digest('hex');
  return 'ws-' + digest.slice(0, 24);
}

export function isSessionTeamId(value) {
  return typeof value === 'string' && value.startsWith('session-') && value.length > 'session-'.length;
}

function workspaceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function sessionCacheFile({ dshHome, sessionCacheDir, sessionId } = {}) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  const home = dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const base = sessionCacheDir || path.join(home, 'storages', 'session_projcache', 'sessions');
  return path.join(base, sessionId + '.json');
}

export function readSessionWorkspace(sessionId, options = {}) {
  const file = sessionCacheFile({ ...options, sessionId });
  if (!file || !fs.existsSync(file)) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cwd = doc?.record?.identity?.cwd ?? doc?.identity?.cwd ?? doc?.cwd ?? doc?.record?.cwd ?? null;
    if (typeof cwd !== 'string' || !cwd.trim()) return null;
    return normalizeWorkspaceRoot(cwd);
  } catch {
    return null;
  }
}

const DEFAULT_CACHE_TTL_MS = 30000;
const DEFAULT_ERROR_BACKOFF_MS = 5000;
const MAX_ERROR_BACKOFF_MS = 60000;

export function createWorkspaceTeamService({ baseUrl, ownerToken, sessionId: defaultSessionId, fetchImpl = globalThis.fetch, cacheFile, dshHome, sessionCacheDir, resolveWorkspaceRoot, sessionIdentity = false, cacheTtlMs = DEFAULT_CACHE_TTL_MS, errorBackoffMs = DEFAULT_ERROR_BACKOFF_MS, maxErrorBackoffMs = MAX_ERROR_BACKOFF_MS, now = () => Date.now(), onDiagnostic = undefined } = {}) {
  if (typeof baseUrl !== 'string' || !baseUrl) throw workspaceError('invalid_config', 'baseUrl required');
  if (typeof ownerToken !== 'string' || !ownerToken) throw workspaceError('invalid_config', 'ownerToken required');
  const memory = new Map();
  const persisted = loadCache(cacheFile);
  const inFlight = new Map();
  const backoff = new Map();
  const pendingClaims = new Map();
  const ttlMs = Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const baseBackoffMs = Number.isFinite(errorBackoffMs) && errorBackoffMs > 0 ? errorBackoffMs : DEFAULT_ERROR_BACKOFF_MS;
  const maxBackoffMs = Number.isFinite(maxErrorBackoffMs) && maxErrorBackoffMs >= baseBackoffMs ? maxErrorBackoffMs : MAX_ERROR_BACKOFF_MS;
  const nowMs = () => { try { const value = Number(now()); return Number.isFinite(value) ? value : Date.now(); } catch { return Date.now(); } };
  const pendingClaimTtlMs = Math.max(1000, Math.min(60000, Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_CACHE_TTL_MS));
  const stats = { ensures: 0, cacheHits: 0, coalesced: 0, refusedOtherLeader: 0, refusedBindingMismatch: 0, backoffSkips: 0, failures: 0, invalidCacheEntries: 0, forgets: 0, lastEnsureCode: null };
  const diagnosticTimes = new Map();
  const diag = (event, detail, minIntervalMs = 1000) => {
    try {
      const at = nowMs();
      const last = diagnosticTimes.get(event) ?? -Infinity;
      if (at - last < minIntervalMs) return;
      diagnosticTimes.set(event, at);
      onDiagnostic?.(event, detail);
    } catch { /* diagnostics only */ }
  };
  const resolveRoot = async (sessionId, exec) => {
    if (typeof resolveWorkspaceRoot === 'function') {
      const result = await resolveWorkspaceRoot(sessionId, exec);
      return typeof result === 'string' && result.trim() ? normalizeWorkspaceRoot(result) : null;
    }
    return readSessionWorkspace(sessionId, { dshHome, sessionCacheDir });
  };
  const sessionTeams = sessionIdentity === true;
  const teamIdFor = (root, sid) => sessionTeams && isSessionTeamId(sid) ? sid : workspaceTeamIdOf(root);
  const cacheKeyFor = (key, sid) => sessionTeams && isSessionTeamId(sid) ? key + '|' + sid : key;
  const isFresh = (entry) => {
    if (!entry || typeof entry.leaderSessionId !== 'string' || !entry.leaderSessionId) return false;
    if (ttlMs === 0) return false;
    const age = nowMs() - (Number.isFinite(entry.verifiedAtMs) ? entry.verifiedAtMs : 0);
    return age >= 0 && age < ttlMs;
  };
  const leaderRefusal = (entry, sessionId, key) => {
    if (!entry || typeof entry.leaderSessionId !== 'string' || !entry.leaderSessionId || entry.leaderSessionId === sessionId) return false;
    stats.refusedOtherLeader += 1;
    diag('workspace_team_held_by_other', { teamId: entry.teamId, reason: 'bound_to_other_session' }, 60000);
    return true;
  };
  const pendingClaimError = (root, entry) => {
    const teamId = typeof entry?.teamId === 'string' && entry.teamId ? entry.teamId : null;
    const legacy = Boolean(teamId && teamId.startsWith('ws-'));
    const error = workspaceError('pending_claim', 'workspace already has a team owned by another session; explicit claim is required');
    error.status = 409;
    error.pendingClaim = {
      workspaceRoot: root,
      mode: legacy ? 'legacy' : 'session',
      candidates: teamId ? [{ teamId, leaderSessionId: typeof entry?.leaderSessionId === 'string' ? entry.leaderSessionId : null, legacy }] : [],
    };
    return error;
  };
  const rememberPendingClaim = (mapKey, error, leaderSessionId) => {
    if (sessionTeams) return;
    if (!error || !error.pendingClaim || !Array.isArray(error.pendingClaim.candidates) || error.pendingClaim.candidates.length === 0) return;
    pendingClaims.set(mapKey, { until: nowMs() + pendingClaimTtlMs, error, leaderSessionId: typeof leaderSessionId === 'string' ? leaderSessionId : null });
  };
  const cachedPendingClaim = (mapKey) => {
    const hit = pendingClaims.get(mapKey);
    if (!hit) return null;
    if (nowMs() >= hit.until) { pendingClaims.delete(mapKey); return null; }
    return hit.error;
  };
  const postEnsure = async (workspaceRoot, sessionId, key, expectedTeamId, createNew = false) => {
    const sid = sessionId || defaultSessionId;
    if (typeof sid !== 'string' || !SESSION_ID.test(sid)) throw workspaceError('invalid_session', 'sessionId required');
    const root = normalizeWorkspaceRoot(workspaceRoot);
    const rootKey = workspaceKeyOf(root);
    if (rootKey !== key) throw workspaceError('workspace_mismatch', 'workspace root changed during ensure');
    stats.ensures += 1;
    const response = await fetchImpl(String(baseUrl).replace(/\/+$/, '') + '/v1/workspace-teams/ensure', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ownerToken, 'x-moss-owner-session-id': sid, 'content-type': 'application/json' },
      body: JSON.stringify(createNew ? { workspaceRoot: root, createNew: true } : { workspaceRoot: root }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true || typeof body?.teamId !== 'string' || !body.teamId) {
      const code = body?.error?.code || 'workspace_team_failed';
      stats.lastEnsureCode = code;
      const error = workspaceError(code, 'workspace team ensure failed: ' + code);
      if (code === 'pending_claim') {
        error.status = response.status;
        error.pendingClaim = body?.pendingClaim ?? null;
        stats.pendingClaims = (stats.pendingClaims || 0) + 1;
      }
      throw error;
    }
    const boundTeamId = expectedTeamId || teamIdFor(root, sid);
    if (body.workspaceKey !== key || body.teamId !== boundTeamId) throw workspaceError('workspace_mismatch', 'host returned a different workspace binding');
    const leaderSessionId = typeof body.leaderSessionId === 'string' && body.leaderSessionId ? body.leaderSessionId : sid;
    if (leaderSessionId !== sid) {
      stats.refusedBindingMismatch += 1;
      throw workspaceError('workspace_binding_mismatch', 'host bound a different leader session');
    }
    const entry = { teamId: body.teamId, workspaceRoot: body.workspaceRoot || root, workspaceKey: body.workspaceKey || key, dbPath: body.dbPath ?? null, created: body.created === true, leaderSessionId, leaderEpoch: Number.isInteger(body.leaderEpoch) ? body.leaderEpoch : null, authoritySeq: Number.isInteger(body.authoritySeq) ? body.authoritySeq : null, verifiedAtMs: nowMs() };
    const cacheKey = cacheKeyFor(key, sid);
    memory.set(cacheKey, entry);
    persisted.set(cacheKey, entry);
    storeCache(cacheFile, persisted);
    backoff.delete(cacheKey);
    pendingClaims.delete(cacheKey);
    stats.lastEnsureCode = null;
    return entry;
  };
  const ensureWorkspace = async (workspaceRoot, sessionId, { createNew = false } = {}) => {
    const root = normalizeWorkspaceRoot(workspaceRoot);
    const key = workspaceKeyOf(root);
    const mapKey = cacheKeyFor(key, sessionId);
    if (createNew) {
      backoff.delete(mapKey);
      return postEnsure(root, sessionId, key, teamIdFor(root, sessionId), true);
    }
    const existing = inFlight.get(mapKey);
    if (existing) { stats.coalesced += 1; const entry = await existing.promise; if (entry?.leaderSessionId !== sessionId) { stats.refusedOtherLeader += 1; throw workspaceError('workspace_already_bound', 'workspace is bound to another leader session'); } return entry; }
    const promise = postEnsure(root, sessionId, key, teamIdFor(root, sessionId));
    inFlight.set(mapKey, { promise, sessionId });
    try { return await promise; } finally { if (inFlight.get(mapKey)?.promise === promise) inFlight.delete(mapKey); }
  };
  const rememberLeader = ({ teamId, workspaceRoot = undefined, workspaceKey = undefined, sessionId, dbPath = undefined } = {}) => {
    if (typeof teamId !== 'string' || !teamId || typeof sessionId !== 'string' || !sessionId) return null;
    let key = workspaceKey;
    let root = workspaceRoot;
    if (typeof root === 'string' && root) { try { root = normalizeWorkspaceRoot(root); } catch { return null; } }
    if (!key && root) { try { key = workspaceKeyOf(root); } catch { return null; } }
    if (!key) return null;
    const mapKey = cacheKeyFor(key, sessionId);
    const prior = memory.get(mapKey) ?? persisted.get(mapKey) ?? null;
    const entry = { teamId, workspaceRoot: root || prior?.workspaceRoot || '', workspaceKey: key, dbPath: dbPath ?? prior?.dbPath ?? null, created: prior?.created === true, leaderSessionId: sessionId, leaderEpoch: null, authoritySeq: null, verifiedAtMs: nowMs() };
    memory.set(mapKey, entry);
    persisted.set(mapKey, entry);
    storeCache(cacheFile, persisted);
    backoff.delete(mapKey);
    pendingClaims.delete(mapKey);
    return entry;
  };
  const forgetSession = (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return 0;
    const keys = new Set();
    for (const [key, entry] of [...memory.entries(), ...persisted.entries()]) if (entry?.leaderSessionId === sessionId) keys.add(key);
    for (const key of keys) { memory.delete(key); persisted.delete(key); }
    for (const [key, hit] of [...pendingClaims.entries()]) if (!hit.leaderSessionId || hit.leaderSessionId === sessionId) pendingClaims.delete(key);
    const removed = keys.size;
    if (removed > 0) { stats.forgets += removed; storeCache(cacheFile, persisted); diag('workspace_team_binding_released', { sessionId, removed }, 0); }
    return removed;
  };
  const leaderForTeam = (teamId) => {
    if (typeof teamId !== 'string' || !teamId) return null;
    for (const map of [memory, persisted]) {
      for (const entry of map.values()) {
        if (entry && entry.teamId === teamId && typeof entry.leaderSessionId === 'string' && entry.leaderSessionId) return entry.leaderSessionId;
      }
    }
    return null;
  };
  const resolveForSession = async (sessionId, { exec = undefined, dshHome: overrideHome = undefined, allowStaleCache = false } = {}) => {
    const sid = sessionId || defaultSessionId;
    if (typeof sid !== 'string' || !SESSION_ID.test(sid)) throw workspaceError('invalid_session', 'sessionId required');
    const root = overrideHome ? readSessionWorkspace(sessionId, { dshHome: overrideHome, sessionCacheDir }) : await resolveRoot(sessionId, exec);
    if (!root) return null;
    const key = workspaceKeyOf(root);
    const mapKey = cacheKeyFor(key, sid);
    const expectedTeamId = teamIdFor(root, sid);
    const cached = memory.get(mapKey) ?? persisted.get(mapKey);
    let staleOther = null;
    if (cached) {
      if (cached.teamId !== expectedTeamId || cached.workspaceKey !== key) {
        stats.invalidCacheEntries += 1;
        memory.delete(mapKey); persisted.delete(mapKey); storeCache(cacheFile, persisted);
        diag('workspace_team_cache_invalid', { teamId: cached.teamId }, 60000);
      } else if (typeof cached.leaderSessionId === 'string' && cached.leaderSessionId && cached.leaderSessionId !== sid) {
        leaderRefusal(cached, sid, key);
        staleOther = cached;
      } else {
        if (isFresh(cached) || (allowStaleCache && cached.leaderSessionId === sid)) {
          stats.cacheHits += 1;
          memory.set(mapKey, cached);
          return cached;
        }
      }
    }
    const waiting = inFlight.get(mapKey);
    if (waiting) {
      stats.coalesced += 1;
      diag('workspace_team_ensure_coalesced', { teamId: expectedTeamId, requesterIsFlightOwner: waiting.sessionId === sid }, 1000);
      let entry;
      try { entry = await waiting.promise; } catch (error) { throw error; }
      if (entry?.leaderSessionId !== sid) {
        leaderRefusal(entry, sid, key);
        const pendingError = pendingClaimError(root, entry);
        rememberPendingClaim(mapKey, pendingError, entry?.leaderSessionId);
        throw pendingError;
      }
      return entry;
    }
    const pendingClaim = cachedPendingClaim(mapKey);
    if (pendingClaim) throw pendingClaim;
    const blocked = backoff.get(mapKey);
    const at = nowMs();
    if (blocked && at < blocked.until) {
      stats.backoffSkips += 1;
      diag('workspace_team_ensure_backoff', { teamId: expectedTeamId, attempts: blocked.attempts, code: blocked.code, remainingMs: Math.max(0, blocked.until - at) }, 1000);
      return null;
    }
    const promise = postEnsure(root, sid, key, expectedTeamId);
    inFlight.set(mapKey, { promise, sessionId: sid });
    try {
      return await promise;
    } catch (error) {
      if (error?.code === 'pending_claim') {
        const leader = Array.isArray(error?.pendingClaim?.candidates) ? error.pendingClaim.candidates[0]?.leaderSessionId : null;
        rememberPendingClaim(mapKey, error, leader);
        throw error;
      }
      if (error?.code === 'workspace_already_bound' && staleOther?.teamId && staleOther?.leaderSessionId && String(staleOther.leaderSessionId) !== sid) {
        const pendingError = pendingClaimError(root, staleOther);
        rememberPendingClaim(mapKey, pendingError, staleOther.leaderSessionId);
        throw pendingError;
      }
      stats.failures += 1;
      const previous = backoff.get(mapKey)?.attempts ?? 0;
      const attempts = previous + 1;
      const delayMs = Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, Math.min(attempts - 1, 8)));
      backoff.set(mapKey, { until: nowMs() + delayMs, attempts, code: error?.code || 'error' });
      diag('workspace_team_ensure_failed', { teamId: expectedTeamId, code: error?.code || 'error', attempts, delayMs }, 0);
      throw error;
    } finally {
      if (inFlight.get(mapKey)?.promise === promise) inFlight.delete(mapKey);
    }
  };
  const createOwnTeam = async (sessionId, { workspaceRoot = undefined } = {}) => {
    const sid = sessionId || defaultSessionId;
    if (typeof sid !== 'string' || !SESSION_ID.test(sid)) throw workspaceError('invalid_session', 'sessionId required');
    const root = typeof workspaceRoot === 'string' && workspaceRoot ? normalizeWorkspaceRoot(workspaceRoot) : await resolveRoot(sid, undefined);
    if (!root) throw workspaceError('workspace_missing', 'workspace root not found for session');
    return ensureWorkspace(root, sid, { createNew: true });
  };
  const claimTeam = async (sourceTeamId, sessionId, { workspaceRoot = undefined } = {}) => {
    const sid = sessionId || defaultSessionId;
    if (typeof sid !== 'string' || !SESSION_ID.test(sid)) throw workspaceError('invalid_session', 'sessionId required');
    if (typeof sourceTeamId !== 'string' || !sourceTeamId) throw workspaceError('invalid_team', 'sourceTeamId required');
    const response = await fetchImpl(String(baseUrl).replace(/\/+$/, '') + '/v1/workspace-teams/claim', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ownerToken, 'x-moss-owner-session-id': sid, 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: sourceTeamId }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true || typeof body?.teamId !== 'string' || !body.teamId) {
      const code = body?.error?.code || 'workspace_team_claim_failed';
      const error = workspaceError(code, 'workspace team claim failed: ' + code);
      error.status = response.status;
      throw error;
    }
    let root = typeof workspaceRoot === 'string' && workspaceRoot ? normalizeWorkspaceRoot(workspaceRoot) : null;
    if (!root) {
      for (const map of [memory, persisted]) {
        for (const entry of map.values()) {
          if (entry && (entry.teamId === sourceTeamId || entry.teamId === body.teamId) && typeof entry.workspaceRoot === 'string' && entry.workspaceRoot) { root = entry.workspaceRoot; break; }
        }
        if (root) break;
      }
    }
    if (!root) throw workspaceError('workspace_mismatch', 'claimed team has no known workspace root');
    const key = workspaceKeyOf(root);
    const mapKey = cacheKeyFor(key, sid);
    const leaderSessionId = typeof body.leaderSessionId === 'string' && body.leaderSessionId ? body.leaderSessionId : sid;
    if (leaderSessionId !== sid) throw workspaceError('workspace_binding_mismatch', 'host bound a different leader session');
    const entry = { teamId: body.teamId, workspaceRoot: root, workspaceKey: key, dbPath: null, created: body.alreadyOwned === true, leaderSessionId, leaderEpoch: Number.isInteger(body.leaderEpoch) ? body.leaderEpoch : null, authoritySeq: null, verifiedAtMs: nowMs() };
    memory.set(mapKey, entry);
    persisted.set(mapKey, entry);
    storeCache(cacheFile, persisted);
    backoff.delete(mapKey);
    pendingClaims.delete(mapKey);
    stats.claims = (stats.claims || 0) + 1;
    return { entry, migratedFrom: body.migratedFrom ?? null, alreadyOwned: body.alreadyOwned === true, rewritten: body.rewritten ?? 0 };
  };
  const listTeams = () => {
    const byTeam = new Map();
    for (const map of [persisted, memory]) {
      for (const entry of map.values()) {
        if (!entry || typeof entry.teamId !== 'string' || !entry.teamId) continue;
        if (typeof entry.leaderSessionId !== 'string' || !entry.leaderSessionId) continue;
        byTeam.set(entry.teamId, { teamId: entry.teamId, leaderSessionId: entry.leaderSessionId, workspaceRoot: entry.workspaceRoot ?? null });
      }
    }
    return [...byTeam.values()];
  };
  return { normalizeWorkspaceRoot, workspaceKeyOf, workspaceTeamIdOf, isSessionTeamId, sessionIdentity: sessionTeams, readSessionWorkspace, resolveForSession, ensureWorkspace, createOwnTeam, claimTeam, rememberLeader, forgetSession, leaderForTeam, listTeams, stats: () => ({ ...stats, cached: memory.size, persisted: persisted.size, inFlight: inFlight.size, backoff: backoff.size }) };
}

function loadCache(file) {
  const map = new Map();
  if (!file || !fs.existsSync(file)) return map;
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [key, value] of Object.entries(doc?.workspaces ?? {})) if (value && typeof value.teamId === 'string') map.set(key, value);
  } catch { return map; }
  return map;
}

function storeCache(file, map) {
  if (!file) return;
  const workspaces = Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, workspaces }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
