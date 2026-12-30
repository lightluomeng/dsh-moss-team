using System.Text.Json;

namespace DshMossTeam.Audit;

public interface IAuditClock
{
    long NowMs { get; }
}

public sealed class SystemAuditClock : IAuditClock
{
    public long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
}

public sealed record AuditReceipt
{
    public string ReceiptId { get; init; } = string.Empty;
    public string TeamId { get; init; } = string.Empty;
    public string IdempotencyKey { get; init; } = string.Empty;
    public string Kind { get; init; } = string.Empty;
    public string RequestHash { get; init; } = string.Empty;
    public long Revision { get; init; }
    public string StateHash { get; init; } = string.Empty;
    public List<string> RefIds { get; init; } = new();
}

public sealed class AuditLedgerState
{
    public string TeamId { get; set; } = string.Empty;
    public long Revision { get; set; }
    public string SchemaVersion { get; set; } = AuditVersions.SchemaVersion;
    public List<FactBase> Facts { get; set; } = new();
    public List<AuditFinding> Findings { get; set; } = new();
    public Dictionary<string, AuditReceipt> Receipts { get; set; } = new(StringComparer.Ordinal);
    public TurnProjectionState TurnProjection { get; set; } = new();
    public DecisionJournalState Journal { get; set; } = new();
    public AuditS2State S2 { get; set; } = new();
    public List<TurnAuditSummary> HotSummaries { get; set; } = new();

    public AuditLedgerState DeepClone()
    {
        var json = AuditJson.SerializeInternal(this);
        return AuditJson.Deserialize<AuditLedgerState>(json) ?? new AuditLedgerState { TeamId = TeamId };
    }
}

public sealed record AuditGrainSnapshot(AuditLedgerState State, long Revision);

public sealed record AuditGrainWriteResult(bool Ok, long Revision, string? ErrorCode = null, string? ErrorMessage = null, AuditLedgerState? Current = null, bool InDoubt = false);

public interface IAuditGrainStore
{
    Task<AuditGrainSnapshot?> ReadAsync(string teamId, CancellationToken cancellationToken = default);
    Task<AuditGrainWriteResult> WriteAsync(string teamId, long expectedRevision, AuditLedgerState nextState, CancellationToken cancellationToken = default);
}

public interface IAuditGrainReadCache
{
    Task<AuditGrainSnapshot?> ReadCachedAsync(string teamId, CancellationToken cancellationToken = default);
}

public sealed class InMemoryAuditGrainStore : IAuditGrainStore
{
    private readonly object gate = new();
    private readonly Dictionary<string, AuditLedgerState> states = new(StringComparer.Ordinal);
    public int WriteCount { get; private set; }
    public bool FailNextWriteBeforeCommit { get; set; }
    public bool FailNextWriteAfterCommit { get; set; }
    public int ConflictInjected { get; set; }

    public Task<AuditGrainSnapshot?> ReadAsync(string teamId, CancellationToken cancellationToken = default)
    {
        lock (gate)
        {
            if (!states.TryGetValue(teamId, out var state)) return Task.FromResult<AuditGrainSnapshot?>(null);
            return Task.FromResult<AuditGrainSnapshot?>(new AuditGrainSnapshot(state.DeepClone(), state.Revision));
        }
    }

    public Task<AuditGrainWriteResult> WriteAsync(string teamId, long expectedRevision, AuditLedgerState nextState, CancellationToken cancellationToken = default)
    {
        lock (gate)
        {
            if (FailNextWriteBeforeCommit)
            {
                FailNextWriteBeforeCommit = false;
                return Task.FromResult(new AuditGrainWriteResult(false, -1, "INJECTED_IO_BEFORE_COMMIT", "injected failure before commit", InDoubt: true));
            }
            var currentRevision = states.TryGetValue(teamId, out var existing) ? existing.Revision : 0;
            if (ConflictInjected > 0)
            {
                ConflictInjected--;
                return Task.FromResult(new AuditGrainWriteResult(false, currentRevision, "conflict", "injected revision conflict", existing?.DeepClone(), false));
            }
            if (expectedRevision != currentRevision)
            {
                return Task.FromResult(new AuditGrainWriteResult(false, currentRevision, "conflict", "revision conflict", existing?.DeepClone(), false));
            }
            var clone = nextState.DeepClone();
            states[teamId] = clone;
            WriteCount++;
            if (FailNextWriteAfterCommit)
            {
                FailNextWriteAfterCommit = false;
                return Task.FromResult(new AuditGrainWriteResult(false, clone.Revision, "INDUCED_IO_AFTER_COMMIT", "reply lost after commit", clone.DeepClone(), InDoubt: true));
            }
            return Task.FromResult(new AuditGrainWriteResult(true, clone.Revision));
        }
    }

    public void ReplaceStateForTest(string teamId, AuditLedgerState state)
    {
        lock (gate) states[teamId] = state.DeepClone();
    }
}

public enum AuditCommitStatus
{
    Committed,
    AlreadyCommitted,
    Conflict,
    ValidationFailed,
    InDoubt,
    Failed
}

public sealed record AuditCommitResult
{
    public AuditCommitStatus Status { get; init; }
    public AuditReceipt? Receipt { get; init; }
    public string? ErrorCode { get; init; }
    public string? ErrorMessage { get; init; }
    public IReadOnlyList<string> Errors { get; init; } = Array.Empty<string>();
    public AuditLedgerState? State { get; init; }
    public bool Ok => Status is AuditCommitStatus.Committed or AuditCommitStatus.AlreadyCommitted;
}

public sealed record AuditRecoveryReport
{
    public string TeamId { get; init; } = string.Empty;
    public bool Valid { get; init; }
    public bool ProjectionRepaired { get; init; }
    public bool JournalRepaired { get; init; }
    public string? StateHash { get; init; }
    public long Revision { get; init; }
    public int Facts { get; init; }
    public int Findings { get; init; }
    public IReadOnlyList<string> Errors { get; init; } = Array.Empty<string>();
    public AuditLedgerState? RebuiltState { get; init; }
}

public sealed partial class AuditLedger
{
    private readonly IAuditGrainStore store;
    private readonly IAuditClock clock;
    public const int MaxReceiptsPerGrain = 1024;

    public AuditLedger(IAuditGrainStore store, IAuditClock? clock = null)
    {
        this.store = store;
        this.clock = clock ?? new SystemAuditClock();
    }

    public Task<AuditCommitResult> AppendFactsAsync(string teamId, IEnumerable<FactBase> facts, string idempotencyKey, CancellationToken cancellationToken = default)
    {
        var list = facts.ToArray();
        return CommitAsync(teamId, "facts", idempotencyKey, list, (state, nowMs) =>
        {
            var errors = new List<string>();
            if (list.Length == 0) errors.Add("facts batch is empty");
            for (var i = 0; i < list.Length; i++)
            {
                var fact = list[i];
                var validation = FieldRegistry.ValidateFact(fact);
                if (!validation.Valid) errors.AddRange(validation.Errors.Select(e => $"{fact.FactId}:{e.Pointer}:{e.Code}:{e.Message}"));
                if (fact.RecordedAtMs is null)
                {
                    fact = StampRecordedAt(fact, nowMs);
                    list[i] = fact;
                }
            }
            if (errors.Count > 0) return errors;
            foreach (var fact in list)
            {
                var existing = state.Facts.FirstOrDefault(f => f.Type == fact.Type && f.FactId == fact.FactId);
                if (existing is not null)
                {
                    if (Canonical(existing) != Canonical(fact)) errors.Add($"fact '{fact.Type}:{fact.FactId}' immutable conflict: different content with same id");
                    continue;
                }
                if (fact is ToolCallFact tool)
                {
                    var prior = state.Facts.OfType<ToolCallFact>().FirstOrDefault(t => t.ToolCallId == tool.ToolCallId && !string.IsNullOrWhiteSpace(t.DecisionId));
                    if (prior is not null && !string.IsNullOrWhiteSpace(tool.DecisionId) && prior.DecisionId != tool.DecisionId)
                    {
                        errors.Add($"toolCallId '{tool.ToolCallId}' already linked to decisionId '{prior.DecisionId}'");
                    }
                }
                if (fact is DecisionRecord decision)
                {
                    var sameDecision = state.Facts.OfType<DecisionRecord>().FirstOrDefault(d => d.DecisionId == decision.DecisionId && d.RecordId != decision.RecordId);
                    if (sameDecision is not null) errors.Add($"decisionId '{decision.DecisionId}' already recorded by '{sameDecision.RecordId}'");
                }
                if (errors.Count == 0) state.Facts.Add(fact);
            }
            return errors;
        }, list.Select(FactRefId).ToArray(), cancellationToken);
    }

    public Task<AuditCommitResult> AppendDecisionAsync(string teamId, DecisionRecord decision, string idempotencyKey, CancellationToken cancellationToken = default)
        => AppendFactsAsync(teamId, new FactBase[] { decision }, idempotencyKey, cancellationToken);

    public Task<AuditCommitResult> AppendFindingsAsync(string teamId, IEnumerable<AuditFinding> findings, string idempotencyKey, CancellationToken cancellationToken = default)
    {
        var list = findings.ToArray();
        return CommitAsync(teamId, "findings", idempotencyKey, list, (state, nowMs) =>
        {
            var errors = new List<string>();
            if (list.Length == 0) errors.Add("findings batch is empty");
            foreach (var finding in list)
            {
                var validation = FieldRegistry.ValidateFinding(finding);
                if (!validation.Valid) errors.AddRange(validation.Errors.Select(e => $"{finding.FindingId}:{e.Pointer}:{e.Code}:{e.Message}"));
            }
            if (errors.Count > 0) return errors;
            foreach (var finding in list)
            {
                var existing = state.Findings.FirstOrDefault(f => f.FindingId == finding.FindingId);
                if (existing is not null)
                {
                    if (Canonical(existing) != Canonical(finding)) errors.Add($"finding '{finding.FindingId}' immutable conflict: different content with same id");
                    continue;
                }
                state.Findings.Add(finding);
            }
            return errors;
        }, list.Select(f => f.FindingId).ToArray(), cancellationToken);
    }

    public async Task<AuditLedgerState?> GetStateAsync(string teamId, CancellationToken cancellationToken = default)
    {
        var snapshot = await store.ReadAsync(teamId, cancellationToken);
        return snapshot?.State;
    }

    public async Task<AuditLedgerState?> GetStateReadOnlyAsync(string teamId, CancellationToken cancellationToken = default)
    {
        if (store is IAuditGrainReadCache cache)
        {
            var cached = await cache.ReadCachedAsync(teamId, cancellationToken).ConfigureAwait(false);
            return cached?.State;
        }
        var snapshot = await store.ReadAsync(teamId, cancellationToken).ConfigureAwait(false);
        return snapshot?.State;
    }

    public async Task<AuditTrace> GetTraceAsync(string teamId, string? decisionId = null, string? toolCallId = null, string? commandId = null, string? eventId = null, CancellationToken cancellationToken = default)
    {
        var state = await GetStateAsync(teamId, cancellationToken) ?? new AuditLedgerState { TeamId = teamId };
        return DecisionJournal.Trace(state.Journal, state.Findings, decisionId, toolCallId, commandId, eventId);
    }

    public async Task<AuditRecoveryReport> RecoverAsync(string teamId, CancellationToken cancellationToken = default)
    {
        var errors = new List<string>();
        var snapshot = await store.ReadAsync(teamId, cancellationToken);
        if (snapshot is null)
        {
            return new AuditRecoveryReport { TeamId = teamId, Valid = true, Revision = 0, RebuiltState = new AuditLedgerState { TeamId = teamId } };
        }
        var state = snapshot.State;
        if (state.TeamId != teamId) errors.Add($"state teamId '{state.TeamId}' does not match grain '{teamId}'");
        if (state.SchemaVersion != AuditVersions.SchemaVersion) errors.Add($"unsupported ledger schemaVersion '{state.SchemaVersion}'");
        if (state.Revision != snapshot.Revision) errors.Add($"state revision {state.Revision} != grain revision {snapshot.Revision}");
        foreach (var fact in state.Facts)
        {
            var validation = FieldRegistry.ValidateFact(fact);
            if (!validation.Valid) errors.AddRange(validation.Errors.Select(e => $"{fact.FactId}:{e.Pointer}:{e.Code}"));
        }
        foreach (var finding in state.Findings)
        {
            var validation = FieldRegistry.ValidateFinding(finding);
            if (!validation.Valid) errors.AddRange(validation.Errors.Select(e => $"{finding.FindingId}:{e.Pointer}:{e.Code}"));
        }
        var rebuilt = state.DeepClone();
        var rebuiltProjection = TurnProjection.Build(state.Facts);
        var rebuiltJournal = DecisionJournal.Build(state.Facts);
        var projectionChanged = Canonical(state.TurnProjection) != Canonical(rebuiltProjection);
        var journalChanged = Canonical(state.Journal) != Canonical(rebuiltJournal);
        rebuilt.TurnProjection = rebuiltProjection;
        rebuilt.Journal = rebuiltJournal;
        return new AuditRecoveryReport
        {
            TeamId = teamId,
            Valid = errors.Count == 0,
            ProjectionRepaired = projectionChanged,
            JournalRepaired = journalChanged,
            StateHash = StateHash(rebuilt),
            Revision = state.Revision,
            Facts = state.Facts.Count,
            Findings = state.Findings.Count,
            Errors = errors,
            RebuiltState = rebuilt
        };
    }

    public async Task<AuditCommitResult> RepairAsync(string teamId, CancellationToken cancellationToken = default)
    {
        for (var attempt = 0; attempt < 3; attempt++)
        {
            var report = await RecoverAsync(teamId, cancellationToken);
            if (!report.Valid) return new AuditCommitResult { Status = AuditCommitStatus.ValidationFailed, ErrorCode = "RECOVERY_INVALID", Errors = report.Errors, ErrorMessage = string.Join("; ", report.Errors) };
            if (!report.ProjectionRepaired && !report.JournalRepaired) return new AuditCommitResult { Status = AuditCommitStatus.AlreadyCommitted, Receipt = null };
            var rebuilt = report.RebuiltState!;
            var previousRevision = rebuilt.Revision;
            rebuilt.Revision = previousRevision + 1;
            var now = clock.NowMs;
            var key = "recover:" + teamId + ":" + previousRevision + ":" + (report.StateHash ?? string.Empty);
            var receipt = new AuditReceipt
            {
                ReceiptId = "rcpt-" + AuditJson.Sha256Hex(teamId + "|" + key + "|" + StateHash(rebuilt)).Substring(0, 20),
                TeamId = teamId, IdempotencyKey = key, Kind = "recovery", RequestHash = report.StateHash ?? string.Empty,
                Revision = rebuilt.Revision, StateHash = StateHash(rebuilt), RefIds = new List<string>()
            };
            rebuilt.Receipts[key] = receipt;
            TrimReceipts(rebuilt);
            var write = await store.WriteAsync(teamId, previousRevision, rebuilt, cancellationToken);
            if (write.Ok) return new AuditCommitResult { Status = AuditCommitStatus.Committed, Receipt = receipt, State = rebuilt };
            if (write.ErrorCode == "conflict") continue;
            return new AuditCommitResult { Status = write.InDoubt ? AuditCommitStatus.InDoubt : AuditCommitStatus.Failed, ErrorCode = write.ErrorCode, ErrorMessage = write.ErrorMessage };
        }
        return new AuditCommitResult { Status = AuditCommitStatus.Conflict, ErrorCode = "conflict", ErrorMessage = "recovery repair conflicted" };
    }

    private async Task<AuditCommitResult> CommitAsync(string teamId, string kind, string idempotencyKey, object batch, Func<AuditLedgerState, long, List<string>> apply, string[] refIds, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(teamId)) return new AuditCommitResult { Status = AuditCommitStatus.ValidationFailed, ErrorCode = "TEAM_REQUIRED", ErrorMessage = "teamId is required" };
        if (string.IsNullOrWhiteSpace(idempotencyKey)) return new AuditCommitResult { Status = AuditCommitStatus.ValidationFailed, ErrorCode = "IDEMPOTENCY_KEY_REQUIRED", ErrorMessage = "idempotencyKey is required" };
        if (idempotencyKey.Length > 256) return new AuditCommitResult { Status = AuditCommitStatus.ValidationFailed, ErrorCode = "IDEMPOTENCY_KEY_TOO_LONG", ErrorMessage = "idempotencyKey exceeds 256 chars" };
        var requestHash = AuditJson.Sha256Hex(Canonical(batch));
        for (var attempt = 0; attempt < 3; attempt++)
        {
            AuditGrainSnapshot? snapshot;
            try { snapshot = await store.ReadAsync(teamId, cancellationToken); }
            catch (Exception ex) { return new AuditCommitResult { Status = AuditCommitStatus.Failed, ErrorCode = "READ_FAILED", ErrorMessage = ex.Message }; }
            var state = snapshot?.State ?? new AuditLedgerState { TeamId = teamId, Revision = 0 };
            var expectedRevision = state.Revision;
            if (state.Receipts.TryGetValue(idempotencyKey, out var existingReceipt))
            {
                if (existingReceipt.Kind == kind && existingReceipt.RequestHash == requestHash)
                {
                    return new AuditCommitResult { Status = AuditCommitStatus.AlreadyCommitted, Receipt = existingReceipt, State = state };
                }
                return new AuditCommitResult { Status = AuditCommitStatus.ValidationFailed, ErrorCode = "IDEMPOTENCY_KEY_REUSED", ErrorMessage = "idempotency key already used for a different request", Receipt = existingReceipt, State = state };
            }
            var next = state;
            var factsBefore = next.Facts.Count;
            var nowMs = clock.NowMs;
            List<string> errors;
            try { errors = apply(next, nowMs); }
            catch (Exception ex) { errors = new List<string> { ex.Message }; }
            if (errors.Count > 0)
            {
                return new AuditCommitResult { Status = AuditCommitStatus.ValidationFailed, ErrorCode = "VALIDATION_FAILED", ErrorMessage = string.Join("; ", errors), Errors = errors, State = state };
            }
            next.TeamId = teamId;
            next.Revision = expectedRevision + 1;
            var addedFacts = factsBefore < next.Facts.Count ? next.Facts.GetRange(factsBefore, next.Facts.Count - factsBefore) : new List<FactBase>();
            if (addedFacts.Count == 0)
            {
                next.TurnProjection ??= new TurnProjectionState();
                next.Journal ??= new DecisionJournalState();
            }
            else if (CanAppendProjections(state.Facts, factsBefore, addedFacts, next.TurnProjection, next.Journal))
            {
                TurnProjection.AppendFacts(next.TurnProjection, addedFacts);
                DecisionJournal.AppendFacts(next.Journal, addedFacts);
            }
            else
            {
                next.TurnProjection = TurnProjection.Build(next.Facts);
                next.Journal = DecisionJournal.Build(next.Facts);
            }
            var receiptHash = StateHash(next);
            var receipt = new AuditReceipt
            {
                ReceiptId = "rcpt-" + AuditJson.Sha256Hex(string.Join("|", teamId, idempotencyKey, kind, requestHash, next.Revision)).Substring(0, 20),
                TeamId = teamId, IdempotencyKey = idempotencyKey, Kind = kind, RequestHash = requestHash,
                Revision = next.Revision, StateHash = receiptHash, RefIds = refIds.Distinct(StringComparer.Ordinal).Take(64).ToList()
            };
            next.Receipts[idempotencyKey] = receipt;
            TrimReceipts(next);
            AuditGrainWriteResult write;
            try { write = await store.WriteAsync(teamId, expectedRevision, next, cancellationToken); }
            catch (Exception ex) { return new AuditCommitResult { Status = AuditCommitStatus.InDoubt, ErrorCode = "WRITE_IN_DOUBT", ErrorMessage = ex.Message, Receipt = receipt, State = next }; }
            if (write.Ok) return new AuditCommitResult { Status = AuditCommitStatus.Committed, Receipt = receipt, State = next };
            if (write.ErrorCode == "conflict") continue;
            return new AuditCommitResult { Status = write.InDoubt ? AuditCommitStatus.InDoubt : AuditCommitStatus.Failed, ErrorCode = write.ErrorCode, ErrorMessage = write.ErrorMessage, Receipt = receipt, State = write.InDoubt ? next : write.Current };
        }
        return new AuditCommitResult { Status = AuditCommitStatus.Conflict, ErrorCode = "conflict", ErrorMessage = "commit conflicted after retries" };
    }

    private static void TrimReceipts(AuditLedgerState state)
    {
        while (state.Receipts.Count > MaxReceiptsPerGrain)
        {
            var oldest = state.Receipts.OrderBy(p => p.Value.Revision).ThenBy(p => p.Key, StringComparer.Ordinal).First();
            state.Receipts.Remove(oldest.Key);
        }
    }

    private static int CompareFact(FactBase a, FactBase b)
    {
        var c = FactsSnapshot.TimeKey(a).CompareTo(FactsSnapshot.TimeKey(b));
        if (c != 0) return c;
        c = FactsSnapshot.SeqKey(a).CompareTo(FactsSnapshot.SeqKey(b));
        return c != 0 ? c : string.CompareOrdinal(a.FactId, b.FactId);
    }

    private static bool CanAppendProjections(IReadOnlyList<FactBase> existingFacts, int factsBefore, IReadOnlyList<FactBase> addedFacts, TurnProjectionState? projection, DecisionJournalState? journal)
    {
        if (projection is null || journal is null) return false;
        if (factsBefore == 0) return false;
        FactBase? last = null;
        for (var i = 0; i < factsBefore; i++)
        {
            if (last is null || CompareFact(existingFacts[i], last) > 0) last = existingFacts[i];
        }
        if (last is null) return false;
        foreach (var fact in addedFacts)
        {
            if (CompareFact(fact, last) < 0) return false;
        }
        return true;
    }

    public static string StateHash(AuditLedgerState state)
    {
        var payload = new
        {
            state.TeamId,
            state.Revision,
            state.SchemaVersion,
            Facts = state.Facts.OrderBy(f => f.Type, StringComparer.Ordinal).ThenBy(f => f.FactId, StringComparer.Ordinal).ToArray(),
            Findings = state.Findings.OrderBy(f => f.FindingId, StringComparer.Ordinal).ToArray(),
            state.TurnProjection,
            state.Journal,
            state.S2
        };
        return AuditJson.Sha256Hex(AuditJson.Canonicalize(AuditJson.SerializeInternal(payload)));
    }

    private static string FactRefId(FactBase fact) => !string.IsNullOrWhiteSpace(fact.FactId) ? fact.FactId : (fact.EventId ?? string.Empty);

    private static FactBase StampRecordedAt(FactBase fact, long nowMs)
    {
        return fact switch
        {
            SessionFact f => f with { RecordedAtMs = nowMs },
            TurnFact f => f with { RecordedAtMs = nowMs },
            ToolCallFact f => f with { RecordedAtMs = nowMs },
            DecisionRecord f => f with { RecordedAtMs = nowMs },
            BoardFact f => f with { RecordedAtMs = nowMs },
            TeamRosterFact f => f with { RecordedAtMs = nowMs },
            PatrolFact f => f with { RecordedAtMs = nowMs },
            DiscussionFact f => f with { RecordedAtMs = nowMs },
            AuthorityContextFact f => f with { RecordedAtMs = nowMs },
            DomainFact f => f.RecordedAtMs.HasValue ? f : f with { RecordedAtMs = nowMs },
            _ => fact
        };
    }

    private static string Canonical(object? value)
    {
        var json = AuditJson.SerializeInternal(value);
        return AuditJson.Canonicalize(json);
    }
}
