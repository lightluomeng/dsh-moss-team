namespace DshMossTeam.Audit;

public sealed class TurnAuditHotVersion
{
    private readonly TurnAuditCheckpoint checkpoint;

    internal TurnAuditHotVersion(TurnAuditCheckpoint checkpoint, long walSequence)
    {
        this.checkpoint = checkpoint;
        checkpoint.AppliedWalSequence = walSequence;
        WalSequence = walSequence;
        TeamId = checkpoint.TeamId;
        ScopeKey = checkpoint.ScopeKey;
        ActiveSeq = checkpoint.ActiveSeq;
    }

    public string TeamId { get; }

    public string ScopeKey { get; }

    public long WalSequence { get; }

    public long ActiveSeq { get; }

    public IReadOnlyList<FactBase> ActiveFacts => Clone(checkpoint).ActiveFacts.AsReadOnly();

    public IReadOnlyList<AuditReceipt> Receipts => Clone(checkpoint).Receipts.AsReadOnly();

    public string CurrentTurnId => checkpoint.CurrentTurnId;

    public string CurrentTurnRevision => checkpoint.CurrentTurnRevision;

    public int ActiveFactCount => checkpoint.ActiveFactCount;

    public long SealGeneration => checkpoint.SealGeneration;

    public TurnAuditCheckpoint CheckpointCopy() => BuildCheckpoint(deepFacts: true);

    internal TurnAuditCheckpoint StorageSnapshot() => BuildCheckpoint(deepFacts: false);

    private TurnAuditCheckpoint BuildCheckpoint(bool deepFacts) => new()
    {
        TeamId = checkpoint.TeamId, ScopeKey = checkpoint.ScopeKey,
        ActiveFacts = deepFacts ? checkpoint.ActiveFacts.Select(f => AuditJson.Deserialize<FactBase>(AuditJson.SerializeInternal(f)) ?? throw new InvalidOperationException("audit fact snapshot clone failed")).ToList() : checkpoint.ActiveFacts.ToList(),
        ActiveFindings = deepFacts ? checkpoint.ActiveFindings.Select(f => AuditJson.Deserialize<AuditFinding>(AuditJson.SerializeInternal(f)) ?? throw new InvalidOperationException("audit finding snapshot clone failed")).ToList() : checkpoint.ActiveFindings.ToList(),
        Receipts = checkpoint.Receipts.Select(r => r with { RefIds = new List<string>(r.RefIds) }).ToList(),
        Cooldowns = new Dictionary<string, long>(checkpoint.Cooldowns, StringComparer.Ordinal),
        ToolFailureWindows = checkpoint.ToolFailureWindows.ToDictionary(k => k.Key, v => new List<long>(v.Value), StringComparer.Ordinal),
        WarningKeys = new List<string>(checkpoint.WarningKeys), ActiveTools = new List<string>(checkpoint.ActiveTools), ActiveRules = new List<string>(checkpoint.ActiveRules),
        ActiveFactIds = new Dictionary<string, int>(checkpoint.ActiveFactIds, StringComparer.Ordinal), RetainedControlIds = new List<string>(checkpoint.RetainedControlIds),
        ActiveDigest = checkpoint.ActiveDigest, ActiveFactCount = checkpoint.ActiveFactCount, ActiveFindingCount = checkpoint.ActiveFindingCount, ActiveDecisionCount = checkpoint.ActiveDecisionCount,
        ActiveSeq = checkpoint.ActiveSeq, ActiveToolCalls = checkpoint.ActiveToolCalls, ActiveErrors = checkpoint.ActiveErrors, SealGeneration = checkpoint.SealGeneration,
        CurrentTurnId = checkpoint.CurrentTurnId, CurrentTurnRevision = checkpoint.CurrentTurnRevision, LastSealed = TurnAuditHotProjection.CopySummary(checkpoint.LastSealed),
        PendingSeal = TurnAuditHotProjection.CopySummary(checkpoint.PendingSeal), RecentSummaries = checkpoint.RecentSummaries.Select(s => TurnAuditHotProjection.CopySummary(s)!).ToList(),
        AppliedWalSequence = checkpoint.AppliedWalSequence, WriteVersion = checkpoint.WriteVersion,
    };

    private static TurnAuditCheckpoint Clone(TurnAuditCheckpoint checkpoint) => AuditJson.Deserialize<TurnAuditCheckpoint>(AuditJson.SerializeInternal(checkpoint)) ?? throw new InvalidOperationException("audit snapshot clone failed");
}
