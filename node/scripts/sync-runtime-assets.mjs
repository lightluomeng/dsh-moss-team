import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(scriptsDir, '..');
const repoDir = path.dirname(packageDir);
const canonicalDir = path.join(repoDir, 'contracts', 'tools', 'v1');
const packagedDir = path.join(packageDir, 'contracts', 'tools', 'v1');
const manifestPath = path.join(packageDir, 'runtime-assets.manifest.json');
const checkOnly = process.argv.includes('--check');
const { FIXED_TOOL_NAMES } = await import(pathToFileURL(path.join(packageDir, 'adapter', 'constants.js')).href);

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const toPosix = value => value.split(path.sep).join('/');
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(full) : [full];
});
const asset = (file, { binary = false } = {}) => {
  if (binary) {
    const bytes = fs.readFileSync(file);
    return { path: toPosix(path.relative(packageDir, file)), bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), encoding: 'binary' };
  }
  const normalized = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const bytes = Buffer.from(normalized, 'utf8');
  return { path: toPosix(path.relative(packageDir, file)), bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
};
const normalizedHash = file => crypto.createHash('sha256').update(Buffer.from(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), 'utf8')).digest('hex');

const canonicalNames = fs.readdirSync(canonicalDir).filter(name => name.endsWith('.params.schema.json')).map(name => name.slice(0, -'.params.schema.json'.length)).sort();
const expectedNames = [...FIXED_TOOL_NAMES].sort();
if (JSON.stringify(canonicalNames) !== JSON.stringify(expectedNames)) throw new Error('canonical_params_schema_set_mismatch');
if (canonicalNames.length !== 33) throw new Error('canonical_params_schema_count_not_33');

if (!checkOnly) fs.mkdirSync(packagedDir, { recursive: true });
const mismatches = [];
if (checkOnly) {
  const existing = fs.existsSync(packagedDir) ? fs.readdirSync(packagedDir).filter(name => name.endsWith('.params.schema.json')).map(name => name.slice(0, -'.params.schema.json'.length)).sort() : [];
  if (JSON.stringify(existing) !== JSON.stringify(expectedNames)) mismatches.push('packaged_params_schema_set_mismatch');
} else {
  const keep = new Set(canonicalNames.map(name => `${name}.params.schema.json`));
  for (const name of fs.existsSync(packagedDir) ? fs.readdirSync(packagedDir) : []) {
    if (name.endsWith('.params.schema.json') && !keep.has(name)) fs.rmSync(path.join(packagedDir, name), { force: true });
  }
}
for (const name of canonicalNames) {
  const source = path.join(canonicalDir, `${name}.params.schema.json`);
  const target = path.join(packagedDir, `${name}.params.schema.json`);
  if (checkOnly) {
    if (!fs.existsSync(target) || normalizedHash(source) !== normalizedHash(target)) mismatches.push(`canonical_sync_mismatch:${name}`);
  } else {
    fs.copyFileSync(source, target);
  }
}

const groups = {
  toolsParams: canonicalNames.map(name => {
    const relative = `contracts/tools/v1/${name}.params.schema.json`;
    const entry = asset(path.join(packageDir, relative));
    return { ...entry, source: `contracts/tools/v1/${name}.params.schema.json` };
  }),
  adapter: fs.readdirSync(path.join(packageDir, 'adapter')).filter(name => name.endsWith('.js')).sort().map(name => asset(path.join(packageDir, 'adapter', name))),
  prompts: fs.readdirSync(path.join(packageDir, 'prompts')).filter(name => name.endsWith('.md')).sort().map(name => asset(path.join(packageDir, 'prompts', name))),
  constraint: walk(path.join(packageDir, 'constraint')).filter(file => /\.(js|json)$/.test(file)).sort().map(asset),
  ui: fs.readdirSync(path.join(packageDir, 'ui')).filter(name => name.endsWith('.js')).sort().map(name => asset(path.join(packageDir, 'ui', name))),
  packageRuntimeFiles: ['client-unified.js', 'client-build.manifest.json', 'client-gate-plugin.js', 'cordis.patch.yml', 'HOST-CONFIG.md'].map(name => asset(path.join(packageDir, name))),
  hostRuntime: [...fs.readdirSync(path.join(packageDir, 'host')).filter(name => /\.(js|mjs)$/.test(name)).sort().map(name => path.join(packageDir, 'host', name)), path.join(packageDir, 'host', 'host-build.manifest.json')].map(file => asset(file)),
  hostBinaries: walk(path.join(packageDir, 'host', 'win-x64')).sort().map(file => asset(file, { binary: true })),
};
const packageJson = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
const manifest = {
  schema: 'moss-team-runtime-assets/v1',
  package: packageJson.name,
  version: packageJson.version,
  canonicalTools: 'contracts/tools/v1/*.params.schema.json',
  counts: Object.fromEntries(Object.entries(groups).map(([name, list]) => [name, list.length])),
  groups,
};
const rendered = JSON.stringify(manifest, null, 2) + '\n';
if (checkOnly) {
  if (!fs.existsSync(manifestPath) || fs.readFileSync(manifestPath, 'utf8') !== rendered) mismatches.push('runtime_assets_manifest_stale');
  const result = { ok: mismatches.length === 0, mode: 'check', counts: manifest.counts, mismatches };
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.ok ? 0 : 1;
} else {
  fs.writeFileSync(manifestPath, rendered);
  process.stdout.write(JSON.stringify({ ok: true, mode: 'sync', counts: manifest.counts, manifest: 'runtime-assets.manifest.json' }) + '\n');
}
