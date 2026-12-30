using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using DshMossTeam.Platform;
using Microsoft.Extensions.Logging;

namespace DshMossTeam.Hooks;

public sealed class TokenRateLimiter
{
    private sealed class Bucket { public double Tokens; public long LastMs; }
    private readonly ConcurrentDictionary<string, Bucket> _buckets = new(StringComparer.Ordinal);
    private readonly double _rate;
    private readonly double _burst;
    private readonly Func<long> _nowMs;

    public TokenRateLimiter(double ratePerSecond, int burst, Func<long>? nowMs = null)
    {
        _rate = Math.Max(0.001, ratePerSecond);
        _burst = Math.Max(1, burst);
        _nowMs = nowMs ?? (() => Environment.TickCount64);
    }

    public bool TryAcquire(string key, out long retryAfterMs)
    {
        var now = _nowMs();
        var bucket = _buckets.GetOrAdd(key, _ => new Bucket { Tokens = _burst, LastMs = now });
        lock (bucket)
        {
            var elapsed = Math.Max(0, now - bucket.LastMs);
            bucket.Tokens = Math.Min(_burst, bucket.Tokens + elapsed * _rate / 1000.0);
            bucket.LastMs = now;
            if (bucket.Tokens >= 1.0) { bucket.Tokens -= 1.0; retryAfterMs = 0; return true; }
            retryAfterMs = (long)Math.Ceiling((1.0 - bucket.Tokens) * 1000.0 / _rate);
            if (retryAfterMs < 1) retryAfterMs = 1;
            return false;
        }
    }
}

public sealed class TokenConcurrencyLimiter
{
    private readonly ConcurrentDictionary<string, int> _counts = new(StringComparer.Ordinal);
    private readonly int _max;
    public TokenConcurrencyLimiter(int max) { _max = Math.Max(1, max); }
    public bool TryEnter(string key)
    {
        while (true)
        {
            var current = _counts.GetOrAdd(key, 0);
            if (current >= _max) return false;
            if (_counts.TryUpdate(key, current + 1, current)) return true;
        }
    }
    public void Exit(string key)
    {
        while (true)
        {
            var current = _counts.GetOrAdd(key, 0);
            if (current <= 0) return;
            if (_counts.TryUpdate(key, current - 1, current)) return;
        }
    }
}

public sealed class DecisionIdempotencyCache
{
    private sealed record Entry(string Fingerprint, HookResponse Response, long ExpiresAtMs, long Sequence);
    private readonly object _gate = new();
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);
    private readonly Queue<string> _order = new();
    private readonly int _ttlMs;
    private readonly int _capacity;
    private long _seq;
    private readonly Func<long> _nowMs;

    public DecisionIdempotencyCache(int ttlMs, int capacity, Func<long>? nowMs = null)
    {
        _ttlMs = Math.Max(1, ttlMs);
        _capacity = Math.Max(1, capacity);
        _nowMs = nowMs ?? (() => Environment.TickCount64);
    }

    public (bool Hit, bool Conflict, HookResponse? Response) Lookup(string key, string fingerprint)
    {
        lock (_gate)
        {
            Prune();
            if (!_entries.TryGetValue(key, out var entry)) return (false, false, null);
            if (!string.Equals(entry.Fingerprint, fingerprint, StringComparison.Ordinal)) return (false, true, null);
            return (true, false, entry.Response);
        }
    }

    public void Store(string key, string fingerprint, HookResponse response)
    {
        lock (_gate)
        {
            Prune();
            if (_entries.ContainsKey(key)) return;
            var entry = new Entry(fingerprint, response, _nowMs() + _ttlMs, ++_seq);
            _entries[key] = entry;
            _order.Enqueue(key);
            while (_entries.Count > _capacity && _order.Count > 0)
            {
                var oldest = _order.Dequeue();
                if (!string.Equals(oldest, key, StringComparison.Ordinal)) _entries.Remove(oldest);
            }
        }
    }

    private void Prune()
    {
        var now = _nowMs();
        while (_order.Count > 0)
        {
            var key = _order.Peek();
            if (!_entries.TryGetValue(key, out var entry) || entry.ExpiresAtMs <= now) { _order.Dequeue(); _entries.Remove(key); }
            else if (_entries.Count > _capacity) { _order.Dequeue(); _entries.Remove(key); }
            else break;
        }
    }
}

public sealed class ObservationLedger
{
    private sealed class Entry
    {
        public required string Fingerprint { get; init; }
        public required string SeqKey { get; init; }
        public bool Pending { get; set; }
    }
    private readonly object _gate = new();
    private readonly Dictionary<string, Entry> _byKey = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Entry> _bySeq = new(StringComparer.Ordinal);
    private readonly Queue<string> _order = new();
    private readonly int _capacity;

    public ObservationLedger(int capacity) { _capacity = Math.Max(1, capacity); }

    public string Reserve(string sessionId, long seq, string key, string fingerprint)
    {
        lock (_gate)
        {
            var seqKey = sessionId + "|seq|" + seq;
            if (_byKey.TryGetValue(key, out var keyEntry))
                return keyEntry.Fingerprint != fingerprint ? "conflict" : keyEntry.Pending ? "in_flight" : "duplicate";
            if (_bySeq.TryGetValue(seqKey, out var seqEntry))
                return seqEntry.Fingerprint != fingerprint ? "conflict" : seqEntry.Pending ? "in_flight" : "duplicate";
            var entry = new Entry { Fingerprint = fingerprint, SeqKey = seqKey, Pending = true };
            _byKey[key] = entry;
            _bySeq[seqKey] = entry;
            _order.Enqueue(key);
            while (_byKey.Count > _capacity && _order.Count > 0)
            {
                var oldKey = _order.Dequeue();
                if (_byKey.TryGetValue(oldKey, out var oldEntry) && !oldEntry.Pending)
                {
                    _byKey.Remove(oldKey);
                    _bySeq.Remove(oldEntry.SeqKey);
                    break;
                }
            }
            return "accepted";
        }
    }

    public void Commit(string key)
    {
        lock (_gate)
        {
            if (_byKey.TryGetValue(key, out var entry)) entry.Pending = false;
        }
    }

    public void Abort(string key)
    {
        lock (_gate)
        {
            if (_byKey.TryGetValue(key, out var entry) && entry.Pending)
            {
                _byKey.Remove(key);
                _bySeq.Remove(entry.SeqKey);
            }
        }
    }
}

public sealed class HookService
{
    private readonly HooksOptions _options;
    private readonly SessionBindingRegistry _bindings;
    private readonly OrleansAuthorityGate _gate;
    private readonly IHookAuditSink _auditSink;
    private readonly HookAuditCorrelationRegistry _correlations;
    private readonly DecisionIdempotencyCache _cache;
    private readonly ObservationLedger _observations;
    private readonly Func<long> _nowMs;
    private readonly ILogger<HookService>? _logger;

    public HookService(HooksOptions options, SessionBindingRegistry bindings, OrleansAuthorityGate gate, IHookAuditSink? auditSink = null, HookAuditCorrelationRegistry? correlations = null, ILogger<HookService>? logger = null)
    {
        _options = options;
        _bindings = bindings;
        _gate = gate;
        _auditSink = auditSink ?? new NoopHookAuditSink();
        _correlations = correlations ?? new HookAuditCorrelationRegistry();
        _cache = new DecisionIdempotencyCache(options.DecisionCacheTtlMs, options.DecisionCacheCapacity);
        _observations = new ObservationLedger(options.ObservationLedgerCapacity);
        _nowMs = () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        _logger = logger;
    }

    public IReadOnlyList<RegisteredSession> Sessions => _bindings.All();

    public HookProcessingResult ProcessHook(JsonElement root, string rawJson, CancellationToken ct) =>
        ProcessHookAsync(root, rawJson, ct).ConfigureAwait(false).GetAwaiter().GetResult();

    public async Task<HookProcessingResult> ProcessHookAsync(JsonElement root, string rawJson, CancellationToken ct)
    {
        var parse = HookRequestParser.Parse(root, rawJson);
        if (parse.Error is not null) return new HookProcessingResult { HttpStatus = parse.HttpStatus, Error = parse.Error };
        var request = parse.Request!;
        var spec = HookRegistry.Find(request.HookName);
        if (spec is null)
        {
            if (LooksDecision(request)) return Ok(UnsupportedHook(request));
            var unknownBinding = ResolveBinding(request);
            if (unknownBinding.Failure is not null) return unknownBinding.Failure;
            return Ok(new HookResponse
            {
                RequestId = request.RequestId, Outcome = "warn", ReasonCode = "ignored_unknown_hook",
                Actions = [], Effects = [], Extensions = [],
            });
        }
        if (!spec.ShortNames.Contains(request.Hook, StringComparer.Ordinal))
            return Fail(400, request.RequestId, "invalid_hook", "hook 字段与 hookName 不匹配", false);
        if (!spec.Kind.Equals("decision", StringComparison.Ordinal))
        {
            var observationBinding = ResolveBinding(request);
            if (observationBinding.Failure is not null) return observationBinding.Failure;
            var key = request.SessionId + "|" + request.HookName + "|" + (request.IdempotencyKey ?? request.RequestId);
            var status = _observations.Reserve(request.SessionId, request.Seq, key, request.Fingerprint);
            if (status == "conflict") return Fail(409, request.RequestId, "idempotency_conflict", "相同幂等键或 seq 对应不同事件", false);
            if (status == "in_flight") return Fail(503, request.RequestId, "observation_in_progress", "相同观察事件正在处理，请稍后重试", true);
            if (status == "accepted")
            {
                var observation = BuildObservationCandidate(request, observationBinding.Registered!, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                try
                {
                    await InvokeAuditWriteAsync(token => _auditSink.RecordObservationAsync(observation, token), ct).ConfigureAwait(false);
                    _observations.Commit(key);
                }
                catch (Exception)
                {
                    _observations.Abort(key);
                    return Fail(503, request.RequestId, "audit_sink_failed", "审计写入失败，请稍后重试", true);
                }
            }
            return Ok(new HookResponse
            {
                RequestId = request.RequestId, Outcome = "warn", ReasonCode = status == "duplicate" ? "duplicate" : "accepted",
                Actions = [], Effects = [], Extensions = [],
            });
        }
        var sw = Stopwatch.StartNew();
        var resolved = ResolveBinding(request);
        if (resolved.Failure is not null) return resolved.Failure;
        var registered = resolved.Registered!;
        var toolName = request.HookName == HookProtocol.ContextPrune ? "" : (request.ToolName ?? "");
        var authorization = _gate.AuthorizeTool(request.SessionId, registered, toolName);
        if (authorization.ErrorCode.Length > 0)
        {
            var errorResponse = new HookResponse
            {
                RequestId = request.RequestId, Outcome = "error", Source = "fail-closed", ReasonCode = authorization.ErrorCode,
                Error = new HookErrorInfo { Kind = "non-policy-error", Code = authorization.ErrorCode, Retryable = authorization.Retryable, Flags = authorization.Flags.Count == 0 ? null : authorization.Flags },
                Actions = [], Effects = [], Extensions = [],
            };
            errorResponse.DurationMs = sw.ElapsedMilliseconds;
            return Ok(errorResponse);
        }
        var snapshot = authorization.Snapshot;
        var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        HookAuditContext? decisionContext = null;
        HookPolicyVerdict? policyVerdict = null;
        if (request.HookName == HookProtocol.ToolsPreExecute)
        {
            decisionContext = BuildDecisionContext(request, registered, snapshot, nowMs);
            if (!authorization.Denied)
            {
                var evaluated = await EvaluatePolicyAsync(decisionContext, ct).ConfigureAwait(false);
                if (evaluated.FailureCode is not null)
                    return Fail(503, request.RequestId, "policy_evaluation_failed", "策略评估失败，操作未执行，请稍后重试", true);
                policyVerdict = evaluated.Verdict;
            }
        }
        var policyDenied = policyVerdict is not null && policyVerdict.Outcome.Equals("deny", StringComparison.OrdinalIgnoreCase);
        var finalDenied = authorization.Denied || policyDenied;
        var finalReason = authorization.Denied ? authorization.ReasonCode : policyVerdict?.ReasonCode ?? (policyDenied ? "policy_denied" : authorization.ReasonCode);
        var finalMessage = authorization.Denied ? authorization.MessageCode : policyVerdict?.MessageCode ?? (policyDenied ? "POLICY_DENIED" : authorization.MessageCode);
        var ruleId = policyVerdict?.RuleId;
        var ruleVersion = policyVerdict?.RuleVersion;
        var templateId = policyVerdict?.TemplateId;
        var decisionClass = finalDenied
            ? $"deny:{finalReason}:{finalMessage}:{ruleId}:{ruleVersion}:{templateId}"
            : $"allow:{authorization.ReasonCode}:{ruleId}:{ruleVersion}:{templateId}";
        var scope = $"{registered.Binding.TeamId}|{registered.Binding.Role}|{registered.Binding.MemberId}|{snapshot?.Incarnation}|{snapshot?.LeaderSessionId}|{snapshot?.LeaderEpoch}|{snapshot?.AuthoritySeq}|{decisionClass}";
        var cacheKey = request.SessionId + "|" + request.HookName + "|" + (request.IdempotencyKey ?? request.RequestId) + "|" + scope;
        var (hit, conflict, cached) = _cache.Lookup(cacheKey, request.Fingerprint);
        if (conflict) return Fail(409, request.RequestId, "idempotency_conflict", "相同幂等键对应不同请求内容", false);
        if (hit && cached is not null) return Ok(cached);
        HookResponse response;
        if (finalDenied)
        {
            if (request.HookName != HookProtocol.ToolsPreExecute)
            {
                response = new HookResponse
                {
                    RequestId = request.RequestId, Outcome = "error", Source = "fail-closed", ReasonCode = "invalid_decision_channel",
                    Error = new HookErrorInfo { Kind = "non-policy-error", Code = "unsupported_hook", Retryable = false },
                    Actions = [], Effects = [], Extensions = [],
                };
            }
            else
            {
                var extensions = new Dictionary<string, object?>();
                if (ruleId is not null || ruleVersion is not null || templateId is not null)
                    extensions["x-moss-policy"] = new Dictionary<string, object?> { ["ruleId"] = ruleId, ["ruleVersion"] = ruleVersion, ["templateId"] = templateId };
                response = new HookResponse
                {
                    RequestId = request.RequestId, Outcome = "deny", Source = "orleans-authority",
                    ReasonCode = finalReason, MessageCode = finalMessage,
                    Authority = authorization.Snapshot is null ? null : new HookAuthorityInfo { AuthoritySeq = authorization.Snapshot.AuthoritySeq, LeaderEpoch = authorization.Snapshot.LeaderEpoch },
                    Actions = [], Effects = [], Extensions = extensions,
                };
            }
        }
        else
        {
            response = new HookResponse
            {
                RequestId = request.RequestId, Outcome = "continue", Source = "orleans-authority", ReasonCode = "allowed",
                Authority = authorization.Snapshot is null ? null : new HookAuthorityInfo { AuthoritySeq = authorization.Snapshot.AuthoritySeq, LeaderEpoch = authorization.Snapshot.LeaderEpoch },
                Actions = [], Effects = [], Extensions = [],
            };
        }
        if (request.HookName == HookProtocol.ContextPrune && snapshot is not null)
        {
            response = BuildContextPruneResponse(request, registered, snapshot, nowMs);
        }
        response.DurationMs = sw.ElapsedMilliseconds;
        if (request.HookName == HookProtocol.ToolsPreExecute && decisionContext is not null)
        {
            var decisionId = DecisionIdOf(request.SessionId, request.HookName, request.RequestId, scope);
            var candidate = new HookAuditDecisionCandidate
            {
                DecisionId = decisionId, HookName = request.HookName, Outcome = finalDenied ? "deny" : "allow", PolicyOutcome = finalDenied ? "deny" : "allow",
                Source = "orleans-authority", ReasonCode = finalReason, MessageCode = finalMessage, RuleId = ruleId, RuleVersion = ruleVersion, TemplateId = templateId,
                ToolName = toolName, ToolCallId = request.CallId, DecidedAtMs = nowMs, LatencyMs = sw.ElapsedMilliseconds, Context = decisionContext,
            };
            try { await InvokeAuditWriteAsync(token => _auditSink.RecordPolicyDecisionAsync(candidate, token), ct).ConfigureAwait(false); }
            catch (Exception ex) { _logger?.LogError(ex, "hook policy decision audit write failed team={TeamId} session={SessionId} hook={HookName} request={RequestId} tool={ToolName}", registered.Binding.TeamId, request.SessionId, request.HookName, request.RequestId, toolName); return Fail(503, request.RequestId, "audit_sink_failed", "审计写入失败，操作未执行，请稍后重试", true); }
            _correlations.Record(request.SessionId, request.CallId ?? "", candidate);
        }
        _cache.Store(cacheKey, request.Fingerprint, response);
        return Ok(response);
    }

    private static HookResponse BuildContextPruneResponse(ParsedHookRequest request, RegisteredSession registered, AuthoritySnapshot snapshot, long nowMs)
    {
        var draft = ContextPruneEngine.TryParse(request.ArgumentsJson, request.Seq, out var parseErrors);
        if (draft is null)
        {
            return new HookResponse
            {
                RequestId = request.RequestId, Outcome = "error", Source = "fail-closed", ReasonCode = "context_prune_invalid",
                Error = new HookErrorInfo { Kind = "non-policy-error", Code = "context_prune_invalid", Retryable = false, Flags = parseErrors.Count == 0 ? null : parseErrors.ToList() },
                Actions = [], Effects = [], Extensions = [],
            };
        }
        var policy = ContextPrunePolicy.FromSnapshot(snapshot);
        var decision = ContextPruneEngine.Evaluate(draft, policy, snapshot, registered, request.RequestId, nowMs);
        var recorded = ContextPruneLedger.Record(decision);
        var actions = ContextPruneEngine.ActionsFor(recorded, policy, nowMs);
        var extensions = ContextPruneEngine.ExtensionsFor(recorded);
        if (parseErrors.Count > 0) extensions["x-moss-context-prune-warnings"] = parseErrors.ToList();
        if (policy.Warnings.Count > 0) extensions["x-moss-context-prune-policy-warnings"] = policy.Warnings.ToList();
        return new HookResponse
        {
            RequestId = request.RequestId, Outcome = "continue", Source = "orleans-authority",
            ReasonCode = recorded.PruneCount > 0 ? "prune" : "keep",
            Authority = new HookAuthorityInfo { AuthoritySeq = snapshot.AuthoritySeq, LeaderEpoch = snapshot.LeaderEpoch },
            Actions = actions, Effects = [], Extensions = extensions,
        };
    }

    private (RegisteredSession? Registered, HookProcessingResult? Failure) ResolveBinding(ParsedHookRequest request)
    {
        if (!_bindings.TryGet(request.SessionId, out var registered))
            return (null, Fail(409, request.RequestId, "unknown_session", "会话尚未注册团队绑定", false));
        if (!_bindings.Matches(registered, request.Binding))
            return (null, Fail(409, request.RequestId, "team_mismatch", "请求身份与可信会话绑定不一致", false));
        return (registered, null);
    }

    public HookProcessingResult ProcessBatch(JsonElement root, CancellationToken ct) =>
        ProcessBatchAsync(root, ct).ConfigureAwait(false).GetAwaiter().GetResult();

    public async Task<HookProcessingResult> ProcessBatchAsync(JsonElement root, CancellationToken ct)
    {
        if (root.ValueKind != JsonValueKind.Object) return Fail(400, null, "invalid_request", "batch 请求必须是对象", false);
        var props = root.EnumerateObject().ToList();
        if (props.Any(p => p.Name != "items")) return Fail(400, null, "invalid_request", "batch 仅允许 items", false);
        if (!root.TryGetProperty("items", out var items) || items.ValueKind != JsonValueKind.Array) return Fail(400, null, "invalid_request", "items 必须是数组", false);
        var count = items.GetArrayLength();
        if (count == 0) return Fail(400, null, "invalid_request", "items 不能为空", false);
        if (count > _options.MaxBatchItems) return Fail(413, null, "payload_too_large", "batch 条数超限", false);
        var results = new List<Dictionary<string, object?>>();
        foreach (var item in items.EnumerateArray())
        {
            var raw = item.GetRawText();
            var eventId = item.ValueKind == JsonValueKind.Object && item.TryGetProperty("requestId", out var rid) && rid.ValueKind == JsonValueKind.String ? rid.GetString() : null;
            var parse = HookRequestParser.Parse(item, raw);
            if (parse.Error is not null)
            {
                results.Add(new Dictionary<string, object?> { ["eventId"] = eventId, ["status"] = "rejected", ["code"] = parse.Error.Error.Code, ["retryable"] = parse.Error.Error.Retryable });
                continue;
            }
            var request = parse.Request!;
            var spec = HookRegistry.Find(request.HookName);
            if (spec is null)
            {
                if (LooksDecision(request))
                {
                    results.Add(new Dictionary<string, object?> { ["eventId"] = request.RequestId, ["status"] = "rejected", ["code"] = "batch_decision_not_allowed", ["retryable"] = false });
                    continue;
                }
                var unknownBinding = ResolveBinding(request);
                if (unknownBinding.Failure is not null)
                {
                    results.Add(new Dictionary<string, object?> { ["eventId"] = request.RequestId, ["status"] = "rejected", ["code"] = unknownBinding.Failure.Error!.Error.Code, ["retryable"] = false });
                    continue;
                }
                results.Add(new Dictionary<string, object?> { ["eventId"] = request.RequestId, ["status"] = "ignored", ["code"] = "unknown_hook", ["retryable"] = false });
                continue;
            }
            if (spec.Kind == "decision" || spec.Sync)
            {
                results.Add(new Dictionary<string, object?> { ["eventId"] = request.RequestId, ["status"] = "rejected", ["code"] = "batch_decision_not_allowed", ["retryable"] = false });
                continue;
            }
            var batchBinding = ResolveBinding(request);
            if (batchBinding.Failure is not null)
            {
                results.Add(new Dictionary<string, object?> { ["eventId"] = request.RequestId, ["status"] = "rejected", ["code"] = batchBinding.Failure.Error!.Error.Code, ["retryable"] = false });
                continue;
            }
            var key = request.SessionId + "|" + request.HookName + "|" + (request.IdempotencyKey ?? request.RequestId);
            var accept = _observations.Reserve(request.SessionId, request.Seq, key, request.Fingerprint);
            if (accept == "conflict")
                results.Add(new Dictionary<string, object?> { ["eventId"] = request.RequestId, ["status"] = "rejected", ["code"] = "idempotency_conflict", ["retryable"] = false });
            else if (accept == "in_flight")
                results.Add(new Dictionary<string, object?> { ["eventId"] = request.RequestId, ["status"] = "rejected", ["code"] = "observation_in_progress", ["retryable"] = true });
            else if (accept == "accepted")
            {
                var observation = BuildObservationCandidate(request, batchBinding.Registered!, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                try
                {
                    await InvokeAuditWriteAsync(token => _auditSink.RecordObservationAsync(observation, token), ct).ConfigureAwait(false);
                    _observations.Commit(key);
                    results.Add(new Dictionary<string, object?> { ["eventId"] = request.RequestId, ["status"] = accept, ["retryable"] = false });
                }
                catch (Exception)
                {
                    _observations.Abort(key);
                    results.Add(new Dictionary<string, object?> { ["eventId"] = request.RequestId, ["status"] = "rejected", ["code"] = "audit_sink_failed", ["retryable"] = true });
                }
            }
            else
                results.Add(new Dictionary<string, object?> { ["eventId"] = request.RequestId, ["status"] = accept, ["retryable"] = false });
        }
        return new HookProcessingResult { HttpStatus = 200, BatchBody = new { results } };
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
        catch (Exception ex) { _logger?.LogError(ex, "hook policy evaluation failed team={TeamId} session={SessionId} hook={HookName} request={RequestId} tool={ToolName}", context.TeamId, context.SessionId, context.HookName, context.RequestId, context.ToolName); return (null, "policy_evaluation_failed"); }
    }

    private async Task InvokeAuditWriteAsync(Func<CancellationToken, ValueTask> action, CancellationToken ct)
    {
        var timeout = Math.Max(1, _options.AuditWriteTimeoutMs);
        await action(ct).AsTask().WaitAsync(TimeSpan.FromMilliseconds(timeout), ct).ConfigureAwait(false);
    }

    private static string DecisionIdOf(string sessionId, string hookName, string requestId, string scope)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(sessionId + "|" + hookName + "|" + requestId + "|" + scope));
        return "dec-" + Convert.ToHexString(hash).Substring(0, 24).ToLowerInvariant();
    }

    private static HookAuditContext BuildDecisionContext(ParsedHookRequest request, RegisteredSession registered, AuthoritySnapshot? snapshot, long nowMs)
    {
        var flags = new Dictionary<string, bool>();
        if (snapshot is not null)
        {
            flags["commanderEnabled"] = snapshot.CommanderEnabled;
            flags["cooperativeEnabled"] = snapshot.CooperativeEnabled;
        }
        return new HookAuditContext
        {
            RequestId = request.RequestId, HookName = request.HookName, TeamId = registered.Binding.TeamId, SessionId = request.SessionId,
            Role = registered.Binding.Role, MemberId = registered.Binding.MemberId, Actor = registered.Binding.MemberId ?? registered.Binding.Role,
            LeaderEpochAtRegistration = registered.LeaderEpochAtRegistration, Authority = snapshot is null ? null : HookAuditAuthority.From(snapshot),
            ToolName = request.ToolName, ToolCategory = ToolCategoryOf(request.ToolName), ToolCallId = request.CallId, CommandId = null,
            EventId = request.RequestId, CorrelationId = null, CausationId = null, OccurredAtMs = request.OccurredAtMs, IdempotencyKey = request.IdempotencyKey,
            Seq = request.Seq, ContextFlags = flags,
        };
    }

    private static HookAuditObservationCandidate BuildObservationCandidate(ParsedHookRequest request, RegisteredSession registered, long nowMs)
    {
        var eventId = request.IdempotencyKey ?? request.RequestId;
        var kind = request.HookName.StartsWith("turn/", StringComparison.Ordinal) ? "turn" : request.HookName.Contains("session", StringComparison.Ordinal) || request.HookName.StartsWith("agent/", StringComparison.Ordinal) ? "session" : "event";
        var context = new HookAuditContext
        {
            RequestId = request.RequestId, HookName = request.HookName, TeamId = registered.Binding.TeamId, SessionId = request.SessionId,
            Role = registered.Binding.Role, MemberId = registered.Binding.MemberId, Actor = registered.Binding.MemberId ?? registered.Binding.Role,
            LeaderEpochAtRegistration = registered.LeaderEpochAtRegistration, Authority = null, ToolName = request.ToolName,
            ToolCategory = ToolCategoryOf(request.ToolName), ToolCallId = request.CallId, CommandId = null,
            EventId = eventId, CorrelationId = null, CausationId = null, OccurredAtMs = request.OccurredAtMs, IdempotencyKey = request.IdempotencyKey,
            Seq = request.Seq, ContextFlags = [],
        };
        return new HookAuditObservationCandidate
        {
            Context = context, HookName = request.HookName, Kind = kind,
            TurnId = kind == "turn" ? eventId : null, SourceKind = "observation", SelfIds = [eventId], EventId = eventId,
            Seq = request.Seq, ObservedAtMs = nowMs, Authoritative = false,
        };
    }

    private static string ToolCategoryOf(string? toolName) => ToolPolicyCatalog.CategoryOf(toolName);

    private static bool LooksDecision(ParsedHookRequest request) =>
        request.HookName.Contains("pre-execute", StringComparison.OrdinalIgnoreCase) ||
        request.HookName.Contains("post-execute", StringComparison.OrdinalIgnoreCase) ||
        request.HookName.Contains("pre-step", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(request.Hook, "decision", StringComparison.OrdinalIgnoreCase);

    private static HookResponse UnsupportedHook(ParsedHookRequest request) => new()
    {
        RequestId = request.RequestId, Outcome = "error", Source = "fail-closed", ReasonCode = "unsupported_hook",
        Error = new HookErrorInfo { Kind = "non-policy-error", Code = "unsupported_hook", Retryable = false },
        Actions = [], Effects = [], Extensions = [],
    };

    private static HookProcessingResult Ok(HookResponse response) => new() { HttpStatus = 200, Response = response };

    private static HookProcessingResult Fail(int status, string? requestId, string code, string message, bool retryable, long? retryAfterMs = null) => new()
    {
        HttpStatus = status,
        Error = new HttpErrorEnvelope { RequestId = requestId, Error = new HttpErrorBody { Code = code, Message = message, Retryable = retryable, RetryAfterMs = retryAfterMs } },
    };

    public static HookProcessingResult FailClosed(int status, string code, string message, bool retryable, long? retryAfterMs = null, string? requestId = null) => Fail(status, requestId, code, message, retryable, retryAfterMs);
    public static string Fingerprint(string raw)
    {
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(raw));
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }
}

public sealed class ParseResult
{
    public ParsedHookRequest? Request { get; init; }
    public int HttpStatus { get; init; } = 400;
    public HttpErrorEnvelope? Error { get; init; }
}

public static class HookRequestParser
{
    private static readonly HashSet<string> RequestKeys = ["protocolVersion", "requestId", "hookName", "hook", "session", "toolCall", "occurredAtMs", "seq", "idempotencyKey"];
    private static readonly Regex HookNamePattern = new("^[a-zA-Z0-9_./:-]{1,160}$", RegexOptions.Compiled);
    private static readonly Regex RolePattern = new("^(leader|member|reviewer)$", RegexOptions.Compiled);

    public static ParseResult Parse(JsonElement root, string rawJson)
    {
        var requestId = TryString(root, "requestId");
        if (root.ValueKind != JsonValueKind.Object) return Error(400, requestId, "invalid_request", "请求体必须是 JSON 对象");
        foreach (var p in root.EnumerateObject())
            if (!RequestKeys.Contains(p.Name)) return Error(400, requestId, "invalid_request", $"未知字段: {p.Name}");
        if (!root.TryGetProperty("protocolVersion", out var pv) || pv.ValueKind != JsonValueKind.String) return Error(400, requestId, "invalid_request", "缺少 protocolVersion");
        if (pv.GetString() != HookProtocol.Version) return Error(426, requestId, "unsupported_protocol", "仅支持协议 1.0", details: new Dictionary<string, object?> { ["supported"] = new[] { "1.0" } });
        var protocol = pv.GetString()!;
        if (string.IsNullOrWhiteSpace(requestId) || requestId.Length > 200) return Error(400, requestId, "invalid_request", "requestId 必须是非空字符串");
        if (!TryNonEmptyString(root, "hookName", out var hookName) || hookName.Length > 160 || !HookNamePattern.IsMatch(hookName)) return Error(400, requestId, "invalid_request", "hookName 非法");
        if (!TryNonEmptyString(root, "hook", out var hook) || hook.Length > 160) return Error(400, requestId, "invalid_request", "hook 非法");
        if (!root.TryGetProperty("session", out var sessionEl) || sessionEl.ValueKind != JsonValueKind.Object) return Error(400, requestId, "invalid_request", "缺少 session 对象");
        foreach (var p in sessionEl.EnumerateObject()) if (p.Name is not ("sessionId" or "trustedTeamBinding")) return Error(400, requestId, "invalid_request", $"session 未知字段: {p.Name}");
        if (!TryNonEmptyString(sessionEl, "sessionId", out var sessionId) || sessionId.Length > 200) return Error(400, requestId, "invalid_request", "session.sessionId 非法");
        SessionBinding? binding = null;
        if (sessionEl.TryGetProperty("trustedTeamBinding", out var bindingEl) && bindingEl.ValueKind != JsonValueKind.Null)
        {
            if (bindingEl.ValueKind != JsonValueKind.Object) return Error(400, requestId, "invalid_request", "trustedTeamBinding 必须是对象或 null");
            foreach (var p in bindingEl.EnumerateObject()) if (p.Name is not ("teamId" or "role" or "memberId")) return Error(400, requestId, "invalid_request", $"trustedTeamBinding 未知字段: {p.Name}");
            if (!TryNonEmptyString(bindingEl, "teamId", out var teamId) || teamId.Length > 128) return Error(400, requestId, "invalid_request", "trustedTeamBinding.teamId 非法");
            if (!TryNonEmptyString(bindingEl, "role", out var role) || !RolePattern.IsMatch(role)) return Error(400, requestId, "invalid_request", "trustedTeamBinding.role 非法");
            string? memberId = null;
            if (bindingEl.TryGetProperty("memberId", out var mid))
            {
                if (mid.ValueKind != JsonValueKind.String) return Error(400, requestId, "invalid_request", "memberId 必须是字符串");
                memberId = mid.GetString() ?? "";
                if (memberId.Length > 128) return Error(400, requestId, "invalid_request", "memberId 过长");
            }
            binding = new SessionBinding(teamId, role, string.IsNullOrWhiteSpace(memberId) ? null : memberId);
        }
        if (!root.TryGetProperty("occurredAtMs", out var occurredEl) || !IsInteger(occurredEl) || occurredEl.GetInt64() < 0) return Error(400, requestId, "invalid_request", "occurredAtMs 必须是非负整数");
        if (!root.TryGetProperty("seq", out var seqEl) || !IsInteger(seqEl) || seqEl.GetInt64() < 0) return Error(400, requestId, "invalid_request", "seq 必须是非负整数");
        string? idempotencyKey = null;
        if (root.TryGetProperty("idempotencyKey", out var idem))
        {
            if (idem.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(idem.GetString()) || idem.GetString()!.Length > 200) return Error(400, requestId, "invalid_request", "idempotencyKey 非法");
            idempotencyKey = idem.GetString();
        }
        string? callId = null, toolName = null, argumentsJson = null;
        var requiresTool = hook is "pre-execute" or "post-execute" || hookName is HookProtocol.ToolsPreExecute or HookProtocol.ToolsPostExecute;
        if (root.TryGetProperty("toolCall", out var toolEl))
        {
            if (toolEl.ValueKind != JsonValueKind.Object) return Error(400, requestId, "invalid_request", "toolCall 必须是对象");
            foreach (var p in toolEl.EnumerateObject()) if (p.Name is not ("callId" or "toolName" or "args")) return Error(400, requestId, "invalid_request", $"toolCall 未知字段: {p.Name}");
            if (!toolEl.TryGetProperty("callId", out var cid) || cid.ValueKind != JsonValueKind.String) return Error(400, requestId, "invalid_request", "toolCall.callId 必须是字符串");
            if (!toolEl.TryGetProperty("toolName", out var tn) || tn.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(tn.GetString())) return Error(400, requestId, "invalid_request", "toolCall.toolName 必须是非空字符串");
            callId = cid.GetString();
            toolName = tn.GetString();
            if (toolEl.TryGetProperty("args", out var argsEl))
            {
                if (argsEl.ValueKind != JsonValueKind.Object) return Error(400, requestId, "invalid_request", "toolCall.args 必须是对象");
                argumentsJson = argsEl.GetRawText();
            }
        }
        else if (requiresTool) return Error(400, requestId, "invalid_request", "pre-execute/post-execute 需要 toolCall");
        var parsed = new ParsedHookRequest
        {
            ProtocolVersion = protocol, RequestId = requestId!, HookName = hookName, Hook = hook, SessionId = sessionId,
            Binding = binding, CallId = callId, ToolName = toolName, ArgumentsJson = argumentsJson,
            OccurredAtMs = occurredEl.GetInt64(), Seq = seqEl.GetInt64(), IdempotencyKey = idempotencyKey,
            Fingerprint = HookService.Fingerprint(rawJson),
        };
        return new ParseResult { Request = parsed };
    }

    private static bool TryNonEmptyString(JsonElement obj, string name, out string value)
    {
        value = "";
        if (!obj.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.String) return false;
        value = el.GetString() ?? "";
        return !string.IsNullOrWhiteSpace(value);
    }

    private static string? TryString(JsonElement obj, string name)
    {
        if (obj.ValueKind != JsonValueKind.Object || !obj.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.String) return null;
        return el.GetString();
    }

    private static bool IsInteger(JsonElement el)
    {
        if (el.ValueKind != JsonValueKind.Number) return false;
        return el.TryGetInt64(out _);
    }

    private static ParseResult Error(int status, string? requestId, string code, string message, bool retryable = false, Dictionary<string, object?>? details = null, long? retryAfterMs = null)
    {
        return new ParseResult { HttpStatus = status, Error = new HttpErrorEnvelope { RequestId = requestId, Error = new HttpErrorBody { Code = code, Message = message, Retryable = retryable, Details = details, RetryAfterMs = retryAfterMs } } };
    }
}
