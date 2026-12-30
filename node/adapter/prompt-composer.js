import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERO_PLAYABLE_ROLES = Object.freeze(['analyst', 'developer', 'reviewer']);
export const DEFAULT_PROMPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'prompts');
export const DEFAULT_PROMPT_PRESETS = Object.freeze(['moss-team']);
export const HERO_SECTION_TITLE = '## Hero 模式：可扮演的其他角色';
export const HERO_DISCLAIMER = '英雄模式下你亲自处理所有事宜，成员协作工具不可用；上方「可用成员角色」此时只作为你可以扮演的角色清单，不要尝试委派或唤醒成员。请按当前场景与任务阶段，采用相应角色的提示词（例如分析调研参考 analyst、编码实现参考 developer、验收自查参考 reviewer）；具体仍以任务板规则与当前可用工具面为准。以下角色原文中面向成员身份的表述（如「leader 会向你分配任务」「用 send_message 回报 leader」「拥有部分 DMT 权限」）在英雄模式下不适用：你仍是 leader，不发送成员消息、不委派；只取用其职责、方法与质量标准。';

function pushWarning(warnings, message) { if (!warnings.includes(message)) warnings.push(message); }

export function resolvePromptsDir(config = {}) {
  if (typeof config.promptsDir === 'string' && config.promptsDir.trim()) return path.resolve(config.promptsDir);
  return DEFAULT_PROMPTS_DIR;
}

function readText(dir, rel) {
  try {
    const file = path.join(dir, rel);
    if (!fs.existsSync(file)) return '';
    return String(fs.readFileSync(file, 'utf8')).trim();
  } catch { return ''; }
}

export function buildPrompt(role, config = {}, options = {}) {
  const leaderMode = options?.leaderMode === 'hero' ? 'hero' : 'normal';
  let configuredExplicit = typeof config.promptsDir === 'string' && config.promptsDir.trim().length > 0;
  let configured = resolvePromptsDir(config);
  const warnings = [];
  if (configuredExplicit && !fs.existsSync(configured)) {
    pushWarning(warnings, '配置的 promptsDir 不存在或不可读：' + configured + '；已回落到包内提示词种子');
    configured = DEFAULT_PROMPTS_DIR;
    configuredExplicit = false;
  }
  const source = configuredExplicit ? 'configured' : (warnings.length > 0 ? 'package-seed-fallback' : 'package-seed');
  const pick = (rel, required = false) => {
    const text = readText(configured, rel);
    if (!text && required) pushWarning(warnings, '提示词文件缺失：' + rel + '（目录 ' + configured + '）');
    return text;
  };
  const parts = [];
  const discipline = pick('discipline.md', true);
  if (discipline) parts.push(discipline + '\n\n> 来自discipline.md');
  const team = pick('team.md', true);
  if (team) parts.push(team + '\n\n> 来自team.md');
  if (role) {
    const roleText = pick(role + '.md', true);
    if (roleText) parts.push(roleText + '\n\n> 来自' + role + '.md');
  }
  if (role === 'leader' && leaderMode === 'hero') {
    const heroParts = [];
    for (const roleName of HERO_PLAYABLE_ROLES) {
      const roleText = pick(roleName + '.md', true);
      if (roleText) heroParts.push(roleText + '\n\n> 来自' + roleName + '.md');
    }
    if (heroParts.length > 0) {
      parts.push(HERO_SECTION_TITLE + '\n\n' + HERO_DISCLAIMER);
      parts.push(...heroParts);
    }
  }
  return { text: parts.filter(Boolean).join('\n\n'), warnings, role: role || null, promptsDir: configured, source };
}

export function createLeaderPromptProvider({ getAuthority = undefined, modeLookup = undefined, modeLookupAuthoritative = false, promptsDir = undefined, maxAgeMs = 30000, now = () => Date.now(), onWarning = undefined } = {}) {
  /** `promptsDir` 可以是字符串，也可以是取值函数（插件页设置热切换后下一次取提示词即用新目录）。 */
  const promptsDirOf = () => (typeof promptsDir === 'function' ? promptsDir() : promptsDir) || undefined;
  const cache = new Map();
  const refreshSeq = new Map();
  const states = { refreshes: 0, failures: 0, hits: 0, stale: 0 };
  const warn = (message) => { try { onWarning?.(message); } catch { /* diagnostics only */ } };

  function normalizeMode(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.authorizable === false) return null;
    if (raw.leaderModeValid === false) return null;
    const mode = raw.leaderMode;
    return mode === 'hero' || mode === 'commander' || mode === 'normal' ? mode : null;
  }

  async function refresh(sessionId, agent = undefined, options = {}) {
    if (typeof getAuthority !== 'function' || !sessionId) return null;
    states.refreshes += 1;
    const seq = (refreshSeq.get(sessionId) ?? 0) + 1;
    refreshSeq.set(sessionId, seq);
    try {
      const raw = await getAuthority(sessionId, agent, { force: options.force !== false, signal: options.signal });
      if (refreshSeq.get(sessionId) !== seq) return null;
      const mode = normalizeMode(raw);
      if (mode === null) {
        cache.delete(sessionId);
        return null;
      }
      cache.set(sessionId, { mode, atMs: now() });
      return mode;
    } catch (error) {
      if (refreshSeq.get(sessionId) !== seq) return null;
      states.failures += 1;
      cache.delete(sessionId);
      warn('leader prompt mode unavailable: ' + (error?.code || error?.name || 'error') + '; hero playable prompts not injected');
      return null;
    }
  }

  function currentMode(sessionId, agent = undefined) {
    if (modeLookup) {
      try {
        const looked = modeLookup(sessionId, agent);
        if (typeof looked === 'string' && (looked === 'normal' || looked === 'commander' || looked === 'hero')) return looked;
        if (looked && (looked.leaderMode || looked.mode)) {
          const mode = normalizeMode(looked.leaderMode ? looked : { leaderMode: looked.mode, leaderModeValid: looked.leaderModeValid !== false, authorizable: looked.authorizable !== false });
          if (mode !== null) return mode;
        }
      } catch { if (modeLookupAuthoritative) return null; }
      if (modeLookupAuthoritative) return null;
    }
    const hit = sessionId ? cache.get(sessionId) : null;
    if (!hit) return null;
    if (now() - hit.atMs > maxAgeMs) { states.stale += 1; return null; }
    states.hits += 1;
    return hit.mode;
  }

  function textFor(sessionId, role = 'leader', agent = undefined) {
    const effectiveRole = typeof role === 'string' && role ? role : null;
    const config = promptsDirOf() ? { promptsDir: promptsDirOf() } : {};
    if (effectiveRole !== 'leader') {
      const built = buildPrompt(effectiveRole, config, { leaderMode: 'normal' });
      return emitWarnings(built);
    }
    const mode = currentMode(sessionId, agent);
    const built = buildPrompt('leader', config, { leaderMode: mode === 'hero' ? 'hero' : 'normal' });
    return emitWarnings(built);
  }

  function emitWarnings(built) {
    for (const warning of built.warnings) warn(warning);
    return built.text;
  }

  function dispose() {
    for (const sessionId of refreshSeq.keys()) refreshSeq.set(sessionId, (refreshSeq.get(sessionId) ?? 0) + 1);
    refreshSeq.clear();
    cache.clear();
  }

  return { refresh, currentMode, textFor, states, cache, dispose, get promptsDir() { return resolvePromptsDir(promptsDirOf() ? { promptsDir: promptsDirOf() } : {}); } };
}

export function resolveAgentPreset(ctx, agent) {
  try {
    let registry = null;
    for (const holder of [agent?.ctx, ctx, agent?.ctx?.reflect, ctx?.reflect]) {
      if (!holder) continue;
      try {
        if (typeof holder.get === 'function') {
          const hit = holder.get('agentPresets', false) ?? holder.get('agentPresets');
          if (hit) { registry = hit; break; }
        }
      } catch { /* try next holder */ }
      try {
        if (holder.agentPresets) { registry = holder.agentPresets; break; }
      } catch { /* try next holder */ }
    }
    if (registry && typeof registry.composedPreset === 'function') {
      const id = registry.composedPreset(agent?.ctx ?? agent);
      if (typeof id === 'string' && id) return id;
    }
  } catch { /* fail-closed */ }
  return undefined;
}

function sessionIdOfAgent(agent) {
  const id = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;
  return typeof id === 'string' && id ? id : null;
}

export function normalizePromptRole(raw, memberId = undefined) {
  const positionFromName = (name) => {
    const value = typeof name === 'string' ? name.trim().toLowerCase() : '';
    if (!value) return null;
    if (/^lead(er)?(?:[-_\s]?\d+)?$/.test(value)) return 'leader';
    if (/^developer(?:[-_\s]?\d+)?$/.test(value)) return 'developer';
    if (/^reviewer(?:[-_\s]?\d+)?$/.test(value)) return 'reviewer';
    if (/^analyst(?:[-_\s]?\d+)?$/.test(value)) return 'analyst';
    return null;
  };
  const scoped = raw && typeof raw === 'object' ? raw : null;
  const role = typeof (scoped ? scoped.role : raw) === 'string' ? String(scoped ? scoped.role : raw).trim().toLowerCase() : '';
  const member = typeof (scoped ? scoped.memberId : memberId) === 'string' ? String(scoped ? scoped.memberId : memberId).trim().toLowerCase() : '';
  if (!role) return null;
  if (role === 'leader' || role === 'reviewer' || role === 'analyst') return role;
  if (role === 'member') return positionFromName(member);
  return positionFromName(role);
}

export const DEFAULT_PROMPT_AUTHORITY_TTL_MS = 5000;
const PROMPT_AUTHORITY_MODES = new Set(['normal', 'commander', 'hero']);

function normalizedPromptAuthorityTtl(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_PROMPT_AUTHORITY_TTL_MS;
}

function promptAuthorityAbortError(code = 'authority_aborted') {
  const error = new Error('prompt authority request ' + code);
  error.name = 'AbortError';
  error.code = code;
  return error;
}

function promptAuthorityUsable(raw) {
  return Boolean(raw && typeof raw === 'object' && raw.authorizable === true && raw.leaderModeValid === true && typeof raw.role === 'string' && raw.role.length > 0 && typeof raw.leaderMode === 'string' && PROMPT_AUTHORITY_MODES.has(raw.leaderMode));
}

function promptAuthorityReusable(raw) {
  if (!promptAuthorityUsable(raw) || raw.role === 'leader') return false;
  const role = normalizePromptRole(raw);
  return role !== null && role !== 'leader';
}

function promptAuthorityWaiter(promise, signal, onAbort) {
  if (!signal) return promise;
  if (signal.aborted) { onAbort(); return Promise.reject(promptAuthorityAbortError()); }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      onAbort();
      reject(promptAuthorityAbortError());
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then((value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    }, (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
  });
}

export function createPromptAuthorityCache({ getAuthority, ttlMs = DEFAULT_PROMPT_AUTHORITY_TTL_MS, now = () => Date.now(), canUse = undefined, maxEntries = 256 } = {}) {
  const ttl = normalizedPromptAuthorityTtl(ttlMs);
  const limit = Number.isInteger(maxEntries) && maxEntries >= 1 && maxEntries <= 4096 ? maxEntries : 256;
  const entries = new Map();
  const knownAgents = new Map();
  const retired = new WeakSet();
  const stats = { network: 0, hits: 0, joins: 0, expired: 0, invalidated: 0, evicted: 0, aborted: 0, staleResponses: 0, sidMismatch: 0, waiters: 0 };

  const identityAllows = (agent, sid) => {
    if (!agent || typeof agent !== 'object' || retired.has(agent)) return false;
    if (typeof canUse !== 'function') return true;
    try { return canUse(agent, sid) !== false; } catch { return false; }
  };

  const drop = (sid, entry, reason) => {
    if (entries.get(sid) !== entry) return;
    entries.delete(sid);
    try { entry.controller?.abort(); } catch { /* best effort */ }
    if (knownAgents.get(sid) === entry.agent) knownAgents.delete(sid);
    if (reason === 'invalidated') stats.invalidated += 1;
  };

  async function refresh(sid, agent, options = {}) {
    if (typeof getAuthority !== 'function' || !sid) throw promptAuthorityAbortError('authority_invalid_request');
    if ((!agent || typeof agent !== 'object') && (entries.get(sid)?.agent || knownAgents.get(sid))) agent = entries.get(sid)?.agent || knownAgents.get(sid);
    if (!agent || typeof agent !== 'object') throw promptAuthorityAbortError('authority_invalid_request');
    if (retired.has(agent) || !identityAllows(agent, sid)) throw promptAuthorityAbortError('authority_identity_invalid');
    if (options.signal?.aborted) { stats.aborted += 1; throw promptAuthorityAbortError(); }
    let entry = entries.get(sid);
    if (entry && entry.agent !== agent) {
      drop(sid, entry, 'invalidated');
      retired.add(entry.agent);
      stats.invalidated += 1;
      entry = null;
    }
    if (entry?.pending) {
      stats.joins += 1;
      stats.waiters += 1;
      return promptAuthorityWaiter(entry.pending, options.signal, () => { stats.aborted += 1; });
    }
    if (entry?.raw && options.force !== true && entry.reusable) {
      const age = now() - entry.atMs;
      if (age >= 0 && age < ttl) {
        stats.hits += 1;
        return promptAuthorityWaiter(Promise.resolve(entry.raw), options.signal, () => { stats.aborted += 1; });
      }
      stats.expired += 1;
    }
    if (!entry) {
      while (entries.size >= limit) {
        const oldest = entries.keys().next().value;
        const evicted = entries.get(oldest);
        if (!evicted) break;
        drop(oldest, evicted, 'evicted');
        stats.evicted += 1;
      }
      entry = { sid, agent, raw: null, atMs: 0, reusable: false, pending: null, controller: new AbortController() };
      entries.set(sid, entry);
    } else {
      entry.raw = null;
      entry.atMs = 0;
      entry.reusable = false;
      entry.controller = new AbortController();
    }
    knownAgents.set(sid, agent);
    stats.network += 1;
    stats.waiters += 1;
    let shared;
    shared = (async () => {
      try {
        const raw = await getAuthority(sid, agent, { signal: entry.controller.signal });
        if (entry.controller.signal.aborted || entries.get(sid) !== entry || !identityAllows(agent, sid)) {
          stats.staleResponses += 1;
          throw promptAuthorityAbortError('authority_stale_response');
        }
        if (raw && typeof raw === 'object' && typeof raw.sessionId === 'string' && raw.sessionId && raw.sessionId !== sid) {
          stats.sidMismatch += 1;
          drop(sid, entry, 'invalidated');
          const mismatch = new Error('prompt authority session mismatch');
          mismatch.code = 'authority_session_mismatch';
          throw mismatch;
        }
        if (!promptAuthorityUsable(raw)) {
          drop(sid, entry, 'invalidated');
          return raw;
        }
        entry.raw = raw;
        entry.atMs = now();
        entry.reusable = promptAuthorityReusable(raw);
        return raw;
      } catch (error) {
        if (entries.get(sid) === entry) drop(sid, entry, 'invalidated');
        throw error;
      } finally {
        if (entries.get(sid) === entry && entry.pending === shared) entry.pending = null;
      }
    })();
    entry.pending = shared;
    return promptAuthorityWaiter(shared, options.signal, () => { stats.aborted += 1; });
  }

  function peek(sid, agent = undefined) {
    if (ttl === 0) return null;
    const entry = entries.get(sid);
    if (!entry || !entry.raw) return null;
    if (agent !== undefined && entry.agent !== agent) return null;
    if (!identityAllows(entry.agent, sid)) return null;
    const age = now() - entry.atMs;
    if (age < 0) return null;
    return age < ttl ? entry.raw : null;
  }

  function forget(agent, sid = undefined) {
    if (agent && typeof agent === 'object') retired.add(agent);
    for (const [key, entry] of [...entries]) {
      if (sid !== undefined && key !== sid) continue;
      if (agent && entry.agent !== agent) continue;
      drop(key, entry, 'invalidated');
      stats.invalidated += 1;
    }
  }

  function prune(liveAgents) {
    const live = liveAgents instanceof Set ? liveAgents : new Set(Array.isArray(liveAgents) ? liveAgents : []);
    for (const [sid, entry] of [...entries]) {
      if (live.has(entry.agent) && identityAllows(entry.agent, sid)) continue;
      drop(sid, entry, 'invalidated');
      stats.invalidated += 1;
    }
  }

  function clear() {
    for (const [sid, entry] of [...entries]) drop(sid, entry, 'clear');
    knownAgents.clear();
  }

  return { refresh, peek, forget, prune, clear, stats, ttlMs: ttl, maxEntries: limit, size: () => entries.size };
}

function roleOfAgent(agent) {
  return normalizePromptRole(agent?.name);
}

export function attachPromptSections(ctx, config = {}) {
  let agents = config.agents;
  if (!agents) {
    try { agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined; } catch { agents = undefined; }
    if (!agents) { try { agents = ctx?.agents; } catch { agents = undefined; } }
  }
  if (typeof agents?.list !== 'function') return false;
  const sections = [];
  const states = { attached: 0, detached: 0, skippedPreset: 0, skippedUnknownPreset: 0, skippedMissingContext: 0, skippedMalformed: 0, failures: 0, refreshes: 0, roleFallbacks: 0 };
  const attachedCtx = new WeakSet();
  const failedCtx = new WeakSet();
  const warnedUnknownCtx = new WeakSet();
  const disposedPromptAgents = new WeakSet();
  const allowedPresets = new Set(config.allowedPresets ?? DEFAULT_PROMPT_PRESETS);
  const presetFilterOff = config.presetFilter === false;
  const warn = (message) => { try { config.onWarning?.(message); } catch { /* diagnostics only */ } try { ctx.logger?.warn?.(message); } catch { /* diagnostics only */ } };
  const promptAuthorityNow = typeof config.now === 'function' ? config.now : () => Date.now();
  const hasAuthority = typeof config.getAuthority === 'function';
  const authorityCache = config.authorityCache ?? (hasAuthority ? createPromptAuthorityCache({
    getAuthority: config.getAuthority,
    ttlMs: config.authorityCacheTtlMs,
    now: promptAuthorityNow,
    maxEntries: config.authorityCacheMaxEntries,
    canUse: (agent, sid) => {
      if (disposedPromptAgents.has(agent)) return false;
      if (typeof config.canUseAgent !== 'function') return true;
      try { return config.canUseAgent(agent, sid) !== false; } catch { return false; }
    },
  }) : null);
  const provider = config.provider ?? createLeaderPromptProvider({
    getAuthority: authorityCache ? (sid, agent, options = {}) => authorityCache.refresh(sid, agent, { force: options.force === true, signal: options.signal }) : config.getAuthority,
    modeLookup: config.modeLookup ?? (typeof config.leaderModeOf === 'function' ? config.leaderModeOf : undefined),
    modeLookupAuthoritative: config.modeLookupAuthoritative === true,
    promptsDir: config.promptsDir,
    now: promptAuthorityNow,
    onWarning: warn,
  });
  const rawRoleOf = typeof config.roleOf === 'function' ? config.roleOf : roleOfAgent;
  const reportedRoleMiss = new WeakSet();
  const resolveRoleFor = (agent, sid) => {
    let rawRole;
    try { rawRole = rawRoleOf(agent); } catch { rawRole = null; }
    const role = normalizePromptRole(rawRole);
    if (role) { reportedRoleMiss.delete(agent.ctx); return role; }
    states.roleFallbacks += 1;
    if (!reportedRoleMiss.has(agent.ctx)) {
      reportedRoleMiss.add(agent.ctx);
      const clean = (value) => typeof value === 'string' ? value.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) : '';
      let label = 'missing role';
      if (typeof rawRole === 'string' && rawRole.trim()) label = 'unknown role ' + clean(rawRole);
      else if (rawRole && typeof rawRole === 'object') {
        const rolePart = clean(rawRole.role);
        const memberPart = clean(rawRole.memberId);
        if (rolePart || memberPart) label = 'unknown role ' + (rolePart || 'missing') + (memberPart ? ' memberId ' + memberPart : '');
      }
      warn('leader prompt role unresolved: ' + label + '; fallback=shared-contract; session=' + (sid ?? 'unknown'));
    }
    return role;
  };
  const timers = new Set();
  const lastRefreshSuccessAt = new Map();
  const inFlightRefresh = new Map();
  const authorityRefreshEligible = (agent) => {
    if (!agent || typeof agent !== 'object' || disposedPromptAgents.has(agent)) return false;
    if (presetFilterOff) return true;
    let presetId;
    try { presetId = resolveAgentPreset(ctx, agent); } catch { presetId = undefined; }
    return presetId !== undefined && allowedPresets.has(presetId);
  };
  const refreshAgent = (agent, options = {}) => {
    if (config.leaderModeOf || typeof config.getAuthority !== 'function') return Promise.resolve();
    if (!agent || typeof agent !== 'object' || disposedPromptAgents.has(agent)) return Promise.resolve();
    const sid = sessionIdOfAgent(agent);
    if (!sid) return Promise.resolve();
    const existing = inFlightRefresh.get(sid);
    if (existing && existing.agent === agent) return existing.promise;
    const nowMs = promptAuthorityNow();
    const previousSuccess = lastRefreshSuccessAt.get(sid);
    if (options.force !== true && previousSuccess !== undefined && nowMs - previousSuccess < 250) return Promise.resolve();
    states.refreshes += 1;
    const failuresBefore = provider.states.failures;
    const networkBefore = authorityCache?.stats?.network ?? 0;
    const record = { agent, promise: null };
    const pending = Promise.resolve(provider.refresh(sid, agent, { force: options.bypassTtl === true, signal: options.signal })).then(() => {
      const usedNetwork = !authorityCache || (authorityCache.stats.network ?? 0) > networkBefore;
      if (provider.states.failures === failuresBefore && provider.cache.has(sid) && usedNetwork) lastRefreshSuccessAt.set(sid, promptAuthorityNow());
    }).catch(() => {}).finally(() => { if (inFlightRefresh.get(sid) === record) inFlightRefresh.delete(sid); });
    record.promise = pending;
    inFlightRefresh.set(sid, record);
    return pending;
  };
  const sessionLabelOf = (agent) => sessionIdOfAgent(agent) ?? 'unknown';
  const attach = (agent) => {
    if (!agent || typeof agent !== 'object') { states.skippedMalformed += 1; warn('leader prompt skipped: malformed agent payload; session=unknown'); return false; }
    const sessionLabel = sessionLabelOf(agent);
    if (!agent.id || !agent.ctx) { states.skippedMissingContext += 1; warn('leader prompt skipped: missing agent id/ctx; session=' + sessionLabel); return false; }
    if (!presetFilterOff) {
      const presetId = resolveAgentPreset(ctx, agent);
      if (presetId === undefined) { warnedUnknownCtx.add(agent.ctx); states.skippedUnknownPreset += 1; warn('leader prompt skipped: preset unknown; session=' + sessionLabel); return true; }
      if (!allowedPresets.has(presetId)) { states.skippedPreset += 1; return true; }
    }
    if (attachedCtx.has(agent.ctx)) return true;
    const section = agent.ctx.systemPrompt?.section;
    if (typeof section !== 'function') { failedCtx.add(agent.ctx); states.failures += 1; warn('leader prompt section failed: systemPrompt.section unavailable; session=' + sessionLabel); return false; }
    const sid = sessionIdOfAgent(agent);
    try {
      refreshAgent(agent, { force: true });
      const rawDispose = section.call(agent.ctx.systemPrompt, {
        name: 'dsh-moss-team:role',
        order: -900,
        interpolate: false,
        text: () => provider.textFor(sid, resolveRoleFor(agent, sid), agent),
      });
      const record = { agentId: agent.id, sessionId: sid, name: 'dsh-moss-team:role', order: -900, ctx: agent.ctx, dispose: null, active: true };
      record.dispose = () => {
        if (!record.active) return;
        record.active = false;
        states.detached += 1;
        try { rawDispose?.(); } catch { /* ignore */ }
        attachedCtx.delete(agent.ctx);
        const index = sections.indexOf(record);
        if (index >= 0) sections.splice(index, 1);
        states.attached = sections.length;
      };
      if (typeof agent.ctx.effect === 'function') {
        try { agent.ctx.effect(() => record.dispose, 'dsh-moss-team: prompt section'); } catch { /* host may not expose effect */ }
      }
      attachedCtx.add(agent.ctx);
      failedCtx.delete(agent.ctx);
      sections.push(record);
      states.attached = sections.length;
      return true;
    } catch (error) {
      failedCtx.add(agent.ctx);
      states.failures += 1;
      warn('leader prompt section failed: ' + (error?.message || error) + '; session=' + sessionLabel);
      return false;
    }
  };
  const sweep = () => {
    try { for (const agent of agents.list() ?? []) attach(agent); } catch { /* ignore list failure */ }
  };
  const refreshAll = () => {
    const pending = [];
    try {
      const listed = agents.list() ?? [];
      authorityCache?.prune(listed);
      for (const agent of listed) if (authorityRefreshEligible(agent)) pending.push(refreshAgent(agent));
    } catch { /* ignore list failure */ }
    return Promise.allSettled(pending);
  };
  const detachCtx = (targetCtx) => { for (const item of [...sections]) { if (item.ctx === targetCtx) item.dispose?.(); } };
  const reconcileOne = (agent, options = {}, pending = null) => {
    if (!agent || typeof agent !== 'object' || !agent.id || !agent.ctx) return;
    const refresh = () => { const request = refreshAgent(agent, { force: options.forceRefresh === true, bypassTtl: options.forceRefresh === true && options.reuseCachedOnEvent !== true }); if (pending) pending.push(request); return request; };
    if (presetFilterOff) { if (!attachedCtx.has(agent.ctx) && !failedCtx.has(agent.ctx)) attach(agent); if (options.forceRefresh === true) refresh(); return; }
    let presetId;
    try { presetId = resolveAgentPreset(ctx, agent); } catch { presetId = undefined; }
    if (presetId === undefined) {
      if (attachedCtx.has(agent.ctx)) detachCtx(agent.ctx);
      if (!warnedUnknownCtx.has(agent.ctx)) { warnedUnknownCtx.add(agent.ctx); states.skippedUnknownPreset += 1; warn('leader prompt skipped: preset unknown; session=' + sessionLabelOf(agent) + '; trigger=reconcile'); }
      return;
    }
    if (allowedPresets.has(presetId)) { if (!attachedCtx.has(agent.ctx) && !failedCtx.has(agent.ctx)) attach(agent); if (options.forceRefresh === true) refresh(); return; }
    if (attachedCtx.has(agent.ctx)) detachCtx(agent.ctx);
  };
  const reconcileAll = (options = {}) => {
    const pending = [];
    try {
      const listed = agents.list() ?? [];
      authorityCache?.prune(listed);
      for (const agent of listed) reconcileOne(agent, options, pending);
    } catch { /* ignore list failure */ }
    return Promise.allSettled(pending);
  };
  sweep();
  const onCreated = async (payload) => {
    try {
      if (!payload || typeof payload !== 'object') { states.skippedMalformed += 1; warn('leader prompt skipped: malformed agent/created payload; session=unknown'); return; }
      const agent = Object.prototype.hasOwnProperty.call(payload, 'agent') ? payload.agent : payload;
      if (!agent || typeof agent !== 'object') { states.skippedMalformed += 1; warn('leader prompt skipped: malformed agent/created payload; session=' + sessionLabelOf(agent)); return; }
      const pendingRefresh = refreshAgent(agent, { force: true });
      attach(agent);
      await pendingRefresh;
    } catch (error) { states.failures += 1; warn('leader prompt event handling failed: ' + (error?.message || error) + '; session=unknown'); }
  };
  const onDisposed = (payload) => {
    try {
      const agent = payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'agent') ? payload.agent : payload;
      if (!agent || typeof agent !== 'object') { warn('leader prompt detach ignored: malformed agent/disposed payload; session=unknown'); return; }
      const targetCtx = agent.ctx;
      const sid = sessionIdOfAgent(agent);
      disposedPromptAgents.add(agent);
      if (sid) authorityCache?.forget(agent, sid);
      if (targetCtx) detachCtx(targetCtx);
      else if (agent.id) { for (const item of [...sections]) { if (item.agentId === agent.id) item.dispose?.(); } }
      if (sid) { lastRefreshSuccessAt.delete(sid); }
    } catch (error) { warn('leader prompt detach failed: ' + (error?.message || error) + '; session=' + sessionLabelOf(payload?.agent ?? payload)); }
  };
  let offCreated = null;
  let offDisposed = null;
  const reconcileOffs = [];
  try { if (typeof ctx.on === 'function') offCreated = ctx.on('agent/created', onCreated); } catch { /* optional event */ }
  try { if (typeof ctx.on === 'function') offDisposed = ctx.on('agent/disposed', onDisposed); } catch { /* optional event */ }
  for (const eventName of ['tools/change', 'agent-preset/selected']) {
    try { if (typeof ctx.on === 'function') { const off = ctx.on(eventName, () => reconcileAll({ forceRefresh: true, reuseCachedOnEvent: true })); if (typeof off === 'function') reconcileOffs.push(off); } } catch { /* optional event */ }
  }
  const refreshIntervalMs = Number(config.refreshIntervalMs);
  const reconcileIntervalMs = Number(config.reconcileIntervalMs ?? refreshIntervalMs);
  let timer = null;
  if (Number.isFinite(reconcileIntervalMs) && reconcileIntervalMs >= 10) {
    timer = setInterval(() => {
      reconcileAll();
      if (!config.leaderModeOf && typeof config.getAuthority === 'function') void refreshAll();
    }, reconcileIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    timers.add(timer);
  }
  const dispose = () => {
    if (timer) { clearInterval(timer); timer = null; }
    try { if (typeof offCreated === 'function') offCreated(); } catch { /* ignore */ }
    try { if (typeof offDisposed === 'function') offDisposed(); } catch { /* ignore */ }
    for (const off of reconcileOffs.splice(0)) { try { off(); } catch { /* ignore */ } }
    for (const item of [...sections]) { try { item.dispose?.(); } catch { /* ignore */ } }
    lastRefreshSuccessAt.clear();
    inFlightRefresh.clear();
    try { for (const agent of [...(agents.list?.() ?? [])]) if (agent && typeof agent === 'object') disposedPromptAgents.add(agent); } catch { /* best effort */ }
    try { authorityCache?.clear(); } catch { /* best effort */ }
    try { provider.dispose?.(); } catch { /* best effort */ }
    states.attached = sections.length;
  };
  const whenIdle = () => Promise.allSettled([...inFlightRefresh.values()].map((record) => record.promise));
  return { attached: sections, states, provider, authorityCache, whenIdle, attach, sweep, refreshAll, reconcile: reconcileAll, dispose };
}
