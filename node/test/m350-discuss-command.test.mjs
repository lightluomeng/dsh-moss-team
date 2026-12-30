import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDiscussPrompt, createDiscussRuntime, DISCUSS_COMMAND_NAME, DISCUSS_COMMAND_DESCRIPTION, DISCUSS_COOLDOWN_MS } from '../adapter/discuss-command.js';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function leaderAgent(id = 'session-leader') {
  const calls = [];
  return {
    id,
    calls,
    async followup(message) { calls.push(message); },
  };
}

test('m350 discuss prompt instructs leader to publish a discussion board and keeps optional user note', () => {
  const base = buildDiscussPrompt('');
  assert.ok(base.includes('dmt_discussion_write'));
  assert.ok(base.includes('action: "publish"'));
  assert.ok(base.includes('不要替用户作答'));
  assert.equal(base.includes('用户补充说明'), false);
  const withNote = buildDiscussPrompt('  先讨论 B 方案  ');
  assert.ok(withNote.endsWith('用户补充说明：先讨论 B 方案'));
  assert.equal(buildDiscussPrompt('   ').includes('用户补充说明'), false);
});

test('m350 leader invocation sends one followup prompt, bumps the open signal and dedupes rapid repeats', async () => {
  let clock = 1000;
  const agent = leaderAgent();
  const warns = [];
  const runtime = createDiscussRuntime({
    resolveBinding: async (sessionId) => ({ managed: true, role: 'leader', teamId: 'team-a', leaderSessionId: sessionId }),
    now: () => clock,
    warn: (code, detail) => warns.push({ code, detail }),
  });
  const first = await runtime.handle({ agent, rawInput: '  补充 A  ', attachments: [], signal: new AbortController().signal });
  assert.equal(first.kind, 'success');
  assert.ok(first.text.includes('已请 leader'));
  assert.equal(agent.calls.length, 1);
  assert.equal(agent.calls[0].role, 'user');
  assert.equal(agent.calls[0].source.kind, 'moss-discuss');
  assert.ok(agent.calls[0].content[0].text.includes('dmt_discussion_write'));
  assert.ok(agent.calls[0].content[0].text.includes('用户补充说明：补充 A'));
  assert.deepEqual(runtime.openSignalOf('session-leader'), { seq: 1, atMs: 1000 });

  clock = 1000 + DISCUSS_COOLDOWN_MS - 1;
  const second = await runtime.handle({ agent, rawInput: '', attachments: [], signal: new AbortController().signal });
  assert.equal(second.kind, 'success');
  assert.ok(second.text.includes('正在整理'));
  assert.equal(agent.calls.length, 1);
  assert.equal(runtime.openSignalOf('session-leader').seq, 1);

  clock = 1000 + DISCUSS_COOLDOWN_MS;
  const third = await runtime.handle({ agent, rawInput: '', attachments: [], signal: new AbortController().signal });
  assert.equal(third.kind, 'success');
  assert.equal(agent.calls.length, 2);
  assert.equal(agent.calls[1].content[0].text.includes('用户补充说明'), false);
  assert.deepEqual(runtime.openSignalOf('session-leader'), { seq: 2, atMs: clock });
  assert.equal(warns.length, 0);
});

test('m350 non-leader sessions get a clear error and no prompt or open signal', async () => {
  const agent = leaderAgent('session-member');
  const runtime = createDiscussRuntime({ resolveBinding: async () => ({ managed: true, role: 'member', teamId: 'team-a' }), now: () => 2000 });
  const result = await runtime.handle({ agent, rawInput: '', attachments: [], signal: new AbortController().signal });
  assert.equal(result.kind, 'error');
  assert.ok(result.text.includes('仅可在绑定团队的 leader 会话使用'));
  assert.equal(agent.calls.length, 0);
  assert.equal(runtime.openSignalOf('session-member'), null);

  const unbound = createDiscussRuntime({ resolveBinding: async () => null, now: () => 2000 });
  const unboundResult = await unbound.handle({ agent, rawInput: '', attachments: [], signal: new AbortController().signal });
  assert.equal(unboundResult.kind, 'error');
  assert.equal(agent.calls.length, 0);

  const thrown = createDiscussRuntime({ resolveBinding: async () => { throw new Error('host down'); }, now: () => 2000 });
  const thrownResult = await thrown.handle({ agent, rawInput: '', attachments: [], signal: new AbortController().signal });
  assert.equal(thrownResult.kind, 'error');
});

test('m350 followup failure returns an error without marking a cooldown or open signal', async () => {
  const warns = [];
  const agent = { id: 'session-leader', async followup() { throw new Error('controller unavailable'); } };
  const runtime = createDiscussRuntime({ resolveBinding: async () => ({ managed: true, role: 'leader', teamId: 'team-a' }), now: () => 3000, warn: (code, detail) => warns.push({ code, detail }) });
  const result = await runtime.handle({ agent, rawInput: '', attachments: [], signal: new AbortController().signal });
  assert.equal(result.kind, 'error');
  assert.equal(result.text, '/discuss 执行失败，请稍后重试');
  assert.equal(runtime.openSignalOf('session-leader'), null);
  assert.equal(runtime.lastRequestedAt.size, 0);
  assert.equal(warns[0].code, 'discuss_command_failed');
});

test('m350 command registration exposes /discuss metadata with optional input and keeps the handler wired', async () => {
  const registered = [];
  const runtime = createDiscussRuntime({ resolveBinding: async () => null, now: () => 1 });
  const disposer = runtime.registerWith({ register(definition) { registered.push(definition); return () => {}; } });
  assert.equal(typeof disposer, 'function');
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, DISCUSS_COMMAND_NAME);
  assert.equal(registered[0].name, 'discuss');
  assert.equal(registered[0].description, DISCUSS_COMMAND_DESCRIPTION);
  assert.deepEqual(registered[0].input, { hint: '补充说明（可选）' });
  assert.equal(typeof registered[0].handler, 'function');
  assert.equal(runtime.registerWith({}), null);
  assert.equal(runtime.registerWith({ register() { throw new Error('dup'); } }), null);
});

test('m350 host plugin wires the discuss runtime to the command service and BFF exposes the open signal', () => {
  const host = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
  assert.ok(host.includes("import { createDiscussRuntime } from './discuss-command.js';"));
  assert.ok(host.includes('const discussRuntime = createDiscussRuntime({ resolveBinding: bffResolveBinding, warn });'));
  assert.ok(host.includes('discussionOpenSignal: (sessionId) => discussRuntime.openSignalOf(sessionId),'));
  assert.ok(host.includes('ctx.inject(["commands"]'));
  const bff = fs.readFileSync(path.join(nodeDir, 'adapter', 'legacy-ui-bff.js'), 'utf8');
  assert.ok(bff.includes("const discussionOpenSignal = typeof config.discussionOpenSignal === 'function' ? config.discussionOpenSignal : null;"));
  assert.ok(bff.includes('payload.discussOpen = { seq: signal.seq, atMs: signal.atMs ?? null };'));
  const client = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  assert.ok(client.includes('const discussOpenSeq = Number(discussionState?.data?.discussOpen?.seq ?? 0) || 0;'));
  assert.ok(client.includes('if (discussOpenSeq > lastDiscussOpenSeqRef.current) {'));
});
