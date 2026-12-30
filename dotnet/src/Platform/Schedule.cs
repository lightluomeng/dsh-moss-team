using System.Globalization;
using System.Text;
using System.Text.Json;
using Orleans;

namespace DshMossTeam.Platform;

public static class ScheduleRules
{
    public const int MaxOutboxEvents = 128;
    public const int MaxOutboxBytes = 524_288;
    public const int MaxOutboxEventsHard = 256;
    public const int MaxOutboxBytesHard = 1_048_576;
    public const int MaxPayloadBytes = 1024;
    public const int MaxEnvelopeBytes = 4096;
    public const int MaxActiveJobs = 256;
    public const int MaxTerminalJobs = 512;
    public const int MaxJobsPerTick = 16;
    public const int MaxJobsPerTickHard = 64;
    public const int DefaultMaxAttempts = 5;
    public const int MaxAttemptsHard = 10;
    public const int DefaultLeaseMs = 30_000;
    public const int MinLeaseMs = 100;
    public const int MaxLeaseMs = 3_600_000;
    public const int BaseRetryDelayMs = 1_000;
    public const int MaxRetryDelayMs = 60_000;
    public const int MaxJobIdLength = 128;
    public const int MaxCommandIdLength = 128;
    public const int MaxPayloadRefLength = 256;
    public const int MaxErrorCodeLength = 120;
    public const int MinIntervalMs = 1_000;
    public const long MaxIntervalMs = 2_592_000_000;
    public const long MaxDueAtMs = 253_402_300_799_999;
    public const int MaxProcessedCommands = 256;
}

public static class ScheduleOutboxTestHooks
{
    public static int? MaxEvents { get; set; }
    public static int? MaxBytes { get; set; }

    public static void Reset()
    {
        MaxEvents = null;
        MaxBytes = null;
    }
}

public static class ScheduleLimitTestHooks
{
    public static int? MaxActiveJobs { get; set; }
    public static int? MaxTerminalJobs { get; set; }
    public static int? MaxJobsPerTick { get; set; }

    public static void Reset()
    {
        MaxActiveJobs = null;
        MaxTerminalJobs = null;
        MaxJobsPerTick = null;
    }
}

public static class ScheduleJobKinds
{
    public const string DelayedTask = "delayedTask";
    public const string Patrol = "patrol";
    public const string ArchiveSweep = "archiveSweep";
    public const string Purge = "purge";
    public const string TtlGC = "ttlGC";
    public const string Export = "export";

    public static readonly string[] All = [DelayedTask, Patrol, ArchiveSweep, Purge, TtlGC, Export];

    public static bool IsValid(string? kind) => kind is not null && Array.IndexOf(All, kind) >= 0;
}

public static class ScheduleJobStates
{
    public const string Pending = "pending";
    public const string Leased = "leased";
    public const string Fired = "fired";
    public const string Cancelled = "cancelled";
    public const string DeadLetter = "deadLetter";

    public static bool IsValid(string? state) => state is Pending or Leased or Fired or Cancelled or DeadLetter;

    public static bool IsActive(string? state) => state is Pending or Leased;

    public static bool IsTerminal(string? state) => state is Fired or Cancelled or DeadLetter;
}

public static class ScheduleResultCodes
{
    public const string TaskDelayedDue = "task_delayed_due";
    public const string PatrolDue = "patrol_due";
    public const string ArchiveCandidatesDue = "archive_candidates_due";
    public const string PurgeCandidatesDue = "purge_candidates_due";
    public const string TtlGcDue = "ttl_gc_due";
    public const string ExportDue = "export_due";
    public const string Cancelled = "cancelled";

    public static string DueCode(string kind) => kind switch
    {
        ScheduleJobKinds.DelayedTask => TaskDelayedDue,
        ScheduleJobKinds.Patrol => PatrolDue,
        ScheduleJobKinds.ArchiveSweep => ArchiveCandidatesDue,
        ScheduleJobKinds.Purge => PurgeCandidatesDue,
        ScheduleJobKinds.TtlGC => TtlGcDue,
        ScheduleJobKinds.Export => ExportDue,
        _ => throw ScheduleErrors.Fail("invalid_input", $"unsupported schedule kind '{kind}'"),
    };
}

public static class ScheduleErrors
{
    public const string Prefix = "schedule_command:";

    public static InvalidOperationException Fail(string code, string message) => new(Prefix + code + ": " + message);

    public static string? CodeOf(Exception? exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            var message = current.Message ?? "";
            if (!message.StartsWith(Prefix, StringComparison.Ordinal)) continue;
            var rest = message.Substring(Prefix.Length);
            var colon = rest.IndexOf(':');
            if (colon > 0) return rest.Substring(0, colon);
        }
        return null;
    }
}

public static class ScheduleKeys
{
    public static string ScheduleKey(string teamId) => $"{TeamKeys.TeamKey(teamId)}/schedule";
    public static string TeamIdOfKey(string key) => TeamKeys.TeamIdOfKey(key);
    public static string StreamId(string teamId) => "schedule:" + teamId;
    public static string DelayedJobId(string taskId) => "delayedTask:" + taskId;
    public const string PatrolJobId = "patrol";
}

public interface IScheduleClock
{
    long NowMs();
}

public sealed class SystemScheduleClock : IScheduleClock
{
    public static readonly SystemScheduleClock Instance = new();
    public long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
}

public interface IScheduleJobHandler
{
    bool CanHandle(string kind);
    Task HandleAsync(ScheduleDueJob job, CancellationToken ct);
}

public sealed class ScheduleDispatchException : Exception
{
    public string Code { get; }

    public ScheduleDispatchException(string code, string? message = null) : base(message ?? code)
    {
        Code = code;
    }
}

[GenerateSerializer]
public sealed class ScheduleActor
{
    [Id(0)] public string? SessionId { get; set; }
    [Id(1)] public string ActorKind { get; set; } = "system";

    public static ScheduleActor System() => new() { SessionId = null, ActorKind = "system" };
    public static ScheduleActor Session(string sessionId) => new() { SessionId = sessionId, ActorKind = "session" };
    public static ScheduleActor User(string sessionId) => new() { SessionId = sessionId, ActorKind = "user" };
}

[GenerateSerializer]
public sealed class ScheduleJobState
{
    [Id(0)] public string JobId { get; set; } = "";
    [Id(1)] public string Kind { get; set; } = ScheduleJobKinds.DelayedTask;
    [Id(2)] public long DueAtMs { get; set; }
    [Id(3)] public long NextAttemptAtMs { get; set; }
    [Id(4)] public long IntervalMs { get; set; }
    [Id(5)] public string PayloadRef { get; set; } = "";
    [Id(6)] public string State { get; set; } = ScheduleJobStates.Pending;
    [Id(7)] public int Attempts { get; set; }
    [Id(8)] public int MaxAttempts { get; set; } = ScheduleRules.DefaultMaxAttempts;
    [Id(9)] public string? LeaseId { get; set; }
    [Id(10)] public long? LeaseUntilMs { get; set; }
    [Id(11)] public long? LastFiredAtMs { get; set; }
    [Id(12)] public long? CompletedAtMs { get; set; }
    [Id(13)] public long? CancelledAtMs { get; set; }
    [Id(14)] public long? DeadLetterAtMs { get; set; }
    [Id(15)] public string? LastErrorCode { get; set; }
    [Id(16)] public string? CancelReason { get; set; }
    [Id(17)] public string? LastResultCode { get; set; }
    [Id(18)] public string? LastSettlement { get; set; }
    [Id(19)] public string? LastSettlementLeaseId { get; set; }
    [Id(20)] public long? LastSettlementAtMs { get; set; }
    [Id(21)] public long CreatedAtMs { get; set; }
    [Id(22)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleProcessedCommandState
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string Fingerprint { get; set; } = "";
    [Id(2)] public string Action { get; set; } = "";
    [Id(3)] public string JobId { get; set; } = "";
    [Id(4)] public string Status { get; set; } = "";
    [Id(5)] public long StoredAtMs { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleState
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public List<ScheduleJobState> Jobs { get; set; } = new();
    [Id(2)] public List<ScheduleProcessedCommandState> ProcessedCommands { get; set; } = new();
    [Id(3)] public List<OutboxEnvelope> Outbox { get; set; } = new();
    [Id(4)] public int OutboxBytes { get; set; }
    [Id(5)] public ulong OutboxGeneration { get; set; }
    [Id(6)] public ulong NextLocalSeq { get; set; } = 1;
    [Id(7)] public ulong LastAckedBatchGeneration { get; set; }
    [Id(8)] public List<AckedOutboxBatch> RecentAckedBatches { get; set; } = new();
    [Id(9)] public long CreatedAtMs { get; set; }
    [Id(10)] public long UpdatedAtMs { get; set; }
    [Id(11)] public int StateVersion { get; set; } = 1;
}

[GenerateSerializer]
public sealed class ScheduleJobView
{
    [Id(0)] public string JobId { get; set; } = "";
    [Id(1)] public string Kind { get; set; } = "";
    [Id(2)] public long DueAtMs { get; set; }
    [Id(3)] public long NextAttemptAtMs { get; set; }
    [Id(4)] public long IntervalMs { get; set; }
    [Id(5)] public string PayloadRef { get; set; } = "";
    [Id(6)] public string State { get; set; } = "";
    [Id(7)] public int Attempts { get; set; }
    [Id(8)] public int MaxAttempts { get; set; }
    [Id(9)] public string? LeaseId { get; set; }
    [Id(10)] public long? LeaseUntilMs { get; set; }
    [Id(11)] public long? LastFiredAtMs { get; set; }
    [Id(12)] public long? CompletedAtMs { get; set; }
    [Id(13)] public long? CancelledAtMs { get; set; }
    [Id(14)] public long? DeadLetterAtMs { get; set; }
    [Id(15)] public string? LastErrorCode { get; set; }
    [Id(16)] public string? CancelReason { get; set; }
    [Id(17)] public string? LastResultCode { get; set; }
    [Id(18)] public long CreatedAtMs { get; set; }
    [Id(19)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleRegisterRequest
{
    [Id(0)] public string? CommandId { get; set; }
    [Id(1)] public string JobId { get; set; } = "";
    [Id(2)] public string Kind { get; set; } = ScheduleJobKinds.DelayedTask;
    [Id(3)] public long DueAtMs { get; set; }
    [Id(4)] public long IntervalMs { get; set; }
    [Id(5)] public string? PayloadRef { get; set; }
    [Id(6)] public int? MaxAttempts { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleDelayedTaskRequest
{
    [Id(0)] public string? CommandId { get; set; }
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long DelayedUntilMs { get; set; }
    [Id(3)] public int? MaxAttempts { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleCancelRequest
{
    [Id(0)] public string? CommandId { get; set; }
    [Id(1)] public string JobId { get; set; } = "";
    [Id(2)] public string? Reason { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleDelayedTaskCancelRequest
{
    [Id(0)] public string? CommandId { get; set; }
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public string? Reason { get; set; }
}

[GenerateSerializer]
public sealed class SchedulePatrolRequest
{
    [Id(0)] public string? CommandId { get; set; }
    [Id(1)] public long IntervalMs { get; set; }
    [Id(2)] public string? PayloadRef { get; set; }
    [Id(3)] public int? MaxAttempts { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleTickRequest
{
    [Id(0)] public string WorkerId { get; set; } = "schedule-governor";
    [Id(1)] public int? MaxJobs { get; set; }
    [Id(2)] public int? LeaseMs { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleDueJob
{
    [Id(0)] public string JobId { get; set; } = "";
    [Id(1)] public string Kind { get; set; } = "";
    [Id(2)] public long DueAtMs { get; set; }
    [Id(3)] public int Attempt { get; set; }
    [Id(4)] public string LeaseId { get; set; } = "";
    [Id(5)] public long LeaseUntilMs { get; set; }
    [Id(6)] public string PayloadRef { get; set; } = "";
    [Id(7)] public string DispatchKey { get; set; } = "";
}

[GenerateSerializer]
public sealed class ScheduleTickResult
{
    [Id(0)] public long NowMs { get; set; }
    [Id(1)] public List<ScheduleDueJob> Claimed { get; set; } = new();
    [Id(2)] public List<string> DeadLetteredJobIds { get; set; } = new();
}

[GenerateSerializer]
public sealed class ScheduleCommandReceipt
{
    [Id(0)] public string JobId { get; set; } = "";
    [Id(1)] public string Status { get; set; } = "";
    [Id(2)] public bool Replayed { get; set; }
    [Id(3)] public ScheduleJobView? Job { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleCompleteRequest
{
    [Id(0)] public string JobId { get; set; } = "";
    [Id(1)] public string LeaseId { get; set; } = "";
    [Id(2)] public string? ResultCode { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleFailRequest
{
    [Id(0)] public string JobId { get; set; } = "";
    [Id(1)] public string LeaseId { get; set; } = "";
    [Id(2)] public string? ErrorCode { get; set; }
    [Id(3)] public bool Retryable { get; set; } = true;
}

[GenerateSerializer]
public sealed class ScheduleSettlementResult
{
    [Id(0)] public string JobId { get; set; } = "";
    [Id(1)] public string Status { get; set; } = "";
    [Id(2)] public ScheduleJobView? Job { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleQuery
{
    [Id(0)] public string? Kind { get; set; }
    [Id(1)] public string? State { get; set; }
    [Id(2)] public int? Limit { get; set; }
    [Id(3)] public string? Cursor { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleJobPage
{
    [Id(0)] public List<ScheduleJobView> Items { get; set; } = new();
    [Id(1)] public string? NextCursor { get; set; }
    [Id(2)] public bool HasMore { get; set; }
}

[GenerateSerializer]
public sealed class ScheduleStatus
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public long NowMs { get; set; }
    [Id(2)] public int JobsTotal { get; set; }
    [Id(3)] public int Active { get; set; }
    [Id(4)] public int Pending { get; set; }
    [Id(5)] public int Leased { get; set; }
    [Id(6)] public int Fired { get; set; }
    [Id(7)] public int Cancelled { get; set; }
    [Id(8)] public int DeadLetter { get; set; }
    [Id(9)] public long? NextDueAtMs { get; set; }
    [Id(10)] public bool PatrolRegistered { get; set; }
    [Id(11)] public int OutboxCount { get; set; }
    [Id(12)] public int OutboxBytes { get; set; }
    [Id(13)] public ulong OutboxGeneration { get; set; }
    [Id(14)] public long UpdatedAtMs { get; set; }
}

internal sealed class ScheduleEventDraft
{
    public string EventType { get; init; } = "";
    public string PayloadJson { get; init; } = "";
    public string? CommandId { get; init; }
}

public static class ScheduleEventCatalog
{
    public const string Created = "schedule.job.created";
    public const string Fired = "schedule.job.fired";
    public const string Cancelled = "schedule.job.cancelled";

    public static readonly string[] AllowedTypes = [Created, Fired, Cancelled];

    public static string CanonicalPayload(Dictionary<string, object?> payload)
    {
        var canonical = OutboxCanonicalizer.CanonicalizeObject(payload);
        if (Encoding.UTF8.GetByteCount(canonical) > ScheduleRules.MaxPayloadBytes) throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, "schedule payload exceeds 1024 UTF-8 bytes");
        return canonical;
    }

    public static string ValidatePayload(string eventType, string payloadJson)
    {
        if (Array.IndexOf(AllowedTypes, eventType) < 0) throw new OutboxContractException(OutboxErrorCodes.EventTypeUnregistered, $"schedule event type '{eventType}' is not registered");
        if (string.IsNullOrEmpty(payloadJson) || Encoding.UTF8.GetByteCount(payloadJson) > ScheduleRules.MaxPayloadBytes) throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, "schedule payload exceeds 1024 UTF-8 bytes");
        JsonDocument document;
        try { document = JsonDocument.Parse(payloadJson); }
        catch (JsonException ex) { throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "schedule payload is not valid JSON", inner: ex); }
        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "schedule payload must be an object");
            if (!string.Equals(OutboxCanonicalizer.Canonicalize(root), payloadJson, StringComparison.Ordinal)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "schedule payload is not canonical");
            var allowed = new HashSet<string>(["jobId", "kind", "dueAt", "firedAt", "result"], StringComparer.Ordinal);
            foreach (var property in root.EnumerateObject()) if (!allowed.Contains(property.Name)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"unexpected schedule payload property '{property.Name}'");
            foreach (var name in allowed) if (!root.TryGetProperty(name, out _)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"missing schedule payload property '{name}'");
            RequireString(root, "jobId", 1, ScheduleRules.MaxJobIdLength, false);
            RequireString(root, "kind", 1, 64, false);
            if (!root.TryGetProperty("kind", out var kindNode) || kindNode.ValueKind != JsonValueKind.String || !ScheduleJobKinds.IsValid(kindNode.GetString())) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "schedule payload kind is unsupported");
            RequireTimestamp(root, "dueAt", false);
            RequireTimestamp(root, "firedAt", true);
            RequireString(root, "result", 1, ScheduleRules.MaxErrorCodeLength, true);
        }
        return payloadJson;
    }

    private static void RequireString(JsonElement root, string name, int min, int max, bool nullable)
    {
        if (!root.TryGetProperty(name, out var value)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"missing property '{name}'");
        if (value.ValueKind == JsonValueKind.Null)
        {
            if (nullable) return;
            throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' cannot be null");
        }
        if (value.ValueKind != JsonValueKind.String) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' must be a string");
        var text = value.GetString() ?? "";
        var count = text.EnumerateRunes().Count();
        if (count < min || count > max) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' length is out of range");
    }

    private static void RequireTimestamp(JsonElement root, string name, bool nullable)
    {
        if (!root.TryGetProperty(name, out var value)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"missing property '{name}'");
        if (value.ValueKind == JsonValueKind.Null)
        {
            if (nullable) return;
            throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' cannot be null");
        }
        if (value.ValueKind != JsonValueKind.String || !DateTimeOffset.TryParse(value.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out _)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' must be an ISO timestamp");
    }
}

internal static class ScheduleEventPayloads
{
    public static string Iso(long ms) => DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    public static ScheduleEventDraft Created(ScheduleJobState job, long now) => Draft(ScheduleEventCatalog.Created, Payload(job.JobId, job.Kind, job.DueAtMs, null, null), null);
    public static ScheduleEventDraft Fired(ScheduleJobState job, long firedAtMs, string result, string? commandId = null) => Draft(ScheduleEventCatalog.Fired, Payload(job.JobId, job.Kind, job.DueAtMs, firedAtMs, result), commandId);
    public static ScheduleEventDraft Cancelled(ScheduleJobState job) => Draft(ScheduleEventCatalog.Cancelled, Payload(job.JobId, job.Kind, job.DueAtMs, null, ScheduleResultCodes.Cancelled), null);

    private static ScheduleEventDraft Draft(string type, string payload, string? commandId) => new() { EventType = type, PayloadJson = payload, CommandId = commandId };

    private static string Payload(string jobId, string kind, long dueAtMs, long? firedAtMs, string? result) => ScheduleEventCatalog.CanonicalPayload(new Dictionary<string, object?>
    {
        ["jobId"] = jobId,
        ["kind"] = kind,
        ["dueAt"] = Iso(dueAtMs),
        ["firedAt"] = firedAtMs.HasValue ? Iso(firedAtMs.Value) : null,
        ["result"] = result,
    });
}

internal static class ScheduleOutbox
{
    public static void Append(ScheduleState state, IReadOnlyList<ScheduleEventDraft> drafts, long now)
    {
        if (drafts.Count == 0) return;
        var maxEvents = Math.Clamp(ScheduleOutboxTestHooks.MaxEvents ?? ScheduleRules.MaxOutboxEvents, 1, ScheduleRules.MaxOutboxEventsHard);
        var maxBytes = Math.Clamp(ScheduleOutboxTestHooks.MaxBytes ?? ScheduleRules.MaxOutboxBytes, 1, ScheduleRules.MaxOutboxBytesHard);
        var nextSeq = state.NextLocalSeq < 1 ? 1 : state.NextLocalSeq;
        var sourceGrainKey = ScheduleKeys.ScheduleKey(state.TeamId);
        var streamId = ScheduleKeys.StreamId(state.TeamId);
        var events = new List<OutboxEnvelope>(drafts.Count);
        var addedBytes = 0;
        for (var i = 0; i < drafts.Count; i += 1)
        {
            var draft = drafts[i];
            var payload = ScheduleEventCatalog.ValidatePayload(draft.EventType, draft.PayloadJson);
            var envelope = new OutboxEnvelope
            {
                SourceGrainKey = sourceGrainKey,
                StreamId = streamId,
                LocalSeq = nextSeq + (ulong)i,
                EventId = "evt-" + Guid.NewGuid().ToString("N"),
                EventType = draft.EventType,
                TypeVersion = 1,
                OccurredAtMs = now,
                ActorSessionId = "system",
                ActorKind = "system",
                ActorMemberId = null,
                CommandId = draft.CommandId,
                PayloadJson = payload,
                PayloadHash = OutboxCanonicalizer.PayloadHash(payload),
            };
            ValidateEnvelope(envelope);
            var bytes = OutboxCanonicalizer.EnvelopeBytes(envelope);
            if (bytes > ScheduleRules.MaxEnvelopeBytes) throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, $"schedule envelope exceeds {ScheduleRules.MaxEnvelopeBytes} bytes");
            addedBytes += bytes;
            events.Add(envelope);
        }
        if ((long)state.Outbox.Count + events.Count > maxEvents || (long)state.OutboxBytes + addedBytes > maxBytes)
        {
            throw new OutboxContractException(OutboxErrorCodes.Backpressure, "schedule outbox backpressure", retryable: true,
                details: $"retryable=true;retryAfterMs=1000;limitEvents={maxEvents};limitBytes={maxBytes};currentEvents={state.Outbox.Count};currentBytes={state.OutboxBytes};neededEvents={events.Count};neededBytes={addedBytes}", retryAfterMs: 1000);
        }
        state.Outbox.AddRange(events);
        state.OutboxBytes += addedBytes;
        state.NextLocalSeq = nextSeq + (ulong)events.Count;
        state.OutboxGeneration += 1;
        state.UpdatedAtMs = now;
    }

    private static void ValidateEnvelope(OutboxEnvelope envelope)
    {
        if (string.IsNullOrWhiteSpace(envelope.SourceGrainKey) || envelope.SourceGrainKey.Length > 160) throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, "schedule source key invalid");
        if (string.IsNullOrWhiteSpace(envelope.StreamId) || envelope.StreamId.Length > 160) throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, "schedule stream id invalid");
        if (envelope.LocalSeq < 1 || envelope.OccurredAtMs < 0) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "schedule localSeq/occurredAt invalid");
        if (string.IsNullOrWhiteSpace(envelope.EventId) || envelope.EventId.Length is < 8 or > 64) throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, "schedule event id invalid");
        if (envelope.ActorKind != "system" || envelope.ActorSessionId != "system") throw new OutboxContractException(OutboxErrorCodes.ActorInvalid, "schedule events require the system actor");
        if (envelope.CommandId is { Length: > ScheduleRules.MaxCommandIdLength }) throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, "schedule command id too long");
        if (!string.Equals(envelope.PayloadHash, OutboxCanonicalizer.PayloadHash(envelope.PayloadJson), StringComparison.Ordinal)) throw new OutboxContractException(OutboxErrorCodes.PayloadHashMismatchProducer, "schedule payload hash mismatch");
    }
}
