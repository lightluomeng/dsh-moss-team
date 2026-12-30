using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamMemberOutboxPumpTests
{
    private sealed class SnapshotRebuildingReader : IOutboxCommittedReader
    {
        public Task<OutboxSourceCommittedSnapshot?> ReadAsync(string sourceGrainKey) =>
            throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "injected reader rebuilding", retryable: true, retryAfterMs: 500, details: "injected_rebuilding");
    }

    private sealed class RecordingDebugSink : IDebugPerfSink
    {
        private readonly List<(string Module, string Op)> records = new();

        public bool Enabled => true;

        public void Record(string module, string op, string outcome, double durationMs, int errors = 0, int timeouts = 0, int retries = 0, long bytes = 0, long rows = 0, int queueDepth = 0, int backpressure = 0, string? toolName = null, string? commandId = null, string? correlationId = null)
        {
            lock (records) records.Add((module, op));
        }

        public int StateWrites()
        {
            lock (records) return records.Count(r => r.Module == "grain" && r.Op == "state-write");
        }

        public void Clear()
        {
            lock (records) records.Clear();
        }
    }

    private static async Task<HostHandle> StartHostAsync(TestWorkspace ws)
    {
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        return host;
    }

    private static async Task<(ITeamGrain Team, IMemberGrain Member)> SeedAsync(HostHandle host, bool archiveMember = true)
    {
        var team = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
        await team.BindLeaderAsync("sess-outbox-leader");
        await team.InitializeAsync("Team Outbox Renamed");
        var member = host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "m-outbox-1"));
        await member.BindAsync("m-outbox-1", "Outbox Member", "sess-m1");
        await member.RenameAsync("m-outbox-1", "Outbox Renamed", null);
        await member.ChangeRoleAsync("m-outbox-1", "reviewer", null);
        await member.BindSessionAsync("m-outbox-1", "sess-m2", "desc", null);
        await member.UnbindSessionAsync("m-outbox-1", "sess-m2", null);
        await member.RenameAsync("m-outbox-1", "Outbox Renamed Two", null);
        if (archiveMember) await member.ArchiveAsync("m-outbox-1", null);
        return (team, member);
    }

    private static OutboxCommittedReader UseReader(HostHandle host, int ttlMs = 250, Func<long>? nowMs = null)
    {
        var reader = new OutboxCommittedReader(host.Grains, ttlMs, nowMs);
        host.Services.GetRequiredService<OutboxCommittedReaderRegistry>().Reader = reader;
        return reader;
    }

    private static IOutboxPumpGrain Pump(HostHandle host) => host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
    private static ITeamEventFeedGrain Feed(HostHandle host) => host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
    private static readonly string TeamKey = TeamKeys.TeamKey("team1");
    private static readonly string MemberKey = TeamKeys.MemberKey("team1", "m-outbox-1");

    [Fact]
    public async Task Team_and_member_events_pump_to_feed_and_a5_projection_with_exact_identity_order_and_fields()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        await SeedAsync(host);
        var sourceReader = new OutboxCommittedReader(host.Grains, 0);
        var teamBefore = await sourceReader.ReadAsync(TeamKey);
        var memberBefore = await sourceReader.ReadAsync(MemberKey);
        Assert.NotNull(teamBefore);
        Assert.NotNull(memberBefore);
        Assert.Equal("team/team1", teamBefore!.SourceGrainKey);
        Assert.Equal("team", teamBefore.StreamId);
        Assert.Equal("team/team1/member/m-outbox-1", memberBefore!.SourceGrainKey);
        Assert.Equal("member:m-outbox-1", memberBefore.StreamId);
        var memberTypes = new[] { "member.added", "member.session.bound", "member.renamed", "member.role.changed", "member.session.bound", "member.session.unbound", "member.renamed", "member.archived" };
        Assert.Equal(memberTypes, memberBefore.Entries.Select(e => e.EventType).ToArray());
        var expectedTotal = teamBefore.Entries.Count + memberBefore.Entries.Count;
        Assert.True(teamBefore.Entries.Count >= 3);

        UseReader(host);
        var directory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
        var entries = await directory.ScanAsync(256);
        Assert.Contains(entries, e => e.SourceGrainKey == TeamKey && e.StreamId == "team");
        Assert.Contains(entries, e => e.SourceGrainKey == MemberKey && e.StreamId == "member:m-outbox-1");
        var pump = Pump(host);
        var cycle = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 128 });
        Assert.True(cycle.Acked >= 2, JsonSerializer.Serialize(cycle));
        Assert.Equal(0, cycle.Failed);
        Assert.Equal(expectedTotal, cycle.IngestedEvents);

        var feed = Feed(host);
        var feedStatus = await feed.GetStatusAsync();
        var events = await feed.ReadEventsAsync(0, 200);
        Assert.Equal(expectedTotal, events.Count);
        Assert.Equal(feedStatus.FeedSeq, events.Count);
        Assert.Equal(Enumerable.Range(1, events.Count).Select(i => (long)i), events.Select(e => e.FeedSeq));
        Assert.Equal(events.Count, events.Select(e => e.EventId).Distinct(StringComparer.Ordinal).Count());

        var teamEvents = events.Where(e => e.SourceGrainKey == TeamKey).ToList();
        Assert.Equal(teamBefore.Entries.Select(e => e.EventId), teamEvents.Select(e => e.EventId));
        Assert.Equal(teamBefore.Entries.Select(e => e.EventType), teamEvents.Select(e => e.EventType));
        Assert.Equal(teamBefore.Entries.Select(e => e.LocalSeq), teamEvents.Select(e => e.LocalSeq));
        Assert.All(teamEvents, e =>
        {
            Assert.Equal("team", e.StreamId);
            Assert.Equal("system", e.Actor.Kind);
            Assert.Equal("system", e.Actor.SessionId);
            Assert.Null(e.Actor.MemberId);
            Assert.Equal("team", e.AggregateType);
            Assert.Equal("team1", e.AggregateId);
            Assert.StartsWith("evt-", e.EventId);
            Assert.True(e.OccurredAtMs > 0);
            Assert.False(string.IsNullOrEmpty(e.PayloadHash));
        });
        Assert.Contains(teamEvents, e => e.EventType == "team.created" && e.PanelVisible);
        Assert.Contains(teamEvents, e => e.EventType == "team.leader.changed" && e.PanelVisible);
        Assert.Contains(teamEvents, e => e.EventType == "team.renamed" && e.PanelVisible);

        var memberEvents = events.Where(e => e.SourceGrainKey == MemberKey).ToList();
        Assert.Equal(memberTypes, memberEvents.Select(e => e.EventType).ToArray());
        Assert.Equal(new ulong[] { 1, 2, 3, 4, 5, 6, 7, 8 }, memberEvents.Select(e => e.LocalSeq).ToArray());
        Assert.Equal(memberBefore.Entries.Select(e => e.EventId), memberEvents.Select(e => e.EventId));
        Assert.All(memberEvents, e =>
        {
            Assert.Equal("member:m-outbox-1", e.StreamId);
            Assert.Equal("system", e.Actor.Kind);
            Assert.Equal("system", e.Actor.SessionId);
            Assert.Null(e.Actor.MemberId);
            Assert.Equal("member", e.AggregateType);
            Assert.Equal("m-outbox-1", e.AggregateId);
            Assert.Equal(e.EventType is not ("member.session.bound" or "member.session.unbound"), e.PanelVisible);
        });
        Assert.Equal(memberEvents.OrderBy(e => e.LocalSeq).Select(e => e.FeedSeq), memberEvents.Select(e => e.FeedSeq));

        var afterAck = new OutboxCommittedReader(host.Grains, 0);
        Assert.Empty((await afterAck.ReadAsync(TeamKey))!.Entries);
        Assert.Empty((await afterAck.ReadAsync(MemberKey))!.Entries);
        var pumpBackup = await pump.GetBackupInventoryAsync();
        Assert.Equal(0, pumpBackup.PendingCount);
        Assert.True(pumpBackup.DeliveredTombstoneCount >= 2);

        var index = host.Grains.GetGrain<ITaskCardIndexGrain>("team/team1/task-card-index");
        var sync = await index.SyncFromFeedAsync(new ProjectionSyncRequest { MaxPages = 8, PageEvents = 64 });
        Assert.False(sync.Stale, sync.StaleReason);
        Assert.Equal(feedStatus.FeedSeq, sync.ThroughFeedSeq);
        var status = await index.GetStatusAsync();
        Assert.False(status.Stale);
        Assert.Equal(feedStatus.FeedSeq, status.ThroughFeedSeq);
        Assert.Equal(0, status.CardCount);
        var recent = await index.GetRecentEventsAsync(new RecentEventsQuery { Limit = 200 });
        var projectedTeamMember = recent.Events.Where(e => e.EventType.StartsWith("team.", StringComparison.Ordinal) || e.EventType.StartsWith("member.", StringComparison.Ordinal)).ToList();
        Assert.Equal(teamEvents.Count(e => e.PanelVisible) + memberEvents.Count(e => e.PanelVisible), projectedTeamMember.Count);
        Assert.Contains(projectedTeamMember, e => e.EventType == "team.created");
        Assert.Contains(projectedTeamMember, e => e.EventType == "member.added");
        Assert.Contains(projectedTeamMember, e => e.EventType == "member.archived");
        Assert.DoesNotContain(projectedTeamMember, e => e.EventType is "member.session.bound" or "member.session.unbound");
        Assert.All(projectedTeamMember, e =>
        {
            Assert.Equal("system", e.By);
            Assert.Null(e.TaskId);
            Assert.Null(e.AuditInput);
            Assert.Equal(e.EventType, e.AuditInput?.EventType ?? e.EventType);
        });
        Assert.Empty(await index.GetAuditInputsAsync(0, 200));
        var turn = await index.GetTurnProjectionAsync("system", 32);
        Assert.NotNull(turn);
        Assert.Equal(projectedTeamMember.Count, turn!.RecentEvents.Count);
    }

    [Fact]
    public async Task Team_member_reader_ttl_invalidation_ack_invalidation_and_empty_source_refresh()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var (team, member) = await SeedAsync(host, archiveMember: false);
        long now = 10_000;
        var ttl = UseReader(host, 250, () => now);
        var teamSnap = await ttl.ReadAsync(TeamKey);
        var memberSnap = await ttl.ReadAsync(MemberKey);
        Assert.NotNull(teamSnap);
        Assert.NotNull(memberSnap);
        Assert.Equal("team", teamSnap!.StreamId);
        Assert.Equal("member:m-outbox-1", memberSnap!.StreamId);
        var teamGeneration = teamSnap.Generation;
        var teamCount = teamSnap.Entries.Count;
        await team.InitializeAsync("Team Cached Rename");
        var cachedTeam = await ttl.ReadAsync(TeamKey);
        Assert.Equal(teamGeneration, cachedTeam!.Generation);
        Assert.Equal(teamCount, cachedTeam.Entries.Count);
        var memberGeneration = memberSnap.Generation;
        var memberCount = memberSnap.Entries.Count;
        await member.RenameAsync("m-outbox-1", "Cached Writer Rename", null);
        var cachedMember = await ttl.ReadAsync(MemberKey);
        Assert.Equal(memberGeneration, cachedMember!.Generation);
        Assert.Equal(memberCount, cachedMember.Entries.Count);
        var cachedAt = now;
        now += 251;
        var expiredTeam = await ttl.ReadAsync(TeamKey);
        var expiredMember = await ttl.ReadAsync(MemberKey);
        Assert.True(expiredTeam!.Generation > teamGeneration);
        Assert.True(expiredTeam.Entries.Count > teamCount);
        Assert.True(expiredMember!.Generation > memberGeneration);
        Assert.True(expiredMember.Entries.Count > memberCount);
        Assert.Contains(expiredMember.Entries, e => e.EventType == "member.renamed" && e.PayloadJson.Contains("Cached Writer Rename", StringComparison.Ordinal));

        var beforeWriteInvalidation = await ttl.ReadAsync(MemberKey);
        await member.RenameAsync("m-outbox-1", "Invalidated Rename", null);
        ttl.InvalidateIfOlderThan(MemberKey, cachedAt - 1);
        var stillCached = await ttl.ReadAsync(MemberKey);
        Assert.Equal(beforeWriteInvalidation!.Generation, stillCached!.Generation);
        ttl.InvalidateIfOlderThan(MemberKey, now);
        var afterInvalidate = await ttl.ReadAsync(MemberKey);
        Assert.True(afterInvalidate!.Generation > beforeWriteInvalidation.Generation);
        Assert.Contains(afterInvalidate.Entries, e => e.PayloadJson.Contains("Invalidated Rename", StringComparison.Ordinal));

        var beforeTeamInvalidate = await ttl.ReadAsync(TeamKey);
        await team.InitializeAsync("Team Invalidated Rename");
        ttl.Invalidate(TeamKey);
        var afterTeamInvalidate = await ttl.ReadAsync(TeamKey);
        Assert.True(afterTeamInvalidate!.Generation > beforeTeamInvalidate!.Generation);
        Assert.Contains(afterTeamInvalidate.Entries, e => e.EventType == "team.renamed" && e.PayloadJson.Contains("Team Invalidated Rename", StringComparison.Ordinal));

        var pump = Pump(host);
        var feed = Feed(host);
        var drained = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 128 });
        Assert.True(drained.Acked >= 2, JsonSerializer.Serialize(drained));
        var seqAfterDrain = (await feed.GetStatusAsync()).FeedSeq;
        Assert.True(seqAfterDrain > 0);
        Assert.Empty((await ttl.ReadAsync(TeamKey))!.Entries);
        Assert.Empty((await ttl.ReadAsync(MemberKey))!.Entries);
        var empty = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 128 });
        Assert.Contains(empty.Sources, s => s.SourceGrainKey == TeamKey && s.StreamId == "team" && s.Status == "empty");
        Assert.Contains(empty.Sources, s => s.SourceGrainKey == MemberKey && s.StreamId == "member:m-outbox-1" && s.Status == "empty");
        await member.RenameAsync("m-outbox-1", "After Empty Refresh", null);
        var refreshed = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 128 });
        Assert.True(refreshed.IngestedEvents >= 1, JsonSerializer.Serialize(refreshed));
        var events = await feed.ReadEventsAsync(0, 200);
        Assert.True(events.Count > seqAfterDrain);
        Assert.Contains(events, e => e.EventType == "member.renamed" && e.SourceGrainKey == MemberKey && e.PayloadJson.Contains("After Empty Refresh", StringComparison.Ordinal));
        Assert.Equal(events.Count, events.Select(e => e.EventId).Distinct(StringComparer.Ordinal).Count());
    }

    [Fact]
    public async Task Directory_real_keys_and_ghost_are_discovered_and_only_ghost_is_cleaned_after_empty_grace()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        await SeedAsync(host);
        var directory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
        await directory.EnsureRegisteredAsync("team/team1/member/m-ghost", "member:m-ghost");
        UseReader(host);
        var pump = Pump(host);
        var cycle = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 128 });
        Assert.True(cycle.Acked >= 2, JsonSerializer.Serialize(cycle));
        Assert.Contains(cycle.Sources, s => s.SourceGrainKey == "team/team1/member/m-ghost" && s.Status == "empty");
        var entries = await directory.ScanAsync(256);
        Assert.Contains(entries, e => e.SourceGrainKey == TeamKey && e.StreamId == "team");
        Assert.Contains(entries, e => e.SourceGrainKey == MemberKey && e.StreamId == "member:m-outbox-1");
        Assert.Contains(entries, e => e.SourceGrainKey == "team/team1/member/m-ghost" && e.StreamId == "member:m-ghost");
        var gcNow = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + OutboxPumpLimits.GhostGraceMs + 1000;
        var removed = await pump.GarbageCollectAsync(gcNow, 300_000);
        Assert.True(removed >= 1);
        var after = await directory.ScanAsync(256);
        Assert.DoesNotContain(after, e => e.SourceGrainKey == "team/team1/member/m-ghost");
        Assert.Contains(after, e => e.SourceGrainKey == TeamKey && e.StreamId == "team");
        Assert.Contains(after, e => e.SourceGrainKey == MemberKey && e.StreamId == "member:m-outbox-1");
    }

    [Fact]
    public async Task Team_member_pump_prefix_tail_restart_and_duplicate_feed_retry_preserve_event_identity()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var first = await HostHandle.StartAsync(ws, teams);
        int teamTotal;
        int memberTotal;
        try
        {
            await first.WaitReadyAsync();
            await SeedAsync(first);
            var sourceReader = new OutboxCommittedReader(first.Grains, 0);
            var teamBefore = await sourceReader.ReadAsync(TeamKey);
            var memberBefore = await sourceReader.ReadAsync(MemberKey);
            teamTotal = teamBefore!.Entries.Count;
            memberTotal = memberBefore!.Entries.Count;
            UseReader(first);
            var pump = Pump(first);
            var feed = Feed(first);
            var partial = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 2, MaxBytes = 1_048_576 });
            Assert.True(partial.Acked >= 2, JsonSerializer.Serialize(partial));
            var eventsAfterPartial = await feed.ReadEventsAsync(0, 200);
            Assert.Equal(4, eventsAfterPartial.Count);
            Assert.Equal(4, eventsAfterPartial.Select(e => e.EventId).Distinct(StringComparer.Ordinal).Count());
            var fresh = new OutboxCommittedReader(first.Grains, 0);
            var teamTail = await fresh.ReadAsync(TeamKey);
            var memberTail = await fresh.ReadAsync(MemberKey);
            Assert.Equal(teamTotal - 2, teamTail!.Entries.Count);
            Assert.Equal(Enumerable.Range(3, Math.Max(0, teamTail.Entries.Count)).Select(i => (ulong)i), teamTail.Entries.Select(e => e.LocalSeq));
            Assert.Equal(memberTotal - 2, memberTail!.Entries.Count);
            Assert.Equal(new ulong[] { 3, 4, 5, 6, 7, 8 }, memberTail.Entries.Select(e => e.LocalSeq).ToArray());
            Assert.Empty(await pump.ListPendingDeliveriesAsync());
            Assert.Equal(0, (await pump.GetBackupInventoryAsync()).PendingCount);
        }
        finally
        {
            await first.StopAsync();
        }

        await using var secondHost = await HostHandle.StartAsync(ws, teams);
        await secondHost.WaitReadyAsync();
        UseReader(secondHost);
        var pump2 = Pump(secondHost);
        var feed2 = Feed(secondHost);
        var resumed = await pump2.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64, MaxBytes = 1_048_576 });
        Assert.True(resumed.Acked >= 2, JsonSerializer.Serialize(resumed));
        var allEvents = await feed2.ReadEventsAsync(0, 200);
        Assert.Equal(teamTotal + memberTotal, allEvents.Count);
        Assert.Equal(allEvents.Count, allEvents.Select(e => e.EventId).Distinct(StringComparer.Ordinal).Count());
        Assert.Equal(Enumerable.Range(1, allEvents.Count).Select(i => (long)i), allEvents.Select(e => e.FeedSeq));
        Assert.Equal(teamTotal, allEvents.Count(e => e.SourceGrainKey == TeamKey));
        Assert.Equal(memberTotal, allEvents.Count(e => e.SourceGrainKey == MemberKey));
        var fresh2 = new OutboxCommittedReader(secondHost.Grains, 0);
        Assert.Empty((await fresh2.ReadAsync(TeamKey))!.Entries);
        Assert.Empty((await fresh2.ReadAsync(MemberKey))!.Entries);
        Assert.Empty(await pump2.ListPendingDeliveriesAsync());
        Assert.Equal(0, (await pump2.GetBackupInventoryAsync()).PendingCount);
    }

    [Fact]
    public async Task Team_member_pump_missing_or_failing_reader_and_feed_nack_never_fake_success_and_retry_recovers()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        await SeedAsync(host);
        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var pump = Pump(host);
        _ = await pump.GetBackupInventoryAsync();
        var feed = Feed(host);
        var sourceReader = new OutboxCommittedReader(host.Grains, 0);
        var teamBefore = await sourceReader.ReadAsync(TeamKey);
        var memberBefore = await sourceReader.ReadAsync(MemberKey);
        var expectedTotal = teamBefore!.Entries.Count + memberBefore!.Entries.Count;
        registry.Reader = null;
        var missing = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64, NowMs = 1_000_000 });
        Assert.Equal(0, missing.Acked);
        Assert.Contains(missing.Sources, s => s.SourceGrainKey == TeamKey && s.Status == "snapshot_rebuilding" && s.ErrorCode == OutboxErrorCodes.SnapshotRebuilding && s.Retryable);
        Assert.Contains(missing.Sources, s => s.SourceGrainKey == MemberKey && s.Status == "snapshot_rebuilding" && s.ErrorCode == OutboxErrorCodes.SnapshotRebuilding && s.Retryable);
        Assert.Equal(0, (await feed.GetStatusAsync()).FeedSeq);
        Assert.Equal(teamBefore.Entries.Count, (await sourceReader.ReadAsync(TeamKey))!.Entries.Count);
        Assert.Equal(memberBefore.Entries.Count, (await sourceReader.ReadAsync(MemberKey))!.Entries.Count);
        Assert.Empty(await pump.ListPendingDeliveriesAsync());

        registry.Reader = new SnapshotRebuildingReader();
        var failing = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64, NowMs = 1_001_000 });
        Assert.Equal(0, failing.Acked);
        Assert.Contains(failing.Sources, s => s.SourceGrainKey == TeamKey && s.Status == "snapshot_rebuilding" && s.ErrorCode == OutboxErrorCodes.SnapshotRebuilding && s.Retryable);
        Assert.Contains(failing.Sources, s => s.SourceGrainKey == MemberKey && s.Status == "snapshot_rebuilding" && s.ErrorCode == OutboxErrorCodes.SnapshotRebuilding && s.Retryable);
        Assert.Equal(0, (await feed.GetStatusAsync()).FeedSeq);
        Assert.Equal(teamBefore.Entries.Count, (await sourceReader.ReadAsync(TeamKey))!.Entries.Count);
        Assert.Equal(memberBefore.Entries.Count, (await sourceReader.ReadAsync(MemberKey))!.Entries.Count);
        Assert.Empty(await pump.ListPendingDeliveriesAsync());

        registry.Reader = new OutboxCommittedReader(host.Grains, 250);
        var oldHook = TeamEventFeedTestHooks.BeforeStage;
        try
        {
            TeamEventFeedTestHooks.BeforeStage = stage => stage == "append" ? new InvalidOperationException("inject-team-member-nack") : null;
            var nack = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64, NowMs = 2_000_000 });
            Assert.Equal(0, nack.Acked);
            Assert.True(nack.Failed >= 2, JsonSerializer.Serialize(nack));
            Assert.Equal(0, (await feed.GetStatusAsync()).FeedSeq);
            var pending = await pump.ListPendingDeliveriesAsync();
            Assert.Equal(2, pending.Count);
            var teamPending = Assert.Single(pending, p => p.SourceGrainKey == TeamKey);
            var memberPending = Assert.Single(pending, p => p.SourceGrainKey == MemberKey);
            Assert.Equal("pending", teamPending.Status);
            Assert.Equal("pending", memberPending.Status);
            Assert.Equal("team", teamPending.StreamId);
            Assert.Equal("member:m-outbox-1", memberPending.StreamId);
            Assert.Equal(teamBefore.Entries.Count, teamPending.Entries.Count);
            Assert.Equal(memberBefore.Entries.Count, memberPending.Entries.Count);
            Assert.Equal(teamBefore.Generation, teamPending.Generation);
            Assert.Equal(memberBefore.Generation, memberPending.Generation);
            Assert.False(string.IsNullOrEmpty(teamPending.LeaseId));
            Assert.False(string.IsNullOrEmpty(memberPending.LeaseId));
            Assert.NotEqual(teamPending.LeaseId, memberPending.LeaseId);
            Assert.Equal(teamBefore.Entries.Select(e => e.EventId), teamPending.Entries.Select(e => e.EventId));
            Assert.Equal(memberBefore.Entries.Select(e => e.EventId), memberPending.Entries.Select(e => e.EventId));
            Assert.Equal(teamBefore.Entries.Select(e => e.LocalSeq), teamPending.Entries.Select(e => e.LocalSeq));
            Assert.Equal(memberBefore.Entries.Select(e => e.LocalSeq), memberPending.Entries.Select(e => e.LocalSeq));
            var backup = await pump.GetBackupInventoryAsync();
            Assert.Equal(2, backup.PendingCount);
            Assert.Equal(2, backup.PendingBatches.Count);
            Assert.Equal(teamBefore.Entries.Count, (await sourceReader.ReadAsync(TeamKey))!.Entries.Count);
            Assert.Equal(memberBefore.Entries.Count, (await sourceReader.ReadAsync(MemberKey))!.Entries.Count);
        }
        finally
        {
            TeamEventFeedTestHooks.BeforeStage = oldHook;
        }

        var retried = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64, NowMs = 2_001_000 });
        Assert.True(retried.Acked >= 2, JsonSerializer.Serialize(retried));
        Assert.Equal(0, retried.Failed);
        var events = await feed.ReadEventsAsync(0, 200);
        Assert.Equal(expectedTotal, events.Count);
        Assert.Equal(expectedTotal, events.Select(e => e.EventId).Distinct(StringComparer.Ordinal).Count());
        Assert.Equal(Enumerable.Range(1, expectedTotal).Select(i => (long)i), events.Select(e => e.FeedSeq));
        Assert.Empty((await sourceReader.ReadAsync(TeamKey))!.Entries);
        Assert.Empty((await sourceReader.ReadAsync(MemberKey))!.Entries);
        Assert.Empty(await pump.ListPendingDeliveriesAsync());
        Assert.Equal(0, (await pump.GetBackupInventoryAsync()).PendingCount);
        var replay = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64, NowMs = 2_002_000 });
        Assert.Equal(0, replay.Acked);
        Assert.Equal(events.Count, (await feed.ReadEventsAsync(0, 200)).Count);
    }

    [Fact]
    public async Task Pump_dead_letters_are_pruned_once_a_newer_ack_covers_their_generation()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        await SeedAsync(host);
        UseReader(host);
        var pump = Pump(host);
        var feed = Feed(host);
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var oldHook = TeamEventFeedTestHooks.BeforeStage;
        try
        {
            TeamEventFeedTestHooks.BeforeStage = stage => stage == "append" ? new InvalidOperationException("inject-dead-letter") : null;
            for (var i = 0; i < OutboxPumpLimits.MaxAttempts; i++)
            {
                var failed = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64, NowMs = now + i * 1000L });
                Assert.Equal(0, failed.Acked);
                Assert.Equal(0, (await feed.GetStatusAsync()).FeedSeq);
            }
        }
        finally
        {
            TeamEventFeedTestHooks.BeforeStage = oldHook;
        }
        var dead = await pump.GetBackupInventoryAsync();
        Assert.True(dead.DeadLetterCount >= 2, JsonSerializer.Serialize(dead));
        Assert.Equal(0, dead.PendingCount);
        var quiet = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64, NowMs = now + 30_000 });
        Assert.Equal(0, quiet.Acked);
        Assert.All(quiet.Sources, s => Assert.Equal("dead_letter_backoff", s.Status));
        var retryAt = now + 4_000 + OutboxPumpLimits.DeadLetterRetryMs + 1_000;
        var requeued = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64, NowMs = retryAt });
        Assert.Equal(0, requeued.Acked);
        Assert.Contains(requeued.Sources, s => s.Status == "requeued_dead_letter");
        var acked = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64, NowMs = retryAt + 1_000 });
        Assert.True(acked.Acked >= 2, JsonSerializer.Serialize(acked));
        var after = await pump.GetBackupInventoryAsync();
        Assert.Equal(0, after.DeadLetterCount);
        Assert.Equal(0, after.PendingCount);
    }

    [Fact]
    public async Task Pump_cycle_writes_no_grain_state_once_ghost_directory_entries_are_collected()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var sink = new RecordingDebugSink();
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configure: options => options.DebugSink = sink);
        await host.WaitReadyAsync();
        await SeedAsync(host);
        UseReader(host);
        var pump = Pump(host);
        var directory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
        var cycle = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 128 });
        Assert.True(cycle.Acked >= 2, JsonSerializer.Serialize(cycle));
        var empty = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 128 });
        Assert.Contains(empty.Sources, s => s.SourceGrainKey == TeamKey && s.Status == "empty");
        Assert.Contains(empty.Sources, s => s.SourceGrainKey == MemberKey && s.Status == "empty");
        Assert.NotEmpty(await directory.ScanAsync(256));
        var gcNow = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + OutboxPumpLimits.GhostGraceMs + 1000;
        var removed = await pump.GarbageCollectAsync(gcNow, 300_000);
        Assert.True(removed >= 2, $"expected ghost directory entries to be removed, got {removed}");
        Assert.Empty(await directory.ScanAsync(256));
        sink.Clear();
        var idle = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 128, NowMs = gcNow + 1000 });
        Assert.Equal(0, idle.Scanned);
        Assert.Empty(idle.Sources);
        Assert.Equal(0, sink.StateWrites());
    }
}
