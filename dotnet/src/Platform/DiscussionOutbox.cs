using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace DshMossTeam.Platform;

public static class OutboxRules
{
    public const int MaxEventsHard = 256;
    public const int MaxBytesHard = 1_048_576;
    public const int DefaultMaxEvents = 128;
    public const int DefaultMaxBytes = 524_288;
    public const int MaxPayloadBytes = 1024;
    public const int MaxEnvelopeBytes = 4096;
    public const int MaxRecentAckedBatches = 64;
    public const int DefaultRetryAfterMs = 1_000;
}

public static class OutboxEvents
{
    public const string DiscussionUpdated = "discussion.updated";
    public const string TaskCommentAdded = "task.comment.added";
    public const string AttachmentIndexed = "attachment.indexed";
    public const string AttachmentVersionAdded = "attachment.version.added";
    public const string AttachmentStatusChanged = "attachment.status.changed";
    public const int V1 = 1;

    public static bool IsRegistered(string eventType, int typeVersion) =>
        typeVersion == V1 && (eventType == DiscussionUpdated || eventType == TaskCommentAdded
            || eventType == AttachmentIndexed || eventType == AttachmentVersionAdded || eventType == AttachmentStatusChanged);

    public static void RequireRegistered(string eventType, int typeVersion)
    {
        if (typeVersion != V1) throw DiscussionErrors.Fail("event_type_version_unsupported", $"event type {eventType} version {typeVersion} 未支持");
        if (!IsRegistered(eventType, typeVersion)) throw DiscussionErrors.Fail("event_type_unregistered", $"event type 未登记：{eventType}");
    }
}

public static class DiscussionOutboxTestHooks
{
    public static int? MaxEvents { get; set; }
    public static int? MaxBytes { get; set; }
    public static bool AllowDirectRead { get; set; }
    public static Dictionary<string, OutboxSourceCommittedSnapshot> TestSnapshots { get; } = new(StringComparer.Ordinal);
    public static void Reset() { MaxEvents = null; MaxBytes = null; AllowDirectRead = false; TestSnapshots.Clear(); }
}

public static class OutboxEnvelopeFactory
{
    private static readonly UTF8Encoding Utf8NoBom = new(false);

    public static OutboxEnvelope BuildEnvelope(string sourceGrainKey, string streamId, ulong localSeq, string eventType, int typeVersion, long occurredAtMs, string actorKind, string? actorSessionId, string? actorMemberId, string? commandId, IReadOnlyDictionary<string, object?> payload)
    {
        return BuildEnvelopeWithId("evt-" + Guid.NewGuid().ToString("N"), sourceGrainKey, streamId, localSeq, eventType, typeVersion, occurredAtMs, actorKind, actorSessionId, actorMemberId, commandId, payload);
    }

    public static OutboxEnvelope BuildEnvelopeWithId(string eventId, string sourceGrainKey, string streamId, ulong localSeq, string eventType, int typeVersion, long occurredAtMs, string actorKind, string? actorSessionId, string? actorMemberId, string? commandId, IReadOnlyDictionary<string, object?> payload)
    {
        OutboxEvents.RequireRegistered(eventType, typeVersion);
        string payloadJson;
        try
        {
            payloadJson = OutboxCanonicalizer.CanonicalizeObject(payload);
        }
        catch (OutboxContractException ex)
        {
            throw DiscussionErrors.Fail("outbox_payload_not_canonical", ex.Message);
        }
        if (Utf8NoBom.GetByteCount(payloadJson) > OutboxRules.MaxPayloadBytes) throw DiscussionErrors.Fail("outbox_event_too_large", $"payloadJson 超过 {OutboxRules.MaxPayloadBytes} 字节");
        var envelope = new OutboxEnvelope
        {
            SourceGrainKey = sourceGrainKey,
            StreamId = streamId,
            LocalSeq = localSeq,
            EventId = eventId,
            EventType = eventType,
            TypeVersion = typeVersion,
            OccurredAtMs = occurredAtMs,
            ActorSessionId = actorSessionId,
            ActorKind = string.IsNullOrWhiteSpace(actorKind) ? "system" : actorKind,
            ActorMemberId = actorMemberId,
            CommandId = commandId,
            PayloadJson = payloadJson,
            PayloadHash = OutboxCanonicalizer.PayloadHash(payloadJson),
        };
        ValidateEnvelope(envelope);
        return envelope;
    }

    public static void ValidateEnvelope(OutboxEnvelope envelope)
    {
        if (string.IsNullOrWhiteSpace(envelope.SourceGrainKey) || envelope.SourceGrainKey.Length > 160) throw DiscussionErrors.Fail("outbox_event_too_large", "sourceGrainKey 非法");
        if (string.IsNullOrWhiteSpace(envelope.StreamId) || envelope.StreamId.Length > 160) throw DiscussionErrors.Fail("outbox_event_too_large", "streamId 非法");
        if (envelope.LocalSeq < 1) throw DiscussionErrors.Fail("outbox_event_too_large", "localSeq 必须 ≥1");
        if (string.IsNullOrWhiteSpace(envelope.EventId) || envelope.EventId.Length < 8 || envelope.EventId.Length > 64 || envelope.EventId.Any(c => !(char.IsLetterOrDigit(c) || c == '_' || c == '-'))) throw DiscussionErrors.Fail("outbox_event_too_large", "eventId 非法");
        OutboxEvents.RequireRegistered(envelope.EventType, envelope.TypeVersion);
        if (envelope.OccurredAtMs < 0) throw DiscussionErrors.Fail("outbox_event_too_large", "occurredAtMs 非法");
        var kind = envelope.ActorKind ?? "";
        if (kind is not ("session" or "user" or "system")) throw DiscussionErrors.Fail("outbox_actor_invalid", "actorKind 必须是 session/user/system");
        if (kind is "session" or "user" && string.IsNullOrWhiteSpace(envelope.ActorSessionId)) throw DiscussionErrors.Fail("outbox_actor_invalid", "actorSessionId 必填");
        if (envelope.ActorSessionId is { Length: > 128 } || envelope.ActorMemberId is { Length: > 128 } || envelope.CommandId is { Length: > 128 }) throw DiscussionErrors.Fail("outbox_event_too_large", "actor/commandId 超长");
        if (string.IsNullOrEmpty(envelope.PayloadJson) || envelope.PayloadJson[0] != '{') throw DiscussionErrors.Fail("outbox_payload_not_canonical", "payloadJson 必须是 JSON object");
        if (Utf8NoBom.GetByteCount(envelope.PayloadJson) > OutboxRules.MaxPayloadBytes) throw DiscussionErrors.Fail("outbox_event_too_large", "payloadJson 超长");
        if (!string.Equals(envelope.PayloadHash, OutboxCanonicalizer.PayloadHash(envelope.PayloadJson), StringComparison.Ordinal)) throw DiscussionErrors.Fail("outbox_payload_hash_mismatch", "payloadHash 不匹配");
        var canonical = OutboxCanonicalizer.CanonicalizeObject(System.Text.Json.JsonSerializer.Deserialize<Dictionary<string, object?>>(envelope.PayloadJson));
        if (!string.Equals(canonical, envelope.PayloadJson, StringComparison.Ordinal)) throw DiscussionErrors.Fail("outbox_payload_not_canonical", "payloadJson 非 canonical");
        if (OutboxCanonicalizer.EnvelopeBytes(envelope) > OutboxRules.MaxEnvelopeBytes) throw DiscussionErrors.Fail("outbox_event_too_large", "envelope 超长");
    }

    public static OutboxEnvelope CloneEnvelope(OutboxEnvelope source) => new()
    {
        SourceGrainKey = source.SourceGrainKey,
        StreamId = source.StreamId,
        LocalSeq = source.LocalSeq,
        EventId = source.EventId,
        EventType = source.EventType,
        TypeVersion = source.TypeVersion,
        OccurredAtMs = source.OccurredAtMs,
        ActorSessionId = source.ActorSessionId,
        ActorKind = source.ActorKind,
        ActorMemberId = source.ActorMemberId,
        CommandId = source.CommandId,
        PayloadJson = source.PayloadJson,
        PayloadHash = source.PayloadHash,
    };

    public static string BuildBatchId(string sourceGrainKey, string streamId, string leaseId, ulong generation, IEnumerable<OutboxEnvelope> entries)
    {
        var tuple = new StringBuilder();
        tuple.Append("ob1\n").Append(sourceGrainKey).Append('\n').Append(streamId).Append('\n').Append(leaseId).Append('\n').Append(generation.ToString(CultureInfo.InvariantCulture)).Append('\n');
        foreach (var entry in entries)
        {
            tuple.Append(entry.LocalSeq.ToString(CultureInfo.InvariantCulture)).Append('|').Append(entry.EventId).Append('|').Append(entry.PayloadHash).Append('\n');
        }
        return "ob1-" + OutboxCanonicalizer.Sha256Hex(tuple.ToString());
    }
}

public sealed class OutboxAckComputation
{
    public OutboxAckResult Result { get; set; } = new();
    public List<OutboxEnvelope> Remaining { get; set; } = new();
    public int OutboxBytes { get; set; }
    public ulong OutboxGeneration { get; set; }
    public ulong LastAckedBatchGeneration { get; set; }
    public List<AckedOutboxBatch> RecentAckedBatches { get; set; } = new();
    public bool Mutated { get; set; }
}

public sealed class DiscussionIssuedOutboxBatch
{
    public string BatchId { get; set; } = "";
    public string LeaseId { get; set; } = "";
    public ulong Generation { get; set; }
    public List<AckedOutboxEntry> Entries { get; set; } = new();
}

public static class OutboxStateOps
{
    private static readonly UTF8Encoding Utf8NoBom = new(false);

    public static int BytesOf(IEnumerable<OutboxEnvelope> entries)
    {
        var total = 0;
        foreach (var entry in entries) total += OutboxCanonicalizer.EnvelopeBytes(entry);
        return total;
    }

    public static void EnsureCapacity(IReadOnlyList<OutboxEnvelope> outbox, int outboxBytes, int maxEvents, int maxBytes, IReadOnlyList<OutboxEnvelope> drafts)
    {
        var neededBytes = BytesOf(drafts);
        var currentEvents = outbox.Count;
        var currentBytes = outboxBytes;
        if (currentEvents + drafts.Count <= maxEvents && currentBytes + neededBytes <= maxBytes) return;
        throw DiscussionErrors.Fail("outbox_backpressure", "outbox 容量已满，请稍后重试", new Dictionary<string, string>
        {
            ["retryable"] = "true",
            ["retryAfterMs"] = OutboxRules.DefaultRetryAfterMs.ToString(CultureInfo.InvariantCulture),
            ["limitEvents"] = maxEvents.ToString(CultureInfo.InvariantCulture),
            ["limitBytes"] = maxBytes.ToString(CultureInfo.InvariantCulture),
            ["currentEvents"] = currentEvents.ToString(CultureInfo.InvariantCulture),
            ["currentBytes"] = currentBytes.ToString(CultureInfo.InvariantCulture),
            ["neededEvents"] = drafts.Count.ToString(CultureInfo.InvariantCulture),
            ["neededBytes"] = neededBytes.ToString(CultureInfo.InvariantCulture),
        });
    }

    public static OutboxBatch TakeSnapshot(IReadOnlyList<OutboxEnvelope> outbox, string sourceGrainKey, string streamId, string leaseId, int maxEvents, int maxBytes, ulong generation)
    {
        if (string.IsNullOrWhiteSpace(leaseId) || leaseId.Length > 128) throw DiscussionErrors.Fail("outbox_snapshot_invalid_request", "leaseId 必填且 ≤128");
        if (maxEvents < 1 || maxEvents > OutboxRules.MaxEventsHard) throw DiscussionErrors.Fail("outbox_snapshot_invalid_request", $"maxEvents 必须在 1–{OutboxRules.MaxEventsHard} 之间");
        if (maxBytes < 1 || maxBytes > OutboxRules.MaxBytesHard) throw DiscussionErrors.Fail("outbox_snapshot_invalid_request", $"maxBytes 必须在 1–{OutboxRules.MaxBytesHard} 之间");
        if (outbox.Count == 0)
            return new OutboxBatch { BatchId = "", SourceGrainKey = sourceGrainKey, StreamId = streamId, Generation = generation, LeaseId = leaseId, IsEmpty = true, Entries = new List<OutboxEnvelope>(), ByteCount = 0 };
        var selected = new List<OutboxEnvelope>();
        var bytes = 0;
        foreach (var entry in outbox.OrderBy(e => e.LocalSeq))
        {
            if (selected.Count >= maxEvents) break;
            var size = OutboxCanonicalizer.EnvelopeBytes(entry);
            if (size > maxBytes) throw DiscussionErrors.Fail("outbox_batch_too_large", "首条事件超过 maxBytes，请增大 maxBytes 重试");
            if (bytes + size > maxBytes) break;
            selected.Add(OutboxEnvelopeFactory.CloneEnvelope(entry));
            bytes += size;
        }
        return new OutboxBatch
        {
            BatchId = OutboxEnvelopeFactory.BuildBatchId(sourceGrainKey, streamId, leaseId, generation, selected),
            SourceGrainKey = sourceGrainKey,
            StreamId = streamId,
            Generation = generation,
            LeaseId = leaseId,
            IsEmpty = false,
            Entries = selected,
            ByteCount = bytes,
        };
    }

    public static OutboxAckComputation ComputeAck(IReadOnlyList<OutboxEnvelope> outbox, int outboxBytes, ulong outboxGeneration, ulong lastAckedBatchGeneration, IReadOnlyList<AckedOutboxBatch> recentAcked, string sourceGrainKey, string streamId, string batchId, List<OutboxDeliveryReceipt>? receipts, List<string>? payloadHashes, ulong generation, string? leaseId, long now, DiscussionIssuedOutboxBatch? issued = null)
    {
        if (receipts is null || receipts.Count == 0) throw DiscussionErrors.Fail("ack_receipts_required", "receipts 必填");
        if (payloadHashes is null || payloadHashes.Count != receipts.Count) throw DiscussionErrors.Fail("ack_batch_incomplete", "payloadHashes 数量必须等于 receipts 数量");
        if (string.IsNullOrWhiteSpace(batchId)) throw DiscussionErrors.Fail("invalid_batch", "batchId 必填");
        if (string.IsNullOrWhiteSpace(leaseId)) throw DiscussionErrors.Fail("outbox_lease_mismatch", "leaseId 必填且必须等于批次绑定租约");
        for (var i = 0; i < receipts.Count; i += 1)
        {
            var receipt = receipts[i];
            if (receipt is null || string.IsNullOrWhiteSpace(receipt.EventId) || receipt.LocalSeq < 1 || receipt.FeedSeq <= 0) throw DiscussionErrors.Fail("invalid-input", "receipt 字段非法");
            if (string.IsNullOrEmpty(receipt.PayloadHash) || !string.Equals(receipt.PayloadHash, payloadHashes[i], StringComparison.Ordinal)) throw DiscussionErrors.Fail("ack_payload_hash_mismatch", "receipt PayloadHash 与 payloadHashes 不一致");
        }
        var recent = (recentAcked ?? new List<AckedOutboxBatch>()).Select(CloneAckedBatch).ToList();
        var current = outbox.OrderBy(e => e.LocalSeq).Select(OutboxEnvelopeFactory.CloneEnvelope).ToList();
        if (issued is not null && string.Equals(issued.BatchId, batchId, StringComparison.Ordinal))
        {
            if (!string.Equals(issued.LeaseId, leaseId, StringComparison.Ordinal)) throw DiscussionErrors.Fail("outbox_lease_mismatch", "leaseId 与批次绑定租约不一致");
            if (receipts.Count != issued.Entries.Count) throw DiscussionErrors.Fail("ack_batch_incomplete", "receipts 必须覆盖批次全部条目");
            for (var i = 0; i < receipts.Count; i += 1)
            {
                var expected = issued.Entries[i];
                if (receipts[i].LocalSeq != expected.LocalSeq || !string.Equals(receipts[i].EventId, expected.EventId, StringComparison.Ordinal)) throw DiscussionErrors.Fail("outbox_prefix_mismatch", "receipts 与批次前缀不一致");
                if (!string.Equals(receipts[i].PayloadHash, expected.PayloadHash, StringComparison.Ordinal)) throw DiscussionErrors.Fail("ack_payload_hash_mismatch", "receipt PayloadHash 与批次不一致");
            }
        }
        var existingAck = recent.FirstOrDefault(a => string.Equals(a.BatchId, batchId, StringComparison.Ordinal));
        if (existingAck is not null)
        {
            var same = existingAck.Entries.Count == receipts.Count && existingAck.Generation == generation;
            if (same)
            {
                for (var i = 0; i < receipts.Count; i += 1)
                {
                    var e = existingAck.Entries[i];
                    if (e.LocalSeq != receipts[i].LocalSeq || !string.Equals(e.EventId, receipts[i].EventId, StringComparison.Ordinal) || !string.Equals(e.PayloadHash, receipts[i].PayloadHash, StringComparison.Ordinal)) { same = false; break; }
                }
            }
            if (!same) throw DiscussionErrors.Fail("invalid_batch", "batchId 重放内容不一致");
            return new OutboxAckComputation
            {
                Result = new OutboxAckResult { Status = "already_acked", BatchId = batchId, AckedGeneration = outboxGeneration, AckedThroughLocalSeq = receipts[^1].LocalSeq, AckedCount = 0, RemainingCount = current.Count, OutboxEmpty = current.Count == 0 },
                Remaining = current,
                OutboxBytes = outboxBytes,
                OutboxGeneration = outboxGeneration,
                LastAckedBatchGeneration = lastAckedBatchGeneration,
                RecentAckedBatches = recent,
                Mutated = false,
            };
        }
        if (generation > outboxGeneration) throw DiscussionErrors.Fail("snapshot_generation_invalid", "generation 大于当前 outbox generation");
        if (generation < lastAckedBatchGeneration) throw DiscussionErrors.Fail("stale_batch", "generation 陈旧");
        if (issued is not null && string.Equals(issued.BatchId, batchId, StringComparison.Ordinal))
        {
            if (generation != issued.Generation) throw DiscussionErrors.Fail("snapshot_generation_invalid", "generation 与批次不一致");
        }
        else
        {
            var leaseCheck = leaseId!;
            var expectedBatchId = OutboxEnvelopeFactory.BuildBatchId(sourceGrainKey, streamId, leaseCheck, generation, current.Take(Math.Min(receipts.Count, current.Count)));
            if (!string.Equals(batchId, expectedBatchId, StringComparison.Ordinal))
            {
                if (receipts.Count < current.Count && string.Equals(batchId, OutboxEnvelopeFactory.BuildBatchId(sourceGrainKey, streamId, leaseCheck, generation, current), StringComparison.Ordinal))
                    throw DiscussionErrors.Fail("ack_batch_incomplete", "receipts 未覆盖批次全部条目");
                if (batchId.Length != 68 || !batchId.StartsWith("ob1-", StringComparison.Ordinal) || batchId.Skip(4).Any(c => !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))))
                    throw DiscussionErrors.Fail("invalid_batch", "batchId 格式非法");
                throw DiscussionErrors.Fail("outbox_lease_mismatch", "leaseId/batchId 与批次绑定不一致");
            }
        }
        if (receipts.Count > current.Count) throw DiscussionErrors.Fail("outbox_prefix_mismatch", "receipts 超出当前 outbox 前缀");
        for (var i = 0; i < receipts.Count; i += 1)
        {
            var stored = current[i];
            var receipt = receipts[i];
            if (stored.LocalSeq != receipt.LocalSeq || !string.Equals(stored.EventId, receipt.EventId, StringComparison.Ordinal)) throw DiscussionErrors.Fail("outbox_prefix_mismatch", "receipts 与当前 outbox 前缀不匹配");
            if (!string.Equals(stored.PayloadHash, receipt.PayloadHash, StringComparison.Ordinal)) throw DiscussionErrors.Fail("ack_payload_hash_mismatch", "receipt PayloadHash 与当前 outbox 不一致");
        }
        var removed = current.Take(receipts.Count).ToList();
        var remaining = current.Skip(receipts.Count).ToList();
        var removedBytes = BytesOf(removed);
        var nextRecent = recent;
        nextRecent.Add(new AckedOutboxBatch
        {
            BatchId = batchId,
            Generation = generation,
            Entries = receipts.Select(r => new AckedOutboxEntry { EventId = r.EventId, LocalSeq = r.LocalSeq, PayloadHash = r.PayloadHash }).ToList(),
            AckedAtMs = now,
        });
        if (nextRecent.Count > OutboxRules.MaxRecentAckedBatches) nextRecent.RemoveRange(0, nextRecent.Count - OutboxRules.MaxRecentAckedBatches);
        var newGeneration = outboxGeneration + 1;
        return new OutboxAckComputation
        {
            Result = new OutboxAckResult { Status = "acked", BatchId = batchId, AckedGeneration = newGeneration, AckedThroughLocalSeq = receipts[^1].LocalSeq, AckedCount = receipts.Count, RemainingCount = remaining.Count, OutboxEmpty = remaining.Count == 0 },
            Remaining = remaining,
            OutboxBytes = Math.Max(0, outboxBytes - removedBytes),
            OutboxGeneration = newGeneration,
            LastAckedBatchGeneration = Math.Max(lastAckedBatchGeneration, generation),
            RecentAckedBatches = nextRecent,
            Mutated = true,
        };
    }

    private static AckedOutboxBatch CloneAckedBatch(AckedOutboxBatch source) => new()
    {
        BatchId = source.BatchId,
        Generation = source.Generation,
        AckedAtMs = source.AckedAtMs,
        Entries = source.Entries.Select(e => new AckedOutboxEntry { EventId = e.EventId, LocalSeq = e.LocalSeq, PayloadHash = e.PayloadHash }).ToList(),
    };
}
