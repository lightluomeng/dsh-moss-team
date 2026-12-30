using System.Text.Json;
using DshMossTeam.Platform;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamEventRetentionTests
{
    private const string Source = "team/team1/retention";
    private const string Stream = "task:m-ret";
    private const string Payload = "{\"changed\":{\"field\":\"status\",\"valuePreview\":\"inprocess\"},\"taskId\":\"m-ret\"}";

    private static async Task<HostHandle> StartHostAsync(TestWorkspace ws)
    {
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        return host;
    }

    private static OutboxEnvelope Event(ulong localSeq)
    {
        var canonical = OutboxCanonicalizer.CanonicalizeObject(JsonSerializer.Deserialize<object>(Payload)!);
        return new OutboxEnvelope
        {
            SourceGrainKey = Source, StreamId = Stream, LocalSeq = localSeq, EventId = "evt-" + Guid.NewGuid().ToString("N"),
            EventType = "task.field.changed", TypeVersion = 1, OccurredAtMs = 1766500000000, ActorKind = "system", ActorSessionId = "system",
            PayloadJson = canonical, PayloadHash = OutboxCanonicalizer.PayloadHash(canonical),
        };
    }

    private static TeamEventIngestRequest Batch(string batchId, IEnumerable<OutboxEnvelope> entries, long? nowMs = null) => new()
    {
        BatchId = batchId, SourceGrainKey = Source, StreamId = Stream, Entries = entries.ToList(), NowMs = nowMs,
    };

    private static async Task<List<string>> AppendSealedSegmentsAsync(ITeamEventFeedGrain feed, int segmentCount, string prefix, ulong startSeq = 0, long? baseNow = null)
    {
        var detailed = await AppendSealedSegmentsDetailedAsync(feed, segmentCount, prefix, startSeq, baseNow);
        return detailed.BatchIds;
    }

    private static async Task<(List<string> BatchIds, List<List<OutboxEnvelope>> Batches)> AppendSealedSegmentsDetailedAsync(ITeamEventFeedGrain feed, int segmentCount, string prefix, ulong startSeq = 0, long? baseNow = null)
    {
        var batchIds = new List<string>();
        var batches = new List<List<OutboxEnvelope>>();
        ulong seq = startSeq;
        for (var segment = 1; segment <= segmentCount; segment++)
        {
            var batchId = $"{prefix}-batch-{segment}";
            var entries = new List<OutboxEnvelope>();
            for (var i = 0; i < TeamEventLimits.SegmentCapacity; i++)
            {
                seq++;
                entries.Add(Event(seq));
            }
            var result = await feed.IngestBatchAsync(Batch(batchId, entries, baseNow.HasValue ? baseNow.Value + segment * 1000L : null));
            Assert.True(result.Accepted, $"{batchId}: {result.ErrorCode}");
            Assert.Equal((long)seq, result.ThroughFeedSeq);
            await feed.SealActiveSegmentAsync();
            batchIds.Add(batchId);
            batches.Add(entries);
        }
        return (batchIds, batches);
    }

    private static async Task<List<TeamEventRecord>> ReadAllFromAsync(ITeamEventFeedGrain feed, long afterFeedSeq)
    {
        var all = new List<TeamEventRecord>();
        var cursor = afterFeedSeq;
        while (true)
        {
            var page = await feed.ReadEventsAsync(cursor, TeamEventLimits.MaxReadLimit);
            if (page.Count == 0) return all;
            all.AddRange(page);
            cursor = page[^1].FeedSeq;
        }
    }

    private static TeamEventRetentionPolicy Policy(int maxSegments = 1024, long maxBytes = TeamEventLimits.DefaultRetentionMaxTotalBytes, long maxAgeMs = TeamEventLimits.DefaultRetentionMaxAgeMs, int maxProofs = TeamEventLimits.DefaultRetentionMaxProofs, long minRetain = 0, int maxRanges = 128) => new()
    {
        MaxSegments = maxSegments, MaxTotalBytes = maxBytes, MaxAgeMs = maxAgeMs, MaxProofs = maxProofs, MinRetainFeedSeq = minRetain, MaxCompactedRanges = maxRanges,
    };

    [Fact]
    public async Task Retention_triggers_by_segments_bytes_age_dry_run_equivalence_and_full_snapshot()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        const long baseNow = 1_000_000;
        await AppendSealedSegmentsAsync(feed, 4, "thr", baseNow: baseNow);
        var before = await feed.GetStatusAsync();
        Assert.Equal(2048, before.FeedSeq);
        Assert.Equal(2048, before.EventCount);
        Assert.Equal(4, before.SegmentCount);
        Assert.Equal(2048, before.ProofCount);
        Assert.True(before.ProofSpillCount > 0);
        Assert.Equal(1, before.RetentionFloorSeq);
        Assert.Equal(0, before.CompactionCount);
        Assert.True(before.RetainedBytes > 0);
        var defaults = await feed.GetRetentionPolicyAsync();
        Assert.Equal(TeamEventLimits.DefaultRetentionMaxSegments, defaults.MaxSegments);
        Assert.Equal(TeamEventLimits.DefaultRetentionMaxTotalBytes, defaults.MaxTotalBytes);
        Assert.Equal(TeamEventLimits.DefaultRetentionMaxAgeMs, defaults.MaxAgeMs);
        Assert.Equal(TeamEventLimits.DefaultRetentionMaxProofs, defaults.MaxProofs);
        Assert.Equal(TeamEventLimits.DefaultRetentionMaxCompactedRanges, defaults.MaxCompactedRanges);

        var dryPolicy = Policy(maxSegments: 3);
        var dry = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest { Policy = dryPolicy, SafeWatermarkFeedSeq = 2048, NowMs = baseNow + 5000, DryRun = true });
        Assert.Equal(2, dry.RemovedSegments);
        Assert.Equal(1024, dry.RemovedEvents);
        Assert.Equal(1024, dry.RemovedProofs);
        Assert.Equal(1025, dry.RetentionFloorSeq);
        Assert.Equal(1024, dry.CompactedThroughFeedSeq);
        Assert.Equal(2, dry.RetainedSegments);
        Assert.Equal(1024, dry.RetainedEvents);
        Assert.Equal(1024, dry.RetainedProofs);
        Assert.Equal(2, dry.CompactedRanges);
        Assert.False(dry.CapacityExceeded);
        Assert.True(dry.DryRun);
        Assert.False(dry.Idempotent);
        var afterDry = await feed.GetStatusAsync();
        Assert.Equal(2048, afterDry.EventCount);
        Assert.Equal(4, afterDry.SegmentCount);
        Assert.Equal(1, afterDry.RetentionFloorSeq);
        Assert.Equal(0, afterDry.CompactionCount);

        var compact = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest { Policy = dryPolicy, SafeWatermarkFeedSeq = 2048, NowMs = baseNow + 5000 });
        Assert.Equal(2, compact.RemovedSegments);
        Assert.Equal(1024, compact.RemovedEvents);
        Assert.Equal(1024, compact.RemovedProofs);
        Assert.Equal(1025, compact.RetentionFloorSeq);
        Assert.Equal(1024, compact.CompactedThroughFeedSeq);
        Assert.Equal(2, compact.RetainedSegments);
        Assert.Equal(1024, compact.RetainedEvents);
        Assert.Equal(1024, compact.RetainedProofs);
        Assert.Equal(2, compact.CompactedRanges);
        Assert.Equal("compacted", compact.Reason);
        var status = await feed.GetStatusAsync();
        Assert.Equal(2048, status.FeedSeq);
        Assert.Equal(1024, status.EventCount);
        Assert.Equal(2, status.SegmentCount);
        Assert.Equal(1024, status.ProofCount);
        Assert.Equal(1024, status.ArchiveIndexCount);
        Assert.Equal(1025, status.RetentionFloorSeq);
        Assert.Equal(1024, status.CompactedThroughFeedSeq);
        Assert.Equal(1, status.CompactionCount);
        Assert.Equal(2, status.CompactedRangeCount);
        Assert.False(status.CapacityExceeded);
        Assert.True(status.RetainedBytes < before.RetainedBytes);
        Assert.Equal(compact.RetainedBytes, status.RetainedBytes);

        var backup = await feed.GetBackupInventoryAsync();
        Assert.Equal(1024, backup.EventCount);
        Assert.Equal(2, backup.Segments.Count);
        Assert.Equal(new[] { "seg-000003", "seg-000004" }, backup.Segments.Select(s => s.SegmentId).ToArray());
        Assert.Equal(1024, backup.Segments.Sum(s => s.Count));
        Assert.Equal(1025, backup.RetentionFloorSeq);
        Assert.Equal(1024, backup.CompactedThroughFeedSeq);
        Assert.Equal(status.RetainedBytes, backup.RetainedBytes);
        Assert.Equal(2, backup.CompactedRanges.Count);
        Assert.Equal("seg-000001", backup.CompactedRanges[0].SegmentId);
        Assert.Equal(1, backup.CompactedRanges[0].FirstFeedSeq);
        Assert.Equal(512, backup.CompactedRanges[0].LastFeedSeq);
        Assert.Equal(512, backup.CompactedRanges[0].EventCount);
        Assert.Matches("^[0-9a-f]{64}$", backup.CompactedRanges[0].Sha256);
        Assert.Equal("seg-000002", backup.CompactedRanges[1].SegmentId);
        Assert.Equal(513, backup.CompactedRanges[1].FirstFeedSeq);
        Assert.Equal(1024, backup.CompactedRanges[1].LastFeedSeq);
        Assert.False(string.IsNullOrEmpty(backup.StateSha256));
        Assert.All(backup.Segments, s => Assert.False(string.IsNullOrEmpty(s.Sha256)));

        var compactedCursorError = await Assert.ThrowsAsync<OutboxContractException>(() => feed.ReadEventsAsync(0, 10));
        Assert.Equal(TeamEventErrorCodes.RetentionCompacted, compactedCursorError.Code);
        Assert.False(compactedCursorError.Retryable);
        Assert.Equal("fullSnapshotRequired", compactedCursorError.Details);
        var page = await feed.ReadEventsAsync(1024, 256);
        Assert.Equal(256, page.Count);
        Assert.Equal(1025, page[0].FeedSeq);
        Assert.Equal(1280, page[^1].FeedSeq);
        var retained = await ReadAllFromAsync(feed, 1024);
        Assert.Equal(1024, retained.Count);
        Assert.Equal(Enumerable.Range(1025, 1024).Select(i => (long)i), retained.Select(e => e.FeedSeq));
        Assert.Equal(1024, retained.Select(e => e.EventId).Distinct(StringComparer.Ordinal).Count());
        Assert.Equal(page.Select(e => e.EventId), retained.Take(256).Select(e => e.EventId));
        Assert.Null(await feed.GetSegmentAsync("seg-000001"));
        Assert.Null(await feed.GetSegmentAsync("seg-000002"));
        var keptSegment = await feed.GetSegmentAsync("seg-000003");
        Assert.NotNull(keptSegment);
        Assert.Equal(512, keptSegment!.Events.Count);
        Assert.Equal(1025, keptSegment.FirstFeedSeq);
        Assert.Equal(1536, keptSegment.LastFeedSeq);

        var oldSnapshot = await feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = status.Incarnation, SinceFeedSeq = 0, WaitMs = 0, Limit = 10 });
        Assert.True(oldSnapshot.FullSnapshotRequired);
        Assert.Equal("retention_compacted", oldSnapshot.SnapshotRequiredReason);
        Assert.Empty(oldSnapshot.Events);
        Assert.Null(oldSnapshot.NextCursor);
        var boundary = await feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = status.Incarnation, SinceFeedSeq = 1024, WaitMs = 0, Limit = 10 });
        Assert.False(boundary.FullSnapshotRequired);
        Assert.Equal(1025, boundary.Events[0].FeedSeq);
        Assert.Equal("1034", boundary.NextCursor);
        var afterBoundary = await feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = status.Incarnation, SinceFeedSeq = 1025, WaitMs = 0, Limit = 10 });
        Assert.Equal(1026, afterBoundary.Events[0].FeedSeq);
        Assert.True(await feed.RebuildArchiveIndexAsync());
        Assert.True(await feed.RebuildStateFromProofsAsync());
        var afterRebuild = await feed.GetStatusAsync();
        Assert.Equal(1024, afterRebuild.EventCount);
        Assert.Equal(1024, afterRebuild.ArchiveIndexCount);
        Assert.Equal(1024, afterRebuild.ProofCount);
        Assert.Equal(1025, afterRebuild.RetentionFloorSeq);
        var shaAfterRebuild = (await feed.GetBackupInventoryAsync()).StateSha256;
        var repeat = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest { Policy = dryPolicy, SafeWatermarkFeedSeq = 2048, NowMs = baseNow + 5001 });
        Assert.Equal(0, repeat.RemovedSegments);
        Assert.True(repeat.Idempotent);
        Assert.Equal(1025, repeat.RetentionFloorSeq);
        Assert.Equal(2, repeat.CompactedRanges);
        var afterRepeat = await feed.GetStatusAsync();
        Assert.Equal(1, afterRepeat.CompactionCount);
        Assert.Equal(1024, afterRepeat.EventCount);
        Assert.Equal(shaAfterRebuild, (await feed.GetBackupInventoryAsync()).StateSha256);

        var bytesBefore = afterRepeat.RetainedBytes;
        var targetBytes = Math.Max(1024, bytesBefore - 1000);
        var byteCompact = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest
        {
            Policy = Policy(maxSegments: 1024, maxBytes: targetBytes), SafeWatermarkFeedSeq = 2048, NowMs = baseNow + 6000,
        });
        Assert.True(byteCompact.RemovedSegments >= 1);
        Assert.True(byteCompact.RetainedBytes <= targetBytes);
        Assert.Equal(1537, byteCompact.RetentionFloorSeq);
        Assert.Equal(512, byteCompact.RetainedEvents);
        Assert.Equal(512, byteCompact.RemovedProofs);
        var afterByte = await feed.GetStatusAsync();
        Assert.Equal(512, afterByte.EventCount);
        Assert.Equal(1, afterByte.SegmentCount);
        Assert.Equal(1537, afterByte.RetentionFloorSeq);

        var ageCompact = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest
        {
            Policy = Policy(maxSegments: 1024, maxBytes: TeamEventLimits.DefaultRetentionMaxTotalBytes, maxAgeMs: 500), SafeWatermarkFeedSeq = 2048, NowMs = baseNow + 5000,
        });
        Assert.Equal(1, ageCompact.RemovedSegments);
        Assert.Equal(512, ageCompact.RemovedEvents);
        Assert.Equal(512, ageCompact.RemovedProofs);
        Assert.Equal(2049, ageCompact.RetentionFloorSeq);
        Assert.Equal(0, ageCompact.RetainedEvents);
        Assert.Equal(0, ageCompact.RetainedProofs);
        Assert.Equal(0, ageCompact.RetainedSegments);
        var afterAge = await feed.GetStatusAsync();
        Assert.Equal(2048, afterAge.FeedSeq);
        Assert.Equal(0, afterAge.EventCount);
        Assert.Equal(0, afterAge.SegmentCount);
        Assert.Equal(0, afterAge.ProofCount);
        Assert.Equal(0, afterAge.ArchiveIndexCount);
        Assert.Equal(2049, afterAge.RetentionFloorSeq);
        var compactedAllError = await Assert.ThrowsAsync<OutboxContractException>(() => feed.ReadEventsAsync(0, 100));
        Assert.Equal(TeamEventErrorCodes.RetentionCompacted, compactedAllError.Code);
        Assert.Empty(await feed.ReadEventsAsync(2048, 100));
        Assert.True((await feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = status.Incarnation, SinceFeedSeq = 2047, WaitMs = 0, Limit = 10 })).FullSnapshotRequired);
        var tailWait = await feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = status.Incarnation, SinceFeedSeq = 2048, WaitMs = 0, Limit = 10 });
        Assert.False(tailWait.FullSnapshotRequired);
        Assert.Empty(tailWait.Events);
        var backupEmpty = await feed.GetBackupInventoryAsync();
        Assert.Equal(0, backupEmpty.EventCount);
        Assert.Empty(backupEmpty.Segments);
        Assert.Equal(2049, backupEmpty.RetentionFloorSeq);
        Assert.True(await feed.RebuildArchiveIndexAsync());
        Assert.Equal(0, (await feed.GetStatusAsync()).ArchiveIndexCount);
    }

    [Fact]
    public async Task Retention_protects_safe_watermark_min_cursor_protected_batch_and_active_waiter()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var seeded = await AppendSealedSegmentsDetailedAsync(feed, 4, "prot");
        var batchIds = seeded.BatchIds;
        var batches = seeded.Batches;
        var before = await feed.GetStatusAsync();
        Assert.Equal(2048, before.FeedSeq);
        Assert.Equal(4, before.SegmentCount);

        var belowSegment = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest { Policy = Policy(maxSegments: 3), SafeWatermarkFeedSeq = 500 });
        Assert.Equal(0, belowSegment.RemovedSegments);
        Assert.True(belowSegment.Idempotent);
        Assert.True(belowSegment.CapacityExceeded);
        Assert.True(belowSegment.BlockedByWatermark);
        Assert.Equal("capacity_exceeded_protected", belowSegment.Reason);
        var unchanged = await feed.GetStatusAsync();
        Assert.Equal(2048, unchanged.EventCount);
        Assert.Equal(4, unchanged.SegmentCount);
        Assert.Equal(1, unchanged.RetentionFloorSeq);

        var noWatermark = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest { Policy = Policy(maxSegments: 2) });
        Assert.Equal(0, noWatermark.RemovedSegments);
        Assert.True(noWatermark.CapacityExceeded);
        Assert.True(noWatermark.BlockedByWatermark);
        Assert.Equal("safe_watermark_required", noWatermark.Reason);
        Assert.Equal(2048, (await feed.GetStatusAsync()).EventCount);

        var protectOldBatch = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest
        {
            Policy = Policy(maxSegments: 3), SafeWatermarkFeedSeq = 2048, ProtectedBatchIds = new List<string> { batchIds[0] },
        });
        Assert.Equal(0, protectOldBatch.RemovedSegments);
        Assert.True(protectOldBatch.Idempotent);
        Assert.Equal(1, protectOldBatch.RetentionFloorSeq);
        var replayProtectedOld = await feed.IngestBatchAsync(Batch(batchIds[0], batches[0]));
        Assert.True(replayProtectedOld.Accepted, replayProtectedOld.ErrorCode);
        Assert.True(replayProtectedOld.Replayed);
        Assert.Equal(512, replayProtectedOld.Receipts.Count);
        Assert.Equal(1, replayProtectedOld.Receipts[0].FeedSeq);
        Assert.Equal(512, replayProtectedOld.Receipts[^1].FeedSeq);

        var protectThirdBatch = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest
        {
            Policy = Policy(maxSegments: 3), SafeWatermarkFeedSeq = 2048, ProtectedBatchIds = new List<string> { batchIds[2] },
        });
        Assert.Equal(2, protectThirdBatch.RemovedSegments);
        Assert.Equal(1024, protectThirdBatch.RemovedEvents);
        Assert.Equal(1024, protectThirdBatch.RemovedProofs);
        Assert.Equal(1025, protectThirdBatch.RetentionFloorSeq);
        Assert.Equal(1024, protectThirdBatch.RetainedEvents);
        Assert.Equal(1024, protectThirdBatch.CompactedThroughFeedSeq);
        var afterProtected = await feed.GetStatusAsync();
        Assert.Equal(1024, afterProtected.EventCount);
        Assert.Equal(2, afterProtected.SegmentCount);
        Assert.Equal(1025, afterProtected.RetentionFloorSeq);
        var oldRead = await Assert.ThrowsAsync<OutboxContractException>(() => feed.ReadEventsAsync(0, 10));
        Assert.Equal(TeamEventErrorCodes.RetentionCompacted, oldRead.Code);
        Assert.All(await feed.ReadEventsAsync(1024, 10), e => Assert.True(e.FeedSeq >= 1025));
        var retained = await ReadAllFromAsync(feed, 1024);
        Assert.Equal(1024, retained.Count);
        Assert.Equal(1025, retained[0].FeedSeq);
        Assert.Equal(2048, retained[^1].FeedSeq);

        var replayProtected = await feed.IngestBatchAsync(Batch(batchIds[2], batches[2]));
        Assert.True(replayProtected.Accepted, replayProtected.ErrorCode);
        Assert.True(replayProtected.Replayed);
        Assert.Equal(512, replayProtected.Receipts.Count);
        Assert.Equal(1025, replayProtected.Receipts[0].FeedSeq);
        Assert.Equal(1536, replayProtected.Receipts[^1].FeedSeq);
        var replayPruned = await feed.IngestBatchAsync(Batch(batchIds[0], batches[0]));
        Assert.False(replayPruned.Accepted);
        Assert.Equal(TeamEventErrorCodes.SourceSeqGap, replayPruned.ErrorCode);
        Assert.Contains((await feed.GetBackupInventoryAsync()).CompactedRanges, r => r.SegmentId == "seg-000001");

        var waiterIncarnation = afterProtected.Incarnation;
        var waiterTask = feed.WaitForEventsAsync(new TeamEventWaitRequest
        {
            Incarnation = waiterIncarnation, SinceFeedSeq = afterProtected.FeedSeq, WaitMs = 2000, Limit = 10, WaiterId = "retention-waiter",
        });
        await Task.Delay(50);
        var minCursorCompact = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest
        {
            Policy = Policy(maxSegments: 2), SafeWatermarkFeedSeq = 2048, MinRetainFeedSeq = 1537,
        });
        Assert.Equal(1, minCursorCompact.RemovedSegments);
        Assert.Equal(512, minCursorCompact.RemovedEvents);
        Assert.Equal(1537, minCursorCompact.RetentionFloorSeq);
        Assert.Equal(512, minCursorCompact.RetainedEvents);
        Assert.Contains("seg-000004", (await feed.GetBackupInventoryAsync()).Segments.Select(s => s.SegmentId));
        var current = await feed.GetStatusAsync();
        Assert.Equal(1537, current.RetentionFloorSeq);
        Assert.Equal(512, current.EventCount);
        Assert.Equal(2, current.CompactionCount);
        var cursorSnapshot = await feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = current.Incarnation, SinceFeedSeq = 1000, WaitMs = 0, Limit = 10 });
        Assert.True(cursorSnapshot.FullSnapshotRequired);
        Assert.Equal("retention_compacted", cursorSnapshot.SnapshotRequiredReason);
        var boundary = await feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = current.Incarnation, SinceFeedSeq = 1536, WaitMs = 0, Limit = 10 });
        Assert.False(boundary.FullSnapshotRequired);
        Assert.Equal(1537, boundary.Events[0].FeedSeq);
        var nextEvent = Event(2049);
        var appended = await feed.IngestBatchAsync(Batch("prot-batch-5", new[] { nextEvent }, 5_000_000));
        Assert.True(appended.Accepted, appended.ErrorCode);
        var waiterResult = await waiterTask;
        Assert.False(waiterResult.TimedOut);
        Assert.False(waiterResult.FullSnapshotRequired);
        var received = Assert.Single(waiterResult.Events);
        Assert.Equal(2049, received.FeedSeq);
        Assert.Equal(nextEvent.EventId, received.EventId);
        Assert.Equal("retention-waiter", waiterResult.WaiterId);
        Assert.True(current.FeedSeq < received.FeedSeq);
    }

    [Fact]
    public async Task Retention_capacity_backpressure_rejects_without_loss_and_compaction_recovers_segment_and_byte_limits()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var configured = await feed.ConfigureRetentionAsync(Policy(maxSegments: 2));
        Assert.Equal(2, configured.MaxSegments);
        await Assert.ThrowsAsync<OutboxContractException>(() => feed.ConfigureRetentionAsync(Policy(maxSegments: 1)));
        await AppendSealedSegmentsAsync(feed, 2, "cap");
        var before = await feed.GetStatusAsync();
        Assert.Equal(1024, before.FeedSeq);
        Assert.Equal(1024, before.EventCount);
        Assert.Equal(2, before.SegmentCount);
        var rejectedSegment = await feed.IngestBatchAsync(Batch("cap-batch-3", new[] { Event(1025) }));
        Assert.False(rejectedSegment.Accepted);
        Assert.Equal(TeamEventErrorCodes.RetentionCapacityExceeded, rejectedSegment.ErrorCode);
        Assert.True(rejectedSegment.Retryable);
        Assert.Equal(15000, rejectedSegment.RetryAfterMs);
        Assert.Empty(rejectedSegment.Receipts);
        var afterReject = await feed.GetStatusAsync();
        Assert.Equal(1024, afterReject.FeedSeq);
        Assert.Equal(1024, afterReject.EventCount);
        Assert.Equal(2, afterReject.SegmentCount);
        Assert.Equal(1024, afterReject.ProofCount);
        Assert.True(afterReject.CapacityExceeded);

        var unreadProtected = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest { SafeWatermarkFeedSeq = 0 });
        Assert.Equal(0, unreadProtected.RemovedSegments);
        Assert.True(unreadProtected.Idempotent);
        Assert.True(unreadProtected.CapacityExceeded);
        Assert.True(unreadProtected.BlockedByWatermark);
        Assert.Equal(1024, (await feed.GetStatusAsync()).EventCount);

        var recovered = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest { SafeWatermarkFeedSeq = 1024 });
        Assert.Equal(1, recovered.RemovedSegments);
        Assert.Equal(512, recovered.RemovedEvents);
        Assert.Equal(512, recovered.RemovedProofs);
        Assert.Equal(513, recovered.RetentionFloorSeq);
        Assert.False(recovered.CapacityExceeded);
        var afterGc = await feed.GetStatusAsync();
        Assert.Equal(512, afterGc.EventCount);
        Assert.Equal(1, afterGc.SegmentCount);
        Assert.Equal(513, afterGc.RetentionFloorSeq);
        var retried = await feed.IngestBatchAsync(Batch("cap-batch-3-retry", new[] { Event(1025) }));
        Assert.True(retried.Accepted, retried.ErrorCode);
        Assert.Equal(1025, retried.ThroughFeedSeq);
        var afterRetry = await feed.GetStatusAsync();
        Assert.Equal(1025, afterRetry.FeedSeq);
        Assert.Equal(513, afterRetry.EventCount);
        Assert.Equal(2, afterRetry.SegmentCount);
        var retained = await ReadAllFromAsync(feed, 512);
        Assert.Equal(Enumerable.Range(513, 513).Select(i => (long)i), retained.Select(e => e.FeedSeq));
        Assert.Equal(1025, retained[^1].FeedSeq);

        var bytesAtLimit = afterRetry.RetainedBytes;
        var configuredBytes = await feed.ConfigureRetentionAsync(Policy(maxSegments: 2, maxBytes: bytesAtLimit));
        Assert.Equal(bytesAtLimit, configuredBytes.MaxTotalBytes);
        var rejectedBytes = await feed.IngestBatchAsync(Batch("cap-batch-4", new[] { Event(1026) }));
        Assert.False(rejectedBytes.Accepted);
        Assert.Equal(TeamEventErrorCodes.RetentionCapacityExceeded, rejectedBytes.ErrorCode);
        Assert.True(rejectedBytes.Retryable);
        Assert.Equal(15000, rejectedBytes.RetryAfterMs);
        Assert.Empty(rejectedBytes.Receipts);
        var afterByteReject = await feed.GetStatusAsync();
        Assert.Equal(1025, afterByteReject.FeedSeq);
        Assert.Equal(513, afterByteReject.EventCount);
        Assert.True(afterByteReject.CapacityExceeded);
        var byteGc = await feed.EnforceRetentionAsync(new TeamEventRetentionRequest { SafeWatermarkFeedSeq = 1025 });
        Assert.Equal(1, byteGc.RemovedSegments);
        Assert.Equal(512, byteGc.RemovedEvents);
        Assert.Equal(1025, byteGc.RetentionFloorSeq);
        Assert.False(byteGc.CapacityExceeded);
        var afterByteGc = await feed.GetStatusAsync();
        Assert.Equal(1, afterByteGc.EventCount);
        Assert.Equal(1, afterByteGc.SegmentCount);
        Assert.Equal(1025, afterByteGc.FeedSeq);
        var byteRetry = await feed.IngestBatchAsync(Batch("cap-batch-4-retry", new[] { Event(1026) }));
        Assert.True(byteRetry.Accepted, byteRetry.ErrorCode);
        var final = await feed.GetStatusAsync();
        Assert.Equal(1026, final.FeedSeq);
        Assert.Equal(2, final.EventCount);
        Assert.Equal(1, final.SegmentCount);
        Assert.Equal(1025, final.RetentionFloorSeq);
        var finalEvents = await ReadAllFromAsync(feed, 1024);
        Assert.Equal(new long[] { 1025, 1026 }, finalEvents.Select(e => e.FeedSeq).ToArray());
        var backup = await feed.GetBackupInventoryAsync();
        Assert.Equal(final.EventCount, backup.EventCount);
        Assert.Equal(final.SegmentCount, backup.Segments.Count);
        Assert.Equal(final.RetentionFloorSeq, backup.RetentionFloorSeq);
    }

    [Fact]
    public async Task Retention_failure_zero_half_delete_idempotent_rebuild_backup_and_restart_preserve_state()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var first = await HostHandle.StartAsync(ws, teams);
        TeamEventFeedBackupInfo backupAfter;
        TeamEventFeedStatus statusAfter;
        TeamEventRetentionRequest request;
        try
        {
            await first.WaitReadyAsync();
            var feed = first.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
            await AppendSealedSegmentsAsync(feed, 4, "restart");
            request = new TeamEventRetentionRequest { Policy = Policy(maxSegments: 3), SafeWatermarkFeedSeq = 2048, NowMs = 10_000_000 };
            var before = await feed.GetStatusAsync();
            var beforeBackup = await feed.GetBackupInventoryAsync();
            var oldHook = TeamEventFeedTestHooks.BeforeStage;
            try
            {
                TeamEventFeedTestHooks.BeforeStage = stage => stage == "retention" ? new InvalidOperationException("inject-retention") : null;
                var failed = await Assert.ThrowsAsync<OutboxContractException>(() => feed.EnforceRetentionAsync(request));
                Assert.Equal(TeamEventErrorCodes.RetentionFailed, failed.Code);
                Assert.True(failed.Retryable);
            }
            finally
            {
                TeamEventFeedTestHooks.BeforeStage = oldHook;
            }
            var afterFailure = await feed.GetStatusAsync();
            Assert.Equal(before.EventCount, afterFailure.EventCount);
            Assert.Equal(before.SegmentCount, afterFailure.SegmentCount);
            Assert.Equal(before.ProofCount, afterFailure.ProofCount);
            Assert.Equal(before.RetentionFloorSeq, afterFailure.RetentionFloorSeq);
            Assert.Equal(before.CompactionCount, afterFailure.CompactionCount);
            Assert.Equal(beforeBackup.StateSha256, (await feed.GetBackupInventoryAsync()).StateSha256);

            var compact = await feed.EnforceRetentionAsync(request);
            Assert.Equal(2, compact.RemovedSegments);
            Assert.Equal(1024, compact.RemovedEvents);
            Assert.Equal(1024, compact.RemovedProofs);
            Assert.Equal(1025, compact.RetentionFloorSeq);
            statusAfter = await feed.GetStatusAsync();
            backupAfter = await feed.GetBackupInventoryAsync();
            Assert.Equal(1024, statusAfter.EventCount);
            Assert.Equal(2, statusAfter.SegmentCount);
            Assert.Equal(1024, statusAfter.ProofCount);
            Assert.Equal(1024, statusAfter.ArchiveIndexCount);
            Assert.Equal(1025, statusAfter.RetentionFloorSeq);
            Assert.Equal(1024, statusAfter.CompactedThroughFeedSeq);
            Assert.Equal(1, statusAfter.CompactionCount);
            Assert.Equal(2, statusAfter.CompactedRangeCount);
            Assert.Equal(statusAfter.EventCount, backupAfter.EventCount);
            Assert.Equal(statusAfter.SegmentCount, backupAfter.Segments.Count);
            Assert.Equal(statusAfter.EventCount, backupAfter.Segments.Sum(s => s.Count));
            Assert.Equal(statusAfter.RetentionFloorSeq, backupAfter.RetentionFloorSeq);
            Assert.Equal(statusAfter.CompactedThroughFeedSeq, backupAfter.CompactedThroughFeedSeq);
            Assert.Equal(statusAfter.RetainedBytes, backupAfter.RetainedBytes);
            Assert.Equal(2, backupAfter.CompactedRanges.Count);
            Assert.Equal(1024, backupAfter.CompactedRanges.Sum(r => r.EventCount));
            Assert.NotEqual(beforeBackup.StateSha256, backupAfter.StateSha256);
            Assert.True(await feed.RebuildArchiveIndexAsync());
            Assert.True(await feed.RebuildStateFromProofsAsync());
            var afterRebuild = await feed.GetStatusAsync();
            Assert.Equal(1024, afterRebuild.ArchiveIndexCount);
            Assert.Equal(1024, afterRebuild.EventCount);
            Assert.Equal(1025, afterRebuild.RetentionFloorSeq);
            backupAfter = await feed.GetBackupInventoryAsync();
            var repeat = await feed.EnforceRetentionAsync(request);
            Assert.Equal(0, repeat.RemovedSegments);
            Assert.True(repeat.Idempotent);
            Assert.Equal(1024, repeat.RetainedEvents);
            Assert.Equal(1025, repeat.RetentionFloorSeq);
            Assert.Equal(backupAfter.StateSha256, (await feed.GetBackupInventoryAsync()).StateSha256);
            Assert.Equal(1, (await feed.GetStatusAsync()).CompactionCount);
            var retainedBeforeRestart = (await ReadAllFromAsync(feed, 1024)).Select(e => e.EventId).ToList();
            Assert.Equal(1024, retainedBeforeRestart.Count);
        }
        finally
        {
            await first.StopAsync();
        }

        await using var second = await HostHandle.StartAsync(ws, teams);
        await second.WaitReadyAsync();
        var feed2 = second.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var status2 = await feed2.GetStatusAsync();
        var backup2 = await feed2.GetBackupInventoryAsync();
        Assert.Equal(statusAfter.EventCount, status2.EventCount);
        Assert.Equal(statusAfter.SegmentCount, status2.SegmentCount);
        Assert.Equal(statusAfter.ProofCount, status2.ProofCount);
        Assert.Equal(statusAfter.ArchiveIndexCount, status2.ArchiveIndexCount);
        Assert.Equal(statusAfter.RetentionFloorSeq, status2.RetentionFloorSeq);
        Assert.Equal(statusAfter.CompactedThroughFeedSeq, status2.CompactedThroughFeedSeq);
        Assert.Equal(statusAfter.CompactionCount, status2.CompactionCount);
        Assert.Equal(statusAfter.RetainedBytes, status2.RetainedBytes);
        Assert.Equal(backupAfter.StateSha256, backup2.StateSha256);
        Assert.Equal(2, backup2.Segments.Count);
        Assert.Equal(1024, (await ReadAllFromAsync(feed2, 1024)).Count);
        var staleWait = await feed2.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = status2.Incarnation, SinceFeedSeq = 0, WaitMs = 0, Limit = 10 });
        Assert.True(staleWait.FullSnapshotRequired);
        Assert.Equal("retention_compacted", staleWait.SnapshotRequiredReason);
        var repeatAfterRestart = await feed2.EnforceRetentionAsync(request);
        Assert.Equal(0, repeatAfterRestart.RemovedSegments);
        Assert.True(repeatAfterRestart.Idempotent);
        Assert.Equal(1025, repeatAfterRestart.RetentionFloorSeq);
        Assert.Equal(1024, repeatAfterRestart.RetainedEvents);
        var appended = await feed2.IngestBatchAsync(Batch("restart-batch-5", new[] { Event(2049) }));
        Assert.True(appended.Accepted, appended.ErrorCode);
        var final = await feed2.GetStatusAsync();
        Assert.Equal(2049, final.FeedSeq);
        Assert.Equal(1025, final.EventCount);
        Assert.Equal(1025, final.RetentionFloorSeq);
        var all = await ReadAllFromAsync(feed2, 1024);
        Assert.Equal(1025, all.Count);
        Assert.Equal(2049, all[^1].FeedSeq);
    }

    [Fact]
    public async Task Retention_concurrent_append_and_repeated_gc_preserve_contiguous_window_and_highwater()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        await AppendSealedSegmentsAsync(feed, 3, "conc");
        var newEntries = Enumerable.Range(1537, 512).Select(i => Event((ulong)i)).ToList();
        var appendTask = feed.IngestBatchAsync(Batch("conc-batch-4", newEntries, 7_000_000));
        var gcRequest = new TeamEventRetentionRequest { Policy = Policy(maxSegments: 2), SafeWatermarkFeedSeq = 1536, NowMs = 7_000_000 };
        var gcTasks = Enumerable.Range(0, 4).Select(_ => feed.EnforceRetentionAsync(gcRequest)).ToArray();
        var appended = await appendTask;
        var gcResults = await Task.WhenAll(gcTasks);
        Assert.True(appended.Accepted, appended.ErrorCode);
        Assert.Equal(2048, appended.ThroughFeedSeq);
        Assert.True(gcResults.Sum(r => r.RemovedSegments) >= 2);
        Assert.All(gcResults, r => Assert.True(r.RemovedEvents % TeamEventLimits.SegmentCapacity == 0));
        var afterConcurrent = await feed.GetStatusAsync();
        Assert.Equal(2048, afterConcurrent.FeedSeq);
        Assert.True(afterConcurrent.RetentionFloorSeq >= 1025);
        var retained = await ReadAllFromAsync(feed, afterConcurrent.RetentionFloorSeq - 1);
        Assert.Equal(2048 - afterConcurrent.RetentionFloorSeq + 1, retained.Count);
        Assert.Equal(2048 - afterConcurrent.RetentionFloorSeq + 1, afterConcurrent.EventCount);
        Assert.Equal(Enumerable.Range((int)afterConcurrent.RetentionFloorSeq, retained.Count).Select(i => (long)i), retained.Select(e => e.FeedSeq));
        Assert.Equal(retained.Count, retained.Select(e => e.EventId).Distinct(StringComparer.Ordinal).Count());
        Assert.Equal(2048, retained[^1].FeedSeq);
        Assert.Equal(retained.Count, afterConcurrent.ProofCount);
        Assert.Equal(retained.Count, afterConcurrent.ArchiveIndexCount);
        var backup = await feed.GetBackupInventoryAsync();
        Assert.Equal(retained.Count, backup.EventCount);
        Assert.Equal(retained.Count, backup.Segments.Sum(s => s.Count));
        Assert.Equal(afterConcurrent.RetainedBytes, backup.RetainedBytes);

        var finalRequest = new TeamEventRetentionRequest { Policy = Policy(maxSegments: 2), SafeWatermarkFeedSeq = 2048, NowMs = 7_000_000 };
        var last = await feed.EnforceRetentionAsync(finalRequest);
        for (var i = 0; i < 4 && !last.Idempotent; i++) last = await feed.EnforceRetentionAsync(finalRequest);
        Assert.True(last.Idempotent);
        Assert.True(last.RetentionFloorSeq >= 1537);
        Assert.False(last.CapacityExceeded);
        var final = await feed.GetStatusAsync();
        Assert.Equal(2048, final.FeedSeq);
        Assert.Equal(last.RetentionFloorSeq, final.RetentionFloorSeq);
        Assert.Equal(2048 - final.RetentionFloorSeq + 1, final.EventCount);
        Assert.True(final.EventCount <= 512);
        var finalEvents = await ReadAllFromAsync(feed, final.RetentionFloorSeq - 1);
        Assert.Equal(final.EventCount, finalEvents.Count);
        Assert.Equal(2048, finalEvents[^1].FeedSeq);
        Assert.Equal(Enumerable.Range((int)final.RetentionFloorSeq, finalEvents.Count).Select(i => (long)i), finalEvents.Select(e => e.FeedSeq));
        Assert.Equal(finalEvents.Count, finalEvents.Select(e => e.EventId).Distinct(StringComparer.Ordinal).Count());
        Assert.Equal(final.EventCount, final.ProofCount);
        Assert.Equal(final.EventCount, final.ArchiveIndexCount);
        var stable = await feed.EnforceRetentionAsync(finalRequest);
        Assert.True(stable.Idempotent);
        Assert.Equal(0, stable.RemovedSegments);
        Assert.Equal(final.RetentionFloorSeq, stable.RetentionFloorSeq);
        Assert.Equal(final.EventCount, stable.RetainedEvents);
    }

    [Fact]
    public async Task Capacity_reject_retry_replay_of_known_batch_is_accepted_without_state_growth()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        await feed.ConfigureRetentionAsync(Policy(maxSegments: 2));
        var detailed = await AppendSealedSegmentsDetailedAsync(feed, 2, "capreplay");
        var before = await feed.GetStatusAsync();
        Assert.True(before.CapacityExceeded);

        var replay = await feed.IngestBatchAsync(Batch("capreplay-replay-new-id", new[] { detailed.Batches[0][0] }, 9_000_000));
        Assert.True(replay.Accepted, replay.ErrorCode);
        Assert.Single(replay.Receipts);
        Assert.True(replay.Receipts[0].AlreadyExisted);
        Assert.Equal(1, replay.Receipts[0].FeedSeq);
        var afterReplay = await feed.GetStatusAsync();
        Assert.Equal(before.FeedSeq, afterReplay.FeedSeq);
        Assert.Equal(before.EventCount, afterReplay.EventCount);
        Assert.Equal(before.RetainedBytes, afterReplay.RetainedBytes);
        Assert.True(afterReplay.CapacityExceeded);

        var overflow = await feed.IngestBatchAsync(Batch("capreplay-new", new[] { Event(1025) }, 9_000_000));
        Assert.False(overflow.Accepted);
        Assert.Equal(TeamEventErrorCodes.RetentionCapacityExceeded, overflow.ErrorCode);
        Assert.True(overflow.Retryable);
        var afterReject = await feed.GetStatusAsync();
        Assert.Equal(before.FeedSeq, afterReject.FeedSeq);
        Assert.Equal(before.EventCount, afterReject.EventCount);
        Assert.Equal(before.ProofCount, afterReject.ProofCount);
        Assert.Equal(before.RetainedBytes, afterReject.RetainedBytes);
        Assert.Equal(before.CompactionCount, afterReject.CompactionCount);
        Assert.Single(await ReadAllFromAsync(feed, 0), e => e.FeedSeq == 1);
    }
}
