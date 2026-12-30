import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwnerBffPlugin } from '../adapter/owner-bff.js';

const ownerHeaders = { host: '127.0.0.1:3080' };
const mutationHeaders = { ...ownerHeaders, origin: 'http://127.0.0.1:3080', 'content-type': 'application/json' };

function fakeRes() {
  return {
    status: null, headers: null, chunks: [], writableEnded: false, headersSent: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    write(chunk) { if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.from(chunk)); },
    end(chunk) { if (chunk !== undefined && chunk !== null && chunk.length > 0) this.chunks.push(Buffer.from(chunk)); this.writableEnded = true; },
    destroy() { this.destroyed = true; this.writableEnded = true; },
    on() {}, off() {},
    get body() { return Buffer.concat(this.chunks).toString('utf8'); },
  };
}

function req(url, { method = 'GET', headers = ownerHeaders, body = undefined, signal = undefined } = {}) {
  return { url, method, headers, body, signal, on() {}, off() {} };
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}

async function mount(config = {}) {
  const routes = new Map();
  const defaultAdmit = async () => ({ peer: { id: 'peer-owner-a', principal: { kind: 'owner' }, signal: { aborted: false } } });
  const connection = config.connection ?? { admit: defaultAdmit };
  const webServer = { register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path); } };
  const plugin = createOwnerBffPlugin({ baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', panelToken: 'panel-secret', adapterToken: 'adapter-secret', connection, ...config });
  await plugin.apply({ webServer, connection });
  return { plugin, routes, connection };
}

async function invoke(route, request) {
  const res = fakeRes();
  await route.handler(request, res);
  return res;
}

async function withCalls(handler) {
  const calls = [];
  const mounted = await mount({ fetchImpl: async (url, options) => { calls.push({ url, options }); return handler(url, options, calls.length); } });
  return { calls, mounted };
}

test('settings proxies map only fixed GET/POST routes and preserve raw body + owner loopback headers', async () => {
  const { calls, mounted } = await withCalls((url, options) => {
    if (url.includes('/model-policy') && options.method === 'POST') return jsonResponse(501, { error: { code: 'unsupported', message: 'team model policy role schema is not defined in A1', retryable: false, capability: 'settings.model-policy' } });
    return jsonResponse(200, { ok: true, echo: new URL(url).pathname });
  });
  const settings = mounted.routes.get('/moss-team/client/settings');
  assert.equal(settings.kind, 'prefix');
  for (const name of ['config', 'model-policy', 'commander', 'coop', 'runtime']) {
    const res = await invoke(settings, req(`/moss-team/client/settings/${name}?teamId=team-a`));
    assert.equal(res.status, 200, name);
    assert.deepEqual(JSON.parse(res.body), { ok: true, echo: `/v1/teams/team-a/settings/${name}` });
    const call = calls.at(-1);
    assert.equal(call.url, `http://127.0.0.1:39410/v1/teams/team-a/settings/${name}`);
    assert.equal(call.options.method, 'GET');
    assert.equal(call.options.headers.authorization, 'Bearer owner-secret');
    assert.equal(call.options.headers['x-moss-owner-session-id'], 'peer-owner-a');
    assert.equal(call.options.body, undefined);
  }
  const posts = [
    ['config', '{"expectedRevision":3,"commandId":"cmd-cfg","patch":{"a":"b"}}', '/v1/teams/team-a/settings/config'],
    ['commander', '{"enabled":true,"expectedLeaderEpoch":2,"commandId":"cmd-cmd"}', '/v1/teams/team-a/settings/commander'],
    ['coop', '{"enabled":true,"ttlMs":60000,"expectedLeaderEpoch":2,"commandId":"cmd-coop"}', '/v1/teams/team-a/settings/coop'],
  ];
for (const [name, raw, expected] of posts) {
    const before = calls.length;
    const res = await invoke(settings, req(`/moss-team/client/settings/${name}?teamId=team-a`, { method: 'POST', headers: mutationHeaders, body: raw }));
    assert.equal(res.status, 200, name);
    assert.equal(calls.length, before + 1, name);
    const call = calls.at(-1);
    assert.equal(call.url, `http://127.0.0.1:39410${expected}`);
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.body.toString('utf8'), raw, name);
  assert.equal(call.options.headers['content-type'], 'application/json');
}
const ttlPatch = '{"expectedRevision":3,"commandId":"cmd-ttl","patch":{"cooperativeMode.ttlMinutes":"5","coop.ttlMinutes":"5"}}';
const ttlSaved = await invoke(settings, req('/moss-team/client/settings/config?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: ttlPatch }));
assert.equal(ttlSaved.status, 200);
assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/team-a/settings/config');
assert.equal(calls.at(-1).options.body.toString('utf8'), ttlPatch);
const coopNoTtl = '{"enabled":true,"expectedLeaderEpoch":2,"commandId":"cmd-coop-saved-ttl"}';
const coopSaved = await invoke(settings, req('/moss-team/client/settings/coop?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: coopNoTtl }));
assert.equal(coopSaved.status, 200);
assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/team-a/settings/coop');
assert.equal(calls.at(-1).options.body.toString('utf8'), coopNoTtl);
const before = calls.length;
  const policy = await invoke(settings, req('/moss-team/client/settings/model-policy?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{"expectedRevision":1,"commandId":"cmd-mp","policy":{"defaultModel":"m"}}' }));
  assert.equal(policy.status, 501);
  assert.equal(JSON.parse(policy.body).error.code, 'unsupported');
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/team-a/settings/model-policy');
  assert.equal(calls.at(-1).options.body.toString('utf8'), '{"expectedRevision":1,"commandId":"cmd-mp","policy":{"defaultModel":"m"}}');

  const runtimePost = await invoke(settings, req('/moss-team/client/settings/runtime?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{}' }));
  assert.equal(runtimePost.status, 405);
  assert.equal(JSON.parse(runtimePost.body).error.code, 'method_not_allowed');
  const extra = await invoke(settings, req('/moss-team/client/settings/config?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{"expectedRevision":1,"commandId":"c","patch":{},"owner":"spoof"}' }));
  assert.equal(extra.status, 400);
  assert.equal(JSON.parse(extra.body).error.code, 'invalid_request');
  const empty = await invoke(settings, req('/moss-team/client/settings/config?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '' }));
  assert.equal(empty.status, 400);
  const array = await invoke(settings, req('/moss-team/client/settings/config?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '[]' }));
  assert.equal(array.status, 400);
  const unknown = await invoke(settings, req('/moss-team/client/settings/nope?teamId=team-a'));
  assert.equal(unknown.status, 404);
  const query = await invoke(settings, req('/moss-team/client/settings/config?teamId=team-a&extra=1'));
  assert.equal(query.status, 400);
  assert.equal(JSON.parse(query.body).error.code, 'invalid_query');
  assert.equal(calls.length, before + 1, 'rejected requests must not reach Host');
  mounted.plugin.state.dispose();
  assert.equal(mounted.routes.has('/moss-team/client/settings'), false);
});

test('owner bff collaboration read proxy forwards leader ready-to-rest GET with fixed query and owner headers', async () => {
  const { calls, mounted } = await withCalls(() => jsonResponse(200, { ok: true, teamId: 'team-a', memberId: 'dev-1', sessionId: 'sid-dev', readyToRest: true, memberRevision: 3, membershipRevision: 4, rosterRevision: 5, leaderEpoch: 2 }));
  const collab = mounted.routes.get('/moss-team/client/collaboration');
  assert.equal(collab.kind, 'prefix');
  const res = await invoke(collab, req('/moss-team/client/collaboration/members/ready-to-rest?teamId=team-a&memberId=dev-1&sessionId=sid-dev', { headers: { ...ownerHeaders, 'x-moss-leader-session-id': 'sess-lead' } }));
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, teamId: 'team-a', memberId: 'dev-1', sessionId: 'sid-dev', readyToRest: true, memberRevision: 3, membershipRevision: 4, rosterRevision: 5, leaderEpoch: 2 });
  const call = calls.at(-1);
  const parsed = new URL(call.url);
  assert.equal(parsed.pathname, '/v1/teams/team-a/members/ready-to-rest');
  assert.equal(parsed.searchParams.get('memberId'), 'dev-1');
  assert.equal(parsed.searchParams.get('sessionId'), 'sid-dev');
  assert.equal(parsed.searchParams.has('ready'), false);
  assert.equal(call.options.method, 'GET');
  assert.equal(call.options.body, undefined);
  assert.equal(call.options.headers.authorization, 'Bearer owner-secret');
  assert.equal(call.options.headers['x-moss-owner-session-id'], 'sess-lead');
  assert.equal(call.options.headers['x-moss-leader-session-id'], undefined);
});

test('collaboration proxies forward fixed member/role/session routes with allowed identity fields and reject unknown keys', async () => {
  const { calls, mounted } = await withCalls(() => jsonResponse(200, { ok: true, rosterRevision: 7, executed: true }));
  const collab = mounted.routes.get('/moss-team/client/collaboration');
  assert.equal(collab.kind, 'prefix');
  const got = await invoke(collab, req('/moss-team/client/collaboration?teamId=team-a'));
  assert.equal(got.status, 200);
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/team-a/collaboration');
  assert.equal(calls.at(-1).options.method, 'GET');
  const writes = [
    ['members/upsert', '{"memberId":"m1","name":"Dev One","role":"developer","sessionId":"s-1","expectedRosterRevision":1,"expectedLeaderEpoch":2,"commandId":"c1"}'],
    ['members/role', '{"memberId":"m1","role":"reviewer","expectedRosterRevision":2,"expectedLeaderEpoch":2,"commandId":"c2"}'],
    ['members/session/bind', '{"memberId":"m1","sessionId":"s-1","descriptor":"d","expectedRosterRevision":2,"expectedLeaderEpoch":2,"commandId":"c3"}'],
    ['members/session/unbind', '{"memberId":"m1","sessionId":"s-1","expectedRosterRevision":3,"expectedLeaderEpoch":2,"commandId":"c4"}'],
    ['members/archive', '{"memberId":"m1","expectedRosterRevision":3,"expectedLeaderEpoch":2,"commandId":"c5"}'],
    ['roles/permissions', '{"role":"member","permissions":["read"],"expectedLeaderEpoch":2,"commandId":"c6"}'],
  ];
  for (const [suffix, raw] of writes) {
    const before = calls.length;
    const res = await invoke(collab, req(`/moss-team/client/collaboration/${suffix}?teamId=team-a`, { method: 'POST', headers: mutationHeaders, body: raw }));
    assert.equal(res.status, 200, suffix);
    assert.equal(calls.length, before + 1, suffix);
    const call = calls.at(-1);
    assert.equal(call.url, `http://127.0.0.1:39410/v1/teams/team-a/collaboration/${suffix}`);
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.body.toString('utf8'), raw, suffix);
    assert.equal(call.options.headers.authorization, 'Bearer owner-secret');
    assert.equal(call.options.headers['x-moss-owner-session-id'], 'peer-owner-a');
  }
  const before = calls.length;
  const spoof = await invoke(collab, req('/moss-team/client/collaboration/members/upsert?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{"memberId":"m1","name":"x","role":"member","teamId":"team-b"}' }));
  assert.equal(spoof.status, 400);
  assert.equal(JSON.parse(spoof.body).error.code, 'invalid_request');
  const ownerSpoof = await invoke(collab, req('/moss-team/client/collaboration/roles/permissions?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{"role":"member","permissions":[],"expectedLeaderEpoch":1,"commandId":"c","owner":"x"}' }));
  assert.equal(ownerSpoof.status, 400);
  const wrong = await invoke(collab, req('/moss-team/client/collaboration/members/upsert?teamId=team-a', { method: 'GET' }));
  assert.equal(wrong.status, 405);
  const unknown = await invoke(collab, req('/moss-team/client/collaboration/members/nope?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{}' }));
  assert.equal(unknown.status, 404);
  assert.equal(calls.length, before, 'rejected collaboration requests must not reach Host');
});

test('audit proxies are read-only: diagnostics and query whitelist forwarded; extra query/method rejected', async () => {
  const { calls, mounted } = await withCalls(() => jsonResponse(200, { allowed: true, items: [], nextCursor: null, hasMore: false, limit: 50, totalMatched: 0 }));
  const audit = mounted.routes.get('/moss-team/client/audit');
  assert.equal(audit.kind, 'prefix');
  const diag = await invoke(audit, req('/moss-team/client/audit/diagnostics?teamId=team-a'));
  assert.equal(diag.status, 200);
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/team-a/audit/diagnostics');
  assert.equal(calls.at(-1).options.method, 'GET');
  const before = calls.length;
  const queryUrl = '/moss-team/client/audit/query?teamId=team-a&kind=finding&cursor=abc%2B1&limit=25&ruleId=r1&eventType=t1&fromFeedSeq=1&toFeedSeq=9';
  const page = await invoke(audit, req(queryUrl));
  assert.equal(page.status, 200);
  assert.equal(calls.length, before + 1);
  const hostUrl = new URL(calls.at(-1).url);
  assert.equal(hostUrl.pathname, '/v1/teams/team-a/audit/query');
  assert.equal(hostUrl.searchParams.get('kind'), 'finding');
  assert.equal(hostUrl.searchParams.get('cursor'), 'abc+1');
  assert.equal(hostUrl.searchParams.get('limit'), '25');
  assert.equal(hostUrl.searchParams.get('ruleId'), 'r1');
  assert.equal(hostUrl.searchParams.get('eventType'), 't1');
  assert.equal(hostUrl.searchParams.get('fromFeedSeq'), '1');
  assert.equal(hostUrl.searchParams.get('toFeedSeq'), '9');
  const extra = await invoke(audit, req('/moss-team/client/audit/query?teamId=team-a&debug=1'));
  assert.equal(extra.status, 400);
  assert.equal(JSON.parse(extra.body).error.code, 'invalid_query');
  const post = await invoke(audit, req('/moss-team/client/audit/diagnostics?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{}' }));
  assert.equal(post.status, 405);
  const unknown = await invoke(audit, req('/moss-team/client/audit/nope?teamId=team-a'));
  assert.equal(unknown.status, 404);
  assert.equal(calls.length, before + 1, 'rejected audit requests must not reach Host');
});

test('new proxies reuse owner admission, token fail-closed, CSRF, team allowlist, cancellation and never leak secrets', async () => {
  const seen = [];
  const defaultMount = await mount({ fetchImpl: async (url, options) => { seen.push({ url, options }); return jsonResponse(200, {}); } });
  const settings = defaultMount.routes.get('/moss-team/client/settings');
  const collab = defaultMount.routes.get('/moss-team/client/collaboration');
  const audit = defaultMount.routes.get('/moss-team/client/audit');
  // use a fresh mount with a non-owner admission for the authorization cases
  const deniedAdmit = { admit: async () => ({ peer: { id: 'peer-a', principal: { kind: 'session', sessionId: 's' }, signal: { aborted: false } } }) };
  const denied = await mount({ connection: deniedAdmit, fetchImpl: async () => { throw new Error('must not fetch'); } });
  for (const routePath of ['/moss-team/client/settings', '/moss-team/client/collaboration', '/moss-team/client/audit']) {
    const res = await invoke(denied.routes.get(routePath), req(routePath.replace('/moss-team/client/', '/moss-team/client/') + (routePath.endsWith('collaboration') ? '?teamId=team-a' : '/diagnostics?teamId=team-a')));
    assert.equal(res.status, 403, routePath);
    assert.equal(res.body, 'forbidden');
  }
  const noToken = await mount({ ownerToken: '', fetchImpl: async () => { throw new Error('must not fetch'); } });
  const unavailable = await invoke(noToken.routes.get('/moss-team/client/settings'), req('/moss-team/client/settings/config?teamId=team-a'));
  assert.equal(unavailable.status, 503);
  assert.equal(JSON.parse(unavailable.body).error.code, 'owner_auth_unavailable');
  const badOrigin = await invoke(settings, req('/moss-team/client/settings/config?teamId=team-a', { headers: { ...ownerHeaders, origin: 'http://evil.example:3080' } }));
  assert.equal(badOrigin.status, 403);
  assert.equal(JSON.parse(badOrigin.body).error.code, 'invalid_origin');
  const missingOrigin = await invoke(settings, req('/moss-team/client/settings/config?teamId=team-a', { method: 'POST', headers: { ...ownerHeaders, 'content-type': 'application/json' }, body: '{}' }));
  assert.equal(missingOrigin.status, 403);
  assert.equal(JSON.parse(missingOrigin.body).error.code, 'csrf_origin_required');
  const wrongType = await invoke(settings, req('/moss-team/client/settings/config?teamId=team-a', { method: 'POST', headers: { ...mutationHeaders, 'content-type': 'text/plain' }, body: '{}' }));
  assert.equal(wrongType.status, 415);
  const traversal = await invoke(settings, req('/moss-team/client/settings/../ops/health?teamId=team-a'));
  assert.equal(traversal.status, 400);
  const badTeam = await invoke(settings, req('/moss-team/client/settings/config?teamId=../bad'));
  assert.equal(badTeam.status, 400);
  assert.equal(JSON.parse(badTeam.body).error.code, 'invalid_team');
  const limitMount = await mount({ allowedTeams: ['team-a'], fetchImpl: async (url) => { seen.push({ url, options: {} }); return jsonResponse(200, {}); } });
  const crossTeam = await invoke(limitMount.routes.get('/moss-team/client/settings'), req('/moss-team/client/settings/config?teamId=team-b'));
  assert.equal(crossTeam.status, 403);
  assert.equal(JSON.parse(crossTeam.body).error.code, 'team_forbidden');
  assert.equal(seen.length, 0, 'denied requests never reach Host');
  const streamed = await mount({ fetchImpl: async () => jsonResponse(200, { ok: true }) });
  const okRes = await invoke(streamed.routes.get('/moss-team/client/audit'), req('/moss-team/client/audit/diagnostics?teamId=team-a'));
  assert.equal(okRes.status, 200);
  assert.equal(JSON.parse(okRes.body).ok, true);
  // abort while waiting for upstream surfaces typed cancellation, not success
  const controller = new AbortController();
  const abortMount = await mount({ fetchImpl: (url, options) => new Promise((resolve, reject) => { options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); }), timeoutMs: 50 });
  const aborted = await invoke(abortMount.routes.get('/moss-team/client/collaboration'), req('/moss-team/client/collaboration?teamId=team-a', { signal: controller.signal }));
  assert.equal(aborted.status, 504);
  assert.equal(JSON.parse(aborted.body).error.code, 'upstream_timeout');
  assert.equal(aborted.body.includes('owner-secret'), false);
  assert.equal(aborted.body.includes('39410'), false);
});
