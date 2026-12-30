namespace DshMossTeam.Audit;

public sealed record SnapshotGap(string Kind, long ExpectedSeq, string? TeamId, string? EventId);

public sealed class FactsSnapshot
{
    public string Revision { get; }
    public string? TeamId { get; }
    public IReadOnlyList<FactBase> Facts { get; }
    public IReadOnlyList<SnapshotGap> Gaps { get; }
    public IReadOnlyList<string> ValidationErrors { get; }
    public int DuplicateCount { get; }
    public int ConflictCount { get; }
    public bool Incomplete { get; }
    public long MaxOccurredAtMs { get; }
    public long? HighWaterMs { get; }

    private FactsSnapshot(string revision, string? teamId, IReadOnlyList<FactBase> facts, IReadOnlyList<SnapshotGap> gaps, IReadOnlyList<string> validationErrors, int duplicates, int conflicts, bool incomplete, long? highWaterMs)
    {
        Revision = revision;
        TeamId = teamId;
        Facts = facts;
        Gaps = gaps;
        ValidationErrors = validationErrors;
        DuplicateCount = duplicates;
        ConflictCount = conflicts;
        Incomplete = incomplete;
        MaxOccurredAtMs = facts.Count == 0 ? 0 : facts.Max(f => f.OccurredAtMs);
        HighWaterMs = highWaterMs;
    }

    public static FactsSnapshot FromFacts(string revision, IEnumerable<FactBase> facts, string? teamId = null, long? highWaterMs = null, bool forceIncomplete = false)
    {
        var errors = new List<string>();
        foreach (var fact in facts)
        {
            var result = FieldRegistry.ValidateFact(fact);
            if (!result.Valid) errors.AddRange(result.Errors.Select(e => $"{fact.FactId}:{e.Pointer}:{e.Code}"));
        }
        var keyed = new Dictionary<string, FactBase>(StringComparer.Ordinal);
        var normalized = new List<FactBase>();
        var conflicts = 0;
        var duplicates = 0;
        foreach (var fact in facts)
        {
            var key = FactKey(fact);
            if (key.Length == 0)
            {
                normalized.Add(fact);
                continue;
            }
            if (!keyed.TryGetValue(key, out var existing))
            {
                keyed[key] = fact;
                normalized.Add(fact);
                continue;
            }
            var a = AuditJson.Canonicalize(AuditJson.SerializeInternal(existing));
            var b = AuditJson.Canonicalize(AuditJson.SerializeInternal(fact));
            if (a != b) conflicts++;
            duplicates++;
        }
        normalized.Sort(CompareFacts);
        var gaps = new List<SnapshotGap>();
        var scopedTeam = teamId ?? normalized.Select(f => f.TeamId).FirstOrDefault(x => !string.IsNullOrEmpty(x));
        foreach (var group in normalized.Where(f => f is DomainFact && !string.IsNullOrEmpty(f.TeamId)).Cast<DomainFact>().GroupBy(f => f.TeamId, StringComparer.Ordinal))
        {
            var seqs = group.Select(f => f.FeedSeq).Distinct().OrderBy(x => x).ToArray();
            if (seqs.Length == 0) continue;
            var max = seqs[^1];
            var set = seqs.ToHashSet();
            for (long seq = 1; seq <= max; seq++)
            {
                if (!set.Contains(seq)) gaps.Add(new("feed-seq-gap", seq, group.Key, null));
            }
        }
        foreach (var group in normalized.Where(f => f.SourceSeq.HasValue && f.SourceSeq.Value > 0 && !string.IsNullOrEmpty(f.SessionId)).GroupBy(f => f.SessionId, StringComparer.Ordinal))
        {
            var seqs = group.Select(f => f.SourceSeq!.Value).Distinct().OrderBy(x => x).ToArray();
            if (seqs.Length == 0) continue;
            var max = seqs[^1];
            var set = seqs.ToHashSet();
            for (long seq = seqs[0]; seq <= max; seq++)
            {
                if (!set.Contains(seq)) gaps.Add(new("source-seq-gap", seq, group.Key, null));
            }
        }
        var incomplete = forceIncomplete || gaps.Count > 0 || errors.Count > 0 || conflicts > 0;
        return new FactsSnapshot(revision, scopedTeam, normalized, gaps, errors, duplicates, conflicts, incomplete, highWaterMs);
    }

    private static string FactKey(FactBase fact)
    {
        if (!string.IsNullOrWhiteSpace(fact.FactId)) return fact.Type + ":" + fact.FactId;
        if (fact is DomainFact domain && !string.IsNullOrWhiteSpace(domain.EventId)) return "DomainFact:" + domain.EventId;
        return string.Empty;
    }

    private static int CompareFacts(FactBase a, FactBase b)
    {
        var ta = TimeKey(a);
        var tb = TimeKey(b);
        var c = ta.CompareTo(tb);
        if (c != 0) return c;
        c = SeqKey(a).CompareTo(SeqKey(b));
        if (c != 0) return c;
        return string.CompareOrdinal(a.FactId, b.FactId);
    }

    public static long TimeKey(FactBase fact)
    {
        return fact switch
        {
            DomainFact d when d.AtMs > 0 => d.AtMs,
            ToolCallFact c => c.StartedAtMs ?? c.OccurredAtMs,
            TurnFact t => t.StartedAtMs ?? t.OccurredAtMs,
            SessionFact s => s.StartedAtMs ?? s.OccurredAtMs,
            DecisionRecord d => d.DecidedAtMs > 0 ? d.DecidedAtMs : d.OccurredAtMs,
            AuthorityContextFact a => a.ObservedAtMs ?? a.OccurredAtMs,
            _ => fact.OccurredAtMs
        };
    }

    public static long SeqKey(FactBase fact)
    {
        return fact switch
        {
            DomainFact d => d.FeedSeq,
            _ => fact.SourceSeq ?? 0
        };
    }

    public IReadOnlyList<AuthorityContextFact> AuthorityFacts()
    {
        return Facts.OfType<AuthorityContextFact>().OrderByDescending(a => a.AuthoritySeq).ThenByDescending(a => a.OccurredAtMs).ThenBy(a => a.FactId, StringComparer.Ordinal).ToArray();
    }
}

public sealed record EvaluationAuthority
{
    public string? TeamId { get; init; }
    public string? SessionId { get; init; }
    public bool Initialized { get; init; }
    public bool Available { get; init; }
    public string? Status { get; init; }
    public string? LeaderSessionId { get; init; }
    public string? Incarnation { get; init; }
    public long? AuthoritySeq { get; init; }
    public long? LeaderEpoch { get; init; }
    public string? Role { get; init; }
    public long? ObservedAtMs { get; init; }
    public bool? CommanderEnabled { get; init; }
    public bool? CoopEnabled { get; init; }
    public long? CoopExpiresAtMs { get; init; }
    public string? ConfigRevision { get; init; }
    public string? ToolsRevision { get; init; }
    public string? PolicyRevision { get; init; }
    public string? RuleSetRevision { get; init; }
    public IReadOnlyDictionary<string, RuleValue>? Facets { get; init; }
    public bool HasSnapshot { get; init; }
    public bool IsAuthorizable =>
        Initialized && Available && Status == "active" &&
        IsCanonicalIdentifier(TeamId) && !IsUninitializedSentinel(TeamId) &&
        IsCanonicalIdentifier(Incarnation) && !IsUninitializedSentinel(Incarnation) &&
        IsCanonicalIdentifier(LeaderSessionId) &&
        LeaderEpoch is > 0 && AuthoritySeq is > 0 &&
        Role is "leader" or "member" or "reviewer" or "analyst" or "system";

    private static bool IsCanonicalIdentifier(string? value)
    {
        return !string.IsNullOrWhiteSpace(value) && string.Equals(value, value.Trim(), StringComparison.Ordinal);
    }

    private static bool IsUninitializedSentinel(string? value)
    {
        return value is not null && string.Equals(value.Trim(), "uninitialized", StringComparison.OrdinalIgnoreCase);
    }
}

public static class AuthorityProjector
{
    public static EvaluationAuthority FromAuthorityFact(AuthorityContextFact fact)
    {
        Dictionary<string, RuleValue>? facets = null;
        if (fact.Facets is not null)
        {
            facets = new Dictionary<string, RuleValue>(StringComparer.Ordinal);
            foreach (var pair in fact.Facets) facets[pair.Key] = RuleValue.FromJson(pair.Value);
        }
        var projected = new EvaluationAuthority
        {
            TeamId = fact.TeamId,
            SessionId = fact.ActorSessionId ?? fact.SessionId,
            Initialized = fact.Initialized ?? false,
            Available = fact.Available ?? false,
            Status = fact.Status,
            LeaderSessionId = fact.LeaderSessionId,
            Incarnation = fact.Incarnation,
            AuthoritySeq = fact.AuthoritySeq,
            LeaderEpoch = fact.LeaderEpoch,
            Role = fact.Role,
            ObservedAtMs = fact.ObservedAtMs ?? fact.OccurredAtMs,
            CommanderEnabled = fact.CommanderEnabled ?? (fact.Commander == null ? null : fact.Commander.Equals("on", StringComparison.OrdinalIgnoreCase) || fact.Commander.Equals("enabled", StringComparison.OrdinalIgnoreCase)),
            CoopEnabled = fact.Coop?.Enabled ?? fact.CoopEnabled,
            CoopExpiresAtMs = fact.Coop?.ExpiresAtMs ?? fact.CoopExpiresAtMs,
            ConfigRevision = fact.ConfigRevision,
            ToolsRevision = fact.ToolsRevision,
            PolicyRevision = fact.PolicyRevision,
            RuleSetRevision = fact.RuleSetRevision,
            Facets = facets,
            HasSnapshot = false
        };
        return projected with { HasSnapshot = projected.IsAuthorizable };
    }

    public static EvaluationAuthority FromDecision(DecisionRecord decision)
    {
        var flags = decision.ContextFlags;
        var projected = new EvaluationAuthority
        {
            TeamId = decision.TeamId,
            SessionId = decision.SessionId,
            Initialized = flags?.AuthorityInitialized ?? false,
            Available = flags?.AuthorityAvailable ?? false,
            Status = flags?.AuthorityStatus,
            LeaderSessionId = flags?.LeaderSessionId,
            Incarnation = flags?.Incarnation,
            AuthoritySeq = decision.AuthoritySeq ?? decision.ContextFlags?.AuthoritySeq,
            LeaderEpoch = decision.LeaderEpoch ?? decision.ContextFlags?.LeaderEpoch,
            Role = decision.Role ?? decision.Actor?.Role,
            ObservedAtMs = decision.DecidedAtMs,
            CommanderEnabled = decision.ContextFlags?.CommanderEnabled,
            CoopEnabled = decision.ContextFlags?.CoopEnabled,
            CoopExpiresAtMs = decision.ContextFlags?.CoopExpiresAtMs,
            ConfigRevision = decision.ConfigRevision ?? decision.ContextFlags?.ConfigPolicyRevision,
            ToolsRevision = decision.ToolsRevision ?? decision.ContextFlags?.ToolsRevision,
            PolicyRevision = decision.PolicyRevision ?? decision.ContextFlags?.PolicyRevision,
            RuleSetRevision = decision.RuleSetRevision ?? decision.ContextFlags?.RuleSetRevision,
            HasSnapshot = false
        };
        return projected with { HasSnapshot = projected.IsAuthorizable };
    }

    public static EvaluationAuthority Resolve(FactsSnapshot snapshot, AuthorityContextFact? explicitAuthority, EvaluationAuthority? injected, string? teamId, string? sessionId)
    {
        if (injected is not null)
        {
            if (injected.IsAuthorizable) return injected with { HasSnapshot = true };
            return new EvaluationAuthority
            {
                TeamId = injected.TeamId,
                SessionId = injected.SessionId,
                Initialized = injected.Initialized,
                Available = injected.Available,
                Status = injected.Status,
                HasSnapshot = false
            };
        }
        if (explicitAuthority is not null) return FromAuthorityFact(explicitAuthority);
        var team = teamId ?? snapshot.TeamId;
        var matching = snapshot.AuthorityFacts()
            .Where(a => team == null || a.TeamId == team)
            .Where(a => sessionId == null || a.ActorSessionId == sessionId || a.SessionId == sessionId || a.ActorSessionId == null)
            .ToArray();
        if (matching.Length > 0) return FromAuthorityFact(matching[0]);
        var decision = snapshot.Facts.OfType<DecisionRecord>()
            .Where(d => team == null || d.TeamId == team)
            .Where(d => sessionId == null || d.SessionId == sessionId)
            .OrderByDescending(d => d.DecidedAtMs)
            .ThenBy(d => d.RecordId, StringComparer.Ordinal)
            .FirstOrDefault();
        if (decision is not null) return FromDecision(decision);
        return new EvaluationAuthority { TeamId = team, SessionId = sessionId, HasSnapshot = false, Status = "authority_missing" };
    }
}
