import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { makeRules, createHarness, makeLeaderScope } from './support/constraint-fixtures.mjs';
import { compileRuleSet, selectRules, sealRuleSet } from '../constraint/rule-set.js';

function unrelatedRule(index) {
  return {
    ruleId: 'moss.bench.r' + String(index).padStart(4, '0'),
    ruleVersion: '1.0.0',
    trigger: 'context/prepare',
    scope: { roles: ['analyst'] },
    priority: 0,
    when: { compare: { field: 'projection.context.contextRevision', op: 'gte', value: 1 } },
    disposition: 'continue',
    severity: 'info',
    reasonCode: 'BENCH_NOOP',
    actions: [],
    autoExecutable: false,
    params: {},
  };
}

test('precompiled trigger+role index: 6 vs 1006 rules keeps hot pre-execute candidates and evaluatedCount constant', async () => {
  const baseDocument = structuredClone(makeRules());
  baseDocument.rules = baseDocument.rules.filter((rule) => rule.ruleId !== 'moss.test.notify-dedupe');
  const smallDocument = sealRuleSet(baseDocument);
  const largeBase = structuredClone(baseDocument);
  largeBase.rules.push(...Array.from({ length: 1000 }, (_, index) => unrelatedRule(index + 1)));
  const largeDocument = sealRuleSet(largeBase);
  const smallCompiled = compileRuleSet(smallDocument);
  const largeCompiled = compileRuleSet(largeDocument);
  assert.equal(smallCompiled.rules.length, 6);
  assert.equal(largeCompiled.rules.length, 1006);
  assert.equal(selectRules(smallCompiled, 'tools/pre-execute', 'leader').length, 1);
  assert.equal(selectRules(largeCompiled, 'tools/pre-execute', 'leader').length, 1);
  assert.equal(selectRules(smallCompiled, 'context/prepare', 'developer').length, 1);
  assert.equal(selectRules(largeCompiled, 'context/prepare', 'developer').length, 1);
  assert.equal(selectRules(largeCompiled, 'context/prepare', 'analyst').length, 1001);

  const smallHarness = createHarness({ ruleSet: smallDocument });
  const largeHarness = createHarness({ ruleSet: largeDocument });
  const scope = makeLeaderScope();
  const smallResult = await smallHarness.send({ trigger: 'tools/pre-execute', scope, toolCall: { callId: 'c1', toolName: 'dmt_create', args: { title: 'x', weight: 0 } } });
  const largeResult = await largeHarness.send({ trigger: 'tools/pre-execute', scope, toolCall: { callId: 'c2', toolName: 'dmt_create', args: { title: 'x', weight: 0 } } });
  assert.equal(smallResult.outcome, 'deny');
  assert.equal(largeResult.outcome, 'deny');
  assert.deepEqual(largeResult.matched, smallResult.matched);
  assert.equal(largeResult.trace.evaluatedCount, smallResult.trace.evaluatedCount);
  assert.equal(largeResult.trace.evaluatedCount, 1);
  assert.equal(largeResult.trace.selectedRuleIds.length, 1);
  assert.equal(largeHarness.serial, 1);

  const run = async (compiled, rounds) => {
    const engineHarness = createHarness({ ruleSet: compiled.document });
    const samples = [];
    let pending = null;
    for (let i = 0; i < rounds; i += 1) {
      const request = engineHarness.nextRequest({ trigger: 'tools/pre-execute', scope, toolCall: { callId: 'call-' + i, toolName: 'dmt_create', args: { title: 'x', weight: 0 } } });
      const start = performance.now();
      const result = await engineHarness.engine.evaluate(request);
      const elapsed = performance.now() - start;
      assert.equal(result.trace.evaluatedCount, 1);
      assert.equal(result.trace.selectedRuleIds.length, 1);
      if (i >= 20) samples.push(elapsed);
    }
    samples.sort((a, b) => a - b);
    return { samples, avg: samples.reduce((sum, value) => sum + value, 0) / samples.length, p50: samples[Math.floor(samples.length * 0.5)], p95: samples[Math.floor(samples.length * 0.95)], max: samples.at(-1), pending };
    void pending;
  };
  const smallStats = await run(smallCompiled, 160);
  const largeStats = await run(largeCompiled, 160);
  assert.ok(smallStats.samples.length === 140 && largeStats.samples.length === 140);
  assert.ok(largeStats.p50 < smallStats.p50 * 4 + 2, JSON.stringify({ smallStats, largeStats }));
});
