namespace DshMossTeam.Audit;

public enum AggregateOperation
{
    None,
    Count,
    Sum,
    Avg,
    Min,
    Max,
    DistinctCount,
    Consecutive
}

public enum UnknownBehavior
{
    NotEvaluated,
    Warn,
    Deny
}

public sealed record RuleScope
{
    public IReadOnlyList<string> FactTypes { get; init; } = Array.Empty<string>();
    public IReadOnlyList<string>? Roles { get; init; }
    public IReadOnlyList<string>? Tools { get; init; }
    public IReadOnlyList<string>? ToolCategories { get; init; }
    public IReadOnlyList<string>? Members { get; init; }
    public IReadOnlyList<string>? TeamIds { get; init; }
    public IReadOnlyList<string>? Hooks { get; init; }
    public IReadOnlyList<string>? SessionKinds { get; init; }
}

public sealed record RuleWindowSpec
{
    public string Select { get; init; } = "atMs";
    public long? Ms { get; init; }
    public long? SeqSpan { get; init; }
    public bool Present { get; init; }
}

public sealed record RuleEmitSpec
{
    public string Severity { get; init; } = "info";
    public string MessageCode { get; init; } = string.Empty;
    public string TemplateId { get; init; } = string.Empty;
    public string? TemplateRevision { get; init; }
    public IReadOnlyDictionary<string, RuleValue> TypedParams { get; init; } = new Dictionary<string, RuleValue>();
    public IReadOnlyDictionary<string, string>? ParamsFrom { get; init; }
    public string Effect { get; init; } = "remind";
    public string? ReasonCode { get; init; }
    public long CooldownMs { get; init; }
}

public sealed record RuleLimitsSpec
{
    public int MaxFactsPerWindow { get; init; } = 10000;
    public int MaxDepth { get; init; } = 16;
    public int MaxGroups { get; init; } = 10000;
    public int MaxFindingsPerEval { get; init; } = 100;
    public int MaxNodes { get; init; } = 128;
}

public sealed record RuleOrderBy
{
    public string Field { get; init; } = "atMs";
    public bool Descending { get; init; }
}

public sealed record AggregateSpec
{
    public AggregateOperation Operation { get; init; }
    public string? Field { get; init; }
    public string Comparator { get; init; } = "gte";
    public RuleValue Threshold { get; init; } = RuleValue.From(1);
    public string? Unit { get; init; }
    public RuleNode? Where { get; init; }
    public int? RequiredConsecutive { get; init; }
}

public abstract record RuleNode;

public sealed record BoolNode(bool Value) : RuleNode;
public sealed record AndNode(IReadOnlyList<RuleNode> Children) : RuleNode;
public sealed record OrNode(IReadOnlyList<RuleNode> Children) : RuleNode;
public sealed record NotNode(RuleNode Child) : RuleNode;
public sealed record EventTypeNode(string FactType) : RuleNode;
public sealed record FieldNode(string FactType, string Field) : RuleNode;
public sealed record CompareNode(string FactType, string Field, string Operator, RuleValue Value) : RuleNode;
public sealed record InNode(string FactType, string Field, IReadOnlyList<RuleValue> Values, bool Negate) : RuleNode;
public sealed record ExistsNode(string FactType, string Field, RuleNode? Where, bool Expected) : RuleNode;
public sealed record ForAllNode(string FactType, string Field, RuleNode Where) : RuleNode;
public sealed record ContainsNode(string FactType, string Field, RuleValue Value) : RuleNode;
public sealed record IntersectsNode(string FactType, string Field, IReadOnlyList<RuleValue> Values) : RuleNode;
public sealed record AggregateNode(string FactType, AggregateSpec Aggregate, RuleNode? Where) : RuleNode;
public sealed record CountNode(string FactType, string? Field, RuleNode? Where, string Comparator, long Value) : RuleNode;
public sealed record AggregateExprNode(string FactType, string Function, string? Field, IReadOnlyList<string> GroupBy, string Comparator, decimal Value) : RuleNode;
public sealed record ConsecutiveNode(string FactType, string Field, RuleValue? EqualsValue, int Count) : RuleNode;

public sealed record CompiledRule
{
    public required string RuleId { get; init; }
    public required string RuleVersion { get; init; }
    public string RuleSchemaVersion { get; init; } = "1.0.0";
    public string? Title { get; init; }
    public required RuleScope Scope { get; init; }
    public required RuleNode When { get; init; }
    public RuleWindowSpec? Window { get; init; }
    public IReadOnlyList<string> GroupBy { get; init; } = Array.Empty<string>();
    public IReadOnlyList<RuleOrderBy> OrderBy { get; init; } = Array.Empty<RuleOrderBy>();
    public AggregateSpec? Aggregate { get; init; }
    public required RuleEmitSpec Emit { get; init; }
    public bool Shadow { get; init; }
    public bool Enabled { get; init; } = true;
    public RuleLimitsSpec Limits { get; init; } = new();
    public UnknownBehavior OnUnknown { get; init; } = UnknownBehavior.NotEvaluated;
    public string SourceHash { get; init; } = string.Empty;
}

public sealed class RuleSetSnapshot
{
    public string Revision { get; }
    public string SourceHash { get; }
    public IReadOnlyList<CompiledRule> Rules { get; }
    public IReadOnlyDictionary<string, CompiledRule> ById { get; }
    public IReadOnlyList<string> SourceRules { get; }

    public RuleSetSnapshot(string revision, string sourceHash, IReadOnlyList<CompiledRule> rules, IReadOnlyList<string>? sourceRules = null)
    {
        Revision = revision;
        SourceHash = sourceHash;
        Rules = rules;
        ById = rules.ToDictionary(r => r.RuleId, StringComparer.Ordinal);
        SourceRules = sourceRules ?? Array.Empty<string>();
    }
}

public sealed record RuleDiagnostic
{
    public string Code { get; init; } = string.Empty;
    public string Message { get; init; } = string.Empty;
    public string Pointer { get; init; } = string.Empty;
    public string? RuleId { get; init; }
    public string? Expected { get; init; }
    public string? Actual { get; init; }
    public IReadOnlyList<string>? Available { get; init; }
}

public sealed record RuleCompileResult
{
    public bool Ok => Diagnostics.Count == 0 && Snapshot is not null;
    public RuleSetSnapshot? Snapshot { get; init; }
    public IReadOnlyList<RuleDiagnostic> Diagnostics { get; init; } = Array.Empty<RuleDiagnostic>();
}

public sealed record TimeProviderSnapshot
{
    public required long NowMs { get; init; }
    public long? HighWaterMs { get; init; }
}

public sealed record RuleStateEntry
{
    public long LastHitAtMs { get; init; }
    public string? RuleVersion { get; init; }
    public string? PolicyRevision { get; init; }
    public long? LastFindingAtMs { get; init; }
}

public sealed class RuleStateSnapshot
{
    public static readonly RuleStateSnapshot Empty = new(new Dictionary<string, RuleStateEntry>(StringComparer.Ordinal));
    private readonly IReadOnlyDictionary<string, RuleStateEntry> entries;

    public RuleStateSnapshot(IReadOnlyDictionary<string, RuleStateEntry> entries)
    {
        this.entries = new Dictionary<string, RuleStateEntry>(entries, StringComparer.Ordinal);
    }

    public IReadOnlyDictionary<string, RuleStateEntry> Entries => entries;
    public bool TryGet(string key, out RuleStateEntry entry) => entries.TryGetValue(key, out entry!);
}

public sealed record EvaluationCounters
{
    public int RulesEvaluated { get; init; }
    public int RulesSkippedShadow { get; init; }
    public int FacetsChecked { get; init; }
    public int FactsScanned { get; init; }
    public int GroupsEvaluated { get; init; }
    public int Hits { get; init; }
    public int ShadowHits { get; init; }
    public int NoHits { get; init; }
    public int NotEvaluated { get; init; }
    public int Suppressed { get; init; }
    public int LimitReached { get; init; }
    public int UnknownFields { get; init; }
}

public sealed record RuleEvaluationResult
{
    public IReadOnlyList<AuditFinding> Findings { get; init; } = Array.Empty<AuditFinding>();
    public IReadOnlyList<AuditFinding> ShadowFindings { get; init; } = Array.Empty<AuditFinding>();
    public RuleStateSnapshot NextState { get; init; } = RuleStateSnapshot.Empty;
    public EvaluationCounters Counters { get; init; } = new();
    public IReadOnlyList<RuleDiagnostic> Diagnostics { get; init; } = Array.Empty<RuleDiagnostic>();
}

public sealed record EvaluationOptions
{
    public int MaxFindingsPerEval { get; init; } = 100;
    public int? MaxFactsPerWindow { get; init; }
    public string? PolicyRevision { get; init; }
    public bool EmitNoHit { get; init; }
    public bool AllowIncompleteSnapshot { get; init; }
}
