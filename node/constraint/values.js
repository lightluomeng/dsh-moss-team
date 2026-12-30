const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);
const safeProjectionVariables = ['projection.timer.revision', 'projection.member.membershipRevision', 'projection.context.contextRevision', 'projection.context.compactionGeneration', 'projection.coop.eventKind', 'projection.coop.turnId'];
const templateVariables = new Set([
  'rule.ruleId', 'rule.ruleVersion',
  'scope.teamId', 'scope.roleScope', 'scope.rootSessionId', 'scope.parentSessionId', 'scope.sessionId', 'scope.agentId', 'scope.memberId', 'scope.turnId', 'scope.turnRevision',
  'request.requestId', 'request.eventId',
  'action.actionId', 'action.type', 'action.version',
  ...safeProjectionVariables,
]);
const actionFieldRoots = new Set(['projection', 'scope', 'rule']);
const sensitiveFieldPattern = /(^|\.)(prompt|body|content|text|secret|token|password|authorization|cookie|args|result|message|summary|raw|preview)(\.|$)/i;
const safeActionProjectionFields = new Set([
  'projection.board.actionableCount', 'projection.board.inProgressCount', 'projection.board.revision', 'projection.board.unassignedInProgressCount',
  'projection.timer.exists', 'projection.timer.desired', 'projection.timer.revision',
  'projection.turn.taskToolCalled', 'projection.turn.discussionToolCalled', 'projection.turn.receivedMemberMessages', 'projection.turn.repliedToMember', 'projection.turn.boardChanged', 'projection.turn.toolCallCount', 'projection.turn.roleAtStart', 'projection.turn.turnId',
  'projection.discussion.available', 'projection.discussion.hasActiveRound', 'projection.discussion.total', 'projection.discussion.awaitingLeader', 'projection.discussion.roundRevision', 'projection.discussion.pending',
  'projection.coop.enabled', 'projection.coop.eventKind', 'projection.coop.actorRole', 'projection.coop.targetRole', 'projection.coop.turnId',
  'projection.context.contextRevision', 'projection.context.compactionGeneration', 'projection.context.oldestToolResultAgeTurns', 'projection.context.toolResultCount', 'projection.context.estimatedTokens', 'projection.context.totalTurns', 'projection.context.tokenBudget',
  'projection.member.readyToRest', 'projection.member.membershipRevision', 'projection.member.running', 'projection.member.hasInProgressTask',
  'projection.attachments.attachedCount', 'projection.attachments.unattachedPaths',
]);
const safeScopeFields = new Set(['scope.teamId', 'scope.roleScope', 'scope.rootSessionId', 'scope.parentSessionId', 'scope.sessionId', 'scope.agentId', 'scope.memberId', 'scope.turnId', 'scope.turnRevision']);

export class ResolutionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function pathSegments(path) {
  const segments = [];
  for (const raw of String(path).split('.')) {
    let name = raw;
    let rest = '';
    const bracket = raw.indexOf('[');
    if (bracket >= 0) {
      name = raw.slice(0, bracket);
      rest = raw.slice(bracket);
    }
    if (!name || forbiddenKeys.has(name)) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'invalid field path ' + path);
    segments.push(name);
    for (const match of rest.matchAll(/\[([0-9]+)\]/g)) segments.push(Number(match[1]));
  }
  return segments;
}

export function getField(roots, path) {
  let current = roots;
  for (const segment of pathSegments(path)) {
    if (current === null || current === undefined) return { present: false, value: undefined };
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment >= current.length) return { present: false, value: undefined };
      current = current[segment];
    } else {
      if (typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, segment)) return { present: false, value: undefined };
      current = current[segment];
    }
  }
  return { present: true, value: current };
}

export function resolveTemplate(template, roots) {
  if (typeof template !== 'string') throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'template must be string');
  const whole = template.match(/^\$\{([^}]+)\}$/);
  if (whole) {
    const name = whole[1].trim();
    if (!templateVariables.has(name)) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'template variable not allowed: ' + name);
    const found = getField(roots, name);
    if (!found.present) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'missing template variable ' + name);
    return found.value;
  }
  return template.replace(/\$\{([^}]+)\}/g, (_, raw) => {
    const name = raw.trim();
    if (!templateVariables.has(name)) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'template variable not allowed: ' + name);
    const found = getField(roots, name);
    if (!found.present) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'missing template variable ' + name);
    const value = found.value;
    return value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
  });
}

export function resolveKeyTemplate(template, roots) {
  if (typeof template !== 'string') throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'key template must be string');
  const resolved = template.replace(/\$\{([^}]+)\}/g, (_, raw) => {
    const name = raw.trim();
    if (!templateVariables.has(name)) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'key variable not allowed: ' + name);
    const found = getField(roots, name);
    if (!found.present) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'missing key variable ' + name);
    return String(found.value);
  });
  if (!resolved || resolved.length > 512) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'resolved key invalid or too long');
  return resolved;
}

function allowedActionField(path) {
  const root = path.split('.')[0];
  if (!actionFieldRoots.has(root)) return false;
  if (root === 'rule' && !path.startsWith('rule.params.')) return false;
  if (root === 'projection' && !safeActionProjectionFields.has(path)) return false;
  if (root === 'scope' && !safeScopeFields.has(path)) return false;
  if (root === 'rule' && !/^rule\.params\.[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(path)) return false;
  if (sensitiveFieldPattern.test(path)) return false;
  return true;
}

export function resolveParams(value, roots, options = {}) {
  if (typeof value === 'string') return resolveTemplate(value, roots);
  if (Array.isArray(value)) return value.map((item) => resolveParams(item, roots, options));
  if (value && typeof value === 'object') {
    if (Object.keys(value).length === 1 && typeof value.$field === 'string') {
      if (options.strictActionParams && !allowedActionField(value.$field)) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'action field not allowed: ' + value.$field);
      const found = getField(roots, value.$field);
      if (!found.present) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'missing $field ' + value.$field);
      return found.value;
    }
    if (Object.keys(value).length === 1 && value.$map && typeof value.$map === 'object') {
      if (options.strictActionParams && (!value.$map.table.startsWith('rule.params.') || sensitiveFieldPattern.test(value.$map.table))) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'action map table not allowed');
      const table = getField(roots, value.$map.table);
      if (!table.present || !table.value || typeof table.value !== 'object' || Array.isArray(table.value)) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'missing $map table ' + value.$map.table);
      const key = resolveParams(value.$map.key, roots, options);
      if (!Object.prototype.hasOwnProperty.call(table.value, String(key))) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'missing $map key ' + String(key));
      return table.value[String(key)];
    }
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (forbiddenKeys.has(key)) throw new ResolutionError('ACTION_RESOLUTION_ERROR', 'forbidden parameter key ' + key);
      result[key] = resolveParams(item, roots, options);
    }
    return result;
  }
  return value;
}
