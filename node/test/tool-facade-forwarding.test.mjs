import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixedToolDefinitions, createToolExecutor } from '../adapter/tool-registry.js';
import { FIXED_TOOL_NAMES } from '../adapter/constants.js';

test('fixed tool forwarding injects the stable call commandId into arguments without overriding explicit input', async () => {
  const seen = [];
  const client = {
    async callTool(request) {
      seen.push(request);
      return { ok: true, result: { ok: true, data: { counts: {} } }, commandId: request.commandId };
    },
  };
  const executor = createToolExecutor({
    client,
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }),
    sessionTokens: new Map([['s-leader', 'sess-token']]),
  });
  const exec = { callId: 'call-1', agent: { session: { id: 's-leader' } } };
  const response = await executor('dmt_summary', {}, exec);
  assert.equal(response.ok, true);
  assert.equal(seen[0].commandId, 'dsh:call-1');
  assert.equal(seen[0].arguments.commandId, 'dsh:call-1');
  assert.equal(seen[0].teamId, 'team-a');
  assert.equal(seen[0].sessionToken, 'sess-token');
  await executor('dmt_create', { title: 'x', weight: 2, commandId: 'explicit-cmd' }, exec);
  assert.equal(seen[1].commandId, 'explicit-cmd');
  assert.equal(seen[1].arguments.commandId, 'explicit-cmd');
});

test('fixed tool forwarding normalizes a typed domain error without retrying the call', async () => {
  let calls = 0;
  const client = {
    async callTool(request) {
      calls += 1;
      return { ok: true, result: { ok: false, data: null, error: { code: 'rev_conflict', message: 'stale', retryable: false, source: 'conflict' } }, commandId: request.commandId };
    },
  };
  const executor = createToolExecutor({
    client,
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }),
    sessionTokens: new Map([['s-leader', 'sess-token']]),
  });
  const response = await executor('dmt_change', { id: 'm1', field: 'title', value: 'x' }, { callId: 'call-2', agent: { session: { id: 's-leader' } } });
  assert.equal(calls, 1);
  assert.equal(response.ok, false);
  assert.equal(response.data, null);
  assert.equal(response.error.code, 'rev_conflict');
  assert.equal(response.error.source, 'conflict');
});

test('fixed tool forwarding generates unique auto commandIds when exec.callId is missing', async () => {
  const seen = [];
  const client = {
    async callTool(request) {
      seen.push(request);
      return { ok: true, result: { ok: true, data: {} }, commandId: request.commandId };
    },
  };
  const executor = createToolExecutor({
    client,
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader' }),
    sessionTokens: new Map([['s-leader', 'sess-token']]),
  });
  const exec = { agent: { session: { id: 's-leader' } } };
  await executor('dmt_summary', {}, exec);
  await executor('dmt_summary', {}, exec);
  assert.match(seen[0].commandId, /^dsh:auto-[0-9a-f-]{36}$/);
  assert.match(seen[1].commandId, /^dsh:auto-[0-9a-f-]{36}$/);
  assert.notEqual(seen[0].commandId, seen[1].commandId);
  assert.equal(seen[0].arguments.commandId, seen[0].commandId);
  assert.equal(seen[1].arguments.commandId, seen[1].commandId);
});

test('fixed tool definitions cover exactly 33 fixed names and include the three progressive reads', () => {
  assert.equal(FIXED_TOOL_NAMES.length, 33);
  const definitions = createFixedToolDefinitions({ executeTool: async () => ({ ok: true, data: {} }) });
  assert.equal(definitions.length, 33);
  const names = new Set(definitions.map(definition => definition.name));
  for (const name of ['dmt_tree', 'dmt_events', 'dmt_content_read', 'dmt_summary', 'dmt_discussion_write']) assert.equal(names.has(name), true, name);
  assert.equal(definitions.find(definition => definition.name === 'dmt_summary').parameters.additionalProperties, false);
});
