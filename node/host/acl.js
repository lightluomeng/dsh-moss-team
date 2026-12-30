import { spawnSync } from 'node:child_process';
import path from 'node:path';

const SYSTEM_SID = '*S-1-5-18';
const ADMINS_SID = '*S-1-5-32-544';
const system32 = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
let currentUserSid = null;

export function getCurrentUserSidSync() {
  if (currentUserSid) return currentUserSid;
  const result = spawnSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const match = /S-1-5-[\d-]+/.exec(String(result.stdout || ''));
  if (result.status !== 0 || !match) throw new Error('acl_current_user_sid_unavailable');
  currentUserSid = match[0];
  return currentUserSid;
}

export function minimalAclArguments(target, { directory = false, userRights = 'M' } = {}) {
  const inherit = directory ? '(OI)(CI)' : '';
  return [
    target,
    '/inheritance:r',
    '/grant:r',
    `${SYSTEM_SID}:${inherit}F`,
    `${ADMINS_SID}:${inherit}F`,
    `*${getCurrentUserSidSync()}:${inherit}${userRights}`,
  ];
}

export function applyMinimalAclSync(target, options = {}) {
  const result = spawnSync(path.join(system32, 'icacls.exe'), minimalAclArguments(target, options), { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error('acl_apply_failed:' + (result.status ?? 'unknown'));
  return { ok: true, directory: options.directory === true, userRights: options.userRights || (options.directory ? 'M' : 'F') };
}

export function readAclPrincipalsSync(target) {
  const escaped = target.replace(/'/g, "''");
  const script = `$acl=Get-Acl -LiteralPath '${escaped}'; $rules=@($acl.Access | ForEach-Object { [pscustomobject]@{ sid=$_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value; type=$_.AccessControlType.ToString(); inherited=$_.IsInherited } }); [pscustomobject]@{ protected=$acl.AreAccessRulesProtected; rules=$rules } | ConvertTo-Json -Compress -Depth 4`;
  const result = spawnSync(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true, env: { ...process.env, PSModulePath: path.join(system32, 'WindowsPowerShell', 'v1.0', 'Modules') } });
  if (result.status !== 0) throw new Error('acl_read_failed');
  try { return JSON.parse(result.stdout); } catch { throw new Error('acl_read_invalid'); }
}

export function verifyMinimalAclSync(target) {
  const acl = readAclPrincipalsSync(target);
  const allowed = new Set(['S-1-5-18', 'S-1-5-32-544', getCurrentUserSidSync()]);
  const rules = Array.isArray(acl.rules) ? acl.rules : acl.rules ? [acl.rules] : [];
  const ok = acl.protected === true && rules.length === allowed.size && rules.every(rule => rule.type === 'Allow' && rule.inherited === false && allowed.has(rule.sid));
  if (!ok) throw new Error('acl_minimal_verification_failed');
  return true;
}
