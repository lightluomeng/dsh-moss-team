using Orleans;
using Orleans.Runtime;

namespace DshMossTeam.Platform;

public interface IOutboxCommittedReaderControl
{
    int TtlMs { get; }
    void Invalidate(string sourceGrainKey);
    void InvalidateIfOlderThan(string sourceGrainKey, long timestampMs);
    void InvalidateAll();
}

public sealed class OutboxCommittedReader : IOutboxCommittedReader, IOutboxCommittedReaderControl
{
    public const int MaxTtlMs = 250;
    private readonly IGrainFactory _grains;
    private readonly Func<long> _nowMs;
    private readonly object _gate = new();
    private readonly Dictionary<string, CacheEntry> _cache = new(StringComparer.Ordinal);

    private sealed class CacheEntry
    {
        public OutboxSourceCommittedSnapshot Snapshot { get; init; } = new();
        public long CachedAtMs { get; init; }
    }

    public OutboxCommittedReader(IGrainFactory grains, int ttlMs = MaxTtlMs, Func<long>? nowMs = null)
    {
        _grains = grains;
        TtlMs = Math.Clamp(ttlMs, 0, MaxTtlMs);
        _nowMs = nowMs ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }

    public int TtlMs { get; }

    public void Invalidate(string sourceGrainKey)
    {
        lock (_gate) _cache.Remove(sourceGrainKey);
    }

    public void InvalidateIfOlderThan(string sourceGrainKey, long timestampMs)
    {
        lock (_gate)
        {
            if (_cache.TryGetValue(sourceGrainKey, out var cached) && cached.CachedAtMs <= timestampMs) _cache.Remove(sourceGrainKey);
        }
    }

    public void InvalidateAll()
    {
        lock (_gate) _cache.Clear();
    }

    public async Task<OutboxSourceCommittedSnapshot?> ReadAsync(string sourceGrainKey)
    {
        if (string.IsNullOrWhiteSpace(sourceGrainKey)) return null;
        if (TtlMs > 0)
        {
            lock (_gate)
            {
                if (_cache.TryGetValue(sourceGrainKey, out var cached) && _nowMs() - cached.CachedAtMs < TtlMs) return Copy(cached.Snapshot);
            }
        }
        OutboxSourceCommittedSnapshot? snapshot;
        try { snapshot = await LoadFromSourceAsync(sourceGrainKey).ConfigureAwait(true); }
        catch (OutboxContractException) { throw; }
        catch (Exception ex) { throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot read failed", retryable: true, details: "reader_failed", retryAfterMs: 1000, inner: ex); }
        if (snapshot is null) return null;
        snapshot = Copy(snapshot);
        if (TtlMs > 0)
        {
            lock (_gate) _cache[sourceGrainKey] = new CacheEntry { Snapshot = Copy(snapshot), CachedAtMs = _nowMs() };
        }
        return snapshot;
    }

    private async Task<OutboxSourceCommittedSnapshot?> LoadFromSourceAsync(string sourceGrainKey)
    {
        var parts = sourceGrainKey.Split('/');
        if (parts.Length == 2 && (parts[0] == "team" || parts[0] == "session") && parts[1].Length > 0)
        {
            var teamSnapshot = await _grains.GetGrain<ITeamGrain>(sourceGrainKey).ReadCommittedOutboxSnapshotAsync().ConfigureAwait(true);
            return Copy(teamSnapshot);
        }
        if (parts.Length == 4 && (parts[0] == "team" || parts[0] == "session") && parts[1].Length > 0 && parts[2] == "member" && parts[3].Length > 0)
        {
            var memberSnapshot = await _grains.GetGrain<IMemberGrain>(sourceGrainKey).ReadCommittedOutboxSnapshotAsync().ConfigureAwait(true);
            return Copy(memberSnapshot);
        }
        var rooted = sourceGrainKey.StartsWith("team/", StringComparison.Ordinal) || sourceGrainKey.StartsWith("session/", StringComparison.Ordinal);
        var boardPrefix = sourceGrainKey.EndsWith("/board", StringComparison.Ordinal) && rooted;
        if (boardPrefix)
        {
            var state = await _grains.GetGrain<IBoardGrain>(sourceGrainKey).GetBoardAsync().ConfigureAwait(true);
            return new OutboxSourceCommittedSnapshot
            {
                SourceGrainKey = sourceGrainKey, StreamId = "board", Generation = state.OutboxGeneration, OutboxBytes = state.OutboxBytes,
                NextLocalSeq = state.NextLocalSeq, LastAckedBatchGeneration = state.LastAckedBatchGeneration,
                Entries = state.Outbox.Select(OutboxEngine.CopyEnvelope).ToList(), RecentAckedBatches = state.RecentAckedBatches.Select(OutboxEngine.CopyAckedBatch).ToList(),
            };
        }
        if (sourceGrainKey.EndsWith("/comments", StringComparison.Ordinal) && rooted)
        {
            var snapshot = await _grains.GetGrain<ITaskCommentGrain>(sourceGrainKey).ReadCommittedOutboxSnapshotAsync().ConfigureAwait(true);
            return Copy(snapshot);
        }
        if (sourceGrainKey.EndsWith("/discussion", StringComparison.Ordinal) && rooted)
        {
            var snapshot = await _grains.GetGrain<IDiscussionGrain>(sourceGrainKey).ReadCommittedOutboxSnapshotAsync().ConfigureAwait(true);
            return Copy(snapshot);
        }
        if (sourceGrainKey.Contains("/task/", StringComparison.Ordinal) && !sourceGrainKey.EndsWith("/comments", StringComparison.Ordinal) && rooted)
        {
            var state = await _grains.GetGrain<ITaskGrain>(sourceGrainKey).GetAsync().ConfigureAwait(true);
            return new OutboxSourceCommittedSnapshot
            {
                SourceGrainKey = sourceGrainKey, StreamId = $"task:{state.TaskId}", Generation = state.OutboxGeneration, OutboxBytes = state.OutboxBytes,
                NextLocalSeq = state.NextLocalSeq, LastAckedBatchGeneration = state.LastAckedBatchGeneration,
                Entries = state.Outbox.Select(OutboxEngine.CopyEnvelope).ToList(), RecentAckedBatches = state.RecentAckedBatches.Select(OutboxEngine.CopyAckedBatch).ToList(),
            };
        }
        if (rooted && sourceGrainKey.EndsWith("/schedule", StringComparison.Ordinal))
        {
            var snapshot = await _grains.GetGrain<IScheduleGrain>(sourceGrainKey).ReadCommittedOutboxSnapshotAsync().ConfigureAwait(true);
            return Copy(snapshot);
        }
        if (rooted && sourceGrainKey.Contains("/attachment/", StringComparison.Ordinal))
        {
            var snapshot = await _grains.GetGrain<IAttachmentGrain>(sourceGrainKey).ReadCommittedOutboxSnapshotAsync().ConfigureAwait(true);
            return Copy(snapshot);
        }
        return null;
    }

    private static OutboxSourceCommittedSnapshot Copy(OutboxSourceCommittedSnapshot s) => new()
    {
        SourceGrainKey = s.SourceGrainKey, StreamId = s.StreamId, Generation = s.Generation, OutboxBytes = s.OutboxBytes,
        NextLocalSeq = Math.Max(1, s.NextLocalSeq), LastAckedBatchGeneration = s.LastAckedBatchGeneration,
        Entries = (s.Entries ?? new List<OutboxEnvelope>()).Select(OutboxEngine.CopyEnvelope).ToList(),
        RecentAckedBatches = (s.RecentAckedBatches ?? new List<AckedOutboxBatch>()).Select(OutboxEngine.CopyAckedBatch).ToList(),
    };
}
