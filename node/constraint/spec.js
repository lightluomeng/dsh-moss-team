import fs from 'node:fs';
import crypto from 'node:crypto';
import { canonicalJson } from './schema-validator.js';

const readJson = (relative) => JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), 'utf8'));

export const PROTOCOL_VERSION = '1.0';
export const ENGINE_ID = 'moss-team/constraint-engine';
export const LIMITS = Object.freeze({ maxDepth: 8, maxNodes: 256, maxGroups: 256, maxFindingsPerEval: 100, maxActionsPerRule: 32, maxHistory: 10000 });
export const ROLE_SCOPES = Object.freeze(['leader', 'developer', 'analyst', 'reviewer', 'system']);
export const OUTCOMES = Object.freeze(['continue', 'warn', 'prompt', 'deny', 'error']);
export const ACTION_STATUSES = Object.freeze(['planned', 'applied', 'noop', 'replayed', 'skipped', 'failed', 'timeout', 'unsupported']);

export const SCHEMAS = Object.freeze({
  request: readJson('./spec/schemas/constraint-request.v1.schema.json'),
  ruleSet: readJson('./spec/schemas/constraint-rule-set.v1.schema.json'),
  config: readJson('./spec/schemas/constraint-config.v1.schema.json'),
  result: readJson('./spec/schemas/constraint-result.v1.schema.json'),
});

export const TRIGGER_REGISTRY = Object.freeze(readJson('./spec/registry/trigger-registry.v1.json'));
export const PORT_REGISTRY = Object.freeze(readJson('./spec/registry/port-registry.v1.json'));
export const TRIGGERS = new Map(TRIGGER_REGISTRY.triggers.map((item) => [item.id, Object.freeze(item)]));
export const PORTS = new Map(PORT_REGISTRY.ports.map((item) => [item.type + '@' + item.version, Object.freeze(item)]));

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function sourceHashOf(text) {
  return 'sha256:' + sha256Hex(text);
}

export function canonicalRuleSetHash(document) {
  const copy = { ...document };
  delete copy.sourceHash;
  return sourceHashOf(canonicalJson(copy));
}

export function token(type, version) {
  return type + '@' + version;
}

export function protocolError(code, message, details = undefined, retryable = false, source = 'fail-closed') {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  error.retryable = retryable;
  error.source = source;
  return error;
}
