import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const stage = (args.find(arg => arg.startsWith('--stage=')) || '').split('=')[1] || (args.includes('--stage') ? args[args.indexOf('--stage') + 1] : 't1');
const prepack = args.includes('--prepack');
const jsonOutput = args.includes('--json') && !prepack;
const expectedName = '@550w/dsh-moss-team';
const expectedVersion = '0.3.1-rc.3';
const expectedDshRange = '^0.3.0-rc.1 || ^0.4.0-rc.1';
const hostRelative = 'host/win-x64/DshMossTeam.Host.exe';
const hostManifestRelative = 'host/host-build.manifest.json';
const hostLauncherFiles = ['host/acl.js', 'host/runtime.mjs', 'host/cli.mjs'];
const checks = [];
const pending = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 300) }); return Boolean(ok); };
let t3ok = true;
const checkT3 = (name, ok, detail = '') => { const passed = check(name, ok, detail); if (!passed) t3ok = false; return passed; };
let t6ok = true;
const checkT6 = (name, ok, detail = '') => { const passed = check(name, ok, detail); if (!passed) t6ok = false; return passed; };
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const normalizedFileSha = file => crypto.createHash('sha256').update(Buffer.from(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), 'utf8')).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const bundleRowsOf = text => [...text.matchAll(/^ {4}- id: ([A-Za-z0-9._-]+)\n {6}name: '([^']+)'/gm)].map(match => ({ rowId: match[1], moduleName: match[2] }));

let pkg = null;
let manifest = null;
let bundleContract = null;
try { pkg = readJson(path.join(packageDir, 'package.json')); } catch (error) { check('manifest_readable', false, error?.code || 'invalid_json'); }
if (pkg) {
  check('package_name', pkg.name === expectedName, `got ${pkg.name}`);
  check('package_version_t1_nonlatest_target', pkg.version === expectedVersion, `got ${pkg.version}`);
  check('package_not_private', !Object.prototype.hasOwnProperty.call(pkg, 'private') || pkg.private === false, 'private must be absent or false');
  check('license_mit_and_file', pkg.license === 'MIT' && fs.existsSync(path.join(packageDir, 'LICENSE')), 'MIT license/file required');
  check('description_author_keywords', typeof pkg.description === 'string' && pkg.description.length > 0 && typeof pkg.author === 'string' && pkg.author.length > 0 && Array.isArray(pkg.keywords) && pkg.keywords.length > 0, 'description/author/keywords required');
  check('license_file_nonempty', fs.existsSync(path.join(packageDir, 'LICENSE')) && fs.statSync(path.join(packageDir, 'LICENSE')).size > 200, 'LICENSE missing/empty');
  const readmeText = fs.existsSync(path.join(packageDir, 'README.md')) ? fs.readFileSync(path.join(packageDir, 'README.md'), 'utf8') : '';
  check('readme_package_facing', readmeText.includes('0.3.1-rc.3') && readmeText.includes('预发布候选') && readmeText.includes('未签名') && readmeText.includes('docs/upgrade-0.3.1-rc.3.md') && readmeText.includes('docs/rollback-0.3.1-rc.3.md') && readmeText.includes('docs/known-limitations-0.3.1-rc.3.md'), 'README must describe final rc candidate and link packaged docs');
  const packagedDocs = ['README.md', 'upgrade-0.3.1-rc.3.md', 'rollback-0.3.1-rc.3.md', 'known-limitations-0.3.1-rc.3.md'];
  const docsRoot = path.join(packageDir, 'docs');
  const repoDocsRoot = path.resolve(packageDir, '..', 'docs');
  const docsPresent = packagedDocs.every(name => fs.existsSync(path.join(docsRoot, name)) && fs.existsSync(path.join(repoDocsRoot, name)));
  const docsBytesEqual = docsPresent && packagedDocs.every(name => fs.readFileSync(path.join(docsRoot, name)).equals(fs.readFileSync(path.join(repoDocsRoot, name))));
  const docsCleanText = docsPresent && packagedDocs.every(name => { const bytes = fs.readFileSync(path.join(docsRoot, name)); const text = bytes.toString('utf8'); return !(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) && !text.includes('\r\n') && text.endsWith('\n'); });
  const docsUserFacing = docsPresent && packagedDocs.every(name => !/(^|[^A-Za-z0-9])(T[0-9]|T5b|m284|m129)([^A-Za-z0-9]|$)|tasks\//.test(fs.readFileSync(path.join(docsRoot, name), 'utf8')));
  check('packaged_docs_present', docsPresent, 'package docs and repository docs must both exist');
  check('packaged_docs_match_repository', docsBytesEqual, 'node/docs and docs must be byte-identical');
  check('packaged_docs_lf_no_bom', docsCleanText, 'docs must be UTF-8 LF without BOM and end with newline');
  check('packaged_docs_user_facing', docsUserFacing, 'docs must not contain internal workline ids or task paths');
  const mainTarget = pkg.main ? path.resolve(packageDir, pkg.main) : '';
  check('main_exists', Boolean(mainTarget) && mainTarget.startsWith(packageDir + path.sep) && fs.existsSync(mainTarget) && fs.statSync(mainTarget).isFile(), pkg.main);
  check('exports_dot_matches_main', pkg.exports?.['.'] === pkg.main, 'exports[.] must match main');
  const clientTarget = pkg.exports?.['./client'];
  checkT3('exports_client_unified_resolvable', clientTarget === './client-unified.js' && fs.existsSync(path.join(packageDir, clientTarget)) && fs.statSync(path.join(packageDir, clientTarget)).isFile(), `T3 unified client must be ./client-unified.js (got ${clientTarget})`);
  check('exports_package_json', pkg.exports?.['./package.json'] === './package.json', 'exports[./package.json] required');
  check('dsh_bundle_patch_exists', Boolean(pkg.dsh?.bundle?.patch) && fs.existsSync(path.resolve(packageDir, pkg.dsh.bundle.patch)), 'dsh.bundle.patch missing');
  const patchPath = pkg.dsh?.bundle?.patch ? path.resolve(packageDir, pkg.dsh.bundle.patch) : '';
  const patchText = patchPath && fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : '';
  const packageSubpaths = [...patchText.matchAll(/@550w\/dsh-moss-team\/[A-Za-z0-9._-]+/g)].map(match => match[0]);
  const allowedPackageSubpaths = new Set(['@550w/dsh-moss-team/preset-identity', '@550w/dsh-moss-team/preset-closing', '@550w/dsh-moss-team/tool-team-member']);
  check('t2_bundle_self_activation', patchText.includes('- id: dsh-moss-team') && patchText.includes("name: '@550w/dsh-moss-team'") && packageSubpaths.every(item => allowedPackageSubpaths.has(item)), 'global package host entry must self-activate with only identity/closing preset subpaths');
  check('t2_full_moss_team_preset', patchText.includes('- id: preset-moss-team') && patchText.includes("name: '@deepseek-ai/dsh-agent-preset'") && patchText.includes('id: moss-team') && patchText.includes('name: 团队模式'), 'moss-team agent preset definition missing');
  const bundleRows = bundleRowsOf(patchText);
  const rawTopLevelIds = [...patchText.matchAll(/^ {4}- id: [A-Za-z0-9._-]+\s*$/gm)].map(match => match[0].trim());
  check('bundle_patch_single_insert_block', (patchText.match(/^- insert:\s*$/gm) || []).length === 1, 'bundle patch must have exactly one top-level insert block');
  check('bundle_patch_top_level_rows_exact_unique', rawTopLevelIds.length === 2 && bundleRows.length === 2 && new Set(bundleRows.map(row => row.rowId)).size === 2 && bundleRows[0].rowId === 'dsh-moss-team' && bundleRows[0].moduleName === expectedName && bundleRows[1].rowId === 'preset-moss-team' && bundleRows[1].moduleName === '@deepseek-ai/dsh-agent-preset', JSON.stringify(bundleRows));
  const expectedInject = ['@deepseek-ai/dsh-api-session-controller', '@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar-right', '@deepseek-ai/dsh-client-ui-workspace', '@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-plugin-manager'];
  const declaredInject = Array.isArray(pkg.dsh?.client?.inject) ? pkg.dsh.client.inject : [];
  check('dsh_client_web_inject_union', pkg.dsh?.client?.platform === 'web' && declaredInject.length === expectedInject.length && new Set(declaredInject).size === expectedInject.length && expectedInject.every(name => declaredInject.includes(name)), JSON.stringify(declaredInject));
  const iconRel = pkg.icon;
  const iconFile = typeof iconRel === 'string' ? path.resolve(packageDir, iconRel) : '';
  let iconInside = false;
  let iconSize = 0;
  let iconText = '';
  try {
    if (iconFile && fs.existsSync(iconFile) && fs.statSync(iconFile).isFile()) {
      const relative = path.relative(fs.realpathSync(packageDir), fs.realpathSync(iconFile));
      iconInside = relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      iconSize = fs.statSync(iconFile).size;
      iconText = fs.readFileSync(iconFile, 'utf8');
    }
  } catch {}
  const iconValid = typeof iconRel === 'string' && iconRel === './icon.svg' && !path.isAbsolute(iconRel) && !/^[A-Za-z][A-Za-z\d+.-]*:/.test(iconRel) && iconInside && iconSize > 0 && iconSize <= 256 * 1024 && /^<svg\b/i.test(iconText.trim()) && iconText.includes('xmlns="http://www.w3.org/2000/svg"') && !/<script\b/i.test(iconText) && !/https?:\/\//i.test(iconText.replace('http://www.w3.org/2000/svg', ''));
  check('bundle_icon_relative_bounded_svg', iconValid, `icon=${iconRel} size=${iconSize} inside=${iconInside}`);
  check('exports_icon_and_bundle_patch', pkg.exports?.['./icon'] === './icon.svg' && pkg.exports?.['./cordis.patch.yml'] === './cordis.patch.yml', 'exports must expose ./icon and ./cordis.patch.yml');
  const localeData = {};
  let localeValid = true;
  for (const language of ['en', 'zh']) {
    const relative = `./locale/${language}.json`;
    const file = path.resolve(packageDir, relative);
    let parsed = null;
    try { parsed = readJson(file); } catch { localeValid = false; }
    const title = parsed?.meta?.title;
    const description = parsed?.meta?.description;
    localeData[language] = { title: title ?? null, description: description ?? null };
    if (!title || !description || typeof title !== 'string' || typeof description !== 'string') localeValid = false;
    check(`exports_locale_${language}_resolvable`, pkg.exports?.[relative] === relative && fs.existsSync(file) && fs.statSync(file).isFile(), `missing or unexported ${relative}`);
  }
  check('bundle_locales_en_zh_valid', localeValid && localeData.en.title === 'MOSS团队' && localeData.zh.title === 'MOSS团队' && /[\u4e00-\u9fff]/.test(localeData.zh.description) && /\bDSH\b/.test(localeData.en.description), JSON.stringify(localeData));
  for (const pattern of ['cordis.patch.yml', 'icon.svg', 'locale/*.json']) check(`files_whitelist_bundle_metadata_${pattern}`, (pkg.files || []).includes(pattern), 'bundle metadata files entry missing');
  check('bundle_unified_client_same_package_identity', bundleRows[0]?.moduleName === pkg.name && pkg.exports?.['./client'] === './client-unified.js' && pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'single package row must own host main and unified client');
  bundleContract = { primaryRow: bundleRows[0] ?? null, rows: bundleRows, icon: { path: iconRel, bytes: iconSize, dataUriPrefix: iconValid ? 'data:image/svg+xml;base64,' : null }, locales: localeData, clientInject: declaredInject };
  const nativePlugins = [
    '@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-present',
    '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-subagent-control',
    '@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-tool-agent-team', '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-web',
    '@deepseek-ai/dsh-tool-cordis', '@deepseek-ai/dsh-tool-document', '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-command-compact',
    '@deepseek-ai/dsh-compaction-tool-result-pruner', '@deepseek-ai/dsh-terminal', '@deepseek-ai/dsh-terminal-bash', '@deepseek-ai/dsh-tool-bash-persistent', '@deepseek-ai/dsh-tool-pwsh-persistent',
    '@550w/dsh-moss-team/preset-identity', '@550w/dsh-moss-team/preset-closing',
    '@550w/dsh-moss-team/tool-team-member',
  ];
  for (const plugin of nativePlugins) check(`t2_preset_plugin_${plugin}`, patchText.includes(`name: '${plugin}'`), 'missing native preset plugin');
  check('t2_dmt_guard_module_present', fs.existsSync(path.join(packageDir, 'adapter', 'tool-scope.js')) && fs.readFileSync(path.join(packageDir, 'adapter', 'tool-scope.js'), 'utf8').includes('createDmtToolScope') && fs.readFileSync(path.join(packageDir, 'adapter', 'host-plugin.js'), 'utf8').includes('createDmtToolScope'), 'dmt preset guard module/wiring missing');
  check('t2_identity_closing_modules_present', ['preset-identity.js', 'preset-closing.js'].every(file => fs.existsSync(path.join(packageDir, 'adapter', file))) && fs.readFileSync(path.join(packageDir, 'adapter', 'preset-identity.js'), 'utf8').includes('你是隶属于 MOSS 团队的 AI Agent，服从MOSS团队纪律。') && fs.readFileSync(path.join(packageDir, 'adapter', 'preset-closing.js'), 'utf8').includes('执行指引已经加载完毕'), 'identity/closing preset modules missing');
  check('t7_member_collab_modules_present', ['tool-team-member.js', 'team-auto-enable.js', 'member-bindings.js'].every(file => fs.existsSync(path.join(packageDir, 'adapter', file))) && fs.readFileSync(path.join(packageDir, 'adapter', 'host-plugin.js'), 'utf8').includes('createMemberBindingResolver') && fs.readFileSync(path.join(packageDir, 'adapter', 'host-plugin.js'), 'utf8').includes('attachTeamAutoEnable'), 'member collaboration modules/wiring missing');
  check('t7_member_collab_preset_rows', patchText.includes('- id: tool-team-member') && patchText.includes("name: '@550w/dsh-moss-team/tool-team-member'") && /- id: tool-subagent-control\s+name: '@deepseek-ai\/dsh-tool-subagent-control'\s+config:\s+interrupt: true/.test(patchText), 'member collaboration preset rows or interrupt:true missing');
  for (const plugin of ['@deepseek-ai/dsh-tool-agent-team', '@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow']) check(`t7_preset_plugin_${plugin}`, patchText.includes(`name: '${plugin}'`), 'missing member collaboration preset plugin');
  pending.push({ task: 'T9', code: 't2_real_dsh_tool_matrix_pending', detail: 'T2 self-activating patch/full preset/static dmt guard are source-complete; real rc.4 install + visible tool matrix remain T9' });
  pending.push({ task: 'T9', code: 't7_real_dsh_member_collab_pending', detail: 'T7 member collaboration tool registration/scope/handlers are source-complete with rc.4 API probes; real DSH spawn/notify/list/wait/interrupt end-to-end remains T9' });
  check('engines_node', pkg.engines?.node === '>=24', 'node engine >=24 required for built-in node:sqlite durable constraint state');
  check('engines_dsh_declared', typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.length > 0, 'engines.dsh required');
  check('engines_dsh_runtime_matrix', pkg.engines?.dsh === expectedDshRange, `engines.dsh must be ${expectedDshRange}`);
  const dshPeers = Object.keys(pkg.peerDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/'));
  check('peer_dsh_runtime_matrix', dshPeers.length === 8 && dshPeers.every(name => pkg.peerDependencies[name] === expectedDshRange) && pkg.peerDependencies?.react === '^18.2.0', JSON.stringify(Object.fromEntries(dshPeers.map(name => [name, pkg.peerDependencies[name]]))));
  const conditionalRows = [...patchText.matchAll(/^ {14}- id: (workflow-ptc|tool-workflow)\n {16}name: '([^']+)'\n {16}disabled: !!js "([^"]+)"/gm)].map(match => ({ rowId: match[1], moduleName: match[2], expression: match[3] }));
  check('preset_removed_upstream_rows_conditionally_disabled', conditionalRows.length === 2 && conditionalRows[0].rowId === 'workflow-ptc' && conditionalRows[0].moduleName === '@deepseek-ai/dsh-workflow-ptc' && conditionalRows[1].rowId === 'tool-workflow' && conditionalRows[1].moduleName === '@deepseek-ai/dsh-tool-workflow' && conditionalRows.every(row => row.expression.includes("ctx.get('profileContext')?.runtimeVersion") && row.expression.includes('b >= 4')) && /- id: workflow-ptc\s+name: '@deepseek-ai\/dsh-workflow-ptc'\s+disabled: !!js "[^"]+"\s+config:\s+provider: spawn\s+- id: tool-workflow\s+name: '@deepseek-ai\/dsh-tool-workflow'\s+disabled: !!js "[^"]+"/.test(patchText), JSON.stringify(conditionalRows.map(row => row.rowId)));
  for (const peer of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools']) check(`peer_${peer}`, typeof pkg.peerDependencies?.[peer] === 'string' && pkg.peerDependencies[peer].length > 0, 'required peer missing');
  check('peer_meta_optional_ui_react_agent_team', ['@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar-right', '@deepseek-ai/dsh-client-ui-workspace', '@deepseek-ai/dsh-client-ui-settings', 'react', '@deepseek-ai/dsh-agent-team', '@deepseek-ai/dsh-tool-agent-team'].every(name => pkg.peerDependenciesMeta?.[name]?.optional === true), 'optional peers metadata missing');
  check('files_array_present', Array.isArray(pkg.files) && pkg.files.length > 0, 'files whitelist required');
  const filePatterns = new Set(pkg.files || []);
  for (const pattern of ['adapter/*.js', 'constraint/*.js', 'constraint/builtins/*.js', 'constraint/spec/**/*.json', 'contracts/tools/v1/*.params.schema.json', 'prompts/*.md', 'ui/*.js', 'client-gate-plugin.js', 'cordis.patch.yml', 'runtime-assets.manifest.json', 'docs/*.md']) check(`files_whitelist_${pattern}`, filePatterns.has(pattern), 'missing files entry');
  for (const pattern of ['client-unified.js', 'client-build.manifest.json']) checkT3(`files_whitelist_${pattern}`, filePatterns.has(pattern), 'missing T3 unified client files entry');
  checkT3('no_gate_only_or_legacy_source_in_files', !(pkg.files || []).some(pattern => /dsh-ui\/|client-gate-entry\.js/.test(pattern)), 'legacy source and interim gate-only entry must not be packed');
  for (const pattern of ['host/*.js', 'host/*.mjs', 'host/host-build.manifest.json', 'host/win-x64/**']) check('files_whitelist_' + pattern, filePatterns.has(pattern), 'missing host files entry');
  check('bin_moss_team_host_cli', pkg.bin?.['moss-team-host'] === './host/cli.mjs' && fs.existsSync(path.join(packageDir, 'host', 'cli.mjs')), 'bin.moss-team-host required');
  for (const script of ['build:host', 'build:client', 'check:client']) check('script_' + script, typeof pkg.scripts?.[script] === 'string' && pkg.scripts[script].length > 0, 'missing package build script');
  check('no_broad_or_forbidden_whitelist', !(pkg.files || []).some(pattern => /client-bundle|client-gate-entry\.js|dsh-ui\/|test\/|harness\/|node_modules|^\.?\/?$|^\.$|^\*$/.test(pattern)), 'forbidden broad whitelist entry');
  for (const script of ['sync:runtime-assets', 'check:runtime-assets', 'verify:package', 'selfcheck:pack', 'prepack', 'prepublishOnly']) check(`script_${script}`, typeof pkg.scripts?.[script] === 'string' && pkg.scripts[script].length > 0, 'missing package script');
  for (const script of ['build:client', 'check:client']) checkT3(`script_${script}`, typeof pkg.scripts?.[script] === 'string' && pkg.scripts[script].length > 0, 'missing T3 client build script');
}

try {
  manifest = readJson(path.join(packageDir, 'runtime-assets.manifest.json'));
  check('manifest_schema', manifest.schema === 'moss-team-runtime-assets/v1', manifest.schema);
  check('manifest_identity', manifest.package === expectedName && manifest.version === expectedVersion, `${manifest.package}@${manifest.version}`);
const expectedCounts = { toolsParams: 33, adapter: 39, prompts: 6, constraint: 25, ui: 21, packageRuntimeFiles: 5, hostRuntime: 4, hostBinaries: 8 };
  checkT3('manifest_counts_minimum', Object.entries(expectedCounts).every(([group, count]) => manifest.groups?.[group]?.length === count), JSON.stringify(manifest.counts));
  const seen = new Set();
  for (const [group, entries] of Object.entries(manifest.groups || {})) {
    for (const entry of entries) {
      const full = path.join(packageDir, entry.path);
      const exists = fs.existsSync(full) && fs.statSync(full).isFile();
      if (!exists) { check(`asset_exists_${entry.path}`, false, 'missing packaged runtime asset'); continue; }
      const raw = fs.readFileSync(full);
      const bytes = entry.encoding === 'binary' ? raw : Buffer.from(raw.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
      const good = bytes.length === entry.bytes && crypto.createHash('sha256').update(bytes).digest('hex') === entry.sha256 && !seen.has(entry.path);
      if (!good) check(`asset_hash_unique_${group}_${entry.path}`, false, 'size/hash mismatch or duplicate');
      seen.add(entry.path);
    }
  }
  check('manifest_all_assets_verified', checks.every(item => item.ok), 'one or more manifest assets failed');
  const promptNames = manifest.groups.prompts.map(entry => path.basename(entry.path)).sort();
  check('six_prompt_seeds_exact', JSON.stringify(promptNames) === JSON.stringify(['analyst.md', 'developer.md', 'discipline.md', 'leader.md', 'reviewer.md', 'team.md']), promptNames.join(','));
  const constraintPaths = new Set(manifest.groups.constraint.map(entry => entry.path));
  for (const required of ['constraint/spec/registry/port-registry.v1.json', 'constraint/spec/registry/trigger-registry.v1.json', 'constraint/spec/schemas/constraint-config.v1.schema.json', 'constraint/spec/schemas/constraint-request.v1.schema.json', 'constraint/spec/schemas/constraint-result.v1.schema.json', 'constraint/spec/schemas/constraint-rule-set.v1.schema.json', 'constraint/spec/examples/request.pre-execute.v1.json', 'constraint/spec/examples/result.pre-execute.deny.v1.json']) check(`constraint_asset_${required}`, constraintPaths.has(required), 'required constraint spec missing');
  const toolsNames = manifest.groups.toolsParams.map(entry => path.basename(entry.path).replace('.params.schema.json', '')).sort();
  check('tools_params_33_unique', toolsNames.length === 33 && new Set(toolsNames).size === 33 && toolsNames.every(name => name.startsWith('dmt_')), toolsNames.join(','));
  const unifiedAsset = manifest.groups.packageRuntimeFiles.find(entry => entry.path === 'client-unified.js');
  checkT3('unified_client_real_asset_present', Boolean(unifiedAsset && unifiedAsset.bytes > 800000), unifiedAsset?.bytes ?? 0);
  checkT3('legacy_source_and_gate_only_not_in_manifest', !Object.values(manifest.groups || {}).flat().some(entry => entry.path === 'dsh-ui/legacy-client.js' || entry.path === 'client-gate-entry.js'), 'legacy source/gate-only entry must not be in packaged manifest');
  check('no_test_harness_assets_in_manifest', Object.values(manifest.groups || {}).flat().every(entry => !/(^|\/)(test|harness)\/|^dsh-ui\/|^client-gate-entry\.js$|\.test\.mjs$|client-bundle\.js$|\.pdb$/i.test(entry.path)), 'forbidden asset in manifest');
} catch (error) {
  check('runtime_manifest_readable', false, error?.code || error?.message || 'manifest error');
}

const sync = spawnSync(process.execPath, [path.join(packageDir, 'scripts', 'sync-runtime-assets.mjs'), '--check'], { encoding: 'utf8', cwd: packageDir, windowsHide: true });
let syncResult = null;
try { syncResult = JSON.parse(String(sync.stdout || '').trim()); } catch {}
check('canonical_contracts_sync_check', sync.status === 0 && syncResult?.ok === true && Array.isArray(syncResult?.mismatches) && syncResult.mismatches.length === 0, syncResult?.mismatches?.join(',') || String(sync.stderr || sync.status));

const clientBuild = spawnSync(process.execPath, [path.join(packageDir, 'scripts', 'build-client.mjs'), '--check'], { encoding: 'utf8', cwd: packageDir, windowsHide: true });
let clientResult = null;
try { clientResult = JSON.parse(String(clientBuild.stdout || '').trim()); } catch {}
checkT3('client_build_reproducible_check', clientBuild.status === 0 && clientResult?.ok === true && Array.isArray(clientResult?.mismatches) && clientResult.mismatches.length === 0, clientResult?.mismatches?.join(',') || String(clientBuild.stderr || clientBuild.status));
let clientManifest = null;
try { clientManifest = readJson(path.join(packageDir, 'client-build.manifest.json')); } catch {}
const productFile = path.join(packageDir, 'client-unified.js');
let productText = '';
try { productText = fs.readFileSync(productFile, 'utf8'); } catch {}
const productLogicalBytes = Buffer.from(productText.replace(/\r\n/g, '\n'), 'utf8');
const productSha = crypto.createHash('sha256').update(productLogicalBytes).digest('hex');
checkT3('client_product_present_and_sized', productLogicalBytes.length > 850000, productLogicalBytes.length);
checkT3('client_product_matches_build_manifest', Boolean(clientManifest) && clientManifest.schema === 'moss-team-client-build/v1' && clientManifest.moduleId === expectedName && clientManifest.product?.path === 'client-unified.js' && clientManifest.product?.bytes === productLogicalBytes.length && clientManifest.product?.sha256 === productSha && clientManifest.sources?.length === 2, 'client-build.manifest.json product/source mismatch');
  checkT3('client_product_sources_hash_pinned', Boolean(clientManifest) && clientManifest.sources?.some(source => source.role === 'gate' && source.path === 'client-gate-entry.js' && source.packaged === false && fs.existsSync(path.join(packageDir, source.path)) && normalizedFileSha(path.join(packageDir, source.path)) === source.sha256) && clientManifest.sources?.some(source => source.role === 'legacy-ui' && source.path === 'dsh-ui/legacy-client.js' && source.packaged === false && source.provenancePatchedSha256 === 'b3d663eb97b7c3388f3aacb85f2c2f7af20e6a694e34f17fae869639f276e3a8'), 'client source hash/provenance mismatch');
checkT3('client_product_single_package_module', (productText.match(/window\.__ModuleLoader__\.load\(/g) || []).length === 1 && productText.includes(`\tid: "${expectedName}",`) && !productText.includes('@moss-team/dsh-adapter'), 'single module registration with package name required and stale adapter id forbidden');
for (const marker of ['function createGate', '__MOSS_CLIENT_GATE__', '/moss-team/client/health', '/moss-team/client/authority', 'const KIND = "moss-tasks"', 'rightTabs.register({', 'DISCUSSION_ACTION_HINTS', 'data-moss-task-row', 'data-moss-discussion-action', 'TeamModelSettingsButton']) {
  checkT3(`client_product_marker_${marker}`, productText.includes(marker), 'missing unified client marker: ' + marker);
}
for (const marker of ['data-moss-migration-notice', 'data-moss-migration-send', '/moss-team/client/migration/notice', '/moss-team/client/migration/notice/send', '检测到旧格式的活跃任务数据，是否开始迁移？', 'leader 当前不在线或尚未绑定']) {
  checkT6(`t6_product_marker_${marker}`, productText.includes(marker), 'missing T6 migration notice marker: ' + marker);
}
const gateSourceText = fs.existsSync(path.join(packageDir, 'client-gate-entry.js')) ? fs.readFileSync(path.join(packageDir, 'client-gate-entry.js'), 'utf8') : '';
checkT6('t6_migration_notice_input_dock', productText.includes('data-moss-migration-notice') && productText.includes('data-moss-migration-send') && productText.includes('/moss-team/client/migration/notice/send') && productText.includes('MigrationNoticeDock') && productText.includes('conversation.input.overlay') && !gateSourceText.includes('data-moss-migration-notice'), 'migration notice must live in the conversation input overlay, not the gate body overlay');
checkT6('t6_adapter_first_board_and_notice_present', ['adapter/first-board.js', 'adapter/migration-notice.js'].every(name => manifest.groups?.adapter?.some(entry => entry.path === name) && fs.existsSync(path.join(packageDir, name))), 'adapter/first-board.js and adapter/migration-notice.js must be packaged runtime assets');
const firstBoardSource = fs.existsSync(path.join(packageDir, 'adapter', 'first-board.js')) ? fs.readFileSync(path.join(packageDir, 'adapter', 'first-board.js'), 'utf8') : '';
checkT6('t6_first_board_guards', firstBoardSource.includes('/v1/workspace-teams/bootstrap') && firstBoardSource.includes('bootstrap_not_allowed') && firstBoardSource.includes("allowedPresets = ['moss-team']") && firstBoardSource.includes('workspace_already_bound'), 'first-board preset/owner/conflict guards missing');
const noticeSource = fs.existsSync(path.join(packageDir, 'adapter', 'migration-notice.js')) ? fs.readFileSync(path.join(packageDir, 'adapter', 'migration-notice.js'), 'utf8') : '';
checkT6('t6_migration_notice_read_only_and_prompt_bridge', noticeSource.includes('scanLegacyWorkspace') && noticeSource.includes('sendConfirmedMigrationPrompt') && noticeSource.includes('automaticImport: false') && noticeSource.includes('automaticDelete: false') && !noticeSource.includes('writeFile') && !noticeSource.includes('appendFile'), 'migration notice must be read-only detection + confirmed prompt bridge only');
checkT6('t6_unified_client_build_matches_notice', clientResult?.ok === true && clientManifest?.sources?.some(source => source.role === 'gate' && source.sha256 === normalizedFileSha(path.join(packageDir, 'client-gate-entry.js'))), 'gate source change was not rebuilt into client-unified.js');
checkT3('client_manifest_asset_hashes_match', Boolean(clientManifest?.product) && manifest?.groups?.packageRuntimeFiles?.some(entry => entry.path === 'client-unified.js' && entry.bytes === productLogicalBytes.length && entry.sha256 === productSha) && manifest?.groups?.packageRuntimeFiles?.some(entry => entry.path === 'client-build.manifest.json' && fs.existsSync(path.join(packageDir, 'client-build.manifest.json'))), 'runtime manifest client asset mismatch');

const hostPath = path.join(packageDir, ...hostRelative.split('/'));
const hostPresent = fs.existsSync(hostPath) && fs.statSync(hostPath).isFile() && fs.statSync(hostPath).size > 0;
for (const relative of hostLauncherFiles) check(`host_launcher_${relative}`, fs.existsSync(path.join(packageDir, ...relative.split('/'))), 'host launcher module missing');
let hostBuildManifest = null;
let hostBinaryFilesVerified = 0;
let hostExecutableSha256 = null;
try {
  hostBuildManifest = JSON.parse(fs.readFileSync(path.join(packageDir, ...hostManifestRelative.split('/')), 'utf8'));
  check('host_build_manifest_schema', hostBuildManifest.schema === 'moss-team-host-build/v1', hostBuildManifest.schema);
  check('host_build_identity', hostBuildManifest.package === expectedName && hostBuildManifest.version === expectedVersion && hostBuildManifest.runtimeIdentifier === 'win-x64' && hostBuildManifest.selfContained === true, `${hostBuildManifest.package}@${hostBuildManifest.version}`);
  check('host_build_file_count', Array.isArray(hostBuildManifest.files) && hostBuildManifest.files.length === 8 && hostBuildManifest.fileCount === 8, hostBuildManifest.fileCount);
  const hostDir = path.join(packageDir, 'host', 'win-x64');
  const actualHostFiles = fs.existsSync(hostDir) ? fs.readdirSync(hostDir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? fs.readdirSync(path.join(hostDir, entry.name)).map(name => `${entry.name}/${name}`) : [entry.name]).sort() : [];
  const manifestPaths = hostBuildManifest.files.map(entry => entry.path).sort();
  check('host_build_directory_exact', JSON.stringify(actualHostFiles) === JSON.stringify(manifestPaths), `actual=${actualHostFiles.length} manifest=${manifestPaths.length}`);
  let totalBytes = 0;
  const badHostFiles = [];
  for (const entry of hostBuildManifest.files) {
    const full = path.join(hostDir, ...entry.path.split('/'));
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) { badHostFiles.push(entry.path); continue; }
    const raw = fs.readFileSync(full);
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    if (raw.length !== entry.bytes || hash !== entry.sha256) badHostFiles.push(entry.path);
    totalBytes += raw.length;
    hostBinaryFilesVerified += 1;
    if (entry.path === 'DshMossTeam.Host.exe') hostExecutableSha256 = hash;
  }
  check('host_build_files_hash_verified', badHostFiles.length === 0, badHostFiles.join(','));
  check('host_build_total_bytes', totalBytes === hostBuildManifest.totalBytes, `${totalBytes} vs ${hostBuildManifest.totalBytes}`);
  check('host_build_forbidden_output_absent', !hostBuildManifest.files.some(entry => /M132PumpHarness|Hooks\.Harness|\.Tests\.|\.(pdb|cs|csproj|nupkg|snupkg)$/i.test(entry.path)), 'forbidden publish output');
  check('host_executable_present_and_manifest_hash', hostPresent && hostExecutableSha256 === hostBuildManifest.files.find(entry => entry.path === 'DshMossTeam.Host.exe')?.sha256, hostExecutableSha256 || 'missing');
} catch (error) {
  check('host_build_manifest_readable', false, error?.code || error?.message || 'host manifest error');
}
const hostComplete = hostPresent && hostLauncherFiles.every(relative => fs.existsSync(path.join(packageDir, ...relative.split('/')))) && Boolean(hostBuildManifest) && hostBinaryFilesVerified === 8 && checks.filter(item => item.name.startsWith('host_')).every(item => item.ok);
if (!hostComplete) pending.push({ task: 'T4', code: 'host_t4_incomplete', path: hostRelative, detail: 'bundled win-x64 Host and/or Node launcher incomplete' });
if (stage === 't4' || stage === 'release') check('host_t4_complete_and_verifiable', hostComplete, 'T4 bundled Host/launcher/manifest incomplete');
pending.push({ task: 'T9', code: 't6_real_dsh_bootstrap_migration_pending', detail: 'T6 first-board bootstrap and migration notice verified in isolated Host/Node/DOM/fake only; real DSH rc.4 install + Chrome + real backend remain T9' });
pending.push({ task: 'T9', code: 't9_bundle_installed_visibility_and_lifecycle_pending', detail: 'Real rc.4 isolated-profile acceptance must re-read listBundles official:false/installed:true/enabled:true/availability:profile/removable:true with meta title/description/icon and locale en+zh, bundle.rows live entryId=include:<rowId>, exactly one Installed MOSS card, standard zero dmt_*, disable card removes host/UI/preset rows without override resurrection, enable restores once, removeBundle after isolated stop/restart removes dependency/card; canonical full T9/T5b still pending' });

const failed = checks.filter(item => !item.ok);
const stageIsRelease = stage === 'release';
if (stageIsRelease) {
  if (!hostComplete) check('release_requires_t4_host_complete', false, 'missing/invalid host exe or launcher: ' + hostRelative);
  check('release_requires_t2_t3_t5b_completion', false, 'T2/T3/T4/T6/T7 source integrated, but T5b constraints/defaults and T9 real DSH rc.4 acceptance are not completed');
  check('release_requires_t9_real_acceptance', false, 'T9 isolated real DSH rc.4 acceptance (including bundle visibility/rows/Installed card/lifecycle, T6 first-board, T7 collaboration, constraints) is still pending');
}
const releaseFailed = checks.filter(item => !item.ok);
const ok = stageIsRelease ? releaseFailed.length === 0 : failed.length === 0;
const t3Pass = Boolean(pkg) && t3ok;
const t6Pass = Boolean(pkg) && t6ok;
const report = {
  schema: 'moss-team-package-gate/v1',
  at: new Date().toISOString(),
  stage,
  package: pkg?.name ?? null,
  version: pkg?.version ?? null,
  nonPrivate: pkg ? !Object.prototype.hasOwnProperty.call(pkg, 'private') || pkg.private === false : false,
  t1SkeletonStatus: failed.length === 0 ? 'pass' : 'fail',
  t3UnifiedClient: t3Pass ? 'pass' : 'fail',
  t4HostStatus: hostComplete ? 'pass' : 'incomplete',
  t6BootstrapMigration: t6Pass ? 'pass' : 'fail',
  t6: {
    firstBoardEndpoint: 'POST /v1/workspace-teams/bootstrap',
    firstBoardClientRoute: 'dmt_board_init (unbound moss-team preset only)',
    migrationNoticeRoutes: ['/moss-team/client/migration/notice', '/moss-team/client/migration/notice/send'],
    legacyReadOnly: true,
    automaticImport: false,
    automaticDelete: false,
    realRc4Acceptance: 'pending:T9',
  },
  unifiedClient: {
    product: 'client-unified.js',
    moduleId: expectedName,
    bytes: productLogicalBytes.length,
    sha256: productSha,
    inject: clientManifest?.runtime?.inject ?? null,
    sources: clientManifest?.sources ?? null,
    reproducibleCheck: clientResult,
    packagedLegacySource: false,
    packagedGateOnlyEntry: false,
  },
  bundle: bundleContract,
  t9AcceptanceChecklist: [
    'tarball manifest dsh.bundle.patch/icon/exports/locale/files resolved from extracted package',
    'isolated rc.4 CLI install writes profile dependencies and dsh.profile.bundles exactly once without plain-dependency/incompatible/platform warnings',
    'listBundles official:false installed:true enabled:true availability:profile removable:true error absent with localized metadata and bounded icon data URI',
    'bundle.rows map only declared self-activated host+preset rows to live entryId=include:<rowId>; no orphan host/UI rows',
    'fresh Chrome Installed group shows one MOSS card with zh title/description/icon; moss-team full tools and standard zero dmt_*',
    'disable keeps dependency/card enabled:false and removes host/UI/preset live rows; enable restores once; removeBundle after isolated stop/restart clears dependency/card',
    'negative controls: junction-only or selected-only invisible, selected no-patch reports not-bundle, override does not resurrect removed rows',
  ],
  releaseReady: false,
  installable: false,
  host: { relativePath: hostRelative, present: hostPresent, complete: hostComplete, pending: !hostComplete, requiredForRelease: true, deferredTo: hostComplete ? null : 'T4', manifest: hostManifestRelative, launcherFiles: hostLauncherFiles, fileCount: hostBuildManifest?.fileCount ?? null, totalBytes: hostBuildManifest?.totalBytes ?? null, executableSha256: hostExecutableSha256, verifiedFiles: hostBinaryFilesVerified },
  pending: pending.filter((item, index, all) => all.findIndex(other => other.code === item.code) === index),
  assetCounts: manifest?.counts ?? null,
  canonicalSync: syncResult,
  checks: { total: checks.length, passed: checks.filter(item => item.ok).length, failed: checks.filter(item => !item.ok).length },
  failures: checks.filter(item => !item.ok),
  ok,
};
const rendered = JSON.stringify(report, null, 2);
if (jsonOutput) process.stdout.write(rendered + '\n');
else process.stderr.write(JSON.stringify({ stage, ok, t1SkeletonStatus: report.t1SkeletonStatus, t3UnifiedClient: report.t3UnifiedClient, t4HostStatus: report.t4HostStatus, t6BootstrapMigration: report.t6BootstrapMigration, releaseReady: false, installable: false, pending: report.pending.map(item => item.code), failures: report.failures }) + '\n');
process.exitCode = ok ? 0 : 1;
