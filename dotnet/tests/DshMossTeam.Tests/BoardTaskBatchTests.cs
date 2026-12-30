using DshMossTeam.Platform;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class BoardTaskBatchTests
{
    private static async Task<(HostHandle Host, IBoardGrain Board)> StartAsync(TestWorkspace ws)
    {
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        return (host, host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1")));
    }

    private static async Task<BoardTaskCommandException> AssertCodeAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); } catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected '{code}'");
        var found = BoardTaskErrors.Find(caught);
        Assert.NotNull(found);
        Assert.Equal(code, found!.Code);
        return found;
    }

    [Fact]
    public async Task Batch_archive_and_remove_large_subtree_are_bounded_idempotent_and_page_query_works()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bt-archroot", Title = "Archive Root", Kind = "scenario" });
        for (var i = 1; i <= 18; i++) await board.CreateTaskAsync(new TaskCreateRequest { CommandId = $"bt-a{i}", ParentId = "m1", Title = $"Archive Child {i}", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bt-remroot", Title = "Remove Root", Kind = "scenario" });
        for (var i = 1; i <= 18; i++) await board.CreateTaskAsync(new TaskCreateRequest { CommandId = $"bt-r{i}", ParentId = "m2", Title = $"Remove Child {i}", Kind = "impl" });
        var page1 = await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 5 });
        Assert.Equal(19, page1.TotalNodes);
        Assert.Equal(5, page1.Nodes.Count);
        Assert.Equal("m1", page1.Nodes[0].TaskId);
        Assert.Equal("m1.1", page1.Nodes[1].TaskId);
        Assert.True(page1.HasMore);
        var page2 = await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 5, Cursor = page1.NextCursor });
        Assert.Equal("m1.5", page2.Nodes[0].TaskId);
        await AssertCodeAsync(() => board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 0 }), "invalid_page_size");
        await AssertCodeAsync(() => board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 257 }), "invalid_page_size");
        var batches = new List<TaskBatchResult>();
        for (var n = 0; n < 10; n++)
        {
            var result = await board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = $"ab-{n}", RootTaskId = "m1", BatchSize = 5 });
            batches.Add(result);
            if (!result.HasMore) break;
        }
        Assert.Equal(19, batches.Sum(b => b.CommittedIds.Count));
        Assert.Equal(new[] { 5, 5, 5, 4 }, batches.Select(b => b.CommittedIds.Count).ToArray());
        Assert.False(batches[^1].HasMore);
        var archivedReplay = await board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "ab-0", RootTaskId = "m1", BatchSize = 5 });
        Assert.True(archivedReplay.Replayed);
        Assert.Equal(batches[0].CommittedIds, archivedReplay.CommittedIds);
        var archivedPage = await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m1", PageSize = 256 });
        Assert.All(archivedPage.Nodes, n => { Assert.True(n.Archived); Assert.False(n.Active); });
        var taskState = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m1.1")).GetAsync();
        Assert.True(taskState.Archived);
        var removed = new List<TaskBatchResult>();
        for (var n = 0; n < 10; n++)
        {
            var result = await board.RemoveTaskBatchAsync(new TaskBatchRemoveRequest { CommandId = $"rb-{n}", RootTaskId = "m2", BatchSize = 7 });
            removed.Add(result);
            if (!result.HasMore) break;
        }
        Assert.Equal(19, removed.Sum(b => b.CommittedIds.Count));
        Assert.Equal(19, (await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m2", PageSize = 256 })).Nodes.Count(n => n.Removed));
        Assert.Equal(0, removed[^1].ActiveRemaining);
    }

    [Fact]
    public async Task Batch_remove_whole_subtree_reference_precheck_small_and_batch_cas_replan_directory()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "br-root", Title = "Ref Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "br-child", ParentId = "m1", Title = "Ref Child", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "br-r2", Title = "Other Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "br-mod", ParentId = "m2", Title = "Other Module", Kind = "module" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "br-ref", ParentId = "m2.1", Title = "Referrer", Kind = "impl", Blocked = true, WaitFor = new List<string> { "user" }, PreTask = new List<string> { "m1.1" } });
        var check = await board.PrecheckRemoveReferencesAsync(new TaskRemoveReferenceRequest { RootTaskId = "m1" });
        Assert.False(check.Safe);
        Assert.Contains(check.References, r => r.ReferrerTaskId == "m2.1.1" && r.TargetTaskId == "m1.1");
        var before = await board.GetBoardAsync();
        await AssertCodeAsync(() => board.RemoveTaskAsync(new TaskRemoveRequest { CommandId = "br-small-rm", TaskId = "m1" }), "task_referenced");
        await AssertCodeAsync(() => board.RemoveTaskBatchAsync(new TaskBatchRemoveRequest { CommandId = "br-batch-rm", RootTaskId = "m1", BatchSize = 4 }), "task_referenced");
        var after = await board.GetBoardAsync();
        Assert.Equal(before.TreeRev, after.TreeRev);
        Assert.Equal(before.Outbox.Count, after.Outbox.Count);
        Assert.False(after.Nodes["m1.1"].RemovedMarker);
        await AssertCodeAsync(() => board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "br-cas", RootTaskId = "m1", ExpectedNodeRev = 99 }), "rev_conflict");
        await AssertCodeAsync(() => board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "br-cas2", RootTaskId = "m1", ExpectedTreeRev = 99 }), "tree_rev_conflict");
        var staleExpected = await board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "br-stale", RootTaskId = "m1", BatchSize = 2, ExpectedTaskIds = new List<string> { "m9.9" } });
        Assert.True(staleExpected.Replanned);
        Assert.Empty(staleExpected.CommittedIds);
        var revAfterStale = (await board.GetBoardAsync()).TreeRev;
        Assert.Equal(before.TreeRev, revAfterStale);
        var registered = new List<string>();
        var inBatch = false;
        OutboxDirectoryTestHooks.BeforeEnsure = (source, stream) => { if (inBatch) registered.Add(source); return Task.CompletedTask; };
        try
        {
            inBatch = true;
            var archived = await board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "br-one", RootTaskId = "m1", BatchSize = 2 });
            inBatch = false;
            Assert.Equal(2, archived.CommittedIds.Count);
            Assert.Equal(2, registered.Count(s => s.StartsWith("team/team1/task/", StringComparison.Ordinal)));
            Assert.Contains("team/team1/board", registered);
        }
        finally { OutboxDirectoryTestHooks.BeforeEnsure = null; }
        var beforeDirFail = await board.GetBoardAsync();
        OutboxDirectoryTestHooks.BeforeEnsure = (source, stream) => throw new InvalidOperationException("injected directory failure");
        try
        {
            await AssertCodeAsync(() => board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "br-dirfail", RootTaskId = "m1", BatchSize = 2 }), "directory_unavailable");
            var afterDirFail = await board.GetBoardAsync();
            Assert.Equal(beforeDirFail.TreeRev, afterDirFail.TreeRev);
            Assert.Equal(beforeDirFail.Outbox.Count, afterDirFail.Outbox.Count);
        }
        finally { OutboxDirectoryTestHooks.BeforeEnsure = null; }
    }

    [Fact]
    public async Task Batch_idempotency_binds_operation_actor_and_full_payload()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "it-root1", Title = "First Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "it-child1", ParentId = "m1", Title = "First Child", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "it-root2", Title = "Second Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "it-child2", ParentId = "m2", Title = "Second Child", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "it-root3", Title = "Third Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "it-child31", ParentId = "m3", Title = "Third Child One", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "it-child32", ParentId = "m3", Title = "Third Child Two", Kind = "impl" });

        var remove = await board.RemoveTaskBatchAsync(new TaskBatchRemoveRequest { CommandId = "collide-rm-ar", RootTaskId = "m1", BatchSize = 1, ExpectedTaskIds = new List<string> { "m1.1" }, Reason = "same" });
        Assert.False(remove.Replayed);
        Assert.Equal("remove_batch", remove.Operation);
        Assert.Equal(new[] { "m1.1" }, remove.CommittedIds);
        var beforeFirstConflict = await board.GetBoardAsync();
        await AssertCodeAsync(() => board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "collide-rm-ar", RootTaskId = "m1", BatchSize = 1, ExpectedTaskIds = new List<string> { "m1.1" }, Reason = "same" }), "idempotency_conflict");
        var afterFirstConflict = await board.GetBoardAsync();
        Assert.Equal(beforeFirstConflict.TreeRev, afterFirstConflict.TreeRev);
        Assert.Equal(beforeFirstConflict.Outbox.Count, afterFirstConflict.Outbox.Count);
        Assert.True(afterFirstConflict.Nodes["m1.1"].RemovedMarker);
        Assert.False(afterFirstConflict.Nodes["m1.1"].ArchivedMarker);
        var firstChild = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m1.1")).GetAsync();
        Assert.True(firstChild.Removed);
        Assert.False(firstChild.Archived);

        var archive = await board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "collide-ar-rm", RootTaskId = "m2", BatchSize = 1, ExpectedTaskIds = new List<string> { "m2.1" }, Reason = "same" });
        Assert.False(archive.Replayed);
        Assert.Equal("archive_batch", archive.Operation);
        Assert.Equal(new[] { "m2.1" }, archive.CommittedIds);
        var beforeSecondConflict = await board.GetBoardAsync();
        await AssertCodeAsync(() => board.RemoveTaskBatchAsync(new TaskBatchRemoveRequest { CommandId = "collide-ar-rm", RootTaskId = "m2", BatchSize = 1, ExpectedTaskIds = new List<string> { "m2.1" }, Reason = "same" }), "idempotency_conflict");
        var afterSecondConflict = await board.GetBoardAsync();
        Assert.Equal(beforeSecondConflict.TreeRev, afterSecondConflict.TreeRev);
        Assert.Equal(beforeSecondConflict.Outbox.Count, afterSecondConflict.Outbox.Count);
        Assert.True(afterSecondConflict.Nodes["m2.1"].ArchivedMarker);
        Assert.False(afterSecondConflict.Nodes["m2.1"].RemovedMarker);
        var secondChild = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m2.1")).GetAsync();
        Assert.True(secondChild.Archived);
        Assert.False(secondChild.Removed);

        var samePayload = new TaskBatchArchiveRequest { CommandId = "same-op", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m3.1" }, Reason = "same" };
        var first = await board.ArchiveTaskBatchAsync(samePayload);
        Assert.False(first.Replayed);
        Assert.Equal("archive_batch", first.Operation);
        Assert.Equal(new[] { "m3.1" }, first.CommittedIds);
        Assert.True(first.HasMore);
        Assert.Equal(2, first.ActiveRemaining);
        var beforeVariants = await board.GetBoardAsync();
        var nodeRev = (await board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = "m3", PageSize = 16 })).Nodes[0].NodeRev;
        var variants = new List<TaskBatchArchiveRequest>
        {
            new() { CommandId = "same-op", RootTaskId = "m3", BatchSize = 2, ExpectedTaskIds = new List<string> { "m3.1" }, Reason = "same" },
            new() { CommandId = "same-op", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m3.2" }, Reason = "same" },
            new() { CommandId = "same-op", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m3.1" }, Trigger = "auto", Reason = "same" },
            new() { CommandId = "same-op", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m3.1" }, Reason = "different" },
            new() { CommandId = "same-op", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m3.1" }, Reason = "same", ExpectedTreeRev = first.TreeRev },
            new() { CommandId = "same-op", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m3.1" }, Reason = "same", ExpectedNodeRev = nodeRev + 1 },
            new() { CommandId = "same-op", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m3.1" }, Reason = "same", ActorKind = "session", ActorSessionId = "other-actor" },
        };
        foreach (var variant in variants)
            await AssertCodeAsync(() => board.ArchiveTaskBatchAsync(variant), "idempotency_conflict");
        var afterVariants = await board.GetBoardAsync();
        Assert.Equal(beforeVariants.TreeRev, afterVariants.TreeRev);
        Assert.Equal(beforeVariants.Outbox.Count, afterVariants.Outbox.Count);
        Assert.True(afterVariants.Nodes["m3.1"].ArchivedMarker);
        Assert.False(afterVariants.Nodes["m3.1"].RemovedMarker);
        Assert.False(afterVariants.Nodes["m3.2"].ArchivedMarker);
        Assert.False(afterVariants.Nodes["m3.2"].RemovedMarker);

        var replayArchive = await board.ArchiveTaskBatchAsync(samePayload);
        Assert.True(replayArchive.Replayed);
        Assert.False(replayArchive.Replanned);
        Assert.Equal("archive_batch", replayArchive.Operation);
        Assert.Equal(first.CommittedIds, replayArchive.CommittedIds);
        Assert.Equal(first.TreeRev, replayArchive.TreeRev);
        Assert.Equal(first.HasMore, replayArchive.HasMore);
        Assert.Equal(first.ActiveRemaining, replayArchive.ActiveRemaining);
        var afterReplayArchive = await board.GetBoardAsync();
        Assert.Equal(afterVariants.TreeRev, afterReplayArchive.TreeRev);
        Assert.Equal(afterVariants.Outbox.Count, afterReplayArchive.Outbox.Count);

        var replayRemove = await board.RemoveTaskBatchAsync(new TaskBatchRemoveRequest { CommandId = "collide-rm-ar", RootTaskId = "m1", BatchSize = 1, ExpectedTaskIds = new List<string> { "m1.1" }, Reason = "same" });
        Assert.True(replayRemove.Replayed);
        Assert.Equal("remove_batch", replayRemove.Operation);
        Assert.Equal(remove.CommittedIds, replayRemove.CommittedIds);
        Assert.Equal(remove.TreeRev, replayRemove.TreeRev);
        Assert.Equal(remove.HasMore, replayRemove.HasMore);
        Assert.Equal(remove.ActiveRemaining, replayRemove.ActiveRemaining);
    }

    [Fact]
    public async Task Batch_replay_precedes_current_reference_precheck_and_replan_retry_uses_same_command()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rp-root1", Title = "Replay Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rp-c1", ParentId = "m1", Title = "Committed Child", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rp-c2", ParentId = "m1", Title = "Remaining Child", Kind = "impl" });
        var removePayload = new TaskBatchRemoveRequest { CommandId = "replay-ref", RootTaskId = "m1", BatchSize = 1, ExpectedTaskIds = new List<string> { "m1.1" }, Reason = "rr" };
        var removed = await board.RemoveTaskBatchAsync(removePayload);
        Assert.False(removed.Replayed);
        Assert.Equal(new[] { "m1.1" }, removed.CommittedIds);
        Assert.True(removed.HasMore);
        Assert.Equal(2, removed.ActiveRemaining);
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rp-root2", Title = "Referrer Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rp-referrer", ParentId = "m2", Title = "New Referrer", Kind = "impl", Blocked = true, WaitFor = new List<string> { "user" }, PreTask = new List<string> { "m1.2" } });
        var check = await board.PrecheckRemoveReferencesAsync(new TaskRemoveReferenceRequest { RootTaskId = "m1" });
        Assert.False(check.Safe);
        Assert.Contains(check.References, r => r.ReferrerTaskId == "m2.1" && r.TargetTaskId == "m1.2");
        var beforeReplay = await board.GetBoardAsync();
        var replayed = await board.RemoveTaskBatchAsync(removePayload);
        Assert.True(replayed.Replayed);
        Assert.Equal("remove_batch", replayed.Operation);
        Assert.Equal(removed.CommittedIds, replayed.CommittedIds);
        Assert.Equal(removed.TreeRev, replayed.TreeRev);
        Assert.Equal(removed.HasMore, replayed.HasMore);
        Assert.Equal(removed.ActiveRemaining, replayed.ActiveRemaining);
        var afterReplay = await board.GetBoardAsync();
        Assert.Equal(beforeReplay.TreeRev, afterReplay.TreeRev);
        Assert.Equal(beforeReplay.Outbox.Count, afterReplay.Outbox.Count);
        Assert.False(afterReplay.Nodes["m1.2"].RemovedMarker);
        await AssertCodeAsync(() => board.RemoveTaskBatchAsync(new TaskBatchRemoveRequest { CommandId = "fresh-rm-ref", RootTaskId = "m1", BatchSize = 1, ExpectedTaskIds = new List<string> { "m1.2" } }), "task_referenced");
        var afterFreshReject = await board.GetBoardAsync();
        Assert.Equal(beforeReplay.TreeRev, afterFreshReject.TreeRev);
        Assert.Equal(beforeReplay.Outbox.Count, afterFreshReject.Outbox.Count);
        Assert.False(afterFreshReject.Nodes["m1.2"].RemovedMarker);

        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rp-root3", Title = "Replan Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rp-c31", ParentId = "m3", Title = "Replan One", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rp-c32", ParentId = "m3", Title = "Replan Two", Kind = "impl" });
        var beforeReplan = await board.GetBoardAsync();
        var stale = await board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "replan-same", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m9.9" } });
        Assert.True(stale.Replanned);
        Assert.False(stale.Replayed);
        Assert.Empty(stale.CommittedIds);
        Assert.Equal(beforeReplan.TreeRev, stale.TreeRev);
        var retried = await board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "replan-same", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m3.1" } });
        Assert.False(retried.Replanned);
        Assert.False(retried.Replayed);
        Assert.Equal("archive_batch", retried.Operation);
        Assert.Equal(new[] { "m3.1" }, retried.CommittedIds);
        Assert.Equal(beforeReplan.TreeRev + 1, retried.TreeRev);
        var retriedReplay = await board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "replan-same", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m3.1" } });
        Assert.True(retriedReplay.Replayed);
        Assert.Equal(retried.CommittedIds, retriedReplay.CommittedIds);
        Assert.Equal(retried.TreeRev, retriedReplay.TreeRev);
        var afterRetry = await board.GetBoardAsync();
        await AssertCodeAsync(() => board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest { CommandId = "replan-same", RootTaskId = "m3", BatchSize = 1, ExpectedTaskIds = new List<string> { "m3.2" } }), "idempotency_conflict");
        var afterRetryConflict = await board.GetBoardAsync();
        Assert.Equal(afterRetry.TreeRev, afterRetryConflict.TreeRev);
        Assert.Equal(afterRetry.Outbox.Count, afterRetryConflict.Outbox.Count);
        Assert.True(afterRetryConflict.Nodes["m3.1"].ArchivedMarker);
        Assert.False(afterRetryConflict.Nodes["m3.2"].ArchivedMarker);
    }
}
