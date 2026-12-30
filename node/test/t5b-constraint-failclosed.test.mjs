import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';
import { attachHost } from '../adapter/host-plugin.js';
import { resolveHostConfig, CONSTRAINT_HOST_DEFAULTS as HOST_CONFIG_DEFAULTS } from '../adapter/host-config.js';
import { CONSTRAINT_HOST_DEFAULTS as ADAPTER_DEFAULTS, resolveConstraintHostConfig } from '../constraint/host-adapter.js';

const nodeDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function makeHarness({ dir, constraints = {}, preset = 'moss-team' }) {
  const handlers = new Map();
  const normalized = { ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), ...constraints };
  const ctx = {
    on(event, listener) { handlers.set(event, listener); return () => {}; },
    tools: { register() { return () => {}; } },
    get(name) { return name === 'agentPresets' ? { composedPreset: () => preset } : undefined; },
  };
  const client = {
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook() { return { protocolVersion: '1.0', requestId: 'o', outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const config = {
    client, HarnessErrorCtor: class extends Error {}, registerTools: false, forwardHooks: true,
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader', sessionId: 's-one' }),
    constraints: normalized, maxAttempts: 1, budgetMs: 500, spoolPath: path.join(dir, 'spool.jsonl'), constraintDurableDir: dir,
  };
  return { ctx, config, handlers };
}

function agentFor(preset = 'moss-team') {
  return { id: 'a-one', session: { id: 's-one' }, ctx: { get: (name) => name === 'agentPresets' ? { composedPreset: () => preset } : undefined } };
}

test('B2 constraint defaults have one source: resolveConstraintHostConfig(undefined,{}) and resolveHostConfig({}) are enforce', () => {
  assert.deepEqual(HOST_CONFIG_DEFAULTS, ADAPTER_DEFAULTS);
  const direct = resolveConstraintHostConfig(undefined, {});
  assert.equal(direct.enabled, true);
  assert.equal(direct.mode, 'enforce');
  assert.deepEqual([...direct.teamIds], []);
  const resolved = resolveHostConfig({});
  assert.equal(resolved.config.constraints.enabled, true);
  assert.equal(resolved.config.constraints.mode, 'enforce');
  assert.deepEqual([...resolved.config.constraints.teamIds], []);
});

test('B1 default enforce without Orleans supply fails closed on durable path/corrupt/lock failures and never calls next', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-b1-failclosed-'));
  try {
    const filePath = path.join(root, 'ordinary-file');
    fs.writeFileSync(filePath, 'not a directory');
    const corruptDir = path.join(root, 'corrupt');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'state.sqlite'), 'definitely not a sqlite database');
    const blockedPath = path.join(root, 'blocked-db');
    fs.mkdirSync(blockedPath, { recursive: true });
    fs.mkdirSync(path.join(blockedPath, 'state.sqlite'), { recursive: true });
    for (const badDir of [filePath, corruptDir, blockedPath]) {
      const h = makeHarness({ dir: badDir, constraints: { enabled: undefined, mode: undefined } });
      delete h.config.constraints.enabled;
      delete h.config.constraints.mode;
      const state = await attachHost(h.ctx, h.config);
      try {
        assert.equal(state.constraintHost, null);
        assert.equal(state.warnings.some((item) => item.code === 'constraint_enforcement_unavailable'), true);
        let nextCalls = 0;
        await assert.rejects(() => h.handlers.get('tools/pre-execute')({ callId: 'b1-call', name: 'dmt_create', arguments: { weight: 1 }, agent: agentFor() }, async () => { nextCalls += 1; return { kind: 'allow' }; }), (error) => /约束强制执行器初始化失败|约束/.test(error?.message ?? ''));
        assert.equal(nextCalls, 0);
        assert.equal(state.stats.constraintErrors, 1);
        const settled = await Promise.allSettled([1, 2, 3].map((n) => h.handlers.get('tools/pre-execute')({ callId: 'b1-concurrent-' + n, name: 'dmt_create', arguments: { weight: 1 }, agent: agentFor() }, async () => { nextCalls += 1; return { kind: 'allow' }; })));
        assert.equal(settled.every((item) => item.status === 'rejected'), true);
        assert.equal(nextCalls, 0);
        assert.equal(state.stats.constraintErrors, 4);
      } finally { state.dispose(); }
    }
    const first = makeHarness({ dir: path.join(root, 'locked'), constraints: { enabled: undefined, mode: undefined } });
    delete first.config.constraints.enabled; delete first.config.constraints.mode;
    const holder = await attachHost(first.ctx, first.config);
    try {
      assert.ok(holder.constraintHost, 'normal default durable without supply must initialize');
      let normalNext = 0;
      const normal = await first.handlers.get('tools/pre-execute')({ callId: 'b1-normal', name: 'dmt_create', arguments: { weight: 1 }, agent: agentFor() }, async () => { normalNext += 1; return { kind: 'allow' }; });
      assert.equal(normalNext, 1, 'normal durable enforce must not be blocked');
      assert.ok(normal.kind === 'allow' || normal.kind === 'deny');
      const second = makeHarness({ dir: path.join(root, 'locked'), constraints: { enabled: undefined, mode: undefined } });
      delete second.config.constraints.enabled; delete second.config.constraints.mode;
      const blocked = await attachHost(second.ctx, second.config);
      try {
        assert.equal(blocked.constraintHost, null);
        assert.equal(blocked.warnings.some((item) => item.code === 'constraint_enforcement_unavailable'), true);
        let nextCalls = 0;
        await assert.rejects(() => second.handlers.get('tools/pre-execute')({ callId: 'b1-lock', name: 'dmt_create', arguments: { weight: 1 }, agent: agentFor() }, async () => { nextCalls += 1; return { kind: 'allow' }; }));
        assert.equal(nextCalls, 0);
      } finally { blocked.dispose(); }
    } finally { holder.dispose(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('B1 explicit drift and standard agents keep opt-out/shadow/non-moss semantics', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-b1-optout-'));
  try {
    const badPath = path.join(root, 'ordinary-file');
    fs.writeFileSync(badPath, 'blocked');
    const off = makeHarness({ dir: badPath, constraints: { enabled: false, mode: 'enforce' } });
    const offState = await attachHost(off.ctx, off.config);
    try {
      let next = 0;
      const result = await off.handlers.get('tools/pre-execute')({ callId: 'off', name: 'dmt_create', arguments: {}, agent: agentFor() }, async () => { next += 1; return { kind: 'allow' }; });
      assert.equal(result.kind, 'allow'); assert.equal(next, 1);
    } finally { offState.dispose(); }
    const shadow = makeHarness({ dir: badPath, constraints: { enabled: true, mode: 'shadow' } });
    const shadowState = await attachHost(shadow.ctx, shadow.config);
    try {
      assert.ok(shadowState.warnings.some((item) => item.code === 'constraint_host_disabled'));
      let next = 0;
      const result = await shadow.handlers.get('tools/pre-execute')({ callId: 'shadow', name: 'dmt_create', arguments: {}, agent: agentFor() }, async () => { next += 1; return { kind: 'allow' }; });
      assert.equal(result.kind, 'allow'); assert.equal(next, 1);
    } finally { shadowState.dispose(); }
    const standard = makeHarness({ dir: badPath, constraints: { enabled: undefined, mode: undefined }, preset: 'standard' });
    delete standard.config.constraints.enabled; delete standard.config.constraints.mode;
    const standardState = await attachHost(standard.ctx, standard.config);
    try {
      assert.equal(standardState.warnings.some((item) => item.code === 'constraint_enforcement_unavailable'), true);
      let next = 0;
      const result = await standard.handlers.get('tools/pre-execute')({ callId: 'standard', name: 'dmt_create', arguments: {}, agent: agentFor('standard') }, async () => { next += 1; return { kind: 'allow' }; });
      assert.equal(result.kind, 'allow'); assert.equal(next, 1, 'non-moss agent must not be blocked by constraint init failure');
    } finally { standardState.dispose(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('B1 missing node:sqlite builtin fails closed for default enforce without Orleans supply', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-b1-nosqlite-'));
  const pluginUrl = pathToFileURL(path.join(nodeDir, 'adapter', 'host-plugin.js')).href;
  const rulesUrl = pathToFileURL(path.join(nodeDir, 'constraint', 'builtins', 'first-batch.js')).href;
  const code = `
    const original = process.getBuiltinModule;
    process.getBuiltinModule = (id) => id === 'node:sqlite' ? undefined : original.call(process, id);
    const { attachHost } = await import(${JSON.stringify(pluginUrl)});
    const { getBuiltinRuleSet } = await import(${JSON.stringify(rulesUrl)});
    const handlers = new Map();
    const ctx = { on(e,l){ handlers.set(e,l); return ()=>{}; }, tools:{register(){return ()=>{};}}, get(n){ return n === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined; } };
    const client = { async decideHook(e){ return { protocolVersion:'1.0', requestId:e.requestId, outcome:'continue', source:'orleans-authority', actions:[], effects:[], extensions:{} }; }, async observeHook(){ return { protocolVersion:'1.0', requestId:'o', outcome:'continue', source:'orleans-authority', actions:[], effects:[], extensions:{} }; } };
    const config = { client, HarnessErrorCtor: class extends Error {}, registerTools:false, forwardHooks:true, resolveBinding:async()=>({managed:true,teamId:'team-a',role:'leader',memberId:'m-leader',sessionId:'s-one'}), constraints:{ ruleSet:getBuiltinRuleSet(), authorityProvider:async()=>({authoritySeq:1,leaderEpoch:1,leaderMode:'normal',policyRevision:'p-1'}) }, maxAttempts:1, budgetMs:500, spoolPath:${JSON.stringify(path.join(dir, 'spool.jsonl'))}, constraintDurableDir:${JSON.stringify(dir)} };
    const state = await attachHost(ctx, config);
    const agent = { id:'a-one', session:{id:'s-one'}, ctx:{ get:(n)=> n === 'agentPresets' ? { composedPreset:()=> 'moss-team' } : undefined } };
    let next = 0; let rejected = false;
    try { await handlers.get('tools/pre-execute')({ callId:'nosqlite', name:'dmt_create', arguments:{}, agent }, async()=>{ next += 1; return {kind:'allow'}; }); } catch { rejected = true; }
    process.stdout.write(JSON.stringify({ hostNull: state.constraintHost === null, rejected, next, errors: state.stats.constraintErrors, warning: state.warnings.some((w)=>w.code === 'constraint_enforcement_unavailable') }));
    state.dispose();
  `;
  try {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: nodeDir, encoding: 'utf8', timeout: 30000 });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout);
    assert.deepEqual(result, { hostNull: true, rejected: true, next: 0, errors: 1, warning: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
