using System.Text.Json.Serialization;

namespace DshMossTeam.Platform;

public sealed class LiveResponse
{
    [JsonPropertyName("status")] public string Status { get; init; } = "alive";
}

public sealed class ReadyResponse
{
    [JsonPropertyName("status")] public string Status { get; init; } = "unhealthy";
    [JsonPropertyName("code")] public string Code { get; init; } = "starting";
    [JsonPropertyName("retryable")] public bool Retryable { get; init; } = true;
    [JsonPropertyName("reason")] public string Reason { get; init; } = "";
    [JsonPropertyName("checkedAtMs")] public long CheckedAtMs { get; init; }
    [JsonPropertyName("retryAfterMs")] [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public long? RetryAfterMs { get; init; }
    [JsonPropertyName("serviceInstanceId")] public string ServiceInstanceId { get; init; } = "";
    [JsonPropertyName("authoritySeq")] [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public long? AuthoritySeq { get; init; }
    [JsonPropertyName("httpStatus")] [JsonIgnore] public int HttpStatus { get; init; } = 503;
    [JsonIgnore] public bool IsReady => HttpStatus == 200 && string.Equals(Status, "ready", StringComparison.Ordinal);
}

public sealed class ReadinessState
{
    private readonly object _gate = new();
    private bool _draining;
    private bool _schemaUpgrade;
    private bool _warmCompleted;
    private string? _failureCode;
    private string? _failureReason;
    private bool _failureRetryable = true;
    private long? _authoritySeq;
    private string _phase = "starting";
    private string _warmReason = "service is starting";
    private string _warmStep = "starting";
    private string? _warmTeamId;
    public bool IsDraining { get { lock (_gate) return _draining; } }
    public bool IsWarmCompleted { get { lock (_gate) return _warmCompleted; } }
    public bool SchemaUpgradeInProgress { get { lock (_gate) return _schemaUpgrade; } }
    public string Phase { get { lock (_gate) return _phase; } }
    public string? FailureCode { get { lock (_gate) return _failureCode; } }
    public string WarmReason { get { lock (_gate) return _warmReason; } }
    public string WarmStep { get { lock (_gate) return _warmStep; } }
    public string? WarmTeamId { get { lock (_gate) return _warmTeamId; } }

    public void BeginWarm(string phase = "starting", string? reason = null)
    {
        lock (_gate)
        {
            if (_warmCompleted) return;
            _phase = phase;
            _warmStep = phase;
            _warmTeamId = null;
            _warmReason = SanitizeReason(reason ?? (phase == "warming_authority" ? "warming authority snapshot cache" : "service is starting"));
        }
    }

    public void SetWarmStep(string step, string? teamId, string reason)
    {
        lock (_gate)
        {
            if (_warmCompleted || _draining) return;
            _phase = "warming_authority";
            _warmStep = string.IsNullOrWhiteSpace(step) ? "warming_authority" : step;
            _warmTeamId = string.IsNullOrWhiteSpace(teamId) ? null : teamId;
            _warmReason = SanitizeReason(reason);
        }
    }

    public void SetSchemaUpgradeInProgress(bool active)
    {
        lock (_gate)
        {
            _schemaUpgrade = active;
            if (active) _phase = "schema_upgrade_in_progress";
            else if (!_warmCompleted) _phase = "warming_authority";
        }
    }

    public void MarkReady(long? authoritySeq)
    {
        lock (_gate)
        {
            if (_draining) return;
            _warmCompleted = true; _failureCode = null; _failureReason = null; _schemaUpgrade = false;
            _authoritySeq = authoritySeq; _phase = "ready"; _warmStep = "ready"; _warmTeamId = null; _warmReason = "ready";
        }
    }

    public void MarkFailed(string code, string reason, bool retryable = true)
    {
        lock (_gate)
        {
            _warmCompleted = false;
            _failureCode = string.IsNullOrWhiteSpace(code) ? "unknown" : code;
            _failureReason = SanitizeReason(reason);
            _failureRetryable = retryable;
            _phase = "failed";
            _authoritySeq = null;
        }
    }

    public void MarkDegraded(string code, string reason, bool retryable = true)
    {
        lock (_gate)
        {
            _warmCompleted = false;
            _failureCode = string.IsNullOrWhiteSpace(code) ? "unknown" : code;
            _failureReason = SanitizeReason(reason);
            _failureRetryable = retryable;
        }
    }

    public void BeginDraining()
    {
        lock (_gate) { _draining = true; _phase = "draining"; }
    }

    public ReadyResponse Snapshot(string serviceInstanceId, long? retryAfterMs = null)
    {
        lock (_gate)
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (_draining)
                return new ReadyResponse { Status = "unhealthy", Code = "draining", Retryable = true, Reason = "service is draining", CheckedAtMs = now, RetryAfterMs = retryAfterMs, ServiceInstanceId = serviceInstanceId, HttpStatus = 503 };
            if (_schemaUpgrade)
                return new ReadyResponse { Status = "unhealthy", Code = "schema_upgrade_in_progress", Retryable = true, Reason = "normal DB schema upgrade/maintenance", CheckedAtMs = now, RetryAfterMs = retryAfterMs, ServiceInstanceId = serviceInstanceId, HttpStatus = 503 };
            if (!_warmCompleted)
            {
                var code = _failureCode ?? (_phase == "warming_authority" ? "warming_authority" : "starting");
                var retryable = _failureCode is null ? true : _failureRetryable;
                var reason = _failureReason ?? _warmReason ?? (code == "warming_authority" ? "warming authority snapshot cache" : "service is starting");
                return new ReadyResponse { Status = "unhealthy", Code = code, Retryable = retryable, Reason = reason, CheckedAtMs = now, RetryAfterMs = retryable ? retryAfterMs : null, ServiceInstanceId = serviceInstanceId, HttpStatus = 503 };
            }
            return new ReadyResponse { Status = "ready", Code = "ready", Retryable = false, Reason = "ready", CheckedAtMs = now, ServiceInstanceId = serviceInstanceId, AuthoritySeq = _authoritySeq, HttpStatus = 200 };
        }
    }

    public static string SanitizeReason(string? reason)
    {
        var text = (reason ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
        if (text.Length == 0) return "unknown";
        var pathPattern = System.Text.RegularExpressions.Regex.Matches(text, @"[A-Za-z]:\\[^\s]+|/(?:[^\s]+)");
        foreach (System.Text.RegularExpressions.Match match in pathPattern) text = text.Replace(match.Value, "<path>");
        if (text.Length > 300) text = text.Substring(0, 300);
        return text;
    }
}

public sealed class InFlightTracker
{
    private int _count;
    public int Count => Volatile.Read(ref _count);
    public void Enter() => Interlocked.Increment(ref _count);
    public void Exit() => Interlocked.Decrement(ref _count);
    public bool WaitForZero(TimeSpan timeout)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        while (Count > 0 && sw.Elapsed < timeout) Thread.Sleep(10);
        return Count == 0;
    }
}

public static class ReadinessClassifier
{
    public static (string Code, bool Retryable) Classify(Exception ex)
    {
        return ex switch
        {
            SchemaUpgradeException => ("dependency_failed", true),
            AuthorityUnavailableException au => ("dependency_failed", true),
            TeamStorageException ts when ts.Code is "sqlite-busy" or "sqlite-readonly" or "sqlite-full" or "sqlite-io" or "sqlite-corrupt" or "sqlite-cantopen" or "sqlite-failed" => ("sqlite_unavailable", true),
            TeamStorageException => ("db_unavailable", true),
            TeamRegistryException => ("dependency_failed", true),
            IOException => ("db_unavailable", true),
            UnauthorizedAccessException => ("db_unavailable", false),
            _ => ("dependency_failed", true),
        };
    }
}
