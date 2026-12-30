using System.Collections.Concurrent;
using DshMossTeam.Platform;

namespace DshMossTeam.Hooks;

public sealed class HookAuditAuthority
{
    public string Incarnation { get; init; } = "";
    public string LeaderSessionId { get; init; } = "";
    public long LeaderEpoch { get; init; }
    public long AuthoritySeq { get; init; }
    public long ConfigRevision { get; init; }
    public bool CommanderEnabled { get; init; }
    public bool CooperativeEnabled { get; init; }
    public string Status { get; init; } = "";
    public bool Initialized { get; init; }

    public static HookAuditAuthority From(AuthoritySnapshot snapshot) => new()
    {
        Incarnation = snapshot.Incarnation,
        LeaderSessionId = snapshot.LeaderSessionId ?? "",
        LeaderEpoch = snapshot.LeaderEpoch,
        AuthoritySeq = snapshot.AuthoritySeq,
        ConfigRevision = snapshot.ConfigRevision,
        CommanderEnabled = snapshot.CommanderEnabled,
        CooperativeEnabled = snapshot.CooperativeEnabled,
        Status = snapshot.Status,
        Initialized = snapshot.Initialized,
    };
}

public sealed class HookAuditContext
{
    public string RequestId { get; init; } = "";
    public string HookName { get; init; } = "";
    public string TeamId { get; init; } = "";
    public string SessionId { get; init; } = "";
    public string Role { get; init; } = "";
    public string? MemberId { get; init; }
    public string Actor { get; init; } = "";
    public long? LeaderEpochAtRegistration { get; init; }
    public HookAuditAuthority? Authority { get; init; }
    public string? ToolName { get; init; }
    public string ToolCategory { get; init; } = "unknown";
    public string? ToolCallId { get; init; }
    public string? CommandId { get; init; }
    public string? EventId { get; init; }
    public string? CorrelationId { get; init; }
    public string? CausationId { get; init; }
    public long OccurredAtMs { get; init; }
    public string? IdempotencyKey { get; init; }
    public long Seq { get; init; }
    public Dictionary<string, bool> ContextFlags { get; init; } = [];
}

public sealed class HookPolicyVerdict
{
    public string Outcome { get; init; } = "allow";
    public string? RuleId { get; init; }
    public string? RuleVersion { get; init; }
    public string? ReasonCode { get; init; }
    public string? MessageCode { get; init; }
    public string? TemplateId { get; init; }
    public Dictionary<string, object?>? Info { get; init; }
}

public sealed class HookAuditDecisionCandidate
{
    public string DecisionId { get; init; } = "";
    public string HookName { get; init; } = "";
    public string Outcome { get; init; } = "allow";
    public string PolicyOutcome { get; init; } = "allow";
    public string Source { get; init; } = "orleans-authority";
    public string? ReasonCode { get; init; }
    public string? MessageCode { get; init; }
    public string? RuleId { get; init; }
    public string? RuleVersion { get; init; }
    public string? TemplateId { get; init; }
    public string? ToolName { get; init; }
    public string? ToolCallId { get; init; }
    public long DecidedAtMs { get; init; }
    public long? LatencyMs { get; init; }
    public HookAuditContext Context { get; init; } = new();
}

public sealed class HookAuditToolCallCandidate
{
    public HookAuditContext Context { get; init; } = new();
    public string ToolName { get; init; } = "";
    public string ToolCategory { get; init; } = "unknown";
    public string ToolCallId { get; init; } = "";
    public string? DecisionId { get; init; }
    public string? CommandId { get; init; }
    public string Status { get; init; } = "error";
    public string Outcome { get; init; } = "unknown";
    public string? ErrorCode { get; init; }
    public long StartedAtMs { get; init; }
    public long EndedAtMs { get; init; }
    public long DurationMs { get; init; }
    public int Attempts { get; init; } = 1;
    public long? ResultSizeBytes { get; init; }
    public bool? ResultTruncated { get; init; }
    public int? ResultItemCount { get; init; }
}

public sealed class HookAuditObservationCandidate
{
    public HookAuditContext Context { get; init; } = new();
    public string HookName { get; init; } = "";
    public string Kind { get; init; } = "event";
    public string? TurnId { get; init; }
    public string SourceKind { get; init; } = "observation";
    public IReadOnlyList<string> SelfIds { get; init; } = [];
    public string? EventId { get; init; }
    public long Seq { get; init; }
    public long ObservedAtMs { get; init; }
    public bool Authoritative { get; init; }
}

public sealed class HookAuditCorrelation
{
    public string? ToolCallId { get; init; }
    public string? RequestId { get; init; }
    public string? EventId { get; init; }
    public string? CommandId { get; init; }
    public string? CorrelationId { get; init; }
    public string? CausationId { get; init; }
}

public interface IHookAuditSink
{
    ValueTask<HookPolicyVerdict?> EvaluatePreExecuteAsync(HookAuditContext context, CancellationToken cancellationToken = default) => ValueTask.FromResult<HookPolicyVerdict?>(null);
    ValueTask RecordPolicyDecisionAsync(HookAuditDecisionCandidate decision, CancellationToken cancellationToken = default) => ValueTask.CompletedTask;
    ValueTask RecordToolCallAsync(HookAuditToolCallCandidate toolCall, CancellationToken cancellationToken = default) => ValueTask.CompletedTask;
    ValueTask RecordObservationAsync(HookAuditObservationCandidate observation, CancellationToken cancellationToken = default) => ValueTask.CompletedTask;
}

public sealed class NoopHookAuditSink : IHookAuditSink
{
}

public sealed class HookAuditCorrelationRegistry
{
    private sealed record Entry(string DecisionId, string? RequestId, string? EventId, string? CommandId, string? CorrelationId, string? CausationId, string Outcome);
    private readonly object _gate = new();
    private readonly Dictionary<string, Entry> _byCall = new(StringComparer.Ordinal);
    private readonly Queue<string> _order = new();
    private readonly int _capacity;

    public HookAuditCorrelationRegistry(int capacity = 4096) { _capacity = Math.Max(1, capacity); }

    public void Record(string sessionId, string toolCallId, HookAuditDecisionCandidate decision)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || string.IsNullOrWhiteSpace(toolCallId)) return;
        var key = sessionId + "|" + toolCallId;
        lock (_gate)
        {
            if (!_byCall.ContainsKey(key)) _order.Enqueue(key);
            _byCall[key] = new Entry(decision.DecisionId, decision.Context.RequestId, decision.Context.EventId, decision.Context.CommandId, decision.Context.CorrelationId, decision.Context.CausationId, decision.Outcome);
            while (_byCall.Count > _capacity && _order.Count > 0)
            {
                var old = _order.Dequeue();
                if (!string.Equals(old, key, StringComparison.Ordinal)) _byCall.Remove(old);
            }
        }
    }

    public HookAuditCorrelation? Resolve(string sessionId, string? toolCallId)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || string.IsNullOrWhiteSpace(toolCallId)) return null;
        lock (_gate)
        {
            if (!_byCall.TryGetValue(sessionId + "|" + toolCallId, out var entry)) return null;
            return new HookAuditCorrelation { ToolCallId = toolCallId, RequestId = entry.RequestId, EventId = entry.EventId, CommandId = entry.CommandId, CorrelationId = entry.CorrelationId, CausationId = entry.CausationId };
        }
    }

    public string? DecisionIdOf(string sessionId, string? toolCallId)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || string.IsNullOrWhiteSpace(toolCallId)) return null;
        lock (_gate) return _byCall.TryGetValue(sessionId + "|" + toolCallId, out var entry) ? entry.DecisionId : null;
    }
}
