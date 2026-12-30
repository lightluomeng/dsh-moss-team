import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwnerBffPlugin, csrfPolicy } from '../adapter/owner-bff.js';

const ownerHeaders = { host: '127.0.0.1:3080' };
const mutationHeaders = { ...ownerHeaders, origin: 'http://127.0.0.1:3080', 'content-type': 'application/json' };

function fakeRes() {
  const res = {
    status: null, headers: null, chunks: [], writableEnded: false, headersSent: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    write(chunk) { if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.from(chunk)); },
    end(chunk) { if (chunk !== undefined && chunk !== null && chunk.length > 0) this.chunks.push(Buffer.from(chunk)); this.writableEnded = true; },
    destroy() { this.destroyed = true; this.writableEnded = true; },
    on() {}, off() {},
    get body() { return Buffer.concat(this.chunks).toString('utf8'); },
  };
  return res;
}

function fakeReq(url, { method = 'GET', headers = ownerHeaders, body = undefined, signal = undefined } = {}) {
  return { url, method, headers, body, signal, on() {}, off() {} };
}

async function mount(config = {}, { connection, routes } = {}) {
  const table = routes ?? new Map();
  const webServer = {
    register(spec) {
      assert.equal(table.has(spec.path), false, `duplicate route ${spec.path}`);
      table.set(spec.path, spec);
      return () => table.delete(spec.path);
    },
  };
  const ctx = { webServer, connection: connection ?? config.connection };
  const plugin = createOwnerBffPlugin(config);
  await plugin.apply(ctx);
  return { plugin, routes: table, ctx };
}

function ownerConnection(id = 'peer-owner-a') {
  return { async admit() { return { peer: { id, principal: { kind: 'owner' }, signal: { aborted: false } } }; } };
}

async function invoke(route, req) {
  const res = fakeRes();
  await route.handler(req, res);
  return res;
}

function jsonResponse(status, body, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}

test('owner bff registers fixed prefixes and forwards all 11 ops routes with owner-only headers and untouched envelopes', async () => {
  const calls = [];
  const upstreamBodies = new Map();
  const connection = ownerConnection('peer-owner-a');
  const plugin = createOwnerBffPlugin({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', panelToken: 'panel-secret', adapterToken: 'adapter-secret', connection,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/ops/cleanup')) return jsonResponse(503, { error: { code: 'audit_sink_failed', httpStatus: 503, retryable: true, executed: true, targetId: 'backup-1', idempotencyKey: 'cmd-1', requestId: 'req-1' } });
      if (url.endsWith('/ops/restores/apply')) return jsonResponse(200, { ok: true, applied: true, executed: true, targetId: 'backup-1', requestId: 'req-1', path: new URL(url).pathname, method: options.method });
      return jsonResponse(200, { ok: true, path: new URL(url).pathname, method: options.method });
    },
  });
  const routes = new Map();
  const webServer = { register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path); } };
  await plugin.apply({ webServer, connection });
  assert.deepEqual([...routes.keys()].sort(), ['/moss-team/client/attachments', '/moss-team/client/audit', '/moss-team/client/bootstrap', '/moss-team/client/collaboration', '/moss-team/client/ops', '/moss-team/client/settings', '/moss-team/client/tools']);
  assert.equal(routes.get('/moss-team/client/ops').kind, 'prefix');
  assert.equal(routes.get('/moss-team/client/attachments').kind, 'prefix');
  assert.equal(routes.get('/moss-team/client/bootstrap').kind, 'exact');
  assert.equal(routes.get('/moss-team/client/tools').kind, 'prefix');
  const table = new Map();
  const mounted = createOwnerBffPlugin({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', panelToken: 'panel-secret', adapterToken: 'adapter-secret',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/ops/cleanup')) return jsonResponse(503, { error: { code: 'audit_sink_failed', httpStatus: 503, retryable: true, executed: true, targetId: 'backup-1', idempotencyKey: 'cmd-1', requestId: 'req-1' } });
      if (url.endsWith('/ops/restores/apply')) return jsonResponse(200, { ok: true, applied: true, executed: true, targetId: 'backup-1', requestId: 'req-1', path: new URL(url).pathname, method: options.method });
      return jsonResponse(200, { ok: true, path: new URL(url).pathname, method: options.method });
    },
  });
  await mounted.apply({ webServer: { register(spec) { table.set(spec.path, spec); return () => table.delete(spec.path); } }, connection });
  const ops = table.get('/moss-team/client/ops');
  const cases = [
    ['GET', 'health'], ['GET', 'inventory'], ['GET', 'recovery'], ['GET', 'backups'], ['GET', 'exports'],
    ['POST', 'backups'], ['POST', 'backups/backup-1/verify'], ['POST', 'restores/preview'], ['POST', 'restores/apply'], ['POST', 'exports'],
  ];
  for (const [method, path] of cases) {
    const before = calls.length;
    const req = fakeReq(`/moss-team/client/ops/${path}?teamId=team-a`, { method, headers: method === 'POST' ? mutationHeaders : ownerHeaders, body: method === 'POST' ? '{"backupId":"backup-1"}' : undefined });
    const res = await invoke(ops, req);
    assert.equal(calls.length, before + 1, `${method} ${path}`);
    const call = calls.at(-1);
    assert.equal(call.url, `http://127.0.0.1:39410/v1/teams/team-a/ops/${path}`);
    assert.equal(call.options.method, method);
    assert.equal(call.options.headers.authorization, 'Bearer owner-secret');
    assert.equal(call.options.headers.authorization.includes('panel-secret'), false);
    assert.equal(call.options.headers['x-moss-owner-session-id'], 'peer-owner-a');
    assert.equal(call.options.redirect, 'manual');
    assert.equal(res.status, 200, path);
    assert.equal(JSON.parse(res.body).path, `/v1/teams/team-a/ops/${path}`);
  }
  const audit = await invoke(ops, fakeReq('/moss-team/client/ops/cleanup?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{}' }));
  assert.equal(audit.status, 503);
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/team-a/ops/cleanup');
  const auditBody = JSON.parse(audit.body);
  assert.equal(auditBody.error.code, 'audit_sink_failed');
  assert.equal(auditBody.error.executed, true);
  assert.equal(auditBody.error.targetId, 'backup-1');
  assert.equal(auditBody.error.idempotencyKey, 'cmd-1');
  assert.equal(auditBody.error.requestId, 'req-1');
  const apply = await invoke(ops, fakeReq('/moss-team/client/ops/restores/apply?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{"backupId":"backup-1","confirm":true,"confirmTeamId":"team-a"}' }));
  assert.equal(apply.status, 200);
  assert.equal(JSON.parse(apply.body).executed, true);
  plugin.state.dispose();
  assert.equal(routes.size, 0);
  mounted.state.dispose();
  assert.equal(table.size, 0);
});

test('owner bff fails closed for missing or non-owner admission and missing/conflicting owner token', async () => {
  const connectionCases = [
    ['missing connection', undefined, false],
    ['connection without admit', {}, true],
    ['admit throws', { async admit() { throw new Error('boom'); } }, true],
    ['adapter principal', { async admit() { return { peer: { id: 'p', principal: { kind: 'adapter' }, signal: { aborted: false } } }; } }, true],
    ['session principal', { async admit() { return { peer: { id: 'p', principal: { kind: 'session' }, signal: { aborted: false } } }; } }, true],
    ['ordinary user principal', { async admit() { return { peer: { id: 'p', principal: { kind: 'user' }, signal: { aborted: false } } }; } }, true],
    ['aborted owner', { async admit() { return { peer: { id: 'p', principal: { kind: 'owner' }, signal: { aborted: true } } }; } }, true],
    ['owner without stable id', { async admit() { return { peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }; } }, true],
  ];
  for (const [label, connection] of connectionCases) {
    const calls = [];
    const mounted = await mount({ baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', fetchImpl: async (...args) => { calls.push(args); return jsonResponse(200, {}); } }, { connection });
    const res = await invoke(mounted.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/health?teamId=team-a'));
    assert.equal(res.status, 403, label);
    assert.equal(res.body, 'forbidden', label);
    assert.equal(calls.length, 0, label);
    const attachmentRes = await invoke(mounted.routes.get('/moss-team/client/attachments'), fakeReq('/moss-team/client/attachments?teamId=team-a&commandId=cmd-1&attachmentId=att-1', { method: 'POST', headers: mutationHeaders, body: '{"operation":"upload","taskId":"m1","name":"a.txt","mime":"text/plain","size":5,"contentBase64":"aGVsbG8="}' }));
    assert.equal(attachmentRes.status, 403, label + ' attachment');
    assert.equal(attachmentRes.body, 'forbidden', label + ' attachment');
    assert.equal(calls.length, 0, label + ' attachment');
    mounted.plugin.state.dispose();
  }
  for (const [label, config] of [
    ['missing token', { ownerToken: '' }],
    ['same as panel token', { ownerToken: 'same-secret', panelToken: 'same-secret' }],
    ['same as adapter token', { ownerToken: 'adapter-secret', adapterToken: 'adapter-secret' }],
  ]) {
    const calls = [];
    const mounted = await mount({ baseUrl: 'http://127.0.0.1:39410', ...config, connection: ownerConnection(), fetchImpl: async (...args) => { calls.push(args); return jsonResponse(200, {}); } }, { connection: ownerConnection() });
    const res = await invoke(mounted.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/health?teamId=team-a'));
    assert.equal(res.status, 503, label);
    assert.equal(JSON.parse(res.body).error.code, 'owner_auth_unavailable', label);
    assert.equal(calls.length, 0, label);
    mounted.plugin.state.dispose();
  }
  await assert.rejects(() => mount({ baseUrl: 'http://example.com:39410', ownerToken: 'owner-secret', connection: ownerConnection() }), /loopback/);
});

test('owner bff enforces loopback Host, same-origin Origin, JSON content type and fixed route/query whitelist', async () => {
  const calls = [];
  const mounted = await mount({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', allowedTeams: ['team-a'], connection: ownerConnection(),
    fetchImpl: async (url, options) => { calls.push({ url, options }); return jsonResponse(200, { ok: true }); },
  });
  const ops = mounted.routes.get('/moss-team/client/ops');
  const attachments = mounted.routes.get('/moss-team/client/attachments');
  const checks = [
    ['non-loopback Host', ops, fakeReq('/moss-team/client/ops/health?teamId=team-a', { headers: { host: 'evil.example:3080' } }), 403, 'invalid_host'],
    ['Origin mismatch', ops, fakeReq('/moss-team/client/ops/health?teamId=team-a', { headers: { ...ownerHeaders, origin: 'http://evil.example:3080' } }), 403, 'invalid_origin'],
    ['POST without Origin', ops, fakeReq('/moss-team/client/ops/backups?teamId=team-a', { method: 'POST', headers: { ...ownerHeaders, 'content-type': 'application/json' }, body: '{}' }), 403, 'csrf_origin_required'],
    ['non-JSON content type', ops, fakeReq('/moss-team/client/ops/backups?teamId=team-a', { method: 'POST', headers: { ...mutationHeaders, 'content-type': 'text/plain' }, body: '{}' }), 415, 'unsupported_media_type'],
    ['cross-site fetch metadata', ops, fakeReq('/moss-team/client/ops/health?teamId=team-a', { headers: { ...ownerHeaders, 'sec-fetch-site': 'cross-site' } }), 403, 'csrf_denied'],
    ['invalid team', ops, fakeReq('/moss-team/client/ops/health?teamId=../bad'), 400, 'invalid_team'],
    ['cross-team not allowed', ops, fakeReq('/moss-team/client/ops/health?teamId=team-b'), 403, 'team_forbidden'],
    ['unknown query', ops, fakeReq('/moss-team/client/ops/health?teamId=team-a&debug=1'), 400, 'invalid_query'],
    ['unknown ops route', ops, fakeReq('/moss-team/client/ops/nope?teamId=team-a'), 404, 'not_found'],
    ['wrong method', ops, fakeReq('/moss-team/client/ops/backups?teamId=team-a', { method: 'DELETE', headers: mutationHeaders }), 405, 'method_not_allowed'],
    ['path traversal', ops, fakeReq('/moss-team/client/ops/backups/../health?teamId=team-a'), 400, 'invalid_path'],
    ['invalid backup id', ops, fakeReq('/moss-team/client/ops/backups/..%2fverify?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{}' }), 400, 'invalid_path'],
    ['identity override in body', ops, fakeReq('/moss-team/client/ops/backups?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{"backupId":"b1","teamId":"team-b"}' }), 400, 'invalid_request'],
    ['invalid bootstrap path', mounted.routes.get('/moss-team/client/bootstrap'), fakeReq('/moss-team/client/bootstrap/other?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{}' }), 404, 'not_found'],
    ['bootstrap wrong method', mounted.routes.get('/moss-team/client/bootstrap'), fakeReq('/moss-team/client/bootstrap?teamId=team-a', { method: 'GET', headers: ownerHeaders }), 405, 'method_not_allowed'],
    ['bootstrap extra key', mounted.routes.get('/moss-team/client/bootstrap'), fakeReq('/moss-team/client/bootstrap?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{"commandId":"c1","teamId":"team-a"}' }), 400, 'invalid_request'],
    ['attachment traversal', attachments, fakeReq('/moss-team/client/attachments/../health?teamId=team-a'), 400, 'invalid_path'],
    ['attachment invalid id', attachments, fakeReq('/moss-team/client/attachments/..%2fsecret?teamId=team-a'), 400, 'invalid_path'],
    ['attachment unknown route', attachments, fakeReq('/moss-team/client/attachments/nope?teamId=team-a', { method: 'PUT', headers: mutationHeaders }), 405, 'method_not_allowed'],
    ['attachment suggestions wrong method', attachments, fakeReq('/moss-team/client/attachments/tag-suggestions?teamId=team-a', { method: 'DELETE', headers: mutationHeaders }), 405, 'method_not_allowed'],
  ];
  for (const [label, route, req, status, code] of checks) {
    const res = await invoke(route, req);
    assert.equal(res.status, status, label);
    assert.equal(JSON.parse(res.body).error.code, code, label);
  }
  assert.equal(calls.length, 0);
  mounted.plugin.state.dispose();
});

test('owner bff allows only explicitly configured preview Hosts while keeping loopback default and same-origin JSON CSRF', async () => {
  const previewHost = 'p-dsh-qihai.cloud-tree.net';
  assert.equal(csrfPolicy({ method: 'GET', headers: { host: previewHost } }).code, 'invalid_host');
  assert.equal(csrfPolicy({ method: 'GET', headers: { host: previewHost } }, [previewHost]).ok, true);
  assert.equal(csrfPolicy({ method: 'GET', headers: { host: previewHost + '.evil.example' } }, [previewHost]).code, 'invalid_host');
  assert.equal(csrfPolicy({ method: 'GET', headers: { host: 'evil.example' } }, [previewHost]).code, 'invalid_host');
  assert.equal(csrfPolicy({ method: 'POST', headers: { host: previewHost, origin: 'https://' + previewHost, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' } }, [previewHost]).ok, true);
  assert.equal(csrfPolicy({ method: 'POST', headers: { host: previewHost, origin: 'https://preview.example', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' } }, [previewHost]).code, 'invalid_origin');
  assert.equal(csrfPolicy({ method: 'POST', headers: { host: previewHost, origin: 'https://' + previewHost, 'content-type': 'text/plain' } }, [previewHost]).code, 'unsupported_media_type');
  assert.equal(csrfPolicy({ method: 'GET', headers: { host: previewHost, origin: 'https://' + previewHost, 'sec-fetch-site': 'cross-site' } }, [previewHost]).code, 'csrf_denied');
  const calls = [];
  const mounted = await mount({ baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', ownerAllowedHosts: [previewHost], allowedTeams: ['team-a'], connection: ownerConnection('peer-owner-a'), fetchImpl: async (url, options) => { calls.push({ url, options }); return jsonResponse(200, { ok: true, members: [] }); } });
  const collaboration = mounted.routes.get('/moss-team/client/collaboration');
  const previewHeaders = { host: previewHost, 'x-moss-leader-session-id': 'session-leader' };
  const getRes = await invoke(collaboration, fakeReq('/moss-team/client/collaboration?teamId=team-a', { headers: previewHeaders }));
  assert.equal(getRes.status, 200);
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/team-a/collaboration');
  assert.equal(calls.at(-1).options.headers['x-moss-owner-session-id'], 'session-leader');
  const denied = await invoke(collaboration, fakeReq('/moss-team/client/collaboration?teamId=team-a', { headers: { host: 'evil.example', 'x-moss-leader-session-id': 'session-leader' } }));
  assert.equal(denied.status, 403);
  assert.equal(JSON.parse(denied.body).error.code, 'invalid_host');
  const callsAfterDenied = calls.length;
  const postRes = await invoke(collaboration, fakeReq('/moss-team/client/collaboration/members/ready-to-rest?teamId=team-a', { method: 'POST', headers: { host: previewHost, origin: 'https://' + previewHost, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'x-moss-leader-session-id': 'session-leader' }, body: JSON.stringify({ memberId: 'dev-1', sessionId: 'sid-dev1', ready: true, expectedRosterRevision: 11, expectedLeaderEpoch: 7 }) }));
  assert.equal(postRes.status, 200);
  assert.equal(calls.length, callsAfterDenied + 1);
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/team-a/members/ready-to-rest');
  assert.equal(calls.at(-1).options.method, 'POST');
  assert.equal(calls.at(-1).options.headers['x-moss-owner-session-id'], 'session-leader');
  const crossOrigin = await invoke(collaboration, fakeReq('/moss-team/client/collaboration/members/ready-to-rest?teamId=team-a', { method: 'POST', headers: { host: previewHost, origin: 'https://evil.example', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'x-moss-leader-session-id': 'session-leader' }, body: JSON.stringify({ memberId: 'dev-1', sessionId: 'sid-dev1', ready: true, expectedRosterRevision: 11, expectedLeaderEpoch: 7 }) }));
  assert.equal(crossOrigin.status, 403);
  assert.equal(JSON.parse(crossOrigin.body).error.code, 'invalid_origin');
  assert.equal(calls.length, callsAfterDenied + 1);
  mounted.plugin.state.dispose();
});

test('owner bff forwards fixed attachment routes and preserves upstream authorization errors without bypass', async () => {
  const calls = [];
  const mounted = await mount({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', connection: ownerConnection('peer-owner-a'),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (new URL(url).pathname.endsWith('/attachments') && options.method === 'POST') return jsonResponse(403, { error: { code: 'actor_forbidden', message: 'actor lacks attach permission', retryable: false } });
      return jsonResponse(200, { attachmentId: 'att-1', taskId: 'm1', tags: [] });
    },
  });
  const route = mounted.routes.get('/moss-team/client/attachments');
  const upload = await invoke(route, fakeReq('/moss-team/client/attachments?teamId=team-a&commandId=cmd-1&attachmentId=att-1', { method: 'POST', headers: mutationHeaders, body: '{"operation":"upload","taskId":"m1","name":"a.txt","mime":"text/plain","size":5,"contentBase64":"aGVsbG8="}' }));
  assert.equal(upload.status, 403);
  assert.equal(JSON.parse(upload.body).error.code, 'actor_forbidden');
  assert.equal(calls[0].url, 'http://127.0.0.1:39410/v1/teams/team-a/attachments?commandId=cmd-1&attachmentId=att-1');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.authorization, 'Bearer owner-secret');
  assert.equal(calls[0].options.headers['x-moss-owner-session-id'], 'peer-owner-a');
  assert.equal(calls[0].options.body.toString(), '{"operation":"upload","taskId":"m1","name":"a.txt","mime":"text/plain","size":5,"contentBase64":"aGVsbG8="}');
  const tags = await invoke(route, fakeReq('/moss-team/client/attachments/att-1/tags?teamId=team-a&commandId=cmd-2', { method: 'PATCH', headers: mutationHeaders, body: '{"commandId":"cmd-2","tags":["review"]}' }));
  assert.equal(tags.status, 200);
  assert.equal(calls[1].url, 'http://127.0.0.1:39410/v1/teams/team-a/attachments/att-1/tags?commandId=cmd-2');
  assert.equal(calls[1].options.method, 'PATCH');
  const suggestions = await invoke(route, fakeReq('/moss-team/client/attachments/tag-suggestions?teamId=team-a&q=rev&limit=10'));
  assert.equal(suggestions.status, 200);
  assert.equal(calls[2].url, 'http://127.0.0.1:39410/v1/teams/team-a/attachments/tag-suggestions?q=rev&limit=10');
  assert.equal(calls[2].options.method, 'GET');
  const detail = await invoke(route, fakeReq('/moss-team/client/attachments/att-1?teamId=team-a'));
  assert.equal(detail.status, 200);
  assert.equal(calls[3].url, 'http://127.0.0.1:39410/v1/teams/team-a/attachments/att-1');
  assert.equal(calls[3].options.method, 'GET');
  const del = await invoke(route, fakeReq('/moss-team/client/attachments/att-1?teamId=team-a&commandId=cmd-3&expectedVersion=2', { method: 'DELETE', headers: mutationHeaders, body: '{}' }));
  assert.equal(del.status, 200);
  assert.equal(calls[4].url, 'http://127.0.0.1:39410/v1/teams/team-a/attachments/att-1?commandId=cmd-3&expectedVersion=2');
  assert.equal(calls[4].options.method, 'DELETE');
  assert.equal(calls[4].options.headers['content-type'], 'application/json');
  assert.equal(calls[4].options.body.toString(), '{}');
  const claimed = await invoke(route, fakeReq('/moss-team/client/attachments/att-1/tags?teamId=team-a', { method: 'PATCH', headers: { ...mutationHeaders, 'x-moss-leader-session-id': 'leader-session-1', 'x-moss-owner-session-id': 'forged-owner' }, body: '{"tags":["评审"]}' }));
  assert.equal(claimed.status, 200);
  assert.equal(calls[5].options.headers['x-moss-owner-session-id'], 'leader-session-1');
  const unknown = await invoke(route, fakeReq('/moss-team/client/attachments/tag-suggestions?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{}' }));
  assert.equal(unknown.status, 405);
  assert.equal(calls.length, 6);
  mounted.plugin.state.dispose();
});

test('owner bff unbound bootstrap maps only to fixed dmt_board_init path and preserves raw body', async () => {
  const calls = [];
  const mounted = await mount({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', connection: ownerConnection('peer-owner-b'),
    fetchImpl: async (url, options) => { calls.push({ url, options }); return jsonResponse(200, { ok: true, result: { ok: true, data: { leaderBound: false } }, commandId: 'cmd-boot' }); },
  });
  const route = mounted.routes.get('/moss-team/client/bootstrap');
  const raw = '{"arguments":{"title":"新团队"},"commandId":"cmd-boot","requestId":"req-boot"}';
  const res = await invoke(route, fakeReq('/moss-team/client/bootstrap?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: raw }));
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:39410/v1/teams/team-a/tools/dmt_board_init');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.body.toString('utf8'), raw);
  assert.equal(calls[0].options.headers.authorization, 'Bearer owner-secret');
  assert.equal(calls[0].options.headers['x-moss-owner-session-id'], 'peer-owner-b');
  mounted.plugin.state.dispose();
});

test('owner bff uses admitted owner identity only, ignores forged owner headers, and keeps two owner sessions distinct', async () => {
  const calls = [];
  const connection = {
    async admit(req) {
      const cookie = String(req.headers.cookie || '');
      return cookie === 'owner=a'
        ? { peer: { id: 'peer-owner-a', principal: { kind: 'owner' }, signal: { aborted: false } } }
        : { peer: { id: 'peer-owner-b', principal: { kind: 'owner' }, signal: { aborted: false } } };
    },
  };
  const mounted = await mount({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', connection,
    fetchImpl: async (url, options) => { calls.push({ url, options }); return jsonResponse(200, { ok: true }); },
  });
  const route = mounted.routes.get('/moss-team/client/ops');
  await invoke(route, fakeReq('/moss-team/client/ops/health?teamId=team-a', { headers: { ...ownerHeaders, cookie: 'owner=a', 'x-moss-owner-session-id': 'forged' } }));
  await invoke(route, fakeReq('/moss-team/client/ops/health?teamId=team-a', { headers: { ...ownerHeaders, cookie: 'owner=b', 'x-moss-owner-session-id': 'forged' } }));
  assert.equal(calls[0].options.headers['x-moss-owner-session-id'], 'peer-owner-a');
  assert.equal(calls[1].options.headers['x-moss-owner-session-id'], 'peer-owner-b');
  assert.notEqual(calls[0].options.headers['x-moss-owner-session-id'], calls[1].options.headers['x-moss-owner-session-id']);
  assert.equal(calls[0].options.headers.authorization, 'Bearer owner-secret');
  mounted.plugin.state.dispose();
});

test('owner bff streams bounded responses, maps timeout/abort/unreachable/redirect errors without secret or path leaks', async () => {
  const warnings = [];
  const calls = [];
  const make = (fetchImpl, extra = {}) => mount({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', connection: ownerConnection('peer-owner-a'), onWarning: item => warnings.push(item), fetchImpl, ...extra,
  });
  const streamBody = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"ok":')); controller.enqueue(new TextEncoder().encode('true}')); controller.close(); } });
  const streamed = await make(async (url, options) => { calls.push({ url, options }); return new Response(streamBody, { status: 200, headers: { 'content-type': 'application/json' } }); });
  const streamRes = await invoke(streamed.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/health?teamId=team-a'));
  assert.equal(streamRes.status, 200);
  assert.equal(streamRes.body, '{"ok":true}');
  streamed.plugin.state.dispose();

  const tooLarge = await make(async () => jsonResponse(200, '{}', { 'content-length': '999' }), { maxResponseBytes: 10 });
  const tooLargeRes = await invoke(tooLarge.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/health?teamId=team-a'));
  assert.equal(tooLargeRes.status, 502);
  assert.equal(JSON.parse(tooLargeRes.body).error.code, 'upstream_response_too_large');
  tooLarge.plugin.state.dispose();

  const tooLargeRequest = await make(async () => jsonResponse(200, {}), { maxBodyBytes: 10 });
  const tooLargeReqRes = await invoke(tooLargeRequest.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/backups?teamId=team-a', { method: 'POST', headers: mutationHeaders, body: '{"backupId":"b1"}' }));
  assert.equal(tooLargeReqRes.status, 413);
  assert.equal(JSON.parse(tooLargeReqRes.body).error.code, 'request_too_large');
  tooLargeRequest.plugin.state.dispose();

  const redirected = await make(async () => new Response('', { status: 302, headers: { location: 'http://evil.example/secret' } }));
  const redirectRes = await invoke(redirected.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/health?teamId=team-a'));
  assert.equal(redirectRes.status, 502);
  assert.equal(JSON.parse(redirectRes.body).error.code, 'upstream_redirect_rejected');
  assert.equal(redirectRes.body.includes('evil.example'), false);
  redirected.plugin.state.dispose();

  const unavailable = await make(async () => { throw new Error('connect ECONNREFUSED http://127.0.0.1:39410 owner-secret'); });
  const unavailableRes = await invoke(unavailable.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/health?teamId=team-a'));
  assert.equal(unavailableRes.status, 502);
  assert.equal(JSON.parse(unavailableRes.body).error.code, 'host_unreachable');
  assert.equal(unavailableRes.body.includes('owner-secret'), false);
  assert.equal(unavailableRes.body.includes('39410'), false);
  unavailable.plugin.state.dispose();

  let timeoutSignal;
  const timed = await make((url, options) => {
    timeoutSignal = options.signal;
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
  }, { timeoutMs: 25 });
  const timedRes = await invoke(timed.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/health?teamId=team-a'));
  assert.equal(timedRes.status, 504);
  assert.equal(JSON.parse(timedRes.body).error.code, 'upstream_timeout');
  assert.equal(timeoutSignal.aborted, true);
  timed.plugin.state.dispose();

  const controller = new AbortController();
  let abortSignal;
  const aborted = await make((url, options) => {
    abortSignal = options.signal;
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
  });
  const abortPromise = invoke(aborted.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/health?teamId=team-a', { signal: controller.signal }));
  await new Promise(resolve => setTimeout(resolve, 10));
  controller.abort();
  const cancelledRes = await abortPromise;
  assert.equal(cancelledRes.status, 499);
  assert.equal(JSON.parse(cancelledRes.body).error.code, 'cancelled');
  assert.equal(abortSignal.aborted, true);
  aborted.plugin.state.dispose();

  const serialized = JSON.stringify(warnings);
  assert.equal(serialized.includes('owner-secret'), false);
  assert.equal(serialized.includes('39410'), false);
  assert.equal(calls.every(call => call.options.headers.authorization === 'Bearer owner-secret'), true);
});

test('workspace isolation fails closed with zero upstream fetch for null/throw/non-dynamic bindings and every team query shape', async () => {
  const queries = ['', '?teamId=team-a', '?teamId=team-b', '?teamId=ws-beta'];
  const cases = [
    { name: 'missing resolver', resolver: undefined, status: 403 },
    { name: 'null binding', resolver: async () => null, status: 403 },
    { name: 'throwing resolver', resolver: async () => { throw new Error('binding exploded'); }, status: 503 },
    { name: 'non-dynamic managed binding without workspaceKey', resolver: async () => ({ managed: true, role: 'leader', teamId: 'team-a' }), status: 403 },
    { name: 'non-managed binding', resolver: async () => ({ managed: false, teamId: 'ws-alpha', workspaceKey: 'c:/workspace/alpha' }), status: 403 },
    { name: 'dynamic-shaped binding with invalid teamId', resolver: async () => ({ managed: true, teamId: 'bad team', workspaceKey: 'c:/workspace/alpha' }), status: 403 },
  ];
  for (const testCase of cases) {
    for (const query of queries) {
      const calls = [];
      const mounted = await mount({
        baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', connection: ownerConnection('peer-owner-workspace'),
        workspaceIsolationEnabled: true, ...(testCase.resolver ? { resolveBinding: testCase.resolver } : {}),
        allowedTeams: ['team-a', 'team-b'],
        fetchImpl: async (url, options) => { calls.push({ url, options }); return jsonResponse(200, { ok: true, reached: true }); },
      });
      const response = await invoke(mounted.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/health' + query, { headers: ownerHeaders }));
      assert.equal(response.status, testCase.status, `${testCase.name} ${query || '(no query)'} ${response.body}`);
      assert.equal(JSON.parse(response.body).error.code, 'workspace_binding_unavailable', `${testCase.name} ${query || '(no query)'}`);
      assert.equal(calls.length, 0, `${testCase.name} ${query || '(no query)'} must not fetch upstream`);
    }
  }
});

test('workspace-isolated valid binding ignores legacy team-a fallback, rejects foreign team or allowedTeams bypass without upstream fetch', async () => {
  const calls = [];
  const mounted = await mount({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', connection: ownerConnection('peer-owner-workspace'),
    workspaceIsolationEnabled: true, allowedTeams: ['ws-alpha', 'team-b'],
    resolveBinding: async () => ({ managed: true, role: 'leader', teamId: 'ws-alpha', workspaceKey: 'c:/workspace/alpha' }),
    fetchImpl: async (url, options) => { calls.push({ url, options }); return jsonResponse(200, { ok: true }); },
  });
  const route = mounted.routes.get('/moss-team/client/ops');
  for (const query of ['', '?teamId=team-a']) {
    const ok = await invoke(route, fakeReq('/moss-team/client/ops/health' + query, { headers: ownerHeaders }));
    assert.equal(ok.status, 200, ok.body);
    assert.equal(calls.at(-1).url, 'http://127.0.0.1:39410/v1/teams/ws-alpha/ops/health');
  }
  assert.equal(calls.length, 2);
  for (const query of ['?teamId=ws-beta', '?teamId=team-b']) {
    const foreign = await invoke(route, fakeReq('/moss-team/client/ops/health' + query, { headers: ownerHeaders }));
    assert.equal(foreign.status, 403, foreign.body);
    assert.equal(JSON.parse(foreign.body).error.code, 'team_forbidden');
  }
  assert.equal(calls.length, 2);
  const disallowed = [];
  const restricted = await mount({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', connection: ownerConnection('peer-owner-workspace'),
    workspaceIsolationEnabled: true, allowedTeams: ['team-b'],
    resolveBinding: async () => ({ managed: true, role: 'leader', teamId: 'ws-alpha', workspaceKey: 'c:/workspace/alpha' }),
    fetchImpl: async (url) => { disallowed.push(url); return jsonResponse(200, { ok: true }); },
  });
  const denied = await invoke(restricted.routes.get('/moss-team/client/ops'), fakeReq('/moss-team/client/ops/health?teamId=team-b', { headers: ownerHeaders }));
  assert.equal(denied.status, 403);
  assert.equal(JSON.parse(denied.body).error.code, 'team_forbidden');
  assert.equal(disallowed.length, 0);
});

test('workspace isolation disabled keeps legacy query team forwarding without resolveBinding', async () => {
  for (const config of [
    { workspaceIsolationEnabled: false },
    { workspaceIsolationEnabled: false, workspaceIsolation: { enabled: true }, resolveBinding: async () => null },
    { resolveBinding: async () => { throw new Error('should not be called'); } },
  ]) {
    const calls = [];
    const mounted = await mount({
      baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', connection: ownerConnection('peer-owner-legacy'), ...config,
      fetchImpl: async (url) => { calls.push(url); return jsonResponse(200, { ok: true }); },
    });
    const route = mounted.routes.get('/moss-team/client/ops');
    for (const teamId of ['team-a', 'team-b']) {
      const response = await invoke(route, fakeReq(`/moss-team/client/ops/health?teamId=${teamId}`, { headers: ownerHeaders }));
      assert.equal(response.status, 200, response.body);
    }
    assert.deepEqual(calls, ['http://127.0.0.1:39410/v1/teams/team-a/ops/health', 'http://127.0.0.1:39410/v1/teams/team-b/ops/health']);
  }
});
