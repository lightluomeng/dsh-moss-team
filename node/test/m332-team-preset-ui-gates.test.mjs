import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createFakeReact() {
  const createElement = (type, props, ...children) => {
    const flat = [];
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false || child === true) continue;
      flat.push(child);
    }
    if (typeof type === 'function') return type({ ...(props ?? {}), children: flat });
    return { type, props: props ?? {}, children: flat };
  };
  return {
    createElement,
    Fragment: 'Fragment',
    Component: class Component {},
    createContext: () => ({ Provider: null, Consumer: null }),
    useContext: () => null,
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: (fn) => { fn(); },
    useLayoutEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (callback) => callback,
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: (subscribe, get) => (typeof get === 'function' ? get() : undefined),
    memo: (component) => component,
    forwardRef: (component) => component,
    lazy: (factory) => factory(),
  };
}

function loadUnified(file) {
  const registrations = [];
  const sandbox = { console, AbortController, URL, Date, Promise, TextEncoder, Object, Symbol, Error, Array, Map, Set, JSON, Math };
  const timers = new Set();
  sandbox.__mossTimers = timers;
  sandbox.setInterval = (fn, ms, ...args) => { const handle = setInterval(fn, ms, ...args); timers.add(handle); return handle; };
  sandbox.setTimeout = (fn, ms, ...args) => { let handle = null; handle = setTimeout(() => { timers.delete(handle); fn(); }, ms, ...args); timers.add(handle); return handle; };
  sandbox.clearInterval = (handle) => { timers.delete(handle); clearInterval(handle); };
  sandbox.clearTimeout = (handle) => { timers.delete(handle); clearTimeout(handle); };
  sandbox.window = {
    __ModuleLoader__: { load(value) { registrations.push(value); } },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  sandbox.document = { hidden: false, addEventListener() {}, removeEventListener() {}, head: null };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: path.basename(file) });
  return { registrations, sandbox };
}

function clearSandbox(sandbox) {
  for (const handle of [...(sandbox.__mossTimers || [])]) {
    try { clearInterval(handle); } catch { /* already cleared */ }
    try { clearTimeout(handle); } catch { /* already cleared */ }
  }
  sandbox.__mossTimers?.clear?.();
}

function applyPlugin(exportsObject, sandbox, fetchCalls, options = {}) {
  const blocks = new Map();
  const blocksApi = {
    storeFor: (id) => ({ getSnapshot: () => blocks.get(id) }),
    set: (id, value) => { if (value === undefined) blocks.delete(id); else blocks.set(id, value); },
  };
  const slotRegs = [];
  const cleanups = [];
  const slots = {
    inject(name, generator) {
      const iterator = generator();
      let guard = 0;
      while (!iterator.next().done && guard < 100) guard += 1;
      return () => {};
    },
    register(definition, component) { slotRegs.push({ definition, component }); return () => {}; },
  };
  const rightTabs = { register() { return () => {}; } };
  const sessions = { list: { getSnapshot: () => (options.sessionsState ?? { ids: [], byId: {} }), subscribe: () => () => {} } };
  const conversation = { blocks: blocksApi };
  const services = { slots, sidebarRightTabs: rightTabs, sessions, conversation };
  const ctx = {
    conversation, sessions, sidebarRight: null,
    get(name) { return Object.prototype.hasOwnProperty.call(services, name) ? services[name] : undefined; },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose; },
    on() { return () => {}; },
    inject() {},
  };
  sandbox.fetch = async (url) => {
    const target = String(url);
    fetchCalls.push(target);
    if (target.includes('/moss-team/client/leader-sessions')) return { ok: true, status: 200, json: async () => ({ leaders: [] }) };
    if (target.includes('/moss-team/client/health')) return { ok: true, status: 200, json: async () => ({ status: 'ready' }) };
    if (target.includes('/session-reset/state')) return { ok: true, status: 200, json: async () => ({ ok: true, hasPreset: true }) };
    if (target.includes('/moss-team/config')) return { ok: true, status: 200, json: async () => ({ ok: true, config: {}, editable: {}, capabilities: {}, sourceLabels: {} }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  let api = null;
  let thrown = null;
  try {
    api = exportsObject.apply(ctx, { stableSuccesses: 1, intervalMs: 60000, failureIntervalMs: 60000, verificationIntervalMs: 60000, leaderPollMs: 60000, fetchTimeoutMs: 100 });
  } catch (error) {
    thrown = error;
  }
  const release = () => {
    for (const gate of [...(api?.gates?.values?.() ?? []), ...(api?.memoryGates?.values?.() ?? [])]) { try { gate.stop?.(); } catch { /* already stopped */ } }
    for (const dispose of [...cleanups].reverse()) { try { dispose(); } catch { /* already released */ } }
    clearSandbox(sandbox);
  };
  return { api, thrown, slotRegs, release };
}

const SESSION_STATE = {
  byId: {
    'sess-standard': { projectionValues: { agentPreset: 'standard' } },
    'sess-protocol': { projectionValues: { agentPreset: 'cordis' } },
    'sess-team': { projectionValues: { agentPreset: 'moss-team' } },
    'sess-unknown': { projectionValues: {} },
  },
};
const useSessionsOf = (state) => (selector) => selector(state);

async function withPlugin(fn) {
  const { registrations, sandbox } = loadUnified(path.join(nodeDir, 'client-unified.js'));
  const exportsObject = registrations[0].factory((id) => { if (id === 'react') return createFakeReact(); throw new Error('no module ' + id); });
  const fetchCalls = [];
  const harness = applyPlugin(exportsObject, sandbox, fetchCalls);
  try {
    assert.equal(harness.thrown, null);
    await fn({ harness, fetchCalls, exportsObject });
  } finally {
    harness.release();
  }
}

function slotOf(harness, name, key) {
  const entry = harness.slotRegs.find((item) => item.definition.name === name && (key === undefined || item.definition.key === key || item.definition.id === key));
  assert.ok(entry, 'slot registration missing: ' + name);
  return entry;
}

test('m332 right sidebar MOSS Team entry card and tab title are gated to moss-team sessions', async () => {
  await withPlugin(async ({ harness }) => {
    const title = slotOf(harness, 'sidebar.right.pane.tab.title', 'moss-tasks');
    const useSessions = useSessionsOf(SESSION_STATE);
    assert.equal(title.component({ sessionId: 'sess-standard', useSessions }), null);
    assert.equal(title.component({ sessionId: 'sess-protocol', useSessions }), null);
    assert.equal(title.component({ sessionId: 'sess-unknown', useSessions }), null);
    const teamTitle = title.component({ sessionId: 'sess-team', useSessions });
    assert.equal(teamTitle.type, 'span');
    assert.equal(teamTitle.children.join(''), 'MOSS Team');
    assert.equal(title.component({ sessionId: 'sess-standard' }).children.join(''), 'MOSS Team');

    const guideEntry = slotOf(harness, 'sidebar.right.tab.guide.entry', 'moss-tasks');
    const opened = [];
    const closed = [];
    const useTabInfo = () => ({ tab: { actions: { openTab: (kind, options) => opened.push({ kind, options }), close: () => closed.push(true) } } });
    const baseProps = { useTabInfo, title: 'MOSS Team', description: '查看任务计数与列表', kind: 'moss-tasks', entryId: 'moss-tasks' };
    const hiddenStandard = guideEntry.component({ ...baseProps, sessionId: 'sess-standard', useSessions });
    assert.equal(hiddenStandard.props['data-moss-guide-hidden'], true);
    assert.equal(hiddenStandard.props.style.display, 'none');
    const hiddenUnknown = guideEntry.component({ ...baseProps, sessionId: 'sess-unknown', useSessions });
    assert.equal(hiddenUnknown.props['data-moss-guide-hidden'], true);
    const card = guideEntry.component({ ...baseProps, sessionId: 'sess-team', useSessions });
    assert.equal(card.type, 'button');
    assert.equal(card.props.className, 'moss-guide-entry');
    assert.equal(card.props['data-moss-guide-entry'], 'moss-tasks');
    const text = JSON.stringify(card.children);
    assert.equal(text.includes('MOSS Team'), true);
    assert.equal(text.includes('查看任务计数与列表'), true);
    card.props.onClick();
    assert.equal(opened.length, 1);
    assert.equal(opened[0].kind, 'moss-tasks');
    assert.equal(opened[0].options.replaceTab, true);
    assert.equal(closed.length, 1);

    const panel = slotOf(harness, 'sidebar.right.pane.tab', 'moss-tasks');
    const hidden = panel.component({ sessionId: 'sess-standard', store: {}, useSessions });
    assert.equal(hidden.props['data-moss-preset-hidden'], 'preset:standard');
  });
});

test('m332 session reset menu item is hidden and skips state fetch outside moss-team sessions', async () => {
  await withPlugin(async ({ harness, fetchCalls }) => {
    const reset = slotOf(harness, 'sidebar.workspaces.session.menu.item', 'moss-team.session-reset');
    const useSessions = useSessionsOf(SESSION_STATE);
    const menu = () => [true, () => {}];
    const standard = reset.component({ sessionId: 'sess-standard', useSessions, useMenuOpenState: menu });
    assert.equal(standard, null);
    const unknown = reset.component({ sessionId: 'sess-unknown', useSessions, useMenuOpenState: menu });
    assert.equal(unknown, null);
    await sleep(20);
    assert.equal(fetchCalls.some((url) => url.includes('session-reset/state')), false, 'non-team sessions must not probe session-reset/state');

    const team = reset.component({ sessionId: 'sess-team', useSessions, useMenuOpenState: menu });
    assert.ok(team, 'moss-team session keeps the reset menu item');
    assert.equal(team.props['data-moss-session-reset'], 'sess-team');
    await sleep(20);
    assert.equal(fetchCalls.some((url) => url.includes('session-reset/state?sessionId=sess-team')), true);

    const legacyHost = reset.component({ sessionId: 'sess-standard', useMenuOpenState: menu });
    assert.ok(legacyHost, 'older shells without useSessions keep the original menu item');
  });
});

test('m332 team preset gate markers are present in the vendored client and unified product', () => {
  const legacy = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  for (const marker of [
    'function TabTitleWithSessions({ sessionId, useSessions })',
    'if (preset !== "moss-team") return null;',
    'function MossGuideEntryCard(',
    'name: "sidebar.right.tab.guide.entry", key: KIND',
    'className: "moss-guide-entry"',
    '.moss-guide-entry{display:flex',
    'data-moss-guide-hidden',
    '[data-sidebar-right-guide]>div:has(>[data-moss-guide-hidden]){display:none}',
    'sessions: typeof props.useSessions === "function" ? props.useSessions : null',
    'const presetAllowed = !readers.sessions || readers.sessions((sessionState) => presetOfSessionState(sessionState, sessionId)) === "moss-team";',
    'if (archivedByList || !presetAllowed) return undefined;',
    'if (archivedByList || gate.hidden || !presetAllowed) return null;',
  ]) assert.equal(legacy.includes(marker), true, 'missing m332 preset gate marker: ' + marker);
  const unified = fs.readFileSync(path.join(nodeDir, 'client-unified.js'), 'utf8');
  for (const marker of ['MossGuideEntry', 'sidebar.right.tab.guide.entry', 'moss-guide-entry', 'presetAllowed']) {
    assert.equal(unified.includes(marker), true, 'unified client missing: ' + marker);
  }
});

test('m332 round2: settings.section registers an inline MOSS section that picks a moss-team session', async () => {
  const { registrations, sandbox } = loadUnified(path.join(nodeDir, 'client-unified.js'));
  const exportsObject = registrations[0].factory((id) => { if (id === 'react') return createFakeReact(); throw new Error('no module ' + id); });
  const fetchCalls = [];
  const sessionsState = {
    ids: ['sess-standard', 'sess-team', 'sess-team-newer'],
    byId: {
      'sess-standard': { projectionValues: { agentPreset: 'cordis' }, retainedBy: { mainView: 1 }, updatedAt: 10 },
      'sess-team': { projectionValues: { agentPreset: 'moss-team' }, updatedAt: 5 },
      'sess-team-newer': { projectionValues: { agentPreset: 'moss-team' }, updatedAt: 20 },
    },
  };
  const harness = applyPlugin(exportsObject, sandbox, fetchCalls, { sessionsState });
  try {
    const section = slotOf(harness, 'settings.section', 'moss-team');
    assert.equal(section.definition.order, 25);
    assert.equal(typeof section.definition.label, 'function');
    assert.equal(section.definition.label(), 'MOSS 团队');
    const icon = slotOf(harness, 'settings.section.icon', 'moss-team');
    assert.equal(typeof icon.component, 'function');
    const closed = [];
    const tree = section.component({ close: () => closed.push(true) });
    assert.ok(tree && tree.type === 'div', 'inline settings section renders a root element');
    assert.equal(tree.props['data-moss-settings-shell'], true);
    assert.equal(tree.props.role, undefined, 'inline section is not an overlay dialog');
    assert.equal(fetchCalls.some((url) => url === '/moss-team/config?sessionId=sess-team-newer'), true, 'global settings picks the most recent moss-team session when the current one is not moss-team');
  } finally {
    harness.release();
  }
});

test('m332 round2: constraint-rule toggle sends sessionId and migration notice now covers the full composer card', () => {
  const legacy = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  for (const marker of [
    'revision: rules.configRevision, sessionId: settingsSessionIdOf(ctx) })',
    'function settingsSessionIdOf(ctx)',
    'return teamModelProjectionValueOf(snapshot, id, "agentPreset") === "moss-team";',
    'name: "settings.section", id: SETTINGS_SECTION_ID, order: SETTINGS_SECTION_ORDER, label: () => SETTINGS_SECTION_LABEL',
    'name: "settings.section.icon", id: SETTINGS_SECTION_ID',
    'overlay: false, onClose: typeof slotProps?.close === "function" ? slotProps.close : null',
    'const [cardHeight, setCardHeight] = React.useState(0);',
    'className: "moss-migration-notice"',
    'data-moss-migration-hint',
    '仅向 leader 发送迁移提示，不会自动导入或删除旧数据。',
    'const overlayStyle = cardHeight > 0 ? { height: `${cardHeight}px` } : { minHeight: "56px" };',
  ]) assert.equal(legacy.includes(marker), true, 'missing m332 round2 marker: ' + marker);
  for (const forbidden of ['trailingInset', 'card.querySelector("[data-moss-team-model-trigger]")']) assert.equal(legacy.includes(forbidden), false, 'm332 trailing inset must be superseded by full-card overlay: ' + forbidden);
  const unified = fs.readFileSync(path.join(nodeDir, 'client-unified.js'), 'utf8');
  for (const marker of ['settingsSessionIdOf', 'moss-migration-notice', 'data-moss-migration-hint', 'settings.section.icon']) assert.equal(unified.includes(marker), true, 'unified client missing: ' + marker);
});
