import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
const legacyBytes = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'));
const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));

test('m352 discussion board renders as an in-panel overlay dialog styled like the attachment viewer', () => {
  assert.ok(source.includes('[data-moss-discussion-overlay]{position:absolute;inset:8px;z-index:10030;'));
  assert.equal(source.includes('[data-moss-discussion-overlay]{position:fixed;inset:0;z-index:10090;'), false);
  assert.ok(source.includes('[data-moss-discussion-dialog]{flex:1 1 auto;width:100%;max-height:100%;height:100%;'));
  assert.equal(source.includes('width:min(720px,calc(100vw - 24px))'), false);
  assert.equal(source.includes('width:calc(100vw - 16px);max-height:calc(100dvh - 16px)'), false);
  assert.equal(source.includes('width:calc(100vw - 12px);max-height:calc(100dvh - 12px)'), false);
  assert.ok(source.includes('[data-moss-discussion-overlay]{inset:4px}'));
  assert.ok(source.includes('[data-moss-discussion-overlay]{inset:3px}'));
  assert.ok(source.includes('[data-moss-discussion-close]{flex:0 0 auto;width:44px;height:44px;'));
  assert.equal(source.includes('onMouseDown: (event) => { if (event?.target === event?.currentTarget) onClose?.(); }'), false);
  assert.equal(source.includes('createPortal(overlayNode, document.body)'), false);
  assert.ok(source.includes('\t\t\treturn overlayNode;\n\t\t}\n\n\t\tfunction SummaryView(props) {'));
});

test('m352 summary view yields the panel to the discussion overlay and exposes the programmable open event', () => {
  assert.ok(source.includes('const discussionOverlayOpen = discussionOpen === true && cooperativeAvailable === true && Boolean(cooperativeSession);'));
  assert.ok(source.includes('const basePanelStyle = (attachmentViewerOpen || discussionOverlayOpen)'));
  assert.ok(source.includes('"data-moss-discussion-open": discussionOverlayOpen ? "true" : undefined,'));
  assert.ok(source.includes('"aria-hidden": attachmentViewerOpen || settingsOpen || discussionOverlayOpen ? "true" : undefined, inert: attachmentViewerOpen || settingsOpen || discussionOverlayOpen ? "" : undefined'));
  assert.ok(source.includes('window.addEventListener("moss:discussion-open", onOpenDiscussionEvent);'));
  assert.ok(source.includes('window.removeEventListener("moss:discussion-open", onOpenDiscussionEvent);'));
  assert.ok(source.includes('const onOpenDiscussionEvent = () => { if (!cooperativeAvailable || !cooperativeSession) return; setDiscussionOpen(true); };'));
  assert.ok(source.includes('}, [cooperativeAvailable, cooperativeSession]);'));
});

test('m352 copy-patch manifest pins the panel overlay patch and the patched legacy hash', () => {
  const last = manifest.patches.find(patch => patch.id === 'm352-discussion-panel-overlay');
  assert.equal(last.id, 'm352-discussion-panel-overlay');
  assert.equal(last.edits.length, 10);
  assert.equal(last.edits.some(edit => edit.old === last.old && edit.new === last.new && edit.occurrences === last.occurrences), true);
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(legacyBytes).digest('hex'));
  assert.equal(manifest.patchedBytes, legacyBytes.length);
  assert.equal(manifest.patches.length, 34);
  assert.equal(manifest.patches.reduce((total, patch) => total + patch.edits.length, 0), 128);
});
