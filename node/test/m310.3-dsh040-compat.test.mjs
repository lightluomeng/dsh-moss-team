import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEADER_REST_TOOL_NAMES } from '../adapter/constants.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const readText = (relative) => fs.readFileSync(path.join(nodeDir, relative), 'utf8');
const pkg = JSON.parse(readText('package.json'));
const patch = readText('cordis.patch.yml');
const expectedRange = '^0.3.0-rc.1 || ^0.4.0-rc.1';

const conditionalRows = [...patch.matchAll(/^ {14}- id: (workflow-ptc|tool-workflow)\n {16}name: '([^']+)'\n {16}disabled: !!js "([^"]+)"/gm)].map(match => ({ rowId: match[1], moduleName: match[2], expression: match[3] }));
const disabledForInvocation = (ctx) => new Function('ctx', `return (${conditionalRows[0].expression})`)(ctx);

test('rc.2 declares DSH 0.3 and 0.4 prerelease compatibility on engines and every DeepSeek peer without broadening Node, React, or 0.5', () => {
  assert.equal(pkg.version, '0.3.1-rc.3');
  assert.equal(pkg.engines.node, '>=24');
  assert.equal(pkg.engines.dsh, expectedRange);
  const deepseekPeers = ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar-right', '@deepseek-ai/dsh-client-ui-workspace', '@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-agent-team', '@deepseek-ai/dsh-tool-agent-team'];
  assert.deepEqual(Object.keys(pkg.peerDependencies).filter(name => name.startsWith('@deepseek-ai/')).sort(), [...deepseekPeers].sort());
  for (const name of deepseekPeers) {
    assert.equal(pkg.peerDependencies[name], expectedRange, name);
    assert.equal(pkg.peerDependencies[name].includes('0.5'), false, name);
  }
  assert.equal(pkg.peerDependencies.react, '^18.2.0');
  assert.equal(pkg.engines.dsh.includes('0.5'), false);
  assert.equal(pkg.engines.dsh.startsWith('^0.3.0-rc.1 ||'), true);
});

test('preset keeps original workflow rows/config and disables both only for a valid runtimeVersion semver at least 0.4', () => {
  assert.deepEqual(conditionalRows.map(row => [row.rowId, row.moduleName]), [['workflow-ptc', '@deepseek-ai/dsh-workflow-ptc'], ['tool-workflow', '@deepseek-ai/dsh-tool-workflow']]);
  assert.equal(new Set(conditionalRows.map(row => row.expression)).size, 1);
  assert.equal(conditionalRows[0].expression.includes("ctx.get('profileContext')?.runtimeVersion"), true);
  assert.match(patch, /- id: workflow-ptc\s+name: '@deepseek-ai\/dsh-workflow-ptc'\s+disabled: !!js "[^"]+"\s+config:\s+provider: spawn\s+- id: tool-workflow\s+name: '@deepseek-ai\/dsh-tool-workflow'\s+disabled: !!js "[^"]+"/);
  assert.match(patch, /- id: tool-subagent-control\s+name: '@deepseek-ai\/dsh-tool-subagent-control'\s+config:\s+interrupt: true\s+- id: tool-team-member\s+name: '@550w\/dsh-moss-team\/tool-team-member'/);
  assert.equal(patch.includes('allow-version'), false);
  assert.equal(patch.includes('compatibility.json'), false);
  const evaluate = (value) => ({ get: (name) => name === 'profileContext' ? { runtimeVersion: value } : undefined });
  for (const value of [undefined, null, '', '   ', {}, [], 0.4, 4, true, '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.1-rc.1', '0.3.99', 'v0.3.9', '00.03.99', '0.4', '0.4.x', 'x.4.0', '0..4', '0.4.0.1', 'not-a-version', '0.4.0-']) {
    assert.equal(disabledForInvocation(evaluate(value)), false, String(value));
  }
  for (const value of ['0.4.0-rc.1', '0.4.0-rc.1.2.3', '0.4.0-alpha.1', '0.4.0-beta.3', '0.4.0', '0.4.1', '0.4.12', '0.5.0-rc.1', '0.5.0', '0.10.0', '1.0.0', 'v0.4.0-rc.1', 'V0.4.0', ' 0.4.0-rc.1 ', '0.4.0-rc.1+build.7', '0.4.0+build']) {
    assert.equal(disabledForInvocation(evaluate(value)), true, value);
  }
  const realCtx = (runtimeVersion) => ({ get: (name) => name === 'profileContext' ? (runtimeVersion === undefined ? undefined : { runtimeVersion }) : undefined });
  assert.equal(new Function('ctx', `return (${conditionalRows[0].expression})`)(realCtx(undefined)), false);
  assert.equal(new Function('ctx', `return (${conditionalRows[0].expression})`)({ get: () => undefined }), false);
  assert.equal(new Function('ctx', `return (${conditionalRows[0].expression})`)(realCtx('0.3.0-rc.5')), false);
  assert.equal(new Function('ctx', `return (${conditionalRows[1].expression})`)(realCtx('0.4.0-rc.1')), true);
});

test('rc.2 retains the three leader-only rest tools and ships a unified client without any ready-rest entry or collaboration polling', () => {
  assert.deepEqual([...LEADER_REST_TOOL_NAMES], ['dmt_rest_list', 'dmt_rest_set', 'dmt_rest_clear']);
  const client = readText('client-unified.js');
  for (const marker of ['data-moss-ready-rest', 'readyRest', 'ready-to-rest', '/moss-team/client/collaboration']) assert.equal(client.includes(marker), false, marker);
  assert.equal(readText('adapter/constants.js').includes("LEADER_REST_TOOL_NAMES = Object.freeze(['dmt_rest_list', 'dmt_rest_set', 'dmt_rest_clear'])"), true);
});
