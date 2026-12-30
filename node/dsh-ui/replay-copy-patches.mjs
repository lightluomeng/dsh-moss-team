import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function textSha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function replayCopyPatches(originalText, manifest) {
  if (typeof originalText !== 'string') throw new Error('original baseline must be UTF-8 text');
  if (!manifest || !Array.isArray(manifest.patches) || manifest.patches.length === 0) throw new Error('manifest patches are required');
  let text = originalText;
  for (const patch of manifest.patches) {
    if (!patch || typeof patch.id !== 'string' || !patch.id) throw new Error('manifest patch id is required');
    if (!Array.isArray(patch.edits) || patch.edits.length === 0) throw new Error(`patch ${patch.id} has no replay edits`);
    for (const edit of patch.edits) {
      if (typeof edit.old !== 'string' || edit.old.length === 0) throw new Error(`patch ${patch.id} edit old text is required`);
      if (typeof edit.new !== 'string') throw new Error(`patch ${patch.id} edit new text is required`);
      if (!Number.isInteger(edit.occurrences) || edit.occurrences < 1) throw new Error(`patch ${patch.id} edit occurrences must be a positive integer`);
      const found = text.split(edit.old).length - 1;
      if (found !== edit.occurrences) throw new Error(`patch ${patch.id} expected ${edit.occurrences} occurrence(s), found ${found}`);
      text = text.split(edit.old).join(edit.new);
    }
  }
  return text;
}

export function verifyCopyPatchManifest(originalText, manifest) {
  if (!manifest || typeof manifest.originalSha256 !== 'string' || typeof manifest.patchedSha256 !== 'string') throw new Error('manifest hashes are required');
  const original = Buffer.from(originalText, 'utf8');
  const actualOriginalSha = crypto.createHash('sha256').update(original).digest('hex');
  if (actualOriginalSha !== manifest.originalSha256.toLowerCase()) throw new Error('original baseline SHA-256 does not match manifest');
  if (Number.isInteger(manifest.originalBytes) && original.length !== manifest.originalBytes) throw new Error('original baseline byte length does not match manifest');
  const replayed = replayCopyPatches(originalText, manifest);
  const bytes = Buffer.from(replayed, 'utf8');
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  if (sha !== manifest.patchedSha256.toLowerCase()) throw new Error('replayed product SHA-256 does not match manifest');
  if (Number.isInteger(manifest.patchedBytes) && bytes.length !== manifest.patchedBytes) throw new Error('replayed product byte length does not match manifest');
  return { bytes: bytes.length, sha256: sha, patches: manifest.patches.length, edits: manifest.patches.reduce((total, patch) => total + patch.edits.length, 0) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const baselinePath = process.argv[2];
  const manifestPath = process.argv[3] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'copy-patches.json');
  if (!baselinePath) {
    console.error('usage: node replay-copy-patches.mjs <original-client.js> [copy-patches.json]');
    process.exit(2);
  }
  try {
    const originalText = fs.readFileSync(baselinePath, 'utf8');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const result = verifyCopyPatchManifest(originalText, manifest);
    console.log(JSON.stringify({ ok: true, baseline: path.basename(baselinePath), manifest: path.basename(manifestPath), ...result }));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: String(error?.message || error) }));
    process.exit(1);
  }
}
