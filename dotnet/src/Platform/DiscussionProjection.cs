using System.Text;
using System.Text.Json;
using Orleans;

namespace DshMossTeam.Platform;

public interface IDiscussionBlobStore
{
    Task<string> PutTextAsync(string teamId, string text);
    Task<string?> GetTextAsync(string teamId, string reference);
}

public sealed class FileDiscussionBlobStore : IDiscussionBlobStore
{
    public const string RefPrefix = "blob:discussion/";
    private static readonly UTF8Encoding Utf8NoBom = new(false);
    private readonly TeamRegistryProvider _registryProvider;

    public FileDiscussionBlobStore(TeamRegistryProvider registryProvider)
    {
        _registryProvider = registryProvider;
    }

    public async Task<string> PutTextAsync(string teamId, string text)
    {
        var hash = DiscussionCodec.Sha256Hex(text);
        var reference = RefPrefix + hash;
        var dir = BlobDirectory(teamId);
        Directory.CreateDirectory(dir);
        var finalPath = Path.Combine(dir, hash + ".txt");
        if (File.Exists(finalPath)) return reference;
        var tempPath = Path.Combine(dir, "." + hash + ".tmp-" + Guid.NewGuid().ToString("N"));
        try
        {
            await File.WriteAllTextAsync(tempPath, text, Utf8NoBom).ConfigureAwait(false);
            File.Move(tempPath, finalPath, true);
        }
        finally
        {
            try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
        }
        return reference;
    }

    public async Task<string?> GetTextAsync(string teamId, string reference)
    {
        if (!TryHashOfRef(reference, out var hash)) return null;
        var path = Path.Combine(BlobDirectory(teamId), hash + ".txt");
        if (!File.Exists(path)) return null;
        return await File.ReadAllTextAsync(path, Encoding.UTF8).ConfigureAwait(false);
    }

    public static bool TryHashOfRef(string? reference, out string hash)
    {
        hash = "";
        if (string.IsNullOrEmpty(reference) || !reference.StartsWith(RefPrefix, StringComparison.Ordinal)) return false;
        var value = reference.Substring(RefPrefix.Length);
        if (value.Length != 64 || value.Any(c => !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))) return false;
        hash = value;
        return true;
    }

    private string BlobDirectory(string teamId)
    {
        var registry = _registryProvider.Current;
        if (registry is null || !registry.TryGet(teamId, out var registration) || string.IsNullOrWhiteSpace(registration.WorkspaceRoot))
            throw DiscussionErrors.Fail("team-unavailable", "team workspace unavailable");
        var workspaceRoot = Path.GetFullPath(registration.WorkspaceRoot);
        return Path.Combine(workspaceRoot, ".moss-team", "blobs", "discussion");
    }
}

public sealed class CommentContentPlan
{
    public string? InlineText { get; init; }
    public string? Ref { get; init; }
    public string Preview { get; init; } = "";
    public int TextLength { get; init; }
    public string TextSha256 { get; init; } = "";
    public int Utf8Bytes { get; init; }
}

public static class CommentStore
{
    public static string NormalizeText(string? text)
    {
        var value = (text ?? "").Trim();
        DiscussionErrors.Require(value.Length > 0, "invalid-input", "评论正文不能为空");
        DiscussionErrors.Require(DiscussionCodec.CpLen(value) <= DiscussionRules.CommentMaxLength, "text-too-long", $"评论正文不能超过 {DiscussionRules.CommentMaxLength} 字");
        DiscussionErrors.Require(!DiscussionCodec.HasDisallowedControl(value, true), "invalid-input", "评论正文含非法控制字符");
        return value;
    }

    public static CommentContentPlan Plan(string normalizedText)
    {
        var bytes = Encoding.UTF8.GetByteCount(normalizedText);
        var sha = DiscussionCodec.Sha256Hex(normalizedText);
        var preview = DiscussionCodec.PreviewOf(normalizedText, DiscussionRules.CommentPreviewMax);
        if (bytes <= DiscussionRules.CommentInlineMaxBytes)
            return new CommentContentPlan { InlineText = normalizedText, Ref = null, Preview = preview, TextLength = DiscussionCodec.CpLen(normalizedText), TextSha256 = sha, Utf8Bytes = bytes };
        return new CommentContentPlan { InlineText = null, Ref = null, Preview = preview, TextLength = DiscussionCodec.CpLen(normalizedText), TextSha256 = sha, Utf8Bytes = bytes };
    }

    public static async Task<CommentContentPlan> StoreAsync(IDiscussionBlobStore blobs, string teamId, string normalizedText)
    {
        var plan = Plan(normalizedText);
        if (plan.InlineText is not null) return plan;
        var reference = await blobs.PutTextAsync(teamId, normalizedText).ConfigureAwait(false);
        return new CommentContentPlan { InlineText = null, Ref = reference, Preview = plan.Preview, TextLength = plan.TextLength, TextSha256 = plan.TextSha256, Utf8Bytes = plan.Utf8Bytes };
    }

    public static async Task<string?> ResolveTextAsync(IDiscussionBlobStore blobs, string teamId, string? inlineText, string? reference)
    {
        if (inlineText is not null) return inlineText;
        if (string.IsNullOrEmpty(reference)) return null;
        return await blobs.GetTextAsync(teamId, reference).ConfigureAwait(false);
    }
}

[GenerateSerializer]
public sealed class DiscussionFactProjection
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public long OccurredAtMs { get; set; }
    [Id(2)] public bool Available { get; set; }
    [Id(3)] public bool HasActiveRound { get; set; }
    [Id(4)] public int Round { get; set; }
    [Id(5)] public long Revision { get; set; }
    [Id(6)] public string Status { get; set; } = "none";
    [Id(7)] public DiscussionCounts Counts { get; set; } = new();
    [Id(8)] public int Total { get; set; }
    [Id(9)] public int Pending { get; set; }
    [Id(10)] public int Answered { get; set; }
    [Id(11)] public int AwaitingLeader { get; set; }
    [Id(12)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionUpdatedSummary
{
    [Id(0)] public int Round { get; set; }
    [Id(1)] public long Revision { get; set; }
    [Id(2)] public int TotalCount { get; set; }
    [Id(3)] public int PendingCount { get; set; }
    [Id(4)] public int AwaitingLeaderCount { get; set; }
    [Id(5)] public string Status { get; set; } = "active";
    [Id(6)] public string? Mode { get; set; }
    [Id(7)] public string AuthorityType { get; set; } = "discussion";
    [Id(8)] public string StreamScope { get; set; } = "team";
}

[GenerateSerializer]
public sealed class TaskCommentAddedSummary
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public string CommentId { get; set; } = "";
    [Id(2)] public string AuthorRef { get; set; } = "";
    [Id(3)] public string TextPreview { get; set; } = "";
    [Id(4)] public int TextLength { get; set; }
    [Id(5)] public string TextSha256 { get; set; } = "";
    [Id(6)] public string? EditedAt { get; set; }
    [Id(7)] public string? RemovedBy { get; set; }
    [Id(8)] public string AuthorityType { get; set; } = "task";
    [Id(9)] public string StreamScope { get; set; } = "";
}

[GenerateSerializer]
public sealed class FeedLatestEvent
{
    [Id(0)] public string EventId { get; set; } = "";
    [Id(1)] public string EventType { get; set; } = "";
    [Id(2)] public int TypeVersion { get; set; } = 1;
    [Id(3)] public long OccurredAtMs { get; set; }
    [Id(4)] public long? FeedSeq { get; set; }
    [Id(5)] public bool Ingested { get; set; }
    [Id(6)] public string SourceGrainKey { get; set; } = "";
    [Id(7)] public string StreamId { get; set; } = "";
    [Id(8)] public ulong LocalSeq { get; set; }
    [Id(9)] public string ActorKind { get; set; } = "system";
    [Id(10)] public string? ActorSessionId { get; set; }
    [Id(11)] public string? ActorMemberId { get; set; }
    [Id(12)] public string By { get; set; } = "";
    [Id(13)] public string AggregateType { get; set; } = "";
    [Id(14)] public string StreamScope { get; set; } = "";
    [Id(15)] public string? TaskId { get; set; }
    [Id(16)] public string PayloadHash { get; set; } = "";
    [Id(17)] public string PayloadJson { get; set; } = "{}";
}

[GenerateSerializer]
public sealed class CommentProjection
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public int CommentCount { get; set; }
    [Id(2)] public string? LastCommentId { get; set; }
    [Id(3)] public long LastRev { get; set; }
    [Id(4)] public int LastTextLength { get; set; }
    [Id(5)] public string? LastTextSha256 { get; set; }
    [Id(6)] public string? LastTextPreview { get; set; }
    [Id(7)] public string? LastAuthorRef { get; set; }
    [Id(8)] public string? LastEventId { get; set; }
    [Id(9)] public long UpdatedAtMs { get; set; }
    [Id(10)] public List<string> AppliedEventIds { get; set; } = new();
}

[GenerateSerializer]
public sealed class A9DomainFactProjection
{
    [Id(0)] public string EventType { get; set; } = "";
    [Id(1)] public string EventId { get; set; } = "";
    [Id(2)] public long FeedSeq { get; set; }
    [Id(3)] public long OccurredAtMs { get; set; }
    [Id(4)] public string TaskId { get; set; } = "";
    [Id(5)] public string CommentId { get; set; } = "";
    [Id(6)] public int TextLength { get; set; }
    [Id(7)] public string TextSha256 { get; set; } = "";
    [Id(8)] public int Round { get; set; }
    [Id(9)] public long Revision { get; set; }
    [Id(10)] public int TotalCount { get; set; }
    [Id(11)] public int PendingCount { get; set; }
    [Id(12)] public int AwaitingLeaderCount { get; set; }
    [Id(13)] public string? Status { get; set; }
    [Id(14)] public string TeamId { get; set; } = "";
    [Id(15)] public DiscussionDomainFactSummary? Summary { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionDomainFactSummary
{
    [Id(0)] public bool Available { get; set; }
    [Id(1)] public bool HasActiveRound { get; set; }
    [Id(2)] public int Round { get; set; }
    [Id(3)] public long Revision { get; set; }
    [Id(4)] public int Total { get; set; }
    [Id(5)] public int Pending { get; set; }
    [Id(6)] public int AwaitingLeader { get; set; }
    [Id(7)] public string Status { get; set; } = "active";
    [Id(8)] public long ObservedAtMs { get; set; }
    [Id(9)] public Dictionary<string, int>? Counts { get; set; }
}

public static class DiscussionProjector
{
    public const int MaxAppliedEventIds = 128;
    public const string TaskStreamPrefix = "task:";

    public static DiscussionFactProjection ProjectFact(DiscussionSummary summary, long? atMs = null)
    {
        var counts = summary.Counts ?? new DiscussionCounts();
        return new DiscussionFactProjection
        {
            TeamId = summary.TeamId,
            OccurredAtMs = atMs ?? DiscussionCodec.NowMs,
            Available = summary.HasBoard,
            HasActiveRound = summary.HasActiveRound,
            Round = summary.Round,
            Revision = summary.Revision,
            Status = summary.Status,
            Counts = new DiscussionCounts
            {
                Items = counts.Items, Answers = counts.Answers, Pending = counts.Pending, Answered = counts.Answered, Excluded = counts.Excluded,
                Shelved = counts.Shelved, Explained = counts.Explained, Resolved = counts.Resolved, Removed = counts.Removed, AwaitingLeader = counts.AwaitingLeader, Total = counts.Total,
            },
            Total = summary.Total,
            Pending = summary.Pending,
            Answered = summary.Answered,
            AwaitingLeader = summary.AwaitingLeader,
            UpdatedAtMs = summary.UpdatedAtMs,
        };
    }

    public static string ActorRefOf(OutboxEnvelope envelope)
    {
        var kind = envelope.ActorKind ?? "system";
        var sid = envelope.ActorSessionId ?? "";
        return kind switch
        {
            "user" => "user:" + sid,
            "session" => "session:" + sid,
            _ => !string.IsNullOrEmpty(envelope.ActorMemberId) ? envelope.ActorMemberId! : "system:" + (string.IsNullOrEmpty(sid) ? "system" : sid),
        };
    }

    public static string ByOf(OutboxEnvelope envelope)
    {
        if (!string.IsNullOrEmpty(envelope.ActorMemberId)) return envelope.ActorMemberId!;
        if (!string.IsNullOrEmpty(envelope.ActorSessionId)) return envelope.ActorKind == "user" ? "user:" + envelope.ActorSessionId : envelope.ActorSessionId!;
        return envelope.ActorKind ?? "system";
    }

    public static DiscussionUpdatedSummary ParseDiscussionUpdated(OutboxEnvelope envelope)
    {
        if (envelope.EventType != OutboxEvents.DiscussionUpdated || envelope.TypeVersion != OutboxEvents.V1)
            throw DiscussionErrors.Fail("event_type_unregistered", $"非 discussion.updated 事件：{envelope.EventType}");
        using var document = JsonDocument.Parse(envelope.PayloadJson);
        var root = document.RootElement;
        var allowed = new HashSet<string>(StringComparer.Ordinal) { "round", "revision", "totalCount", "pendingCount", "awaitingLeaderCount", "status", "mode" };
        foreach (var prop in root.EnumerateObject()) if (!allowed.Contains(prop.Name)) throw DiscussionErrors.Fail("outbox_payload_not_canonical", $"discussion.updated 含未允许字段：{prop.Name}");
        var status = GetString(root, "status") ?? "";
        if (status is not ("active" or "closed" or "archived")) throw DiscussionErrors.Fail("invalid-input", "discussion.updated status 非法");
        var mode = GetString(root, "mode");
        if (mode is not null && mode is not ("discussion" or "review")) throw DiscussionErrors.Fail("invalid-input", "discussion.updated mode 非法");
        return new DiscussionUpdatedSummary
        {
            Round = GetInt(root, "round") ?? 0,
            Revision = GetLong(root, "revision") ?? 0,
            TotalCount = GetInt(root, "totalCount") ?? 0,
            PendingCount = GetInt(root, "pendingCount") ?? 0,
            AwaitingLeaderCount = GetInt(root, "awaitingLeaderCount") ?? 0,
            Status = status,
            Mode = mode,
            AuthorityType = "discussion",
            StreamScope = "team",
        };
    }

    public static TaskCommentAddedSummary ParseCommentAdded(OutboxEnvelope envelope)
    {
        if (envelope.EventType != OutboxEvents.TaskCommentAdded || envelope.TypeVersion != OutboxEvents.V1)
            throw DiscussionErrors.Fail("event_type_unregistered", $"非 task.comment.added 事件：{envelope.EventType}");
        var taskId = ParseTaskId(envelope.StreamId);
        using var document = JsonDocument.Parse(envelope.PayloadJson);
        var root = document.RootElement;
        var allowed = new HashSet<string>(StringComparer.Ordinal) { "commentId", "authorRef", "textPreview", "textLength", "textSha256", "editedAt", "removedBy" };
        foreach (var prop in root.EnumerateObject()) if (!allowed.Contains(prop.Name)) throw DiscussionErrors.Fail("outbox_payload_not_canonical", $"task.comment.added 含未允许字段：{prop.Name}");
        var preview = GetString(root, "textPreview") ?? "";
        if (DiscussionCodec.CpLen(preview) > DiscussionRules.CommentPreviewMax) throw DiscussionErrors.Fail("outbox_payload_not_canonical", "textPreview 超过 120 码点");
        return new TaskCommentAddedSummary
        {
            TaskId = taskId,
            CommentId = GetString(root, "commentId") ?? "",
            AuthorRef = GetString(root, "authorRef") ?? "",
            TextPreview = preview,
            TextLength = GetInt(root, "textLength") ?? 0,
            TextSha256 = GetString(root, "textSha256") ?? "",
            EditedAt = GetString(root, "editedAt"),
            RemovedBy = GetString(root, "removedBy"),
            AuthorityType = "task",
            StreamScope = "task:" + taskId,
        };
    }

    public static FeedLatestEvent ToSourceLatestEvent(OutboxEnvelope envelope)
    {
        var (aggregate, scope, taskId) = ScopeOf(envelope);
        return new FeedLatestEvent
        {
            EventId = envelope.EventId,
            EventType = envelope.EventType,
            TypeVersion = envelope.TypeVersion,
            OccurredAtMs = envelope.OccurredAtMs,
            FeedSeq = null,
            Ingested = false,
            SourceGrainKey = envelope.SourceGrainKey,
            StreamId = envelope.StreamId,
            LocalSeq = envelope.LocalSeq,
            ActorKind = envelope.ActorKind,
            ActorSessionId = envelope.ActorSessionId,
            ActorMemberId = envelope.ActorMemberId,
            By = ByOf(envelope),
            AggregateType = aggregate,
            StreamScope = scope,
            TaskId = taskId,
            PayloadHash = envelope.PayloadHash,
            PayloadJson = envelope.PayloadJson,
        };
    }

    public static FeedLatestEvent ToIngestedLatestEvent(OutboxEnvelope envelope, long feedSeq)
    {
        if (feedSeq <= 0) throw DiscussionErrors.Fail("invalid-input", "feedSeq 必须为正整数（仅 A4/A5 ingest 后派生）");
        var latest = ToSourceLatestEvent(envelope);
        latest.FeedSeq = feedSeq;
        latest.Ingested = true;
        return latest;
    }

    public static FeedLatestEvent? PickLatestEvent(IEnumerable<FeedLatestEvent>? events)
    {
        return (events ?? Enumerable.Empty<FeedLatestEvent>())
            .Where(e => e is not null && e.Ingested && e.FeedSeq.HasValue && e.FeedSeq.Value > 0)
            .OrderByDescending(e => e.OccurredAtMs)
            .ThenByDescending(e => e.FeedSeq!.Value)
            .ThenByDescending(e => e.EventId, StringComparer.Ordinal)
            .FirstOrDefault();
    }

    public static A9DomainFactProjection? ProjectAuditFact(FeedLatestEvent latest)
    {
        if (latest is null || !latest.Ingested || !latest.FeedSeq.HasValue || latest.FeedSeq.Value <= 0) return null;
        if (latest.TypeVersion != OutboxEvents.V1) return null;
        using var document = JsonDocument.Parse(latest.PayloadJson);
        var root = document.RootElement;
        if (latest.EventType == OutboxEvents.TaskCommentAdded)
        {
            if (!root.TryGetProperty("commentId", out _)) return null;
            var taskId = latest.TaskId ?? (latest.StreamId.StartsWith(TaskStreamPrefix, StringComparison.Ordinal) ? latest.StreamId.Substring(TaskStreamPrefix.Length) : "");
            return new A9DomainFactProjection
            {
                EventType = "task.comment.added",
                EventId = latest.EventId,
                FeedSeq = latest.FeedSeq.Value,
                OccurredAtMs = latest.OccurredAtMs,
                TaskId = taskId,
                CommentId = GetString(root, "commentId") ?? "",
                TextLength = GetInt(root, "textLength") ?? 0,
                TextSha256 = GetString(root, "textSha256") ?? "",
            };
        }
        if (latest.EventType != OutboxEvents.DiscussionUpdated) return null;
        if (root.ValueKind != JsonValueKind.Object) return null;
        var allowed = new HashSet<string>(StringComparer.Ordinal) { "round", "revision", "totalCount", "pendingCount", "awaitingLeaderCount", "status", "mode" };
        var required = new HashSet<string>(StringComparer.Ordinal) { "round", "revision", "totalCount", "pendingCount", "awaitingLeaderCount", "status" };
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var prop in root.EnumerateObject())
        {
            if (!allowed.Contains(prop.Name) || !seen.Add(prop.Name)) return null;
        }
        if (!required.All(seen.Contains)) return null;
        if (!TryStrictInt(root, "round", 1, out var round) || !TryStrictInt(root, "revision", 0, out var revision) ||
            !TryStrictInt(root, "totalCount", 0, out var totalCount) || !TryStrictInt(root, "pendingCount", 0, out var pendingCount) ||
            !TryStrictInt(root, "awaitingLeaderCount", 0, out var awaitingLeaderCount)) return null;
        if (!root.TryGetProperty("status", out var statusEl) || statusEl.ValueKind != JsonValueKind.String) return null;
        var status = statusEl.GetString();
        if (status is not ("active" or "closed" or "archived")) return null;
        if (root.TryGetProperty("mode", out var modeEl) && (modeEl.ValueKind != JsonValueKind.String || modeEl.GetString() is not ("discussion" or "review"))) return null;
        var teamId = "";
        var sourceParts = (latest.SourceGrainKey ?? "").Split('/');
        if (sourceParts.Length >= 2 && (sourceParts[0] == "team" || sourceParts[0] == "session")) teamId = sourceParts[1];
        var summary = new DiscussionDomainFactSummary
        {
            Available = true,
            HasActiveRound = status == "active" && round >= 1,
            Round = round,
            Revision = revision,
            Total = totalCount,
            Pending = pendingCount,
            AwaitingLeader = awaitingLeaderCount,
            Status = status,
            ObservedAtMs = latest.OccurredAtMs,
            Counts = null,
        };
        return new A9DomainFactProjection
        {
            EventType = "discussion.updated",
            EventId = latest.EventId,
            FeedSeq = latest.FeedSeq.Value,
            OccurredAtMs = latest.OccurredAtMs,
            Round = round,
            Revision = revision,
            TotalCount = totalCount,
            PendingCount = pendingCount,
            AwaitingLeaderCount = awaitingLeaderCount,
            Status = status,
            TeamId = teamId,
            Summary = summary,
        };
    }

    private static bool TryStrictInt(JsonElement root, string name, int minimum, out int value)
    {
        value = 0;
        return root.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.Number && el.TryGetInt32(out value) && value >= minimum;
    }

    public static CommentProjection ApplyCommentProjection(CommentProjection? current, OutboxEnvelope entry)
    {
        var next = current is null ? new CommentProjection() : CloneCommentProjection(current);
        if (!string.Equals(entry.EventType, OutboxEvents.TaskCommentAdded, StringComparison.Ordinal) || entry.TypeVersion != OutboxEvents.V1) return next;
        if (!string.IsNullOrEmpty(entry.EventId) && next.AppliedEventIds.Contains(entry.EventId, StringComparer.Ordinal)) return next;
        var summary = ParseCommentAdded(entry);
        next.TaskId = summary.TaskId;
        next.CommentCount += 1;
        next.LastCommentId = summary.CommentId;
        next.LastRev = Math.Max(next.LastRev, (long)entry.LocalSeq);
        next.LastTextLength = summary.TextLength;
        next.LastTextSha256 = summary.TextSha256;
        next.LastTextPreview = summary.TextPreview;
        next.LastAuthorRef = summary.AuthorRef;
        next.LastEventId = entry.EventId;
        next.UpdatedAtMs = entry.OccurredAtMs;
        if (!string.IsNullOrEmpty(entry.EventId))
        {
            next.AppliedEventIds.Add(entry.EventId);
            if (next.AppliedEventIds.Count > MaxAppliedEventIds) next.AppliedEventIds.RemoveRange(0, next.AppliedEventIds.Count - MaxAppliedEventIds);
        }
        return next;
    }

    public static CommentProjection CloneCommentProjection(CommentProjection current) => new()
    {
        TaskId = current.TaskId,
        CommentCount = current.CommentCount,
        LastCommentId = current.LastCommentId,
        LastRev = current.LastRev,
        LastTextLength = current.LastTextLength,
        LastTextSha256 = current.LastTextSha256,
        LastTextPreview = current.LastTextPreview,
        LastAuthorRef = current.LastAuthorRef,
        LastEventId = current.LastEventId,
        UpdatedAtMs = current.UpdatedAtMs,
        AppliedEventIds = new List<string>(current.AppliedEventIds ?? new List<string>()),
    };

    private static (string Aggregate, string Scope, string? TaskId) ScopeOf(OutboxEnvelope envelope)
    {
        if (envelope.EventType == OutboxEvents.TaskCommentAdded)
        {
            var taskId = ParseTaskId(envelope.StreamId);
            return ("task", "task:" + taskId, taskId);
        }
        return ("discussion", "team", null);
    }

    public static string ParseTaskId(string streamId)
    {
        if (string.IsNullOrEmpty(streamId) || !streamId.StartsWith(TaskStreamPrefix, StringComparison.Ordinal)) throw DiscussionErrors.Fail("invalid-input", "评论事件 StreamId 非法");
        var taskId = streamId.Substring(TaskStreamPrefix.Length);
        if (string.IsNullOrWhiteSpace(taskId)) throw DiscussionErrors.Fail("invalid-input", "评论事件缺少 taskId");
        return taskId;
    }

    private static string? GetString(JsonElement root, string name) => root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static int? GetInt(JsonElement root, string name) => root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var parsed) ? parsed : null;

    private static long? GetLong(JsonElement root, string name) => root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var parsed) ? parsed : null;
}
