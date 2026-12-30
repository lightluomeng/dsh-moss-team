import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HookForwarder } from '../adapter/hook-forwarder.js';
import { createContextPruneExecutor, PRUNE_HOOK, PRUNE_TEMPLATES, renderPrunePlaceholder } from '../adapter/context-prune.js';

const binding = { managed: true, teamId: 'team1', role: 'leader' };
const DECISION = 'prune-0123456789abcdef01234567';
const candidates = [
  { ref: 'msg:tool:1', toolName: 'dmt_list', producedTurn: 7, sizeBytes: 1200 },
  { ref: 'msg:tool:2', toolName: 'dmt_list', producedTurn: 6, sizeBytes: 900 },
  { ref: 'msg:tool:3', toolName: 'read', producedTurn: 1, sizeBytes: 20480 },
];
function pruneResponse(extra = {}) {
  return {
    protocolVersion: '1.0', requestId: 'r1', outcome: 'continue', source: 'orleans-authority', reasonCode: 'prune',
    authority: { authoritySeq: 2, leaderEpoch: 1 },
    actions: [
      { kind: 'moss.context.replaceToolResult', refs: ['msg:tool:2', 'msg:tool:3'], template: 'moss.pruned.tool-result.v1', version: 1, decisionId: DECISION, policyRevision: 0, reason: 'age>=keepTurns', reasons: [{ ref: 'msg:tool:2', toolName: 'dmt_list', producedTurn: 6, ageTurns: 1, keepTurns: 1 }, { ref: 'msg:tool:3', toolName: 'read', producedTurn: 1, ageTurns: 6, keepTurns: 5 }], required: true, decidedAtMs: 1000 },
      { kind: 'moss.context.pruneToolResults', decisionId: DECISION, refs: ['msg:tool:2', 'msg:tool:3'], policyRevision: 0, defaultTurns: 5, pruned: 2, kept: 1, generation: 0 },
    ],
    effects: [], extensions: { 'x-moss-context-prune': { decisionId: DECISION, policyRevision: 0, pruned: 2, kept: 1 } }, ...extra,
  };
}
function fakeForwarder(responses) {
  const calls = [];
  return { calls, async forwardDecision(hookName, options) { calls.push({ hookName, options }); return typeof responses === 'function' ? responses(hookName, options, calls.length) : responses; } };
}

test('Node context prune: reports candidates via context/prune hook and applies only Orleans replace actions with precise refs', async () => {
  const applied = [];
  const warnings = [];
  const executor = createContextPruneExecutor({ applyResult: (entry) => { applied.push(entry); }, onWarning: (code) => warnings.push(code) });
  const forwarder = fakeForwarder({ kind: 'continue', outcome: 'continue', response: pruneResponse() });
  const result = await executor.prune({ forwarder, sessionId: 's1', binding, turn: 7, candidates });
  assert.equal(forwarder.calls.length, 1);
  assert.equal(forwarder.calls[0].hookName, PRUNE_HOOK);
  assert.deepEqual(forwarder.calls[0].options.toolCall, { callId: 'context-prune-7', toolName: PRUNE_HOOK, args: { turn: 7, candidates } });
  assert.deepEqual(result.applied, ['msg:tool:2', 'msg:tool:3']);
  assert.equal(applied.length, 2);
  assert.equal(applied[0].ref, 'msg:tool:2');
  assert.equal(applied[0].decisionId, DECISION);
  assert.equal(applied[0].template, 'moss.pruned.tool-result.v1');
  assert.equal(applied[0].placeholder, PRUNE_TEMPLATES['moss.pruned.tool-result.v1']({ decisionId: DECISION, policyRevision: 0, toolName: 'dmt_list', producedTurn: 6, keepTurns: 1 }));
  assert.ok(applied[0].placeholder.includes(DECISION) && applied[0].placeholder.includes('dmt_list'));
  assert.equal(applied.some((entry) => entry.ref === 'msg:tool:1'), false, 'kept ref untouched');
  assert.equal(warnings.length, 0);
  assert.equal('defaultTurns' in executor || 'keepTurns' in executor, false);
});

test('Node context prune: replaying the same decision or already-replaced refs never double-applies', async () => {
  const applied = [];
  const warnings = [];
  const executor = createContextPruneExecutor({ applyResult: (entry) => applied.push(entry), onWarning: (code) => warnings.push(code) });
  const forwarder = fakeForwarder({ kind: 'continue', response: pruneResponse() });
  await executor.prune({ forwarder, sessionId: 's1', binding, turn: 7, candidates });
  const replay = await executor.prune({ forwarder, sessionId: 's1', binding, turn: 7, candidates });
  assert.deepEqual(replay.applied, []);
  assert.ok(replay.skipped.some((s) => s.reason === 'decision-already-applied'));
  assert.equal(applied.length, 2, 'no duplicate replacement');

  const other = createContextPruneExecutor({ applyResult: (entry) => applied.push(entry), onWarning: (code) => warnings.push(code) });
  const second = pruneResponse();
  second.actions[0] = { ...second.actions[0], decisionId: 'prune-bbbbbbbbbbbbbbbbbbbbbbbb', refs: ['msg:tool:1', 'msg:tool:1'] };
  await other.applyDecision(second, candidates);
  await other.applyDecision(second, candidates);
  assert.equal(applied.filter((e) => e.ref === 'msg:tool:1').length, 1, 'duplicate ref within/between replays applies once');
});

test('Node context prune: unknown/stale refs and unknown required template are ignored with warnings, never guessed', async () => {
  const applied = [];
  const warnings = [];
  const executor = createContextPruneExecutor({ applyResult: (entry) => applied.push(entry), onWarning: (code) => warnings.push(code) });
  const response = pruneResponse();
  response.actions[0] = { ...response.actions[0], refs: ['msg:tool:2', 'msg:unknown:9', 'msg:tool:3'] };
  const result = await executor.applyDecision(response, [candidates[0], candidates[1]]);
  assert.deepEqual(result.applied, ['msg:tool:2']);
  assert.ok(result.skipped.some((s) => s.ref === 'msg:unknown:9' && s.reason === 'ref-unknown-or-stale'));
  assert.equal(warnings.includes('context_prune_ref_ignored'), true);

  const tplWarnings = [];
  const tplApplied = [];
  const tplExec = createContextPruneExecutor({ applyResult: (entry) => tplApplied.push(entry), onWarning: (code) => tplWarnings.push(code) });
  const badTemplate = pruneResponse();
  badTemplate.actions[0] = { ...badTemplate.actions[0], template: 'moss.pruned.unknown.v9', required: true };
  const tplResult = await tplExec.applyDecision(badTemplate, candidates);
  assert.deepEqual(tplResult.applied, []);
  assert.equal(tplResult.failed[0].reason, 'template-unknown');
  assert.equal(tplWarnings.includes('context_prune_template_unknown'), true);
  assert.equal(tplApplied.length, 0);
  assert.equal(renderPrunePlaceholder('moss.pruned.unknown.v9', {}), null);
});

test('Node context prune: keep/no-action decision and non-continue kind never mutate; no local TTL fallback when Orleans unavailable or timing out', async () => {
  const applied = [];
  const warnings = [];
  const executor = createContextPruneExecutor({ applyResult: (entry) => applied.push(entry), onWarning: (code) => warnings.push(code) });
  const keep = await executor.prune({ forwarder: fakeForwarder({ kind: 'continue', response: { outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} } }), sessionId: 's', binding, turn: 30, candidates: [{ ref: 'm0', toolName: 'dmt_summary', producedTurn: 1 }] });
  assert.deepEqual(keep.applied, []);
  assert.equal(applied.length, 0, 'old candidates are not pruned locally when Orleans says keep');
  const deny = await executor.prune({ forwarder: fakeForwarder({ kind: 'deny', reason: 'x' }), sessionId: 's', binding, turn: 7, candidates });
  assert.deepEqual(deny.applied, []);
  assert.equal(warnings.includes('context_prune_not_continue'), true);

  const down = createContextPruneExecutor({ applyResult: (entry) => applied.push(entry), onWarning: (code) => warnings.push(code) });
  const forwarder = { async forwardDecision() { const e = new Error('down'); e.code = 'authority_unavailable'; e.retryable = true; throw e; } };
  const unavailable = await down.prune({ forwarder, sessionId: 's', binding, turn: 99, candidates: [{ ref: 'old:dmt_list', toolName: 'dmt_list', producedTurn: 1 }, { ref: 'old:read', toolName: 'read', producedTurn: 1 }] });
  assert.equal(unavailable.kept, true);
  assert.equal(unavailable.unavailable, true);
  assert.deepEqual(unavailable.applied, []);
  assert.equal(applied.length, 0, 'fail-safe keep: nothing replaced when Orleans is unavailable');
  assert.equal(warnings.filter((w) => w === 'context_prune_unavailable').length >= 1, true);

  const missingSurface = createContextPruneExecutor({ onWarning: (code) => warnings.push(code) });
  const res = await missingSurface.prune({ forwarder: fakeForwarder({ kind: 'continue', response: pruneResponse() }), sessionId: 's', binding, turn: 7, candidates });
  assert.equal(res.failed.some((f) => f.reason === 'surface-unavailable'), true);
  assert.equal(warnings.includes('context_prune_surface_unavailable'), true);
});

test('Node hook-forwarder validates prune action kinds and shapes (unknown kind -> fail closed, invalid prune action -> fail closed)', async () => {
  function clientReturning(response) { return { async decideHook(envelope) { return { ...response, requestId: envelope.requestId }; } }; }
  const forwarder = new HookForwarder({ client: clientReturning(pruneResponse()), now: () => 1000 });
  const ok = await forwarder.forwardDecision(PRUNE_HOOK, { sessionId: 's1', binding, toolCall: { callId: 'c', toolName: PRUNE_HOOK, args: { turn: 7, candidates } } });
  assert.equal(ok.kind, 'continue');
  assert.equal(ok.response.actions.length, 2);

  const unknown = await assert.rejects(() => new HookForwarder({ client: clientReturning({ ...pruneResponse(), actions: [{ kind: 'moss.context.unknownAction', refs: ['x'] }] }), now: () => 1000 }).forwardDecision(PRUNE_HOOK, { sessionId: 's1', binding, toolCall: { callId: 'c', toolName: PRUNE_HOOK, args: {} } }), (e) => true);
  void unknown;
  await assert.rejects(() => new HookForwarder({ client: clientReturning({ ...pruneResponse(), actions: [{ kind: 'moss.context.replaceToolResult', refs: [], template: 'moss.pruned.tool-result.v1', version: 1, decisionId: DECISION, required: true }] }), now: () => 1000 }).forwardDecision(PRUNE_HOOK, { sessionId: 's1', binding, toolCall: { callId: 'c', toolName: PRUNE_HOOK, args: {} } }), () => true);
  await assert.rejects(() => new HookForwarder({ client: clientReturning({ ...pruneResponse(), actions: [{ kind: 'moss.context.replaceToolResult', refs: ['r'], template: 'moss.pruned.evil', version: 1, decisionId: DECISION, required: true }] }), now: () => 1000 }).forwardDecision(PRUNE_HOOK, { sessionId: 's1', binding, toolCall: { callId: 'c', toolName: PRUNE_HOOK, args: {} } }), () => true);
});

test('Node context prune source has no local pruning policy (no TTL/defaultTurns/keepTurns constants, no dmt_* rule regex, no timers)', () => {
  const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'adapter', 'context-prune.js'), 'utf8');
  for (const forbidden of ['defaultTurns', 'everyTurns', 'setTimeout', 'setInterval', 'dmt_summary', 'dmt_list', 'dmt_detail', 'dmt_archivable', 'dmt_board_maintain']) assert.equal(src.includes(forbidden), false, forbidden);
  assert.equal(/\/\^?dmt_/.test(src), false);
  assert.equal(/keepTurns\s*[:=]\s*\d/.test(src), false, 'no local turn threshold literal');
  assert.ok(src.includes(PRUNE_HOOK));
});
