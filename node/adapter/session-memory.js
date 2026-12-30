import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SESSION_MEMORY_DEFAULT_LIMIT_BYTES = 4 * 1024 * 1024 * 1024;
export const SESSION_MEMORY_DEFAULT_UNCOMPRESSED_RATIO = 3.2;
export const SESSION_MEMORY_HEAP_FACTOR = 1.8;

const LOG_FILE_NAMES = ['session.v4.jsonl.zstd', 'session.v4.jsonl'];
const positiveNumber = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);

export function estimateSessionMemory(compressedBytes, options = {}) {
  const uncompressedRatio = positiveNumber(options.uncompressedRatio, SESSION_MEMORY_DEFAULT_UNCOMPRESSED_RATIO);
  const heapFactor = positiveNumber(options.heapFactor, SESSION_MEMORY_HEAP_FACTOR);
  const thresholdBytes = Math.floor(positiveNumber(options.limitBytes, SESSION_MEMORY_DEFAULT_LIMIT_BYTES));
  const compressed = Math.max(0, Math.floor(Number(compressedBytes) || 0));
  const uncompressedBytes = Math.round(compressed * uncompressedRatio);
  const estimatedBytes = Math.round(uncompressedBytes * heapFactor);
  return { compressedBytes: compressed, uncompressedBytes, estimatedBytes, thresholdBytes, exceeded: estimatedBytes > thresholdBytes };
}

export function normalizeSessionId(sessionId) {
  return String(sessionId || '').trim().replace(/^session-/, '');
}

export function findSessionLogFile(sessionsRoot, sessionId) {
  const target = normalizeSessionId(sessionId);
  if (!target) return null;
  let workspaces;
  try { workspaces = fs.readdirSync(sessionsRoot, { withFileTypes: true }); } catch { return null; }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    const workspacePath = path.join(sessionsRoot, workspace.name);
    let entries;
    try { entries = fs.readdirSync(workspacePath, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || normalizeSessionId(entry.name) !== target) continue;
      for (const name of LOG_FILE_NAMES) {
        const candidate = path.join(workspacePath, entry.name, name);
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* try the next layout */ }
      }
    }
  }
  return null;
}

export function createSessionMemoryProbe({ dshHome, limitBytes, uncompressedRatio, heapFactor } = {}) {
  const home = dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const sessionsRoot = path.join(home, 'sessions');
  const options = { limitBytes, uncompressedRatio, heapFactor };
  const thresholdBytes = Math.floor(positiveNumber(limitBytes, SESSION_MEMORY_DEFAULT_LIMIT_BYTES));
  const files = new Map();

  const probe = (sessionId) => {
    const sid = String(sessionId || '').trim();
    const base = { ok: false, sessionId: sid, compressedBytes: 0, uncompressedBytes: 0, estimatedBytes: 0, thresholdBytes, exceeded: false };
    if (!sid || !/^[A-Za-z0-9_.:-]{1,200}$/.test(sid)) return { ...base, code: 'invalid_session' };
    let file = files.get(sid);
    if (!file || !fs.existsSync(file)) {
      file = findSessionLogFile(sessionsRoot, sid) || undefined;
      if (file) files.set(sid, file); else files.delete(sid);
    }
    if (!file) return { ...base, code: 'session_log_missing' };
    let compressedBytes;
    try { compressedBytes = fs.statSync(file).size; } catch { return { ...base, code: 'session_log_unreadable' }; }
    return { ok: true, sessionId: sid, ...estimateSessionMemory(compressedBytes, options) };
  };

  return { probe, sessionsRoot };
}
