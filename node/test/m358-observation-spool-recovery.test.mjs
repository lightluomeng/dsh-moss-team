import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ObservationSpool } from '../adapter/observation-spool.js';

test('m358 recovered spool aligns the timer to the earliest persisted nextAttemptAt instead of spinning until it is due', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m358-spool-'));
  const file = path.join(root, 'spool.jsonl');
  let clock = 1000;
  let calls = 0;
  const client = {
    async postBatch(batch) {
      calls += 1;
      return { results: batch.map(envelope => ({ eventId: envelope.requestId, status: 'accepted' })) };
    },
  };
  try {
    fs.writeFileSync(file, JSON.stringify({ envelope: { requestId: 'evt-future', hookName: 'session/event', seq: 1 }, attempts: 2, lastError: 'busy', nextAttemptAt: 5000 }) + '\n');
    const spool = new ObservationSpool({ filePath: file, client, persistDelayMs: 10000, retryBaseMs: 100, retryMaxMs: 50, now: () => clock });
    try {
      assert.equal(spool.entries.length, 1);
      assert.equal(spool._nextAttemptAt, 5000);
      spool.start();
      await sleep(120);
      assert.equal(calls, 0, 'must not flush before the persisted nextAttemptAt');
      assert.equal(spool.entries.length, 1);
      clock = 5000;
      const deadline = Date.now() + 2000;
      while (calls === 0 && Date.now() < deadline) await sleep(10);
      assert.equal(calls, 1);
      assert.equal(spool.stats.acked, 1);
      assert.equal(spool.entries.length, 0);
    } finally {
      spool.stop();
      await spool.close().catch(() => {});
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m358 recovered spool with an already due entry flushes on the first tick', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m358-spool-due-'));
  const file = path.join(root, 'spool.jsonl');
  let calls = 0;
  const client = {
    async postBatch(batch) {
      calls += 1;
      return { results: batch.map(envelope => ({ eventId: envelope.requestId, status: 'accepted' })) };
    },
  };
  try {
    fs.writeFileSync(file, JSON.stringify({ envelope: { requestId: 'evt-due', hookName: 'session/event', seq: 2 }, attempts: 1, lastError: 'busy', nextAttemptAt: 500 }) + '\n');
    const spool = new ObservationSpool({ filePath: file, client, persistDelayMs: 10000, retryBaseMs: 100, retryMaxMs: 50, now: () => 1000 });
    try {
      assert.equal(spool._nextAttemptAt, 500);
      spool.start();
      const deadline = Date.now() + 2000;
      while (calls === 0 && Date.now() < deadline) await sleep(10);
      assert.equal(calls, 1);
      assert.equal(spool.entries.length, 0);
    } finally {
      spool.stop();
      await spool.close().catch(() => {});
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
