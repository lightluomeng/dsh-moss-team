import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPromptBridge } from '../adapter/prompt-bridge.js';
import { DISCUSS_MESSAGE_SOURCE_KIND } from '../adapter/discuss-command.js';

const nodeDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

test('m370: plugin-injected messages use non-user source kinds so the chat renders them as context cards', async () => {
  assert.equal(DISCUSS_MESSAGE_SOURCE_KIND, 'moss-discuss');
  const discuss = fs.readFileSync(path.join(nodeDir, 'adapter', 'discuss-command.js'), 'utf8');
  assert.equal(discuss.includes("source: { kind: 'user' }"), false);
  assert.ok(discuss.includes('source: { kind: DISCUSS_MESSAGE_SOURCE_KIND }'));
  const reset = fs.readFileSync(path.join(nodeDir, 'adapter', 'session-reset-compat.js'), 'utf8');
  assert.ok(reset.includes("source: { kind: 'moss-session-reset' }"));

  const followups = [];
  const prompts = [];
  const controller = {
    async resolveAgent() { return { followup(message) { followups.push(message); }, session: { id: 'leader-session' } }; },
    async prompt(request) { prompts.push(request); return { accepted: true }; },
  };
  const bridge = createPromptBridge({
    get(name) { if (name === 'sessionController') return controller; return undefined; },
  });
  const result = await bridge.sendPendingDiscussionNotification({ leaderSessionId: 'leader-session', deliveryId: 'd1', action: 'discuss', kind: 'discussion' });
  assert.equal(result.accepted, true);
  assert.equal(result.sourceKind, 'moss-prompt');
  assert.equal(prompts.length, 0);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].source.kind, 'moss-prompt');
  assert.equal(followups[0].role, 'user');
});

test('m369: discussion submit success schedules the board to auto close', () => {
  const client = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  assert.ok(client.includes('if (typeof onClose === "function") setTimeout(() => { if (mountedRef.current) onClose(); }, 500);'));
  const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));
  assert.ok(manifest.patches.some((patch) => patch.id === 'm369-discussion-autoclose'));
});

test('m371: host app pins the Orleans silo name and package host executable name stays canonical', () => {
  const repo = path.resolve(nodeDir, '..');
  const hostApp = fs.readFileSync(path.join(repo, 'dotnet', 'src', 'Host', 'HostApp.cs'), 'utf8');
  assert.ok(hostApp.includes('siloBuilder.Configure<SiloOptions>(silo => silo.SiloName = "dsh-moss-team");'));
  const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'host', 'host-build.manifest.json'), 'utf8'));
  assert.equal(manifest.executablePath, 'DshMossTeam.Host.exe');
  assert.equal(fs.existsSync(path.join(nodeDir, 'host', 'win-x64', 'M132PumpHarness.exe')), false);
});
