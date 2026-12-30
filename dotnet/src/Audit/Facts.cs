using System.Text.Json;
using System.Text.Json.Serialization;

namespace DshMossTeam.Audit;

public static class AuditVersions
{
    public const string SchemaVersion = "1.0.0";
    public const string FieldRegistryVersion = "1.0.0";
}

public static class AuditVocabulary
{
    public static readonly IReadOnlySet<string> ActorKinds = Set("teamSession", "subagent", "user", "system", "unknown", "member", "leader", "reviewer", "analyst");
    public static readonly IReadOnlySet<string> Roles = Set("leader", "member", "reviewer", "analyst", "system", "unknown");
    public static readonly IReadOnlySet<string> SessionStatuses = Set("active", "closed", "unknown");
    public static readonly IReadOnlySet<string> TurnRoles = Set("leader", "member", "reviewer", "analyst", "system", "unknown");
    public static readonly IReadOnlySet<string> TurnStatuses = Set("open", "closed", "aborted", "failed", "unknown", "started", "completed");
    public static readonly IReadOnlySet<string> SourceKinds = Set("user", "schedule", "agent-message", "tool-result", "system", "resume", "unknown");
    public static readonly IReadOnlySet<string> ToolCategories = Set("dmt", "host-builtin", "host-coupled", "subagent", "ptc", "direct", "team-reply", "shell", "file", "web", "other", "unknown");
    public static readonly IReadOnlySet<string> ToolPhases = Set("pre-execute", "post-execute", "observed", "unknown");
    public static readonly IReadOnlySet<string> ToolOutcomes = Set("allow", "deny", "error", "warn", "continue", "not-executed", "unknown");
    public static readonly IReadOnlySet<string> ToolStatuses = Set("pending", "ok", "success", "error", "denied", "timeout", "cancelled", "interrupted", "unknown");
    public static readonly IReadOnlySet<string> ToolSources = Set("orleans-authority", "fail-closed", "observation-spool", "unknown");
    public static readonly IReadOnlySet<string> FinalOutcomes = Set("text", "stop", "length", "tool_calls", "cancelled", "error", "unknown");
    public static readonly IReadOnlySet<string> DecisionOutcomes = Set("allow", "deny", "warn", "continue", "not-executed", "unknown", "error", "not_evaluated");
    public static readonly IReadOnlySet<string> FindingSeverities = Set("info", "low", "medium", "high", "critical", "warn", "error");
    public static readonly IReadOnlySet<string> FindingStatuses = Set("open", "resolved", "suppressed", "not-evaluated");
    public static readonly IReadOnlySet<string> FindingVerdicts = Set("hit", "no_hit", "not_evaluated", "suppressed", "error", "shadow_hit");

    public static IReadOnlySet<string> Set(params string[] values) => new HashSet<string>(values, StringComparer.Ordinal);

    public static string NormalizeTurnStatus(string? status)
    {
        return status switch
        {
            "started" => "open",
            "completed" => "closed",
            _ => status ?? "unknown"
        };
    }

    public static string NormalizeToolStatus(ToolCallFact fact)
    {
        if (!string.IsNullOrWhiteSpace(fact.Status)) return fact.Status!;
        return fact.Outcome switch
        {
            "error" => "error",
            "deny" => "denied",
            "allow" => "ok",
            "warn" => "ok",
            "not-executed" => "interrupted",
            _ => "unknown"
        };
    }

    public static string NormalizeToolOutcome(ToolCallFact fact)
    {
        if (!string.IsNullOrWhiteSpace(fact.Outcome)) return fact.Outcome!;
        return fact.Status switch
        {
            "error" => "error",
            "denied" => "deny",
            "ok" or "success" => "allow",
            "timeout" => "error",
            "cancelled" or "interrupted" => "not-executed",
            _ => "unknown"
        };
    }
}

public sealed record SourceWatermark
{
    public long LastAppliedSourceSeq { get; init; }
    public int Generation { get; init; }
}

public sealed record ActorRef
{
    public string? Kind { get; init; }
    public string? Id { get; init; }
    public string? Role { get; init; }
    public long? LeaderEpoch { get; init; }
}

public sealed record TokenUsage
{
    public long? InputTokens { get; init; }
    public long? OutputTokens { get; init; }
    public long? CacheRead { get; init; }
    public long? CacheWrite { get; init; }
    public long? Reasoning { get; init; }
    public List<string> NullReasons { get; init; } = new();
}

public sealed record TurnTiming
{
    public long? WallMs { get; init; }
    public long? FirstTokenMs { get; init; }
    public long? ModelMs { get; init; }
}

public sealed record ToolTiming
{
    public long? WallMs { get; init; }
    public long? QueueMs { get; init; }
    public long? ExecuteMs { get; init; }
}

public sealed record CoopContext
{
    public bool? Enabled { get; init; }
    public long? ExpiresAtMs { get; init; }
    public string? Status { get; init; }
}

public sealed record ParamFact
{
    public string Name { get; init; } = string.Empty;
    public JsonElement? Value { get; init; }
    public string? PolicyRevision { get; init; }
    public string? ExtractorVersion { get; init; }
    public bool Redacted { get; init; }
}

public sealed record BoardExecutor
{
    public string? Kind { get; init; }
    public string? Who { get; init; }
    public bool Present { get; init; }
}

public sealed record BoardWorkNode
{
    public string TaskId { get; init; } = string.Empty;
    public string? Kind { get; init; }
    public bool IsWorkNode { get; init; }
    public string? Status { get; init; }
    public List<string> StageStatuses { get; init; } = new();
    public bool Settled { get; init; }
    public bool Delayed { get; init; }
    public bool Blocked { get; init; }
    public List<string> WaitFor { get; init; } = new();
    public BoardExecutor? Executor { get; init; }
    public string? Agent { get; init; }
}

public sealed record BoardInconsistency
{
    public string Code { get; init; } = string.Empty;
    public int Count { get; init; }
    public List<string> Ids { get; init; } = new();
}

public sealed record RosterMember
{
    public string? MemberId { get; init; }
    public string Name { get; init; } = string.Empty;
    public string? Role { get; init; }
    public string? Status { get; init; }
    public bool Running { get; init; }
}

public sealed record ContextFlags
{
    public bool? AuthorityInitialized { get; init; }
    public bool? AuthorityAvailable { get; init; }
    public string? AuthorityStatus { get; init; }
    public string? Incarnation { get; init; }
    public string? LeaderSessionId { get; init; }
    public bool? CommanderEnabled { get; init; }
    public bool? CoopEnabled { get; init; }
    public long? CoopExpiresAtMs { get; init; }
    public string? ToolsRevision { get; init; }
    public string? ConfigPolicyRevision { get; init; }
    public string? RuleSetRevision { get; init; }
    public long? AuthoritySeq { get; init; }
    public long? LeaderEpoch { get; init; }
    public string? PolicyRevision { get; init; }
    public Dictionary<string, JsonElement>? Extra { get; init; }
}

public abstract record FactBase
{
    public string FactId { get; init; } = string.Empty;
    [JsonPropertyName("type")]
    public abstract string Type { get; }
    public string SchemaVersion { get; init; } = AuditVersions.SchemaVersion;
    public long OccurredAtMs { get; init; }
    public long? RecordedAtMs { get; init; }
    public string? TeamId { get; init; }
    public string? SessionId { get; init; }
    public string? TurnId { get; init; }
    public string? ToolCallId { get; init; }
    public string? DecisionId { get; init; }
    public string? CommandId { get; init; }
    public string? EventId { get; init; }
    public string? CorrelationId { get; init; }
    public string? CausationId { get; init; }
    public string? TraceId { get; init; }
    public ActorRef? Actor { get; init; }
    public string? ActorKind { get; init; }
    public string? ActorRole { get; init; }
    public long? SourceSeq { get; init; }
    public JsonElement? RawArgsDiagnostics { get; init; }
    public string? LocalTranscriptRef { get; init; }
    public string? RawOutputRef { get; init; }
    public string? DiagnosticBlobRef { get; init; }
    public JsonElement? RuleSpecificTypedParams { get; init; }
}

public sealed record SessionFact : FactBase
{
    [JsonPropertyName("type")] public override string Type => nameof(SessionFact);
    public string Preset { get; init; } = string.Empty;
    public string Status { get; init; } = "unknown";
    public SourceWatermark? SourceWatermark { get; init; }
    public string? RootSessionId { get; init; }
    public string? ParentSessionId { get; init; }
    public string? MemberId { get; init; }
    public string? RoleHint { get; init; }
    public long? StartedAtMs { get; init; }
    public long? EndedAtMs { get; init; }
    public long? LastSeenAtMs { get; init; }
    public JsonElement? ProviderInfo { get; init; }
}

public sealed record TurnFact : FactBase
{
    [JsonPropertyName("type")] public override string Type => nameof(TurnFact);
    public long? SessionTurnNo { get; init; }
    public long? StartedAtMs { get; init; }
    public long? EndedAtMs { get; init; }
    public long? DurationMs { get; init; }
    public string? RoleAtStart { get; init; }
    public string Status { get; init; } = "unknown";
    public SourceWatermark? SourceWatermark { get; init; }
    public string SourceKind { get; init; } = "unknown";
    public List<string> SelfIds { get; init; } = new();
    public string? SelfSessionId { get; init; }
    public string? SelfMemberId { get; init; }
    public long? LeaderEpochAtStart { get; init; }
    public string? Provider { get; init; }
    public string? Model { get; init; }
    public TokenUsage? Usage { get; init; }
    public TurnTiming? Timing { get; init; }
    public int? StepCount { get; init; }
    public int? ToolCallCount { get; init; }
    public int? ErrorCount { get; init; }
    public string? FinalOutcome { get; init; }
}

public sealed record ToolCallFact : FactBase
{
    [JsonPropertyName("type")] public override string Type => nameof(ToolCallFact);
    public string ToolName { get; init; } = string.Empty;
    public string ToolCategory { get; init; } = "unknown";
    public string? Status { get; init; }
    public string Outcome { get; init; } = "unknown";
    public string Phase { get; init; } = "unknown";
    public long? StartedAtMs { get; init; }
    public long? EndedAtMs { get; init; }
    public long? DurationMs { get; init; }
    public int? Attempts { get; init; }
    public string? ErrorCode { get; init; }
    public long? LeaderEpoch { get; init; }
    public int? StepNo { get; init; }
    public long? ResultSizeBytes { get; init; }
    public bool? ResultTruncated { get; init; }
    public int? ResultItemCount { get; init; }
    public int? TruncatedCount { get; init; }
    public string? SummaryHash { get; init; }
    public List<ParamFact>? ParamFacts { get; init; }
    public ToolTiming? Timing { get; init; }
    public string? Source { get; init; }
    public bool? TeamReply { get; init; }
    public string? TargetSessionId { get; init; }
}

public sealed record DecisionRecord : FactBase
{
    [JsonPropertyName("type")] public override string Type => nameof(DecisionRecord);
    public string RecordId { get; init; } = string.Empty;
    public string Outcome { get; init; } = "unknown";
    public string? PolicyOutcome { get; init; }
    public long DecidedAtMs { get; init; }
    public long? LatencyMs { get; init; }
    public string? HookName { get; init; }
    public string? HookKind { get; init; }
    public string? HookVersion { get; init; }
    public string? Channel { get; init; }
    public string? PolicyRevision { get; init; }
    public string? ConfigRevision { get; init; }
    public long? AuthoritySeq { get; init; }
    public long? LeaderEpoch { get; init; }
    public string? Role { get; init; }
    public string? Commander { get; init; }
    public string? ToolsRevision { get; init; }
    public string? RuleSetRevision { get; init; }
    public string? RuleId { get; init; }
    public string? RuleVersion { get; init; }
    public string? ReasonCode { get; init; }
    public string? MessageCode { get; init; }
    public string? TemplateId { get; init; }
    public string? TemplateRevision { get; init; }
    public Dictionary<string, JsonElement>? TypedParams { get; init; }
    public JsonElement? Subject { get; init; }
    public List<string> EvidenceRefs { get; init; } = new();
    public List<string> ResolvedActions { get; init; } = new();
    public ContextFlags? ContextFlags { get; init; }
    public bool? Retryable { get; init; }
    public string? ApplicationId { get; init; }
}

public sealed record AuditFinding
{
    public string FindingId { get; init; } = string.Empty;
    [JsonPropertyName("type")]
    public string Type { get; init; } = nameof(AuditFinding);
    public string SchemaVersion { get; init; } = AuditVersions.SchemaVersion;
    public long OccurredAtMs { get; init; }
    public long? RecordedAtMs { get; init; }
    public string? TeamId { get; init; }
    public string? SessionId { get; init; }
    public string? TurnId { get; init; }
    public string? ToolCallId { get; init; }
    public string? DecisionId { get; init; }
    public string? CommandId { get; init; }
    public string? EventId { get; init; }
    public string RuleId { get; init; } = string.Empty;
    public string RuleVersion { get; init; } = string.Empty;
    public string RuleSchemaVersion { get; init; } = "1.0.0";
    public string? PolicyRevision { get; init; }
    public string Severity { get; init; } = "info";
    public string Status { get; init; } = "open";
    public string Verdict { get; init; } = "hit";
    public bool Shadow { get; init; }
    public string? Effect { get; init; }
    public string? ReasonCode { get; init; }
    public JsonElement? Subject { get; init; }
    public List<string> EvidenceRefs { get; init; } = new();
    public Dictionary<string, JsonElement>? TypedParams { get; init; }
    public string? MessageCode { get; init; }
    public string? TemplateId { get; init; }
    public string? DedupeKey { get; init; }
    public string? CorrelationId { get; init; }
    public string? CausationId { get; init; }
    public string? TraceId { get; init; }
    public string? GroupKey { get; init; }
    public FindingWindow? Window { get; init; }
    public FindingMeasurement? Measured { get; init; }
    public int? ConsecutiveCount { get; init; }
    public List<string> SampleIds { get; init; } = new();
    public string? Suppression { get; init; }
    public string? DiagnosticCode { get; init; }
    public long CreatedAtMs { get; init; }
}

public sealed record FindingWindow
{
    public long? FromMs { get; init; }
    public long? ToMs { get; init; }
    public long? DurationMs { get; init; }
    public string? Select { get; init; }
    public long? SeqSpan { get; init; }
}

public sealed record FindingMeasurement
{
    public string? Aggregate { get; init; }
    public decimal? Value { get; init; }
    public string? Unit { get; init; }
    public string? Comparator { get; init; }
    public decimal? Threshold { get; init; }
    public decimal? BasisPoints { get; init; }
    public bool ThresholdMet { get; init; }
}

public sealed record BoardFact : FactBase
{
    [JsonPropertyName("type")] public override string Type => nameof(BoardFact);
    public long ObservedAtMs { get; init; }
    public long TreeRev { get; init; }
    public List<BoardWorkNode> WorkNodes { get; init; } = new();
    public List<BoardInconsistency> Inconsistencies { get; init; } = new();
    public bool Complete { get; init; } = true;
}

public sealed record TeamRosterFact : FactBase
{
    [JsonPropertyName("type")] public override string Type => nameof(TeamRosterFact);
    public long ObservedAtMs { get; init; }
    public bool Available { get; init; }
    public string? Reason { get; init; }
    public List<RosterMember> Members { get; init; } = new();
    public List<string> RunningNames { get; init; } = new();
}

public sealed record PatrolFact : FactBase
{
    [JsonPropertyName("type")] public override string Type => nameof(PatrolFact);
    public long ObservedAtMs { get; init; }
    public bool? Want { get; init; }
    public bool? Own { get; init; }
    public bool? OwnPaused { get; init; }
    public bool? BoardOpen { get; init; }
    public string? Reason { get; init; }
    public string? SnapshotId { get; init; }
}

public sealed record DiscussionFact : FactBase
{
    [JsonPropertyName("type")] public override string Type => nameof(DiscussionFact);
    public long ObservedAtMs { get; init; }
    public bool Available { get; init; } = true;
    public string? Reason { get; init; }
    public bool HasActiveRound { get; init; }
    public int Round { get; init; }
    public int Revision { get; init; }
    public int Total { get; init; }
    public int Pending { get; init; }
    public int Answered { get; init; }
    public int AwaitingLeader { get; init; }
    public Dictionary<string, long>? Counts { get; init; }
    public string? Status { get; init; }
}

public sealed record AuthorityContextFact : FactBase
{
    [JsonPropertyName("type")] public override string Type => nameof(AuthorityContextFact);
    public long? ObservedAtMs { get; init; }
    public bool? Initialized { get; init; }
    public bool? Available { get; init; }
    public string? Status { get; init; }
    public string? Incarnation { get; init; }
    public long AuthoritySeq { get; init; }
    public long LeaderEpoch { get; init; }
    public string Role { get; init; } = "unknown";
    public string? ActorSessionId { get; init; }
    public string? LeaderSessionId { get; init; }
    public string ConfigRevision { get; init; } = string.Empty;
    public string ToolsRevision { get; init; } = string.Empty;
    public string PolicyRevision { get; init; } = string.Empty;
    public string RuleSetRevision { get; init; } = string.Empty;
    public string? Commander { get; init; }
    public bool? CommanderEnabled { get; init; }
    public CoopContext? Coop { get; init; }
    public bool? CoopEnabled { get; init; }
    public long? CoopExpiresAtMs { get; init; }
    public Dictionary<string, JsonElement>? Facets { get; init; }
    public string? WhitelistRevision { get; init; }
}

public sealed record DomainFactDraft
{
    public string FactId { get; init; } = string.Empty;
    public string EventId { get; init; } = string.Empty;
    public string TeamId { get; init; } = string.Empty;
    public string EventType { get; init; } = string.Empty;
    public string TypeVersion { get; init; } = "1.0.0";
    public long AtMs { get; init; }
    public long OccurredAtMs { get; init; }
    public long? RecordedAtMs { get; init; }
    public ActorRef? Actor { get; init; }
    public string SchemaVersion { get; init; } = AuditVersions.SchemaVersion;
    public string SchemaVersionOfEvent { get; init; } = "1.0.0";
    public string? CommandId { get; init; }
    public string? CorrelationId { get; init; }
    public string? CausationId { get; init; }
    public string? TraceId { get; init; }
    public long? SourceLocalSeq { get; init; }
    public JsonElement? Payload { get; init; }

    public DomainFact ToFact(long feedSeq, long recordedAtMs, string payloadSchemaVersion = "1.0.0")
    {
        if (feedSeq < 1) throw new ArgumentOutOfRangeException(nameof(feedSeq), "feedSeq must be >= 1 after ingest");
        return new DomainFact
        {
            FactId = FactId,
            EventId = EventId,
            TeamId = TeamId,
            EventType = EventType,
            TypeVersion = TypeVersion,
            AtMs = AtMs,
            OccurredAtMs = OccurredAtMs,
            RecordedAtMs = recordedAtMs,
            FeedSeq = feedSeq,
            Actor = Actor,
            SchemaVersion = SchemaVersion,
            SchemaVersionOfEvent = SchemaVersionOfEvent,
            CommandId = CommandId,
            CorrelationId = CorrelationId,
            CausationId = CausationId,
            TraceId = TraceId,
            SourceLocalSeq = SourceLocalSeq,
            Payload = Payload,
            PayloadSchemaVersion = payloadSchemaVersion
        };
    }
}

public sealed record DomainFact : FactBase
{
    [JsonPropertyName("type")] public override string Type => nameof(DomainFact);
    public string EventType { get; init; } = string.Empty;
    public string TypeVersion { get; init; } = "1.0.0";
    public string SchemaVersionOfEvent { get; init; } = "1.0.0";
    public long AtMs { get; init; }
    public long FeedSeq { get; init; }
    public string PayloadSchemaVersion { get; init; } = "1.0.0";
    public JsonElement? Payload { get; init; }
    public long? SourceLocalSeq { get; init; }
}

public static class FactJson
{
    public static FactBase ParseFact(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return ParseFact(doc.RootElement);
    }

    public static FactBase ParseFact(JsonElement element)
    {
        var type = element.TryGetProperty("type", out var t) ? t.GetString() : null;
        FactBase fact = type switch
        {
            nameof(SessionFact) => element.Deserialize<SessionFact>(AuditJson.InternalOptions)!,
            nameof(TurnFact) => element.Deserialize<TurnFact>(AuditJson.InternalOptions)!,
            nameof(ToolCallFact) => element.Deserialize<ToolCallFact>(AuditJson.InternalOptions)!,
            nameof(DecisionRecord) => element.Deserialize<DecisionRecord>(AuditJson.InternalOptions)!,
            nameof(BoardFact) => element.Deserialize<BoardFact>(AuditJson.InternalOptions)!,
            nameof(TeamRosterFact) => element.Deserialize<TeamRosterFact>(AuditJson.InternalOptions)!,
            nameof(PatrolFact) => element.Deserialize<PatrolFact>(AuditJson.InternalOptions)!,
            nameof(DiscussionFact) => element.Deserialize<DiscussionFact>(AuditJson.InternalOptions)!,
            nameof(AuthorityContextFact) => element.Deserialize<AuthorityContextFact>(AuditJson.InternalOptions)!,
            nameof(DomainFact) => element.Deserialize<DomainFact>(AuditJson.InternalOptions)!,
            _ => throw new AuditValidationException($"unknown fact type '{type ?? "<missing>"}'")
        };
        if (fact is DecisionRecord decision && decision.DecidedAtMs > 0 && decision.OccurredAtMs == 0)
        {
            decision = decision with { OccurredAtMs = decision.DecidedAtMs };
        }
        if (fact is DomainFact domain && domain.OccurredAtMs == 0 && domain.AtMs > 0)
        {
            fact = domain with { OccurredAtMs = domain.AtMs };
        }
        if (fact.OccurredAtMs == 0 && fact.RecordedAtMs is null && element.TryGetProperty("atMs", out var at) && at.TryGetInt64(out var atMs))
        {
            fact = fact with { OccurredAtMs = atMs };
        }
        return fact;
    }
}

public sealed class AuditValidationException : Exception
{
    public IReadOnlyList<string> Errors { get; }
    public AuditValidationException(string error) : base(error) { Errors = new[] { error }; }
    public AuditValidationException(IEnumerable<string> errors) : base(string.Join("; ", errors)) { Errors = errors.ToArray(); }
}
