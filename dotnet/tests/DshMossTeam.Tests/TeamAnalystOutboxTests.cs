using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamAnalystOutboxTests
{
    private static readonly string[] ExpectedRoles = ["leader", "member", "reviewer", "analyst"];

    private sealed class TestOutboxReader : IOutboxCommittedReader
    {
        private readonly Dictionary<string, OutboxSourceCommittedSnapshot> _snapshots = new(StringComparer.Ordinal);
        public void Set(OutboxSourceCommittedSnapshot snapshot) => _snapshots[snapshot.SourceGrainKey] = snapshot;
        public Task<OutboxSourceCommittedSnapshot?> ReadAsync(string sourceGrainKey) => Task.FromResult(_snapshots.TryGetValue(sourceGrainKey, out var snapshot) ? snapshot : null);
    }

    private static string ContractPath(params string[] parts)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(new[] { dir.FullName, "contracts" }.Concat(parts).ToArray());
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        throw new FileNotFoundException("contract not found: " + string.Join("/", parts));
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

    private static async Task ExpectTeamCodeAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected TeamCommandException '{code}' but action succeeded");
        var command = TeamCommandErrors.Find(caught);
        Assert.True(command is not null, $"expected TeamCommandException '{code}', got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, command!.Code);
    }

    private static List<OutboxDeliveryReceipt> ReceiptsFor(OutboxBatch batch) =>
        batch.Entries.Select((e, i) => new OutboxDeliveryReceipt { EventId = e.EventId, LocalSeq = e.LocalSeq, FeedSeq = 1 + i, PayloadHash = e.PayloadHash }).ToList();

    private static void AssertClosedMemberEnvelope(OutboxEnvelope envelope, string sourceKey, string streamId, string eventType, ulong seq)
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
        TeamOutbox.ValidatePayload(eventType, envelope.PayloadJson);
        using var doc = JsonDocument.Parse(envelope.PayloadJson);
        var schemaPath = ContractPath("events", "v1", "payloads", eventType + ".schema.json");
        using var schema = JsonDocument.Parse(File.ReadAllText(schemaPath));
        var allowed = schema.RootElement.GetProperty("properties").EnumerateObject().Select(p => p.Name).ToHashSet(StringComparer.Ordinal);
        var required = schema.RootElement.GetProperty("required").EnumerateArray().Select(x => x.GetString()!).ToArray();
        foreach (var property in doc.RootElement.EnumerateObject()) Assert.Contains(property.Name, allowed);
        foreach (var name in required) Assert.True(doc.RootElement.TryGetProperty(name, out _), $"{eventType} missing {name}");
        Assert.True(OutboxCanonicalizer.EnvelopeBytes(envelope) <= TeamOutboxLimits.MaxEnvelopeBytes);
    }

    [Fact]
    public void Contract_and_runtime_member_role_enums_match_s2_additive_four_roles_and_are_closed()
    {
        Assert.Equal(ExpectedRoles, TeamOutbox.MemberRoles);
        var registry = JsonDocument.Parse(File.ReadAllText(ContractPath("events", "v1", "registry.json")));
        var added = registry.RootElement.GetProperty("events").EnumerateArray().Single(e => e.GetProperty("type").GetString() == "member.added");
        var changed = registry.RootElement.GetProperty("events").EnumerateArray().Single(e => e.GetProperty("type").GetString() == "member.role.changed");
        foreach (var entry in new[] { added, changed })
        {
            Assert.Equal(1, entry.GetProperty("typeVersion").GetInt32());
            Assert.Equal("1.1.0", entry.GetProperty("payloadSchemaVersion").GetString());
            Assert.Equal(ExpectedRoles, entry.GetProperty("roleEnum").EnumerateArray().Select(x => x.GetString()!).ToArray());
            Assert.Equal("not-projected-v1", entry.GetProperty("auditProjection").GetProperty("status").GetString());
            Assert.False(entry.GetProperty("auditProjection").GetProperty("projectionReady").GetBoolean());
        }
        foreach (var eventType in new[] { "member.added", "member.role.changed" })
        {
            var schema = JsonDocument.Parse(File.ReadAllText(ContractPath("events", "v1", "payloads", eventType + ".schema.json")));
            Assert.Equal("1.1.0", schema.RootElement.GetProperty("x-moss-contract-version").GetString());
            Assert.False(schema.RootElement.GetProperty("additionalProperties").GetBoolean());
            Assert.Equal(ExpectedRoles, schema.RootElement.GetProperty("properties").GetProperty("role").GetProperty("enum").EnumerateArray().Select(x => x.GetString()!).ToArray());
            if (eventType == "member.role.changed")
            {
                var previous = schema.RootElement.GetProperty("properties").GetProperty("previousRole").GetProperty("anyOf");
                var priorEnum = previous.EnumerateArray().Single(x => x.TryGetProperty("enum", out _)).GetProperty("enum").EnumerateArray().Select(x => x.GetString()!).ToArray();
                Assert.Equal(ExpectedRoles, priorEnum);
                Assert.Contains(previous.EnumerateArray(), x => x.GetProperty("type").GetString() == "null");
            }
        }
        foreach (var role in ExpectedRoles)
        {
            Assert.True(TeamOutbox.ValidatePayload("member.added", TeamOutbox.MemberAdded("m-valid", "Valid Name", role, "active", "sess-1").PayloadJson).Length > 0);
            Assert.True(TeamOutbox.ValidatePayload("member.role.changed", TeamOutbox.MemberRoleChanged("m-valid", role, null).PayloadJson).Length > 0);
        }
        foreach (var invalid in new[] { "owner", "system", "developer", "guest", "", "LEADER" })
        {
            var addedBad = TeamOutbox.MemberAdded("m-bad", "Bad Role", invalid, "active");
            Assert.Throws<OutboxContractException>(() => TeamOutbox.ValidatePayload("member.added", addedBad.PayloadJson));
            var changedBad = TeamOutbox.MemberRoleChanged("m-bad", invalid, "member");
            Assert.Throws<OutboxContractException>(() => TeamOutbox.ValidatePayload("member.role.changed", changedBad.PayloadJson));
            var changedPreviousBad = TeamOutbox.MemberRoleChanged("m-bad", "analyst", invalid);
            Assert.Throws<OutboxContractException>(() => TeamOutbox.ValidatePayload("member.role.changed", changedPreviousBad.PayloadJson));
        }
        var badExtra = TeamOutbox.MemberAdded("m-bad", "Too Much", "analyst", "active").PayloadJson.Replace("}", ",\"owner\":\"x\"}");
        Assert.Throws<OutboxContractException>(() => TeamOutbox.ValidatePayload("member.added", badExtra));
        var badMissing = "{\"memberId\":\"m-bad\",\"role\":\"analyst\",\"status\":\"active\"}";
        Assert.Throws<OutboxContractException>(() => TeamOutbox.ValidatePayload("member.added", badMissing));
    }

    [Fact]
    public async Task Analyst_added_and_role_transitions_from_team_and_member_mutations_emit_closed_events_and_invalid_roles_leave_zero_state()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var (firstHost, team) = await StartAsync(ws, root);
        await using var host = firstHost;
        await team.BindLeaderAsync("sess-analyst-leader");
        var bound = await team.GetStateAsync();
        var epoch = bound.LeaderEpoch;
        var analystKey = TeamKeys.MemberKey("team1", "m-analyst-1");
        await team.UpsertMemberAsync("m-analyst-1", "Analyst One", "analyst", "sess-a1", "analyst-desc", null, epoch);
        await team.ChangeMemberRoleAsync("m-analyst-1", "member", null, epoch);
        await team.ChangeMemberRoleAsync("m-analyst-1", "analyst", null, epoch);
        await team.ChangeMemberRoleAsync("m-analyst-1", "reviewer", null, epoch);
        await team.ChangeMemberRoleAsync("m-analyst-1", "analyst", null, epoch);
        var beforeSameRole = await host.Grains.GetGrain<IMemberGrain>(analystKey).ReadCommittedOutboxSnapshotAsync();
        await team.ChangeMemberRoleAsync("m-analyst-1", "analyst", null, epoch);
        var afterSameRole = await host.Grains.GetGrain<IMemberGrain>(analystKey).ReadCommittedOutboxSnapshotAsync();
        Assert.Equal(beforeSameRole.Entries.Count, afterSameRole.Entries.Count);
        await team.RenameMemberAsync("m-analyst-1", "Analyst Renamed", null, epoch);
        await team.BindMemberSessionAsync("m-analyst-1", "sess-a2", "desc2", null, epoch);
        await team.UnbindMemberSessionAsync("m-analyst-1", "sess-a2", null, epoch);
        await team.ArchiveMemberAsync("m-analyst-1", null, epoch);
        var analystMember = host.Grains.GetGrain<IMemberGrain>(analystKey);
        var snapshot = await analystMember.ReadCommittedOutboxSnapshotAsync();
        var expectedTypes = new[]
        {
            "member.added", "member.role.changed", "member.role.changed", "member.role.changed", "member.role.changed",
            "member.renamed", "member.session.bound", "member.session.unbound", "member.archived"
        };
        Assert.Equal(expectedTypes, snapshot.Entries.Select(e => e.EventType).ToArray());
        for (var i = 0; i < snapshot.Entries.Count; i++)
            AssertClosedMemberEnvelope(snapshot.Entries[i], "team/team1/member/m-analyst-1", "member:m-analyst-1", expectedTypes[i], (ulong)(i + 1));
        using (var doc = JsonDocument.Parse(snapshot.Entries[0].PayloadJson))
        {
            Assert.Equal("analyst", doc.RootElement.GetProperty("role").GetString());
            Assert.Equal("active", doc.RootElement.GetProperty("status").GetString());
            Assert.Equal("sess-a1", doc.RootElement.GetProperty("sessionId").GetString());
        }
        var expectedTransitions = new[]
        {
            ("member", "analyst"), ("analyst", "member"), ("reviewer", "analyst"), ("analyst", "reviewer")
        };
        for (var i = 0; i < expectedTransitions.Length; i++)
        {
            using var doc = JsonDocument.Parse(snapshot.Entries[i + 1].PayloadJson);
            Assert.Equal(expectedTransitions[i].Item1, doc.RootElement.GetProperty("role").GetString());
            Assert.Equal(expectedTransitions[i].Item2, doc.RootElement.GetProperty("previousRole").GetString());
        }
        using (var doc = JsonDocument.Parse(snapshot.Entries[5].PayloadJson))
        {
            Assert.Equal("Analyst Renamed", doc.RootElement.GetProperty("name").GetString());
            Assert.Equal("Analyst One", doc.RootElement.GetProperty("previousName").GetString());
        }
        using (var doc = JsonDocument.Parse(snapshot.Entries[8].PayloadJson))
        {
            Assert.Equal("archived", doc.RootElement.GetProperty("status").GetString());
            Assert.Equal("m-analyst-1", doc.RootElement.GetProperty("memberId").GetString());
        }
        var analystState = await analystMember.GetAsync();
        Assert.Equal("archived", analystState.Status);
        Assert.Equal("analyst", analystState.Role);
        Assert.Equal(snapshot.Entries.Count, analystState.Outbox.Count);
        Assert.Equal(snapshot.Generation, analystState.OutboxGeneration);

        await team.UpsertMemberAsync("m-reviewer-1", "Reviewer One", "reviewer", "sess-r1", null, null, epoch);
        await team.ChangeMemberRoleAsync("m-reviewer-1", "analyst", null, epoch);
        var reviewerSnapshot = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "m-reviewer-1")).ReadCommittedOutboxSnapshotAsync();
        Assert.Equal(new[] { "member.added", "member.role.changed" }, reviewerSnapshot.Entries.Select(e => e.EventType).ToArray());
        AssertClosedMemberEnvelope(reviewerSnapshot.Entries[0], "team/team1/member/m-reviewer-1", "member:m-reviewer-1", "member.added", 1);
        AssertClosedMemberEnvelope(reviewerSnapshot.Entries[1], "team/team1/member/m-reviewer-1", "member:m-reviewer-1", "member.role.changed", 2);
        using (var doc = JsonDocument.Parse(reviewerSnapshot.Entries[0].PayloadJson)) Assert.Equal("reviewer", doc.RootElement.GetProperty("role").GetString());
        using (var doc = JsonDocument.Parse(reviewerSnapshot.Entries[1].PayloadJson))
        {
            Assert.Equal("analyst", doc.RootElement.GetProperty("role").GetString());
            Assert.Equal("reviewer", doc.RootElement.GetProperty("previousRole").GetString());
        }

        var directKey = TeamKeys.MemberKey("team1", "m-direct-analyst");
        var direct = host.Grains.GetGrain<IMemberGrain>(directKey);
        await direct.ApplyUpsertAsync("m-direct-analyst", "Direct Analyst", "analyst", "sess-d1", null, null);
        await direct.ChangeRoleAsync("m-direct-analyst", "member", null);
        await direct.ChangeRoleAsync("m-direct-analyst", "analyst", null);
        var directSnapshot = await direct.ReadCommittedOutboxSnapshotAsync();
        Assert.Equal(new[] { "member.added", "member.role.changed", "member.role.changed" }, directSnapshot.Entries.Select(e => e.EventType).ToArray());
        for (var i = 0; i < directSnapshot.Entries.Count; i++)
            AssertClosedMemberEnvelope(directSnapshot.Entries[i], "team/team1/member/m-direct-analyst", "member:m-direct-analyst", directSnapshot.Entries[i].EventType, (ulong)(i + 1));
        using (var doc = JsonDocument.Parse(directSnapshot.Entries[0].PayloadJson)) Assert.Equal("analyst", doc.RootElement.GetProperty("role").GetString());
        using (var doc = JsonDocument.Parse(directSnapshot.Entries[1].PayloadJson))
        {
            Assert.Equal("member", doc.RootElement.GetProperty("role").GetString());
            Assert.Equal("analyst", doc.RootElement.GetProperty("previousRole").GetString());
        }
        using (var doc = JsonDocument.Parse(directSnapshot.Entries[2].PayloadJson))
        {
            Assert.Equal("analyst", doc.RootElement.GetProperty("role").GetString());
            Assert.Equal("member", doc.RootElement.GetProperty("previousRole").GetString());
        }

        var teamBeforeBad = await team.GetStateAsync();
        var memberBeforeBad = await analystMember.GetAsync();
        foreach (var badRole in new[] { "owner", "system", "developer", "guest", "leader" })
        {
            await ExpectTeamCodeAsync(() => team.UpsertMemberAsync("m-bad-" + badRole, "Bad " + badRole, badRole, null, null, null, epoch), "invalid_member_role");
            await ExpectTeamCodeAsync(() => team.ChangeMemberRoleAsync("m-analyst-1", badRole, null, epoch), "invalid_member_role");
        }
        var teamAfterBad = await team.GetStateAsync();
        var memberAfterBad = await analystMember.GetAsync();
        Assert.Equal(teamBeforeBad.RosterRevision, teamAfterBad.RosterRevision);
        Assert.Equal(teamBeforeBad.AuthoritySeq, teamAfterBad.AuthoritySeq);
        Assert.Equal(teamBeforeBad.Outbox.Count, teamAfterBad.Outbox.Count);
        Assert.Equal(teamBeforeBad.MemberIndex.Keys.OrderBy(x => x), teamAfterBad.MemberIndex.Keys.OrderBy(x => x));
        Assert.Equal(memberBeforeBad.Rev, memberAfterBad.Rev);
        Assert.Equal(memberBeforeBad.Outbox.Count, memberAfterBad.Outbox.Count);
        Assert.Equal(memberBeforeBad.OutboxGeneration, memberAfterBad.OutboxGeneration);
        var directory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
        var entries = await directory.ScanAsync(256);
        Assert.Contains(entries, e => e.SourceGrainKey == "team/team1" && e.StreamId == "team");
        Assert.Contains(entries, e => e.SourceGrainKey == analystKey && e.StreamId == "member:m-analyst-1");
        Assert.DoesNotContain(entries, e => e.SourceGrainKey.Contains("m-bad-"));
    }

    [Fact]
    public async Task Analyst_backpressure_and_directory_failure_roll_back_and_ack_tail_restart_keeps_analyst_events()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var first = await HostHandle.StartAsync(ws, teams);
        try
        {
            await first.WaitReadyAsync();
            var team = first.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
            await team.BindLeaderAsync("sess-tail-leader");
            var epoch = (await team.GetStateAsync()).LeaderEpoch;
            var bpKey = TeamKeys.MemberKey("team1", "m-analyst-bp");
            var bpBefore = await team.GetStateAsync();
            var bpLimits = TeamOutboxTestHooks.Limit(bpKey);
            bpLimits.MaxBytes = 200;
            try
            {
                var bp = await ExpectOutboxAsync(() => team.UpsertMemberAsync("m-analyst-bp", "Analyst BP", "analyst", "sess-bp", null, null, epoch), OutboxErrorCodes.Backpressure);
                Assert.True(bp.Retryable);
                Assert.Equal(1000, bp.RetryAfterMs);
            }
            finally { bpLimits.MaxBytes = null; }
            var bpTeamAfter = await team.GetStateAsync();
            Assert.Equal(bpBefore.RosterRevision, bpTeamAfter.RosterRevision);
            Assert.False(bpTeamAfter.MemberIndex.ContainsKey("m-analyst-bp"));
            Assert.Equal(bpBefore.Outbox.Count, bpTeamAfter.Outbox.Count);
            var bpMember = first.Grains.GetGrain<IMemberGrain>(bpKey);
            Assert.True(string.IsNullOrEmpty((await bpMember.GetAsync()).MemberId));
            Assert.Empty((await bpMember.GetAsync()).Outbox);
            await team.UpsertMemberAsync("m-analyst-bp", "Analyst BP", "analyst", "sess-bp", null, null, epoch);
            var bpSnapshot = await bpMember.ReadCommittedOutboxSnapshotAsync();
            Assert.Equal(new[] { "member.added" }, bpSnapshot.Entries.Select(e => e.EventType).ToArray());
            using (var doc = JsonDocument.Parse(bpSnapshot.Entries[0].PayloadJson)) Assert.Equal("analyst", doc.RootElement.GetProperty("role").GetString());

            var dirKey = TeamKeys.MemberKey("team1", "m-analyst-dir");
            var dirBefore = await team.GetStateAsync();
            OutboxDirectoryTestHooks.BeforeEnsure = (source, _) =>
            {
                if (source == dirKey) throw new InvalidOperationException("injected analyst member directory failure");
                return Task.CompletedTask;
            };
            try
            {
                var dirErr = await ExpectOutboxAsync(() => team.UpsertMemberAsync("m-analyst-dir", "Analyst Dir", "analyst", "sess-dir", null, null, epoch), "directory_unavailable");
                Assert.True(dirErr.Retryable);
            }
            finally { OutboxDirectoryTestHooks.BeforeEnsure = null; }
            var dirAfter = await team.GetStateAsync();
            Assert.Equal(dirBefore.RosterRevision, dirAfter.RosterRevision);
            Assert.False(dirAfter.MemberIndex.ContainsKey("m-analyst-dir"));
            Assert.Equal(dirBefore.Outbox.Count, dirAfter.Outbox.Count);
            var dirMember = first.Grains.GetGrain<IMemberGrain>(dirKey);
            Assert.True(string.IsNullOrEmpty((await dirMember.GetAsync()).MemberId));
            Assert.Empty((await dirMember.GetAsync()).Outbox);
            await team.UpsertMemberAsync("m-analyst-dir", "Analyst Dir", "analyst", "sess-dir", null, null, epoch);
            Assert.Contains((await dirMember.ReadCommittedOutboxSnapshotAsync()).Entries, e => e.EventType == "member.added" && e.PayloadJson.Contains("\"role\":\"analyst\"", StringComparison.Ordinal));

            var tailKey = TeamKeys.MemberKey("team1", "m-analyst-tail");
            var tail = first.Grains.GetGrain<IMemberGrain>(tailKey);
            await team.UpsertMemberAsync("m-analyst-tail", "Analyst Tail", "analyst", "sess-tail-1", null, null, epoch);
            await team.ChangeMemberRoleAsync("m-analyst-tail", "member", null, epoch);
            var registry = first.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
            Assert.Null(registry.Reader);
            var rebuild = await ExpectOutboxAsync(() => tail.TakeOutboxSnapshotAsync("lease-no-reader", 10, TeamOutboxLimits.DefaultMaxBytes), OutboxErrorCodes.SnapshotRebuilding);
            Assert.True(rebuild.Retryable);
            var reader = new TestOutboxReader();
            reader.Set(await tail.ReadCommittedOutboxSnapshotAsync());
            registry.Reader = reader;
            var batch = await tail.TakeOutboxSnapshotAsync("lease-analyst-1", 1, TeamOutboxLimits.DefaultMaxBytes);
            var firstEvent = Assert.Single(batch.Entries);
            Assert.Equal("member.added", firstEvent.EventType);
            Assert.Equal(1UL, firstEvent.LocalSeq);
            await team.ChangeMemberRoleAsync("m-analyst-tail", "analyst", null, epoch);
            var receipts = ReceiptsFor(batch);
            var hashes = batch.Entries.Select(e => e.PayloadHash).ToList();
            var acked = await tail.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "lease-analyst-1");
            Assert.Equal(2, acked.RemainingCount);
            Assert.False(acked.OutboxEmpty);
            var tailAfterAck = await tail.ReadCommittedOutboxSnapshotAsync();
            Assert.Equal(new ulong[] { 2, 3 }, tailAfterAck.Entries.Select(e => e.LocalSeq).ToArray());
            Assert.Equal("member.role.changed", tailAfterAck.Entries[0].EventType);
            Assert.Equal("member.role.changed", tailAfterAck.Entries[1].EventType);
            using (var doc = JsonDocument.Parse(tailAfterAck.Entries[1].PayloadJson))
            {
                Assert.Equal("analyst", doc.RootElement.GetProperty("role").GetString());
                Assert.Equal("member", doc.RootElement.GetProperty("previousRole").GetString());
            }
            var replay = await tail.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "lease-analyst-1");
            Assert.Equal("already_acked", replay.Status);
            Assert.Equal(2, replay.RemainingCount);
            Assert.Equal(tailAfterAck.Generation, replay.AckedGeneration);
        }
        finally { await first.StopAsync(); }

        await using var second = await HostHandle.StartAsync(ws, teams);
        await second.WaitReadyAsync();
        var tail2 = second.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "m-analyst-tail"));
        var registry2 = second.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        Assert.Null(registry2.Reader);
        await ExpectOutboxAsync(() => tail2.TakeOutboxSnapshotAsync("lease-after-restart", 10, TeamOutboxLimits.DefaultMaxBytes), OutboxErrorCodes.SnapshotRebuilding);
        var reader2 = new TestOutboxReader();
        reader2.Set(await tail2.ReadCommittedOutboxSnapshotAsync());
        registry2.Reader = reader2;
        var tailBatch = await tail2.TakeOutboxSnapshotAsync("lease-analyst-tail", 10, TeamOutboxLimits.DefaultMaxBytes);
        Assert.Equal(new ulong[] { 2, 3 }, tailBatch.Entries.Select(e => e.LocalSeq).ToArray());
        Assert.All(tailBatch.Entries, e => Assert.Equal("member.role.changed", e.EventType));
        using (var doc = JsonDocument.Parse(tailBatch.Entries[0].PayloadJson))
        {
            Assert.Equal("member", doc.RootElement.GetProperty("role").GetString());
            Assert.Equal("analyst", doc.RootElement.GetProperty("previousRole").GetString());
        }
        using (var doc = JsonDocument.Parse(tailBatch.Entries[1].PayloadJson))
        {
            Assert.Equal("analyst", doc.RootElement.GetProperty("role").GetString());
            Assert.Equal("member", doc.RootElement.GetProperty("previousRole").GetString());
        }
        var finalAck = await tail2.AckOutboxAsync(tailBatch.BatchId, ReceiptsFor(tailBatch), tailBatch.Entries.Select(e => e.PayloadHash).ToList(), tailBatch.Generation, "lease-analyst-tail");
        Assert.True(finalAck.OutboxEmpty);
        var drained = await tail2.ReadCommittedOutboxSnapshotAsync();
        Assert.Empty(drained.Entries);
        Assert.Equal(4UL, drained.NextLocalSeq);
        Assert.Equal(2, drained.RecentAckedBatches.Count);
    }
}
