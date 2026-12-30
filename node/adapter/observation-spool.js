import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PERSIST_DELAY_MS = 4;

function nonNegativeInteger(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export class ObservationSpool {
  constructor({
    filePath, client, maxItems = 1000, batchSize = 50, retryBaseMs = 200, retryMaxMs = 10_000,
    now = () => Date.now(), onWarning = undefined, persistDelayMs = DEFAULT_PERSIST_DELAY_MS,
    persistRetryBaseMs = retryBaseMs, persistRetryMaxMs = retryMaxMs, persistIO = undefined,
  } = {}) {
    if (!filePath) throw new Error('filePath required');
    if (!client) throw new Error('client required');
    this.filePath = filePath;
    this.client = client;
    this.maxItems = maxItems;
    this.batchSize = batchSize;
    this.retryBaseMs = retryBaseMs;
    this.retryMaxMs = retryMaxMs;
    this.now = now;
    this.onWarning = onWarning;
    this.persistDelayMs = nonNegativeInteger(persistDelayMs, DEFAULT_PERSIST_DELAY_MS);
    this.persistRetryBaseMs = nonNegativeInteger(persistRetryBaseMs, retryBaseMs);
    this.persistRetryMaxMs = Math.max(this.persistRetryBaseMs, nonNegativeInteger(persistRetryMaxMs, retryMaxMs));
    const io = persistIO ?? {};
    this._io = {
      mkdir: typeof io.mkdir === 'function' ? io.mkdir : (...args) => fs.promises.mkdir(...args),
      writeFile: typeof io.writeFile === 'function' ? io.writeFile : (...args) => fs.promises.writeFile(...args),
      rename: typeof io.rename === 'function' ? io.rename : (...args) => fs.promises.rename(...args),
      unlink: typeof io.unlink === 'function' ? io.unlink : (...args) => fs.promises.unlink(...args),
    };
    this.entries = [];
    this.warnings = [];
    this.stats = {
      enqueued: 0, acked: 0, duplicate: 0, dropped: 0, rejected: 0, failedFlushes: 0,
      persistWrites: 0, persists: 0, persistFailures: 0, corruptEntries: 0, quarantined: 0,
    };
    this._nextAttemptAt = 0;
    this._flushing = null;
    this._timer = null;
    this._started = false;
    this._revision = 0;
    this._persistedRevision = 0;
    this._writing = false;
    this._activePersist = null;
    this._persistTimer = null;
    this._retryAt = 0;
    this._persistRetryCount = 0;
    this._persistWarned = false;
    this._lastPersistError = null;
    this._lastPersistRetryable = true;
    this._tmpSeq = 0;
    this._closing = false;
    this._closed = false;
    this._closePromise = null;
    this._lineCache = new WeakMap();
    this.corruptQuarantinePath = null;
    this._load();
  }

  _load() {
    let raw;
    try {
      if (!fs.existsSync(this.filePath)) return;
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      this._warn('spool_load_failed', error?.message || 'spool load failed');
      this.entries = [];
      return;
    }
    const lines = raw.split(/\r?\n/).filter((line) => line.length > 0);
    const valid = [];
    const corrupt = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && parsed.envelope) valid.push(parsed);
        else corrupt.push(line);
      } catch {
        corrupt.push(line);
      }
    }
    if (corrupt.length > 0) {
      this.stats.corruptEntries += corrupt.length;
      this._quarantine(corrupt);
      this._warn('spool_corrupt_entries', `observation spool 恢复发现 ${corrupt.length} 条损坏/截断记录；有效记录保留，原始行隔离到侧文件`);
    }
    let overflow = 0;
    if (valid.length > this.maxItems) {
      overflow = valid.length - this.maxItems;
      valid.splice(0, overflow);
      this.stats.dropped += overflow;
      this._warn('spool_over_limit_recovered', `observation spool 恢复记录 ${valid.length + overflow} 超过上限 ${this.maxItems}，淘汰最旧 ${overflow} 条`);
    }
    this.entries = valid;
    this._nextAttemptAt = this.entries.length > 0
      ? this.entries.reduce((earliest, entry) => Math.min(earliest, Number.isFinite(entry?.nextAttemptAt) ? entry.nextAttemptAt : 0), Infinity)
      : 0;
    if (corrupt.length > 0 || overflow > 0) {
      this._revision = 1;
      this._persistedRevision = 0;
    }
  }

  _quarantine(lines) {
    const base = `${this.filePath}.corrupt-${this.now()}-${process.pid}`;
    let target = `${base}.jsonl`;
    let suffix = 1;
    while (fs.existsSync(target)) target = `${base}-${suffix++}.jsonl`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, lines.join('\n') + '\n', { encoding: 'utf8', flag: 'wx' });
      this.corruptQuarantinePath = target;
      this.stats.quarantined += lines.length;
    } catch (error) {
      this._warn('spool_quarantine_failed', `observation spool 损坏记录隔离失败（${error?.code || error?.message || 'error'}）`);
    }
  }

  _renderSnapshot() {
    const lines = [];
    for (const entry of this.entries) {
      let line = this._lineCache.get(entry);
      if (typeof line !== 'string') {
        line = JSON.stringify(entry);
        this._lineCache.set(entry, line);
      }
      lines.push(line);
    }
    return lines.join('\n') + (lines.length ? '\n' : '');
  }

  _clearPersistTimer() {
    if (this._persistTimer) clearTimeout(this._persistTimer);
    this._persistTimer = null;
  }

  _schedulePersist(delayMs = this.persistDelayMs) {
    if (this._closed || this._closing || this._writing || this._persistTimer) return;
    if (this._revision === this._persistedRevision) return;
    const retryWait = Math.max(0, this._retryAt - this.now());
    const wait = Math.max(0, Math.floor(Math.max(delayMs, retryWait)));
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      void this._performPersist();
    }, wait);
    this._persistTimer.unref?.();
  }

  _performPersist({ allowClosing = false } = {}) {
    if (this._writing && this._activePersist) return this._activePersist;
    if (this._revision === this._persistedRevision) return Promise.resolve({ ok: true, revision: this._revision, skipped: true });
    if (this._closed || (this._closing && !allowClosing)) {
      const error = new Error(this._closed ? 'observation spool is closed' : 'observation spool is closing');
      error.code = this._closed ? 'spool_closed' : 'spool_closing';
      return Promise.resolve({ ok: false, revision: this._revision, error, blocked: true });
    }
    const revision = this._revision;
    const tmp = `${this.filePath}.tmp-${process.pid}-${++this._tmpSeq}`;
    this._writing = true;
    this.stats.persistWrites += 1;
    const task = (async () => {
      let payload = '';
      try {
        try {
          payload = this._renderSnapshot();
        } catch (error) {
          const wrapped = new Error('observation spool snapshot is not JSON-serializable', { cause: error });
          wrapped.code = 'spool_serialization_failed';
          throw wrapped;
        }
        await this._io.mkdir(path.dirname(this.filePath), { recursive: true });
        await this._io.writeFile(tmp, payload, 'utf8');
        await this._io.rename(tmp, this.filePath);
        this._persistedRevision = revision;
        this.stats.persists += 1;
        this._lastPersistError = null;
        this._persistRetryCount = 0;
        this._retryAt = 0;
        this._persistWarned = false;
        this._lastPersistRetryable = true;
        return { ok: true, revision, bytes: Buffer.byteLength(payload) };
      } catch (error) {
        this.stats.persistFailures += 1;
        this._lastPersistError = error;
        this._lastPersistRetryable = error?.code !== 'spool_serialization_failed';
        this._persistRetryCount += 1;
        const code = error?.code || error?.message || 'persist_failed';
        const backoff = Math.min(this.persistRetryMaxMs, this.persistRetryBaseMs * (2 ** Math.min(8, this._persistRetryCount - 1)));
        this._retryAt = this.now() + backoff;
        if (!this._persistWarned) {
          this._persistWarned = true;
          this._warn('spool_persist_failed', `observation spool 异步落盘失败（${code}）；保留内存 ${this.entries.length} 条并重试，不参与准入`);
        }
        try { await this._io.unlink(tmp); } catch { /* best effort */ }
        return { ok: false, revision, error };
      } finally {
        this._writing = false;
        this._activePersist = null;
        if (!this._closed && !this._closing && this._lastPersistRetryable && this._revision > this._persistedRevision) {
          this._schedulePersist(this._lastPersistError ? 0 : this.persistDelayMs);
        }
      }
    })();
    this._activePersist = task;
    return task;
  }

  async _persistLatestNow({ allowClosing = false } = {}) {
    this._clearPersistTimer();
    for (;;) {
      if (this._writing && this._activePersist) await this._activePersist;
      this._clearPersistTimer();
      if (this._revision === this._persistedRevision) return { ok: true, revision: this._revision, skipped: true };
      this._retryAt = 0;
      const result = await this._performPersist({ allowClosing });
      if (!result.ok) return result;
    }
  }

  get pendingPersist() {
    return this._writing || this._revision !== this._persistedRevision;
  }

  async drain() {
    if (this._closed && this._revision === this._persistedRevision) return { ok: true, entries: this.entries.length, persistedRevision: this._persistedRevision };
    if (this._closing && this._closePromise) {
      await this._closePromise;
      return { ok: true, entries: this.entries.length, persistedRevision: this._persistedRevision };
    }
    if (this._flushing) await this._flushing;
    const result = await this._persistLatestNow();
    if (!result.ok) throw result.error;
    return { ok: true, entries: this.entries.length, persistedRevision: this._persistedRevision };
  }

  close() {
    if (this._closePromise) return this._closePromise;
    if (this._closed) return Promise.resolve({ ok: true, entries: this.entries.length, persistedRevision: this._persistedRevision });
    this._closing = true;
    this._started = false;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._clearPersistTimer();
    this._closePromise = (async () => {
      try {
        const inFlightFlush = this._flushing;
        if (inFlightFlush) await inFlightFlush;
        for (;;) {
          if (this._writing && this._activePersist) await this._activePersist;
          if (this._revision === this._persistedRevision) {
            this._closed = true;
            this._closing = false;
            return { ok: true, entries: this.entries.length, persistedRevision: this._persistedRevision };
          }
          this._retryAt = 0;
          const result = await this._performPersist({ allowClosing: true });
          if (!result.ok) throw result.error;
        }
      } catch (error) {
        this._closing = false;
        this._closePromise = null;
        throw error;
      }
    })();
    return this._closePromise;
  }

  dispose() {
    return this.close();
  }

  _warn(code, message) {
    const warning = { code, message, atMs: this.now() };
    this.warnings.push(warning);
    if (this.warnings.length > 100) this.warnings.shift();
    try { this.onWarning?.(warning); } catch { /* observation warnings must not affect host */ }
  }

  enqueue(envelope, { attempts = 0 } = {}) {
    if (this._closed || this._closing) {
      const error = new Error('observation spool is closed');
      error.code = 'spool_closed';
      throw error;
    }
    const entry = { envelope, attempts, lastError: null, nextAttemptAt: 0 };
    let line;
    try {
      line = JSON.stringify(entry);
    } catch (error) {
      const wrapped = new Error('observation spool entry is not JSON-serializable', { cause: error });
      wrapped.code = 'spool_serialization_failed';
      throw wrapped;
    }
    if (this.entries.length >= this.maxItems) {
      this.stats.dropped += 1;
      this._warn('spool_full', 'observation spool 已满，最旧条目被淘汰（不参与准入/授权）');
      this.entries.shift();
    }
    this.entries.push(entry);
    this._lineCache.set(entry, line);
    this.stats.enqueued += 1;
    this._revision += 1;
    this._schedulePersist();
  }

  async flush() {
    if (this._closed) return { sent: 0, acked: 0, remaining: this.entries.length, closed: true };
    if (this._flushing) return this._flushing;
    if (this._closing) return { sent: 0, acked: 0, remaining: this.entries.length, closing: true };
    this._flushing = this._flushInternal().finally(() => { this._flushing = null; });
    return this._flushing;
  }

  async _flushInternal() {
    if (this._closed || this._closing) return { sent: 0, acked: 0, remaining: this.entries.length, ...(this._closed ? { closed: true } : { closing: true }) };
    if (this.entries.length === 0) return { sent: 0, acked: 0, remaining: 0 };
    if (this.now() < this._nextAttemptAt) return { sent: 0, acked: 0, remaining: this.entries.length, backoff: true };
    const due = this.entries.filter(e => (e.nextAttemptAt ?? 0) <= this.now()).slice(0, this.batchSize);
    if (due.length === 0) return { sent: 0, acked: 0, remaining: this.entries.length, backoff: true };
    let sent = 0;
    try {
      const body = await this.client.postBatch(due.map(e => e.envelope), { timeoutMs: 1000 });
      sent = due.length;
      const results = Array.isArray(body?.results) ? body.results : [];
      const byEvent = new Map(results.map(r => [r?.eventId, r]));
      const remove = new Set();
      for (const entry of due) {
        const result = byEvent.get(entry.envelope.requestId);
        if (!result) continue;
        if (result.status === 'accepted') { remove.add(entry); this.stats.acked += 1; }
        else if (result.status === 'duplicate') { remove.add(entry); this.stats.duplicate += 1; }
        else if (result.status === 'ignored') { remove.add(entry); this.stats.acked += 1; }
        else if (result.status === 'rejected' && result.retryable !== true) {
          remove.add(entry); this.stats.rejected += 1;
          this._warn('observation_rejected', `observation ${result.code || 'rejected'} 不可重试，已移出 spool`);
        } else {
          this._markRetry(entry, result.code || 'retryable');
        }
      }
      if (remove.size > 0) {
        this.entries = this.entries.filter(e => !remove.has(e));
        this._revision += 1;
      }
      this._nextAttemptAt = 0;
      const persisted = await this._persistLatestNow({ allowClosing: true });
      const result = { sent, acked: remove.size, remaining: this.entries.length };
      if (!persisted.ok) {
        result.persisted = false;
        result.persistError = persisted.error?.code || persisted.error?.message || 'persist_failed';
      }
      return result;
    } catch (error) {
      this.stats.failedFlushes += 1;
      this._warn('observation_flush_failed', `observation 上报失败（${error?.code || error?.name || 'error'}）；仅本地 spool，不参与准入`);
      for (const entry of due) this._markRetry(entry, error?.code || 'flush_failed');
      const persisted = await this._persistLatestNow({ allowClosing: true });
      const result = { sent, acked: 0, remaining: this.entries.length, error: error?.code || 'flush_failed' };
      if (!persisted.ok) {
        result.persisted = false;
        result.persistError = persisted.error?.code || persisted.error?.message || 'persist_failed';
      }
      return result;
    }
  }

  _markRetry(entry, code) {
    entry.attempts = (entry.attempts ?? 0) + 1;
    entry.lastError = code;
    const delay = Math.min(this.retryMaxMs, this.retryBaseMs * (2 ** Math.min(8, entry.attempts - 1)));
    entry.nextAttemptAt = this.now() + delay;
    this._lineCache.delete(entry);
    this._revision += 1;
    this._nextAttemptAt = Math.max(this._nextAttemptAt, Math.min(...this.entries.map(e => e.nextAttemptAt ?? 0)));
  }

  start() {
    if (this._started || this._closed || this._closing) return;
    this._started = true;
    const tick = async () => {
      if (!this._started || this._closed) return;
      await this.flush();
      if (!this._started || this._closed) return;
      const due = this.entries.length > 0 ? Math.max(50, Math.min(this.retryMaxMs, (this._nextAttemptAt || this.now()) - this.now())) : this.retryMaxMs;
      this._timer = setTimeout(tick, due);
      this._timer.unref?.();
    };
    this._timer = setTimeout(tick, 0);
    this._timer.unref?.();
  }

  stop() {
    this._started = false;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  }
}

function positivePending(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export class ObservationDispatcher {
  constructor({ maxConcurrency = 4, maxPending = 32, onDrop = undefined, onError = undefined } = {}) {
    this.maxConcurrency = positivePending(maxConcurrency, 4);
    this.maxPending = Math.max(this.maxConcurrency, positivePending(maxPending, 32));
    this.onDrop = onDrop;
    this.onError = onError;
    this.queue = [];
    this.active = new Map();
    this.disposed = false;
    this.stats = { enqueued: 0, started: 0, completed: 0, failed: 0, dropped: 0, cancelled: 0, peakActive: 0, peakPending: 0 };
  }

  enqueue(key, task) {
    if (this.disposed) {
      this.stats.cancelled += 1;
      return false;
    }
    const pending = this.active.size + this.queue.length;
    if (pending >= this.maxPending) {
      this.stats.dropped += 1;
      try { this.onDrop?.(key, pending); } catch { /* diagnostics only */ }
      return false;
    }
    const controller = new AbortController();
    this.queue.push({ key, task, controller, cancelled: false });
    this.stats.enqueued += 1;
    this.stats.peakPending = Math.max(this.stats.peakPending, pending + 1);
    this._drain();
    return true;
  }

  _drain() {
    while (!this.disposed && this.active.size < this.maxConcurrency && this.queue.length > 0) {
      const entry = this.queue.shift();
      this.active.set(entry.controller, entry);
      this.stats.started += 1;
      this.stats.peakActive = Math.max(this.stats.peakActive, this.active.size);
      Promise.resolve()
        .then(() => entry.task(entry.controller.signal))
        .then(() => {
          if (!entry.cancelled) this.stats.completed += 1;
        })
        .catch((error) => {
          if (!entry.cancelled) {
            this.stats.failed += 1;
            try { this.onError?.(error, entry.key); } catch { /* diagnostics only */ }
          }
        })
        .finally(() => {
          if (this.active.get(entry.controller) === entry) this.active.delete(entry.controller);
          this._drain();
        });
    }
  }

  diagnostics() {
    return {
      ...this.stats,
      active: this.active.size,
      queued: this.queue.length,
      pending: this.active.size + this.queue.length,
      maxConcurrency: this.maxConcurrency,
      maxPending: this.maxPending,
      disposed: this.disposed,
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const queued = this.queue.splice(0);
    this.stats.cancelled += queued.length;
    for (const entry of queued) entry.controller.abort(new Error('observation dispatcher disposed'));
    for (const [controller, entry] of this.active) {
      entry.cancelled = true;
      this.stats.cancelled += 1;
      try { controller.abort(new Error('observation dispatcher disposed')); } catch { /* best effort */ }
    }
  }

  cancelSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return 0;
    const prefix = sessionId + '\n';
    const kept = [];
    let cancelled = 0;
    for (const entry of this.queue) {
      if (typeof entry.key === 'string' && entry.key.startsWith(prefix)) {
        entry.controller.abort(new Error('observation session disposed'));
        cancelled += 1;
      } else kept.push(entry);
    }
    this.queue = kept;
    for (const [controller, entry] of this.active) {
      if (typeof entry.key === 'string' && entry.key.startsWith(prefix)) {
        entry.cancelled = true;
        this.stats.cancelled += 1;
        try { controller.abort(new Error('observation session disposed')); } catch { /* best effort */ }
      }
    }
    this.stats.cancelled += cancelled;
    return cancelled;
  }
}
