import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRules, createHarness, makeLeaderScope, makeRequest } from './support/constraint-fixtures.mjs';
import { sealRuleSet, compileRuleSet, canonicalRuleSetHash } from '../constraint/rule-set.js';
import { createConstraintEngine } from '../constraint/engine.js';
import { FakePortHost, createFakeStore, PortError } from '../constraint/ports.js';
import { InMemoryReceiptStore, InMemoryThrottleStore } from '../constraint/state.js';
import { makeLeaderScope as leaderScope } from './support/constraint-fixtures.mjs';
import { resolveParams } from '../constraint/values.js';
import { spawnSync } from 'node:child_process';

const baseRule = (overrides = {}) => ({
  ruleId: 'moss.test.probe-rule', ruleVersion: '1.0.0', trigger: 'tools/pre-execute', scope: { roles: ['leader'] },
  when: { compare: { field: 'toolCall.toolName', op: 'eq', value: 'dmt_summary' } },
  disposition: 'continue', severity: 'info', reasonCode: 'PROBE_OK',
  actions: [{ actionId: 'restrict', type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: 'PROBE_RESTRICT' }, idempotencyKey: 'probe:${request.requestId}' }],
  autoExecutable: true, params: {}, ...overrides,
});
const authoritySnapshotFor = (compiled) => ({ valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'policy-r7', configRevision: compiled.configRevision ?? 4 });

test('m170 B1: deny count/consecutive missing item fields fail-closed MISSING_FIELD, non-deny not_evaluated', async () => {
  for (const when of [
    { count: { over: 'projection.history.items', where: { compare: { field: 'item.outcome', op: 'eq', value: 'error' } }, op: 'gte', value: 1 } },
    { consecutive: { over: 'projection.history.items', where: { compare: { field: 'item.outcome', op: 'eq', value: 'error' } }, orderBy: 'seq', count: 1 } },
  ]) {
    const denyRule = baseRule({ ruleId: 'moss.test.count-deny', when, disposition: 'deny', severity: 'high', reasonCode: 'COUNT_DENY', actions: [] });
    const h = createHarness({ ruleSet: makeRules([denyRule]) });
    const result = await h.send({ trigger: 'tools/pre-execute', projection: { history: { items: [{}] } }, toolCall: { callId: 'c-missing', toolName: 'dmt_summary', args: {} } });
    assert.equal(result.outcome, 'error');
    assert.equal(result.error.code, 'MISSING_FIELD');
    assert.equal(result.actions.length, 0);
    assert.equal(h.engine.portHost.portLog.length, 0);
    const warnRule = { ...denyRule, ruleId: 'moss.test.count-warn', disposition: 'warn', fallback: { onMissingFields: 'not_evaluated' } };
    const h2 = createHarness({ ruleSet: makeRules([warnRule]) });
    const warnResult = await h2.send({ trigger: 'tools/pre-execute', projection: { history: { items: [{}] } }, toolCall: { callId: 'c-missing-2', toolName: 'dmt_summary', args: {} } });
    assert.equal(warnResult.outcome, 'continue');
    assert.ok(warnResult.skipped.some((item) => item.ruleId === 'moss.test.count-warn' && item.reason === 'not_evaluated' && item.missing.length > 0));
    assert.equal(warnResult.actions.length, 0);
  }
});

test('m170 B2: idempotency/action/port templates reject non-whitelisted variables and never leak tool args or payload', async () => {
  const rules = makeRules([
    baseRule({ ruleId: 'moss.test.key-leak', actions: [{ actionId: 'restrict', type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: 'PROBE_RESTRICT' }, idempotencyKey: 'leak:${toolCall.args.secret}' }] }),
    baseRule({ ruleId: 'moss.test.param-leak', actions: [{ actionId: 'restrict', type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: '${toolCall.args.secret}' }, idempotencyKey: 'ok:${request.requestId}' }] }),
  ]);
  const h = createHarness({ ruleSet: rules });
  const secret = 'TOP_SECRET_123';
  const result = await h.send({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-leak', toolName: 'dmt_summary', args: { secret } } });
  assert.equal(result.outcome, 'continue');
  assert.equal(result.actions.every((item) => item.status !== 'applied'), true);
  assert.equal(result.actions.every((item) => item.reasonCode === 'ACTION_RESOLUTION_ERROR'), true);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(h.engine.portHost.portLog).includes(secret), false);
  assert.equal(h.engine.portHost.portLog.length, 0);
  const compiled = h.ruleSet;
  for (const key of ['${projection.timer.revision}', '${projection.member.membershipRevision}', '${projection.context.contextRevision}', '${projection.coop.eventKind}', '${projection.coop.turnId}', '${rule.ruleId}:${scope.teamId}:${request.eventId}']) {
    assert.doesNotThrow(() => compileRuleSet(makeRules([baseRule({ ruleId: 'moss.test.key-safe', actions: [{ actionId: 'restrict', type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: 'SAFE' }, idempotencyKey: key }] })])));
  }
  void compiled;
});

test('m170 B3: trace evidence redacts projection prompt/free text while retaining typed metadata', async () => {
  const rule = baseRule({ ruleId: 'moss.test.evidence-redact', when: { compare: { field: 'projection.context.prompt', op: 'eq', value: 'PROBE_EXPECTED' } }, disposition: 'warn', actions: [] });
  const h = createHarness({ ruleSet: makeRules([rule]) });
  const secret = 'TOP_SECRET_PROMPT_BODY';
  const result = await h.send({ trigger: 'tools/pre-execute', projection: { context: { prompt: secret, toolResultCount: 2 } }, toolCall: { callId: 'c-ev', toolName: 'dmt_summary', args: {} } });
  assert.equal(result.outcome, 'continue');
  assert.equal(JSON.stringify(result).includes(secret), false);
  const traceRule = result.trace.rules.find((item) => item.ruleId === 'moss.test.evidence-redact');
  const evidence = traceRule.evidence.find((item) => item.field === 'projection.context.prompt');
  assert.equal(evidence.actual.redacted, true);
  assert.equal(evidence.actual.type, 'string');
  assert.equal(evidence.actual.length, secret.length);
});

test('m170 B4: receipt and throttle capacity reservations fail before any port side effect', async () => {
  const h = createHarness({ ruleSet: makeRules([baseRule({ ruleId: 'moss.test.receipt-full' })]) });
  h.engine.receiptStore = new InMemoryReceiptStore({ maxEntries: 1 });
  const r1 = await h.send({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-rf-1', toolName: 'dmt_summary', args: {} } });
  assert.equal(r1.actions[0].status, 'applied');
  assert.equal(h.engine.portHost.portLog.length, 1);
  const r2 = await h.send({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-rf-2', toolName: 'dmt_summary', args: {} } });
  assert.equal(r2.outcome, 'error');
  assert.equal(r2.error.code, 'RECEIPT_STORE_FULL');
  assert.equal(r2.actions.length, 0);
  assert.equal(h.engine.portHost.portLog.length, 1);
  assert.equal(h.engine.receiptStore.records.size, 1);
  assert.equal(h.engine.receiptStore.reservedKeys.size, 0);
  assert.equal(h.engine.portHost.store.restrictions.length, 1);

  const throttleHarness = createHarness({ ruleSet: makeRules([baseRule({ ruleId: 'moss.test.throttle-full', cooldown: { key: '${rule.ruleId}:${scope.teamId}', ms: 60000 } })]) });
  throttleHarness.engine.throttleStore = new InMemoryThrottleStore({ maxBuckets: 0 });
  const full = await throttleHarness.send({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-tf', toolName: 'dmt_summary', args: {} } });
  assert.equal(full.outcome, 'error');
  assert.equal(full.error.code, 'THROTTLE_STORE_FULL');
  assert.equal(throttleHarness.engine.portHost.portLog.length, 0);
  assert.equal(throttleHarness.engine.portHost.store.restrictions.length, 0);
});

test('m170 B5: candidate/matched/action/warning limits fail closed before any port call, never truncate side effects', async () => {
  const many = Array.from({ length: 260 }, (_, index) => baseRule({ ruleId: 'moss.test.many-' + String(index).padStart(3, '0'), actions: [{ actionId: 'restrict', type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: 'PROBE' }, idempotencyKey: 'many:${rule.ruleId}' }] }));
  const h = createHarness({ ruleSet: makeRules(many) });
  const r = await h.send({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-many', toolName: 'dmt_summary', args: {} } });
  assert.equal(r.outcome, 'error');
  assert.equal(r.error.code, 'POLICY_LIMIT_EXCEEDED');
  assert.equal(h.engine.portHost.portLog.length, 0);
  assert.equal(r.actions.length, 0);
  assert.equal(r.matched.length, 0);

  const burst = Array.from({ length: 10 }, (_, ri) => baseRule({
    ruleId: 'moss.test.burst-' + ri,
    actions: Array.from({ length: 32 }, (_, ai) => ({ actionId: 'a' + ai, type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: 'PROBE_BURST' }, idempotencyKey: 'burst:${rule.ruleId}:${action.actionId}' })),
  }));
  const h2 = createHarness({ ruleSet: makeRules(burst) });
  const r2 = await h2.send({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-burst', toolName: 'dmt_summary', args: {} } });
  assert.equal(r2.outcome, 'error');
  assert.equal(r2.error.code, 'POLICY_LIMIT_EXCEEDED');
  assert.equal(h2.engine.portHost.portLog.length, 0);
  assert.equal(r2.actions.length, 0);
});

test('m170 B6: authoritySnapshot is mandatory and complete; forged request authority rejected even when snapshot omitted', async () => {
  const compiled = compileRuleSet(makeRules());
  const engineNoSnapshot = createConstraintEngine({ compiledRuleSet: compiled, sleep: async () => {} });
  const forged = makeRequest(compiled, {
    trigger: 'tools/pre-execute', scope: leaderScope(),
    authority: { valid: true, authoritySeq: 999999, leaderEpoch: 3, leaderMode: 'hero', ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'untrusted-r999', configRevision: 4 },
    toolCall: { callId: 'c-auth', toolName: 'dmt_create', args: { weight: 0, title: 'x' } },
  });
  const result = await engineNoSnapshot.evaluate(forged);
  assert.equal(result.outcome, 'error');
  assert.equal(result.error.code, 'AUTHORITY_INVALID');
  assert.equal(result.actions.length, 0);
  assert.equal(engineNoSnapshot.portHost.portLog.length, 0);
  const h = createHarness();
  const mismatched = await h.engine.evaluate(makeRequest(h.ruleSet, { trigger: 'tools/pre-execute', scope: leaderScope(), authority: forged.authority, toolCall: forged.toolCall }));
  assert.equal(mismatched.outcome, 'error');
  assert.ok(['AUTHORITY_STALE', 'AUTHORITY_INVALID'].includes(mismatched.error.code));
  assert.equal(h.engine.portHost.portLog.length, 0);
  for (const missing of ['authoritySeq', 'leaderEpoch', 'leaderMode', 'ruleSetRevision', 'ruleSetSourceHash', 'policyRevision', 'configRevision']) {
    const partial = { ...authoritySnapshotFor(compiled) };
    delete partial[missing];
    const engine = createConstraintEngine({ compiledRuleSet: compiled, authoritySnapshot: partial, sleep: async () => {} });
    const out = await engine.evaluate(makeRequest(compiled, { trigger: 'tools/pre-execute', scope: leaderScope(), toolCall: forged.toolCall }));
    assert.equal(out.error.code, 'AUTHORITY_INVALID', missing);
  }
});

test('m170 B7: config param overrides reject wrong types/nested keys with JSON pointer', () => {
  const rule = baseRule({ ruleId: 'moss.test.param-type', when: { compare: { field: 'toolCall.toolName', op: 'eq', value: 'none' } }, actions: [], params: { limit: 3, table: { developer: 8 } } });
  const doc = sealRuleSet({ schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: 'moss.probe.v1', rules: [rule] });
  const makeConfig = (params) => ({ protocolVersion: '1.0', teamId: 'team-a', configRevision: 1, ruleSetRevision: doc.ruleSetRevision, overrides: [{ ruleId: 'moss.test.param-type', params }] });
  assert.throws(() => compileRuleSet(doc, { config: makeConfig({ limit: 'NOT_A_NUMBER' }) }), (error) => error.code === 'RULE_COMPILE_ERROR' && error.details.errors.some((item) => item.code === 'INVALID_PARAM_OVERRIDE' && item.pointer === '/overrides/0/params/limit'));
  assert.throws(() => compileRuleSet(doc, { config: makeConfig({ table: { developer: 'eight' } }) }), (error) => error.details.errors.some((item) => item.pointer === '/overrides/0/params/table/developer'));
  assert.throws(() => compileRuleSet(doc, { config: makeConfig({ table: { outsider: 3 } }) }), (error) => error.details.errors.some((item) => item.code === 'UNDECLARED_PARAM_OVERRIDE' && item.pointer === '/overrides/0/params/table/outsider'));
  const compiled = compileRuleSet(doc, { config: makeConfig({ limit: 5, table: { developer: 2 } }) });
  assert.equal(compiled.rules[0].params.limit, 5);
  assert.equal(compiled.rules[0].params.table.developer, 2);
});

test('regressions: shadow ignores existing throttle, timeout passes AbortSignal/deadline, fake scope/boundary/expiry, fingerprint excludes transport and keys have metadata/collision safety', async () => {
  const normal = createHarness();
  const leader = makeLeaderScope({ sessionId: 's-shadow-cooldown', agentId: 'a-shadow-cooldown' });
  const projection = { turn: { receivedMemberMessages: 1, repliedToMember: false, boardChanged: false } };
  await normal.send({ trigger: 'turn/end', scope: leader, projection });
  const shadowConfig = { protocolVersion: '1.0', teamId: 'team-a', configRevision: 3, ruleSetRevision: normal.ruleSet.ruleSetRevision, overrides: [{ ruleId: 'moss.attention.leader.unanswered-member', shadow: true }] };
  const shadow = createHarness({ config: shadowConfig });
  shadow.engine.throttleStore.restore(normal.engine.throttleStore.snapshot());
  const shadowResult = await shadow.send({ trigger: 'turn/end', scope: { ...leader, turnId: 2 }, occurredAtMs: 1766500000000 + 1000, projection });
  const shadowRule = shadowResult.trace.rules.find((item) => item.ruleId === 'moss.attention.leader.unanswered-member');
  assert.equal(shadowRule.status, 'shadow_matched');
  assert.equal(shadowResult.matched.includes('moss.attention.leader.unanswered-member'), false);
  assert.equal(shadowResult.skipped.some((item) => item.reason.startsWith('suppressed_')), false);
  assert.equal(shadow.engine.portHost.portLog.length, 0);

  const timeoutRule = baseRule({ ruleId: 'moss.test.timeout-signal', actions: [{ actionId: 'restrict', type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: 'TIMEOUT_PROBE' }, idempotencyKey: 'timeout:${request.requestId}', timeoutMs: 15 }] });
  const timeoutHarness = createHarness({ ruleSet: makeRules([timeoutRule]) });
  let captured;
  timeoutHarness.engine.portHost = { execute: async (...args) => { captured = args[3]; return new Promise(() => {}); }, portLog: [] };
  const timeoutResult = await timeoutHarness.send({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-timeout', toolName: 'dmt_summary', args: {} } });
  assert.equal(timeoutResult.actions[0].status, 'timeout');
  assert.equal(timeoutResult.actions[0].reasonCode, 'HOST_TIMEOUT');
  assert.equal(captured.signal.aborted, true);
  assert.equal(captured.deadlineMs, captured.nowMs + 15);
  assert.equal(timeoutResult.actions[0].retryable, true);
  assert.equal(timeoutHarness.engine.receiptStore.records.size, 0);

  const store = createFakeStore();
  const host = new FakePortHost({ store });
  const req = makeRequest(shadow.ruleSet, { trigger: 'context/prepare', scope: makeLeaderScope({ roleScope: 'developer', sessionId: 's-dev', agentId: 'a-dev', memberId: 'm-dev' }), projection: {} });
  await assert.rejects(() => host.execute('moss.context.pruneToolResults', 1, { roleScope: 'analyst', keepTurns: 8, contextRevision: 1, reasonCode: 'PRUNE' }, { request: req, idempotencyKey: 'p1', receiptId: 'r1', nowMs: 1, attempt: 1 }), (error) => error.code === 'PORT_SCOPE_MISMATCH');
  await host.execute('moss.context.pruneToolResults', 1, { roleScope: 'developer', keepTurns: 8, contextRevision: 1, reasonCode: 'PRUNE' }, { request: req, idempotencyKey: 'p2', receiptId: 'r2', nowMs: 1, attempt: 1 });
  assert.equal(store.prunes[0].sessionId, 's-dev');
  assert.equal(store.prunes[0].agentId, 'a-dev');
  await assert.rejects(() => host.execute('moss.attach.suggestPaths', 1, { paths: ['../outside'], evidence: {}, advisory: true }, { request: req, idempotencyKey: 'a1', receiptId: 'r3', nowMs: 1, attempt: 1 }), (error) => error.code === 'PORT_BOUNDARY_REJECTED');
  await host.execute('moss.attach.suggestPaths', 1, { paths: ['src/app.js'], evidence: {}, advisory: true }, { request: req, idempotencyKey: 'a2', receiptId: 'r4', nowMs: 1, attempt: 1 });
  await host.execute('moss.tool.restrict', 1, { denyTools: ['read'], reasonCode: 'R1' }, { request: req, idempotencyKey: 't1', receiptId: 'r5', nowMs: 1, attempt: 1 });
  assert.equal(store.restrictions[0].expiresAtTurnRevision, 1);
  const nextReq = { ...req, scope: { ...req.scope, turnRevision: 2 } };
  assert.equal(host.activeRestrictions(req.scope).length, 1);
  assert.deepEqual(host.activeRestrictions(nextReq.scope), []);
  assert.equal(store.restrictions.length, 0);
  await host.execute('moss.tool.restrict', 1, { denyTools: ['write'], reasonCode: 'R2', expiresAtTurnRevision: 2 }, { request: nextReq, idempotencyKey: 't2', receiptId: 'r6', nowMs: 1, attempt: 1 });
  assert.deepEqual(store.restrictions[0].denyTools, ['write']);

  const replayHarness = createHarness();
  const firstReq = replayHarness.nextRequest({ trigger: 'turn/end', scope: leader, projection: { turn: { receivedMemberMessages: 1, repliedToMember: true, boardChanged: false } } });
  const first = await replayHarness.engine.evaluate(firstReq);
  const replayed = await replayHarness.engine.evaluate({ ...firstReq, transport: { kind: 'mock' } });
  assert.equal(first.replayed, false);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.source, 'cache-replay');

  assert.notEqual(InMemoryReceiptStore.key('a|b', 't', 1, 'k'), InMemoryReceiptStore.key('a', 't', 1, 'b|k'));
  const throttle = new InMemoryThrottleStore();
  const rule = { ruleId: 'moss.test.meta', ruleVersion: '1.0.0', cooldown: { key: 'k', ms: 1000 }, dedupe: undefined };
  const meta1 = { ruleSetRevision: 'r1', leaderEpoch: 1 };
  const meta2 = { ruleSetRevision: 'r2', leaderEpoch: 1 };
  assert.notEqual(throttle.bucketKeys(rule, 'outer', 1, 'k', undefined, meta1)[0], throttle.bucketKeys(rule, 'outer', 1, 'k', undefined, meta2)[0]);
});

test('m171 R1: receipt idempotency is stable across ruleSetRevision and leaderEpoch; throttle remains revision/epoch scoped', async () => {
  const doc1 = makeRules([baseRule({ ruleId: 'moss.test.rev-stable', actions: [{ actionId: 'restrict', type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: 'PROBE_RESTRICT' }, idempotencyKey: 'stable:${request.eventId}' }] })]);
  const doc2raw = structuredClone(doc1);
  doc2raw.ruleSetRevision = 'moss.test.v2';
  const doc2 = sealRuleSet(doc2raw);
  const h1 = createHarness({ ruleSet: doc1 });
  const h2 = createHarness({ ruleSet: doc2 });
  h2.engine.receiptStore = h1.engine.receiptStore;
  h2.engine.portHost = h1.engine.portHost;
  const first = await h1.send({ trigger: 'tools/pre-execute', eventId: 'evt-stable-1', toolCall: { callId: 'c-rev-1', toolName: 'dmt_summary', args: {} } });
  assert.equal(first.actions[0].status, 'applied');
  const second = await h2.send({ trigger: 'tools/pre-execute', eventId: 'evt-stable-1', toolCall: { callId: 'c-rev-2', toolName: 'dmt_summary', args: {} } });
  assert.equal(second.actions[0].status, 'replayed');
  assert.equal(second.actions[0].receiptId, first.actions[0].receiptId);
  assert.equal(h1.engine.portHost.portLog.length, 1);
  assert.equal(h1.engine.receiptStore.records.size, 1);

  const h3 = createHarness({ ruleSet: doc2, authoritySnapshot: { valid: true, authoritySeq: 77, leaderEpoch: 4, leaderMode: 'normal', ruleSetRevision: doc2.ruleSetRevision, ruleSetSourceHash: doc2.sourceHash, policyRevision: 'policy-r7', configRevision: 4 } });
  h3.engine.receiptStore = h1.engine.receiptStore;
  h3.engine.portHost = h1.engine.portHost;
  const scope = leaderScope();
  const epochReq = makeRequest(h3.ruleSet, {
    trigger: 'tools/pre-execute', scope, identity: { kind: 'leader', roleScope: 'leader', sessionId: scope.sessionId, agentId: scope.agentId, memberId: scope.memberId, leaderEpoch: 4 },
    authority: { valid: true, authoritySeq: 77, leaderEpoch: 4, leaderMode: 'normal', ruleSetRevision: doc2.ruleSetRevision, ruleSetSourceHash: doc2.sourceHash, policyRevision: 'policy-r7', configRevision: 4 },
    requestId: 'req-epoch-replay', eventId: 'evt-stable-1', seq: 1, toolCall: { callId: 'c-rev-3', toolName: 'dmt_summary', args: {} },
  });
  const third = await h3.engine.evaluate(epochReq);
  assert.equal(third.actions[0].status, 'replayed');
  assert.equal(h1.engine.portHost.portLog.length, 1);
  assert.equal(h1.engine.receiptStore.records.size, 1);

  const throttleDoc1 = makeRules([baseRule({ ruleId: 'moss.test.rev-throttle', cooldown: { key: '${rule.ruleId}:${scope.teamId}', ms: 60000 }, actions: [{ actionId: 'notify', type: 'moss.notify.send', version: 1, params: { target: { kind: 'leader', id: 'leader' }, reasonCode: 'PROBE', templateId: 'probe.template' }, idempotencyKey: 'notify:${request.eventId}' }] })]);
  const throttleDoc2raw = structuredClone(throttleDoc1);
  throttleDoc2raw.ruleSetRevision = 'moss.test.v2';
  const throttleDoc2 = sealRuleSet(throttleDoc2raw);
  const th1 = createHarness({ ruleSet: throttleDoc1 });
  const th2 = createHarness({ ruleSet: throttleDoc2 });
  th2.engine.throttleStore = th1.engine.throttleStore;
  await th1.send({ trigger: 'tools/pre-execute', eventId: 'evt-th-1', toolCall: { callId: 'c-th-1', toolName: 'dmt_summary', args: {} } });
  const th2Result = await th2.send({ trigger: 'tools/pre-execute', eventId: 'evt-th-2', toolCall: { callId: 'c-th-2', toolName: 'dmt_summary', args: {} } });
  assert.equal(th2Result.actions[0].status, 'applied');
  assert.equal(th1.engine.throttleStore.buckets.size, 2);
});

test('m171 R2: concurrent same idempotency key across scopes executes at most once; throttle state remains scope isolated', async () => {
  const rule = baseRule({ ruleId: 'moss.test.concurrent-shared', actions: [{ actionId: 'notify', type: 'moss.notify.send', version: 1, params: { target: { kind: 'leader', id: 'leader' }, reasonCode: 'PROBE_NOTIFY', templateId: 'probe.template' }, idempotencyKey: 'shared-key' }] });
  const h = createHarness({ ruleSet: makeRules([rule]) });
  const originalExecute = h.engine.portHost.execute.bind(h.engine.portHost);
  h.engine.portHost.execute = async (...args) => { await new Promise((resolve) => setTimeout(resolve, 30)); return originalExecute(...args); };
  const makeConcurrent = (suffix, overrides = {}) => {
    const scope = { ...leaderScope(), sessionId: 's-conc-' + suffix, agentId: 'a-conc-' + suffix, memberId: 'm-conc-' + suffix };
    return makeRequest(h.ruleSet, { trigger: 'tools/pre-execute', requestId: 'req-conc-' + suffix, eventId: 'evt-conc-' + suffix, seq: 1, scope, toolCall: { callId: 'c-conc-' + suffix, toolName: 'dmt_summary', args: {} }, ...overrides });
  };
  const aReq = makeConcurrent('a');
  const bReq = makeConcurrent('b');
  const [ra, rb] = await Promise.all([h.engine.evaluate(aReq), h.engine.evaluate(bReq)]);
  const results = [ra, rb];
  assert.equal(results.filter((item) => item.outcome === 'error' && item.error.code === 'IDEMPOTENCY_IN_FLIGHT').length, 1);
  assert.equal(results.filter((item) => item.actions.some((action) => action.status === 'applied')).length, 1);
  assert.equal(h.engine.portHost.portLog.length, 1);
  assert.equal(h.engine.portHost.store.notifications.length, 1);
  assert.equal(h.engine.receiptStore.records.size, 1);
  assert.equal(h.engine.receiptStore.reservedKeys.size, 0);
  const loser = ra.outcome === 'error' && ra.error.code === 'IDEMPOTENCY_IN_FLIGHT' ? { result: ra, request: aReq } : { result: rb, request: bReq };
  assert.equal(loser.result.error.retryable, true);
  const retried = await h.engine.evaluate(loser.request);
  assert.equal(retried.error, undefined);
  assert.equal(retried.actions[0].status, 'replayed');
  assert.equal(h.engine.portHost.portLog.length, 1);
  assert.equal(h.engine.portHost.store.notifications.length, 1);
  assert.equal(h.engine.receiptStore.records.size, 1);

  const throttleRule = baseRule({ ruleId: 'moss.test.concurrent-throttle', cooldown: { key: 'shared-cd', ms: 60000 }, actions: [{ actionId: 'notify', type: 'moss.notify.send', version: 1, params: { target: { kind: 'leader', id: 'leader' }, reasonCode: 'PROBE_NOTIFY', templateId: 'probe.template' }, idempotencyKey: 'notify:${scope.sessionId}:${request.eventId}' }] });
  const ht = createHarness({ ruleSet: makeRules([throttleRule]) });
  const makeThrottleReq = (suffix) => {
    const scope = { ...leaderScope(), sessionId: 's-th-' + suffix, agentId: 'a-th-' + suffix, memberId: 'm-th-' + suffix };
    return makeRequest(ht.ruleSet, { trigger: 'tools/pre-execute', requestId: 'req-th-' + suffix, eventId: 'evt-th-' + suffix, seq: 1, scope, toolCall: { callId: 'c-th-' + suffix, toolName: 'dmt_summary', args: {} } });
  };
  const [ta, tb] = await Promise.all([ht.engine.evaluate(makeThrottleReq('a')), ht.engine.evaluate(makeThrottleReq('b'))]);
  assert.equal(ta.outcome, 'continue');
  assert.equal(tb.outcome, 'continue');
  assert.equal(ta.actions[0].status, 'applied');
  assert.equal(tb.actions[0].status, 'applied');
  assert.equal(ht.engine.portHost.store.notifications.length, 2);
  assert.equal(ht.engine.throttleStore.buckets.size, 2);
});

test('m171 R3: action $field uses explicit safe projection whitelist and rejects conversation/messages/history/attachments raw data', async () => {
  const roots = { projection: { context: { conversation: { privateNote: 'TOP_SECRET_CONVERSATION' } }, attachments: { unattachedPaths: ['src/app.js'] } }, scope: { teamId: 'team-a', roleScope: 'leader' }, rule: { params: { limit: 3 } } };
  assert.throws(() => resolveParams({ evidence: { $field: 'projection.context.conversation' } }, roots, { strictActionParams: true }), (error) => error.code === 'ACTION_RESOLUTION_ERROR');
  assert.throws(() => resolveParams({ evidence: { $field: 'projection.roster.members' } }, roots, { strictActionParams: true }), (error) => error.code === 'ACTION_RESOLUTION_ERROR');
  assert.deepEqual(resolveParams({ paths: { $field: 'projection.attachments.unattachedPaths' }, limit: { $field: 'rule.params.limit' }, role: { $field: 'scope.roleScope' } }, roots, { strictActionParams: true }), { paths: ['src/app.js'], limit: 3, role: 'leader' });
  const rule = baseRule({ ruleId: 'moss.test.action-field-leak', actions: [{ actionId: 'suggest', type: 'moss.attach.suggestPaths', version: 1, params: { paths: ['src/app.js'], evidence: { $field: 'projection.context.conversation' }, advisory: true }, idempotencyKey: 'suggest:${request.requestId}' }] });
  const h = createHarness({ ruleSet: makeRules([rule]) });
  const secret = 'TOP_SECRET_CONVERSATION';
  const result = await h.send({ trigger: 'tools/pre-execute', projection: { context: { conversation: { privateNote: secret } } }, toolCall: { callId: 'c-suggest', toolName: 'dmt_summary', args: {} } });
  assert.equal(result.outcome, 'continue');
  assert.equal(['skipped', 'failed'].includes(result.actions[0].status), true);
  assert.equal(result.actions[0].reasonCode, 'ACTION_RESOLUTION_ERROR');
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(h.engine.portHost.store).includes(secret), false);
  assert.equal(h.engine.portHost.portLog.length, 0);
});

test('m172 C1: toolRestrict expiry is cleared on new turnId even with same or lower revision', async () => {
  const store = createFakeStore();
  const host = new FakePortHost({ store });
  const ruleSet = makeRules();
  const scope = makeLeaderScope({ turnId: 1, turnRevision: 1 });
  const req = makeRequest(ruleSet, { trigger: 'tools/pre-execute', scope, toolCall: { callId: 'c1', toolName: 'dmt_summary', args: {} } });
  await host.execute('moss.tool.restrict', 1, { denyTools: ['read'], reasonCode: 'TURN1' }, { request: req, idempotencyKey: 'turn1', receiptId: 'r1', nowMs: 1, attempt: 1 });
  assert.equal(store.restrictions[0].turnId, 1);
  assert.deepEqual(host.activeRestrictions(scope).map((item) => item.denyTools), [['read']]);
  const newTurnSameRevision = { ...scope, turnId: 2, turnRevision: 1 };
  assert.deepEqual(host.activeRestrictions(newTurnSameRevision), []);
  assert.equal(store.restrictions.length, 0);
  await host.execute('moss.tool.restrict', 1, { denyTools: ['read'], reasonCode: 'TURN2' }, { request: { ...req, scope: newTurnSameRevision }, idempotencyKey: 'turn2', receiptId: 'r2', nowMs: 2, attempt: 1 });
  assert.equal(store.restrictions[0].turnId, 2);
  assert.deepEqual(host.activeRestrictions({ ...newTurnSameRevision, turnId: 3, turnRevision: 1 }), []);
  assert.equal(store.restrictions.length, 0);
});

test('m172 C2: timeout keeps event loop alive for hung port and external AbortSignal cancels action promptly', async () => {
  const fixturesUrl = new URL('./support/constraint-fixtures.mjs', import.meta.url).href;
  const ruleSetUrl = new URL('../constraint/rule-set.js', import.meta.url).href;
  const engineUrl = new URL('../constraint/engine.js', import.meta.url).href;
  const childCode = `
import { makeRules } from ${JSON.stringify(fixturesUrl)};
import { sealRuleSet, compileRuleSet } from ${JSON.stringify(ruleSetUrl)};
import { createConstraintEngine } from ${JSON.stringify(engineUrl)};
const rule = { ruleId: 'moss.test.c2-hung', ruleVersion: '1.0.0', trigger: 'tools/pre-execute', scope: { roles: ['leader'] }, when: { compare: { field: 'toolCall.toolName', op: 'eq', value: 'dmt_summary' } }, disposition: 'continue', severity: 'info', reasonCode: 'C2_HUNG', actions: [{ actionId: 'x', type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: 'C2_HUNG' }, idempotencyKey: 'c2:\${request.requestId}', timeoutMs: 30 }], autoExecutable: true, params: {} };
const doc = sealRuleSet({ schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: 'moss.test.c2', rules: [rule] });
const compiled = compileRuleSet(doc);
const snapshot = { valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: doc.ruleSetRevision, ruleSetSourceHash: doc.sourceHash, policyRevision: 'policy-r7', configRevision: 0 };
const engine = createConstraintEngine({ compiledRuleSet: compiled, authoritySnapshot: snapshot, portHost: { execute: () => new Promise(() => {}) } });
const request = { protocolVersion: '1.0', engine: 'moss-team/constraint-engine', requestId: 'req-c2', eventId: 'evt-c2', trigger: 'tools/pre-execute', occurredAtMs: 1766500000000, seq: 1, scope: { teamId: 'team-a', roleScope: 'leader', rootSessionId: 's', parentSessionId: null, sessionId: 's', agentId: 'a', memberId: 'm', turnId: 1, turnRevision: 1 }, identity: { kind: 'leader', roleScope: 'leader', sessionId: 's', agentId: 'a', memberId: 'm', leaderEpoch: 3 }, authority: { valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: doc.ruleSetRevision, ruleSetSourceHash: doc.sourceHash, policyRevision: 'policy-r7', configRevision: 0 }, capabilities: { engineProtocolVersion: '1.0', supports: [{ type: 'moss.tool.restrict', version: 1 }] }, toolCall: { callId: 'c', toolName: 'dmt_summary', args: {} }, payload: {}, projection: {} };
const result = await engine.evaluate(request);
console.log(JSON.stringify({ outcome: result.outcome, status: result.actions[0]?.status, reason: result.actions[0]?.reasonCode }));
`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const childOutput = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(childOutput.status, 'timeout');
  assert.equal(childOutput.reason, 'HOST_TIMEOUT');

  const rule = baseRule({ ruleId: 'moss.test.external-abort', actions: [{ actionId: 'x', type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: 'ABORT_PROBE' }, idempotencyKey: 'abort:${request.requestId}', timeoutMs: 500 }] });
  const h = createHarness({ ruleSet: makeRules([rule]) });
  let captured;
  h.engine.portHost = { execute: async (...args) => { captured = args[3]; return new Promise(() => {}); }, portLog: [] };
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('caller cancelled')), 15);
  const start = performance.now();
  const result = await h.engine.evaluate(h.nextRequest({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-abort', toolName: 'dmt_summary', args: {} } }), { signal: controller.signal });
  const elapsed = performance.now() - start;
  assert.equal(result.actions[0].status, 'failed');
  assert.equal(result.actions[0].reasonCode, 'EXTERNAL_ABORT');
  assert.equal(captured.signal.aborted, true);
  assert.equal(elapsed < 1000, true);
  assert.equal(h.engine.receiptStore.records.size, 0);
});

test('m173 B1: activeRestrictions only expires same scope by turnId and preserves other scopes and legacy restrictions', async () => {
  const store = createFakeStore();
  const host = new FakePortHost({ store });
  const ruleSet = makeRules();
  const scopeA = makeLeaderScope({ teamId: 'team-a', sessionId: 's-scope-a', agentId: 'a-scope-a', memberId: 'm-scope-a', turnId: 1, turnRevision: 1 });
  const scopeB = makeLeaderScope({ teamId: 'team-a', sessionId: 's-scope-b', agentId: 'a-scope-b', memberId: 'm-scope-b', turnId: 1, turnRevision: 1 });
  const reqA = makeRequest(ruleSet, { trigger: 'tools/pre-execute', scope: scopeA, toolCall: { callId: 'ca', toolName: 'dmt_summary', args: {} } });
  const reqB = makeRequest(ruleSet, { trigger: 'tools/pre-execute', scope: scopeB, toolCall: { callId: 'cb', toolName: 'dmt_summary', args: {} } });
  await host.execute('moss.tool.restrict', 1, { denyTools: ['read'], reasonCode: 'A1' }, { request: reqA, idempotencyKey: 'a1', receiptId: 'r1', nowMs: 1, attempt: 1 });
  await host.execute('moss.tool.restrict', 1, { denyTools: ['write'], reasonCode: 'B1' }, { request: reqB, idempotencyKey: 'b1', receiptId: 'r2', nowMs: 1, attempt: 1 });
  const keyA = store.restrictions.find((item) => item.denyTools.includes('read')).scopeKey;
  assert.deepEqual(host.activeRestrictions({ ...scopeA, turnId: 2, turnRevision: 1 }), []);
  assert.equal(store.restrictions.length, 1);
  assert.deepEqual(store.restrictions[0].denyTools, ['write']);
  assert.deepEqual(host.activeRestrictions({ ...scopeB, turnId: 1, turnRevision: 1 }).map((item) => item.denyTools), [['write']]);
  store.restrictions.push({ scopeKey: keyA, denyTools: ['delete'], reasonCode: 'LEGACY', atMs: 0, expiresAtTurnRevision: 5 });
  const activeLegacy = host.activeRestrictions({ ...scopeA, turnId: 2, turnRevision: 1 });
  assert.deepEqual(activeLegacy.map((item) => item.denyTools), [['delete']]);
  assert.equal(store.restrictions.some((item) => item.reasonCode === 'LEGACY'), true);
  assert.equal(store.restrictions.some((item) => item.reasonCode === 'B1'), true);
  const reqA2 = makeRequest(ruleSet, { trigger: 'tools/pre-execute', scope: { ...scopeA, turnId: 2 }, toolCall: { callId: 'ca2', toolName: 'dmt_summary', args: {} } });
  await host.execute('moss.tool.restrict', 1, { denyTools: ['archive'], reasonCode: 'A2' }, { request: reqA2, idempotencyKey: 'a2', receiptId: 'r3', nowMs: 2, attempt: 1 });
  assert.equal(store.restrictions.some((item) => item.reasonCode === 'LEGACY'), true);
  assert.equal(store.restrictions.some((item) => item.reasonCode === 'B1'), true);
  assert.equal(store.restrictions.filter((item) => item.scopeKey === keyA).length, 2);
});

test('m173 B2: pre-aborted, between-action abort and retry backoff abort have zero new ports/receipts/reservations', async () => {
  const notifyRule = baseRule({ ruleId: 'moss.test.preabort-notify', cooldown: { key: '${rule.ruleId}:${scope.teamId}', ms: 60000 }, actions: [{ actionId: 'notify', type: 'moss.notify.send', version: 1, params: { target: { kind: 'leader', id: 'leader' }, reasonCode: 'PROBE', templateId: 'probe.template' }, idempotencyKey: 'notify:${request.requestId}', timeoutMs: 500 }] });
  const pre = createHarness({ ruleSet: makeRules([notifyRule]) });
  const controller = new AbortController();
  controller.abort(new Error('pre-cancelled'));
  const preResult = await pre.engine.evaluate(pre.nextRequest({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-pre', toolName: 'dmt_summary', args: {} } }), { signal: controller.signal });
  assert.equal(preResult.outcome, 'error');
  assert.equal(preResult.error.code, 'EXTERNAL_ABORT');
  assert.equal(preResult.actions.length, 0);
  assert.equal(pre.engine.portHost.portLog.length, 0);
  assert.equal(pre.engine.portHost.store.notifications.length, 0);
  assert.equal(pre.engine.receiptStore.records.size, 0);
  assert.equal(pre.engine.receiptStore.reservedKeys.size, 0);
  assert.equal(pre.engine.throttleStore.buckets.size, 0);
  assert.equal(pre.engine.throttleStore.reservedKeys.size, 0);

  const twoActions = baseRule({ ruleId: 'moss.test.between-actions-abort', actions: [
    { actionId: 'restrict', type: 'moss.tool.restrict', version: 1, params: { denyTools: ['read'], reasonCode: 'FIRST' }, idempotencyKey: 'first:${request.requestId}', timeoutMs: 500 },
    { actionId: 'notify', type: 'moss.notify.send', version: 1, params: { target: { kind: 'leader', id: 'leader' }, reasonCode: 'SECOND', templateId: 'probe.template' }, idempotencyKey: 'second:${request.requestId}', timeoutMs: 500 },
  ] });
  const between = createHarness({ ruleSet: makeRules([twoActions]) });
  const betweenController = new AbortController();
  const originalCommit = between.engine.receiptStore.commit.bind(between.engine.receiptStore);
  let calls = 0;
  between.engine.receiptStore.commit = (...args) => {
    const out = originalCommit(...args);
    calls += 1;
    if (calls === 1) betweenController.abort(new Error('abort between actions'));
    return out;
  };
  const betweenReq = between.nextRequest({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-between', toolName: 'dmt_summary', args: {} } });
  const betweenResult = await between.engine.evaluate(betweenReq, { signal: betweenController.signal });
  assert.equal(betweenResult.outcome, 'error');
  assert.equal(betweenResult.error.code, 'EXTERNAL_ABORT');
  assert.equal(betweenResult.actions.length, 1);
  assert.equal(betweenResult.actions[0].actionId, 'restrict');
  assert.equal(betweenResult.actions[0].status, 'applied');
  assert.equal(betweenResult.matched.includes('moss.test.between-actions-abort'), true);
  assert.equal(betweenResult.trace.rules.some((item) => item.ruleId === 'moss.test.between-actions-abort' && item.status === 'matched'), true);
  assert.equal(betweenResult.error.details.partial.completedReceipts.length, 1);
  assert.equal(betweenResult.error.details.partial.completedReceipts[0].actionId, 'restrict');
  assert.equal(betweenResult.error.details.partial.completedReceipts[0].receiptId, betweenResult.actions[0].receiptId);
  assert.equal(between.engine.portHost.portLog.length, 1);
  assert.equal(between.engine.portHost.store.notifications.length, 0);
  assert.equal(between.engine.portHost.store.restrictions.length, 1);
  assert.equal(between.engine.receiptStore.records.size, 1);
  assert.equal(between.engine.receiptStore.reservedKeys.size, 0);
  assert.equal(between.engine.throttleStore.reservedKeys.size, 0);
  const betweenRetry = await between.engine.evaluate(betweenReq);
  assert.equal(betweenRetry.outcome, 'continue');
  assert.equal(betweenRetry.actions[0].status, 'replayed');
  assert.equal(betweenRetry.actions[0].receiptId, betweenResult.actions[0].receiptId);
  assert.equal(betweenRetry.actions[1].status, 'applied');
  assert.equal(between.engine.portHost.portLog.length, 2);
  assert.equal(between.engine.portHost.store.notifications.length, 1);
  assert.equal(between.engine.receiptStore.records.size, 2);

  const retryRule = baseRule({ ruleId: 'moss.test.retry-backoff-abort', retry: { maxAttempts: 2, backoffMs: 120 }, actions: [{ actionId: 'notify', type: 'moss.notify.send', version: 1, params: { target: { kind: 'leader', id: 'leader' }, reasonCode: 'RETRY', templateId: 'probe.template' }, idempotencyKey: 'retry:${request.requestId}', timeoutMs: 500 }] });
  const retryHarness = createHarness({ ruleSet: makeRules([retryRule]), sleep: async (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
  let attempts = 0;
  retryHarness.engine.portHost.execute = async () => {
    attempts += 1;
    throw new PortError('HOST_UNAVAILABLE', 'busy', { retryable: true });
  };
  const retryController = new AbortController();
  setTimeout(() => retryController.abort(new Error('abort during backoff')), 10);
  const retryStart = performance.now();
  const retryResult = await retryHarness.engine.evaluate(retryHarness.nextRequest({ trigger: 'tools/pre-execute', toolCall: { callId: 'c-retry', toolName: 'dmt_summary', args: {} } }), { signal: retryController.signal });
  const retryElapsed = performance.now() - retryStart;
  assert.equal(retryResult.outcome, 'error');
  assert.equal(retryResult.error.code, 'EXTERNAL_ABORT');
  assert.equal(retryElapsed < 80, true, 'abort should cancel backoff promptly, elapsed=' + retryElapsed);
  assert.equal(retryResult.actions.length, 1);
  assert.equal(retryResult.actions[0].actionId, 'notify');
  assert.equal(retryResult.actions[0].status, 'failed');
  assert.equal(retryResult.actions[0].reasonCode, 'HOST_UNAVAILABLE');
  assert.equal(retryResult.actions[0].attempts, 1);
  assert.equal(retryResult.actions[0].retryable, true);
  assert.equal(retryResult.warnings.some((item) => item.code === 'HOST_UNAVAILABLE' && item.actionId === 'notify' && item.details.attempts === 1), true);
  assert.equal(retryResult.matched.includes('moss.test.retry-backoff-abort'), true);
  assert.equal(retryResult.trace.rules.some((item) => item.ruleId === 'moss.test.retry-backoff-abort'), true);
  assert.deepEqual(retryResult.error.details.partial.completedReceipts, []);
  assert.equal(attempts, 1);
  assert.equal(retryHarness.engine.portHost.portLog.length, 0);
  assert.equal(retryHarness.engine.receiptStore.records.size, 0);
  assert.equal(retryHarness.engine.receiptStore.reservedKeys.size, 0);
});
