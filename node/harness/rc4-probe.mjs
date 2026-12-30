import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { toHarnessError, FailClosedError } from '../adapter/errors.js';

const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
const pnpm = process.env.MOSS_DSH_PNPM_DIR || path.join(home, '.dsh', 'profiles', 'web', 'node_modules', '.pnpm');
const findPackage = (prefix, relative) => {
  const dirs = fs.readdirSync(pnpm).filter(n => n.startsWith(prefix));
  if (dirs.length === 0) throw new Error(`installed package not found: ${prefix}`);
  return path.join(pnpm, dirs[0], 'node_modules', ...relative);
};
const llmIndex = findPackage('@deepseek-ai+dsh-llm@', ['@deepseek-ai', 'dsh-llm', 'lib', 'index.js']);
const toolsRoot = path.dirname(findPackage('@deepseek-ai+dsh-tools@', ['@deepseek-ai', 'dsh-tools', 'package.json']));
const llm = await import(pathToFileURL(llmIndex).href);
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: Boolean(ok), detail }); if (!ok) throw new Error(`probe failed ${name}: ${detail}`); };
check('rc.4 dsh-llm exports real HarnessError', typeof llm.HarnessError === 'function', Object.keys(llm).slice(0, 20).join(','));
const real = toHarnessError(new FailClosedError('authority_unavailable', 'Orleans 授权服务不可用，操作未执行'), llm.HarnessError);
check('adapter error is real rc.4 HarnessError instance', real instanceof llm.HarnessError && llm.isHarnessError?.(real) !== false && real.code === 'MOSS_AUTHORITY_UNAVAILABLE', `${real.name}/${real.code}`);
let toolsKeys = [];
let rcVersion = null;
try {
  const toolsPkg = JSON.parse(fs.readFileSync(path.join(toolsRoot, 'package.json'), 'utf8'));
  toolsKeys = Object.keys(toolsPkg.exports || {});
  rcVersion = toolsPkg.version || null;
} catch { toolsKeys = []; }
const toolsContracts = fs.readFileSync(path.join(toolsRoot, 'src', 'contracts.ts'), 'utf8');
const eventsTs = fs.readFileSync(path.join(toolsRoot, 'src', 'events.ts'), 'utf8');
const pipelineTs = fs.readFileSync(path.join(toolsRoot, 'src', 'pipeline.ts'), 'utf8');
const decisionSlice = toolsContracts.slice(toolsContracts.indexOf('export type PreToolDecision'), toolsContracts.indexOf('export type PostToolDecision'));
check('rc.4 PreToolDecision has allow/deny/ask/cancel and no error', ["kind: 'allow'", "kind: 'deny'", "kind: 'ask'", "kind: 'cancel'"].every(k => decisionSlice.includes(k)) && !decisionSlice.includes("kind: 'error'"));
check('rc.4 pipeline catches pre-execute throw into toolErrorResult', /toolErrorResult\(error\)/.test(pipelineTs));
check('rc.4 async pre-execute gate must observe exec.signal', /Async gates must observe/.test(eventsTs));
let profileSummary = null;
const profileRoot = process.env.MOSS_DSH_HOME;
if (profileRoot) {
  profileSummary = { dshHome: profileRoot, isolated: !path.resolve(profileRoot).startsWith(path.resolve(home, '.dsh')) };
}
console.log(JSON.stringify({
  ok: true, rcVersion, llmIndex, toolsRoot, toolsExports: toolsKeys, profileSummary,
  checks,
  unverified: ['real browser composer blocks visual/IME/Enter effect', 'run_code/PTC/parallel/subagent scope count through real DSH agent runtime', 'real trusted send prompt UI echo and idempotency', 'full DSH Web profile boot with our plugin'],
}, null, 2));
