import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');

test('m301 collapsed inline note editor: vendored discussion board edits notes in place without expanding or submitting', () => {
  const product = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(Buffer.from(product, 'utf8')).digest('hex'));
  const patch = manifest.patches.find(item => item.id === 'm301-collapsed-inline-note');
  assert.ok(patch, 'm301 patch entry must exist');
  assert.equal(patch.textOnly, false);
  assert.equal(patch.edits.length, 10);
  const m348Present = manifest.patches.some(item => item.id === 'm348-discussion-cleanup-note-toggle');
  const m351Present = manifest.patches.some(item => item.id === 'm351-discussion-action-focus-note');
  for (const edit of patch.edits) {
    if (m348Present && (edit.id === 'discussion-inline-note-collapsed-block' || edit.id === 'discussion-inline-note-css')) continue;
    if (m351Present && edit.id === 'discussion-inline-note-expanded-sync') continue;
    assert.equal(product.includes(edit.new), true, 'patched product must contain: ' + edit.id);
  }
  for (const marker of [
    'const [inlineNoteEdits, setInlineNoteEdits] = React.useState({});',
    'const [inlineNoteErrors, setInlineNoteErrors] = React.useState({});',
    'const itemInlineNoteRefs = React.useRef(new Map());',
    'request.kind === "inline-note" ? itemInlineNoteRefs.current.get(request.dkey)',
    '[collapsed, itemErrors, data, focusTick, inlineNoteEdits]',
    'setInlineNoteEdits({});',
    'const openInlineNoteEdit = (item, dkey) => {',
    'const saveInlineNoteEdit = (item, dkey) => {',
    'const updateInlineNoteEdit = (dkey, value) => {',
    'const dropInlineNoteEdit = (dkey) => {',
    '"data-moss-discussion-collapsed-note-editing": "true"',
    '"data-moss-discussion-collapsed-note-input": item.id',
    '"data-moss-discussion-collapsed-note-save": item.id',
    '"data-moss-discussion-collapsed-note-cancel": item.id',
    '"data-moss-discussion-collapsed-note-error": item.id',
    '（在收起状态下直接编辑）',
    '[data-moss-discussion-collapsed-note-editing="true"]',
    '[data-moss-discussion-collapsed-note-input]',
  ]) assert.equal(product.includes(marker), true, 'missing collapsed inline note marker: ' + marker);

  // editing happens only while collapsed; expanded body untouched
  const collapsedStart = product.indexOf('Object.prototype.hasOwnProperty.call(inlineNoteEdits, dkey)');
  const bodyStart = product.indexOf('isCollapsed ? null : h("div", { id: bodyId, "data-moss-discussion-item-body": item.id },');
  assert.equal(collapsedStart > 0 && bodyStart > collapsedStart, true);
  // saving the inline note only updates the local draft: it must not call the submit path
  const saveStart = product.indexOf('const saveInlineNoteEdit = (item, dkey) => {');
  const saveEnd = product.indexOf('const submitAll = async () => {', saveStart);
  const saveBody = product.slice(saveStart, saveEnd);
  assert.equal(saveBody.includes('updateDraft(item, { note: buffer });'), true);
  assert.equal(saveBody.includes('submitAll('), false);
  assert.equal(saveBody.includes('discussionStore.submit'), false);
  // an unanswered item cannot store a note on its own: the editor keeps the error instead of closing
  assert.equal(saveBody.includes('if (!check.ok) {'), true);
  assert.equal(saveBody.includes('补充说明随决策一起提交'), true);
  // the old expand-and-focus shortcut is replaced by the inline editor
  assert.equal(product.includes('requestFocus({ dkey, kind: "note" });\n\t\t\t\t\t\t\t\t\t\t\t\tsetCollapsed'), false);
  assert.equal(product.includes('openInlineNoteEdit(item, dkey);'), true);
  // expanded textarea stays the source of truth and keeps any open inline buffer in sync
  assert.equal(product.includes('if (Object.prototype.hasOwnProperty.call(inlineNoteEdits, dkey)) updateInlineNoteEdit(dkey, value);'), true);
  const unified = fs.readFileSync(path.join(nodeDir, 'client-unified.js'), 'utf8');
  for (const marker of ['data-moss-discussion-collapsed-note-save', 'openInlineNoteEdit', 'saveInlineNoteEdit']) {
    assert.equal(unified.includes(marker), true, 'unified client missing: ' + marker);
  }
});
