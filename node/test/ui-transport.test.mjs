import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserUiTransport } from '../ui/transport.js';
import { uiErrorMessage } from '../ui/errors.js';
import { normalizeDetail, normalizeEventsPage } from '../ui/dto.js';
import { abortError } from './ui-fixtures.mjs';

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    }
  };
}

test('browser transport issues same-origin owner BFF requests without browser tokens or local rev', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/events/snapshot')) return jsonResponse({ incarnation: 'inc-1', rev: 4, cursor: '4', snapshot: { taskCards: [] } });
    if (url.includes('/events/long-poll')) return jsonResponse({ fullSnapshotRequired: true, events: [], rev: 4, incarnation: 'inc-1' });
    return jsonResponse({ ok: true });
  };
  const transport = createBrowserUiTransport({ teamId: 'team-1', fetchImpl });
  await transport.events.snapshot({ cursor: 'opaque-from-server' });
  await transport.events.longPoll({ sinceRev: '4', incarnation: 'inc-1', waitMs: 0, limit: 16 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/moss-team/client/events/snapshot?teamId=team-1&cursor=opaque-from-server');
  assert.equal(calls[1].url, '/moss-team/client/events/long-poll?teamId=team-1&sinceRev=4&incarnation=inc-1&waitMs=0&limit=16');
  for (const { init } of calls) {
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.authorization, undefined);
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(/token|secret|owner/i.test(JSON.stringify(init.headers)), false);
  }
  assert.throws(() => createBrowserUiTransport({ teamId: '../bad', fetchImpl }), (error) => error.code === 'invalid_params');
  await assert.rejects(() => transport.events.longPoll({ sinceRev: '1', incarnation: '', waitMs: 0 }), (error) => error.code === 'invalid_params');
  await assert.rejects(() => transport.events.longPoll({ sinceRev: '1', incarnation: 'inc', waitMs: 30001 }), (error) => error.code === 'invalid_params');
});

test('429 and retry metadata are preserved while raw upstream details are not shown', async () => {
  const fetchImpl = async () => jsonResponse({ error: { code: 'waiter_limit_exceeded', message: '/private/path leaked', retryable: true, retryAfterMs: 1234, sessionId: 'secret-session' } }, { status: 429 });
  const transport = createBrowserUiTransport({ teamId: 'team-1', fetchImpl });
  await assert.rejects(() => transport.events.longPoll({ sinceRev: '1', incarnation: 'inc-1', waitMs: 0 }), (error) => {
    assert.equal(error.code, 'waiter_limit_exceeded');
    assert.equal(error.retryable, true);
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterMs, 1234);
    assert.equal(uiErrorMessage(error).includes('/private/path'), false);
    assert.equal(error.message.includes('secret-session'), false);
    return true;
  });
  const forbidden = createBrowserUiTransport({ teamId: 'team-1', fetchImpl: async () => jsonResponse({ error: { code: 'forbidden', message: 'session-123 role leader', retryable: false } }, { status: 403 }) });
  await assert.rejects(() => forbidden.events.snapshot(), (error) => error.code === 'forbidden' && error.retryable === false && !error.message.includes('session-123'));
});

test('transport timeout and caller cancellation normalize without retrying by themselves', async () => {
  const hangingFetch = async (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(abortError()), { once: true });
  });
  const timed = createBrowserUiTransport({ teamId: 'team-1', fetchImpl: hangingFetch, defaultTimeoutMs: 20, waitGraceMs: 0 });
  await assert.rejects(() => timed.events.longPoll({ sinceRev: '1', incarnation: 'inc-1', waitMs: 0 }), (error) => error.code === 'timeout' && error.retryable === true);
  const transport = createBrowserUiTransport({ teamId: 'team-1', fetchImpl: hangingFetch, defaultTimeoutMs: 10000 });
  const controller = new AbortController();
  const pending = transport.events.snapshot({ signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, (error) => error.code === 'cancelled' && error.retryable === false);
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => transport.events.snapshot({ signal: preAborted.signal }), (error) => error.code === 'cancelled');
});

test('transport maps network and malformed JSON failures to typed UI errors', async () => {
  const network = createBrowserUiTransport({ teamId: 'team-1', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(() => network.events.snapshot(), (error) => error.code === 'network_error' && error.retryable === true);
  const malformed = createBrowserUiTransport({ teamId: 'team-1', fetchImpl: async () => jsonResponse('{not-json') });
  await assert.rejects(() => malformed.events.snapshot(), (error) => error.code === 'invalid_response' && error.retryable === false);
  const serverDown = createBrowserUiTransport({ teamId: 'team-1', fetchImpl: async () => jsonResponse({}, { status: 503 }) });
  await assert.rejects(() => serverDown.events.snapshot(), (error) => error.code === 'network_error' && error.retryable === true && error.status === 503);
});

test('tool transport unwraps real ToolResults.Ok data envelopes for detail/list/tree/events/writes and maps tool errors', async () => {
  const calls = [];
  const realOk = (data) => ({ ok: true, data });
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (url.endsWith('/dmt_detail')) return jsonResponse(realOk({ core: { id: 'm1', title: 'T', status: 'todo' }, sections: ['core', 'detail'], detail: null, attachments: { items: [], nextCursor: null, hasMore: false, truncated: false } }));
    if (url.endsWith('/dmt_list')) return jsonResponse(realOk({ items: [{ id: 'm1', title: 'T', status: 'todo', attachmentsCount: 2, treeDigest: { parentId: null, childrenCount: 0, openChildrenCount: 0, topChildren: [], hasMoreChildren: false } }], total: 1, nextCursor: null, truncated: false, omittedCount: 0, view: 'taskcard' }));
    if (url.endsWith('/dmt_tree')) return jsonResponse(realOk({ nodes: [{ id: 'm1', title: 'T', kind: 'impl', status: 'todo', depth: 1, parentId: null, attachmentsCount: 2, childrenCount: 0, hasMoreChildren: false }], total: 1, nextCursor: null, hasMore: false, truncated: false, omittedCount: 0, depth: 1 }));
    if (url.endsWith('/dmt_events')) return jsonResponse(realOk({ items: [{ eventId: 'e1', type: 'task.changed', at: '2026-12-25T00:00:00.000Z', summary: 'task.changed', preview: 'changed', taskId: 'm1', panelVisible: true, truncated: false }], nextCursor: null, hasMore: false, truncated: false, omittedCount: 0 }));
    if (url.endsWith('/dmt_comment')) return jsonResponse(realOk({ commandId: 'cmd-1', taskId: 'm1', commentId: 'c1', textLength: 1, textSha256: 'a'.repeat(64), preview: 'x', ref: null, eventId: 'ev1', rev: 9 }));
    if (url.endsWith('/dmt_change')) {
      const parsed = JSON.parse(init.body);
      if (parsed.arguments.field === 'title') return jsonResponse({ ok: false, error: { code: 'revision_conflict', message: 'raw /secret', retryable: false, source: 'authority' } });
      return jsonResponse(realOk({ commandId: 'cmd-2', taskId: 'm1', changedFields: ['delayedUntil'], rev: 10, affected: [], warnings: [] }));
    }
    if (url.endsWith('/dmt_progress')) return jsonResponse({ ok: false, error: { code: 'read_model_stale', message: '/secret/path', retryable: true, source: 'fail_closed' } });
    return jsonResponse({ ok: false, error: { code: 'revision_conflict', message: 'raw /secret', retryable: false, source: 'authority' } });
  };
  const transport = createBrowserUiTransport({ teamId: 'team-1', fetchImpl });
  const detail = await transport.tools.call('dmt_detail', { taskId: 'm1', sections: ['core'] });
  assert.deepEqual(Object.keys(detail).sort(), ['attachments', 'core', 'detail', 'sections']);
  assert.equal(normalizeDetail(detail).core.id, 'm1');
  const list = await transport.tools.call('dmt_list', { limit: 1 });
  assert.equal(list.ok, undefined);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].attachmentsCount, 2);
  const tree = await transport.tools.call('dmt_tree', { depth: 1, limit: 1 });
  assert.equal(tree.nodes[0].id, 'm1');
  assert.equal(tree.hasMore, false);
  const events = await transport.tools.call('dmt_events', { limit: 1 });
  assert.equal(normalizeEventsPage(events).items[0].eventId, 'e1');
  const comment = await transport.tools.call('dmt_comment', { taskId: 'm1', text: 'x' });
  assert.equal(comment.commentId, 'c1');
  const change = await transport.tools.call('dmt_change', { taskId: 'm1', field: 'delayedUntil', value: null, delayedUntil: null });
  assert.deepEqual(change.changedFields, ['delayedUntil']);
  assert.equal(calls[0].url, '/moss-team/client/tools/dmt_detail');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, undefined);
  assert.deepEqual(calls[0].body, { arguments: { taskId: 'm1', sections: ['core'] } });
  await assert.rejects(() => transport.tools.call('dmt_progress', { taskId: 'm1', field: 'reason', value: 'x' }, { commandId: 'cmd-3' }), (error) => error.code === 'read_model_stale' && error.retryable === true && error.source !== 'authority' && !error.message.includes('/secret'));
  const progressCall = calls.find((call) => call.url.endsWith('/dmt_progress'));
  assert.deepEqual(progressCall.body, { arguments: { taskId: 'm1', field: 'reason', value: 'x', commandId: 'cmd-3' }, commandId: 'cmd-3' });
  await assert.rejects(() => transport.tools.call('dmt_change', { taskId: 'm1', field: 'title', value: 'x' }), (error) => error.code === 'revision_conflict' && error.retryable === false);
  const count = calls.length;
  await assert.rejects(() => transport.tools.call('dmt_export', { to: 'x.md' }), (error) => error.code === 'invalid_action');
  await assert.rejects(() => transport.tools.call('http://evil', {}), (error) => error.code === 'invalid_action');
  assert.equal(calls.length, count);
});

test('tool transport also accepts direct tool data and legacy result wrapper without double-envelope hacks', async () => {
  const direct = createBrowserUiTransport({ teamId: 'team-1', fetchImpl: async () => jsonResponse({ core: { id: 'm1', title: 'Direct', status: 'todo' }, sections: ['core'] }) });
  const directResult = await direct.tools.call('dmt_detail', { taskId: 'm1' });
  assert.equal(normalizeDetail(directResult).core.title, 'Direct');
  const wrapped = createBrowserUiTransport({ teamId: 'team-1', fetchImpl: async () => jsonResponse({ ok: true, result: { ok: true, data: { core: { id: 'm2', title: 'Wrapped', status: 'todo' }, sections: ['core'] } } }) });
  const wrappedResult = await wrapped.tools.call('dmt_detail', { taskId: 'm2' });
  assert.equal(normalizeDetail(wrappedResult).core.id, 'm2');
});
