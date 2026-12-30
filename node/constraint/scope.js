import { PROTOCOL_VERSION, sha256Hex, protocolError } from './spec.js';

function component(value) {
  if (value === null || value === undefined) return 'n:';
  const text = String(value);
  return 's:' + Buffer.byteLength(text, 'utf8') + ':' + text;
}

export function canonicalScopeTuple(scope, includeTurn = false) {
  const parts = [scope.teamId, scope.roleScope, scope.rootSessionId, scope.parentSessionId ?? null, scope.sessionId, scope.agentId, scope.memberId ?? null];
  if (includeTurn) parts.push(scope.turnId, scope.turnRevision);
  return parts.map(component).join('|');
}

export function outerScopeKey(scope) {
  return 'sc:v' + PROTOCOL_VERSION + ':' + sha256Hex(canonicalScopeTuple(scope, false));
}

export function turnScopeKey(scope) {
  return 'sc:v' + PROTOCOL_VERSION + ':' + sha256Hex(canonicalScopeTuple(scope, true));
}

export function scopeKeys(scope) {
  return { outerKey: outerScopeKey(scope), turnKey: turnScopeKey(scope) };
}

export function systemScope(teamId) {
  return {
    teamId,
    roleScope: 'system',
    rootSessionId: 'system',
    parentSessionId: null,
    sessionId: 'system:timer:' + teamId,
    agentId: 'system',
    memberId: null,
    turnId: 0,
    turnRevision: 0,
  };
}

export function validateScopeAndIdentity(request) {
  const { scope, identity, authority, trigger } = request;
  if (identity.roleScope !== scope.roleScope || identity.sessionId !== scope.sessionId || identity.agentId !== scope.agentId || (identity.memberId ?? null) !== (scope.memberId ?? null)) {
    throw protocolError('INVALID_SCOPE_IDENTITY', 'identity does not match scope');
  }
  if (identity.leaderEpoch !== authority.leaderEpoch) {
    throw protocolError('INVALID_SCOPE_IDENTITY', 'identity.leaderEpoch does not match authority.leaderEpoch');
  }
  if (scope.roleScope === 'system') {
    if (scope.rootSessionId !== 'system' || scope.agentId !== 'system' || scope.memberId !== null || scope.turnId !== 0 || scope.turnRevision !== 0 || scope.parentSessionId !== null || !['timer', 'system'].includes(identity.kind) || !['system'].includes(identity.roleScope)) {
      throw protocolError('INVALID_SCOPE_IDENTITY', 'invalid system scope');
    }
    if (trigger === 'timer/tick' && scope.sessionId !== 'system:timer:' + scope.teamId) {
      throw protocolError('INVALID_SCOPE_IDENTITY', 'timer/tick requires stable system timer session');
    }
    if (trigger !== 'timer/tick') throw protocolError('INVALID_SCOPE_IDENTITY', 'system scope only allowed for team timer trigger');
  } else {
    if (scope.memberId === null || scope.memberId === undefined || scope.turnId < 1 || ['timer', 'system'].includes(identity.kind)) {
      throw protocolError('INVALID_SCOPE_IDENTITY', 'invalid non-system scope');
    }
  }
  return scope;
}
