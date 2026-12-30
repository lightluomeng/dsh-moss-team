using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.Extensions.Logging;

namespace DshMossTeam.Hooks;

public sealed class SessionBindingRegistry
{
    private readonly object _gate = new();
    private readonly Dictionary<string, RegisteredSession> _sessions = new(StringComparer.Ordinal);

    public (bool Ok, string? Code, string? Message, IReadOnlyList<RegisteredSession> Registered) Register(string adapterInstanceId, IEnumerable<BootstrapSessionBinding> bindings)
    {
        if (string.IsNullOrWhiteSpace(adapterInstanceId)) return (false, "invalid_request", "adapterInstanceId required", []);
        var incoming = bindings.ToList();
        if (incoming.Count == 0) return (false, "invalid_request", "at least one session binding is required", []);
        lock (_gate)
        {
            foreach (var item in incoming)
            {
                if (string.IsNullOrWhiteSpace(item.SessionId) || string.IsNullOrWhiteSpace(item.TeamId) || item.Role is not ("leader" or "member" or "reviewer"))
                    return (false, "invalid_request", "binding requires sessionId/teamId/role(leader|member|reviewer)", []);
                if (item.TeamId.Length > 128 || item.TeamId.Any(c => !(char.IsAsciiLetterOrDigit(c) || c is '-' or '_')))
                    return (false, "invalid_request", "invalid teamId", []);
                if (_sessions.TryGetValue(item.SessionId, out var existing) && !SameBinding(existing.Binding, new SessionBinding(item.TeamId, item.Role, item.MemberId)))
                    return (false, "team_mismatch", "session already registered with a different team binding", []);
                if (item.Role == "leader" && string.IsNullOrWhiteSpace(item.MemberId) == false)
                {
                    if (item.MemberId.Length > 128) return (false, "invalid_request", "memberId too long", []);
                }
            }
            var registered = new List<RegisteredSession>();
            foreach (var item in incoming)
            {
                var session = new RegisteredSession
                {
                    SessionId = item.SessionId,
                    AdapterInstanceId = adapterInstanceId,
                    Binding = new SessionBinding(item.TeamId, item.Role, string.IsNullOrWhiteSpace(item.MemberId) ? null : item.MemberId),
                    LeaderEpochAtRegistration = item.LeaderEpoch,
                };
                _sessions[session.SessionId] = session;
                registered.Add(session);
            }
            return (true, null, null, registered);
        }
    }

    public bool TryGet(string sessionId, out RegisteredSession session)
    {
        lock (_gate) return _sessions.TryGetValue(sessionId ?? "", out session!);
    }

    public IReadOnlyList<RegisteredSession> All()
    {
        lock (_gate) return _sessions.Values.ToList();
    }

    public bool Matches(RegisteredSession registered, SessionBinding? claimed)
    {
        if (claimed is null) return true;
        if (!string.Equals(registered.Binding.TeamId, claimed.TeamId, StringComparison.OrdinalIgnoreCase)) return false;
        if (!string.Equals(registered.Binding.Role, claimed.Role, StringComparison.Ordinal)) return false;
        if (claimed.MemberId is not null && !string.Equals(registered.Binding.MemberId, claimed.MemberId, StringComparison.Ordinal)) return false;
        return true;
    }

    public static bool SameBinding(SessionBinding a, SessionBinding b) =>
        string.Equals(a.TeamId, b.TeamId, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(a.Role, b.Role, StringComparison.Ordinal) &&
        string.Equals(a.MemberId ?? "", b.MemberId ?? "", StringComparison.Ordinal);
}

public sealed class SessionTokenRegistry
{
    private readonly object _gate = new();
    private readonly Dictionary<string, string> _byToken = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _bySession = new(StringComparer.Ordinal);

    public string Issue(string sessionId)
    {
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        lock (_gate)
        {
            if (_bySession.TryGetValue(sessionId, out var old)) _byToken.Remove(old);
            _byToken[token] = sessionId;
            _bySession[sessionId] = token;
        }
        return token;
    }

    public bool TryResolve(string? token, out string sessionId)
    {
        lock (_gate) return _byToken.TryGetValue(token ?? "", out sessionId!);
    }

    public void RotateAll()
    {
        lock (_gate)
        {
            _byToken.Clear();
            _bySession.Clear();
        }
    }
}

public static class ToolPolicyCatalog
{
    private static readonly string[] MemberTools =
    [
        "dmt_summary", "dmt_list", "dmt_detail", "dmt_start", "dmt_progress", "dmt_complete", "dmt_submit",
        "dmt_block", "dmt_unblock", "dmt_comment", "dmt_report_bug", "dmt_tree", "dmt_events", "dmt_content_read",
    ];
    private static readonly string[] ReviewerTools = [.. MemberTools, "dmt_accept", "dmt_reopen"];
    private static readonly string[] LeaderTools =
    [
        "dmt_summary", "dmt_list", "dmt_detail", "dmt_create", "dmt_change", "dmt_comment", "dmt_block", "dmt_unblock",
        "dmt_start", "dmt_progress", "dmt_submit", "dmt_complete", "dmt_accept", "dmt_reopen", "dmt_stage_to", "dmt_arrange",
        "dmt_move", "dmt_remove", "dmt_archive", "dmt_archivable", "dmt_purge", "dmt_board_init", "dmt_board_maintain",
        "dmt_export", "dmt_discussion_read", "dmt_discussion_write", "dmt_agent_archive", "dmt_session_reset",
        "dmt_report_issue", "dmt_report_bug", "dmt_tree", "dmt_events", "dmt_content_read",
    ];
    public static readonly IReadOnlySet<string> FixedToolNames = LeaderTools.ToHashSet(StringComparer.Ordinal);
    private static readonly Dictionary<string, string[]> AllowedRoles = Build();
    private static readonly Dictionary<string, string> NativeToolCategories = new(StringComparer.Ordinal)
    {
        ["read"] = "file", ["write"] = "file", ["edit"] = "file", ["apply_patch"] = "file", ["read_image"] = "file",
        ["glob"] = "file", ["grep"] = "file", ["str_replace_editor"] = "file", ["lsp"] = "file",
        ["pwsh"] = "shell", ["bash"] = "shell", ["gitbash"] = "shell",
        ["team_member"] = "subagent", ["subagent"] = "subagent", ["send_message"] = "subagent", ["session_send_message"] = "subagent",
        ["list_agents"] = "subagent", ["wait_agent"] = "subagent", ["interrupt_agent"] = "subagent",
        ["list_subagent_models"] = "subagent", ["subagent_oar"] = "subagent",
        ["team_task_create"] = "subagent", ["team_task_get"] = "subagent", ["team_task_list"] = "subagent", ["team_task_update"] = "subagent",
        ["web_search"] = "web", ["web_fetch"] = "web",
        ["run_code"] = "ptc", ["runCode"] = "ptc", ["execute_code"] = "ptc", ["ptc_run_code"] = "ptc", ["cua_run_code"] = "ptc",
        ["cordis_inspect"] = "host-builtin", ["todo_write"] = "host-builtin", ["skill"] = "host-builtin",
        ["present"] = "host-builtin", ["ask_user_question"] = "host-builtin",
        ["list_mcp_resources"] = "host-builtin", ["list_mcp_resource_templates"] = "host-builtin", ["read_mcp_resource"] = "host-builtin",
    };

    private static Dictionary<string, string[]> Build()
    {
        var map = new Dictionary<string, string[]>(StringComparer.Ordinal);
        foreach (var name in LeaderTools) map[name] = ["leader"];
        foreach (var name in MemberTools) map[name] = map.TryGetValue(name, out var roles) ? [.. roles, "member"] : ["member"];
        foreach (var name in ReviewerTools) map[name] = map.TryGetValue(name, out var roles) ? [.. roles, "reviewer"] : ["reviewer"];
        return map;
    }

    public static bool IsFixedTool(string toolName) => FixedToolNames.Contains(toolName);
    public static string CategoryOf(string? toolName)
    {
        if (string.IsNullOrEmpty(toolName)) return "unknown";
        if (IsFixedTool(toolName)) return "fixed";
        return NativeToolCategories.TryGetValue(toolName, out var category) ? category : "unknown";
    }
    public static bool IsAllowed(string role, string toolName)
    {
        if (!AllowedRoles.TryGetValue(toolName, out var roles)) return true;
        return roles.Contains(role, StringComparer.Ordinal);
    }
}

public sealed class AuthorityGateResult
{
    public bool Allowed { get; init; }
    public bool Denied { get; init; }
    public string ErrorCode { get; init; } = "";
    public string ReasonCode { get; init; } = "";
    public string MessageCode { get; init; } = "";
    public bool Retryable { get; init; }
    public List<string> Flags { get; init; } = [];
    public AuthoritySnapshot? Snapshot { get; init; }
}

public sealed class OrleansAuthorityGate
{
    private readonly AuthoritySnapshotCache _cache;
    private readonly ReadinessState? _readiness;

    public OrleansAuthorityGate(AuthoritySnapshotCache cache, ReadinessState? readiness = null)
    {
        _cache = cache;
        _readiness = readiness;
    }

    public AuthorityGateResult AuthorizeTool(string sessionId, RegisteredSession registered, string toolName)
    {
        if (_readiness is not null)
        {
            var ready = _readiness.Snapshot("hooks");
            if (!ready.IsReady)
                return new AuthorityGateResult { ErrorCode = "health_not_ready", Retryable = true, Flags = ["readiness", ready.Code] };
        }
        var binding = registered.Binding;
        var lookup = _cache.TryGet(binding.TeamId);
        if (!lookup.Available || !lookup.Authorizable || lookup.Snapshot is null)
        {
            var flags = new List<string>();
            if (!string.IsNullOrWhiteSpace(lookup.Code)) flags.Add(lookup.Code);
            return new AuthorityGateResult { ErrorCode = "authority_unavailable", Retryable = true, Flags = flags };
        }
        var snapshot = lookup.Snapshot;
        if (!IsAuthorizable(snapshot, binding.TeamId))
            return new AuthorityGateResult { ErrorCode = "authority_unavailable", Retryable = true, Flags = ["snapshot_incomplete"] };
        var leaderMatches = string.Equals(snapshot.LeaderSessionId, sessionId, StringComparison.Ordinal);
        if (binding.Role == "leader")
        {
            if (!leaderMatches)
                return new AuthorityGateResult { ErrorCode = "authority_stale", Retryable = true, Flags = ["leader_mismatch"] };
            if (registered.LeaderEpochAtRegistration is long boundEpoch && snapshot.LeaderEpoch != boundEpoch)
                return new AuthorityGateResult { ErrorCode = "authority_stale", Retryable = true, Flags = ["leader_epoch_changed"] };
        }
        else if (leaderMatches)
        {
            return new AuthorityGateResult { ErrorCode = "authority_stale", Retryable = true, Flags = ["binding_role_conflict"] };
        }
        if (!ToolPolicyCatalog.IsAllowed(binding.Role, toolName))
        {
            return new AuthorityGateResult
            {
                Denied = true, ReasonCode = "forbidden", MessageCode = "ROLE_FORBIDDEN", Snapshot = snapshot,
            };
        }
        if (binding.Role == "leader" && leaderMatches)
        {
            var leaderPolicy = LeaderPolicy.EvaluateLeaderTool(snapshot, binding.Role, toolName);
            if (!leaderPolicy.Allowed)
            {
                return new AuthorityGateResult
                {
                    Denied = true, ReasonCode = leaderPolicy.DenyCode!, MessageCode = leaderPolicy.MessageCode!, Snapshot = snapshot,
                };
            }
        }
        return new AuthorityGateResult { Allowed = true, ReasonCode = "allowed", Snapshot = snapshot };
    }

    public static bool IsAuthorizable(AuthoritySnapshot snapshot, string expectedTeamId)
    {
        if (string.IsNullOrWhiteSpace(expectedTeamId)) return false;
        if (!string.Equals(snapshot.TeamId, expectedTeamId, StringComparison.OrdinalIgnoreCase)) return false;
        if (!snapshot.Initialized) return false;
        if (string.IsNullOrWhiteSpace(snapshot.Incarnation) || string.Equals(snapshot.Incarnation, "uninitialized", StringComparison.OrdinalIgnoreCase)) return false;
        if (string.IsNullOrWhiteSpace(snapshot.LeaderSessionId)) return false;
        if (snapshot.LeaderEpoch <= 0 || snapshot.AuthoritySeq <= 0) return false;
        if (!string.Equals(snapshot.Status, "active", StringComparison.Ordinal)) return false;
        return true;
    }
}

public sealed class ToolDispatchContext
{
    public required string SessionId { get; init; }
    public required string TeamId { get; init; }
    public required string Role { get; init; }
    public string? MemberId { get; init; }
    public required AuthoritySnapshot Snapshot { get; init; }
    public string ToolName { get; init; } = "";
}

public sealed class ToolDispatchResult
{
    public string Status { get; init; } = "error";
    public JsonElement? Result { get; init; }
    public string ErrorCode { get; init; } = "";
    public string Message { get; init; } = "";
    public bool Retryable { get; init; }
    public int HttpStatus { get; init; } = 200;
    public string? CommandId { get; init; }
    public Dictionary<string, object?>? Details { get; init; }
    public bool? Executed { get; init; }
}

public sealed class AuthorizedToolDispatcher
{
    private readonly OrleansAuthorityGate _gate;
    private readonly SessionBindingRegistry _bindings;
    private readonly IHookAuditSink _auditSink;
    private readonly HookAuditCorrelationRegistry _correlations;
    private readonly HooksOptions _options;
    private readonly ILogger<AuthorizedToolDispatcher>? _logger;
    private readonly ConcurrentDictionary<string, Func<JsonElement, ToolDispatchContext, CancellationToken, Task<JsonElement>>> _handlers = new(StringComparer.Ordinal);

    public AuthorizedToolDispatcher(OrleansAuthorityGate gate, SessionBindingRegistry bindings, IHookAuditSink? auditSink = null, HookAuditCorrelationRegistry? correlations = null, HooksOptions? options = null, ILogger<AuthorizedToolDispatcher>? logger = null)
    {
        _gate = gate;
        _bindings = bindings;
        _auditSink = auditSink ?? new NoopHookAuditSink();
        _correlations = correlations ?? new HookAuditCorrelationRegistry();
        _options = options ?? new HooksOptions();
        _logger = logger;
    }

    public void RegisterHandler(string toolName, Func<JsonElement, ToolDispatchContext, CancellationToken, Task<JsonElement>> handler)
    {
        if (!ToolPolicyCatalog.IsFixedTool(toolName)) throw new ArgumentException("unknown fixed tool", nameof(toolName));
        _handlers[toolName] = handler ?? throw new ArgumentNullException(nameof(handler));
    }

    public async Task<ToolDispatchResult> DispatchAsync(string sessionId, string? teamId, string toolName, JsonElement arguments, string? commandId, CancellationToken ct, HookAuditCorrelation? correlation = null)
    {
        if (!ToolPolicyCatalog.IsFixedTool(toolName))
            return new ToolDispatchResult { Status = "not_found", ErrorCode = "tool_not_found", Message = "工具不存在", HttpStatus = 404 };
        if (!_bindings.TryGet(sessionId, out var registered))
            return new ToolDispatchResult { Status = "error", ErrorCode = "unknown_session", Message = "会话未注册", Retryable = false, HttpStatus = 409 };
        var startedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var stopwatch = Stopwatch.StartNew();
        var toolCallId = ResolveToolCallId(correlation, commandId);
        var resolved = _correlations.Resolve(sessionId, toolCallId);
        var effectiveCorrelation = new HookAuditCorrelation
        {
            ToolCallId = toolCallId,
            RequestId = correlation?.RequestId ?? resolved?.RequestId,
            EventId = correlation?.EventId ?? resolved?.EventId,
            CommandId = commandId ?? correlation?.CommandId ?? resolved?.CommandId,
            CorrelationId = correlation?.CorrelationId ?? resolved?.CorrelationId,
            CausationId = correlation?.CausationId ?? resolved?.CausationId,
        };
        var decisionId = _correlations.DecisionIdOf(sessionId, toolCallId);
        if (!string.IsNullOrWhiteSpace(teamId) && !string.Equals(teamId, registered.Binding.TeamId, StringComparison.OrdinalIgnoreCase))
        {
            var mismatch = new ToolDispatchResult { Status = "error", ErrorCode = "team_mismatch", Message = "会话与团队绑定不一致", Retryable = false, HttpStatus = 403, CommandId = commandId };
            return await RecordToolCallAsync(mismatch, registered, toolName, effectiveCorrelation, null, startedAtMs, stopwatch, decisionId, ct).ConfigureAwait(false);
        }
        var authorization = _gate.AuthorizeTool(sessionId, registered, toolName);
        var auditContext = BuildAuditContext(registered, sessionId, toolName, decisionId, effectiveCorrelation, authorization.Snapshot, startedAtMs);
        if (authorization.ErrorCode.Length > 0)
        {
            var error = new ToolDispatchResult { Status = "error", ErrorCode = authorization.ErrorCode, Message = FailClosedMessage(authorization.ErrorCode), Retryable = authorization.Retryable, HttpStatus = ErrorHttpStatus(authorization.ErrorCode), CommandId = commandId };
            if (authorization.Retryable) return error;
            return await RecordToolCallAsync(error, registered, toolName, effectiveCorrelation, authorization.Snapshot, startedAtMs, stopwatch, decisionId, ct).ConfigureAwait(false);
        }
        if (authorization.Denied || authorization.Snapshot is null)
        {
            var denied = new ToolDispatchResult { Status = "denied", ErrorCode = authorization.MessageCode.Length > 0 ? authorization.MessageCode : "ROLE_FORBIDDEN", Message = "工具调用被策略拒绝", Retryable = false, HttpStatus = 403, CommandId = commandId, Details = new Dictionary<string, object?> { ["reasonCode"] = authorization.ReasonCode } };
            return await RecordToolCallAsync(denied, registered, toolName, effectiveCorrelation, authorization.Snapshot, startedAtMs, stopwatch, decisionId, ct).ConfigureAwait(false);
        }
        var policy = await EvaluatePolicyAsync(auditContext, ct).ConfigureAwait(false);
        if (policy.FailureCode is not null)
            return new ToolDispatchResult { Status = "error", ErrorCode = "policy_evaluation_failed", Message = "策略评估失败，操作未执行，请稍后重试", Retryable = true, HttpStatus = 503, CommandId = commandId };
        if (policy.Verdict?.Outcome.Equals("deny", StringComparison.OrdinalIgnoreCase) == true)
        {
            var verdict = policy.Verdict;
            var denied = new ToolDispatchResult
            {
                Status = "denied", ErrorCode = verdict.MessageCode ?? verdict.ReasonCode ?? "POLICY_DENIED", Message = verdict.ReasonCode ?? "工具调用被策略拒绝", Retryable = false, HttpStatus = 403, CommandId = commandId,
                Details = new Dictionary<string, object?> { ["ruleId"] = verdict.RuleId, ["ruleVersion"] = verdict.RuleVersion, ["templateId"] = verdict.TemplateId, ["reasonCode"] = verdict.ReasonCode, ["messageCode"] = verdict.MessageCode },
            };
            return await RecordToolCallAsync(denied, registered, toolName, effectiveCorrelation, authorization.Snapshot, startedAtMs, stopwatch, decisionId, ct).ConfigureAwait(false);
        }
        if (!_handlers.TryGetValue(toolName, out var handler))
        {
            var notImplemented = new ToolDispatchResult { Status = "not_implemented", ErrorCode = "not_implemented", Message = "该工具在 S1 harness 尚未实现", Retryable = false, HttpStatus = 501, CommandId = commandId };
            return await RecordToolCallAsync(notImplemented, registered, toolName, effectiveCorrelation, authorization.Snapshot, startedAtMs, stopwatch, decisionId, ct).ConfigureAwait(false);
        }
        var context = new ToolDispatchContext { SessionId = sessionId, TeamId = registered.Binding.TeamId, Role = registered.Binding.Role, MemberId = registered.Binding.MemberId, Snapshot = authorization.Snapshot, ToolName = toolName };
        try
        {
            var result = await handler(arguments, context, ct).ConfigureAwait(false);
            var ok = new ToolDispatchResult { Status = "ok", Result = result, HttpStatus = 200, CommandId = commandId, Executed = true };
            return await RecordToolCallAsync(ok, registered, toolName, effectiveCorrelation, authorization.Snapshot, startedAtMs, stopwatch, decisionId, ct, executed: true).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            var cancelled = new ToolDispatchResult { Status = "error", ErrorCode = "cancelled", Message = "请求已取消", Retryable = true, HttpStatus = 499, CommandId = commandId, Executed = true };
            return await RecordToolCallAsync(cancelled, registered, toolName, effectiveCorrelation, authorization.Snapshot, startedAtMs, stopwatch, decisionId, ct, executed: true).ConfigureAwait(false);
        }
        catch (Exception)
        {
            var failed = new ToolDispatchResult { Status = "error", ErrorCode = "tool_failed", Message = "工具执行失败", Retryable = false, HttpStatus = 500, CommandId = commandId, Executed = true };
            return await RecordToolCallAsync(failed, registered, toolName, effectiveCorrelation, authorization.Snapshot, startedAtMs, stopwatch, decisionId, ct, executed: true).ConfigureAwait(false);
        }
    }

    private static string ResolveToolCallId(HookAuditCorrelation? correlation, string? commandId)
    {
        if (!string.IsNullOrWhiteSpace(correlation?.ToolCallId)) return correlation!.ToolCallId!;
        if (!string.IsNullOrWhiteSpace(commandId) && commandId.StartsWith("dsh:", StringComparison.Ordinal)) return commandId.Substring(4);
        if (!string.IsNullOrWhiteSpace(commandId)) return commandId;
        return "call-" + Guid.NewGuid().ToString("N");
    }

    private static HookAuditContext BuildAuditContext(RegisteredSession registered, string sessionId, string toolName, string? decisionId, HookAuditCorrelation correlation, AuthoritySnapshot? snapshot, long nowMs)
    {
        var actor = registered.Binding.MemberId ?? registered.Binding.Role;
        var flags = new Dictionary<string, bool>();
        if (snapshot is not null)
        {
            flags["commanderEnabled"] = snapshot.CommanderEnabled;
            flags["cooperativeEnabled"] = snapshot.CooperativeEnabled;
        }
        return new HookAuditContext
        {
            RequestId = correlation.RequestId ?? "", HookName = "tools/http-dispatch", TeamId = registered.Binding.TeamId, SessionId = sessionId,
            Role = registered.Binding.Role, MemberId = registered.Binding.MemberId, Actor = actor, LeaderEpochAtRegistration = registered.LeaderEpochAtRegistration,
            Authority = snapshot is null ? null : HookAuditAuthority.From(snapshot), ToolName = toolName,
            ToolCategory = ToolPolicyCatalog.IsFixedTool(toolName) ? "fixed" : "unknown", ToolCallId = correlation.ToolCallId,
            CommandId = correlation.CommandId, EventId = correlation.EventId ?? decisionId, CorrelationId = correlation.CorrelationId, CausationId = correlation.CausationId,
            OccurredAtMs = nowMs, ContextFlags = flags,
        };
    }

    private async Task<(HookPolicyVerdict? Verdict, string? FailureCode)> EvaluatePolicyAsync(HookAuditContext context, CancellationToken ct)
    {
        try
        {
            var timeout = Math.Max(1, _options.PolicyEvaluationTimeoutMs);
            var verdict = await _auditSink.EvaluatePreExecuteAsync(context, ct).AsTask().WaitAsync(TimeSpan.FromMilliseconds(timeout), ct).ConfigureAwait(false);
            if (verdict is null) return (null, null);
            if (verdict.Outcome.Equals("allow", StringComparison.OrdinalIgnoreCase) || verdict.Outcome.Equals("deny", StringComparison.OrdinalIgnoreCase)) return (verdict, null);
            return (null, "policy_evaluation_failed");
        }
        catch (Exception ex) { _logger?.LogError(ex, "authorized tool policy evaluation failed team={TeamId} session={SessionId} hook={HookName} request={RequestId} tool={ToolName}", context.TeamId, context.SessionId, context.HookName, context.RequestId, context.ToolName); return (null, "policy_evaluation_failed"); }
    }

    private async Task<ToolDispatchResult> RecordToolCallAsync(ToolDispatchResult result, RegisteredSession registered, string toolName, HookAuditCorrelation correlation, AuthoritySnapshot? snapshot, long startedAtMs, Stopwatch stopwatch, string? decisionId, CancellationToken ct, bool executed = false)
    {
        stopwatch.Stop();
        var endedAtMs = startedAtMs + (long)stopwatch.ElapsedMilliseconds;
        long? resultBytes = null;
        if (result.Result is JsonElement element && result.Status == "ok") resultBytes = Encoding.UTF8.GetByteCount(element.GetRawText());
        var outcome = result.Status switch { "ok" => "allow", "denied" => "deny", _ => "error" };
        var candidate = new HookAuditToolCallCandidate
        {
            Context = BuildAuditContext(registered, registered.SessionId, toolName, decisionId, correlation, snapshot, startedAtMs), ToolName = toolName,
            ToolCategory = ToolPolicyCatalog.IsFixedTool(toolName) ? "fixed" : "unknown", ToolCallId = correlation.ToolCallId ?? "", DecisionId = decisionId,
            CommandId = correlation.CommandId, Status = result.Status, Outcome = outcome, ErrorCode = result.ErrorCode.Length > 0 ? result.ErrorCode : null,
            StartedAtMs = startedAtMs, EndedAtMs = endedAtMs, DurationMs = (long)stopwatch.ElapsedMilliseconds, Attempts = 1,
            ResultSizeBytes = resultBytes, ResultTruncated = resultBytes.HasValue ? false : null,
        };
        try
        {
            var timeout = Math.Max(1, _options.AuditWriteTimeoutMs);
            await _auditSink.RecordToolCallAsync(candidate, ct).AsTask().WaitAsync(TimeSpan.FromMilliseconds(timeout), ct).ConfigureAwait(false);
            return result;
        }
        catch (Exception ex)
        {
            _logger?.LogError(ex, "authorized tool audit write failed team={TeamId} session={SessionId} tool={ToolName} command={CommandId}", registered.Binding.TeamId, registered.SessionId, toolName, result.CommandId);
            if (executed)
            {
                return new ToolDispatchResult
                {
                    Status = "error", ErrorCode = "audit_record_failed_after_execute",
                    Message = "操作已执行完成，但审计记录写入失败；请勿直接重试，请先查询结果核对",
                    Retryable = false, HttpStatus = 502, CommandId = result.CommandId, Executed = true,
                    Details = new Dictionary<string, object?> { ["executed"] = true },
                };
            }
            return new ToolDispatchResult { Status = "error", ErrorCode = "audit_sink_failed", Message = "审计写入失败，请稍后重试", Retryable = true, HttpStatus = 503, CommandId = result.CommandId };
        }
    }

    public static int ErrorHttpStatus(string code) => code switch
    {
        "authority_timeout" => 504,
        "authority_unknown" => 502,
        "health_not_ready" => 503,
        "policy_evaluation_failed" => 503,
        "audit_sink_failed" => 503,
        "audit_record_failed_after_execute" => 502,
        "authority_stale" => 409,
        _ => 503,
    };

    public static string FailClosedMessage(string code) => code switch
    {
        "health_not_ready" => "Orleans 服务尚未就绪，操作未执行，请稍后重试",
        "authority_timeout" => "Orleans 授权超时，操作未执行，请稍后重试",
        "authority_stale" => "当前会话授权已失效，请重新绑定后再试",
        "authority_unknown" => "Orleans 返回无法确认的响应，操作未执行",
        "policy_evaluation_failed" => "策略评估失败，操作未执行，请稍后重试",
        "audit_sink_failed" => "审计写入失败，操作未执行，请稍后重试",
        "audit_record_failed_after_execute" => "操作已执行完成，但审计记录写入失败；请勿直接重试，请先查询结果核对",
        _ => "Orleans 授权服务不可用，操作未执行，请稍后重试",
    };
}

public static class TokenUtil
{
    public static bool FixedEquals(string? expected, string? actual)
    {
        if (string.IsNullOrEmpty(expected) || string.IsNullOrEmpty(actual)) return false;
        var a = Encoding.UTF8.GetBytes(expected);
        var b = Encoding.UTF8.GetBytes(actual);
        if (a.Length != b.Length)
        {
            CryptographicOperations.FixedTimeEquals(a, a);
            return false;
        }
        return CryptographicOperations.FixedTimeEquals(a, b);
    }
}
