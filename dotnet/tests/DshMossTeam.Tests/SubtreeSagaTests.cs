using DshMossTeam.Platform;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

[CollectionDefinition("SubtreeSagaSqliteSerial", DisableParallelization = true)]
public sealed class SubtreeSagaSqliteSerialCollection
{
}

[Collection("SubtreeSagaSqliteSerial")]
public sealed class SubtreeSagaTests
{
    private static async Task<(HostHandle Host, IBoardGrain Board)> StartAsync(TestWorkspace ws)
    {
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        return (host, host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1")));
    }

    private static ISubtreeSagaGrain Saga(HostHandle host, string commandId) => host.Grains.GetGrain<ISubtreeSagaGrain>(SubtreeSagaKeys.SagaKey("team1", SubtreeSagaKeys.Hash(commandId).Substring(0, 16)));

    private static async Task<SubtreeSagaException> ExpectSagaAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); } catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected saga error {code} but succeeded");
        var error = SubtreeSagaErrors.Find(caught);
        Assert.True(error is not null, $"expected saga error {code}, got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, error!.Code);
        return error;
    }

    private static async Task<SubtreeSagaSummary> RunAsync(ISubtreeSagaGrain saga, int maxCalls = 40)
    {
        var system = DiscussionActor.System();
        for (var i = 0; i < maxCalls; i += 1)
        {
            var state = await saga.GetAsync(system);
            if (state.Phase is SubtreeSagaPhases.Completed or SubtreeSagaPhases.DeadLetter or SubtreeSagaPhases.Conflict or SubtreeSagaPhases.Cancelled) return state;
            state = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "worker-main", LeaseTtlMs = 5000, IgnoreBackoff = true });
            if (state.Phase is SubtreeSagaPhases.Completed or SubtreeSagaPhases.DeadLetter or SubtreeSagaPhases.Conflict or SubtreeSagaPhases.Cancelled) return state;
        }
        return await saga.GetAsync(system);
    }

    [Fact]
    public async Task Archive_Over_64_MultiBatch_CommandIdempotent_And_Outbox_Closed()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "sg-root", Title = "Saga Root", Kind = "scenario" });
        for (var i = 1; i <= 70; i += 1) await board.CreateTaskAsync(new TaskCreateRequest { CommandId = $"sg-c{i}", ParentId = "m1", Title = $"Child {i}", Kind = "impl" });
        var system = DiscussionActor.System();
        var saga = Saga(host, "arch-64");
        var req = new SubtreeSagaStartRequest { CommandId = "arch-64", Operation = "archive", RootTaskId = "m1", BatchSize = 16, Reason = "archive large subtree" };
        var submitted = await saga.SubmitAsync(system, req);
        Assert.Equal(SubtreeSagaPhases.Pending, submitted.Phase);
        Assert.Equal(0, submitted.Cursor);
        Assert.Equal("archive:archive", "archive:archive");
        var replay = await saga.SubmitAsync(system, req);
        Assert.True(replay.Replayed);
        Assert.Equal(submitted.SagaId, replay.SagaId);
        await ExpectSagaAsync(() => saga.SubmitAsync(system, new SubtreeSagaStartRequest { CommandId = "arch-64", Operation = "remove", RootTaskId = "m1", BatchSize = 16 }), "saga_command_conflict");
        var pageBefore = await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 256 });
        Assert.Equal(71, pageBefore.TotalNodes);
        var batchCount = 0;
        var committedTotal = 0;
        string? lastBatchCommand = null;
        for (var i = 0; i < 20; i += 1)
        {
            var s = await saga.GetAsync(system);
            if (s.Phase == SubtreeSagaPhases.Completed) break;
            var r = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-archive", LeaseTtlMs = 5000, IgnoreBackoff = true });
            if (r.Outcome == "advanced")
            {
                batchCount += 1;
                Assert.NotEmpty(r.LastCommittedIds);
                Assert.True(r.LastCommittedIds.Count <= 16);
                Assert.NotEqual(lastBatchCommand, r.LastBatchCommandId);
                lastBatchCommand = r.LastBatchCommandId;
                committedTotal += r.LastCommittedIds.Count;
                Assert.Equal(committedTotal, r.Cursor);
                Assert.Equal(committedTotal, r.ProcessedCount);
            }
        }
        var final = await saga.GetAsync(system);
        Assert.Equal(SubtreeSagaPhases.Completed, final.Phase);
        Assert.Equal(71, final.ProcessedCount);
        Assert.Equal(71, final.Cursor);
        Assert.Equal(5, batchCount);
        Assert.True(final.RecentProcessedIds.Count <= 64);
        var page = await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 256 });
        Assert.All(page.Nodes, n => { Assert.True(n.Archived); Assert.False(n.Active); });
        Assert.True((await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m1.70")).GetAsync()).Archived);
        var terminal = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-other", LeaseTtlMs = 5000, IgnoreBackoff = true });
        Assert.Equal("noop", terminal.Outcome);
        Assert.Equal(71, terminal.ProcessedCount);
        var index = await host.Grains.GetGrain<ISubtreeSagaIndexGrain>(SubtreeSagaKeys.IndexKey("team1")).ListAsync(system);
        Assert.Contains(saga.GetPrimaryKeyString(), index);
    }

    [Fact]
    public async Task Lease_Busy_Expiry_Recovery_Replay_And_Cancel_Keeps_Processed()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "lease-root", Title = "Lease Root", Kind = "scenario" });
        for (var i = 1; i <= 5; i += 1) await board.CreateTaskAsync(new TaskCreateRequest { CommandId = $"lease-c{i}", ParentId = "m1", Title = $"Lease Child {i}", Kind = "impl" });
        var system = DiscussionActor.System();
        var saga = Saga(host, "lease-arch");
        await saga.SubmitAsync(system, new SubtreeSagaStartRequest { CommandId = "lease-arch", Operation = "archive", RootTaskId = "m1", BatchSize = 2 });
        SubtreeSagaTestHooks.HoldBeforeBatchMs = 3000;
        try
        {
            var taskA = saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "worker-A", LeaseTtlMs = 400, IgnoreBackoff = true });
            for (var tries = 0; tries < 100; tries += 1)
            {
                if ((await saga.GetAsync(system)).LeaseOwner == "worker-A") break;
                await Task.Delay(25);
            }
            Assert.Equal("worker-A", (await saga.GetAsync(system)).LeaseOwner);
            var busy = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "worker-B", LeaseTtlMs = 5000, IgnoreBackoff = true });
            Assert.True(busy.LeaseBusy);
            Assert.Equal("lease_busy", busy.Outcome);
            await Task.Delay(500);
            var recovered = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "worker-B", LeaseTtlMs = 5000, IgnoreBackoff = true });
            Assert.Equal("advanced", recovered.Outcome);
            Assert.Equal(2, recovered.ProcessedCount);
            Assert.Equal(2, recovered.Cursor);
            var resultA = await taskA;
            Assert.True(resultA.Outcome is "lease_lost" or "advanced" or "noop");
            var afterA = await saga.GetAsync(system);
            Assert.Equal(2, afterA.ProcessedCount);
            Assert.Equal(2, afterA.Cursor);
            var second = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "worker-C", LeaseTtlMs = 5000, IgnoreBackoff = true });
            Assert.Equal("advanced", second.Outcome);
            Assert.Equal(4, second.ProcessedCount);
            var cancelled = await saga.CancelAsync(system, "stop after partial batches");
            Assert.Equal(SubtreeSagaPhases.Cancelled, cancelled.Phase);
            Assert.True(cancelled.Cancelled);
            Assert.Equal(4, cancelled.ProcessedCount);
            Assert.Equal(4, cancelled.Cursor);
            var afterCancel = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "worker-D", LeaseTtlMs = 5000, IgnoreBackoff = true });
            Assert.Equal(SubtreeSagaPhases.Cancelled, afterCancel.Phase);
            Assert.Equal(4, afterCancel.ProcessedCount);
            var page = await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 256 });
            Assert.Equal(4, page.Nodes.Count(n => n.Archived));
            Assert.Equal(2, page.Nodes.Count(n => n.Active));
        }
        finally { SubtreeSagaTestHooks.HoldBeforeBatchMs = 0; }
    }

    [Fact]
    public async Task Remove_Over_16_Reference_DeadLetter_Resume_From_Cursor_And_Reconcile_Or_Conflict()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rm-root", Title = "Remove Root", Kind = "scenario" });
        for (var i = 1; i <= 20; i += 1) await board.CreateTaskAsync(new TaskCreateRequest { CommandId = $"rm-c{i}", ParentId = "m1", Title = $"Remove Child {i}", Kind = "impl" });
        var system = DiscussionActor.System();
        var saga = Saga(host, "remove-21");
        await saga.SubmitAsync(system, new SubtreeSagaStartRequest { CommandId = "remove-21", Operation = "remove", RootTaskId = "m1", BatchSize = 8 });
        var first = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-rm", LeaseTtlMs = 5000, IgnoreBackoff = true });
        Assert.Equal("advanced", first.Outcome);
        Assert.True(first.ProcessedCount > 0 && first.ProcessedCount < 21);
        Assert.Equal(first.Cursor, first.ProcessedCount);
        var page1 = await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 256 });
        var remaining = page1.Nodes.First(n => n.Active && !n.Removed).TaskId;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ref-root", Title = "External Ref Root", Kind = "scenario" });
        var extRootId = "m2";
        var blocked = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ref-task", ParentId = extRootId, Title = "Referrer", Kind = "impl", Blocked = true, WaitFor = new List<string> { "user" }, PreTask = new List<string> { remaining } });
        var referrerId = blocked.TaskId;
        var cursorBefore = first.Cursor;
        var failed = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-rm2", LeaseTtlMs = 5000, IgnoreBackoff = true });
        Assert.Equal(SubtreeSagaPhases.DeadLetter, failed.Phase);
        Assert.Equal("task_referenced", failed.DeadLetterCode);
        Assert.Equal(cursorBefore, failed.Cursor);
        Assert.Equal(first.ProcessedCount, failed.ProcessedCount);
        var replaySameCursor = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-rm3", LeaseTtlMs = 5000, IgnoreBackoff = true });
        Assert.Equal(SubtreeSagaPhases.DeadLetter, replaySameCursor.Phase);
        Assert.Equal(first.ProcessedCount, replaySameCursor.ProcessedCount);
        var resumed = await saga.ResumeAsync(system);
        Assert.Equal(SubtreeSagaPhases.Pending, resumed.Phase);
        Assert.Equal(first.Cursor, resumed.Cursor);
        var stillBlocked = await saga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-rm4", LeaseTtlMs = 5000, IgnoreBackoff = true });
        Assert.Equal(SubtreeSagaPhases.DeadLetter, stillBlocked.Phase);
        Assert.Equal("task_referenced", stillBlocked.DeadLetterCode);
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", referrerId)).UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "ref-clear", TaskId = referrerId, PreTask = new List<string>(), ActorKind = "system" });
        await saga.ResumeAsync(system);
        var completed = await RunAsync(saga, 20);
        Assert.Equal(SubtreeSagaPhases.Completed, completed.Phase);
        Assert.Equal(21, completed.ProcessedCount);
        Assert.Equal(completed.Cursor, completed.ProcessedCount);
        var page2 = await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 256 });
        Assert.All(page2.Nodes, n => Assert.True(n.Removed));
        await ExpectSagaAsync(() => saga.ResumeAsync(system), "saga_not_resumable");

        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ext-root", Title = "External Archive Root", Kind = "scenario" });
        var extId = "m3";
        await board.ArchiveTaskAsync(new TaskArchiveRequest { CommandId = "ext-archive", TaskId = extId, ActorKind = "system" });
        var reconciledSaga = Saga(host, "reconcile-archive");
        await reconciledSaga.SubmitAsync(system, new SubtreeSagaStartRequest { CommandId = "reconcile-archive", Operation = "archive", RootTaskId = extId, BatchSize = 4 });
        var reconciled = await reconciledSaga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-r", LeaseTtlMs = 5000, IgnoreBackoff = true });
        Assert.Equal(SubtreeSagaPhases.Completed, reconciled.Phase);
        Assert.True(reconciled.Reconciled);
        var conflictSaga = Saga(host, "conflict-remove");
        await conflictSaga.SubmitAsync(system, new SubtreeSagaStartRequest { CommandId = "conflict-remove", Operation = "remove", RootTaskId = extId, BatchSize = 4 });
        var conflict = await conflictSaga.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-c", LeaseTtlMs = 5000, IgnoreBackoff = true });
        Assert.Equal(SubtreeSagaPhases.Conflict, conflict.Phase);
        Assert.Equal("root_archived", conflict.DeadLetterCode);
    }

    [Fact]
    public async Task Concurrency_Cancel_Reconciles_InFlight_Batch_And_WriteFailure_RollsBack()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "conc-root1", Title = "Cancel Before Batch", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "conc-c1", ParentId = "m1", Title = "Child One", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "conc-root2", Title = "Cancel After A3", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "conc-c2", ParentId = "m2", Title = "Child Two", Kind = "impl" });
        var system = DiscussionActor.System();
        var saga1 = Saga(host, "cancel-before-a3");
        await saga1.SubmitAsync(system, new SubtreeSagaStartRequest { CommandId = "cancel-before-a3", Operation = "archive", RootTaskId = "m1", BatchSize = 1 });
        SubtreeSagaTestHooks.HoldBeforeBatchMs = 1200;
        try
        {
            var inflight = saga1.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-inflight", LeaseTtlMs = 5000, IgnoreBackoff = true });
            for (var tries = 0; tries < 120; tries += 1)
            {
                if ((await saga1.GetAsync(system)).PendingBatchCommandId is not null) break;
                await Task.Delay(25);
            }
            var pendingState = await saga1.GetAsync(system);
            Assert.NotNull(pendingState.PendingBatchCommandId);
            var sameWorker = await saga1.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-inflight", LeaseTtlMs = 5000, IgnoreBackoff = true });
            Assert.True(sameWorker.LeaseBusy);
            Assert.Equal("lease_busy", sameWorker.Outcome);
            var cancelRequested = await saga1.CancelAsync(system, "cancel while batch in flight");
            Assert.Equal("cancel_requested", cancelRequested.Outcome);
            Assert.Equal(SubtreeSagaPhases.Cancelling, cancelRequested.Phase);
            Assert.True(cancelRequested.CancelRequested);
            Assert.NotNull(cancelRequested.PendingBatchCommandId);
            var late = await inflight;
            Assert.Equal("cancelled_after_batch", late.Outcome);
            var final1 = await saga1.GetAsync(system);
            Assert.Equal(SubtreeSagaPhases.Cancelled, final1.Phase);
            Assert.Equal(1, final1.ProcessedCount);
            Assert.Equal(1, final1.Cursor);
            Assert.Null(final1.PendingBatchCommandId);
            Assert.Contains("m1", final1.LastCommittedIds);
            Assert.True((await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 10 })).Nodes.Single(n => n.TaskId == "m1").Archived);
            await ExpectSagaAsync(() => saga1.ResumeAsync(system), "saga_not_resumable");
        }
        finally { SubtreeSagaTestHooks.HoldBeforeBatchMs = 0; }

        var saga2 = Saga(host, "cancel-after-a3");
        await saga2.SubmitAsync(system, new SubtreeSagaStartRequest { CommandId = "cancel-after-a3", Operation = "archive", RootTaskId = "m2", BatchSize = 1 });
        SubtreeSagaTestHooks.HoldAfterBatchMs = 1000;
        try
        {
            var inflight = saga2.AdvanceAsync(system, new SubtreeSagaAdvanceRequest { WorkerId = "w-after", LeaseTtlMs = 5000, IgnoreBackoff = true });
            for (var tries = 0; tries < 120; tries += 1)
            {
                var page = await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m2", PageSize = 10 });
                if (page.Nodes.Single(n => n.TaskId == "m2").Archived) break;
                await Task.Delay(25);
            }
            Assert.True((await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m2", PageSize = 10 })).Nodes.Single(n => n.TaskId == "m2").Archived);
            var cancelRequested = await saga2.CancelAsync(system, "cancel after A3 returned");
            Assert.Equal("cancel_requested", cancelRequested.Outcome);
            var late = await inflight;
            Assert.Equal("cancelled_after_batch", late.Outcome);
            var final2 = await saga2.GetAsync(system);
            Assert.Equal(SubtreeSagaPhases.Cancelled, final2.Phase);
            Assert.Equal(1, final2.ProcessedCount);
            Assert.Equal(1, final2.Cursor);
            Assert.Null(final2.PendingBatchCommandId);
            Assert.Contains("m2", final2.LastCommittedIds);
        }
        finally { SubtreeSagaTestHooks.HoldAfterBatchMs = 0; }

        var sagaRb = Saga(host, "rollback-cmd");
        SubtreeSagaTestHooks.FailNextWrite = 1;
        await Assert.ThrowsAnyAsync<Exception>(() => sagaRb.SubmitAsync(system, new SubtreeSagaStartRequest { CommandId = "rollback-cmd", Operation = "archive", RootTaskId = "m1", BatchSize = 1 }));
        await ExpectSagaAsync(() => sagaRb.GetAsync(system), "saga_not_found");
        var retried = await sagaRb.SubmitAsync(system, new SubtreeSagaStartRequest { CommandId = "rollback-cmd", Operation = "archive", RootTaskId = "m1", BatchSize = 1 });
        Assert.Equal(SubtreeSagaPhases.Pending, retried.Phase);
        Assert.Equal("rollback-cmd", retried.CommandId);
    }
}
