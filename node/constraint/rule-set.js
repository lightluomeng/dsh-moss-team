import { validateSchema } from './schema-validator.js';
import { SCHEMAS, TRIGGERS, PORTS, LIMITS, canonicalRuleSetHash, protocolError } from './spec.js';
export { canonicalRuleSetHash } from './spec.js';

const clone = (value) => structuredClone(value);

function compileFail(message, details = []) {
  return protocolError('RULE_COMPILE_ERROR', message, { errors: details });
}

function paramType(base, value, pointer, errors) {
  if (base === null || base === undefined) {
    if (value !== null && value !== undefined) errors.push({ code: 'INVALID_PARAM_OVERRIDE', pointer, message: 'expected null' });
    return;
  }
  if (typeof base === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (Number.isInteger(base) && !Number.isInteger(value))) errors.push({ code: 'INVALID_PARAM_OVERRIDE', pointer, message: 'expected ' + (Number.isInteger(base) ? 'integer' : 'number') });
    return;
  }
  if (typeof base === 'string') {
    if (typeof value !== 'string') errors.push({ code: 'INVALID_PARAM_OVERRIDE', pointer, message: 'expected string' });
    return;
  }
  if (typeof base === 'boolean') {
    if (typeof value !== 'boolean') errors.push({ code: 'INVALID_PARAM_OVERRIDE', pointer, message: 'expected boolean' });
    return;
  }
  if (Array.isArray(base)) {
    if (!Array.isArray(value)) {
      errors.push({ code: 'INVALID_PARAM_OVERRIDE', pointer, message: 'expected array' });
      return;
    }
    value.forEach((item, index) => { if (base.length > 0) paramType(base[0], item, pointer + '/' + index, errors); });
    return;
  }
  if (base && typeof base === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      errors.push({ code: 'INVALID_PARAM_OVERRIDE', pointer, message: 'expected object' });
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (!Object.prototype.hasOwnProperty.call(base, key)) {
        errors.push({ code: 'UNDECLARED_PARAM_OVERRIDE', pointer: pointer + '/' + key, message: 'undeclared nested parameter ' + key });
        continue;
      }
      paramType(base[key], item, pointer + '/' + key, errors);
    }
  }
}

function mergeParams(base, override) {
  const out = clone(base);
  for (const [key, value] of Object.entries(override)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) out[key] = mergeParams(out[key], value);
    else out[key] = clone(value);
  }
  return out;
}

export function sealRuleSet(document) {
  return { ...document, sourceHash: canonicalRuleSetHash(document) };
}

function validateExpr(expr, ruleId, limits, state, depth = 1) {
  state.nodes += 1;
  if (depth > limits.maxDepth) state.errors.push({ ruleId, code: 'EXCEEDED_DEPTH', pointer: state.pointer, message: 'AST depth exceeds ' + limits.maxDepth });
  if (state.nodes > limits.maxNodes) state.errors.push({ ruleId, code: 'EXCEEDED_NODES', pointer: state.pointer, message: 'AST nodes exceed ' + limits.maxNodes });
  if (!expr || typeof expr !== 'object' || Array.isArray(expr)) return;
  if (expr.all) expr.all.forEach((child, index) => validateExpr(child, ruleId, limits, state, depth + 1));
  if (expr.any) expr.any.forEach((child, index) => validateExpr(child, ruleId, limits, state, depth + 1));
  if (Object.prototype.hasOwnProperty.call(expr, 'not')) validateExpr(expr.not, ruleId, limits, state, depth + 1);
  if (expr.count?.where) validateExpr(expr.count.where, ruleId, limits, state, depth + 1);
  if (expr.consecutive?.where) validateExpr(expr.consecutive.where, ruleId, limits, state, depth + 1);
}

function normalizeAction(action, descriptor) {
  const normalized = clone(action);
  normalized.required = action.required !== false;
  normalized.requiresStatus = action.requiresStatus ? [...action.requiresStatus] : ['applied', 'noop', 'replayed'];
  normalized.dependsOn = action.dependsOn ? [...action.dependsOn] : [];
  normalized.timeoutMs = action.timeoutMs ?? descriptor?.timeoutMsDefault ?? 1000;
  return normalized;
}

function normalizeRule(rule, ports) {
  const copied = clone(rule);
  copied.enabled = rule.enabled !== false;
  copied.priority = rule.priority ?? 0;
  copied.shadow = rule.shadow === true;
  copied.params = clone(rule.params ?? {});
  copied.requires = clone(rule.requires ?? []);
  copied.actions = rule.actions.map((action) => normalizeAction(action, ports.get(action.type + '@' + action.version)));
  const deny = rule.disposition === 'deny';
  copied.fallback = {
    onMissingFields: rule.fallback?.onMissingFields ?? (deny ? 'fail_closed' : 'not_evaluated'),
    onError: rule.fallback?.onError ?? (deny ? 'fail_closed' : 'observe'),
    onCapabilityUnavailable: rule.fallback?.onCapabilityUnavailable ?? (deny ? 'fail_closed' : 'skip'),
  };
  return copied;
}

function validateRuleAgainstRegistry(rule, manifests, state) {
  const trigger = manifests.triggers.get(rule.trigger);
  if (!trigger) {
    state.errors.push({ ruleId: rule.ruleId, code: 'UNSUPPORTED_TRIGGER', message: 'unregistered trigger ' + rule.trigger });
  } else if (!trigger.allowedDispositions.includes(rule.disposition)) {
    state.errors.push({ ruleId: rule.ruleId, code: 'DISPOSITION_NOT_ALLOWED', message: 'disposition ' + rule.disposition + ' not allowed for ' + rule.trigger });
  }
  if (rule.disposition === 'deny') {
    if (!rule.autoExecutable) state.errors.push({ ruleId: rule.ruleId, code: 'DENY_MUST_AUTO_EXECUTE', message: 'deny rule must set autoExecutable=true' });
    if (rule.cooldown || rule.dedupe) state.errors.push({ ruleId: rule.ruleId, code: 'DENY_CANNOT_THROTTLE', message: 'deny rules cannot be suppressed by cooldown or dedupe' });
    if (rule.fallback?.onMissingFields && rule.fallback.onMissingFields !== 'fail_closed') state.errors.push({ ruleId: rule.ruleId, code: 'DENY_FALLBACK_MUST_FAIL_CLOSED', message: 'deny rule requires onMissingFields=fail_closed' });
    if (rule.fallback?.onError && rule.fallback.onError !== 'fail_closed') state.errors.push({ ruleId: rule.ruleId, code: 'DENY_FALLBACK_MUST_FAIL_CLOSED', message: 'deny rule requires onError=fail_closed' });
    if (rule.fallback?.onCapabilityUnavailable && rule.fallback.onCapabilityUnavailable !== 'fail_closed') state.errors.push({ ruleId: rule.ruleId, code: 'DENY_FALLBACK_MUST_FAIL_CLOSED', message: 'deny rule requires onCapabilityUnavailable=fail_closed' });
  }
  const limits = { ...LIMITS, ...(state.documentLimits || {}), ...(rule.limits || {}) };
  validateExpr(rule.when, rule.ruleId, limits, { ...state, nodes: 0 });

  const seenActionIds = new Set();
  for (const action of rule.actions) {
    const key = action.type + '@' + action.version;
    const descriptor = manifests.ports.get(key);
    if (!descriptor) {
      const knownType = [...manifests.ports.values()].some((item) => item.type === action.type);
      const code = knownType ? 'ACTION_VERSION_UNSUPPORTED' : 'ACTION_UNKNOWN';
      action._unavailableCode = code;
      state.warnings.push({ ruleId: rule.ruleId, actionId: action.actionId, code, message: 'action not executable: ' + key });
    }
    if (action.timeoutMs !== undefined && descriptor && action.timeoutMs > descriptor.timeoutMsMax) {
      state.errors.push({ ruleId: rule.ruleId, actionId: action.actionId, code: 'TIMEOUT_EXCEEDS_PORT_MAX', message: 'timeoutMs exceeds port maximum' });
    }
    if (seenActionIds.has(action.actionId)) state.errors.push({ ruleId: rule.ruleId, actionId: action.actionId, code: 'DUPLICATE_ACTION_ID', message: 'duplicate actionId' });
    for (const dep of action.dependsOn) {
      if (!seenActionIds.has(dep)) state.errors.push({ ruleId: rule.ruleId, actionId: action.actionId, code: 'INVALID_DEPENDENCY', message: 'dependsOn must reference a prior actionId in the same rule: ' + dep });
    }
    seenActionIds.add(action.actionId);
  }
  for (const requirement of rule.requires) {
    if (!manifests.ports.has(requirement.type + '@' + requirement.version)) {
      state.warnings.push({ ruleId: rule.ruleId, code: 'CAPABILITY_UNAVAILABLE', message: 'unregistered requirement ' + requirement.type + '@' + requirement.version });
    }
  }
}

function normalizeDocumentLimits(limits) {
  return { ...LIMITS, ...(limits || {}) };
}

function buildIndex(rules) {
  const index = new Map();
  for (const rule of rules) {
    if (!index.has(rule.trigger)) index.set(rule.trigger, new Map());
    const byRole = index.get(rule.trigger);
    for (const role of rule.scope.roles) {
      if (!byRole.has(role)) byRole.set(role, []);
      byRole.get(role).push(rule);
    }
  }
  for (const byRole of index.values()) {
    for (const list of byRole.values()) {
      list.sort((a, b) => (b.priority - a.priority) || (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0));
    }
  }
  return index;
}

export function ruleAppliesToScope(rule, scope) {
  const constraint = rule.scope;
  if (constraint.teams && !constraint.teams.includes(scope.teamId)) return false;
  if (constraint.members && !constraint.members.includes(scope.memberId)) return false;
  if (constraint.sessions && !constraint.sessions.includes(scope.sessionId)) return false;
  if (constraint.agents && !constraint.agents.includes(scope.agentId)) return false;
  if (constraint.turnIds && !constraint.turnIds.includes(scope.turnId)) return false;
  return true;
}

export function selectRules(compiled, trigger, roleScope) {
  return compiled.index.get(trigger)?.get(roleScope) ?? [];
}

export function compileRuleSet(document, options = {}) {
  const ruleSetSchema = options.ruleSetSchema ?? SCHEMAS.ruleSet;
  const configSchema = options.configSchema ?? SCHEMAS.config;
  const triggers = options.triggerRegistry ? new Map(options.triggerRegistry.triggers.map((item) => [item.id, item])) : TRIGGERS;
  const ports = options.portRegistry ? new Map(options.portRegistry.ports.map((item) => [item.type + '@' + item.version, item])) : PORTS;
  const manifests = { triggers, ports };
  const structural = validateSchema(ruleSetSchema, document);
  if (!structural.valid) throw compileFail('rule set schema validation failed', structural.errors);
  if (typeof document.ruleSetRevision !== 'string' || document.ruleSetRevision.length === 0) throw compileFail('ruleSetRevision required');
  const computedHash = canonicalRuleSetHash(document);
  const errors = [];
  const warnings = [];
  if (document.sourceHash !== computedHash) errors.push({ code: 'RULE_SET_HASH_MISMATCH', message: 'sourceHash does not match canonical rule set content', expected: computedHash, actual: document.sourceHash });
  if (options.expectedSourceHash && document.sourceHash !== options.expectedSourceHash) errors.push({ code: 'RULE_SET_HASH_MISMATCH', message: 'sourceHash differs from pinned authority hash', expected: options.expectedSourceHash, actual: document.sourceHash });
  if (options.expectedRevision && document.ruleSetRevision !== options.expectedRevision) errors.push({ code: 'RULE_SET_REVISION_MISMATCH', message: 'ruleSetRevision differs from pinned authority revision', expected: options.expectedRevision, actual: document.ruleSetRevision });
  const documentLimits = normalizeDocumentLimits(document.limits);
  const seenIds = new Set();
  const rules = [];
  for (const raw of document.rules) {
    if (seenIds.has(raw.ruleId)) errors.push({ ruleId: raw.ruleId, code: 'DUPLICATE_RULE_ID', message: 'duplicate ruleId' });
    seenIds.add(raw.ruleId);
    const rule = normalizeRule(raw, ports);
    const state = { documentLimits, errors, warnings };
    validateRuleAgainstRegistry(rule, manifests, state);
    rules.push(rule);
  }
  if (errors.length) throw compileFail('rule set semantic validation failed', errors);

  let configRevision = options.expectedConfigRevision ?? null;
  if (options.config) {
    const config = options.config;
    const configCheck = validateSchema(configSchema, config);
    if (!configCheck.valid) throw compileFail('config schema validation failed', configCheck.errors);
    if (config.ruleSetRevision !== document.ruleSetRevision) throw compileFail('config ruleSetRevision does not match rule set', [{ code: 'CONFIG_RULE_SET_MISMATCH' }]);
    if (options.expectedConfigRevision !== undefined && config.configRevision !== options.expectedConfigRevision) throw compileFail('configRevision differs from pinned authority', [{ code: 'CONFIG_REVISION_MISMATCH' }]);
    const byId = new Map(rules.map((rule) => [rule.ruleId, rule]));
    const seenOverrides = new Set();
    for (let overrideIndex = 0; overrideIndex < config.overrides.length; overrideIndex += 1) {
      const override = config.overrides[overrideIndex];
      if (seenOverrides.has(override.ruleId)) throw compileFail('duplicate config override', [{ ruleId: override.ruleId, code: 'DUPLICATE_OVERRIDE' }]);
      seenOverrides.add(override.ruleId);
      const rule = byId.get(override.ruleId);
      if (!rule) throw compileFail('override references unknown ruleId', [{ ruleId: override.ruleId, code: 'UNKNOWN_OVERRIDE_RULE' }]);
      if (override.enabled !== undefined) rule.enabled = override.enabled;
      if (override.shadow !== undefined) rule.shadow = override.shadow;
      if (override.params !== undefined) {
        const paramErrors = [];
        for (const key of Object.keys(override.params)) {
          if (!Object.prototype.hasOwnProperty.call(rule.params, key)) {
            paramErrors.push({ ruleId: rule.ruleId, code: 'UNDECLARED_PARAM_OVERRIDE', pointer: '/overrides/' + overrideIndex + '/params/' + key, param: key, message: 'override may only replace declared rule params' });
            continue;
          }
          paramType(rule.params[key], override.params[key], '/overrides/' + overrideIndex + '/params/' + key, paramErrors);
        }
        if (paramErrors.length) throw compileFail('config override parameter validation failed', paramErrors.map((item) => ({ ...item, ruleId: rule.ruleId })));
        rule.params = mergeParams(rule.params, override.params);
      }
    }
    configRevision = config.configRevision;
  }

  return Object.freeze({
    document,
    ruleSetRevision: document.ruleSetRevision,
    sourceHash: document.sourceHash,
    configRevision,
    rules: Object.freeze(rules),
    warnings: Object.freeze(warnings),
    limits: documentLimits,
    index: buildIndex(rules),
  });
}

export function loadRuleSet(document, options = {}) {
  return compileRuleSet(document, options);
}
