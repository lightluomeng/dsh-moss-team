using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class RetentionCoordinatorTests
{
    private const string Source = "team/team1/retention-pin-probe";
    private const string Stream = "task:m-pin";
    private const string Payload = "{\"changed\":{\"field\":\"status\",\"valuePreview\":\"inprocess\"},\"taskId\":\"m-pin\"}";

    private static async Task<HostHandle> StartHostAsync(TestWorkspace ws, params string[] teamIds)
    {
        var ids = teamIds.Length == 0 ? new[] { "team1" } : teamIds;
        var registrations = ids.Select(id => new TeamRegistration { TeamId = id, WorkspaceRoot = ws.Workspace("ws-" + id) }).ToArray();
        var host = await HostHandle.StartAsync(ws, registrations);
        await host.WaitReadyAsync();
        return host;
    }

    private static OutboxEnvelope Event(ulong localSeq, string? source = null, string? stream = null, string payload = Payload)
    {
        var canonical = OutboxCanonicalizer.CanonicalizeObject(JsonSerializer.Deserialize<object>(payload)!);
        return new OutboxEnvelope
        {
            SourceGrainKey = source ?? Source, StreamId = stream ?? Stream, LocalSeq = localSeq, EventId = "evt-" + Guid.NewGuid().ToString("N"),
            EventType = "task.field.changed", TypeVersion = 1, OccurredAtMs = 1766500000000, ActorKind = "system", ActorSessionId = "system",
            PayloadJson = canonical, PayloadHash = OutboxCanonicalizer.PayloadHash(canonical),
        };
    }

    private static async Task<long> IngestSegmentsAsync(ITeamEventFeedGrain feed, string teamId, int segments, string prefix, ulong startSeq = 0)
    {
        ulong seq = startSeq;
        var source = teamId == "team1" ? Source : $"team/{teamId}/retention-pin-probe";
        var stream = teamId == "team1" ? Stream : $"task:m-pin-{teamId}";
        for (var segment = 1; segment <= segments; segment++)
        {
            var entries = new List<OutboxEnvelope>();
            for (var i = 0; i < TeamEventLimits.SegmentCapacity; i++)
            {
                seq++;
                entries.Add(Event(seq, source, stream));
            }
            var result = await feed.IngestBatchAsync(new TeamEventIngestRequest
            {
                BatchId = $"{prefix}-batch-{segment}", SourceGrainKey = source, StreamId = stream, Entries = entries,
            });
            Assert.True(result.Accepted, result.ErrorCode);
            Assert.Equal((long)seq, result.ThroughFeedSeq);
            await feed.SealActiveSegmentAsync();
        }
        return (long)seq;
    }

    private static TeamEventRetentionPolicy ForceRemovePolicy() => new()
    {
        MaxSegments = 1024, MaxTotalBytes = 1024, MaxAgeMs = TeamEventLimits.DefaultRetentionMaxAgeMs,
        MaxProofs = TeamEventLimits.DefaultRetentionMaxProofs, MinRetainFeedSeq = 0, MaxCompactedRanges = 128,
    };

    private static async Task<RetentionReaderPinWatermark> WaitWatermarkAsync(IRetentionReaderPinGrain pins, long now) => await pins.GetWatermarkAsync(now);

    [Fact]
    public async Task Reader_pin_registry_lifecycle_ttl_incarnation_isolation_caps_and_unregister()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws, "team1", "team2");
        var feed1 = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var feed2 = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team2/events-feed");
        await IngestSegmentsAsync(feed1, "team1", 2, "pin");
        await IngestSegmentsAsync(feed2, "team2", 1, "pin2");
        var status1 = await feed1.GetStatusAsync();
        var status2 = await feed2.GetStatusAsync();
        const long now = 100_000;
        var pins1 = host.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team1"));
        var pins2 = host.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team2"));
        Assert.Equal("unknown", (await pins1.GetWatermarkAsync(now)).Status);
        Assert.Equal("no_reader_watermark_for_incarnation", (await pins1.GetWatermarkAsync(now)).Diagnostic);

        var a = await pins1.RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-a", Kind = "list", Incarnation = status1.Incarnation, CursorSinceFeedSeq = 900, TtlMs = 5000, OwnerSession = "sess-owner", NowMs = now,
        });
        Assert.Equal(100_000, a.UpdatedAtMs);
        Assert.Equal(105_000, a.ExpiresAtMs);
        Assert.Equal(900, a.CursorSinceFeedSeq);
        var b = await pins1.RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-b", Kind = "snapshot", Incarnation = status1.Incarnation, CursorSinceFeedSeq = 512, TtlMs = 5000, OwnerSession = "sess-owner", NowMs = now,
        });
        var wm = await pins1.GetWatermarkAsync(now);
        Assert.Equal("ok", wm.Status);
        Assert.Equal(status1.Incarnation, wm.Incarnation);
        Assert.Equal(2, wm.ActivePinCount);
        Assert.Equal(512, wm.MinActiveCursorSinceFeedSeq);
        Assert.Equal(512, wm.SafeWatermarkCandidateFeedSeq);
        Assert.True(wm.HasKnownReaderForIncarnation);
        Assert.Equal(new[] { "reader-a", "reader-b" }, wm.Pins.Select(p => p.ReaderId).ToArray());

        var heartbeated = await pins1.HeartbeatAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-a", Kind = "list", Incarnation = status1.Incarnation, CursorSinceFeedSeq = 700, TtlMs = 6000, OwnerSession = "sess-owner", NowMs = 101_000,
        });
        Assert.Equal(700, heartbeated.CursorSinceFeedSeq);
        Assert.Equal(107_000, heartbeated.ExpiresAtMs);
        var updated = await pins1.UpdateAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-a", Kind = "longpoll", Incarnation = status1.Incarnation, CursorSinceFeedSeq = 800, TtlMs = 6000, OwnerSession = "sess-owner", NowMs = 101_000,
        });
        Assert.Equal("longpoll", updated.Kind);
        Assert.Equal(800, updated.CursorSinceFeedSeq);
        var concurrent = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => pins1.RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-a", Kind = "longpoll", Incarnation = status1.Incarnation, CursorSinceFeedSeq = 800, TtlMs = 6000, OwnerSession = "sess-owner", NowMs = 101_000,
        })));
        Assert.All(concurrent, p => Assert.Equal("reader-a", p.ReaderId));
        var afterConcurrent = await pins1.GetWatermarkAsync(101_000);
        Assert.Equal(2, afterConcurrent.ActivePinCount);
        Assert.Equal(512, afterConcurrent.MinActiveCursorSinceFeedSeq);

        await Assert.ThrowsAsync<OutboxContractException>(() => pins1.RegisterAsync(new RetentionReaderPinRequest { ReaderId = "../bad", Incarnation = status1.Incarnation, TtlMs = 5000, NowMs = now }));
        await Assert.ThrowsAsync<OutboxContractException>(() => pins1.RegisterAsync(new RetentionReaderPinRequest { ReaderId = "bad-kind", Kind = "raw", Incarnation = status1.Incarnation, TtlMs = 5000, NowMs = now }));
        await Assert.ThrowsAsync<OutboxContractException>(() => pins1.RegisterAsync(new RetentionReaderPinRequest { ReaderId = "neg", Incarnation = status1.Incarnation, CursorSinceFeedSeq = -1, TtlMs = 5000, NowMs = now }));
        await Assert.ThrowsAsync<OutboxContractException>(() => pins1.RegisterAsync(new RetentionReaderPinRequest { ReaderId = "over", Incarnation = status1.Incarnation, CursorSinceFeedSeq = status1.FeedSeq + 1, TtlMs = 5000, NowMs = now }));
        await Assert.ThrowsAsync<OutboxContractException>(() => pins1.RegisterAsync(new RetentionReaderPinRequest { ReaderId = "old-inc", Incarnation = "other-inc", TtlMs = 5000, NowMs = now }));
        await Assert.ThrowsAsync<OutboxContractException>(() => pins1.RegisterAsync(new RetentionReaderPinRequest { ReaderId = "bad-ttl", Incarnation = status1.Incarnation, TtlMs = 10, NowMs = now }));
        await Assert.ThrowsAsync<OutboxContractException>(() => pins1.RegisterAsync(new RetentionReaderPinRequest { ReaderId = "bad-owner", Incarnation = status1.Incarnation, TtlMs = 5000, OwnerSession = "bad owner", NowMs = now }));
        await Assert.ThrowsAsync<OutboxContractException>(() => pins1.RegisterAsync(new RetentionReaderPinRequest { ReaderId = "reader-a", Kind = "list", Incarnation = status1.Incarnation, TtlMs = 5000, OwnerSession = "sess-other", NowMs = now }));
        await Assert.ThrowsAsync<OutboxContractException>(() => pins1.HeartbeatAsync(new RetentionReaderPinRequest { ReaderId = "missing", Incarnation = status1.Incarnation, TtlMs = 5000, NowMs = now }));
        await Assert.ThrowsAsync<OutboxContractException>(() => pins1.UpdateAsync(new RetentionReaderPinRequest { ReaderId = "missing", Incarnation = status1.Incarnation, TtlMs = 5000, NowMs = now }));

        var team2Pin = await pins2.RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-t2", Kind = "tree", Incarnation = status2.Incarnation, CursorSinceFeedSeq = 300, TtlMs = 20_000, NowMs = now,
        });
        Assert.Equal(300, team2Pin.CursorSinceFeedSeq);
        var wm2 = await pins2.GetWatermarkAsync(now);
        Assert.Equal("ok", wm2.Status);
        Assert.Equal(300, wm2.MinActiveCursorSinceFeedSeq);
        var wm1Cross = await pins1.GetWatermarkAsync(now);
        Assert.Equal(512, wm1Cross.MinActiveCursorSinceFeedSeq);
        Assert.Equal(2, wm1Cross.ActivePinCount);

        var wrongOwner = await Assert.ThrowsAsync<OutboxContractException>(() => pins1.UnregisterAsync("reader-b", status1.Incarnation, "sess-other"));
        Assert.Equal("forbidden", wrongOwner.Code);
        var wrongInc = await pins1.UnregisterAsync("reader-b", "other-inc", "sess-owner");
        Assert.False(wrongInc.Removed);
        Assert.False(wrongInc.AlreadyAbsent);
        var removedB = await pins1.UnregisterAsync("reader-b", status1.Incarnation, "sess-owner");
        Assert.True(removedB.Removed);
        Assert.Equal(1, removedB.ActivePinCount);
        var removedBAgain = await pins1.UnregisterAsync("reader-b", status1.Incarnation, "sess-owner");
        Assert.False(removedBAgain.Removed);
        Assert.True(removedBAgain.AlreadyAbsent);
        var wmAfterB = await pins1.GetWatermarkAsync(now);
        Assert.Equal(1, wmAfterB.ActivePinCount);
        Assert.Equal(800, wmAfterB.MinActiveCursorSinceFeedSeq);
        Assert.Equal(300, (await pins2.GetWatermarkAsync(now)).MinActiveCursorSinceFeedSeq);

        var at105000 = await pins1.GetWatermarkAsync(105_000);
        Assert.Equal(1, at105000.ActivePinCount);
        Assert.Equal(0, at105000.ExpiredRemoved);
        var at107000 = await pins1.GetWatermarkAsync(107_000);
        Assert.Equal("ok", at107000.Status);
        Assert.Equal(0, at107000.ActivePinCount);
        Assert.True(at107000.HasKnownReaderForIncarnation);
        Assert.Equal(status1.FeedSeq, at107000.SafeWatermarkCandidateFeedSeq);
        Assert.Equal("zero_active_pins_known_reader", at107000.Diagnostic);
        Assert.Empty((await pins1.GetWatermarkAsync(107_001)).Pins);
        Assert.DoesNotContain(at107000.Pins, p => p.ReaderId == "reader-t2");

        await pins2.UnregisterAsync("reader-t2", status2.Incarnation, null);
        for (var i = 0; i < RetentionReaderPinRules.MaxPinsPerTeam; i++)
        {
            await pins2.RegisterAsync(new RetentionReaderPinRequest
            {
                ReaderId = $"cap-{i}", Kind = "cursor", Incarnation = status2.Incarnation, CursorSinceFeedSeq = 10, TtlMs = 30_000, NowMs = now,
            });
        }
        var overflow = await Assert.ThrowsAsync<OutboxContractException>(() => pins2.RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "cap-overflow", Kind = "cursor", Incarnation = status2.Incarnation, CursorSinceFeedSeq = 10, TtlMs = 30_000, NowMs = now,
        }));
        Assert.Equal("pin_capacity_exceeded", overflow.Code);
        Assert.Equal(RetentionReaderPinRules.MaxPinsPerTeam, (await pins2.GetWatermarkAsync(now)).ActivePinCount);
    }

    [Fact]
    public async Task Coordinator_skips_without_watermark_and_blocks_on_pin_then_advances_after_heartbeat_and_ttl()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws, "team1");
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        await IngestSegmentsAsync(feed, "team1", 4, "coord");
        var initial = await feed.GetStatusAsync();
        var initialSha = (await feed.GetBackupInventoryAsync()).StateSha256;
        Assert.Equal(2048, initial.FeedSeq);
        Assert.Equal(4, initial.SegmentCount);
        long now = 100_000;
        var coordinator = new RetentionGcCoordinator(host.Grains, new RetentionGcOptions
        {
            Teams = new List<string> { "team1" }, MaxTeamsPerCycle = 4, BackoffMs = 5000, MaxBackoffMs = 30000, Policy = ForceRemovePolicy(),
        }, () => now);
        var noPin = await coordinator.RunForTeamAsync("team1");
        Assert.True(noPin.Skipped);
        Assert.False(noPin.Executed);
        Assert.Equal("watermark_unknown", noPin.Reason);
        Assert.Equal("no_reader_watermark_for_incarnation", noPin.Diagnostic);
        Assert.Equal(initialSha, (await feed.GetBackupInventoryAsync()).StateSha256);
        Assert.Equal(4, (await feed.GetStatusAsync()).SegmentCount);

        var pins = host.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team1"));
        await pins.RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-1", Kind = "snapshot", Incarnation = initial.Incarnation, CursorSinceFeedSeq = 1024, TtlMs = 5000, OwnerSession = "sess-reader", NowMs = now,
        });
        var blocked = await coordinator.RunForTeamAsync("team1");
        Assert.True(blocked.Executed, blocked.Diagnostic);
        Assert.Equal(1024, blocked.SafeWatermarkFeedSeq);
        Assert.Equal(1025, blocked.MinRetainFeedSeq);
        Assert.Equal(1, blocked.ActiveReaderPinCount);
        Assert.Equal(1024, blocked.MinActiveReaderCursor);
        Assert.Equal(2, blocked.RemovedSegments);
        Assert.Equal(1024, blocked.RemovedEvents);
        Assert.Equal(1025, blocked.RetentionFloorSeq);
        var afterPin = await feed.GetStatusAsync();
        Assert.Equal(1025, afterPin.RetentionFloorSeq);
        Assert.Equal(1024, afterPin.EventCount);
        var kept = await feed.ReadEventsAsync(1024, 256);
        Assert.Equal(1025, kept[0].FeedSeq);

        now += 1000;
        await pins.HeartbeatAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-1", Kind = "snapshot", Incarnation = initial.Incarnation, CursorSinceFeedSeq = 1537, TtlMs = 5000, OwnerSession = "sess-reader", NowMs = now,
        });
        var advanced = await coordinator.RunForTeamAsync("team1");
        Assert.True(advanced.Executed, advanced.Diagnostic);
        Assert.Equal(1537, advanced.SafeWatermarkFeedSeq);
        Assert.Equal(1538, advanced.MinRetainFeedSeq);
        Assert.Equal(1, advanced.RemovedSegments);
        Assert.Equal(512, advanced.RemovedEvents);
        Assert.Equal(1537, advanced.RetentionFloorSeq);
        var afterHeartbeat = await feed.GetStatusAsync();
        Assert.Equal(1537, afterHeartbeat.RetentionFloorSeq);
        Assert.Equal(512, afterHeartbeat.EventCount);

        now = 107_001;
        var afterTtl = await coordinator.RunForTeamAsync("team1");
        Assert.True(afterTtl.Executed, afterTtl.Diagnostic);
        Assert.Equal(2048, afterTtl.SafeWatermarkFeedSeq);
        Assert.Equal(0, afterTtl.MinRetainFeedSeq);
        Assert.Equal(0, afterTtl.ActiveReaderPinCount);
        Assert.Equal(1, afterTtl.RemovedSegments);
        Assert.Equal(512, afterTtl.RemovedEvents);
        Assert.Equal(2049, afterTtl.RetentionFloorSeq);
        var drained = await feed.GetStatusAsync();
        Assert.Equal(2048, drained.FeedSeq);
        Assert.Equal(0, drained.EventCount);
        Assert.Equal(2049, drained.RetentionFloorSeq);
        Assert.Equal(0, drained.ProofCount);
        var oldWait = await feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = drained.Incarnation, SinceFeedSeq = 0, WaitMs = 0, Limit = 10 });
        Assert.True(oldWait.FullSnapshotRequired);
        Assert.Equal("retention_compacted", oldWait.SnapshotRequiredReason);
        var staleRead = await Assert.ThrowsAsync<OutboxContractException>(() => feed.ReadEventsAsync(0, 10));
        Assert.Equal(TeamEventErrorCodes.RetentionCompacted, staleRead.Code);
        Assert.Equal("fullSnapshotRequired", staleRead.Details);
        var staleRegister = await Assert.ThrowsAsync<OutboxContractException>(() => pins.RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-old", Kind = "snapshot", Incarnation = drained.Incarnation, CursorSinceFeedSeq = 1024, TtlMs = 5000, NowMs = now,
        }));
        Assert.Equal(TeamEventErrorCodes.RetentionCompacted, staleRegister.Code);
    }

    [Fact]
    public async Task Coordinator_rejects_old_incarnation_and_registry_unknown_without_deletion_and_backs_off_after_failure()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws, "team1");
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        await IngestSegmentsAsync(feed, "team1", 2, "inc");
        var initial = await feed.GetStatusAsync();
        var initialSha = (await feed.GetBackupInventoryAsync()).StateSha256;
        long now = 100_000;
        var coordinator = new RetentionGcCoordinator(host.Grains, new RetentionGcOptions
        {
            Teams = new List<string> { "team1" }, Policy = ForceRemovePolicy(), BackoffMs = 5000, MaxBackoffMs = 30000,
        }, () => now);
        var pins = host.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team1"));
        var oldHook = RetentionReaderPinTestHooks.FeedStatusOverride;
        try
        {
            RetentionReaderPinTestHooks.FeedStatusOverride = team => team == "team1"
                ? new TeamEventFeedStatus { Incarnation = "new-incarnation", FeedSeq = initial.FeedSeq, RetentionFloorSeq = 1 }
                : null;
            await pins.RegisterAsync(new RetentionReaderPinRequest
            {
                ReaderId = "old-reader", Kind = "snapshot", Incarnation = "new-incarnation", CursorSinceFeedSeq = 512, TtlMs = 5000, NowMs = now,
            });
            var mismatch = await coordinator.RunForTeamAsync("team1");
            Assert.True(mismatch.Skipped);
            Assert.Equal("incarnation_mismatch", mismatch.Reason);
            Assert.Equal(initialSha, (await feed.GetBackupInventoryAsync()).StateSha256);
            Assert.Equal(2, (await feed.GetStatusAsync()).SegmentCount);
        }
        finally
        {
            RetentionReaderPinTestHooks.FeedStatusOverride = oldHook;
        }
        var staleWatermark = await pins.GetWatermarkAsync(now);
        Assert.Equal("unknown", staleWatermark.Status);
        Assert.Equal(1, staleWatermark.StaleIncarnationRemoved);
        Assert.Equal("no_reader_watermark_for_incarnation", staleWatermark.Diagnostic);
        var afterStale = await coordinator.RunForTeamAsync("team1");
        Assert.True(afterStale.Skipped);
        Assert.Equal("watermark_unknown", afterStale.Reason);
        Assert.Equal(initialSha, (await feed.GetBackupInventoryAsync()).StateSha256);

        await pins.RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-current", Kind = "list", Incarnation = initial.Incarnation, CursorSinceFeedSeq = 512, TtlMs = 30_000, NowMs = now,
        });
        var faultHook = TeamEventFeedTestHooks.BeforeStage;
        try
        {
            TeamEventFeedTestHooks.BeforeStage = stage => stage == "retention" ? new InvalidOperationException("inject-gc-failure") : null;
            var failed = await coordinator.RunForTeamAsync("team1");
            Assert.True(failed.Skipped);
            Assert.True(failed.Failed);
            Assert.Equal("backoff", failed.Reason);
            Assert.Equal("retention_failed", failed.Diagnostic);
            Assert.Equal(now + 5000, failed.BackoffUntilMs);
            Assert.Equal(initialSha, (await feed.GetBackupInventoryAsync()).StateSha256);
            Assert.Equal(2, (await feed.GetStatusAsync()).SegmentCount);
            var suppressed = await coordinator.RunForTeamAsync("team1");
            Assert.True(suppressed.Skipped);
            Assert.Equal("backoff_active", suppressed.Diagnostic);
            Assert.Equal(now + 5000, suppressed.BackoffUntilMs);
        }
        finally
        {
            TeamEventFeedTestHooks.BeforeStage = faultHook;
        }
        now += 5000;
        var recovered = await coordinator.RunForTeamAsync("team1");
        Assert.True(recovered.Executed, recovered.Diagnostic);
        Assert.Equal(512, recovered.SafeWatermarkFeedSeq);
        Assert.Equal(513, recovered.MinRetainFeedSeq);
        Assert.Equal(1, recovered.RemovedSegments);
        Assert.Equal(512, recovered.RemovedEvents);
        Assert.Equal(513, recovered.RetentionFloorSeq);
        var final = await feed.GetStatusAsync();
        Assert.Equal(513, final.RetentionFloorSeq);
        Assert.Equal(512, final.EventCount);
        Assert.Equal(1, final.SegmentCount);
    }

    [Fact]
    public async Task Coordinator_is_reentrant_guarded_bounded_multi_team_and_reports_no_raw_entries()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws, "team1", "team2");
        var feed1 = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var feed2 = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team2/events-feed");
        await IngestSegmentsAsync(feed1, "team1", 2, "multi1");
        await IngestSegmentsAsync(feed2, "team2", 2, "multi2");
        var s1 = await feed1.GetStatusAsync();
        var s2 = await feed2.GetStatusAsync();
        await host.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team1")).RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-1", Kind = "snapshot", Incarnation = s1.Incarnation, CursorSinceFeedSeq = 512, TtlMs = 30_000, NowMs = 100_000,
        });
        var pins2 = host.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team2"));
        await pins2.RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-2", Kind = "snapshot", Incarnation = s2.Incarnation, CursorSinceFeedSeq = 0, TtlMs = 30_000, NowMs = 100_000,
        });
        long now = 100_000;
        var coordinator = new RetentionGcCoordinator(host.Grains, new RetentionGcOptions { Teams = new List<string> { "team1", "team2" }, MaxTeamsPerCycle = 2, Policy = ForceRemovePolicy() }, () => now);
        var firstTask = coordinator.RunCycleAsync();
        var second = await coordinator.RunCycleAsync();
        Assert.True(second.Reentrant);
        Assert.Empty(second.Results);
        var first = await firstTask;
        Assert.False(first.Reentrant);
        Assert.Equal(2, first.Results.Count);
        var team1Result = first.Results.Single(r => r.TeamId == "team1");
        var team2Result = first.Results.Single(r => r.TeamId == "team2");
        Assert.True(team1Result.Executed, team1Result.Diagnostic);
        Assert.Equal(1, team1Result.RemovedSegments);
        Assert.Equal(513, team1Result.RetentionFloorSeq);
        Assert.True(team2Result.Executed, team2Result.Diagnostic);
        Assert.Equal(0, team2Result.RemovedSegments);
        Assert.Equal(1, team2Result.RetentionFloorSeq);
        var status1 = await feed1.GetStatusAsync();
        var status2 = await feed2.GetStatusAsync();
        Assert.Equal(513, status1.RetentionFloorSeq);
        Assert.Equal(1024, status2.EventCount);
        Assert.Equal(1, status2.RetentionFloorSeq);
        var serialized = JsonSerializer.Serialize(first);
        Assert.DoesNotContain("PayloadJson", serialized, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Entries", serialized, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("ws-", serialized, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("activePin", serialized, StringComparison.OrdinalIgnoreCase);

        var batchOutcome = await coordinator.RunForTeamAsync("team2");
        Assert.True(batchOutcome.Executed || batchOutcome.Skipped);
        var cts = new CancellationTokenSource();
        cts.Cancel();
        await Assert.ThrowsAsync<OperationCanceledException>(() => coordinator.RunForTeamAsync("team1", cts.Token));
        Assert.Throws<ArgumentOutOfRangeException>(() => new RetentionGcCoordinator(host.Grains, new RetentionGcOptions { Teams = Enumerable.Range(0, 65).Select(i => $"t{i}").ToList() }));
        Assert.Throws<ArgumentOutOfRangeException>(() => new RetentionGcCoordinator(host.Grains, new RetentionGcOptions { Teams = new List<string> { "team1" }, MaxTeamsPerCycle = 0 }));
    }

    [Fact]
    public async Task Coordinator_capacity_pump_pending_retry_and_reader_pin_restart_persist_safely()
    {
        using var ws = new TestWorkspace();
        var root1 = ws.Workspace("ws-team1");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root1 } };
        long now = 100_000;
        var first = await HostHandle.StartAsync(ws, teams);
        var feed = first.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        try
        {
            await first.WaitReadyAsync();
            await IngestSegmentsAsync(feed, "team1", 2, "cap");
            var configured = await feed.ConfigureRetentionAsync(new TeamEventRetentionPolicy { MaxSegments = 2 });
            Assert.Equal(2, configured.MaxSegments);
            var board = first.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "pin-cap-task", Title = "Capacity Task", Kind = "impl", Weight = 2, Status = "todo" });
            var registry = first.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
            registry.Reader = new OutboxCommittedReader(first.Grains, 250);
            var pump = first.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
            var rejected = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 8, MaxEvents = 64 });
            Assert.True(rejected.Failed >= 1, JsonSerializer.Serialize(rejected));
            var pending = await pump.ListPendingDeliveriesAsync();
            Assert.NotEmpty(pending);
            Assert.All(pending, p => Assert.Equal("pending", p.Status));
            Assert.All(pending, p => Assert.Equal(TeamEventErrorCodes.RetentionCapacityExceeded, p.LastErrorCode));
            Assert.Equal(1024, (await feed.GetStatusAsync()).FeedSeq);
            var pins = first.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team1"));
            var initial = await feed.GetStatusAsync();
            await pins.RegisterAsync(new RetentionReaderPinRequest
            {
                ReaderId = "reader-cap", Kind = "snapshot", Incarnation = initial.Incarnation, CursorSinceFeedSeq = 1024, TtlMs = 5000, NowMs = now,
            });
            var unregistered = await pins.UnregisterAsync("reader-cap", initial.Incarnation, null);
            Assert.True(unregistered.Removed);
            var coordinator = new RetentionGcCoordinator(first.Grains, new RetentionGcOptions
            {
                Teams = new List<string> { "team1" }, BackoffMs = 1000, MaxBackoffMs = 5000,
            }, () => now);
            var gc = await coordinator.RunForTeamAsync("team1");
            Assert.True(gc.Executed, gc.Diagnostic);
            Assert.Equal(pending.Count, gc.ProtectedBatchCount);
            Assert.Equal(1024, gc.SafeWatermarkFeedSeq);
            Assert.Equal(1, gc.RemovedSegments);
            Assert.False(gc.CapacityExceeded);
            var afterGc = await feed.GetStatusAsync();
            Assert.Equal(513, afterGc.RetentionFloorSeq);
            Assert.Equal(512, afterGc.EventCount);
            Assert.Equal(1, afterGc.SegmentCount);
            var retried = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 8, MaxEvents = 64, NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 20_000 });
            Assert.True(retried.Acked >= 1, JsonSerializer.Serialize(retried));
            Assert.Empty(await pump.ListPendingDeliveriesAsync());
            var afterRetry = await feed.GetStatusAsync();
            Assert.True(afterRetry.FeedSeq > 1024);
            var retained = new List<TeamEventRecord>();
            var cursor = afterRetry.RetentionFloorSeq - 1;
            while (true)
            {
                var page = await feed.ReadEventsAsync(cursor, 256);
                if (page.Count == 0) break;
                retained.AddRange(page);
                cursor = page[^1].FeedSeq;
            }
            Assert.Equal(afterRetry.FeedSeq - afterRetry.RetentionFloorSeq + 1, retained.Count);
            Assert.Equal(Enumerable.Range((int)afterRetry.RetentionFloorSeq, retained.Count).Select(i => (long)i), retained.Select(e => e.FeedSeq));
            Assert.Contains(retained, e => e.EventType == "task.created");

            await pins.RegisterAsync(new RetentionReaderPinRequest
            {
                ReaderId = "reader-restart", Kind = "list", Incarnation = afterRetry.Incarnation, CursorSinceFeedSeq = afterRetry.FeedSeq, TtlMs = 5000, OwnerSession = "sess-pin", NowMs = now,
            });
        }
        finally
        {
            await first.StopAsync();
        }

        await using var second = await HostHandle.StartAsync(ws, teams);
        await second.WaitReadyAsync();
        var pins2 = second.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team1"));
        var restored = await pins2.GetWatermarkAsync(now + 1000);
        Assert.Equal("ok", restored.Status);
        Assert.Equal(1, restored.ActivePinCount);
        Assert.Equal("reader-restart", restored.Pins[0].ReaderId);
        Assert.Equal("sess-pin", restored.Pins[0].OwnerSession);
        var renewed = await pins2.HeartbeatAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-restart", Kind = "list", Incarnation = restored.Incarnation, CursorSinceFeedSeq = restored.FeedSeq, TtlMs = 5000, OwnerSession = "sess-pin", NowMs = now + 1000,
        });
        Assert.Equal(now + 6000, renewed.ExpiresAtMs);
        var expired = await pins2.GetWatermarkAsync(now + 6000);
        Assert.Equal(0, expired.ActivePinCount);
        Assert.True(expired.HasKnownReaderForIncarnation);
        Assert.Equal("zero_active_pins_known_reader", expired.Diagnostic);
        var feed2 = second.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var status2 = await feed2.GetStatusAsync();
        Assert.Equal(restored.Incarnation, status2.Incarnation);
        Assert.True(status2.FeedSeq > 1024);
        Assert.Equal(513, status2.RetentionFloorSeq);
    }

    [Fact]
    public async Task Coordinator_registry_unavailable_backs_off_without_deleting_and_recovers()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws, "team1");
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        await IngestSegmentsAsync(feed, "team1", 2, "regfail");
        var status = await feed.GetStatusAsync();
        var beforeSha = (await feed.GetBackupInventoryAsync()).StateSha256;
        long now = 100_000;
        var pins = host.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team1"));
        await pins.RegisterAsync(new RetentionReaderPinRequest
        {
            ReaderId = "reader-reg", Kind = "snapshot", Incarnation = status.Incarnation, CursorSinceFeedSeq = 512, TtlMs = 30_000, NowMs = now,
        });
        var coordinator = new RetentionGcCoordinator(host.Grains, new RetentionGcOptions
        {
            Teams = new List<string> { "team1" }, Policy = ForceRemovePolicy(), BackoffMs = 5000, MaxBackoffMs = 30_000,
        }, () => now);
        var oldHook = RetentionReaderPinTestHooks.ThrowOnWatermark;
        try
        {
            RetentionReaderPinTestHooks.ThrowOnWatermark = true;
            var unavailable = await coordinator.RunForTeamAsync("team1");
            Assert.True(unavailable.Skipped);
            Assert.True(unavailable.Failed);
            Assert.Equal("backoff", unavailable.Reason);
            Assert.Equal("reader_registry_unavailable", unavailable.Diagnostic);
            Assert.Equal(now + 5000, unavailable.BackoffUntilMs);
            Assert.Equal(beforeSha, (await feed.GetBackupInventoryAsync()).StateSha256);
            Assert.Equal(2, (await feed.GetStatusAsync()).SegmentCount);
            Assert.Equal(1024, (await feed.GetStatusAsync()).FeedSeq);
            var suppressed = await coordinator.RunForTeamAsync("team1");
            Assert.Equal("backoff_active", suppressed.Diagnostic);
            Assert.Equal(beforeSha, (await feed.GetBackupInventoryAsync()).StateSha256);
        }
        finally
        {
            RetentionReaderPinTestHooks.ThrowOnWatermark = oldHook;
        }
        now += 5000;
        var recovered = await coordinator.RunForTeamAsync("team1");
        Assert.True(recovered.Executed, recovered.Diagnostic);
        Assert.Equal(512, recovered.SafeWatermarkFeedSeq);
        Assert.Equal(513, recovered.MinRetainFeedSeq);
        Assert.Equal(1, recovered.RemovedSegments);
        Assert.Equal(513, recovered.RetentionFloorSeq);
        var after = await feed.GetStatusAsync();
        Assert.Equal(513, after.RetentionFloorSeq);
        Assert.Equal(512, after.EventCount);
    }
}
