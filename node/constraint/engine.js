import { validateSchema, canonicalJson } from './schema-validator.js';
import { PROTOCOL_VERSION, SCHEMAS, TRIGGERS, PORTS, protocolError, token } from './spec.js';
import { compileRuleSet, selectRules, ruleAppliesToScope } from './rule-set.js';
import { scopeKeys, validateScopeAndIdentity } from './scope.js';
import { evaluateCondition } from './conditions.js';
import { FakePortHost, PortError } from './ports.js';
import { InMemoryReceiptStore, InMemoryThrottleStore, InMemoryRequestCache, InMemorySequenceTracker, requestFingerprint } from './state.js';
import { resolveParams, resolveKeyTemplate, ResolutionError } from './values.js';
import { createDurableConstraintState } from './durable-state.js';
import { createHash } from 'node:crypto';

const outcomeRank = { continue: 1, warn: 2, prompt: 3, deny: 4 };
const DURABLE_PATH_KEYS = new Set(['paths', 'unattachedpaths', 'localpaths', 'filepaths', 'attachedpaths']);
const looksLikeRawLocalPath = (value) => /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value) || /^\/(?:Users|home|tmp|var|private|etc|opt|root|mnt|Volumes)\//i.test(value) || value.includes('\\');
export function sanitizeDurableValue(value, depth = 0) {
  if (depth > 12) return '[truncated]';
  if (typeof value === 'string') return value.length > 1024 ? '[redacted]' : (looksLikeRawLocalPath(value) ? '[redacted]' : value);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 256).map((item) => sanitizeDurableValue(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (DURABLE_PATH_KEYS.has(normalized) || /(?:paths?|filename|filepath|directory)$/.test(normalized)) continue;
    out[key] = sanitizeDurableValue(item, depth + 1);
  }
  return out;
}
const MAX_WARNINGS = 256;
const MAX_SKIPPED = 1000;
const MAX_ACTIONS = 256;
const NON_CACHEABLE_ERRORS = new Set(['IDEMPOTENCY_IN_FLIGHT', 'THROTTLE_IN_FLIGHT', 'EXTERNAL_ABORT', 'IDEMPOTENCY_OUTCOME_UNKNOWN', 'CONSTRAINT_STATE_UNAVAILABLE', 'CONSTRAINT_STATE_CLOSED', 'CONSTRAINT_STATE_LOCKED', 'DURABLE_SENSITIVE_CONTENT_REJECTED']);

function mustFailClosed(error) {
  return Boolean(error?.code && (/^(CONSTRAINT_STATE_|DURABLE_)/.test(error.code) || ['IDEMPOTENCY_OUTCOME_UNKNOWN', 'IDEMPOTENCY_IN_FLIGHT', 'THROTTLE_IN_FLIGHT'].includes(error.code)));
}

function stripUndefined(value) {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) result[key] = stripUndefined(item);
    }
    return result;
  }
  return value;
}

function errorDetails(details) {
  if (!details?.errors) return details && typeof details === 'object' && !Array.isArray(details) ? details : {};
  return { errors: details.errors.slice(0, 12) };
}

function messageText(message) {
  return String(message ?? 'constraint error').slice(0, 300);
}

export class ConstraintEngine {
  constructor(options = {}) {
    this.requestSchema = options.requestSchema ?? SCHEMAS.request;
    this.resultSchema = options.resultSchema ?? SCHEMAS.result;
    this.ruleSetSchema = options.ruleSetSchema ?? SCHEMAS.ruleSet;
    this.configSchema = options.configSchema ?? SCHEMAS.config;
    this.triggerRegistry = options.triggerRegistry ?? { triggers: [...TRIGGERS.values()] };
    this.portRegistry = options.portRegistry ?? { ports: [...PORTS.values()] };
    this.triggers = new Map(this.triggerRegistry.triggers.map((item) => [item.id, item]));
    this.ports = new Map(this.portRegistry.ports.map((item) => [item.type + '@' + item.version, item]));
    this.ruleSet = options.compiledRuleSet ?? compileRuleSet(options.ruleSet, {
      ruleSetSchema: this.ruleSetSchema,
      configSchema: this.configSchema,
      triggerRegistry: this.triggerRegistry,
      portRegistry: this.portRegistry,
      config: options.config,
      expectedConfigRevision: options.expectedConfigRevision,
    });
    this.authoritySnapshot = options.authoritySnapshot ?? null;
    this.clock = typeof options.now === 'function' ? options.now : () => options.nowMs ?? 0;
    this.idSequence = 0;
    this.idGenerator = options.idGenerator ?? ((prefix = 'id') => prefix + '-' + String(++this.idSequence).padStart(5, '0'));
    this.portHost = options.portHost ?? new FakePortHost({ faults: options.faults, now: () => this.clock() });
    this.durableState = options.durableState ?? null;
    if (!this.durableState && options.durable) this.durableState = createDurableConstraintState(options.durable === true ? (options.durableOptions ?? {}) : options.durable);
    if (this.durableState) {
      for (const name of ['receiptStore', 'throttleStore', 'requestCache', 'sequenceTracker']) {
        if (options[name] && options[name] !== this.durableState[name]) throw protocolError('CONSTRAINT_DURABLE_CONFIG_CONFLICT', 'durable constraint state cannot be mixed with explicit ' + name);
      }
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
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.traceDetailDefault = options.traceDetail ?? 'full';
    this.scopeLocks = new Map();
  }

  replaceRuleSet(next) {
    if (!next || typeof next !== 'object') return false;
    this.ruleSet = next;
    return true;
  }

  nextId(prefix) {
    return this.idGenerator(prefix);
  }

  async withScopeLock(key, fn) {
    const previous = this.scopeLocks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const queued = previous.catch(() => {}).then(() => gate);
    this.scopeLocks.set(key, queued);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.scopeLocks.get(key) === queued) this.scopeLocks.delete(key);
    }
  }

  rootsFor(request, rule, action = undefined) {
    return {
      request,
      scope: request.scope,
      identity: request.identity,
      authority: request.authority,
      toolCall: request.toolCall,
      payload: request.payload,
      projection: request.projection,
      rule,
      ...(action ? { action } : {}),
    };
  }

  baseErrorResult({ code, message, details, retryable = false, source = 'fail-closed', request, outerKey }) {
    return {
      protocolVersion: PROTOCOL_VERSION,
      requestId: typeof request?.requestId === 'string' && request.requestId.length ? request.requestId.slice(0, 128) : 'invalid',
      outcome: 'error',
      source,
      replayed: false,
      matched: [],
      skipped: [],
      actions: [],
      warnings: [],
      error: { code, message: messageText(message), retryable: Boolean(retryable), source: source === 'fail-closed' ? 'fail-closed' : 'engine', details: errorDetails(details) },
      trace: {
        trigger: typeof request?.trigger === 'string' && request.trigger.length >= 3 ? request.trigger.slice(0, 96) : 'invalid',
        scopeKey: outerKey ?? 'invalid',
        ruleSetRevision: null,
        ruleSetSourceHash: null,
        configRevision: null,
        authoritySeq: null,
        leaderEpoch: null,
        evaluatedCount: 0,
        selectedRuleIds: [],
        rules: [],
        decision: 'rejected',
      },
    };
  }

  finalizeResult(result) {
    const stripped = stripUndefined(result);
    const check = validateSchema(this.resultSchema, stripped);
    if (!check.valid) {
      const first = check.errors[0];
      throw new Error('constraint result schema violation at ' + (first.pointer || '/') + ': ' + first.message);
    }
    return stripped;
  }

  traceBase(request, outerKey, decision) {
    return {
      trigger: request.trigger,
      scopeKey: outerKey,
      ruleSetRevision: request.authority.ruleSetRevision,
      ruleSetSourceHash: request.authority.ruleSetSourceHash,
      configRevision: request.authority.configRevision,
      authoritySeq: request.authority.authoritySeq,
      leaderEpoch: request.authority.leaderEpoch,
      evaluatedCount: 0,
      selectedRuleIds: [],
      rules: [],
      decision,
    };
  }

  validateAuthority(request, snapshotOverride = undefined) {
    const authority = request.authority;
    if (authority.valid !== true) throw protocolError('AUTHORITY_INVALID', 'authority snapshot is not valid');
    const trusted = snapshotOverride !== undefined ? snapshotOverride : this.authoritySnapshot;
    if (!trusted || typeof trusted !== 'object' || Array.isArray(trusted)) throw protocolError('AUTHORITY_INVALID', 'trusted authority snapshot required');
    if (trusted.valid !== true) throw protocolError('AUTHORITY_INVALID', 'trusted authority snapshot is not valid');
    if (!Number.isInteger(trusted.authoritySeq) || trusted.authoritySeq < 0) throw protocolError('AUTHORITY_INVALID', 'trusted authoritySeq missing or invalid');
    if (!Number.isInteger(trusted.leaderEpoch) || trusted.leaderEpoch < 0) throw protocolError('AUTHORITY_INVALID', 'trusted leaderEpoch missing or invalid');
    if (!['normal', 'commander', 'hero'].includes(trusted.leaderMode)) throw protocolError('AUTHORITY_INVALID', 'trusted leaderMode missing or invalid');
    if (typeof trusted.ruleSetRevision !== 'string' || !trusted.ruleSetRevision || typeof trusted.ruleSetSourceHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(trusted.ruleSetSourceHash)) throw protocolError('AUTHORITY_INVALID', 'trusted ruleset revision or sourceHash missing or invalid');
    if (typeof trusted.policyRevision !== 'string' || !trusted.policyRevision) throw protocolError('AUTHORITY_INVALID', 'trusted policyRevision missing or invalid');
    if (!Number.isInteger(trusted.configRevision) || trusted.configRevision < 0) throw protocolError('AUTHORITY_INVALID', 'trusted configRevision missing or invalid');
    for (const field of ['authoritySeq', 'leaderEpoch', 'leaderMode', 'ruleSetRevision', 'ruleSetSourceHash', 'policyRevision', 'configRevision']) {
      if (trusted[field] !== authority[field]) {
        const code = field === 'ruleSetSourceHash' ? 'RULE_SET_HASH_MISMATCH' : 'AUTHORITY_STALE';
        throw protocolError(code, 'authority field mismatch: ' + field, { field });
      }
    }
    if (authority.ruleSetRevision !== this.ruleSet.ruleSetRevision) throw protocolError('AUTHORITY_STALE', 'ruleSetRevision differs from loaded rule set', { loaded: this.ruleSet.ruleSetRevision, request: authority.ruleSetRevision });
    if (authority.ruleSetSourceHash !== this.ruleSet.sourceHash) throw protocolError('RULE_SET_HASH_MISMATCH', 'ruleSetSourceHash differs from loaded rule set sourceHash', { expected: this.ruleSet.sourceHash });
    if (this.ruleSet.configRevision !== null && authority.configRevision !== this.ruleSet.configRevision) throw protocolError('AUTHORITY_STALE', 'configRevision differs from loaded config', { loaded: this.ruleSet.configRevision, request: authority.configRevision });
  }

  async evaluate(rawRequest, evaluateOptions = {}) {
    const request = rawRequest && typeof rawRequest === 'object' ? rawRequest : {};
    let outerKey = null;
    let fingerprint = null;
    const externalSignal = evaluateOptions.signal;
    try {
      if (externalSignal?.aborted) throw protocolError('EXTERNAL_ABORT', 'constraint evaluation aborted before start', { stage: 'entry' }, false);
      if (rawRequest && typeof rawRequest === 'object' && Object.prototype.hasOwnProperty.call(rawRequest, 'protocolVersion') && rawRequest.protocolVersion !== PROTOCOL_VERSION) {
        throw protocolError('UNSUPPORTED_PROTOCOL_VERSION', 'unsupported protocolVersion');
      }
      if (rawRequest?.capabilities && typeof rawRequest.capabilities === 'object' && Object.prototype.hasOwnProperty.call(rawRequest.capabilities, 'engineProtocolVersion') && rawRequest.capabilities.engineProtocolVersion !== PROTOCOL_VERSION) {
        throw protocolError('UNSUPPORTED_PROTOCOL_VERSION', 'unsupported capabilities.engineProtocolVersion');
      }
      const structural = validateSchema(this.requestSchema, rawRequest);
      if (!structural.valid) throw protocolError('INVALID_REQUEST', 'request schema validation failed', { errors: structural.errors });
      if (!this.triggers.has(request.trigger)) throw protocolError('UNSUPPORTED_TRIGGER', 'unregistered trigger ' + request.trigger);
      validateScopeAndIdentity(request);
      const keys = scopeKeys(request.scope);
      outerKey = keys.outerKey;
      fingerprint = requestFingerprint(request);
      return await this.withScopeLock(outerKey, async () => {
        if (externalSignal?.aborted) throw protocolError('EXTERNAL_ABORT', 'constraint evaluation aborted while waiting', { stage: 'locked' }, false);
        const cached = this.requestCache.get(outerKey, request.requestId, fingerprint);
        if (cached) {
          cached.replayed = true;
          cached.source = 'cache-replay';
          cached.trace.decision = 'replayed';
          return this.finalizeResult(cached);
        }
        this.sequenceTracker.check(outerKey, request.seq, request.eventId);
        this.validateAuthority(request, evaluateOptions.authoritySnapshot);
        const result = await this.evaluateValid(request, keys, { signal: externalSignal });
        if (typeof this.requestCache.commitEvaluation === 'function') {
          this.requestCache.commitEvaluation({ outerKey, requestId: request.requestId, fingerprint, result, seq: request.seq, eventId: request.eventId });
        } else {
          this.sequenceTracker.commit(outerKey, request.seq, request.eventId);
          this.requestCache.set(outerKey, request.requestId, fingerprint, result);
        }
        return this.finalizeResult(result);
      });
    } catch (error) {
      const code = error.code && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : 'RULE_EVALUATION_ERROR';
      const source = error.source === 'engine' ? 'engine' : 'fail-closed';
      const retryable = Boolean(error.retryable);
      const partial = error.partial ?? null;
      const errorResult = this.finalizeResult((() => {
        const base = this.baseErrorResult({ code, message: error.message, details: partial ? { ...(error.details ?? {}), partial } : error.details, retryable, source, request, outerKey });
        if (partial) {
          if (Array.isArray(partial.matched)) base.matched = partial.matched;
          if (Array.isArray(partial.skipped)) base.skipped = partial.skipped;
          if (Array.isArray(partial.actions)) base.actions = partial.actions;
          if (Array.isArray(partial.warnings)) base.warnings = partial.warnings;
          if (partial.trace && typeof partial.trace === 'object') base.trace = partial.trace;
        }
        return base;
      })());
      if (!NON_CACHEABLE_ERRORS.has(code) && !mustFailClosed(error) && outerKey && fingerprint && typeof request.requestId === 'string' && request.requestId.length >= 1 && request.requestId.length <= 128) {
        try { this.requestCache.set(outerKey, request.requestId, fingerprint, errorResult); } catch {}
      }
      return errorResult;
    }
  }

  resolveThrottleKeys(rule, request) {
    const roots = this.rootsFor(request, rule);
    return {
      cooldownKey: rule.cooldown ? resolveKeyTemplate(rule.cooldown.key, roots) : undefined,
      dedupeKey: rule.dedupe ? resolveKeyTemplate(rule.dedupe.key, roots) : undefined,
    };
  }

  actionAvailability(action, capabilitySet) {
    const descriptor = this.ports.get(token(action.type, action.version));
    if (!descriptor) {
      const code = action._unavailableCode ?? ([...this.ports.values()].some((item) => item.type === action.type) ? 'ACTION_VERSION_UNSUPPORTED' : 'ACTION_UNKNOWN');
      return { descriptor: null, code };
    }
    return { descriptor, code: capabilitySet.has(token(action.type, action.version)) ? null : 'CAPABILITY_UNAVAILABLE' };
  }

  async evaluateValid(request, keys, evaluationOptions = {}) {
    const { outerKey } = keys;
    const externalSignal = evaluationOptions.signal;
    const progressState = { trace: null, currentRecords: null, flushedActions: [], pendingActions: [], pendingWarnings: [] };
    const buildPartial = () => {
      const actions = [...progressState.flushedActions, ...(progressState.currentRecords ?? []), ...progressState.pendingActions];
      const completedReceipts = actions.filter((item) => item.receiptId).map((item) => ({ ruleId: item.ruleId, ruleVersion: item.ruleVersion, actionId: item.actionId, type: item.type, version: item.version, receiptId: item.receiptId, status: item.status }));
      return {
        matched: [...matched],
        skipped: [...skipped],
        warnings: [...warnings, ...progressState.pendingWarnings],
        actions,
        completedReceipts,
        trace: progressState.trace ? { ...progressState.trace, rules: traceRules } : null,
      };
    };
    const throwIfAborted = (stage) => {
      if (!externalSignal?.aborted) return;
      const error = protocolError('EXTERNAL_ABORT', 'constraint evaluation aborted', { stage }, false);
      error.partial = buildPartial();
      throw error;
    };
    const warnings = [];
    const skipped = [];
    const matched = [];
    const traceRules = [];
    const matchedEntries = [];
    const trace = this.traceBase(request, outerKey, request.options?.dryRun ? 'dry-run' : 'executed');
    progressState.trace = trace;
    const detail = request.options?.traceDetail ?? this.traceDetailDefault;
    const candidates = selectRules(this.ruleSet, request.trigger, request.scope.roleScope).filter((rule) => ruleAppliesToScope(rule, request.scope));
    if (candidates.length > 256 || new Set(candidates.map((rule) => rule.ruleId)).size > 256) throw protocolError('POLICY_LIMIT_EXCEEDED', 'too many candidate rules', { limit: 256, actual: candidates.length });
    trace.selectedRuleIds = [...new Set(candidates.map((rule) => rule.ruleId))].slice(0, 256);
    const capabilitySet = new Set(request.capabilities.supports.map((item) => token(item.type, item.version)));
    const addWarning = (item) => {
      if (warnings.length >= MAX_WARNINGS) throw protocolError('POLICY_LIMIT_EXCEEDED', 'warning limit exceeded', { limit: MAX_WARNINGS });
      warnings.push(item);
    };
    const traceEvidence = (evidence) => detail === 'none' ? [] : evidence;
    throwIfAborted('entry');

    for (const rule of candidates) {
      throwIfAborted('candidate');
      const baseTrace = { ruleId: rule.ruleId, ruleVersion: rule.ruleVersion, status: 'skipped', priority: rule.priority, shadow: rule.shadow, evidence: [] };
      if (!rule.enabled) {
        skipped.push({ ruleId: rule.ruleId, reason: 'disabled' });
        traceRules.push({ ...baseTrace, reason: 'disabled' });
        continue;
      }
      const missingCapabilities = rule.requires.filter((item) => !capabilitySet.has(token(item.type, item.version))).map((item) => token(item.type, item.version));
      if (missingCapabilities.length) {
        addWarning({ code: 'CAPABILITY_UNAVAILABLE', ruleId: rule.ruleId, details: { missing: missingCapabilities.slice(0, 16) } });
        if (rule.disposition === 'deny' || rule.fallback.onCapabilityUnavailable === 'fail_closed') {
          throw protocolError('CAPABILITY_UNAVAILABLE', 'required capability unavailable', { ruleId: rule.ruleId, missing: missingCapabilities });
        }
        skipped.push({ ruleId: rule.ruleId, reason: 'capability_unavailable', missing: missingCapabilities.slice(0, 32) });
        traceRules.push({ ...baseTrace, reason: 'capability_unavailable' });
        continue;
      }

      trace.evaluatedCount += 1;
      const condition = evaluateCondition(rule.when, { request, rule });
      if (condition.errors.length) {
        if (rule.disposition === 'deny' || rule.fallback.onError === 'fail_closed') {
          throw protocolError('RULE_EVALUATION_ERROR', 'rule evaluation error', { ruleId: rule.ruleId, errors: condition.errors });
        }
        addWarning({ code: 'RULE_EVALUATION_ERROR', ruleId: rule.ruleId, details: { errors: condition.errors.slice(0, 8) } });
        skipped.push({ ruleId: rule.ruleId, reason: 'evaluation_error' });
        traceRules.push({ ...baseTrace, status: 'error', reason: 'evaluation_error', evidence: traceEvidence(condition.evidence) });
        continue;
      }
      if (condition.value === null) {
        if (rule.disposition === 'deny' || rule.fallback.onMissingFields === 'fail_closed') {
          throw protocolError('MISSING_FIELD', 'required condition field is missing', { ruleId: rule.ruleId, missing: condition.missing.slice(0, 32) });
        }
        if (rule.fallback.onMissingFields === 'warn') addWarning({ code: 'MISSING_FIELD', ruleId: rule.ruleId, details: { missing: condition.missing.slice(0, 16) } });
        skipped.push({ ruleId: rule.ruleId, reason: 'not_evaluated', missing: condition.missing.slice(0, 32) });
        traceRules.push({ ...baseTrace, reason: 'not_evaluated', evidence: traceEvidence(condition.evidence) });
        continue;
      }
      if (condition.value === false) {
        traceRules.push({ ...baseTrace, status: 'not_matched', evidence: traceEvidence(condition.evidence) });
        continue;
      }

      const unavailableActions = [];
      for (const action of rule.actions) {
        const availability = this.actionAvailability(action, capabilitySet);
        if (!availability.code) continue;
        addWarning({ code: availability.code, ruleId: rule.ruleId, actionId: action.actionId, details: { type: action.type, version: action.version, required: action.required } });
        if (action.required) unavailableActions.push({ actionId: action.actionId, type: action.type, version: action.version, code: availability.code });
      }
      if (unavailableActions.length) {
        const first = unavailableActions[0];
        if (rule.disposition === 'deny' || rule.fallback.onCapabilityUnavailable === 'fail_closed') {
          throw protocolError(first.code, 'required action capability unavailable', { ruleId: rule.ruleId, actionId: first.actionId, type: first.type, version: first.version, missing: unavailableActions.map((item) => item.actionId + ':' + token(item.type, item.version) + ':' + item.code).slice(0, 32) });
        }
        const missing = unavailableActions.map((item) => (item.actionId + ':' + token(item.type, item.version) + ':' + item.code).slice(0, 128)).slice(0, 32);
        skipped.push({ ruleId: rule.ruleId, reason: 'required_action_unavailable', missing });
        traceRules.push({ ...baseTrace, reason: 'required_action_unavailable', evidence: traceEvidence(condition.evidence) });
        continue;
      }

      if (rule.shadow) {
        traceRules.push({
          ...baseTrace,
          status: 'shadow_matched',
          disposition: rule.disposition,
          severity: rule.severity,
          reasonCode: rule.reasonCode,
          autoExecutable: rule.autoExecutable,
          actionIds: rule.actions.map((action) => action.actionId),
          evidence: traceEvidence(condition.evidence),
        });
        continue;
      }

      let throttleKeys;
      try {
        throttleKeys = this.resolveThrottleKeys(rule, request);
      } catch (error) {
        if (error instanceof ResolutionError) {
          if (rule.disposition === 'deny' || rule.fallback.onError === 'fail_closed') throw protocolError('RULE_EVALUATION_ERROR', error.message, { ruleId: rule.ruleId });
          addWarning({ code: 'RULE_EVALUATION_ERROR', ruleId: rule.ruleId, details: { reason: error.message } });
          skipped.push({ ruleId: rule.ruleId, reason: 'evaluation_error' });
          traceRules.push({ ...baseTrace, status: 'error', reason: 'evaluation_error', evidence: traceEvidence(condition.evidence) });
          continue;
        }
        throw error;
      }
      const throttleMeta = { ruleSetRevision: this.ruleSet.ruleSetRevision, leaderEpoch: request.authority.leaderEpoch };
      const throttle = this.throttleStore.evaluate(rule, outerKey, this.ruleSet.configRevision, request, throttleKeys.cooldownKey, throttleKeys.dedupeKey, throttleMeta);
      const ruleTrace = {
        ...baseTrace,
        status: 'matched',
        disposition: rule.disposition,
        severity: rule.severity,
        reasonCode: rule.reasonCode,
        autoExecutable: rule.autoExecutable,
        actionIds: rule.actions.map((action) => action.actionId),
        evidence: traceEvidence(condition.evidence),
      };
      if (rule.cooldown || rule.dedupe) {
        if (!throttle.allowed) {
          const suppression = throttle.suppression;
          ruleTrace.status = 'skipped';
          ruleTrace.reason = 'suppressed_' + suppression.kind;
          ruleTrace.throttle = { decision: 'suppressed_' + suppression.kind, key: suppression.key, remainingMs: suppression.remainingMs, remainingTurns: suppression.remainingTurns };
          const skippedEntry = { ruleId: rule.ruleId, reason: 'suppressed_' + suppression.kind, remainingMs: suppression.remainingMs, remainingTurns: suppression.remainingTurns };
          skipped.push(skippedEntry);
          traceRules.push(ruleTrace);
          continue;
        }
        ruleTrace.throttle = { decision: 'allowed', key: throttleKeys.cooldownKey ?? throttleKeys.dedupeKey };
      }
      traceRules.push(ruleTrace);
      matched.push(rule.ruleId);
      if (matched.length > 100) throw protocolError('POLICY_LIMIT_EXCEEDED', 'matched rule limit exceeded', { limit: 100, actual: matched.length });
      matchedEntries.push({ rule, condition, throttleKeys, traceEntry: ruleTrace });
    }

    let outcome = 'continue';
    for (const entry of matchedEntries) {
      if (outcomeRank[entry.rule.disposition] > outcomeRank[outcome]) outcome = entry.rule.disposition;
    }
    if (!matchedEntries.length) outcome = 'continue';
    const dryRun = request.options?.dryRun === true;
    const resultActions = [];
    const rulePlans = [];
    const recordAction = (entry, fields) => {
      if (resultActions.length >= MAX_ACTIONS) throw protocolError('POLICY_LIMIT_EXCEEDED', 'action result limit exceeded', { limit: MAX_ACTIONS });
      resultActions.push({
        ruleId: entry.rule.ruleId,
        ruleVersion: entry.rule.ruleVersion,
        attempts: 1,
        ...fields,
      });
    };

    if (outcome === 'deny') {
      throwIfAborted('deny-preflight');
      for (const entry of matchedEntries) {
        const { rule } = entry;
        for (const action of rule.actions) {
          const unavailableCode = this.actionAvailability(action, capabilitySet).code;
          if (unavailableCode) {
            if ((rule.disposition === 'deny' || rule.fallback.onCapabilityUnavailable === 'fail_closed') && action.required) {
              throw protocolError(unavailableCode, 'required action capability unavailable', { ruleId: rule.ruleId, actionId: action.actionId, type: action.type, version: action.version });
            }
          }
        }
      }
    }

    if (outcome !== 'deny') {
      throwIfAborted('preflight');
      for (const entry of matchedEntries) {
        const { rule } = entry;
        const planned = [];
        for (const action of rule.actions) {
          const availability = this.actionAvailability(action, capabilitySet);
          const descriptor = availability.descriptor;
          const actionInfo = { actionId: action.actionId, type: action.type, version: action.version };
          const roots = this.rootsFor(request, rule, actionInfo);
          let resolvedParams;
          let idempotencyKey;
          let preSkip = null;
          try {
            resolvedParams = resolveParams(action.params, roots, { strictActionParams: true });
            idempotencyKey = resolveKeyTemplate(action.idempotencyKey, roots);
          } catch (error) {
            if (!(error instanceof ResolutionError)) throw error;
            addWarning({ code: 'ACTION_RESOLUTION_ERROR', ruleId: rule.ruleId, actionId: action.actionId, details: { reason: error.message } });
            preSkip = { status: 'skipped', reasonCode: 'ACTION_RESOLUTION_ERROR', fatal: action.required };
            resolvedParams = {};
            idempotencyKey = rule.ruleId + ':' + action.actionId + ':unresolved';
          }
          if (!preSkip) {
            const unavailableCode = availability.code;
            if (unavailableCode) {
              if (rule.disposition === 'deny' || rule.fallback.onCapabilityUnavailable === 'fail_closed') {
                if (action.required) throw protocolError(unavailableCode, 'required action capability unavailable', { ruleId: rule.ruleId, actionId: action.actionId, type: action.type, version: action.version });
              }
              preSkip = { status: action.required ? 'skipped' : 'skipped', reasonCode: unavailableCode, fatal: action.required };
            }
          }
          if (!preSkip && descriptor) {
            const check = validateSchema(descriptor.paramsSchema, resolvedParams);
            if (!check.valid) {
              const first = check.errors[0];
              addWarning({ code: 'ACTION_RESOLUTION_ERROR', ruleId: rule.ruleId, actionId: action.actionId, details: { pointer: first.pointer, message: first.message } });
              preSkip = { status: 'failed', reasonCode: 'ACTION_RESOLUTION_ERROR', fatal: true };
            }
          }
          planned.push({ action, descriptor, resolvedParams, idempotencyKey, preSkip });
        }
        rulePlans.push({ entry, planned, actionResults: [], actionSuccess: true });
      }
    }

    if (outcome !== 'deny') {
      throwIfAborted('reserve');
      const plannedTotal = rulePlans.reduce((sum, plan) => sum + plan.planned.length, 0);
      if (plannedTotal > MAX_ACTIONS) throw protocolError('POLICY_LIMIT_EXCEEDED', 'action limit exceeded before execution', { limit: MAX_ACTIONS, actual: plannedTotal });
      if (warnings.length + plannedTotal > MAX_WARNINGS) throw protocolError('POLICY_LIMIT_EXCEEDED', 'warning capacity exceeded before execution', { limit: MAX_WARNINGS, actual: warnings.length + plannedTotal });
    }
    trace.rules = detail === 'none' ? [] : (detail === 'summary' ? traceRules.filter((item) => item.status !== 'not_matched') : traceRules);
    const provisionalActions = outcome === 'deny' ? [] : rulePlans.flatMap((plan) => plan.planned.map((item) => ({
      ruleId: plan.entry.rule.ruleId, ruleVersion: plan.entry.rule.ruleVersion, actionId: item.action.actionId, type: item.action.type, version: item.action.version,
      params: item.resolvedParams, idempotencyKey: item.idempotencyKey, status: 'planned', attempts: 1,
    })));
    const provisional = {
      protocolVersion: PROTOCOL_VERSION, requestId: request.requestId, outcome, source: dryRun ? 'dry-run' : 'engine', replayed: false,
      matched, skipped, actions: provisionalActions, warnings, trace,
    };
    const provisionalCheck = validateSchema(this.resultSchema, stripUndefined(provisional));
    if (!provisionalCheck.valid) throw protocolError('RULE_EVALUATION_ERROR', 'result schema validation failed before side effects', { errors: provisionalCheck.errors.slice(0, 8) });

    const throttleMeta = { ruleSetRevision: this.ruleSet.ruleSetRevision, leaderEpoch: request.authority.leaderEpoch };
    let receiptReserved = [];
    let throttleReserved = [];
    if (!dryRun && outcome !== 'deny') {
      throwIfAborted('reservation');
      const receiptKeys = new Set();
      const batchFingerprints = new Map();
      const throttleKeys = new Set();
      for (const plan of rulePlans) {
        const { rule } = plan.entry;
        if (!rule.autoExecutable) continue;
        for (const item of plan.planned) {
          if (item.preSkip) continue;
      const fingerprint = createHash('sha256').update(canonicalJson({ type: item.action.type, version: item.action.version, params: item.resolvedParams })).digest('hex');
          const storageKey = InMemoryReceiptStore.key(request.scope.teamId, item.action.type, item.action.version, item.idempotencyKey, throttleMeta);
          if (batchFingerprints.has(storageKey) && batchFingerprints.get(storageKey) !== fingerprint) {
            addWarning({ code: 'IDEMPOTENCY_KEY_REUSED', ruleId: rule.ruleId, actionId: item.action.actionId, details: { idempotencyKey: item.idempotencyKey } });
            item.preSkip = { status: 'failed', reasonCode: 'IDEMPOTENCY_KEY_REUSED', fatal: true };
            continue;
          }
          batchFingerprints.set(storageKey, fingerprint);
          let existing;
          try {
            existing = this.receiptStore.get(request.scope.teamId, item.action.type, item.action.version, item.idempotencyKey, fingerprint, request.occurredAtMs, throttleMeta);
          } catch (error) {
            if (mustFailClosed(error)) throw error;
            const code = error.code || 'IDEMPOTENCY_KEY_REUSED';
            addWarning({ code, ruleId: rule.ruleId, actionId: item.action.actionId, details: { idempotencyKey: item.idempotencyKey } });
            item.preSkip = { status: 'failed', reasonCode: code, fatal: true };
            continue;
          }
          if (!existing) receiptKeys.add(storageKey);
        }
        if (rule.cooldown || rule.dedupe) {
          for (const key of this.throttleStore.bucketKeys(rule, outerKey, this.ruleSet.configRevision, plan.entry.throttleKeys.cooldownKey, plan.entry.throttleKeys.dedupeKey, throttleMeta)) throttleKeys.add(key);
        }
      }
      if (typeof this.receiptStore.reserveKeys === 'function') receiptReserved = this.receiptStore.reserveKeys([...receiptKeys], request.occurredAtMs);
      try {
        if (typeof this.throttleStore.reserveKeys === 'function') throttleReserved = this.throttleStore.reserveKeys([...throttleKeys]);
      } catch (error) {
        if (typeof this.receiptStore.releaseKeys === 'function') this.receiptStore.releaseKeys(receiptReserved);
        throw error;
      }
    }

    try {
    if (dryRun) {
      for (const plan of rulePlans) {
        const { rule } = plan.entry;
        for (const item of plan.planned) {
          recordAction(plan.entry, {
            actionId: item.action.actionId,
            type: item.action.type,
            version: item.action.version,
      params: sanitizeDurableValue(item.resolvedParams),
            idempotencyKey: item.idempotencyKey,
            status: 'planned',
            reasonCode: item.preSkip?.reasonCode,
          });
        }
        void rule;
      }
    } else if (outcome !== 'deny') {
      for (const plan of rulePlans) {
        const { entry, planned } = plan;
        const { rule } = entry;
        const records = [];
        progressState.currentRecords = records;
        const byId = new Map();
        if (!rule.autoExecutable) {
          for (const item of planned) {
            const result = {
              ruleId: rule.ruleId,
              ruleVersion: rule.ruleVersion,
              actionId: item.action.actionId,
              type: item.action.type,
              version: item.action.version,
              params: item.resolvedParams,
              idempotencyKey: item.idempotencyKey,
              status: 'planned',
              attempts: 1,
            };
            records.push(result);
          }
          plan.actionSuccess = false;
          plan.actionResults = records;
          for (const record of records) recordAction(entry, record);
          progressState.flushedActions.push(...records);
          progressState.currentRecords = null;
          continue;
        }
        let stopped = false;
        for (const item of planned) {
          const { action, descriptor, resolvedParams, idempotencyKey, preSkip } = item;
          const base = {
            ruleId: rule.ruleId,
            ruleVersion: rule.ruleVersion,
            actionId: action.actionId,
            type: action.type,
            version: action.version,
      params: sanitizeDurableValue(resolvedParams),
            idempotencyKey,
            attempts: 1,
          };
          if (preSkip) {
            records.push({ ...base, status: preSkip.status, reasonCode: preSkip.reasonCode, retryable: false });
            byId.set(action.actionId, records[records.length - 1]);
            if (preSkip.fatal) {
              plan.actionSuccess = false;
              stopped = true;
            }
            continue;
          }
          let dependencyFailed = false;
          for (const dependencyId of action.dependsOn) {
            const prior = byId.get(dependencyId);
            if (!prior || !action.requiresStatus.includes(prior.status)) {
              dependencyFailed = true;
              break;
            }
          }
          if (dependencyFailed) {
            records.push({ ...base, status: 'skipped', reasonCode: 'prior_action_failed' });
            byId.set(action.actionId, records[records.length - 1]);
            plan.actionSuccess = false;
            stopped = true;
            continue;
          }
          if (stopped) {
            records.push({ ...base, status: 'skipped', reasonCode: 'rule_aborted' });
            continue;
          }
          throwIfAborted('action');
      const fingerprint = createHash('sha256').update(canonicalJson({ type: action.type, version: action.version, params: resolvedParams })).digest('hex');
          let receipt;
          try {
            receipt = this.receiptStore.get(request.scope.teamId, action.type, action.version, idempotencyKey, fingerprint, request.occurredAtMs, throttleMeta, { claim: true });
          } catch (error) {
            if (mustFailClosed(error)) throw error;
            const code = error.code || 'IDEMPOTENCY_KEY_REUSED';
            records.push({ ...base, status: 'failed', reasonCode: code, retryable: false });
            byId.set(action.actionId, records[records.length - 1]);
            addWarning({ code: code, ruleId: rule.ruleId, actionId: action.actionId, details: { idempotencyKey } });
            plan.actionSuccess = false;
            stopped = true;
            continue;
          }
          if (receipt?.__durableInflight) {
            if (!receipt.claimed) throw protocolError('IDEMPOTENCY_IN_FLIGHT', 'recovered inflight attempt was not claimed', { keys: [idempotencyKey] }, true);
          } else if (receipt) {
            records.push({ ...base, status: 'replayed', receiptId: receipt.receiptId, originalReceiptId: receipt.receiptId, retryable: false });
            byId.set(action.actionId, records[records.length - 1]);
            continue;
          }
          const maxAttempts = rule.retry?.maxAttempts ?? 1;
          const backoffMs = rule.retry?.backoffMs ?? 0;
          const durableAttempt = typeof this.receiptStore.beginAttempt === 'function';
          let attempts = 0;
          let finalRecord = null;
          let stableReceiptId = receipt?.__durableInflight ? receipt.receiptId : null;
          while (attempts < maxAttempts) {
            throwIfAborted('port');
            attempts += 1;
            let receiptId = stableReceiptId ?? this.nextId('rcpt');
            let attemptBegan = false;
            let commitAttempted = false;
            try {
              if (durableAttempt) {
                const began = await this.receiptStore.beginAttempt({ teamId: request.scope.teamId, type: action.type, version: action.version, idempotencyKey, receiptId, fingerprint, nowMs: request.occurredAtMs });
                if (began?.receiptId) receiptId = began.receiptId;
                stableReceiptId = receiptId;
                attemptBegan = true;
              }
              const timeoutMs = Math.max(1, Math.min(action.timeoutMs ?? descriptor.timeoutMsDefault ?? 1000, descriptor.timeoutMsMax ?? action.timeoutMs ?? 30000));
              const controller = new AbortController();
              let timeoutTimer;
              let removeExternalAbort = null;
              let externalAbortPromise = null;
              const timeoutPromise = new Promise((_, reject) => {
                timeoutTimer = setTimeout(() => {
                  controller.abort(new Error('constraint action timeout'));
                  reject(new PortError('HOST_TIMEOUT', 'constraint action deadline exceeded', { retryable: true, status: 'timeout' }));
                }, timeoutMs);
              });
              if (externalSignal) {
                externalAbortPromise = new Promise((_, reject) => {
                  const onAbort = () => {
                    controller.abort(externalSignal.reason ?? new Error('constraint action aborted'));
                    reject(new PortError('EXTERNAL_ABORT', 'constraint action aborted externally', { retryable: false }));
                  };
                  if (externalSignal.aborted) onAbort();
                  else {
                    externalSignal.addEventListener('abort', onAbort, { once: true });
                    removeExternalAbort = () => externalSignal.removeEventListener('abort', onAbort);
                  }
                });
              }
              let portResult;
              try {
                portResult = await Promise.race([
                  this.portHost.execute(action.type, action.version, resolvedParams, {
                    request,
                    action,
                    idempotencyKey,
                    receiptId,
                    nowMs: request.occurredAtMs,
                    attempt: attempts,
                    timeoutMs,
                    deadlineMs: request.occurredAtMs + timeoutMs,
                    signal: controller.signal,
                  }),
                  timeoutPromise,
                  ...(externalAbortPromise ? [externalAbortPromise] : []),
                ]);
              } finally {
                clearTimeout(timeoutTimer);
                if (removeExternalAbort) removeExternalAbort();
              }
              if (portResult.status === 'unsupported') {
                if (durableAttempt) await this.receiptStore.abortAttempt({ teamId: request.scope.teamId, type: action.type, version: action.version, idempotencyKey, uncertain: false });
                finalRecord = { ...base, status: 'unsupported', reasonCode: 'PORT_UNSUPPORTED_ACTION', attempts, retryable: false };
                addWarning({ code: 'PORT_UNSUPPORTED_ACTION', ruleId: rule.ruleId, actionId: action.actionId, details: { type: action.type, version: action.version } });
                plan.actionSuccess = false;
                stopped = true;
                break;
              }
              if (portResult.status !== 'applied' && portResult.status !== 'noop') throw new PortError('PORT_FAILED', 'unexpected port result status ' + portResult.status, { retryable: false });
              commitAttempted = true;
              const committedReceipt = await this.receiptStore.commit({
                teamId: request.scope.teamId,
                type: action.type,
                version: action.version,
                idempotencyKey,
                fingerprint,
                receipt: {
                  receiptId,
                  actionId: action.actionId,
                  type: action.type,
                  version: action.version,
                  idempotencyKey,
                  status: portResult.status,
                  atMs: request.occurredAtMs,
      result: sanitizeDurableValue(portResult.result ?? {}),
                },
                retentionMs: descriptor.receiptRetentionMs,
                nowMs: request.occurredAtMs,
                ruleSetRevision: throttleMeta.ruleSetRevision,
                leaderEpoch: throttleMeta.leaderEpoch,
              });
              finalRecord = { ...base, status: portResult.status, receiptId: committedReceipt.receiptId, attempts, retryable: false };
              break;
            } catch (error) {
              const retryable = error instanceof PortError ? error.retryable : false;
              const code = error.code && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : 'PORT_FAILED';
              const status = error instanceof PortError && error.status === 'timeout' ? 'timeout' : (error instanceof PortError && code === 'HOST_TIMEOUT' ? 'timeout' : 'failed');
              if (mustFailClosed(error)) {
                if (durableAttempt && attemptBegan) { try { await this.receiptStore.abortAttempt({ teamId: request.scope.teamId, type: action.type, version: action.version, idempotencyKey, uncertain: true }); } catch {} }
                throw error;
              }
              if (retryable && attempts < maxAttempts) {
                const attemptRecord = { ...base, status, reasonCode: code, attempts, retryable: true };
                const attemptWarning = { code, ruleId: rule.ruleId, actionId: action.actionId, details: { attempts } };
                if (externalSignal?.aborted) {
                  progressState.pendingActions.push(attemptRecord);
                  progressState.pendingWarnings.push(attemptWarning);
                  if (durableAttempt && attemptBegan) await this.receiptStore.abortAttempt({ teamId: request.scope.teamId, type: action.type, version: action.version, idempotencyKey, uncertain: true });
                  throwIfAborted('retry');
                }
                if (backoffMs > 0) {
                  if (externalSignal) {
                    await new Promise((resolve) => {
                      let timer;
                      const finish = () => {
                        clearTimeout(timer);
                        externalSignal.removeEventListener('abort', onAbort);
                        resolve();
                      };
                      const onAbort = () => finish();
                      timer = setTimeout(finish, backoffMs);
                      externalSignal.addEventListener('abort', onAbort, { once: true });
                    });
                  } else {
                    await this.sleep(backoffMs);
                  }
                }
                if (externalSignal?.aborted) {
                  progressState.pendingActions.push(attemptRecord);
                  progressState.pendingWarnings.push(attemptWarning);
                  if (durableAttempt && attemptBegan) await this.receiptStore.abortAttempt({ teamId: request.scope.teamId, type: action.type, version: action.version, idempotencyKey, uncertain: true });
                  throwIfAborted('retry');
                }
                continue;
              }
              if (durableAttempt && attemptBegan) await this.receiptStore.abortAttempt({ teamId: request.scope.teamId, type: action.type, version: action.version, idempotencyKey, uncertain: Boolean(commitAttempted || retryable || code === 'EXTERNAL_ABORT') });
              finalRecord = { ...base, status, reasonCode: code, attempts, retryable: Boolean(retryable) };
              addWarning({ code, ruleId: rule.ruleId, actionId: action.actionId, details: { attempts } });
              plan.actionSuccess = false;
              stopped = true;
              break;
            }
          }
          records.push(finalRecord);
          byId.set(action.actionId, finalRecord);
        }
        plan.actionResults = records;
        for (const record of records) recordAction(entry, record);
        progressState.flushedActions.push(...records);
        progressState.currentRecords = null;
        if (plan.actionSuccess && rule.autoExecutable && outcome !== 'deny') {
          this.throttleStore.commit(rule, outerKey, this.ruleSet.configRevision, request, entry.throttleKeys.cooldownKey, entry.throttleKeys.dedupeKey, throttleMeta);
        }
      }
    }
    } finally {
      if (typeof this.receiptStore.releaseKeys === 'function') this.receiptStore.releaseKeys(receiptReserved);
      if (typeof this.throttleStore.releaseKeys === 'function') this.throttleStore.releaseKeys(throttleReserved);
    }

    return {
      protocolVersion: PROTOCOL_VERSION,
      requestId: request.requestId,
      outcome,
      source: dryRun ? 'dry-run' : 'engine',
      replayed: false,
      matched,
      skipped,
      actions: resultActions,
      warnings,
      trace,
    };
  }
}

export function createConstraintEngine(options = {}) {
  return new ConstraintEngine(options);
}
