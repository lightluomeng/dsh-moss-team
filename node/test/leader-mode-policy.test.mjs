import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { attachHost } from '../adapter/host-plugin.js';
import { normalizeAuthority, evaluateLeaderTool, restrictAllowList, createLeaderModeSurface } from '../adapter/leader-mode-policy.js';
import { FailClosedError } from '../adapter/errors.js';

class FakeHarnessError extends Error { constructor(message, code, options = undefined) { super(message, options); this.name = 'HarnessError'; this.code = code; } }
const tempDir = () => path.join(os.tmpdir(), 'moss-leader-policy-' + Math.random().toString(36).slice(2));
const leaderBinding = { managed: true, teamId: 'team-a', role: 'leader' };
const memberBinding = { managed: true, teamId: 'team-a', role: 'member', memberId: 'm-1' };

function authority(extra = {}) {
  return {
    sessionId: 's-leader', teamId: 'team-a', role: 'leader', authorizable: true, code: 'authorizable',
    leaderMode: 'normal', leaderModeValid: true, leaderModeRevision: 1, toolPolicyRevision: 1, leaderEpoch: 1,
    commanderWhitelist: ['dmt_*', 'tdb_recall'], heroToolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents'],
    visibleFixedTools: ['dmt_list', 'dmt_create', 'dmt_arrange'], ...extra,
  };
}

test('leader mode policy: normal allows everything, commander uses Host whitelist and blocks run_code, hero uses Host blacklist', () => {
  const normal = normalizeAuthority(authority());
  assert.equal(evaluateLeaderTool(normal, 'team_member').allowed, true);
  assert.equal(evaluateLeaderTool(normal, 'run_code').allowed, true);
  assert.equal(evaluateLeaderTool(normal, 'dmt_list').allowed, true);

  const commander = normalizeAuthority(authority({ leaderMode: 'commander', visibleFixedTools: ['dmt_list', 'dmt_create'] }));
  assert.equal(evaluateLeaderTool(commander, 'dmt_list').allowed, true);
  assert.equal(evaluateLeaderTool(commander, 'tdb_recall').allowed, true);
  assert.equal(evaluateLeaderTool(commander, 'team_member').code, 'commander-tool-forbidden');
  assert.equal(evaluateLeaderTool(commander, 'run_code').code, 'commander-run-code-forbidden');
  assert.equal(evaluateLeaderTool(commander, 'run_code').allowed, false);

  const hero = normalizeAuthority(authority({ leaderMode: 'hero', visibleFixedTools: ['dmt_list', 'dmt_create'] }));
  for (const banned of ['team_member', 'send_message', 'wait_agent', 'list_agents']) {
    const v = evaluateLeaderTool(hero, banned);
    assert.equal(v.allowed, false, banned);
    assert.equal(v.code, 'hero-tool-forbidden');
  }
  assert.equal(evaluateLeaderTool(hero, 'dmt_create').allowed, true);
  assert.equal(evaluateLeaderTool(hero, 'dmt_list').allowed, true);
  assert.equal(evaluateLeaderTool(hero, 'run_code').allowed, true);
  assert.equal(evaluateLeaderTool(hero, 'read').allowed, true);
  assert.equal(evaluateLeaderTool(hero, 'dmt_arrange').allowed, true);
});

test('leader mode policy fails closed on invalid mode, non-authorizable snapshot, malformed policy or missing authority; members unaffected', () => {
  assert.equal(evaluateLeaderTool(null, 'dmt_list').code, 'authority_unavailable');
  const invalid = normalizeAuthority(authority({ leaderMode: 'hero', leaderModeValid: false }));
  assert.equal(invalid.leaderMode, 'invalid');
  assert.equal(evaluateLeaderTool(invalid, 'dmt_list').code, 'leader_mode_state_invalid');
  const stale = normalizeAuthority(authority({ authorizable: false, code: 'authority_stale' }));
  assert.equal(evaluateLeaderTool(stale, 'dmt_list').code, 'authority_stale');
  const staleDenied = normalizeAuthority(authority({ authorizable: false, code: 'denied' }));
  assert.equal(evaluateLeaderTool(staleDenied, 'dmt_list').allowed, false);
  const badWhitelist = normalizeAuthority(authority({ leaderMode: 'commander', commanderWhitelist: null }));
  assert.equal(evaluateLeaderTool(badWhitelist, 'dmt_list').code, 'authority_unknown');
  const badBlacklist = normalizeAuthority(authority({ leaderMode: 'hero', heroToolBlacklist: null }));
  assert.equal(evaluateLeaderTool(badBlacklist, 'dmt_list').code, 'authority_unknown');
  const member = normalizeAuthority({ sessionId: 's-leader', teamId: 'team-a', role: 'member', authorizable: true, leaderMode: 'hero', leaderModeValid: true, heroToolBlacklist: ['dmt_list'] });
  assert.equal(evaluateLeaderTool(member, 'dmt_archive').allowed, true);
  assert.equal(restrictAllowList(member, ['a']), null);
});

test('leader mode restrict list derives from Host policy and inherited tool names', () => {
  const inherited = ['dmt_list', 'dmt_create', 'dmt_arrange', 'team_member', 'send_message', 'read', 'run_code', 'bash'];
  assert.equal(restrictAllowList(normalizeAuthority(authority()), inherited), null);
  const commander = restrictAllowList(normalizeAuthority(authority({ leaderMode: 'commander', commanderWhitelist: ['dmt_*', 'tdb_recall', 'read', 'run_code'] })), inherited);
  assert.deepEqual(commander, ['dmt_list', 'dmt_create', 'dmt_arrange', 'read']);
  const hero = restrictAllowList(normalizeAuthority(authority({ leaderMode: 'hero' })), inherited);
  assert.deepEqual(hero, ['dmt_list', 'dmt_create', 'dmt_arrange', 'read', 'run_code', 'bash']);
  assert.deepEqual(restrictAllowList(normalizeAuthority(authority({ leaderMode: 'hero', leaderModeValid: false })), inherited), []);
  assert.deepEqual(restrictAllowList(normalizeAuthority(authority({ leaderMode: 'commander', commanderWhitelist: null })), inherited), []);
});

test('leader mode surface applies restrict, re-applies on mode change, lifts on normal and degrades without restrict api', async () => {
  let current = authority({ leaderMode: 'commander', commanderWhitelist: ['dmt_*', 'tdb_recall'] });
  const warnings = [];
  const surface = createLeaderModeSurface({ getAuthority: async () => current, onWarning: (code) => warnings.push(code), inheritedNamesOf: () => ['dmt_list', 'dmt_create', 'team_member', 'read'] });
  const calls = [];
  let lifted = 0;
  const agent = { session: { id: 's-leader' }, ctx: { tools: { restrict(filter) { calls.push(filter); return () => { lifted += 1; }; } } } };
  await surface.sync(agent);
  assert.deepEqual(calls[0], { allow: ['dmt_list', 'dmt_create'] });
  assert.equal(surface.counters.restricted, 1);
  await surface.sync(agent);
  assert.equal(calls.length, 1, 'same policy must reuse the applied restriction');
  current = authority({ leaderMode: 'hero', heroToolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange', 'dmt_create'] });
  await surface.sync(agent);
  assert.equal(Object.prototype.hasOwnProperty.call(calls[1], 'allow'), false);
  assert.deepEqual(calls[1].deny, ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange', 'dmt_create']);
  assert.equal(lifted, 1);
  await assert.rejects(() => surface.assertAllowed('s-leader', 'team_member'), (e) => e instanceof FailClosedError && e.code === 'hero-tool-forbidden');
  assert.equal((await surface.assertAllowed('s-leader', 'run_code')).allowed, true);
  current = authority({ leaderMode: 'normal' });
  await surface.sync(agent);
  assert.equal(lifted, 2);
  assert.equal(surface.counters.lifted, 1);
  assert.equal(surface.applied.size, 0);

  const degradedSurface = createLeaderModeSurface({ getAuthority: async () => authority({ leaderMode: 'commander' }), onWarning: (code) => warnings.push(code), inheritedNamesOf: () => ['dmt_list'] });
  const noRestrictAgent = { session: { id: 's-leader' }, ctx: { tools: {} } };
  const degraded = await degradedSurface.sync(noRestrictAgent);
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.reason, 'tools_restrict_unavailable');
  assert.equal(warnings.includes('leader_mode_restrict_failed'), true);
  // execution layer still denies even when visibility degrade happened
  await assert.rejects(() => degradedSurface.assertAllowed('s-leader', 'run_code'), (e) => e.code === 'commander-run-code-forbidden');

  const downSurface = createLeaderModeSurface({ getAuthority: async () => { throw new Error('down'); }, onWarning: (code) => warnings.push(code) });
  await assert.rejects(() => downSurface.assertAllowed('s-leader', 'dmt_list'), (e) => e.code === 'authority_unavailable' && e.retryable === true);
  assert.equal(warnings.includes('leader_mode_authority_unavailable'), true);
});

test('host plugin enforces leader mode at execution layer before forwarding and applies session restriction', async () => {
  const handlers = new Map();
  const ctx = { on(e, l) { handlers.set(e, l); return () => {}; } };
  const calls = { decide: 0, tool: 0 };
  let current = authority({ leaderMode: 'commander', commanderWhitelist: ['dmt_*', 'tdb_recall'] });
  const client = {
    async decideHook(env) { calls.decide += 1; return { protocolVersion: '1.0', requestId: env.requestId, outcome: 'continue', source: 'orleans-authority', reasonCode: 'allowed', actions: [], effects: [], extensions: {}, authority: { authoritySeq: 1, leaderEpoch: 1 } }; },
    async observeHook() { return { protocolVersion: '1.0', requestId: 'o', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async postBatch() { return { protocolVersion: '1.0', outcome: 'continue' }; },
    async callTool() { calls.tool += 1; return { ok: true, result: { ok: true, data: {} } }; },
    async authorityStatus(sid) { return sid === 's-member' ? { sessionId: 's-member', teamId: 'team-a', role: 'member', authorizable: true, code: 'authorizable', leaderMode: 'normal', leaderModeValid: true } : current; },
  };
  const state = await attachHost(ctx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, spoolPath: path.join(tempDir(), 'spool.jsonl'), budgetMs: 1000, resolveBinding: async () => leaderBinding });
  const pre = handlers.get('tools/pre-execute');
  const allowedRestrict = [];
  let lifted = 0;
  const agent = { session: { id: 's-leader' }, ctx: { tools: { restrict(filter) { allowedRestrict.push(filter); return () => { lifted += 1; }; } } } };
  const next = async () => ({ kind: 'allow' });
  const ok = await pre({ callId: 'c1', name: 'dmt_list', arguments: { x: 1, secret: 'not-in-audit' }, agent }, next);
  assert.equal(ok.kind, 'allow');
  assert.equal(calls.decide, 1);
  assert.ok(Array.isArray(allowedRestrict[0].allow));
  assert.ok(allowedRestrict[0].allow.includes('dmt_list'));
  assert.equal(allowedRestrict[0].allow.every((name) => name.startsWith('dmt_')), true);
  assert.equal(state.leaderSurface.counters.restricted, 1);

  await assert.rejects(() => pre({ callId: 'c2', name: 'run_code', arguments: {}, agent }, next), (e) => e.mossCode === 'commander-run-code-forbidden');
  await assert.rejects(() => pre({ callId: 'c3', name: 'team_member', arguments: {}, agent }, next), (e) => e.mossCode === 'commander-tool-forbidden');
  assert.equal(calls.decide, 1, 'Node execution layer rejects without forwarding to Host');

  await assert.rejects(() => state.toolExecutor('run_code', {}, { agent }), (e) => e.cause?.code === 'commander-run-code-forbidden' || e.code === 'commander-run-code-forbidden');
  assert.equal(calls.tool, 0);

  current = authority({ leaderMode: 'hero' });
  await assert.rejects(() => pre({ callId: 'c4', name: 'team_member', arguments: {}, agent }, next), (e) => e.mossCode === 'hero-tool-forbidden');
  assert.equal(calls.decide, 1);
  await handlers.get('tools/change')({});
  await new Promise((resolve) => setTimeout(resolve, 25));
  const heroFilter = allowedRestrict.at(-1);
  assert.equal(Object.prototype.hasOwnProperty.call(heroFilter, 'allow'), false);
  assert.ok(Array.isArray(heroFilter.deny));
  assert.ok(heroFilter.deny.includes('team_member'));
  assert.equal(heroFilter.deny.includes('dmt_arrange'), false);
  assert.equal(heroFilter.deny.includes('dmt_create'), false);
  const heroAllowed = await pre({ callId: 'c5', name: 'dmt_create', arguments: {}, agent }, next);
  assert.equal(heroAllowed.kind, 'allow');
  assert.equal(calls.decide, 2);

  // member sessions are unaffected by the leader's hero blacklist
  const memberOk = await pre({ callId: 'c6', name: 'team_member', arguments: {}, agent: { session: { id: 's-member' } } }, next);
  assert.equal(memberOk.kind, 'allow');
  state.dispose();
});
