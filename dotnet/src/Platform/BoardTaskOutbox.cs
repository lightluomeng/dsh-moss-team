using System.Globalization;
using System.Text;
using System.Text.Json;

namespace DshMossTeam.Platform;

public static class BoardTaskOutboxLimits
{
    public const int DefaultMaxEvents = 256;
    public const int DefaultMaxBytes = 524_288;
    public const int HardMaxEvents = 256;
    public const int HardMaxBytes = 1_048_576;
    public const int MaxPayloadBytes = 1024;
    public const int MaxEnvelopeBytes = 4096;
    public const int MaxRecentAckedBatches = 64;
}

public sealed class OutboxEventDraft
{
    public string EventType { get; set; } = "";
    public string PayloadJson { get; set; } = "";
}

public sealed class PlannedOutboxAppend
{
    public List<OutboxEnvelope> Events { get; set; } = new();
    public ulong NextLocalSeq { get; set; }
    public int NewBytes { get; set; }
    public int AddedBytes { get; set; }
    public ulong NewGeneration { get; set; }
}

public sealed class IssuedOutboxBatch
{
    public string BatchId { get; set; } = "";
    public string LeaseId { get; set; } = "";
    public ulong Generation { get; set; }
    public List<AckedOutboxEntry> Entries { get; set; } = new();
}

public sealed class OutboxAckPlan
{
    public bool AlreadyAcked { get; set; }
    public int DeleteCount { get; set; }
    public int NewBytes { get; set; }
    public ulong NewGeneration { get; set; }
    public ulong NewLastAckedBatchGeneration { get; set; }
    public List<AckedOutboxBatch> NewRecentAckedBatches { get; set; } = new();
    public OutboxAckResult Result { get; set; } = new();
}

public static class BoardTaskActor
{
    public static (string SessionId, string Kind, string? MemberId) Normalize(string? sessionId, string? kind, string? memberId)
    {
        var normalizedKind = string.IsNullOrWhiteSpace(kind) ? "system" : kind.Trim().ToLowerInvariant();
        if (normalizedKind is not ("session" or "user" or "system")) throw BoardTaskErrors.Fail("outbox_actor_invalid", "actorKind must be session|user|system");
        string? normalizedSession = string.IsNullOrWhiteSpace(sessionId) ? null : sessionId.Trim();
        if (normalizedSession is not null && (normalizedSession.Length > 128 || normalizedSession.Any(char.IsControl))) throw BoardTaskErrors.Fail("outbox_actor_invalid", "actorSessionId exceeds 128 characters or contains control characters");
        if (normalizedKind != "system" && normalizedSession is null) throw BoardTaskErrors.Fail("outbox_actor_invalid", "actorSessionId is required for session/user actors");
        if (normalizedSession is null) normalizedSession = "system";
        string? normalizedMember = string.IsNullOrWhiteSpace(memberId) ? null : memberId.Trim();
        if (normalizedMember is not null && (normalizedMember.Length > 128 || normalizedMember.Any(char.IsControl))) throw BoardTaskErrors.Fail("outbox_actor_invalid", "actorMemberId exceeds 128 characters or contains control characters");
        return (normalizedSession!, normalizedKind, normalizedMember);
    }
}

public static class BoardTaskEventCatalog
{
    public static readonly HashSet<string> AllowedA2Types = new(StringComparer.Ordinal)
    {
        "task.created", "task.field.changed", "task.moved", "task.reparented",
    };

    private static readonly string[] Kinds = ["scenario", "module", "analysis", "impl", "report"];
    private static readonly string[] Statuses = ["todo", "inprocess", "completed"];
    private static readonly string[] FieldChangedFields = ["title", "brief", "detail", "outcome", "status", "agent", "kind", "weight", "refs", "reason", "delayedUntil", "mailbox", "stage", "flow"];

    public static string CanonicalPayload(Dictionary<string, object?> payload)
    {
        var canonical = OutboxCanonicalizer.CanonicalizeObject(payload);
        if (Encoding.UTF8.GetByteCount(canonical) > BoardTaskOutboxLimits.MaxPayloadBytes) throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, "payloadJson exceeds 1024 UTF-8 bytes");
        return canonical;
    }

    public static string ValidatePayload(string eventType, string payloadJson)
    {
        if (!AllowedA2Types.Contains(eventType) && !TaskLifecycleValidation.Supports(eventType)) throw new OutboxContractException(OutboxErrorCodes.EventTypeUnregistered, $"event type '{eventType}' is not registered");
        if (string.IsNullOrEmpty(payloadJson) || Encoding.UTF8.GetByteCount(payloadJson) > BoardTaskOutboxLimits.MaxPayloadBytes) throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, "payloadJson exceeds 1024 UTF-8 bytes");
        JsonDocument document;
        try { document = JsonDocument.Parse(payloadJson); }
        catch (JsonException ex) { throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "payloadJson is not valid JSON", inner: ex); }
        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "payloadJson must be a JSON object");
            var canonical = OutboxCanonicalizer.Canonicalize(root);
            if (!string.Equals(canonical, payloadJson, StringComparison.Ordinal)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "payloadJson is not canonical");
            if (AllowedA2Types.Contains(eventType)) ValidateSchema(eventType, root);
            else TaskLifecycleValidation.Validate(eventType, root);
        }
        return payloadJson;
    }

    private static void ValidateSchema(string eventType, JsonElement root)
    {
        switch (eventType)
        {
            case "task.created":
                RequireClosed(root, ["taskId", "parentId", "titleShort", "kind", "order", "weight", "status", "stage", "flow", "owner"], ["taskId", "parentId", "titleShort", "kind", "order", "weight", "status", "stage", "flow"]);
                RequireString(root, "taskId", 1, 128, nullable: false);
                RequireString(root, "parentId", 1, 128, nullable: true);
                RequireString(root, "titleShort", 1, 120, nullable: false);
                RequireEnum(root, "kind", Kinds);
                RequireInteger(root, "order", 0, int.MaxValue);
                RequireInteger(root, "weight", 1, 5);
                RequireEnum(root, "status", Statuses);
                RequireString(root, "stage", 1, 64, nullable: true);
                RequireString(root, "flow", 1, 64, nullable: true);
                if (root.TryGetProperty("owner", out _)) RequireString(root, "owner", 1, 128, nullable: true);
                break;
            case "task.field.changed":
                RequireClosed(root, ["taskId", "changed"], ["taskId", "changed"]);
                RequireString(root, "taskId", 1, 128, nullable: false);
                if (!root.TryGetProperty("changed", out var changed) || changed.ValueKind != JsonValueKind.Object) throw SchemaError("changed object is required");
                RequireClosed(changed, ["field", "valuePreview", "oldPreview"], ["field", "valuePreview"]);
                RequireEnum(changed, "field", FieldChangedFields);
                RequirePreviewValue(changed, "valuePreview", required: true);
                if (changed.TryGetProperty("oldPreview", out _)) RequirePreviewValue(changed, "oldPreview", required: false);
                break;
            case "task.moved":
            case "task.reparented":
                RequireClosed(root, ["taskId", "parentId", "oldParentId", "order", "oldOrder"], ["taskId", "parentId", "oldParentId", "order", "oldOrder"]);
                RequireString(root, "taskId", 1, 128, nullable: false);
                RequireString(root, "parentId", 1, 128, nullable: true);
                RequireString(root, "oldParentId", 1, 128, nullable: true);
                RequireInteger(root, "order", 0, int.MaxValue);
                if (root.TryGetProperty("oldOrder", out var oldOrder) && oldOrder.ValueKind != JsonValueKind.Null)
                {
                    if (!oldOrder.TryGetInt64(out var oldValue) || oldValue < 0) throw SchemaError("oldOrder must be a non-negative integer or null");
                }
                break;
            default:
                throw new OutboxContractException(OutboxErrorCodes.EventTypeUnregistered, $"event type '{eventType}' is not registered");
        }
    }

    private static OutboxContractException SchemaError(string message) => new(OutboxErrorCodes.PayloadNotCanonical, message);

    private static void RequireClosed(JsonElement obj, string[] allowed, string[] required)
    {
        var allowedSet = new HashSet<string>(allowed, StringComparer.Ordinal);
        foreach (var property in obj.EnumerateObject())
        {
            if (!allowedSet.Contains(property.Name)) throw SchemaError($"unexpected property '{property.Name}'");
        }
        foreach (var name in required)
        {
            if (!obj.TryGetProperty(name, out _)) throw SchemaError($"missing required property '{name}'");
        }
    }

    private static void RequireString(JsonElement obj, string name, int minRunes, int maxRunes, bool nullable)
    {
        if (!obj.TryGetProperty(name, out var value)) return;
        if (value.ValueKind == JsonValueKind.Null)
        {
            if (nullable) return;
            throw SchemaError($"property '{name}' cannot be null");
        }
        if (value.ValueKind != JsonValueKind.String) throw SchemaError($"property '{name}' must be a string");
        var text = value.GetString() ?? "";
        var runes = BoardTaskValidation.CountRunes(text);
        if (runes < minRunes || runes > maxRunes) throw SchemaError($"property '{name}' length is out of range");
    }

    private static void RequireEnum(JsonElement obj, string name, string[] values)
    {
        if (!obj.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String) throw SchemaError($"property '{name}' must be a string");
        if (!values.Contains(value.GetString() ?? "", StringComparer.Ordinal)) throw SchemaError($"property '{name}' has unsupported value");
    }

    private static void RequireInteger(JsonElement obj, string name, long min, long max)
    {
        if (!obj.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var number) || number < min || number > max) throw SchemaError($"property '{name}' must be an integer in range");
    }

    private static void RequirePreviewValue(JsonElement obj, string name, bool required)
    {
        if (!obj.TryGetProperty(name, out var value))
        {
            if (required) throw SchemaError($"missing property '{name}'");
            return;
        }
        switch (value.ValueKind)
        {
            case JsonValueKind.Null:
            case JsonValueKind.True:
            case JsonValueKind.False:
                return;
            case JsonValueKind.Number:
                if (!value.TryGetInt64(out _)) throw SchemaError($"property '{name}' number must be int64");
                return;
            case JsonValueKind.String:
                if (BoardTaskValidation.CountRunes(value.GetString() ?? "") > 120) throw SchemaError($"property '{name}' exceeds 120 code points");
                return;
            default:
                throw SchemaError($"property '{name}' has unsupported type");
        }
    }
}

public static class BoardTaskEventPayloads
{
    private static string? PreviewOrNull(string? value) => string.IsNullOrWhiteSpace(value) ? null : BoardTaskValidation.Truncate(value, 120, 480);

    private static Dictionary<string, object?> Changed(string taskId, string field, object? valuePreview, object? oldPreview) => new()
    {
        ["taskId"] = taskId,
        ["changed"] = new Dictionary<string, object?> { ["field"] = field, ["valuePreview"] = valuePreview, ["oldPreview"] = oldPreview },
    };

    public static OutboxEventDraft TaskCreated(TaskSpec spec, int order)
    {
        var payload = new Dictionary<string, object?>
        {
            ["taskId"] = spec.TaskId,
            ["parentId"] = spec.ParentId,
            ["titleShort"] = BoardTaskValidation.Truncate(spec.Title, 120, 480),
            ["kind"] = spec.Kind,
            ["order"] = order,
            ["weight"] = spec.Weight,
            ["status"] = spec.Status,
            ["stage"] = spec.Stage,
            ["flow"] = spec.Flow,
            ["owner"] = string.IsNullOrWhiteSpace(spec.Agent) ? spec.OwnerMemberId : spec.Agent,
        };
        return new OutboxEventDraft { EventType = "task.created", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(payload) };
    }

    public static OutboxEventDraft MoveEvent(bool reparented, string taskId, string? parentId, string? oldParentId, int order, int oldOrder)
    {
        var payload = new Dictionary<string, object?>
        {
            ["taskId"] = taskId, ["parentId"] = parentId, ["oldParentId"] = oldParentId, ["order"] = order, ["oldOrder"] = oldOrder,
        };
        return new OutboxEventDraft { EventType = reparented ? "task.reparented" : "task.moved", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(payload) };
    }

    public static List<OutboxEventDraft> TaskUpdated(TaskState before, TaskState after)
    {
        var drafts = new List<OutboxEventDraft>();
        var taskId = after.TaskId;
        if (!string.Equals(before.Title, after.Title, StringComparison.Ordinal)) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "title", BoardTaskValidation.Truncate(after.Title, 120, 480), BoardTaskValidation.Truncate(before.Title, 120, 480))) });
        if (!string.Equals(before.Brief, after.Brief, StringComparison.Ordinal)) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "brief", PreviewOrNull(after.Brief), PreviewOrNull(before.Brief))) });
        if (!string.Equals(before.Detail, after.Detail, StringComparison.Ordinal) || !string.Equals(before.DetailRef, after.DetailRef, StringComparison.Ordinal))
        {
            var newDetail = !string.IsNullOrEmpty(after.Detail) ? after.Detail : after.DetailRef;
            var oldDetail = !string.IsNullOrEmpty(before.Detail) ? before.Detail : before.DetailRef;
            drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "detail", PreviewOrNull(newDetail), PreviewOrNull(oldDetail))) });
        }
        if (before.Weight != after.Weight) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "weight", after.Weight, before.Weight)) });
        if (!string.Equals(before.Kind, after.Kind, StringComparison.Ordinal)) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "kind", after.Kind, before.Kind)) });
        if (!string.Equals(before.Status, after.Status, StringComparison.Ordinal)) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "status", after.Status, before.Status)) });
        if (!string.Equals(before.Stage, after.Stage, StringComparison.Ordinal)) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "stage", after.Stage, before.Stage)) });
        if (!string.Equals(before.Flow, after.Flow, StringComparison.Ordinal)) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "flow", after.Flow, before.Flow)) });
        var oldOwner = string.IsNullOrWhiteSpace(before.Agent) ? (string.IsNullOrWhiteSpace(before.OwnerMemberId) ? before.OwnerSessionId : before.OwnerMemberId) : before.Agent;
        var newOwner = string.IsNullOrWhiteSpace(after.Agent) ? (string.IsNullOrWhiteSpace(after.OwnerMemberId) ? after.OwnerSessionId : after.OwnerMemberId) : after.Agent;
        if (!string.Equals(oldOwner, newOwner, StringComparison.Ordinal)) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "agent", newOwner, oldOwner)) });
        if (!before.Refs.SequenceEqual(after.Refs, StringComparer.Ordinal)) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "refs", $"count:{after.Refs.Count}", $"count:{before.Refs.Count}")) });
        if (before.Mailbox != after.Mailbox) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "mailbox", after.Mailbox, before.Mailbox)) });
        if (before.DelayedUntilMs != after.DelayedUntilMs) drafts.Add(new OutboxEventDraft { EventType = "task.field.changed", PayloadJson = BoardTaskEventCatalog.CanonicalPayload(Changed(taskId, "delayedUntil", after.DelayedUntilMs, before.DelayedUntilMs)) });
        return drafts;
    }
}

public static class OutboxEngine
{
    public static PlannedOutboxAppend PlanAppend(
        IReadOnlyList<OutboxEnvelope> currentOutbox,
        int currentBytes,
        ulong nextLocalSeq,
        ulong currentGeneration,
        int maxEvents,
        int maxBytes,
        string sourceGrainKey,
        string streamId,
        IReadOnlyList<OutboxEventDraft> drafts,
        string? actorSessionId,
        string? actorKind,
        string? actorMemberId,
        long occurredAtMs,
        string? commandId)
    {
        ValidateLimits(maxEvents, maxBytes);
        ValidateOutboxList(currentOutbox, currentBytes);
        var actor = BoardTaskActor.Normalize(actorSessionId, actorKind, actorMemberId);
        if (drafts.Count == 0)
        {
            return new PlannedOutboxAppend { Events = new List<OutboxEnvelope>(), NextLocalSeq = nextLocalSeq, NewBytes = currentBytes, AddedBytes = 0, NewGeneration = currentGeneration };
        }
        var events = new List<OutboxEnvelope>(drafts.Count);
        var addedBytes = 0;
        for (var i = 0; i < drafts.Count; i++)
        {
            var draft = drafts[i];
            var payload = BoardTaskEventCatalog.ValidatePayload(draft.EventType, draft.PayloadJson);
            var envelope = new OutboxEnvelope
            {
                SourceGrainKey = sourceGrainKey,
                StreamId = streamId,
                LocalSeq = nextLocalSeq + (ulong)i,
                EventId = "evt-" + Guid.NewGuid().ToString("N"),
                EventType = draft.EventType,
                TypeVersion = 1,
                OccurredAtMs = occurredAtMs,
                ActorSessionId = actor.SessionId,
                ActorKind = actor.Kind,
                ActorMemberId = actor.MemberId,
                CommandId = commandId,
                PayloadJson = payload,
                PayloadHash = OutboxCanonicalizer.PayloadHash(payload),
            };
            var bytes = OutboxCanonicalizer.EnvelopeBytes(envelope);
            if (bytes > BoardTaskOutboxLimits.MaxEnvelopeBytes) throw BoardTaskErrors.Fail("outbox_event_too_large", $"envelope bytes {bytes} exceeds {BoardTaskOutboxLimits.MaxEnvelopeBytes}");
            addedBytes += bytes;
            events.Add(envelope);
        }
        var newCount = (long)currentOutbox.Count + events.Count;
        var newBytes = (long)currentBytes + addedBytes;
        if (newCount > maxEvents || newBytes > maxBytes)
        {
            throw BoardTaskErrors.Fail("outbox_backpressure", $"retryable=true;retryAfterMs=1000;limitEvents={maxEvents};limitBytes={maxBytes};currentEvents={currentOutbox.Count};currentBytes={currentBytes};neededEvents={events.Count};neededBytes={addedBytes}");
        }
        return new PlannedOutboxAppend
        {
            Events = events,
            NextLocalSeq = nextLocalSeq + (ulong)events.Count,
            NewBytes = (int)newBytes,
            AddedBytes = addedBytes,
            NewGeneration = currentGeneration + 1,
        };
    }

    public static void ValidateLimits(int maxEvents, int maxBytes)
    {
        if (maxEvents <= 0 || maxEvents > BoardTaskOutboxLimits.HardMaxEvents || maxBytes <= 0 || maxBytes > BoardTaskOutboxLimits.HardMaxBytes)
            throw BoardTaskErrors.Fail("outbox_corrupt", $"invalid outbox limits events={maxEvents} bytes={maxBytes}");
    }

    public static void ValidateOutboxList(IReadOnlyList<OutboxEnvelope> entries, int outboxBytes)
    {
        if (outboxBytes < 0) throw new InvalidOperationException("board_task_command:outbox_corrupt: negative outbox bytes");
        long bytes = 0;
        ulong previousSeq = 0;
        foreach (var entry in entries)
        {
            if (entry.LocalSeq == 0 || (previousSeq != 0 && entry.LocalSeq != previousSeq + 1)) throw BoardTaskErrors.Fail("outbox_corrupt", "outbox localSeq is not contiguous");
            previousSeq = entry.LocalSeq;
            bytes += OutboxCanonicalizer.EnvelopeBytes(entry);
        }
        if (bytes != outboxBytes) throw BoardTaskErrors.Fail("outbox_corrupt", $"outbox bytes mismatch expected {bytes}, state {outboxBytes}");
    }

    public static OutboxBatch TakeSlice(OutboxSourceCommittedSnapshot snapshot, string sourceGrainKey, string streamId, string leaseId, int maxEvents, int maxBytes)
    {
        ValidateTakeArguments(leaseId, maxEvents, maxBytes);
        if (!string.Equals(snapshot.SourceGrainKey, sourceGrainKey, StringComparison.Ordinal) || !string.Equals(snapshot.StreamId, streamId, StringComparison.Ordinal)) throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "committed snapshot source/stream mismatch");
        ValidateOutboxList(snapshot.Entries, snapshot.OutboxBytes);
        var selected = new List<OutboxEnvelope>();
        var bytes = 0;
        foreach (var entry in snapshot.Entries.OrderBy(e => e.LocalSeq))
        {
            if (selected.Count >= maxEvents) break;
            var entryBytes = OutboxCanonicalizer.EnvelopeBytes(entry);
            if (selected.Count == 0 && entryBytes > maxBytes) throw new OutboxContractException(OutboxErrorCodes.BatchTooLarge, $"first outbox entry is {entryBytes} bytes, exceeding maxBytes {maxBytes}");
            if (bytes + entryBytes > maxBytes) break;
            selected.Add(entry);
            bytes += entryBytes;
        }
        if (selected.Count == 0)
        {
            return new OutboxBatch { BatchId = "", SourceGrainKey = sourceGrainKey, StreamId = streamId, Generation = snapshot.Generation, LeaseId = leaseId, IsEmpty = true, Entries = new List<OutboxEnvelope>(), ByteCount = 0 };
        }
        var receiptsForBatch = selected.Select(e => new OutboxDeliveryReceipt { EventId = e.EventId, LocalSeq = e.LocalSeq, FeedSeq = 1, PayloadHash = e.PayloadHash }).ToList();
        var batchId = ComputeBatchId(sourceGrainKey, streamId, leaseId, snapshot.Generation, receiptsForBatch);
        return new OutboxBatch
        {
            BatchId = batchId, SourceGrainKey = sourceGrainKey, StreamId = streamId, Generation = snapshot.Generation, LeaseId = leaseId, IsEmpty = false,
            Entries = selected.Select(CopyEnvelope).ToList(), ByteCount = bytes,
        };
    }

    public static void ValidateTakeArguments(string leaseId, int maxEvents, int maxBytes)
    {
        if (string.IsNullOrWhiteSpace(leaseId) || leaseId.Length > 128 || leaseId.Any(char.IsControl)) throw new OutboxContractException(OutboxErrorCodes.SnapshotInvalidRequest, "leaseId must be 1-128 non-control characters");
        if (maxEvents < 1 || maxEvents > BoardTaskOutboxLimits.HardMaxEvents) throw new OutboxContractException(OutboxErrorCodes.SnapshotInvalidRequest, "maxEvents must be 1..256");
        if (maxBytes < 1 || maxBytes > BoardTaskOutboxLimits.HardMaxBytes) throw new OutboxContractException(OutboxErrorCodes.SnapshotInvalidRequest, "maxBytes must be 1..1048576");
    }

    public static string ComputeBatchId(string sourceGrainKey, string streamId, string leaseId, ulong generation, IReadOnlyList<OutboxDeliveryReceipt> receipts)
    {
        var sb = new StringBuilder("ob1\n");
        sb.Append(sourceGrainKey).Append('\n').Append(streamId).Append('\n').Append(leaseId).Append('\n').Append(generation.ToString(CultureInfo.InvariantCulture)).Append('\n');
        foreach (var receipt in receipts) sb.Append(receipt.LocalSeq.ToString(CultureInfo.InvariantCulture)).Append('|').Append(receipt.EventId).Append('|').Append(receipt.PayloadHash).Append('\n');
        return "ob1-" + OutboxCanonicalizer.Sha256Hex(sb.ToString());
    }

    public static OutboxAckPlan PlanAck(
        string sourceGrainKey,
        string streamId,
        IReadOnlyList<OutboxEnvelope> entries,
        int outboxBytes,
        ulong outboxGeneration,
        ulong lastAckedBatchGeneration,
        IReadOnlyList<AckedOutboxBatch> recentAckedBatches,
        string? batchId,
        List<OutboxDeliveryReceipt>? receipts,
        List<string>? payloadHashes,
        ulong generation,
        string? leaseId,
        IssuedOutboxBatch? issuedBatch,
        long nowMs)
    {
        ValidateOutboxList(entries, outboxBytes);
        if (string.IsNullOrWhiteSpace(batchId)) throw new OutboxContractException(OutboxErrorCodes.InvalidBatch, "batchId is required");
        if (receipts is null || receipts.Count == 0) throw new OutboxContractException(OutboxErrorCodes.ReceiptsRequired, "receipts are required");
        if (payloadHashes is null || payloadHashes.Count != receipts.Count) throw new OutboxContractException(OutboxErrorCodes.BatchIncomplete, "receipts and payloadHashes count mismatch");
        if (receipts.Any(r => r is null)) throw new OutboxContractException(OutboxErrorCodes.ReceiptsRequired, "receipt entries are required");
        for (var i = 0; i < receipts.Count; i++)
        {
            if (!string.Equals(receipts[i].PayloadHash, payloadHashes![i], StringComparison.Ordinal)) throw new OutboxContractException(OutboxErrorCodes.PayloadHashMismatch, "receipt and payloadHashes payload hash mismatch");
        }
        var recent = recentAckedBatches?.FirstOrDefault(b => string.Equals(b.BatchId, batchId, StringComparison.Ordinal));
        if (recent is not null)
        {
            if (recent.Entries.Count == receipts.Count && recent.Entries.Select(e => (e.EventId, e.LocalSeq, e.PayloadHash)).SequenceEqual(receipts.Select(r => (r.EventId, r.LocalSeq, r.PayloadHash))))
            {
                return new OutboxAckPlan
                {
                    AlreadyAcked = true,
                    DeleteCount = 0,
                    NewBytes = outboxBytes,
                    NewGeneration = outboxGeneration,
                    NewLastAckedBatchGeneration = lastAckedBatchGeneration,
                    NewRecentAckedBatches = recentAckedBatches!.ToList(),
                    Result = new OutboxAckResult { Status = "already_acked", BatchId = batchId, AckedGeneration = outboxGeneration, AckedThroughLocalSeq = receipts[^1].LocalSeq, AckedCount = 0, RemainingCount = entries.Count, OutboxEmpty = entries.Count == 0 },
                };
            }
        }
        if (string.IsNullOrWhiteSpace(leaseId)) throw new OutboxContractException(OutboxErrorCodes.LeaseMismatch, "leaseId is required for ack validation");
        if (issuedBatch is not null)
        {
            if (!string.Equals(leaseId, issuedBatch.LeaseId, StringComparison.Ordinal)) throw new OutboxContractException(OutboxErrorCodes.LeaseMismatch, "leaseId does not match the issued batch");
            if (generation != issuedBatch.Generation) throw new OutboxContractException(OutboxErrorCodes.SnapshotGenerationInvalid, "generation does not match the issued batch");
            if (receipts.Count != issuedBatch.Entries.Count) throw new OutboxContractException(OutboxErrorCodes.BatchIncomplete, "receipts must cover the whole issued batch");
            if (!issuedBatch.Entries.Select(e => (e.EventId, e.LocalSeq, e.PayloadHash)).SequenceEqual(receipts.Select(r => (r.EventId, r.LocalSeq, r.PayloadHash)))) throw new OutboxContractException(OutboxErrorCodes.InvalidBatch, "receipts do not match the issued batch");
        }
        if (generation > outboxGeneration) throw new OutboxContractException(OutboxErrorCodes.SnapshotGenerationInvalid, "generation is newer than current outbox generation");
        if (generation < lastAckedBatchGeneration) throw new OutboxContractException(OutboxErrorCodes.StaleBatch, "generation is older than last acked generation");
        var computedBatchId = ComputeBatchId(sourceGrainKey, streamId, leaseId, generation, receipts);
        if (!string.Equals(computedBatchId, batchId, StringComparison.Ordinal)) throw new OutboxContractException(OutboxErrorCodes.InvalidBatch, "batchId does not match receipts/source/stream/lease/generation");
        for (var i = 0; i < receipts.Count; i++)
        {
            var receipt = receipts[i];
            if (receipt.FeedSeq <= 0) throw new OutboxContractException(OutboxErrorCodes.AckGap, "receipt feedSeq must be positive");
            if (receipt.LocalSeq == 0 || (i > 0 && receipt.LocalSeq != receipts[i - 1].LocalSeq + 1)) throw new OutboxContractException(OutboxErrorCodes.AckGap, "receipts localSeq must be contiguous and ordered");
            if (string.IsNullOrEmpty(receipt.EventId)) throw new OutboxContractException(OutboxErrorCodes.UnknownEntry, "receipt eventId is required");
        }
        if (entries.Count < receipts.Count) throw new OutboxContractException(OutboxErrorCodes.PrefixMismatch, "receipts exceed current outbox prefix");
        long removedBytes = 0;
        for (var i = 0; i < receipts.Count; i++)
        {
            var current = entries[i];
            var receipt = receipts[i];
            if (current.LocalSeq != receipt.LocalSeq || !string.Equals(current.EventId, receipt.EventId, StringComparison.Ordinal))
            {
                if (!entries.Any(e => string.Equals(e.EventId, receipt.EventId, StringComparison.Ordinal))) throw new OutboxContractException(OutboxErrorCodes.UnknownEntry, "receipt event does not exist in current outbox");
                throw new OutboxContractException(OutboxErrorCodes.PrefixMismatch, "receipts do not match the current outbox prefix");
            }
            if (!string.Equals(current.PayloadHash, receipt.PayloadHash, StringComparison.Ordinal)) throw new OutboxContractException(OutboxErrorCodes.PayloadHashMismatch, "receipt payloadHash does not match current outbox entry");
            removedBytes += OutboxCanonicalizer.EnvelopeBytes(current);
        }
        var newBytes = outboxBytes - (int)removedBytes;
        if (newBytes < 0) throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "outbox bytes would become negative");
        var recentCopy = recentAckedBatches?.Select(CopyAckedBatch).ToList() ?? new List<AckedOutboxBatch>();
        recentCopy.Add(new AckedOutboxBatch
        {
            BatchId = batchId!, Generation = generation, AckedAtMs = nowMs,
            Entries = receipts.Select(r => new AckedOutboxEntry { EventId = r.EventId, LocalSeq = r.LocalSeq, PayloadHash = r.PayloadHash }).ToList(),
        });
        if (recentCopy.Count > BoardTaskOutboxLimits.MaxRecentAckedBatches) recentCopy.RemoveRange(0, recentCopy.Count - BoardTaskOutboxLimits.MaxRecentAckedBatches);
        var newGeneration = outboxGeneration + 1;
        var remaining = entries.Count - receipts.Count;
        return new OutboxAckPlan
        {
            AlreadyAcked = false,
            DeleteCount = receipts.Count,
            NewBytes = newBytes,
            NewGeneration = newGeneration,
            NewLastAckedBatchGeneration = Math.Max(lastAckedBatchGeneration, generation),
            NewRecentAckedBatches = recentCopy,
            Result = new OutboxAckResult
            {
                Status = "acked", BatchId = batchId, AckedGeneration = newGeneration, AckedThroughLocalSeq = receipts[^1].LocalSeq,
                AckedCount = receipts.Count, RemainingCount = remaining, OutboxEmpty = remaining == 0,
            },
        };
    }

    public static OutboxEnvelope CopyEnvelope(OutboxEnvelope e) => new()
    {
        SourceGrainKey = e.SourceGrainKey, StreamId = e.StreamId, LocalSeq = e.LocalSeq, EventId = e.EventId, EventType = e.EventType, TypeVersion = e.TypeVersion,
        OccurredAtMs = e.OccurredAtMs, ActorSessionId = e.ActorSessionId, ActorKind = e.ActorKind, ActorMemberId = e.ActorMemberId, CommandId = e.CommandId,
        PayloadJson = e.PayloadJson, PayloadHash = e.PayloadHash,
    };

    public static AckedOutboxBatch CopyAckedBatch(AckedOutboxBatch b) => new()
    {
        BatchId = b.BatchId, Generation = b.Generation, AckedAtMs = b.AckedAtMs,
        Entries = (b.Entries ?? new()).Select(e => new AckedOutboxEntry { EventId = e.EventId, LocalSeq = e.LocalSeq, PayloadHash = e.PayloadHash }).ToList(),
    };
}
