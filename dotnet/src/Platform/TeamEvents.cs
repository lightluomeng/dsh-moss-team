using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Orleans;
using Orleans.Concurrency;
using Orleans.Runtime;

namespace DshMossTeam.Platform;

public static class TeamEventErrorCodes
{
    public const string SchemaInvalid = "event_schema_invalid";
    public const string EventConflict = "event_conflict";
    public const string SourceSeqGap = "source_seq_gap";
    public const string AppendUncommitted = "ingest_append_uncommitted";
    public const string ProofFailed = "ingest_proof_failed";
    public const string ProofFull = "ingest_proof_full";
    public const string LedgerFailed = "ingest_ledger_failed";
    public const string HighWaterFailed = "ingest_highwater_failed";
    public const string RegistryUnavailable = "event_registry_unavailable";
    public const string FeedCorrupt = "feed_corrupt";
    public const string WaiterLimit = "waiter_limit_exceeded";
    public const string RetentionFailed = "retention_failed";
    public const string RetentionCapacityExceeded = "retention_capacity_exceeded";
    public const string InvalidRetention = "invalid_retention";
    public const string RetentionCompacted = "retention_compacted";
}

public static class TeamEventLimits
{
    public const int MaxBatchEvents = 2048;
    public const int ProofWindow = 2048;
    public const int ProofHotLimit = 1536;
    public const int SegmentCapacity = 512;
    public const int MaxReadLimit = 256;
    public const int MaxWaitMs = 30000;
    public const int MaxWaiters = 256;
    public const int MaxEventIdLength = 64;
    public const int MaxPayloadBytes = 1024;
    public const int MaxEnvelopeBytes = 4096;
    public const int DefaultRetentionMaxSegments = 32;
    public const long DefaultRetentionMaxTotalBytes = 24L * 1024 * 1024;
    public const long DefaultRetentionMaxAgeMs = 7L * 24 * 60 * 60 * 1000;
    public const int DefaultRetentionMaxProofs = 16384;
    public const int DefaultRetentionMaxCompactedRanges = 128;
}

public static class TeamEventFeedTestHooks
{
    public static Func<string, Exception?>? BeforeStage { get; set; }
    public static Action<TeamEventFeedState>? AfterClone { get; set; }
}

[GenerateSerializer]
public sealed class TeamEventActor
{
    [Id(0)] public string Kind { get; set; } = "system";
    [Id(1)] public string SessionId { get; set; } = "system";
    [Id(2)] public string? MemberId { get; set; }
    [Id(3)] public string? DisplayName { get; set; }
}

[GenerateSerializer]
public sealed class TeamEventRecord
{
    [Id(0)] public long FeedSeq { get; set; }
    [Id(1)] public string EventId { get; set; } = "";
    [Id(2)] public string EventType { get; set; } = "";
    [Id(3)] public int TypeVersion { get; set; } = 1;
    [Id(4)] public long OccurredAtMs { get; set; }
    [Id(5)] public string SourceGrainKey { get; set; } = "";
    [Id(6)] public string StreamId { get; set; } = "";
    [Id(7)] public ulong LocalSeq { get; set; }
    [Id(8)] public TeamEventActor Actor { get; set; } = new();
    [Id(9)] public string? CommandId { get; set; }
    [Id(10)] public string PayloadJson { get; set; } = "{}";
    [Id(11)] public string PayloadHash { get; set; } = "";
    [Id(12)] public bool PanelVisible { get; set; }
    [Id(13)] public string Category { get; set; } = "";
    [Id(14)] public string? AggregateType { get; set; }
    [Id(15)] public string? AggregateId { get; set; }
    [Id(16)] public long IngestedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class TeamEventIngestRequest
{
    [Id(0)] public string BatchId { get; set; } = "";
    [Id(1)] public string SourceGrainKey { get; set; } = "";
    [Id(2)] public string StreamId { get; set; } = "";
    [Id(3)] public List<OutboxEnvelope> Entries { get; set; } = new();
    [Id(4)] public long? NowMs { get; set; }
}

[GenerateSerializer]
public sealed class TeamEventIngestResult
{
    [Id(0)] public bool Accepted { get; set; }
    [Id(1)] public bool Replayed { get; set; }
    [Id(2)] public string? ErrorCode { get; set; }
    [Id(3)] public bool Retryable { get; set; }
    [Id(4)] public int? RetryAfterMs { get; set; }
    [Id(5)] public List<OutboxDeliveryReceipt> Receipts { get; set; } = new();
    [Id(6)] public long ThroughFeedSeq { get; set; }
}

[GenerateSerializer]
public sealed class TeamEventFeedStatus
{
    [Id(0)] public string Incarnation { get; set; } = "";
    [Id(1)] public long FeedSeq { get; set; }
    [Id(2)] public long CommittedFeedSeq { get; set; }
    [Id(3)] public long PublishedViewRev { get; set; }
    [Id(4)] public int EventCount { get; set; }
    [Id(5)] public int SegmentCount { get; set; }
    [Id(6)] public string? ActiveSegmentId { get; set; }
    [Id(7)] public int ProofCount { get; set; }
    [Id(8)] public int ProofSpillCount { get; set; }
    [Id(9)] public int ArchiveIndexCount { get; set; }
    [Id(10)] public long RetentionFloorSeq { get; set; } = 1;
    [Id(11)] public long CompactedThroughFeedSeq { get; set; }
    [Id(12)] public long RetainedBytes { get; set; }
    [Id(13)] public long CompactionCount { get; set; }
    [Id(14)] public long LastRetentionAtMs { get; set; }
    [Id(15)] public int CompactedRangeCount { get; set; }
    [Id(16)] public bool CapacityExceeded { get; set; }
    [Id(17)] public int ActiveWaiterCount { get; set; }
    [Id(18)] public long? MinWaiterSinceFeedSeq { get; set; }
}

[GenerateSerializer]
public sealed class TeamEventRetentionPolicy
{
    [Id(0)] public int MaxSegments { get; set; } = TeamEventLimits.DefaultRetentionMaxSegments;
    [Id(1)] public long MaxTotalBytes { get; set; } = TeamEventLimits.DefaultRetentionMaxTotalBytes;
    [Id(2)] public long MaxAgeMs { get; set; } = TeamEventLimits.DefaultRetentionMaxAgeMs;
    [Id(3)] public int MaxProofs { get; set; } = TeamEventLimits.DefaultRetentionMaxProofs;
    [Id(4)] public long MinRetainFeedSeq { get; set; }
    [Id(5)] public int MaxCompactedRanges { get; set; } = TeamEventLimits.DefaultRetentionMaxCompactedRanges;
}

[GenerateSerializer]
public sealed class TeamEventRetentionRequest
{
    [Id(0)] public TeamEventRetentionPolicy? Policy { get; set; }
    [Id(1)] public long? SafeWatermarkFeedSeq { get; set; }
    [Id(2)] public long? MinRetainFeedSeq { get; set; }
    [Id(3)] public long? NowMs { get; set; }
    [Id(4)] public bool DryRun { get; set; }
    [Id(5)] public List<string> ProtectedBatchIds { get; set; } = new();
}

[GenerateSerializer]
public sealed class TeamEventRetentionResult
{
    [Id(0)] public string Incarnation { get; set; } = "";
    [Id(1)] public long FeedSeq { get; set; }
    [Id(2)] public long RetentionFloorSeq { get; set; } = 1;
    [Id(3)] public long CompactedThroughFeedSeq { get; set; }
    [Id(4)] public long? SafeWatermarkUsed { get; set; }
    [Id(5)] public int RemovedSegments { get; set; }
    [Id(6)] public int RemovedEvents { get; set; }
    [Id(7)] public int RemovedProofs { get; set; }
    [Id(8)] public int RemovedArchiveEntries { get; set; }
    [Id(9)] public int RemovedProcessedBatches { get; set; }
    [Id(10)] public int RetainedSegments { get; set; }
    [Id(11)] public int RetainedEvents { get; set; }
    [Id(12)] public int RetainedProofs { get; set; }
    [Id(13)] public long RetainedBytes { get; set; }
    [Id(14)] public int CompactedRanges { get; set; }
    [Id(15)] public bool CapacityExceeded { get; set; }
    [Id(16)] public bool BlockedByWatermark { get; set; }
    [Id(17)] public bool DryRun { get; set; }
    [Id(18)] public bool Idempotent { get; set; }
    [Id(19)] public string Reason { get; set; } = "";
}

[GenerateSerializer]
public sealed class TeamEventCompactedRange
{
    [Id(0)] public string SegmentId { get; set; } = "";
    [Id(1)] public long FirstFeedSeq { get; set; }
    [Id(2)] public long LastFeedSeq { get; set; }
    [Id(3)] public int EventCount { get; set; }
    [Id(4)] public string Sha256 { get; set; } = "";
}

[GenerateSerializer]
public sealed class TeamEventWaitRequest
{
    [Id(0)] public string? Incarnation { get; set; }
    [Id(1)] public long? SinceFeedSeq { get; set; }
    [Id(2)] public int WaitMs { get; set; }
    [Id(3)] public int Limit { get; set; } = 64;
    [Id(4)] public string? WaiterId { get; set; }
}

[GenerateSerializer]
public sealed class TeamEventWaitResult
{
    [Id(0)] public string Incarnation { get; set; } = "";
    [Id(1)] public long Rev { get; set; }
    [Id(2)] public long FromFeedSeq { get; set; }
    [Id(3)] public long ToFeedSeq { get; set; }
    [Id(4)] public List<TeamEventRecord> Events { get; set; } = new();
    [Id(5)] public bool HasMore { get; set; }
    [Id(6)] public bool FullSnapshotRequired { get; set; }
    [Id(7)] public string? SnapshotRequiredReason { get; set; }
    [Id(8)] public string? NextCursor { get; set; }
    [Id(9)] public string? WaiterId { get; set; }
    [Id(10)] public bool TimedOut { get; set; }
    [Id(11)] public bool Canceled { get; set; }
    [Id(12)] public string? ErrorCode { get; set; }
}

[GenerateSerializer]
public sealed class TeamEventSegmentState
{
    [Id(0)] public string SegmentId { get; set; } = "";
    [Id(1)] public bool Sealed { get; set; }
    [Id(2)] public long FirstFeedSeq { get; set; }
    [Id(3)] public long LastFeedSeq { get; set; }
    [Id(4)] public List<TeamEventRecord> Events { get; set; } = new();
}

[GenerateSerializer]
public sealed class TeamEventSegmentView
{
    [Id(0)] public string SegmentId { get; set; } = "";
    [Id(1)] public bool Sealed { get; set; }
    [Id(2)] public long FirstFeedSeq { get; set; }
    [Id(3)] public long LastFeedSeq { get; set; }
    [Id(4)] public List<TeamEventRecord> Events { get; set; } = new();
}

[GenerateSerializer]
public sealed class EventProofRecord
{
    [Id(0)] public string EventId { get; set; } = "";
    [Id(1)] public string SourceGrainKey { get; set; } = "";
    [Id(2)] public string StreamId { get; set; } = "";
    [Id(3)] public ulong LocalSeq { get; set; }
    [Id(4)] public string PayloadHash { get; set; } = "";
    [Id(5)] public long FeedSeq { get; set; }
    [Id(6)] public string SegmentId { get; set; } = "";
    [Id(7)] public string ProofKind { get; set; } = "hot";
    [Id(8)] public string? ArchiveRef { get; set; }
    [Id(9)] public bool Spilled { get; set; }
}

[GenerateSerializer]
public sealed class ArchiveEventIndexEntry
{
    [Id(0)] public string Key { get; set; } = "";
    [Id(1)] public long FeedSeq { get; set; }
    [Id(2)] public string SegmentId { get; set; } = "";
    [Id(3)] public string? ArchiveRef { get; set; }
    [Id(4)] public string ProofKind { get; set; } = "hot";
}

[GenerateSerializer]
public sealed class ProcessedEventBatch
{
    [Id(0)] public string BatchId { get; set; } = "";
    [Id(1)] public string Fingerprint { get; set; } = "";
    [Id(2)] public List<OutboxDeliveryReceipt> Receipts { get; set; } = new();
    [Id(3)] public long ThroughFeedSeq { get; set; }
}

[GenerateSerializer]
public sealed class TeamEventSegmentManifest
{
    [Id(0)] public string SegmentId { get; set; } = "";
    [Id(1)] public bool Sealed { get; set; }
    [Id(2)] public long FirstFeedSeq { get; set; }
    [Id(3)] public long LastFeedSeq { get; set; }
    [Id(4)] public int Count { get; set; }
    [Id(5)] public string Sha256 { get; set; } = "";
}

[GenerateSerializer]
public sealed class TeamEventFeedBackupInfo
{
    [Id(0)] public string Incarnation { get; set; } = "";
    [Id(1)] public long FeedSeq { get; set; }
    [Id(2)] public long PublishedViewRev { get; set; }
    [Id(3)] public int EventCount { get; set; }
    [Id(4)] public int ProofCount { get; set; }
    [Id(5)] public int ProofSpillCount { get; set; }
    [Id(6)] public int ArchiveIndexCount { get; set; }
    [Id(7)] public List<TeamEventSegmentManifest> Segments { get; set; } = new();
    [Id(8)] public string StateSha256 { get; set; } = "";
    [Id(9)] public long RetentionFloorSeq { get; set; } = 1;
    [Id(10)] public long CompactedThroughFeedSeq { get; set; }
    [Id(11)] public long RetainedBytes { get; set; }
    [Id(12)] public List<TeamEventCompactedRange> CompactedRanges { get; set; } = new();
}

[GenerateSerializer]
public sealed class TeamEventFeedState
{
    [Id(0)] public string Incarnation { get; set; } = "";
    [Id(1)] public long FeedSeq { get; set; }
    [Id(2)] public long PublishedViewRev { get; set; }
    [Id(3)] public int NextSegmentOrdinal { get; set; } = 1;
    [Id(4)] public string? ActiveSegmentId { get; set; }
    [Id(5)] public List<TeamEventSegmentState> Segments { get; set; } = new();
    [Id(6)] public Dictionary<string, ProcessedEventBatch> ProcessedBatches { get; set; } = new(StringComparer.Ordinal);
    [Id(7)] public Dictionary<string, ulong> LastSeqByStream { get; set; } = new(StringComparer.Ordinal);
    [Id(8)] public Dictionary<string, EventProofRecord> ProofByEventId { get; set; } = new(StringComparer.Ordinal);
    [Id(9)] public Dictionary<string, EventProofRecord> ProofByStreamSeq { get; set; } = new(StringComparer.Ordinal);
    [Id(10)] public List<EventProofRecord> HotProofs { get; set; } = new();
    [Id(11)] public List<EventProofRecord> SpilledProofs { get; set; } = new();
    [Id(12)] public Dictionary<string, ArchiveEventIndexEntry> ArchiveIndex { get; set; } = new(StringComparer.Ordinal);
    [Id(13)] public TeamEventRetentionPolicy? RetentionPolicy { get; set; }
    [Id(14)] public long RetentionFloorSeq { get; set; } = 1;
    [Id(15)] public long CompactedThroughFeedSeq { get; set; }
    [Id(16)] public List<TeamEventCompactedRange> CompactedRanges { get; set; } = new();
    [Id(17)] public long CompactionCount { get; set; }
    [Id(18)] public long LastRetentionAtMs { get; set; }
    [Id(19)] public int LastRetentionRemovedEvents { get; set; }
    [Id(20)] public int LastRetentionRemovedProofs { get; set; }
    [Id(21)] public bool CapacityExceeded { get; set; }
}

public interface ITeamEventFeedGrain : IGrainWithStringKey
{
    Task<TeamEventIngestResult> IngestBatchAsync(TeamEventIngestRequest request);
    Task<TeamEventFeedStatus> GetStatusAsync();
    Task<List<TeamEventRecord>> ReadEventsAsync(long afterFeedSeq, int limit);
    Task<TeamEventWaitResult> WaitForEventsAsync(TeamEventWaitRequest request);
    Task<bool> CancelWaitAsync(string waiterId);
    Task<TeamEventSegmentView?> GetSegmentAsync(string segmentId);
    Task<TeamEventFeedBackupInfo> GetBackupInventoryAsync();
    Task<TeamEventFeedBackupInfo> SealActiveSegmentAsync();
    Task<bool> RebuildArchiveIndexAsync();
    Task<bool> RebuildStateFromProofsAsync();
    Task<TeamEventRetentionPolicy> GetRetentionPolicyAsync();
    Task<TeamEventRetentionPolicy> ConfigureRetentionAsync(TeamEventRetentionPolicy policy);
    Task<TeamEventRetentionResult> EnforceRetentionAsync(TeamEventRetentionRequest request);
}

public sealed class RegisteredTeamEvent
{
    public string Type { get; init; } = "";
    public int TypeVersion { get; init; }
    public bool Writable { get; init; }
    public bool PanelVisible { get; init; }
    public string Category { get; init; } = "";
    public string? AggregateType { get; init; }
    public string? StreamTemplate { get; init; }
    public string PayloadSchemaPath { get; init; } = "";
    public JsonElement Schema { get; init; }
}

internal sealed class TeamEventRegistry
{
    private static readonly Lazy<TeamEventRegistry> Instance = new(Load);
    public Dictionary<string, RegisteredTeamEvent> Events { get; }

    private TeamEventRegistry(Dictionary<string, RegisteredTeamEvent> events) { Events = events; }

    public static TeamEventRegistry Current => Instance.Value;

    public bool TryGet(string type, out RegisteredTeamEvent registration) => Events.TryGetValue(type, out registration!);

    private static TeamEventRegistry Load()
    {
        var assembly = typeof(TeamEventRegistry).Assembly;
        using (var embedded = assembly.GetManifestResourceStream("DshMossTeam.Events.registry.json"))
        {
            if (embedded is not null)
            {
                return LoadCore(embedded, schemaPath =>
                {
                    var name = "DshMossTeam.Events.payloads." + Path.GetFileName(schemaPath);
                    return assembly.GetManifestResourceStream(name);
                });
            }
        }
        var path = FindRegistry();
        if (path is null) throw new OutboxContractException(TeamEventErrorCodes.RegistryUnavailable, "contracts/events/v1/registry.json not found");
        var root = Path.GetDirectoryName(path)!;
        using var stream = File.OpenRead(path);
        return LoadCore(stream, schemaPath =>
        {
            var schemaFile = Path.Combine(root, schemaPath);
            return File.Exists(schemaFile) ? File.OpenRead(schemaFile) : null;
        });
    }

    private static TeamEventRegistry LoadCore(Stream registryStream, Func<string, Stream?> openSchema)
    {
        using var doc = JsonDocument.Parse(registryStream);
        var events = new Dictionary<string, RegisteredTeamEvent>(StringComparer.Ordinal);
        foreach (var item in doc.RootElement.GetProperty("events").EnumerateArray())
        {
            var type = item.GetProperty("type").GetString() ?? "";
            var version = item.TryGetProperty("typeVersion", out var versionElement) ? versionElement.GetInt32() : 1;
            if (version != 1 || string.IsNullOrEmpty(type)) continue;
            var schemaPath = item.GetProperty("payloadSchema").GetString() ?? "";
            using var schemaStream = openSchema(schemaPath);
            if (schemaStream is null) continue;
            using var schemaDoc = JsonDocument.Parse(schemaStream);
            events[type] = new RegisteredTeamEvent
            {
                Type = type,
                TypeVersion = version,
                Writable = item.TryGetProperty("writable", out var w) ? w.GetBoolean() : true,
                PanelVisible = item.TryGetProperty("panelVisible", out var p) && p.GetBoolean(),
                Category = item.TryGetProperty("category", out var c) ? c.GetString() ?? "" : "",
                AggregateType = item.TryGetProperty("aggregateType", out var a) ? a.GetString() : null,
                StreamTemplate = item.TryGetProperty("streamTemplate", out var s) ? s.GetString() : null,
                PayloadSchemaPath = schemaPath,
                Schema = schemaDoc.RootElement.Clone(),
            };
        }
        return new TeamEventRegistry(events);
    }

    private static string? FindRegistry()
    {
        var env = Environment.GetEnvironmentVariable("DSH_MOSS_EVENTS_REGISTRY");
        if (!string.IsNullOrWhiteSpace(env) && File.Exists(env)) return env;
        foreach (var start in new[] { AppContext.BaseDirectory, Directory.GetCurrentDirectory() })
        {
            var dir = new DirectoryInfo(start);
            while (dir is not null)
            {
                var candidate = Path.Combine(dir.FullName, "contracts", "events", "v1", "registry.json");
                if (File.Exists(candidate)) return candidate;
                dir = dir.Parent;
            }
        }
        return null;
    }
}

internal static class TeamEventSchemaValidator
{
    public static void Validate(JsonElement value, JsonElement schema, string path)
    {
        if (schema.TryGetProperty("anyOf", out var anyOf))
        {
            var matched = false;
            foreach (var option in anyOf.EnumerateArray())
            {
                try { Validate(value, option, path); matched = true; break; }
                catch (OutboxContractException) { }
            }
            if (!matched) throw Invalid($"{path}: anyOf mismatch");
            return;
        }
        if (schema.TryGetProperty("type", out var typeElement))
        {
            var types = typeElement.ValueKind == JsonValueKind.Array
                ? typeElement.EnumerateArray().Select(t => t.GetString() ?? "").ToArray()
                : new[] { typeElement.GetString() ?? "" };
            if (!types.Any(t => MatchesType(value, t))) throw Invalid($"{path}: expected type {string.Join('|', types)}, got {value.ValueKind}");
        }
        if (schema.TryGetProperty("const", out var constant) && value.GetRawText() != constant.GetRawText()) throw Invalid($"{path}: const mismatch");
        if (schema.TryGetProperty("enum", out var enumValues) && !enumValues.EnumerateArray().Any(v => v.GetRawText() == value.GetRawText())) throw Invalid($"{path}: enum mismatch");
        if (value.ValueKind == JsonValueKind.String)
        {
            var text = value.GetString() ?? "";
            if (schema.TryGetProperty("minLength", out var minLength) && text.Length < minLength.GetInt32()) throw Invalid($"{path}: shorter than minLength");
            if (schema.TryGetProperty("maxLength", out var maxLength) && BoardTaskValidation.CountRunes(text) > maxLength.GetInt32()) throw Invalid($"{path}: longer than maxLength");
            if (schema.TryGetProperty("pattern", out var pattern) && !Regex.IsMatch(text, pattern.GetString() ?? "")) throw Invalid($"{path}: pattern mismatch");
        }
        if (value.ValueKind == JsonValueKind.Number)
        {
            if (!value.TryGetInt64(out var number)) throw Invalid($"{path}: non-integer number");
            if (schema.TryGetProperty("minimum", out var minimum) && number < minimum.GetInt64()) throw Invalid($"{path}: below minimum");
            if (schema.TryGetProperty("maximum", out var maximum) && number > maximum.GetInt64()) throw Invalid($"{path}: above maximum");
        }
        if (value.ValueKind == JsonValueKind.Object)
        {
            var properties = schema.TryGetProperty("properties", out var props) ? props : default;
            if (schema.TryGetProperty("required", out var required))
            {
                foreach (var name in required.EnumerateArray().Select(e => e.GetString() ?? ""))
                {
                    if (!value.TryGetProperty(name, out _)) throw Invalid($"{path}: missing required property '{name}'");
                }
            }
            foreach (var property in value.EnumerateObject())
            {
                if (properties.ValueKind == JsonValueKind.Object && properties.TryGetProperty(property.Name, out var propertySchema)) Validate(property.Value, propertySchema, $"{path}.{property.Name}");
                else if (schema.TryGetProperty("additionalProperties", out var additional) && additional.ValueKind == JsonValueKind.False) throw Invalid($"{path}: unexpected property '{property.Name}'");
            }
        }
        if (value.ValueKind == JsonValueKind.Array)
        {
            if (schema.TryGetProperty("items", out var itemSchema))
            {
                var index = 0;
                foreach (var item in value.EnumerateArray()) Validate(item, itemSchema, $"{path}[{index++}]");
            }
        }
    }

    private static bool MatchesType(JsonElement value, string type) => type switch
    {
        "null" => value.ValueKind == JsonValueKind.Null,
        "string" => value.ValueKind == JsonValueKind.String,
        "boolean" => value.ValueKind is JsonValueKind.True or JsonValueKind.False,
        "number" => value.ValueKind == JsonValueKind.Number,
        "integer" => value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out _),
        "object" => value.ValueKind == JsonValueKind.Object,
        "array" => value.ValueKind == JsonValueKind.Array,
        _ => false,
    };

    private static OutboxContractException Invalid(string message) => new(TeamEventErrorCodes.SchemaInvalid, message);
}

internal static class TeamEventValidation
{
    public static void ValidateEnvelope(OutboxEnvelope e)
    {
        if (e is null) throw Invalid(OutboxErrorCodes.PayloadNotCanonical, "entry is null");
        if (string.IsNullOrWhiteSpace(e.SourceGrainKey) || e.SourceGrainKey.Length > 160) throw Invalid(OutboxErrorCodes.PayloadNotCanonical, "invalid sourceGrainKey");
        if (string.IsNullOrWhiteSpace(e.StreamId) || e.StreamId.Length > 160) throw Invalid(OutboxErrorCodes.PayloadNotCanonical, "invalid streamId");
        if (e.LocalSeq == 0) throw Invalid(OutboxErrorCodes.PayloadNotCanonical, "localSeq must be positive");
        if (string.IsNullOrWhiteSpace(e.EventId) || e.EventId.Length > TeamEventLimits.MaxEventIdLength) throw Invalid(OutboxErrorCodes.PayloadNotCanonical, "invalid eventId");
        if (string.IsNullOrWhiteSpace(e.EventType) || e.EventType.Length > 80) throw Invalid(OutboxErrorCodes.EventTypeUnregistered, "invalid eventType");
        if (e.TypeVersion != 1) throw Invalid(OutboxErrorCodes.EventTypeVersionUnsupported, "typeVersion must be 1");
        if (e.OccurredAtMs < 0) throw Invalid(OutboxErrorCodes.PayloadNotCanonical, "occurredAtMs must be non-negative");
        if (e.ActorKind is not ("session" or "user" or "system")) throw Invalid(OutboxErrorCodes.ActorInvalid, "invalid actorKind");
        if (string.IsNullOrWhiteSpace(e.ActorSessionId) || e.ActorSessionId.Length > 128) throw Invalid(OutboxErrorCodes.ActorInvalid, "actorSessionId is required");
        if (e.ActorKind == "system" && e.ActorSessionId != "system") throw Invalid(OutboxErrorCodes.ActorInvalid, "system actorSessionId must be 'system'");
        if (e.ActorMemberId is not null && (e.ActorMemberId.Length > 128 || e.ActorMemberId.Any(char.IsControl))) throw Invalid(OutboxErrorCodes.ActorInvalid, "invalid actorMemberId");
        if (e.CommandId is not null && (e.CommandId.Length > 128 || e.CommandId.Any(char.IsControl))) throw Invalid(OutboxErrorCodes.PayloadNotCanonical, "invalid commandId");
        if (string.IsNullOrEmpty(e.PayloadJson) || Encoding.UTF8.GetByteCount(e.PayloadJson) > TeamEventLimits.MaxPayloadBytes) throw Invalid(OutboxErrorCodes.EventTooLarge, "payloadJson exceeds 1024 UTF-8 bytes");
        JsonDocument document;
        try { document = JsonDocument.Parse(e.PayloadJson); }
        catch (JsonException ex) { throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "payloadJson is not valid JSON", inner: ex); }
        using (document)
        {
            if (document.RootElement.ValueKind != JsonValueKind.Object) throw Invalid(OutboxErrorCodes.PayloadNotCanonical, "payloadJson must be an object");
            var canonical = OutboxCanonicalizer.Canonicalize(document.RootElement);
            if (!string.Equals(canonical, e.PayloadJson, StringComparison.Ordinal)) throw Invalid(OutboxErrorCodes.PayloadNotCanonical, "payloadJson is not canonical");
            var expectedHash = OutboxCanonicalizer.PayloadHash(e.PayloadJson);
            if (!string.Equals(expectedHash, e.PayloadHash, StringComparison.Ordinal)) throw Invalid(OutboxErrorCodes.PayloadHashMismatchProducer, "payloadHash mismatch");
            if (!TeamEventRegistry.Current.TryGet(e.EventType, out var registration)) throw Invalid(OutboxErrorCodes.EventTypeUnregistered, $"event type '{e.EventType}' is not registered");
            if (!registration.Writable) throw Invalid(OutboxErrorCodes.EventTypeUnregistered, $"event type '{e.EventType}' is not writable");
            if (e.TypeVersion != registration.TypeVersion) throw Invalid(OutboxErrorCodes.EventTypeVersionUnsupported, "event type version mismatch");
            TeamEventSchemaValidator.Validate(document.RootElement, registration.Schema, "$");
        }
        if (OutboxCanonicalizer.EnvelopeBytes(e) > TeamEventLimits.MaxEnvelopeBytes) throw Invalid(OutboxErrorCodes.EventTooLarge, "envelope exceeds 4096 bytes");
    }

    private static OutboxContractException Invalid(string code, string message) => new(code, message);
}

public static class TeamEventProjection
{
    public static TeamEventRecord Record(OutboxEnvelope e, long feedSeq, long ingestedAtMs, RegisteredTeamEvent registration, string teamId)
    {
        var aggregateId = ResolveAggregateId(e, registration, teamId);
        return new TeamEventRecord
        {
            FeedSeq = feedSeq,
            EventId = e.EventId,
            EventType = e.EventType,
            TypeVersion = e.TypeVersion,
            OccurredAtMs = e.OccurredAtMs,
            SourceGrainKey = e.SourceGrainKey,
            StreamId = e.StreamId,
            LocalSeq = e.LocalSeq,
            Actor = new TeamEventActor { Kind = e.ActorKind, SessionId = e.ActorSessionId, MemberId = e.ActorMemberId, DisplayName = e.ActorMemberId },
            CommandId = e.CommandId,
            PayloadJson = e.PayloadJson,
            PayloadHash = e.PayloadHash,
            PanelVisible = registration.PanelVisible,
            Category = registration.Category,
            AggregateType = registration.AggregateType,
            AggregateId = aggregateId,
            IngestedAtMs = ingestedAtMs,
        };
    }

    private static string? ResolveAggregateId(OutboxEnvelope e, RegisteredTeamEvent registration, string teamId)
    {
        if (e.StreamId.StartsWith("task:", StringComparison.Ordinal)) return e.StreamId.Substring("task:".Length);
        if (e.StreamId.StartsWith("discussion:", StringComparison.Ordinal)) return e.StreamId.Substring("discussion:".Length);
        if (e.StreamId.StartsWith("member:", StringComparison.Ordinal)) return e.StreamId.Substring("member:".Length);
        using var doc = JsonDocument.Parse(e.PayloadJson);
        if (doc.RootElement.TryGetProperty("taskId", out var taskId) && taskId.ValueKind == JsonValueKind.String) return taskId.GetString();
        if (doc.RootElement.TryGetProperty("memberId", out var memberId) && memberId.ValueKind == JsonValueKind.String) return memberId.GetString();
        if (registration.StreamTemplate?.StartsWith("team:", StringComparison.Ordinal) == true) return teamId;
        return null;
    }
}

[Reentrant]
public sealed class TeamEventFeedGrain : Grain, ITeamEventFeedGrain
{
    private const int RetentionCapacityRetryAfterMs = 15000;
    private readonly IPersistentState<TeamEventFeedState> _state;
    private readonly Dictionary<string, Waiter> _waiters = new(StringComparer.Ordinal);
    private readonly object _waiterGate = new();
    private readonly SemaphoreSlim _stateGate = new(1, 1);

    private sealed class Waiter
    {
        public string Id { get; init; } = "";
        public long SinceFeedSeq { get; init; }
        public TaskCompletionSource<bool> Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool Canceled { get; set; }
    }

    private readonly IDebugPerfSink? _perf;

    public TeamEventFeedGrain([PersistentState("teamEventsFeed")] IPersistentState<TeamEventFeedState> state, IDebugPerfSink? perf = null) { _state = state; _perf = perf?.Enabled == true ? perf : null; }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private static string NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString();

    private static EventProofRecord CopyProof(EventProofRecord p) => new()
    {
        EventId = p.EventId, SourceGrainKey = p.SourceGrainKey, StreamId = p.StreamId, LocalSeq = p.LocalSeq, PayloadHash = p.PayloadHash,
        FeedSeq = p.FeedSeq, SegmentId = p.SegmentId, ProofKind = p.ProofKind, ArchiveRef = p.ArchiveRef, Spilled = p.Spilled,
    };

    private static ArchiveEventIndexEntry CopyArchiveEntry(ArchiveEventIndexEntry e) => new()
    {
        Key = e.Key, FeedSeq = e.FeedSeq, SegmentId = e.SegmentId, ArchiveRef = e.ArchiveRef, ProofKind = e.ProofKind,
    };

    private static ProcessedEventBatch CopyBatch(ProcessedEventBatch b) => new()
    {
        BatchId = b.BatchId, Fingerprint = b.Fingerprint, Receipts = (b.Receipts ?? new List<OutboxDeliveryReceipt>()).Select(CopyReceipt).ToList(), ThroughFeedSeq = b.ThroughFeedSeq,
    };

    private static TeamEventFeedState Clone(TeamEventFeedState state) => new()
    {
        Incarnation = state.Incarnation,
        FeedSeq = state.FeedSeq,
        PublishedViewRev = state.PublishedViewRev,
        NextSegmentOrdinal = state.NextSegmentOrdinal,
        ActiveSegmentId = state.ActiveSegmentId,
        Segments = (state.Segments ?? new List<TeamEventSegmentState>()).Select(s => new TeamEventSegmentState
        {
            SegmentId = s.SegmentId, Sealed = s.Sealed, FirstFeedSeq = s.FirstFeedSeq, LastFeedSeq = s.LastFeedSeq,
            Events = (s.Events ?? new List<TeamEventRecord>()).Select(CopyEvent).ToList(),
        }).ToList(),
        ProcessedBatches = (state.ProcessedBatches ?? new Dictionary<string, ProcessedEventBatch>()).ToDictionary(kv => kv.Key, kv => CopyBatch(kv.Value), StringComparer.Ordinal),
        LastSeqByStream = new Dictionary<string, ulong>(state.LastSeqByStream ?? new Dictionary<string, ulong>(), StringComparer.Ordinal),
        ProofByEventId = (state.ProofByEventId ?? new Dictionary<string, EventProofRecord>()).ToDictionary(kv => kv.Key, kv => CopyProof(kv.Value), StringComparer.Ordinal),
        ProofByStreamSeq = (state.ProofByStreamSeq ?? new Dictionary<string, EventProofRecord>()).ToDictionary(kv => kv.Key, kv => CopyProof(kv.Value), StringComparer.Ordinal),
        HotProofs = (state.HotProofs ?? new List<EventProofRecord>()).Select(CopyProof).ToList(),
        SpilledProofs = (state.SpilledProofs ?? new List<EventProofRecord>()).Select(CopyProof).ToList(),
        ArchiveIndex = (state.ArchiveIndex ?? new Dictionary<string, ArchiveEventIndexEntry>()).ToDictionary(kv => kv.Key, kv => CopyArchiveEntry(kv.Value), StringComparer.Ordinal),
        RetentionPolicy = state.RetentionPolicy is null ? null : ClonePolicy(state.RetentionPolicy),
        RetentionFloorSeq = state.RetentionFloorSeq,
        CompactedThroughFeedSeq = state.CompactedThroughFeedSeq,
        CompactedRanges = (state.CompactedRanges ?? new List<TeamEventCompactedRange>()).Select(CopyCompactedRange).ToList(),
        CompactionCount = state.CompactionCount,
        LastRetentionAtMs = state.LastRetentionAtMs,
        LastRetentionRemovedEvents = state.LastRetentionRemovedEvents,
        LastRetentionRemovedProofs = state.LastRetentionRemovedProofs,
        CapacityExceeded = state.CapacityExceeded,
    };

    private async Task EnsureInitializedAsync()
    {
        await _stateGate.WaitAsync().ConfigureAwait(true);
        try { await EnsureInitializedCoreAsync().ConfigureAwait(true); }
        finally { _stateGate.Release(); }
    }

    private async Task EnsureInitializedCoreAsync()
    {
        if (!string.IsNullOrEmpty(_state.State.Incarnation)) return;
        var previous = Clone(_state.State);
        var next = Clone(_state.State);
        next.Incarnation = Guid.NewGuid().ToString("N");
        _state.State = next;
        try { await _state.WriteStateAsync().ConfigureAwait(true); }
        catch { _state.State = previous; throw; }
    }

    private static string Fingerprint(TeamEventIngestRequest request)
    {
        var sb = new StringBuilder();
        sb.Append(request.SourceGrainKey).Append('\n').Append(request.StreamId).Append('\n');
        foreach (var entry in request.Entries) sb.Append(entry.LocalSeq.ToString()).Append('|').Append(entry.EventId).Append('|').Append(entry.PayloadHash).Append('\n');
        return OutboxCanonicalizer.Sha256Hex(sb.ToString());
    }

    private static string ProofKey(string sourceKey, string streamId, ulong localSeq) => sourceKey + "\n" + streamId + "\n" + localSeq.ToString();

    private static void ThrowIfFault(string stage, string code)
    {
        var hook = TeamEventFeedTestHooks.BeforeStage;
        if (hook is null) return;
        var ex = hook(stage);
        if (ex is not null) throw new OutboxContractException(code, $"injected fault at {stage}: {ex.Message}", retryable: true, inner: ex);
    }

    public async Task<TeamEventIngestResult> IngestBatchAsync(TeamEventIngestRequest request)
    {
        var sink = _perf;
        var started = sink is not null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        try
        {
            request ??= new TeamEventIngestRequest();
            await EnsureInitializedAsync().ConfigureAwait(true);
            await _stateGate.WaitAsync().ConfigureAwait(true);
            TeamEventIngestResult ing;
            try { ing = await IngestBatchCoreAsync(request).ConfigureAwait(true); }
            finally { _stateGate.Release(); }
            if (sink is not null)
            {
                var outcome = ing.Accepted ? (ing.Replayed ? "replayed" : "ok") : (ing.Retryable ? "rejected-retryable" : "rejected");
                sink.Record("segment", "feed-append", outcome, System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: ing.Accepted ? 0 : 1, rows: ing.Receipts?.Count ?? 0);
            }
            return ing;
        }
        catch (Exception) when (sink is not null)
        {
            sink.Record("segment", "feed-append", "error", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1);
            throw;
        }
    }

    private async Task<TeamEventIngestResult> IngestBatchCoreAsync(TeamEventIngestRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.BatchId) || request.BatchId.Length > 128) return Reject("invalid_batch", false);
        var entries = request.Entries ?? new List<OutboxEnvelope>();
        if (entries.Count == 0) return Reject(OutboxErrorCodes.ReceiptsRequired, false);
        if (entries.Count > TeamEventLimits.MaxBatchEvents) return Reject(OutboxErrorCodes.EventTooLarge, false);
        if (string.IsNullOrWhiteSpace(request.SourceGrainKey) || string.IsNullOrWhiteSpace(request.StreamId)) return Reject("invalid_batch", false);
        var fingerprint = Fingerprint(request);
        if (_state.State.ProcessedBatches.TryGetValue(request.BatchId, out var prior))
        {
            if (!string.Equals(prior.Fingerprint, fingerprint, StringComparison.Ordinal)) return Reject(TeamEventErrorCodes.EventConflict, false);
            return new TeamEventIngestResult
            {
                Accepted = true, Replayed = true, ThroughFeedSeq = _state.State.FeedSeq,
                Receipts = prior.Receipts.Select(r => new OutboxDeliveryReceipt { EventId = r.EventId, LocalSeq = r.LocalSeq, FeedSeq = r.FeedSeq, PayloadHash = r.PayloadHash, AlreadyExisted = true }).ToList(),
            };
        }
        try
        {
            for (var i = 0; i < entries.Count; i++)
            {
                var entry = entries[i];
                TeamEventValidation.ValidateEnvelope(entry);
                if (!string.Equals(entry.SourceGrainKey, request.SourceGrainKey, StringComparison.Ordinal) || !string.Equals(entry.StreamId, request.StreamId, StringComparison.Ordinal)) throw new OutboxContractException("invalid_batch", "entry source/stream does not match batch");
                if (i > 0 && entry.LocalSeq != entries[i - 1].LocalSeq + 1) throw new OutboxContractException(TeamEventErrorCodes.SourceSeqGap, "batch localSeq must be contiguous and ordered");
            }
            ThrowIfFault("preflight", TeamEventErrorCodes.ProofFailed);
            var now = request.NowMs ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var current = _state.State;
            var streamKey = request.SourceGrainKey + "\n" + request.StreamId;
            current.LastSeqByStream.TryGetValue(streamKey, out var lastSeq);
            var receipts = new List<OutboxDeliveryReceipt>();
            var newEvents = new List<(OutboxEnvelope Entry, TeamEventRecord Record, RegisteredTeamEvent Registration)>();
            foreach (var entry in entries)
            {
                var proofKey = ProofKey(entry.SourceGrainKey, entry.StreamId, entry.LocalSeq);
                if (current.ProofByEventId.TryGetValue(entry.EventId, out var existingById))
                {
                    if (!string.Equals(existingById.SourceGrainKey, entry.SourceGrainKey, StringComparison.Ordinal) || !string.Equals(existingById.StreamId, entry.StreamId, StringComparison.Ordinal) || existingById.LocalSeq != entry.LocalSeq || !string.Equals(existingById.PayloadHash, entry.PayloadHash, StringComparison.Ordinal))
                        return Reject(TeamEventErrorCodes.EventConflict, false);
                    receipts.Add(new OutboxDeliveryReceipt { EventId = entry.EventId, LocalSeq = entry.LocalSeq, FeedSeq = existingById.FeedSeq, PayloadHash = entry.PayloadHash, AlreadyExisted = true });
                    continue;
                }
                if (current.ProofByStreamSeq.TryGetValue(proofKey, out var existingBySeq))
                {
                    if (!string.Equals(existingBySeq.EventId, entry.EventId, StringComparison.Ordinal) || !string.Equals(existingBySeq.PayloadHash, entry.PayloadHash, StringComparison.Ordinal))
                        return Reject(TeamEventErrorCodes.EventConflict, false);
                    receipts.Add(new OutboxDeliveryReceipt { EventId = entry.EventId, LocalSeq = entry.LocalSeq, FeedSeq = existingBySeq.FeedSeq, PayloadHash = entry.PayloadHash, AlreadyExisted = true });
                    continue;
                }
                if (entry.LocalSeq != lastSeq + 1) return Reject(TeamEventErrorCodes.SourceSeqGap, false);
                if (!TeamEventRegistry.Current.TryGet(entry.EventType, out var registration)) return Reject(OutboxErrorCodes.EventTypeUnregistered, false);
                lastSeq = entry.LocalSeq;
                newEvents.Add((entry, TeamEventProjection.Record(entry, 0, now, registration, TeamId), registration));
            }
            if (newEvents.Count == 0)
            {
                var previousReplay = Clone(_state.State);
                var nextReplay = Clone(_state.State);
                var replayBatch = new ProcessedEventBatch { BatchId = request.BatchId, Fingerprint = fingerprint, Receipts = receipts.Select(CopyReceipt).ToList(), ThroughFeedSeq = nextReplay.FeedSeq };
                nextReplay.ProcessedBatches[request.BatchId] = replayBatch;
                _state.State = nextReplay;
                try { await _state.WriteStateAsync().ConfigureAwait(true); }
                catch { _state.State = previousReplay; throw; }
                return new TeamEventIngestResult { Accepted = true, ThroughFeedSeq = _state.State.FeedSeq, Receipts = receipts };
            }
            var prePolicy = NormalizePolicy(current.RetentionPolicy);
            if (current.Segments.Count > prePolicy.MaxSegments || ComputeRetainedBytes(current) > prePolicy.MaxTotalBytes
                || current.HotProofs.Count + current.SpilledProofs.Count > prePolicy.MaxProofs)
                return Reject(TeamEventErrorCodes.RetentionCapacityExceeded, true, RetentionCapacityRetryAfterMs);
            var previous = Clone(current);
            var next = Clone(current);
            ThrowIfFault("proof", TeamEventErrorCodes.ProofFailed);
            ThrowIfFault("ledger", TeamEventErrorCodes.LedgerFailed);
            ThrowIfFault("append", TeamEventErrorCodes.AppendUncommitted);
            var active = next.ActiveSegmentId is null ? null : next.Segments.FirstOrDefault(s => s.SegmentId == next.ActiveSegmentId);
            if (active is not null && (active.Sealed || active.Events.Count >= TeamEventLimits.SegmentCapacity)) { active.Sealed = true; active = null; }
            foreach (var item in newEvents)
            {
                if (active is null || active.Events.Count >= TeamEventLimits.SegmentCapacity)
                {
                    if (active is not null) active.Sealed = true;
                    var segmentId = $"seg-{next.NextSegmentOrdinal:D6}";
                    next.NextSegmentOrdinal++;
                    active = new TeamEventSegmentState { SegmentId = segmentId, Sealed = false };
                    next.Segments.Add(active);
                    next.ActiveSegmentId = segmentId;
                }
                var feedSeq = next.FeedSeq + 1;
                var record = TeamEventProjection.Record(item.Entry, feedSeq, now, item.Registration, TeamId);
                active.Events.Add(record);
                active.LastFeedSeq = feedSeq;
                if (active.FirstFeedSeq == 0) active.FirstFeedSeq = feedSeq;
                next.FeedSeq = feedSeq;
                next.LastSeqByStream[streamKey] = item.Entry.LocalSeq;
                var proof = new EventProofRecord
                {
                    EventId = item.Entry.EventId, SourceGrainKey = item.Entry.SourceGrainKey, StreamId = item.Entry.StreamId, LocalSeq = item.Entry.LocalSeq,
                    PayloadHash = item.Entry.PayloadHash, FeedSeq = feedSeq, SegmentId = active.SegmentId, ProofKind = "hot",
                };
                next.ProofByEventId[item.Entry.EventId] = proof;
                next.ProofByStreamSeq[ProofKey(item.Entry.SourceGrainKey, item.Entry.StreamId, item.Entry.LocalSeq)] = proof;
                next.HotProofs.Add(proof);
                var archiveKey = item.Entry.SourceGrainKey + "|" + item.Entry.StreamId + "|" + item.Entry.LocalSeq.ToString() + "|" + item.Entry.EventId + "|" + item.Entry.PayloadHash;
                next.ArchiveIndex[archiveKey] = new ArchiveEventIndexEntry { Key = archiveKey, FeedSeq = feedSeq, SegmentId = active.SegmentId, ProofKind = "hot" };
                receipts.Add(new OutboxDeliveryReceipt { EventId = item.Entry.EventId, LocalSeq = item.Entry.LocalSeq, FeedSeq = feedSeq, PayloadHash = item.Entry.PayloadHash, AlreadyExisted = false });
            }
            next.PublishedViewRev = next.FeedSeq;
            while (next.HotProofs.Count > TeamEventLimits.ProofHotLimit)
            {
                ThrowIfFault("proof-spill", TeamEventErrorCodes.ProofFull);
                var spilled = next.HotProofs[0];
                next.HotProofs.RemoveAt(0);
                spilled.Spilled = true;
                spilled.ProofKind = "sealed-proof";
                spilled.ArchiveRef = $"in-state://proof-spill/{next.SpilledProofs.Count + 1}";
                next.SpilledProofs.Add(spilled);
                var archiveKey = spilled.SourceGrainKey + "|" + spilled.StreamId + "|" + spilled.LocalSeq.ToString() + "|" + spilled.EventId + "|" + spilled.PayloadHash;
                next.ArchiveIndex[archiveKey] = new ArchiveEventIndexEntry { Key = archiveKey, FeedSeq = spilled.FeedSeq, SegmentId = spilled.SegmentId, ArchiveRef = spilled.ArchiveRef, ProofKind = spilled.ProofKind };
            }
            var capacityPolicy = NormalizePolicy(next.RetentionPolicy);
            if (next.Segments.Count > capacityPolicy.MaxSegments || ComputeRetainedBytes(next) > capacityPolicy.MaxTotalBytes
                || next.HotProofs.Count + next.SpilledProofs.Count > capacityPolicy.MaxProofs)
                return Reject(TeamEventErrorCodes.RetentionCapacityExceeded, true, RetentionCapacityRetryAfterMs);
            ThrowIfFault("highwater", TeamEventErrorCodes.HighWaterFailed);
            next.ProcessedBatches[request.BatchId] = new ProcessedEventBatch { BatchId = request.BatchId, Fingerprint = fingerprint, Receipts = receipts.Select(CopyReceipt).ToList(), ThroughFeedSeq = next.FeedSeq };
            TeamEventFeedTestHooks.AfterClone?.Invoke(next);
            _state.State = next;
            try { await _state.WriteStateAsync().ConfigureAwait(true); }
            catch
            {
                _state.State = previous;
                throw new OutboxContractException(TeamEventErrorCodes.AppendUncommitted, "feed state write failed", retryable: true, inner: null);
            }
            WakeWaiters();
            return new TeamEventIngestResult { Accepted = true, ThroughFeedSeq = _state.State.FeedSeq, Receipts = receipts };
        }
        catch (OutboxContractException ex) when (ex.Code is TeamEventErrorCodes.ProofFailed or TeamEventErrorCodes.ProofFull or TeamEventErrorCodes.LedgerFailed or TeamEventErrorCodes.AppendUncommitted or TeamEventErrorCodes.HighWaterFailed)
        {
            return new TeamEventIngestResult { Accepted = false, ErrorCode = ex.Code, Retryable = true, RetryAfterMs = 500, ThroughFeedSeq = _state.State.FeedSeq };
        }
        catch (OutboxContractException ex)
        {
            return new TeamEventIngestResult { Accepted = false, ErrorCode = ex.Code, Retryable = false, ThroughFeedSeq = _state.State.FeedSeq };
        }
    }

    private static OutboxDeliveryReceipt CopyReceipt(OutboxDeliveryReceipt r) => new() { EventId = r.EventId, LocalSeq = r.LocalSeq, FeedSeq = r.FeedSeq, PayloadHash = r.PayloadHash, AlreadyExisted = r.AlreadyExisted };

        private static TeamEventIngestResult Reject(string code, bool retryable, int? retryAfterMs = null) => new() { Accepted = false, ErrorCode = code, Retryable = retryable, RetryAfterMs = retryable ? (retryAfterMs ?? 500) : null };

    private void WakeWaiters()
    {
        List<Waiter> snapshot;
        lock (_waiterGate) snapshot = _waiters.Values.ToList();
        foreach (var waiter in snapshot) waiter.Completion.TrySetResult(true);
    }

    public async Task<TeamEventFeedStatus> GetStatusAsync()
    {
        await EnsureInitializedAsync().ConfigureAwait(true);
        var s = _state.State;
        var policy = NormalizePolicy(s.RetentionPolicy);
        var bytes = ComputeRetainedBytes(s);
        int activeWaiters;
        long? minWaiterSince;
        lock (_waiterGate)
        {
            var active = _waiters.Values.Where(w => !w.Canceled).ToList();
            activeWaiters = active.Count;
            minWaiterSince = active.Count == 0 ? null : active.Min(w => w.SinceFeedSeq);
        }
        return new TeamEventFeedStatus
        {
            Incarnation = s.Incarnation, FeedSeq = s.FeedSeq, CommittedFeedSeq = s.FeedSeq, PublishedViewRev = s.PublishedViewRev,
            EventCount = s.Segments.Sum(x => x.Events.Count), SegmentCount = s.Segments.Count, ActiveSegmentId = s.ActiveSegmentId,
            ProofCount = s.HotProofs.Count + s.SpilledProofs.Count, ProofSpillCount = s.SpilledProofs.Count, ArchiveIndexCount = s.ArchiveIndex.Count,
            RetentionFloorSeq = s.RetentionFloorSeq <= 0 ? 1 : s.RetentionFloorSeq, CompactedThroughFeedSeq = s.CompactedThroughFeedSeq, RetainedBytes = bytes,
            CompactionCount = s.CompactionCount, LastRetentionAtMs = s.LastRetentionAtMs, CompactedRangeCount = s.CompactedRanges?.Count ?? 0,
            CapacityExceeded = s.Segments.Count >= policy.MaxSegments || bytes >= policy.MaxTotalBytes || s.HotProofs.Count + s.SpilledProofs.Count >= policy.MaxProofs,
            ActiveWaiterCount = activeWaiters, MinWaiterSinceFeedSeq = minWaiterSince,
        };
    }

    public async Task<List<TeamEventRecord>> ReadEventsAsync(long afterFeedSeq, int limit)
    {
        await EnsureInitializedAsync().ConfigureAwait(true);
        if (limit < 1 || limit > TeamEventLimits.MaxReadLimit) throw new OutboxContractException("invalid_limit", "limit must be 1..256");
        var floor = _state.State.RetentionFloorSeq <= 0 ? 1 : _state.State.RetentionFloorSeq;
        if (afterFeedSeq < floor - 1)
            throw new OutboxContractException(TeamEventErrorCodes.RetentionCompacted, "requested feed cursor was compacted; full snapshot required", retryable: false, details: "fullSnapshotRequired");
        var result = new List<TeamEventRecord>();
        foreach (var segment in _state.State.Segments.OrderBy(s => s.FirstFeedSeq))
        {
            foreach (var item in segment.Events)
            {
                if (item.FeedSeq <= afterFeedSeq) continue;
                result.Add(CopyEvent(item));
                if (result.Count >= limit) return result;
            }
        }
        return result;
    }

    private static TeamEventRecord CopyEvent(TeamEventRecord e) => new()
    {
        FeedSeq = e.FeedSeq, EventId = e.EventId, EventType = e.EventType, TypeVersion = e.TypeVersion, OccurredAtMs = e.OccurredAtMs,
        SourceGrainKey = e.SourceGrainKey, StreamId = e.StreamId, LocalSeq = e.LocalSeq,
        Actor = new TeamEventActor { Kind = e.Actor.Kind, SessionId = e.Actor.SessionId, MemberId = e.Actor.MemberId, DisplayName = e.Actor.DisplayName },
        CommandId = e.CommandId, PayloadJson = e.PayloadJson, PayloadHash = e.PayloadHash, PanelVisible = e.PanelVisible, Category = e.Category,
        AggregateType = e.AggregateType, AggregateId = e.AggregateId, IngestedAtMs = e.IngestedAtMs,
    };

    public async Task<TeamEventWaitResult> WaitForEventsAsync(TeamEventWaitRequest request)
    {
        var sink = _perf;
        var started = sink is not null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        try
        {
            var result = await WaitForEventsCoreAsync(request).ConfigureAwait(true);
            if (sink is not null)
            {
                var outcome = result.ErrorCode == TeamEventErrorCodes.WaiterLimit ? "waiter-limit" : result.FullSnapshotRequired ? "snapshot-required" : result.TimedOut ? "timeout" : result.Events.Count > 0 ? "events" : "empty";
                sink.Record("longpoll", "grain-wait", outcome, System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: result.ErrorCode is null ? 0 : 1, timeouts: result.TimedOut ? 1 : 0, rows: result.Events.Count, queueDepth: result.Events.Count);
            }
            return result;
        }
        catch (Exception) when (sink is not null)
        {
            sink.Record("longpoll", "grain-wait", "error", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1);
            throw;
        }
    }

    private async Task<TeamEventWaitResult> WaitForEventsCoreAsync(TeamEventWaitRequest request)
    {
        await EnsureInitializedAsync().ConfigureAwait(true);
        request ??= new TeamEventWaitRequest();
        if (request.WaitMs < 0 || request.WaitMs > TeamEventLimits.MaxWaitMs) throw new OutboxContractException("invalid_wait", "waitMs must be 0..30000");
        if (request.Limit < 1 || request.Limit > TeamEventLimits.MaxReadLimit) throw new OutboxContractException("invalid_limit", "limit must be 1..256");
        var state = _state.State;
        if (!string.IsNullOrEmpty(request.Incarnation) && !string.Equals(request.Incarnation, state.Incarnation, StringComparison.Ordinal))
            return SnapshotRequired(state, "incarnation_mismatch", request.WaiterId);
        var since = request.SinceFeedSeq ?? 0;
        if (since < 0 || since > state.FeedSeq) return SnapshotRequired(state, "cursor_invalid", request.WaiterId);
        var floor = state.RetentionFloorSeq <= 0 ? 1 : state.RetentionFloorSeq;
        if (since < floor - 1) return SnapshotRequired(state, "retention_compacted", request.WaiterId);
        var immediate = await BuildWaitResultAsync(state, since, request.Limit, request.WaiterId, request.WaitMs == 0, false).ConfigureAwait(true);
        if (immediate.Events.Count > 0 || request.WaitMs == 0 || immediate.HasMore) return immediate;
        lock (_waiterGate)
        {
            if (_waiters.Count >= TeamEventLimits.MaxWaiters)
            {
                immediate.ErrorCode = TeamEventErrorCodes.WaiterLimit;
                return immediate;
            }
        }
        var waiterId = request.WaiterId ?? Guid.NewGuid().ToString("N");
        lock (_waiterGate) { if (_waiters.ContainsKey(waiterId)) waiterId = Guid.NewGuid().ToString("N"); }
        var waiter = new Waiter { Id = waiterId, SinceFeedSeq = since };
        lock (_waiterGate) _waiters[waiterId] = waiter;
        try
        {
            var delay = Task.Delay(request.WaitMs);
            var winner = await Task.WhenAny(waiter.Completion.Task, delay).ConfigureAwait(true);
            if (winner == waiter.Completion.Task)
            {
                await waiter.Completion.Task.ConfigureAwait(true);
                return await BuildWaitResultAsync(_state.State, since, request.Limit, waiterId, false, waiter.Canceled).ConfigureAwait(true);
            }
            return await BuildWaitResultAsync(_state.State, since, request.Limit, waiterId, true, false).ConfigureAwait(true);
        }
        finally
        {
            lock (_waiterGate) _waiters.Remove(waiterId);
        }
    }

    private async Task<TeamEventWaitResult> BuildWaitResultAsync(TeamEventFeedState state, long since, int limit, string? waiterId, bool timedOut, bool canceled)
    {
        await Task.CompletedTask;
        var events = new List<TeamEventRecord>();
        foreach (var segment in state.Segments.OrderBy(s => s.FirstFeedSeq))
        {
            foreach (var item in segment.Events)
            {
                if (item.FeedSeq <= since) continue;
                events.Add(CopyEvent(item));
                if (events.Count >= limit) break;
            }
            if (events.Count >= limit) break;
        }
        var last = events.Count == 0 ? since : events[^1].FeedSeq;
        return new TeamEventWaitResult
        {
            Incarnation = state.Incarnation, Rev = state.FeedSeq, FromFeedSeq = since + 1, ToFeedSeq = last, Events = events,
            HasMore = state.FeedSeq > last, FullSnapshotRequired = false, NextCursor = last.ToString(), WaiterId = waiterId, TimedOut = timedOut, Canceled = canceled,
        };
    }

    private TeamEventWaitResult SnapshotRequired(TeamEventFeedState state, string reason, string? waiterId) => new()
    {
        Incarnation = state.Incarnation, Rev = state.FeedSeq, FromFeedSeq = 0, ToFeedSeq = 0, Events = new List<TeamEventRecord>(), HasMore = false,
        FullSnapshotRequired = true, SnapshotRequiredReason = reason, NextCursor = null, WaiterId = waiterId,
    };

    public Task<bool> CancelWaitAsync(string waiterId)
    {
        Waiter? waiter;
        lock (_waiterGate) _waiters.TryGetValue(waiterId ?? "", out waiter);
        if (string.IsNullOrEmpty(waiterId) || waiter is null) return Task.FromResult(false);
        waiter.Canceled = true;
        waiter.Completion.TrySetResult(false);
        return Task.FromResult(true);
    }

    public async Task<TeamEventSegmentView?> GetSegmentAsync(string segmentId)
    {
        await EnsureInitializedAsync().ConfigureAwait(true);
        var segment = _state.State.Segments.FirstOrDefault(s => s.SegmentId == segmentId);
        if (segment is null) return null;
        return new TeamEventSegmentView { SegmentId = segment.SegmentId, Sealed = segment.Sealed, FirstFeedSeq = segment.FirstFeedSeq, LastFeedSeq = segment.LastFeedSeq, Events = segment.Events.Select(CopyEvent).ToList() };
    }

    public async Task<TeamEventFeedBackupInfo> GetBackupInventoryAsync()
    {
        await EnsureInitializedAsync().ConfigureAwait(true);
        return BuildBackupInfo(_state.State);
    }

    private static TeamEventFeedBackupInfo BuildBackupInfo(TeamEventFeedState state)
    {
        var info = new TeamEventFeedBackupInfo
        {
            Incarnation = state.Incarnation, FeedSeq = state.FeedSeq, PublishedViewRev = state.PublishedViewRev,
            EventCount = state.Segments.Sum(x => x.Events.Count), ProofCount = state.HotProofs.Count + state.SpilledProofs.Count,
            ProofSpillCount = state.SpilledProofs.Count, ArchiveIndexCount = state.ArchiveIndex.Count,
            StateSha256 = OutboxCanonicalizer.Sha256Hex(JsonSerializer.Serialize(state)),
            RetentionFloorSeq = state.RetentionFloorSeq <= 0 ? 1 : state.RetentionFloorSeq,
            CompactedThroughFeedSeq = state.CompactedThroughFeedSeq,
            RetainedBytes = ComputeRetainedBytes(state),
            CompactedRanges = (state.CompactedRanges ?? new List<TeamEventCompactedRange>()).Select(CopyCompactedRange).ToList(),
        };
        foreach (var segment in state.Segments.OrderBy(s => s.FirstFeedSeq))
        {
            info.Segments.Add(new TeamEventSegmentManifest
            {
                SegmentId = segment.SegmentId, Sealed = segment.Sealed, FirstFeedSeq = segment.FirstFeedSeq, LastFeedSeq = segment.LastFeedSeq,
                Count = segment.Events.Count, Sha256 = OutboxCanonicalizer.Sha256Hex(JsonSerializer.Serialize(segment.Events)),
            });
        }
        return info;
    }

    public async Task<TeamEventFeedBackupInfo> SealActiveSegmentAsync()
    {
        await EnsureInitializedAsync().ConfigureAwait(true);
        await _stateGate.WaitAsync().ConfigureAwait(true);
        try { return await SealActiveSegmentCoreAsync().ConfigureAwait(true); }
        finally { _stateGate.Release(); }
    }

    private async Task<TeamEventFeedBackupInfo> SealActiveSegmentCoreAsync()
    {
        var previous = Clone(_state.State);
        var next = Clone(_state.State);
        var active = next.ActiveSegmentId is null ? null : next.Segments.FirstOrDefault(s => s.SegmentId == next.ActiveSegmentId);
        if (active is not null) active.Sealed = true;
        next.ActiveSegmentId = null;
        _state.State = next;
        try { await _state.WriteStateAsync().ConfigureAwait(true); }
        catch { _state.State = previous; throw; }
        return BuildBackupInfo(next);
    }

    private static TeamEventRetentionPolicy NormalizePolicy(TeamEventRetentionPolicy? policy)
    {
        policy ??= new TeamEventRetentionPolicy();
        return new TeamEventRetentionPolicy
        {
            MaxSegments = policy.MaxSegments > 0 ? policy.MaxSegments : TeamEventLimits.DefaultRetentionMaxSegments,
            MaxTotalBytes = policy.MaxTotalBytes > 0 ? policy.MaxTotalBytes : TeamEventLimits.DefaultRetentionMaxTotalBytes,
            MaxAgeMs = policy.MaxAgeMs >= 0 ? policy.MaxAgeMs : TeamEventLimits.DefaultRetentionMaxAgeMs,
            MaxProofs = policy.MaxProofs > 0 ? policy.MaxProofs : TeamEventLimits.DefaultRetentionMaxProofs,
            MinRetainFeedSeq = Math.Max(0, policy.MinRetainFeedSeq),
            MaxCompactedRanges = policy.MaxCompactedRanges > 0 ? policy.MaxCompactedRanges : TeamEventLimits.DefaultRetentionMaxCompactedRanges,
        };
    }

    private static TeamEventRetentionPolicy ClonePolicy(TeamEventRetentionPolicy policy) => NormalizePolicy(policy);

    private static void ValidatePolicy(TeamEventRetentionPolicy? raw)
    {
        if (raw is null) return;
        if (raw.MaxSegments < 2 || raw.MaxSegments > 4096 || raw.MaxTotalBytes < 1024 || raw.MaxTotalBytes > 1024L * 1024 * 1024
            || raw.MaxAgeMs < 0 || raw.MaxProofs < 1 || raw.MaxProofs > 1_000_000 || raw.MinRetainFeedSeq < 0
            || raw.MaxCompactedRanges < 1 || raw.MaxCompactedRanges > 4096)
            throw new OutboxContractException(TeamEventErrorCodes.InvalidRetention, "invalid retention policy", retryable: false);
    }

    private static TeamEventCompactedRange CopyCompactedRange(TeamEventCompactedRange range) => new()
    {
        SegmentId = range.SegmentId, FirstFeedSeq = range.FirstFeedSeq, LastFeedSeq = range.LastFeedSeq, EventCount = range.EventCount, Sha256 = range.Sha256,
    };

    private static long ComputeRetainedBytes(TeamEventFeedState state)
    {
        const long eventOverhead = 256;
        const long proofOverhead = 128;
        long bytes = 0;
        foreach (var segment in state.Segments ?? new List<TeamEventSegmentState>())
            foreach (var item in segment.Events ?? new List<TeamEventRecord>())
                bytes += Encoding.UTF8.GetByteCount(item.PayloadJson ?? "") + Encoding.UTF8.GetByteCount(item.EventType ?? "") + RecordKeyBytes(item) + eventOverhead;
        bytes += ((state.HotProofs?.Count ?? 0) + (state.SpilledProofs?.Count ?? 0)) * proofOverhead;
        return bytes;
    }

    private static int RecordKeyBytes(TeamEventRecord item) => (item.EventId?.Length ?? 0) + 64;

    private static void RebuildArchiveIndexState(TeamEventFeedState next)
    {
        next.ArchiveIndex = new Dictionary<string, ArchiveEventIndexEntry>(StringComparer.Ordinal);
        foreach (var segment in next.Segments)
        {
            foreach (var item in segment.Events)
            {
                var key = item.SourceGrainKey + "|" + item.StreamId + "|" + item.LocalSeq.ToString() + "|" + item.EventId + "|" + item.PayloadHash;
                next.ArchiveIndex[key] = new ArchiveEventIndexEntry { Key = key, FeedSeq = item.FeedSeq, SegmentId = segment.SegmentId, ProofKind = "hot" };
            }
        }
        foreach (var proof in next.SpilledProofs)
        {
            var key = proof.SourceGrainKey + "|" + proof.StreamId + "|" + proof.LocalSeq.ToString() + "|" + proof.EventId + "|" + proof.PayloadHash;
            next.ArchiveIndex[key] = new ArchiveEventIndexEntry { Key = key, FeedSeq = proof.FeedSeq, SegmentId = proof.SegmentId, ArchiveRef = proof.ArchiveRef, ProofKind = proof.ProofKind };
        }
    }

    private static void AppendCompactedRange(TeamEventFeedState state, TeamEventCompactedRange range, int maxRanges)
    {
        state.CompactedRanges ??= new List<TeamEventCompactedRange>();
        state.CompactedRanges.Add(range);
        while (state.CompactedRanges.Count > maxRanges)
        {
            var first = state.CompactedRanges[0];
            var second = state.CompactedRanges[1];
            state.CompactedRanges.RemoveRange(0, 2);
            state.CompactedRanges.Insert(0, new TeamEventCompactedRange
            {
                SegmentId = first.SegmentId + "+" + second.SegmentId, FirstFeedSeq = first.FirstFeedSeq, LastFeedSeq = second.LastFeedSeq,
                EventCount = first.EventCount + second.EventCount,
                Sha256 = OutboxCanonicalizer.Sha256Hex(first.Sha256 + "|" + second.Sha256),
            });
        }
    }

    public async Task<TeamEventRetentionPolicy> GetRetentionPolicyAsync()
    {
        await EnsureInitializedAsync().ConfigureAwait(true);
        return ClonePolicy(_state.State.RetentionPolicy ?? new TeamEventRetentionPolicy());
    }

    public async Task<TeamEventRetentionPolicy> ConfigureRetentionAsync(TeamEventRetentionPolicy policy)
    {
        if (policy is null) throw new OutboxContractException(TeamEventErrorCodes.InvalidRetention, "retention policy is required", retryable: false);
        ValidatePolicy(policy);
        await EnsureInitializedAsync().ConfigureAwait(true);
        await _stateGate.WaitAsync().ConfigureAwait(true);
        try
        {
            var previous = Clone(_state.State);
            var next = Clone(_state.State);
            next.RetentionPolicy = ClonePolicy(policy);
            _state.State = next;
            try { await _state.WriteStateAsync().ConfigureAwait(true); }
            catch
            {
                _state.State = previous;
                throw new OutboxContractException(TeamEventErrorCodes.RetentionFailed, "retention policy write failed", retryable: true);
            }
            return ClonePolicy(next.RetentionPolicy);
        }
        finally { _stateGate.Release(); }
    }

    public async Task<TeamEventRetentionResult> EnforceRetentionAsync(TeamEventRetentionRequest request)
    {
        request ??= new TeamEventRetentionRequest();
        await EnsureInitializedAsync().ConfigureAwait(true);
        await _stateGate.WaitAsync().ConfigureAwait(true);
        try
        {
            ThrowIfFault("retention", TeamEventErrorCodes.RetentionFailed);
            return await EnforceRetentionCoreAsync(request).ConfigureAwait(true);
        }
        finally { _stateGate.Release(); }
    }

    private async Task<TeamEventRetentionResult> EnforceRetentionCoreAsync(TeamEventRetentionRequest request)
    {
        var policy = request.Policy is null ? NormalizePolicy(_state.State.RetentionPolicy) : ClonePolicy(request.Policy);
        ValidatePolicy(request.Policy);
        if (request.SafeWatermarkFeedSeq is < 0 || request.MinRetainFeedSeq is < 0)
            throw new OutboxContractException(TeamEventErrorCodes.InvalidRetention, "retention cursor must be non-negative", retryable: false);
        var previous = Clone(_state.State);
        var next = Clone(_state.State);
        var now = request.NowMs ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        long? safe = request.SafeWatermarkFeedSeq.HasValue ? Math.Min(request.SafeWatermarkFeedSeq.Value, next.FeedSeq) : null;
        var protectedIds = new HashSet<string>((request.ProtectedBatchIds ?? new List<string>()).Where(id => !string.IsNullOrWhiteSpace(id)), StringComparer.Ordinal);
        long pin = Math.Max(policy.MinRetainFeedSeq, request.MinRetainFeedSeq ?? 0);
        foreach (var batchId in protectedIds)
        {
            if (!next.ProcessedBatches.TryGetValue(batchId, out var protectedBatch) || protectedBatch.Receipts.Count == 0) continue;
            var firstReceipt = protectedBatch.Receipts.Where(r => r.FeedSeq > 0).Select(r => r.FeedSeq).DefaultIfEmpty(0).Min();
            if (firstReceipt > 0) pin = Math.Max(pin, firstReceipt);
        }
        long? waiterMin = null;
        lock (_waiterGate)
        {
            var active = _waiters.Values.Where(w => !w.Canceled).ToList();
            if (active.Count > 0) waiterMin = active.Min(w => w.SinceFeedSeq);
        }
        long cutoff = -1;
        if (safe.HasValue)
        {
            cutoff = safe.Value;
            if (pin > 0) cutoff = Math.Min(cutoff, pin - 1);
            if (waiterMin.HasValue) cutoff = Math.Min(cutoff, waiterMin.Value);
        }
        var activeSegmentId = next.ActiveSegmentId;
        var removable = next.Segments
            .Where(s => s.Sealed && !string.Equals(s.SegmentId, activeSegmentId, StringComparison.Ordinal) && s.LastFeedSeq <= cutoff)
            .OrderBy(s => s.FirstFeedSeq).ToList();
        var removeSet = new HashSet<string>(StringComparer.Ordinal);
        if (policy.MaxAgeMs >= 0)
        {
            foreach (var segment in removable)
            {
                var newest = segment.Events.Count == 0 ? 0 : segment.Events.Max(e => e.IngestedAtMs);
                if (newest > 0 && now - newest >= policy.MaxAgeMs) removeSet.Add(segment.SegmentId);
            }
        }
        long projectedBytes;
        int projectedProofs;
        var targetSegments = Math.Max(1, policy.MaxSegments - 1);
        var targetProofs = Math.Max(1, policy.MaxProofs - 1);
        while (true)
        {
            var keptSegments = next.Segments.Where(s => !removeSet.Contains(s.SegmentId)).ToList();
            var removedEventIds = next.Segments.Where(s => removeSet.Contains(s.SegmentId)).SelectMany(s => s.Events).Select(e => e.EventId).ToHashSet(StringComparer.Ordinal);
            var stage = new TeamEventFeedState
            {
                Segments = keptSegments,
                HotProofs = next.HotProofs.Where(p => !removedEventIds.Contains(p.EventId)).ToList(),
                SpilledProofs = next.SpilledProofs.Where(p => !removedEventIds.Contains(p.EventId)).ToList(),
            };
            projectedBytes = ComputeRetainedBytes(stage);
            projectedProofs = stage.HotProofs.Count + stage.SpilledProofs.Count;
            if (keptSegments.Count <= targetSegments && projectedBytes < policy.MaxTotalBytes && projectedProofs <= targetProofs) break;
            var candidate = removable.FirstOrDefault(s => !removeSet.Contains(s.SegmentId));
            if (candidate is null) break;
            removeSet.Add(candidate.SegmentId);
        }
        var removedSegments = next.Segments.Where(s => removeSet.Contains(s.SegmentId)).OrderBy(s => s.FirstFeedSeq).ToList();
        var beforeArchiveCount = previous.ArchiveIndex.Count;
        var beforeProofCount = previous.HotProofs.Count + previous.SpilledProofs.Count;
        var removedProofs = 0;
        var removedArchive = 0;
        var removedBatches = 0;
        if (removedSegments.Count > 0)
        {
            var removedEvents = removedSegments.SelectMany(s => s.Events).ToList();
            var removedEventIds = removedEvents.Select(e => e.EventId).ToHashSet(StringComparer.Ordinal);
            var retainedFloor = next.Segments.Where(s => !removeSet.Contains(s.SegmentId)).SelectMany(s => s.Events).Select(e => e.FeedSeq).DefaultIfEmpty(next.FeedSeq + 1).Min();
            next.Segments.RemoveAll(s => removeSet.Contains(s.SegmentId));
            foreach (var id in removedEventIds) next.ProofByEventId.Remove(id);
            next.ProofByStreamSeq = next.ProofByStreamSeq
                .Where(kv => !removedEventIds.Contains(kv.Value.EventId) && kv.Value.FeedSeq >= retainedFloor)
                .ToDictionary(kv => kv.Key, kv => kv.Value, StringComparer.Ordinal);
            next.HotProofs.RemoveAll(p => removedEventIds.Contains(p.EventId) || p.FeedSeq < retainedFloor);
            next.SpilledProofs.RemoveAll(p => removedEventIds.Contains(p.EventId) || p.FeedSeq < retainedFloor);
            foreach (var segment in removedSegments)
            {
                AppendCompactedRange(next, new TeamEventCompactedRange
                {
                    SegmentId = segment.SegmentId, FirstFeedSeq = segment.FirstFeedSeq, LastFeedSeq = segment.LastFeedSeq, EventCount = segment.Events.Count,
                    Sha256 = OutboxCanonicalizer.Sha256Hex(JsonSerializer.Serialize(segment.Events)),
                }, policy.MaxCompactedRanges);
            }
            next.RetentionFloorSeq = retainedFloor;
            next.CompactedThroughFeedSeq = Math.Max(next.CompactedThroughFeedSeq, removedSegments.Max(s => s.LastFeedSeq));
            foreach (var pair in next.ProcessedBatches.ToList())
            {
                if (protectedIds.Contains(pair.Key)) continue;
                var receipts = pair.Value.Receipts ?? new List<OutboxDeliveryReceipt>();
                var allCompacted = receipts.Count == 0 ? pair.Value.ThroughFeedSeq > 0 && pair.Value.ThroughFeedSeq < retainedFloor
                    : receipts.All(r => r.FeedSeq > 0 && r.FeedSeq < retainedFloor);
                if (allCompacted) { next.ProcessedBatches.Remove(pair.Key); removedBatches++; }
            }
            RebuildArchiveIndexState(next);
            removedProofs = beforeProofCount - (next.HotProofs.Count + next.SpilledProofs.Count);
            removedArchive = beforeArchiveCount - next.ArchiveIndex.Count;
            next.CompactionCount++;
            next.LastRetentionAtMs = now;
            next.LastRetentionRemovedEvents = removedEvents.Count;
            next.LastRetentionRemovedProofs = removedProofs;
        }
        var retainedBytes = ComputeRetainedBytes(next);
        var retainedProofs = next.HotProofs.Count + next.SpilledProofs.Count;
        var capacityExceeded = next.Segments.Count >= policy.MaxSegments || retainedBytes >= policy.MaxTotalBytes || retainedProofs >= policy.MaxProofs;
        next.CapacityExceeded = capacityExceeded;
        var changed = removedSegments.Count > 0;
        if (changed && !request.DryRun)
        {
            _state.State = next;
            try { await _state.WriteStateAsync().ConfigureAwait(true); }
            catch
            {
                _state.State = previous;
                throw new OutboxContractException(TeamEventErrorCodes.RetentionFailed, "retention state write failed", retryable: true);
            }
        }
        var blockedByWatermark = capacityExceeded && (safe is null || removable.All(s => removeSet.Contains(s.SegmentId)));
        var reason = !changed ? (capacityExceeded ? (safe.HasValue ? "capacity_exceeded_protected" : "safe_watermark_required") : "noop")
            : (capacityExceeded ? "compacted_capacity_exceeded" : "compacted");
        return new TeamEventRetentionResult
        {
            Incarnation = next.Incarnation, FeedSeq = next.FeedSeq, RetentionFloorSeq = next.RetentionFloorSeq <= 0 ? 1 : next.RetentionFloorSeq,
            CompactedThroughFeedSeq = next.CompactedThroughFeedSeq, SafeWatermarkUsed = safe, RemovedSegments = removedSegments.Count,
            RemovedEvents = removedSegments.Sum(s => s.Events.Count), RemovedProofs = removedProofs, RemovedArchiveEntries = removedArchive,
            RemovedProcessedBatches = removedBatches, RetainedSegments = next.Segments.Count, RetainedEvents = next.Segments.Sum(s => s.Events.Count),
            RetainedProofs = retainedProofs, RetainedBytes = retainedBytes, CompactedRanges = next.CompactedRanges?.Count ?? 0,
            CapacityExceeded = capacityExceeded, BlockedByWatermark = blockedByWatermark, DryRun = request.DryRun, Idempotent = !changed, Reason = reason,
        };
    }

    public async Task<bool> RebuildArchiveIndexAsync()
    {
        await EnsureInitializedAsync().ConfigureAwait(true);
        await _stateGate.WaitAsync().ConfigureAwait(true);
        try { return await RebuildArchiveIndexCoreAsync().ConfigureAwait(true); }
        finally { _stateGate.Release(); }
    }

    private async Task<bool> RebuildArchiveIndexCoreAsync()
    {
        var previous = Clone(_state.State);
        var next = Clone(_state.State);
        RebuildArchiveIndexState(next);
        _state.State = next;
        try { await _state.WriteStateAsync().ConfigureAwait(true); }
        catch { _state.State = previous; throw; }
        return true;
    }

    public Task<bool> RebuildStateFromProofsAsync() => RebuildArchiveIndexAsync();
}
