using System.Text;
using System.Text.Json;
using DshMossTeam.Audit;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed record E1Session(string SessionId, string TeamId, string Role, string? MemberId = null);

public sealed class E1Host : IAsyncDisposable
{
    public const string AdapterToken = "e1-adapter-token";
    public const string AdminToken = "e1-admin-token";
    public const string PanelToken = "e1-panel-token";
    public HostHandle Host { get; }
    public int SummaryCalls;
    public Dictionary<string, string> Tokens { get; } = new(StringComparer.Ordinal);

    private E1Host(HostHandle host) { Host = host; }

    public static async Task<E1Host> StartAsync(TestWorkspace ws, IEnumerable<TeamRegistration> teams, Action<IServiceCollection>? configureServices = null, Action<DshMossTeamOptions>? configureOptions = null)
    {
        var host = await HostHandle.StartWithConfigAsync(ws, teams, builder =>
        {
            builder.Configuration["DshMossTeam:Hooks:AdapterToken"] = AdapterToken;
            builder.Configuration["DshMossTeam:Hooks:AdminToken"] = AdminToken;
            builder.Configuration["DshMossTeam:Hooks:PanelToken"] = PanelToken;
            builder.Configuration["DshMossTeam:Hooks:ServerName"] = "dsh-moss-team-e1-tests";
        }, configureOptions, configureServices);
        await host.WaitReadyAsync();
        var e1 = new E1Host(host);
        host.Services.GetRequiredService<AuthorizedToolDispatcher>().RegisterHandler("dmt_summary", (args, context, ct) =>
        {
            Interlocked.Increment(ref e1.SummaryCalls);
            using var doc = JsonDocument.Parse("{\"ok\":true,\"data\":{\"summary\":\"e1\"}}");
            return Task.FromResult(doc.RootElement.Clone());
        });
        return e1;
    }

    public async Task<(int Status, JsonElement Body)> PostAsync(string path, string bearer, object? body)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, path);
        request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", bearer);
        var json = body is null ? "{}" : JsonSerializer.Serialize(body);
        request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        using var response = await Host.Client.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();
        JsonElement element = default;
        if (text.Length > 0)
        {
            using var doc = JsonDocument.Parse(text);
            element = doc.RootElement.Clone();
        }
        return ((int)response.StatusCode, element);
    }

    public async Task BootstrapAsync(params E1Session[] sessions)
    {
        var bindings = sessions.Select(s =>
        {
            var map = new Dictionary<string, object?> { ["sessionId"] = s.SessionId, ["teamId"] = s.TeamId, ["role"] = s.Role };
            if (!string.IsNullOrWhiteSpace(s.MemberId)) map["memberId"] = s.MemberId;
            return map;
        }).ToArray();
        var (status, body) = await PostAsync("/v1/bootstrap", AdapterToken, new { adapterInstanceId = "e1-adapter", bindings });
        if (status != 200) throw new InvalidOperationException($"bootstrap failed: {status} {body}");
        Tokens.Clear();
        foreach (var prop in body.GetProperty("sessionTokens").EnumerateObject()) Tokens[prop.Name] = prop.Value.GetString()!;
    }

    private Dictionary<string, object?> Envelope(string requestId, string hookPath, string sessionId, string teamId, string role, string? memberId, string? toolName, string? callId, long seq, string? key, long occurredAtMs)
    {
        var binding = new Dictionary<string, object?> { ["teamId"] = teamId, ["role"] = role };
        if (!string.IsNullOrWhiteSpace(memberId)) binding["memberId"] = memberId;
        var envelope = new Dictionary<string, object?>
        {
            ["protocolVersion"] = "1.0",
            ["requestId"] = requestId,
            ["hookName"] = hookPath,
            ["hook"] = hookPath,
            ["session"] = new Dictionary<string, object?> { ["sessionId"] = sessionId, ["trustedTeamBinding"] = binding },
            ["occurredAtMs"] = occurredAtMs,
            ["seq"] = seq,
        };
        if (!string.IsNullOrWhiteSpace(key)) envelope["idempotencyKey"] = key;
        if (!string.IsNullOrWhiteSpace(toolName))
            envelope["toolCall"] = new Dictionary<string, object?> { ["callId"] = callId, ["toolName"] = toolName, ["args"] = new Dictionary<string, object?> { ["text"] = "NOT-FOR-AUDIT-RAW-BODY" } };
        return envelope;
    }

    public Task<(int Status, JsonElement Body)> PreExecuteAsync(string sessionId, string teamId, string role, string? memberId, string requestId, string toolName, string callId, long seq, string? key, long occurredAtMs)
    {
        var envelope = Envelope(requestId, "tools/pre-execute", sessionId, teamId, role, memberId, toolName, callId, seq, key, occurredAtMs);
        return PostAsync("/v1/hooks/tools/pre-execute", AdapterToken, envelope);
    }

    public Task<(int Status, JsonElement Body)> ObserveAsync(string hookPath, string sessionId, string teamId, string role, string? memberId, string requestId, long seq, string? key, long occurredAtMs)
    {
        var envelope = Envelope(requestId, hookPath, sessionId, teamId, role, memberId, null, null, seq, key, occurredAtMs);
        return PostAsync("/v1/hooks/" + hookPath, AdapterToken, envelope);
    }

    public Task<(int Status, JsonElement Body)> ToolHttpAsync(string teamId, string toolName, string sessionId, string commandId, string requestId, string? correlationId = null, string? causationId = null)
    {
        return PostAsync($"/v1/teams/{teamId}/tools/{toolName}", Tokens[sessionId], new Dictionary<string, object?>
        {
            ["arguments"] = new Dictionary<string, object?>(),
            ["commandId"] = commandId,
            ["requestId"] = requestId,
            ["correlationId"] = correlationId,
            ["causationId"] = causationId,
        });
    }

    public async Task<AuditLedgerState> StateAsync(string teamId) => await Host.AuditLedger.GetStateAsync(teamId) ?? new AuditLedgerState { TeamId = teamId };

    public ValueTask DisposeAsync() => Host.DisposeAsync();
}

public sealed class HookAuditE2ETests
{
    private static string Root(TestWorkspace ws) => ws.Workspace("ws");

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

    private static async Task<byte[]?> AuditPayloadAsync(string dbPath, string teamId)
    {
        await using var conn = new SqliteConnection($"Data Source={dbPath};Mode=ReadOnly;Pooling=False");
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT payload FROM grain_state WHERE state_name='auditLedger' AND grain_id=@id";
        cmd.Parameters.AddWithValue("@id", $"team/{teamId}/audit");
        var value = await cmd.ExecuteScalarAsync();
        return value is byte[] bytes ? bytes : null;
    }

    [Fact]
    public async Task Pre_execute_allow_and_deny_from_real_hooks_produce_typed_linked_facts_in_sqlite()
    {
        using var ws = new TestWorkspace();
        var root = Root(ws);
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        await using var e1 = await E1Host.StartAsync(ws, teams);
        Assert.IsType<HostAuditSink>(e1.Host.Services.GetRequiredService<IHookAuditSink>());
        await e1.Host.Commands.BindLeaderAsync("team1", "sess-leader");
        await e1.BootstrapAsync(new("sess-leader", "team1", "leader"), new("sess-member", "team1", "member", "member-1"));
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        var allow = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-allow-1", "dmt_summary", "call-allow-1", 1, "allow-key-1", t0);
        Assert.Equal(200, allow.Status);
        Assert.Equal("continue", allow.Body.GetProperty("outcome").GetString());
        var tool = await e1.ToolHttpAsync("team1", "dmt_summary", "sess-leader", "dsh:call-allow-1", "req-tool-1", "corr-1", "cmd-1");
        Assert.Equal(200, tool.Status);
        Assert.Equal(1, e1.SummaryCalls);

        var deny = await e1.PreExecuteAsync("sess-member", "team1", "member", "member-1", "req-deny-1", "dmt_archive", "call-deny-1", 2, "deny-key-1", t0 + 10);
        Assert.Equal(200, deny.Status);
        Assert.Equal("deny", deny.Body.GetProperty("outcome").GetString());
        Assert.Equal("ROLE_FORBIDDEN", deny.Body.GetProperty("messageCode").GetString());

        var missing = await e1.ToolHttpAsync("team1", "dmt_list", "sess-leader", "dsh:call-no-handler", "req-tool-missing");
        Assert.Equal(501, missing.Status);
        var state = await e1.StateAsync("team1");
        var decisions = state.Facts.OfType<DecisionRecord>().ToList();
        var tools = state.Facts.OfType<ToolCallFact>().ToList();
        var allowDecision = decisions.Single(d => d.ToolCallId == "call-allow-1");
        Assert.Equal("allow", allowDecision.Outcome);
        Assert.Equal("leader", allowDecision.Role);
        Assert.NotNull(allowDecision.ContextFlags);
        Assert.True(allowDecision.ContextFlags!.AuthorityInitialized);
        Assert.True(allowDecision.ContextFlags.AuthorityAvailable);
        Assert.Equal("sess-leader", allowDecision.ContextFlags.LeaderSessionId);
        Assert.True((allowDecision.LeaderEpoch ?? 0) >= 1);
        Assert.True((allowDecision.AuthoritySeq ?? 0) >= 1);
        var preAllow = tools.Single(f => f.ToolCallId == "call-allow-1" && f.Phase == "pre-execute");
        Assert.Equal("allow", preAllow.Outcome);
        Assert.Equal("pending", preAllow.Status);
        Assert.Equal("dmt", preAllow.ToolCategory);
        Assert.Equal(allowDecision.DecisionId, preAllow.DecisionId);
        Assert.Equal("req-allow-1", preAllow.EventId);
        Assert.Contains(preAllow.FactId, allowDecision.EvidenceRefs);
        var resultAllow = tools.Single(f => f.ToolCallId == "call-allow-1" && f.Phase == "post-execute");
        Assert.Equal("allow", resultAllow.Outcome);
        Assert.Equal("ok", resultAllow.Status);
        Assert.Equal(allowDecision.DecisionId, resultAllow.DecisionId);
        Assert.Equal("dsh:call-allow-1", resultAllow.CommandId);
        Assert.Equal("req-tool-1", resultAllow.EventId);
        Assert.NotNull(resultAllow.DurationMs);
        Assert.True(resultAllow.DurationMs >= 0);
        Assert.Equal(1, resultAllow.Attempts);
        Assert.True(resultAllow.ResultSizeBytes > 0);
        var missingFact = tools.Single(f => f.ToolCallId == "call-no-handler");
        Assert.Equal("error", missingFact.Outcome);
        Assert.Equal("error", missingFact.Status);
        Assert.Equal("not_implemented", missingFact.ErrorCode);
        Assert.Equal("dsh:call-no-handler", missingFact.CommandId);
        Assert.Null(missingFact.DecisionId);

        var denyDecision = decisions.Single(d => d.ToolCallId == "call-deny-1");
        Assert.Equal("deny", denyDecision.Outcome);
        Assert.Equal("forbidden", denyDecision.ReasonCode);
        Assert.Equal("ROLE_FORBIDDEN", denyDecision.MessageCode);
        Assert.Equal("member", denyDecision.Role);
        var preDeny = tools.Single(f => f.ToolCallId == "call-deny-1");
        Assert.Equal("deny", preDeny.Outcome);
        Assert.Equal("denied", preDeny.Status);
        Assert.Equal(denyDecision.DecisionId, preDeny.DecisionId);
        Assert.DoesNotContain(tools, f => f.ToolCallId == "call-deny-1" && f.Phase == "post-execute");
        Assert.Contains(state.Facts, f => f is SessionFact);
        Assert.Contains(state.Facts, f => f is TurnFact);
        Assert.Contains(state.Journal.Decisions, d => d.DecisionId == allowDecision.DecisionId);
        Assert.NotEmpty(state.TurnProjection.Turns);

        var dbPath = Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite");
        Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, await TablesAsync(dbPath));
        var payload = await AuditPayloadAsync(dbPath, "team1");
        Assert.NotNull(payload);
        Assert.Equal("DMTG", Encoding.ASCII.GetString(payload!, 0, 4));
        var text = Encoding.UTF8.GetString(payload!);
        Assert.Contains("TransactionalStateRecord", text);
        Assert.Contains("call-allow-1", text);
        Assert.Contains("call-deny-1", text);
        Assert.Contains("DecisionRecord", text);
        Assert.DoesNotContain("NOT-FOR-AUDIT-RAW-BODY", text);
    }

    [Fact]
    public async Task Guard_rules_from_real_hooks_veto_pre_execute_and_record_consistent_decision_toolcall_and_finding()
    {
        using var ws = new TestWorkspace();
        var root = Root(ws);
        await using var e1 = await E1Host.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await e1.Host.Commands.BindLeaderAsync("team1", "sess-leader");
        await e1.BootstrapAsync(new("sess-leader", "team1", "leader"), new("sess-member", "team1", "member", "member-1"));
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        var ask = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-ask-1", "ask_user_question", "call-ask-1", 1, "ask-key-1", t0);
        Assert.Equal(200, ask.Status);
        Assert.Equal("deny", ask.Body.GetProperty("outcome").GetString());
        Assert.Equal("orleans-authority", ask.Body.GetProperty("source").GetString());
        Assert.Equal("GUARD_LEADER_ASK_NON_COOP", ask.Body.GetProperty("messageCode").GetString());
        var askPolicy = ask.Body.GetProperty("extensions").GetProperty("x-moss-policy");
        Assert.Equal("guard-leader-ask-non-coop", askPolicy.GetProperty("ruleId").GetString());
        Assert.Equal("1.0.0", askPolicy.GetProperty("ruleVersion").GetString());
        Assert.Equal("guard.leader.ask.noncoop", askPolicy.GetProperty("templateId").GetString());
        Assert.Equal(0, ask.Body.GetProperty("actions").GetArrayLength());

        var basic = await e1.PreExecuteAsync("sess-member", "team1", "member", "member-1", "req-basic-1", "evil_tool", "call-basic-1", 2, "basic-key-1", t0 + 10);
        Assert.Equal(200, basic.Status);
        Assert.Equal("deny", basic.Body.GetProperty("outcome").GetString());
        Assert.Equal("GUARD_BASIC_PERMISSION", basic.Body.GetProperty("messageCode").GetString());
        var basicPolicy = basic.Body.GetProperty("extensions").GetProperty("x-moss-policy");
        Assert.Equal("guard-basic-permission", basicPolicy.GetProperty("ruleId").GetString());
        Assert.Equal("guard.basic.permission", basicPolicy.GetProperty("templateId").GetString());

        var state = await e1.StateAsync("team1");
        var askDecision = state.Facts.OfType<DecisionRecord>().Single(d => d.ToolCallId == "call-ask-1");
        Assert.Equal("deny", askDecision.Outcome);
        Assert.Equal("guard-leader-ask-non-coop", askDecision.RuleId);
        Assert.Equal("1.0.0", askDecision.RuleVersion);
        Assert.Equal("GUARD_LEADER_ASK_NON_COOP", askDecision.MessageCode);
        Assert.Equal("guard.leader.ask.noncoop", askDecision.TemplateId);
        var askTool = state.Facts.OfType<ToolCallFact>().Single(f => f.ToolCallId == "call-ask-1");
        Assert.Equal("deny", askTool.Outcome);
        Assert.Equal("denied", askTool.Status);
        Assert.Equal("ask_user_question", askTool.ToolName);
        Assert.Equal("host-builtin", askTool.ToolCategory);
        Assert.Equal(askDecision.DecisionId, askTool.DecisionId);
        Assert.DoesNotContain(state.Facts.OfType<ToolCallFact>(), f => f.ToolCallId == "call-ask-1" && f.Phase == "post-execute");
        var askFinding = state.Findings.Single(f => f.RuleId == "guard-leader-ask-non-coop" && f.DecisionId == askDecision.DecisionId);
        Assert.True(askFinding.Verdict == "hit");
        Assert.Equal("deny", askFinding.Effect);
        Assert.Equal("medium", askFinding.Severity);
        Assert.Equal("GUARD_LEADER_ASK_NON_COOP", askFinding.MessageCode);
        Assert.Equal("guard.leader.ask.noncoop", askFinding.TemplateId);
        Assert.Equal(askDecision.DecisionId, askFinding.DecisionId);
        Assert.Equal("call-ask-1", askFinding.ToolCallId);
        Assert.Contains(askTool.FactId, askFinding.EvidenceRefs);

        var basicDecision = state.Facts.OfType<DecisionRecord>().Single(d => d.ToolCallId == "call-basic-1");
        Assert.Equal("deny", basicDecision.Outcome);
        Assert.Equal("guard-basic-permission", basicDecision.RuleId);
        Assert.Equal("GUARD_BASIC_PERMISSION", basicDecision.MessageCode);
        var basicTool = state.Facts.OfType<ToolCallFact>().Single(f => f.ToolCallId == "call-basic-1");
        Assert.Equal("deny", basicTool.Outcome);
        Assert.Equal("unknown", basicTool.ToolCategory);
        Assert.Equal("evil_tool", basicTool.ToolName);
        Assert.Equal(basicDecision.DecisionId, basicTool.DecisionId);
        var basicFinding = state.Findings.Single(f => f.RuleId == "guard-basic-permission" && f.DecisionId == basicDecision.DecisionId);
        Assert.Equal("hit", basicFinding.Verdict);
        Assert.Equal("deny", basicFinding.Effect);
        Assert.Equal("high", basicFinding.Severity);
        Assert.Equal("GUARD_BASIC_PERMISSION", basicFinding.MessageCode);
        Assert.Equal("guard.basic.permission", basicFinding.TemplateId);
        Assert.Equal("call-basic-1", basicFinding.ToolCallId);
        Assert.Contains(basicTool.FactId, basicFinding.EvidenceRefs);

        var beforeRevision = state.Revision;
        var beforeDecisions = state.Facts.OfType<DecisionRecord>().Count();
        var beforeFindings = state.Findings.Count;
        var replay = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-ask-1", "ask_user_question", "call-ask-1", 1, "ask-key-1", t0);
        Assert.Equal(200, replay.Status);
        Assert.Equal("deny", replay.Body.GetProperty("outcome").GetString());
        var afterReplay = await e1.StateAsync("team1");
        Assert.Equal(beforeRevision, afterReplay.Revision);
        Assert.Equal(beforeDecisions, afterReplay.Facts.OfType<DecisionRecord>().Count());
        Assert.Equal(beforeFindings, afterReplay.Findings.Count);
    }

    [Fact]
    public async Task Native_member_tools_are_categorized_and_allowed_while_unknown_tools_remain_denied()
    {
        using var ws = new TestWorkspace();
        var root = Root(ws);
        await using var e1 = await E1Host.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await e1.Host.Commands.BindLeaderAsync("team1", "sess-leader");
        await e1.BootstrapAsync(new("sess-leader", "team1", "leader"), new("sess-member", "team1", "member", "member-1"));
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var allowed = new[] { "read", "write", "edit", "apply_patch", "glob", "grep", "pwsh", "bash", "cordis_inspect", "list_agents", "send_message", "team_member", "web_search", "web_fetch", "run_code", "team_task_list" };
        var seq = 1;
        foreach (var toolName in allowed)
        {
            var response = await e1.PreExecuteAsync("sess-member", "team1", "member", "member-1", $"req-native-{seq}", toolName, $"call-native-{seq}", seq, $"native-key-{seq}", t0 + seq * 10);
            Assert.Equal(200, response.Status);
            Assert.Equal("continue", response.Body.GetProperty("outcome").GetString());
            seq += 1;
        }
        var unknown = await e1.PreExecuteAsync("sess-member", "team1", "member", "member-1", $"req-native-{seq}", "mystery_tool", $"call-native-{seq}", seq, $"native-key-{seq}", t0 + seq * 10);
        Assert.Equal(200, unknown.Status);
        Assert.Equal("deny", unknown.Body.GetProperty("outcome").GetString());
        Assert.Equal("GUARD_BASIC_PERMISSION", unknown.Body.GetProperty("messageCode").GetString());
        var state = await e1.StateAsync("team1");
        var basic = state.Facts.OfType<ToolCallFact>().Single(f => f.ToolCallId == $"call-native-{seq}");
        Assert.Equal("mystery_tool", basic.ToolName);
        Assert.Equal("unknown", basic.ToolCategory);
        Assert.Equal("deny", basic.Outcome);
    }

    [Fact]
    public async Task Tool_failure_window_rule_fires_from_real_hook_denials()
    {
        using var ws = new TestWorkspace();
        var root = Root(ws);
        await using var e1 = await E1Host.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await e1.Host.Commands.BindLeaderAsync("team1", "sess-leader");
        await e1.BootstrapAsync(new("sess-leader", "team1", "leader"), new("sess-member", "team1", "member", "member-1"));
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        for (var i = 1; i <= 3; i++)
        {
            var denied = await e1.PreExecuteAsync("sess-member", "team1", "member", "member-1", $"req-fail-{i}", "dmt_archive", $"call-fail-{i}", i, $"fail-key-{i}", t0 + i * 100);
            Assert.Equal(200, denied.Status);
            Assert.Equal("deny", denied.Body.GetProperty("outcome").GetString());
            Assert.Equal("ROLE_FORBIDDEN", denied.Body.GetProperty("messageCode").GetString());
        }
        var state = await e1.StateAsync("team1");
        var failTools = state.Facts.OfType<ToolCallFact>().Where(f => f.ToolCallId?.StartsWith("call-fail-", StringComparison.Ordinal) == true).ToList();
        Assert.Equal(3, failTools.Count);
        Assert.All(failTools, f => Assert.Equal("deny", f.Outcome));
        var window = state.Findings.SingleOrDefault(f => f.RuleId == "tool-failure-window" && f.Verdict == "hit");
        Assert.NotNull(window);
        Assert.Equal("warn", window!.Effect);
        Assert.Equal("high", window.Severity);
        Assert.Equal("TOOL_FAILURE_WINDOW", window.MessageCode);
        Assert.Equal("audit.tool.failure.window", window.TemplateId);
        Assert.True(window.EvidenceRefs.Count >= 3);
        Assert.Equal(failTools.Select(f => f.FactId).OrderBy(x => x, StringComparer.Ordinal), window.EvidenceRefs.OrderBy(x => x, StringComparer.Ordinal));
        Assert.NotNull(window.DecisionId);
        Assert.Contains(failTools.Select(f => f.DecisionId), id => id == window.DecisionId);
        Assert.Equal(3, state.Facts.OfType<DecisionRecord>().Count(d => d.ToolCallId?.StartsWith("call-fail-", StringComparison.Ordinal) == true));

        var allowed = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-after-window", "dmt_summary", "call-after-window", 4, "after-window-key", t0 + 500);
        Assert.Equal(200, allowed.Status);
        Assert.Equal("continue", allowed.Body.GetProperty("outcome").GetString());
    }

    [Fact]
    public async Task Direct_error_does_not_create_policy_decision_and_recovers_after_authority_returns()
    {
        using var ws = new TestWorkspace();
        var root = Root(ws);
        await using var e1 = await E1Host.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configureOptions: options => options.HealthCheckIntervalMs = 600_000);
        await e1.Host.Commands.BindLeaderAsync("team1", "sess-leader");
        await e1.BootstrapAsync(new E1Session("sess-leader", "team1", "leader"));
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        e1.Host.AuthorityCache.Invalidate("team1");
        var directError = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-direct-1", "dmt_summary", "call-direct-1", 1, "direct-key-1", t0);
        Assert.Equal(200, directError.Status);
        Assert.Equal("error", directError.Body.GetProperty("outcome").GetString());
        Assert.Equal("fail-closed", directError.Body.GetProperty("source").GetString());
        Assert.Equal("non-policy-error", directError.Body.GetProperty("error").GetProperty("kind").GetString());
        Assert.Equal("authority_unavailable", directError.Body.GetProperty("error").GetProperty("code").GetString());
        var afterError = await e1.StateAsync("team1");
        Assert.DoesNotContain(afterError.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-direct-1");
        Assert.DoesNotContain(afterError.Facts.OfType<ToolCallFact>(), f => f.ToolCallId == "call-direct-1");
        Assert.Empty(afterError.Facts);
        Assert.Empty(afterError.Findings);
        Assert.Equal(0, afterError.Revision);

        await e1.Host.AuthorityCache.RefreshAsync("team1");
        Assert.True(e1.Host.AuthorityCache.TryGet("team1").Available);
        await e1.Host.WaitReadyAsync();
        var recovered = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-after-direct", "dmt_summary", "call-after-direct", 2, "after-direct-key", t0 + 10);
        Assert.Equal(200, recovered.Status);
        Assert.Equal("continue", recovered.Body.GetProperty("outcome").GetString());
        var state = await e1.StateAsync("team1");
        Assert.Contains(state.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-after-direct" && d.Outcome == "allow");
        Assert.DoesNotContain(state.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-direct-1");
        Assert.DoesNotContain(state.Facts.OfType<ToolCallFact>(), f => f.ToolCallId == "call-direct-1");
    }

    [Fact]
    public async Task Observation_hooks_write_session_turn_facts_and_local_only_spool_without_policy_decision()
    {
        using var ws = new TestWorkspace();
        var root = Root(ws);
        await using var e1 = await E1Host.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await e1.Host.Commands.BindLeaderAsync("team1", "sess-leader");
        await e1.BootstrapAsync(new E1Session("sess-leader", "team1", "leader"));
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var session = await e1.ObserveAsync("session/event", "sess-leader", "team1", "leader", null, "evt-sess-1", 1, "evt-sess-1", t0);
        Assert.Equal(200, session.Status);
        Assert.Equal("warn", session.Body.GetProperty("outcome").GetString());
        Assert.Equal("accepted", session.Body.GetProperty("reasonCode").GetString());
        var turn = await e1.ObserveAsync("turn/start", "sess-leader", "team1", "leader", null, "evt-turn-1", 2, "evt-turn-1", t0 + 10);
        Assert.Equal(200, turn.Status);
        Assert.Equal("warn", turn.Body.GetProperty("outcome").GetString());
        Assert.Equal("accepted", turn.Body.GetProperty("reasonCode").GetString());
        var state = await e1.StateAsync("team1");
        var sessionFact = state.Facts.OfType<SessionFact>().Single(f => f.FactId.StartsWith("session-obs-", StringComparison.Ordinal));
        Assert.Equal("sess-leader", sessionFact.SessionId);
        Assert.Equal("team1", sessionFact.TeamId);
        Assert.Equal("dsh", sessionFact.Preset);
        Assert.Equal("leader", sessionFact.ActorKind);
        Assert.Equal("active", sessionFact.Status);
        Assert.Equal("evt-sess-1", sessionFact.EventId);
        var turnFact = state.Facts.OfType<TurnFact>().Single(f => f.FactId.StartsWith("turn-obs-", StringComparison.Ordinal));
        Assert.Equal("evt-turn-1", turnFact.TurnId);
        Assert.Equal("unknown", turnFact.SourceKind);
        Assert.Equal("started", turnFact.Status);
        Assert.Contains("evt-turn-1", turnFact.SelfIds);
        Assert.Equal("team1", turnFact.TeamId);
        var finding = state.Findings.Single(f => f.RuleId == "turn-source-unknown" && f.EvidenceRefs.Contains(turnFact.FactId));
        Assert.Equal("hit", finding.Verdict);
        Assert.Equal("audit", finding.Effect);
        Assert.Equal("low", finding.Severity);
        Assert.Equal("TURN_SOURCE_UNKNOWN", finding.MessageCode);
        Assert.Equal("audit.turn.source.unknown", finding.TemplateId);
        Assert.Empty(state.Facts.OfType<DecisionRecord>());
        Assert.Empty(state.Facts.OfType<ToolCallFact>());
        Assert.Empty(state.Journal.Decisions);
        var spool = await e1.Host.AuditSpool.ReadAsync("audit-observation:team1");
        Assert.Equal(2, spool.Count);
        Assert.All(spool, entry =>
        {
            Assert.True(entry.LocalOnly);
            Assert.False(entry.ExternalTransmission);
            Assert.Equal("team1", entry.TeamId);
            Assert.DoesNotContain("NOT-FOR-AUDIT-RAW-BODY", entry.PayloadJson);
        });
        Assert.NotEmpty(Directory.GetFiles(e1.Host.Options.AuditSpoolDirectory!, "*.json", SearchOption.TopDirectoryOnly));

        var revision = state.Revision;
        var duplicate = await e1.ObserveAsync("session/event", "sess-leader", "team1", "leader", null, "evt-sess-1", 1, "evt-sess-1", t0);
        Assert.Equal(200, duplicate.Status);
        Assert.Equal("warn", duplicate.Body.GetProperty("outcome").GetString());
        Assert.Equal("duplicate", duplicate.Body.GetProperty("reasonCode").GetString());
        Assert.Equal(revision, (await e1.StateAsync("team1")).Revision);
        Assert.Equal(2, (await e1.Host.AuditSpool.ReadAsync("audit-observation:team1")).Count);
    }

    [Fact]
    public async Task Restart_and_hook_replays_are_idempotent_and_reload_audit_state()
    {
        using var ws = new TestWorkspace();
        var root = Root(ws);
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        long revisionBefore;
        int factsBefore, decisionsBefore, findingsBefore, spoolBefore;
        var host1 = await E1Host.StartAsync(ws, teams);
        try
        {
            await host1.Host.Commands.BindLeaderAsync("team1", "sess-leader");
            await host1.BootstrapAsync(new("sess-leader", "team1", "leader"), new("sess-member", "team1", "member", "member-1"));
            var allow = await host1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-restart-1", "dmt_summary", "call-restart-1", 1, "restart-key-1", t0);
            Assert.Equal(200, allow.Status);
            Assert.Equal("continue", allow.Body.GetProperty("outcome").GetString());
            var obs = await host1.ObserveAsync("session/event", "sess-leader", "team1", "leader", null, "evt-restart-1", 2, "evt-restart-1", t0 + 10);
            Assert.Equal(200, obs.Status);
            Assert.Equal("warn", obs.Body.GetProperty("outcome").GetString());
            var state = await host1.StateAsync("team1");
            revisionBefore = state.Revision;
            factsBefore = state.Facts.Count;
            decisionsBefore = state.Facts.OfType<DecisionRecord>().Count();
            findingsBefore = state.Findings.Count;
            spoolBefore = (await host1.Host.AuditSpool.ReadAsync("audit-observation:team1")).Count;
            Assert.Equal(1, decisionsBefore);
            Assert.Equal(1, spoolBefore);
            var cached = await host1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-restart-1", "dmt_summary", "call-restart-1", 1, "restart-key-1", t0);
            Assert.Equal(200, cached.Status);
            Assert.Equal(revisionBefore, (await host1.StateAsync("team1")).Revision);
        }
        finally { await host1.DisposeAsync(); }

        await using var host2 = await E1Host.StartAsync(ws, teams);
        await host2.BootstrapAsync(new("sess-leader", "team1", "leader"), new("sess-member", "team1", "member", "member-1"));
        var replay = await host2.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-restart-1", "dmt_summary", "call-restart-1", 1, "restart-key-1", t0);
        Assert.Equal(200, replay.Status);
        Assert.Equal("continue", replay.Body.GetProperty("outcome").GetString());
        var obsReplay = await host2.ObserveAsync("session/event", "sess-leader", "team1", "leader", null, "evt-restart-1", 2, "evt-restart-1", t0 + 10);
        Assert.Equal(200, obsReplay.Status);
        Assert.Equal("warn", obsReplay.Body.GetProperty("outcome").GetString());
        var afterReplay = await host2.StateAsync("team1");
        Assert.Equal(revisionBefore, afterReplay.Revision);
        Assert.Equal(factsBefore, afterReplay.Facts.Count);
        Assert.Equal(decisionsBefore, afterReplay.Facts.OfType<DecisionRecord>().Count());
        Assert.Equal(findingsBefore, afterReplay.Findings.Count);
        Assert.Equal(spoolBefore, (await host2.Host.AuditSpool.ReadAsync("audit-observation:team1")).Count);
        Assert.Single(afterReplay.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-restart-1");

        var fresh = await host2.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-restart-2", "dmt_summary", "call-restart-2", 3, "restart-key-2", t0 + 20);
        Assert.Equal(200, fresh.Status);
        Assert.Equal("continue", fresh.Body.GetProperty("outcome").GetString());
        var afterFresh = await host2.StateAsync("team1");
        Assert.Equal(2, afterFresh.Facts.OfType<DecisionRecord>().Count());
        Assert.True(afterFresh.Revision > revisionBefore);
    }

    [Fact]
    public async Task Startup_repair_rebuilds_tampered_projection_and_hook_chain_continues()
    {
        using var ws = new TestWorkspace();
        var root = Root(ws);
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        long corruptRevision;
        string decisionId;
        var host1 = await E1Host.StartAsync(ws, teams);
        try
        {
            await host1.Host.Commands.BindLeaderAsync("team1", "sess-leader");
            await host1.BootstrapAsync(new E1Session("sess-leader", "team1", "leader"));
            var allow = await host1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-recover-1", "dmt_summary", "call-recover-1", 1, "recover-key-1", t0);
            Assert.Equal(200, allow.Status);
            var state = await host1.StateAsync("team1");
            var decision = state.Facts.OfType<DecisionRecord>().Single(d => d.ToolCallId == "call-recover-1");
            decisionId = decision.DecisionId!;
            Assert.NotEmpty(state.TurnProjection.Turns);
            Assert.NotEmpty(state.Journal.Decisions);
            var corrupt = state.DeepClone();
            corrupt.TurnProjection.Turns.Clear();
            corrupt.TurnProjection.OrphanToolCalls.Clear();
            corrupt.Journal.Decisions.Clear();
            corrupt.Journal.DecisionToToolCalls.Clear();
            corrupt.Journal.ToolCallToDecisions.Clear();
            corrupt.Journal.DecisionToCommand.Clear();
            corrupt.Journal.DecisionToEvent.Clear();
            corrupt.Revision = state.Revision + 1;
            corruptRevision = corrupt.Revision;
            var tampered = await host1.Host.AuditStore.WriteAsync("team1", state.Revision, corrupt);
            Assert.True(tampered.Ok);
        }
        finally { await host1.DisposeAsync(); }

        await using var host2 = await E1Host.StartAsync(ws, teams);
        var repaired = await host2.StateAsync("team1");
        Assert.Equal(corruptRevision + 1, repaired.Revision);
        Assert.NotEmpty(repaired.TurnProjection.Turns);
        Assert.NotEmpty(repaired.Journal.Decisions);
        Assert.Contains(repaired.Journal.Decisions, d => d.DecisionId == decisionId);
        var recovery = await host2.Host.AuditLedger.RecoverAsync("team1");
        Assert.True(recovery.Valid);
        Assert.False(recovery.ProjectionRepaired);
        Assert.False(recovery.JournalRepaired);
        await host2.BootstrapAsync(new E1Session("sess-leader", "team1", "leader"));
        var next = await host2.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-recover-2", "dmt_summary", "call-recover-2", 2, "recover-key-2", t0 + 10);
        Assert.Equal(200, next.Status);
        Assert.Equal("continue", next.Body.GetProperty("outcome").GetString());
        var after = await host2.StateAsync("team1");
        Assert.Equal(2, after.Facts.OfType<DecisionRecord>().Count());
        Assert.Contains(after.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-recover-2");
    }

    [Fact]
    public async Task Audit_write_failure_indoubt_reply_loss_and_cas_conflict_are_fail_closed_or_recovered_over_real_hooks()
    {
        using var ws = new TestWorkspace();
        var root = Root(ws);
        FaultingAuditGrainStore? fault = null;
        await using var e1 = await E1Host.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, services =>
        {
            services.AddSingleton<IAuditGrainStore>(sp =>
            {
                fault = new FaultingAuditGrainStore(new SqliteAuditGrainStore(sp.GetRequiredService<IGrainFactory>()));
                return fault;
            });
        });
        Assert.NotNull(fault);
        await e1.Host.Commands.BindLeaderAsync("team1", "sess-leader");
        await e1.BootstrapAsync(new E1Session("sess-leader", "team1", "leader"));
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        fault!.ThrowOnWrite = true;
        var before = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-fault-before", "dmt_summary", "call-fault-before", 1, "fault-before-key", t0);
        Assert.Equal(503, before.Status);
        Assert.Equal("audit_sink_failed", before.Body.GetProperty("error").GetProperty("code").GetString());
        Assert.True(before.Body.GetProperty("error").GetProperty("retryable").GetBoolean());
        var empty = await e1.StateAsync("team1");
        Assert.DoesNotContain(empty.Facts, f => f.ToolCallId == "call-fault-before");
        var retry = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-fault-before", "dmt_summary", "call-fault-before", 1, "fault-before-key", t0);
        Assert.Equal(200, retry.Status);
        Assert.Equal("continue", retry.Body.GetProperty("outcome").GetString());
        var afterRetry = await e1.StateAsync("team1");
        Assert.Single(afterRetry.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-fault-before");
        Assert.Single(afterRetry.Facts.OfType<ToolCallFact>(), f => f.ToolCallId == "call-fault-before" && f.Phase == "pre-execute");

        fault.LoseReplyAfterCommit = true;
        var indoubt = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-fault-after", "dmt_summary", "call-fault-after", 2, "fault-after-key", t0 + 10);
        Assert.Equal(503, indoubt.Status);
        Assert.Equal("audit_sink_failed", indoubt.Body.GetProperty("error").GetProperty("code").GetString());
        var committedReality = await e1.StateAsync("team1");
        Assert.Single(committedReality.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-fault-after");
        Assert.Single(committedReality.Facts.OfType<ToolCallFact>(), f => f.ToolCallId == "call-fault-after" && f.Phase == "pre-execute");
        var retryAfterLost = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-fault-after", "dmt_summary", "call-fault-after", 2, "fault-after-key", t0 + 10);
        Assert.Equal(200, retryAfterLost.Status);
        Assert.Equal("continue", retryAfterLost.Body.GetProperty("outcome").GetString());
        var afterLost = await e1.StateAsync("team1");
        Assert.Single(afterLost.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-fault-after");
        Assert.Single(afterLost.Facts.OfType<ToolCallFact>(), f => f.ToolCallId == "call-fault-after" && f.Phase == "pre-execute");

        fault.ConflictOnce = true;
        var conflict = await e1.PreExecuteAsync("sess-leader", "team1", "leader", null, "req-fault-conflict", "dmt_summary", "call-fault-conflict", 3, "fault-conflict-key", t0 + 20);
        Assert.Equal(200, conflict.Status);
        Assert.Equal("continue", conflict.Body.GetProperty("outcome").GetString());
        var afterConflict = await e1.StateAsync("team1");
        Assert.Single(afterConflict.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-fault-conflict");
        Assert.Single(afterConflict.Facts.OfType<ToolCallFact>(), f => f.ToolCallId == "call-fault-conflict" && f.Phase == "pre-execute");

        fault.ThrowOnWrite = true;
        var obsFailed = await e1.ObserveAsync("session/event", "sess-leader", "team1", "leader", null, "evt-fault-obs", 4, "evt-fault-obs", t0 + 30);
        Assert.Equal(503, obsFailed.Status);
        Assert.Equal("audit_sink_failed", obsFailed.Body.GetProperty("error").GetProperty("code").GetString());
        var afterObsFail = await e1.StateAsync("team1");
        Assert.DoesNotContain(afterObsFail.Facts.OfType<SessionFact>(), f => f.EventId == "evt-fault-obs");
        var obsRetry = await e1.ObserveAsync("session/event", "sess-leader", "team1", "leader", null, "evt-fault-obs", 4, "evt-fault-obs", t0 + 30);
        Assert.Equal(200, obsRetry.Status);
        Assert.Equal("warn", obsRetry.Body.GetProperty("outcome").GetString());
        Assert.Equal("accepted", obsRetry.Body.GetProperty("reasonCode").GetString());
        var afterObsRetry = await e1.StateAsync("team1");
        Assert.Contains(afterObsRetry.Facts.OfType<SessionFact>(), f => f.EventId == "evt-fault-obs");
        var obsSpool = await e1.Host.AuditSpool.ReadAsync("audit-observation:team1");
        var spooled = Assert.Single(obsSpool);
        Assert.Equal("team1", spooled.TeamId);
        Assert.True(spooled.LocalOnly);
    }

    [Fact]
    public async Task Multi_team_hook_audit_isolated_in_sqlite_and_spool_and_sink_bridge_fails_closed()
    {
        using var ws = new TestWorkspace();
        var root = Root(ws);
        var teams = new[]
        {
            new TeamRegistration { TeamId = "team1", WorkspaceRoot = root },
            new TeamRegistration { TeamId = "team2", WorkspaceRoot = root },
            new TeamRegistration { TeamId = "team3", WorkspaceRoot = root },
        };
        await using var e1 = await E1Host.StartAsync(ws, teams);
        await e1.Host.Commands.BindLeaderAsync("team1", "sess-leader-1");
        await e1.Host.Commands.BindLeaderAsync("team2", "sess-leader-2");
        await e1.BootstrapAsync(
            new("sess-leader-1", "team1", "leader"),
            new("sess-leader-2", "team2", "leader"),
            new("sess-member-2", "team2", "member", "member-2"));
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var one = await e1.PreExecuteAsync("sess-leader-1", "team1", "leader", null, "req-t1", "dmt_summary", "call-t1", 1, "key-t1", t0);
        Assert.Equal(200, one.Status);
        Assert.Equal("continue", one.Body.GetProperty("outcome").GetString());
        var two = await e1.PreExecuteAsync("sess-leader-2", "team2", "leader", null, "req-t2", "dmt_summary", "call-t2", 1, "key-t2", t0 + 10);
        Assert.Equal(200, two.Status);
        Assert.Equal("continue", two.Body.GetProperty("outcome").GetString());
        var obs1 = await e1.ObserveAsync("session/event", "sess-leader-1", "team1", "leader", null, "evt-t1", 2, "evt-t1", t0 + 20);
        Assert.Equal(200, obs1.Status);
        var obs2 = await e1.ObserveAsync("session/event", "sess-leader-2", "team2", "leader", null, "evt-t2", 2, "evt-t2", t0 + 30);
        Assert.Equal(200, obs2.Status);
        var state1 = await e1.StateAsync("team1");
        var state2 = await e1.StateAsync("team2");
        Assert.All(state1.Facts, f => Assert.Equal("team1", f.TeamId));
        Assert.All(state2.Facts, f => Assert.Equal("team2", f.TeamId));
        Assert.Contains(state1.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-t1");
        Assert.DoesNotContain(state1.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-t2");
        Assert.Contains(state2.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-t2");
        Assert.DoesNotContain(state2.Facts.OfType<DecisionRecord>(), d => d.ToolCallId == "call-t1");
        var db1 = Path.Combine(root, ".moss-team", "teams", "team1", "dsh-moss-team.sqlite");
        var db2 = Path.Combine(root, ".moss-team", "teams", "team2", "dsh-moss-team.sqlite");
        Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, await TablesAsync(db1));
        Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, await TablesAsync(db2));
        Assert.NotNull(await AuditPayloadAsync(db1, "team1"));
        Assert.NotNull(await AuditPayloadAsync(db2, "team2"));
        Assert.Single(await e1.Host.AuditSpool.ReadAsync("audit-observation:team1"));
        Assert.Single(await e1.Host.AuditSpool.ReadAsync("audit-observation:team2"));
        Assert.Equal(2, Directory.GetFiles(e1.Host.Options.AuditSpoolDirectory!, "*.json", SearchOption.TopDirectoryOnly).Length);

        var sink = e1.Host.Services.GetRequiredService<IHookAuditSink>();
        var snapshot = e1.Host.AuthorityCache.TryGet("team1").Snapshot!;
        HookAuditContext Context(string teamId, string role) => new()
        {
            RequestId = "req-bridge", HookName = "tools/pre-execute", TeamId = teamId, SessionId = "sess-leader-1", Role = role, Actor = role,
            Authority = new HookAuditAuthority
            {
                Incarnation = snapshot.Incarnation, LeaderSessionId = snapshot.LeaderSessionId ?? "", LeaderEpoch = snapshot.LeaderEpoch, AuthoritySeq = snapshot.AuthoritySeq,
                ConfigRevision = snapshot.ConfigRevision, CommanderEnabled = snapshot.CommanderEnabled, CooperativeEnabled = snapshot.CooperativeEnabled, Status = snapshot.Status, Initialized = snapshot.Initialized,
            },
            ToolName = "dmt_summary", ToolCategory = "fixed", ToolCallId = "call-bridge", OccurredAtMs = t0,
            ContextFlags = new Dictionary<string, bool> { ["commanderEnabled"] = snapshot.CommanderEnabled, ["cooperativeEnabled"] = snapshot.CooperativeEnabled },
        };
        var valid = Context("team1", "leader");
        Assert.Null(await sink.EvaluatePreExecuteAsync(valid));
        await Assert.ThrowsAsync<InvalidOperationException>(() => sink.EvaluatePreExecuteAsync(Context("team1", "attacker")).AsTask());
        var unboundSnapshot = e1.Host.AuthorityCache.TryGetWarmSnapshot("team3", out var warm) ? warm : null;
        Assert.NotNull(unboundSnapshot);
        var unbound = new HookAuditContext
        {
            RequestId = "req-bridge-unbound", HookName = "tools/pre-execute", TeamId = "team3", SessionId = "sess-leader-3", Role = "leader", Actor = "leader",
            Authority = new HookAuditAuthority { Incarnation = "inc-unbound", LeaderSessionId = "", LeaderEpoch = 0, AuthoritySeq = 0, Status = "active", Initialized = true },
            ToolName = "dmt_summary", ToolCategory = "fixed", ToolCallId = "call-bridge-2", OccurredAtMs = t0,
        };
        await Assert.ThrowsAsync<InvalidOperationException>(() => sink.EvaluatePreExecuteAsync(unbound).AsTask());
        var missingAuthority = new HookAuditContext { RequestId = "req-no-auth", HookName = "tools/pre-execute", TeamId = "team1", SessionId = "sess-leader-1", Role = "leader", ToolName = "dmt_summary", ToolCategory = "fixed", OccurredAtMs = t0 };
        await Assert.ThrowsAsync<InvalidOperationException>(() => sink.EvaluatePreExecuteAsync(missingAuthority).AsTask());
    }
}
