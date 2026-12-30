using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class T5bReadyToRestTests
{
    private const string OwnerToken = "owner-t5b-token-0123456789abcdef";
    private const string AdapterToken = "adapter-t5b-token-0123456789abcdef";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws)
    {
        var options = ws.Options(Array.Empty<TeamRegistration>());
        var host = await HostHandle.StartFromOptionsAsync(options, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddDshMossTeamToolFacade();
            services.AddDshMossTeamHooks(new HooksOptions { AdapterToken = AdapterToken, PanelToken = AdapterToken + "-panel", AdminToken = AdapterToken + "-admin" });
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
        await host.WaitReadyAsync();
        return host;
    }

    private static string TeamIdFor(string root)
    {
        var key = TeamPathPolicy.NormalizePath(root).Replace('\\', '/').TrimEnd('/').ToLowerInvariant();
        var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();
        return "ws-" + digest[..24];
    }

    private static HttpRequestMessage OwnerRequest(HttpMethod method, string path, string session, object? body = null)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", OwnerToken);
        request.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is not null) request.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return request;
    }

    private static HttpRequestMessage AdapterRequest(HttpMethod method, string path, object? body = null)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", AdapterToken);
        if (body is not null) request.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return request;
    }

    private static async Task<(int Status, string Body, JsonElement Json)> SendAsync(HostHandle host, HttpRequestMessage request)
    {
        using var response = await host.Client.SendAsync(request);
        var body = await response.Content.ReadAsStringAsync();
        JsonElement json = default;
        try { using var doc = JsonDocument.Parse(body); json = doc.RootElement.Clone(); } catch { }
        return ((int)response.StatusCode, body, json);
    }

    [Fact]
    public async Task Ready_to_rest_owner_endpoints_validate_leader_member_session_revisions_noop_and_conflicts()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ready-rest");
        var host = await StartAsync(ws);
        await using var lifetime = host;
        var teamId = TeamIdFor(root);
        var boot = await SendAsync(host, OwnerRequest(HttpMethod.Post, "/v1/workspace-teams/bootstrap", "sess-leader", new { workspaceRoot = root }));
        Assert.True(boot.Status == 200, boot.Body);
        var registered = await SendAsync(host, AdapterRequest(HttpMethod.Post, "/v1/bootstrap", new { adapterInstanceId = "t5b-rest-adapter", bindings = new[] { new { sessionId = "sess-leader", teamId, role = "leader" }, new { sessionId = "sess-dev", teamId, role = "member" } } }));
        Assert.True(registered.Status == 200, registered.Body);
        var collab = await SendAsync(host, OwnerRequest(HttpMethod.Get, $"/v1/teams/{teamId}/collaboration", "sess-leader"));
        Assert.True(collab.Status == 200, collab.Body);
        var epoch = collab.Json.GetProperty("leader").GetProperty("leaderEpoch").GetInt64();
        var roster = collab.Json.GetProperty("rosterRevision").GetInt64();
        var upsert = await SendAsync(host, OwnerRequest(HttpMethod.Post, $"/v1/teams/{teamId}/collaboration/members/upsert", "sess-leader", new { memberId = "dev-1", name = "dev-1", role = "member", sessionId = "sess-dev", expectedRosterRevision = roster, expectedLeaderEpoch = epoch, commandId = "t5b-upsert-1" }));
        Assert.True(upsert.Status == 200, upsert.Body);
        var rosterAfter = upsert.Json.GetProperty("rosterRevision").GetInt64();
        var path = $"/v1/teams/{teamId}/members/ready-to-rest";
        var query = path + "?memberId=dev-1&sessionId=sess-dev";
        var initial = await SendAsync(host, OwnerRequest(HttpMethod.Get, query, "sess-leader"));
        Assert.True(initial.Status == 200, initial.Body);
        Assert.False(initial.Json.GetProperty("readyToRest").GetBoolean());
        var rev0 = initial.Json.GetProperty("memberRevision").GetInt64();
        Assert.Equal(rev0, initial.Json.GetProperty("membershipRevision").GetInt64());
        Assert.Equal(rosterAfter, initial.Json.GetProperty("rosterRevision").GetInt64());
        Assert.Equal(epoch, initial.Json.GetProperty("leaderEpoch").GetInt64());

        var setTrue = await SendAsync(host, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { memberId = "dev-1", sessionId = "sess-dev", ready = true, expectedRosterRevision = rosterAfter, expectedLeaderEpoch = epoch }));
        Assert.True(setTrue.Status == 200, setTrue.Body);
        Assert.True(setTrue.Json.GetProperty("readyToRest").GetBoolean());
        Assert.True(setTrue.Json.GetProperty("changed").GetBoolean());
        var rev1 = setTrue.Json.GetProperty("memberRevision").GetInt64();
        Assert.True(rev1 > rev0);
        var afterTrue = await SendAsync(host, OwnerRequest(HttpMethod.Get, query, "sess-leader"));
        Assert.True(afterTrue.Status == 200, afterTrue.Body);
        Assert.True(afterTrue.Json.GetProperty("readyToRest").GetBoolean());
        Assert.Equal(rev1, afterTrue.Json.GetProperty("memberRevision").GetInt64());

        var replay = await SendAsync(host, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { memberId = "dev-1", sessionId = "sess-dev", ready = true, expectedRosterRevision = rosterAfter, expectedLeaderEpoch = epoch }));
        Assert.True(replay.Status == 200, replay.Body);
        Assert.False(replay.Json.GetProperty("changed").GetBoolean());
        Assert.Equal(rev1, replay.Json.GetProperty("memberRevision").GetInt64());

        var clear = await SendAsync(host, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { memberId = "dev-1", sessionId = "sess-dev", ready = false, expectedRosterRevision = rosterAfter, expectedLeaderEpoch = epoch }));
        Assert.True(clear.Status == 200, clear.Body);
        Assert.False(clear.Json.GetProperty("readyToRest").GetBoolean());
        Assert.True(clear.Json.GetProperty("changed").GetBoolean());
        var rev2 = clear.Json.GetProperty("memberRevision").GetInt64();
        Assert.True(rev2 > rev1);
        var clearReplay = await SendAsync(host, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { memberId = "dev-1", sessionId = "sess-dev", ready = false, expectedRosterRevision = rosterAfter, expectedLeaderEpoch = epoch }));
        Assert.True(clearReplay.Status == 200, clearReplay.Body);
        Assert.False(clearReplay.Json.GetProperty("changed").GetBoolean());
        Assert.Equal(rev2, clearReplay.Json.GetProperty("memberRevision").GetInt64());

        var badEpoch = await SendAsync(host, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { memberId = "dev-1", sessionId = "sess-dev", ready = true, expectedRosterRevision = rosterAfter, expectedLeaderEpoch = epoch + 1 }));
        Assert.Equal(409, badEpoch.Status);
        Assert.Equal("leader_epoch_conflict", badEpoch.Json.GetProperty("error").GetProperty("code").GetString());
        var badRoster = await SendAsync(host, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { memberId = "dev-1", sessionId = "sess-dev", ready = true, expectedRosterRevision = rosterAfter + 1, expectedLeaderEpoch = epoch }));
        Assert.Equal(409, badRoster.Status);
        Assert.Equal("roster_revision_conflict", badRoster.Json.GetProperty("error").GetProperty("code").GetString());
        var badSession = await SendAsync(host, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { memberId = "dev-1", sessionId = "sess-other", ready = true, expectedRosterRevision = rosterAfter, expectedLeaderEpoch = epoch }));
        Assert.Equal(409, badSession.Status);
        Assert.Equal("member_session_mismatch", badSession.Json.GetProperty("error").GetProperty("code").GetString());
        var missingReady = await SendAsync(host, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { memberId = "dev-1", sessionId = "sess-dev", expectedRosterRevision = rosterAfter, expectedLeaderEpoch = epoch }));
        Assert.Equal(400, missingReady.Status);
        var unknownField = await SendAsync(host, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { memberId = "dev-1", sessionId = "sess-dev", ready = true, expectedRosterRevision = rosterAfter, expectedLeaderEpoch = epoch, raw = "x" }));
        Assert.Equal(400, unknownField.Status);

        var adapterCall = await SendAsync(host, AdapterRequest(HttpMethod.Post, path, new { memberId = "dev-1", sessionId = "sess-dev", ready = true, expectedRosterRevision = rosterAfter, expectedLeaderEpoch = epoch }));
        Assert.True(adapterCall.Status == 401 || adapterCall.Status == 403);
        var intruder = await SendAsync(host, OwnerRequest(HttpMethod.Get, query, "sess-intruder"));
        Assert.True(intruder.Status == 401 || intruder.Status == 403);
        var nonOwnerGet = await SendAsync(host, AdapterRequest(HttpMethod.Get, query));
        Assert.True(nonOwnerGet.Status == 401 || nonOwnerGet.Status == 403);

        var grain = await host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey(teamId, "dev-1")).GetAsync();
        Assert.False(grain.ReadyToRest);
        Assert.Equal(rev2, grain.Rev);
    }
}
