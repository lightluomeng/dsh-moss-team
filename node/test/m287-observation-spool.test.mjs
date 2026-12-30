import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ObservationSpool } from '../adapter/observation-spool.js';
import { MossTransportError } from '../adapter/http-client.js';
import { attachHost } from '../adapter/host-plugin.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m287-spool-'));
}

function envelope(id) {
  return { requestId: `evt-${id}`, hookName: 'session/event', seq: id };
}

function linesOf(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
}

function makeBus() {
  const listeners = new Map();
  return {
    ctx: {
      tools: undefined,
      on(event, listener) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {
          const index = list.indexOf(listener);
          if (index >= 0) list.splice(index, 1);
        };
      },
    },
    async emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) await listener(...args);
    },
  };
}

async function waitFor(predicate, timeoutMs = 1500) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('timed out waiting for spool condition');
    await sleep(2);
  }
}

function realIO() {
  const real = fs.promises;
  return {
    mkdir: (...args) => real.mkdir(...args),
    writeFile: (...args) => real.writeFile(...args),
    rename: (...args) => real.rename(...args),
    unlink: (...args) => real.unlink(...args),
  };
}

test('m287 enqueue burst stays non-blocking, bounds memory/disk, and coalesces trailing async snapshots', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  let writes = 0;
  let activeWrites = 0;
  let maxActiveWrites = 0;
  let releaseFirst;
  let signalFirst;
  const firstWriteStarted = new Promise((resolve) => { signalFirst = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let first = true;
  const base = realIO();
  const io = {
    ...base,
    async writeFile(tmp, data, encoding) {
      writes += 1;
      activeWrites += 1;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      try {
        if (first) {
          first = false;
          signalFirst();
          await firstGate;
        }
        return await base.writeFile(tmp, data, encoding);
      } finally {
        activeWrites -= 1;
      }
    },
  };
  const spool = new ObservationSpool({ filePath: file, client: { async postBatch() { return { results: [] }; } }, persistIO: io });
  try {
    const started = performance.now();
    for (let i = 0; i < 1100; i += 1) spool.enqueue(envelope(i));
    const enqueueWallMs = performance.now() - started;
    assert.ok(enqueueWallMs < 500, `burst enqueue took ${enqueueWallMs}ms`);
    assert.equal(spool.entries.length, 1000);
    assert.equal(spool.entries[0].envelope.requestId, 'evt-100');
    assert.equal(spool.entries.at(-1).envelope.requestId, 'evt-1099');
    assert.equal(spool.stats.enqueued, 1100);
    assert.equal(spool.stats.dropped, 100);
    assert.equal(spool.pendingPersist, true);
    await firstWriteStarted;
    assert.equal(writes, 1);
    assert.equal(activeWrites, 1);
    for (let i = 1100; i < 1105; i += 1) spool.enqueue(envelope(i));
    assert.equal(spool.entries.length, 1000);
    assert.equal(spool.entries[0].envelope.requestId, 'evt-105');
    assert.equal(spool.entries.at(-1).envelope.requestId, 'evt-1104');
    assert.equal(spool.stats.enqueued, 1105);
    assert.equal(spool.stats.dropped, 105);
    releaseFirst();
    const drained = await spool.drain();
    assert.equal(drained.ok, true);
    assert.equal(drained.entries, 1000);
    assert.equal(drained.persistedRevision, 1105);
    assert.equal(writes, 2);
    assert.equal(maxActiveWrites, 1);
    assert.equal(spool.stats.persistWrites, 2);
    assert.equal(spool.stats.persists, 2);
    assert.equal(spool.stats.persistFailures, 0);
    assert.equal(spool.pendingPersist, false);
    const persisted = linesOf(file).map((line) => JSON.parse(line).envelope.requestId);
    assert.equal(persisted.length, 1000);
    assert.equal(persisted[0], 'evt-105');
    assert.equal(persisted.at(-1), 'evt-1104');
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.includes('.tmp-')), []);
    await spool.close();
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 close is idempotent, rejects new enqueue, waits in-flight write and durably includes trailing entries', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const base = realIO();
  let first = true;
  let release;
  let signal;
  const started = new Promise((resolve) => { signal = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const io = {
    ...base,
    async writeFile(tmp, data, encoding) {
      if (first) {
        first = false;
        signal();
        await gate;
      }
      return base.writeFile(tmp, data, encoding);
    },
  };
  const spool = new ObservationSpool({ filePath: file, client: { async postBatch() { return { results: [] }; } }, persistDelayMs: 1, persistIO: io });
  try {
    spool.enqueue(envelope('a'));
    await started;
    spool.enqueue(envelope('b'));
    const firstClose = spool.close();
    const secondClose = spool.close();
    assert.equal(firstClose, secondClose);
    assert.throws(() => spool.enqueue(envelope('c')), (error) => error.code === 'spool_closed');
    assert.equal(spool.stats.enqueued, 2);
    release();
    const result = await firstClose;
    assert.deepEqual(result, { ok: true, entries: 2, persistedRevision: 2 });
    assert.equal(spool.stats.persistWrites, 2);
    assert.equal(spool.stats.persists, 2);
    assert.equal(spool.pendingPersist, false);
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-a', 'evt-b']);
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.includes('.tmp-')), []);
    const reloaded = new ObservationSpool({ filePath: file, client: { async postBatch() { return { results: [] }; } } });
    assert.deepEqual(reloaded.entries.map((entry) => entry.envelope.requestId), ['evt-a', 'evt-b']);
    assert.equal(await reloaded.dispose(), await reloaded.close());
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 flush persists retry metadata and ack removals before returning and restart preserves bounded state', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  let t = 1000;
  let fail = true;
  const client = {
    async postBatch(items) {
      if (fail) throw Object.assign(new Error('down'), { code: 'down' });
      return { results: items.map((item) => ({ eventId: item.requestId, status: 'accepted' })) };
    },
  };
  const spool = new ObservationSpool({ filePath: file, client, now: () => t, retryBaseMs: 100, retryMaxMs: 1000 });
  try {
    spool.enqueue(envelope(1));
    spool.enqueue(envelope(2));
    const first = await spool.flush();
    assert.equal(first.acked, 0);
    assert.equal(spool.stats.failedFlushes, 1);
    assert.equal(spool.entries.length, 2);
    const persistedRetry = linesOf(file).map((line) => JSON.parse(line));
    assert.equal(persistedRetry.length, 2);
    assert.equal(persistedRetry[0].attempts, 1);
    assert.equal(persistedRetry[0].lastError, 'down');
    assert.equal(persistedRetry[0].nextAttemptAt, 1100);
    await spool.close();
    fail = false;
    t = 5000;
    const reloaded = new ObservationSpool({ filePath: file, client, now: () => t, retryBaseMs: 100, retryMaxMs: 1000 });
    assert.equal(reloaded.entries.length, 2);
    assert.equal(reloaded.entries.every((entry) => entry.attempts === 1 && entry.lastError === 'down'), true);
    const second = await reloaded.flush();
    assert.equal(second.acked, 2);
    assert.equal(second.remaining, 0);
    assert.equal(reloaded.entries.length, 0);
    assert.equal(reloaded.stats.acked, 2);
    assert.equal(fs.readFileSync(file, 'utf8'), '');
    await reloaded.close();
    const final = new ObservationSpool({ filePath: file, client, now: () => t });
    assert.equal(final.entries.length, 0);
    await final.close();
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 recovery quarantines corrupt and truncated lines, keeps valid entries, and trims over-limit files', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const valid0 = JSON.stringify({ envelope: envelope(0), attempts: 2, lastError: 'old', nextAttemptAt: 123 });
  const valid1 = JSON.stringify({ envelope: envelope(1), attempts: 0, lastError: null, nextAttemptAt: 0 });
  fs.writeFileSync(file, [valid0, '{"broken', '{"foo":1}', valid1, ''].join('\n'), 'utf8');
  const client = { async postBatch() { return { results: [] }; }, callCount: 0 };
  const spool = new ObservationSpool({ filePath: file, client });
  try {
    assert.deepEqual(spool.entries.map((entry) => entry.envelope.requestId), ['evt-0', 'evt-1']);
    assert.equal(spool.entries[0].attempts, 2);
    assert.equal(spool.stats.corruptEntries, 2);
    assert.equal(spool.stats.quarantined, 2);
    assert.equal(spool.warnings.filter((warning) => warning.code === 'spool_corrupt_entries').length, 1);
    assert.ok(spool.corruptQuarantinePath);
    const quarantined = fs.readFileSync(spool.corruptQuarantinePath, 'utf8').split(/\r?\n/).filter(Boolean);
    assert.deepEqual(quarantined, ['{"broken', '{"foo":1}']);
    await spool.drain();
    assert.equal(spool.stats.persistWrites, 1);
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-0', 'evt-1']);
    await spool.close();
    const clean = new ObservationSpool({ filePath: file, client });
    assert.equal(clean.entries.length, 2);
    assert.equal(clean.stats.corruptEntries, 0);
    assert.equal(clean.corruptQuarantinePath, null);
    await clean.close();

    const overFile = path.join(root, 'over.jsonl');
    fs.writeFileSync(overFile, Array.from({ length: 5 }, (_, i) => JSON.stringify({ envelope: envelope(i), attempts: 0, lastError: null, nextAttemptAt: 0 })).join('\n') + '\n', 'utf8');
    const bounded = new ObservationSpool({ filePath: overFile, client, maxItems: 3 });
    assert.deepEqual(bounded.entries.map((entry) => entry.envelope.requestId), ['evt-2', 'evt-3', 'evt-4']);
    assert.equal(bounded.stats.dropped, 2);
    assert.equal(bounded.warnings.some((warning) => warning.code === 'spool_over_limit_recovered'), true);
    await bounded.drain();
    assert.equal(linesOf(overFile).length, 3);
    assert.equal(fs.statSync(overFile).size > 0, true);
    await bounded.close();
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 async persist failure retains entries and retries with bounded warning, and close failure rejects without losing memory', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const base = realIO();
  let failures = 1;
  let writes = 0;
  const io = {
    ...base,
    async writeFile(tmp, data, encoding) {
      writes += 1;
      if (failures > 0) {
        failures -= 1;
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      return base.writeFile(tmp, data, encoding);
    },
  };
  const spool = new ObservationSpool({ filePath: file, client: { async postBatch() { return { results: [] }; } }, persistDelayMs: 1, persistRetryBaseMs: 5, persistRetryMaxMs: 10, persistIO: io });
  try {
    spool.enqueue(envelope('r1'));
    spool.enqueue(envelope('r2'));
    await waitFor(() => spool.stats.persists === 1 && fs.existsSync(file), 1500);
    assert.equal(writes, 2);
    assert.equal(spool.stats.persistWrites, 2);
    assert.equal(spool.stats.persistFailures, 1);
    assert.equal(spool.stats.persists, 1);
    assert.equal(spool.entries.length, 2);
    assert.equal(spool.warnings.filter((warning) => warning.code === 'spool_persist_failed').length, 1);
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-r1', 'evt-r2']);
    await spool.close();
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }

  const root2 = tempRoot();
  const file2 = path.join(root2, 'spool.jsonl');
  let failAll = true;
  const io2 = {
    ...base,
    async writeFile(tmp, data, encoding) {
      if (failAll) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return base.writeFile(tmp, data, encoding);
    },
  };
  const closing = new ObservationSpool({ filePath: file2, client: { async postBatch() { return { results: [] }; } }, persistDelayMs: 1000, persistIO: io2 });
  try {
    closing.enqueue(envelope('close-fail'));
    await assert.rejects(() => closing.close(), (error) => error.code === 'ENOSPC');
    assert.equal(closing.entries.length, 1);
    assert.equal(closing.pendingPersist, true);
    assert.equal(closing.stats.persistFailures, 1);
    assert.equal(fs.existsSync(file2), false);
    failAll = false;
    const recovered = await closing.close();
    assert.equal(recovered.ok, true);
    assert.equal(recovered.entries, 1);
    assert.equal(closing.pendingPersist, false);
    assert.deepEqual(linesOf(file2).map((line) => JSON.parse(line).envelope.requestId), ['evt-close-fail']);
  } finally {
    await closing.close().catch(() => {});
    fs.rmSync(root2, { recursive: true, force: true });
  }
});

test('m287 partial write and rename failures preserve prior durable snapshot and memory until retry succeeds', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const base = realIO();
  let mode = 'ok';
  const io = {
    ...base,
    async writeFile(tmp, data, encoding) {
      if (mode === 'partial') {
        await base.mkdir(path.dirname(tmp), { recursive: true });
        await base.writeFile(tmp, '{"truncated":', 'utf8');
        throw Object.assign(new Error('disk full after partial'), { code: 'ENOSPC' });
      }
      return base.writeFile(tmp, data, encoding);
    },
    async rename(tmp, target) {
      if (mode === 'rename') throw Object.assign(new Error('rename denied'), { code: 'EXDEV' });
      return base.rename(tmp, target);
    },
  };
  const spool = new ObservationSpool({ filePath: file, client: { async postBatch() { return { results: [] }; } }, persistDelayMs: 10000, persistRetryBaseMs: 500, persistRetryMaxMs: 1000, persistIO: io });
  try {
    spool.enqueue(envelope('old'));
    await spool.drain();
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-old']);
    mode = 'partial';
    spool.enqueue(envelope('new1'));
    await assert.rejects(() => spool.drain(), (error) => error.code === 'ENOSPC');
    assert.equal(spool.entries.length, 2);
    assert.equal(spool.pendingPersist, true);
    assert.equal(spool.stats.persistFailures, 1);
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-old']);
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.includes('.tmp-')), []);
    mode = 'ok';
    await spool.drain();
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-old', 'evt-new1']);
    mode = 'rename';
    spool.enqueue(envelope('new2'));
    await assert.rejects(() => spool.drain(), (error) => error.code === 'EXDEV');
    assert.equal(spool.entries.length, 3);
    assert.equal(spool.pendingPersist, true);
    assert.equal(spool.stats.persistFailures, 2);
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-old', 'evt-new1']);
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.includes('.tmp-')), []);
    mode = 'ok';
    await spool.drain();
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-old', 'evt-new1', 'evt-new2']);
    assert.equal(spool.stats.persists, 3);
    await spool.close();
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 host dispose awaits pending spool persistence and preserves timed-out observations', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const bus = makeBus();
  const client = {
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook() { throw new MossTransportError('network', 'down'); },
  };
  const state = await attachHost(bus.ctx, {
    client, registerTools: false, forwardHooks: true, leaderModePolicy: false, spoolPath: file,
    spoolPersistDelayMs: 60000, attachPrompts: false, teamAutoEnable: false, constraints: { enabled: false },
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'member', memberId: 'm-1' }),
  });
  try {
    await bus.emit('session/event', { session: { id: 's-host-spool' }, type: 'session/event' });
    await waitFor(() => state.spool.stats.enqueued === 1, 1500);
    assert.equal(fs.existsSync(file), false);
    const disposeResult = state.dispose();
    assert.equal(typeof disposeResult?.then, 'function');
    await disposeResult;
    assert.equal(state.spool.pendingPersist, false);
    assert.equal(state.spool.entries.length, 1);
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.hookName), ['session/event']);
  } finally {
    await state.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 close waits for in-flight flush ack, persists the final revision before resolving, and forbids later mutation or writes', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  let release;
  const batchCalls = [];
  const client = {
    postBatch(items) {
      batchCalls.push(items);
      return new Promise((resolve) => { release = resolve; });
    },
  };
  const spool = new ObservationSpool({ filePath: file, client, persistDelayMs: 10000 });
  try {
    spool.enqueue(envelope('a1'));
    await spool.drain();
    assert.equal(spool.stats.persistWrites, 1);
    const flushPromise = spool.flush();
    assert.equal(batchCalls.length, 1);
    const closePromise = spool.close();
    let closeSettled = false;
    closePromise.then(() => { closeSettled = true; }, () => { closeSettled = true; });
    await sleep(10);
    assert.equal(closeSettled, false);
    assert.equal(spool._closed, false);
    assert.equal(spool._closing, true);
    assert.equal(spool.entries.length, 1);
    assert.equal(spool.stats.persistWrites, 1);
    const secondFlush = spool.flush();
    assert.equal(batchCalls.length, 1);
    release({ results: [{ eventId: 'evt-a1', status: 'accepted' }] });
    const [flushResult, closeResult] = await Promise.all([flushPromise, closePromise]);
    assert.deepEqual(flushResult, { sent: 1, acked: 1, remaining: 0 });
    assert.deepEqual(await secondFlush, flushResult);
    assert.deepEqual(closeResult, { ok: true, entries: 0, persistedRevision: 2 });
    assert.equal(spool._closed, true);
    assert.equal(spool._closing, false);
    assert.equal(spool.entries.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), '');
    assert.equal(spool.stats.persistWrites, 2);
    assert.equal(spool.stats.persists, 2);
    assert.equal(spool.pendingPersist, false);
    assert.equal(spool._flushTimer, undefined);
    assert.equal(spool._timer, null);
    assert.equal(spool._persistTimer, null);
    assert.equal(spool._flushing, null);
    const afterClosed = await spool.flush();
    assert.deepEqual(afterClosed, { sent: 0, acked: 0, remaining: 0, closed: true });
    assert.equal(batchCalls.length, 1);
    assert.equal(spool.stats.persistWrites, 2);
    const revisionAtClose = spool._revision;
    const persistedRevisionAtClose = spool._persistedRevision;
    await sleep(15);
    assert.equal(spool.stats.persistWrites, 2);
    assert.equal(spool.entries.length, 0);
    assert.equal(spool._revision, revisionAtClose);
    assert.equal(spool._persistedRevision, persistedRevisionAtClose);
    assert.equal(fs.readFileSync(file, 'utf8'), '');
    assert.deepEqual(await spool.close(), closeResult);
    assert.deepEqual(await spool.dispose(), closeResult);
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 close waits for in-flight duplicate, rejected, retryable and thrown flush outcomes and persists the final state', async () => {
  for (const mode of ['duplicate', 'nonretry', 'retry-result', 'throw-error']) {
    const root = tempRoot();
    const file = path.join(root, 'spool.jsonl');
    let release;
    let calls = 0;
    const client = {
      postBatch() {
        calls += 1;
        return new Promise((resolve, reject) => { release = { resolve, reject }; });
      },
    };
    const spool = new ObservationSpool({ filePath: file, client, persistDelayMs: 10000, retryBaseMs: 100, retryMaxMs: 1000, now: () => 1000 });
    try {
      spool.enqueue(envelope(mode));
      await spool.drain();
      const flushPromise = spool.flush();
      const closePromise = spool.close();
      if (mode === 'duplicate') release.resolve({ results: [{ eventId: `evt-${mode}`, status: 'duplicate' }] });
      else if (mode === 'nonretry') release.resolve({ results: [{ eventId: `evt-${mode}`, status: 'rejected', retryable: false, code: 'invalid' }] });
      else if (mode === 'retry-result') release.resolve({ results: [{ eventId: `evt-${mode}`, status: 'retryable', code: 'busy' }] });
      else release.reject(Object.assign(new Error('down'), { code: 'down' }));
      const [flushResult, closeResult] = await Promise.all([flushPromise, closePromise]);
      if (mode === 'retry-result') assert.deepEqual(flushResult, { sent: 1, acked: 0, remaining: 1 });
      else if (mode === 'duplicate' || mode === 'nonretry') assert.deepEqual(flushResult, { sent: 1, acked: 1, remaining: 0 });
      else assert.deepEqual(flushResult, { sent: 0, acked: 0, remaining: 1, error: 'down' });
      const retained = mode === 'retry-result' || mode === 'throw-error';
      assert.deepEqual(closeResult, { ok: true, entries: retained ? 1 : 0, persistedRevision: 2 });
      assert.equal(calls, 1);
      const disk = linesOf(file).map((line) => JSON.parse(line));
      assert.equal(spool.entries.length, retained ? 1 : 0);
      assert.equal(disk.length, retained ? 1 : 0);
      if (retained) {
        const expectedLastError = mode === 'retry-result' ? 'busy' : 'down';
        assert.equal(spool.entries[0].attempts, 1);
        assert.equal(spool.entries[0].lastError, expectedLastError);
        assert.equal(disk[0].attempts, 1);
        assert.equal(disk[0].lastError, expectedLastError);
      }
      assert.equal(spool.stats.persistWrites, 2);
      assert.equal(spool.stats.persists, 2);
      assert.equal(spool.pendingPersist, false);
      assert.equal(spool._persistTimer, null);
      assert.equal(spool._timer, null);
      assert.equal(spool._closed, true);
      assert.equal(spool.stats.failedFlushes, mode === 'throw-error' ? 1 : 0);
      assert.equal(spool.stats.duplicate, mode === 'duplicate' ? 1 : 0);
      assert.equal(spool.stats.rejected, mode === 'nonretry' ? 1 : 0);
      assert.equal(spool.warnings.some((warning) => warning.code === 'observation_rejected'), mode === 'nonretry');
    } finally {
      await spool.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('m287 persistent local ENOSPC during in-flight ack flush is explicit, close rejects and retries truthfully until persisted', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const base = realIO();
  let failPersist = false;
  let writes = 0;
  const io = {
    ...base,
    async writeFile(tmp, data, encoding) {
      writes += 1;
      if (failPersist) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return base.writeFile(tmp, data, encoding);
    },
  };
  let release;
  let batchCalls = 0;
  const client = {
    postBatch() {
      batchCalls += 1;
      return new Promise((resolve) => { release = resolve; });
    },
  };
  const spool = new ObservationSpool({ filePath: file, client, persistIO: io, persistDelayMs: 10000, persistRetryBaseMs: 10, persistRetryMaxMs: 20 });
  try {
    spool.enqueue(envelope('b1'));
    await spool.drain();
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-b1']);
    failPersist = true;
    const flushPromise = spool.flush();
    const closePromise = spool.close();
    const settled = Promise.allSettled([flushPromise, closePromise]);
    release({ results: [{ eventId: 'evt-b1', status: 'accepted' }] });
    const [flushOutcome, closeOutcome] = await settled;
    assert.equal(flushOutcome.status, 'fulfilled');
    assert.deepEqual(flushOutcome.value, { sent: 1, acked: 1, remaining: 0, persisted: false, persistError: 'ENOSPC' });
    assert.equal(closeOutcome.status, 'rejected');
    assert.equal(closeOutcome.reason.code, 'ENOSPC');
    assert.equal(spool._closed, false);
    assert.equal(spool._closing, false);
    assert.equal(spool._closePromise, null);
    assert.equal(spool.entries.length, 0);
    assert.equal(spool.pendingPersist, true);
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-b1']);
    assert.equal(spool.stats.persistFailures, 2);
    assert.equal(spool.stats.persistWrites, writes);
    assert.equal(writes, 3);
    await assert.rejects(() => spool.close(), (error) => error.code === 'ENOSPC');
    await assert.rejects(() => spool.dispose(), (error) => error.code === 'ENOSPC');
    await assert.rejects(() => spool.drain(), (error) => error.code === 'ENOSPC');
    assert.equal(spool._closed, false);
    assert.equal(spool._closePromise, null);
    assert.equal(spool.pendingPersist, true);
    assert.equal(spool.entries.length, 0);
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-b1']);
    assert.equal(batchCalls, 1);
    failPersist = false;
    const recovered = await spool.close();
    assert.deepEqual(recovered, { ok: true, entries: 0, persistedRevision: 2 });
    assert.equal(spool._closed, true);
    assert.equal(spool.pendingPersist, false);
    assert.equal(fs.readFileSync(file, 'utf8'), '');
    assert.equal(batchCalls, 1);
    assert.equal(spool.stats.acked, 1);
    assert.deepEqual(await spool.close(), recovered);
    assert.deepEqual(await spool.dispose(), recovered);
    assert.deepEqual(await spool.flush(), { sent: 0, acked: 0, remaining: 0, closed: true });
    assert.equal(batchCalls, 1);
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 transient ENOSPC on in-flight flush is reported and close completes it on retry', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const base = realIO();
  let failNextPersist = false;
  const io = {
    ...base,
    async writeFile(tmp, data, encoding) {
      if (failNextPersist) {
        failNextPersist = false;
        throw Object.assign(new Error('disk full once'), { code: 'ENOSPC' });
      }
      return base.writeFile(tmp, data, encoding);
    },
  };
  let release;
  const client = { postBatch() { return new Promise((resolve) => { release = resolve; }); } };
  const spool = new ObservationSpool({ filePath: file, client, persistIO: io, persistDelayMs: 10000 });
  try {
    spool.enqueue(envelope('t1'));
    await spool.drain();
    failNextPersist = true;
    const flushPromise = spool.flush();
    const closePromise = spool.close();
    release({ results: [{ eventId: 'evt-t1', status: 'accepted' }] });
    const [flushResult, closeResult] = await Promise.all([flushPromise, closePromise]);
    assert.deepEqual(flushResult, { sent: 1, acked: 1, remaining: 0, persisted: false, persistError: 'ENOSPC' });
    assert.deepEqual(closeResult, { ok: true, entries: 0, persistedRevision: 2 });
    assert.equal(spool.stats.persistFailures, 1);
    assert.equal(spool.stats.persistWrites, 3);
    assert.equal(spool.pendingPersist, false);
    assert.equal(fs.readFileSync(file, 'utf8'), '');
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 new flush is blocked while closing without in-flight flush and no writes occur after close', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const base = realIO();
  let gate = null;
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  let writes = 0;
  const io = {
    ...base,
    async writeFile(tmp, data, encoding) {
      writes += 1;
      if (gate) {
        const current = gate;
        gate = null;
        signalStarted();
        await current;
      }
      return base.writeFile(tmp, data, encoding);
    },
  };
  let batchCalls = 0;
  const client = { async postBatch() { batchCalls += 1; return { results: [] }; } };
  const spool = new ObservationSpool({ filePath: file, client, persistIO: io, persistDelayMs: 10000 });
  try {
    spool.enqueue(envelope('c1'));
    await spool.drain();
    let releaseGate;
    gate = new Promise((resolve) => { releaseGate = resolve; });
    spool.enqueue(envelope('c2'));
    const closing = spool.close();
    await started;
    assert.equal(spool._closing, true);
    assert.equal(spool._closed, false);
    const duringClose = await spool.flush();
    assert.deepEqual(duringClose, { sent: 0, acked: 0, remaining: 2, closing: true });
    assert.equal(batchCalls, 0);
    assert.throws(() => spool.enqueue(envelope('c3')), (error) => error.code === 'spool_closed');
    releaseGate();
    const result = await closing;
    assert.deepEqual(result, { ok: true, entries: 2, persistedRevision: 2 });
    assert.equal(batchCalls, 0);
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-c1', 'evt-c2']);
    assert.equal(spool._persistTimer, null);
    assert.equal(spool._timer, null);
    const writesAtClose = writes;
    const afterClose = await spool.flush();
    assert.deepEqual(afterClose, { sent: 0, acked: 0, remaining: 2, closed: true });
    await sleep(15);
    assert.equal(writes, writesAtClose);
    assert.equal(batchCalls, 0);
    assert.equal(spool.pendingPersist, false);
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 drain waits for in-flight flush ack/retry/error mutations and then persists the terminal state', async () => {
  for (const mode of ['accepted', 'retry-result', 'throw-error']) {
    const root = tempRoot();
    const file = path.join(root, 'spool.jsonl');
    let release;
    let calls = 0;
    const client = {
      postBatch() {
        calls += 1;
        return new Promise((resolve, reject) => { release = { resolve, reject }; });
      },
    };
    const spool = new ObservationSpool({ filePath: file, client, persistDelayMs: 10000, retryBaseMs: 100, retryMaxMs: 1000, now: () => 1000 });
    try {
      spool.enqueue(envelope(mode));
      await spool.drain();
      const flushPromise = spool.flush();
      const drainPromise = spool.drain();
      let drainSettled = false;
      drainPromise.then(() => { drainSettled = true; }, () => { drainSettled = true; });
      await sleep(10);
      assert.equal(drainSettled, false);
      if (mode === 'accepted') release.resolve({ results: [{ eventId: `evt-${mode}`, status: 'accepted' }] });
      else if (mode === 'retry-result') release.resolve({ results: [{ eventId: `evt-${mode}`, status: 'retryable', code: 'busy' }] });
      else release.reject(Object.assign(new Error('down'), { code: 'down' }));
      const [flushResult, drainResult] = await Promise.all([flushPromise, drainPromise]);
      if (mode === 'accepted') {
        assert.deepEqual(flushResult, { sent: 1, acked: 1, remaining: 0 });
        assert.deepEqual(drainResult, { ok: true, entries: 0, persistedRevision: 2 });
        assert.equal(fs.readFileSync(file, 'utf8'), '');
      } else {
        assert.equal(spool.entries.length, 1);
        assert.equal(spool.entries[0].attempts, 1);
        assert.equal(spool.entries[0].lastError, mode === 'retry-result' ? 'busy' : 'down');
        assert.equal(drainResult.ok, true);
        assert.equal(drainResult.entries, 1);
        assert.equal(drainResult.persistedRevision, 2);
        const disk = linesOf(file).map((line) => JSON.parse(line));
        assert.equal(disk[0].attempts, 1);
      }
      if (mode === 'retry-result') assert.deepEqual(flushResult, { sent: 1, acked: 0, remaining: 1 });
      if (mode === 'throw-error') assert.deepEqual(flushResult, { sent: 0, acked: 0, remaining: 1, error: 'down' });
      assert.equal(calls, 1);
      assert.equal(spool.pendingPersist, false);
      assert.equal(spool._persistTimer, null);
      assert.equal(spool._timer, null);
    } finally {
      await spool.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('m287 stop cancels only the remote tick while in-flight persistence completes; close during start tick leaves no timer or trailing write', async () => {
  for (const action of ['stop', 'close']) {
    const root = tempRoot();
    const file = path.join(root, 'spool.jsonl');
    let release;
    let calls = 0;
    const client = {
      postBatch() {
        calls += 1;
        return new Promise((resolve) => { release = resolve; });
      },
    };
    const spool = new ObservationSpool({ filePath: file, client, persistDelayMs: 10000, retryBaseMs: 100, retryMaxMs: 50 });
    try {
      spool.enqueue(envelope(action));
      await spool.drain();
      spool.start();
      assert.equal(spool._started, true);
      await waitFor(() => calls === 1, 1500);
      let closing;
      if (action === 'stop') spool.stop();
      else closing = spool.close();
      if (action === 'stop') {
        assert.equal(spool._started, false);
        assert.equal(spool._timer, null);
      }
      release({ results: [{ eventId: `evt-${action}`, status: 'accepted' }] });
      if (action === 'close') assert.deepEqual(await closing, { ok: true, entries: 0, persistedRevision: 2 });
      else await waitFor(() => spool.entries.length === 0 && spool.pendingPersist === false, 1500);
      await sleep(25);
      assert.equal(calls, 1);
      assert.equal(spool.stats.acked, 1);
      assert.equal(fs.readFileSync(file, 'utf8'), '');
      assert.equal(spool._timer, null);
      assert.equal(spool._persistTimer, null);
      assert.equal(spool.pendingPersist, false);
      if (action === 'stop') assert.equal(spool._closed, false);
      else assert.equal(spool._closed, true);
    } finally {
      await spool.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('m287 non-serializable enqueue is rejected atomically and render-time serialization failure is caught without unhandled rejection or lost memory', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const base = realIO();
  const io = { ...base, async writeFile(tmp, data, encoding) { await sleep(3); return base.writeFile(tmp, data, encoding); } };
  const client = { async postBatch() { return { results: [] }; } };
  const spool = new ObservationSpool({ filePath: file, client, persistIO: io, persistDelayMs: 5, persistRetryBaseMs: 5, persistRetryMaxMs: 10 });
  try {
    const circular = {};
    circular.self = circular;
    assert.throws(() => spool.enqueue({ requestId: 'evt-circular', circular }), (error) => error.code === 'spool_serialization_failed' && Boolean(error.cause));
    assert.throws(() => spool.enqueue({ requestId: 'evt-bigint', count: 1n }), (error) => error.code === 'spool_serialization_failed' && Boolean(error.cause));
    assert.equal(spool.entries.length, 0);
    assert.equal(spool.stats.enqueued, 0);
    assert.equal(spool.stats.persistWrites, 0);
    assert.equal(spool.pendingPersist, false);
    await sleep(15);
    assert.equal(spool.stats.persistWrites, 0);
    const cached = envelope('cached');
    spool.enqueue(cached);
    cached.self = cached;
    await spool.drain();
    assert.equal(linesOf(file).length, 1);
    assert.equal(JSON.parse(linesOf(file)[0]).envelope.self, undefined);
    await spool.close();

    const loadedFile = path.join(root, 'loaded.jsonl');
    fs.writeFileSync(loadedFile, JSON.stringify({ envelope: envelope('loaded'), attempts: 0, lastError: null, nextAttemptAt: 0 }) + '\n', 'utf8');
    const loaded = new ObservationSpool({ filePath: loadedFile, client, persistIO: io, persistDelayMs: 1, persistRetryBaseMs: 5, persistRetryMaxMs: 10 });
    try {
      loaded.entries[0].envelope.self = loaded.entries[0].envelope;
      loaded.enqueue(envelope('fresh'));
      await waitFor(() => loaded.stats.persistFailures === 1, 1500);
      assert.equal(loaded.entries.length, 2);
      assert.equal(loaded.pendingPersist, true);
      assert.equal(loaded._persistTimer, null);
      assert.equal(loaded.warnings.some((warning) => warning.message.includes('spool_serialization_failed')), true);
      await assert.rejects(() => loaded.drain(), (error) => error.code === 'spool_serialization_failed');
      assert.equal(loaded.entries.length, 2);
      delete loaded.entries[0].envelope.self;
      await loaded.drain();
      assert.equal(linesOf(loadedFile).length, 2);
      const result = await loaded.close();
      assert.deepEqual(result, { ok: true, entries: 2, persistedRevision: 1 });
    } finally {
      await loaded.close().catch(() => {});
    }
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 failed close leaves the spool open and retryable, accepts new enqueue, and a later close persists both generations of entries', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const base = realIO();
  let fail = true;
  let writes = 0;
  const io = {
    ...base,
    async writeFile(tmp, data, encoding) {
      writes += 1;
      if (fail) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return base.writeFile(tmp, data, encoding);
    },
  };
  const spool = new ObservationSpool({ filePath: file, client: { async postBatch() { return { results: [] }; } }, persistIO: io, persistDelayMs: 10000 });
  try {
    spool.enqueue(envelope('first'));
    await assert.rejects(() => spool.close(), (error) => error.code === 'ENOSPC');
    assert.equal(spool._closed, false);
    assert.equal(spool._closing, false);
    assert.equal(spool._closePromise, null);
    assert.equal(spool.entries.length, 1);
    assert.equal(spool.stats.enqueued, 1);
    assert.equal(writes, 1);
    spool.enqueue(envelope('second'));
    assert.equal(spool.entries.length, 2);
    assert.equal(spool.stats.enqueued, 2);
    assert.equal(spool.pendingPersist, true);
    fail = false;
    const result = await spool.close();
    assert.deepEqual(result, { ok: true, entries: 2, persistedRevision: 2 });
    assert.deepEqual(linesOf(file).map((line) => JSON.parse(line).envelope.requestId), ['evt-first', 'evt-second']);
    assert.equal(spool.stats.persists, 1);
    assert.equal(spool.stats.persistFailures, 1);
    assert.throws(() => spool.enqueue(envelope('third')), (error) => error.code === 'spool_closed');
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m287 transient rename failure during in-flight ack flush is reported and close retries to a truthful success', async () => {
  const root = tempRoot();
  const file = path.join(root, 'spool.jsonl');
  const base = realIO();
  let failNextRename = false;
  let writes = 0;
  const io = {
    ...base,
    async writeFile(tmp, data, encoding) { writes += 1; return base.writeFile(tmp, data, encoding); },
    async rename(tmp, target) {
      if (failNextRename) {
        failNextRename = false;
        throw Object.assign(new Error('rename denied'), { code: 'EXDEV' });
      }
      return base.rename(tmp, target);
    },
  };
  let release;
  const client = { postBatch() { return new Promise((resolve) => { release = resolve; }); } };
  const spool = new ObservationSpool({ filePath: file, client, persistIO: io, persistDelayMs: 10000 });
  try {
    spool.enqueue(envelope('rn1'));
    await spool.drain();
    failNextRename = true;
    const flushPromise = spool.flush();
    const closePromise = spool.close();
    release({ results: [{ eventId: 'evt-rn1', status: 'accepted' }] });
    const [flushResult, closeResult] = await Promise.all([flushPromise, closePromise]);
    assert.deepEqual(flushResult, { sent: 1, acked: 1, remaining: 0, persisted: false, persistError: 'EXDEV' });
    assert.deepEqual(closeResult, { ok: true, entries: 0, persistedRevision: 2 });
    assert.equal(spool.stats.persistFailures, 1);
    assert.equal(writes, 3);
    assert.equal(spool.pendingPersist, false);
    assert.equal(fs.readFileSync(file, 'utf8'), '');
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.includes('.tmp-')), []);
  } finally {
    await spool.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
