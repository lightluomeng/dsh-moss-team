using System.Text.Json;
using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public sealed class FixedClock : IAuditClock
{
    public long Value { get; set; }
    public FixedClock(long value) { Value = value; }
    public long NowMs => Value;
}

internal static class Fx
{
    public const string Team = "team-1";
    public const long T0 = 1766500000000L;

    public static AuthorityContextFact Authority(string role = "leader", bool? coop = false, long seq = 1, string? sessionId = "s1", string team = Team, long? at = null, long? expiresAtMs = null)
    {
        var t = at ?? T0;
        return new AuthorityContextFact
        {
            FactId = "auth-" + seq + "-" + role,
            OccurredAtMs = t,
            TeamId = team,
            Initialized = true,
            Available = true,
            Status = "active",
            Incarnation = "inc-1",
            AuthoritySeq = seq,
            LeaderEpoch = 1,
            Role = role,
            ActorRole = role,
            ActorSessionId = sessionId,
            LeaderSessionId = sessionId,
            ConfigRevision = "cfg-1",
            ToolsRevision = "tools-1",
            PolicyRevision = "pol-1",
            RuleSetRevision = "rules-1",
            Commander = "on",
            CommanderEnabled = true,
            Coop = new CoopContext { Enabled = coop, ExpiresAtMs = expiresAtMs, Status = coop == true ? "active" : coop == false ? "off" : "unknown" },
            CoopEnabled = coop,
            CoopExpiresAtMs = expiresAtMs
        };
    }

    public static ToolCallFact Tool(
        string id = "tool-1",
        string toolName = "ask_user_question",
        string category = "dmt",
        string outcome = "allow",
        string? status = null,
        long at = T0,
        string session = "s1",
        string? decisionId = null,
        string? errorCode = null,
        int attempts = 1,
        int? truncated = 0,
        string team = Team,
        List<ParamFact>? paramFacts = null,
        string? turnId = "turn-1",
        string? actorRole = null,
        long? durationMs = null,
        long? resultSizeBytes = null,
        bool? resultTruncated = null,
        ToolTiming? timing = null,
        string? summaryHash = null,
        int? resultItemCount = null)
    {
        return new ToolCallFact
        {
            FactId = id,
            OccurredAtMs = at,
            TeamId = team,
            SessionId = session,
            TurnId = turnId,
            ToolCallId = "call-" + id,
            ToolName = toolName,
            ToolCategory = category,
            Phase = "post-execute",
            Outcome = outcome,
            Status = status,
            StartedAtMs = at,
            DurationMs = durationMs,
            ErrorCode = errorCode,
            Attempts = attempts,
            TruncatedCount = truncated,
            DecisionId = decisionId,
            ActorRole = actorRole,
            Actor = actorRole is null ? new ActorRef { Kind = "member", Id = "actor-1", LeaderEpoch = 1 } : new ActorRef { Kind = "member", Id = "actor-1", Role = actorRole, LeaderEpoch = 1 },
            ParamFacts = paramFacts,
            ResultSizeBytes = resultSizeBytes,
            ResultTruncated = resultTruncated,
            Timing = timing,
            SummaryHash = summaryHash,
            ResultItemCount = resultItemCount
        };
    }

    public static TurnFact Turn(
        string turnId = "turn-1",
        string? status = "closed",
        string sourceKind = "user",
        long at = T0,
        long? startedAtMs = null,
        long? endedAtMs = null,
        long? durationMs = null,
        TokenUsage? usage = null,
        string session = "s1",
        string actorKind = "member",
        List<string>? selfIds = null,
        string? roleAtStart = "member",
        string team = Team,
        string? factId = null,
        string? finalOutcome = null,
        TurnTiming? timing = null,
        int? stepCount = null)
    {
        return new TurnFact
        {
            FactId = factId ?? "turn-fact-" + turnId + "-" + status,
            OccurredAtMs = at,
            TeamId = team,
            SessionId = session,
            TurnId = turnId,
            Status = status ?? "unknown",
            SourceKind = sourceKind,
            ActorKind = actorKind,
            SelfIds = selfIds ?? new List<string> { session },
            RoleAtStart = roleAtStart,
            SessionTurnNo = 1,
            StartedAtMs = startedAtMs ?? at,
            EndedAtMs = endedAtMs,
            DurationMs = durationMs,
            Usage = usage,
            Timing = timing,
            FinalOutcome = finalOutcome,
            StepCount = stepCount,
            LeaderEpochAtStart = 1
        };
    }

    public static DecisionRecord Decision(
        string decisionId = "dec-1",
        string recordId = "rec-1",
        string outcome = "deny",
        long decidedAt = T0,
        string? toolCallId = "call-tool-1",
        string? commandId = "cmd-1",
        string? eventId = "evt-1",
        string? turnId = "turn-1",
        string session = "s1",
        string team = Team,
        List<string>? evidence = null,
        string? reasonCode = "reason-code",
        string? policyRevision = "pol-1")
    {
        return new DecisionRecord
        {
            FactId = recordId,
            SchemaVersion = "1.0.0",
            RecordId = recordId,
            DecisionId = decisionId,
            Outcome = outcome,
            PolicyOutcome = outcome,
            DecidedAtMs = decidedAt,
            OccurredAtMs = decidedAt,
            TeamId = team,
            SessionId = session,
            TurnId = turnId,
            ToolCallId = toolCallId,
            CommandId = commandId,
            EventId = eventId,
            AuthoritySeq = 1,
            LeaderEpoch = 1,
            Role = "leader",
            Commander = "on",
            PolicyRevision = policyRevision,
            ConfigRevision = "cfg-1",
            ToolsRevision = "tools-1",
            RuleSetRevision = "rules-1",
            ReasonCode = reasonCode,
            MessageCode = "TEST_DENY",
            TemplateId = "test.deny",
            HookName = "tools/pre-execute",
            HookKind = "tool",
            HookVersion = "1.0.0",
            EvidenceRefs = evidence ?? new List<string>(),
            CorrelationId = "corr-1",
            CausationId = "cmd-1",
            ContextFlags = new ContextFlags { AuthoritySeq = 1, LeaderEpoch = 1, CoopEnabled = false, CommanderEnabled = true, PolicyRevision = policyRevision }
        };
    }

    public static AuditFinding Finding(
        string findingId = "finding-1",
        string ruleId = "rule-1",
        string severity = "high",
        List<string>? evidenceRefs = null,
        string? decisionId = null,
        string? toolCallId = "call-tool-1",
        string? commandId = null,
        string? eventId = null,
        string status = "open",
        string verdict = "hit")
    {
        return new AuditFinding
        {
            FindingId = findingId,
            Type = nameof(AuditFinding),
            SchemaVersion = "1.0.0",
            OccurredAtMs = T0,
            TeamId = Team,
            RuleId = ruleId,
            RuleVersion = "1.0.0",
            Severity = severity,
            Status = status,
            Verdict = verdict,
            Subject = JsonSerializer.SerializeToElement(new { factId = "tool-1" }, AuditJson.Options),
            EvidenceRefs = evidenceRefs ?? new List<string> { "tool-1" },
            DecisionId = decisionId,
            ToolCallId = toolCallId,
            CommandId = commandId,
            EventId = eventId,
            MessageCode = "TEST_FINDING",
            TemplateId = "audit.tool.failure.window"
        };
    }

    public static DomainFactDraft Draft(string eventType = "task.created", string factId = "draft-1", string eventId = "evt-1", long at = T0, string? commandId = null, object? payload = null)
    {
        var actualPayload = payload ?? new { taskId = "task-1", kind = "impl", status = "inprocess", weight = 3 };
        return new DomainFactDraft
        {
            FactId = factId,
            EventId = eventId,
            TeamId = Team,
            EventType = eventType,
            TypeVersion = "1.0.0",
            SchemaVersionOfEvent = "1.0.0",
            SchemaVersion = "1.0.0",
            AtMs = at,
            OccurredAtMs = at,
            Actor = new ActorRef { Kind = "member", Id = "actor-1", Role = "member" },
            CommandId = commandId,
            SourceLocalSeq = 1,
            Payload = JsonSerializer.SerializeToElement(actualPayload, AuditJson.Options)
        };
    }

    public static FactsSnapshot Snapshot(params FactBase[] facts) => FactsSnapshot.FromFacts("snap-1", facts, Team, T0 + 10_000);

    public static RuleSetSnapshot Compile(params string[] rules)
    {
        var result = RuleSetCompiler.Compile("rev-1", rules);
        Assert.True(result.Ok, string.Join("\n", result.Diagnostics.Select(d => $"{d.Code} {d.Pointer} {d.Message}")));
        return result.Snapshot!;
    }

    public static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "contracts", "audit", "v1", "field-registry.json"))) return dir.FullName;
            dir = dir.Parent;
        }
        throw new InvalidOperationException("repo root not found from " + AppContext.BaseDirectory);
    }

    public static string ContractPath(params string[] parts) => Path.Combine(new[] { RepoRoot(), "contracts" }.Concat(parts).ToArray());
}
