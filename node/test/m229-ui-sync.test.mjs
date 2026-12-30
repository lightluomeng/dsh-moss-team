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

test('m229 synced m224 discussion UI into vendored legacy client via approved copy-patch replay', () => {
  const product = fs.readFileSync(productPath);
  const productText = product.toString('utf8');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./client'], './legacy-client.js');
  assert.equal(manifest.product, 'node/dsh-ui/legacy-client.js');
  assert.equal(manifest.originalSha256, 'c02d6a4068e6ec9c89d90c0ca5786f5407dcc14ba69b589f11715fcc462eb45c');
  assert.equal(manifest.originalBytes, 897943);
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(product).digest('hex'));
  assert.equal(manifest.patchedBytes, product.length);
  assert.equal(manifest.patches.length, 58);
  assert.deepEqual(manifest.patches.map((item) => item.occurrences), [4, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  for (const marker of ['DISCUSSION_ACTION_HINTS', 'discussionActionHintOf', 'discussionDraftAnswerTextOf', 'discussionDraftAutoCollapseOf', 'data-moss-discussion-item-collapsed', 'data-moss-discussion-action-selected', 'moss-discussion-badge-breathe', 'scrollIntoView({ block: "nearest", inline: "nearest" })']) {
    assert.equal(productText.includes(marker), true, 'synced vendored UI missing m224 marker: ' + marker);
  }
  for (const removed of ['正在读取讨论板…', '正在刷新讨论板…', 'data-moss-discussion-loading', 'data-moss-discussion-refreshing']) {
    assert.equal(productText.includes(removed), false, 'synced vendored UI retains retired loading text/marker: ' + removed);
  }
  if (fs.existsSync(baselinePath)) {
    const baseline = fs.readFileSync(baselinePath, 'utf8');
    const proof = verifyCopyPatchManifest(baseline, manifest);
    assert.deepEqual(proof, { bytes: manifest.patchedBytes, sha256: manifest.patchedSha256, patches: 57, edits: 189 });
    assert.equal(replayCopyPatches(baseline, manifest), productText);
    assert.equal(crypto.createHash('sha256').update(baseline).digest('hex'), manifest.originalSha256);
    assert.equal(Buffer.byteLength(baseline, 'utf8'), manifest.originalBytes);
  }
});
