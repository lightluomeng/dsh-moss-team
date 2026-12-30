import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwnerBffPlugin } from '../adapter/owner-bff.js';

const ownerHeaders = { host: '127.0.0.1:3080' };
const mutationHeaders = { ...ownerHeaders, origin: 'http://127.0.0.1:3080', 'content-type': 'application/json' };
const READ_TOOLS = ['dmt_summary', 'dmt_list', 'dmt_detail', 'dmt_tree', 'dmt_events', 'dmt_content_read', 'dmt_discussion_read', 'dmt_archivable', 'dmt_board_maintain'];
const WRITE_TOOLS = ['dmt_create', 'dmt_change', 'dmt_comment', 'dmt_block', 'dmt_unblock', 'dmt_start', 'dmt_progress', 'dmt_submit', 'dmt_complete', 'dmt_accept', 'dmt_reopen', 'dmt_stage_to', 'dmt_arrange', 'dmt_move', 'dmt_remove', 'dmt_archive', 'dmt_purge', 'dmt_discussion_write'];
const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS];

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

function req(url, { method = 'POST', headers = mutationHeaders, body = '{}', signal = undefined } = {}) {
  return { url, method, headers, body, signal, on() {}, off() {} };
}

async function mount(config = {}) {
  const routes = new Map();
  const connection = config.connection ?? { async admit() { return { peer: { id: 'peer-owner-a', principal: { kind: 'owner' }, signal: { aborted: false } } }; } };
  const webServer = { register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path); } };
  const plugin = createOwnerBffPlugin({
    baseUrl: 'http://127.0.0.1:39410', ownerToken: 'owner-secret', panelToken: 'panel-secret', adapterToken: 'adapter-secret', connection, ...config,
  });
  await plugin.apply({ webServer, connection });
  return { plugin, route: routes.get('/moss-team/client/tools'), routes };
}

async function invoke(route, request) {
  const res = fakeRes();
  await route.handler(request, res);
  return res;
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}

test('tools proxy forwards the fixed 27-tool allowlist with raw arguments and owner-only loopback headers', async () => {
  const calls = [];
  const mounted = await mount({
    fetchImpl: async (url, options) => { calls.push({ url, options }); return jsonResponse(200, { ok: true, data: { echo: new URL(url).pathname.split('/').pop() } }); },
  });
  assert.equal(ALL_TOOLS.length, 27);
  for (const tool of ALL_TOOLS) {
    const raw = JSON.stringify({ arguments: { tool, nested: { keep: [1, 2, 3] } }, commandId: `cmd-${tool}`, requestId: `req-${tool}`, correlationId: 'corr-1', causationId: 'cause-1', toolVersion: '1', clientInfo: { name: 'c2' } });
    const res = await invoke(mounted.route, req(`/moss-team/client/tools/${tool}?teamId=team-a`, { body: raw }));
    assert.equal(res.status, 200, tool);
    assert.deepEqual(JSON.parse(res.body), { ok: true, data: { echo: tool } });
    const call = calls.at(-1);
    assert.equal(call.url, `http://127.0.0.1:39410/v1/teams/team-a/owner-tools/${tool}`);
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.body.toString('utf8'), raw, tool);
    assert.equal(call.options.headers.authorization, 'Bearer owner-secret');
    assert.equal(call.options.headers['x-moss-owner-session-id'], 'peer-owner-a');
    assert.equal(call.options.headers['content-type'], 'application/json');
    assert.equal(call.options.redirect, 'manual');
  }
  assert.equal(calls.length, 27);
  mounted.plugin.state.dispose();
});

test('tools proxy rejects unknown/excluded tools, arbitrary paths, batch and wrong methods before upstream', async () => {
  const calls = [];
  const mounted = await mount({ fetchImpl: async (...args) => { calls.push(args); return jsonResponse(200, { ok: true, data: {} }); } });
  for (const tool of ['dmt_board_init', 'dmt_export', 'dmt_agent_archive', 'dmt_session_reset', 'dmt_report_bug', 'dmt_ops', 'dmt_attachment_upload', 'batch', 'unknown', '']) {
    const res = await invoke(mounted.route, req(`/moss-team/client/tools/${tool}?teamId=team-a`, { body: '{}' }));
    assert.ok([403, 404].includes(res.status), tool);
    assert.equal(calls.length, 0, tool);
  }
  const boardInit = await invoke(mounted.route, req('/moss-team/client/tools/dmt_board_init?teamId=team-a', { body: '{}' }));
  assert.equal(boardInit.status, 403);
  assert.equal(JSON.parse(boardInit.body).error.code, 'owner_tool_not_allowed');
  const extra = await invoke(mounted.route, req('/moss-team/client/tools/dmt_detail/extra?teamId=team-a', { body: '{}' }));
  assert.equal(extra.status, 404);
  const encoded = await invoke(mounted.route, req('/moss-team/client/tools/..%2fdmt_detail?teamId=team-a', { body: '{}' }));
  assert.equal(encoded.status, 400);
  assert.equal(JSON.parse(encoded.body).error.code, 'invalid_path');
  const wrongMethod = await invoke(mounted.route, req('/moss-team/client/tools/dmt_detail?teamId=team-a', { method: 'GET', headers: ownerHeaders, body: undefined }));
  assert.equal(wrongMethod.status, 405);
  const extraQuery = await invoke(mounted.route, req('/moss-team/client/tools/dmt_detail?teamId=team-a&url=http://evil.example', { body: '{}' }));
  assert.equal(extraQuery.status, 400);
  assert.equal(JSON.parse(extraQuery.body).error.code, 'invalid_query');
  const noTeam = await invoke(mounted.route, req('/moss-team/client/tools/dmt_detail', { body: '{}' }));
  assert.equal(noTeam.status, 400);
  assert.equal(JSON.parse(noTeam.body).error.code, 'invalid_team');
  assert.equal(calls.length, 0);
  mounted.plugin.state.dispose();
});

test('tools proxy preserves destructive confirmation and commandId parameters byte-for-byte and passes Host envelopes unchanged', async () => {
  const calls = [];
  const responses = [
    jsonResponse(200, { ok: false, data: null, error: { code: 'confirmed_required', message: 'confirmation required', retryable: false, source: 'orchestrator' } }),
    jsonResponse(200, { ok: false, data: null, error: { code: 'purge_all_confirmation_required', message: 'confirm purge all', retryable: false, source: 'orchestrator' } }),
    jsonResponse(409, { ok: false, data: null, error: { code: 'rev_conflict', message: 'rev conflict', retryable: false, source: 'authority', executed: false } }),
    jsonResponse(200, { ok: true, data: { accepted: true }, commandId: 'cmd-archive', executed: true }),
  ];
  const mounted = await mount({
    fetchImpl: async (url, options) => { calls.push({ url, options }); return responses.shift(); },
  });
  const purgeMissing = JSON.stringify({ commandId: 'cmd-purge-1', arguments: { taskId: 'm1', confirmed: false } });
  const purge1 = await invoke(mounted.route, req('/moss-team/client/tools/dmt_purge?teamId=team-a', { body: purgeMissing }));
  assert.equal(calls.at(-1).options.body.toString('utf8'), purgeMissing);
  assert.equal(calls.at(-1).options.body.toString('utf8').includes('confirmPurgeAll'), false);
  assert.equal(calls.at(-1).options.headers['idempotency-key'], undefined);
  assert.deepEqual(JSON.parse(purge1.body), { ok: false, data: null, error: { code: 'confirmed_required', message: 'confirmation required', retryable: false, source: 'orchestrator' } });
  const purgeZero = JSON.stringify({ commandId: 'cmd-purge-2', arguments: { taskId: 'm1', confirmed: true, days: 0 } });
  const purge2 = await invoke(mounted.route, req('/moss-team/client/tools/dmt_purge?teamId=team-a', { body: purgeZero }));
  assert.equal(calls.at(-1).options.body.toString('utf8'), purgeZero);
  assert.equal(JSON.parse(purge2.body).error.code, 'purge_all_confirmation_required');
  const removeRaw = JSON.stringify({ arguments: { taskId: 'm2', confirmed: true }, commandId: 'cmd-remove' });
  const removeRes = await invoke(mounted.route, req('/moss-team/client/tools/dmt_remove?teamId=team-a', { body: removeRaw }));
  assert.equal(calls.at(-1).options.body.toString('utf8'), removeRaw);
  assert.equal(removeRes.status, 409);
  assert.equal(JSON.parse(removeRes.body).error.source, 'authority');
  assert.equal(JSON.parse(removeRes.body).error.executed, false);
  const archiveRaw = JSON.stringify({ arguments: { taskId: 'm3', reason: 'done' }, commandId: 'cmd-archive' });
  const archiveRes = await invoke(mounted.route, req('/moss-team/client/tools/dmt_archive?teamId=team-a', { body: archiveRaw }));
  assert.equal(calls.at(-1).options.body.toString('utf8'), archiveRaw);
  assert.equal(archiveRes.status, 200);
  assert.deepEqual(JSON.parse(archiveRes.body), { ok: true, data: { accepted: true }, commandId: 'cmd-archive', executed: true });
  assert.equal(calls.length, 4);
  mounted.plugin.state.dispose();
});

test('tools proxy injects a unique owner commandId when the envelope omits it and preserves explicit ids byte-for-byte', async () => {
  const calls = [];
  const mounted = await mount({
    fetchImpl: async (url, options) => { calls.push({ url, options }); return jsonResponse(200, { ok: true, data: {} }); },
  });
  const first = await invoke(mounted.route, req('/moss-team/client/tools/dmt_detail?teamId=team-a', { body: JSON.stringify({ arguments: { id: 'm1' } }) }));
  assert.equal(first.status, 200);
  const firstBody = JSON.parse(calls.at(-1).options.body.toString('utf8'));
  assert.match(firstBody.commandId, /^owner-dmt_detail-[0-9a-f-]{36}$/);
  assert.deepEqual(firstBody.arguments, { id: 'm1' });
  const second = await invoke(mounted.route, req('/moss-team/client/tools/dmt_detail?teamId=team-a', { body: JSON.stringify({ arguments: { id: 'm2' } }) }));
  assert.equal(second.status, 200);
  const secondBody = JSON.parse(calls.at(-1).options.body.toString('utf8'));
  assert.match(secondBody.commandId, /^owner-dmt_detail-[0-9a-f-]{36}$/);
  assert.notEqual(secondBody.commandId, firstBody.commandId);
  const blank = await invoke(mounted.route, req('/moss-team/client/tools/dmt_create?teamId=team-a', { body: JSON.stringify({ commandId: '   ', arguments: { title: 'x', weight: 2 } }) }));
  assert.equal(blank.status, 200);
  const blankBody = JSON.parse(calls.at(-1).options.body.toString('utf8'));
  assert.match(blankBody.commandId, /^owner-dmt_create-[0-9a-f-]{36}$/);
  assert.deepEqual(blankBody.arguments, { title: 'x', weight: 2 });
  const explicitRaw = JSON.stringify({ arguments: { id: 'm1' }, commandId: 'explicit-cmd' });
  await invoke(mounted.route, req('/moss-team/client/tools/dmt_detail?teamId=team-a', { body: explicitRaw }));
  assert.equal(calls.at(-1).options.body.toString('utf8'), explicitRaw);
  mounted.plugin.state.dispose();
});

test('tools proxy rejects body identity/unknown envelope keys and dotted teamIds including dot-only segments', async () => {
  const calls = [];
  const mounted = await mount({ fetchImpl: async (...args) => { calls.push(args); return jsonResponse(200, { ok: true, data: {} }); } });
  for (const body of [
    '{"arguments":{},"teamId":"team-b"}',
    '{"arguments":{},"ownerSessionId":"forged"}',
    '{"arguments":{},"principal":{"kind":"owner"}}',
    '{"arguments":{},"unknown":"x"}',
    '{"arguments":{},"actor":"leader"}',
    '{"commandId":"c1","Arguments":{}}',
  ]) {
    const res = await invoke(mounted.route, req('/moss-team/client/tools/dmt_create?teamId=team-a', { body }));
    assert.equal(res.status, 400, body);
    assert.equal(JSON.parse(res.body).error.code, 'invalid_request', body);
  }
  for (const empty of ['', '[]', 'null', '"x"', '{bad']) {
    const res = await invoke(mounted.route, req('/moss-team/client/tools/dmt_summary?teamId=team-a', { body: empty }));
    assert.equal(res.status, 400, JSON.stringify(empty));
  }
  for (const team of ['', '.', '..', '.team-a', 'team-a.', 'team..a']) {
    const res = await invoke(mounted.route, req(`/moss-team/client/tools/dmt_summary?teamId=${encodeURIComponent(team)}`, { body: '{}' }));
    assert.equal(res.status, 400, team);
    assert.equal(JSON.parse(res.body).error.code, 'invalid_team', team);
  }
  assert.equal(calls.length, 0);
  mounted.plugin.state.dispose();
});

test('tools proxy enforces owner admission, same-origin CSRF, JSON content type and allowedTeams', async () => {
  const calls = [];
  const mounted = await mount({
    allowedTeams: ['team-a'],
    connection: {
      async admit(req) {
        const cookie = String(req.headers.cookie || '');
        if (cookie === 'owner=a') return { peer: { id: 'peer-a', principal: { kind: 'owner' }, signal: { aborted: false } } };
        if (cookie === 'owner=b') return { peer: { id: 'peer-b', principal: { kind: 'owner' }, signal: { aborted: false } } };
        return { rejection: 401 };
      },
    },
    fetchImpl: async (...args) => { calls.push(args); return jsonResponse(200, { ok: true, data: {} }); },
  });
  const url = '/moss-team/client/tools/dmt_detail?teamId=team-a';
  const nonOwner = await invoke(mounted.route, req(url, { headers: { ...mutationHeaders, cookie: 'owner=x' }, body: '{}' }));
  assert.equal(nonOwner.status, 403);
  assert.equal(nonOwner.body, 'forbidden');
  const noOrigin = await invoke(mounted.route, req(url, { headers: { ...ownerHeaders, cookie: 'owner=a', 'content-type': 'application/json' }, body: '{}' }));
  assert.equal(noOrigin.status, 403);
  assert.equal(JSON.parse(noOrigin.body).error.code, 'csrf_origin_required');
  const badOrigin = await invoke(mounted.route, req(url, { headers: { ...mutationHeaders, cookie: 'owner=a', origin: 'http://evil.example' }, body: '{}' }));
  assert.equal(badOrigin.status, 403);
  assert.equal(JSON.parse(badOrigin.body).error.code, 'invalid_origin');
  const badHost = await invoke(mounted.route, req(url, { headers: { ...mutationHeaders, cookie: 'owner=a', host: 'evil.example' }, body: '{}' }));
  assert.equal(badHost.status, 403);
  assert.equal(JSON.parse(badHost.body).error.code, 'invalid_host');
  const badType = await invoke(mounted.route, req(url, { headers: { ...mutationHeaders, cookie: 'owner=a', 'content-type': 'text/plain' }, body: '{}' }));
  assert.equal(badType.status, 415);
  const crossTeam = await invoke(mounted.route, req('/moss-team/client/tools/dmt_detail?teamId=team-b', { headers: { ...mutationHeaders, cookie: 'owner=a' }, body: '{}' }));
  assert.equal(crossTeam.status, 403);
  assert.equal(JSON.parse(crossTeam.body).error.code, 'team_forbidden');
  assert.equal(calls.length, 0);
  const a = await invoke(mounted.route, req(url, { headers: { ...mutationHeaders, cookie: 'owner=a', 'x-moss-owner-session-id': 'forged' }, body: '{}' }));
  const b = await invoke(mounted.route, req(url, { headers: { ...mutationHeaders, cookie: 'owner=b', 'x-moss-owner-session-id': 'forged' }, body: '{}' }));
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(calls[0][1].headers['x-moss-owner-session-id'], 'peer-a');
  assert.equal(calls[1][1].headers['x-moss-owner-session-id'], 'peer-b');
  assert.equal(calls[0][1].headers.authorization, 'Bearer owner-secret');
  mounted.plugin.state.dispose();
});

test('tools proxy does not retry mutations and sanitizes transport errors', async () => {
  const warnings = [];
  const calls = [];
  const mounted = await mount({
    onWarning: item => warnings.push(item),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (calls.length === 1) return jsonResponse(503, { ok: false, data: null, error: { code: 'authority_unavailable', message: 'temporarily unavailable', retryable: true, source: 'authority' } });
      throw new Error('connect ECONNREFUSED http://127.0.0.1:39410 owner-secret');
    },
  });
  const first = await invoke(mounted.route, req('/moss-team/client/tools/dmt_create?teamId=team-a', { body: '{"arguments":{"title":"x"},"commandId":"c1"}' }));
  assert.equal(first.status, 503);
  assert.equal(JSON.parse(first.body).error.code, 'authority_unavailable');
  assert.equal(JSON.parse(first.body).error.retryable, true);
  assert.equal(calls.length, 1);
  const second = await invoke(mounted.route, req('/moss-team/client/tools/dmt_create?teamId=team-a', { body: '{"arguments":{"title":"x"},"commandId":"c2"}' }));
  assert.equal(second.status, 502);
  assert.equal(JSON.parse(second.body).error.code, 'host_unreachable');
  assert.equal(second.body.includes('owner-secret'), false);
  assert.equal(second.body.includes('39410'), false);
  assert.equal(JSON.stringify(warnings).includes('owner-secret'), false);
  mounted.plugin.state.dispose();
});
