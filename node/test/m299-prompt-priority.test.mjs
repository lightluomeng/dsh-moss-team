import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDshHostPortBindings } from '../constraint/host-ports.js';
import { applyConstraintsLayer } from '../adapter/host-config.js';
import { CONSTRAINT_HOST_DEFAULTS } from '../constraint/host-adapter.js';
import { makeLeaderScope } from './support/constraint-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');

const promptParams = () => ({
  target: { roleScope: 'leader', sessionId: 's-prio', agentId: 'a-prio', memberId: 'm-prio' },
  reasonCode: 'LEADER_UNANSWERED_MEMBER_MESSAGE',
  messageTemplateId: 'constraint.leader.member-unanswered.v1',
  params: { receivedMemberMessages: 2 },
});

function makePort(mode) {
  const prompts = [];
  const ctx = { sessionController: { async prompt(request) { prompts.push(request); return { accepted: true }; } } };
  const bindings = createDshHostPortBindings(mode === undefined ? { ctx } : { ctx, promptInjectMode: mode });
  return { prompts, prompt: bindings.get('moss.prompt.inject') };
}

async function deliver(prompt) {
  const scope = makeLeaderScope({ sessionId: 's-prio', agentId: 'a-prio', memberId: 'm-prio', turnId: 1, turnRevision: 1 });
  return prompt.execute({ params: promptParams(), request: { scope }, idempotencyKey: 'prompt:priority:1' });
}

test('constraint prompts default to steer mode so they land in the next-step inbox ahead of queued user turns', async () => {
  assert.equal(CONSTRAINT_HOST_DEFAULTS.promptInjectMode, 'steer');
  const port = makePort();
  const result = await deliver(port.prompt);
  assert.equal(result.status, 'applied');
  assert.equal(result.result.mode, 'steer');
  assert.equal(port.prompts.length, 1);
  assert.equal(port.prompts[0].mode, 'steer');
  assert.equal(port.prompts[0].sessionId, 's-prio');
  assert.match(port.prompts[0].requestId, /^moss-constraint:[a-f0-9]{24}$/);
  assert.equal(JSON.stringify(port.prompts[0]).includes('receivedMemberMessages'), false);
});

test('constraint prompt inject mode can be set back to queue explicitly', async () => {
  const port = makePort('queue');
  const result = await deliver(port.prompt);
  assert.equal(result.result.mode, 'queue');
  assert.equal(port.prompts[0].mode, 'queue');
});

test('constraints config layer accepts steer|queue for promptInjectMode and ignores invalid values with a warning', () => {
  const defaults = applyConstraintsLayer(undefined, undefined);
  assert.equal(defaults.promptInjectMode, 'steer');
  assert.equal(applyConstraintsLayer(undefined, { promptInjectMode: 'queue' }).promptInjectMode, 'queue');
  assert.equal(applyConstraintsLayer(undefined, { promptInjectMode: 'steer' }).promptInjectMode, 'steer');
  const warnings = [];
  const invalid = applyConstraintsLayer(undefined, { promptInjectMode: 'urgent' }, (message) => warnings.push(message));
  assert.equal(invalid.promptInjectMode, 'steer');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /promptInjectMode/);
});

test('wiring: host-plugin passes the configured promptInjectMode and non-constraint trusted prompts stay queue-only', () => {
  const hostPlugin = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
  assert.equal(hostPlugin.includes("promptInjectMode: constraintConfig.promptInjectMode === 'queue' ? 'queue' : 'steer'"), true);
  const hostPorts = fs.readFileSync(path.join(nodeDir, 'constraint', 'host-ports.js'), 'utf8');
  assert.equal(hostPorts.includes("promptInjectMode = 'steer'"), true);
  assert.equal(hostPorts.includes("const promptMode = promptInjectMode === 'queue' ? 'queue' : 'steer'"), true);
  assert.equal(hostPorts.includes("mode: promptMode"), true);
  const bridge = fs.readFileSync(path.join(nodeDir, 'adapter', 'prompt-bridge.js'), 'utf8');
  assert.equal(bridge.includes("if (mode !== 'queue') throw new Error('trusted prompts only support queue mode')"), true);
  const hostConfig = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-config.js'), 'utf8');
  assert.equal(hostConfig.includes("raw.promptInjectMode === 'steer' || raw.promptInjectMode === 'queue'"), true);
});
