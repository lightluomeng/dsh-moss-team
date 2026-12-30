using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class WorkspaceTeamClaimEndpointTests
{
    private const string OwnerToken = "owner-onboarding-secret-0123456789";
    private const string OwnerA = "session-11111111-2222-3333-4444-555555555555";
    private const string OwnerB = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    private static HttpRequestMessage Request(HttpMethod method, string path, string session, object? body = null)
    {
        var req = new HttpRequestMessage(method, path);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", OwnerToken);
        req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is not null) req.Content = new StringContent(body is string s ? s : JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task<(int Status, string Body)> SendAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task Ensure_returns_pending_claim_for_another_session_then_claim_migrates_and_binds_leader()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("claimable");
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

        var first = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/ensure", OwnerA, new { workspaceRoot = root }));
        Assert.True(first.Status == 200, first.Body);
        using (var doc = JsonDocument.Parse(first.Body))
        {
            Assert.Equal(OwnerA, doc.RootElement.GetProperty("teamId").GetString());
            Assert.True(doc.RootElement.GetProperty("created").GetBoolean());
            Assert.Equal(OwnerA, doc.RootElement.GetProperty("leaderSessionId").GetString());
        }

        var blocked = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/ensure", OwnerB, new { workspaceRoot = root }));
        Assert.True(blocked.Status == 409, blocked.Body);
        using (var doc = JsonDocument.Parse(blocked.Body))
        {
            Assert.Equal("pending_claim", doc.RootElement.GetProperty("error").GetProperty("code").GetString());
            var candidates = doc.RootElement.GetProperty("pendingClaim").GetProperty("candidates");
            Assert.Equal(1, candidates.GetArrayLength());
            Assert.Equal(OwnerA, candidates[0].GetProperty("teamId").GetString());
            Assert.Equal(OwnerA, candidates[0].GetProperty("leaderSessionId").GetString());
            Assert.False(candidates[0].GetProperty("legacy").GetBoolean());
        }
        Assert.False(host.RegistryProvider.Current.TryGet(OwnerB, out _));

        var claim = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/claim", OwnerB, new { teamId = OwnerA }));
        Assert.True(claim.Status == 200, claim.Body);
        using (var doc = JsonDocument.Parse(claim.Body))
        {
            Assert.True(doc.RootElement.GetProperty("claimed").GetBoolean());
            Assert.Equal(OwnerB, doc.RootElement.GetProperty("teamId").GetString());
            Assert.Equal(OwnerA, doc.RootElement.GetProperty("migratedFrom").GetString());
            Assert.Equal(OwnerB, doc.RootElement.GetProperty("leaderSessionId").GetString());
            Assert.False(doc.RootElement.GetProperty("alreadyOwned").GetBoolean());
        }
        Assert.True(host.RegistryProvider.Current.TryGet(OwnerA, out var oldTeam));
        Assert.True(host.RegistryProvider.Current.TryGet(OwnerB, out var newTeam));
        Assert.NotEqual(oldTeam.DbPathResolved, newTeam.DbPathResolved);

        var ensuredAgain = await SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/ensure", OwnerB, new { workspaceRoot = root }));
        Assert.True(ensuredAgain.Status == 200, ensuredAgain.Body);
        using (var doc = JsonDocument.Parse(ensuredAgain.Body))
        {
            Assert.Equal(OwnerB, doc.RootElement.GetProperty("teamId").GetString());
            Assert.Equal(OwnerB, doc.RootElement.GetProperty("leaderSessionId").GetString());
        }
    }
}
