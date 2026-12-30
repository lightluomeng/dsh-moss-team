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

test('m351 action buttons keep the item expanded and focus the expanded note textarea instead of auto-collapsing', () => {
  const api = loadLegacyTestApi();
  assert.equal(typeof api.discussionDraftUpdatePlanOf, 'function');
  const item = { id: 'q1', title: 'T', selection: 'single', allowOther: true, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] };
  const actionDrafts = {
    other: { kind: 'choose', selected: ['other'], note: '' },
    exclude: { kind: 'exclude', selected: [], note: '' },
    shelve: { kind: 'shelve', selected: [], note: '' },
    explain: { kind: 'explain', selected: [], note: '' },
  };
  for (const [action, draft] of Object.entries(actionDrafts)) {
    const plan = api.discussionDraftUpdatePlanOf(item, draft, { keepExpanded: true, focusNote: true }, false);
    assert.equal(plan.collapse, false, action + ' must not auto-collapse');
    assert.equal(plan.expand, true, action + ' keeps the editing area expanded');
    assert.equal(plan.focus, 'note', action + ' moves focus to the note textarea');
    assert.equal(plan.autoCollapsed, false, action + ' does not count as an auto-collapse');
  }
  const preset = api.discussionDraftUpdatePlanOf(item, { kind: 'choose', selected: ['a'], note: '' }, {}, false);
  assert.deepEqual({ ...preset }, { expand: false, collapse: true, focus: 'toggle', autoCollapsed: true }, 'preset radio/checkbox keeps the original auto-collapse and focus toggle');
  const secondPick = api.discussionDraftUpdatePlanOf(item, { kind: 'choose', selected: ['b'], note: '' }, {}, true);
  assert.deepEqual({ ...secondPick }, { expand: false, collapse: false, focus: null, autoCollapsed: false }, 'already auto-collapsed items keep original behavior');
  const typing = api.discussionDraftUpdatePlanOf(item, { kind: 'choose', selected: ['a'], note: '判断依据' }, { keepExpanded: true }, false);
  assert.deepEqual({ ...typing }, { expand: false, collapse: false, focus: null, autoCollapsed: false }, 'typing in the expanded note does not auto-collapse or steal focus');
  const untoggle = api.discussionDraftUpdatePlanOf(item, { kind: 'choose', selected: [], note: '' }, { keepExpanded: true, focusNote: true }, false);
  assert.deepEqual({ ...untoggle }, { expand: false, collapse: false, focus: null, autoCollapsed: false }, 'cancelling the action leaves the item untouched');
  const answered = { ...item, answer: { kind: 'choose', selected: ['a'] } };
  const invalid = api.discussionDraftUpdatePlanOf(answered, { kind: 'choose', selected: [], note: '' }, { keepExpanded: true, focusNote: true }, false);
  assert.deepEqual({ ...invalid }, { expand: true, collapse: false, focus: null, autoCollapsed: false }, 'invalid draft expands for error correction and does not focus note');
  const tooLong = api.discussionDraftUpdatePlanOf(item, { kind: 'explain', selected: [], note: 'x'.repeat(501) }, { keepExpanded: true, focusNote: true }, false);
  assert.deepEqual({ ...tooLong }, { expand: true, collapse: false, focus: null, autoCollapsed: false }, 'overlong note stays invalid and focuses error path instead');
});

test('m351 action buttons pass keepExpanded and focusNote while preset options keep auto-collapse and note typing keeps expanded', () => {
  for (const source of [legacySource, unifiedSource]) {
    const actionsStart = source.indexOf('"data-moss-discussion-actions": true');
    const actionsEnd = source.indexOf('"data-moss-discussion-explain-hint"', actionsStart);
    assert.ok(actionsStart > 0 && actionsEnd > actionsStart);
    const actions = source.slice(actionsStart, actionsEnd);
    for (const action of ['other', 'exclude', 'shelve', 'explain']) {
      assert.equal(actions.includes('"data-moss-discussion-action": "' + action + '"'), true, action + ' action button missing');
    }
    assert.equal((actions.match(/\{ keepExpanded: true, focusNote: true \}/g) || []).length, 4, 'all four action buttons keep expanded and focus note');
    const radioStart = source.indexOf('"data-moss-discussion-option": optionId');
    const radioEnd = source.indexOf('h("span", { "data-moss-discussion-option-body": true }', radioStart);
    assert.ok(radioStart > 0 && radioEnd > radioStart);
    const radio = source.slice(radioStart, radioEnd);
    assert.equal(radio.includes('updateDraft(item, (current) => {'), true);
    assert.equal(radio.includes('keepExpanded'), false, 'preset radio/checkbox keeps the default auto-collapse path');
    assert.equal(source.includes('updateDraft(item, { note: value }, { keepExpanded: true });'), true, 'typing in the expanded note must not auto-collapse');
    const updateStart = source.indexOf('const updateDraft = (item, update, options = {}) => {');
    const updateEnd = source.indexOf('const dropInlineNoteEdit', updateStart);
    assert.ok(updateStart > 0 && updateEnd > updateStart);
    const update = source.slice(updateStart, updateEnd);
    for (const marker of [
      'const plan = discussionDraftUpdatePlanOf(item, nextDraft, options, autoCollapsedRef.current.has(dkey));',
      'if (plan.expand) setCollapsed((previous) => (previous[dkey] === true ? { ...previous, [dkey]: false } : previous));',
      'if (plan.collapse) {',
      'autoCollapsedRef.current.add(dkey);',
      'setCollapsed((previous) => ({ ...previous, [dkey]: true }));',
      'if (plan.focus === "toggle") requestFocus({ dkey, kind: "toggle" });',
      'else if (plan.focus === "note") requestFocus({ dkey, kind: "note" });',
    ]) assert.equal(update.includes(marker), true, 'updateDraft missing: ' + marker);
    assert.equal(update.includes('else if (discussionDraftAutoCollapseOf'), false, 'old inline auto-collapse branch must be replaced by the plan helper');
    assert.equal(source.includes('target.scrollIntoView({ block: "nearest", inline: "nearest" })'), true, 'note focus keeps scrolling into view');
    assert.equal(source.includes('target.setSelectionRange(end, end)'), true, 'note focus keeps placing the caret at the end');
    assert.equal(source.includes('function discussionDraftUpdatePlanOf(item, nextDraft, options = {}, alreadyAutoCollapsed = false) {'), true, 'pure plan helper present');
  }
});

test('m351 copy-patch provenance stays pinned and build output records the patched legacy provenance', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));
  const buildManifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'client-build.manifest.json'), 'utf8'));
  const patch = manifest.patches.find((item) => item.id === 'm351-discussion-action-focus-note');
  assert.ok(patch, 'm351 patch entry exists');
  assert.equal(patch.edits.length, 8);
  assert.equal(patch.edits.some((edit) => edit.id === 'discussion-draft-update-plan-helper'), true);
  assert.equal(patch.edits.filter((edit) => edit.id.startsWith('discussion-action-') && edit.id.endsWith('-focus-note')).length, 4);
  assert.equal(patch.edits.some((edit) => edit.id === 'discussion-note-typing-keeps-expanded'), true);
  assert.equal(manifest.patches.length, 34);
  assert.equal(manifest.patches.reduce((total, item) => total + item.edits.length, 0), 128);
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(Buffer.from(legacySource, 'utf8')).digest('hex'));
  const legacySourceMeta = buildManifest.sources.find((item) => item.path === 'dsh-ui/legacy-client.js');
  assert.equal(legacySourceMeta.provenancePatchedSha256, manifest.patchedSha256);
  assert.equal(legacySourceMeta.provenancePatches, 34);
  assert.equal(legacySourceMeta.provenanceEdits, 128);
  assert.equal(unifiedSource.includes('discussionDraftUpdatePlanOf'), true);
  assert.equal(unifiedSource.includes('{ keepExpanded: true, focusNote: true }'), true);
});
