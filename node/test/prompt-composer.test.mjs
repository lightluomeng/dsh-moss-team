import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as composer from '../adapter/prompt-composer.js';
import { attachHost } from '../adapter/host-plugin.js';
import { workspaceKeyOf, workspaceTeamIdOf } from '../adapter/workspace-team.js';

const { HERO_PLAYABLE_ROLES, DEFAULT_PROMPTS_DIR, HERO_SECTION_TITLE, buildPrompt, createLeaderPromptProvider, attachPromptSections } = composer;

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'moss-prompts-')); }
function makePromptsDir(files) { const dir = tempDir(); for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text, 'utf8'); return dir; }
function seed(name) { return fs.readFileSync(path.join(DEFAULT_PROMPTS_DIR, name), 'utf8').trim(); }
function roleNameFor(agent) { return composer.attachPromptSections ? (agent?.name === 'lead' ? 'leader' : (agent?.name ?? null)) : null; }
function eventBus() {
  const handlers = new Map();
  return {
    handlers,
    on(event, callback) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(callback);
      return () => { handlers.get(event)?.delete(callback); if (handlers.get(event)?.size === 0) handlers.delete(event); };
    },
    emit(event, payload) { for (const callback of [...(handlers.get(event) ?? [])]) callback(payload); },
    async emitAsync(event, payload) { return Promise.all([...(handlers.get(event) ?? [])].map(callback => callback(payload))); },
  };
}

test('prompt seeds: package prompts dir contains discipline, team, leader and three playable role files; leader.md describes three modes without absolute delegate wording', () => {
  assert.deepEqual([...HERO_PLAYABLE_ROLES], ['analyst', 'developer', 'reviewer']);
  for (const name of ['discipline.md', 'team.md', 'leader.md', 'analyst.md', 'developer.md', 'reviewer.md']) {
    assert.equal(fs.existsSync(path.join(DEFAULT_PROMPTS_DIR, name)), true, name);
    assert.ok(fs.statSync(path.join(DEFAULT_PROMPTS_DIR, name)).size > 100, name);
  }
  assert.match(seed('discipline.md'), /章节·纪律/);
  assert.match(seed('team.md'), /章节·团队/);
  const leader = seed('leader.md');
  assert.match(leader, /普通模式/); assert.match(leader, /指挥官模式/); assert.match(leader, /英雄模式/);
  assert.match(leader, /成员协作工具不可用/);
  assert.equal(leader.includes('始终委托'), false);
  assert.equal(HERO_SECTION_TITLE, '## Hero 模式：可扮演的其他角色');
  const snapshot = {"discipline.md":"e209ac302c13cab719b0b86d89969a54371d92c42af232a4ffee5efb351e595d","team.md":"13bf616eeead5dbd108bd43dea69c74c036b0d1032a81ea141cf9843c142f46b","leader.md":"f4e377e94839cc21eef6c9270bd6634512bfcaa8922478df94be91eed29c5155","analyst.md":"d95e4e7ca18985f7beffcc3b17e6939d502fc2c79998b77751d8989b628562e5","developer.md":"0f6da40cf1afff51b15eaf153fb87699ce9a144a542ce86bdd90bb0cdfc04a14","reviewer.md":"caff9d105710d849b4870c9cb376399fd3a48fef909035d9b5f3d40a9555b272"};
  for (const name of Object.keys(snapshot)) {
    const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(DEFAULT_PROMPTS_DIR, name), 'utf8').replace(/\r\n/g, '\n')).digest('hex');
    assert.equal(digest, snapshot[name], 'prompt seed drift: ' + name);
  }
});

test('buildPrompt normal/commander only inject leader; hero appends analyst -> developer -> reviewer with footer and disclaimer; non-leader never gets hero section', () => {
  const normal = buildPrompt('leader', {});
  const commander = buildPrompt('leader', {}, { leaderMode: 'commander' });
  const hero = buildPrompt('leader', {}, { leaderMode: 'hero' });
  assert.equal(normal.source, 'package-seed');
  assert.ok(normal.text.includes(seed('leader.md')) && normal.text.includes('> 来自leader.md'));
  assert.ok(normal.text.includes(seed('discipline.md')) && normal.text.includes(seed('team.md')));
  assert.ok(normal.text.includes('章节·纪律') && normal.text.includes('章节·团队') && normal.text.includes('章节·角色'));
  assert.ok(normal.text.includes('你的角色是 leader'));
  assert.ok(normal.text.includes('> 来自discipline.md') && normal.text.includes('> 来自team.md'));
  assert.deepEqual(normal.warnings, []);
  assert.deepEqual(hero.warnings, []);
  assert.equal(normal.text.includes(HERO_SECTION_TITLE), false);
  assert.equal(commander.text, normal.text);
  for (const role of HERO_PLAYABLE_ROLES) {
    assert.equal(normal.text.includes(seed(role + '.md')), false, 'normal must not include ' + role + ' body');
    assert.equal(commander.text.includes(seed(role + '.md')), false, 'commander must not include ' + role + ' body');
  }
  assert.ok(hero.text.includes(seed('leader.md')));
  assert.ok(hero.text.startsWith(normal.text), 'hero keeps the leader prompt as prefix');
  assert.ok(hero.text.includes(HERO_SECTION_TITLE));
  assert.ok(hero.text.includes('你仍是 leader，不发送成员消息、不委派'));
  assert.ok(hero.text.includes('只取用其职责、方法与质量标准'));
  assert.ok(hero.text.includes('> 来自analyst.md') && hero.text.includes('> 来自developer.md') && hero.text.includes('> 来自reviewer.md'));
  const positions = HERO_PLAYABLE_ROLES.map((role) => hero.text.indexOf('> 来自' + role + '.md'));
  assert.ok(positions[0] < positions[1] && positions[1] < positions[2], 'fixed order analyst -> developer -> reviewer');
  assert.ok(hero.text.includes(seed('analyst.md')) && hero.text.includes(seed('developer.md')) && hero.text.includes(seed('reviewer.md')));
  const devHero = buildPrompt('developer', {}, { leaderMode: 'hero' });
  assert.equal(devHero.text.includes(HERO_SECTION_TITLE), false);
  assert.equal(devHero.text.includes(seed('analyst.md')), false);
  assert.ok(devHero.text.includes(seed('developer.md')));
  assert.equal(buildPrompt('leader', {}, { leaderMode: 'hero' }).text, hero.text, 'same mode is byte-stable');
  assert.equal(buildPrompt('leader', {}, { leaderMode: 'normal' }).text, normal.text);
  assert.ok(Buffer.byteLength(hero.text, 'utf8') > Buffer.byteLength(normal.text, 'utf8'));
});

test('single source: configured promptsDir is used alone; missing file warns and never falls back to package seeds; missing dir falls back to package seeds', () => {
  const marks = { 'leader.md': '# Leader\nLEADER_MARK\n## Leader 模式', 'analyst.md': '# 分析\nANALYST_GUIDE_MARK', 'developer.md': '# 开发\nDEVELOPER_GUIDE_MARK', 'reviewer.md': '# 验收\nREVIEWER_GUIDE_MARK', 'discipline.md': '# 纪律\nDISCIPLINE_MARK', 'team.md': '# 团队\nTEAM_MARK' };
  const dir = makePromptsDir(marks);
  const normal = buildPrompt('leader', { promptsDir: dir });
  const hero = buildPrompt('leader', { promptsDir: dir }, { leaderMode: 'hero' });
  assert.equal(normal.source, 'configured');
  assert.ok(normal.text.includes('LEADER_MARK') && normal.text.includes('DISCIPLINE_MARK') && normal.text.includes('TEAM_MARK'));
  assert.equal(normal.text.includes('ANALYST_GUIDE_MARK'), false);
  assert.ok(normal.text.includes('> 来自discipline.md') && normal.text.includes('> 来自team.md'));
  assert.ok(hero.text.includes('ANALYST_GUIDE_MARK') && hero.text.includes('DEVELOPER_GUIDE_MARK') && hero.text.includes('REVIEWER_GUIDE_MARK'));
  assert.equal(hero.text.includes(seed('analyst.md')), false, 'configured dir must not blend package seeds');
  assert.equal(normal.warnings.length, 0);

  // missing reviewer.md: warning, no fallback to seed reviewer
  fs.rmSync(path.join(dir, 'reviewer.md'));
  const partial = buildPrompt('leader', { promptsDir: dir }, { leaderMode: 'hero' });
  assert.ok(partial.warnings.includes('提示词文件缺失：reviewer.md（目录 ' + dir + '）'), JSON.stringify(partial.warnings));
  assert.equal(partial.text.includes(seed('reviewer.md')), false);
  assert.ok(partial.text.includes('ANALYST_GUIDE_MARK') && partial.text.includes('DEVELOPER_GUIDE_MARK'));

  const incomplete = makePromptsDir({ 'leader.md': '# Leader\nLEADER_ONLY_MARK', 'analyst.md': 'A', 'developer.md': 'D', 'reviewer.md': 'R' });
  const missingRequired = buildPrompt('leader', { promptsDir: incomplete });
  assert.ok(missingRequired.warnings.includes('提示词文件缺失：discipline.md（目录 ' + incomplete + '）'), JSON.stringify(missingRequired.warnings));
  assert.ok(missingRequired.warnings.includes('提示词文件缺失：team.md（目录 ' + incomplete + '）'), JSON.stringify(missingRequired.warnings));
  assert.ok(missingRequired.text.includes('LEADER_ONLY_MARK'));
  assert.equal(missingRequired.text.includes('DISCIPLINE_MARK') || missingRequired.text.includes('TEAM_MARK'), false);
  const devMissingRequired = buildPrompt('developer', { promptsDir: incomplete });
  assert.ok(devMissingRequired.warnings.includes('提示词文件缺失：discipline.md（目录 ' + incomplete + '）'));
  assert.ok(devMissingRequired.warnings.includes('提示词文件缺失：team.md（目录 ' + incomplete + '）'));

  const missingDir = path.join(tempDir(), 'does-not-exist');
  const missing = buildPrompt('leader', { promptsDir: missingDir });
  assert.equal(missing.source, 'package-seed-fallback');
  assert.ok(missing.text.includes('章节·纪律') && missing.text.includes('章节·团队') && missing.text.includes('你的角色是 leader'));
  assert.ok(missing.warnings.some((w) => w.includes('配置的 promptsDir 不存在或不可读') && w.includes('已回落到包内提示词种子')));
});

test('provider: async authority cache drives hero injection; normal/commander/invalid/unavailable/stale fail-safe to plain leader prompt', async () => {
  let current = { authorizable: true, leaderMode: 'normal', leaderModeValid: true };
  let nowMs = 1000;
  let fail = false;
  const warnings = [];
  const provider = createLeaderPromptProvider({ getAuthority: async () => { if (fail) throw new Error('down'); return current; }, maxAgeMs: 5000, now: () => nowMs, onWarning: (w) => warnings.push(w) });
  const leaderOnly = buildPrompt('leader', {}).text;
  const developerOnly = buildPrompt('developer', {}).text;
  assert.equal(provider.textFor('s1', 'leader'), leaderOnly, 'no cache yet -> normal prompt, no hero roles');
  assert.equal(provider.textFor('s1', 'developer'), developerOnly);

  await provider.refresh('s1');
  assert.equal(provider.textFor('s1', 'leader'), leaderOnly);
  current = { authorizable: true, leaderMode: 'hero', leaderModeValid: true };
  await provider.refresh('s1');
  const heroText = provider.textFor('s1', 'leader');
  assert.ok(heroText.includes(HERO_SECTION_TITLE) && heroText.includes(seed('analyst.md')));
  assert.equal(provider.textFor('s1', 'developer'), developerOnly, 'non-leader never gets hero roles');
  assert.equal(provider.currentMode('s1'), 'hero');

  current = { authorizable: true, leaderMode: 'commander', leaderModeValid: true };
  await provider.refresh('s1');
  assert.equal(provider.textFor('s1', 'leader'), leaderOnly);

  current = { authorizable: true, leaderMode: 'hero', leaderModeValid: false };
  await provider.refresh('s1');
  assert.equal(provider.textFor('s1', 'leader'), leaderOnly, 'invalid mode does not inject');

  current = { authorizable: false, leaderMode: 'hero', leaderModeValid: true };
  await provider.refresh('s1');
  assert.equal(provider.textFor('s1', 'leader'), leaderOnly, 'non-authorizable does not inject');

  current = { authorizable: true, leaderMode: 'hero', leaderModeValid: true };
  await provider.refresh('s1');
  fail = true;
  await provider.refresh('s1');
  assert.equal(provider.textFor('s1', 'leader'), leaderOnly, 'authority failure clears cache -> no hero injection');
  assert.equal(provider.states.failures, 1);
  assert.ok(warnings.some((w) => w.includes('hero playable prompts not injected')));

  fail = false; await provider.refresh('s1');
  assert.ok(provider.textFor('s1', 'leader').includes(HERO_SECTION_TITLE));
  nowMs += 6000;
  assert.equal(provider.textFor('s1', 'leader'), leaderOnly, 'stale cache fails safe');
  assert.equal(provider.states.stale, 1);
});

test('attachPromptSections: registers one dynamic section, reads mode on each assembly, supports sync mode source and preset filter', () => {
  let mode = 'normal';
  const warnings = [];
  const config = { promptsDir: makePromptsDir({ 'leader.md': '# Leader\nLEADER_MARK', 'analyst.md': 'ANALYST_GUIDE_MARK', 'developer.md': 'DEVELOPER_GUIDE_MARK', 'reviewer.md': 'REVIEWER_GUIDE_MARK', 'discipline.md': '# Discipline\nDISCIPLINE_MARK', 'team.md': '# Team\nTEAM_MARK' }) };
  const sections = [];
  const agent = { id: 'hero-agent', name: 'lead', session: { id: 'hero-session' }, ctx: { reflect: { get: (n) => n === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, systemPrompt: { section: (opts) => { sections.push(opts); return () => {}; } }, effect: () => {} } };
  const other = { id: 'std-agent', name: 'lead', session: { id: 'std-session' }, ctx: { reflect: { get: (n) => n === 'agentPresets' ? { composedPreset: () => 'standard' } : undefined }, systemPrompt: { section: (opts) => { sections.push({ ...opts, leaked: true }); return () => {}; } }, effect: () => {} } };
  const bus = eventBus();
  const ctx = { agents: { list: () => [agent, other] }, on: bus.on, reflect: { get: () => undefined }, logger: { info() {}, warn() {} } };
  const attached = attachPromptSections(ctx, { ...config, leaderModeOf: () => mode, onWarning: (message) => warnings.push(message) });
  assert.ok(bus.handlers.has('agent/created') && bus.handlers.has('agent/disposed'));
  assert.equal(sections.length, 1, 'only moss-team preset leader agent attached');
  assert.equal(sections[0].name, 'dsh-moss-team:role');
  assert.equal(sections[0].order, -900);
  assert.equal(sections[0].interpolate, false);
  assert.equal(typeof sections[0].text, 'function');
  const normalText = sections[0].text();
  mode = 'hero'; const heroText = sections[0].text();
  mode = 'normal'; const backText = sections[0].text();
  assert.equal(normalText, buildPrompt('leader', { promptsDir: config.promptsDir }).text);
  assert.ok(heroText.startsWith(normalText));
  assert.ok(heroText.includes('ANALYST_GUIDE_MARK') && heroText.includes('DEVELOPER_GUIDE_MARK') && heroText.includes('REVIEWER_GUIDE_MARK'));
  assert.equal(backText, normalText, 'mode switch applies on the next assembly and reverts');
  assert.ok(attached.states.attached === 1 && attached.states.skippedPreset === 1);
  assert.deepEqual(warnings, []);
  attached.dispose();
  assert.equal(bus.handlers.has('agent/created'), false);
  assert.equal(bus.handlers.has('agent/disposed'), false);
});

test('attachHost registers leader prompt section backed by Host authority and refreshes on mode change; standard preset untouched', async () => {
  class FakeHarnessError extends Error { constructor(message, code, options = undefined) { super(message, options); this.name = 'HarnessError'; this.code = code; } }
  const sections = [];
  let mode = 'normal';
  const agent = { id: 'leader-agent', name: 'lead', session: { id: 'sid-leader' }, ctx: { reflect: { get: (n) => n === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, systemPrompt: { section: (opts) => { sections.push(opts); return () => {}; } }, effect: () => {} } };
  const bus = eventBus();
  const listed = [];
  const ctx = { agents: { list: () => listed }, on: bus.on, reflect: { get: () => undefined }, logger: { info() {}, warn() {} }, effect: () => {} };
  const client = {
    async authorityStatus(sid) { return { sessionId: sid, teamId: 'team-a', role: 'leader', authorizable: true, code: 'authorizable', leaderMode: mode, leaderModeValid: true, leaderModeRevision: 1, toolPolicyRevision: 1, leaderEpoch: 1, commanderWhitelist: ['dmt_*', 'tdb_recall'], heroToolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'], visibleFixedTools: ['dmt_list'] }; },
    async decideHook() { return { protocolVersion: '1.0', requestId: 'r', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async bootstrap() { return { sessionTokens: {} }; },
  };
  const state = await attachHost(ctx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, spoolPath: path.join(tempDir(), 'spool.jsonl'), promptRefreshIntervalMs: 0 });
  assert.ok(state.promptSections, 'prompt sections attached in host plugin');
  assert.ok(bus.handlers.has('agent/created') && bus.handlers.has('agent/disposed'));
  assert.equal(state.promptSections.states.attached, 0, 'activation sweep ran before any session agent existed');
  assert.equal(sections.length, 0);
  listed.push(agent);
  await bus.emitAsync('agent/created', { agent, source: 'fresh' });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'dsh-moss-team:role');
  assert.equal(state.promptSections.states.attached, 1);
  const normalText = sections[0].text();
  assert.ok(normalText.includes(seed('leader.md')));
  assert.equal(normalText.includes(HERO_SECTION_TITLE), false);
  const before = await state.promptSections.provider.refresh('sid-leader');
  assert.equal(before, 'normal');
  mode = 'hero';
  assert.equal(await state.promptSections.provider.refresh('sid-leader'), 'hero');
  const heroText = sections[0].text();
  assert.ok(heroText.includes(HERO_SECTION_TITLE) && heroText.includes(seed('analyst.md')) && heroText.includes(seed('reviewer.md')));
  assert.ok(state.warnings.every((w) => !w.code.includes('leader_prompt_warning')));
  state.dispose();
});


test('attachHost resolves optional agents via cordis ctx.get without inject and never aborts activation when agents is absent', async () => {
  class FakeHarnessError extends Error { constructor(message, code, options = undefined) { super(message, options); this.name = 'HarnessError'; this.code = code; } }
  const client = {
    async authorityStatus(sid) { return { sessionId: sid, teamId: 'team-a', role: 'leader', authorizable: true, code: 'authorizable', leaderMode: 'normal', leaderModeValid: true, leaderModeRevision: 1, toolPolicyRevision: 1, leaderEpoch: 1, commanderWhitelist: ['dmt_*', 'tdb_recall'], heroToolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'], visibleFixedTools: ['dmt_list'] }; },
    async decideHook() { return { protocolVersion: '1.0', requestId: 'r', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async bootstrap() { return { sessionTokens: {} }; },
  };
  const sections = [];
  const agent = { id: 'leader-agent', name: 'lead', session: { id: 'sid-leader' }, ctx: { reflect: { get: (n) => n === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, systemPrompt: { section: (opts) => { sections.push(opts); return () => {}; } }, effect: () => {} } };
  const agentsService = { list: () => [agent] };
  const bus = eventBus();
  const cordisCtx = { on: bus.on, reflect: { get: () => undefined }, logger: { info() {}, warn() {} }, effect: () => {}, get: (name) => name === 'agents' ? agentsService : undefined };
  Object.defineProperty(cordisCtx, 'agents', { get() { throw new Error('cannot get property "agents" without inject'); } });
  const state = await attachHost(cordisCtx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, spoolPath: path.join(tempDir(), 'spool-cordis.jsonl'), promptRefreshIntervalMs: 0 });
  assert.ok(state.promptSections, 'prompts attach through the injected service returned by ctx.get');
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'dsh-moss-team:role');
  state.dispose();

  const plainBus = eventBus();
  const plainCtx = { on: plainBus.on, reflect: { get: () => undefined }, logger: { info() {}, warn() {} }, effect: () => {}, get: () => undefined };
  const state2 = await attachHost(plainCtx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: false, spoolPath: path.join(tempDir(), 'spool-nogents.jsonl'), promptRefreshIntervalMs: 0 });
  assert.equal(state2.promptSections, null, 'absent agents service skips prompts instead of throwing');
  assert.ok(Array.isArray(state2.warnings));
  state2.dispose();
});

test('attachPromptSections consumes real {agent,source} agent/created after empty sweep; standard skipped; dispose/rebuild/effect cleanup allow reattach', () => {
  const rawSections = new Map();
  const presetCalls = [];
  const registryReads = [];
  const effectCleanups = [];
  const presets = new Map();
  const registry = { composedPreset(ctxArg) { presetCalls.push(ctxArg); return presets.get(ctxArg); } };
  const makeAgent = (id, name, sid, preset) => {
    const ctx = {
      reflect: { get(service, strict) { registryReads.push({ holder: 'agent.ctx.reflect', service, strict }); return service === 'agentPresets' ? registry : undefined; } },
      systemPrompt: { section(opts) { const raw = { opts, active: true, disposed: 0 }; rawSections.set(ctx, raw); return () => { raw.active = false; raw.disposed += 1; }; } },
      effect(fn, label) { const cleanup = fn(); effectCleanups.push({ ctx, label, cleanup }); return () => {}; },
    };
    presets.set(ctx, preset);
    return { id, name, session: { id: sid }, ctx };
  };
  const listed = [];
  const bus = eventBus();
  const warnings = [];
  const logs = [];
  const ctx = { agents: { list: () => listed }, on: bus.on, reflect: { get() { registryReads.push({ holder: 'root.reflect' }); return undefined; } }, logger: { info() {}, warn(message) { logs.push(message); } } };
  const attached = attachPromptSections(ctx, { leaderModeOf: () => 'normal', onWarning: (message) => warnings.push(message) });
  assert.equal(attached.states.attached, 0, 'activation sweep sees no agents yet');
  assert.equal(attached.attached.length, 0);
  const std = makeAgent('std-agent', 'lead', 'sid-std', 'standard');
  listed.push(std);
  bus.emit('agent/created', { agent: std, source: 'fresh' });
  assert.equal(attached.states.attached, 0);
  assert.equal(attached.states.skippedPreset, 1);
  assert.equal(rawSections.has(std.ctx), false, 'standard preset must not register a section');
  assert.equal(presetCalls.includes(std.ctx), true, 'composedPreset receives the real agent.ctx');
  assert.deepEqual(warnings, []);
  const leader = makeAgent('agent-leader', 'lead', 'sid-leader', 'moss-team');
  listed.push(leader);
  bus.emit('agent/created', { agent: leader, source: 'fresh' });
  const rawLeader = rawSections.get(leader.ctx);
  assert.ok(rawLeader);
  assert.equal(rawLeader.opts.name, 'dsh-moss-team:role');
  assert.equal(rawLeader.opts.order, -900);
  assert.equal(rawLeader.opts.interpolate, false);
  assert.equal(rawLeader.active, true);
  assert.equal(attached.states.attached, 1);
  assert.equal(attached.attached.length, 1);
  assert.equal(attached.attached[0].agentId, 'agent-leader');
  assert.equal(attached.attached[0].order, -900);
  assert.equal(attached.attached[0].active, true);
  assert.equal(registryReads.some((read) => read.holder === 'agent.ctx.reflect' && read.service === 'agentPresets' && read.strict === false), true);
  assert.equal(presetCalls.at(-1), leader.ctx);
  const leaderText = rawLeader.opts.text();
  assert.ok(leaderText.includes('章节·纪律') && leaderText.includes('章节·团队') && leaderText.includes('章节·角色'));
  assert.ok(leaderText.includes('你的角色是 leader'));
  assert.ok(leaderText.includes(seed('discipline.md')) && leaderText.includes(seed('team.md')) && leaderText.includes(seed('leader.md')));
  assert.ok(leaderText.includes('成员') && leaderText.includes('DMT') && leaderText.includes('dmt_summary'));
  assert.deepEqual(warnings, []);
  assert.deepEqual(logs, []);
  bus.emit('agent/created', { agent: leader, source: 'resume' });
  assert.equal(attached.states.attached, 1);
  assert.equal(rawLeader.disposed, 0, 'duplicate creation for an attached ctx is ignored');
  const std2 = makeAgent('std-agent-2', 'lead', 'sid-std2', 'standard');
  listed.push(std2);
  bus.emit('agent/created', { agent: std2, source: 'fresh' });
  assert.equal(attached.states.attached, 1);
  assert.equal(attached.states.skippedPreset, 2);
  assert.equal(rawSections.has(std2.ctx), false);
  const dev = makeAgent('agent-dev', 'developer-1', 'sid-dev', 'moss-team');
  listed.push(dev);
  bus.emit('agent/created', { agent: dev, source: 'fresh' });
  const rawDev = rawSections.get(dev.ctx);
  assert.equal(attached.states.attached, 2);
  assert.ok(rawDev.opts.text().includes('你的角色是 developer') && rawDev.opts.text().includes(seed('developer.md')));
  bus.emit('agent/disposed', { agent: leader });
  assert.equal(rawLeader.active, false);
  assert.equal(rawLeader.disposed, 1);
  assert.equal(attached.states.attached, 1);
  assert.deepEqual(attached.attached.map((item) => item.agentId), ['agent-dev']);
  const leaderEffect = effectCleanups.find((item) => item.ctx === leader.ctx);
  leaderEffect.cleanup();
  assert.equal(rawLeader.disposed, 1, 'effect cleanup is idempotent after disposed event');
  const rebuilt = makeAgent('agent-leader', 'lead', 'sid-leader', 'moss-team');
  bus.emit('agent/created', rebuilt);
  const rawRebuilt = rawSections.get(rebuilt.ctx);
  assert.ok(rawRebuilt && rawRebuilt.active);
  assert.equal(attached.states.attached, 2);
  assert.equal(attached.attached.some((item) => item.ctx === rebuilt.ctx), true);
  const rebuiltEffect = effectCleanups.find((item) => item.ctx === rebuilt.ctx);
  rebuiltEffect.cleanup();
  assert.equal(rawRebuilt.active, false);
  assert.equal(rawRebuilt.disposed, 1);
  assert.equal(attached.states.attached, 1);
  rebuiltEffect.cleanup();
  assert.equal(rawRebuilt.disposed, 1);
  bus.emit('agent/created', { agent: rebuilt, source: 'clear' });
  const rawRebuiltAgain = rawSections.get(rebuilt.ctx);
  assert.notEqual(rawRebuiltAgain, rawRebuilt);
  assert.equal(rawRebuiltAgain.active, true);
  assert.equal(attached.states.attached, 2);
  attached.dispose();
  assert.equal(attached.states.attached, 0);
  assert.equal(attached.attached.length, 0);
  assert.equal(rawDev.active, false);
  assert.equal(rawRebuiltAgain.active, false);
  assert.equal(bus.handlers.has('agent/created'), false);
  assert.equal(bus.handlers.has('agent/disposed'), false);
  assert.deepEqual(warnings, []);
  assert.deepEqual(logs, []);
});

test('attachPromptSections diagnostics: malformed/missing ctx/unknown preset/missing section warn with reason and session without throwing', () => {
  const bus = eventBus();
  const warnings = [];
  const logs = [];
  const sections = [];
  let unknownCalls = 0;
  const ctx = { agents: { list: () => [] }, on: bus.on, reflect: { get: () => undefined }, logger: { warn(message) { logs.push(message); } } };
  const attached = attachPromptSections(ctx, { leaderModeOf: () => 'normal', onWarning: (message) => warnings.push(message) });
  assert.doesNotThrow(() => {
    bus.emit('agent/created', null);
    bus.emit('agent/created', undefined);
    bus.emit('agent/created', { agent: null, source: 'fresh' });
    bus.emit('agent/created', { agent: 'not-an-agent', source: 'fresh' });
    bus.emit('agent/created', { source: 'fresh' });
    bus.emit('agent/created', { agent: { id: 'only-id', session: { id: 'sid-only-id' } }, source: 'fresh' });
    bus.emit('agent/created', { agent: { id: 'only-id-no-session' }, source: 'fresh' });
    bus.emit('agent/created', { agent: { ctx: {}, session: { id: 'sid-only-ctx' } }, source: 'fresh' });
  });
  assert.equal(attached.attach(null), false);
  assert.equal(attached.attach({ id: 'no-ctx', session: { id: 'sid-direct' } }), false);
  const unknownAgent = { id: 'unk-agent', session: { id: 'sid-unknown' }, ctx: { reflect: { get: (name) => name === 'agentPresets' ? { composedPreset: () => undefined } : undefined }, systemPrompt: { section() { unknownCalls += 1; return () => {}; } }, effect() {} } };
  bus.emit('agent/created', { agent: unknownAgent, source: 'fresh' });
  const badSectionAgent = { id: 'bad-section', session: { id: 'sid-bad-section' }, ctx: { reflect: { get: (name) => name === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, systemPrompt: {}, effect() {} } };
  bus.emit('agent/created', { agent: badSectionAgent, source: 'fresh' });
  assert.equal(sections.length, 0);
  assert.equal(unknownCalls, 0);
  assert.equal(attached.states.attached, 0);
  assert.equal(attached.states.skippedMalformed, 5);
  assert.equal(attached.states.skippedMissingContext, 5);
  assert.equal(attached.states.skippedUnknownPreset, 1);
  assert.equal(attached.states.failures, 1);
  assert.equal(warnings.length, logs.length);
  assert.ok(warnings.length >= 12);
  assert.ok(warnings.every((message) => message.includes('session=')), JSON.stringify(warnings));
  assert.ok(warnings.some((message) => message.includes('malformed agent/created payload') && message.includes('session=unknown')));
  assert.ok(warnings.some((message) => message.includes('malformed agent payload') && message.includes('session=unknown')));
  assert.ok(warnings.some((message) => message.includes('missing agent id/ctx') && message.includes('session=sid-only-id')));
  assert.ok(warnings.some((message) => message.includes('missing agent id/ctx') && message.includes('session=sid-only-ctx')));
  assert.ok(warnings.some((message) => message.includes('missing agent id/ctx') && message.includes('session=only-id-no-session')));
  assert.ok(warnings.some((message) => message.includes('missing agent id/ctx') && message.includes('session=sid-direct')));
  assert.ok(warnings.some((message) => message.includes('preset unknown') && message.includes('session=sid-unknown')));
  assert.ok(warnings.some((message) => message.includes('systemPrompt.section unavailable') && message.includes('session=sid-bad-section')));
  attached.dispose();
});

test('reconcile follows rc4 recompose on the same agent ctx via tools/change and agent-preset/selected without created/disposed', () => {
  const rawSections = new Map();
  const presets = new Map();
  const sectionCalls = [];
  const registry = { composedPreset(ctxArg) { return presets.get(ctxArg); } };
  const warnings = [];
  const logs = [];
  const agent = {
    id: 'recompose-agent',
    name: 'lead',
    session: { id: 'sid-recompose' },
    ctx: {
      reflect: { get: (service) => service === 'agentPresets' ? registry : undefined },
      systemPrompt: { section(opts) { sectionCalls.push(opts); const raw = { opts, active: true, disposed: 0 }; rawSections.set(agent.ctx, raw); return () => { raw.active = false; raw.disposed += 1; }; } },
      effect(fn) { fn(); return () => {}; },
    },
  };
  presets.set(agent.ctx, 'standard');
  const bus = eventBus();
  const ctx = { agents: { list: () => [agent] }, on: bus.on, reflect: { get: () => undefined }, logger: { warn(message) { logs.push(message); } } };
  const attached = attachPromptSections(ctx, { leaderModeOf: () => 'normal', onWarning: (message) => warnings.push(message) });
  assert.equal(attached.states.attached, 0);
  assert.equal(attached.states.skippedPreset, 1);
  assert.ok(bus.handlers.has('tools/change') && bus.handlers.has('agent-preset/selected'));
  assert.equal(typeof attached.reconcile, 'function');
  presets.set(agent.ctx, 'moss-team');
  bus.emit('tools/change');
  let raw = rawSections.get(agent.ctx);
  assert.ok(raw && raw.active);
  assert.equal(sectionCalls.length, 1);
  assert.equal(raw.opts.name, 'dsh-moss-team:role');
  assert.equal(raw.opts.order, -900);
  assert.equal(attached.states.attached, 1);
  let text = raw.opts.text();
  assert.ok(text.includes('章节·纪律') && text.includes('章节·团队') && text.includes('章节·角色') && text.includes('你的角色是 leader'));
  assert.deepEqual(warnings, []);
  bus.emit('tools/change');
  bus.emit('agent-preset/selected', 'sid-recompose', 'moss-team');
  attached.reconcile();
  assert.equal(sectionCalls.length, 1, 'repeated recompose signals never duplicate registration');
  assert.equal(raw.disposed, 0);
  assert.equal(attached.states.attached, 1);
  presets.set(agent.ctx, 'standard');
  bus.emit('agent-preset/selected', 'sid-recompose', 'standard');
  assert.equal(raw.active, false);
  assert.equal(raw.disposed, 1);
  assert.equal(attached.states.attached, 0);
  assert.equal(attached.states.detached, 1);
  bus.emit('tools/change');
  bus.emit('tools/change');
  attached.reconcile();
  assert.equal(sectionCalls.length, 1);
  assert.equal(attached.states.attached, 0);
  assert.deepEqual(warnings, []);
  presets.set(agent.ctx, 'moss-team');
  bus.emit('tools/change');
  const rawAgain = rawSections.get(agent.ctx);
  assert.notEqual(rawAgain, raw);
  assert.ok(rawAgain.active);
  assert.equal(sectionCalls.length, 2);
  assert.equal(attached.states.attached, 1);
  presets.set(agent.ctx, undefined);
  bus.emit('tools/change');
  assert.equal(rawAgain.active, false);
  assert.equal(attached.states.attached, 0);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('preset unknown') && warnings[0].includes('session=sid-recompose') && warnings[0].includes('trigger=reconcile'));
  assert.equal(logs.length, 1);
  bus.emit('tools/change');
  bus.emit('tools/change');
  attached.reconcile();
  assert.equal(warnings.length, 1, 'unknown-preset diagnostics are deduplicated per ctx');
  presets.set(agent.ctx, 'moss-team');
  bus.emit('tools/change');
  assert.equal(sectionCalls.length, 3);
  assert.equal(attached.states.attached, 1);
  attached.dispose();
  assert.equal(attached.states.attached, 0);
  assert.equal(bus.handlers.has('tools/change'), false);
  assert.equal(bus.handlers.has('agent-preset/selected'), false);
  assert.equal(bus.handlers.has('agent/created'), false);
  assert.equal(bus.handlers.has('agent/disposed'), false);
});

test('periodic reconcile attaches and detaches an existing same-ctx agent without any event and timer is cleared on dispose', async () => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const rawSections = new Map();
  const presets = new Map();
  const sectionCalls = [];
  const registry = { composedPreset(ctxArg) { return presets.get(ctxArg); } };
  const warnings = [];
  const agent = {
    id: 'timer-agent',
    name: 'lead',
    session: { id: 'sid-timer' },
    ctx: {
      reflect: { get: (service) => service === 'agentPresets' ? registry : undefined },
      systemPrompt: { section(opts) { sectionCalls.push(opts); const raw = { opts, active: true, disposed: 0 }; rawSections.set(agent.ctx, raw); return () => { raw.active = false; raw.disposed += 1; }; } },
      effect(fn) { fn(); return () => {}; },
    },
  };
  presets.set(agent.ctx, 'standard');
  const bus = eventBus();
  const ctx = { agents: { list: () => [agent] }, on: bus.on, reflect: { get: () => undefined }, logger: { warn() {} } };
  const attached = attachPromptSections(ctx, { leaderModeOf: () => 'normal', reconcileIntervalMs: 25, onWarning: (message) => warnings.push(message) });
  assert.equal(attached.states.attached, 0);
  presets.set(agent.ctx, 'moss-team');
  await sleep(90);
  let raw = rawSections.get(agent.ctx);
  assert.ok(raw && raw.active);
  assert.equal(attached.states.attached, 1);
  assert.ok(raw.opts.text().includes('章节·纪律') && raw.opts.text().includes('章节·团队'));
  await sleep(70);
  assert.equal(sectionCalls.length, 1, 'periodic ticks stay idempotent after attach');
  presets.set(agent.ctx, 'standard');
  await sleep(90);
  assert.equal(raw.active, false);
  assert.equal(attached.states.attached, 0);
  assert.equal(attached.states.detached, 1);
  await sleep(70);
  assert.equal(sectionCalls.length, 1, 'standard ticks do not attach or warn');
  presets.set(agent.ctx, 'moss-team');
  await sleep(90);
  const rawAgain = rawSections.get(agent.ctx);
  assert.notEqual(rawAgain, raw);
  assert.ok(rawAgain.active);
  assert.equal(sectionCalls.length, 2);
  assert.equal(attached.states.attached, 1);
  assert.deepEqual(warnings, []);
  attached.dispose();
  assert.equal(rawAgain.active, false);
  assert.equal(attached.states.attached, 0);
  presets.set(agent.ctx, 'moss-team');
  await sleep(90);
  assert.equal(sectionCalls.length, 2, 'disposed reconcile timer no longer runs');
  assert.deepEqual(warnings, []);
});

test('normalizePromptRole maps real Host authority {role,memberId} contract and numbered member identities', () => {
  assert.equal(composer.normalizePromptRole({ role: 'leader', memberId: 'lead' }), 'leader');
  assert.equal(composer.normalizePromptRole({ role: 'leader', memberId: 'developer-1' }), 'leader');
  assert.equal(composer.normalizePromptRole({ role: 'member', memberId: 'developer-1' }), 'developer');
  assert.equal(composer.normalizePromptRole({ role: 'member', memberId: 'analyst-2' }), 'analyst');
  assert.equal(composer.normalizePromptRole({ role: 'member', memberId: 'reviewer-3' }), 'reviewer');
  assert.equal(composer.normalizePromptRole({ role: 'reviewer', memberId: 'reviewer-3' }), 'reviewer');
  assert.equal(composer.normalizePromptRole({ role: 'reviewer', memberId: 'anything' }), 'reviewer');
  assert.equal(composer.normalizePromptRole({ role: 'member', memberId: ' Developer-12 ' }), 'developer');
  assert.equal(composer.normalizePromptRole({ role: 'member', memberId: 'REVIEWER_3' }), 'reviewer');
  assert.equal(composer.normalizePromptRole({ role: 'member', memberId: 'lead' }), 'leader');
  for (const invalid of [{ role: 'member', memberId: 'm-1' }, { role: 'member' }, { role: 'member', memberId: 'auditor' }, { role: 'auditor', memberId: 'developer-1' }, { role: 'member', memberId: 'developer-x' }, { role: '' }, {}, undefined, null, '', 'member', 'member-1']) assert.equal(composer.normalizePromptRole(invalid), null, JSON.stringify(invalid));
  assert.equal(composer.normalizePromptRole('lead'), 'leader');
  assert.equal(composer.normalizePromptRole('developer-2'), 'developer');
  assert.equal(composer.normalizePromptRole('Reviewer-3'), 'reviewer');
  assert.equal(composer.normalizePromptRole('analyst-1'), 'analyst');
  for (const invalid of ['Auditor', 'leadership', 'developer-x', 'dev-1', 'owner', 42]) assert.equal(composer.normalizePromptRole(invalid), null, String(invalid));
});

test('attachPromptSections resolves dynamic role and leaderMode from real authority-like source for a nameless ReactLoopAgent-shaped object', () => {
  const agent = { id: 'loop-agent-1', options: { provider: 'x', model: 'y' }, session: { id: 'sid-real-shape' }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, systemPrompt: { section(opts) { this.current = opts; return () => { this.current = null; }; } }, effect() {} } };
  assert.equal(Object.prototype.hasOwnProperty.call(agent, 'name'), false);
  let roleValue = { role: 'leader', memberId: 'lead' };
  let mode = 'normal';
  const warnings = [];
  const ctx = { agents: { list: () => [agent] }, on: () => () => {}, reflect: { get: () => undefined }, logger: { warn() {} } };
  const attached = attachPromptSections(ctx, { leaderModeOf: () => mode, roleOf: () => roleValue, onWarning: (message) => warnings.push(message) });
  assert.equal(attached.states.attached, 1);
  const text = () => agent.ctx.systemPrompt.current.text();
  const leaderNormal = text();
  assert.ok(leaderNormal.includes(seed('discipline.md')) && leaderNormal.includes(seed('team.md')) && leaderNormal.includes(seed('leader.md')));
  assert.ok(leaderNormal.includes('章节·纪律') && leaderNormal.includes('章节·团队') && leaderNormal.includes('你的角色是 leader'));
  assert.equal(leaderNormal.includes(HERO_SECTION_TITLE), false);
  for (const [rawRole, seedRole, title] of [[{ role: 'member', memberId: 'developer-1' }, 'developer', '你的角色是 developer'], [{ role: 'member', memberId: 'analyst-2' }, 'analyst', '你的角色是 analyst'], [{ role: 'member', memberId: 'reviewer-3' }, 'reviewer', '你的角色是 reviewer'], [{ role: 'reviewer', memberId: 'reviewer-3' }, 'reviewer', '你的角色是 reviewer']]) {
    roleValue = rawRole;
    const memberText = text();
    assert.ok(memberText.includes(seed(seedRole + '.md')));
    assert.ok(memberText.includes(seed('discipline.md')) && memberText.includes(seed('team.md')) && memberText.includes(title));
    assert.equal(memberText.includes(seed('leader.md')), false);
    assert.equal(memberText.includes(HERO_SECTION_TITLE), false);
  }
  roleValue = { role: 'leader', memberId: 'lead' };
  mode = 'hero';
  const hero = text();
  assert.ok(hero.includes(seed('leader.md')) && hero.includes(HERO_SECTION_TITLE));
  assert.ok(hero.includes(seed('developer.md')) && hero.includes(seed('analyst.md')) && hero.includes(seed('reviewer.md')));
  mode = 'commander';
  assert.equal(text(), leaderNormal);
  mode = 'normal';
  assert.equal(text(), leaderNormal);
  assert.deepEqual(warnings, []);
  attached.dispose();
});

test('missing or unknown role never falls back to leader: warns once, injects discipline+team shared contract, and recovers on a later valid role', () => {
  for (const [rawValue, label] of [[null, 'missing role'], [undefined, 'missing role'], ['auditor', 'unknown role auditor'], ['member', 'unknown role member'], [{ role: 'member', memberId: 'm-1' }, 'unknown role member memberId m-1'], [{ role: 'member' }, 'unknown role member']]) {
    let roleValue = rawValue;
    const warnings = [];
    const logs = [];
    const agent = { id: 'nameless-' + label, options: {}, session: { id: 'sid-' + label.replace(/\s+/g, '-') }, ctx: { reflect: { get: (service) => service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, systemPrompt: { section(opts) { this.current = opts; return () => { this.current = null; }; } }, effect() {} } };
    const ctx = { agents: { list: () => [agent] }, on: () => () => {}, reflect: { get: () => undefined }, logger: { warn(message) { logs.push(message); } } };
    const attached = attachPromptSections(ctx, { leaderModeOf: () => 'normal', roleOf: () => roleValue, onWarning: (message) => warnings.push(message) });
    const fallback = agent.ctx.systemPrompt.current.text();
    const fallbackAgain = agent.ctx.systemPrompt.current.text();
    assert.equal(fallback, fallbackAgain);
    assert.ok(fallback.includes(seed('discipline.md')) && fallback.includes(seed('team.md')));
    assert.ok(fallback.includes('章节·纪律') && fallback.includes('章节·团队'));
    assert.equal(fallback.includes(seed('leader.md')), false, 'unknown role must never inject leader');
    assert.equal(fallback.includes('你的角色是 leader'), false);
    assert.equal(fallback.includes('章节·角色'), false);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0], 'leader prompt role unresolved: ' + label + '; fallback=shared-contract; session=' + agent.session.id);
    assert.equal(logs.length, 1);
    assert.equal(attached.states.roleFallbacks, 2);
    roleValue = { role: 'member', memberId: 'developer-2' };
    const recovered = agent.ctx.systemPrompt.current.text();
    assert.ok(recovered.includes(seed('developer.md')) && recovered.includes('你的角色是 developer'));
    assert.equal(recovered.includes(seed('leader.md')), false);
    assert.equal(warnings.length, 1);
    attached.dispose();
  }
});

test('attachHost injects role and leaderMode from fresh authority observations for nameless agent; dynamic updates work, failures fall back, member/unknown never become leader', async () => {
  class FakeHarnessError extends Error { constructor(message, code, options = undefined) { super(message, options); this.name = 'HarnessError'; this.code = code; } }
  const agent = { id: 'loop-agent-host', options: {}, session: { id: 'sid-loop-host' }, ctx: { reflect: { get: (name) => name === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, systemPrompt: { section(opts) { this.current = opts; return () => { this.current = null; }; } }, effect() {} } };
  assert.equal(Object.prototype.hasOwnProperty.call(agent, 'name'), false);
  const authority = { sessionId: 'sid-loop-host', teamId: 'team-a', role: 'leader', memberId: 'lead', authorizable: true, code: 'authorizable', leaderMode: 'normal', leaderModeValid: true, leaderModeRevision: 1, toolPolicyRevision: 1, leaderEpoch: 1, commanderWhitelist: ['dmt_*', 'tdb_recall'], heroToolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'], visibleFixedTools: ['dmt_list'] };
  let failAuthority = false;
  const client = {
    async authorityStatus(sid) { if (failAuthority) throw new Error('authority down'); return { ...authority, sessionId: sid }; },
    async decideHook() { return { protocolVersion: '1.0', requestId: 'r', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async bootstrap() { return { sessionTokens: {} }; },
  };
  const warnings = [];
  const ctx = { agents: { list: () => [agent] }, on: () => () => {}, reflect: { get: () => undefined }, logger: { info() {}, warn(message) { warnings.push(message); } }, effect: () => {} };
  const state = await attachHost(ctx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, spoolPath: path.join(tempDir(), 'spool-m278.jsonl'), promptRefreshIntervalMs: 0 });
  assert.ok(state.promptSections && state.promptSections.states.attached === 1);
  const text = () => agent.ctx.systemPrompt.current.text();
  const leaderNormal = text();
  assert.ok(leaderNormal.includes(seed('discipline.md')) && leaderNormal.includes(seed('team.md')) && leaderNormal.includes(seed('leader.md')));
  assert.ok(leaderNormal.includes('你的角色是 leader'));
  assert.equal(warnings.some(message => message.includes('role unresolved')), false);
  authority.role = 'member';
  authority.memberId = 'developer-1';
  assert.equal(await state.promptSections.provider.refresh('sid-loop-host'), 'normal');
  const developerText = text();
  assert.ok(developerText.includes(seed('developer.md')) && developerText.includes('你的角色是 developer'));
  assert.equal(developerText.includes(seed('leader.md')), false);
  authority.role = 'member';
  authority.memberId = 'analyst-2';
  await state.promptSections.provider.refresh('sid-loop-host');
  assert.ok(text().includes(seed('analyst.md')) && text().includes('你的角色是 analyst'));
  authority.role = 'member';
  authority.memberId = 'reviewer-3';
  await state.promptSections.provider.refresh('sid-loop-host');
  assert.ok(text().includes(seed('reviewer.md')) && text().includes('你的角色是 reviewer'));
  authority.role = 'reviewer';
  authority.memberId = 'reviewer-3';
  await state.promptSections.provider.refresh('sid-loop-host');
  assert.ok(text().includes(seed('reviewer.md')) && text().includes('你的角色是 reviewer'));
  assert.equal(state.promptSections.provider.cache.get('sid-loop-host')?.role ?? null, null, 'provider cache holds only mode; authority snapshot holds role');
  authority.role = 'leader';
  authority.memberId = 'lead';
  authority.leaderMode = 'hero';
  assert.equal(await state.promptSections.provider.refresh('sid-loop-host'), 'hero');
  assert.ok(text().includes(HERO_SECTION_TITLE) && text().includes(seed('leader.md')));
  authority.leaderMode = 'commander';
  assert.equal(await state.promptSections.provider.refresh('sid-loop-host'), 'commander');
  assert.equal(text().includes(HERO_SECTION_TITLE), false);
  assert.ok(text().includes(seed('leader.md')));
  authority.leaderMode = 'normal';
  await state.promptSections.provider.refresh('sid-loop-host');
  assert.equal(text(), leaderNormal);
  authority.role = 'member';
  authority.memberId = 'm-1';
  await state.promptSections.provider.refresh('sid-loop-host');
  const memberFallback = text();
  assert.ok(memberFallback.includes(seed('discipline.md')) && memberFallback.includes(seed('team.md')));
  assert.equal(memberFallback.includes(seed('leader.md')), false);
  assert.equal(warnings.filter(message => message.includes('role unresolved')).length, 1);
  assert.ok(warnings.some(message => message.includes("unknown role member memberId m-1; fallback=shared-contract; session=sid-loop-host")));
  authority.role = 'member';
  authority.memberId = 'developer-2';
  await state.promptSections.provider.refresh('sid-loop-host');
  assert.ok(text().includes(seed('developer.md')));
  failAuthority = true;
  await state.promptSections.provider.refresh('sid-loop-host');
  const unavailableText = text();
  assert.ok(unavailableText.includes(seed('discipline.md')) && unavailableText.includes(seed('team.md')), 'authority failure falls back to the shared contract');
  assert.equal(unavailableText.includes(seed('developer.md')), false, 'authority failure never reuses the previous member template');
  assert.equal(unavailableText.includes(seed('leader.md')), false, 'authority failure never reuses a leader template');
  assert.equal(state.promptSections.authorityCache.peek('sid-loop-host'), null);
  failAuthority = false;
  state.dispose();
  const failAgent = { id: 'loop-agent-norole', options: {}, session: { id: 'sid-loop-norole' }, ctx: { reflect: { get: (name) => name === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined }, systemPrompt: { section(opts) { this.current = opts; return () => { this.current = null; }; } }, effect() {} } };
  const failWarnings = [];
  const failCtx = { agents: { list: () => [failAgent] }, on: () => () => {}, reflect: { get: () => undefined }, logger: { info() {}, warn(message) { failWarnings.push(message); } }, effect: () => {} };
  failAuthority = true;
  const failed = await attachHost(failCtx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, spoolPath: path.join(tempDir(), 'spool-m278-fail.jsonl'), promptRefreshIntervalMs: 0 });
  assert.ok(failed.promptSections && failed.promptSections.states.attached === 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  const noRoleText = failAgent.ctx.systemPrompt.current.text();
  assert.ok(noRoleText.includes(seed('discipline.md')) && noRoleText.includes(seed('team.md')));
  assert.equal(noRoleText.includes(seed('leader.md')), false);
  assert.ok(failWarnings.some(message => message.includes('role unresolved: missing role; fallback=shared-contract; session=sid-loop-norole')));
  assert.ok(failWarnings.some(message => message.includes('leader prompt mode unavailable')));
  failed.dispose();
});

test('F2 failed onCreated authority prefetch is not throttled and tools/change forces recovery before immediate first text', async () => {
  const snapshots = new Map();
  let available = false;
  let calls = 0;
  let currentAuthority = { role: 'leader', memberId: 'lead', leaderMode: 'normal', leaderModeValid: true, authorizable: true };
  const getAuthority = async (sid) => {
    calls += 1;
    if (!available) throw Object.assign(new Error('session not registered'), { code: 'unknown_session' });
    const snapshot = { ...currentAuthority, sessionId: sid };
    snapshots.set(sid, snapshot);
    return snapshot;
  };
  const presets = new Map();
  const registry = { composedPreset: (ctxArg) => presets.get(ctxArg) };
  const bus = eventBus();
  const sections = new Map();
  const warnings = [];
  const agent = { id: 'f2-agent', options: {}, session: { id: 'sid-f2' }, ctx: { reflect: { get: (name) => name === 'agentPresets' ? registry : undefined }, systemPrompt: { section(opts) { const raw = { opts }; sections.set(agent.ctx, raw); return () => {}; } }, effect(fn) { fn(); return () => {}; } } };
  presets.set(agent.ctx, 'standard');
  const ctx = { agents: { list: () => [agent] }, on: bus.on, logger: { warn() {} } };
  const attached = attachPromptSections(ctx, {
    getAuthority,
    roleOf: (a) => snapshots.get(a.session.id) ?? null,
    modeLookup: (sid) => snapshots.get(sid) ?? null,
    onWarning: (message) => warnings.push(message),
  });
  await bus.emitAsync('agent/created', { agent, source: 'fresh' });
  assert.equal(calls, 1);
  assert.equal(snapshots.size, 0);
  assert.equal(attached.states.refreshes, 1);
  assert.equal(attached.provider.states.failures, 1);
  assert.ok(warnings.some(message => message.includes('leader prompt mode unavailable')));
  await new Promise(resolve => setTimeout(resolve, 50));
  available = true;
  presets.set(agent.ctx, 'moss-team');
  await bus.emitAsync('tools/change', {});
  assert.equal(calls, 2, 'forced tools/change refresh bypasses failed-attempt throttle');
  assert.equal(attached.states.refreshes, 2);
  assert.equal(attached.states.attached, 1);
  assert.equal(snapshots.get('sid-f2')?.role, 'leader');
  let textNow = sections.get(agent.ctx).opts.text();
  assert.ok(textNow.includes(seed('leader.md')) && textNow.includes('你的角色是 leader'));
  assert.equal(attached.states.roleFallbacks, 0);
  assert.equal(warnings.some(message => message.includes('role unresolved')), false);
  currentAuthority = { role: 'member', memberId: 'm-1', leaderMode: 'normal', leaderModeValid: true, authorizable: true };
  await bus.emitAsync('tools/change', {});
  assert.equal(calls, 3, 'already attached agent still force-refreshes on tools/change');
  textNow = sections.get(agent.ctx).opts.text();
  assert.equal(textNow.includes(seed('leader.md')), false);
  assert.ok(textNow.includes(seed('discipline.md')) && textNow.includes(seed('team.md')));
  assert.equal(attached.states.roleFallbacks, 1);
  assert.ok(warnings.some(message => message.includes('unknown role member memberId m-1; fallback=shared-contract; session=sid-f2')));
  currentAuthority = { role: 'member', memberId: 'developer-1', leaderMode: 'normal', leaderModeValid: true, authorizable: true };
  await bus.emitAsync('tools/change', {});
  assert.equal(calls, 4);
  textNow = sections.get(agent.ctx).opts.text();
  assert.ok(textNow.includes(seed('developer.md')) && textNow.includes('你的角色是 developer'));
  assert.equal(textNow.includes(seed('leader.md')), false);
  assert.equal(attached.states.roleFallbacks, 1);
  attached.dispose();
});

test('F2 concurrent forced refresh reuses the in-flight authority promise', async () => {
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const snapshots = new Map();
  const getAuthority = async (sid) => {
    calls += 1;
    await gate;
    const snapshot = { sessionId: sid, role: 'leader', memberId: 'lead', leaderMode: 'normal', leaderModeValid: true, authorizable: true };
    snapshots.set(sid, snapshot);
    return snapshot;
  };
  const presets = new Map();
  const registry = { composedPreset: (ctxArg) => presets.get(ctxArg) };
  const bus = eventBus();
  const agent = { id: 'inflight-agent', options: {}, session: { id: 'sid-inflight' }, ctx: { reflect: { get: (name) => name === 'agentPresets' ? registry : undefined }, systemPrompt: { section(opts) { this.current = opts; return () => { this.current = null; }; } }, effect() {} } };
  presets.set(agent.ctx, 'moss-team');
  const ctx = { agents: { list: () => [agent] }, on: bus.on, logger: { warn() {} } };
  const attached = attachPromptSections(ctx, { getAuthority, roleOf: (a) => snapshots.get(a.session.id) ?? null, modeLookup: (sid) => snapshots.get(sid) ?? null });
  assert.equal(calls, 1);
  const forced = bus.emitAsync('tools/change', {});
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(calls, 1, 'in-flight request is shared, not duplicated');
  assert.equal(attached.states.refreshes, 1);
  release();
  await forced;
  assert.equal(calls, 1);
  assert.equal(snapshots.get('sid-inflight')?.role, 'leader');
  assert.ok(agent.ctx.systemPrompt.current.text().includes('你的角色是 leader'));
  attached.dispose();
});

test('F2 attachHost forwardHooks observation bootstrap and prompt prefetch share one workspace bootstrap before authority', async () => {
  class FakeHarnessError extends Error { constructor(message, code, options = undefined) { super(message, options); this.name = 'HarnessError'; this.code = code; } }
  const root = tempDir();
  let ensureCalls = 0;
  let bootstraps = 0;
  let authorityCalls = 0;
  let bindingsReady = false;
  let role = 'leader';
  let memberId = 'lead';
  const fetchImpl = async (url, options = {}) => {
    ensureCalls += 1;
    const body = JSON.parse(options.body || '{}');
    await new Promise(resolve => setTimeout(resolve, 15));
    const workspaceRoot = body.workspaceRoot;
    return { ok: true, status: 200, json: async () => ({ ok: true, teamId: workspaceTeamIdOf(workspaceRoot), workspaceRoot, workspaceKey: workspaceKeyOf(workspaceRoot), created: true }) };
  };
  const observed = [];
  const client = {
    async authorityStatus(sid) {
      authorityCalls += 1;
      if (!bindingsReady) throw Object.assign(new Error('session not registered'), { code: 'unknown_session' });
      await new Promise(resolve => setTimeout(resolve, 20));
      return { sessionId: sid, teamId: workspaceTeamIdOf(root), role, memberId, authorizable: true, code: 'authorizable', leaderMode: 'normal', leaderModeValid: true, leaderModeRevision: 1, toolPolicyRevision: 1, leaderEpoch: 1, commanderWhitelist: ['dmt_*', 'tdb_recall'], heroToolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'], visibleFixedTools: ['dmt_list'] };
    },
    async bootstrap({ adapterInstanceId, bindings }) {
      bootstraps += 1;
      await new Promise(resolve => setTimeout(resolve, 25));
      bindingsReady = true;
      return { protocolVersion: '1.0', sessionTokens: Object.fromEntries(bindings.map(binding => [binding.sessionId, 'token-' + binding.sessionId])) };
    },
    async observeHook(envelope) { observed.push(envelope.hookName); return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'test-observation' }; },
    async decideHook() { return { protocolVersion: '1.0', requestId: 'r', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const presets = new Map();
  const registry = { composedPreset: (ctxArg) => presets.get(ctxArg) };
  const bus = eventBus();
  const listed = [];
  const warnings = [];
  const agent = { id: 'sid-workspace-bootstrap', options: {}, session: { id: 'sid-workspace-bootstrap' }, ctx: { reflect: { get: (name) => name === 'agentPresets' ? registry : undefined }, systemPrompt: { section(opts) { this.current = opts; return () => { this.current = null; }; } }, effect(fn) { fn(); return () => {}; } } };
  presets.set(agent.ctx, 'standard');
  const agentsService = { list: () => listed };
  const ctx = { get: (name) => name === 'agents' ? agentsService : undefined, on: bus.on, reflect: { get: () => undefined }, logger: { info() {}, warn(message) { warnings.push(String(message)); } }, effect: () => {} };
  const state = await attachHost(ctx, { client, HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks: true, spoolPath: path.join(tempDir(), 'spool-m278-bootstrap.jsonl'), promptRefreshIntervalMs: 0, baseUrl: 'http://127.0.0.1:1', fetchImpl, workspaceIsolation: { enabled: true, ownerToken: 'owner-test', resolveWorkspaceRoot: async () => root } });
  assert.ok(state.promptSections && state.promptSections.states.attached === 0);
  listed.push(agent);
  await bus.emitAsync('agent/created', { agent, source: 'fresh' });
  assert.ok(ensureCalls >= 1);
  assert.equal(bootstraps, 1, 'observation, prompt prefetch and model-policy observers share one workspace bootstrap');
  assert.equal(bindingsReady, true);
  assert.ok(authorityCalls >= 1);
  assert.equal(state.promptSections.states.attached, 0, 'standard preset remains unattached');
  assert.ok(observed.includes('agent/created'), 'forwardHooks observation path ran');
  assert.equal(warnings.some(message => message.includes('role unresolved') || message.includes('leader prompt mode unavailable')), false);
  presets.set(agent.ctx, 'moss-team');
  await bus.emitAsync('tools/change', {});
  assert.equal(state.promptSections.states.attached, 1);
  assert.equal(bootstraps, 1);
  let text = agent.ctx.systemPrompt.current.text();
  assert.ok(text.includes(seed('leader.md')) && text.includes('你的角色是 leader') && text.includes(seed('discipline.md')) && text.includes(seed('team.md')));
  role = 'member';
  memberId = 'developer-1';
  await state.promptSections.provider.refresh('sid-workspace-bootstrap');
  text = agent.ctx.systemPrompt.current.text();
  assert.ok(text.includes(seed('developer.md')) && text.includes('你的角色是 developer'));
  assert.equal(text.includes(seed('leader.md')), false);
  state.dispose();
});
