import { compileRuleSet, sealRuleSet } from '../../constraint/rule-set.js';
import { createConstraintEngine } from '../../constraint/engine.js';
import { PORTS, token } from '../../constraint/spec.js';
import { systemScope } from '../../constraint/scope.js';

export const ALL_CAPABILITIES = PORTS_LIST();
function PORTS_LIST() {
  return [...PORTS.values()].map((port) => ({ type: port.type, version: port.version }));
}

export function makeRules(extraRules = []) {
  const rules = [
    {
      ruleId: 'moss.state.timer.no-work-stop',
      ruleVersion: '1.0.0',
      title: 'Stop team timer when no work exists',
      trigger: 'timer/tick',
      scope: { roles: ['system'] },
      priority: 100,
      when: {
        all: [
          { compare: { field: 'projection.timer.exists', op: 'eq', value: true } },
          { compare: { field: 'projection.board.actionableCount', op: 'eq', value: 0 } },
          { compare: { field: 'projection.board.inProgressCount', op: 'eq', value: 0 } },
        ],
      },
      disposition: 'continue',
      severity: 'low',
      reasonCode: 'TEAM_TIMER_NO_WORK',
      messageCode: 'TEAM_TIMER_NO_WORK',
      templateId: 'constraint.timer.no-work.v1',
      actions: [
        {
          actionId: 'stop-timer',
          type: 'moss.timer.sync',
          version: 1,
          params: {
            desired: 'none',
            reasonCode: 'TEAM_TIMER_NO_WORK',
            evidence: {
              actionableCount: { $field: 'projection.board.actionableCount' },
              inProgressCount: { $field: 'projection.board.inProgressCount' },
              timerRevision: { $field: 'projection.timer.revision' },
            },
          },
          idempotencyKey: '${rule.ruleId}:${scope.teamId}:none:${projection.timer.revision}',
        },
      ],
      autoExecutable: true,
      params: {},
      requires: [{ type: 'moss.timer.sync', version: 1 }],
      cooldown: { key: '${rule.ruleId}:${scope.teamId}', ms: 30000 },
    },
    {
      ruleId: 'moss.state.timer.work-needed-start',
      ruleVersion: '1.0.0',
      title: 'Start team timer when actionable work exists',
      trigger: 'timer/tick',
      scope: { roles: ['system'] },
      priority: 100,
      when: {
        all: [
          { compare: { field: 'projection.timer.exists', op: 'eq', value: false } },
          { compare: { field: 'projection.board.actionableCount', op: 'gt', value: 0 } },
        ],
      },
      disposition: 'continue',
      severity: 'low',
      reasonCode: 'TEAM_TIMER_WORK_NEEDED',
      actions: [
        {
          actionId: 'start-timer',
          type: 'moss.timer.sync',
          version: 1,
          params: {
            desired: 'active',
            reasonCode: 'TEAM_TIMER_WORK_NEEDED',
            evidence: {
              actionableCount: { $field: 'projection.board.actionableCount' },
              timerRevision: { $field: 'projection.timer.revision' },
            },
          },
          idempotencyKey: '${rule.ruleId}:${scope.teamId}:active:${projection.timer.revision}',
        },
      ],
      autoExecutable: true,
      params: {},
      requires: [{ type: 'moss.timer.sync', version: 1 }],
      cooldown: { key: '${rule.ruleId}:${scope.teamId}', ms: 30000 },
    },
    {
      ruleId: 'moss.attention.leader.unanswered-member',
      ruleVersion: '1.0.0',
      title: 'Remind leader about unanswered member message',
      trigger: 'turn/end',
      scope: { roles: ['leader'] },
      priority: 80,
      when: {
        all: [
          { compare: { field: 'projection.turn.receivedMemberMessages', op: 'gte', value: 1 } },
          { compare: { field: 'projection.turn.repliedToMember', op: 'eq', value: false } },
          { compare: { field: 'projection.turn.boardChanged', op: 'eq', value: false } },
        ],
      },
      disposition: 'warn',
      severity: 'medium',
      reasonCode: 'LEADER_UNANSWERED_MEMBER_MESSAGE',
      templateId: 'constraint.leader.member-unanswered.v1',
      actions: [
        {
          actionId: 'remind-leader',
          type: 'moss.prompt.inject',
          version: 1,
          params: {
            target: {
              roleScope: '${scope.roleScope}',
              sessionId: '${scope.sessionId}',
              agentId: '${scope.agentId}',
              memberId: '${scope.memberId}',
            },
            reasonCode: 'LEADER_UNANSWERED_MEMBER_MESSAGE',
            messageTemplateId: 'constraint.leader.member-unanswered.v1',
            params: { receivedMemberMessages: { $field: 'projection.turn.receivedMemberMessages' } },
            evidence: {
              receivedMemberMessages: { $field: 'projection.turn.receivedMemberMessages' },
              repliedToMember: { $field: 'projection.turn.repliedToMember' },
              boardChanged: { $field: 'projection.turn.boardChanged' },
            },
          },
          idempotencyKey: '${rule.ruleId}:${scope.teamId}:${scope.sessionId}:${scope.agentId}:${request.eventId}',
        },
      ],
      autoExecutable: true,
      params: {},
      requires: [{ type: 'moss.prompt.inject', version: 1 }],
      cooldown: {
        key: '${rule.ruleId}:${scope.teamId}:${scope.roleScope}:${scope.sessionId}:${scope.agentId}',
        ms: 120000,
      },
    },
    {
      ruleId: 'moss.context.member.ready-to-rest-archive',
      ruleVersion: '1.0.0',
      title: 'Archive ready-to-rest member context then clear flag',
      trigger: 'turn/start',
      scope: { roles: ['leader', 'developer', 'analyst', 'reviewer'] },
      priority: 100,
      when: { compare: { field: 'projection.member.readyToRest', op: 'eq', value: true } },
      disposition: 'continue',
      severity: 'low',
      reasonCode: 'MEMBER_READY_TO_REST_ARCHIVE',
      actions: [
        {
          actionId: 'archive',
          type: 'moss.context.archive',
          version: 1,
          params: {
            target: {
              roleScope: '${scope.roleScope}',
              sessionId: '${scope.sessionId}',
              agentId: '${scope.agentId}',
              memberId: '${scope.memberId}',
            },
            reasonCode: 'READY_TO_REST',
            preserveAuditEvidence: true,
          },
          idempotencyKey: '${rule.ruleId}:${scope.teamId}:${scope.sessionId}:${scope.agentId}:${scope.memberId}:${projection.member.membershipRevision}',
        },
        {
          actionId: 'clear',
          type: 'moss.member.readyToRest',
          version: 1,
          params: {
            target: {
              memberId: '${scope.memberId}',
              sessionId: '${scope.sessionId}',
              agentId: '${scope.agentId}',
            },
            ready: false,
            reasonCode: 'READY_TO_REST_ARCHIVED',
          },
          idempotencyKey: '${rule.ruleId}:${scope.teamId}:${scope.memberId}:${scope.sessionId}:${scope.agentId}:${projection.member.membershipRevision}:clear',
          dependsOn: ['archive'],
          requiresStatus: ['applied', 'noop', 'replayed'],
        },
      ],
      autoExecutable: true,
      params: {},
      requires: [
        { type: 'moss.context.archive', version: 1 },
        { type: 'moss.member.readyToRest', version: 1 },
      ],
      retry: { maxAttempts: 2, backoffMs: 0 },
    },
    {
      ruleId: 'moss.context.prune.by-role',
      ruleVersion: '1.0.0',
      title: 'Prune old tool results by role threshold',
      trigger: 'context/prepare',
      scope: { roles: ['leader', 'developer', 'analyst', 'reviewer'] },
      priority: 60,
      when: {
        all: [
          { compare: { field: 'projection.context.toolResultCount', op: 'gte', value: { $field: 'rule.params.minToolResultCount' } } },
          {
            compare: {
              field: 'projection.context.oldestToolResultAgeTurns',
              op: 'gte',
              value: { $map: { table: 'rule.params.keepTurnsByRole', key: { $field: 'scope.roleScope' } } },
            },
          },
          { compare: { field: 'projection.context.oldestToolResultAgeTurns', op: 'gt', value: 0 } },
        ],
      },
      disposition: 'continue',
      severity: 'info',
      reasonCode: 'TOOL_RESULTS_PRUNE_BY_ROLE',
      actions: [
        {
          actionId: 'prune',
          type: 'moss.context.pruneToolResults',
          version: 1,
          params: {
            roleScope: '${scope.roleScope}',
            keepTurns: { $map: { table: 'rule.params.keepTurnsByRole', key: { $field: 'scope.roleScope' } } },
            candidateCount: { $field: 'projection.context.toolResultCount' },
            oldestToolResultAgeTurns: { $field: 'projection.context.oldestToolResultAgeTurns' },
            contextRevision: { $field: 'projection.context.contextRevision' },
            reasonCode: 'TOOL_RESULTS_PRUNE_BY_ROLE',
          },
          idempotencyKey: '${rule.ruleId}:${scope.teamId}:${scope.roleScope}:${scope.sessionId}:${scope.agentId}:${projection.context.contextRevision}',
        },
      ],
      autoExecutable: true,
      params: {
        keepTurnsByRole: { leader: 25, developer: 8, analyst: 8, reviewer: 8 },
        minToolResultCount: 1,
      },
      requires: [{ type: 'moss.context.pruneToolResults', version: 1 }],
    },
    {
      ruleId: 'moss.guard.tool.args.create-weight-range',
      ruleVersion: '1.0.0',
      title: 'Deny dmt_create weight outside 1..5',
      trigger: 'tools/pre-execute',
      scope: { roles: ['leader', 'developer', 'analyst', 'reviewer'] },
      priority: 100,
      when: {
        all: [
          { compare: { field: 'toolCall.toolName', op: 'eq', value: 'dmt_create' } },
          {
            any: [
              { compare: { field: 'toolCall.args.weight', op: 'lt', value: 1 } },
              { compare: { field: 'toolCall.args.weight', op: 'gt', value: 5 } },
            ],
          },
        ],
      },
      disposition: 'deny',
      severity: 'high',
      reasonCode: 'TOOL_ARG_WEIGHT_OUT_OF_RANGE',
      actions: [],
      autoExecutable: true,
      params: {},
      requires: [],
      fallback: { onMissingFields: 'fail_closed', onError: 'fail_closed', onCapabilityUnavailable: 'fail_closed' },
    },
    {
      ruleId: 'moss.test.notify-dedupe',
      ruleVersion: '1.0.0',
      title: 'Notify once per dedupe window',
      trigger: 'turn/end',
      scope: { roles: ['leader'] },
      priority: 10,
      when: { compare: { field: 'projection.turn.boardChanged', op: 'eq', value: true } },
      disposition: 'warn',
      severity: 'low',
      reasonCode: 'NOTIFY_DEDUPE',
      actions: [
        {
          actionId: 'notify',
          type: 'moss.notify.send',
          version: 1,
          params: {
            target: { kind: 'leader', id: 'leader-1' },
            reasonCode: 'NOTIFY_DEDUPE',
            templateId: 'constraint.test.notify.v1',
            params: {},
          },
          idempotencyKey: '${rule.ruleId}:${scope.teamId}:${scope.sessionId}:${scope.agentId}:${request.eventId}',
        },
      ],
      autoExecutable: true,
      params: {},
      requires: [{ type: 'moss.notify.send', version: 1 }],
      dedupe: { key: '${rule.ruleId}:${scope.teamId}:${scope.sessionId}:${scope.agentId}', windowMs: 60000, max: 1 },
    },
    ...extraRules,
  ];
  return sealRuleSet({
    schemaVersion: '1.0',
    protocolVersion: '1.0',
    ruleSetRevision: 'moss.test.v1',
    rules,
  });
}

export function makeScope(overrides = {}) {
  return {
    teamId: 'team-a',
    roleScope: 'developer',
    rootSessionId: 's-root-1',
    parentSessionId: 's-leader-1',
    sessionId: 's-dev-1',
    agentId: 'agent-dev-1',
    memberId: 'm-dev-1',
    turnId: 1,
    turnRevision: 1,
    ...overrides,
  };
}

export function makeLeaderScope(overrides = {}) {
  return makeScope({
    roleScope: 'leader',
    rootSessionId: 's-leader-1',
    parentSessionId: null,
    sessionId: 's-leader-1',
    agentId: 'agent-leader-1',
    memberId: 'm-leader-1',
    ...overrides,
  });
}

export function makeIdentity(scope, overrides = {}) {
  let kind = 'member';
  if (scope.roleScope === 'leader') kind = 'leader';
  if (scope.roleScope === 'system') kind = 'timer';
  return {
    kind,
    roleScope: scope.roleScope,
    sessionId: scope.sessionId,
    agentId: scope.agentId,
    memberId: scope.memberId,
    leaderEpoch: 3,
    ...overrides,
  };
}

export function makeRequest(ruleSet, overrides = {}) {
  const scope = overrides.scope ?? makeLeaderScope();
  const trigger = overrides.trigger ?? 'turn/end';
  const request = {
    protocolVersion: '1.0',
    engine: 'moss-team/constraint-engine',
    requestId: overrides.requestId ?? 'req-0001',
    eventId: overrides.eventId ?? 'evt-0001',
    trigger,
    occurredAtMs: overrides.occurredAtMs ?? 1766500000000,
    seq: overrides.seq ?? 1,
    scope,
    identity: overrides.identity ?? makeIdentity(scope),
    authority: overrides.authority ?? {
      valid: true,
      authoritySeq: 77,
      leaderEpoch: 3,
      leaderMode: 'normal',
      ruleSetRevision: ruleSet.ruleSetRevision,
      ruleSetSourceHash: ruleSet.sourceHash,
      policyRevision: 'policy-r7',
      configRevision: ruleSet.configRevision ?? 4,
    },
    capabilities: {
      engineProtocolVersion: '1.0',
      host: 'fake-dsh',
      hostRevision: 'fake-rc4-1',
      supports: overrides.supports ?? ALL_CAPABILITIES.map((item) => ({ ...item })),
    },
    payload: overrides.payload ?? (trigger === 'timer/tick' ? { tickId: 'tick-1' } : {}),
    projection: overrides.projection ?? {},
    ...(overrides.toolCall ? { toolCall: overrides.toolCall } : {}),
    ...(overrides.options ? { options: overrides.options } : {}),
  };
  if (trigger === 'tools/pre-execute' || trigger === 'tools/post-execute') {
    request.toolCall = overrides.toolCall ?? { callId: 'call-0001', toolName: 'dmt_create', args: { title: 'mock task', weight: 3 } };
  }
  for (const key of ['protocolVersion', 'capabilities', 'authority', 'identity', 'scope', 'payload', 'projection']) {
    if (overrides[key] !== undefined && key !== 'scope' && key !== 'capabilities' && key !== 'authority' && key !== 'identity') request[key] = overrides[key];
  }
  if (overrides.protocolVersion !== undefined) request.protocolVersion = overrides.protocolVersion;
  if (overrides.capabilities !== undefined) request.capabilities = overrides.capabilities;
  if (overrides.authority !== undefined) request.authority = overrides.authority;
  if (overrides.identity !== undefined) request.identity = overrides.identity;
  if (overrides.extra) Object.assign(request, overrides.extra);
  return request;
}

export function systemRequest(ruleSet, overrides = {}) {
  const scope = overrides.scope ?? systemScope(overrides.teamId ?? 'team-a');
  return makeRequest(ruleSet, {
    trigger: 'timer/tick',
    scope,
    identity: overrides.identity ?? { kind: 'timer', roleScope: 'system', sessionId: scope.sessionId, agentId: 'system', memberId: null, leaderEpoch: 3 },
    payload: { tickId: 'tick-1' },
    projection: { timer: { exists: true, desired: 'active', revision: 1 }, board: { actionableCount: 0, inProgressCount: 0, revision: 1 } },
    ...overrides,
  });
}

export function createHarness({ ruleSet = makeRules(), config, authoritySnapshot, faults = {}, now, sleep, expectedConfigRevision, nowMs } = {}) {
  const compiled = compileRuleSet(ruleSet, { config, expectedConfigRevision });
  const defaultTrustedAuthority = {
    valid: true, authoritySeq: 77, leaderEpoch: 3, leaderMode: 'normal',
    ruleSetRevision: compiled.ruleSetRevision, ruleSetSourceHash: compiled.sourceHash,
    policyRevision: 'policy-r7', configRevision: compiled.configRevision ?? 4,
  };
  const engine = createConstraintEngine({ compiledRuleSet: compiled, authoritySnapshot: authoritySnapshot === undefined ? defaultTrustedAuthority : authoritySnapshot, faults, now, sleep: sleep ?? (async () => {}), nowMs });
  let sequence = 0;
  let serial = 0;
  const nextRequest = (overrides = {}) => {
    sequence += 1;
    serial += 1;
    return makeRequest(compiled, {
      requestId: 'req-' + String(serial).padStart(4, '0'),
      eventId: 'evt-' + String(serial).padStart(4, '0'),
      seq: sequence,
      ...overrides,
    });
  };
  const send = (overrides = {}) => engine.evaluate(nextRequest(overrides));
  return { ruleSet: compiled, engine, nextRequest, send, get serial() { return serial; } };
}
