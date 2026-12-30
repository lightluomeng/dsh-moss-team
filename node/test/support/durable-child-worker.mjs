import fs from 'node:fs';
import path from 'node:path';
import { createDurableConstraintState } from '../../constraint/durable-state.js';
import { createConstraintEngine } from '../../constraint/engine.js';
import { compileRuleSet, sealRuleSet } from '../../constraint/rule-set.js';
import { makeRequest, ALL_CAPABILITIES } from './constraint-fixtures.mjs';

const [mode, dataDir, root] = process.argv.slice(2);
const NOW = 1766500000000;
const notify = mode.includes('notify');
const ruleId = notify ? 'moss.test.durable.notify' : 'moss.test.durable.timer';
const action = notify ? {
  actionId: 'send', type: 'moss.notify.send', version: 1,
  params: { target: { kind: 'leader', id: 'leader' }, reasonCode: 'DURABLE_NOTIFY', templateId: 'durable.notify.v1' },
  idempotencyKey: 'durable:${rule.ruleId}:${scope.teamId}:fixed', timeoutMs: 500,
} : {
  actionId: 'sync', type: 'moss.timer.sync', version: 1,
  params: { desired: 'active', reasonCode: 'DURABLE_TIMER', evidence: {} },
  idempotencyKey: 'durable:${rule.ruleId}:${scope.teamId}:fixed', timeoutMs: 500,
};
const rule = {
  ruleId, ruleVersion: '1.0.0', title: 'Durable process recovery probe', trigger: 'turn/end', scope: { roles: ['leader'] }, priority: 10,
  when: { compare: { field: 'projection.turn.receivedMemberMessages', op: 'gte', value: 1 } },
  disposition: 'warn', severity: 'medium', reasonCode: 'DURABLE_PROBE', autoExecutable: true, params: {}, actions: [action],
  ...(notify ? {} : { cooldown: { key: '${rule.ruleId}:${scope.teamId}', ms: 60000 } }),
};
const document = sealRuleSet({ schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: 'moss.test.durable.v1', rules: [rule] });
const compiled = compileRuleSet(document);
const authority = { valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal', ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash, policyRevision: 'policy-durable', configRevision: compiled.configRevision ?? 4 };
const state = createDurableConstraintState({ dataDir, now: () => NOW });
const marker = path.join(root, `${mode}.marker`);
const effectsFile = path.join(root, notify ? 'notify-effects.jsonl' : 'timer-effects.jsonl');
const writtenKeys = () => fs.existsSync(effectsFile) ? fs.readFileSync(effectsFile, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line).key) : [];
let portCalls = 0;
const portHost = {
  async execute(type, version, params, context) {
    portCalls += 1;
    if (mode === 'before-effect') {
      fs.writeFileSync(marker, JSON.stringify({ stage: 'inflight-before-port-effect', pid: process.pid, type }) + '\n');
      while (true) {}
    }
    if (writtenKeys().includes(context.idempotencyKey)) return { status: 'noop', result: { deduplicated: true } };
    fs.appendFileSync(effectsFile, JSON.stringify({ key: context.idempotencyKey, type, receiptId: context.receiptId, pid: process.pid }) + '\n');
    return { status: 'applied', result: { applied: true, effect: type } };
  },
};
if (mode === 'after-reservation') {
  const original = state.receiptStore.beginAttempt.bind(state.receiptStore);
  state.receiptStore.beginAttempt = (...args) => {
    fs.writeFileSync(marker, JSON.stringify({ stage: 'reserved-before-begin-attempt', pid: process.pid }) + '\n');
    while (true) {}
  };
  void original;
}
if (mode === 'after-effect-before-commit' || mode === 'notify-after-effect-before-commit') {
  state.receiptStore.commit = () => {
    fs.writeFileSync(marker, JSON.stringify({ stage: 'effect-observed-before-receipt-commit', pid: process.pid }) + '\n');
    while (true) {}
  };
}
if (mode === 'after-receipt-before-throttle') {
  state.throttleStore.commit = () => {
    fs.writeFileSync(marker, JSON.stringify({ stage: 'receipt-committed-before-throttle-commit', pid: process.pid }) + '\n');
    while (true) {}
  };
}
const engine = createConstraintEngine({ compiledRuleSet: compiled, authoritySnapshot: authority, durableState: state, portHost, now: () => NOW });
const request = makeRequest(compiled, { requestId: 'req-durable-process-1', eventId: 'evt-durable-process-1', seq: 1, authority, projection: { turn: { receivedMemberMessages: 1 } }, supports: ALL_CAPABILITIES.map(item => ({ ...item })) });
const result = await engine.evaluate(request);
const stats = state.stats();
state.close();
process.stdout.write(JSON.stringify({
  mode, outcome: result.outcome, source: result.source, replayed: result.replayed, matched: result.matched,
  skipped: result.skipped.map(item => ({ ruleId: item.ruleId, reason: item.reason })),
  actions: result.actions.map(item => ({ actionId: item.actionId, status: item.status, reasonCode: item.reasonCode, receiptId: item.receiptId ?? null })),
  errorCode: result.error?.code ?? null, portCalls, effects: writtenKeys().length, stats,
}) + '\n');
