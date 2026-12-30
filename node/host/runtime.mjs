import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { applyMinimalAclSync, verifyMinimalAclSync } from './acl.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));

export const HOST_BINARY_RELATIVE = 'host/win-x64/DshMossTeam.Host.exe';
const FRAMEWORK_PACKAGE_NAME = '@550w/dsh-moss-team-framework-win32-x64';
export const HOST_DEFAULTS = Object.freeze({
  bindAddress: '127.0.0.1',
  port: 39410,
  siloPort: 11111,
  gatewayPort: 30000,
  readyTimeoutMs: 30000,
  stopTimeoutMs: 15000,
  healthPollMs: 100,
  requestTimeoutMs: 1000,
  maxRestarts: 3,
  restartInitialDelayMs: 250,
  restartMaxDelayMs: 4000,
  stableResetMs: 60000,
  maxLogBytes: 5 * 1024 * 1024,
});
const TOKEN_FIELDS = Object.freeze(['adapterToken', 'panelToken', 'ownerToken']);
const activeRuntimes = new Map();
const pendingStarts = new Map();

function errorWithCode(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function integerOption(value, fallback, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw errorWithCode(`invalid_${name}`, `invalid ${name}`);
  return parsed;
}

function portOption(value, fallback, name) {
  return integerOption(value, fallback, name, { min: 1, max: 65535 });
}

function envValue(environment, key) {
  if (!environment) return undefined;
  const exact = environment[key];
  if (exact !== undefined) return exact;
  const found = Object.keys(environment).find(name => name.toLowerCase() === key.toLowerCase());
  return found === undefined ? undefined : environment[found];
}

export function defaultHostHome(environment = process.env) {
  const override = envValue(environment, 'MOSS_TEAM_HOST_HOME') || envValue(environment, 'MOSS_TEAM_DATA_DIR');
  return path.resolve(override || path.join(os.homedir(), '.dsh', 'moss-team', 'host'));
}

export function hostPaths(home = defaultHostHome(), environment = process.env) {
  const root = path.resolve(home);
  return {
    home: root,
    dshHome: path.resolve(envValue(environment, 'DSH_HOME') || path.join(os.homedir(), '.dsh')),
    credentials: path.join(root, 'credentials.json'),
    lockDir: path.join(root, 'host.lock'),
    stateFile: path.join(root, 'host-state.json'),
    logDir: path.join(root, 'logs'),
    logFile: path.join(root, 'logs', 'host.log'),
    dataDir: path.join(root, 'data'),
    registry: path.join(root, 'data', 'teams.json'),
    backups: path.join(root, 'data', 'backups'),
    workspaceCache: path.join(root, 'data', 'workspace-teams.json'),
  };
}

function atomicWrite(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', mode, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
  }
}

function writeJsonAtomic(file, value, mode = 0o600) {
  atomicWrite(file, JSON.stringify(value, null, 2) + '\n', mode);
}

function protectDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    applyMinimalAclSync(directory, { directory: true, userRights: 'M' });
    verifyMinimalAclSync(directory);
  }
}

function fileSha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function verifyManifestFiles(rootDir, manifest, code) {
  for (const entry of manifest.files ?? []) {
    const full = path.join(rootDir, ...entry.path.split('/'));
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw errorWithCode(code, `missing ${entry.path}`);
    const raw = fs.readFileSync(full);
    if (raw.length !== entry.bytes || crypto.createHash('sha256').update(raw).digest('hex') !== entry.sha256) throw errorWithCode(code, `hash mismatch ${entry.path}`);
  }
}

function resolveFrameworkPackageDir(environment) {
  const override = envValue(environment, 'MOSS_TEAM_FRAMEWORK_PACKAGE_DIR');
  if (typeof override === 'string' && override) return path.resolve(override);
  try {
    return path.dirname(createRequire(import.meta.url).resolve(FRAMEWORK_PACKAGE_NAME + '/package.json'));
  } catch {
    const localFramework = path.join(packageRoot, 'framework', 'win32-x64');
    if (fs.existsSync(path.join(localFramework, 'framework-manifest.json'))) return localFramework;
    throw errorWithCode('host_framework_missing', `missing ${FRAMEWORK_PACKAGE_NAME}; install the win32-x64 framework package with the plugin`);
  }
}

function prepareMergedHost(paths, environment) {
  const appManifestPath = path.join(packageRoot, 'host', 'host-build.manifest.json');
  if (!fs.existsSync(appManifestPath)) throw errorWithCode('host_build_manifest_missing', 'missing host-build.manifest.json');
  const appManifest = JSON.parse(fs.readFileSync(appManifestPath, 'utf8'));
  const frameworkPackageDir = resolveFrameworkPackageDir(environment);
  const frameworkManifestPath = path.join(frameworkPackageDir, 'framework-manifest.json');
  if (!fs.existsSync(frameworkManifestPath)) throw errorWithCode('host_framework_incomplete', `missing framework-manifest.json in ${frameworkPackageDir}`);
  const frameworkManifest = JSON.parse(fs.readFileSync(frameworkManifestPath, 'utf8'));
  const expectedFramework = appManifest.framework ?? {};
  if (frameworkManifest.schema !== 'moss-team-host-framework/v1' || frameworkManifest.runtimeIdentifier !== 'win-x64' || frameworkManifest.package !== expectedFramework.package || frameworkManifest.version !== expectedFramework.version) {
    throw errorWithCode('host_framework_mismatch', `framework ${frameworkManifest.package}@${frameworkManifest.version} does not match ${expectedFramework.package}@${expectedFramework.version}`);
  }
  const appDir = path.join(packageRoot, 'host', 'win-x64');
  const frameworkHostDir = path.join(frameworkPackageDir, 'host', 'win-x64');
  const mergedDir = path.join(paths.home, 'runtime', 'win-x64', `${packageJson.version}-${frameworkManifest.version}`);
  const markerPath = path.join(mergedDir, 'merged.manifest.json');
  const expectedMarker = JSON.stringify({
    appVersion: packageJson.version,
    appManifestSha256: fileSha256(appManifestPath),
    frameworkPackage: frameworkManifest.package,
    frameworkVersion: frameworkManifest.version,
    frameworkManifestSha256: fileSha256(frameworkManifestPath),
  });
  const binaryPath = path.join(mergedDir, 'DshMossTeam.Host.exe');
  let ready = false;
  try {
    ready = fs.existsSync(markerPath) && fs.readFileSync(markerPath, 'utf8') === expectedMarker && fs.existsSync(binaryPath);
  } catch {}
  if (!ready) {
    verifyManifestFiles(appDir, appManifest, 'host_app_integrity_failed');
    verifyManifestFiles(frameworkHostDir, frameworkManifest, 'host_framework_integrity_failed');
    fs.mkdirSync(path.dirname(mergedDir), { recursive: true });
    const tempDir = `${mergedDir}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.mkdirSync(tempDir, { recursive: true });
    try {
      for (const sourceDir of [frameworkHostDir, appDir]) {
        for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
          fs.cpSync(path.join(sourceDir, entry.name), path.join(tempDir, entry.name), { recursive: true, force: true });
        }
      }
      fs.writeFileSync(path.join(tempDir, 'merged.manifest.json'), expectedMarker);
      if (fs.existsSync(mergedDir)) fs.rmSync(mergedDir, { recursive: true, force: true });
      fs.renameSync(tempDir, mergedDir);
    } catch (error) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      throw error;
    }
  }
  if (!fs.existsSync(binaryPath)) throw errorWithCode('host_binary_missing', 'missing merged Host executable');
  return binaryPath;
}

function validateCredentials(document) {
  if (!document || typeof document !== 'object' || document.version !== 1 || !document.tokens || typeof document.tokens !== 'object') throw errorWithCode('credentials_invalid', 'credentials file invalid');
  const tokens = {};
  for (const field of TOKEN_FIELDS) {
    const value = document.tokens[field];
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,}$/.test(value)) throw errorWithCode(`credentials_invalid_${field}`, 'credential field invalid');
    tokens[field] = value;
  }
  if (new Set(Object.values(tokens)).size !== TOKEN_FIELDS.length) throw errorWithCode('credentials_not_distinct', 'credential fields must be distinct');
  return { version: 1, createdAt: document.createdAt || new Date().toISOString(), tokens };
}

function protectCredentialFile(file) {
  fs.chmodSync(file, 0o600);
  if (process.platform === 'win32') {
    applyMinimalAclSync(file, { directory: false, userRights: 'F' });
    verifyMinimalAclSync(file);
  }
}

export function readCredentials(home, { environment = process.env, verifyAcl = true } = {}) {
  const paths = hostPaths(home, environment);
  if (!fs.existsSync(paths.credentials)) throw errorWithCode('credentials_missing', 'credentials missing');
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(paths.credentials, 'utf8')); } catch { throw errorWithCode('credentials_invalid', 'credentials JSON invalid'); }
  const credentials = validateCredentials(parsed);
  fs.chmodSync(paths.credentials, 0o600);
  if (verifyAcl && process.platform === 'win32') verifyMinimalAclSync(paths.credentials);
  return credentials;
}

export function loadOrCreateCredentials(home, { environment = process.env } = {}) {
  const paths = hostPaths(home, environment);
  protectDirectory(paths.home);
  if (fs.existsSync(paths.credentials)) {
    if (process.platform === 'win32') {
      try { verifyMinimalAclSync(paths.credentials); } catch { applyMinimalAclSync(paths.credentials, { directory: false, userRights: 'F' }); verifyMinimalAclSync(paths.credentials); }
    }
    fs.chmodSync(paths.credentials, 0o600);
    return readCredentials(home, { environment });
  }
  protectDirectory(path.dirname(paths.credentials));
  const tokens = Object.fromEntries(TOKEN_FIELDS.map(field => [field, crypto.randomBytes(32).toString('base64url')]));
  const document = { version: 1, createdAt: new Date().toISOString(), tokens };
  const temp = `${paths.credentials}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    protectCredentialFile(temp);
    fs.renameSync(temp, paths.credentials);
    protectCredentialFile(paths.credentials);
  } finally {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
  }
  return readCredentials(home, { environment });
}

export function tokenFingerprint(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

export function credentialFingerprints(credentials) {
  const result = {};
  for (const field of TOKEN_FIELDS) {
    const hash = tokenFingerprint(credentials.tokens[field]);
    result[field] = { present: true, length: credentials.tokens[field].length, sha256Prefix: hash.slice(0, 12) };
  }
  return result;
}

function redact(text, secrets) {
  let output = String(text);
  for (const secret of secrets) if (secret) output = output.split(secret).join('[REDACTED]');
  return output
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{16,}/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|access_token)=)[^&\s]+/gi, '$1[REDACTED]');
}

class RedactingLog {
  constructor(file, secrets, maxBytes) {
    this.file = file;
    this.secrets = Object.values(secrets).filter(Boolean);
    this.maxBytes = maxBytes;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (process.platform === 'win32') {
      applyMinimalAclSync(path.dirname(file), { directory: true, userRights: 'M' });
      verifyMinimalAclSync(path.dirname(file));
    }
  }

  rotateIfNeeded() {
    try {
      if (fs.existsSync(this.file) && fs.statSync(this.file).size > this.maxBytes) {
        const old = `${this.file}.1`;
        try { if (fs.existsSync(old)) fs.unlinkSync(old); } catch {}
        fs.renameSync(this.file, old);
      }
    } catch {}
  }

  writeRaw(line) {
    fs.appendFileSync(this.file, redact(line, this.secrets) + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  event(type, details = {}) {
    this.writeRaw(JSON.stringify({ at: new Date().toISOString(), event: type, ...details }));
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function portInUse(port, host = '127.0.0.1', timeoutMs = 350) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = value => { if (settled) return; settled = true; socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestJson(url, { method = 'GET', headers = {}, body = undefined, timeoutMs = 1500 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method, headers, body, signal: controller.signal });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { ok: response.ok, status: response.status, json };
  } catch (error) {
    return { ok: false, status: 0, error: error?.name || 'fetch_failed', json: null };
  } finally {
    clearTimeout(timer);
  }
}

function publicSupervisorOptions(options, environment) {
  const env = key => envValue(environment, key);
  const maxRestarts = integerOption(options.maxRestarts ?? env('MOSS_TEAM_HOST_MAX_RESTARTS'), HOST_DEFAULTS.maxRestarts, 'max_restarts', { max: 100 });
  return {
    port: portOption(options.port ?? env('MOSS_TEAM_PORT'), HOST_DEFAULTS.port, 'port'),
    siloPort: portOption(options.siloPort ?? env('MOSS_TEAM_SILO_PORT'), HOST_DEFAULTS.siloPort, 'silo_port'),
    gatewayPort: portOption(options.gatewayPort ?? env('MOSS_TEAM_GATEWAY_PORT'), HOST_DEFAULTS.gatewayPort, 'gateway_port'),
    readyTimeoutMs: integerOption(options.readyTimeoutMs ?? env('MOSS_TEAM_HOST_READY_TIMEOUT_MS'), HOST_DEFAULTS.readyTimeoutMs, 'ready_timeout_ms', { min: 100, max: 300000 }),
    stopTimeoutMs: integerOption(options.stopTimeoutMs ?? env('MOSS_TEAM_HOST_STOP_TIMEOUT_MS'), HOST_DEFAULTS.stopTimeoutMs, 'stop_timeout_ms', { min: 100, max: 120000 }),
    healthPollMs: integerOption(options.healthPollMs, HOST_DEFAULTS.healthPollMs, 'health_poll_ms', { min: 20, max: 10000 }),
    requestTimeoutMs: integerOption(options.requestTimeoutMs, HOST_DEFAULTS.requestTimeoutMs, 'request_timeout_ms', { min: 50, max: 10000 }),
    maxRestarts,
    restartInitialDelayMs: integerOption(options.restartInitialDelayMs ?? env('MOSS_TEAM_HOST_RESTART_BASE_MS'), HOST_DEFAULTS.restartInitialDelayMs, 'restart_initial_delay_ms', { min: 10, max: 60000 }),
    restartMaxDelayMs: integerOption(options.restartMaxDelayMs ?? env('MOSS_TEAM_HOST_RESTART_MAX_MS'), HOST_DEFAULTS.restartMaxDelayMs, 'restart_max_delay_ms', { min: 10, max: 120000 }),
    stableResetMs: integerOption(options.stableResetMs, HOST_DEFAULTS.stableResetMs, 'stable_reset_ms', { min: 100, max: 86400000 }),
    maxLogBytes: integerOption(options.maxLogBytes, HOST_DEFAULTS.maxLogBytes, 'max_log_bytes', { min: 1024, max: 1073741824 }),
  };
}

function readOwnerFile(lockDir) {
  try { return JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8')); } catch { return null; }
}

async function acquireOwnerLock(lockDir, initialOwner) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      fs.mkdirSync(lockDir);
      const owner = { schema: 'moss-team-host-lock/v1', ...initialOwner, state: 'starting', startedAt: new Date().toISOString() };
      writeJsonAtomic(path.join(lockDir, 'owner.json'), owner);
      return { acquired: true, owner };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw normalizeFsError(error);
      let existing = readOwnerFile(lockDir);
      if (!existing) {
        await delay(40);
        existing = readOwnerFile(lockDir);
        if (!existing && fs.existsSync(lockDir)) {
          try { fs.rmdirSync(lockDir); } catch {}
          continue;
        }
      }
      if (existing && existing.schema === 'moss-team-host-lock/v1' && isPidAlive(existing.supervisorPid)) return { acquired: false, existing };
      const stale = `${lockDir}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      try { fs.renameSync(lockDir, stale); } catch { await delay(25); continue; }
      try { fs.rmSync(stale, { recursive: true, force: true }); } catch {}
    }
  }
  throw errorWithCode('host_lock_unavailable', 'host lock unavailable');
}

function normalizeFsError(error) {
  const wrapped = errorWithCode(error?.code || 'host_fs_error', error?.message || 'host fs error');
  wrapped.cause = error;
  return wrapped;
}

function createReuseView(runtime, reused) {
  const view = {
    reused,
    baseUrl: runtime.baseUrl,
    port: runtime.port,
    workspaceCacheFile: runtime.workspaceCacheFile,
    dshHome: runtime.dshHome,
    home: runtime.home,
    credentials: runtime.credentials,
    getStatus: () => ({ ...runtime.getStatus(), reused }),
    stop: async () => ({ stopped: false, reused: true, reason: 'not_owner' }),
  };
  Object.defineProperty(view, 'credentials', { value: runtime.credentials, enumerable: false, writable: false });
  return view;
}

async function readExistingCredentials(home, environment, timeoutMs) {
  const paths = hostPaths(home, environment);
  const deadline = Date.now() + Math.min(timeoutMs, 5000);
  while (!fs.existsSync(paths.credentials) && Date.now() < deadline) await delay(40);
  return readCredentials(home, { environment });
}

async function reuseExisting(owner, home, environment, options) {
  const baseUrl = `http://127.0.0.1:${owner.port}`;
  const exit = owner.state === 'failed';
  if (exit) throw errorWithCode('existing_host_failed', 'existing host supervisor failed');
  const deadline = Date.now() + options.readyTimeoutMs;
  let credentials = null;
  while (Date.now() < deadline) {
    const latest = readOwnerFile(path.join(hostPaths(home, environment).lockDir));
    if (!latest || !isPidAlive(latest.supervisorPid)) throw errorWithCode('existing_host_gone', 'existing host supervisor exited');
    if (latest.state === 'failed') throw errorWithCode('existing_host_failed', 'existing host supervisor failed');
    if (!credentials) {
      try { credentials = await readExistingCredentials(home, environment, Math.max(100, deadline - Date.now())); } catch (error) { if (error?.code === 'credentials_invalid') throw error; }
    }
    if (credentials) {
      const probe = await requestJson(`${baseUrl}/health/ready`, { timeoutMs: options.requestTimeoutMs });
      if (probe.ok && probe.json?.status === 'ready') {
        const runtime = {
          reused: true, baseUrl, port: latest.port, credentials,
          workspaceCacheFile: hostPaths(home, environment).workspaceCache, dshHome: hostPaths(home, environment).dshHome,
          getStatus: () => ({ ...latest, reused: true, healthy: true, state: 'running' }),
          stop: async () => ({ stopped: false, reused: true, reason: 'not_owner' }),
        };
        return createReuseView(runtime, true);
      }
    }
    await delay(Math.max(options.healthPollMs, 80));
  }
  throw errorWithCode('existing_host_unavailable', 'existing host did not become ready');
}

async function startPrimary(options, environment) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw errorWithCode('unsupported_platform', 'bundled Host requires win32-x64');
  if (options.bindAddress !== undefined && !['127.0.0.1', '::1'].includes(options.bindAddress)) throw errorWithCode('invalid_bind_address', 'host bind address must be loopback');
  const bindAddress = '127.0.0.1';
  const home = path.resolve(options.home || defaultHostHome(environment));
  const paths = hostPaths(home, environment);
  const binary = options.executable ? path.resolve(options.executable) : prepareMergedHost(paths, environment);
  if (!fs.existsSync(binary) || !fs.statSync(binary).isFile()) throw errorWithCode('host_binary_missing', 'missing merged Host executable');
  const supervisor = publicSupervisorOptions(options, environment);
  if (new Set([supervisor.port, supervisor.siloPort, supervisor.gatewayPort]).size !== 3) throw errorWithCode('invalid_port_set', 'host/silo/gateway ports must be distinct');
  protectDirectory(paths.home);
  protectDirectory(paths.dataDir);
  protectDirectory(paths.backups);
  const lockId = crypto.randomBytes(16).toString('hex');
  const initialOwner = {
    lockId, supervisorPid: process.pid, supervisorStartMs: Date.now() - Math.round(process.uptime() * 1000), supervisorPpid: process.ppid || null,
    childPid: null, port: supervisor.port, siloPort: supervisor.siloPort, gatewayPort: supervisor.gatewayPort,
    baseUrl: `http://${bindAddress}:${supervisor.port}`, home, packageVersion: packageJson.version,
  };
  const lock = await acquireOwnerLock(paths.lockDir, initialOwner);
  if (!lock.acquired) return reuseExisting(lock.existing, home, environment, supervisor);

  let lockOwned = true;
  let credentials;
  try { credentials = loadOrCreateCredentials(home, { environment }); }
  catch (error) { try { fs.rmSync(paths.lockDir, { recursive: true, force: true }); } catch {} lockOwned = false; throw error; }
  const tokens = credentials.tokens;
  const log = new RedactingLog(paths.logFile, tokens, supervisor.maxLogBytes);
  log.rotateIfNeeded();
  const binarySha256 = crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex');
  const baseUrl = initialOwner.baseUrl;
  const state = {
    state: 'starting', healthy: false, childPid: null, supervisorPid: process.pid, port: supervisor.port, siloPort: supervisor.siloPort, gatewayPort: supervisor.gatewayPort,
    baseUrl, home, packageVersion: packageJson.version, hostBinarySha256Prefix: binarySha256.slice(0, 16), launchedAt: new Date().toISOString(), readyAt: null, stoppedAt: null,
    launchCount: 0, restartCount: 0, totalRestarts: 0, restarts: [], lastExit: null, lastProbeAt: null, lastProbeStatus: null, reused: false, logFile: paths.logFile,
  };
  let currentChild = null;
  let currentGeneration = 0;
  let stopping = false;
  let stopPromise = null;
  let restartTimer = null;
  let stableTimer = null;
  let monitorAbort = new AbortController();
  let monitorPromise = null;

  const updateOwner = () => {
    if (!lockOwned) return;
    try {
      writeJsonAtomic(path.join(paths.lockDir, 'owner.json'), {
        schema: 'moss-team-host-lock/v1', lockId, supervisorPid: process.pid, supervisorStartMs: initialOwner.supervisorStartMs, childPid: state.childPid,
        port: state.port, siloPort: state.siloPort, gatewayPort: state.gatewayPort, baseUrl, home, packageVersion: packageJson.version,
        state: state.state, healthy: state.healthy, launchCount: state.launchCount, restartCount: state.restartCount, startedAt: initialOwner.startedAt,
      });
    } catch {}
  };
  const updatePublicState = () => {
    try { writeJsonAtomic(paths.stateFile, { schema: 'moss-team-host-state/v1', updatedAt: new Date().toISOString(), ...getStatus() }); } catch {}
  };
  const releaseOwnedLock = () => {
    if (!lockOwned) return;
    const owner = readOwnerFile(paths.lockDir);
    if (owner?.lockId === lockId) { try { fs.rmSync(paths.lockDir, { recursive: true, force: true }); } catch {} }
    lockOwned = false;
  };
  const getStatus = () => ({
    state: state.state, healthy: state.healthy, childPid: state.childPid, supervisorPid: state.supervisorPid, port: state.port, siloPort: state.siloPort, gatewayPort: state.gatewayPort,
    baseUrl: state.baseUrl, home: state.home, packageVersion: state.packageVersion, hostBinarySha256Prefix: state.hostBinarySha256Prefix, launchedAt: state.launchedAt,
    readyAt: state.readyAt, stoppedAt: state.stoppedAt, launchCount: state.launchCount, restartCount: state.restartCount, totalRestarts: state.totalRestarts,
    restarts: state.restarts.map(item => ({ ...item })), lastExit: state.lastExit ? { ...state.lastExit } : null, lastProbeAt: state.lastProbeAt, lastProbeStatus: state.lastProbeStatus,
    reused: false, tokenInjection: { transport: 'environment', fields: [...TOKEN_FIELDS], argvContainsToken: false, logContainsToken: false, valuesExposed: false }, logFile: state.logFile,
  });

  const buildChildEnv = () => {
    const env = { ...environment };
    delete env.NODE_OPTIONS;
    Object.assign(env, {
      MOSS_TEAM_PORT: String(state.port),
      MOSS_TEAM_REGISTRY_PATH: paths.registry,
      DshMossTeam__Port: String(state.port),
      DshMossTeam__SiloPort: String(state.siloPort),
      DshMossTeam__GatewayPort: String(state.gatewayPort),
      DshMossTeam__BindAddress: bindAddress,
      DshMossTeam__RegistryPath: paths.registry,
      DshMossTeam__BackupDirectory: paths.backups,
      DshMossTeam__OwnerToken: tokens.ownerToken,
      DshMossTeam__Hooks__AdapterToken: tokens.adapterToken,
      DshMossTeam__Hooks__PanelToken: tokens.panelToken,
      DshMossTeam__Hooks__ServerVersion: packageJson.version,
      MOSS_TEAM_HOST_PARENT_PID: String(process.pid),
      MOSS_TEAM_HOST_PARENT_START_MS: String(Date.now() - Math.round(process.uptime() * 1000)),
      DOTNET_EnableDiagnostics: '0',
    });
    return env;
  };

  const scheduleRestart = (exitInfo) => {
    if (stopping) return;
    if (state.readyAt && Date.now() - state.readyAt >= supervisor.stableResetMs) state.restartCount = 0;
    if (state.restartCount >= supervisor.maxRestarts) {
      state.state = 'failed';
      state.healthy = false;
      log.event('restart_exhausted', { restarts: state.restartCount, maxRestarts: supervisor.maxRestarts, lastExit: exitInfo });
      updateOwner();
      updatePublicState();
      releaseOwnedLock();
      activeRuntimes.delete(home);
      return;
    }
    const delayMs = Math.min(supervisor.restartMaxDelayMs, supervisor.restartInitialDelayMs * (2 ** state.restartCount));
    state.restartCount += 1;
    const record = { attempt: state.restartCount, at: new Date().toISOString(), previousPid: exitInfo.pid, exitCode: exitInfo.code, delayMs };
    state.restarts.push(record);
    state.state = 'restarting';
    state.healthy = false;
    log.event('restart_scheduled', record);
    updateOwner();
    updatePublicState();
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (stopping) return;
      launch(`restart-${record.attempt}`);
    }, delayMs);
  };

  const handleExit = (child, code, signal, error) => {
    if (child._mossExited) return;
    child._mossExited = true;
    if (child !== currentChild) return;
    currentChild = null;
    state.childPid = null;
    state.healthy = false;
    state.lastProbeStatus = 'child_exited';
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
    const exitInfo = { at: new Date().toISOString(), pid: child.pid ?? null, code: code ?? null, signal: signal ?? null, errorCode: error?.code || null };
    state.lastExit = exitInfo;
    log.event('host_exited', { pid: exitInfo.pid, code: exitInfo.code, signal: exitInfo.signal, errorCode: exitInfo.errorCode, stopping });
    child._resolveExit?.(exitInfo);
    if (stopping) { updateOwner(); updatePublicState(); return; }
    scheduleRestart(exitInfo);
  };

  const launch = (reason) => {
    if (stopping) return;
    const generation = ++currentGeneration;
    state.launchCount += 1;
    state.state = 'starting';
    state.healthy = false;
    state.readyAt = null;
    state.lastProbeStatus = null;
    log.event('host_launch_attempt', { generation, launchCount: state.launchCount, reason, port: state.port, argvCount: 0, tokenTransport: 'environment', parentPid: process.pid });
    let child;
    try {
      child = spawn(binary, [], { cwd: paths.home, env: buildChildEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: false });
    } catch (error) {
      const failed = { pid: null, _mossExited: false };
      currentChild = failed;
      handleExit(failed, null, null, error);
      return;
    }
    child._exitPromise = new Promise(resolve => { child._resolveExit = resolve; });
    currentChild = child;
    state.childPid = child.pid ?? null;
    for (const [streamName, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
      if (!stream) continue;
      const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
      reader.on('line', line => { try { log.writeRaw(`[host:${streamName}] ${line}`); } catch {} });
    }
    child.once('error', error => handleExit(child, null, null, error));
    child.once('exit', (code, signal) => handleExit(child, code, signal));
    log.event('host_spawned', { pid: child.pid ?? null, generation, argvCount: 0, tokenTransport: 'environment', envFields: [...TOKEN_FIELDS], valuesLogged: false });
    updateOwner();
    updatePublicState();
    if (generation !== currentGeneration) return;
  };

  const monitor = async () => {
    while (!stopping && state.state !== 'failed') {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, supervisor.healthPollMs);
        monitorAbort.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (stopping || state.state === 'failed' || !currentChild) continue;
      const probe = await requestJson(`${baseUrl}/health/ready`, { timeoutMs: supervisor.requestTimeoutMs });
      state.lastProbeAt = new Date().toISOString();
      state.lastProbeStatus = probe.json?.status || probe.json?.code || probe.status || probe.error || 'unreachable';
      const ready = probe.ok && probe.json?.status === 'ready';
      if (ready && state.state === 'starting' && currentChild) {
        state.state = 'running';
        state.healthy = true;
        state.readyAt = new Date().toISOString();
        log.event('host_ready', { pid: currentChild.pid, launchCount: state.launchCount, port: state.port, authoritySeq: probe.json?.authoritySeq ?? null });
        updateOwner();
        updatePublicState();
        if (stableTimer) clearTimeout(stableTimer);
        stableTimer = setTimeout(() => {
          stableTimer = null;
          if (!stopping && state.state === 'running' && !state.healthy === false) {
            if (state.restartCount > 0) {
              log.event('restart_backoff_reset', { stableForMs: supervisor.stableResetMs, previousRestartCount: state.restartCount });
              state.restartCount = 0;
              updateOwner();
            }
          }
        }, supervisor.stableResetMs);
        stableTimer.unref?.();
      } else if (!ready && state.state === 'running') {
        log.event('health_unavailable', { pid: currentChild.pid, status: state.lastProbeStatus });
        state.healthy = false;
        updateOwner();
        updatePublicState();
      } else if (ready && state.state === 'running' && !state.healthy) {
        state.healthy = true;
        log.event('health_recovered', { pid: currentChild.pid });
        updateOwner();
        updatePublicState();
      }
    }
  };

  const waitReady = async () => {
    const deadline = Date.now() + supervisor.readyTimeoutMs;
    while (Date.now() < deadline) {
      if (state.state === 'running' && state.healthy) return;
      if (state.state === 'failed' || state.state === 'stopped') throw errorWithCode('host_start_failed', 'host supervisor failed before ready');
      await delay(Math.max(40, Math.min(supervisor.healthPollMs, 100)));
    }
    throw errorWithCode('host_ready_timeout', 'host ready timeout');
  };

  const doStop = async (reason) => {
    if (state.state === 'stopped') return { stopped: true, graceful: true, alreadyStopped: true, childPid: null };
    stopping = true;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
    monitorAbort.abort();
    log.event('stop_requested', { reason, pid: state.childPid });
    const child = currentChild;
    let graceful = true;
    if (child && !child._mossExited) {
      const response = await requestJson(`${baseUrl}/v1/host/shutdown`, {
        method: 'POST', timeoutMs: 2000,
        headers: { authorization: `Bearer ${tokens.ownerToken}`, 'x-moss-owner-session-id': 'moss-host-launcher', 'content-type': 'application/json' }, body: '{}',
      });
      log.event('shutdown_requested', { pid: child.pid, status: response.status, accepted: response.status === 202 });
      if (response.status !== 202) graceful = false;
      const exited = await Promise.race([child._exitPromise.then(() => true), delay(supervisor.stopTimeoutMs).then(() => false)]);
      if (!exited) {
        graceful = false;
        log.event('force_kill', { pid: child.pid, waitedMs: supervisor.stopTimeoutMs });
        try { child.kill('SIGKILL'); } catch {}
        const gone = await Promise.race([child._exitPromise.then(() => true), delay(2500).then(() => false)]);
        if (!gone && Number.isInteger(child.pid)) {
          try { spawnSync(path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
          await Promise.race([child._exitPromise, delay(1000)]);
        }
      }
    }
    try { await monitorPromise; } catch {}
    releaseOwnedLock();
    state.state = 'stopped';
    state.healthy = false;
    state.childPid = null;
    state.stoppedAt = new Date().toISOString();
    log.event('host_stopped', { graceful, reason, childPid: child?.pid ?? null });
    updatePublicState();
    activeRuntimes.delete(home);
    process.removeListener('exit', onProcessExit);
    return { stopped: true, graceful, childPid: child?.pid ?? null };
  };

  const onProcessExit = () => {
    if (currentChild && !currentChild._mossExited) { try { currentChild.kill('SIGKILL'); } catch {} }
  };

  const portChecks = [['host', supervisor.port], ['silo', supervisor.siloPort], ['gateway', supervisor.gatewayPort]];
  for (const [name, port] of portChecks) {
    if (await portInUse(port)) {
      releaseOwnedLock();
      throw errorWithCode(`port_in_use_${name}`, `${name} port already in use`);
    }
  }

  process.once('exit', onProcessExit);
  log.event('supervisor_started', { supervisorPid: process.pid, tokenFields: [...TOKEN_FIELDS], tokenSource: 'generated-or-protected-store', argvTokenValues: false, envVisibleToSameUser: true, unsignedHostAccepted: true, hostSha256Prefix: binarySha256.slice(0, 16), port: state.port, siloPort: state.siloPort, gatewayPort: state.gatewayPort });
  updateOwner();
  launch('initial');
  monitorPromise = monitor();
  const runtime = {
    reused: false, baseUrl, port: state.port,
    workspaceCacheFile: paths.workspaceCache, dshHome: paths.dshHome, home: paths.home,
    getStatus,
    async waitReady() { try { await waitReady(); return getStatus(); } catch (error) { await doStop('startup_failed').catch(() => {}); throw error; } },
    async stop(reason = 'dispose') {
      if (stopPromise) return stopPromise;
      stopPromise = doStop(reason);
      return stopPromise;
    },
  };
  Object.defineProperty(runtime, 'credentials', { value: credentials, enumerable: false, writable: false });
  activeRuntimes.set(home, runtime);
  try {
    await waitReady();
  } catch (error) {
    await doStop('startup_failed').catch(() => {});
    throw error;
  }
  return runtime;
}

export async function ensureEmbeddedHost(options = {}) {
  const environment = options.environment || process.env;
  if (process.platform !== 'win32' || process.arch !== 'x64') throw errorWithCode('unsupported_platform', 'bundled Host requires win32-x64');
  const home = path.resolve(options.home || defaultHostHome(environment));
  const existing = activeRuntimes.get(home);
  if (existing) return createReuseView(existing, true);
  const pending = pendingStarts.get(home);
  if (pending) return createReuseView(await pending, true);
  const starting = startPrimary(options, environment);
  pendingStarts.set(home, starting);
  try {
    const runtime = await starting;
    return runtime;
  } finally {
    pendingStarts.delete(home);
  }
}

export async function queryEmbeddedHost({ home = defaultHostHome(), environment = process.env } = {}) {
  const paths = hostPaths(home, environment);
  const owner = readOwnerFile(paths.lockDir);
  if (!owner) return { present: false, lockPresent: fs.existsSync(paths.lockDir), supervisorAlive: false, ready: false };
  const probe = await requestJson(`http://127.0.0.1:${owner.port}/health/ready`, { timeoutMs: 1200 });
  return { present: fs.existsSync(paths.credentials), lockPresent: true, supervisorAlive: isPidAlive(owner.supervisorPid), childAlive: isPidAlive(owner.childPid), ownerState: owner.state, port: owner.port, siloPort: owner.siloPort, gatewayPort: owner.gatewayPort, ready: probe.ok && probe.json?.status === 'ready', probeStatus: probe.json?.status || probe.status || probe.error || 'unreachable', logFile: paths.logFile };
}

export async function stopEmbeddedHost({ home = defaultHostHome(), environment = process.env, timeoutMs = 15000 } = {}) {
  const paths = hostPaths(home, environment);
  const owner = readOwnerFile(paths.lockDir);
  if (!owner) return { stopped: true, alreadyStopped: true };
  const credentials = readCredentials(home, { environment });
  const response = await requestJson(`http://127.0.0.1:${owner.port}/v1/host/shutdown`, {
    method: 'POST', timeoutMs: 2000, body: '{}',
    headers: { authorization: `Bearer ${credentials.tokens.ownerToken}`, 'x-moss-owner-session-id': 'moss-host-launcher', 'content-type': 'application/json' },
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(owner.supervisorPid) && !fs.existsSync(paths.lockDir)) return { stopped: true, accepted: response.status === 202 };
    await delay(100);
  }
  return { stopped: false, accepted: response.status === 202, supervisorAlive: isPidAlive(owner.supervisorPid) };
}
