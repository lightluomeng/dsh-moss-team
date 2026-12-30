import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrleansConstraintSupply } from '../constraint/orleans-supply.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';
import { compileRuleSet, sealRuleSet } from '../constraint/rule-set.js';

const document = structuredClone(getBuiltinRuleSet());
const compiled = compileRuleSet(document);
const baseRaw = (overrides = {}) => ({
  sessionId: 's-orleans-1', teamId: 'team-a', role: 'leader', memberId: 'm-leader', initialized: true, authorizable: true, code: 'authorizable', flags: [],
  authoritySeq: 10, leaderEpoch: 3, leaderMode: 'normal', leaderModeValid: true, toolPolicyRevision: 4,
  ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'policy-r9', configRevision: 5,
  constraintCapabilities: { ports: [{ type: 'moss.prompt.inject', version: 1 }, { type: 'moss.context.archive', version: 1 }, { type: 'moss.prompt.inject', version: 1 }] },
  ruleSetDocument: document,
  ...overrides,
});
const makeSupply = (raw, info = { capabilities: { hooks: ['turn/end'] } }) => createOrleansConstraintSupply({ client: { async authorityStatus() { return typeof raw === 'function' ? raw() : raw; }, async info() { return info; } }, sessionId: 's-orleans-1', teamId: 'team-a' });

test('Orleans supply fails closed on current Host authority shape missing constraint fields and never falls back to local builtins', async () => {
  const currentShape = { sessionId: 's-orleans-1', teamId: 'team-a', role: 'leader', memberId: 'm-leader', initialized: true, authorizable: true, code: 'authorizable', flags: [], authoritySeq: 10, leaderEpoch: 3, leaderMode: 'normal', leaderModeValid: true, toolPolicyRevision: 4 };
  await assert.rejects(() => makeSupply(currentShape).fetch(), (error) => error.code === 'ORLEANS_SUPPLY_INCOMPLETE' && error.details.missing.includes('ruleSetRevision') && error.details.missing.includes('ruleSetSourceHash'));
  await assert.rejects(() => makeSupply(baseRaw({ ruleSetDocument: undefined, ruleSet: undefined })).fetch(), (error) => error.code === 'ORLEANS_SUPPLY_INCOMPLETE' && error.details.missing.includes('ruleSetDocument'));
  for (const [raw, code] of [
    [{ authorizable: false, initialized: false, code: 'authority_uninitialized', flags: ['authority_uninitialized'] }, 'ORLEANS_AUTHORITY_STALE'],
    [{ teamId: 'team-other' }, 'ORLEANS_BINDING_MISMATCH'],
    [{ authoritySeq: 0 }, 'ORLEANS_AUTHORITY_STALE'],
    [{ leaderMode: 'invalid' }, 'ORLEANS_AUTHORITY_STALE'],
    [{ constraintCapabilities: { ports: [{ type: 'bad', version: 1 }] } }, 'ORLEANS_SUPPLY_INVALID'],
    [{ ruleSetRevision: 'other-revision' }, 'ORLEANS_RULE_SET_REVISION_MISMATCH'],
    [{ ruleSetSourceHash: 'sha256:' + '0'.repeat(64) }, 'ORLEANS_RULE_SET_HASH_MISMATCH'],
  ]) {
    await assert.rejects(() => makeSupply(baseRaw(raw)).fetch(), (error) => error.code === code, code);
  }
  const unavailable = createOrleansConstraintSupply({ client: { async authorityStatus() { throw new Error('connect ECONNREFUSED'); } }, sessionId: 's-orleans-1', teamId: 'team-a' });
  await assert.rejects(() => unavailable.fetch(), (error) => error.code === 'ORLEANS_SUPPLY_UNAVAILABLE');
});

test('Orleans supply validates full authority snapshot, ruleSet document/hash/capabilities and rejects rollback or same-seq drift; invalidate clears cache', async () => {
  let raw = baseRaw();
  const supply = makeSupply(() => raw);
  const fetched = await supply.fetch();
  assert.equal(fetched.authority.authoritySeq, 10);
  assert.equal(fetched.authority.leaderEpoch, 3);
  assert.equal(fetched.authority.ruleSetRevision, compiled.ruleSetRevision);
  assert.equal(fetched.authority.ruleSetSourceHash, compiled.sourceHash);
  assert.equal(fetched.authority.policyRevision, 'policy-r9');
  assert.equal(fetched.authority.configRevision, 5);
  assert.deepEqual(fetched.capabilities.supports, [{ type: 'moss.prompt.inject', version: 1 }, { type: 'moss.context.archive', version: 1 }]);
  assert.equal(fetched.ruleSet.sourceHash, compiled.sourceHash);
  assert.equal(fetched.ruleSetDocument.ruleSetRevision, compiled.ruleSetRevision);
  assert.equal(supply.peek().authority.authoritySeq, 10);
  raw = baseRaw({ authoritySeq: 9 });
  await assert.rejects(() => supply.fetch(), (error) => error.code === 'ORLEANS_AUTHORITY_ROLLBACK');
  supply.invalidate();
  assert.equal(supply.peek(), null);
  raw = baseRaw({ authoritySeq: 11, leaderEpoch: 4 });
  const advanced = await supply.fetch();
  assert.equal(advanced.authority.authoritySeq, 11);
  raw = baseRaw({ authoritySeq: 11, leaderEpoch: 5 });
  await assert.rejects(() => supply.authoritySnapshot(), (error) => error.code === 'ORLEANS_AUTHORITY_STALE');
});

test('Orleans supply prefers the dedicated Host constraint-supply endpoint and does not fall back to local rule sets when it is unavailable', async () => {
  let dedicatedCalls = 0;
  let authorityCalls = 0;
  const client = {
    async constraintSupply(sessionId) { dedicatedCalls += 1; assert.equal(sessionId, 's-orleans-1'); return baseRaw(); },
    async authorityStatus() { authorityCalls += 1; return baseRaw(); },
  };
  const supply = createOrleansConstraintSupply({ client, sessionId: 's-orleans-1', teamId: 'team-a' });
  const fetched = await supply.fetch();
  assert.equal(dedicatedCalls, 1);
  assert.equal(authorityCalls, 0);
  assert.equal(fetched.authority.ruleSetSourceHash, compiled.sourceHash);
  const unavailable = createOrleansConstraintSupply({ client: { async constraintSupply() { throw new Error('404 constraint-supply unavailable'); }, async authorityStatus() { return baseRaw(); } }, sessionId: 's-orleans-1', teamId: 'team-a' });
  await assert.rejects(() => unavailable.fetch(), (error) => error.code === 'ORLEANS_SUPPLY_UNAVAILABLE');
});

test('Orleans supply reuses compiled rule set for same revision/hash, reports rule set change distinctly, and rejects policy/config drift without seq advance', async () => {
  let calls = 0;
  let compiles = 0;
  const shifted = sealRuleSet({ schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: 'moss.test.supply.v2', rules: document.rules });
  const shiftedCompiled = compileRuleSet(shifted);
  let raw = baseRaw();
  const supply = createOrleansConstraintSupply({
    client: { async constraintSupply() { return raw; } },
    sessionId: 's-orleans-1', teamId: 'team-a',
    compile: (doc) => { compiles += 1; return compileRuleSet(doc); },
  });
  const first = await supply.fetch();
  const second = await supply.fetch();
  calls += 2;
  assert.equal(calls, 2);
  assert.equal(compiles, 1);
  assert.equal(first.ruleSet, second.ruleSet);
  raw = baseRaw({ ruleSetRevision: shiftedCompiled.ruleSetRevision, ruleSetSourceHash: shiftedCompiled.sourceHash, ruleSetDocument: shifted });
  await assert.rejects(() => supply.fetch(), (error) => error.code === 'ORLEANS_RULE_SET_CHANGED');
  assert.equal(compiles, 2);
  supply.invalidate();
  const afterInvalidate = await supply.fetch();
  assert.equal(afterInvalidate.authority.ruleSetSourceHash, shiftedCompiled.sourceHash);
  raw = baseRaw({ authoritySeq: 11, ruleSetRevision: shiftedCompiled.ruleSetRevision, ruleSetSourceHash: shiftedCompiled.sourceHash, ruleSetDocument: shifted, policyRevision: 'policy-r10' });
  const advanced = await supply.fetch();
  assert.equal(advanced.authority.authoritySeq, 11);
  raw = baseRaw({ authoritySeq: 11, ruleSetRevision: shiftedCompiled.ruleSetRevision, ruleSetSourceHash: shiftedCompiled.sourceHash, ruleSetDocument: shifted, policyRevision: 'policy-r10', configRevision: 6 });
  await assert.rejects(() => supply.fetch(), (error) => error.code === 'ORLEANS_AUTHORITY_STALE');
});

test('Orleans supply passes abort signal to client.info as well as the supply request', async () => {
  let infoSignal = null;
  let supplySignal = null;
  const supply = createOrleansConstraintSupply({
    client: {
      async constraintSupply(sessionId, options = {}) { supplySignal = options.signal; return baseRaw(); },
      async info(options = {}) { infoSignal = options.signal; return { version: 'test' }; },
    },
    sessionId: 's-orleans-1', teamId: 'team-a',
  });
  const controller = new AbortController();
  const fetched = await supply.fetch({ signal: controller.signal });
  assert.equal(fetched.hostInfo.version, 'test');
  assert.equal(infoSignal, controller.signal);
  assert.equal(supplySignal, controller.signal);
});

test('Orleans supply applies Host per-team ruleConfig overrides on top of the rule set without changing its source hash', async () => {
  const ruleId = document.rules.find((rule) => rule.enabled !== false).ruleId;
  const configRevision = 7;
  const baseConfig = { protocolVersion: '1.0', teamId: 'team-a', configRevision, ruleSetRevision: compiled.ruleSetRevision, overrides: [{ ruleId, enabled: false }] };
  let raw = baseRaw({ configRevision, ruleConfig: baseConfig });
  let compiles = 0;
  const supply = createOrleansConstraintSupply({
    client: { async constraintSupply() { return raw; } },
    sessionId: 's-orleans-1', teamId: 'team-a',
    compile: (doc, options) => { compiles += 1; return compileRuleSet(doc, options); },
  });
  const fetched = await supply.fetch();
  assert.equal(compiles, 1);
  assert.equal(fetched.ruleSet.sourceHash, compiled.sourceHash);
  assert.equal(fetched.ruleSet.configRevision, configRevision);
  assert.equal(fetched.ruleSet.rules.find((rule) => rule.ruleId === ruleId).enabled, false);
  assert.equal(compiled.rules.find((rule) => rule.ruleId === ruleId).enabled !== false, true, 'shared builtin document must not be mutated');

  const again = await supply.fetch();
  assert.equal(compiles, 1, 'same configRevision reuses the compiled rule set');
  assert.equal(again.ruleSet.rules.find((rule) => rule.ruleId === ruleId).enabled, false);

  raw = baseRaw({ authoritySeq: 11, configRevision: configRevision + 1, ruleConfig: { ...baseConfig, configRevision: configRevision + 1, overrides: [] } });
  const reEnabled = await supply.fetch();
  assert.equal(compiles, 2, 'configRevision change recompiles with the new overrides');
  assert.equal(reEnabled.ruleSet.configRevision, configRevision + 1);
  assert.equal(reEnabled.ruleSet.rules.find((rule) => rule.ruleId === ruleId).enabled !== false, true);

  const mismatched = baseRaw({ configRevision, ruleConfig: { ...baseConfig, configRevision: configRevision + 3 } });
  await assert.rejects(() => createOrleansConstraintSupply({ client: { async constraintSupply() { return mismatched; } }, sessionId: 's-orleans-1', teamId: 'team-a' }).fetch(), (error) => error.code === 'ORLEANS_CONFIG_REVISION_MISMATCH');
  const wrongRuleSet = baseRaw({ configRevision, ruleConfig: { ...baseConfig, ruleSetRevision: 'other-revision' } });
  await assert.rejects(() => createOrleansConstraintSupply({ client: { async constraintSupply() { return wrongRuleSet; } }, sessionId: 's-orleans-1', teamId: 'team-a' }).fetch(), (error) => error.code === 'ORLEANS_CONFIG_RULE_SET_REVISION_MISMATCH');
  const unknownRule = baseRaw({ configRevision, ruleConfig: { ...baseConfig, overrides: [{ ruleId: 'moss.test.no-such-rule', enabled: false }] } });
  await assert.rejects(() => createOrleansConstraintSupply({ client: { async constraintSupply() { return unknownRule; } }, sessionId: 's-orleans-1', teamId: 'team-a' }).fetch(), (error) => error.code === 'ORLEANS_RULE_CONFIG_INVALID');
});
