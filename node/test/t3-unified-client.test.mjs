import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const repoDir = path.resolve(nodeDir, '..');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const LEGACY_MARKERS = ['const KIND = "moss-tasks"', 'rightTabs.register({', 'DISCUSSION_ACTION_HINTS', 'data-moss-task-row', 'data-moss-discussion-action', 'TeamModelSettingsButton', 'const TEAM_MODEL_SLOT = "conversation.input.activity";'];
const GATE_MARKERS = ['function createGate', '__MOSS_CLIENT_GATE__', 'leader-sessions', '/moss-team/client/health', '/moss-team/client/authority'];

function fakeReact() {
  return {
    createElement: (...args) => args,
    Fragment: 'Fragment',
    Component: class Component {},
    createContext: () => ({ Provider: null, Consumer: null }),
    useContext: () => null,
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: factory => factory(),
    useCallback: callback => callback,
    useRef: value => ({ current: value }),
    useSyncExternalStore: subscribe => subscribe(),
    memo: component => component,
    forwardRef: component => component,
    lazy: factory => factory,
  };
}

function fakeRequire(id) {
  if (id === 'react') return fakeReact();
  throw new Error('module not found in isolated client probe: ' + id);
}

function loadUnifiedBundle(file) {
  const registrations = [];
  const sandbox = { console, AbortController, URL, Date, Promise, TextEncoder, Object, Symbol, Error };
  const timers = new Set();
  sandbox.__mossTimers = timers;
  sandbox.setInterval = (fn, ms, ...args) => { const handle = setInterval(fn, ms, ...args); timers.add(handle); return handle; };
  sandbox.setTimeout = (fn, ms, ...args) => { let handle = null; handle = setTimeout(() => { timers.delete(handle); fn(); }, ms, ...args); timers.add(handle); return handle; };
  sandbox.clearInterval = handle => { timers.delete(handle); clearInterval(handle); };
  sandbox.clearTimeout = handle => { timers.delete(handle); clearTimeout(handle); };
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

function waitFor(predicate, attempts = 200, intervalMs = 10) {
  return (async () => {
    for (let index = 0; index < attempts; index += 1) {
      const value = predicate();
      if (value) return value;
      await sleep(intervalMs);
    }
    return null;
  })();
}

async function applyUnified(exportsObject, sandbox, { failLegacy = false } = {}) {
  const blocks = new Map();
  const blocksApi = {
    storeFor: id => ({ getSnapshot: () => blocks.get(id) }),
    set: (id, value) => { if (value === undefined) blocks.delete(id); else blocks.set(id, value); },
  };
  const slotRegs = [];
  const slotInjections = [];
  const rightTabs = [];
  const cleanups = [];
  const injectedDeps = [];
  const slots = {
    inject(name, generator) {
      slotInjections.push(name);
      const iterator = generator();
      let guard = 0;
      while (!(closed => closed || guard > 100)(iterator.next().done)) { guard += 1; }
      return () => {};
    },
    register(definition, component) {
      slotRegs.push({ definition, component });
      return () => {};
    },
  };
  const rightTabsApi = { register(definition) { rightTabs.push(definition); return () => {}; } };
  const sessions = { list: { getSnapshot: () => ({ ids: ['sess-leader'] }), subscribe: () => () => {} } };
  const conversation = { blocks: blocksApi };
  const services = { slots, sidebarRightTabs: rightTabsApi, sessions, conversation };
  const ctx = {
    conversation,
    sessions,
    sidebarRight: null,
    get(name) {
      if (failLegacy && name === 'slots') throw new Error('legacy slots service unavailable (probe)');
      return Object.prototype.hasOwnProperty.call(services, name) ? services[name] : undefined;
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose; },
    on(event, callback) { if (event === 'dispose') cleanups.push(callback); },
    inject(deps, callback) { injectedDeps.push(deps); try { callback(services); } catch { /* optional service scope */ } },
  };
  const calls = [];
  sandbox.fetch = async url => {
    const target = String(url);
    calls.push(target);
    if (target.includes('/moss-team/client/leader-sessions')) return { ok: true, status: 200, json: async () => ({ leaders: ['sess-leader'] }) };
    if (target.includes('/moss-team/client/health')) return { ok: true, status: 200, json: async () => ({ status: 'ready' }) };
    if (target.includes('/moss-team/client/authority')) return { ok: true, status: 200, json: async () => ({ sessionId: 'sess-leader', role: 'leader', initialized: true, authorizable: true, code: 'authorizable', authoritySeq: 3, leaderEpoch: 4, leaderSessionId: 'sess-leader', teamId: 'team-1', managed: true }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  sandbox.document.addEventListener = () => {};
  let api = null;
  let thrown = null;
  try {
    api = exportsObject.apply(ctx, { stableSuccesses: 1, intervalMs: 5000, failureIntervalMs: 20, verificationIntervalMs: 20, leaderPollMs: 30, fetchTimeoutMs: 500 });
  } catch (error) {
    thrown = error;
  }
  return { api, thrown, blocks, blocksApi, slotRegs, slotInjections, rightTabs, cleanups, injectedDeps, calls, ctx };
}

function assertUnifiedExports(exportsObject, expectedModuleId) {
  assert.equal(exportsObject.name, 'moss-team-unified-client');
  assert.equal(typeof exportsObject.apply, 'function');
  assert.deepEqual(Array.from(exportsObject.inject).sort(), ['conversation', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'slots']);
  assert.equal(typeof exportsObject.__test.gate.createGate, 'function');
  assert.equal(typeof exportsObject.__test.gate.mossRequestCurrent, 'function');
  assert.equal(typeof exportsObject.__test.legacy.getSummaryStore, 'function');
  assert.equal(typeof exportsObject.__test.legacy.discussionActionHintOf, 'function');
  assert.equal(exportsObject.__test.moduleId, expectedModuleId);
  assert.deepEqual(Array.from(exportsObject.__test.gateInject), ['conversation', 'sessions', 'slots', 'sidebarRightTabs']);
  assert.deepEqual(Array.from(exportsObject.__test.legacyInject), ['slots', 'sidebarRight', 'sidebarRightTabs', 'sessions']);
}

async function assertBothApplied(exportsObject, sandbox) {
  const harness = await applyUnified(exportsObject, sandbox);
  try {
    assert.equal(harness.thrown, null);
    assert.equal(typeof harness.api, 'object');
    assert.equal(sandbox.__MOSS_CLIENT_GATE__, harness.api);
    assert.equal(harness.slotRegs.some(entry => entry.definition.name === 'main' && entry.definition.key === 'moss-tasks'), true, 'legacy task panel main slot missing');
    assert.equal(harness.slotRegs.some(entry => entry.definition.name === 'sidebar.right.pane.tab' && entry.definition.key === 'moss-tasks'), true, 'legacy sidebar task panel tab missing');
    assert.equal(harness.slotRegs.some(entry => entry.definition.name === 'sidebar.right.pane.tab.title' && entry.definition.key === 'moss-tasks'), true, 'legacy task panel title slot missing');
    assert.equal(harness.slotRegs.some(entry => entry.definition.name === 'conversation.input.activity' && entry.definition.id === 'moss-team-model-settings'), true, 'legacy model settings slot missing');
    assert.equal(harness.slotInjections.includes('main') && harness.slotInjections.includes('sidebar.right.pane.tab') && harness.slotInjections.includes('conversation.input.activity'), true);
    assert.equal(harness.rightTabs.some(tab => tab.id === 'moss-tasks' && tab.kind === 'moss-tasks' && tab.keepMounted === true), true, 'legacy right sidebar tab registration missing');
    assert.equal(harness.rightTabs.find(tab => tab.id === 'moss-tasks').guide.some(entry => entry.id === 'moss-tasks'), true);
    assert.equal(harness.injectedDeps.some(deps => Array.isArray(deps) && deps.includes('modelDirectories')), true);
    const readyGate = await waitFor(() => {
      const gate = harness.api.gates.get('sess-leader');
      return gate && gate.state && gate.state.blocked === false && gate.state.lastCode === 'ready' ? gate : null;
    });
    assert.equal(Boolean(readyGate), true, 'gate did not reach ready for trusted managed leader');
    assert.equal(harness.api.currentLeaderIds().includes('sess-leader'), true);
    assert.equal(harness.calls.some(url => url.includes('/moss-team/client/leader-sessions')), true);
    assert.equal(harness.calls.some(url => url.includes('/moss-team/client/health')), true);
    assert.equal(harness.calls.some(url => url.includes('/moss-team/client/authority?sessionId=sess-leader')), true);
    return harness;
  } finally {
    for (const dispose of [...harness.cleanups].reverse()) { try { dispose(); } catch { /* cleanup best effort */ } }
    clearSandbox(sandbox);
  }
}

test('T3 unified ./client: package exports/files/manifest reference one reproducible package-named artifact; legacy sources stay repo-only', () => {
  const pkg = readJson(path.join(nodeDir, 'package.json'));
  const manifest = readJson(path.join(nodeDir, 'runtime-assets.manifest.json'));
  const build = readJson(path.join(nodeDir, 'client-build.manifest.json'));
  assert.equal(pkg.name, '@550w/dsh-moss-team');
  assert.equal(pkg.exports['./client'], './client-unified.js');
  assert.equal(pkg.exports['./client'].includes('client-bundle'), false);
  assert.equal(pkg.exports['./client'].includes('client-gate-entry'), false);
  assert.equal(pkg.files.includes('client-unified.js'), true);
  assert.equal(pkg.files.includes('client-build.manifest.json'), true);
  assert.equal(pkg.files.some(pattern => pattern.includes('dsh-ui') || pattern.includes('client-gate-entry') || pattern.includes('client-bundle')), false);
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.deepEqual(pkg.dsh.client.inject, ['@deepseek-ai/dsh-api-session-controller', '@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar-right', '@deepseek-ai/dsh-client-ui-workspace', '@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-plugin-manager']);
  assert.deepEqual(manifest.counts, { toolsParams: 33, adapter: 39, prompts: 6, constraint: 25, ui: 21, packageRuntimeFiles: 5, hostRuntime: 4, hostBinaries: 8 });
  assert.deepEqual(manifest.groups.ui.map(entry => entry.path).filter(item => item.startsWith('dsh-ui')), []);
  assert.deepEqual(manifest.groups.packageRuntimeFiles.map(entry => entry.path).sort(), ['HOST-CONFIG.md', 'client-build.manifest.json', 'client-gate-plugin.js', 'client-unified.js', 'cordis.patch.yml']);
  assert.equal(build.schema, 'moss-team-client-build/v1');
  assert.equal(build.moduleId, '@550w/dsh-moss-team');
  assert.equal(build.version, '0.3.1-rc.4');
  assert.equal(build.sources.length, 2);
  const gateSource = build.sources.find(source => source.role === 'gate');
  const legacySource = build.sources.find(source => source.role === 'legacy-ui');
  assert.equal(gateSource.path, 'client-gate-entry.js');
  assert.equal(gateSource.packaged, false);
  assert.equal(gateSource.sourceModuleId, '@moss-team/dsh-adapter');
  assert.equal(legacySource.path, 'dsh-ui/legacy-client.js');
  assert.equal(legacySource.packaged, false);
  assert.equal(legacySource.provenancePatchedSha256, '3958ec42b284aaba9a0ee72cfce09aae13b57399bcd57c823a0a89ccad1ff029');
  assert.equal(legacySource.provenancePatches, 58);
  assert.equal(legacySource.provenanceEdits, 195);
  const product = fs.readFileSync(path.join(nodeDir, 'client-unified.js'));
  assert.equal(product.length, build.product.bytes);
  assert.equal(product.length > 900000, true);
  assert.equal(sha256(product), build.product.sha256);
  assert.equal(product.includes('\r'), false, 'unified artifact must be LF deterministic');
  const productText = product.toString('utf8');
  assert.equal((productText.match(/window\.__ModuleLoader__\.load\(/g) || []).length, 1);
  assert.equal(productText.includes('\tid: "@550w/dsh-moss-team",'), true);
  assert.equal(productText.includes('@moss-team/dsh-adapter'), false);
  assert.equal(productText.includes('__DSH_BOOT__'), false, 'unified client must not overwrite the DSH boot graph global');
  assert.equal(productText.includes('dsh-ui/package.json') || productText.includes('server-stub.js'), false, 'unified artifact must not depend on nested private legacy package/stub');
  for (const marker of [...LEGACY_MARKERS, ...GATE_MARKERS]) assert.equal(productText.includes(marker), true, 'unified artifact missing marker: ' + marker);
  assert.equal(productText.startsWith('/* @generated by node/scripts/build-client.mjs'), true);
  const check = spawnSync(process.execPath, [path.join(nodeDir, 'scripts', 'build-client.mjs'), '--check'], { cwd: nodeDir, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.equal(check.status, 0, check.stderr);
  const checkReport = JSON.parse(check.stdout);
  assert.equal(checkReport.ok, true);
  assert.deepEqual(checkReport.mismatches, []);
  assert.equal(checkReport.sha256, build.product.sha256);
  assert.equal(checkReport.moduleId, pkg.name);
  assert.equal(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js')).length, legacySource.bytes);
  assert.equal(sha256(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'))), legacySource.sha256);
});

test('T3 unified ./client runtime: one package-named registration exposes gate + complete vendored task panel and applies both together', async () => {
  const { registrations, sandbox } = loadUnifiedBundle(path.join(nodeDir, 'client-unified.js'));
  try {
    assert.equal(registrations.length, 1);
    const registration = registrations[0];
    assert.equal(registration.id, '@550w/dsh-moss-team');
    assert.equal(typeof registration.factory, 'function');
    const exportsObject = registration.factory(fakeRequire);
    assertUnifiedExports(exportsObject, '@550w/dsh-moss-team');
    await assertBothApplied(exportsObject, sandbox);
    assert.equal(sandbox.__DSH_BOOT__, undefined, 'unified client must not write the DSH boot global');
  } finally { clearSandbox(sandbox); }
});

test('T3 unified ./client failure isolation: gate still applies when legacy panel setup throws (and the error is surfaced)', async () => {
  const { registrations, sandbox } = loadUnifiedBundle(path.join(nodeDir, 'client-unified.js'));
  try {
    const exportsObject = registrations[0].factory(fakeRequire);
    const harness = await applyUnified(exportsObject, sandbox, { failLegacy: true });
    try {
      assert.ok(harness.thrown);
      assert.match(String(harness.thrown?.message || harness.thrown), /legacy slots service unavailable/);
      assert.equal(harness.api, null);
      const gateApi = sandbox.__MOSS_CLIENT_GATE__;
      assert.equal(typeof gateApi, 'object');
      assert.equal(typeof gateApi.gates.get, 'function');
      assert.equal(harness.slotRegs.length, 0);
      const readyGate = await waitFor(() => {
        const gate = gateApi.gates.get('sess-leader');
        return gate && gate.state && gate.state.blocked === false && gate.state.lastCode === 'ready' ? gate : null;
      });
      assert.equal(Boolean(readyGate), true, 'gate must still become ready when legacy apply threw');
    } finally {
      for (const dispose of [...harness.cleanups].reverse()) { try { dispose(); } catch { /* best effort */ } }
    }
  } finally { clearSandbox(sandbox); }
});

test('T3 unified ./client tarball proof: npm pack selfcheck extracts one client-unified.js that registers and applies gate + full panel in isolation', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-t3-client-proof-'));
  try {
    const reportFile = path.join(tempRoot, 'pack-report.json');
    const keepDir = path.join(tempRoot, 'kept');
    const packed = spawnSync(process.execPath, [path.join(nodeDir, 'scripts', 'pack-selfcheck.mjs'), '--stage', 't1', `--report=${reportFile}`, `--keep=${keepDir}`], { cwd: nodeDir, encoding: 'utf8', windowsHide: true, timeout: 180000, maxBuffer: 32 * 1024 * 1024 });
    assert.equal(packed.status, 0, (packed.stderr || '') + (packed.stdout || '').slice(-800));
    const summary = JSON.parse(packed.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.t1SkeletonPass, true);
    assert.equal(summary.errors.length, 0);
    assert.equal(summary.pending.some(item => item.task === 'T3'), false);
    assert.equal(summary.clientSelfcheckFromExtractedTarball.moduleId, '@550w/dsh-moss-team');
    assert.equal(summary.clientSelfcheckFromExtractedTarball.registrations, 1);
    assert.equal(summary.clientSelfcheckFromExtractedTarball.gateFace, true);
    assert.equal(summary.clientSelfcheckFromExtractedTarball.legacySummaryFace, true);
    assert.equal(summary.clientSelfcheckFromExtractedTarball.legacyDiscussionFace, true);
    assert.equal(summary.fileCount, 169);
    assert.deepEqual(summary.bundleSelfcheckFromExtractedTarball.rows, [{ rowId: 'dsh-moss-team', moduleName: '@550w/dsh-moss-team' }, { rowId: 'preset-moss-team', moduleName: '@deepseek-ai/dsh-agent-preset' }]);
    assert.equal(summary.bundleSelfcheckFromExtractedTarball.locales.en.title, 'MOSS团队');
    assert.equal(summary.bundleSelfcheckFromExtractedTarball.locales.zh.title, 'MOSS团队');
    assert.equal(summary.bundleSelfcheckFromExtractedTarball.iconBytes > 0, true);
    const report = readJson(reportFile);
    assert.equal(report.files.some(entry => entry.path === 'client-unified.js'), true);
    assert.equal(report.files.some(entry => entry.path === 'client-build.manifest.json'), true);
    assert.equal(report.files.some(entry => entry.path === 'client-gate-entry.js'), false);
    assert.equal(report.files.some(entry => entry.path.startsWith('dsh-ui/')), false);
    assert.equal(report.files.some(entry => entry.path === 'client-bundle.js'), false);
    assert.equal(report.files.filter(entry => entry.path === 'package.json').length, 1);
    assert.equal(report.files.some(entry => entry.path === 'icon.svg'), true);
    assert.equal(report.files.some(entry => entry.path === 'locale/en.json'), true);
    assert.equal(report.files.some(entry => entry.path === 'locale/zh.json'), true);
    assert.equal(report.files.some(entry => entry.path.endsWith('/package.json') && entry.path !== 'package.json'), false);
    assert.equal(report.files.some(entry => /(^|\/)server-stub\.js$/.test(entry.path)), false);
    const tarball = path.join(keepDir, '550w-dsh-moss-team-0.3.1-rc.4.tgz');
    assert.equal(fs.existsSync(tarball), true);
    const extractDir = path.join(tempRoot, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });
    const tarExe = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe');
    const extracted = spawnSync(tarExe, ['-xzf', tarball, '-C', extractDir], { encoding: 'utf8', windowsHide: true });
    assert.equal(extracted.status, 0, extracted.stderr);
    const extractedRoot = path.join(extractDir, 'package');
    assert.equal(fs.existsSync(path.join(extractedRoot, 'dsh-ui')), false);
    assert.equal(fs.existsSync(path.join(extractedRoot, 'client-gate-entry.js')), false);
    assert.equal(fs.existsSync(path.join(extractedRoot, 'client-bundle.js')), false);
    const extractedPkg = readJson(path.join(extractedRoot, 'package.json'));
    assert.equal(extractedPkg.exports['./client'], './client-unified.js');
    assert.equal(extractedPkg.exports['./icon'], './icon.svg');
    assert.equal(extractedPkg.exports['./locale/en.json'], './locale/en.json');
    assert.equal(extractedPkg.exports['./locale/zh.json'], './locale/zh.json');
    const extractedProduct = fs.readFileSync(path.join(extractedRoot, 'client-unified.js'));
    const repoProduct = fs.readFileSync(path.join(nodeDir, 'client-unified.js'));
    assert.equal(Buffer.compare(extractedProduct, repoProduct), 0, 'packed client-unified.js must equal repository artifact (LF-normalized bytes may differ only if pack rewrites; expected byte-identical)');
    const extractedBuild = readJson(path.join(extractedRoot, 'client-build.manifest.json'));
    assert.equal(extractedBuild.product.sha256, sha256(extractedProduct));
    const { registrations, sandbox } = loadUnifiedBundle(path.join(extractedRoot, 'client-unified.js'));
    try {
      assert.equal(registrations.length, 1);
      assert.equal(registrations[0].id, '@550w/dsh-moss-team');
      const exportsObject = registrations[0].factory(fakeRequire);
      assertUnifiedExports(exportsObject, '@550w/dsh-moss-team');
      const harness = await assertBothApplied(exportsObject, sandbox);
      assert.equal(harness.slotRegs.some(entry => entry.definition.name === 'main' && entry.definition.key === 'moss-tasks'), true);
    } finally { clearSandbox(sandbox); }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
