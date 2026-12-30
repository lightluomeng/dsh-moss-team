import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'dsh-ui', 'legacy-client.js'), 'utf8');

function loadClientTest() {
  let definition = null;
  class Comp {}
  const ReactStub = { Component: Comp, PureComponent: Comp, createElement() { return null; }, useState(v) { return [v, () => {}]; }, useEffect() {}, useRef(v) { return { current: v }; }, useMemo(f) { return f(); }, useCallback(f) { return f; }, useLayoutEffect() {}, forwardRef(x) { return x; }, Fragment: 'Fragment', createContext(v) { return { Provider: 'Provider', Consumer: 'Consumer', _currentValue: v }; }, useContext(c) { return c?._currentValue; }, memo(x) { return x; }, useId() { return 'id'; }, useReducer(r, i) { return [i, () => {}]; } };
  const sandbox = { console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, URL, Date, Promise, TextEncoder, React: ReactStub, fetch: async () => { throw new Error('unused'); } };
  sandbox.window = { __ModuleLoader__: { load(d) { definition = d; } }, addEventListener() {} };
  sandbox.document = { hidden: false, addEventListener() {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'legacy-client.js' });
  return definition.factory(() => ReactStub).__test;
}

test('m333 completePlanOf: only active scenario delivery rows that are not completed or blocked are completable', () => {
  const { completePlanOf } = loadClientTest();
  assert.equal(typeof completePlanOf, 'function');
  const base = { id: 'm3', flow: 'scenario', stage: 'delivery', status: 'todo', block: false, section: 'active' };
  assert.deepEqual({ ok: completePlanOf(base).ok }, { ok: true });
  assert.equal(completePlanOf(null).ok, false);
  assert.equal(completePlanOf({ ...base, section: 'archived' }).ok, false);
  assert.equal(completePlanOf({ ...base, removed: true }).ok, false);
  assert.equal(completePlanOf({ ...base, stage: 'development' }).ok, false);
  assert.match(completePlanOf({ ...base, stage: 'development' }).reason, /不在交付阶段/);
  assert.equal(completePlanOf({ ...base, flow: 'common', stage: 'container' }).ok, false);
  assert.equal(completePlanOf({ ...base, flow: 'imp', stage: 'review' }).ok, false);
  const done = completePlanOf({ ...base, status: 'completed' });
  assert.equal(done.ok, false);
  assert.match(done.reason, /已经完成/);
  const blocked = completePlanOf({ ...base, block: true });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /挂起/);
  assert.match(blocked.next, /解除挂起/);
});

test('m333 settings UI markers: completion menu item, confirm modal with optional delivery note and error hooks, /tasks/complete path', () => {
  for (const marker of [
    'function completePlanOf(node)',
    'if (row.flow !== "scenario" || row.stage !== "delivery" || row.status === "completed") return null;',
    '"data-moss-complete": menu.id',
    'mode: "complete"',
    '"data-moss-modal-complete-title": modal.id',
    '"data-moss-modal-complete-note": true',
    '"data-moss-modal-complete-confirm": true',
    '"data-moss-modal-complete-error": true',
    'modal.submitting === true ? "提交中…" : "确认完成"',
    '"data-moss-modal-complete-children": true',
    'complete: "/tasks/complete"',
    'if (type === "complete") setDetailHint("已完成交付");',
    'blockPlanOf, completePlanOf, getSummaryStore',
  ]) assert.equal(source.includes(marker), true, marker);
  assert.equal(source.includes('modal && ["archive", "remove", "block", "explain", "complete"].includes(modal.mode)'), true);
  assert.equal(source.includes('const payload = { type: "complete", id: modal.id, ...(text ? { comment: text } : {}), ...(Number.isInteger(modal.rev) && modal.rev >= 1 ? { expectedRev: modal.rev } : {}) };'), true);
});

test('m333 contracts: task.stage.changed payload schema accepts reviewRole user', () => {
  const schemaPath = path.join(here, '..', '..', 'contracts', 'events', 'v1', 'payloads', 'task.stage.changed.schema.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  const enumValues = schema.properties.reviewRole.anyOf[0].enum;
  assert.deepEqual(enumValues, ['leader', 'member', 'reviewer', 'user']);
});
