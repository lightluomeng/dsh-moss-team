using DshMossTeam.Platform;
using Orleans;

namespace DshMossTeam.Host;

public static class ScheduleDispatchContext
{
    public static readonly AsyncLocal<string?> TeamId = new();
}

public sealed class DelayedTaskScheduleHandler : IScheduleJobHandler
{
    private readonly IGrainFactory _grains;

    public DelayedTaskScheduleHandler(IGrainFactory grains)
    {
        _grains = grains;
    }

    public bool CanHandle(string kind) => string.Equals(kind, ScheduleJobKinds.DelayedTask, StringComparison.Ordinal);

    public async Task HandleAsync(ScheduleDueJob job, CancellationToken ct)
    {
        var teamId = ScheduleDispatchContext.TeamId.Value;
        if (job is null || string.IsNullOrWhiteSpace(teamId) || string.IsNullOrWhiteSpace(job.PayloadRef)
            || !job.PayloadRef.StartsWith("task:", StringComparison.Ordinal))
            throw new ScheduleDispatchException("invalid_delayed_job");
        var taskId = job.PayloadRef.Substring("task:".Length);
        if (!string.Equals(job.JobId, ScheduleKeys.DelayedJobId(taskId), StringComparison.Ordinal))
            throw new ScheduleDispatchException("invalid_delayed_job");
        var grain = _grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(teamId, taskId));
        var task = await grain.GetAsync().ConfigureAwait(false);
        if (string.IsNullOrEmpty(task.TaskId)) return;
        if (task.Archived || task.Removed || string.Equals(task.Status, "completed", StringComparison.Ordinal)) return;
        if (!task.DelayedUntilMs.HasValue || task.DelayedUntilMs.Value != job.DueAtMs) return;
        ct.ThrowIfCancellationRequested();
        var commandId = "delay-reminder-" + OutboxCanonicalizer.Sha256Hex($"{teamId}|{taskId}|{job.JobId}|{job.DueAtMs}");
        try
        {
            await grain.ChangeTaskAsync(new TaskFieldPatchRequest
            {
                CommandId = commandId, TaskId = taskId, ExpectedRev = task.Rev, ClearDelayedUntil = true, ActorKind = "system",
            }).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            var code = BoardTaskErrors.CodeOf(ex);
            if (code is "task_removed" or "task_archived" or "task_not_found") return;
            if (code == "rev_conflict") throw new ScheduleDispatchException("task_rev_conflict");
            if (code is "outbox_backpressure" or "directory_unavailable") throw new ScheduleDispatchException("task_outbox_backpressure");
            throw;
        }
    }
}

public static class ScheduleKindAvailability
{
    public static readonly IReadOnlyDictionary<string, string> Kinds = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        [ScheduleJobKinds.DelayedTask] = "enabled: A3 TaskStateGrain producer/cancel + DelayedTaskScheduleHandler; reminder delivered as registered schedule.job.fired/task.field.changed feed events",
        [ScheduleJobKinds.Patrol] = "disabled: no real H09 patrol driver/state/reminder service in S2",
        [ScheduleJobKinds.ArchiveSweep] = "disabled: no safe candidate sweeper; A3 batch commands remain command-only",
        [ScheduleJobKinds.Purge] = "disabled: A10 cleanup is ops artifact cleanup, not task purge",
        [ScheduleJobKinds.TtlGC] = "disabled: no full attachment/tag enumeration GC service; single-attachment GC is not a sweep",
        [ScheduleJobKinds.Export] = "disabled: no Schedule export producer; A10 ops export and B3 host-retained export are separate authorities",
    };
}
