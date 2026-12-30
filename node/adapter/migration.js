import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { createPromptBridge } from './prompt-bridge.js';

export const MIGRATION_ROUTES = Object.freeze({
  status: '/moss-team/client/migration/status',
  prompt: '/moss-team/client/migration/prompt',
  delete: '/moss-team/client/migration/delete',
});

export const LEGACY_FILES = Object.freeze([
  Object.freeze({ name: 'tasks.jsonl', role: 'legacy_tasks', format: 'jsonl', label: '旧任务数据' }),
  Object.freeze({ name: 'tasks.meta.json', role: 'legacy_meta', format: 'json', label: '旧板元数据' }),
  Object.freeze({ name: 'tasks.archived.jsonl', role: 'legacy_archived', format: 'jsonl', label: '旧归档任务' }),
]);

const BACKUP_NAME_RE = /^(tasks\.jsonl|tasks\.meta\.json|tasks\.archived\.jsonl)\.bak-[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const TEAM_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const COMMAND_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const OWNER_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_COMMANDS = 64;
const MAX_CONFIRMATIONS = 16;
const DEFAULT_MAX_SCAN_BYTES = 64 * 1024 * 1024;
const LOCK_TAILS = new Map();

const PROMPT_HEAD = '检测到 .moss-team 下存在旧格式任务数据';
const PROMPT_TAIL = '建议使用任务工具将未完成任务重新创建到新任务板，完成后删除旧任务文件（.moss-team 下的 tasks.jsonl、tasks.meta.json、tasks.archived.jsonl）；旧数据不会被自动导入。';

const UNSAFE_BODY_KEYS = new Set([
  'teamid', 'owner', 'ownerid', 'ownersessionid', 'principal', 'actor', 'actorkind', 'actorsessionid', 'memberid', 'role', 'sessionid', 'userid',
]);

export class MigrationServiceError extends Error {
  constructor(status, code, message, { retryable = false, details = undefined } = {}) {
    super(message);
    this.name = 'MigrationServiceError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    if (details !== undefined) this.details = details;
  }
}

function fail(status, code, message, options = {}) {
  return new MigrationServiceError(status, code, message, options);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isDirectChild(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) && rel.split(path.sep).length === 1;
}

export function validMigrationTeamId(value) {
  return typeof value === 'string' && TEAM_RE.test(value) && value !== '.' && value !== '..'
    && !value.startsWith('.') && !value.endsWith('.') && !value.includes('..');
}

function validCommandId(value) {
  return typeof value === 'string' && COMMAND_RE.test(value);
}

export function buildMigrationPromptText(unfinishedCount = null) {
  if (Number.isInteger(unfinishedCount) && unfinishedCount >= 0) {
    return `${PROMPT_HEAD}（${unfinishedCount} 个未完成任务）。${PROMPT_TAIL}`;
  }
  return `${PROMPT_HEAD}。${PROMPT_TAIL}`;
}

export function normalizeConfirmedBackups(input) {
  if (!Array.isArray(input)) return [];
  const result = [];
  for (const raw of input) {
    if (typeof raw !== 'string' || raw.length > 160 || raw.endsWith('.')) continue;
    if (!BACKUP_NAME_RE.test(raw)) continue;
    if (!result.includes(raw)) result.push(raw);
    if (result.length >= MAX_COMMANDS) break;
  }
  return result.sort();
}

function withLock(key, fn) {
  const previous = LOCK_TAILS.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tail = previous.catch(() => {}).then(() => gate);
  LOCK_TAILS.set(key, tail);
  return previous.catch(() => {}).then(async () => {
    try {
      return await fn();
    } finally {
      release();
      if (LOCK_TAILS.get(key) === tail) LOCK_TAILS.delete(key);
    }
  });
}

async function validateWorkspaceRoot(root, fsOps) {
  if (typeof root !== 'string' || !root || !path.isAbsolute(root)) throw fail(503, 'workspace_unavailable', 'team workspace unavailable');
  let rootStat;
  let rootReal;
  try {
    rootStat = await fsOps.lstat(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('unsafe');
    rootReal = await fsOps.realpath(root);
    const realStat = await fsOps.lstat(rootReal);
    if (realStat.isSymbolicLink() || !realStat.isDirectory()) throw new Error('unsafe');
  } catch {
    throw fail(503, 'workspace_unavailable', 'team workspace unavailable');
  }
  return { root: path.resolve(rootReal) };
}

async function locateLegacyDir(root, fsOps) {
  const expected = path.join(root, '.moss-team');
  let stat;
  try {
    stat = await fsOps.lstat(expected);
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, unsafe: false };
    throw fail(503, 'workspace_unavailable', 'team workspace unavailable');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { exists: true, unsafe: true };
  let real;
  try {
    real = await fsOps.realpath(expected);
  } catch {
    return { exists: true, unsafe: true };
  }
  if (!samePath(real, expected) || !isDirectChild(root, real)) return { exists: true, unsafe: true };
  return { exists: true, unsafe: false, path: real };
}

async function readRegularText(fullPath, fsOps, maxBytes) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fsOps.open(fullPath, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) return { ok: false, reason: 'unreadable' };
    const buffer = await handle.readFile();
    if (buffer.length > maxBytes) return { ok: false, reason: 'unreadable' };
    return { ok: true, text: buffer.toString('utf8') };
  } finally {
    try { await handle.close(); } catch { /* cleanup */ }
  }
}

function parseJsonObjectText(text) {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false };
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function parseTaskJsonl(text, { allowEmpty = false } = {}) {
  if (typeof text !== 'string') return { ok: false };
  if (text.trim() === '') return allowEmpty ? { ok: true, count: null } : { ok: false };
  const records = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let value;
    try { value = JSON.parse(line); } catch { return { ok: false }; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
    if (typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 256) return { ok: false };
    if (!['todo', 'inprocess', 'completed'].includes(value.status)) return { ok: false };
    records.set(value.id, value.removed === true ? 'removed' : value.status);
  }
  let count = 0;
  for (const status of records.values()) if (status === 'todo' || status === 'inprocess') count += 1;
  return { ok: true, count };
}

async function parseLegacyArtifact(name, text) {
  if (name === 'tasks.meta.json' || name.startsWith('tasks.meta.json.bak-')) return { ok: parseJsonObjectText(text).ok, count: null };
  if (name === 'tasks.archived.jsonl' || name.startsWith('tasks.archived.jsonl.bak-')) {
    const parsed = parseTaskJsonl(text, { allowEmpty: true });
    return { ok: parsed.ok, count: null };
  }
  const parsed = parseTaskJsonl(text);
  return { ok: parsed.ok, count: parsed.ok ? parsed.count : null };
}

function backupDescriptor(name) {
  if (name.startsWith('tasks.meta.json.bak-')) return { role: 'legacy_backup', format: 'json', label: '已确认旧板备份' };
  return { role: 'legacy_backup', format: 'jsonl', label: '已确认旧板备份' };
}

async function inspectCandidate(root, legacyDir, name, descriptor, fsOps, maxScanBytes) {
  const fullPath = path.join(legacyDir, name);
  let stat;
  try {
    stat = await fsOps.lstat(fullPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true };
    return { unsafe: true };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { unsafe: true };
  let real;
  try {
    real = await fsOps.realpath(fullPath);
  } catch {
    return { unsafe: true };
  }
  if (!samePath(real, fullPath) || !isDirectChild(legacyDir, real) || !isDirectChild(root, legacyDir)) return { unsafe: true };
  let read;
  try {
    read = await readRegularText(real, fsOps, maxScanBytes);
  } catch {
    return {
      corrupt: true,
      item: {
        name,
        path: `.moss-team/${name}`,
        role: descriptor.role,
        format: descriptor.format,
        label: descriptor.label,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      },
    };
  }
  const parsed = read.ok ? await parseLegacyArtifact(name, read.text) : { ok: false, count: null };
  return {
    corrupt: !parsed.ok,
    count: parsed.count,
    item: {
      name,
      path: `.moss-team/${name}`,
      role: descriptor.role,
      format: descriptor.format,
      label: descriptor.label,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
    },
  };
}

function scanRevisionOf(items) {
  return sha256(JSON.stringify(items.map(item => ({
    path: item.path, role: item.role, format: item.format, sizeBytes: item.sizeBytes, mtimeMs: item.mtimeMs,
  }))));
}

export async function scanLegacyWorkspace(workspaceRoot, { confirmedLegacyBackups = [], fsOps = fsp, maxScanBytes = DEFAULT_MAX_SCAN_BYTES } = {}) {
  const { root } = await validateWorkspaceRoot(workspaceRoot, fsOps);
  const legacyDir = await locateLegacyDir(root, fsOps);
  const empty = {
    detected: false,
    corrupt: false,
    countKnown: false,
    unfinishedCount: null,
    items: [],
    scanRevision: null,
    prompt: null,
    warnings: [],
    blocking: false,
    newDatabaseDetected: false,
  };
  if (!legacyDir.exists) return empty;
  if (legacyDir.unsafe) return { ...empty, warnings: ['legacy_layout_unsafe'] };
  const newNames = ['dsh-moss-team.sqlite', 'dsh-moss-team.sqlite-wal', 'dsh-moss-team.sqlite-shm'];
  let newDatabaseDetected = false;
  for (const name of newNames) {
    try {
      const stat = await fsOps.lstat(path.join(root, '.moss-team', name));
      if (!stat.isSymbolicLink() && stat.isFile()) newDatabaseDetected = true;
    } catch { /* absent */ }
  }
  const items = [];
  const warnings = [];
  let corrupt = false;
  let unsafeEntries = 0;
  let tasksPresent = false;
  let tasksCount = null;
  for (const descriptor of LEGACY_FILES) {
    const found = await inspectCandidate(root, legacyDir.path, descriptor.name, descriptor, fsOps, maxScanBytes);
    if (found.missing) continue;
    if (found.unsafe) { unsafeEntries += 1; continue; }
    if (found.corrupt) corrupt = true;
    if (descriptor.name === 'tasks.jsonl') {
      tasksPresent = true;
      if (!found.corrupt && Number.isInteger(found.count)) tasksCount = found.count;
    }
    items.push(found.item);
  }
  for (const name of normalizeConfirmedBackups(confirmedLegacyBackups)) {
    const found = await inspectCandidate(root, legacyDir.path, name, backupDescriptor(name), fsOps, maxScanBytes);
    if (found.missing) continue;
    if (found.unsafe) { unsafeEntries += 1; continue; }
    if (found.corrupt) corrupt = true;
    items.push(found.item);
  }
  if (unsafeEntries > 0) warnings.push('unsafe_entry_ignored');
  if (items.length === 0) return { ...empty, newDatabaseDetected, warnings };
  const countKnown = !corrupt && tasksPresent && Number.isInteger(tasksCount);
  const unfinishedCount = countKnown ? tasksCount : null;
  const text = buildMigrationPromptText(unfinishedCount);
  return {
    detected: true,
    corrupt,
    countKnown,
    unfinishedCount,
    items,
    scanRevision: scanRevisionOf(items),
    prompt: { text, hash: sha256(text) },
    warnings,
    blocking: false,
    newDatabaseDetected,
  };
}

function emptyStore() {
  return { version: 1, teams: {} };
}

function normalizeLoadedStore(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 || !value.teams || typeof value.teams !== 'object' || Array.isArray(value.teams)) return emptyStore();
  return value;
}

function teamKey(teamId) {
  return `t:${teamId}`;
}

function commandKey(commandId) {
  return `c:${commandId}`;
}

function ensureTeam(store, teamId) {
  const key = teamKey(teamId);
  if (!store.teams[key] || typeof store.teams[key] !== 'object' || Array.isArray(store.teams[key])) {
    store.teams[key] = {
      currentHash: null,
      promptedAtMs: null,
      sentAtMs: null,
      failure: null,
      generation: 0,
      lastAttemptHash: null,
      lastAttemptStatus: null,
      deliveryId: null,
      commands: {},
      confirmations: {},
    };
  }
  const team = store.teams[key];
  if (!team.commands || typeof team.commands !== 'object' || Array.isArray(team.commands)) team.commands = {};
  if (!team.confirmations || typeof team.confirmations !== 'object' || Array.isArray(team.confirmations)) team.confirmations = {};
  if (!Number.isInteger(team.generation) || team.generation < 0) team.generation = 0;
  return team;
}

async function locateDataDir(root, fsOps, { create = false } = {}) {
  const legacyDir = await locateLegacyDir(root, fsOps);
  if (!legacyDir.exists) return null;
  if (legacyDir.unsafe) throw fail(503, 'migration_state_unavailable', 'migration state unavailable');
  const dir = path.join(legacyDir.path, 'migration');
  let stat;
  try {
    stat = await fsOps.lstat(dir);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw fail(503, 'migration_state_unavailable', 'migration state unavailable');
    if (!create) return null;
    try { await fsOps.mkdir(dir, { mode: 0o700 }); } catch { throw fail(503, 'migration_state_unavailable', 'migration state unavailable'); }
    try { stat = await fsOps.lstat(dir); } catch { throw fail(503, 'migration_state_unavailable', 'migration state unavailable'); }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw fail(503, 'migration_state_unavailable', 'migration state unavailable');
  let real;
  try { real = await fsOps.realpath(dir); } catch { throw fail(503, 'migration_state_unavailable', 'migration state unavailable'); }
  if (!samePath(real, dir) || !isDirectChild(legacyDir.path, real)) throw fail(503, 'migration_state_unavailable', 'migration state unavailable');
  return real;
}

async function ensureOwnedRegularFile(filePath, fsOps) {
  try {
    const stat = await fsOps.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('unsafe');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

async function loadStore(root, fsOps, { create = false, onWarning = () => {} } = {}) {
  const dir = await locateDataDir(root, fsOps, { create });
  if (!dir) return { dir: null, store: emptyStore() };
  const statePath = path.join(dir, 'state.json');
  try {
    await ensureOwnedRegularFile(statePath, fsOps);
    const text = await fsOps.readFile(statePath, 'utf8');
    return { dir, store: normalizeLoadedStore(JSON.parse(text)) };
  } catch (error) {
    if (error?.code === 'ENOENT') return { dir, store: emptyStore() };
    if (error?.code === 'EACCES' || error?.code === 'EPERM') throw fail(503, 'migration_state_unavailable', 'migration state unavailable');
    try { onWarning('migration_state_corrupt'); } catch { /* diagnostics only */ }
    return { dir, store: emptyStore() };
  }
}

async function persistStore(dir, store, fsOps) {
  if (!dir) throw fail(503, 'migration_state_unavailable', 'migration state unavailable');
  const statePath = path.join(dir, 'state.json');
  const tempPath = path.join(dir, `state.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    await ensureOwnedRegularFile(statePath, fsOps);
    await fsOps.writeFile(tempPath, JSON.stringify(store), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await fsOps.rename(tempPath, statePath);
  } catch {
    try { await fsOps.unlink(tempPath); } catch { /* cleanup */ }
    throw fail(503, 'migration_state_unavailable', 'migration state unavailable');
  }
}

async function appendAudit(dir, entry, fsOps) {
  if (!dir) throw fail(503, 'audit_unavailable', 'migration audit unavailable');
  const auditPath = path.join(dir, 'audit.jsonl');
  try {
    await ensureOwnedRegularFile(auditPath, fsOps);
    await fsOps.appendFile(auditPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    throw fail(503, 'audit_unavailable', 'migration audit unavailable');
  }
}

function pruneConfirmations(team, nowMs, ttlMs) {
  const entries = Object.entries(team.confirmations);
  for (const [key, value] of entries) {
    if (!value || typeof value !== 'object') { delete team.confirmations[key]; continue; }
    if (Number.isFinite(value.expiresAtMs) && nowMs >= value.expiresAtMs) {
      if (value.usedAtMs === null) delete team.confirmations[key];
    } else if (Number.isFinite(value.usedAtMs) && nowMs - value.usedAtMs > ttlMs * 2) {
      delete team.confirmations[key];
    }
  }
  const remaining = Object.keys(team.confirmations);
  if (remaining.length >= MAX_CONFIRMATIONS) {
    for (const key of remaining.slice(0, remaining.length - MAX_CONFIRMATIONS + 1)) delete team.confirmations[key];
  }
}

function pruneCommands(team) {
  const keys = Object.keys(team.commands);
  if (keys.length > MAX_COMMANDS) {
    for (const key of keys.slice(0, keys.length - MAX_COMMANDS)) delete team.commands[key];
  }
}

function publicFailure(failure) {
  if (!failure || typeof failure !== 'object') return null;
  return {
    code: typeof failure.code === 'string' ? failure.code : 'prompt_failed',
    message: typeof failure.message === 'string' ? failure.message : 'prompt delivery failed',
    retryable: failure.retryable !== false,
    failedAtMs: Number.isFinite(failure.failedAtMs) ? failure.failedAtMs : null,
  };
}

function publicPromptState(team, scan) {
  const current = Boolean(scan?.detected && team.currentHash === scan.prompt?.hash);
  const sent = Boolean(current && team.sentAtMs !== null);
  const failure = current && team.failure && team.failure.promptHash === scan.prompt?.hash ? publicFailure(team.failure) : null;
  return {
    promptedAtMs: current ? team.promptedAtMs : null,
    sentAtMs: sent ? team.sentAtMs : null,
    sent,
    failed: Boolean(failure),
    lastFailure: failure,
    promptHash: current ? team.currentHash : null,
    deliveryId: current ? team.deliveryId : null,
  };
}

function publicItem(item) {
  return {
    path: item.path,
    role: item.role,
    format: item.format,
    label: item.label,
    sizeBytes: item.sizeBytes,
  };
}

function publicScan(scan) {
  return {
    detected: scan.detected,
    corrupt: scan.corrupt,
    countKnown: scan.countKnown,
    unfinishedCount: scan.unfinishedCount,
    promptText: scan.prompt?.text ?? null,
    promptHash: scan.prompt?.hash ?? null,
    items: scan.items.map(publicItem),
    scanRevision: scan.scanRevision,
    blocking: false,
    newDatabaseDetected: scan.newDatabaseDetected,
    warnings: [...scan.warnings],
  };
}

function sanitizePromptError(error) {
  const name = error?.name || '';
  const code = error?.code || '';
  const message = String(error?.message || '');
  if (name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'timeout') {
    return { code: 'prompt_timeout', message: 'leader prompt timed out', retryable: true };
  }
  if (name === 'AbortError' || code === 'ABORT_ERR') {
    return { code: 'prompt_cancelled', message: 'leader prompt cancelled', retryable: true };
  }
  if (message.includes('host sessionController.prompt unavailable')) {
    return { code: 'host_prompt_unavailable', message: 'trusted host prompt interface unavailable', retryable: true };
  }
  return { code: 'prompt_failed', message: 'leader prompt was not accepted', retryable: true };
}

function validateCommand(confirmed, commandId) {
  if (confirmed !== true) throw fail(400, 'confirm_required', 'explicit user confirmation required');
  if (!validCommandId(commandId)) throw fail(400, 'invalid_command_id', 'commandId invalid');
}

export function createMigrationService(config = {}) {
  const fsOps = config.fsOps ?? fsp;
  const deleteFile = config.deleteFile ?? (target => fsOps.unlink(target));
  const now = config.now ?? (() => Date.now());
  const ttlMs = Number.isInteger(config.confirmationTtlMs) && config.confirmationTtlMs > 0 ? Math.min(config.confirmationTtlMs, 10 * 60 * 1000) : 2 * 60 * 1000;
  const promptTimeoutMs = Number.isInteger(config.promptTimeoutMs) && config.promptTimeoutMs > 0 ? config.promptTimeoutMs : 5000;
  const maxScanBytes = Number.isInteger(config.maxScanBytes) && config.maxScanBytes > 0 ? config.maxScanBytes : DEFAULT_MAX_SCAN_BYTES;
  const onWarning = typeof config.onWarning === 'function' ? config.onWarning : () => {};

  const warn = code => { try { onWarning(code); } catch { /* diagnostics only */ } };

  const resolveContext = async teamId => {
    let resolved;
    try {
      if (typeof config.resolveWorkspace === 'function') resolved = await config.resolveWorkspace(teamId);
      else if (typeof config.resolveWorkspaceRoot === 'function') resolved = await config.resolveWorkspaceRoot(teamId);
      else if (config.workspaceRoots && Object.prototype.hasOwnProperty.call(config.workspaceRoots, teamId)) resolved = config.workspaceRoots[teamId];
    } catch {
      throw fail(503, 'workspace_unavailable', 'team workspace unavailable');
    }
    const root = typeof resolved === 'string' ? resolved : (resolved?.workspaceRoot ?? resolved?.root);
    if (typeof root !== 'string' || !root) throw fail(503, 'workspace_unavailable', 'team workspace unavailable');
    let backups = resolved && typeof resolved === 'object' && resolved.confirmedLegacyBackups !== undefined ? resolved.confirmedLegacyBackups : config.confirmedLegacyBackups;
    if (typeof backups === 'function') {
      try { backups = await backups(teamId); } catch { backups = []; }
    }
    return { root, confirmedLegacyBackups: normalizeConfirmedBackups(backups) };
  };

  const preparePrompt = (team, scan, atMs) => {
    if (!scan.detected) {
      let changed = false;
      if (team.currentHash !== null || team.promptedAtMs !== null || team.sentAtMs !== null || team.failure !== null) changed = true;
      team.currentHash = null;
      team.promptedAtMs = null;
      team.sentAtMs = null;
      team.failure = null;
      team.lastAttemptHash = null;
      team.lastAttemptStatus = null;
      team.deliveryId = null;
      team.confirmations = {};
      return { changed, newlyPrepared: false };
    }
    const hash = scan.prompt.hash;
    if (team.currentHash === hash && Number.isFinite(team.promptedAtMs)) return { changed: false, newlyPrepared: false };
    team.currentHash = hash;
    team.promptedAtMs = atMs;
    team.sentAtMs = null;
    team.failure = null;
    team.generation = 0;
    team.lastAttemptHash = null;
    team.lastAttemptStatus = null;
    team.deliveryId = null;
    return { changed: true, newlyPrepared: true };
  };

  const getStatus = async (teamId, { ownerSessionId = null } = {}) => {
    if (!validMigrationTeamId(teamId)) throw fail(400, 'invalid_team', 'invalid teamId');
    const context = await resolveContext(teamId);
    const validated = await validateWorkspaceRoot(context.root, fsOps);
    const lockKey = `${validated.root.toLowerCase()}|${teamId}`;
    return withLock(lockKey, async () => {
      const scan = await scanLegacyWorkspace(validated.root, { confirmedLegacyBackups: context.confirmedLegacyBackups, fsOps, maxScanBytes });
      const base = {
        teamId,
        ...publicScan(scan),
        confirmation: null,
        state: {
          promptedAtMs: null, sentAtMs: null, sent: false, failed: false, lastFailure: null, promptHash: null, deliveryId: null,
        },
      };
      const atMs = now();
      let loaded;
      try {
        loaded = await loadStore(validated.root, fsOps, { create: scan.detected, onWarning: warn });
      } catch (error) {
        if (scan.detected) warn('migration_state_unavailable');
        if (!scan.detected) return base;
        const team = ensureTeam(emptyStore(), teamId);
        preparePrompt(team, scan, atMs);
        return { ...base, state: publicPromptState(team, scan), warnings: [...base.warnings, 'migration_state_unavailable'] };
      }
      const team = ensureTeam(loaded.store, teamId);
      const prepared = preparePrompt(team, scan, atMs);
      let dirty = prepared.changed;
      if (prepared.newlyPrepared && loaded.dir) {
        try { await appendAudit(loaded.dir, { type: 'prompt_prepared', atMs, teamId, promptHash: scan.prompt.hash, countKnown: scan.countKnown, unfinishedCount: scan.unfinishedCount, actorHash: ownerSessionId ? sha256(ownerSessionId).slice(0, 16) : null }, fsOps); }
        catch { warn('audit_unavailable'); }
      }
      if (!scan.detected) {
        if (dirty && loaded.dir) {
          try { await persistStore(loaded.dir, loaded.store, fsOps); } catch { dirty = false; warn('migration_state_unavailable'); }
        }
        return { ...base, state: publicPromptState(team, scan) };
      }
      pruneConfirmations(team, atMs, ttlMs);
      const token = crypto.randomBytes(32).toString('base64url');
      const tokenHash = sha256(token);
      team.confirmations[`c:${tokenHash}`] = {
        scanRevision: scan.scanRevision,
        createdAtMs: atMs,
        expiresAtMs: atMs + ttlMs,
        usedAtMs: null,
      };
      dirty = true;
      let issued = false;
      if (loaded.dir) {
        try {
          await persistStore(loaded.dir, loaded.store, fsOps);
          issued = true;
        } catch {
          delete team.confirmations[`c:${tokenHash}`];
          warn('migration_state_unavailable');
        }
      }
      return {
        ...base,
        state: publicPromptState(team, scan),
        confirmation: issued ? { token, expiresAtMs: atMs + ttlMs } : null,
        warnings: issued ? base.warnings : [...base.warnings, 'migration_state_unavailable'],
      };
    });
  };

  const sendPrompt = async (teamId, { confirmed = false, commandId, resend = false } = {}, { ownerSessionId = null } = {}) => {
    if (!validMigrationTeamId(teamId)) throw fail(400, 'invalid_team', 'invalid teamId');
    validateCommand(confirmed, commandId);
    if (typeof resend !== 'boolean') throw fail(400, 'invalid_request', 'resend must be boolean');
    const context = await resolveContext(teamId);
    const validated = await validateWorkspaceRoot(context.root, fsOps);
    const lockKey = `${validated.root.toLowerCase()}|${teamId}`;
    return withLock(lockKey, async () => {
      const atMs = now();
      const scan = await scanLegacyWorkspace(validated.root, { confirmedLegacyBackups: context.confirmedLegacyBackups, fsOps, maxScanBytes });
      if (!scan.detected) throw fail(409, 'no_legacy_board', 'no legacy board detected');
      const loaded = await loadStore(validated.root, fsOps, { create: true, onWarning: warn });
      const team = ensureTeam(loaded.store, teamId);
      preparePrompt(team, scan, atMs);
      const promptHash = scan.prompt.hash;
      const cmdKey = commandKey(commandId);
      const requestHash = sha256(JSON.stringify({ kind: 'prompt', teamId, promptHash, resend }));
      const existing = team.commands[cmdKey];
      if (existing) {
        if (existing.requestHash !== requestHash) throw fail(409, 'command_id_conflict', 'commandId already used for another request');
        if (['sent', 'deduped'].includes(existing.status)) return { ...existing.result, replayed: true, executed: false };
        if (existing.status !== 'failed' && existing.status !== 'pending') throw fail(409, 'command_id_conflict', 'commandId state conflict');
      }
      if (!existing && team.sentAtMs !== null && team.currentHash === promptHash && !resend) {
        const receipt = {
          ok: true,
          sent: false,
          duplicate: true,
          alreadySent: true,
          executed: false,
          promptHash,
          promptedAtMs: team.promptedAtMs,
          sentAtMs: team.sentAtMs,
          state: publicPromptState(team, scan),
        };
        team.commands[cmdKey] = { kind: 'prompt', requestHash, status: 'deduped', atMs, result: receipt };
        pruneCommands(team);
        await persistStore(loaded.dir, loaded.store, fsOps);
        return receipt;
      }
      let generation = existing?.deliveryId ? team.generation : 0;
      if (!existing?.deliveryId) {
        if (team.lastAttemptHash === promptHash && ['failed', 'pending'].includes(team.lastAttemptStatus) && team.generation > 0) generation = team.generation;
        else generation = (Number.isInteger(team.generation) ? team.generation : 0) + 1;
      }
      const deliveryId = existing?.deliveryId || `migration-${sha256(teamId).slice(0, 8)}-${promptHash.slice(0, 16)}-${generation}`;
      try {
        await appendAudit(loaded.dir, { type: 'prompt_attempt', atMs, teamId, promptHash, deliveryId, commandId, actorHash: ownerSessionId ? sha256(ownerSessionId).slice(0, 16) : null }, fsOps);
      } catch (error) {
        throw error instanceof MigrationServiceError ? error : fail(503, 'audit_unavailable', 'migration audit unavailable');
      }
      team.lastAttemptHash = promptHash;
      team.lastAttemptStatus = 'pending';
      team.generation = generation;
      team.deliveryId = deliveryId;
      team.commands[cmdKey] = { kind: 'prompt', requestHash, status: 'pending', atMs, deliveryId, result: null };
      pruneCommands(team);
      try {
        await persistStore(loaded.dir, loaded.store, fsOps);
      } catch (error) {
        delete team.commands[cmdKey];
        throw error;
      }
      let leaderSessionId = null;
      try {
        const resolved = typeof config.resolveLeaderSessionId === 'function' ? await config.resolveLeaderSessionId(teamId) : null;
        if (typeof resolved === 'string' && OWNER_SESSION_RE.test(resolved)) leaderSessionId = resolved;
      } catch { leaderSessionId = null; }
      if (!leaderSessionId) {
        const failure = { code: 'leader_unavailable', message: 'leader conversation is unavailable', retryable: true };
        team.lastAttemptStatus = 'failed';
        team.failure = { ...failure, promptHash, failedAtMs: now(), deliveryId };
        const receipt = { ok: false, error: { ...failure, executed: false }, promptHash, deliveryId, state: publicPromptState(team, scan) };
        team.commands[cmdKey] = { kind: 'prompt', requestHash, status: 'failed', atMs, deliveryId, result: receipt };
        try { await persistStore(loaded.dir, loaded.store, fsOps); } catch { /* recorded failure is best effort */ }
        try { await appendAudit(loaded.dir, { type: 'prompt_failed', atMs: now(), teamId, promptHash, deliveryId, code: failure.code, retryable: true }, fsOps); } catch { /* diagnostics only */ }
        throw fail(503, failure.code, failure.message, { retryable: true, details: { promptHash, deliveryId, state: publicPromptState(team, scan) } });
      }
      const bridge = config.promptBridge ?? createPromptBridge({ sessionController: config.sessionController }, config.promptOptions ?? {});
      let accepted;
      try {
        accepted = await bridge.sendConfirmedMigrationPrompt({
          confirmed: true,
          leaderSessionId,
          deliveryId,
          text: scan.prompt.text,
          mode: 'queue',
          timeoutMs: promptTimeoutMs,
        });
        if (!accepted || accepted.accepted !== true) throw new Error('prompt not accepted');
      } catch (error) {
        const failure = sanitizePromptError(error);
        const failedAtMs = now();
        team.lastAttemptStatus = 'failed';
        team.failure = { ...failure, promptHash, failedAtMs, deliveryId };
        const receipt = { ok: false, error: { ...failure, executed: false }, promptHash, deliveryId, state: publicPromptState(team, scan) };
        team.commands[cmdKey] = { kind: 'prompt', requestHash, status: 'failed', atMs, deliveryId, result: receipt };
        let auditSinkFailed = false;
        try { await persistStore(loaded.dir, loaded.store, fsOps); } catch { auditSinkFailed = true; }
        try { await appendAudit(loaded.dir, { type: 'prompt_failed', atMs: failedAtMs, teamId, promptHash, deliveryId, code: failure.code, retryable: failure.retryable }, fsOps); } catch { auditSinkFailed = true; }
        throw fail(failure.code === 'prompt_timeout' ? 504 : 502, failure.code, failure.message, {
          retryable: failure.retryable,
          details: { promptHash, deliveryId, state: publicPromptState(team, scan), auditSinkFailed },
        });
      }
      const sentAtMs = now();
      team.lastAttemptStatus = 'sent';
      team.sentAtMs = sentAtMs;
      team.failure = null;
      const receipt = {
        ok: true,
        sent: true,
        duplicate: false,
        alreadySent: false,
        executed: true,
        promptHash,
        promptedAtMs: team.promptedAtMs,
        sentAtMs,
        deliveryId,
        requestId: `moss-prompt:${deliveryId}`,
        sourceKind: 'user',
        mode: 'queue',
        state: publicPromptState(team, scan),
      };
      team.commands[cmdKey] = { kind: 'prompt', requestHash, status: 'sent', atMs: sentAtMs, deliveryId, result: receipt };
      let auditSinkFailed = false;
      try { await persistStore(loaded.dir, loaded.store, fsOps); } catch { auditSinkFailed = true; }
      try { await appendAudit(loaded.dir, { type: 'prompt_sent', atMs: sentAtMs, teamId, promptHash, deliveryId, commandId, requestId: receipt.requestId, mode: 'queue', sourceKind: 'user' }, fsOps); } catch { auditSinkFailed = true; }
      return auditSinkFailed ? { ...receipt, auditSinkFailed: true } : receipt;
    });
  };

  const deleteItem = async (root, legacyDir, expected) => {
    const fullPath = path.join(legacyDir, expected.name);
    const relativePath = expected.path;
    const failed = (code, message, retryable = false) => ({ path: relativePath, code, message, retryable });
    try {
      let current = await fsOps.lstat(fullPath);
      if (current.isSymbolicLink() || !current.isFile()) return { failed: failed('unsafe_entry', 'entry is not a regular file') };
      if (!samePath(await fsOps.realpath(fullPath), fullPath) || !isDirectChild(legacyDir, fullPath)) return { failed: failed('unsafe_entry', 'entry escapes legacy directory') };
      if (current.size !== expected.sizeBytes || Math.abs(current.mtimeMs - expected.mtimeMs) > 0.001) return { failed: failed('file_changed', 'file changed after confirmation') };
      const reopenedLegacy = await locateLegacyDir(root, fsOps);
      if (!reopenedLegacy.exists || reopenedLegacy.unsafe || !samePath(reopenedLegacy.path, legacyDir)) return { failed: failed('unsafe_entry', 'legacy directory changed') };
      const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      let handle = null;
      try {
        handle = await fsOps.open(fullPath, flags);
        const opened = await handle.stat();
        if (!opened.isFile() || opened.size !== current.size || (current.ino !== 0 && opened.ino !== current.ino)) return { failed: failed('unsafe_entry', 'entry identity changed') };
      } catch (error) {
        if (error?.code === 'ENOENT') return { alreadyAbsent: true };
        if (['ELOOP', 'EMLINK'].includes(error?.code)) return { failed: failed('unsafe_entry', 'entry is not a regular file') };
        if (['EACCES', 'EPERM'].includes(error?.code)) return { failed: failed('permission_denied', 'permission denied', true) };
        return { failed: failed('delete_failed', 'unable to inspect file', true) };
      } finally {
        try { await handle?.close(); } catch { /* cleanup */ }
      }
      const beforeUnlink = await fsOps.lstat(fullPath);
      if (beforeUnlink.isSymbolicLink() || !beforeUnlink.isFile() || beforeUnlink.size !== expected.sizeBytes || Math.abs(beforeUnlink.mtimeMs - expected.mtimeMs) > 0.001 || (current.ino !== 0 && beforeUnlink.ino !== current.ino)) {
        return { failed: failed('file_changed', 'file changed before deletion') };
      }
      await deleteFile(fullPath);
      return { removed: true };
    } catch (error) {
      if (error?.code === 'ENOENT') return { alreadyAbsent: true };
      if (['ELOOP', 'EMLINK'].includes(error?.code)) return { failed: failed('unsafe_entry', 'entry is not a regular file') };
      if (['EACCES', 'EPERM'].includes(error?.code)) return { failed: failed('permission_denied', 'permission denied', true) };
      if (['EBUSY', 'ENOTEMPTY'].includes(error?.code)) return { failed: failed('file_busy', 'file is busy', true) };
      return { failed: failed('delete_failed', 'deletion failed', true) };
    }
  };

  const deleteLegacy = async (teamId, { confirmed = false, commandId, confirmationToken } = {}, { ownerSessionId = null } = {}) => {
    if (!validMigrationTeamId(teamId)) throw fail(400, 'invalid_team', 'invalid teamId');
    validateCommand(confirmed, commandId);
    if (typeof confirmationToken !== 'string' || !TOKEN_RE.test(confirmationToken)) throw fail(409, 'confirmation_invalid', 'confirmation token invalid');
    const context = await resolveContext(teamId);
    const validated = await validateWorkspaceRoot(context.root, fsOps);
    const lockKey = `${validated.root.toLowerCase()}|${teamId}`;
    return withLock(lockKey, async () => {
      const atMs = now();
      const tokenHash = sha256(confirmationToken);
      const cmdKey = commandKey(commandId);
      const requestHash = sha256(JSON.stringify({ kind: 'delete', teamId, tokenHash }));
      const loaded = await loadStore(validated.root, fsOps, { create: true, onWarning: warn });
      const team = ensureTeam(loaded.store, teamId);
      const existing = team.commands[cmdKey];
      if (existing) {
        if (existing.requestHash !== requestHash) throw fail(409, 'command_id_conflict', 'commandId already used for another request');
        if (['completed', 'partial', 'failed_result'].includes(existing.status)) return { ...existing.result, replayed: true, executed: false };
        if (existing.status !== 'pending') throw fail(409, 'command_id_conflict', 'commandId state conflict');
      }
      const confirmation = team.confirmations[`c:${tokenHash}`];
      if (!confirmation) throw fail(409, 'confirmation_invalid', 'confirmation token invalid');
      if (confirmation.usedAtMs !== null && existing?.status !== 'pending') throw fail(409, 'confirmation_replayed', 'confirmation token already used');
      if (atMs >= confirmation.expiresAtMs) throw fail(409, 'confirmation_expired', 'confirmation token expired');
      const scan = await scanLegacyWorkspace(validated.root, { confirmedLegacyBackups: context.confirmedLegacyBackups, fsOps, maxScanBytes });
      if (!scan.detected || scan.scanRevision !== confirmation.scanRevision) throw fail(409, 'confirmation_stale', 'legacy file list changed after confirmation');
      const legacyDir = await locateLegacyDir(validated.root, fsOps);
      if (!legacyDir.exists || legacyDir.unsafe) throw fail(409, 'confirmation_stale', 'legacy directory changed after confirmation');
      const existingPending = existing?.status === 'pending';
      const confirmationId = tokenHash.slice(0, 12);
      if (!existingPending) {
        await appendAudit(loaded.dir, {
          type: 'delete_attempt', atMs, teamId, commandId, confirmationId, scanRevision: scan.scanRevision,
          paths: scan.items.map(item => item.path), actorHash: ownerSessionId ? sha256(ownerSessionId).slice(0, 16) : null,
        }, fsOps);
        team.commands[cmdKey] = { kind: 'delete', requestHash, status: 'pending', atMs, result: null, confirmationId };
        pruneCommands(team);
      }
      confirmation.usedAtMs = confirmation.usedAtMs ?? atMs;
      try {
        await persistStore(loaded.dir, loaded.store, fsOps);
      } catch (error) {
        if (!existingPending) delete team.commands[cmdKey];
        throw error;
      }
      const deleted = [];
      const alreadyAbsent = [];
      const failed = [];
      for (const item of scan.items) {
        const outcome = await deleteItem(validated.root, legacyDir.path, item);
        if (outcome.removed) deleted.push(item.path);
        else if (outcome.alreadyAbsent) alreadyAbsent.push(item.path);
        else if (outcome.failed) failed.push(outcome.failed);
      }
      pruneConfirmations(team, now(), ttlMs);
      let after;
      try {
        after = await scanLegacyWorkspace(validated.root, { confirmedLegacyBackups: context.confirmedLegacyBackups, fsOps, maxScanBytes });
      } catch {
        after = { items: scan.items.filter(item => failed.some(entry => entry.path === item.path)) };
      }
      const remaining = after.items.map(publicItem);
      for (const entry of failed) {
        if (!remaining.some(item => item.path === entry.path)) {
          const original = scan.items.find(item => item.path === entry.path);
          if (original) remaining.push(publicItem(original));
        }
      }
      const ok = failed.length === 0 && remaining.length === 0;
      const receipt = {
        ok,
        partial: failed.length > 0 && (deleted.length > 0 || alreadyAbsent.length > 0),
        executed: deleted.length > 0,
        alreadyDeleted: deleted.length === 0 && alreadyAbsent.length > 0 && failed.length === 0,
        deleted,
        alreadyAbsent,
        failed,
        remaining,
        commandId,
        confirmationId,
        auditSinkFailed: false,
        statePersistFailed: false,
      };
      team.commands[cmdKey] = {
        kind: 'delete', requestHash, status: ok ? 'completed' : (failed.length > 0 && failed.length < scan.items.length ? 'partial' : 'failed_result'),
        atMs, result: receipt, confirmationId,
      };
      try {
        await persistStore(loaded.dir, loaded.store, fsOps);
      } catch {
        receipt.statePersistFailed = true;
      }
      try {
        await appendAudit(loaded.dir, {
          type: 'delete_result', atMs: now(), teamId, commandId, confirmationId, ok,
          deleted, alreadyAbsent, failed: failed.map(entry => ({ path: entry.path, code: entry.code, retryable: entry.retryable })),
          remaining: remaining.map(item => item.path), actorHash: ownerSessionId ? sha256(ownerSessionId).slice(0, 16) : null,
        }, fsOps);
      } catch {
        receipt.auditSinkFailed = true;
      }
      return receipt;
    });
  };

  return { getStatus, sendPrompt, deleteLegacy };
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const lower = name.toLowerCase();
  const raw = headers[lower] ?? headers[name] ?? headers[name.toUpperCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

function parseLoopbackHost(host) {
  if (typeof host !== 'string' || !host.trim()) return false;
  const value = host.trim().toLowerCase();
  let name = value;
  let port = '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return false;
    name = value.slice(0, end + 1);
    port = value.slice(end + 1);
    if (port && !/^:\d{1,5}$/.test(port)) return false;
  } else {
    const colon = value.lastIndexOf(':');
    if (colon >= 0) {
      if (value.indexOf(':') !== colon) return false;
      name = value.slice(0, colon);
      port = value.slice(colon);
      if (!/^:\d{1,5}$/.test(port)) return false;
    }
  }
  if (port) {
    const parsed = Number(port.slice(1));
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return false;
  }
  return ['localhost', '127.0.0.1', '[::1]'].includes(name);
}

function csrfPolicy(req) {
  const host = headerValue(req?.headers, 'host');
  if (!parseLoopbackHost(host)) return { ok: false, status: 403, code: 'invalid_host' };
  const origin = headerValue(req?.headers, 'origin');
  if (origin) {
    let parsed;
    try { parsed = new URL(origin); } catch { return { ok: false, status: 403, code: 'invalid_origin' }; }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.host.toLowerCase() !== host.toLowerCase()) {
      return { ok: false, status: 403, code: 'invalid_origin' };
    }
  }
  const method = String(req?.method ?? '').toUpperCase();
  const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const site = headerValue(req?.headers, 'sec-fetch-site').toLowerCase();
  if (site && !['same-origin', 'none'].includes(site)) return { ok: false, status: 403, code: 'csrf_denied' };
  if (unsafe) {
    if (!origin) return { ok: false, status: 403, code: 'csrf_origin_required' };
    const contentType = headerValue(req?.headers, 'content-type').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') return { ok: false, status: 415, code: 'unsupported_media_type' };
  }
  return { ok: true };
}

function ownerSessionIdOf(admission) {
  const peer = admission?.peer;
  const principal = peer?.principal;
  if (!peer || peer.signal?.aborted === true || principal?.kind !== 'owner') return null;
  for (const candidate of [principal?.id, principal?.sessionId, principal?.userId, principal?.subject, peer.id, peer.sessionId, admission?.sessionId]) {
    if (typeof candidate === 'string' && OWNER_SESSION_RE.test(candidate)) return candidate;
  }
  if (principal && typeof principal === 'object') {
    const extra = Object.keys(principal).filter(key => key !== 'kind').sort();
    if (extra.length > 0) return `owner-${sha256(JSON.stringify(principal)).slice(0, 32)}`;
  }
  return null;
}

function sendJson(res, status, body) {
  if (res?.writableEnded === true) return;
  if (res?.headersSent === true) {
    try { res.destroy?.(); } catch { /* cleanup */ }
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendError(res, status, code, message, retryable = false, extra = {}) {
  sendJson(res, status, { error: { code, message, retryable, ...extra } });
}

function readBody(req, maxBytes) {
  if (req?.body !== undefined) {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body));
    return Promise.resolve(body.length > maxBytes ? { tooLarge: true } : { body });
  }
  if (typeof req?.[Symbol.asyncIterator] === 'function') {
    return (async () => {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > maxBytes) return { tooLarge: true };
        chunks.push(buffer);
      }
      return { body: Buffer.concat(chunks) };
    })();
  }
  return Promise.resolve({ body: Buffer.alloc(0) });
}

function parseJsonObject(body) {
  if (!body || body.length === 0) return { ok: false };
  try {
    const value = JSON.parse(body.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

export function createMigrationPlugin(config = {}) {
  let state = null;
  const plugin = {
    name: 'moss-team-migration',
    inject: ['webServer', 'connection', 'connection.authentication'],
    async apply(ctx) {
      const webServer = ctx?.webServer ?? ctx?.get?.('webServer');
      if (!webServer || typeof webServer.register !== 'function') throw new Error('webServer.register required');
      const connection = ctx?.connection ?? ctx?.get?.('connection');
      const allowedTeams = Array.isArray(config.allowedTeams) && config.allowedTeams.length > 0 ? new Set(config.allowedTeams) : null;
      const maxBodyBytes = Number.isInteger(config.maxBodyBytes) && config.maxBodyBytes > 0 ? config.maxBodyBytes : 16 * 1024;
      const warn = code => { try { config.onWarning?.(code); } catch { /* diagnostics only */ } };
      const dispose = [];
      const service = createMigrationService({
        ...config,
    sessionController: config.sessionController ?? (() => { try { return ctx?.get?.('sessionController') ?? ctx?.sessionController; } catch { return undefined; } })(),
        onWarning: code => warn(code),
      });

      const admitOwner = async req => {
        if (!connection || typeof connection.admit !== 'function') return null;
        try {
          const admission = await connection.admit({
            headers: req?.headers ?? {}, method: req?.method, url: req?.url, signal: req?.signal, socket: req?.socket,
          });
          return ownerSessionIdOf(admission);
        } catch {
          return null;
        }
      };

      const handle = kind => async (req, res) => {
        try {
          const ownerSessionId = await admitOwner(req);
          if (!ownerSessionId) {
            if (res?.writableEnded !== true) {
              res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
              res.end('forbidden');
            }
            return;
          }
          const csrf = csrfPolicy(req);
          if (!csrf.ok) { sendError(res, csrf.status, csrf.code, 'request rejected'); return; }
          const rawUrl = String(req?.url ?? '/');
          const rawPath = rawUrl.split('?')[0];
          if (/(^|\/)\.\.(\/|$)|%2e%2e|%2f|%5c/i.test(rawPath)) { sendError(res, 400, 'invalid_path', 'invalid path'); return; }
          let url;
          try { url = new URL(rawUrl, 'http://127.0.0.1'); } catch { sendError(res, 400, 'invalid_request', 'invalid request'); return; }
          const method = String(req?.method ?? '').toUpperCase();
          const expectedMethod = kind === 'status' ? 'GET' : 'POST';
          if (method !== expectedMethod) { sendError(res, 405, 'method_not_allowed', 'method not allowed'); return; }
          if (url.pathname !== MIGRATION_ROUTES[kind]) { sendError(res, 404, 'not_found', 'not found'); return; }
          const keys = [...url.searchParams.keys()];
          if (keys.length !== 1 || keys[0] !== 'teamId' || url.searchParams.getAll('teamId').length !== 1) { sendError(res, 400, 'invalid_query', 'invalid query'); return; }
          const teamId = url.searchParams.get('teamId') || '';
          if (!validMigrationTeamId(teamId)) { sendError(res, 400, 'invalid_team', 'invalid teamId'); return; }
          if (allowedTeams && !allowedTeams.has(teamId)) { sendError(res, 403, 'team_forbidden', 'team is not authorized'); return; }
          if (kind === 'status') {
            sendJson(res, 200, await service.getStatus(teamId, { ownerSessionId }));
            return;
          }
          const declared = Number(headerValue(req?.headers, 'content-length'));
          if (Number.isFinite(declared) && declared > maxBodyBytes) { sendError(res, 413, 'request_too_large', 'request body too large'); return; }
          let read;
          try { read = await readBody(req, maxBodyBytes); } catch { sendError(res, 400, 'invalid_request', 'invalid request'); return; }
          if (read.tooLarge) { sendError(res, 413, 'request_too_large', 'request body too large'); return; }
          const parsed = parseJsonObject(read.body);
          if (!parsed.ok) { sendError(res, 400, 'invalid_request', 'JSON object body required'); return; }
          const value = parsed.value;
          if (Object.keys(value).some(key => UNSAFE_BODY_KEYS.has(key.toLowerCase()))) { sendError(res, 400, 'invalid_request', 'identity override is not allowed'); return; }
          if (kind === 'prompt') {
            if (Object.keys(value).length === 0 || Object.keys(value).some(key => !['confirmed', 'commandId', 'resend'].includes(key))) { sendError(res, 400, 'invalid_request', 'invalid prompt request'); return; }
            const result = await service.sendPrompt(teamId, { confirmed: value.confirmed === true, commandId: value.commandId, resend: value.resend === true }, { ownerSessionId });
            sendJson(res, 200, result);
            return;
          }
          if (Object.keys(value).length === 0 || Object.keys(value).some(key => !['confirmed', 'commandId', 'confirmationToken'].includes(key))) { sendError(res, 400, 'invalid_request', 'invalid delete request'); return; }
          const result = await service.deleteLegacy(teamId, { confirmed: value.confirmed === true, commandId: value.commandId, confirmationToken: value.confirmationToken }, { ownerSessionId });
          sendJson(res, 200, result);
        } catch (error) {
          if (error instanceof MigrationServiceError) {
            sendError(res, error.status, error.code, error.message, error.retryable, error.details ?? {});
          } else {
            warn('migration_request_failed');
            sendError(res, 502, 'migration_failed', 'migration request failed', true);
          }
        }
      };

      for (const kind of ['status', 'prompt', 'delete']) {
        try {
          const off = webServer.register({
            kind: 'exact', path: MIGRATION_ROUTES[kind], auth: 'anonymous', handler: handle(kind),
          });
          if (typeof off === 'function') dispose.push(off);
        } catch {
          warn('migration_register_failed');
        }
      }
      const teardown = () => { for (const off of dispose.splice(0)) { try { if (typeof off === 'function') off(); } catch { /* cleanup */ } } };
      if (typeof ctx?.effect === 'function') { try { ctx.effect(() => teardown, 'moss-team:migration'); } catch { /* optional */ } }
      state = { routes: dispose.length, dispose: teardown };
    },
    get state() { return state; },
  };
  return plugin;
}
