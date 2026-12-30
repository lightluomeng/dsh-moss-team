using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class SessionResetLeaderTakeoverTests
{
    private const string OwnerToken = "owner-takeover-secret-0123456789";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws)
    {
        var staticRoot = ws.Workspace("static");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, configure: options => options.HealthCheckIntervalMs = 100, configureServices: services =>
        {
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
        await host.WaitReadyAsync();
        return host;
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, string? session, object? body = null, string? token = OwnerToken)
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

    private static async Task<(string TeamId, string LeaderSessionId, long LeaderEpoch)> EnsureAsync(HostHandle host, string root, string session)
    {
        var ensure = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/ensure", session, new { workspaceRoot = root }));
        Assert.Equal(200, ensure.Status);
        using var doc = JsonDocument.Parse(ensure.Body);
        return (doc.RootElement.GetProperty("teamId").GetString()!, doc.RootElement.GetProperty("leaderSessionId").GetString()!, doc.RootElement.GetProperty("leaderEpoch").GetInt64());
    }

    [Fact]
    public async Task Leader_takeover_rebinds_team_leader_with_epoch_cas_and_is_idempotent_for_the_new_leader()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        var root = ws.Workspace("reset-ws");
        var oldLeader = "session-old-leader";
        var newLeader = "session-new-leader";
        var (teamId, boundLeader, epoch) = await EnsureAsync(host, root, oldLeader);
        Assert.Equal(oldLeader, boundLeader);

        var takeover = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/leader-takeover", newLeader, new { workspaceRoot = root, fromSessionId = oldLeader, expectedLeaderEpoch = epoch, reason = "session-reset" }));
        Assert.Equal(200, takeover.Status);
        using (var doc = JsonDocument.Parse(takeover.Body))
        {
            var r = doc.RootElement;
            Assert.True(r.GetProperty("ok").GetBoolean());
            Assert.Equal(teamId, r.GetProperty("teamId").GetString());
            Assert.Equal(newLeader, r.GetProperty("leaderSessionId").GetString());
            Assert.Equal(oldLeader, r.GetProperty("previousLeaderSessionId").GetString());
            Assert.Equal(epoch + 1, r.GetProperty("leaderEpoch").GetInt64());
            Assert.False(r.GetProperty("alreadyLeader").GetBoolean());
        }
        var state = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync();
        Assert.Equal(newLeader, state.LeaderSessionId);
        Assert.Equal(epoch + 1, state.LeaderEpoch);
        for (var i = 0; i < 50 && !host.AuthorityCache.TryGetWarmSnapshot(teamId, out var cached); i++) await Task.Delay(50);
        Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var warm));
        Assert.Equal(newLeader, warm!.LeaderSessionId);

        var replay = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/leader-takeover", newLeader, new { workspaceRoot = root, fromSessionId = oldLeader, expectedLeaderEpoch = epoch }));
        Assert.Equal(200, replay.Status);
        using (var doc = JsonDocument.Parse(replay.Body))
        {
            Assert.True(doc.RootElement.GetProperty("alreadyLeader").GetBoolean());
            Assert.Equal(newLeader, doc.RootElement.GetProperty("leaderSessionId").GetString());
            Assert.Equal(epoch + 1, doc.RootElement.GetProperty("leaderEpoch").GetInt64());
        }
        var afterReplay = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync();
        Assert.Equal(epoch + 1, afterReplay.LeaderEpoch);

        var staleFrom = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/leader-takeover", "session-third", new { workspaceRoot = root, fromSessionId = oldLeader, expectedLeaderEpoch = epoch + 1 }));
        Assert.Equal(409, staleFrom.Status);
        Assert.Contains("leader_changed", staleFrom.Body);
    }

    [Fact]
    public async Task Leader_takeover_rejects_stale_epoch_and_invalid_requests()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        var root = ws.Workspace("reset-ws-2");
        var oldLeader = "session-old-leader-2";
        var (teamId, _, epoch) = await EnsureAsync(host, root, oldLeader);

        var staleEpoch = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/leader-takeover", "session-new-leader-2", new { workspaceRoot = root, fromSessionId = oldLeader, expectedLeaderEpoch = epoch + 5 }));
        Assert.Equal(409, staleEpoch.Status);
        Assert.Contains("stale_leader_epoch", staleEpoch.Body);
        Assert.Equal(oldLeader, (await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync()).LeaderSessionId);

        var missingFrom = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/leader-takeover", "session-new-leader-2", new { workspaceRoot = root }));
        Assert.Equal(400, missingFrom.Status);
        var missingRoot = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/leader-takeover", "session-new-leader-2", new { fromSessionId = oldLeader }));
        Assert.Equal(400, missingRoot.Status);
        var missingWorkspace = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/leader-takeover", "session-new-leader-2", new { workspaceRoot = Path.Combine(ws.Root, "no-such-dir"), fromSessionId = oldLeader }));
        Assert.Equal(404, missingWorkspace.Status);
        var unauthenticated = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/leader-takeover", "session-new-leader-2", new { workspaceRoot = root, fromSessionId = oldLeader }, token: null));
        Assert.Equal(401, unauthenticated.Status);
        var unknownSession = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/leader-takeover", "session-other", new { workspaceRoot = root, fromSessionId = "session-not-leader", expectedLeaderEpoch = epoch }));
        Assert.Equal(409, unknownSession.Status);
        Assert.Equal(oldLeader, (await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync()).LeaderSessionId);
    }

    [Fact]
    public async Task Leader_takeover_migrates_the_session_team_to_the_new_leader_when_session_identity_is_enabled()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("reset-session-team");
        var oldLeader = "session-11111111-2222-3333-4444-555555555555";
        var newLeader = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        await using var host = await HostHandle.StartAsync(ws, Array.Empty<TeamRegistration>(), configure: options =>
        {
            options.SessionTeamIdentityEnabled = true;
            options.HealthCheckIntervalMs = 100;
        }, configureServices: services =>
        {
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
        await host.WaitReadyAsync();

        var oldTeamId = await EnsureAsync(host, root, oldLeader);
        Assert.Equal(oldLeader, oldTeamId.TeamId);

        var takeover = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/leader-takeover", newLeader, new { workspaceRoot = root, fromSessionId = oldLeader, teamId = oldLeader, reason = "session-reset" }));
        Assert.True(takeover.Status == 200, takeover.Body);
        using (var doc = JsonDocument.Parse(takeover.Body))
        {
            var r = doc.RootElement;
            Assert.True(r.GetProperty("ok").GetBoolean());
            Assert.Equal(newLeader, r.GetProperty("teamId").GetString());
            Assert.Equal(newLeader, r.GetProperty("leaderSessionId").GetString());
            Assert.True(r.GetProperty("migrated").GetBoolean());
            Assert.Equal(oldLeader, r.GetProperty("migratedFrom").GetString());
        }
        var state = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(newLeader)).GetStateAsync();
        Assert.Equal(newLeader, state.LeaderSessionId);
        Assert.True(host.RegistryProvider.Current.TryGet(newLeader, out _));
    }
}
