using System.Globalization;
using System.Runtime.ExceptionServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Orleans;
using Orleans.Runtime;
using Orleans.Transactions.Abstractions;

namespace DshMossTeam.Platform;

[GenerateSerializer]
public sealed class OutboxEnvelope
{
    [Id(0)] public string SourceGrainKey { get; set; } = "";
    [Id(1)] public string StreamId { get; set; } = "";
    [Id(2)] public ulong LocalSeq { get; set; }
    [Id(3)] public string EventId { get; set; } = "";
    [Id(4)] public string EventType { get; set; } = "";
    [Id(5)] public int TypeVersion { get; set; } = 1;
    [Id(6)] public long OccurredAtMs { get; set; }
    [Id(7)] public string ActorSessionId { get; set; } = "system";
    [Id(8)] public string ActorKind { get; set; } = "system";
    [Id(9)] public string? ActorMemberId { get; set; }
    [Id(10)] public string? CommandId { get; set; }
    [Id(11)] public string PayloadJson { get; set; } = "{}";
    [Id(12)] public string PayloadHash { get; set; } = "";
}

[GenerateSerializer]
public sealed class OutboxBatch
{
    [Id(0)] public string BatchId { get; set; } = "";
    [Id(1)] public string SourceGrainKey { get; set; } = "";
    [Id(2)] public string StreamId { get; set; } = "";
    [Id(3)] public ulong Generation { get; set; }
    [Id(4)] public string LeaseId { get; set; } = "";
    [Id(5)] public bool IsEmpty { get; set; }
    [Id(6)] public List<OutboxEnvelope> Entries { get; set; } = new();
    [Id(7)] public int ByteCount { get; set; }
}

[GenerateSerializer]
public sealed class OutboxDeliveryReceipt
{
    [Id(0)] public string EventId { get; set; } = "";
    [Id(1)] public ulong LocalSeq { get; set; }
    [Id(2)] public long FeedSeq { get; set; }
    [Id(3)] public string PayloadHash { get; set; } = "";
    [Id(4)] public bool AlreadyExisted { get; set; }
}

[GenerateSerializer]
public sealed class OutboxAckResult
{
    [Id(0)] public string Status { get; set; } = "acked";
    [Id(1)] public string BatchId { get; set; } = "";
    [Id(2)] public ulong AckedGeneration { get; set; }
    [Id(3)] public ulong AckedThroughLocalSeq { get; set; }
    [Id(4)] public int AckedCount { get; set; }
    [Id(5)] public int RemainingCount { get; set; }
    [Id(6)] public bool OutboxEmpty { get; set; }
}

[GenerateSerializer]
public sealed class OutboxDirectoryEntry
{
    [Id(0)] public string SourceGrainKey { get; set; } = "";
    [Id(1)] public string StreamId { get; set; } = "";
    [Id(2)] public string TeamId { get; set; } = "";
    [Id(3)] public long RegisteredAtMs { get; set; }
    [Id(4)] public long UpdatedAtMs { get; set; }
    [Id(5)] public string Hint { get; set; } = "pending";
    [Id(6)] public ulong? LastSeenLocalSeq { get; set; }
    [Id(7)] public string? LeaseId { get; set; }
    [Id(8)] public long? LeaseUntilMs { get; set; }
}

[GenerateSerializer]
public sealed class AckedOutboxEntry
{
    [Id(0)] public string EventId { get; set; } = "";
    [Id(1)] public ulong LocalSeq { get; set; }
    [Id(2)] public string PayloadHash { get; set; } = "";
}

[GenerateSerializer]
public sealed class AckedOutboxBatch
{
    [Id(0)] public string BatchId { get; set; } = "";
    [Id(1)] public ulong Generation { get; set; }
    [Id(2)] public List<AckedOutboxEntry> Entries { get; set; } = new();
    [Id(3)] public long AckedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class OutboxSourceCommittedSnapshot
{
    [Id(0)] public string SourceGrainKey { get; set; } = "";
    [Id(1)] public string StreamId { get; set; } = "";
    [Id(2)] public ulong Generation { get; set; }
    [Id(3)] public int OutboxBytes { get; set; }
    [Id(4)] public ulong NextLocalSeq { get; set; }
    [Id(5)] public ulong LastAckedBatchGeneration { get; set; }
    [Id(6)] public List<OutboxEnvelope> Entries { get; set; } = new();
    [Id(7)] public List<AckedOutboxBatch> RecentAckedBatches { get; set; } = new();
}

public interface IOutboxSource : IGrainWithStringKey
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null);
}

public interface IOutboxDirectory : IGrainWithStringKey
{
    Task EnsureRegisteredAsync(string sourceGrainKey, string streamId);
    Task UnregisterBestEffortAsync(string sourceGrainKey, string streamId);
    Task<List<OutboxDirectoryEntry>> ScanAsync(int maxEntries);
}

public interface IOutboxCommittedReader
{
    Task<OutboxSourceCommittedSnapshot?> ReadAsync(string sourceGrainKey);
}

public sealed class OutboxCommittedReaderRegistry
{
    public IOutboxCommittedReader? Reader { get; set; }
}

public sealed class OutboxDirectoryTestHooks
{
    public static Func<string, string, Task>? BeforeEnsure { get; set; }
}

[GenerateSerializer]
public sealed class OutboxContractException : Exception
{
    [Id(0)] public string Code { get; set; } = "";
    [Id(1)] public bool Retryable { get; set; }
    [Id(2)] public string? Details { get; set; }
    [Id(3)] public int? RetryAfterMs { get; set; }

    public OutboxContractException() { }

    public OutboxContractException(string code, string message, bool retryable = false, string? details = null, int? retryAfterMs = null, Exception? inner = null) : base(message, inner)
    {
        Code = code;
        Retryable = retryable;
        Details = details;
        RetryAfterMs = retryAfterMs;
    }
}

public static class OutboxErrorCodes
{
    public const string Backpressure = "outbox_backpressure";
    public const string EventTooLarge = "outbox_event_too_large";
    public const string SnapshotInvalidRequest = "outbox_snapshot_invalid_request";
    public const string BatchTooLarge = "outbox_batch_too_large";
    public const string SnapshotRebuilding = "snapshot_rebuilding";
    public const string SnapshotGenerationInvalid = "snapshot_generation_invalid";
    public const string StaleBatch = "stale_batch";
    public const string InvalidBatch = "invalid_batch";
    public const string ReceiptsRequired = "ack_receipts_required";
    public const string BatchIncomplete = "ack_batch_incomplete";
    public const string PayloadHashMismatch = "ack_payload_hash_mismatch";
    public const string PrefixMismatch = "outbox_prefix_mismatch";
    public const string AckGap = "ack_gap";
    public const string UnknownEntry = "ack_unknown_entry";
    public const string LeaseMismatch = "outbox_lease_mismatch";
    public const string EventTypeUnregistered = "event_type_unregistered";
    public const string EventTypeVersionUnsupported = "event_type_version_unsupported";
    public const string PayloadNotCanonical = "outbox_payload_not_canonical";
    public const string PayloadHashMismatchProducer = "outbox_payload_hash_mismatch";
    public const string ActorInvalid = "outbox_actor_invalid";
    public const string OutboxCorrupt = "outbox_corrupt";
    public const string OutboxUninitialized = "outbox_uninitialized";
    public const string DirectoryInvalidRequest = "outbox_directory_invalid_request";
}

public static class OutboxContractErrors
{
    public static OutboxContractException? Find(Exception? exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is OutboxContractException contract) return contract;
        }
        return null;
    }
}

public sealed class OutboxContractExceptionOutgoingFilter : IOutgoingGrainCallFilter
{
    public async Task Invoke(IOutgoingGrainCallContext context)
    {
        try { await context.Invoke().ConfigureAwait(true); }
        catch (Exception ex)
        {
            var contract = OutboxContractErrors.Find(ex);
            if (contract is not null && !ReferenceEquals(contract, ex)) ExceptionDispatchInfo.Capture(contract).Throw();
            throw;
        }
    }
}

public static class OutboxCanonicalizer
{
    private static readonly UTF8Encoding Utf8 = new(false);

    public static string Canonicalize(JsonElement element)
    {
        var sb = new StringBuilder();
        WriteElement(sb, element);
        return sb.ToString();
    }

    public static string Canonicalize(JsonNode? node)
    {
        if (node is null) return "null";
        using var document = JsonDocument.Parse(node.ToJsonString());
        return Canonicalize(document.RootElement);
    }

    public static string CanonicalizeObject(object? value)
    {
        if (value is null) return "null";
        using var document = JsonDocument.Parse(JsonSerializer.Serialize(value));
        return Canonicalize(document.RootElement);
    }

    public static string PayloadHash(string payloadJson)
    {
        var bytes = Utf8.GetBytes(payloadJson);
        return Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    }

    public static string Sha256Hex(string text) => Convert.ToHexString(SHA256.HashData(Utf8.GetBytes(text))).ToLowerInvariant();

    public static int Utf8ByteCount(string? value) => string.IsNullOrEmpty(value) ? 0 : Utf8.GetByteCount(value);

    public static int EnvelopeBytes(OutboxEnvelope envelope) => Utf8.GetByteCount(CanonicalEnvelope(envelope));

    public static string CanonicalEnvelope(OutboxEnvelope envelope)
    {
        var fields = new SortedDictionary<string, object?>(StringComparer.Ordinal)
        {
            ["actorKind"] = envelope.ActorKind,
            ["actorMemberId"] = envelope.ActorMemberId,
            ["actorSessionId"] = envelope.ActorSessionId,
            ["commandId"] = envelope.CommandId,
            ["eventId"] = envelope.EventId,
            ["eventType"] = envelope.EventType,
            ["localSeq"] = envelope.LocalSeq,
            ["occurredAtMs"] = envelope.OccurredAtMs,
            ["payloadHash"] = envelope.PayloadHash,
            ["payloadJson"] = envelope.PayloadJson,
            ["sourceGrainKey"] = envelope.SourceGrainKey,
            ["streamId"] = envelope.StreamId,
            ["typeVersion"] = envelope.TypeVersion,
        };
        var sb = new StringBuilder();
        sb.Append('{');
        var first = true;
        foreach (var pair in fields)
        {
            if (!first) sb.Append(',');
            first = false;
            WriteString(sb, pair.Key);
            sb.Append(':');
            WritePrimitive(sb, pair.Value);
        }
        sb.Append('}');
        return sb.ToString();
    }

    private static void WriteElement(StringBuilder sb, JsonElement element)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
                var props = new List<JsonProperty>();
                var names = new HashSet<string>(StringComparer.Ordinal);
                foreach (var property in element.EnumerateObject())
                {
                    if (!names.Add(property.Name)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"duplicate object key '{property.Name}'");
                    props.Add(property);
                }
                props.Sort((a, b) => string.CompareOrdinal(a.Name, b.Name));
                sb.Append('{');
                for (var i = 0; i < props.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    WriteString(sb, props[i].Name);
                    sb.Append(':');
                    WriteElement(sb, props[i].Value);
                }
                sb.Append('}');
                break;
            case JsonValueKind.Array:
                sb.Append('[');
                var index = 0;
                foreach (var item in element.EnumerateArray())
                {
                    if (index++ > 0) sb.Append(',');
                    WriteElement(sb, item);
                }
                sb.Append(']');
                break;
            case JsonValueKind.String:
                WriteString(sb, element.GetString() ?? "");
                break;
            case JsonValueKind.Number:
                if (!element.TryGetInt64(out var integer)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "payload numbers must be int64");
                sb.Append(integer.ToString(CultureInfo.InvariantCulture));
                break;
            case JsonValueKind.True:
                sb.Append("true");
                break;
            case JsonValueKind.False:
                sb.Append("false");
                break;
            case JsonValueKind.Null:
                sb.Append("null");
                break;
            default:
                throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "unsupported JSON value");
        }
    }

    private static void WritePrimitive(StringBuilder sb, object? value)
    {
        switch (value)
        {
            case null: sb.Append("null"); break;
            case string text: WriteString(sb, text); break;
            case bool flag: sb.Append(flag ? "true" : "false"); break;
            case int i: sb.Append(i.ToString(CultureInfo.InvariantCulture)); break;
            case long l: sb.Append(l.ToString(CultureInfo.InvariantCulture)); break;
            case ulong ul: sb.Append(ul.ToString(CultureInfo.InvariantCulture)); break;
            default: throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "unsupported canonical primitive");
        }
    }

    private static void WriteString(StringBuilder sb, string value)
    {
        sb.Append('"');
        foreach (var ch in value)
        {
            switch (ch)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\t': sb.Append("\\t"); break;
                case '\n': sb.Append("\\n"); break;
                case '\f': sb.Append("\\f"); break;
                case '\r': sb.Append("\\r"); break;
                default:
                    if (ch < 0x20) sb.Append("\\u00").Append(((int)ch).ToString("X2", CultureInfo.InvariantCulture));
                    else sb.Append(ch);
                    break;
            }
        }
        sb.Append('"');
    }
}
