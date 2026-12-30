import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replayCopyPatches, verifyCopyPatchManifest } from '../dsh-ui/replay-copy-patches.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.join(here, '..');
const productPath = path.join(nodeDir, 'dsh-ui', 'legacy-client.js');
const manifestPath = path.join(nodeDir, 'dsh-ui', 'copy-patches.json');
const baselinePath = 'D:/DEV/yunshu-station/Copilots/dsh-plugins/dsh-moss-team/ui/lib/client.js';
const EXPECTED_BASELINE_SHA256 = 'c02d6a4068e6ec9c89d90c0ca5786f5407dcc14ba69b589f11715fcc462eb45c';
const EXPECTED_PRODUCT_SHA256 = '9b8c88d388cc749298de0ccc26ed22d91a97323de1e810984d976a124f39a43d';

test('m245 synced accepted m233+m234 UI into vendored legacy client via approved copy-patch replay', () => {
  const product = fs.readFileSync(productPath);
  const productText = product.toString('utf8');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./client'], './legacy-client.js');
  assert.equal(manifest.product, 'node/dsh-ui/legacy-client.js');
  assert.equal(manifest.originalSha256, EXPECTED_BASELINE_SHA256);
  assert.equal(manifest.originalBytes, 897943);
  assert.equal(manifest.patchedSha256, EXPECTED_PRODUCT_SHA256);
  assert.equal(manifest.patchedBytes, 950100);
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(product).digest('hex'));
  assert.equal(manifest.patchedBytes, product.length);
  assert.equal(manifest.patches.length, 34);
  assert.equal(manifest.patches.reduce((total, patch) => total + patch.edits.length, 0), 128);
  assert.deepEqual(manifest.patches.map((item) => item.occurrences), [4, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  assert.deepEqual(manifest.patches.map((item) => item.id), [
    'ttl-and-tag-library-take-effect-without-restart',
    'settings-restart-note-truthful-effective-vs-stored-only',
    'dsh-rc4-input-activity-registration-fallback',
    'dsh-rc4-team-preset-visibility-fallback',
    'settings-sync-overwrite-capability-gate',
    'reset-menu-unavailable-accurate-reason',
    'rc4-model-directory-scope-injection',
    'm297-empty-board-state',
    'm300-delay-warning',
    'm301-collapsed-inline-note',
    'm307-migration-notice-in-input-dock',
    'm320-settings-match-effective-fields',
    'm298-constraint-rule-toggles',
    'm303-reset-gate-reason-from-state',
    'm324-leader-mode-commander-option-reset',
    'm327-migration-notice-overlay-input',
    'm327-migration-notice-overlay-polish',
    'm327-migration-notice-one-line',
    'm327-migration-notice-two-line-centered',
    'm328-settings-empty-groups-and-bugreport',
    'm327-migration-notice-team-preset-only',
    'm332-sidebar-right-team-preset-gate',
    'm332-reset-menu-team-preset-gate',
    'm332-constraint-rule-session-id',
    'm332-settings-section-global',
    'm332-migration-notice-trailing-inset',
    'm331-constraint-rule-description-and-prompt',
    'm333-scenario-user-completion',
    'm337-migration-notice-full-card-redesign',
    'm348-discussion-cleanup-note-toggle',
    'm351-discussion-action-focus-note',
    'm352-discussion-panel-overlay',
    'm353-discussion-draft-autosave',
    'm350-discuss-open-signal',
  ]);
  assert.deepEqual(manifest.patches.map((item) => item.edits.length), [1, 1, 1, 1, 4, 1, 2, 4, 5, 10, 3, 4, 3, 1, 1, 5, 1, 1, 1, 4, 7, 4, 3, 1, 3, 3, 3, 7, 6, 11, 8, 10, 6, 2]);
  assert.equal(manifest.patches.slice(0, 2).every((item) => item.textOnly === true), true);
  assert.equal(manifest.patches.slice(2).every((item) => item.textOnly === false), true);
  for (const marker of ['DISCUSSION_ACTION_HINTS', 'discussionOtherDescriptionOf', 'discussionActionHintOf', 'data-moss-discussion-action', '"data-moss-discussion-action": "other"', 'data-moss-discussion-action-selected', 'discussionDraftAnswerTextOf', 'discussionDraftAutoCollapseOf', '其他：预设选项之外，可在补充说明中写明。', '选择其他、剔除、搁置或解释，查看对应说明。', 'status !== "pending" ? h("span", { "data-moss-discussion-item-state-label": status }', '[data-moss-discussion-item-head]{display:flex;align-items:flex-start;gap:8px;flex-wrap:nowrap;min-width:0}', '[data-moss-discussion-item-title]{flex:1 1 0;min-width:0;margin:0;font-size:14px;line-height:20px;font-weight:600;overflow-wrap:anywhere}', 'data-moss-discussion-item-state-label']) {
    assert.equal(productText.includes(marker), true, 'synced vendored UI missing m233 marker: ' + marker);
  }
  for (const marker of ['taskUserErrorTextOf', 'TASK_ERROR_TEXT', '任务列表暂时无法读取，请稍后重试', '操作未完成，请稍后重试', '无法连接任务服务，请稍后重试', '任务服务暂时不可用，请稍后重试', 'rawText.toLowerCase().includes("audit")', 'lowerCode.includes("audit")', 'data-moss-list-error', 'data-moss-list-retry', 'data-moss-soft-error', 'data-moss-soft-retry', 'data-moss-error-code', 'data-moss-error-raw', 'refreshSoft', 'explicitRefreshInFlight', 'retryInFlightRef', 'refreshTriggerRef', 'softRetrying', 'aria-busy', '重试中…', 'aria-label": "任务面板内容区"', 'data-moss-drawer-error', 'data-moss-action-error', 'data-moss-events-error', '"data-moss-list-error": true, "data-moss-error-code"', 'role: "alert", tabIndex: -1, "data-moss-list-error": true']) {
    assert.equal(productText.includes(marker), true, 'synced vendored UI missing m234 marker: ' + marker);
  }
  assert.equal(productText.includes('列表读取失败：${error}'), false, 'raw list error concatenation must be removed');
  for (const removed of ['正在读取讨论板…', '正在刷新讨论板…', 'data-moss-discussion-loading', 'data-moss-discussion-refreshing', 'data-moss-discussion-other-toggle', 'data-moss-discussion-other-text']) {
    assert.equal(productText.includes(removed), false, 'synced vendored UI retains retired m224/m233 marker: ' + removed);
  }
  for (const marker of ['data-moss-discussion-note-edit', 'data-moss-discussion-collapsed-note', 'data-moss-discussion-collapsed-note-summary', 'itemNoteRefs', '编辑补充说明', '补写补充说明', 'request.kind === "note"']) {
    assert.equal(productText.includes(marker), true, 'synced vendored UI missing m129.84 note-edit marker: ' + marker);
  }
  if (fs.existsSync(baselinePath)) {
    const baseline = fs.readFileSync(baselinePath, 'utf8');
    assert.equal(crypto.createHash('sha256').update(baseline).digest('hex'), EXPECTED_BASELINE_SHA256);
    assert.equal(Buffer.byteLength(baseline, 'utf8'), manifest.originalBytes);
    const proof = verifyCopyPatchManifest(baseline, manifest);
    assert.deepEqual(proof, { bytes: manifest.patchedBytes, sha256: manifest.patchedSha256, patches: 34, edits: 128 });
    assert.equal(replayCopyPatches(baseline, manifest), productText);
  }
});
