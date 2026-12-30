using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class T6RecordingAuditSink : IHookAuditSink
{
    private readonly object _gate = new();
    private readonly List<HookAuditToolCallCandidate> _calls = new();
    public IReadOnlyList<HookAuditToolCallCandidate> Calls { get { lock (_gate) return _calls.ToList(); } }
    public ValueTask RecordToolCallAsync(HookAuditToolCallCandidate toolCall, CancellationToken cancellationToken = default)
    {
        lock (_gate) _calls.Add(toolCall);
        return ValueTask.CompletedTask;
    }
}

public sealed class T6BootstrapTests
{
    private const string OwnerToken = "owner-t6-token-0123456789abcdef";
    private const string AdapterToken = "adapter-t6-token-0123456789abcdef";
    private const string PanelToken = "panel-t6-token-0123456789abcdef";
    private const string AdminToken = "admin-t6-token-0123456789abcdef";

    private static async Task<(HostHandle Host, T6RecordingAuditSink Audit)> StartAsync(TestWorkspace ws)
    {
        var audit = new T6RecordingAuditSink();
        var options = ws.Options(Array.Empty<TeamRegistration>());
        var host = await HostHandle.StartFromOptionsAsync(options, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddDshMossTeamToolFacade();
            services.AddDshMossTeamHooks(new HooksOptions { AdapterToken = AdapterToken, PanelToken = PanelToken, AdminToken = AdminToken });
            services.AddSingleton<IHookAuditSink>(audit);
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
        await host.WaitReadyAsync();
        return (host, audit);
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

    private static HttpRequestMessage AdapterRequest(HttpMethod method, string path, string? session, object? body = null, string? bearer = null)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", bearer ?? AdapterToken);
        if (session is not null) request.Headers.Add("X-Moss-Session-Id", session);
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

    private static Task<(int Status, string Body, JsonElement Json)> BootstrapAsync(HostHandle host, string root, string session, object? body = null)
        => SendAsync(host, OwnerRequest(HttpMethod.Post, "/v1/workspace-teams/bootstrap", session, body ?? new { workspaceRoot = root }));

    private static async Task<string> RegisterAsync(HostHandle host, string teamId, string session, string role)
    {
        var response = await SendAsync(host, AdapterRequest(HttpMethod.Post, "/v1/bootstrap", null, new
        {
            adapterInstanceId = "t6-test-adapter",
            bindings = new[] { new { sessionId = session, teamId, role } },
        }));
        if (response.Status != 200) throw new InvalidOperationException("register_failed status=" + response.Status + " body=" + response.Body);
        return response.Json.GetProperty("sessionTokens").GetProperty(session).GetString()!;
    }

    private static Task<(int Status, string Body, JsonElement Json)> ToolAsync(HostHandle host, string teamId, string toolName, string session, object arguments, string commandId)
        => SendAsync(host, AdapterRequest(HttpMethod.Post, $"/v1/teams/{teamId}/tools/{toolName}", session, new { toolVersion = "1", arguments, commandId }));

    [Fact]
    public async Task First_board_bootstrap_creates_workspace_team_binds_leader_once_and_board_init_creates_root_only_when_title_given()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("fresh");
        var (host, audit) = await StartAsync(ws);
        await using var hostLifetime = host;
        var teamId = TeamIdFor(root);
        var first = await BootstrapAsync(host, root, "sess-first");
        Assert.True(first.Status == 200, first.Body);
        Assert.True(first.Json.GetProperty("ok").GetBoolean());
        Assert.Equal(teamId, first.Json.GetProperty("teamId").GetString());
        Assert.True(first.Json.GetProperty("created").GetBoolean());
        Assert.False(first.Json.GetProperty("alreadyBound").GetBoolean());
        Assert.Equal("sess-first", first.Json.GetProperty("leaderSessionId").GetString());
        var leaderEpoch = first.Json.GetProperty("leaderEpoch").GetInt64();
        Assert.True(leaderEpoch > 0);
        var state = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync();
        Assert.True(state.Initialized);
        Assert.Equal("sess-first", state.LeaderSessionId);
        Assert.Equal(leaderEpoch, state.LeaderEpoch);
        Assert.True(host.AuthorityCache.IsWarm(teamId));
        Assert.True(host.RegistryProvider.Current!.TryGet(teamId, out _));

        var sessionToken = await RegisterAsync(host, teamId, "sess-first", "leader");
        Assert.False(string.IsNullOrWhiteSpace(sessionToken));
        var init = await ToolAsync(host, teamId, "dmt_board_init", "sess-first", new { }, "t6-init-1");
        Assert.True(init.Status == 200, init.Body);
        Assert.True(init.Json.GetProperty("ok").GetBoolean());
        var result = init.Json.GetProperty("result").GetProperty("data");
        Assert.False(result.GetProperty("created").GetBoolean());
        Assert.Equal(JsonValueKind.Null, result.GetProperty("taskId").ValueKind);
        Assert.Equal(JsonValueKind.Null, result.GetProperty("node").ValueKind);
        Assert.True(result.GetProperty("initialized").GetBoolean());
        Assert.True(result.GetProperty("leaderBound").GetBoolean());
        var board = await host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync();
        Assert.Empty(board.RootIds);

        var titled = await ToolAsync(host, teamId, "dmt_board_init", "sess-first", new { title = "发布场景" }, "t6-init-title");
        Assert.True(titled.Status == 200, titled.Body);
        var result2 = titled.Json.GetProperty("result").GetProperty("data");
        Assert.True(result2.GetProperty("created").GetBoolean());
        Assert.Equal("m1", result2.GetProperty("taskId").GetString());
        Assert.Equal("发布场景", result2.GetProperty("node").GetProperty("title").GetString());
        board = await host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync();
        Assert.Equal(new[] { "m1" }, board.RootIds.ToArray());

        var second = await BootstrapAsync(host, root, "sess-first");
        Assert.True(second.Status == 200, second.Body);
        Assert.False(second.Json.GetProperty("created").GetBoolean());
        Assert.True(second.Json.GetProperty("alreadyBound").GetBoolean());
        Assert.Equal("sess-first", second.Json.GetProperty("leaderSessionId").GetString());
        Assert.Equal(leaderEpoch, second.Json.GetProperty("leaderEpoch").GetInt64());
        var stateAfterReplay = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync();
        Assert.Equal(leaderEpoch, stateAfterReplay.LeaderEpoch);
        Assert.Equal("sess-first", stateAfterReplay.LeaderSessionId);

        var initReplay = await ToolAsync(host, teamId, "dmt_board_init", "sess-first", new { title = "发布场景" }, "t6-init-2");
        Assert.True(initReplay.Status == 200, initReplay.Body);
        var replayResult = initReplay.Json.GetProperty("result").GetProperty("data");
        Assert.False(replayResult.GetProperty("created").GetBoolean());
        Assert.Equal("m1", replayResult.GetProperty("taskId").GetString());
        var boardAfterReplay = await host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync();
        Assert.Single(boardAfterReplay.RootIds);

        var calls = audit.Calls;
        Assert.Contains(calls, call => call.Context.HookName == "ops" && call.ToolName == "ops.workspace.bootstrap" && call.Status == "pending");
        Assert.Contains(calls, call => call.ToolName == "ops.workspace.bootstrap" && call.Status == "ok" && call.Outcome == "allow");
        Assert.Contains(calls, call => call.ToolName == "dmt_board_init" && call.Status == "ok" && call.Context.SessionId == "sess-first" && call.Context.Role == "leader");
        var serialized = JsonSerializer.Serialize(calls.Select(call => new { call.ToolName, call.Status, call.Outcome, call.ErrorCode, Session = call.Context.SessionId, call.Context.Role, call.Context.TeamId, call.CommandId }));
        Assert.DoesNotContain(OwnerToken, serialized);
        Assert.DoesNotContain(AdapterToken, serialized);
        Assert.DoesNotContain("Bearer", serialized);
    }

    [Fact]
    public async Task Bootstrap_for_another_session_is_conflict_and_never_rebinds_leader_or_adds_root()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("bound");
        var (host, audit) = await StartAsync(ws);
        await using var _ = host;
        var teamId = TeamIdFor(root);
        var first = await BootstrapAsync(host, root, "sess-owner");
        Assert.True(first.Status == 200, first.Body);
        var leaderEpoch = first.Json.GetProperty("leaderEpoch").GetInt64();
        await RegisterAsync(host, teamId, "sess-owner", "leader");
        Assert.True((await ToolAsync(host, teamId, "dmt_board_init", "sess-owner", new { title = " Board " }, "t6-owner-init")).Status == 200);

        var hijack = await BootstrapAsync(host, root, "sess-intruder");
        Assert.Equal(409, hijack.Status);
        Assert.Equal("workspace_already_bound", hijack.Json.GetProperty("error").GetProperty("code").GetString());
        var state = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync();
        Assert.Equal("sess-owner", state.LeaderSessionId);
        Assert.Equal(leaderEpoch, state.LeaderEpoch);
        Assert.Equal(1, state.LeaderHistory.Count);
        var board = await host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync();
        Assert.Single(board.RootIds);
        Assert.Contains(audit.Calls, call => call.ToolName == "ops.workspace.bootstrap" && call.Status == "error" && call.ErrorCode == "workspace_already_bound" && call.Context.SessionId == "sess-intruder");
        Assert.DoesNotContain(audit.Calls, call => call.ToolName == "dmt_board_init" && call.Context.SessionId == "sess-intruder");
    }

    [Fact]
    public async Task Concurrent_bootstrap_same_workspace_has_exactly_one_winner_and_loser_is_conflict()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("race");
        var (host, _) = await StartAsync(ws);
        await using var hostLifetimeRace = host;
        var teamId = TeamIdFor(root);
        var tasks = new[] { "sess-race-a", "sess-race-b", "sess-race-c" }.Select(session => BootstrapAsync(host, root, session)).ToArray();
        var results = await Task.WhenAll(tasks);
        var winners = results.Where(result => result.Status == 200).ToList();
        var losers = results.Where(result => result.Status == 409).ToList();
        Assert.Single(winners);
        Assert.Equal(2, losers.Count);
        Assert.All(losers, loser => Assert.Equal("workspace_already_bound", loser.Json.GetProperty("error").GetProperty("code").GetString()));
        var winnerSession = winners[0].Json.GetProperty("leaderSessionId").GetString()!;
        Assert.True(winners[0].Json.GetProperty("created").GetBoolean());
        var state = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync();
        Assert.Equal(winnerSession, state.LeaderSessionId);
        Assert.Equal(1, state.LeaderHistory.Count);
        Assert.True(state.Initialized);
        Assert.True(host.AuthorityCache.IsWarm(teamId));
        await RegisterAsync(host, teamId, winnerSession, "leader");
        var init = await ToolAsync(host, teamId, "dmt_board_init", winnerSession, new { title = "Board" }, "t6-race-init");
        Assert.True(init.Status == 200, init.Body);
        Assert.True(init.Json.GetProperty("result").GetProperty("data").GetProperty("created").GetBoolean());
        var board = await host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync();
        Assert.Single(board.RootIds);
    }

    [Fact]
    public async Task Bootstrap_requires_owner_authentication_valid_workspace_and_member_cannot_call_board_init()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("guarded");
        var (host, audit) = await StartAsync(ws);
        await using var hostLifetimeGuarded = host;
        var teamId = TeamIdFor(root);
        var missing = await SendAsync(host, new HttpRequestMessage(HttpMethod.Post, "/v1/workspace-teams/bootstrap") { Content = new StringContent(JsonSerializer.Serialize(new { workspaceRoot = root }), Encoding.UTF8, "application/json") });
        Assert.Equal(401, missing.Status);
        var adapterAsOwner = await SendAsync(host, AdapterRequest(HttpMethod.Post, "/v1/workspace-teams/bootstrap", "sess-a", new { workspaceRoot = root }));
        Assert.Equal(401, adapterAsOwner.Status);
        var badSession = await SendAsync(host, OwnerRequest(HttpMethod.Post, "/v1/workspace-teams/bootstrap", "-bad", new { workspaceRoot = root }));
        Assert.Equal(401, badSession.Status);
        var noRoot = await BootstrapAsync(host, root, "sess-a", new { });
        Assert.Equal(400, noRoot.Status);
        Assert.Equal("workspace_required", noRoot.Json.GetProperty("error").GetProperty("code").GetString());
        var missingRoot = Path.Combine(ws.Root, "does-not-exist");
        var missingDir = await BootstrapAsync(host, missingRoot, "sess-a");
        Assert.Equal(404, missingDir.Status);
        Assert.False(host.RegistryProvider.Current!.TryGet(teamId, out _));

        var leader = await BootstrapAsync(host, root, "sess-leader");
        Assert.True(leader.Status == 200, leader.Body);
        await RegisterAsync(host, teamId, "sess-leader", "leader");
        await RegisterAsync(host, teamId, "sess-member", "member");
        var denied = await ToolAsync(host, teamId, "dmt_board_init", "sess-member", new { }, "t6-member-init");
        Assert.Equal(403, denied.Status);
        Assert.Contains("ROLE_FORBIDDEN", denied.Body);
        var board = await host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync();
        Assert.Empty(board.RootIds);
        Assert.Equal("sess-leader", (await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync()).LeaderSessionId);
        Assert.NotEmpty(audit.Calls);
    }

    [Fact]
    public async Task Ensure_rejects_rebinding_an_already_bound_workspace_and_keeps_leader_epoch_and_roots()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ensure-guard");
        var (host, audit) = await StartAsync(ws);
        await using var hostLifetime = host;
        var teamId = TeamIdFor(root);
        var first = await SendAsync(host, OwnerRequest(HttpMethod.Post, "/v1/workspace-teams/ensure", "sess-ensure-first", new { workspaceRoot = root }));
        Assert.True(first.Status == 200, first.Body);
        Assert.Equal("sess-ensure-first", first.Json.GetProperty("leaderSessionId").GetString());
        var stateBefore = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync();
        var intruder = await SendAsync(host, OwnerRequest(HttpMethod.Post, "/v1/workspace-teams/ensure", "sess-ensure-intruder", new { workspaceRoot = root }));
        Assert.Equal(409, intruder.Status);
        Assert.Equal("workspace_already_bound", intruder.Json.GetProperty("error").GetProperty("code").GetString());
        var stateAfter = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync();
        Assert.Equal("sess-ensure-first", stateAfter.LeaderSessionId);
        Assert.Equal(stateBefore.LeaderEpoch, stateAfter.LeaderEpoch);
        Assert.Equal(stateBefore.LeaderHistory.Count, stateAfter.LeaderHistory.Count);
        var replay = await SendAsync(host, OwnerRequest(HttpMethod.Post, "/v1/workspace-teams/ensure", "sess-ensure-first", new { workspaceRoot = root }));
        Assert.True(replay.Status == 200, replay.Body);
        Assert.Equal("sess-ensure-first", replay.Json.GetProperty("leaderSessionId").GetString());
        var stateAfterReplay = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync();
        Assert.Equal(stateBefore.LeaderSessionId, stateAfterReplay.LeaderSessionId);
        Assert.Equal(stateBefore.LeaderEpoch, stateAfterReplay.LeaderEpoch);
        Assert.Equal(stateBefore.AuthoritySeq, stateAfterReplay.AuthoritySeq);
        Assert.Equal(stateBefore.LeaderHistory.Count, stateAfterReplay.LeaderHistory.Count);
    }
}
