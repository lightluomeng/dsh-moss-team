namespace DshMossTeam.Platform;

public static class BoardTaskBatchLimits
{
    public const int DefaultBatchSize = 8;
    public const int MaxArchiveBatchSize = 32;
    public const int MaxRemoveBatchSize = 16;
    public const int MaxPageSize = 256;
    public const int DefaultPageSize = 32;
}

[GenerateSerializer]
public sealed class TaskBatchArchiveRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string RootTaskId { get; set; } = "";
    [Id(2)] public int? BatchSize { get; set; }
    [Id(3)] public long? ExpectedTreeRev { get; set; }
    [Id(4)] public long? ExpectedNodeRev { get; set; }
    [Id(5)] public List<string>? ExpectedTaskIds { get; set; }
    [Id(6)] public string Trigger { get; set; } = "user";
    [Id(7)] public string? Reason { get; set; }
    [Id(8)] public string? ActorSessionId { get; set; }
    [Id(9)] public string? ActorKind { get; set; } = "system";
    [Id(10)] public string? ActorMemberId { get; set; }
    [Id(11)] public List<string>? PlannedTaskIds { get; set; }
}

[GenerateSerializer]
public sealed class TaskBatchRemoveRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string RootTaskId { get; set; } = "";
    [Id(2)] public int? BatchSize { get; set; }
    [Id(3)] public long? ExpectedTreeRev { get; set; }
    [Id(4)] public long? ExpectedNodeRev { get; set; }
    [Id(5)] public List<string>? ExpectedTaskIds { get; set; }
    [Id(6)] public string? Reason { get; set; }
    [Id(7)] public string? ActorSessionId { get; set; }
    [Id(8)] public string? ActorKind { get; set; } = "system";
    [Id(9)] public string? ActorMemberId { get; set; }
    [Id(10)] public List<string>? PlannedTaskIds { get; set; }
}

[GenerateSerializer]
public sealed class TaskBatchResult
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string RootTaskId { get; set; } = "";
    [Id(2)] public string Operation { get; set; } = "";
    [Id(3)] public List<string> CommittedIds { get; set; } = new();
    [Id(4)] public bool HasMore { get; set; }
    [Id(5)] public int ActiveRemaining { get; set; }
    [Id(6)] public long TreeRev { get; set; }
    [Id(7)] public bool Replanned { get; set; }
    [Id(8)] public bool Replayed { get; set; }
}

[GenerateSerializer]
public sealed class TaskSubtreePageRequest
{
    [Id(0)] public string RootTaskId { get; set; } = "";
    [Id(1)] public int PageSize { get; set; } = BoardTaskBatchLimits.DefaultPageSize;
    [Id(2)] public string? Cursor { get; set; }
}

[GenerateSerializer]
public sealed class SubtreePageNode
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public string? ParentId { get; set; }
    [Id(2)] public string RootId { get; set; } = "";
    [Id(3)] public int SiblingRank { get; set; }
    [Id(4)] public int Depth { get; set; }
    [Id(5)] public string StatusShort { get; set; } = "";
    [Id(6)] public long NodeRev { get; set; }
    [Id(7)] public bool Archived { get; set; }
    [Id(8)] public bool Removed { get; set; }
    [Id(9)] public bool Active { get; set; }
}

[GenerateSerializer]
public sealed class TaskSubtreePageResult
{
    [Id(0)] public string RootTaskId { get; set; } = "";
    [Id(1)] public long TreeRev { get; set; }
    [Id(2)] public int TotalNodes { get; set; }
    [Id(3)] public string? NextCursor { get; set; }
    [Id(4)] public bool HasMore { get; set; }
    [Id(5)] public List<SubtreePageNode> Nodes { get; set; } = new();
}

[GenerateSerializer]
public sealed class TaskRemoveReferenceRequest
{
    [Id(0)] public string RootTaskId { get; set; } = "";
}

[GenerateSerializer]
public sealed class TaskRemoveReference
{
    [Id(0)] public string ReferrerTaskId { get; set; } = "";
    [Id(1)] public string TargetTaskId { get; set; } = "";
}

[GenerateSerializer]
public sealed class TaskRemoveReferenceResult
{
    [Id(0)] public bool Safe { get; set; }
    [Id(1)] public List<string> TargetTaskIds { get; set; } = new();
    [Id(2)] public List<TaskRemoveReference> References { get; set; } = new();
}
