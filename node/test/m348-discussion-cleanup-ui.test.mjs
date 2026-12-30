import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const legacySource = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
const unifiedSource = fs.readFileSync(path.join(nodeDir, 'client-unified.js'), 'utf8');

function fakeReact() {
  return {
    createElement: (...args) => args,
    Fragment: 'Fragment',
    Component: class Component {},
    createContext: () => ({ Provider: null, Consumer: null }),
    useContext: () => null,
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (callback) => callback,
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: (subscribe) => subscribe(),
    memo: (component) => component,
    forwardRef: (component) => component,
    lazy: (factory) => factory(),
  };
}

function loadLegacyTestApi() {
  let registration = null;
  const sandbox = {
    console, AbortController, URL, Date, Promise, TextEncoder, TextDecoder, Object, Symbol, Error, Array, Map, Set, JSON, Math, Number, String, RegExp,
    setTimeout, clearTimeout, setInterval, clearInterval,
    window: { __ModuleLoader__: { load(value) { registration = value; } }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: { hidden: false, addEventListener() {}, removeEventListener() {}, body: null, head: null, createElement: () => ({ style: {} }) },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(legacySource, sandbox, { filename: 'legacy-client.js' });
  assert.ok(registration);
  const exportsObject = registration.factory((id) => {
    if (id === 'react') return fakeReact();
    throw new Error('unexpected require in legacy probe: ' + id);
  });
  return exportsObject.__test;
}

test('m348 discussion board view filters resolved and removed items on the active board while keeping kept and historical rounds', () => {
  const api = loadLegacyTestApi();
  const data = {
    round: 3,
    counts: { total: 6, pending: 1, answered: 1, excluded: 1, shelved: 1, explained: 0, resolved: 1, removed: 1, awaitingLeader: 2 },
    pendingCount: 1,
    items: [
      { id: 'p', title: '待定', displayState: 'pending', disposition: 'open' },
      { id: 'a', title: '已答', displayState: 'answered', disposition: 'open', answer: { kind: 'choose', selected: ['x'] } },
      { id: 's', title: '搁置选项', displayState: 'shelved', disposition: 'shelved', answer: { kind: 'shelve' } },
      { id: 'k', title: 'leader 保留', displayState: 'answered', disposition: 'kept', answer: { kind: 'choose', selected: ['x'] } },
      { id: 'r', title: '已处理', displayState: 'resolved', disposition: 'resolved', answer: { kind: 'choose', selected: ['x'] } },
      { id: 'x', title: '已移除', displayState: 'removed', disposition: 'removed' },
      { id: 'r2', title: 'disposition resolved fallback', displayState: 'answered', disposition: 'resolved', answer: { kind: 'choose', selected: ['x'] } },
      { id: 'x2', title: 'displayState removed fallback', displayState: 'removed', disposition: 'open' },
    ],
  };
  const active = api.discussionBoardViewOf(data);
  assert.deepEqual([...active.items.map((item) => item.id)], ['p', 'a', 's', 'k']);
  assert.equal(active.historical, false);
  assert.equal(active.pendingCount, 1);
  assert.deepEqual({ ...active.progress }, { total: 4, pending: 1, decided: 3, answered: 2, excluded: 0, shelved: 1, explained: 0, resolved: 0, removed: 0, awaitingLeader: 2 });
  for (const id of ['r', 'x', 'r2', 'x2']) assert.equal(active.items.some((item) => item.id === id), false, id + ' must be cleaned from active board');
  assert.equal(active.items.some((item) => item.id === 'k'), true, 'kept is not resolved and stays on board');
  assert.equal(api.discussionItemProcessedOf({ disposition: 'resolved' }), true);
  assert.equal(api.discussionItemProcessedOf({ displayState: 'removed' }), true);
  assert.equal(api.discussionItemProcessedOf({ disposition: 'kept', displayState: 'answered' }), false);

  const plan = api.discussionEntryPlanOf({ status: 'ready', data: { ...data, pendingCount: 5 } }, true);
  assert.equal(plan.pendingCount, 1, 'entry badge/title count uses visible board items, not stale resolved-inclusive counts');
  assert.equal(plan.badge, '1');

  for (const key of ['readOnly', 'isArchived', 'includeArchived']) {
    const historical = key === 'includeArchived' ? { ...data, includeArchived: true } : { ...data, [key]: true };
    const view = api.discussionBoardViewOf(historical);
    assert.equal(view.historical, true, key + ' is a historical/read-only view');
    assert.equal(view.items.length, data.items.length, key + ' keeps resolved/removed history visible');
    assert.equal(view.progress.resolved, 1, key + ' keeps historical resolved count');
    assert.equal(view.progress.removed, 1, key + ' keeps historical removed count');
    assert.equal(view.items.some((item) => item.id === 'r'), true, key + ' history can trace resolved items');
  }
  const expiredCurrent = api.discussionBoardViewOf({ ...data, readOnly: true, expiredNow: true });
  assert.equal(expiredCurrent.historical, false, 'expired current round is still the current board, not history');
  assert.deepEqual([...expiredCurrent.items.map((item) => item.id)], ['p', 'a', 's', 'k']);
  assert.equal(expiredCurrent.progress.resolved, 0);
});

test('m348 discussion progress drops resolved/removed counts on active board so no misleading 已处理 label remains', () => {
  const api = loadLegacyTestApi();
  const onlyResolved = { round: 1, counts: { total: 2, pending: 0, answered: 1, resolved: 2, removed: 0 }, pendingCount: 0, items: [
    { id: 'done', displayState: 'resolved', disposition: 'resolved', answer: { kind: 'choose', selected: ['x'] } },
    { id: 'kept', displayState: 'shelved', disposition: 'kept', answer: { kind: 'shelve' } },
  ] };
  const view = api.discussionBoardViewOf(onlyResolved);
  assert.deepEqual([...view.items.map((item) => item.id)], ['kept']);
  assert.equal(view.progress.total, 1);
  assert.equal(view.progress.decided, 1);
  assert.equal(view.progress.resolved, 0);
  assert.equal(view.progress.removed, 0);
  assert.equal(view.progress.shelved, 1);
  const allDone = api.discussionBoardViewOf({ round: 1, counts: { total: 1, resolved: 1 }, pendingCount: 0, items: [{ id: 'r', displayState: 'resolved', disposition: 'resolved', answer: { kind: 'choose', selected: ['x'] } }] });
  assert.equal(allDone.items.length, 0, 'all resolved leaves existing empty state');
  assert.equal(allDone.progress.resolved, 0);
  assert.equal(allDone.progress.total, 0);
  assert.equal(allDone.pendingCount, 0);
});

test('m348 toggle moves out of the item head into collapsed note row and expanded note-wrap row end with data/aria/ref/disabled preserved', () => {
  for (const source of [legacySource, unifiedSource]) {
    const headStart = source.indexOf('h("div", { "data-moss-discussion-item-head": true },');
    const headEnd = source.indexOf('savedText ? h("div"', headStart);
    assert.ok(headStart > 0 && headEnd > headStart);
    const head = source.slice(headStart, headEnd);
    assert.equal(head.includes('data-moss-discussion-item-toggle'), false, 'item head only keeps order/title/state label');
    const toggleStart = source.indexOf('const itemToggle = h("button", {');
    const toggleEnd = source.indexOf('}, isCollapsed ? "展开编辑" : "收起");', toggleStart);
    assert.ok(toggleStart > 0 && toggleEnd > toggleStart);
    const toggle = source.slice(toggleStart, toggleEnd);
    for (const marker of ['"data-moss-discussion-item-toggle": item.id', '"aria-expanded": !isCollapsed', '"aria-controls": isCollapsed ? undefined : bodyId', '`展开编辑：${String(item.title ?? "")}`', '`收起：${String(item.title ?? "")}`', 'title: isCollapsed ? "展开编辑" : "收起"', 'itemToggleRefs.current.set(dkey, node)', 'disabled: anySaving', 'setCollapsed((previous) => ({ ...previous, [dkey]: !isCollapsed }));']) {
      assert.equal(toggle.includes(marker), true, 'toggle semantics missing: ' + marker);
    }
    const collapsedStart = source.indexOf('"data-moss-discussion-collapsed-note": item.id');
    const bodyStart = source.indexOf('isCollapsed ? null : h("div", { id: bodyId, "data-moss-discussion-item-body": item.id },', collapsedStart);
    assert.ok(collapsedStart > 0 && bodyStart > collapsedStart);
    const collapsed = source.slice(collapsedStart, bodyStart);
    assert.equal(collapsed.includes('itemToggle'), true, 'collapsed note row contains the expand/collapse toggle alongside note edit');
    assert.equal((collapsed.match(/itemToggle/g) ?? []).length >= 2, true, 'both collapsed display and collapsed inline editing include the toggle');
    const noteWrapStart = source.indexOf('h("div", { "data-moss-discussion-note-wrap": true },');
    const noteWrapEnd = source.indexOf('localError ? h("div"', noteWrapStart);
    assert.ok(noteWrapStart > 0 && noteWrapEnd > noteWrapStart);
    const noteWrap = source.slice(noteWrapStart, noteWrapEnd);
    assert.equal(noteWrap.includes('h("label", null,'), true);
    assert.equal(noteWrap.includes('itemToggle'), true, 'expanded note row ends with collapse toggle');
    assert.equal(source.includes('h("label", { "data-moss-discussion-note-wrap": true },'), false, 'note wrap is no longer a label wrapping the toggle button');
    for (const marker of ['[data-moss-discussion-note-wrap]{display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap;min-width:0}', '[data-moss-discussion-note-wrap] > label{display:flex;flex-direction:column;gap:4px;flex:1 1 200px;min-width:0}', '[data-moss-discussion-note-wrap] > [data-moss-discussion-item-toggle]{margin-left:auto}', '[data-moss-discussion-collapsed-note-actions]{display:flex;justify-content:flex-end;gap:6px;flex-wrap:wrap}']) {
      assert.equal(source.includes(marker), true, 'CSS missing: ' + marker);
    }
  }
});

test('m348 copy-patch provenance stays pinned and build output records the patched legacy provenance', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));
  const buildManifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'client-build.manifest.json'), 'utf8'));
  const patch = manifest.patches.find((item) => item.id === 'm348-discussion-cleanup-note-toggle');
  assert.ok(patch, 'm348 patch entry exists');
  assert.equal(patch.edits.length, 11);
  assert.equal(manifest.patches.length, 60);
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(Buffer.from(legacySource, 'utf8')).digest('hex'));
  const legacySourceMeta = buildManifest.sources.find((item) => item.path === 'dsh-ui/legacy-client.js');
  assert.equal(legacySourceMeta.provenancePatchedSha256, manifest.patchedSha256);
  assert.equal(legacySourceMeta.provenancePatches, 60);
  assert.equal(legacySourceMeta.provenanceEdits, 201);
});
