using System.Text;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class FaultInjectingAuthorityCache : AuthoritySnapshotCache
{
    public bool FailNextPublish { get; set; }

    public FaultInjectingAuthorityCache(TeamRegistryProvider registryProvider, IGrainFactory grainFactory) : base(registryProvider, grainFactory) { }

    public override void Publish(AuthoritySnapshot snapshot)
    {
        if (FailNextPublish)
        {
            FailNextPublish = false;
            throw new IOException("injected authority publish failure");
        }
        base.Publish(snapshot);
    }
}

public sealed class TeamMemberAuthorityTests
{
    private static async Task<TeamCommandException> AssertCommandCodeAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected TeamCommandException '{code}' but command succeeded");
        var command = TeamCommandErrors.Find(caught);
        Assert.True(command is not null, $"expected TeamCommandException '{code}', got {caught!.GetType().Name}: {caught.Message}" + (caught.InnerException is null ? "" : " / inner " + caught.InnerException.GetType().Name + ": " + caught.InnerException.Message));
        Assert.Equal(code, command!.Code);
        return command;
    }

    private static async Task<List<string>> TablesAsync(string dbPath)
    {
        await using var conn = new SqliteConnection($"Data Source={dbPath};Mode=ReadOnly;Pooling=False");
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name";
        var names = new List<string>();
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync()) names.Add(reader.GetString(0));
        return names;
    }

    [Fact]
    public async Task Leader_cas_epoch_history_takeover_resets_commander_coop_and_rejects_old_epoch()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        Assert.True(initial.Initialized);
        Assert.Equal(TeamAuthority.CurrentStateVersion, initial.StateVersion);
        Assert.Equal(root, initial.WorkspaceRoot);
        Assert.True(initial.LeaderEpoch >= 1);
        var baseEpoch = initial.LeaderEpoch;

        var first = await host.Commands.BindLeaderWithCasAsync("team1", "sess-l1", expectedLeaderEpoch: baseEpoch, reason: "initial");
        Assert.Equal("sess-l1", first.LeaderSessionId);
        Assert.Null(first.LeaderMemberId);
        Assert.Equal(baseEpoch + 1, first.LeaderEpoch);
        Assert.True(first.LeaderBoundAtMs > 0);
        Assert.Single(first.LeaderHistory);
        Assert.Equal("sess-l1", first.LeaderHistory[0].SessionId);
        Assert.Equal("initial", first.LeaderHistory[0].Reason);
        Assert.Null(first.LeaderHistory[0].ReplacedAtMs);
        Assert.False(first.CommanderEnabled);
        Assert.False(first.CooperativeEnabled);
        var snap = host.AuthorityCache.TryGet("team1");
        Assert.True(snap.Available);
        Assert.Equal("sess-l1", snap.Snapshot!.LeaderSessionId);
        Assert.Equal(first.LeaderEpoch, snap.Snapshot.LeaderEpoch);
        Assert.Equal(first.AuthoritySeq, snap.Snapshot.AuthoritySeq);

        var commander = await host.Commands.SetCommanderWithOptionsAsync("team1", true, new[] { "dmt_summary", "dmt_list", "dmt_summary" }, expectedLeaderEpoch: first.LeaderEpoch);
        Assert.True(commander.CommanderEnabled);
        Assert.Equal(new[] { "dmt_summary", "dmt_list" }, commander.Commander.Whitelist);
        Assert.Equal("sess-l1", commander.Commander.OwnerSessionId);
        Assert.Equal(first.LeaderEpoch, commander.Commander.LeaderEpoch);
        Assert.Equal(commander.WhitelistRevision, commander.Commander.WhitelistRevision);
        Assert.True(commander.WhitelistRevision >= 1);
        var snapCmds = host.AuthorityCache.TryGet("team1").Snapshot!;
        Assert.True(snapCmds.CommanderEnabled);
        Assert.Equal("sess-l1", snapCmds.CommanderOwnerSessionId);
        Assert.Equal(first.LeaderEpoch, snapCmds.CommanderLeaderEpoch);
        Assert.Equal(new[] { "dmt_summary", "dmt_list" }, snapCmds.CommanderWhitelist);
        Assert.Equal(commander.WhitelistRevision, snapCmds.WhitelistRevision);

        var expiresAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 60000;
        var coop = await host.Commands.SetCooperativeWithOptionsAsync("team1", true, expiresAt, expectedLeaderEpoch: first.LeaderEpoch);
        Assert.True(coop.CooperativeEnabled);
        Assert.True(coop.Coop.Enabled);
        Assert.Equal(expiresAt, coop.Coop.ExpiresAtMs);
        Assert.Equal("sess-l1", coop.Coop.OwnerSessionId);
        Assert.Equal(first.LeaderEpoch, coop.Coop.LeaderEpoch);
        var snapCoop = host.AuthorityCache.TryGet("team1").Snapshot!;
        Assert.True(snapCoop.CooperativeEnabled);
        Assert.Equal(expiresAt, snapCoop.CoopExpiresAtMs);
        Assert.Equal("on", snapCoop.CoopStatus);

        var beforeRejected = coop.AuthoritySeq;
        var beforeRejectedSeq = coop.AuthoritySeq;
        await AssertCommandCodeAsync(() => host.Commands.SetCommanderWithOptionsAsync("team1", false, null, expectedLeaderEpoch: first.LeaderEpoch - 1), "stale_leader_epoch");
        var afterRejected = await host.Commands.GetTeamStateAsync("team1");
        Assert.Equal(beforeRejectedSeq, afterRejected.AuthoritySeq);
        Assert.True(afterRejected.CommanderEnabled);
        Assert.True(afterRejected.Coop.Enabled);
        Assert.True(host.AuthorityCache.TryGet("team1").Available);

        await host.Commands.UpsertMemberAsync("team1", "member-leader", "Leader One", "reviewer", "sess-lm", "leader-descriptor", null, expectedLeaderEpoch: first.LeaderEpoch);
        var takeover = await host.Commands.BindLeaderWithCasAsync("team1", "sess-l2", expectedLeaderEpoch: first.LeaderEpoch, memberId: "member-leader", reason: "handover");
        Assert.Equal("sess-l2", takeover.LeaderSessionId);
        Assert.Equal("member-leader", takeover.LeaderMemberId);
        Assert.Equal(first.LeaderEpoch + 1, takeover.LeaderEpoch);
        Assert.False(takeover.CommanderEnabled);
        Assert.False(takeover.CooperativeEnabled);
        Assert.False(takeover.Commander.Enabled);
        Assert.False(takeover.Coop.Enabled);
        Assert.Empty(takeover.Commander.Whitelist);
        Assert.Equal(2, takeover.LeaderHistory.Count);
        Assert.NotNull(takeover.LeaderHistory.Single(h => h.SessionId == "sess-l1").ReplacedAtMs);
        var newEntry = takeover.LeaderHistory.Single(h => h.SessionId == "sess-l2");
        Assert.Equal("member-leader", newEntry.MemberId);
        Assert.Null(newEntry.ReplacedAtMs);
        var snapTakeover = host.AuthorityCache.TryGet("team1").Snapshot!;
        Assert.Equal("sess-l2", snapTakeover.LeaderSessionId);
        Assert.Equal("member-leader", snapTakeover.LeaderMemberId);
        Assert.Equal(takeover.LeaderEpoch, snapTakeover.LeaderEpoch);
        Assert.False(snapTakeover.CommanderEnabled);
        Assert.False(snapTakeover.CooperativeEnabled);
        Assert.Empty(snapTakeover.CommanderWhitelist);

        await AssertCommandCodeAsync(() => host.Commands.SetCommanderWithOptionsAsync("team1", true, null, expectedLeaderEpoch: first.LeaderEpoch), "stale_leader_epoch");
        await AssertCommandCodeAsync(() => host.Commands.UpsertMemberAsync("team1", "member-oldleader", "Old Leader", "member", null, null, null, expectedLeaderEpoch: first.LeaderEpoch), "stale_leader_epoch");
        await AssertCommandCodeAsync(() => host.Commands.SetFacetAsync("team1", "region", "cn", expectedLeaderEpoch: first.LeaderEpoch), "stale_leader_epoch");

        var current = await host.Commands.GetTeamStateAsync("team1");
        var raceEpoch = current.LeaderEpoch;
        var attempts = new[] { "sess-race-a", "sess-race-b" }.Select(session => host.Commands.BindLeaderWithCasAsync("team1", session, expectedLeaderEpoch: raceEpoch, reason: "race")).ToArray();
        var successes = new List<TeamState>();
        var staleCount = 0;
        foreach (var attempt in attempts)
        {
            try { successes.Add(await attempt); }
            catch (Exception ex) when (TeamCommandErrors.CodeOf(ex) == "stale_leader_epoch") { staleCount++; }
        }
        Assert.Single(successes);
        Assert.Equal(1, staleCount);
        var winner = successes[0];
        var afterRace = await host.Commands.GetTeamStateAsync("team1");
        Assert.Equal(winner.LeaderSessionId, afterRace.LeaderSessionId);
        Assert.Equal(raceEpoch + 1, afterRace.LeaderEpoch);
        Assert.Single(afterRace.LeaderHistory, h => h.Epoch == raceEpoch + 1);
        Assert.Equal(afterRace.LeaderSessionId, host.AuthorityCache.TryGet("team1").Snapshot!.LeaderSessionId);

        var latest = afterRace;
        for (var i = 0; i < 36; i++)
        {
            latest = await host.Commands.BindLeaderWithCasAsync("team1", $"sess-loop-{i}", expectedLeaderEpoch: latest.LeaderEpoch, reason: "loop");
        }
        Assert.Equal(32, latest.LeaderHistory.Count);
        Assert.Equal("sess-loop-35", latest.LeaderHistory[^1].SessionId);
        Assert.Null(latest.LeaderHistory[^1].ReplacedAtMs);
        Assert.DoesNotContain(latest.LeaderHistory, h => h.SessionId == "sess-l1");
        Assert.Equal("sess-loop-35", host.AuthorityCache.TryGet("team1").Snapshot!.LeaderSessionId);
    }

    [Fact]
    public async Task Config_facets_revisions_permissions_summaries_persist_and_reject_invalid_or_stale_updates()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        long epoch = 0;
        var first = await HostHandle.StartAsync(ws, teams);
        try
        {
            await first.WaitReadyAsync();
            var initial = await first.Commands.GetTeamStateAsync("team1");
            epoch = initial.LeaderEpoch;
            var bound = await first.Commands.BindLeaderWithCasAsync("team1", "sess-leader", expectedLeaderEpoch: epoch);
            epoch = bound.LeaderEpoch;
            Assert.Equal(TeamAuthority.CurrentStateVersion, bound.StateVersion);
            Assert.Equal(new[] { "analyst", "leader", "member", "reviewer", "system" }, bound.RolePermissions.Keys.OrderBy(k => k, StringComparer.Ordinal).ToArray());

            var config1 = await first.Commands.PatchConfigAsync("team1", "model-v1", new Dictionary<string, string?> { ["task.defaultPriority"] = "normal", ["board.name"] = "Alpha" }, expectedConfigRevision: bound.ConfigRevision, expectedLeaderEpoch: epoch);
            Assert.Equal(1, config1.ConfigRevision);
            Assert.Equal(1, config1.ModelPolicyRevision);
            Assert.Equal("model-v1", config1.ModelPolicyId);
            Assert.Equal("normal", config1.ConfigValues["task.defaultPriority"]);
            Assert.Equal("Alpha", config1.ConfigValues["board.name"]);
            Assert.Equal("model-v1", first.AuthorityCache.TryGet("team1").Snapshot!.ModelPolicyId);
            var authorityAfterConfig = config1.AuthoritySeq;

            await AssertCommandCodeAsync(() => first.Commands.PatchConfigAsync("team1", null, new Dictionary<string, string?> { ["x"] = "y" }, expectedConfigRevision: 0, expectedLeaderEpoch: epoch), "config_revision_conflict");
            var unchanged = await first.Commands.GetTeamStateAsync("team1");
            Assert.Equal(config1.ConfigRevision, unchanged.ConfigRevision);
            Assert.Equal(authorityAfterConfig, unchanged.AuthoritySeq);
            Assert.True(first.AuthorityCache.TryGet("team1").Available);

            var config2 = await first.Commands.PatchConfigAsync("team1", null, new Dictionary<string, string?> { ["board.name"] = null, ["task.defaultPriority"] = "high" }, expectedConfigRevision: config1.ConfigRevision, expectedLeaderEpoch: epoch);
            Assert.Equal(2, config2.ConfigRevision);
            Assert.Equal(1, config2.ModelPolicyRevision);
            Assert.False(config2.ConfigValues.ContainsKey("board.name"));
            Assert.Equal("high", config2.ConfigValues["task.defaultPriority"]);

            var revs = await first.Commands.SetConfigRevisionsAsync("team1", toolPolicyRevision: 3, policyRevision: 4, ruleSetRevision: 5, whitelistRevision: 6, modelPolicyRevision: 7, expectedLeaderEpoch: epoch);
            Assert.Equal(3, revs.ToolPolicyRevision);
            Assert.Equal(4, revs.PolicyRevision);
            Assert.Equal(5, revs.RuleSetRevision);
            Assert.Equal(6, revs.WhitelistRevision);
            Assert.Equal(7, revs.ModelPolicyRevision);
            Assert.Equal(3, revs.ConfigRevision);
            var snap = first.AuthorityCache.TryGet("team1").Snapshot!;
            Assert.Equal(3, snap.ToolPolicyRevision);
            Assert.Equal(4, snap.PolicyRevision);
            Assert.Equal(5, snap.RuleSetRevision);
            Assert.Equal(6, snap.WhitelistRevision);
            Assert.Equal(7, snap.ModelPolicyRevision);
            await AssertCommandCodeAsync(() => first.Commands.SetConfigRevisionsAsync("team1", toolPolicyRevision: 2, expectedLeaderEpoch: epoch), "revision_regression");
            Assert.Equal(3, (await first.Commands.GetTeamStateAsync("team1")).ToolPolicyRevision);

            var facet = await first.Commands.SetFacetAsync("team1", "region", "cn", expectedLeaderEpoch: epoch);
            Assert.Equal("cn", facet.Facets["region"]);
            Assert.Equal(1, facet.FacetRevision);
            var facetSeq = facet.AuthoritySeq;
            var facetSame = await first.Commands.SetFacetAsync("team1", "region", "cn", expectedLeaderEpoch: epoch);
            Assert.Equal(facetSeq, facetSame.AuthoritySeq);
            Assert.Equal("cn", first.AuthorityCache.TryGet("team1").Snapshot!.Facets["region"]);
            var feature = await first.Commands.SetFeatureAsync("team1", "coop.v2", "on", expectedLeaderEpoch: epoch);
            Assert.Equal("on", feature.Features["coop.v2"]);
            Assert.Equal(1, feature.FeaturesRevision);
            Assert.Equal("on", first.AuthorityCache.TryGet("team1").Snapshot!.Features["coop.v2"]);
            var removedFeature = await first.Commands.RemoveFeatureAsync("team1", "coop.v2", expectedLeaderEpoch: epoch);
            Assert.False(removedFeature.Features.ContainsKey("coop.v2"));

            var perms = await first.Commands.SetRolePermissionsAsync("team1", "member", new[] { "dmt_summary", "dmt_list", "dmt_summary" }, expectedLeaderEpoch: epoch);
            Assert.Equal(new[] { "dmt_summary", "dmt_list" }, perms.RolePermissions["member"]);
            Assert.Equal(1, perms.RosterRevision);
            Assert.Equal(1, first.AuthorityCache.TryGet("team1").Snapshot!.RosterRevision);
            await AssertCommandCodeAsync(() => first.Commands.SetRolePermissionsAsync("team1", "attacker", new[] { "x" }, expectedLeaderEpoch: epoch), "invalid_role");

            var patrol = await first.Commands.UpdatePatrolSummaryAsync("team1", true, 2, 1, 3, true, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 30000, "patrol ok", expectedLeaderEpoch: epoch);
            Assert.True(patrol.Patrol.Want);
            Assert.Equal(2, patrol.Patrol.Own);
            Assert.Equal(1, patrol.Patrol.OwnPaused);
            Assert.Equal(3, patrol.Patrol.BoardOpen);
            Assert.Equal(1, patrol.Patrol.Revision);
            Assert.Equal(1, patrol.PatrolRevision);
            await AssertCommandCodeAsync(() => first.Commands.UpdatePatrolSummaryAsync("team1", true, -1, 0, 0, true, null, null, expectedLeaderEpoch: epoch), "invalid_patrol");

            var behavior = await first.Commands.UpdateBehaviorSummaryAsync("team1", true, "standard", new Dictionary<string, string> { ["reminderGapMs"] = "1000" }, expectedLeaderEpoch: epoch);
            Assert.True(behavior.Behavior.Enabled);
            Assert.Equal("standard", behavior.Behavior.Mode);
            Assert.Equal("1000", behavior.Behavior.Settings["reminderGapMs"]);
            Assert.Equal(1, behavior.BehaviorRevision);

            var auditAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var audit = await first.Commands.UpdateAuditSummaryAsync("team1", 3, 2, "dec-1", "finding-1", auditAt, expectedLeaderEpoch: epoch);
            Assert.Equal(3, audit.Audit.DecisionCount);
            Assert.Equal(2, audit.Audit.FindingCount);
            Assert.Equal("dec-1", audit.Audit.LastDecisionId);
            Assert.Equal("finding-1", audit.Audit.LastFindingId);
            Assert.Equal(auditAt, audit.Audit.LastAuditAtMs);
            Assert.Equal(1, audit.AuditSummaryRevision);
            await AssertCommandCodeAsync(() => first.Commands.UpdateAuditSummaryAsync("team1", 2, 2, null, null, null, expectedLeaderEpoch: epoch), "invalid_audit_summary");

            var dbPath = Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite");
            Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, await TablesAsync(dbPath));
        }
        finally { await first.StopAsync(); }

        await using var restarted = await HostHandle.StartAsync(ws, teams);
        await restarted.WaitReadyAsync();
        var state = await restarted.Commands.GetTeamStateAsync("team1");
        Assert.Equal("sess-leader", state.LeaderSessionId);
        Assert.Equal(epoch, state.LeaderEpoch);
        Assert.Equal(3, state.ConfigRevision);
        Assert.Equal("high", state.ConfigValues["task.defaultPriority"]);
        Assert.Equal("model-v1", state.ModelPolicyId);
        Assert.Equal(3, state.ToolPolicyRevision);
        Assert.Equal(4, state.PolicyRevision);
        Assert.Equal(5, state.RuleSetRevision);
        Assert.Equal(6, state.WhitelistRevision);
        Assert.Equal(7, state.ModelPolicyRevision);
        Assert.Equal("cn", state.Facets["region"]);
        Assert.False(state.Features.ContainsKey("coop.v2"));
        Assert.Equal(new[] { "dmt_summary", "dmt_list" }, state.RolePermissions["member"]);
        Assert.Equal(1, state.RosterRevision);
        Assert.True(state.Patrol.Want);
        Assert.Equal(2, state.Patrol.Own);
        Assert.Equal(1, state.Patrol.Revision);
        Assert.Equal("standard", state.Behavior.Mode);
        Assert.Equal("1000", state.Behavior.Settings["reminderGapMs"]);
        Assert.Equal(3, state.Audit.DecisionCount);
        Assert.Equal("dec-1", state.Audit.LastDecisionId);
        var restartedSnap = restarted.AuthorityCache.TryGet("team1");
        Assert.True(restartedSnap.Available);
        Assert.Equal(state.AuthoritySeq, restartedSnap.Snapshot!.AuthoritySeq);
        Assert.Equal(3, restartedSnap.Snapshot.ConfigRevision);
        Assert.Equal("cn", restartedSnap.Snapshot.Facets["region"]);
        Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, await TablesAsync(Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite")));
    }

    [Fact]
    public async Task Commander_and_cooperative_options_track_epoch_owner_expiry_and_are_normalized_on_read()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var bound = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", expectedLeaderEpoch: initial.LeaderEpoch);
        var epoch = bound.LeaderEpoch;

        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var coop = await host.Commands.SetCooperativeWithOptionsAsync("team1", true, now + 250, expectedLeaderEpoch: epoch);
        Assert.True(coop.Coop.Enabled);
        Assert.Equal(now + 250, coop.Coop.ExpiresAtMs);
        Assert.True(host.AuthorityCache.TryGet("team1").Snapshot!.CooperativeEnabled);
        await Task.Delay(350);
        var lookup = host.AuthorityCache.TryGet("team1");
        Assert.True(lookup.Available);
        Assert.False(lookup.Snapshot!.CooperativeEnabled);
        Assert.Equal("expired", lookup.Snapshot.CoopStatus);
        Assert.Equal(now + 250, lookup.Snapshot.CoopExpiresAtMs);
        Assert.True(host.AuthorityCache.TryGetWarmSnapshot("team1", out var warm));
        Assert.False(warm!.CooperativeEnabled);
        Assert.Equal("expired", warm.CoopStatus);
        var refreshed = await host.Commands.RefreshAsync("team1");
        Assert.False(refreshed.CooperativeEnabled);
        Assert.Equal("expired", refreshed.CoopStatus);
        Assert.True((await host.Commands.GetTeamStateAsync("team1")).Coop.Enabled);
        await AssertCommandCodeAsync(() => host.Commands.SetCooperativeWithOptionsAsync("team1", true, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 1000, expectedLeaderEpoch: epoch), "coop_expiry_invalid");
        var off = await host.Commands.SetCooperativeWithOptionsAsync("team1", false, null, expectedLeaderEpoch: epoch);
        Assert.False(off.Coop.Enabled);
        Assert.Equal("off", off.Coop.Status);
        Assert.False(off.CooperativeEnabled);
        Assert.Null(off.Coop.ExpiresAtMs);

        var commander = await host.Commands.SetCommanderWithOptionsAsync("team1", true, new[] { "dmt_summary", "dmt_list" }, expectedLeaderEpoch: epoch);
        Assert.True(commander.CommanderEnabled);
        Assert.Equal("sess-leader", commander.Commander.OwnerSessionId);
        Assert.Equal(epoch, commander.Commander.LeaderEpoch);
        Assert.Equal(new[] { "dmt_summary", "dmt_list" }, commander.Commander.Whitelist);
        var snap = host.AuthorityCache.TryGet("team1").Snapshot!;
        Assert.True(snap.CommanderEnabled);
        Assert.Equal("sess-leader", snap.CommanderOwnerSessionId);
        Assert.Equal(epoch, snap.CommanderLeaderEpoch);
        Assert.Equal(new[] { "dmt_summary", "dmt_list" }, snap.CommanderWhitelist);
        var disabled = await host.Commands.SetCommanderWithOptionsAsync("team1", false, null, expectedLeaderEpoch: epoch);
        Assert.False(disabled.CommanderEnabled);
        Assert.Equal(new[] { "dmt_summary", "dmt_list" }, disabled.Commander.Whitelist);
        Assert.False(host.AuthorityCache.TryGet("team1").Snapshot!.CommanderEnabled);
    }

    [Fact]
    public async Task Member_roster_name_and_session_are_unique_in_transaction_and_rollback_on_failure()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var bound = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", expectedLeaderEpoch: initial.LeaderEpoch);
        var epoch = bound.LeaderEpoch;

        var state = await host.Commands.UpsertMemberAsync("team1", "member-1", "Alice Smith", "member", "sess-m1", "descriptor-one", expectedLeaderEpoch: epoch);
        Assert.Equal(1, state.RosterRevision);
        Assert.True(state.MemberIndex.ContainsKey("member-1"));
        Assert.Equal("Alice Smith", state.MemberIndex["member-1"].Name);
        Assert.Equal("member", state.MemberIndex["member-1"].Role);
        Assert.Equal("member-1", state.SessionIndex["sess-m1"]);
        var member1 = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-1")).GetAsync();
        Assert.Equal("member-1", member1.MemberId);
        Assert.Equal("Alice Smith", member1.Name);
        Assert.Equal("member", member1.Role);
        Assert.Equal("active", member1.Status);
        Assert.Equal("sess-m1", member1.ActiveSessionId);
        Assert.Equal("descriptor-one", member1.SessionBindings["sess-m1"].Descriptor);
        Assert.Equal("active", member1.SessionBindings["sess-m1"].State);
        Assert.Equal(1, member1.Rev);
        Assert.Equal(1, host.AuthorityCache.TryGet("team1").Snapshot!.RosterRevision);
        var authoritySeq = state.AuthoritySeq;

        await AssertCommandCodeAsync(() => host.Commands.UpsertMemberAsync("team1", "member-2", "  alice   SMITH ", "member", "sess-m2", null, null, expectedLeaderEpoch: epoch), "member_name_conflict");
        var noMember2 = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-2")).GetAsync();
        Assert.True(string.IsNullOrEmpty(noMember2.MemberId));
        await AssertCommandCodeAsync(() => host.Commands.UpsertMemberAsync("team1", "member-2", "Bob", "member", "sess-m1", null, null, expectedLeaderEpoch: epoch), "session_already_bound");
        Assert.True(string.IsNullOrEmpty((await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-2")).GetAsync()).MemberId));
        await AssertCommandCodeAsync(() => host.Commands.UpsertMemberAsync("team1", "member-2", "Bob", "leader", "sess-m2", null, null, expectedLeaderEpoch: epoch), "invalid_member_role");
        var unchanged = await host.Commands.GetTeamStateAsync("team1");
        Assert.Single(unchanged.MemberIndex);
        Assert.Equal(authoritySeq, unchanged.AuthoritySeq);
        Assert.Equal(1, unchanged.RosterRevision);
        Assert.True(host.AuthorityCache.TryGet("team1").Available);

        var second = await host.Commands.UpsertMemberAsync("team1", "member-2", "Bob", "member", "sess-m2", "descriptor-two", expectedLeaderEpoch: epoch);
        Assert.Equal(2, second.RosterRevision);
        Assert.Equal(2, second.MemberIndex.Count);
        Assert.Equal("member-2", second.SessionIndex["sess-m2"]);
        await AssertCommandCodeAsync(() => host.Commands.BindMemberSessionAsync("team1", "member-2", "sess-m1", "dup", null, epoch), "session_already_bound");
        var member2 = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-2")).GetAsync();
        Assert.Equal("sess-m2", member2.ActiveSessionId);
        Assert.Single(member2.SessionBindings);
        var third = await host.Commands.BindMemberSessionAsync("team1", "member-2", "sess-m3", "second-descriptor", expectedLeaderEpoch: epoch);
        Assert.Equal(3, third.RosterRevision);
        member2 = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-2")).GetAsync();
        Assert.Equal(2, member2.SessionBindings.Count);
        Assert.Equal("active", member2.SessionBindings["sess-m3"].State);
        Assert.Equal("second-descriptor", member2.SessionBindings["sess-m3"].Descriptor);
        Assert.Equal("sess-m3", member2.ActiveSessionId);
        Assert.Equal("member-2", third.SessionIndex["sess-m3"]);
        Assert.Equal(2, third.MemberIndex["member-2"].ActiveSessionIds.Count);

        var rosterBefore = third.RosterRevision;
        await AssertCommandCodeAsync(() => host.Commands.RenameMemberAsync("team1", "member-2", "Bobby", expectedRosterRevision: rosterBefore + 99, expectedLeaderEpoch: epoch), "roster_revision_conflict");
        member2 = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-2")).GetAsync();
        Assert.Equal("Bob", member2.Name);
        var afterRollback = await host.Commands.GetTeamStateAsync("team1");
        Assert.Equal("Bob", afterRollback.MemberIndex["member-2"].Name);
        Assert.Equal(rosterBefore, afterRollback.RosterRevision);
        Assert.Equal(2, member2.Rev);

        await AssertCommandCodeAsync(() => host.Commands.RenameMemberAsync("team1", "member-2", "alice smith", expectedLeaderEpoch: epoch), "member_name_conflict");
        var changedRole = await host.Commands.ChangeMemberRoleAsync("team1", "member-1", "reviewer", expectedLeaderEpoch: epoch);
        Assert.Equal("reviewer", changedRole.MemberIndex["member-1"].Role);
        Assert.Equal("reviewer", (await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-1")).GetAsync()).Role);
        await AssertCommandCodeAsync(() => host.Commands.ChangeMemberRoleAsync("team1", "member-1", "leader", expectedLeaderEpoch: epoch), "invalid_member_role");

        var unbound = await host.Commands.UnbindMemberSessionAsync("team1", "member-1", "sess-m1", expectedLeaderEpoch: epoch);
        Assert.False(unbound.SessionIndex.ContainsKey("sess-m1"));
        member1 = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-1")).GetAsync();
        Assert.Equal("unbound", member1.SessionBindings["sess-m1"].State);
        Assert.Null(member1.ActiveSessionId);
        var member3 = await host.Commands.UpsertMemberAsync("team1", "member-3", "Carol", "member", "sess-m1", "reused-session", expectedLeaderEpoch: epoch);
        Assert.Equal("member-3", member3.SessionIndex["sess-m1"]);

        var archived = await host.Commands.ArchiveMemberAsync("team1", "member-2", expectedLeaderEpoch: epoch);
        Assert.Equal("archived", archived.MemberIndex["member-2"].Status);
        Assert.Empty(archived.MemberIndex["member-2"].ActiveSessionIds);
        Assert.False(archived.SessionIndex.ContainsKey("sess-m2"));
        Assert.False(archived.SessionIndex.ContainsKey("sess-m3"));
        member2 = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-2")).GetAsync();
        Assert.Equal("archived", member2.Status);
        Assert.True(member2.ArchivedAtMs > 0);
        Assert.Null(member2.ActiveSessionId);
        Assert.All(member2.SessionBindings.Values, b => Assert.Equal("unbound", b.State));
        var revived = await host.Commands.UpsertMemberAsync("team1", "member-2", "Bob Two", "member", null, null, null, expectedLeaderEpoch: epoch);
        Assert.Equal("active", revived.MemberIndex["member-2"].Status);
        var revivedGrain = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-2")).GetAsync();
        Assert.Equal("active", revivedGrain.Status);
        Assert.Equal(0, revivedGrain.ArchivedAtMs);
        var member4 = await host.Commands.UpsertMemberAsync("team1", "member-4", "Bob", "member", "sess-m2", "reused-after-archive", expectedLeaderEpoch: epoch);
        Assert.Equal("member-4", member4.SessionIndex["sess-m2"]);
        Assert.Equal("member-4", member4.MemberIndex["member-4"].MemberId);

        var leaderBoundState = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader-b", expectedLeaderEpoch: epoch, memberId: "member-1", reason: "bind-member-leader");
        Assert.Equal("member-1", leaderBoundState.LeaderMemberId);
        await AssertCommandCodeAsync(() => host.Commands.ArchiveMemberAsync("team1", "member-1", expectedLeaderEpoch: leaderBoundState.LeaderEpoch), "member_is_leader");
        member1 = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-1")).GetAsync();
        Assert.Equal("active", member1.Status);
        Assert.Equal(leaderBoundState.AuthoritySeq, host.AuthorityCache.TryGet("team1").Snapshot!.AuthoritySeq);
    }

    [Fact]
    public async Task Member_id_validation_and_multi_team_roster_isolation()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var teams = new[]
        {
            new TeamRegistration { TeamId = "team1", WorkspaceRoot = root },
            new TeamRegistration { TeamId = "team2", WorkspaceRoot = root },
        };
        await using var host = await HostHandle.StartAsync(ws, teams);
        await host.WaitReadyAsync();
        var initial1 = await host.Commands.GetTeamStateAsync("team1");
        var initial2 = await host.Commands.GetTeamStateAsync("team2");
        var t1 = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader-1", expectedLeaderEpoch: initial1.LeaderEpoch);
        var t2 = await host.Commands.BindLeaderWithCasAsync("team2", "sess-leader-2", expectedLeaderEpoch: initial2.LeaderEpoch);

        foreach (var bad in new[] { "bad/id", "..", "a b", "", new string('a', 65) })
            await AssertCommandCodeAsync(() => host.Commands.UpsertMemberAsync("team1", bad, "Bad", "member", null, null, null, t1.LeaderEpoch), "invalid_member_id");
        Assert.Empty((await host.Commands.GetTeamStateAsync("team1")).MemberIndex);

        var one = await host.Commands.UpsertMemberAsync("team1", "member-1", "Alice", "member", "sess-m1", "team1-desc", null, t1.LeaderEpoch);
        var two = await host.Commands.UpsertMemberAsync("team2", "member-1", "Alice", "reviewer", "sess-m1", "team2-desc", null, t2.LeaderEpoch);
        Assert.Equal("team1", one.TeamId);
        Assert.Equal("team2", two.TeamId);
        Assert.Equal("member", one.MemberIndex["member-1"].Role);
        Assert.Equal("reviewer", two.MemberIndex["member-1"].Role);
        Assert.Equal("team1-desc", (await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-1")).GetAsync()).SessionBindings["sess-m1"].Descriptor);
        Assert.Equal("team2-desc", (await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team2", "member-1")).GetAsync()).SessionBindings["sess-m1"].Descriptor);
        Assert.Equal(1, one.RosterRevision);
        Assert.Equal(1, two.RosterRevision);
        Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, await TablesAsync(Path.Combine(root, ".moss-team", "teams", "team1", "dsh-moss-team.sqlite")));
        Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, await TablesAsync(Path.Combine(root, ".moss-team", "teams", "team2", "dsh-moss-team.sqlite")));
    }

    [Fact]
    public async Task Concurrent_member_upserts_allow_one_name_and_one_session_winner()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var bound = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", expectedLeaderEpoch: initial.LeaderEpoch);
        var epoch = bound.LeaderEpoch;

        var nameAttempts = new[] { "concurrent-a", "concurrent-b" }.Select(id => host.Commands.UpsertMemberAsync("team1", id, "Concurrent Name", "member", $"sess-{id}", null, null, epoch)).ToArray();
        var nameWins = 0;
        var nameConflicts = 0;
        foreach (var attempt in nameAttempts)
        {
            try { await attempt; nameWins++; }
            catch (Exception ex) when (TeamCommandErrors.CodeOf(ex) == "member_name_conflict") { nameConflicts++; }
        }
        Assert.Equal(1, nameWins);
        Assert.Equal(1, nameConflicts);
        var afterName = await host.Commands.GetTeamStateAsync("team1");
        Assert.Single(afterName.MemberIndex);
        Assert.Single(afterName.SessionIndex);
        await AssertCommandCodeAsync(() => host.Commands.BindLeaderWithCasAsync("team1", "sess-no-epoch"), "leader_epoch_required");

        var sessionAttempts = new[] { ("session-a", "One"), ("session-b", "Two") }.Select(pair => host.Commands.UpsertMemberAsync("team1", pair.Item1, pair.Item2, "member", "sess-shared", null, null, epoch)).ToArray();
        var sessionWins = 0;
        var sessionConflicts = 0;
        foreach (var attempt in sessionAttempts)
        {
            try { await attempt; sessionWins++; }
            catch (Exception ex) when (TeamCommandErrors.CodeOf(ex) == "session_already_bound") { sessionConflicts++; }
        }
        Assert.Equal(1, sessionWins);
        Assert.Equal(1, sessionConflicts);
        var afterSession = await host.Commands.GetTeamStateAsync("team1");
        Assert.Equal(2, afterSession.MemberIndex.Count);
        Assert.Equal(2, afterSession.SessionIndex.Count);
        Assert.Equal(1, afterSession.SessionIndex.Values.Count(v => v == "session-a" || v == "session-b"));
        Assert.Single(afterSession.SessionIndex, pair => pair.Value == "session-a" || pair.Value == "session-b");
    }

    [Fact]
    public void Readiness_warmup_reason_tracks_step_team_and_sanitizes_paths()
    {
        var readiness = new ReadinessState();
        readiness.BeginWarm("warming_authority");
        Assert.Equal("warming authority snapshot cache", readiness.WarmReason);
        readiness.SetWarmStep("warming_authority_snapshot", "team1", "warming authority snapshot: team1");
        var snapshot = readiness.Snapshot("svc-a1");
        Assert.Equal(503, snapshot.HttpStatus);
        Assert.Equal("warming_authority", snapshot.Code);
        Assert.Contains("warming authority snapshot: team1", snapshot.Reason);
        Assert.Equal("warming_authority_snapshot", readiness.WarmStep);
        Assert.Equal("team1", readiness.WarmTeamId);
        readiness.SetWarmStep("opening_team_database", "team1", @"opening team database: team1 at C:\secret\path\team.sqlite");
        var sanitized = readiness.Snapshot("svc-a1");
        Assert.Contains("team1", sanitized.Reason);
        Assert.DoesNotContain("secret", sanitized.Reason);
        readiness.MarkFailed("db_unavailable", @"cannot open C:\secret\path\team.sqlite", true);
        Assert.Equal("db_unavailable", readiness.Snapshot("svc-a1").Code);
        Assert.DoesNotContain("secret", readiness.Snapshot("svc-a1").Reason);
        readiness.BeginWarm("warming_authority");
        readiness.MarkReady(7);
        Assert.Equal("ready", readiness.WarmStep);
        Assert.Equal("ready", readiness.Snapshot("svc-a1").Reason);
        Assert.Equal(200, readiness.Snapshot("svc-a1").HttpStatus);
    }

    [Fact]
    public async Task Direct_member_mutations_on_missing_profile_reject_without_ghost_writes_and_legacy_bind_rejects_archived()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var bound = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", expectedLeaderEpoch: initial.LeaderEpoch);
        var epoch = bound.LeaderEpoch;
        var cacheBefore = host.AuthorityCache.TryGet("team1").Snapshot!;

        foreach (var (id, action) in new (string Id, Func<IMemberGrain, Task> Action)[]
        {
            ("ghost-rename", g => g.RenameAsync("ghost-rename", "Ghost", null)),
            ("ghost-role", g => g.ChangeRoleAsync("ghost-role", "reviewer", null)),
            ("ghost-bind", g => g.BindSessionAsync("ghost-bind", "sess-ghost", "descriptor", null)),
            ("ghost-unbind", g => g.UnbindSessionAsync("ghost-unbind", "sess-ghost", null)),
            ("ghost-archive", g => g.ArchiveAsync("ghost-archive", null)),
        })
        {
            var grain = host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", id));
            await AssertCommandCodeAsync(() => action(grain), "member_not_found");
            var ghost = await grain.GetAsync();
            Assert.True(string.IsNullOrEmpty(ghost.MemberId), $"{id} ghost profile got memberId={ghost.MemberId}");
            Assert.Equal("", ghost.Name);
            Assert.Equal(0, ghost.Rev);
            Assert.Equal("active", ghost.Status);
            Assert.Equal(0, ghost.ArchivedAtMs);
            Assert.True(ghost.SessionBindings is null || ghost.SessionBindings.Count == 0);
        }
        var afterRejected = await host.Commands.GetTeamStateAsync("team1");
        Assert.Empty(afterRejected.MemberIndex);
        Assert.Empty(afterRejected.SessionIndex);
        Assert.Equal(initial.RosterRevision, afterRejected.RosterRevision);
        Assert.Equal(bound.RosterRevision, afterRejected.RosterRevision);
        Assert.Equal(bound.AuthoritySeq, afterRejected.AuthoritySeq);
        Assert.Equal(epoch, afterRejected.LeaderEpoch);
        Assert.Equal(bound.LeaderSessionId, afterRejected.LeaderSessionId);
        var cacheAfter = host.AuthorityCache.TryGet("team1");
        Assert.True(cacheAfter.Available);
        Assert.Equal(cacheBefore.AuthoritySeq, cacheAfter.Snapshot!.AuthoritySeq);
        Assert.Equal(cacheBefore.RosterRevision, cacheAfter.Snapshot.RosterRevision);

        var legacy = host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "legacy-new"));
        var created = await legacy.BindAsync("legacy-new", "Legacy New", "sess-legacy-new");
        Assert.Equal("legacy-new", created.MemberId);
        Assert.Equal("Legacy New", created.Name);
        Assert.Equal("member", created.Role);
        Assert.Equal("active", created.Status);
        Assert.Equal("sess-legacy-new", created.ActiveSessionId);
        Assert.Equal(1, created.Rev);

        await host.Commands.UpsertMemberAsync("team1", "member-archived", "Archived Member", "member", "sess-old", null, null, epoch);
        await host.Commands.ArchiveMemberAsync("team1", "member-archived", expectedLeaderEpoch: epoch);
        var archivedGrain = host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-archived"));
        await AssertCommandCodeAsync(() => archivedGrain.BindAsync("member-archived", "Reactivated", "sess-new"), "member_archived");
        var stillArchived = await archivedGrain.GetAsync();
        Assert.Equal("archived", stillArchived.Status);
        Assert.Equal("Archived Member", stillArchived.Name);
        Assert.DoesNotContain("sess-new", stillArchived.SessionBindings.Keys);
        var team = await host.Commands.GetTeamStateAsync("team1");
        Assert.False(team.SessionIndex.ContainsKey("sess-new"));
        Assert.Equal("archived", team.MemberIndex["member-archived"].Status);
        Assert.False(team.SessionIndex.ContainsKey("sess-old"));
    }

    [Fact]
    public async Task Leader_handover_clears_whitelist_advances_revision_and_empty_handover_does_not_bump()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var first = await host.Commands.BindLeaderWithCasAsync("team1", "sess-l1", expectedLeaderEpoch: initial.LeaderEpoch);
        var withWhitelist = await host.Commands.SetCommanderWithOptionsAsync("team1", true, new[] { "dmt_summary", "dmt_list" }, expectedLeaderEpoch: first.LeaderEpoch);
        var revBefore = withWhitelist.WhitelistRevision;
        Assert.NotEmpty(withWhitelist.Commander.Whitelist);
        Assert.Equal(revBefore, withWhitelist.Commander.WhitelistRevision);
        Assert.NotEmpty(host.AuthorityCache.TryGet("team1").Snapshot!.CommanderWhitelist);

        var handover = await host.Commands.BindLeaderWithCasAsync("team1", "sess-l2", expectedLeaderEpoch: withWhitelist.LeaderEpoch);
        Assert.False(handover.Commander.Enabled);
        Assert.Empty(handover.Commander.Whitelist);
        Assert.True(handover.WhitelistRevision > revBefore, $"whitelist cleared on handover but WhitelistRevision stayed {handover.WhitelistRevision} (before {revBefore})");
        Assert.Equal(handover.WhitelistRevision, handover.Commander.WhitelistRevision);
        var snap = host.AuthorityCache.TryGet("team1").Snapshot!;
        Assert.Equal(handover.WhitelistRevision, snap.WhitelistRevision);
        Assert.Equal(handover.WhitelistRevision, snap.CommanderWhitelistRevision);
        Assert.Empty(snap.CommanderWhitelist);
        Assert.False(snap.CommanderEnabled);
        await AssertCommandCodeAsync(() => host.Commands.SetCommanderWithOptionsAsync("team1", true, null, expectedLeaderEpoch: withWhitelist.LeaderEpoch), "stale_leader_epoch");

        var revAfterCleared = handover.WhitelistRevision;
        var second = await host.Commands.BindLeaderWithCasAsync("team1", "sess-l3", expectedLeaderEpoch: handover.LeaderEpoch);
        Assert.Empty(second.Commander.Whitelist);
        Assert.Equal(revAfterCleared, second.WhitelistRevision);
        Assert.Equal(second.WhitelistRevision, second.Commander.WhitelistRevision);
        var snapSecond = host.AuthorityCache.TryGet("team1").Snapshot!;
        Assert.Equal(second.WhitelistRevision, snapSecond.WhitelistRevision);
        Assert.Equal(second.Commander.WhitelistRevision, snapSecond.CommanderWhitelistRevision);
        Assert.Empty(snapSecond.CommanderWhitelist);

        var tooLongReason = new string('x', 257);
        await AssertCommandCodeAsync(() => host.Commands.BindLeaderWithCasAsync("team1", "sess-reject", expectedLeaderEpoch: second.LeaderEpoch, reason: tooLongReason), "invalid_leader_reason");
        var afterLongReason = await host.Commands.GetTeamStateAsync("team1");
        Assert.Equal("sess-l3", afterLongReason.LeaderSessionId);
        Assert.Equal(second.LeaderEpoch, afterLongReason.LeaderEpoch);
        Assert.Equal(second.LeaderHistory.Count, afterLongReason.LeaderHistory.Count);
        Assert.Equal(second.AuthoritySeq, afterLongReason.AuthoritySeq);
        Assert.True(host.AuthorityCache.TryGet("team1").Available);

        var rewithed = await host.Commands.SetCommanderWithOptionsAsync("team1", true, new[] { "dmt_summary" }, expectedLeaderEpoch: second.LeaderEpoch);
        Assert.True(rewithed.WhitelistRevision > revAfterCleared);
        Assert.Equal(rewithed.WhitelistRevision, rewithed.Commander.WhitelistRevision);
        var snapRewithed = host.AuthorityCache.TryGet("team1").Snapshot!;
        Assert.Equal(new[] { "dmt_summary" }, snapRewithed.CommanderWhitelist);
        Assert.Equal(rewithed.WhitelistRevision, snapRewithed.CommanderWhitelistRevision);
    }

    [Fact]
    public async Task Authority_cache_monotonic_publish_conflict_invalidates_and_reconciles_through_health()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configure: o => o.HealthCheckIntervalMs = 1000);
        await host.WaitReadyAsync();
        var first = await host.Commands.GetTeamStateAsync("team1");
        var bound = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader-a", expectedLeaderEpoch: first.LeaderEpoch);
        var current = host.AuthorityCache.TryGet("team1").Snapshot!;
        Assert.True(host.AuthorityCache.TryGet("team1").Available);

        var older = current.Copy();
        older.AuthoritySeq = current.AuthoritySeq - 1;
        older.LeaderSessionId = "stale-old-leader";
        host.AuthorityCache.Publish(older);
        var afterOlder = host.AuthorityCache.TryGet("team1");
        Assert.True(afterOlder.Available);
        Assert.Equal("sess-leader-a", afterOlder.Snapshot!.LeaderSessionId);
        Assert.Equal(current.AuthoritySeq, afterOlder.Snapshot.AuthoritySeq);

        var conflict = current.Copy();
        conflict.LeaderSessionId = "evil-leader";
        conflict.LeaderEpoch = current.LeaderEpoch + 5;
        var conflictError = Assert.Throws<AuthorityUnavailableException>(() => host.AuthorityCache.Publish(conflict));
        Assert.Equal("authority_stale", conflictError.Code);
        var afterConflict = host.AuthorityCache.TryGet("team1");
        Assert.False(afterConflict.Available);
        Assert.False(host.AuthorityCache.IsWarm("team1"));
        Assert.True(host.AuthorityCache.TryGetLastError("team1", out var lastError));
        Assert.Contains("authority_seq_conflict", lastError);
        var snapshotNow = host.AuthorityCache.TryGetWarmSnapshot("team1", out _);
        Assert.False(snapshotNow);

        var unhealthy = await host.GetHealthAsync("/health/ready");
        Assert.Equal(503, unhealthy.Status);
        Assert.Contains("dependency_failed", unhealthy.Body);
        Assert.Contains("team1", unhealthy.Body);
        Assert.DoesNotContain(root, unhealthy.Body, StringComparison.OrdinalIgnoreCase);
        await TestWorkspace.WaitUntilAsync(async () => (await host.GetHealthAsync("/health/ready")).Status == 200, 8000, 100);
        var reconciled = host.AuthorityCache.TryGet("team1");
        Assert.True(reconciled.Available);
        Assert.Equal("sess-leader-a", reconciled.Snapshot!.LeaderSessionId);
        Assert.Equal(bound.LeaderEpoch, reconciled.Snapshot.LeaderEpoch);
        Assert.Equal(current.AuthoritySeq, reconciled.Snapshot.AuthoritySeq);
        Assert.True(host.AuthorityCache.TryGetWarmSnapshot("team1", out var warm));
        Assert.Equal(current.AuthoritySeq, warm!.AuthoritySeq);
    }

    [Fact]
    public async Task Publish_failure_after_commit_fails_closed_then_reconciles_from_durable_team_state()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        FaultInjectingAuthorityCache? fault = null;
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configure: o => o.HealthCheckIntervalMs = 1000, configureServices: services =>
        {
            services.AddSingleton<AuthoritySnapshotCache>(sp =>
            {
                fault = new FaultInjectingAuthorityCache(sp.GetRequiredService<TeamRegistryProvider>(), sp.GetRequiredService<IGrainFactory>());
                return fault;
            });
        });
        await host.WaitReadyAsync();
        Assert.NotNull(fault);
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var firstBound = await host.Commands.BindLeaderWithCasAsync("team1", "sess-initial-leader", expectedLeaderEpoch: initial.LeaderEpoch);
        var oldSnapshot = host.AuthorityCache.TryGet("team1");
        Assert.True(oldSnapshot.Available);
        Assert.Equal("sess-initial-leader", oldSnapshot.Snapshot!.LeaderSessionId);
        fault!.FailNextPublish = true;
        var thrown = await Assert.ThrowsAsync<IOException>(() => host.Commands.BindLeaderWithCasAsync("team1", "sess-durable-leader", expectedLeaderEpoch: firstBound.LeaderEpoch));
        Assert.Contains("injected authority publish failure", thrown.Message);
        var unavailable = host.AuthorityCache.TryGet("team1");
        Assert.False(unavailable.Available);
        Assert.Equal("authority_unavailable", unavailable.Code);
        Assert.True(host.AuthorityCache.TryGetLastError("team1", out var publishError));
        Assert.Contains("injected authority publish failure", publishError);
        var durable = await host.Commands.GetTeamStateAsync("team1");
        Assert.Equal("sess-durable-leader", durable.LeaderSessionId);
        Assert.Equal(firstBound.LeaderEpoch + 1, durable.LeaderEpoch);
        var unhealthy = await host.GetHealthAsync("/health/ready");
        Assert.Equal(503, unhealthy.Status);
        Assert.Contains("dependency_failed", unhealthy.Body);
        Assert.Contains("team1", unhealthy.Body);
        Assert.DoesNotContain(root, unhealthy.Body, StringComparison.OrdinalIgnoreCase);
        await TestWorkspace.WaitUntilAsync(async () => (await host.GetHealthAsync("/health/ready")).Status == 200, 8000, 100);
        var recovered = host.AuthorityCache.TryGet("team1");
        Assert.True(recovered.Available);
        Assert.Equal("sess-durable-leader", recovered.Snapshot!.LeaderSessionId);
        Assert.Equal(durable.LeaderEpoch, recovered.Snapshot.LeaderEpoch);
        Assert.Equal(durable.AuthoritySeq, recovered.Snapshot.AuthoritySeq);
        Assert.Equal(durable.AuthoritySeq, (await host.Commands.RefreshAsync("team1")).AuthoritySeq);
    }

    [Fact]
    public async Task S1_gate_and_bridge_regress_with_new_authority_state()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var e1 = await E1Host.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, null);
        var initial = await e1.Host.Commands.GetTeamStateAsync("team1");
        var bound = await e1.Host.Commands.BindLeaderWithCasAsync("team1", "sess-leader-1", expectedLeaderEpoch: initial.LeaderEpoch);
        await e1.BootstrapAsync(new("sess-leader-1", "team1", "leader"), new("sess-leader-2", "team1", "leader"), new("sess-member", "team1", "member", "member-1"));
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var allow1 = await e1.PreExecuteAsync("sess-leader-1", "team1", "leader", null, "req-a1-leader-1", "dmt_summary", "call-a1-leader-1", 1, "a1-leader-1", t0);
        Assert.Equal(200, allow1.Status);
        Assert.Equal("continue", allow1.Body.GetProperty("outcome").GetString());

        var takeover = await e1.Host.Commands.BindLeaderWithCasAsync("team1", "sess-leader-2", expectedLeaderEpoch: bound.LeaderEpoch, reason: "a1-handover");
        var oldLeader = await e1.PreExecuteAsync("sess-leader-1", "team1", "leader", null, "req-a1-old", "dmt_summary", "call-a1-old", 2, "a1-old", t0 + 10);
        Assert.Equal(200, oldLeader.Status);
        Assert.Equal("error", oldLeader.Body.GetProperty("outcome").GetString());
        Assert.Equal("authority_stale", oldLeader.Body.GetProperty("error").GetProperty("code").GetString());
        var newLeader = await e1.PreExecuteAsync("sess-leader-2", "team1", "leader", null, "req-a1-leader-2", "dmt_summary", "call-a1-leader-2", 3, "a1-leader-2", t0 + 20);
        Assert.Equal(200, newLeader.Status);
        Assert.Equal("continue", newLeader.Body.GetProperty("outcome").GetString());
        var state = await e1.StateAsync("team1");
        Assert.DoesNotContain(state.Facts.OfType<DshMossTeam.Audit.DecisionRecord>(), d => d.ToolCallId == "call-a1-old");
        Assert.Contains(state.Facts.OfType<DshMossTeam.Audit.DecisionRecord>(), d => d.ToolCallId == "call-a1-leader-2");
        var authority = AuditAuthorityBridge.FromCache(e1.Host.AuthorityCache, "team1", "leader");
        Assert.NotNull(authority);
        Assert.True(authority!.IsAuthorizable);
        Assert.Equal("sess-leader-2", authority.LeaderSessionId);
        Assert.Equal(takeover.LeaderEpoch, authority.LeaderEpoch);
        await TestWorkspace.WaitUntilAsync(async () => (await e1.Host.GetHealthAsync("/health/ready")).Status == 200, 5000, 50);
        Assert.True(e1.Host.AuthorityCache.TryGet("team1").Available);
        Assert.Equal("sess-leader-2", e1.Host.AuthorityCache.TryGet("team1").Snapshot!.LeaderSessionId);
    }
}
