using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class ContextPruneTests
{
    private const string OwnerToken = "owner-modules-secret-0123456789";
    private const string AdapterToken = "adapter-mod";
    private const string LeaderSession = "owner-leader-1";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws)
    {
        var hooks = new HooksOptions { PanelToken = "panel-mod", AdminToken = "admin-mod", AdapterToken = AdapterToken };
        return await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } }, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
    }

    private static async Task<(int Status, string Body)> SendAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
    }

    private static HttpRequestMessage Owner(HttpMethod method, string path, object? body = null)
    {
        var req = new HttpRequestMessage(method, path);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", OwnerToken);
        req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, LeaderSession);
        if (body is not null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task BootstrapAsync(HostHandle host)
    {
        var init = await SendAsync(host, Owner(HttpMethod.Post, "/v1/teams/team1/tools/dmt_board_init", new { commandId = "cp-board-init", arguments = new { title = "Prune Board" } }));
        Assert.Equal(200, init.Status);
        await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).BindLeaderAsync(LeaderSession);
        var boot = new HttpRequestMessage(HttpMethod.Post, "/v1/bootstrap")
        {
            Content = new StringContent(JsonSerializer.Serialize(new { adapterInstanceId = "cp-tests", bindings = new[] { new { sessionId = LeaderSession, teamId = "team1", role = "leader" } } }), Encoding.UTF8, "application/json"),
        };
        boot.Headers.Authorization = new AuthenticationHeaderValue("Bearer", AdapterToken);
        var r = await SendAsync(host, boot);
        Assert.Equal(200, r.Status);
        await host.AuthorityCache.RefreshAsync("team1");
    }

    private static object Envelope(string requestId, int turn, params object[] candidates) => new
    {
        protocolVersion = "1.0", requestId, hookName = HookProtocol.ContextPrune, hook = "context-prune",
        session = new { sessionId = LeaderSession, trustedTeamBinding = new { teamId = "team1", role = "leader" } },
        toolCall = new { callId = "prune-turn-" + turn, toolName = HookProtocol.ContextPrune, args = new { turn, candidates } },
        occurredAtMs = 1798192000000L, seq = 1, idempotencyKey = requestId,
    };

    private static async Task<(int Status, JsonElement Body)> PruneAsync(HostHandle host, object envelope)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, "/v1/hooks/" + HookProtocol.ContextPrune) { Content = new StringContent(JsonSerializer.Serialize(envelope), Encoding.UTF8, "application/json") };
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", AdapterToken);
        var (status, body) = await SendAsync(host, req);
        return (status, JsonDocument.Parse(body).RootElement.Clone());
    }

    [Fact]
    public void Policy_defaults_and_parse_cover_turns_and_warnings()
    {
        var d = ContextPrunePolicy.Defaults;
        Assert.Equal(5, d.DefaultTurns);
        foreach (var tool in ContextPrunePolicy.SnapshotTools) Assert.Equal(1, d.TurnsFor(tool));
        foreach (var tool in new[] { "list_agents", "tasks_list", "read", "grep", "gitbash", "send_message", "mcp_bridge_call", "dmt_create", "dmt_change", "dmt_start" }) Assert.Equal(5, d.TurnsFor(tool));
        Assert.Equal(5, d.TurnsFor(""));
        Assert.Equal(5, d.TurnsFor(null));

        var parsed = ContextPrunePolicy.Parse("{\"defaultTurns\":3,\"rules\":[{\"tool\":\"dmt_summary\",\"turns\":0},{\"tool\":\"dmt_list\",\"turns\":2},{\"tool\":\"mcp_bridge_call\",\"turns\":7},{\"tool\":\"bad name\",\"turns\":1},{\"tool\":\"x\",\"turns\":-1}],\"revision\":4}");
        Assert.Equal(3, parsed.DefaultTurns);
        Assert.Equal(4, parsed.Revision);
        Assert.Equal(0, parsed.TurnsFor("dmt_summary"));
        Assert.Equal(2, parsed.TurnsFor("dmt_list"));
        Assert.Equal(7, parsed.TurnsFor("mcp_bridge_call"));
        Assert.Equal(3, parsed.TurnsFor("dmt_detail"));
        Assert.Equal(3, parsed.TurnsFor("read"));
        Assert.True(parsed.Warnings.Count >= 2);
        var broken = ContextPrunePolicy.Parse("{not json", d);
        Assert.Equal(5, broken.DefaultTurns);
        Assert.NotEmpty(broken.Warnings);
        Assert.Equal(5, ContextPrunePolicy.Parse(null).DefaultTurns);
    }

    [Fact]
    public void Engine_prunes_by_age_and_policy_and_ledger_is_idempotent()
    {
        ContextPruneLedger.ResetForTests();
        var policy = new ContextPrunePolicy(5, [new ContextPruneRule("dmt_list", 1), new ContextPruneRule("dmt_summary", 1)], 0, []);
        var draft = ContextPruneEngine.TryParse(JsonSerializer.Serialize(new { turn = 10, candidates = new object[] {
            new { @ref = "r1", toolName = "dmt_list", producedTurn = 9 }, new { @ref = "r2", toolName = "dmt_list", producedTurn = 10 },
            new { @ref = "r3", toolName = "read", producedTurn = 5 }, new { @ref = "r4", toolName = "read", producedTurn = 6 },
            new { @ref = "r5", toolName = "dmt_summary", producedTurn = 1 } } }), 0, out var errors);
        Assert.NotNull(draft);
        Assert.Empty(errors);
        var snapshot = new AuthoritySnapshot { TeamId = "team1", LeaderSessionId = "s1", LeaderEpoch = 1, AuthoritySeq = 1, Initialized = true, Incarnation = "inc", Status = "active" };
        var registered = new RegisteredSession { SessionId = "s1", AdapterInstanceId = "a", Binding = new SessionBinding("team1", "leader", null) };
        var decision = ContextPruneEngine.Evaluate(draft!, policy, snapshot, registered, "req-1", 1000);
        Assert.Equal(new[] { "r1", "r3", "r5" }, decision.Items.Where(i => i.Action == "prune").Select(i => i.Ref).OrderBy(x => x).ToArray());
        Assert.Equal(new[] { "r2", "r4" }, decision.Items.Where(i => i.Action == "keep").Select(i => i.Ref).OrderBy(x => x).ToArray());
        Assert.Equal(3, decision.PruneCount);
        Assert.StartsWith("prune-", decision.DecisionId);
        Assert.Equal(30, decision.DecisionId.Length);
        var actions = ContextPruneEngine.ActionsFor(decision, policy, 1000);
        Assert.Equal(2, actions.Count);
        var recorded = ContextPruneLedger.Record(decision);
        var again = ContextPruneLedger.Record(decision);
        Assert.Same(recorded, again);
        Assert.Single(ContextPruneLedger.Recent("team1"));
        Assert.NotNull(ContextPruneLedger.Find("team1", decision.DecisionId));
        Assert.Equal(decision.DecisionId, ContextPruneEngine.Evaluate(draft!, policy, snapshot, registered, "req-2", 2000).DecisionId);
    }

    [Fact]
    public async Task Host_context_prune_hook_returns_typed_actions_policy_updates_apply_and_ledger_records_decisions()
    {
        using var ws = new TestWorkspace();
        ContextPruneLedger.ResetForTests();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BootstrapAsync(host);

        var env = Envelope("cp-req-1", 10,
            new { @ref = "msg:1", toolName = "dmt_list", producedTurn = 9, sizeBytes = 1200 },
            new { @ref = "msg:2", toolName = "dmt_list", producedTurn = 10, sizeBytes = 900 },
            new { @ref = "msg:3", toolName = "read", producedTurn = 5, sizeBytes = 20480 },
            new { @ref = "msg:4", toolName = "read", producedTurn = 6, sizeBytes = 18000 },
            new { @ref = "msg:5", toolName = "dmt_summary", producedTurn = 10, sizeBytes = 500 });
        var (status, body) = await PruneAsync(host, env);
        Assert.Equal(200, status);
        Assert.Equal("continue", body.GetProperty("outcome").GetString());
        Assert.Equal("orleans-authority", body.GetProperty("source").GetString());
        Assert.Equal("prune", body.GetProperty("reasonCode").GetString());
        var actions = body.GetProperty("actions").EnumerateArray().ToList();
        Assert.Equal(2, actions.Count);
        var replace = actions[0];
        Assert.Equal("moss.context.replaceToolResult", replace.GetProperty("kind").GetString());
        Assert.Equal(new[] { "msg:1", "msg:3" }, replace.GetProperty("refs").EnumerateArray().Select(x => x.GetString()).OrderBy(x => x).ToArray());
        Assert.Equal("moss.pruned.tool-result.v1", replace.GetProperty("template").GetString());
        Assert.Equal(1, replace.GetProperty("version").GetInt32());
        Assert.True(replace.GetProperty("required").GetBoolean());
        Assert.Equal(0, replace.GetProperty("policyRevision").GetInt64());
        Assert.Matches("^prune-[a-f0-9]{24}$", replace.GetProperty("decisionId").GetString()!);
        Assert.Equal("moss.context.pruneToolResults", actions[1].GetProperty("kind").GetString());
        Assert.Equal(2, actions[1].GetProperty("pruned").GetInt32());
        Assert.Equal(3, actions[1].GetProperty("kept").GetInt32());
        var pruneExt = body.GetProperty("extensions").GetProperty("x-moss-context-prune");
        Assert.Equal(2, pruneExt.GetProperty("pruned").GetInt32());
        Assert.Equal(3, pruneExt.GetProperty("kept").GetInt32());
        var decisionId = replace.GetProperty("decisionId").GetString()!;

        // replaying the same request is idempotent (same decision and response)
        var (status2, body2) = await PruneAsync(host, env);
        Assert.Equal(200, status2);
        Assert.Equal(decisionId, body2.GetProperty("actions")[0].GetProperty("decisionId").GetString());
        var decisions = await SendAsync(host, Owner(HttpMethod.Get, "/v1/teams/team1/settings/context-prune/decisions?limit=10"));
        Assert.Equal(200, decisions.Status);
        using (var doc = JsonDocument.Parse(decisions.Body))
        {
            Assert.Equal(1, doc.RootElement.GetProperty("count").GetInt32());
            var item = doc.RootElement.GetProperty("items")[0];
            Assert.Equal(decisionId, item.GetProperty("decisionId").GetString());
            Assert.Equal(LeaderSession, item.GetProperty("sessionId").GetString());
            Assert.Equal("leader", item.GetProperty("role").GetString());
            Assert.Equal(10, item.GetProperty("turn").GetInt64());
            Assert.Equal(0, item.GetProperty("policyRevision").GetInt64());
            Assert.Equal(2, item.GetProperty("pruned").GetInt32());
            Assert.Equal(5, item.GetProperty("items").GetArrayLength());
        }

        // policy update via owner API: summary turns=0, dmt_list stays 1, default turns 2
        var getView = await SendAsync(host, Owner(HttpMethod.Get, "/v1/teams/team1/settings/context-prune"));
        Assert.Equal(200, getView.Status);
        using (var v = JsonDocument.Parse(getView.Body)) { Assert.Equal(5, v.RootElement.GetProperty("defaultTurns").GetInt32()); Assert.Equal(0, v.RootElement.GetProperty("revision").GetInt64()); Assert.Equal("orleans", v.RootElement.GetProperty("owner").GetString()); }
        var strRev = JsonDocument.Parse(getView.Body).RootElement.GetProperty("revision").GetInt64();
        var _ = strRev;
        var runtime = await SendAsync(host, Owner(HttpMethod.Get, "/v1/teams/team1/settings/runtime"));
        long epoch;
        using (var d = JsonDocument.Parse(runtime.Body)) epoch = d.RootElement.GetProperty("leaderEpoch").GetInt64();
        var update = await SendAsync(host, Owner(HttpMethod.Post, "/v1/teams/team1/settings/context-prune", new { defaultTurns = 2, rules = new object[] { new { tool = "dmt_summary", turns = 0 }, new { tool = "dmt_list", turns = 1 } }, expectedLeaderEpoch = epoch, commandId = "cp-policy-1" }));
        Assert.Equal(200, update.Status);
        using (var u = JsonDocument.Parse(update.Body)) { Assert.Equal(1, u.RootElement.GetProperty("state").GetProperty("revision").GetInt64()); Assert.Equal(2, u.RootElement.GetProperty("state").GetProperty("defaultTurns").GetInt32()); }

        var env2 = Envelope("cp-req-2", 10,
            new { @ref = "msg:5", toolName = "dmt_summary", producedTurn = 10 },
            new { @ref = "msg:6", toolName = "read", producedTurn = 8 },
            new { @ref = "msg:7", toolName = "read", producedTurn = 9 });
        var (status3, body3) = await PruneAsync(host, env2);
        Assert.Equal(200, status3);
        var replace2 = body3.GetProperty("actions")[0];
        Assert.Equal(new[] { "msg:5", "msg:6" }, replace2.GetProperty("refs").EnumerateArray().Select(x => x.GetString()).OrderBy(x => x).ToArray());
        Assert.Equal(1, replace2.GetProperty("policyRevision").GetInt64());
        Assert.NotEqual(decisionId, replace2.GetProperty("decisionId").GetString());

        // invalid policy rejected; non-leader rejected
        var badPolicy = await SendAsync(host, Owner(HttpMethod.Post, "/v1/teams/team1/settings/context-prune", new { defaultTurns = -1, expectedLeaderEpoch = epoch, commandId = "cp-policy-bad" }));
        Assert.Equal(400, badPolicy.Status);
        var stranger = new HttpRequestMessage(HttpMethod.Post, "/v1/teams/team1/settings/context-prune") { Content = new StringContent(JsonSerializer.Serialize(new { defaultTurns = 4, expectedLeaderEpoch = epoch, commandId = "cp-stranger" }), Encoding.UTF8, "application/json") };
        stranger.Headers.Authorization = new AuthenticationHeaderValue("Bearer", OwnerToken);
        stranger.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, "owner-stranger");
        Assert.Equal(403, (await SendAsync(host, stranger)).Status);

        // invalid hook arguments -> non-policy error outcome (Node keeps results)
        var badEnv = Envelope("cp-req-bad", 10);
        badEnv = new
        {
            protocolVersion = "1.0", requestId = "cp-req-bad", hookName = HookProtocol.ContextPrune, hook = "context-prune",
            session = new { sessionId = LeaderSession, trustedTeamBinding = new { teamId = "team1", role = "leader" } },
            toolCall = new { callId = "c", toolName = HookProtocol.ContextPrune, args = new { turn = 10 } }, occurredAtMs = 1798192000000L, seq = 2, idempotencyKey = "cp-req-bad",
        };
        var (status4, body4) = await PruneAsync(host, badEnv);
        Assert.Equal(200, status4);
        Assert.Equal("error", body4.GetProperty("outcome").GetString());
        Assert.Equal("fail-closed", body4.GetProperty("source").GetString());
        Assert.Equal("context_prune_invalid", body4.GetProperty("error").GetProperty("code").GetString());
    }
}
