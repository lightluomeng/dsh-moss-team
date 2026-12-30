namespace DshMossTeam.Audit;

public sealed class ToolCallProjection
{
    public string ToolCallId { get; set; } = string.Empty;
    public string? TurnId { get; set; }
    public string? SessionId { get; set; }
    public string ToolName { get; set; } = string.Empty;
    public string ToolCategory { get; set; } = "unknown";
    public string Status { get; set; } = "unknown";
    public string? Outcome { get; set; }
    public string? DecisionId { get; set; }
    public int Attempts { get; set; } = 1;
    public int? TruncatedCount { get; set; }
    public string? ErrorCode { get; set; }
    public long? DurationMs { get; set; }
    public long StartedAtMs { get; set; }
    public int? StepNo { get; set; }
    public List<string> FactIds { get; set; } = new();
}

public sealed class TurnProjectionEntry
{
    public string TurnId { get; set; } = string.Empty;
    public string? SessionId { get; set; }
    public string? TeamId { get; set; }
    public string SourceKind { get; set; } = "unknown";
    public string? RoleAtStart { get; set; }
    public string Status { get; set; } = "unknown";
    public string? RawStatus { get; set; }
    public long? StartedAtMs { get; set; }
    public long? EndedAtMs { get; set; }
    public long? DurationMs { get; set; }
    public string? DurationNullReason { get; set; }
    public long? SessionTurnNo { get; set; }
    public long? LeaderEpochAtStart { get; set; }
    public string? Provider { get; set; }
    public string? Model { get; set; }
    public TokenUsage? Usage { get; set; }
    public TurnTiming? Timing { get; set; }
    public int? StepCount { get; set; }
    public int ToolCallCount { get; set; }
    public int ErrorCount { get; set; }
    public int TotalAttempts { get; set; }
    public string? FinalOutcome { get; set; }
    public List<string> DecisionIds { get; set; } = new();
    public List<string> FactIds { get; set; } = new();
    public List<ToolCallProjection> ToolCalls { get; set; } = new();
    public bool Terminal { get; set; }
    public bool Incomplete { get; set; }
    public string? SourceWatermark { get; set; }
}

public sealed class TurnProjectionState
{
    public Dictionary<string, TurnProjectionEntry> Turns { get; set; } = new(StringComparer.Ordinal);
    public List<ToolCallProjection> OrphanToolCalls { get; set; } = new();
    public List<string> RejectedReopens { get; set; } = new();
}

public static class TurnProjection
{
    public static TurnProjectionState Build(IEnumerable<FactBase> facts)
    {
        var ordered = facts.OrderBy(FactsSnapshot.TimeKey).ThenBy(FactsSnapshot.SeqKey).ThenBy(f => f.FactId, StringComparer.Ordinal).ToArray();
        var state = new TurnProjectionState();
        foreach (var fact in ordered)
        {
            Apply(state, fact);
        }
        return state;
    }

    public static void AppendFacts(TurnProjectionState state, IEnumerable<FactBase> facts)
    {
        foreach (var fact in facts.OrderBy(FactsSnapshot.TimeKey).ThenBy(FactsSnapshot.SeqKey).ThenBy(f => f.FactId, StringComparer.Ordinal))
        {
            Apply(state, fact);
        }
    }

    private static void Apply(TurnProjectionState state, FactBase fact)
    {
        switch (fact)
        {
            case TurnFact turn:
                ApplyTurn(state, turn);
                break;
            case ToolCallFact tool:
                ApplyTool(state, tool);
                break;
            case DecisionRecord decision:
                ApplyDecision(state, decision);
                break;
        }
    }

    private static void ApplyTurn(TurnProjectionState state, TurnFact turn)
    {
        if (string.IsNullOrWhiteSpace(turn.TurnId)) return;
        if (!state.Turns.TryGetValue(turn.TurnId, out var entry))
        {
            entry = new TurnProjectionEntry { TurnId = turn.TurnId, Incomplete = true };
            state.Turns[turn.TurnId] = entry;
        }
        var incomingStatus = AuditVocabulary.NormalizeTurnStatus(turn.Status);
        var incomingTerminal = incomingStatus is "closed" or "aborted" or "failed";
        if (entry.Terminal && !incomingTerminal)
        {
            if (!state.RejectedReopens.Contains(turn.TurnId)) state.RejectedReopens.Add(turn.TurnId);
            return;
        }
        if (entry.Terminal && incomingTerminal && entry.Status != incomingStatus)
        {
            if (!state.RejectedReopens.Contains(turn.TurnId)) state.RejectedReopens.Add(turn.TurnId);
            return;
        }
        entry.SessionId ??= turn.SessionId;
        entry.TeamId ??= turn.TeamId;
        if (!string.IsNullOrEmpty(turn.SourceKind)) entry.SourceKind = turn.SourceKind;
        entry.RoleAtStart = turn.RoleAtStart ?? entry.RoleAtStart;
        entry.RawStatus = turn.Status;
        entry.Status = incomingStatus;
        entry.Terminal = incomingTerminal;
        entry.StartedAtMs = turn.StartedAtMs ?? entry.StartedAtMs ?? (turn.OccurredAtMs > 0 ? turn.OccurredAtMs : null);
        entry.EndedAtMs = turn.EndedAtMs ?? entry.EndedAtMs;
        entry.SessionTurnNo = turn.SessionTurnNo ?? entry.SessionTurnNo;
        entry.LeaderEpochAtStart = turn.LeaderEpochAtStart ?? entry.LeaderEpochAtStart;
        entry.Provider = turn.Provider ?? entry.Provider;
        entry.Model = turn.Model ?? entry.Model;
        entry.Timing = turn.Timing ?? entry.Timing;
        entry.StepCount = turn.StepCount ?? entry.StepCount;
        entry.FinalOutcome = turn.FinalOutcome ?? entry.FinalOutcome;
        if (turn.Usage is not null) entry.Usage = turn.Usage;
        if (turn.SourceWatermark is not null) entry.SourceWatermark = $"{turn.SourceWatermark.Generation}:{turn.SourceWatermark.LastAppliedSourceSeq}";
        if (!entry.FactIds.Contains(turn.FactId)) entry.FactIds.Add(turn.FactId);
        if (turn.DurationMs.HasValue) entry.DurationMs = turn.DurationMs;
        else if (entry.StartedAtMs.HasValue && entry.EndedAtMs.HasValue) entry.DurationMs = entry.EndedAtMs.Value - entry.StartedAtMs.Value;
        else entry.DurationNullReason = "endedAtMs-or-startedAtMs-missing";
        entry.Incomplete = entry.Status == "unknown" || !entry.StartedAtMs.HasValue;
        if (!string.IsNullOrWhiteSpace(turn.TurnId) && entry.ToolCalls.Count == 0 && state.OrphanToolCalls.Count > 0)
        {
            var matched = state.OrphanToolCalls.Where(t => t.SessionId == turn.SessionId && (string.IsNullOrWhiteSpace(t.TurnId) || t.TurnId == turn.TurnId)).ToArray();
            foreach (var orphan in matched)
            {
                state.OrphanToolCalls.Remove(orphan);
                entry.ToolCalls.Add(orphan);
            }
            RecomputeCounts(entry);
        }
    }

    private static void ApplyTool(TurnProjectionState state, ToolCallFact tool)
    {
        TurnProjectionEntry? entry = null;
        if (!string.IsNullOrWhiteSpace(tool.TurnId)) state.Turns.TryGetValue(tool.TurnId, out entry);
        if (entry is null && !string.IsNullOrWhiteSpace(tool.SessionId))
        {
            entry = state.Turns.Values.Where(t => t.SessionId == tool.SessionId).OrderByDescending(t => t.StartedAtMs ?? long.MinValue).ThenBy(t => t.TurnId, StringComparer.Ordinal).FirstOrDefault();
        }
        if (entry is null)
        {
            var orphan = state.OrphanToolCalls.FirstOrDefault(t => t.ToolCallId == tool.ToolCallId);
            if (orphan is null)
            {
                orphan = new ToolCallProjection { ToolCallId = tool.ToolCallId };
                state.OrphanToolCalls.Add(orphan);
            }
            MergeTool(orphan, tool);
            return;
        }
        var existing = entry.ToolCalls.FirstOrDefault(t => t.ToolCallId == tool.ToolCallId);
        if (existing is null)
        {
            existing = new ToolCallProjection { ToolCallId = tool.ToolCallId };
            entry.ToolCalls.Add(existing);
        }
        MergeTool(existing, tool);
        RecomputeCounts(entry);
        if (!entry.FactIds.Contains(tool.FactId)) entry.FactIds.Add(tool.FactId);
        entry.ToolCallCount = entry.ToolCalls.Count;
    }

    private static void MergeTool(ToolCallProjection target, ToolCallFact tool)
    {
        target.TurnId ??= tool.TurnId;
        target.SessionId ??= tool.SessionId;
        if (target.ToolName.Length == 0) target.ToolName = tool.ToolName;
        if (target.ToolCategory == "unknown") target.ToolCategory = tool.ToolCategory;
        target.Status = AuditVocabulary.NormalizeToolStatus(tool);
        target.Outcome = AuditVocabulary.NormalizeToolOutcome(tool);
        target.DecisionId = tool.DecisionId ?? target.DecisionId;
        target.Attempts = Math.Max(target.Attempts, tool.Attempts ?? 1);
        target.TruncatedCount = tool.TruncatedCount ?? target.TruncatedCount;
        target.ErrorCode = tool.ErrorCode ?? target.ErrorCode;
        target.DurationMs = tool.DurationMs ?? target.DurationMs;
        target.StartedAtMs = tool.StartedAtMs ?? tool.OccurredAtMs;
        target.StepNo = tool.StepNo ?? target.StepNo;
        if (!string.IsNullOrEmpty(tool.FactId) && !target.FactIds.Contains(tool.FactId)) target.FactIds.Add(tool.FactId);
    }

    private static void RecomputeCounts(TurnProjectionEntry entry)
    {
        entry.ToolCallCount = entry.ToolCalls.Count;
        entry.TotalAttempts = entry.ToolCalls.Sum(t => Math.Max(1, t.Attempts));
        entry.ErrorCount = entry.ToolCalls.Count(t => t.Status is "error" or "timeout");
    }

    private static void ApplyDecision(TurnProjectionState state, DecisionRecord decision)
    {
        var entry = state.Turns.Values.FirstOrDefault(t => !string.IsNullOrEmpty(decision.TurnId) && t.TurnId == decision.TurnId)
                    ?? state.Turns.Values.FirstOrDefault(t => !string.IsNullOrEmpty(decision.DecisionId) && t.DecisionIds.Contains(decision.DecisionId));
        if (entry is not null && !string.IsNullOrEmpty(decision.DecisionId) && !entry.DecisionIds.Contains(decision.DecisionId)) entry.DecisionIds.Add(decision.DecisionId);
        if (entry is null) return;
        if (!string.IsNullOrEmpty(decision.ToolCallId))
        {
            var tool = entry.ToolCalls.FirstOrDefault(t => t.ToolCallId == decision.ToolCallId);
            if (tool is not null && !string.IsNullOrEmpty(decision.DecisionId)) tool.DecisionId = decision.DecisionId;
        }
        if (!string.IsNullOrEmpty(decision.RecordId) && !entry.FactIds.Contains(decision.RecordId)) entry.FactIds.Add(decision.RecordId);
    }
}
