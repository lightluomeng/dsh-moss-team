import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { workspaceKeyOf, workspaceTeamIdOf } from '../adapter/workspace-team.js';
import { attachHost, resolveConstraintRuleSetPath } from '../adapter/host-plugin.js';
import { createLeaderPromptProvider } from '../adapter/prompt-composer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const temp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const PROMPT_FILES = {
  'discipline.md': '# 纪律\nDISCIPLINE_MARK\n',
  'team.md': '# 团队\nTEAM_MARK\n',
  'leader.md': '# Leader\nLEADER_ONE\n## Leader 模式\n',
  'analyst.md': '# 分析\nANALYST_MARK\n',
  'developer.md': '# 开发\nDEVELOPER_MARK\n',
  'reviewer.md': '# 验收\nREVIEWER_MARK\n',
};
function promptsDirWith(files) {
  const dir = temp('moss-m316-prompts-');
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text, 'utf8');
  return dir;
}

class FakeClient {
  constructor() { this.bootstraps = []; }
  async bootstrap({ adapterInstanceId, bindings }) { this.bootstraps.push({ adapterInstanceId, bindings }); return { protocolVersion: '1.0', sessionTokens: Object.fromEntries(bindings.map(b => [b.sessionId, 'tok-' + b.sessionId])) }; }
}

async function startEnsureServer() {
  const ensured = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/v1/workspace-teams/ensure') {
        const request = JSON.parse(body || '{}');
        ensured.push(request.workspaceRoot);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, teamId: workspaceTeamIdOf(request.workspaceRoot), workspaceRoot: request.workspaceRoot, workspaceKey: workspaceKeyOf(request.workspaceRoot), created: true }));
        return;
      }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, ensured, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function workspaceWithCwd(home) {
  const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(cacheDir, { recursive: true });
  const rootA = path.join(temp('moss-m316-a-'), 'Alpha');
  fs.mkdirSync(rootA, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'session-A.json'), JSON.stringify({ record: { identity: { cwd: rootA } } }));
  return rootA;
}

test('m316 promptsDir never pins the workspace: workspace teams stay on the per-session cwd whether promptsDir is set or empty', async () => {
  const home = temp('moss-m316-home-');
  const rootA = workspaceWithCwd(home);
  const prompts = promptsDirWith(PROMPT_FILES);
  const { server, ensured, baseUrl } = await startEnsureServer();
  try {
    const state = await attachHost({}, { client: new FakeClient(), HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, baseUrl, promptsDir: prompts, workspaceIsolation: { enabled: true, ownerToken: 'owner-secret', dshHome: home } });
    const binding = await state.resolveBinding('session-A');
    assert.equal(binding.managed, true);
    assert.equal(binding.teamId, workspaceTeamIdOf(rootA));
    assert.equal(binding.workspaceKey, workspaceKeyOf(rootA));
    assert.equal(ensured.at(-1), rootA);
    assert.equal(state.hostConfig.compaction.everyTurns, 25);

    const empty = await attachHost({}, { client: new FakeClient(), HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: false, baseUrl, promptsDir: '', workspaceIsolation: { enabled: true, ownerToken: 'owner-secret', dshHome: home } });
    const cwdBinding = await empty.resolveBinding('session-A');
    assert.equal(cwdBinding.teamId, workspaceTeamIdOf(rootA));
    assert.equal(ensured.at(-1), rootA);
  } finally { server.close(); }
});

test('m316 promptsDir volatile reference is read on every prompt build: a volatile update switches the leader prompt to the new directory', () => {
  const dirOne = promptsDirWith(PROMPT_FILES);
  const dirTwo = promptsDirWith({ ...PROMPT_FILES, 'leader.md': '# Leader\nLEADER_TWO\n## Leader 模式\n' });
  let current = dirOne;
  const provider = createLeaderPromptProvider({ promptsDir: () => current });
  const first = provider.textFor('session-A', 'leader');
  assert.ok(first.includes('LEADER_ONE'));
  assert.ok(first.includes('DISCIPLINE_MARK') && first.includes('TEAM_MARK'));
  assert.equal(provider.promptsDir, dirOne);

  current = dirTwo;
  const second = provider.textFor('session-A', 'leader');
  assert.ok(second.includes('LEADER_TWO'));
  assert.equal(second.includes('LEADER_ONE'), false);
  assert.equal(provider.promptsDir, dirTwo);

  current = '';
  const seeded = provider.textFor('session-A', 'leader');
  assert.ok(seeded.includes('章节·纪律') && seeded.includes('章节·团队'));
  assert.equal(seeded.includes('LEADER_TWO'), false);
  assert.equal(provider.promptsDir, path.join(nodeDir, 'prompts'));
});

test('m316 moss-team-workflow.json under promptsDir is loaded as the workflow rule layer', async () => {
  const dir = promptsDirWith(PROMPT_FILES);
  fs.writeFileSync(path.join(dir, 'moss-team-workflow.json'), JSON.stringify({ version: 1, compaction: { everyTurns: 33 } }), 'utf8');
  const state = await attachHost({}, { registerTools: false, forwardHooks: false, promptsDir: dir });
  assert.equal(state.hostConfig.compaction.everyTurns, 33);

  const plain = await attachHost({}, { registerTools: false, forwardHooks: false });
  assert.equal(plain.hostConfig.compaction.everyTurns, 25);
});

test('m316 constraint rule set relative paths resolve under promptsDir, absolute paths stay as-is', () => {
  const dir = promptsDirWith(PROMPT_FILES);
  assert.equal(resolveConstraintRuleSetPath('rules/my.json', dir), path.join(dir, 'rules', 'my.json'));
  assert.equal(resolveConstraintRuleSetPath(path.join(dir, 'abs.json'), dir), path.join(dir, 'abs.json'));
  assert.equal(resolveConstraintRuleSetPath('rel.json', ''), path.resolve('rel.json'));
  assert.equal(resolveConstraintRuleSetPath('', dir), '');
});

test('m316 wiring: host exports a Config schema with volatile promptsDir, the client gate registers the plugins.bundle.config card, and the package declares the schemastery dependency', () => {
  const host = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
  assert.equal(host.includes("await import('@deepseek-ai/schemastery')"), true);
  assert.equal(host.includes('export const Config = '), true);
  assert.equal(host.includes("schemastery.object({ promptsDir: volatileField(schemastery.string().default('')) })"), true);
  assert.equal(host.includes("ctx?.on?.('loader/volatile-update'"), true);
  assert.equal(host.includes('configuredPromptsDirOf'), true);
  assert.equal(host.includes("PROMPTS_WORKFLOW_FILE = 'moss-team-workflow.json'"), true);
  assert.equal(host.includes('promptsDir: () => promptsDirNow() || undefined'), true);
  assert.equal(host.includes('pinnedWorkspaceRootOf'), false);

  const gate = fs.readFileSync(path.join(nodeDir, 'client-gate-entry.js'), 'utf8');
  for (const marker of [
    'function createPromptsSettingsCard(requireFn)',
    'new primitives.SettingsFormModel(scope, [primitives.settingsTextField("promptsDir")])',
    'hooks: { mossTeamPromptsForm: this.store }',
    'name: "plugins.bundle.config", key: SETTINGS_ID',
    'configForms.whileServed([SETTINGS_ENTRY_ID]',
    'const SETTINGS_ENTRY_ID = "dsh-moss-team";',
    'registerPromptsSettingCard(ctx);',
    'plugin-config-dsh-moss-team-prompts-dir',
    '提示词和规则目录（promptsDir）',
    '工作区始终跟随会话工作区',
  ]) assert.equal(gate.includes(marker), true, 'missing settings-card marker: ' + marker);
  assert.equal(gate.includes('plugin-config-dsh-moss-team-workspace-root'), false);
  const unified = fs.readFileSync(path.join(nodeDir, 'client-unified.js'), 'utf8');
  for (const marker of ['plugins.bundle.config', 'MossTeamPromptsSettings', 'registerPromptsSettingCard', 'plugin-config-dsh-moss-team-prompts-dir']) assert.equal(unified.includes(marker), true, 'unified client missing: ' + marker);

  const pkg = JSON.parse(fs.readFileSync(path.join(nodeDir, 'package.json'), 'utf8'));
  assert.equal(typeof pkg.dependencies?.['@deepseek-ai/schemastery'], 'string');
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'), true);
});
