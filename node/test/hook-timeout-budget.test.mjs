import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HookForwarder, DEFAULT_HOOK_BUDGET_MS, DEFAULT_HOOK_ATTEMPT_TIMEOUT_MS } from '../adapter/hook-forwarder.js';
import { MossHttpClient, MossTransportError } from '../adapter/http-client.js';
import { FailClosedError } from '../adapter/errors.js';
import {
  CODE_DEFAULTS, HOOK_FORWARDING_DEFAULTS, HOOK_FORWARDING_LIMITS,
  applyHookForwardingLayer, resolveHostConfig, loadHostConfigFiles, WORKFLOW_FILE_NAME,
} from '../adapter/host-config.js';
import { attachHost } from '../adapter/host-plugin.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const leaderBinding = { managed: true, teamId: 'team-a', role: 'leader' };

function validResponse(requestId, outcome = 'continue', extra = {}) {
  return {
    protocolVersion: '1.0', requestId, outcome,
    source: outcome === 'error' ? 'fail-closed' : 'orleans-authority',
    actions: [], effects: [], extensions: {},
    authority: { authoritySeq: 7, leaderEpoch: 2 }, ...extra,
  };
}

function delayedFetch(delays, bodyFor = undefined) {
  const calls = [];
  const fetchImpl = (url, init = {}) => {
    const index = calls.length;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const call = { url, body, startedAt: Date.now(), aborted: false, abortedAt: null };
    calls.push(call);
    const delay = Array.isArray(delays) ? delays[Math.min(index, delays.length - 1)] : delays;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        clearTimeout(timer);
        try { init.signal?.removeEventListener('abort', onAbort); } catch {}
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        call.aborted = true;
        call.abortedAt = Date.now();
        reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
      };
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const responseBody = bodyFor ? bodyFor(call, body) : validResponse(body?.requestId);
        resolve(new Response(JSON.stringify(responseBody), { status: 200, headers: { 'content-type': 'application/json' } }));
      }, delay);
      if (init.signal?.aborted) onAbort();
      else init.signal?.addEventListener('abort', onAbort, { once: true });
    });
  };
  return { fetchImpl, calls };
}

function makeHttpClient(fetchImpl) {
  return new MossHttpClient({ baseUrl: 'http://127.0.0.1:65535', adapterToken: 'hook-budget-test', fetchImpl });
}

const preArgs = { sessionId: 's-leader', binding: leaderBinding, toolCall: { callId: 'call-1', toolName: 'dmt_board_init', args: { mode: 'init' } } };

test('default hook budgets tolerate a legitimate 700ms pre-execute response that exceeded the old 600ms cap', async () => {
  assert.equal(HOOK_FORWARDING_DEFAULTS.preExecuteBudgetMs, 5000);
  assert.equal(HOOK_FORWARDING_DEFAULTS.attemptTimeoutMs, 3000);
  assert.equal(DEFAULT_HOOK_BUDGET_MS, 5000);
  assert.equal(DEFAULT_HOOK_ATTEMPT_TIMEOUT_MS, 3000);
  const { fetchImpl, calls } = delayedFetch(700);
  const forwarder = new HookForwarder({ client: makeHttpClient(fetchImpl) });
  const started = Date.now();
  const decision = await forwarder.forwardPreExecute(preArgs);
  const elapsed = Date.now() - started;
  assert.equal(decision.kind, 'allow');
  assert.equal(decision.authority.authoritySeq, 7);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].aborted, false);
  assert.ok(elapsed >= 650 && elapsed < 2500, `elapsed=${elapsed}`);
  assert.equal(calls[0].body.session.trustedTeamBinding.teamId, 'team-a');
});

test('a timed-out first attempt retries within the total budget with the same envelope identity and succeeds', async () => {
  const { fetchImpl, calls } = delayedFetch([500, 10]);
  const forwarder = new HookForwarder({ client: makeHttpClient(fetchImpl), defaultBudgetMs: 400, attemptTimeoutMs: 80, minRetryRemainingMs: 20 });
  const started = Date.now();
  const decision = await forwarder.forwardPreExecute(preArgs);
  const elapsed = Date.now() - started;
  assert.equal(decision.kind, 'allow');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].aborted, true);
  assert.equal(calls[1].aborted, false);
  assert.equal(calls[0].body.requestId, calls[1].body.requestId);
  assert.equal(calls[0].body.idempotencyKey, calls[1].body.idempotencyKey);
  assert.ok(elapsed >= 70 && elapsed < 350, `elapsed=${elapsed}`);
});

test('an actually slow hook still fails closed with explicit authority_timeout after bounded attempts', async () => {
  const { fetchImpl, calls } = delayedFetch(500);
  const forwarder = new HookForwarder({ client: makeHttpClient(fetchImpl), defaultBudgetMs: 150, attemptTimeoutMs: 60, minRetryRemainingMs: 20 });
  const started = Date.now();
  await assert.rejects(() => forwarder.forwardPreExecute(preArgs), (error) => {
    assert.equal(error instanceof FailClosedError, true);
    assert.equal(error.code, 'authority_timeout');
    assert.equal(error.retryable, true);
    assert.equal(error.nonPolicy, true);
    assert.match(error.message, /授权服务超时/);
    return true;
  });
  const elapsed = Date.now() - started;
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.aborted && call.abortedAt !== null));
  assert.ok(elapsed >= 95 && elapsed < 600, `elapsed=${elapsed}`);
  await sleep(100);
  assert.equal(calls.length, 2);
});

test('caller cancellation aborts the in-flight attempt and never retries or leaks another call', async () => {
  const controller = new AbortController();
  const { fetchImpl, calls } = delayedFetch(500);
  const forwarder = new HookForwarder({ client: makeHttpClient(fetchImpl), defaultBudgetMs: 3000, attemptTimeoutMs: 1000, minRetryRemainingMs: 10 });
  const pending = forwarder.forwardPreExecute({ ...preArgs, signal: controller.signal });
  setTimeout(() => controller.abort(), 25);
  await assert.rejects(() => pending, (error) => {
    assert.equal(error instanceof FailClosedError, true);
    assert.equal(error.code, 'cancelled');
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].aborted, true);
  await sleep(140);
  assert.equal(calls.length, 1);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(() => forwarder.forwardPreExecute({ ...preArgs, signal: alreadyAborted.signal }), (error) => error.code === 'cancelled' && error.retryable === false);
  assert.equal(calls.length, 1);
});

test('slower budget does not relax deny or malformed-decision fail-closed semantics', async () => {
  const deny = delayedFetch(30, (call, body) => validResponse(body.requestId, 'deny', { reasonCode: 'forbidden', messageCode: 'ROLE_FORBIDDEN' }));
  const denyForwarder = new HookForwarder({ client: makeHttpClient(deny.fetchImpl), defaultBudgetMs: 5000, attemptTimeoutMs: 3000 });
  const decision = await denyForwarder.forwardPreExecute(preArgs);
  assert.equal(decision.kind, 'deny');
  assert.equal(decision.reason, 'forbidden');
  assert.equal(decision.info.code, 'ROLE_FORBIDDEN');
  assert.equal(deny.calls.length, 1);

  const malformed = delayedFetch(30, (call, body) => ({ ...validResponse(body.requestId), protocolVersion: '9.9' }));
  const malformedForwarder = new HookForwarder({ client: makeHttpClient(malformed.fetchImpl), defaultBudgetMs: 5000, attemptTimeoutMs: 3000 });
  await assert.rejects(() => malformedForwarder.forwardPreExecute(preArgs), (error) => error instanceof FailClosedError && error.code === 'hook_protocol_unsupported' && error.retryable === false);
  assert.equal(malformed.calls.length, 1);
});

test('host-config hookForwarding defaults, layering, bounds and invalid-value warnings', () => {
  assert.deepEqual(CODE_DEFAULTS.hookForwarding, HOOK_FORWARDING_DEFAULTS);
  assert.equal(CODE_DEFAULTS.hookForwarding.preExecuteBudgetMs, 5000);
  assert.equal(CODE_DEFAULTS.hookForwarding.attemptTimeoutMs, 3000);
  assert.equal(CODE_DEFAULTS.hookForwarding.postExecuteBudgetMs, 3000);
  assert.equal(CODE_DEFAULTS.hookForwarding.preStepBudgetMs, 3000);
  assert.equal(CODE_DEFAULTS.hookForwarding.observationTimeoutMs, 500);
  assert.equal(CODE_DEFAULTS.hookForwarding.maxAttempts, 2);
  assert.equal(CODE_DEFAULTS.hookForwarding.minRetryRemainingMs, 150);
  assert.equal(HOOK_FORWARDING_LIMITS.maxTimeoutMs, 60000);
  assert.equal(HOOK_FORWARDING_LIMITS.maxAttempts, 4);

  const global = resolveHostConfig({ global: { hookForwarding: { preExecuteBudgetMs: 7000, attemptTimeoutMs: 'bad', maxAttempts: 3, minRetryRemainingMs: 100 } } });
  assert.equal(global.config.hookForwarding.preExecuteBudgetMs, 7000);
  assert.equal(global.config.hookForwarding.attemptTimeoutMs, 3000);
  assert.equal(global.config.hookForwarding.maxAttempts, 3);
  assert.equal(global.config.hookForwarding.minRetryRemainingMs, 100);
  assert.ok(global.warnings.some((warning) => warning.includes('attemptTimeoutMs')));

  const layered = resolveHostConfig({ global: { hookForwarding: { preExecuteBudgetMs: 7000 } }, workspace: { hookForwarding: { preExecuteBudgetMs: 9000, postExecuteBudgetMs: 2000 } } });
  assert.equal(layered.config.hookForwarding.preExecuteBudgetMs, 9000);
  assert.equal(layered.config.hookForwarding.postExecuteBudgetMs, 2000);
  assert.equal(layered.config.hookForwarding.attemptTimeoutMs, 3000);
  assert.equal(CODE_DEFAULTS.hookForwarding.preExecuteBudgetMs, 5000);

  const applied = applyHookForwardingLayer(HOOK_FORWARDING_DEFAULTS, { preExecuteBudgetMs: 8000, attemptTimeoutMs: 4000, maxAttempts: 4 }, () => { throw new Error('unexpected warning'); });
  assert.equal(applied.preExecuteBudgetMs, 8000);
  assert.equal(applied.attemptTimeoutMs, 4000);
  assert.equal(applied.maxAttempts, 4);

  const bad = resolveHostConfig({ workspace: { hookForwarding: { preExecuteBudgetMs: 0, attemptTimeoutMs: 60001, postExecuteBudgetMs: 1.5, preStepBudgetMs: '1000', observationTimeoutMs: -1, maxAttempts: 5, minRetryRemainingMs: 60001 } } });
  assert.deepEqual(bad.config.hookForwarding, HOOK_FORWARDING_DEFAULTS);
  for (const key of ['preExecuteBudgetMs', 'attemptTimeoutMs', 'postExecuteBudgetMs', 'preStepBudgetMs', 'observationTimeoutMs', 'maxAttempts', 'minRetryRemainingMs']) {
    assert.ok(bad.warnings.some((warning) => warning.includes('hookForwarding.' + key)), key);
  }
});

test('loadHostConfigFiles applies workspace hookForwarding overrides and invalid blocks degrade to defaults with warnings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-hook-config-'));
  try {
    const workspaceDir = path.join(root, 'workspace', 'Copilots', '.dsh-moss-team');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, WORKFLOW_FILE_NAME), JSON.stringify({ hookForwarding: { preExecuteBudgetMs: 6500, attemptTimeoutMs: 4200, minRetryRemainingMs: 50 } }), 'utf8');
    const res = loadHostConfigFiles({ workspaceRoot: path.join(root, 'workspace'), globalConfigPath: path.join(root, 'missing.json'), env: {} });
    assert.equal(res.config.hookForwarding.preExecuteBudgetMs, 6500);
    assert.equal(res.config.hookForwarding.attemptTimeoutMs, 4200);
    assert.equal(res.config.hookForwarding.minRetryRemainingMs, 50);
    assert.equal(res.config.hookForwarding.postExecuteBudgetMs, 3000);
    assert.equal(res.warnings.length, 0);

    fs.writeFileSync(path.join(workspaceDir, WORKFLOW_FILE_NAME), JSON.stringify({ hookForwarding: { preExecuteBudgetMs: -5, maxAttempts: 'two' } }), 'utf8');
    const degraded = loadHostConfigFiles({ workspaceRoot: path.join(root, 'workspace'), globalConfigPath: path.join(root, 'missing.json'), env: {} });
    assert.deepEqual(degraded.config.hookForwarding, HOOK_FORWARDING_DEFAULTS);
    assert.ok(degraded.warnings.some((warning) => warning.includes('hookForwarding.preExecuteBudgetMs')));
    assert.ok(degraded.warnings.some((warning) => warning.includes('hookForwarding.maxAttempts')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

class FakeHarnessError extends Error {
  constructor(message, code, options = undefined) { super(message, options); this.name = 'HarnessError'; this.code = code; }
}

test('host plugin applies resolved hookForwarding budgets to pre-execute/post-execute/pre-step/observation and honors explicit overrides', async () => {
  const handlers = new Map();
  const calls = [];
  const client = {
    async decideHook(envelope, options) {
      calls.push({ envelope, options });
      return validResponse(envelope.requestId);
    },
    async observeHook(envelope, options) {
      calls.push({ envelope, options });
      return validResponse(envelope.requestId);
    },
  };
  const hostConfigResolved = resolveHostConfig({ workspace: { hookForwarding: { preExecuteBudgetMs: 1200, attemptTimeoutMs: 800, postExecuteBudgetMs: 700, preStepBudgetMs: 600, observationTimeoutMs: 300, maxAttempts: 3, minRetryRemainingMs: 25 } } });
  const ctx = { on(event, listener) { handlers.set(event, listener); return () => {}; } };
  const state = await attachHost(ctx, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, leaderModePolicy: false,
    hostConfigResolved, spoolPath: path.join(os.tmpdir(), 'moss-hook-plugin-' + process.pid + '.jsonl'),
    resolveBinding: async () => leaderBinding,
  });
  try {
    assert.equal(state.forwarder.defaultBudgetMs, 1200);
    assert.equal(state.forwarder.attemptTimeoutMs, 800);
    assert.equal(state.forwarder.maxAttempts, 3);
    assert.equal(state.forwarder.minRetryRemainingMs, 25);
    assert.equal(state.forwarder.observationTimeoutMs, 300);
    let next = 0;
    const result = await handlers.get('tools/pre-execute')({ callId: 'c-pre', name: 'dmt_board_init', arguments: {}, agent: { session: { id: 's-leader' } } }, async () => { next += 1; return { kind: 'allow' }; });
    assert.deepEqual(result, { kind: 'allow' });
    assert.equal(next, 1);
    assert.equal(calls[0].options.timeoutMs, 800);
    await handlers.get('tools/post-execute')({ callId: 'c-pre', name: 'dmt_board_init', arguments: {}, agent: { session: { id: 's-leader' } } }, { ok: true }, async () => ({ kind: 'accept' }));
    assert.equal(calls.at(-1).options.timeoutMs, 700);
    await handlers.get('agent/pre-step')({ agent: { session: { id: 's-leader' } } }, async () => ({ kind: 'continue' }));
    assert.equal(calls.at(-1).options.timeoutMs, 600);
  } finally {
    state.dispose();
  }

  const explicitHandlers = new Map();
  const explicitState = await attachHost({ on(event, listener) { explicitHandlers.set(event, listener); return () => {}; } }, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, leaderModePolicy: false,
    hostConfigResolved, spoolPath: path.join(os.tmpdir(), 'moss-hook-plugin-explicit-' + process.pid + '.jsonl'),
    resolveBinding: async () => leaderBinding,
    budgetMs: 1500, attemptTimeoutMs: 900, postBudgetMs: 850, stepBudgetMs: 750, observationTimeoutMs: 650, maxAttempts: 4, minRetryRemainingMs: 50,
  });
  try {
    assert.equal(explicitState.forwarder.defaultBudgetMs, 1500);
    assert.equal(explicitState.forwarder.attemptTimeoutMs, 900);
    assert.equal(explicitState.forwarder.maxAttempts, 4);
    assert.equal(explicitState.forwarder.minRetryRemainingMs, 50);
    assert.equal(explicitState.forwarder.observationTimeoutMs, 650);
  } finally {
    explicitState.dispose();
  }
});

test('host plugin maps exhausted pre-execute timeout to fail-closed HarnessError without executing next', async () => {
  const handlers = new Map();
  const timeoutCalls = [];
  const client = {
    async decideHook(envelope, options) {
      timeoutCalls.push({ envelope, options });
      throw new MossTransportError('timeout', '请求授权服务超时');
    },
  };
  const state = await attachHost({ on(event, listener) { handlers.set(event, listener); return () => {}; } }, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, leaderModePolicy: false,
    spoolPath: path.join(os.tmpdir(), 'moss-hook-timeout-' + process.pid + '.jsonl'), resolveBinding: async () => leaderBinding,
    budgetMs: 150, attemptTimeoutMs: 100, minRetryRemainingMs: 0,
  });
  try {
    let next = 0;
    await assert.rejects(() => handlers.get('tools/pre-execute')({ callId: 'c-timeout', name: 'dmt_board_init', arguments: {}, agent: { session: { id: 's-leader' } } }, async () => { next += 1; return { kind: 'allow' }; }), (error) => {
      assert.equal(error instanceof FakeHarnessError, true);
      assert.equal(error.code, 'MOSS_AUTHORITY_TIMEOUT');
      assert.match(error.message, /授权服务超时/);
      return true;
    });
    assert.equal(next, 0);
    assert.equal(timeoutCalls.length, 2);
    assert.equal(timeoutCalls[0].options.timeoutMs, 100);
    assert.equal(timeoutCalls[0].envelope.requestId, timeoutCalls[1].envelope.requestId);
  } finally {
    state.dispose();
  }
});

test('forwarder rejects allow when caller aborts after response arrives before decision return', async () => {
  const controller = new AbortController();
  let calls = 0;
  const client = {
    async decideHook(envelope) {
      calls += 1;
      const response = validResponse(envelope.requestId);
      controller.abort();
      return response;
    },
  };
  const forwarder = new HookForwarder({ client, defaultBudgetMs: 1000, attemptTimeoutMs: 1000, maxAttempts: 2 });
  await assert.rejects(() => forwarder.forwardPreExecute({ ...preArgs, signal: controller.signal }), (error) => {
    assert.equal(error instanceof FailClosedError, true);
    assert.equal(error.code, 'cancelled');
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(calls, 1);
});

test('forwarder rejects allow when total deadline expires during response handling', async () => {
  let time = 1000;
  const client = {
    async decideHook(envelope) {
      time = 1100;
      return validResponse(envelope.requestId);
    },
  };
  const forwarder = new HookForwarder({ client, now: () => time, defaultBudgetMs: 100, attemptTimeoutMs: 100, maxAttempts: 2, minRetryRemainingMs: 0 });
  await assert.rejects(() => forwarder.forwardPreExecute(preArgs), (error) => {
    assert.equal(error instanceof FailClosedError, true);
    assert.equal(error.code, 'authority_timeout');
    return true;
  });
});

test('host plugin final gate refuses next after abort during authorization', async () => {
  const handlers = new Map();
  const controller = new AbortController();
  const client = {
    async decideHook(envelope) {
      controller.abort();
      return validResponse(envelope.requestId);
    },
  };
  const state = await attachHost({ on(event, listener) { handlers.set(event, listener); return () => {}; } }, {
    client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, leaderModePolicy: false,
    spoolPath: path.join(os.tmpdir(), 'moss-hook-abort-final-' + process.pid + '.jsonl'), resolveBinding: async () => leaderBinding,
  });
  try {
    let next = 0;
    await assert.rejects(() => handlers.get('tools/pre-execute')({
      callId: 'c-final-abort', name: 'dmt_board_init', arguments: {}, signal: controller.signal, agent: { session: { id: 's-leader' } },
    }, async () => { next += 1; return { kind: 'allow' }; }), (error) => {
      assert.equal(error instanceof FakeHarnessError, true);
      assert.equal(error.cause?.code, 'cancelled');
      return true;
    });
    assert.equal(next, 0);
  } finally {
    state.dispose();
  }
});
