import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLeaderMode } from '../ui/console-dto.js';
import { createWorkspaceConsoleController } from '../ui/console-controller.js';
import { createWorkspaceConsole } from '../ui/index.js';
import { renderConsole } from '../ui/console-view.js';
import { createBrowserSettingsClient } from '../ui/settings-client.js';

function leaderMode(overrides = {}) {
  const base = {
    mode: 'normal', valid: true, modes: ['normal', 'commander', 'hero'], ownerSessionId: 'leader-sess', leaderEpoch: 5, revision: 1, updatedAtMs: 1000, toolPolicyRevision: 1,
    commander: { enabled: false, defaultWhitelist: ['dmt_*', 'tdb_recall'], whitelist: ['dmt_*', 'tdb_recall', 'send_message'], effectiveWhitelist: ['dmt_*', 'tdb_recall'], whitelistRevision: 2 },
    hero: { toolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'], fallbackToDefault: false, rejectedEntries: 0 },
  };
  return { ...base, ...overrides };
}

function walk(node, visit) { if (!node || typeof node !== 'object') return; if (Array.isArray(node)) { for (const c of node) walk(c, visit); return; } visit(node); if (node.children) for (const c of node.children) walk(c, visit); }
function findAll(root, pred) { const out = []; walk(root, (n) => { if (n.props && pred(n)) out.push(n); }); return out; }
const byAttr = (name, value) => (n) => value === undefined ? n.props[name] !== undefined : n.props[name] === value;
function textOf(node) { if (node === null || node === undefined) return ''; if (typeof node === 'string' || typeof node === 'number') return String(node); if (Array.isArray(node)) return node.map(textOf).join(''); if (Object.prototype.hasOwnProperty.call(node, 'text')) return node.text; return (node.children ?? []).map(textOf).join(''); }

function fakeSettings(initial = leaderMode(), { failFirst = false, delayMs = 0 } = {}) {
  let state = structuredClone(initial);
  const calls = [];
  let fail = failFirst;
  return {
    calls,
    get state() { return state; },
    async getLeaderMode() { calls.push({ op: 'get' }); return structuredClone(state); },
    async setLeaderMode(payload) {
      calls.push({ op: 'set', ...payload });
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (fail) { fail = false; throw Object.assign(new Error('unavailable'), { code: 'operation_failed', retryable: true }); }
      if (payload.expectedLeaderEpoch !== state.leaderEpoch) throw Object.assign(new Error('stale'), { code: 'stale_leader_epoch', retryable: false });
      state = { ...state, mode: payload.mode, revision: state.revision + 1, toolPolicyRevision: state.toolPolicyRevision + 1, updatedAtMs: 2000, commander: { ...state.commander, enabled: payload.mode === 'commander', effectiveWhitelist: payload.mode === 'commander' ? [...state.commander.whitelist] : ['dmt_*', 'tdb_recall'] } };
      return { ok: true, state: structuredClone(state), executed: true };
    },
  };
}

test('leader mode DTO normalizes valid/invalid states and whitelist/blacklist', () => {
  const n = normalizeLeaderMode(leaderMode({ mode: 'hero' }));
  assert.equal(n.mode, 'hero'); assert.equal(n.valid, true);
  assert.deepEqual(n.hero.toolBlacklist, ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange']);
  assert.deepEqual(n.commander.defaultWhitelist, ['dmt_*', 'tdb_recall']);
  const bad = normalizeLeaderMode(leaderMode({ mode: 'bogus', valid: false }));
  assert.equal(bad.mode, 'invalid'); assert.equal(bad.valid, false);
  const missing = normalizeLeaderMode(leaderMode({ mode: undefined, valid: undefined }));
  assert.equal(missing.mode, 'invalid');
});

test('leader mode controller: three-state switch is non-optimistic, single submit while pending, failure keeps old state and retry reuses commandId', async () => {
  const settings = fakeSettings(leaderMode(), { failFirst: true, delayMs: 10 });
  const console = createWorkspaceConsoleController({ teamId: 'team-1', settings, now: () => 5000, generateId: () => 'id-1' });
  assert.equal(await console.loadLeaderMode(), true);
  assert.equal(console.getState().settings.leaderMode.mode, 'normal');

  const first = console.setLeaderMode('commander');
  const second = console.setLeaderMode('hero');
  assert.equal(console.getState().settings.leaderMode.mode, 'normal', 'no optimistic flip while saving');
  assert.equal(console.getState().settings.leaderModeAction.pending, true);
  assert.equal((await second).ok, false, 'second click while pending is rejected');
  const failed = await first;
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'operation_failed');
  assert.equal(console.getState().settings.leaderMode.mode, 'normal', 'failure keeps the old authoritative mode');
  assert.equal(console.getState().settings.leaderModeAction.pending, false);
  const firstCall = settings.calls.filter((c) => c.op === 'set')[0];
  assert.equal(settings.calls.filter((c) => c.op === 'set').length, 1);
  assert.equal(firstCall.mode, 'commander'); assert.equal(firstCall.expectedLeaderEpoch, 5); assert.match(firstCall.commandId, /^leader-mode-/);

  const retried = await console.setLeaderMode('commander');
  assert.equal(retried.ok, true);
  const setCalls = settings.calls.filter((c) => c.op === 'set');
  assert.equal(setCalls.length, 2);
  assert.equal(setCalls[1].commandId, setCalls[0].commandId, 'retry reuses the same commandId');
  assert.equal(console.getState().settings.leaderMode.mode, 'commander');
  assert.equal(console.getState().settings.leaderModeAction.receipt.mode, 'commander');

  assert.equal((await console.setLeaderMode('commander')).noop, true, 'same mode is a no-op');

  const hero = await console.setLeaderMode('hero');
  assert.equal(hero.ok, true);
  assert.equal(console.getState().settings.leaderMode.mode, 'hero');
  assert.equal(settings.calls.filter((c) => c.op === 'set').length, 3);
});

test('leader mode controller: invalid state and unavailable gateway fail closed without optimistic state', async () => {
  const invalidSettings = fakeSettings(leaderMode({ mode: 'corrupt', valid: false }));
  const c1 = createWorkspaceConsoleController({ teamId: 'team-1', settings: invalidSettings, now: () => 1, generateId: () => 'x' });
  await c1.loadLeaderMode();
  const denied = await c1.setLeaderMode('normal');
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'invalid_leader_mode');
  assert.equal(invalidSettings.calls.filter((c) => c.op === 'set').length, 0, 'invalid state never submits');
  const tree = renderConsole(c1.getState(), c1);
  assert.equal(findAll(tree, byAttr('data-moss-leader-mode-invalid')).length, 1);
  assert.ok(findAll(tree, byAttr('data-moss-leader-mode-option', 'hero'))[0].props.disabled);

  const readOnly = fakeSettings(leaderMode({ readOnly: true }));
  const c2 = createWorkspaceConsoleController({ teamId: 'team-1', settings: readOnly, now: () => 1, generateId: () => 'x' });
  await c2.loadLeaderMode();
  assert.equal((await c2.setLeaderMode('hero')).ok, false);
  assert.equal(readOnly.calls.filter((c) => c.op === 'set').length, 0);
  assert.ok(findAll(renderConsole(c2.getState(), c2), byAttr('data-moss-leader-mode-option', 'normal'))[0].props.disabled);

  const missing = createWorkspaceConsoleController({ teamId: 'team-1', now: () => 1 });
  const unavailable = await missing.setLeaderMode('hero');
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, 'tool_gateway_unavailable');
});

test('leader mode view: three-state selector, description, hero hides whitelist and shows blacklist, commander shows whitelist, load error shows explicit unavailable', async () => {
  const settings = fakeSettings(leaderMode({ mode: 'hero' }));
  const console = createWorkspaceConsoleController({ teamId: 'team-1', settings, now: () => 1, generateId: () => 'x' });
  await console.loadLeaderMode();
  const state = console.getState();
  state.capabilities.settings = true;
  state.section = 'settings';
  state.settings.phase = 'ready';
  let tree = renderConsole(state, console);
  assert.equal(findAll(tree, byAttr('data-moss-settings-leader-mode')).length, 1);
  assert.equal(findAll(tree, byAttr('data-moss-leader-mode-option')).length, 3);
  assert.deepEqual(findAll(tree, byAttr('data-moss-leader-mode-option')).map((n) => n.props['data-moss-leader-mode-option']), ['normal', 'commander', 'hero']);
  assert.equal(findAll(tree, byAttr('data-moss-leader-mode-option', 'hero'))[0].props['data-moss-leader-mode-selected'], 'true');
  assert.equal(findAll(tree, byAttr('data-moss-leader-mode-option', 'hero'))[0].props.className.includes('moss-button-primary'), true);
  assert.equal(findAll(tree, byAttr('data-moss-leader-mode-whitelist')).length, 0, 'hero must not show current whitelist');
  assert.equal(findAll(tree, byAttr('data-moss-settings-commander')).length, 0, 'legacy commander card is replaced by the leader-mode card');
  const blacklist = findAll(tree, byAttr('data-moss-leader-mode-blacklist-item')).map((n) => n.props['data-moss-leader-mode-blacklist-item']);
  assert.deepEqual(blacklist, ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange']);
  assert.match(textOf(findAll(tree, byAttr('data-moss-leader-mode-description'))[0]), /任务板/);

  state.settings.leaderMode = normalizeLeaderMode(leaderMode({ mode: 'commander' }));
  state.settings.leaderMode.commander.effectiveWhitelist = ['dmt_*', 'tdb_recall', 'send_message'];
  tree = renderConsole(state, console);
  assert.equal(findAll(tree, byAttr('data-moss-leader-mode-whitelist')).length, 1);
  assert.equal(findAll(tree, byAttr('data-moss-leader-mode-blacklist')).length, 0);
  assert.ok(findAll(tree, byAttr('data-moss-leader-mode-whitelist-item')).map((n) => n.props['data-moss-leader-mode-whitelist-item']).includes('send_message'));

  const clicks = [];
  const actions = { ...console, setLeaderMode: (mode) => clicks.push(mode) };
  tree = renderConsole(state, actions);
  findAll(tree, byAttr('data-moss-leader-mode-option', 'hero'))[0].props.onClick();
  findAll(tree, byAttr('data-moss-leader-mode-option', 'normal'))[0].props.onClick();
  assert.deepEqual(clicks, ['hero', 'normal']);

  // load error: explicit error + retry, no fabricated state
  const failing = { async getLeaderMode() { throw Object.assign(new Error('down'), { code: 'operation_failed', retryable: true }); } };
  const c2 = createWorkspaceConsoleController({ teamId: 'team-1', settings: failing, now: () => 1 });
  await c2.loadLeaderMode();
  const s2 = c2.getState(); s2.capabilities.settings = true; s2.section = 'settings'; s2.settings.phase = 'ready';
  const tree2 = renderConsole(s2, c2);
  assert.equal(findAll(tree2, byAttr('data-moss-leader-mode-load-error')).length, 1);
  assert.equal(findAll(tree2, byAttr('data-moss-leader-mode-option')).length, 0);
  assert.ok(findAll(tree2, byAttr('data-moss-leader-mode-reload')).length >= 1);
});

test('browser settings client calls fixed leader-mode route and maps server errors', async () => {
  const calls = [];
  const client = createBrowserSettingsClient({ teamId: 'team-1', fetchImpl: async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ ok: true, state: leaderMode({ mode: 'hero', revision: 2 }), executed: true }), { status: 200, headers: { 'content-type': 'application/json' } }); } });
  await client.getLeaderMode();
  assert.equal(calls[0].url, '/moss-team/client/settings/leader-mode?teamId=team-1');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.credentials, 'same-origin');
  await client.setLeaderMode({ mode: 'hero', expectedLeaderEpoch: 5, commandId: 'leader-mode-1' });
  assert.equal(calls[1].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].init.body), { mode: 'hero', expectedLeaderEpoch: 5, commandId: 'leader-mode-1' });
  const conflict = createBrowserSettingsClient({ teamId: 'team-1', fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'stale_leader_epoch', message: 'stale', retryable: false } }), { status: 409 }) });
  await assert.rejects(() => conflict.setLeaderMode({ mode: 'hero', expectedLeaderEpoch: 4, commandId: 'x' }), (e) => e.code === 'stale_leader_epoch' && e.retryable === false);
  assert.throws(() => createBrowserSettingsClient({ teamId: '../bad', fetchImpl: async () => new Response('{}') }), (e) => e.code === 'invalid_team');
});

test('createWorkspaceConsole composes the browser settings client when not injected', () => {
  const console = createWorkspaceConsole({ teamId: 'team-1', fetchImpl: async () => new Response('{}', { status: 200 }) });
  assert.equal(typeof console.settingsClient.getLeaderMode, 'function');
  assert.equal(typeof console.controller.setLeaderMode, 'function');
});
