import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(nodeDir, '..');

function walk(dir, filter) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'bin' && entry.name !== 'obj' && entry.name !== 'node_modules') out.push(...walk(full, filter)); }
    else if (filter(full)) out.push(full);
  }
  return out;
}
const read = (file) => fs.readFileSync(file, 'utf8');
const rel = (file) => path.relative(repo, file).replace(/\\/g, '/');

test('D1 static: no MCP surface and no in-memory authority; Host uses sqlite grain storage with transactions', () => {
  const adapterFiles = walk(path.join(nodeDir, 'adapter'), f => f.endsWith('.js'));
  const dotnetFiles = walk(path.join(repo, 'dotnet', 'src'), f => f.endsWith('.cs'));
  assert.ok(adapterFiles.length > 5 && dotnetFiles.length > 10);
  for (const file of [...adapterFiles, ...dotnetFiles]) {
    const text = read(file);
    assert.equal(/\bmcp\b/i.test(text), false, 'MCP reference in ' + rel(file));
  }
  for (const file of dotnetFiles) {
    const text = read(file);
    assert.equal(/MemoryGrainStorage|UseInMemory/i.test(text), false, 'in-memory grain storage in ' + rel(file));
  }
  const hostApp = read(path.join(repo, 'dotnet', 'src', 'Host', 'HostApp.cs'));
  assert.match(hostApp, /UseTransactions\(\)/);
  assert.match(hostApp, /AddGrainStorage\("Default"/);
  assert.match(hostApp, /SqliteGrainStorage/);
});

test('D1 static: only platform tables exist in SQLite sources (no business SQL tables)', () => {
  const dotnetFiles = walk(path.join(repo, 'dotnet', 'src'), f => f.endsWith('.cs'));
  const tables = new Set();
  for (const file of dotnetFiles) {
    const text = read(file);
    const re = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+([A-Za-z_][A-Za-z0-9_]*)/gi;
    for (const m of text.matchAll(re)) tables.add(m[1]);
  }
  assert.deepEqual([...tables].sort(), ['grain_state', 'schema_migrations', 'team_meta']);
});

test('D1 static: Node adapter holds no role/permission allowlist and forwards hook decisions to Host fail-closed', () => {
  const adapterFiles = walk(path.join(nodeDir, 'adapter'), f => f.endsWith('.js'));
  for (const file of adapterFiles) {
    const text = read(file);
    assert.equal(/allowedRoles|rolePermissions|hasPermission|ROLE_PERMISSIONS|roleAllow/.test(text), false, 'local role allowlist in ' + rel(file));
  }
  const forwarder = read(path.join(nodeDir, 'adapter', 'hook-forwarder.js'));
  assert.match(forwarder, /this\.client\.decideHook\(envelope/);
  assert.match(forwarder, /response\.outcome === 'continue' \|\| response\.outcome === 'warn'/);
  assert.match(forwarder, /FailClosedError\('authority_unknown'/);
  const client = read(path.join(nodeDir, 'adapter', 'http-client.js'));
  assert.match(client, /decideHook\(envelope/);
  assert.match(client, /`\/v1\/hooks\/\$\{envelope\.hookName\}`/);
  assert.equal(/outcome\s*=\s*'continue'/.test(forwarder.replace(/response\.outcome/g, '')), false, 'forwarder must not synthesize allow');
});

test('D1 static: no private keys or provider tokens in shipped sources/contracts/docs and no .env tracked at repo root', () => {
  const roots = [path.join(nodeDir, 'adapter'), path.join(repo, 'dotnet', 'src'), path.join(repo, 'contracts'), path.join(repo, 'docs')];
  const patterns = [/BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY/, /ghp_[A-Za-z0-9]{30,}/, /github_pat_[A-Za-z0-9_]{30,}/, /AKIA[0-9A-Z]{16}/, /sk-[A-Za-z0-9]{32,}/];
  for (const root of roots) {
    for (const file of walk(root, f => /\.(js|mjs|cs|json|md|yml|yaml|txt)$/.test(f) && !/packages\.lock\.json$/.test(f))) {
      const text = read(file);
      for (const pattern of patterns) assert.equal(pattern.test(text), false, 'secret-like pattern ' + pattern + ' in ' + rel(file));
    }
  }
  assert.equal(fs.existsSync(path.join(repo, '.env')), false);
  assert.equal(fs.existsSync(path.join(repo, 'node', '.env')), false);
});

test('D1 static: contract freeze manifest exists and covers debug perf schema', () => {
  const manifest = JSON.parse(read(path.join(repo, 'contracts', 'FREEZE-MANIFEST.json')));
  const paths = manifest.files.map(f => f.path);
  assert.ok(paths.includes('debug/perf-v1.schema.json'));
  assert.ok(paths.includes('debug/README.md'));
  assert.equal(manifest.files.length, manifest.fileCount);
});
