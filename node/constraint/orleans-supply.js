import { compileRuleSet } from './rule-set.js';
import { protocolError, canonicalRuleSetHash } from './spec.js';

const integerRevision = (value) => Number.isInteger(value) && value >= 0;
const revisionText = (value) => {
  if (typeof value === 'string' && value.length > 0 && value.length <= 128) return value;
  if (integerRevision(value)) return String(value);
  return null;
};

function normalizeAuthority(raw, sessionId, teamId) {
  if (!raw || typeof raw !== 'object') throw protocolError('ORLEANS_SUPPLY_INVALID', 'authority response unavailable');
  if (raw.sessionId !== sessionId || raw.teamId !== teamId) throw protocolError('ORLEANS_BINDING_MISMATCH', 'authority response does not match session binding');
  if (raw.initialized !== true || raw.authorizable !== true) throw protocolError('ORLEANS_AUTHORITY_STALE', 'team authority is not authorizable', { code: raw.code ?? null, flags: Array.isArray(raw.flags) ? raw.flags.slice(0, 8) : [] });
  const authoritySeq = raw.authoritySeq;
  const leaderEpoch = raw.leaderEpoch;
  if (!Number.isInteger(authoritySeq) || authoritySeq <= 0 || !Number.isInteger(leaderEpoch) || leaderEpoch < 0) throw protocolError('ORLEANS_AUTHORITY_STALE', 'authority sequence or leader epoch invalid');
  if (!['normal', 'commander', 'hero'].includes(raw.leaderMode) || raw.leaderModeValid === false) throw protocolError('ORLEANS_AUTHORITY_STALE', 'leader mode invalid');
  const ruleSetRevision = revisionText(raw.ruleSetRevision);
  const configRevision = raw.configRevision;
  const policyRevision = revisionText(raw.policyRevision ?? raw.toolPolicyRevision);
  const ruleSetSourceHash = typeof raw.ruleSetSourceHash === 'string' && /^sha256:[0-9a-f]{64}$/.test(raw.ruleSetSourceHash) ? raw.ruleSetSourceHash : null;
  const missing = [];
  if (!ruleSetRevision) missing.push('ruleSetRevision');
  if (!configRevision && configRevision !== 0) missing.push('configRevision');
  if (!policyRevision) missing.push('policyRevision');
  if (!ruleSetSourceHash) missing.push('ruleSetSourceHash');
  if (missing.length) throw protocolError('ORLEANS_SUPPLY_INCOMPLETE', 'Host authority response lacks constraint supply fields', { missing });
  if (!Number.isInteger(configRevision) || configRevision < 0) throw protocolError('ORLEANS_SUPPLY_INVALID', 'configRevision invalid');
  return { valid: true, authoritySeq, leaderEpoch, leaderMode: raw.leaderMode, ruleSetRevision, ruleSetSourceHash, policyRevision, configRevision };
}

function normalizeCapabilities(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.ports)) throw protocolError('ORLEANS_SUPPLY_INCOMPLETE', 'Host constraint capability manifest unavailable', { missing: ['capabilities.ports'] });
  const ports = [];
  const seen = new Set();
  for (const item of raw.ports) {
    if (!item || typeof item.type !== 'string' || !/^moss\.[a-z][a-zA-Z0-9.]{2,96}$/.test(item.type) || !Number.isInteger(item.version) || item.version < 1) throw protocolError('ORLEANS_SUPPLY_INVALID', 'invalid constraint capability entry');
    const key = item.type + '@' + item.version;
    if (seen.has(key)) continue;
    seen.add(key);
    ports.push({ type: item.type, version: item.version });
  }
  return { engineProtocolVersion: '1.0', supports: ports };
}

const promptTemplateIdPattern = /^[a-z][a-z0-9.-]{2,63}$/;
const promptControlChars = /[\u0000-\u001f\u007f-\u009f]/;

function normalizePromptOverrides(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw protocolError('ORLEANS_PROMPT_OVERRIDES_INVALID', 'Host supplied promptOverrides must be a plain object');
  const result = {};
  for (const key of Object.keys(raw).sort()) {
    if (!promptTemplateIdPattern.test(key)) continue;
    const value = raw[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || promptControlChars.test(trimmed) || Array.from(trimmed).length > 500) continue;
    result[key] = trimmed;
  }
  return result;
}

export function createOrleansConstraintSupply({ client, sessionId, teamId, authorityStatus = undefined, info = undefined, compile = compileRuleSet }) {
  if (!client || typeof client !== 'object' || typeof sessionId !== 'string' || !sessionId || typeof teamId !== 'string' || !teamId) throw protocolError('ORLEANS_SUPPLY_INVALID', 'client, sessionId and teamId are required');
  let cachedRuleSet = null;
  let cachedAuthority = null;
  async function fetchAuthority(signal = undefined) {
    let raw;
    try {
      raw = authorityStatus
        ? await authorityStatus(sessionId)
        : (typeof client.constraintSupply === 'function'
          ? await client.constraintSupply(sessionId, signal ? { signal } : undefined)
          : (typeof client.authorityStatus === 'function' ? await client.authorityStatus(sessionId) : null));
      if (!raw) throw new Error('authorityStatus unavailable');
    } catch (error) {
      throw protocolError('ORLEANS_SUPPLY_UNAVAILABLE', 'Host authority supply unavailable: ' + String(error?.message ?? error).slice(0, 180));
    }
    const authority = normalizeAuthority(raw, sessionId, teamId);
    const capabilities = normalizeCapabilities(raw.constraintCapabilities ?? raw.constraint ?? raw.capabilities);
    const document = raw.ruleSetDocument ?? raw.ruleSet;
    if (!document || typeof document !== 'object' || document.schemaVersion !== '1.0') throw protocolError('ORLEANS_SUPPLY_INCOMPLETE', 'Host authority response lacks v1 constraint ruleSetDocument', { missing: ['ruleSetDocument'] });
    if (document.ruleSetRevision !== authority.ruleSetRevision) throw protocolError('ORLEANS_RULE_SET_REVISION_MISMATCH', 'ruleSet document revision differs from authority snapshot', { expected: authority.ruleSetRevision, actual: document.ruleSetRevision ?? null });
    let canonicalHash;
    try { canonicalHash = canonicalRuleSetHash(document); } catch (error) { throw protocolError('ORLEANS_RULE_SET_INVALID', 'Host supplied rule set failed canonical validation: ' + String(error?.message ?? error).slice(0, 180)); }
    if (document.sourceHash !== canonicalHash) throw protocolError('ORLEANS_RULE_SET_HASH_MISMATCH', 'Host supplied rule set sourceHash is not canonical', { expected: canonicalHash, actual: document.sourceHash ?? null });
    const ruleConfig = raw.ruleConfig && typeof raw.ruleConfig === 'object' ? raw.ruleConfig : null;
    if (ruleConfig) {
      if (ruleConfig.ruleSetRevision !== document.ruleSetRevision) throw protocolError('ORLEANS_CONFIG_RULE_SET_REVISION_MISMATCH', 'Host supplied rule config revision differs from rule set', { expected: document.ruleSetRevision, actual: ruleConfig.ruleSetRevision ?? null });
      if (ruleConfig.configRevision !== authority.configRevision) throw protocolError('ORLEANS_CONFIG_REVISION_MISMATCH', 'Host supplied rule config revision differs from authority snapshot', { expected: authority.configRevision, actual: ruleConfig.configRevision ?? null });
    }
    const configRevisionOf = ruleConfig ? ruleConfig.configRevision : null;
    let compiled;
    if (cachedRuleSet && cachedRuleSet.document.ruleSetRevision === document.ruleSetRevision && cachedRuleSet.compiled.sourceHash === authority.ruleSetSourceHash && canonicalHash === authority.ruleSetSourceHash && (cachedRuleSet.compiled.configRevision ?? null) === configRevisionOf) compiled = cachedRuleSet.compiled;
    else {
      try {
        compiled = compile(document, ruleConfig ? { config: ruleConfig } : undefined);
      } catch (error) {
        const code = ruleConfig ? 'ORLEANS_RULE_CONFIG_INVALID' : 'ORLEANS_RULE_SET_INVALID';
        throw protocolError(code, 'Host supplied rule set failed validation: ' + String(error?.message ?? error).slice(0, 180));
      }
    }
    if (compiled.sourceHash !== authority.ruleSetSourceHash) throw protocolError('ORLEANS_RULE_SET_HASH_MISMATCH', 'Host supplied rule set hash differs from authority snapshot', { expected: authority.ruleSetSourceHash, actual: compiled.sourceHash });
    if (compiled.configRevision !== null && compiled.configRevision !== undefined && compiled.configRevision !== authority.configRevision) throw protocolError('ORLEANS_CONFIG_REVISION_MISMATCH', 'compiled rule set config revision differs from authority snapshot', { expected: authority.configRevision, actual: compiled.configRevision });
    if (cachedAuthority && authority.authoritySeq < cachedAuthority.authoritySeq) throw protocolError('ORLEANS_AUTHORITY_ROLLBACK', 'authority sequence regressed', { previous: cachedAuthority.authoritySeq, current: authority.authoritySeq });
    if (cachedAuthority && authority.authoritySeq === cachedAuthority.authoritySeq && (authority.ruleSetRevision !== cachedAuthority.ruleSetRevision || authority.ruleSetSourceHash !== cachedAuthority.ruleSetSourceHash)) throw protocolError('ORLEANS_RULE_SET_CHANGED', 'rule set changed without authority sequence advance');
    if (cachedAuthority && authority.authoritySeq === cachedAuthority.authoritySeq && (authority.leaderEpoch !== cachedAuthority.leaderEpoch || authority.policyRevision !== cachedAuthority.policyRevision || authority.configRevision !== cachedAuthority.configRevision)) throw protocolError('ORLEANS_AUTHORITY_STALE', 'authority changed without sequence advance');
    if (cachedRuleSet && cachedRuleSet.document.ruleSetRevision === document.ruleSetRevision && cachedRuleSet.compiled.sourceHash !== compiled.sourceHash) throw protocolError('ORLEANS_RULE_SET_HASH_MISMATCH', 'ruleSet content changed under same revision');
    const promptOverrides = normalizePromptOverrides(raw.promptOverrides);
    cachedAuthority = authority;
    cachedRuleSet = { document, compiled, sourceRaw: raw };
    return { valid: true, authority, capabilities, ruleSetDocument: document, ruleSet: compiled, promptOverrides, hostInfo: info ?? null };
  }
  return {
    async fetch(options = {}) {
      const liveInfo = info ?? (typeof client.info === 'function' ? await client.info({ signal: options.signal }).catch(() => null) : null);
      const supply = await fetchAuthority(options.signal);
      return { ...supply, hostInfo: liveInfo };
    },
    async authoritySnapshot() {
      const supply = await fetchAuthority();
      return supply.authority;
    },
    async capabilityManifest() {
      const supply = await fetchAuthority();
      return supply.capabilities;
    },
    peek() {
      return cachedRuleSet && cachedAuthority ? { authority: { ...cachedAuthority }, ruleSet: cachedRuleSet.compiled, ruleSetDocument: structuredClone(cachedRuleSet.document) } : null;
    },
    invalidate() {
      cachedRuleSet = null;
      cachedAuthority = null;
    },
  };
}
