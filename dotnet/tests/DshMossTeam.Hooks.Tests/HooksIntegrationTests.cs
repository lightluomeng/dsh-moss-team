using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;
using static DshMossTeam.Hooks.Tests.HooksTestFactory;

namespace DshMossTeam.Hooks.Tests;

public sealed class HooksIntegrationTests
{
    private static readonly object LeaderBinding = new Dictionary<string, object?> { ["teamId"] = "team-a", ["role"] = "leader" };
    private static readonly object MemberBinding = new Dictionary<string, object?> { ["teamId"] = "team-a", ["role"] = "member" };
    private static readonly object ReviewerBinding = new Dictionary<string, object?> { ["teamId"] = "team-a", ["role"] = "reviewer" };

    [Fact]
    public void Native_tool_categories_map_to_audit_vocabulary_and_unknown_stays_unknown()
    {
        foreach (var name in new[] { "read", "write", "edit", "apply_patch", "read_image", "glob", "grep", "lsp" }) Assert.Equal("file", ToolPolicyCatalog.CategoryOf(name));
        foreach (var name in new[] { "pwsh", "bash" }) Assert.Equal("shell", ToolPolicyCatalog.CategoryOf(name));
        foreach (var name in new[] { "team_member", "subagent", "send_message", "list_agents", "wait_agent", "team_task_list" }) Assert.Equal("subagent", ToolPolicyCatalog.CategoryOf(name));
        foreach (var name in new[] { "web_search", "web_fetch" }) Assert.Equal("web", ToolPolicyCatalog.CategoryOf(name));
        foreach (var name in new[] { "run_code", "cua_run_code" }) Assert.Equal("ptc", ToolPolicyCatalog.CategoryOf(name));
        foreach (var name in new[] { "cordis_inspect", "todo_write", "ask_user_question" }) Assert.Equal("host-builtin", ToolPolicyCatalog.CategoryOf(name));
        Assert.Equal("fixed", ToolPolicyCatalog.CategoryOf("dmt_list"));
        Assert.Equal("unknown", ToolPolicyCatalog.CategoryOf("mystery_tool"));
        Assert.Equal("unknown", ToolPolicyCatalog.CategoryOf("plugin_manager"));
        Assert.Equal("unknown", ToolPolicyCatalog.CategoryOf(null));
    }

    private static async Task<Dictionary<string, string>> BootstrapAsync(HooksHostHandle host)
    {
        var response = await SendAsync(host.Client, "POST", "/v1/bootstrap", host.HooksOptions.AdapterToken, new
        {
            adapterInstanceId = "adapter-1",
            bindings = new object[]
            {
                new { sessionId = "sess-leader", teamId = "team-a", role = "leader" },
                new { sessionId = "sess-member", teamId = "team-a", role = "member", memberId = "member-1" },
                new { sessionId = "sess-reviewer", teamId = "team-a", role = "reviewer", memberId = "reviewer-1" },
            },
        });
        Assert.Equal(200, response.Status);
        var tokens = new Dictionary<string, string>();
        foreach (var p in response.Body!.Value.GetProperty("sessionTokens").EnumerateObject()) tokens[p.Name] = p.Value.GetString()!;
        return tokens;
    }

    private static async Task<JsonElement> HookAsync(HooksHostHandle host, object envelope, int expectedStatus = 200)
    {
        var hookName = (string)((IDictionary<string, object?>)envelope)["hookName"]!;
        var response = await SendAsync(host.Client, "POST", $"/v1/hooks/{hookName}", host.HooksOptions.AdapterToken, envelope);
        Assert.Equal(expectedStatus, response.Status);
        return response.Body!.Value;
    }

    [Fact]
    public void Authority_snapshot_requires_initialized_active_leader_epoch_and_seq()
    {
        var valid = new AuthoritySnapshot { TeamId = "team-a", Incarnation = "inc-1", Initialized = true, LeaderSessionId = "sess-leader", LeaderEpoch = 2, AuthoritySeq = 5, Status = "active" };
        Assert.True(OrleansAuthorityGate.IsAuthorizable(valid, "team-a"));
        Assert.False(OrleansAuthorityGate.IsAuthorizable(new AuthoritySnapshot { TeamId = "team-a", Incarnation = "inc-1", Initialized = false, LeaderSessionId = "sess-leader", LeaderEpoch = 1, AuthoritySeq = 1, Status = "active" }, "team-a"));
        Assert.False(OrleansAuthorityGate.IsAuthorizable(new AuthoritySnapshot { TeamId = "team-a", Incarnation = "uninitialized", LeaderSessionId = "sess-leader", LeaderEpoch = 1, AuthoritySeq = 1, Status = "active" }, "team-a"));
        Assert.False(OrleansAuthorityGate.IsAuthorizable(new AuthoritySnapshot { TeamId = "team-a", Incarnation = "inc-1", LeaderSessionId = null, LeaderEpoch = 1, AuthoritySeq = 1, Status = "active" }, "team-a"));
        Assert.False(OrleansAuthorityGate.IsAuthorizable(new AuthoritySnapshot { TeamId = "team-a", Incarnation = "inc-1", LeaderSessionId = "sess-leader", LeaderEpoch = 0, AuthoritySeq = 1, Status = "active" }, "team-a"));
        Assert.False(OrleansAuthorityGate.IsAuthorizable(new AuthoritySnapshot { TeamId = "team-a", Incarnation = "inc-1", LeaderSessionId = "sess-leader", LeaderEpoch = 1, AuthoritySeq = 0, Status = "active" }, "team-a"));
        Assert.False(OrleansAuthorityGate.IsAuthorizable(new AuthoritySnapshot { TeamId = "team-a", Incarnation = "inc-1", LeaderSessionId = "sess-leader", LeaderEpoch = 1, AuthoritySeq = 1, Status = "draining" }, "team-a"));
        Assert.False(OrleansAuthorityGate.IsAuthorizable(valid, "team-b"));
    }

    [Fact]
    public async Task Auth_info_and_validation_fail_closed()
    {
        await using var host = await StartAsync();
        var noAuth = await SendAsync(host.Client, "GET", "/v1/info", null);
        Assert.Equal(401, noAuth.Status);
        var badAuth = await SendAsync(host.Client, "GET", "/v1/info", "wrong-token");
        Assert.Equal(401, badAuth.Status);
        var info = await SendAsync(host.Client, "GET", "/v1/info", host.HooksOptions.AdapterToken);
        Assert.Equal(200, info.Status);
        Assert.Equal("1.0", info.Body!.Value.GetProperty("protocolVersion").GetString());
        Assert.Equal(13, info.Body!.Value.GetProperty("hooks").GetArrayLength());
        var wrongProtocol = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, new Dictionary<string, object?> { ["protocolVersion"] = "2.0", ["requestId"] = "r1" });
        Assert.Equal(426, wrongProtocol.Status);
        Assert.Equal("unsupported_protocol", wrongProtocol.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        var unknownField = PreExecute("req-u1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c1", "dmt_summary"));
        ((Dictionary<string, object?>)unknownField)["unexpected"] = true;
        var bad = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, unknownField);
        Assert.Equal(400, bad.Status);
        Assert.Equal("invalid_request", bad.Body!.Value.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public async Task Bootstrap_identity_cross_team_and_unknown_session_are_rejected()
    {
        await using var host = await StartAsync();
        await BootstrapAsync(host);
        var baseReq = PreExecute("req-bind-1", "tools/pre-execute", "pre-execute", "sess-leader", new { teamId = "team-b", role = "leader" }, ToolCall("c1", "dmt_summary"));
        var mismatch = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, baseReq);
        Assert.Equal(409, mismatch.Status);
        Assert.Equal("team_mismatch", mismatch.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        var unknown = PreExecute("req-unk-1", "tools/pre-execute", "pre-execute", "sess-unknown", LeaderBinding, ToolCall("c1", "dmt_summary"));
        var unknownResp = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, unknown);
        Assert.Equal(409, unknownResp.Status);
        Assert.Equal("unknown_session", unknownResp.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        var forgedBootstrap = await SendAsync(host.Client, "POST", "/v1/bootstrap", host.HooksOptions.PanelToken, new { adapterInstanceId = "forged", bindings = new[] { new { sessionId = "x", teamId = "team-a", role = "leader" } } });
        Assert.Equal(401, forgedBootstrap.Status);
    }

    [Fact]
    public async Task Baseline_unbound_then_leader_bound_and_role_policy()
    {
        await using var host = await StartAsync();
        await BootstrapAsync(host);
        var baseline = await HookAsync(host, PreExecute("req-base-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c1", "dmt_summary")));
        Assert.Equal("error", baseline.GetProperty("outcome").GetString());
        Assert.Equal("fail-closed", baseline.GetProperty("source").GetString());
        Assert.Equal("non-policy-error", baseline.GetProperty("error").GetProperty("kind").GetString());
        Assert.Equal(0, baseline.GetProperty("actions").GetArrayLength());
        await host.Commands.InitializeTeamAsync("team-a", "Team A");
        var unbound = await HookAsync(host, PreExecute("req-base-2", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c2", "dmt_summary")));
        Assert.Equal("error", unbound.GetProperty("outcome").GetString());
        Assert.NotEqual("deny", unbound.GetProperty("outcome").GetString());
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");
        var allowed = await HookAsync(host, PreExecute("req-allow-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c3", "dmt_summary")));
        Assert.Equal("continue", allowed.GetProperty("outcome").GetString());
        Assert.Equal("orleans-authority", allowed.GetProperty("source").GetString());
        Assert.True(allowed.GetProperty("authority").GetProperty("authoritySeq").GetInt64() > 0);
        var memberDeny = await HookAsync(host, PreExecute("req-deny-1", "tools/pre-execute", "pre-execute", "sess-member", MemberBinding, ToolCall("c4", "dmt_archive")));
        Assert.Equal("deny", memberDeny.GetProperty("outcome").GetString());
        Assert.Equal("orleans-authority", memberDeny.GetProperty("source").GetString());
        Assert.Equal("ROLE_FORBIDDEN", memberDeny.GetProperty("messageCode").GetString());
        Assert.Equal(0, memberDeny.GetProperty("actions").GetArrayLength());
        var memberAllow = await HookAsync(host, PreExecute("req-member-2", "tools/pre-execute", "pre-execute", "sess-member", MemberBinding, ToolCall("c5", "dmt_summary")));
        Assert.Equal("continue", memberAllow.GetProperty("outcome").GetString());
        var reviewerAllow = await HookAsync(host, PreExecute("req-rev-1", "tools/pre-execute", "pre-execute", "sess-reviewer", ReviewerBinding, ToolCall("c6", "dmt_accept")));
        Assert.Equal("continue", reviewerAllow.GetProperty("outcome").GetString());
        var reviewerDeny = await HookAsync(host, PreExecute("req-rev-2", "tools/pre-execute", "pre-execute", "sess-reviewer", ReviewerBinding, ToolCall("c7", "dmt_archive")));
        Assert.Equal("deny", reviewerDeny.GetProperty("outcome").GetString());
        var builtinAllow = await HookAsync(host, PreExecute("req-builtin-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c8", "bash")));
        Assert.Equal("continue", builtinAllow.GetProperty("outcome").GetString());
    }

    [Fact]
    public async Task Idempotency_conflict_health_and_old_leader_fail_closed()
    {
        await using var host = await StartAsync();
        await BootstrapAsync(host);
        await host.Commands.InitializeTeamAsync("team-a", "Team A");
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");
        var envelope = PreExecute("req-idem-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c1", "dmt_summary"), idempotencyKey: "idem-1");
        var first = await HookAsync(host, envelope);
        var second = await HookAsync(host, envelope);
        Assert.Equal("continue", first.GetProperty("outcome").GetString());
        Assert.Equal(first.GetProperty("outcome").GetString(), second.GetProperty("outcome").GetString());
        Assert.Equal(first.GetProperty("authority").GetProperty("authoritySeq").GetInt64(), second.GetProperty("authority").GetProperty("authoritySeq").GetInt64());
        var changed = PreExecute("req-idem-2", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c2", "dmt_create"), idempotencyKey: "idem-1");
        var conflict = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, changed);
        Assert.Equal(409, conflict.Status);
        Assert.Equal("idempotency_conflict", conflict.Body!.Value.GetProperty("error").GetProperty("code").GetString());

        await host.Commands.BindLeaderAsync("team-a", "sess-leader-new");
        var stale = await HookAsync(host, PreExecute("req-stale-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c4", "dmt_summary")));
        Assert.Equal("error", stale.GetProperty("outcome").GetString());
        Assert.Equal("fail-closed", stale.GetProperty("source").GetString());
        Assert.Equal("authority_stale", stale.GetProperty("error").GetProperty("code").GetString());
        Assert.NotEqual("deny", stale.GetProperty("outcome").GetString());
        host.Readiness.BeginDraining();
        var unhealthy = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, PreExecute("req-health-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c3", "dmt_summary")));
        Assert.Equal(503, unhealthy.Status);
        Assert.Equal("server_draining", unhealthy.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.True(unhealthy.Body!.Value.GetProperty("error").GetProperty("retryable").GetBoolean());
    }

    [Fact]
    public async Task Unknown_hooks_observation_batch_and_seq_dedupe()
    {
        await using var host = await StartAsync();
        await BootstrapAsync(host);
        await host.Commands.InitializeTeamAsync("team-a", "Team A");
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");
        var unknownDecision = await HookAsync(host, PreExecute("req-unknown-hook", "tools/pre-execute-v2", "decision", "sess-leader", LeaderBinding, ToolCall("c1", "dmt_summary")));
        Assert.Equal("error", unknownDecision.GetProperty("outcome").GetString());
        Assert.Equal("unsupported_hook", unknownDecision.GetProperty("error").GetProperty("code").GetString());
        var unknownObservation = PreExecute("req-obs-unknown", "future/event", "future/event", "sess-leader", LeaderBinding, null);
        var obs = await HookAsync(host, unknownObservation);
        Assert.Equal("warn", obs.GetProperty("outcome").GetString());
        Assert.Equal("ignored_unknown_hook", obs.GetProperty("reasonCode").GetString());
        Assert.False(obs.TryGetProperty("source", out _));
        var sessionEvent = PreExecute("evt-1", "session/event", "session/event", "sess-leader", LeaderBinding, null, 1, "evt-1");
        var accepted = await HookAsync(host, sessionEvent);
        Assert.Equal("warn", accepted.GetProperty("outcome").GetString());
        Assert.Equal("accepted", accepted.GetProperty("reasonCode").GetString());
        Assert.False(accepted.TryGetProperty("source", out _));
        var duplicate = await HookAsync(host, sessionEvent);
        Assert.Equal("warn", duplicate.GetProperty("outcome").GetString());
        Assert.Equal("duplicate", duplicate.GetProperty("reasonCode").GetString());
        Assert.False(duplicate.TryGetProperty("source", out _));
        var conflict = PreExecute("evt-1", "session/event", "session/event", "sess-leader", LeaderBinding, null, 2, "evt-1");
        var conflictResp = await SendAsync(host.Client, "POST", "/v1/hooks/session/event", host.HooksOptions.AdapterToken, conflict);
        Assert.Equal(409, conflictResp.Status);
        var unregisteredObs = PreExecute("evt-ghost", "session/event", "session/event", "sess-ghost", LeaderBinding, null, 10, "evt-ghost");
        var unregisteredResp = await SendAsync(host.Client, "POST", "/v1/hooks/session/event", host.HooksOptions.AdapterToken, unregisteredObs);
        Assert.Equal(409, unregisteredResp.Status);
        Assert.Equal("unknown_session", unregisteredResp.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        var mismatchedObs = PreExecute("evt-mismatch", "session/event", "session/event", "sess-leader", new { teamId = "team-b", role = "leader" }, null, 11, "evt-mismatch");
        var mismatchedResp = await SendAsync(host.Client, "POST", "/v1/hooks/session/event", host.HooksOptions.AdapterToken, mismatchedObs);
        Assert.Equal(409, mismatchedResp.Status);
        Assert.Equal("team_mismatch", mismatchedResp.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        var batch = await SendAsync(host.Client, "POST", "/v1/hooks/batch", host.HooksOptions.AdapterToken, new
        {
            items = new object[]
            {
                PreExecute("batch-obs-1", "turn/start", "turn/start", "sess-leader", LeaderBinding, null, 5, "batch-obs-1"),
                PreExecute("batch-decision", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c9", "dmt_summary"), 6),
                PreExecute("evt-1", "session/event", "session/event", "sess-leader", LeaderBinding, null, 1, "evt-1"),
                PreExecute("batch-ghost", "turn/end", "turn/end", "sess-ghost", LeaderBinding, null, 12, "batch-ghost"),
                PreExecute("batch-mismatch", "turn/end", "turn/end", "sess-leader", new { teamId = "team-b", role = "leader" }, null, 13, "batch-mismatch"),
                PreExecute("batch-unknown", "future/event", "future/event", "sess-leader", LeaderBinding, null, 14, "batch-unknown"),
            },
        });
        Assert.Equal(200, batch.Status);
        var results = batch.Body!.Value.GetProperty("results");
        Assert.Equal(6, results.GetArrayLength());
        Assert.Equal("accepted", results[0].GetProperty("status").GetString());
        Assert.Equal("rejected", results[1].GetProperty("status").GetString());
        Assert.Equal("batch_decision_not_allowed", results[1].GetProperty("code").GetString());
        Assert.Equal("duplicate", results[2].GetProperty("status").GetString());
        Assert.Equal("rejected", results[3].GetProperty("status").GetString());
        Assert.Equal("unknown_session", results[3].GetProperty("code").GetString());
        Assert.Equal("rejected", results[4].GetProperty("status").GetString());
        Assert.Equal("team_mismatch", results[4].GetProperty("code").GetString());
        Assert.Equal("ignored", results[5].GetProperty("status").GetString());
        Assert.Equal("unknown_hook", results[5].GetProperty("code").GetString());
    }

    [Fact]
    public async Task Concurrent_authority_refresh_never_invalidates_newer_published_snapshot()
    {
        await using var host = await StartAsync();
        await BootstrapAsync(host);
        await host.Commands.InitializeTeamAsync("team-a", "Team A");
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");
        var refreshers = Enumerable.Range(0, 8).Select(async _ =>
        {
            for (var i = 0; i < 30; i++) await host.Cache.RefreshAsync("team-a");
        }).ToList();
        var writer = Task.Run(async () =>
        {
            for (var i = 0; i < 30; i++) await host.Commands.BindLeaderAsync("team-a", "sess-race-" + i);
        });
        await Task.WhenAll(refreshers.Append(writer));
        var latest = await host.Commands.RefreshAsync("team-a");
        var lookup = host.Cache.TryGet("team-a");
        Assert.True(lookup.Authorizable, $"cache last error={host.Cache.TryGetLastError("team-a", out var lastError)}:{lastError}");
        Assert.Equal(latest.AuthoritySeq, lookup.Snapshot!.AuthoritySeq);
        Assert.Equal(latest.LeaderSessionId, lookup.Snapshot.LeaderSessionId);
    }

    [Fact]
    public async Task Cached_decision_never_bypasses_binding_readiness_or_current_authority()
    {
        await using var host = await StartAsync();
        await BootstrapAsync(host);
        await host.Commands.InitializeTeamAsync("team-a", "Team A");
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");
        var service = host.Services.GetRequiredService<HookService>();
        var jsonOptions = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var leaderEnvelope = PreExecute("req-review-cache-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("cache-call-1", "dmt_summary"), 100, "review-cache-key-1");
        var leaderRaw = JsonSerializer.Serialize(leaderEnvelope, jsonOptions);
        var first = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, leaderRaw);
        Assert.Equal(200, first.Status);
        Assert.Equal("continue", first.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal("orleans-authority", first.Body!.Value.GetProperty("source").GetString());
        var memberEnvelope = PreExecute("req-review-cache-deny", "tools/pre-execute", "pre-execute", "sess-member", MemberBinding, ToolCall("cache-call-2", "dmt_archive"), 101, "review-cache-key-deny");
        var memberRaw = JsonSerializer.Serialize(memberEnvelope, jsonOptions);
        var memberDeny = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, memberRaw);
        Assert.Equal(200, memberDeny.Status);
        Assert.Equal("deny", memberDeny.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal("ROLE_FORBIDDEN", memberDeny.Body!.Value.GetProperty("messageCode").GetString());

        using (var docValid = JsonDocument.Parse(leaderRaw))
        {
            var cachedLeader = service.ProcessHook(docValid.RootElement, leaderRaw, CancellationToken.None);
            Assert.Equal(200, cachedLeader.HttpStatus);
            Assert.Equal("continue", cachedLeader.Response!.Outcome);
        }
        using (var docValidDeny = JsonDocument.Parse(memberRaw))
        {
            var cachedDeny = service.ProcessHook(docValidDeny.RootElement, memberRaw, CancellationToken.None);
            Assert.Equal(200, cachedDeny.HttpStatus);
            Assert.Equal("deny", cachedDeny.Response!.Outcome);
        }

        host.Cache.Invalidate("team-a");
        using (var docInvalidLeader = JsonDocument.Parse(leaderRaw))
        {
            var invalidLeader = service.ProcessHook(docInvalidLeader.RootElement, leaderRaw, CancellationToken.None);
            Assert.Equal(200, invalidLeader.HttpStatus);
            Assert.Equal("error", invalidLeader.Response!.Outcome);
            Assert.Equal("fail-closed", invalidLeader.Response.Source);
            Assert.Equal("non-policy-error", invalidLeader.Response.Error!.Kind);
            Assert.Equal("authority_unavailable", invalidLeader.Response.Error.Code);
            Assert.NotEqual("deny", invalidLeader.Response.Outcome);
        }
        using (var docInvalidDeny = JsonDocument.Parse(memberRaw))
        {
            var invalidDeny = service.ProcessHook(docInvalidDeny.RootElement, memberRaw, CancellationToken.None);
            Assert.Equal(200, invalidDeny.HttpStatus);
            Assert.Equal("error", invalidDeny.Response!.Outcome);
            Assert.Equal("fail-closed", invalidDeny.Response.Source);
            Assert.Equal("authority_unavailable", invalidDeny.Response.Error!.Code);
        }
        await host.Cache.RefreshAsync("team-a");
        using (var docRestored = JsonDocument.Parse(leaderRaw))
        {
            var restored = service.ProcessHook(docRestored.RootElement, leaderRaw, CancellationToken.None);
            Assert.Equal(200, restored.HttpStatus);
            var cacheError = host.Cache.TryGetLastError("team-a", out var lastCacheError) ? lastCacheError : "";
            Assert.True(restored.Response!.Outcome == "continue", JsonSerializer.Serialize(restored.Response) + " cacheError=" + cacheError);
        }

        await host.Commands.BindLeaderAsync("team-a", "sess-leader-new");
        var replayHttp = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, leaderRaw);
        Assert.Equal(200, replayHttp.Status);
        Assert.Equal("error", replayHttp.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal("fail-closed", replayHttp.Body!.Value.GetProperty("source").GetString());
        Assert.Equal("non-policy-error", replayHttp.Body!.Value.GetProperty("error").GetProperty("kind").GetString());
        Assert.Equal("authority_stale", replayHttp.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.NotEqual("continue", replayHttp.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal(0, replayHttp.Body!.Value.GetProperty("actions").GetArrayLength());
        using (var docStale = JsonDocument.Parse(leaderRaw))
        {
            var staleDirect = service.ProcessHook(docStale.RootElement, leaderRaw, CancellationToken.None);
            Assert.Equal(200, staleDirect.HttpStatus);
            Assert.Equal("error", staleDirect.Response!.Outcome);
            Assert.Equal("fail-closed", staleDirect.Response.Source);
            Assert.Equal("authority_stale", staleDirect.Response.Error!.Code);
        }

        host.Readiness.BeginDraining();
        using (var docDrain = JsonDocument.Parse(leaderRaw))
        {
            var degraded = service.ProcessHook(docDrain.RootElement, leaderRaw, CancellationToken.None);
            Assert.Equal(200, degraded.HttpStatus);
            Assert.Equal("error", degraded.Response!.Outcome);
            Assert.Equal("fail-closed", degraded.Response.Source);
            Assert.Equal("non-policy-error", degraded.Response.Error!.Kind);
            Assert.Equal("health_not_ready", degraded.Response.Error.Code);
            Assert.NotEqual("continue", degraded.Response.Outcome);
            Assert.NotEqual("deny", degraded.Response.Outcome);
        }
        var drainHttp = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, leaderRaw);
        Assert.Equal(503, drainHttp.Status);
        Assert.Equal("server_draining", drainHttp.Body!.Value.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public async Task Session_token_can_only_read_own_authority_admin_panel_adapter_can_read_any()
    {
        await using var host = await StartAsync();
        var tokens = await BootstrapAsync(host);
        var extra = await SendAsync(host.Client, "POST", "/v1/bootstrap", host.HooksOptions.AdapterToken, new
        {
            adapterInstanceId = "adapter-2",
            bindings = new[] { new { sessionId = "sess-other", teamId = "team-b", role = "member" } },
        });
        Assert.Equal(200, extra.Status);
        var otherToken = extra.Body!.Value.GetProperty("sessionTokens").GetProperty("sess-other").GetString()!;
        await host.Commands.InitializeTeamAsync("team-a", "Team A");
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");

        foreach (var (path, token) in new[]
        {
            ("/v1/session/sess-leader/authority", tokens["sess-member"]),
            ("/v1/session/sess-leader/authority", otherToken),
            ("/v1/session/sess-member/authority", tokens["sess-leader"]),
            ("/v1/session/sess-member/authority", tokens["sess-reviewer"]),
        })
        {
            var cross = await SendAsync(host.Client, "GET", path, token);
            Assert.Equal(403, cross.Status);
            Assert.Equal("session_mismatch", cross.Body!.Value.GetProperty("error").GetProperty("code").GetString());
            Assert.False(cross.Body!.Value.TryGetProperty("leaderSessionId", out _));
            Assert.False(cross.Body!.Value.TryGetProperty("teamId", out _));
            Assert.False(cross.Body!.Value.TryGetProperty("authorizable", out _));
        }
        var own = await SendAsync(host.Client, "GET", "/v1/session/sess-member/authority", tokens["sess-member"]);
        Assert.Equal(200, own.Status);
        Assert.Equal("sess-member", own.Body!.Value.GetProperty("sessionId").GetString());
        Assert.Equal("team-a", own.Body!.Value.GetProperty("teamId").GetString());
        Assert.Equal("member", own.Body!.Value.GetProperty("role").GetString());
        foreach (var token in new[] { host.HooksOptions.AdapterToken, host.HooksOptions.AdminToken, host.HooksOptions.PanelToken })
        {
            var readable = await SendAsync(host.Client, "GET", "/v1/session/sess-leader/authority", token);
            Assert.Equal(200, readable.Status);
            Assert.Equal("sess-leader", readable.Body!.Value.GetProperty("sessionId").GetString());
            Assert.Equal("leader", readable.Body!.Value.GetProperty("role").GetString());
            Assert.True(readable.Body!.Value.GetProperty("authorizable").GetBoolean());
        }
    }

    [Fact]
    public async Task Tool_http_dispatch_requires_authority_and_never_runs_handler_on_failure()
    {
        await using var host = await StartAsync();
        var tokens = await BootstrapAsync(host);
        var calls = new Dictionary<string, int> { ["dmt_summary"] = 0, ["dmt_archive"] = 0, ["dmt_board_init"] = 0 };
        host.Dispatcher.RegisterHandler("dmt_summary", (args, context, ct) => { calls["dmt_summary"] += 1; using var doc = JsonDocument.Parse("{\"ok\":true,\"data\":{\"counts\":{}}}"); return Task.FromResult(doc.RootElement.Clone()); });
        host.Dispatcher.RegisterHandler("dmt_archive", (args, context, ct) => { calls["dmt_archive"] += 1; using var doc = JsonDocument.Parse("{\"ok\":true,\"data\":{}}"); return Task.FromResult(doc.RootElement.Clone()); });
        host.Dispatcher.RegisterHandler("dmt_board_init", (args, context, ct) => { calls["dmt_board_init"] += 1; using var doc = JsonDocument.Parse("{\"ok\":true,\"data\":{}}"); return Task.FromResult(doc.RootElement.Clone()); });

        var baseline = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { } });
        Assert.Equal(503, baseline.Status);
        Assert.Equal(0, calls["dmt_summary"]);
        await host.Commands.InitializeTeamAsync("team-a", "Team A");
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");

        var ok = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { includeFocus = true }, commandId = "cmd-1" });
        Assert.Equal(200, ok.Status);
        Assert.True(ok.Body!.Value.GetProperty("ok").GetBoolean());
        Assert.Equal("cmd-1", ok.Body!.Value.GetProperty("commandId").GetString());
        Assert.Equal(1, calls["dmt_summary"]);

        var denied = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_archive", tokens["sess-member"], new { arguments = new { } });
        Assert.Equal(403, denied.Status);
        Assert.Equal("ROLE_FORBIDDEN", denied.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.Equal(0, calls["dmt_archive"]);
        var forgedTeam = await SendAsync(host.Client, "POST", "/v1/teams/team-b/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { } });
        Assert.Equal(403, forgedTeam.Status);
        Assert.Equal("team_mismatch", forgedTeam.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.Equal(1, calls["dmt_summary"]);
        var noIdentity = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", host.HooksOptions.AdapterToken, new { arguments = new { } });
        Assert.Equal(401, noIdentity.Status);
        var notImplemented = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_board_init", tokens["sess-leader"], new { arguments = new { } });
        Assert.Equal(200, notImplemented.Status);
        Assert.Equal(1, calls["dmt_board_init"]);
        var missingHandler = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_list", tokens["sess-leader"], new { arguments = new { } });
        Assert.Equal(501, missingHandler.Status);
        Assert.Equal("not_implemented", missingHandler.Body!.Value.GetProperty("error").GetProperty("code").GetString());

        await host.Commands.BindLeaderAsync("team-a", "sess-leader-new");
        var stale = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { } });
        Assert.Equal(409, stale.Status);
        Assert.Equal("authority_stale", stale.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.Equal(1, calls["dmt_summary"]);
        var directStale = await host.Dispatcher.DispatchAsync("sess-leader", "team-a", "dmt_summary", JsonDocument.Parse("{}").RootElement, "cmd-direct-2", CancellationToken.None);
        Assert.Equal("error", directStale.Status);
        Assert.Equal("authority_stale", directStale.ErrorCode);
        Assert.Equal(1, calls["dmt_summary"]);
        host.Readiness.BeginDraining();
        var unhealthy = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { } });
        Assert.Equal(503, unhealthy.Status);
        Assert.Equal(1, calls["dmt_summary"]);
        var direct = await host.Dispatcher.DispatchAsync("sess-leader", "team-a", "dmt_summary", JsonDocument.Parse("{}").RootElement, "cmd-direct", CancellationToken.None);
        Assert.Equal("error", direct.Status);
        Assert.Equal("health_not_ready", direct.ErrorCode);
        Assert.Equal(1, calls["dmt_summary"]);
    }

    [Fact]
    public async Task Limits_rate_limit_and_payload_size_return_structured_errors()
    {
        await using var host = await StartAsync(options =>
        {
            options.RateLimitPerSecond = 0.2;
            options.RateLimitBurst = 1;
            options.MaxRequestBytes = 4096;
        });
        await BootstrapAsync(host);
        await host.Commands.InitializeTeamAsync("team-a", "Team A");
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");
        var first = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, PreExecute("req-rate-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c1", "dmt_summary")));
        Assert.Equal(200, first.Status);
        var second = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, PreExecute("req-rate-2", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("c2", "dmt_summary")));
        Assert.Equal(429, second.Status);
        Assert.Equal("rate_limited", second.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.True(second.Response.Headers.Contains("Retry-After"));
    }

    [Fact]
    public async Task Oversized_payload_is_rejected_413()
    {
        await using var host = await StartAsync(options => { options.MaxRequestBytes = 2048; });
        var huge = new string('x', 5000);
        var response = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, new { protocolVersion = "1.0", requestId = "r", hookName = "tools/pre-execute", junk = huge });
        Assert.Equal(413, response.Status);
        Assert.Equal("payload_too_large", response.Body!.Value.GetProperty("error").GetProperty("code").GetString());
    }
}
