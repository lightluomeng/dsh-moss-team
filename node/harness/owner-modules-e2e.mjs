import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOwnerBffPlugin } from '../adapter/owner-bff.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const exe = process.env.MOSS_TEAM_E2E_HARNESS_EXE || path.join(repo, 'dotnet', 'src', 'Hooks.Harness', 'bin', 'Debug', 'net10.0', 'win-x64', 'DshMossTeam.Hooks.Harness.exe');
if (!fs.existsSync(exe)) { console.error(JSON.stringify({ ok: false, skipped: true, reason: 'harness executable missing', exe })); process.exit(2); }

const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-owner-modules-e2e-'));
const hostPort = await freePort();
const ownerToken = 'owner-' + crypto.randomBytes(18).toString('hex');
const adapterToken = 'adapter-' + crypto.randomBytes(12).toString('hex');
const adminToken = 'admin-' + crypto.randomBytes(12).toString('hex');
const panelToken = 'panel-' + crypto.randomBytes(12).toString('hex');
const teamId = 'team-a';
const leaderSession = 'owner-session-a';
const env = { ...process.env, MOSS_TEAM_OWNER_TOKEN: ownerToken };
const child = spawn(exe, ['--root', root, '--port', String(hostPort), '--team', teamId, '--leader', leaderSession, '--adapter-token', adapterToken, '--admin-token', adminToken, '--panel-token', panelToken, '--real-tools'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let stdout = ''; let stderr = '';
child.stdout.on('data', d => { stdout = (stdout + d.toString()).slice(-20000); });
child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-20000); });
const checks = [];
const check = (name, ok, detail = null) => { checks.push({ name, ok: Boolean(ok), detail }); if (!ok) throw new Error('CHECK FAILED ' + name + ': ' + JSON.stringify(detail)); };
const warnings = [];
let server = null; let plugin = null;
try {
  let baseHost = null;
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) break;
    const m = /MOSS_HARNESS_READY (\S+)/.exec(stdout);
    if (m) { baseHost = m[1]; break; }
    await sleep(100);
  }
  if (!baseHost) throw new Error('harness not ready exit=' + child.exitCode + ' stdout=' + stdout.slice(-3000) + ' stderr=' + stderr.slice(-3000));
  const routes = new Map();
  const webServer = { register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path); } };
  const connection = { async admit(req) { const cookie = String(req.headers?.cookie ?? ''); const m = /(?:^|;\s*)owner=([abc])(?:;|$)/.exec(cookie); if (!m) return { rejection: 401 }; return { peer: { id: 'owner-session-' + m[1], principal: { kind: 'owner' }, signal: { aborted: false } } }; } };
  plugin = createOwnerBffPlugin({ baseUrl: baseHost, ownerToken, panelToken, adminToken, adapterToken, allowedTeams: [teamId], connection, timeoutMs: 60000, onWarning: item => warnings.push(item) });
  await plugin.apply({ webServer, connection });
  server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    let route = routes.get(pathname);
    if (!route) for (const [prefix, candidate] of routes) { if (candidate.kind === 'prefix' && (pathname === prefix || pathname.startsWith(prefix + '/'))) { route = candidate; break; } }
    if (!route) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'not_found' } })); return; }
    try { await route.handler(req, res); } catch { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'harness_proxy_failed' } })); } }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const baseNode = 'http://127.0.0.1:' + server.address().port;
  const origin = baseNode;
  const call = async (method, suffix, { owner = 'a', body = undefined, headers = {}, contentType = 'application/json', sendOrigin = true } = {}) => {
    const h = { ...headers };
    if (owner !== null) h.cookie = 'owner=' + owner;
    if (method !== 'GET') { if (sendOrigin) h.origin = origin; h['content-type'] = contentType; }
    const response = await fetch(baseNode + suffix, { method, headers: h, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    const text = await response.text();
    let json = null; try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: response.status, text, json };
  };
  const settings = '/moss-team/client/settings';
  const collab = '/moss-team/client/collaboration';
  const audit = '/moss-team/client/audit';
  const tools = '/moss-team/client/tools';

  // 1. settings GET/DTO
  const cfg0 = await call('GET', settings + '/config?teamId=' + teamId);
  check('GET settings/config reaches real Host', cfg0.status === 200 && typeof cfg0.json?.revision === 'number' && Array.isArray(cfg0.json?.fields), cfg0);
  const rev0 = cfg0.json.revision;
  const runtime0 = await call('GET', settings + '/runtime?teamId=' + teamId);
  check('GET settings/runtime reaches real Host (leaderBound=true)', runtime0.status === 200 && runtime0.json?.leaderBound === true && typeof runtime0.json?.leaderEpoch === 'number', runtime0);
  const epoch = runtime0.json.leaderEpoch;
  const mp0 = await call('GET', settings + '/model-policy?teamId=' + teamId);
  check('GET model-policy honestly reports unsupported/readOnly (no fake policy)', mp0.status === 200 && mp0.json?.supported === false && mp0.json?.readOnly === true, mp0);
  const mpPost = await call('POST', settings + '/model-policy?teamId=' + teamId, { body: { expectedRevision: 0, commandId: 'mp-e2e-1', policy: { defaultModel: 'x' } } });
  check('POST model-policy passes through Host 501 unsupported without mutation', mpPost.status === 501 && mpPost.json?.error?.code === 'unsupported' && mpPost.json?.error?.capability === 'settings.model-policy', mpPost);

  // 2. settings config CAS / replay / conflict / readback
  const cfgBody = { expectedRevision: rev0, commandId: 'cfg-e2e-1', patch: { mode: 'auto', title: 'Owner E2E Team' } };
  const cfgSave = await call('POST', settings + '/config?teamId=' + teamId, { body: cfgBody });
  check('POST settings/config writes via Host CAS and returns new revision', cfgSave.status === 200 && cfgSave.json?.ok === true && cfgSave.json?.executed === true && cfgSave.json?.revision === rev0 + 1, cfgSave);
  const cfgRead = await call('GET', settings + '/config?teamId=' + teamId);
  check('GET settings/config readback reflects saved fields', cfgRead.status === 200 && cfgRead.json?.revision === rev0 + 1 && JSON.stringify(cfgRead.json?.fields ?? []).includes('Owner E2E Team'), cfgRead);
  const cfgReplay = await call('POST', settings + '/config?teamId=' + teamId, { body: cfgBody });
  check('replayed commandId + same body returns identical Host receipt', cfgReplay.status === 200 && cfgReplay.text === cfgSave.text, cfgReplay);
  const cfgConflict = await call('POST', settings + '/config?teamId=' + teamId, { body: { expectedRevision: rev0, commandId: 'cfg-e2e-1', patch: { mode: 'manual' } } });
  check('reused commandId with different body -> 409 command_id_conflict', cfgConflict.status === 409 && cfgConflict.json?.error?.code === 'command_id_conflict', cfgConflict);
  const cfgStale = await call('POST', settings + '/config?teamId=' + teamId, { body: { expectedRevision: rev0, commandId: 'cfg-e2e-2', patch: { mode: 'manual' } } });
  check('stale expectedRevision -> 409 revision_conflict', cfgStale.status === 409 && cfgStale.json?.error?.code === 'revision_conflict', cfgStale);

  // 3. commander / coop real read-after-write
  const cmdSave = await call('POST', settings + '/commander?teamId=' + teamId, { body: { enabled: true, whitelist: ['dmt_summary', 'dmt_list'], expectedLeaderEpoch: epoch, commandId: 'cmd-e2e-1' } });
  check('POST settings/commander reaches Host and returns authoritative state', cmdSave.status === 200 && cmdSave.json?.ok === true && cmdSave.json?.state?.enabled === true && cmdSave.json?.executed === true, cmdSave);
  const cmdGet = await call('GET', settings + '/commander?teamId=' + teamId);
  check('GET settings/commander readback shows enabled=true + whitelist', cmdGet.status === 200 && cmdGet.json?.enabled === true && Array.isArray(cmdGet.json?.whitelist) && cmdGet.json.whitelist.includes('dmt_list'), cmdGet);
  const coopSave = await call('POST', settings + '/coop?teamId=' + teamId, { body: { enabled: true, ttlMs: 60000, expectedLeaderEpoch: epoch, commandId: 'coop-e2e-1' } });
  check('POST settings/coop enables with TTL and returns authoritative state', coopSave.status === 200 && coopSave.json?.ok === true && coopSave.json?.state?.enabled === true && ['on', 'expired'].includes(coopSave.json?.state?.status), coopSave);
  const coopGet = await call('GET', settings + '/coop?teamId=' + teamId);
  check('GET settings/coop readback shows status=on', coopGet.status === 200 && coopGet.json?.enabled === true && coopGet.json?.status === 'on', coopGet);

  // 4. collaboration member/role/session/archive/role-permissions real lifecycle
  const col0 = await call('GET', collab + '?teamId=' + teamId);
  check('GET collaboration reaches real Host', col0.status === 200 && typeof col0.json?.rosterRevision === 'number' && col0.json?.leader?.bound === true, col0);
  let rosterRev = col0.json.rosterRevision;
  const up = await call('POST', collab + '/members/upsert?teamId=' + teamId, { body: { memberId: 'dev-1', name: 'Dev One', role: 'member', expectedRosterRevision: rosterRev, expectedLeaderEpoch: epoch, commandId: 'up-e2e-1' } });
  check('POST collaboration/members/upsert adds member with CAS', up.status === 200 && up.json?.ok === true && up.json?.executed === true && typeof up.json?.rosterRevision === 'number' && up.json.rosterRevision === rosterRev + 1, up);
  rosterRev = up.json.rosterRevision;
  const role = await call('POST', collab + '/members/role?teamId=' + teamId, { body: { memberId: 'dev-1', role: 'reviewer', expectedRosterRevision: rosterRev, expectedLeaderEpoch: epoch, commandId: 'role-e2e-1' } });
  check('POST collaboration/members/role changes role with CAS', role.status === 200 && role.json?.ok === true && role.json?.executed === true && role.json?.rosterRevision === rosterRev + 1, role);
  rosterRev = role.json.rosterRevision;
  const col1 = await call('GET', collab + '?teamId=' + teamId);
  check('GET collaboration shows dev-1 as reviewer', col1.status === 200 && JSON.stringify(col1.json?.members ?? []).includes('dev-1') && JSON.stringify(col1.json?.members ?? []).includes('reviewer'), col1);
  const bind = await call('POST', collab + '/members/session/bind?teamId=' + teamId, { body: { memberId: 'dev-1', sessionId: 'owner-session-b', descriptor: 'e2e', expectedRosterRevision: rosterRev, expectedLeaderEpoch: epoch, commandId: 'bind-e2e-1' } });
  check('POST collaboration/members/session/bind binds owner-session-b to dev-1', bind.status === 200 && bind.json?.ok === true && bind.json?.executed === true && bind.json?.rosterRevision === rosterRev + 1, bind);
  rosterRev = bind.json.rosterRevision;
  const memberRead = await call('POST', tools + '/dmt_list?teamId=' + teamId, { owner: 'b', body: { arguments: {}, commandId: 'mem-list-1' } });
  check('owner-tools via Node: bound reviewer(read) can dmt_list through real Host authority', memberRead.status === 200 && memberRead.json?.ok === true, memberRead);
  const memberWrite = await call('POST', tools + '/dmt_create?teamId=' + teamId, { owner: 'b', body: { commandId: 'mem-create-1', arguments: { title: 'Denied Member Task', weight: 2, kind: 'impl' } } });
  check('owner-tools via Node: bound reviewer cannot dmt_create (403 authority/forbidden)', memberWrite.status === 403 && ['forbidden', 'ROLE_FORBIDDEN'].includes(memberWrite.json?.error?.code ?? '') || memberWrite.status === 403, memberWrite);
  const unbind = await call('POST', collab + '/members/session/unbind?teamId=' + teamId, { body: { memberId: 'dev-1', sessionId: 'owner-session-b', expectedRosterRevision: rosterRev, expectedLeaderEpoch: epoch, commandId: 'unbind-e2e-1' } });
  check('POST collaboration/members/session/unbind unbinds session with CAS', unbind.status === 200 && unbind.json?.ok === true && unbind.json?.rosterRevision === rosterRev + 1, unbind);
  rosterRev = unbind.json.rosterRevision;
  const afterUnbind = await call('POST', tools + '/dmt_list?teamId=' + teamId, { owner: 'b', body: { arguments: {}, commandId: 'mem-list-2' } });
  check('owner-tools via Node: unbound owner session is forbidden after unbind', afterUnbind.status === 403 && afterUnbind.json?.error?.code === 'forbidden', afterUnbind);
  const perms = await call('POST', collab + '/roles/permissions?teamId=' + teamId, { body: { role: 'analyst', permissions: ['read'], expectedLeaderEpoch: epoch, commandId: 'perm-e2e-1' } });
  check('POST collaboration/roles/permissions reaches Host and returns roles', perms.status === 200 && perms.json?.ok === true && perms.json?.executed === true && Array.isArray(perms.json?.roles), perms);
  const col2 = await call('GET', collab + '?teamId=' + teamId);
  check('GET collaboration after role permissions reflects updated rosterRevision', col2.status === 200 && typeof col2.json?.rosterRevision === 'number', col2);
  rosterRev = col2.json.rosterRevision;
  const archive = await call('POST', collab + '/members/archive?teamId=' + teamId, { body: { memberId: 'dev-1', expectedRosterRevision: rosterRev, expectedLeaderEpoch: epoch, commandId: 'arch-e2e-1' } });
  check('POST collaboration/members/archive archives member with CAS', archive.status === 200 && archive.json?.ok === true && archive.json?.rosterRevision === rosterRev + 1, archive);

  // 5. owner-tools real read/write through Node proxy + real Host owner-proof authority
  const leadList0 = await call('POST', tools + '/dmt_list?teamId=' + teamId, { body: { arguments: {}, commandId: 'lead-list-0' } });
  check('owner-tools via Node: bound leader dmt_list reaches real Host', leadList0.status === 200 && leadList0.json?.ok === true, leadList0);
  const created = await call('POST', tools + '/dmt_create?teamId=' + teamId, { body: { commandId: 'lead-create-1', arguments: { title: 'Owner E2E Task', weight: 2, kind: 'impl' } } });
  check('owner-tools via Node: bound leader dmt_create writes through real Host', created.status === 200 && created.json?.ok === true, created);
  const listAfter = await call('POST', tools + '/dmt_list?teamId=' + teamId, { body: { arguments: {}, commandId: 'lead-list-1' } });
  check('owner-tools via Node: dmt_list after create includes new task', listAfter.status === 200 && listAfter.json?.ok === true && listAfter.text.includes('Owner E2E Task'), listAfter);
  const badConfirm = await call('POST', tools + '/dmt_purge?teamId=' + teamId, { body: { arguments: { days: 0 }, commandId: 'lead-purge-bad' } });
  check('owner-tools via Node: dmt_purge without confirmation passes through Host refusal (no Node auto-confirm)', badConfirm.json?.ok !== true && Boolean(badConfirm.json?.error?.code), badConfirm);
  const unknownTool = await call('POST', tools + '/dmt_export?teamId=' + teamId, { body: { arguments: {}, commandId: 'lead-export-1' } });
  check('owner-tools via Node: excluded dmt_export rejected at Node 403 without upstream', unknownTool.status === 403 && unknownTool.json?.error?.code === 'owner_tool_not_allowed', unknownTool);
  const strangerTool = await call('POST', tools + '/dmt_list?teamId=' + teamId, { owner: 'c', body: { arguments: {}, commandId: 'stranger-list-1' } });
  check('owner-tools via Node: unbound owner session forbidden', strangerTool.status === 403 && strangerTool.json?.error?.code === 'forbidden', strangerTool);
  const strangerSettingsWrite = await call('POST', settings + '/config?teamId=' + teamId, { owner: 'c', body: { expectedRevision: rev0 + 1, commandId: 'stranger-cfg-1', patch: { mode: 'x' } } });
  check('settings write by unbound owner session forbidden', strangerSettingsWrite.status === 403, strangerSettingsWrite);

  // 6. audit read only
  const diag = await call('GET', audit + '/diagnostics?teamId=' + teamId);
  check('GET audit/diagnostics reaches real Host and returns diagnostics shape', diag.status === 200 && diag.json?.teamId === teamId && typeof diag.json?.projectedEvents === 'number' && typeof diag.json?.revision === 'number', diag);
  const aq = await call('GET', audit + '/query?teamId=' + teamId + '&kind=finding&limit=10');
  check('GET audit/query reaches real Host with whitelisted query and returns page shape', aq.status === 200 && aq.json?.allowed === true && Array.isArray(aq.json?.items) && typeof aq.json?.limit === 'number', aq);
  const aqBad = await call('GET', audit + '/query?teamId=' + teamId + '&limit=not-a-number');
  check('GET audit/query invalid Host query returns Host error envelope unchanged', aqBad.status === 400 && aqBad.json?.error?.code === 'invalid_query', aqBad);

  // 7. Node-side security boundaries
  const evilOrigin = await call('GET', settings + '/config?teamId=' + teamId, { headers: { origin: 'http://evil.example' } });
  check('cross-origin rejected at Node', evilOrigin.status === 403 && evilOrigin.json?.error?.code === 'invalid_origin', evilOrigin);
  const noOrigin = await call('POST', settings + '/config?teamId=' + teamId, { body: cfgBody, sendOrigin: false });
  check('unsafe request without Origin rejected at Node', noOrigin.status === 403 && noOrigin.json?.error?.code === 'csrf_origin_required', noOrigin);
  const wrongType = await call('POST', settings + '/config?teamId=' + teamId, { body: cfgBody, contentType: 'text/plain' });
  check('non-JSON content type rejected at Node', wrongType.status === 415, wrongType);
  const traversal = await call('GET', settings + '/..%2fops/health?teamId=' + teamId);
  check('path traversal rejected at Node', traversal.status === 400 && traversal.json?.error?.code === 'invalid_path', traversal);
  const extraQuery = await call('GET', settings + '/config?teamId=' + teamId + '&extra=1');
  check('extra query on settings rejected at Node', extraQuery.status === 400 && extraQuery.json?.error?.code === 'invalid_query', extraQuery);
  const runtimePost = await call('POST', settings + '/runtime?teamId=' + teamId, { body: {} });
  check('unsupported POST settings/runtime rejected at Node 405 (no fake runtime toggle)', runtimePost.status === 405, runtimePost);
  const noOwner = await call('GET', settings + '/config?teamId=' + teamId, { owner: null });
  check('non-owner admission rejected at Node', noOwner.status === 403 && noOwner.text === 'forbidden', noOwner);
  const allText = checks.map(c => JSON.stringify(c.detail ?? '')).join('\n') + JSON.stringify(warnings);
  check('OwnerToken never appears in responses or warnings', !allText.includes(ownerToken));
  console.log(JSON.stringify({ ok: true, hostPort, checks, warnings, stderrTail: stderr.slice(-500) }, null, 2));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: String(error?.message ?? error), checks, warnings, stderrTail: stderr.slice(-1000), stdoutTail: stdout.slice(-1000) }, null, 2));
  process.exitCode = 1;
} finally {
  try { plugin?.state?.dispose?.(); } catch { /* cleanup */ }
  try { if (server) await new Promise(resolve => server.close(resolve)); } catch { /* cleanup */ }
  try { if (child.exitCode === null) child.kill(); } catch { /* cleanup */ }
  await sleep(150);
  try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* cleanup */ }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* cleanup */ }
}
