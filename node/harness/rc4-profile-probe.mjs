import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
const launcher = path.join(home, '.dsh', 'profiles', 'web', 'node_modules', '.bin', process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-dsh-profile-probe-'));
const env = { ...process.env, DSH_HOME: tempHome };
const result = await new Promise((resolve) => {
  const child = spawn(launcher, ['--profile', 's1bprobe', '--from-default-profile', 'web', '--dump-config'], {
    env, cwd: tempHome, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: process.platform === 'win32',
  });
  let stdout = '';
  let stderr = '';
  const timer = setTimeout(() => { try { child.kill(); } catch { /* cleanup */ } }, 30000);
  child.stdout.on('data', d => { stdout += d.toString(); });
  child.stderr.on('data', d => { stderr += d.toString(); });
  child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
});
const profileDir = path.join(tempHome, 'profiles', 's1bprobe');
const profileFiles = fs.existsSync(profileDir) ? fs.readdirSync(profileDir, { recursive: true }).filter(x => fs.statSync(path.join(profileDir, x)).isFile()) : [];
const checks = [
  { name: 'isolated temp DSH_HOME outside real user profile', ok: !path.resolve(tempHome).startsWith(path.resolve(home, '.dsh')), detail: tempHome },
  { name: 'rc.4 created profile from shipped default and dumped config without booting server', ok: result.code === 0 && result.stdout.includes('@deepseek-ai/dsh-base') && profileFiles.length > 0, detail: `exit=${result.code} profileFiles=${profileFiles.length} dumpLines=${result.stdout.split(/\r?\n/).length}` },
];
const ok = checks.every(c => c.ok);
console.log(JSON.stringify({
  ok, checks,
  verifiedScope: ['isolated DSH_HOME profile composition/default template/dump-config CLI'],
  unverified: ['full dsh web boot in isolated profile with S1b plugins installed', 'browser composer inert visual/keyboard/paste/IME/multiview/reload', 'real PTC/parallel/subagent pre-execute coverage', 'real sessionController.prompt delivery and UI echo'],
  stdoutHead: result.stdout.split(/\r?\n/).slice(0, 3), stderrTail: result.stderr.slice(-300),
}, null, 2));
fs.rmSync(tempHome, { recursive: true, force: true });
if (!ok) process.exitCode = 1;
