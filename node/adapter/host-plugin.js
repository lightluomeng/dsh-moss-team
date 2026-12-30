import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { HookForwarder } from './hook-forwarder.js';
import { MossHttpClient, MossHttpError } from './http-client.js';
import { ObservationSpool, ObservationDispatcher } from './observation-spool.js';
import { FailClosedError, toHarnessError } from './errors.js';
import { createFixedToolDefinitions, createToolExecutor, sessionIdOfAgent } from './tool-registry.js';
import { createDmtToolScope, readAgentPreset, DEFAULT_ALLOWED_PRESETS } from './tool-scope.js';
import { createMemberBindingResolver, findAgentForSession, hasSubagentIdentity, isValidTeamMemberName } from './member-bindings.js';
import { attachTeamAutoEnable } from './team-auto-enable.js';
import { createTeamTimerService } from './team-timer-service.js';
import { createPromptBridge } from './prompt-bridge.js';
import { createDiscussRuntime } from './discuss-command.js';
import { createSyncTeamTimerToolDefinition, executeSyncTeamTimer, SYNC_TEAM_TIMER_TOOL_NAME } from './sync-team-timer-tool.js';
import { createAttachLocalToolDefinition, executeAttachLocalFile, ATTACH_LOCAL_TOOL_NAME } from './attach-local-tool.js';
import { createTagLibraryToolDefinition, executeTagLibraryTool, TAG_LIBRARY_TOOL_NAME } from './tag-library-tool.js';
import { createHostActionBridge, HOST_ACTION_TOOLS } from './host-actions.js';
import { createLeaderRestBridge, createLeaderRestToolDefinitions } from './leader-rest-tools.js';
import { createPendingDeliveryWorker } from './pending-delivery-worker.js';
import { createPerfObserver } from './perf-observer.js';
import { createLeaderModeSurface, normalizeAuthority } from './leader-mode-policy.js';
import { attachPromptSections, createPromptAuthorityCache } from './prompt-composer.js';
import { CODE_DEFAULTS, resolveHostConfig, loadHostConfigFiles } from './host-config.js';
import { createContextPruneExecutor } from './context-prune.js';
import { createOwnerBffPlugin } from './owner-bff.js';
import { createLegacyUiBffPlugin } from './legacy-ui-bff.js';
import { createMemberStatusSync } from './member-status-sync.js';
import { createModelPolicyRuntime } from './model-policy-runtime.js';
import { FIXED_TOOL_NAMES, LEADER_REST_TOOL_NAMES } from './constants.js';
import { createWorkspaceTeamService } from './workspace-team.js';
import { createSessionMemoryProbe } from './session-memory.js';
import { readSessionWorkspace } from './workspace-team.js';
import { createFirstBoardBootstrap } from './first-board.js';
import { createMigrationNoticePlugin } from './migration-notice.js';
import { createConstraintHostDispatcher, resolveConstraintHostConfig } from '../constraint/host-adapter.js';
import { createDshHostPortBindings, deliverConstraintMessage, renderConstraintMessage } from '../constraint/host-ports.js';
import { setConstraintPromptDeliveredHook } from '../constraint/prompt-batch.js';
import { PortError } from '../constraint/ports.js';
import { createDurableConstraintState } from '../constraint/durable-state.js';
import { createOrleansConstraintSupply } from '../constraint/orleans-supply.js';
import { ensureEmbeddedHost } from '../host/runtime.mjs';
import { ConstraintProjectionTracker, createConstraintProjectionProvider } from '../constraint/projection-tracker.js';

function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

let schemastery = null;
try { const mod = await import('@deepseek-ai/schemastery'); schemastery = mod.default ?? mod; } catch { schemastery = null; }
const volatileField = (schema) => (typeof schema?.volatile === 'function' ? schema.volatile() : schema);
export const Config = schemastery && typeof schemastery.object === 'function'
  ? schemastery.object({ promptsDir: volatileField(schemastery.string().default('')) })
  : undefined;
/** `volatile()` 字段运行期是稳定引用（`{ get() }`）；旧宿主或测试直接传裸值。 */
const configValue = (value) => (value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value);
/** 提示词和规则目录：空 = 包内提示词种子 / 默认规则；非空 = 从该目录读 *.md 提示词与 moss-team-workflow.json（规则）。 */
export const PROMPTS_WORKFLOW_FILE = 'moss-team-workflow.json';
const configuredPromptsDirOf = (config) => {
  const raw = configValue(config?.promptsDir);
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
};
/** 规则文件 `constraints.ruleSetPath` 的相对路径按提示词和规则目录解析；未配置目录时沿用进程 cwd。 */
export function resolveConstraintRuleSetPath(ruleSetPath, promptsDir) {
  if (typeof ruleSetPath !== 'string' || !ruleSetPath) return '';
  if (path.isAbsolute(ruleSetPath)) return ruleSetPath;
  return promptsDir ? path.resolve(promptsDir, ruleSetPath) : path.resolve(ruleSetPath);
}

export function normalizeAuthorityPolicyRevision(value) {
  if (typeof value === 'string' && value.length > 0 && value.length <= 128) return value;
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

export function normalizeDefaultConstraintAuthority(raw) {
  if (!raw || typeof raw !== 'object' || raw.authorizable === false) throw Object.assign(new Error('constraint authority unavailable'), { code: 'AUTHORITY_INVALID' });
  const primaryRevision = raw.policyRevision;
  const primaryMissing = primaryRevision === undefined || primaryRevision === null || primaryRevision === '';
  const policyRevision = normalizeAuthorityPolicyRevision(primaryMissing ? raw.toolPolicyRevision : primaryRevision);
  if (!Number.isInteger(raw.authoritySeq) || !Number.isInteger(raw.leaderEpoch) || !['normal', 'commander', 'hero'].includes(raw.leaderMode) || !policyRevision || raw.leaderModeValid === false) throw Object.assign(new Error('constraint authority snapshot incomplete'), { code: 'AUTHORITY_INVALID' });
  return { valid: true, authoritySeq: raw.authoritySeq, leaderEpoch: raw.leaderEpoch, leaderMode: raw.leaderMode, policyRevision };
}

export function createHostPlugin(config = {}) {
  let state = null;
  const plugin = {
    name: 'moss-team-s1b-host',
    inject: ['tools', 'webServer', 'connection', 'connection.authentication'],
    async apply(ctx) {
      state = await attachHost(ctx, config);
    },
    async bootstrap(bindings, adapterInstanceId = config.adapterInstanceId ?? `dsh-s1b-${process.pid}`) {
      if (!state) throw new Error('plugin not applied');
      return state.bootstrap(bindings, adapterInstanceId);
    },
    get state() { return state; },
  };
  return plugin;
}

export async function resolveHarnessErrorCtor(config = {}) {
  if (typeof config.HarnessErrorCtor === 'function') return config.HarnessErrorCtor;
  try {
    const mod = await import('@deepseek-ai/dsh-llm');
    if (typeof mod.HarnessError === 'function') return mod.HarnessError;
  } catch { /* isolated repo harness may inject the host class explicitly */ }
  for (const base of String(process.env.NODE_PATH ?? '').split(path.delimiter).filter(Boolean)) {
    try {
      const req = createRequire(path.join(base, '__moss_resolve__.js'));
      const resolved = req.resolve('@deepseek-ai/dsh-llm');
      const mod = await import(pathToFileURL(resolved).href);
      if (typeof mod.HarnessError === 'function') return mod.HarnessError;
    } catch { /* try the next host module path */ }
  }
  return undefined;
}

export async function attachHost(ctx, config = {}) {
  const HarnessErrorCtor = await resolveHarnessErrorCtor(config);
  const promptsDirNow = () => configuredPromptsDirOf(config);
  let embeddedRuntime = null;
  let embeddedOwnerToken = undefined;
  let embeddedPanelToken = undefined;
  if (config.embeddedHost && !config.client) {
    embeddedRuntime = await ensureEmbeddedHost({ ...(isObject(config.embeddedHost) ? config.embeddedHost : {}), environment: config.environment ?? process.env });
    embeddedOwnerToken = embeddedRuntime.credentials.tokens.ownerToken;
    embeddedPanelToken = embeddedRuntime.credentials.tokens.panelToken;
  }
  const baseUrl = embeddedRuntime?.baseUrl ?? config.baseUrl ?? process.env.MOSS_TEAM_URL ?? 'http://127.0.0.1:39410';
  const adapterToken = embeddedRuntime?.credentials.tokens.adapterToken ?? config.adapterToken ?? process.env.MOSS_TEAM_ADAPTER_TOKEN ?? '';
  const embeddedOwnerPreferred = typeof embeddedOwnerToken === 'string' && embeddedOwnerToken ? embeddedOwnerToken : undefined;
  const debugPerfConfig = config.debugPerf === true ? { enabled: true } : (isObject(config.debugPerf) ? config.debugPerf : { enabled: process.env.MOSS_TEAM_DEBUG_PERF === '1' });
  const perf = createPerfObserver(debugPerfConfig);
  if (perf.enabled) perf.start();
  const client = config.client ?? new MossHttpClient({ baseUrl, adapterToken, fetchImpl: config.fetchImpl, perf: perf.enabled ? perf : null });
  const adapterInstanceId = config.adapterInstanceId ?? `dsh-s1b-${process.pid}`;
  const warnings = [];
  const warn = (code, message) => {
    const item = { code, message, atMs: (config.now ?? Date.now)() };
    warnings.push(item);
    if (warnings.length > 200) warnings.shift();
    if (config.diagnosticsFile) {
      try { fs.appendFileSync(path.resolve(config.diagnosticsFile), JSON.stringify(item) + '\n'); } catch { /* diagnostics only */ }
    }
    try { config.onWarning?.(item); } catch { /* diagnostics only */ }
  };
  let agentsService;
  const liveAgentsService = () => {
    if (agentsService) return agentsService;
    try { agentsService = typeof ctx?.get === 'function' ? ctx.get('agents') : (config.agents ?? ctx?.agents); } catch { agentsService = undefined; }
    return agentsService;
  };
  const inheritedBaselines = new Map();
  const inheritedNamesOf = (agent) => {
    const names = new Set([...FIXED_TOOL_NAMES, ...LEADER_REST_TOOL_NAMES]);
    const extra = typeof config.inheritedToolNames === 'function' ? config.inheritedToolNames(agent) : config.inheritedToolNames;
    if (Array.isArray(extra)) for (const n of extra) if (typeof n === 'string' && n) names.add(n);
    const sid = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;
    const getAll = agent?.ctx?.tools?.getAll;
    if (typeof getAll === 'function') {
      const restricted = typeof sid === 'string' && leaderSurface?.applied?.has?.(sid) === true;
      let snapshot = typeof sid === 'string' ? inheritedBaselines.get(sid) : null;
      if (!snapshot || !restricted) {
        try {
          const live = getAll.call(agent.ctx.tools, agent) ?? [];
          if (Array.isArray(live)) {
            const liveNames = live.map((item) => item?.name).filter((item) => typeof item === 'string' && item);
            if (liveNames.length > 0) {
              snapshot = [...new Set([...FIXED_TOOL_NAMES, ...LEADER_REST_TOOL_NAMES, ...liveNames])];
              if (typeof sid === 'string') inheritedBaselines.set(sid, snapshot);
            }
          }
        } catch { /* tool registry not readable: configured names remain */ }
      }
      if (Array.isArray(snapshot)) for (const n of snapshot) names.add(n);
    }
    return [...names];
  };
  let hostConfigResolved;
  if (config.hostConfigResolved && typeof config.hostConfigResolved === 'object') hostConfigResolved = config.hostConfigResolved;
  else if (config.hostConfig || config.globalConfig || config.workspaceConfig) hostConfigResolved = resolveHostConfig({ global: config.globalConfig ?? {}, workspace: config.workspaceConfig ?? config.hostConfig ?? {}, environment: config.environmentConfig ?? {} });
  else if (config.workspaceRoot && config.loadHostConfigFiles === true) hostConfigResolved = loadHostConfigFiles({ workspaceRoot: config.workspaceRoot, env: config.environment ?? process.env });
  else if (promptsDirNow() && fs.existsSync(path.join(promptsDirNow(), PROMPTS_WORKFLOW_FILE))) hostConfigResolved = loadHostConfigFiles({ env: config.environment ?? process.env, workspaceConfigPath: path.join(promptsDirNow(), PROMPTS_WORKFLOW_FILE) });
  else hostConfigResolved = resolveHostConfig({});
  for (const message of hostConfigResolved.warnings ?? []) warn('host_config_warning', message);
  const hostConfig = hostConfigResolved.config;
  const trackedAgents = new Map();
  const disposedAgents = new WeakSet();
  const agentGenerations = new WeakMap();
  const sessionGenerations = new Map();
  let pluginDisposed = false;
  const isSurfaceAgentLive = (agent, sid) => {
    if (pluginDisposed || !agent || typeof agent !== 'object') return false;
    if (disposedAgents.has(agent)) return false;
    const tracked = trackedAgents.get(sid);
    if (tracked && tracked !== agent) return false;
    const assigned = agentGenerations.get(agent);
    if (assigned !== undefined && assigned !== (sessionGenerations.get(sid) ?? 0)) return false;
    return true;
  };
  const trackSessionAgent = (sid, agent) => {
    const previous = trackedAgents.get(sid);
    if (previous && previous !== agent) {
      disposedAgents.add(previous);
      try { leaderSurface?.forget(previous, sid); } catch { /* best effort */ }
    }
    agentGenerations.set(agent, sessionGenerations.get(sid) ?? 0);
    trackedAgents.set(sid, agent);
  };
  const authoritySnapshots = new Map();
  const fetchAuthoritySnapshot = async (sid, agent = undefined, signal = undefined) => {
    const raw = await client.authorityStatus(sid, { timeoutMs: config.authorityStatusTimeoutMs ?? 1500, signal });
    const normalized = normalizeAuthority(raw);
    if (normalized) {
      const live = !pluginDisposed && (agent && typeof agent === 'object' ? isSurfaceAgentLive(agent, sid) : (trackedAgents.has(sid) ? isSurfaceAgentLive(trackedAgents.get(sid), sid) : !sessionGenerations.has(sid)));
      if (live) authoritySnapshots.set(sid, normalized);
    } else if (!agent || isSurfaceAgentLive(agent, sid)) authoritySnapshots.delete(sid);
    return raw;
  };
  const leaderSurface = config.leaderModePolicy !== false && typeof client.authorityStatus === 'function'
    ? createLeaderModeSurface({ getAuthority: fetchAuthoritySnapshot, onWarning: (code, message) => warn(code, message), inheritedNamesOf, canApply: isSurfaceAgentLive })
    : null;
  const hookForwarding = { ...CODE_DEFAULTS.hookForwarding, ...(hostConfig.hookForwarding ?? {}) };
  const positiveMs = (value, fallback) => Number.isInteger(value) && value > 0 && value <= 60000 ? value : fallback;
  const preExecuteBudgetMs = positiveMs(config.budgetMs, hookForwarding.preExecuteBudgetMs);
  const preExecuteAttemptTimeoutMs = positiveMs(config.attemptTimeoutMs, hookForwarding.attemptTimeoutMs);
  const postExecuteBudgetMs = positiveMs(config.postBudgetMs, hookForwarding.postExecuteBudgetMs);
  const preStepBudgetMs = positiveMs(config.stepBudgetMs, hookForwarding.preStepBudgetMs);
  const observationTimeoutMs = positiveMs(config.observationTimeoutMs, hookForwarding.observationTimeoutMs);
  const maxAttempts = Number.isInteger(config.maxAttempts) && config.maxAttempts >= 1 && config.maxAttempts <= 4 ? config.maxAttempts : hookForwarding.maxAttempts;
  const minRetryRemainingMs = Number.isInteger(config.minRetryRemainingMs) && config.minRetryRemainingMs >= 0 && config.minRetryRemainingMs <= 60000 ? config.minRetryRemainingMs : hookForwarding.minRetryRemainingMs;
  const forwarder = new HookForwarder({
    client, adapterInstanceId, adapterVersion: config.adapterVersion, now: config.now,
    defaultBudgetMs: preExecuteBudgetMs, attemptTimeoutMs: preExecuteAttemptTimeoutMs,
    maxAttempts, minRetryRemainingMs,
    observationTimeoutMs,
    retryBaseMs: config.retryBaseMs,
    retryMaxMs: config.retryMaxMs,
    random: config.random,
  });
  const constraintConfig = resolveConstraintHostConfig(hostConfig.constraints, isObject(config.constraints) ? config.constraints : {});
  const constraintProjectionTracker = new ConstraintProjectionTracker();
  const constraintCoopEvents = new Map();
  const constraintPresetSet = new Set(Array.isArray(constraintConfig.allowedPresets) ? constraintConfig.allowedPresets : (config.allowedToolPresets ?? config.allowedPromptPresets ?? ['moss-team']));
  const explicitConstraintEnable = isObject(config.constraints) && config.constraints.enabled !== undefined;
  const constraintAgentAllowed = (agentHint, sessionId = undefined) => {
    if (explicitConstraintEnable) return true;
    let agent = agentHint?.agent ?? (agentHint?.ctx ? agentHint : null);
    if (!agent && sessionId) {
      try { agent = findAgentForSession(sessionId, agentHint, { getAgents: () => liveAgentsService(), ctx }); } catch { agent = null; }
    }
    if (!agent) return false;
    const preset = readAgentPreset(ctx, agent);
    return preset.status === 'ok' && constraintPresetSet.has(preset.presetId);
  };
  const constraintStateDirPath = config.constraintDurableDir ?? config.constraintDataDir ?? (typeof config.constraintStateDir === 'string' && config.constraintStateDir ? config.constraintStateDir : null) ?? (embeddedRuntime?.home ? path.join(embeddedRuntime.home, 'data', 'constraint') : null) ?? ((embeddedRuntime || client instanceof MossHttpClient) ? path.join(os.homedir(), '.dsh', 'moss-team', 'host', 'data', 'constraint') : null);
  const constraintPromptOverrides = new Map();
  const constraintDefaultPromptTexts = new Map();
  const setConstraintPromptOverrides = (teamId, overrides) => {
    if (typeof teamId !== 'string' || !teamId) return;
    const entries = overrides && typeof overrides === 'object' ? Object.entries(overrides) : [];
    if (entries.length === 0) constraintPromptOverrides.delete(teamId);
    else constraintPromptOverrides.set(teamId, new Map(entries));
  };
  const setConstraintDefaultPromptTexts = (document) => {
    constraintDefaultPromptTexts.clear();
    const rules = Array.isArray(document?.rules) ? document.rules : [];
    for (const rule of rules) {
      if (!rule || typeof rule !== 'object') continue;
      if (typeof rule.templateId !== 'string' || !rule.templateId || typeof rule.promptText !== 'string' || !rule.promptText.trim()) continue;
      if (!constraintDefaultPromptTexts.has(rule.templateId)) constraintDefaultPromptTexts.set(rule.templateId, rule.promptText);
    }
  };
  const resolveConstraintPromptText = (teamId, params) => {
    const templateId = typeof params?.messageTemplateId === 'string' ? params.messageTemplateId : '';
    const overrideText = teamId ? constraintPromptOverrides.get(teamId)?.get(templateId) : undefined;
    const defaultText = templateId ? constraintDefaultPromptTexts.get(templateId) : undefined;
    return renderConstraintMessage(params ?? {}, { overrideText, defaultText });
  };
  const nativeTurnStats = new Map();
  const nativeTurnInitialized = new Set();
  const nativeTurnSeeding = new Set();
  const nativeTurnSeedBuffer = new Map();
  const nativeTurnReplaying = new Set();
  const agentStartSources = new Map();
  const applyNativeTurnEvent = (sessionId, nativeEvent) => {
    if (!sessionId || !nativeEvent || typeof nativeEvent !== 'object') return;
    if (nativeTurnSeeding.has(sessionId) && !nativeTurnReplaying.has(sessionId)) {
      const buffer = nativeTurnSeedBuffer.get(sessionId) ?? [];
      buffer.push(nativeEvent);
      nativeTurnSeedBuffer.set(sessionId, buffer);
      return;
    }
    const eventType = typeof nativeEvent.type === 'string' ? nativeEvent.type : '';
    const compactionLifecycle = ['compaction/start', 'compaction/summary', 'compaction/end'].includes(eventType);
    if (!['turn/start', 'tool/result', 'assistant/message'].includes(eventType) && !compactionLifecycle) return;
    const stats = nativeTurnStats.get(sessionId) ?? { currentTurn: null, totalTurns: null, compactionGeneration: 0, compactedBaselineTurn: 0, toolResultTurns: new Map(), compactionStarted: new Set(), compactionSummarized: new Set(), compactionSuccessful: new Set() };
    if (Number.isInteger(nativeEvent.seq)) {
      if (Number.isInteger(stats.lastSeq) && nativeEvent.seq <= stats.lastSeq) return;
      stats.lastSeq = nativeEvent.seq;
    }
    const eventTurn = Number.isInteger(nativeEvent.data?.turn) ? nativeEvent.data.turn : null;
    if (nativeEvent.type === 'turn/start' && eventTurn !== null) {
      if (!Number.isInteger(stats.currentTurn) || eventTurn >= stats.currentTurn) stats.currentTurn = eventTurn;
      stats.totalTurns = Math.max(Number.isInteger(stats.totalTurns) ? stats.totalTurns : 0, eventTurn);
      delete stats.finalMarkdown;
    }
    if (nativeEvent.type === 'tool/result' && eventTurn !== null) {
      const callId = typeof nativeEvent.data?.message?.toolCallId === 'string' ? nativeEvent.data.message.toolCallId : (typeof nativeEvent.data?.callId === 'string' ? nativeEvent.data.callId : null);
      if (callId && (!Number.isInteger(stats.toolResultTurns.get(callId)) || eventTurn >= stats.toolResultTurns.get(callId))) {
        if (!stats.toolResultTurns.has(callId) && stats.toolResultTurns.size >= 512) { const oldestCall = stats.toolResultTurns.keys().next().value; stats.toolResultTurns.delete(oldestCall); }
        stats.toolResultTurns.set(callId, eventTurn);
      }
    }
    if (nativeEvent.type === 'assistant/message') {
      const content = nativeEvent.data?.message?.content ?? nativeEvent.data?.content;
      const text = typeof content === 'string' ? content : (Array.isArray(content) ? content.filter((part) => part && part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n') : '');
      if (text) stats.finalMarkdown = text;
    }
    const compactionData = nativeEvent.data && typeof nativeEvent.data === 'object' ? nativeEvent.data : {};
    const compactionId = typeof compactionData.compactionId === 'string' && compactionData.compactionId ? compactionData.compactionId : null;
    const capSet = (set, max) => { while (set.size > max) set.delete(set.values().next().value); };
    if (eventType === 'compaction/start' && compactionId) {
      stats.compactionStarted = stats.compactionStarted ?? new Set(); stats.compactionStarted.add(compactionId); capSet(stats.compactionStarted, 512);
    } else if (eventType === 'compaction/summary' && compactionId) {
      stats.compactionSummarized = stats.compactionSummarized ?? new Set(); stats.compactionSummarized.add(compactionId); capSet(stats.compactionSummarized, 512);
    } else if (eventType === 'compaction/end' && compactionId) {
      stats.compactionStarted = stats.compactionStarted ?? new Set(); stats.compactionSummarized = stats.compactionSummarized ?? new Set(); stats.compactionSuccessful = stats.compactionSuccessful ?? new Set();
      const endError = compactionData.error;
      const validTurn = Object.prototype.hasOwnProperty.call(compactionData, 'turn') && (compactionData.turn === null || Number.isInteger(compactionData.turn));
      const successful = (endError === undefined || endError === null) && validTurn && stats.compactionStarted.has(compactionId) && stats.compactionSummarized.has(compactionId) && !stats.compactionSuccessful.has(compactionId);
      if (successful) {
        const candidateTurn = Number.isInteger(compactionData.turn) ? compactionData.turn : (Number.isInteger(stats.currentTurn) ? stats.currentTurn : (Number.isInteger(stats.compactedBaselineTurn) ? stats.compactedBaselineTurn : 0));
        stats.compactedBaselineTurn = Math.max(Number.isInteger(stats.compactedBaselineTurn) ? stats.compactedBaselineTurn : 0, candidateTurn);
        stats.compactionSuccessful.add(compactionId);
        stats.compactionSuccessCount = (Number.isInteger(stats.compactionSuccessCount) ? stats.compactionSuccessCount : 0) + 1;
        stats.compactionGeneration = stats.compactionSuccessCount;
      }
    }
    nativeTurnStats.delete(sessionId); nativeTurnStats.set(sessionId, stats);
    if (nativeTurnStats.size > 512) { const firstKey = nativeTurnStats.keys().next().value; nativeTurnStats.delete(firstKey); nativeTurnInitialized.delete(firstKey); agentStartSources.delete(firstKey); }
  };
  const nativeTurnSeedInflight = new Map();
  const runNativeTurnSeed = async (sessionId) => {
    nativeTurnSeeding.add(sessionId);
  nativeTurnSeedBuffer.set(sessionId, []);
  try {
    const agent = constraintLiveAgent(sessionId);
    if (typeof agent?.session?.readEvents !== 'function') return;
    const events = await agent.session.readEvents();
    if (!Array.isArray(events)) return;
    const ordered = events.slice().sort((a, b) => (Number.isInteger(a?.seq) ? a.seq : Number.MAX_SAFE_INTEGER) - (Number.isInteger(b?.seq) ? b.seq : Number.MAX_SAFE_INTEGER));
    if (ordered.length > 0) nativeTurnStats.delete(sessionId);
    const buffered = nativeTurnSeedBuffer.get(sessionId) ?? [];
    const combined = ordered.concat(buffered).sort((a, b) => (Number.isInteger(a?.seq) ? a.seq : Number.MAX_SAFE_INTEGER) - (Number.isInteger(b?.seq) ? b.seq : Number.MAX_SAFE_INTEGER));
    nativeTurnReplaying.add(sessionId);
    let sawCompaction = false;
    for (const item of combined) { const event = item?.event && typeof item.event === 'object' ? item.event : item; const before = nativeTurnStats.get(sessionId)?.compactionGeneration ?? 0; applyNativeTurnEvent(sessionId, event); if ((nativeTurnStats.get(sessionId)?.compactionGeneration ?? 0) > before) sawCompaction = true; }
    nativeTurnReplaying.delete(sessionId);
    if (!sawCompaction) {
      const stats = nativeTurnStats.get(sessionId);
      const source = agentStartSources.get(sessionId);
      const hasTurnEnd = combined.some((item) => (item?.event ?? item)?.type === 'turn/end');
      if (stats && (source === 'resume' || hasTurnEnd)) {
        if (Number.isInteger(stats.currentTurn)) stats.compactedBaselineTurn = stats.currentTurn;
        stats.compactionGeneration = 0;
      }
    }
    nativeTurnInitialized.add(sessionId);
  } catch {
    nativeTurnReplaying.delete(sessionId);
    for (const event of nativeTurnSeedBuffer.get(sessionId) ?? []) { try { applyNativeTurnEvent(sessionId, event); } catch { /* best effort */ } }
  } finally {
    nativeTurnReplaying.delete(sessionId);
    nativeTurnSeeding.delete(sessionId);
    nativeTurnSeedBuffer.delete(sessionId);
  }
  };
  const initializeNativeTurnStats = (sessionId) => {
    if (!sessionId || nativeTurnInitialized.has(sessionId)) return Promise.resolve();
    const existing = nativeTurnSeedInflight.get(sessionId);
    if (existing) return existing;
    let task;
    task = (async () => {
      try { await runNativeTurnSeed(sessionId); }
      finally { if (nativeTurnSeedInflight.get(sessionId) === task) nativeTurnSeedInflight.delete(sessionId); }
    })();
    nativeTurnSeedInflight.set(sessionId, task);
    return task;
  };
  const resolveLeaderSessionForTeam = async (teamId) => {
    const leaders = await listManagedLeaders(teamId);
    let sessionId = leaders.length === 1 ? leaders[0] : null;
    if (!sessionId) {
      try { sessionId = workspaceTeamService?.leaderForTeam?.(teamId) ?? null; } catch { sessionId = null; }
    }
    if (!sessionId) {
      let list = [];
      try { list = liveAgentsService()?.list?.() ?? []; } catch { list = []; }
      for (const candidate of list) {
        const sid = candidate?.session?.id ?? candidate?.sessionId ?? candidate?.id ?? null;
        if (typeof sid !== 'string' || !sid) continue;
        try {
          const candidateBinding = await resolveBinding(sid, { agent: candidate });
          if (candidateBinding?.managed === true && candidateBinding.teamId === teamId && candidateBinding.role === 'leader') { sessionId = sid; break; }
        } catch { /* try next live agent */ }
      }
    }
    return sessionId;
  };
  const constraintNotifyService = {
    async deliver(args = {}) {
      const teamId = args.teamId;
      const target = args.target && typeof args.target === 'object' ? args.target : null;
      if (typeof teamId !== 'string' || !teamId || !target) throw new PortError('HOST_NOTIFY_SCOPE_MISMATCH', 'notify requires teamId and typed target', { retryable: false });
      const templateId = typeof args.templateId === 'string' ? args.templateId : 'constraint.notify';
      const reasonCode = typeof args.reasonCode === 'string' ? args.reasonCode : 'CONSTRAINT_NOTIFY';
      const overrideText = constraintPromptOverrides.get(teamId)?.get(templateId);
      const defaultText = constraintDefaultPromptTexts.get(templateId);
      const text = renderConstraintMessage({ messageTemplateId: templateId, reasonCode, params: args.params ?? {} }, { overrideText, defaultText });
      if (target.kind !== 'leader' && target.kind !== 'member') throw new PortError('HOST_NOTIFY_TARGET_UNSUPPORTED', 'unsupported notify target kind', { retryable: false });
      let sessionId = typeof target.sessionId === 'string' && target.sessionId ? target.sessionId : (typeof target.agentId === 'string' && target.agentId ? target.agentId : null);
      if (!sessionId && target.kind === 'leader') sessionId = await resolveLeaderSessionForTeam(teamId);
      if (!sessionId && target.kind === 'member') {
        let list = [];
        try { list = liveAgentsService()?.list?.() ?? []; } catch { list = []; }
        const wanted = [target.id, target.memberId].filter((value) => typeof value === 'string' && value);
        const hit = list.find((agent) => {
          const names = [agent?.id, agent?.name, agent?.session?.id, agent?.session?.header?.name, agent?.memberId].filter((value) => typeof value === 'string');
          return names.some((name) => wanted.includes(name));
        });
        if (hit) sessionId = hit.session?.id ?? hit.id ?? null;
      }
      if (!sessionId) throw new PortError('HOST_NOTIFY_TARGET_UNAVAILABLE', 'notify target session could not be resolved', { retryable: true });
      const agent = findAgentForSession(sessionId, undefined, { getAgents: () => liveAgentsService(), ctx });
      let binding;
      if (agent) {
        const preset = readAgentPreset(ctx, agent);
        if (preset.status !== 'ok' || !constraintPresetSet.has(preset.presetId)) throw new PortError('HOST_NOTIFY_PRESET_FORBIDDEN', 'notify target is outside moss-team presets', { retryable: false });
        binding = await resolveBinding(sessionId, { agent });
      } else if (target.kind === 'leader') {
        binding = await resolveBinding(sessionId);
      } else {
        throw new PortError('HOST_NOTIFY_TARGET_UNAVAILABLE', 'notify target agent is not live', { retryable: true });
      }
      if (!binding || binding.managed !== true || binding.teamId !== teamId) throw new PortError('HOST_NOTIFY_SCOPE_MISMATCH', 'notify target is outside the scoped team', { retryable: false });
      if (target.kind === 'leader' && binding.role !== 'leader') throw new PortError('HOST_NOTIFY_SCOPE_MISMATCH', 'notify leader target is not a leader binding', { retryable: false });
      if (target.kind === 'member' && binding.role !== 'member' && binding.role !== 'reviewer') throw new PortError('HOST_NOTIFY_SCOPE_MISMATCH', 'notify member target is not a member binding', { retryable: false });
      const digest = crypto.createHash('sha256').update(String(args.idempotencyKey ?? (teamId + ':' + templateId))).digest('hex').slice(0, 24);
      const requestId = typeof args.requestId === 'string' && /^moss-[a-z-]+:[A-Za-z0-9_.:+-]{1,180}$/.test(args.requestId) ? args.requestId : 'moss-notify:' + digest;
      const timeoutMs = Number.isInteger(config.notifyPromptTimeoutMs) && config.notifyPromptTimeoutMs >= 100 ? Math.min(config.notifyPromptTimeoutMs, 600000) : 10000;
      const delivered = await deliverConstraintMessage({
        ctx, sessionId, text, signal: args.signal, promptMode: 'queue', requestId, timeoutMs,
        unavailableCode: 'HOST_NOTIFY_UNAVAILABLE', rejectedCode: 'HOST_NOTIFY_REJECTED',
      });
      return { status: 'applied', result: { channel: 'session', sessionId, role: target.kind, requestId, templateId, delivered: true, transport: delivered.channel, ...(delivered.messageId ? { messageId: delivered.messageId } : {}) } };
    },
  };
  const HEARTBEAT_MAX_UNCONSUMED_TICKS = 3;
  const HEARTBEAT_SCHEDULE_WARN_INTERVAL_MS = 300000;
  const heartbeatPendingByTeam = new Map();
  const heartbeatScheduleWarnAt = new Map();
  const heartbeatNow = () => (typeof config.now === 'function' ? config.now() : Date.now());
  const heartbeatMarkConsumedForSession = (sessionId) => {
    let matched = false;
    for (const pending of heartbeatPendingByTeam.values()) {
      if (pending.sessionId === sessionId) { pending.consumed = true; matched = true; }
    }
    return matched;
  };
  const heartbeatScheduleEntries = async (sessionId) => {
    let schedule;
    try { schedule = typeof ctx?.get === 'function' ? ctx.get('schedule') : undefined; } catch { schedule = undefined; }
    if (!schedule) { try { schedule = ctx?.schedule; } catch { schedule = undefined; } }
    if (!schedule) return { ok: false, reason: 'schedule_unavailable' };
    try {
      let entries;
      if (typeof schedule.catalog === 'function') {
        entries = await schedule.catalog();
      } else if (typeof schedule.list === 'function') {
        const listed = await schedule.list({ limit: 500 });
        entries = Array.isArray(listed?.items) ? listed.items : listed;
      } else {
        return { ok: false, reason: 'schedule_api_unavailable' };
      }
      if (!Array.isArray(entries)) return { ok: false, reason: 'schedule_invalid' };
      return { ok: true, entries };
    } catch (error) {
      return { ok: false, reason: String(error?.code ?? error?.message ?? 'schedule_read_failed').slice(0, 80) };
    }
  };
  const heartbeatHasArmedSchedule = (entries, sessionId) => entries.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const owner = entry.target && typeof entry.target === 'object' ? entry.target.sessionId ?? null : entry.sessionId ?? null;
    if (typeof owner !== 'string' || owner !== sessionId) return false;
    return entry.status !== 'ended' && entry.status !== 'inactive';
  });
  const heartbeatQueuedInAgent = (sessionId, messageId) => {
    if (!messageId) return null;
    const agent = constraintLiveAgent(sessionId);
    const inbox = agent?.inbox;
    if (!inbox) return null;
    const lists = [inbox.nextTurn, inbox.nextStep];
    for (const list of lists) {
      if (Array.isArray(list) && list.some((item) => item && typeof item === 'object' && item.id === messageId)) return true;
    }
    return false;
  };
  const heartbeatGateDiagnostics = () => ({
    maxUnconsumedTicks: HEARTBEAT_MAX_UNCONSUMED_TICKS,
    pendingTeams: heartbeatPendingByTeam.size,
    pending: Object.fromEntries([...heartbeatPendingByTeam.entries()].map(([teamId, pending]) => [teamId, { ...pending }])),
  });
  const constraintSnapshotProvider = typeof constraintConfig.snapshotProvider === 'function'
    ? constraintConfig.snapshotProvider
    : (typeof config.constraintSnapshotProvider === 'function' ? config.constraintSnapshotProvider : undefined);
  const constraintSupplyRequired = constraintConfig.enabled === true && constraintConfig.mode === 'enforce' && isObject(constraintConfig.supply) && constraintConfig.supply.mode === 'orleans';
let constraintHost = null;
let constraintEnforcementUnavailable = false;
let constraintTimerService = null;
let constraintDurableState = null;
let constraintContextDisposed = false;
  const constraintContextScheduler = new Map();
  const contextOpenTurns = new Set();
const constraintContextControllers = new Map();
const contextMaintenanceEnabled = config.constraintContextMaintenance !== false;
const contextMaintenanceInitialBackoffMs = Number.isFinite(config.constraintMaintenanceInitialBackoffMs) && config.constraintMaintenanceInitialBackoffMs > 0 ? Math.floor(config.constraintMaintenanceInitialBackoffMs) : 5000;
const contextMaintenanceMaxBackoffMs = Number.isFinite(config.constraintMaintenanceMaxBackoffMs) && config.constraintMaintenanceMaxBackoffMs > 0 ? Math.max(contextMaintenanceInitialBackoffMs, Math.floor(config.constraintMaintenanceMaxBackoffMs)) : 300000;
const contextMaintenanceTimeoutMs = Number.isFinite(config.constraintMaintenanceTimeoutMs) && config.constraintMaintenanceTimeoutMs > 0 ? Math.floor(config.constraintMaintenanceTimeoutMs) : 240000;
const contextSchedulerState = (sessionId) => {
  let state = constraintContextScheduler.get(sessionId);
  if (!state) { state = { timer: null, running: false, attempts: 0, backoffMs: contextMaintenanceInitialBackoffMs, generation: 0, lastOutcome: null, lastError: null }; constraintContextScheduler.set(sessionId, state); }
  return state;
};
const nextContextBackoff = (state) => {
  const step = Math.min(Math.max(0, state.attempts - 1), 10);
  state.backoffMs = Math.min(contextMaintenanceMaxBackoffMs, contextMaintenanceInitialBackoffMs * (2 ** step));
  return state.backoffMs;
};
const armContextMaintenance = (sessionId, state, bindingHint, delayMs) => {
    if (constraintContextDisposed || !contextMaintenanceEnabled || !constraintHost || constraintContextScheduler.get(sessionId) !== state || state.running || state.timer) return;
  state.timer = setTimeout(() => { state.timer = null; void runContextMaintenance(sessionId, state, bindingHint); }, Math.max(0, delayMs));
  state.timer?.unref?.();
};
  const scheduleContextMaintenance = (sessionId, bindingHint = null, delayMs = 0) => {
    if (!sessionId || constraintContextDisposed || !contextMaintenanceEnabled || !constraintHost) return;
    const state = contextSchedulerState(sessionId);
    armContextMaintenance(sessionId, state, bindingHint, delayMs);
  };
  const scheduleContextMaintenanceAtTurnStart = (sessionId, bindingHint = null) => {
    if (!sessionId || constraintContextDisposed || !contextMaintenanceEnabled || !constraintHost) return;
    const state = contextSchedulerState(sessionId);
    if (state.running) return;
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    state.attempts = 0;
    state.backoffMs = contextMaintenanceInitialBackoffMs;
    armContextMaintenance(sessionId, state, bindingHint, 0);
  };
const runContextMaintenance = async (sessionId, state, bindingHint = null) => {
  if (constraintContextDisposed || state.running) {
    if (state.inflight) await state.inflight;
    return;
  }
  const agent = constraintLiveAgent(sessionId);
  if (!agent || !contextOpenTurns.has(sessionId)) {
    state.attempts += 1;
    state.lastOutcome = 'deferred-turn-closed';
    state.lastError = 'TURN_NOT_OPEN';
    armContextMaintenance(sessionId, state, bindingHint, nextContextBackoff(state));
    return;
  }
  state.running = true;
  let resolveInflight = null;
  state.inflight = new Promise((resolve) => { resolveInflight = resolve; });
  state.attempts += 1;
  const controller = new AbortController();
    if (!constraintContextControllers.has(sessionId)) constraintContextControllers.set(sessionId, new Set());
    constraintContextControllers.get(sessionId).add(controller);
  const timeout = setTimeout(() => controller.abort(new Error('context maintenance timeout')), contextMaintenanceTimeoutMs);
  timeout?.unref?.();
  let retryDelay = null;
  try {
    const binding = bindingHint ?? await resolveBinding(sessionId, agent);
    if (!binding || binding.managed !== true || !constraintAgentAllowed(agent, sessionId)) { state.running = false; state.lastOutcome = 'skipped-scope'; return; }
    const outcome = await constraintHost.observe({ trigger: 'context/prepare', sessionId, binding, exec: agent, payload: { scheduled: true, idle: true }, signal: controller.signal });
    if (constraintContextDisposed) { state.lastOutcome = 'cancelled-disposed'; return; }
    const actions = Array.isArray(outcome?.result?.actions) ? outcome.result.actions : [];
    const compactActions = actions.filter((action) => action && action.type === 'moss.context.compact');
    const compactApplied = compactActions.some((action) => action.status === 'applied');
    const compactNoopOrReplayed = compactActions.some((action) => action.status === 'noop' || action.status === 'replayed');
    const failed = Boolean(outcome?.error) || actions.some((action) => action && (action.status === 'failed' || action.status === 'timeout'));
    if (compactApplied && !failed) {
      state.generation += 1;
      state.attempts = 0;
      state.backoffMs = contextMaintenanceInitialBackoffMs;
      state.lastOutcome = 'compact-applied';
      state.lastError = null;
    } else if (failed) {
      state.lastOutcome = 'failed';
      state.lastError = String(outcome?.error?.code ?? outcome?.error?.message ?? actions.find((action) => action && action.status === 'failed')?.reasonCode ?? 'CONTEXT_MAINTENANCE_FAILED').slice(0, 120);
      retryDelay = nextContextBackoff(state);
    } else if (compactNoopOrReplayed) {
      state.lastOutcome = compactActions.some((action) => action.status === 'replayed') ? 'replayed' : 'noop';
      state.lastError = null;
    } else {
      state.attempts = 0;
      state.backoffMs = contextMaintenanceInitialBackoffMs;
      state.lastOutcome = 'evaluated';
      state.lastError = null;
    }
  } catch (error) {
    if (!constraintContextDisposed) {
      state.lastOutcome = 'failed';
      state.lastError = String(error?.code ?? error?.message ?? error).slice(0, 120);
      retryDelay = nextContextBackoff(state);
    } else {
      state.lastOutcome = 'cancelled-disposed';
    }
  } finally {
    clearTimeout(timeout);
    const releaseSessionControllers = constraintContextControllers.get(sessionId);
    if (releaseSessionControllers) { releaseSessionControllers.delete(controller); if (releaseSessionControllers.size === 0) constraintContextControllers.delete(sessionId); }
    state.running = false;
    if (resolveInflight) resolveInflight();
    state.inflight = null;
  }
  if (retryDelay !== null && !constraintContextDisposed) armContextMaintenance(sessionId, state, bindingHint, retryDelay);
};
const runContextMaintenanceNow = async (sessionId, bindingHint = null) => {
  const state = contextSchedulerState(sessionId);
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  await runContextMaintenance(sessionId, state, bindingHint);
  return state;
};
const defaultTimerSync = async (args) => {
    if (!constraintTimerService) throw new PortError('HOST_TIMER_UNAVAILABLE', 'team timer service unavailable', { retryable: true });
    return constraintTimerService.sync({ teamId: args.teamId, desired: args.desired, reasonCode: args.reasonCode });
  };
  const constraintLiveAgent = (sessionId) => {
    try {
      const agent = findAgentForSession(sessionId, undefined, { getAgents: () => liveAgentsService(), ctx }) ?? serviceOf('agents')?.get?.(sessionId);
      return agent ?? null;
    } catch { return null; }
  };
  const scopedConstraintService = (agent, serviceName) => {
    try {
      const holders = [agent?.ctx, ctx, agent?.ctx?.reflect, ctx?.reflect];
      let presets = null;
      for (const holder of holders) {
        if (!holder) continue;
        try { if (typeof holder.get === 'function') { const hit = holder.get('agentPresets', false) ?? holder.get('agentPresets'); if (hit) { presets = hit; break; } } } catch { /* next holder */ }
        try { if (holder.agentPresets) { presets = holder.agentPresets; break; } } catch { /* next holder */ }
      }
      if (presets && typeof presets.serviceFor === 'function') {
        const hit = presets.serviceFor(agent, serviceName);
        if (hit) return hit;
      }
    } catch { /* fall through to context lookups */ }
    try { const hit = agent?.ctx?.get?.(serviceName); if (hit) return hit; } catch { /* try root */ }
    try { const hit = serviceOf(serviceName); if (hit) return hit; } catch { /* unavailable */ }
    return undefined;
  };
  const defaultPruneToolResults = async (args) => {
    const agent = constraintLiveAgent(args.sessionId);
    if (!agent) throw new PortError('HOST_PRUNE_UNAVAILABLE', 'prune target live agent unavailable', { retryable: true });
    const prunePreset = readAgentPreset(ctx, agent);
    if (prunePreset.status !== 'ok' || !constraintPresetSet.has(prunePreset.presetId)) throw new PortError('PORT_SCOPE_MISMATCH', 'prune target is not a moss-team agent', { retryable: false });
    const pruner = scopedConstraintService(agent, 'toolResultPruner');
    if (typeof pruner?.pruneSession !== 'function') throw new PortError('HOST_PRUNE_UNAVAILABLE', 'DSH toolResultPruner service unavailable for target scope', { retryable: true });
    const session = agent.session ?? serviceOf('sessions')?.get?.(args.sessionId);
    if (!session) throw new PortError('HOST_PRUNE_UNAVAILABLE', 'target session unavailable', { retryable: true });
    if (args.signal?.aborted) throw new PortError('EXTERNAL_ABORT', 'prune aborted before side effect', { retryable: false });
    const result = pruner.pruneSession(session);
    const pruned = Array.isArray(result?.pruned) ? result.pruned : [];
    return { status: pruned.length > 0 ? 'applied' : 'noop', result: { prunedCount: pruned.length, charsRemoved: Number.isFinite(result?.charsRemoved) ? result.charsRemoved : 0, callIds: pruned.map((item) => typeof item?.callId === 'string' ? item.callId.slice(0, 128) : null).filter(Boolean).slice(0, 16) } };
  };
  const defaultCompactContext = async (args) => {
    const agent = constraintLiveAgent(args.sessionId);
    if (!agent) throw new PortError('HOST_COMPACT_UNAVAILABLE', 'compact target live agent unavailable', { retryable: true });
    const compactPreset = readAgentPreset(ctx, agent);
    if (compactPreset.status !== 'ok' || !constraintPresetSet.has(compactPreset.presetId)) throw new PortError('PORT_SCOPE_MISMATCH', 'compact target is not a moss-team agent', { retryable: false });
    const compaction = scopedConstraintService(agent, 'compaction');
    if (typeof compaction?.compactNow !== 'function') throw new PortError('HOST_COMPACT_UNAVAILABLE', 'DSH compaction service unavailable for target scope', { retryable: true });
    try {
      const result = await compaction.compactNow(agent, args.signal);
      if (result === null || result === undefined) return { status: 'noop', result: { compacted: false, compressed: false, compactionId: null, startSeq: null, summarySeq: null } };
      return { status: 'applied', result: { compactionId: typeof result?.compactionId === 'string' ? result.compactionId.slice(0, 128) : null, startSeq: Number.isInteger(result?.startSeq) ? result.startSeq : null, summarySeq: Number.isInteger(result?.summarySeq) ? result.summarySeq : null, endSeq: Number.isInteger(result?.endSeq) ? result.endSeq : null, shadowedTokenCount: Number.isFinite(result?.shadowedTokenCount) ? result.shadowedTokenCount : null } };
    } catch (error) {
      const raw = String(error?.code ?? error?.message ?? error);
      const reason = raw.toLowerCase();
      const mapped = reason.includes('persistence') ? 'HOST_COMPACT_PERSISTENCE'
        : reason.includes('summary') ? 'HOST_COMPACT_SUMMARY'
        : reason.includes('changed') ? 'HOST_COMPACT_CHANGED'
        : reason.includes('cancel') ? 'HOST_COMPACT_CANCELLED'
        : reason.includes('commit') ? 'HOST_COMPACT_COMMIT'
        : reason.includes('busy') ? 'HOST_COMPACT_BUSY' : 'HOST_COMPACT_FAILED';
      throw new PortError(mapped, raw.slice(0, 120), { retryable: false });
    }
  };
  const defaultMemberReadyToRest = async (args) => {
    const clearing = args.ready === false;
    let memberId = typeof args.memberId === 'string' && args.memberId ? args.memberId : null;
    const agent = constraintLiveAgent(args.sessionId);
    if (!agent && !clearing) throw new PortError('HOST_MEMBER_REST_UNAVAILABLE', 'member readyToRest target live agent unavailable', { retryable: true });
    if (agent) {
      const restPreset = readAgentPreset(ctx, agent);
      const binding = await resolveBinding(args.sessionId, { agent });
      const bindingUsable = binding && binding.managed === true;
      if (clearing) {
        if (bindingUsable && binding.teamId !== args.teamId) throw new PortError('PORT_SCOPE_MISMATCH', 'member readyToRest target binding mismatch', { retryable: false });
        if (bindingUsable && binding.role !== 'member' && binding.role !== 'reviewer') throw new PortError('PORT_SCOPE_MISMATCH', 'member readyToRest target binding mismatch', { retryable: false });
        if (bindingUsable && (restPreset.status !== 'ok' || !constraintPresetSet.has(restPreset.presetId))) throw new PortError('PORT_SCOPE_MISMATCH', 'member readyToRest target is not a moss-team agent', { retryable: false });
        if (bindingUsable && !memberId && typeof binding.memberId === 'string') memberId = binding.memberId;
      } else {
        if (restPreset.status !== 'ok' || !constraintPresetSet.has(restPreset.presetId)) throw new PortError('PORT_SCOPE_MISMATCH', 'member readyToRest target is not a moss-team agent', { retryable: false });
        if (!bindingUsable || binding.teamId !== args.teamId || (binding.role !== 'member' && binding.role !== 'reviewer')) throw new PortError('PORT_SCOPE_MISMATCH', 'member readyToRest target binding mismatch', { retryable: false });
        if (!memberId && typeof binding.memberId === 'string') memberId = binding.memberId;
      }
    }
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId : null;
    if (!memberId || !sessionId || typeof args.teamId !== 'string' || !args.teamId) throw new PortError('HOST_MEMBER_REST_UNAVAILABLE', 'memberId/sessionId unavailable', { retryable: true });
    const token = embeddedOwnerPreferred ?? (typeof config.ownerToken === 'string' && config.ownerToken.trim() ? config.ownerToken.trim() : String(process.env.MOSS_TEAM_OWNER_TOKEN ?? '').trim());
    if (!token) throw new PortError('HOST_MEMBER_REST_UNAVAILABLE', 'owner token unavailable for readyToRest clear', { retryable: true });
    let leaders = [];
    try { leaders = await listManagedLeaders(args.teamId); } catch { leaders = []; }
    let ownerSessionId = typeof config.ownerSessionId === 'string' && config.ownerSessionId ? config.ownerSessionId : (leaders.length === 1 ? leaders[0] : null);
    if (!ownerSessionId) { try { ownerSessionId = workspaceTeamService?.leaderForTeam?.(args.teamId) ?? null; } catch { ownerSessionId = null; } }
    if (!ownerSessionId) throw new PortError('HOST_MEMBER_REST_UNAVAILABLE', 'leader session unavailable for owner-authenticated readyToRest clear', { retryable: true });
    const fetchImpl = config.fetchImpl ?? globalThis.fetch;
    const root = String(baseUrl).replace(/\/+$/, '');
    const headers = { authorization: 'Bearer ' + token, 'x-moss-owner-session-id': ownerSessionId, 'content-type': 'application/json', accept: 'application/json' };
    const timeoutMs = Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? Math.min(args.timeoutMs, 3000) : 1000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer?.unref?.();
    const signal = args.signal ? AbortSignal.any([args.signal, controller.signal]) : controller.signal;
    try {
      const collabResponse = await fetchImpl(root + '/v1/teams/' + encodeURIComponent(args.teamId) + '/collaboration', { method: 'GET', headers, signal });
      const collab = await collabResponse.json().catch(() => null);
      const collabLeaderEpoch = collab && typeof collab === 'object' ? (Number.isInteger(collab.leaderEpoch) ? collab.leaderEpoch : (Number.isInteger(collab.leader?.leaderEpoch) ? collab.leader.leaderEpoch : null)) : null;
      if (!collabResponse.ok || !collab || typeof collab !== 'object' || !Number.isInteger(collab.rosterRevision) || collabLeaderEpoch === null) throw new PortError('HOST_MEMBER_REST_UNAVAILABLE', 'team collaboration state unavailable', { retryable: true });
      const ready = !clearing;
      const response = await fetchImpl(root + '/v1/teams/' + encodeURIComponent(args.teamId) + '/members/ready-to-rest', { method: 'POST', headers, body: JSON.stringify({ memberId, sessionId, ready, expectedRosterRevision: collab.rosterRevision, expectedLeaderEpoch: collabLeaderEpoch }), signal });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body || body.ok !== true) throw new PortError('HOST_MEMBER_REST_FAILED', 'readyToRest update rejected: ' + String(body?.error?.code ?? response.status).slice(0, 64), { retryable: false });
      return { status: body.changed === false ? 'noop' : 'applied', result: { readyToRest: body.readyToRest === true, cleared: body.readyToRest === false, changed: body.changed === true, memberRevision: Number.isInteger(body.memberRevision) ? body.memberRevision : null, membershipRevision: Number.isInteger(body.membershipRevision) ? body.membershipRevision : null, rosterRevision: Number.isInteger(body.rosterRevision) ? body.rosterRevision : collab.rosterRevision, leaderEpoch: Number.isInteger(body.leaderEpoch) ? body.leaderEpoch : collabLeaderEpoch } };
    } catch (error) {
      if (error instanceof PortError) throw error;
      throw new PortError('HOST_MEMBER_REST_UNAVAILABLE', String(error?.name === 'AbortError' ? 'HOST_TIMEOUT' : (error?.code ?? error?.message ?? error)).slice(0, 120), { retryable: true });
    } finally {
      clearTimeout(timer);
    }
  };
  const constraintToolRestrictState = new Map();
  const attachSuggestionRecent = new Map();
  const attachSuggestionCooldownMs = Number.isFinite(config.attachSuggestionCooldownMs) && config.attachSuggestionCooldownMs >= 0 ? Math.floor(config.attachSuggestionCooldownMs) : 300000;
  const defaultSuggestAttachPaths = async (args) => {
    const paths = Array.isArray(args.paths) ? args.paths.filter((value) => typeof value === 'string' && value.length > 0 && value.length <= 512).slice(0, 32) : [];
    if (paths.length === 0) throw new PortError('HOST_ATTACH_NO_PATHS', 'no typed local paths available for advisory suggestion', { retryable: false });
    const uniquePaths = [...new Set(paths)];
    const teamId = typeof args.teamId === 'string' ? args.teamId : '';
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId : '';
    if (!sessionId) throw new PortError('HOST_ATTACH_NO_TARGET', 'attach suggestion target session unavailable', { retryable: false });
    const nowMs = (typeof config.now === 'function' ? config.now : Date.now)();
    for (const [key, expiresAtMs] of attachSuggestionRecent) {
      if (!(expiresAtMs > nowMs)) attachSuggestionRecent.delete(key);
    }
    const cooldownKey = (path) => teamId + '\n' + sessionId + '\n' + path;
    const freshPaths = uniquePaths.filter((path) => {
      const expiresAtMs = attachSuggestionRecent.get(cooldownKey(path));
      return !(Number.isFinite(expiresAtMs) && expiresAtMs > nowMs);
    });
    const suppressedCount = uniquePaths.length - freshPaths.length;
    const templateId = 'constraint.attach.suggest-paths.v1';
    if (freshPaths.length === 0) {
      return { status: 'noop', result: { advisory: true, suggestionCount: 0, suppressedCount, delivered: false, templateId } };
    }
    const overrideText = teamId ? constraintPromptOverrides.get(teamId)?.get(templateId) : undefined;
    const defaultText = constraintDefaultPromptTexts.get(templateId);
    const text = renderConstraintMessage({ messageTemplateId: templateId, reasonCode: 'ATTACHMENT_PATHS_UNATTACHED', params: { paths: freshPaths } }, { overrideText, defaultText });
    let delivered;
    try {
      delivered = await deliverConstraintMessage({
        ctx, sessionId, text, signal: args.signal,
        promptMode: constraintConfig.promptInjectMode === 'queue' ? 'queue' : 'steer',
        requestId: typeof args.idempotencyKey === 'string' && args.idempotencyKey ? 'moss-attach:' + crypto.createHash('sha256').update(args.idempotencyKey).digest('hex').slice(0, 24) : undefined,
        unavailableCode: 'HOST_ATTACH_DELIVERY_UNAVAILABLE',
        rejectedCode: 'HOST_ATTACH_DELIVERY_REJECTED',
      });
    } catch (error) {
      if (error instanceof PortError) throw error;
      throw new PortError('HOST_ATTACH_DELIVERY_UNAVAILABLE', String(error?.message ?? error).slice(0, 160), { retryable: true });
    }
    const expiresAtMs = nowMs + attachSuggestionCooldownMs;
    for (const path of freshPaths) attachSuggestionRecent.set(cooldownKey(path), expiresAtMs);
    while (attachSuggestionRecent.size > 512) attachSuggestionRecent.delete(attachSuggestionRecent.keys().next().value);
    return {
      status: 'applied',
      result: {
        advisory: true, suggestionCount: freshPaths.length, suppressedCount,
        delivered: true, channel: delivered.channel, templateId,
        ...(delivered.messageId ? { messageId: delivered.messageId } : {}),
        ...(delivered.channel === 'session-controller' ? { accepted: true } : {}),
      },
    };
  };
  const defaultToolRestrict = async (args) => {
    const agent = constraintLiveAgent(args.sessionId);
    if (!agent) throw new PortError('HOST_RESTRICT_UNAVAILABLE', 'tool restrict target live agent unavailable', { retryable: true });
    const restrictPreset = readAgentPreset(ctx, agent);
    if (restrictPreset.status !== 'ok' || !constraintPresetSet.has(restrictPreset.presetId)) throw new PortError('PORT_SCOPE_MISMATCH', 'tool restrict target is not a moss-team agent', { retryable: false });
    const denyTools = Array.isArray(args.denyTools) ? args.denyTools.filter((name) => typeof name === 'string' && /^[a-z][a-zA-Z0-9_.-]{1,63}$/.test(name)) : [];
    if (denyTools.length === 0) throw new PortError('HOST_RESTRICT_INVALID', 'denyTools must contain valid tool names', { retryable: false });
    if (typeof agent.ctx?.tools?.restrict !== 'function') throw new PortError('HOST_RESTRICT_UNAVAILABLE', 'DSH agent tools.restrict unavailable', { retryable: true });
    const sessionId = args.sessionId;
    const current = constraintToolRestrictState.get(sessionId);
    const merged = [...new Set([...(current?.denyTools ?? []), ...denyTools])].sort();
    const unchanged = Boolean(current) && merged.length === current.denyTools.length;
    if (!unchanged) {
      const dispose = agent.ctx.tools.restrict({ denyTools: merged, reasonCode: args.reasonCode, turnId: args.turnId, turnRevision: args.turnRevision });
      constraintToolRestrictState.set(sessionId, { denyTools: merged, dispose: typeof dispose === 'function' ? dispose : null });
    }
    const state = constraintToolRestrictState.get(sessionId);
    return { status: 'applied', result: { denyTools: [...merged], count: merged.length, unchanged, effective: state?.dispose != null || typeof agent.ctx.tools.restrict === 'function' } };
  };
  const baseConstraintProjection = createConstraintProjectionProvider({ tracker: constraintProjectionTracker, snapshotProvider: constraintSnapshotProvider });
  const liveAgentRunning = (sessionId) => {
    const agent = constraintLiveAgent(sessionId);
    if (!agent) return undefined;
    const status = typeof agent.status === 'string' ? agent.status : (typeof agent.getStatus === 'function' ? agent.getStatus() : undefined);
    if (status === 'running') return true;
    if (status === 'idle') return false;
    return undefined;
  };
  const liveContextProjection = async (sessionId) => {
    const agent = constraintLiveAgent(sessionId);
    const session = agent?.session;
    if (!session) return null;
    const out = {};
    if (Number.isInteger(session.seq) && session.seq >= 0) out.contextRevision = session.seq;
    try {
      if (typeof session.deriveMessages === 'function') {
        const messages = session.deriveMessages();
        if (Array.isArray(messages)) out.toolResultCount = messages.filter((message) => message && message.role === 'tool').length;
      }
    } catch { /* deriveMessages unavailable: omit toolResultCount */ }
    let meter;
    try { meter = scopedConstraintService(agent, 'tokenMeter'); } catch { meter = undefined; }
    if (typeof meter?.measure === 'function') {
      try {
        const measured = await meter.measure(session);
        if (typeof measured?.totalTokens === 'number' && Number.isFinite(measured.totalTokens) && measured.totalTokens >= 0) out.estimatedTokens = Math.floor(measured.totalTokens);
      } catch { /* measurement unavailable: omit estimatedTokens */ }
    }
    if (typeof meter?.contextPressure === 'function') {
      try {
        const pressure = await meter.contextPressure(session);
        if (Number.isInteger(pressure?.contextWindow) && pressure.contextWindow >= 0) out.tokenBudget = pressure.contextWindow;
      } catch { /* pressure unavailable: omit tokenBudget */ }
    }
    return Object.keys(out).length > 0 ? out : null;
  };
  const hostReadyToRestProjection = async (args) => {
    const sessionId = args?.sessionId ?? args?.binding?.sessionId ?? args?.scope?.sessionId;
    const binding = args?.binding;
    if (typeof sessionId !== 'string' || !sessionId || !binding || binding.managed !== true || (binding.role !== 'member' && binding.role !== 'reviewer') || typeof binding.teamId !== 'string' || !binding.teamId) return null;
    const agent = constraintLiveAgent(sessionId);
    if (!agent) return null;
    const preset = readAgentPreset(ctx, agent);
    if (preset.status !== 'ok' || !constraintPresetSet.has(preset.presetId)) return null;
    const memberId = typeof binding.memberId === 'string' && binding.memberId ? binding.memberId : null;
    if (!memberId) return null;
    const token = embeddedOwnerPreferred ?? (typeof config.ownerToken === 'string' && config.ownerToken.trim() ? config.ownerToken.trim() : String(process.env.MOSS_TEAM_OWNER_TOKEN ?? '').trim());
    if (!token) return null;
    let leaders = [];
    try { leaders = await listManagedLeaders(binding.teamId); } catch { leaders = []; }
    const ownerSessionId = typeof config.ownerSessionId === 'string' && config.ownerSessionId ? config.ownerSessionId : (leaders.length === 1 ? leaders[0] : null);
    if (!ownerSessionId) return null;
    const fetchImpl = config.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') return null;
    const root = String(baseUrl).replace(/\/+$/, '');
    const headers = { authorization: 'Bearer ' + token, 'x-moss-owner-session-id': ownerSessionId, accept: 'application/json' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1000);
    timer?.unref?.();
    try {
      const query = '?memberId=' + encodeURIComponent(memberId) + '&sessionId=' + encodeURIComponent(sessionId);
      const response = await fetchImpl(root + '/v1/teams/' + encodeURIComponent(binding.teamId) + '/members/ready-to-rest' + query, { method: 'GET', headers, signal: controller.signal });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body || body.ok !== true || typeof body.readyToRest !== 'boolean') return null;
      return { readyToRest: body.readyToRest, membershipRevision: Number.isInteger(body.membershipRevision) ? body.membershipRevision : (Number.isInteger(body.memberRevision) ? body.memberRevision : 0), rosterRevision: Number.isInteger(body.rosterRevision) ? body.rosterRevision : null, leaderEpoch: Number.isInteger(body.leaderEpoch) ? body.leaderEpoch : null };
    } catch { return null; }
    finally { clearTimeout(timer); }
  };
  const defaultConstraintProjection = async (args) => {
    const projection = await baseConstraintProjection(args);
    const memberState = await hostReadyToRestProjection(args);
    if (memberState) projection.member = { ...(projection.member ?? {}), readyToRest: memberState.readyToRest, membershipRevision: memberState.membershipRevision };
    const teamBinding = args?.binding;
    let teamSessionId = args?.sessionId ?? args?.binding?.sessionId ?? args?.scope?.sessionId;
    if (typeof teamSessionId === 'string' && teamSessionId.startsWith('system:timer:')) teamSessionId = null;
    if (args?.trigger === 'timer/tick' && !teamSessionId) {
      const timerTeamId = teamBinding?.teamId ?? args?.teamId ?? args?.scope?.teamId;
      if (typeof timerTeamId === 'string' && timerTeamId) {
        try { teamSessionId = await resolveLeaderSessionForTeam(timerTeamId); } catch { teamSessionId = null; }
        if (!teamSessionId && /^session-/.test(timerTeamId)) teamSessionId = timerTeamId;
      }
    }
    let turnFinalMarkdown = '';
    if (typeof teamSessionId === 'string' && teamSessionId) {
      const currentRunning = liveAgentRunning(teamSessionId);
      if (currentRunning !== undefined && teamBinding?.managed === true && (teamBinding.role === 'member' || teamBinding.role === 'reviewer' || teamBinding.role === 'leader' || teamBinding.role === 'analyst')) projection.member = { ...(projection.member ?? {}), running: currentRunning };
      const liveContext = await liveContextProjection(teamSessionId);
      if (liveContext) projection.context = { ...(projection.context ?? {}), ...liveContext };
      await initializeNativeTurnStats(teamSessionId);
      const nativeStats = nativeTurnStats.get(teamSessionId);
      if (nativeStats) {
        if (typeof nativeStats.finalMarkdown === 'string' && nativeStats.finalMarkdown) turnFinalMarkdown = nativeStats.finalMarkdown;
        nativeTurnStats.delete(teamSessionId); nativeTurnStats.set(teamSessionId, nativeStats);
        const context = { ...(projection.context ?? {}) };
        if (Number.isInteger(nativeStats.currentTurn) && nativeStats.currentTurn >= 0) {
          const baseline = Number.isInteger(nativeStats.compactedBaselineTurn) && nativeStats.compactedBaselineTurn >= 0 ? nativeStats.compactedBaselineTurn : 0;
          context.totalTurns = Math.max(0, nativeStats.currentTurn - baseline);
        } else if (Number.isInteger(nativeStats.totalTurns) && nativeStats.totalTurns >= 0) context.totalTurns = nativeStats.totalTurns;
        context.compactionGeneration = Number.isInteger(nativeStats.compactionGeneration) && nativeStats.compactionGeneration >= 0 ? nativeStats.compactionGeneration : 0;
        if (Number.isInteger(nativeStats.currentTurn) && nativeStats.currentTurn >= 0 && nativeStats.toolResultTurns.size > 0) {
          const liveAgent = constraintLiveAgent(teamSessionId);
          let messages = null;
          try { messages = typeof liveAgent?.session?.deriveMessages === 'function' ? liveAgent.session.deriveMessages() : null; } catch { messages = null; }
          if (Array.isArray(messages)) {
            const toolMessages = messages.filter((message) => message && message.role === 'tool');
            if (toolMessages.length > 0) {
              let oldestAge = 0; let tracked = 0;
              for (const message of toolMessages) {
                const callId = typeof message.toolCallId === 'string' ? message.toolCallId : null;
                const producedTurn = callId ? nativeStats.toolResultTurns.get(callId) : undefined;
                if (!Number.isInteger(producedTurn)) continue;
                tracked += 1;
                oldestAge = Math.max(oldestAge, Math.max(0, nativeStats.currentTurn - producedTurn));
              }
              if (tracked > 0) context.oldestToolResultAgeTurns = oldestAge;
            }
          }
        }
        if (Object.keys(context).length > 0) projection.context = context;
      }
    }
    const teamRoleBinding = teamBinding?.managed === true && typeof teamBinding.teamId === 'string' && teamBinding.teamId && typeof teamSessionId === 'string' && teamSessionId && (teamBinding.role === 'leader' || teamBinding.role === 'member' || teamBinding.role === 'reviewer' || teamBinding.role === 'analyst');
    const teamSystemBinding = teamBinding?.managed === true && typeof teamBinding.teamId === 'string' && teamBinding.teamId && teamBinding.roleScope === 'system';
    const leaderTurnEnd = args?.trigger === 'turn/end' && (teamBinding?.role === 'leader' || teamBinding?.roleScope === 'leader');
    if (leaderTurnEnd && !turnFinalMarkdown && typeof teamSessionId === 'string' && teamSessionId) {
      try {
        const liveAgent = constraintLiveAgent(teamSessionId);
        const messages = typeof liveAgent?.session?.deriveMessages === 'function' ? liveAgent.session.deriveMessages() : null;
        if (Array.isArray(messages)) {
          for (let index = messages.length - 1; index >= 0; index -= 1) {
            const message = messages[index];
            if (!message || message.role !== 'assistant') continue;
            const content = message.content;
            const text = typeof content === 'string' ? content : (Array.isArray(content) ? content.filter((part) => part && part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n') : '');
            if (text) { turnFinalMarkdown = text; break; }
          }
        }
      } catch { /* fallback unavailable: no local path extraction */ }
    }
    if (teamRoleBinding || teamSystemBinding) {
      const token = embeddedOwnerPreferred ?? (typeof config.ownerToken === 'string' && config.ownerToken.trim() ? config.ownerToken.trim() : String(process.env.MOSS_TEAM_OWNER_TOKEN ?? '').trim());
      const fetchImpl = config.fetchImpl ?? globalThis.fetch;
      if (token && typeof fetchImpl === 'function') {
        let leaders = [];
        try { leaders = await listManagedLeaders(teamBinding.teamId); } catch { leaders = []; }
        const ownerSessionId = typeof config.ownerSessionId === 'string' && config.ownerSessionId ? config.ownerSessionId : (leaders.length === 1 ? leaders[0] : (args?.trigger === 'timer/tick' && teamSessionId ? teamSessionId : null));
        if (ownerSessionId) {
          const root = String(baseUrl).replace(/\/+$/, '');
          const headers = { authorization: 'Bearer ' + token, 'x-moss-owner-session-id': ownerSessionId, accept: 'application/json' };
          try {
            const collab = await fetchImpl(root + '/v1/teams/' + encodeURIComponent(teamBinding.teamId) + '/collaboration', { method: 'GET', headers });
            const collabBody = await collab.json().catch(() => null);
            if (collab.ok && collabBody && Array.isArray(collabBody.members)) {
              const roleMap = { leader: 'leader', developer: 'developer', analyst: 'analyst', reviewer: 'reviewer', member: 'developer' };
              const members = [];
              for (const item of collabBody.members) {
                if (members.length >= 256) break;
                if (!item || typeof item !== 'object' || typeof item.memberId !== 'string') continue;
                if (typeof item.status === 'string' && item.status !== 'active') continue;
                const entry = { memberId: item.memberId, roleScope: roleMap[item.role] };
                if (!entry.roleScope) continue;
                const activeSessions = Array.isArray(item.activeSessionIds) ? item.activeSessionIds.filter((sid) => typeof sid === 'string' && sid) : [];
                if (activeSessions.length > 0) entry.sessionId = activeSessions[0];
                if (activeSessions.length > 0) {
                  const states = activeSessions.map((sid) => liveAgentRunning(sid));
                  if (states.some((state) => state === true)) entry.running = true;
                  else if (states.every((state) => typeof state === 'boolean') || liveAgentsService()) entry.running = false;
                }
                if (teamBinding.memberId === item.memberId && memberState) entry.readyToRest = memberState.readyToRest;
                members.push(entry);
              }
              projection.roster = { available: true, members };
              if (members.length > 0 && members.every((member) => typeof member.running === 'boolean')) {
                const runningCount = members.filter((member) => member.running).length;
                projection.roster.runningCount = runningCount;
                projection.roster.running = runningCount;
              }
            }
            const coopResponse = await fetchImpl(root + '/v1/teams/' + encodeURIComponent(teamBinding.teamId) + '/settings/coop', { method: 'GET', headers });
            const coopBody = await coopResponse.json().catch(() => null);
            if (coopResponse.ok && coopBody && typeof coopBody.status === 'string') projection.coop = { enabled: coopBody.status === 'on' };
            else if (coopResponse.ok && coopBody && typeof coopBody.enabled === 'boolean') projection.coop = { enabled: coopBody.enabled };
            if (leaderTurnEnd && projection.coop && typeof projection.coop.enabled === 'boolean') {
              const coopEvent = constraintCoopEvents.get(teamBinding.teamId);
              if (coopEvent) {
                constraintCoopEvents.delete(teamBinding.teamId);
                const turnId = Number.isInteger(args?.scope?.turnId) && args.scope.turnId >= 0 ? args.scope.turnId : undefined;
                projection.coop = { ...projection.coop, eventKind: coopEvent.eventKind, actorRole: coopEvent.actorRole, targetRole: coopEvent.targetRole, ...(turnId !== undefined ? { turnId } : {}) };
              }
            }
            const snapshotUrl = root + '/v1/teams/' + encodeURIComponent(teamBinding.teamId) + '/constraint/snapshot' + (leaderTurnEnd ? '?includeAttachments=1' : '');
            const snapshotResponse = await fetchImpl(snapshotUrl, { method: 'GET', headers });
            const snapshotBody = await snapshotResponse.json().catch(() => null);
            if (snapshotResponse.ok && snapshotBody?.ok === true && typeof snapshotBody === 'object') {
              if (snapshotBody.board && typeof snapshotBody.board === 'object') {
                const board = {};
                for (const key of ['actionableCount', 'inProgressCount', 'unassignedInProgressCount', 'revision']) if (Number.isInteger(snapshotBody.board[key]) && snapshotBody.board[key] >= 0) board[key] = snapshotBody.board[key];
                if (Object.keys(board).length > 0) projection.board = board;
              }
              if (snapshotBody.discussion && typeof snapshotBody.discussion === 'object') {
                const discussion = {};
                if (typeof snapshotBody.discussion.available === 'boolean') discussion.available = snapshotBody.discussion.available;
                if (typeof snapshotBody.discussion.hasActiveRound === 'boolean') discussion.hasActiveRound = snapshotBody.discussion.hasActiveRound;
                for (const key of ['roundRevision', 'total', 'pending', 'awaitingLeader']) if (Number.isInteger(snapshotBody.discussion[key]) && snapshotBody.discussion[key] >= 0) discussion[key] = snapshotBody.discussion[key];
                if (Object.keys(discussion).length > 0) projection.discussion = discussion;
              }
              if (typeof teamBinding.memberId === 'string' && teamBinding.memberId && snapshotBody.inProgressByAssignee && typeof snapshotBody.inProgressByAssignee === 'object' && !Array.isArray(snapshotBody.inProgressByAssignee)) {
                const byAssignee = snapshotBody.inProgressByAssignee;
                const hasTask = (memberId) => Number.isInteger(byAssignee[memberId]) ? byAssignee[memberId] > 0 : false;
                projection.member = { ...(projection.member ?? {}), hasInProgressTask: hasTask(teamBinding.memberId) };
                if (projection.roster && Array.isArray(projection.roster.members)) {
                  projection.roster.members = projection.roster.members.map((member) => ({ ...member, hasInProgressTask: hasTask(member.memberId) }));
                }
              }
              if (leaderTurnEnd && turnFinalMarkdown) {
                const paths = extractLocalPaths(turnFinalMarkdown);
                if (paths.length > 0) {
                  const checked = validateHostAttachmentsProjection(snapshotBody.attachments);
                  if (checked.ok) {
                    const unattached = unattachedLocalPaths(paths, checked.value.items);
                    if (unattached.length > 0) projection.attachments = { attachedCount: checked.value.attachedCount, unattachedPaths: unattached };
                    else projection.attachments = { attachedCount: checked.value.attachedCount, unattachedPaths: [] };
                  }
                }
              }
            }
          } catch { /* Host unavailable: leave roster/coop absent so rules report missing fields */ }
        }
      }
    }
    const teamId = args?.scope?.teamId ?? args?.teamId ?? args?.binding?.teamId;
    if (typeof teamId === 'string' && teamId && (args?.binding?.managed === true || args?.trigger === 'timer/tick')) {
      try { constraintTimerService?.ensureTeam?.(teamId); } catch { /* supervision registration is best effort */ }
    }
    const timer = teamId ? constraintTimerService?.snapshot(teamId) : null;
    if (timer) projection.timer = timer;
    const boardCounts = projection.board;
    if (boardCounts && Number.isInteger(boardCounts.actionableCount) && Number.isInteger(boardCounts.inProgressCount)) {
      const desired = boardCounts.actionableCount > 0 ? 'active' : (boardCounts.inProgressCount === 0 ? 'none' : 'keep');
      if (desired !== 'keep') {
        const timerActive = timer?.active === true;
        let scheduleAvailable = false;
        let scheduleArmed = null;
        if (args?.trigger === 'turn/end' && typeof teamSessionId === 'string' && teamSessionId) {
          try {
            const scheduleState = await heartbeatScheduleEntries(teamSessionId);
            if (scheduleState.ok) {
              scheduleAvailable = true;
              scheduleArmed = heartbeatHasArmedSchedule(scheduleState.entries, teamSessionId);
            }
          } catch { /* schedule probe is best effort */ }
        }
        const outOfSync = desired === 'active'
          ? (!timerActive || (scheduleAvailable && scheduleArmed === false))
          : (timerActive || (scheduleAvailable && scheduleArmed === true));
        projection.timerSync = { desired, timerActive, scheduleAvailable, scheduleArmed, outOfSync };
      }
    }
    return projection;
  };
  const timerSyncNoticeAt = new Map();
  const evaluateTimerSyncReminder = async (sessionId) => {
    if (!constraintHost || typeof sessionId !== 'string' || !sessionId) return;
    let binding = null;
    try { binding = await resolveBinding(sessionId, undefined, { allowCache: true }); } catch { binding = null; }
    if (!binding || binding.managed !== true || binding.role !== 'leader') return;
    let projection;
    try { projection = await defaultConstraintProjection({ trigger: 'turn/end', sessionId, binding }); } catch { return; }
    const syncState = projection?.timerSync;
    if (!syncState) return;
    if (syncState.outOfSync !== true) { timerSyncNoticeAt.delete(sessionId); return; }
    const at = typeof config.now === 'function' ? config.now() : Date.now();
    if (at - (timerSyncNoticeAt.get(sessionId) ?? 0) < 15000) return;
    timerSyncNoticeAt.set(sessionId, at);
    const actionable = projection.board?.actionableCount ?? 0;
    const inProgress = projection.board?.inProgressCount ?? 0;
    const text = `任务板状态与定时任务状态不一致（当前可执行 ${actionable} 项、进行中 ${inProgress} 项）。请立即调用 dmt_sync_team_timer 同步：有可执行工作时 action=start，没有可执行或进行中工作时 action=stop。`;
    try {
      await deliverConstraintMessage({ ctx, sessionId, text, promptMode: constraintConfig.promptInjectMode === 'queue' ? 'queue' : 'steer' });
    } catch (error) {
      warn('timer_sync_notice_failed', String(error?.code ?? error?.message ?? error).slice(0, 120));
    }
  };
  const leaderAttentionNoticeAt = new Map();
  const promptLeaderIfInactive = async (leaderSessionId, text, kind) => {
    if (typeof leaderSessionId !== 'string' || !leaderSessionId) return { delivered: false, reason: 'leader_missing' };
    if (liveAgentRunning(leaderSessionId) === true) return { delivered: false, reason: 'leader_active' };
    const at = typeof config.now === 'function' ? config.now() : Date.now();
    const key = leaderSessionId + ':' + kind;
    if (at - (leaderAttentionNoticeAt.get(key) ?? 0) < 5000) return { delivered: false, reason: 'throttled' };
    leaderAttentionNoticeAt.set(key, at);
    try {
      const delivered = await deliverConstraintMessage({ ctx, sessionId: leaderSessionId, text, promptMode: 'queue' });
      return { delivered: true, ...delivered };
    } catch (error) {
      leaderAttentionNoticeAt.delete(key);
      warn('leader_execution_prompt_failed', String(error?.code ?? error?.message ?? error).slice(0, 120));
      return { delivered: false, reason: 'delivery_failed' };
    }
  };
  let constraintSupplyState = null;
  let constraintSupplyTimer = null;
  let constraintSupplyRefreshController = null;
  let constraintSupplyRefreshPromise = null;
  let constraintSupplyClients = null;
  if (constraintConfig.enabled === true) {
    try {
      const supplyConfig = isObject(constraintConfig.supply) ? constraintConfig.supply : null;
      const orleansSupply = supplyConfig?.mode === 'orleans' ? supplyConfig : null;
      let allowedSupplyCapabilities = null;
      let supplyRevision = null;
      let supplyHash = null;
      let bootstrapSupply = null;
      let bootstrapCompiledRuleSet = null;
      let ruleSetDocument = constraintConfig.ruleSet;
      if (orleansSupply) {
        if (typeof orleansSupply.sessionId !== 'string' || !orleansSupply.sessionId || typeof orleansSupply.teamId !== 'string' || !orleansSupply.teamId) throw new Error('constraint orleans supply requires sessionId and teamId');
        bootstrapSupply = createOrleansConstraintSupply({ client, sessionId: orleansSupply.sessionId, teamId: orleansSupply.teamId });
        const fetched = await bootstrapSupply.fetch();
        ruleSetDocument = fetched.ruleSetDocument;
        bootstrapCompiledRuleSet = fetched.ruleSet;
        setConstraintPromptOverrides(orleansSupply.teamId, fetched.promptOverrides);
        supplyRevision = fetched.ruleSet.ruleSetRevision;
        supplyHash = fetched.ruleSet.sourceHash;
        allowedSupplyCapabilities = new Set(fetched.capabilities.supports.map((item) => item.type + '@' + item.version));
        constraintSupplyState = { mode: 'orleans', sessionId: orleansSupply.sessionId, teamId: orleansSupply.teamId, loadedRevision: supplyRevision, loadedHash: supplyHash, invalidated: false, lastError: null };
      }
      if (!ruleSetDocument && typeof constraintConfig.ruleSetPath === 'string' && constraintConfig.ruleSetPath) {
        ruleSetDocument = JSON.parse(fs.readFileSync(resolveConstraintRuleSetPath(constraintConfig.ruleSetPath, promptsDirNow()), 'utf8'));
      }
      if (!ruleSetDocument && !orleansSupply) {
        const builtins = await import('../constraint/builtins/first-batch.js');
        ruleSetDocument = typeof builtins.getBuiltinRuleSet === 'function' ? builtins.getBuiltinRuleSet() : builtins.createBuiltinRuleSet?.();
      }
      if (!ruleSetDocument) throw new Error('ruleSet, ruleSetPath or built-in rule set required when constraints.enabled=true');
      setConstraintDefaultPromptTexts(ruleSetDocument);
      let hostPortBindings = constraintConfig.portBindings ?? createDshHostPortBindings({
        ctx,
        hostServices: { notify: constraintNotifyService.deliver, timerSync: defaultTimerSync, pruneToolResults: defaultPruneToolResults, compactContext: defaultCompactContext, memberReadyToRest: defaultMemberReadyToRest, suggestAttachPaths: defaultSuggestAttachPaths, toolRestrict: defaultToolRestrict, ...(isObject(config.constraintHostServices) ? config.constraintHostServices : {}) },
        onWarning: (code, message) => warn(code, message),
        promptInjectMode: constraintConfig.promptInjectMode === 'queue' ? 'queue' : 'steer',
        resolvePromptText: resolveConstraintPromptText,
      });
      if (allowedSupplyCapabilities) hostPortBindings = new Map([...hostPortBindings].filter(([, binding]) => allowedSupplyCapabilities.has(binding.type + '@' + binding.version)));
      const supplyClients = new Map();
      constraintSupplyClients = supplyClients;
      if (bootstrapSupply) supplyClients.set(orleansSupply.sessionId + '|' + orleansSupply.teamId, bootstrapSupply);
      const getSupplyClient = (sessionId, teamId) => {
        const key = sessionId + '|' + teamId;
        if (!supplyClients.has(key)) supplyClients.set(key, createOrleansConstraintSupply({ client, sessionId, teamId }));
        return supplyClients.get(key);
      };
      const supplyInvalidatingCodes = new Set(['ORLEANS_RULE_SET_CHANGED', 'ORLEANS_RULE_SET_HASH_MISMATCH', 'ORLEANS_AUTHORITY_STALE', 'ORLEANS_AUTHORITY_ROLLBACK', 'constraint_rule_set_changed']);
      const recordSupplyFailure = (error, fallbackCode = 'constraint_supply_unavailable') => {
        const code = String(error?.causeCode ?? error?.code ?? error?.message ?? error ?? fallbackCode).slice(0, 160);
        constraintSupplyState.lastError = code;
        if (supplyInvalidatingCodes.has(code)) constraintSupplyState.invalidated = true;
        return code;
      };
      const orleansAuthorityProvider = orleansSupply ? async ({ sessionId: requestSessionId, teamId, binding, signal }) => {
        const tid = teamId ?? binding?.teamId;
        let sid = requestSessionId ?? binding?.sessionId;
        if ((typeof sid !== 'string' || !sid) && typeof tid === 'string' && tid) {
          if (orleansSupply.teamId === tid && typeof orleansSupply.sessionId === 'string' && orleansSupply.sessionId) sid = orleansSupply.sessionId;
          else {
            try { const leaders = await listManagedLeaders(tid); if (leaders.length > 0) sid = leaders[0]; } catch { /* fall through to error */ }
          }
        }
        if (typeof sid !== 'string' || !sid || typeof tid !== 'string' || !tid) throw Object.assign(new Error('constraint supply scope unavailable'), { code: 'AUTHORITY_INVALID' });
        try {
          if (constraintSupplyState.invalidated) throw Object.assign(new Error('constraint supply invalidated; reload required'), { code: 'AUTHORITY_STALE', causeCode: constraintSupplyState.lastError ?? 'constraint_supply_invalidated' });
          try { constraintTimerService?.ensureTeam?.(tid); } catch { /* timer registration is best effort */ }
          const fetched = await getSupplyClient(sid, tid).fetch({ signal });
          setConstraintPromptOverrides(tid, fetched.promptOverrides);
          if (typeof constraintHost?.replaceCompiledRuleSet === 'function') { try { constraintHost.replaceCompiledRuleSet(fetched.ruleSet); } catch { /* compiled rule set refresh is best effort */ } }
          if (fetched.ruleSet.ruleSetRevision !== supplyRevision || fetched.ruleSet.sourceHash !== supplyHash) {
            constraintSupplyState.invalidated = true;
            constraintSupplyState.lastError = 'constraint_rule_set_changed';
            throw Object.assign(new Error('constraint rule set changed; reload required'), { code: 'AUTHORITY_STALE', causeCode: 'constraint_rule_set_changed' });
          }
          constraintSupplyState.lastError = null;
          return fetched.authority;
        } catch (error) {
          const code = recordSupplyFailure(error);
          if (error?.code === 'AUTHORITY_STALE' || supplyInvalidatingCodes.has(code)) throw Object.assign(new Error('constraint rule set or authority changed; reload required'), { code: 'AUTHORITY_STALE' });
          throw Object.assign(new Error('constraint supply unavailable: ' + String(error?.message ?? error).slice(0, 160)), { code: 'AUTHORITY_INVALID' });
        }
      } : null;
      const defaultConstShared = embeddedRuntime != null || client instanceof MossHttpClient;
      const defaultAuthorityProvider = defaultConstShared && typeof client?.authorityStatus === 'function' ? async ({ sessionId: authoritySessionId }) => normalizeDefaultConstraintAuthority(await client.authorityStatus(authoritySessionId)) : undefined;
      const effectiveConstraintAuthority = orleansAuthorityProvider ?? constraintConfig.authorityProvider ?? defaultAuthorityProvider;
      if (effectiveConstraintAuthority || explicitConstraintEnable || orleansSupply) {
        const durableDir = constraintStateDirPath;
        if (durableDir) constraintDurableState = createDurableConstraintState({ dataDir: durableDir, recoveryPolicies: { 'moss.context.compact': 'replay-safe', ...(isObject(config.constraintRecoveryPolicies) ? config.constraintRecoveryPolicies : {}) } });
      constraintHost = createConstraintHostDispatcher({
        ruleSet: ruleSetDocument,
        constraints: constraintConfig,
        authorityProvider: effectiveConstraintAuthority,
        projectionProvider: constraintConfig.projectionProvider ?? defaultConstraintProjection,
        portBindings: hostPortBindings,
        ...(constraintDurableState ? { durableState: constraintDurableState } : {}),
        now: config.now,
        onWarning: (code, message) => warn(code, message),
        onDiagnostics: isObject(config.constraints) ? config.constraints.onDiagnostics : undefined,
        instanceId: config.adapterInstanceId ?? `dsh-constraint-${process.pid}`,
      });
      if (bootstrapCompiledRuleSet && typeof constraintHost.replaceCompiledRuleSet === 'function') {
        try { constraintHost.replaceCompiledRuleSet(bootstrapCompiledRuleSet); } catch { /* compiled rule set refresh is best effort */ }
      }
      }
      if (constraintHost) {
      const stateDir = typeof config.constraintStateDir === 'string' && config.constraintStateDir
        ? config.constraintStateDir
        : constraintStateDirPath ?? (embeddedRuntime?.dshHome ? path.join(embeddedRuntime.dshHome, 'moss-team', 'constraint') : null);
        const workspaceIsolationConfig = config.workspaceIsolation === true ? {} : (isObject(config.workspaceIsolation) ? config.workspaceIsolation : null);
        const sessionTimerMode = (workspaceIsolationConfig?.sessionTeamIdentity ?? config.sessionTeamIdentity ?? (process.env.MOSS_SESSION_TEAM_IDENTITY === '1')) === true;
        constraintTimerService = createTeamTimerService({
          identity: sessionTimerMode ? 'leader' : 'team',
          stateFile: stateDir ? path.join(stateDir, 'team-timers.json') : null,
          intervalMs: Number.isInteger(config.teamTimerIntervalMs) && config.teamTimerIntervalMs >= 5 ? config.teamTimerIntervalMs : 30000,
          supervisionIntervalMs: Number.isInteger(config.teamTimerSupervisionIntervalMs) && config.teamTimerSupervisionIntervalMs >= 5 ? config.teamTimerSupervisionIntervalMs : undefined,
          now: config.now ?? Date.now,
          onTick: async (timerKey, payload) => {
            const timer = payload?.timer ?? {};
            if (timer.exists !== true) return;
            const teamId = sessionTimerMode ? timerKey : (typeof timer.teamId === 'string' && timer.teamId ? timer.teamId : timerKey);
            const { teamId: contextTeamId, workspaceKey: contextWorkspaceKey, ...timerPayload } = timer;
            await constraintHost.timerTick({ teamId, payload: { timer: timerPayload } });
          },
          onReminder: async (timerKey, { requestId, teamId: contextTeamId } = {}) => {
            const teamId = sessionTimerMode ? timerKey : (typeof contextTeamId === 'string' && contextTeamId ? contextTeamId : timerKey);
            let sessionId = null;
            if (sessionTimerMode) sessionId = timerKey;
            else { try { sessionId = await resolveLeaderSessionForTeam(teamId); } catch { sessionId = null; } }
            if (sessionId) {
              const schedule = await heartbeatScheduleEntries(sessionId);
              if (!schedule.ok) {
                const at = heartbeatNow();
                const lastWarned = heartbeatScheduleWarnAt.get(teamId) ?? -Infinity;
                if (at - lastWarned >= HEARTBEAT_SCHEDULE_WARN_INTERVAL_MS) {
                  heartbeatScheduleWarnAt.set(teamId, at);
                  warn('team_timer_heartbeat_schedule_unavailable', `团队定时巡检心跳跳过：读取不到 schedule（${schedule.reason}）team=${teamId}`);
                }
                return { accepted: true, skipped: 'schedule_unavailable' };
              }
              if (heartbeatHasArmedSchedule(schedule.entries, sessionId)) {
                heartbeatPendingByTeam.delete(teamId);
                return { accepted: true, skipped: 'has_schedule' };
              }
              const pending = heartbeatPendingByTeam.get(teamId);
              if (pending) {
                let consumed = pending.consumed === true;
                if (!consumed && pending.messageId) {
                  const queued = heartbeatQueuedInAgent(pending.sessionId ?? sessionId, pending.messageId);
                  if (queued === false) consumed = true;
                }
                if (!consumed) {
                  const ticks = pending.unconsumedTicks ?? 0;
                  if (ticks < HEARTBEAT_MAX_UNCONSUMED_TICKS) {
                    pending.unconsumedTicks = ticks + 1;
                    return { accepted: true, skipped: 'unconsumed' };
                  }
                }
                heartbeatPendingByTeam.delete(teamId);
              }
            }
            const delivered = await constraintNotifyService.deliver({ teamId, target: { kind: 'leader', id: teamId, ...(sessionTimerMode ? { sessionId: timerKey } : {}) }, templateId: 'constraint.timer.heartbeat.v1', reasonCode: 'TEAM_TIMER_PATROL', idempotencyKey: requestId, requestId });
            if (delivered?.result?.delivered === true) {
              const deliveredSession = typeof delivered.result.sessionId === 'string' ? delivered.result.sessionId : sessionId;
              if (deliveredSession) {
                heartbeatPendingByTeam.set(teamId, {
                  sessionId: deliveredSession,
                  messageId: typeof delivered.result.messageId === 'string' ? delivered.result.messageId : null,
                  sentAtMs: heartbeatNow(),
                  unconsumedTicks: 0,
                  consumed: false,
                });
              }
            }
            return delivered?.result?.delivered === true;
          },
          onWarning: (message) => warn('team_timer', message),
        });
      }
      const refreshIntervalMs = orleansSupply && Number.isInteger(orleansSupply.refreshIntervalMs) ? Math.max(1000, Math.min(orleansSupply.refreshIntervalMs, 60000)) : 0;
      const refreshSupply = () => {
        if (constraintSupplyRefreshPromise) return constraintSupplyRefreshPromise;
        const controller = new AbortController();
        constraintSupplyRefreshController = controller;
        let current;
        current = bootstrapSupply.fetch({ signal: controller.signal }).then((fetched) => {
          if (controller.signal.aborted) return;
          setConstraintPromptOverrides(orleansSupply.teamId, fetched.promptOverrides);
          if (fetched.ruleSet.ruleSetRevision !== supplyRevision || fetched.ruleSet.sourceHash !== supplyHash) {
            constraintSupplyState.invalidated = true;
            constraintSupplyState.lastError = 'constraint_rule_set_changed';
            warn('constraint_supply_invalidated', 'Orleans constraint rule set changed; reload required');
          } else constraintSupplyState.lastError = null;
        }).catch((error) => {
          if (controller.signal.aborted) return;
          const code = recordSupplyFailure(error);
          if (constraintSupplyState.invalidated) warn('constraint_supply_invalidated', code);
          else warn('constraint_supply_refresh_failed', code);
        }).finally(() => {
          if (constraintSupplyRefreshController === controller) constraintSupplyRefreshController = null;
          if (constraintSupplyRefreshPromise === current) constraintSupplyRefreshPromise = null;
        });
        constraintSupplyRefreshPromise = current;
        return current;
      };
      if (orleansSupply && refreshIntervalMs > 0) {
        constraintSupplyTimer = setInterval(() => { void refreshSupply(); }, refreshIntervalMs);
        constraintSupplyTimer.unref?.();
      }
} catch (error) {
    constraintHost = null;
    if (constraintConfig.enabled === true && constraintConfig.mode === 'enforce') {
        constraintEnforcementUnavailable = true;
        warn('constraint_enforcement_unavailable', '约束强制模式初始化失败，受约束的工具调用将被拒绝：' + String(error?.message ?? error).slice(0, 180));
    }
    try { constraintDurableState?.close?.(); } catch { /* best effort */ }
      constraintDurableState = null;
      constraintSupplyState = null;
      if (constraintSupplyTimer) { clearInterval(constraintSupplyTimer); constraintSupplyTimer = null; }
      warn('constraint_host_disabled', '约束宿主未启用：' + String(error?.message ?? error).slice(0, 180));
    }
  }
  const sessionTokens = new Map();
  const sessionTokenMaxEntries = Number.isInteger(config.sessionTokenMaxEntries) && config.sessionTokenMaxEntries > 0 && config.sessionTokenMaxEntries <= 100000 ? config.sessionTokenMaxEntries : 256;
  const workspaceIsolation = config.workspaceIsolation === true ? {} : (isObject(config.workspaceIsolation) && config.workspaceIsolation.enabled !== false ? config.workspaceIsolation : (config.workspaceIsolation === false || isObject(config.workspaceIsolation) ? null : (embeddedRuntime ? {} : null)));
  const workspaceIsolationEnabled = workspaceIsolation !== null;
  const workspaceIsolationOwnerToken = workspaceIsolation ? String(embeddedOwnerPreferred ?? workspaceIsolation.ownerToken ?? config.ownerToken ?? process.env.MOSS_TEAM_OWNER_TOKEN ?? '').trim() : '';
  const liveWorkspaceRootFor = (sessionId, exec) => {
    const agent = findAgentForSession(sessionId, exec, { getAgents: () => liveAgentsService(), ctx });
    const header = agent?.session?.header ?? exec?.agent?.session?.header ?? exec?.session?.header ?? null;
    const liveCwd = header?.cwd;
    if (typeof liveCwd === 'string' && liveCwd.trim()) return liveCwd;
    try {
      const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions;
      const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : null;
      const cwd = session?.header?.cwd;
      if (typeof cwd === 'string' && cwd.trim()) return cwd;
    } catch { /* fall through to persisted workspace cache */ }
    return null;
  };
  const workspaceRootResolver = async (sessionId, exec) => {
    const live = liveWorkspaceRootFor(sessionId, exec);
    if (live) return live;
    const custom = workspaceIsolation.resolveWorkspaceRoot ?? config.resolveWorkspaceRoot;
    if (typeof custom === 'function') {
      const customRoot = await custom(sessionId, exec);
      if (typeof customRoot === 'string' && customRoot.trim()) return customRoot;
    }
    return readSessionWorkspace(sessionId, {
      dshHome: workspaceIsolation.dshHome ?? config.dshHome ?? embeddedRuntime?.dshHome,
      sessionCacheDir: workspaceIsolation.sessionCacheDir ?? config.sessionCacheDir,
    });
  };
  const workspaceTeamService = workspaceIsolationEnabled ? createWorkspaceTeamService({
    baseUrl,
    ownerToken: workspaceIsolationOwnerToken,
    fetchImpl: config.fetchImpl,
    cacheFile: workspaceIsolation.cacheFile ?? config.workspaceTeamsFile ?? embeddedRuntime?.workspaceCacheFile,
    dshHome: workspaceIsolation.dshHome ?? config.dshHome ?? embeddedRuntime?.dshHome,
    sessionCacheDir: workspaceIsolation.sessionCacheDir ?? config.sessionCacheDir,
    sessionIdentity: workspaceIsolation.sessionTeamIdentity ?? config.sessionTeamIdentity ?? (process.env.MOSS_SESSION_TEAM_IDENTITY === '1'),
    resolveWorkspaceRoot: workspaceRootResolver,
    cacheTtlMs: workspaceIsolation.cacheTtlMs ?? config.workspaceTeamCacheTtlMs,
    errorBackoffMs: workspaceIsolation.errorBackoffMs ?? config.workspaceTeamErrorBackoffMs,
    maxErrorBackoffMs: workspaceIsolation.maxErrorBackoffMs ?? config.workspaceTeamMaxErrorBackoffMs,
    now: typeof config.now === 'function' ? config.now : undefined,
    onDiagnostic: (event, detail) => {
      const safe = {};
      for (const field of ['teamId', 'reason', 'attempts', 'code', 'delayMs', 'remainingMs', 'removed', 'requesterIsFlightOwner']) if (detail && detail[field] !== undefined) safe[field] = detail[field];
      warn(event, JSON.stringify(safe));
    },
  }) : null;
  const workspaceHookBound = new Set();
  const knownWorkspaceLeaders = new Map();
  const leaderCacheAt = new Map();
  const LEADER_CACHE_LIMIT = 256;
  const LEADER_CACHE_TTL_MS = 5 * 60 * 1000;
  const forgetLeaderCache = (sessionId) => {
    firstBoardBindings.delete(sessionId);
    knownWorkspaceLeaders.delete(sessionId);
    leaderCacheAt.delete(sessionId);
  };
  const rememberLeaderCache = (map, sessionId, binding) => {
    map.delete(sessionId);
    map.set(sessionId, binding);
    leaderCacheAt.set(sessionId, Date.now());
    while (map.size > LEADER_CACHE_LIMIT) {
      const oldest = map.keys().next().value;
      if (typeof oldest !== 'string') break;
      map.delete(oldest);
      if (!firstBoardBindings.has(oldest) && !knownWorkspaceLeaders.has(oldest)) leaderCacheAt.delete(oldest);
    }
  };
  const firstBoardBindings = new Map();
  const toolsChangeSyncThrottleMs = Number.isInteger(config.toolsChangeSyncThrottleMs) && config.toolsChangeSyncThrottleMs >= 0 && config.toolsChangeSyncThrottleMs <= 60000 ? config.toolsChangeSyncThrottleMs : 25;
  const leaderSurfaceSyncState = { requested: 0, timer: null, inFlight: false, dirty: false, disposed: false, sweeps: 0, coalesced: 0, failed: 0, staleSkipped: 0 };
  const runLeaderSurfaceSync = () => {
    leaderSurfaceSyncState.timer = null;
    if (!leaderSurface || leaderSurfaceSyncState.disposed || leaderSurfaceSyncState.inFlight) return;
    const targets = [...trackedAgents];
    if (targets.length === 0) return;
    leaderSurfaceSyncState.inFlight = true;
    leaderSurfaceSyncState.dirty = false;
    leaderSurfaceSyncState.sweeps += 1;
    Promise.allSettled(targets.map(async ([sid, agent]) => {
      if (!isSurfaceAgentLive(agent, sid)) return { skippedBeforeFetch: true };
      return leaderSurface.sync(agent, sid);
    })).then((results) => {
      leaderSurfaceSyncState.failed += results.filter((item) => item.status === 'rejected').length;
      leaderSurfaceSyncState.staleSkipped += results.filter((item) => item.status === 'fulfilled' && (item.value?.reason === 'session_disposed' || item.value?.skippedBeforeFetch === true)).length;
    }).finally(() => {
      leaderSurfaceSyncState.inFlight = false;
      if (leaderSurfaceSyncState.dirty && !leaderSurfaceSyncState.disposed) {
        leaderSurfaceSyncState.dirty = false;
        armLeaderSurfaceSync();
      }
    });
  };
  const armLeaderSurfaceSync = () => {
    if (!leaderSurface || leaderSurfaceSyncState.disposed || leaderSurfaceSyncState.timer !== null || leaderSurfaceSyncState.inFlight) return false;
    leaderSurfaceSyncState.timer = setTimeout(runLeaderSurfaceSync, toolsChangeSyncThrottleMs);
    leaderSurfaceSyncState.timer.unref?.();
    return true;
  };
  const scheduleLeaderSurfaceSync = () => {
    leaderSurfaceSyncState.requested += 1;
    if (leaderSurfaceSyncState.disposed) return;
    if (leaderSurfaceSyncState.timer !== null || leaderSurfaceSyncState.inFlight) {
      leaderSurfaceSyncState.coalesced += 1;
      if (leaderSurfaceSyncState.inFlight) leaderSurfaceSyncState.dirty = true;
      return;
    }
    armLeaderSurfaceSync();
  };
  const leaderSurfaceSyncDiagnostics = () => ({ ...leaderSurfaceSyncState, tracked: trackedAgents.size });
  const surfaceAgentOf = (sessionId, candidates = []) => {
    for (const candidate of candidates) {
      if (candidate && typeof candidate === 'object' && candidate.ctx?.tools) return candidate;
      const nested = candidate?.agent;
      if (nested && typeof nested === 'object' && nested.ctx?.tools) return nested;
    }
    try {
      const hit = findAgentForSession(sessionId, undefined, { getAgents: () => liveAgentsService(), ctx });
      if (hit?.ctx?.tools) return hit;
    } catch { /* fall through to direct service lookup */ }
    try {
      const hit = liveAgentsService()?.get?.(sessionId) ?? null;
      if (hit?.ctx?.tools) return hit;
    } catch { /* visibility sync will retry on later hooks */ }
    return null;
  };
  const applyLeaderSurfaceNow = (sessionId, agentHint = null, authority = undefined) => {
    if (!leaderSurface || !sessionId || leaderSurfaceSyncState.disposed || pluginDisposed) return null;
    const surfaceAgent = surfaceAgentOf(sessionId, [agentHint]);
    if (!surfaceAgent) return null;
    if (!disposedAgents.has(surfaceAgent)) trackSessionAgent(sessionId, surfaceAgent);
    const snapshot = authority !== undefined ? authority : authoritySnapshots.get(sessionId);
    if (!snapshot) return surfaceAgent;
    try { leaderSurface.applyAgent(surfaceAgent, snapshot); } catch { /* visibility degrades; execution layer stays authoritative */ }
    return surfaceAgent;
  };
  const syncLeaderSurfaceFor = async (sessionId, agentHint = null) => {
    if (!leaderSurface || !sessionId || leaderSurfaceSyncState.disposed || pluginDisposed) return null;
    const surfaceAgent = surfaceAgentOf(sessionId, [agentHint]);
    if (!surfaceAgent) return null;
    if (!disposedAgents.has(surfaceAgent)) trackSessionAgent(sessionId, surfaceAgent);
    let authority = null;
    try { authority = await leaderSurface.fetchAuthority(sessionId, surfaceAgent); } catch { authority = null; }
    if (leaderSurfaceSyncState.disposed || pluginDisposed) return null;
    try { leaderSurface.applyAgent(surfaceAgent, authority); } catch { /* visibility degrades; execution layer stays authoritative */ }
    return { agent: surfaceAgent, authority };
  };
  const cleanupSession = (sessionId, agent = undefined) => {
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (agent && typeof agent === 'object') {
      if (disposedAgents.has(agent)) {
        try { leaderSurface?.forget(agent, sessionId); } catch { /* best effort */ }
        return;
      }
      disposedAgents.add(agent);
      const current = trackedAgents.get(sessionId);
      if (current && current !== agent) {
        try { leaderSurface?.forget(agent, sessionId); } catch { /* best effort */ }
        return;
      }
    }
    trackedAgents.delete(sessionId);
    sessionGenerations.set(sessionId, (sessionGenerations.get(sessionId) ?? 0) + 1);
    sessionTokens.delete(sessionId);
    inheritedBaselines.delete(sessionId);
    authoritySnapshots.delete(sessionId);
    nativeTurnReplaying.delete(sessionId);
    for (const key of [...workspaceHookBound]) if (key.startsWith(sessionId + '\n')) workspaceHookBound.delete(key);
    workspaceBindingInFlight.delete(sessionId);
    forwarder.forgetSession(sessionId);
    try { observationDispatcher.cancelSession(sessionId); } catch { /* best effort */ }
    const restriction = constraintToolRestrictState.get(sessionId);
    if (restriction) {
      try { restriction.dispose?.(); } catch { /* best effort */ }
      constraintToolRestrictState.delete(sessionId);
    }
    try {
      if (leaderSurface) {
        if (agent && typeof agent === 'object') leaderSurface.forget(agent, sessionId);
        else leaderSurface.lift({ session: { id: sessionId } });
      }
    } catch { /* best effort */ }
  };
  const staticResolveBinding = async (sessionId, exec) => {
    if (typeof config.resolveBinding === 'function') {
      const hit = await config.resolveBinding(sessionId, exec);
      return hit && typeof hit === 'object' ? { ...hit, trustedStatic: true } : hit;
    }
    if (Array.isArray(config.bindings)) {
      const hit = config.bindings.find(b => b?.sessionId === sessionId);
      return hit ? { managed: true, teamId: hit.teamId, role: hit.role, ...(hit.memberId ? { memberId: hit.memberId } : {}), trustedStatic: true } : null;
    }
    let map = config.bindings && typeof config.bindings === 'object' ? config.bindings : null;
    if (config.bindingsFile) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.resolve(config.bindingsFile), 'utf8'));
        if (parsed && typeof parsed === 'object') map = parsed;
      } catch { /* missing/invalid trusted binding map fails closed below */ }
    }
    if (map) {
      const raw = map[sessionId];
      if (!raw) return null;
      if (raw.managed === false) return { ...raw, trustedStatic: true };
      return { managed: true, ...raw, trustedStatic: true };
    }
    return null;
  };
  let memberBindingResolver = null;
  const baseResolveBinding = async (sessionId, exec) => {
    if (sessionId) { const local = firstBoardBindings.get(sessionId); if (local) return local; }
    const hit = await staticResolveBinding(sessionId, exec);
    if (hit) return hit;
    return memberBindingResolver ? memberBindingResolver.resolve(sessionId, exec) : null;
  };
  const workspaceBindingInFlight = new Map();
  const pendingClaimNoticeAt = new Map();
  const resolveWorkspaceBinding = async (sessionId, exec) => {
    if (!workspaceIsolationEnabled) return null;
    if (!sessionId) return null;
    const existing = workspaceBindingInFlight.get(sessionId);
    if (existing) return existing;
    const pending = (async () => {
      let entry;
      try {
        entry = await workspaceTeamService.resolveForSession(sessionId, { exec });
      } catch (error) {
        if (error?.code === 'pending_claim') {
          const candidates = Array.isArray(error.pendingClaim?.candidates) ? error.pendingClaim.candidates.map((candidate) => candidate?.teamId).filter((id) => typeof id === 'string').slice(0, 8) : [];
          const noticeKey = sessionId + '|' + candidates.join(',');
          const atMs = typeof config.now === 'function' ? config.now() : Date.now();
          if (atMs - (pendingClaimNoticeAt.get(noticeKey) ?? 0) >= 60000) {
            pendingClaimNoticeAt.set(noticeKey, atMs);
            warn('workspace_team_pending_claim', JSON.stringify({ sessionId, candidates }));
          }
        } else warn('workspace_team_failed', String(error?.code ?? error?.message ?? error).slice(0, 160));
        return null;
      }
      if (!entry?.teamId) return null;
      if (workspaceTeamService?.sessionIdentity === true) {
        try {
          const legacyTimerTeamId = workspaceTeamService.workspaceTeamIdOf?.(entry.workspaceRoot);
          if (typeof legacyTimerTeamId === 'string' && legacyTimerTeamId && legacyTimerTeamId !== entry.teamId) constraintTimerService?.migrateTeamKey?.(legacyTimerTeamId, sessionId, { workspaceKey: entry.workspaceKey });
        } catch { /* legacy timer key migration is best effort */ }
      }
      const key = sessionId + '\n' + entry.teamId;
      if (!workspaceHookBound.has(key)) {
        try {
          await bootstrap([{ sessionId, teamId: entry.teamId, role: 'leader' }], adapterInstanceId);
          workspaceHookBound.add(key);
        } catch (error) {
          warn('workspace_session_bootstrap_failed', String(error?.code ?? error?.message ?? error).slice(0, 160));
          return null;
        }
      }
    const resolved = { managed: true, teamId: entry.teamId, role: 'leader', workspaceRoot: entry.workspaceRoot, workspaceKey: entry.workspaceKey, workspaceAutoLeader: true, leaderSessionId: entry.leaderSessionId, leaderEpoch: entry.leaderEpoch, authoritySeq: entry.authoritySeq };
    rememberLeaderCache(knownWorkspaceLeaders, sessionId, resolved);
    return resolved;
    })();
    workspaceBindingInFlight.set(sessionId, pending);
    try { return await pending; }
    finally { if (workspaceBindingInFlight.get(sessionId) === pending) workspaceBindingInFlight.delete(sessionId); }
  };
  const promptsDirSwitch = { applied: promptsDirNow() };
  const notePromptsDirSwitch = () => {
    const next = promptsDirNow();
    if (next === promptsDirSwitch.applied) return;
    const previous = promptsDirSwitch.applied;
    promptsDirSwitch.applied = next;
    warn('prompts_dir_switched', JSON.stringify({ from: previous || 'package-seed', to: next || 'package-seed' }));
  };
  try {
    ctx?.on?.('loader/volatile-update', (paths) => {
      if (Array.isArray(paths) && paths.some((entry) => Array.isArray(entry) && entry[0] === 'promptsDir')) notePromptsDirSwitch();
    });
  } catch { /* older hosts do not emit volatile updates */ }
  const serviceOf = (serviceName) => {
    try {
      const hit = typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined;
      if (hit !== undefined && hit !== null) return hit;
    } catch { /* optional service */ }
    try { return ctx?.[serviceName]; } catch { return undefined; }
  };
  const workspaceTargetOf = (sessionId, exec) => {
    const agent = findAgentForSession(sessionId, exec, { getAgents: () => liveAgentsService(), ctx });
    let header = agent?.session?.header ?? null;
    if (!header) {
      try {
        const sessions = serviceOf('sessions');
        const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined;
        header = session?.header ?? null;
      } catch { header = null; }
    }
    if (header && hasSubagentIdentity({ session: { header } })) return { child: true, agent, reason: 'header' };
    if (!agent) return { child: false, agent: null, reason: 'no-agent' };
    const subagents = serviceOf('subagents');
    if (subagents && typeof subagents.rootOf === 'function') {
      let root;
      try { root = subagents.rootOf(agent); } catch { return { child: true, agent, reason: 'root-unavailable' }; }
      if (root === agent) return { child: false, agent, root, reason: 'root-of-self' };
      return { child: true, agent, root, reason: 'root-of-different' };
    }
    return { child: false, agent, reason: 'no-subagent-service' };
  };
  const resolveBinding = async (sessionId, exec, { allowCache = false } = {}) => {
    if (!workspaceIsolationEnabled) {
      if (allowCache && sessionId) {
        const cached = firstBoardBindings.get(sessionId) ?? knownWorkspaceLeaders.get(sessionId);
        if (cached && Date.now() - (leaderCacheAt.get(sessionId) ?? 0) <= LEADER_CACHE_TTL_MS) return cached;
        if (cached) forgetLeaderCache(sessionId);
      }
      return baseResolveBinding(sessionId, exec);
    }
    const target = workspaceTargetOf(sessionId, exec);
    let cached = sessionId ? (firstBoardBindings.get(sessionId) ?? knownWorkspaceLeaders.get(sessionId)) : null;
    if (cached) {
      const cachedAt = leaderCacheAt.get(sessionId) ?? 0;
      if (Date.now() - cachedAt > LEADER_CACHE_TTL_MS) {
        forgetLeaderCache(sessionId);
        cached = null;
      } else if (allowCache && !target.child) {
        if (!target.agent) return cached;
        const cachedPreset = readAgentPreset(ctx, target.agent);
        const allowed = config.allowedToolPresets ?? config.allowedPromptPresets ?? ['moss-team'];
        if (cachedPreset.status === 'ok' && allowed.includes(cachedPreset.presetId)) return cached;
      }
    }
    if (target.child) {
      if (!memberBindingResolver) return null;
      try {
        const dynamic = await memberBindingResolver.resolve(sessionId, exec);
        if (dynamic && dynamic.managed === true && dynamic.dynamicMember === true && (dynamic.role === 'member' || dynamic.role === 'reviewer')) return dynamic;
      } catch { /* member resolution is fail-closed below */ }
      return null;
    }
    if (memberBindingResolver) {
      try { const dynamic = await memberBindingResolver.resolve(sessionId, exec); if (dynamic) return dynamic; } catch { /* workspace root fallback below */ }
    }
    const resolved = await resolveWorkspaceBinding(sessionId, exec);
    if (resolved) return resolved;
    if (allowCache && cached && !target.child) {
      const cachedPreset = readAgentPreset(ctx, target.agent);
      const allowed = config.allowedToolPresets ?? config.allowedPromptPresets ?? ['moss-team'];
      if (!target.agent || (cachedPreset.status === 'ok' && allowed.includes(cachedPreset.presetId))) return cached;
    }
    return null;
  };
  const listManagedLeaders = async (teamId = undefined) => {
    let candidates = [];
    let map = null;
    if (Array.isArray(config.bindings)) {
      candidates = config.bindings.map(b => b?.sessionId);
    } else if (config.bindings && typeof config.bindings === 'object') {
      map = config.bindings;
    }
    if (config.bindingsFile) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(path.resolve(config.bindingsFile), 'utf8'));
      } catch (error) {
        throw new Error(`trusted bindings unavailable: ${error?.message || error}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('trusted bindings unavailable: map required');
      map = parsed;
    }
    if (map) candidates = candidates.concat(Object.keys(map));
    if (typeof config.leaderSessionId === 'string' && config.leaderSessionId) candidates.push(config.leaderSessionId);
    if (Array.isArray(config.leaderSessionIds)) candidates = candidates.concat(config.leaderSessionIds);
    candidates = candidates.concat([...firstBoardBindings.keys()]);
    candidates = candidates.concat([...knownWorkspaceLeaders.keys()]);
    const noticePresets = new Set(config.allowedToolPresets ?? config.allowedPromptPresets ?? DEFAULT_ALLOWED_PRESETS);
    try {
      for (const agent of liveAgentsService()?.list?.() ?? []) {
        const id = agent?.session?.id ?? agent?.sessionId ?? agent?.id;
        if (typeof id !== 'string' || !id) continue;
        const preset = readAgentPreset(ctx, agent);
        if (preset.status === 'ok' && noticePresets.has(preset.presetId) && !workspaceTargetOf(id).child) candidates.push(id);
      }
    } catch { /* live agent enumeration is best effort; explicit bindings remain authoritative */ }
    const leaders = [];
    for (const id of new Set(candidates)) {
      if (typeof id !== 'string' || !id) continue;
    const binding = await resolveBinding(id, undefined, { allowCache: true });
      if (binding?.managed === true && binding.role === 'leader' && (!teamId || binding.teamId === teamId)) leaders.push(id);
    }
    return leaders.sort();
  };
  const toolScope = createDmtToolScope({
    ctx,
    getAgents: () => liveAgentsService(),
    resolveBinding,
    allowedPresets: config.allowedToolPresets ?? config.allowedPromptPresets,
    onWarning: (code, message) => warn(code, message),
    bootstrapBoardInit: config.bootstrapBoardInit !== false,
  });
  const syncLeaderVisibilityAfterRebound = async (toSessionId, reboundBinding) => {
    if (typeof toSessionId !== 'string' || !toSessionId || !reboundBinding || typeof reboundBinding !== 'object') return false;
    rememberLeaderCache(knownWorkspaceLeaders, toSessionId, reboundBinding);
    if (!toolScope.enabled) return false;
    const reboundAgent = findAgentForSession(toSessionId, undefined, { getAgents: () => liveAgentsService(), ctx }) ?? liveAgentsService()?.get?.(toSessionId) ?? null;
    if (!reboundAgent) return false;
    await toolScope.syncAgent(reboundAgent, { reactivate: true, sessionId: toSessionId, role: 'leader', binding: reboundBinding });
    return true;
  };
  const spoolPath = config.spoolPath ?? path.join(os.tmpdir(), `moss-team-s1b-observation-${process.pid}.jsonl`);
  const spool = new ObservationSpool({
    filePath: spoolPath, client, onWarning: w => warn(w.code, w.message), now: config.now, maxItems: config.spoolMaxItems ?? 1000,
    persistDelayMs: config.spoolPersistDelayMs, persistRetryBaseMs: config.spoolPersistRetryBaseMs, persistRetryMaxMs: config.spoolPersistRetryMaxMs,
    persistIO: config.spoolPersistIO,
  });
  const stats = { preExecute: 0, preDeny: 0, preError: 0, postExecute: 0, preStep: 0, observation: 0, observationSkipped: 0, observationDropped: 0, toolCalls: 0, constraintShadowDenies: 0, constraintDenies: 0, constraintErrors: 0, authorityStale: 0, unboundPassthrough: 0 };
  const observationMaxConcurrency = Number.isInteger(config.observationMaxConcurrency) && config.observationMaxConcurrency > 0 && config.observationMaxConcurrency <= 64 ? config.observationMaxConcurrency : 4;
  const observationMaxPending = Number.isInteger(config.observationMaxPending) && config.observationMaxPending > 0 && config.observationMaxPending <= 4096 ? config.observationMaxPending : 32;
  const observationDispatcher = new ObservationDispatcher({
    maxConcurrency: observationMaxConcurrency,
    maxPending: observationMaxPending,
    onDrop: (_key, pending) => {
      stats.observationDropped += 1;
      if (stats.observationDropped === 1 || stats.observationDropped % 100 === 0) {
        warn('observation_backpressure', `observation 队列已满（${pending}/${observationMaxPending}），丢弃最新事件 ${stats.observationDropped} 次；仅影响观测，不参与准入`);
      }
    },
    onError: (error, key) => {
      warn('observation_forward_failed', `observation 转发失败（${error?.code || error?.name || 'error'}）；本地约束投影继续`);
    },
  });
  const toHarness = (error) => {
    if (HarnessErrorCtor && error instanceof HarnessErrorCtor) return error;
    const failure = error instanceof FailClosedError ? error : new FailClosedError('authority_unknown', 'MOSS 授权失败，操作未执行', { retryable: false, cause: error });
    const mapped = toHarnessError(failure, HarnessErrorCtor);
    try { if (failure.code) mapped.mossCode = failure.code; } catch { /* diagnostic only */ }
    if (failure.code === 'authority_stale') {
      stats.authorityStale += 1;
      if (stats.authorityStale === 1 || stats.authorityStale % 50 === 0) warn('authority_stale_denied', `mossCode=${mapped.code} reason=${failure.message.slice(0, 120)} total=${stats.authorityStale}`);
    }
    return mapped;
  };
  const toolCallOf = (exec) => ({
    callId: String(exec?.callId ?? exec?.id ?? `call-${Date.now()}`),
    toolName: String(exec?.name ?? exec?.toolName ?? ''),
    args: isObject(exec?.arguments) ? exec.arguments : (isObject(exec?.input) ? exec.input : {}),
  });
  const postToolOutcome = (result) => toolResultSucceeded(result);
  const makeBindingError = (flags) => new FailClosedError('authority_unknown', '会话缺少可信团队绑定，团队工具未执行。请在右侧 MOSS Team 面板点击「接手」接管此目录的面板，或新建团队会话；普通工具仍可使用。', { retryable: false, flags });
  const requiresTeamBinding = (toolName) => typeof toolName === 'string' && toolName.startsWith('dmt_');
  const unboundPassthroughWarnAt = new Map();
  const noteUnboundPassthrough = (sessionId, toolName) => {
    const at = Date.now();
    if (at - (unboundPassthroughWarnAt.get(sessionId) ?? 0) < 60000) return;
    unboundPassthroughWarnAt.set(sessionId, at);
    if (unboundPassthroughWarnAt.size > 512) unboundPassthroughWarnAt.delete(unboundPassthroughWarnAt.keys().next().value);
    warn('session_unbound_tool_passthrough', JSON.stringify({ sessionId: sessionId ? sessionId.slice(0, 24) : null, toolName: String(toolName || '').slice(0, 60) }));
  };

  const onPreExecute = async (exec, next) => {
    stats.preExecute += 1;
    const preExecuteStartedAt = Date.now();
    const assertPreExecuteReady = () => {
      if (exec?.signal?.aborted) throw new FailClosedError('cancelled', '请求已取消，操作未执行', { retryable: false });
      if (Date.now() - preExecuteStartedAt >= preExecuteBudgetMs) throw new FailClosedError('authority_timeout', '预执行授权超时，操作未执行', { retryable: false });
    };
    let binding;
    try {
      const sessionId = sessionIdOfAgent(exec?.agent);
      const call = toolCallOf(exec);
      const teamScopedTool = requiresTeamBinding(call.toolName);
      binding = sessionId ? await resolveBinding(sessionId, exec) : null;
      if (binding && binding.managed === false) return typeof next === 'function' ? await next() : { kind: 'allow' };
      if (!sessionId || !binding || binding.managed !== true) {
        if (!teamScopedTool) {
          stats.unboundPassthrough += 1;
          noteUnboundPassthrough(sessionId, call.toolName);
          return typeof next === 'function' ? await next() : { kind: 'allow' };
        }
        throw makeBindingError(!sessionId ? ['session_missing'] : (!binding ? ['session_unbound'] : ['binding_invalid']));
      }
      if (!call.toolName) throw new FailClosedError('authority_unknown', '工具调用缺少名称', { retryable: false });
      if (LEADER_REST_TOOL_NAMES.includes(call.toolName) && binding.role !== 'leader') throw new FailClosedError('forbidden', '仅受管团队 leader 可使用成员准备休息工具', { retryable: false });
      if (toolScope.enabled) {
        let visibility = await toolScope.syncAgent(exec?.agent, { sessionId, role: binding?.role, binding });
        if (visibility?.deferred && typeof toolScope.whenIdle === 'function') {
          await toolScope.whenIdle(sessionId);
          visibility = await toolScope.syncAgent(exec?.agent, { sessionId, role: binding?.role, binding });
        }
        const visibilityBlocked = Boolean(visibility?.deferred)
          || visibility?.reason === 'agent_lifted'
          || visibility?.reason === 'disposed'
          || visibility?.reason === 'sync_in_progress'
          || (visibility?.applied !== true && visibility?.degraded !== true);
        if (visibilityBlocked) throw new FailClosedError('authority_unknown', visibility?.reason === 'disposed' ? '插件已停止，工具调用不可继续' : '工具可见性同步尚未完成', { retryable: visibility?.reason !== 'disposed' });
      }
      const teamAgent = exec?.agent ?? exec?.exec?.agent ?? null;
      if (teamAutoEnable && teamAgent && binding?.managed === true) {
        try { await teamAutoEnable.sync(teamAgent); } catch { /* optional native team-mode activation */ }
      }
      if (!leaderSurfaceSyncState.disposed && !pluginDisposed && exec?.agent && typeof exec.agent === 'object' && !disposedAgents.has(exec.agent)) trackSessionAgent(sessionId, exec.agent);
      if (leaderSurface) {
        if (binding?.role === 'leader' && exec?.agent && typeof exec.agent === 'object') await leaderSurface.authorizeAndApply(sessionId, call.toolName, exec.agent, { signal: exec.signal });
        else await leaderSurface.assertAllowed(sessionId, call.toolName, exec?.agent, { signal: exec?.signal });
      }
      const decision = await forwarder.forwardPreExecute({
        sessionId, binding, toolCall: call, signal: exec?.signal, budgetMs: preExecuteBudgetMs, attemptTimeoutMs: preExecuteAttemptTimeoutMs,
      });
      if (decision.kind === 'allow' && constraintHost && constraintAgentAllowed(exec?.agent)) {
        const constraintDecision = await constraintHost.preExecute({ sessionId, binding, toolCall: call, exec, signal: exec?.signal });
        if (constraintDecision.kind === 'shadow') {
          if (constraintDecision.wouldDeny) stats.constraintShadowDenies += 1;
        } else if (constraintDecision.kind === 'deny') {
          stats.preDeny += 1;
          stats.constraintDenies += 1;
          return { kind: 'deny', reason: constraintDecision.reason, info: constraintDecision.info };
        } else if (constraintDecision.kind === 'error') {
          stats.constraintErrors += 1;
          warn('constraint_pre_execute_error', String(constraintDecision.error?.code || 'constraint_error').slice(0, 80));
          throw new FailClosedError('authority_unknown', '约束评估失败，操作未执行', { retryable: Boolean(constraintDecision.error?.retryable), flags: ['constraint_' + String(constraintDecision.error?.code ?? 'error').toLowerCase()] });
        }
      }
    if (decision.kind === 'allow' && constraintSupplyRequired && !constraintHost) {
        stats.constraintErrors += 1;
        throw new FailClosedError('authority_unknown', '约束供应不可用，操作未执行', { retryable: false, flags: ['constraint_supply_unavailable'] });
    }
    if (decision.kind === 'allow' && constraintEnforcementUnavailable && constraintAgentAllowed(exec?.agent)) {
        stats.constraintErrors += 1;
        throw new FailClosedError('authority_unknown', '约束强制执行器初始化失败，操作未执行', { retryable: false, flags: ['constraint_enforcement_unavailable'] });
    }
      if (decision.kind === 'allow') {
        assertPreExecuteReady();
        if (constraintAgentAllowed(exec?.agent)) {
          const explicitCallId = exec?.callId ?? exec?.id;
          constraintProjectionTracker.noteToolCall(sessionId, call.toolName, { callId: typeof explicitCallId === 'string' && explicitCallId ? explicitCallId : undefined });
        }
        return typeof next === 'function' ? await next() : { kind: 'allow' };
      }
      if (decision.kind === 'deny') { stats.preDeny += 1; return { kind: 'deny', reason: decision.reason, info: decision.info }; }
      throw new FailClosedError('authority_unknown', '授权服务返回了不可执行的决策', { retryable: false });
    } catch (error) {
      stats.preError += 1;
      throw toHarness(error);
    }
  };

  const onPostExecute = async (exec, result, next) => {
    stats.postExecute += 1;
    try {
      const sessionId = sessionIdOfAgent(exec?.agent);
      if (!sessionId) return typeof next === 'function' ? await next() : undefined;
      const binding = await resolveBinding(sessionId, exec);
      if (binding && binding.managed === false) return typeof next === 'function' ? await next() : undefined;
      if (binding?.managed === true) {
        const postCall = toolCallOf(exec);
        try {
          await forwarder.forwardDecision('tools/post-execute', { sessionId, binding, toolCall: postCall, budgetMs: postExecuteBudgetMs, signal: exec?.signal });
        } catch (error) {
          warn('post_execute_forward_failed', `post-execute 转发失败（${error?.code || error?.name || 'error'}）；本地成功结果记录继续`);
        }
        const succeeded = postToolOutcome(result);
        if (succeeded && binding?.managed === true && typeof binding.teamId === 'string' && binding.teamId) {
          const decision = coopDecisionFromToolResult(postCall.toolName, binding, result, constraintConfig.memberRoleScope);
          if (decision) {
            const prior = constraintCoopEvents.get(binding.teamId);
            constraintCoopEvents.set(binding.teamId, { ...decision, atMs: Date.now(), sequence: (prior?.sequence ?? 0) + 1 });
            if (constraintCoopEvents.size > 256) constraintCoopEvents.delete(constraintCoopEvents.keys().next().value);
          }
        }
        if (constraintAgentAllowed(exec?.agent)) {
          const explicitCallId = exec?.callId ?? exec?.id;
          constraintProjectionTracker.noteToolResult(sessionId, postCall.toolName, { callId: typeof explicitCallId === 'string' && explicitCallId ? explicitCallId : undefined, success: succeeded });
          if (constraintHost) {
            try {
              await constraintHost.observe({
                trigger: 'tools/post-execute', sessionId, binding, exec,
                toolCall: postCall,
                payload: { result: { isError: !succeeded, outcome: succeeded ? 'success' : 'error' } },
                signal: exec?.signal,
              });
            } catch (error) {
              warn('constraint_post_execute_failed', String(error?.code || error?.message || error).slice(0, 160));
            }
          }
        }
      }
    } catch (error) {
      warn('post_execute_failed', `post-execute 转发失败（${error?.code || error?.name || 'error'}）；原工具结果保持不变`);
    }
    return typeof next === 'function' ? await next() : undefined;
  };

  const onPreStep = async (payload, next) => {
    stats.preStep += 1;
    try {
      const agent = payload?.agent ?? payload;
      const sessionId = sessionIdOfAgent(agent);
      if (!sessionId) return typeof next === 'function' ? await next() : undefined;
      const binding = await resolveBinding(sessionId, payload);
      if (binding && binding.managed === false) return typeof next === 'function' ? await next() : undefined;
      if (binding?.managed === true) {
        if (toolScope.enabled) {
          try { await toolScope.syncAgent(agent, { sessionId, role: binding.role, binding }); } catch { /* visibility self-heal is best effort */ }
        }
        await forwarder.forwardDecision('agent/pre-step', { sessionId, binding, budgetMs: preStepBudgetMs });
      }
    } catch (error) {
      warn('pre_step_failed', `pre-step 转发失败（${error?.code || error?.name || 'error'}）；不注入建议`);
    }
    return typeof next === 'function' ? await next() : undefined;
  };

  const inspectTurnEndReason = (value) => {
    if (!value || typeof value !== 'object') return false;
    const reason = value.reason ?? value.turnEndReason;
    if (!reason || typeof reason !== 'object') return false;
    const kind = reason.kind ?? reason.type;
    if (kind !== 'aborted' && kind !== 'cancelled' && kind !== 'canceled') return false;
    const cause = reason.reason ?? reason.cause;
    return (typeof cause === 'string' ? cause : cause?.kind) === 'user';
  };
  const isUserAbortedTurnEnd = (first, nativeEvent) => {
    if (nativeEvent && nativeEvent.type === 'turn/end' && (inspectTurnEndReason(nativeEvent.data) || inspectTurnEndReason(nativeEvent.event?.data) || inspectTurnEndReason(nativeEvent.payload))) return true;
    if (!first) return false;
    return inspectTurnEndReason(first) || inspectTurnEndReason(first.event) || inspectTurnEndReason(first.data) || inspectTurnEndReason(first.turnEnd) || inspectTurnEndReason(first.payload);
  };
  const selfEndedTurns = new Map();
  const promptPendingTurns = new Set();
  const promptStartedTurns = new Map();
  setConstraintPromptDeliveredHook((sessionId) => { promptPendingTurns.add(sessionId); });
  const turnNumberOf = (first, nativeEvent) => {
    const raw = nativeEvent?.data?.turn ?? nativeEvent?.event?.data?.turn ?? nativeEvent?.payload?.turn
      ?? first?.turn ?? first?.event?.data?.turn ?? first?.data?.turn ?? first?.turnEnd?.turn ?? first?.payload?.turn;
    return Number.isInteger(raw) ? raw : null;
  };
  const constraintOutcomeShortCircuitsTurn = (outcome) => {
    const actions = Array.isArray(outcome?.result?.actions) ? outcome.result.actions : [];
    const triggerTypes = new Set(['moss.context.archive', 'moss.prompt.inject', 'moss.notify.send', 'moss.attach.suggestPaths']);
    return actions.some((action) => action && triggerTypes.has(action.type)
      && (action.status === 'applied' || action.status === 'noop' || action.status === 'replayed'));
  };
  const observe = async (hookName, args) => {
    stats.observation += 1;
    try {
      const first = args[0];
      const nativeEvent = hookName === 'session/event' && args[1] && typeof args[1] === 'object' ? args[1] : null;
      const sessionId = nativeEvent ? (first?.session?.id ?? first?.id ?? first?.sessionId ?? null) : (first?.session?.id ?? first?.agent?.session?.id ?? first?.sessionId ?? (typeof first?.id === 'string' && first.type === undefined ? first.id : null) ?? sessionIdOfAgent(first?.agent ?? first));
      if (!sessionId) { stats.observationSkipped += 1; return; }
      const isTurnStart = hookName === 'turn/start' || (nativeEvent && nativeEvent.type === 'turn/start');
      const isTurnEnd = hookName === 'turn/end' || (nativeEvent && nativeEvent.type === 'turn/end');
      const observedTurn = turnNumberOf(first, nativeEvent);
      if (isTurnStart && observedTurn !== null) {
        const prior = selfEndedTurns.get(sessionId);
        if (!prior || prior.turn === null || prior.turn !== observedTurn) selfEndedTurns.delete(sessionId);
      }
      if (isTurnStart) {
        const consumedPrompt = promptPendingTurns.delete(sessionId);
        const priorPromptTurn = promptStartedTurns.get(sessionId);
        if (consumedPrompt) promptStartedTurns.set(sessionId, { turn: observedTurn ?? null });
        else if (priorPromptTurn && observedTurn !== null) {
          if (priorPromptTurn.turn === null) promptStartedTurns.set(sessionId, { turn: observedTurn });
          else if (priorPromptTurn.turn !== observedTurn) promptStartedTurns.delete(sessionId);
        }
      }
      const userAbortedTurn = (hookName === 'turn/end' || (nativeEvent && nativeEvent.type === 'turn/end')) && isUserAbortedTurnEnd(first, nativeEvent);
      const selfEndedTurn = isTurnEnd && (() => {
        const marked = selfEndedTurns.get(sessionId);
        return Boolean(marked) && (marked.turn === null || observedTurn === null || marked.turn === observedTurn);
      })();
      const promptStartedTurn = isTurnEnd && (() => {
        const marked = promptStartedTurns.get(sessionId);
        return Boolean(marked) && (marked.turn === null || observedTurn === null || marked.turn === observedTurn);
      })();
      const skipTurnEndObservation = userAbortedTurn || selfEndedTurn || promptStartedTurn;
      if (hookName === 'turn/start' || (nativeEvent && nativeEvent.type === 'turn/start')) heartbeatMarkConsumedForSession(sessionId);
      const binding = await resolveBinding(sessionId, first);
      if (!binding || binding.managed === false) return;
      if (binding.managed !== true) throw makeBindingError(['binding_invalid']);
      if (nativeEvent && nativeEvent.type === 'agent/inbox/spliced' && (binding.role === 'leader' || binding.roleScope === 'leader')) {
        const inserted = Array.isArray(nativeEvent.data?.inserted) ? nativeEvent.data.inserted : [];
        for (const item of inserted) {
          const source = item && typeof item === 'object' ? item.source : null;
          if (!source || source.kind !== 'agent-message') continue;
          const senderSessionId = typeof source.senderSessionId === 'string' ? source.senderSessionId : '';
          if (!senderSessionId || senderSessionId === sessionId) continue;
          constraintProjectionTracker.noteMemberMessage(sessionId, { messageId: typeof item.id === 'string' ? item.id : undefined });
        }
      }
      observationDispatcher.enqueue(sessionId + '\n' + hookName, async (signal) => {
        try {
          if (skipTurnEndObservation) return;
          const outcome = await forwarder.forwardObservation(hookName, { sessionId, binding, timeoutMs: observationTimeoutMs, signal });
          if (signal.aborted) return;
          if (outcome.kind === 'retry') spool.enqueue(outcome.envelope);
          else if (outcome.kind === 'rejected') warn('observation_rejected', `observation 未被接收（${outcome.error?.code || outcome.error?.flags?.join(',') || 'rejected'}；flags=${(outcome.error?.flags ?? []).join(',') || '-'}；session=${sessionId}；hook=${hookName}）；未纳入准入`);
        } catch (error) {
          if (signal.aborted) return;
          throw error;
        }
      });
      if (constraintHost && constraintAgentAllowed(first?.agent ?? first, sessionId) && ['turn/start', 'turn/end', 'agent/created'].includes(hookName)) {
        const payload = hookName === 'turn/start' ? { resumed: first?.resumed === true } : {};
        if (hookName === 'turn/start') constraintProjectionTracker.noteTurnStart(sessionId);
        else if (hookName === 'turn/end' && !constraintProjectionTracker.get(sessionId)) constraintProjectionTracker.ensure(sessionId);
        if (!(hookName === 'turn/end' && skipTurnEndObservation)) {
          const constraintOutcome = await constraintHost.observe({ trigger: hookName, sessionId, binding, exec: first, payload, signal: first?.signal ?? first?.agent?.signal });
          if (hookName === 'turn/start' && constraintOutcomeShortCircuitsTurn(constraintOutcome)) selfEndedTurns.set(sessionId, { turn: observedTurn ?? (selfEndedTurns.get(sessionId)?.turn ?? null) });
        }
        if (hookName === 'turn/end') constraintProjectionTracker.noteTurnEnd(sessionId);
        if (hookName === 'turn/start') contextOpenTurns.add(sessionId);
        if (hookName === 'turn/end') contextOpenTurns.delete(sessionId);
      }
      if (nativeEvent && (nativeEvent.type === 'turn/start' || nativeEvent.type === 'turn/end') && constraintHost) {
        const nativeAgent = constraintLiveAgent(sessionId) ?? first?.agent;
        if (constraintAgentAllowed(nativeAgent, sessionId)) {
          if (nativeEvent.type === 'turn/start') { constraintProjectionTracker.noteTurnStart(sessionId); contextOpenTurns.add(sessionId); }
          else if (!constraintProjectionTracker.get(sessionId)) constraintProjectionTracker.ensure(sessionId);
          if (!(nativeEvent.type === 'turn/end' && skipTurnEndObservation)) {
            const constraintOutcome = await constraintHost.observe({ trigger: nativeEvent.type, sessionId, binding, exec: nativeAgent ?? first, payload: { resumed: false }, signal: nativeEvent?.signal });
            if (nativeEvent.type === 'turn/start' && constraintOutcomeShortCircuitsTurn(constraintOutcome)) selfEndedTurns.set(sessionId, { turn: observedTurn ?? (selfEndedTurns.get(sessionId)?.turn ?? null) });
          }
          if (nativeEvent.type === 'turn/end') {
            constraintProjectionTracker.noteTurnEnd(sessionId);
            contextOpenTurns.delete(sessionId);
          } else if (nativeEvent.type === 'turn/start') {
            scheduleContextMaintenanceAtTurnStart(sessionId, binding);
          }
        }
      }
      if (nativeEvent) applyNativeTurnEvent(sessionId, nativeEvent);
    } catch (error) {
      warn('observation_enqueue_failed', `observation 仅本地记录（${error?.code || error?.name || 'error'}）`);
    }
  };

  const offs = [];
  const register = (event, listener, options = {}) => {
    if (typeof ctx?.on !== 'function') return;
    try {
      const off = ctx.on(event, listener, { global: true, ...options });
      if (typeof off === 'function') offs.push(off);
    } catch (error) { warn('hook_register_failed', `注册 ${event} 失败：${error?.message || error}`); }
  };
  const mossContextState = new Map();
  const mossContextInject = async (payload, next) => {
    const decision = await next();
    try {
      if (!decision || decision.kind === 'reject' || payload?.signal?.aborted) return decision;
      const agent = payload?.agent;
      const sessionId = sessionIdOfAgent(agent) ?? payload?.sessionId ?? null;
      if (!sessionId) return decision;
      const binding = await resolveBinding(sessionId, undefined, { allowCache: true });
      if (!binding || binding.managed !== true) return decision;
      const role = binding.role === 'leader' ? 'leader' : 'member';
      let leaderMode = null; let leaderModeRevision = null;
      if (leaderSurface) {
        try {
          const synced = await syncLeaderSurfaceFor(sessionId, agent);
          const authority = synced?.authority ?? null;
          if (authority && authority.leaderModeValid !== false && ['normal', 'commander', 'hero'].includes(authority.leaderMode)) { leaderMode = authority.leaderMode; leaderModeRevision = authority.leaderModeRevision ?? null; }
        } catch { /* mode unknown: keep last */ }
      }
      let coop = null;
      if (ownerToken && binding.teamId) {
        try {
          const r = await (typeof config.fetchImpl === 'function' ? config.fetchImpl : globalThis.fetch)(hostBaseUrl + '/v1/teams/' + encodeURIComponent(binding.teamId) + '/settings/coop', { method: 'GET', headers: { authorization: 'Bearer ' + ownerToken, 'x-moss-owner-session-id': sessionId, accept: 'application/json' } });
          const b = await r.json().catch(() => null);
          if (r.ok && b && typeof b.status === 'string') coop = b.status === 'on';
          else if (r.ok && b && typeof b.enabled === 'boolean') coop = b.enabled;
        } catch { /* coop unknown: keep last */ }
      }
      const turn = Number.isInteger(payload?.turn) ? payload.turn : null;
      const state = mossContextState.get(sessionId) ?? { lastSig: null, lastTurn: null, lastRole: null, lastMode: null, lastCoop: null };
      const roleValue = role;
      const modeValue = leaderMode ?? state.lastMode ?? null;
      const coopValue = coop ?? state.lastCoop ?? null;
      const sig = JSON.stringify(role === 'leader' ? [roleValue, modeValue, leaderModeRevision, coopValue] : [roleValue, coopValue]);
      const first = state.lastSig === null;
      const changed = state.lastSig !== null && state.lastSig !== sig;
      const periodic = !first && !changed && turn !== null && state.lastTurn !== null && turn - state.lastTurn >= 5;
      if (!(first || changed || periodic)) return decision;
      const modeLabel = { normal: '普通', commander: '指挥官', hero: '英雄' };
      const lines = [];
      if (roleValue === 'leader') lines.push('当前 Leader 模式：' + (modeValue ? modeLabel[modeValue] + '（' + modeValue + '）' : '未知'));
      lines.push('协同模式：' + (coopValue === null ? '未知' : (coopValue ? '已开启' : '未开启')));
      if (mossContextState.size > 1000) mossContextState.clear();
      mossContextState.set(sessionId, { lastSig: sig, lastTurn: turn ?? state.lastTurn, lastMode: modeValue, lastCoop: coopValue });
      const text = lines.join('\n');
      let message = { role: 'user', content: [{ type: 'text', text: '<system-reminder>\n' + text + '\n</system-reminder>' }], source: { kind: 'dsh-moss-team-context', form: 'snapshot', sections: [{ name: 'dsh-moss-team-context', text }] } };
      try {
        const mod = await import('@deepseek-ai/dsh-llm');
        if (typeof mod?.createUserMessage === 'function') {
          message = mod.createUserMessage({ content: [{ type: 'text', text: '<system-reminder>\n' + text + '\n</system-reminder>' }], source: { kind: 'dsh-moss-team-context', form: 'snapshot', sections: [{ name: 'dsh-moss-team-context', text }] } });
        }
      } catch { /* fallback to plain message shape */ }
      return { ...decision, messages: [...(Array.isArray(decision.messages) ? decision.messages : []), message] };
    } catch { return decision; }
  };
  register('agent/pre-step', mossContextInject, { prepend: true, global: true });
  if (config.forwardHooks !== false) {
    register('tools/pre-execute', onPreExecute, { prepend: true, global: true });
    register('tools/post-execute', onPostExecute);
    register('agent/pre-step', onPreStep);
    for (const hookName of ['session/event', 'tools/change', 'tools/result', 'turn/start', 'turn/end', 'agent/idle', 'agent/closed', 'agent/created', 'facts']) {
    register(hookName, (...args) => {
      if (hookName === 'tools/change' && leaderSurface) scheduleLeaderSurfaceSync();
      if (leaderSurface && (hookName === 'turn/start' || hookName === 'agent/created')) {
        const first = args[0];
        const surfaceSid = first?.session?.id ?? first?.agent?.session?.id ?? first?.sessionId ?? sessionIdOfAgent(first?.agent ?? first);
        if (typeof surfaceSid === 'string' && surfaceSid) {
          applyLeaderSurfaceNow(surfaceSid, first);
          void syncLeaderSurfaceFor(surfaceSid, first);
        }
      }
      void observe(hookName, args);
    });
    }
    if (constraintHost) {
      const observeConstraint = async (hookName, args) => {
        try {
          const first = args[0];
          const sessionId = first?.session?.id ?? first?.agent?.session?.id ?? first?.sessionId ?? (typeof first?.id === 'string' && first.type === undefined ? first.id : null) ?? sessionIdOfAgent(first?.agent ?? first);
          if (!sessionId) return;
          const binding = await resolveBinding(sessionId, first);
          if (!binding || binding.managed !== true) return;
          if (!constraintAgentAllowed(first?.agent ?? first, sessionId)) return;
          if (hookName === 'member/message' && (binding.role === 'leader' || binding.roleScope === 'leader')) {
            const messageId = first?.messageId ?? first?.message?.messageId ?? first?.message?.id ?? first?.payload?.messageId;
            constraintProjectionTracker.noteMemberMessage(sessionId, { messageId });
          }
          await constraintHost.observe({ trigger: hookName, sessionId, binding, exec: first, payload: {}, signal: first?.signal ?? first?.agent?.signal });
        } catch (error) {
          warn('constraint_event_failed', String(error?.code || error?.message || error).slice(0, 160));
        }
      };
      const observeConstraintTimer = async (args) => {
        try {
          const first = args[0];
          const teamId = first?.teamId ?? first?.team?.id ?? first?.team_id;
          if (typeof teamId !== 'string' || !teamId) return;
          if (!constraintHost.appliesTo({ managed: true, teamId })) return;
          await constraintHost.timerTick({ teamId, payload: first && typeof first === 'object' ? first : {}, signal: first?.signal });
        } catch (error) {
          warn('constraint_timer_event_failed', String(error?.code || error?.message || error).slice(0, 160));
        }
      };
      register('timer/tick', (...args) => { void observeConstraintTimer(args); });
      for (const hookName of ['context/prepare', 'member/message']) register(hookName, (...args) => { void observeConstraint(hookName, args); });
    }
  }

  if (toolScope.enabled) {
    register('agent/created', async (first) => {
      const agent = first?.agent ?? first;
      if (!agent || typeof agent !== 'object') return;
      const agentSid = agent.session?.id ?? agent.sessionId ?? agent.id ?? undefined;
      await toolScope.syncAgent(agent, { reactivate: true, ...(typeof agentSid === 'string' && agentSid ? { sessionId: agentSid } : {}) });
    });
    register('agent/disposed', (first) => {
      const agent = first?.agent ?? first;
      if (agent && typeof agent === 'object') toolScope.liftAgent(agent);
    });
    for (const hookName of ['tools/change', 'agent-preset/selected']) register(hookName, () => { void toolScope.syncAll(); });
  }

  const rawToolExecutor = createToolExecutor({
    client, resolveBinding, sessionTokens, timeoutMs: config.toolTimeoutMs ?? 5000, HarnessErrorCtor,
  });
  const hostActionConfig = { ...(config.hostActions ?? {}) };
  if (!hostActionConfig.workspaceRoots && config.workspaceRoots) hostActionConfig.workspaceRoots = config.workspaceRoots;
  if (!hostActionConfig.workspaceRoot && config.workspaceRoot) hostActionConfig.workspaceRoot = config.workspaceRoot;
  if (!hostActionConfig.workspaceRootFor && config.workspaceRootFor) hostActionConfig.workspaceRootFor = config.workspaceRootFor;
  const hostActions = createHostActionBridge(ctx, {
    config: hostActionConfig,
    resolveBinding,
    client,
    sessionTokens,
    workspaceRootFor: config.hostActions?.workspaceRootFor ?? config.workspaceRootFor,
    ledgerFile: config.hostActions?.ledgerFile,
    now: config.now,
    timeoutMs: config.hostActions?.timeoutMs ?? config.toolTimeoutMs ?? 5000,
  });
  let firstBoard = null;
  let migrationNoticePlugin = null;
  const leaderRestTools = createLeaderRestBridge({
    baseUrl,
    fetchImpl: config.fetchImpl ?? globalThis.fetch,
    getOwnerToken: () => embeddedOwnerPreferred ?? (typeof config.ownerToken === 'string' && config.ownerToken.trim() ? config.ownerToken.trim() : String(process.env.MOSS_TEAM_OWNER_TOKEN ?? '').trim()),
    getAuthority: (sessionId, options = {}) => client.authorityStatus(sessionId, { timeoutMs: config.authorityStatusTimeoutMs ?? 1500, ...options }),
    resolveBinding,
    isAllowedPreset: (agent) => {
      const preset = readAgentPreset(ctx, agent);
      const allowed = config.allowedToolPresets ?? config.allowedPromptPresets ?? DEFAULT_ALLOWED_PRESETS;
      return preset.status === 'ok' && allowed.includes(preset.presetId);
    },
    timeoutMs: config.leaderRestTimeoutMs ?? config.toolTimeoutMs ?? 5000,
    now: config.now,
  });
  const executeTool = async (toolName, args, exec) => {
    stats.toolCalls += 1;
    const teamAgent = exec?.agent ?? exec?.exec?.agent ?? null;
    if (firstBoard && toolName === 'dmt_board_init') {
      let attempt;
      try { attempt = await firstBoard.tryExecute({ toolName, args: args ?? {}, exec }); }
      catch (error) { throw toHarness(error instanceof FailClosedError ? error : new FailClosedError('bootstrap_failed', '首建板失败，操作未执行', { retryable: false, cause: error })); }
      if (attempt.handled) {
        if (teamAutoEnable && teamAgent) {
          try { await teamAutoEnable.sync(teamAgent); } catch { /* optional native team-mode activation */ }
        }
        return attempt.result;
      }
    }
    if (toolName === SYNC_TEAM_TIMER_TOOL_NAME) {
      const sid = sessionIdOfAgent(teamAgent) ?? '';
      let binding = null;
      if (sid) { try { binding = await resolveBinding(sid, exec); } catch { binding = null; } }
      let scheduleService = null;
      try { scheduleService = typeof ctx?.get === 'function' ? ctx.get('schedule') : undefined; } catch { scheduleService = undefined; }
      if (!scheduleService) { try { scheduleService = ctx?.schedule; } catch { scheduleService = undefined; } }
      const timerIntervalMs = Number.isInteger(config.teamTimerIntervalMs) && config.teamTimerIntervalMs >= 5 ? config.teamTimerIntervalMs : 30000;
      const result = await executeSyncTeamTimer({ args: args ?? {}, sessionId: sid, binding, timerService: constraintTimerService, scheduleService, intervalSeconds: Math.max(60, Math.round(timerIntervalMs / 1000)), now: config.now ?? Date.now });
      if (!result.ok) throw toHarness(new FailClosedError(result.error?.code ?? 'team_timer_failed', result.error?.message ?? '团队定时器操作失败', { retryable: false }));
      return result;
    }
        if (toolName === ATTACH_LOCAL_TOOL_NAME) {
      const sid = sessionIdOfAgent(teamAgent) ?? '';
      let binding = null;
      if (sid) { try { binding = await resolveBinding(sid, exec); } catch { binding = null; } }
      const owner = embeddedOwnerPreferred ?? (typeof config.ownerToken === 'string' && config.ownerToken.trim() ? config.ownerToken.trim() : String(process.env?.MOSS_TEAM_OWNER_TOKEN ?? ''));
      const result = await executeAttachLocalFile({ args: args ?? {}, sessionId: sid, binding, baseUrl, ownerToken: owner, fetchImpl: config.fetchImpl ?? globalThis.fetch, now: config.now ?? Date.now });
      if (!result.ok) throw toHarness(new FailClosedError(result.error?.code ?? 'attachment_upload_failed', result.error?.message ?? '附件上传失败', { retryable: false }));
          return result;
        }
        if (toolName === TAG_LIBRARY_TOOL_NAME) {
          const sid = sessionIdOfAgent(teamAgent) ?? '';
          let binding = null;
          if (sid) { try { binding = await resolveBinding(sid, exec); } catch { binding = null; } }
          const owner = embeddedOwnerPreferred ?? (typeof config.ownerToken === 'string' && config.ownerToken.trim() ? config.ownerToken.trim() : String(process.env?.MOSS_TEAM_OWNER_TOKEN ?? ''));
          const result = await executeTagLibraryTool({ args: args ?? {}, sessionId: sid, binding, baseUrl, ownerToken: owner, fetchImpl: config.fetchImpl ?? globalThis.fetch });
          if (!result.ok) throw toHarness(new FailClosedError(result.error?.code ?? 'tag_library_failed', result.error?.message ?? '标签库操作失败', { retryable: false }));
          return result;
        }
    if (leaderSurface) {
      const sid = sessionIdOfAgent(exec?.agent);
      if (sid) {
        const binding = await resolveBinding(sid, exec);
        if (!binding) throw makeBindingError(['session_unbound']);
        if (binding.managed === true) await leaderSurface.assertAllowed(sid, toolName, exec?.agent ?? exec?.exec?.agent);
      }
    }
    const nativeResult = LEADER_REST_TOOL_NAMES.includes(toolName)
      ? await leaderRestTools.execute(toolName, args ?? {}, exec)
      : HOST_ACTION_TOOLS.includes(toolName) ? await hostActions.execute(toolName, args ?? {}, exec) : await rawToolExecutor(toolName, args, exec);
    if (toolName === 'dmt_board_init' && teamAutoEnable && teamAgent) {
      try { await teamAutoEnable.sync(teamAgent); } catch { /* optional native team-mode activation */ }
    }
    if (toolName === 'dmt_unblock' && nativeResult?.ok !== false) {
      try {
        const sid = sessionIdOfAgent(teamAgent) ?? '';
        if (sid) {
          const binding = await resolveBinding(sid, exec).catch(() => null);
          if (binding?.managed === true && typeof binding.teamId === 'string' && binding.teamId) {
            const leaderSessionId = binding.role === 'leader' ? sid : await resolveLeaderSessionForTeam(binding.teamId);
            if (leaderSessionId) {
              const taskId = args?.id ?? args?.taskId ?? nativeResult?.taskId ?? '';
              const status = nativeResult?.status ? `（当前状态：${nativeResult.status}）` : '';
              void promptLeaderIfInactive(leaderSessionId, `任务 ${taskId || '(未知)'} 已解除受阻${status}。当前 leader 会话未激活，请立即查看该任务并继续安排处理（dmt_detail / 后续派单或流转）。`, 'task-unblocked');
            }
          }
        }
      } catch { /* execution prompt is best effort */ }
    }
    return nativeResult;
  };
  let toolDefinitions = [];
  if (config.registerTools !== false && typeof ctx?.tools?.register === 'function') {
    toolDefinitions = [
      ...createFixedToolDefinitions({ executeTool, register: (def) => ctx.tools.register(def) }),
      createSyncTeamTimerToolDefinition({ execute: (args, exec) => executeTool(SYNC_TEAM_TIMER_TOOL_NAME, args ?? {}, exec), register: (def) => ctx.tools.register(def) }),
    createAttachLocalToolDefinition({ execute: (args, exec) => executeTool(ATTACH_LOCAL_TOOL_NAME, args ?? {}, exec), register: (def) => ctx.tools.register(def) }),
    createTagLibraryToolDefinition({ execute: (args, exec) => executeTool(TAG_LIBRARY_TOOL_NAME, args ?? {}, exec), register: (def) => ctx.tools.register(def) }),
      ...createLeaderRestToolDefinitions({ executeTool, register: (def) => ctx.tools.register(def) }),
    ];
  }

  const bootstrap = async (bindings, instanceId = adapterInstanceId) => {
    const body = await client.bootstrap({ adapterInstanceId: instanceId, bindings, timeoutMs: config.bootstrapTimeoutMs ?? 1000 });
    for (const [sessionId, token] of Object.entries(body?.sessionTokens ?? {})) {
      sessionTokens.delete(sessionId);
      sessionTokens.set(sessionId, token);
      while (sessionTokens.size > sessionTokenMaxEntries) {
        const oldest = sessionTokens.keys().next().value;
        if (typeof oldest !== 'string') break;
        sessionTokens.delete(oldest);
      }
    }
    return body;
  };
  if (config.autoBootstrap === true && Array.isArray(config.bindings) && config.bindings.length > 0) {
    await bootstrap(config.bindings.map(b => ({ sessionId: b.sessionId, teamId: b.teamId, role: b.role, ...(b.memberId ? { memberId: b.memberId } : {}), ...(Number.isInteger(b.leaderEpoch) ? { leaderEpoch: b.leaderEpoch } : {}) })), config.adapterInstanceId ?? adapterInstanceId);
  }
  const activateDynamicMember = async ({ sessionId, teamId, memberId, role, rootSessionId }) => {
    const token = embeddedOwnerPreferred ?? (workspaceIsolation && typeof workspaceIsolation.ownerToken === 'string' && workspaceIsolation.ownerToken.trim() ? workspaceIsolation.ownerToken.trim() : (typeof config.ownerToken === 'string' && config.ownerToken.trim() ? config.ownerToken.trim() : String(process.env.MOSS_TEAM_OWNER_TOKEN ?? '').trim()));
    const fetchImpl = config.fetchImpl ?? globalThis.fetch;
    if (!token || typeof fetchImpl !== 'function') throw new Error('owner token or fetch unavailable');
    if (typeof rootSessionId !== 'string' || !rootSessionId) throw new Error('leader session unavailable');
    const root = String(baseUrl).replace(/\/+$/, '');
    const headers = { authorization: 'Bearer ' + token, 'x-moss-owner-session-id': rootSessionId, accept: 'application/json', 'content-type': 'application/json' };
    const request = async (url, method, body) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1000);
      timer?.unref?.();
      try {
        const response = await fetchImpl(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: controller.signal });
        const json = await response.json().catch(() => null);
        return { ok: response.ok, status: response.status, body: json };
      } finally { clearTimeout(timer); }
    };
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const collab = await request(root + '/v1/teams/' + encodeURIComponent(teamId) + '/collaboration', 'GET');
      if (!collab.ok || !collab.body || !Number.isInteger(collab.body.rosterRevision)) { lastError = new Error('collaboration GET failed: ' + collab.status); break; }
      const leaderEpoch = Number.isInteger(collab.body.leaderEpoch) ? collab.body.leaderEpoch : (Number.isInteger(collab.body.leader?.leaderEpoch) ? collab.body.leader.leaderEpoch : null);
      if (leaderEpoch === null) { lastError = new Error('collaboration GET missing leaderEpoch'); break; }
      const existing = Array.isArray(collab.body.members) ? collab.body.members.find((item) => item && item.memberId === memberId && (typeof item.status !== 'string' || item.status === 'active')) : null;
      const activeSessions = existing && Array.isArray(existing.activeSessionIds) ? existing.activeSessionIds : [];
      if (existing && existing.role === role && activeSessions.includes(sessionId)) return true;
      const payload = {
        memberId, name: existing && typeof existing.name === 'string' && existing.name ? existing.name : memberId, role, sessionId,
        expectedRosterRevision: collab.body.rosterRevision, expectedLeaderEpoch: leaderEpoch,
        commandId: 'member-activation-' + crypto.randomUUID(),
      };
      const upsert = await request(root + '/v1/teams/' + encodeURIComponent(teamId) + '/collaboration/members/upsert', 'POST', payload);
      if (upsert.ok && upsert.body && upsert.body.ok === true) return true;
      const code = String(upsert.body?.error?.code ?? 'unknown');
      lastError = new Error('member upsert failed: ' + upsert.status + ' ' + code.slice(0, 64));
      if (upsert.status !== 409 || !/(revision|epoch|stale)/i.test(code)) break;
    }
    throw lastError ?? new Error('member activation failed');
  };
  memberBindingResolver = createMemberBindingResolver({
    ctx,
    getAgents: () => liveAgentsService(),
    bootstrap: async (bindings) => bootstrap(bindings, adapterInstanceId),
    resolveRootBinding: async (sessionId, root) => workspaceIsolationEnabled ? resolveWorkspaceBinding(sessionId, root) : staticResolveBinding(sessionId, root),
    activateMember: activateDynamicMember,
    onWarning: (code, detail) => warn(code, detail),
  });
  if (typeof ctx?.on === 'function') {
    try {
    ctx.on('agent/disposed', (payload) => {
        const agent = payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'agent') ? payload.agent : payload;
    const sid = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;
    if (typeof sid === 'string' && sid) {
        memberBindingResolver?.forget(sid);
        forgetLeaderCache(sid);
        try { workspaceTeamService?.forgetSession?.(sid); } catch { /* release is best-effort; Host remains authority */ }
        cleanupSession(sid, agent);
        const schedulerState = constraintContextScheduler.get(sid);
        if (schedulerState) {
            if (schedulerState.timer) clearTimeout(schedulerState.timer);
            schedulerState.timer = null;
            schedulerState.running = false;
            constraintContextScheduler.delete(sid);
        }
        const disposedControllers = constraintContextControllers.get(sid);
        if (disposedControllers) {
            for (const controller of disposedControllers) { try { controller.abort(new Error('agent disposed')); } catch { /* best effort */ } }
            constraintContextControllers.delete(sid);
        }
        nativeTurnStats.delete(sid);
        nativeTurnInitialized.delete(sid);
        nativeTurnSeeding.delete(sid);
        nativeTurnSeedBuffer.delete(sid);
        nativeTurnSeedInflight.delete(sid);
        agentStartSources.delete(sid);
    }
    });
    ctx.on('agent/created', (payload) => {
      const agent = payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'agent') ? payload.agent : payload;
      const sid = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;
      if (typeof sid === 'string' && sid && typeof payload?.source === 'string') agentStartSources.set(sid, payload.source);
    });
    } catch { /* optional event */ }
  }

  firstBoard = createFirstBoardBootstrap({
    ctx, baseUrl,
    ownerToken: embeddedOwnerPreferred ?? (typeof config.ownerToken === 'string' ? config.ownerToken.trim() : (typeof process !== 'undefined' && process.env?.MOSS_TEAM_OWNER_TOKEN ? String(process.env.MOSS_TEAM_OWNER_TOKEN).trim() : '')),
    fetchImpl: config.fetchImpl ?? globalThis.fetch,
    peekBinding: async (sessionId, exec) => {
      const local = firstBoardBindings.get(sessionId);
      if (local) return local;
      const knownLeader = knownWorkspaceLeaders.get(sessionId);
      if (knownLeader) return knownLeader;
      if (typeof config.peekBinding === 'function') return config.peekBinding(sessionId, exec);
      const resolved = await resolveBinding(sessionId, exec);
      if (resolved) return resolved;
      return baseResolveBinding(sessionId, exec);
    },
    registerLeader: async info => {
      const body = await bootstrap([{ sessionId: info.sessionId, teamId: info.teamId, role: 'leader' }], adapterInstanceId);
        rememberLeaderCache(firstBoardBindings, info.sessionId, { managed: true, teamId: info.teamId, role: 'leader', workspaceRoot: info.workspaceRoot, workspaceKey: info.workspaceKey, bootstrap: true });
      try { workspaceTeamService?.rememberLeader?.({ teamId: info.teamId, workspaceRoot: info.workspaceRoot, workspaceKey: info.workspaceKey, sessionId: info.sessionId }); } catch { /* cache best-effort; Host remains authority */ }
      return body;
    },
    callBoardInit: async ({ args, exec }) => rawToolExecutor('dmt_board_init', args ?? {}, exec),
    resolveWorkspaceRoot: async (sessionId, exec) => {
      if (typeof config.firstBoard?.resolveWorkspaceRoot === 'function') return config.firstBoard.resolveWorkspaceRoot(sessionId, exec);
      if (typeof config.resolveWorkspaceRoot === 'function') return config.resolveWorkspaceRoot(sessionId, exec);
      if (typeof config.workspaceRoot === 'string' && config.workspaceRoot) return config.workspaceRoot;
      return readSessionWorkspace(sessionId, { dshHome: config.dshHome, sessionCacheDir: config.sessionCacheDir });
    },
    dshHome: config.dshHome,
    sessionCacheDir: config.sessionCacheDir,
    allowedPresets: Array.isArray(config.bootstrapAllowedPresets) ? config.bootstrapAllowedPresets : ['moss-team'],
    enabled: config.bootstrapBoardInit !== false,
    onWarning: warn,
  });

  if (config.startSpool === true) spool.start();
  const promptBridge = createPromptBridge(ctx, config.promptOptions ?? {});
  const pendingConfig = config.pendingDeliveries ?? config.pendingDelivery ?? {};
  const pendingDeliveryWorker = createPendingDeliveryWorker({
    client,
    promptBridge,
    resolveLeaderSessionId: config.resolveLeaderSessionId ?? (async teamId => {
      const leaders = await listManagedLeaders(teamId);
      return leaders.length === 1 ? leaders[0] : null;
    }),
    now: config.now ?? Date.now,
    maxAttempts: pendingConfig.maxAttempts ?? 3,
    retryBaseMs: pendingConfig.retryBaseMs ?? 1000,
    retryMaxMs: pendingConfig.retryMaxMs ?? 30000,
    limit: pendingConfig.limit ?? 20,
    timeoutMs: pendingConfig.timeoutMs ?? config.toolTimeoutMs ?? 5000,
    onTransportLog: pendingConfig.onTransportLog,
    maxTransportLog: pendingConfig.maxTransportLog ?? 200,
  });
  if (pendingConfig.enabled === true && Array.isArray(pendingConfig.teams) && pendingConfig.teams.length > 0) {
    pendingDeliveryWorker.start(pendingConfig.teams, { intervalMs: pendingConfig.intervalMs ?? 1000 });
  }
  const routeDisposers = [];
  const webServer = ctx?.webServer ?? (typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined);
  if (config.clientProxy !== false && typeof webServer?.register === 'function') {
    let connection;
    try { connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined; } catch { connection = undefined; }
    const admitOwner = async (req) => {
      if (!connection || typeof connection.admit !== 'function') {
        warn('client_admission_denied', `connection_missing:${Boolean(connection)}:${typeof connection?.admit}`);
        return false;
      }
      let admission;
      try {
        admission = await connection.admit({
          headers: req?.headers ?? {},
          method: req?.method,
          url: req?.url,
          signal: req?.signal,
          socket: req?.socket,
        });
      } catch (error) {
        warn('client_admission_denied', `admit_error:${error?.message || error}`);
        return false;
      }
      const ok = Boolean(admission && admission.peer && admission.peer.signal?.aborted !== true && admission.peer.principal?.kind === 'owner');
      if (!ok) warn('client_admission_denied', `rejected:${admission?.rejection ?? admission?.peer?.principal?.kind ?? 'unknown'}`);
      return ok;
    };
    const registerRoute = (routePath, label, handler) => {
      try {
        const disposeRoute = webServer.register({
          kind: 'exact', path: routePath, auth: 'anonymous',
          handler: async (req, res) => {
            try {
              if (!(await admitOwner(req))) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end('forbidden'); return; }
              await handler(req, res);
            } catch (error) { warn('client_proxy_failed', `${label}: ${error?.message || error}`); if (res?.writableEnded !== true) { res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ status: 'unhealthy', code: 'proxy_failed', retryable: true })); } }
          },
        });
        if (typeof disposeRoute === 'function') routeDisposers.push(disposeRoute);
      } catch (error) { warn('client_proxy_register_failed', `${label}: ${error?.message || error}`); }
    };
    const relay = async (res, url, headers = {}) => {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(2000) });
      const text = await response.text();
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') || 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(text);
    };
    try {
      const disposeHealth = webServer.register({
        kind: 'exact', path: '/moss-team/client/health', auth: 'anonymous',
        handler: async (_req, res) => {
          try { await relay(res, `${String(client.baseUrl).replace(/\/+$/, '')}/health/ready`); }
          catch { res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ status: 'unhealthy', code: 'health_unreachable', retryable: true, checkedAtMs: Date.now() })); }
        },
      });
      if (typeof disposeHealth === 'function') routeDisposers.push(disposeHealth);
    } catch (error) { warn('client_proxy_register_failed', `client health proxy: ${error?.message || error}`); }
    registerRoute('/moss-team/client/leader-sessions', 'client managed leader sessions', async (_req, res) => {
      let leaders;
      try { leaders = await listManagedLeaders(); }
      catch (error) {
        warn('client_leader_sessions_failed', error?.message || String(error));
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: { code: 'leader_sessions_unavailable', retryable: true } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ leaders }));
    });
    registerRoute('/moss-team/client/authority', 'client authority proxy', async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const sessionId = url.searchParams.get('sessionId') || '';
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(sessionId)) { res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ error: { code: 'invalid_session', message: 'invalid sessionId' } })); return; }
      const token = embeddedPanelToken ?? config.panelToken ?? config.adminToken ?? embeddedRuntime?.credentials?.tokens?.adapterToken ?? config.adapterToken ?? '';
      await relay(res, `${String(client.baseUrl).replace(/\/+$/, '')}/v1/session/${encodeURIComponent(sessionId)}/authority`, { authorization: `Bearer ${token}`, accept: 'application/json' });
    });
    const sessionMemoryProbe = createSessionMemoryProbe({
      dshHome: embeddedRuntime?.dshHome ?? config.dshHome,
      limitBytes: config.sessionMemoryLimitBytes,
      uncompressedRatio: config.sessionMemoryUncompressedRatio,
      heapFactor: config.sessionMemoryHeapFactor,
    });
    registerRoute('/moss-team/client/session-memory', 'client session memory estimate', async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const sessionId = url.searchParams.get('sessionId') || '';
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(sessionId)) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, code: 'invalid_session' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(sessionMemoryProbe.probe(sessionId)));
    });
    if (config.diagnosticsFile) { try { fs.appendFileSync(path.resolve(config.diagnosticsFile), JSON.stringify({ code: 'client_routes_registered', atMs: (config.now ?? Date.now)() }) + '\n'); } catch { /* diagnostics only */ } }
  }
  let ownerBffAttached = false;
  const ownerToken = embeddedOwnerPreferred ?? (typeof config.ownerToken === 'string' ? config.ownerToken.trim() : (typeof process !== 'undefined' && process.env && process.env.MOSS_TEAM_OWNER_TOKEN ? String(process.env.MOSS_TEAM_OWNER_TOKEN).trim() : ''));
  const readHostService = (name) => {
    try { return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]; } catch { return undefined; }
  };
  const hostBaseUrl = String(client.baseUrl ?? baseUrl).replace(/\/+$/, '');
  const archivedSessionIdsNow = () => {
    try {
      const registry = serviceOf('workspaceRegistry');
      const ids = registry?.archivedSessionIds;
      if (Array.isArray(ids)) return ids;
      if (ids && typeof ids[Symbol.iterator] === 'function') return [...ids];
    } catch { /* optional service */ }
    return [];
  };
  const memberStatusSync = createMemberStatusSync({
    ctx, config, baseUrl: hostBaseUrl,
    getOwnerToken: () => ownerToken,
    fetchImpl: config.fetchImpl ?? globalThis.fetch,
    now: typeof config.now === 'function' ? config.now : () => Date.now(),
    warn,
    listTeams: async () => {
      const archivedSet = new Set(archivedSessionIdsNow());
      const byTeam = new Map();
      try {
        for (const entry of workspaceTeamService?.listTeams?.() ?? []) {
          if (!entry || typeof entry.teamId !== 'string' || !entry.teamId) continue;
          if (typeof entry.leaderSessionId !== 'string' || !entry.leaderSessionId || archivedSet.has(entry.leaderSessionId)) continue;
          byTeam.set(entry.teamId, entry.leaderSessionId);
        }
      } catch { /* fall back to resolved candidates */ }
      const candidates = new Set();
      try { for (const id of firstBoardBindings.keys()) candidates.add(id); } catch { /* best effort */ }
      try { for (const id of knownWorkspaceLeaders.keys()) candidates.add(id); } catch { /* best effort */ }
      try { for (const id of await listManagedLeaders()) if (typeof id === 'string' && id) candidates.add(id); } catch { /* best effort */ }
      for (const sessionId of candidates) {
        if (typeof sessionId !== 'string' || !sessionId || archivedSet.has(sessionId)) continue;
        let binding = null;
        try { binding = await resolveBinding(sessionId, undefined, { allowCache: true }); } catch { binding = null; }
        if (!binding || binding.managed !== true || binding.role !== 'leader' || typeof binding.teamId !== 'string' || !binding.teamId) continue;
        if (!byTeam.has(binding.teamId)) byTeam.set(binding.teamId, sessionId);
      }
      const teams = [];
      for (const [teamId, fallback] of byTeam) {
        let leaderSessionId = fallback;
        try {
          const preferred = workspaceTeamService?.leaderForTeam?.(teamId);
          if (typeof preferred === 'string' && preferred && !archivedSet.has(preferred)) leaderSessionId = preferred;
        } catch { /* fall back to resolved candidate */ }
        teams.push({ teamId, leaderSessionId });
      }
      return teams;
    },
    getLiveMembers: (leaderSessionId) => {
      const out = [];
      let list = [];
      try { list = liveAgentsService()?.list?.() ?? []; } catch { list = []; }
      const subagents = serviceOf('subagents');
      for (const agent of Array.isArray(list) ? list : []) {
        const sid = agent?.session?.id ?? agent?.sessionId ?? agent?.id;
        if (typeof sid !== 'string' || !sid || sid === leaderSessionId) continue;
        const header = agent?.session?.header ?? {};
        const parent = header.parentSession || header.parentSessionId || null;
        const depth = Number(header.delegationDepth ?? agent?.options?.subagentDepth ?? 0);
        const direct = parent === leaderSessionId || (!parent && depth === 1);
        if (!direct) continue;
        let root = null;
        try { root = typeof subagents?.rootOf === 'function' ? subagents.rootOf(agent) : null; } catch { root = null; }
        const rootId = root ? (root?.session?.id ?? root?.sessionId ?? root?.id ?? null) : null;
        if (rootId && rootId !== leaderSessionId) continue;
        let name = '';
        try { name = subagents?.namesOf?.(agent)?.self ?? ''; } catch { name = ''; }
        if (!name) name = agent?.name ?? agent?.options?.name ?? header.name ?? '';
        if (typeof name !== 'string' || !name) continue;
        if (!isValidTeamMemberName(name)) continue;
        out.push({ sessionId: sid, name });
      }
      return out;
    },
    getArchivedSessionIds: () => archivedSessionIdsNow(),
    forgetLocalSession: (sessionId) => {
      try { memberBindingResolver?.forget?.(sessionId); } catch { /* best effort */ }
      try { sessionTokens.delete(sessionId); } catch { /* best effort */ }
    },
  });
  const modelPolicyRuntime = createModelPolicyRuntime({
    now: config.now ?? Date.now,
    timeoutMs: config.modelPolicyRuntimeTimeoutMs ?? 8000,
    services: {
      sessionController: () => readHostService('sessionController'),
      subagents: () => readHostService('subagents'),
      agents: () => readHostService('agents'),
    },
    loadPolicy: ownerToken
      ? async (teamId, leaderSessionId) => {
          const response = await fetch(`${hostBaseUrl}/v1/teams/${encodeURIComponent(teamId)}/settings/model-policy`, {
            headers: { authorization: `Bearer ${ownerToken}`, 'x-moss-owner-session-id': leaderSessionId, accept: 'application/json' },
            signal: AbortSignal.timeout(config.modelPolicyLoadTimeoutMs ?? 3000),
          });
          const text = await response.text();
          let parsed = null;
          try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
          if (!response.ok || !parsed) throw new Error(`model policy load failed: ${response.status}`);
          return parsed;
        }
      : null,
      resolveBinding: (sessionId) => resolveBinding(sessionId, undefined, { allowCache: true }),
    onEvent: (event) => {
      if (event && event.level === 'warning') warn(String(event.code || 'model_policy_runtime_warning'), String(event.message || 'model policy runtime warning'));
    },
  });
  let modelPolicySubagentsAttached = false;
  const attachModelPolicySubagents = (scope) => {
    if (modelPolicySubagentsAttached) return;
    let subagents = null;
    try { subagents = typeof scope?.get === 'function' ? scope.get('subagents') : scope?.subagents; } catch { subagents = null; }
    if (!subagents) subagents = readHostService('subagents');
    if (subagents && typeof subagents.startActivation === 'function') {
      modelPolicySubagentsAttached = modelPolicyRuntime.attachSubagents(subagents);
      if (!modelPolicySubagentsAttached) warn('model_policy_runtime_wrap_failed', 'could not wrap subagents.startActivation');
    }
  };
  attachModelPolicySubagents(ctx);
  if (!modelPolicySubagentsAttached && typeof ctx?.inject === 'function') {
    try { ctx.inject(['subagents'], (scope) => { attachModelPolicySubagents(scope); }); } catch { /* optional service */ }
  }
  let offModelPolicyAgentCreated = null;
  if (typeof ctx?.on === 'function') {
    try {
      const off = ctx.on('agent/created', (payload) => {
        const sessionId = payload?.agent?.id ?? payload?.agent?.session?.id ?? payload?.agent?.sessionId;
        if (typeof sessionId !== 'string' || !sessionId) return;
        Promise.resolve(modelPolicyRuntime.onAgentCreated(sessionId, { source: payload?.source ?? null })).catch(() => {});
      });
      if (typeof off === 'function') offModelPolicyAgentCreated = off;
    } catch { /* event unavailable */ }
  }
  const bffResolveBinding = (sessionId) => resolveBinding(sessionId, undefined, { allowCache: true });
  const routeDiscussDisposers = [];
  const discussRuntime = createDiscussRuntime({ resolveBinding: bffResolveBinding, warn });
  try {
    let discussRegistered = false;
    const registerDiscussWith = (scope) => {
      let commands = null;
      try { commands = typeof scope?.get === "function" ? scope.get("commands") : scope?.commands; } catch { commands = null; }
      if (!commands || typeof commands.register !== "function") return;
      const disposer = discussRuntime.registerWith(commands);
      if (typeof disposer === "function") { discussRegistered = true; routeDiscussDisposers.push(disposer); }
    };
    registerDiscussWith(ctx);
    if (!discussRegistered && typeof ctx?.inject === "function") { try { ctx.inject(["commands"], (scope) => { registerDiscussWith(scope); }); } catch { /* optional service */ } }
  } catch { /* optional command service */ }
  if (ownerToken && typeof webServer?.register === 'function') {
    try {
      const bff = createOwnerBffPlugin({ ...config, baseUrl: hostBaseUrl, resolveBinding: bffResolveBinding, workspaceIsolationEnabled, ownerToken, modelPolicyRuntime, onWarning: (w) => warn('owner_bff_' + String(w?.code || 'warning'), String(w?.detail ?? '')) });
      Promise.resolve(bff.apply(ctx)).then(() => { ownerBffAttached = true; }).catch((error) => warn('owner_bff_attach_failed', String(error?.message || error)));
    } catch (error) { warn('owner_bff_attach_failed', String(error?.message || error)); }
  }
  let legacyUiBff = null;
  let promptAuthorityCache = null;
  let legacyUiAttached = false;
  if (ownerToken && typeof webServer?.register === 'function' && config.legacyUiBff !== false) {
    try {
      legacyUiBff = createLegacyUiBffPlugin({
      baseUrl: hostBaseUrl, ownerToken, resolveBinding: bffResolveBinding, listManagedLeaders,
        modelPolicyRuntime,
        workspaceTeamService,
        onBoardMutated: (context) => evaluateTimerSyncReminder(context?.leaderSessionId),
        onDiscussionSubmitted: (context, info) => {
          const round = info?.round ?? '?';
          const answers = info?.answers ?? 0;
          const pending = info?.pendingCount ?? 0;
          return promptLeaderIfInactive(context?.leaderSessionId, `讨论板收到新的提交（第 ${round} 轮，${answers} 项答案，待 leader 处理 ${pending} 项）。当前 leader 会话未激活，请立即执行：调用 dmt_discussion_read 查看最新提交，并按结果推进任务、回复或收口。`, 'discussion-submitted');
        },
        onTaskUnblocked: (context, info) => {
          const taskId = info?.taskId || info?.result?.taskId || '';
          const status = info?.result?.status ? `（当前状态：${info.result.status}）` : '';
          return promptLeaderIfInactive(context?.leaderSessionId, `任务 ${taskId || '(未知)'} 已解除受阻${status}。当前 leader 会话未激活，请立即查看该任务并继续安排处理（dmt_detail / 后续派单或流转）。`, 'task-unblocked');
        },
        onTeamClaimed: async ({ sessionId: toSessionId, teamId: effectiveTeamId, workspaceRoot: effectiveWorkspaceRoot, workspaceKey: effectiveWorkspaceKey, migratedFrom }) => {
          try {
            forgetLeaderCache(toSessionId);
            if (typeof migratedFrom === 'string' && migratedFrom && migratedFrom !== toSessionId) forgetLeaderCache(migratedFrom);
            rememberLeaderCache(knownWorkspaceLeaders, toSessionId, { managed: true, teamId: effectiveTeamId, role: 'leader', workspaceRoot: effectiveWorkspaceRoot, workspaceKey: effectiveWorkspaceKey, workspaceAutoLeader: true, leaderSessionId: toSessionId });
            workspaceHookBound.delete(toSessionId + '\n' + effectiveTeamId);
            await bootstrap([{ sessionId: toSessionId, teamId: effectiveTeamId, role: 'leader' }], adapterInstanceId);
            workspaceHookBound.add(toSessionId + '\n' + effectiveTeamId);
            const claimedBinding = { managed: true, teamId: effectiveTeamId, role: 'leader', workspaceRoot: effectiveWorkspaceRoot, workspaceKey: effectiveWorkspaceKey, workspaceAutoLeader: true, leaderSessionId: toSessionId };
            await syncLeaderVisibilityAfterRebound(toSessionId, claimedBinding);
            try { if (workspaceTeamService?.sessionIdentity === true && typeof migratedFrom === 'string' && migratedFrom && migratedFrom !== toSessionId) constraintTimerService?.migrateTeamKey?.(migratedFrom, toSessionId, { workspaceKey: effectiveWorkspaceKey }); } catch { /* timer key migration is best effort */ }
            if (promptAuthorityCache) {
              try {
                const promptAgent = findAgentForSession(toSessionId, undefined, { getAgents: () => liveAgentsService(), ctx }) ?? liveAgentsService()?.get?.(toSessionId) ?? null;
                if (promptAgent) await promptAuthorityCache.refresh(toSessionId, promptAgent, { force: true });
              } catch { /* prompt role cache refresh is best effort */ }
            }
            let claimNotified = false;
            try {
              const delivered = await deliverConstraintMessage({ ctx, sessionId: toSessionId, text: '你已接手此目录中未接手的面板：请调用 dmt_board_init({ takeOver: true }) 接手任务面板并继续工作。', promptMode: 'queue' });
              claimNotified = delivered?.channel === 'agent-followup' || delivered?.accepted === true;
            } catch (error) { warn('workspace_team_claim_notify_failed', String(error?.code ?? error?.message ?? error).slice(0, 120)); }
            warn('workspace_team_claimed_bootstrap', JSON.stringify({ to: toSessionId.slice(0, 24), migratedFrom: migratedFrom ?? null, notified: claimNotified }));
          } catch (error) { warn('workspace_team_claim_bootstrap_failed', String(error?.code ?? error?.message ?? error).slice(0, 160)); }
        },
        resolvePluginPaths: (context) => {
          let promptsDir = '';
          try { promptsDir = promptsDirNow(); } catch { promptsDir = ''; }
          const workspaceRoot = typeof context?.binding?.workspaceRoot === 'string' ? context.binding.workspaceRoot : '';
          return { promptsDir, tasksPath: workspaceRoot ? path.join(workspaceRoot, '.moss-team') : '' };
        },
        allowedHosts: Array.isArray(config.legacyAllowedHosts) ? config.legacyAllowedHosts : [],
        allowedTeams: config.allowedTeams, timeoutMs: config.toolTimeoutMs ?? 10000,
        fetchImpl: config.fetchImpl,
        dshHome: embeddedRuntime?.dshHome ?? config.dshHome,
        discussionOpenSignal: (sessionId) => discussRuntime.openSignalOf(sessionId),
        onMembersSync: async (args) => {
          if (memberStatusSync.enabled === false) return { ok: true, skipped: true, reason: 'disabled' };
          return memberStatusSync.syncTeam({
            teamId: args?.teamId,
            leaderSessionId: args?.toSessionId,
            goneSessionIds: Array.isArray(args?.goneSessionIds) ? args.goneSessionIds : [],
            reason: args?.reason ?? 'session-reset',
            resetMembers: (args?.reason ?? 'session-reset') === 'session-reset',
          });
        },
        onLeaderRebound: async ({ teamId, newTeamId, workspaceRoot, workspaceKey, fromSessionId, toSessionId }) => {
          forgetLeaderCache(fromSessionId);
          forgetLeaderCache(toSessionId);
          const sessionTeams = workspaceTeamService?.sessionIdentity === true;
          let effectiveTeamId = typeof newTeamId === 'string' && newTeamId ? newTeamId : teamId;
          const hostMigrated = effectiveTeamId !== teamId;
          let effectiveWorkspaceRoot = workspaceRoot;
          let effectiveWorkspaceKey = workspaceKey;
          if (!hostMigrated && sessionTeams && typeof workspaceTeamService?.claimTeam === 'function' && typeof toSessionId === 'string' && toSessionId.startsWith('session-')) {
            try {
              const claimed = await workspaceTeamService.claimTeam(teamId, toSessionId, { workspaceRoot });
              if (claimed?.entry?.teamId) {
                effectiveTeamId = claimed.entry.teamId;
                effectiveWorkspaceRoot = claimed.entry.workspaceRoot || workspaceRoot;
                effectiveWorkspaceKey = claimed.entry.workspaceKey || workspaceKey;
                warn('session_reset_claimed_team', JSON.stringify({ to: toSessionId.slice(0, 24), migratedFrom: claimed.migratedFrom ?? teamId, teamId: effectiveTeamId, alreadyOwned: claimed.alreadyOwned === true }));
              }
            } catch (error) { warn('session_reset_claim_failed', String(error?.code ?? error?.message ?? error).slice(0, 160)); }
          }
          try { if (sessionTeams) constraintTimerService?.migrateTeamKey?.(teamId, toSessionId, { workspaceKey: effectiveWorkspaceKey }); } catch { /* timer key migration is best effort */ }
          try { workspaceTeamService?.forgetSession?.(fromSessionId); } catch { /* best effort */ }
          try { workspaceTeamService?.rememberLeader?.({ teamId: effectiveTeamId, workspaceRoot: effectiveWorkspaceRoot, workspaceKey: effectiveWorkspaceKey, sessionId: toSessionId }); } catch { /* Host remains authority */ }
          rememberLeaderCache(knownWorkspaceLeaders, toSessionId, { managed: true, teamId: effectiveTeamId, role: 'leader', workspaceRoot: effectiveWorkspaceRoot, workspaceKey: effectiveWorkspaceKey, workspaceAutoLeader: true, leaderSessionId: toSessionId });
          workspaceHookBound.delete(fromSessionId + '\n' + teamId);
          workspaceHookBound.delete(toSessionId + '\n' + teamId);
          workspaceHookBound.delete(toSessionId + '\n' + effectiveTeamId);
          try {
            await bootstrap([{ sessionId: toSessionId, teamId: effectiveTeamId, role: 'leader' }], adapterInstanceId);
            workspaceHookBound.add(toSessionId + '\n' + effectiveTeamId);
            const reboundBinding = { managed: true, teamId: effectiveTeamId, role: 'leader', workspaceRoot: effectiveWorkspaceRoot, workspaceKey: effectiveWorkspaceKey, workspaceAutoLeader: true, leaderSessionId: toSessionId };
            await syncLeaderVisibilityAfterRebound(toSessionId, reboundBinding);
            if (promptAuthorityCache) {
              try {
                const promptAgent = findAgentForSession(toSessionId, undefined, { getAgents: () => liveAgentsService(), ctx }) ?? liveAgentsService()?.get?.(toSessionId) ?? null;
                if (promptAgent) await promptAuthorityCache.refresh(toSessionId, promptAgent, { force: true });
              } catch { /* prompt role cache refresh is best effort */ }
            }
          } catch (error) { warn('session_reset_leader_bootstrap_failed', String(error?.code ?? error?.message ?? error).slice(0, 160)); }
          try {
            if (!sessionTeams && constraintTimerService && typeof constraintTimerService.kick === "function") {
              let activeTimer = false;
              try { activeTimer = constraintTimerService.snapshot?.(teamId)?.active === true; } catch { activeTimer = false; }
              if (activeTimer) {
                let armed = false;
                try {
                  const schedule = await heartbeatScheduleEntries(toSessionId);
                  armed = schedule?.ok === true && heartbeatHasArmedSchedule(schedule.entries, toSessionId);
                } catch { armed = false; }
                if (!armed) {
                  constraintTimerService.kick(teamId, { delayMs: 1500 });
                  warn("team_timer_rearmed_on_rebound", `leader rebound to ${toSessionId.slice(0, 24)} without patrol schedule; timer re-armed`);
                }
              }
            }
          } catch { /* timer re-arm is best effort */ }
        },
        onWarning: (w) => warn('legacy_ui_bff_' + String(w?.code || 'warning'), String(w?.detail ?? '')),
        onTrace: typeof config.onLegacyUiTrace === 'function' ? config.onLegacyUiTrace : (config.legacyUiTraceFile ? (entry) => { try { fs.appendFileSync(path.resolve(config.legacyUiTraceFile), JSON.stringify(entry) + '\n'); } catch {} } : undefined),
      });
      Promise.resolve(legacyUiBff.apply(ctx)).then(() => { legacyUiAttached = true; }).catch((error) => warn('legacy_ui_bff_attach_failed', String(error?.message || error)));
    } catch (error) { warn('legacy_ui_bff_attach_failed', String(error?.message || error)); }
  }
  const resolveNoticeWorkspace = async (sessionId) => {
    if (typeof config.migrationNotice?.resolveWorkspaceRoot === 'function') return config.migrationNotice.resolveWorkspaceRoot(sessionId);
    if (typeof config.resolveNoticeWorkspace === 'function') return config.resolveNoticeWorkspace(sessionId);
    if (typeof config.workspaceRoot === 'string' && config.workspaceRoot) return config.workspaceRoot;
    const roots = config.workspaceRoots;
    if (typeof roots === 'string' && roots) return roots;
    if (Array.isArray(roots) && roots.length === 1) return roots[0];
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const binding = await resolveBinding(sessionId, undefined, { allowCache: true });
    if (binding?.workspaceRoot) return binding.workspaceRoot;
    if (typeof config.resolveWorkspaceRoot === 'function') {
      try { const resolved = await config.resolveWorkspaceRoot(sessionId); if (resolved) return resolved; } catch { /* fall back to session cache */ }
    }
    const cached = readSessionWorkspace(sessionId, { dshHome: config.dshHome, sessionCacheDir: config.sessionCacheDir });
    if (cached) return cached;
    return null;
  };
  if (typeof webServer?.register === 'function' && config.migrationNotice !== false) {
    try {
      migrationNoticePlugin = createMigrationNoticePlugin({
        ctx,
        resolveWorkspaceRoot: resolveNoticeWorkspace,
        listManagedLeaders: async (teamId) => listManagedLeaders(teamId),
        resolveBinding: (leaderSessionId) => resolveBinding(leaderSessionId, undefined, { allowCache: true }),
        promptBridge,
        fsOps: config.migrationNotice?.fsOps,
        allowedHosts: Array.isArray(config.legacyAllowedHosts) ? config.legacyAllowedHosts : [],
        onWarning: (code, detail) => warn(code, detail),
      });
      Promise.resolve(migrationNoticePlugin.apply(ctx)).catch((error) => warn('migration_notice_attach_failed', String(error?.message || error)));
    } catch (error) { warn('migration_notice_attach_failed', String(error?.message || error)); }
  }
  const contextPrune = createContextPruneExecutor({ applyResult: config.contextPrune?.applyResult ?? config.applyToolResult ?? undefined, onWarning: (code, detail) => warn(code, detail) });
  let promptSections = null;
  if (toolScope.enabled) {
    try { await toolScope.syncAll(); } catch { /* per-agent degraded state surfaced on sync */ }
  }
  const teamAutoEnable = config.teamAutoEnable === false ? null : attachTeamAutoEnable(ctx, {
    ...(isObject(config.teamAutoEnable) ? config.teamAutoEnable : {}),
    getAgents: () => liveAgentsService(),
    ...(config.allowedToolPresets ?? config.allowedPromptPresets ? { allowedPresets: config.allowedToolPresets ?? config.allowedPromptPresets } : {}),
    onWarning: (code, detail) => warn(code, detail),
  });
  const promptsEnabled = config.attachPrompts !== false && typeof liveAgentsService()?.list === 'function' && typeof client.authorityStatus === 'function';
  if (promptsEnabled) {
    try {
      const preparePromptAuthority = async (sid, agent, options = {}) => {
        try { const binding = await resolveBinding(sid, undefined, { allowCache: true }); if (binding?.managed === false) return null; } catch { /* authority fetch below reports availability */ }
        return fetchAuthoritySnapshot(sid, agent, options.signal);
      };
      promptAuthorityCache = createPromptAuthorityCache({
        getAuthority: preparePromptAuthority,
        ttlMs: config.promptAuthorityTtlMs,
        now: typeof config.now === 'function' ? config.now : () => Date.now(),
        canUse: isSurfaceAgentLive,
      });
      const promptRoleOf = (agent) => {
        const sid = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;
        const snapshot = typeof sid === 'string' && sid ? promptAuthorityCache.peek(sid, agent) : null;
        return snapshot ? { role: snapshot.role, memberId: snapshot.memberId } : null;
      };
      const attached = attachPromptSections(ctx, {
        agents: agentsService,
        promptsDir: () => promptsDirNow() || undefined,
        presetFilter: config.promptPresetFilter,
        allowedPresets: config.allowedPromptPresets,
        refreshIntervalMs: config.promptRefreshIntervalMs ?? 2000,
        roleOf: promptRoleOf,
        authorityCache: promptAuthorityCache,
        getAuthority: preparePromptAuthority,
        modeLookup: (sid, agent) => promptAuthorityCache.peek(sid, agent),
        modeLookupAuthoritative: true,
        now: typeof config.now === 'function' ? config.now : undefined,
        onWarning: (message) => warn('leader_prompt_warning', message),
      });
      if (attached && typeof attached === 'object') {
        promptSections = attached;
        await attached.whenIdle?.();
      }
    } catch (error) { warn('leader_prompt_warning', 'leader prompt attach failed: ' + (error?.message || error)); }
  }
  let embeddedStopPromise = null;
    const dispose = () => {
    constraintContextDisposed = true;
    pluginDisposed = true;
    leaderSurfaceSyncState.disposed = true;
    leaderSurfaceSyncState.dirty = false;
    try { if (leaderSurfaceSyncState.timer) clearTimeout(leaderSurfaceSyncState.timer); leaderSurfaceSyncState.timer = null; } catch { /* best effort */ }
    try { for (const [sid, agent] of trackedAgents) cleanupSession(sid, agent); } catch { /* best effort */ }
    try { leaderSurface?.clearApplied?.(); } catch { /* best effort */ }
    try { trackedAgents.clear(); } catch { /* best effort */ }
    try { forwarder.clearSessions(); } catch { /* best effort */ }
    try { observationDispatcher.dispose(); } catch { /* best effort */ }
    try {
      sessionTokens.clear();
      inheritedBaselines.clear();
      authoritySnapshots.clear();
      workspaceHookBound.clear();
      firstBoardBindings.clear();
      knownWorkspaceLeaders.clear();
      leaderCacheAt.clear();
      workspaceBindingInFlight.clear();
      nativeTurnReplaying.clear();
      sessionGenerations.clear();
      for (const state of constraintToolRestrictState.values()) { try { state.dispose?.(); } catch { /* best effort */ } }
      constraintToolRestrictState.clear();
      attachSuggestionRecent.clear();
      constraintPromptOverrides.clear();
      constraintDefaultPromptTexts.clear();
      heartbeatPendingByTeam.clear();
      heartbeatScheduleWarnAt.clear();
    } catch { /* best effort */ }
    try { for (const state of constraintContextScheduler.values()) { if (state.timer) clearTimeout(state.timer); state.timer = null; } constraintContextScheduler.clear(); } catch { /* best effort */ }
    try { for (const controllers of constraintContextControllers.values()) for (const controller of controllers) controller.abort(new Error('constraint plugin disposed')); constraintContextControllers.clear(); } catch { /* best effort */ }
    try { constraintHost?.close?.(); } catch { /* best effort */ }
    try { constraintTimerService?.dispose?.(); } catch { /* best effort */ }
    try { memberStatusSync?.dispose?.(); } catch { /* best effort */ }
    try { teamAutoEnable?.dispose?.(); } catch { /* best effort */ }
    try { memberBindingResolver?.dispose?.(); } catch { /* best effort */ }
    try { toolScope.dispose(); } catch { /* best effort */ }
    try { nativeTurnStats.clear(); nativeTurnInitialized.clear(); nativeTurnSeeding.clear(); nativeTurnSeedBuffer.clear(); } catch { /* best effort */ }
    try { agentStartSources.clear(); } catch { /* best effort */ }
    try { nativeTurnSeedInflight.clear(); } catch { /* best effort */ }
    try { if (constraintSupplyTimer) clearInterval(constraintSupplyTimer); constraintSupplyTimer = null; } catch { /* best effort */ }
    try { constraintSupplyRefreshController?.abort(); constraintSupplyRefreshController = null; } catch { /* best effort */ }
    try {
      if (constraintSupplyClients) {
        for (const supply of constraintSupplyClients.values()) supply.invalidate?.();
        constraintSupplyClients.clear();
      }
    } catch { /* best effort */ }
    try { offModelPolicyAgentCreated?.(); } catch { /* best effort */ }
    try { modelPolicyRuntime.dispose(); } catch { /* best effort */ }
    try { promptSections?.dispose?.(); } catch { /* best effort */ }
    try { if (perf.enabled) perf.close(); } catch { /* diagnostics only */ }
    const spoolClosePromise = Promise.resolve().then(() => spool.close()).catch(error => {
      warn('observation_spool_close_failed', `observation spool 关闭落盘失败（${error?.code || error?.message || 'error'}）；已接受条目保留在内存`);
      return undefined;
    });
    pendingDeliveryWorker.stop();
    for (const off of offs.splice(0)) { try { if (typeof off === 'function') off(); } catch { /* best-effort cleanup */ } }
    for (const off of routeDisposers.splice(0)) { try { if (typeof off === 'function') off(); } catch { /* best-effort cleanup */ } }
    if (embeddedRuntime) {
      if (!embeddedStopPromise) embeddedStopPromise = embeddedRuntime.stop('plugin-dispose').catch(error => { warn('embedded_host_stop_failed', String(error?.code || error?.message || error)); });
      return Promise.all([embeddedStopPromise, spoolClosePromise]).then(() => undefined);
    }
    return spoolClosePromise;
  };
  if (typeof ctx?.effect === 'function') {
    try { ctx.effect(() => dispose, 'moss-team:s1b-host'); } catch { /* optional */ }
  }

  return {
    client, forwarder, spool, warnings, stats, sessionTokens, toolDefinitions, leaderRestTools, bootstrap, dispose, perf, leaderSurface, toolScope, promptSections, hostConfig, hostConfigWarnings: hostConfigResolved.warnings ?? [], constraintProjectionTracker, constraintNotifyService, constraintTimerHeartbeat: { diagnostics: heartbeatGateDiagnostics, markConsumed: heartbeatMarkConsumedForSession }, syncLeaderVisibilityAfterRebound, constraintTimerService, constraintPruneService: defaultPruneToolResults, constraintCompactService: defaultCompactContext, constraintMemberReadyToRestService: defaultMemberReadyToRest, constraintSuggestAttachPathsService: defaultSuggestAttachPaths, constraintToolRestrictService: defaultToolRestrict, constraintProjectionProvider: defaultConstraintProjection, observationDispatcher, observationDiagnostics: () => observationDispatcher.diagnostics(), leaderSurfaceSync: leaderSurfaceSyncDiagnostics, workspaceTeam: workspaceTeamService ? { stats: () => workspaceTeamService.stats(), forgetSession: (sessionId) => workspaceTeamService.forgetSession(sessionId), rememberLeader: (info) => workspaceTeamService.rememberLeader(info) } : null, memberStatusSync, get trackedAgentsCount() { return trackedAgents.size; }, get authoritySnapshotCount() { return authoritySnapshots.size; }, get nativeTurnSeedSizes() { return { seeding: nativeTurnSeeding.size, buffers: nativeTurnSeedBuffer.size }; }, constraintContextMaintenance: { schedule: (sessionId, bindingHint = null, delayMs = 0) => scheduleContextMaintenance(sessionId, bindingHint, delayMs), runNow: (sessionId, bindingHint = null) => runContextMaintenanceNow(sessionId, bindingHint), status: (sessionId) => { const state = constraintContextScheduler.get(sessionId); return state ? { running: state.running, attempts: state.attempts, backoffMs: state.backoffMs, generation: state.generation, lastOutcome: state.lastOutcome, lastError: state.lastError, timer: Boolean(state.timer) } : null; } }, contextPrune, modelPolicyRuntime, legacyUiBff, resolveBinding, memberBindingResolver, teamAutoEnable, constraintHost, constraintSupply: constraintSupplyState, get ownerBffAttached() { return ownerBffAttached; }, get legacyUiAttached() { return legacyUiAttached; }, get firstBoard() { return firstBoard; }, get migrationNotice() { return migrationNoticePlugin; },
    promptBridge,
    embeddedHost: embeddedRuntime ? { get status() { return embeddedRuntime.getStatus(); }, stop: (reason = 'explicit') => embeddedRuntime.stop(reason) } : null,
    hostActions,
    pendingDeliveryWorker,
    toolExecutor: executeTool,
    spoolPath,
    HarnessErrorCtor,
  };
}

let defaultState = null;
export function getDefaultHostState() { return defaultState; }
export const name = 'moss-team-s1b-host';
export const inject = ['tools', 'webServer', 'connection', 'connection.authentication'];
export async function apply(ctx, config = {}) {
  const environment = config.environment ?? process.env;
  const embedded = config.embeddedHost ?? (!config.client && !config.baseUrl && !environment.MOSS_TEAM_URL);
  defaultState = await attachHost(ctx, embedded ? { ...config, embeddedHost: embedded === true ? {} : embedded } : config);
}

export const HOST_ATTACHMENTS_UNAVAILABLE_WARNING = 'HOST_ATTACHMENTS_UNAVAILABLE: host attachment projection is incomplete or malformed; rule9 context skipped';
export const validateHostAttachmentsProjection = (attachments) => {
  const fail = (reasonCode) => ({ ok: false, available: false, reasonCode, warning: HOST_ATTACHMENTS_UNAVAILABLE_WARNING, value: null });
  if (!attachments || typeof attachments !== 'object' || Array.isArray(attachments)) return fail('not_object');
  if (attachments.available !== true) return fail('unavailable');
  if (attachments.complete !== true) return fail('incomplete');
  if (!Number.isInteger(attachments.attachedCount) || attachments.attachedCount < 0) return fail('invalid_attached_count');
  if (!Array.isArray(attachments.items)) return fail('invalid_items');
  if (attachments.attachedCount !== attachments.items.length) return fail('attached_count_mismatch');
  const items = [];
  for (const item of attachments.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return fail('invalid_item');
    for (const key of ['attachmentId', 'taskId', 'name', 'mime']) if (typeof item[key] !== 'string' || item[key].length === 0) return fail('invalid_item_' + key);
    if (!Number.isInteger(item.size) || item.size < 0) return fail('invalid_item_size');
    if (!Number.isInteger(item.version) || item.version < 0) return fail('invalid_item_version');
    if (item.status !== 'ready') return fail('invalid_item_status');
    items.push({ attachmentId: item.attachmentId, taskId: item.taskId, name: item.name, mime: item.mime, size: item.size, version: item.version, status: 'ready' });
  }
  return { ok: true, available: true, reasonCode: null, warning: null, value: { attachedCount: attachments.attachedCount, items } };
};
export const attachmentsUnavailableWarningFor = (role, phase) => (role === 'leader' && phase === 'turn/end' ? HOST_ATTACHMENTS_UNAVAILABLE_WARNING : null);

const COOP_ROLE_SCOPES = new Set(['leader', 'developer', 'analyst', 'reviewer', 'user', 'system']);

function coopRoleScopeOf(binding, memberRoleScope = 'developer') {
  if (!binding || typeof binding !== 'object') return null;
  if (COOP_ROLE_SCOPES.has(binding.roleScope)) return binding.roleScope;
  if (binding.role === 'leader' || binding.role === 'reviewer' || binding.role === 'analyst') return binding.role;
  if (binding.role === 'member') return ['developer', 'analyst', 'reviewer'].includes(memberRoleScope) ? memberRoleScope : 'developer';
  return null;
}

function coopFlowStageOf(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  if (typeof value.flow === 'string' || typeof value.stage === 'string') {
    return { flow: typeof value.flow === 'string' ? value.flow : '', stage: typeof value.stage === 'string' ? value.stage : '' };
  }
  for (const key of ['result', 'data', 'value', 'output']) {
    const inner = coopFlowStageOf(value[key], depth + 1);
    if (inner) return inner;
  }
  return null;
}

export function coopDecisionFromToolResult(toolName, binding, result, memberRoleScope = 'developer') {
  if (typeof toolName !== 'string' || !binding || binding.managed !== true || typeof binding.teamId !== 'string' || !binding.teamId) return null;
  if (!toolResultSucceeded(result)) return null;
  const normalized = toolName.trim().toLowerCase().replace(/^dmt_/, '');
  if (!['submit', 'complete', 'accept'].includes(normalized)) return null;
  const actorRole = coopRoleScopeOf(binding, memberRoleScope);
  if (!actorRole) return null;
  if (normalized === 'submit') {
    const flowStage = coopFlowStageOf(result);
    const targetRole = flowStage && flowStage.flow === 'scenario' && flowStage.stage === 'delivery' ? 'user' : 'leader';
    return { eventKind: 'task-submit', actorRole, targetRole };
  }
  return { eventKind: 'task-accept', actorRole, targetRole: actorRole };
}

function toolResultContentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  return '';
}

function toolResultHasBusinessFailure(value, depth = 0) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 3) return false;
  if (value.isError === true || value.ok === false || value.success === false || value.status === 'error' || value.outcome === 'error' || value.error != null) return true;
  if (value.result && typeof value.result === 'object' && !Array.isArray(value.result)) {
    const nested = value.result;
    if (nested.isError === true || nested.ok === false || nested.success === false || nested.status === 'error' || nested.outcome === 'error' || nested.error != null) return true;
  }
  if (value.value && typeof value.value === 'object' && !Array.isArray(value.value) && depth < 2) return toolResultHasBusinessFailure(value.value, depth + 1);
  return false;
}

export function toolResultSucceeded(result) {
  if (result === undefined || result === null) return true;
  if (typeof result !== 'object') return false;
  if (toolResultHasBusinessFailure(result)) return false;
  if (result.value !== undefined && toolResultHasBusinessFailure(result.value)) return false;
  const text = toolResultContentText(result.content).trim();
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && toolResultHasBusinessFailure(parsed, 1)) return false;
    } catch { /* non-JSON tool result text */ }
  }
  return true;
}

function localPathBaseName(value) {
  const cleaned = String(value).replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]+/);
  return parts[parts.length - 1] || cleaned;
}

export function extractLocalPaths(markdown) {
  if (typeof markdown !== 'string' || !markdown) return [];
  const found = [];
  const seen = new Set();
  const push = (raw) => {
    const trimmed = raw.replace(/[.,;:!?)\]}>'"`，。；：！？、）】》]+$/u, '');
    if (trimmed.length < 3 || trimmed.length > 512 || /[\u0000\r\n]/.test(trimmed)) return;
    if (!/\.(png|jpe?g|gif|webp|bmp|svg|tiff?|ico|avif|heic|md|markdown|pdf|docx?|xlsx?|pptx?|csv|rtf|odt|ods|odp|epub)$/i.test(trimmed)) return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    found.push(trimmed);
  };
  for (const match of markdown.matchAll(/(?<![A-Za-z0-9+.-])([A-Za-z]:[\\/][^\s"'`<>|*?，。；：！？、）】》\r\n]+)/g)) push(match[1]);
  for (const match of markdown.matchAll(/(?<![A-Za-z0-9])(\\\\[A-Za-z0-9._$-]+\\[^\s"'`<>|*?，。；：！？、）】》\r\n]+)/g)) push(match[1]);
  for (const match of markdown.matchAll(/(?<![A-Za-z0-9._:/\\-])(\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+)/g)) push(match[1]);
  return found.slice(0, 32);
}

export function unattachedLocalPaths(paths, items) {
  const names = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (item && typeof item.name === 'string' && item.name) names.add(localPathBaseName(item.name).toLowerCase());
  }
  const out = [];
  for (const path of Array.isArray(paths) ? paths : []) {
    if (typeof path !== 'string' || !path) continue;
    if (!names.has(localPathBaseName(path).toLowerCase())) out.push(path);
  }
  return out;
}
