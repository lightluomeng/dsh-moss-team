import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachHost } from '../adapter/host-plugin.js';
import { makeRules } from './support/constraint-fixtures.mjs';

class FakeHarnessError extends Error {}

const makeInstance = ({ profileDir, stateDir = undefined }) => {
  const handlers = new Map();
  const ctx = {
    on(event, listener) { handlers.set(event, listener); return () => {}; },
    tools: { register() { return () => {}; } },
    get(name) { return name === 'profileContext' ? { dir: profileDir } : undefined; },
    sessionController: { async prompt() { return { accepted: true }; } },
    workspaceRegistry: { archivedSessionIds: [], async archiveSession() {} },
  };
  const client = {
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
  const config = {
    client,
    HarnessErrorCtor: FakeHarnessError,
    registerTools: false,
    forwardHooks: true,
    resolveBinding: async () => ({ managed: true, teamId: 'team-a', role: 'leader', memberId: 'm-leader' }),
    spoolPath: path.join(profileDir, 'spool.jsonl'),
    maxAttempts: 1,
    budgetMs: 500,
    ...(stateDir ? { constraintStateDir: stateDir } : {}),
    constraints: {
      enabled: true,
      mode: 'shadow',
      ruleSet: makeRules(),
      authorityProvider: () => ({ authoritySeq: 7, leaderEpoch: 3, leaderMode: 'normal', policyRevision: 'policy-r1' }),
      projectionProvider: () => ({}),
    },
  };
  return attachHost(ctx, config);
};

test('default durable constraint state is scoped to the DSH profile instance directory', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-instance-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const firstProfile = path.join(root, 'profiles', 'first');
  const secondProfile = path.join(root, 'profiles', 'second');
  fs.mkdirSync(firstProfile, { recursive: true });
  fs.mkdirSync(secondProfile, { recursive: true });
  const first = await makeInstance({ profileDir: firstProfile });
  const second = await makeInstance({ profileDir: secondProfile });
  t.after(() => first.dispose());
  t.after(() => second.dispose());
  const firstLock = path.join(firstProfile, 'moss-team', 'constraint', 'constraint-state.lock');
  const secondLock = path.join(secondProfile, 'moss-team', 'constraint', 'constraint-state.lock');
  assert.equal(JSON.parse(fs.readFileSync(firstLock, 'utf8')).pid, process.pid);
  assert.equal(JSON.parse(fs.readFileSync(secondLock, 'utf8')).pid, process.pid);
  assert.equal(fs.existsSync(path.join(root, 'moss-team', 'constraint')), false);
  first.dispose();
  second.dispose();
  assert.equal(fs.existsSync(firstLock), false);
  assert.equal(fs.existsSync(secondLock), false);
});

test('explicit constraintStateDir still overrides the profile instance default', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-instance-state-override-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = path.join(root, 'profile');
  const stateDir = path.join(root, 'explicit-state');
  fs.mkdirSync(profileDir, { recursive: true });
  const state = await makeInstance({ profileDir, stateDir });
  try {
    assert.equal(fs.existsSync(path.join(stateDir, 'constraint-state.lock')), true);
    assert.equal(fs.existsSync(path.join(profileDir, 'moss-team', 'constraint')), false);
  } finally {
    state.dispose();
  }
});
