import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskPanelController } from '../ui/controller.js';
import { uiError } from '../ui/errors.js';
import { snapshotBody, card, longPollBody, eventPreview, abortError, deferred, waitFor } from './ui-fixtures.mjs';

function scriptedEvents({ snapshots, polls = [] }) {
  const snapshotCalls = [];
  const pollCalls = [];
  let snapshotIndex = 0;
  let pollIndex = 0;
  const hang = (opts) => new Promise((resolve, reject) => {
    if (opts?.signal?.aborted) {
      reject(abortError());
      return;
    }
    opts?.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
  });
  const resolveItem = async (item, opts) => {
    if (typeof item === 'function') return item(opts);
    if (item instanceof Error) throw item;
    if (item && typeof item.then === 'function') return item;
    return structuredClone(item);
  };
  return {
    snapshotCalls,
    pollCalls,
    events: {
      async snapshot(opts = {}) {
        snapshotCalls.push({ at: Date.now(), signal: opts.signal });
        if (snapshots.length === 0) throw uiError('invalid_params', 'no snapshot scripted');
        const item = snapshots[Math.min(snapshotIndex, snapshots.length - 1)];
        snapshotIndex += 1;
        return resolveItem(item, opts);
      },
      async longPoll(opts = {}) {
        pollCalls.push({ at: Date.now(), sinceRev: opts.sinceRev, incarnation: opts.incarnation, waitMs: opts.waitMs, limit: opts.limit });
        const item = pollIndex < polls.length ? polls[pollIndex] : hang;
        pollIndex += 1;
        return resolveItem(item, opts);
      }
    }
  };
}

test('start loads snapshot, then long-polls with server cursor and stops cleanly', async () => {
  const script = scriptedEvents({
    snapshots: [snapshotBody({ cards: [card('m1', { attachmentsCount: 7 })] })],
    polls: [longPollBody({ rev: 5, events: [], nextCursor: '5' })]
  });
  const controller = createTaskPanelController({ events: script.events, retryBaseMs: 5, waitMs: 1234, limit: 17 });
  const ok = await controller.start();
  assert.equal(ok, true);
  const state = controller.getState();
  assert.equal(state.phase, 'ready');
  assert.equal(state.connection, 'live');
  assert.equal(state.cursor, '5');
  assert.equal(state.incarnation, 'inc-1');
  assert.equal(state.snapshot.cards[0].attachmentsCount, 7);
  await waitFor(() => script.pollCalls.length >= 1);
  assert.equal(script.pollCalls[0].sinceRev, '5');
  assert.equal(script.pollCalls[0].incarnation, 'inc-1');
  assert.equal(script.pollCalls[0].waitMs, 1234);
  assert.equal(script.pollCalls[0].limit, 17);
  await waitFor(() => controller.getState().connection === 'live');
  assert.equal(controller.getState().cursor, '5');
  controller.stop();
  assert.equal(controller.getState().connection, 'stopped');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(script.snapshotCalls.length, 1);
  controller.dispose();
});

test('event delta is recorded then authoritative snapshot refreshes without adding attachment deltas', async () => {
  const script = scriptedEvents({
    snapshots: [
      snapshotBody({ rev: 5, cards: [card('m1', { attachmentsCount: 7 })] }),
      snapshotBody({ rev: 6, cards: [card('m1', { attachmentsCount: 8 })] })
    ],
    polls: [
      longPollBody({ rev: 6, toRev: 6, events: [eventPreview('att-ev', { type: 'attachment.indexed', preview: '新增附件' })], nextCursor: '6' })
    ]
  });
  const controller = createTaskPanelController({ events: script.events, retryBaseMs: 5 });
  await controller.start();
  await waitFor(() => script.snapshotCalls.length >= 2 && controller.getState().rev === 6 && controller.getState().connection === 'live');
  await waitFor(() => controller.getState().snapshot.cards[0].attachmentsCount === 8);
  assert.equal(controller.getState().snapshot.cards[0].attachmentsCount, 8);
  assert.equal(controller.getState().events.length, 1);
  assert.equal(controller.getState().events[0].eventId, 'att-ev');
  await waitFor(() => script.pollCalls.length >= 2);
  assert.equal(script.pollCalls[1].sinceRev, '6');
  controller.stop();
  controller.dispose();
});

test('slow consumer fullSnapshotRequired discards partial window and rebuilds from snapshot cursor', async () => {
  const script = scriptedEvents({
    snapshots: [
      snapshotBody({ rev: 5, cards: [card('m1', { status: 'todo' })] }),
      snapshotBody({ rev: 9, cards: [card('m1', { status: 'inprocess' })] })
    ],
    polls: [
      longPollBody({ incarnation: 'inc-1', rev: 9, fromRev: 6, toRev: 7, events: [eventPreview('ev-partial')], nextCursor: '7', hasMore: true, truncated: true, omittedCount: 2, fullSnapshotRequired: true, snapshotCursor: '9' })
    ]
  });
  const states = [];
  const controller = createTaskPanelController({ events: script.events, retryBaseMs: 5 });
  controller.subscribe((state) => states.push({ connection: state.connection, reason: state.resyncReason, events: state.events.length }));
  await controller.start();
  await waitFor(() => script.snapshotCalls.length >= 2 && controller.getState().rev === 9 && controller.getState().connection === 'live');
  await waitFor(() => controller.getState().snapshot.cards[0].status === 'inprocess');
  assert.equal(controller.getState().events.some((event) => event.eventId === 'ev-partial'), false);
  assert.ok(states.some((item) => item.connection === 'resyncing' && item.reason === 'slow_consumer'));
  assert.equal(controller.getState().cursor, '9');
  await waitFor(() => script.pollCalls.length >= 2);
  assert.equal(script.pollCalls[1].sinceRev, '9');
  controller.stop();
  controller.dispose();
});

test('incarnation change in delta or flag triggers fresh snapshot and clears old generation events', async () => {
  const script = scriptedEvents({
    snapshots: [
      snapshotBody({ incarnation: 'inc-1', rev: 5, cards: [card('m1')] }),
      snapshotBody({ incarnation: 'inc-2', rev: 2, cards: [card('m1', { title: '新一代任务' })] })
    ],
    polls: [
      longPollBody({ incarnation: 'inc-2', rev: 2, toRev: 2, events: [eventPreview('ev-newgen')], nextCursor: '2' })
    ]
  });
  const controller = createTaskPanelController({ events: script.events, retryBaseMs: 5 });
  await controller.start();
  assert.equal(controller.getState().events.length, 0);
  await waitFor(() => controller.getState().incarnation === 'inc-2' && controller.getState().connection === 'live');
  assert.equal(controller.getState().snapshot.cards[0].title, '新一代任务');
  assert.equal(controller.getState().events.some((event) => event.eventId === 'ev-newgen'), false);
  controller.stop();
  controller.dispose();
});

test('429 waiter limit backs off by retryAfterMs, keeps cursor and recovers without snapshot churn', async () => {
  const script = scriptedEvents({
    snapshots: [snapshotBody({ rev: 5 })],
    polls: [
      uiError('waiter_limit_exceeded', undefined, { retryable: true, status: 429, retryAfterMs: 40 }),
      longPollBody({ rev: 5, events: [], nextCursor: '5' })
    ]
  });
  const controller = createTaskPanelController({ events: script.events, retryBaseMs: 1, retryMaxMs: 100 });
  const states = [];
  controller.subscribe((state) => states.push({ connection: state.connection, code: state.lastError?.code, retry: state.retry.attempt }));
  await controller.start();
  await waitFor(() => script.pollCalls.length >= 2 && controller.getState().connection === 'live');
  const elapsed = script.pollCalls[1].at - script.pollCalls[0].at;
  assert.ok(elapsed >= 28, `expected 429 backoff >= 28ms, got ${elapsed}`);
  assert.equal(script.snapshotCalls.length, 1);
  assert.equal(script.pollCalls[1].sinceRev, '5');
  assert.equal(script.pollCalls[1].incarnation, 'inc-1');
  assert.ok(states.some((state) => state.connection === 'retrying' && state.code === 'waiter_limit_exceeded'));
  assert.equal(controller.getState().cursor, '5');
  controller.stop();
  controller.dispose();
});

test('transient long-poll failure keeps confirmed board, reports reconnect, and does not refetch snapshot', async () => {
  const script = scriptedEvents({
    snapshots: [snapshotBody({ rev: 5, cards: [card('m1', { attachmentsCount: 2 })] })],
    polls: [
      uiError('events_feed_unavailable', undefined, { retryable: true, status: 503 }),
      longPollBody({ rev: 5, events: [], nextCursor: '5' })
    ]
  });
  const controller = createTaskPanelController({ events: script.events, retryBaseMs: 8 });
  const seen = [];
  controller.subscribe((state) => seen.push({ connection: state.connection, code: state.lastError?.code }));
  await controller.start();
  await waitFor(() => script.pollCalls.length >= 2 && controller.getState().connection === 'live');
  assert.ok(seen.some((item) => item.connection === 'retrying' && item.code === 'events_feed_unavailable'));
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().snapshot.cards[0].attachmentsCount, 2);
  assert.equal(script.snapshotCalls.length, 1);
  controller.stop();
  controller.dispose();
});

test('initial retryable error is visible then auto-retries to ready', async () => {
  const script = scriptedEvents({
    snapshots: [uiError('network_error', undefined, { retryable: true }), snapshotBody({ rev: 5 })],
    polls: []
  });
  const controller = createTaskPanelController({ events: script.events, retryBaseMs: 15, retryMaxMs: 100 });
  const started = controller.start();
  await waitFor(() => controller.getState().phase === 'error' && controller.getState().connection === 'retrying');
  assert.equal(controller.getState().error.code, 'network_error');
  assert.equal(controller.getState().snapshot, null);
  assert.equal(await started, true);
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().error, null);
  assert.equal(script.snapshotCalls.length, 2);
  controller.stop();
  controller.dispose();
});

test('non-retryable initial failure stops retries and manual refresh can recover', async () => {
  let fail = true;
  const script = scriptedEvents({
    snapshots: [
      () => {
        if (fail) throw uiError('unauthorized', undefined, { retryable: false, status: 401 });
        return snapshotBody({ rev: 5 });
      }
    ],
    polls: []
  });
  const controller = createTaskPanelController({ events: script.events, retryBaseMs: 1 });
  assert.equal(await controller.start(), false);
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().connection, 'error');
  assert.equal(controller.getState().error.code, 'unauthorized');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(script.snapshotCalls.length, 1);
  fail = false;
  assert.equal(await controller.refresh(), true);
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().error, null);
  controller.stop();
  controller.dispose();
});

test('refresh failure keeps last confirmed in-memory snapshot only with explicit stale marker', async () => {
  const script = scriptedEvents({
    snapshots: [
      snapshotBody({ rev: 5, cards: [card('m1', { attachmentsCount: 3 })] }),
      uiError('network_error', undefined, { retryable: true })
    ],
    polls: []
  });
  const controller = createTaskPanelController({ events: script.events, retryBaseMs: 10000, retryMaxMs: 10000 });
  await controller.start();
  const refreshing = controller.refresh();
  await waitFor(() => controller.getState().softError?.code === 'network_error');
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().connection, 'retrying');
  assert.equal(controller.getState().snapshot.rev, 5);
  assert.equal(controller.getState().snapshot.cards[0].attachmentsCount, 3);
  assert.equal(controller.getState().softError.retryable, true);
  controller.stop();
  assert.equal(await refreshing, false);
  controller.dispose();
  const fresh = createTaskPanelController({ events: scriptedEvents({ snapshots: [uiError('network_error', undefined, { retryable: true })] }).events, retryBaseMs: 10000 });
  const failed = fresh.start();
  await waitFor(() => fresh.getState().phase === 'error');
  assert.equal(fresh.getState().snapshot, null);
  assert.equal(fresh.getState().error.code, 'network_error');
  fresh.stop();
  await failed;
  fresh.dispose();
});

test('stop cancels an in-flight long-poll without surfacing an error or retrying', async () => {
  const waiting = deferred();
  const script = scriptedEvents({
    snapshots: [snapshotBody({ rev: 5 })],
    polls: [(opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(abortError()), { once: true });
      waiting.resolve(opts.signal);
    })]
  });
  const controller = createTaskPanelController({ events: script.events, retryBaseMs: 1 });
  await controller.start();
  const signal = await waiting.promise;
  assert.equal(signal.aborted, false);
  controller.stop();
  assert.equal(signal.aborted, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(controller.getState().connection, 'stopped');
  assert.equal(controller.getState().lastError, null);
  assert.equal(script.pollCalls.length, 1);
  controller.dispose();
});
