import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import {
  createMigrationPlugin,
  createMigrationService,
  scanLegacyWorkspace,
  buildMigrationPromptText,
  normalizeConfirmedBackups,
  MIGRATION_ROUTES,
} from '../adapter/migration.js';
import { createPromptBridge } from '../adapter/prompt-bridge.js';
import { FIXED_TOOL_NAMES } from '../adapter/constants.js';

const OLD_TASKS = [
  { id: 'old-1', title: 'OLD-SECRET-TITLE-ONE', status: 'todo', brief: 'OLD-SECRET-BODY' },
  { id: 'old-2', title: 'second', status: 'inprocess' },
  { id: 'old-3', title: 'done', status: 'completed' },
  { id: 'old-4', title: 'removed unfinished', status: 'todo', removed: true },
].map(item => JSON.stringify(item)).join('\n') + '\n';
const OLD_META = JSON.stringify({ version: 1, bindings: { leader: 'OLD-SECRET-LEADER' }, seq: 4 }) + '\n';
const OLD_ARCHIVED = JSON.stringify({ id: 'old-a1', status: 'completed', title: 'archived done' }) + '\n'
  + JSON.stringify({ id: 'old-a2', status: 'todo', title: 'archived todo is not active' }) + '\n';
const OLD_BACKUP = 'tasks.jsonl.bak-20261110T084203Z';
const OLD_BACKUP_BODY = OLD_TASKS + JSON.stringify({ id: 'old-9', status: 'todo' }) + '\n';

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function mkFixture() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'moss-migration-'));
}

async function writeOld(root, { tasks = OLD_TASKS, meta = OLD_META, archived = OLD_ARCHIVED, backup = undefined } = {}) {
  const dir = path.join(root, '.moss-team');
  await fs.mkdir(dir, { recursive: true });
  if (tasks !== null) await fs.writeFile(path.join(dir, 'tasks.jsonl'), tasks);
  if (meta !== null) await fs.writeFile(path.join(dir, 'tasks.meta.json'), meta);
  if (archived !== null) await fs.writeFile(path.join(dir, 'tasks.archived.jsonl'), archived);
  if (backup !== undefined) await fs.writeFile(path.join(dir, OLD_BACKUP), backup);
  return dir;
}

async function fileHash(file) {
  return sha256(await fs.readFile(file));
}

async function exists(file) {
  try { await fs.lstat(file); return true; } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
}

async function snapshotFiles(root, ignored = []) {
  const result = {};
  const walk = async dir => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replaceAll('\\', '/');
      if (ignored.some(prefix => rel === prefix || rel.startsWith(`${prefix}/`))) continue;
      if (entry.isSymbolicLink()) {
        result[rel] = `link:${await fs.readlink(full)}`;
      } else if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        result[rel] = await fileHash(full);
      }
    }
  };
  await walk(root);
  return result;
}

function fakeHost() {
  const calls = [];
  let behavior = async request => ({ accepted: true, requestId: request.requestId });
  return {
    calls,
    setBehavior(fn) { behavior = fn; },
    controller: {
      async prompt(request, signal) {
        calls.push({ request: structuredClone(request), signalAborted: Boolean(signal?.aborted) });
        return behavior(request, calls.length);
      },
    },
  };
}

function makeService(root, options = {}) {
  const fake = options.fake ?? fakeHost();
  let clock = options.clock ?? 1_000_000;
  const promptBridge = options.promptBridge ?? createPromptBridge({ sessionController: fake.controller }, { defaultTimeoutMs: 50 });
  const service = createMigrationService({
    resolveWorkspaceRoot: () => root,
    resolveLeaderSessionId: options.resolveLeaderSessionId ?? (() => 'leader-session'),
    promptBridge,
    confirmedLegacyBackups: options.confirmedLegacyBackups ?? [],
    confirmationTtlMs: options.confirmationTtlMs ?? 60_000,
    promptTimeoutMs: options.promptTimeoutMs ?? 50,
    fsOps: options.fsOps,
    deleteFile: options.deleteFile,
    now: () => clock,
    onWarning: options.onWarning,
  });
  return {
    service,
    fake,
    get clock() { return clock; },
    set clock(value) { clock = value; },
  };
}

function fakeRes() {
  return {
    status: null, headers: null, chunks: [], writableEnded: false, headersSent: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    write(chunk) { if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.from(chunk)); },
    end(chunk) { if (chunk !== undefined && chunk !== null && chunk.length > 0) this.chunks.push(Buffer.from(chunk)); this.writableEnded = true; },
    destroy() { this.destroyed = true; this.writableEnded = true; },
    get body() { return Buffer.concat(this.chunks).toString('utf8'); },
    json() { return JSON.parse(this.body); },
  };
}

const LOOPBACK = { host: '127.0.0.1:3080' };
const MUTATION = { ...LOOPBACK, origin: 'http://127.0.0.1:3080', 'content-type': 'application/json' };

function makeRequest(url, { method = 'GET', headers = LOOPBACK, body = undefined, signal = undefined } = {}) {
  return { url, method, headers, body, signal };
}

async function mountPlugin(config = {}) {
  const routes = new Map();
  const registered = [];
  const connection = config.connection ?? {
    async admit(req) {
      const cookie = String(req.headers.cookie || 'owner-a');
      if (cookie === 'owner-a') return { peer: { id: 'peer-owner-a', principal: { kind: 'owner' }, signal: { aborted: false } } };
      if (cookie === 'owner-b') return { peer: { id: 'peer-owner-b', principal: { kind: 'owner' }, signal: { aborted: false } } };
      if (cookie === 'agent') return { peer: { id: 'agent-1', principal: { kind: 'agent' }, signal: { aborted: false } } };
      return { rejection: 403 };
    },
  };
  const webServer = {
    register(spec) {
      routes.set(spec.path, spec);
      registered.push(spec.path);
      return () => routes.delete(spec.path);
    },
  };
  const plugin = createMigrationPlugin({ connection, ...config });
  await plugin.apply({ webServer, connection, sessionController: config.sessionController });
  return { plugin, routes, registered };
}

async function invoke(route, request) {
  const res = fakeRes();
  await route.handler(request, res);
  return res;
}

test('M01/M07 detects only the three legacy files plus explicitly confirmed backups, counts active unfinished tasks, and leaves bytes untouched', async () => {
  const root = await mkFixture();
  try {
    const dir = await writeOld(root, { backup: OLD_BACKUP_BODY });
    await fs.writeFile(path.join(dir, 'unconfirmed.jsonl.bak-1'), OLD_TASKS);
    await fs.writeFile(path.join(dir, 'tasks.jsonl.bak-'), OLD_TASKS);
    await fs.writeFile(path.join(dir, 'notes.txt'), 'OLD-USER-NOTE');
    await fs.mkdir(path.join(dir, 'attachments'), { recursive: true });
    await fs.writeFile(path.join(dir, 'attachments', 'tasks.jsonl'), OLD_TASKS);
    const before = await snapshotFiles(root);
    const result = await scanLegacyWorkspace(root, { confirmedLegacyBackups: [OLD_BACKUP, '../escape', 'notes.txt', OLD_BACKUP] });
    assert.equal(result.detected, true);
    assert.equal(result.corrupt, false);
    assert.equal(result.countKnown, true);
    assert.equal(result.unfinishedCount, 2);
    assert.equal(result.blocking, false);
    assert.deepEqual(result.items.map(item => item.path), [
      '.moss-team/tasks.jsonl',
      '.moss-team/tasks.meta.json',
      '.moss-team/tasks.archived.jsonl',
      `.moss-team/${OLD_BACKUP}`,
    ]);
    assert.equal(result.items[0].format, 'jsonl');
    assert.equal(result.items[1].format, 'json');
    assert.equal(result.items[3].role, 'legacy_backup');
    assert.equal(result.prompt.text, buildMigrationPromptText(2));
    assert.equal(result.prompt.text.includes('2 个未完成任务'), true);
    assert.deepEqual(await snapshotFiles(root), before);
    assert.deepEqual(normalizeConfirmedBackups([OLD_BACKUP, 'tasks.jsonl.bak-', 'tasks.jsonl.bak-..x', 'C:\\evil', 'tasks.jsonl.bak-ok']), [OLD_BACKUP, 'tasks.jsonl.bak-ok'].sort());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M01/M07 distinguishes new SQLite/WAL/SHM and non-board files from legacy artifacts and never treats them as legacy', async () => {
  const root = await mkFixture();
  try {
    const dir = path.join(root, '.moss-team');
    await fs.mkdir(path.join(dir, 'state'), { recursive: true });
    await fs.mkdir(path.join(dir, 'attachments'), { recursive: true });
    await fs.mkdir(path.join(dir, 'materials'), { recursive: true });
    await fs.mkdir(path.join(dir, 'tasks'), { recursive: true });
    for (const [name, body] of Object.entries({
      'dsh-moss-team.sqlite': 'SQLITE-NEW', 'dsh-moss-team.sqlite-wal': 'WAL', 'dsh-moss-team.sqlite-shm': 'SHM',
      'state/config.json': '{}', 'config.json': '{}', 'roster.json': '{}', 'roster.md': 'x', 'events.jsonl': '{}',
      'attachments/a.bin': 'ATTACHMENT', 'materials/m.txt': 'MATERIAL', 'tasks/out.md': 'TASK-OUTPUT',
    })) {
      await fs.writeFile(path.join(dir, name), body);
    }
    await fs.writeFile(path.join(root, 'README.txt'), 'ROOT-USER');
    const before = await snapshotFiles(root, ['.moss-team/migration']);
    const none = await scanLegacyWorkspace(root, { confirmedLegacyBackups: [OLD_BACKUP] });
    assert.equal(none.detected, false);
    assert.equal(none.unfinishedCount, null);
    assert.equal(none.prompt, null);
    assert.deepEqual(none.items, []);
    assert.equal(none.newDatabaseDetected, true);
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/migration']), before);
    await writeOld(root);
    const beforeMixed = await snapshotFiles(root);
    const mixed = await scanLegacyWorkspace(root, { confirmedLegacyBackups: [] });
    assert.equal(mixed.detected, true);
    assert.equal(mixed.newDatabaseDetected, true);
    assert.equal(mixed.blocking, false);
    assert.deepEqual(mixed.items.map(item => item.path), ['.moss-team/tasks.jsonl', '.moss-team/tasks.meta.json', '.moss-team/tasks.archived.jsonl']);
    assert.deepEqual(await snapshotFiles(root), beforeMixed);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M01 corrupt or unreadable old artifacts still produce only a generic unknown-count prompt', async () => {
  const cases = [
    { tasks: OLD_TASKS + '{broken\n' },
    { meta: '{"broken":' },
    { archived: OLD_ARCHIVED + 'not-json\n' },
    { tasks: JSON.stringify({ id: 'old-1', status: 'mystery' }) + '\n' },
    { tasks: '' },
  ];
  for (const item of cases) {
    const root = await mkFixture();
    try {
      await writeOld(root, item);
      const before = await snapshotFiles(root);
      const result = await scanLegacyWorkspace(root, { confirmedLegacyBackups: [] });
      assert.equal(result.detected, true);
      assert.equal(result.corrupt, true);
      assert.equal(result.countKnown, false);
      assert.equal(result.unfinishedCount, null);
      assert.equal(result.prompt.text, buildMigrationPromptText(null));
      assert.equal(result.prompt.text.includes('个未完成任务'), false);
      assert.equal(/SyntaxError|Unexpected|ENOENT|mystery/.test(result.prompt.text), false);
      assert.equal(result.items.length, 3);
      assert.deepEqual(await snapshotFiles(root), before);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
  const root = await mkFixture();
  try {
    await writeOld(root, { tasks: OLD_TASKS });
    const result = await scanLegacyWorkspace(root, { confirmedLegacyBackups: [], maxScanBytes: 5 });
    assert.equal(result.detected, true);
    assert.equal(result.countKnown, false);
    assert.equal(result.unfinishedCount, null);
    assert.equal(result.prompt.text, buildMigrationPromptText(null));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M01 detector does not recurse through or follow directory junctions and symlinks', async () => {
  const root = await mkFixture();
  const outside = await mkFixture();
  try {
    await writeOld(outside);
    const targetHash = await fileHash(path.join(outside, '.moss-team', 'tasks.jsonl'));
    await fs.symlink(outside, path.join(root, '.moss-team'), process.platform === 'win32' ? 'junction' : 'dir');
    const linked = await scanLegacyWorkspace(root, { confirmedLegacyBackups: [] });
    assert.equal(linked.detected, false);
    assert.deepEqual(linked.items, []);
    assert.deepEqual(linked.warnings, ['legacy_layout_unsafe']);
    assert.equal(await fileHash(path.join(outside, '.moss-team', 'tasks.jsonl')), targetHash);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
  const root2 = await mkFixture();
  const outside2 = await mkFixture();
  try {
    const dir = await writeOld(root2);
    const outsideFile = path.join(outside2, 'target.jsonl');
    await fs.writeFile(outsideFile, OLD_TASKS);
    await fs.unlink(path.join(dir, 'tasks.meta.json'));
    await fs.unlink(path.join(dir, 'tasks.archived.jsonl'));
    await fs.copyFile(outsideFile, path.join(dir, 'tasks.jsonl'));
    try {
      await fs.symlink(outsideFile, path.join(dir, 'tasks.meta.json'));
      const result = await scanLegacyWorkspace(root2, { confirmedLegacyBackups: [] });
      assert.equal(result.items.some(item => item.path.endsWith('tasks.meta.json')), false);
      assert.equal(result.warnings.includes('unsafe_entry_ignored'), true);
      assert.equal(await fileHash(outsideFile), sha256(OLD_TASKS));
    } catch (error) {
      if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code)) throw error;
    }
  } finally {
    await fs.rm(root2, { recursive: true, force: true });
    await fs.rm(outside2, { recursive: true, force: true });
  }
});

test('M03/M07/M08 prepares only a prompt, records prompted without changing old bytes, and sends only confirmed trusted text', async () => {
  const root = await mkFixture();
  try {
    await writeOld(root);
    const oldPaths = ['tasks.jsonl', 'tasks.meta.json', 'tasks.archived.jsonl'];
    const before = await snapshotFiles(root, ['.moss-team/migration']);
    const subject = makeService(root);
    const status = await subject.service.getStatus('team-a', { ownerSessionId: 'owner-a' });
    assert.equal(status.detected, true);
    assert.equal(status.unfinishedCount, 2);
    assert.equal(status.promptText, buildMigrationPromptText(2));
    assert.equal(status.state.sent, false);
    assert.equal(status.state.promptedAtMs, subject.clock);
    assert.match(status.confirmation.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(status.confirmation.expiresAtMs, subject.clock + 60_000);
    assert.equal(subject.fake.calls.length, 0);
    await assert.rejects(() => subject.service.sendPrompt('team-a', { confirmed: false, commandId: 'cmd-no' }), error => error.code === 'confirm_required' && error.status === 400);
    assert.equal(subject.fake.calls.length, 0);
    const result = await subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-1' }, { ownerSessionId: 'owner-a' });
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    assert.equal(result.executed, true);
    assert.equal(result.mode, 'queue');
    assert.equal(result.sourceKind, 'user');
    assert.equal(result.requestId, `moss-prompt:${result.deliveryId}`);
    assert.equal(subject.fake.calls.length, 1);
    const sent = subject.fake.calls[0].request;
    assert.equal(sent.requestId, result.requestId);
    assert.equal(sent.sessionId, 'leader-session');
    assert.equal(sent.mode, 'queue');
    assert.deepEqual(sent.content, [{ type: 'text', text: `【MOSS 迁移提示（用户确认）】${buildMigrationPromptText(2)}` }]);
    assert.equal(sent.tools, undefined);
    assert.equal(sent.tool, undefined);
    assert.equal(sent.args, undefined);
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/migration']), before);
    const dir = path.join(root, '.moss-team', 'migration');
    const audit = await fs.readFile(path.join(dir, 'audit.jsonl'), 'utf8');
    const state = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
    assert.match(audit, /prompt_prepared/);
    assert.match(audit, /prompt_attempt/);
    assert.match(audit, /prompt_sent/);
    assert.equal(audit.includes('OLD-SECRET'), false);
    assert.equal(state.includes('OLD-SECRET'), false);
    assert.equal(audit.includes(status.confirmation.token), false);
    assert.equal(state.includes(status.confirmation.token), false);
    assert.equal(audit.includes(root), false);
    assert.equal(state.includes(root), false);
    assert.equal(audit.includes('"owner-a"'), false);
    assert.ok(oldPaths.every(item => before[`.moss-team/${item}`]));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M03 dedupe, manual resend, restart persistence and cross-owner concurrency avoid duplicate prompts', async () => {
  const root = await mkFixture();
  try {
    await writeOld(root);
    const subject = makeService(root);
    await subject.service.getStatus('team-a', { ownerSessionId: 'owner-a' });
    const first = await subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-first' }, { ownerSessionId: 'owner-a' });
    assert.equal(first.sent, true);
    const duplicate = await subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-second' }, { ownerSessionId: 'owner-b' });
    assert.equal(duplicate.sent, false);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.alreadySent, true);
    assert.equal(duplicate.executed, false);
    assert.equal(subject.fake.calls.length, 1);
    const replay = await subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-first' }, { ownerSessionId: 'owner-a' });
    assert.equal(replay.replayed, true);
    assert.equal(replay.executed, false);
    assert.equal(subject.fake.calls.length, 1);
    await assert.rejects(() => subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-first', resend: true }), error => error.code === 'command_id_conflict');
    const resent = await subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-resend', resend: true }, { ownerSessionId: 'owner-b' });
    assert.equal(resent.sent, true);
    assert.equal(resent.duplicate, false);
    assert.notEqual(resent.deliveryId, first.deliveryId);
    assert.notEqual(resent.requestId, first.requestId);
    assert.equal(subject.fake.calls.length, 2);
    const restarted = makeService(root, { fake: subject.fake, clock: subject.clock + 10 });
    const status = await restarted.service.getStatus('team-a');
    assert.equal(status.state.sent, true);
    assert.equal(status.state.sentAtMs, resent.sentAtMs);
    const afterRestart = await restarted.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-after-restart' });
    assert.equal(afterRestart.duplicate, true);
    assert.equal(subject.fake.calls.length, 2);
    const slowFake = fakeHost();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    slowFake.setBehavior(async request => { await gate; return { accepted: true, requestId: request.requestId }; });
    const concurrentRoot = await mkFixture();
    try {
      await writeOld(concurrentRoot);
      const concurrent = makeService(concurrentRoot, { fake: slowFake });
      await concurrent.service.getStatus('team-a');
      const a = concurrent.service.sendPrompt('team-a', { confirmed: true, commandId: 'concurrent-a' }, { ownerSessionId: 'owner-a' });
      const bPromise = concurrent.service.sendPrompt('team-a', { confirmed: true, commandId: 'concurrent-b' }, { ownerSessionId: 'owner-b' });
      while (slowFake.calls.length === 0) await new Promise(resolve => setImmediate(resolve));
      release();
      const [aResult, b] = await Promise.all([a, bPromise]);
      assert.equal([aResult, b].filter(item => item.sent === true).length, 1);
      assert.equal([aResult, b].filter(item => item.duplicate === true).length, 1);
      assert.equal(slowFake.calls.length, 1);
    } finally {
      await fs.rm(concurrentRoot, { recursive: true, force: true });
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M03 failed delivery reports a safe reason, retry reuses the same request id, and timeout/missing leader never claim success', async () => {
  const root = await mkFixture();
  try {
    await writeOld(root);
    const subject = makeService(root);
    await subject.service.getStatus('team-a');
    subject.fake.setBehavior(async () => { throw new Error('host did not accept trusted prompt OLD-SECRET'); });
    await assert.rejects(
      () => subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-retry' }),
      error => error.code === 'prompt_failed' && error.status === 502 && error.retryable === true && error.message.includes('OLD-SECRET') === false,
    );
    assert.equal(subject.fake.calls.length, 1);
    const failedStatus = await subject.service.getStatus('team-a');
    assert.equal(failedStatus.state.sent, false);
    assert.equal(failedStatus.state.failed, true);
    assert.equal(failedStatus.state.lastFailure.code, 'prompt_failed');
    assert.equal(failedStatus.state.lastFailure.retryable, true);
    assert.equal(JSON.stringify(failedStatus).includes('OLD-SECRET'), false);
    subject.fake.setBehavior(async request => ({ accepted: true, requestId: request.requestId }));
    const retried = await subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-retry' });
    assert.equal(retried.sent, true);
    assert.equal(subject.fake.calls.length, 2);
    assert.equal(subject.fake.calls[0].request.requestId, subject.fake.calls[1].request.requestId);
    assert.equal(subject.fake.calls[0].request.content[0].text, subject.fake.calls[1].request.content[0].text);
    subject.fake.setBehavior(async () => { const error = new Error('timed out'); error.name = 'TimeoutError'; throw error; });
    await assert.rejects(
      () => subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-timeout', resend: true }),
      error => error.code === 'prompt_timeout' && error.status === 504 && error.retryable === true,
    );
    assert.equal(subject.fake.calls.length, 3);
    const missingRoot = await mkFixture();
    try {
      await writeOld(missingRoot);
      const missing = makeService(missingRoot, { resolveLeaderSessionId: () => null });
      await assert.rejects(
        () => missing.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-no-leader' }),
        error => error.code === 'leader_unavailable' && error.status === 503 && error.retryable === true,
      );
      assert.equal(missing.fake.calls.length, 0);
      const afterMissing = await missing.service.getStatus('team-a');
      assert.equal(afterMissing.state.sent, false);
      assert.equal(afterMissing.state.failed, true);
      assert.equal(afterMissing.state.lastFailure.code, 'leader_unavailable');
      const missingAudit = await fs.readFile(path.join(missingRoot, '.moss-team', 'migration', 'audit.jsonl'), 'utf8');
      assert.equal(missingAudit.includes('OLD-SECRET'), false);
    } finally {
      await fs.rm(missingRoot, { recursive: true, force: true });
    }
    const dir = path.join(root, '.moss-team', 'migration');
    const audit = await fs.readFile(path.join(dir, 'audit.jsonl'), 'utf8');
    assert.equal(audit.includes('OLD-SECRET'), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M05/M06 confirmation token requires explicit owner confirmation, binds team/snapshot/TTL, is one-time and rejects forged values', async () => {
  const root = await mkFixture();
  try {
    await writeOld(root);
    const before = await snapshotFiles(root, ['.moss-team/migration']);
    const subject = makeService(root, { confirmationTtlMs: 500 });
    const status = await subject.service.getStatus('team-a', { ownerSessionId: 'owner-a' });
    const token = status.confirmation.token;
    await assert.rejects(() => subject.service.deleteLegacy('team-a', { confirmed: false, commandId: 'del-no', confirmationToken: token }), error => error.code === 'confirm_required' && error.status === 400);
    await assert.rejects(() => subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-forged', confirmationToken: 'A'.repeat(43) }), error => error.code === 'confirmation_invalid' && error.status === 409);
    await assert.rejects(() => subject.service.deleteLegacy('team-b', { confirmed: true, commandId: 'del-other', confirmationToken: token }), error => error.code === 'confirmation_invalid');
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/migration']), before);
    subject.clock += 501;
    await assert.rejects(() => subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-expired', confirmationToken: token }), error => error.code === 'confirmation_expired' && error.status === 409);
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/migration']), before);
    const refreshed = await subject.service.getStatus('team-a');
    const receipt = await subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-ok', confirmationToken: refreshed.confirmation.token }, { ownerSessionId: 'owner-a' });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.executed, true);
    assert.equal(receipt.partial, false);
    assert.deepEqual([...receipt.deleted].sort(), ['tasks.archived.jsonl', 'tasks.jsonl', 'tasks.meta.json'].map(name => `.moss-team/${name}`).sort());
    assert.deepEqual(receipt.remaining, []);
    for (const name of ['tasks.jsonl', 'tasks.meta.json', 'tasks.archived.jsonl']) assert.equal(await exists(path.join(root, '.moss-team', name)), false);
    const replay = await subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-ok', confirmationToken: refreshed.confirmation.token });
    assert.equal(replay.replayed, true);
    assert.equal(replay.executed, false);
    assert.deepEqual(replay.deleted, receipt.deleted);
    await assert.rejects(() => subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-replay-new', confirmationToken: refreshed.confirmation.token }), error => error.code === 'confirmation_replayed' && error.status === 409);
    const gone = await subject.service.getStatus('team-a');
    assert.equal(gone.detected, false);
    assert.equal(gone.promptText, null);
    assert.equal(gone.confirmation, null);
    assert.equal(gone.state.sent, false);
    assert.equal(gone.state.promptedAtMs, null);
    await assert.rejects(() => subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-after-gone', confirmationToken: refreshed.confirmation.token }), error => error.code === 'confirmation_invalid');
    const audit = await fs.readFile(path.join(root, '.moss-team', 'migration', 'audit.jsonl'), 'utf8');
    assert.match(audit, /delete_result/);
    assert.equal(audit.includes(refreshed.confirmation.token), false);
    assert.equal(audit.includes(root), false);
    assert.equal(audit.includes('owner-a'), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M05/M06 stale confirmation refuses every deletion when the allowlist snapshot changes', async () => {
  const root = await mkFixture();
  try {
    await writeOld(root);
    const subject = makeService(root);
    const status = await subject.service.getStatus('team-a');
    await fs.appendFile(path.join(root, '.moss-team', 'tasks.jsonl'), JSON.stringify({ id: 'new-todo', status: 'todo' }) + '\n');
    const changed = await snapshotFiles(root, ['.moss-team/migration']);
    await assert.rejects(() => subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-stale', confirmationToken: status.confirmation.token }), error => error.code === 'confirmation_stale' && error.status === 409);
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/migration']), changed);
    const refreshed = await subject.service.getStatus('team-a');
    assert.equal(refreshed.unfinishedCount, 3);
    assert.notEqual(refreshed.scanRevision, status.scanRevision);
    const receipt = await subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-fresh', confirmationToken: refreshed.confirmation.token });
    assert.equal(receipt.ok, true);
    assert.equal((await subject.service.getStatus('team-a')).detected, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M05/M06/M07 mixed fixture deletion removes only the three allowlisted files plus explicitly confirmed old backup; every other byte remains identical', async () => {
  const root = await mkFixture();
  try {
    const dir = await writeOld(root, { backup: OLD_BACKUP_BODY });
    const extras = {
      'dsh-moss-team.sqlite': 'NEW-SQLITE-CONTENT',
      'dsh-moss-team.sqlite-wal': 'NEW-WAL-CONTENT',
      'dsh-moss-team.sqlite-shm': 'NEW-SHM-CONTENT',
      'state/old-state.json': 'OLD-STATE-CONTENT',
      'config.json': 'OLD-CONFIG-CONTENT',
      'roster.json': 'OLD-ROSTER-CONTENT',
      'roster.md': 'OLD-ROSTER-MD',
      'events.jsonl': '{"type":"old-event-secret"}\n',
      'tasks.jsonl.bak-20260101T000000Z': OLD_TASKS,
      'tasks.meta.json.bak-not-confirmed': OLD_META,
      'attachments/legacy.bin': 'ATTACHMENT-BYTES',
      'attachments/tasks.jsonl': OLD_TASKS,
      'materials/material.md': 'MATERIAL-BYTES',
      'tasks/m0/output.md': 'TASK-ARTIFACT-BYTES',
      'exports/legacy.md': 'EXPORTED-USER-DATA',
    };
    for (const [name, body] of Object.entries(extras)) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), body);
    }
    await fs.writeFile(path.join(root, 'root-user-file.txt'), 'ROOT-USER-BYTES');
    const allowlist = ['.moss-team/tasks.jsonl', '.moss-team/tasks.meta.json', '.moss-team/tasks.archived.jsonl', `.moss-team/${OLD_BACKUP}`];
    const beforeAll = await snapshotFiles(root, ['.moss-team/migration']);
    const ignoreForCompare = [...allowlist, '.moss-team/migration'];
    const beforeExtras = await snapshotFiles(root, ignoreForCompare);
    const subject = makeService(root, { confirmedLegacyBackups: [OLD_BACKUP] });
    const status = await subject.service.getStatus('team-a');
    assert.equal(status.items.length, 4);
    assert.deepEqual(status.items.map(item => item.path), allowlist);
    assert.ok(status.items.every(item => Number.isInteger(item.sizeBytes) && item.sizeBytes > 0));
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/migration']), beforeAll);
    const sent = await subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-mixed' });
    assert.equal(sent.sent, true);
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/migration']), beforeAll);
    const receipt = await subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-mixed', confirmationToken: status.confirmation.token });
    assert.equal(receipt.ok, true);
    assert.deepEqual([...receipt.deleted].sort(), [...allowlist].sort());
    for (const item of allowlist) assert.equal(await exists(path.join(root, item)), false, item);
    assert.deepEqual(await snapshotFiles(root, ignoreForCompare), beforeExtras);
    for (const name of ['dsh-moss-team.sqlite', 'dsh-moss-team.sqlite-wal', 'dsh-moss-team.sqlite-shm', 'attachments/tasks.jsonl', 'tasks.jsonl.bak-20260101T000000Z']) {
      assert.equal(await fileHash(path.join(dir, name)), beforeExtras[`.moss-team/${name}`], name);
    }
    assert.equal(await fileHash(path.join(root, 'root-user-file.txt')), beforeExtras['root-user-file.txt']);
    const after = await subject.service.getStatus('team-a');
    assert.equal(after.detected, false);
    assert.equal(after.newDatabaseDetected, true);
    const stateText = await fs.readFile(path.join(dir, 'migration', 'state.json'), 'utf8');
    const auditText = await fs.readFile(path.join(dir, 'migration', 'audit.jsonl'), 'utf8');
    assert.equal(stateText.includes('OLD-SECRET'), false);
    assert.equal(auditText.includes('OLD-SECRET'), false);
    assert.equal(stateText.includes('NEW-SQLITE-CONTENT'), false);
    assert.equal(auditText.includes(root), false);
    assert.equal(stateText.includes(status.confirmation.token), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M06 partial deletion reports safe reasons/remaining list, keeps non-allowlisted bytes, replays idempotently and retries the remainder', async () => {
  const root = await mkFixture();
  try {
    const dir = await writeOld(root);
    await fs.writeFile(path.join(dir, 'dsh-moss-team.sqlite'), 'NEW-DB-UNTOUCHED');
    const extrasBefore = await snapshotFiles(root, ['.moss-team/tasks.jsonl', '.moss-team/tasks.meta.json', '.moss-team/tasks.archived.jsonl', '.moss-team/migration']);
    let failMeta = true;
    let unlinkCalls = 0;
    const subject = makeService(root, {
      deleteFile: async target => {
        unlinkCalls += 1;
        if (path.basename(target) === 'tasks.meta.json' && failMeta) throw Object.assign(new Error(`EACCES ${target}`), { code: 'EACCES' });
        return fs.unlink(target);
      },
    });
    const status = await subject.service.getStatus('team-a');
    const partial = await subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-partial', confirmationToken: status.confirmation.token });
    assert.equal(partial.ok, false);
    assert.equal(partial.partial, true);
    assert.equal(partial.executed, true);
    assert.deepEqual([...partial.deleted].sort(), ['.moss-team/tasks.jsonl', '.moss-team/tasks.archived.jsonl'].sort());
    assert.equal(partial.failed.length, 1);
    assert.equal(partial.failed[0].path, '.moss-team/tasks.meta.json');
    assert.equal(partial.failed[0].code, 'permission_denied');
    assert.equal(partial.failed[0].retryable, true);
    assert.equal(partial.failed[0].message.includes(root), false);
    assert.deepEqual(partial.remaining.map(item => item.path), ['.moss-team/tasks.meta.json']);
    assert.equal(await exists(path.join(dir, 'tasks.meta.json')), true);
    const replay = await subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-partial', confirmationToken: status.confirmation.token });
    assert.equal(replay.replayed, true);
    assert.equal(replay.executed, false);
    assert.equal(unlinkCalls, 3);
    const mid = await subject.service.getStatus('team-a');
    assert.equal(mid.detected, true);
    assert.equal(mid.unfinishedCount, null);
    assert.equal(mid.promptText, buildMigrationPromptText(null));
    assert.deepEqual(mid.items.map(item => item.path), ['.moss-team/tasks.meta.json']);
    failMeta = false;
    const retried = await subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-remainder', confirmationToken: mid.confirmation.token });
    assert.equal(retried.ok, true);
    assert.equal(retried.partial, false);
    assert.deepEqual(retried.deleted, ['.moss-team/tasks.meta.json']);
    assert.deepEqual(retried.remaining, []);
    assert.equal((await subject.service.getStatus('team-a')).detected, false);
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/tasks.jsonl', '.moss-team/tasks.meta.json', '.moss-team/tasks.archived.jsonl', '.moss-team/migration']), extrasBefore);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M06 concurrent filesystem mutation between scan and unlink is caught by revalidation and junction replacement is never followed', async () => {
  const root = await mkFixture();
  const outside = await mkFixture();
  try {
    const dir = await writeOld(root);
    await fs.writeFile(path.join(outside, 'keep.txt'), 'OUTSIDE-KEEP');
    const outsideBefore = await fileHash(path.join(outside, 'keep.txt'));
    let replaced = false;
    const subject = makeService(root, {
      deleteFile: async target => {
        if (!replaced) {
          replaced = true;
          const meta = path.join(dir, 'tasks.meta.json');
          const saved = path.join(dir, 'tasks.meta.json.moved-race');
          if (process.platform === 'win32') {
            await fs.rename(meta, saved);
            await fs.symlink(outside, meta, 'junction');
          } else {
            await fs.rename(meta, saved);
            await fs.symlink(outside, meta, 'dir');
          }
        }
        return fs.unlink(target);
      },
    });
    const status = await subject.service.getStatus('team-a');
    const receipt = await subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-race', confirmationToken: status.confirmation.token });
    assert.equal(receipt.ok, false);
    assert.equal(receipt.partial, true);
    assert.equal(receipt.failed.length, 1);
    assert.equal(receipt.failed[0].path, '.moss-team/tasks.meta.json');
    assert.equal(receipt.failed[0].code, 'unsafe_entry');
    assert.equal(await fileHash(path.join(outside, 'keep.txt')), outsideBefore);
    assert.equal((await fs.lstat(path.join(dir, 'tasks.meta.json'))).isSymbolicLink(), true);
    assert.equal(await exists(path.join(dir, 'tasks.meta.json.moved-race')), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('audit preflight failure refuses prompt and deletion before any side effect', async () => {
  const root = await mkFixture();
  try {
    await writeOld(root);
    const failFs = { ...fsp, appendFile: async () => { throw Object.assign(new Error('disk denied'), { code: 'EACCES' }); } };
    const subject = makeService(root, { fsOps: failFs });
    const status = await subject.service.getStatus('team-a');
    assert.equal(status.detected, true);
    assert.equal(status.confirmation.token.length, 43);
    const before = await snapshotFiles(root, ['.moss-team/migration']);
    await assert.rejects(() => subject.service.sendPrompt('team-a', { confirmed: true, commandId: 'cmd-audit-fail' }), error => error.code === 'audit_unavailable' && error.status === 503);
    assert.equal(subject.fake.calls.length, 0);
    await assert.rejects(() => subject.service.deleteLegacy('team-a', { confirmed: true, commandId: 'del-audit-fail', confirmationToken: status.confirmation.token }), error => error.code === 'audit_unavailable' && error.status === 503);
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/migration']), before);
    assert.equal((await subject.service.getStatus('team-a')).detected, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('migration plugin registers only the three frozen routes and enforces owner admission, same-origin CSRF, JSON, bounds and team whitelist', async () => {
  const root = await mkFixture();
  try {
    await writeOld(root);
    const fake = fakeHost();
    const mounted = await mountPlugin({ resolveWorkspaceRoot: () => root, resolveLeaderSessionId: () => 'leader-session', sessionController: fake.controller, allowedTeams: ['team-a'] });
    assert.deepEqual(mounted.registered.sort(), Object.values(MIGRATION_ROUTES).sort());
    assert.equal(mounted.registered.length, 3);
    const statusRoute = mounted.routes.get(MIGRATION_ROUTES.status);
    const promptRoute = mounted.routes.get(MIGRATION_ROUTES.prompt);
    const deleteRoute = mounted.routes.get(MIGRATION_ROUTES.delete);
    const statusRes = await invoke(statusRoute, makeRequest(`${MIGRATION_ROUTES.status}?teamId=team-a`));
    assert.equal(statusRes.status, 200);
    const status = statusRes.json();
    assert.equal(status.detected, true);
    assert.equal(fake.calls.length, 0);
    const token = status.confirmation.token;
    assert.equal(statusRes.headers['cache-control'], 'no-store');
    assert.equal(JSON.stringify(status).includes(root), false);
    assert.equal(/ownerToken|panelToken|adapterToken|authorization/i.test(JSON.stringify(status)), false);
    const agent = await invoke(deleteRoute, makeRequest(`${MIGRATION_ROUTES.delete}?teamId=team-a`, { method: 'POST', headers: { ...MUTATION, cookie: 'agent' }, body: JSON.stringify({ confirmed: true, commandId: 'agent-del', confirmationToken: token }) }));
    assert.equal(agent.status, 403);
    assert.equal(agent.body, 'forbidden');
    const rejected = await invoke(statusRoute, makeRequest(`${MIGRATION_ROUTES.status}?teamId=team-a`, { headers: { host: '127.0.0.1:3080', cookie: 'nope' } }));
    assert.equal(rejected.status, 403);
    assert.equal(rejected.body, 'forbidden');
    assert.equal((await invoke(statusRoute, makeRequest(`${MIGRATION_ROUTES.status}?teamId=team-b`))).status, 403);
    const validPromptBody = JSON.stringify({ confirmed: true, commandId: 'cmd-csrf' });
    const noOrigin = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'POST', headers: { ...LOOPBACK, 'content-type': 'application/json' }, body: validPromptBody }));
    assert.equal(noOrigin.status, 403);
    assert.equal(noOrigin.json().error.code, 'csrf_origin_required');
    const badOrigin = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'POST', headers: { ...MUTATION, origin: 'http://evil.example' }, body: validPromptBody }));
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json().error.code, 'invalid_origin');
    const badHost = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'POST', headers: { ...MUTATION, host: 'evil.example' }, body: validPromptBody }));
    assert.equal(badHost.status, 403);
    assert.equal(badHost.json().error.code, 'invalid_host');
    const crossSite = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'POST', headers: { ...MUTATION, 'sec-fetch-site': 'cross-site' }, body: validPromptBody }));
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.json().error.code, 'csrf_denied');
    const badType = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'POST', headers: { ...MUTATION, 'content-type': 'text/plain' }, body: validPromptBody }));
    assert.equal(badType.status, 415);
    assert.equal(badType.json().error.code, 'unsupported_media_type');
    const wrongMethod = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'GET' }));
    assert.equal(wrongMethod.status, 405);
    const encoded = await invoke(deleteRoute, makeRequest('/moss-team/client/migration/%2e%2e/delete?teamId=team-a', { method: 'POST', headers: MUTATION, body: '{}' }));
    assert.equal(encoded.status, 400);
    assert.equal(encoded.json().error.code, 'invalid_path');
    const extraQuery = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a&extra=1`, { method: 'POST', headers: MUTATION, body: validPromptBody }));
    assert.equal(extraQuery.status, 400);
    assert.equal(extraQuery.json().error.code, 'invalid_query');
    const duplicateQuery = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a&teamId=team-b`, { method: 'POST', headers: MUTATION, body: validPromptBody }));
    assert.equal(duplicateQuery.status, 400);
    const dotted = await invoke(statusRoute, makeRequest(`${MIGRATION_ROUTES.status}?teamId=team..a`));
    assert.equal(dotted.status, 400);
    assert.equal(dotted.json().error.code, 'invalid_team');
    for (const body of [
      '{"confirmed":true,"commandId":"c1","teamId":"team-b"}',
      '{"confirmed":true,"commandId":"c1","ownerSessionId":"forged"}',
      '{"confirmed":true,"commandId":"c1","text":"agent injected prompt"}',
      '{"confirmed":true,"commandId":"c1","paths":[".moss-team/tasks.jsonl"]}',
      '{"confirmed":true,"commandId":"c1","extra":true}',
      '{}',
      '[]',
      '{bad',
    ]) {
      const bad = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'POST', headers: MUTATION, body }));
      assert.equal(bad.status, 400, body);
      assert.equal(bad.json().error.code, 'invalid_request', body);
    }
    const huge = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'POST', headers: MUTATION, body: JSON.stringify({ confirmed: true, commandId: 'c1', pad: 'x'.repeat(20_000) }) }));
    assert.equal(huge.status, 413);
    assert.equal(huge.json().error.code, 'request_too_large');
    assert.equal(fake.calls.length, 0);
    assert.equal(await exists(path.join(root, '.moss-team', 'tasks.jsonl')), true);
    mounted.plugin.state.dispose();
    assert.equal(mounted.routes.size, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('migration plugin performs owner-only prompt and token-confirmed delete; agent/non-owner cannot trigger destructive activity', async () => {
  const root = await mkFixture();
  try {
    await writeOld(root);
    const fake = fakeHost();
    const warnings = [];
    const mounted = await mountPlugin({ resolveWorkspaceRoot: () => root, resolveLeaderSessionId: () => 'leader-session', sessionController: fake.controller, onWarning: code => warnings.push(code) });
    const statusRoute = mounted.routes.get(MIGRATION_ROUTES.status);
    const promptRoute = mounted.routes.get(MIGRATION_ROUTES.prompt);
    const deleteRoute = mounted.routes.get(MIGRATION_ROUTES.delete);
    const status = (await invoke(statusRoute, makeRequest(`${MIGRATION_ROUTES.status}?teamId=team-a`))).json();
    const before = await snapshotFiles(root, ['.moss-team/migration']);
    const unconfirmed = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'POST', headers: MUTATION, body: JSON.stringify({ confirmed: false, commandId: 'cmd-1' }) }));
    assert.equal(unconfirmed.status, 400);
    assert.equal(unconfirmed.json().error.code, 'confirm_required');
    assert.equal(fake.calls.length, 0);
    const sent = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'POST', headers: { ...MUTATION, cookie: 'owner-b' }, body: JSON.stringify({ confirmed: true, commandId: 'cmd-1' }) }));
    assert.equal(sent.status, 200);
    assert.equal(sent.json().sent, true);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].request.content.length, 1);
    assert.equal(fake.calls[0].request.content[0].type, 'text');
    assert.equal(fake.calls[0].request.mode, 'queue');
    assert.equal(fake.calls[0].request.sessionId, 'leader-session');
    assert.equal(sent.json().promptText, undefined);
    assert.equal(sent.body.includes(root), false);
    assert.equal(sent.body.includes('OLD-SECRET'), false);
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/migration']), before);
    const agentDelete = await invoke(deleteRoute, makeRequest(`${MIGRATION_ROUTES.delete}?teamId=team-a`, { method: 'POST', headers: { ...MUTATION, cookie: 'agent' }, body: JSON.stringify({ confirmed: true, commandId: 'agent-del', confirmationToken: status.confirmation.token }) }));
    assert.equal(agentDelete.status, 403);
    const nonOwnerPrompt = await invoke(promptRoute, makeRequest(`${MIGRATION_ROUTES.prompt}?teamId=team-a`, { method: 'POST', headers: { ...MUTATION, cookie: 'nope' }, body: JSON.stringify({ confirmed: true, commandId: 'cmd-nope' }) }));
    assert.equal(nonOwnerPrompt.status, 403);
    assert.equal(fake.calls.length, 1);
    const deleteWrong = await invoke(deleteRoute, makeRequest(`${MIGRATION_ROUTES.delete}?teamId=team-a`, { method: 'POST', headers: MUTATION, body: JSON.stringify({ confirmed: true, commandId: 'del-wrong', confirmationToken: 'B'.repeat(43) }) }));
    assert.equal(deleteWrong.status, 409);
    assert.equal(deleteWrong.json().error.code, 'confirmation_invalid');
    assert.deepEqual(await snapshotFiles(root, ['.moss-team/migration']), before);
    const deleted = await invoke(deleteRoute, makeRequest(`${MIGRATION_ROUTES.delete}?teamId=team-a`, { method: 'POST', headers: MUTATION, body: JSON.stringify({ confirmed: true, commandId: 'del-owner', confirmationToken: status.confirmation.token }) }));
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json().ok, true);
    assert.equal(deleted.json().executed, true);
    assert.equal(await exists(path.join(root, '.moss-team', 'tasks.jsonl')), false);
    const gone = (await invoke(statusRoute, makeRequest(`${MIGRATION_ROUTES.status}?teamId=team-a`))).json();
    assert.equal(gone.detected, false);
    assert.equal(gone.promptText, null);
    const audit = await fs.readFile(path.join(root, '.moss-team', 'migration', 'audit.jsonl'), 'utf8');
    assert.equal(audit.includes('owner-b'), false);
    assert.equal(audit.includes(status.confirmation.token), false);
    assert.equal(JSON.stringify(warnings).includes(status.confirmation.token), false);
    mounted.plugin.state.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('M09 surface exposes no importer, old label mapping, legacy routes or migration tool aliases', async () => {
  const root = await mkFixture();
  try {
    await writeOld(root);
    const service = createMigrationService({ resolveWorkspaceRoot: () => root, resolveLeaderSessionId: () => 'leader-session' });
    assert.deepEqual(Object.keys(service).sort(), ['deleteLegacy', 'getStatus', 'sendPrompt']);
    assert.deepEqual(Object.keys(MIGRATION_ROUTES).sort(), ['delete', 'prompt', 'status']);
    assert.equal(Object.values(MIGRATION_ROUTES).every(route => route.startsWith('/moss-team/client/migration/')), true);
    for (const name of FIXED_TOOL_NAMES) {
      assert.equal(/migrat|legacy|import_old|label_map/i.test(name), false, name);
    }
    const mounted = await mountPlugin({ resolveWorkspaceRoot: () => root });
    assert.deepEqual(mounted.registered.sort(), Object.values(MIGRATION_ROUTES).sort());
    assert.equal(mounted.registered.some(route => /import|legacy|label|alias|debug|sense/i.test(route)), false);
    mounted.plugin.state.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
