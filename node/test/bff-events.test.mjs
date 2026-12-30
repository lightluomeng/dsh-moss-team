import test from 'node:test';
import assert from 'node:assert/strict';
import { createBffEventsClient, createBffEventsPlugin } from '../adapter/bff-events.js';
import { MossHttpError, MossTransportError } from '../adapter/http-client.js';

function fakeRes() {
  const res = {
    status: null, headers: null, body: '', writableEnded: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(text) { this.body = String(text ?? ''); this.writableEnded = true; },
  };
  return res;
}

test('bff events client forwards opaque cursors and server rev without local computation', async () => {
  const calls = [];
  const client = {
    adapterToken: 'adapter',
    async requestJson(path, options) {
      calls.push({ path, options });
      if (path.includes('/events/long-poll')) return { status: 200, headers: new Map(), body: { incarnation: 'inc-1', rev: 9, fromRev: 8, toRev: 9, events: [], nextCursor: '9', hasMore: false, truncated: false, fullSnapshotRequired: false, snapshotCursor: null } };
      return { status: 200, headers: new Map(), body: { incarnation: 'inc-1', rev: 9, cursor: '9', snapshot: { board: {}, taskCards: [], treeDigest: {}, focus: {}, discussion: {} } } };
    },
  };
  const events = createBffEventsClient({ client, token: 'panel-token' });
  const poll = await events.longPoll({ teamId: 'team-a', sinceRev: 8, incarnation: 'inc-1', waitMs: 123, limit: 7 });
  assert.equal(poll.rev, 9);
  assert.equal(calls[0].path, '/v1/teams/team-a/events/long-poll?sinceRev=8&incarnation=inc-1&waitMs=123&limit=7');
  assert.equal(calls[0].options.token, 'panel-token');
  assert.equal(calls[0].options.method, 'GET');
  assert.ok(calls[0].options.timeoutMs >= 5000);
  const snap = await events.snapshot({ teamId: 'team-a', incarnation: 'inc-1', sinceRev: 8 });
  assert.equal(snap.cursor, '9');
  assert.equal(calls[1].path, '/v1/teams/team-a/events/snapshot?incarnation=inc-1&sinceRev=8');
  assert.deepEqual(snap.snapshot.taskCards, []);
});

test('bff events plugin enforces owner admission, forwards strict bounded queries, and propagates abort', async () => {
  const routes = new Map();
  const webServer = { register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path); } };
  let owner = true;
  const connection = { async admit() { return owner ? { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } } : { peer: { principal: { kind: 'user' } } }; } };
  const calls = [];
  let pendingResolve;
  const client = {
    adapterToken: 'adapter',
    async requestJson(path, options) {
      calls.push({ path, options });
      if (path.includes('/events/long-poll')) {
        if (options.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (options.signal) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 50);
            options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
          }).catch(error => { throw error; });
        }
        return { status: 200, headers: new Map(), body: { incarnation: 'inc', rev: 2, fromRev: 1, toRev: 2, events: [], nextCursor: '2', hasMore: false, truncated: false, fullSnapshotRequired: false, snapshotCursor: null } };
      }
      return { status: 200, headers: new Map(), body: { incarnation: 'inc', rev: 2, cursor: '2', snapshot: { board: {}, taskCards: [], treeDigest: {}, focus: {}, discussion: {} } } };
    },
  };
  const ctx = { webServer, connection };
  const plugin = createBffEventsPlugin({ client, panelToken: 'panel-secret-secret-secret' });
  await plugin.apply(ctx);
  assert.equal(routes.size, 2);

  const req = (url, signal = undefined) => ({ url, method: 'GET', headers: {}, signal, on() {}, off() {} });
  const snapshotRoute = routes.get('/moss-team/client/events/snapshot');
  owner = false;
  const denied = fakeRes();
  await snapshotRoute.handler(req('/moss-team/client/events/snapshot?teamId=team-a'), denied);
  assert.equal(denied.status, 403);
  assert.equal(denied.body, 'forbidden');
  assert.equal(calls.length, 0);
  owner = true;
  const invalidTeam = fakeRes();
  await snapshotRoute.handler(req('/moss-team/client/events/snapshot?teamId=../bad'), invalidTeam);
  assert.equal(invalidTeam.status, 400);
  assert.equal(calls.length, 0);
  const badWait = fakeRes();
  await routes.get('/moss-team/client/events/long-poll').handler(req('/moss-team/client/events/long-poll?teamId=team-a&waitMs=30001'), badWait);
  assert.equal(badWait.status, 400);
  assert.equal(calls.length, 0);
  const goodWait = fakeRes();
  await routes.get('/moss-team/client/events/long-poll').handler(req('/moss-team/client/events/long-poll?teamId=team-a&sinceRev=1&incarnation=inc&waitMs=100&limit=10'), goodWait);
  assert.equal(goodWait.status, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0].path, /^\/v1\/teams\/team-a\/events\/long-poll\?sinceRev=1&incarnation=inc&waitMs=100&limit=10$/);
  assert.equal(calls[0].options.token, 'panel-secret-secret-secret');
  assert.equal(JSON.parse(goodWait.body).rev, 2);

  const controller = new AbortController();
  const abortRes = fakeRes();
  const pending = snapshotRoute.handler({ url: '/moss-team/client/events/snapshot?teamId=team-a', method: 'GET', headers: {}, signal: controller.signal, on() {}, off() {} }, abortRes);
  controller.abort();
  await pending;
  assert.equal(abortRes.writableEnded, true);

  const longAbort = new AbortController();
  const longRes = fakeRes();
  const longPending = routes.get('/moss-team/client/events/long-poll').handler({ url: '/moss-team/client/events/long-poll?teamId=team-a&sinceRev=1&incarnation=inc&waitMs=100&limit=2', method: 'GET', headers: {}, signal: longAbort.signal, on() {}, off() {} }, longRes);
  longAbort.abort();
  await longPending;
  const forwarded = calls.at(-1).options.signal;
  assert.equal(forwarded.aborted, true);
  plugin.state.dispose();
  assert.equal(routes.size, 0);
});

test('bff events proxy preserves non-retryable transport errors and upstream retry semantics', async () => {
  const mapError = async (error) => {
    const routes = new Map();
    const ctx = {
      webServer: { register(spec) { routes.set(spec.path, spec); return () => {}; } },
      connection: { async admit() { return { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }; } },
    };
    const client = { adapterToken: 'a', async requestJson() { throw error; } };
    const plugin = createBffEventsPlugin({ client, adapterToken: 'a' });
    await plugin.apply(ctx);
    const req = { url: '/moss-team/client/events/snapshot?teamId=team-a', method: 'GET', headers: {}, on() {}, off() {} };
    const res = fakeRes();
    await routes.get('/moss-team/client/events/snapshot').handler(req, res);
    plugin.state.dispose();
    return { status: res.status, body: JSON.parse(res.body) };
  };
  const cancelled = await mapError(new MossTransportError('cancelled', '请求已取消', { retryable: false }));
  assert.equal(cancelled.status, 499);
  assert.equal(cancelled.body.error.code, 'cancelled');
  assert.equal(cancelled.body.error.retryable, false);
  const tooLarge = await mapError(new MossTransportError('response_too_large', '响应超限', { retryable: false }));
  assert.equal(tooLarge.status, 502);
  assert.equal(tooLarge.body.error.code, 'response_too_large');
  assert.equal(tooLarge.body.error.retryable, false);
  const timeout = await mapError(new MossTransportError('timeout', '超时', { retryable: true }));
  assert.equal(timeout.status, 503);
  assert.equal(timeout.body.error.code, 'timeout');
  assert.equal(timeout.body.error.retryable, true);
  const upstream429 = await mapError(new MossHttpError(429, { error: { code: 'waiter_limit_exceeded', message: 'busy', retryable: true, retryAfterMs: 1000 } }, new Map()));
  assert.equal(upstream429.status, 429);
  assert.equal(upstream429.body.error.code, 'waiter_limit_exceeded');
  assert.equal(upstream429.body.error.retryable, true);
  assert.equal(upstream429.body.error.retryAfterMs, 1000);
});
