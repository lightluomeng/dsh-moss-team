import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { attachHost } from '../adapter/host-plugin.js';
import { FailClosedError } from '../adapter/errors.js';

class FakeHarnessError extends Error { constructor(message, code, options = undefined) { super(message, options); this.name = 'HarnessError'; this.code = code; } }

test('hero restriction is applied on agent/pre-step, re-applied synchronously on turn/start from cached authority, and survives agent replacement without flapping', async () => {
  const handlers = new Map();
  const live = { agent: null };
  const ctx = {
    on(event, listener) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(listener); return () => {}; },
    get(name) { return name === 'agents' ? { get: (id) => (id === 's-leader' ? live.agent : undefined) } : undefined; },
  };
  const hero = {
    sessionId: 's-leader', teamId: 'team-a', role: 'leader', authorizable: true, code: 'authorizable',
    leaderMode: 'hero', leaderModeValid: true, leaderModeRevision: 1, toolPolicyRevision: 1, leaderEpoch: 1,
    commanderWhitelist: ['dmt_*', 'tdb_recall'], heroToolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents'], visibleFixedTools: ['dmt_list'],
  };
  const client = {
    async authorityStatus() { return hero; },
    async decideHook() { return { protocolVersion: '1.0', outcome: 'continue', actions: [], effects: [], extensions: {} }; },
    async observeHook() { return { protocolVersion: '1.0', outcome: 'continue', actions: [], effects: [], extensions: {} }; },
    async postBatch() { return { protocolVersion: '1.0', outcome: 'continue' }; },
    async callTool() { return { ok: true, result: { ok: true, data: {} } }; },
  };
  const state = await attachHost(ctx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, spoolPath: path.join(os.tmpdir(), 'moss-pre-step-' + Math.random().toString(36).slice(2) + '.jsonl'), budgetMs: 1000, resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }) });
  const preStep = handlers.get('agent/pre-step')?.find((fn) => fn.name === 'mossContextInject');
  assert.equal(typeof preStep, 'function');
  const turnStart = handlers.get('turn/start')?.[0];
  assert.equal(typeof turnStart, 'function');
  const makeAgent = () => {
    const calls = [];
    let lifted = 0;
    return {
      calls,
      get lifted() { return lifted; },
      agent: { session: { id: 's-leader' }, ctx: { tools: { restrict(filter) { calls.push(filter); return () => { lifted += 1; }; } } } },
    };
  };
  const a1 = makeAgent();
  live.agent = a1.agent;
  const next = async () => ({ kind: 'continue', messages: [] });
  const first = await preStep({ turn: 1, sessionId: 's-leader' }, next);
  assert.equal(first.kind, 'continue');
  assert.equal(a1.calls.length, 1, 'restriction must be applied during pre-step, before any tool call');
  assert.deepEqual(a1.calls[0].deny, ['team_member', 'send_message', 'wait_agent', 'list_agents']);
  assert.equal(Object.prototype.hasOwnProperty.call(a1.calls[0], 'allow'), false);
  await preStep({ turn: 1, sessionId: 's-leader' }, next);
  assert.equal(a1.calls.length, 1, 'same agent and policy must not re-apply');
  assert.equal(a1.lifted, 0);

  const a2 = makeAgent();
  live.agent = a2.agent;
  turnStart({ agent: a2.agent });
  assert.equal(a2.calls.length, 1, 'cached authority restricts the replacement agent synchronously during turn/start, before tool capture');
  assert.deepEqual(a2.calls[0].deny, ['team_member', 'send_message', 'wait_agent', 'list_agents']);
  assert.equal(a1.lifted, 1, 'previous agent instance restriction is released');
  assert.equal(a2.lifted, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(a2.calls.length, 1, 'follow-up async refresh reuses the same restriction');
  assert.equal(state.leaderSurface.applied.size, 1, 'only the live agent instance keeps an active restriction');
  await assert.rejects(() => state.leaderSurface.assertAllowed('s-leader', 'list_agents', a2.agent), (e) => e instanceof FailClosedError && e.code === 'hero-tool-forbidden');
  state.dispose();
});
