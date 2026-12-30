import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const RESET_FIRST_MESSAGE = '接手这个任务面板';
export const RESET_CONFIRM = 'reset';
const TEAM_MODE_PRESET = 'moss-team';

const UUID_LENGTHS = [8, 4, 4, 4, 12];
const HEX = '0123456789abcdefABCDEF';
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isSessionIdText(value) {
  return typeof value === 'string' && SAFE_SESSION_ID.test(value);
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message }, ...extra };
}

function isHexChar(ch) {
  return typeof ch === 'string' && ch.length === 1 && HEX.includes(ch);
}

export function isSessionIdShape(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return false;
  const body = text.startsWith('session-') ? text.slice('session-'.length) : text;
  const parts = body.split('-');
  if (parts.length !== UUID_LENGTHS.length) return false;
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].length !== UUID_LENGTHS[i]) return false;
    for (const ch of parts[i]) if (!isHexChar(ch)) return false;
  }
  return true;
}

export function dshHomeDir(explicit) {
  const fromConfig = typeof explicit === 'string' ? explicit.trim() : '';
  if (fromConfig) return path.resolve(fromConfig);
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  return fromEnv ? path.resolve(fromEnv) : path.join(os.homedir(), '.dsh');
}

function rootsOf(options = {}) {
  const home = dshHomeDir(options.dshHome);
  const sessionsRoot = path.resolve(options.sessionsRoot ?? path.join(home, 'sessions'));
  const archivedRoot = path.resolve(options.archivedSessionsRoot ?? path.join(home, 'sessions-archived'));
  return { sessionsRoot, archivedRoot };
}

function isUnder(root, target) {
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

export function sessionDirsOf(sessionId, options = {}) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!isSessionIdShape(id)) return [];
  const { sessionsRoot, archivedRoot } = rootsOf(options);
  const hits = [];
  for (const root of [sessionsRoot, archivedRoot]) {
    if (!fs.existsSync(root)) continue;
    const direct = path.join(root, id);
    if (fs.existsSync(direct)) hits.push(direct);
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(root, entry.name, id);
      if (!fs.existsSync(candidate)) continue;
      if (hits.includes(candidate)) continue;
      hits.push(candidate);
    }
  }
  return hits;
}

export function deleteSessionDirs(sessionId, options = {}) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!isSessionIdShape(id)) return { ok: false, code: 'delete-failed', message: `不像会话 id，拒绝删除：${JSON.stringify(sessionId)}` };
  const { sessionsRoot, archivedRoot } = rootsOf(options);
  const dirs = sessionDirsOf(id, options);
  const removed = [];
  for (const dir of dirs) {
    if (!isUnder(sessionsRoot, dir) && !isUnder(archivedRoot, dir)) {
      return { ok: false, code: 'delete-failed', message: `拒绝删除会话根之外的路径：${dir}`, removed };
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 });
      removed.push(dir);
    } catch (e) {
      return { ok: false, code: 'delete-failed', message: `${dir}：${String(e?.message ?? e)}`, removed };
    }
  }
  return { ok: true, removed };
}

export function resetTitleOf(requestedTitle, at = null) {
  const text = typeof requestedTitle === 'string' ? requestedTitle.trim() : '';
  if (text) return text;
  const when = at instanceof Date ? at : new Date(at ?? Date.now());
  const pad = (value) => String(value).padStart(2, '0');
  return `重置-${when.getFullYear()}${pad(when.getMonth() + 1)}${pad(when.getDate())}-${pad(when.getHours())}${pad(when.getMinutes())}`;
}

function stampOf(at) {
  return String(at ?? new Date().toISOString()).split(':').join('-').split('.').join('-');
}

export function resetManifestPath(workspaceRoot, at) {
  return path.join(path.resolve(workspaceRoot), '.moss-team', 'state', `session-reset-${stampOf(at)}.json`);
}

export function writeResetManifest(workspaceRoot, payload, at) {
  const file = resetManifestPath(workspaceRoot, at);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, path: file };
  } catch (e) {
    return { ok: false, path: file, error: { code: 'manifest-failed', message: `清单写失败（${file}）：${String(e?.message ?? e)}` } };
  }
}

function serviceOf(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') { const hit = ctx.get(name); if (hit !== undefined && hit !== null) return hit; }
  } catch { /* optional service */ }
  try { return ctx?.[name] ?? null; } catch { return null; }
}

function errorTextOf(error) {
  const message = String(error?.message ?? error);
  const code = typeof error?.code === 'string' && error.code ? ` [${error.code}]` : '';
  return `${message}${code}`;
}

function archivedListOf(registry) {
  try {
    const ids = registry?.archivedSessionIds;
    if (Array.isArray(ids)) return ids;
    if (ids && typeof ids[Symbol.iterator] === 'function') return [...ids];
  } catch { /* archive set unavailable */ }
  return [];
}

function summaryTitleOf(summary) {
  const title = summary?.projections?.values?.title;
  return typeof title === 'string' && title.trim() ? title.trim() : null;
}

export function createSessionResetCompat({ ctx, config = {}, resolveBinding, fetchImpl = globalThis.fetch, baseUrl = '', ownerToken = '', dshHome = undefined, sessionsRoot = undefined, archivedSessionsRoot = undefined, now = () => Date.now(), warn = () => {}, trace = () => {}, onLeaderRebound = undefined, onMembersSync = undefined, timeoutMs = 10000 } = {}) {
  const roots = { dshHome: dshHome ?? config.dshHome, sessionsRoot, archivedSessionsRoot };
  const rootUrl = String(baseUrl ?? '').replace(/\/+$/, '');

  const hostRequest = async (pathname, method, body, ownerSession) => {
    const headers = { authorization: `Bearer ${ownerToken}`, accept: 'application/json' };
    if (typeof ownerSession === 'string' && ownerSession) headers['x-moss-owner-session-id'] = ownerSession;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetchImpl(`${rootUrl}${pathname}`, {
      method, headers, redirect: 'manual',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
    return { status: response.status, ok: response.ok === true, payload };
  };

  const listSummaries = async (controller) => {
    try {
      const listed = await controller.list();
      const items = Array.isArray(listed) ? listed : Array.isArray(listed?.items) ? listed.items : [];
      return items.filter((item) => item && typeof item === 'object');
    } catch (error) {
      warn('session_reset_list_failed', String(error?.message ?? error));
      return [];
    }
  };

  const sessionValuesOf = async (controller, sessionId, summaries, summaryRef) => {
    try {
      const projected = await controller.projections({ sessionId });
      const values = projected && typeof projected === 'object' ? projected.values : null;
      if (values && typeof values === 'object') return values;
    } catch { /* fall back to the list summary */ }
    const summary = summaryRef.current ?? (summaries ?? []).find((row) => row.sessionId === sessionId) ?? null;
    return summary?.projections?.values ?? null;
  };

  const leaderBindingOf = async (sessionId) => {
    let binding = null;
    try { binding = await resolveBinding(sessionId); } catch { binding = null; }
    if (!binding || typeof binding !== 'object') return null;
    if (binding.managed !== true) return null;
    if (typeof binding.teamId !== 'string' || !binding.teamId) return null;
    return binding;
  };

  const stateOf = async (sessionIdRaw) => {
    const sessionId = String(sessionIdRaw ?? '').trim();
    if (!isSessionIdText(sessionId)) return { ok: false, error: { code: 'invalid-input', message: '缺少或非法的 sessionId（?sessionId=<会话 id>）' } };
    const registry = serviceOf(ctx, 'workspaceRegistry');
    const controller = serviceOf(ctx, 'sessionController');
    const archived = archivedListOf(registry).includes(sessionId);
    const binding = await leaderBindingOf(sessionId);
    const base = { ok: true, sessionId, archived, role: binding ? binding.role : null, teamId: binding ? binding.teamId : null };
    if (archived) return { ...base, hasPreset: false, agentPreset: null, cwd: null, reason: '归档行不能重置' };
    if (!controller || typeof controller.list !== 'function' || typeof controller.projections !== 'function') {
      return { ...base, hasPreset: false, agentPreset: null, cwd: null, reason: '宿主 sessionController 不可用，无法读取会话预设' };
    }
    const summaries = await listSummaries(controller);
    const summary = summaries.find((row) => row.sessionId === sessionId) ?? null;
    const values = await sessionValuesOf(controller, sessionId, summaries, { current: summary });
    const agentPreset = typeof values?.agentPreset === 'string' && values.agentPreset.trim() ? values.agentPreset.trim() : null;
    const cwd = typeof summary?.cwd === 'string' && summary.cwd ? summary.cwd : null;
    if (agentPreset !== TEAM_MODE_PRESET) {
      const reason = agentPreset
        ? `只有团队模式（${TEAM_MODE_PRESET} 预设）的会话可以重置，当前是 ${agentPreset} 预设`
        : '读不到会话预设（会话投影与会话头里都没有 agentPreset），无法确认是团队模式，已禁用';
      return { ...base, hasPreset: false, agentPreset, cwd, reason };
    }
    return { ...base, hasPreset: true, agentPreset, cwd, headerSource: 'session-projection', headerError: null };
  };

  const collectCandidates = async ({ summaries, sessionId, teamId, keepSessions }) => {
    const byId = new Map();
    const childrenByParent = new Map();
    for (const row of summaries) {
      if (!row || typeof row.sessionId !== 'string') continue;
      const parent = typeof row.parentSessionId === 'string' ? row.parentSessionId : null;
      if (!parent) continue;
      if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
      childrenByParent.get(parent).push(row);
    }
    const queue = [...(childrenByParent.get(sessionId) ?? [])];
    while (queue.length) {
      const row = queue.shift();
      if (!row || typeof row.sessionId !== 'string' || row.sessionId === sessionId || byId.has(row.sessionId)) continue;
      byId.set(row.sessionId, { sessionId: row.sessionId, title: summaryTitleOf(row), teamId, reason: 'lineage', name: null });
      queue.push(...(childrenByParent.get(row.sessionId) ?? []));
    }
    if (typeof teamId === 'string' && teamId) {
      try {
        const roster = await hostRequest(`/v1/teams/${encodeURIComponent(teamId)}/collaboration`, 'GET', undefined, sessionId);
        const members = roster?.ok && Array.isArray(roster.payload?.members) ? roster.payload.members : [];
        for (const member of members) {
          for (const id of Array.isArray(member?.activeSessionIds) ? member.activeSessionIds : []) {
            if (typeof id !== 'string' || !id || id === sessionId) continue;
            const prior = byId.get(id) ?? null;
            byId.set(id, { sessionId: id, title: prior?.title ?? null, teamId, reason: prior ? 'roster+lineage' : 'roster', name: typeof member?.memberId === 'string' ? member.memberId : prior?.name ?? null });
          }
        }
      } catch (error) { warn('session_reset_roster_unavailable', String(error?.message ?? error)); }
    }
    const keep = new Set((Array.isArray(keepSessions) ? keepSessions : []).map((value) => String(value ?? '').trim()).filter(Boolean));
    const planned = [];
    const kept = [];
    for (const row of [...byId.values()].sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))) {
      if (keep.has(row.sessionId)) kept.push(row); else planned.push(row);
    }
    return { planned, kept };
  };

  const rebindLeader = async ({ teamId, workspaceRoot, fromSessionId, toSessionId }) => {
    if (!workspaceRoot) return { ok: false, code: 'leader-rebind-failed', message: '读不到工作区根路径，无法切换 leader 绑定' };
    if (!ownerToken) return { ok: false, code: 'leader-rebind-failed', message: 'owner 凭据未配置，无法切换 leader 绑定' };
    let epoch = null;
    try {
      const runtime = await hostRequest(`/v1/teams/${encodeURIComponent(teamId)}/settings/runtime`, 'GET', undefined, fromSessionId);
      if (runtime?.ok && Number.isInteger(Number(runtime.payload?.leaderEpoch))) epoch = Number(runtime.payload.leaderEpoch);
    } catch { epoch = null; }
    const body = { workspaceRoot, fromSessionId, reason: 'session-reset' };
    if (typeof teamId === 'string' && teamId) body.teamId = teamId;
    if (epoch !== null) body.expectedLeaderEpoch = epoch;
    let response;
    try {
      response = await hostRequest('/v1/workspace-teams/leader-takeover', 'POST', body, toSessionId);
    } catch (error) {
      return { ok: false, code: 'leader-rebind-failed', message: `Host 不可达：${String(error?.message ?? error)}` };
    }
    if (!response.ok || !response.payload || response.payload.ok !== true) {
      const code = typeof response.payload?.error?.code === 'string' && response.payload.error.code ? response.payload.error.code : `http-${response.status}`;
      const detail = response.payload?.error?.message ? `：${response.payload.error.message}` : '';
      return { ok: false, code: 'leader-rebind-failed', message: `leader 绑定未切到新会话（Host 拒绝 ${code}${detail}）` };
    }
    const reboundTeamId = typeof response.payload.teamId === 'string' && response.payload.teamId ? response.payload.teamId : teamId;
    if (typeof onLeaderRebound === 'function') {
      try { await onLeaderRebound({ teamId, newTeamId: reboundTeamId, workspaceRoot, fromSessionId, toSessionId, leaderEpoch: response.payload.leaderEpoch ?? null }); }
      catch (error) { warn('session_reset_leader_rebound_cache_failed', String(error?.message ?? error)); }
    }
    return { ok: true, leaderEpoch: response.payload.leaderEpoch ?? null, teamId: reboundTeamId };
  };

  const run = async (input = {}, options = {}) => {
    const dryRun = options.dryRun === true;
    const sessionId = String(input.sessionId ?? '').trim();
    if (!isSessionIdText(sessionId)) return fail('invalid-input', 'sessionId 无效');
    const controller = serviceOf(ctx, 'sessionController');
    const registry = serviceOf(ctx, 'workspaceRegistry');
    if (!controller || typeof controller.list !== 'function' || typeof controller.projections !== 'function' || typeof controller.create !== 'function') return fail('host-capability-unavailable', '宿主 sessionController 不可用，会话重置未执行');
    if (!registry || typeof registry.archiveSession !== 'function') return fail('host-capability-unavailable', '宿主 workspaceRegistry 不可用，会话重置未执行');
    const archived = archivedListOf(registry);
    if (archived.includes(sessionId)) return fail('session-archived', '会话已在归档中，不能重置');
    if (!dryRun && input.confirm !== RESET_CONFIRM) {
      return fail('confirm-required', `重置会把旧会话归档（不删除，可在已归档中恢复）、新建同名会话，并删除该会话的子会话（不可撤销）：执行必须显式传 confirm:"${RESET_CONFIRM}"；只想预演请走 /session-reset/preview`);
    }
    const at = new Date(now()).toISOString();
    const summaries = await listSummaries(controller);
    const summary = summaries.find((row) => row.sessionId === sessionId) ?? null;
    const values = await sessionValuesOf(controller, sessionId, summaries, { current: summary });
    const agentPreset = typeof values?.agentPreset === 'string' && values.agentPreset.trim() ? values.agentPreset.trim() : null;
    if (agentPreset !== TEAM_MODE_PRESET) {
      return fail('team-mode-only', agentPreset
        ? `只有团队模式（${TEAM_MODE_PRESET} 预设）的会话可以重置，当前是 ${agentPreset} 预设`
        : `读不到会话预设，无法确认是团队模式（${TEAM_MODE_PRESET} 预设），会话重置未执行`);
    }
    const binding = await leaderBindingOf(sessionId);
    const leaderBound = Boolean(binding && binding.role === 'leader' && typeof binding.teamId === 'string' && binding.teamId);
    const teamId = leaderBound ? binding.teamId : null;
    let inheritedCandidate = null;
    const workspaceTeams = config?.workspaceTeamService ?? null;
    if (!leaderBound && workspaceTeams && typeof workspaceTeams.resolveForSession === 'function') {
      try {
        await workspaceTeams.resolveForSession(sessionId, {});
      } catch (error) {
        if (error?.code === 'pending_claim') {
          const candidates = Array.isArray(error.pendingClaim?.candidates) ? error.pendingClaim.candidates : [];
          const archivedNow = new Set(archived);
          const activeNow = new Set(summaries.map((row) => row?.sessionId).filter((id) => typeof id === 'string' && id));
          const stale = candidates.filter((candidate) => candidate && typeof candidate.teamId === 'string' && candidate.teamId
            && typeof candidate.leaderSessionId === 'string' && candidate.leaderSessionId
            && (archivedNow.has(candidate.leaderSessionId) || !activeNow.has(candidate.leaderSessionId)));
          const legacyStale = stale.filter((candidate) => String(candidate.teamId).startsWith('ws-'));
          if (legacyStale.length === 1) inheritedCandidate = legacyStale[0];
          else if (stale.length === 1 && candidates.length === 1) inheritedCandidate = stale[0];
        }
      }
    }
    const handoffActive = leaderBound || Boolean(inheritedCandidate);
    const handoffTeamId = leaderBound ? teamId : (inheritedCandidate?.teamId ?? null);
    const handoffFromSessionId = leaderBound ? sessionId : (inheritedCandidate?.leaderSessionId ?? null);
    const title = resetTitleOf(input.title, at);
    const titleSource = typeof input.title === 'string' && input.title.trim() ? 'request' : 'fallback-stamp';
    let workspaceId = null;
    try {
      const hit = typeof registry.resolveBySession === 'function' ? registry.resolveBySession(sessionId) : null;
      workspaceId = hit && typeof hit === 'object' ? hit.id ?? null : typeof hit === 'string' ? hit : null;
    } catch { workspaceId = null; }
    if (!workspaceId) {
      try {
        const rows = typeof registry.list === 'function' ? registry.list() ?? [] : [];
        const row = rows.find((item) => Array.isArray(item?.sessionIds) && item.sessionIds.includes(sessionId)) ?? null;
        workspaceId = row?.id ?? null;
      } catch { workspaceId = null; }
    }
    const cwd = typeof summary?.cwd === 'string' && summary.cwd ? summary.cwd : null;
    if (!workspaceId && cwd && typeof registry.resolveByPath === 'function') {
      try { const hit = await registry.resolveByPath(cwd); workspaceId = typeof hit === 'string' ? hit : hit?.id ?? null; } catch { workspaceId = null; }
    }
    const workspaceRoot = typeof binding?.workspaceRoot === 'string' && binding.workspaceRoot ? binding.workspaceRoot : (typeof cwd === 'string' ? cwd : null);
    const { planned, kept } = await collectCandidates({ summaries, sessionId, teamId, keepSessions: input.keepSessions });
    const target = { sessionId, title, agentPreset, titleSource, presetSource: 'session-projection', teamId, role: binding?.role ?? null };
    if (dryRun) {
      return {
        ok: true, dryRun: true, target, planned, kept, newSessionId: null, title, agentPreset, delivered: false, manifest: null,
        deleted: [], failed: [], archivedOld: null, steps: [], membersNeedRespawn: planned.length > 0,
        message: leaderBound
          ? `预演：将归档旧会话 ${sessionId}（目录与内容保留，可在已归档中恢复）、新建同名会话（标题 ${JSON.stringify(title)}，preset ${JSON.stringify(agentPreset)}），删除 ${planned.length} 个该 Team 的 sub-agent 会话（不可撤销，需重新 spawn）；新会话会接任本工作区 team leader`
          : inheritedCandidate
            ? `预演：将归档旧会话 ${sessionId}（目录与内容保留，可在已归档中恢复）、新建同名会话（标题 ${JSON.stringify(title)}，preset ${JSON.stringify(agentPreset)}），删除 ${planned.length} 个该会话的子会话（不可撤销）；当前会话未绑定团队，但工作区面板的原 leader 会话已不在活跃会话中，新会话会接手该面板（${inheritedCandidate.teamId}）`
          : `预演：将归档旧会话 ${sessionId}（目录与内容保留，可在已归档中恢复）、新建同名会话（标题 ${JSON.stringify(title)}，preset ${JSON.stringify(agentPreset)}），删除 ${planned.length} 个该会话的子会话（不可撤销）；当前会话未接任团队 leader，重置不做 leader 交接`,
      };
    }
    if (!workspaceId) return fail('workspace-unresolved', `会话 ${sessionId} 找不到所属工作区（账本 sessionIds 里没有它，cwd ${cwd ?? '读不到'} 也解析不到已注册的工作区）：按 { cwd } 建出来的会话会落进「未分组」，已中止，一个会话都没动`, { target, planned, kept });
    const manifestBase = workspaceRoot ?? cwd;
    const manifestPayload = {
      at, tool: 'session_reset', requestedBy: sessionId, teamId,
      archivedSession: { sessionId, title },
      sessions: planned.map((row) => ({ sessionId: row.sessionId, title: row.title, teamId: row.teamId, reason: row.reason })),
      kept: kept.map((row) => ({ sessionId: row.sessionId, reason: row.reason })),
      firstMessage: RESET_FIRST_MESSAGE,
    };
    const manifest = manifestBase
      ? writeResetManifest(manifestBase, manifestPayload, at)
      : { ok: false, path: '', error: { code: 'manifest-failed', message: '读不到工作区根路径，清单写不进去' } };
    if (!manifest.ok) return fail('manifest-failed', `${manifest.error.message}；一个会话都没动`, { target, planned, kept });

    const steps = [];
    const rollbackCreated = async () => {
      const detached = await (async () => {
        try {
          const workspace = typeof registry.get === 'function' ? registry.get(workspaceId) : null;
          if (!workspace || typeof workspace.detachSession !== 'function') return { ok: false, message: `工作区 ${workspaceId} 没有 detachSession` };
          await workspace.detachSession(newSessionId);
          return { ok: true };
        } catch (e) { return { ok: false, message: String(e?.message ?? e) }; }
      })();
      const out = deleteSessionDirs(newSessionId, roots);
      const parts = [];
      parts.push(detached.ok ? '已从工作区名册摘掉' : `摘名册失败（${detached.message}）`);
      parts.push(out.ok ? `已删除新建的空会话 ${newSessionId}` : `新建会话 ${newSessionId} 删不掉：${out.message ?? out.code}`);
      const verdict = out.ok && detached.ok;
      const message = parts.join('；');
      steps.push({ name: 'rollback', ok: verdict, code: verdict ? null : (out.code ?? 'rollback-failed'), message, removed: out.removed ?? [] });
      return { ok: verdict, message };
    };

    let newSessionId = null;
    try {
      const created = await controller.create({ workspaceId, agentPreset });
      newSessionId = typeof created?.sessionId === 'string' && created.sessionId ? created.sessionId : typeof created?.id === 'string' ? created.id : null;
    } catch (error) {
      const message = errorTextOf(error);
      steps.push({ name: 'create', ok: false, code: 'create-failed', message });
      return fail('create-failed', `新建同名会话失败：${message}；旧会话未归档、成员会话一个都没删`, { target, planned, kept, manifest: manifest.path, steps });
    }
    if (!newSessionId) {
      steps.push({ name: 'create', ok: false, code: 'create-empty', message: 'create 没有返回 sessionId' });
      return fail('create-empty', '新建同名会话失败：create 没有返回 sessionId；旧会话未归档、成员会话一个都没删', { target, planned, kept, manifest: manifest.path, steps });
    }
    steps.push({ name: 'create', ok: true, newSessionId });

    let renamedOk = false;
    let renameError = null;
    try {
      if (typeof controller.rename === 'function') { await controller.rename({ sessionId: newSessionId, title }); renamedOk = true; }
      else renameError = '宿主 sessionController.rename 不可用';
    } catch (error) { renameError = errorTextOf(error); }
    steps.push({ name: 'rename', ok: renamedOk, code: renamedOk ? null : 'rename-failed', message: renamedOk ? null : renameError });
    if (!renamedOk) {
      const rolled = await rollbackCreated();
      return fail('rename-failed', `新会话已建（${newSessionId}）但标题没改成同名：${renameError}；${rolled.ok ? `已回滚：${rolled.message}` : `回滚未完成：${rolled.message}，需手工清理这个会话`}；旧会话未归档、成员会话一个都没删`, { target, newSessionId: rolled.ok ? null : newSessionId, rolledBack: rolled.ok, planned, kept, manifest: manifest.path, steps });
    }

    let rebound = { ok: true, skipped: true, leaderEpoch: null, teamId: null };
    if (handoffActive) {
      const handoff = await rebindLeader({ teamId: handoffTeamId, workspaceRoot: workspaceRoot ?? cwd, fromSessionId: handoffFromSessionId, toSessionId: newSessionId });
      steps.push({ name: 'rebind-leader', ok: handoff.ok, code: handoff.ok ? null : handoff.code, message: handoff.ok ? `leader 绑定已切到新会话 ${newSessionId}` : handoff.message });
      if (!handoff.ok) {
        const rolled = await rollbackCreated();
        return fail(handoff.code, `新会话已建（${newSessionId}）但 leader 绑定没有切过去：${handoff.message}；${rolled.ok ? `已回滚：${rolled.message}` : `回滚未完成：${rolled.message}，需手工清理这个会话`}；旧会话未归档、成员会话一个都没删`, { target, newSessionId: rolled.ok ? null : newSessionId, rolledBack: rolled.ok, planned, kept, manifest: manifest.path, steps });
      }
      rebound = handoff;
    } else {
      steps.push({ name: 'rebind-leader', ok: true, skipped: true, code: null, message: '当前会话未接任团队 leader，跳过 leader 交接' });
    }

    let promptedOk = false;
    let promptError = null;
    try {
      const requestId = `moss-session-reset:${crypto.randomUUID()}`;
      let resetAgent = null;
      if (typeof controller.resolveAgent === 'function') {
        try {
          const resolved = await controller.resolveAgent(newSessionId);
          const candidate = resolved && typeof resolved === 'object' && 'agent' in resolved ? resolved.agent : resolved;
          if (candidate && typeof candidate.followup === 'function') resetAgent = candidate;
        } catch { resetAgent = null; }
      }
      if (resetAgent) {
        resetAgent.followup({ id: requestId, role: 'user', content: [{ type: 'text', text: RESET_FIRST_MESSAGE }], source: { kind: 'moss-session-reset' } });
        try {
          const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : undefined;
          if (typeof sessions?.flush === 'function' && resetAgent.session) await sessions.flush(resetAgent.session);
        } catch { /* persistence flush is best effort */ }
        promptedOk = true;
      } else if (typeof controller.prompt === 'function') {
        await controller.prompt({ requestId, sessionId: newSessionId, mode: 'queue', content: [{ type: 'text', text: RESET_FIRST_MESSAGE }] }, new AbortController().signal);
        promptedOk = true;
      } else promptError = '宿主 sessionController.prompt 不可用';
    } catch (error) { promptError = errorTextOf(error); }
    steps.push({ name: 'prompt', ok: promptedOk, code: promptedOk ? null : 'prompt-failed', message: promptedOk ? null : promptError });
    if (!promptedOk) {
      let revertText = '';
      if (handoffActive) {
        let reverted = { ok: false };
        try {
          reverted = await rebindLeader({ teamId: rebound.teamId ?? handoffTeamId, workspaceRoot: workspaceRoot ?? cwd, fromSessionId: newSessionId, toSessionId: handoffFromSessionId });
        } catch { reverted = { ok: false }; }
        steps.push({ name: 'rebind-rollback', ok: reverted.ok === true, code: reverted.ok === true ? null : (reverted.code ?? 'leader-rollback-failed'), message: reverted.ok === true ? `leader 绑定已回滚到旧会话 ${sessionId}` : (reverted.message ?? 'leader 绑定回滚失败') });
        revertText = reverted.ok === true ? 'leader 绑定已回滚到旧会话；' : 'leader 绑定回滚失败；';
      }
      const rolled = await rollbackCreated();
      return fail('prompt-failed', `新会话已建（${newSessionId}）但首条消息投递失败：${promptError}；${revertText}${rolled.ok ? `已回滚：${rolled.message}` : `回滚未完成：${rolled.message}，需手工清理这个会话`}；旧会话未归档、成员会话一个都没删`, { target, newSessionId: rolled.ok ? null : newSessionId, rolledBack: rolled.ok, planned, kept, manifest: manifest.path, steps });
    }

    if (handoffActive && typeof onMembersSync === 'function') {
      let syncOk = false;
      let syncCode = null;
      let syncMessage = null;
      let syncResult = null;
      try {
        syncResult = await onMembersSync({
          teamId: rebound.teamId ?? handoffTeamId,
          workspaceRoot: workspaceRoot ?? cwd,
          fromSessionId: handoffFromSessionId,
          toSessionId: newSessionId,
          goneSessionIds: planned.map((row) => row.sessionId),
          reason: 'session-reset',
        });
        syncOk = syncResult?.ok !== false;
        if (!syncOk) {
          syncCode = typeof syncResult?.error?.code === 'string' ? syncResult.error.code : (syncResult?.forbidden === true ? 'member-sync-forbidden' : 'member-sync-failed');
          syncMessage = typeof syncResult?.error?.message === 'string' ? syncResult.error.message : '成员名册同步失败（不阻断会话重置）';
        }
      } catch (error) {
        syncOk = false;
        syncCode = 'member-sync-failed';
        syncMessage = errorTextOf(error);
      }
      steps.push({ name: 'sync-members', ok: syncOk, code: syncCode, message: syncMessage, ...(syncResult && typeof syncResult === 'object' ? { result: syncResult } : {}) });
      if (!syncOk) {
        try { warn('session_reset_members_sync_failed', syncMessage ?? 'member sync failed'); } catch { /* best effort */ }
      }
    }

    let archivedOld;
    try {
      await registry.archiveSession(sessionId, { stopActivity: true });
      const ok = archivedListOf(registry).includes(sessionId);
      archivedOld = ok ? { sessionId, ok: true, code: null, message: `旧会话 ${sessionId} 已归档` } : { sessionId, ok: false, code: 'archive-failed', message: `归档旧会话 ${sessionId} 后未在归档集中观察到它` };
    } catch (error) {
      archivedOld = { sessionId, ok: false, code: 'archive-failed', message: errorTextOf(error) };
    }
    steps.push({ name: 'archive-old', ok: archivedOld.ok, code: archivedOld.ok ? null : archivedOld.code, message: archivedOld.message });

    const deleted = [];
    const failed = [];
    for (const row of planned) {
      const out = deleteSessionDirs(row.sessionId, roots);
      if (out.ok) deleted.push({ sessionId: row.sessionId, title: row.title, removed: out.removed });
      else failed.push({ sessionId: row.sessionId, code: out.code, message: out.message });
    }
    steps.push({ name: 'delete', ok: failed.length === 0, code: failed.length ? 'delete-failed' : null, message: failed.length ? `${failed.length} 个会话删除失败` : null });

    const oldVerdict = archivedOld.ok ? archivedOld.message : `${archivedOld.message}；新会话 ${newSessionId} 已保留（归档失败不回滚）`;
    trace({ at: now(), kind: 'legacy_write', tool: 'session-reset', teamId, target: sessionId, newSessionId, title, deleted: deleted.length, failedDeletes: failed.length, archivedOld: archivedOld.ok });
    const closing = leaderBound
      ? `并接任本工作区 team leader。该 Team 的 ${deleted.length} 个 sub-agent 会话已删除 —— 成员需要重新 spawn。`
      : inheritedCandidate
        ? `并接手本工作区面板（原 leader 会话已不在活跃会话中）。该面板的 ${deleted.length} 个 sub-agent 会话已删除 —— 成员需要重新 spawn。`
      : `当前会话未接任团队 leader，未做 leader 交接与成员名册同步；已删除 ${deleted.length} 个子会话。`;
    return {
      ok: true, dryRun: false, target, newSessionId, title, agentPreset, planned, kept, delivered: true, manifest: manifest.path,
      deleted, failed, archivedOld, leaderRebound: handoffActive ? { ok: rebound.ok, leaderEpoch: rebound.leaderEpoch ?? null, teamId: rebound.teamId ?? handoffTeamId, inherited: !leaderBound } : { ok: true, skipped: true, leaderEpoch: null, teamId: null }, steps, membersNeedRespawn: true,
      message: `${oldVerdict}；新会话 ${newSessionId} 已投递首条消息（${RESET_FIRST_MESSAGE}），${closing}`,
    };
  };

  return {
    stateOf,
    preview: async (input = {}) => run(input, { dryRun: true }),
    execute: async (input = {}) => run({ ...input, confirm: input.confirm }, { dryRun: false }),
  };
}
