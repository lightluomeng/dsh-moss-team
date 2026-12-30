using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class ScheduleTests
{
    private static readonly ScheduleActor SystemActor = ScheduleActor.System();

    private sealed class FakeClock : IScheduleClock
    {
        private long _now;
        public FakeClock(long start) { _now = start; }
        public long NowMs() => Interlocked.Read(ref _now);
        public void Advance(long ms) => Interlocked.Add(ref _now, ms);
        public void Set(long ms) => Interlocked.Exchange(ref _now, ms);
    }

    private sealed class RecordingHandler : IScheduleJobHandler
    {
        private int _delayedAttempts;
        public ConcurrentQueue<ScheduleDueJob> Calls { get; } = new();
        public bool CanHandle(string kind) => kind is ScheduleJobKinds.DelayedTask or ScheduleJobKinds.Patrol;
        public Task HandleAsync(ScheduleDueJob job, CancellationToken ct)
        {
            Calls.Enqueue(job);
            if (job.Kind == ScheduleJobKinds.DelayedTask && Interlocked.Increment(ref _delayedAttempts) == 1) throw new ScheduleDispatchException("transient");
            return Task.CompletedTask;
        }
    }

    private sealed class TestOutboxReader : IOutboxCommittedReader
    {
        private readonly Dictionary<string, OutboxSourceCommittedSnapshot> _snapshots = new(StringComparer.Ordinal);
        public void Set(OutboxSourceCommittedSnapshot snapshot) => _snapshots[snapshot.SourceGrainKey] = snapshot;
        public Task<OutboxSourceCommittedSnapshot?> ReadAsync(string sourceGrainKey) => Task.FromResult(_snapshots.TryGetValue(sourceGrainKey, out var snapshot) ? snapshot : null);
    }

    private static async Task SyncReaderAsync(IScheduleGrain grain, TestOutboxReader reader) => reader.Set(await grain.ReadCommittedOutboxSnapshotAsync());

    private static async Task<HostHandle> StartTeamAsync(TestWorkspace ws, IScheduleClock clock, Action<IServiceCollection>? configure = null, string teamId = "team1")
    {
        ScheduleOutboxTestHooks.Reset();
        ScheduleLimitTestHooks.Reset();
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = teamId, WorkspaceRoot = root } }, configureServices: services =>
        {
            services.AddSingleton(clock);
            configure?.Invoke(services);
        });
        await host.WaitReadyAsync();
        return host;
    }

    private static IScheduleGrain Schedule(HostHandle host, string teamId = "team1") => host.Grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey(teamId));

    private static async Task<List<OutboxEnvelope>> EventsAsync(IScheduleGrain grain)
    {
        var snapshot = await grain.ReadCommittedOutboxSnapshotAsync();
        return snapshot.Entries;
    }

    private static async Task<string> ExpectScheduleErrorAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action(); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected schedule error '{code}' but call succeeded");
        Assert.Equal(code, ScheduleErrors.CodeOf(caught));
        return caught!.Message;
    }

    private static async Task<OutboxContractException> ExpectOutboxErrorAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action(); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected outbox error '{code}' but call succeeded");
        OutboxContractException? found = null;
        for (var current = caught; current is not null; current = current.InnerException)
            if (current is OutboxContractException contract) { found = contract; break; }
        Assert.True(found is not null, $"expected outbox error '{code}', got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, found!.Code);
        return found;
    }

    private static string Iso(long ms) => DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    private static JsonElement Payload(OutboxEnvelope envelope) => JsonDocument.Parse(envelope.PayloadJson).RootElement.Clone();

    [Fact]
    public async Task Delayed_reminder_fires_once_when_due_and_repeated_ticks_are_idempotent()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(1_800_000_000_000);
        await using var host = await StartTeamAsync(ws, clock);
        var grain = Schedule(host);
        var dueAt = clock.NowMs() + 5_000;
        var registered = await grain.ScheduleDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskRequest { CommandId = "delayed-register-1", TaskId = "m1", DelayedUntilMs = dueAt, MaxAttempts = 3 });
        Assert.Equal("created", registered.Status);
        Assert.False(registered.Replayed);
        Assert.Equal("delayedTask:m1", registered.JobId);
        Assert.NotNull(registered.Job);
        Assert.Equal(ScheduleJobKinds.DelayedTask, registered.Job!.Kind);
        Assert.Equal(ScheduleJobStates.Pending, registered.Job.State);
        Assert.Equal("task:m1", registered.Job.PayloadRef);
        Assert.Equal(dueAt, registered.Job.DueAtMs);

        var replay = await grain.ScheduleDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskRequest { CommandId = "delayed-register-1", TaskId = "m1", DelayedUntilMs = dueAt, MaxAttempts = 3 });
        Assert.True(replay.Replayed);
        Assert.Equal("created", replay.Status);
        await ExpectScheduleErrorAsync(() => grain.ScheduleDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskRequest { CommandId = "delayed-register-1", TaskId = "m1", DelayedUntilMs = dueAt + 1, MaxAttempts = 3 }), "idempotency_conflict");

        var events = await EventsAsync(grain);
        Assert.Single(events);
        Assert.Equal("schedule.job.created", events[0].EventType);
        Assert.Equal(events[0].PayloadJson, ScheduleEventCatalog.ValidatePayload(events[0].EventType, events[0].PayloadJson));
        var createdPayload = Payload(events[0]);
        Assert.Equal("delayedTask:m1", createdPayload.GetProperty("jobId").GetString());
        Assert.Equal("delayedTask", createdPayload.GetProperty("kind").GetString());
        Assert.Equal(Iso(dueAt), createdPayload.GetProperty("dueAt").GetString());
        Assert.Equal(JsonValueKind.Null, createdPayload.GetProperty("firedAt").ValueKind);
        Assert.Equal(JsonValueKind.Null, createdPayload.GetProperty("result").ValueKind);

        var early = await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 2_000 });
        Assert.Empty(early.Claimed);
        Assert.Single(await EventsAsync(grain));

        clock.Advance(5_000);
        var tick = await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 2_000 });
        var due = Assert.Single(tick.Claimed);
        Assert.Equal("delayedTask:m1", due.JobId);
        Assert.Equal(1, due.Attempt);
        Assert.Equal(dueAt, due.DueAtMs);
        Assert.Equal("schedule:delayedTask:m1:" + dueAt.ToString(CultureInfo.InvariantCulture), due.DispatchKey);
        Assert.Equal(clock.NowMs() + 2_000, due.LeaseUntilMs);
        events = await EventsAsync(grain);
        Assert.Equal(2, events.Count);
        Assert.Equal("schedule.job.fired", events[1].EventType);
        var firedPayload = Payload(events[1]);
        Assert.Equal("task_delayed_due", firedPayload.GetProperty("result").GetString());
        Assert.Equal(Iso(clock.NowMs()), firedPayload.GetProperty("firedAt").GetString());
        Assert.Equal(Iso(dueAt), firedPayload.GetProperty("dueAt").GetString());
        Assert.Equal(events[1].PayloadJson, ScheduleEventCatalog.ValidatePayload(events[1].EventType, events[1].PayloadJson));

        var repeated = await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w2", MaxJobs = 4, LeaseMs = 2_000 });
        Assert.Empty(repeated.Claimed);
        Assert.Equal(2, (await EventsAsync(grain)).Count);

        await ExpectScheduleErrorAsync(() => grain.CompleteJobAsync(SystemActor, new ScheduleCompleteRequest { JobId = due.JobId, LeaseId = "wrong-lease" }), "schedule_lease_mismatch");
        var completed = await grain.CompleteJobAsync(SystemActor, new ScheduleCompleteRequest { JobId = due.JobId, LeaseId = due.LeaseId, ResultCode = "delivered" });
        Assert.Equal("completed", completed.Status);
        Assert.NotNull(completed.Job);
        Assert.Equal(ScheduleJobStates.Fired, completed.Job!.State);
        Assert.Equal("delivered", completed.Job.LastResultCode);
        Assert.Equal(clock.NowMs(), completed.Job.CompletedAtMs!.Value);
        var completedReplay = await grain.CompleteJobAsync(SystemActor, new ScheduleCompleteRequest { JobId = due.JobId, LeaseId = due.LeaseId, ResultCode = "delivered" });
        Assert.Equal("replayed", completedReplay.Status);
        var afterComplete = await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 2_000 });
        Assert.Empty(afterComplete.Claimed);
        Assert.Equal(2, (await EventsAsync(grain)).Count);
        var status = await grain.GetStatusAsync(SystemActor);
        Assert.Equal(1, status.Fired);
        Assert.Equal(0, status.Active);
        Assert.Equal(1, status.JobsTotal);
    }

    [Fact]
    public async Task Completed_or_deleted_tasks_cancel_pending_reminders_and_ignore_late_settlements()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(1_810_000_000_000);
        await using var host = await StartTeamAsync(ws, clock);
        var grain = Schedule(host);
        var dueAt = clock.NowMs() + 2_000;
        await grain.ScheduleDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskRequest { CommandId = "cancel-register-1", TaskId = "m1", DelayedUntilMs = dueAt });
        var cancelled = await grain.CancelDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskCancelRequest { CommandId = "cancel-complete-1", TaskId = "m1", Reason = "task_completed" });
        Assert.Equal("cancelled", cancelled.Status);
        Assert.Equal(ScheduleJobStates.Cancelled, cancelled.Job!.State);
        Assert.Equal("task_completed", cancelled.Job.CancelReason);
        var cancelReplay = await grain.CancelDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskCancelRequest { CommandId = "cancel-complete-1", TaskId = "m1", Reason = "task_completed" });
        Assert.True(cancelReplay.Replayed);
        Assert.Equal("cancelled", cancelReplay.Status);
        var cancelAgain = await grain.CancelDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskCancelRequest { TaskId = "m1", Reason = "task_removed" });
        Assert.Equal("already_cancelled", cancelAgain.Status);
        var events = await EventsAsync(grain);
        Assert.Equal(2, events.Count);
        Assert.Equal("schedule.job.cancelled", events[1].EventType);
        var cancelPayload = Payload(events[1]);
        Assert.Equal("cancelled", cancelPayload.GetProperty("result").GetString());
        Assert.Equal(JsonValueKind.Null, cancelPayload.GetProperty("firedAt").ValueKind);
        clock.Advance(2_000);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 2_000 })).Claimed);
        Assert.Equal(2, (await EventsAsync(grain)).Count);

        var due2 = clock.NowMs();
        await grain.ScheduleDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskRequest { CommandId = "cancel-register-2", TaskId = "m2", DelayedUntilMs = due2, MaxAttempts = 3 });
        var claimed = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 2_000 })).Claimed);
        var cancelledLeased = await grain.CancelDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskCancelRequest { CommandId = "cancel-delete-2", TaskId = "m2", Reason = "task_removed" });
        Assert.Equal("cancelled", cancelledLeased.Status);
        var late = await grain.CompleteJobAsync(SystemActor, new ScheduleCompleteRequest { JobId = claimed.JobId, LeaseId = claimed.LeaseId });
        Assert.Equal("ignored", late.Status);
        Assert.Equal(ScheduleJobStates.Cancelled, late.Job!.State);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w2", MaxJobs = 4, LeaseMs = 2_000 })).Claimed);

        var due3 = clock.NowMs() + 100;
        await grain.ScheduleDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskRequest { CommandId = "cancel-register-3", TaskId = "m3", DelayedUntilMs = due3, MaxAttempts = 1 });
        clock.Advance(100);
        var fired = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 2_000 })).Claimed);
        Assert.Equal("completed", (await grain.CompleteJobAsync(SystemActor, new ScheduleCompleteRequest { JobId = fired.JobId, LeaseId = fired.LeaseId })).Status);
        var terminal = await grain.CancelDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskCancelRequest { CommandId = "cancel-fired-3", TaskId = "m3", Reason = "task_completed" });
        Assert.Equal("already_terminal", terminal.Status);
        var missing = await grain.CancelDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskCancelRequest { CommandId = "cancel-missing", TaskId = "missing", Reason = "task_removed" });
        Assert.Equal("not_found", missing.Status);
    }

    [Fact]
    public async Task Lease_expiry_backoff_dead_letter_and_recurring_patrol_are_bounded_and_idempotent()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(1_820_000_000_000);
        await using var host = await StartTeamAsync(ws, clock);
        var grain = Schedule(host);

        var sweepDue = clock.NowMs() + 1_000;
        var sweep = await grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "sweep-register", JobId = "sweep:archive", Kind = ScheduleJobKinds.ArchiveSweep, DueAtMs = sweepDue, PayloadRef = "scope:archive", MaxAttempts = 2 });
        Assert.Equal("created", sweep.Status);
        clock.Advance(1_000);
        var first = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        Assert.Equal(1, first.Attempt);
        clock.Advance(5_000);
        var second = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w2", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        Assert.Equal(2, second.Attempt);
        Assert.Equal(sweepDue, second.DueAtMs);
        Assert.Equal("archive_candidates_due", Payload((await EventsAsync(grain)).Last()).GetProperty("result").GetString());
        var dead = await grain.FailJobAsync(SystemActor, new ScheduleFailRequest { JobId = second.JobId, LeaseId = second.LeaseId, ErrorCode = "io_error", Retryable = true });
        Assert.Equal("dead_letter", dead.Status);
        Assert.Equal(ScheduleJobStates.DeadLetter, dead.Job!.State);
        Assert.Equal("io_error", dead.Job.LastErrorCode);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w3", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);

        var purgeDue = clock.NowMs();
        await grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "purge-register", JobId = "sweep:purge", Kind = ScheduleJobKinds.Purge, DueAtMs = purgeDue, PayloadRef = "scope:purge", MaxAttempts = 3 });
        var purge1 = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        Assert.Equal("purge_candidates_due", Payload((await EventsAsync(grain)).Last()).GetProperty("result").GetString());
        var retry1 = await grain.FailJobAsync(SystemActor, new ScheduleFailRequest { JobId = purge1.JobId, LeaseId = purge1.LeaseId, ErrorCode = "io_busy", Retryable = true });
        Assert.Equal("retrying", retry1.Status);
        Assert.Equal(ScheduleJobStates.Pending, retry1.Job!.State);
        Assert.Equal(clock.NowMs() + 1_000, retry1.Job.NextAttemptAtMs);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        clock.Advance(999);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        clock.Advance(1);
        var purge2 = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        Assert.Equal(2, purge2.Attempt);
        Assert.Equal(purgeDue, purge2.DueAtMs);
        var retry2 = await grain.FailJobAsync(SystemActor, new ScheduleFailRequest { JobId = purge2.JobId, LeaseId = purge2.LeaseId, ErrorCode = "io_busy", Retryable = true });
        Assert.Equal("retrying", retry2.Status);
        Assert.Equal(clock.NowMs() + 2_000, retry2.Job!.NextAttemptAtMs);
        clock.Advance(1_999);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        clock.Advance(1);
        var purge3 = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        Assert.Equal(3, purge3.Attempt);
        var deadPurge = await grain.FailJobAsync(SystemActor, new ScheduleFailRequest { JobId = purge3.JobId, LeaseId = purge3.LeaseId, ErrorCode = "io_busy", Retryable = true });
        Assert.Equal("dead_letter", deadPurge.Status);
        Assert.Equal(3, deadPurge.Job!.Attempts);
        var failReplay = await grain.FailJobAsync(SystemActor, new ScheduleFailRequest { JobId = purge3.JobId, LeaseId = purge3.LeaseId, ErrorCode = "io_busy", Retryable = true });
        Assert.Equal("dead_letter", failReplay.Status);
        Assert.Equal(3, failReplay.Job!.Attempts);

        var patrol = await grain.EnsurePatrolJobAsync(SystemActor, new SchedulePatrolRequest { CommandId = "patrol-ensure", IntervalMs = 5_000, PayloadRef = "scope:patrol", MaxAttempts = 3 });
        Assert.Equal("patrol", patrol.JobId);
        Assert.Equal("created", patrol.Status);
        Assert.Equal(ScheduleJobStates.Pending, patrol.Job!.State);
        Assert.Equal(clock.NowMs() + 5_000, patrol.Job.DueAtMs);
        var ensureAgain = await grain.EnsurePatrolJobAsync(SystemActor, new SchedulePatrolRequest { IntervalMs = 5_000, PayloadRef = "scope:patrol", MaxAttempts = 3 });
        Assert.Equal("unchanged", ensureAgain.Status);
        clock.Advance(5_000);
        var patrolTick1 = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        Assert.Equal("patrol", patrolTick1.JobId);
        var patrolDone1 = await grain.CompleteJobAsync(SystemActor, new ScheduleCompleteRequest { JobId = patrolTick1.JobId, LeaseId = patrolTick1.LeaseId });
        Assert.Equal("completed", patrolDone1.Status);
        Assert.Equal(ScheduleJobStates.Pending, patrolDone1.Job!.State);
        Assert.Equal(0, patrolDone1.Job.Attempts);
        Assert.Equal(patrolTick1.DueAtMs + 5_000, patrolDone1.Job.DueAtMs);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        clock.Advance(5_000);
        var patrolTick2 = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        Assert.Equal(patrolTick1.DueAtMs + 5_000, patrolTick2.DueAtMs);
        Assert.Equal("completed", (await grain.CompleteJobAsync(SystemActor, new ScheduleCompleteRequest { JobId = patrolTick2.JobId, LeaseId = patrolTick2.LeaseId })).Status);
        var patrolCancel = await grain.CancelJobAsync(SystemActor, new ScheduleCancelRequest { CommandId = "patrol-cancel", JobId = "patrol", Reason = "disabled" });
        Assert.Equal("cancelled", patrolCancel.Status);
        clock.Advance(5_000);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
        var status = await grain.GetStatusAsync(SystemActor);
        Assert.Equal(2, status.DeadLetter);
        Assert.Equal(1, status.Cancelled);
        Assert.False(status.PatrolRegistered);
    }

    [Fact]
    public async Task Outbox_backpressure_and_bounded_terminal_and_active_jobs_reject_without_dropping_state()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(1_830_000_000_000);
        await using var host = await StartTeamAsync(ws, clock);
        var grain = Schedule(host);
        try
        {
            ScheduleOutboxTestHooks.MaxEvents = 1;
            var first = await grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "bp-register-1", JobId = "job-1", Kind = ScheduleJobKinds.TtlGC, DueAtMs = clock.NowMs() + 10_000, PayloadRef = "scope:ttl" });
            Assert.Equal("created", first.Status);
            await ExpectOutboxErrorAsync(() => grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "bp-register-2", JobId = "job-2", Kind = ScheduleJobKinds.Export, DueAtMs = clock.NowMs() + 10_000, PayloadRef = "scope:export" }), OutboxErrorCodes.Backpressure);
            var page = await grain.ListJobsAsync(SystemActor, new ScheduleQuery { Limit = 50 });
            Assert.Single(page.Items);
            Assert.Equal("job-1", page.Items[0].JobId);
            Assert.Equal(1, (await EventsAsync(grain)).Count);
            await ExpectOutboxErrorAsync(() => grain.TakeOutboxSnapshotAsync("lease-no-reader", 10, 524_288), OutboxErrorCodes.SnapshotRebuilding);
            var reader = new TestOutboxReader();
            await SyncReaderAsync(grain, reader);
            host.Services.GetRequiredService<OutboxCommittedReaderRegistry>().Reader = reader;
            var batch = await grain.TakeOutboxSnapshotAsync("lease-bp-1", 10, 524_288);
            Assert.Single(batch.Entries);
            var receipts = new List<OutboxDeliveryReceipt>();
            var hashes = new List<string>();
            long feedSeq = 1;
            foreach (var entry in batch.Entries)
            {
                receipts.Add(new OutboxDeliveryReceipt { EventId = entry.EventId, LocalSeq = entry.LocalSeq, FeedSeq = feedSeq++, PayloadHash = entry.PayloadHash });
                hashes.Add(entry.PayloadHash);
            }
            var acked = await grain.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "lease-bp-1");
            Assert.Equal("acked", acked.Status);
            Assert.True(acked.OutboxEmpty);
            Assert.Equal(0, acked.RemainingCount);
            Assert.Equal("cancelled", (await grain.CancelJobAsync(SystemActor, new ScheduleCancelRequest { CommandId = "bp-cancel-1", JobId = "job-1", Reason = "test" })).Status);

            ScheduleOutboxTestHooks.MaxEvents = null;
            ScheduleOutboxTestHooks.MaxBytes = null;
            ScheduleLimitTestHooks.MaxActiveJobs = 2;
            ScheduleLimitTestHooks.MaxTerminalJobs = 2;
            var j1 = await grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "cap-register-1", JobId = "cap-1", Kind = ScheduleJobKinds.TtlGC, DueAtMs = clock.NowMs() + 100_000, PayloadRef = "scope:ttl" });
            var j2 = await grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "cap-register-2", JobId = "cap-2", Kind = ScheduleJobKinds.TtlGC, DueAtMs = clock.NowMs() + 100_000, PayloadRef = "scope:ttl" });
            Assert.Equal("created", j1.Status);
            Assert.Equal("created", j2.Status);
            await ExpectScheduleErrorAsync(() => grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "cap-register-3", JobId = "cap-3", Kind = ScheduleJobKinds.TtlGC, DueAtMs = clock.NowMs() + 100_000, PayloadRef = "scope:ttl" }), "schedule_capacity");
            Assert.Equal("cancelled", (await grain.CancelJobAsync(SystemActor, new ScheduleCancelRequest { CommandId = "cap-cancel-1", JobId = "cap-1", Reason = "test" })).Status);
            Assert.Equal("created", (await grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "cap-register-3", JobId = "cap-3", Kind = ScheduleJobKinds.TtlGC, DueAtMs = clock.NowMs() + 100_000, PayloadRef = "scope:ttl" })).Status);
            Assert.Equal("cancelled", (await grain.CancelJobAsync(SystemActor, new ScheduleCancelRequest { CommandId = "cap-cancel-2", JobId = "cap-2", Reason = "test" })).Status);
            Assert.Equal("cancelled", (await grain.CancelJobAsync(SystemActor, new ScheduleCancelRequest { CommandId = "cap-cancel-3", JobId = "cap-3", Reason = "test" })).Status);
            var bounded = await grain.ListJobsAsync(SystemActor, new ScheduleQuery { Limit = 200 });
            var terminal = bounded.Items.Where(j => ScheduleJobStates.IsTerminal(j.State)).ToList();
            Assert.Equal(2, terminal.Count);
            Assert.Equal(0, bounded.Items.Count(j => ScheduleJobStates.IsActive(j.State)));
        }
        finally
        {
            ScheduleOutboxTestHooks.Reset();
            ScheduleLimitTestHooks.Reset();
        }
    }

    [Fact]
    public async Task Outbox_prefix_ack_preserves_concurrent_tail_and_replays_already_acked()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(1_840_000_000_000);
        await using var host = await StartTeamAsync(ws, clock);
        try
        {
            var grain = Schedule(host);
            await grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "tail-register-1", JobId = "tail-1", Kind = ScheduleJobKinds.ArchiveSweep, DueAtMs = clock.NowMs() + 5_000, PayloadRef = "scope:archive" });
            await grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "tail-register-2", JobId = "tail-2", Kind = ScheduleJobKinds.Purge, DueAtMs = clock.NowMs() + 5_000, PayloadRef = "scope:purge" });
            var reader = new TestOutboxReader();
            await SyncReaderAsync(grain, reader);
            host.Services.GetRequiredService<OutboxCommittedReaderRegistry>().Reader = reader;
            var firstBatch = await grain.TakeOutboxSnapshotAsync("lease-tail-1", 1, 524_288);
            Assert.Single(firstBatch.Entries);
            await grain.RegisterAsync(SystemActor, new ScheduleRegisterRequest { CommandId = "tail-register-3", JobId = "tail-3", Kind = ScheduleJobKinds.TtlGC, DueAtMs = clock.NowMs() + 5_000, PayloadRef = "scope:ttl" });
            var receipts = new List<OutboxDeliveryReceipt> { new() { EventId = firstBatch.Entries[0].EventId, LocalSeq = firstBatch.Entries[0].LocalSeq, FeedSeq = 1, PayloadHash = firstBatch.Entries[0].PayloadHash } };
            var hashes = new List<string> { firstBatch.Entries[0].PayloadHash };
            var acked = await grain.AckOutboxAsync(firstBatch.BatchId, receipts, hashes, firstBatch.Generation, "lease-tail-1");
            Assert.Equal("acked", acked.Status);
            Assert.Equal(2, acked.RemainingCount);
            Assert.False(acked.OutboxEmpty);
            var replay = await grain.AckOutboxAsync(firstBatch.BatchId, receipts, hashes, firstBatch.Generation, "lease-tail-1");
            Assert.Equal("already_acked", replay.Status);
            var remaining = await EventsAsync(grain);
            Assert.Equal(2, remaining.Count);
            Assert.DoesNotContain(remaining, e => e.EventId == firstBatch.Entries[0].EventId);
            await SyncReaderAsync(grain, reader);
            var secondBatch = await grain.TakeOutboxSnapshotAsync("lease-tail-2", 10, 524_288);
            Assert.Equal(2, secondBatch.Entries.Count);
            var secondReceipts = new List<OutboxDeliveryReceipt>();
            var secondHashes = new List<string>();
            long feed = 2;
            foreach (var entry in secondBatch.Entries)
            {
                secondReceipts.Add(new OutboxDeliveryReceipt { EventId = entry.EventId, LocalSeq = entry.LocalSeq, FeedSeq = feed++, PayloadHash = entry.PayloadHash });
                secondHashes.Add(entry.PayloadHash);
            }
            var finalAck = await grain.AckOutboxAsync(secondBatch.BatchId, secondReceipts, secondHashes, secondBatch.Generation, "lease-tail-2");
            Assert.Equal("acked", finalAck.Status);
            Assert.Equal(0, finalAck.RemainingCount);
            Assert.True(finalAck.OutboxEmpty);
            Assert.Empty(await EventsAsync(grain));
        }
        finally { ScheduleOutboxTestHooks.Reset(); }
    }

    [Fact]
    public async Task Clock_rollback_does_not_fire_early_or_duplicate_and_utc_epoch_is_stable()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(1_772_963_200_000);
        await using var host = await StartTeamAsync(ws, clock);
        var grain = Schedule(host);
        var dueAt = clock.NowMs() + 3_600_000;
        await grain.ScheduleDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskRequest { CommandId = "clock-register", TaskId = "m-clock", DelayedUntilMs = dueAt });
        clock.Set(dueAt - 1);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 2, LeaseMs = 5_000 })).Claimed);
        clock.Set(dueAt - 7_200_000);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 2, LeaseMs = 5_000 })).Claimed);
        clock.Set(dueAt);
        var claimed = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 2, LeaseMs = 5_000 })).Claimed);
        Assert.Equal(dueAt, claimed.DueAtMs);
        clock.Set(dueAt - 10_000);
        Assert.Empty((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w2", MaxJobs = 2, LeaseMs = 5_000 })).Claimed);
        clock.Set(dueAt + 10_000);
        var afterLease = Assert.Single((await grain.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w2", MaxJobs = 2, LeaseMs = 5_000 })).Claimed);
        Assert.Equal(2, afterLease.Attempt);
        Assert.Equal(2, (await grain.GetJobAsync(SystemActor, "delayedTask:m-clock"))!.Attempts);
    }

    [Fact]
    public async Task Restart_preserves_pending_leased_and_fired_jobs_then_reclaims_expired_lease()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(1_900_000_000_000);
        ScheduleOutboxTestHooks.Reset();
        ScheduleLimitTestHooks.Reset();
        var root = ws.Workspace("ws");
        var team = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        string firstLeaseId;
        await using (var host1 = await HostHandle.StartAsync(ws, team, configureServices: s => s.AddSingleton<IScheduleClock>(clock)))
        {
            await host1.WaitReadyAsync();
            var grain1 = Schedule(host1);
            var futureDue = clock.NowMs() + 100_000;
            await grain1.ScheduleDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskRequest { CommandId = "restart-register-m1", TaskId = "m1", DelayedUntilMs = futureDue });
            await grain1.ScheduleDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskRequest { CommandId = "restart-register-m2", TaskId = "m2", DelayedUntilMs = clock.NowMs(), MaxAttempts = 3 });
            var claimed = Assert.Single((await grain1.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 1, LeaseMs = 5_000 })).Claimed);
            Assert.Equal("m2", claimed.JobId.Split(':')[1]);
            Assert.Equal(1, claimed.Attempt);
            firstLeaseId = claimed.LeaseId;
            Assert.Equal(ScheduleJobStates.Leased, (await grain1.GetJobAsync(SystemActor, "delayedTask:m2"))!.State);
        }
        await using (var host2 = await HostHandle.StartAsync(ws, team, configureServices: s => s.AddSingleton<IScheduleClock>(clock)))
        {
            await host2.WaitReadyAsync();
            var grain2 = Schedule(host2);
            var status = await grain2.GetStatusAsync(SystemActor);
            Assert.Equal(2, status.JobsTotal);
            Assert.Equal(1, status.Leased);
            Assert.Equal(1, status.Pending);
            var m1 = await grain2.GetJobAsync(SystemActor, "delayedTask:m1");
            Assert.Equal(ScheduleJobStates.Pending, m1!.State);
            Assert.Equal(clock.NowMs() + 100_000, m1.DueAtMs);
            var m2 = await grain2.GetJobAsync(SystemActor, "delayedTask:m2");
            Assert.Equal(ScheduleJobStates.Leased, m2!.State);
            Assert.Equal(1, m2.Attempts);
            Assert.Equal(5_000, m2.LeaseUntilMs!.Value - m2.LastFiredAtMs!.Value);
            Assert.Empty((await grain2.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w2", MaxJobs = 4, LeaseMs = 5_000 })).Claimed);
            clock.Advance(5_000);
            var reclaimed = Assert.Single((await grain2.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w2", MaxJobs = 1, LeaseMs = 5_000 })).Claimed);
            Assert.Equal("delayedTask:m2", reclaimed.JobId);
            Assert.Equal(2, reclaimed.Attempt);
            Assert.NotEqual(firstLeaseId, reclaimed.LeaseId);
            Assert.Equal("completed", (await grain2.CompleteJobAsync(SystemActor, new ScheduleCompleteRequest { JobId = reclaimed.JobId, LeaseId = reclaimed.LeaseId })).Status);
            var afterClaim = await grain2.GetJobAsync(SystemActor, "delayedTask:m2");
            Assert.Equal(ScheduleJobStates.Fired, afterClaim!.State);
            var events = await EventsAsync(grain2);
            Assert.Equal(4, events.Count);
            Assert.Equal(2, events.Count(e => e.EventType == "schedule.job.created"));
            Assert.Equal(2, events.Count(e => e.EventType == "schedule.job.fired"));
            clock.Advance(100_000);
            var m1Claim = Assert.Single((await grain2.TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w2", MaxJobs = 1, LeaseMs = 5_000 })).Claimed);
            Assert.Equal("delayedTask:m1", m1Claim.JobId);
            Assert.Equal("completed", (await grain2.CompleteJobAsync(SystemActor, new ScheduleCompleteRequest { JobId = m1Claim.JobId, LeaseId = m1Claim.LeaseId })).Status);
        }
    }

    [Fact]
    public async Task Host_governor_dispatches_due_jobs_and_retries_failed_handler_without_duplicates()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(2_000_000_000_000);
        var handler = new RecordingHandler();
        ScheduleOutboxTestHooks.Reset();
        ScheduleLimitTestHooks.Reset();
        var root = ws.Workspace("ws");
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configureServices: services =>
        {
            services.AddSingleton<IScheduleClock>(clock);
            services.AddSingleton<IScheduleJobHandler>(handler);
            services.AddDshMossTeamSchedule(options =>
            {
                options.Enabled = true;
                options.AutoRegisterPatrol = true;
                options.PollIntervalMs = 50;
                options.LeaseMs = 5_000;
                options.MaxJobsPerTick = 8;
                options.PatrolIntervalMs = 1_000;
                options.WorkerId = "governor-test";
            });
        });
        await host.WaitReadyAsync();
        var grain = Schedule(host);
        await TestWorkspace.WaitUntilAsync(async () => await grain.GetJobAsync(SystemActor, "patrol") is not null, 10_000, 50);
        var patrol = await grain.GetJobAsync(SystemActor, "patrol");
        Assert.Equal(clock.NowMs() + 1_000, patrol!.DueAtMs);

        clock.Advance(1_000);
        await TestWorkspace.WaitUntilAsync(() => Task.FromResult(handler.Calls.Count(c => c.Kind == ScheduleJobKinds.Patrol) >= 1), 10_000, 50);
        var patrolAfterFirst = await grain.GetJobAsync(SystemActor, "patrol");
        Assert.Equal(ScheduleJobStates.Pending, patrolAfterFirst!.State);
        Assert.Equal(0, patrolAfterFirst.Attempts);
        Assert.True(patrolAfterFirst.DueAtMs > clock.NowMs());

        var delayedDue = clock.NowMs() + 1_000;
        await grain.ScheduleDelayedTaskAsync(SystemActor, new ScheduleDelayedTaskRequest { CommandId = "governor-register-m1", TaskId = "m1", DelayedUntilMs = delayedDue, MaxAttempts = 3 });
        clock.Advance(1_000);
        await TestWorkspace.WaitUntilAsync(async () => (await grain.GetJobAsync(SystemActor, "delayedTask:m1"))?.LastErrorCode == "transient", 10_000, 50);
        await TestWorkspace.WaitUntilAsync(() => Task.FromResult(handler.Calls.Count(c => c.Kind == ScheduleJobKinds.Patrol) >= 2), 10_000, 50);
        var failedOnce = await grain.GetJobAsync(SystemActor, "delayedTask:m1");
        Assert.Equal(ScheduleJobStates.Pending, failedOnce!.State);
        Assert.Equal(1, failedOnce.Attempts);
        Assert.Equal("transient", failedOnce.LastErrorCode);
        Assert.Equal(clock.NowMs() + 1_000, failedOnce.NextAttemptAtMs);
        var patrolCallsBefore = handler.Calls.Count(c => c.Kind == ScheduleJobKinds.Patrol);
        await Task.Delay(250);
        Assert.Equal(patrolCallsBefore, handler.Calls.Count(c => c.Kind == ScheduleJobKinds.Patrol));
        Assert.Single(handler.Calls.Where(c => c.Kind == ScheduleJobKinds.DelayedTask));

        clock.Advance(1_000);
        await TestWorkspace.WaitUntilAsync(async () => (await grain.GetJobAsync(SystemActor, "delayedTask:m1"))?.State == ScheduleJobStates.Fired, 10_000, 50);
        await TestWorkspace.WaitUntilAsync(() => Task.FromResult(handler.Calls.Count(c => c.Kind == ScheduleJobKinds.Patrol) >= 3), 10_000, 50);
        var delayedCalls = handler.Calls.Where(c => c.Kind == ScheduleJobKinds.DelayedTask).ToList();
        Assert.Equal(2, delayedCalls.Count);
        Assert.All(delayedCalls, c => Assert.Equal("schedule:delayedTask:m1:" + delayedDue.ToString(CultureInfo.InvariantCulture), c.DispatchKey));
        var done = await grain.GetJobAsync(SystemActor, "delayedTask:m1");
        Assert.Equal(ScheduleJobStates.Fired, done!.State);
        Assert.Equal(2, done.Attempts);
        var events = await EventsAsync(grain);
        Assert.Contains(events, e => e.EventType == "schedule.job.fired" && Payload(e).GetProperty("jobId").GetString() == "delayedTask:m1");
    }
}
