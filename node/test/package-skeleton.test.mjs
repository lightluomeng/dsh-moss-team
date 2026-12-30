import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const repoDir = path.resolve(nodeDir, '..');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const { FIXED_TOOL_NAMES } = await import(pathToFileURL(path.join(nodeDir, 'adapter', 'constants.js')).href);
const { createFixedToolDefinitions } = await import(pathToFileURL(path.join(nodeDir, 'adapter', 'tool-registry.js')).href);

test('T1 single package identity manifest is @550w/dsh-moss-team@0.3.1-rc.4 nonprivate with required fields', () => {
  const pkg = readJson(path.join(nodeDir, 'package.json'));
  assert.equal(pkg.name, '@550w/dsh-moss-team');
  assert.equal(pkg.version, '0.3.1-rc.4');
  assert.equal(Object.prototype.hasOwnProperty.call(pkg, 'private'), false);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.main, './adapter/host-plugin.js');
  assert.equal(pkg.exports['.'], pkg.main);
  assert.equal(pkg.exports['./client'], './client-unified.js');
  assert.equal(pkg.exports['./package.json'], './package.json');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.author, '七海');
  assert.ok(pkg.description.length > 20);
  assert.ok(pkg.keywords.includes('dsh-plugin'));
  assert.equal(pkg.engines.node, '>=24');
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.1 || ^0.4.0-rc.1');
  for (const peer of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools']) assert.ok(pkg.peerDependencies[peer]);
  for (const optional of ['@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar-right', '@deepseek-ai/dsh-client-ui-workspace', '@deepseek-ai/dsh-client-ui-settings', 'react', '@deepseek-ai/dsh-agent-team', '@deepseek-ai/dsh-tool-agent-team']) assert.equal(pkg.peerDependenciesMeta[optional].optional, true);
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.icon, './icon.svg');
  assert.equal(pkg.exports['./cordis.patch.yml'], './cordis.patch.yml');
  assert.equal(pkg.exports['./icon'], './icon.svg');
  assert.equal(pkg.exports['./locale/en.json'], './locale/en.json');
  assert.equal(pkg.exports['./locale/zh.json'], './locale/zh.json');
  for (const pattern of ['cordis.patch.yml', 'icon.svg', 'locale/*.json']) assert.ok(pkg.files.includes(pattern));
  assert.ok(fs.existsSync(path.join(nodeDir, 'LICENSE')));
  const readme = fs.readFileSync(path.join(nodeDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('预发布候选') && readme.includes('未签名') && readme.includes('docs/upgrade-0.3.1-rc.4.md') && readme.includes('docs/rollback-0.3.1-rc.4.md') && readme.includes('docs/known-limitations-0.3.1-rc.4.md'));
});

test('T1 bundle metadata files provide bounded SVG icon and localized en/zh card text', () => {
  const icon = fs.readFileSync(path.join(nodeDir, 'icon.svg'));
  assert.ok(icon.length > 0 && icon.length <= 256 * 1024);
  assert.match(icon.toString('utf8').trim(), /^<svg\b/);
  const en = readJson(path.join(nodeDir, 'locale', 'en.json'));
  const zh = readJson(path.join(nodeDir, 'locale', 'zh.json'));
  assert.equal(en.meta.title, 'MOSS团队');
  assert.equal(zh.meta.title, 'MOSS团队');
  assert.match(zh.meta.description, /[\u4e00-\u9fff]/);
  assert.match(en.meta.description, /\bDSH\b/);
  const raw = fs.readFileSync(path.join(nodeDir, 'cordis.patch.yml'), 'utf8');
  assert.equal((raw.match(/^- insert:\s*$/gm) || []).length, 1);
  const rows = [...raw.matchAll(/^ {4}- id: ([A-Za-z0-9._-]+)\n {6}name: '([^']+)'/gm)].map(match => [match[1], match[2]]);
  assert.deepEqual(rows, [['dsh-moss-team', '@550w/dsh-moss-team'], ['preset-moss-team', '@deepseek-ai/dsh-agent-preset']]);
});

test('T1 runtime assets: 33 packaged params byte-match canonical contracts, prompts/constraint/UI manifest present', () => {
  const manifest = readJson(path.join(nodeDir, 'runtime-assets.manifest.json'));
  assert.equal(manifest.package, '@550w/dsh-moss-team');
  assert.equal(manifest.version, '0.3.1-rc.4');
  assert.deepEqual(manifest.counts, { toolsParams: 33, adapter: 39, prompts: 6, constraint: 25, ui: 21, packageRuntimeFiles: 5, hostRuntime: 4, hostBinaries: 8 });
  const packagedNames = fs.readdirSync(path.join(nodeDir, 'contracts', 'tools', 'v1')).filter(name => name.endsWith('.params.schema.json')).map(name => name.slice(0, -'.params.schema.json'.length)).sort();
  assert.deepEqual(packagedNames, [...FIXED_TOOL_NAMES].sort());
  for (const entry of manifest.groups.toolsParams) {
    const packaged = fs.readFileSync(path.join(nodeDir, entry.path));
    const canonical = fs.readFileSync(path.join(repoDir, entry.source));
    assert.equal(Buffer.compare(packaged, canonical), 0, entry.path);
    assert.equal(crypto.createHash('sha256').update(packaged).digest('hex'), entry.sha256);
  }
  for (const group of ['adapter', 'prompts', 'constraint', 'ui', 'packageRuntimeFiles', 'hostRuntime']) {
    for (const entry of manifest.groups[group]) {
      const bytes = Buffer.from(fs.readFileSync(path.join(nodeDir, entry.path), 'utf8').replace(/\r\n/g, '\n'), 'utf8');
      assert.equal(bytes.length, entry.bytes, entry.path);
      assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), entry.sha256, entry.path);
    }
  }
  assert.equal(manifest.groups.hostBinaries.length, 8);
  for (const entry of manifest.groups.hostBinaries) {
    assert.equal(entry.encoding, 'binary');
    const bytes = fs.readFileSync(path.join(nodeDir, entry.path));
    assert.equal(bytes.length, entry.bytes, entry.path);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), entry.sha256, entry.path);
  }
  assert.equal(manifest.groups.hostBinaries.some(entry => entry.path === 'host/win-x64/DshMossTeam.Host.exe'), true);
  assert.deepEqual(manifest.groups.prompts.map(entry => path.basename(entry.path)).sort(), ['analyst.md', 'developer.md', 'discipline.md', 'leader.md', 'reviewer.md', 'team.md']);
  const check = spawnSync(process.execPath, [path.join(nodeDir, 'scripts', 'sync-runtime-assets.mjs'), '--check'], { cwd: nodeDir, encoding: 'utf8', windowsHide: true });
  assert.equal(check.status, 0);
  assert.equal(JSON.parse(check.stdout).ok, true);
});

test('T1 fixed tool definitions load packaged schemas exactly and never fall back to permissive object', () => {
  const manifest = readJson(path.join(nodeDir, 'runtime-assets.manifest.json'));
  const definitions = createFixedToolDefinitions({ executeTool: async () => ({}) });
  assert.equal(definitions.length, 33);
  assert.deepEqual(definitions.map(item => item.name).sort(), [...FIXED_TOOL_NAMES].sort());
  for (const definition of definitions) {
    const expected = JSON.parse(fs.readFileSync(path.join(nodeDir, 'contracts', 'tools', 'v1', `${definition.name}.params.schema.json`), 'utf8'));
    assert.deepEqual(definition.parameters, expected, definition.name);
    assert.notEqual(definition.parameters.additionalProperties === true && Object.keys(definition.parameters).length === 2, true, definition.name);
  }
  assert.equal(manifest.groups.toolsParams.every(entry => fs.existsSync(path.join(nodeDir, entry.path))), true);
});

test('T1 missing or invalid packaged schema is fail-loud at definition setup', () => {
  const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-schema-missing-'));
  const invalidDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-schema-invalid-'));
  try {
    assert.throws(() => createFixedToolDefinitions({ executeTool: async () => ({}), contractsDir: missingDir }), /runtime_asset_unavailable/);
    fs.writeFileSync(path.join(invalidDir, `${FIXED_TOOL_NAMES[0]}.params.schema.json`), JSON.stringify({ type: 'object' }));
    assert.throws(() => createFixedToolDefinitions({ executeTool: async () => ({}), contractsDir: invalidDir }), /runtime_asset_invalid/);
    fs.writeFileSync(path.join(invalidDir, `${FIXED_TOOL_NAMES[0]}.params.schema.json`), '{not-json');
    assert.throws(() => createFixedToolDefinitions({ executeTool: async () => ({}), contractsDir: invalidDir }), /runtime_asset_unavailable/);
  } finally {
    fs.rmSync(missingDir, { recursive: true, force: true });
    fs.rmSync(invalidDir, { recursive: true, force: true });
  }
});

test('T4 static gate passes bundled Host/launcher and unified client but refuses release while T5b/T9 pending', () => {
  const t1 = spawnSync(process.execPath, [path.join(nodeDir, 'scripts', 'package-gate.mjs'), '--stage', 't1', '--json'], { cwd: nodeDir, encoding: 'utf8', windowsHide: true });
  assert.equal(t1.status, 0, t1.stderr);
  const t1Report = JSON.parse(t1.stdout);
  assert.equal(t1Report.ok, true);
  assert.equal(t1Report.t1SkeletonStatus, 'pass');
  assert.equal(t1Report.releaseReady, false);
  assert.equal(t1Report.installable, false);
  assert.equal(t1Report.host.present, true);
  assert.equal(t1Report.host.complete, true);
  assert.equal(t1Report.host.fileCount, 8);
  assert.equal(t1Report.t4HostStatus, 'pass');
  assert.equal(t1Report.t6BootstrapMigration, 'pass');
  assert.equal(t1Report.pending.some(item => item.task === 'T4'), false);
  assert.equal(t1Report.pending.some(item => item.task === 'T2' && item.code === 'full_bundle_patch_and_guard_pending'), false);
  assert.equal(t1Report.pending.some(item => item.task === 'T3'), false);
  assert.equal(t1Report.pending.some(item => item.code === 't2_real_dsh_tool_matrix_pending'), true);
  assert.equal(t1Report.pending.some(item => item.code === 't7_real_dsh_member_collab_pending'), true);
  assert.equal(t1Report.pending.some(item => item.code === 't6_real_dsh_bootstrap_migration_pending'), true);
  assert.equal(t1Report.t3UnifiedClient, 'pass');
  assert.equal(t1Report.checks.failed, 0);
  assert.equal(t1Report.checks.total, 166);
  assert.deepEqual(t1Report.bundle.rows, [{ rowId: 'dsh-moss-team', moduleName: '@550w/dsh-moss-team' }, { rowId: 'preset-moss-team', moduleName: '@deepseek-ai/dsh-agent-preset' }]);
  assert.equal(t1Report.bundle.icon.bytes > 0 && t1Report.bundle.icon.bytes <= 262144, true);
  assert.equal(t1Report.bundle.icon.dataUriPrefix, 'data:image/svg+xml;base64,');
  assert.equal(t1Report.bundle.locales.en.title, 'MOSS团队');
  assert.equal(t1Report.bundle.locales.zh.title, 'MOSS团队');
  assert.ok(t1Report.t9AcceptanceChecklist.some(item => item.includes('listBundles') && item.includes('official:false') && item.includes('enabled:true')));
  assert.ok(t1Report.t9AcceptanceChecklist.some(item => item.includes('Installed') && item.includes('MOSS card')));
  assert.ok(t1Report.t9AcceptanceChecklist.some(item => item.includes('disable') && item.includes('enable') && item.includes('removeBundle')));
  assert.ok(t1Report.pending.some(item => item.code === 't9_bundle_installed_visibility_and_lifecycle_pending'));
  const t4 = spawnSync(process.execPath, [path.join(nodeDir, 'scripts', 'package-gate.mjs'), '--stage', 't4', '--json'], { cwd: nodeDir, encoding: 'utf8', windowsHide: true });
  assert.equal(t4.status, 0, t4.stderr);
  assert.equal(JSON.parse(t4.stdout).t4HostStatus, 'pass');
  const release = spawnSync(process.execPath, [path.join(nodeDir, 'scripts', 'package-gate.mjs'), '--stage', 'release', '--json'], { cwd: nodeDir, encoding: 'utf8', windowsHide: true });
  assert.equal(release.status, 1);
  const releaseReport = JSON.parse(release.stdout);
  assert.equal(releaseReport.ok, false);
  assert.equal(releaseReport.releaseReady, false);
  assert.equal(releaseReport.failures.some(item => item.name === 'release_requires_t2_t3_t4_completion'), false);
  assert.equal(releaseReport.failures.some(item => item.name === 'release_requires_t2_t3_t5b_completion'), true);
  assert.equal(releaseReport.failures.some(item => item.name === 'release_requires_t9_real_acceptance'), true);
});
