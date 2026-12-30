import { canonicalJson } from './schema-validator.js';
import { protocolError } from './spec.js';

export class InMemoryReceiptStore {
  constructor({ maxEntries = 20000 } = {}) {
    this.maxEntries = maxEntries;
    this.records = new Map();
    this.reservedKeys = new Set();
  }

  static key(teamId, type, version, idempotencyKey) {
    return JSON.stringify([teamId, type, version, idempotencyKey]);
  }

  prune(nowMs) {
    for (const [key, record] of this.records) {
      if (record.expiresAtMs <= nowMs) this.records.delete(key);
    }
  }

  get(teamId, type, version, idempotencyKey, fingerprint, nowMs) {
    const key = InMemoryReceiptStore.key(teamId, type, version, idempotencyKey);
    const record = this.records.get(key);
    if (!record) return null;
    if (record.expiresAtMs <= nowMs) {
      this.records.delete(key);
      return null;
    }
    if (record.fingerprint !== fingerprint) throw protocolError('IDEMPOTENCY_KEY_REUSED', 'idempotency key reused with different parameters', { idempotencyKey });
    return structuredClone(record);
  }

  reserveKeys(keys, nowMs) {
    this.prune(nowMs);
    const unique = [...new Set(keys)];
    const inFlight = unique.filter((key) => this.reservedKeys.has(key));
    if (inFlight.length) throw protocolError('IDEMPOTENCY_IN_FLIGHT', 'idempotency key is already in flight', { keys: inFlight.slice(0, 4) }, true);
    const newKeys = unique.filter((key) => !this.records.has(key));
    if (this.records.size + this.reservedKeys.size + newKeys.length > this.maxEntries) throw protocolError('RECEIPT_STORE_FULL', 'receipt store capacity reached');
    for (const key of newKeys) this.reservedKeys.add(key);
    return newKeys;
  }

  releaseKeys(keys) {
    for (const key of keys) this.reservedKeys.delete(key);
  }

  commit({ teamId, type, version, idempotencyKey, fingerprint, receipt, retentionMs, nowMs }) {
    this.prune(nowMs);
    const key = InMemoryReceiptStore.key(teamId, type, version, idempotencyKey);
    const existing = this.records.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw protocolError('IDEMPOTENCY_KEY_REUSED', 'idempotency key reused with different parameters', { idempotencyKey });
      return structuredClone(existing);
    }
    this.reservedKeys.delete(key);
    if (this.records.size >= this.maxEntries) throw protocolError('RECEIPT_STORE_FULL', 'receipt store capacity reached');
    const record = { ...structuredClone(receipt), fingerprint, retentionMs, expiresAtMs: nowMs + retentionMs };
    this.records.set(key, record);
    return structuredClone(record);
  }

  snapshot() {
    return { maxEntries: this.maxEntries, records: Object.fromEntries([...this.records].map(([key, value]) => [key, structuredClone(value)])), reservedKeys: [...this.reservedKeys] };
  }

  restore(snapshot) {
    this.maxEntries = snapshot.maxEntries;
    this.records = new Map(Object.entries(snapshot.records).map(([key, value]) => [key, structuredClone(value)]));
    this.reservedKeys = new Set(snapshot.reservedKeys ?? []);
  }
}

export class InMemoryThrottleStore {
  constructor({ maxBuckets = 20000 } = {}) {
    this.maxBuckets = maxBuckets;
    this.buckets = new Map();
    this.reservedKeys = new Set();
  }

  bucketKey(outerKey, rule, configRevision, key, meta = {}) {
    return JSON.stringify([outerKey, rule.ruleId, rule.ruleVersion, meta.ruleSetRevision ?? '', meta.leaderEpoch ?? '', configRevision ?? '', key]);
  }

  bucketKeys(rule, outerKey, configRevision, cooldownKey, dedupeKey, meta = {}) {
    const keys = [];
    if (rule.cooldown) keys.push(this.bucketKey(outerKey, rule, configRevision, cooldownKey, meta) + '|cooldown');
    if (rule.dedupe) keys.push(this.bucketKey(outerKey, rule, configRevision, dedupeKey, meta) + '|dedupe');
    return keys;
  }

  reserveKeys(keys) {
    const unique = [...new Set(keys)];
    const inFlight = unique.filter((key) => this.reservedKeys.has(key));
    if (inFlight.length) throw protocolError('THROTTLE_IN_FLIGHT', 'throttle key is already in flight', { keys: inFlight.slice(0, 4) }, true);
    const newKeys = unique.filter((key) => !this.buckets.has(key));
    if (this.buckets.size + this.reservedKeys.size + newKeys.length > this.maxBuckets) throw protocolError('THROTTLE_STORE_FULL', 'throttle store capacity reached');
    for (const key of newKeys) this.reservedKeys.add(key);
    return newKeys;
  }

  releaseKeys(keys) {
    for (const key of keys) this.reservedKeys.delete(key);
  }

  pruneDedupe(entries, rule, request) {
    const dedupe = rule.dedupe;
    return entries.filter((entry) => {
      if (dedupe.windowMs !== undefined && request.occurredAtMs - entry.atMs >= dedupe.windowMs) return false;
      if (dedupe.windowTurns !== undefined && request.scope.turnId - entry.turnId >= dedupe.windowTurns) return false;
      return true;
    });
  }

  evaluate(rule, outerKey, configRevision, request, cooldownKey, dedupeKey, meta = {}) {
    const suppressions = [];
    if (rule.cooldown) {
      const key = this.bucketKey(outerKey, rule, configRevision, cooldownKey, meta);
      const state = this.buckets.get(key + '|cooldown');
      if (state) {
        const remainingMs = rule.cooldown.ms !== undefined ? Math.max(0, rule.cooldown.ms - (request.occurredAtMs - state.atMs)) : undefined;
        const remainingTurns = rule.cooldown.turns !== undefined ? Math.max(0, rule.cooldown.turns - (request.scope.turnId - state.turnId)) : undefined;
        const activeMs = remainingMs !== undefined && remainingMs > 0;
        const activeTurns = remainingTurns !== undefined && remainingTurns > 0;
        if (activeMs || activeTurns) {
          suppressions.push({ kind: 'cooldown', key: cooldownKey, remainingMs: activeMs ? remainingMs : undefined, remainingTurns: activeTurns ? remainingTurns : undefined });
        }
      }
    }
    if (rule.dedupe) {
      const key = this.bucketKey(outerKey, rule, configRevision, dedupeKey, meta);
      const state = this.buckets.get(key + '|dedupe') || [];
      const active = this.pruneDedupe(state, rule, request);
      const max = rule.dedupe.max ?? 1;
      if (active.length >= max) {
        const oldest = active[0];
        const remainingMs = rule.dedupe.windowMs !== undefined ? Math.max(0, rule.dedupe.windowMs - (request.occurredAtMs - oldest.atMs)) : undefined;
        const remainingTurns = rule.dedupe.windowTurns !== undefined ? Math.max(0, rule.dedupe.windowTurns - (request.scope.turnId - oldest.turnId)) : undefined;
        suppressions.push({ kind: 'dedupe', key: dedupeKey, remainingMs, remainingTurns });
      }
    }
    const cooldown = suppressions.find((item) => item.kind === 'cooldown');
    const dedupe = suppressions.find((item) => item.kind === 'dedupe');
    return { allowed: suppressions.length === 0, suppression: dedupe || cooldown || null, suppressions };
  }

  commit(rule, outerKey, configRevision, request, cooldownKey, dedupeKey, meta = {}) {
    const makeRoom = (candidate) => {
      if (!this.buckets.has(candidate) && this.buckets.size >= this.maxBuckets) throw protocolError('THROTTLE_STORE_FULL', 'throttle store capacity reached');
    };
    if (rule.cooldown) {
      const key = this.bucketKey(outerKey, rule, configRevision, cooldownKey, meta) + '|cooldown';
      this.reservedKeys.delete(key);
      makeRoom(key);
      this.buckets.set(key, { atMs: request.occurredAtMs, turnId: request.scope.turnId });
    }
    if (rule.dedupe) {
      const key = this.bucketKey(outerKey, rule, configRevision, dedupeKey, meta) + '|dedupe';
      this.reservedKeys.delete(key);
      makeRoom(key);
      const prior = this.buckets.get(key) || [];
      const active = this.pruneDedupe(prior, rule, request);
      active.push({ atMs: request.occurredAtMs, turnId: request.scope.turnId });
      this.buckets.set(key, active.slice(-Math.max(rule.dedupe.max ?? 1, 1)));
    }
  }

  snapshot() {
    return { maxBuckets: this.maxBuckets, buckets: Object.fromEntries([...this.buckets].map(([key, value]) => [key, structuredClone(value)])), reservedKeys: [...this.reservedKeys] };
  }

  restore(snapshot) {
    this.maxBuckets = snapshot.maxBuckets;
    this.buckets = new Map(Object.entries(snapshot.buckets).map(([key, value]) => [key, structuredClone(value)]));
    this.reservedKeys = new Set(snapshot.reservedKeys ?? []);
  }
}

export class InMemoryRequestCache {
  constructor({ maxEntries = 1024 } = {}) {
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  get(outerKey, requestId, fingerprint) {
    const key = outerKey + '|' + requestId;
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.fingerprint !== fingerprint) throw protocolError('REQUEST_ID_CONFLICT', 'requestId reused with different request content', { requestId });
    return structuredClone(entry.result);
  }

  set(outerKey, requestId, fingerprint, result) {
    const key = outerKey + '|' + requestId;
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { fingerprint, result: structuredClone(result) });
  }

  snapshot() {
    return { maxEntries: this.maxEntries, entries: Object.fromEntries([...this.entries].map(([key, value]) => [key, structuredClone(value)])) };
  }

  restore(snapshot) {
    this.maxEntries = snapshot.maxEntries;
    this.entries = new Map(Object.entries(snapshot.entries).map(([key, value]) => [key, structuredClone(value)]));
  }
}

export class InMemorySequenceTracker {
  constructor() {
    this.entries = new Map();
  }

  check(outerKey, seq, eventId) {
    const entry = this.entries.get(outerKey);
    if (!entry) return { ok: true };
    if (seq < entry.seq) throw protocolError('STALE_EVENT', 'event seq is older than accepted sequence', { expectedMinimum: entry.seq + 1, actual: seq });
    if (seq === entry.seq) throw protocolError('OUT_OF_ORDER_EVENT', 'duplicate seq requires same requestId', { seq, eventId });
    return { ok: true };
  }

  commit(outerKey, seq, eventId) {
    const entry = this.entries.get(outerKey);
    if (!entry || seq > entry.seq) this.entries.set(outerKey, { seq, eventId });
  }

  current(outerKey) {
    return this.entries.get(outerKey)?.seq ?? 0;
  }

  snapshot() {
    return { entries: Object.fromEntries([...this.entries].map(([key, value]) => [key, structuredClone(value)])) };
  }

  restore(snapshot) {
    this.entries = new Map(Object.entries(snapshot.entries).map(([key, value]) => [key, structuredClone(value)]));
  }
}

export function requestFingerprint(request) {
  const { transport, ...rest } = request;
  void transport;
  return canonicalJson(rest);
}
