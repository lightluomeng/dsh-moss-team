import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const legacy = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));

function loadFit() {
  const start = legacy.indexOf('function fitMossSidebarLayout(');
  const end = legacy.indexOf('function installMossSidebarWidthFit(', start);
  assert.ok(start >= 0 && end > start);
  const body = legacy.slice(start, end);
  return new Function(body + '; return fitMossSidebarLayout;')();
}

function layoutWith({ sizes = [0.5, 0.5], mossKind = 'moss-tasks', axis = 'x' } = {}) {
  return {
    rootId: 'split-1',
    nodes: {
      'split-1': { kind: 'split', id: 'split-1', axis, children: ['pane-chat', 'pane-moss'], sizes },
      'pane-chat': { kind: 'pane', id: 'pane-chat', host: 'dock', tabs: ['tab-chat'], activeTabId: 'tab-chat' },
      'pane-moss': { kind: 'pane', id: 'pane-moss', host: 'dock', tabs: ['tab-moss'], activeTabId: 'tab-moss' },
    },
    tabs: {
      'tab-chat': { id: 'tab-chat', kind: 'chat', contentId: 'chat', title: 'Chat' },
      'tab-moss': { id: 'tab-moss', kind: mossKind, contentId: 'moss', title: 'MOSS Team' },
    },
  };
}

test('m362 fitMossSidebarLayout clamps the MOSS right sidebar to a 320-520px band', () => {
  const fit = loadFit();
  const wide = fit(layoutWith({ sizes: [0.5, 0.5] }), 'moss-tasks', 1582);
  assert.ok(wide);
  assert.equal(wide.splitId, 'split-1');
  const share = wide.sizes[1];
  assert.ok(share * 1582 <= 521 && share * 1582 >= 519, 'sidebar clamped to 520px, got ' + (share * 1582));
  assert.ok(Math.abs(wide.sizes[0] + wide.sizes[1] - 1) < 1e-9);

  const roomy = fit(layoutWith({ sizes: [0.65, 0.35] }), 'moss-tasks', 1000);
  assert.equal(roomy, null, '35% of 1000px is already inside the band');

  const narrow = fit(layoutWith({ sizes: [0.85, 0.15] }), 'moss-tasks', 1200);
  assert.ok(narrow);
  assert.ok(narrow.sizes[1] * 1200 >= 319 && narrow.sizes[1] * 1200 <= 321, 'too-small sidebar lifted to 320px');

  assert.equal(fit(layoutWith({ mossKind: 'other-tab' }), 'moss-tasks', 1582), null);
  assert.equal(fit(layoutWith({ sizes: [0.5, 0.5], axis: 'y' }), 'moss-tasks', 1582), null);
  assert.equal(fit(layoutWith({ sizes: [0.5, 0.5] }), 'moss-tasks', 640), null, 'at 640px the 50% split is within the band');
});

test('m362 sidebar width adaptation is wired into the legacy client effect scope and recorded as a copy patch', () => {
  assert.ok(legacy.includes('function installMossSidebarWidthFit(ctx)'));
  assert.ok(legacy.includes('window.addEventListener("resize", schedule)'));
  assert.ok(legacy.includes('window.removeEventListener("resize", schedule)'));
  assert.ok(legacy.includes('store.actions.resizeSplit(next.splitId, next.sizes)'));
  assert.ok(legacy.includes('ctx.effect(() => installMossSidebarWidthFit(ctx), "dsh-moss-tasks-ui: sidebar width fit");'));
  assert.ok(legacy.includes('right.adopted'));
  const patch = manifest.patches.find(item => item.id === 'm362-sidebar-width-fit');
  assert.ok(patch);
  assert.equal(patch.edits.length, 2);
  assert.equal(manifest.patches.length, 58);
});
