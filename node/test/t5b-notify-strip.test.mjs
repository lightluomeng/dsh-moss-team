import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'client-gate-entry.js'), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName).toUpperCase();
    this.attributes = new Map();
    this.children = [];
    this.style = { cssText: '' };
    this.parentNode = null;
    this.textContent = '';
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  appendChild(child) { this.children.push(child); child.parentNode = this; return child; }
  removeChild(child) { const index = this.children.indexOf(child); if (index >= 0) this.children.splice(index, 1); child.parentNode = null; return child; }
  remove() { this.parentNode?.removeChild(this); }
  addEventListener() {}
  removeEventListener() {}
}

function loadGate(fetchImpl) {
  let definition = null;
  const windowListeners = new Map();
  const window = {
    __ModuleLoader__: { load(value) { definition = value; } },
    addEventListener(type, listener) { if (!windowListeners.has(type)) windowListeners.set(type, []); windowListeners.get(type).push(listener); },
    removeEventListener(type, listener) { const list = windowListeners.get(type) || []; const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1); },
  };
  const body = new FakeElement('body');
  const document = {
    body,
    hidden: false,
    createElement(tagName) { return new FakeElement(tagName); },
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, URL, Date, Promise,
    Math, Number, String, Array, Object, Symbol, Error, TypeError, SyntaxError, encodeURIComponent, JSON, fetch: fetchImpl, window, document,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'client-gate-entry.js' });
  const exports = definition.factory(() => { throw new Error('unexpected require'); });
  return { exports, window, windowListeners, body, document };
}

test('gate carries no notify center: no outbox/ack polling, no strip DOM, no notifications API even with legacy config', async (t) => {
  const calls = [];
  const fetchImpl = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.includes('/moss-team/client/leader-sessions')) return { status: 200, json: async () => ({ leaders: ['sess-leader'] }) };
    if (target.includes('/moss-team/client/health')) return { status: 200, json: async () => ({ status: 'ready' }) };
    if (target.includes('/moss-team/client/authority')) return { status: 200, json: async () => ({ sessionId: 'sess-leader', role: 'leader', initialized: true, authorizable: true, code: 'authorizable', authoritySeq: 2, leaderEpoch: 2, leaderSessionId: 'sess-leader' }) };
    if (target.includes('/moss-team/client/notify/')) return { status: 200, json: async () => ({ ok: true, notifications: [{ id: 'n-1', text: '不应显示的旧通知' }], count: 1 }) };
    return { status: 404, json: async () => ({ ok: false }) };
  };
  const { exports, window, windowListeners, body } = loadGate(fetchImpl);
  const blocks = { values: new Map(), storeFor(id) { return { getSnapshot: () => this.values.get(id) }; }, set(id, value) { if (value === undefined) this.values.delete(id); else this.values.set(id, value); } };
  const sessions = { list: { getSnapshot: () => ({ ids: ['sess-leader'] }), subscribe: () => () => {} } };
  let dispose = null;
  const ctx = { conversation: { blocks }, sessions, effect(fn) { dispose = fn(); return () => {}; }, on() { return () => {}; } };
  const api = exports.apply(ctx, { stableSuccesses: 1, intervalMs: 60000, failureIntervalMs: 60000, verificationIntervalMs: 60000, leaderPollMs: 60000, fetchTimeoutMs: 500, migrationNotice: false, notifyCenter: true, notifyPollMs: 1000 });
  try {
    await sleep(120);
    for (const listener of windowListeners.get('focus') || []) listener({ type: 'focus' });
    await sleep(80);
    assert.equal(calls.some((url) => url.includes('/moss-team/client/notify/')), false, 'gate must not poll or ack the removed notify center');
    assert.equal(body.children.some((child) => child.hasAttribute('data-moss-notify-strip')), false, 'gate must not render a notify strip');
    assert.equal('notifications' in api, false, 'gate must not expose notify refresh/ack helpers');
    assert.equal(calls.some((url) => url.includes('/moss-team/client/leader-sessions')), true);
  } finally {
    dispose?.();
    await sleep(20);
  }
});

test('vendored gate source and unified client no longer contain notify center code or selectors', () => {
  const unified = fs.readFileSync(path.join(here, '..', 'client-unified.js'), 'utf8');
  for (const marker of ['data-moss-notify-strip', 'renderNotifyStrip', 'refreshNotifications', 'ackNotification', '/moss-team/client/notify/outbox', '/moss-team/client/notify/ack', 'notifyCenter', 'notifyPollMs', '团队通知（未读']) {
    assert.equal(source.includes(marker), false, 'client-gate-entry.js still contains ' + marker);
    assert.equal(unified.includes(marker), false, 'client-unified.js still contains ' + marker);
  }
  assert.equal(fs.existsSync(path.join(here, '..', 'adapter', 'notification-bff.js')), false, 'notification-bff source is removed');
});
