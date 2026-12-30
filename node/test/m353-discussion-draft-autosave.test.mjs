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

test('m353 draft autosave helpers persist only local drafts keyed by session, round and item', () => {
  assert.ok(source.includes('const DISCUSSION_DRAFT_STORAGE_PREFIX = "moss-discussion-draft:v1:";'));
  assert.ok(source.includes('function discussionDraftStorageKeyOf(sessionId, round) {'));
  assert.ok(source.includes('return `${DISCUSSION_DRAFT_STORAGE_PREFIX}${String(sessionId ?? "")}:${round === null || round === undefined ? 0 : round}`;'));
  assert.ok(source.includes('function discussionStoredDraftsOf(sessionId, round) {'));
  assert.ok(source.includes('function discussionWriteStoredDraftsOf(sessionId, round, drafts, savedAt) {'));
  assert.ok(source.includes('if (entries.length === 0) { if (typeof localStorage.removeItem === "function") localStorage.removeItem(key); return true; }'));
  assert.ok(source.includes('function discussionRestorableDraftsOf({ items, readOnly, storedDrafts, round }) {'));
  assert.ok(source.includes('if (readOnly === true) return {};'));
  assert.ok(source.includes('if (!discussionDraftDirtyOf(item, draft)) continue;'));
  assert.ok(source.includes('function discussionStoredDraftsSnapshotOf({ drafts, items, round }) {'));
  assert.ok(source.includes('function discussionDraftSavedTextOf(atMs) {'));
  assert.ok(source.includes('return `草稿已自动暂存（未提交）· ${hh}:${mm}`;'));
});

test('m353 dialog restores stored drafts, debounces local writes and never calls the submit endpoint from the autosave path', () => {
  assert.ok(source.includes('const stored = discussionStoredDraftsOf(sessionId, round);'));
  assert.ok(source.includes('const restorable = discussionRestorableDraftsOf({ items: itemsNow, readOnly: data.readOnly === true, storedDrafts: stored.drafts, round });'));
  assert.ok(source.includes('setDrafts((previous) => ({ ...restorable, ...previous }));'));
  assert.ok(source.includes('const ok = discussionWriteStoredDraftsOf(sessionId, round, snapshot, at);'));
  assert.ok(source.includes('}, 500);'));
  assert.ok(source.includes('setDraftSavedAt(Object.keys(snapshot).length > 0 ? at : null);'));
  assert.ok(source.includes('"data-moss-discussion-draft-saved": true, "data-moss-discussion-draft-saved-at": draftSavedAt'));
  assert.ok(source.includes('"data-moss-discussion-draft-storage": "unavailable", role: "status" }, "本地存储不可用：草稿仅保留在当前页面"'));
  assert.ok(source.includes('草稿会自动暂存在本地（未提交）；点击「提交决策」一次提交全部待提交更改。'));
  const autosaveEffect = source.slice(source.indexOf('const ok = discussionWriteStoredDraftsOf(sessionId, round, snapshot, at);') - 1200, source.indexOf('const ok = discussionWriteStoredDraftsOf(sessionId, round, snapshot, at);') + 200);
  assert.equal(autosaveEffect.includes('discussionFetchOf'), false);
  assert.equal(autosaveEffect.includes('DISCUSSION_SUBMIT_ENDPOINT'), false);
  const conflictReconcile = source.slice(source.indexOf('const refreshAfterConflict = async () => {'), source.indexOf('const requestReorganize = async () => {'));
  assert.ok(conflictReconcile.includes('const freshItems = discussionBoardViewOf(fresh).items;'));
  assert.ok(conflictReconcile.includes('if (!discussionDraftDirtyOf(item, previous[dkey])) continue;'));
});

test('m353 copy-patch manifest pins the draft autosave patch and the patched legacy hash', () => {
  const last = manifest.patches.find(patch => patch.id === 'm353-discussion-draft-autosave');
  assert.equal(last.id, 'm353-discussion-draft-autosave');
  assert.equal(last.edits.length, 6);
  assert.equal(last.edits.some(edit => edit.old === last.old && edit.new === last.new && edit.occurrences === last.occurrences), true);
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(legacyBytes).digest('hex'));
  assert.equal(manifest.patchedBytes, legacyBytes.length);
  assert.equal(manifest.patches.length, 60);
  assert.equal(manifest.patches.reduce((total, patch) => total + patch.edits.length, 0), 201);
});
