using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace DshMossTeam.Hooks;

public static class HooksServiceCollectionExtensions
{
    public static IServiceCollection AddDshMossTeamHooks(this IServiceCollection services, HooksOptions options)
    {
        if (options is null) throw new ArgumentNullException(nameof(options));
        services.AddSingleton(options);
        services.AddSingleton<SessionBindingRegistry>();
        services.AddSingleton<SessionTokenRegistry>();
        services.AddSingleton<HookAuditCorrelationRegistry>();
        services.TryAddSingleton<IHookAuditSink, NoopHookAuditSink>();
        services.AddSingleton(new TokenRateLimiter(options.RateLimitPerSecond, options.RateLimitBurst));
        services.AddSingleton(new TokenConcurrencyLimiter(options.MaxConcurrentPerToken));
        services.AddSingleton<OrleansAuthorityGate>();
        services.AddSingleton<AuthorizedToolDispatcher>();
        services.AddSingleton<HookService>();
        return services;
    }
}

public static class HooksEndpointExtensions
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
    private static readonly HashSet<string> ToolRequestKeys = ["toolVersion", "arguments", "commandId", "requestId", "correlationId", "causationId", "clientInfo"];

    public static IEndpointRouteBuilder MapDshMossTeamHooks(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/v1/info", HandleInfo);
        endpoints.MapPost("/v1/bootstrap", HandleBootstrap);
        endpoints.MapPost("/v1/hooks/batch", HandleBatch);
        endpoints.MapPost("/v1/events", HandleBatch);
        endpoints.MapPost("/v1/hooks/{**hookPath}", HandleHook);
        endpoints.MapPost("/v1/teams/{teamId}/tools/{toolName}", HandleTeamTool);
        endpoints.MapPost("/v1/tools/{toolName}", HandleTool);
        endpoints.MapGet("/v1/session/{sessionId}/authority", HandleAuthorityStatus);
        return endpoints;
    }

    private sealed record AuthContext(string Kind, string Token, string? SessionId);

    private static async Task HandleInfo(HttpContext ctx)
    {
        await Execute(ctx, async () =>
        {
            if (!await RequireLoopback(ctx)) return;
            var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
            var auth = Authenticate(ctx, options, allowSession: false, allowAdmin: true, allowPanel: true);
            if (auth is null) { await WriteError(ctx, 401, null, "unauthorized", "缺少或无效的认证令牌", false); return; }
            await WriteJson(ctx, 200, InfoBody(options));
        });
    }

    private static object InfoBody(HooksOptions options) => new
    {
        protocolVersion = HookProtocol.Version,
        contract = HookProtocol.ContractVersion,
        serverInfo = new { name = options.ServerName, version = options.ServerVersion, build = options.ServerInstanceId },
        supportedVersions = new[] { HookProtocol.Version },
        capabilities = new
        {
            protocol = new { min = "1.0", max = "1.0", selected = "1.0" },
            hooks = HookRegistry.All.Select(h => new { name = h.Name, kind = h.Kind, versions = new[] { "1.0" }, sync = h.Sync }),
            features = new[] { "direct-error", "fail-closed", "loopback-bearer", "idempotency", "seq-dedupe", "tool-dispatch-gate" },
            extensions = new[] { "x-moss-warn" },
        },
        hooks = HookRegistry.All.Select(h => new { h.Name, h.Kind, h.Sync, h.AllowedOutcomes, h.MaxDeadlineMs, h.Criticality, h.Droppable }),
        endpoints = new
        {
            info = "GET /v1/info", bootstrap = "POST /v1/bootstrap", preExecute = "POST /v1/hooks/tools/pre-execute",
            postExecute = "POST /v1/hooks/tools/post-execute", catchAll = "POST /v1/hooks/{hookName}", batch = "POST /v1/hooks/batch",
            events = "POST /v1/events", tools = "POST /v1/teams/{teamId}/tools/{toolName}", authority = "GET /v1/session/{sessionId}/authority",
            healthLive = "GET /health/live", healthReady = "GET /health/ready",
        },
        limits = new
        {
            maxEnvelopeBytes = options.MaxRequestBytes,
            maxRequestBytes = options.MaxBatchBytes,
            maxBatchItems = options.MaxBatchItems,
            maxBatchBytes = options.MaxBatchBytes,
            maxResponseBytes = options.MaxResponseBytes,
            maxToolRequestBytes = options.MaxToolRequestBytes,
            rateLimitPerSecond = options.RateLimitPerSecond,
            maxConcurrentPerToken = options.MaxConcurrentPerToken,
            deadlineMs = 3000,
        },
    };

    private static async Task HandleBootstrap(HttpContext ctx)
    {
        await Execute(ctx, async () =>
        {
            var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
            if (!await RequireLoopback(ctx)) return;
            var auth = Authenticate(ctx, options, allowSession: false, allowAdmin: false, allowPanel: false);
            if (auth is null || auth.Kind != "adapter") { await WriteError(ctx, 401, null, "unauthorized", "需要 adapterToken", false); return; }
            var body = await ReadBody(ctx, options.MaxRequestBytes);
            if (body is null) return;
            BootstrapRequest? request;
            try { request = JsonSerializer.Deserialize<BootstrapRequest>(body, JsonOptions); }
            catch (JsonException) { await WriteError(ctx, 400, null, "invalid_request", "请求体不是合法 JSON", false); return; }
            if (request is null) { await WriteError(ctx, 400, null, "invalid_request", "请求体为空", false); return; }
            var registry = ctx.RequestServices.GetRequiredService<SessionBindingRegistry>();
            var tokens = ctx.RequestServices.GetRequiredService<SessionTokenRegistry>();
            var result = registry.Register(request.AdapterInstanceId, request.Bindings ?? []);
            if (!result.Ok)
            {
                var status = result.Code == "team_mismatch" ? 409 : 400;
                await WriteError(ctx, status, null, result.Code ?? "invalid_request", result.Message ?? "绑定失败", false);
                return;
            }
            var sessionTokens = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var session in result.Registered) sessionTokens[session.SessionId] = tokens.Issue(session.SessionId);
            await WriteJson(ctx, 200, new
            {
                protocolVersion = HookProtocol.Version,
                serverInfo = new { name = options.ServerName, version = options.ServerVersion, build = options.ServerInstanceId },
                adapterInstanceId = request.AdapterInstanceId,
                bindings = result.Registered.Select(s => new { sessionId = s.SessionId, teamId = s.Binding.TeamId, role = s.Binding.Role, memberId = s.Binding.MemberId }),
                sessionTokens,
                capabilities = new { hooks = HookRegistry.All.Select(h => new { name = h.Name, kind = h.Kind, sync = h.Sync, versions = new[] { "1.0" } }) },
                limits = new { maxRequestBytes = options.MaxRequestBytes, maxBatchBytes = options.MaxBatchBytes, maxBatchItems = options.MaxBatchItems },
            });
        });
    }

    private static async Task HandleHook(HttpContext ctx)
    {
        await Execute(ctx, async () =>
        {
            var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
            if (!await RequireLoopback(ctx)) return;
            var auth = await RequireAdapter(ctx, options);
            if (auth is null) return;
            if (!await TryRateAndConcurrency(ctx, options, auth)) return;
            try
            {
                var raw = await ReadBody(ctx, options.MaxRequestBytes);
                if (raw is null) return;
                var text = Encoding.UTF8.GetString(raw);
                using var doc = ParseJson(text, out var parseError);
                if (doc is null) { await WriteError(ctx, 400, null, "invalid_json", "请求体不是合法 JSON", false); return; }
                var service = ctx.RequestServices.GetRequiredService<HookService>();
                var result = await service.ProcessHookAsync(doc.RootElement, text, ctx.RequestAborted);
                await WriteHookResult(ctx, result);
            }
            finally { ctx.RequestServices.GetRequiredService<TokenConcurrencyLimiter>().Exit(ConcurrencyKey(auth)); }
        });
    }

    private static async Task HandleBatch(HttpContext ctx)
    {
        await Execute(ctx, async () =>
        {
            var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
            if (!await RequireLoopback(ctx)) return;
            var auth = await RequireAdapter(ctx, options);
            if (auth is null) return;
            if (!await TryRateAndConcurrency(ctx, options, auth)) return;
            try
            {
                var raw = await ReadBody(ctx, options.MaxBatchBytes);
                if (raw is null) return;
                var text = Encoding.UTF8.GetString(raw);
                using var doc = ParseJson(text, out _);
                if (doc is null) { await WriteError(ctx, 400, null, "invalid_json", "请求体不是合法 JSON", false); return; }
                var service = ctx.RequestServices.GetRequiredService<HookService>();
                var result = await service.ProcessBatchAsync(doc.RootElement, ctx.RequestAborted);
                if (result.BatchBody is not null) await WriteJson(ctx, result.HttpStatus, result.BatchBody);
                else await WriteHookResult(ctx, result);
            }
            finally { ctx.RequestServices.GetRequiredService<TokenConcurrencyLimiter>().Exit(ConcurrencyKey(auth)); }
        });
    }

    private static Task HandleTeamTool(HttpContext ctx) => HandleToolCore(ctx, ctx.Request.RouteValues["teamId"]?.ToString());
    private static Task HandleTool(HttpContext ctx) => HandleToolCore(ctx, null);

    private static async Task HandleToolCore(HttpContext ctx, string? routeTeamId)
    {
        await Execute(ctx, async () =>
        {
            var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
            if (!await RequireLoopback(ctx)) return;
            var auth = Authenticate(ctx, options, allowSession: true, allowAdmin: false, allowPanel: false);
            if (auth is null) { await WriteError(ctx, 401, null, "unauthorized", "缺少或无效的认证令牌", false); return; }
            string? sessionId = auth.SessionId;
            if (auth.Kind == "adapter")
            {
                var header = ctx.Request.Headers["X-Moss-Session-Id"].ToString();
                if (string.IsNullOrWhiteSpace(header)) { await WriteError(ctx, 401, null, "session_required", "adapter 调用工具必须携带 X-Moss-Session-Id", false); return; }
                sessionId = header.Trim();
            }
            if (string.IsNullOrWhiteSpace(sessionId)) { await WriteError(ctx, 401, null, "session_required", "缺少会话身份", false); return; }
            if (!await TryRateAndConcurrency(ctx, options, auth)) return;
            try
            {
                var toolName = ctx.Request.RouteValues["toolName"]?.ToString() ?? "";
                var raw = await ReadBody(ctx, options.MaxToolRequestBytes);
                if (raw is null) return;
                using var doc = ParseJson(Encoding.UTF8.GetString(raw), out _);
                if (doc is null) { await WriteError(ctx, 400, null, "invalid_json", "请求体不是合法 JSON", false); return; }
                if (doc.RootElement.ValueKind != JsonValueKind.Object) { await WriteError(ctx, 400, null, "invalid_request", "请求体必须是对象", false); return; }
                foreach (var p in doc.RootElement.EnumerateObject())
                    if (!ToolRequestKeys.Contains(p.Name)) { await WriteError(ctx, 400, null, "invalid_request", $"未知字段: {p.Name}", false); return; }
                JsonElement arguments = default;
                if (doc.RootElement.TryGetProperty("arguments", out var args))
                {
                    if (args.ValueKind != JsonValueKind.Object) { await WriteError(ctx, 400, null, "invalid_request", "arguments 必须是对象", false); return; }
                    arguments = args.Clone();
                }
                else
                {
                    using var empty = JsonDocument.Parse("{}");
                    arguments = empty.RootElement.Clone();
                }
                string? commandId = null;
                if (doc.RootElement.TryGetProperty("commandId", out var cid) && cid.ValueKind == JsonValueKind.String) commandId = cid.GetString();
                var requestId = OptionalString(doc.RootElement, "requestId");
                var correlationId = OptionalString(doc.RootElement, "correlationId");
                var causationId = OptionalString(doc.RootElement, "causationId");
                var correlation = new HookAuditCorrelation { RequestId = requestId, EventId = requestId, CorrelationId = correlationId, CausationId = causationId };
                var dispatcher = ctx.RequestServices.GetRequiredService<AuthorizedToolDispatcher>();
                var result = await dispatcher.DispatchAsync(sessionId, routeTeamId, toolName, arguments, commandId, ctx.RequestAborted, correlation);
                if (result.Status == "ok")
                {
                    await WriteJson(ctx, 200, new Dictionary<string, object?> { ["ok"] = true, ["result"] = result.Result, ["commandId"] = result.CommandId });
                    return;
                }
                await WriteError(ctx, result.HttpStatus, null, result.ErrorCode, result.Message, result.Retryable, details: result.Details, executed: result.Executed);
            }
            finally { ctx.RequestServices.GetRequiredService<TokenConcurrencyLimiter>().Exit(ConcurrencyKey(auth)); }
        });
    }

    private static async Task HandleAuthorityStatus(HttpContext ctx)
    {
        await Execute(ctx, async () =>
        {
            var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
            if (!await RequireLoopback(ctx)) return;
            var auth = Authenticate(ctx, options, allowSession: true, allowAdmin: true, allowPanel: true);
            if (auth is null) { await WriteError(ctx, 401, null, "unauthorized", "缺少或无效的认证令牌", false); return; }
            var sessionId = ctx.Request.RouteValues["sessionId"]?.ToString() ?? "";
            if (auth.Kind == "session" && !string.Equals(auth.SessionId, sessionId, StringComparison.Ordinal))
            {
                await WriteError(ctx, 403, null, "session_mismatch", "会话令牌只能查询自身会话的授权状态", false);
                return;
            }
            var registry = ctx.RequestServices.GetRequiredService<SessionBindingRegistry>();
            if (!registry.TryGet(sessionId, out var registered))
            {
                await WriteError(ctx, 404, null, "unknown_session", "会话尚未注册团队绑定", false);
                return;
            }
            var gate = ctx.RequestServices.GetRequiredService<OrleansAuthorityGate>();
            var cache = ctx.RequestServices.GetRequiredService<AuthoritySnapshotCache>();
            var lookup = cache.TryGet(registered.Binding.TeamId);
            var result = gate.AuthorizeTool(sessionId, registered, "");
            AuthoritySnapshot? snapshot = lookup.Snapshot;
            var initialized = lookup.Initialized;
            if (initialized && snapshot is null) cache.TryGetWarmSnapshot(registered.Binding.TeamId, out snapshot);
            var code = result.Allowed ? "authorizable" : result.ErrorCode == "authority_unavailable" && lookup.Code is "authority_unbound" or "authority_uninitialized"
                ? lookup.Code
                : result.ErrorCode.Length > 0 ? result.ErrorCode : "authority_stale";
            var flags = result.Flags.Count > 0 ? result.Flags : lookup.Code is "authority_unbound" or "authority_uninitialized" or "authority_unavailable" ? [lookup.Code] : [];
            await WriteJson(ctx, 200, new
            {
                sessionId,
                teamId = registered.Binding.TeamId,
                role = registered.Binding.Role,
                memberId = registered.Binding.MemberId,
                initialized,
                authorizable = result.Allowed,
                code,
                flags,
                authoritySeq = snapshot?.AuthoritySeq,
                leaderEpoch = snapshot?.LeaderEpoch,
                leaderSessionId = snapshot?.LeaderSessionId,
                leaderMode = snapshot?.LeaderMode,
                leaderModeValid = snapshot?.LeaderModeValid,
                leaderModeRevision = snapshot?.LeaderModeRevision,
                policyRevision = snapshot?.PolicyRevision.ToString(System.Globalization.CultureInfo.InvariantCulture),
                toolPolicyRevision = snapshot?.ToolPolicyRevision,
                commanderWhitelist = snapshot is null ? null : DshMossTeam.Platform.LeaderPolicy.CommanderPatterns(snapshot),
                heroToolBlacklist = snapshot?.HeroToolBlacklist,
                visibleFixedTools = snapshot is null ? null : ToolPolicyCatalog.FixedToolNames
                    .Where(name => ToolPolicyCatalog.IsAllowed(registered.Binding.Role, name) && (registered.Binding.Role != "leader" || DshMossTeam.Platform.LeaderPolicy.EvaluateLeaderTool(snapshot, registered.Binding.Role, name).Allowed))
                    .OrderBy(name => name, StringComparer.Ordinal).ToList(),
                checkedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            });
        });
    }

    private static async Task<AuthContext?> RequireAdapter(HttpContext ctx, HooksOptions options)
    {
        var auth = Authenticate(ctx, options, allowSession: false, allowAdmin: false, allowPanel: false);
        if (auth is not null) return auth;
        await WriteError(ctx, 401, null, "unauthorized", "需要有效的 adapterToken", false);
        return null;
    }

    private static AuthContext? Authenticate(HttpContext ctx, HooksOptions options, bool allowSession, bool allowAdmin, bool allowPanel)
    {
        var header = ctx.Request.Headers.Authorization.ToString();
        if (!header.StartsWith("Bearer ", StringComparison.Ordinal)) return null;
        var token = header.Substring("Bearer ".Length).Trim();
        if (token.Length == 0) return null;
        if (TokenUtil.FixedEquals(options.AdapterToken, token)) return new AuthContext("adapter", token, null);
        if (allowAdmin && TokenUtil.FixedEquals(options.AdminToken, token)) return new AuthContext("admin", token, null);
        if (allowPanel && TokenUtil.FixedEquals(options.PanelToken, token)) return new AuthContext("panel", token, null);
        if (allowSession)
        {
            var tokens = ctx.RequestServices.GetRequiredService<SessionTokenRegistry>();
            if (tokens.TryResolve(token, out var sessionId)) return new AuthContext("session", token, sessionId);
        }
        return null;
    }

    private static async Task<bool> RequireLoopback(HttpContext ctx)
    {
        var ip = ctx.Connection.RemoteIpAddress;
        if (ip is not null && IPAddress.IsLoopback(ip)) return true;
        await WriteError(ctx, 403, null, "loopback_required", "仅允许回环地址访问", false);
        return false;
    }

    private static async Task<bool> TryRateAndConcurrency(HttpContext ctx, HooksOptions options, AuthContext auth)
    {
        var limiter = ctx.RequestServices.GetRequiredService<TokenRateLimiter>();
        if (!limiter.TryAcquire(auth.Token, out var retryAfterMs))
        {
            ctx.Response.Headers.RetryAfter = Math.Max(1, (retryAfterMs + 999) / 1000).ToString();
            await WriteError(ctx, 429, null, "rate_limited", "请求过于频繁，请稍后重试", true, retryAfterMs: retryAfterMs);
            return false;
        }
        var concurrency = ctx.RequestServices.GetRequiredService<TokenConcurrencyLimiter>();
        if (!concurrency.TryEnter(ConcurrencyKey(auth)))
        {
            ctx.Response.Headers.RetryAfter = "1";
            await WriteError(ctx, 429, null, "overloaded", "授权服务繁忙，请稍后重试", true, retryAfterMs: 1000);
            return false;
        }
        return true;
    }

    private static string ConcurrencyKey(AuthContext auth) => auth.Kind + ":" + auth.Token;

    private static async Task<byte[]?> ReadBody(HttpContext ctx, int maxBytes)
    {
        if (ctx.Request.ContentLength is long length && length > maxBytes)
        {
            await WriteError(ctx, 413, null, "payload_too_large", "请求体超过大小限制", false);
            return null;
        }
        using var ms = new MemoryStream();
        var buffer = new byte[16384];
        while (true)
        {
            var read = await ctx.Request.Body.ReadAsync(buffer, ctx.RequestAborted);
            if (read == 0) break;
            if (ms.Length + read > maxBytes)
            {
                await WriteError(ctx, 413, null, "payload_too_large", "请求体超过大小限制", false);
                return null;
            }
            ms.Write(buffer, 0, read);
        }
        return ms.ToArray();
    }

    private static JsonDocument? ParseJson(string text, out string? error)
    {
        error = null;
        try { return JsonDocument.Parse(text); }
        catch (JsonException) { error = "invalid_json"; return null; }
    }

    private static async Task WriteHookResult(HttpContext ctx, HookProcessingResult result)
    {
        if (result.Response is not null) await WriteJson(ctx, result.HttpStatus, result.Response);
        else if (result.BatchBody is not null) await WriteJson(ctx, result.HttpStatus, result.BatchBody);
        else if (result.Error is not null) await WriteJson(ctx, result.HttpStatus, result.Error);
        else await WriteError(ctx, 500, null, "internal_error", "内部错误", false);
    }

    private static string? OptionalString(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.String) return null;
        var value = el.GetString();
        return string.IsNullOrWhiteSpace(value) ? null : value;
    }

    private static async Task WriteJson(HttpContext ctx, int status, object body)
    {
        ctx.Response.StatusCode = status;
        ctx.Response.Headers.CacheControl = "no-store";
        ctx.Response.ContentType = "application/json; charset=utf-8";
        await ctx.Response.WriteAsync(JsonSerializer.Serialize(body, JsonOptions), ctx.RequestAborted);
    }

    private static async Task WriteError(HttpContext ctx, int status, string? requestId, string code, string message, bool retryable, Dictionary<string, object?>? details = null, long? retryAfterMs = null, bool? executed = null)
    {
        if (ctx.Response.HasStarted) return;
        var envelope = new HttpErrorEnvelope
        {
            RequestId = requestId,
            Error = new HttpErrorBody { Code = code, Message = message, Retryable = retryable, Details = details, RetryAfterMs = retryAfterMs, Executed = executed },
        };
        await WriteJson(ctx, status, envelope);
    }

    private static async Task Execute(HttpContext ctx, Func<Task> handler)
    {
        try { await handler(); }
        catch (OperationCanceledException) { if (!ctx.Response.HasStarted) await WriteError(ctx, 499, null, "cancelled", "请求已取消", true); }
        catch (Exception) { if (!ctx.Response.HasStarted) await WriteError(ctx, 500, null, "internal_error", "内部错误", false); }
    }
}
