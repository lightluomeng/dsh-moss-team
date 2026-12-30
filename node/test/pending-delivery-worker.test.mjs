import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPendingDeliveryWorker } from '../adapter/pending-delivery-worker.js';
import { createPromptBridge } from '../adapter/prompt-bridge.js';
import { attachHost } from '../adapter/host-plugin.js';

function fakeA6() {
  const requests = new Map();
  const client = {
    calls: [],
    beforeClaim: null,
    add(request) { requests.set(request.requestId, { attempts: 0, deliveryId: null, errorCode: null, ...request }); return requests.get(request.requestId); },
    get(requestId) { return requests.get(requestId); },
    async listPendingDeliveries({ teamId, limit, includeFailed = false, timeoutMs }) {
      this.calls.push({ op: 'list', teamId, limit, includeFailed, timeoutMs });
      return { items: [...requests.values()].filter(r => r.status === 'pending' || (includeFailed && r.status === 'failed')).slice(0, limit).map(r => structuredClone(r)) };
    },
    async getPendingRequest({ requestId }) {
      this.calls.push({ op: 'get', requestId });
      const r = requests.get(requestId);
      return r ? structuredClone(r) : null;
    },
    async claimPendingDelivery({ requestId, deliveryId, attempt }) {
      this.calls.push({ op: 'claim', requestId, deliveryId, attempt });
      const r = requests.get(requestId);
      if (!r) return null;
      if (this.beforeClaim) this.beforeClaim(r, { deliveryId, attempt });
      if (['delivered', 'cancelled', 'superseded'].includes(r.status)) return { ok: true, requestId, status: r.status, ignored: true, retained: false, attempts: r.attempts, deliveryId: r.deliveryId };
      if (attempt <= r.attempts) return { ok: true, requestId, status: r.status, ignored: true, retained: r.status === 'pending' || r.status === 'failed', attempts: r.attempts, deliveryId: r.deliveryId };
      if (r.status === 'failed') r.status = 'pending';
      r.attempts = attempt;
      r.deliveryId = deliveryId;
      r.errorCode = null;
      return { ok: true, requestId, status: 'pending', ignored: false, retained: true, attempts: attempt, deliveryId };
    },
    async recordDeliveryOutcome({ requestId, deliveryId, attempt, status, errorCode }) {
      this.calls.push({ op: 'outcome', requestId, deliveryId, attempt, status, errorCode });
      const r = requests.get(requestId);
      if (!r) throw Object.assign(new Error('not found'), { status: 404 });
      if (['delivered', 'cancelled', 'superseded'].includes(r.status)) return { ok: true, requestId, status: r.status, ignored: true, retained: false, attempts: r.attempts, deliveryId: r.deliveryId };
      if (r.deliveryId !== deliveryId || r.attempts !== attempt) return { ok: true, requestId, status: r.status, ignored: true, retained: r.status === 'pending' || r.status === 'failed', attempts: r.attempts, deliveryId: r.deliveryId };
      if (status === 'delivered') { r.status = 'delivered'; r.errorCode = null; r.updatedAtMs = this.clock ? this.clock() : (r.updatedAtMs ?? 0); }
      else if (status === 'failed') { r.status = 'failed'; r.errorCode = errorCode || null; r.updatedAtMs = this.clock ? this.clock() : (r.updatedAtMs ?? 0); }
      return { ok: true, requestId, status: r.status, ignored: false, retained: r.status === 'pending' || r.status === 'failed', attempts: r.attempts, deliveryId: r.deliveryId };
    },
  };
  return { client, requests };
}
function fakePrompt(handler = undefined) {
  const calls = [];
  return {
    calls,
    async sendPendingDiscussionNotification(request) {
      calls.push(request);
      if (handler) return handler(request, calls.length);
      return { accepted: true, requestId: `moss-prompt:${request.deliveryId}`, sourceKind: 'user' };
    },
  };
}

test('worker claims with deterministic deliveryId, sends a closed-template prompt, records outcome, and never resends delivered requests', async () => {
  const { client, requests } = fakeA6();
  client.add({ requestId: 'req-1', requestKey: 'k1', status: 'pending', action: 'prepare-discussion', kind: 'request', note: 'SECRET-NOTE-BODY' });
  const prompt = fakePrompt();
  let t = 1000;
  const worker = createPendingDeliveryWorker({ client, promptBridge: prompt, resolveLeaderSessionId: async team => team === 'team-a' ? 'sess-leader' : null, now: () => t, retryBaseMs: 100, maxAttempts: 3 });
  const summary = await worker.pollOnce({ teamId: 'team-a' });
  assert.equal(summary.status, 'polled');
  assert.equal(summary.processed, 1);
  assert.equal(prompt.calls.length, 1);
  assert.equal(prompt.calls[0].leaderSessionId, 'sess-leader');
  assert.equal(prompt.calls[0].deliveryId, 'req-1:1');
  assert.equal(prompt.calls[0].action, 'prepare-discussion');
  assert.equal(requests.get('req-1').status, 'delivered');
  assert.equal(requests.get('req-1').attempts, 1);
  assert.equal(requests.get('req-1').deliveryId, 'req-1:1');
  assert.deepEqual(client.calls.map(c => c.op), ['list', 'claim', 'get', 'outcome']);
  assert.equal(client.calls[1].deliveryId, 'req-1:1');
  assert.equal(client.calls[1].attempt, 1);
  assert.equal(client.calls[3].status, 'delivered');
  assert.equal(client.calls[3].errorCode, undefined);
  assert.deepEqual(worker.transportLog.map(x => x.outcome), ['claimed', 'delivered']);
  assert.doesNotMatch(JSON.stringify(worker.transportLog), /SECRET-NOTE-BODY/);
  assert.doesNotMatch(JSON.stringify(client.calls), /SECRET-NOTE-BODY/);
  t += 5000;
  const again = await worker.pollOnce({ teamId: 'team-a' });
  assert.equal(again.processed, 0);
  assert.equal(prompt.calls.length, 1);
});

test('two concurrent workers produce one prompt and loser observes ignored A6 claim', async () => {
  const { client, requests } = fakeA6();
  client.add({ requestId: 'req-race', status: 'pending', action: 'prepare-review', kind: 'request' });
  const prompt = fakePrompt();
  const make = () => createPendingDeliveryWorker({ client, promptBridge: prompt, resolveLeaderSessionId: async () => 'sess-leader', now: () => 1000 });
  const [a, b] = [make(), make()];
  const results = await Promise.all([a.pollOnce({ teamId: 'team-a' }), b.pollOnce({ teamId: 'team-a' })]);
  assert.equal(prompt.calls.length, 1);
  assert.equal(requests.get('req-race').status, 'delivered');
  assert.equal(requests.get('req-race').attempts, 1);
  const outcomes = [...a.transportLog, ...b.transportLog].map(x => x.outcome);
  assert.equal(outcomes.filter(x => x === 'delivered').length, 1);
  assert.equal(outcomes.filter(x => x === 'ignored').length, 1);
  assert.ok(results.some(item => item.results.some(x => x.outcome === 'ignored')));
});

test('failed send records failed outcome, retries at backoff with next attempt, and does not resurrect cancelled/superseded requests', async () => {
  const { client, requests } = fakeA6();
  client.add({ requestId: 'req-retry', status: 'pending', action: 'prepare-discussion', kind: 'request' });
  let failFirst = true;
  const prompt = fakePrompt(async (request) => {
    if (failFirst) { failFirst = false; throw Object.assign(new Error('host prompt unavailable'), { retryable: true }); }
    return { accepted: true, requestId: `moss-prompt:${request.deliveryId}`, sourceKind: 'user' };
  });
  let t = 1000;
  const worker = createPendingDeliveryWorker({ client, promptBridge: prompt, resolveLeaderSessionId: async () => 'sess-leader', now: () => t, retryBaseMs: 100, retryMaxMs: 1000, maxAttempts: 3 });
  await worker.pollOnce({ teamId: 'team-a' });
  assert.equal(requests.get('req-retry').status, 'failed');
  assert.equal(requests.get('req-retry').attempts, 1);
  assert.equal(prompt.calls.length, 1);
  t += 50;
  await worker.pollOnce({ teamId: 'team-a' });
  assert.equal(prompt.calls.length, 1);
  assert.equal(worker.retries.size, 1);
  t += 100;
  await worker.pollOnce({ teamId: 'team-a' });
  assert.equal(prompt.calls.length, 2);
  assert.equal(prompt.calls[1].deliveryId, 'req-retry:2');
  assert.equal(requests.get('req-retry').status, 'delivered');
  assert.equal(requests.get('req-retry').attempts, 2);
  assert.equal(worker.retries.size, 0);

  const cancelled = client.add({ requestId: 'req-cancel', status: 'pending', action: 'expired-reorganize', kind: 'request' });
  client.beforeClaim = (request) => { if (request.requestId === 'req-cancel') request.status = 'cancelled'; };
  const before = prompt.calls.length;
  await worker.pollOnce({ teamId: 'team-a' });
  assert.equal(prompt.calls.length, before);
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(worker.transportLog.some(x => x.requestId === 'req-cancel' && x.outcome === 'ignored' && x.errorCode === 'cancelled'));
  client.beforeClaim = null;
  const late = await client.recordDeliveryOutcome({ teamId: 'team-a', requestId: 'req-cancel', deliveryId: 'req-cancel:1', attempt: 1, status: 'delivered' });
  assert.equal(late.ignored, true);
  assert.equal(cancelled.status, 'cancelled');

  const superseded = client.add({ requestId: 'req-super', status: 'pending', action: 'prepare-review', kind: 'request' });
  client.beforeClaim = (request) => { if (request.requestId === 'req-super') request.status = 'superseded'; };
  await worker.pollOnce({ teamId: 'team-a' });
  assert.equal(prompt.calls.length, before);
  assert.equal(superseded.status, 'superseded');
  assert.ok(worker.transportLog.some(x => x.requestId === 'req-super' && x.outcome === 'ignored' && x.errorCode === 'superseded'));
});

test('retry stops at maxAttempts and no local leader fails closed without claiming', async () => {
  const { client, requests } = fakeA6();
  client.add({ requestId: 'req-exhaust', status: 'pending', action: 'prepare-discussion', kind: 'request' });
  const prompt = fakePrompt(async () => { throw Object.assign(new Error('host prompt unavailable'), { retryable: true }); });
  let t = 1000;
  const worker = createPendingDeliveryWorker({ client, promptBridge: prompt, resolveLeaderSessionId: async () => 'sess-leader', now: () => t, retryBaseMs: 100, maxAttempts: 2 });
  await worker.pollOnce({ teamId: 'team-a' });
  t += 100;
  await worker.pollOnce({ teamId: 'team-a' });
  assert.equal(prompt.calls.length, 2);
  assert.equal(requests.get('req-exhaust').status, 'failed');
  assert.equal(requests.get('req-exhaust').attempts, 2);
  assert.equal(worker.retries.size, 0);
  t += 1000;
  await worker.pollOnce({ teamId: 'team-a' });
  assert.equal(prompt.calls.length, 2);
  const none = createPendingDeliveryWorker({ client, promptBridge: prompt, resolveLeaderSessionId: async () => null, now: () => t });
  const result = await none.pollOnce({ teamId: 'team-a' });
  assert.equal(result.status, 'no_leader');
  assert.equal(none.transportLog.some(x => x.outcome === 'no_leader'), true);
});

test('trusted prompt bridge uses closed pending templates and stable requestId; migration confirmation remains unchanged', async () => {
  const calls = [];
  const ctx = { sessionController: { async prompt(request, signal) { calls.push({ request, signal }); return { accepted: true }; } } };
  const bridge = createPromptBridge(ctx);
  const deliveryId = 'req-1:1';
  const pending = await bridge.sendPendingDiscussionNotification({ leaderSessionId: 'sess-leader', deliveryId, action: 'prepare-discussion' });
  assert.equal(pending.requestId, `moss-prompt:${deliveryId}`);
  assert.equal(calls[0].request.mode, 'queue');
  assert.equal(calls[0].request.requestId, `moss-prompt:${deliveryId}`);
  assert.equal(calls[0].request.content[0].type, 'text');
  assert.match(calls[0].request.content[0].text, /^【MOSS 团队通知】/);
  assert.match(calls[0].request.content[0].text, /准备讨论/);
  const generic = await bridge.sendPendingDiscussionNotification({ leaderSessionId: 'sess-leader', deliveryId: 'req-2:1', action: 'unexpected-body-like-action' });
  assert.match(generic.requestId, /^moss-prompt:req-2:1$/);
  assert.doesNotMatch(calls[1].request.content[0].text, /unexpected-body-like-action|SECRET|preview|PayloadJson/);
  await assert.rejects(() => bridge.sendConfirmedMigrationPrompt({ confirmed: false, leaderSessionId: 'sess-leader', deliveryId: 'd1', text: 'x' }), /confirmation/);
  await assert.rejects(() => bridge.sendPendingDiscussionNotification({ leaderSessionId: 'sess-leader', deliveryId: 'bad delivery id', action: 'prepare-review' }), /deliveryId/);
});

test('host plugin wires pending worker to trusted leader binding and real sessionController.prompt without model arguments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-b3-pending-'));
  try {
    const { client, requests } = fakeA6();
    client.add({ requestId: 'req-plugin', status: 'pending', action: 'prepare-review', kind: 'request', note: 'SECRET-NOTE' });
    const prompts = [];
    const ctx = { sessionController: { async prompt(request, signal) { prompts.push({ request, signal }); return { accepted: true }; } } };
    const state = await attachHost(ctx, {
      client,
      forwardHooks: false, registerTools: false, spoolPath: path.join(root, 'spool.jsonl'),
      bindings: [{ sessionId: 'sess-leader', teamId: 'team-a', role: 'leader' }],
      workspaceRoot: root, now: () => 1700000000000,
    });
    assert.ok(state.pendingDeliveryWorker);
    const summary = await state.pendingDeliveryWorker.pollOnce({ teamId: 'team-a' });
    assert.equal(summary.status, 'polled');
    assert.equal(prompts.length, 1);
    const request = prompts[0].request;
    assert.equal(request.sessionId, 'sess-leader');
    assert.equal(request.mode, 'queue');
    assert.equal(request.requestId, 'moss-prompt:req-plugin:1');
    assert.match(request.content[0].text, /^【MOSS 团队通知】/);
    assert.doesNotMatch(request.content[0].text, /SECRET-NOTE|preview|PayloadJson/);
    assert.equal(requests.get('req-plugin').status, 'delivered');
    assert.equal(JSON.stringify(state.pendingDeliveryWorker.transportLog).includes('SECRET-NOTE'), false);
    state.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m357 failed delivery survives worker restart: due failed request listed by Host is retried and delivered', async () => {
  const { client, requests } = fakeA6();
  let t = 10000;
  client.clock = () => t;
  client.add({ requestId: 'req-restart', status: 'pending', action: 'prepare-discussion', kind: 'request' });
  let fail = true;
  const prompt = fakePrompt(async (request) => {
    if (fail) { fail = false; throw Object.assign(new Error('host prompt unavailable'), { retryable: true }); }
    return { accepted: true, requestId: `moss-prompt:${request.deliveryId}`, sourceKind: 'user' };
  });
  const first = createPendingDeliveryWorker({ client, promptBridge: prompt, resolveLeaderSessionId: async () => 'sess-leader', now: () => t, retryBaseMs: 100, retryMaxMs: 30000 });
  await first.pollOnce({ teamId: 'team-a' });
  assert.equal(requests.get('req-restart').status, 'failed');
  assert.equal(prompt.calls.length, 1);
  t += 50;
  const second = createPendingDeliveryWorker({ client, promptBridge: prompt, resolveLeaderSessionId: async () => 'sess-leader', now: () => t, retryBaseMs: 100, retryMaxMs: 30000 });
  await second.pollOnce({ teamId: 'team-a' });
  assert.equal(prompt.calls.length, 1);
  assert.equal(second.retries.size, 0);
  t += 60;
  await second.pollOnce({ teamId: 'team-a' });
  assert.equal(prompt.calls.length, 2);
  assert.equal(prompt.calls[1].deliveryId, 'req-restart:2');
  assert.equal(requests.get('req-restart').status, 'delivered');
  assert.equal(requests.get('req-restart').attempts, 2);
  assert.ok(client.calls.some(c => c.op === 'list' && c.includeFailed === true));
});
