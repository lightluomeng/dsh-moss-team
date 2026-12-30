using System.Text;
using System.Text.Json;
using Orleans;
using Orleans.Runtime;

namespace DshMossTeam.Platform;

public static class ReadModelLimits
{
    public const int ProjectionVersion = 1;
    public const int MaxCardsPerPage = 200;
    public const int DefaultCardsPerPage = 50;
    public const int MaxRecentEvents = 200;
    public const int DefaultRecentEvents = 20;
    public const int MaxRecentEventsPerPage = 200;
    public const int MaxTurnEvents = 32;
    public const int MaxTurns = 256;
    public const int MaxAppliedEventIds = 512;
    public const int MaxSyncPages = 64;
    public const int MaxSyncPageEvents = 256;
    public const int DefaultSyncPages = 8;
    public const int MaxSyncPageEventsEffective = 64;
    public const int EnrichPageSize = 64;
}

public static class ReadModelTestHooks
{
    public static Func<string, Exception?>? BeforeTaskCardRead { get; set; }
    public static Func<string, string, Task<AttachmentTaskCount>>? AttachmentCountOverride { get; set; }
    public static Func<string, string, Task<AttachmentListPage>>? AttachmentListOverride { get; set; }
}

[GenerateSerializer]
public sealed class ProjectedTaskEvent
{
    [Id(0)] public string EventId { get; set; } = "";
    [Id(1)] public string EventType { get; set; } = "";
    [Id(2)] public int TypeVersion { get; set; } = 1;
    [Id(3)] public long OccurredAtMs { get; set; }
    [Id(4)] public long FeedSeq { get; set; }
    [Id(5)] public string SourceGrainKey { get; set; } = "";
    [Id(6)] public string StreamId { get; set; } = "";
    [Id(7)] public ulong LocalSeq { get; set; }
    [Id(8)] public string ActorKind { get; set; } = "system";
    [Id(9)] public string? ActorSessionId { get; set; }
    [Id(10)] public string? ActorMemberId { get; set; }
    [Id(11)] public string By { get; set; } = "";
    [Id(12)] public string? AggregateType { get; set; }
    [Id(13)] public string? AggregateId { get; set; }
    [Id(14)] public string? TaskId { get; set; }
    [Id(15)] public bool PanelVisible { get; set; }
    [Id(16)] public string? PayloadHash { get; set; }
    [Id(17)] public AuditDomainFactInput? AuditInput { get; set; }
    [Id(18)] public string? DiscussionMode { get; set; }
}

[GenerateSerializer]
public sealed class AuditDomainFactInput
{
    [Id(0)] public string EventType { get; set; } = "";
    [Id(1)] public string EventId { get; set; } = "";
    [Id(2)] public long FeedSeq { get; set; }
    [Id(3)] public long OccurredAtMs { get; set; }
    [Id(4)] public string? TaskId { get; set; }
    [Id(5)] public string? CommentId { get; set; }
    [Id(6)] public int? TextLength { get; set; }
    [Id(7)] public string? TextSha256 { get; set; }
    [Id(8)] public string? Kind { get; set; }
    [Id(9)] public string? Status { get; set; }
    [Id(10)] public int? Weight { get; set; }
    [Id(11)] public string? Field { get; set; }
    [Id(12)] public long? ChangedAtMs { get; set; }
    [Id(13)] public int? Round { get; set; }
    [Id(14)] public long? Revision { get; set; }
    [Id(15)] public int? TotalCount { get; set; }
    [Id(16)] public int? PendingCount { get; set; }
    [Id(17)] public int? AwaitingLeaderCount { get; set; }
    [Id(19)] public string? TeamId { get; set; }
}

[GenerateSerializer]
public sealed class ProjectedTaskCard
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public string? ParentId { get; set; }
    [Id(2)] public int SiblingRank { get; set; }
    [Id(3)] public string RootId { get; set; } = "";
    [Id(4)] public int Depth { get; set; } = 1;
    [Id(5)] public string TitleShort { get; set; } = "";
    [Id(6)] public string Kind { get; set; } = "impl";
    [Id(7)] public int Weight { get; set; }
    [Id(8)] public string Status { get; set; } = "todo";
    [Id(9)] public string Stage { get; set; } = "";
    [Id(10)] public string Flow { get; set; } = "";
    [Id(11)] public string? Agent { get; set; }
    [Id(12)] public bool Blocked { get; set; }
    [Id(13)] public bool Archived { get; set; }
    [Id(14)] public bool Removed { get; set; }
    [Id(15)] public int ChildCount { get; set; }
    [Id(16)] public long TaskRev { get; set; }
    [Id(17)] public long UpdatedAtMs { get; set; }
    [Id(18)] public ProjectedTaskEvent? LatestEvent { get; set; }
    [Id(19)] public string? OwnerMemberId { get; set; }
    [Id(20)] public string? OwnerSessionId { get; set; }
    [Id(21)] public long? DelayedUntilMs { get; set; }
    [Id(22)] public int RefsCount { get; set; }
    [Id(23)] public int WaitForCount { get; set; }
    [Id(24)] public int PreTaskCount { get; set; }
    [Id(25)] public string? BlockedBy { get; set; }
    [Id(26)] public List<string> WaitFor { get; set; } = new();
    [Id(27)] public string DescPreview { get; set; } = "";
    [Id(28)] public bool DescPreviewTruncated { get; set; }
    [Id(29)] public string FlowSource { get; set; } = "";
    [Id(30)] public bool Mailbox { get; set; }
    [Id(31)] public List<string> PreTask { get; set; } = new();
    [Id(32)] public bool PreTaskTruncated { get; set; }
    [Id(33)] public string? BlockReason { get; set; }
}

[GenerateSerializer]
public sealed class ProjectedBoardSkeleton
{
    [Id(0)] public long TreeRev { get; set; }
    [Id(1)] public int TotalNodes { get; set; }
    [Id(2)] public int VisibleNodes { get; set; }
    [Id(3)] public int RootCount { get; set; }
    [Id(4)] public List<string> RootTaskIds { get; set; } = new();
}

[GenerateSerializer]
public sealed class ProjectedTreeDigest
{
    [Id(0)] public long TreeRev { get; set; }
    [Id(1)] public int TotalNodes { get; set; }
    [Id(2)] public int VisibleNodes { get; set; }
    [Id(3)] public int RootCount { get; set; }
    [Id(4)] public int ArchivedCount { get; set; }
    [Id(5)] public int RemovedCount { get; set; }
    [Id(6)] public int BlockedCount { get; set; }
    [Id(7)] public int UnassignedCount { get; set; }
    [Id(8)] public int UnfinishedCount { get; set; }
    [Id(9)] public int CompletedCount { get; set; }
    [Id(10)] public int MaxDepth { get; set; }
    [Id(11)] public Dictionary<string, int> ByStatus { get; set; } = new(StringComparer.Ordinal);
    [Id(12)] public Dictionary<string, int> ByKind { get; set; } = new(StringComparer.Ordinal);
    [Id(13)] public Dictionary<string, int> ByStage { get; set; } = new(StringComparer.Ordinal);
    [Id(14)] public string DigestHash { get; set; } = "";
}

[GenerateSerializer]
public sealed class ProjectedFocusGroups
{
    [Id(0)] public int TotalVisible { get; set; }
    [Id(1)] public int ReadyCount { get; set; }
    [Id(2)] public int InProcessCount { get; set; }
    [Id(3)] public int BlockedCount { get; set; }
    [Id(4)] public int WaitingCount { get; set; }
    [Id(5)] public int TodoCount { get; set; }
    [Id(6)] public int CompletedCount { get; set; }
    [Id(7)] public int UnassignedCount { get; set; }
    [Id(8)] public int DelayedCount { get; set; }
    [Id(9)] public List<string> ReadyTaskIds { get; set; } = new();
    [Id(10)] public List<string> BlockedTaskIds { get; set; } = new();
    [Id(11)] public List<string> InProcessTaskIds { get; set; } = new();
    [Id(12)] public int MaxGroupTaskIds { get; set; } = 50;
}

[GenerateSerializer]
public sealed class ProjectedDiscussionSummary
{
    [Id(0)] public bool Available { get; set; }
    [Id(1)] public bool HasActiveRound { get; set; }
    [Id(2)] public int Round { get; set; }
    [Id(3)] public long Revision { get; set; }
    [Id(4)] public string Status { get; set; } = "";
    [Id(5)] public string? Mode { get; set; }
    [Id(6)] public int TotalCount { get; set; }
    [Id(7)] public int PendingCount { get; set; }
    [Id(8)] public int AwaitingLeaderCount { get; set; }
    [Id(9)] public long UpdatedAtMs { get; set; }
    [Id(10)] public ProjectedTaskEvent? LatestEvent { get; set; }
}

[GenerateSerializer]
public sealed class ProjectedTurnSummary
{
    [Id(0)] public string SessionId { get; set; } = "";
    [Id(1)] public List<ProjectedTaskEvent> RecentEvents { get; set; } = new();
    [Id(2)] public long UpdatedAtMs { get; set; }
    [Id(3)] public long LastFeedSeq { get; set; }
}

[GenerateSerializer]
public sealed class TaskCardIndexState
{
    [Id(0)] public int ProjectionVersion { get; set; } = 1;
    [Id(1)] public string Incarnation { get; set; } = "";
    [Id(2)] public string FeedIncarnation { get; set; } = "";
    [Id(3)] public long ThroughFeedSeq { get; set; }
    [Id(4)] public bool Built { get; set; }
    [Id(5)] public bool Stale { get; set; } = true;
    [Id(6)] public string? StaleReason { get; set; } = "not_built";
    [Id(7)] public long RebuiltAtMs { get; set; }
    [Id(8)] public long LastSyncAtMs { get; set; }
    [Id(9)] public long AppliedEvents { get; set; }
    [Id(10)] public Dictionary<string, ProjectedTaskCard> Cards { get; set; } = new(StringComparer.Ordinal);
    [Id(11)] public ProjectedBoardSkeleton Board { get; set; } = new();
    [Id(12)] public ProjectedTreeDigest TreeDigest { get; set; } = new();
    [Id(13)] public ProjectedFocusGroups Focus { get; set; } = new();
    [Id(14)] public List<ProjectedTaskEvent> RecentEvents { get; set; } = new();
    [Id(15)] public Dictionary<string, ProjectedTaskEvent> LatestByTask { get; set; } = new(StringComparer.Ordinal);
    [Id(16)] public Dictionary<string, ProjectedTurnSummary> Turns { get; set; } = new(StringComparer.Ordinal);
    [Id(17)] public ProjectedDiscussionSummary Discussion { get; set; } = new();
    [Id(18)] public List<string> AppliedEventIds { get; set; } = new();
    [Id(19)] public string? LastErrorCode { get; set; }
}

[GenerateSerializer]
public sealed class ProjectionSyncRequest
{
    [Id(0)] public int MaxPages { get; set; } = ReadModelLimits.DefaultSyncPages;
    [Id(1)] public int PageEvents { get; set; } = 128;
    [Id(2)] public long? NowMs { get; set; }
}

[GenerateSerializer]
public sealed class ProjectionSyncResult
{
    [Id(0)] public string Status { get; set; } = "noop";
    [Id(1)] public int AppliedEvents { get; set; }
    [Id(2)] public long ThroughFeedSeq { get; set; }
    [Id(3)] public long FeedSeq { get; set; }
    [Id(4)] public string FeedIncarnation { get; set; } = "";
    [Id(5)] public string Incarnation { get; set; } = "";
    [Id(6)] public bool Stale { get; set; }
    [Id(7)] public string? StaleReason { get; set; }
    [Id(8)] public string? ErrorCode { get; set; }
    [Id(9)] public bool Retryable { get; set; }
    [Id(10)] public int? RetryAfterMs { get; set; }
}

[GenerateSerializer]
public sealed class ProjectionRebuildRequest
{
    [Id(0)] public long? NowMs { get; set; }
}

[GenerateSerializer]
public sealed class ProjectionRebuildResult
{
    [Id(0)] public bool Success { get; set; }
    [Id(1)] public int CardCount { get; set; }
    [Id(2)] public string Incarnation { get; set; } = "";
    [Id(3)] public string FeedIncarnation { get; set; } = "";
    [Id(4)] public long ThroughFeedSeq { get; set; }
    [Id(5)] public long FeedSeq { get; set; }
    [Id(6)] public bool Stale { get; set; }
    [Id(7)] public string? StaleReason { get; set; }
    [Id(8)] public string? ErrorCode { get; set; }
    [Id(9)] public bool Retryable { get; set; }
    [Id(10)] public int? RetryAfterMs { get; set; }
}

[GenerateSerializer]
public sealed class TaskCardIndexStatus
{
    [Id(0)] public int ProjectionVersion { get; set; }
    [Id(1)] public string Incarnation { get; set; } = "";
    [Id(2)] public string FeedIncarnation { get; set; } = "";
    [Id(3)] public long ThroughFeedSeq { get; set; }
    [Id(4)] public bool Built { get; set; }
    [Id(5)] public bool Stale { get; set; }
    [Id(6)] public string? StaleReason { get; set; }
    [Id(7)] public int CardCount { get; set; }
    [Id(8)] public int RecentEventCount { get; set; }
    [Id(9)] public int TurnCount { get; set; }
    [Id(10)] public long AppliedEvents { get; set; }
    [Id(11)] public long RebuiltAtMs { get; set; }
    [Id(12)] public long LastSyncAtMs { get; set; }
    [Id(13)] public string? LastErrorCode { get; set; }
}

[GenerateSerializer]
public sealed class TaskCardListQuery
{
    [Id(0)] public string? Cursor { get; set; }
    [Id(1)] public int Limit { get; set; } = ReadModelLimits.DefaultCardsPerPage;
    [Id(2)] public bool IncludeArchived { get; set; }
    [Id(3)] public bool IncludeRemoved { get; set; }
    [Id(4)] public string? Status { get; set; }
    [Id(5)] public string? Kind { get; set; }
    [Id(6)] public string? ParentId { get; set; }
}

[GenerateSerializer]
public sealed class TaskCardPage
{
    [Id(0)] public List<ProjectedTaskCard> Cards { get; set; } = new();
    [Id(1)] public string? NextCursor { get; set; }
    [Id(2)] public bool HasMore { get; set; }
    [Id(3)] public bool Truncated { get; set; }
    [Id(4)] public int OmittedCount { get; set; }
}

[GenerateSerializer]
public sealed class RecentEventsQuery
{
    [Id(0)] public int Limit { get; set; } = ReadModelLimits.DefaultRecentEvents;
    [Id(1)] public string? Cursor { get; set; }
    [Id(2)] public string? EventType { get; set; }
    [Id(3)] public long? SinceOccurredAtMs { get; set; }
    [Id(4)] public long? UntilOccurredAtMs { get; set; }
    [Id(5)] public long? SinceFeedSeq { get; set; }
}

[GenerateSerializer]
public sealed class RecentEventsPage
{
    [Id(0)] public List<ProjectedTaskEvent> Events { get; set; } = new();
    [Id(1)] public string? NextCursor { get; set; }
    [Id(2)] public bool HasMore { get; set; }
    [Id(3)] public bool Truncated { get; set; }
    [Id(4)] public int OmittedCount { get; set; }
}

[GenerateSerializer]
public sealed class ReadModelSnapshot
{
    [Id(0)] public string Incarnation { get; set; } = "";
    [Id(1)] public long Rev { get; set; }
    [Id(2)] public long FeedSeq { get; set; }
    [Id(3)] public string Cursor { get; set; } = "";
    [Id(4)] public bool Stale { get; set; }
    [Id(5)] public string? StaleReason { get; set; }
    [Id(6)] public long GeneratedAtMs { get; set; }
    [Id(7)] public ProjectedBoardSkeleton Board { get; set; } = new();
    [Id(8)] public List<ProjectedTaskCard> TaskCards { get; set; } = new();
    [Id(9)] public ProjectedTreeDigest TreeDigest { get; set; } = new();
    [Id(10)] public ProjectedFocusGroups Focus { get; set; } = new();
    [Id(11)] public ProjectedDiscussionSummary Discussion { get; set; } = new();
    [Id(12)] public List<ProjectedTaskEvent> RecentEvents { get; set; } = new();
    [Id(13)] public bool TaskCardsTruncated { get; set; }
    [Id(14)] public int TaskCardsOmittedCount { get; set; }
}

public interface ITaskCardIndexGrain : IGrainWithStringKey
{
    Task<ProjectionSyncResult> SyncFromFeedAsync(ProjectionSyncRequest? request = null);
    Task<ProjectionRebuildResult> RebuildAsync(ProjectionRebuildRequest? request = null);
    Task<TaskCardIndexStatus> GetStatusAsync();
    Task<ReadModelSnapshot> GetSnapshotAsync(int maxCards = ReadModelLimits.MaxCardsPerPage);
    Task<TaskCardPage> ListCardsAsync(TaskCardListQuery? query = null);
    Task<RecentEventsPage> GetRecentEventsAsync(RecentEventsQuery? query = null);
    Task<ProjectedTurnSummary?> GetTurnProjectionAsync(string sessionId, int limit = ReadModelLimits.MaxTurnEvents);
    Task<ProjectedTaskCard?> GetCardAsync(string taskId);
    Task<ProjectedTreeDigest> GetTreeDigestAsync();
    Task<ProjectedFocusGroups> GetFocusAsync();
    Task<ProjectedDiscussionSummary> GetDiscussionSummaryViewAsync();
    Task<List<AuditDomainFactInput>> GetAuditInputsAsync(long afterFeedSeq, int limit = 200);
    Task<ProjectionSyncResult> MarkStaleAsync(string reason);
    Task<ReadModelStateDigest> GetStateDigestAsync();
    Task ApplyCardProjectionAsync(TaskCardProjectionState projection);
}

[GenerateSerializer]
public sealed class ReadModelStateDigest
{
    [Id(0)] public string ThroughFeedSeq { get; set; } = "";
}

public static class ReadModelProjector
{
    public static int CompareLatest(ProjectedTaskEvent left, ProjectedTaskEvent right)
    {
        var cmp = left.OccurredAtMs.CompareTo(right.OccurredAtMs);
        if (cmp != 0) return cmp;
        cmp = left.FeedSeq.CompareTo(right.FeedSeq);
        if (cmp != 0) return cmp;
        return string.CompareOrdinal(left.EventId, right.EventId);
    }

    public static string ByOf(TeamEventRecord e)
    {
        if (e.Actor is null) return "system";
        if (!string.IsNullOrEmpty(e.Actor.MemberId)) return e.Actor.MemberId!;
        var sid = e.Actor.SessionId ?? "";
        return e.Actor.Kind switch
        {
            "user" => string.IsNullOrEmpty(sid) || sid.StartsWith("user:", StringComparison.Ordinal) ? (string.IsNullOrEmpty(sid) ? "user" : sid) : "user:" + sid,
            "session" => string.IsNullOrEmpty(sid) || sid.StartsWith("session:", StringComparison.Ordinal) ? (string.IsNullOrEmpty(sid) ? "session" : sid) : "session:" + sid,
            _ => "system",
        };
    }

    public static ProjectedTaskEvent Project(TeamEventRecord e)
    {
        if (e is null) throw new OutboxContractException("projection_invalid_event", "event is required");
        if (e.FeedSeq <= 0) throw new OutboxContractException("projection_un_ingested", "only ingested events with feedSeq>0 may be projected");
        var taskId = ResolveTaskId(e);
        var projected = new ProjectedTaskEvent
        {
            EventId = e.EventId, EventType = e.EventType, TypeVersion = e.TypeVersion, OccurredAtMs = e.OccurredAtMs, FeedSeq = e.FeedSeq,
            SourceGrainKey = e.SourceGrainKey, StreamId = e.StreamId, LocalSeq = e.LocalSeq,
            ActorKind = e.Actor?.Kind ?? "system", ActorSessionId = e.Actor?.SessionId, ActorMemberId = e.Actor?.MemberId,
            By = ByOf(e), AggregateType = e.AggregateType, AggregateId = e.AggregateId, TaskId = taskId, PanelVisible = e.PanelVisible, PayloadHash = e.PayloadHash,
        };
        projected.AuditInput = ProjectAuditInput(e);
        if (e.EventType == OutboxEvents.DiscussionUpdated)
        {
            try
            {
                using var modeDoc = JsonDocument.Parse(e.PayloadJson);
                var mode = StringOf(modeDoc.RootElement, "mode");
                if (mode is "discussion" or "review") projected.DiscussionMode = mode;
            }
            catch (JsonException) { }
        }
        return projected;
    }

    public static string? ResolveTaskId(TeamEventRecord e)
    {
        if (string.Equals(e.EventType, OutboxEvents.DiscussionUpdated, StringComparison.Ordinal)) return null;
        if (string.Equals(e.AggregateType, "task", StringComparison.Ordinal) && !string.IsNullOrEmpty(e.AggregateId)) return e.AggregateId;
        if (e.StreamId.StartsWith("task:", StringComparison.Ordinal)) return e.StreamId.Substring("task:".Length);
        if (!string.IsNullOrEmpty(e.EventType) && e.EventType.StartsWith("task.", StringComparison.Ordinal))
        {
            try
            {
                using var doc = JsonDocument.Parse(e.PayloadJson);
                if (doc.RootElement.TryGetProperty("taskId", out var id) && id.ValueKind == JsonValueKind.String) return id.GetString();
            }
            catch (JsonException) { return null; }
        }
        return null;
    }

    public static List<string> AffectedTaskIds(TeamEventRecord e)
    {
        var ids = new List<string>();
        if (e is null || !e.PanelVisible) return ids;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        void Add(string? id)
        {
            if (string.IsNullOrWhiteSpace(id) || id.Length > 128 || id.Any(char.IsControl) || !seen.Add(id)) return;
            ids.Add(id);
        }
        Add(ResolveTaskId(e));
        try
        {
            using var doc = JsonDocument.Parse(e.PayloadJson);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return ids;
            foreach (var name in new[] { "taskId", "parentId", "oldParentId" }) Add(StringOf(root, name));
            if (root.TryGetProperty("affectedTaskIds", out var affected) && affected.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in affected.EnumerateArray()) if (item.ValueKind == JsonValueKind.String) Add(item.GetString());
            }
        }
        catch (JsonException) { }
        return ids;
    }

    public static AuditDomainFactInput? ProjectAuditInput(TeamEventRecord e)
    {
        if (e is null || e.FeedSeq <= 0 || !e.PanelVisible || e.TypeVersion != 1) return null;
        JsonDocument doc;
        try { doc = JsonDocument.Parse(e.PayloadJson); }
        catch (JsonException) { return null; }
        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return null;
            switch (e.EventType)
            {
                case "task.created":
                    {
                        var taskId = StringOf(root, "taskId");
                        var kind = StringOf(root, "kind");
                        var status = StringOf(root, "status");
                        if (string.IsNullOrEmpty(taskId) || string.IsNullOrEmpty(kind) || string.IsNullOrEmpty(status) || !TryInt(root, "weight", out var weight)) return null;
                        return new AuditDomainFactInput { EventType = e.EventType, EventId = e.EventId, FeedSeq = e.FeedSeq, OccurredAtMs = e.OccurredAtMs, TaskId = taskId, Kind = kind, Status = status, Weight = weight };
                    }
                case "task.field.changed":
                    {
                        var taskId = StringOf(root, "taskId");
                        if (string.IsNullOrEmpty(taskId) || !root.TryGetProperty("changed", out var changed) || changed.ValueKind != JsonValueKind.Object) return null;
                        var field = StringOf(changed, "field");
                        if (string.IsNullOrEmpty(field)) return null;
                        return new AuditDomainFactInput { EventType = e.EventType, EventId = e.EventId, FeedSeq = e.FeedSeq, OccurredAtMs = e.OccurredAtMs, TaskId = taskId, Field = field, ChangedAtMs = e.OccurredAtMs };
                    }
                case "task.comment.added":
                    {
                        var taskId = ResolveTaskId(e);
                        var commentId = StringOf(root, "commentId");
                        var textLength = IntOf(root, "textLength");
                        var sha = StringOf(root, "textSha256");
                        if (string.IsNullOrEmpty(taskId) || string.IsNullOrEmpty(commentId) || textLength is null || textLength < 0 || string.IsNullOrEmpty(sha)) return null;
                        return new AuditDomainFactInput { EventType = e.EventType, EventId = e.EventId, FeedSeq = e.FeedSeq, OccurredAtMs = e.OccurredAtMs, TaskId = taskId, CommentId = commentId, TextLength = textLength, TextSha256 = sha };
                    }
                case "discussion.updated":
                    {
                        var round = IntOf(root, "round");
                        var revision = LongOf(root, "revision");
                        var total = IntOf(root, "totalCount");
                        var pending = IntOf(root, "pendingCount");
                        var awaiting = IntOf(root, "awaitingLeaderCount");
                        var status = StringOf(root, "status");
                        var mode = StringOf(root, "mode");
                        if (round is null || round < 1 || revision is null || revision < 0 || total is null || total < 0 || pending is null || pending < 0 || awaiting is null || awaiting < 0 || status is not ("active" or "closed" or "archived")) return null;
                        if (mode is not null && mode is not ("discussion" or "review")) return null;
                        var teamId = TeamIdOfKey(e.SourceGrainKey);
                        return new AuditDomainFactInput
                        {
                            EventType = e.EventType, EventId = e.EventId, FeedSeq = e.FeedSeq, OccurredAtMs = e.OccurredAtMs, TeamId = teamId,
                            Round = round, Revision = revision, TotalCount = total, PendingCount = pending, AwaitingLeaderCount = awaiting, Status = status,
                        };
                    }
                default:
                    return null;
            }
        }
    }

    private static string TeamIdOfKey(string sourceGrainKey)
    {
        var parts = (sourceGrainKey ?? "").Split('/');
        return parts.Length >= 2 && (parts[0] == "team" || parts[0] == "session") ? parts[1] : "";
    }

    private static string? StringOf(JsonElement obj, string name) => obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String ? prop.GetString() : null;

    private static int? IntOf(JsonElement obj, string name) => obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt32(out var v) ? v : null;

    private static long? LongOf(JsonElement obj, string name) => obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt64(out var v) ? v : null;

    private static bool TryInt(JsonElement obj, string name, out int value)
    {
        value = 0;
        return obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt32(out value);
    }
}

public static class TaskCardIndexProjection
{
    public sealed class BuiltCards
    {
        public Dictionary<string, ProjectedTaskCard> Cards { get; set; } = new(StringComparer.Ordinal);
        public ProjectedBoardSkeleton Board { get; set; } = new();
        public ProjectedTreeDigest TreeDigest { get; set; } = new();
        public ProjectedFocusGroups Focus { get; set; } = new();
    }

    public static BuiltCards BuildFromBoard(BoardState state, IReadOnlyDictionary<string, ProjectedTaskEvent>? latestByTask = null)
    {
        state ??= new BoardState();
        var nodes = state.Nodes ?? new Dictionary<string, BoardNode>();
        var children = state.ChildrenOrder ?? new Dictionary<string, List<string>>();
        var roots = state.RootIds ?? new List<string>();
        var cards = new Dictionary<string, ProjectedTaskCard>(StringComparer.Ordinal);
        foreach (var node in nodes.Values)
        {
            var childCount = 0;
            if (children.TryGetValue(node.TaskId, out var kids))
            {
                foreach (var kid in kids) if (nodes.TryGetValue(kid, out var child) && !child.RemovedMarker) childCount++;
            }
            ProjectedTaskEvent? latest = null;
            latestByTask?.TryGetValue(node.TaskId, out latest);
            cards[node.TaskId] = new ProjectedTaskCard
            {
                TaskId = node.TaskId, ParentId = node.ParentId, SiblingRank = node.SiblingRank, RootId = node.RootId,
                Depth = DepthOf(node, nodes), TitleShort = node.TitleShort ?? "", Kind = node.Kind ?? "impl", Weight = node.Weight,
                Status = node.StatusShort ?? "todo", Stage = node.StageShort ?? "", Flow = node.FlowShort ?? "", Agent = node.Agent,
                Blocked = node.Blocked, Archived = node.ArchivedMarker, Removed = node.RemovedMarker, ChildCount = childCount,
                TaskRev = node.TaskRev, UpdatedAtMs = node.UpdatedAtMs, LatestEvent = latest,
            };
        }
        var visibleCount = cards.Values.Count(c => !c.Archived && !c.Removed);
        var board = new ProjectedBoardSkeleton { TreeRev = state.TreeRev, TotalNodes = cards.Count, VisibleNodes = visibleCount, RootCount = roots.Count, RootTaskIds = roots.ToList() };
        ComputeAggregates(cards, board, out var tree, out var focus);
        return new BuiltCards { Cards = cards, Board = board, TreeDigest = tree, Focus = focus };
    }

    public static void ComputeAggregates(Dictionary<string, ProjectedTaskCard> cards, ProjectedBoardSkeleton board, out ProjectedTreeDigest tree, out ProjectedFocusGroups focus)
    {
        var visible = cards.Values.Where(c => !c.Archived && !c.Removed).ToList();
        tree = new ProjectedTreeDigest
        {
            TreeRev = board.TreeRev, TotalNodes = cards.Count, VisibleNodes = visible.Count, RootCount = board.RootCount,
            ArchivedCount = cards.Values.Count(c => c.Archived), RemovedCount = cards.Values.Count(c => c.Removed),
            BlockedCount = visible.Count(c => c.Blocked), UnassignedCount = visible.Count(c => string.IsNullOrWhiteSpace(c.Agent)),
            UnfinishedCount = visible.Count(c => !string.Equals(c.Status, "completed", StringComparison.Ordinal)),
            CompletedCount = visible.Count(c => string.Equals(c.Status, "completed", StringComparison.Ordinal)),
            MaxDepth = visible.Count == 0 ? 0 : visible.Max(c => c.Depth),
        };
        foreach (var card in visible)
        {
            Increment(tree.ByStatus, card.Status);
            Increment(tree.ByKind, card.Kind);
            Increment(tree.ByStage, string.IsNullOrEmpty(card.Stage) ? "unknown" : card.Stage);
        }
        tree.DigestHash = DigestOf(tree);
        board.TotalNodes = cards.Count;
        board.VisibleNodes = visible.Count;
        focus = new ProjectedFocusGroups { TotalVisible = visible.Count };
        focus.ReadyCount = visible.Count(c => !c.Blocked && string.Equals(c.Status, "todo", StringComparison.Ordinal));
        focus.InProcessCount = visible.Count(c => string.Equals(c.Status, "inprocess", StringComparison.Ordinal));
        focus.BlockedCount = visible.Count(c => c.Blocked);
        focus.WaitingCount = visible.Count(c => c.Blocked);
        focus.TodoCount = visible.Count(c => string.Equals(c.Status, "todo", StringComparison.Ordinal));
        focus.CompletedCount = tree.CompletedCount;
        focus.UnassignedCount = tree.UnassignedCount;
        focus.DelayedCount = visible.Count(c => c.DelayedUntilMs.HasValue);
        foreach (var card in visible.OrderBy(c => c.ParentId ?? "", StringComparer.Ordinal).ThenBy(c => c.SiblingRank).ThenBy(c => c.TaskId, StringComparer.Ordinal))
        {
            if (focus.ReadyTaskIds.Count < focus.MaxGroupTaskIds && !card.Blocked && string.Equals(card.Status, "todo", StringComparison.Ordinal)) focus.ReadyTaskIds.Add(card.TaskId);
            if (focus.BlockedTaskIds.Count < focus.MaxGroupTaskIds && card.Blocked) focus.BlockedTaskIds.Add(card.TaskId);
            if (focus.InProcessTaskIds.Count < focus.MaxGroupTaskIds && string.Equals(card.Status, "inprocess", StringComparison.Ordinal)) focus.InProcessTaskIds.Add(card.TaskId);
        }
    }

    public static void MergeProjection(ProjectedTaskCard card, TaskCardProjectionState p)
    {
        if (card is null || p is null) return;
        if (!string.IsNullOrEmpty(p.Title)) card.TitleShort = BoardTaskValidation.Truncate(p.Title, 120, 480);
        card.Kind = p.Kind;
        card.Weight = p.Weight;
        card.Status = p.Status;
        card.Flow = p.Flow;
        card.Stage = p.Stage;
        card.Agent = p.Agent;
        card.OwnerMemberId = p.OwnerMemberId;
        card.OwnerSessionId = p.OwnerSessionId;
        card.Blocked = p.Blocked;
        card.BlockReason = p.BlockReason;
        card.BlockedBy = p.BlockedBy;
        card.DelayedUntilMs = p.DelayedUntilMs;
        card.RefsCount = p.RefsCount;
        card.WaitForCount = p.WaitForCount;
        card.PreTaskCount = p.PreTaskCount;
        card.WaitFor = (p.WaitFor ?? new List<string>()).ToList();
        card.DescPreview = p.DescPreview ?? "";
        card.DescPreviewTruncated = p.DescPreviewTruncated;
        card.FlowSource = p.FlowSource ?? "";
        card.Mailbox = p.Mailbox;
        card.PreTask = (p.PreTask ?? new List<string>()).ToList();
        card.PreTaskTruncated = p.PreTaskTruncated;
        card.Archived = p.Archived;
        card.Removed = p.Removed;
        card.TaskRev = p.Rev;
        card.UpdatedAtMs = p.UpdatedAtMs;
    }

    public static bool ProjectionMatches(ProjectedTaskCard card, TaskCardProjectionState p)
    {
        if (card is null || p is null) return false;
        var title = string.IsNullOrEmpty(p.Title) ? card.TitleShort : BoardTaskValidation.Truncate(p.Title, 120, 480);
        return string.Equals(card.TitleShort, title, StringComparison.Ordinal)
            && string.Equals(card.Kind, p.Kind, StringComparison.Ordinal)
            && card.Weight == p.Weight
            && string.Equals(card.Status, p.Status, StringComparison.Ordinal)
            && string.Equals(card.Flow, p.Flow, StringComparison.Ordinal)
            && string.Equals(card.Stage, p.Stage, StringComparison.Ordinal)
            && string.Equals(card.Agent, p.Agent, StringComparison.Ordinal)
            && string.Equals(card.OwnerMemberId, p.OwnerMemberId, StringComparison.Ordinal)
            && string.Equals(card.OwnerSessionId, p.OwnerSessionId, StringComparison.Ordinal)
            && card.Blocked == p.Blocked
            && string.Equals(card.BlockReason, p.BlockReason, StringComparison.Ordinal)
            && string.Equals(card.BlockedBy, p.BlockedBy, StringComparison.Ordinal)
            && card.DelayedUntilMs == p.DelayedUntilMs
            && card.RefsCount == p.RefsCount
            && card.WaitForCount == p.WaitForCount
            && card.PreTaskCount == p.PreTaskCount
            && (card.WaitFor ?? new List<string>()).SequenceEqual(p.WaitFor ?? new List<string>(), StringComparer.Ordinal)
            && string.Equals(card.DescPreview, p.DescPreview ?? "", StringComparison.Ordinal)
            && card.DescPreviewTruncated == p.DescPreviewTruncated
            && string.Equals(card.FlowSource, p.FlowSource ?? "", StringComparison.Ordinal)
            && card.Mailbox == p.Mailbox
            && (card.PreTask ?? new List<string>()).SequenceEqual(p.PreTask ?? new List<string>(), StringComparer.Ordinal)
            && card.PreTaskTruncated == p.PreTaskTruncated
            && card.Archived == p.Archived
            && card.Removed == p.Removed
            && card.TaskRev == p.Rev
            && card.UpdatedAtMs == p.UpdatedAtMs;
    }

    public static void PreserveEnrichedFields(ProjectedTaskCard target, ProjectedTaskCard existing)
    {
        target.TitleShort = existing.TitleShort;
        target.Kind = existing.Kind;
        target.Weight = existing.Weight;
        target.Status = existing.Status;
        target.Stage = existing.Stage;
        target.Flow = existing.Flow;
        target.Agent = existing.Agent;
        target.Blocked = existing.Blocked;
        target.BlockReason = existing.BlockReason;
        target.BlockedBy = existing.BlockedBy;
        target.DelayedUntilMs = existing.DelayedUntilMs;
        target.RefsCount = existing.RefsCount;
        target.WaitForCount = existing.WaitForCount;
        target.PreTaskCount = existing.PreTaskCount;
        target.WaitFor = (existing.WaitFor ?? new List<string>()).ToList();
        target.DescPreview = existing.DescPreview;
        target.DescPreviewTruncated = existing.DescPreviewTruncated;
        target.FlowSource = existing.FlowSource;
        target.Mailbox = existing.Mailbox;
        target.PreTask = (existing.PreTask ?? new List<string>()).ToList();
        target.PreTaskTruncated = existing.PreTaskTruncated;
        target.Archived = existing.Archived;
        target.Removed = existing.Removed;
        target.TaskRev = existing.TaskRev;
        target.UpdatedAtMs = existing.UpdatedAtMs;
    }

    private static int DepthOf(BoardNode node, Dictionary<string, BoardNode> nodes)
    {
        var depth = 1;
        var current = node;
        var guard = 0;
        while (!string.IsNullOrEmpty(current.ParentId) && nodes.TryGetValue(current.ParentId, out var parent) && guard++ < 64)
        {
            depth++;
            current = parent;
        }
        return depth;
    }

    private static void Increment(Dictionary<string, int> map, string key)
    {
        if (!map.TryGetValue(key, out var count)) map[key] = 1;
        else map[key] = count + 1;
    }

    private static string DigestOf(ProjectedTreeDigest tree)
    {
        var sb = new StringBuilder();
        sb.Append(tree.TreeRev).Append('|').Append(tree.TotalNodes).Append('|').Append(tree.VisibleNodes).Append('|').Append(tree.RootCount).Append('|');
        foreach (var kv in tree.ByStatus.OrderBy(k => k.Key, StringComparer.Ordinal)) sb.Append(kv.Key).Append(':').Append(kv.Value).Append(';');
        sb.Append('|');
        foreach (var kv in tree.ByKind.OrderBy(k => k.Key, StringComparer.Ordinal)) sb.Append(kv.Key).Append(':').Append(kv.Value).Append(';');
        return OutboxCanonicalizer.Sha256Hex(sb.ToString());
    }
}

public static class TaskCardIndexOps
{
    public const int MaxCards = 10000;

    public static string Key(string teamId) => $"{TeamKeys.TeamKey(teamId)}/task-card-index";

    public static bool IsContiguous(long throughFeedSeq, long nextFeedSeq) => nextFeedSeq == throughFeedSeq + 1;

    public static void ApplyIncremental(TaskCardIndexState state, ProjectedTaskEvent evt)
    {
        if (state is null || evt is null) return;
        if (!evt.PanelVisible) return;
        if (state.AppliedEventIds.Contains(evt.EventId, StringComparer.Ordinal)) return;
        state.AppliedEventIds.Add(evt.EventId);
        if (state.AppliedEventIds.Count > ReadModelLimits.MaxAppliedEventIds) state.AppliedEventIds.RemoveRange(0, state.AppliedEventIds.Count - ReadModelLimits.MaxAppliedEventIds);
        InsertRecent(state.RecentEvents, evt, ReadModelLimits.MaxRecentEvents);
        UpdateTurn(state, evt);
        if (!string.IsNullOrEmpty(evt.TaskId))
        {
            if (!state.LatestByTask.TryGetValue(evt.TaskId!, out var current) || ReadModelProjector.CompareLatest(evt, current) > 0)
            {
                state.LatestByTask[evt.TaskId!] = evt;
            }
            if (state.Cards.TryGetValue(evt.TaskId!, out var card))
            {
                state.LatestByTask.TryGetValue(evt.TaskId!, out var latest);
                card.LatestEvent = latest;
            }
        }
        if (evt.EventType == OutboxEvents.DiscussionUpdated && evt.AuditInput is not null)
        {
            var input = evt.AuditInput;
            if (state.Discussion.LatestEvent is null || ReadModelProjector.CompareLatest(evt, state.Discussion.LatestEvent) > 0)
            {
                state.Discussion = new ProjectedDiscussionSummary
                {
                    Available = true, HasActiveRound = input.Status == "active" && input.Round >= 1, Round = input.Round ?? 0, Revision = input.Revision ?? 0,
                    Status = input.Status ?? "", Mode = evt.DiscussionMode, TotalCount = input.TotalCount ?? 0, PendingCount = input.PendingCount ?? 0,
                    AwaitingLeaderCount = input.AwaitingLeaderCount ?? 0, UpdatedAtMs = evt.OccurredAtMs, LatestEvent = evt,
                };
            }
        }
    }

    public static void InsertRecent(List<ProjectedTaskEvent> list, ProjectedTaskEvent evt, int max)
    {
        list.Add(evt);
        list.Sort((a, b) => ReadModelProjector.CompareLatest(b, a));
        if (list.Count > max) list.RemoveRange(max, list.Count - max);
    }

    private static void UpdateTurn(TaskCardIndexState state, ProjectedTaskEvent evt)
    {
        var sessionId = string.IsNullOrEmpty(evt.ActorSessionId) ? "system" : evt.ActorSessionId!;
        if (!state.Turns.TryGetValue(sessionId, out var turn))
        {
            if (state.Turns.Count >= ReadModelLimits.MaxTurns)
            {
                var oldest = state.Turns.Values.OrderBy(t => t.UpdatedAtMs).ThenBy(t => t.SessionId, StringComparer.Ordinal).First();
                state.Turns.Remove(oldest.SessionId);
            }
            turn = new ProjectedTurnSummary { SessionId = sessionId };
            state.Turns[sessionId] = turn;
        }
        InsertRecent(turn.RecentEvents, evt, ReadModelLimits.MaxTurnEvents);
        turn.UpdatedAtMs = evt.OccurredAtMs;
        turn.LastFeedSeq = Math.Max(turn.LastFeedSeq, evt.FeedSeq);
    }

    public static List<ProjectedTaskEvent> SortedRecent(IEnumerable<ProjectedTaskEvent> events) => events.OrderByDescending(e => e.OccurredAtMs).ThenByDescending(e => e.FeedSeq).ThenByDescending(e => e.EventId, StringComparer.Ordinal).ToList();
}

public sealed class TaskCardIndexGrain : Grain, ITaskCardIndexGrain
{
    private readonly IPersistentState<TaskCardIndexState> _state;
    private readonly IGrainFactory _grains;

    public TaskCardIndexGrain([PersistentState("taskCardIndex")] IPersistentState<TaskCardIndexState> state, IGrainFactory grains)
    {
        _state = state;
        _grains = grains;
    }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private string FeedKey => TeamKeys.EventsFeedKey(TeamId);
    private static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static TaskCardIndexState Clone(TaskCardIndexState state) => JsonSerializer.Deserialize<TaskCardIndexState>(JsonSerializer.Serialize(state)) ?? new TaskCardIndexState();

    private async Task CommitAsync(Action<TaskCardIndexState> mutate)
    {
        var previous = Clone(_state.State);
        var next = Clone(_state.State);
        mutate(next);
        _state.State = next;
        try { await _state.WriteStateAsync().ConfigureAwait(true); }
        catch { _state.State = previous; throw; }
    }

    private static TeamEventRecord? LatestEvent(IEnumerable<TeamEventRecord> events) => events.OrderByDescending(e => e.OccurredAtMs).ThenByDescending(e => e.FeedSeq).ThenByDescending(e => e.EventId, StringComparer.Ordinal).FirstOrDefault();

    public async Task<ProjectionSyncResult> SyncFromFeedAsync(ProjectionSyncRequest? request = null)
    {
        request ??= new ProjectionSyncRequest();
        var maxPages = Math.Clamp(request.MaxPages, 1, ReadModelLimits.MaxSyncPages);
        var pageEvents = Math.Clamp(request.PageEvents, 1, ReadModelLimits.MaxSyncPageEventsEffective);
        var now = request.NowMs ?? NowMs;
        var feed = _grains.GetGrain<ITeamEventFeedGrain>(FeedKey);
        TeamEventFeedStatus feedStatus;
        try { feedStatus = await feed.GetStatusAsync().ConfigureAwait(true); }
        catch (Exception)
        {
            await CommitAsync(s => { s.Stale = true; s.StaleReason = "feed_unavailable"; s.LastErrorCode = "feed_unavailable"; }).ConfigureAwait(true);
            return new ProjectionSyncResult { Status = "stale", ThroughFeedSeq = _state.State.ThroughFeedSeq, FeedIncarnation = _state.State.FeedIncarnation, Incarnation = _state.State.Incarnation, Stale = true, StaleReason = "feed_unavailable", ErrorCode = "feed_unavailable", Retryable = true, RetryAfterMs = 500 };
        }
        if (!_state.State.Built || (string.IsNullOrEmpty(_state.State.FeedIncarnation) && feedStatus.FeedSeq >= 0))
        {
            if (!await RebuildInternalAsync(feed, feedStatus, now).ConfigureAwait(true)) return Result("stale", 0, feedStatus);
        }
        else if (!string.Equals(_state.State.FeedIncarnation, feedStatus.Incarnation, StringComparison.Ordinal))
        {
            if (!await RebuildInternalAsync(feed, feedStatus, now).ConfigureAwait(true)) return Result("stale", 0, feedStatus);
        }
        if (_state.State.ThroughFeedSeq > feedStatus.FeedSeq)
        {
            await CommitAsync(s => { s.Stale = true; s.StaleReason = "feed_seq_regressed"; s.LastErrorCode = "feed_seq_regressed"; }).ConfigureAwait(true);
            return new ProjectionSyncResult { Status = "stale", ThroughFeedSeq = _state.State.ThroughFeedSeq, FeedSeq = feedStatus.FeedSeq, FeedIncarnation = feedStatus.Incarnation, Incarnation = _state.State.Incarnation, Stale = true, StaleReason = "feed_seq_regressed", ErrorCode = "feed_seq_regressed" };
        }
        var applied = 0;
        var pages = 0;
        var hadError = false;
        while (_state.State.ThroughFeedSeq < feedStatus.FeedSeq && pages < maxPages)
        {
            List<TeamEventRecord> events;
            try { events = await feed.ReadEventsAsync(_state.State.ThroughFeedSeq, pageEvents).ConfigureAwait(true); }
            catch (Exception)
            {
                hadError = true;
                await CommitAsync(s => { s.Stale = true; s.StaleReason = "feed_unavailable"; s.LastErrorCode = "feed_unavailable"; }).ConfigureAwait(true);
                break;
            }
            if (events.Count == 0) break;
            var expected = _state.State.ThroughFeedSeq + 1;
            if (events[0].FeedSeq != expected)
            {
                hadError = true;
                await CommitAsync(s => { s.Stale = true; s.StaleReason = "feed_gap"; s.LastErrorCode = "feed_gap"; }).ConfigureAwait(true);
                break;
            }
            foreach (var e in events)
            {
                if (e.FeedSeq != expected) { hadError = true; await CommitAsync(s => { s.Stale = true; s.StaleReason = "feed_gap"; s.LastErrorCode = "feed_gap"; }).ConfigureAwait(true); return Result("stale", applied, feedStatus); }
                expected++;
            }
            var affectedIds = new List<string>();
            var affectedSeen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var e in events)
            {
                foreach (var id in ReadModelProjector.AffectedTaskIds(e)) if (affectedSeen.Add(id)) affectedIds.Add(id);
            }
            var enrichment = affectedIds.Count > 0
                ? await LoadCardProjectionsBoundedAsync(affectedIds).ConfigureAwait(true)
                : (Data: new Dictionary<string, TaskCardProjectionState>(StringComparer.Ordinal), Failed: false);
            if (enrichment.Failed)
            {
                await CommitAsync(s => { s.Stale = true; s.StaleReason = "task_enrichment_failed"; s.LastErrorCode = "task_enrichment_failed"; }).ConfigureAwait(true);
                return Result("stale", applied, feedStatus);
            }
            BoardState? board = null;
            if (affectedIds.Count > 0)
            {
                try { board = await _grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(TeamId)).GetBoardAsync().ConfigureAwait(true); }
                catch (Exception)
                {
                    await CommitAsync(s => { s.Stale = true; s.StaleReason = "board_unavailable"; s.LastErrorCode = "board_unavailable"; }).ConfigureAwait(true);
                    return Result("stale", applied, feedStatus);
                }
            }
            var projected = events.Where(e => e.PanelVisible && e.FeedSeq > 0).Select(e => ReadModelProjector.Project(e)).ToList();
            try
            {
                await CommitAsync(s =>
                {
                    foreach (var evt in projected) TaskCardIndexOps.ApplyIncremental(s, evt);
                    if (board is not null)
                    {
                        var built = TaskCardIndexProjection.BuildFromBoard(board, s.LatestByTask);
                        foreach (var kv in built.Cards)
                        {
                            if (!enrichment.Data.ContainsKey(kv.Key) && s.Cards.TryGetValue(kv.Key, out var old)) TaskCardIndexProjection.PreserveEnrichedFields(kv.Value, old);
                        }
                        foreach (var kv in enrichment.Data)
                        {
                            if (built.Cards.TryGetValue(kv.Key, out var card)) TaskCardIndexProjection.MergeProjection(card, kv.Value);
                        }
                        TaskCardIndexProjection.ComputeAggregates(built.Cards, built.Board, out var tree, out var focus);
                        built.TreeDigest = tree;
                        built.Focus = focus;
                        s.Cards = built.Cards;
                        s.Board = built.Board;
                        s.TreeDigest = built.TreeDigest;
                        s.Focus = built.Focus;
                        s.Board.TreeRev = board.TreeRev;
                    }
                    s.ThroughFeedSeq = events[^1].FeedSeq;
                    s.AppliedEvents += projected.Count;
                    s.LastSyncAtMs = now;
                    s.FeedIncarnation = feedStatus.Incarnation;
                    s.Stale = s.ThroughFeedSeq < feedStatus.FeedSeq;
                    s.StaleReason = s.Stale ? "catching_up" : null;
                    s.LastErrorCode = null;
                }).ConfigureAwait(true);
            }
            catch (Exception)
            {
                await CommitAsync(s => { s.Stale = true; s.StaleReason = "projection_apply_failed"; s.LastErrorCode = "projection_apply_failed"; }).ConfigureAwait(true);
                return Result("stale", applied, feedStatus);
            }
            applied += projected.Count;
            pages++;
        }
        if (_state.State.ThroughFeedSeq == feedStatus.FeedSeq && _state.State.Stale && !hadError)
        {
            await CommitAsync(s => { s.Stale = false; s.StaleReason = null; s.LastErrorCode = null; s.LastSyncAtMs = now; }).ConfigureAwait(true);
        }
        var final = _state.State;
        return new ProjectionSyncResult
        {
            Status = final.Stale ? "stale" : (applied > 0 ? "synced" : "noop"), AppliedEvents = applied, ThroughFeedSeq = final.ThroughFeedSeq, FeedSeq = feedStatus.FeedSeq,
            FeedIncarnation = final.FeedIncarnation, Incarnation = final.Incarnation, Stale = final.Stale, StaleReason = final.StaleReason, ErrorCode = final.LastErrorCode,
            Retryable = final.Stale, RetryAfterMs = final.Stale ? 500 : null,
        };
    }

    private ProjectionSyncResult Result(string status, int applied, TeamEventFeedStatus feedStatus) => new()
    {
        Status = status, AppliedEvents = applied, ThroughFeedSeq = _state.State.ThroughFeedSeq, FeedSeq = feedStatus.FeedSeq, FeedIncarnation = _state.State.FeedIncarnation,
        Incarnation = _state.State.Incarnation, Stale = _state.State.Stale, StaleReason = _state.State.StaleReason, ErrorCode = _state.State.LastErrorCode, Retryable = _state.State.Stale, RetryAfterMs = _state.State.Stale ? 500 : null,
    };

    public async Task<ProjectionRebuildResult> RebuildAsync(ProjectionRebuildRequest? request = null)
    {
        var now = request?.NowMs ?? NowMs;
        var feed = _grains.GetGrain<ITeamEventFeedGrain>(FeedKey);
        TeamEventFeedStatus? status = null;
        try { status = await feed.GetStatusAsync().ConfigureAwait(true); } catch (Exception) { }
        var ok = await RebuildInternalAsync(feed, status, now).ConfigureAwait(true);
        var s = _state.State;
        return new ProjectionRebuildResult
        {
            Success = ok && s.Built, CardCount = s.Cards.Count, Incarnation = s.Incarnation, FeedIncarnation = s.FeedIncarnation, ThroughFeedSeq = s.ThroughFeedSeq, FeedSeq = status?.FeedSeq ?? s.ThroughFeedSeq,
            Stale = s.Stale, StaleReason = s.StaleReason, ErrorCode = s.LastErrorCode, Retryable = s.Stale, RetryAfterMs = s.Stale ? 500 : null,
        };
    }

    public async Task ApplyCardProjectionAsync(TaskCardProjectionState projection)
    {
        if (projection is null || string.IsNullOrEmpty(projection.TaskId)) return;
        var current = _state.State;
        if (!current.Built || !current.Cards.TryGetValue(projection.TaskId, out var existing)) return;
        if (projection.Rev < existing.TaskRev) return;
        if (projection.Rev == existing.TaskRev && TaskCardIndexProjection.ProjectionMatches(existing, projection)) return;
        await CommitAsync(s =>
        {
            if (!s.Cards.TryGetValue(projection.TaskId, out var card) || projection.Rev < card.TaskRev) return;
            if (projection.Rev == card.TaskRev && TaskCardIndexProjection.ProjectionMatches(card, projection)) return;
            TaskCardIndexProjection.MergeProjection(card, projection);
            TaskCardIndexProjection.ComputeAggregates(s.Cards, s.Board, out var tree, out var focus);
            s.TreeDigest = tree;
            s.Focus = focus;
        }).ConfigureAwait(true);
    }

    private async Task<bool> RebuildInternalAsync(ITeamEventFeedGrain feed, TeamEventFeedStatus? feedStatus, long now)
    {
        BoardState board;
        try { board = await _grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(TeamId)).GetBoardAsync().ConfigureAwait(true); }
        catch (Exception)
        {
            await CommitAsync(s => { s.Built = false; s.Stale = true; s.StaleReason = "board_unavailable"; s.LastErrorCode = "board_unavailable"; }).ConfigureAwait(true);
            return false;
        }
        var previous = Clone(_state.State);
        var next = new TaskCardIndexState
        {
            ProjectionVersion = ReadModelLimits.ProjectionVersion, Incarnation = string.IsNullOrEmpty(previous.Incarnation) ? Guid.NewGuid().ToString("N") : previous.Incarnation,
            FeedIncarnation = feedStatus?.Incarnation ?? "", ThroughFeedSeq = 0, Built = true, RebuiltAtMs = now, LastSyncAtMs = now, Stale = feedStatus is null,
            StaleReason = feedStatus is null ? "feed_unavailable" : null, LastErrorCode = feedStatus is null ? "feed_unavailable" : null,
        };
        var built = TaskCardIndexProjection.BuildFromBoard(board, next.LatestByTask);
        var enrichment = await LoadCardProjectionsBoundedAsync(built.Cards.Keys).ConfigureAwait(true);
        if (enrichment.Failed)
        {
            await CommitAsync(s => { s.Stale = true; s.StaleReason = "rebuild_task_enrichment_failed"; s.LastErrorCode = "task_enrichment_failed"; }).ConfigureAwait(true);
            return false;
        }
        foreach (var kv in enrichment.Data)
        {
            if (built.Cards.TryGetValue(kv.Key, out var card)) TaskCardIndexProjection.MergeProjection(card, kv.Value);
        }
        TaskCardIndexProjection.ComputeAggregates(built.Cards, built.Board, out var enrichedTree, out var enrichedFocus);
        built.TreeDigest = enrichedTree;
        built.Focus = enrichedFocus;
        next.Cards = built.Cards;
        next.Board = built.Board;
        next.TreeDigest = built.TreeDigest;
        next.Focus = built.Focus;
        if (feedStatus is not null && feedStatus.FeedSeq > 0)
        {
            long cursor = feedStatus.RetentionFloorSeq > 1 ? feedStatus.RetentionFloorSeq - 1 : 0;
            next.ThroughFeedSeq = cursor;
            var pages = 0;
            while (cursor < feedStatus.FeedSeq && pages < ReadModelLimits.MaxSyncPages)
            {
                List<TeamEventRecord> events;
                try { events = await feed.ReadEventsAsync(cursor, ReadModelLimits.MaxSyncPageEvents).ConfigureAwait(true); }
                catch (Exception)
                {
                    next.Stale = true; next.StaleReason = "feed_unavailable"; next.LastErrorCode = "feed_unavailable"; break;
                }
                if (events.Count == 0) break;
                if (events[0].FeedSeq != cursor + 1)
                {
                    next.Stale = true; next.StaleReason = "feed_gap"; next.LastErrorCode = "feed_gap"; break;
                }
                var expected = cursor + 1;
                var valid = true;
                foreach (var e in events) { if (e.FeedSeq != expected++) { valid = false; break; } }
                if (!valid) { next.Stale = true; next.StaleReason = "feed_gap"; next.LastErrorCode = "feed_gap"; break; }
                foreach (var e in events)
                {
                    next.ThroughFeedSeq = e.FeedSeq;
                    if (!e.PanelVisible || e.FeedSeq <= 0) continue;
                    var evt = ReadModelProjector.Project(e);
                    TaskCardIndexOps.ApplyIncremental(next, evt);
                    next.AppliedEvents++;
                }
                cursor = events[^1].FeedSeq;
                pages++;
            }
            next.Stale = next.ThroughFeedSeq < feedStatus.FeedSeq;
            next.StaleReason = next.Stale ? "rebuild_catchup_pending" : null;
        }
        foreach (var card in next.Cards.Values)
        {
            if (next.LatestByTask.TryGetValue(card.TaskId, out var latest)) card.LatestEvent = latest;
        }
        _state.State = next;
        try { await _state.WriteStateAsync().ConfigureAwait(true); }
        catch
        {
            _state.State = previous;
            await CommitAsync(s => { s.Stale = true; s.StaleReason = "projection_write_failed"; s.LastErrorCode = "projection_write_failed"; }).ConfigureAwait(true);
            return false;
        }
        return !next.Stale;
    }

    public Task<TaskCardIndexStatus> GetStatusAsync()
    {
        var s = _state.State;
        return Task.FromResult(new TaskCardIndexStatus
        {
            ProjectionVersion = s.ProjectionVersion, Incarnation = s.Incarnation, FeedIncarnation = s.FeedIncarnation, ThroughFeedSeq = s.ThroughFeedSeq, Built = s.Built,
            Stale = s.Stale, StaleReason = s.StaleReason, CardCount = s.Cards.Count, RecentEventCount = s.RecentEvents.Count, TurnCount = s.Turns.Count,
            AppliedEvents = s.AppliedEvents, RebuiltAtMs = s.RebuiltAtMs, LastSyncAtMs = s.LastSyncAtMs, LastErrorCode = s.LastErrorCode,
        });
    }

    public Task<ReadModelSnapshot> GetSnapshotAsync(int maxCards = ReadModelLimits.MaxCardsPerPage)
    {
        maxCards = Math.Clamp(maxCards, 1, ReadModelLimits.MaxCardsPerPage);
        var s = _state.State;
        var visible = s.Cards.Values.Where(c => !c.Archived && !c.Removed).OrderBy(c => c.RootId, StringComparer.Ordinal).ThenBy(c => c.Depth).ThenBy(c => c.SiblingRank).ThenBy(c => c.TaskId, StringComparer.Ordinal).ToList();
        var cards = visible.Take(maxCards).Select(CopyCard).ToList();
        var cursor = string.IsNullOrEmpty(s.FeedIncarnation) ? "" : $"{s.FeedIncarnation}:{s.ThroughFeedSeq}";
        return Task.FromResult(new ReadModelSnapshot
        {
            Incarnation = s.FeedIncarnation, Rev = s.ThroughFeedSeq, FeedSeq = s.ThroughFeedSeq, Cursor = cursor, Stale = s.Stale || !s.Built, StaleReason = !s.Built ? "not_built" : s.StaleReason,
            GeneratedAtMs = NowMs, Board = s.Board, TaskCards = cards, TreeDigest = s.TreeDigest, Focus = s.Focus, Discussion = s.Discussion,
            RecentEvents = s.RecentEvents.Select(CopyEvent).ToList(), TaskCardsTruncated = visible.Count > cards.Count, TaskCardsOmittedCount = Math.Max(0, visible.Count - cards.Count),
        });
    }

    public Task<TaskCardPage> ListCardsAsync(TaskCardListQuery? query = null)
    {
        query ??= new TaskCardListQuery();
        var limit = Math.Clamp(query.Limit, 1, ReadModelLimits.MaxCardsPerPage);
        var cards = _state.State.Cards.Values.Where(c => (query.IncludeArchived || !c.Archived) && (query.IncludeRemoved || !c.Removed));
        if (!string.IsNullOrEmpty(query.Status)) cards = cards.Where(c => string.Equals(c.Status, query.Status, StringComparison.Ordinal));
        if (!string.IsNullOrEmpty(query.Kind)) cards = cards.Where(c => string.Equals(c.Kind, query.Kind, StringComparison.Ordinal));
        if (query.ParentId is not null) cards = cards.Where(c => string.Equals(c.ParentId, query.ParentId, StringComparison.Ordinal));
        var ordered = cards.OrderBy(c => c.RootId, StringComparer.Ordinal).ThenBy(c => c.Depth).ThenBy(c => c.SiblingRank).ThenBy(c => c.TaskId, StringComparer.Ordinal).ToList();
        var offset = 0;
        if (!string.IsNullOrEmpty(query.Cursor))
        {
            offset = ordered.FindIndex(c => string.Equals(c.TaskId, query.Cursor, StringComparison.Ordinal));
            if (offset < 0) throw new OutboxContractException("cursor_invalid", "task card cursor is invalid");
            offset++;
        }
        var page = ordered.Skip(offset).Take(limit).Select(CopyCard).ToList();
        var hasMore = offset + page.Count < ordered.Count;
        return Task.FromResult(new TaskCardPage { Cards = page, HasMore = hasMore, NextCursor = hasMore && page.Count > 0 ? page[^1].TaskId : null, Truncated = hasMore, OmittedCount = Math.Max(0, ordered.Count - offset - page.Count) });
    }

    public Task<RecentEventsPage> GetRecentEventsAsync(RecentEventsQuery? query = null)
    {
        query ??= new RecentEventsQuery();
        var limit = Math.Clamp(query.Limit, 1, ReadModelLimits.MaxRecentEventsPerPage);
        IEnumerable<ProjectedTaskEvent> events = _state.State.RecentEvents;
        if (!string.IsNullOrEmpty(query.EventType)) events = events.Where(e => e.EventType == query.EventType);
        if (query.SinceOccurredAtMs is not null) events = events.Where(e => e.OccurredAtMs >= query.SinceOccurredAtMs.Value);
        if (query.UntilOccurredAtMs is not null) events = events.Where(e => e.OccurredAtMs <= query.UntilOccurredAtMs.Value);
        if (query.SinceFeedSeq is not null) events = events.Where(e => e.FeedSeq >= query.SinceFeedSeq.Value);
        var ordered = TaskCardIndexOps.SortedRecent(events);
        var offset = 0;
        if (!string.IsNullOrEmpty(query.Cursor))
        {
            var prefix = "recent:";
            if (!query.Cursor.StartsWith(prefix, StringComparison.Ordinal) || !int.TryParse(query.Cursor.Substring(prefix.Length), out offset) || offset < 0) throw new OutboxContractException("cursor_invalid", "recent events cursor is invalid");
        }
        var page = ordered.Skip(offset).Take(limit).Select(e => CopyEvent(e)).ToList();
        var hasMore = offset + page.Count < ordered.Count;
        return Task.FromResult(new RecentEventsPage
        {
            Events = page, HasMore = hasMore, NextCursor = hasMore && page.Count > 0 ? $"recent:{offset + page.Count}" : null,
            Truncated = hasMore, OmittedCount = Math.Max(0, ordered.Count - offset - page.Count),
        });
    }

    public Task<ProjectedTurnSummary?> GetTurnProjectionAsync(string sessionId, int limit = ReadModelLimits.MaxTurnEvents)
    {
        if (string.IsNullOrEmpty(sessionId) || !_state.State.Turns.TryGetValue(sessionId, out var turn)) return Task.FromResult<ProjectedTurnSummary?>(null);
        limit = Math.Clamp(limit, 1, ReadModelLimits.MaxTurnEvents);
        return Task.FromResult<ProjectedTurnSummary?>(new ProjectedTurnSummary
        {
            SessionId = turn.SessionId, UpdatedAtMs = turn.UpdatedAtMs, LastFeedSeq = turn.LastFeedSeq, RecentEvents = turn.RecentEvents.Take(limit).Select(CopyEvent).ToList(),
        });
    }

    public Task<ProjectedTaskCard?> GetCardAsync(string taskId)
    {
        if (string.IsNullOrEmpty(taskId) || !_state.State.Cards.TryGetValue(taskId, out var card)) return Task.FromResult<ProjectedTaskCard?>(null);
        return Task.FromResult<ProjectedTaskCard?>(CopyCard(card));
    }

    public Task<ProjectedTreeDigest> GetTreeDigestAsync() => Task.FromResult(_state.State.TreeDigest);

    public Task<ProjectedFocusGroups> GetFocusAsync() => Task.FromResult(_state.State.Focus);

    public Task<ProjectedDiscussionSummary> GetDiscussionSummaryViewAsync() => Task.FromResult(_state.State.Discussion);

    public Task<List<AuditDomainFactInput>> GetAuditInputsAsync(long afterFeedSeq, int limit = 200)
    {
        limit = Math.Clamp(limit, 1, ReadModelLimits.MaxRecentEventsPerPage);
        return Task.FromResult(_state.State.RecentEvents.Where(e => e.FeedSeq > afterFeedSeq && e.AuditInput is not null).OrderBy(e => e.FeedSeq).Take(limit).Select(e => CopyAuditInput(e.AuditInput!)).ToList());
    }

    public async Task<ProjectionSyncResult> MarkStaleAsync(string reason)
    {
        await CommitAsync(s => { s.Stale = true; s.StaleReason = string.IsNullOrWhiteSpace(reason) ? "marked_stale" : reason; s.LastErrorCode = s.StaleReason; }).ConfigureAwait(true);
        return new ProjectionSyncResult { Status = "stale", ThroughFeedSeq = _state.State.ThroughFeedSeq, FeedIncarnation = _state.State.FeedIncarnation, Incarnation = _state.State.Incarnation, Stale = true, StaleReason = _state.State.StaleReason, ErrorCode = _state.State.LastErrorCode, Retryable = true, RetryAfterMs = 500 };
    }

    public Task<ReadModelStateDigest> GetStateDigestAsync() => Task.FromResult(new ReadModelStateDigest { ThroughFeedSeq = _state.State.ThroughFeedSeq.ToString() });

    private async Task<(Dictionary<string, TaskCardProjectionState> Data, bool Failed)> LoadCardProjectionsBoundedAsync(IEnumerable<string> taskIds)
    {
        var result = new Dictionary<string, TaskCardProjectionState>(StringComparer.Ordinal);
        var ids = (taskIds ?? Enumerable.Empty<string>()).Where(id => !string.IsNullOrEmpty(id)).Distinct(StringComparer.Ordinal).ToList();
        foreach (var chunk in ids.Chunk(ReadModelLimits.EnrichPageSize))
        {
            var reads = chunk.Select(async taskId =>
            {
                var injected = ReadModelTestHooks.BeforeTaskCardRead?.Invoke(taskId);
                if (injected is not null) return (TaskId: taskId, Card: (TaskCardProjectionState?)null);
                try
                {
                    var card = await _grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(TeamId, taskId)).GetCardAsync().ConfigureAwait(true);
                    return (TaskId: taskId, Card: (TaskCardProjectionState?)card);
                }
                catch (Exception)
                {
                    return (TaskId: taskId, Card: (TaskCardProjectionState?)null);
                }
            }).ToArray();
            var completed = await Task.WhenAll(reads).ConfigureAwait(true);
            foreach (var item in completed)
            {
                if (item.Card is null) return (result, true);
                result[item.TaskId] = item.Card;
            }
        }
        return (result, false);
    }

    private static ProjectedTaskEvent CopyEvent(ProjectedTaskEvent e) => new()
    {
        EventId = e.EventId, EventType = e.EventType, TypeVersion = e.TypeVersion, OccurredAtMs = e.OccurredAtMs, FeedSeq = e.FeedSeq,
        SourceGrainKey = e.SourceGrainKey, StreamId = e.StreamId, LocalSeq = e.LocalSeq, ActorKind = e.ActorKind, ActorSessionId = e.ActorSessionId,
        ActorMemberId = e.ActorMemberId, By = e.By, AggregateType = e.AggregateType, AggregateId = e.AggregateId, TaskId = e.TaskId,
        PanelVisible = e.PanelVisible, PayloadHash = e.PayloadHash, AuditInput = e.AuditInput is null ? null : CopyAuditInput(e.AuditInput), DiscussionMode = e.DiscussionMode,
    };

    private static AuditDomainFactInput CopyAuditInput(AuditDomainFactInput a) => new()
    {
        EventType = a.EventType, EventId = a.EventId, FeedSeq = a.FeedSeq, OccurredAtMs = a.OccurredAtMs, TaskId = a.TaskId, CommentId = a.CommentId,
        TextLength = a.TextLength, TextSha256 = a.TextSha256, Kind = a.Kind, Status = a.Status, Weight = a.Weight, Field = a.Field, ChangedAtMs = a.ChangedAtMs,
        Round = a.Round, Revision = a.Revision, TotalCount = a.TotalCount, PendingCount = a.PendingCount, AwaitingLeaderCount = a.AwaitingLeaderCount,
        TeamId = a.TeamId,
    };

    private static ProjectedTaskCard CopyCard(ProjectedTaskCard c) => new()
    {
        TaskId = c.TaskId, ParentId = c.ParentId, SiblingRank = c.SiblingRank, RootId = c.RootId, Depth = c.Depth, TitleShort = c.TitleShort, Kind = c.Kind,
        Weight = c.Weight, Status = c.Status, Stage = c.Stage, Flow = c.Flow, Agent = c.Agent, Blocked = c.Blocked, Archived = c.Archived, Removed = c.Removed,
        ChildCount = c.ChildCount, TaskRev = c.TaskRev, UpdatedAtMs = c.UpdatedAtMs, LatestEvent = c.LatestEvent is null ? null : CopyEvent(c.LatestEvent),
        OwnerMemberId = c.OwnerMemberId, OwnerSessionId = c.OwnerSessionId, DelayedUntilMs = c.DelayedUntilMs, RefsCount = c.RefsCount,
        WaitForCount = c.WaitForCount, PreTaskCount = c.PreTaskCount, BlockedBy = c.BlockedBy, WaitFor = (c.WaitFor ?? new List<string>()).ToList(),
        DescPreview = c.DescPreview, DescPreviewTruncated = c.DescPreviewTruncated, FlowSource = c.FlowSource, Mailbox = c.Mailbox,
        PreTask = (c.PreTask ?? new List<string>()).ToList(), PreTaskTruncated = c.PreTaskTruncated,
        BlockReason = c.BlockReason,
    };
}
