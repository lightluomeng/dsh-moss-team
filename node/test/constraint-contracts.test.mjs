import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { validateSchema } from '../constraint/schema-validator.js';
import { SCHEMAS, TRIGGER_REGISTRY, PORT_REGISTRY } from '../constraint/spec.js';
import { compileRuleSet, sealRuleSet, canonicalRuleSetHash } from '../constraint/rule-set.js';
import { evaluateCondition } from '../constraint/conditions.js';
import { makeRules, makeScope, makeRequest, makeLeaderScope } from './support/constraint-fixtures.mjs';

const load = (relative) => JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), 'utf8'));

test('v1 contracts: 4 schemas, 2 registries and 2 examples load and validate offline', () => {
  const schemaDir = new URL('../constraint/spec/schemas/', import.meta.url);
  const schemaFiles = ['constraint-request.v1.schema.json', 'constraint-rule-set.v1.schema.json', 'constraint-config.v1.schema.json', 'constraint-result.v1.schema.json'];
  for (const name of schemaFiles) assert.doesNotThrow(() => JSON.parse(fs.readFileSync(new URL(name, schemaDir), 'utf8')));
  assert.equal(TRIGGER_REGISTRY.triggers.length, 8);
  assert.equal(PORT_REGISTRY.ports.length, 9);
  for (const trigger of TRIGGER_REGISTRY.triggers) {
    assert.ok(trigger.id && trigger.version && trigger.allowedDispositions.length);
    assert.ok(Array.isArray(trigger.requiredPayloadFields));
  }
  for (const port of PORT_REGISTRY.ports) {
    assert.match(port.type, /^moss\.[a-z]/);
    assert.equal(port.version, 1);
    assert.equal(port.paramsSchema.type, 'object');
    assert.equal(port.paramsSchema.additionalProperties, false);
  }
  const request = load('../constraint/spec/examples/request.pre-execute.v1.json');
  const result = load('../constraint/spec/examples/result.pre-execute.deny.v1.json');
  assert.equal(validateSchema(SCHEMAS.request, request).valid, true);
  assert.equal(validateSchema(SCHEMAS.result, result).valid, true);
  const sealed = makeRules();
  assert.equal(validateSchema(SCHEMAS.ruleSet, sealed).valid, true);
  const config = { protocolVersion: '1.0', teamId: 'team-a', configRevision: 1, ruleSetRevision: sealed.ruleSetRevision, overrides: [{ ruleId: 'moss.context.prune.by-role', enabled: false, shadow: true, params: { minToolResultCount: 3 } }] };
  assert.equal(validateSchema(SCHEMAS.config, config).valid, true);
});

test('schema validator enforces closed objects, required, type, pattern, const, enum, refs, oneOf/anyOf/if-then, limits and uniqueness', () => {
  const request = load('../constraint/spec/examples/request.pre-execute.v1.json');
  const cases = [
    { ...request, protocolVersion: '2.0' },
    { ...request, unknown: true },
    { ...request, requestId: '' },
    { ...request, seq: 0 },
    { ...request, scope: { ...request.scope, roleScope: 'admin' } },
    { ...request, scope: { ...request.scope, turnId: -1 } },
    { ...request, authority: { ...request.authority, ruleSetSourceHash: 'not-a-hash' } },
    { ...request, capabilities: { ...request.capabilities, supports: [{ type: 'moss.timer.sync', version: 1 }, { type: 'moss.timer.sync', version: 1 }] } },
    { ...request, capabilities: { ...request.capabilities, supports: [{ type: 'moss.timer.sync', version: 1, extra: true }] } },
    { ...request, trigger: 'Bad Trigger' },
  ];
  for (const item of cases) assert.equal(validateSchema(SCHEMAS.request, item).valid, false);
  const result = load('../constraint/spec/examples/result.pre-execute.deny.v1.json');
  const errorWithoutError = { ...result, outcome: 'error' };
  assert.equal(validateSchema(SCHEMAS.result, errorWithoutError).valid, false);
  const dryRunWithApplied = { ...result, source: 'dry-run', actions: [{ ruleId: 'moss.guard.tool.args.create-weight-range', ruleVersion: '1.0.0', actionId: 'x', type: 'moss.timer.sync', version: 1, params: {}, idempotencyKey: 'k', status: 'applied', attempts: 1 }] };
  assert.equal(validateSchema(SCHEMAS.result, dryRunWithApplied).valid, false);
  const dryRunPlanned = { ...dryRunWithApplied, actions: [{ ...dryRunWithApplied.actions[0], status: 'planned' }] };
  assert.equal(validateSchema(SCHEMAS.result, dryRunPlanned).valid, true);
  assert.equal(validateSchema(SCHEMAS.result, { ...result, extensions: { 'evil-key': 1 } }).valid, false);
  assert.equal(validateSchema(SCHEMAS.result, { ...result, extensions: { 'x-test': 1 } }).valid, true);
});

test('rule set canonical hash, compilation index and defaults', () => {
  const document = makeRules();
  const compiled = compileRuleSet(document);
  assert.equal(compiled.sourceHash, document.sourceHash);
  assert.equal(canonicalRuleSetHash(document), document.sourceHash);
  assert.equal(compiled.rules.length, 7);
  assert.equal(compiled.configRevision, null);
  const developerTurnEnd = compiled.index.get('turn/end')?.get('leader') ?? [];
  assert.deepEqual(developerTurnEnd.map((rule) => rule.ruleId), ['moss.attention.leader.unanswered-member', 'moss.test.notify-dedupe']);
  const preExecuteDeveloper = compiled.index.get('tools/pre-execute')?.get('developer') ?? [];
  assert.equal(preExecuteDeveloper.length, 1);
  const prune = compiled.rules.find((rule) => rule.ruleId === 'moss.context.prune.by-role');
  assert.equal(prune.enabled, true);
  assert.equal(prune.shadow, false);
  assert.deepEqual(prune.fallback, { onMissingFields: 'not_evaluated', onError: 'observe', onCapabilityUnavailable: 'skip' });
  assert.equal(prune.actions[0].required, true);
  assert.equal(prune.actions[0].timeoutMs, 1000);
  assert.notEqual(canonicalRuleSetHash({ ...document, ruleSetRevision: 'other' }), document.sourceHash);
});

test('rule compilation rejects hash/schema/semantic violations with diagnostics', () => {
  const base = makeRules();
  const expectCode = (mutator, code) => {
    const document = structuredClone(base);
    mutator(document);
    document.sourceHash = canonicalRuleSetHash(document);
    assert.throws(() => compileRuleSet(document), (error) => {
      assert.equal(error.code, 'RULE_COMPILE_ERROR');
      assert.ok(error.details.errors.some((item) => item.code === code || item.keyword === code), JSON.stringify(error.details));
      return true;
    });
  };
  const badHash = structuredClone(base);
  badHash.sourceHash = 'sha256:' + '0'.repeat(64);
  assert.throws(() => compileRuleSet(badHash), (error) => error.code === 'RULE_COMPILE_ERROR' && error.details.errors.some((item) => item.code === 'RULE_SET_HASH_MISMATCH'));
  expectCode((doc) => { doc.rules[0].unknownField = 1; }, 'additionalProperties');
  expectCode((doc) => { doc.rules.push({ ...structuredClone(doc.rules[0]) }); }, 'DUPLICATE_RULE_ID');
  expectCode((doc) => { doc.rules[0].trigger = 'unknown/trigger'; }, 'UNSUPPORTED_TRIGGER');
  expectCode((doc) => { doc.rules[0].disposition = 'deny'; }, 'DISPOSITION_NOT_ALLOWED');
  expectCode((doc) => { doc.rules[5].cooldown = { key: 'x', ms: 1000 }; }, 'DENY_CANNOT_THROTTLE');
  expectCode((doc) => { doc.rules[5].autoExecutable = false; }, 'DENY_MUST_AUTO_EXECUTE');
  expectCode((doc) => { doc.rules[5].fallback = { onMissingFields: 'not_evaluated', onError: 'fail_closed' }; }, 'DENY_FALLBACK_MUST_FAIL_CLOSED');
  expectCode((doc) => { doc.rules[0].actions[0].dependsOn = ['missing']; }, 'INVALID_DEPENDENCY');
  expectCode((doc) => { doc.rules[0].actions[0].timeoutMs = 3001; }, 'TIMEOUT_EXCEEDS_PORT_MAX');
  expectCode((doc) => { doc.rules[0].when = { compare: { field: 'projection.timer.exists', op: 'regex', value: 'x' } }; }, 'oneOf');
  const deep = { all: [] };
  let cursor = deep;
  for (let i = 0; i < 7; i += 1) {
    cursor.all.push({ all: [] });
    cursor = cursor.all[0];
  }
  cursor.all.push({ compare: { field: 'projection.turn.boardChanged', op: 'eq', value: true } });
  expectCode((doc) => { doc.rules[0].when = deep; }, 'EXCEEDED_DEPTH');
  const wide = { all: [] };
  for (let i = 0; i < 32; i += 1) wide.all.push({ any: Array.from({ length: 9 }, () => ({ compare: { field: 'projection.turn.boardChanged', op: 'eq', value: true } })) });
  expectCode((doc) => { doc.rules[2].when = wide; }, 'EXCEEDED_NODES');
});

test('unknown required/optional actions compile with warnings; explicit deny/fail-closed escalates at evaluation', async () => {
  const base = makeRules();
  const document = structuredClone(base);
  document.rules.push({
    ruleId: 'moss.test.unknown-action', ruleVersion: '1.0.0', trigger: 'turn/end', scope: { roles: ['leader'] }, priority: 5,
    when: { compare: { field: 'projection.turn.repliedToMember', op: 'eq', value: false } },
    disposition: 'warn', severity: 'low', reasonCode: 'UNKNOWN_ACTION_TEST', autoExecutable: true, params: {},
    actions: [{ actionId: 'missing', type: 'moss.future.action', version: 9, params: {}, idempotencyKey: 'k' }],
    fallback: { onCapabilityUnavailable: 'skip' },
  });
  document.rules.push({
    ruleId: 'moss.test.unknown-required-failclosed', ruleVersion: '1.0.0', trigger: 'turn/end', scope: { roles: ['leader'] }, priority: 6,
    when: { compare: { field: 'projection.turn.repliedToMember', op: 'eq', value: false } },
    disposition: 'warn', severity: 'low', reasonCode: 'UNKNOWN_REQUIRED_TEST', autoExecutable: true, params: {},
    actions: [{ actionId: 'missing', type: 'moss.future.action', version: 9, params: {}, idempotencyKey: 'k2', required: true }],
    fallback: { onCapabilityUnavailable: 'fail_closed' },
  });
  document.sourceHash = canonicalRuleSetHash(document);
  const compiled = compileRuleSet(document);
  assert.ok(compiled.warnings.some((item) => item.code === 'ACTION_UNKNOWN'));
  const { createConstraintEngine } = await import('../constraint/engine.js');
  const engine = createConstraintEngine({ compiledRuleSet: compiled, authoritySnapshot: { valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'policy-r7', configRevision: 4 }, sleep: async () => {} });
  const request = makeRequest(compiled, { trigger: 'turn/end', scope: makeLeaderScope(), projection: { turn: { repliedToMember: false } } });
  const result = await engine.evaluate(request);
  assert.equal(result.outcome, 'error');
  assert.equal(result.error.code, 'ACTION_UNKNOWN');
  assert.equal(result.actions.length, 0);
  assert.equal(engine.portHost.portLog.length, 0);
});

test('config overlays only declared params/enabled/shadow and rejects invalid overrides', () => {
  const document = makeRules();
  const config = {
    protocolVersion: '1.0', teamId: 'team-a', configRevision: 9, ruleSetRevision: document.ruleSetRevision,
    overrides: [{ ruleId: 'moss.context.prune.by-role', enabled: false, shadow: true, params: { keepTurnsByRole: { leader: 25, developer: 2, analyst: 8, reviewer: 8 }, minToolResultCount: 1 } }],
  };
  const compiled = compileRuleSet(document, { config });
  assert.equal(compiled.configRevision, 9);
  const prune = compiled.rules.find((rule) => rule.ruleId === 'moss.context.prune.by-role');
  assert.equal(prune.enabled, false);
  assert.equal(prune.shadow, true);
  assert.equal(prune.params.keepTurnsByRole.developer, 2);
  assert.equal(compiled.sourceHash, document.sourceHash);
  assert.throws(() => compileRuleSet(document, { config: { ...config, overrides: [{ ruleId: 'moss.context.prune.by-role', params: { undeclared: 1 } }] } }), (error) => error.details.errors.some((item) => item.code === 'UNDECLARED_PARAM_OVERRIDE'));
  assert.throws(() => compileRuleSet(document, { config: { ...config, overrides: [{ ruleId: 'moss.missing.rule', enabled: false }] } }), (error) => error.details.errors.some((item) => item.code === 'UNKNOWN_OVERRIDE_RULE'));
  assert.throws(() => compileRuleSet(document, { config: { ...config, ruleSetRevision: 'wrong' } }), (error) => error.details.errors.some((item) => item.code === 'CONFIG_RULE_SET_MISMATCH'));
  assert.throws(() => compileRuleSet(document, { config: { ...config, overrides: [config.overrides[0], config.overrides[0]] } }), (error) => error.details.errors.some((item) => item.code === 'DUPLICATE_OVERRIDE'));
  assert.throws(() => compileRuleSet(document, { config: { ...config, overrides: [{ ruleId: 'moss.context.prune.by-role', actions: [] }] } }), (error) => error.code === 'RULE_COMPILE_ERROR');
});

test('condition AST is finite, tri-state on missing fields, typed, bounded and supports exists/in/count/consecutive/window', () => {
  const ruleSet = makeRules();
  const rule = { ruleId: 'moss.test.conditions', ruleVersion: '1.0.0', params: { thresholds: { analyst: 2 } }, window: { ms: 1000 } };
  const scope = makeScope({ roleScope: 'developer' });
  const request = makeRequest(ruleSet, { trigger: 'turn/end', scope, occurredAtMs: 10000, projection: { turn: { toolCallCount: 3, toolNames: ['dmt_list', 'dmt_detail'] }, history: { events: [{ seq: 1, atMs: 8000, turnId: 1, outcome: 'error' }, { seq: 2, atMs: 9000, turnId: 1, outcome: 'error' }, { seq: 3, atMs: 9500, turnId: 1, outcome: 'ok' }] } } });
  const evalWhen = (when) => evaluateCondition(when, { request, rule });
  assert.equal(evalWhen({ compare: { field: 'missing.field', op: 'eq', value: 1 } }).value, null);
  assert.equal(evalWhen({ compare: { field: 'missing.field', op: 'eq', value: 1 } }).missing.includes('missing.field'), true);
  assert.equal(evalWhen({ compare: { field: 'projection.turn.toolCallCount', op: 'gt', value: 2 } }).value, true);
  assert.equal(evalWhen({ compare: { field: 'projection.turn.toolCallCount', op: 'gt', value: '2' } }).value, null);
  assert.equal(evalWhen({ in: { field: 'projection.turn.toolNames', values: ['x'] } }).value, false);
  assert.equal(evalWhen({ any: [{ compare: { field: 'missing.field', op: 'eq', value: 1 } }, { compare: { field: 'projection.turn.toolCallCount', op: 'eq', value: 3 } }] }).value, true);
  assert.equal(evalWhen({ all: [{ compare: { field: 'missing.field', op: 'eq', value: 1 } }, { compare: { field: 'projection.turn.toolCallCount', op: 'eq', value: 3 } }] }).value, null);
  assert.equal(evalWhen({ all: [{ compare: { field: 'missing.field', op: 'eq', value: 1 } }, { compare: { field: 'projection.turn.toolCallCount', op: 'eq', value: 0 } }] }).value, false);
  assert.equal(evalWhen({ not: { compare: { field: 'projection.turn.toolCallCount', op: 'eq', value: 0 } } }).value, true);
  assert.equal(evalWhen({ not: { compare: { field: 'missing.field', op: 'eq', value: 0 } } }).value, null);
  assert.equal(evalWhen({ exists: { field: 'projection.turn.missing' } }).value, false);
  assert.equal(evaluateCondition({ exists: { field: 'projection.turn.nullValue' } }, { request: { ...request, projection: { turn: { nullValue: null } } }, rule }).value, true);
  assert.equal(evalWhen({ count: { over: 'projection.history.events', where: { compare: { field: 'item.outcome', op: 'eq', value: 'error' } }, op: 'gte', value: 2 } }).value, false);
  assert.equal(evalWhen({ count: { over: 'projection.history.events', where: { compare: { field: 'item.outcome', op: 'eq', value: 'error' } }, op: 'eq', value: 1 } }).value, true);
  assert.equal(evalWhen({ count: { over: 'projection.history.events', where: { compare: { field: 'item.outcome', op: 'eq', value: 'error' } }, op: 'eq', value: 3 } }).value, false);
  const oldRequest = { ...request, occurredAtMs: 20000 };
  assert.equal(evaluateCondition({ count: { over: 'projection.history.events', where: { compare: { field: 'item.outcome', op: 'eq', value: 'error' } }, op: 'gte', value: 1 } }, { request: oldRequest, rule }).value, false);
  assert.equal(evalWhen({ consecutive: { over: 'projection.history.events', where: { compare: { field: 'item.outcome', op: 'eq', value: 'error' } }, orderBy: 'seq', count: 2 } }).value, false);
  const seq = evaluateCondition({ consecutive: { over: 'projection.history.events', where: { compare: { field: 'item.outcome', op: 'eq', value: 'error' } }, orderBy: 'seq', count: 2 } }, { request: { ...request, projection: { ...request.projection, history: { events: [{ seq: 1, atMs: 8000, turnId: 1, outcome: 'ok' }, { seq: 2, atMs: 9000, turnId: 1, outcome: 'error' }, { seq: 3, atMs: 9500, turnId: 1, outcome: 'error' }] } } }, rule });
  assert.equal(seq.value, true);
  const huge = { ...request, projection: { ...request.projection, history: { events: Array.from({ length: 10001 }, (_, i) => ({ seq: i + 1, atMs: 9000, turnId: 1, outcome: 'ok' })) } } };
  const tooLarge = evaluateCondition({ count: { over: 'projection.history.events', op: 'eq', value: 1 } }, { request: huge, rule });
  assert.ok(tooLarge.errors.includes('POLICY_LIMIT_EXCEEDED'));
});
