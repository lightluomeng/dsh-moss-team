using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class RetentionAutoGcTests
{
    private const string OwnerToken = "owner-retention-gc-0123456789";
    private const string Source = "team/team1/retention-auto";
    private const string Stream = "task:m-auto";
    private const string Payload = "{\"changed\":{\"field\":\"status\",\"valuePreview\":\"inprocess\"},\"taskId\":\"m-auto\"}";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, bool enableGc = true)
    {
        var root = ws.Workspace("ws");
        var hooks = new HooksOptions { PanelToken = "panel-auto", AdminToken = "admin-auto", AdapterToken = "adapter-auto" };
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken, EnableRetentionGc = enableGc, RetentionCallTimeoutMs = 30000 });
        });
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

    private static async Task<long> IngestSegmentsAsync(ITeamEventFeedGrain feed, int segments, string prefix, ulong startSeq = 0)
    {
        ulong seq = startSeq;
        for (var segment = 1; segment <= segments; segment++)
        {
            var entries = new List<OutboxEnvelope>();
            for (var i = 0; i < TeamEventLimits.SegmentCapacity; i++) { seq++; entries.Add(Event(seq)); }
            var result = await feed.IngestBatchAsync(new TeamEventIngestRequest { BatchId = $"{prefix}-batch-{segment}", SourceGrainKey = Source, StreamId = Stream, Entries = entries });
            Assert.True(result.Accepted, result.ErrorCode);
            Assert.Equal((long)seq, result.ThroughFeedSeq);
            await feed.SealActiveSegmentAsync();
        }
        return (long)seq;
    }

    private static TeamEventRetentionPolicy SmallPolicy() => new()
    {
        MaxSegments = 2, MaxTotalBytes = TeamEventLimits.DefaultRetentionMaxTotalBytes, MaxAgeMs = TeamEventLimits.DefaultRetentionMaxAgeMs,
        MaxProofs = TeamEventLimits.DefaultRetentionMaxProofs, MinRetainFeedSeq = 0, MaxCompactedRanges = 128,
    };

    private static HostRetentionGcWorker Worker(HostHandle host) =>
        host.Services.GetServices<IHostedService>().OfType<HostRetentionGcWorker>().Single();

    [Fact]
    public async Task Retention_gc_worker_pins_the_projection_reader_and_compacts_only_up_to_the_applied_cursor()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var total = await IngestSegmentsAsync(feed, 3, "auto");
        Assert.Equal(1536, total);
        var pins = host.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team1"));
        Assert.Equal("unknown", (await pins.GetWatermarkAsync()).Status);

        var index = host.Grains.GetGrain<ITaskCardIndexGrain>(TaskCardIndexOps.Key("team1"));
        var synced = await index.SyncFromFeedAsync(new ProjectionSyncRequest { MaxPages = 64, PageEvents = 64 });
        Assert.Equal(1536, synced.ThroughFeedSeq);
        Assert.False(synced.Stale, synced.StaleReason);
        await feed.ConfigureRetentionAsync(SmallPolicy());

        var worker = Worker(host);
        var cycle = await worker.RunOnceAsync(CancellationToken.None);
        Assert.NotNull(cycle);
        var team = Assert.Single(cycle!.Results, r => r.TeamId == "team1");
        Assert.True(team.Executed, team.Diagnostic);
        Assert.Equal(1536, team.SafeWatermarkFeedSeq);
        Assert.Equal(1, team.ActiveReaderPinCount);
        Assert.Equal(1536, team.MinActiveReaderCursor);
        Assert.Equal(2, team.RemovedSegments);
        Assert.Equal(1024, team.RemovedEvents);
        Assert.Equal(1025, team.RetentionFloorSeq);
        Assert.Equal(512, team.RetainedEvents);

        var status = await feed.GetStatusAsync();
        Assert.Equal(1536, status.FeedSeq);
        Assert.Equal(1025, status.RetentionFloorSeq);
        Assert.Equal(512, status.EventCount);
        var watermark = await pins.GetWatermarkAsync();
        Assert.Equal("ok", watermark.Status);
        Assert.Equal(RetentionReaderPinRegistrar.ProjectionReaderId, Assert.Single(watermark.Pins).ReaderId);
        Assert.Equal(1536, watermark.MinActiveCursorSinceFeedSeq);

        var second = await worker.RunOnceAsync(CancellationToken.None);
        var secondTeam = Assert.Single(second!.Results, r => r.TeamId == "team1");
        Assert.True(secondTeam.Executed, secondTeam.Diagnostic);
        Assert.Equal(0, secondTeam.RemovedSegments);
        Assert.Equal(1025, secondTeam.RetentionFloorSeq);

        var next = await feed.IngestBatchAsync(new TeamEventIngestRequest { BatchId = "auto-batch-after-gc", SourceGrainKey = Source, StreamId = Stream, Entries = new List<OutboxEnvelope> { Event(1537) } });
        Assert.True(next.Accepted, next.ErrorCode);
        Assert.Equal(1537, next.ThroughFeedSeq);
    }

    [Fact]
    public async Task Retention_gc_worker_does_not_compact_past_the_projection_cursor()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        await IngestSegmentsAsync(feed, 3, "lag");
        var index = host.Grains.GetGrain<ITaskCardIndexGrain>(TaskCardIndexOps.Key("team1"));
        var built = await index.SyncFromFeedAsync(new ProjectionSyncRequest { MaxPages = 64, PageEvents = 64 });
        Assert.Equal(1536, built.ThroughFeedSeq);
        await IngestSegmentsAsync(feed, 1, "lag-more", startSeq: 1536);
        var partial = await index.SyncFromFeedAsync(new ProjectionSyncRequest { MaxPages = 1, PageEvents = 64 });
        Assert.Equal(1600, partial.ThroughFeedSeq);
        var lagging = await index.GetStatusAsync();
        Assert.True(lagging.ThroughFeedSeq < 2048, $"expected a lagging projection, got {lagging.ThroughFeedSeq}");
        await feed.ConfigureRetentionAsync(SmallPolicy());

        var cycle = await Worker(host).RunOnceAsync(CancellationToken.None);
        var team = Assert.Single(cycle!.Results, r => r.TeamId == "team1");
        Assert.True(team.Executed, team.Diagnostic);
        Assert.Equal(lagging.ThroughFeedSeq, team.SafeWatermarkFeedSeq);
        Assert.Equal(lagging.ThroughFeedSeq, team.MinActiveReaderCursor);
        var status = await feed.GetStatusAsync();
        Assert.True(status.RetentionFloorSeq <= lagging.ThroughFeedSeq + 1, $"floor {status.RetentionFloorSeq} passed projection cursor {lagging.ThroughFeedSeq}");
        Assert.True(status.RetentionFloorSeq > 1, "events up to the applied cursor should have been compacted");
        Assert.Equal(1537, status.RetentionFloorSeq);

        var catchUp = await index.SyncFromFeedAsync(new ProjectionSyncRequest { MaxPages = 64, PageEvents = 64 });
        Assert.Equal(2048, catchUp.ThroughFeedSeq);
        Assert.False(catchUp.Stale, catchUp.StaleReason);
    }

    [Fact]
    public async Task Projection_rebuild_after_compaction_replays_from_the_retention_floor_without_feed_gap()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        await IngestSegmentsAsync(feed, 3, "rebuild");
        var index = host.Grains.GetGrain<ITaskCardIndexGrain>(TaskCardIndexOps.Key("team1"));
        await index.SyncFromFeedAsync(new ProjectionSyncRequest { MaxPages = 64, PageEvents = 64 });
        await feed.ConfigureRetentionAsync(SmallPolicy());
        var cycle = await Worker(host).RunOnceAsync(CancellationToken.None);
        Assert.True(Assert.Single(cycle!.Results, r => r.TeamId == "team1").Executed);
        var status = await feed.GetStatusAsync();
        Assert.Equal(1025, status.RetentionFloorSeq);

        var rebuilt = await index.RebuildAsync(new ProjectionRebuildRequest());
        Assert.True(rebuilt.Success, rebuilt.ErrorCode ?? rebuilt.StaleReason);
        Assert.False(rebuilt.Stale, rebuilt.StaleReason);
        Assert.Equal(1536, rebuilt.ThroughFeedSeq);
        Assert.Equal(1025, rebuilt.ThroughFeedSeq - 512 + 1);
    }

    [Fact]
    public async Task Retention_gc_worker_stays_idle_when_disabled_and_registers_no_projection_pin()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws, enableGc: false);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        await IngestSegmentsAsync(feed, 2, "off");
        var cycle = await Worker(host).RunOnceAsync(CancellationToken.None);
        Assert.Null(cycle);
        var pins = host.Grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey("team1"));
        Assert.Equal("unknown", (await pins.GetWatermarkAsync()).Status);
        Assert.Equal(1, (await feed.GetStatusAsync()).RetentionFloorSeq);
        Assert.Equal(true, HostOperationsOptions.Production(OwnerToken).EnableRetentionGc);
    }

    [Fact]
    public async Task Retention_gc_worker_also_collects_expired_outbox_pump_tombstones()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        var team = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
        await team.BindLeaderAsync("sess-outbox-gc-leader");
        await team.InitializeAsync("Outbox Gc Team");
        var pump = host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
        var past = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 400_000;
        var pumped = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 128, NowMs = past });
        Assert.True(pumped.Acked >= 1, JsonSerializer.Serialize(pumped));
        Assert.True((await pump.GetBackupInventoryAsync()).DeliveredTombstoneCount >= 1);
        var cycle = await Worker(host).RunOnceAsync(CancellationToken.None);
        Assert.NotNull(cycle);
        Assert.Equal(0, (await pump.GetBackupInventoryAsync()).DeliveredTombstoneCount);
    }
}
