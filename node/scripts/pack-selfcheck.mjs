import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argValue = prefix => { const hit = args.find(arg => arg.startsWith(prefix)); return hit ? hit.slice(prefix.length) : null; };
const stage = argValue('--stage=') || (args.includes('--stage') ? args[args.indexOf('--stage') + 1] : 't1');
const reportFile = argValue('--report=');
const keepDir = argValue('--keep=');
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const bundleRowsOf = text => [...text.matchAll(/^ {4}- id: ([A-Za-z0-9._-]+)\n {6}name: '([^']+)'/gm)].map(match => ({ rowId: match[1], moduleName: match[2] }));
const logicalAsset = file => {
  const bytes = Buffer.from(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), 'utf8');
  return { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
};
const toPosix = value => value.split(path.sep).join('/');
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(full) : [full];
});
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-pack-selfcheck-'));
const packDir = path.join(tempRoot, 'pack');
const extractDir = path.join(tempRoot, 'extract');
fs.mkdirSync(packDir, { recursive: true });
fs.mkdirSync(extractDir, { recursive: true });
const report = {
  schema: 'moss-team-pack-selfcheck/v1',
  at: new Date().toISOString(),
  stage,
  releaseReady: false,
  installable: false,
  t1SkeletonPass: false,
  t4HostPass: false,
  hostPending: true,
  checks: [],
  errors: [],
};
const add = (name, ok, detail = '') => { report.checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 500) }); if (!ok) report.errors.push(`${name}:${String(detail).slice(0, 240)}`); return Boolean(ok); };

try {
  const gate = spawnSync(process.execPath, [path.join(packageDir, 'scripts', 'package-gate.mjs'), '--stage', stage, '--json'], { cwd: packageDir, encoding: 'utf8', windowsHide: true });
  let gateReport = null;
  try { gateReport = JSON.parse(gate.stdout); } catch {}
  report.gate = gateReport;
  add('static_package_gate', gate.status === 0 && gateReport?.ok === true, gateReport?.failures?.map(item => `${item.name}:${item.detail}`).join('; ') || gate.stderr);
  if (gate.status !== 0) throw new Error('static_package_gate_failed');

  const sourceBundle = path.join(packageDir, 'client-bundle.js');
  const gitDiff = spawnSync('git', ['-C', packageDir, 'diff', '--quiet', 'HEAD', '--', 'client-bundle.js'], { windowsHide: true });
  const dirtyBundle = !(gitDiff.status === 0 && fs.existsSync(sourceBundle));
  add('source_client_bundle_not_dirty_vs_head', !dirtyBundle, 'client-bundle.js differs from HEAD; refuse pack mixed dirty WIP');
  if (dirtyBundle) throw new Error('dirty_client_bundle');

  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const packed = fs.existsSync(npmCli)
    ? spawnSync(process.execPath, [npmCli, 'pack', '--json', '--pack-destination', packDir], { cwd: packageDir, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--json', '--pack-destination', packDir], { cwd: packageDir, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  if (packed.stderr) report.npmLifecycleStderr = String(packed.stderr).trim().split(/\r?\n/).slice(-8);
  add('npm_pack_exit_zero', packed.status === 0, (packed.stderr || packed.stdout || '').slice(-400));
  if (packed.status !== 0) throw new Error('npm_pack_failed');
  let packJson = null;
  try {
    const out = String(packed.stdout || '').trim();
    const start = out.indexOf('[');
    const end = out.lastIndexOf(']');
    packJson = JSON.parse(out.slice(start, end + 1));
  } catch (error) { add('npm_pack_json_parse', false, error?.message || 'invalid'); throw new Error('npm_pack_json_parse'); }
  add('npm_pack_json_array_one', Array.isArray(packJson) && packJson.length === 1, Array.isArray(packJson) ? packJson.length : 'not-array');
  const info = packJson[0];
  const tarball = path.join(packDir, info.filename);
  add('tarball_exists', fs.existsSync(tarball), tarball);
  const tarBytes = fs.readFileSync(tarball);
  const tarSha = crypto.createHash('sha256').update(tarBytes).digest('hex');
  const tarSha1 = crypto.createHash('sha1').update(tarBytes).digest('hex');
  report.tarball = { filename: info.filename, size: tarBytes.length, sha256: tarSha, sha1: tarSha1, npmShasum: info.shasum || null, npmIntegrity: info.integrity || null, unpackedSize: info.unpackedSize ?? null, npmReportedFiles: Array.isArray(info.files) ? info.files.length : null };
  add('tarball_sha1_matches_npm_shasum', !info.shasum || tarSha1 === info.shasum, `${tarSha1} vs ${info.shasum}`);

  const tarExe = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe');
  const extract = spawnSync(tarExe, ['-xzf', tarball, '-C', extractDir], { encoding: 'utf8', windowsHide: true });
  add('tar_extract_exit_zero', extract.status === 0, extract.stderr || extract.status);
  const extractedRoot = path.join(extractDir, 'package');
  const extracted = walk(extractedRoot).map(file => ({ path: toPosix(path.relative(extractedRoot, file)), bytes: fs.statSync(file).size, sha256: sha256(file), logical: logicalAsset(file) })).sort((a, b) => a.path.localeCompare(b.path));
  const packedPaths = new Set(extracted.map(entry => entry.path));
  report.fileCount = extracted.length;
  report.files = extracted.map(entry => ({ path: entry.path, bytes: entry.bytes }));
  const npmPaths = new Set((info.files || []).map(entry => toPosix(entry.path).replace(/^package\//, '')));
  add('actual_extract_matches_npm_file_list', npmPaths.size === packedPaths.size && [...packedPaths].every(item => npmPaths.has(item)), `npm=${npmPaths.size} actual=${packedPaths.size}`);

  const forbidden = [
    { name: 'no_test_or_harness_dirs', re: /^(test|harness)\/|^ui\/harness\// },
    { name: 'no_test_modules', re: /\.test\.mjs$|\.test\.js$/ },
    { name: 'no_historical_dirty_bundle', re: /^client-bundle\.js$/ },
    { name: 'no_nested_legacy_package_or_stub', re: /^dsh-ui\/(package\.json|server-stub\.js|replay-copy-patches\.mjs)$/ },
    { name: 'no_scripts_in_publish_payload', re: /^scripts\// },
    { name: 'no_pdb_or_dotnet_source_or_package', re: /\.(pdb|cs|csproj|nupkg|snupkg)$/i },
    { name: 'no_dll_outside_bundled_host', re: /\.dll$/i, allow: relative => relative.startsWith('host/win-x64/') },
    { name: 'no_node_modules_or_git', re: /(^|\/)(node_modules|\.git)\// },
    { name: 'no_secret_carrier_filenames', re: /(^|\/)(\.env[^/]*|private\.json|id_rsa[^/]*|[^/]+\.(pem|key|pfx|p12|jks))$/i },
    { name: 'no_runtime_state_or_logs', re: /(^|\/)(runtime|logs|rollback|backup)\/|\.log$/i },
    { name: 'no_ui_harness_demo', re: /^ui\/harness\// },
  ];
  for (const rule of forbidden) {
    const hits = extracted.filter(entry => rule.re.test(entry.path) && !(rule.allow && rule.allow(entry.path))).map(entry => entry.path);
    add(rule.name, hits.length === 0, hits.join(','));
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'runtime-assets.manifest.json'), 'utf8'));
  const requiredAssets = Object.values(manifest.groups).flat().map(entry => entry.path);
  const missingAssets = requiredAssets.filter(relative => !packedPaths.has(relative));
  add('all_manifest_runtime_assets_in_tarball', missingAssets.length === 0, missingAssets.join(','));
  const extractedMap = new Map(extracted.map(entry => [entry.path, entry]));
  const tampered = [];
  for (const group of Object.values(manifest.groups)) for (const entry of group) {
    const hit = extractedMap.get(entry.path);
    const actual = entry.encoding === 'binary' ? hit : hit?.logical;
    if (!hit || actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) tampered.push(entry.path);
  }
  add('extracted_asset_bytes_match_manifest_sha256', tampered.length === 0, tampered.join(','));
  add('manifest_itself_packed', packedPaths.has('runtime-assets.manifest.json') && extractedMap.get('runtime-assets.manifest.json')?.logical.sha256 === logicalAsset(path.join(packageDir, 'runtime-assets.manifest.json')).sha256, 'manifest missing/mismatch');
  for (const required of ['package.json', 'README.md', 'LICENSE', 'cordis.patch.yml', 'icon.svg', 'locale/en.json', 'locale/zh.json', 'client-unified.js', 'client-build.manifest.json', 'client-gate-plugin.js', 'prompts/leader.md', 'constraint/spec/schemas/constraint-config.v1.schema.json', 'contracts/tools/v1/dmt_summary.params.schema.json', 'docs/README.md', 'docs/upgrade-0.3.1-rc.3.md', 'docs/rollback-0.3.1-rc.3.md', 'docs/known-limitations-0.3.1-rc.3.md']) add(`required_packed_${required}`, packedPaths.has(required), 'missing');
  const packedPkg = JSON.parse(fs.readFileSync(path.join(extractedRoot, 'package.json'), 'utf8'));
  add('packed_manifest_identity', packedPkg.name === '@550w/dsh-moss-team' && packedPkg.version === '0.3.1-rc.3' && !Object.prototype.hasOwnProperty.call(packedPkg, 'private'), `${packedPkg.name}@${packedPkg.version}`);
  const packedRows = bundleRowsOf(fs.readFileSync(path.join(extractedRoot, 'cordis.patch.yml'), 'utf8'));
  add('packed_bundle_self_activation_rows', packedPkg.dsh?.bundle?.patch === './cordis.patch.yml' && packedRows.length === 2 && packedRows[0].rowId === 'dsh-moss-team' && packedRows[0].moduleName === packedPkg.name && packedRows[1].rowId === 'preset-moss-team' && packedRows[1].moduleName === '@deepseek-ai/dsh-agent-preset' && new Set(packedRows.map(row => row.rowId)).size === 2, JSON.stringify(packedRows));
  add('packed_bundle_host_client_single_identity', packedPkg.main === './adapter/host-plugin.js' && packedPkg.exports?.['.'] === packedPkg.main && packedPkg.exports?.['./client'] === './client-unified.js' && packedPkg.dsh?.client?.platform === 'web' && Array.isArray(packedPkg.dsh?.client?.inject) && packedPkg.dsh.client.inject.length === 7 && packedPaths.has('adapter/host-plugin.js') && packedPaths.has('client-unified.js'), 'row must own host main and unified client');
  const packedIcon = fs.readFileSync(path.join(extractedRoot, 'icon.svg'));
  add('packed_bundle_icon_bounded_and_exported', packedPkg.icon === './icon.svg' && packedPkg.exports?.['./icon'] === './icon.svg' && packedPkg.exports?.['./package.json'] === './package.json' && packedIcon.length > 0 && packedIcon.length <= 256 * 1024 && /^<svg\b/i.test(packedIcon.toString('utf8').trim()), `bytes=${packedIcon.length}`);
  let packedLocales = null;
  try {
    packedLocales = Object.fromEntries(['en', 'zh'].map(language => [language, JSON.parse(fs.readFileSync(path.join(extractedRoot, 'locale', `${language}.json`), 'utf8')).meta]));
  } catch {}
  add('packed_bundle_locales_en_zh_and_exports', Boolean(packedLocales) && packedLocales.en?.title === 'MOSS团队' && packedLocales.zh?.title === 'MOSS团队' && /[\u4e00-\u9fff]/.test(packedLocales.zh?.description ?? '') && /\bDSH\b/.test(packedLocales.en?.description ?? '') && packedPkg.exports?.['./locale/en.json'] === './locale/en.json' && packedPkg.exports?.['./locale/zh.json'] === './locale/zh.json', JSON.stringify(packedLocales));
  add('packed_bundle_metadata_in_files_whitelist', ['cordis.patch.yml', 'icon.svg', 'locale/*.json'].every(pattern => Array.isArray(packedPkg.files) && packedPkg.files.includes(pattern)), JSON.stringify(packedPkg.files?.filter?.(item => /cordis|icon|locale/.test(item)) ?? []));
  report.bundleSelfcheckFromExtractedTarball = { rows: packedRows, iconBytes: packedIcon.length, locales: packedLocales, bundlePatch: packedPkg.dsh?.bundle?.patch ?? null };
  const packedReadme = fs.readFileSync(path.join(extractedRoot, 'README.md'), 'utf8');
  add('packed_readme_discloses_t1_incomplete', packedReadme.includes('预发布候选') && packedReadme.includes('未签名') && packedReadme.includes('docs/upgrade-0.3.1-rc.3.md') && packedReadme.includes('docs/rollback-0.3.1-rc.3.md') && packedReadme.includes('docs/known-limitations-0.3.1-rc.3.md'), 'README final candidate/docs links');
  const packedDocsOk = ['README.md', 'upgrade-0.3.1-rc.3.md', 'rollback-0.3.1-rc.3.md', 'known-limitations-0.3.1-rc.3.md'].every(name => packedPaths.has(`docs/${name}`) && fs.readFileSync(path.join(extractedRoot, 'docs', name)).equals(fs.readFileSync(path.join(packageDir, 'docs', name))));
  add('packed_docs_match_source_bytes', packedDocsOk, 'packed docs missing or differ from package source');

  const unifiedSource = fs.existsSync(path.join(extractedRoot, 'client-unified.js')) ? fs.readFileSync(path.join(extractedRoot, 'client-unified.js'), 'utf8') : '';
  add('packed_client_no_stale_adapter_module_id', unifiedSource.length > 0 && !unifiedSource.includes('@moss-team/dsh-adapter'), 'stale adapter id in packed unified client');
  const registrations = [];
  let clientSelfcheck = null;
  try {
    const sandbox = { window: { __ModuleLoader__: { load(value) { registrations.push(value); } } } };
    vm.runInNewContext(unifiedSource, sandbox, { filename: 'client-unified.js' });
    add('extracted_unified_client_single_registration', registrations.length === 1, `registrations=${registrations.length}`);
    const registration = registrations[0] || {};
    add('extracted_unified_client_module_id_is_package_name', registration.id === packedPkg.name, String(registration.id));
    const fakeReact = { createElement: (...args) => args, Fragment: 'Fragment', Component: class {}, createContext: () => ({ Provider: null, Consumer: null }), useContext: () => null, useState: value => [value, () => {}], useEffect: () => {}, useMemo: factory => factory(), useRef: value => ({ current: value }), useSyncExternalStore: subscribe => subscribe(), memo: component => component, forwardRef: component => component, lazy: factory => factory };
    const fakeRequire = id => { if (id === 'react') return fakeReact; throw new Error('module not found: ' + id); };
    const clientExports = registration.factory(fakeRequire);
    add('extracted_unified_client_exports_apply_inject', typeof clientExports?.apply === 'function' && Array.isArray(clientExports.inject) && clientExports.name === 'moss-team-unified-client', 'unified client exports shape');
    add('extracted_unified_client_inject_union', JSON.stringify([...clientExports.inject].sort()) === JSON.stringify(['conversation', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'slots']), JSON.stringify(clientExports.inject));
    add('extracted_unified_client_gate_and_panel_faces', typeof clientExports.__test?.gate?.createGate === 'function' && typeof clientExports.__test?.gate?.mossRequestCurrent === 'function' && typeof clientExports.__test?.legacy?.getSummaryStore === 'function' && typeof clientExports.__test?.legacy?.discussionActionHintOf === 'function', 'gate/legacy test faces missing');
    add('extracted_unified_client_gate_and_panel_markers', unifiedSource.includes('function createGate') && unifiedSource.includes('__MOSS_CLIENT_GATE__') && unifiedSource.includes('const KIND = "moss-tasks"') && unifiedSource.includes('rightTabs.register({') && unifiedSource.includes('DISCUSSION_ACTION_HINTS') && unifiedSource.includes('data-moss-task-row'), 'gate/panel markers missing');
    clientSelfcheck = { registrations: registrations.length, moduleId: registration.id, name: clientExports.name, inject: clientExports.inject, gateFace: Boolean(clientExports.__test?.gate?.createGate), legacySummaryFace: Boolean(clientExports.__test?.legacy?.getSummaryStore), legacyDiscussionFace: Boolean(clientExports.__test?.legacy?.discussionActionHintOf) };
  } catch (error) { add('extracted_unified_client_runtime_probe', false, error?.message || error); }
  report.clientSelfcheckFromExtractedTarball = clientSelfcheck;

  const secrets = [
    { name: 'private_key_block', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
    { name: 'provider_key_like', re: /\b(?:sk-[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16})\b/ },
    { name: 'real_token_query', re: /[?&](?:token|access_token)=[A-Za-z0-9_-]{20,}/i },
    { name: 'real_bearer_literal', re: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}/ },
    { name: 'literal_credential_assignment', re: /["'](?:adapterToken|panelToken|ownerToken|dummyKey|apiKey|api_key)["']\s*:\s*["'][A-Za-z0-9_+/=-]{24,}["']/ },
  ];
  const secretHits = [];
  for (const entry of extracted) {
    if (!/\.(js|json|md|yml|yaml|txt)$/i.test(entry.path)) continue;
    const text = fs.readFileSync(path.join(extractedRoot, entry.path), 'utf8');
    for (const pattern of secrets) if (pattern.re.test(text)) secretHits.push(`${pattern.name}@${entry.path}`);
  }
  add('secret_pattern_scan_zero', secretHits.length === 0, secretHits.join(','));
  report.secretScan = { patterns: secrets.length, filesScanned: extracted.filter(entry => /\.(js|json|md|yml|yaml|txt)$/i.test(entry.path)).length, hits: secretHits.length };

  const registryUrl = pathToFileURL(path.join(extractedRoot, 'adapter', 'tool-registry.js')).href + `?selfcheck=${Date.now()}`;
  let runtime = null;
  try {
    const { createFixedToolDefinitions } = await import(registryUrl);
    const definitions = createFixedToolDefinitions({ executeTool: async () => ({}) });
    const expectedNames = manifest.groups.toolsParams.map(entry => path.basename(entry.path).replace('.params.schema.json', '')).sort();
    const actualNames = definitions.map(definition => definition.name).sort();
    add('extracted_registry_creates_33_definitions', definitions.length === 33 && JSON.stringify(actualNames) === JSON.stringify(expectedNames), `${definitions.length}`);
    let matched = 0;
    for (const definition of definitions) {
      const expected = JSON.parse(fs.readFileSync(path.join(extractedRoot, 'contracts', 'tools', 'v1', `${definition.name}.params.schema.json`), 'utf8'));
      if (JSON.stringify(definition.parameters) === JSON.stringify(expected) && definition.parameters.additionalProperties !== true) matched += 1;
      else report.errors.push(`schema_match_failed:${definition.name}`);
    }
    add('extracted_registry_parameters_exact_not_fallback', matched === 33, `matched ${matched}/33`);
    runtime = { importedFromExtractedPackage: true, definitions: definitions.length, schemasExact: matched, fallbackCount: definitions.filter(definition => definition.parameters?.type === 'object' && definition.parameters?.additionalProperties === true && Object.keys(definition.parameters).length === 2).length };
  } catch (error) { add('extracted_registry_fail_loud_import', false, error?.message || error); }
  report.runtimeSelfcheckFromExtractedTarball = runtime;

  const hostRelative = 'host/win-x64/DshMossTeam.Host.exe';
  let hostComplete = false;
  try {
    const hostBuild = JSON.parse(fs.readFileSync(path.join(extractedRoot, 'host', 'host-build.manifest.json'), 'utf8'));
    let matched = 0;
    const bad = [];
    for (const entry of hostBuild.files) {
      const hit = extractedMap.get(`host/win-x64/${entry.path}`);
      if (hit && hit.bytes === entry.bytes && hit.sha256 === entry.sha256) matched += 1;
      else bad.push(entry.path);
    }
    add('extracted_host_build_manifest_8_files', hostBuild.files.length === 8 && matched === 8 && bad.length === 0, bad.join(','));
    const packedHostFiles = extracted.filter(entry => entry.path.startsWith('host/win-x64/'));
    add('extracted_host_directory_exact_no_extra', packedHostFiles.length === 8, `count=${packedHostFiles.length}`);
    add('extracted_host_executable_matches_manifest', extractedMap.get(hostRelative)?.sha256 === hostBuild.files.find(entry => entry.path === 'DshMossTeam.Host.exe')?.sha256, 'exe mismatch');
    const launcherPaths = ['host/acl.js', 'host/runtime.mjs', 'host/cli.mjs'];
    add('extracted_host_launcher_modules_present', launcherPaths.every(relative => packedPaths.has(relative)), launcherPaths.filter(relative => !packedPaths.has(relative)).join(','));
    hostComplete = matched === 8 && packedHostFiles.length === 8 && packedPaths.has(hostRelative) && launcherPaths.every(relative => packedPaths.has(relative));
    report.host = { relativePath: hostRelative, present: packedPaths.has(hostRelative), complete: hostComplete, pending: !hostComplete, requiredForRelease: true, deferredTo: null, fileCount: hostBuild.fileCount, totalBytes: hostBuild.totalBytes, executableSha256: extractedMap.get(hostRelative)?.sha256 ?? null, verifiedFiles: matched };
  } catch (error) {
    add('extracted_host_build_manifest_readable', false, error?.code || error?.message || 'missing host manifest');
    report.host = { relativePath: hostRelative, present: packedPaths.has(hostRelative), complete: false, pending: true, requiredForRelease: true, deferredTo: 'T4' };
  }
  report.t4HostPass = hostComplete;
  report.hostPending = !hostComplete;
  if (stage === 't4' || stage === 'release') add('t4_host_complete_and_verifiable', hostComplete, 'bundled Host/launcher incomplete');
  if (stage === 'release') {
    add('release_requires_host_exe', report.host.present, `missing ${hostRelative}`);
    add('release_requires_t4_host_complete', hostComplete, 'T4 host incomplete');
    add('release_requires_later_t2_t3_t5b', false, 'T2/T3/T4/T6/T7 source integrated, but T5b defaults/constraints and T9 integrated real-DSH acceptance remain incomplete');
  }
  report.pending = [
    { task: 'T5b', detail: 'constraints default/real ports/E11/durable idempotency' },
    { task: 'T9', detail: 'real DSH rc.4 install/tool/constraint integrated acceptance' },
  ];
  if (!hostComplete) report.pending.push({ task: 'T4', detail: 'bundled Host/launcher incomplete' });
  add('release_not_claimed_and_later_gates_disclosed', report.releaseReady === false && report.installable === false && report.pending.some(item => item.task === 'T5b') && report.pending.some(item => item.task === 'T9'), 'release/pending disclosure');
  report.t1SkeletonPass = report.errors.length === 0;
  report.releaseReady = false;
  report.installable = false;
  if (report.t1SkeletonPass && keepDir) {
    fs.mkdirSync(keepDir, { recursive: true });
    const kept = path.join(keepDir, info.filename);
    fs.copyFileSync(tarball, kept);
    report.keptTarball = toPosix(kept);
  }
  report.ok = stage === 't1' || stage === 't4' ? report.errors.length === 0 : false;
} catch (error) {
  if (report.errors.length === 0) report.errors.push(String(error?.message || error));
  report.ok = false;
  report.t1SkeletonPass = false;
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
}
if (reportFile) {
  fs.mkdirSync(path.dirname(reportFile), { recursive: true });
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
}
const summary = {
  schema: report.schema, stage: report.stage, ok: report.ok, t1SkeletonPass: report.t1SkeletonPass, t4HostPass: report.t4HostPass, hostPending: report.hostPending, releaseReady: report.releaseReady, installable: report.installable,
  package: report.gate?.package ?? null, version: report.gate?.version ?? null, tarball: report.tarball ?? null, fileCount: report.fileCount ?? null,
  checks: { total: report.checks.length, passed: report.checks.filter(item => item.ok).length, failed: report.checks.filter(item => !item.ok).length },
  errors: report.errors, pending: report.pending ?? [], runtimeSelfcheckFromExtractedTarball: report.runtimeSelfcheckFromExtractedTarball ?? null, clientSelfcheckFromExtractedTarball: report.clientSelfcheckFromExtractedTarball ?? null, bundleSelfcheckFromExtractedTarball: report.bundleSelfcheckFromExtractedTarball ?? null, host: report.host ?? null, keptTarball: report.keptTarball ?? null,
};
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
process.exitCode = report.ok ? 0 : 1;
