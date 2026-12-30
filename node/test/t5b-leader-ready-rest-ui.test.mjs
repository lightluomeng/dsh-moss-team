import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { setImmediate as realSetImmediate } from 'node:timers/promises';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'client-gate-entry.js'), 'utf8');
const NOW = 1766500000000;
const jsonResponse = (status, body, badJson = false) => new Response(badJson ? '{bad' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

class FakeTarget {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  removeEventListener(type, listener) {
    const list = this.listeners.get(type) || [];
    const index = list.indexOf(listener);
    if (index >= 0) list.splice(index, 1);
  }
  listenerCount(type) { return (this.listeners.get(type) || []).length; }
  dispatch(type, event = {}) {
    for (const listener of [...(this.listeners.get(type) || [])]) listener({ type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...event });
  }
}

class FakeElement extends FakeTarget {
  constructor(tagName, document) {
    super();
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = document;
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this.style = { cssText: '' };
    this._text = '';
    this._innerHTML = null;
    this.disabled = false;
  }
  setAttribute(name, value) { this.attributes.set(String(name), String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get textContent() { return this.children.length ? this._text + this.children.map(child => child.textContent).join('') : this._text; }
  set textContent(value) { this._text = String(value); this.children = []; }
  set innerHTML(value) { this._innerHTML = String(value); this.ownerDocument.innerHTMLWrites.push({ tagName: this.tagName, value: String(value) }); }
  get innerHTML() { return this._innerHTML ?? this.textContent; }
  click() { if (!this.disabled) this.dispatch('click'); }
}

class FakeDocument extends FakeTarget {
  constructor() { super(); this.hidden = false; this.innerHTMLWrites = []; this.body = new FakeElement('body', this); }
  createElement(tagName) { return new FakeElement(tagName, this); }
}

class FakeWindow extends FakeTarget { constructor() { super(); this.definition = null; } }

class FakeTimers {
  constructor() { this.now = NOW; this.nextId = 1; this.timers = new Map(); }
  setTimeout(fn, delay = 0, ...args) { return this.add('timeout', fn, delay, args); }
  setInterval(fn, delay = 0, ...args) { return this.add('interval', fn, delay, args); }
  add(kind, fn, delay, args) {
    const id = this.nextId++;
    const ms = Math.max(kind === 'interval' ? 1 : 0, Number(delay) || 0);
    this.timers.set(id, { id, kind, fn, args, delay: ms, due: this.now + ms, active: true });
    return id;
  }
  clearTimeout(id) { this.timers.delete(id); }
  clearInterval(id) { this.timers.delete(id); }
  active() { return [...this.timers.values()].filter(timer => timer.active); }
  async flush() { for (let i = 0; i < 8; i += 1) { await Promise.resolve(); await realSetImmediate(); } }
  async advance(ms) {
    const target = this.now + Math.max(0, ms);
    let guard = 0;
    while (guard < 5000) {
      guard += 1;
      const due = [...this.timers.values()].filter(timer => timer.active && timer.due <= target).sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (!due) break;
      this.now = due.due;
      if (due.kind === 'interval') due.due += due.delay;
      else { due.active = false; this.timers.delete(due.id); }
      due.fn(...due.args);
      await this.flush();
    }
    this.now = target;
    await this.flush();
  }
}

function createHarness({ leaders = ['sess-leader'], sessionIds = ['sess-leader'], authorityRole = 'leader', teamId = 'team-a', rosterRevision = 11, leaderEpoch = 7, members = [], statuses = {}, config = {} } = {}) {
  const timers = new FakeTimers();
  const window = new FakeWindow();
  const document = new FakeDocument();
  const state = {
    leaders: [...leaders], sessionIds: [...sessionIds], authorityRole, teamId, authorityTeamId: null, rosterRevision, leaderEpoch, authorityEpoch: leaderEpoch,
    members: members.length ? structuredClone(members) : [
      { memberId: 'dev-1', name: '开发一号', role: 'developer', status: 'active', activeSessionIds: ['sid-dev1'] },
      { memberId: 'dev-2', name: '开发二号', role: 'developer', status: 'active', activeSessionIds: ['sid-dev2'] },
    ],
    statuses: Object.keys(statuses).length ? structuredClone(statuses) : { 'dev-1': { ready: true, membershipRevision: 4 }, 'dev-2': { ready: false, membershipRevision: 5 } },
    calls: [], rosterMode: 'ok', statusMode: 'ok', postMode: 'ok', deferPost: false, deferCollab: false, deferStatus: false, pendingPost: null, pendingCollab: null, pendingStatus: null,
    nextRosterRevision: null, nextLeaderEpoch: null,
  };
  const fetchImpl = async (target, options = {}) => {
    const parsed = new URL(target, 'http://sandbox.local');
    const method = String(options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}) };
    let parsedBody = null;
    if (typeof options.body === 'string') { try { parsedBody = JSON.parse(options.body); } catch { parsedBody = null; } }
    state.calls.push({ target, path: parsed.pathname, query: parsed.search, method, headers, body: parsedBody, rawBody: options.body, credentials: options.credentials, hasSignal: Boolean(options.signal) });
    if (parsed.pathname === '/moss-team/client/leader-sessions') return jsonResponse(200, { leaders: [...state.leaders] });
    if (parsed.pathname === '/moss-team/client/health') return jsonResponse(200, { status: 'ready' });
    if (parsed.pathname === '/moss-team/client/authority') {
      const sid = parsed.searchParams.get('sessionId') || '';
      return jsonResponse(200, { sessionId: sid, role: state.authorityRole, memberId: 'lead-1', initialized: true, authorizable: true, code: 'authorizable', authoritySeq: 2, leaderEpoch: state.authorityEpoch, leaderSessionId: state.authorityRole === 'leader' ? sid : null, teamId: state.authorityTeamId ?? state.teamId });
    }
    if (parsed.pathname === '/moss-team/client/collaboration' && method === 'GET') {
      if (state.deferCollab) return await new Promise(resolve => { state.pendingCollab = { resolve: () => resolve(jsonResponse(200, { rosterRevision: state.rosterRevision, leader: { memberId: 'lead-1', bound: true, leaderEpoch: state.leaderEpoch }, currentSession: 'sess-leader', members: structuredClone(state.members) })) }; });
      if (state.rosterMode === 'network') throw new TypeError('roster network down');
      if (state.rosterMode === '401') return jsonResponse(401, { error: { code: 'unauthorized' } });
      if (state.rosterMode === '403') return jsonResponse(403, { error: { code: 'team_forbidden' } });
      if (state.rosterMode === 'malformed') return jsonResponse(200, { ok: true, members: 'bad' });
      return jsonResponse(200, { rosterRevision: state.rosterRevision, readOnly: false, leader: { memberId: 'lead-1', bound: state.rosterMode !== 'unbound', leaderEpoch: state.leaderEpoch }, currentSession: 'sess-leader', members: structuredClone(state.members), roles: [] });
    }
    if (parsed.pathname === '/moss-team/client/collaboration/members/ready-to-rest' && method === 'GET') {
      const memberId = parsed.searchParams.get('memberId') || '';
      const sessionId = parsed.searchParams.get('sessionId') || '';
      if (state.deferStatus) return await new Promise(resolve => { state.pendingStatus = { resolve: () => resolve(jsonResponse(200, { ok: true, teamId: state.teamId, memberId, sessionId, readyToRest: false, memberRevision: 1, membershipRevision: 1, rosterRevision: state.rosterRevision, leaderEpoch: state.leaderEpoch })) }; });
      if (state.statusMode === 'network') throw new TypeError('status network down');
      if (state.statusMode === '401') return jsonResponse(401, { error: { code: 'unauthorized' } });
      if (state.statusMode === '403') return jsonResponse(403, { error: { code: 'forbidden' } });
      if (state.statusMode === '409') return jsonResponse(409, { error: { code: 'member_session_mismatch' } });
      if (state.statusMode === 'malformed') return jsonResponse(200, { ok: true, teamId: state.teamId, memberId, sessionId, readyToRest: 'yes' });
      const member = state.members.find(item => item.memberId === memberId);
      const status = state.statuses[memberId];
      if (!member || !status || !(member.activeSessionIds || []).includes(sessionId)) return jsonResponse(409, { error: { code: 'member_session_mismatch' } });
      return jsonResponse(200, { ok: true, teamId: state.teamId, memberId, sessionId, readyToRest: status.ready, memberRevision: status.membershipRevision, membershipRevision: status.membershipRevision, rosterRevision: state.rosterRevision, leaderEpoch: state.leaderEpoch });
    }
    if (parsed.pathname === '/moss-team/client/collaboration/members/ready-to-rest' && method === 'POST') {
      const body = parsedBody;
      if (state.deferPost) return await new Promise(resolve => { state.pendingPost = { body, resolve: (mode = 'ok') => { if (mode === 'ok') resolve(jsonResponse(200, { ok: true, teamId: state.teamId, memberId: body.memberId, sessionId: body.sessionId, readyToRest: body.ready, changed: true, memberRevision: 6, membershipRevision: 6, rosterRevision: state.rosterRevision, leaderEpoch: state.leaderEpoch })); else resolve(jsonResponse(mode === '401' ? 401 : mode === '403' ? 403 : 500, { error: { code: 'deferred_' + mode } })); } }; });
      if (state.postMode === 'network') throw new TypeError('post network down');
      if (state.postMode === '401') return jsonResponse(401, { error: { code: 'unauthorized' } });
      if (state.postMode === '403') return jsonResponse(403, { error: { code: 'forbidden' } });
      if (state.postMode === '500') return jsonResponse(500, { error: { code: 'internal_error' } });
      if (state.postMode === 'bad-json') return jsonResponse(200, {}, true);
      if (state.postMode === 'malformed') return jsonResponse(200, { ok: true, readyToRest: 'yes' });
      if (state.postMode === 'wrong-ready') return jsonResponse(200, { ok: true, teamId: state.teamId, memberId: body.memberId, sessionId: body.sessionId, readyToRest: !body.ready, changed: true, memberRevision: 6, membershipRevision: 6, rosterRevision: state.rosterRevision, leaderEpoch: state.leaderEpoch });
      if (state.postMode === '409') {
        state.rosterRevision = state.nextRosterRevision ?? state.rosterRevision + 1;
        state.leaderEpoch = state.nextLeaderEpoch ?? state.leaderEpoch;
        state.authorityEpoch = state.leaderEpoch;
        return jsonResponse(409, { error: { code: 'roster_revision_conflict' } });
      }
      if (state.expectedMismatch || body.expectedRosterRevision !== state.rosterRevision || body.expectedLeaderEpoch !== state.leaderEpoch) return jsonResponse(409, { error: { code: 'roster_revision_conflict' } });
      const previous = state.statuses[body.memberId] || { ready: false, membershipRevision: 0 };
      const nextRevision = previous.membershipRevision + 1;
      state.statuses[body.memberId] = { ready: body.ready, membershipRevision: nextRevision };
      return jsonResponse(200, { ok: true, teamId: state.teamId, memberId: body.memberId, sessionId: body.sessionId, readyToRest: body.ready, changed: true, memberRevision: nextRevision, membershipRevision: nextRevision, rosterRevision: state.rosterRevision, leaderEpoch: state.leaderEpoch });
    }
    return jsonResponse(404, { ok: false });
  };
  window.__ModuleLoader__ = { load(definition) { window.definition = definition; } };
  const sandbox = {
    console, AbortController, URL, Date, Promise, JSON, Math, Number, String, Array, Object, Symbol, Error, TypeError, SyntaxError, encodeURIComponent, structuredClone,
    setTimeout: timers.setTimeout.bind(timers), clearTimeout: timers.clearTimeout.bind(timers), setInterval: timers.setInterval.bind(timers), clearInterval: timers.clearInterval.bind(timers),
    window, document, fetch: fetchImpl,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'client-gate-entry.js' });
  const exports = window.definition.factory(() => { throw new Error('unexpected require'); });
  const blocks = { values: new Map(), storeFor(id) { return { getSnapshot: () => this.values.get(id) }; }, set(id, value) { if (value === undefined) this.values.delete(id); else this.values.set(id, value); } };
  const sessions = { list: { getSnapshot: () => ({ ids: [...state.sessionIds] }), subscribe() { return () => {}; } } };
  let disposer = null;
  const ctx = { conversation: { blocks }, sessions, effect(fn) { disposer = fn(); return () => {}; }, on() { return () => {}; } };
  let api = null;
  const h = {
    state, timers, document, window, sandbox, exports, ctx, blocks, sessions,
    get api() { return api; },
    apply(overrides = {}) {
      api = exports.apply(ctx, { stableSuccesses: 1, intervalMs: 600000, verificationIntervalMs: 20, failureIntervalMs: 20, leaderPollMs: 600000, fetchTimeoutMs: 500, migrationNotice: false, ...config, ...overrides });
      return api;
    },
    async settle() { await timers.flush(); await timers.flush(); await timers.flush(); },
    async start(overrides = {}) { this.apply(overrides); await this.settle(); await timers.advance(0); await this.settle(); },
    async advance(ms) { await timers.advance(ms); await this.settle(); },
    dispose() { if (disposer) { const fn = disposer; disposer = null; return fn(); } return undefined; },
    calls(pathname, method = 'GET') { return state.calls.filter(call => call.path === pathname && call.method === method); },
  };
  return h;
}
const walk = root => root ? [root, ...root.children.flatMap(walk)] : [];
const noRestSurface = (h) => {
  const text = walk(h.document.body).flatMap(node => [node.textContent ?? '', ...(node.attributes ? [...node.attributes.entries()].flat() : [])]).join('\n');
  return !/ready[-_ ]?rest|准备休息|collaboration/i.test(text) && walk(h.document.body).every(node => ![...(node.attributes?.keys() ?? [])].some(name => name.startsWith('data-moss-ready-rest')));
};

test('leader UI has no ready-rest launcher, panel, tooltip, widget, export or team-member state request on start, focus, visibility or timers', async (t) => {
  const h = createHarness({ config: { readyRestAutoOpen: true, readyRestPanel: true } });
  const created = [];
  const originalCreate = h.document.createElement;
  h.document.createElement = function createElement(tag) { const el = originalCreate.call(this, tag); created.push({ tag, element: el }); return el; };
  t.after(() => h.dispose());
  await h.start();
  assert.equal(h.api.readyRest, undefined);
  assert.equal('readyRest' in h.api, false);
  assert.equal(Object.keys(h.exports.__test).some(name => name.startsWith('READY_REST')), false);
  assert.equal(Object.keys(h.exports.__test).includes('readyRest'), false);
  assert.equal(created.length, 0, 'gate does not create any rest UI/wrapper element');
  assert.equal(noRestSurface(h), true);
  assert.equal(h.state.calls.length > 0, true, 'normal leader authority gate still runs');
  assert.equal(h.calls('/moss-team/client/collaboration').length, 0);
  assert.equal(h.calls('/moss-team/client/collaboration/members/ready-to-rest').length, 0);
  assert.equal(h.state.calls.some(call => call.path.includes('collaboration') || call.path.includes('ready-to-rest') || call.method === 'POST'), false);
  h.window.dispatch('focus');
  h.document.hidden = false;
  h.document.dispatch('visibilitychange');
  await h.api.scan();
  await h.settle();
  await h.advance(180000);
  await h.api.scan();
  await h.settle();
  assert.equal(created.length, 0);
  assert.equal(noRestSurface(h), true);
  assert.equal(h.calls('/moss-team/client/collaboration').length, 0);
  assert.equal(h.calls('/moss-team/client/collaboration/members/ready-to-rest').length, 0);
  assert.equal(h.state.calls.some(call => call.path.includes('collaboration') || call.path.includes('ready-to-rest') || call.method === 'POST'), false);
});

test('ready-rest frontend source and runtime export are removed rather than default-hidden; other gate UI remains wired', async (t) => {
  for (const forbidden of ['readyRest', 'ready-to-rest', 'data-moss-ready-rest', '/moss-team/client/collaboration', '准备休息']) assert.equal(source.includes(forbidden), false, 'removed frontend marker: ' + forbidden);
  const h = createHarness({ config: { readyRestPanel: true, readyRestAutoOpen: true, readyRestPollMs: 2000 } });
  t.after(() => h.dispose());
  await h.start();
  assert.equal(noRestSurface(h), true);
  assert.equal(h.api.migrationNotice, undefined);
  assert.equal('notifications' in h.api, false, 'notify center is removed from the gate API');
  assert.equal(typeof h.api.currentLeaderIds, 'function');
  assert.equal(h.api.currentLeaderIds().includes('sess-leader'), true);
  assert.equal(h.state.calls.filter(call => call.path.includes('/collaboration') || call.path.includes('ready-to-rest')).length, 0);
});
