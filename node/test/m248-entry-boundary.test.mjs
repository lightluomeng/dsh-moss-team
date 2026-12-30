import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.join(here, '..');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('m248/T3 current client exports are one package-named unified entry and boundary docs do not rely on historical dirty client-bundle', () => {
  const pkg = readJson(path.join(nodeDir, 'package.json'));
  const legacyPkg = readJson(path.join(nodeDir, 'dsh-ui', 'package.json'));
  assert.equal(pkg.name, '@550w/dsh-moss-team');
  assert.equal(pkg.version, '0.3.1-rc.4');
  assert.equal(Object.prototype.hasOwnProperty.call(pkg, 'private'), false);
  assert.equal(pkg.exports['./client'], './client-unified.js');
  assert.equal(pkg.exports['./client'].includes('client-bundle'), false);
  assert.equal(pkg.exports['./client'].includes('client-gate-entry'), false);
  assert.equal(pkg.files.includes('client-unified.js'), true);
  assert.equal(pkg.files.includes('client-build.manifest.json'), true);
  assert.equal(pkg.files.some(pattern => pattern.includes('dsh-ui') || pattern.includes('client-gate-entry') || pattern.includes('client-bundle')), false);
  assert.equal(legacyPkg.name, '@550w/dsh-moss-team');
  assert.equal(legacyPkg.exports['./client'], './legacy-client.js');
  assert.equal(legacyPkg.private, true, 'nested legacy package stays private repository provenance only');

  const manifest = readJson(path.join(nodeDir, 'runtime-assets.manifest.json'));
  const runtimePaths = Object.values(manifest.groups).flat().map(entry => entry.path);
  assert.equal(runtimePaths.includes('client-unified.js'), true);
  assert.equal(runtimePaths.includes('client-build.manifest.json'), true);
  assert.equal(runtimePaths.some(item => item.startsWith('dsh-ui/')), false);
  assert.equal(runtimePaths.includes('client-gate-entry.js'), false);
  assert.equal(runtimePaths.includes('client-bundle.js'), false);

  const build = readJson(path.join(nodeDir, 'client-build.manifest.json'));
  const unified = fs.readFileSync(path.join(nodeDir, 'client-unified.js'));
  assert.equal(build.product.path, 'client-unified.js');
  assert.equal(build.moduleId, '@550w/dsh-moss-team');
  assert.equal(build.product.bytes, unified.length);
  assert.equal(build.product.sha256, crypto.createHash('sha256').update(unified).digest('hex'));
  const unifiedText = unified.toString('utf8');
  assert.equal((unifiedText.match(/window\.__ModuleLoader__\.load\(/g) || []).length, 1);
  for (const marker of ['id: "@550w/dsh-moss-team"', 'function createGate', '__MOSS_CLIENT_GATE__', 'leader-sessions', '/moss-team/client/health', '/moss-team/client/authority', 'const KIND = "moss-tasks"', 'rightTabs.register({', 'DISCUSSION_ACTION_HINTS', 'data-moss-task-row', 'data-moss-discussion-action', 'data-moss-discussion-item-state-label', 'TeamModelSettingsButton', 'data-moss-list-retry', 'taskUserErrorTextOf']) {
    assert.equal(unifiedText.includes(marker), true, 'unified client missing marker: ' + marker);
  }
  assert.equal(unifiedText.includes('@moss-team/dsh-adapter'), false, 'unified client must register only the package-name module');
  assert.equal(unifiedText.includes('__DSH_BOOT__'), false, 'unified client must not write the DSH boot graph global');
  assert.equal(unifiedText.includes('client-bundle'), false);
  assert.equal(unifiedText.includes('server-stub.js'), false);

  const gate = fs.readFileSync(path.join(nodeDir, 'client-gate-entry.js'), 'utf8');
  assert.equal(Buffer.byteLength(gate, 'utf8') < 60000, true, 'gate build source should stay a small gate+notice+leader ready-rest UI module (no legacy panel)');
  for (const marker of ['window.__ModuleLoader__.load', 'id: "@moss-team/dsh-adapter"', 'createGate', 'leader-sessions', '/moss-team/client/health', '/moss-team/client/authority', '__MOSS_CLIENT_GATE__']) {
    assert.equal(gate.includes(marker), true, 'gate source missing marker: ' + marker);
  }
  for (const uiMarker of ['data-moss-discussion-action', 'data-moss-discussion-loading', 'data-moss-discussion-item-state-label', 'DISCUSSION_ACTION_HINTS', 'discussionOtherDescriptionOf', 'taskUserErrorTextOf', 'data-moss-list-retry', 'data-moss-task-row', 'updateDraft']) {
    assert.equal(gate.includes(uiMarker), false, 'gate source must not embed legacy UI marker: ' + uiMarker);
  }

  const legacy = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  assert.equal(legacy.includes('id: "@550w/dsh-moss-team"'), true);
  for (const marker of ['DISCUSSION_ACTION_HINTS', 'discussionOtherDescriptionOf', 'discussionActionHintOf', 'data-moss-discussion-action', 'taskUserErrorTextOf', 'TASK_ERROR_TEXT', 'refreshSoft', 'retryInFlightRef', 'softRetrying', 'data-moss-list-retry', 'data-moss-soft-retry', 'data-moss-discussion-note-edit', 'data-moss-discussion-collapsed-note']) {
    assert.equal(legacy.includes(marker), true, 'vendored legacy UI missing accepted marker: ' + marker);
  }

  const readme = fs.readFileSync(path.join(nodeDir, '..', 'docs', 'NODE-DEVELOPMENT.md'), 'utf8');
  for (const expected of [
    '`client-unified.js` | **T3 single browser entry**',
    '`client-bundle.js` | historical mixed bundle, not the current `node/package.json` `exports["./client"]` entry',
    '`exports["./client"]` -> `./client-unified.js`: **the single browser entry**',
    'The internal private `dsh-ui/package.json` and `server-stub.js` are development provenance only, not a runtime dependency of the unified client, and are not packed.',
    '`client-gate-entry.js` is likewise excluded from the tarball so no gate-only entry ships.',
    'T3 unified client verified only in isolation',
  ]) assert.equal(readme.includes(expected), true, 'NODE-DEVELOPMENT missing T3 wording: ' + expected);
  for (const stale of [
    'current real browser entry is `client-gate-entry.js`',
    'the real browser entry is `client-bundle.js`',
    '| `client-bundle.js` | browser client bundle registered through `package.json` `exports["./client"]`',
    'Current task-panel UI is served only by `node/dsh-ui/package.json`',
    'cleaned/regenerated by m141',
    'current real browser entry for `@moss-team/dsh-adapter`, registered through `node/package.json` `exports["./client"]`',
  ]) assert.equal(readme.includes(stale), false, 'NODE-DEVELOPMENT retains stale boundary wording: ' + stale);
});
