using System.Text.Json;
using DshMossTeam.Platform;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class BoardTaskLifecycleTests
{
    private static readonly Lazy<HashSet<string>> RegisteredTypes = new(() =>
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "contracts", "events", "v1", "registry.json"))) dir = dir.Parent;
        if (dir is null) throw new InvalidOperationException("contracts/events/v1/registry.json not found");
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(dir.FullName, "contracts", "events", "v1", "registry.json")));
        return doc.RootElement.GetProperty("events").EnumerateArray().Where(e => e.GetProperty("writable").GetBoolean()).Select(e => e.GetProperty("type").GetString()!).ToHashSet(StringComparer.Ordinal);
    });

    private static async Task<(HostHandle Host, IBoardGrain Board)> StartAsync(TestWorkspace ws)
    {
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        return (host, host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1")));
    }

    private static ITaskGrain TaskOf(HostHandle host, string taskId) => host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", taskId));

    private static async Task<BoardTaskCommandException> AssertCodeAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected '{code}' but command succeeded");
        var found = BoardTaskErrors.Find(caught);
        Assert.True(found is not null, $"expected board task code '{code}', got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, found!.Code);
        return found;
    }

    private static void AssertEnvelopes(IEnumerable<OutboxEnvelope> envelopes)
    {
        foreach (var e in envelopes)
        {
            Assert.Equal(1, e.TypeVersion);
            Assert.Equal(e.PayloadHash, OutboxCanonicalizer.PayloadHash(e.PayloadJson));
            Assert.True(OutboxCanonicalizer.EnvelopeBytes(e) <= BoardTaskOutboxLimits.MaxEnvelopeBytes);
            Assert.True(RegisteredTypes.Value.Contains(e.EventType), $"event {e.EventType} not in registry");
            BoardTaskEventCatalog.ValidatePayload(e.EventType, e.PayloadJson);
            using var doc = JsonDocument.Parse(e.PayloadJson);
            Assert.Equal(JsonValueKind.Object, doc.RootElement.ValueKind);
            Assert.Contains(e.ActorKind, new[] { "system", "session", "user" });
            Assert.False(string.IsNullOrEmpty(e.ActorSessionId));
        }
    }

    [Fact]
    public async Task Lifecycle_start_progress_submit_accept_two_branches_events_and_idempotency()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "lc-root", Title = "Lifecycle Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "lc-child", ParentId = "m1", Title = "Lifecycle Child", Kind = "impl", Agent = "dev-1" });
        var task = TaskOf(host, "m1.1");
        var started = await task.StartTaskAsync(new TaskStartRequest { CommandId = "lc-start", TaskId = "m1.1", ExpectedRev = 1, ProgressPreview = "starting work", TextRef = "refs/start.md" });
        Assert.Equal("inprocess", started.Status);
        Assert.Equal("development", started.Stage);
        Assert.Equal(2, started.Rev);
        Assert.Equal(new[] { "task.started" }, started.EventTypes);
        var state = await task.GetAsync();
        Assert.Equal("inprocess", state.Status);
        Assert.Equal("starting work", state.ProgressPreview);
        Assert.Equal("refs/start.md", state.ProgressRef);
        AssertEnvelopes(state.Outbox);
        var startedEnvelope = state.Outbox[^1];
        Assert.Equal("task.started", startedEnvelope.EventType);
        using (var p = JsonDocument.Parse(startedEnvelope.PayloadJson))
        {
            Assert.Equal("m1.1", p.RootElement.GetProperty("taskId").GetString());
            Assert.Equal("inprocess", p.RootElement.GetProperty("status").GetString());
            Assert.Equal("development", p.RootElement.GetProperty("stage").GetString());
            Assert.Equal("starting work", p.RootElement.GetProperty("progressPreview").GetString());
            Assert.Equal("refs/start.md", p.RootElement.GetProperty("textRef").GetString());
        }
        var progressed = await task.ProgressTaskAsync(new TaskProgressRequest { CommandId = "lc-progress", TaskId = "m1.1", ExpectedRev = 2, ProgressPreview = "half done", TextRef = "refs/half.md" });
        Assert.Equal(3, progressed.Rev);
        Assert.Equal(new[] { "task.progressed" }, progressed.EventTypes);
        var submitted = await task.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "lc-submit", TaskId = "m1.1", ExpectedRev = 3, CommentPreview = "ready for review", TextRef = "refs/submit.md" });
        Assert.Equal("todo", submitted.Status);
        Assert.Equal("review", submitted.Stage);
        Assert.Equal(4, submitted.Rev);
        Assert.Equal(new[] { "task.stage.changed" }, submitted.EventTypes);
        state = await task.GetAsync();
        Assert.Null(state.Agent);
        AssertEnvelopes(state.Outbox);
        using (var p = JsonDocument.Parse(state.Outbox[^1].PayloadJson))
        {
            Assert.Equal("development", p.RootElement.GetProperty("fromStage").GetString());
            Assert.Equal("review", p.RootElement.GetProperty("toStage").GetString());
            Assert.Equal("imp", p.RootElement.GetProperty("flow").GetString());
            Assert.Equal("reviewer", p.RootElement.GetProperty("reviewRole").GetString());
        }
        var acceptedAsSubmit = await task.AcceptTaskAsync(new TaskAcceptRequest { CommandId = "lc-accept-review", TaskId = "m1.1", ExpectedRev = 4, CommentPreview = "verified" });
        Assert.True(acceptedAsSubmit.AliasedToSubmit);
        Assert.Equal("completed", acceptedAsSubmit.Status);
        Assert.Equal("review", acceptedAsSubmit.Stage);
        Assert.Equal(5, acceptedAsSubmit.Rev);
        Assert.Equal(new[] { "task.submitted" }, acceptedAsSubmit.EventTypes);
        state = await task.GetAsync();
        Assert.True(state.DoneAtMs > 0);
        var outboxCountBeforeSign = state.Outbox.Count;
        var generationBeforeSign = state.OutboxGeneration;
        var signed = await task.AcceptTaskAsync(new TaskAcceptRequest { CommandId = "lc-sign", TaskId = "m1.1", ExpectedRev = 5, Verdict = "approved", CommentPreview = "ship it", TextRef = "refs/review.md", ActorKind = "session", ActorSessionId = "reviewer-sess", ActorMemberId = "reviewer-1" });
        Assert.True(signed.Signed);
        Assert.Equal(5, signed.Rev);
        Assert.Equal("completed", signed.Status);
        Assert.Equal(new[] { "task.reviewed" }, signed.EventTypes);
        state = await task.GetAsync();
        Assert.Equal(5, state.Rev);
        Assert.Equal(outboxCountBeforeSign + 1, state.Outbox.Count);
        Assert.Equal(generationBeforeSign + 1, state.OutboxGeneration);
        Assert.Equal("task.reviewed", state.Outbox[^1].EventType);
        AssertEnvelopes(state.Outbox);
        using (var p = JsonDocument.Parse(state.Outbox[^1].PayloadJson))
        {
            Assert.Equal("approved", p.RootElement.GetProperty("verdict").GetString());
            Assert.Equal("review", p.RootElement.GetProperty("fromStage").GetString());
            Assert.Equal("review", p.RootElement.GetProperty("toStage").GetString());
        }
        var replay = await task.AcceptTaskAsync(new TaskAcceptRequest { CommandId = "lc-sign", TaskId = "m1.1", ExpectedRev = 5, Verdict = "approved", CommentPreview = "ship it", TextRef = "refs/review.md", ActorKind = "session", ActorSessionId = "reviewer-sess", ActorMemberId = "reviewer-1" });
        Assert.True(replay.Replayed);
        Assert.Equal(5, replay.Rev);
        Assert.True(replay.Signed);
        Assert.Equal("task.reviewed", Assert.Single(replay.EventTypes));
        var afterReplay = await task.GetAsync();
        Assert.Equal(state.Outbox.Count, afterReplay.Outbox.Count);
        Assert.Equal(state.OutboxGeneration, afterReplay.OutboxGeneration);
        await AssertCodeAsync(() => task.StartTaskAsync(new TaskStartRequest { CommandId = "lc-start-again", TaskId = "m1.1" }), "invalid_transition");
        await AssertCodeAsync(() => task.ProgressTaskAsync(new TaskProgressRequest { CommandId = "lc-prog-back", TaskId = "m1.1", Status = "todo" }), "invalid_transition");
        await AssertCodeAsync(() => task.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "lc-submit-again", TaskId = "m1.1" }), "invalid_transition");
    }

    [Fact]
    public async Task Lifecycle_accept_signature_self_accept_rejected_and_reopen_clears_fields_keeps_history()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "r-root", Title = "Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "r-child", ParentId = "m1", Title = "Child", Kind = "impl", Agent = "rev-self", DelayedUntilMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 60000 });
        var task = TaskOf(host, "m1.1");
        await task.StartTaskAsync(new TaskStartRequest { CommandId = "r-start", TaskId = "m1.1" });
        await task.ProgressTaskAsync(new TaskProgressRequest { CommandId = "r-progress", TaskId = "m1.1", ProgressPreview = "progress" });
        var changed = await task.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "r-change", TaskId = "m1.1", ExpectedRev = 3, Blocked = true, WaitFor = new List<string> { "leader" }, BlockReason = "waiting", PreTask = new List<string> { "m1" }, Agent = "agent-between" });
        Assert.Equal(4, changed.Rev);
        await task.ReopenTaskAsync(new TaskReopenRequest { CommandId = "r-reopen", TaskId = "m1.1", ExpectedRev = 4, Reason = "redo implementation" });
        var reopened = await task.GetAsync();
        Assert.Equal("todo", reopened.Status);
        Assert.Equal("development", reopened.Stage);
        Assert.Equal(5, reopened.Rev);
        Assert.Null(reopened.Agent);
        Assert.Null(reopened.OwnerMemberId);
        Assert.Null(reopened.OwnerSessionId);
        Assert.False(reopened.Blocked);
        Assert.Null(reopened.BlockReason);
        Assert.Null(reopened.BlockedBy);
        Assert.Empty(reopened.WaitFor);
        Assert.Empty(reopened.PreTask);
        Assert.Null(reopened.DelayedUntilMs);
        Assert.Null(reopened.ProgressPreview);
        Assert.Null(reopened.ProgressRef);
        Assert.Null(reopened.DoneAtMs);
        Assert.Equal("redo implementation", reopened.ReopenReason);
        Assert.True(reopened.ReopenedAtMs > 0);
        Assert.Contains(reopened.Outbox, e => e.EventType == "task.created");
        Assert.Contains(reopened.Outbox, e => e.EventType == "task.started");
        Assert.Contains(reopened.Outbox, e => e.EventType == "task.progressed");
        Assert.Equal("task.reopened", reopened.Outbox[^1].EventType);
        AssertEnvelopes(reopened.Outbox);
        using (var p = JsonDocument.Parse(reopened.Outbox[^1].PayloadJson))
        {
            Assert.Equal("redo implementation", p.RootElement.GetProperty("reason").GetString());
            Assert.Equal("development", p.RootElement.GetProperty("toStage").GetString());
        }
        await AssertCodeAsync(() => task.ReopenTaskAsync(new TaskReopenRequest { CommandId = "r-reopen-empty", TaskId = "m1.1", Reason = "  " }), "reason_required");
        await task.StartTaskAsync(new TaskStartRequest { CommandId = "self-start", TaskId = "m1.1" });
        await task.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "self-submit", TaskId = "m1.1" });
        await task.AcceptTaskAsync(new TaskAcceptRequest { CommandId = "self-complete", TaskId = "m1.1", ActorKind = "session", ActorSessionId = "sess-self", ActorMemberId = "rev-self" });
        var completed = await task.GetAsync();
        Assert.Equal("completed", completed.Status);
        Assert.True(completed.Rev > 5);
        await task.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "self-agent", TaskId = "m1.1", Agent = "rev-self" });
        await AssertCodeAsync(() => task.AcceptTaskAsync(new TaskAcceptRequest { CommandId = "self-sign", TaskId = "m1.1", ActorKind = "session", ActorSessionId = "sess-self", ActorMemberId = "rev-self" }), "self-accept");
    }

    [Fact]
    public async Task Lifecycle_container_coverage_and_subtree_review_are_enforced()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c-root", Title = "Container Root", Kind = "scenario", Flow = "common" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c-child", ParentId = "m1", Title = "Child Work", Kind = "impl" });
        var root = TaskOf(host, "m1");
        await root.StartTaskAsync(new TaskStartRequest { CommandId = "c-start", TaskId = "m1" });
        await AssertCodeAsync(() => root.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "c-submit-missing", TaskId = "m1", ConfirmCoverage = false, CoverageNote = "checked" }), "coverage_unconfirmed");
        await AssertCodeAsync(() => root.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "c-submit-note", TaskId = "m1", ConfirmCoverage = true, CoverageNote = "  " }), "coverage_note_required");
        var completed = await root.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "c-submit", TaskId = "m1", ConfirmCoverage = true, CoverageNote = "children checked", CommentPreview = "container done" });
        Assert.Equal("completed", completed.Status);
        Assert.Equal("container", completed.Stage);
        Assert.Equal(new[] { "task.submitted" }, completed.EventTypes);
        Assert.Equal("children checked", completed.CoverageNote);
        Assert.NotNull(completed.SubtreeReview);
        Assert.Equal(1, completed.SubtreeReview!.ChildCount);
        Assert.Equal(new[] { "m1.1" }, completed.SubtreeReview.ChildIds);
        Assert.Equal(1, completed.SubtreeReview.UnclosedCount);
        var state = await root.GetAsync();
        Assert.Equal("completed", state.Status);
        Assert.True(state.DoneAtMs > 0);
        AssertEnvelopes(state.Outbox);
        await AssertCodeAsync(() => root.StartTaskAsync(new TaskStartRequest { CommandId = "c-start-again", TaskId = "m1" }), "invalid_transition");
    }

    [Fact]
    public async Task Lifecycle_change_emits_registered_specific_events_and_respects_cas_idempotency()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ch-root", Title = "Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ch-child", ParentId = "m1", Title = "Child", Kind = "impl" });
        var task = TaskOf(host, "m1.1");
        var due = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 120000;
        var change = new TaskFieldPatchRequest
        {
            CommandId = "ch-1", TaskId = "m1.1", ExpectedRev = 1, Title = "Changed", Brief = "new brief", Outcome = "outcome text", Agent = "agent-a", DelayedUntilMs = due,
            Blocked = true, WaitFor = new List<string> { "leader", "user" }, BlockReason = "needs input", Refs = new List<string> { "r/1" }, Mailbox = true,
        };
        var changed = await task.ChangeTaskAsync(change);
        Assert.Equal(2, changed.Rev);
        Assert.Contains("task.field.changed", changed.EventTypes);
        Assert.Contains("task.agent.assigned", changed.EventTypes);
        Assert.Contains("task.delay.set", changed.EventTypes);
        Assert.Contains("task.blocked", changed.EventTypes);
        var state = await task.GetAsync();
        Assert.Equal("outcome text", state.Outcome);
        Assert.Equal("agent-a", state.Agent);
        Assert.Equal(due, state.DelayedUntilMs);
        Assert.True(state.Blocked);
        AssertEnvelopes(state.Outbox);
        var outboxCount = state.Outbox.Count;
        var replay = await task.ChangeTaskAsync(change);
        Assert.True(replay.Replayed);
        Assert.Equal(2, replay.Rev);
        Assert.Equal(outboxCount, (await task.GetAsync()).Outbox.Count);
        await AssertCodeAsync(() => task.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "ch-1", TaskId = "m1.1", ExpectedRev = 1, Title = "Different" }), "idempotency_conflict");
        await AssertCodeAsync(() => task.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "ch-stale", TaskId = "m1.1", ExpectedRev = 1, Title = "Stale" }), "rev_conflict");
        var cleared = await task.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "ch-clear", TaskId = "m1.1", ExpectedRev = 2, ClearDelayedUntil = true, Agent = "", Blocked = false, Outcome = "" });
        Assert.Equal(3, cleared.Rev);
        Assert.Contains("task.delay.cleared", cleared.EventTypes);
        Assert.Contains("task.agent.unassigned", cleared.EventTypes);
        Assert.Contains("task.unblocked", cleared.EventTypes);
        var afterClear = await task.GetAsync();
        Assert.Null(afterClear.Agent);
        Assert.Null(afterClear.DelayedUntilMs);
        Assert.False(afterClear.Blocked);
        Assert.Equal("", afterClear.Outcome);
        AssertEnvelopes(afterClear.Outbox);
    }

    [Fact]
    public async Task Lifecycle_stage_to_and_arrange_transitions_and_directory_failure_zero_state()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "st-root", Title = "Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "st-child", ParentId = "m1", Title = "Child", Kind = "impl", Agent = "dev-a" });
        var task = TaskOf(host, "m1.1");
        var before = await task.GetAsync();
        OutboxDirectoryTestHooks.BeforeEnsure = (_, _) => throw new InvalidOperationException("injected directory failure");
        try
        {
            await AssertCodeAsync(() => task.StartTaskAsync(new TaskStartRequest { CommandId = "st-start-fail", TaskId = "m1.1" }), "directory_unavailable");
            var afterFail = await task.GetAsync();
            Assert.Equal(before.Rev, afterFail.Rev);
            Assert.Equal(before.Status, afterFail.Status);
            Assert.Equal(before.Outbox.Count, afterFail.Outbox.Count);
            Assert.Equal(before.OutboxGeneration, afterFail.OutboxGeneration);
            Assert.False(afterFail.CommandResults.ContainsKey("st-start-fail"));
        }
        finally { OutboxDirectoryTestHooks.BeforeEnsure = null; }
        await task.StartTaskAsync(new TaskStartRequest { CommandId = "st-start", TaskId = "m1.1" });
        await AssertCodeAsync(() => task.StageToTaskAsync(new TaskStageToRequest { CommandId = "st-no-reason", TaskId = "m1.1", Stage = "review" }), "reason_required");
        await AssertCodeAsync(() => task.StageToTaskAsync(new TaskStageToRequest { CommandId = "st-bad-stage", TaskId = "m1.1", Stage = "delivery", Reason = "bad" }), "invalid_stage");
        var moved = await task.StageToTaskAsync(new TaskStageToRequest { CommandId = "st-stage", TaskId = "m1.1", ExpectedRev = 2, Stage = "review", Reason = "move to review" });
        Assert.Equal("review", moved.Stage);
        Assert.Equal("todo", moved.Status);
        Assert.Equal(3, moved.Rev);
        Assert.Equal(new[] { "task.stage.changed" }, moved.EventTypes);
        var state = await task.GetAsync();
        Assert.Null(state.Agent);
        var arranged = await task.ArrangeTaskAsync(new TaskArrangeRequest { CommandId = "st-arrange", TaskId = "m1.1", ExpectedRev = 3, Agent = "dev-b" });
        Assert.Equal("inprocess", arranged.Status);
        Assert.Equal("agent:dev-b", arranged.WakeHint);
        Assert.Equal(new[] { "task.agent.assigned" }, arranged.EventTypes);
        Assert.Equal("dev-b", (await task.GetAsync()).Agent);
        var unarranged = await task.ArrangeTaskAsync(new TaskArrangeRequest { CommandId = "st-unarrange", TaskId = "m1.1", ExpectedRev = 4, Agent = "" });
        Assert.Null(unarranged.WakeHint);
        Assert.Equal(new[] { "task.agent.unassigned" }, unarranged.EventTypes);
        Assert.Null((await task.GetAsync()).Agent);
        AssertEnvelopes((await task.GetAsync()).Outbox);
    }

    [Fact]
    public async Task Progress_rejects_completed_and_todo_jumps_archived_is_readonly_and_legacy_receipt_golden_matches()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "pg-root", Title = "Progress Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "pg-child", ParentId = "m1", Title = "Progress Child", Kind = "impl", OwnerMemberId = "owner-x" });
        var child = TaskOf(host, "m1.1");
        var root = TaskOf(host, "m1");
        var childBefore = await child.GetAsync();
        await AssertCodeAsync(() => child.ProgressTaskAsync(new TaskProgressRequest { CommandId = "pg-completed", TaskId = "m1.1", Status = "completed" }), "invalid_transition");
        await AssertCodeAsync(() => child.ProgressTaskAsync(new TaskProgressRequest { CommandId = "pg-todo", TaskId = "m1.1", Status = "todo" }), "invalid_transition");
        var childAfter = await child.GetAsync();
        Assert.Equal(childBefore.Rev, childAfter.Rev);
        Assert.Equal(childBefore.Status, childAfter.Status);
        Assert.Equal(childBefore.Outbox.Count, childAfter.Outbox.Count);
        Assert.Equal(childBefore.OutboxGeneration, childAfter.OutboxGeneration);
        Assert.Null(childAfter.DoneAtMs);
        var rootBefore = await root.GetAsync();
        await AssertCodeAsync(() => root.ProgressTaskAsync(new TaskProgressRequest { CommandId = "pg-container-completed", TaskId = "m1", Status = "completed" }), "invalid_transition");
        await AssertCodeAsync(() => root.ProgressTaskAsync(new TaskProgressRequest { CommandId = "pg-container-todo", TaskId = "m1", Status = "todo" }), "invalid_transition");
        var rootAfter = await root.GetAsync();
        Assert.Equal(rootBefore.Rev, rootAfter.Rev);
        Assert.Equal(rootBefore.Outbox.Count, rootAfter.Outbox.Count);
        Assert.Null(rootAfter.DoneAtMs);
        Assert.Null(rootAfter.Outbox.FirstOrDefault(e => e.EventType == "task.submitted"));
        await board.ArchiveTaskAsync(new TaskArchiveRequest { CommandId = "pg-archive", TaskId = "m1", Trigger = "user", Reason = "freeze" });
        var archivedChild = await child.GetAsync();
        Assert.True(archivedChild.Archived);
        var archivedOutbox = archivedChild.Outbox.Count;
        var archivedGen = archivedChild.OutboxGeneration;
        await AssertCodeAsync(() => child.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "pg-arch-title", TaskId = "m1.1", Title = "Changed While Archived" }), "task_archived");
        await AssertCodeAsync(() => child.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "pg-arch-empty", TaskId = "m1.1" }), "task_archived");
        await AssertCodeAsync(() => child.ArrangeTaskAsync(new TaskArrangeRequest { CommandId = "pg-arch-arrange", TaskId = "m1.1", Agent = "dev-x" }), "task_archived");
        var afterArchived = await child.GetAsync();
        Assert.Equal("Progress Child", afterArchived.Title);
        Assert.Equal(archivedChild.Rev, afterArchived.Rev);
        Assert.Equal(archivedOutbox, afterArchived.Outbox.Count);
        Assert.Equal(archivedGen, afterArchived.OutboxGeneration);
        var goldenDir = new DirectoryInfo(AppContext.BaseDirectory);
        while (goldenDir is not null && !File.Exists(Path.Combine(goldenDir.FullName, "contracts", "fixtures", "golden", "tools", "write-receipt-core.expected.json"))) goldenDir = goldenDir.Parent;
        Assert.NotNull(goldenDir);
        using var golden = JsonDocument.Parse(File.ReadAllText(Path.Combine(goldenDir!.FullName, "contracts", "fixtures", "golden", "tools", "write-receipt-core.expected.json")));
        Assert.Equal(LegacyWriteReceiptCore.Tools, golden.RootElement.GetProperty("tools").EnumerateArray().Select(e => e.GetString()!).ToArray());
        var required = golden.RootElement.GetProperty("requiredReceiptCore");
        var sampled = new TaskLifecycleResult { TaskId = "m1.1", Rev = 3, Status = "inprocess", Replayed = false };
        var receipt = LegacyWriteReceiptCore.FromTaskLifecycle("pg-start", sampled);
        var json = JsonSerializer.Serialize(receipt, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
        using var receiptDoc = JsonDocument.Parse(json);
        Assert.Equal(required.EnumerateObject().Select(p => p.Name).OrderBy(x => x, StringComparer.Ordinal).ToArray(), receiptDoc.RootElement.EnumerateObject().Select(p => p.Name).OrderBy(x => x, StringComparer.Ordinal).ToArray());
        Assert.True(receiptDoc.RootElement.GetProperty("ok").GetBoolean());
        Assert.Equal("pg-start", receiptDoc.RootElement.GetProperty("commandId").GetString());
        Assert.Equal("m1.1", receiptDoc.RootElement.GetProperty("changedIds")[0].GetString());
        Assert.Equal("inprocess", receiptDoc.RootElement.GetProperty("status").GetString());
        Assert.Equal(3, receiptDoc.RootElement.GetProperty("rev").GetInt64());
        Assert.False(receiptDoc.RootElement.GetProperty("idempotent").GetBoolean());
        var boardReceipt = LegacyWriteReceiptCore.FromBoardLifecycle("pg-archive", new BoardLifecycleResult { TaskId = "m1", TreeRev = 5, Replayed = true, AffectedTaskIds = new List<string> { "m1", "m1.1" } });
        Assert.Equal(new[] { "m1", "m1.1" }, boardReceipt.ChangedIds);
        Assert.True(boardReceipt.Idempotent);
    }

    [Fact]
    public async Task Accept_container_coverage_replay_flags_and_stage_to_clears_owner_member()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ac-root", Title = "Accept Root", Kind = "scenario", Flow = "common" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ac-child", ParentId = "m1", Title = "Accept Child", Kind = "impl", OwnerMemberId = "owner-x" });
        var root = TaskOf(host, "m1");
        var child = TaskOf(host, "m1.1");
        await root.StartTaskAsync(new TaskStartRequest { CommandId = "ac-start", TaskId = "m1" });
        await AssertCodeAsync(() => root.AcceptTaskAsync(new TaskAcceptRequest { CommandId = "ac-no-coverage", TaskId = "m1" }), "coverage_unconfirmed");
        var acceptRequest = new TaskAcceptRequest { CommandId = "ac-complete", TaskId = "m1", ExpectedRev = 2, ConfirmCoverage = true, CoverageNote = "covered by child", CommentPreview = "done" };
        var completed = await root.AcceptTaskAsync(acceptRequest);
        Assert.True(completed.AliasedToSubmit);
        Assert.Equal("completed", completed.Status);
        Assert.Equal("covered by child", completed.CoverageNote);
        Assert.NotNull(completed.SubtreeReview);
        Assert.Equal(1, completed.SubtreeReview!.ChildCount);
        var replay = await root.AcceptTaskAsync(acceptRequest);
        Assert.True(replay.Replayed);
        Assert.Equal("completed", replay.Status);
        Assert.True(replay.AliasedToSubmit);
        Assert.NotNull(replay.SubtreeReview);
        Assert.Equal("covered by child", replay.CoverageNote);
        Assert.Equal("task.submitted", Assert.Single(replay.EventTypes));
        await child.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "ac-owner", TaskId = "m1.1", OwnerMemberId = "owner-y", OwnerSessionId = "sess-owner" });
        var staged = await child.StageToTaskAsync(new TaskStageToRequest { CommandId = "ac-stage", TaskId = "m1.1", Stage = "review", Reason = "position" });
        Assert.Equal("review", staged.Stage);
        var childState = await child.GetAsync();
        Assert.Null(childState.Agent);
        Assert.Null(childState.OwnerMemberId);
        Assert.Null(childState.OwnerSessionId);
    }

    [Fact]
    public async Task Board_lifecycle_archive_restore_remove_reference_guard_purge_and_maintain()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        var initBad = await AssertCodeAsync(() => board.BoardInitAsync(new BoardInitRequest { CommandId = "bi-bad", TakeOver = true, Confirm = "no", Reason = "x" }), "takeover_confirm_required");
        Assert.Equal("takeover_confirm_required", initBad.Code);
        var init = await board.BoardInitAsync(new BoardInitRequest { CommandId = "bi-1", TakeOver = false });
        Assert.Equal("board_init", init.Operation);
        Assert.False(init.Replayed);
        var initReplay = await board.BoardInitAsync(new BoardInitRequest { CommandId = "bi-1", TakeOver = false });
        Assert.True(initReplay.Replayed);
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bl-root1", Title = "Root One", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bl-root2", Title = "Root Two", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bl-child2", ParentId = "m2", Title = "Child Two", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bl-child1", ParentId = "m1", Title = "Child One", Kind = "impl", Blocked = true, WaitFor = new List<string> { "user" }, PreTask = new List<string> { "m2.1" } });
        Assert.Contains("m2.1", (await TaskOf(host, "m1.1").GetAsync()).PreTask);
        var maintain = await board.BoardMaintainAsync(new BoardMaintainRequest { DryRun = true });
        Assert.Equal("board_maintain", maintain.Operation);
        Assert.True(maintain.DryRun);
        Assert.Empty(maintain.Inconsistencies);
        await AssertCodeAsync(() => board.RemoveTaskAsync(new TaskRemoveRequest { CommandId = "bl-remove-ref", TaskId = "m2.1" }), "task_referenced");
        var archived = await board.ArchiveTaskAsync(new TaskArchiveRequest { CommandId = "bl-archive", TaskId = "m2", Trigger = "user", Reason = "old root" });
        Assert.Equal("archive", archived.Operation);
        Assert.Equal(2, archived.Count);
        Assert.Equal(new[] { "m2", "m2.1" }, archived.AffectedTaskIds.OrderBy(x => x, StringComparer.Ordinal).ToArray());
        var boardState = await board.GetBoardAsync();
        Assert.True(boardState.Nodes["m2"].ArchivedMarker);
        Assert.True(boardState.Nodes["m2.1"].ArchivedMarker);
        var task2 = await TaskOf(host, "m2").GetAsync();
        var task21 = await TaskOf(host, "m2.1").GetAsync();
        Assert.True(task2.Archived);
        Assert.True(task21.Archived);
        Assert.Contains(task2.Outbox, e => e.EventType == "task.archived");
        Assert.Contains(task21.Outbox, e => e.EventType == "task.archived");
        AssertEnvelopes(task2.Outbox);
        AssertEnvelopes(task21.Outbox);
        await AssertCodeAsync(() => board.ArchiveTaskAsync(new TaskArchiveRequest { CommandId = "bl-archive-again", TaskId = "m2", Trigger = "user" }), "task_archived");
        var restored = await board.RestoreTaskAsync(new TaskRestoreRequest { CommandId = "bl-unarchive", TaskId = "m2", Reason = "back" });
        Assert.Equal("restore", restored.Operation);
        Assert.Equal(2, restored.Count);
        task2 = await TaskOf(host, "m2").GetAsync();
        task21 = await TaskOf(host, "m2.1").GetAsync();
        Assert.False(task2.Archived);
        Assert.False(task21.Archived);
        Assert.Contains(task2.Outbox, e => e.EventType == "task.unarchived");
        await TaskOf(host, "m1.1").ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "bl-clear-ref", TaskId = "m1.1", Blocked = false });
        var removed = await board.RemoveTaskAsync(new TaskRemoveRequest { CommandId = "bl-remove", TaskId = "m2", Reason = "cleanup" });
        Assert.Equal("remove", removed.Operation);
        Assert.Equal(2, removed.Count);
        task2 = await TaskOf(host, "m2").GetAsync();
        task21 = await TaskOf(host, "m2.1").GetAsync();
        Assert.True(task2.Removed);
        Assert.True(task21.Removed);
        Assert.Contains(task2.Outbox, e => e.EventType == "task.removed");
        Assert.Contains(task21.Outbox, e => e.EventType == "task.removed");
        AssertEnvelopes(task2.Outbox);
        var tree = await board.GetTreeSkeletonAsync(new TreeQuery { Depth = 4, Limit = 100 });
        Assert.DoesNotContain(tree.Nodes, n => n.TaskId is "m2" or "m2.1");
        var restoredRemoved = await board.RestoreTaskAsync(new TaskRestoreRequest { CommandId = "bl-restore-removed", TaskId = "m2", Reason = "oops" });
        Assert.Equal("restore", restoredRemoved.Operation);
        task2 = await TaskOf(host, "m2").GetAsync();
        task21 = await TaskOf(host, "m2.1").GetAsync();
        Assert.False(task2.Removed);
        Assert.False(task21.Removed);
        Assert.Contains(task2.Outbox, e => e.EventType == "task.restored");
        await board.RemoveTaskAsync(new TaskRemoveRequest { CommandId = "bl-remove-2", TaskId = "m2", Reason = "cleanup again" });
        await AssertCodeAsync(() => board.PurgeTaskAsync(new TaskPurgeRequest { CommandId = "bl-purge-parent", TaskId = "m2" }), "not_leaf");
        var purgedChild = await board.PurgeTaskAsync(new TaskPurgeRequest { CommandId = "bl-purge-child", TaskId = "m2.1" });
        Assert.Equal("purge", purgedChild.Operation);
        Assert.Equal(1, purgedChild.Count);
        var purgedParent = await board.PurgeTaskAsync(new TaskPurgeRequest { CommandId = "bl-purge-root", TaskId = "m2" });
        Assert.Equal(1, purgedParent.Count);
        var final = await board.GetBoardAsync();
        Assert.DoesNotContain("m2", final.Nodes.Keys);
        Assert.DoesNotContain("m2.1", final.Nodes.Keys);
        Assert.Equal(new[] { "m1" }, final.RootIds);
        Assert.True((await TaskOf(host, "m2").GetAsync()).Removed);
    }

    [Fact]
    public async Task L1_scenario_flow_development_to_delivery_and_user_only_completion()
    {
        using var ws = new TestWorkspace();
        var (host, board) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "sc-root", Title = "L1 Scenario", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "sc-child", ParentId = "m1", Title = "Child impl", Kind = "impl", Flow = "imp" });
        var root = TaskOf(host, "m1");
        var state = await root.GetAsync();
        Assert.Equal("scenario", state.Flow);
        Assert.Equal("development", state.Stage);
        Assert.Equal("kind", state.FlowSource);
        await AssertCodeAsync(() => root.CompleteTaskAsync(new TaskSubmitRequest { CommandId = "sc-user-early", TaskId = "m1", ActorKind = "user", ActorSessionId = "owner-1" }), "invalid_transition");

        var toDelivery = await root.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "sc-submit", TaskId = "m1", CommentPreview = "dev done", ActorKind = "session", ActorSessionId = "sess-lead", ActorMemberId = "lead" });
        Assert.Equal("delivery", toDelivery.Stage);
        Assert.Equal("todo", toDelivery.Status);
        state = await root.GetAsync();
        Assert.Null(state.Agent);
        Assert.Null(state.OwnerSessionId);
        Assert.Null(state.OwnerMemberId);
        Assert.Null(state.DoneAtMs);
        AssertEnvelopes(state.Outbox);
        var stageEnv = state.Outbox[^1];
        Assert.Equal("task.stage.changed", stageEnv.EventType);
        Assert.Equal("session", stageEnv.ActorKind);
        using (var payload = JsonDocument.Parse(stageEnv.PayloadJson))
        {
            Assert.Equal("development", payload.RootElement.GetProperty("fromStage").GetString());
            Assert.Equal("delivery", payload.RootElement.GetProperty("toStage").GetString());
            Assert.Equal("scenario", payload.RootElement.GetProperty("flow").GetString());
            Assert.Equal("user", payload.RootElement.GetProperty("reviewRole").GetString());
        }

        var revBefore = state.Rev;
        var outboxBefore = state.Outbox.Count;
        await AssertCodeAsync(() => root.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "sc-denied-submit", TaskId = "m1", ActorKind = "session", ActorSessionId = "sess-lead", ActorMemberId = "lead" }), "user_completion_required");
        await AssertCodeAsync(() => root.CompleteTaskAsync(new TaskSubmitRequest { CommandId = "sc-denied-complete", TaskId = "m1", ActorKind = "session", ActorSessionId = "sess-lead", ActorMemberId = "lead" }), "user_completion_required");
        await AssertCodeAsync(() => root.AcceptTaskAsync(new TaskAcceptRequest { CommandId = "sc-denied-accept", TaskId = "m1", ActorKind = "session", ActorSessionId = "sess-lead" }), "user_completion_required");
        state = await root.GetAsync();
        Assert.Equal(revBefore, state.Rev);
        Assert.Equal(outboxBefore, state.Outbox.Count);
        Assert.Equal("todo", state.Status);
        Assert.Equal("delivery", state.Stage);

        await root.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "sc-block", TaskId = "m1", Blocked = true, BlockReason = "waiting", WaitFor = new List<string> { "user" } });
        await AssertCodeAsync(() => root.CompleteTaskAsync(new TaskSubmitRequest { CommandId = "sc-blocked-complete", TaskId = "m1", ActorKind = "user", ActorSessionId = "owner-1" }), "task_blocked");
        await root.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "sc-unblock", TaskId = "m1", Blocked = false });
        var deliveryState = await root.GetAsync();

        var request = new TaskSubmitRequest { CommandId = "sc-complete", TaskId = "m1", ExpectedRev = deliveryState.Rev, CommentPreview = "交付验收通过", ActorKind = "user", ActorSessionId = "owner-session-1" };
        var completed = await root.CompleteTaskAsync(request);
        Assert.Equal("completed", completed.Status);
        Assert.Equal("delivery", completed.Stage);
        Assert.Null(completed.CoverageNote);
        Assert.NotNull(completed.SubtreeReview);
        Assert.Equal(1, completed.SubtreeReview!.ChildCount);
        Assert.Equal(1, completed.SubtreeReview.UnclosedCount);
        state = await root.GetAsync();
        Assert.True(state.DoneAtMs > 0);
        Assert.Equal("completed", state.Status);
        Assert.Equal("delivery", state.Stage);
        AssertEnvelopes(state.Outbox);
        var submitEnv = state.Outbox[^1];
        Assert.Equal("task.submitted", submitEnv.EventType);
        Assert.Equal("user", submitEnv.ActorKind);
        Assert.Equal("owner-session-1", submitEnv.ActorSessionId);
        Assert.Null(submitEnv.ActorMemberId);
        Assert.Equal("sc-complete", submitEnv.CommandId);
        Assert.True(submitEnv.OccurredAtMs > 0);
        using (var payload = JsonDocument.Parse(submitEnv.PayloadJson))
        {
            Assert.Equal("submitted", payload.RootElement.GetProperty("verdict").GetString());
            Assert.Equal("delivery", payload.RootElement.GetProperty("fromStage").GetString());
            Assert.Equal("delivery", payload.RootElement.GetProperty("toStage").GetString());
            Assert.Equal("交付验收通过", payload.RootElement.GetProperty("commentPreview").GetString());
        }
        var replay = await root.CompleteTaskAsync(request);
        Assert.True(replay.Replayed);
        Assert.Equal("completed", replay.Status);
        await AssertCodeAsync(() => root.CompleteTaskAsync(new TaskSubmitRequest { CommandId = "sc-complete", TaskId = "m1", CommentPreview = "different", ActorKind = "user", ActorSessionId = "owner-session-1" }), "idempotency_conflict");
        await AssertCodeAsync(() => root.CompleteTaskAsync(new TaskSubmitRequest { CommandId = "sc-complete-again", TaskId = "m1", ActorKind = "user", ActorSessionId = "owner-session-1" }), "invalid_transition");

        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "sc2-root", Title = "L1 Two", Kind = "scenario" });
        var root2 = TaskOf(host, "m2");
        await root2.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "sc2-submit", TaskId = "m2", ActorKind = "session", ActorSessionId = "sess-lead" });
        await AssertCodeAsync(() => root2.CompleteTaskAsync(new TaskSubmitRequest { CommandId = "sc2-stale", TaskId = "m2", ExpectedRev = 1, ActorKind = "user", ActorSessionId = "owner-1" }), "rev_conflict");

        var reopened = await root.ReopenTaskAsync(new TaskReopenRequest { CommandId = "sc-reopen", TaskId = "m1", Reason = "delivery found issues" });
        Assert.Equal("development", reopened.Stage);
        Assert.Equal("todo", reopened.Status);
        var staged = await root.StageToTaskAsync(new TaskStageToRequest { CommandId = "sc-stage", TaskId = "m1", Stage = "delivery", Reason = "ready again" });
        Assert.Equal("delivery", staged.Stage);
        state = await root.GetAsync();
        AssertEnvelopes(state.Outbox);
        using (var payload = JsonDocument.Parse(state.Outbox[^1].PayloadJson))
        {
            Assert.Equal("user", payload.RootElement.GetProperty("reviewRole").GetString());
        }

        await AssertCodeAsync(() => TaskOf(host, "m9").CompleteTaskAsync(new TaskSubmitRequest { CommandId = "sc-missing", TaskId = "m9", ActorKind = "user", ActorSessionId = "owner-1" }), "task_not_found");

        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rp-root", Title = "Report", Kind = "report" });
        var report = TaskOf(host, "m3");
        await report.StartTaskAsync(new TaskStartRequest { CommandId = "rp-start", TaskId = "m3" });
        await report.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "rp-submit-1", TaskId = "m3", ActorKind = "session", ActorSessionId = "sess-lead" });
        var reportReview = await report.GetAsync();
        using (var payload = JsonDocument.Parse(reportReview.Outbox[^1].PayloadJson)) Assert.Equal("reviewer", payload.RootElement.GetProperty("reviewRole").GetString());
        await report.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "rp-submit-2", TaskId = "m3", ActorKind = "session", ActorSessionId = "sess-lead" });
        var reportDone = await report.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "rp-submit-3", TaskId = "m3", ActorKind = "session", ActorSessionId = "sess-lead" });
        Assert.Equal("completed", reportDone.Status);
        Assert.Equal("delivery", reportDone.Stage);

        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "imp-root", Title = "Impl", Kind = "impl" });
        await AssertCodeAsync(() => TaskOf(host, "m4").SubmitTaskAsync(new TaskSubmitRequest { CommandId = "imp-early", TaskId = "m4", ActorKind = "session", ActorSessionId = "sess-lead" }), "invalid_transition");
    }
}
