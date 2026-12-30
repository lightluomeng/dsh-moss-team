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
const defaultExe = path.join(repo, 'dotnet', 'src', 'Host', 'bin', 'Debug', 'net10.0', 'win-x64', 'DshMossTeam.Host.exe');
const exe = process.env.MOSS_TEAM_E2E_HOST_EXE || defaultExe;
if (!fs.existsSync(exe)) {
  console.error(JSON.stringify({ ok: false, skipped: true, reason: 'host executable missing', exe }));
  process.exit(2);
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-owner-bff-e2e-'));
fs.mkdirSync(path.join(root, 'workspace'), { recursive: true });
fs.mkdirSync(path.join(root, 'audit-spool'), { recursive: true });
const hostPort = await freePort();
const siloPort = await freePort();
const gatewayPort = await freePort();
const ownerToken = `owner-${crypto.randomBytes(18).toString('hex')}`;
const teamId = 'team-a';
const env = {
  ...process.env,
  MOSS_TEAM_PORT: String(hostPort),
  MOSS_TEAM_REGISTRY_PATH: path.join(root, 'registry.json'),
  MOSS_TEAM_WORKSPACE_ROOT: path.join(root, 'workspace'),
  MOSS_TEAM_TEAM_ID: teamId,
  MOSS_TEAM_OWNER_TOKEN: ownerToken,
  DshMossTeam__SiloPort: String(siloPort),
  DshMossTeam__GatewayPort: String(gatewayPort),
  DshMossTeam__AuditSpoolDirectory: path.join(root, 'audit-spool'),
  DshMossTeam__BackupDirectory: path.join(root, 'backups'),
};
const child = spawn(exe, [], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let stdout = '';
let stderr = '';
child.stdout.on('data', d => { stdout = (stdout + d.toString()).slice(-16000); });
child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-16000); });
const checks = [];
const check = (name, ok, detail = null) => {
  checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) throw new Error(`CHECK FAILED ${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail ?? '')}`);
};
const warnings = [];
let server;
let plugin;
try {
  const baseHost = `http://127.0.0.1:${hostPort}`;
  let ready = false;
  let lastHealth = '';
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`${baseHost}/health/ready`);
      lastHealth = `${r.status} ${await r.text()}`;
      if (r.ok) { ready = true; break; }
    } catch { /* not up yet */ }
    await sleep(250);
  }
  if (!ready) throw new Error(`host not ready exit=${child.exitCode} health=${lastHealth.slice(0, 500)} stdout=${stdout.slice(-4000)} stderr=${stderr.slice(-2000)}`);

  const routes = new Map();
  const webServer = {
    register(spec) {
      routes.set(spec.path, spec);
      return () => routes.delete(spec.path);
    },
  };
  const connection = {
    async admit(req) {
      const cookie = String(req.headers?.cookie ?? '');
      const m = /(?:^|;\s*)owner=([ab])(?:;|$)/.exec(cookie);
      if (!m) return { rejection: 401 };
      return { peer: { id: `owner-session-${m[1]}`, principal: { kind: 'owner' }, signal: { aborted: false } } };
    },
  };
  plugin = createOwnerBffPlugin({
    baseUrl: baseHost, ownerToken, panelToken: 'panel-not-used', adminToken: 'admin-not-used', adapterToken: 'adapter-not-used',
    allowedTeams: [teamId], connection, timeoutMs: 60000, onWarning: item => warnings.push(item),
  });
  await plugin.apply({ webServer, connection });
  server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    let route = routes.get(pathname);
    if (!route) {
      for (const [prefix, candidate] of routes) {
        if (candidate.kind === 'prefix' && (pathname === prefix || pathname.startsWith(prefix + '/'))) { route = candidate; break; }
      }
    }
    if (!route) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'not_found' } })); return; }
    try { await route.handler(req, res); }
    catch (error) { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'harness_proxy_failed' } })); } }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const nodePort = server.address().port;
  const baseNode = `http://127.0.0.1:${nodePort}`;
  const origin = baseNode;
  const call = async (method, suffix, { owner = 'a', body = undefined, headers = {} } = {}) => {
    const requestHeaders = { ...headers };
    if (owner !== null) requestHeaders.cookie = `owner=${owner}`;
    if (method !== 'GET') { requestHeaders.origin = origin; requestHeaders['content-type'] = requestHeaders['content-type'] ?? 'application/json'; }
    const response = await fetch(`${baseNode}${suffix}`, { method, headers: requestHeaders, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: response.status, text, json, headers: Object.fromEntries(response.headers.entries()) };
  };

  const health = await call('GET', `/moss-team/client/ops/health?teamId=${teamId}`);
  check('owner ops health reaches Host', health.status === 200 && health.json?.ok !== false, { status: health.status, body: health.text.slice(0, 200) });
  const inventory = await call('GET', `/moss-team/client/ops/inventory?teamId=${teamId}`, { owner: 'b' });
  check('second owner session ops inventory reaches Host', inventory.status === 200, { status: inventory.status });
  const nonOwner = await call('GET', `/moss-team/client/ops/health?teamId=${teamId}`, { owner: null });
  check('non-owner denied without target data', nonOwner.status === 403 && nonOwner.text === 'forbidden');
  const traversal = await call('GET', `/moss-team/client/ops/..%2fhealth?teamId=${teamId}`);
  check('path traversal rejected at Node', traversal.status === 400 && traversal.json?.error?.code === 'invalid_path');
  const crossOrigin = await call('GET', `/moss-team/client/ops/health?teamId=${teamId}`, { headers: { origin: 'http://evil.example' } });
  check('cross-origin rejected at Node', crossOrigin.status === 403 && crossOrigin.json?.error?.code === 'invalid_origin');

  const bootstrapBody = JSON.stringify({ arguments: { title: 'Owner E2E Board', weight: 3 }, commandId: 'boot-e2e' });
  const bootstrap = await call('POST', `/moss-team/client/bootstrap?teamId=${teamId}`, { body: bootstrapBody });
  check('owner unbound bootstrap creates board', bootstrap.status === 200 && bootstrap.json?.ok === true, { status: bootstrap.status, body: bootstrap.text.slice(0, 300) });
  const bootstrapAgain = await call('POST', `/moss-team/client/bootstrap?teamId=${teamId}`, { body: JSON.stringify({ arguments: { title: 'Again' }, commandId: 'boot-e2e-2' }) });
  check('repeated unbound bootstrap forwards Host idempotent result without Node rewriting', bootstrapAgain.status === 200 && bootstrapAgain.json?.ok === true && bootstrapAgain.json?.result?.data?.created === false, { status: bootstrapAgain.status, body: bootstrapAgain.text.slice(0, 260) });
  const forgedBootstrap = await call('POST', `/moss-team/client/bootstrap?teamId=${teamId}`, { owner: null, body: bootstrapBody });
  check('non-owner bootstrap denied', forgedBootstrap.status === 403 && forgedBootstrap.text === 'forbidden');

  const backup = await call('POST', `/moss-team/client/ops/backups?teamId=${teamId}`, { body: { backupId: 'e2e-backup-1', reason: 'owner e2e' } });
  check('owner backup mutation reaches TeamOps and reports executed', backup.status === 200 && backup.json?.ok === true && backup.json?.executed === true, { status: backup.status, body: backup.text.slice(0, 300) });
  const backups = await call('GET', `/moss-team/client/ops/backups?teamId=${teamId}`);
  check('owner backup list includes created backup', backups.status === 200 && backups.text.includes('e2e-backup-1'), { status: backups.status });
  const verify = await call('POST', `/moss-team/client/ops/backups/e2e-backup-1/verify?teamId=${teamId}`, { body: {} });
  check('owner backup verify returns Host result', verify.status === 200 && verify.json?.ok === true, { status: verify.status, body: verify.text.slice(0, 300) });
  const preview = await call('POST', `/moss-team/client/ops/restores/preview?teamId=${teamId}`, { body: { backupId: 'e2e-backup-1' } });
  check('owner restore preview returns Host result', preview.status === 200 && typeof preview.json?.canApply === 'boolean', { status: preview.status, body: preview.text.slice(0, 300) });
  const applyGuard = await call('POST', `/moss-team/client/ops/restores/apply?teamId=${teamId}`, { body: { backupId: 'e2e-backup-1' } });
  check('owner restore apply without confirm rejected by Host', applyGuard.status === 400 && applyGuard.json?.error?.code === 'restore_confirm_required', { status: applyGuard.status, body: applyGuard.text.slice(0, 200) });
  const exportResp = await call('POST', `/moss-team/client/ops/exports?teamId=${teamId}`, { body: { commandId: 'e2e-export-1', format: 'jsonl', maxRows: 10, maxBytes: 65536 } });
  check('owner export reaches Host (success or explicit Host refusal envelope)', [200, 400, 409, 501].includes(exportResp.status) && Boolean(exportResp.json?.ok || exportResp.json?.error?.code), { status: exportResp.status, body: exportResp.text.slice(0, 260) });
  const cleanup = await call('POST', `/moss-team/client/ops/cleanup?teamId=${teamId}`, { body: { mode: 'staging', staleAfterMs: 86400000 } });
  check('owner staging cleanup reaches Host', cleanup.status === 200 && cleanup.json?.ok === true && cleanup.json?.executed === true, { status: cleanup.status, body: cleanup.text.slice(0, 300) });
  const auditSink = await call('POST', `/moss-team/client/ops/backups?teamId=${teamId}`, { body: { backupId: 'e2e-backup-1', reason: 'duplicate' } });
  check('duplicate backup id returns Host already-exists without fake success', [409, 400].includes(auditSink.status) && auditSink.json?.ok !== true && Boolean(auditSink.json?.error?.code), { status: auditSink.status, body: auditSink.text.slice(0, 200) });

  const suggestions = await call('GET', `/moss-team/client/attachments/tag-suggestions?teamId=${teamId}&q=e&limit=10`);
  check('owner attachment tag suggestions allowed by Host A8 reader', suggestions.status === 200 && Array.isArray(suggestions.json?.items), { status: suggestions.status, body: suggestions.text.slice(0, 200) });
  const attachGet = await call('GET', `/moss-team/client/attachments/att-missing?teamId=${teamId}`);
  check('owner attachment detail reaches Host A8 and maps missing', attachGet.status === 404 && Boolean(attachGet.json?.error?.code || attachGet.json?.error?.http), { status: attachGet.status, body: attachGet.text.slice(0, 200) });
  const attachUpload = await call('POST', `/moss-team/client/attachments?teamId=${teamId}&commandId=att-e2e-1`, { body: { operation: 'upload', commandId: 'att-e2e-1', taskId: 'm1', name: 'e2e.txt', mime: 'text/plain', size: 5, contentBase64: 'aGVsbG8=' } });
  check('owner attachment write passes through Host A8 authorization result unchanged', attachUpload.status === 403 && attachUpload.json?.error?.retryable === false, { status: attachUpload.status, body: attachUpload.text.slice(0, 220) });
  const tagPatch = await call('PATCH', `/moss-team/client/attachments/att-missing/tags?teamId=${teamId}`, { body: { commandId: 'tag-e2e-1', tags: ['review'] } });
  check('owner attachment tag write reaches Host A8 and passes validation result unchanged', tagPatch.status === 409 && tagPatch.json?.error?.code === 'version_conflict', { status: tagPatch.status, body: tagPatch.text.slice(0, 220) });

  const allText = checks.map(c => JSON.stringify(c.detail ?? '')).join('\n');
  check('OwnerToken never appears in responses, warnings or node diagnostics', !allText.includes(ownerToken) && !JSON.stringify(warnings).includes(ownerToken));
  console.log(JSON.stringify({ ok: true, hostPort, nodePort, checks, warnings, stderrTail: stderr.slice(-500) }, null, 2));
} finally {
  try { plugin?.state?.dispose?.(); } catch { /* cleanup */ }
  try { if (server) await new Promise(resolve => server.close(resolve)); } catch { /* cleanup */ }
  try { if (child.exitCode === null) child.kill(); } catch { /* cleanup */ }
  await sleep(200);
  try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* cleanup */ }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* cleanup */ }
}
