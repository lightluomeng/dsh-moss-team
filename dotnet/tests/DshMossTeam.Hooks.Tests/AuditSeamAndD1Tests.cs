using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;
using static DshMossTeam.Hooks.Tests.HooksTestFactory;

namespace DshMossTeam.Hooks.Tests;

public sealed class RecordingAuditSink : IHookAuditSink
{
    private readonly object _gate = new();
    public List<HookAuditContext> Evaluated { get; } = [];
    public List<HookAuditDecisionCandidate> Decisions { get; } = [];
    public List<HookAuditToolCallCandidate> ToolCalls { get; } = [];
    public List<HookAuditObservationCandidate> Observations { get; } = [];
    public Func<HookAuditContext, HookPolicyVerdict?>? Policy { get; set; }
    public bool ThrowDecision { get; set; }
    public bool ThrowObservation { get; set; }
    public bool ThrowToolCall { get; set; }
    public int DecisionCount { get { lock (_gate) return Decisions.Count; } }
    public int ToolCallCount { get { lock (_gate) return ToolCalls.Count; } }
    public int ObservationCount { get { lock (_gate) return Observations.Count; } }
    public int EvaluationCount { get { lock (_gate) return Evaluated.Count; } }

    public ValueTask<HookPolicyVerdict?> EvaluatePreExecuteAsync(HookAuditContext context, CancellationToken cancellationToken = default)
    {
        lock (_gate) Evaluated.Add(context);
        return ValueTask.FromResult(Policy?.Invoke(context));
    }

    public ValueTask RecordPolicyDecisionAsync(HookAuditDecisionCandidate decision, CancellationToken cancellationToken = default)
    {
        if (ThrowDecision) throw new InvalidOperationException("audit write failed");
        lock (_gate) Decisions.Add(decision);
        return ValueTask.CompletedTask;
    }

    public ValueTask RecordToolCallAsync(HookAuditToolCallCandidate toolCall, CancellationToken cancellationToken = default)
    {
        if (ThrowToolCall) throw new InvalidOperationException("tool audit write failed");
        lock (_gate) ToolCalls.Add(toolCall);
        return ValueTask.CompletedTask;
    }

    public ValueTask RecordObservationAsync(HookAuditObservationCandidate observation, CancellationToken cancellationToken = default)
    {
        if (ThrowObservation) throw new InvalidOperationException("observation audit write failed");
        lock (_gate) Observations.Add(observation);
        return ValueTask.CompletedTask;
    }
}

public sealed class AuditSeamAndD1Tests
{
    private static readonly object LeaderBinding = new Dictionary<string, object?> { ["teamId"] = "team-a", ["role"] = "leader" };
    private static readonly object MemberBinding = new Dictionary<string, object?> { ["teamId"] = "team-a", ["role"] = "member" };

    private static async Task<Dictionary<string, string>> BootstrapAsync(HooksHostHandle host)
    {
        var response = await SendAsync(host.Client, "POST", "/v1/bootstrap", host.HooksOptions.AdapterToken, new
        {
            adapterInstanceId = "adapter-audit",
            bindings = new object[]
            {
                new { sessionId = "sess-leader", teamId = "team-a", role = "leader" },
                new { sessionId = "sess-member", teamId = "team-a", role = "member", memberId = "member-1" },
                new { sessionId = "sess-leader-new", teamId = "team-a", role = "leader" },
                new { sessionId = "sess-reviewer", teamId = "team-a", role = "reviewer", memberId = "reviewer-1" },
            },
        });
        Assert.Equal(200, response.Status);
        var tokens = new Dictionary<string, string>();
        foreach (var p in response.Body!.Value.GetProperty("sessionTokens").EnumerateObject()) tokens[p.Name] = p.Value.GetString()!;
        return tokens;
    }

    [Fact]
    public async Task Authority_status_separates_initialized_from_authorizable_across_real_host_states()
    {
        await using var host = await StartAsync();
        var tokens = await BootstrapAsync(host);
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);

        var unbound = await SendAsync(host.Client, "GET", "/v1/session/sess-leader/authority", host.HooksOptions.PanelToken);
        Assert.Equal(200, unbound.Status);
        Assert.True(unbound.Body!.Value.GetProperty("initialized").GetBoolean());
        Assert.False(unbound.Body!.Value.GetProperty("authorizable").GetBoolean());
        Assert.Equal("authority_unbound", unbound.Body!.Value.GetProperty("code").GetString());
        Assert.Contains("authority_unbound", unbound.Body!.Value.GetProperty("flags").EnumerateArray().Select(x => x.GetString()));
        Assert.True(unbound.Body!.Value.GetProperty("authoritySeq").GetInt64() > 0);

        await host.Commands.BindLeaderAsync("team-a", "sess-leader");
        var bound = await SendAsync(host.Client, "GET", "/v1/session/sess-leader/authority", host.HooksOptions.PanelToken);
        Assert.Equal(200, bound.Status);
        Assert.True(bound.Body!.Value.GetProperty("initialized").GetBoolean());
        Assert.True(bound.Body!.Value.GetProperty("authorizable").GetBoolean());
        Assert.Equal("authorizable", bound.Body!.Value.GetProperty("code").GetString());
Assert.Equal("sess-leader", bound.Body!.Value.GetProperty("leaderSessionId").GetString());
Assert.True(bound.Body!.Value.GetProperty("leaderEpoch").GetInt64() > 0);
Assert.Equal(JsonValueKind.String, bound.Body!.Value.GetProperty("policyRevision").ValueKind);
Assert.False(string.IsNullOrWhiteSpace(bound.Body!.Value.GetProperty("policyRevision").GetString()));
Assert.Equal(bound.Body!.Value.GetProperty("toolPolicyRevision").GetInt64().ToString(System.Globalization.CultureInfo.InvariantCulture), bound.Body!.Value.GetProperty("policyRevision").GetString());

        var member = await SendAsync(host.Client, "GET", "/v1/session/sess-member/authority", tokens["sess-member"]);
        Assert.Equal(200, member.Status);
        Assert.True(member.Body!.Value.GetProperty("initialized").GetBoolean());
        Assert.True(member.Body!.Value.GetProperty("authorizable").GetBoolean());
        Assert.Equal("member", member.Body!.Value.GetProperty("role").GetString());

        var memberCannotUseLeaderBinding = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, PreExecute("d1-member-deny", "tools/pre-execute", "pre-execute", "sess-member", MemberBinding, ToolCall("d1-call-0", "dmt_archive")));
        Assert.Equal(200, memberCannotUseLeaderBinding.Status);
        Assert.Equal("deny", memberCannotUseLeaderBinding.Body!.Value.GetProperty("outcome").GetString());

        await host.Commands.BindLeaderAsync("team-a", "sess-leader-new");
        var oldLeader = await SendAsync(host.Client, "GET", "/v1/session/sess-leader/authority", host.HooksOptions.PanelToken);
        Assert.Equal(200, oldLeader.Status);
        Assert.True(oldLeader.Body!.Value.GetProperty("initialized").GetBoolean());
        Assert.False(oldLeader.Body!.Value.GetProperty("authorizable").GetBoolean());
        Assert.Equal("authority_stale", oldLeader.Body!.Value.GetProperty("code").GetString());
        Assert.Contains("leader_mismatch", oldLeader.Body!.Value.GetProperty("flags").EnumerateArray().Select(x => x.GetString()));
        var newLeader = await SendAsync(host.Client, "GET", "/v1/session/sess-leader-new/authority", host.HooksOptions.PanelToken);
        Assert.Equal(200, newLeader.Status);
        Assert.True(newLeader.Body!.Value.GetProperty("authorizable").GetBoolean());
        Assert.Equal("sess-leader-new", newLeader.Body!.Value.GetProperty("leaderSessionId").GetString());

        host.Cache.Invalidate("team-a");
        var unavailable = host.Cache.TryGet("team-a");
        Assert.False(unavailable.Available);
        Assert.False(unavailable.Authorizable);
    }

    [Fact]
    public async Task Audit_sink_receives_allow_deny_toolcall_observation_and_separates_non_policy_errors()
    {
        var sink = new RecordingAuditSink();
        await using var host = await StartAsync(configureServices: services => services.AddSingleton<IHookAuditSink>(sink));
        var tokens = await BootstrapAsync(host);
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");
        var handlerCalls = 0;
        host.Dispatcher.RegisterHandler("dmt_summary", (args, context, ct) => { Interlocked.Increment(ref handlerCalls); using var doc = JsonDocument.Parse("{\"ok\":true,\"data\":{\"counts\":{}}}"); return Task.FromResult(doc.RootElement.Clone()); });

        var allowEnvelope = PreExecute("req-audit-allow-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("audit-call-1", "dmt_summary", new { text = "TOP-SECRET-PROMPT-BODY" }), 41, "audit-idem-1");
        var first = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, allowEnvelope);
        Assert.Equal(200, first.Status);
        Assert.Equal("continue", first.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal(1, sink.DecisionCount);
        var allowRecord = sink.Decisions[0];
        Assert.Equal("allow", allowRecord.Outcome);
        Assert.Equal("allow", allowRecord.PolicyOutcome);
        Assert.Equal("tools/pre-execute", allowRecord.HookName);
        Assert.Equal("dmt_summary", allowRecord.ToolName);
        Assert.Equal("audit-call-1", allowRecord.ToolCallId);
        Assert.Equal("req-audit-allow-1", allowRecord.Context.RequestId);
        Assert.Equal("team-a", allowRecord.Context.TeamId);
        Assert.Equal("sess-leader", allowRecord.Context.SessionId);
        Assert.Equal("leader", allowRecord.Context.Role);
        Assert.Equal("leader", allowRecord.Context.Actor);
        Assert.True(allowRecord.Context.Authority!.Initialized);
        Assert.True(allowRecord.Context.Authority.AuthoritySeq > 0);
        Assert.True(allowRecord.Context.Authority.LeaderEpoch > 0);
        Assert.Contains("commanderEnabled", allowRecord.Context.ContextFlags.Keys);
        Assert.False(string.IsNullOrEmpty(allowRecord.DecisionId));

        var cached = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, allowEnvelope);
        Assert.Equal("continue", cached.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal(1, sink.DecisionCount);
        Assert.True(sink.EvaluationCount >= 2);

        var toolResult = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { secret = "TOP-SECRET-ARGS" }, commandId = "dsh:audit-call-1", requestId = "tool-req-1", correlationId = "corr-1", causationId = "cause-1" });
        Assert.Equal(200, toolResult.Status);
        Assert.Equal(1, handlerCalls);
        Assert.Equal(1, sink.ToolCallCount);
        var toolRecord = sink.ToolCalls[0];
        Assert.Equal("ok", toolRecord.Status);
        Assert.Equal("allow", toolRecord.Outcome);
        Assert.Equal("dmt_summary", toolRecord.ToolName);
        Assert.Equal("fixed", toolRecord.ToolCategory);
        Assert.Equal("audit-call-1", toolRecord.ToolCallId);
        Assert.Equal(allowRecord.DecisionId, toolRecord.DecisionId);
        Assert.Equal("dsh:audit-call-1", toolRecord.CommandId);
        Assert.Equal("tool-req-1", toolRecord.Context.RequestId);
        Assert.Equal("corr-1", toolRecord.Context.CorrelationId);
        Assert.Equal("cause-1", toolRecord.Context.CausationId);
        Assert.Equal(1, toolRecord.Attempts);
        Assert.True(toolRecord.DurationMs >= 0);
        Assert.True(toolRecord.ResultSizeBytes is > 0);
        Assert.Equal(false, toolRecord.ResultTruncated);
        var serialized = JsonSerializer.Serialize(toolRecord, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.DoesNotContain("TOP-SECRET-ARGS", serialized);
        Assert.DoesNotContain("TOP-SECRET-PROMPT-BODY", JsonSerializer.Serialize(allowRecord, new JsonSerializerOptions(JsonSerializerDefaults.Web)));

        var deny = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, PreExecute("req-audit-deny-1", "tools/pre-execute", "pre-execute", "sess-member", MemberBinding, ToolCall("audit-call-2", "dmt_archive"), 42, "audit-idem-2"));
        Assert.Equal(200, deny.Status);
        Assert.Equal("deny", deny.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal(2, sink.DecisionCount);
        var denyRecord = sink.Decisions[^1];
        Assert.Equal("deny", denyRecord.Outcome);
        Assert.Equal("deny", denyRecord.PolicyOutcome);
        Assert.Equal("forbidden", denyRecord.ReasonCode);
        Assert.Equal("ROLE_FORBIDDEN", denyRecord.MessageCode);
        Assert.Equal("member", denyRecord.Context.Role);
        Assert.Equal("member-1", denyRecord.Context.Actor);

        var observationEnvelope = PreExecute("evt-audit-1", "session/event", "session/event", "sess-leader", LeaderBinding, null, 43, "evt-audit-1");
        var observation = await SendAsync(host.Client, "POST", "/v1/hooks/session/event", host.HooksOptions.AdapterToken, observationEnvelope);
        Assert.Equal(200, observation.Status);
        Assert.Equal("warn", observation.Body!.Value.GetProperty("outcome").GetString());
        Assert.False(observation.Body!.Value.TryGetProperty("source", out _));
        Assert.Equal(1, sink.ObservationCount);
        var obsRecord = sink.Observations[0];
        Assert.Equal("session", obsRecord.Kind);
        Assert.Equal("observation", obsRecord.SourceKind);
        Assert.False(obsRecord.Authoritative);
        Assert.Equal("evt-audit-1", obsRecord.EventId);
        Assert.Equal(43, obsRecord.Seq);
        Assert.Equal("sess-leader", obsRecord.Context.SessionId);
        var duplicateObservation = await SendAsync(host.Client, "POST", "/v1/hooks/session/event", host.HooksOptions.AdapterToken, observationEnvelope);
        Assert.Equal("duplicate", duplicateObservation.Body!.Value.GetProperty("reasonCode").GetString());
        Assert.Equal(1, sink.ObservationCount);

        host.Cache.Invalidate("team-a");
        var nonPolicy = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, PreExecute("req-audit-error-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("audit-call-3", "dmt_summary"), 44, "audit-idem-3"));
        Assert.Equal(200, nonPolicy.Status);
        Assert.Equal("error", nonPolicy.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal("fail-closed", nonPolicy.Body!.Value.GetProperty("source").GetString());
        Assert.Equal(2, sink.DecisionCount);
        var evalCountBefore = sink.EvaluationCount;
        await host.Cache.RefreshAsync("team-a");
        Assert.Equal(evalCountBefore, sink.EvaluationCount);
    }

    [Fact]
    public async Task Audit_policy_veto_changes_pre_execute_and_direct_tool_http_and_failures_are_fail_closed()
    {
        var sink = new RecordingAuditSink();
        await using var host = await StartAsync(configureServices: services => services.AddSingleton<IHookAuditSink>(sink));
        var tokens = await BootstrapAsync(host);
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");
        var handlerCalls = 0;
        host.Dispatcher.RegisterHandler("dmt_summary", (args, context, ct) => { Interlocked.Increment(ref handlerCalls); using var doc = JsonDocument.Parse("{\"ok\":true,\"data\":{}}"); return Task.FromResult(doc.RootElement.Clone()); });

        var allowEnvelope = PreExecute("req-veto-1", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("veto-call-1", "dmt_summary"), 51, "veto-idem-1");
        var allow = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, allowEnvelope);
        Assert.Equal("continue", allow.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal(1, sink.DecisionCount);
        sink.Policy = ctx => new HookPolicyVerdict { Outcome = "deny", RuleId = "guard-basic-permission", RuleVersion = "1", ReasonCode = "rule_denied", MessageCode = "GUARD_RULE_DENY", TemplateId = "tpl-policy-deny" };
        var vetoSameKey = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, allowEnvelope);
        Assert.Equal(200, vetoSameKey.Status);
        Assert.Equal("deny", vetoSameKey.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal("orleans-authority", vetoSameKey.Body!.Value.GetProperty("source").GetString());
        Assert.Equal("rule_denied", vetoSameKey.Body!.Value.GetProperty("reasonCode").GetString());
        Assert.Equal("GUARD_RULE_DENY", vetoSameKey.Body!.Value.GetProperty("messageCode").GetString());
        Assert.Equal(0, vetoSameKey.Body!.Value.GetProperty("actions").GetArrayLength());
        Assert.Equal("guard-basic-permission", vetoSameKey.Body!.Value.GetProperty("extensions").GetProperty("x-moss-policy").GetProperty("ruleId").GetString());
        Assert.Equal(2, sink.DecisionCount);
        Assert.Equal("guard-basic-permission", sink.Decisions[^1].RuleId);
        Assert.Equal("tpl-policy-deny", sink.Decisions[^1].TemplateId);
        Assert.Equal(0, handlerCalls);

        var directDenied = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { }, commandId = "dsh:veto-call-1", requestId = "tool-veto-1" });
        Assert.Equal(403, directDenied.Status);
        Assert.Equal("GUARD_RULE_DENY", directDenied.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.Equal("guard-basic-permission", directDenied.Body!.Value.GetProperty("error").GetProperty("details").GetProperty("ruleId").GetString());
        Assert.Equal(0, handlerCalls);
        Assert.Equal("denied", sink.ToolCalls[^1].Status);
        Assert.Equal("deny", sink.ToolCalls[^1].Outcome);

        sink.Policy = _ => throw new InvalidOperationException("rule evaluation unavailable");
        var decisionBefore = sink.DecisionCount;
        var evalFailed = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, PreExecute("req-veto-err", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("veto-call-2", "dmt_summary"), 52, "veto-idem-2"));
        Assert.Equal(503, evalFailed.Status);
        Assert.Equal("policy_evaluation_failed", evalFailed.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.True(evalFailed.Body!.Value.GetProperty("error").GetProperty("retryable").GetBoolean());
        Assert.Equal(decisionBefore, sink.DecisionCount);
        var directEvalFailed = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { }, commandId = "dsh:veto-call-2" });
        Assert.Equal(503, directEvalFailed.Status);
        Assert.Equal("policy_evaluation_failed", directEvalFailed.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.Equal(0, handlerCalls);

        sink.Policy = null;
        sink.ThrowDecision = true;
        var auditFailed = await SendAsync(host.Client, "POST", "/v1/hooks/tools/pre-execute", host.HooksOptions.AdapterToken, PreExecute("req-veto-audit", "tools/pre-execute", "pre-execute", "sess-leader", LeaderBinding, ToolCall("veto-call-3", "dmt_summary"), 53, "veto-idem-3"));
        Assert.Equal(503, auditFailed.Status);
        Assert.Equal("audit_sink_failed", auditFailed.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.True(auditFailed.Body!.Value.GetProperty("error").GetProperty("retryable").GetBoolean());
        Assert.Equal(0, handlerCalls);
        sink.ThrowDecision = false;

        sink.ThrowObservation = true;
        var obsFailed = await SendAsync(host.Client, "POST", "/v1/hooks/session/event", host.HooksOptions.AdapterToken, PreExecute("evt-audit-fail", "session/event", "session/event", "sess-leader", LeaderBinding, null, 54, "evt-audit-fail"));
        Assert.Equal(503, obsFailed.Status);
        Assert.Equal("audit_sink_failed", obsFailed.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.Equal(0, sink.ObservationCount);
        sink.ThrowObservation = false;
        var obsRetryEnvelope = PreExecute("evt-audit-fail", "session/event", "session/event", "sess-leader", LeaderBinding, null, 54, "evt-audit-fail");
        var obsRetried = await SendAsync(host.Client, "POST", "/v1/hooks/session/event", host.HooksOptions.AdapterToken, obsRetryEnvelope);
        Assert.Equal(200, obsRetried.Status);
        Assert.Equal("warn", obsRetried.Body!.Value.GetProperty("outcome").GetString());
        Assert.Equal("accepted", obsRetried.Body!.Value.GetProperty("reasonCode").GetString());
        Assert.Equal(1, sink.ObservationCount);
    }

    [Fact]
    public async Task Tool_dispatch_generates_unique_ids_without_command_id_and_post_execute_audit_failure_is_non_retryable()
    {
        var sink = new RecordingAuditSink();
        await using var host = await StartAsync(configureServices: services => services.AddSingleton<IHookAuditSink>(sink));
        var tokens = await BootstrapAsync(host);
        await host.Commands.BindLeaderAsync("team-a", "sess-leader");
        var handlerCalls = 0;
        host.Dispatcher.RegisterHandler("dmt_summary", (args, context, ct) => { var n = Interlocked.Increment(ref handlerCalls); using var doc = JsonDocument.Parse($"{{\"ok\":true,\"data\":{{\"n\":{n}}}}}"); return Task.FromResult(doc.RootElement.Clone()); });

        var first = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { } });
        Assert.Equal(200, first.Status);
        var second = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { } });
        Assert.Equal(200, second.Status);
        Assert.Equal(2, handlerCalls);
        Assert.Equal(2, sink.ToolCallCount);
        Assert.NotEqual(sink.ToolCalls[0].ToolCallId, sink.ToolCalls[1].ToolCallId);
        Assert.False(string.IsNullOrWhiteSpace(sink.ToolCalls[0].ToolCallId));
        Assert.False(string.IsNullOrWhiteSpace(sink.ToolCalls[1].ToolCallId));
        var oldFallback = "call-" + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes("team-a|sess-leader||dmt_summary|tool"))).ToLowerInvariant()[..20];
        Assert.NotEqual(oldFallback, sink.ToolCalls[0].ToolCallId);

        var ownerDispatch = await host.Dispatcher.DispatchAsync("sess-leader", "team-a", "dmt_summary", JsonDocument.Parse("{}").RootElement.Clone(), "owner-tool-req-1", CancellationToken.None, new HookAuditCorrelation { RequestId = "owner-tool-req-1", EventId = "owner-tool-req-1", CommandId = "owner-tool-req-1" });
        Assert.Equal("ok", ownerDispatch.Status);
        var ownerRecord = sink.ToolCalls[^1];
        Assert.Equal("owner-tool-req-1", ownerRecord.CommandId);
        Assert.Equal("owner-tool-req-1", ownerRecord.ToolCallId);
        Assert.Equal("owner-tool-req-1", ownerRecord.Context.RequestId);

        sink.ThrowToolCall = true;
        var beforeFail = handlerCalls;
        var failed = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_summary", tokens["sess-leader"], new { arguments = new { }, commandId = "dsh:audit-fail-after" });
        Assert.Equal(502, failed.Status);
        Assert.Equal("audit_record_failed_after_execute", failed.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.False(failed.Body!.Value.GetProperty("error").GetProperty("retryable").GetBoolean());
        Assert.True(failed.Body!.Value.GetProperty("error").GetProperty("executed").GetBoolean());
        Assert.Contains("已执行", failed.Body!.Value.GetProperty("error").GetProperty("message").GetString());
        Assert.Contains("勿直接重试", failed.Body!.Value.GetProperty("error").GetProperty("message").GetString());
        Assert.Equal(beforeFail + 1, handlerCalls);

        var denied = await SendAsync(host.Client, "POST", "/v1/teams/team-a/tools/dmt_archive", tokens["sess-member"], new { arguments = new { id = "m1" }, commandId = "dsh:audit-fail-before" });
        Assert.Equal(503, denied.Status);
        Assert.Equal("audit_sink_failed", denied.Body!.Value.GetProperty("error").GetProperty("code").GetString());
        Assert.True(denied.Body!.Value.GetProperty("error").GetProperty("retryable").GetBoolean());
        Assert.False(denied.Body!.Value.GetProperty("error").TryGetProperty("executed", out _));
    }
}
