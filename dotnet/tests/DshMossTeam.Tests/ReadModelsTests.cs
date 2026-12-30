using System.Diagnostics;
using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Orleans.Runtime;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class ReadModelsTests
{
    private static async Task<HostHandle> StartHostAsync(TestWorkspace ws)
    {
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        return host;
    }

    private static async Task PumpOnceAsync(HostHandle host)
    {
        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        if (registry.Reader is null) registry.Reader = new OutboxCommittedReader(host.Grains, 250);
        var pump = host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
        await pump.PumpOnceAsync(new OutboxPumpRequest());
    }

    private static async Task DrainTaskOutboxAsync(HostHandle host, ITaskGrain task, string taskKey, string lease)
    {
        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var reader = new OutboxCommittedReader(host.Grains, 250);
        registry.Reader = reader;
        await reader.ReadAsync(taskKey);
        var batch = await task.TakeOutboxSnapshotAsync(lease, 32, 524288);
        if (batch.IsEmpty) return;
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var ingested = await feed.IngestBatchAsync(new TeamEventIngestRequest { BatchId = batch.BatchId, SourceGrainKey = batch.SourceGrainKey, StreamId = batch.StreamId, Entries = batch.Entries });
        Assert.True(ingested.Accepted, ingested.ErrorCode);
        var acked = await task.AckOutboxAsync(batch.BatchId, ingested.Receipts, batch.Entries.Select(e => e.PayloadHash).ToList(), batch.Generation, batch.LeaseId);
        Assert.Contains(acked.Status, new[] { "acked", "already_acked" });
    }

    private static OutboxEnvelope Event(string eventType, string payloadJson, string sourceKey, string streamId, ulong localSeq, long occurredAtMs, string? eventId = null, string actorKind = "session", string actorSessionId = "session-demo")
    {
        var canonical = OutboxCanonicalizer.CanonicalizeObject(JsonSerializer.Deserialize<object>(payloadJson)!);
        return new OutboxEnvelope
        {
            SourceGrainKey = sourceKey, StreamId = streamId, LocalSeq = localSeq, EventId = eventId ?? "evt-" + Guid.NewGuid().ToString("N"),
            EventType = eventType, TypeVersion = 1, OccurredAtMs = occurredAtMs, ActorKind = actorKind, ActorSessionId = actorSessionId,
            PayloadJson = canonical, PayloadHash = OutboxCanonicalizer.PayloadHash(canonical),
        };
    }

    private static string SnapshotComparable(ReadModelSnapshot s) => JsonSerializer.Serialize(new
    {
        s.Incarnation, s.Rev, s.FeedSeq, s.Stale, s.StaleReason, s.Board, s.TaskCards, s.TreeDigest, s.Focus, s.Discussion, s.RecentEvents, s.TaskCardsTruncated, s.TaskCardsOmittedCount,
    });

    [Fact]
    public async Task Index_sync_incremental_rebuild_equality_late_event_pagination_and_deactivation()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        var root = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a5-root", Title = "Root A5", Kind = "scenario", Weight = 4, Status = "todo" });
        var child = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a5-child", ParentId = root.TaskId, Title = "Child A5", Kind = "impl", Weight = 3, Status = "todo" });
        var root2 = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a5-root2", Title = "Root2 A5", Kind = "impl", Weight = 2, Status = "todo" });
        await PumpOnceAsync(host);
        await PumpOnceAsync(host);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var index = host.Grains.GetGrain<ITaskCardIndexGrain>("team/team1/task-card-index");
        var sync = await index.SyncFromFeedAsync(new ProjectionSyncRequest { MaxPages = 8, PageEvents = 64 });
        var feedStatus = await feed.GetStatusAsync();
        Assert.Equal(feedStatus.FeedSeq, sync.ThroughFeedSeq);
        Assert.False(sync.Stale);
        var status = await index.GetStatusAsync();
        Assert.True(status.Built);
        Assert.Equal(3, status.CardCount);
        var cards = await index.ListCardsAsync(new TaskCardListQuery { Limit = 10 });
        Assert.Equal(3, cards.Cards.Count);
        Assert.Contains(cards.Cards, c => c.TaskId == root2.TaskId);
        var childCard = await index.GetCardAsync(child.TaskId);
        Assert.NotNull(childCard);
        Assert.Equal(root.TaskId, childCard!.ParentId);
        Assert.Equal(2, childCard.Depth);
        Assert.NotNull(childCard.LatestEvent);
        Assert.Equal("task.created", childCard.LatestEvent!.EventType);
        Assert.True(childCard.LatestEvent.FeedSeq > 0);
        var digest = await index.GetTreeDigestAsync();
        Assert.Equal(3, digest.VisibleNodes);
        Assert.Equal(2, digest.RootCount);
        Assert.Equal(3, digest.UnfinishedCount);
        var focus = await index.GetFocusAsync();
        Assert.Equal(3, focus.TotalVisible);
        Assert.Equal(3, focus.ReadyCount);
        Assert.Equal(3, focus.ReadyTaskIds.Count);
        var snapshot = await index.GetSnapshotAsync(10);
        Assert.False(snapshot.Stale);
        Assert.Equal(feedStatus.Incarnation, snapshot.Incarnation);
        Assert.Equal(feedStatus.FeedSeq, snapshot.Rev);
        Assert.Equal($"{feedStatus.Incarnation}:{feedStatus.FeedSeq}", snapshot.Cursor);
        Assert.NotEmpty(snapshot.RecentEvents);

        var task = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", root.TaskId));
        await task.UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "a5-rename", TaskId = root.TaskId, Title = "Root Renamed A5" });
        await PumpOnceAsync(host);
        var incremental = await index.SyncFromFeedAsync(new ProjectionSyncRequest());
        Assert.True(incremental.AppliedEvents >= 1);
        Assert.False(incremental.Stale);
        Assert.Equal((await feed.GetStatusAsync()).FeedSeq, incremental.ThroughFeedSeq);
        var renamedCard = await index.GetCardAsync(root.TaskId);
        Assert.Equal("Root Renamed A5", renamedCard!.TitleShort);
        Assert.Equal("task.field.changed", renamedCard.LatestEvent!.EventType);
        var snapshotIncremental = await index.GetSnapshotAsync(10);
        Assert.Equal(incremental.ThroughFeedSeq, snapshotIncremental.Rev);

        var rebuilt = await index.RebuildAsync();
        Assert.True(rebuilt.Success);
        Assert.Equal(3, rebuilt.CardCount);
        var snapshotRebuilt = await index.GetSnapshotAsync(10);
        var comparableIncremental = SnapshotComparable(snapshotIncremental);
        var comparableRebuilt = SnapshotComparable(snapshotRebuilt);
        Assert.True(comparableIncremental == comparableRebuilt, $"incremental={comparableIncremental}\nrebuilt={comparableRebuilt}");

        var lateOccurred = 1L;
        var latePayload = "{\"changed\":{\"field\":\"status\",\"valuePreview\":\"todo\"},\"taskId\":\"" + root.TaskId + "\"}";
        var lateEvent = Event("task.field.changed", latePayload, "team/team1/late-source", $"task:{root.TaskId}", 1, lateOccurred, eventId: "evt-late-old-a5");
        var ingest = await feed.IngestBatchAsync(new TeamEventIngestRequest { BatchId = "a5-late-batch", SourceGrainKey = "team/team1/late-source", StreamId = $"task:{root.TaskId}", Entries = new List<OutboxEnvelope> { lateEvent } });
        Assert.True(ingest.Accepted, ingest.ErrorCode);
        var syncLate = await index.SyncFromFeedAsync(new ProjectionSyncRequest());
        Assert.Equal(1, syncLate.AppliedEvents);
        var cardAfterLate = await index.GetCardAsync(root.TaskId);
        Assert.NotEqual("evt-late-old-a5", cardAfterLate!.LatestEvent!.EventId);
        Assert.True(cardAfterLate.LatestEvent.OccurredAtMs > lateOccurred);
        var recent = await index.GetRecentEventsAsync(new RecentEventsQuery { Limit = 200 });
        Assert.Contains(recent.Events, e => e.EventId == "evt-late-old-a5");
        Assert.InRange(recent.Events.Count, 1, ReadModelLimits.MaxRecentEvents);

        var page1 = await index.ListCardsAsync(new TaskCardListQuery { Limit = 1 });
        Assert.Single(page1.Cards);
        Assert.True(page1.HasMore);
        Assert.NotNull(page1.NextCursor);
        var page2 = await index.ListCardsAsync(new TaskCardListQuery { Limit = 1, Cursor = page1.NextCursor });
        Assert.Single(page2.Cards);
        Assert.NotEqual(page1.Cards[0].TaskId, page2.Cards[0].TaskId);
        var recent1 = await index.GetRecentEventsAsync(new RecentEventsQuery { Limit = 2 });
        Assert.True(recent1.Events.Count <= 2);
        if (recent1.HasMore)
        {
            var recent2 = await index.GetRecentEventsAsync(new RecentEventsQuery { Limit = 2, Cursor = recent1.NextCursor });
            Assert.NotEmpty(recent2.Events);
            Assert.DoesNotContain(recent2.Events, e => recent1.Events.Any(x => x.EventId == e.EventId));
        }
        var turn = await index.GetTurnProjectionAsync("system");
        Assert.NotNull(turn);
        Assert.NotEmpty(turn!.RecentEvents);
        Assert.True(turn.LastFeedSeq > 0);
        Assert.True(TaskCardIndexOps.IsContiguous(0, 1));
        Assert.False(TaskCardIndexOps.IsContiguous(0, 2));

        await index.MarkStaleAsync("feed_slow");
        Assert.True((await index.GetStatusAsync()).Stale);
        var recovered = await index.SyncFromFeedAsync(new ProjectionSyncRequest());
        Assert.False(recovered.Stale);
        var beforeSeq = (await index.GetStatusAsync()).ThroughFeedSeq;
        await host.Grains.GetGrain<IManagementGrain>(0).ForceActivationCollection(TimeSpan.Zero);
        await Task.Delay(250);
        var afterStatus = await index.GetStatusAsync();
        Assert.Equal(beforeSeq, afterStatus.ThroughFeedSeq);
        var afterDeactivate = await index.SyncFromFeedAsync(new ProjectionSyncRequest());
        Assert.Equal(0, afterDeactivate.AppliedEvents);
        Assert.False(afterDeactivate.Stale);
    }

    [Fact]
    public async Task Index_comment_and_discussion_whitelists_do_not_leak_preview_or_authorref()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        var task = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a5-wl-task", Title = "Whitelist A5", Kind = "impl", Weight = 3, Status = "todo" });
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 1000;
        var secretPreview = "SECRET_PREVIEW_A5_NEVER_LEAK";
        var secretAuthor = "session:SECRET_AUTHOR_A5";
        var payload = "{\"authorRef\":\"" + secretAuthor + "\",\"commentId\":\"c-a5-1\",\"editedAt\":null,\"removedBy\":null,\"textLength\":19,\"textPreview\":\"" + secretPreview + "\",\"textSha256\":\"" + new string('a', 64) + "\"}";
        var comment = Event("task.comment.added", payload, $"team/team1/task/{task.TaskId}/comments", $"task:{task.TaskId}", 1, now, eventId: "evt-a5-comment", actorSessionId: "sess-comment");
        Assert.True((await feed.IngestBatchAsync(new TeamEventIngestRequest { BatchId = "a5-wl-comment", SourceGrainKey = comment.SourceGrainKey, StreamId = comment.StreamId, Entries = new List<OutboxEnvelope> { comment } })).Accepted);
        var discussionPayload = "{\"awaitingLeaderCount\":1,\"mode\":\"discussion\",\"pendingCount\":2,\"revision\":4,\"round\":2,\"status\":\"active\",\"totalCount\":5}";
        var discussion = Event("discussion.updated", discussionPayload, "team/team1/discussion", "discussion:team1", 1, now + 1000, eventId: "evt-a5-discussion", actorSessionId: "sess-lead");
        Assert.True((await feed.IngestBatchAsync(new TeamEventIngestRequest { BatchId = "a5-wl-discussion", SourceGrainKey = discussion.SourceGrainKey, StreamId = discussion.StreamId, Entries = new List<OutboxEnvelope> { discussion } })).Accepted);
        var index = host.Grains.GetGrain<ITaskCardIndexGrain>("team/team1/task-card-index");
        var sync = await index.SyncFromFeedAsync(new ProjectionSyncRequest());
        Assert.False(sync.Stale);
        var card = await index.GetCardAsync(task.TaskId);
        Assert.NotNull(card);
        Assert.Equal("evt-a5-comment", card!.LatestEvent!.EventId);
        Assert.Equal("task.comment.added", card.LatestEvent.EventType);
        Assert.Equal("sess-comment", card.LatestEvent.ActorSessionId);
        var recent = await index.GetRecentEventsAsync(new RecentEventsQuery { Limit = 200 });
        Assert.Contains(recent.Events, e => e.EventId == "evt-a5-comment");
        var commentEvent = recent.Events.First(e => e.EventId == "evt-a5-comment");
        Assert.Equal(task.TaskId, commentEvent.TaskId);
        Assert.Equal("c-a5-1", commentEvent.AuditInput!.CommentId);
        Assert.Equal(19, commentEvent.AuditInput.TextLength);
        Assert.Null(commentEvent.AuditInput.Kind);
        var discussionEvent = recent.Events.First(e => e.EventId == "evt-a5-discussion");
        Assert.Null(discussionEvent.TaskId);
        Assert.Equal(5, discussionEvent.AuditInput!.TotalCount);
        Assert.Equal(2, discussionEvent.AuditInput.PendingCount);
        Assert.Equal(1, discussionEvent.AuditInput.AwaitingLeaderCount);
        Assert.Null(typeof(AuditDomainFactInput).GetProperty("Mode"));
        Assert.Equal(new[] { "round", "revision", "totalCount", "pendingCount", "awaitingLeaderCount", "status" }, AuditPayloadFieldNames(discussionEvent.AuditInput).ToArray());
        Assert.Contains("mode", LoadAuditWhitelistForbidden("discussion.updated"));
        var discussionAuditJson = JsonSerializer.Serialize(discussionEvent.AuditInput);
        Assert.DoesNotContain("\"Mode\"", discussionAuditJson);
        Assert.DoesNotContain("\"mode\"", discussionAuditJson);
        var discussionView = await index.GetDiscussionSummaryViewAsync();
        Assert.True(discussionView.Available);
        Assert.Equal(5, discussionView.TotalCount);
        Assert.Equal(2, discussionView.PendingCount);
        Assert.Equal(1, discussionView.AwaitingLeaderCount);
        Assert.Equal("evt-a5-discussion", discussionView.LatestEvent!.EventId);
        var snapshot = await index.GetSnapshotAsync(50);
        var auditInputs = await index.GetAuditInputsAsync(0, 200);
        Assert.Contains(auditInputs, a => a.EventType == "task.comment.added" && a.CommentId == "c-a5-1" && a.TaskId == task.TaskId && a.TextLength == 19);
        Assert.Contains(auditInputs, a => a.EventType == "discussion.updated" && a.TeamId == "team1" && a.Round == 2 && a.TotalCount == 5);
        var discussionAudit = auditInputs.Single(a => a.EventType == "discussion.updated");
        Assert.Equal(new[] { "round", "revision", "totalCount", "pendingCount", "awaitingLeaderCount", "status" }, AuditPayloadFieldNames(discussionAudit).ToArray());
        Assert.DoesNotContain("\"Mode\"", JsonSerializer.Serialize(discussionAudit));
        Assert.DoesNotContain("\"mode\"", JsonSerializer.Serialize(discussionAudit));
        Assert.Equal(new[] { "commentId", "textLength", "textSha256" }, AuditPayloadFieldNames(auditInputs.Single(a => a.EventType == "task.comment.added")).ToArray());
        Assert.Equal(new[] { "round", "revision", "totalCount", "pendingCount", "awaitingLeaderCount", "status" }, WhitelistPayloadFields("discussion.updated").ToArray());
        Assert.Equal(new[] { "commentId", "textLength", "textSha256" }, WhitelistPayloadFields("task.comment.added").ToArray());
        var serialized = JsonSerializer.Serialize(new { recent = recent.Events, snapshot, auditInputs });
        Assert.DoesNotContain(secretPreview, serialized);
        Assert.DoesNotContain("SECRET_AUTHOR_A5", serialized);
        Assert.DoesNotContain("authorRef", serialized);
        Assert.DoesNotContain("textPreview", serialized);
        var turn = await index.GetTurnProjectionAsync("sess-comment");
        Assert.NotNull(turn);
        Assert.Contains(turn!.RecentEvents, e => e.EventId == "evt-a5-comment");
        Assert.DoesNotContain(secretPreview, JsonSerializer.Serialize(turn));
        using var parsed = JsonDocument.Parse(comment.PayloadJson);
        Assert.Equal("SECRET_PREVIEW_A5_NEVER_LEAK", parsed.RootElement.GetProperty("textPreview").GetString());
    }

    [Fact]
    public async Task Projection_backlog_catchup_bounds_entities_and_10k_budget()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var payload = "{\"changed\":{\"field\":\"status\",\"valuePreview\":\"todo\"},\"taskId\":\"ghost\"}";
        var batch = new List<OutboxEnvelope>();
        for (ulong i = 1; i <= 300; i++) batch.Add(Event("task.field.changed", payload, "team/team1/backlog", "task:ghost", i, 1000 + (long)i, eventId: $"evt-a5-backlog-{i:D4}"));
        Assert.True((await feed.IngestBatchAsync(new TeamEventIngestRequest { BatchId = "a5-backlog-batch", SourceGrainKey = "team/team1/backlog", StreamId = "task:ghost", Entries = batch })).Accepted);
        var index = host.Grains.GetGrain<ITaskCardIndexGrain>("team/team1/task-card-index");
        var sync = await index.SyncFromFeedAsync(new ProjectionSyncRequest { MaxPages = 8, PageEvents = 64 });
        Assert.Equal(300, sync.ThroughFeedSeq);
        Assert.False(sync.Stale);
        var status = await index.GetStatusAsync();
        Assert.Equal(300, status.ThroughFeedSeq);
        Assert.Equal(ReadModelLimits.MaxRecentEvents, status.RecentEventCount);
        Assert.True(status.TurnCount <= ReadModelLimits.MaxTurns);
        var page = await index.GetRecentEventsAsync(new RecentEventsQuery { Limit = 20 });
        Assert.Equal(20, page.Events.Count);
        Assert.True(page.HasMore);
        var audit = await index.GetAuditInputsAsync(0, 200);
        Assert.Equal(200, audit.Count);
        Assert.All(audit, a => Assert.Equal("task.field.changed", a.EventType));
        Assert.All(audit, a => Assert.Null(a.TextLength));

        var synthetic = new BoardState { TeamId = "team1", TreeRev = 77 };
        var rootIds = new List<string>();
        for (var r = 0; r < 100; r++)
        {
            var rootId = $"m{r + 1}";
            rootIds.Add(rootId);
            synthetic.Nodes[rootId] = new BoardNode { TaskId = rootId, ParentId = null, SiblingRank = 0, RootId = rootId, TitleShort = "root", Kind = "scenario", Weight = 3, StatusShort = r % 2 == 0 ? "inprocess" : "todo", StageShort = "common", FlowShort = "common", TaskRev = 1, UpdatedAtMs = 100 };
            var children = new List<string>();
            for (var c = 0; c < 99; c++)
            {
                var childId = $"{rootId}.{c + 1}";
                synthetic.Nodes[childId] = new BoardNode { TaskId = childId, ParentId = rootId, SiblingRank = c, RootId = rootId, TitleShort = "child", Kind = "impl", Weight = 2, StatusShort = c % 3 == 0 ? "completed" : "todo", StageShort = "development", FlowShort = "imp", Blocked = c % 10 == 0, Agent = c % 2 == 0 ? "agent" : null, TaskRev = 1, UpdatedAtMs = 100 };
                children.Add(childId);
            }
            synthetic.ChildrenOrder[rootId] = children;
        }
        synthetic.RootIds = rootIds;
        var beforeMem = GC.GetTotalMemory(true);
        var sw = Stopwatch.StartNew();
        var built = TaskCardIndexProjection.BuildFromBoard(synthetic);
        sw.Stop();
        var allocated = GC.GetTotalMemory(false) - beforeMem;
        Assert.Equal(10000, built.Cards.Count);
        Assert.Equal(10000, built.TreeDigest.TotalNodes);
        Assert.Equal(10000, built.TreeDigest.VisibleNodes);
        Assert.Equal(100, built.TreeDigest.RootCount);
        Assert.Equal(1000, built.TreeDigest.BlockedCount);
        Assert.Equal(5000, built.TreeDigest.UnassignedCount);
        Assert.Equal(6700, built.TreeDigest.UnfinishedCount);
        Assert.Equal(10000, built.Focus.TotalVisible);
        Assert.True(sw.ElapsedMilliseconds < 5000, $"10k build took {sw.ElapsedMilliseconds}ms");
        Assert.True(allocated < 200L * 1024 * 1024, $"10k build allocated {allocated} bytes");
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, ".moss-team"))) dir = dir.Parent;
        if (dir is not null)
        {
            var target = Path.Combine(dir.FullName, ".moss-team", "tasks", "m129.43");
            Directory.CreateDirectory(target);
            await File.WriteAllTextAsync(Path.Combine(target, "a5-10k-budget.json"), JsonSerializer.Serialize(new { cards = built.Cards.Count, elapsedMs = sw.ElapsedMilliseconds, allocatedBytes = allocated, digest = built.TreeDigest, focus = built.Focus }, new JsonSerializerOptions { WriteIndented = true }));
        }
    }

    [Fact]
    public void Projector_latest_event_rule_and_un_ingested_rejection()
    {
        var older = new ProjectedTaskEvent { EventId = "b", OccurredAtMs = 100, FeedSeq = 9 };
        var newer = new ProjectedTaskEvent { EventId = "a", OccurredAtMs = 101, FeedSeq = 1 };
        Assert.True(ReadModelProjector.CompareLatest(newer, older) > 0);
        var sameTimeHighSeq = new ProjectedTaskEvent { EventId = "a", OccurredAtMs = 100, FeedSeq = 10 };
        Assert.True(ReadModelProjector.CompareLatest(sameTimeHighSeq, older) > 0);
        var sameTimeSameSeq = new ProjectedTaskEvent { EventId = "c", OccurredAtMs = 100, FeedSeq = 9 };
        Assert.True(ReadModelProjector.CompareLatest(sameTimeSameSeq, older) > 0);
        var sourceEnvelope = new TeamEventRecord { EventId = "evt-x", EventType = "task.created", TypeVersion = 1, OccurredAtMs = 1, FeedSeq = 0, SourceGrainKey = "team/team1/task/m1", StreamId = "task:m1", AggregateType = "task", AggregateId = "m1", PanelVisible = true, PayloadJson = "{}" };
        var ex = Assert.Throws<OutboxContractException>(() => ReadModelProjector.Project(sourceEnvelope));
        Assert.Equal("projection_un_ingested", ex.Code);
        var state = new TaskCardIndexState();
        TaskCardIndexOps.ApplyIncremental(state, new ProjectedTaskEvent { EventId = "hidden", EventType = "team.feature.changed", PanelVisible = false, FeedSeq = 1, OccurredAtMs = 100 });
        Assert.Empty(state.RecentEvents);
        Assert.Empty(state.LatestByTask);
    }

    private static string FindWorkspaceRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "contracts", "audit", "v1", "domain-events", "whitelist.json"))) dir = dir.Parent;
        Assert.NotNull(dir);
        return dir!.FullName;
    }

    private static List<string> WhitelistPayloadFields(string eventType)
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(FindWorkspaceRoot(), "contracts", "audit", "v1", "domain-events", "whitelist.json")));
        return doc.RootElement.GetProperty("events").GetProperty(eventType).GetProperty("allowedPayloadFields").EnumerateArray().Select(e => e.GetString()!).ToList();
    }

    private static List<string> LoadAuditWhitelistForbidden(string eventType)
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(FindWorkspaceRoot(), "contracts", "audit", "v1", "domain-events", "whitelist.json")));
        return doc.RootElement.GetProperty("events").GetProperty(eventType).GetProperty("forbiddenFields").EnumerateArray().Select(e => e.GetString()!).ToList();
    }

    private static List<string> AuditPayloadFieldNames(AuditDomainFactInput input)
    {
        var names = new List<string>();
        if (input.EventType == "task.created")
        {
            if (input.TaskId is not null) names.Add("taskId");
            if (input.Kind is not null) names.Add("kind");
            if (input.Status is not null) names.Add("status");
            if (input.Weight is not null) names.Add("weight");
        }
        else if (input.EventType == "task.field.changed")
        {
            if (input.TaskId is not null) names.Add("taskId");
            if (input.Field is not null) names.Add("field");
        }
        else if (input.EventType == "task.comment.added")
        {
            if (input.CommentId is not null) names.Add("commentId");
            if (input.TextLength is not null) names.Add("textLength");
            if (input.TextSha256 is not null) names.Add("textSha256");
        }
        else if (input.EventType == "discussion.updated")
        {
            if (input.Round is not null) names.Add("round");
            if (input.Revision is not null) names.Add("revision");
            if (input.TotalCount is not null) names.Add("totalCount");
            if (input.PendingCount is not null) names.Add("pendingCount");
            if (input.AwaitingLeaderCount is not null) names.Add("awaitingLeaderCount");
            if (input.Status is not null) names.Add("status");
        }
        return names;
    }

    [Fact]
    public void Audit_mapper_matches_m129_60_whitelist_and_forbids_mode_for_all_supported_events()
    {
        Assert.Equal(new[] { "taskId", "kind", "status", "weight" }, WhitelistPayloadFields("task.created").ToArray());
        Assert.Equal(new[] { "taskId", "changed.field" }, WhitelistPayloadFields("task.field.changed").ToArray());
        Assert.Equal(new[] { "commentId", "textLength", "textSha256" }, WhitelistPayloadFields("task.comment.added").ToArray());
        Assert.Equal(new[] { "round", "revision", "totalCount", "pendingCount", "awaitingLeaderCount", "status" }, WhitelistPayloadFields("discussion.updated").ToArray());
        Assert.Contains("mode", LoadAuditWhitelistForbidden("discussion.updated"));
        var records = new List<TeamEventRecord>
        {
            new() { EventId = "evt-audit-1", EventType = "task.created", TypeVersion = 1, OccurredAtMs = 100, FeedSeq = 1, SourceGrainKey = "team/team1/task/m1", StreamId = "task:m1", AggregateType = "task", AggregateId = "m1", PanelVisible = true, PayloadJson = "{\"kind\":\"impl\",\"parentId\":null,\"status\":\"todo\",\"taskId\":\"m1\",\"weight\":3}" },
            new() { EventId = "evt-audit-2", EventType = "task.field.changed", TypeVersion = 1, OccurredAtMs = 101, FeedSeq = 2, SourceGrainKey = "team/team1/task/m1", StreamId = "task:m1", AggregateType = "task", AggregateId = "m1", PanelVisible = true, PayloadJson = "{\"changed\":{\"field\":\"title\",\"valuePreview\":\"secret\"},\"taskId\":\"m1\"}" },
            new() { EventId = "evt-audit-3", EventType = "task.comment.added", TypeVersion = 1, OccurredAtMs = 102, FeedSeq = 3, SourceGrainKey = "team/team1/task/m1/comments", StreamId = "task:m1", AggregateType = "task", AggregateId = "m1", PanelVisible = true, PayloadJson = "{\"authorRef\":\"session:forbidden\",\"commentId\":\"c1\",\"editedAt\":null,\"removedBy\":null,\"textLength\":12,\"textPreview\":\"forbidden\",\"textSha256\":\"" + new string('b', 64) + "\"}" },
            new() { EventId = "evt-audit-4", EventType = "discussion.updated", TypeVersion = 1, OccurredAtMs = 103, FeedSeq = 4, SourceGrainKey = "team/team1/discussion", StreamId = "discussion:team1", AggregateType = "discussion", AggregateId = "team1", PanelVisible = true, PayloadJson = "{\"awaitingLeaderCount\":1,\"mode\":\"review\",\"pendingCount\":2,\"revision\":4,\"round\":2,\"status\":\"active\",\"totalCount\":5}" },
        };
        Assert.Equal(new[] { "taskId", "kind", "status", "weight" }, AuditPayloadFieldNames(ReadModelProjector.ProjectAuditInput(records[0])!).ToArray());
        Assert.Equal(new[] { "taskId", "field" }, AuditPayloadFieldNames(ReadModelProjector.ProjectAuditInput(records[1])!).ToArray());
        Assert.Equal(new[] { "commentId", "textLength", "textSha256" }, AuditPayloadFieldNames(ReadModelProjector.ProjectAuditInput(records[2])!).ToArray());
        var discussionInput = ReadModelProjector.ProjectAuditInput(records[3])!;
        Assert.Equal(new[] { "round", "revision", "totalCount", "pendingCount", "awaitingLeaderCount", "status" }, AuditPayloadFieldNames(discussionInput).ToArray());
        Assert.Null(typeof(AuditDomainFactInput).GetProperty("Mode"));
        Assert.Equal("team1", discussionInput.TeamId);
        Assert.Null(discussionInput.TaskId);
        using var schema = JsonDocument.Parse(File.ReadAllText(Path.Combine(FindWorkspaceRoot(), "contracts", "audit", "v1", "domain-events", "s2", "discussion.updated.schema.json")));
        Assert.False(schema.RootElement.GetProperty("additionalProperties").GetBoolean());
        var schemaProperties = schema.RootElement.GetProperty("properties").EnumerateObject().Select(p => p.Name).OrderBy(x => x, StringComparer.Ordinal).ToList();
        Assert.Equal(new[] { "awaitingLeaderCount", "pendingCount", "revision", "round", "status", "totalCount" }, schemaProperties.ToArray());
        foreach (var input in records.Select(r => ReadModelProjector.ProjectAuditInput(r)!).Where(a => a is not null))
        {
            var json = JsonSerializer.Serialize(input);
            using var doc = JsonDocument.Parse(json);
            var props = doc.RootElement.EnumerateObject().Select(p => p.Name.ToLowerInvariant()).ToHashSet();
            Assert.DoesNotContain("mode", props);
            foreach (var forbidden in LoadAuditWhitelistForbidden(input.EventType)) Assert.DoesNotContain(forbidden.ToLowerInvariant(), props);
        }
        var modeReview = ReadModelProjector.Project(records[3]);
        Assert.Equal("review", modeReview.DiscussionMode);
        Assert.DoesNotContain("\"Mode\"", JsonSerializer.Serialize(modeReview.AuditInput));
        Assert.DoesNotContain("\"mode\"", JsonSerializer.Serialize(modeReview.AuditInput).ToLowerInvariant());
    }

    [Fact]
    public async Task Enrichment_failure_does_not_advance_cursor_or_claim_fresh_and_retry_recovers()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        var root = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a5-fail-root", Title = "Fail Root", Kind = "impl", Weight = 3, Status = "todo" });
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var payload = "{\"changed\":{\"field\":\"agent\",\"valuePreview\":\"agent-x\"},\"taskId\":\"" + root.TaskId + "\"}";
        var evt = Event("task.field.changed", payload, $"team/team1/task/{root.TaskId}", $"task:{root.TaskId}", 1, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 5000, eventId: "evt-a5-fail-enrich");
        Assert.True((await feed.IngestBatchAsync(new TeamEventIngestRequest { BatchId = "a5-fail-enrich-batch", SourceGrainKey = evt.SourceGrainKey, StreamId = evt.StreamId, Entries = new List<OutboxEnvelope> { evt } })).Accepted);
        var index = host.Grains.GetGrain<ITaskCardIndexGrain>("team/team1/task-card-index");
        var baseline = await index.RebuildAsync();
        Assert.True(baseline.Success, baseline.ErrorCode);
        Assert.Equal(1, baseline.ThroughFeedSeq);
        var oldHook = ReadModelTestHooks.BeforeTaskCardRead;
        try
        {
            var payload2 = "{\"changed\":{\"field\":\"agent\",\"valuePreview\":\"agent-y\"},\"taskId\":\"" + root.TaskId + "\"}";
            var evt2 = Event("task.field.changed", payload2, "team/team1/fail-source-2", $"task:{root.TaskId}", 1, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 9000, eventId: "evt-a5-fail-enrich-2");
            Assert.True((await feed.IngestBatchAsync(new TeamEventIngestRequest { BatchId = "a5-fail-enrich-batch-2", SourceGrainKey = evt2.SourceGrainKey, StreamId = evt2.StreamId, Entries = new List<OutboxEnvelope> { evt2 } })).Accepted);
            ReadModelTestHooks.BeforeTaskCardRead = id => id == root.TaskId ? new InvalidOperationException("inject-enrich") : null;
            var failedSync = await index.SyncFromFeedAsync(new ProjectionSyncRequest());
            Assert.True(failedSync.Stale);
            Assert.Equal(0, failedSync.AppliedEvents);
            Assert.Equal(1, failedSync.ThroughFeedSeq);
            Assert.Equal("task_enrichment_failed", failedSync.ErrorCode);
            Assert.Equal("task_enrichment_failed", failedSync.StaleReason);
            var statusAfterFailure = await index.GetStatusAsync();
            Assert.True(statusAfterFailure.Stale);
            Assert.Equal("task_enrichment_failed", statusAfterFailure.StaleReason);
            Assert.Equal(1, statusAfterFailure.ThroughFeedSeq);
            ReadModelTestHooks.BeforeTaskCardRead = null;
            var recoveredSync = await index.SyncFromFeedAsync(new ProjectionSyncRequest());
            Assert.False(recoveredSync.Stale);
            Assert.Equal(2, recoveredSync.ThroughFeedSeq);
            Assert.Equal(1, recoveredSync.AppliedEvents);
            var cardAfterRetry = await index.GetCardAsync(root.TaskId);
            Assert.Equal("evt-a5-fail-enrich-2", cardAfterRetry!.LatestEvent!.EventId);

            ReadModelTestHooks.BeforeTaskCardRead = id => id == root.TaskId ? new InvalidOperationException("inject-enrich") : null;
            var failed = await index.RebuildAsync();
            Assert.False(failed.Success);
            Assert.True(failed.Stale);
            Assert.Equal("task_enrichment_failed", failed.ErrorCode);
            Assert.Equal("rebuild_task_enrichment_failed", failed.StaleReason);
            Assert.Equal(2, failed.ThroughFeedSeq);
            Assert.Equal(2, (await index.GetStatusAsync()).ThroughFeedSeq);
            ReadModelTestHooks.BeforeTaskCardRead = null;
            var recoveredRebuild = await index.RebuildAsync();
            Assert.True(recoveredRebuild.Success);
            Assert.False(recoveredRebuild.Stale);
            Assert.Equal(2, recoveredRebuild.ThroughFeedSeq);
            var cardAfterRebuild = await index.GetCardAsync(root.TaskId);
            Assert.Equal("evt-a5-fail-enrich-2", cardAfterRebuild!.LatestEvent!.EventId);
        }
        finally { ReadModelTestHooks.BeforeTaskCardRead = oldHook; }
    }

    [Fact]
    public async Task Big_board_513_enriches_only_changed_tasks_and_rebuild_matches_authority_fields()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartHostAsync(ws);
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        var root = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "a5-big-root", Title = "Big Root", Kind = "scenario", Weight = 4, Status = "todo" });
        var ids = new List<string>();
        for (var i = 1; i <= 512; i++)
        {
            var created = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = $"a5-big-{i}", ParentId = root.TaskId, Title = $"Task {i}", Kind = "impl", Weight = 2, Status = "todo" });
            ids.Add(created.TaskId);
        }
        Assert.Equal(512, ids.Count);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var index = host.Grains.GetGrain<ITaskCardIndexGrain>("team/team1/task-card-index");
        var initial = await index.SyncFromFeedAsync(new ProjectionSyncRequest { MaxPages = 8 });
        Assert.False(initial.Stale, initial.StaleReason);
        var initialStatus = await index.GetStatusAsync();
        Assert.True(initialStatus.Built);
        Assert.Equal(513, initialStatus.CardCount);
        Assert.Equal(0, initialStatus.ThroughFeedSeq);

        var firstId = ids[0];
        var secondId = ids[1];
        var delayedUntil = DateTimeOffset.UtcNow.AddHours(2).ToUnixTimeMilliseconds();
        var task1 = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", firstId));
        await task1.UpdateTaskFieldsAsync(new TaskFieldPatchRequest
        {
            CommandId = "a5-big-update-1", TaskId = firstId, Title = "Big Updated A5", Agent = "agent-big", Blocked = true, BlockReason = "waiting for user",
            BlockedBy = "member-7", WaitFor = new List<string> { "user" }, DelayedUntilMs = delayedUntil, Refs = new List<string> { "tasks/x" },
            OwnerMemberId = "owner-1", OwnerSessionId = "sess-owner", PreTask = new List<string> { secondId },
        });
        await DrainTaskOutboxAsync(host, task1, TeamKeys.TaskKey("team1", firstId), "lease-a5-big-1");
        var task2 = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", secondId));
        var started = await task2.StartTaskAsync(new TaskStartRequest { CommandId = "a5-big-start-2", TaskId = secondId });
        Assert.Equal("inprocess", started.Status);
        await DrainTaskOutboxAsync(host, task2, TeamKeys.TaskKey("team1", secondId), "lease-a5-big-2");

        var oldHook = ReadModelTestHooks.BeforeTaskCardRead;
        var incrementalReads = new List<string>();
        try
        {
            ReadModelTestHooks.BeforeTaskCardRead = id => { incrementalReads.Add(id); return null; };
            var incremental = await index.SyncFromFeedAsync(new ProjectionSyncRequest { PageEvents = 64 });
            Assert.False(incremental.Stale, incremental.StaleReason);
            Assert.True(incremental.AppliedEvents >= 2);
            Assert.Equal((await feed.GetStatusAsync()).FeedSeq, incremental.ThroughFeedSeq);
            Assert.Contains(firstId, incrementalReads);
            Assert.True(incrementalReads.Distinct(StringComparer.Ordinal).Count() <= 16, $"incremental point reads were {incrementalReads.Distinct().Count()}");
            var card1 = await index.GetCardAsync(firstId);
            Assert.NotNull(card1);
            Assert.Equal("Big Updated A5", card1!.TitleShort);
            Assert.Equal("agent-big", card1.Agent);
            Assert.True(card1.Blocked);
            Assert.Equal("member-7", card1.BlockedBy);
            Assert.Contains("user", card1.WaitFor);
            Assert.Equal(1, card1.WaitForCount);
            Assert.Equal(delayedUntil, card1.DelayedUntilMs);
            Assert.Equal(1, card1.RefsCount);
            Assert.Equal("owner-1", card1.OwnerMemberId);
            Assert.Equal("sess-owner", card1.OwnerSessionId);
            Assert.Equal(new[] { secondId }, card1.PreTask.ToArray());
            var card2 = await index.GetCardAsync(secondId);
            Assert.NotNull(card2);
            Assert.Equal("inprocess", card2!.Status);
            var incrementalSnapshot = await index.GetSnapshotAsync(200);
            Assert.True(incrementalSnapshot.TaskCardsTruncated);
            Assert.Equal(313, incrementalSnapshot.TaskCardsOmittedCount);
            var incrementalCard1 = JsonSerializer.Serialize(card1);
            var incrementalCard2 = JsonSerializer.Serialize(card2);

            var rebuildReads = new List<string>();
            ReadModelTestHooks.BeforeTaskCardRead = id => { rebuildReads.Add(id); return null; };
            var rebuilt = await index.RebuildAsync();
            Assert.True(rebuilt.Success, rebuilt.ErrorCode);
            Assert.False(rebuilt.Stale);
            Assert.Equal(513, rebuilt.CardCount);
            Assert.True(rebuildReads.Distinct(StringComparer.Ordinal).Count() >= 513, $"rebuild point reads {rebuildReads.Distinct().Count()}");
            var rebuiltCard1 = await index.GetCardAsync(firstId);
            var rebuiltCard2 = await index.GetCardAsync(secondId);
            Assert.Equal(incrementalCard1, JsonSerializer.Serialize(rebuiltCard1));
            Assert.Equal(incrementalCard2, JsonSerializer.Serialize(rebuiltCard2));
            var rebuiltSnapshot = await index.GetSnapshotAsync(200);
            Assert.Equal(SnapshotComparable(incrementalSnapshot), SnapshotComparable(rebuiltSnapshot));
        }
        finally { ReadModelTestHooks.BeforeTaskCardRead = oldHook; }
    }

    [Fact]
    public void A5_runtime_file_is_derived_only_without_authority_writes_or_business_sql()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "dotnet", "src", "Platform", "ReadModels.cs"))) dir = dir.Parent;
        Assert.NotNull(dir);
        var text = File.ReadAllText(Path.Combine(dir!.FullName, "dotnet", "src", "Platform", "ReadModels.cs"));
        Assert.Contains("GetBoardAsync", text);
        Assert.Contains("GetCardAsync", text);
        Assert.Contains("ReadEventsAsync", text);
        Assert.DoesNotContain("ITransactionalState", text);
        Assert.DoesNotContain("PerformUpdate", text);
        Assert.DoesNotContain("PerformRead", text);
        Assert.DoesNotContain("ApplyTaskProjectionAsync", text);
        Assert.DoesNotContain("UpdateTaskFieldsAsync", text);
        Assert.DoesNotContain("CreateTaskAsync", text);
        Assert.DoesNotContain("MoveTaskAsync", text);
        Assert.DoesNotContain("AckOutboxAsync", text);
        Assert.DoesNotContain("MemoryGrainStorage", text);
        Assert.DoesNotContain("DbContext", text);
        Assert.DoesNotContain("CREATE TABLE", text);
        Assert.DoesNotContain("ALTER TABLE", text);
    }
}
