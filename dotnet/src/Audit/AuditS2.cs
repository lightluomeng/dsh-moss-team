using System.Text.Json;

namespace DshMossTeam.Audit;

public static class AuditS2Limits
{
    public const int MaxBatchEvents = 256;
    public const int MaxNotEvaluatedStored = 512;
    public const int MaxRecentAppliedEvents = 2048;
    public const int MaxTrackedFeedEvents = 50000;
    public const int MaxLedgerFacts = 50000;
    public const int MaxQueryLimit = 100;
    public const int MaxQueryOffset = 100000;
}

public sealed class DomainFactProjectionInput
{
    public string EventId { get; init; } = string.Empty;
    public string EventType { get; init; } = string.Empty;
    public int TypeVersion { get; init; } = 1;
    public long FeedSeq { get; init; }
    public long OccurredAtMs { get; init; }
    public string TeamId { get; init; } = string.Empty;
    public string? ActorKind { get; init; }
    public string? ActorSessionId { get; init; }
    public string? ActorMemberId { get; init; }
    public string? TaskId { get; init; }
    public string? Kind { get; init; }
    public string? Status { get; init; }
    public int? Weight { get; init; }
    public string? Field { get; init; }
    public long? ChangedAtMs { get; init; }
    public string? CommentId { get; init; }
    public int? TextLength { get; init; }
    public string? TextSha256 { get; init; }
    public bool? Removed { get; init; }
    public int? Round { get; init; }
    public long? Revision { get; init; }
    public int? TotalCount { get; init; }
    public int? PendingCount { get; init; }
    public int? AwaitingLeaderCount { get; init; }
}

public enum DomainFactProjectionStatus
{
    Projected,
    NotEvaluated
}

public sealed record DomainFactProjectionResult
{
    public DomainFactProjectionStatus Status { get; init; }
    public string Code { get; init; } = string.Empty;
    public string Reason { get; init; } = string.Empty;
    public DomainFactDraft? Draft { get; init; }
    public DomainFact? Fact { get; init; }
    public DiscussionFact? Discussion { get; init; }
    public string EventId { get; init; } = string.Empty;
    public string EventType { get; init; } = string.Empty;
    public long FeedSeq { get; init; }
}

public static class DomainFactProjector
{
    public const string ProjectorVersion = "1.0.0";

    public static readonly IReadOnlySet<string> ReadyEventTypes = new HashSet<string>(StringComparer.Ordinal)
    {
        "task.created", "task.field.changed", "task.comment.added", "task.removed", "discussion.updated"
    };

    private static DomainFactProjectionResult NotEvaluated(DomainFactProjectionInput input, string code, string reason) => new()
    {
        Status = DomainFactProjectionStatus.NotEvaluated,
        Code = code,
        Reason = reason,
        EventId = input?.EventId ?? string.Empty,
        EventType = input?.EventType ?? string.Empty,
        FeedSeq = input?.FeedSeq ?? 0
    };

    public static DomainFactProjectionResult Draft(DomainFactProjectionInput? input)
    {
        if (input is null) return NotEvaluated(new DomainFactProjectionInput(), "invalid_projection_input", "input is required");
        if (string.IsNullOrWhiteSpace(input.EventId) || input.EventId.Length > 128 || input.EventId.Any(char.IsControl))
            return NotEvaluated(input, "invalid_projection_input", "eventId is invalid");
        if (!ReadyEventTypes.Contains(input.EventType))
            return NotEvaluated(input, "not_projected_v1", "event type has no typed DomainFact v1 projection");
        if (input.TypeVersion != 1) return NotEvaluated(input, "invalid_projection_input", "typeVersion must be 1");
        if (string.IsNullOrWhiteSpace(input.TeamId) || input.TeamId.Length > 128 || input.TeamId.Any(char.IsControl))
            return NotEvaluated(input, "invalid_projection_input", "teamId is invalid");
        if (input.OccurredAtMs < 0) return NotEvaluated(input, "invalid_projection_input", "occurredAtMs must be non-negative");
        Dictionary<string, object?>? payload = input.EventType switch
        {
            "task.created" => string.IsNullOrWhiteSpace(input.TaskId) || string.IsNullOrWhiteSpace(input.Kind) || string.IsNullOrWhiteSpace(input.Status) || !input.Weight.HasValue
                ? null
                : new Dictionary<string, object?> { ["taskId"] = input.TaskId!, ["kind"] = input.Kind!, ["status"] = input.Status!, ["weight"] = input.Weight!.Value },
            "task.field.changed" => string.IsNullOrWhiteSpace(input.TaskId) || string.IsNullOrWhiteSpace(input.Field)
                ? null
                : new Dictionary<string, object?> { ["taskId"] = input.TaskId!, ["field"] = input.Field!, ["changedAtMs"] = input.ChangedAtMs ?? input.OccurredAtMs },
            "task.comment.added" => string.IsNullOrWhiteSpace(input.TaskId) || string.IsNullOrWhiteSpace(input.CommentId) || !input.TextLength.HasValue
                ? null
                : new Dictionary<string, object?> { ["taskId"] = input.TaskId!, ["commentId"] = input.CommentId!, ["textLength"] = input.TextLength!.Value },
            "task.removed" => string.IsNullOrWhiteSpace(input.TaskId) || !input.Removed.HasValue
                ? null
                : new Dictionary<string, object?> { ["taskId"] = input.TaskId!, ["removed"] = input.Removed!.Value },
            "discussion.updated" => !input.Round.HasValue || !input.Revision.HasValue || !input.TotalCount.HasValue || !input.PendingCount.HasValue || !input.AwaitingLeaderCount.HasValue || string.IsNullOrWhiteSpace(input.Status)
                ? null
                : new Dictionary<string, object?>
                {
                    ["round"] = input.Round!.Value, ["revision"] = input.Revision!.Value, ["totalCount"] = input.TotalCount!.Value,
                    ["pendingCount"] = input.PendingCount!.Value, ["awaitingLeaderCount"] = input.AwaitingLeaderCount!.Value, ["status"] = input.Status!,
                },
            _ => null
        };
        if (payload is null) return NotEvaluated(input, "invalid_projection_input", "required whitelisted projection fields are missing");
        if (input.EventType == "task.comment.added" && !string.IsNullOrWhiteSpace(input.TextSha256)) payload["textSha256"] = input.TextSha256!;
        var payloadElement = JsonSerializer.SerializeToElement(payload, AuditJson.Options);
        var actor = new ActorRef
        {
            Kind = string.IsNullOrWhiteSpace(input.ActorKind) ? "system" : input.ActorKind!.Trim(),
            Id = !string.IsNullOrWhiteSpace(input.ActorMemberId) ? input.ActorMemberId!.Trim() : !string.IsNullOrWhiteSpace(input.ActorSessionId) ? input.ActorSessionId!.Trim() : "system"
        };
        var draft = new DomainFactDraft
        {
            FactId = "df-" + input.EventId,
            EventId = input.EventId,
            TeamId = input.TeamId,
            EventType = input.EventType,
            TypeVersion = "1.0.0",
            AtMs = input.OccurredAtMs,
            OccurredAtMs = input.OccurredAtMs,
            Actor = actor,
            SourceLocalSeq = null,
            Payload = payloadElement
        };
        var validation = FieldRegistry.ValidateDraft(draft);
        if (!validation.Valid)
            return NotEvaluated(input, "invalid_projection_input", string.Join(",", validation.Errors.Select(e => e.Code + ":" + e.Pointer).Distinct(StringComparer.Ordinal)));
        return new DomainFactProjectionResult
        {
            Status = DomainFactProjectionStatus.Projected,
            Code = "draft_only",
            Reason = "draft has no feedSeq until fact conversion",
            Draft = draft,
            EventId = input.EventId,
            EventType = input.EventType,
            FeedSeq = input.FeedSeq
        };
    }

    public static DomainFactProjectionResult Project(DomainFactProjectionInput? input, long recordedAtMs, string payloadSchemaVersion = "1.0.0")
    {
        if (input is null) return NotEvaluated(new DomainFactProjectionInput(), "invalid_projection_input", "input is required");
        if (!ReadyEventTypes.Contains(input.EventType)) return NotEvaluated(input, "not_projected_v1", "event type has no typed DomainFact v1 projection");
        if (input.FeedSeq < 1) return NotEvaluated(input, "feed_seq_missing", "feedSeq must be delivered by durable ingest before fact conversion");
        var draftResult = Draft(input);
        if (draftResult.Status != DomainFactProjectionStatus.Projected || draftResult.Draft is null) return draftResult with { FeedSeq = input.FeedSeq };
        if (recordedAtMs <= 0) return NotEvaluated(input, "invalid_projection_input", "recordedAtMs must be positive");
        var fact = draftResult.Draft.ToFact(input.FeedSeq, recordedAtMs, payloadSchemaVersion);
        var factValidation = FieldRegistry.ValidateFact(fact);
        if (!factValidation.Valid)
            return NotEvaluated(input, "invalid_projection_input", string.Join(",", factValidation.Errors.Select(e => e.Code + ":" + e.Pointer).Distinct(StringComparer.Ordinal)));
        DiscussionFact? discussion = null;
        if (input.EventType == "discussion.updated")
        {
            discussion = new DiscussionFact
            {
                FactId = "discussion-" + input.EventId,
                EventId = input.EventId,
                TeamId = input.TeamId,
                OccurredAtMs = input.OccurredAtMs,
                RecordedAtMs = recordedAtMs,
                ObservedAtMs = input.OccurredAtMs > 0 ? input.OccurredAtMs : recordedAtMs,
                Available = true,
                Reason = null,
                HasActiveRound = input.Status == "active" && input.Round!.Value >= 1,
                Round = input.Round!.Value,
                Revision = checked((int)input.Revision!.Value),
                Total = input.TotalCount!.Value,
                Pending = input.PendingCount!.Value,
                AwaitingLeader = input.AwaitingLeaderCount!.Value,
                Counts = null,
                Status = input.Status,
                Actor = draftResult.Draft.Actor
            };
            var discussionValidation = FieldRegistry.ValidateFact(discussion);
            if (!discussionValidation.Valid)
                return NotEvaluated(input, "invalid_projection_input", string.Join(",", discussionValidation.Errors.Select(e => e.Code + ":" + e.Pointer).Distinct(StringComparer.Ordinal)));
        }
        return new DomainFactProjectionResult
        {
            Status = DomainFactProjectionStatus.Projected,
            Code = "projected",
            Reason = "typed DomainFact projected from whitelisted fields",
            Draft = draftResult.Draft,
            Fact = fact,
            Discussion = discussion,
            EventId = input.EventId,
            EventType = input.EventType,
            FeedSeq = input.FeedSeq
        };
    }
}

public sealed class AuditS2AppliedEvent
{
    public long FeedSeq { get; set; }
    public string EventId { get; set; } = string.Empty;
    public string EventType { get; set; } = string.Empty;
    public string Outcome { get; set; } = string.Empty;
    public string? FactId { get; set; }
    public string? Code { get; set; }
}

public sealed class AuditS2AppliedIdentity
{
    public long FeedSeq { get; set; }
    public string EventId { get; set; } = string.Empty;
    public string Fingerprint { get; set; } = string.Empty;
}

public sealed class AuditS2NotEvaluated
{
    public long FeedSeq { get; set; }
    public string EventId { get; set; } = string.Empty;
    public string EventType { get; set; } = string.Empty;
    public string Code { get; set; } = string.Empty;
    public string Reason { get; set; } = string.Empty;
    public long OccurredAtMs { get; set; }
}

public sealed class AuditS2State
{
    public string ProjectorVersion { get; set; } = DomainFactProjector.ProjectorVersion;
    public long ThroughFeedSeq { get; set; }
    public int ProjectedEvents { get; set; }
    public int ProjectedFacts { get; set; }
    public int NotEvaluatedCount { get; set; }
    public int Duplicates { get; set; }
    public int FeedGaps { get; set; }
    public string? LastErrorCode { get; set; }
    public List<AuditS2AppliedEvent> RecentAppliedEvents { get; set; } = new();
    public List<AuditS2AppliedIdentity> AppliedIdentities { get; set; } = new();
    public List<AuditS2NotEvaluated> NotEvaluated { get; set; } = new();
    public Dictionary<string, RuleStateEntry> RuleStateEntries { get; set; } = new(StringComparer.Ordinal);
}

public sealed record AuditS2IngestResult
{
    public AuditCommitResult Commit { get; init; } = new();
    public int AppliedEvents { get; init; }
    public int ProjectedEvents { get; init; }
    public int ProjectedFacts { get; init; }
    public int NotEvaluatedEvents { get; init; }
    public int Duplicates { get; init; }
    public long ThroughFeedSeq { get; init; }
    public IReadOnlyList<string> FactIds { get; init; } = Array.Empty<string>();
    public IReadOnlyList<AuditS2NotEvaluated> Diagnostics { get; init; } = Array.Empty<AuditS2NotEvaluated>();
}

public sealed class AuditS2Diagnostics
{
    public string TeamId { get; init; } = string.Empty;
    public string ProjectorVersion { get; init; } = string.Empty;
    public long ThroughFeedSeq { get; init; }
    public int ProjectedEvents { get; init; }
    public int ProjectedFacts { get; init; }
    public int NotEvaluatedCount { get; init; }
    public int Duplicates { get; init; }
    public int FeedGaps { get; init; }
    public string? LastErrorCode { get; init; }
    public int RecentAppliedEventsStored { get; init; }
    public int AppliedIdentitiesStored { get; init; }
    public IReadOnlyList<AuditS2NotEvaluated> NotEvaluated { get; init; } = Array.Empty<AuditS2NotEvaluated>();
    public int RuleStateEntries { get; init; }
    public IReadOnlyList<string> RuleStateCooldownRuleIds { get; init; } = Array.Empty<string>();
    public long Revision { get; init; }
}

public sealed record AuditQueryPrincipal
{
    public string ActorId { get; init; } = string.Empty;
    public string Role { get; init; } = string.Empty;
    public bool IsAllowed => !string.IsNullOrWhiteSpace(ActorId) && (Role == "owner" || Role == "admin");
}

public sealed class AuditS2Query
{
    public string? Kind { get; init; }
    public string? EventType { get; init; }
    public string? RuleId { get; init; }
    public string? Cursor { get; init; }
    public int Limit { get; init; } = 50;
    public long? FromFeedSeq { get; init; }
    public long? ToFeedSeq { get; init; }
}

public sealed class AuditS2QueryItem
{
    public string ItemKind { get; init; } = string.Empty;
    public string Id { get; init; } = string.Empty;
    public string? Type { get; init; }
    public string? EventType { get; init; }
    public long? FeedSeq { get; init; }
    public long OccurredAtMs { get; init; }
    public string? TeamId { get; init; }
    public string? RuleId { get; init; }
    public string? Verdict { get; init; }
    public string? Severity { get; init; }
    public string? MessageCode { get; init; }
    public string? Code { get; init; }
    public string? TaskKind { get; init; }
    public string? TaskStatus { get; init; }
    public int? Weight { get; init; }
    public string? Field { get; init; }
    public int? Round { get; init; }
    public long? Revision { get; init; }
    public int? Total { get; init; }
    public int? Pending { get; init; }
    public int? AwaitingLeader { get; init; }
    public string? DiscussionStatus { get; init; }
}

public sealed class AuditS2QueryPage
{
    public bool Allowed { get; init; }
    public string? ErrorCode { get; init; }
    public int Limit { get; init; }
    public string? NextCursor { get; init; }
    public bool HasMore { get; init; }
    public int TotalMatched { get; init; }
    public IReadOnlyList<AuditS2QueryItem> Items { get; init; } = Array.Empty<AuditS2QueryItem>();
}

public sealed record AuditS2RuleEvaluationResult
{
    public AuditCommitResult Commit { get; init; } = new();
    public RuleEvaluationResult? Evaluation { get; init; }
    public long ThroughFeedSeq { get; init; }
}

public sealed partial class AuditLedger
{
    private static AuditS2State S2Of(AuditLedgerState state)
    {
        state.S2 ??= new AuditS2State();
        state.S2.RecentAppliedEvents ??= new List<AuditS2AppliedEvent>();
        state.S2.AppliedIdentities ??= new List<AuditS2AppliedIdentity>();
        state.S2.NotEvaluated ??= new List<AuditS2NotEvaluated>();
        state.S2.RuleStateEntries ??= new Dictionary<string, RuleStateEntry>(StringComparer.Ordinal);
        if (string.IsNullOrEmpty(state.S2.ProjectorVersion)) state.S2.ProjectorVersion = DomainFactProjector.ProjectorVersion;
        return state.S2;
    }

    private static string S2ErrorCode(AuditCommitResult result)
    {
        var first = result.Errors.FirstOrDefault();
        if (string.IsNullOrEmpty(first)) return "VALIDATION_FAILED";
        var idx = first.IndexOf(':');
        return idx > 0 ? first[..idx] : "VALIDATION_FAILED";
    }

    private static string S2Fingerprint(DomainFactProjectionInput input) => AuditJson.Sha256Hex(Canonical(input));

    public async Task<AuditS2IngestResult> ApplyS2DomainEventsAsync(string teamId, IReadOnlyList<DomainFactProjectionInput> inputs, string idempotencyKey, long? recordedAtMs = null, int? maxTrackedEvents = null, CancellationToken cancellationToken = default)
    {
        var list = inputs?.ToArray() ?? Array.Empty<DomainFactProjectionInput>();
        if (list.Length == 0)
            return new AuditS2IngestResult { Commit = new AuditCommitResult { Status = AuditCommitStatus.ValidationFailed, ErrorCode = "EMPTY_BATCH", ErrorMessage = "domain event batch is empty" } };
        if (list.Length > AuditS2Limits.MaxBatchEvents)
            return new AuditS2IngestResult { Commit = new AuditCommitResult { Status = AuditCommitStatus.ValidationFailed, ErrorCode = "PROJECTION_BACKPRESSURE", ErrorMessage = $"batch exceeds {AuditS2Limits.MaxBatchEvents} events" } };
        var applied = 0;
        var projected = 0;
        var projectedFacts = 0;
        var notEvaluated = 0;
        var duplicates = 0;
        var factIds = new List<string>();
        var diagnostics = new List<AuditS2NotEvaluated>();
        var stamp = recordedAtMs ?? clock.NowMs;
        var commit = await CommitAsync(teamId, "s2-events", idempotencyKey, list, (state, _) =>
        {
            applied = 0; projected = 0; projectedFacts = 0; notEvaluated = 0; duplicates = 0; factIds.Clear(); diagnostics.Clear();
            var errors = new List<string>();
            var s2 = S2Of(state);
            if (list.Length > AuditS2Limits.MaxBatchEvents)
            {
                errors.Add("PROJECTION_BACKPRESSURE:batch exceeds limit");
                return errors;
            }
            if (state.Facts.Count + list.Length * 2L > AuditS2Limits.MaxLedgerFacts)
            {
                errors.Add("PROJECTION_BACKPRESSURE:ledger fact capacity exceeded");
                return errors;
            }
            var pendingFacts = new List<FactBase>();
            var pendingRecent = new List<AuditS2AppliedEvent>();
            var pendingIdentities = new List<AuditS2AppliedIdentity>();
            var pendingDiagnostics = new List<AuditS2NotEvaluated>();
            long through = s2.ThroughFeedSeq;
            var identityCap = maxTrackedEvents ?? AuditS2Limits.MaxTrackedFeedEvents;
            if (identityCap < 1 || identityCap > AuditS2Limits.MaxTrackedFeedEvents)
            {
                errors.Add("FEED_IDENTITY_CAPACITY:tracked feed identity limit is invalid");
                return errors;
            }
            if (s2.AppliedIdentities.Count != through)
            {
                errors.Add($"FEED_IDENTITY_UNVERIFIABLE:expected {through} persisted feed identities, found {s2.AppliedIdentities.Count}");
                return errors;
            }
            for (var i = 0; i < s2.AppliedIdentities.Count; i++)
            {
                var identity = s2.AppliedIdentities[i];
                if (identity is null || identity.FeedSeq != i + 1 || string.IsNullOrEmpty(identity.EventId) || identity.Fingerprint.Length != 64)
                {
                    errors.Add($"FEED_IDENTITY_CORRUPT:invalid persisted identity at seq {i + 1}");
                    return errors;
                }
            }
            var localProjected = 0;
            var localFacts = 0;
            var localNotEvaluated = 0;
            var localDuplicates = 0;
            foreach (var input in list)
            {
                if (input is null || string.IsNullOrWhiteSpace(input.EventId) || input.EventId.Length > 128 || input.EventId.Any(char.IsControl))
                {
                    errors.Add("invalid_projection_input:eventId is invalid");
                    break;
                }
                if (input.FeedSeq < 1)
                {
                    errors.Add("FEED_SEQ_INVALID:feedSeq must be >= 1");
                    break;
                }
                var fingerprint = S2Fingerprint(input);
                if (input.FeedSeq <= through)
                {
                    var prior = pendingIdentities.FirstOrDefault(e => e.FeedSeq == input.FeedSeq) ?? s2.AppliedIdentities.FirstOrDefault(e => e.FeedSeq == input.FeedSeq);
                    if (prior is null)
                    {
                        errors.Add($"FEED_IDENTITY_UNVERIFIABLE:no persisted identity for feedSeq {input.FeedSeq}");
                        break;
                    }
                    if (!string.Equals(prior.EventId, input.EventId, StringComparison.Ordinal))
                    {
                        errors.Add($"FEED_SEQ_CONFLICT:feedSeq {input.FeedSeq} was applied as '{prior.EventId}', not '{input.EventId}'");
                        break;
                    }
                    if (!string.Equals(prior.Fingerprint, fingerprint, StringComparison.Ordinal))
                    {
                        errors.Add($"IDEMPOTENCY_CONFLICT:feedSeq {input.FeedSeq} event '{input.EventId}' has a different payload identity");
                        break;
                    }
                    localDuplicates++;
                    continue;
                }
                if (input.FeedSeq != through + 1)
                {
                    errors.Add($"FEED_GAP:expected {through + 1}, got {input.FeedSeq}");
                    break;
                }
                if (s2.AppliedIdentities.Count + pendingIdentities.Count >= identityCap)
                {
                    errors.Add($"FEED_IDENTITY_CAPACITY:tracked feed identity limit {identityCap} reached");
                    break;
                }
                pendingIdentities.Add(new AuditS2AppliedIdentity { FeedSeq = input.FeedSeq, EventId = input.EventId, Fingerprint = fingerprint });
                var result = DomainFactProjector.Project(input, stamp);
                if (result.Status == DomainFactProjectionStatus.Projected && result.Fact is not null)
                {
                    var newFacts = new List<FactBase> { result.Fact };
                    if (result.Discussion is not null) newFacts.Add(result.Discussion);
                    foreach (var fact in newFacts)
                    {
                        var existing = state.Facts.FirstOrDefault(f => f.Type == fact.Type && f.FactId == fact.FactId) ?? pendingFacts.FirstOrDefault(f => f.Type == fact.Type && f.FactId == fact.FactId);
                        if (existing is not null)
                        {
                            if (Canonical(existing) != Canonical(fact)) errors.Add($"IMMUTABLE_CONFLICT:{fact.Type}:{fact.FactId}");
                            continue;
                        }
                        pendingFacts.Add(fact);
                        factIds.Add(fact.FactId);
                        localFacts++;
                    }
                    pendingRecent.Add(new AuditS2AppliedEvent { FeedSeq = input.FeedSeq, EventId = input.EventId, EventType = input.EventType, Outcome = "projected", FactId = result.Fact.FactId, Code = "projected" });
                    localProjected++;
                }
                else
                {
                    var diag = new AuditS2NotEvaluated { FeedSeq = input.FeedSeq, EventId = input.EventId, EventType = input.EventType, Code = result.Code, Reason = result.Reason, OccurredAtMs = input.OccurredAtMs };
                    pendingDiagnostics.Add(diag);
                    pendingRecent.Add(new AuditS2AppliedEvent { FeedSeq = input.FeedSeq, EventId = input.EventId, EventType = input.EventType, Outcome = "not_evaluated", Code = result.Code });
                    localNotEvaluated++;
                }
                through = input.FeedSeq;
                if (errors.Count > 0) break;
            }
            if (errors.Count > 0) return errors;
            foreach (var fact in pendingFacts) state.Facts.Add(fact);
            s2.ThroughFeedSeq = through;
            s2.ProjectedEvents += localProjected;
            s2.ProjectedFacts += localFacts;
            s2.NotEvaluatedCount += localNotEvaluated;
            s2.Duplicates += localDuplicates;
            s2.AppliedIdentities.AddRange(pendingIdentities);
            s2.RecentAppliedEvents.AddRange(pendingRecent);
            while (s2.RecentAppliedEvents.Count > AuditS2Limits.MaxRecentAppliedEvents) s2.RecentAppliedEvents.RemoveAt(0);
            s2.NotEvaluated.AddRange(pendingDiagnostics);
            while (s2.NotEvaluated.Count > AuditS2Limits.MaxNotEvaluatedStored) s2.NotEvaluated.RemoveAt(0);
            s2.LastErrorCode = null;
            applied = localProjected + localNotEvaluated + localDuplicates;
            projected = localProjected;
            projectedFacts = localFacts;
            notEvaluated = localNotEvaluated;
            duplicates = localDuplicates;
            diagnostics.AddRange(pendingDiagnostics);
            return errors;
        }, list.Select(x => x?.EventId ?? string.Empty).Where(x => x.Length > 0).Distinct(StringComparer.Ordinal).Take(64).ToArray(), cancellationToken).ConfigureAwait(true);
        if (!commit.Ok && commit.ErrorCode == "VALIDATION_FAILED" && commit.Errors.Count > 0)
        {
            var code = S2ErrorCode(commit);
            commit = commit with { ErrorCode = code, ErrorMessage = commit.Errors.FirstOrDefault() ?? commit.ErrorMessage };
        }
        var finalState = commit.State ?? (await GetStateAsync(teamId, cancellationToken).ConfigureAwait(true));
        return new AuditS2IngestResult
        {
            Commit = commit,
            AppliedEvents = commit.Ok ? applied : 0,
            ProjectedEvents = commit.Ok ? projected : 0,
            ProjectedFacts = commit.Ok ? projectedFacts : 0,
            NotEvaluatedEvents = commit.Ok ? notEvaluated : 0,
            Duplicates = commit.Ok ? duplicates : 0,
            ThroughFeedSeq = finalState is null ? 0 : S2Of(finalState).ThroughFeedSeq,
            FactIds = commit.Ok ? factIds.ToArray() : Array.Empty<string>(),
            Diagnostics = commit.Ok ? diagnostics.ToArray() : Array.Empty<AuditS2NotEvaluated>()
        };
    }

    public async Task<AuditS2Diagnostics> GetS2DiagnosticsAsync(string teamId, CancellationToken cancellationToken = default)
    {
        var state = await GetStateAsync(teamId, cancellationToken).ConfigureAwait(true);
        if (state is null) return new AuditS2Diagnostics { TeamId = teamId, ProjectorVersion = DomainFactProjector.ProjectorVersion };
        var s2 = S2Of(state);
        return new AuditS2Diagnostics
        {
            TeamId = teamId,
            ProjectorVersion = s2.ProjectorVersion,
            ThroughFeedSeq = s2.ThroughFeedSeq,
            ProjectedEvents = s2.ProjectedEvents,
            ProjectedFacts = s2.ProjectedFacts,
            NotEvaluatedCount = s2.NotEvaluatedCount,
            Duplicates = s2.Duplicates,
            FeedGaps = s2.FeedGaps,
            LastErrorCode = s2.LastErrorCode,
            RecentAppliedEventsStored = s2.RecentAppliedEvents.Count,
            AppliedIdentitiesStored = s2.AppliedIdentities.Count,
            NotEvaluated = s2.NotEvaluated.OrderByDescending(n => n.FeedSeq).ThenBy(n => n.EventId, StringComparer.Ordinal).Take(64).Select(n => new AuditS2NotEvaluated { FeedSeq = n.FeedSeq, EventId = n.EventId, EventType = n.EventType, Code = n.Code, Reason = n.Reason, OccurredAtMs = n.OccurredAtMs }).ToArray(),
            RuleStateEntries = s2.RuleStateEntries.Count,
            RuleStateCooldownRuleIds = s2.RuleStateEntries.Keys.Select(k => k.Split('|', 2)[0]).Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToArray(),
            Revision = state.Revision
        };
    }

    public async Task<AuditS2RuleEvaluationResult> EvaluateS2RulesAsync(string teamId, RuleSetSnapshot rules, long? nowMs = null, EvaluationAuthority? authority = null, string? policyRevision = null, string? idempotencyKey = null, CancellationToken cancellationToken = default)
    {
        if (rules is null) return new AuditS2RuleEvaluationResult { Commit = new AuditCommitResult { Status = AuditCommitStatus.ValidationFailed, ErrorCode = "RULES_REQUIRED", ErrorMessage = "rules snapshot is required" } };
        var key = string.IsNullOrWhiteSpace(idempotencyKey) ? "s2-rules-" + Guid.NewGuid().ToString("N") : idempotencyKey;
        var now = nowMs ?? clock.NowMs;
        RuleEvaluationResult? evaluation = null;
        var request = new { ruleRevision = rules.Revision, rules.SourceHash, nowMs = now, policyRevision, ruleIds = rules.Rules.Select(r => r.RuleId + "@" + r.RuleVersion).ToArray() };
        var commit = await CommitAsync(teamId, "s2-rule-eval", key, request, (state, _) =>
        {
            evaluation = null;
            var errors = new List<string>();
            var s2 = S2Of(state);
            var facts = FactsSnapshot.FromFacts("s2-rules-" + state.Revision, state.Facts, teamId);
            var previous = new RuleStateSnapshot(new Dictionary<string, RuleStateEntry>(s2.RuleStateEntries, StringComparer.Ordinal));
            var result = RuleEvaluator.Evaluate(rules, facts, new TimeProviderSnapshot { NowMs = now }, authority, previous, new EvaluationOptions { PolicyRevision = policyRevision });
            foreach (var finding in result.Findings)
            {
                var stamped = finding.RecordedAtMs is null ? finding with { RecordedAtMs = now } : finding;
                var validation = FieldRegistry.ValidateFinding(stamped);
                if (!validation.Valid)
                {
                    errors.Add("INVALID_FINDING:" + string.Join(",", validation.Errors.Select(e => e.Code + ":" + e.Pointer)));
                    continue;
                }
                var existing = state.Findings.FirstOrDefault(f => f.FindingId == stamped.FindingId);
                if (existing is not null)
                {
                    if (Canonical(existing) != Canonical(stamped)) errors.Add("IMMUTABLE_CONFLICT:AuditFinding:" + stamped.FindingId);
                    continue;
                }
                state.Findings.Add(stamped);
            }
            if (errors.Count > 0) return errors;
            s2.RuleStateEntries = result.NextState.Entries.ToDictionary(p => p.Key, p => p.Value, StringComparer.Ordinal);
            evaluation = result;
            return errors;
        }, Array.Empty<string>(), cancellationToken).ConfigureAwait(true);
        if (!commit.Ok && commit.ErrorCode == "VALIDATION_FAILED" && commit.Errors.Count > 0)
        {
            var code = S2ErrorCode(commit);
            commit = commit with { ErrorCode = code, ErrorMessage = commit.Errors.FirstOrDefault() ?? commit.ErrorMessage };
        }
        var finalState = commit.State ?? (await GetStateAsync(teamId, cancellationToken).ConfigureAwait(true));
        return new AuditS2RuleEvaluationResult { Commit = commit, Evaluation = evaluation, ThroughFeedSeq = finalState is null ? 0 : S2Of(finalState).ThroughFeedSeq };
    }

    public async Task<AuditS2QueryPage> QueryS2Async(string teamId, AuditS2Query? query, AuditQueryPrincipal? principal, CancellationToken cancellationToken = default)
    {
        query ??= new AuditS2Query();
        if (principal is null || !principal.IsAllowed) return new AuditS2QueryPage { Allowed = false, ErrorCode = "forbidden", Limit = query.Limit };
        var limit = query.Limit;
        if (limit < 1 || limit > AuditS2Limits.MaxQueryLimit) return new AuditS2QueryPage { Allowed = true, ErrorCode = "invalid_query", Limit = limit };
        var kind = query.Kind;
        if (kind is not null && kind is not ("domain" or "discussion" or "finding" or "not_evaluated")) return new AuditS2QueryPage { Allowed = true, ErrorCode = "invalid_query", Limit = limit };
        var offset = 0;
        if (!string.IsNullOrEmpty(query.Cursor))
        {
            if (!query.Cursor!.StartsWith("s2:", StringComparison.Ordinal) || !int.TryParse(query.Cursor[3..], out offset) || offset < 0 || offset > AuditS2Limits.MaxQueryOffset)
                return new AuditS2QueryPage { Allowed = true, ErrorCode = "invalid_cursor", Limit = limit };
        }
        var state = await GetStateAsync(teamId, cancellationToken).ConfigureAwait(true) ?? new AuditLedgerState { TeamId = teamId };
        var s2 = S2Of(state);
        var items = new List<AuditS2QueryItem>();
        if (kind is null or "domain")
        {
            foreach (var fact in state.Facts.OfType<DomainFact>())
            {
                if (query.EventType is not null && fact.EventType != query.EventType) continue;
                if (query.FromFeedSeq.HasValue && fact.FeedSeq < query.FromFeedSeq.Value) continue;
                if (query.ToFeedSeq.HasValue && fact.FeedSeq > query.ToFeedSeq.Value) continue;
                string? taskKind = null, taskStatus = null, field = null;
                int? weight = null;
                if (fact.EventType == "task.created" && fact.Payload.HasValue && fact.Payload.Value.ValueKind == JsonValueKind.Object)
                {
                    if (fact.Payload.Value.TryGetProperty("kind", out var k) && k.ValueKind == JsonValueKind.String) taskKind = k.GetString();
                    if (fact.Payload.Value.TryGetProperty("status", out var st) && st.ValueKind == JsonValueKind.String) taskStatus = st.GetString();
                    if (fact.Payload.Value.TryGetProperty("weight", out var w) && w.TryGetInt32(out var wi)) weight = wi;
                }
                else if (fact.EventType == "task.field.changed" && fact.Payload.HasValue && fact.Payload.Value.ValueKind == JsonValueKind.Object && fact.Payload.Value.TryGetProperty("field", out var f) && f.ValueKind == JsonValueKind.String) field = f.GetString();
                items.Add(new AuditS2QueryItem { ItemKind = "domain", Id = fact.FactId, Type = nameof(DomainFact), EventType = fact.EventType, FeedSeq = fact.FeedSeq, OccurredAtMs = fact.OccurredAtMs, TeamId = fact.TeamId, TaskKind = taskKind, TaskStatus = taskStatus, Weight = weight, Field = field });
            }
        }
        if (kind is null or "discussion")
        {
            foreach (var fact in state.Facts.OfType<DiscussionFact>())
            {
                if (query.EventType is not null && query.EventType != "discussion.updated") continue;
                items.Add(new AuditS2QueryItem
                {
                    ItemKind = "discussion", Id = fact.FactId, Type = nameof(DiscussionFact), EventType = "discussion.updated", FeedSeq = TraceFeedSeqOf(s2, fact.EventId), OccurredAtMs = fact.OccurredAtMs, TeamId = fact.TeamId,
                    Round = fact.Round, Revision = fact.Revision, Total = fact.Total, Pending = fact.Pending, AwaitingLeader = fact.AwaitingLeader, DiscussionStatus = fact.Status
                });
            }
        }
        if (kind is null or "finding")
        {
            foreach (var finding in state.Findings)
            {
                if (query.RuleId is not null && finding.RuleId != query.RuleId) continue;
                items.Add(new AuditS2QueryItem
                {
                    ItemKind = "finding", Id = finding.FindingId, Type = nameof(AuditFinding), OccurredAtMs = finding.OccurredAtMs, TeamId = finding.TeamId,
                    RuleId = finding.RuleId, Verdict = finding.Verdict, Severity = finding.Severity, MessageCode = finding.MessageCode
                });
            }
        }
        if (kind is null or "not_evaluated")
        {
            foreach (var diagnostic in s2.NotEvaluated)
            {
                if (query.EventType is not null && diagnostic.EventType != query.EventType) continue;
                if (query.FromFeedSeq.HasValue && diagnostic.FeedSeq < query.FromFeedSeq.Value) continue;
                if (query.ToFeedSeq.HasValue && diagnostic.FeedSeq > query.ToFeedSeq.Value) continue;
                items.Add(new AuditS2QueryItem
                {
                    ItemKind = "not_evaluated", Id = diagnostic.EventId, EventType = diagnostic.EventType, FeedSeq = diagnostic.FeedSeq, OccurredAtMs = diagnostic.OccurredAtMs, TeamId = teamId, Code = diagnostic.Code
                });
            }
        }
        var ordered = items.OrderBy(i => i.OccurredAtMs).ThenBy(i => i.ItemKind, StringComparer.Ordinal).ThenBy(i => i.Id, StringComparer.Ordinal).ToArray();
        var page = ordered.Skip(offset).Take(limit).ToArray();
        var next = offset + page.Length;
        var hasMore = next < ordered.Length;
        return new AuditS2QueryPage
        {
            Allowed = true,
            Limit = limit,
            TotalMatched = ordered.Length,
            Items = page,
            HasMore = hasMore,
            NextCursor = hasMore ? "s2:" + next : null
        };
    }

    private static long? TraceFeedSeqOf(AuditS2State s2, string eventId)
    {
        var identity = s2.AppliedIdentities.FirstOrDefault(e => e.EventId == eventId);
        if (identity is not null) return identity.FeedSeq;
        var applied = s2.RecentAppliedEvents.FirstOrDefault(e => e.EventId == eventId);
        return applied?.FeedSeq;
    }
}
