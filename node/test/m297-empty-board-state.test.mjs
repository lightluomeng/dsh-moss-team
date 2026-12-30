import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replayCopyPatches } from '../dsh-ui/replay-copy-patches.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const productPath = path.join(nodeDir, 'dsh-ui', 'legacy-client.js');
const manifestPath = path.join(nodeDir, 'dsh-ui', 'copy-patches.json');

test('m297 empty board state: vendored panel hides zero-count filters and renders a calm empty state with guidance', () => {
  const product = fs.readFileSync(productPath, 'utf8');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(Buffer.from(product, 'utf8')).digest('hex'));
  assert.equal(manifest.patchedBytes, Buffer.byteLength(product, 'utf8'));
  const patch = manifest.patches.find(item => item.id === 'm297-empty-board-state');
  assert.ok(patch, 'm297 patch entry must exist');
  assert.equal(patch.textOnly, false);
  assert.equal(patch.edits.length, 4);
  for (const edit of patch.edits) {
    assert.equal(typeof edit.id, 'string');
    assert.equal(edit.occurrences, 1);
    assert.equal(product.includes(edit.new), true, 'patched product must contain: ' + edit.id);
    assert.equal(product.includes(edit.old), false, 'pre-patch text must be gone: ' + edit.id);
  }
  for (const marker of [
    '"data-moss-empty-kind": boardEmpty ? "board" : "filter"',
    '"data-moss-empty-icon": true',
    '"data-moss-empty-title": true',
    '"data-moss-empty-hint": true',
    'message: "还没有任务", hint: "在团队模式会话里对 leader 说明要做什么；leader 建好任务后会出现在这里。"',
    'message: "当前筛选下没有任务", hint: "切换或清除筛选可以看到其它任务。", onClear: clearEmptyFilter',
    'nodes.length === 0 && !actionError ? null : h(',
    'nodes.length === 0 ? null : h(',
  ]) assert.equal(product.includes(marker), true, 'missing empty-state marker: ' + marker);
  assert.equal(product.includes('message: nodes.length === 0 ? "暂无任务" : "当前筛选下没有任务"'), false);
  assert.equal(product.includes('h("div", null, message)'), false);
  const baseline = 'D:/DEV/yunshu-station/Copilots/dsh-plugins/dsh-moss-team/ui/lib/client.js';
  if (fs.existsSync(baseline)) {
    const replayed = replayCopyPatches(fs.readFileSync(baseline, 'utf8'), manifest);
    assert.equal(replayed, product);
  }
});
