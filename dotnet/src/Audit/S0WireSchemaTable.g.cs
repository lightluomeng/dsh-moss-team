using System.Collections.Generic;

namespace DshMossTeam.Audit;

public static class S0WireSchemaTable
{
    public static readonly IReadOnlyDictionary<string, string[]> AllowedProperties = new Dictionary<string, string[]>
    {
        ["AuditFinding"] = new[] { "findingId", "type", "schemaVersion", "occurredAtMs", "recordedAtMs", "teamId", "sessionId", "ruleId", "ruleVersion", "severity", "status", "subject", "evidenceRefs", "typedParams", "messageCode", "templateId", "dedupeKey", "correlationId", "causationId", "traceId", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "actor", "sourceSeq" },
        ["AuthorityContextFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "recordedAtMs", "teamId", "authoritySeq", "leaderEpoch", "role", "configRevision", "toolsRevision", "policyRevision", "ruleSetRevision", "commander", "coop", "facets", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "actor", "sourceSeq" },
        ["BoardFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "recordedAtMs", "teamId", "treeRev", "workNodes", "inconsistencies", "correlationId", "causationId", "traceId", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "actor", "sourceSeq" },
        ["DecisionRecord"] = new[] { "recordId", "type", "schemaVersion", "decidedAtMs", "recordedAtMs", "decisionId", "teamId", "sessionId", "toolCallId", "outcome", "policyOutcome", "authoritySeq", "leaderEpoch", "role", "commander", "configRevision", "toolsRevision", "policyRevision", "ruleSetRevision", "contextFlags", "evidenceRefs", "reasonCode", "messageCode", "templateId", "typedParams", "retryable", "correlationId", "causationId", "traceId", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "actor", "sourceSeq" },
        ["DiscussionFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "recordedAtMs", "teamId", "counts", "pending", "awaitingLeader", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "actor", "sourceSeq" },
        ["DomainFact"] = new[] { "factId", "type", "schemaVersion", "eventId", "eventType", "typeVersion", "schemaVersionOfEvent", "occurredAtMs", "atMs", "recordedAtMs", "feedSeq", "actor", "teamId", "commandId", "correlationId", "causationId", "traceId", "payload", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "sourceSeq" },
        ["DomainFactDraft"] = new[] { "factId", "type", "schemaVersion", "eventId", "eventType", "typeVersion", "schemaVersionOfEvent", "occurredAtMs", "atMs", "recordedAtMs", "actor", "teamId", "commandId", "correlationId", "causationId", "traceId", "payload", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "sourceSeq" },
        ["PatrolFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "recordedAtMs", "teamId", "want", "own", "ownPaused", "boardOpen", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "actor", "sourceSeq" },
        ["SessionFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "recordedAtMs", "teamId", "sessionId", "preset", "actorKind", "startedAtMs", "endedAtMs", "correlationId", "causationId", "traceId", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "actor", "sourceSeq" },
        ["TeamRosterFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "recordedAtMs", "teamId", "available", "members", "runningNames", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "actor", "sourceSeq" },
        ["ToolCallFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "recordedAtMs", "teamId", "sessionId", "turnId", "toolCallId", "toolName", "toolCategory", "phase", "outcome", "decisionId", "durationMs", "errorCode", "resultSizeBytes", "attempts", "truncatedCount", "source", "correlationId", "causationId", "traceId", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "actor", "sourceSeq" },
        ["TurnFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "recordedAtMs", "teamId", "sessionId", "turnId", "selfIds", "sourceKind", "actorKind", "status", "parentTurnId", "correlationId", "causationId", "traceId", "extensions", "rawArgsDiagnostics", "localDiagnosticsRef", "actor", "sourceSeq" },
    };

    public static readonly IReadOnlyDictionary<string, string[]> RequiredProperties = new Dictionary<string, string[]>
    {
        ["AuditFinding"] = new[] { "findingId", "type", "schemaVersion", "occurredAtMs", "ruleId", "ruleVersion", "severity", "status", "subject" },
        ["AuthorityContextFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "teamId", "authoritySeq", "leaderEpoch", "role", "configRevision", "toolsRevision", "policyRevision", "ruleSetRevision", "commander", "coop" },
        ["BoardFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "teamId", "treeRev", "workNodes", "inconsistencies" },
        ["DecisionRecord"] = new[] { "recordId", "type", "schemaVersion", "decidedAtMs", "decisionId", "outcome", "authoritySeq", "leaderEpoch", "evidenceRefs" },
        ["DiscussionFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "teamId", "counts", "pending", "awaitingLeader" },
        ["DomainFact"] = new[] { "factId", "type", "schemaVersion", "eventId", "eventType", "typeVersion", "schemaVersionOfEvent", "occurredAtMs", "atMs", "recordedAtMs", "feedSeq", "actor", "payload" },
        ["DomainFactDraft"] = new[] { "factId", "type", "schemaVersion", "eventId", "eventType", "typeVersion", "schemaVersionOfEvent", "occurredAtMs", "atMs", "actor", "payload" },
        ["PatrolFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "teamId", "want", "own", "ownPaused", "boardOpen" },
        ["SessionFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "sessionId", "preset", "actorKind" },
        ["TeamRosterFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "teamId", "available", "members", "runningNames" },
        ["ToolCallFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "sessionId", "toolCallId", "toolName", "toolCategory", "phase", "outcome" },
        ["TurnFact"] = new[] { "factId", "type", "schemaVersion", "occurredAtMs", "sessionId", "turnId", "sourceKind", "selfIds", "actorKind" },
    };
}
