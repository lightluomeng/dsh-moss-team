import { outerScopeKey } from './scope.js';

export class PortError extends Error {
  constructor(code, message, { retryable = false, status = 'failed' } = {}) {
    super(message);
    this.name = 'PortError';
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}

export function createFakeStore() {
  return {
    timers: {},
    archiveCounts: {},
    memberFlags: {},
    reminders: [],
    notifications: [],
    prunes: [],
    compactions: [],
    attachmentSuggestions: [],
    restrictions: [],
  };
}

export class FakePortHost {
  constructor({ faults = {}, store = createFakeStore(), now = () => 0 } = {}) {
    this.faults = Object.fromEntries(Object.entries(faults).map(([key, value]) => [key, [...value]]));
    this.store = store;
    this.now = now;
    this.portLog = [];
    this.seq = 0;
  }

  injectFaults(portType, queue) {
    this.faults[portType] = [...(this.faults[portType] || []), ...queue];
  }

  popFault(type, version) {
    for (const key of [type + '@' + version, type]) {
      const queue = this.faults[key];
      if (queue && queue.length) return queue.shift();
    }
    return null;
  }

  timeoutNow() {
    return this.now();
  }

  remember(entry) {
    const record = { seq: ++this.seq, ...entry };
    this.portLog.push(record);
    return record;
  }

  activeRestrictions(scope) {
    const revision = Number.isInteger(scope?.turnRevision) ? scope.turnRevision : 0;
    const turnId = Number.isInteger(scope?.turnId) ? scope.turnId : null;
    const scopeKey = scope?.teamId && scope?.roleScope && scope?.sessionId ? outerScopeKey(scope) : null;
    const kept = [];
    const active = [];
    for (const item of this.store.restrictions) {
      if (scopeKey !== null && item.scopeKey !== scopeKey) {
        kept.push(item);
        continue;
      }
      if (scopeKey !== null && turnId !== null && Number.isInteger(item.turnId) && item.turnId !== turnId) continue;
      if ((item.expiresAtTurnRevision ?? 0) < revision) continue;
      kept.push(item);
      active.push(structuredClone(item));
    }
    this.store.restrictions = kept;
    return active;
  }

  async execute(type, version, params, context) {
    const fault = this.popFault(type, version);
    if (fault === 'fail') throw new PortError('HOST_UNAVAILABLE', 'injected port failure', { retryable: true });
    if (fault === 'timeout') throw new PortError('HOST_TIMEOUT', 'injected port timeout', { retryable: true, status: 'timeout' });
    if (fault === 'unsupported') return { status: 'unsupported' };
    if (fault === 'noop') {
      this.remember({ type, version, params, idempotencyKey: context.idempotencyKey, atMs: context.nowMs, status: 'noop', replayed: false, receiptId: context.receiptId });
      return { status: 'noop', result: {} };
    }
    const atMs = context.nowMs;
    const idempotencyKey = context.idempotencyKey;
    const receiptId = context.receiptId;
    const teamId = context.request.scope.teamId;
    let status = 'applied';
    let result = {};
    if (type === 'moss.prompt.inject') {
      this.store.reminders.push({ teamId, target: params.target, messageTemplateId: params.messageTemplateId, templateRevision: params.templateRevision ?? null, reasonCode: params.reasonCode, params: params.params ?? {}, evidence: params.evidence ?? {}, atMs });
      result = { delivered: true };
    } else if (type === 'moss.notify.send') {
      this.store.notifications.push({ teamId, target: params.target, templateId: params.templateId, templateRevision: params.templateRevision ?? null, reasonCode: params.reasonCode, params: params.params ?? {}, atMs });
      result = { delivered: true };
    } else if (type === 'moss.timer.sync') {
      const current = this.store.timers[teamId] ?? { exists: false, desired: 'none', revision: 0 };
      if (params.desired === 'keep') {
        status = 'noop';
        result = { desired: current.desired };
      } else if (params.desired === 'none' && !current.exists) {
        status = 'noop';
        result = { desired: 'none', revision: current.revision };
      } else if (params.desired === 'active' && current.exists) {
        status = 'noop';
        result = { desired: 'active', revision: current.revision };
      } else {
        this.store.timers[teamId] = { exists: params.desired === 'active', desired: params.desired, revision: current.revision + 1 };
        result = { desired: params.desired, revision: current.revision + 1 };
      }
    } else if (type === 'moss.context.archive') {
      const memberKey = [teamId, params.target.roleScope, params.target.sessionId, params.target.agentId, params.target.memberId ?? null].join('|');
      this.store.archiveCounts[memberKey] = (this.store.archiveCounts[memberKey] ?? 0) + 1;
      result = { archived: true, archiveCount: this.store.archiveCounts[memberKey] };
    } else if (type === 'moss.context.pruneToolResults') {
      if (params.roleScope !== context.request.scope.roleScope) throw new PortError('PORT_SCOPE_MISMATCH', 'prune target must match request scope', { retryable: false });
      this.store.prunes.push({ teamId, roleScope: params.roleScope, sessionId: context.request.scope.sessionId, agentId: context.request.scope.agentId, memberId: context.request.scope.memberId, keepTurns: params.keepTurns, maxResults: params.maxResults ?? null, contextRevision: params.contextRevision, candidateCount: params.candidateCount ?? null, oldestToolResultAgeTurns: params.oldestToolResultAgeTurns ?? null, reasonCode: params.reasonCode, atMs });
      const candidates = params.candidateCount ?? 0;
      status = candidates === 0 ? 'noop' : 'applied';
      result = { prunedCount: candidates === 0 ? 0 : Math.min(candidates, params.maxResults ?? candidates) };
    } else if (type === 'moss.context.compact') {
      if (params.roleScope !== context.request.scope.roleScope) throw new PortError('PORT_SCOPE_MISMATCH', 'compact target must match request scope', { retryable: false });
      this.store.compactions.push({ teamId, roleScope: params.roleScope, sessionId: context.request.scope.sessionId, agentId: context.request.scope.agentId, memberId: context.request.scope.memberId, keepTurns: params.keepTurns, contextRevision: params.contextRevision, reasonCode: params.reasonCode, atMs });
      result = { compacted: true };
    } else if (type === 'moss.member.readyToRest') {
      const key = [teamId, params.target.memberId, params.target.sessionId, params.target.agentId].join('|');
      if (this.store.memberFlags[key] === params.ready) {
        status = 'noop';
      } else {
        this.store.memberFlags[key] = params.ready;
      }
      result = { ready: params.ready };
    } else if (type === 'moss.attach.suggestPaths') {
      for (const candidate of params.paths) {
        if (candidate.includes('\0') || /^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith('\\\\') || candidate.replace(/\\/g, '/').split('/').some((segment) => segment === '..' || segment === '.moss-team')) {
          throw new PortError('PORT_BOUNDARY_REJECTED', 'attach suggestion path outside workspace boundary', { retryable: false });
        }
      }
      this.store.attachmentSuggestions.push({ teamId, taskId: params.taskId ?? null, paths: [...params.paths], evidence: params.evidence, atMs });
      result = { suggested: params.paths.length };
    } else if (type === 'moss.tool.restrict') {
      const scopeKey = outerScopeKey(context.request.scope);
      const currentRevision = context.request.scope.turnRevision;
      const currentTurnId = context.request.scope.turnId;
      const expiresAtTurnRevision = Number.isInteger(params.expiresAtTurnRevision) && params.expiresAtTurnRevision >= currentRevision ? params.expiresAtTurnRevision : currentRevision;
      this.store.restrictions = this.store.restrictions.filter((item) => {
        if (item.scopeKey !== scopeKey) return true;
        if (Number.isInteger(item.turnId) && item.turnId !== currentTurnId) return false;
        return item.expiresAtTurnRevision >= currentRevision;
      });
      const existing = this.store.restrictions.find((item) => item.scopeKey === scopeKey && item.turnId === currentTurnId);
      if (existing) {
        existing.denyTools = [...new Set([...existing.denyTools, ...params.denyTools])];
        existing.expiresAtTurnRevision = Math.max(existing.expiresAtTurnRevision, expiresAtTurnRevision);
      } else {
        this.store.restrictions.push({ scopeKey, turnId: currentTurnId, denyTools: [...params.denyTools], reasonCode: params.reasonCode, atMs, expiresAtTurnRevision });
      }
      result = { denied: [...params.denyTools] };
    } else {
      throw new PortError('PORT_UNSUPPORTED_ACTION', 'unsupported port ' + type + '@' + version);
    }
    this.remember({ type, version, params, idempotencyKey, atMs, status, replayed: false, receiptId, result });
    return { status, result };
  }
}
