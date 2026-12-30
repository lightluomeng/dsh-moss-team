using System.Text.Json;

namespace DshMossTeam.Audit;

public enum FieldType
{
    String,
    Bool,
    Int64,
    Number,
    Enum,
    Array,
    Object,
    Json
}

public enum FieldUnit
{
    None,
    UnixEpochMs,
    DurationMs,
    Bytes,
    Count,
    RatioBp,
    PercentBp,
    Sequence
}

public sealed record FieldDescriptor(
    string FactType,
    string Path,
    FieldType Type,
    FieldUnit Unit = FieldUnit.None,
    bool Nullable = false,
    IReadOnlySet<string>? EnumValues = null,
    bool IsCollection = false,
    string? ElementType = null,
    string? Description = null,
    string SinceSchema = AuditVersions.SchemaVersion);

public sealed record FactValidationError(string Code, string Pointer, string Message);

public sealed record FactValidationResult(bool Valid, IReadOnlyList<FactValidationError> Errors);

public static class FieldRegistry
{
    private static readonly Dictionary<(string FactType, string Parent), Dictionary<string, FieldDescriptor>> Elements = BuildElements();
    private static readonly Dictionary<string, Dictionary<string, FieldDescriptor>> Registry = Build();
    private static readonly Dictionary<string, HashSet<string>> Required = BuildRequired();

    public static IReadOnlyCollection<string> FactTypes => Registry.Keys.OrderBy(x => x, StringComparer.Ordinal).ToArray();

    public static IReadOnlyCollection<FieldDescriptor> FieldsOf(string factType)
    {
        return Registry.TryGetValue(factType, out var fields) ? fields.Values.OrderBy(f => f.Path, StringComparer.Ordinal).ToArray() : Array.Empty<FieldDescriptor>();
    }

    public static bool TryGet(string factType, string path, out FieldDescriptor descriptor)
    {
        if (Registry.TryGetValue(factType, out var fields) && fields.TryGetValue(path, out descriptor!)) return true;
        if (factType == nameof(DomainFact) && path.StartsWith("payload.", StringComparison.Ordinal))
        {
            var name = path["payload.".Length..];
            if (DomainEventRegistry.AllFieldNames.Contains(name, StringComparer.Ordinal))
            {
                descriptor = new FieldDescriptor(nameof(DomainFact), path, FieldType.Json, Description: "typed domain payload field (per eventType registry)");
                return true;
            }
        }
        if ((factType == nameof(ToolCallFact) || factType == nameof(DecisionRecord) || factType == nameof(AuthorityContextFact)) &&
            path.StartsWith("facets.", StringComparison.Ordinal))
        {
            descriptor = new FieldDescriptor(factType, path, FieldType.Json, Description: "authority facet value");
            return true;
        }
        descriptor = null!;
        return false;
    }

    public static bool TryGetElementField(string parent, string elementField, out FieldDescriptor descriptor)
    {
        descriptor = null!;
        return Elements.TryGetValue(("*", parent), out var any) && any.TryGetValue(elementField, out descriptor!);
    }

    public static IReadOnlyList<string> AvailableFields(string factType)
    {
        return TryGetFields(factType)?.Keys.OrderBy(x => x, StringComparer.Ordinal).ToArray() ?? Array.Empty<string>();
    }

    private static Dictionary<string, FieldDescriptor>? TryGetFields(string factType)
    {
        return Registry.TryGetValue(factType, out var fields) ? fields : null;
    }

    private static readonly HashSet<string> DomainPayloadFields = new(StringComparer.Ordinal)
    {
        "taskId", "parentId", "title", "kind", "status", "stage", "flow", "weight", "blocked", "waitFor",
        "ownerRole", "ownerPresent", "reviewed", "done", "reason", "archived", "memberId", "memberName",
        "round", "revision", "total", "pending", "answered", "awaitingLeader", "questionId", "optionId",
        "attachmentId", "tag", "scheduleId", "enabled", "commanderEnabled", "coopEnabled", "policyRevision",
        "ruleSetRevision", "toolsRevision", "configRevision", "sessionId", "actorRole", "toolName"
    };

    public static FactValidationResult ValidateFact(FactBase fact)
    {
        var errors = new List<FactValidationError>();
        if (!Registry.ContainsKey(fact.Type))
        {
            errors.Add(new("unknown-fact-type", "/type", $"unknown fact type '{fact.Type}'"));
            return new(false, errors);
        }
        if (fact.SchemaVersion != AuditVersions.SchemaVersion)
        {
            errors.Add(new("schema-version", "/schemaVersion", $"unsupported schemaVersion '{fact.SchemaVersion}'"));
        }
        if (fact.OccurredAtMs < 0) errors.Add(new("invalid-time", "/occurredAtMs", "occurredAtMs must be >= 0"));
        if (fact.RecordedAtMs is < 0) errors.Add(new("invalid-time", "/recordedAtMs", "recordedAtMs must be >= 0"));
        foreach (var required in Required[fact.Type])
        {
            if (!HasRequiredValue(fact, required))
            {
                errors.Add(new("missing-required", "/" + required, $"required field '{required}' is missing or empty"));
            }
        }
        switch (fact)
        {
            case SessionFact s:
                if (!AuditVocabulary.ActorKinds.Contains(s.ActorKind ?? string.Empty)) errors.Add(new("invalid-enum", "/actorKind", $"unknown actorKind '{s.ActorKind}'"));
                if (!AuditVocabulary.SessionStatuses.Contains(s.Status)) errors.Add(new("invalid-enum", "/status", $"unknown session status '{s.Status}'"));
                if (s.StartedAtMs is < 0 || s.EndedAtMs is < 0 || s.LastSeenAtMs is < 0) errors.Add(new("invalid-time", "/startedAtMs", "timestamps must be >= 0"));
                break;
            case TurnFact t:
                if (!AuditVocabulary.TurnStatuses.Contains(t.Status)) errors.Add(new("invalid-enum", "/status", $"unknown turn status '{t.Status}'"));
                if (!AuditVocabulary.SourceKinds.Contains(t.SourceKind)) errors.Add(new("invalid-enum", "/sourceKind", $"unknown sourceKind '{t.SourceKind}'"));
                if (t.RoleAtStart != null && !AuditVocabulary.TurnRoles.Contains(t.RoleAtStart)) errors.Add(new("invalid-enum", "/roleAtStart", $"unknown roleAtStart '{t.RoleAtStart}'"));
                if (t.DurationMs is < 0) errors.Add(new("invalid-unit", "/durationMs", "durationMs must be >= 0"));
                if (t.FinalOutcome != null && !AuditVocabulary.FinalOutcomes.Contains(t.FinalOutcome)) errors.Add(new("invalid-enum", "/finalOutcome", $"unknown finalOutcome '{t.FinalOutcome}'"));
                foreach (var name in new[] { "inputTokens", "outputTokens", "cacheRead", "cacheWrite", "reasoning" })
                {
                    var value = name switch { "inputTokens" => t.Usage?.InputTokens, "outputTokens" => t.Usage?.OutputTokens, "cacheRead" => t.Usage?.CacheRead, "cacheWrite" => t.Usage?.CacheWrite, _ => t.Usage?.Reasoning };
                    if (value is < 0) errors.Add(new("invalid-unit", "/usage/" + name, "token counts must be >= 0"));
                }
                break;
            case ToolCallFact c:
                if (!AuditVocabulary.ToolCategories.Contains(c.ToolCategory)) errors.Add(new("invalid-enum", "/toolCategory", $"unknown toolCategory '{c.ToolCategory}'"));
                if (!AuditVocabulary.ToolPhases.Contains(c.Phase)) errors.Add(new("invalid-enum", "/phase", $"unknown phase '{c.Phase}'"));
                if (!AuditVocabulary.ToolOutcomes.Contains(c.Outcome)) errors.Add(new("invalid-enum", "/outcome", $"unknown outcome '{c.Outcome}'"));
                if (c.Status != null && !AuditVocabulary.ToolStatuses.Contains(c.Status)) errors.Add(new("invalid-enum", "/status", $"unknown tool status '{c.Status}'"));
                if (c.Attempts is < 1) errors.Add(new("invalid-unit", "/attempts", "attempts must be >= 1"));
                if (c.DurationMs is < 0 || c.ResultSizeBytes is < 0 || c.TruncatedCount is < 0) errors.Add(new("invalid-unit", "/durationMs", "numeric counters must be >= 0"));
                break;
            case DecisionRecord d:
                if (!AuditVocabulary.DecisionOutcomes.Contains(d.Outcome)) errors.Add(new("invalid-enum", "/outcome", $"unknown decision outcome '{d.Outcome}'"));
                if (d.DecidedAtMs < 0) errors.Add(new("invalid-time", "/decidedAtMs", "decidedAtMs must be >= 0"));
                if (d.AuthoritySeq is < 0 || d.LeaderEpoch is < 0) errors.Add(new("invalid-unit", "/authoritySeq", "authoritySeq/leaderEpoch must be >= 0"));
                break;
            case AuthorityContextFact a:
                if (!string.IsNullOrWhiteSpace(a.Role) && !AuditVocabulary.Roles.Contains(a.Role)) errors.Add(new("invalid-enum", "/role", $"unknown role '{a.Role}'"));
                if (a.AuthoritySeq < 0 || a.LeaderEpoch < 0) errors.Add(new("invalid-unit", "/authoritySeq", "authoritySeq/leaderEpoch must be >= 0"));
                break;
            case BoardFact b:
                if (b.TreeRev < 0) errors.Add(new("invalid-unit", "/treeRev", "treeRev must be >= 0"));
                break;
            case DiscussionFact u:
                if (u.Pending < 0 || u.AwaitingLeader < 0 || u.Total < 0 || u.Answered < 0) errors.Add(new("invalid-unit", "/pending", "counts must be >= 0"));
                break;
            case DomainFact f:
                if (f.FeedSeq < 1) errors.Add(new("missing-required", "/feedSeq", "DomainFact feedSeq is required and must be >= 1"));
                if (f.RecordedAtMs is null) errors.Add(new("missing-required", "/recordedAtMs", "DomainFact recordedAtMs is required"));
                if (!DomainEventRegistry.TryGet(f.EventType, out _)) errors.Add(new("invalid-domain-event-type", "/eventType", $"unknown domain eventType '{f.EventType}'"));
                errors.AddRange(DomainEventRegistry.ValidatePayload(f.EventType, f.Payload));
                break;
        }
        return new(errors.Count == 0, errors);
    }

    public static FactValidationResult ValidateFinding(AuditFinding finding)
    {
        var errors = new List<FactValidationError>();
        if (string.IsNullOrWhiteSpace(finding.FindingId)) errors.Add(new("missing-required", "/findingId", "findingId required"));
        if (finding.Type != nameof(AuditFinding)) errors.Add(new("invalid-fact-type", "/type", "type must be AuditFinding"));
        if (finding.SchemaVersion != AuditVersions.SchemaVersion) errors.Add(new("schema-version", "/schemaVersion", "unsupported schema version"));
        if (finding.OccurredAtMs <= 0) errors.Add(new("missing-required", "/occurredAtMs", "occurredAtMs must be a positive UTC epoch ms"));
        if (string.IsNullOrWhiteSpace(finding.RuleId)) errors.Add(new("missing-required", "/ruleId", "ruleId required"));
        if (string.IsNullOrWhiteSpace(finding.RuleVersion)) errors.Add(new("missing-required", "/ruleVersion", "ruleVersion required"));
        if (!S0FindingSeverities.Contains(finding.Severity ?? string.Empty)) errors.Add(new("invalid-enum", "/severity", $"unknown severity '{finding.Severity}'"));
        if (!AuditVocabulary.FindingStatuses.Contains(finding.Status)) errors.Add(new("invalid-enum", "/status", $"unknown status '{finding.Status}'"));
        if (!AuditVocabulary.FindingVerdicts.Contains(finding.Verdict)) errors.Add(new("invalid-enum", "/verdict", $"unknown verdict '{finding.Verdict}'"));
        if (!finding.Subject.HasValue || finding.Subject.Value.ValueKind != JsonValueKind.Object) errors.Add(new("missing-required", "/subject", "subject must be an object"));
        if (finding.EvidenceRefs is null) errors.Add(new("missing-required", "/evidenceRefs", "evidenceRefs must be an array"));
        else
        {
            if (finding.EvidenceRefs.Count > 64) errors.Add(new("limit-exceeded", "/evidenceRefs", "evidenceRefs exceeds 64"));
            if (finding.EvidenceRefs.Any(string.IsNullOrWhiteSpace)) errors.Add(new("invalid-type", "/evidenceRefs", "evidenceRefs items must be non-empty strings"));
        }
        if (finding.RecordedAtMs is < 0) errors.Add(new("invalid-time", "/recordedAtMs", "recordedAtMs must be >= 0"));
        if (finding.TeamId is not null && finding.TeamId.Length == 0) errors.Add(new("invalid-type", "/teamId", "teamId must not be empty when present"));
        if (finding.SessionId is not null && finding.SessionId.Length == 0) errors.Add(new("invalid-type", "/sessionId", "sessionId must not be empty when present"));
        return new(errors.Count == 0, errors);
    }

    private static readonly IReadOnlySet<string> S0FindingSeverities = new HashSet<string>(new[] { "info", "low", "medium", "high", "critical" }, StringComparer.Ordinal);

    public static bool IsDomainEventType(string? eventType)
    {
        return !string.IsNullOrWhiteSpace(eventType) && DomainEventRegistry.TryGet(eventType!, out _);
    }

    public static FactValidationResult ValidateDraft(DomainFactDraft draft)
    {
        var errors = new List<FactValidationError>();
        if (string.IsNullOrWhiteSpace(draft.FactId)) errors.Add(new("missing-required", "/factId", "factId required"));
        if (string.IsNullOrWhiteSpace(draft.EventId)) errors.Add(new("missing-required", "/eventId", "eventId required"));
        if (string.IsNullOrWhiteSpace(draft.TeamId)) errors.Add(new("missing-required", "/teamId", "teamId required"));
        if (draft.SchemaVersion != AuditVersions.SchemaVersion) errors.Add(new("schema-version", "/schemaVersion", "unsupported schemaVersion"));
        if (string.IsNullOrWhiteSpace(draft.EventType)) errors.Add(new("missing-required", "/eventType", "eventType required"));
        else if (!DomainEventRegistry.TryGet(draft.EventType, out _)) errors.Add(new("invalid-domain-event-type", "/eventType", $"unknown domain eventType '{draft.EventType}'"));
        if (draft.AtMs < 0) errors.Add(new("invalid-time", "/atMs", "atMs must be >= 0"));
        if (draft.OccurredAtMs < 0) errors.Add(new("invalid-time", "/occurredAtMs", "occurredAtMs must be >= 0"));
        if (draft.Actor is null) errors.Add(new("missing-required", "/actor", "actor is required"));
        errors.AddRange(DomainEventRegistry.ValidatePayload(draft.EventType, draft.Payload));
        return new(errors.Count == 0, errors);
    }

    private static bool HasRequiredValue(FactBase fact, string field)
    {
        return field switch
        {
            "factId" => !string.IsNullOrWhiteSpace(fact.FactId),
            "type" => !string.IsNullOrWhiteSpace(fact.Type),
            "schemaVersion" => !string.IsNullOrWhiteSpace(fact.SchemaVersion),
            "occurredAtMs" => fact.OccurredAtMs >= 0,
            "sessionId" => !string.IsNullOrWhiteSpace(fact.SessionId),
            "preset" => fact is SessionFact s && !string.IsNullOrWhiteSpace(s.Preset),
            "actorKind" => !string.IsNullOrWhiteSpace(fact.ActorKind),
            "sourceKind" => fact is TurnFact t && !string.IsNullOrWhiteSpace(t.SourceKind),
            "selfIds" => fact is TurnFact t && t.SelfIds.Count > 0,
            "toolCallId" => fact is ToolCallFact c && !string.IsNullOrWhiteSpace(c.ToolCallId),
            "toolName" => fact is ToolCallFact c && !string.IsNullOrWhiteSpace(c.ToolName),
            "toolCategory" => fact is ToolCallFact c && !string.IsNullOrWhiteSpace(c.ToolCategory),
            "phase" => fact is ToolCallFact c && !string.IsNullOrWhiteSpace(c.Phase),
            "outcome" => fact is ToolCallFact c ? !string.IsNullOrWhiteSpace(c.Outcome) : fact is DecisionRecord d && !string.IsNullOrWhiteSpace(d.Outcome),
            "recordId" => fact is DecisionRecord d && !string.IsNullOrWhiteSpace(d.RecordId),
            "decidedAtMs" => fact is DecisionRecord d && d.DecidedAtMs >= 0,
            "decisionId" => fact is DecisionRecord d && !string.IsNullOrWhiteSpace(d.DecisionId),
            "authoritySeq" => fact is AuthorityContextFact a ? a.AuthoritySeq >= 0 : fact is DecisionRecord da && da.AuthoritySeq.HasValue,
            "leaderEpoch" => fact is AuthorityContextFact a ? a.LeaderEpoch >= 0 : fact is DecisionRecord dl && dl.LeaderEpoch.HasValue,
            "role" => fact is AuthorityContextFact a && !string.IsNullOrWhiteSpace(a.Role),
            "configRevision" => fact is AuthorityContextFact a && !string.IsNullOrWhiteSpace(a.ConfigRevision),
            "toolsRevision" => fact is AuthorityContextFact a && !string.IsNullOrWhiteSpace(a.ToolsRevision),
            "policyRevision" => fact is AuthorityContextFact a && !string.IsNullOrWhiteSpace(a.PolicyRevision),
            "ruleSetRevision" => fact is AuthorityContextFact a && !string.IsNullOrWhiteSpace(a.RuleSetRevision),
            "teamId" => !string.IsNullOrWhiteSpace(fact.TeamId),
            "treeRev" => fact is BoardFact b && b.TreeRev >= 0,
            "workNodes" => fact is BoardFact,
            "inconsistencies" => fact is BoardFact b && b.Inconsistencies != null,
            "available" => fact is TeamRosterFact r ? r.Available || r.Reason != null : fact is DiscussionFact,
            "members" => fact is TeamRosterFact,
            "runningNames" => fact is TeamRosterFact,
            "want" => fact is PatrolFact,
            "own" => fact is PatrolFact,
            "ownPaused" => fact is PatrolFact,
            "boardOpen" => fact is PatrolFact,
            "counts" => fact is DiscussionFact,
            "pending" => fact is DiscussionFact d && d.Pending >= 0,
            "awaitingLeader" => fact is DiscussionFact d && d.AwaitingLeader >= 0,
            "eventType" => fact is DomainFact f && !string.IsNullOrWhiteSpace(f.EventType),
            "eventId" => !string.IsNullOrWhiteSpace(fact.EventId),
            _ => true
        };
    }

    private static Dictionary<string, Dictionary<string, FieldDescriptor>> Build()
    {
        var types = new[] { nameof(SessionFact), nameof(TurnFact), nameof(ToolCallFact), nameof(DecisionRecord), nameof(BoardFact), nameof(TeamRosterFact), nameof(PatrolFact), nameof(DiscussionFact), nameof(AuthorityContextFact), nameof(DomainFact) };
        var result = new Dictionary<string, Dictionary<string, FieldDescriptor>>(StringComparer.Ordinal);
        foreach (var type in types)
        {
            var fields = new Dictionary<string, FieldDescriptor>(StringComparer.Ordinal);
            void Add(string path, FieldType kind, FieldUnit unit = FieldUnit.None, bool Nullable = false, IReadOnlySet<string>? EnumValues = null, bool IsCollection = false, string? ElementType = null)
                => fields[path] = new FieldDescriptor(type, path, kind, unit, Nullable, EnumValues, IsCollection, ElementType, null, AuditVersions.SchemaVersion);
            Add("factId", FieldType.String);
            Add("type", FieldType.String);
            Add("schemaVersion", FieldType.String);
            Add("occurredAtMs", FieldType.Int64, FieldUnit.UnixEpochMs);
            Add("recordedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs, true);
            Add("teamId", FieldType.String, Nullable: true);
            Add("sessionId", FieldType.String, Nullable: true);
            Add("turnId", FieldType.String, Nullable: true);
            Add("toolCallId", FieldType.String, Nullable: true);
            Add("decisionId", FieldType.String, Nullable: true);
            Add("commandId", FieldType.String, Nullable: true);
            Add("eventId", FieldType.String, Nullable: true);
            Add("correlationId", FieldType.String, Nullable: true);
            Add("causationId", FieldType.String, Nullable: true);
            Add("traceId", FieldType.String, Nullable: true);
            Add("sourceSeq", FieldType.Int64, FieldUnit.Sequence, true);
            Add("actor.kind", FieldType.String, Nullable: true);
            Add("actor.id", FieldType.String, Nullable: true);
            Add("actor.role", FieldType.String, Nullable: true);
            Add("actor.leaderEpoch", FieldType.Int64, FieldUnit.Count, true);
            Add("actorKind", FieldType.String, Nullable: true);
            Add("actorRole", FieldType.String, Nullable: true);
            result[type] = fields;
            Elements[("*", "selfIds")] = new() { ["value"] = new(type, "selfIds[]", FieldType.String) };
        }

        void AddField(string type, string path, FieldType kind, FieldUnit unit = FieldUnit.None, bool Nullable = false, IReadOnlySet<string>? EnumValues = null, bool IsCollection = false, string? ElementType = null)
            => result[type][path] = new FieldDescriptor(type, path, kind, unit, Nullable, EnumValues, IsCollection, ElementType, null, AuditVersions.SchemaVersion);
        var activityMs = Set("startedAtMs", "endedAtMs", "lastSeenAtMs");
        AddField(nameof(SessionFact), "preset", FieldType.String);
        AddField(nameof(SessionFact), "status", FieldType.Enum, EnumValues: AuditVocabulary.SessionStatuses);
        AddField(nameof(SessionFact), "startedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs);
        AddField(nameof(SessionFact), "endedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs, true);
        AddField(nameof(SessionFact), "lastSeenAtMs", FieldType.Int64, FieldUnit.UnixEpochMs, true);
        AddField(nameof(SessionFact), "sourceWatermark.lastAppliedSourceSeq", FieldType.Int64, FieldUnit.Sequence);
        AddField(nameof(SessionFact), "sourceWatermark.generation", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(SessionFact), "roleHint", FieldType.String, Nullable: true);
        AddField(nameof(SessionFact), "memberId", FieldType.String, Nullable: true);
        AddField(nameof(SessionFact), "rootSessionId", FieldType.String, Nullable: true);
        AddField(nameof(SessionFact), "parentSessionId", FieldType.String, Nullable: true);

        AddField(nameof(TurnFact), "sessionTurnNo", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(TurnFact), "startedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs);
        AddField(nameof(TurnFact), "endedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs, true);
        AddField(nameof(TurnFact), "durationMs", FieldType.Int64, FieldUnit.DurationMs, true);
        AddField(nameof(TurnFact), "roleAtStart", FieldType.Enum, Nullable: true, EnumValues: AuditVocabulary.TurnRoles);
        AddField(nameof(TurnFact), "status", FieldType.Enum, EnumValues: AuditVocabulary.TurnStatuses);
        AddField(nameof(TurnFact), "sourceKind", FieldType.Enum, EnumValues: AuditVocabulary.SourceKinds);
        AddField(nameof(TurnFact), "selfIds", FieldType.Array, IsCollection: true, ElementType: "string");
        AddField(nameof(TurnFact), "selfSessionId", FieldType.String, Nullable: true);
        AddField(nameof(TurnFact), "selfMemberId", FieldType.String, Nullable: true);
        AddField(nameof(TurnFact), "leaderEpochAtStart", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(TurnFact), "provider", FieldType.String, Nullable: true);
        AddField(nameof(TurnFact), "model", FieldType.String, Nullable: true);
        AddField(nameof(TurnFact), "usage.inputTokens", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(TurnFact), "usage.outputTokens", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(TurnFact), "usage.cacheRead", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(TurnFact), "usage.cacheWrite", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(TurnFact), "usage.reasoning", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(TurnFact), "usage.nullReasons", FieldType.Array, IsCollection: true, ElementType: "string");
        AddField(nameof(TurnFact), "timing.wallMs", FieldType.Int64, FieldUnit.DurationMs, true);
        AddField(nameof(TurnFact), "timing.firstTokenMs", FieldType.Int64, FieldUnit.DurationMs, true);
        AddField(nameof(TurnFact), "timing.modelMs", FieldType.Int64, FieldUnit.DurationMs, true);
        AddField(nameof(TurnFact), "stepCount", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(TurnFact), "toolCallCount", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(TurnFact), "errorCount", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(TurnFact), "finalOutcome", FieldType.Enum, Nullable: true, EnumValues: AuditVocabulary.FinalOutcomes);
        AddField(nameof(TurnFact), "sourceWatermark.lastAppliedSourceSeq", FieldType.Int64, FieldUnit.Sequence);
        AddField(nameof(TurnFact), "sourceWatermark.generation", FieldType.Int64, FieldUnit.Count);

        AddField(nameof(ToolCallFact), "toolName", FieldType.String);
        AddField(nameof(ToolCallFact), "toolCategory", FieldType.Enum, EnumValues: AuditVocabulary.ToolCategories);
        AddField(nameof(ToolCallFact), "status", FieldType.Enum, Nullable: true, EnumValues: AuditVocabulary.ToolStatuses);
        AddField(nameof(ToolCallFact), "outcome", FieldType.Enum, EnumValues: AuditVocabulary.ToolOutcomes);
        AddField(nameof(ToolCallFact), "phase", FieldType.Enum, EnumValues: AuditVocabulary.ToolPhases);
        AddField(nameof(ToolCallFact), "startedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs, true);
        AddField(nameof(ToolCallFact), "endedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs, true);
        AddField(nameof(ToolCallFact), "durationMs", FieldType.Int64, FieldUnit.DurationMs, true);
        AddField(nameof(ToolCallFact), "attempts", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(ToolCallFact), "errorCode", FieldType.String, Nullable: true);
        AddField(nameof(ToolCallFact), "leaderEpoch", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(ToolCallFact), "stepNo", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(ToolCallFact), "resultSizeBytes", FieldType.Int64, FieldUnit.Bytes, true);
        AddField(nameof(ToolCallFact), "resultTruncated", FieldType.Bool, Nullable: true);
        AddField(nameof(ToolCallFact), "resultItemCount", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(ToolCallFact), "truncatedCount", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(ToolCallFact), "summaryHash", FieldType.String, Nullable: true);
        AddField(nameof(ToolCallFact), "paramFacts", FieldType.Array, IsCollection: true, ElementType: "ParamFact");
        AddField(nameof(ToolCallFact), "timing.wallMs", FieldType.Int64, FieldUnit.DurationMs, true);
        AddField(nameof(ToolCallFact), "timing.queueMs", FieldType.Int64, FieldUnit.DurationMs, true);
        AddField(nameof(ToolCallFact), "timing.executeMs", FieldType.Int64, FieldUnit.DurationMs, true);
        AddField(nameof(ToolCallFact), "source", FieldType.Enum, Nullable: true, EnumValues: AuditVocabulary.ToolSources);
        AddField(nameof(ToolCallFact), "teamReply", FieldType.Bool, Nullable: true);
        AddField(nameof(ToolCallFact), "role", FieldType.String, Nullable: true);
        AddField(nameof(ToolCallFact), "contextFlags.coop", FieldType.Bool, Nullable: true);
        AddField(nameof(ToolCallFact), "contextFlags.commanderEnabled", FieldType.Bool, Nullable: true);
        AddField(nameof(ToolCallFact), "contextFlags.coopEnabled", FieldType.Bool, Nullable: true);
        Elements[("*", "paramFacts")] = new()
        {
            ["name"] = new(nameof(ToolCallFact), "paramFacts[].name", FieldType.String),
            ["value"] = new(nameof(ToolCallFact), "paramFacts[].value", FieldType.Json, Nullable: true),
            ["policyRevision"] = new(nameof(ToolCallFact), "paramFacts[].policyRevision", FieldType.String, Nullable: true),
            ["extractorVersion"] = new(nameof(ToolCallFact), "paramFacts[].extractorVersion", FieldType.String, Nullable: true),
            ["redacted"] = new(nameof(ToolCallFact), "paramFacts[].redacted", FieldType.Bool)
        };

        AddField(nameof(DecisionRecord), "recordId", FieldType.String);
        AddField(nameof(DecisionRecord), "outcome", FieldType.Enum, EnumValues: AuditVocabulary.DecisionOutcomes);
        AddField(nameof(DecisionRecord), "policyOutcome", FieldType.Enum, Nullable: true, EnumValues: AuditVocabulary.DecisionOutcomes);
        AddField(nameof(DecisionRecord), "decidedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs);
        AddField(nameof(DecisionRecord), "latencyMs", FieldType.Int64, FieldUnit.DurationMs, true);
        AddField(nameof(DecisionRecord), "hook.name", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "hook.kind", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "hook.version", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "channel", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "policyRevision", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "configRevision", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "authoritySeq", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(DecisionRecord), "leaderEpoch", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(DecisionRecord), "role", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "commander", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "toolsRevision", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "ruleSetRevision", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "ruleId", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "ruleVersion", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "reasonCode", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "messageCode", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "templateId", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "templateRevision", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "typedParams", FieldType.Object, Nullable: true);
        AddField(nameof(DecisionRecord), "subject", FieldType.Json, Nullable: true);
        AddField(nameof(DecisionRecord), "evidenceRefs", FieldType.Array, IsCollection: true, ElementType: "string");
        AddField(nameof(DecisionRecord), "resolvedActions", FieldType.Array, IsCollection: true, ElementType: "string");
        AddField(nameof(DecisionRecord), "contextFlags.commanderEnabled", FieldType.Bool, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.coop", FieldType.Bool, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.coopEnabled", FieldType.Bool, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.authorityInitialized", FieldType.Bool, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.authorityAvailable", FieldType.Bool, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.authorityStatus", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.incarnation", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.leaderSessionId", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.coopExpiresAtMs", FieldType.Int64, FieldUnit.UnixEpochMs, true);
        AddField(nameof(DecisionRecord), "contextFlags.toolsRevision", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.configPolicyRevision", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.ruleSetRevision", FieldType.String, Nullable: true);
        AddField(nameof(DecisionRecord), "contextFlags.authoritySeq", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(DecisionRecord), "contextFlags.leaderEpoch", FieldType.Int64, FieldUnit.Count, true);
        AddField(nameof(DecisionRecord), "retryable", FieldType.Bool, Nullable: true);
        AddField(nameof(DecisionRecord), "applicationId", FieldType.String, Nullable: true);

        AddField(nameof(AuthorityContextFact), "observedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs, true);
        AddField(nameof(AuthorityContextFact), "initialized", FieldType.Bool, Nullable: true);
        AddField(nameof(AuthorityContextFact), "available", FieldType.Bool, Nullable: true);
        AddField(nameof(AuthorityContextFact), "status", FieldType.String, Nullable: true);
        AddField(nameof(AuthorityContextFact), "incarnation", FieldType.String, Nullable: true);
        AddField(nameof(AuthorityContextFact), "authoritySeq", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(AuthorityContextFact), "leaderEpoch", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(AuthorityContextFact), "role", FieldType.Enum, EnumValues: AuditVocabulary.Roles);
        AddField(nameof(AuthorityContextFact), "actorSessionId", FieldType.String, Nullable: true);
        AddField(nameof(AuthorityContextFact), "leaderSessionId", FieldType.String, Nullable: true);
        AddField(nameof(AuthorityContextFact), "configRevision", FieldType.String);
        AddField(nameof(AuthorityContextFact), "toolsRevision", FieldType.String);
        AddField(nameof(AuthorityContextFact), "policyRevision", FieldType.String);
        AddField(nameof(AuthorityContextFact), "ruleSetRevision", FieldType.String);
        AddField(nameof(AuthorityContextFact), "commander", FieldType.String, Nullable: true);
        AddField(nameof(AuthorityContextFact), "commanderEnabled", FieldType.Bool, Nullable: true);
        AddField(nameof(AuthorityContextFact), "coop.enabled", FieldType.Bool, Nullable: true);
        AddField(nameof(AuthorityContextFact), "coop.expiresAtMs", FieldType.Int64, FieldUnit.UnixEpochMs, true);
        AddField(nameof(AuthorityContextFact), "coop.status", FieldType.String, Nullable: true);
        AddField(nameof(AuthorityContextFact), "coopEnabled", FieldType.Bool, Nullable: true);
        AddField(nameof(AuthorityContextFact), "coopExpiresAtMs", FieldType.Int64, FieldUnit.UnixEpochMs, true);
        AddField(nameof(AuthorityContextFact), "facets", FieldType.Object, Nullable: true);
        AddField(nameof(AuthorityContextFact), "whitelistRevision", FieldType.String, Nullable: true);

        AddField(nameof(BoardFact), "observedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs);
        AddField(nameof(BoardFact), "treeRev", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(BoardFact), "workNodes", FieldType.Array, IsCollection: true, ElementType: "BoardWorkNode");
        AddField(nameof(BoardFact), "workNodes.length", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(BoardFact), "inconsistencies", FieldType.Array, IsCollection: true, ElementType: "BoardInconsistency");
        AddField(nameof(BoardFact), "complete", FieldType.Bool);
        Elements[("*", "workNodes")] = new()
        {
            ["taskId"] = new(nameof(BoardFact), "workNodes[].taskId", FieldType.String),
            ["kind"] = new(nameof(BoardFact), "workNodes[].kind", FieldType.String, Nullable: true),
            ["isWorkNode"] = new(nameof(BoardFact), "workNodes[].isWorkNode", FieldType.Bool),
            ["status"] = new(nameof(BoardFact), "workNodes[].status", FieldType.String, Nullable: true),
            ["settled"] = new(nameof(BoardFact), "workNodes[].settled", FieldType.Bool),
            ["delayed"] = new(nameof(BoardFact), "workNodes[].delayed", FieldType.Bool),
            ["blocked"] = new(nameof(BoardFact), "workNodes[].blocked", FieldType.Bool),
            ["agent"] = new(nameof(BoardFact), "workNodes[].agent", FieldType.String, Nullable: true),
            ["executor.kind"] = new(nameof(BoardFact), "workNodes[].executor.kind", FieldType.String, Nullable: true),
            ["executor.who"] = new(nameof(BoardFact), "workNodes[].executor.who", FieldType.String, Nullable: true),
            ["executor.present"] = new(nameof(BoardFact), "workNodes[].executor.present", FieldType.Bool)
        };
        Elements[("*", "members")] = new()
        {
            ["memberId"] = new(nameof(TeamRosterFact), "members[].memberId", FieldType.String, Nullable: true),
            ["name"] = new(nameof(TeamRosterFact), "members[].name", FieldType.String),
            ["role"] = new(nameof(TeamRosterFact), "members[].role", FieldType.String, Nullable: true),
            ["status"] = new(nameof(TeamRosterFact), "members[].status", FieldType.String, Nullable: true),
            ["running"] = new(nameof(TeamRosterFact), "members[].running", FieldType.Bool)
        };

        AddField(nameof(TeamRosterFact), "observedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs);
        AddField(nameof(TeamRosterFact), "available", FieldType.Bool);
        AddField(nameof(TeamRosterFact), "reason", FieldType.String, Nullable: true);
        AddField(nameof(TeamRosterFact), "members", FieldType.Array, IsCollection: true, ElementType: "RosterMember");
        AddField(nameof(TeamRosterFact), "runningNames", FieldType.Array, IsCollection: true, ElementType: "string");
        AddField(nameof(PatrolFact), "observedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs);
        AddField(nameof(PatrolFact), "want", FieldType.Bool, Nullable: true);
        AddField(nameof(PatrolFact), "own", FieldType.Bool, Nullable: true);
        AddField(nameof(PatrolFact), "ownPaused", FieldType.Bool, Nullable: true);
        AddField(nameof(PatrolFact), "boardOpen", FieldType.Bool, Nullable: true);
        AddField(nameof(PatrolFact), "reason", FieldType.String, Nullable: true);
        AddField(nameof(PatrolFact), "snapshotId", FieldType.String, Nullable: true);
        AddField(nameof(DiscussionFact), "observedAtMs", FieldType.Int64, FieldUnit.UnixEpochMs);
        AddField(nameof(DiscussionFact), "available", FieldType.Bool);
        AddField(nameof(DiscussionFact), "reason", FieldType.String, Nullable: true);
        AddField(nameof(DiscussionFact), "hasActiveRound", FieldType.Bool);
        AddField(nameof(DiscussionFact), "round", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(DiscussionFact), "revision", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(DiscussionFact), "total", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(DiscussionFact), "pending", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(DiscussionFact), "answered", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(DiscussionFact), "awaitingLeader", FieldType.Int64, FieldUnit.Count);
        AddField(nameof(DiscussionFact), "counts", FieldType.Object, Nullable: true);
        AddField(nameof(DiscussionFact), "status", FieldType.String, Nullable: true);
        AddField(nameof(DomainFact), "eventId", FieldType.String);
        AddField(nameof(DomainFact), "eventType", FieldType.String);
        AddField(nameof(DomainFact), "typeVersion", FieldType.String);
        AddField(nameof(DomainFact), "schemaVersionOfEvent", FieldType.String);
        AddField(nameof(DomainFact), "atMs", FieldType.Int64, FieldUnit.UnixEpochMs);
        AddField(nameof(DomainFact), "feedSeq", FieldType.Int64, FieldUnit.Sequence);
        AddField(nameof(DomainFact), "payloadSchemaVersion", FieldType.String);
        AddField(nameof(DomainFact), "payload", FieldType.Object);
        AddField(nameof(DomainFact), "sourceLocalSeq", FieldType.Int64, FieldUnit.Sequence, true);
        return result;
    }

    private static Dictionary<string, HashSet<string>> BuildRequired()
    {
        return new Dictionary<string, HashSet<string>>(StringComparer.Ordinal)
        {
            [nameof(SessionFact)] = new(StringComparer.Ordinal) { "factId", "type", "schemaVersion", "occurredAtMs", "sessionId", "preset", "actorKind" },
            [nameof(TurnFact)] = new(StringComparer.Ordinal) { "factId", "type", "schemaVersion", "occurredAtMs", "sessionId", "turnId", "sourceKind", "selfIds" },
            [nameof(ToolCallFact)] = new(StringComparer.Ordinal) { "factId", "type", "schemaVersion", "occurredAtMs", "sessionId", "toolCallId", "toolName", "toolCategory", "phase", "outcome" },
            [nameof(DecisionRecord)] = new(StringComparer.Ordinal) { "recordId", "type", "schemaVersion", "decidedAtMs", "decisionId", "outcome", "authoritySeq", "leaderEpoch", "evidenceRefs" },
            [nameof(AuthorityContextFact)] = new(StringComparer.Ordinal) { "factId", "type", "schemaVersion", "occurredAtMs", "teamId", "authoritySeq", "leaderEpoch", "role", "configRevision", "toolsRevision", "policyRevision", "ruleSetRevision" },
            [nameof(BoardFact)] = new(StringComparer.Ordinal) { "factId", "type", "schemaVersion", "occurredAtMs", "teamId", "treeRev", "workNodes", "inconsistencies" },
            [nameof(TeamRosterFact)] = new(StringComparer.Ordinal) { "factId", "type", "schemaVersion", "occurredAtMs", "teamId", "available", "members", "runningNames" },
            [nameof(PatrolFact)] = new(StringComparer.Ordinal) { "factId", "type", "schemaVersion", "occurredAtMs", "teamId" },
            [nameof(DiscussionFact)] = new(StringComparer.Ordinal) { "factId", "type", "schemaVersion", "occurredAtMs", "teamId", "pending", "awaitingLeader" },
            [nameof(DomainFact)] = new(StringComparer.Ordinal) { "factId", "type", "schemaVersion", "occurredAtMs", "eventId", "eventType", "atMs", "feedSeq", "recordedAtMs" }
        };
    }

    private static Dictionary<(string, string), Dictionary<string, FieldDescriptor>> BuildElements() => new();

    private static IReadOnlySet<string> Set(params string[] values) => new HashSet<string>(values, StringComparer.Ordinal);
}
