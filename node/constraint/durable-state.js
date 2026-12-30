import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalJson } from './schema-validator.js';
import { protocolError, sha256Hex } from './spec.js';
import { applyMinimalAclSync, verifyMinimalAclSync } from '../host/acl.js';

const SCHEMA_VERSION = 1;
const DEFAULT_MAX_RECEIPTS = 20000;
const DEFAULT_MAX_BUCKETS = 20000;
const DEFAULT_MAX_REQUEST_CACHE = 1024;
const DEFAULT_LEASE_MS = 30000;
const sqlite = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : undefined;

export const DEFAULT_PORT_RECOVERY_POLICIES = Object.freeze({
  'moss.prompt.inject': 'replay-safe',
  'moss.notify.send': 'no-retry',
  'moss.timer.sync': 'replay-safe',
  'moss.context.archive': 'replay-safe',
  'moss.context.pruneToolResults': 'replay-safe',
  'moss.context.compact': 'replay-safe',
  'moss.member.readyToRest': 'replay-safe',
  'moss.attach.suggestPaths': 'no-retry',
  'moss.tool.restrict': 'replay-safe',
});

const SENSITIVE_KEYS = new Set(['token', 'authorization', 'password', 'passwd', 'secret', 'cookie', 'setcookie', 'apikey', 'dummykey', 'body', 'rawbody', 'content', 'text', 'rawtext', 'prompt']);
const DURABLE_PATH_KEYS = new Set(['paths', 'unattachedpaths', 'localpaths', 'filepaths', 'attachedpaths']);

function durableError(code, message, details = undefined, retryable = false) {
  return protocolError(code, message, details, retryable, 'engine');
}

function normalizeKey(value) {
  return String(value).toLowerCase().replace(/[-_\s]/g, '');
}

function assertDurableSafe(value, depth = 0) {
  if (depth > 12) throw durableError('DURABLE_SENSITIVE_CONTENT_REJECTED', 'durable value nesting limit exceeded');
  if (typeof value === 'string') {
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._~+/-]{16,}|[?&](?:token|access_token)=[^&\s]{8,}/i.test(value)) throw durableError('DURABLE_SENSITIVE_CONTENT_REJECTED', 'durable value contains credential material');
    if (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value) || /^\/(?:Users|home|tmp|var|private|etc|opt|root|mnt|Volumes)\//i.test(value) || value.includes('\\')) throw durableError('DURABLE_SENSITIVE_CONTENT_REJECTED', 'durable value contains raw local path');
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) { for (const item of value) assertDurableSafe(item, depth + 1); return; }
  for (const [key, item] of Object.entries(value)) {
    const normalized = normalizeKey(key);
    if (SENSITIVE_KEYS.has(normalized) || /(?:token|password|secret|cookie)$/.test(normalized)) throw durableError('DURABLE_SENSITIVE_CONTENT_REJECTED', 'durable value contains raw/sensitive field', { field: key.slice(0, 64) });
    if (DURABLE_PATH_KEYS.has(normalized) || /(?:paths?|filename|filepath|directory)$/.test(normalized)) throw durableError('DURABLE_SENSITIVE_CONTENT_REJECTED', 'durable value contains path field', { field: key.slice(0, 64) });
    assertDurableSafe(item, depth + 1);
  }
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function protectPath(target, directory) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(target, directory ? 0o700 : 0o600); } catch {}
    return;
  }
  applyMinimalAclSync(target, { directory, userRights: directory ? 'M' : 'F' });
  verifyMinimalAclSync(target);
}

function acquireStateLock(lockFile, owner) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify(owner) + '\n'); } finally { fs.closeSync(fd); }
      protectPath(lockFile, false);
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const existing = readJsonFile(lockFile);
      if (existing && existing.schema === 'moss-constraint-state-lock/v1' && isPidAlive(existing.pid)) throw durableError('CONSTRAINT_STATE_LOCKED', 'durable constraint state is already open by another live owner', { ownerPid: existing.pid }, true);
      const stale = lockFile + '.stale-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
      try { fs.renameSync(lockFile, stale); } catch { continue; }
      try { fs.unlinkSync(stale); } catch {}
    }
  }
  throw durableError('CONSTRAINT_STATE_LOCKED', 'durable constraint state lock unavailable', undefined, true);
}

export class DurableConstraintState {
  constructor({ dataDir, dbFile = 'state.sqlite', ownerId = undefined, maxReceipts = DEFAULT_MAX_RECEIPTS, maxBuckets = DEFAULT_MAX_BUCKETS, maxRequestCache = DEFAULT_MAX_REQUEST_CACHE, leaseMs = DEFAULT_LEASE_MS, recoveryPolicies = {}, now = () => Date.now() } = {}) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) throw durableError('CONSTRAINT_STATE_PATH_REQUIRED', 'durable constraint state requires explicit protected dataDir');
    this.dataDir = path.resolve(dataDir);
    this.dbPath = path.join(this.dataDir, dbFile);
    this.lockPath = path.join(this.dataDir, 'constraint-state.lock');
    this.ownerId = ownerId || `${process.pid}:${crypto.randomUUID()}`;
    this.now = now;
    this.closed = false;
    this.recoveryPolicies = { ...DEFAULT_PORT_RECOVERY_POLICIES, ...recoveryPolicies };
    this.maxReceipts = maxReceipts;
    this.maxBuckets = maxBuckets;
    this.maxRequestCache = maxRequestCache;
    this.leaseMs = leaseMs;
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    protectPath(this.dataDir, true);
    this.lockId = crypto.randomBytes(16).toString('hex');
    acquireStateLock(this.lockPath, { schema: 'moss-constraint-state-lock/v1', pid: process.pid, startedAt: new Date().toUTCString(), ownerId: this.ownerId, lockId: this.lockId });
    try {
      if (!sqlite?.DatabaseSync) throw durableError('CONSTRAINT_STATE_UNAVAILABLE', 'built-in node:sqlite is unavailable on this Node runtime', { node: process.versions?.node || null }, true);
      this.db = new sqlite.DatabaseSync(this.dbPath, { timeout: 2000 });
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000; PRAGMA secure_delete=ON;');
      const check = this.db.prepare('PRAGMA quick_check').get();
      if (!check || Object.values(check)[0] !== 'ok') throw durableError('CONSTRAINT_STATE_CORRUPT', 'durable constraint state failed SQLite integrity check');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, record_json TEXT NOT NULL, expires_at_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS reservations (key TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, fingerprint TEXT, receipt_id TEXT, action_type TEXT, action_version INTEGER, idempotency_key TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, lease_expires_at_ms INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS throttle_buckets (key TEXT PRIMARY KEY, bucket_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS throttle_reservations (key TEXT PRIMARY KEY, owner TEXT NOT NULL, lease_expires_at_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS request_cache (cache_key TEXT PRIMARY KEY, fingerprint_digest TEXT NOT NULL, result_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sequences (outer_key TEXT PRIMARY KEY, seq INTEGER NOT NULL, event_id TEXT);
      `);
      const version = this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
      if (version && Number(version.value) !== SCHEMA_VERSION) throw durableError('CONSTRAINT_STATE_SCHEMA_UNSUPPORTED', 'durable constraint state schema version unsupported');
      if (!version) this.db.prepare("INSERT INTO meta(key,value) VALUES('schema_version',?)").run(String(SCHEMA_VERSION));
      const now = this.now();
      this.transaction(() => {
        this.db.prepare("DELETE FROM reservations WHERE state='reserved'").run();
        this.db.prepare("UPDATE reservations SET lease_expires_at_ms=0, updated_at_ms=? WHERE state='inflight'").run(now);
        this.db.prepare('DELETE FROM throttle_reservations').run();
      });
      protectPath(this.dbPath, false);
      this.receiptStore = new DurableReceiptStore(this);
      this.throttleStore = new DurableThrottleStore(this);
      this.requestCache = new DurableRequestCache(this);
      this.sequenceTracker = new DurableSequenceTracker(this);
    } catch (error) {
      try { this.db?.close(); } catch {}
      this.releaseLock();
      const corrupt = /not a database|malformed|corrupt/i.test(String(error?.message || ''));
      if (corrupt) throw durableError('CONSTRAINT_STATE_CORRUPT', 'durable constraint state failed SQLite integrity check');
      if (error?.code && /^[A-Z][A-Z0-9_]+$/.test(error.code) && !String(error.code).startsWith('ERR_')) throw error;
      throw durableError(corrupt ? 'CONSTRAINT_STATE_CORRUPT' : 'CONSTRAINT_STATE_UNAVAILABLE', 'durable constraint state unavailable', undefined, !corrupt);
    }
  }

  ensureOpen() {
    if (this.closed) throw durableError('CONSTRAINT_STATE_CLOSED', 'durable constraint state is closed', undefined, true);
  }

  call(operation, fn) {
    this.ensureOpen();
    try { return fn(); } catch (error) {
      if (error?.code && /^[A-Z][A-Z0-9_]+$/.test(error.code)) throw error;
      throw durableError('CONSTRAINT_STATE_UNAVAILABLE', 'durable constraint state operation failed', { operation }, true);
    }
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  policyFor(type) {
    return this.recoveryPolicies[type] === 'replay-safe' ? 'replay-safe' : 'no-retry';
  }

  engineOptions() {
    return { durableState: this };
  }

  stats() {
    return this.call('stats', () => ({
      schemaVersion: SCHEMA_VERSION,
      receipts: this.db.prepare('SELECT COUNT(*) AS count FROM receipts').get().count,
      reservations: this.db.prepare('SELECT COUNT(*) AS count FROM reservations').get().count,
      inflight: this.db.prepare("SELECT COUNT(*) AS count FROM reservations WHERE state='inflight'").get().count,
      throttleBuckets: this.db.prepare('SELECT COUNT(*) AS count FROM throttle_buckets').get().count,
      throttleReservations: this.db.prepare('SELECT COUNT(*) AS count FROM throttle_reservations').get().count,
      requestCache: this.db.prepare('SELECT COUNT(*) AS count FROM request_cache').get().count,
      sequences: this.db.prepare('SELECT COUNT(*) AS count FROM sequences').get().count,
      journalMode: this.db.prepare('PRAGMA journal_mode').get().journal_mode,
      synchronous: this.db.prepare('PRAGMA synchronous').get().synchronous,
    }));
  }

  releaseLock() {
    if (!this.lockPath) return;
    const existing = readJsonFile(this.lockPath);
    if (existing?.lockId === this.lockId) { try { fs.unlinkSync(this.lockPath); } catch {} }
    this.lockId = null;
  }

  close() {
    if (this.closed) return;
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    try { this.db.close(); } catch {}
    this.closed = true;
    this.releaseLock();
  }
}

export class DurableReceiptStore {
  constructor(state) {
    this.state = state;
  }

  static key(teamId, type, version, idempotencyKey) {
    return JSON.stringify([teamId, type, version, idempotencyKey]);
  }

  get(teamId, type, version, idempotencyKey, fingerprint, nowMs, meta = {}, options = {}) {
    return this.state.call('receipt.get', () => {
      const key = DurableReceiptStore.key(teamId, type, version, idempotencyKey);
      const record = this.state.db.prepare('SELECT fingerprint,record_json,expires_at_ms FROM receipts WHERE key=?').get(key);
      if (record) {
        if (record.expires_at_ms <= nowMs) {
          this.state.db.prepare('DELETE FROM receipts WHERE key=?').run(key);
        } else {
          if (record.fingerprint !== fingerprint) throw durableError('IDEMPOTENCY_KEY_REUSED', 'idempotency key reused with different parameters', { idempotencyKey });
          return JSON.parse(record.record_json);
        }
      }
      const reservation = this.state.db.prepare('SELECT * FROM reservations WHERE key=?').get(key);
      if (!reservation || reservation.state === 'reserved') return null;
      const stale = reservation.lease_expires_at_ms <= nowMs || reservation.owner !== this.state.ownerId;
      if (!stale) throw durableError('IDEMPOTENCY_IN_FLIGHT', 'idempotency key is already in flight', { keys: [key] }, true);
      const policy = this.state.policyFor(type);
      if (policy !== 'replay-safe') throw durableError('IDEMPOTENCY_OUTCOME_UNKNOWN', 'prior port outcome is uncertain; automatic replay refused for non-idempotent port', { type, version }, false);
      if (options.claim !== true) return { __durableInflight: true, receiptId: reservation.receipt_id, attempts: reservation.attempts, policy, claimed: false };
      const leaseExpiresAtMs = this.state.now() + this.state.leaseMs;
      const changed = this.state.db.prepare("UPDATE reservations SET owner=?, state='recovering', updated_at_ms=?, lease_expires_at_ms=?, attempts=attempts+1 WHERE key=? AND state='inflight' AND (lease_expires_at_ms<=? OR owner<>?)").run(this.state.ownerId, this.state.now(), leaseExpiresAtMs, key, nowMs, this.state.ownerId);
      if (!changed.changes) throw durableError('IDEMPOTENCY_IN_FLIGHT', 'idempotency recovery was claimed concurrently', { keys: [key] }, true);
      return { __durableInflight: true, receiptId: reservation.receipt_id, attempts: reservation.attempts + 1, policy, claimed: true };
    });
  }

  reserveKeys(keys, nowMs) {
    return this.state.call('receipt.reserve', () => this.state.transaction(() => {
      this.prune(nowMs);
      const unique = [...new Set(keys)];
      const now = this.state.now();
      const leaseExpiresAtMs = now + this.state.leaseMs;
      const fresh = [];
      const getRow = this.state.db.prepare('SELECT * FROM reservations WHERE key=?');
      for (const key of unique) {
        const row = getRow.get(key);
        if (row) {
          if (row.state === 'reserved' && row.owner === this.state.ownerId && row.lease_expires_at_ms > now) throw durableError('IDEMPOTENCY_IN_FLIGHT', 'idempotency key is already in flight', { keys: [key] }, true);
          if (row.state !== 'reserved') throw durableError(row.state === 'inflight' ? 'IDEMPOTENCY_IN_FLIGHT' : 'IDEMPOTENCY_IN_FLIGHT', 'idempotency key has an unresolved attempt', { keys: [key] }, true);
          this.state.db.prepare('DELETE FROM reservations WHERE key=?').run(key);
        }
        fresh.push(key);
      }
      const counts = this.state.db.prepare('SELECT (SELECT COUNT(*) FROM receipts) AS receipts, (SELECT COUNT(*) FROM reservations) AS reservations').get();
      if (counts.receipts + counts.reservations + fresh.length > this.state.maxReceipts) throw durableError('RECEIPT_STORE_FULL', 'receipt store capacity reached');
      const insert = this.state.db.prepare("INSERT INTO reservations(key,owner,state,created_at_ms,updated_at_ms,lease_expires_at_ms) VALUES(?,?,'reserved',?,?,?)");
      for (const key of fresh) insert.run(key, this.state.ownerId, now, now, leaseExpiresAtMs);
      return fresh;
    }));
  }

  beginAttempt({ teamId, type, version, idempotencyKey, receiptId, fingerprint, nowMs }) {
    return this.state.call('receipt.beginAttempt', () => {
      const key = DurableReceiptStore.key(teamId, type, version, idempotencyKey);
      const row = this.state.db.prepare('SELECT * FROM reservations WHERE key=?').get(key);
      if (!row || row.owner !== this.state.ownerId) throw durableError('IDEMPOTENCY_IN_FLIGHT', 'attempt has no owned durable reservation', { keys: [key] }, true);
      if (row.state !== 'reserved' && row.state !== 'recovering' && row.state !== 'inflight') throw durableError('IDEMPOTENCY_IN_FLIGHT', 'attempt reservation state invalid', { keys: [key] }, true);
      const now = this.state.now();
      const leaseExpiresAtMs = now + this.state.leaseMs;
      const changed = this.state.db.prepare("UPDATE reservations SET state='inflight', fingerprint=?, receipt_id=?, action_type=?, action_version=?, idempotency_key=?, updated_at_ms=?, lease_expires_at_ms=?, attempts=attempts+1 WHERE key=? AND owner=? AND state=?").run(fingerprint, receiptId, type, version, idempotencyKey, now, leaseExpiresAtMs, key, this.state.ownerId, row.state);
      if (!changed.changes) throw durableError('IDEMPOTENCY_IN_FLIGHT', 'attempt reservation changed concurrently', { keys: [key] }, true);
      return { receiptId, attempts: row.attempts + 1 };
    });
  }

  abortAttempt({ teamId, type, version, idempotencyKey, uncertain = false }) {
    return this.state.call('receipt.abortAttempt', () => {
      const key = DurableReceiptStore.key(teamId, type, version, idempotencyKey);
      if (uncertain) this.state.db.prepare("UPDATE reservations SET lease_expires_at_ms=0, updated_at_ms=?, state='inflight' WHERE key=? AND owner=?").run(this.state.now(), key, this.state.ownerId);
      else this.state.db.prepare("DELETE FROM reservations WHERE key=? AND owner=? AND state IN ('inflight','recovering')").run(key, this.state.ownerId);
    });
  }

  releaseKeys(keys) {
    if (this.state.closed) return;
    this.state.call('receipt.release', () => {
      const remove = this.state.db.prepare("DELETE FROM reservations WHERE key=? AND owner=? AND state='reserved'");
      for (const key of new Set(keys)) remove.run(key, this.state.ownerId);
    });
  }

  prune(nowMs) {
    this.state.db.prepare('DELETE FROM receipts WHERE expires_at_ms<=?').run(nowMs);
  }

  commit({ teamId, type, version, idempotencyKey, fingerprint, receipt, retentionMs, nowMs }) {
    return this.state.call('receipt.commit', () => this.state.transaction(() => {
      this.prune(nowMs);
      const key = DurableReceiptStore.key(teamId, type, version, idempotencyKey);
      const existing = this.state.db.prepare('SELECT fingerprint,record_json FROM receipts WHERE key=?').get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw durableError('IDEMPOTENCY_KEY_REUSED', 'idempotency key reused with different parameters', { idempotencyKey });
        this.state.db.prepare('DELETE FROM reservations WHERE key=?').run(key);
        return JSON.parse(existing.record_json);
      }
      const row = this.state.db.prepare('SELECT owner,state FROM reservations WHERE key=?').get(key);
      if (!row || row.owner !== this.state.ownerId) throw durableError('IDEMPOTENCY_IN_FLIGHT', 'receipt commit lacks owned attempt', { keys: [key] }, true);
      const count = this.state.db.prepare('SELECT COUNT(*) AS count FROM receipts').get().count;
      if (count >= this.state.maxReceipts) throw durableError('RECEIPT_STORE_FULL', 'receipt store capacity reached');
      const record = { ...structuredClone(receipt), fingerprint, retentionMs, expiresAtMs: nowMs + retentionMs };
      assertDurableSafe(record);
      this.state.db.prepare('INSERT INTO receipts(key,fingerprint,record_json,expires_at_ms) VALUES(?,?,?,?)').run(key, fingerprint, JSON.stringify(record), record.expiresAtMs);
      this.state.db.prepare('DELETE FROM reservations WHERE key=?').run(key);
      return structuredClone(record);
    }));
  }

  resolveUncertain({ teamId, type, version, idempotencyKey, resolution }) {
    return this.state.call('receipt.resolveUncertain', () => {
      if (!['failed', 'committed'].includes(resolution)) throw durableError('INVALID_RESOLUTION', 'resolution must be failed or committed');
      const key = DurableReceiptStore.key(teamId, type, version, idempotencyKey);
      const row = this.state.db.prepare("SELECT * FROM reservations WHERE key=? AND state='inflight'").get(key);
      if (!row) throw durableError('NOT_FOUND', 'no uncertain inflight attempt');
      if (resolution === 'failed') { this.state.db.prepare('DELETE FROM reservations WHERE key=?').run(key); return { resolved: 'failed', type, version, state: row.state }; }
      return { resolved: 'committed', requiresHostEvidence: true, type, version, message: 'provide host idempotency evidence through normal recovery or rotate key; engine does not fabricate receipts' };
    });
  }

  stats() {
    const counts = this.state.db.prepare("SELECT (SELECT COUNT(*) FROM receipts) AS receipts,(SELECT COUNT(*) FROM reservations) AS reservations,(SELECT COUNT(*) FROM reservations WHERE state='inflight') AS inflight").get();
    return { receipts: counts.receipts, reservations: counts.reservations, inflight: counts.inflight };
  }
}

export class DurableThrottleStore {
  constructor(state) {
    this.state = state;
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
    return this.state.call('throttle.reserve', () => this.state.transaction(() => {
      const unique = [...new Set(keys)];
      const now = this.state.now();
      const leaseExpiresAtMs = now + this.state.leaseMs;
      const fresh = [];
      for (const key of unique) {
        const row = this.state.db.prepare('SELECT owner,lease_expires_at_ms FROM throttle_reservations WHERE key=?').get(key);
        if (row && row.lease_expires_at_ms > now) throw durableError('THROTTLE_IN_FLIGHT', 'throttle key is already in flight', { keys: [key] }, true);
        if (row) this.state.db.prepare('DELETE FROM throttle_reservations WHERE key=?').run(key);
        if (!this.state.db.prepare('SELECT 1 AS present FROM throttle_buckets WHERE key=?').get(key)) fresh.push(key);
      }
      const counts = this.state.db.prepare('SELECT (SELECT COUNT(*) FROM throttle_buckets) AS buckets,(SELECT COUNT(*) FROM throttle_reservations) AS reservations').get();
      if (counts.buckets + counts.reservations + fresh.length > this.state.maxBuckets) throw durableError('THROTTLE_STORE_FULL', 'throttle store capacity reached');
      const insert = this.state.db.prepare('INSERT INTO throttle_reservations(key,owner,lease_expires_at_ms) VALUES(?,?,?)');
      for (const key of fresh) insert.run(key, this.state.ownerId, leaseExpiresAtMs);
      return fresh;
    }));
  }

  releaseKeys(keys) {
    if (this.state.closed) return;
    this.state.call('throttle.release', () => {
      const remove = this.state.db.prepare('DELETE FROM throttle_reservations WHERE key=? AND owner=?');
      for (const key of new Set(keys)) remove.run(key, this.state.ownerId);
    });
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
    return this.state.call('throttle.evaluate', () => {
      const suppressions = [];
      const readBucket = (key) => {
        const row = this.state.db.prepare('SELECT bucket_json FROM throttle_buckets WHERE key=?').get(key);
        return row ? JSON.parse(row.bucket_json) : null;
      };
      if (rule.cooldown) {
        const key = this.bucketKey(outerKey, rule, configRevision, cooldownKey, meta) + '|cooldown';
        const state = readBucket(key);
        if (state) {
          const remainingMs = rule.cooldown.ms !== undefined ? Math.max(0, rule.cooldown.ms - (request.occurredAtMs - state.atMs)) : undefined;
          const remainingTurns = rule.cooldown.turns !== undefined ? Math.max(0, rule.cooldown.turns - (request.scope.turnId - state.turnId)) : undefined;
          if ((remainingMs !== undefined && remainingMs > 0) || (remainingTurns !== undefined && remainingTurns > 0)) suppressions.push({ kind: 'cooldown', key: cooldownKey, remainingMs: remainingMs !== undefined && remainingMs > 0 ? remainingMs : undefined, remainingTurns: remainingTurns !== undefined && remainingTurns > 0 ? remainingTurns : undefined });
        }
      }
      if (rule.dedupe) {
        const key = this.bucketKey(outerKey, rule, configRevision, dedupeKey, meta) + '|dedupe';
        const state = readBucket(key) || [];
        const active = this.pruneDedupe(state, rule, request);
        if (active.length >= (rule.dedupe.max ?? 1)) {
          const oldest = active[0];
          const remainingMs = rule.dedupe.windowMs !== undefined ? Math.max(0, rule.dedupe.windowMs - (request.occurredAtMs - oldest.atMs)) : undefined;
          const remainingTurns = rule.dedupe.windowTurns !== undefined ? Math.max(0, rule.dedupe.windowTurns - (request.scope.turnId - oldest.turnId)) : undefined;
          suppressions.push({ kind: 'dedupe', key: dedupeKey, remainingMs, remainingTurns });
        }
      }
      const cooldown = suppressions.find((item) => item.kind === 'cooldown');
      const dedupe = suppressions.find((item) => item.kind === 'dedupe');
      return { allowed: suppressions.length === 0, suppression: dedupe || cooldown || null, suppressions };
    });
  }

  commit(rule, outerKey, configRevision, request, cooldownKey, dedupeKey, meta = {}) {
    return this.state.call('throttle.commit', () => this.state.transaction(() => {
      const now = this.state.now();
      const upsert = this.state.db.prepare('INSERT INTO throttle_buckets(key,bucket_json,updated_at_ms) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET bucket_json=excluded.bucket_json,updated_at_ms=excluded.updated_at_ms');
      const count = this.state.db.prepare('SELECT COUNT(*) AS count FROM throttle_buckets').get().count;
      let added = 0;
      if (rule.cooldown) {
        const key = this.bucketKey(outerKey, rule, configRevision, cooldownKey, meta) + '|cooldown';
        const exists = this.state.db.prepare('SELECT 1 AS present FROM throttle_buckets WHERE key=?').get(key);
        if (!exists) added += 1;
        if (!exists && count + added > this.state.maxBuckets) throw durableError('THROTTLE_STORE_FULL', 'throttle store capacity reached');
        upsert.run(key, JSON.stringify({ atMs: request.occurredAtMs, turnId: request.scope.turnId }), now);
        this.state.db.prepare('DELETE FROM throttle_reservations WHERE key=? AND owner=?').run(key, this.state.ownerId);
      }
      if (rule.dedupe) {
        const key = this.bucketKey(outerKey, rule, configRevision, dedupeKey, meta) + '|dedupe';
        const row = this.state.db.prepare('SELECT bucket_json FROM throttle_buckets WHERE key=?').get(key);
        if (!row) added += 1;
        if (!row && count + added > this.state.maxBuckets) throw durableError('THROTTLE_STORE_FULL', 'throttle store capacity reached');
        const prior = row ? JSON.parse(row.bucket_json) : [];
        const active = this.pruneDedupe(prior, rule, request);
        active.push({ atMs: request.occurredAtMs, turnId: request.scope.turnId });
        upsert.run(key, JSON.stringify(active.slice(-Math.max(rule.dedupe.max ?? 1, 1))), now);
        this.state.db.prepare('DELETE FROM throttle_reservations WHERE key=? AND owner=?').run(key, this.state.ownerId);
      }
    }));
  }

  stats() {
    const counts = this.state.db.prepare('SELECT (SELECT COUNT(*) FROM throttle_buckets) AS buckets,(SELECT COUNT(*) FROM throttle_reservations) AS reservations').get();
    return { buckets: counts.buckets, reservations: counts.reservations };
  }
}

export class DurableRequestCache {
  constructor(state) {
    this.state = state;
  }

  cacheKey(outerKey, requestId) {
    return sha256Hex(outerKey + '|' + requestId);
  }

  get(outerKey, requestId, fingerprint) {
    return this.state.call('requestCache.get', () => {
      const row = this.state.db.prepare('SELECT fingerprint_digest,result_json FROM request_cache WHERE cache_key=?').get(this.cacheKey(outerKey, requestId));
      if (!row) return null;
      if (row.fingerprint_digest !== sha256Hex(fingerprint)) throw durableError('REQUEST_ID_CONFLICT', 'requestId reused with different request content', { requestId });
      return JSON.parse(row.result_json);
    });
  }

  set(outerKey, requestId, fingerprint, result) {
    return this.state.call('requestCache.set', () => this.state.transaction(() => {
      const entry = { fingerprint_digest: sha256Hex(fingerprint), result };
      assertDurableSafe(result);
      const count = this.state.db.prepare('SELECT COUNT(*) AS count FROM request_cache').get().count;
      const key = this.cacheKey(outerKey, requestId);
      const existing = this.state.db.prepare('SELECT 1 AS present FROM request_cache WHERE cache_key=?').get(key);
      if (!existing && count >= this.state.maxRequestCache) {
        const oldest = this.state.db.prepare('SELECT cache_key FROM request_cache ORDER BY created_at_ms ASC, rowid ASC LIMIT 1').get();
        if (oldest) this.state.db.prepare('DELETE FROM request_cache WHERE cache_key=?').run(oldest.cache_key);
      }
      this.state.db.prepare('INSERT INTO request_cache(cache_key,fingerprint_digest,result_json,created_at_ms) VALUES(?,?,?,?) ON CONFLICT(cache_key) DO UPDATE SET fingerprint_digest=excluded.fingerprint_digest,result_json=excluded.result_json,created_at_ms=excluded.created_at_ms').run(key, entry.fingerprint_digest, JSON.stringify(result), this.state.now());
    }));
  }

  commitEvaluation({ outerKey, requestId, fingerprint, result, seq, eventId }) {
    return this.state.call('requestCache.commitEvaluation', () => this.state.transaction(() => {
      const entry = { fingerprint_digest: sha256Hex(fingerprint), result };
      assertDurableSafe(result);
      const count = this.state.db.prepare('SELECT COUNT(*) AS count FROM request_cache').get().count;
      const key = this.cacheKey(outerKey, requestId);
      const existing = this.state.db.prepare('SELECT 1 AS present FROM request_cache WHERE cache_key=?').get(key);
      if (!existing && count >= this.state.maxRequestCache) {
        const oldest = this.state.db.prepare('SELECT cache_key FROM request_cache ORDER BY created_at_ms ASC, rowid ASC LIMIT 1').get();
        if (oldest) this.state.db.prepare('DELETE FROM request_cache WHERE cache_key=?').run(oldest.cache_key);
      }
      this.state.db.prepare('INSERT INTO request_cache(cache_key,fingerprint_digest,result_json,created_at_ms) VALUES(?,?,?,?) ON CONFLICT(cache_key) DO UPDATE SET fingerprint_digest=excluded.fingerprint_digest,result_json=excluded.result_json,created_at_ms=excluded.created_at_ms').run(key, entry.fingerprint_digest, JSON.stringify(result), this.state.now());
      this.state.db.prepare('INSERT INTO sequences(outer_key,seq,event_id) VALUES(?,?,?) ON CONFLICT(outer_key) DO UPDATE SET seq=excluded.seq,event_id=excluded.event_id WHERE excluded.seq>sequences.seq').run(outerKey, seq, eventId);
    }));
  }

  stats() {
    return { entries: this.state.db.prepare('SELECT COUNT(*) AS count FROM request_cache').get().count };
  }
}

export class DurableSequenceTracker {
  constructor(state) {
    this.state = state;
  }

  check(outerKey, seq, eventId) {
    return this.state.call('sequence.check', () => {
      const entry = this.state.db.prepare('SELECT seq,event_id FROM sequences WHERE outer_key=?').get(outerKey);
      if (!entry) return { ok: true };
      if (seq < entry.seq) throw durableError('STALE_EVENT', 'event seq is older than accepted sequence', { expectedMinimum: entry.seq + 1, actual: seq });
      if (seq === entry.seq) throw durableError('OUT_OF_ORDER_EVENT', 'duplicate seq requires same requestId', { seq, eventId });
      return { ok: true };
    });
  }

  commit(outerKey, seq, eventId) {
    return this.state.call('sequence.commit', () => {
      this.state.db.prepare('INSERT INTO sequences(outer_key,seq,event_id) VALUES(?,?,?) ON CONFLICT(outer_key) DO UPDATE SET seq=excluded.seq,event_id=excluded.event_id WHERE excluded.seq>sequences.seq').run(outerKey, seq, eventId);
    });
  }

  current(outerKey) {
    return this.state.call('sequence.current', () => {
      const entry = this.state.db.prepare('SELECT seq FROM sequences WHERE outer_key=?').get(outerKey);
      return entry && Number.isInteger(entry.seq) ? entry.seq : 0;
    });
  }
}

export function createDurableConstraintState(options = {}) {
  return new DurableConstraintState(options);
}
