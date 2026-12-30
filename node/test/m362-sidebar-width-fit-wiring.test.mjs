import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const legacy = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');

function loadInstall() {
  const start = legacy.indexOf('function fitMossSidebarLayout(');
  const end = legacy.indexOf('function apply(ctx, config = {}) {', start);
  assert.ok(start >= 0 && end > start);
  const body = legacy.slice(start, end);
  const factory = new Function('KIND', 'window', body + '; return { fitMossSidebarLayout, installMossSidebarWidthFit };');
  const listeners = new Map();
  const timers = new Map();
  let nextTimer = 1;
  const fakeWindow = {
    innerWidth: 1582,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    setTimeout(fn) { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const api = factory('moss-tasks', fakeWindow);
  return { api, fakeWindow, listeners, timers };
}

function fixtureLayout() {
  return {
    rootId: 'split-1',
    nodes: {
      'split-1': { kind: 'split', id: 'split-1', axis: 'row', children: ['pane-chat', 'pane-moss'], sizes: [0.5, 0.5] },
      'pane-chat': { kind: 'pane', id: 'pane-chat', host: 'dock', tabs: ['tab-chat'], activeTabId: 'tab-chat' },
      'pane-moss': { kind: 'pane', id: 'pane-moss', host: 'dock', tabs: ['tab-moss'], activeTabId: 'tab-moss' },
    },
    tabs: {
      'tab-chat': { id: 'tab-chat', kind: 'chat', contentId: 'chat', title: 'Chat' },
      'tab-moss': { id: 'tab-moss', kind: 'moss-tasks', contentId: 'moss', title: 'MOSS Team' },
    },
  };
}

test('m362 installMossSidebarWidthFit clamps the adopted session store on resize and cleans up its scope', () => {
  const { api, fakeWindow, listeners, timers } = loadInstall();
  const calls = [];
  const store = { actions: { resizeSplit(splitId, sizes) { calls.push({ splitId, sizes }); } }, getSnapshot() { return { bySession: { 'sess-1': { layout: fixtureLayout() } } }; } };
  const ctx = { sidebarRight: { adopted: new Map([['sess-1', { store }]]) } };
  const dispose = api.installMossSidebarWidthFit(ctx);
  assert.equal(typeof listeners.get('resize'), 'function');
  assert.equal(timers.size, 2);
  for (const fn of [...timers.values()]) fn();
  timers.clear();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].splitId, 'split-1');
  assert.ok(Math.abs(calls[0].sizes[1] * 1582 - 520) < 1, 'first fit clamps to 520px');
  assert.ok(Math.abs(calls[0].sizes[0] + calls[0].sizes[1] - 1) < 1e-9);

  calls.length = 0;
  fakeWindow.innerWidth = 900;
  listeners.get('resize')();
  assert.equal(timers.size, 1);
  for (const fn of [...timers.values()]) fn();
  timers.clear();
  assert.equal(calls.length, 0, 'layout inside the 320-520px band is kept unchanged');
  fakeWindow.innerWidth = 500;
  listeners.get('resize')();
  for (const fn of [...timers.values()]) fn();
  timers.clear();
  assert.equal(calls.length, 1);
  assert.ok(Math.abs(calls[0].sizes[1] * 500 - 320) < 1, 'narrow viewport lifts the sidebar to the 320px floor');

  dispose();
  assert.equal(listeners.has('resize'), false);
  assert.equal(timers.size, 0);
});

test('m362 installMossSidebarWidthFit skips sessions without store actions or without MOSS tab', () => {
  const { api, listeners, timers } = loadInstall();
  const calls = [];
  const otherLayout = fixtureLayout();
  otherLayout.tabs['tab-moss'].kind = 'chat';
  const ctx = { sidebarRight: { adopted: new Map([
    ['broken', { store: { actions: {}, getSnapshot() { return {}; } } }],
    ['other', { store: { actions: { resizeSplit() { calls.push('other'); } }, getSnapshot() { return { bySession: { other: { layout: otherLayout } } }; } } }],
  ]) } };
  const dispose = api.installMossSidebarWidthFit(ctx);
  assert.ok(listeners.has('resize'));
  for (const fn of [...timers.values()]) fn();
  assert.equal(calls.length, 0);
  dispose();
  assert.equal(listeners.has('resize'), false);
});
