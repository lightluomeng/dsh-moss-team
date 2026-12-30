using System.Globalization;
using System.Text.Json;

namespace DshMossTeam.Platform;

[GenerateSerializer]
public sealed class TaskStartRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedRev { get; set; }
    [Id(3)] public string? ProgressPreview { get; set; }
    [Id(4)] public string? TextRef { get; set; }
    [Id(5)] public string? ActorSessionId { get; set; }
    [Id(6)] public string? ActorKind { get; set; } = "system";
    [Id(7)] public string? ActorMemberId { get; set; }
    [Id(8)] public string? ActorRole { get; set; }
}

[GenerateSerializer]
public sealed class TaskProgressRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedRev { get; set; }
    [Id(3)] public string? ProgressPreview { get; set; }
    [Id(4)] public string? TextRef { get; set; }
    [Id(5)] public string? Status { get; set; }
    [Id(6)] public string? ActorSessionId { get; set; }
    [Id(7)] public string? ActorKind { get; set; } = "system";
    [Id(8)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class TaskSubmitRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedRev { get; set; }
    [Id(3)] public string? CommentPreview { get; set; }
    [Id(4)] public string? TextRef { get; set; }
    [Id(5)] public bool ConfirmCoverage { get; set; }
    [Id(6)] public string? CoverageNote { get; set; }
    [Id(7)] public string? ActorSessionId { get; set; }
    [Id(8)] public string? ActorKind { get; set; } = "system";
    [Id(9)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class TaskAcceptRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedRev { get; set; }
    [Id(3)] public string? Verdict { get; set; }
    [Id(4)] public string? CommentPreview { get; set; }
    [Id(5)] public string? TextRef { get; set; }
    [Id(6)] public string? ActorSessionId { get; set; }
    [Id(7)] public string? ActorKind { get; set; } = "system";
    [Id(8)] public string? ActorMemberId { get; set; }
    [Id(9)] public bool ConfirmCoverage { get; set; }
    [Id(10)] public string? CoverageNote { get; set; }
}

[GenerateSerializer]
public sealed class TaskReopenRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedRev { get; set; }
    [Id(3)] public string Reason { get; set; } = "";
    [Id(4)] public string? ActorSessionId { get; set; }
    [Id(5)] public string? ActorKind { get; set; } = "system";
    [Id(6)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class TaskStageToRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedRev { get; set; }
    [Id(3)] public string Stage { get; set; } = "";
    [Id(4)] public string? Flow { get; set; }
    [Id(5)] public string Reason { get; set; } = "";
    [Id(6)] public string? ActorSessionId { get; set; }
    [Id(7)] public string? ActorKind { get; set; } = "system";
    [Id(8)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class TaskArrangeRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedRev { get; set; }
    [Id(3)] public string? Agent { get; set; }
    [Id(4)] public string? ActorSessionId { get; set; }
    [Id(5)] public string? ActorKind { get; set; } = "system";
    [Id(6)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class TaskRemoveRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedTreeRev { get; set; }
    [Id(3)] public long? ExpectedRev { get; set; }
    [Id(4)] public string? Reason { get; set; }
    [Id(5)] public string? ActorSessionId { get; set; }
    [Id(6)] public string? ActorKind { get; set; } = "system";
    [Id(7)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class TaskArchiveRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedTreeRev { get; set; }
    [Id(3)] public long? ExpectedRev { get; set; }
    [Id(4)] public string Trigger { get; set; } = "user";
    [Id(5)] public string? Reason { get; set; }
    [Id(6)] public string? ActorSessionId { get; set; }
    [Id(7)] public string? ActorKind { get; set; } = "system";
    [Id(8)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class TaskRestoreRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedTreeRev { get; set; }
    [Id(3)] public long? ExpectedRev { get; set; }
    [Id(4)] public string? Reason { get; set; }
    [Id(5)] public string? ActorSessionId { get; set; }
    [Id(6)] public string? ActorKind { get; set; } = "system";
    [Id(7)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class TaskPurgeRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long? ExpectedTreeRev { get; set; }
    [Id(3)] public string? ActorSessionId { get; set; }
    [Id(4)] public string? ActorKind { get; set; } = "system";
    [Id(5)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class BoardInitRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public bool TakeOver { get; set; }
    [Id(2)] public string? Confirm { get; set; }
    [Id(3)] public string? Reason { get; set; }
    [Id(4)] public string? ActorSessionId { get; set; }
    [Id(5)] public string? ActorKind { get; set; } = "system";
    [Id(6)] public string? ActorMemberId { get; set; }
}

[GenerateSerializer]
public sealed class BoardMaintainRequest
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public bool DryRun { get; set; } = true;
}

[GenerateSerializer]
public sealed class SubtreeReviewInfo
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public int ChildCount { get; set; }
    [Id(2)] public int UnclosedCount { get; set; }
    [Id(3)] public List<string> ChildIds { get; set; } = new();
}

[GenerateSerializer]
public sealed class TaskLifecycleResult
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public long Rev { get; set; }
    [Id(2)] public string Status { get; set; } = "todo";
    [Id(3)] public string Stage { get; set; } = "";
    [Id(4)] public string Flow { get; set; } = "";
    [Id(5)] public bool Replayed { get; set; }
    [Id(6)] public bool Signed { get; set; }
    [Id(7)] public bool AliasedToSubmit { get; set; }
    [Id(8)] public List<string> EventTypes { get; set; } = new();
    [Id(9)] public string? WakeHint { get; set; }
    [Id(10)] public SubtreeReviewInfo? SubtreeReview { get; set; }
    [Id(11)] public string? CoverageNote { get; set; }
}

[GenerateSerializer]
public sealed class BoardLifecycleResult
{
    [Id(0)] public string Operation { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long TreeRev { get; set; }
    [Id(3)] public bool Replayed { get; set; }
    [Id(4)] public List<string> AffectedTaskIds { get; set; } = new();
    [Id(5)] public int Count { get; set; }
    [Id(6)] public List<string> Inconsistencies { get; set; } = new();
    [Id(7)] public bool DryRun { get; set; }
    [Id(8)] public string? Trigger { get; set; }
}

public static class TaskLifecycleHash
{
    public static string Compute(object request)
    {
        var json = JsonSerializer.Serialize(request);
        using var document = JsonDocument.Parse(json);
        return OutboxCanonicalizer.PayloadHash(OutboxCanonicalizer.Canonicalize(document.RootElement));
    }
}

public static class TaskLifecycleEvents
{
    private static string? Preview(string? value, int max = 120) => string.IsNullOrWhiteSpace(value) ? null : BoardTaskValidation.Truncate(value.Trim(), max, max * 4);
    private static string? Ref(string? value) => string.IsNullOrWhiteSpace(value) ? null : BoardTaskValidation.Truncate(value.Trim(), 512, 2048);
    public static string Iso(long ms) => DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    private static OutboxEventDraft Draft(string type, Dictionary<string, object?> payload) => new() { EventType = type, PayloadJson = BoardTaskEventCatalog.CanonicalPayload(payload) };
    private static Dictionary<string, object?> Changed(string taskId, string field, object? valuePreview, object? oldPreview) => new()
    {
        ["taskId"] = taskId,
        ["changed"] = new Dictionary<string, object?> { ["field"] = field, ["valuePreview"] = valuePreview, ["oldPreview"] = oldPreview },
    };

    public static OutboxEventDraft Started(string taskId, string stage, string? progress, string? textRef) => Draft("task.started", new()
    {
        ["taskId"] = taskId, ["status"] = "inprocess", ["stage"] = stage, ["progressPreview"] = Preview(progress), ["textRef"] = Ref(textRef),
    });

    public static OutboxEventDraft Progressed(string taskId, string status, string stage, string? progress, string? textRef) => Draft("task.progressed", new()
    {
        ["taskId"] = taskId, ["status"] = status, ["stage"] = stage, ["progressPreview"] = Preview(progress), ["textRef"] = Ref(textRef),
    });

    public static OutboxEventDraft StageChanged(string taskId, string? fromStage, string? toStage, string? flow, string? reviewRole) => Draft("task.stage.changed", new()
    {
        ["taskId"] = taskId, ["fromStage"] = fromStage, ["toStage"] = toStage, ["flow"] = flow, ["reviewRole"] = reviewRole,
    });

    public static OutboxEventDraft Submitted(string taskId, string verdict, string? fromStage, string? toStage, string? comment, string? textRef) => Draft("task.submitted", new()
    {
        ["taskId"] = taskId, ["verdict"] = verdict, ["fromStage"] = fromStage, ["toStage"] = toStage, ["commentPreview"] = Preview(comment), ["textRef"] = Ref(textRef),
    });

    public static OutboxEventDraft Accepted(string taskId, string verdict, string? fromStage, string? toStage, string? comment, string? textRef) => Draft("task.accepted", new()
    {
        ["taskId"] = taskId, ["verdict"] = verdict, ["fromStage"] = fromStage, ["toStage"] = toStage, ["commentPreview"] = Preview(comment), ["textRef"] = Ref(textRef),
    });

    public static OutboxEventDraft Reviewed(string taskId, string verdict, string? fromStage, string? toStage, string? comment, string? textRef) => Draft("task.reviewed", new()
    {
        ["taskId"] = taskId, ["verdict"] = verdict, ["fromStage"] = fromStage, ["toStage"] = toStage, ["commentPreview"] = Preview(comment), ["textRef"] = Ref(textRef),
    });

    public static OutboxEventDraft Reopened(string taskId, string reason, string? fromStage, string? toStage) => Draft("task.reopened", new()
    {
        ["taskId"] = taskId, ["reason"] = reason, ["fromStage"] = fromStage, ["toStage"] = toStage,
    });

    public static OutboxEventDraft DelaySet(string taskId, long delayedUntilMs, long? previousMs) => Draft("task.delay.set", new()
    {
        ["taskId"] = taskId, ["delayedUntil"] = Iso(delayedUntilMs), ["previous"] = previousMs.HasValue ? Iso(previousMs.Value) : null,
    });

    public static OutboxEventDraft DelayCleared(string taskId, long? previousMs, string? reason) => Draft("task.delay.cleared", new()
    {
        ["taskId"] = taskId, ["previous"] = previousMs.HasValue ? Iso(previousMs.Value) : null, ["reasonPreview"] = Preview(reason),
    });

    public static OutboxEventDraft Blocked(string taskId, List<string> waitFor, string? reason, string? reference) => Draft("task.blocked", new()
    {
        ["taskId"] = taskId, ["waitFor"] = waitFor.ToArray(), ["reasonPreview"] = Preview(reason), ["ref"] = Ref(reference),
    });

    public static OutboxEventDraft Unblocked(string taskId, string status, string? reason, string? reference) => Draft("task.unblocked", new()
    {
        ["taskId"] = taskId, ["status"] = status, ["reasonPreview"] = Preview(reason), ["ref"] = Ref(reference),
    });

    public static OutboxEventDraft AgentAssigned(string taskId, string owner, string? previous) => Draft("task.agent.assigned", new()
    {
        ["taskId"] = taskId, ["owner"] = owner, ["previous"] = previous,
    });

    public static OutboxEventDraft AgentUnassigned(string taskId, string previous) => Draft("task.agent.unassigned", new()
    {
        ["taskId"] = taskId, ["owner"] = null, ["previous"] = previous,
    });

    public static OutboxEventDraft Archived(string taskId, string trigger, string? reason, long atMs) => Draft("task.archived", new()
    {
        ["taskId"] = taskId, ["trigger"] = trigger, ["reasonPreview"] = Preview(reason), ["archivedAt"] = Iso(atMs),
    });

    public static OutboxEventDraft Unarchived(string taskId, string? reason, long atMs) => Draft("task.unarchived", new()
    {
        ["taskId"] = taskId, ["unarchivedAt"] = Iso(atMs), ["reasonPreview"] = Preview(reason),
    });

    public static OutboxEventDraft Removed(string taskId, string? reason, long atMs) => Draft("task.removed", new()
    {
        ["taskId"] = taskId, ["removed"] = true, ["reasonPreview"] = Preview(reason), ["removedAt"] = Iso(atMs),
    });

    public static OutboxEventDraft Restored(string taskId, string? reason, long atMs) => Draft("task.restored", new()
    {
        ["taskId"] = taskId, ["reasonPreview"] = Preview(reason), ["restoredAt"] = Iso(atMs),
    });

    public static List<OutboxEventDraft> ChangeDrafts(TaskState before, TaskState after, TaskFieldPatchRequest request)
    {
        var drafts = new List<OutboxEventDraft>();
        var taskId = after.TaskId;
        if (!string.Equals(before.Title, after.Title, StringComparison.Ordinal)) drafts.Add(Draft("task.field.changed", Changed(taskId, "title", Preview(after.Title), Preview(before.Title))));
        if (!string.Equals(before.Brief, after.Brief, StringComparison.Ordinal)) drafts.Add(Draft("task.field.changed", Changed(taskId, "brief", Preview(after.Brief), Preview(before.Brief))));
        if (!string.Equals(before.Detail, after.Detail, StringComparison.Ordinal) || !string.Equals(before.DetailRef, after.DetailRef, StringComparison.Ordinal))
            drafts.Add(Draft("task.field.changed", Changed(taskId, "detail", Preview(string.IsNullOrEmpty(after.Detail) ? after.DetailRef : after.Detail), Preview(string.IsNullOrEmpty(before.Detail) ? before.DetailRef : before.Detail))));
        if (!string.Equals(before.Outcome ?? "", after.Outcome ?? "", StringComparison.Ordinal)) drafts.Add(Draft("task.field.changed", Changed(taskId, "outcome", Preview(after.Outcome), Preview(before.Outcome))));
        if (before.Weight != after.Weight) drafts.Add(Draft("task.field.changed", Changed(taskId, "weight", after.Weight, before.Weight)));
        if (before.Refs.SequenceEqual(after.Refs, StringComparer.Ordinal) == false) drafts.Add(Draft("task.field.changed", Changed(taskId, "refs", $"count:{after.Refs.Count}", $"count:{before.Refs.Count}")));
        if (before.Mailbox != after.Mailbox) drafts.Add(Draft("task.field.changed", Changed(taskId, "mailbox", after.Mailbox, before.Mailbox)));
        var oldAgent = before.Agent;
        var newAgent = after.Agent;
        if (!string.Equals(oldAgent, newAgent, StringComparison.Ordinal))
        {
            if (!string.IsNullOrWhiteSpace(newAgent)) drafts.Add(AgentAssigned(taskId, newAgent!, oldAgent));
            else if (!string.IsNullOrWhiteSpace(oldAgent)) drafts.Add(AgentUnassigned(taskId, oldAgent!));
        }
        if (before.DelayedUntilMs != after.DelayedUntilMs)
        {
            if (after.DelayedUntilMs.HasValue) drafts.Add(DelaySet(taskId, after.DelayedUntilMs.Value, before.DelayedUntilMs));
            else drafts.Add(DelayCleared(taskId, before.DelayedUntilMs, request.BlockReason));
        }
        if (!before.Blocked && after.Blocked) drafts.Add(Blocked(taskId, after.WaitFor, after.BlockReason, after.Refs.Count > 0 ? after.Refs[0] : null));
        else if (before.Blocked && !after.Blocked) drafts.Add(Unblocked(taskId, after.Status, null, after.Refs.Count > 0 ? after.Refs[0] : null));
        else if (before.Blocked && after.Blocked && (!before.WaitFor.SequenceEqual(after.WaitFor, StringComparer.Ordinal) || !string.Equals(before.BlockReason, after.BlockReason, StringComparison.Ordinal) || !string.Equals(before.BlockedBy, after.BlockedBy, StringComparison.Ordinal) || !before.PreTask.SequenceEqual(after.PreTask, StringComparer.Ordinal)))
            drafts.Add(Blocked(taskId, after.WaitFor, after.BlockReason, after.Refs.Count > 0 ? after.Refs[0] : null));
        return drafts;
    }
}

public sealed class TaskLifecyclePlan
{
    public TaskState Draft { get; set; } = new();
    public List<OutboxEventDraft> Events { get; set; } = new();
    public bool Changed { get; set; }
    public bool Signed { get; set; }
    public bool AliasedToSubmit { get; set; }
    public string Operation { get; set; } = "";
    public string? WakeHint { get; set; }
    public string? CoverageNote { get; set; }
}

public static class TaskLifecycleEngine
{
    private static string? ReviewRoleFor(string? stage, string? flow) => stage == "review" ? "reviewer" : stage == "delivery" ? (flow == TaskFlowCatalog.ScenarioFlow ? "user" : "leader") : null;

    private static void EnsureEditable(TaskState state)
    {
        if (state.Removed) throw BoardTaskErrors.Fail("task_removed", "removed task cannot change lifecycle");
    }

    public static TaskLifecyclePlan Change(TaskState baseline, TaskFieldPatchRequest request, long now)
    {
        var plan = new TaskLifecyclePlan { Draft = TaskStateOps.Clone(baseline), Operation = "change" };
        EnsureEditable(baseline);
        if (baseline.Archived) throw BoardTaskErrors.Fail("task_archived", "archived task cannot change");
        var (changed, _) = TaskStateOps.ApplyPatch(plan.Draft, request, now);
        if (!changed) return plan;
        plan.Changed = true;
        plan.Events = TaskLifecycleEvents.ChangeDrafts(baseline, plan.Draft, request);
        plan.Draft.Rev = baseline.Rev + 1;
        plan.Draft.UpdatedAtMs = now;
        plan.Draft.CardProjection = TaskCardBuilder.Build(plan.Draft, now);
        return plan;
    }

    public static TaskLifecyclePlan Start(TaskState baseline, TaskStartRequest request, long now)
    {
        EnsureEditable(baseline);
        if (baseline.Archived) throw BoardTaskErrors.Fail("task_archived", "archived task cannot start");
        var leaderActor = string.Equals(request.ActorRole, "leader", StringComparison.OrdinalIgnoreCase);
        if (baseline.Status != "todo" || (baseline.Stage is "review" or "delivery" && !leaderActor)) throw BoardTaskErrors.Fail("invalid_transition", $"cannot start task in status '{baseline.Status}' stage '{baseline.Stage}'");
        if (baseline.Blocked) throw BoardTaskErrors.Fail("task_blocked", "blocked task cannot start");
        var draft = TaskStateOps.Clone(baseline);
        draft.Status = "inprocess";
        draft.ProgressPreview = string.IsNullOrWhiteSpace(request.ProgressPreview) ? null : BoardTaskValidation.Truncate(request.ProgressPreview.Trim(), 120, 480);
        draft.ProgressRef = string.IsNullOrWhiteSpace(request.TextRef) ? null : BoardTaskValidation.Truncate(request.TextRef.Trim(), 512, 512);
        draft.Rev = baseline.Rev + 1;
        draft.UpdatedAtMs = now;
        draft.CardProjection = TaskCardBuilder.Build(draft, now);
        return new TaskLifecyclePlan
        {
            Draft = draft, Operation = "start", Changed = true,
            Events = new List<OutboxEventDraft> { TaskLifecycleEvents.Started(draft.TaskId, draft.Stage, draft.ProgressPreview, draft.ProgressRef) },
        };
    }

    public static TaskLifecyclePlan Progress(TaskState baseline, TaskProgressRequest request, long now)
    {
        EnsureEditable(baseline);
        if (baseline.Archived) throw BoardTaskErrors.Fail("task_archived", "archived task cannot progress");
        if (baseline.Blocked) throw BoardTaskErrors.Fail("task_blocked", "blocked task cannot progress");
        var status = string.IsNullOrWhiteSpace(request.Status) ? "inprocess" : request.Status.Trim();
        BoardTaskValidation.ValidateStatus(status, baseline.Status);
        if (status != "inprocess") throw BoardTaskErrors.Fail("invalid_transition", "progress may only transition to inprocess; use submit/complete for completion");
        if (baseline.Status is not ("todo" or "inprocess")) throw BoardTaskErrors.Fail("invalid_transition", $"cannot progress task in status '{baseline.Status}'");
        var draft = TaskStateOps.Clone(baseline);
        draft.Status = status;
        draft.ProgressPreview = string.IsNullOrWhiteSpace(request.ProgressPreview) ? baseline.ProgressPreview : BoardTaskValidation.Truncate(request.ProgressPreview.Trim(), 120, 480);
        draft.ProgressRef = string.IsNullOrWhiteSpace(request.TextRef) ? baseline.ProgressRef : BoardTaskValidation.Truncate(request.TextRef.Trim(), 512, 512);
        draft.Rev = baseline.Rev + 1;
        draft.UpdatedAtMs = now;
        draft.CardProjection = TaskCardBuilder.Build(draft, now);
        return new TaskLifecyclePlan
        {
            Draft = draft, Operation = "progress", Changed = true,
            Events = new List<OutboxEventDraft> { TaskLifecycleEvents.Progressed(draft.TaskId, draft.Status, draft.Stage, draft.ProgressPreview, draft.ProgressRef) },
        };
    }

    public static TaskLifecyclePlan Submit(TaskState baseline, TaskSubmitRequest request, (string SessionId, string Kind, string? MemberId) actor, long now, string operation, bool aliased = false)
    {
        EnsureEditable(baseline);
        if (baseline.Archived) throw BoardTaskErrors.Fail("task_archived", "archived task cannot submit");
        if (baseline.Blocked) throw BoardTaskErrors.Fail("task_blocked", "blocked task cannot submit");
        if (baseline.Status == "completed") throw BoardTaskErrors.Fail("invalid_transition", "task is already completed");
        var isScenarioFlow = string.Equals(baseline.Flow, TaskFlowCatalog.ScenarioFlow, StringComparison.Ordinal);
        var userDeliveryStage = isScenarioFlow && baseline.Stage == "delivery";
        if (actor.Kind == "user" && !userDeliveryStage) throw BoardTaskErrors.Fail("invalid_transition", "only L1 scenario tasks in the delivery stage can be completed by the user");
        if (baseline.Status == "todo" && baseline.Stage is "development" or "container" && !(isScenarioFlow && baseline.Stage == "development"))
            throw BoardTaskErrors.Fail("invalid_transition", $"task in status '{baseline.Status}' stage '{baseline.Stage}' must start before submit");
        if (!TaskFlowCatalog.Flows.TryGetValue(baseline.Flow, out var stages)) throw BoardTaskErrors.Fail("invalid_flow", $"unknown task flow '{baseline.Flow}'");
        var index = Array.IndexOf(stages, baseline.Stage);
        if (index < 0) throw BoardTaskErrors.Fail("invalid_stage", $"stage '{baseline.Stage}' is not valid for flow '{baseline.Flow}'");
        var draft = TaskStateOps.Clone(baseline);
        var plan = new TaskLifecyclePlan { Draft = draft, Operation = operation, AliasedToSubmit = aliased, Changed = true };
        if (index < stages.Length - 1)
        {
            var next = stages[index + 1];
            draft.Stage = next;
            draft.Status = "todo";
            draft.Agent = null;
            draft.OwnerSessionId = null;
            draft.OwnerMemberId = null;
            draft.DoneAtMs = null;
            plan.Events.Add(TaskLifecycleEvents.StageChanged(draft.TaskId, baseline.Stage, next, baseline.Flow, ReviewRoleFor(next, baseline.Flow)));
        }
        else
        {
            if (userDeliveryStage && actor.Kind != "user") throw BoardTaskErrors.Fail("user_completion_required", "L1 任务交付阶段只能由用户在任务面板点完成");
            if (TaskFlowCatalog.IsContainerKind(baseline.Kind) && !isScenarioFlow)
            {
                if (!request.ConfirmCoverage) throw BoardTaskErrors.Fail("coverage_unconfirmed", "container completion requires confirmCoverage=true");
                if (string.IsNullOrWhiteSpace(request.CoverageNote)) throw BoardTaskErrors.Fail("coverage_note_required", "container completion requires non-empty coverageNote");
            }
            draft.Status = "completed";
            draft.DoneAtMs = now;
            plan.CoverageNote = string.IsNullOrWhiteSpace(request.CoverageNote) ? null : BoardTaskValidation.Truncate(request.CoverageNote.Trim(), 500, 2000);
            plan.Events.Add(TaskLifecycleEvents.Submitted(draft.TaskId, "submitted", baseline.Stage, draft.Stage, request.CommentPreview, request.TextRef));
        }
        draft.Rev = baseline.Rev + 1;
        draft.UpdatedAtMs = now;
        draft.CardProjection = TaskCardBuilder.Build(draft, now);
        return plan;
    }

    public static TaskLifecyclePlan Accept(TaskState baseline, TaskAcceptRequest request, (string SessionId, string Kind, string? MemberId) actor, long now)
    {
        EnsureEditable(baseline);
        if (baseline.Status != "completed")
        {
            var submit = new TaskSubmitRequest
            {
                CommandId = request.CommandId, TaskId = request.TaskId, ExpectedRev = request.ExpectedRev, CommentPreview = request.CommentPreview, TextRef = request.TextRef,
                ActorSessionId = request.ActorSessionId, ActorKind = request.ActorKind, ActorMemberId = request.ActorMemberId, ConfirmCoverage = request.ConfirmCoverage, CoverageNote = request.CoverageNote,
            };
            return Submit(baseline, submit, actor, now, "accept", aliased: true);
        }
        if (baseline.Archived) throw BoardTaskErrors.Fail("task_archived", "archived task cannot be accepted");
        var actorMatchesAgent = !string.IsNullOrWhiteSpace(baseline.Agent) && ((actor.MemberId is not null && string.Equals(actor.MemberId, baseline.Agent, StringComparison.Ordinal)) || (baseline.Agent!.StartsWith("session:", StringComparison.Ordinal) && string.Equals(actor.SessionId, baseline.Agent.Substring(8), StringComparison.Ordinal)));
        var actorMatchesOwner = (actor.MemberId is not null && string.Equals(actor.MemberId, baseline.OwnerMemberId, StringComparison.Ordinal)) || (baseline.OwnerSessionId is not null && string.Equals(actor.SessionId, baseline.OwnerSessionId, StringComparison.Ordinal));
        if (actor.Kind != "system" && (actorMatchesAgent || actorMatchesOwner)) throw BoardTaskErrors.Fail("self-accept", "task owner/agent cannot sign their own completed task");
        var verdict = string.IsNullOrWhiteSpace(request.Verdict) ? "approved" : request.Verdict.Trim();
        if (verdict is not ("reviewed" or "approved" or "rejected")) throw BoardTaskErrors.Fail("invalid_verdict", "accept verdict must be reviewed|approved|rejected");
        var draft = TaskStateOps.Clone(baseline);
        var plan = new TaskLifecyclePlan { Draft = draft, Operation = "accept", Changed = false, Signed = true, AliasedToSubmit = false };
        plan.Events.Add(TaskLifecycleEvents.Reviewed(draft.TaskId, verdict, baseline.Stage, baseline.Stage, request.CommentPreview, request.TextRef));
        return plan;
    }

    public static TaskLifecyclePlan Reopen(TaskState baseline, TaskReopenRequest request, long now)
    {
        EnsureEditable(baseline);
        if (baseline.Archived) throw BoardTaskErrors.Fail("task_archived", "reopen is not available for archived tasks");
        if (string.IsNullOrWhiteSpace(request.Reason) || BoardTaskValidation.CountRunes(request.Reason.Trim()) > 500) throw BoardTaskErrors.Fail("reason_required", "reopen requires a non-empty reason up to 500 characters");
        if (!TaskFlowCatalog.Flows.TryGetValue(baseline.Flow, out var stages)) throw BoardTaskErrors.Fail("invalid_flow", $"unknown task flow '{baseline.Flow}'");
        var reason = request.Reason.Trim();
        var draft = TaskStateOps.Clone(baseline);
        var fromStage = baseline.Stage;
        draft.Stage = stages[0];
        draft.Status = "todo";
        draft.Agent = null;
        draft.OwnerMemberId = null;
        draft.OwnerSessionId = null;
        draft.Blocked = false;
        draft.BlockReason = null;
        draft.BlockedBy = null;
        draft.WaitFor = new List<string>();
        draft.PreTask = new List<string>();
        draft.DelayedUntilMs = null;
        draft.DoneAtMs = null;
        draft.ProgressPreview = null;
        draft.ProgressRef = null;
        draft.ReviewNote = null;
        draft.ReopenReason = reason;
        draft.ReopenedAtMs = now;
        draft.Rev = baseline.Rev + 1;
        draft.UpdatedAtMs = now;
        draft.CardProjection = TaskCardBuilder.Build(draft, now);
        return new TaskLifecyclePlan
        {
            Draft = draft, Operation = "reopen", Changed = true,
            Events = new List<OutboxEventDraft> { TaskLifecycleEvents.Reopened(draft.TaskId, reason, fromStage, draft.Stage) },
        };
    }

    public static TaskLifecyclePlan StageTo(TaskState baseline, TaskStageToRequest request, long now)
    {
        EnsureEditable(baseline);
        if (baseline.Archived) throw BoardTaskErrors.Fail("task_archived", "archived task cannot be repositioned");
        if (string.IsNullOrWhiteSpace(request.Reason) || request.Reason.Trim().Length > 500) throw BoardTaskErrors.Fail("reason_required", "stage_to requires a non-empty reason");
        var flow = string.IsNullOrWhiteSpace(request.Flow) ? baseline.Flow : request.Flow.Trim();
        if (!TaskFlowCatalog.Flows.TryGetValue(flow, out var stages)) throw BoardTaskErrors.Fail("invalid_flow", $"unknown task flow '{flow}'");
        var stage = request.Stage?.Trim() ?? "";
        if (!stages.Contains(stage, StringComparer.Ordinal)) throw BoardTaskErrors.Fail("invalid_stage", $"stage '{stage}' is not valid for flow '{flow}'");
        var draft = TaskStateOps.Clone(baseline);
        draft.Flow = flow;
        draft.FlowSource = string.Equals(flow, baseline.Flow, StringComparison.Ordinal) ? baseline.FlowSource : "explicit";
        draft.Stage = stage;
        draft.Status = "todo";
        draft.Agent = null;
        draft.OwnerMemberId = null;
        draft.OwnerSessionId = null;
        draft.DoneAtMs = null;
        draft.Rev = baseline.Rev + 1;
        draft.UpdatedAtMs = now;
        draft.CardProjection = TaskCardBuilder.Build(draft, now);
        return new TaskLifecyclePlan
        {
            Draft = draft, Operation = "stage_to", Changed = true,
            Events = new List<OutboxEventDraft> { TaskLifecycleEvents.StageChanged(draft.TaskId, baseline.Stage, stage, flow, ReviewRoleFor(stage, flow)) },
        };
    }

    public static TaskLifecyclePlan Arrange(TaskState baseline, TaskArrangeRequest request, long now)
    {
        EnsureEditable(baseline);
        if (baseline.Archived) throw BoardTaskErrors.Fail("task_archived", "archived task cannot be arranged");
        if (baseline.Status == "completed") throw BoardTaskErrors.Fail("invalid_transition", "completed task cannot be arranged");
        var oldAgent = baseline.Agent;
        var newAgent = string.IsNullOrWhiteSpace(request.Agent) ? null : BoardTaskValidation.ValidateOptionalLine(request.Agent, 64, "invalid_agent", "agent");
        if (string.IsNullOrWhiteSpace(oldAgent) && string.IsNullOrWhiteSpace(newAgent)) throw BoardTaskErrors.Fail("invalid_agent", "arrange requires a non-empty agent");
        var draft = TaskStateOps.Clone(baseline);
        draft.Agent = newAgent;
        draft.Status = "inprocess";
        draft.Rev = baseline.Rev + 1;
        draft.UpdatedAtMs = now;
        draft.CardProjection = TaskCardBuilder.Build(draft, now);
        var ev = string.IsNullOrWhiteSpace(newAgent) ? TaskLifecycleEvents.AgentUnassigned(draft.TaskId, oldAgent!) : TaskLifecycleEvents.AgentAssigned(draft.TaskId, newAgent!, oldAgent);
        return new TaskLifecyclePlan
        {
            Draft = draft, Operation = "arrange", Changed = true, WakeHint = string.IsNullOrWhiteSpace(newAgent) ? null : $"agent:{newAgent}",
            Events = new List<OutboxEventDraft> { ev },
        };
    }
}

public static class TaskLifecycleValidation
{
    private static readonly Dictionary<string, string[]> Fields = new(StringComparer.Ordinal)
    {
        ["task.started"] = new[] { "taskId:req:str:128", "status:req:str:32", "stage:req:str?:64", "progressPreview:req:str?:120", "textRef:req:str?:512" },
        ["task.progressed"] = new[] { "taskId:req:str:128", "status:req:str:32", "stage:req:str?:64", "progressPreview:req:str?:120", "textRef:req:str?:512" },
        ["task.blocked"] = new[] { "taskId:req:str:128", "waitFor:req:array", "reasonPreview:req:str?:120", "ref:req:str?:512" },
        ["task.unblocked"] = new[] { "taskId:req:str:128", "status:req:str:32", "reasonPreview:req:str?:120", "ref:req:str?:512" },
        ["task.stage.changed"] = new[] { "taskId:req:str:128", "fromStage:req:str?:64", "toStage:req:str?:64", "flow:req:str?:64", "reviewRole:req:str?:16" },
        ["task.submitted"] = new[] { "taskId:req:str:128", "verdict:req:str:32", "fromStage:req:str?:64", "toStage:req:str?:64", "commentPreview:req:str?:120", "textRef:req:str?:512" },
        ["task.accepted"] = new[] { "taskId:req:str:128", "verdict:req:str:32", "fromStage:req:str?:64", "toStage:req:str?:64", "commentPreview:req:str?:120", "textRef:req:str?:512" },
        ["task.reviewed"] = new[] { "taskId:req:str:128", "verdict:req:str:32", "fromStage:req:str?:64", "toStage:req:str?:64", "commentPreview:req:str?:120", "textRef:req:str?:512" },
        ["task.reopened"] = new[] { "taskId:req:str:128", "reason:req:str:500", "fromStage:req:str?:64", "toStage:req:str?:64" },
        ["task.delay.set"] = new[] { "taskId:req:str:128", "delayedUntil:req:str:64", "previous:req:str?:64" },
        ["task.delay.cleared"] = new[] { "taskId:req:str:128", "previous:req:str?:64", "reasonPreview:req:str?:120" },
        ["task.agent.assigned"] = new[] { "taskId:req:str:128", "owner:req:str:128", "previous:req:str?:128" },
        ["task.agent.unassigned"] = new[] { "taskId:req:str:128", "owner:req:null", "previous:req:str:128" },
        ["task.archived"] = new[] { "taskId:req:str:128", "trigger:req:str:16", "reasonPreview:req:str?:120", "archivedAt:req:str:64" },
        ["task.unarchived"] = new[] { "taskId:req:str:128", "unarchivedAt:req:str:64", "reasonPreview:req:str?:120" },
        ["task.removed"] = new[] { "taskId:req:str:128", "removed:req:bool", "reasonPreview:req:str?:120", "removedAt:req:str:64" },
        ["task.restored"] = new[] { "taskId:req:str:128", "reasonPreview:req:str?:120", "restoredAt:req:str:64" },
    };

    public static bool Supports(string eventType) => Fields.ContainsKey(eventType);

    public static void Validate(string eventType, JsonElement root)
    {
        if (!Fields.TryGetValue(eventType, out var specs)) throw new OutboxContractException(OutboxErrorCodes.EventTypeUnregistered, $"event type '{eventType}' is not registered for A3");
        var allowed = new HashSet<string>(specs.Select(s => s.Split(':')[0]), StringComparer.Ordinal);
        foreach (var property in root.EnumerateObject()) if (!allowed.Contains(property.Name)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"unexpected property '{property.Name}'");
        foreach (var spec in specs)
        {
            var parts = spec.Split(':');
            var name = parts[0];
            var required = parts[1] == "req";
            if (!root.TryGetProperty(name, out var value)) { if (required) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"missing required property '{name}'"); continue; }
            var kind = parts[2];
            if (kind == "null") { if (value.ValueKind != JsonValueKind.Null) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' must be null"); continue; }
            if (value.ValueKind == JsonValueKind.Null) { if (!kind.EndsWith('?')) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' cannot be null"); continue; }
            if (kind.StartsWith("str", StringComparison.Ordinal))
            {
                if (value.ValueKind != JsonValueKind.String) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' must be string");
                var limit = int.Parse(parts[3], CultureInfo.InvariantCulture);
                var len = BoardTaskValidation.CountRunes(value.GetString() ?? "");
                if (len < 1 || len > limit) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' length out of range");
            }
            else if (kind == "bool") { if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' must be boolean"); }
            else if (kind == "array")
            {
                if (value.ValueKind != JsonValueKind.Array || value.GetArrayLength() < 1 || value.GetArrayLength() > 3) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, $"property '{name}' must be waitFor array");
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var item in value.EnumerateArray())
                {
                    var text = item.ValueKind == JsonValueKind.String ? item.GetString() ?? "" : "";
                    if (text is not ("user" or "leader" or "member") || !seen.Add(text)) throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "invalid waitFor item");
                }
            }
        }
    }
}

[GenerateSerializer]
public sealed class LegacyWriteReceipt
{
    [Id(0)] public bool Ok { get; set; }
    [Id(1)] public string CommandId { get; set; } = "";
    [Id(2)] public List<string>? ChangedIds { get; set; }
    [Id(3)] public string? Status { get; set; }
    [Id(4)] public long? Rev { get; set; }
    [Id(5)] public bool? Idempotent { get; set; }
}

public static class LegacyWriteReceiptCore
{
    public static readonly string[] Tools =
    {
        "dmt_create", "dmt_change", "dmt_comment", "dmt_block", "dmt_unblock", "dmt_start", "dmt_progress", "dmt_submit", "dmt_complete",
        "dmt_accept", "dmt_reopen", "dmt_stage_to", "dmt_arrange", "dmt_move", "dmt_remove", "dmt_archive", "dmt_purge", "dmt_board_init", "dmt_discussion_write",
    };

    public static LegacyWriteReceipt FromTaskLifecycle(string commandId, TaskLifecycleResult result) => new()
    {
        Ok = true, CommandId = commandId, ChangedIds = new List<string> { result.TaskId }, Status = result.Status, Rev = result.Rev, Idempotent = result.Replayed,
    };

    public static LegacyWriteReceipt FromTaskUpdate(string commandId, TaskUpdateResult result) => new()
    {
        Ok = true, CommandId = commandId, ChangedIds = new List<string> { result.TaskId }, Status = null, Rev = result.Rev, Idempotent = result.Replayed,
    };

    public static LegacyWriteReceipt FromBoardLifecycle(string commandId, BoardLifecycleResult result) => new()
    {
        Ok = true, CommandId = commandId, ChangedIds = result.AffectedTaskIds.Count > 0 ? new List<string>(result.AffectedTaskIds) : (string.IsNullOrEmpty(result.TaskId) ? null : new List<string> { result.TaskId }),
        Status = result.Operation, Rev = result.TreeRev, Idempotent = result.Replayed,
    };

    public static LegacyWriteReceipt FromTaskState(string commandId, TaskState task, bool replayed) => new()
    {
        Ok = true, CommandId = commandId, ChangedIds = new List<string> { task.TaskId }, Status = task.Status, Rev = task.Rev, Idempotent = replayed,
    };
}
