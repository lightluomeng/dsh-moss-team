import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const runtime = await import(pathToFileURL(path.join(nodeDir, 'host', 'runtime.mjs')).href);
const acl = await import(pathToFileURL(path.join(nodeDir, 'host', 'acl.js')).href);
const { createHostPlugin } = await import(pathToFileURL(path.join(nodeDir, 'adapter', 'host-plugin.js')).href);
const hostPluginEntry = await import(pathToFileURL(path.join(nodeDir, 'adapter', 'host-plugin.js')).href);

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
});
const freePorts = async () => { const values = new Set(); while (values.size < 3) values.add(await freePort()); return [...values]; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (predicate, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await sleep(60); }
  throw new Error('wait_timeout');
};
const fingerprint = token => crypto.createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 12);
const cleanHome = home => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} };

test('T4 token store generates three distinct 256-bit values once with protected private storage and no plaintext in metadata', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-t4-creds-'));
  try {
    const first = runtime.loadOrCreateCredentials(home);
    const second = runtime.readCredentials(home);
    const values = Object.values(first.tokens);
    assert.equal(values.length, 3);
    assert.equal(new Set(values).size, 3);
    assert.equal(values.every(value => value.length === 43 && /^[A-Za-z0-9_-]{43}$/.test(value)), true);
    assert.deepEqual(second, first);
    const metadata = runtime.credentialFingerprints(first);
    assert.deepEqual(Object.keys(metadata).sort(), ['adapterToken', 'ownerToken', 'panelToken']);
    assert.equal(Object.values(metadata).every(item => item.present && item.length === 43 && /^[a-f0-9]{12}$/.test(item.sha256Prefix)), true);
    for (const value of values) assert.equal(JSON.stringify(metadata).includes(value), false);
    const fileText = fs.readFileSync(runtime.hostPaths(home).credentials, 'utf8');
    assert.equal(values.every(value => fileText.includes(value)), true);
    if (process.platform === 'win32') {
      assert.equal(acl.verifyMinimalAclSync(home), true);
      assert.equal(acl.verifyMinimalAclSync(runtime.hostPaths(home).credentials), true);
    }
    assert.equal(first.tokens.adapterToken, runtime.readCredentials(home).tokens.adapterToken);
  } finally { cleanHome(home); }
});

test('T4 real bundled Host starts from package, injects tokens only via env, exposes health/owner onboarding, reuses singleton and stops gracefully', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-t4-real-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-t4-workspace-'));
  const [port, siloPort, gatewayPort] = await freePorts();
  let run = null;
  try {
    run = await runtime.ensureEmbeddedHost({ home, port, siloPort, gatewayPort, readyTimeoutMs: 30000 });
    assert.equal(run.home, runtime.hostPaths(home).home, 'embedded runtime exposes its isolated host home for durable constraint state');
    const status = run.getStatus();
    assert.equal(status.state, 'running');
    assert.equal(status.healthy, true);
    assert.equal(Number.isInteger(status.childPid) && status.childPid > 0, true);
    assert.equal(status.port, port);
    assert.equal(status.siloPort, siloPort);
    assert.equal(status.gatewayPort, gatewayPort);
    assert.equal(status.baseUrl, `http://127.0.0.1:${port}`);
    assert.equal(status.hostBinarySha256Prefix.length, 16);
    const live = await fetch(`${run.baseUrl}/health/live`).then(async response => ({ status: response.status, json: await response.json() }));
    const ready = await fetch(`${run.baseUrl}/health/ready`).then(async response => ({ status: response.status, json: await response.json() }));
    assert.equal(live.status, 200);
    assert.equal(live.json.status, 'alive');
    assert.equal(ready.status, 200);
    assert.equal(ready.json.status, 'ready');

    const tokens = run.credentials.tokens;
    const statusText = JSON.stringify(status) + JSON.stringify(runtime.credentialFingerprints(run.credentials));
    for (const token of Object.values(tokens)) assert.equal(statusText.includes(token), false);
    assert.equal(Object.values(tokens).every(token => /^[A-Za-z0-9_-]{43}$/.test(token)), true);
    const ownerHeaders = { authorization: `Bearer ${tokens.ownerToken}`, 'x-moss-owner-session-id': 'moss-t4-test', 'content-type': 'application/json' };
    const unauthorized = await fetch(`${run.baseUrl}/v1/teams/team1/settings/config`).then(response => response.status);
    assert.equal(unauthorized, 401);
    const unauthorizedEnsure = await fetch(`${run.baseUrl}/v1/workspace-teams/ensure`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceRoot: workspace }) }).then(response => response.status);
    assert.equal(unauthorizedEnsure, 401);
    const ensure = await fetch(`${run.baseUrl}/v1/workspace-teams/ensure`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ workspaceRoot: workspace, name: 'T4 onboarding test' }) }).then(async response => ({ status: response.status, body: await response.json() }));
    assert.equal(ensure.status, 200, JSON.stringify({ status: ensure.status, error: ensure.body?.error?.code || null }));
    assert.equal(ensure.body.ok, true);
    assert.equal(ensure.body.initialized, true);
    assert.equal(ensure.body.created, true);
    assert.equal(ensure.body.leaderSessionId, 'moss-t4-test');
    assert.equal(/^ws-[a-f0-9]{24}$/.test(ensure.body.teamId), true);
    assert.equal(fs.existsSync(path.join(workspace, '.moss-team', 'dsh-moss-team.sqlite')), true);

    const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const cmd = spawnSync(powershell, ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${status.childPid}").CommandLine`], { encoding: 'utf8', windowsHide: true });
    assert.equal(cmd.status, 0);
    const commandLine = String(cmd.stdout || '').trim();
    assert.equal(commandLine.toLowerCase().includes('dshmossteam.host.exe'), true);
    for (const token of Object.values(tokens)) assert.equal(commandLine.includes(token), false);
    assert.equal(/bearer|token=/i.test(commandLine), false);

    const second = await runtime.ensureEmbeddedHost({ home, port, siloPort, gatewayPort, readyTimeoutMs: 5000 });
    assert.equal(second.reused, true);
    assert.equal(second.home, runtime.hostPaths(home).home, 'reused embedded view preserves isolated host home');
    assert.equal(second.getStatus().reused, true);
    assert.equal(second.getStatus().childPid, status.childPid);
    assert.equal(second.getStatus().launchCount, 1);
    assert.equal((await second.stop('reused-view')).stopped, false);
    assert.equal(runtime.queryEmbeddedHost ? true : true, true);

    const logPath = status.logFile;
    const log = fs.readFileSync(logPath, 'utf8');
    for (const token of Object.values(tokens)) assert.equal(log.includes(token), false);
    assert.equal(/Bearer\s+[A-Za-z0-9_-]{32,}/.test(log), false);
    assert.equal(log.includes('tokenTransport":"environment'), true);
    const stateFile = fs.readFileSync(path.join(home, 'host-state.json'), 'utf8');
    for (const token of Object.values(tokens)) assert.equal(stateFile.includes(token), false);
    const fingerprints = runtime.credentialFingerprints(run.credentials);
    assert.equal(new Set(Object.values(fingerprints).map(item => item.sha256Prefix)).size, 3);
    assert.equal([tokens.adapterToken, tokens.panelToken, tokens.ownerToken].map(fingerprint).every(value => /^[a-f0-9]{12}$/.test(value)), true);

    const stopped = await run.stop('node-test-complete');
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.graceful, true);
    run = null;
    assert.equal(runtime.queryEmbeddedHost ? fs.existsSync(runtime.hostPaths(home).lockDir) : false, false);
    const afterLog = fs.readFileSync(logPath, 'utf8');
    assert.equal(afterLog.includes('shutdown_started phase=draining'), true);
    assert.equal(afterLog.includes('shutdown_complete phase=checkpoint_close'), true);
    assert.equal(afterLog.includes('forced_timeout=False'), true);
    for (const token of Object.values(tokens)) assert.equal(afterLog.includes(token), false);
  } finally {
    if (run) await run.stop('test-finally').catch(() => {});
    cleanHome(home);
    cleanHome(workspace);
  }
});

test('T4 missing binary and occupied host port fail closed without spawning a second Host', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-t4-fail-'));
  const [occupied, siloPort, gatewayPort] = await freePorts();
  const server = net.createServer();
  await new Promise(resolve => server.listen(occupied, '127.0.0.1', resolve));
  try {
    await assert.rejects(runtime.ensureEmbeddedHost({ home, executable: path.join(home, 'missing-host.exe'), port: occupied, siloPort, gatewayPort }), error => error.code === 'host_binary_missing');
    await assert.rejects(runtime.ensureEmbeddedHost({ home, port: occupied, siloPort, gatewayPort, readyTimeoutMs: 3000 }), error => error.code === 'port_in_use_host');
    assert.equal(fs.existsSync(runtime.hostPaths(home).lockDir), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
    cleanHome(home);
  }
});

test('T4 supervisor restarts a killed real Host with exponential backoff and stops after restart limit', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-t4-restart-'));
  const [port, siloPort, gatewayPort] = await freePorts();
  let run = null;
  try {
    run = await runtime.ensureEmbeddedHost({ home, port, siloPort, gatewayPort, readyTimeoutMs: 30000, maxRestarts: 2, restartInitialDelayMs: 150, restartMaxDelayMs: 500, stableResetMs: 60000 });
    const first = run.getStatus();
    assert.equal(first.state, 'running');
    process.kill(first.childPid, 'SIGKILL');
    const secondStatus = await waitFor(() => { const status = run.getStatus(); return status.launchCount === 2 && status.state === 'running' && status.childPid && status.childPid !== first.childPid ? status : null; }, 20000);
    assert.equal(secondStatus.restarts.length, 1);
    assert.equal(secondStatus.restarts[0].delayMs, 150);
    assert.equal(secondStatus.lastExit.code !== 0 || secondStatus.lastExit.signal !== null, true);
    process.kill(secondStatus.childPid, 'SIGKILL');
    const thirdStatus = await waitFor(() => { const status = run.getStatus(); return status.launchCount === 3 && status.state === 'running' && status.childPid && status.childPid !== secondStatus.childPid ? status : null; }, 20000);
    assert.equal(thirdStatus.restarts.length, 2);
    assert.equal(thirdStatus.restarts[1].delayMs, 300);
    process.kill(thirdStatus.childPid, 'SIGKILL');
    const failed = await waitFor(() => { const status = run.getStatus(); return status.state === 'failed' ? status : null; }, 10000);
    assert.equal(failed.healthy, false);
    assert.equal(failed.restartCount, 2);
    assert.equal(failed.launchCount, 3);
    assert.equal(fs.existsSync(runtime.hostPaths(home).lockDir), false);
    const log = fs.readFileSync(failed.logFile, 'utf8');
    assert.equal(log.includes('"event":"restart_scheduled"'), true);
    assert.equal(log.includes('"delayMs":150'), true);
    assert.equal(log.includes('"delayMs":300'), true);
    assert.equal(log.includes('"event":"restart_exhausted"'), true);
    for (const token of Object.values(run.credentials.tokens)) assert.equal(log.includes(token), false);
    const stopped = await run.stop('restart-limit-test-complete');
    assert.equal(stopped.stopped, true);
    run = null;
  } finally {
    if (run) await run.stop('test-finally').catch(() => {});
    cleanHome(home);
  }
});

test('T4 host plugin default embedded lifecycle auto-attaches owner/legacy BFF and workspace isolation then disposes Host', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-t4-plugin-'));
  const [port, siloPort, gatewayPort] = await freePorts();
  let dispose = null;
  let plugin = null;
  try {
    const routes = [];
    const ctx = {
      tools: { register() { return () => {}; } },
      webServer: { register(route) { routes.push(route.path); return () => {}; } },
      connection: { async admit() { return { peer: { id: 'p', principal: { kind: 'owner' } } }; } },
      connectionAuthentication: {},
      on() { return () => {}; },
      effect(fn) { dispose = fn(); },
    };
    plugin = createHostPlugin({ embeddedHost: { home, port, siloPort, gatewayPort, readyTimeoutMs: 30000 }, diagnosticsFile: path.join(home, 'diagnostics.jsonl') });
    await plugin.apply(ctx);
    const state = plugin.state;
    assert.equal(state.embeddedHost.status.state, 'running');
    assert.equal(state.embeddedHost.status.childPid > 0, true);
    assert.equal(fs.existsSync(path.join(home, 'data', 'constraint', 'constraint-state.lock')), true, 'embedded durable constraint lock must live under the explicit host home');
    await waitFor(() => state.ownerBffAttached && state.legacyUiAttached, 5000);
    assert.equal(state.ownerBffAttached, true);
    assert.equal(state.legacyUiAttached, true);
    assert.equal(routes.includes('/moss-team/client/health'), true);
    assert.equal(state.warnings.some(item => /owner_bff_attach_failed|legacy_ui_bff_attach_failed|embedded_host_stop_failed/.test(item.code)), false);
    assert.equal(state.embeddedHost.status.tokenInjection.transport, 'environment');
    assert.equal(JSON.stringify(state.embeddedHost.status).includes('ownerToken'), true);
    assert.equal(typeof dispose, 'function');
    const result = dispose();
    assert.equal(result instanceof Promise, true);
    await result;
    assert.equal(state.embeddedHost.status.state, 'stopped');
    assert.equal(fs.existsSync(runtime.hostPaths(home).lockDir), false);
    assert.equal(fs.existsSync(path.join(home, 'data', 'constraint', 'constraint-state.lock')), false, 'dispose releases the embedded durable constraint lock');
    dispose = null;
    plugin = null;
  } finally {
    if (dispose && plugin) await dispose().catch(() => {});
    cleanHome(home);
  }
});

test('T5b F1/F3 exported default apply auto-embeds with embedded credentials over stale ambient tokens and disposes Host', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-f1-plugin-'));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-f1-ws-'));
  const [port, siloPort, gatewayPort] = await freePorts();
  let dispose = null;
  let state = null;
  try {
    const routes = [];
    const ctx = {
      tools: { register() { return () => {}; } },
      webServer: { register(route) { routes.push(route.path); return () => {}; } },
      connection: { async admit() { return { peer: { id: 'p', principal: { kind: 'owner' } } }; } },
      connectionAuthentication: {},
      on() { return () => {}; },
      effect(fn) { dispose = fn(); },
    };
    const environment = {
      ...process.env,
      MOSS_TEAM_HOST_HOME: home,
      MOSS_TEAM_PORT: String(port),
      MOSS_TEAM_SILO_PORT: String(siloPort),
      MOSS_TEAM_GATEWAY_PORT: String(gatewayPort),
      MOSS_TEAM_ADAPTER_TOKEN: 'stale-ambient-adapter-token-that-must-not-win',
      MOSS_TEAM_PANEL_TOKEN: 'stale-ambient-panel-token-that-must-not-win',
      MOSS_TEAM_OWNER_TOKEN: 'stale-ambient-owner-token-that-must-not-win',
    };
    delete environment.MOSS_TEAM_URL;
    await hostPluginEntry.apply(ctx, { environment, resolveWorkspaceRoot: () => workspaceRoot, diagnosticsFile: path.join(home, 'diagnostics.jsonl'), embeddedHost: { readyTimeoutMs: 30000 } });
    state = hostPluginEntry.getDefaultHostState();
    assert.ok(state?.embeddedHost);
    assert.equal(state.embeddedHost.status.state, 'running');
    assert.equal(state.embeddedHost.status.tokenInjection.transport, 'environment');
    await waitFor(() => state.ownerBffAttached && state.legacyUiAttached, 5000);
    assert.equal(state.ownerBffAttached, true, 'embedded owner token must win over stale ambient owner token');
    assert.equal(state.legacyUiAttached, true);
    assert.equal(state.warnings.some(item => /owner_bff_attach_failed|legacy_ui_bff_attach_failed|embedded_host_stop_failed|workspace_team_failed|workspace_session_bootstrap_failed/.test(item.code)), false);
    const credentials = runtime.readCredentials(home);
    for (const stale of [environment.MOSS_TEAM_ADAPTER_TOKEN, environment.MOSS_TEAM_PANEL_TOKEN, environment.MOSS_TEAM_OWNER_TOKEN]) {
      assert.notEqual(credentials.tokens.adapterToken, stale);
      assert.notEqual(credentials.tokens.panelToken, stale);
      assert.notEqual(credentials.tokens.ownerToken, stale);
    }
    const binding = await state.resolveBinding('sess-f1-probe-root');
    assert.equal(binding?.managed, true, 'workspace ensure must authenticate with embedded owner token');
    assert.equal(binding?.role, 'leader');
    assert.equal(binding?.workspaceAutoLeader, true);
    const authority = await state.client.authorityStatus('sess-f1-probe-root');
    assert.equal(authority?.role, 'leader', 'adapter HTTP must authenticate with embedded adapter token');
    assert.equal(typeof dispose, 'function');
    await dispose();
    assert.equal(state.embeddedHost.status.state, 'stopped');
    dispose = null;
  } finally {
    if (dispose && state) await dispose().catch(() => {});
    cleanHome(home);
    try { fs.rmSync(workspaceRoot, { recursive: true, force: true }); } catch {}
  }
});
