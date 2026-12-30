import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachHost, extractLocalPaths, unattachedLocalPaths } from '../adapter/host-plugin.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';
import { PORTS } from '../constraint/spec.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(15);
  }
  return predicate();
}

async function harness({ teamId = 'team-m335', coop = 'off', attachments = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m335-'));
  const listeners = new Map();
  const fetchCalls = [];
  const suggestCalls = [];
  const followups = [];
  const agent = {
    id: 'sid-lead', name: 'leader', status: 'idle',
    session: { id: 'sid-lead', header: { id: 'sid-lead', name: 'leader' }, seq: 1, deriveMessages: () => [], readEvents: async () => [] },
    ctx: {
      reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined },
      get: (service) => service === 'tokenMeter' ? { async measure() { return { totalTokens: 1 }; }, async contextPressure() { return { contextWindow: 1000 }; } } : undefined,
      tools: { restrict() { return () => {}; } },
    },
    followup(message) { followups.push(message); },
  };
  const ctx = {
    on(event, listener) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(listener); return () => {}; },
    tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) { if (name === 'agents') return { list: () => [agent], get: (id) => id === 'sid-lead' ? agent : undefined }; return undefined; },
    logger: { warn() {} },
  };
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    fetchCalls.push({ path: parsed.pathname, query: parsed.search, method: options.method });
    if (parsed.pathname.endsWith('/collaboration') && options.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ teamId, rosterRevision: 3, leader: { leaderEpoch: 2 }, members: [] }) };
    }
    if (parsed.pathname.endsWith('/settings/coop')) {
      return { ok: true, status: 200, json: async () => (coop === 'on' ? { status: 'on' } : { enabled: false }) };
    }
    if (parsed.pathname.endsWith('/constraint/snapshot')) {
      return { ok: true, status: 200, json: async () => ({
        ok: true, teamId,
        board: { actionableCount: 0, inProgressCount: 0, unassignedInProgressCount: 0, revision: 1 },
        discussion: { available: true, hasActiveRound: false, roundRevision: 0, total: 0, pending: 0, awaitingLeader: 0 },
        inProgressByAssignee: {},
        ...(attachments ? { attachments } : {}),
      }) };
    }
    if (parsed.pathname.endsWith('/members/ready-to-rest') && options.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, readyToRest: false, membershipRevision: 1, rosterRevision: 3, leaderEpoch: 2 }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const client = {
    async decideHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(e) { return { protocolVersion: '1.0', requestId: e.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    baseUrl: 'http://127.0.0.1:1', ownerToken: 'owner-test-token-not-real', ownerSessionId: 'sid-lead', fetchImpl,
    bindings: [{ sessionId: 'sid-lead', teamId, role: 'leader' }],
    constraintStateDir: dir,
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: undefined },
    constraintHostServices: { suggestAttachPaths: async (args) => { suggestCalls.push(args); return { status: 'applied', result: { advisory: true, suggestionCount: args.paths.length } }; } },
    spoolPath: path.join(dir, 'spool.jsonl'), maxAttempts: 1,
  });
  const emitSession = async (event) => { for (const listener of listeners.get('session/event') ?? []) await listener(agent.session, event); };
  const emitHook = async (hookName, ...args) => { for (const listener of listeners.get(hookName) ?? []) await listener(...args); };
  return {
    state, agent, fetchCalls, suggestCalls, followups, emitSession, emitHook,
    cleanup() { state.dispose(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('m335 compact timeout budget allows real LLM summarization and host wires replay-safe recovery', async () => {
  const descriptor = PORTS.get('moss.context.compact@1');
  assert.ok(descriptor.timeoutMsDefault >= 120000, 'default=' + descriptor.timeoutMsDefault);
  assert.ok(descriptor.timeoutMsMax >= descriptor.timeoutMsDefault, 'max=' + descriptor.timeoutMsMax);
  const h = await harness();
  try {
    assert.equal(h.state.constraintHost.receiptStore.state.policyFor('moss.context.compact'), 'replay-safe');
  } finally { h.cleanup(); }
});

test('m335 rule7 unanswered-member counts DSH 0.4 agent/inbox/spliced agent-message events for leader and remembers first turn', async () => {
  for (const order of ['during-turn', 'before-turn-start']) {
    const h = await harness();
    try {
      if (order === 'during-turn') {
        await h.emitSession({ type: 'turn/start', seq: 1, data: { turn: 1 } });
        await sleep(30);
        await h.emitSession({ type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-step', inserted: [{ id: 'msg-1', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sid-dev' } }] } });
        await sleep(30);
      } else {
        await h.emitSession({ type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-step', inserted: [{ id: 'msg-1', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sid-dev' } }] } });
        await sleep(30);
        await h.emitSession({ type: 'turn/start', seq: 2, data: { turn: 1 } });
      }
      assert.equal(await waitFor(() => (h.state.constraintProjectionTracker.get('sid-lead')?.receivedMemberMessages ?? 0) >= 1), true, order);
      await h.emitSession({ type: 'turn/end', seq: 3, data: { turn: 1 } });
      assert.equal(await waitFor(() => h.followups.some((m) => JSON.stringify(m).includes('成员消息'))), true, order + ' ' + JSON.stringify(h.followups));
    } finally { h.cleanup(); }
  }
});

test('m335 rule8 coop nonuser-decision maps successful submit/accept results to coop event fields and skips scenario delivery submit to user', async () => {
  const h = await harness({ coop: 'on' });
  try {
    const exec = { agent: h.agent, name: 'dmt_submit', arguments: { taskId: 'm1' }, callId: 'call-1' };
    await h.emitHook('tools/post-execute', exec, { ok: true, result: { commandId: 'c1', taskId: 'm1', flow: 'scenario', stage: 'delivery', status: 'todo' } }, undefined);
    await h.emitSession({ type: 'turn/start', seq: 1, data: { turn: 1 } });
    await sleep(30);
    await h.emitSession({ type: 'turn/end', seq: 2, data: { turn: 1 } });
    await sleep(80);
    assert.equal(h.followups.some((m) => JSON.stringify(m).includes('协作模式')), false, 'scenario delivery submit targets user: ' + JSON.stringify(h.followups));
    await h.emitHook('tools/post-execute', { ...exec, callId: 'call-2' }, { ok: true, result: { commandId: 'c2', taskId: 'm2', flow: 'imp', stage: 'review', status: 'todo' } }, undefined);
    await h.emitSession({ type: 'turn/start', seq: 3, data: { turn: 2 } });
    await sleep(30);
    await h.emitSession({ type: 'turn/end', seq: 4, data: { turn: 2 } });
    assert.equal(await waitFor(() => h.followups.some((m) => JSON.stringify(m).includes('协作模式'))), true, JSON.stringify(h.followups));
  } finally { h.cleanup(); }
});

test('m335 rule12 extracts local paths from leader final markdown, queries host attachments and suggests only unattached paths', async () => {
  const attached = { available: true, complete: true, attachedCount: 1, items: [{ attachmentId: 'att-1', taskId: 'm1', name: 'attached.md', mime: 'text/plain', size: 10, version: 1, status: 'ready' }] };
  const h = await harness({ attachments: attached });
  try {
    await h.emitSession({ type: 'turn/start', seq: 1, data: { turn: 1 } });
    await sleep(30);
    await h.emitSession({ type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '报告已生成：D:\\DEV\\work\\report.md；另见 C:\\Temp\\attached.md 和 `D:\\DEV\\work\\notes.md` 以及 https://example.com/a/b' }] } } });
    await sleep(30);
    await h.emitSession({ type: 'turn/end', seq: 3, data: { turn: 1 } });
    assert.equal(await waitFor(() => h.suggestCalls.length === 1), true, JSON.stringify(h.followups));
    assert.deepEqual(h.suggestCalls[0].paths, ['D:\\DEV\\work\\report.md', 'D:\\DEV\\work\\notes.md']);
    const snapshotCalls = h.fetchCalls.filter((call) => call.path.endsWith('/constraint/snapshot'));
    assert.ok(snapshotCalls.some((call) => call.query === '?includeAttachments=1'), JSON.stringify(snapshotCalls));
  } finally { h.cleanup(); }
});

test('m335 local path extraction ignores URLs and matches attachments by basename', () => {
  assert.deepEqual(extractLocalPaths('see https://example.com/a/b and D:\\x\\y.md, plus /var/tmp/z.log'), ['D:\\x\\y.md', '/var/tmp/z.log']);
  assert.deepEqual(unattachedLocalPaths(['D:\\x\\y.md', '/var/tmp/z.log'], [{ name: 'Y.MD' }]), ['/var/tmp/z.log']);
});
