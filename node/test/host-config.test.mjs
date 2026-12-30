import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CODE_DEFAULTS, KNOWN_ROLES, ENV_ONLY_KEYS, DEFAULT_HERO_TOOL_BLACKLIST, DEFAULT_COMMANDER_TOOL_WHITELIST,
  normalizeCompactionConfig, applyCompactionLayer, everyTurnsFor, compactionEnabledFor,
  isLeaderLocalToolAllowed, resolveHostConfig, loadHostConfigFiles, workspaceWorkflowCandidates, WORKFLOW_FILE_NAME,
} from '../adapter/host-config.js';
import { attachHost } from '../adapter/host-plugin.js';

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'moss-host-config-')); }

test('CFG-01 defaults: keepTurns=5, byRole leader25/developer8/analyst8/reviewer8, everyTurns=25, enabled=true; role/name resolution chain', () => {
  const d = CODE_DEFAULTS.compaction;
  assert.equal(d.enabled, true);
  assert.equal(d.everyTurns, 25);
  assert.equal(d.keepTurns, 5);
  assert.deepEqual(d.byRole, { leader: 25, developer: 8, analyst: 8, reviewer: 8 });
  assert.deepEqual(KNOWN_ROLES, ['leader', 'developer', 'analyst', 'reviewer']);
  assert.equal(everyTurnsFor(d, { role: 'leader' }), 25);
  assert.equal(everyTurnsFor(d, { role: 'developer' }), 8);
  assert.equal(everyTurnsFor(d, { role: 'analyst' }), 8);
  assert.equal(everyTurnsFor(d, { role: 'reviewer' }), 8);
  assert.equal(everyTurnsFor(d, { name: 'developer-3' }), 25, 'unknown name falls back to everyTurns');
  assert.equal(everyTurnsFor(d, {}), 25);
  assert.equal(compactionEnabledFor(d, { role: 'developer' }), true);
  // frozen defaults are not mutated by normalization
  const { config } = normalizeCompactionConfig({ keepTurns: 9, byRole: { developer: 3 } });
  assert.equal(config.keepTurns, 9);
  assert.equal(config.byRole.developer, 3);
  assert.equal(CODE_DEFAULTS.compaction.keepTurns, 5);
  assert.equal(CODE_DEFAULTS.compaction.byRole.developer, 8);
});

test('CFG-01 explicit everyTurns without byRole overrides every role tier including everyTurns=0 disable; enabled=false and 0 are never silently reset', () => {
  const zero = normalizeCompactionConfig({ everyTurns: 0 });
  assert.equal(zero.config.everyTurns, 0);
  assert.deepEqual(zero.config.byRole, { leader: 0, developer: 0, analyst: 0, reviewer: 0 });
  assert.equal(everyTurnsFor(zero.config, { role: 'leader' }), 0);
  assert.equal(everyTurnsFor(zero.config, { role: 'developer' }), 0);
  assert.equal(compactionEnabledFor(zero.config, { role: 'developer' }), false);
  assert.equal(zero.config.enabled, true, 'everyTurns=0 does not flip enabled; cadence 0 means disabled per role');
  assert.equal(zero.config.keepTurns, 5, 'keepTurns default remains 5');

  const off = normalizeCompactionConfig({ enabled: false, everyTurns: 0, keepTurns: 0 });
  assert.equal(off.config.enabled, false);
  assert.equal(off.config.everyTurns, 0);
  assert.equal(off.config.keepTurns, 0);
  assert.equal(compactionEnabledFor(off.config, { role: 'leader' }), false);

  const globalEvery = normalizeCompactionConfig({ everyTurns: 12 });
  assert.deepEqual(globalEvery.config.byRole, { leader: 12, developer: 12, analyst: 12, reviewer: 12 });
  assert.equal(globalEvery.config.everyTurns, 12);
});

test('CFG-01 explicit byRole overrides only listed roles; invalid or unknown entries warn and are ignored', () => {
  const { config, warnings } = normalizeCompactionConfig({ byRole: { leader: 30, developer: 4, nope: 5, analyst: -1, reviewer: '8' }, everyTurns: 99, keepTurns: 7 });
  assert.equal(config.byRole.leader, 30);
  assert.equal(config.byRole.developer, 4);
  assert.equal(config.byRole.analyst, 8, 'invalid role value keeps default');
  assert.equal(config.byRole.reviewer, 8, 'non-number role value keeps default');
  assert.equal(config.byRole.nope, undefined);
  assert.equal(config.keepTurns, 7);
  assert.equal(JSON.stringify(warnings).includes('nope'), true);
  assert.ok(warnings.some((w) => w.includes('analyst')), JSON.stringify(warnings));
  assert.ok(warnings.some((w) => w.includes('reviewer')), JSON.stringify(warnings));

  const bad = normalizeCompactionConfig({ enabled: 'yes', everyTurns: 1.5, keepTurns: -2, byRole: 'leader:25', byAgent: [] });
  assert.equal(bad.config.enabled, true);
  assert.equal(bad.config.everyTurns, 25);
  assert.equal(bad.config.keepTurns, 5);
  assert.deepEqual(bad.config.byRole, { leader: 25, developer: 8, analyst: 8, reviewer: 8 });
  assert.ok(bad.warnings.length >= 5, JSON.stringify(bad.warnings));

  const byAgent = normalizeCompactionConfig({ byAgent: { 'developer-2': 3, ' reviewer-1 ': 6, '': 9 }, byRole: { developer: 4 } });
  assert.deepEqual(byAgent.config.byAgent, { 'developer-2': 3, 'reviewer-1': 6 });
  assert.equal(everyTurnsFor(byAgent.config, { name: 'developer-2', role: 'developer' }), 3, 'byAgent wins over byRole');
  assert.equal(everyTurnsFor(byAgent.config, { name: 'developer-5', role: 'developer' }), 4);
  assert.equal(everyTurnsFor(byAgent.config, { name: 'reviewer-1', role: 'reviewer' }), 6);
  assert.equal(everyTurnsFor(byAgent.config, { name: 'analyst-1', role: 'analyst' }), 8);
  assert.equal(byAgent.warnings.some((w) => w.includes('空名字')), true);
});

test('CFG-01 layered compaction: defaults -> global -> workspace; everyTurns override rule applies per layer; byRole entries merge', () => {
  const r1 = resolveHostConfig({ global: { compaction: { everyTurns: 30 } } });
  assert.equal(r1.config.compaction.everyTurns, 30);
  assert.deepEqual(r1.config.compaction.byRole, { leader: 30, developer: 30, analyst: 30, reviewer: 30 });
  assert.equal(r1.config.compaction.keepTurns, 5);

  const r2 = resolveHostConfig({ global: { compaction: { everyTurns: 30 } }, workspace: { compaction: { byRole: { developer: 4 } } } });
  assert.equal(r2.config.compaction.everyTurns, 30);
  assert.equal(r2.config.compaction.byRole.leader, 30);
  assert.equal(r2.config.compaction.byRole.developer, 4, 'workspace byRole overrides global role tier');
  assert.equal(r2.config.compaction.byRole.analyst, 30);
  assert.equal(r2.config.compaction.keepTurns, 5);

  const r3 = resolveHostConfig({ workspace: { compaction: { enabled: false } } });
  assert.equal(r3.config.compaction.enabled, false);
  assert.equal(compactionEnabledFor(r3.config.compaction, { role: 'leader' }), false);

  const base = normalizeCompactionConfig({ byRole: { leader: 10 } }).config;
  const layered = applyCompactionLayer(base, { byRole: { reviewer: 2 } }, () => {});
  assert.equal(layered.byRole.leader, 10);
  assert.equal(layered.byRole.reviewer, 2);
  assert.equal(layered.byRole.developer, 8);
});

test('CFG-02 defaults: leader local tool policy blocks neither edit/write nor shell; explicit blacklist still applies', () => {
  assert.deepEqual([...CODE_DEFAULTS.leaderToolPolicy.toolBlacklist], []);
  assert.equal(CODE_DEFAULTS.leaderToolPolicy.blockEditWrite, false);
  assert.equal(CODE_DEFAULTS.leaderToolPolicy.requireShellTimeoutMs, false);
  for (const tool of ['edit', 'write', 'read', 'glob', 'grep', 'gitbash', 'pwsh', 'shell', 'dmt_create', 'dmt_list']) {
    assert.equal(isLeaderLocalToolAllowed(CODE_DEFAULTS.leaderToolPolicy, tool).allowed, true, tool);
  }
  const explicit = resolveHostConfig({ workspace: { leaderToolPolicy: { toolBlacklist: ['write', 'git*'] } } });
  assert.equal(isLeaderLocalToolAllowed(explicit.config.leaderToolPolicy, 'write').allowed, false);
  assert.equal(isLeaderLocalToolAllowed(explicit.config.leaderToolPolicy, 'gitbash').allowed, false);
  assert.equal(isLeaderLocalToolAllowed(explicit.config.leaderToolPolicy, 'edit').allowed, true);
  assert.equal(isLeaderLocalToolAllowed(explicit.config.leaderToolPolicy, 'pwsh').allowed, true);
  assert.equal(explicit.config.leaderToolPolicy.requireShellTimeoutMs, false);
  const blockedEdits = resolveHostConfig({ workspace: { leaderToolPolicy: { blockEditWrite: true } } });
  assert.equal(isLeaderLocalToolAllowed(blockedEdits.config.leaderToolPolicy, 'edit').allowed, false);
  assert.equal(isLeaderLocalToolAllowed(blockedEdits.config.leaderToolPolicy, 'write').allowed, false);
});

test('CFG-03 layering boundaries: code defaults carry no workspace ids/paths/env targets; workspace overrides only workspace policy keys', () => {
  const defaultsJson = JSON.stringify(CODE_DEFAULTS);
  for (const forbidden of ['bugReport', 'issues', 'profilePath', 'm33.1', 'D:/', 'C:/', 'send_message', 'team_member']) {
    if (forbidden === 'send_message' || forbidden === 'team_member') continue;
    assert.equal(defaultsJson.includes(forbidden), false, 'code defaults must not embed ' + forbidden);
  }
  assert.deepEqual([...DEFAULT_HERO_TOOL_BLACKLIST], ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange']);
  assert.deepEqual([...DEFAULT_COMMANDER_TOOL_WHITELIST], ['dmt_*', 'tdb_recall']);
  assert.deepEqual(CODE_DEFAULTS.heroMode.toolBlacklist, [...DEFAULT_HERO_TOOL_BLACKLIST], 'default hero blacklist is the minimal 5-item product default');
  assert.deepEqual(CODE_DEFAULTS.commanderMode.toolWhitelist, [...DEFAULT_COMMANDER_TOOL_WHITELIST], 'workspace whitelist extensions are not product defaults');
  assert.equal(ENV_ONLY_KEYS.includes('bugReport') && ENV_ONLY_KEYS.includes('issues'), true);

  const global = { bugReport: { target: 'station' }, issues: { enabled: true, targets: { station: { boardRoot: 'X:/ws', parentId: 'm33.1' } } }, profilePath: 'X:/profile' };
  const env = { bugReport: { target: 'env-station' } };
  const wr = resolveHostConfig({ global, environment: env });
  assert.equal(wr.config.env.bugReport.target, 'env-station', 'environment overrides global target');
  assert.equal(wr.config.env.issues.enabled, true);
  assert.equal(wr.config.env.profilePath, 'X:/profile');
  assert.equal(wr.config.bugReport, undefined, 'env targets are not merged into policy config');

  const bad = resolveHostConfig({ global: { compaction: { keepTurns: 6 } }, workspace: { bugReport: { target: 'station', parentId: 'm33.1' }, issues: { targets: {} }, profilePath: 'X:/p' } });
  assert.equal(bad.config.compaction.keepTurns, 6);
  assert.equal(bad.config.env.bugReport, undefined, 'workspace env keys are ignored');
  assert.equal(bad.config.env.bugReport === undefined, true);
  const w = bad.warnings.join('\n');
  for (const key of ['bugReport', 'issues', 'profilePath']) assert.equal(w.includes(key), true, 'warning for ' + key);
  assert.ok(bad.warnings.every((x) => x.startsWith('[workspace]')), JSON.stringify(bad.warnings));
});

test('CFG-03 workspace overrides: hero blacklist explicit 5 items, commander whitelist extension, invalid falls back with warnings', () => {
  const blacklist = ['send_message', 'team_member', 'list_agents', 'wait_agent', 'dmt_arrange'];
  const r = resolveHostConfig({ workspace: { heroMode: { toolBlacklist: blacklist }, commanderMode: { toolWhitelist: ['dmt_*', 'tdb_recall', 'send_message', 'team_member', 'list_agents', 'ask_user_question', 'read', 'read_image', 'glob', 'grep'] } } });
  assert.deepEqual(r.config.heroMode.toolBlacklist, blacklist);
  assert.deepEqual(r.config.commanderMode.toolWhitelist, ['dmt_*', 'tdb_recall', 'send_message', 'team_member', 'list_agents', 'ask_user_question', 'read', 'read_image', 'glob', 'grep']);
  assert.deepEqual(CODE_DEFAULTS.commanderMode.toolWhitelist, ['dmt_*', 'tdb_recall'], 'extension stays workspace-only');
  assert.deepEqual(CODE_DEFAULTS.heroMode.toolBlacklist, ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange']);

  const fallback = resolveHostConfig({ workspace: { heroMode: { toolBlacklist: [] }, commanderMode: { toolWhitelist: ['bad name!'] } } });
  assert.deepEqual(fallback.config.heroMode.toolBlacklist, [...DEFAULT_HERO_TOOL_BLACKLIST]);
  assert.deepEqual(fallback.config.commanderMode.toolWhitelist, [...DEFAULT_COMMANDER_TOOL_WHITELIST]);
  assert.ok(fallback.warnings.some((w) => w.includes('heroMode.toolBlacklist')));
  assert.ok(fallback.warnings.some((w) => w.includes('commanderMode.toolWhitelist')));

  const mixed = resolveHostConfig({ workspace: { heroMode: { toolBlacklist: ['send_message', '', 42, 'bad name!'] } } });
  assert.deepEqual(mixed.config.heroMode.toolBlacklist, ['send_message']);
  assert.ok(mixed.warnings.some((w) => w.includes('含非法项')));
});

test('CFG-03 loadHostConfigFiles: workspace workflow overrides global, env-only keys stay global/env, missing or invalid files degrade with warnings', () => {
  const root = tempDir();
  const wsDir = path.join(root, 'workspace', 'Copilots', '.dsh-moss-team');
  fs.mkdirSync(wsDir, { recursive: true });
  const workspaceFile = path.join(wsDir, WORKFLOW_FILE_NAME);
  assert.equal(workspaceWorkflowCandidates(path.join(root, 'workspace'))[0], workspaceFile);
  fs.writeFileSync(workspaceFile, JSON.stringify({ version: 1, compaction: { keepTurns: 6, byRole: { developer: 5 } }, heroMode: { toolBlacklist: ['send_message'] }, bugReport: { target: 'should-not-apply' }, commanderMode: { toolWhitelist: ['dmt_*', 'tdb_recall', 'send_message'] }, leaderToolPolicy: { toolBlacklist: ['git*'] } }), 'utf8');
  const globalFile = path.join(root, 'global-config.json');
  fs.writeFileSync(globalFile, JSON.stringify({ version: 1, workflow: { compaction: { enabled: true, everyTurns: 30 }, bugReport: { target: 'station' }, issues: { enabled: true, targets: { station: { boardRoot: 'X:/ws', parentId: 'm33.1' } } } } }), 'utf8');
  const res = loadHostConfigFiles({ workspaceRoot: path.join(root, 'workspace'), globalConfigPath: globalFile, env: { MOSS_TEAM_BUGREPORT_TARGET: 'env-station' } });
  assert.equal(res.config.compaction.enabled, true);
  assert.equal(res.config.compaction.everyTurns, 30);
  assert.equal(res.config.compaction.keepTurns, 6, 'workspace keepTurns overrides global default');
  assert.equal(res.config.compaction.byRole.developer, 5);
  assert.equal(res.config.compaction.byRole.leader, 30, 'admin role tier from global everyTurns retained');
  assert.deepEqual(res.config.heroMode.toolBlacklist, ['send_message']);
  assert.deepEqual(res.config.commanderMode.toolWhitelist, ['dmt_*', 'tdb_recall', 'send_message']);
  assert.deepEqual(res.config.leaderToolPolicy.toolBlacklist, ['git*']);
  assert.equal(res.config.env.bugReport.target, 'env-station');
  assert.equal(res.config.env.issues.enabled, true);
  assert.ok(res.warnings.some((w) => w.includes('bugReport') && w.includes('[workspace]')));
  assert.equal(res.sources.globalFile, globalFile);

  const missing = loadHostConfigFiles({ workspaceRoot: path.join(root, 'no-such-workspace'), globalConfigPath: path.join(root, 'nope.json'), env: {} });
  assert.equal(missing.warnings.length, 0);
  assert.equal(missing.config.compaction.keepTurns, 5);
  assert.equal(missing.config.compaction.byRole.developer, 8);

  const badFile = path.join(root, 'bad.json');
  fs.writeFileSync(badFile, '{ not json', 'utf8');
  const broken = loadHostConfigFiles({ workspaceRoot: path.join(root, 'workspace'), globalConfigPath: badFile, env: {} });
  assert.equal(broken.config.compaction.keepTurns, 6, 'workspace file still applies when global is corrupt');
  assert.ok(broken.warnings.some((w) => w.includes('全局配置 读取失败')));
});

test('host plugin exposes resolved host config and surfaces config warnings without failing attach', async () => {
  class FakeHarnessError extends Error { constructor(message, code, options = undefined) { super(message, options); this.name = 'HarnessError'; this.code = code; } }
  const ctx = { tools: { register() { return () => {}; } }, webServer: { register() { return () => {}; } }, on() { return () => {}; } };
  const client = { async decideHook() { return {}; }, async bootstrap() { return { sessionTokens: {} }; } };
  const state = await attachHost(ctx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, spoolPath: path.join(tempDir(), 'spool.jsonl'), workspaceConfig: { compaction: { keepTurns: 6 }, heroMode: { toolBlacklist: [] }, bugReport: { target: 'x' } } });
  assert.equal(state.hostConfig.compaction.keepTurns, 6);
  assert.equal(state.hostConfig.compaction.everyTurns, 25);
  assert.deepEqual(state.hostConfig.heroMode.toolBlacklist, [...DEFAULT_HERO_TOOL_BLACKLIST], 'invalid workspace blacklist falls back to product default');
  assert.equal(state.hostConfig.env.bugReport, undefined);
  assert.ok(state.hostConfigWarnings.some((m) => m.includes('heroMode.toolBlacklist')));
  assert.ok(state.hostConfigWarnings.some((m) => m.includes('bugReport') && m.includes('环境')));
  assert.ok(state.warnings.some((w) => w.code === 'host_config_warning'));
  state.dispose();

  const plain = await attachHost({ tools: { register() { return () => {}; } }, webServer: { register() { return () => {}; } }, on() { return () => {}; } }, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, spoolPath: path.join(tempDir(), 'spool2.jsonl') });
  assert.equal(plain.hostConfig.compaction.keepTurns, 5);
  assert.deepEqual(plain.hostConfig.compaction.byRole, { leader: 25, developer: 8, analyst: 8, reviewer: 8 });
  assert.equal(plain.hostConfigWarnings.length, 0);
  plain.dispose();
});
