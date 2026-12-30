using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamEventsTests
{
    private static async Task<HostHandle> StartHostAsync(TestWorkspace ws)
    {
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        return host;
    }

    private static OutboxEnvelope Event(string eventType, string payloadJson, string sourceKey, string streamId, ulong localSeq, string? eventId = null, string actorKind = "session", string actorSessionId = "session-demo")
    {
        var canonical = OutboxCanonicalizer.CanonicalizeObject(System.Text.Json.JsonSerializer.Deserialize<object>(payloadJson)!);
        return new OutboxEnvelope
        {
            SourceGrainKey = sourceKey, StreamId = streamId, LocalSeq = localSeq, EventId = eventId ?? "evt-" + Guid.NewGuid().ToString("N"),
            EventType = eventType, TypeVersion = 1, OccurredAtMs = 1766500000000, ActorKind = actorKind, ActorSessionId = actorSessionId,
            PayloadJson = canonical, PayloadHash = OutboxCanonicalizer.PayloadHash(canonical),
        };
    }

    private static TeamEventIngestRequest Batch(string batchId, string sourceKey, string streamId, params OutboxEnvelope[] entries) => new()
    {
        BatchId = batchId, SourceGrainKey = sourceKey, StreamId = streamId, Entries = entries.ToList(),
    };

    [Fact]
    public async Task Feed_ingest_validates_idempotency_conflicts_and_faults_without_gaps()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var source = "team/team1/probe";
        var stream = "task:m0.1";
        var payload = "{\"changed\":{\"field\":\"status\",\"valuePreview\":\"inprocess\"},\"taskId\":\"m0.1\"}";
        var e1 = Event("task.field.changed", payload, source, stream, 1);
        var e2 = Event("task.field.changed", payload, source, stream, 2);
        var first = await feed.IngestBatchAsync(Batch("batch-1", source, stream, e1, e2));
        Assert.True(first.Accepted);
        Assert.False(first.Replayed);
        Assert.Equal(new long[] { 1, 2 }, first.Receipts.Select(r => r.FeedSeq).ToArray());
        Assert.All(first.Receipts, r => Assert.False(r.AlreadyExisted));

        var replay = await feed.IngestBatchAsync(Batch("batch-1", source, stream, e1, e2));
        Assert.True(replay.Accepted);
        Assert.True(replay.Replayed);
        Assert.Equal(new long[] { 1, 2 }, replay.Receipts.Select(r => r.FeedSeq).ToArray());
        Assert.Equal(2, (await feed.GetStatusAsync()).FeedSeq);

        var conflictPayload = OutboxCanonicalizer.CanonicalizeObject(new Dictionary<string, object?> { ["changed"] = new Dictionary<string, object?> { ["field"] = "title", ["valuePreview"] = "changed" }, ["taskId"] = "m0.1" });
        var changed = new OutboxEnvelope { SourceGrainKey = source, StreamId = stream, LocalSeq = 2, EventId = e2.EventId, EventType = "task.field.changed", TypeVersion = 1, OccurredAtMs = e2.OccurredAtMs, ActorKind = "session", ActorSessionId = "session-demo", PayloadJson = conflictPayload, PayloadHash = OutboxCanonicalizer.PayloadHash(conflictPayload) };
        var conflict = await feed.IngestBatchAsync(Batch("batch-conflict", source, stream, e1, changed));
        Assert.False(conflict.Accepted);
        Assert.Equal(TeamEventErrorCodes.EventConflict, conflict.ErrorCode);
        Assert.Equal(2, (await feed.GetStatusAsync()).FeedSeq);

        var gapEvent = Event("task.field.changed", payload, source, stream, 4);
        var gap = await feed.IngestBatchAsync(Batch("batch-gap", source, stream, gapEvent));
        Assert.False(gap.Accepted);
        Assert.Equal(TeamEventErrorCodes.SourceSeqGap, gap.ErrorCode);

        var unregistered = new OutboxEnvelope { SourceGrainKey = source, StreamId = stream, LocalSeq = 3, EventId = "evt-unregistered", EventType = "board.node.created", TypeVersion = 1, OccurredAtMs = 1, ActorKind = "system", ActorSessionId = "system", PayloadJson = "{}", PayloadHash = OutboxCanonicalizer.PayloadHash("{}") };
        var rejectedType = await feed.IngestBatchAsync(Batch("batch-bad-type", source, stream, unregistered));
        Assert.False(rejectedType.Accepted);
        Assert.Equal(OutboxErrorCodes.EventTypeUnregistered, rejectedType.ErrorCode);

        var e3bad = Event("task.field.changed", "{\"changed\":{\"field\":\"status\",\"valuePreview\":\"inprocess\"},\"taskId\":\"m0.1\"}", source, stream, 3);
        e3bad.PayloadHash = "0".PadLeft(64, '0');
        var badHash = await feed.IngestBatchAsync(Batch("batch-bad-hash", source, stream, e3bad));
        Assert.False(badHash.Accepted);
        Assert.Equal(OutboxErrorCodes.PayloadHashMismatchProducer, badHash.ErrorCode);

        var oldHook = TeamEventFeedTestHooks.BeforeStage;
        try
        {
            TeamEventFeedTestHooks.BeforeStage = stage => stage == "ledger" ? new InvalidOperationException("inject-ledger") : null;
            var e3 = Event("task.field.changed", payload, source, stream, 3);
            var ledgerFail = await feed.IngestBatchAsync(Batch("batch-ledger", source, stream, e3));
            Assert.False(ledgerFail.Accepted);
            Assert.True(ledgerFail.Retryable);
            Assert.Equal(TeamEventErrorCodes.LedgerFailed, ledgerFail.ErrorCode);
            Assert.Equal(2, (await feed.GetStatusAsync()).FeedSeq);
            TeamEventFeedTestHooks.BeforeStage = null;
            var retried = await feed.IngestBatchAsync(Batch("batch-ledger", source, stream, e3));
            Assert.True(retried.Accepted);
            Assert.Equal(3, retried.Receipts[0].FeedSeq);

            TeamEventFeedTestHooks.BeforeStage = stage => stage == "append" ? new InvalidOperationException("inject-append") : null;
            var otherStream = "task:m0.2";
            var a4 = Event("task.field.changed", payload, "team/team1/other", otherStream, 1);
            var appendFail = await feed.IngestBatchAsync(Batch("batch-append-a", "team/team1/other", otherStream, a4));
            Assert.False(appendFail.Accepted);
            Assert.Equal(TeamEventErrorCodes.AppendUncommitted, appendFail.ErrorCode);
            TeamEventFeedTestHooks.BeforeStage = null;
            var b1 = Event("task.field.changed", payload, "team/team1/other2", "task:m0.3", 1);
            var bAccepted = await feed.IngestBatchAsync(Batch("batch-b", "team/team1/other2", "task:m0.3", b1));
            Assert.True(bAccepted.Accepted);
            Assert.Equal(4, bAccepted.Receipts[0].FeedSeq);
            var aRetry = await feed.IngestBatchAsync(Batch("batch-append-a", "team/team1/other", otherStream, a4));
            Assert.True(aRetry.Accepted);
            Assert.Equal(5, aRetry.Receipts[0].FeedSeq);
            var events = await feed.ReadEventsAsync(0, 100);
            Assert.Equal(new long[] { 1, 2, 3, 4, 5 }, events.Select(e => e.FeedSeq).ToArray());
            Assert.True(events[0].PanelVisible);
            Assert.Equal("task", events[0].AggregateType);
            Assert.Equal("m0.1", events[0].AggregateId);
            Assert.Equal("session-demo", events[0].Actor.SessionId);
        }
        finally { TeamEventFeedTestHooks.BeforeStage = oldHook; }
    }

    [Fact]
    public async Task Feed_segments_proof_spill_archive_index_and_backup_inventory()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var source = "team/team1/probe";
        var stream = "task:m0.1";
        var payload = "{\"changed\":{\"field\":\"status\",\"valuePreview\":\"inprocess\"},\"taskId\":\"m0.1\"}";
        ulong seq = 0;
        long expectedFeed = 0;
        foreach (var count in new[] { 500, 500, 540 })
        {
            var batch = new List<OutboxEnvelope>();
            for (var i = 0; i < count; i++)
            {
                seq++;
                batch.Add(Event("task.field.changed", payload, source, stream, seq));
            }
            var result = await feed.IngestBatchAsync(Batch("batch-large-" + seq, source, stream, batch.ToArray()));
            Assert.True(result.Accepted, result.ErrorCode);
            expectedFeed += count;
            Assert.Equal(expectedFeed, result.ThroughFeedSeq);
        }
        var status = await feed.GetStatusAsync();
        Assert.Equal(1540, status.FeedSeq);
        Assert.Equal(1540, status.EventCount);
        Assert.True(status.SegmentCount >= 3);
        Assert.True(status.ProofSpillCount > 0);
        Assert.Equal(1540, status.ProofCount);
        var backup = await feed.GetBackupInventoryAsync();
        Assert.Equal(1540, backup.EventCount);
        Assert.Equal(status.ProofSpillCount, backup.ProofSpillCount);
        Assert.Equal(status.SegmentCount, backup.Segments.Count);
        Assert.All(backup.Segments, s => Assert.True(s.Count <= TeamEventLimits.SegmentCapacity));
        Assert.All(backup.Segments, s => Assert.False(string.IsNullOrEmpty(s.Sha256)));
        Assert.True(await feed.RebuildArchiveIndexAsync());
        var afterRebuild = await feed.GetStatusAsync();
        Assert.Equal(1540, afterRebuild.ArchiveIndexCount);
        var sealedInfo = await feed.SealActiveSegmentAsync();
        Assert.All(sealedInfo.Segments, s => Assert.True(s.Sealed));
        var html = await feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = status.Incarnation, SinceFeedSeq = 1540, WaitMs = 0, Limit = 10 });
        Assert.False(html.FullSnapshotRequired);
        Assert.Empty(html.Events);
        var stale = await feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = "other-incarnation", SinceFeedSeq = 0, WaitMs = 0, Limit = 10 });
        Assert.True(stale.FullSnapshotRequired);
        Assert.Equal("incarnation_mismatch", stale.SnapshotRequiredReason);
    }

    [Fact]
    public async Task Feed_wait_wakes_and_cancel_releases_waiter()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var before = await feed.GetStatusAsync();
        var waiter = feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = before.Incarnation, SinceFeedSeq = 0, WaitMs = 2000, Limit = 10, WaiterId = "wake-waiter" });
        await Task.Delay(100);
        var payload = "{\"changed\":{\"field\":\"status\",\"valuePreview\":\"inprocess\"},\"taskId\":\"m0.1\"}";
        var e = Event("task.field.changed", payload, "team/team1/probe", "task:m0.1", 1);
        Assert.True((await feed.IngestBatchAsync(Batch("wait-batch", "team/team1/probe", "task:m0.1", e))).Accepted);
        var woken = await waiter;
        Assert.False(woken.TimedOut);
        Assert.False(woken.Canceled);
        Assert.Single(woken.Events);
        Assert.Equal(before.FeedSeq + 1, woken.Rev);
        var current = await feed.GetStatusAsync();
        var cancelTask = feed.WaitForEventsAsync(new TeamEventWaitRequest { Incarnation = current.Incarnation, SinceFeedSeq = current.FeedSeq, WaitMs = 2000, Limit = 10, WaiterId = "cancel-waiter" });
        await Task.Delay(100);
        Assert.True(await feed.CancelWaitAsync("cancel-waiter"));
        var canceled = await cancelTask;
        Assert.True(canceled.Canceled);
        Assert.Empty(canceled.Events);
    }

    [Fact]
    public async Task Reader_ttl_cache_expires_invalidates_and_pump_drains_board_task_events()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var root = ws.Workspace("ws");
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        var created = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a4-create-1", Title = "Root", Kind = "scenario", Weight = 3, Status = "todo" });
        Assert.Equal("m1", created.TaskId);
        var taskKey = TeamKeys.TaskKey("team1", "m1");
        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var reader = new OutboxCommittedReader(host.Grains, 250);
        registry.Reader = reader;
        try { _ = await reader.ReadAsync(taskKey); }
        catch (Exception ex) { Assert.Fail("direct reader failure: " + ex); }
        var task = host.Grains.GetGrain<ITaskGrain>(taskKey);
        var before = await task.GetAsync();
        var g0 = before.OutboxGeneration;
        var pump = host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
        var cycle = await pump.PumpOnceAsync(new OutboxPumpRequest());
        Assert.True(cycle.Acked >= 1, $"acked={cycle.Acked} failed={cycle.Failed} cycle={System.Text.Json.JsonSerializer.Serialize(cycle)}");
        Assert.True(cycle.IngestedEvents >= 1);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var events = await feed.ReadEventsAsync(0, 100);
        Assert.Contains(events, e => e.EventType == "task.created" && e.AggregateId == "m1");
        var snapshot = await new OutboxCommittedReader(host.Grains, 0).ReadAsync(taskKey);
        Assert.NotNull(snapshot);
        Assert.Empty(snapshot!.Entries);
        var pumpBackup = await pump.GetBackupInventoryAsync();
        Assert.Equal(0, pumpBackup.PendingCount);
        Assert.True(pumpBackup.DeliveredTombstoneCount >= 1);

        long now = 10_000;
        var ttlReader = new OutboxCommittedReader(host.Grains, 250, () => now);
        var cached = await ttlReader.ReadAsync(taskKey);
        Assert.NotNull(cached);
        var cachedEntries = cached!.Entries.Count;
        var cachedGeneration = cached.Generation;
        await task.UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "a4-update-1", TaskId = "m1", Title = "Renamed" });
        var within = await ttlReader.ReadAsync(taskKey);
        Assert.Equal(cachedGeneration, within!.Generation);
        now += 251;
        var expired = await ttlReader.ReadAsync(taskKey);
        Assert.True(expired!.Generation > cachedGeneration);
        Assert.True(expired.Entries.Count > cachedEntries);
        var updateEvent = await task.GetAsync();
        var gBeforeInvalidate = updateEvent.OutboxGeneration;
        now += 10;
        await task.UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "a4-update-2", TaskId = "m1", Title = "Renamed Again" });
        ttlReader.Invalidate(taskKey);
        var invalidated = await ttlReader.ReadAsync(taskKey);
        Assert.True(invalidated!.Generation > gBeforeInvalidate);

        var cycle2 = await pump.PumpOnceAsync(new OutboxPumpRequest());
        Assert.True(cycle2.IngestedEvents >= 1);
        var events2 = await feed.ReadEventsAsync(0, 100);
        Assert.True(events2.Count > events.Count);
        Assert.Contains(events2, e => e.EventType == "task.field.changed" && e.AggregateId == "m1");
    }

    [Fact]
    public async Task Pump_retry_dead_letter_requeue_and_gc_backup_inventory()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a4-fault-create", Title = "Fault", Kind = "impl", Weight = 3, Status = "todo" });
        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        registry.Reader = new OutboxCommittedReader(host.Grains, 250);
        var pump = host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var oldHook = TeamEventFeedTestHooks.BeforeStage;
        try
        {
            TeamEventFeedTestHooks.BeforeStage = stage => stage == "append" ? new InvalidOperationException("inject-append") : null;
            var first = await pump.PumpOnceAsync(new OutboxPumpRequest { NowMs = 1_000_000 });
            Assert.True(first.Failed >= 1);
            Assert.Equal(0, (await feed.GetStatusAsync()).FeedSeq);
            var pending = await pump.ListPendingDeliveriesAsync();
            var taskPending = Assert.Single(pending, p => p.SourceGrainKey == TeamKeys.TaskKey("team1", "m1"));
            Assert.Equal("pending", taskPending.Status);
            Assert.Equal(TeamEventErrorCodes.AppendUncommitted, taskPending.LastErrorCode);
            var backup = await pump.GetBackupInventoryAsync();
            Assert.Equal(pending.Count, backup.PendingCount);
            Assert.Equal(pending.Count, backup.PendingBatches.Count);
            var taskSnap = await new OutboxCommittedReader(host.Grains, 0).ReadAsync(TeamKeys.TaskKey("team1", "m1"));
            Assert.NotNull(taskSnap);
            Assert.NotEmpty(taskSnap!.Entries);
            TeamEventFeedTestHooks.BeforeStage = null;
            var second = await pump.PumpOnceAsync(new OutboxPumpRequest { NowMs = 1_001_000 });
            Assert.True(second.Acked >= 1);
            Assert.Equal(2, (await feed.GetStatusAsync()).FeedSeq);
            Assert.Empty(await pump.ListPendingDeliveriesAsync());

            TeamEventFeedTestHooks.BeforeStage = stage => stage == "ledger" ? new InvalidOperationException("inject-ledger") : null;
            var dead = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a4-dead-create", Title = "Dead", Kind = "impl", Weight = 3, Status = "todo" });
            long now = 2_000_000;
            for (var i = 0; i < OutboxPumpLimits.MaxAttempts; i++)
            {
                await pump.PumpOnceAsync(new OutboxPumpRequest { NowMs = now });
                now += 6_000;
            }
            var pendingAfter = await pump.ListPendingDeliveriesAsync();
            Assert.Contains(pendingAfter, p => p.Status == "dead_letter" && p.SourceGrainKey == TeamKeys.TaskKey("team1", dead.TaskId));
            var deadBackup = await pump.GetBackupInventoryAsync();
            Assert.Equal(1, deadBackup.DeadLetterCount);
            Assert.True(await pump.RequeueDeadLetterAsync(pendingAfter.First(p => p.Status == "dead_letter").BatchId, now));
            TeamEventFeedTestHooks.BeforeStage = null;
            var recovered = await pump.PumpOnceAsync(new OutboxPumpRequest { NowMs = now + 10 });
            Assert.True(recovered.Acked >= 1);
            var feedNow = await feed.GetStatusAsync();
            Assert.True(feedNow.FeedSeq >= 2);
            var gc = await pump.GarbageCollectAsync(now + 400_000, 300_000);
            Assert.True(gc >= 0);
            var feedBackup = await feed.GetBackupInventoryAsync();
            Assert.True(feedBackup.ProofCount >= 2);
            Assert.False(string.IsNullOrEmpty(feedBackup.StateSha256));
        }
        finally { TeamEventFeedTestHooks.BeforeStage = oldHook; }
    }

    [Fact]
    public async Task Pump_drains_discussion_and_task_comment_sources_through_reader_adapter()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var leader = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", initial.LeaderEpoch, reason: "a4-pump-test");
        await host.Commands.UpsertMemberAsync("team1", "dev-1", "Developer One", "member", "sess-dev", "test-descriptor", null, leader.LeaderEpoch);
        var actor = DiscussionActor.Session("sess-leader");
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        var created = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a4-disc-create", Title = "Discuss", Kind = "impl", Weight = 3, Status = "todo" });
        var discussion = host.Grains.GetGrain<IDiscussionGrain>(DiscussionKeys.DiscussionKey("team1"));
        var items = new List<DiscussionItemInput>
        {
            new()
            {
                Id = "q1", Title = "Question 1", Context = "Context 1", SourceRefs = new List<string> { "tasks/m0" }, Selection = "single", AllowOther = true,
                Options = new List<DiscussionOptionInput>
                {
                    new() { Id = "o1", Label = "Option 1", Description = "Desc 1", Decision = "accept" },
                    new() { Id = "o2", Label = "Option 2", Description = "Desc 2", Decision = "reject" },
                },
            },
        };
        var receipt = await discussion.WriteAsync(actor, new DiscussionWriteCommand { Action = "publish", BaseRevision = 0, Mode = "discussion", Title = "Round", Intro = "Intro", Items = items, CommandId = "a4-disc-pub" });
        Assert.Equal(1, receipt.Revision);
        var comment = host.Grains.GetGrain<ITaskCommentGrain>(DiscussionKeys.TaskCommentKey("team1", created.TaskId));
        var append = await comment.AppendAsync(actor, new TaskCommentCommand { Text = "hello team event", CommandId = "a4-comment-1" });
        Assert.False(string.IsNullOrEmpty(append.EventId));
        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var reader = new OutboxCommittedReader(host.Grains, 250);
        registry.Reader = reader;
        var pump = host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
        var cycle = await pump.PumpOnceAsync(new OutboxPumpRequest());
        Assert.True(cycle.Acked >= 3, $"acked={cycle.Acked} failed={cycle.Failed} cycle={System.Text.Json.JsonSerializer.Serialize(cycle)}");
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var events = await feed.ReadEventsAsync(0, 100);
        Assert.Contains(events, e => e.EventType == "task.created" && e.AggregateId == created.TaskId);
        var discussionEvent = Assert.Single(events.Where(e => e.EventType == "discussion.updated"));
        Assert.Equal("team1", discussionEvent.AggregateId);
        using (var doc = System.Text.Json.JsonDocument.Parse(discussionEvent.PayloadJson))
        {
            Assert.True(doc.RootElement.TryGetProperty("totalCount", out _));
            Assert.True(doc.RootElement.TryGetProperty("pendingCount", out _));
            Assert.True(doc.RootElement.TryGetProperty("awaitingLeaderCount", out _));
            Assert.EndsWith("discussion:team1", discussionEvent.StreamId);
        }
        var commentEvent = Assert.Single(events.Where(e => e.EventType == "task.comment.added"));
        Assert.Equal(created.TaskId, commentEvent.AggregateId);
        using (var doc = System.Text.Json.JsonDocument.Parse(commentEvent.PayloadJson))
        {
            Assert.False(doc.RootElement.TryGetProperty("taskId", out _));
            Assert.True(doc.RootElement.TryGetProperty("textPreview", out _));
            Assert.True(doc.RootElement.TryGetProperty("editedAt", out _));
            Assert.True(doc.RootElement.TryGetProperty("removedBy", out _));
        }
        var backup = await pump.GetBackupInventoryAsync();
        Assert.Equal(0, backup.PendingCount);
    }

    [Fact]
    public async Task Pump_refreshes_empty_source_and_sees_new_event_after_registration()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a4-refresh-create", Title = "Refresh", Kind = "impl", Weight = 3, Status = "todo" });
        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        registry.Reader = new OutboxCommittedReader(host.Grains, 250);
        var pump = host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var first = await pump.PumpOnceAsync(new OutboxPumpRequest());
        Assert.True(first.Acked >= 1, System.Text.Json.JsonSerializer.Serialize(first));
        var empty = await pump.PumpOnceAsync(new OutboxPumpRequest());
        Assert.Contains(empty.Sources, s => s.Status == "empty");
        Assert.True((await feed.GetStatusAsync()).FeedSeq >= 1);
        var task = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m1"));
        await task.UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "a4-refresh-update", TaskId = "m1", Title = "Refresh Renamed" });
        var second = await pump.PumpOnceAsync(new OutboxPumpRequest());
        Assert.True(second.IngestedEvents >= 1, System.Text.Json.JsonSerializer.Serialize(second));
        var events = await feed.ReadEventsAsync(0, 100);
        Assert.Contains(events, e => e.EventType == "task.field.changed" && e.AggregateId == "m1");
        Assert.Equal(0, (await pump.GetBackupInventoryAsync()).PendingCount);
    }

    [Fact]
    public async Task Reader_rebuild_latency_is_measured_for_default_public_reads()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a4-latency-create", Title = "Latency", Kind = "impl", Weight = 3, Status = "todo" });
        var taskKey = TeamKeys.TaskKey("team1", "m1");
        var reader = new OutboxCommittedReader(host.Grains, 0);
        var samples = new List<double>();
        for (var i = 0; i < 20; i++)
        {
            var sw = System.Diagnostics.Stopwatch.StartNew();
            var snap = await reader.ReadAsync(taskKey);
            sw.Stop();
            Assert.NotNull(snap);
            samples.Add(sw.Elapsed.TotalMilliseconds);
        }
        samples.Sort();
        var readings = new
        {
            iterations = samples.Count,
            minMs = samples[0], p50Ms = samples[samples.Count / 2], maxMs = samples[^1],
            avgMs = samples.Average(), cacheTtlMs = 0, note = "default public transaction read rebuild (cold, no TTL cache); active transaction read holds conflict lock for this duration"
        };
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, ".moss-team"))) dir = dir.Parent;
        if (dir is not null)
        {
            var targetDir = Path.Combine(dir.FullName, ".moss-team", "tasks", "m129.42");
            Directory.CreateDirectory(targetDir);
            await System.IO.File.WriteAllTextAsync(Path.Combine(targetDir, "a4-reader-latency.json"), System.Text.Json.JsonSerializer.Serialize(readings, new System.Text.Json.JsonSerializerOptions { WriteIndented = true }));
        }
        Assert.True(samples[^1] < 2000, "default read rebuild exceeded 2000ms: " + System.Text.Json.JsonSerializer.Serialize(readings));
    }

    [Fact]
    public void A4_runtime_files_have_no_transactional_state_access_or_old_readonly_transaction()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "dotnet", "src", "Platform"))) dir = dir.Parent;
        Assert.NotNull(dir);
        var platform = Path.Combine(dir!.FullName, "dotnet", "src", "Platform");
        Assert.True(File.Exists(Path.Combine(platform, "TeamEvents.cs")), $"A4 Platform source not found under {platform}");
        foreach (var name in new[] { "TeamEvents.cs", "OutboxReader.cs", "OutboxPump.cs" })
        {
            var text = File.ReadAllText(Path.Combine(platform, name));
            Assert.DoesNotContain("ITransactionalState", text);
            Assert.DoesNotContain("PerformUpdate", text);
            Assert.DoesNotContain("PerformRead", text);
            Assert.DoesNotContain("ReadOnly = true", text);
            Assert.DoesNotContain("GetGrain<IOutboxSource>(source", text);
            Assert.DoesNotContain("OutboxDropped", text);
        }
    }
}
