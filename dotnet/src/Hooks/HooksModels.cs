using System.Text.Json.Serialization;

namespace DshMossTeam.Hooks;

public static class HookProtocol
{
    public const string Version = "1.0";
    public const string ContractVersion = "moss-team/hooks/v1";
    public const string ToolsPreExecute = "tools/pre-execute";
    public const string ToolsPostExecute = "tools/post-execute";
    public const string AgentPreStep = "agent/pre-step";
    public const string SessionEvent = "session/event";
    public const string AgentCreated = "agent/created";
    public const string ToolsChange = "tools/change";
    public const string ToolsResult = "tools/result";
    public const string TurnStart = "turn/start";
    public const string TurnEnd = "turn/end";
    public const string AgentIdle = "agent/idle";
    public const string AgentClosed = "agent/closed";
    public const string Facts = "facts";
    public const string ContextPrune = "context/prune";
    public const string Batch = "batch";
}

public sealed record HookSpec(string Name, string[] ShortNames, string Kind, bool Sync, bool Droppable, string[] AllowedOutcomes, int MaxDeadlineMs, string Criticality);

public static class HookRegistry
{
    private static readonly string[] Decision = ["continue", "deny", "warn", "error"];
    private static readonly string[] NonDenyDecision = ["continue", "prompt", "warn", "error"];
    private static readonly string[] Observe = ["continue", "warn"];
    private static readonly string[] Lifecycle = ["continue", "warn", "error"];

    public static readonly IReadOnlyList<HookSpec> All =
    [
        new(HookProtocol.ToolsPreExecute, ["pre-execute", "preExecute", "tools/pre-execute"], "decision", true, false, Decision, 500, "critical"),
        new(HookProtocol.ToolsPostExecute, ["post-execute", "postExecute", "tools/post-execute"], "decision", true, false, NonDenyDecision, 500, "critical"),
        new(HookProtocol.AgentPreStep, ["pre-step", "preStep", "agent/pre-step"], "decision", true, false, NonDenyDecision, 900, "critical"),
        new(HookProtocol.SessionEvent, ["session/event", "sessionEvent", "event"], "observation", false, false, Observe, 2000, "critical"),
        new(HookProtocol.AgentCreated, ["agent/created", "agentCreated", "created"], "lifecycle", true, true, Lifecycle, 1000, "bestEffort"),
        new(HookProtocol.ToolsChange, ["tools/change", "toolsChange", "change"], "observation", false, true, Observe, 1000, "bestEffort"),
        new(HookProtocol.ToolsResult, ["tools/result", "toolsResult", "result"], "observation", false, true, Observe, 1000, "bestEffort"),
        new(HookProtocol.TurnStart, ["turn/start", "turnStart", "turn-start"], "lifecycle", false, true, Observe, 1000, "bestEffort"),
        new(HookProtocol.TurnEnd, ["turn/end", "turnEnd", "turn-end"], "lifecycle", false, true, Observe, 1000, "bestEffort"),
        new(HookProtocol.AgentIdle, ["agent/idle", "agentIdle", "idle"], "observation", false, true, Observe, 1000, "bestEffort"),
        new(HookProtocol.AgentClosed, ["agent/closed", "agentClosed", "closed"], "lifecycle", false, true, Lifecycle, 1000, "bestEffort"),
        new(HookProtocol.Facts, ["facts", "audit/facts"], "observation", false, false, Observe, 2000, "critical"),
        new(HookProtocol.ContextPrune, ["context/prune", "contextPrune", "context-prune"], "decision", true, false, NonDenyDecision, 1500, "bestEffort"),
    ];

    private static readonly Dictionary<string, HookSpec> ByName = All.ToDictionary(x => x.Name, StringComparer.Ordinal);

    public static HookSpec? Find(string hookName) => ByName.TryGetValue(hookName, out var spec) ? spec : null;
    public static bool IsKnown(string hookName) => ByName.ContainsKey(hookName);
}

public sealed record SessionBinding(string TeamId, string Role, string? MemberId);

public sealed class RegisteredSession
{
    public required string SessionId { get; init; }
    public required string AdapterInstanceId { get; init; }
    public required SessionBinding Binding { get; init; }
    public long? LeaderEpochAtRegistration { get; init; }
}

public sealed class HooksOptions
{
    public string AdapterToken { get; set; } = "";
    public string AdminToken { get; set; } = "";
    public string PanelToken { get; set; } = "";
    public string ServerName { get; set; } = "dsh-moss-team";
    public string ServerVersion { get; set; } = "0.1.0-s1b";
    public string ServerInstanceId { get; set; } = Guid.NewGuid().ToString("N");
    public int MaxRequestBytes { get; set; } = 262_144;
    public int MaxBatchBytes { get; set; } = 1_048_576;
    public int MaxBatchItems { get; set; } = 100;
    public int MaxResponseBytes { get; set; } = 1_048_576;
    public int MaxToolRequestBytes { get; set; } = 262_144;
    public double RateLimitPerSecond { get; set; } = 500;
    public int RateLimitBurst { get; set; } = 500;
    public int MaxConcurrentPerToken { get; set; } = 32;
    public int DecisionCacheTtlMs { get; set; } = 120_000;
    public int DecisionCacheCapacity { get; set; } = 2048;
    public int ObservationLedgerCapacity { get; set; } = 8192;
    public int PolicyEvaluationTimeoutMs { get; set; } = 1500;
    public int AuditWriteTimeoutMs { get; set; } = 5000;
}

public sealed class ProtocolInfo
{
    public int Major { get; set; } = 1;
    public int Minor { get; set; } = 0;
}

public sealed class HookErrorInfo
{
    public string Kind { get; set; } = "non-policy-error";
    public string Code { get; set; } = "authority_unavailable";
    public bool Retryable { get; set; }
    public List<string>? Flags { get; set; }
    public Dictionary<string, object?>? Details { get; set; }
}

public sealed class HookAuthorityInfo
{
    public long AuthoritySeq { get; set; }
    public long LeaderEpoch { get; set; }
}

public sealed class HookResponse
{
    public string ProtocolVersion { get; set; } = HookProtocol.Version;
    public string RequestId { get; set; } = "";
    public string Outcome { get; set; } = "error";
    public string? Source { get; set; }
    public string? ReasonCode { get; set; }
    public string? MessageCode { get; set; }
    public HookErrorInfo? Error { get; set; }
    public List<object> Actions { get; set; } = [];
    public List<object> Effects { get; set; } = [];
    public Dictionary<string, object?> Extensions { get; set; } = [];
    public HookAuthorityInfo? Authority { get; set; }
    public long? DurationMs { get; set; }
    public bool? Retryable { get; set; }
}

public sealed class HttpErrorBody
{
    public string Code { get; set; } = "internal_error";
    public string Message { get; set; } = "internal error";
    public bool Retryable { get; set; }
    public Dictionary<string, object?>? Details { get; set; }
    public long? RetryAfterMs { get; set; }
    public bool? Executed { get; set; }
}

public sealed class HttpErrorEnvelope
{
    [JsonPropertyName("v")] public int V { get; set; } = 1;
    public ProtocolInfo Protocol { get; set; } = new();
    public string? RequestId { get; set; }
    public HttpErrorBody Error { get; set; } = new();
}

public sealed class ParsedHookRequest
{
    public required string ProtocolVersion { get; init; }
    public required string RequestId { get; init; }
    public required string HookName { get; init; }
    public required string Hook { get; init; }
    public required string SessionId { get; init; }
    public SessionBinding? Binding { get; init; }
    public string? CallId { get; init; }
    public string? ToolName { get; init; }
    public string? ArgumentsJson { get; init; }
    public long OccurredAtMs { get; init; }
    public long Seq { get; init; }
    public string? IdempotencyKey { get; init; }
    public required string Fingerprint { get; init; }
}

public sealed class HookProcessingResult
{
    public int HttpStatus { get; init; } = 200;
    public HookResponse? Response { get; init; }
    public HttpErrorEnvelope? Error { get; init; }
    public object? BatchBody { get; init; }
}

public sealed class BootstrapSessionBinding
{
    public string SessionId { get; set; } = "";
    public string TeamId { get; set; } = "";
    public string Role { get; set; } = "";
    public string? MemberId { get; set; }
    public long? LeaderEpoch { get; set; }
}

public sealed class BootstrapRequest
{
    public string AdapterInstanceId { get; set; } = "";
    public List<BootstrapSessionBinding> Bindings { get; set; } = [];
}

public sealed class ToolDispatchRequest
{
    public string? ToolVersion { get; set; }
    public System.Text.Json.JsonElement Arguments { get; set; }
    public string? CommandId { get; set; }
    public string? RequestId { get; set; }
    public string? CorrelationId { get; set; }
    public string? CausationId { get; set; }
    public System.Text.Json.JsonElement? ClientInfo { get; set; }
}
