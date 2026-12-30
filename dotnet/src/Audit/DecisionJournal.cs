namespace DshMossTeam.Audit;

public sealed class DecisionJournalState
{
    public List<DecisionRecord> Decisions { get; set; } = new();
    public Dictionary<string, List<string>> DecisionToToolCalls { get; set; } = new(StringComparer.Ordinal);
    public Dictionary<string, List<string>> ToolCallToDecisions { get; set; } = new(StringComparer.Ordinal);
    public Dictionary<string, string> DecisionToCommand { get; set; } = new(StringComparer.Ordinal);
    public Dictionary<string, string> DecisionToEvent { get; set; } = new(StringComparer.Ordinal);
}

public sealed record AuditTrace(
    IReadOnlyList<string> DecisionIds,
    IReadOnlyList<string> ToolCallIds,
    IReadOnlyList<string> CommandIds,
    IReadOnlyList<string> EventIds,
    IReadOnlyList<string> FindingIds,
    IReadOnlyList<string> EvidenceRefs,
    IReadOnlyList<DecisionRecord> Decisions);

public static class DecisionJournal
{
    public static DecisionJournalState Build(IEnumerable<FactBase> facts)
    {
        var state = new DecisionJournalState();
        var list = facts.ToArray();
        foreach (var decision in list.OfType<DecisionRecord>().OrderBy(d => d.DecidedAtMs).ThenBy(d => d.RecordId, StringComparer.Ordinal))
        {
            Append(state, decision);
        }
        foreach (var tool in list.OfType<ToolCallFact>())
        {
            if (!string.IsNullOrWhiteSpace(tool.ToolCallId) && !string.IsNullOrWhiteSpace(tool.DecisionId))
            {
                LinkToolCall(state, tool.DecisionId!, tool.ToolCallId);
            }
        }
        return state;
    }

    public static void AppendFacts(DecisionJournalState state, IEnumerable<FactBase> facts)
    {
        var list = facts.ToArray();
        foreach (var decision in list.OfType<DecisionRecord>().OrderBy(d => d.DecidedAtMs).ThenBy(d => d.RecordId, StringComparer.Ordinal))
        {
            Append(state, decision);
        }
        foreach (var tool in list.OfType<ToolCallFact>())
        {
            if (!string.IsNullOrWhiteSpace(tool.ToolCallId) && !string.IsNullOrWhiteSpace(tool.DecisionId))
            {
                LinkToolCall(state, tool.DecisionId!, tool.ToolCallId);
            }
        }
    }

    public static bool Append(DecisionJournalState state, DecisionRecord decision)
    {
        if (state.Decisions.Any(d => d.DecisionId == decision.DecisionId)) return false;
        state.Decisions.Add(decision);
        state.Decisions.Sort((a, b) =>
        {
            var c = a.DecidedAtMs.CompareTo(b.DecidedAtMs);
            return c != 0 ? c : string.CompareOrdinal(a.RecordId, b.RecordId);
        });
        if (!string.IsNullOrWhiteSpace(decision.ToolCallId)) LinkToolCall(state, decision.DecisionId, decision.ToolCallId!);
        if (!string.IsNullOrWhiteSpace(decision.CommandId)) state.DecisionToCommand[decision.DecisionId] = decision.CommandId!;
        if (!string.IsNullOrWhiteSpace(decision.EventId)) state.DecisionToEvent[decision.DecisionId] = decision.EventId!;
        return true;
    }

    public static void LinkToolCall(DecisionJournalState state, string decisionId, string toolCallId)
    {
        if (!state.DecisionToToolCalls.TryGetValue(decisionId, out var tools)) state.DecisionToToolCalls[decisionId] = tools = new List<string>();
        if (!tools.Contains(toolCallId)) tools.Add(toolCallId);
        if (!state.ToolCallToDecisions.TryGetValue(toolCallId, out var decisions)) state.ToolCallToDecisions[toolCallId] = decisions = new List<string>();
        if (!decisions.Contains(decisionId)) decisions.Add(decisionId);
    }

    public static AuditTrace Trace(DecisionJournalState state, IEnumerable<AuditFinding> findings, string? decisionId = null, string? toolCallId = null, string? commandId = null, string? eventId = null)
    {
        var decisionIds = new HashSet<string>(StringComparer.Ordinal);
        var toolIds = new HashSet<string>(StringComparer.Ordinal);
        var commandIds = new HashSet<string>(StringComparer.Ordinal);
        var eventIds = new HashSet<string>(StringComparer.Ordinal);
        if (!string.IsNullOrWhiteSpace(decisionId))
        {
            decisionIds.Add(decisionId!);
            if (state.DecisionToToolCalls.TryGetValue(decisionId!, out var linkedTools)) foreach (var id in linkedTools) toolIds.Add(id);
            if (state.DecisionToCommand.TryGetValue(decisionId!, out var cmd)) commandIds.Add(cmd);
            if (state.DecisionToEvent.TryGetValue(decisionId!, out var ev)) eventIds.Add(ev);
        }
        if (!string.IsNullOrWhiteSpace(toolCallId))
        {
            toolIds.Add(toolCallId!);
            if (state.ToolCallToDecisions.TryGetValue(toolCallId!, out var linkedDecisions)) foreach (var id in linkedDecisions) decisionIds.Add(id);
        }
        if (!string.IsNullOrWhiteSpace(commandId)) commandIds.Add(commandId!);
        if (!string.IsNullOrWhiteSpace(eventId)) eventIds.Add(eventId!);
        foreach (var decision in state.Decisions)
        {
            if (decisionIds.Contains(decision.DecisionId) || (!string.IsNullOrWhiteSpace(decision.ToolCallId) && toolIds.Contains(decision.ToolCallId!)) ||
                (!string.IsNullOrWhiteSpace(decision.CommandId) && commandIds.Contains(decision.CommandId!)) || (!string.IsNullOrWhiteSpace(decision.EventId) && eventIds.Contains(decision.EventId!)))
            {
                decisionIds.Add(decision.DecisionId);
                if (!string.IsNullOrWhiteSpace(decision.ToolCallId)) toolIds.Add(decision.ToolCallId!);
                if (!string.IsNullOrWhiteSpace(decision.CommandId)) commandIds.Add(decision.CommandId!);
                if (!string.IsNullOrWhiteSpace(decision.EventId)) eventIds.Add(decision.EventId!);
                if (state.DecisionToToolCalls.TryGetValue(decision.DecisionId, out var linked)) foreach (var id in linked) toolIds.Add(id);
            }
        }
        var findingIds = new HashSet<string>(StringComparer.Ordinal);
        var evidence = new HashSet<string>(StringComparer.Ordinal);
        foreach (var finding in findings)
        {
            var matches = (!string.IsNullOrWhiteSpace(finding.DecisionId) && decisionIds.Contains(finding.DecisionId!)) ||
                          (!string.IsNullOrWhiteSpace(finding.ToolCallId) && toolIds.Contains(finding.ToolCallId!)) ||
                          (!string.IsNullOrWhiteSpace(finding.CommandId) && commandIds.Contains(finding.CommandId!)) ||
                          (!string.IsNullOrWhiteSpace(finding.EventId) && eventIds.Contains(finding.EventId!)) ||
                          finding.EvidenceRefs.Any(r => decisionIds.Contains(r) || toolIds.Contains(r) || commandIds.Contains(r) || eventIds.Contains(r));
            if (!matches) continue;
            findingIds.Add(finding.FindingId);
            foreach (var r in finding.EvidenceRefs) evidence.Add(r);
        }
        var decisions = state.Decisions.Where(d => decisionIds.Contains(d.DecisionId)).ToArray();
        foreach (var d in decisions) foreach (var r in d.EvidenceRefs) evidence.Add(r);
        return new AuditTrace(decisionIds.OrderBy(x => x, StringComparer.Ordinal).ToArray(), toolIds.OrderBy(x => x, StringComparer.Ordinal).ToArray(), commandIds.OrderBy(x => x, StringComparer.Ordinal).ToArray(), eventIds.OrderBy(x => x, StringComparer.Ordinal).ToArray(), findingIds.OrderBy(x => x, StringComparer.Ordinal).ToArray(), evidence.OrderBy(x => x, StringComparer.Ordinal).ToArray(), decisions);
    }
}
