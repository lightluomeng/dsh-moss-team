import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { sessionIdOfAgent } from './tool-registry.js';

export const HOST_ACTION_TOOLS = Object.freeze(['dmt_agent_archive', 'dmt_session_reset', 'dmt_export']);

const ACTION_ALLOWED = Object.freeze({
  dmt_export: new Set(['to', 'commandId', 'extensions']),
  dmt_agent_archive: new Set(['sessionId', 'note', 'defer', 'action', 'source', 'reasonCode', 'commandId', 'extensions']),
  dmt_session_reset: new Set(['target', 'confirm', 'dryRun', 'keepSessions', 'commandId', 'extensions']),
});

function ok(data) { return { ok: true, data }; }
function fail(code, message, { retryable = false, source = 'host' } = {}) { return { ok: false, data: null, error: { code, message, retryable, source } }; }
function abortedFailure() { return fail('cancelled', '宿主动作已取消，未执行', { retryable: false, source: 'host' }); }
function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function ctxService(ctx, name) {
  try { const value = typeof ctx?.get === 'function' ? ctx.get(name) : undefined; if (value) return value; } catch { /* direct property may still be provided by a test context */ }
  try { return ctx?.[name]; } catch { return undefined; }
}
function sleepSignal(ms) {
  if (typeof AbortSignal?.timeout === 'function') return AbortSignal.timeout(Math.max(1, ms));
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('timeout')), Math.max(1, ms)).unref?.();
  return controller.signal;
}
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}
function hashText(text) { return crypto.createHash('sha256').update(text).digest('hex'); }
function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function resolveCommandId(args, exec) {
  if (Object.prototype.hasOwnProperty.call(args, 'commandId')) {
    if (typeof args.commandId !== 'string' || !args.commandId.trim()) throw Object.assign(new Error('commandId must be a non-empty string'), { code: 'invalid_params' });
    return args.commandId;
  }
  const callId = exec?.callId ?? exec?.id;
  if (callId) return `dsh:${callId}`;
  return `host-${crypto.randomUUID()}`;
}
function validateExtensions(args) {
  if (!Object.prototype.hasOwnProperty.call(args, 'extensions')) return;
  if (!isObject(args.extensions)) throw Object.assign(new Error('extensions must be an object'), { code: 'invalid_params' });
  for (const key of Object.keys(args.extensions)) if (!key.startsWith('x-')) throw Object.assign(new Error('extensions only allow x-* namespaces'), { code: 'invalid_params' });
}
function validateCommon(toolName, args) {
  if (!isObject(args)) throw Object.assign(new Error('arguments must be an object'), { code: 'invalid_params' });
  const allowed = ACTION_ALLOWED[toolName];
  for (const key of Object.keys(args)) if (!allowed.has(key)) throw Object.assign(new Error(`unknown field: ${key}`), { code: 'invalid_params' });
  validateExtensions(args);
}
function validateExportName(name) {
  const bad = (message) => Object.assign(new Error(message), { code: 'invalid_export_path', source: 'validation', retryable: false });
  if (typeof name !== 'string' || !name || name.length > 160) throw bad('to must be a safe filename');
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,158}[A-Za-z0-9])?$/.test(name)) throw bad('to must be a safe ASCII basename');
  if (/[\/\\:\u0000-\u001f\u007f]/.test(name) || name.includes('..') || name !== path.basename(name) || path.isAbsolute(name)) throw bad('to must be a safe basename without separators, ADS, control characters, or dot segments');
  const base = name.split('.')[0];
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) throw bad('to must not be a reserved Windows device name');
  return name;
}
function escapeMarkdown(value) { return String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[<>]/g, '').trim(); }
function serviceErrorFrom(error) {
  if (error?.s0?.error) return error.s0.error;
  if (error?.body?.error) return error.body.error;
  if (error?.code && typeof error.code === 'string') return { code: error.code, message: error.message || 'host action failed', retryable: Boolean(error.retryable), source: error.source || 'host' };
  return { code: 'host_action_failed', message: error?.message || 'host action failed', retryable: false, source: 'host' };
}
function pathFailure(code, message, retryable = false) { return Object.assign(new Error(message), { code, source: 'host', retryable }); }
function samePath(left, right) { return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right; }
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}
function isLinkLike(stat) { return Boolean(stat && typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()); }
const realpathNative = typeof fs.realpath?.native === 'function' ? promisify(fs.realpath.native) : fsp.realpath;
const DEFAULT_IO = {
  lstat: (...args) => fsp.lstat(...args),
  realpath: (...args) => realpathNative(...args),
  mkdir: (...args) => fsp.mkdir(...args),
  open: (...args) => fsp.open(...args),
  rename: (...args) => fsp.rename(...args),
  unlink: (...args) => fsp.unlink(...args),
  stat: (...args) => fsp.stat(...args),
  readFile: (...args) => fsp.readFile(...args),
};

export function createHostActionBridge(ctx, options = {}) {
  const config = options.config ?? {};
  const now = options.now ?? (() => Date.now());
  const resolveBinding = options.resolveBinding;
  const client = options.client;
  const sessionTokens = options.sessionTokens;
  const transportTimeoutMs = options.timeoutMs ?? config.timeoutMs ?? 5000;
  let tail = Promise.resolve();
  const ledgers = new Map();
  const io = { ...DEFAULT_IO, ...(options.fs ?? {}) };
  const defaultLedger = !(typeof options.ledgerFile === 'string' && options.ledgerFile) && !(typeof config.ledgerFile === 'string' && config.ledgerFile);

  async function lstatMaybe(target) {
    try { return await io.lstat(target); }
    catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  }

  async function resolveSafeWorkspaceRoot(root) {
    let stat;
    try { stat = await lstatMaybe(root); } catch { throw pathFailure('workspace_unavailable', 'workspace 根目录不可用'); }
    if (!stat || isLinkLike(stat) || !stat.isDirectory()) throw pathFailure('workspace_unavailable', 'workspace 根目录不可用或不是安全真实目录');
    let real;
    try { real = await io.realpath(root); } catch { throw pathFailure('workspace_unavailable', 'workspace 根目录规范路径不可用'); }
    let realStat;
    try { realStat = await lstatMaybe(real); } catch { throw pathFailure('workspace_unavailable', 'workspace 根目录不可用'); }
    if (!realStat || isLinkLike(realStat) || !realStat.isDirectory()) throw pathFailure('workspace_unavailable', 'workspace 根目录不可用或不是安全真实目录');
    let canon;
    try { canon = await io.realpath(real); } catch { throw pathFailure('workspace_unavailable', 'workspace 根目录规范路径不可用'); }
    if (!samePath(canon, real)) throw pathFailure('workspace_unavailable', 'workspace 规范路径不稳定');
    return real;
  }

  async function ensureSafeDirectory(parentReal, name, create) {
    const candidate = path.join(parentReal, name);
    let stat = await lstatMaybe(candidate);
    if (!stat && create) {
      try { await io.mkdir(candidate, { mode: 0o700 }); }
      catch (error) { if (error?.code !== 'EEXIST') throw pathFailure('invalid_export_path', '无法创建安全目录'); }
      stat = await lstatMaybe(candidate);
    }
    if (!stat) return null;
    if (isLinkLike(stat) || !stat.isDirectory()) throw pathFailure('invalid_export_path', '目录不是安全真实目录');
    let real;
    try { real = await io.realpath(candidate); } catch { throw pathFailure('invalid_export_path', '目录规范路径不可用'); }
    let parentCanon;
    try { parentCanon = await io.realpath(parentReal); } catch { throw pathFailure('invalid_export_path', '父目录规范路径不可用'); }
    if (!samePath(parentCanon, parentReal) || !samePath(path.dirname(real), parentReal) || !isInside(parentReal, real) || !samePath(path.basename(real), name))
      throw pathFailure('invalid_export_path', '目录解析越界或重定向');
    return real;
  }

  async function resolveExportDirectory(workspaceRoot) {
    const workspaceReal = await resolveSafeWorkspaceRoot(workspaceRoot);
    const teamDir = await ensureSafeDirectory(workspaceReal, '.moss-team', true);
    if (!teamDir) throw pathFailure('invalid_export_path', '导出目录不可用');
    const exportsDir = await ensureSafeDirectory(teamDir, 'exports', true);
    if (!exportsDir) throw pathFailure('invalid_export_path', '导出目录不可用');
    return { workspaceReal, teamDir, exportsDir };
  }

  async function resolveLedgerFile(workspaceRoot, file, create) {
    if (!file) return null;
    if (!defaultLedger) {
      if (create) await fsp.mkdir(path.dirname(file), { recursive: true });
      return file;
    }
    const workspaceReal = await resolveSafeWorkspaceRoot(workspaceRoot);
    const teamDir = await ensureSafeDirectory(workspaceReal, '.moss-team', create);
    if (!teamDir) return null;
    const candidate = path.join(teamDir, 'host-actions.jsonl');
    const stat = await lstatMaybe(candidate);
    if (!stat) return create ? candidate : null;
    if (isLinkLike(stat) || !stat.isFile()) throw pathFailure('invalid_export_path', '宿主动作账本不是安全常规文件');
    let real;
    try { real = await io.realpath(candidate); } catch { throw pathFailure('invalid_export_path', '宿主动作账本规范路径不可用'); }
    if (!samePath(path.dirname(real), teamDir) || !isInside(teamDir, real)) throw pathFailure('invalid_export_path', '宿主动作账本真实路径越界');
    return real;
  }

  async function verifyTargetSafe(exportDir, target) {
    if (!samePath(path.dirname(target), exportDir) || !isInside(exportDir, target)) throw pathFailure('invalid_export_path', '导出路径越界');
    const stat = await lstatMaybe(target);
    if (!stat) return;
    if (isLinkLike(stat) || !stat.isFile()) throw pathFailure('invalid_export_path', '导出目标不是安全常规文件');
    if (typeof stat.nlink === 'number' && stat.nlink > 1) throw pathFailure('invalid_export_path', '导出目标存在硬链接');
    let real;
    try { real = await io.realpath(target); } catch { throw pathFailure('invalid_export_path', '导出目标规范路径不可用'); }
    if (!samePath(path.dirname(real), exportDir) || !isInside(exportDir, real)) throw pathFailure('invalid_export_path', '导出目标真实路径越界');
  }

  async function verifyTempSafe(exportDir, temp) {
    const stat = await lstatMaybe(temp);
    if (!stat || isLinkLike(stat) || !stat.isFile()) throw pathFailure('invalid_export_path', '临时导出文件不是安全常规文件');
    let real;
    try { real = await io.realpath(temp); } catch { throw pathFailure('invalid_export_path', '临时导出文件规范路径不可用'); }
    if (!samePath(path.dirname(real), exportDir) || !isInside(exportDir, real)) throw pathFailure('invalid_export_path', '临时导出文件真实路径越界');
  }

  async function resolveIntentDirectory(workspaceRoot, create) {
    const workspaceReal = await resolveSafeWorkspaceRoot(workspaceRoot);
    const teamDir = await ensureSafeDirectory(workspaceReal, '.moss-team', create);
    if (!teamDir) return null;
    return ensureSafeDirectory(teamDir, 'host-actions-intents', create);
  }

  function intentChecksum(intent) {
    const { checksum: _ignored, ...base } = intent;
    return hashText(canonical(base));
  }

  async function syncDirectoryBestEffort(directory) {
    if (process.platform === 'win32') return false;
    let handle = null;
    try { handle = await fsp.open(directory, 'r'); if (typeof handle.sync === 'function') await handle.sync(); await handle.close(); handle = null; return true; }
    catch { try { if (handle) await handle.close(); } catch { /* ignore */ } return false; }
  }

  async function writeExportIntent(workspaceRoot, key, intent) {
    const directory = await resolveIntentDirectory(workspaceRoot, true);
    if (!directory) throw pathFailure('host_action_intent_failed', '无法创建宿主动作意图目录');
    const file = path.join(directory, hashText(key) + '.json');
    if (await lstatMaybe(file)) throw pathFailure('host_action_intent_failed', '同 key 意图已存在，拒绝覆盖');
    const record = { ...intent, checksum: intentChecksum(intent) };
    const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    let handle = null;
    let created = false;
    try {
      handle = await io.open(temp, flags, 0o600);
      created = true;
      await handle.writeFile(JSON.stringify(record), 'utf8');
      if (typeof handle.sync === 'function') await handle.sync();
      await handle.close();
      handle = null;
      await io.rename(temp, file);
      await syncDirectoryBestEffort(directory);
      created = false;
    } catch (error) {
      try { if (handle) await handle.close(); } catch { /* ignore */ }
      if (created) { try { await io.unlink(temp); } catch { /* ignore */ } }
      throw pathFailure('host_action_intent_failed', '宿主动作意图持久化失败，操作未提交');
    }
  }

  async function readExportIntent(workspaceRoot, key) {
    const directory = await resolveIntentDirectory(workspaceRoot, false);
    if (!directory) return null;
    const file = path.join(directory, hashText(key) + '.json');
    const stat = await lstatMaybe(file);
    if (!stat) return null;
    if (isLinkLike(stat) || !stat.isFile() || stat.size > 1024 * 1024) throw pathFailure('host_action_intent_invalid', '宿主动作意图损坏或非法');
    let intent;
    try { intent = JSON.parse(await io.readFile(file, 'utf8')); }
    catch { throw pathFailure('host_action_intent_invalid', '宿主动作意图无法解析'); }
    if (!isObject(intent) || intent.version !== 1 || intent.kind !== 'export-intent' || typeof intent.key !== 'string' || intent.key !== key ||
        typeof intent.commandId !== 'string' || intent.toolName !== 'dmt_export' || typeof intent.teamId !== 'string' || typeof intent.callerSessionId !== 'string' ||
        typeof intent.payloadHash !== 'string' || typeof intent.filename !== 'string' || typeof intent.tempName !== 'string' ||
        typeof intent.relativePath !== 'string' || typeof intent.sha256 !== 'string' || !Number.isInteger(intent.bytes) || !Number.isInteger(intent.count) ||
        !isObject(intent.summary) || intent.checksum !== intentChecksum(intent)) throw pathFailure('host_action_intent_invalid', '宿主动作意图校验失败');
    return { file, intent };
  }

  async function removeIntentFile(file) {
    if (!file) return;
    try { await io.unlink(file); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }

  function exportAuditEntry(intent, atMs) {
    return {
      kind: 'audit', atMs, key: intent.key, toolName: 'dmt_export', teamId: intent.teamId, callerSessionId: intent.callerSessionId,
      commandId: intent.commandId, outcome: 'ok', path: intent.relativePath, bytes: intent.bytes, sha256: intent.sha256, count: intent.count,
    };
  }

  async function finishExportReceipt({ workspaceRoot, key, ledgerFile, ledger, intent, priorEntry = null }) {
    if (priorEntry) {
      if (!ledger.audits.has(key)) {
        const auditEntry = exportAuditEntry(intent, now());
        await appendLedger(ledgerFile, [auditEntry], workspaceRoot);
        ledger.audits.set(key, auditEntry);
      }
      await removeIntentFile(intent.file);
      return { state: 'replayed', result: clone(priorEntry.result) };
    }
    const result = {
      ok: true,
      data: { path: intent.relativePath, format: 'md', count: intent.count, bytes: intent.bytes, sha256: intent.sha256, summary: intent.summary },
    };
    const resultEntry = {
      kind: 'result', atMs: now(), key, commandId: intent.commandId, toolName: 'dmt_export', teamId: intent.teamId,
      payloadHash: intent.payloadHash, result,
    };
    const auditEntry = exportAuditEntry(intent, now());
    try {
      await appendLedger(ledgerFile, [resultEntry, auditEntry], workspaceRoot);
    } catch {
      return { state: 'receipt_failed', result };
    }
    ledger.results.set(key, resultEntry);
    ledger.audits.set(key, auditEntry);
    await removeIntentFile(intent.file);
    return { state: 'committed', result };
  }

  async function reconcileExportIntent({ workspaceRoot, key, payloadHash, existingPrior = null, ledgerFile, ledger }) {
    const loaded = await readExportIntent(workspaceRoot, key);
    if (!loaded) return existingPrior ? { state: 'replayed', result: clone(existingPrior.result) } : { state: 'none' };
    const intent = { ...loaded.intent, file: loaded.file };
    if (intent.payloadHash !== payloadHash || (existingPrior && existingPrior.payloadHash !== payloadHash))
      return { state: 'failed', failure: fail('idempotency_conflict', '同一 commandId 被用于不同宿主动作参数', { retryable: false, source: 'conflict' }) };
    const filename = validateExportName(intent.filename);
    const tempName = intent.tempName;
    if (!tempName || path.basename(tempName) !== tempName || tempName.includes('..') || /[\/\\:\u0000-\u001f\u007f]/.test(tempName))
      return { state: 'failed', failure: fail('host_action_intent_invalid', '宿主动作临时文件标识非法', { retryable: false, source: 'host' }) };
    const { exportsDir } = await resolveExportDirectory(workspaceRoot);
    const target = path.join(exportsDir, filename);
    if (!samePath(path.dirname(target), exportsDir) || !isInside(exportsDir, target)) return { state: 'failed', failure: fail('invalid_export_path', '导出意图路径越界', { retryable: false, source: 'host' }) };
    const temp = path.join(exportsDir, tempName);
    if (!samePath(path.dirname(temp), exportsDir) || !isInside(exportsDir, temp)) return { state: 'failed', failure: fail('invalid_export_path', '导出临时路径越界', { retryable: false, source: 'host' }) };
    const targetStat = await lstatMaybe(target);
    if (targetStat) {
      if (isLinkLike(targetStat) || !targetStat.isFile()) return { state: 'failed', failure: fail('host_action_recovery_conflict', '导出目标不是安全常规文件，拒绝覆盖', { retryable: false, source: 'conflict' }) };
      try { await verifyTargetSafe(exportsDir, target); } catch { return { state: 'failed', failure: fail('host_action_recovery_conflict', '导出目标路径异常，拒绝覆盖', { retryable: false, source: 'conflict' }) }; }
      let targetHash;
      try { targetHash = hashText(await io.readFile(target)); }
      catch { return { state: 'failed', failure: fail('host_action_recovery_conflict', '导出目标无法读取以校验意图', { retryable: true, source: 'host' }) }; }
      if (targetHash !== intent.sha256) return { state: 'failed', failure: fail('host_action_recovery_conflict', '导出目标哈希与意图不一致，拒绝覆盖', { retryable: false, source: 'conflict' }) };
      const tempStat = await lstatMaybe(temp);
      if (tempStat) { try { await verifyTempSafe(exportsDir, temp); await io.unlink(temp); } catch { /* best effort temp cleanup after commit */ } }
      let receipt;
      try { receipt = await finishExportReceipt({ workspaceRoot, key, ledgerFile, ledger, intent, priorEntry: existingPrior ?? ledger.results.get(key) ?? null }); }
      catch { receipt = { state: 'receipt_failed', result: null }; }
      return receipt;
    }
    if (existingPrior) return { state: 'failed', failure: fail('host_action_recovery_conflict', '回执存在但导出目标缺失，拒绝重放', { retryable: false, source: 'conflict' }) };
    const tempStat = await lstatMaybe(temp);
    if (tempStat) { try { await verifyTempSafe(exportsDir, temp); await io.unlink(temp); } catch { /* retry will create a fresh temp or fail explicitly */ } }
    await removeIntentFile(loaded.file);
    return { state: 'retry' };
  }

  async function writeArchiveIntent(workspaceRoot, key, intent) {
    const directory = await resolveIntentDirectory(workspaceRoot, true);
    if (!directory) throw pathFailure('host_action_intent_failed', '无法创建宿主动作意图目录');
    const file = path.join(directory, hashText(key) + '.json');
    if (await lstatMaybe(file)) throw pathFailure('host_action_intent_failed', '同 key 意图已存在，拒绝覆盖');
    const record = { ...intent, checksum: intentChecksum(intent) };
    const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    let handle = null;
    let created = false;
    try {
      handle = await io.open(temp, flags, 0o600);
      created = true;
      await handle.writeFile(JSON.stringify(record), 'utf8');
      if (typeof handle.sync === 'function') await handle.sync();
      await handle.close();
      handle = null;
      await io.rename(temp, file);
      await syncDirectoryBestEffort(directory);
      created = false;
    } catch (error) {
      try { if (handle) await handle.close(); } catch { /* ignore */ }
      if (created) { try { await io.unlink(temp); } catch { /* ignore */ } }
      throw pathFailure('host_action_intent_failed', '宿主动作意图持久化失败，操作未提交');
    }
  }

  async function readArchiveIntent(workspaceRoot, key) {
    const directory = await resolveIntentDirectory(workspaceRoot, false);
    if (!directory) return null;
    const file = path.join(directory, hashText(key) + '.json');
    const stat = await lstatMaybe(file);
    if (!stat) return null;
    if (isLinkLike(stat) || !stat.isFile() || stat.size > 1024 * 1024) throw pathFailure('host_action_intent_invalid', '宿主动作意图损坏或非法');
    let intent;
    try { intent = JSON.parse(await io.readFile(file, 'utf8')); }
    catch { throw pathFailure('host_action_intent_invalid', '宿主动作意图无法解析'); }
    if (!isObject(intent) || intent.version !== 1 || intent.kind !== 'archive-intent' || typeof intent.key !== 'string' || intent.key !== key ||
        typeof intent.commandId !== 'string' || intent.toolName !== 'dmt_agent_archive' || typeof intent.teamId !== 'string' || typeof intent.callerSessionId !== 'string' ||
        typeof intent.payloadHash !== 'string' || typeof intent.targetSessionId !== 'string' || !isObject(intent.resultData) ||
        intent.resultData.sessionId !== intent.targetSessionId || intent.checksum !== intentChecksum(intent)) throw pathFailure('host_action_intent_invalid', '宿主动作意图校验失败');
    return { file, intent: { ...intent, file } };
  }

  function archiveAuditEntry(intent, atMs) {
    return { kind: 'audit', atMs, key: intent.key, toolName: 'dmt_agent_archive', teamId: intent.teamId, callerSessionId: intent.callerSessionId, commandId: intent.commandId, outcome: 'ok', targetSessionId: intent.targetSessionId };
  }

  async function reconcileArchiveIntent({ workspaceRoot, key, payloadHash, existingPrior = null, ledgerFile, ledger }) {
    const loaded = await readArchiveIntent(workspaceRoot, key);
    if (!loaded) return existingPrior ? { state: 'replayed', result: clone(existingPrior.result) } : { state: 'none' };
    const { intent } = loaded;
    if (intent.payloadHash !== payloadHash || (existingPrior && existingPrior.payloadHash !== payloadHash))
      return { state: 'failed', failure: fail('idempotency_conflict', '同一 commandId 被用于不同宿主动作参数', { retryable: false, source: 'conflict' }) };
    const registry = ctxService(ctx, 'workspaceRegistry');
    if (!registry || !Array.isArray(registry.archivedSessionIds)) return { state: 'failed', failure: fail('host_capability_unavailable', 'DSH workspaceRegistry 不可用，无法确认宿主动作意图', { retryable: true, source: 'host' }) };
    const archived = registry.archivedSessionIds.includes(intent.targetSessionId);
    if (!archived) {
      if (existingPrior) return { state: 'failed', failure: fail('host_action_recovery_conflict', '回执存在但目标会话未归档，拒绝重放', { retryable: false, source: 'conflict' }) };
      await removeIntentFile(intent.file);
      return { state: 'retry' };
    }
    if (existingPrior || ledger.results.has(key)) {
      const priorEntry = existingPrior ?? ledger.results.get(key);
      if (!ledger.audits.has(key)) {
        const auditEntry = archiveAuditEntry(intent, now());
        try { await appendLedger(ledgerFile, [auditEntry], workspaceRoot); }
        catch { return { state: 'receipt_failed', result: clone(priorEntry.result) }; }
        ledger.audits.set(key, auditEntry);
      }
      await removeIntentFile(intent.file);
      return { state: 'replayed', result: clone(priorEntry.result) };
    }
    const result = { ok: true, data: clone(intent.resultData) };
    const resultEntry = { kind: 'result', atMs: now(), key, commandId: intent.commandId, toolName: 'dmt_agent_archive', teamId: intent.teamId, payloadHash: intent.payloadHash, result };
    const auditEntry = archiveAuditEntry(intent, now());
    try { await appendLedger(ledgerFile, [resultEntry, auditEntry], workspaceRoot); }
    catch { return { state: 'receipt_failed', result }; }
    ledger.results.set(key, resultEntry);
    ledger.audits.set(key, auditEntry);
    await removeIntentFile(intent.file);
    return { state: 'committed', result };
  }

  async function writeResetIntent(workspaceRoot, key, intent) {
    const directory = await resolveIntentDirectory(workspaceRoot, true);
    if (!directory) throw pathFailure('host_action_intent_failed', '无法创建宿主动作意图目录');
    const file = path.join(directory, hashText(key) + '.json');
    const record = { ...intent, checksum: intentChecksum(intent) };
    const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    let handle = null;
    let created = false;
    try {
      handle = await io.open(temp, flags, 0o600);
      created = true;
      await handle.writeFile(JSON.stringify(record), 'utf8');
      if (typeof handle.sync === 'function') await handle.sync();
      await handle.close();
      handle = null;
      await io.rename(temp, file);
      await syncDirectoryBestEffort(directory);
      created = false;
    } catch (error) {
      try { if (handle) await handle.close(); } catch { /* ignore */ }
      if (created) { try { await io.unlink(temp); } catch { /* ignore */ } }
      throw pathFailure('host_action_intent_failed', '宿主动作意图持久化失败，操作未提交');
    }
  }

  async function readResetIntent(workspaceRoot, key) {
    const directory = await resolveIntentDirectory(workspaceRoot, false);
    if (!directory) return null;
    const file = path.join(directory, hashText(key) + '.json');
    const stat = await lstatMaybe(file);
    if (!stat) return null;
    if (isLinkLike(stat) || !stat.isFile() || stat.size > 1024 * 1024) throw pathFailure('host_action_intent_invalid', '宿主动作意图损坏或非法');
    let intent;
    try { intent = JSON.parse(await io.readFile(file, 'utf8')); }
    catch { throw pathFailure('host_action_intent_invalid', '宿主动作意图无法解析'); }
    if (!isObject(intent) || intent.version !== 1 || intent.kind !== 'reset-intent' || typeof intent.key !== 'string' || intent.key !== key ||
        intent.toolName !== 'dmt_session_reset' || typeof intent.commandId !== 'string' || typeof intent.teamId !== 'string' || typeof intent.callerSessionId !== 'string' ||
        typeof intent.payloadHash !== 'string' || typeof intent.oldSessionId !== 'string' || !['planned', 'created', 'executed'].includes(intent.stage) ||
        intent.checksum !== intentChecksum(intent)) throw pathFailure('host_action_intent_invalid', '宿主动作意图校验失败');
    return { file, intent: { ...intent, file } };
  }

  async function reconcileResetIntent({ workspaceRoot, key, payloadHash, existingPrior = null, ledgerFile, ledger }) {
    const loaded = await readResetIntent(workspaceRoot, key);
    if (!loaded) return existingPrior ? { state: 'replayed', result: clone(existingPrior.result) } : { state: 'none' };
    const intent = loaded.intent;
    if (intent.payloadHash !== payloadHash || (existingPrior && existingPrior.payloadHash !== payloadHash))
      return { state: 'failed', failure: fail('idempotency_conflict', '同一 commandId 被用于不同宿主动作参数', { retryable: false, source: 'conflict' }) };
    if (intent.stage === 'planned') return { state: 'failed', failure: fail('host_action_manual_reconcile_required', '会话重置意图停留在创建前阶段，无法确认新会话是否已创建；请人工核对，不自动重放 create', { retryable: false, source: 'host' }) };
    if (intent.stage === 'created') {
      if (existingPrior) return { state: 'failed', failure: fail('host_action_recovery_conflict', '回执存在但重置意图尚未完成，拒绝重放', { retryable: false, source: 'conflict' }) };
      return { state: 'resume', intent };
    }
    const result = { ok: true, data: clone(intent.resultData) };
    const resultEntry = { kind: 'result', atMs: now(), key, commandId: intent.commandId, toolName: 'dmt_session_reset', teamId: intent.teamId, payloadHash: intent.payloadHash, result };
    const priorEntry = existingPrior ?? ledger.results.get(key) ?? null;
    if (priorEntry) {
      if (!ledger.audits.has(key)) {
        const auditEntry = { kind: 'audit', atMs: now(), key, toolName: 'dmt_session_reset', teamId: intent.teamId, callerSessionId: intent.callerSessionId, commandId: intent.commandId, outcome: 'ok', targetSessionId: intent.oldSessionId, newSessionId: intent.newSessionId };
        try { await appendLedger(ledgerFile, [auditEntry], workspaceRoot); } catch { return { state: 'receipt_failed', result: clone(priorEntry.result) }; }
        ledger.audits.set(key, auditEntry);
      }
      await removeIntentFile(intent.file);
      return { state: 'replayed', result: clone(priorEntry.result) };
    }
    const auditEntry = { kind: 'audit', atMs: now(), key, toolName: 'dmt_session_reset', teamId: intent.teamId, callerSessionId: intent.callerSessionId, commandId: intent.commandId, outcome: 'ok', targetSessionId: intent.oldSessionId, newSessionId: intent.newSessionId };
    try { await appendLedger(ledgerFile, [resultEntry, auditEntry], workspaceRoot); } catch { return { state: 'receipt_failed', result }; }
    ledger.results.set(key, resultEntry);
    ledger.audits.set(key, auditEntry);
    await removeIntentFile(intent.file);
    return { state: 'committed', result };
  }

  async function acquireActionLock(workspaceRoot) {
    if (!workspaceRoot) return { file: null, token: null };
    let handle = null;
    try {
      const workspaceReal = await resolveSafeWorkspaceRoot(workspaceRoot);
      const teamDir = await ensureSafeDirectory(workspaceReal, '.moss-team', true);
      if (!teamDir) return null;
      const file = path.join(teamDir, 'host-actions.lock');
      const token = crypto.randomBytes(12).toString('hex');
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
      handle = await io.open(file, flags, 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, atMs: now() }), 'utf8');
      if (typeof handle.sync === 'function') await handle.sync();
      await handle.close();
      handle = null;
      return { file, token };
    } catch (error) {
      try { if (handle) await handle.close(); } catch { /* ignore */ }
      if (error?.code === 'invalid_export_path' || error?.code === 'workspace_unavailable') throw error;
      if (error?.code === 'EEXIST') return null;
      return null;
    }
  }

  async function releaseActionLock(lock) {
    if (!lock?.file) return;
    try {
      const content = JSON.parse(await io.readFile(lock.file, 'utf8'));
      if (content?.token === lock.token) await io.unlink(lock.file);
    } catch { /* lock is best-effort released; stale lock must be reconciled manually */ }
  }

  function workspaceRootFor(binding, exec) {
    const trusted = options.workspaceRootFor ?? config.workspaceRootFor;
    let root = null;
    if (typeof trusted === 'function') root = trusted(binding.teamId, binding, exec);
    else if (typeof trusted === 'string' && trusted) root = trusted;
    else if (config.workspaceRoots && typeof config.workspaceRoots[binding.teamId] === 'string') root = config.workspaceRoots[binding.teamId];
    else if (typeof config.workspaceRoot === 'string' && config.workspaceRoot) root = config.workspaceRoot;
    else if (typeof binding.workspaceRoot === 'string' && binding.workspaceRoot) root = binding.workspaceRoot;
    return typeof root === 'string' && root.trim() ? path.resolve(root) : null;
  }

  function ledgerPathFor(workspaceRoot) {
    if (typeof options.ledgerFile === 'string' && options.ledgerFile) return path.resolve(options.ledgerFile);
    if (typeof config.ledgerFile === 'string' && config.ledgerFile) return path.resolve(config.ledgerFile);
    return workspaceRoot ? path.join(workspaceRoot, '.moss-team', 'host-actions.jsonl') : null;
  }

  async function loadLedger(file, workspaceRoot) {
    if (!file) return { results: new Map(), audits: new Map() };
    if (ledgers.has(file)) return ledgers.get(file);
    const ledger = { results: new Map(), audits: new Map() };
    ledgers.set(file, ledger);
    let safeFile;
    try { safeFile = await resolveLedgerFile(workspaceRoot, file, false); }
    catch { return ledger; }
    if (!safeFile) return ledger;
    try {
      const text = await fsp.readFile(safeFile, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line);
          if (item?.kind === 'result' && typeof item.key === 'string' && item.result?.ok === true) ledger.results.set(item.key, item);
          else if (item?.kind === 'audit' && typeof item.key === 'string') ledger.audits.set(item.key, item);
        } catch { /* ignore a torn trailing line; new actions still append */ }
      }
      const keys = [...ledger.results.keys()];
      while (keys.length > 512) { const old = keys.shift(); ledger.results.delete(old); }
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
    return ledger;
  }

  async function appendLedger(file, entries, workspaceRoot) {
    if (!file) return;
    let safeFile;
    try { safeFile = await resolveLedgerFile(workspaceRoot, file, true); }
    catch { return; }
    if (!safeFile) return;
    const existing = await lstatMaybe(safeFile);
    if (existing && (isLinkLike(existing) || !existing.isFile())) throw pathFailure('invalid_export_path', '宿主动作账本不是安全常规文件');
    try {
      const stat = await io.stat(safeFile);
      if (stat.size > 2 * 1024 * 1024) {
        const rotated = `${safeFile}.1`;
        const rotatedStat = await lstatMaybe(rotated);
        if (rotatedStat && (isLinkLike(rotatedStat) || !rotatedStat.isFile())) return;
        try { await io.rename(safeFile, rotated); } catch { /* rotation is best-effort */ }
        const ledger = ledgers.get(file);
        if (ledger) { for (const key of [...ledger.results.keys()]) ledger.results.delete(key); for (const key of [...ledger.audits.keys()]) ledger.audits.delete(key); }
      }
    } catch { /* first write */ }
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
    const handle = await io.open(safeFile, flags, 0o600);
    try {
      await handle.writeFile(entries.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8');
      if (typeof handle.sync === 'function') await handle.sync();
    }
    finally { await handle.close(); }
  }

  async function audit(entries, file, auditEntry, workspaceRoot) {
    const entry = { kind: 'audit', atMs: now(), ...auditEntry };
    try { await appendLedger(file, [entry], workspaceRoot); } catch { /* host action result remains explicit; audit failure does not fabricate success */ }
  }

  async function resolveCaller(toolName, args, exec) {
    const sessionId = sessionIdOfAgent(exec?.agent);
    if (!sessionId || typeof resolveBinding !== 'function') return { error: fail('authority_unknown', '宿主动作缺少可信会话身份', { retryable: false, source: 'authority' }) };
    let binding;
    try { binding = await resolveBinding(sessionId, exec); }
    catch (error) { return { error: fail('authority_unknown', '无法确认受管团队绑定', { retryable: false, source: 'authority' }) }; }
    if (!binding || binding.managed !== true) return { error: fail('authority_unknown', '宿主动作缺少受管团队绑定', { retryable: false, source: 'authority' }) };
    if (binding.role !== 'leader') return { error: fail('forbidden', '只有受管团队 leader 可执行该宿主动作', { retryable: false, source: 'authority' }) };
    if (typeof binding.teamId !== 'string' || !binding.teamId) return { error: fail('authority_unknown', '受管团队绑定不完整', { retryable: false, source: 'authority' }) };
    return { sessionId, binding };
  }

  async function serviceToolData(sessionId, teamId, sessionToken, toolName, args, commandId) {
    if (!client || typeof client.callTool !== 'function') throw Object.assign(new Error('service client unavailable'), { code: 'authority_unavailable', retryable: true });
    if (!sessionToken) throw Object.assign(new Error('service session token unavailable; bootstrap required'), { code: 'authority_unknown', retryable: false });
    const response = await client.callTool({ sessionId, teamId, toolName, arguments: args, sessionToken, commandId, timeoutMs: transportTimeoutMs, signal: sleepSignal(transportTimeoutMs) });
    if (response?.ok === false) throw Object.assign(new Error(response.error?.message || 'service tool failed'), { code: response.error?.code || 'service_tool_failed', retryable: Boolean(response.error?.retryable), s0: response });
    if (response?.result?.ok === true) return response.result.data;
    if (response?.result?.ok === false) throw Object.assign(new Error(response.result.error?.message || 'service tool failed'), { code: response.result.error?.code || 'service_tool_failed', retryable: Boolean(response.result.error?.retryable), s0: { ok: false, error: response.result.error } });
    if (response?.ok === true && response.data && typeof response.data === 'object') return response.data;
    throw Object.assign(new Error('service tool returned an invalid response'), { code: 'authority_unknown', retryable: true });
  }

  async function exportMarkdown(args, caller, exec, commandId, beforeCommit = undefined) {
    const writtenAtMs = now();
    const writtenAt = new Date(writtenAtMs).toISOString();
    const datePart = writtenAt.replace(/[:.]/g, '-');
    const filename = validateExportName(args.to === undefined ? `tasks-${datePart}.md` : args.to);
    const workspaceRoot = workspaceRootFor(caller.binding, exec);
    if (!workspaceRoot) return fail('workspace_unavailable', '导出需要可信 workspace 根目录', { retryable: false, source: 'host' });
    const token = sessionTokens?.get?.(caller.sessionId);
    const nodes = [];
    let cursor = undefined;
    for (let page = 0; page < 20; page += 1) {
      if (exec?.signal?.aborted) throw Object.assign(new Error('宿主动作已取消，导出未提交'), { code: 'cancelled', source: 'host', retryable: false });
      const query = { depth: 8, limit: 100, expandClosed: true, expandArchived: true };
      if (cursor) query.cursor = cursor;
      const data = await serviceToolData(caller.sessionId, caller.binding.teamId, token, 'dmt_tree', query, `${commandId}:tree:${page}`);
      const items = Array.isArray(data?.nodes) ? data.nodes : [];
      nodes.push(...items);
      if (!data?.hasMore) { cursor = null; break; }
      if (!data?.nextCursor || data.nextCursor === cursor) throw Object.assign(new Error('tree pagination did not advance'), { code: 'export_pagination_failed', retryable: false });
      cursor = data.nextCursor;
    }
    if (cursor) return fail('export_too_large', '导出节点数超过有界分页上限', { retryable: false, source: 'host' });
    const roots = nodes.filter(node => node.parentId === null || node.parentId === undefined).length;
    const lines = ['# MOSS Team 任务导出', '', `- 生成时间：${writtenAt}`, `- 团队：${escapeMarkdown(caller.binding.teamId)}`, `- 节点数：${nodes.length}`, `- 根任务数：${roots}`, '', '## 任务', ''];
    for (const node of nodes) {
      const depth = Math.max(1, Number.isInteger(node.depth) ? node.depth : 1);
      const indent = '  '.repeat(Math.max(0, Math.min(depth - 1, 8)));
      const status = escapeMarkdown(node.status);
      const title = escapeMarkdown(node.title) || '(untitled)';
      const bits = [];
      if (node.kind) bits.push(`kind=${escapeMarkdown(node.kind)}`);
      if (node.weight !== undefined && node.weight !== null) bits.push(`weight=${node.weight}`);
      if (node.assignTo || node.agent) bits.push(`agent=${escapeMarkdown(node.assignTo || node.agent)}`);
      if (node.blocked) bits.push('blocked');
      if (node.stage) bits.push(`stage=${escapeMarkdown(node.stage)}`);
      lines.push(`${indent}- [${status}] ${title} (\`${escapeMarkdown(node.id)}\`)${bits.length ? ' — ' + bits.join(' · ') : ''}`);
    }
    const markdown = lines.join('\n') + '\n';
    const bytes = Buffer.byteLength(markdown, 'utf8');
    const sha256 = hashText(markdown);
    const paths = await resolveExportDirectory(workspaceRoot);
    const exportDir = paths.exportsDir;
    const target = path.resolve(exportDir, filename);
    if (!samePath(path.dirname(target), exportDir) || !isInside(exportDir, target) || path.basename(target) !== filename)
      throw pathFailure('invalid_export_path', '导出路径越界');
    await verifyTargetSafe(exportDir, target);
    const temp = path.join(exportDir, `.${filename}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    if (!samePath(path.dirname(temp), exportDir) || !isInside(exportDir, temp)) throw pathFailure('invalid_export_path', '临时导出路径越界');
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    let handle = null;
    let tempCreated = false;
    try {
      handle = await io.open(temp, flags, 0o600);
      tempCreated = true;
      await handle.writeFile(markdown, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await verifyTempSafe(exportDir, temp);
      const pathsAgain = await resolveExportDirectory(workspaceRoot);
      if (!samePath(pathsAgain.exportsDir, exportDir)) throw pathFailure('invalid_export_path', '导出目录在写入期间发生变化');
      await verifyTargetSafe(exportDir, target);
      await verifyTempSafe(exportDir, temp);
      const summary = { totalNodes: nodes.length, roots, writtenAt };
      if (typeof beforeCommit === 'function') await beforeCommit({ target, temp, filename, sha256, bytes, count: nodes.length, summary, writtenAtMs });
      if (exec?.signal?.aborted) throw Object.assign(new Error('宿主动作已取消，导出未提交'), { code: 'cancelled', source: 'host', retryable: false });
      await io.rename(temp, target);
      tempCreated = false;
      const finalStat = await lstatMaybe(target);
      if (!finalStat || isLinkLike(finalStat) || !finalStat.isFile()) throw pathFailure('invalid_export_path', '导出目标不是安全常规文件');
      let finalReal;
      try { finalReal = await io.realpath(target); } catch { throw pathFailure('invalid_export_path', '导出目标规范路径不可用'); }
      if (!samePath(path.dirname(finalReal), exportDir) || !isInside(exportDir, finalReal)) throw pathFailure('invalid_export_path', '导出目标真实路径越界');
    } catch (error) {
      try { if (handle) await handle.close(); } catch { /* ignore */ }
      if (tempCreated) { try { await io.unlink(temp); } catch { /* ignore */ } }
      if (error?.code === 'invalid_export_path' || error?.code === 'workspace_unavailable' || error?.code === 'cancelled' || String(error?.code ?? '').startsWith('host_action_')) throw error;
      throw pathFailure('workspace_unavailable', '导出写入失败', true);
    }
    const relative = `.moss-team/exports/${filename}`;
    return ok({ path: relative, format: 'md', count: nodes.length, bytes, sha256, summary: { totalNodes: nodes.length, roots, writtenAt } });
  }

  async function agentArchive(args, caller, exec, commandId, beforeArchive = undefined) {
    if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) return fail('invalid_params', 'sessionId 必须是非空字符串', { retryable: false, source: 'validation' });
    const targetSessionId = args.sessionId.trim();
    const action = args.action ?? 'archive';
    if (!['archive', 'status', 'cancel'].includes(action)) return fail('invalid_params', 'action 非法', { retryable: false, source: 'validation' });
    if (args.source !== undefined && !['manual', 'manual-quality'].includes(args.source)) return fail('invalid_params', 'source 非法', { retryable: false, source: 'validation' });
    if (args.defer !== undefined && typeof args.defer !== 'boolean') return fail('invalid_params', 'defer 必须是布尔值', { retryable: false, source: 'validation' });
    if (args.note !== undefined && (typeof args.note !== 'string' || args.note.length > 500)) return fail('invalid_params', 'note 非法', { retryable: false, source: 'validation' });
    if (args.reasonCode !== undefined && (typeof args.reasonCode !== 'string' || args.reasonCode.length > 120)) return fail('invalid_params', 'reasonCode 非法', { retryable: false, source: 'validation' });
    let targetBinding;
    try { targetBinding = typeof resolveBinding === 'function' ? await resolveBinding(targetSessionId, exec) : null; } catch { targetBinding = null; }
    if (!targetBinding || targetBinding.managed !== true || targetBinding.teamId !== caller.binding.teamId) return fail('forbidden_target', '目标会话不属于当前受管团队', { retryable: false, source: 'authority' });
    const registry = ctxService(ctx, 'workspaceRegistry');
    if (!registry || typeof registry.archiveSession !== 'function' || !Array.isArray(registry.archivedSessionIds)) return fail('host_capability_unavailable', 'DSH workspaceRegistry 不可用', { retryable: false, source: 'host' });
    const archived = registry.archivedSessionIds.includes(targetSessionId);
    const base = { commandId, sessionId: targetSessionId, action, deferred: false };
    if (action === 'archive') {
      if (archived) return ok({ ...base, status: 'already_archived', archivedOld: true, queued: false, note: null, details: 'already archived' });
      if (args.defer === true) return fail('defer_unavailable', 'DSH rc.4 宿主未提供延迟归档队列；未执行归档', { retryable: false, source: 'host' });
      if (exec?.signal?.aborted) return abortedFailure();
      const expected = ok({ ...base, status: 'archived', archivedOld: true, queued: false, note: null, details: 'archived through DSH workspaceRegistry' });
      if (typeof beforeArchive === 'function') await beforeArchive(expected.data);
      try { await registry.archiveSession(targetSessionId, { stopActivity: true }); }
      catch (error) {
        if (error?.name === 'WorkspaceUnknownSessionError') return fail('host_session_not_found', '目标会话不存在', { retryable: false, source: 'not_found' });
        return fail('host_archive_failed', '宿主会话归档失败', { retryable: false, source: 'host' });
      }
      if (!registry.archivedSessionIds.includes(targetSessionId)) return fail('host_archive_failed', '归档后未在宿主归档集中观察到目标会话', { retryable: false, source: 'host' });
      return ok({ ...base, status: 'archived', archivedOld: true, queued: false, note: null, details: 'archived through DSH workspaceRegistry' });
    }
    if (action === 'status') {
      if (archived) return ok({ ...base, status: 'archived', archivedOld: true, queued: false, note: null, details: 'archived' });
      let exists = false;
      const controller = ctxService(ctx, 'sessionController');
      if (controller && typeof controller.list === 'function') {
        try {
          const listed = await controller.list({}, sleepSignal(transportTimeoutMs));
          exists = Array.isArray(listed?.items) && listed.items.some(item => item?.sessionId === targetSessionId);
        } catch { exists = false; }
      }
      return ok({ ...base, status: exists ? 'queued' : 'not_found', archivedOld: false, queued: exists, note: null, details: exists ? 'session is live or persisted but not archived' : 'session not found in host list or archive set' });
    }
    return ok({ ...base, status: 'cancelled', archivedOld: false, queued: false, note: null, details: 'no pending deferred archive to cancel' });
  }

  async function sessionReset(args, caller, exec, commandId, resetHooks = {}) {
    const target = args.target ?? 'leader';
    if (target !== 'leader') return fail('invalid_params', 'target 只支持 leader', { retryable: false, source: 'validation' });
    if (args.confirm !== undefined && args.confirm !== 'reset') return fail('invalid_params', 'confirm 必须是 reset', { retryable: false, source: 'validation' });
    if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean') return fail('invalid_params', 'dryRun 必须是布尔值', { retryable: false, source: 'validation' });
    if (args.keepSessions !== undefined && (!Array.isArray(args.keepSessions) || args.keepSessions.some(item => typeof item !== 'string'))) return fail('invalid_params', 'keepSessions 必须是字符串数组', { retryable: false, source: 'validation' });
    const dryRun = args.dryRun === true;
    const keepSessions = [...new Set(args.keepSessions ?? [])];
    const controller = ctxService(ctx, 'sessionController');
    const registry = ctxService(ctx, 'workspaceRegistry');
    if (!controller || typeof controller.list !== 'function' || typeof controller.create !== 'function') return fail('host_capability_unavailable', 'DSH sessionController 不可用', { retryable: false, source: 'host' });
    if (!registry || typeof registry.archiveSession !== 'function' || !Array.isArray(registry.archivedSessionIds)) return fail('host_capability_unavailable', 'DSH workspaceRegistry 不可用', { retryable: false, source: 'host' });
    if (!dryRun && args.confirm !== 'reset') return fail('confirm_required', '实际重置需要 confirm="reset"（可先用 dryRun 查看计划）', { retryable: false, source: 'validation' });
    const oldSessionId = caller.sessionId;
    if (registry.archivedSessionIds.includes(oldSessionId)) return fail('session_archived', '当前 leader 会话已归档，无法重复重置', { retryable: false, source: 'host' });
    let summaries = [];
    try { summaries = (await controller.list({}, sleepSignal(transportTimeoutMs)))?.items ?? []; }
    catch { summaries = []; }
    const byParent = new Map();
    for (const item of summaries) {
      if (!item?.parentSessionId) continue;
      if (!byParent.has(item.parentSessionId)) byParent.set(item.parentSessionId, []);
      byParent.get(item.parentSessionId).push(item.sessionId);
    }
    const deleteIds = [];
    const queue = [...(byParent.get(oldSessionId) ?? [])];
    const seen = new Set();
    while (queue.length) {
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      deleteIds.push(id);
      queue.push(...(byParent.get(id) ?? []));
    }
    const archiveCandidates = deleteIds.filter(id => !keepSessions.includes(id));
    const old = summaries.find(item => item?.sessionId === oldSessionId);
    let workspaceId;
    try {
      const workspace = registry.list?.().find(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(oldSessionId));
      workspaceId = workspace?.id;
    } catch { workspaceId = undefined; }
    const newSessionTitle = config.sessionResetTitle || 'MOSS 团队会话（重启）';
    const plan = { newSessionTitle, archiveSessionId: oldSessionId, deleteSessionIds: deleteIds, keepSessions };
    const base = { commandId, target: 'leader', dryRun, plan };
    if (dryRun) return ok({ ...base, status: 'dryRun', newSessionId: null, archivedOld: false, steps: [{ name: 'plan', ok: true, detail: 'dry run only; no host mutation' }], notices: [] });
    const steps = [];
    let newSessionId = null;
    if (resetHooks.resumeIntent) {
      newSessionId = resetHooks.resumeIntent.newSessionId;
      steps.push(...(Array.isArray(resetHooks.resumeIntent.steps) ? clone(resetHooks.resumeIntent.steps) : [{ name: 'create_session', ok: true, detail: 'new leader session created' }]));
    } else {
      try {
        if (exec?.signal?.aborted) return abortedFailure();
        if (typeof resetHooks.beforeCreate === 'function') await resetHooks.beforeCreate({ plan, workspaceId, oldSessionId, newSessionTitle, archiveCandidates, keepSessions, deleteIds, oldCwd: old?.cwd });
        const createRequest = workspaceId ? { workspaceId } : old?.cwd ? { cwd: old.cwd } : {};
        const created = await controller.create(createRequest);
        newSessionId = created?.sessionId ?? null;
        if (!newSessionId) return fail('host_session_create_failed', '宿主未返回新会话 id', { retryable: false, source: 'host' });
        steps.push({ name: 'create_session', ok: true, detail: 'new leader session created' });
        if (typeof resetHooks.afterCreate === 'function') await resetHooks.afterCreate(newSessionId, steps);
      } catch (error) {
        if (error?.code && String(error.code).startsWith('host_action_')) return fail(error.code, error.message || '会话重置意图持久化失败', { retryable: false, source: 'host' });
        if (error?.code === 'cancelled') return abortedFailure();
        return fail('host_session_create_failed', '创建新会话失败', { retryable: false, source: 'host' });
      }
    }
    if (typeof controller.rename === 'function') {
      try { await controller.rename({ sessionId: newSessionId, title: newSessionTitle }); steps.push({ name: 'rename_session', ok: true, detail: 'title applied' }); }
      catch { steps.push({ name: 'rename_session', ok: false, detail: 'rename was not applied' }); }
    }
    try {
      if (!registry.archivedSessionIds.includes(oldSessionId)) {
        await registry.archiveSession(oldSessionId, { stopActivity: true });
        if (!registry.archivedSessionIds.includes(oldSessionId)) throw new Error('not archived');
      }
      steps.push({ name: 'archive_old', ok: true, detail: 'old leader session archived' });
    } catch (error) {
      steps.push({ name: 'archive_old', ok: false, detail: 'old leader archive failed' });
      return fail('host_archive_failed', '新会话已创建，但旧 leader 会话归档失败；未声称重置完成', { retryable: false, source: 'host' });
    }
    for (const id of archiveCandidates) {
      try {
        if (!registry.archivedSessionIds.includes(id)) await registry.archiveSession(id, { stopActivity: true });
        steps.push({ name: `archive_subagent:${id}`, ok: true, detail: 'subagent archived; DSH rc.4 retains its log' });
      }
      catch { steps.push({ name: `archive_subagent:${id}`, ok: false, detail: 'subagent archive failed' }); }
    }
    const notices = [];
    if (deleteIds.length > 0) notices.push('DSH rc.4 不提供物理删除会话 API；子会话以内置归档代替删除，日志保留');
    if (keepSessions.length > 0) notices.push(`保留 ${keepSessions.length} 个指定会话`);
    if (steps.some(step => !step.ok)) notices.push('部分宿主步骤未成功，请查看 steps');
    const resultData = { ...base, status: 'reset', newSessionId, archivedOld: true, steps, notices };
    if (typeof resetHooks.beforeFinal === 'function') await resetHooks.beforeFinal(resultData);
    return ok(resultData);
  }

  async function execute(toolName, rawArgs, exec) {
    if (!HOST_ACTION_TOOLS.includes(toolName)) return fail('tool_not_found', '不是 host-retained 工具', { retryable: false, source: 'validation' });
    const args = rawArgs ?? {};
    let caller;
    try { caller = await resolveCaller(toolName, args, exec); }
    catch { caller = { error: fail('authority_unknown', '无法确认宿主动作身份', { retryable: false, source: 'authority' }) }; }
    if (caller.error) return caller.error;
    try { validateCommon(toolName, args); }
    catch (error) { return fail(error.code || 'invalid_params', error.message || '参数非法', { retryable: false, source: 'validation' }); }
    let commandId;
    try { commandId = resolveCommandId(args, exec); }
    catch (error) { return fail('invalid_params', error.message || 'commandId 非法', { retryable: false, source: 'validation' }); }
    if (commandId.length > 160 || /[\u0000-\u001f\u007f]/.test(commandId)) return fail('invalid_params', 'commandId 非法', { retryable: false, source: 'validation' });
    if (exec?.signal?.aborted) return abortedFailure();
    const workspaceRoot = workspaceRootFor(caller.binding, exec);
    const ledgerFile = ledgerPathFor(workspaceRoot);
    const payloadHash = hashText(canonical({ toolName, args: Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'commandId' && key !== 'extensions')) }));
    const key = `${caller.binding.teamId}|${toolName}|${commandId}`;
    const runLocked = async () => {
      let ledger;
      try { ledger = await loadLedger(ledgerFile, workspaceRoot); }
      catch { return fail('host_action_ledger_unavailable', '宿主动作幂等账本不可用', { retryable: true, source: 'host' }); }
      const prior = ledger.results.get(key);
      if (prior) {
        if (prior.payloadHash !== payloadHash) return fail('idempotency_conflict', '同一 commandId 被用于不同宿主动作参数', { retryable: false, source: 'conflict' });
        if (toolName === 'dmt_export') {
          try {
            const reconciled = await reconcileExportIntent({ workspaceRoot, key, payloadHash, existingPrior: prior, ledgerFile, ledger });
            if (reconciled.state === 'failed') return reconciled.failure;
            if (reconciled.state === 'receipt_failed') return fail('host_action_receipt_pending', '导出回执尚未持久化，可同 key 重试恢复', { retryable: true, source: 'host' });
          } catch (error) {
            const mapped = serviceErrorFrom(error);
            return fail(mapped.code || 'host_action_recovery_failed', mapped.message || '宿主动作恢复失败', { retryable: Boolean(mapped.retryable), source: mapped.source || 'host' });
          }
        }
        if (toolName === 'dmt_agent_archive') {
          try {
            const reconciled = await reconcileArchiveIntent({ workspaceRoot, key, payloadHash, existingPrior: prior, ledgerFile, ledger });
            if (reconciled.state === 'failed') return reconciled.failure;
            if (reconciled.state === 'receipt_failed') return fail('host_action_receipt_pending', '归档回执尚未持久化，可同 key 重试恢复', { retryable: true, source: 'host' });
          } catch (error) {
            const mapped = serviceErrorFrom(error);
            return fail(mapped.code || 'host_action_recovery_failed', mapped.message || '宿主动作恢复失败', { retryable: Boolean(mapped.retryable), source: mapped.source || 'host' });
          }
        }
        if (toolName === 'dmt_session_reset') {
          try {
            const reconciled = await reconcileResetIntent({ workspaceRoot, key, payloadHash, existingPrior: prior, ledgerFile, ledger });
            if (reconciled.state === 'failed') return reconciled.failure;
            if (reconciled.state === 'receipt_failed') return fail('host_action_receipt_pending', '会话重置回执尚未持久化，可同 key 重试恢复', { retryable: true, source: 'host' });
          } catch (error) {
            const mapped = serviceErrorFrom(error);
            return fail(mapped.code || 'host_action_recovery_failed', mapped.message || '宿主动作恢复失败', { retryable: Boolean(mapped.retryable), source: mapped.source || 'host' });
          }
        }
        return clone(prior.result);
      }
      if (exec?.signal?.aborted) return abortedFailure();
      let result;
      let auditMeta = { toolName, teamId: caller.binding.teamId, callerSessionId: caller.sessionId, commandId };
      if (toolName === 'dmt_export') {
        const beforeCommit = async info => {
          if (exec?.signal?.aborted) throw Object.assign(new Error('宿主动作已取消，导出未提交'), { code: 'cancelled', source: 'host', retryable: false });
          await writeExportIntent(workspaceRoot, key, {
            version: 1, kind: 'export-intent', key, commandId, toolName: 'dmt_export', teamId: caller.binding.teamId,
            callerSessionId: caller.sessionId, payloadHash, filename: info.filename, relativePath: `.moss-team/exports/${info.filename}`,
            tempName: path.basename(info.temp), sha256: info.sha256, bytes: info.bytes, count: info.count, summary: info.summary,
            writtenAtMs: info.writtenAtMs, createdAtMs: now(),
          });
        };
        try {
          const pre = await reconcileExportIntent({ workspaceRoot, key, payloadHash, ledgerFile, ledger });
          if (pre.state === 'committed' || pre.state === 'replayed') return clone(pre.result);
          if (pre.state === 'receipt_failed') return fail('host_action_receipt_pending', '导出回执尚未持久化，可同 key 重试恢复', { retryable: true, source: 'host' });
          if (pre.state === 'failed') return pre.failure;
          result = await exportMarkdown(args, caller, exec, commandId, beforeCommit);
        } catch (error) {
          const mapped = serviceErrorFrom(error);
          result = { ok: false, data: null, error: mapped };
        }
        try {
          const post = await reconcileExportIntent({ workspaceRoot, key, payloadHash, ledgerFile, ledger });
          if (post.state === 'committed' || post.state === 'replayed') return clone(post.result);
          if (post.state === 'receipt_failed') return fail('host_action_receipt_pending', '导出已写入但回执尚未持久化，可同 key 重试恢复', { retryable: true, source: 'host' });
          if (post.state === 'failed') return post.failure;
        } catch (error) {
          const mapped = serviceErrorFrom(error);
          return fail(mapped.code || 'host_action_recovery_failed', mapped.message || '宿主动作恢复失败', { retryable: Boolean(mapped.retryable), source: mapped.source || 'host' });
        }
        if (result.ok) return fail('host_action_receipt_pending', '导出结果缺少持久意图，回执未确认', { retryable: false, source: 'host' });
        auditMeta = { ...auditMeta, outcome: 'error', code: result.error?.code, retryable: result.error?.retryable };
        await audit(null, ledgerFile, auditMeta, workspaceRoot);
        return result;
      }
      if (toolName === 'dmt_agent_archive') {
        const beforeArchive = async data => {
          if (exec?.signal?.aborted) throw Object.assign(new Error('宿主动作已取消，归档未提交'), { code: 'cancelled', source: 'host', retryable: false });
          await writeArchiveIntent(workspaceRoot, key, {
            version: 1, kind: 'archive-intent', key, commandId, toolName: 'dmt_agent_archive', teamId: caller.binding.teamId,
            callerSessionId: caller.sessionId, payloadHash, targetSessionId: data.sessionId, resultData: data, createdAtMs: now(),
          });
        };
        try {
          const pre = await reconcileArchiveIntent({ workspaceRoot, key, payloadHash, ledgerFile, ledger });
          if (pre.state === 'committed' || pre.state === 'replayed') return clone(pre.result);
          if (pre.state === 'receipt_failed') return fail('host_action_receipt_pending', '归档回执尚未持久化，可同 key 重试恢复', { retryable: true, source: 'host' });
          if (pre.state === 'failed') return pre.failure;
          result = await agentArchive(args, caller, exec, commandId, beforeArchive);
        } catch (error) {
          const mapped = serviceErrorFrom(error);
          result = { ok: false, data: null, error: mapped };
        }
        try {
          const post = await reconcileArchiveIntent({ workspaceRoot, key, payloadHash, ledgerFile, ledger });
          if (post.state === 'committed' || post.state === 'replayed') return clone(post.result);
          if (post.state === 'receipt_failed') return fail('host_action_receipt_pending', '归档已执行但回执尚未持久化，可同 key 重试恢复', { retryable: true, source: 'host' });
          if (post.state === 'failed') return post.failure;
        } catch (error) {
          const mapped = serviceErrorFrom(error);
          return fail(mapped.code || 'host_action_recovery_failed', mapped.message || '宿主动作恢复失败', { retryable: Boolean(mapped.retryable), source: mapped.source || 'host' });
        }
        if (result.ok && result.data?.status === 'archived' && (args.action ?? 'archive') === 'archive' && args.defer !== true)
          return fail('host_action_receipt_pending', '归档结果缺少持久意图，回执未确认', { retryable: false, source: 'host' });
      }
      if (toolName === 'dmt_session_reset' && args.confirm === 'reset' && args.dryRun !== true) {
        const baseIntent = {
          version: 1, kind: 'reset-intent', key, commandId, toolName: 'dmt_session_reset', teamId: caller.binding.teamId,
          callerSessionId: caller.sessionId, payloadHash,
        };
        let currentIntent = null;
        let resumeIntent = null;
        try {
          const pre = await reconcileResetIntent({ workspaceRoot, key, payloadHash, ledgerFile, ledger });
          if (pre.state === 'committed' || pre.state === 'replayed') return clone(pre.result);
          if (pre.state === 'receipt_failed') return fail('host_action_receipt_pending', '会话重置回执尚未持久化，可同 key 重试恢复', { retryable: true, source: 'host' });
          if (pre.state === 'failed') return pre.failure;
          if (pre.state === 'resume') resumeIntent = pre.intent;
        } catch (error) {
          const mapped = serviceErrorFrom(error);
          return fail(mapped.code || 'host_action_recovery_failed', mapped.message || '宿主动作恢复失败', { retryable: Boolean(mapped.retryable), source: mapped.source || 'host' });
        }
        const hooks = resumeIntent ? {
          resumeIntent,
          beforeFinal: async data => {
            const updated = { ...baseIntent, ...resumeIntent, stage: 'executed', resultData: clone(data), steps: clone(data.steps), newSessionId: data.newSessionId, updatedAtMs: now() };
            delete updated.file;
            delete updated.checksum;
            await writeResetIntent(workspaceRoot, key, updated);
          },
        } : {
          beforeCreate: async planInfo => {
            if (exec?.signal?.aborted) throw Object.assign(new Error('宿主动作已取消，重置未提交'), { code: 'cancelled', source: 'host', retryable: false });
            currentIntent = { ...baseIntent, stage: 'planned', newSessionId: null, plan: clone(planInfo.plan), oldSessionId: planInfo.oldSessionId, newSessionTitle: planInfo.newSessionTitle, workspaceId: planInfo.workspaceId ?? null, oldCwd: planInfo.oldCwd ?? null, archiveCandidates: clone(planInfo.archiveCandidates), keepSessions: clone(planInfo.keepSessions), deleteIds: clone(planInfo.deleteIds), createdAtMs: now() };
            await writeResetIntent(workspaceRoot, key, currentIntent);
          },
          afterCreate: async (newSessionId, steps) => {
            currentIntent = { ...currentIntent, stage: 'created', newSessionId, steps: clone(steps), updatedAtMs: now() };
            await writeResetIntent(workspaceRoot, key, currentIntent);
          },
          beforeFinal: async data => {
            currentIntent = { ...currentIntent, stage: 'executed', resultData: clone(data), steps: clone(data.steps), newSessionId: data.newSessionId, updatedAtMs: now() };
            await writeResetIntent(workspaceRoot, key, currentIntent);
          },
        };
        try {
          result = await sessionReset(args, caller, exec, commandId, hooks);
        } catch (error) {
          const mapped = serviceErrorFrom(error);
          result = { ok: false, data: null, error: mapped };
        }
        try {
          const post = await reconcileResetIntent({ workspaceRoot, key, payloadHash, ledgerFile, ledger });
          if (post.state === 'committed' || post.state === 'replayed') return clone(post.result);
          if (post.state === 'receipt_failed') return fail('host_action_receipt_pending', '会话重置已执行但回执尚未持久化，可同 key 重试恢复', { retryable: true, source: 'host' });
          if (post.state === 'failed') return post.failure;
        } catch (error) {
          const mapped = serviceErrorFrom(error);
          return fail(mapped.code || 'host_action_recovery_failed', mapped.message || '宿主动作恢复失败', { retryable: Boolean(mapped.retryable), source: mapped.source || 'host' });
        }
        if (result.ok) return fail('host_action_receipt_pending', '会话重置结果缺少持久意图，回执未确认', { retryable: false, source: 'host' });
        auditMeta = { ...auditMeta, outcome: 'error', code: result.error?.code, retryable: result.error?.retryable };
        await audit(null, ledgerFile, auditMeta, workspaceRoot);
        return result;
      }
      try {
        if (toolName !== 'dmt_agent_archive') result = await sessionReset(args, caller, exec, commandId);
      } catch (error) {
        const mapped = serviceErrorFrom(error);
        result = { ok: false, data: null, error: mapped };
      }
      if (result.ok) {
        const pathSummary = result.data?.path ? { path: result.data.path, bytes: result.data.bytes, sha256: result.data.sha256, count: result.data.count } : {};
        auditMeta = { ...auditMeta, outcome: 'ok', ...pathSummary, targetSessionId: result.data?.sessionId ?? undefined, newSessionId: result.data?.newSessionId ?? undefined };
        if (ledgerFile) {
          try {
            const entry = { kind: 'result', atMs: now(), key, commandId, toolName, teamId: caller.binding.teamId, payloadHash, result };
            await appendLedger(ledgerFile, [entry], workspaceRoot);
            ledger.results.set(key, entry);
            const keys = [...ledger.results.keys()];
            while (keys.length > 512) ledger.results.delete(keys.shift());
          } catch { /* result still explicit; durable replay unavailable on next restart */ }
        }
      } else {
        auditMeta = { ...auditMeta, outcome: 'error', code: result.error?.code, retryable: result.error?.retryable };
      }
      await audit(null, ledgerFile, auditMeta, workspaceRoot);
      return result;
    };
    const run = async () => {
      let lock = null;
      try {
        lock = await acquireActionLock(workspaceRoot);
        if (!lock) return fail('host_action_busy', '另一个宿主动作正在执行，请稍后以同 commandId 重试', { retryable: true, source: 'host' });
        return await runLocked();
      } catch (error) {
        if (error?.code === 'host_action_lock_failed') return fail('host_action_busy', '宿主动作锁不可用，请稍后重试', { retryable: true, source: 'host' });
        const mapped = serviceErrorFrom(error);
        return fail(mapped.code || 'host_action_lock_failed', mapped.message || '宿主动作锁不可用', { retryable: Boolean(mapped.retryable), source: mapped.source || 'host' });
      } finally {
        await releaseActionLock(lock);
      }
    };
    const guarded = tail.then(run, run);
    tail = guarded.catch(() => {});
    return guarded;
  }

  return { execute, workspaceRootFor, ledgerPathFor };
}
