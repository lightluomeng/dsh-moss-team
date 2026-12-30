import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');

test('m307 migration notice: the floating body overlay is gone from the gate; the notice lives in the conversation input overlay', () => {
  const gate = fs.readFileSync(path.join(nodeDir, 'client-gate-entry.js'), 'utf8');
  for (const forbidden of ['data-moss-migration-notice', 'data-moss-migration-send', '/moss-team/client/migration/notice', 'refreshMigrationNotice', 'migrationState']) {
    assert.equal(gate.includes(forbidden), false, 'gate must not own the migration overlay: ' + forbidden);
  }
  assert.equal(gate.includes('document.body.appendChild'), false);
  const product = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(Buffer.from(product, 'utf8')).digest('hex'));
  const patch = manifest.patches.find(item => item.id === 'm307-migration-notice-in-input-dock');
  assert.ok(patch, 'm307 patch entry must exist');
  assert.equal(patch.textOnly, false);
  assert.equal(patch.edits.length, 3);
  for (const marker of [
    'function MigrationNoticeDock({ sessionId, useSessions })',
    'const preset = useSessions((state) => presetOfSessionState(state, sessionId));',
    'return h(MigrationNoticeDockBody, { sessionId, enabled: preset === "moss-team" });',
    'if (!sessionId || enabled !== true) { setState({ phase: "idle", round: null, sending: false, sentRound: null, status: "", error: null }); return undefined; }',
    'if (!sessionId || enabled !== true || state.phase !== "shown") return null;',
    '`/moss-team/client/migration/notice?sessionId=${encodeURIComponent(sessionId)}`',
    'body: JSON.stringify({ round, sessionId })',
    '"data-moss-migration-surface": "input-overlay"',
    '"data-moss-migration-session": sessionId',
    'slots.inject("conversation.input.overlay", function* () {',
    'id: "moss-migration-notice",',
    'inject: (sessionId) => ({ sessionId: typeof sessionId === "string" ? sessionId : null })',
    'h(MigrationNoticeDock, { sessionId: slotProps?.sessionId ?? null, useSessions: slotProps?.useSessions })',
  ]) assert.equal(product.includes(marker), true, 'missing input-dock notice marker: ' + marker);
  const unified = fs.readFileSync(path.join(nodeDir, 'client-unified.js'), 'utf8');
  for (const marker of ['MigrationNoticeDock', 'conversation.input.overlay', 'data-moss-migration-surface']) {
    assert.equal(unified.includes(marker), true, 'unified client missing: ' + marker);
  }
});

test('m307 migration notice: server notice source is session-scoped and treats an existing new-format board as not legacy', () => {
  const notice = fs.readFileSync(path.join(nodeDir, 'adapter', 'migration-notice.js'), 'utf8');
  for (const marker of [
    "unresolved('session_required')",
    'const root = await resolveWorkspaceRoot(sessionId);',
    "reason: 'no_active_legacy'",
    "scan.countKnown === true && scan.unfinishedCount === 0",
    "const parseSessionId = (raw) =>",
    "if (!sessionId) { sendError(res, 400, 'invalid_request', '缺少有效的 sessionId，迁移提示未发送', false); return; }",
  ]) assert.equal(notice.includes(marker), true, 'missing scoped notice server marker: ' + marker);
  assert.equal(notice.includes('writeFile'), false);
  assert.equal(notice.includes('appendFile'), false);
  const host = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
  const start = host.indexOf('const resolveNoticeWorkspace = async (sessionId) => {');
  const end = host.indexOf('if (typeof webServer?.register === \'function\' && config.migrationNotice !== false) {', start);
  assert.equal(start > 0 && end > start, true);
  const resolver = host.slice(start, end);
  assert.equal(resolver.includes('sessionId'), true);
  assert.equal(resolver.includes('listManagedLeaders'), false, 'notice resolver must not fall back to any managed leader workspace');
  assert.equal(resolver.includes('readSessionWorkspace(sessionId'), true);
});
