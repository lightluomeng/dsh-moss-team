import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const legacy = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));

test('m361.3 legacy client renders a claim notice dock over the session input when pending_claim is reported', () => {
  assert.ok(legacy.includes('function WorkspaceClaimNoticeDock({ sessionId, useSessions })'));
  assert.ok(legacy.includes('const preset = useSessions((state) => presetOfSessionState(state, sessionId));'));
  assert.ok(legacy.includes('enabled: preset === "moss-team"'));
  assert.ok(legacy.includes('bottom:auto;z-index:30;align-content:center;'));
  assert.ok(legacy.includes('ResizeObserver(sync)'));
  assert.ok(legacy.includes('background:#7c3aed;color:#fff;'));
  assert.ok(legacy.includes('background:#6d28d9'));
  assert.ok(legacy.includes('border:1px solid var(--dsw-alias-border-l2,#d9d9d9);border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary);'));
  assert.ok(legacy.includes('id: "moss-claim-notice"'));
  assert.ok(legacy.includes('order: 6'));
  assert.ok(legacy.includes('fetch(`/workspace-team/claim-state?sessionId=${encodeURIComponent(sessionId)}`'));
  assert.ok(legacy.includes('此目录有未接手的面板，是否接手？'));
  assert.ok(legacy.includes('data-moss-claim-notice'));
  assert.ok(legacy.includes('data-moss-claim-takeover'));
  assert.ok(legacy.includes('data-moss-claim-dismiss'));
  assert.ok(legacy.includes('fetch("/workspace-team/claim", { method: "POST"'));
  assert.ok(legacy.includes('moss.claim.dismissed:'));
});

test('m361.3 claim notice dock is recorded as a replayable copy patch', () => {
  const patch = manifest.patches.find(item => item.id === 'm361.3-workspace-claim-notice-dock');
  assert.ok(patch);
  assert.equal(patch.edits.length, 2);
  assert.equal(patch.edits.every(edit => edit.occurrences === 1), true);
  assert.equal(manifest.patches.length, 57);
});

test('m361.4 claim prompt is shown inside an already opened MOSS panel for unbound team sessions', () => {
  assert.ok(legacy.includes('function SessionPanelBody({ sessionId, store, cooperativeRootId = undefined })'));
  assert.ok(legacy.includes('data-moss-claim-panel'));
  assert.ok(legacy.includes('data-moss-claim-panel-takeover'));
  assert.ok(legacy.includes('data-moss-claim-panel-dismiss'));
  assert.ok(legacy.includes('接手后由当前会话继续使用该面板；不接手则为当前会话新建独立面板。'));
  assert.ok(legacy.includes('data-moss-claim-panel-wrap'));
  assert.ok(legacy.includes('useSessions: slotProps?.useSessions'));
  assert.ok(!legacy.includes('协同模式状态读取失败：当前会话尚未绑定'));
});
