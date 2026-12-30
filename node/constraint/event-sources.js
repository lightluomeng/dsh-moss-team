import { protocolError } from './spec.js';

export const EVENT_SOURCE_REGISTRY = Object.freeze({
  'tools/pre-execute': { kind: 'native', source: 'dsh.tools.pre-execute', adapter: 'host-plugin.onPreExecute', status: 'native-api-verified', custom: false },
  'tools/post-execute': { kind: 'native', source: 'dsh.tools.post-execute', adapter: 'host-plugin.onPostExecute', status: 'native-api-verified', custom: false },
  'turn/start': { kind: 'native', source: 'dsh.agent.turn-start', adapter: 'host-plugin.ctx.on(turn/start)', status: 'native-type-present-live-probe-pending', custom: false },
  'turn/end': { kind: 'native', source: 'dsh.agent.turn-end', adapter: 'host-plugin.ctx.on(turn/end)', status: 'native-type-present-live-probe-pending', custom: false },
  'agent/created': { kind: 'native', source: 'dsh.agent.created', adapter: 'host-plugin.ctx.on(agent/created)', status: 'native-type-present-live-probe-pending', custom: false },
  'context/prepare': { kind: 'custom', source: 'moss-adapter.context-build', adapter: 'bridge.contextPrepare', status: 'unavailable-until-real-source', custom: true, requiredFields: ['teamId', 'sessionId', 'roleScope', 'turnId', 'turnRevision', 'contextRevision', 'eventId', 'seq'] },
  'member/message': { kind: 'custom', source: 'moss-host.member-stream', adapter: 'bridge.memberMessage', status: 'unavailable-until-real-source', custom: true, requiredFields: ['teamId', 'sessionId', 'roleScope', 'agentId', 'memberId', 'eventId', 'seq'] },
  'timer/tick': { kind: 'custom', source: 'moss-host.timer-scheduler', adapter: 'bridge.timerTick', status: 'unavailable-until-real-source', custom: true, requiredFields: ['teamId', 'revision', 'eventId', 'seq'] },
});

const CUSTOM_KINDS = ['context/prepare', 'member/message', 'timer/tick'];

function integer(value, field) {
  if (!Number.isInteger(value) || value < 0) throw protocolError('EVENT_SCOPE_INVALID', field + ' must be a non-negative integer', { field });
}

function nonEmpty(value, field) {
  if (typeof value !== 'string' || !value || value.length > 160) throw protocolError('EVENT_SCOPE_INVALID', field + ' is required', { field });
}

export function createConstraintEventBridge({ constraintHost, authenticate, enabledKinds = [], teamIds = [], now = () => Date.now(), onWarning = undefined } = {}) {
  if (!constraintHost || typeof constraintHost.observe !== 'function' || typeof constraintHost.timerTick !== 'function') throw protocolError('EVENT_BRIDGE_INVALID', 'constraintHost is required');
  if (typeof authenticate !== 'function') throw protocolError('EVENT_BRIDGE_INVALID', 'authenticate callback is required');
  const enabled = new Set(enabledKinds.filter((kind) => CUSTOM_KINDS.includes(kind)));
  const allowedTeams = new Set(teamIds);
  const streams = new Map();

  async function emit(kind, envelope = {}) {
    const registry = EVENT_SOURCE_REGISTRY[kind];
    if (!registry || !registry.custom) throw protocolError('EVENT_KIND_INVALID', 'unknown custom trigger: ' + String(kind));
    if (!enabled.has(kind)) throw protocolError('EVENT_BRIDGE_DISABLED', 'custom trigger bridge is not enabled: ' + kind);
    if (!envelope || typeof envelope !== 'object' || envelope.kind !== undefined && envelope.kind !== kind) throw protocolError('EVENT_KIND_MISMATCH', 'event kind mismatch');
    if (envelope.source !== registry.source) throw protocolError('EVENT_SOURCE_INVALID', 'unexpected source for ' + kind);
    if (!authenticate(envelope) || envelope.auth?.verified !== true) throw protocolError('EVENT_UNAUTHENTICATED', 'event source authentication failed');
    nonEmpty(envelope.teamId, 'teamId');
    if (allowedTeams.size > 0 && !allowedTeams.has(envelope.teamId)) throw protocolError('EVENT_TEAM_FORBIDDEN', 'event team is not enabled');
    nonEmpty(envelope.eventId, 'eventId');
    integer(envelope.seq, 'seq');
    if (kind === 'timer/tick') {
      integer(envelope.revision, 'revision');
    } else {
      nonEmpty(envelope.sessionId, 'sessionId');
      nonEmpty(envelope.roleScope, 'roleScope');
      if (kind === 'context/prepare') {
        integer(envelope.turnId, 'turnId');
        integer(envelope.turnRevision, 'turnRevision');
        integer(envelope.contextRevision, 'contextRevision');
      }
      if (kind === 'member/message') {
        nonEmpty(envelope.agentId, 'agentId');
        nonEmpty(envelope.memberId, 'memberId');
      }
    }
    const streamKey = kind + '|' + envelope.source + '|' + envelope.teamId + '|' + String(envelope.sessionId ?? 'system');
    const seen = streams.get(streamKey) ?? { seq: -1, ids: new Set() };
    if (seen.ids.has(envelope.eventId)) return { accepted: false, duplicate: true, source: registry.source, kind };
    if (envelope.seq <= seen.seq) throw protocolError('EVENT_OUT_OF_ORDER', 'event sequence is not increasing', { expectedGreaterThan: seen.seq, actual: envelope.seq });
    if (seen.ids.size > 2048) seen.ids.delete(seen.ids.values().next().value);
    seen.seq = envelope.seq;
    seen.ids.add(envelope.eventId);
    streams.set(streamKey, seen);
    const basePayload = { ...(envelope.payload && typeof envelope.payload === 'object' ? envelope.payload : {}), eventSource: registry.source, eventId: envelope.eventId, seq: envelope.seq, teamId: envelope.teamId, emittedAtMs: envelope.emittedAtMs ?? now() };
    try {
      if (kind === 'timer/tick') {
        const result = await constraintHost.timerTick({ teamId: envelope.teamId, payload: { ...basePayload, revision: envelope.revision }, projection: envelope.projection, signal: envelope.signal });
        return { accepted: true, kind, source: registry.source, result };
      }
      const binding = { managed: true, teamId: envelope.teamId, role: envelope.roleScope, roleScope: envelope.roleScope, sessionId: envelope.sessionId, agentId: envelope.agentId ?? envelope.sessionId, memberId: envelope.memberId ?? envelope.sessionId, rootSessionId: envelope.rootSessionId ?? envelope.sessionId, parentSessionId: envelope.parentSessionId ?? null };
      const result = await constraintHost.observe({ trigger: kind, sessionId: envelope.sessionId, binding, payload: basePayload, projection: envelope.projection, signal: envelope.signal });
      return { accepted: true, kind, source: registry.source, result };
    } catch (error) {
      if (typeof onWarning === 'function') onWarning(error?.code || 'event_dispatch_failed', String(error?.message ?? error).slice(0, 160));
      throw error;
    }
  }

  return {
    enabledKinds: [...enabled],
    registry: EVENT_SOURCE_REGISTRY,
    contextPrepare: (envelope) => emit('context/prepare', envelope),
    memberMessage: (envelope) => emit('member/message', envelope),
    timerTick: (envelope) => emit('timer/tick', envelope),
  };
}
