import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MossHttpClient } from '../adapter/http-client.js';
import { attachHost } from '../adapter/host-plugin.js';
import { LeaderHealthGate } from '../client-gate-plugin.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const exe = path.join(repo, 'dotnet', 'src', 'Hooks.Harness', 'bin', 'Debug', 'net10.0', 'win-x64', 'DshMossTeam.Hooks.Harness.exe');
if (!fs.existsSync(exe)) throw new Error(`harness executable missing: ${exe} (build Hooks.Harness first)`);
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const port = await freePort();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-s1b-real-host-'));
const adapterToken = `adapter-${crypto.randomBytes(12).toString('hex')}`;
const adminToken = `admin-${crypto.randomBytes(12).toString('hex')}`;
const panelToken = `panel-${crypto.randomBytes(12).toString('hex')}`;
const child = spawn(exe, ['--root', root, '--port', String(port), '--team', 'team-a', '--leader', 'sess-leader', '--adapter-token', adapterToken, '--admin-token', adminToken, '--panel-token', panelToken], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let stdout = '';
let stderr = '';
child.stdout.on('data', d => { stdout += d.toString(); });
child.stderr.on('data', d => { stderr += d.toString(); });
const ready = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`harness start timeout stdout=${stdout} stderr=${stderr}`)), 20000);
  const poll = setInterval(() => {
    const match = /MOSS_HARNESS_READY (\S+)/.exec(stdout);
    if (match) { clearInterval(poll); clearTimeout(timer); resolve(match[1]); }
    if (child.exitCode !== null) { clearInterval(poll); clearTimeout(timer); reject(new Error(`harness exited ${child.exitCode}: ${stderr}`)); }
  }, 50);
});
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: Boolean(ok), detail }); if (!ok) throw new Error(`CHECK FAILED ${name}: ${detail}`); };
const baseUrl = ready;
const client = new MossHttpClient({ baseUrl, adapterToken });
const events = new Map();
const ctx = {
  on(event, listener) { events.set(event, listener); return () => {}; },
  tools: { register() { return () => {}; } },
};
try {
  const bindingBySession = {
    'sess-leader': { managed: true, teamId: 'team-a', role: 'leader' },
    'sess-member': { managed: true, teamId: 'team-a', role: 'member', memberId: 'member-1' },
  };
  const state = await attachHost(ctx, {
    baseUrl, adapterToken, client, HarnessErrorCtor: class HarnessError extends Error { constructor(message, code, opts) { super(message, opts); this.name = 'HarnessError'; this.code = code; } },
    autoBootstrap: true, adapterInstanceId: 'real-host-smoke',
    bindings: [
      { sessionId: 'sess-leader', teamId: 'team-a', role: 'leader' },
      { sessionId: 'sess-member', teamId: 'team-a', role: 'member', memberId: 'member-1' },
    ],
    resolveBinding: async (sessionId) => bindingBySession[sessionId],
    spoolPath: path.join(root, 'spool.jsonl'), budgetMs: 800,
  });
  check('tool definitions fixed 33', state.toolDefinitions.length === 33, String(state.toolDefinitions.length));
  let nextCount = 0;
  const allow = await events.get('tools/pre-execute')({ callId: 'call-real-1', name: 'dmt_summary', arguments: {}, agent: { session: { id: 'sess-leader' } } }, async () => { nextCount += 1; return { kind: 'allow' }; });
  check('leader dmt_summary continue -> next', allow.kind === 'allow' && nextCount === 1, JSON.stringify(allow));
  const deny = await events.get('tools/pre-execute')({ callId: 'call-real-2', name: 'dmt_archive', arguments: {}, agent: { session: { id: 'sess-member' } } }, async () => { nextCount += 1; return { kind: 'allow' }; });
  check('member dmt_archive policy deny -> next not called', deny.kind === 'deny' && deny.info.code === 'ROLE_FORBIDDEN' && nextCount === 1, JSON.stringify(deny));
  const tool = await state.toolExecutor('dmt_summary', {}, { agent: { session: { id: 'sess-leader' } } });
  check('fixed tool HTTP through real host returns smoke result', tool.ok === true && tool.result.data.smoke === true && tool.result.data.role === 'leader', JSON.stringify(tool));
  const directDenied = await client.callTool({ sessionId: 'sess-member', teamId: 'team-a', toolName: 'dmt_archive', arguments: {}, sessionToken: state.sessionTokens.get('sess-member') }).then(() => false, e => e.status === 403 && e.body?.error?.code === 'ROLE_FORBIDDEN');
  check('tool HTTP policy deny 403 ROLE_FORBIDDEN', directDenied);

  const blocksState = new Map();
  const blocks = { set(id, value) { if (value === undefined) blocksState.delete(id); else blocksState.set(id, value); } };
  const gate = new LeaderHealthGate({
    sessionId: 'sess-leader', healthUrl: `${baseUrl}/health/ready`, blocks,
    verifyAuthority: async () => {
      const r = await fetch(`${baseUrl}/v1/session/sess-leader/authority`, { headers: { authorization: `Bearer ${panelToken}` } });
      const b = await r.json();
      return { ok: r.status === 200 && b.authorizable === true && b.initialized === true && b.authoritySeq > 0 && b.leaderEpoch > 0 && b.leaderSessionId === 'sess-leader', code: b.code };
    },
    stableSuccesses: 2, intervalMs: 50, failureIntervalMs: 50, maxBackoffMs: 200,
  });
  await gate.checkNow();
  await gate.checkNow();
  check('health gate ready+authority stable unblocked', gate.blocked === false && gate.lastCode === 'ready', JSON.stringify(gate.snapshot()));
  gate.stop();

  child.kill();
  await new Promise(resolve => { if (child.exitCode !== null) resolve(); else { child.once('exit', resolve); setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000); } });
  let downError = null;
  let downNext = 0;
  try {
    await events.get('tools/pre-execute')({ callId: 'call-real-3', name: 'dmt_summary', arguments: {}, agent: { session: { id: 'sess-leader' } } }, async () => { downNext += 1; return { kind: 'allow' }; });
  } catch (error) { downError = error; }
  check('real host down -> HarnessError fail-closed, next not called', downError?.name === 'HarnessError' && downError?.code === 'MOSS_AUTHORITY_UNAVAILABLE' && downNext === 0 && deny.kind !== downError.code, String(downError?.message || downError));
  console.log(JSON.stringify({ ok: true, baseUrl, checks, stderrTail: stderr.slice(-400) }, null, 2));
} finally {
  try { if (child.exitCode === null) child.kill(); } catch { /* cleanup */ }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* cleanup */ }
}
