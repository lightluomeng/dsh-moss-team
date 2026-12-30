using System.Text.Json;
using Orleans;
using Orleans.Runtime;
using Orleans.Transactions.Abstractions;

namespace DshMossTeam.Platform;

public static class OutboxPumpLimits
{
    public const int DefaultMaxSources = 32;
    public const int MaxSources = 64;
    public const int DefaultMaxEvents = 64;
    public const int MaxEvents = 256;
    public const int DefaultMaxBytes = 262_144;
    public const int MinMaxBytes = 1024;
    public const int MaxMaxBytes = 1_048_576;
    public const int DefaultLeaseMs = 15_000;
    public const int MinLeaseMs = 1_000;
    public const int MaxLeaseMs = 120_000;
    public const int MaxAttempts = 5;
    public const int MaxPendingBatches = 256;
    public const int MaxDeadLetters = 128;
    public const int MaxDeliveredTombstones = 128;
    public const int GhostGraceMs = 5_000;
    public const int ReaderTtlMs = 250;
    public const int DeadLetterRetryMs = 60_000;
}

[GenerateSerializer]
public sealed class OutboxPumpRequest
{
    [Id(0)] public int MaxSources { get; set; } = OutboxPumpLimits.DefaultMaxSources;
    [Id(1)] public int MaxEvents { get; set; } = OutboxPumpLimits.DefaultMaxEvents;
    [Id(2)] public int MaxBytes { get; set; } = OutboxPumpLimits.DefaultMaxBytes;
    [Id(3)] public int LeaseMs { get; set; } = OutboxPumpLimits.DefaultLeaseMs;
    [Id(4)] public long? NowMs { get; set; }
}

[GenerateSerializer]
public sealed class OutboxPumpPendingBatch
{
    [Id(0)] public string BatchId { get; set; } = "";
    [Id(1)] public string SourceGrainKey { get; set; } = "";
    [Id(2)] public string StreamId { get; set; } = "";
    [Id(3)] public ulong Generation { get; set; }
    [Id(4)] public string LeaseId { get; set; } = "";
    [Id(5)] public List<OutboxEnvelope> Entries { get; set; } = new();
    [Id(6)] public int Attempts { get; set; }
    [Id(7)] public string Status { get; set; } = "pending";
    [Id(8)] public string? LastErrorCode { get; set; }
    [Id(9)] public bool LastErrorRetryable { get; set; }
    [Id(10)] public long CreatedAtMs { get; set; }
    [Id(11)] public long UpdatedAtMs { get; set; }
    [Id(12)] public long NextAttemptAtMs { get; set; }
}

[GenerateSerializer]
public sealed class OutboxPumpLease
{
    [Id(0)] public string SourceGrainKey { get; set; } = "";
    [Id(1)] public string StreamId { get; set; } = "";
    [Id(2)] public string LeaseId { get; set; } = "";
    [Id(3)] public long LeaseUntilMs { get; set; }
    [Id(4)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class OutboxDeliveredTombstone
{
    [Id(0)] public string BatchId { get; set; } = "";
    [Id(1)] public string SourceGrainKey { get; set; } = "";
    [Id(2)] public string StreamId { get; set; } = "";
    [Id(3)] public int EventCount { get; set; }
    [Id(4)] public bool OutboxEmpty { get; set; }
    [Id(5)] public long DeliveredAtMs { get; set; }
}

[GenerateSerializer]
public sealed class OutboxPumpSourceResult
{
    [Id(0)] public string SourceGrainKey { get; set; } = "";
    [Id(1)] public string StreamId { get; set; } = "";
    [Id(2)] public string Status { get; set; } = "skipped";
    [Id(3)] public string? BatchId { get; set; }
    [Id(4)] public string? ErrorCode { get; set; }
    [Id(5)] public bool Retryable { get; set; }
    [Id(6)] public int? RetryAfterMs { get; set; }
    [Id(7)] public int EventCount { get; set; }
    [Id(8)] public int IngestedCount { get; set; }
    [Id(9)] public int AckedCount { get; set; }
    [Id(10)] public bool OutboxEmpty { get; set; }
    [Id(11)] public string? ErrorDetail { get; set; }
}

[GenerateSerializer]
public sealed class OutboxPumpCycleResult
{
    [Id(0)] public string FeedIncarnation { get; set; } = "";
    [Id(1)] public long FeedSeq { get; set; }
    [Id(2)] public int Scanned { get; set; }
    [Id(3)] public int Pumped { get; set; }
    [Id(4)] public int Acked { get; set; }
    [Id(5)] public int IngestedEvents { get; set; }
    [Id(6)] public int Failed { get; set; }
    [Id(7)] public int DeadLettered { get; set; }
    [Id(8)] public List<OutboxPumpSourceResult> Sources { get; set; } = new();
}

[GenerateSerializer]
public sealed class OutboxPumpBackupInfo
{
    [Id(0)] public string FeedIncarnation { get; set; } = "";
    [Id(1)] public int LeaseCount { get; set; }
    [Id(2)] public int PendingCount { get; set; }
    [Id(3)] public int DeadLetterCount { get; set; }
    [Id(4)] public int DeliveredTombstoneCount { get; set; }
    [Id(5)] public List<OutboxPumpPendingBatch> PendingBatches { get; set; } = new();
    [Id(6)] public string StateSha256 { get; set; } = "";
}

[GenerateSerializer]
public sealed class OutboxPumpState
{
    [Id(0)] public List<OutboxPumpLease> Leases { get; set; } = new();
    [Id(1)] public List<OutboxPumpPendingBatch> Pending { get; set; } = new();
    [Id(2)] public List<OutboxDeliveredTombstone> DeliveredTombstones { get; set; } = new();
    [Id(3)] public Dictionary<string, long> EmptySince { get; set; } = new(StringComparer.Ordinal);
    [Id(4)] public string? LastFeedIncarnation { get; set; }
    [Id(5)] public long LastGcAtMs { get; set; }
}

public interface IOutboxPumpGrain : IGrainWithStringKey
{
    Task<OutboxPumpCycleResult> PumpOnceAsync(OutboxPumpRequest request);
    Task<OutboxPumpBackupInfo> GetBackupInventoryAsync();
    Task<List<OutboxPumpPendingBatch>> ListPendingDeliveriesAsync();
    Task<bool> RequeueDeadLetterAsync(string batchId, long? nowMs = null);
    Task<int> GarbageCollectAsync(long? nowMs = null, int retainDeliveredMs = 300_000);
    Task<bool> RefreshSourceAsync(string sourceGrainKey, string streamId, long? nowMs = null);
}

public sealed class OutboxPumpGrain : Grain, IOutboxPumpGrain
{
    private readonly IPersistentState<OutboxPumpState> _state;
    private readonly IGrainFactory _grains;
    private readonly OutboxCommittedReaderRegistry _readerRegistry;

    private readonly IDebugPerfSink? _perf;

    public OutboxPumpGrain([PersistentState("outboxPump")] IPersistentState<OutboxPumpState> state, IGrainFactory grains, OutboxCommittedReaderRegistry readerRegistry, IDebugPerfSink? perf = null)
    {
        _state = state;
        _grains = grains;
        _readerRegistry = readerRegistry;
        _perf = perf?.Enabled == true ? perf : null;
        if (_readerRegistry.Reader is null) _readerRegistry.Reader = new OutboxCommittedReader(grains, OutboxPumpLimits.ReaderTtlMs);
    }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private string FeedKey => TeamKeys.EventsFeedKey(TeamId);
    private string DirectoryKey => TeamKeys.OutboxDirectoryKey(TeamId);
    private static long ClockMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private IOutboxCommittedReaderControl? ReaderControl => _readerRegistry.Reader as IOutboxCommittedReaderControl;

    private IOutboxSource ResolveSource(string sourceGrainKey)
    {
        if (string.Equals(sourceGrainKey, TeamKeys.TeamKey(TeamId), StringComparison.Ordinal)) return _grains.GetGrain<ITeamGrain>(sourceGrainKey);
        var segments = sourceGrainKey.Split('/');
        var rooted = sourceGrainKey.StartsWith("team/", StringComparison.Ordinal) || sourceGrainKey.StartsWith("session/", StringComparison.Ordinal);
        if (rooted && segments.Length == 4 && segments[1] == TeamId && segments[2] == "member" && segments[3].Length > 0)
            return _grains.GetGrain<IMemberGrain>(sourceGrainKey);
        if (string.Equals(sourceGrainKey, TeamKeys.BoardKey(TeamId), StringComparison.Ordinal)) return _grains.GetGrain<IBoardGrain>(sourceGrainKey);
        if (rooted && sourceGrainKey.EndsWith("/discussion", StringComparison.Ordinal)) return _grains.GetGrain<IDiscussionGrain>(sourceGrainKey);
        if (rooted && sourceGrainKey.EndsWith("/comments", StringComparison.Ordinal)) return _grains.GetGrain<ITaskCommentGrain>(sourceGrainKey);
        if (rooted && sourceGrainKey.EndsWith("/schedule", StringComparison.Ordinal)) return _grains.GetGrain<IScheduleGrain>(sourceGrainKey);
        if (rooted && sourceGrainKey.Contains("/attachment/", StringComparison.Ordinal)) return _grains.GetGrain<IAttachmentGrain>(sourceGrainKey);
        if (rooted && sourceGrainKey.Contains("/task/", StringComparison.Ordinal)) return _grains.GetGrain<ITaskGrain>(sourceGrainKey);
        throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "outbox source type is not registered for pump", retryable: true, details: "unsupported_source");
    }

    private static OutboxPumpState Clone(OutboxPumpState s) => new()
    {
        Leases = (s.Leases ?? new()).Select(l => new OutboxPumpLease
        {
            SourceGrainKey = l.SourceGrainKey, StreamId = l.StreamId, LeaseId = l.LeaseId, LeaseUntilMs = l.LeaseUntilMs, UpdatedAtMs = l.UpdatedAtMs,
        }).ToList(),
        Pending = (s.Pending ?? new()).Select(CopyPending).ToList(),
        DeliveredTombstones = (s.DeliveredTombstones ?? new()).Select(t => new OutboxDeliveredTombstone
        {
            BatchId = t.BatchId, SourceGrainKey = t.SourceGrainKey, StreamId = t.StreamId, EventCount = t.EventCount, OutboxEmpty = t.OutboxEmpty, DeliveredAtMs = t.DeliveredAtMs,
        }).ToList(),
        EmptySince = new Dictionary<string, long>(s.EmptySince ?? new(), StringComparer.Ordinal),
        LastFeedIncarnation = s.LastFeedIncarnation,
        LastGcAtMs = s.LastGcAtMs,
    };

    private async Task<bool> CommitAsync(Func<OutboxPumpState, bool> mutate)
    {
        var previous = _state.State;
        var next = Clone(previous);
        if (!mutate(next)) return false;
        _state.State = next;
        try { await _state.WriteStateAsync().ConfigureAwait(true); }
        catch { _state.State = previous; throw; }
        return true;
    }

    private static OutboxPumpPendingBatch CopyPending(OutboxPumpPendingBatch p) => new()
    {
        BatchId = p.BatchId, SourceGrainKey = p.SourceGrainKey, StreamId = p.StreamId, Generation = p.Generation, LeaseId = p.LeaseId,
        Entries = (p.Entries ?? new()).Select(OutboxEngine.CopyEnvelope).ToList(), Attempts = p.Attempts, Status = p.Status,
        LastErrorCode = p.LastErrorCode, LastErrorRetryable = p.LastErrorRetryable, CreatedAtMs = p.CreatedAtMs, UpdatedAtMs = p.UpdatedAtMs, NextAttemptAtMs = p.NextAttemptAtMs,
    };

    private static string LeaseIdFor(string teamId, string sourceKey, string streamId) => $"lease-{teamId}-{OutboxCanonicalizer.Sha256Hex(sourceKey + "\n" + streamId)[..16]}-{Guid.NewGuid():N}";

    public async Task<OutboxPumpCycleResult> PumpOnceAsync(OutboxPumpRequest request)
    {
        var sink = _perf;
        var started = sink is not null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        try
        {
            var result = await PumpOnceCoreAsync(request).ConfigureAwait(true);
            if (sink is not null) sink.Record("outbox", "grain-pump", result.Failed > 0 ? "partial" : "ok", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: result.Failed, retries: 0, rows: result.IngestedEvents, bytes: result.Pumped, backpressure: result.DeadLettered);
            return result;
        }
        catch (Exception) when (sink is not null)
        {
            sink.Record("outbox", "grain-pump", "error", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1);
            throw;
        }
    }

    private async Task<OutboxPumpCycleResult> PumpOnceCoreAsync(OutboxPumpRequest request)
    {
        request ??= new OutboxPumpRequest();
        var maxSources = Math.Clamp(request.MaxSources, 1, OutboxPumpLimits.MaxSources);
        var maxEvents = Math.Clamp(request.MaxEvents, 1, OutboxPumpLimits.MaxEvents);
        var maxBytes = Math.Clamp(request.MaxBytes, OutboxPumpLimits.MinMaxBytes, OutboxPumpLimits.MaxMaxBytes);
        var leaseMs = Math.Clamp(request.LeaseMs, OutboxPumpLimits.MinLeaseMs, OutboxPumpLimits.MaxLeaseMs);
        var now = request.NowMs ?? ClockMs;
        var feed = _grains.GetGrain<ITeamEventFeedGrain>(FeedKey);
        var result = new OutboxPumpCycleResult();
        try
        {
            var feedStatus = await feed.GetStatusAsync().ConfigureAwait(true);
            result.FeedIncarnation = feedStatus.Incarnation;
            result.FeedSeq = feedStatus.FeedSeq;
            if (!string.IsNullOrEmpty(feedStatus.Incarnation) && !string.Equals(_state.State.LastFeedIncarnation, feedStatus.Incarnation, StringComparison.Ordinal))
            {
                ReaderControl?.InvalidateAll();
                await CommitAsync(s =>
                {
                    if (string.Equals(s.LastFeedIncarnation, feedStatus.Incarnation, StringComparison.Ordinal)) return false;
                    s.LastFeedIncarnation = feedStatus.Incarnation;
                    return true;
                }).ConfigureAwait(true);
            }
        }
        catch (Exception ex) when (ex is not OutboxContractException)
        {
            ReaderControl?.InvalidateAll();
        }
        var processedSources = new HashSet<string>(StringComparer.Ordinal);
        foreach (var pending in _state.State.Pending.Where(p => p.Status == "pending" && p.NextAttemptAtMs <= now).OrderBy(p => p.NextAttemptAtMs).Take(maxSources).ToList())
        {
            var sourceResult = await ProcessPendingAsync(pending.BatchId, feed, now, leaseMs).ConfigureAwait(true);
            result.Sources.Add(sourceResult);
            processedSources.Add(pending.SourceGrainKey + "\n" + pending.StreamId);
        }
        var directory = _grains.GetGrain<IOutboxDirectory>(DirectoryKey);
        List<OutboxDirectoryEntry> entries;
        try { entries = await directory.ScanAsync(Math.Min(256, maxSources + processedSources.Count + 8)).ConfigureAwait(true); }
        catch { entries = new List<OutboxDirectoryEntry>(); }
        foreach (var entry in entries)
        {
            if (result.Sources.Count >= maxSources + processedSources.Count) break;
            var id = entry.SourceGrainKey + "\n" + entry.StreamId;
            if (!processedSources.Add(id)) continue;
            result.Scanned++;
            if (_state.State.Pending.Any(p => p.SourceGrainKey == entry.SourceGrainKey && p.StreamId == entry.StreamId && p.Status == "pending"))
            {
                result.Sources.Add(new OutboxPumpSourceResult { SourceGrainKey = entry.SourceGrainKey, StreamId = entry.StreamId, Status = "pending_backoff" });
                continue;
            }
            var deadLetter = _state.State.Pending.Where(p => p.SourceGrainKey == entry.SourceGrainKey && p.StreamId == entry.StreamId && p.Status == "dead_letter").OrderByDescending(p => p.UpdatedAtMs).FirstOrDefault();
            if (deadLetter is not null)
            {
                if (deadLetter.NextAttemptAtMs > now)
                {
                    result.Sources.Add(new OutboxPumpSourceResult { SourceGrainKey = entry.SourceGrainKey, StreamId = entry.StreamId, Status = "dead_letter_backoff", ErrorCode = deadLetter.LastErrorCode });
                    continue;
                }
                await RequeueDeadLetterAsync(deadLetter.BatchId, now).ConfigureAwait(true);
                result.Sources.Add(new OutboxPumpSourceResult { SourceGrainKey = entry.SourceGrainKey, StreamId = entry.StreamId, Status = "requeued_dead_letter", ErrorCode = deadLetter.LastErrorCode });
                continue;
            }
            ReaderControl?.InvalidateIfOlderThan(entry.SourceGrainKey, entry.UpdatedAtMs);
            string leaseId;
            var existingLease = _state.State.Leases.FirstOrDefault(l => l.SourceGrainKey == entry.SourceGrainKey && l.StreamId == entry.StreamId);
            if (existingLease is not null && existingLease.LeaseUntilMs > now) leaseId = existingLease.LeaseId;
            else leaseId = LeaseIdFor(TeamId, entry.SourceGrainKey, entry.StreamId);
            var reader = _readerRegistry.Reader;
            if (reader is not null)
            {
                try
                {
                    var warm = await reader.ReadAsync(entry.SourceGrainKey).ConfigureAwait(true);
                    if (warm is null)
                    {
                        await ReleaseLeaseAsync(entry.SourceGrainKey, entry.StreamId).ConfigureAwait(true);
                        result.Failed++;
                        result.Sources.Add(new OutboxPumpSourceResult { SourceGrainKey = entry.SourceGrainKey, StreamId = entry.StreamId, Status = "snapshot_rebuilding", ErrorCode = OutboxErrorCodes.SnapshotRebuilding, Retryable = true, RetryAfterMs = 500 });
                        continue;
                    }
                }
                catch (OutboxContractException ex)
                {
                    await ReleaseLeaseAsync(entry.SourceGrainKey, entry.StreamId).ConfigureAwait(true);
                    result.Failed++;
                    result.Sources.Add(new OutboxPumpSourceResult { SourceGrainKey = entry.SourceGrainKey, StreamId = entry.StreamId, Status = ex.Code == OutboxErrorCodes.SnapshotRebuilding ? "snapshot_rebuilding" : "take_failed", ErrorCode = ex.Code, Retryable = ex.Retryable, RetryAfterMs = ex.RetryAfterMs ?? 500, ErrorDetail = ex.Message });
                    continue;
                }
                catch (Exception ex)
                {
                    await ReleaseLeaseAsync(entry.SourceGrainKey, entry.StreamId).ConfigureAwait(true);
                    result.Failed++;
                    result.Sources.Add(new OutboxPumpSourceResult { SourceGrainKey = entry.SourceGrainKey, StreamId = entry.StreamId, Status = "take_failed", ErrorCode = "source_read_failed", Retryable = true, RetryAfterMs = 500, ErrorDetail = ex.GetType().Name + ": " + ex.Message });
                    continue;
                }
            }
            OutboxBatch batch;
            try
            {
                var source = ResolveSource(entry.SourceGrainKey);
                batch = await source.TakeOutboxSnapshotAsync(leaseId, maxEvents, maxBytes).ConfigureAwait(true);
            }
            catch (OutboxContractException ex)
            {
                ReaderControl?.Invalidate(entry.SourceGrainKey);
                await ReleaseLeaseAsync(entry.SourceGrainKey, entry.StreamId).ConfigureAwait(true);
                result.Failed++;
                result.Sources.Add(new OutboxPumpSourceResult { SourceGrainKey = entry.SourceGrainKey, StreamId = entry.StreamId, Status = ex.Code == OutboxErrorCodes.SnapshotRebuilding ? "snapshot_rebuilding" : "take_failed", ErrorCode = ex.Code, Retryable = ex.Retryable, RetryAfterMs = ex.RetryAfterMs });
                continue;
            }
            catch (Exception ex)
            {
                ReaderControl?.Invalidate(entry.SourceGrainKey);
                await ReleaseLeaseAsync(entry.SourceGrainKey, entry.StreamId).ConfigureAwait(true);
                result.Failed++;
                result.Sources.Add(new OutboxPumpSourceResult { SourceGrainKey = entry.SourceGrainKey, StreamId = entry.StreamId, Status = "take_failed", ErrorCode = "source_read_failed", Retryable = true, RetryAfterMs = 500, ErrorDetail = ex.GetType().Name + ": " + ex.Message + (ex.InnerException is null ? "" : " / " + ex.InnerException.GetType().Name + ": " + ex.InnerException.Message) });
                continue;
            }
            if (batch.IsEmpty)
            {
                await CommitAsync(s =>
                {
                    var changed = s.Leases.RemoveAll(l => l.SourceGrainKey == entry.SourceGrainKey && l.StreamId == entry.StreamId) > 0;
                    if (!s.EmptySince.ContainsKey(id)) { s.EmptySince[id] = now; changed = true; }
                    return changed;
                }).ConfigureAwait(true);
                result.Sources.Add(new OutboxPumpSourceResult { SourceGrainKey = entry.SourceGrainKey, StreamId = entry.StreamId, Status = "empty" });
                continue;
            }
            var pending = new OutboxPumpPendingBatch
            {
                BatchId = batch.BatchId, SourceGrainKey = batch.SourceGrainKey, StreamId = batch.StreamId, Generation = batch.Generation, LeaseId = batch.LeaseId,
                Entries = batch.Entries.Select(OutboxEngine.CopyEnvelope).ToList(), Attempts = 0, Status = "pending", CreatedAtMs = now, UpdatedAtMs = now, NextAttemptAtMs = now,
            };
            await CommitAsync(s =>
            {
                s.Leases.RemoveAll(l => l.SourceGrainKey == entry.SourceGrainKey && l.StreamId == entry.StreamId);
                s.Leases.Add(new OutboxPumpLease { SourceGrainKey = entry.SourceGrainKey, StreamId = entry.StreamId, LeaseId = leaseId, LeaseUntilMs = now + leaseMs, UpdatedAtMs = now });
                s.Pending.Add(CopyPendingForState(pending));
                s.EmptySince.Remove(id);
                while (s.Pending.Count(p => p.Status == "pending") > OutboxPumpLimits.MaxPendingBatches) s.Pending.RemoveAt(s.Pending.FindIndex(p => p.Status == "pending"));
                return true;
            }).ConfigureAwait(true);
            var sourceResult = await ProcessPendingAsync(batch.BatchId, feed, now, leaseMs).ConfigureAwait(true);
            result.Sources.Add(sourceResult);
            result.Pumped++;
            if (sourceResult.Status == "acked") result.Acked++;
            if (sourceResult.Status is "retry" or "dead_letter") result.Failed++;
            if (sourceResult.Status == "dead_letter") result.DeadLettered++;
            result.IngestedEvents += sourceResult.IngestedCount;
        }
        result.Acked += result.Sources.Count(s => s.Status == "acked" && !processedSources.Contains(s.SourceGrainKey + "\n" + s.StreamId));
        result.Acked = result.Sources.Count(s => s.Status == "acked");
        result.Failed = result.Sources.Count(s => s.Status is "retry" or "dead_letter" or "take_failed");
        result.DeadLettered = result.Sources.Count(s => s.Status == "dead_letter");
        result.IngestedEvents = result.Sources.Sum(s => s.IngestedCount);
        result.Pumped = result.Sources.Count(s => s.Status is "acked" or "retry" or "dead_letter");
        return result;
    }

    private static OutboxPumpPendingBatch CopyPendingForState(OutboxPumpPendingBatch p) => CopyPending(p);

    private async Task ReleaseLeaseAsync(string sourceKey, string streamId)
    {
        if (!_state.State.Leases.Any(l => l.SourceGrainKey == sourceKey && l.StreamId == streamId)) return;
        await CommitAsync(s => s.Leases.RemoveAll(l => l.SourceGrainKey == sourceKey && l.StreamId == streamId) > 0).ConfigureAwait(true);
    }

    private async Task<OutboxPumpSourceResult> ProcessPendingAsync(string batchId, ITeamEventFeedGrain feed, long now, int leaseMs)
    {
        var batch = _state.State.Pending.FirstOrDefault(p => p.BatchId == batchId);
        if (batch is null) return new OutboxPumpSourceResult { BatchId = batchId, Status = "missing", ErrorCode = "pending_not_found" };
        var sourceKey = batch.SourceGrainKey;
        var streamId = batch.StreamId;
        var result = new OutboxPumpSourceResult { SourceGrainKey = sourceKey, StreamId = streamId, BatchId = batchId, EventCount = batch.Entries.Count };
        var lease = _state.State.Leases.FirstOrDefault(l => l.SourceGrainKey == sourceKey && l.StreamId == streamId && l.LeaseId == batch.LeaseId);
        if (lease is null || lease.LeaseUntilMs <= now)
        {
            await CommitAsync(s =>
            {
                s.Leases.RemoveAll(l => l.SourceGrainKey == sourceKey && l.StreamId == streamId);
                s.Leases.Add(new OutboxPumpLease { SourceGrainKey = sourceKey, StreamId = streamId, LeaseId = batch.LeaseId, LeaseUntilMs = now + leaseMs, UpdatedAtMs = now });
                return true;
            }).ConfigureAwait(true);
        }
        TeamEventIngestResult ingest;
        try { ingest = await feed.IngestBatchAsync(new TeamEventIngestRequest { BatchId = batch.BatchId, SourceGrainKey = sourceKey, StreamId = streamId, Entries = batch.Entries.Select(OutboxEngine.CopyEnvelope).ToList(), NowMs = now }).ConfigureAwait(true); }
        catch (Exception ex) { return await FailPendingAsync(batchId, "ingest_failed", true, 500, now, result).ConfigureAwait(true); }
        if (!ingest.Accepted)
        {
            return await FailPendingAsync(batchId, ingest.ErrorCode ?? "ingest_rejected", ingest.Retryable, ingest.RetryAfterMs ?? (ingest.Retryable ? 500 : null), now, result).ConfigureAwait(true);
        }
        if (ingest.Receipts.Count != batch.Entries.Count || !ReceiptsMatch(batch.Entries, ingest.Receipts))
        {
            return await FailPendingAsync(batchId, "invalid_receipts", true, 500, now, result).ConfigureAwait(true);
        }
        IOutboxSource source;
        try { source = ResolveSource(sourceKey); }
        catch (OutboxContractException ex) { return await FailPendingAsync(batchId, ex.Code, ex.Retryable, ex.RetryAfterMs ?? 500, now, result).ConfigureAwait(true); }
        var hashes = batch.Entries.Select(e => e.PayloadHash).ToList();
        try
        {
            var ack = await source.AckOutboxAsync(batch.BatchId, ingest.Receipts, hashes, batch.Generation, batch.LeaseId).ConfigureAwait(true);
            ReaderControl?.Invalidate(sourceKey);
            await CommitAsync(s =>
            {
                s.Pending.RemoveAll(p => p.BatchId == batchId);
                s.Leases.RemoveAll(l => l.SourceGrainKey == sourceKey && l.StreamId == streamId);
                s.Pending.RemoveAll(p => p.Status == "dead_letter" && p.SourceGrainKey == sourceKey && p.StreamId == streamId && p.Generation <= batch.Generation);
                s.DeliveredTombstones.Add(new OutboxDeliveredTombstone { BatchId = batchId, SourceGrainKey = sourceKey, StreamId = streamId, EventCount = batch.Entries.Count, OutboxEmpty = ack.OutboxEmpty, DeliveredAtMs = now });
                while (s.DeliveredTombstones.Count > OutboxPumpLimits.MaxDeliveredTombstones) s.DeliveredTombstones.RemoveAt(0);
                return true;
            }).ConfigureAwait(true);
            result.Status = "acked";
            result.AckedCount = ack.AckedCount;
            result.OutboxEmpty = ack.OutboxEmpty;
            result.IngestedCount = ingest.Receipts.Count(r => !r.AlreadyExisted);
            return result;
        }
        catch (OutboxContractException ex)
        {
            ReaderControl?.Invalidate(sourceKey);
            return await FailPendingAsync(batchId, ex.Code, ex.Retryable && ex.Code is not (OutboxErrorCodes.StaleBatch or OutboxErrorCodes.InvalidBatch or OutboxErrorCodes.PrefixMismatch or OutboxErrorCodes.PayloadHashMismatch or OutboxErrorCodes.LeaseMismatch), ex.RetryAfterMs ?? 500, now, result).ConfigureAwait(true);
        }
        catch (Exception ex)
        {
            ReaderControl?.Invalidate(sourceKey);
            return await FailPendingAsync(batchId, "ack_failed", true, 500, now, result).ConfigureAwait(true);
        }
    }

    private static bool ReceiptsMatch(List<OutboxEnvelope> entries, List<OutboxDeliveryReceipt> receipts)
    {
        if (entries.Count != receipts.Count) return false;
        for (var i = 0; i < entries.Count; i++)
        {
            if (entries[i].EventId != receipts[i].EventId || entries[i].LocalSeq != receipts[i].LocalSeq || entries[i].PayloadHash != receipts[i].PayloadHash || receipts[i].FeedSeq <= 0) return false;
        }
        return true;
    }

    private async Task<OutboxPumpSourceResult> FailPendingAsync(string batchId, string errorCode, bool retryable, int? retryAfterMs, long now, OutboxPumpSourceResult result)
    {
        var pending = _state.State.Pending.FirstOrDefault(p => p.BatchId == batchId);
        if (pending is null) { result.Status = "missing"; return result; }
        var attempts = pending.Attempts + 1;
        var dead = !retryable || attempts >= OutboxPumpLimits.MaxAttempts;
        var delay = Math.Max(50, retryAfterMs ?? Math.Min(5000, 200 * attempts));
        await CommitAsync(s =>
        {
            var p = s.Pending.FirstOrDefault(x => x.BatchId == batchId);
            if (p is null) return false;
            p.Attempts = attempts;
            p.LastErrorCode = errorCode;
            p.LastErrorRetryable = retryable;
            p.UpdatedAtMs = now;
            p.Status = dead ? "dead_letter" : "pending";
            p.NextAttemptAtMs = dead ? now + OutboxPumpLimits.DeadLetterRetryMs : now + delay;
            if (dead)
            {
                var deadCount = s.Pending.Count(x => x.Status == "dead_letter");
                while (deadCount > OutboxPumpLimits.MaxDeadLetters)
                {
                    var oldest = s.Pending.Where(x => x.Status == "dead_letter").OrderBy(x => x.UpdatedAtMs).FirstOrDefault();
                    if (oldest is null) break;
                    s.Pending.Remove(oldest);
                    deadCount--;
                }
            }
            return true;
        }).ConfigureAwait(true);
        result.Status = dead ? "dead_letter" : "retry";
        result.ErrorCode = errorCode;
        result.Retryable = retryable;
        result.RetryAfterMs = dead ? null : delay;
        return result;
    }

    public async Task<OutboxPumpBackupInfo> GetBackupInventoryAsync()
    {
        var state = _state.State;
        var info = new OutboxPumpBackupInfo
        {
            FeedIncarnation = state.LastFeedIncarnation ?? "", LeaseCount = state.Leases.Count,
            PendingCount = state.Pending.Count(p => p.Status == "pending"), DeadLetterCount = state.Pending.Count(p => p.Status == "dead_letter"),
            DeliveredTombstoneCount = state.DeliveredTombstones.Count,
            StateSha256 = OutboxCanonicalizer.Sha256Hex(JsonSerializer.Serialize(state)),
        };
        foreach (var pending in state.Pending.Where(p => p.Status == "pending").OrderBy(p => p.CreatedAtMs)) info.PendingBatches.Add(CopyPending(pending));
        await Task.CompletedTask;
        return info;
    }

    public Task<List<OutboxPumpPendingBatch>> ListPendingDeliveriesAsync()
    {
        var list = _state.State.Pending.OrderBy(p => p.CreatedAtMs).Select(CopyPending).ToList();
        return Task.FromResult(list);
    }

    public async Task<bool> RequeueDeadLetterAsync(string batchId, long? nowMs = null)
    {
        var now = nowMs ?? ClockMs;
        var found = _state.State.Pending.Any(p => p.BatchId == batchId && p.Status == "dead_letter");
        if (!found) return false;
        await CommitAsync(s =>
        {
            var p = s.Pending.FirstOrDefault(x => x.BatchId == batchId);
            if (p is null) return false;
            p.Status = "pending";
            p.Attempts = 0;
            p.NextAttemptAtMs = now;
            p.UpdatedAtMs = now;
            p.LastErrorCode = null;
            p.LastErrorRetryable = false;
            return true;
        }).ConfigureAwait(true);
        return true;
    }

    private async Task<Dictionary<(string SourceGrainKey, string StreamId), ulong>> ReadAckedGenerationsAsync(List<OutboxPumpPendingBatch> pending)
    {
        var acked = new Dictionary<(string SourceGrainKey, string StreamId), ulong>();
        var deadGroups = pending.Where(p => p.Status == "dead_letter").GroupBy(p => (p.SourceGrainKey, p.StreamId)).ToList();
        if (deadGroups.Count == 0) return acked;
        var reader = new OutboxCommittedReader(_grains, 0);
        foreach (var group in deadGroups)
        {
            try
            {
                var snapshot = await reader.ReadAsync(group.Key.SourceGrainKey).ConfigureAwait(true);
                if (snapshot is not null && string.Equals(snapshot.StreamId, group.Key.StreamId, StringComparison.Ordinal) && snapshot.LastAckedBatchGeneration > 0)
                    acked[group.Key] = snapshot.LastAckedBatchGeneration;
            }
            catch { }
        }
        return acked;
    }

    public async Task<int> GarbageCollectAsync(long? nowMs = null, int retainDeliveredMs = 300_000)
    {
        var now = nowMs ?? ClockMs;
        var removed = 0;
        var ackedGenerations = await ReadAckedGenerationsAsync(_state.State.Pending).ConfigureAwait(true);
        await CommitAsync(s =>
        {
            removed += s.Leases.RemoveAll(l => l.LeaseUntilMs <= now);
            removed += s.DeliveredTombstones.RemoveAll(t => t.DeliveredAtMs + retainDeliveredMs <= now);
            foreach (var pair in ackedGenerations)
            {
                var sourceKey = pair.Key.SourceGrainKey;
                var streamId = pair.Key.StreamId;
                removed += s.Pending.RemoveAll(p => p.Status == "dead_letter" && p.SourceGrainKey == sourceKey && p.StreamId == streamId && p.Generation <= pair.Value);
            }
            var dead = s.Pending.Where(p => p.Status == "dead_letter").OrderBy(p => p.UpdatedAtMs).ToList();
            while (dead.Count > OutboxPumpLimits.MaxDeadLetters) { s.Pending.Remove(dead[0]); dead.RemoveAt(0); removed++; }
            s.LastGcAtMs = now;
            return true;
        }).ConfigureAwait(true);
        var directory = _grains.GetGrain<IOutboxDirectory>(DirectoryKey);
        try
        {
            var entries = await directory.ScanAsync(256).ConfigureAwait(true);
            foreach (var entry in entries)
            {
                var id = entry.SourceGrainKey + "\n" + entry.StreamId;
                if (!_state.State.EmptySince.TryGetValue(id, out var emptySince)) continue;
                if (now - emptySince < OutboxPumpLimits.GhostGraceMs) continue;
                if (_state.State.Pending.Any(p => p.SourceGrainKey == entry.SourceGrainKey && p.StreamId == entry.StreamId && p.Status == "pending")) continue;
                if (entry.UpdatedAtMs > emptySince) { await CommitAsync(s => s.EmptySince.Remove(id)).ConfigureAwait(true); continue; }
                try { await directory.UnregisterBestEffortAsync(entry.SourceGrainKey, entry.StreamId).ConfigureAwait(true); removed++; } catch { }
                await CommitAsync(s => s.EmptySince.Remove(id)).ConfigureAwait(true);
            }
        }
        catch { }
        return removed;
    }

    public async Task<bool> RefreshSourceAsync(string sourceGrainKey, string streamId, long? nowMs = null)
    {
        ReaderControl?.Invalidate(sourceGrainKey);
        _ = await PumpOnceAsync(new OutboxPumpRequest { MaxSources = 1, NowMs = nowMs }).ConfigureAwait(true);
        return true;
    }
}
