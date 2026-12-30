import { sealRuleSet } from '../rule-set.js';

export const BUILTIN_RULE_SET_REVISION = 'moss.builtin.first-batch.v17';

export const BUILTIN_LEGACY_MIGRATION = deepFreeze([
  { legacyId: 'maintain.timer.reconcile', ruleIds: ['moss.attention.leader.timer-sync'], ruleVersion: '1.0.0', trigger: 'turn/end', actions: ['moss.prompt.inject@1'], templates: ['constraint.leader.timer-sync.v1'], status: 'mapped', note: 'turn/end leader reminder to run dmt_sync_team_timer when board state and timer state mismatch' },
  { legacyId: 'audit-board-not-empty', ruleIds: ['moss.attention.leader.board-unread'], ruleVersion: '1.0.0', trigger: 'turn/end', actions: ['moss.prompt.inject@1'], templates: ['constraint.leader.board-unread.v1'], status: 'mapped', note: 'user rule 5: board attention keyed on taskToolCalled (task read tools included), not write punishment' },
  { legacyId: 'audit-board-members-mismatch', ruleIds: ['moss.state.member.idle-running', 'moss.state.board.missing-runner'], ruleVersion: '1.0.0', trigger: 'turn/end', actions: ['moss.notify.send@1'], templates: ['constraint.member.idle-running.v1', 'constraint.board.maintain.v1'], status: 'mapped', note: 'user rules 3/4: at turn/end, running roster members vs board.inProgressCount==0, and roster available with zero running vs inProgressCount>0' },
  { legacyId: 'audit-patrol-mismatch', ruleIds: [], ruleVersion: null, trigger: null, actions: [], templates: [], status: 'out-of-scope', note: 'not in authoritative user 13-rule list; no patrol projection or timer patrol mismatch rule in v1' },
  { legacyId: 'audit-without-write-or-reply-to-member', ruleIds: ['moss.attention.leader.unanswered-member'], ruleVersion: '1.0.0', trigger: 'turn/end', actions: ['moss.prompt.inject@1'], templates: ['constraint.leader.member-unanswered.v1'], status: 'mapped', note: 'user rule 10: receivedMemberMessages>=1 && repliedToMember=false && boardChanged=false on any turn/end, not only agent-message source' },
  { legacyId: 'audit-discussion-awaiting-leader', ruleIds: ['moss.attention.leader.discussion-unread'], ruleVersion: '1.0.0', trigger: 'turn/end', actions: ['moss.prompt.inject@1'], templates: ['constraint.leader.discussion-unread.v1'], status: 'mapped', note: 'user rule 6: discussionToolCalled covers dmt_discussion_read/write; available/active/total>0/pending=0/awaitingLeader>0' },
  { legacyId: 'deep:policy:coop-nonuser-decision', ruleIds: ['moss.attention.coop.nonuser-decision'], ruleVersion: '1.0.0', trigger: 'turn/end', actions: ['moss.prompt.inject@1'], templates: ['constraint.coop.nonuser-decision.v1'], status: 'mapped', note: 'user rule 7: coop.enabled && ((task-accept && actorRole!=user) || (task-submit && targetRole!=user)); actor/target semantics tested' },
  { legacyId: 'readyToRest.archive-and-clear', ruleIds: ['moss.context.member.ready-to-rest-archive'], ruleVersion: '1.0.0', trigger: 'turn/start', actions: ['moss.context.archive@1', 'moss.member.readyToRest@1'], templates: ['constraint.context.ready-to-rest.v1'], status: 'mapped' },
  { legacyId: 'auto-compact.tool-result-prune', ruleIds: ['moss.context.prune.by-role'], ruleVersion: '1.0.0', trigger: 'context/prepare', actions: ['moss.context.pruneToolResults@1'], templates: [], status: 'partial', note: 'user rule 12: keepTurnsByRole leader25/developer8/analyst8/reviewer8 configurable; decision+port/fake host tested; default DSH surface applyResult wiring pending T5b/T9' },
  { legacyId: 'auto-compact.by-role', ruleIds: ['moss.context.compact.by-role'], ruleVersion: '1.0.0', trigger: 'context/prepare', actions: ['moss.context.compact@1'], templates: [], status: 'partial', note: 'user rule 13: n-turn gate via keepTurnsByRole; thresholdTokensByRole optional default 0 (estimatedTokens>=threshold), configurable; runtime consumer pending T5b/T9' },
  { legacyId: 'experiment.attach-local-path-suggestion', ruleIds: ['moss.experiment.attach.suggest-local-paths'], ruleVersion: '1.0.0', trigger: 'turn/end', actions: ['moss.attach.suggestPaths@1'], templates: ['constraint.attach.suggest-paths.v1'], status: 'experimental', note: 'user rule 9: advisory only; typed unattachedPaths reach only required port params, evidence empty and trace redacted; UI/one-click attach flow handoff T3/T6/T9' },
  { legacyId: 'guard-leader-ask-non-coop', ruleIds: [], ruleVersion: null, trigger: 'tools/pre-execute', actions: [], templates: [], status: 'unmapped-retain-local', note: 'not in authoritative user 13-rule list; Host C# BuiltInRules guard and local guard retained; no dynamic ask rule in this v2 set' },
  { legacyId: 'static-tool-blacklist-role-preset', ruleIds: [], ruleVersion: null, trigger: null, actions: [], templates: [], status: 'out-of-scope', note: 'user rule 8: static tool availability/preset/Host LeaderPolicy; handoff T2/T5b/T7, never encoded as dynamic constraint' },
]);

const roles = ['leader', 'developer', 'analyst', 'reviewer'];
const currentScopeTarget = {
  roleScope: '${scope.roleScope}',
  sessionId: '${scope.sessionId}',
  agentId: '${scope.agentId}',
  memberId: '${scope.memberId}',
};
const leaderTarget = { kind: 'leader', id: '${scope.teamId}' };

function promptRule({ ruleId, title, description, promptText, reasonCode, templateId, priority, disposition, severity, when, params = {}, evidence = {}, cooldown, dedupe, idempotencyKey, paramsSchema = {}, messageCode }) {
  return {
    ruleId,
    ruleVersion: '1.0.0',
    title,
    description,
    ...(promptText ? { promptText } : {}),
    trigger: 'turn/end',
    scope: { roles: ['leader'] },
    priority,
    when,
    disposition,
    severity,
    reasonCode,
    ...(messageCode ? { messageCode } : {}),
    templateId,
    templateRevision: '1',
    actions: [
      {
        actionId: 'remind-current',
        type: 'moss.prompt.inject',
        version: 1,
        params: {
          target: structuredClone(currentScopeTarget),
          reasonCode,
          messageTemplateId: templateId,
          templateRevision: '1',
          params,
          evidence,
        },
        idempotencyKey,
      },
    ],
    autoExecutable: true,
    params: paramsSchema,
    requires: [{ type: 'moss.prompt.inject', version: 1 }],
    ...(cooldown ? { cooldown } : {}),
    ...(dedupe ? { dedupe } : {}),
    fallback: { onMissingFields: 'not_evaluated', onError: 'observe', onCapabilityUnavailable: 'skip' },
  };
}

function createRules() {
  const leaderCooldownKey = '${rule.ruleId}:${scope.teamId}:${scope.roleScope}:${scope.rootSessionId}:${scope.sessionId}:${scope.agentId}';
  const leaderTurnIdempotency = '${rule.ruleId}:${rule.ruleVersion}:${scope.teamId}:${scope.sessionId}:${scope.agentId}:${action.actionId}:${request.eventId}';
  return [
    promptRule({
      ruleId: 'moss.attention.leader.timer-sync',
      title: '任务板与团队定时器状态不一致时提醒同步',
      description: '轮次结束时，任务板状态与团队定时器或 DSH 自动化任务状态不一致：存在可执行工作但团队定时器未运行或自动化任务缺失，或没有可执行/进行中工作但团队定时器仍在运行或自动化任务仍存在。',
      promptText: '任务板状态与定时任务状态不一致（当前可执行 {actionableCount} 项、进行中 {inProgressCount} 项）。请立即调用 dmt_sync_team_timer 同步：有可执行工作时 action=start，没有可执行或进行中工作时 action=stop。',
      reasonCode: 'LEADER_TIMER_SYNC',
      templateId: 'constraint.leader.timer-sync.v1',
      priority: 70,
      disposition: 'prompt',
      severity: 'low',
      when: { all: [{ compare: { field: 'projection.timerSync.outOfSync', op: 'eq', value: true } }] },
      params: {
        actionableCount: { $field: 'projection.board.actionableCount' },
        inProgressCount: { $field: 'projection.board.inProgressCount' },
      },
      evidence: {
        actionableCount: { $field: 'projection.board.actionableCount' },
        inProgressCount: { $field: 'projection.board.inProgressCount' },
      },
      cooldown: { key: leaderCooldownKey, ms: 120000 },
      idempotencyKey: leaderTurnIdempotency,
    }),
    {
      ruleId: 'moss.state.member.idle-running',
      ruleVersion: '1.0.0',
      title: '成员空闲却显示运行中',
      description: '任务板没有进行中的任务，但名册中有成员显示为运行中。',
      promptText: '任务与成员状态不一致：成员显示为运行中，但任务板没有进行中的任务；请检查任务归属与成员状态。',
      trigger: 'turn/end',
      scope: { roles: ['leader'] },
      priority: 80,
      when: {
        all: [
          { compare: { field: 'projection.roster.available', op: 'eq', value: true } },
          { compare: { field: 'projection.board.inProgressCount', op: 'eq', value: 0 } },
          { count: { over: 'projection.roster.members', where: { compare: { field: 'item.running', op: 'eq', value: true } }, op: 'gte', value: 1 } },
        ],
      },
      disposition: 'prompt',
      severity: 'medium',
      reasonCode: 'MEMBER_IDLE_RUNNING',
      messageCode: 'MEMBER_IDLE_RUNNING',
      templateId: 'constraint.member.idle-running.v1',
      actions: [
        {
          actionId: 'notify-leader',
          type: 'moss.notify.send',
          version: 1,
          params: {
            target: structuredClone(leaderTarget),
            reasonCode: 'MEMBER_IDLE_RUNNING',
            templateId: 'constraint.member.idle-running.v1',
            templateRevision: '1',
            params: {},
          },
          idempotencyKey: '${rule.ruleId}:${rule.ruleVersion}:${scope.teamId}:${action.actionId}:${request.eventId}',
        },
      ],
      autoExecutable: true,
      params: {},
      requires: [{ type: 'moss.notify.send', version: 1 }],
      dedupe: { key: '${rule.ruleId}:${scope.teamId}', windowMs: 300000, max: 1 },
      fallback: { onMissingFields: 'not_evaluated', onError: 'observe', onCapabilityUnavailable: 'skip' },
    },
    {
      ruleId: 'moss.state.board.missing-runner',
      ruleVersion: '1.0.0',
      title: '有进行中任务却没有运行中的成员',
      description: '任务板有进行中的任务、名册可用，但没有成员在运行。',
      promptText: '任务与成员状态不一致：有 {inProgressCount} 项进行中的任务，但没有正在运行的成员；请检查任务归属与成员状态。',
      trigger: 'turn/end',
      scope: { roles: ['leader'] },
      priority: 90,
      when: {
        all: [
          { compare: { field: 'authority.leaderMode', op: 'neq', value: 'hero' } },
          { compare: { field: 'projection.board.inProgressCount', op: 'gt', value: 0 } },
          { compare: { field: 'projection.roster.available', op: 'eq', value: true } },
          { count: { over: 'projection.roster.members', where: { compare: { field: 'item.running', op: 'eq', value: true } }, op: 'eq', value: 0 } },
        ],
      },
      disposition: 'prompt',
      severity: 'high',
      reasonCode: 'INPROGRESS_WITHOUT_RUNNING_MEMBER',
      messageCode: 'INPROGRESS_WITHOUT_RUNNING_MEMBER',
      templateId: 'constraint.board.maintain.v1',
      actions: [
        {
          actionId: 'notify-leader',
          type: 'moss.notify.send',
          version: 1,
          params: {
            target: structuredClone(leaderTarget),
            reasonCode: 'INPROGRESS_WITHOUT_RUNNING_MEMBER',
            templateId: 'constraint.board.maintain.v1',
            templateRevision: '1',
            params: {
              inProgressCount: { $field: 'projection.board.inProgressCount' },
            },
          },
          idempotencyKey: '${rule.ruleId}:${rule.ruleVersion}:${scope.teamId}:${action.actionId}:${request.eventId}',
        },
      ],
      autoExecutable: true,
      params: {},
      requires: [{ type: 'moss.notify.send', version: 1 }],
      cooldown: { key: '${rule.ruleId}:${scope.teamId}', ms: 60000 },
      fallback: { onMissingFields: 'not_evaluated', onError: 'observe', onCapabilityUnavailable: 'skip' },
    },
    promptRule({
      ruleId: 'moss.attention.leader.hero-inprogress',
      title: '英雄模式下有进行中任务时提醒 leader 继续或收口',
      description: '英雄模式下没有成员会替 leader 执行任务：任务板有进行中的任务时，提醒 leader 继续完成，或把任务关闭/阻塞。',
      promptText: '英雄模式：任务板有 {inProgressCount} 项进行中的任务，没有成员会替你执行——请继续完成它们，或把不再推进的任务关闭/阻塞（置挡写明在等什么），不要让任务停在进行中。',
      reasonCode: 'HERO_INPROGRESS_TASKS',
      templateId: 'constraint.leader.hero-inprogress.v1',
      priority: 85,
      disposition: 'prompt',
      severity: 'medium',
      when: {
        all: [
          { compare: { field: 'authority.leaderMode', op: 'eq', value: 'hero' } },
          { compare: { field: 'projection.board.inProgressCount', op: 'gt', value: 0 } },
        ],
      },
      params: { inProgressCount: { $field: 'projection.board.inProgressCount' } },
      evidence: { inProgressCount: { $field: 'projection.board.inProgressCount' } },
      cooldown: { key: leaderCooldownKey, ms: 120000 },
      idempotencyKey: leaderTurnIdempotency,
    }),
    promptRule({
      ruleId: 'moss.attention.leader.board-unread',
      title: '本轮未查看任务板',
      description: 'leader 在轮次结束时没有读取任务板，且任务板上有待处理任务。',
      promptText: '本轮尚未查看任务板，当前有 {actionableCount} 项待处理；请先查看任务树/事件，再决定派单或回复。',
      reasonCode: 'LEADER_BOARD_UNREAD',
      templateId: 'constraint.leader.board-unread.v1',
      priority: 80,
      disposition: 'prompt',
      severity: 'medium',
      when: {
        all: [
          { compare: { field: 'projection.turn.taskToolCalled', op: 'eq', value: false } },
          { compare: { field: 'projection.board.actionableCount', op: 'gt', value: 0 } },
        ],
      },
      params: { actionableCount: { $field: 'projection.board.actionableCount' } },
      evidence: {
        actionableCount: { $field: 'projection.board.actionableCount' },
        taskToolCalled: { $field: 'projection.turn.taskToolCalled' },
      },
      cooldown: { key: leaderCooldownKey, ms: 120000 },
      idempotencyKey: leaderTurnIdempotency,
    }),
    promptRule({
      ruleId: 'moss.attention.leader.discussion-unread',
      title: '讨论区有待 leader 处理的消息',
      description: '讨论处于活跃轮次、没有待回答的条目但有待 leader 处理的消息，且 leader 本轮未使用讨论工具。',
      promptText: '讨论区有待 leader 处理的消息，请查看并作出决定。',
      reasonCode: 'LEADER_DISCUSSION_UNREAD',
      templateId: 'constraint.leader.discussion-unread.v1',
      priority: 80,
      disposition: 'prompt',
      severity: 'medium',
      when: {
        all: [
          { compare: { field: 'projection.turn.discussionToolCalled', op: 'eq', value: false } },
          { compare: { field: 'projection.discussion.available', op: 'eq', value: true } },
          { compare: { field: 'projection.discussion.hasActiveRound', op: 'eq', value: true } },
          { compare: { field: 'projection.discussion.total', op: 'gt', value: 0 } },
          { compare: { field: 'projection.discussion.pending', op: 'eq', value: 0 } },
          { compare: { field: 'projection.discussion.awaitingLeader', op: 'gt', value: 0 } },
        ],
      },
      params: {
        total: { $field: 'projection.discussion.total' },
        awaitingLeader: { $field: 'projection.discussion.awaitingLeader' },
        roundRevision: { $field: 'projection.discussion.roundRevision' },
      },
      evidence: {
        total: { $field: 'projection.discussion.total' },
        pending: { $field: 'projection.discussion.pending' },
        awaitingLeader: { $field: 'projection.discussion.awaitingLeader' },
        discussionToolCalled: { $field: 'projection.turn.discussionToolCalled' },
      },
      cooldown: { key: leaderCooldownKey, ms: 120000 },
      idempotencyKey: leaderTurnIdempotency,
    }),
    promptRule({
      ruleId: 'moss.attention.leader.unanswered-member',
      title: '未回复成员消息',
      description: 'leader 本轮收到成员消息，但既未回复成员也未改动任务板。',
      promptText: '有成员消息（{receivedMemberMessages} 条）尚未回复，请尽快回复成员或说明处理安排。',
      reasonCode: 'LEADER_UNANSWERED_MEMBER_MESSAGE',
      templateId: 'constraint.leader.member-unanswered.v1',
      priority: 80,
      disposition: 'warn',
      severity: 'medium',
      when: {
        all: [
          { compare: { field: 'projection.turn.receivedMemberMessages', op: 'gte', value: 1 } },
          { compare: { field: 'projection.turn.repliedToMember', op: 'eq', value: false } },
          { compare: { field: 'projection.turn.boardChanged', op: 'eq', value: false } },
        ],
      },
      params: { receivedMemberMessages: { $field: 'projection.turn.receivedMemberMessages' } },
      evidence: {
        receivedMemberMessages: { $field: 'projection.turn.receivedMemberMessages' },
        repliedToMember: { $field: 'projection.turn.repliedToMember' },
        boardChanged: { $field: 'projection.turn.boardChanged' },
      },
      cooldown: { key: '${rule.ruleId}:${scope.teamId}:${scope.roleScope}:${scope.sessionId}:${scope.agentId}', ms: 120000 },
      idempotencyKey: leaderTurnIdempotency,
    }),
    promptRule({
      ruleId: 'moss.attention.coop.nonuser-decision',
      title: '协作模式出现非用户确认的决定',
      description: '协作模式开启时，任务提交或确认没有落到用户（由 leader 或其他角色代为确认）。',
      promptText: '协作模式存在需要确认的决定（事件：{eventKind}，操作角色：{actorRole}，目标角色：{targetRole}），请查看讨论并明确处理。',
      reasonCode: 'COOP_NONUSER_ACCEPT_OR_ASSIGN',
      templateId: 'constraint.coop.nonuser-decision.v1',
      priority: 85,
      disposition: 'prompt',
      severity: 'medium',
      when: {
        all: [
          { compare: { field: 'authority.leaderMode', op: 'neq', value: 'hero' } },
          { compare: { field: 'projection.coop.enabled', op: 'eq', value: true } },
          { in: { field: 'projection.coop.eventKind', values: ['task-submit', 'task-accept'] } },
          {
            any: [
              {
                all: [
                  { compare: { field: 'projection.coop.eventKind', op: 'eq', value: 'task-accept' } },
                  { compare: { field: 'projection.coop.actorRole', op: 'neq', value: 'user' } },
                ],
              },
              {
                all: [
                  { compare: { field: 'projection.coop.eventKind', op: 'eq', value: 'task-submit' } },
                  { compare: { field: 'projection.coop.targetRole', op: 'neq', value: 'user' } },
                ],
              },
            ],
          },
        ],
      },
      params: {
        eventKind: { $field: 'projection.coop.eventKind' },
        actorRole: { $field: 'projection.coop.actorRole' },
        targetRole: { $field: 'projection.coop.targetRole' },
        turnId: { $field: 'projection.coop.turnId' },
      },
      evidence: {
        eventKind: { $field: 'projection.coop.eventKind' },
        actorRole: { $field: 'projection.coop.actorRole' },
        targetRole: { $field: 'projection.coop.targetRole' },
        turnId: { $field: 'projection.coop.turnId' },
      },
      dedupe: { key: '${rule.ruleId}:${scope.teamId}:${projection.coop.eventKind}:${projection.coop.turnId}', windowMs: 600000, max: 1 },
      idempotencyKey: '${rule.ruleId}:${scope.teamId}:${scope.sessionId}:${scope.agentId}:${projection.coop.eventKind}:${projection.coop.turnId}',
    }),
    {
      ruleId: 'moss.context.member.ready-to-rest-archive',
      ruleVersion: '1.0.0',
      title: '休息前归档成员会话',
      description: '成员被标记为「准备休息」。',
      trigger: 'turn/start',
      scope: { roles },
      priority: 100,
      when: { compare: { field: 'projection.member.readyToRest', op: 'eq', value: true } },
      disposition: 'continue',
      severity: 'low',
      reasonCode: 'MEMBER_READY_TO_REST_ARCHIVE',
      messageCode: 'READY_TO_REST',
      templateId: 'constraint.context.ready-to-rest.v1',
      actions: [
        {
          actionId: 'archive',
          type: 'moss.context.archive',
          version: 1,
          params: {
            target: structuredClone(currentScopeTarget),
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
      fallback: { onMissingFields: 'not_evaluated', onError: 'observe', onCapabilityUnavailable: 'skip' },
    },
    {
      ruleId: 'moss.context.prune.by-role',
      ruleVersion: '1.0.0',
      enabled: false,
      title: '按角色轮次裁剪旧工具结果',
      description: '上下文准备时，对话中存在早于该角色保留轮次的工具结果（保留轮次按团队配置的「上下文阈值」生效）。',
      trigger: 'context/prepare',
      scope: { roles },
      priority: 60,
      when: {
        all: [
          { compare: { field: 'projection.context.toolResultCount', op: 'gte', value: { $field: 'rule.params.minToolResultCount' } } },
          { compare: { field: 'projection.context.oldestToolResultAgeTurns', op: 'gte', value: { $map: { table: 'rule.params.keepTurnsByRole', key: { $field: 'scope.roleScope' } } } } },
          { compare: { field: 'projection.context.oldestToolResultAgeTurns', op: 'gt', value: 0 } },
        ],
      },
      disposition: 'continue',
      severity: 'info',
      reasonCode: 'TOOL_RESULTS_PRUNE_BY_ROLE',
      messageCode: 'TOOL_RESULTS_PRUNE_BY_ROLE',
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
        dedupe: { key: '${rule.ruleId}:${scope.teamId}:${scope.roleScope}:${scope.sessionId}:${scope.agentId}:${projection.context.contextRevision}', windowMs: 300000, max: 1 },
      fallback: { onMissingFields: 'not_evaluated', onError: 'observe', onCapabilityUnavailable: 'skip' },
    },
    {
      ruleId: 'moss.context.compact.by-role',
      ruleVersion: '1.0.0',
      title: '按角色轮次压缩上下文',
      description: '上下文准备时，对话轮数超过该角色保留轮次，且估算 token 不低于该角色阈值（轮次与阈值按团队配置的「上下文阈值」生效）。',
      trigger: 'context/prepare',
      scope: { roles },
      priority: 50,
      when: {
        all: [
          { compare: { field: 'projection.context.totalTurns', op: 'gt', value: { $map: { table: 'rule.params.keepTurnsByRole', key: { $field: 'scope.roleScope' } } } } },
          { compare: { field: 'projection.context.estimatedTokens', op: 'gte', value: { $map: { table: 'rule.params.thresholdTokensByRole', key: { $field: 'scope.roleScope' } } } } },
        ],
      },
      disposition: 'continue',
      severity: 'info',
      reasonCode: 'CONTEXT_COMPACT_BY_ROLE',
      messageCode: 'CONTEXT_COMPACT_BY_ROLE',
      actions: [
        {
          actionId: 'compact',
          type: 'moss.context.compact',
          version: 1,
        params: {
          roleScope: '${scope.roleScope}',
          keepTurns: { $map: { table: 'rule.params.keepTurnsByRole', key: { $field: 'scope.roleScope' } } },
          contextRevision: { $field: 'projection.context.contextRevision' },
          reasonCode: 'CONTEXT_COMPACT_BY_ROLE',
        },
        idempotencyKey: '${rule.ruleId}:${scope.teamId}:${scope.roleScope}:${scope.sessionId}:${scope.agentId}:${projection.context.compactionGeneration}',
        },
      ],
      autoExecutable: true,
      params: {
        thresholdTokensByRole: { leader: 0, developer: 0, analyst: 0, reviewer: 0 },
        keepTurnsByRole: { leader: 25, developer: 8, analyst: 8, reviewer: 8 },
      },
      requires: [{ type: 'moss.context.compact', version: 1 }],
      dedupe: { key: '${rule.ruleId}:${scope.teamId}:${scope.roleScope}:${scope.sessionId}:${scope.agentId}:${projection.context.compactionGeneration}', windowMs: 300000, max: 1 },
      fallback: { onMissingFields: 'not_evaluated', onError: 'observe', onCapabilityUnavailable: 'skip' },
    },
    {
      ruleId: 'moss.experiment.attach.suggest-local-paths',
      ruleVersion: '1.0.0',
      title: '本地路径未附加为附件时引导交付',
      description: 'leader 回复的 Markdown 提到本地路径，且该路径没有附加为附件。',
      promptText: '本轮回复引用了尚未附加到任务或消息的本地文件：\n{paths}\n\n请按以下方式处理：\n1. 属于已有任务的交付物：调用 dmt_attach_local_file(taskId, path) 将文件附加到对应任务，并在任务评论中说明文件用途；\n2. 尚无对应任务的新交付物：先新建一个交付任务（承载交付说明与验收要求），再用 dmt_attach_local_file 把文件附加到该任务，并将任务移交给用户验收；\n3. 仅用于过程说明、无需交付的文件可忽略本条提醒。',
      trigger: 'turn/end',
      scope: { roles: ['leader'] },
      priority: 20,
      when: { count: { over: 'projection.attachments.unattachedPaths', op: 'gt', value: 0 } },
      disposition: 'warn',
      severity: 'low',
      reasonCode: 'ATTACHMENT_PATHS_UNATTACHED',
      messageCode: 'ATTACHMENT_PATHS_UNATTACHED',
      templateId: 'constraint.attach.suggest-paths.v1',
      actions: [
        {
          actionId: 'suggest-paths',
          type: 'moss.attach.suggestPaths',
          version: 1,
          params: {
            paths: { $field: 'projection.attachments.unattachedPaths' },
            evidence: {},
            advisory: true,
          },
          idempotencyKey: '${rule.ruleId}:${rule.ruleVersion}:${scope.teamId}:${scope.sessionId}:${scope.agentId}:${action.actionId}:${request.eventId}',
        },
      ],
      autoExecutable: true,
      params: {},
      requires: [{ type: 'moss.attach.suggestPaths', version: 1 }],
      dedupe: { key: '${rule.ruleId}:${scope.teamId}:${scope.sessionId}:${scope.agentId}', windowMs: 300000, max: 1 },
      fallback: { onMissingFields: 'not_evaluated', onError: 'observe', onCapabilityUnavailable: 'skip' },
    },
  ];
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

export function createBuiltinRuleSet(options = {}) {
  const allRules = createRules();
  const selectedRuleIds = options.ruleIds ? new Set(options.ruleIds) : null;
  const excludedRuleIds = new Set(options.excludeRuleIds ?? []);
  const filtered = allRules.filter((rule) => (!selectedRuleIds || selectedRuleIds.has(rule.ruleId)) && !excludedRuleIds.has(rule.ruleId));
  const document = {
    schemaVersion: '1.0',
    protocolVersion: '1.0',
    ruleSetRevision: options.ruleSetRevision ?? BUILTIN_RULE_SET_REVISION,
    rules: filtered,
  };
  return deepFreeze(sealRuleSet(document));
}

let cachedBuiltinRuleSet = null;

export function getBuiltinRuleSet() {
  if (!cachedBuiltinRuleSet) cachedBuiltinRuleSet = createBuiltinRuleSet();
  return cachedBuiltinRuleSet;
}
