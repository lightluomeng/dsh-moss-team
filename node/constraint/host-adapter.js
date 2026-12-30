import { compileRuleSet, selectRules } from './rule-set.js';
import { randomUUID } from 'node:crypto';
import { createConstraintEngine } from './engine.js';
import { InMemoryReceiptStore, InMemoryThrottleStore, InMemoryRequestCache, InMemorySequenceTracker } from './state.js';
import { createDurableConstraintState } from './durable-state.js';
import { PORTS, PROTOCOL_VERSION, token, protocolError } from './spec.js';
import { PortError } from './ports.js';
import { withConstraintPromptBatch } from './prompt-batch.js';
import { scopeKeys, systemScope } from './scope.js';

export const CONSTRAINT_HOST_DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'enforce',
  promptInjectMode: 'steer',
  teamIds: Object.freeze([]),
});

const bindingAliases = Object.freeze({
  timerSync: 'moss.timer.sync',
  promptInject: 'moss.prompt.inject',
  notify: 'moss.notify.send',
  archiveContext: 'moss.context.archive',
  pruneToolResults: 'moss.context.pruneToolResults',
  compactContext: 'moss.context.compact',
  memberReadyToRest: 'moss.member.readyToRest',
  suggestAttachPaths: 'moss.attach.suggestPaths',
  toolRestrict: 'moss.tool.restrict',
  sync_team_timer: 'moss.timer.sync',
  inject_reminder: 'moss.prompt.inject',
  archive_context: 'moss.context.archive',
  request_archive_context: 'moss.context.archive',
  prune_tool_results: 'moss.context.pruneToolResults',
  compact_context: 'moss.context.compact',
  mark_member_ready_to_rest: 'moss.member.readyToRest',
  suggest_attach_paths: 'moss.attach.suggestPaths',
  toolRestriction: 'moss.tool.restrict',
});

export function createHostPortBindings(handlers = {}) {
  const bindings = new Map();
  for (const [rawKey, rawValue] of Object.entries(handlers)) {
    if (rawValue === undefined || rawValue === null || rawValue === false) continue;
    const type = rawKey.includes('.') ? rawKey : bindingAliases[rawKey];
    if (!type) throw new Error('unknown constraint port binding: ' + rawKey);
    const descriptor = PORTS.get(token(type, 1));
    if (!descriptor) throw new Error('unregistered constraint port: ' + type);
    const execute = typeof rawValue === 'function' ? rawValue : rawValue.execute;
    const version = typeof rawValue === 'object' && Number.isInteger(rawValue.version) ? rawValue.version : 1;
    if (typeof execute !== 'function') throw new Error('constraint port binding requires execute function: ' + type);
    if (version !== 1) throw new Error('unsupported constraint port binding version: ' + type + '@' + version);
    bindings.set(type, { type, version, descriptor, execute });
  }
  return bindings;
}

class HostPortRuntime {
  constructor(bindings) {
    this.bindings = bindings;
  }

  capabilityList() {
    return [...this.bindings.values()].map((item) => ({ type: item.type, version: item.version }));
  }

  async execute(type, version, params, context) {
    const binding = this.bindings.get(type);
    if (!binding || binding.version !== version) throw new PortError('PORT_UNSUPPORTED_ACTION', 'host port not bound: ' + type + '@' + version);
    let result;
    try {
      result = await binding.execute({ type, version, params, request: context.request, action: context.action, idempotencyKey: context.idempotencyKey, receiptId: context.receiptId, nowMs: context.nowMs, attempt: context.attempt, timeoutMs: context.timeoutMs, deadlineMs: context.deadlineMs, signal: context.signal });
    } catch (error) {
      if (error instanceof PortError) throw error;
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : 'PORT_FAILED';
      throw new PortError(code, String(error?.message ?? error).slice(0, 300), { retryable: Boolean(error?.retryable), status: code === 'HOST_TIMEOUT' ? 'timeout' : 'failed' });
    }
    if (!result || typeof result !== 'object') throw new PortError('PORT_FAILED', 'host port returned invalid result');
    if (result.status === 'unsupported') return { status: 'unsupported' };
    if (result.status !== 'applied' && result.status !== 'noop') throw new PortError('PORT_FAILED', 'host port returned invalid status: ' + String(result.status));
    return { status: result.status, result: result.result && typeof result.result === 'object' ? result.result : {} };
  }
}

function normalizeBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function normalizeTeamIds(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item) => typeof item === 'string' && item.length > 0 && item.length <= 128))];
}

function roleScopeOf(binding, fallback) {
  if (binding && ['leader', 'developer', 'analyst', 'reviewer'].includes(binding.roleScope)) return binding.roleScope;
  if (binding?.role === 'leader') return 'leader';
  if (binding?.role === 'reviewer') return 'reviewer';
  if (binding?.role === 'analyst') return 'analyst';
  return fallback;
}

function identityKindOf(roleScope) {
  if (roleScope === 'leader') return 'leader';
  return 'member';
}

function sanitizedStats(result) {
  if (!result || typeof result !== 'object') return null;
  return {
    outcome: result.outcome,
    source: result.source,
    replayed: result.replayed,
    matched: Array.isArray(result.matched) ? [...result.matched] : [],
    skipped: Array.isArray(result.skipped) ? result.skipped.slice(0, 16).map((item) => ({ ruleId: item.ruleId, reason: item.reason })) : [],
    actions: Array.isArray(result.actions) ? result.actions.slice(0, 16).map((item) => ({ ruleId: item.ruleId, actionId: item.actionId, type: item.type, status: item.status, reasonCode: item.reasonCode })) : [],
    warnings: Array.isArray(result.warnings) ? result.warnings.slice(0, 16).map((item) => item.code) : [],
    evaluatedCount: result.trace?.evaluatedCount ?? 0,
    selectedRuleIds: Array.isArray(result.trace?.selectedRuleIds) ? [...result.trace.selectedRuleIds] : [],
  };
}

export class ConstraintHostDispatcher {
  constructor(options = {}) {
    if (!options.ruleSet) throw new Error('constraint host ruleSet required');
    this.compiledRuleSet = compileRuleSet(options.ruleSet, {
      ruleSetSchema: options.ruleSetSchema,
      configSchema: options.configSchema,
      triggerRegistry: options.triggerRegistry,
      portRegistry: options.portRegistry,
      config: options.config,
    });
    const config = options.constraints ?? options.config ?? {};
    this.mode = config.mode === 'enforce' ? 'enforce' : 'shadow';
    this.teamIds = new Set(normalizeTeamIds(config.teamIds));
    this.memberRoleScope = ['developer', 'analyst', 'reviewer'].includes(config.memberRoleScope) ? config.memberRoleScope : 'developer';
    this.authorityProvider = typeof options.authorityProvider === 'function' ? options.authorityProvider
      : (typeof config.authorityProvider === 'function' ? config.authorityProvider : null);
    this.projectionProvider = typeof options.projectionProvider === 'function' ? options.projectionProvider
      : (typeof config.projectionProvider === 'function' ? config.projectionProvider : null);
    const rawBindings = options.portBindings ?? config.portBindings ?? {};
    this.portBindings = rawBindings instanceof Map ? rawBindings : createHostPortBindings(rawBindings);
    this.portRuntime = new HostPortRuntime(this.portBindings);
    this.now = typeof options.now === 'function' ? options.now : (typeof config.now === 'function' ? config.now : () => Date.now());
    this.onWarning = typeof options.onWarning === 'function' ? options.onWarning : () => {};
    this.onDiagnostics = typeof options.onDiagnostics === 'function' ? options.onDiagnostics : null;
    this.instanceId = typeof options.instanceId === 'string' && options.instanceId ? options.instanceId : 'constraint-host';
    this.requestNamespace = `${this.instanceId.slice(0, 80)}-${randomUUID().replace(/-/g, '')}`;
    this.requestCounter = 0;
    this.sequence = new Map();
    this.turnState = new Map();
    this.stats = {
      enabled: true,
      mode: this.mode,
      preExecuteEvaluated: 0,
      preExecuteShadowDenies: 0,
      preExecuteDenies: 0,
      preExecuteErrors: 0,
      observations: 0,
      observationErrors: 0,
      actionsApplied: 0,
      actionsReplayed: 0,
      actionsFailed: 0,
      actionsSkipped: 0,
      capabilityMissing: 0,
    };
    this.durableState = options.durableState ?? null;
    this.ownsDurableState = false;
    if (this.durableState) {
      this.receiptStore = this.durableState.receiptStore;
      this.throttleStore = this.durableState.throttleStore;
      this.requestCache = this.durableState.requestCache;
      this.sequenceTracker = this.durableState.sequenceTracker;
    } else {
      this.receiptStore = options.receiptStore ?? new InMemoryReceiptStore();
      this.throttleStore = options.throttleStore ?? new InMemoryThrottleStore();
      this.requestCache = options.requestCache ?? new InMemoryRequestCache();
      this.sequenceTracker = options.sequenceTracker ?? new InMemorySequenceTracker();
    }
    this.engine = createConstraintEngine({
      compiledRuleSet: this.compiledRuleSet,
      portRegistry: options.portRegistry,
      triggerRegistry: options.triggerRegistry,
      portHost: this.portRuntime,
      receiptStore: this.receiptStore,
      throttleStore: this.throttleStore,
      requestCache: this.requestCache,
      sequenceTracker: this.sequenceTracker,
      ...(this.durableState ? { durableState: this.durableState } : {}),
      sleep: options.sleep ?? (async () => {}),
      now: this.now,
      idGenerator: options.idGenerator ?? ((prefix) => this.requestNamespace + '-' + prefix + '-' + String(++this.requestCounter).padStart(6, '0')),
    });
  }

  replaceCompiledRuleSet(next) {
    if (!next || typeof next !== 'object') return false;
    const current = this.compiledRuleSet;
    if (current && current.ruleSetRevision === next.ruleSetRevision && current.sourceHash === next.sourceHash && (current.configRevision ?? null) === (next.configRevision ?? null)) return false;
    this.compiledRuleSet = next;
    if (this.engine && typeof this.engine.replaceRuleSet === 'function') this.engine.replaceRuleSet(next);
    return true;
  }

  appliesTo(binding) {
    if (!binding || binding.managed !== true || typeof binding.teamId !== 'string' || !binding.teamId) return false;
    return this.teamIds.size === 0 || this.teamIds.has(binding.teamId);
  }

  noteTurnStart(sessionId) {
    const prior = this.turnState.get(sessionId);
    this.turnState.set(sessionId, { turnId: prior ? prior.turnId + 1 : 1, turnRevision: 1 });
  }

  scopeOf({ sessionId, binding, trigger, teamId = undefined }) {
    if (trigger === 'timer/tick') return systemScope(teamId);
    const roleScope = roleScopeOf(binding, this.memberRoleScope);
    const rootSessionId = typeof binding.rootSessionId === 'string' && binding.rootSessionId ? binding.rootSessionId : sessionId;
    const parentSessionId = typeof binding.parentSessionId === 'string' && binding.parentSessionId ? binding.parentSessionId : null;
    const agentId = typeof binding.agentId === 'string' && binding.agentId ? binding.agentId : sessionId;
    const memberId = typeof binding.memberId === 'string' && binding.memberId ? binding.memberId : sessionId;
    const turn = this.turnState.get(sessionId) ?? { turnId: 1, turnRevision: 1 };
    return { teamId: binding.teamId, roleScope, rootSessionId, parentSessionId, sessionId, agentId, memberId, turnId: turn.turnId, turnRevision: turn.turnRevision };
  }

  async resolveAuthority({ sessionId, binding, trigger, scope, exec, signal }) {
    if (!this.authorityProvider) throw protocolError('AUTHORITY_INVALID', 'constraint authority provider unavailable');
    let raw;
    try {
      raw = await this.authorityProvider({ sessionId, binding, trigger, scope, exec, signal, teamId: scope.teamId });
    } catch (error) {
      if (error?.code === 'AUTHORITY_STALE' || error?.code === 'AUTHORITY_INVALID') throw error;
      throw protocolError('AUTHORITY_INVALID', 'constraint authority provider failed: ' + String(error?.message ?? error).slice(0, 200));
    }
    if (!raw || raw.valid === false) throw protocolError('AUTHORITY_INVALID', 'constraint authority snapshot unavailable');
    const source = raw.authority && typeof raw.authority === 'object' ? raw.authority : raw;
    if (!Number.isInteger(source.authoritySeq) || source.authoritySeq < 0) throw protocolError('AUTHORITY_INVALID', 'authoritySeq missing or invalid');
    if (!Number.isInteger(source.leaderEpoch) || source.leaderEpoch < 0) throw protocolError('AUTHORITY_INVALID', 'leaderEpoch missing or invalid');
    if (!['normal', 'commander', 'hero'].includes(source.leaderMode)) throw protocolError('AUTHORITY_INVALID', 'leaderMode missing or invalid');
    if (typeof source.policyRevision !== 'string' || !source.policyRevision) throw protocolError('AUTHORITY_INVALID', 'policyRevision missing');
    const ruleSetRevision = typeof source.ruleSetRevision === 'string' && source.ruleSetRevision ? source.ruleSetRevision : this.compiledRuleSet.ruleSetRevision;
    const ruleSetSourceHash = typeof source.ruleSetSourceHash === 'string' && source.ruleSetSourceHash ? source.ruleSetSourceHash : this.compiledRuleSet.sourceHash;
    const configRevision = Number.isInteger(source.configRevision) && source.configRevision >= 0 ? source.configRevision : (this.compiledRuleSet.configRevision ?? 0);
    return { valid: true, authoritySeq: source.authoritySeq, leaderEpoch: source.leaderEpoch, leaderMode: source.leaderMode, ruleSetRevision, ruleSetSourceHash, policyRevision: source.policyRevision, configRevision };
  }

  async resolveProjection(context) {
    if (!this.projectionProvider) return {};
    const result = await this.projectionProvider(context);
    if (result === undefined || result === null) return {};
    if (typeof result !== 'object' || Array.isArray(result)) throw new Error('constraint projection provider returned invalid projection');
    return result;
  }

  nextSeq(scope) {
    const outerKey = scopeKeys(scope).outerKey;
    const persisted = Number.isInteger(this.sequenceTracker?.current?.(outerKey)) ? this.sequenceTracker.current(outerKey) : 0;
    const next = Math.max(this.sequence.get(outerKey) ?? 0, persisted) + 1;
    this.sequence.set(outerKey, next);
    return next;
  }

  buildRequest({ trigger, requestId, eventId, scope, binding, authority, projection, payload = {}, toolCall = undefined, dryRun = false }) {
    const counter = ++this.requestCounter;
    const request = {
      protocolVersion: PROTOCOL_VERSION,
      engine: 'moss-team/constraint-engine',
      requestId: requestId ?? this.requestNamespace + '-req-' + String(counter).padStart(6, '0'),
      eventId: eventId ?? this.requestNamespace + '-evt-' + String(counter).padStart(6, '0'),
      trigger,
      occurredAtMs: this.now(),
      seq: this.nextSeq(scope),
      scope,
      identity: {
        kind: trigger === 'timer/tick' ? 'timer' : identityKindOf(scope.roleScope),
        roleScope: scope.roleScope,
        sessionId: scope.sessionId,
        agentId: scope.agentId,
        memberId: scope.memberId,
        leaderEpoch: authority.leaderEpoch,
      },
      authority,
      capabilities: {
        engineProtocolVersion: PROTOCOL_VERSION,
        host: 'dsh-adapter',
        supports: this.portRuntime.capabilityList(),
      },
      payload,
      projection,
      ...(toolCall ? { toolCall } : {}),
      ...(dryRun ? { options: { dryRun: true, traceDetail: 'summary' } } : { options: { traceDetail: 'summary' } }),
    };
    return request;
  }

  recordResult(result, trigger) {
    if (!result) return;
    if (trigger === 'tools/pre-execute') {
      this.stats.preExecuteEvaluated += 1;
      if (result.outcome === 'deny') {
        if (this.mode === 'shadow') this.stats.preExecuteShadowDenies += 1;
        else this.stats.preExecuteDenies += 1;
      }
      if (result.outcome === 'error') this.stats.preExecuteErrors += 1;
    } else {
      this.stats.observations += 1;
      if (result.outcome === 'error') this.stats.observationErrors += 1;
    }
    for (const action of result.actions ?? []) {
      if (action.status === 'applied' || action.status === 'noop') this.stats.actionsApplied += 1;
      else if (action.status === 'replayed') this.stats.actionsReplayed += 1;
      else if (action.status === 'failed' || action.status === 'timeout' || action.status === 'unsupported') this.stats.actionsFailed += 1;
      else if (action.status === 'skipped') this.stats.actionsSkipped += 1;
    }
    for (const warning of result.warnings ?? []) {
      if (warning.code === 'CAPABILITY_UNAVAILABLE' || warning.code === 'ACTION_UNKNOWN' || warning.code === 'ACTION_VERSION_UNSUPPORTED') this.stats.capabilityMissing += 1;
    }
    const diagnostic = { trigger, mode: this.mode, ...sanitizedStats(result) };
    try { this.onDiagnostics?.(diagnostic); } catch {}
  }

  async evaluateTrigger({ trigger, sessionId = null, binding = null, exec = undefined, payload = {}, projection = undefined, toolCall = undefined, teamId = undefined, requestId = undefined, eventId = undefined, signal = undefined }) {
    if (trigger === 'turn/start' && sessionId) this.noteTurnStart(sessionId);
    const scope = this.scopeOf({ sessionId, binding, trigger, teamId });
    const identityBinding = trigger === 'timer/tick' ? { ...(binding ?? {}), managed: true, teamId: scope.teamId, roleScope: 'system' } : binding;
    let resolvedProjection;
    try {
      resolvedProjection = projection !== undefined ? projection : await this.resolveProjection({ trigger, sessionId, binding: identityBinding, scope, exec, payload });
    } catch (error) {
      throw protocolError('RULE_EVALUATION_ERROR', 'constraint projection unavailable: ' + String(error?.message ?? error).slice(0, 200));
    }
    const authority = await this.resolveAuthority({ sessionId, binding: identityBinding, trigger, scope, exec, signal });
    const request = this.buildRequest({ trigger, requestId, eventId, scope, binding: identityBinding, authority, projection: resolvedProjection, payload, toolCall, dryRun: this.mode === 'shadow' });
    const result = await withConstraintPromptBatch(() => this.engine.evaluate(request, { authoritySnapshot: authority, signal }));
    this.recordResult(result, trigger);
    return result;
  }

  async preExecute({ sessionId, binding, toolCall, exec = undefined, signal = undefined }) {
    if (!this.appliesTo(binding)) return { kind: 'skipped', reason: 'disabled' };
    try {
      const result = await this.evaluateTrigger({ trigger: 'tools/pre-execute', sessionId, binding, exec, toolCall, signal });
      if (this.mode === 'shadow') return { kind: 'shadow', outcome: result.outcome, wouldDeny: result.outcome === 'deny', result };
      if (result.outcome === 'error') return { kind: 'error', error: result.error, result };
      if (result.outcome === 'deny') {
        const matchedRule = result.trace.rules.find((item) => item.status === 'matched' && item.disposition === 'deny');
        const reasonCode = matchedRule?.reasonCode ?? 'constraint_denied';
        return { kind: 'deny', outcome: 'deny', reason: reasonCode, messageCode: matchedRule?.reasonCode ?? reasonCode, info: { name: 'MOSS_TEAM_POLICY', code: reasonCode }, result };
      }
      return { kind: 'continue', outcome: result.outcome, result };
    } catch (error) {
      if (this.mode === 'shadow') {
        this.stats.preExecuteErrors += 1;
        this.onWarning('constraint_shadow_error', String(error?.code || error?.message || error).slice(0, 160));
        return { kind: 'shadow_error', error };
      }
      throw error;
    }
  }

  async observe({ trigger, sessionId, binding, exec = undefined, payload = {}, projection = undefined, toolCall = undefined, signal = undefined }) {
    if (!this.appliesTo(binding)) return { kind: 'skipped', reason: 'disabled' };
    try {
      const result = await this.evaluateTrigger({ trigger, sessionId, binding, exec, payload, projection, toolCall, signal });
      return { kind: this.mode === 'shadow' ? 'shadow' : 'evaluated', result };
    } catch (error) {
      this.stats.observationErrors += 1;
      this.onWarning('constraint_observation_error', String(error?.code || error?.message || error).slice(0, 160));
      return { kind: 'error', error };
    }
  }

  async timerTick({ teamId, payload = {}, projection = undefined, requestId = undefined, eventId = undefined, signal = undefined }) {
    if (!this.appliesTo({ managed: true, teamId })) return { kind: 'skipped', reason: 'disabled' };
    try {
      const result = await this.evaluateTrigger({ trigger: 'timer/tick', teamId, payload, projection, requestId, eventId, signal });
      return { kind: this.mode === 'shadow' ? 'shadow' : 'evaluated', result };
    } catch (error) {
      this.stats.observationErrors += 1;
      this.onWarning('constraint_timer_error', String(error?.code || error?.message || error).slice(0, 160));
      return { kind: 'error', error };
    }
  }

  diagnostics() {
    return { ...this.stats, ruleSetRevision: this.compiledRuleSet.ruleSetRevision, sourceHash: this.compiledRuleSet.sourceHash, rules: this.compiledRuleSet.rules.length, boundPorts: this.portRuntime.capabilityList() };
  }

  close() {
    try { if (this.durableState) this.durableState.close(); } catch { /* close is best effort */ }
  }
}

export function createConstraintHostDispatcher(options = {}) {
  return new ConstraintHostDispatcher(options);
}

export function resolveConstraintHostConfig(resolvedConfig, overrideConfig) {
  const base = resolvedConfig && typeof resolvedConfig === 'object' ? resolvedConfig : {};
  const override = overrideConfig && typeof overrideConfig === 'object' && !Array.isArray(overrideConfig) ? overrideConfig : {};
  const merged = { ...CONSTRAINT_HOST_DEFAULTS, ...base, ...override, teamIds: normalizeTeamIds(override.teamIds !== undefined ? override.teamIds : base.teamIds) };
  merged.enabled = normalizeBoolean(merged.enabled, true);
  merged.mode = merged.mode === 'shadow' ? 'shadow' : 'enforce';
  merged.teamIds = Object.freeze(merged.teamIds);
  return merged;
}
