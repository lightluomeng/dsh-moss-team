using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Orleans;

namespace DshMossTeam.Platform;

[GenerateSerializer]
public sealed class CommandResultState
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string Operation { get; set; } = "";
    [Id(2)] public string PayloadHash { get; set; } = "";
    [Id(3)] public string ResultCode { get; set; } = "ok";
    [Id(4)] public string? TaskId { get; set; }
    [Id(5)] public string? ParentId { get; set; }
    [Id(6)] public long TaskRev { get; set; }
    [Id(7)] public long TreeRev { get; set; }
    [Id(8)] public int SiblingRank { get; set; }
    [Id(9)] public string? Status { get; set; }
    [Id(10)] public long AtMs { get; set; }
    [Id(11)] public List<string>? EventTypes { get; set; }
    [Id(12)] public bool? Signed { get; set; }
    [Id(13)] public bool? AliasedToSubmit { get; set; }
    [Id(14)] public string? CoverageNote { get; set; }
    [Id(15)] public string? WakeHint { get; set; }
}

[GenerateSerializer]
public sealed class ParentProgressState
{
    [Id(0)] public string ParentId { get; set; } = "/";
    [Id(1)] public int ChildrenCount { get; set; }
    [Id(2)] public int ActiveChildren { get; set; }
    [Id(3)] public int TodoChildren { get; set; }
    [Id(4)] public int InProcessChildren { get; set; }
    [Id(5)] public int DoneChildren { get; set; }
    [Id(6)] public int BlockedChildren { get; set; }
    [Id(7)] public int RemovedChildren { get; set; }
    [Id(8)] public int ArchivedChildren { get; set; }
    [Id(9)] public int TotalWeight { get; set; }
    [Id(10)] public int DoneWeight { get; set; }
    [Id(11)] public long Revision { get; set; }
    [Id(12)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class BoardSummaryState
{
    [Id(0)] public int TotalNodes { get; set; }
    [Id(1)] public int ActiveNodes { get; set; }
    [Id(2)] public int ArchivedNodes { get; set; }
    [Id(3)] public int RemovedNodes { get; set; }
    [Id(4)] public int BlockedNodes { get; set; }
    [Id(5)] public int DoneNodes { get; set; }
    [Id(6)] public int ContainerNodes { get; set; }
    [Id(7)] public int TotalWeight { get; set; }
    [Id(8)] public int DoneWeight { get; set; }
    [Id(9)] public long Revision { get; set; }
    [Id(10)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class TaskCardProjectionState
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public string Title { get; set; } = "";
    [Id(2)] public string DescPreview { get; set; } = "";
    [Id(3)] public bool DescPreviewTruncated { get; set; }
    [Id(4)] public string Kind { get; set; } = "impl";
    [Id(5)] public int Weight { get; set; } = 2;
    [Id(6)] public string Status { get; set; } = "todo";
    [Id(7)] public string Flow { get; set; } = "imp";
    [Id(8)] public string Stage { get; set; } = "development";
    [Id(9)] public string FlowSource { get; set; } = "kind";
    [Id(10)] public string? Agent { get; set; }
    [Id(11)] public string? OwnerMemberId { get; set; }
    [Id(12)] public string? OwnerSessionId { get; set; }
    [Id(13)] public bool Blocked { get; set; }
    [Id(14)] public string? BlockReason { get; set; }
    [Id(15)] public long? DelayedUntilMs { get; set; }
    [Id(16)] public bool Mailbox { get; set; }
    [Id(17)] public bool Archived { get; set; }
    [Id(18)] public bool Removed { get; set; }
    [Id(19)] public int RefsCount { get; set; }
    [Id(20)] public int WaitForCount { get; set; }
    [Id(21)] public int PreTaskCount { get; set; }
    [Id(22)] public long UpdatedAtMs { get; set; }
    [Id(23)] public long Rev { get; set; }
    [Id(24)] public List<string> WaitFor { get; set; } = new();
    [Id(25)] public string? BlockedBy { get; set; }
    [Id(26)] public List<string> PreTask { get; set; } = new();
    [Id(27)] public bool PreTaskTruncated { get; set; }
}

[GenerateSerializer]
public sealed class TaskCreateRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string? ParentId { get; set; }
    [Id(2)] public string Title { get; set; } = "";
    [Id(3)] public string? Brief { get; set; }
    [Id(4)] public string? Detail { get; set; }
    [Id(5)] public string? DetailRef { get; set; }
    [Id(6)] public string? Kind { get; set; }
    [Id(7)] public int? Weight { get; set; }
    [Id(8)] public string? Flow { get; set; }
    [Id(9)] public string? Stage { get; set; }
    [Id(10)] public string? FlowSource { get; set; }
    [Id(11)] public string? Agent { get; set; }
    [Id(12)] public string? OwnerMemberId { get; set; }
    [Id(13)] public string? OwnerSessionId { get; set; }
    [Id(14)] public bool? Blocked { get; set; }
    [Id(15)] public string? BlockReason { get; set; }
    [Id(16)] public string? BlockedBy { get; set; }
    [Id(17)] public List<string>? WaitFor { get; set; }
    [Id(18)] public List<string>? PreTask { get; set; }
    [Id(19)] public long? DelayedUntilMs { get; set; }
    [Id(20)] public bool? Mailbox { get; set; }
    [Id(21)] public List<string>? Refs { get; set; }
    [Id(22)] public string? Status { get; set; }
    [Id(23)] public string? BeforeId { get; set; }
    [Id(24)] public string? AfterId { get; set; }
    [Id(25)] public long? ExpectedTreeRev { get; set; }
    [Id(26)] public string? ActorSessionId { get; set; }
    [Id(27)] public string? ActorKind { get; set; } = "system";
    [Id(28)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class TaskInitializeRequest
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public string? ParentId { get; set; }
    [Id(2)] public string CommandId { get; set; } = "";
    [Id(3)] public string Title { get; set; } = "";
    [Id(4)] public string? Brief { get; set; }
    [Id(5)] public string? Detail { get; set; }
    [Id(6)] public string? DetailRef { get; set; }
    [Id(7)] public string? Kind { get; set; }
    [Id(8)] public int? Weight { get; set; }
    [Id(9)] public string? Flow { get; set; }
    [Id(10)] public string? Stage { get; set; }
    [Id(11)] public string? FlowSource { get; set; }
    [Id(12)] public string? Agent { get; set; }
    [Id(13)] public string? OwnerMemberId { get; set; }
    [Id(14)] public string? OwnerSessionId { get; set; }
    [Id(15)] public bool? Blocked { get; set; }
    [Id(16)] public string? BlockReason { get; set; }
    [Id(17)] public string? BlockedBy { get; set; }
    [Id(18)] public List<string>? WaitFor { get; set; }
    [Id(19)] public List<string>? PreTask { get; set; }
    [Id(20)] public long? DelayedUntilMs { get; set; }
    [Id(21)] public bool? Mailbox { get; set; }
    [Id(22)] public List<string>? Refs { get; set; }
    [Id(23)] public string? Status { get; set; }
    [Id(24)] public string? ActorSessionId { get; set; }
    [Id(25)] public string? ActorKind { get; set; } = "system";
    [Id(26)] public string? ActorMemberId { get; set; }
    [Id(27)] public int Order { get; set; }
}

[GenerateSerializer]
public sealed class TaskCreateResult
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public string? ParentId { get; set; }
    [Id(2)] public long TaskRev { get; set; }
    [Id(3)] public long TreeRev { get; set; }
    [Id(4)] public int SiblingRank { get; set; }
    [Id(5)] public string Status { get; set; } = "todo";
    [Id(6)] public bool Replayed { get; set; }
}

[GenerateSerializer]
public sealed class MoveTaskRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public string? ParentId { get; set; }
    [Id(3)] public string? BeforeId { get; set; }
    [Id(4)] public string? AfterId { get; set; }
    [Id(5)] public int? Index { get; set; }
    [Id(6)] public long? ExpectedTreeRev { get; set; }
    [Id(7)] public string? ActorSessionId { get; set; }
    [Id(8)] public string? ActorKind { get; set; } = "system";
    [Id(9)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class MoveTaskResult
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public string? ParentId { get; set; }
    [Id(2)] public int SiblingRank { get; set; }
    [Id(3)] public long TreeRev { get; set; }
    [Id(4)] public bool Replayed { get; set; }
}

[GenerateSerializer]
public sealed class TreeQuery
{
    [Id(0)] public string? RootTaskId { get; set; }
    [Id(1)] public int Depth { get; set; } = 2;
    [Id(2)] public int Limit { get; set; } = 100;
    [Id(3)] public string? Cursor { get; set; }
    [Id(4)] public bool IncludeArchived { get; set; }
    [Id(5)] public bool IncludeRemoved { get; set; }
}

[GenerateSerializer]
public sealed class TreeNodeSkeleton
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public string? ParentId { get; set; }
    [Id(2)] public int SiblingRank { get; set; }
    [Id(3)] public string RootId { get; set; } = "";
    [Id(4)] public int Depth { get; set; }
    [Id(5)] public string TitleShort { get; set; } = "";
    [Id(6)] public string Kind { get; set; } = "impl";
    [Id(7)] public int Weight { get; set; } = 2;
    [Id(8)] public string StatusShort { get; set; } = "todo";
    [Id(9)] public string StageShort { get; set; } = "";
    [Id(10)] public string? Agent { get; set; }
    [Id(11)] public bool Blocked { get; set; }
    [Id(12)] public bool Archived { get; set; }
    [Id(13)] public bool Removed { get; set; }
    [Id(14)] public int ChildCount { get; set; }
    [Id(15)] public string FlowShort { get; set; } = "";
}

[GenerateSerializer]
public sealed class TreeSkeletonResult
{
    [Id(0)] public long TreeRev { get; set; }
    [Id(1)] public List<TreeNodeSkeleton> Nodes { get; set; } = new();
    [Id(2)] public string? NextCursor { get; set; }
    [Id(3)] public bool HasMore { get; set; }
    [Id(4)] public bool Truncated { get; set; }
    [Id(5)] public int OmittedCount { get; set; }
    [Id(6)] public int TotalVisible { get; set; }
}

[GenerateSerializer]
public sealed class TaskFieldPatchRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedRev { get; set; }
    [Id(3)] public string? Title { get; set; }
    [Id(4)] public string? Brief { get; set; }
    [Id(5)] public string? Detail { get; set; }
    [Id(6)] public string? DetailRef { get; set; }
    [Id(7)] public int? Weight { get; set; }
    [Id(8)] public string? Agent { get; set; }
    [Id(9)] public string? OwnerMemberId { get; set; }
    [Id(10)] public string? OwnerSessionId { get; set; }
    [Id(11)] public bool? Blocked { get; set; }
    [Id(12)] public string? BlockReason { get; set; }
    [Id(13)] public string? BlockedBy { get; set; }
    [Id(14)] public List<string>? WaitFor { get; set; }
    [Id(15)] public List<string>? PreTask { get; set; }
    [Id(16)] public long? DelayedUntilMs { get; set; }
    [Id(17)] public bool ClearDelayedUntil { get; set; }
    [Id(18)] public bool? Mailbox { get; set; }
    [Id(19)] public List<string>? Refs { get; set; }
    [Id(20)] public string? ActorSessionId { get; set; }
    [Id(21)] public string? ActorKind { get; set; } = "system";
    [Id(22)] public string? ActorMemberId { get; set; }
    [Id(23)] public string? Outcome { get; set; }
}

[GenerateSerializer]
public sealed class TaskUpdateResult
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public long Rev { get; set; }
    [Id(2)] public long UpdatedAtMs { get; set; }
    [Id(3)] public bool Replayed { get; set; }
}

[GenerateSerializer]
public sealed class TaskProjectionUpdate
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public string? TitleShort { get; set; }
    [Id(3)] public string? StatusShort { get; set; }
    [Id(4)] public string? StageShort { get; set; }
    [Id(5)] public string? FlowShort { get; set; }
    [Id(6)] public string? Agent { get; set; }
    [Id(7)] public int? Weight { get; set; }
    [Id(8)] public bool? Blocked { get; set; }
    [Id(9)] public long? TaskRev { get; set; }
    [Id(10)] public long? ExpectedTreeRev { get; set; }
}

[GenerateSerializer]
public sealed class BoardProjectionResult
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public long TreeRev { get; set; }
    [Id(2)] public bool Replayed { get; set; }
}

public sealed class BoardTaskCommandException : Exception
{
    public string Code { get; }
    public BoardTaskCommandException(string code, string message, Exception? inner = null) : base(message, inner) { Code = code; }
}

public static class BoardTaskErrors
{
    public const string Prefix = "board_task_command:";

    public static InvalidOperationException Fail(string code, string message) => new(Prefix + code + ": " + message);

    public static string? ExtractCode(string? message)
    {
        if (string.IsNullOrEmpty(message) || !message.StartsWith(Prefix, StringComparison.Ordinal)) return null;
        var rest = message.Substring(Prefix.Length);
        var separator = rest.IndexOf(':');
        return separator <= 0 ? null : rest.Substring(0, separator);
    }

    public static BoardTaskCommandException? Find(Exception? exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is BoardTaskCommandException command) return command;
            var code = ExtractCode(current.Message);
            if (code is not null) return new BoardTaskCommandException(code, current.Message, current);
        }
        return null;
    }

    public static string? CodeOf(Exception? exception) => Find(exception)?.Code;
}

public static class TaskFlowCatalog
{
    public static readonly string[] Kinds = ["scenario", "module", "impl", "analysis", "report"];
    public static readonly string[] ContainerKinds = ["scenario", "module"];
    public static readonly string[] Statuses = ["todo", "inprocess", "completed"];
    public static readonly string[] FlowSources = ["kind", "explicit", "fallback"];
    public static readonly string[] WaitForValues = ["user", "leader", "member"];
    public const string ScenarioFlow = "scenario";
    public static readonly Dictionary<string, string[]> Flows = new(StringComparer.Ordinal)
    {
        ["common"] = ["container"],
        ["imp"] = ["development", "review"],
        ["report"] = ["development", "review", "delivery"],
        ["scenario"] = ["development", "delivery"],
    };

    public static bool IsContainerKind(string? kind) => ContainerKinds.Contains((kind ?? "").Trim(), StringComparer.Ordinal);

    public static (string Flow, string Stage, string FlowSource) Resolve(string kind, string? flow, string? stage, string? flowSource)
    {
        var normalizedKind = (kind ?? "").Trim();
        var normalizedFlow = (flow ?? "").Trim();
        var defaultFlow = normalizedKind == "impl" ? "imp" : normalizedKind == "report" ? "report" : normalizedKind == "scenario" ? ScenarioFlow : "common";
        var chosenFlow = normalizedFlow.Length == 0 ? defaultFlow : normalizedFlow;
        if (!Flows.TryGetValue(chosenFlow, out var stages)) throw BoardTaskErrors.Fail("invalid_flow", $"unknown task flow '{chosenFlow}'");
        var normalizedStage = (stage ?? "").Trim();
        var chosenStage = normalizedStage.Length == 0 ? stages[0] : normalizedStage;
        if (!stages.Contains(chosenStage, StringComparer.Ordinal)) throw BoardTaskErrors.Fail("invalid_stage", $"stage '{chosenStage}' is not valid for flow '{chosenFlow}'");
        var source = (flowSource ?? "").Trim();
        if (source.Length == 0) source = normalizedFlow.Length == 0 ? "kind" : "explicit";
        if (!FlowSources.Contains(source, StringComparer.Ordinal)) throw BoardTaskErrors.Fail("invalid_flow_source", $"unknown flowSource '{source}'");
        return (chosenFlow, chosenStage, source);
    }
}

public sealed class TaskSpec
{
    public string TaskId { get; set; } = "";
    public string? ParentId { get; set; }
    public string Title { get; set; } = "";
    public string Brief { get; set; } = "";
    public string Detail { get; set; } = "";
    public string DetailRef { get; set; } = "";
    public string Kind { get; set; } = "impl";
    public int Weight { get; set; } = 2;
    public string Flow { get; set; } = "imp";
    public string Stage { get; set; } = "development";
    public string FlowSource { get; set; } = "kind";
    public string? Agent { get; set; }
    public string? OwnerMemberId { get; set; }
    public string? OwnerSessionId { get; set; }
    public bool Blocked { get; set; }
    public string? BlockReason { get; set; }
    public string? BlockedBy { get; set; }
    public List<string> WaitFor { get; set; } = new();
    public List<string> PreTask { get; set; } = new();
    public long? DelayedUntilMs { get; set; }
    public bool Mailbox { get; set; }
    public List<string> Refs { get; set; } = new();
    public string Status { get; set; } = "todo";
}

public static class TaskAgentNames
{
    private static readonly System.Text.RegularExpressions.Regex LeaderPattern = new(@"^(leader|lead)(-\d+)?$", System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.CultureInvariant);

    public static bool IsLeaderDesignation(string? agent)
    {
        var value = (agent ?? "").Trim();
        return value.Length > 0 && LeaderPattern.IsMatch(value);
    }
}

public static class BoardTaskValidation
{
    private static readonly Regex TaskIdPattern = new(@"^m[1-9][0-9]*(\.[1-9][0-9]*)*$", RegexOptions.Compiled);
    private static readonly Regex SpacePattern = new(@"\s+", RegexOptions.Compiled);

    public static string ValidateCommandId(string? commandId)
    {
        var value = commandId ?? "";
        if (value.Length == 0 || value.Length > 128 || value.Trim().Length != value.Length || value.Any(c => char.IsControl(c) || char.IsWhiteSpace(c)))
            throw BoardTaskErrors.Fail("invalid_command_id", "commandId must be 1-128 non-control non-whitespace characters");
        return value;
    }

    public static string ValidateTaskId(string? taskId)
    {
        var value = (taskId ?? "").Trim();
        if (value.Length > 128 || !TaskIdPattern.IsMatch(value)) throw BoardTaskErrors.Fail("invalid_task_id", $"invalid taskId '{value}'");
        return value;
    }

    public static string? NormalizeParentId(string? parentId)
    {
        if (string.IsNullOrWhiteSpace(parentId) || parentId.Trim() == "/") return null;
        return ValidateTaskId(parentId);
    }

    public static string ValidateTitle(string? title)
    {
        var value = (title ?? "").Trim().Normalize(NormalizationForm.FormC);
        if (value.Length == 0 || value.Any(char.IsControl) || CountRunes(value) > 200 || Encoding.UTF8.GetByteCount(value) > 1024)
            throw BoardTaskErrors.Fail("invalid_title", "title must be 1-200 code points, <=1024 bytes, without control characters");
        return value;
    }

    public static string ValidateText(string? value, int maxRunes, int maxBytes, bool allowNewlines, string code, string field, bool trim = true)
    {
        var text = value ?? "";
        if (trim) text = text.Trim();
        foreach (var ch in text)
        {
            if (char.IsControl(ch) && !(allowNewlines && ch is '\n' or '\r' or '\t')) throw BoardTaskErrors.Fail(code, $"{field} contains control characters");
        }
        if (CountRunes(text) > maxRunes || Encoding.UTF8.GetByteCount(text) > maxBytes) throw BoardTaskErrors.Fail(code, $"{field} exceeds {maxRunes} code points or {maxBytes} UTF-8 bytes");
        return text;
    }

    public static string? ValidateOptionalLine(string? value, int maxRunes, string code, string field)
    {
        if (value is null) return null;
        var text = value.Trim().Normalize(NormalizationForm.FormC);
        if (text.Length == 0) return null;
        if (text.Any(char.IsControl) || CountRunes(text) > maxRunes) throw BoardTaskErrors.Fail(code, $"{field} exceeds {maxRunes} code points or contains control characters");
        return text;
    }

    public static string ValidateKind(string? kind)
    {
        var value = string.IsNullOrWhiteSpace(kind) ? "impl" : kind.Trim();
        if (!TaskFlowCatalog.Kinds.Contains(value, StringComparer.Ordinal)) throw BoardTaskErrors.Fail("invalid_kind", $"unknown task kind '{value}'");
        return value;
    }

    public static int ValidateWeight(int? weight, int defaultValue = 2)
    {
        var value = weight ?? defaultValue;
        if (value < 1 || value > 5) throw BoardTaskErrors.Fail("invalid_weight", "weight must be 1..5");
        return value;
    }

    public static string ValidateStatus(string? status, string defaultValue = "todo")
    {
        var value = string.IsNullOrWhiteSpace(status) ? defaultValue : status.Trim();
        if (!TaskFlowCatalog.Statuses.Contains(value, StringComparer.Ordinal)) throw BoardTaskErrors.Fail("invalid_status", $"unknown task status '{value}'");
        return value;
    }

    public static List<string> ValidateWaitFor(IEnumerable<string>? values)
    {
        var result = new List<string>();
        foreach (var raw in values ?? Array.Empty<string>())
        {
            var value = (raw ?? "").Trim();
            if (!TaskFlowCatalog.WaitForValues.Contains(value, StringComparer.Ordinal)) throw BoardTaskErrors.Fail("invalid_wait_for", $"waitFor value '{value}' must be user|leader|member");
            if (!result.Contains(value, StringComparer.Ordinal)) result.Add(value);
        }
        return result;
    }

    public static List<string> ValidatePreTask(IEnumerable<string>? values)
    {
        var result = new List<string>();
        foreach (var raw in values ?? Array.Empty<string>())
        {
            var value = (raw ?? "").Trim();
            if (value.Length == 0 || value.Length > 128 || value.Any(char.IsControl)) throw BoardTaskErrors.Fail("invalid_pre_task", "preTask entries must be 1-128 non-control characters");
            if (!result.Contains(value, StringComparer.Ordinal)) result.Add(value);
            if (result.Count > 64) throw BoardTaskErrors.Fail("invalid_pre_task", "preTask is limited to 64 entries");
        }
        return result;
    }

    public static List<string> ValidateRefs(IEnumerable<string>? values)
    {
        var result = new List<string>();
        foreach (var raw in values ?? Array.Empty<string>())
        {
            var value = (raw ?? "").Trim();
            if (value.Length == 0 || value.Length > 512 || value.Any(char.IsControl)) throw BoardTaskErrors.Fail("invalid_refs", "refs entries must be 1-512 non-control characters");
            if (!result.Contains(value, StringComparer.Ordinal)) result.Add(value);
            if (result.Count > 64) throw BoardTaskErrors.Fail("invalid_refs", "refs are limited to 64 entries");
        }
        return result;
    }

    public static string? ValidateMemberRef(string? memberId, string code, string field)
    {
        if (memberId is null) return null;
        var value = memberId.Trim();
        if (value.Length == 0) return null;
        try
        {
            return TeamAuthority.ValidateMemberId(value);
        }
        catch (TeamCommandException)
        {
            throw BoardTaskErrors.Fail(code, $"{field} is not a valid memberId");
        }
    }

    public static string? ValidateOwnerSession(string? sessionId)
    {
        if (sessionId is null) return null;
        var value = sessionId.Trim();
        if (value.Length == 0) return null;
        if (value.Length > 128 || value.Any(char.IsControl)) throw BoardTaskErrors.Fail("invalid_owner_session", "ownerSessionId must be 1-128 non-control characters");
        return value;
    }

    public static TaskSpec ResolveCreate(string taskId, string? parentId, TaskCreateRequest request, long now)
    {
        ValidateCommandId(request.CommandId);
        ValidateTaskId(taskId);
        var kind = ValidateKind(request.Kind);
        var weight = ValidateWeight(request.Weight);
        var status = ValidateStatus(request.Status);
        var flow = TaskFlowCatalog.Resolve(kind, request.Flow, request.Stage, request.FlowSource);
        var blocked = request.Blocked ?? false;
        var spec = new TaskSpec
        {
            TaskId = taskId,
            ParentId = NormalizeParentId(parentId),
            Title = ValidateTitle(request.Title),
            Brief = ValidateText(request.Brief, 2000, 8192, true, "invalid_brief", "brief"),
            Detail = ValidateText(request.Detail, 4000, 16384, true, "invalid_detail", "detail"),
            DetailRef = ValidateText(request.DetailRef, 512, 512, false, "invalid_detail_ref", "detailRef", false),
            Kind = kind,
            Weight = weight,
            Flow = flow.Flow,
            Stage = flow.Stage,
            FlowSource = flow.FlowSource,
            Agent = ValidateOptionalLine(request.Agent, 64, "invalid_agent", "agent"),
            OwnerMemberId = ValidateMemberRef(request.OwnerMemberId, "invalid_owner_member_id", "ownerMemberId"),
            OwnerSessionId = ValidateOwnerSession(request.OwnerSessionId),
            Blocked = blocked,
            Mailbox = request.Mailbox ?? false,
            DelayedUntilMs = request.DelayedUntilMs,
            Refs = ValidateRefs(request.Refs),
            Status = status,
        };
        if (spec.DelayedUntilMs is <= 0) throw BoardTaskErrors.Fail("invalid_delayed_until", "delayedUntilMs must be positive");
        if (blocked)
        {
            spec.BlockReason = ValidateText(request.BlockReason, 500, 2000, true, "invalid_block_reason", "blockReason");
            spec.BlockedBy = ValidateOptionalLine(request.BlockedBy, 64, "invalid_blocked_by", "blockedBy");
            spec.WaitFor = ValidateWaitFor(request.WaitFor);
            spec.PreTask = ValidatePreTask(request.PreTask);
            if (spec.WaitFor.Count == 0) throw BoardTaskErrors.Fail("invalid_wait_for", "blocked tasks require at least one waitFor user|leader|member");
        }
        return spec;
    }

    public static TaskSpec ResolveInit(TaskInitializeRequest request, long now)
    {
        var createLike = new TaskCreateRequest
        {
            CommandId = ValidateCommandId(request.CommandId), ParentId = request.ParentId, Title = request.Title, Brief = request.Brief, Detail = request.Detail, DetailRef = request.DetailRef,
            Kind = request.Kind, Weight = request.Weight, Flow = request.Flow, Stage = request.Stage, FlowSource = request.FlowSource, Agent = request.Agent,
            OwnerMemberId = request.OwnerMemberId, OwnerSessionId = request.OwnerSessionId, Blocked = request.Blocked, BlockReason = request.BlockReason,
            BlockedBy = request.BlockedBy, WaitFor = request.WaitFor, PreTask = request.PreTask, DelayedUntilMs = request.DelayedUntilMs, Mailbox = request.Mailbox,
            Refs = request.Refs, Status = request.Status,
        };
        return ResolveCreate(request.TaskId, request.ParentId, createLike, now);
    }

    public static int CountRunes(string? value)
    {
        if (string.IsNullOrEmpty(value)) return 0;
        var count = 0;
        foreach (var _ in value.EnumerateRunes()) count++;
        return count;
    }

    public static string Truncate(string? value, int maxRunes, int maxBytes)
    {
        if (string.IsNullOrEmpty(value)) return "";
        var normalized = SpacePattern.Replace(value.Replace("\r", " ").Replace("\n", " ").Replace("\t", " "), " ").Trim();
        var sb = new StringBuilder();
        var runes = 0;
        var bytes = 0;
        foreach (var rune in normalized.EnumerateRunes())
        {
            if (runes >= maxRunes) break;
            var text = rune.ToString();
            var add = Encoding.UTF8.GetByteCount(text);
            if (bytes + add > maxBytes) break;
            sb.Append(text);
            bytes += add;
            runes++;
        }
        return sb.ToString();
    }
}

public static class TaskCardBuilder
{
    public static TaskCardProjectionState Build(TaskState state, long now)
    {
        var source = string.IsNullOrWhiteSpace(state.Brief) ? (state.Detail ?? "") : state.Brief;
        var preview = BoardTaskValidation.Truncate(source, 160, 512);
        var normalizedSource = string.Join(" ", source.Replace("\r", " ").Replace("\n", " ").Replace("\t", " ").Split(' ', StringSplitOptions.RemoveEmptyEntries));
        return new TaskCardProjectionState
        {
            TaskId = state.TaskId,
            Title = BoardTaskValidation.Truncate(state.Title, 160, 512),
            DescPreview = preview,
            DescPreviewTruncated = preview.Length < normalizedSource.Length,
            Kind = state.Kind,
            Weight = state.Weight,
            Status = state.Status,
            Flow = state.Flow,
            Stage = state.Stage,
            FlowSource = state.FlowSource,
            Agent = state.Agent,
            OwnerMemberId = state.OwnerMemberId,
            OwnerSessionId = state.OwnerSessionId,
            Blocked = state.Blocked,
            BlockReason = state.BlockReason,
            DelayedUntilMs = state.DelayedUntilMs,
            Mailbox = state.Mailbox,
            Archived = state.Archived,
            Removed = state.Removed,
            RefsCount = state.Refs?.Count ?? 0,
            WaitForCount = state.WaitFor?.Count ?? 0,
            PreTaskCount = state.PreTask?.Count ?? 0,
            UpdatedAtMs = now,
            Rev = state.Rev,
            WaitFor = new List<string>(state.WaitFor ?? new()),
            BlockedBy = state.BlockedBy,
            PreTask = (state.PreTask ?? new()).Take(16).ToList(),
            PreTaskTruncated = (state.PreTask?.Count ?? 0) > 16,
        };
    }
}

public static class BoardTaskHash
{
    private static string Hash(StringBuilder sb) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString()))).ToLowerInvariant();

    private static void Add(StringBuilder sb, string? value)
    {
        var text = value ?? "";
        sb.Append(text.Length).Append(':').Append(text).Append('|');
    }

    private static void Add(StringBuilder sb, IEnumerable<string?>? values)
    {
        var list = values?.ToList() ?? new List<string?>();
        sb.Append(list.Count).Append('[');
        foreach (var value in list) Add(sb, value);
        sb.Append(']');
    }

    public static string Create(TaskCreateRequest request)
    {
        var sb = new StringBuilder("create|");
        Add(sb, request.CommandId); Add(sb, request.ParentId); Add(sb, request.Title); Add(sb, request.Brief); Add(sb, request.Detail); Add(sb, request.DetailRef);
        Add(sb, request.Kind); Add(sb, request.Weight?.ToString(CultureInfo.InvariantCulture)); Add(sb, request.Flow); Add(sb, request.Stage); Add(sb, request.FlowSource);
        Add(sb, request.Agent); Add(sb, request.OwnerMemberId); Add(sb, request.OwnerSessionId); Add(sb, request.Blocked?.ToString()); Add(sb, request.BlockReason);
        Add(sb, request.BlockedBy); Add(sb, request.WaitFor); Add(sb, request.PreTask); Add(sb, request.DelayedUntilMs?.ToString(CultureInfo.InvariantCulture)); Add(sb, request.Mailbox?.ToString());
        Add(sb, request.Refs); Add(sb, request.Status); Add(sb, request.BeforeId); Add(sb, request.AfterId); Add(sb, request.ExpectedTreeRev?.ToString(CultureInfo.InvariantCulture));
        Add(sb, request.ActorSessionId); Add(sb, request.ActorKind); Add(sb, request.ActorMemberId);
        return Hash(sb);
    }

    public static string Init(TaskInitializeRequest request)
    {
        var sb = new StringBuilder("init|");
        Add(sb, request.TaskId); Add(sb, request.ParentId); Add(sb, request.CommandId); Add(sb, request.Title); Add(sb, request.Brief); Add(sb, request.Detail); Add(sb, request.DetailRef);
        Add(sb, request.Kind); Add(sb, request.Weight?.ToString(CultureInfo.InvariantCulture)); Add(sb, request.Flow); Add(sb, request.Stage); Add(sb, request.FlowSource);
        Add(sb, request.Agent); Add(sb, request.OwnerMemberId); Add(sb, request.OwnerSessionId); Add(sb, request.Blocked?.ToString()); Add(sb, request.BlockReason);
        Add(sb, request.BlockedBy); Add(sb, request.WaitFor); Add(sb, request.PreTask); Add(sb, request.DelayedUntilMs?.ToString(CultureInfo.InvariantCulture)); Add(sb, request.Mailbox?.ToString());
        Add(sb, request.Refs); Add(sb, request.Status);
        Add(sb, request.ActorSessionId); Add(sb, request.ActorKind); Add(sb, request.ActorMemberId); Add(sb, request.Order.ToString(CultureInfo.InvariantCulture));
        return Hash(sb);
    }

    public static string Move(MoveTaskRequest request)
    {
        var sb = new StringBuilder("move|");
        Add(sb, request.CommandId); Add(sb, request.TaskId); Add(sb, request.ParentId); Add(sb, request.BeforeId); Add(sb, request.AfterId);
        Add(sb, request.Index?.ToString(CultureInfo.InvariantCulture)); Add(sb, request.ExpectedTreeRev?.ToString(CultureInfo.InvariantCulture));
        Add(sb, request.ActorSessionId); Add(sb, request.ActorKind); Add(sb, request.ActorMemberId);
        return Hash(sb);
    }

    public static string TaskPatch(TaskFieldPatchRequest request)
    {
        var sb = new StringBuilder("task-patch|");
        Add(sb, request.CommandId); Add(sb, request.TaskId); Add(sb, request.ExpectedRev?.ToString(CultureInfo.InvariantCulture)); Add(sb, request.Title); Add(sb, request.Brief);
        Add(sb, request.Detail); Add(sb, request.DetailRef); Add(sb, request.Weight?.ToString(CultureInfo.InvariantCulture)); Add(sb, request.Agent); Add(sb, request.OwnerMemberId);
        Add(sb, request.OwnerSessionId); Add(sb, request.Blocked?.ToString()); Add(sb, request.BlockReason); Add(sb, request.BlockedBy); Add(sb, request.WaitFor);
        Add(sb, request.PreTask); Add(sb, request.DelayedUntilMs?.ToString(CultureInfo.InvariantCulture)); Add(sb, request.ClearDelayedUntil.ToString()); Add(sb, request.Mailbox?.ToString());
        Add(sb, request.Refs);
        Add(sb, request.ActorSessionId); Add(sb, request.ActorKind); Add(sb, request.ActorMemberId);
        Add(sb, request.Outcome);
        return Hash(sb);
    }

    public static string Projection(TaskProjectionUpdate request)
    {
        var sb = new StringBuilder("projection|");
        Add(sb, request.CommandId); Add(sb, request.TaskId); Add(sb, request.TitleShort); Add(sb, request.StatusShort); Add(sb, request.StageShort); Add(sb, request.FlowShort);
        Add(sb, request.Agent); Add(sb, request.Weight?.ToString(CultureInfo.InvariantCulture)); Add(sb, request.Blocked?.ToString()); Add(sb, request.TaskRev?.ToString(CultureInfo.InvariantCulture));
        Add(sb, request.ExpectedTreeRev?.ToString(CultureInfo.InvariantCulture));
        return Hash(sb);
    }
}

public static class BoardStateOps
{
    public const int CurrentStateVersion = 3;
    public const int MaxCommandResults = 256;

    public static void Normalize(BoardState state, string teamId, long now)
    {
        state.TeamId = teamId;
        state.Nodes ??= new Dictionary<string, BoardNode>(StringComparer.Ordinal);
        state.ChildrenOrder ??= new Dictionary<string, List<string>>(StringComparer.Ordinal);
        state.IdSeq ??= new Dictionary<string, long>(StringComparer.Ordinal);
        state.RootIds ??= new List<string>();
        state.ParentProgress ??= new Dictionary<string, ParentProgressState>(StringComparer.Ordinal);
        state.Summary ??= new BoardSummaryState();
        state.CommandResults ??= new Dictionary<string, CommandResultState>(StringComparer.Ordinal);
        state.Outbox ??= new List<OutboxEnvelope>();
        state.RecentAckedBatches ??= new List<AckedOutboxBatch>();
        if (state.NextLocalSeq == 0) state.NextLocalSeq = 1;
        if (state.OutboxMaxEvents <= 0) state.OutboxMaxEvents = BoardTaskOutboxLimits.DefaultMaxEvents;
        if (state.OutboxMaxBytes <= 0) state.OutboxMaxBytes = BoardTaskOutboxLimits.DefaultMaxBytes;
        OutboxEngine.ValidateLimits(state.OutboxMaxEvents, state.OutboxMaxBytes);
        foreach (var node in state.Nodes.Values)
        {
            node.TitleShort ??= "";
            node.StageShort ??= "";
            node.FlowShort ??= "";
        }
        var rootSeq = Math.Max(state.RootIdSeq, state.IdSeq.TryGetValue("/", out var seq) ? seq : 0);
        state.RootIdSeq = rootSeq;
        state.IdSeq["/"] = rootSeq;
        if (state.StateVersion < CurrentStateVersion)
        {
            RebuildDerived(state, now);
            state.StateVersion = CurrentStateVersion;
        }
    }

    public static BoardState Copy(BoardState state)
    {
        var copy = new BoardState
        {
            TeamId = state.TeamId,
            Nodes = (state.Nodes ?? new()).ToDictionary(kv => kv.Key, kv => CopyNode(kv.Value), StringComparer.Ordinal),
            ChildrenOrder = (state.ChildrenOrder ?? new()).ToDictionary(kv => kv.Key, kv => new List<string>(kv.Value ?? new()), StringComparer.Ordinal),
            IdSeq = new Dictionary<string, long>(state.IdSeq ?? new(), StringComparer.Ordinal),
            RootIds = new List<string>(state.RootIds ?? new()),
            RootIdSeq = state.RootIdSeq,
            TreeRev = state.TreeRev,
            UpdatedAtMs = state.UpdatedAtMs,
            ParentProgress = (state.ParentProgress ?? new()).ToDictionary(kv => kv.Key, kv => CopyProgress(kv.Value), StringComparer.Ordinal),
            Summary = CopySummary(state.Summary),
            CommandResults = (state.CommandResults ?? new()).ToDictionary(kv => kv.Key, kv => CopyCommandResult(kv.Value), StringComparer.Ordinal),
            Outbox = (state.Outbox ?? new()).Select(OutboxEngine.CopyEnvelope).ToList(),
            StateVersion = state.StateVersion,
            NextLocalSeq = state.NextLocalSeq,
            OutboxGeneration = state.OutboxGeneration,
            OutboxBytes = state.OutboxBytes,
            LastAckedBatchGeneration = state.LastAckedBatchGeneration,
            RecentAckedBatches = (state.RecentAckedBatches ?? new()).Select(OutboxEngine.CopyAckedBatch).ToList(),
            OutboxMaxEvents = state.OutboxMaxEvents,
            OutboxMaxBytes = state.OutboxMaxBytes,
        };
        return copy;
    }

    public static BoardNode CopyNode(BoardNode n) => new()
    {
        TaskId = n.TaskId, ParentId = n.ParentId, SiblingRank = n.SiblingRank, RootId = n.RootId, TitleShort = n.TitleShort, Kind = n.Kind, Weight = n.Weight,
        StatusShort = n.StatusShort, RemovedMarker = n.RemovedMarker, ArchivedMarker = n.ArchivedMarker, StageShort = n.StageShort, Agent = n.Agent,
        Blocked = n.Blocked, FlowShort = n.FlowShort, TaskRev = n.TaskRev, UpdatedAtMs = n.UpdatedAtMs,
    };

    public static CommandResultState CopyCommandResult(CommandResultState r) => new()
    {
        CommandId = r.CommandId, Operation = r.Operation, PayloadHash = r.PayloadHash, ResultCode = r.ResultCode, TaskId = r.TaskId, ParentId = r.ParentId,
        TaskRev = r.TaskRev, TreeRev = r.TreeRev, SiblingRank = r.SiblingRank, Status = r.Status, AtMs = r.AtMs,
        EventTypes = r.EventTypes is null ? null : new List<string>(r.EventTypes), Signed = r.Signed, AliasedToSubmit = r.AliasedToSubmit, CoverageNote = r.CoverageNote, WakeHint = r.WakeHint,
    };

    public static ParentProgressState CopyProgress(ParentProgressState p) => new()
    {
        ParentId = p.ParentId, ChildrenCount = p.ChildrenCount, ActiveChildren = p.ActiveChildren, TodoChildren = p.TodoChildren, InProcessChildren = p.InProcessChildren,
        DoneChildren = p.DoneChildren, BlockedChildren = p.BlockedChildren, RemovedChildren = p.RemovedChildren, ArchivedChildren = p.ArchivedChildren,
        TotalWeight = p.TotalWeight, DoneWeight = p.DoneWeight, Revision = p.Revision, UpdatedAtMs = p.UpdatedAtMs,
    };

    public static BoardSummaryState CopySummary(BoardSummaryState? s) => new()
    {
        TotalNodes = s?.TotalNodes ?? 0, ActiveNodes = s?.ActiveNodes ?? 0, ArchivedNodes = s?.ArchivedNodes ?? 0, RemovedNodes = s?.RemovedNodes ?? 0,
        BlockedNodes = s?.BlockedNodes ?? 0, DoneNodes = s?.DoneNodes ?? 0, ContainerNodes = s?.ContainerNodes ?? 0, TotalWeight = s?.TotalWeight ?? 0,
        DoneWeight = s?.DoneWeight ?? 0, Revision = s?.Revision ?? 0, UpdatedAtMs = s?.UpdatedAtMs ?? 0,
    };

    public static void AddCommandResult(Dictionary<string, CommandResultState> results, CommandResultState result)
    {
        results[result.CommandId] = result;
        while (results.Count > MaxCommandResults)
        {
            var oldest = results.Values.OrderBy(r => r.AtMs).ThenBy(r => r.CommandId, StringComparer.Ordinal).First();
            results.Remove(oldest.CommandId);
        }
    }

    public static List<string> GetSiblingList(BoardState state, string? parentId)
    {
        if (parentId is null) return state.RootIds;
        if (!state.ChildrenOrder.TryGetValue(parentId, out var list))
        {
            list = new List<string>();
            state.ChildrenOrder[parentId] = list;
        }
        return list;
    }

    public static void ReindexSiblings(BoardState state, List<string> siblings)
    {
        for (var i = 0; i < siblings.Count; i++)
        {
            if (state.Nodes.TryGetValue(siblings[i], out var node)) node.SiblingRank = i;
        }
        siblings.RemoveAll(id => !state.Nodes.ContainsKey(id));
        for (var i = 0; i < siblings.Count; i++) state.Nodes[siblings[i]].SiblingRank = i;
    }

    public static void RefreshDerivedAfterMutation(BoardState state, string? oldParent, string? newParent, long now)
    {
        ComputeParentProgress(state, "/", now);
        var seen = new HashSet<string>(StringComparer.Ordinal) { "/" };
        foreach (var parent in new[] { oldParent, newParent })
        {
            if (parent is null) continue;
            if (seen.Add(parent)) ComputeParentProgress(state, parent, now);
        }
        RebuildSummary(state, now);
    }

    public static void RebuildDerived(BoardState state, long now)
    {
        state.ParentProgress.Clear();
        ComputeParentProgress(state, "/", now);
        var parents = new HashSet<string>(StringComparer.Ordinal);
        foreach (var node in state.Nodes.Values)
        {
            if (!string.IsNullOrEmpty(node.ParentId)) parents.Add(node.ParentId);
        }
        foreach (var parent in parents) if (state.Nodes.ContainsKey(parent)) ComputeParentProgress(state, parent, now);
        RebuildSummary(state, now);
    }

    public static void ComputeParentProgress(BoardState state, string parentKey, long now)
    {
        var isRoot = parentKey == "/";
        var siblings = isRoot ? state.RootIds : (state.ChildrenOrder.TryGetValue(parentKey, out var list) ? list : new List<string>());
        var existing = state.ParentProgress.TryGetValue(parentKey, out var old) ? old : null;
        var progress = new ParentProgressState
        {
            ParentId = parentKey,
            Revision = (old?.Revision ?? 0) + 1,
            UpdatedAtMs = now,
        };
        foreach (var id in siblings)
        {
            if (!state.Nodes.TryGetValue(id, out var node)) continue;
            progress.ChildrenCount++;
            if (node.RemovedMarker) { progress.RemovedChildren++; continue; }
            if (node.ArchivedMarker) { progress.ArchivedChildren++; continue; }
            progress.ActiveChildren++;
            if (node.Blocked) progress.BlockedChildren++;
            progress.TotalWeight += node.Weight;
            switch (node.StatusShort)
            {
                case "completed": progress.DoneChildren++; progress.DoneWeight += node.Weight; break;
                case "inprocess": progress.InProcessChildren++; break;
                default: progress.TodoChildren++; break;
            }
        }
        state.ParentProgress[parentKey] = progress;
    }

    public static void RebuildSummary(BoardState state, long now)
    {
        var summary = new BoardSummaryState { Revision = (state.Summary?.Revision ?? 0) + 1, UpdatedAtMs = now };
        foreach (var node in state.Nodes.Values)
        {
            summary.TotalNodes++;
            if (node.RemovedMarker) { summary.RemovedNodes++; continue; }
            if (node.ArchivedMarker) { summary.ArchivedNodes++; continue; }
            summary.ActiveNodes++;
            if (node.Blocked) summary.BlockedNodes++;
            if (TaskFlowCatalog.IsContainerKind(node.Kind)) summary.ContainerNodes++;
            summary.TotalWeight += node.Weight;
            if (node.StatusShort == "completed") { summary.DoneNodes++; summary.DoneWeight += node.Weight; }
        }
        state.Summary = summary;
    }

    public static void UpdateSubtreeRoot(BoardState state, string taskId, string rootId)
    {
        var stack = new Stack<string>();
        stack.Push(taskId);
        var visited = new HashSet<string>(StringComparer.Ordinal);
        while (stack.Count > 0)
        {
            var id = stack.Pop();
            if (!visited.Add(id) || !state.Nodes.TryGetValue(id, out var node)) continue;
            node.RootId = rootId;
            if (state.ChildrenOrder.TryGetValue(id, out var children))
            {
                for (var i = children.Count - 1; i >= 0; i--) stack.Push(children[i]);
            }
        }
    }
}

public static class TaskStateOps
{
    public const int CurrentStateVersion = 4;
    public const int MaxCommandResults = 256;

    public static void Normalize(TaskState state, string taskId, long now)
    {
        if (string.IsNullOrEmpty(state.TaskId)) state.TaskId = taskId;
        state.Title ??= "";
        state.Brief ??= "";
        state.Detail ??= "";
        state.DetailRef ??= "";
        state.WaitFor ??= new List<string>();
        state.PreTask ??= new List<string>();
        state.Refs ??= new List<string>();
        state.CommandResults ??= new Dictionary<string, CommandResultState>(StringComparer.Ordinal);
        state.Outbox ??= new List<OutboxEnvelope>();
        state.RecentAckedBatches ??= new List<AckedOutboxBatch>();
        if (state.NextLocalSeq == 0) state.NextLocalSeq = 1;
        if (state.OutboxMaxEvents <= 0) state.OutboxMaxEvents = BoardTaskOutboxLimits.DefaultMaxEvents;
        if (state.OutboxMaxBytes <= 0) state.OutboxMaxBytes = BoardTaskOutboxLimits.DefaultMaxBytes;
        OutboxEngine.ValidateLimits(state.OutboxMaxEvents, state.OutboxMaxBytes);
        state.CardProjection ??= new TaskCardProjectionState();
        if (string.IsNullOrWhiteSpace(state.Kind)) state.Kind = "impl";
        if (state.Weight <= 0) state.Weight = 2;
        if (string.IsNullOrWhiteSpace(state.Flow) || string.IsNullOrWhiteSpace(state.Stage))
        {
            var flow = TaskFlowCatalog.Resolve(state.Kind, null, null, null);
            state.Flow = flow.Flow;
            state.Stage = flow.Stage;
            state.FlowSource = flow.FlowSource;
        }
        if (string.IsNullOrWhiteSpace(state.FlowSource)) state.FlowSource = "kind";
        if (state.CreatedAtMs <= 0) state.CreatedAtMs = state.UpdatedAtMs > 0 ? state.UpdatedAtMs : now;
        if (state.StateVersion < CurrentStateVersion || string.IsNullOrEmpty(state.CardProjection.TaskId) || state.CardProjection.Rev != state.Rev)
        {
            state.CardProjection = TaskCardBuilder.Build(state, now);
        }
        state.StateVersion = CurrentStateVersion;
    }

    public static TaskState NormalizeCopy(TaskState state, string taskId, long now)
    {
        var copy = Clone(state);
        Normalize(copy, taskId, now);
        return copy;
    }

    public static TaskState Clone(TaskState s)
    {
        var copy = new TaskState
        {
            TaskId = s.TaskId, Title = s.Title, Status = s.Status, Rev = s.Rev, UpdatedAtMs = s.UpdatedAtMs, Archived = s.Archived, Removed = s.Removed,
            Brief = s.Brief, Detail = s.Detail, DetailRef = s.DetailRef, Kind = s.Kind, Weight = s.Weight, Flow = s.Flow, Stage = s.Stage, FlowSource = s.FlowSource,
            Agent = s.Agent, OwnerMemberId = s.OwnerMemberId, OwnerSessionId = s.OwnerSessionId, Blocked = s.Blocked, BlockReason = s.BlockReason, BlockedBy = s.BlockedBy,
            WaitFor = new List<string>(s.WaitFor ?? new()), PreTask = new List<string>(s.PreTask ?? new()), DelayedUntilMs = s.DelayedUntilMs, Mailbox = s.Mailbox,
            Refs = new List<string>(s.Refs ?? new()), DoneAtMs = s.DoneAtMs, CreatedAtMs = s.CreatedAtMs, StateVersion = s.StateVersion,
            ProgressPreview = s.ProgressPreview, ProgressRef = s.ProgressRef, Outcome = s.Outcome, ReviewNote = s.ReviewNote, ReopenReason = s.ReopenReason,
            ReopenedAtMs = s.ReopenedAtMs, ArchivedAtMs = s.ArchivedAtMs, RemovedAtMs = s.RemovedAtMs,
            CardProjection = CopyCard(s.CardProjection),
            CommandResults = (s.CommandResults ?? new()).ToDictionary(kv => kv.Key, kv => BoardStateOps.CopyCommandResult(kv.Value), StringComparer.Ordinal),
            Outbox = (s.Outbox ?? new()).Select(OutboxEngine.CopyEnvelope).ToList(),
            NextLocalSeq = s.NextLocalSeq,
            OutboxGeneration = s.OutboxGeneration,
            OutboxBytes = s.OutboxBytes,
            LastAckedBatchGeneration = s.LastAckedBatchGeneration,
            RecentAckedBatches = (s.RecentAckedBatches ?? new()).Select(OutboxEngine.CopyAckedBatch).ToList(),
            OutboxMaxEvents = s.OutboxMaxEvents,
            OutboxMaxBytes = s.OutboxMaxBytes,
        };
        return copy;
    }

    public static TaskCardProjectionState CopyCard(TaskCardProjectionState? c) => new()
    {
        TaskId = c?.TaskId ?? "", Title = c?.Title ?? "", DescPreview = c?.DescPreview ?? "", DescPreviewTruncated = c?.DescPreviewTruncated ?? false, Kind = c?.Kind ?? "impl",
        Weight = c?.Weight ?? 2, Status = c?.Status ?? "todo", Flow = c?.Flow ?? "imp", Stage = c?.Stage ?? "development", FlowSource = c?.FlowSource ?? "kind",
        Agent = c?.Agent, OwnerMemberId = c?.OwnerMemberId, OwnerSessionId = c?.OwnerSessionId, Blocked = c?.Blocked ?? false, BlockReason = c?.BlockReason,
        DelayedUntilMs = c?.DelayedUntilMs, Mailbox = c?.Mailbox ?? false, Archived = c?.Archived ?? false, Removed = c?.Removed ?? false, RefsCount = c?.RefsCount ?? 0,
        WaitForCount = c?.WaitForCount ?? 0, PreTaskCount = c?.PreTaskCount ?? 0, UpdatedAtMs = c?.UpdatedAtMs ?? 0, Rev = c?.Rev ?? 0,
        WaitFor = new List<string>(c?.WaitFor ?? new()), BlockedBy = c?.BlockedBy, PreTask = new List<string>(c?.PreTask ?? new()), PreTaskTruncated = c?.PreTaskTruncated ?? false,
    };

    public static void Assign(TaskState target, TaskState source)
    {
        target.TaskId = source.TaskId;
        target.Title = source.Title;
        target.Status = source.Status;
        target.Rev = source.Rev;
        target.UpdatedAtMs = source.UpdatedAtMs;
        target.Archived = source.Archived;
        target.Removed = source.Removed;
        target.Brief = source.Brief;
        target.Detail = source.Detail;
        target.DetailRef = source.DetailRef;
        target.Kind = source.Kind;
        target.Weight = source.Weight;
        target.Flow = source.Flow;
        target.Stage = source.Stage;
        target.FlowSource = source.FlowSource;
        target.Agent = source.Agent;
        target.OwnerMemberId = source.OwnerMemberId;
        target.OwnerSessionId = source.OwnerSessionId;
        target.Blocked = source.Blocked;
        target.BlockReason = source.BlockReason;
        target.BlockedBy = source.BlockedBy;
        target.WaitFor = new List<string>(source.WaitFor ?? new());
        target.PreTask = new List<string>(source.PreTask ?? new());
        target.DelayedUntilMs = source.DelayedUntilMs;
        target.Mailbox = source.Mailbox;
        target.Refs = new List<string>(source.Refs ?? new());
        target.DoneAtMs = source.DoneAtMs;
        target.CreatedAtMs = source.CreatedAtMs;
        target.StateVersion = source.StateVersion;
        target.CardProjection = CopyCard(source.CardProjection);
        target.CommandResults = (source.CommandResults ?? new()).ToDictionary(kv => kv.Key, kv => BoardStateOps.CopyCommandResult(kv.Value), StringComparer.Ordinal);
        target.Outbox = (source.Outbox ?? new()).Select(OutboxEngine.CopyEnvelope).ToList();
        target.NextLocalSeq = source.NextLocalSeq;
        target.OutboxGeneration = source.OutboxGeneration;
        target.OutboxBytes = source.OutboxBytes;
        target.LastAckedBatchGeneration = source.LastAckedBatchGeneration;
        target.RecentAckedBatches = (source.RecentAckedBatches ?? new()).Select(OutboxEngine.CopyAckedBatch).ToList();
        target.OutboxMaxEvents = source.OutboxMaxEvents;
        target.OutboxMaxBytes = source.OutboxMaxBytes;
        target.ProgressPreview = source.ProgressPreview;
        target.ProgressRef = source.ProgressRef;
        target.Outcome = source.Outcome;
        target.ReviewNote = source.ReviewNote;
        target.ReopenReason = source.ReopenReason;
        target.ReopenedAtMs = source.ReopenedAtMs;
        target.ArchivedAtMs = source.ArchivedAtMs;
        target.RemovedAtMs = source.RemovedAtMs;
    }

    public static TaskState FromSpec(TaskSpec spec, long now)
    {
        var state = new TaskState
        {
            TaskId = spec.TaskId, Title = spec.Title, Brief = spec.Brief, Detail = spec.Detail, DetailRef = spec.DetailRef, Kind = spec.Kind, Weight = spec.Weight,
            Flow = spec.Flow, Stage = spec.Stage, FlowSource = spec.FlowSource, Agent = spec.Agent, OwnerMemberId = spec.OwnerMemberId, OwnerSessionId = spec.OwnerSessionId,
            Blocked = spec.Blocked, BlockReason = spec.BlockReason, BlockedBy = spec.BlockedBy, WaitFor = new List<string>(spec.WaitFor), PreTask = new List<string>(spec.PreTask),
            DelayedUntilMs = spec.DelayedUntilMs, Mailbox = spec.Mailbox, Refs = new List<string>(spec.Refs), Status = spec.Status, Archived = false, Removed = false,
            Rev = 1, UpdatedAtMs = now, CreatedAtMs = now, DoneAtMs = spec.Status == "completed" ? now : null, StateVersion = CurrentStateVersion,
            CommandResults = new Dictionary<string, CommandResultState>(StringComparer.Ordinal), Outbox = new List<OutboxEnvelope>(),
            RecentAckedBatches = new List<AckedOutboxBatch>(), OutboxMaxEvents = BoardTaskOutboxLimits.DefaultMaxEvents, OutboxMaxBytes = BoardTaskOutboxLimits.DefaultMaxBytes,
            NextLocalSeq = 1,
        };
        state.CardProjection = TaskCardBuilder.Build(state, now);
        return state;
    }

    public static (bool Changed, List<string> Fields) ApplyPatch(TaskState draft, TaskFieldPatchRequest patch, long now)
    {
        var changed = new List<string>();
        if (patch.Title is not null)
        {
            var title = BoardTaskValidation.ValidateTitle(patch.Title);
            if (!string.Equals(title, draft.Title, StringComparison.Ordinal)) { draft.Title = title; changed.Add("title"); }
        }
        if (patch.Brief is not null)
        {
            var brief = BoardTaskValidation.ValidateText(patch.Brief, 2000, 8192, true, "invalid_brief", "brief");
            if (!string.Equals(brief, draft.Brief, StringComparison.Ordinal)) { draft.Brief = brief; changed.Add("brief"); }
        }
        if (patch.Detail is not null)
        {
            var detail = BoardTaskValidation.ValidateText(patch.Detail, 4000, 16384, true, "invalid_detail", "detail");
            if (!string.Equals(detail, draft.Detail, StringComparison.Ordinal)) { draft.Detail = detail; changed.Add("detail"); }
        }
        if (patch.DetailRef is not null)
        {
            var detailRef = BoardTaskValidation.ValidateText(patch.DetailRef, 512, 512, false, "invalid_detail_ref", "detailRef", false);
            if (!string.Equals(detailRef, draft.DetailRef, StringComparison.Ordinal)) { draft.DetailRef = detailRef; changed.Add("detailRef"); }
        }
        if (patch.Outcome is not null)
        {
            var outcome = BoardTaskValidation.ValidateText(patch.Outcome, 2000, 8192, true, "invalid_outcome", "outcome");
            if (!string.Equals(outcome, draft.Outcome ?? "", StringComparison.Ordinal)) { draft.Outcome = outcome; changed.Add("outcome"); }
        }
        if (patch.Weight.HasValue)
        {
            var weight = BoardTaskValidation.ValidateWeight(patch.Weight.Value);
            if (weight != draft.Weight) { draft.Weight = weight; changed.Add("weight"); }
        }
        if (patch.Agent is not null)
        {
            var agent = BoardTaskValidation.ValidateOptionalLine(patch.Agent, 64, "invalid_agent", "agent");
            if (!string.Equals(agent, draft.Agent, StringComparison.Ordinal)) { draft.Agent = agent; changed.Add("agent"); }
        }
        if (patch.OwnerMemberId is not null)
        {
            var owner = BoardTaskValidation.ValidateMemberRef(patch.OwnerMemberId, "invalid_owner_member_id", "ownerMemberId");
            if (!string.Equals(owner, draft.OwnerMemberId, StringComparison.Ordinal)) { draft.OwnerMemberId = owner; changed.Add("ownerMemberId"); }
        }
        if (patch.OwnerSessionId is not null)
        {
            var ownerSession = BoardTaskValidation.ValidateOwnerSession(patch.OwnerSessionId);
            if (!string.Equals(ownerSession, draft.OwnerSessionId, StringComparison.Ordinal)) { draft.OwnerSessionId = ownerSession; changed.Add("ownerSessionId"); }
        }
        if (patch.Blocked.HasValue)
        {
            if (draft.Blocked != patch.Blocked.Value) { draft.Blocked = patch.Blocked.Value; changed.Add("blocked"); }
            if (!draft.Blocked)
            {
                if (draft.BlockReason is not null) { draft.BlockReason = null; changed.Add("blockReason"); }
                if (draft.BlockedBy is not null) { draft.BlockedBy = null; changed.Add("blockedBy"); }
                if (draft.WaitFor.Count > 0) { draft.WaitFor = new List<string>(); changed.Add("waitFor"); }
                if (draft.PreTask.Count > 0) { draft.PreTask = new List<string>(); changed.Add("preTask"); }
            }
        }
        if (draft.Blocked)
        {
            if (patch.BlockReason is not null)
            {
                var reason = BoardTaskValidation.ValidateText(patch.BlockReason, 500, 2000, true, "invalid_block_reason", "blockReason");
                if (reason.Length == 0) reason = null;
                if (!string.Equals(reason, draft.BlockReason, StringComparison.Ordinal)) { draft.BlockReason = reason; changed.Add("blockReason"); }
            }
            if (patch.BlockedBy is not null)
            {
                var blockedBy = BoardTaskValidation.ValidateOptionalLine(patch.BlockedBy, 64, "invalid_blocked_by", "blockedBy");
                if (!string.Equals(blockedBy, draft.BlockedBy, StringComparison.Ordinal)) { draft.BlockedBy = blockedBy; changed.Add("blockedBy"); }
            }
            if (patch.WaitFor is not null)
            {
                var waitFor = BoardTaskValidation.ValidateWaitFor(patch.WaitFor);
                if (!waitFor.SequenceEqual(draft.WaitFor, StringComparer.Ordinal)) { draft.WaitFor = waitFor; changed.Add("waitFor"); }
            }
            if (patch.PreTask is not null)
            {
                var preTask = BoardTaskValidation.ValidatePreTask(patch.PreTask);
                if (!preTask.SequenceEqual(draft.PreTask, StringComparer.Ordinal)) { draft.PreTask = preTask; changed.Add("preTask"); }
            }
        }
        else if (patch.BlockReason is not null || patch.BlockedBy is not null || patch.WaitFor is not null || patch.PreTask is not null)
        {
            throw BoardTaskErrors.Fail("invalid_field_patch", "block fields require blocked=true");
        }
        if (patch.ClearDelayedUntil && patch.DelayedUntilMs.HasValue) throw BoardTaskErrors.Fail("invalid_field_patch", "ClearDelayedUntil and DelayedUntilMs cannot both be set");
        if (patch.ClearDelayedUntil)
        {
            if (draft.DelayedUntilMs is not null) { draft.DelayedUntilMs = null; changed.Add("delayedUntil"); }
        }
        else if (patch.DelayedUntilMs.HasValue)
        {
            if (patch.DelayedUntilMs.Value <= 0) throw BoardTaskErrors.Fail("invalid_delayed_until", "delayedUntilMs must be positive");
            if (draft.DelayedUntilMs != patch.DelayedUntilMs) { draft.DelayedUntilMs = patch.DelayedUntilMs; changed.Add("delayedUntil"); }
        }
        if (patch.Mailbox.HasValue)
        {
            if (draft.Mailbox != patch.Mailbox.Value) { draft.Mailbox = patch.Mailbox.Value; changed.Add("mailbox"); }
        }
        if (patch.Refs is not null)
        {
            var refs = BoardTaskValidation.ValidateRefs(patch.Refs);
            if (!refs.SequenceEqual(draft.Refs, StringComparer.Ordinal)) { draft.Refs = refs; changed.Add("refs"); }
        }
        if (changed.Count > 0)
        {
            if (draft.Blocked && draft.WaitFor.Count == 0) throw BoardTaskErrors.Fail("invalid_wait_for", "blocked tasks require at least one waitFor user|leader|member");
            draft.CardProjection = TaskCardBuilder.Build(draft, now);
        }
        return (changed.Count > 0, changed);
    }

    public static TaskCardProjectionState EnsureCard(TaskState state, long now) =>
        string.IsNullOrEmpty(state.CardProjection?.TaskId) || state.CardProjection.Rev != state.Rev ? TaskCardBuilder.Build(state, now) : CopyCard(state.CardProjection);
}
