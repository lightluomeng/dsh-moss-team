using System.Text;
using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamOutboxTests
{
    private sealed class TestOutboxReader : IOutboxCommittedReader
    {
        private readonly Dictionary<string, OutboxSourceCommittedSnapshot> _snapshots = new(StringComparer.Ordinal);
        public void Set(OutboxSourceCommittedSnapshot snapshot) => _snapshots[snapshot.SourceGrainKey] = snapshot;
        public Task<OutboxSourceCommittedSnapshot?> ReadAsync(string sourceGrainKey) => Task.FromResult(_snapshots.TryGetValue(sourceGrainKey, out var snapshot) ? snapshot : null);
    }

    private static async Task<(HostHandle Host, ITeamGrain Team)> StartAsync(TestWorkspace ws, string root)
    {
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        return (host, host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")));
    }

    private static async Task<OutboxContractException> ExpectOutboxAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected OutboxContractException '{code}' but action succeeded");
        var contract = OutboxContractErrors.Find(caught);
        Assert.True(contract is not null, $"expected '{code}', got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, contract!.Code);
        return contract;
    }

    private static List<OutboxDeliveryReceipt> ReceiptsFor(OutboxBatch batch, long startFeedSeq = 1) =>
        batch.Entries.Select((e, i) => new OutboxDeliveryReceipt { EventId = e.EventId, LocalSeq = e.LocalSeq, FeedSeq = startFeedSeq + i, PayloadHash = e.PayloadHash }).ToList();

    private static void AssertEnvelope(OutboxEnvelope envelope, string sourceKey, string streamId, string eventType, ulong seq)
    {
        Assert.Equal(sourceKey, envelope.SourceGrainKey);
        Assert.Equal(streamId, envelope.StreamId);
        Assert.Equal(seq, envelope.LocalSeq);
        Assert.Equal(eventType, envelope.EventType);
        Assert.Equal(1, envelope.TypeVersion);
        Assert.StartsWith("evt-", envelope.EventId);
        Assert.True(envelope.OccurredAtMs > 0);
        Assert.Equal("system", envelope.ActorKind);
        Assert.Equal("system", envelope.ActorSessionId);
        Assert.Null(envelope.ActorMemberId);
        Assert.Equal(envelope.PayloadHash, OutboxCanonicalizer.PayloadHash(envelope.PayloadJson));
        Assert.Equal(envelope.PayloadJson, OutboxCanonicalizer.CanonicalizeObject(JsonSerializer.Deserialize<Dictionary<string, object?>>(envelope.PayloadJson)));
        TeamOutbox.ValidatePayload(envelope.EventType, envelope.PayloadJson);
        Assert.True(OutboxCanonicalizer.EnvelopeBytes(envelope) <= TeamOutboxLimits.MaxEnvelopeBytes);
        Assert.True(Encoding.UTF8.GetByteCount(envelope.PayloadJson) <= TeamOutboxLimits.MaxPayloadBytes);
    }

    [Fact]
    public async Task Directory_validates_real_team_and_member_sources_and_preserves_order_and_ghost_cleanup()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var directory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
        await directory.EnsureRegisteredAsync("team/team1", "team");
        await directory.EnsureRegisteredAsync("team/team1/member/m1", "member:m1");
        await directory.EnsureRegisteredAsync("team/team1/board", "board");
        await directory.EnsureRegisteredAsync("team/team1/discussion", "discussion:team1");
        await directory.EnsureRegisteredAsync("team/team1/task/t1", "task:t1");
        await directory.EnsureRegisteredAsync("team/team1/task/t1/comments", "task:t1");
        await directory.EnsureRegisteredAsync("team/team1/member/m-ghost", "member:m-ghost");
        var listed = await directory.ScanAsync(256);
        Assert.Contains(listed, e => e.SourceGrainKey == "team/team1" && e.StreamId == "team" && e.TeamId == "team1");
        Assert.Contains(listed, e => e.SourceGrainKey == "team/team1/member/m1" && e.StreamId == "member:m1" && e.TeamId == "team1");
        Assert.Contains(listed, e => e.SourceGrainKey == "team/team1/task/t1/comments" && e.StreamId == "task:t1");
        var ordered = listed.OrderBy(e => e.RegisteredAtMs).ThenBy(e => e.SourceGrainKey, StringComparer.Ordinal).ThenBy(e => e.StreamId, StringComparer.Ordinal).Select(e => (e.SourceGrainKey, e.StreamId)).ToList();
        Assert.Equal(ordered, listed.Select(e => (e.SourceGrainKey, e.StreamId)).ToList());
        var firstTeam = listed.First(e => e.SourceGrainKey == "team/team1" && e.StreamId == "team");
        await Task.Delay(5);
        await directory.EnsureRegisteredAsync("team/team1", "team");
        var secondTeam = (await directory.ScanAsync(256)).First(e => e.SourceGrainKey == "team/team1" && e.StreamId == "team");
        Assert.Equal(firstTeam.RegisteredAtMs, secondTeam.RegisteredAtMs);
        Assert.True(secondTeam.UpdatedAtMs >= firstTeam.UpdatedAtMs);
        var invalid = new[]
        {
            ("team/team1/team", "team"),
            ("team/team1/member/m1", "member:m2"),
            ("team/team1/member/m1", "team"),
            ("team/team1/member/", "member:"),
            ("team/team1/member/bad id", "member:bad id"),
            ("team/team1/member/..", "member:.."),
            ("team/team1/member/m1/extra", "member:m1"),
            ("team/team1/unknown", "unknown"),
            ("team/team1", "board"),
            ("team/team2", "team"),
            ("team/team1/board", "task:t1"),
            ("team/team1/task/t1", "task:t2"),
            ("team/team1/discussion", "discussion:team2"),
            ("team/team1/outbox-directory", "outbox-directory"),
            ("team/team1/task/", "task:"),
        };
        foreach (var (key, stream) in invalid)
            await ExpectOutboxAsync(() => directory.EnsureRegisteredAsync(key, stream), OutboxErrorCodes.DirectoryInvalidRequest);
        await ExpectOutboxAsync(() => directory.ScanAsync(0), OutboxErrorCodes.DirectoryInvalidRequest);
        await ExpectOutboxAsync(() => directory.ScanAsync(257), OutboxErrorCodes.DirectoryInvalidRequest);
        var page = await directory.ScanAsync(2);
        Assert.Equal(2, page.Count);
        Assert.Equal(ordered.Take(2), page.Select(e => (e.SourceGrainKey, e.StreamId)).ToList());
        await directory.UnregisterBestEffortAsync("team/team1/member/m-ghost", "member:m-ghost");
        await directory.UnregisterBestEffortAsync("team/team1/member/m-ghost", "member:m-ghost");
        Assert.DoesNotContain(await directory.ScanAsync(256), e => e.SourceGrainKey == "team/team1/member/m-ghost");
    }

    [Fact]
    public async Task Team_and_member_mutations_emit_registered_events_through_unified_outbox_source()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var team = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
        await team.BindLeaderAsync("sess-outbox-leader");
        await team.InitializeAsync("Team Outbox Renamed");
        var teamSnapshot = await team.ReadCommittedOutboxSnapshotAsync();
        Assert.Equal("team/team1", teamSnapshot.SourceGrainKey);
        Assert.Equal("team", teamSnapshot.StreamId);
        Assert.True(teamSnapshot.Entries.Count >= 3);
        Assert.Equal(teamSnapshot.Entries.Count, teamSnapshot.Entries.Select(e => e.LocalSeq).Distinct().Count());
        for (var i = 0; i < teamSnapshot.Entries.Count; i++)
            AssertEnvelope(teamSnapshot.Entries[i], "team/team1", "team", teamSnapshot.Entries[i].EventType, (ulong)(i + 1));
        Assert.Contains(teamSnapshot.Entries, e => e.EventType == "team.created");
        Assert.Contains(teamSnapshot.Entries, e => e.EventType == "team.leader.changed");
        Assert.Contains(teamSnapshot.Entries, e => e.EventType == "team.renamed" && e.PayloadJson.Contains("Team Outbox Renamed", StringComparison.Ordinal));
        var teamState = await team.GetStateAsync();
        Assert.Equal(teamSnapshot.Entries.Count, teamState.Outbox.Count);
        Assert.Equal(teamSnapshot.Generation, teamState.OutboxGeneration);
        Assert.Equal(teamSnapshot.OutboxBytes, teamState.OutboxBytes);

        var memberKey = TeamKeys.MemberKey("team1", "m-outbox-1");
        var member = host.Grains.GetGrain<IMemberGrain>(memberKey);
        await member.BindAsync("m-outbox-1", "Outbox Member", "sess-m1");
        await member.RenameAsync("m-outbox-1", "Outbox Renamed", null);
        await member.ChangeRoleAsync("m-outbox-1", "reviewer", null);
        await member.BindSessionAsync("m-outbox-1", "sess-m2", "desc", null);
        await member.UnbindSessionAsync("m-outbox-1", "sess-m2", null);
        await member.RenameAsync("m-outbox-1", "Outbox Renamed Two", null);
        await member.ArchiveAsync("m-outbox-1", null);
        var memberSnapshot = await member.ReadCommittedOutboxSnapshotAsync();
        var expectedTypes = new[] { "member.added", "member.session.bound", "member.renamed", "member.role.changed", "member.session.bound", "member.session.unbound", "member.renamed", "member.archived" };
        Assert.Equal(expectedTypes, memberSnapshot.Entries.Select(e => e.EventType).ToArray());
        Assert.Equal("team/team1/member/m-outbox-1", memberSnapshot.SourceGrainKey);
        Assert.Equal("member:m-outbox-1", memberSnapshot.StreamId);
        for (var i = 0; i < memberSnapshot.Entries.Count; i++)
            AssertEnvelope(memberSnapshot.Entries[i], "team/team1/member/m-outbox-1", "member:m-outbox-1", expectedTypes[i], (ulong)(i + 1));
        using (var added = JsonDocument.Parse(memberSnapshot.Entries[0].PayloadJson))
        {
            Assert.Equal("m-outbox-1", added.RootElement.GetProperty("memberId").GetString());
            Assert.Equal("Outbox Member", added.RootElement.GetProperty("name").GetString());
            Assert.Equal("member", added.RootElement.GetProperty("role").GetString());
            Assert.Equal("active", added.RootElement.GetProperty("status").GetString());
        }
        using (var role = JsonDocument.Parse(memberSnapshot.Entries[3].PayloadJson))
        {
            Assert.Equal("reviewer", role.RootElement.GetProperty("role").GetString());
            Assert.Equal("member", role.RootElement.GetProperty("previousRole").GetString());
        }
        using (var renamed = JsonDocument.Parse(memberSnapshot.Entries[6].PayloadJson))
        {
            Assert.Equal("Outbox Renamed Two", renamed.RootElement.GetProperty("name").GetString());
            Assert.Equal("Outbox Renamed", renamed.RootElement.GetProperty("previousName").GetString());
        }
        var memberState = await member.GetAsync();
        Assert.Equal(memberSnapshot.Entries.Count, memberState.Outbox.Count);
        Assert.Equal(memberSnapshot.Generation, memberState.OutboxGeneration);
        Assert.Equal(memberSnapshot.NextLocalSeq, memberState.NextLocalSeq);
        Assert.Equal(memberSnapshot.OutboxBytes, memberState.OutboxBytes);
        var directory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
        var entries = await directory.ScanAsync(256);
        Assert.Contains(entries, e => e.SourceGrainKey == "team/team1" && e.StreamId == "team");
        Assert.Contains(entries, e => e.SourceGrainKey == memberKey && e.StreamId == "member:m-outbox-1");
        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var reader = new TestOutboxReader();
        reader.Set(teamSnapshot);
        registry.Reader = reader;
        var teamBatch = await team.TakeOutboxSnapshotAsync("lease-team-prefix", 1, TeamOutboxLimits.DefaultMaxBytes);
        var firstTeamEvent = Assert.Single(teamBatch.Entries);
        Assert.Equal(teamSnapshot.Entries[0].EventId, firstTeamEvent.EventId);
        Assert.Equal("team/team1", teamBatch.SourceGrainKey);
        Assert.Equal("team", teamBatch.StreamId);
        var teamAck = await team.AckOutboxAsync(teamBatch.BatchId, ReceiptsFor(teamBatch), new List<string> { firstTeamEvent.PayloadHash }, teamBatch.Generation, "lease-team-prefix");
        Assert.Equal("acked", teamAck.Status);
        Assert.Equal(teamSnapshot.Entries.Count - 1, teamAck.RemainingCount);
        var teamAfterAck = await team.ReadCommittedOutboxSnapshotAsync();
        Assert.Equal(teamSnapshot.Entries.Skip(1).Select(e => e.EventId), teamAfterAck.Entries.Select(e => e.EventId));
        Assert.Equal(teamSnapshot.Generation + 1, teamAfterAck.Generation);
    }

    [Fact]
    public async Task Outbox_take_ack_prefix_tail_recent_ack_lease_restart_and_p0_neutral()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var first = await HostHandle.StartAsync(ws, teams);
        try
        {
            await first.WaitReadyAsync();
            var registry = first.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
            Assert.Null(registry.Reader);
            var member = first.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "m-tail"));
            await member.BindAsync("m-tail", "Tail Member", "sess-tail-1");
            await member.RenameAsync("m-tail", "Tail Renamed", null);
            var noReaderMember = await ExpectOutboxAsync(() => member.TakeOutboxSnapshotAsync("lease-no-reader", 10, TeamOutboxLimits.DefaultMaxBytes), OutboxErrorCodes.SnapshotRebuilding);
            Assert.True(noReaderMember.Retryable);
            var noReaderTeam = await ExpectOutboxAsync(() => first.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).TakeOutboxSnapshotAsync("lease-no-reader-team", 10, TeamOutboxLimits.DefaultMaxBytes), OutboxErrorCodes.SnapshotRebuilding);
            Assert.True(noReaderTeam.Retryable);
            var beforeNoReader = await member.GetAsync();
            Assert.Equal(3, beforeNoReader.Outbox.Count);
            Assert.Equal(2UL, beforeNoReader.OutboxGeneration);
            var reader = new TestOutboxReader();
            reader.Set(await member.ReadCommittedOutboxSnapshotAsync());
            registry.Reader = reader;
            var batch = await member.TakeOutboxSnapshotAsync("lease-tail-1", 2, TeamOutboxLimits.DefaultMaxBytes);
            Assert.False(batch.IsEmpty);
            Assert.Equal(new ulong[] { 1, 2 }, batch.Entries.Select(e => e.LocalSeq).ToArray());
            Assert.Equal(2UL, batch.Generation);
            await member.ChangeRoleAsync("m-tail", "reviewer", null);
            var tailState = await member.GetAsync();
            Assert.Equal(4, tailState.Outbox.Count);
            Assert.Equal(3UL, tailState.OutboxGeneration);
            var receipts = ReceiptsFor(batch);
            var hashes = batch.Entries.Select(e => e.PayloadHash).ToList();
            await ExpectOutboxAsync(() => member.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, null), OutboxErrorCodes.LeaseMismatch);
            await ExpectOutboxAsync(() => member.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "other-lease"), OutboxErrorCodes.LeaseMismatch);
            await ExpectOutboxAsync(() => member.AckOutboxAsync(batch.BatchId, receipts.Take(1).ToList(), hashes.Take(1).ToList(), batch.Generation, "lease-tail-1"), OutboxErrorCodes.BatchIncomplete);
            await ExpectOutboxAsync(() => member.AckOutboxAsync(batch.BatchId, receipts, hashes.Select((h, i) => i == 0 ? new string('0', 64) : h).ToList(), batch.Generation, "lease-tail-1"), OutboxErrorCodes.PayloadHashMismatch);
            await ExpectOutboxAsync(() => member.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation + 1, "lease-tail-1"), OutboxErrorCodes.SnapshotGenerationInvalid);
            var untouched = await member.GetAsync();
            Assert.Equal(4, untouched.Outbox.Count);
            Assert.Equal(3UL, untouched.OutboxGeneration);
            var acked = await member.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "lease-tail-1");
            Assert.Equal("acked", acked.Status);
            Assert.Equal(2, acked.AckedCount);
            Assert.Equal(2, acked.RemainingCount);
            Assert.Equal(2UL, acked.AckedThroughLocalSeq);
            Assert.False(acked.OutboxEmpty);
            Assert.Equal(4UL, acked.AckedGeneration);
            var afterPrefix = await member.ReadCommittedOutboxSnapshotAsync();
            Assert.Equal(new ulong[] { 3, 4 }, afterPrefix.Entries.Select(e => e.LocalSeq).ToArray());
            Assert.Equal(new[] { "member.renamed", "member.role.changed" }, afterPrefix.Entries.Select(e => e.EventType).ToArray());
            Assert.Equal(4UL, afterPrefix.Generation);
            Assert.Equal(5UL, afterPrefix.NextLocalSeq);
            Assert.Equal(afterPrefix.Entries.Sum(e => OutboxCanonicalizer.EnvelopeBytes(e)), afterPrefix.OutboxBytes);
            Assert.Single(afterPrefix.RecentAckedBatches);
            Assert.Equal(batch.BatchId, afterPrefix.RecentAckedBatches[0].BatchId);
            var replay = await member.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "lease-tail-1");
            Assert.Equal("already_acked", replay.Status);
            Assert.Equal(0, replay.AckedCount);
            Assert.Equal(2, replay.RemainingCount);
            Assert.False(replay.OutboxEmpty);
            Assert.Equal(4UL, replay.AckedGeneration);
            var afterReplay = await member.ReadCommittedOutboxSnapshotAsync();
            Assert.Equal(afterPrefix.Entries.Select(e => e.LocalSeq), afterReplay.Entries.Select(e => e.LocalSeq));
            Assert.Equal(afterPrefix.Generation, afterReplay.Generation);
            reader.Set(afterReplay);
            var second = await member.TakeOutboxSnapshotAsync("lease-tail-2", 10, TeamOutboxLimits.DefaultMaxBytes);
            Assert.Equal(new ulong[] { 3, 4 }, second.Entries.Select(e => e.LocalSeq).ToArray());
            Assert.Equal(4UL, second.Generation);
            var secondReceipts = ReceiptsFor(second);
            var secondHashes = second.Entries.Select(e => e.PayloadHash).ToList();
            await ExpectOutboxAsync(() => member.AckOutboxAsync(second.BatchId, secondReceipts, secondHashes, second.Generation, "wrong-tail-lease"), OutboxErrorCodes.LeaseMismatch);
            var finalAck = await member.AckOutboxAsync(second.BatchId, secondReceipts, secondHashes, second.Generation, "lease-tail-2");
            Assert.True(finalAck.OutboxEmpty);
            Assert.Equal(0, finalAck.RemainingCount);
            Assert.Equal(5UL, finalAck.AckedGeneration);
            var drained = await member.ReadCommittedOutboxSnapshotAsync();
            Assert.Empty(drained.Entries);
            Assert.Equal(0, drained.OutboxBytes);
            Assert.Equal(5UL, drained.Generation);
            Assert.Equal(5UL, drained.NextLocalSeq);
            Assert.Equal(2, drained.RecentAckedBatches.Count);
            var oldReplayAfterTail = await member.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "lease-tail-1");
            Assert.Equal("already_acked", oldReplayAfterTail.Status);
        }
        finally { await first.StopAsync(); }
        await using var secondHost = await HostHandle.StartAsync(ws, teams);
        await secondHost.WaitReadyAsync();
        var member2 = secondHost.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "m-tail"));
        var afterRestart = await member2.ReadCommittedOutboxSnapshotAsync();
        Assert.Empty(afterRestart.Entries);
        Assert.Equal(5UL, afterRestart.Generation);
        Assert.Equal(5UL, afterRestart.NextLocalSeq);
        Assert.Equal(2, afterRestart.RecentAckedBatches.Count);
        await ExpectOutboxAsync(() => member2.TakeOutboxSnapshotAsync("lease-after-restart", 10, TeamOutboxLimits.DefaultMaxBytes), OutboxErrorCodes.SnapshotRebuilding);
        var registry2 = secondHost.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var reader2 = new TestOutboxReader();
        reader2.Set(await member2.ReadCommittedOutboxSnapshotAsync());
        registry2.Reader = reader2;
        var empty = await member2.TakeOutboxSnapshotAsync("lease-empty", 10, TeamOutboxLimits.DefaultMaxBytes);
        Assert.True(empty.IsEmpty);
        Assert.Equal("", empty.BatchId);
        Assert.Equal(5UL, empty.Generation);
        await member2.RenameAsync("m-tail", "After Restart", null);
        var afterAppend = await member2.ReadCommittedOutboxSnapshotAsync();
        var newEvent = Assert.Single(afterAppend.Entries);
        AssertEnvelope(newEvent, "team/team1/member/m-tail", "member:m-tail", "member.renamed", 5);
        Assert.Equal(6UL, afterAppend.NextLocalSeq);
        Assert.Equal(6UL, afterAppend.Generation);
    }

    [Fact]
    public async Task Outbox_backpressure_directory_failure_and_invalid_payloads_leave_state_untouched()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var reader = new TestOutboxReader();
        registry.Reader = reader;
        TeamOutboxTestHooks.Reset();
        OutboxDirectoryTestHooks.BeforeEnsure = null;
        try
        {
            var memberKey = TeamKeys.MemberKey("team1", "m-bp");
            var limits = TeamOutboxTestHooks.Limit(memberKey);
            limits.MaxEvents = 2;
            var member = host.Grains.GetGrain<IMemberGrain>(memberKey);
            await member.BindAsync("m-bp", "BP One", "sess-bp");
            var before = await member.GetAsync();
            Assert.Equal(2, before.Outbox.Count);
            Assert.Equal(1UL, before.OutboxGeneration);
            Assert.Equal(3UL, before.NextLocalSeq);
            var backpressure = await ExpectOutboxAsync(() => member.RenameAsync("m-bp", "BP Two", null), OutboxErrorCodes.Backpressure);
            Assert.True(backpressure.Retryable);
            Assert.Equal(1000, backpressure.RetryAfterMs);
            Assert.Contains("retryable=true", backpressure.Message, StringComparison.Ordinal);
            var afterReject = await member.GetAsync();
            Assert.Equal("BP One", afterReject.Name);
            Assert.Equal(1, afterReject.Rev);
            Assert.Equal(2, afterReject.Outbox.Count);
            Assert.Equal(1UL, afterReject.OutboxGeneration);
            Assert.Equal(3UL, afterReject.NextLocalSeq);
            Assert.Equal(before.OutboxBytes, afterReject.OutboxBytes);
            reader.Set(await member.ReadCommittedOutboxSnapshotAsync());
            var batch = await member.TakeOutboxSnapshotAsync("lease-bp", 2, TeamOutboxLimits.DefaultMaxBytes);
            var ack = await member.AckOutboxAsync(batch.BatchId, ReceiptsFor(batch), batch.Entries.Select(e => e.PayloadHash).ToList(), batch.Generation, "lease-bp");
            Assert.True(ack.OutboxEmpty);
            await member.RenameAsync("m-bp", "BP Two", null);
            var afterRelease = await member.GetAsync();
            Assert.Equal("BP Two", afterRelease.Name);
            Assert.Equal(2, afterRelease.Rev);
            var kept = Assert.Single(afterRelease.Outbox);
            Assert.Equal("member.renamed", kept.EventType);
            Assert.Equal(3UL, kept.LocalSeq);
            Assert.Equal(4UL, afterRelease.NextLocalSeq);
            Assert.Equal(3UL, afterRelease.OutboxGeneration);
            limits.MaxEvents = null;

            var byteKey = TeamKeys.MemberKey("team1", "m-bp-bytes");
            var byteLimits = TeamOutboxTestHooks.Limit(byteKey);
            byteLimits.MaxBytes = 200;
            var byteMember = host.Grains.GetGrain<IMemberGrain>(byteKey);
            var byteReject = await ExpectOutboxAsync(() => byteMember.BindAsync("m-bp-bytes", "Too Big", "sess-big"), OutboxErrorCodes.Backpressure);
            Assert.True(byteReject.Retryable);
            var byteAfter = await byteMember.GetAsync();
            Assert.True(string.IsNullOrEmpty(byteAfter.MemberId));
            Assert.Equal(0, byteAfter.Rev);
            Assert.Empty(byteAfter.Outbox);
            Assert.Equal(0UL, byteAfter.OutboxGeneration);
            Assert.Equal(1UL, byteAfter.NextLocalSeq);
            Assert.Equal(0, byteAfter.OutboxBytes);
            var directory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
            Assert.Contains(await directory.ScanAsync(256), e => e.SourceGrainKey == byteKey && e.StreamId == "member:m-bp-bytes");
            byteLimits.MaxBytes = null;
            await byteMember.BindAsync("m-bp-bytes", "Fits Now", "sess-big");
            var byteOk = await byteMember.GetAsync();
            Assert.Equal("Fits Now", byteOk.Name);
            Assert.Equal(2, byteOk.Outbox.Count);

            var team = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
            var teamBeforeBp = await team.GetStateAsync();
            var teamLimits = TeamOutboxTestHooks.Limit("team/team1");
            teamLimits.MaxBytes = 200;
            var teamBp = await ExpectOutboxAsync(() => team.BindLeaderAsync("sess-team-bp"), OutboxErrorCodes.Backpressure);
            Assert.True(teamBp.Retryable);
            var teamAfterBp = await team.GetStateAsync();
            Assert.Equal(teamBeforeBp.LeaderSessionId, teamAfterBp.LeaderSessionId);
            Assert.Equal(teamBeforeBp.LeaderEpoch, teamAfterBp.LeaderEpoch);
            Assert.Equal(teamBeforeBp.AuthoritySeq, teamAfterBp.AuthoritySeq);
            Assert.Equal(teamBeforeBp.Outbox.Count, teamAfterBp.Outbox.Count);
            Assert.Equal(teamBeforeBp.OutboxGeneration, teamAfterBp.OutboxGeneration);
            Assert.Equal(teamBeforeBp.OutboxBytes, teamAfterBp.OutboxBytes);
            teamLimits.MaxBytes = null;

            var failMemberKey = TeamKeys.MemberKey("team1", "m-dir-fail");
            var failMember = host.Grains.GetGrain<IMemberGrain>(failMemberKey);
            await failMember.BindAsync("m-dir-fail", "Dir Fail", "sess-dir");
            var memberBefore = await failMember.GetAsync();
            var teamBefore = await team.GetStateAsync();
            OutboxDirectoryTestHooks.BeforeEnsure = (_, _) => throw new InvalidOperationException("injected team/member directory failure");
            var memberDir = await ExpectOutboxAsync(() => failMember.RenameAsync("m-dir-fail", "Should Not Apply", null), "directory_unavailable");
            Assert.True(memberDir.Retryable);
            Assert.Equal(1000, memberDir.RetryAfterMs);
            var memberAfter = await failMember.GetAsync();
            Assert.Equal("Dir Fail", memberAfter.Name);
            Assert.Equal(memberBefore.Rev, memberAfter.Rev);
            Assert.Equal(memberBefore.Outbox.Count, memberAfter.Outbox.Count);
            Assert.Equal(memberBefore.OutboxGeneration, memberAfter.OutboxGeneration);
            Assert.Equal(memberBefore.OutboxBytes, memberAfter.OutboxBytes);
            var teamDir = await ExpectOutboxAsync(() => team.BindLeaderAsync("sess-dir-fail"), "directory_unavailable");
            Assert.True(teamDir.Retryable);
            var teamAfter = await team.GetStateAsync();
            Assert.Equal(teamBefore.LeaderSessionId, teamAfter.LeaderSessionId);
            Assert.Equal(teamBefore.LeaderEpoch, teamAfter.LeaderEpoch);
            Assert.Equal(teamBefore.AuthoritySeq, teamAfter.AuthoritySeq);
            Assert.Equal(teamBefore.Outbox.Count, teamAfter.Outbox.Count);
            Assert.Equal(teamBefore.OutboxGeneration, teamAfter.OutboxGeneration);
            Assert.Equal(teamBefore.OutboxBytes, teamAfter.OutboxBytes);
            OutboxDirectoryTestHooks.BeforeEnsure = null;
        }
        finally
        {
            OutboxDirectoryTestHooks.BeforeEnsure = null;
            TeamOutboxTestHooks.Reset();
        }
        var unregistered = Assert.Throws<OutboxContractException>(() => TeamOutbox.PlanAppend(Array.Empty<OutboxEnvelope>(), 0, 1, 0, TeamOutboxLimits.DefaultMaxEvents, TeamOutboxLimits.DefaultMaxBytes, "team/team1/member/m-bad", "member:m-bad", new[] { new TeamOutboxDraft { EventType = "team.unregistered", PayloadJson = "{}" } }, 1));
        Assert.Equal(OutboxErrorCodes.EventTypeUnregistered, unregistered.Code);
        var malformed = Assert.Throws<OutboxContractException>(() => TeamOutbox.PlanAppend(Array.Empty<OutboxEnvelope>(), 0, 1, 0, TeamOutboxLimits.DefaultMaxEvents, TeamOutboxLimits.DefaultMaxBytes, "team/team1/member/m-bad", "member:m-bad", new[] { new TeamOutboxDraft { EventType = "member.renamed", PayloadJson = "{\"memberId\":\"m-bad\"}" } }, 1));
        Assert.Equal(OutboxErrorCodes.PayloadNotCanonical, malformed.Code);
    }

    [Fact]
    public async Task Team_member_transaction_registers_team_before_member_and_rolls_back_both_on_member_failure()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        TeamOutboxTestHooks.Reset();
        OutboxDirectoryTestHooks.BeforeEnsure = null;
        try
        {
            var team = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
            await team.BindLeaderAsync("sess-transaction-leader");
            var bound = await team.GetStateAsync();
            var epoch = bound.LeaderEpoch;
            var memberKey = TeamKeys.MemberKey("team1", "m-team-bp");
            var member = host.Grains.GetGrain<IMemberGrain>(memberKey);
            var teamBefore = await team.GetStateAsync();
            var limits = TeamOutboxTestHooks.Limit(memberKey);
            limits.MaxEvents = 1;
            limits.MaxBytes = 200;
            var backpressure = await ExpectOutboxAsync(() => team.UpsertMemberAsync("m-team-bp", "Transaction BP", "member", "sess-team-bp", null, null, epoch), OutboxErrorCodes.Backpressure);
            Assert.True(backpressure.Retryable);
            var teamAfterBp = await team.GetStateAsync();
            Assert.Equal(teamBefore.RosterRevision, teamAfterBp.RosterRevision);
            Assert.Equal(teamBefore.AuthoritySeq, teamAfterBp.AuthoritySeq);
            Assert.False(teamAfterBp.MemberIndex.ContainsKey("m-team-bp"));
            Assert.Equal(teamBefore.Outbox.Count, teamAfterBp.Outbox.Count);
            var memberAfterBp = await member.GetAsync();
            Assert.True(string.IsNullOrEmpty(memberAfterBp.MemberId));
            Assert.Equal(0, memberAfterBp.Rev);
            Assert.Empty(memberAfterBp.Outbox);
            Assert.Equal(0UL, memberAfterBp.OutboxGeneration);
            limits.MaxEvents = null;
            limits.MaxBytes = null;

            var dirMemberKey = TeamKeys.MemberKey("team1", "m-team-dir");
            OutboxDirectoryTestHooks.BeforeEnsure = (source, _) =>
            {
                if (source == dirMemberKey) throw new InvalidOperationException("injected member directory failure");
                return Task.CompletedTask;
            };
            var teamBeforeDir = await team.GetStateAsync();
            var dirFailure = await ExpectOutboxAsync(() => team.UpsertMemberAsync("m-team-dir", "Transaction Dir", "member", "sess-team-dir", null, null, epoch), "directory_unavailable");
            Assert.True(dirFailure.Retryable);
            var teamAfterDir = await team.GetStateAsync();
            Assert.Equal(teamBeforeDir.RosterRevision, teamAfterDir.RosterRevision);
            Assert.False(teamAfterDir.MemberIndex.ContainsKey("m-team-dir"));
            var dirMember = host.Grains.GetGrain<IMemberGrain>(dirMemberKey);
            Assert.True(string.IsNullOrEmpty((await dirMember.GetAsync()).MemberId));
            Assert.Empty((await dirMember.GetAsync()).Outbox);
            OutboxDirectoryTestHooks.BeforeEnsure = null;

            var calls = new List<(string Source, string Stream)>();
            OutboxDirectoryTestHooks.BeforeEnsure = (source, stream) => { calls.Add((source, stream)); return Task.CompletedTask; };
            await team.UpsertMemberAsync("m-team-ok", "Transaction OK", "member", "sess-team-ok", null, null, epoch);
            OutboxDirectoryTestHooks.BeforeEnsure = null;
            Assert.Equal(new[] { ("team/team1", "team"), ("team/team1/member/m-team-ok", "member:m-team-ok") }, calls);
            var teamAfterOk = await team.GetStateAsync();
            Assert.True(teamAfterOk.MemberIndex.ContainsKey("m-team-ok"));
            var okMember = host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "m-team-ok"));
            var snapshot = await okMember.ReadCommittedOutboxSnapshotAsync();
            Assert.Equal(new[] { "member.added" }, snapshot.Entries.Select(e => e.EventType).ToArray());
            Assert.Equal("team/team1/member/m-team-ok", snapshot.SourceGrainKey);
            Assert.Equal("member:m-team-ok", snapshot.StreamId);
            Assert.Equal(1UL, snapshot.Generation);
        }
        finally
        {
            OutboxDirectoryTestHooks.BeforeEnsure = null;
            TeamOutboxTestHooks.Reset();
        }
    }
}
