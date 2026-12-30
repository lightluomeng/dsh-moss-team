using System.Collections.Concurrent;
using DshMossTeam.Audit;

namespace DshMossTeam.Host;

public sealed class TurnAuditHotCache
{
    public sealed class BackgroundCompactionEvent
    {
        public long TriggerWalSequence { get; init; }
        public long TriggerAppendOrdinal { get; init; }
        public long SaveStartAppendOrdinal { get; set; }
        public long SaveEndAppendOrdinal { get; set; }
        public long ResetEndAppendOrdinal { get; set; }
        public bool Superseded { get; set; }
        public bool Cancelled { get; set; }
        public bool Failed { get; set; }
    }

    private sealed class TeamEntry
    {
        public bool? Enabled;
        public bool Validated;
        public string Fingerprint = "";
    }

    private readonly ConcurrentDictionary<string, TeamEntry> teams = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, TurnAuditHotProjection> projections = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, AuditLedgerState> snapshots = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, bool> seededScopes = new(StringComparer.Ordinal);
    private readonly ITurnAuditCheckpointStore? checkpoints;
    private readonly ConcurrentDictionary<string, List<TurnAuditSummary>> pendingSeals = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, long> loadedVersions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, bool> reconciledScopes = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, long> walSequences = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, object> locks = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, object> persistGates = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, Lazy<Task>> background = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, bool> publishing = new(StringComparer.Ordinal);
    private readonly ConcurrentQueue<long> backgroundTriggerSequences = new();
    private readonly object backgroundEventsGate = new();
    private readonly List<BackgroundCompactionEvent> backgroundEvents = new();
    private readonly CancellationTokenSource shutdown = new();
    private readonly long backgroundWalBytes;
    private readonly bool deferSealCheckpoint;
    private long backgroundSaveCount;
    private long backgroundSaveTicks;
    private long backgroundSupersededCount;
    private long backgroundResetCount;
    private long appendSuccessCount;
    private long appendAllocatedBytes;
    private long appendTryAllocatedBytes;
    private long appendWalAllocatedBytes;
    private long appendTryTicks;
    private long appendWalTicks;
    public long AppendTryTicks => Interlocked.Read(ref appendTryTicks);
    public long AppendWalTicks => Interlocked.Read(ref appendWalTicks);
    public long AppendSuccessCount => Interlocked.Read(ref appendSuccessCount);
    public long AppendAllocatedBytes => Interlocked.Read(ref appendAllocatedBytes);
    public long AppendTryAllocatedBytes => Interlocked.Read(ref appendTryAllocatedBytes);
    public long AppendWalAllocatedBytes => Interlocked.Read(ref appendWalAllocatedBytes);
    public long[] BackgroundTriggerSequences => backgroundTriggerSequences.ToArray();
    public IReadOnlyList<BackgroundCompactionEvent> BackgroundEvents { get { lock (backgroundEventsGate) return backgroundEvents.ToArray(); } }
    public long BackgroundSaveCount => Interlocked.Read(ref backgroundSaveCount);
    public long BackgroundSaveTicks => Interlocked.Read(ref backgroundSaveTicks);
    public long BackgroundSupersededCount => Interlocked.Read(ref backgroundSupersededCount);
    public long BackgroundResetCount => Interlocked.Read(ref backgroundResetCount);
    public Func<Task>? BackgroundBeforeSave { get; set; }
    public Action<string>? BackgroundStage { get; set; }
    public Exception? LastBackgroundError { get; private set; }
    public int BackgroundWorkerCount => background.Count;
    public Task WaitForBackgroundAsync() => Task.WhenAll(background.Values.Select(x => x.Value));
    /// <summary>Cancels pending compaction and waits for workers to exit. The instance is terminal afterward; recover durable state with a new instance.</summary>
    public void ShutdownBackground()
    {
        shutdown.Cancel();
        try { Task.WhenAll(background.Values.Select(x => x.Value)).GetAwaiter().GetResult(); } catch (OperationCanceledException) { }
    }
    private static readonly HashSet<string> BuiltinRuleIds = new(BuiltInRules.RuleIds, StringComparer.Ordinal);
    private static readonly Lazy<string> BuiltinSourceHash = new(() =>
    {
        var registry = new RuleRegistry();
        if (!registry.TryPublish("s1-builtin-1", BuiltInRules.AllJson()).Ok || registry.Active is null) throw new InvalidOperationException("built-in rules unavailable");
        return registry.Active.SourceHash;
    });
    public Action<TurnAuditSummary>? OnSeal { get; set; }

    public TurnAuditHotCache(ITurnAuditCheckpointStore? checkpointStore = null, long backgroundWalBytes = 1024 * 1024, bool deferSealCheckpoint = false)
    {
        if (backgroundWalBytes <= 0) throw new ArgumentOutOfRangeException(nameof(backgroundWalBytes));
        checkpoints = checkpointStore;
        this.backgroundWalBytes = backgroundWalBytes;
        this.deferSealCheckpoint = deferSealCheckpoint;
    }

    public TurnAuditHotVersion? CaptureVersion(AuditScopeKey scope)
    {
        var key = scope.Key("hot");
        if (!projections.TryGetValue(key, out var projection)) return null;
        lock (locks.GetOrAdd(scope.Key("hotlock"), _ => new object()))
        {
            if (!seededScopes.ContainsKey(key)) return null;
            return projection.CaptureVersion(walSequences.TryGetValue(key, out var sequence) ? sequence : projection.CaptureCheckpoint().AppliedWalSequence);
        }
    }

    public bool IsBuiltInActive(RuleRegistry registry) => registry.Active is { } active
        && active.Rules.Count == BuiltinRuleIds.Count
        && active.Rules.All(r => BuiltinRuleIds.Contains(r.RuleId))
        && string.Equals(active.SourceHash, BuiltinSourceHash.Value, StringComparison.Ordinal);

    public async Task<bool> IsFastTeamAsync(string teamId, AuditLedger ledger, CancellationToken cancellationToken)
    {
        var entry = teams.GetOrAdd(teamId, _ => new TeamEntry());
        var state = await ledger.GetStateReadOnlyAsync(teamId, cancellationToken).ConfigureAwait(false);
        if (state is null) snapshots.TryRemove(teamId, out _); else snapshots[teamId] = state;
        var threshold = int.TryParse(Environment.GetEnvironmentVariable("MOSS_AUDIT_HOT_MIN_FACTS"), out var configured) && configured >= 0 ? configured : 0;
        var fingerprint = threshold.ToString(System.Globalization.CultureInfo.InvariantCulture) + "|" + (state is null ? "null" : state.Revision.ToString(System.Globalization.CultureInfo.InvariantCulture) + "|" + state.Facts.Count.ToString(System.Globalization.CultureInfo.InvariantCulture));
        if (entry.Enabled.HasValue && string.Equals(entry.Fingerprint, fingerprint, StringComparison.Ordinal)) return entry.Enabled.Value;
        entry.Fingerprint = fingerprint;
        if (state is null || state.Facts.Count < threshold) { entry.Enabled = false; entry.Validated = true; return false; }
        try
        {
            var snapshot = FactsSnapshot.FromFacts("hot-init:" + teamId, state.Facts, teamId);
            entry.Enabled = !snapshot.Incomplete && snapshot.ValidationErrors.Count == 0;
        }
        catch { entry.Enabled = false; }
        entry.Validated = true;
        return entry.Enabled.Value;
    }

    public TurnAuditHotProjection GetProjection(AuditScopeKey scope, string turnId, string turnRevision, long nowMs)
    {
        var key = scope.Key("hot");
        var gate = locks.GetOrAdd(scope.Key("hotlock"), _ => new object());
        lock (gate)
        {
            var projection = projections.GetOrAdd(key, _ => { var created = TurnAuditHotProjection.Create(scope); var pending = pendingSeals.GetOrAdd(key, _ => new List<TurnAuditSummary>()); created.OnSeal = summary => pending.Add(summary); return created; });
            if (!PrepareCore(scope, projection, turnId, turnRevision, nowMs) && seededScopes.ContainsKey(key) && checkpoints is not null)
            {
                Evict(key);
                projection = projections.GetOrAdd(key, _ => { var created = TurnAuditHotProjection.Create(scope); var pending = pendingSeals.GetOrAdd(key, _ => new List<TurnAuditSummary>()); created.OnSeal = summary => pending.Add(summary); return created; });
                PrepareCore(scope, projection, turnId, turnRevision, nowMs);
            }
            return projection;
        }
    }

    private bool PrepareCore(AuditScopeKey scope, TurnAuditHotProjection projection, string turnId, string turnRevision, long nowMs, bool validateSeeded = true)
    {
        var key = scope.Key("hot");
        if (seededScopes.ContainsKey(key))
        {
            if (checkpoints is not null)
            {
                if (validateSeeded && !publishing.ContainsKey(key))
                {
                    if (!TryReadCommitted(scope.TeamId, key, out var exists, out var valid, out var writeVersion, out _)) return false;
                    if (exists && (!valid || !loadedVersions.TryGetValue(key, out var observed) || observed != writeVersion)) return false;
                    if (ReadWalSequence(scope.TeamId, key) != (walSequences.TryGetValue(key, out var watched) ? watched : 0)) return false;
                }
            }
            return true;
        }
        if (checkpoints is not null)
        {
            var loaded = checkpoints.Load(scope.TeamId, key);
            if (loaded.Exists)
            {
                if (!loaded.Valid || loaded.Checkpoint is null || !projection.RestoreCheckpoint(loaded.Checkpoint)) return false;
                loadedVersions[key] = loaded.Checkpoint.WriteVersion;
                seededScopes[key] = true;
                var wal = checkpoints.LoadWal(scope.TeamId, key);
                if (!wal.Valid) return false;
                foreach (var record in wal.Records)
                {
                    if (record.Sequence <= loaded.Checkpoint.AppliedWalSequence) continue;
                    var replayResult = projection.TryAppend(record.TurnId, record.TurnRevision, record.IdempotencyKey, record.RequestHash, record.Kind, record.Facts, record.Findings, record.NowMs);
                    if (!replayResult.Ok) { Evict(key); return false; }
                }
                walSequences[key] = wal.Records.Count == 0 ? loaded.Checkpoint.AppliedWalSequence : wal.Records[^1].Sequence;
                var reconciledSeal = projection.CaptureCheckpoint().LastSealed;
                if (reconciledSeal is not null && !reconciledScopes.ContainsKey(key))
                {
                    try { OnSeal?.Invoke(reconciledSeal); }
                    catch { Evict(key); return false; }
                    reconciledScopes[key] = true;
                }
                return true;
            }
        }
        if (!snapshots.TryGetValue(scope.TeamId, out var state) || state is null || !TrySeedScope(projection, scope, state, turnId, turnRevision, nowMs)) return false;
        seededScopes[key] = true;
        return true;
    }

    private void Evict(string key)
    {
        projections.TryRemove(key, out _);
        seededScopes.TryRemove(key, out _);
        pendingSeals.TryRemove(key, out _);
        loadedVersions.TryRemove(key, out _);
        reconciledScopes.TryRemove(key, out _);
        walSequences.TryRemove(key, out _);
    }

    private bool TryReadCommitted(string teamId, string key, out bool exists, out bool valid, out long writeVersion, out long appliedWalSequence)
    {
        if (checkpoints!.TryGetKnownCommit(teamId, key, out writeVersion, out appliedWalSequence, out _))
        {
            exists = true;
            valid = true;
            return true;
        }
        var current = checkpoints.Load(teamId, key);
        exists = current.Exists;
        valid = current.Valid && current.Checkpoint is not null;
        writeVersion = current.Checkpoint?.WriteVersion ?? 0;
        appliedWalSequence = current.Checkpoint?.AppliedWalSequence ?? 0;
        return true;
    }

    private long ReadWalSequence(string teamId, string key) => checkpoints!.TryGetKnownWalSequence(teamId, key, out var known) ? known : checkpoints.GetWalSequence(teamId, key);

    public async Task<(bool Ok, bool Conflict, AuditReceipt? Receipt)> AppendAsync(AuditScopeKey scope, string turnId, string turnRevision, string idempotencyKey, string requestHash, string kind, IReadOnlyList<FactBase> facts, IReadOnlyList<AuditFinding> findings, long nowMs)
    {
        using var lease = checkpoints?.Acquire(scope.TeamId, scope.Key("hot"));
        var gate = locks.GetOrAdd(scope.Key("hotlock"), _ => new object());
        lock (gate)
        {
            var key = scope.Key("hot");
            var appendAllocatedBefore = GC.GetAllocatedBytesForCurrentThread();
            var validatedSeeded = false;
            if (checkpoints is not null && seededScopes.ContainsKey(key) && loadedVersions.ContainsKey(key))
            {
                if (!publishing.ContainsKey(key))
                {
                    var readable = TryReadCommitted(scope.TeamId, key, out var exists, out var valid, out var writeVersion, out _) && exists && valid && loadedVersions.TryGetValue(key, out var observed) && observed == writeVersion;
                    if (!readable && !publishing.ContainsKey(key)) { Evict(key); return (false, false, null); }
                    if (readable && ReadWalSequence(scope.TeamId, key) != (walSequences.TryGetValue(key, out var watchedSequence) ? watchedSequence : 0) && !publishing.ContainsKey(key)) { Evict(key); return (false, false, null); }
                }
                validatedSeeded = !publishing.ContainsKey(key);
            }
            var projection = projections.GetOrAdd(key, _ => { var created = TurnAuditHotProjection.Create(scope); var pending = pendingSeals.GetOrAdd(key, _ => new List<TurnAuditSummary>()); created.OnSeal = summary => pending.Add(summary); return created; });
            if (!PrepareCore(scope, projection, turnId, turnRevision, nowMs, validateSeeded: !validatedSeeded)) return (false, false, null);
            if (!validatedSeeded && checkpoints is not null && loadedVersions.ContainsKey(key))
            {
                if (!publishing.ContainsKey(key))
                {
                    var readable = TryReadCommitted(scope.TeamId, key, out var exists, out var valid, out var writeVersion, out _) && exists && valid && loadedVersions.TryGetValue(key, out var observed) && observed == writeVersion;
                    if (!readable && !publishing.ContainsKey(key)) { Evict(key); return (false, false, null); }
                }
            }
            var replay = projection.HasReceipt(idempotencyKey);
            if (checkpoints is not null && !replay && !loadedVersions.ContainsKey(key))
            {
                try
                {
                    lock (persistGates.GetOrAdd(key, _ => new object())) checkpoints.Save(projection.CaptureCheckpoint());
                    var committedBase = checkpoints.Load(scope.TeamId, key);
                    if (!committedBase.Exists || !committedBase.Valid || committedBase.Checkpoint is null) throw new IOException("checkpoint readback invalid after base save");
                    loadedVersions[key] = committedBase.Checkpoint.WriteVersion;
                }
                catch { Evict(key); return (false, false, null); }
            }
            var tryAllocatedBefore = GC.GetAllocatedBytesForCurrentThread();
            var tryStarted = System.Diagnostics.Stopwatch.GetTimestamp();
            var result = projection.TryAppend(turnId, turnRevision, idempotencyKey, requestHash, kind, facts, findings, nowMs);
            var tryAllocated = GC.GetAllocatedBytesForCurrentThread() - tryAllocatedBefore;
            var tryElapsed = System.Diagnostics.Stopwatch.GetTimestamp() - tryStarted;
            if (result.Ok && !replay)
            {
                try
                {
                    if (checkpoints is not null)
                    {
                        var nextSequence = (walSequences.TryGetValue(key, out var priorSequence) ? priorSequence : 0) + 1;
                        var walAllocatedBefore = GC.GetAllocatedBytesForCurrentThread();
                        var walStarted = System.Diagnostics.Stopwatch.GetTimestamp();
                        checkpoints.AppendWal(scope.TeamId, key, new TurnAuditWalRecord { TeamId = scope.TeamId, ScopeKey = key, Sequence = nextSequence, TurnId = turnId, TurnRevision = turnRevision, IdempotencyKey = idempotencyKey, RequestHash = requestHash, Kind = kind, Facts = facts.ToList(), Findings = findings.ToList(), NowMs = nowMs });
                        Interlocked.Add(ref appendWalTicks, System.Diagnostics.Stopwatch.GetTimestamp() - walStarted);
                        Interlocked.Add(ref appendWalAllocatedBytes, GC.GetAllocatedBytesForCurrentThread() - walAllocatedBefore);
                        walSequences[key] = nextSequence;
                        if (!deferSealCheckpoint && pendingSeals.TryGetValue(key, out var sealedPending) && sealedPending.Count > 0)
                        {
                            lock (persistGates.GetOrAdd(key, _ => new object()))
                            {
                                checkpoints.RotateWal(scope.TeamId, key);
                                var sealSnapshot = projection.CaptureCheckpoint();
                                sealSnapshot.AppliedWalSequence = nextSequence;
                                checkpoints.Save(sealSnapshot);
                                var committed = checkpoints.Load(scope.TeamId, key);
                                if (!committed.Exists || !committed.Valid || committed.Checkpoint is null) throw new IOException("checkpoint readback invalid after seal save");
                                loadedVersions[key] = committed.Checkpoint.WriteVersion;
                                if (loadedVersions[key] > 0 && committed.Checkpoint.AppliedWalSequence >= nextSequence) checkpoints.ResetWal(scope.TeamId, key, nextSequence);
                            }
                        }
                        if (checkpoints.GetWalLength(scope.TeamId, key) >= backgroundWalBytes)
                        {
                            backgroundTriggerSequences.Enqueue(nextSequence);
                            lock (backgroundEventsGate) backgroundEvents.Add(new BackgroundCompactionEvent { TriggerWalSequence = nextSequence, TriggerAppendOrdinal = Volatile.Read(ref appendSuccessCount) + 1 });
                            var version = projection.CaptureVersion(nextSequence);
                            background.GetOrAdd(key, workerKey =>
                            {
                                var lazy = new Lazy<Task>(() => Task.Run(() => CompactAsync(scope, key, version)));
                                _ = lazy.Value.ContinueWith(_ => background.TryRemove(workerKey, out var _), TaskScheduler.Default);
                                return lazy;
                            });
                        }
                    }
                    foreach (var summary in pendingSeals.GetOrAdd(key, _ => new List<TurnAuditSummary>()).ToList())
                    {
                        OnSeal?.Invoke(summary);
                        if (pendingSeals.TryGetValue(key, out var pendingList)) pendingList.Remove(summary);
                    }
                    reconciledScopes[key] = true;
                    Interlocked.Increment(ref appendSuccessCount);
                    Interlocked.Add(ref appendAllocatedBytes, GC.GetAllocatedBytesForCurrentThread() - appendAllocatedBefore);
                    Interlocked.Add(ref appendTryAllocatedBytes, tryAllocated);
                    Interlocked.Add(ref appendTryTicks, tryElapsed);
                }
                catch { Evict(key); return (false, false, null); }
            }
            return (result.Ok, result.Conflict, result.Receipt);
        }
    }

    private async Task CompactAsync(AuditScopeKey scope, string key, TurnAuditHotVersion version)
    {
        publishing[key] = true;
        BackgroundCompactionEvent? metricsEvent;
        lock (backgroundEventsGate) metricsEvent = backgroundEvents.FirstOrDefault(e => e.TriggerWalSequence == version.WalSequence);
        try
        {
            lock (locks.GetOrAdd(scope.Key("hotlock"), _ => new object())) checkpoints!.RotateWal(scope.TeamId, key);
            if (metricsEvent is not null) metricsEvent.SaveStartAppendOrdinal = Volatile.Read(ref appendSuccessCount);
            if (BackgroundBeforeSave is { } hook) await hook().ConfigureAwait(false);
            lock (persistGates.GetOrAdd(key, _ => new object()))
            {
                shutdown.Token.ThrowIfCancellationRequested();
                var latest = checkpoints!.Load(scope.TeamId, key);
                if (latest.Exists)
                {
                    if (!latest.Valid || latest.Checkpoint is null) throw new IOException("background checkpoint readback invalid before save");
                    if (latest.Checkpoint.AppliedWalSequence >= version.WalSequence)
                    {
                        loadedVersions[key] = latest.Checkpoint.WriteVersion;
                        Interlocked.Increment(ref backgroundSupersededCount);
                        if (metricsEvent is not null) { metricsEvent.Superseded = true; metricsEvent.ResetEndAppendOrdinal = Volatile.Read(ref appendSuccessCount); }
                        return;
                    }
                }
                var snapshot = version.StorageSnapshot();
                var saveStarted = System.Diagnostics.Stopwatch.GetTimestamp();
                checkpoints!.Save(snapshot);
                Interlocked.Increment(ref backgroundSaveCount);
                Interlocked.Add(ref backgroundSaveTicks, System.Diagnostics.Stopwatch.GetTimestamp() - saveStarted);
                if (metricsEvent is not null) metricsEvent.SaveEndAppendOrdinal = Volatile.Read(ref appendSuccessCount);
                BackgroundStage?.Invoke("after-save");
                var committed = checkpoints.Load(scope.TeamId, key);
                BackgroundStage?.Invoke("after-readback");
                if (!committed.Exists || !committed.Valid || committed.Checkpoint is null || committed.Checkpoint.AppliedWalSequence < version.WalSequence) throw new IOException("background checkpoint readback invalid");
                loadedVersions[key] = committed.Checkpoint.WriteVersion;
                shutdown.Token.ThrowIfCancellationRequested();
                BackgroundStage?.Invoke("before-reset");
                shutdown.Token.ThrowIfCancellationRequested();
                checkpoints.ResetWal(scope.TeamId, key, version.WalSequence);
                Interlocked.Increment(ref backgroundResetCount);
                if (metricsEvent is not null) metricsEvent.ResetEndAppendOrdinal = Volatile.Read(ref appendSuccessCount);
            }
        }
        catch (OperationCanceledException) { if (metricsEvent is not null) { metricsEvent.Cancelled = true; metricsEvent.ResetEndAppendOrdinal = Volatile.Read(ref appendSuccessCount); } }
        catch (Exception error) { LastBackgroundError = error; if (metricsEvent is not null) { metricsEvent.Failed = true; metricsEvent.ResetEndAppendOrdinal = Volatile.Read(ref appendSuccessCount); } Evict(key); }
        finally { publishing.TryRemove(key, out _); }
    }

    private static bool TrySeedScope(TurnAuditHotProjection projection, AuditScopeKey scope, AuditLedgerState state, string turnId, string turnRevision, long nowMs)
    {
        if (!string.Equals(state.TeamId, scope.TeamId, StringComparison.OrdinalIgnoreCase)) return false;
        var sessionFacts = state.Facts.OfType<SessionFact>().Where(f => string.Equals((f.SessionId ?? "").Trim(), scope.SessionId, StringComparison.OrdinalIgnoreCase) && (string.IsNullOrWhiteSpace(f.TeamId) || string.Equals(f.TeamId, scope.TeamId, StringComparison.OrdinalIgnoreCase))).ToList();
        var explicitScope = !string.Equals(scope.RootSessionId, scope.SessionId, StringComparison.Ordinal) || scope.ParentSessionId.Length > 0;
        bool Matches(SessionFact fact) => string.Equals((fact.RootSessionId ?? scope.SessionId).Trim(), scope.RootSessionId, StringComparison.OrdinalIgnoreCase) && string.Equals((fact.ParentSessionId ?? "").Trim(), scope.ParentSessionId, StringComparison.OrdinalIgnoreCase);
        if (explicitScope && !sessionFacts.Any(Matches)) return false;
        if (sessionFacts.Count > 0 && sessionFacts.Any(f => !Matches(f))) return false;
        var scopedFacts = state.Facts.Where(f => FactInScope(f, scope)).ToList();
        var factIds = new HashSet<string>(scopedFacts.Select(f => f.FactId), StringComparer.Ordinal);
        var scopedFindings = state.Findings.Where(f => FindingInScope(f, scope, factIds)).ToList();
        var findingIds = new HashSet<string>(scopedFindings.Select(f => f.FindingId), StringComparer.Ordinal);
        var scopedReceipts = state.Receipts.Values.Where(r => r.RefIds.Any(id => factIds.Contains(id) || findingIds.Contains(id))).ToList();
        return projection.TrySeedPersisted(scopedFacts, scopedFindings, scopedReceipts, turnId, turnRevision, nowMs);
    }

    private static bool FactInScope(FactBase fact, AuditScopeKey scope)
    {
        if (!string.IsNullOrWhiteSpace(fact.TeamId) && !string.Equals(fact.TeamId, scope.TeamId, StringComparison.OrdinalIgnoreCase)) return false;
        if (!string.Equals((fact.SessionId ?? "").Trim(), scope.SessionId, StringComparison.OrdinalIgnoreCase)) return false;
        var role = (fact.ActorRole ?? "").Trim();
        return string.Equals(role, scope.RoleScope, StringComparison.OrdinalIgnoreCase) || string.Equals(role, "unknown", StringComparison.OrdinalIgnoreCase);
    }

    private static bool FindingInScope(AuditFinding finding, AuditScopeKey scope, HashSet<string> factIds)
    {
        if (!string.IsNullOrWhiteSpace(finding.TeamId) && !string.Equals(finding.TeamId, scope.TeamId, StringComparison.OrdinalIgnoreCase)) return false;
        if (!string.Equals((finding.SessionId ?? "").Trim(), scope.SessionId, StringComparison.OrdinalIgnoreCase)) return false;
        return finding.EvidenceRefs.Any(factIds.Contains);
    }

    public IReadOnlyList<object> ReadDiagnostics()
    {
        var rows = new List<object>();
        foreach (var projection in projections.Values)
        {
            if (projection.Scope is null) continue;
            var gate = locks.GetOrAdd(projection.Scope.Key("hotlock"), _ => new object());
            lock (gate)
            {
                rows.Add(new
                {
                    scope = AuditJson.Sha256Hex(projection.Scope.Canonical)[..16],
                    turnId = projection.CurrentTurnId,
                    turnRevision = projection.CurrentTurnRevision,
                    activeFactCount = projection.ActiveFactCount,
                    activeFindingCount = projection.ActiveFindingCount,
                    receipts = projection.Receipts.Count,
                    recentSummaries = projection.RecentSummaries.Count,
                    warnings = projection.WarningKeys.OrderBy(x => x, StringComparer.Ordinal).ToArray(),
                    cooldowns = projection.Cooldowns.OrderBy(x => x.Key, StringComparer.Ordinal).Select(x => new { key = x.Key, atMs = x.Value }).ToArray(),
                    windows = projection.ToolFailureWindows.OrderBy(x => x.Key, StringComparer.Ordinal).Select(x => new { key = x.Key, atMs = x.Value.ToArray() }).ToArray(),
                    tools = projection.ActiveFacts.OfType<ToolCallFact>().Select(t => new { t.ToolName, t.Outcome, t.Status, t.OccurredAtMs, t.SessionId }).ToArray(),
                    factsByType = projection.ActiveFacts.GroupBy(f => f.Type, StringComparer.Ordinal).OrderBy(g => g.Key, StringComparer.Ordinal).Select(g => new { type = g.Key, count = g.Count() }).ToArray(),
                    findings = projection.ActiveFindings.Select(f => new
                    {
                        f.FindingId, f.RuleId, f.RuleVersion, f.MessageCode, f.Effect, f.Status, f.Verdict, f.DedupeKey, f.GroupKey,
                        f.Severity, f.Suppression, f.CreatedAtMs, window = f.Window is null ? null : new { f.Window.FromMs, f.Window.ToMs },
                        evidenceCount = f.EvidenceRefs.Count, sampleCount = f.SampleIds.Count,
                    }).ToArray(),
                    findingRecords = projection.ActiveFindings.ToArray(),
                });
            }
        }
        return rows;
    }
}
