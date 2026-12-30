import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONSTRAINT_HOST_DEFAULTS } from '../constraint/host-adapter.js';

export const KNOWN_ROLES = Object.freeze(['leader', 'developer', 'analyst', 'reviewer']);
export const DEFAULT_HERO_TOOL_BLACKLIST = Object.freeze(['team_member', 'send_message', 'wait_agent', 'list_agents']);
export const DEFAULT_COMMANDER_TOOL_WHITELIST = Object.freeze(['dmt_*', 'tdb_recall']);
export const ENV_ONLY_KEYS = Object.freeze(['bugReport', 'issues', 'issueTargets', 'bugReportTarget', 'profilePath', 'profilePaths', 'dataDir', 'registryPath']);
export const WORKFLOW_FILE_NAME = 'moss-team-workflow.json';
export const DEFAULT_GLOBAL_CONFIG_PATH = path.join(os.homedir(), '.dsh', 'moss-team', 'config.json');
export const HOOK_FORWARDING_DEFAULTS = Object.freeze({
  preExecuteBudgetMs: 5000,
  postExecuteBudgetMs: 3000,
  preStepBudgetMs: 3000,
  observationTimeoutMs: 500,
  attemptTimeoutMs: 3000,
  maxAttempts: 2,
  minRetryRemainingMs: 150,
});
export const HOOK_FORWARDING_LIMITS = Object.freeze({ maxTimeoutMs: 60000, maxAttempts: 4 });
export { CONSTRAINT_HOST_DEFAULTS };

export const CODE_DEFAULTS = Object.freeze({
  compaction: Object.freeze({
    enabled: true,
    everyTurns: 25,
    keepTurns: 5,
    minOccupancyRatio: 0.2,
    forcedAfterMissedWindows: 2,
    maxDeferrals: 3,
    remindLeader: true,
    byRole: Object.freeze({ leader: 25, developer: 8, analyst: 8, reviewer: 8 }),
    byAgent: Object.freeze({}),
  }),
  heroMode: Object.freeze({ toolBlacklist: DEFAULT_HERO_TOOL_BLACKLIST }),
  commanderMode: Object.freeze({ toolWhitelist: DEFAULT_COMMANDER_TOOL_WHITELIST }),
  leaderToolPolicy: Object.freeze({ toolBlacklist: Object.freeze([]), blockEditWrite: false, requireShellTimeoutMs: false }),
  taskConcurrent: false,
  hookForwarding: HOOK_FORWARDING_DEFAULTS,
  constraints: CONSTRAINT_HOST_DEFAULTS,
});

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const cloneDefaults = () => ({
  compaction: { ...CODE_DEFAULTS.compaction, byRole: { ...CODE_DEFAULTS.compaction.byRole }, byAgent: {} },
  heroMode: { toolBlacklist: [...DEFAULT_HERO_TOOL_BLACKLIST] },
  commanderMode: { toolWhitelist: [...DEFAULT_COMMANDER_TOOL_WHITELIST] },
  leaderToolPolicy: { ...CODE_DEFAULTS.leaderToolPolicy, toolBlacklist: [] },
  taskConcurrent: false,
  hookForwarding: { ...HOOK_FORWARDING_DEFAULTS },
  constraints: { ...CONSTRAINT_HOST_DEFAULTS, teamIds: [] },
});

function normalizeTurns(value, warn, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    warn(label + '=' + JSON.stringify(value) + ' 非法（需非负整数），该项忽略');
    return null;
  }
  return value;
}

function normalizeRatio(value, warn, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    warn(label + '=' + JSON.stringify(value) + ' 非法（需 0~1 之间的数），该项忽略');
    return null;
  }
  return value;
}

export function applyCompactionLayer(base, raw, warn = () => {}) {
  const out = { ...base, byRole: { ...(base.byRole ?? {}) }, byAgent: { ...(base.byAgent ?? {}) } };
  if (raw === undefined || raw === null) return out;
  if (!isRecord(raw)) { warn('compaction 必须是对象，按忽略处理'); return out; }
  let everyThisLayer = null;
  let byRoleThisLayer = undefined;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
    else warn('compaction.enabled=' + JSON.stringify(raw.enabled) + ' 非法（需布尔），按默认/上一层处理');
  }
  const every = normalizeTurns(raw.everyTurns, warn, 'compaction.everyTurns');
  if (every !== null) { out.everyTurns = every; everyThisLayer = every; }
  const keep = normalizeTurns(raw.keepTurns, warn, 'compaction.keepTurns');
  if (keep !== null) out.keepTurns = keep;
  const ratio = normalizeRatio(raw.minOccupancyRatio, warn, 'compaction.minOccupancyRatio');
  if (ratio !== null) out.minOccupancyRatio = ratio;
  for (const key of ['forcedAfterMissedWindows', 'maxDeferrals']) {
    const turns = normalizeTurns(raw[key], warn, 'compaction.' + key);
    if (turns !== null) out[key] = turns;
  }
  if (raw.remindLeader !== undefined) {
    if (typeof raw.remindLeader === 'boolean') out.remindLeader = raw.remindLeader;
    else warn('compaction.remindLeader=' + JSON.stringify(raw.remindLeader) + ' 非法（需布尔），按默认/上一层处理');
  }
  if (raw.byRole !== undefined) {
    byRoleThisLayer = raw.byRole;
    if (isRecord(raw.byRole)) {
      for (const [role, value] of Object.entries(raw.byRole)) {
        if (!KNOWN_ROLES.includes(role)) {
          warn('compaction.byRole.' + role + ' 不是已知角色（' + KNOWN_ROLES.join(' / ') + '），该项忽略');
          continue;
        }
        const turns = normalizeTurns(value, warn, 'compaction.byRole.' + role);
        if (turns !== null) out.byRole[role] = turns;
      }
    } else {
      warn('compaction.byRole 必须是对象（角色 → 轮数），按忽略处理');
    }
  }
  if (byRoleThisLayer === undefined && everyThisLayer !== null) {
    for (const role of KNOWN_ROLES) out.byRole[role] = everyThisLayer;
  }
  if (raw.byAgent !== undefined) {
    if (isRecord(raw.byAgent)) {
      for (const [name, value] of Object.entries(raw.byAgent)) {
        const key = typeof name === 'string' ? name.trim() : '';
        if (!key) { warn('compaction.byAgent 里有空名字，该项忽略'); continue; }
        const turns = normalizeTurns(value, warn, 'compaction.byAgent.' + key);
        if (turns !== null) out.byAgent[key] = turns;
      }
    } else {
      warn('compaction.byAgent 必须是对象（成员名 → 轮数），按忽略处理');
    }
  }
  return out;
}

export function applyHookForwardingLayer(base, raw, warn = () => {}) {
  const out = { ...HOOK_FORWARDING_DEFAULTS, ...(isRecord(base) ? base : {}) };
  if (raw === undefined || raw === null) return out;
  if (!isRecord(raw)) { warn('hookForwarding 必须是对象，按忽略处理'); return out; }
  for (const key of ['preExecuteBudgetMs', 'postExecuteBudgetMs', 'preStepBudgetMs', 'observationTimeoutMs', 'attemptTimeoutMs']) {
    if (raw[key] === undefined) continue;
    if (!Number.isInteger(raw[key]) || raw[key] < 1 || raw[key] > HOOK_FORWARDING_LIMITS.maxTimeoutMs) {
      warn('hookForwarding.' + key + '=' + JSON.stringify(raw[key]) + ' 非法（需 1~' + HOOK_FORWARDING_LIMITS.maxTimeoutMs + ' 的整数毫秒），该项忽略');
      continue;
    }
    out[key] = raw[key];
  }
  if (raw.maxAttempts !== undefined) {
    if (!Number.isInteger(raw.maxAttempts) || raw.maxAttempts < 1 || raw.maxAttempts > HOOK_FORWARDING_LIMITS.maxAttempts) {
      warn('hookForwarding.maxAttempts=' + JSON.stringify(raw.maxAttempts) + ' 非法（需 1~' + HOOK_FORWARDING_LIMITS.maxAttempts + ' 的整数），该项忽略');
    } else out.maxAttempts = raw.maxAttempts;
  }
  if (raw.minRetryRemainingMs !== undefined) {
    if (!Number.isInteger(raw.minRetryRemainingMs) || raw.minRetryRemainingMs < 0 || raw.minRetryRemainingMs > HOOK_FORWARDING_LIMITS.maxTimeoutMs) {
      warn('hookForwarding.minRetryRemainingMs=' + JSON.stringify(raw.minRetryRemainingMs) + ' 非法（需 0~' + HOOK_FORWARDING_LIMITS.maxTimeoutMs + ' 的整数毫秒），该项忽略');
    } else out.minRetryRemainingMs = raw.minRetryRemainingMs;
  }
  return out;
}

export function applyConstraintsLayer(base, raw, warn = () => {}) {
  const out = { ...CONSTRAINT_HOST_DEFAULTS, ...(isRecord(base) ? base : {}), teamIds: Array.isArray(base?.teamIds) ? [...base.teamIds] : [] };
  if (raw === undefined || raw === null) return out;
  if (!isRecord(raw)) { warn('constraints 必须是对象，按忽略处理'); return out; }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
    else warn('constraints.enabled=' + JSON.stringify(raw.enabled) + ' 非法（需布尔），该项忽略');
  }
  if (raw.mode !== undefined) {
    if (raw.mode === 'shadow' || raw.mode === 'enforce') out.mode = raw.mode;
    else warn('constraints.mode=' + JSON.stringify(raw.mode) + ' 非法（需 shadow|enforce），该项忽略');
  }
  if (raw.teamIds !== undefined) {
    if (Array.isArray(raw.teamIds) && raw.teamIds.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 128)) out.teamIds = [...new Set(raw.teamIds)];
    else warn('constraints.teamIds 非法（需非空 teamId 字符串数组），该项忽略');
  }
  if (raw.memberRoleScope !== undefined) {
    if (['developer', 'analyst', 'reviewer'].includes(raw.memberRoleScope)) out.memberRoleScope = raw.memberRoleScope;
    else warn('constraints.memberRoleScope 非法（需 developer|analyst|reviewer），该项忽略');
  }
  if (raw.promptInjectMode !== undefined) {
    if (raw.promptInjectMode === 'steer' || raw.promptInjectMode === 'queue') out.promptInjectMode = raw.promptInjectMode;
    else warn('constraints.promptInjectMode 非法（需 steer|queue），该项忽略');
  }
  if (raw.ruleSet !== undefined) {
    if (isRecord(raw.ruleSet)) out.ruleSet = raw.ruleSet;
    else warn('constraints.ruleSet 非法（需对象），该项忽略');
  }
  if (raw.ruleSetPath !== undefined) {
    if (typeof raw.ruleSetPath === 'string' && raw.ruleSetPath.length > 0 && raw.ruleSetPath.length <= 512) out.ruleSetPath = raw.ruleSetPath;
    else warn('constraints.ruleSetPath 非法（需路径字符串），该项忽略');
  }
  return out;
}

export function normalizeCompactionConfig(raw = {}, logger = undefined) {
  const warnings = [];
  const warn = (message) => {
    warnings.push(message);
    try { logger?.warn?.('[dsh-moss-team] 压缩配置：' + message); } catch { /* diagnostics only */ }
  };
  const config = applyCompactionLayer(cloneDefaults().compaction, raw, warn);
  return { config, warnings };
}

export function everyTurnsFor(compaction, { name = null, role = null } = {}) {
  const cfg = compaction ?? CODE_DEFAULTS.compaction;
  if (name && cfg.byAgent && Object.prototype.hasOwnProperty.call(cfg.byAgent, name)) return cfg.byAgent[name];
  if (role && cfg.byRole && Object.prototype.hasOwnProperty.call(cfg.byRole, role)) return cfg.byRole[role];
  if (Number.isFinite(cfg.everyTurns)) return cfg.everyTurns;
  return CODE_DEFAULTS.compaction.everyTurns;
}

export function compactionEnabledFor(compaction, { name = null, role = null } = {}) {
  const cfg = compaction ?? CODE_DEFAULTS.compaction;
  if (cfg.enabled === false) return false;
  return everyTurnsFor(cfg, { name, role }) > 0;
}

function validPatterns(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const value = item.trim();
    if (!value || value.length > 128) continue;
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,126}\*?$/.test(value)) continue;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

export function matchesToolPattern(pattern, toolName) {
  if (typeof pattern !== 'string' || typeof toolName !== 'string' || !toolName) return false;
  return pattern.endsWith('*') && pattern.length > 1 ? toolName.startsWith(pattern.slice(0, -1)) : pattern === toolName;
}

export function isLeaderLocalToolAllowed(policy, toolName) {
  const effective = policy ?? CODE_DEFAULTS.leaderToolPolicy;
  if (effective.blockEditWrite === true && (toolName === 'edit' || toolName === 'write')) return { allowed: false, rule: 'blockEditWrite' };
  const blacklist = Array.isArray(effective.toolBlacklist) ? effective.toolBlacklist : [];
  if (blacklist.some((pattern) => matchesToolPattern(pattern, toolName))) return { allowed: false, rule: 'toolBlacklist' };
  return { allowed: true, rule: 'default' };
}

function applyHeroLayer(current, raw, warn) {
  if (raw === undefined || raw === null) return current;
  if (!isRecord(raw)) { warn('heroMode 必须是对象，按忽略处理'); return current; }
  if (raw.toolBlacklist === undefined) return current;
  const valid = validPatterns(raw.toolBlacklist);
  if (valid === null) { warn('heroMode.toolBlacklist 必须是字符串数组，已回落上一层/默认'); return current; }
  if (valid.length === 0) { warn('heroMode.toolBlacklist 为空或全部非法，已回落上一层/默认'); return current; }
  if (valid.length !== raw.toolBlacklist.length) warn('heroMode.toolBlacklist 含非法项，已忽略非法项');
  return { ...current, toolBlacklist: valid };
}

function applyCommanderLayer(current, raw, warn) {
  if (raw === undefined || raw === null) return current;
  if (!isRecord(raw)) { warn('commanderMode 必须是对象，按忽略处理'); return current; }
  const list = raw.toolWhitelist ?? raw.whitelist;
  if (list === undefined) return current;
  const valid = validPatterns(list);
  if (valid === null) { warn('commanderMode.toolWhitelist 必须是字符串数组，已回落上一层/默认'); return current; }
  if (valid.length === 0) { warn('commanderMode.toolWhitelist 为空或全部非法，已回落上一层/默认'); return current; }
  if (valid.length !== list.length) warn('commanderMode.toolWhitelist 含非法项，已忽略非法项');
  return { ...current, toolWhitelist: valid };
}

function applyLeaderToolPolicyLayer(current, raw, warn) {
  if (raw === undefined || raw === null) return current;
  if (!isRecord(raw)) { warn('leaderToolPolicy 必须是对象，按忽略处理'); return current; }
  const out = { ...current, toolBlacklist: [...(current.toolBlacklist ?? [])] };
  if (raw.blockEditWrite !== undefined) {
    if (typeof raw.blockEditWrite === 'boolean') out.blockEditWrite = raw.blockEditWrite;
    else warn('leaderToolPolicy.blockEditWrite 非法（需布尔），已忽略');
  }
  if (raw.requireShellTimeoutMs !== undefined) {
    if (typeof raw.requireShellTimeoutMs === 'boolean') out.requireShellTimeoutMs = raw.requireShellTimeoutMs;
    else warn('leaderToolPolicy.requireShellTimeoutMs 非法（需布尔），已忽略');
  }
  if (raw.toolBlacklist !== undefined) {
    const valid = validPatterns(raw.toolBlacklist);
    if (valid === null) warn('leaderToolPolicy.toolBlacklist 必须是字符串数组，已忽略');
    else {
      for (const item of valid) if (!out.toolBlacklist.includes(item)) out.toolBlacklist.push(item);
      if (valid.length !== raw.toolBlacklist.length) warn('leaderToolPolicy.toolBlacklist 含非法项，已忽略非法项');
    }
  }
  return out;
}

function pickEnvOnly(source) {
  const out = {};
  if (!isRecord(source)) return out;
  for (const key of ENV_ONLY_KEYS) if (source[key] !== undefined) out[key] = source[key];
  return out;
}

export function resolveHostConfig({ environment = {}, global = {}, workspace = {} } = {}) {
  const warnings = [];
  const resolved = cloneDefaults();
  const warnFor = (layer) => (message) => warnings.push('[' + layer + '] ' + message);
  const envLayer = { ...pickEnvOnly(global), ...pickEnvOnly(environment) };
  for (const [layer, raw] of [['global', global], ['workspace', workspace]]) {
    const warn = warnFor(layer);
    if (!isRecord(raw)) { if (raw !== undefined && raw !== null) warn('配置必须是对象，按忽略处理'); continue; }
    if (layer === 'workspace') {
      for (const key of ENV_ONLY_KEYS) {
        if (raw[key] !== undefined) warn(key + ' 属于环境/机器配置，不能放在工作区配置；已忽略（请移到全局配置或环境变量）');
      }
    }
    if (raw.compaction !== undefined) resolved.compaction = applyCompactionLayer(resolved.compaction, raw.compaction, warn);
    if (raw.heroMode !== undefined) resolved.heroMode = applyHeroLayer(resolved.heroMode, raw.heroMode, warn);
    if (raw.commanderMode !== undefined) resolved.commanderMode = applyCommanderLayer(resolved.commanderMode, raw.commanderMode, warn);
    if (raw.leaderToolPolicy !== undefined) resolved.leaderToolPolicy = applyLeaderToolPolicyLayer(resolved.leaderToolPolicy, raw.leaderToolPolicy, warn);
    if (raw.taskConcurrent !== undefined) {
      if (typeof raw.taskConcurrent === 'boolean') resolved.taskConcurrent = raw.taskConcurrent;
      else warn('taskConcurrent 必须是布尔值，已忽略');
    }
    if (raw.hookForwarding !== undefined) resolved.hookForwarding = applyHookForwardingLayer(resolved.hookForwarding, raw.hookForwarding, warn);
    if (raw.constraints !== undefined) resolved.constraints = applyConstraintsLayer(resolved.constraints, raw.constraints, warn);
  }
  resolved.env = envLayer;
  return { config: resolved, warnings, layers: ['code', 'global', 'environment', 'workspace'] };
}

function readJsonFile(file, label, warn) {
  try {
    if (!fs.existsSync(file)) return {};
    const raw = JSON.parse(String(fs.readFileSync(file, 'utf8')));
    return isRecord(raw) ? raw : {};
  } catch (error) {
    warn(label + ' 读取失败（' + file + '）：' + (error?.message || error) + '，按空处理');
    return {};
  }
}

export function workspaceWorkflowCandidates(workspaceRoot) {
  const root = path.resolve(workspaceRoot || process.cwd());
  return [path.join(root, 'Copilots', '.dsh-moss-team', WORKFLOW_FILE_NAME), path.join(root, '.moss-team', WORKFLOW_FILE_NAME), path.join(root, '.dsh-moss-team', WORKFLOW_FILE_NAME)];
}

export function loadHostConfigFiles({ workspaceRoot, env = process.env, globalConfigPath = undefined, workspaceConfigPath = undefined } = {}) {
  const warnings = [];
  const warn = (message) => warnings.push(message);
  const globalFile = globalConfigPath || env.MOSS_TEAM_GLOBAL_CONFIG || DEFAULT_GLOBAL_CONFIG_PATH;
  const globalRaw = readJsonFile(globalFile, '全局配置', warn);
  const globalLayer = isRecord(globalRaw.workflow) ? globalRaw.workflow : globalRaw;
  let workspaceRaw = {};
  if (workspaceConfigPath) workspaceRaw = readJsonFile(workspaceConfigPath, '工作区配置', warn);
  else if (workspaceRoot) {
    const hit = workspaceWorkflowCandidates(workspaceRoot).find((candidate) => fs.existsSync(candidate));
    if (hit) workspaceRaw = readJsonFile(hit, '工作区配置', warn);
  }
  const envOverrides = {};
  for (const key of ENV_ONLY_KEYS) {
    const name = 'MOSS_TEAM_' + key.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();
    const raw = env[name] ?? (key === 'bugReport' ? env.MOSS_TEAM_BUGREPORT_TARGET : undefined) ?? (key === 'issueTargets' ? env.MOSS_TEAM_ISSUES_TARGETS : undefined);
    if (raw === undefined || raw === null || raw === '') continue;
    if (key === 'bugReport' && typeof raw === 'string') envOverrides.bugReport = { target: raw };
    else if (key === 'issueTargets' && typeof raw === 'string') envOverrides.issues = { targets: raw };
    else {
      try { envOverrides[key] = JSON.parse(raw); } catch { warn('环境变量 ' + name + ' 不是合法 JSON，已忽略'); }
    }
  }
  const resolved = resolveHostConfig({ environment: envOverrides, global: globalLayer, workspace: workspaceRaw });
  return { ...resolved, warnings: [...warnings, ...resolved.warnings], sources: { globalFile, workspaceCandidates: workspaceRoot ? workspaceWorkflowCandidates(workspaceRoot) : [] } };
}
