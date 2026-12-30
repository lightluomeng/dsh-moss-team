using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Orleans;

namespace DshMossTeam.Platform;

public static class SubtreeSagaPhases
{
    public const string Pending = "pending";
    public const string Running = "running";
    public const string WaitingRetry = "waiting_retry";
    public const string Cancelling = "cancelling";
    public const string DeadLetter = "dead_letter";
    public const string Completed = "completed";
    public const string Cancelled = "cancelled";
    public const string Conflict = "conflict";
    public static readonly string[] Terminal = { Completed, Cancelled, Conflict };
}

public static class SubtreeSagaLimits
{
    public const int MaxBatchArchive = 32;
    public const int MaxBatchRemove = 16;
    public const int MaxAttempts = 5;
    public const int DefaultLeaseTtlMs = 30_000;
    public const int MaxLeaseTtlMs = 300_000;
    public const int MaxRecentProcessedIds = 64;
    public const int RetryAfterMs = 1_000;
}

public sealed class SubtreeSagaException : Exception
{
    public string Code { get; }
    public int Http { get; }
    public SubtreeSagaException(string code, string message, int http = 400) : base(message) { Code = code; Http = http; }
}

public static class SubtreeSagaErrors
{
    private const string Prefix = "subtree_saga_command:";
    public static InvalidOperationException Fail(string code, string message) => new(Prefix + Convert.ToBase64String(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { code, message }))));
    public static SubtreeSagaException? Find(Exception? exception)
    {
        for (var cur = exception; cur is not null; cur = cur.InnerException)
        {
            if (cur is SubtreeSagaException saga) return saga;
            var message = cur.Message;
            if (string.IsNullOrEmpty(message) || !message.StartsWith(Prefix, StringComparison.Ordinal)) continue;
            try
            {
                using var doc = JsonDocument.Parse(Encoding.UTF8.GetString(Convert.FromBase64String(message.Substring(Prefix.Length))));
                var code = doc.RootElement.GetProperty("code").GetString() ?? "";
                return new SubtreeSagaException(code, doc.RootElement.GetProperty("message").GetString() ?? "", code == "saga_lease_busy" ? 409 : 400);
            }
            catch { }
        }
        return null;
    }
}

public static class SubtreeSagaKeys
{
    public static string ParseTeamId(string key)
    {
        var parts = (key ?? "").Split('/');
        if (parts.Length < 4 || parts[0] != "team" || parts[2] != "subtree-saga") throw SubtreeSagaErrors.Fail("saga_invalid_request", "invalid saga key");
        TeamKeys.TeamKey(parts[1]);
        return parts[1];
    }
    public static string SagaKey(string teamId, string cmdHash) => $"{TeamKeys.TeamKey(teamId)}/subtree-saga/{cmdHash}";
    public static string IndexKey(string teamId) => $"{TeamKeys.TeamKey(teamId)}/subtree-saga-index";
    public static string Hash(string text) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();
}

public static class SubtreeSagaTestHooks
{
    private static int _holdBeforeBatchMs;
    private static int _holdAfterBatchMs;
    private static int _failNextWrite;
    public static int HoldBeforeBatchMs { get => Volatile.Read(ref _holdBeforeBatchMs); set => Interlocked.Exchange(ref _holdBeforeBatchMs, value); }
    public static int TakeHold() => Interlocked.Exchange(ref _holdBeforeBatchMs, 0);
    public static int HoldAfterBatchMs { get => Volatile.Read(ref _holdAfterBatchMs); set => Interlocked.Exchange(ref _holdAfterBatchMs, value); }
    public static int TakeHoldAfterBatch() => Interlocked.Exchange(ref _holdAfterBatchMs, 0);
    public static int FailNextWrite { get => Volatile.Read(ref _failNextWrite); set => Interlocked.Exchange(ref _failNextWrite, value); }
    public static bool TakeFailNextWrite() => Interlocked.Exchange(ref _failNextWrite, 0) > 0;
}

[GenerateSerializer]
public sealed class SubtreeSagaStartRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string Operation { get; set; } = "";
    [Id(2)] public string RootTaskId { get; set; } = "";
    [Id(3)] public int? BatchSize { get; set; }
    [Id(4)] public string? Reason { get; set; }
    [Id(5)] public string? Trigger { get; set; }
    [Id(6)] public string? ActorSessionId { get; set; }
    [Id(7)] public string? ActorKind { get; set; }
    [Id(8)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class SubtreeSagaAdvanceRequest
{
    [Id(0)] public string WorkerId { get; set; } = "";
    [Id(1)] public int LeaseTtlMs { get; set; } = SubtreeSagaLimits.DefaultLeaseTtlMs;
    [Id(2)] public bool IgnoreBackoff { get; set; }
}

[GenerateSerializer]
public sealed class SubtreeSagaSummary
{
    [Id(0)] public string SagaId { get; set; } = "";
    [Id(1)] public string TeamId { get; set; } = "";
    [Id(2)] public string CommandId { get; set; } = "";
    [Id(3)] public string Operation { get; set; } = "";
    [Id(4)] public string RootTaskId { get; set; } = "";
    [Id(5)] public int BatchSize { get; set; }
    [Id(6)] public string Phase { get; set; } = "pending";
    [Id(7)] public int Cursor { get; set; }
    [Id(8)] public int ProcessedCount { get; set; }
    [Id(9)] public List<string> RecentProcessedIds { get; set; } = new();
    [Id(10)] public int Attempts { get; set; }
    [Id(11)] public int ReplanCount { get; set; }
    [Id(12)] public string? DeadLetterCode { get; set; }
    [Id(13)] public string? DeadLetterReason { get; set; }
    [Id(14)] public string? LastErrorCode { get; set; }
    [Id(15)] public string? LastBatchCommandId { get; set; }
    [Id(16)] public List<string> LastCommittedIds { get; set; } = new();
    [Id(17)] public string? PendingBatchCommandId { get; set; }
    [Id(18)] public string? LeaseOwner { get; set; }
    [Id(19)] public long? LeaseUntilMs { get; set; }
    [Id(20)] public bool Reconciled { get; set; }
    [Id(21)] public bool Replayed { get; set; }
    [Id(22)] public bool LeaseBusy { get; set; }
    [Id(23)] public bool Cancelled { get; set; }
    [Id(24)] public string Outcome { get; set; } = "";
    [Id(25)] public long CreatedAtMs { get; set; }
    [Id(26)] public long UpdatedAtMs { get; set; }
    [Id(27)] public long? CompletedAtMs { get; set; }
    [Id(28)] public long NextAttemptAtMs { get; set; }
    [Id(29)] public long LastTreeRev { get; set; }
    [Id(30)] public int LastActiveRemaining { get; set; }
    [Id(31)] public bool CancelRequested { get; set; }
}

[GenerateSerializer]
public sealed class SubtreeSagaState
{
    [Id(0)] public string SagaId { get; set; } = "";
    [Id(1)] public string TeamId { get; set; } = "";
    [Id(2)] public string CommandId { get; set; } = "";
    [Id(3)] public string PayloadHash { get; set; } = "";
    [Id(4)] public string Operation { get; set; } = "";
    [Id(5)] public string RootTaskId { get; set; } = "";
    [Id(6)] public int BatchSize { get; set; }
    [Id(7)] public string? Reason { get; set; }
    [Id(8)] public string? Trigger { get; set; }
    [Id(9)] public string ActorSessionId { get; set; } = "";
    [Id(10)] public string ActorKind { get; set; } = "system";
    [Id(11)] public string? ActorMemberId { get; set; }
    [Id(12)] public string Phase { get; set; } = "pending";
    [Id(13)] public int Cursor { get; set; }
    [Id(14)] public int ProcessedCount { get; set; }
    [Id(15)] public List<string> RecentProcessedIds { get; set; } = new();
    [Id(16)] public int Attempts { get; set; }
    [Id(17)] public int ReplanCount { get; set; }
    [Id(18)] public string? DeadLetterCode { get; set; }
    [Id(19)] public string? DeadLetterReason { get; set; }
    [Id(20)] public string? LastErrorCode { get; set; }
    [Id(21)] public string? LastBatchCommandId { get; set; }
    [Id(22)] public List<string> LastCommittedIds { get; set; } = new();
    [Id(23)] public string? PendingBatchCommandId { get; set; }
    [Id(24)] public List<string> PendingTaskIds { get; set; } = new();
    [Id(25)] public long PendingTreeRev { get; set; }
    [Id(26)] public long PendingRootNodeRev { get; set; }
    [Id(27)] public string? LeaseOwner { get; set; }
    [Id(28)] public string? LeaseId { get; set; }
    [Id(29)] public long? LeaseUntilMs { get; set; }
    [Id(30)] public bool Reconciled { get; set; }
    [Id(31)] public long CreatedAtMs { get; set; }
    [Id(32)] public long UpdatedAtMs { get; set; }
    [Id(33)] public long? CompletedAtMs { get; set; }
    [Id(34)] public long NextAttemptAtMs { get; set; }
    [Id(35)] public long LastTreeRev { get; set; }
    [Id(36)] public int LastActiveRemaining { get; set; }
    [Id(37)] public bool CancelRequested { get; set; }
}

[GenerateSerializer]
public sealed class SubtreeSagaIndexState
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public List<string> SagaKeys { get; set; } = new();
}

internal static class SubtreeSagaMapping
{
    public static SubtreeSagaSummary Summary(SubtreeSagaState s, string outcome = "", bool replayed = false, bool leaseBusy = false) => new()
    {
        SagaId = s.SagaId, TeamId = s.TeamId, CommandId = s.CommandId, Operation = s.Operation, RootTaskId = s.RootTaskId, BatchSize = s.BatchSize,
        Phase = s.Phase, Cursor = s.Cursor, ProcessedCount = s.ProcessedCount, RecentProcessedIds = new List<string>(s.RecentProcessedIds), Attempts = s.Attempts,
        ReplanCount = s.ReplanCount, DeadLetterCode = s.DeadLetterCode, DeadLetterReason = s.DeadLetterReason, LastErrorCode = s.LastErrorCode,
        LastBatchCommandId = s.LastBatchCommandId, LastCommittedIds = new List<string>(s.LastCommittedIds), PendingBatchCommandId = s.PendingBatchCommandId,
        LeaseOwner = s.LeaseOwner, LeaseUntilMs = s.LeaseUntilMs, Reconciled = s.Reconciled, Replayed = replayed, LeaseBusy = leaseBusy,
        Cancelled = s.Phase == SubtreeSagaPhases.Cancelled, Outcome = outcome, CreatedAtMs = s.CreatedAtMs, UpdatedAtMs = s.UpdatedAtMs, CompletedAtMs = s.CompletedAtMs,
        NextAttemptAtMs = s.NextAttemptAtMs, LastTreeRev = s.LastTreeRev, LastActiveRemaining = s.LastActiveRemaining,
        CancelRequested = s.CancelRequested,
    };

    public static decimal? ExtractRetryAfter(string? message)
    {
        if (string.IsNullOrEmpty(message)) return null;
        var idx = message.IndexOf("retryAfterMs", StringComparison.Ordinal);
        if (idx < 0) return null;
        var rest = message.Substring(idx + "retryAfterMs".Length).TrimStart('=', ':', ' ');
        var digits = new string(rest.TakeWhile(char.IsDigit).ToArray());
        return int.TryParse(digits, out var ms) ? ms : null;
    }
}
