using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class LeaderModeTests
{
    private const string OwnerToken = "owner-modules-secret-0123456789";
    private const string LeaderSession = "owner-leader-1";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, IEnumerable<TeamRegistration>? teams = null)
    {
        var hooks = new HooksOptions { PanelToken = "panel-mod", AdminToken = "admin-mod", AdapterToken = "adapter-mod" };
        return await HostHandle.StartAsync(ws, teams ?? new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } }, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, string? token, string? session, object? body = null)
    {
        var req = new HttpRequestMessage(method, path);
        if (token is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (session is not null) req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is not null) req.Content = new StringContent(body is string s ? s : JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task<(int Status, string Body)> SendAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
    }

    private static async Task BootstrapAsync(HostHandle host, string session = LeaderSession)
    {
        var r = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/tools/dmt_board_init", OwnerToken, session, new { commandId = "lm-board-init", arguments = new { title = "Leader Mode Board" } }));
        Assert.Equal(200, r.Status);
        await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).BindLeaderAsync(session);
        await host.AuthorityCache.RefreshAsync("team1");
    }

    private static async Task<long> EpochAsync(HostHandle host)
    {
        var r = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/runtime", OwnerToken, LeaderSession));
        Assert.Equal(200, r.Status);
        using var doc = JsonDocument.Parse(r.Body);
        return doc.RootElement.GetProperty("leaderEpoch").GetInt64();
    }

    private static async Task<JsonElement> ModeAsync(HostHandle host, string session = LeaderSession)
    {
        var r = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/leader-mode", OwnerToken, session));
        Assert.Equal(200, r.Status);
        using var doc = JsonDocument.Parse(r.Body);
        return doc.RootElement.Clone();
    }

    private static async Task<(int Status, JsonElement Json)> PostModeAsync(HostHandle host, object body, string session = LeaderSession)
    {
        var r = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/leader-mode", OwnerToken, session, body));
        using var doc = JsonDocument.Parse(r.Body);
        return (r.Status, doc.RootElement.Clone());
    }

    private static OrleansAuthorityGate Gate(HostHandle host) => new(host.AuthorityCache);

    private static RegisteredSession LeaderRegistration(HostHandle host, string session = LeaderSession)
    {
        var snapshot = host.AuthorityCache.TryGet("team1").Snapshot!;
        return new RegisteredSession { SessionId = session, AdapterInstanceId = "test", Binding = new SessionBinding("team1", "leader", null), LeaderEpochAtRegistration = snapshot.LeaderEpoch };
    }

    [Fact]
    public async Task Leader_mode_three_states_owner_only_epoch_cas_policy_and_persistence()
    {
        using var ws = new TestWorkspace();
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } };
        var host = await StartAsync(ws, teams);
        await using (host)
        {
            await host.WaitReadyAsync();
            await BootstrapAsync(host);
            var epoch = await EpochAsync(host);
            var initial = await ModeAsync(host);
            Assert.Equal("normal", initial.GetProperty("mode").GetString());
            Assert.True(initial.GetProperty("valid").GetBoolean());
            Assert.False(initial.GetProperty("commander").GetProperty("enabled").GetBoolean());
            var defaults = initial.GetProperty("hero").GetProperty("toolBlacklist").EnumerateArray().Select(x => x.GetString()).ToArray();
            Assert.Equal(new[] { "team_member", "send_message", "wait_agent", "list_agents", "dmt_arrange" }, defaults);

            var stranger = await PostModeAsync(host, new { mode = "commander", expectedLeaderEpoch = epoch, commandId = "lm-stranger" }, "owner-stranger");
            Assert.Equal(403, stranger.Status);

            var stale = await PostModeAsync(host, new { mode = "commander", expectedLeaderEpoch = epoch + 50, commandId = "lm-stale" });
            Assert.Equal(409, stale.Status);
            Assert.Equal("stale_leader_epoch", stale.Json.GetProperty("error").GetProperty("code").GetString());

            var bad = await PostModeAsync(host, new { mode = "invalid-mode", expectedLeaderEpoch = epoch, commandId = "lm-bad" });
            Assert.Equal(400, bad.Status);
            Assert.Equal("invalid_leader_mode", bad.Json.GetProperty("error").GetProperty("code").GetString());

            var commander = await PostModeAsync(host, new { mode = "commander", expectedLeaderEpoch = epoch, commandId = "lm-commander" });
            Assert.Equal(200, commander.Status);
            Assert.Equal("commander", commander.Json.GetProperty("state").GetProperty("mode").GetString());
            Assert.True(commander.Json.GetProperty("state").GetProperty("commander").GetProperty("enabled").GetBoolean());
            var cmd = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/commander", OwnerToken, LeaderSession));
            using (var doc = JsonDocument.Parse(cmd.Body)) Assert.True(doc.RootElement.GetProperty("enabled").GetBoolean());
            await host.AuthorityCache.RefreshAsync("team1");
            Assert.Equal("commander", host.AuthorityCache.TryGet("team1").Snapshot!.LeaderMode);
            var gate = Gate(host);
            var registered = LeaderRegistration(host);
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "dmt_create").Allowed);
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "tdb_recall").Allowed);
            var deniedCommander = gate.AuthorizeTool(LeaderSession, registered, "team_member");
            Assert.True(deniedCommander.Denied);
            Assert.Equal("commander-tool-forbidden", deniedCommander.ReasonCode);

            // workspace whitelist extension through the existing commander API
            var ext = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/commander", OwnerToken, LeaderSession, new { enabled = true, whitelist = new[] { "dmt_*", "tdb_recall", "send_message" }, expectedLeaderEpoch = epoch, commandId = "lm-ext" }));
            Assert.Equal(200, ext.Status);
            await host.AuthorityCache.RefreshAsync("team1");
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "send_message").Allowed);

            var hero = await PostModeAsync(host, new { mode = "hero", expectedLeaderEpoch = epoch, commandId = "lm-hero" });
            Assert.Equal(200, hero.Status);
            var hs = hero.Json.GetProperty("state");
            Assert.Equal("hero", hs.GetProperty("mode").GetString());
            Assert.False(hs.GetProperty("commander").GetProperty("enabled").GetBoolean());
            Assert.Equal(5, hs.GetProperty("hero").GetProperty("toolBlacklist").GetArrayLength());
            await host.AuthorityCache.RefreshAsync("team1");
            Assert.Equal("hero", host.AuthorityCache.TryGet("team1").Snapshot!.LeaderMode);
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "dmt_create").Allowed);
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "dmt_list").Allowed);
            foreach (var banned in new[] { "team_member", "send_message", "wait_agent", "list_agents", "dmt_arrange" })
            {
                var d = gate.AuthorizeTool(LeaderSession, registered, banned);
                Assert.True(d.Denied, banned + " should be denied in hero mode");
                Assert.Equal("hero-tool-forbidden", d.ReasonCode);
            }

            // authority status exposes the mode policy for Node/UI synchronization
            var bootReq = new HttpRequestMessage(HttpMethod.Post, "/v1/bootstrap") { Content = new StringContent(JsonSerializer.Serialize(new { adapterInstanceId = "lm-test", bindings = new[] { new { sessionId = LeaderSession, teamId = "team1", role = "leader" } } }), Encoding.UTF8, "application/json") };
            bootReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", "adapter-mod");
            var boot = await SendAsync(host, bootReq);
            Assert.Equal(200, boot.Status);
            var authReq = new HttpRequestMessage(HttpMethod.Get, "/v1/session/" + LeaderSession + "/authority");
            authReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", "admin-mod");
            var auth = await SendAsync(host, authReq);
            Assert.Equal(200, auth.Status);
            using (var doc = JsonDocument.Parse(auth.Body))
            {
                var root = doc.RootElement;
                Assert.True(root.GetProperty("authorizable").GetBoolean());
                Assert.Equal("hero", root.GetProperty("leaderMode").GetString());
                Assert.True(root.GetProperty("leaderModeValid").GetBoolean());
                Assert.Equal(5, root.GetProperty("heroToolBlacklist").GetArrayLength());
                var visible = root.GetProperty("visibleFixedTools").EnumerateArray().Select(x => x.GetString()).ToList();
                Assert.Contains("dmt_create", visible);
                Assert.DoesNotContain("dmt_arrange", visible);
                Assert.True(root.GetProperty("toolPolicyRevision").GetInt64() >= 1);
            }

            var custom = await PostModeAsync(host, new { mode = "hero", heroToolBlacklist = new[] { "send_message", "dmt_list" }, expectedLeaderEpoch = epoch, commandId = "lm-hero-custom" });
            Assert.Equal(200, custom.Status);
            await host.AuthorityCache.RefreshAsync("team1");
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "send_message").Denied);
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "dmt_list").Denied);
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "dmt_arrange").Allowed);

            var fallback = await PostModeAsync(host, new { mode = "hero", heroToolBlacklist = new[] { "", "bad name!" }, expectedLeaderEpoch = epoch, commandId = "lm-hero-invalid" });
            Assert.Equal(200, fallback.Status);
            var fs = fallback.Json.GetProperty("state").GetProperty("hero");
            Assert.True(fs.GetProperty("fallbackToDefault").GetBoolean());
            Assert.Equal(5, fs.GetProperty("toolBlacklist").GetArrayLength());
            await host.AuthorityCache.RefreshAsync("team1");
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "dmt_arrange").Denied);

            var normal = await PostModeAsync(host, new { mode = "normal", expectedLeaderEpoch = epoch, commandId = "lm-normal" });
            Assert.Equal(200, normal.Status);
            Assert.Equal("normal", normal.Json.GetProperty("state").GetProperty("mode").GetString());
            await host.AuthorityCache.RefreshAsync("team1");
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "team_member").Allowed);
            Assert.True(gate.AuthorizeTool(LeaderSession, registered, "dmt_arrange").Allowed);

            // hero persists across a Host restart, then leader rebind resets it to normal
            var hero2 = await PostModeAsync(host, new { mode = "hero", expectedLeaderEpoch = epoch, commandId = "lm-hero-persist" });
            Assert.Equal(200, hero2.Status);
            await host.StopAsync();
        }
        var host2 = await StartAsync(ws, teams);
        await using (host2)
        {
            await host2.WaitReadyAsync();
            var persisted = await ModeAsync(host2);
            Assert.Equal("hero", persisted.GetProperty("mode").GetString());
            await host2.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).BindLeaderAsync("owner-leader-2");
            await host2.AuthorityCache.RefreshAsync("team1");
            var snapshot = host2.AuthorityCache.TryGet("team1").Snapshot!;
            Assert.Equal("normal", snapshot.LeaderMode);
            Assert.True(snapshot.LeaderModeValid);
            Assert.Equal("owner-leader-2", snapshot.LeaderSessionId);
            Assert.False(snapshot.CommanderEnabled);
            var gate2 = Gate(host2);
            var old = new RegisteredSession { SessionId = LeaderSession, AdapterInstanceId = "test", Binding = new SessionBinding("team1", "leader", null), LeaderEpochAtRegistration = snapshot.LeaderEpoch };
            Assert.Equal("authority_stale", gate2.AuthorizeTool(LeaderSession, old, "dmt_list").ErrorCode);
            var fresh = LeaderRegistration(host2, "owner-leader-2");
            Assert.True(gate2.AuthorizeTool("owner-leader-2", fresh, "team_member").Allowed);
        }
    }

    [Fact]
    public void Leader_mode_corrupt_state_and_legacy_commander_mapping_fail_closed_without_leaking_restrictions()
    {
        var corrupted = new AuthoritySnapshot { TeamId = "team1", LeaderMode = "invalid", LeaderModeValid = false };
        var eval = LeaderPolicy.EvaluateLeaderTool(corrupted, "leader", "dmt_list");
        Assert.False(eval.Allowed);
        Assert.Equal("leader_mode_state_invalid", eval.DenyCode);
        Assert.True(LeaderPolicy.EvaluateLeaderTool(corrupted, "member", "dmt_list").Allowed);

        var state = new TeamState { TeamId = "team1", Initialized = true, LeaderSessionId = "s1", LeaderEpoch = 2, AuthoritySeq = 2, Incarnation = "inc", Status = "active", CommanderEnabled = true, Commander = new CommanderState { Enabled = true, UpdatedAtMs = 100 }, LeaderMode = new LeaderModeState { Mode = "corrupt", UpdatedAtMs = 100 } };
        var snapshot = TeamAuthority.SnapshotOf(state);
        Assert.False(snapshot.LeaderModeValid);
        Assert.Equal("invalid", snapshot.LeaderMode);
        Assert.False(LeaderPolicy.EvaluateLeaderTool(snapshot, "leader", "dmt_create").Allowed);

        var legacy = new TeamState { TeamId = "team1", Initialized = true, LeaderSessionId = "s1", LeaderEpoch = 2, AuthoritySeq = 2, Incarnation = "inc", Status = "active", CommanderEnabled = true, Commander = new CommanderState { Enabled = true, UpdatedAtMs = 100 } };
        var legacySnapshot = TeamAuthority.SnapshotOf(legacy);
        Assert.Equal("commander", legacySnapshot.LeaderMode);
        Assert.True(legacySnapshot.LeaderModeValid);
        Assert.False(LeaderPolicy.EvaluateLeaderTool(legacySnapshot, "leader", "team_member").Allowed);

        var plain = new TeamState { TeamId = "team1", Initialized = true, LeaderSessionId = "s1", LeaderEpoch = 2, AuthoritySeq = 2, Incarnation = "inc", Status = "active" };
        var plainSnapshot = TeamAuthority.SnapshotOf(plain);
        Assert.Equal("normal", plainSnapshot.LeaderMode);
        Assert.True(LeaderPolicy.EvaluateLeaderTool(plainSnapshot, "leader", "team_member").Allowed);
        Assert.True(LeaderPolicy.EvaluateLeaderTool(plainSnapshot, "leader", "dmt_create").Allowed);
    }
}
