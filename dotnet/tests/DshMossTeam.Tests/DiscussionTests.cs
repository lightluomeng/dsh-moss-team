using System.Text;
using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class DiscussionTests
{
    private static readonly DiscussionActor Leader = DiscussionActor.Session("sess-leader");
    private static readonly DiscussionActor Member = DiscussionActor.Session("sess-dev");
    private static readonly DiscussionActor Outsider = DiscussionActor.Session("sess-stranger");
    private static readonly DiscussionActor User = DiscussionActor.User("owner-user");

    private static async Task<HostHandle> StartTeamAsync(TestWorkspace ws, string teamId = "team1")
    {
        DiscussionOutboxTestHooks.AllowDirectRead = true;
        DiscussionOutboxTestHooks.TestSnapshots.Clear();
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = teamId, WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync(teamId);
        var leader = await host.Commands.BindLeaderWithCasAsync(teamId, "sess-leader", initial.LeaderEpoch, reason: "test-setup");
        await host.Commands.UpsertMemberAsync(teamId, "dev-1", "Developer One", "member", "sess-dev", "test-descriptor", null, leader.LeaderEpoch);
        return host;
    }

    private static async Task<List<OutboxEnvelope>> SnapshotAllAsync(IOutboxSource source, string lease = "test-lease", int maxEvents = 128, int maxBytes = 524288)
    {
        var batch = await source.TakeOutboxSnapshotAsync(lease, maxEvents, maxBytes);
        return batch.Entries;
    }

    private static async Task<OutboxAckResult> AckAllAsync(IOutboxSource source, string lease = "test-lease", long feedSeqStart = 1)
    {
        var batch = await source.TakeOutboxSnapshotAsync(lease, 128, 524288);
        if (batch.IsEmpty) return new OutboxAckResult { Status = "acked", RemainingCount = 0, OutboxEmpty = true };
        var receipts = new List<OutboxDeliveryReceipt>();
        var hashes = new List<string>();
        long feed = feedSeqStart;
        foreach (var entry in batch.Entries)
        {
            receipts.Add(new OutboxDeliveryReceipt { EventId = entry.EventId, LocalSeq = entry.LocalSeq, FeedSeq = feed++, PayloadHash = entry.PayloadHash });
            hashes.Add(entry.PayloadHash);
        }
        return await source.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, lease);
    }

    private static IDiscussionGrain Discussion(HostHandle host, string teamId = "team1") => host.Grains.GetGrain<IDiscussionGrain>(DiscussionKeys.DiscussionKey(teamId));

    private static ITaskCommentGrain Comments(HostHandle host, string taskId, string teamId = "team1") => host.Grains.GetGrain<ITaskCommentGrain>(DiscussionKeys.TaskCommentKey(teamId, taskId));

    private static async Task<DiscussionException> ExpectAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected discussion error '{code}' but call succeeded");
        var error = DiscussionErrors.Find(caught);
        Assert.True(error is not null, $"expected discussion error '{code}', got {caught!.GetType().Name}: {caught.Message}" + (caught.InnerException is null ? "" : " / inner " + caught.InnerException.Message));
        Assert.True(error!.Code == code, $"expected '{code}', got '{error.Code}': {error.Message}");
        return error;
    }

    private static async Task<OutboxContractException> ExpectOutboxAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected outbox error '{code}' but call succeeded");
        OutboxContractException? found = null;
        for (var current = caught; current is not null; current = current.InnerException)
            if (current is OutboxContractException contract) { found = contract; break; }
        Assert.True(found is not null, $"expected outbox error '{code}', got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, found!.Code);
        return found;
    }

    private static DiscussionItemInput Item(string? id, string title, string selection = "single", int optionCount = 2, bool allowOther = true)
    {
        var options = new List<DiscussionOptionInput>();
        for (var i = 1; i <= optionCount; i += 1)
        {
            var decision = i == 1 ? "accept" : i == 2 ? "reject" : "neutral";
            options.Add(new DiscussionOptionInput { Id = $"o{i}", Label = $"Option {i}", Description = $"Description {i}", Decision = decision });
        }
        return new DiscussionItemInput
        {
            Id = id,
            Title = title,
            Context = "Context for " + title,
            SourceRefs = new List<string> { "tasks/m0" },
            Selection = selection,
            AllowOther = allowOther,
            Options = options,
        };
    }

    private static DiscussionWriteCommand Publish(long baseRevision, string commandId, params DiscussionItemInput[] items) => new()
    {
        Action = "publish",
        BaseRevision = baseRevision,
        Mode = "discussion",
        Title = "Round Title",
        Intro = "Round intro",
        Items = items.ToList(),
        CommandId = commandId,
    };

    private static DiscussionAnswerInput Choose(string itemId, params string[] selected) => new() { ItemId = itemId, Kind = "choose", Selected = selected.ToList() };

    private static async Task<List<string>> TablesAsync(string dbPath)
    {
        await using var conn = new SqliteConnection($"Data Source={dbPath};Mode=ReadOnly;Pooling=False");
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name";
        var names = new List<string>();
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync()) names.Add(reader.GetString(0));
        return names;
    }

    private static async Task<byte[]?> GrainPayloadAsync(string dbPath, string grainId)
    {
        await using var conn = new SqliteConnection($"Data Source={dbPath};Mode=ReadOnly;Pooling=False");
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT payload FROM grain_state WHERE grain_id=$g LIMIT 1";
        cmd.Parameters.AddWithValue("$g", grainId);
        var value = await cmd.ExecuteScalarAsync();
        return value as byte[];
    }

    [Fact]
    public async Task Read_permissions_validation_and_no_partial_writes()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartTeamAsync(ws);
        var d = Discussion(host);
        var team = await host.Commands.GetTeamStateAsync("team1");

        var empty = await d.ReadAsync(Leader, new DiscussionReadQuery());
        Assert.False(empty.HasBoard);
        Assert.Equal(0, empty.Revision);
        Assert.Equal(0, empty.Counts.Total);
        Assert.Equal(0, empty.PendingCount);
        Assert.False((await d.ReadAsync(Member, new DiscussionReadQuery())).HasBoard);
        Assert.False((await d.ReadAsync(User, new DiscussionReadQuery())).HasBoard);
        var outsiderRead = await ExpectAsync(() => d.ReadAsync(Outsider, new DiscussionReadQuery()), "forbidden");
        Assert.DoesNotContain("revision", outsiderRead.Message, StringComparison.OrdinalIgnoreCase);

        await ExpectAsync(() => d.WriteAsync(Member, Publish(0, "m1", Item("q1", "Q1"))), "forbidden");
        await ExpectAsync(() => d.WriteAsync(Outsider, Publish(0, "o1", Item("q1", "Q1"))), "forbidden");
        await ExpectAsync(() => d.WriteAsync(User, Publish(0, "u1", Item("q1", "Q1"))), "forbidden");
        var stale = Publish(0, "stale", Item("q1", "Q1"));
        stale.ExpectedLeaderEpoch = team.LeaderEpoch - 1;
        await ExpectAsync(() => d.WriteAsync(Leader, stale), "stale_leader_epoch");

        var missingBase = Publish(0, "nobase", Item("q1", "Q1"));
        missingBase.BaseRevision = null;
        await ExpectAsync(() => d.WriteAsync(Leader, missingBase), "invalid-input");
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "publish", BaseRevision = 0, Mode = "discussion", Title = "T", CommandId = "noitems" }), "items-required");
        var conflict = await ExpectAsync(() => d.WriteAsync(Leader, Publish(5, "conflict", Item("q1", "Q1"))), "revision-conflict");
        Assert.Equal("0", conflict.Details["revision"]);
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "bogus", BaseRevision = 0, CommandId = "bogus" }), "invalid-input");

        var tooMany = Publish(0, "many", Enumerable.Range(1, 51).Select(i => Item($"q{i}", $"Title {i}")).ToArray());
        await ExpectAsync(() => d.WriteAsync(Leader, tooMany), "too-many-items");
        var badOptions = Publish(0, "badopt", new DiscussionItemInput { Id = "q1", Title = "Bad", Selection = "single", Options = new List<DiscussionOptionInput> { new() { Id = "o1", Label = "Only" } } });
        await ExpectAsync(() => d.WriteAsync(Leader, badOptions), "invalid-item");
        var longTitle = Publish(0, "longtitle", Item("q1", "Q1"));
        longTitle.Title = new string('T', 121);
        await ExpectAsync(() => d.WriteAsync(Leader, longTitle), "text-too-long");

        var summary = await d.GetSummaryAsync();
        Assert.False(summary.HasBoard);
        Assert.Equal(0, summary.Revision);
        var emptyBatch = await d.TakeOutboxSnapshotAsync("lease-empty", 10, 4096);
        Assert.True(emptyBatch.IsEmpty);
        Assert.Empty(emptyBatch.Entries);
        DiscussionOutboxTestHooks.AllowDirectRead = false;
        var rebuilding = await ExpectOutboxAsync(() => d.TakeOutboxSnapshotAsync("lease-rebuilding", 10, 4096), OutboxErrorCodes.SnapshotRebuilding);
        Assert.True(rebuilding.Retryable);
        var commentRebuilding = await ExpectOutboxAsync(() => Comments(host, "t-empty").TakeOutboxSnapshotAsync("lease-rebuilding", 10, 4096), OutboxErrorCodes.SnapshotRebuilding);
        Assert.True(commentRebuilding.Retryable);
        DiscussionOutboxTestHooks.AllowDirectRead = true;
    }

    [Fact]
    public async Task Publish_patch_answers_dispose_counts_and_archive_round_semantics()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartTeamAsync(ws);
        var d = Discussion(host);
        var teamBefore = await host.Commands.GetTeamStateAsync("team1");

        var published = await d.WriteAsync(Leader, Publish(0, "pub-1", Item("q1", "First question"), Item("q2", "Second question", "multi", 3)));
        Assert.Equal("publish", published.Action);
        Assert.Equal(1, published.Revision);
        Assert.Equal(1, published.Round);
        Assert.Equal(new[] { "q1", "q2" }, published.ItemIds);
        Assert.Equal(2, published.Counts.Items);
        Assert.Equal(2, published.PendingCount);
        Assert.Equal(0, published.AwaitingLeaderCount);
        Assert.False(published.Replayed);

        var replay = await d.WriteAsync(Leader, Publish(0, "pub-1", Item("q1", "First question"), Item("q2", "Second question", "multi", 3)));
        Assert.True(replay.Replayed);
        Assert.Equal(1, replay.Revision);
        Assert.Equal(1, replay.Round);
        var conflictCmd = Publish(0, "pub-1", Item("q1", "Changed title"));
        await ExpectAsync(() => d.WriteAsync(Leader, conflictCmd), "command-id-conflict");

        var read1 = await d.ReadAsync(Leader, new DiscussionReadQuery());
        Assert.True(read1.HasBoard);
        Assert.Equal(1, read1.Round);
        Assert.False(read1.IsArchived);
        Assert.Equal(1, read1.Revision);
        Assert.Equal(2, read1.Counts.Pending);
        Assert.Equal(2, read1.Page.Items.Count);
        Assert.Equal("single", read1.Page.Items[0].Selection);
        Assert.True(read1.Page.Items[0].AllowOther);
        Assert.Equal("pending", read1.Page.Items[0].DisplayState);
        Assert.True((await d.ReadAsync(Member, new DiscussionReadQuery())).HasBoard);
        Assert.True((await d.ReadAsync(User, new DiscussionReadQuery())).HasBoard);
        await ExpectAsync(() => d.WriteAsync(Member, new DiscussionWriteCommand { Action = "patch", BaseRevision = 1, Title = "Nope", CommandId = "member-patch" }), "forbidden");

        var answer = await d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 1,
            CommandId = "ans-1",
            Answers = new List<DiscussionAnswerInput>
            {
                Choose("q1", "o1"),
                new() { ItemId = "q2", Kind = "choose", Selected = new List<string> { "o1", "o2" }, Note = "both" },
            },
        });
        Assert.Equal("answer", answer.Action);
        Assert.Equal(2, answer.Revision);
        Assert.Equal(2, answer.Answers.Received);
        Assert.Equal(new[] { "q1", "q2" }, answer.Answers.ItemIds);
        Assert.Equal(2, answer.Counts.Answered);
        Assert.Equal(0, answer.PendingCount);
        Assert.Equal(2, answer.AwaitingLeaderCount);
        await ExpectAsync(() => d.AnswerAsync(Member, new DiscussionAnswerCommand { BaseRevision = 2, CommandId = "member-ans", Answers = new List<DiscussionAnswerInput> { Choose("q1", "o1") } }), "forbidden");
        await ExpectAsync(() => d.AnswerAsync(User, new DiscussionAnswerCommand { BaseRevision = 1, CommandId = "old-base", Answers = new List<DiscussionAnswerInput> { Choose("q1", "o1") } }), "revision-conflict");
        await ExpectAsync(() => d.AnswerAsync(User, new DiscussionAnswerCommand { BaseRevision = 2, CommandId = "bad-answer", Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q1", Kind = "choose", Selected = new List<string> { "o1", "o2" } } } }), "invalid-answer");
        await ExpectAsync(() => d.AnswerAsync(User, new DiscussionAnswerCommand { BaseRevision = 2, CommandId = "bad-explain", Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q1", Kind = "explain", Selected = new List<string> { "o1" } } } }), "invalid-answer");
        await ExpectAsync(() => d.AnswerAsync(User, new DiscussionAnswerCommand { BaseRevision = 2, CommandId = "no-item", Answers = new List<DiscussionAnswerInput> { Choose("q404", "o1") } }), "item-not-found");

        var changed = await d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 2,
            CommandId = "ans-2",
            Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q1", Kind = "choose", Selected = new List<string> { "other" }, OtherText = "custom answer", Note = "note" } },
        });
        Assert.Equal(3, changed.Revision);
        var read3 = await d.ReadAsync(Leader, new DiscussionReadQuery());
        var q1View = read3.Page.Items.Single(i => i.Id == "q1");
        Assert.Equal(2, q1View.AnswerRevision);
        Assert.Equal("custom answer", q1View.Answer!.OtherText);
        Assert.Equal("answered", q1View.DisplayState);

        var unchanged = await d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 3,
            CommandId = "ans-3",
            Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q1", Kind = "choose", Selected = new List<string> { "other" }, OtherText = "custom answer", Note = "note" } },
        });
        Assert.True(unchanged.Unchanged);
        Assert.Equal(3, unchanged.Revision);
        var replayAns = await d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 3,
            CommandId = "ans-3",
            Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q1", Kind = "choose", Selected = new List<string> { "other" }, OtherText = "custom answer", Note = "note" } },
        });
        Assert.True(replayAns.Replayed);
        Assert.True(replayAns.Unchanged);
        Assert.Equal(3, replayAns.Revision);

        var resolved = await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "resolve", BaseRevision = 3, ItemIds = new List<string> { "q1" }, Resolution = "approved", CommandId = "res-1" });
        Assert.Equal(4, resolved.Revision);
        Assert.Equal(1, resolved.Counts.Resolved);
        Assert.Equal(1, resolved.AwaitingLeaderCount);
        var kept = await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "keep", BaseRevision = 4, ItemIds = new List<string> { "q2" }, Note = "keep for now", CommandId = "keep-1" });
        Assert.Equal(5, kept.Revision);
        Assert.Equal(1, kept.AwaitingLeaderCount);
        var keptAgain = await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "keep", BaseRevision = 5, ItemIds = new List<string> { "q2" }, Note = "keep for now", CommandId = "keep-2" });
        Assert.True(keptAgain.Unchanged);
        Assert.Equal(5, keptAgain.Revision);
        var removed = await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "remove", BaseRevision = 5, ItemIds = new List<string> { "q1" }, Reason = "removed", CommandId = "rm-1" });
        Assert.Equal(6, removed.Revision);
        Assert.Equal(1, removed.Counts.Removed);
        Assert.Equal(0, removed.Counts.Resolved);
        Assert.Equal(1, removed.AwaitingLeaderCount);
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "remove", BaseRevision = 6, ItemIds = new List<string> { "q404" }, CommandId = "rm-404" }), "item-not-found");

        var read6 = await d.ReadAsync(Leader, new DiscussionReadQuery());
        Assert.Equal(6, read6.Revision);
        Assert.Equal("removed", read6.Page.Items.Single(i => i.Id == "q1").DisplayState);
        Assert.Equal("kept", read6.Page.Items.Single(i => i.Id == "q2").Disposition);
        Assert.Equal(6, (await d.ReadAsync(Leader, new DiscussionReadQuery())).Revision);

        var patch = await d.WriteAsync(Leader, new DiscussionWriteCommand
        {
            Action = "patch",
            BaseRevision = 6,
            Title = "Updated Round",
            Intro = "Updated intro",
            ExpiresAtSpecified = true,
            ExpiresAt = "2026-12-31T00:00:00.000Z",
            AddItems = new List<DiscussionItemInput> { Item("q3", "Third question") },
            CommandId = "patch-1",
        });
        Assert.Equal(7, patch.Revision);
        Assert.Equal(new[] { "q3" }, patch.ItemIds);
        Assert.Equal(3, patch.Counts.Items);
        Assert.Equal(1, patch.Counts.Pending);
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "resolve", BaseRevision = 7, ItemIds = new List<string> { "q3" }, CommandId = "res-unanswered" }), "item-not-answered");
        var read7 = await d.ReadAsync(Leader, new DiscussionReadQuery());
        Assert.Equal("Updated Round", read7.Rounds.Single().Title);
        Assert.Equal("2026-12-31T00:00:00.000Z", read7.Rounds.Single().ExpiresAt);
        Assert.False(string.IsNullOrEmpty(read7.Page.Items.Single(i => i.Id == "q3").Context));

        var published2 = await d.WriteAsync(Leader, Publish(7, "pub-2", Item("q10", "Next round question")));
        Assert.Equal(8, published2.Revision);
        Assert.Equal(2, published2.Round);
        Assert.True(published2.Republished);
        Assert.Equal(1, published2.Counts.Pending);
        var oldRead = await d.ReadAsync(Leader, new DiscussionReadQuery { Round = 1, IncludeArchived = true });
        Assert.True(oldRead.IsArchived);
        Assert.Equal(1, oldRead.Round);
        Assert.Equal("Updated Round", oldRead.Rounds.Single(r => r.Round == 1).Title);
        Assert.Equal(3, oldRead.Page.Items.Count);
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 8, Round = 1, Title = "Nope", CommandId = "arch-patch-2" }), "round-immutable");
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "resolve", BaseRevision = 8, Round = 1, ItemIds = new List<string> { "q1" }, CommandId = "arch-resolve" }), "round-immutable");
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 7, Title = "Stale", CommandId = "stale-patch" }), "revision-conflict");
        var allRounds = await d.ReadAsync(Leader, new DiscussionReadQuery { IncludeArchived = true });
        Assert.Equal(2, allRounds.Rounds.Count);
        Assert.True(allRounds.Rounds.Single(r => r.Round == 1).Archived);
        Assert.False(allRounds.Rounds.Single(r => r.Round == 2).Archived);
        Assert.Equal(2, allRounds.Round);

        var events = await SnapshotAllAsync(d);
        Assert.Equal(8, events.Count);
        Assert.Equal(Enumerable.Range(1, 8).Select(i => (ulong)i), events.Select(e => e.LocalSeq));
        Assert.All(events, e => Assert.Equal("discussion.updated", e.EventType));
        Assert.All(events, e => Assert.Equal(1, e.TypeVersion));
        Assert.All(events, e => Assert.Equal("team/team1/discussion", e.SourceGrainKey));
        Assert.All(events, e => Assert.Equal("discussion:team1", e.StreamId));
        Assert.All(events, e => Assert.True(e.ActorKind is "session" or "user"));
        Assert.All(events.Where(e => e.ActorKind == "session"), e => Assert.Equal("sess-leader", e.ActorSessionId));
        Assert.All(events.Where(e => e.ActorKind == "user"), e => Assert.Equal("owner-user", e.ActorSessionId));
        Assert.All(events, e => Assert.False(string.IsNullOrWhiteSpace(e.CommandId)));
        var answerEvent = events[1];
        Assert.Equal("user", answerEvent.ActorKind);
        Assert.Equal("owner-user", answerEvent.ActorSessionId);
        Assert.Equal("ans-1", answerEvent.CommandId);
        var firstPayload = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(events[0].PayloadJson)!;
        Assert.Equal(new[] { "awaitingLeaderCount", "mode", "pendingCount", "revision", "round", "status", "totalCount" }, firstPayload.Keys.OrderBy(k => k, StringComparer.Ordinal));
        Assert.Equal(1, firstPayload["round"].GetInt32());
        Assert.Equal(1, firstPayload["revision"].GetInt64());
        Assert.Equal(2, firstPayload["totalCount"].GetInt32());
        Assert.Equal(2, firstPayload["pendingCount"].GetInt32());
        Assert.Equal(0, firstPayload["awaitingLeaderCount"].GetInt32());
        Assert.Equal("active", firstPayload["status"].GetString());
        var lastPayload = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(events[^1].PayloadJson)!;
        Assert.Equal(2, lastPayload["round"].GetInt32());
        Assert.Equal(8, lastPayload["revision"].GetInt64());
        Assert.Equal(1, lastPayload["totalCount"].GetInt32());
        Assert.Equal(1, lastPayload["pendingCount"].GetInt32());
        Assert.All(events, e => Assert.DoesNotContain("custom answer", e.PayloadJson));
        Assert.All(events, e => Assert.DoesNotContain("Next round question", e.PayloadJson));
        Assert.All(events, e => Assert.Equal(OutboxCanonicalizer.PayloadHash(e.PayloadJson), e.PayloadHash));
        var sourceEvents = events.Select(DiscussionProjector.ToSourceLatestEvent).ToList();
        Assert.All(sourceEvents, e => Assert.Null(e.FeedSeq));
        Assert.All(sourceEvents, e => Assert.False(e.Ingested));
        Assert.Null(DiscussionProjector.PickLatestEvent(sourceEvents));
        var ingested = events.Select((e, i) => DiscussionProjector.ToIngestedLatestEvent(e, 100 + i)).ToList();
        var latest = DiscussionProjector.PickLatestEvent(ingested);
        Assert.NotNull(latest);
        Assert.Equal(events[^1].EventId, latest!.EventId);
        Assert.Equal(107, latest.FeedSeq);
        Assert.Equal("sess-leader", latest.By);
        Assert.Equal("discussion", latest.AggregateType);
        Assert.Equal("team", latest.StreamScope);
        Assert.Null(latest.TaskId);
        var discussionFact = DiscussionProjector.ProjectAuditFact(latest);
        Assert.NotNull(discussionFact);
        Assert.Equal("discussion.updated", discussionFact!.EventType);
        Assert.Equal("team1", discussionFact.TeamId);
        Assert.Equal(2, discussionFact.Round);
        Assert.Equal(8, discussionFact.Revision);
        Assert.Equal(1, discussionFact.TotalCount);
        Assert.Equal(1, discussionFact.PendingCount);
        Assert.Equal(0, discussionFact.AwaitingLeaderCount);
        Assert.Equal("active", discussionFact.Status);
        Assert.Equal("", discussionFact.TaskId);
        Assert.Equal(107, discussionFact.FeedSeq);
        Assert.NotNull(discussionFact.Summary);
        Assert.True(discussionFact.Summary!.Available);
        Assert.True(discussionFact.Summary.HasActiveRound);
        Assert.Equal(2, discussionFact.Summary.Round);
        Assert.Equal(8, discussionFact.Summary.Revision);
        Assert.Equal(1, discussionFact.Summary.Total);
        Assert.Equal(1, discussionFact.Summary.Pending);
        Assert.Equal(0, discussionFact.Summary.AwaitingLeader);
        Assert.Equal("active", discussionFact.Summary.Status);
        Assert.Equal(latest.OccurredAtMs, discussionFact.Summary.ObservedAtMs);
        Assert.Null(discussionFact.Summary.Counts);
        var discussionFactJson = JsonSerializer.Serialize(discussionFact);
        Assert.DoesNotContain("Round Title", discussionFactJson);
        Assert.DoesNotContain("custom answer", discussionFactJson);
        Assert.DoesNotContain("preview", discussionFactJson);
        Assert.DoesNotContain("mode", discussionFactJson);
        Assert.DoesNotContain("answers", discussionFactJson);
        Assert.Null(DiscussionProjector.ProjectAuditFact(DiscussionProjector.ToSourceLatestEvent(events[^1])));
        var answerFact = DiscussionProjector.ProjectAuditFact(ingested[1]);
        Assert.NotNull(answerFact);
        Assert.Equal(1, answerFact!.Round);
        Assert.Equal(2, answerFact.Revision);
        using var answerPayloadDoc = JsonDocument.Parse(events[1].PayloadJson);
        var answerPayload = answerPayloadDoc.RootElement;
        Assert.Equal(answerPayload.GetProperty("totalCount").GetInt32(), answerFact.TotalCount);
        Assert.Equal(answerPayload.GetProperty("pendingCount").GetInt32(), answerFact.PendingCount);
        Assert.Equal(answerPayload.GetProperty("awaitingLeaderCount").GetInt32(), answerFact.AwaitingLeaderCount);
        Assert.Equal("active", answerFact.Status);
        Assert.Equal(answerFact.TotalCount, answerFact.Summary!.Total);
        Assert.Equal(answerFact.PendingCount, answerFact.Summary.Pending);
        Assert.Equal(answerFact.AwaitingLeaderCount, answerFact.Summary.AwaitingLeader);
        var basePayload = new Dictionary<string, object?> { ["round"] = 1, ["revision"] = 2, ["totalCount"] = 2, ["pendingCount"] = 2, ["awaitingLeaderCount"] = 0, ["status"] = "active", ["mode"] = "discussion" };
        var missingPayload = new Dictionary<string, object?> { ["round"] = 1, ["revision"] = 2, ["totalCount"] = 2, ["pendingCount"] = 2, ["awaitingLeaderCount"] = 0 };
        var extraPayload = new Dictionary<string, object?> { ["round"] = 1, ["revision"] = 2, ["totalCount"] = 2, ["pendingCount"] = 2, ["awaitingLeaderCount"] = 0, ["status"] = "active", ["answers"] = "secret-answer" };
        var wrongTypePayload = new Dictionary<string, object?> { ["round"] = "1", ["revision"] = 2, ["totalCount"] = 2, ["pendingCount"] = 2, ["awaitingLeaderCount"] = 0, ["status"] = "active" };
        foreach (var (payload, eventId) in new[] { (missingPayload, "evt-missing-0001"), (extraPayload, "evt-extra-00001"), (wrongTypePayload, "evt-wrong-00001") })
        {
            var malformed = OutboxEnvelopeFactory.BuildEnvelopeWithId(eventId, "team/team1/discussion", "discussion:team1", 99, "discussion.updated", 1, 1766500000000, "session", "sess-leader", null, "bad", payload);
            Assert.Null(DiscussionProjector.ProjectAuditFact(DiscussionProjector.ToIngestedLatestEvent(malformed, 109)));
        }
        var badEvent = DiscussionProjector.ToIngestedLatestEvent(OutboxEnvelopeFactory.BuildEnvelopeWithId("evt-badfeed-0001", "team/team1/discussion", "discussion:team1", 100, "discussion.updated", 1, 1766500000000, "session", "sess-leader", null, "bad", basePayload), 110);
        Assert.Null(DiscussionProjector.ProjectAuditFact(DiscussionProjector.ToSourceLatestEvent(OutboxEnvelopeFactory.BuildEnvelopeWithId("evt-badfeed-0002", "team/team1/discussion", "discussion:team1", 101, "discussion.updated", 1, 1766500000000, "session", "sess-leader", null, "bad", basePayload))));
        badEvent.FeedSeq = 0;
        Assert.Null(DiscussionProjector.ProjectAuditFact(badEvent));
        var summary = await d.GetSummaryAsync();
        Assert.True(summary.HasBoard);
        Assert.True(summary.HasActiveRound);
        Assert.Equal(2, summary.Round);
        Assert.Equal(8, summary.Revision);
        var summaryJson = JsonSerializer.Serialize(summary);
        Assert.DoesNotContain("custom answer", summaryJson);
        Assert.DoesNotContain("Next round question", summaryJson);
        var fact = DiscussionProjector.ProjectFact(summary, 123);
        Assert.Equal("team1", fact.TeamId);
        Assert.Equal(2, fact.Round);
        Assert.Equal(1, fact.Pending);
        Assert.Equal(123, fact.OccurredAtMs);

        var teamAfter = await host.Commands.GetTeamStateAsync("team1");
        Assert.Equal(teamBefore.LeaderSessionId, teamAfter.LeaderSessionId);
        Assert.Equal(teamBefore.LeaderEpoch, teamAfter.LeaderEpoch);
        Assert.Equal(teamBefore.ConfigRevision, teamAfter.ConfigRevision);
        Assert.Equal(teamBefore.RosterRevision, teamAfter.RosterRevision);
        Assert.False(teamAfter.CooperativeEnabled);
        Assert.False(teamAfter.CommanderEnabled);
    }

    [Fact]
    public async Task Concurrent_publish_and_answers_cas_produce_exactly_one_winner()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartTeamAsync(ws);
        var d = Discussion(host);
        await d.WriteAsync(Leader, Publish(0, "seed", Item("q1", "Seed question")));

        async Task<(DiscussionWriteReceipt? Receipt, string? Error)> TryWrite(DiscussionWriteCommand command)
        {
            try { return (await d.WriteAsync(Leader, command), null); }
            catch (Exception ex) { return (null, DiscussionErrors.CodeOf(ex)); }
        }
        var results = await Task.WhenAll(
            TryWrite(Publish(1, "race-a", Item("qa", "A question"))),
            TryWrite(Publish(1, "race-b", Item("qb", "B question"))));
        Assert.Equal(1, results.Count(r => r.Receipt is not null));
        Assert.Equal(1, results.Count(r => r.Error == "revision-conflict"));
        var winner = results.Single(r => r.Receipt is not null).Receipt!;
        Assert.Equal(2, winner.Revision);
        Assert.Equal(2, winner.Round);
        var read = await d.ReadAsync(Leader, new DiscussionReadQuery());
        Assert.Equal(2, read.Revision);
        Assert.Equal(2, read.Round);
        Assert.Single(read.Page.Items);
        Assert.Contains(winner.ItemIds.Single(), new[] { "qa", "qb" });
        var summary = await d.GetSummaryAsync();
        Assert.Equal(2, summary.Revision);

        var itemId = winner.ItemIds.Single();
        await Task.WhenAll(
            TryAnswer(new DiscussionAnswerCommand { BaseRevision = 2, CommandId = "ans-race-a", Answers = new List<DiscussionAnswerInput> { Choose(itemId, "o1") } }),
            TryAnswer(new DiscussionAnswerCommand { BaseRevision = 2, CommandId = "ans-race-b", Answers = new List<DiscussionAnswerInput> { Choose(itemId, "o2") } }));
        var afterAnswers = await d.ReadAsync(Leader, new DiscussionReadQuery());
        Assert.Equal(3, afterAnswers.Revision);
        Assert.Equal(1, afterAnswers.Page.Items.Single().AnswerRevision);
        var finalAnswer = afterAnswers.Page.Items.Single().Answer!;
        Assert.Single(finalAnswer.Selected);

        async Task<(DiscussionWriteReceipt? Receipt, string? Error)> TryAnswer(DiscussionAnswerCommand command)
        {
            try { return (await d.AnswerAsync(User, command), null); }
            catch (Exception ex) { return (null, DiscussionErrors.CodeOf(ex)); }
        }
    }

    [Fact]
    public async Task Answer_kinds_and_other_policy_follow_existing_semantics()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartTeamAsync(ws);
        var d = Discussion(host);
        await d.WriteAsync(Leader, Publish(0, "kind-seed", Item("q1", "No other", "single", 2, false), Item("q2", "Multi", "multi", 3), Item("q3", "Legacy other", "single", 2, true)));

        var notAllowed = await ExpectAsync(() => d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 1,
            CommandId = "kind-bad-other",
            Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q1", Kind = "choose", Selected = new List<string> { "other" } } },
        }), "invalid-answer");
        Assert.Equal("other-not-allowed", notAllowed.Details["reason"]);

        var multiRequired = await ExpectAsync(() => d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 1,
            CommandId = "kind-multi-empty",
            Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q2", Kind = "choose", Selected = new List<string>() } },
        }), "invalid-answer");
        Assert.Equal("multi-required", multiRequired.Details["reason"]);

        var answered = await d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 1,
            CommandId = "kind-1",
            Answers = new List<DiscussionAnswerInput>
            {
                Choose("q1", "o1"),
                new() { ItemId = "q2", Kind = "shelve", Note = "later" },
                new() { ItemId = "q3", Kind = "choose", OtherText = "custom text" },
            },
        });
        Assert.Equal(2, answered.Revision);
        Assert.Equal(3, answered.Counts.Answers);
        Assert.Equal(2, answered.Counts.Answered);
        Assert.Equal(1, answered.Counts.Shelved);
        Assert.Equal(0, answered.Counts.Pending);
        Assert.Equal(3, answered.AwaitingLeaderCount);
        var view = await d.ReadAsync(Leader, new DiscussionReadQuery());
        Assert.Equal("shelved", view.Page.Items.Single(i => i.Id == "q2").DisplayState);
        Assert.Equal("其他：custom text", view.Page.Items.Single(i => i.Id == "q3").AnswerSummary);
        Assert.Empty(view.Page.Items.Single(i => i.Id == "q2").Answer!.Selected);

        var explained = await d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 2,
            CommandId = "kind-2",
            Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q2", Kind = "explain", Note = "need details" } },
        });
        Assert.Equal(3, explained.Revision);
        Assert.Equal(0, explained.Counts.Shelved);
        Assert.Equal(1, explained.Counts.Explained);
        Assert.Equal(2, (await d.ReadAsync(Leader, new DiscussionReadQuery())).Page.Items.Single(i => i.Id == "q2").AnswerRevision);

        var excludeBad = await ExpectAsync(() => d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 3,
            CommandId = "kind-bad-exclude",
            Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q1", Kind = "exclude", Selected = new List<string> { "o1" } } },
        }), "invalid-answer");
        Assert.Equal("not-allowed", excludeBad.Details["reason"]);

        var excluded = await d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 3,
            CommandId = "kind-3",
            Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q1", Kind = "exclude", Note = "drop it" } },
        });
        Assert.Equal(4, excluded.Revision);
        Assert.Equal(1, excluded.Counts.Excluded);
        Assert.Equal(3, excluded.AwaitingLeaderCount);
        var after = await d.ReadAsync(Leader, new DiscussionReadQuery());
        Assert.Equal("excluded", after.Page.Items.Single(i => i.Id == "q1").DisplayState);
        Assert.Equal("explained", after.Page.Items.Single(i => i.Id == "q2").DisplayState);

        await ExpectAsync(() => d.AnswerAsync(User, new DiscussionAnswerCommand
        {
            BaseRevision = 4,
            CommandId = "kind-too-many",
            Answers = Enumerable.Range(0, 51).Select(_ => Choose("q1", "o1")).ToList(),
        }), "invalid-input");
        Assert.Equal(4, (await d.GetSummaryAsync()).Revision);
    }

    [Fact]
    public async Task Pagination_additems_cap_and_long_validation_boundaries()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartTeamAsync(ws);
        var d = Discussion(host);
        await d.WriteAsync(Leader, Publish(0, "p-seed", Item("q1", "Q1"), Item("q2", "Q2"), Item("q3", "Q3")));

        var page1 = await d.ReadAsync(Leader, new DiscussionReadQuery { Limit = 2 });
        Assert.Equal(2, page1.Page.Items.Count);
        Assert.True(page1.Page.HasMore);
        Assert.True(page1.Page.Truncated);
        Assert.Equal("2", page1.Page.NextCursor);
        var page2 = await d.ReadAsync(Leader, new DiscussionReadQuery { Limit = 2, Cursor = page1.Page.NextCursor });
        Assert.Single(page2.Page.Items);
        Assert.False(page2.Page.HasMore);
        Assert.Null(page2.Page.NextCursor);
        await ExpectAsync(() => d.ReadAsync(Leader, new DiscussionReadQuery { Limit = 0 }), "invalid-input");
        await ExpectAsync(() => d.ReadAsync(Leader, new DiscussionReadQuery { Limit = 51 }), "invalid-input");
        await ExpectAsync(() => d.ReadAsync(Leader, new DiscussionReadQuery { Cursor = "not-a-number" }), "invalid-input");

        var tooManyAdd = new DiscussionWriteCommand { Action = "patch", BaseRevision = 1, AddItems = Enumerable.Range(4, 48).Select(i => Item($"q{i}", $"Q{i}")).ToList(), CommandId = "add-48" };
        await ExpectAsync(() => d.WriteAsync(Leader, tooManyAdd), "too-many-items");
        Assert.Equal(1, (await d.GetSummaryAsync()).Revision);
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 1, AddItems = new List<DiscussionItemInput> { Item("q1", "Dup") }, CommandId = "add-dup" }), "duplicate-item-id");
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 1, CommandId = "empty-patch" }), "invalid-input");
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 1, Title = "  ", CommandId = "blank-title" }), "invalid-input");
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 1, Intro = new string('x', 2001), CommandId = "long-intro" }), "text-too-long");
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 1, ExpiresAtSpecified = true, ExpiresAt = "not-a-date", CommandId = "bad-expiry" }), "invalid-input");

        var add47 = await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 1, AddItems = Enumerable.Range(4, 47).Select(i => Item($"q{i}", $"Q{i}")).ToList(), CommandId = "add-47" });
        Assert.Equal(2, add47.Revision);
        Assert.Equal(50, add47.Counts.Items);
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 2, AddItems = new List<DiscussionItemInput> { Item("q99", "Q99") }, CommandId = "add-1" }), "too-many-items");
        Assert.Equal(2, (await d.GetSummaryAsync()).Revision);

        var patched = await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 2, Title = "Patched", Intro = "New intro", ExpiresAtSpecified = true, ExpiresAt = null, CommandId = "patch-fields" });
        Assert.Equal(3, patched.Revision);
        var read = await d.ReadAsync(Leader, new DiscussionReadQuery { Limit = 50 });
        Assert.Equal(50, read.Page.Items.Count);
        Assert.Equal("Patched", read.Rounds.Single().Title);
        Assert.False(read.Page.HasMore);

        var answers = await d.WriteAsync(Leader, new DiscussionWriteCommand
        {
            Action = "patch",
            BaseRevision = 3,
            Answers = new List<DiscussionAnswerInput> { new() { ItemId = "q1", Kind = "explain", Note = "need more detail" } },
            CommandId = "patch-answer",
        });
        Assert.Equal(4, answers.Revision);
        Assert.Equal(1, answers.Answers.Received);
        Assert.Equal(1, answers.Counts.Explained);
        Assert.Equal("explained", (await d.ReadAsync(Leader, new DiscussionReadQuery { Limit = 1 })).Page.Items.Single().DisplayState);

        var newRound = await d.WriteAsync(Leader, Publish(4, "new-round", Item("n1", "New round")));
        Assert.Equal(2, newRound.Round);
        await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "remove", BaseRevision = 5, Round = 1, ItemIds = new List<string> { "q1" }, CommandId = "old-round-remove" }), "round-immutable");
        var old = await d.ReadAsync(Leader, new DiscussionReadQuery { Round = 1, Limit = 2 });
        Assert.True(old.IsArchived);
        Assert.Equal(2, old.Page.Items.Count);
        Assert.True(old.Page.HasMore);
        var missing = await ExpectAsync(() => d.ReadAsync(Leader, new DiscussionReadQuery { Round = 99 }), "not-found");
        Assert.Equal("not-found", missing.Code);
    }

    [Fact]
    public async Task Task_comments_thread_paging_long_blob_idempotency_permissions_and_projection()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartTeamAsync(ws);
        var c = Comments(host, "t1");
        var root = ws.Workspace("ws");
        var teamBefore = await host.Commands.GetTeamStateAsync("team1");

        var shortReceipt = await c.AppendAsync(Leader, new TaskCommentCommand { Text = "hello world", CommandId = "c-1" });
        Assert.Equal("t1", shortReceipt.TaskId);
        Assert.Equal("c-1", shortReceipt.CommentId);
        Assert.Equal(11, shortReceipt.TextLength);
        Assert.Equal("hello world", shortReceipt.Preview);
        Assert.Null(shortReceipt.Ref);
        Assert.Equal(1, shortReceipt.Rev);
        Assert.StartsWith("evt-", shortReceipt.EventId);
        Assert.False(shortReceipt.Replayed);
        var replay = await c.AppendAsync(Leader, new TaskCommentCommand { Text = "hello world", CommandId = "c-1" });
        Assert.True(replay.Replayed);
        Assert.Equal("c-1", replay.CommentId);
        Assert.Equal(1, replay.Rev);
        await ExpectAsync(() => c.AppendAsync(Leader, new TaskCommentCommand { Text = "different text", CommandId = "c-1" }), "command-id-conflict");
        await ExpectAsync(() => c.AppendAsync(Leader, new TaskCommentCommand { Text = "   ", CommandId = "blank" }), "invalid-input");
        await ExpectAsync(() => c.AppendAsync(Leader, new TaskCommentCommand { Text = new string('x', 2001), CommandId = "toolong" }), "text-too-long");
        await ExpectAsync(() => c.AppendAsync(Outsider, new TaskCommentCommand { Text = "nope", CommandId = "outsider" }), "forbidden");
        await ExpectAsync(() => c.AppendAsync(User, new TaskCommentCommand { Text = "user comment", CommandId = "user-append" }), "forbidden");

        var memberReceipt = await c.AppendAsync(Member, new TaskCommentCommand { Text = "member reply", CommandId = "c-2" });
        Assert.Equal("c-2", memberReceipt.CommentId);
        Assert.Equal(2, memberReceipt.Rev);
        Assert.Equal(12, memberReceipt.TextLength);

        var longText = "LONG-BODY-START-" + new string('x', 1100) + "-TAIL-UNIQUE-ABC";
        Assert.True(Encoding.UTF8.GetByteCount(longText) > DiscussionRules.CommentInlineMaxBytes);
        Assert.True(DiscussionCodec.CpLen(longText) <= DiscussionRules.CommentMaxLength);
        var longReceipt = await c.AppendAsync(Member, new TaskCommentCommand { Text = longText, CommandId = "c-3" });
        Assert.Equal("c-3", longReceipt.CommentId);
        Assert.NotNull(longReceipt.Ref);
        Assert.StartsWith(FileDiscussionBlobStore.RefPrefix, longReceipt.Ref);
        Assert.Equal(DiscussionCodec.CpLen(longText), longReceipt.TextLength);
        Assert.Equal(DiscussionCodec.Sha256Hex(longText), longReceipt.TextSha256);
        Assert.Equal(DiscussionCodec.PreviewOf(longText, 120), longReceipt.Preview);
        Assert.True(DiscussionCodec.CpLen(longReceipt.Preview) <= 120);
        var blobHash = longReceipt.Ref!.Substring(FileDiscussionBlobStore.RefPrefix.Length);
        var blobPath = Path.Combine(root, ".moss-team", "blobs", "discussion", blobHash + ".txt");
        Assert.True(File.Exists(blobPath));
        Assert.Equal(longText, await File.ReadAllTextAsync(blobPath));

        var more4 = await c.AppendAsync(Leader, new TaskCommentCommand { Text = "fourth", CommandId = "c-4" });
        var more5 = await c.AppendAsync(Member, new TaskCommentCommand { Text = "fifth", CommandId = "c-5" });
        Assert.Equal(5, more5.Rev);

        var page1 = await c.ListAsync(Member, new CommentPageQuery { Limit = 2 });
        Assert.Equal(new[] { "c-1", "c-2" }, page1.Items.Select(i => i.CommentId));
        Assert.True(page1.HasMore);
        Assert.Equal("2", page1.NextCursor);
        Assert.Equal("hello world", page1.Items[0].InlineText);
        var page2 = await c.ListAsync(Member, new CommentPageQuery { Limit = 2, Cursor = page1.NextCursor });
        Assert.Equal(new[] { "c-3", "c-4" }, page2.Items.Select(i => i.CommentId));
        Assert.Null(page2.Items[0].InlineText);
        Assert.NotNull(page2.Items[0].Ref);
        Assert.True(page2.HasMore);
        var page3 = await c.ListAsync(Member, new CommentPageQuery { Limit = 2, Cursor = page2.NextCursor });
        Assert.Equal(new[] { "c-5" }, page3.Items.Select(i => i.CommentId));
        Assert.False(page3.HasMore);
        var desc = await c.ListAsync(User, new CommentPageQuery { Limit = 2, Order = "desc" });
        Assert.Equal(new[] { "c-5", "c-4" }, desc.Items.Select(i => i.CommentId));
        await ExpectAsync(() => c.ListAsync(Outsider, new CommentPageQuery()), "forbidden");
        await ExpectAsync(() => c.ListAsync(Member, new CommentPageQuery { Limit = 51 }), "invalid-input");
        await ExpectAsync(() => c.ListAsync(Member, new CommentPageQuery { Cursor = "bad" }), "invalid-input");

        var shortBody = await c.GetAsync(User, "c-1");
        Assert.NotNull(shortBody);
        Assert.Equal("hello world", shortBody!.Text);
        var longBody = await c.GetAsync(User, "c-3");
        Assert.NotNull(longBody);
        Assert.Equal(longText, longBody!.Text);
        Assert.Equal(longReceipt.TextSha256, longBody.Summary.TextSha256);
        Assert.Null(await c.GetAsync(Member, "c-missing"));
        await ExpectAsync(() => c.GetAsync(Outsider, "c-1"), "forbidden");

        var outbox = await SnapshotAllAsync(c);
        Assert.Equal(5, outbox.Count);
        Assert.All(outbox, e => Assert.Equal("task.comment.added", e.EventType));
        Assert.All(outbox, e => Assert.Equal("task:t1", e.StreamId));
        Assert.All(outbox, e => Assert.Equal("team/team1/task/t1/comments", e.SourceGrainKey));
        Assert.All(outbox, e => Assert.Equal("session", e.ActorKind));
        Assert.All(outbox, e => Assert.DoesNotContain("TAIL-UNIQUE-ABC", e.PayloadJson));
        var firstCommentPayload = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(outbox[0].PayloadJson)!;
        Assert.Equal(new[] { "authorRef", "commentId", "editedAt", "removedBy", "textLength", "textPreview", "textSha256" }, firstCommentPayload.Keys.OrderBy(k => k, StringComparer.Ordinal));
        Assert.Equal("c-1", firstCommentPayload["commentId"].GetString());
        Assert.Equal("session:sess-leader", firstCommentPayload["authorRef"].GetString());
        Assert.Equal(JsonValueKind.Null, firstCommentPayload["editedAt"].ValueKind);
        Assert.Equal(JsonValueKind.Null, firstCommentPayload["removedBy"].ValueKind);
        Assert.DoesNotContain("previewOnly", outbox[0].PayloadJson);
        CommentProjection? projection = null;
        foreach (var entry in outbox) projection = DiscussionProjector.ApplyCommentProjection(projection, entry);
        Assert.NotNull(projection);
        Assert.Equal(5, projection!.CommentCount);
        Assert.Equal("c-5", projection.LastCommentId);
        Assert.Equal(5, projection.LastRev);
        Assert.Equal("session:sess-dev", projection.LastAuthorRef);
        Assert.Equal("fifth", projection.LastTextPreview);
        Assert.DoesNotContain(longReceipt.Ref!, outbox.Single(e => e.PayloadJson.Contains("c-3", StringComparison.Ordinal)).PayloadJson);
        var replayedProjection = DiscussionProjector.ApplyCommentProjection(projection, outbox[0]);
        Assert.Equal(5, replayedProjection.CommentCount);
        var batch = await c.TakeOutboxSnapshotAsync("lease-comment", 2, 524288);
        Assert.Equal(2, batch.Entries.Count);
        Assert.Equal(1UL, batch.Entries[0].LocalSeq);
        Assert.Equal(2UL, batch.Entries[1].LocalSeq);
        Assert.Equal(OutboxEnvelopeFactory.BuildBatchId(batch.SourceGrainKey, batch.StreamId, "lease-comment", batch.Generation, batch.Entries), batch.BatchId);
        var firstTwo = batch.Entries.Select((e, i) => new OutboxDeliveryReceipt { EventId = e.EventId, LocalSeq = e.LocalSeq, FeedSeq = 201 + i, PayloadHash = e.PayloadHash }).ToList();
        var firstTwoHashes = batch.Entries.Select(e => e.PayloadHash).ToList();
        var acked = await c.AckOutboxAsync(batch.BatchId, firstTwo, firstTwoHashes, batch.Generation, "lease-comment");
        Assert.Equal("acked", acked.Status);
        Assert.Equal(2, acked.AckedCount);
        Assert.Equal(3, acked.RemainingCount);
        Assert.Equal(3UL, (await c.TakeOutboxSnapshotAsync("lease-check", 100, 524288)).Entries[0].LocalSeq);
        var duplicateAck = await c.AckOutboxAsync(batch.BatchId, firstTwo, firstTwoHashes, batch.Generation, "lease-comment");
        Assert.Equal("already_acked", duplicateAck.Status);
        Assert.Equal(3, duplicateAck.RemainingCount);
        var latestComment = DiscussionProjector.PickLatestEvent(outbox.Select((e, i) => DiscussionProjector.ToIngestedLatestEvent(e, 201 + i)));
        Assert.NotNull(latestComment);
        Assert.Equal("dev-1", latestComment!.By);
        Assert.Equal("task:t1", latestComment.StreamScope);
        Assert.Equal("task", latestComment.AggregateType);
        Assert.Equal("t1", latestComment.TaskId);
        var auditFact = DiscussionProjector.ProjectAuditFact(latestComment);
        Assert.NotNull(auditFact);
        var factJson = JsonSerializer.Serialize(auditFact);
        Assert.DoesNotContain("fifth", factJson);
        Assert.DoesNotContain("session:sess-dev", factJson);
        Assert.DoesNotContain("textPreview", factJson);

        var raceResults = await Task.WhenAll(
            c.AppendAsync(Leader, new TaskCommentCommand { Text = "race same", CommandId = "race" }),
            c.AppendAsync(Leader, new TaskCommentCommand { Text = "race same", CommandId = "race" }));
        Assert.Equal(raceResults[0].CommentId, raceResults[1].CommentId);
        Assert.Equal(raceResults[0].Rev, raceResults[1].Rev);
        Assert.Equal(1, raceResults.Count(r => r.Replayed));
        Assert.Equal(6, (await c.ListAsync(Leader, new CommentPageQuery { Limit = 50 })).Items.Count);

        var dbPath = host.RegistryProvider.Current.TryGet("team1", out var reg) ? reg.DbPathResolved : throw new InvalidOperationException("team registration missing");
        var payload = await GrainPayloadAsync(dbPath ?? throw new InvalidOperationException("team db path missing"), DiscussionKeys.TaskCommentKey("team1", "t1"));
        Assert.NotNull(payload);
        Assert.DoesNotContain("TAIL-UNIQUE-ABC", Encoding.UTF8.GetString(payload!), StringComparison.Ordinal);

        var tables = await TablesAsync(dbPath);
        Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, tables);
        var teamAfter = await host.Commands.GetTeamStateAsync("team1");
        Assert.Equal(teamBefore.LeaderEpoch, teamAfter.LeaderEpoch);
        Assert.Equal(teamBefore.RosterRevision, teamAfter.RosterRevision);
        Assert.False(teamAfter.CooperativeEnabled);
        Assert.False(teamAfter.CommanderEnabled);
    }

    [Fact]
    public async Task Outbox_Backpressure_Directory_And_Retry()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartTeamAsync(ws);
        var d = Discussion(host);
        var c = Comments(host, "t-bp");
        var directoryGrain = host.Grains.GetGrain<IOutboxDirectory>("team/team1/outbox-directory");
        try
        {
            await d.WriteAsync(Leader, Publish(0, "bp-pub", Item("i1", "Q1")));
            await d.AnswerAsync(User, new DiscussionAnswerCommand { BaseRevision = 1, Answers = new() { new() { ItemId = "i1", Kind = "choose", Selected = new() { "o1" } } }, CommandId = "bp-a1" });
            Assert.Contains(await directoryGrain.ScanAsync(50), x => x.SourceGrainKey == "team/team1/discussion" && x.StreamId == "discussion:team1");
            Assert.Equal(2, (await SnapshotAllAsync(d)).Count);
            DiscussionOutboxTestHooks.MaxEvents = 2;
            var err = await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 2, Title = "Blocked", CommandId = "bp-retry" }), "outbox_backpressure");
            Assert.True(err.Details.TryGetValue("retryable", out var retryable) && retryable == "true");
            Assert.True(err.Details.TryGetValue("retryAfterMs", out var retryAfter));
            Assert.True(int.Parse(retryAfter) > 0);
            var blocked = await d.ReadAsync(Leader, new DiscussionReadQuery { Limit = 10 });
            Assert.Equal(2, blocked.Revision);
            Assert.Equal("Round Title", blocked.RoundDetail!.Title);
            Assert.Equal(2, (await SnapshotAllAsync(d)).Count);
            DiscussionOutboxTestHooks.MaxEvents = null;
            var ack = await AckAllAsync(d);
            Assert.Equal("acked", ack.Status);
            var retried = await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 2, Title = "Blocked", CommandId = "bp-retry" });
            Assert.False(retried.Replayed);
            Assert.Equal(3, retried.Revision);
            Assert.Equal("Blocked", (await d.GetRoundAsync(Leader))!.Title);
            var afterRetry = await SnapshotAllAsync(d);
            Assert.Single(afterRetry);
            Assert.Equal(3UL, afterRetry[0].LocalSeq);

            OutboxDirectoryTestHooks.BeforeEnsure = FailDiscussionDirectoryAsync;
            await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 3, Title = "DirBlocked", CommandId = "dir-retry" }), "directory_unavailable");
            Assert.Equal(3, (await d.ReadAsync(Leader, new DiscussionReadQuery { Limit = 10 })).Revision);
            Assert.Single(await SnapshotAllAsync(d));
            OutboxDirectoryTestHooks.BeforeEnsure = null;
            var dirRetried = await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 3, Title = "DirBlocked", CommandId = "dir-retry" });
            Assert.False(dirRetried.Replayed);
            Assert.Equal(4, dirRetried.Revision);
            Assert.Single(await SnapshotAllAsync(d), e => e.LocalSeq == 4);

            var currentBytes = (await SnapshotAllAsync(d)).Sum(e => OutboxCanonicalizer.EnvelopeBytes(e));
            DiscussionOutboxTestHooks.MaxBytes = currentBytes + 10;
            await ExpectAsync(() => d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 4, Title = "ByteBlocked", CommandId = "byte-retry" }), "outbox_backpressure");
        Assert.Equal(4, (await d.ReadAsync(Leader, new DiscussionReadQuery { Limit = 10 })).Revision);
        Assert.Equal(2, (await SnapshotAllAsync(d)).Count);
            DiscussionOutboxTestHooks.MaxBytes = null;
            var byteRetried = await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 4, Title = "ByteBlocked", CommandId = "byte-retry" });
            Assert.False(byteRetried.Replayed);
            Assert.Equal(5, byteRetried.Revision);
        Assert.Equal(3, (await SnapshotAllAsync(d)).Count);

            Directory.CreateDirectory(Path.Combine(ws.Workspace("ws"), ".moss-team", "blobs", "discussion"));
            var blobDir = Path.Combine(ws.Workspace("ws"), ".moss-team", "blobs", "discussion");
            var blobsBefore = Directory.GetFiles(blobDir).Length;
            DiscussionOutboxTestHooks.MaxBytes = 10;
            var longComment = "BP-BLOB-START-" + new string('z', 1100);
            await ExpectAsync(() => c.AppendAsync(Leader, new TaskCommentCommand { Text = longComment, CommandId = "bp-comment" }), "outbox_backpressure");
            Assert.Equal(blobsBefore, Directory.GetFiles(blobDir).Length);
            Assert.Empty((await c.ListAsync(Leader, new CommentPageQuery { Limit = 10 })).Items);
            DiscussionOutboxTestHooks.MaxBytes = null;
            var commentRetried = await c.AppendAsync(Leader, new TaskCommentCommand { Text = longComment, CommandId = "bp-comment" });
            Assert.False(commentRetried.Replayed);
            Assert.NotNull(commentRetried.Ref);
            Assert.Single(await SnapshotAllAsync(c));
            Assert.Contains(await directoryGrain.ScanAsync(50), x => x.SourceGrainKey == "team/team1/task/t-bp/comments" && x.StreamId == "task:t-bp");

            OutboxDirectoryTestHooks.BeforeEnsure = FailDiscussionDirectoryAsync;
            await ExpectAsync(() => c.AppendAsync(Leader, new TaskCommentCommand { Text = "dir comment", CommandId = "dir-comment" }), "directory_unavailable");
            Assert.Single((await c.ListAsync(Leader, new CommentPageQuery { Limit = 10 })).Items);
            Assert.Single(await SnapshotAllAsync(c));
            OutboxDirectoryTestHooks.BeforeEnsure = null;
            await ExpectAsync(() => c.AppendAsync(Outsider, new TaskCommentCommand { Text = "no", CommandId = "x" }), "forbidden");
        }
        finally
        {
            DiscussionOutboxTestHooks.Reset();
            OutboxDirectoryTestHooks.BeforeEnsure = null;
        }
    }

    private static Task FailDiscussionDirectoryAsync(string sourceGrainKey, string streamId)
    {
        if (sourceGrainKey.EndsWith("/discussion", StringComparison.Ordinal) || sourceGrainKey.EndsWith("/comments", StringComparison.Ordinal))
            throw new InvalidOperationException("directory down");
        return Task.CompletedTask;
    }

    [Fact]
    public async Task Outbox_AckPrefix_Tail_And_Restart()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var host = await StartTeamAsync(ws);
        var d = Discussion(host);
        await d.WriteAsync(Leader, Publish(0, "ack-pub", Item("i1", "Q1")));
        await d.AnswerAsync(User, new DiscussionAnswerCommand { BaseRevision = 1, Answers = new() { new() { ItemId = "i1", Kind = "choose", Selected = new() { "o1" } } }, CommandId = "ack-a1" });
        await d.AnswerAsync(User, new DiscussionAnswerCommand { BaseRevision = 2, Answers = new() { new() { ItemId = "i1", Kind = "choose", Selected = new() { "o2" } } }, CommandId = "ack-a2" });
        var batch = await d.TakeOutboxSnapshotAsync("drain", 3, 524288);
        Assert.Equal(3, batch.Entries.Count);
        Assert.Equal(new ulong[] { 1, 2, 3 }, batch.Entries.Select(e => e.LocalSeq));
        Assert.Equal("team/team1/discussion", batch.SourceGrainKey);
        Assert.Equal("discussion:team1", batch.StreamId);
        Assert.Equal(batch.ByteCount, OutboxStateOps.BytesOf(batch.Entries));
        var receipts = batch.Entries.Select((e, i) => new OutboxDeliveryReceipt { EventId = e.EventId, LocalSeq = e.LocalSeq, FeedSeq = 100 + i, PayloadHash = e.PayloadHash }).ToList();
        var hashes = batch.Entries.Select(e => e.PayloadHash).ToList();
        await d.AnswerAsync(User, new DiscussionAnswerCommand { BaseRevision = 3, Answers = new() { new() { ItemId = "i1", Kind = "choose", Selected = new() { "o1" } } }, CommandId = "ack-tail" });
        await ExpectAsync(() => d.AckOutboxAsync(batch.BatchId, new List<OutboxDeliveryReceipt>(), hashes, batch.Generation, "drain"), "ack_receipts_required");
        await ExpectAsync(() => d.AckOutboxAsync(batch.BatchId, receipts, new List<string>(), batch.Generation, "drain"), "ack_batch_incomplete");
        var badHash = new List<string>(hashes);
        badHash[0] = new string('0', 64);
        await ExpectAsync(() => d.AckOutboxAsync(batch.BatchId, receipts, badHash, batch.Generation, "drain"), "ack_payload_hash_mismatch");
        await ExpectAsync(() => d.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, null), "outbox_lease_mismatch");
        await ExpectAsync(() => d.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, ""), "outbox_lease_mismatch");
        await ExpectAsync(() => d.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "   "), "outbox_lease_mismatch");
        await ExpectAsync(() => d.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "other-lease"), "outbox_lease_mismatch");
        await ExpectAsync(() => d.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation + 50, "drain"), "snapshot_generation_invalid");
        var reordered = new List<OutboxDeliveryReceipt> { receipts[1], receipts[0], receipts[2] };
        await ExpectAsync(() => d.AckOutboxAsync(batch.BatchId, reordered, new List<string> { hashes[1], hashes[0], hashes[2] }, batch.Generation, "drain"), "outbox_prefix_mismatch");
        await ExpectAsync(() => d.AckOutboxAsync(batch.BatchId, receipts.Take(2).ToList(), hashes.Take(2).ToList(), batch.Generation, "drain"), "ack_batch_incomplete");
        Assert.Equal(4, (await SnapshotAllAsync(d)).Count);
        var acked = await d.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "drain");
        Assert.Equal("acked", acked.Status);
        Assert.Equal(3, acked.AckedCount);
        Assert.Equal(1, acked.RemainingCount);
        Assert.Equal(3UL, acked.AckedThroughLocalSeq);
        Assert.True(acked.AckedGeneration > batch.Generation);
        var tail = await d.TakeOutboxSnapshotAsync("drain-next", 10, 524288);
        Assert.Single(tail.Entries);
        Assert.Equal(4UL, tail.Entries[0].LocalSeq);
        Assert.Contains("\"revision\":4", tail.Entries[0].PayloadJson);
        var dup = await d.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "drain");
        Assert.Equal("already_acked", dup.Status);
        Assert.Equal(0, dup.AckedCount);
        Assert.Equal(1, dup.RemainingCount);
        var staleHash = new List<string> { tail.Entries[0].PayloadHash };
        await ExpectAsync(() => d.AckOutboxAsync("ob1-" + new string('0', 64), new List<OutboxDeliveryReceipt> { new() { EventId = tail.Entries[0].EventId, LocalSeq = 4, FeedSeq = 500, PayloadHash = tail.Entries[0].PayloadHash } }, staleHash, 1, "drain-next"), "stale_batch");
        var wrongSourceReceipts = new List<OutboxDeliveryReceipt> { new() { EventId = batch.Entries[0].EventId, LocalSeq = 1, FeedSeq = 100, PayloadHash = batch.Entries[0].PayloadHash } };
        await ExpectAsync(() => Comments(host, "other").AckOutboxAsync(batch.BatchId, wrongSourceReceipts, new List<string> { batch.Entries[0].PayloadHash }, 0, "drain"), "outbox_lease_mismatch");

        var oldEventId = tail.Entries[0].EventId;
        await host.DisposeAsync();
        host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var d2 = Discussion(host);
        var recovered = await d2.TakeOutboxSnapshotAsync("after-restart", 10, 524288);
        Assert.Single(recovered.Entries);
        Assert.Equal(oldEventId, recovered.Entries[0].EventId);
        Assert.Equal(4UL, recovered.Entries[0].LocalSeq);
        Assert.True(recovered.Generation > 0);
        var oldDup = await d2.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "drain");
        Assert.Equal("already_acked", oldDup.Status);
        var drained = await AckAllAsync(d2, "after-restart", 900);
        Assert.Equal(1, drained.AckedCount);
        Assert.True(drained.OutboxEmpty);
        Assert.True((await d2.TakeOutboxSnapshotAsync("empty", 10, 524288)).IsEmpty);
        await host.DisposeAsync();
        host = null!;
    }

    [Fact]
    public async Task Requests_ReadMetadata_And_RegistryEnvelope()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartTeamAsync(ws);
        var d = Discussion(host);
        await d.WriteAsync(Leader, Publish(0, "req-pub", Item("i1", "Q1")));
        var read = await d.ReadAsync(Leader, new DiscussionReadQuery { Limit = 10 });
        Assert.NotNull(read.RoundDetail);
        Assert.Equal("discussion", read.RoundDetail!.Mode);
        Assert.Equal("Round Title", read.RoundDetail.Title);
        Assert.Equal("Round intro", read.RoundDetail.Intro);
        Assert.False(read.RoundDetail.ReadOnly);
        Assert.False(read.RoundDetail.ExpiredNow);
        Assert.True(read.RoundDetail.PublishedAtMs > 0);
        Assert.True(read.RoundDetail.UpdatedAtMs > 0);
        Assert.Equal("active", read.RoundDetail.Status);
        var got = await d.GetRoundAsync(Leader);
        Assert.Equal(read.RoundDetail.Title, got!.Title);
        await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "patch", BaseRevision = 1, ExpiresAtSpecified = true, ExpiresAt = "2000-01-01T00:00:00.000Z", CommandId = "expire" });
        var expired = await d.GetRoundAsync(Leader);
        Assert.True(expired!.ExpiredNow);
        Assert.True(expired.ReadOnly);

        var beforeEvents = (await SnapshotAllAsync(d)).Count;
        var org = await d.RequestAsync(User, new DiscussionRequestCommand { Action = "expired-reorganize" });
        Assert.True(org.Ok);
        Assert.Equal("pending", org.Request.Status);
        Assert.Equal("reorganize", org.Request.Kind);
        Assert.Equal("expired-reorganize", org.Request.Action);
        Assert.NotNull(org.StaleRequest);
        var dedup = await d.RequestAsync(User, new DiscussionRequestCommand { Action = "expired-reorganize" });
        Assert.True(dedup.Deduped);
        Assert.Equal(org.Request.RequestId, dedup.Request.RequestId);
        Assert.Equal(beforeEvents, (await SnapshotAllAsync(d)).Count);
        Assert.Equal("pending", (await d.ReadAsync(Leader, new DiscussionReadQuery { IncludeRequests = true, Limit = 10 })).Requests.Single(r => r.RequestId == org.Request.RequestId).Status);
        var pending = await d.ListPendingDeliveriesAsync(DiscussionActor.System(), 10);
        Assert.Contains(pending, r => r.RequestId == org.Request.RequestId);
        Assert.Single(await d.ReadRequestsAsync(Leader, new DiscussionRequestsQuery { IncludeTerminal = false, Limit = 10 }));
        var deliveryId = org.Request.RequestId + ":1";
        var claim = await d.ClaimDeliveryAsync(DiscussionActor.System(), org.Request.RequestId, deliveryId, 1);
        Assert.NotNull(claim);
        Assert.Equal("pending", claim!.Status);
        Assert.Equal(1, claim.Attempts);
        Assert.False(claim.Ignored);
        var claimAgain = await d.ClaimDeliveryAsync(DiscussionActor.System(), org.Request.RequestId, deliveryId, 1);
        Assert.True(claimAgain!.Ignored);
        Assert.Equal(deliveryId, claimAgain.DeliveryId);
        Assert.Equal(1, claimAgain.Attempts);
        var otherWorker = await d.ClaimDeliveryAsync(DiscussionActor.System(), org.Request.RequestId, org.Request.RequestId + ":other", 1);
        Assert.True(otherWorker!.Ignored);
        Assert.Equal(deliveryId, otherWorker.DeliveryId);
        Assert.Equal("pending", otherWorker.Status);
        Assert.Equal(1, otherWorker.Attempts);
        var afterOther = await d.GetRequestAsync(Leader, org.Request.RequestId);
        Assert.Equal(deliveryId, afterOther!.DeliveryId);
        Assert.Equal(1, afterOther.Attempts);
        var otherOutcome = await d.RecordDeliveryOutcomeAsync(DiscussionActor.System(), new DiscussionRequestDeliveryUpdate { RequestId = org.Request.RequestId, DeliveryId = org.Request.RequestId + ":other", Attempt = 1, Status = "delivered" });
        Assert.True(otherOutcome.Ignored);
        Assert.Equal("pending", otherOutcome.Status);
        var failed = await d.RecordDeliveryOutcomeAsync(DiscussionActor.System(), new DiscussionRequestDeliveryUpdate { RequestId = org.Request.RequestId, DeliveryId = deliveryId, Attempt = 1, Status = "failed", ErrorCode = "transport", Error = "offline" });
        Assert.Equal("failed", failed.Status);
        Assert.True(failed.Retained);
        var staleClaim = await d.ClaimDeliveryAsync(DiscussionActor.System(), org.Request.RequestId, deliveryId + "old", 1);
        Assert.True(staleClaim!.Ignored);
        Assert.Equal("failed", staleClaim.Status);
        var retry = await d.ClaimDeliveryAsync(DiscussionActor.System(), org.Request.RequestId, org.Request.RequestId + ":2", 2);
        Assert.Equal("pending", retry!.Status);
        Assert.Equal(2, retry.Attempts);
        var late = await d.RecordDeliveryOutcomeAsync(DiscussionActor.System(), new DiscussionRequestDeliveryUpdate { RequestId = org.Request.RequestId, DeliveryId = deliveryId, Attempt = 1, Status = "delivered" });
        Assert.True(late.Ignored);
        Assert.Equal("pending", late.Status);
        var delivered = await d.RecordDeliveryOutcomeAsync(DiscussionActor.System(), new DiscussionRequestDeliveryUpdate { RequestId = org.Request.RequestId, DeliveryId = org.Request.RequestId + ":2", Attempt = 2, ProviderMessageId = "msg-1", Status = "delivered" });
        Assert.Equal("delivered", delivered.Status);
        Assert.False(delivered.Ignored);
        var dupOutcome = await d.RecordDeliveryOutcomeAsync(DiscussionActor.System(), new DiscussionRequestDeliveryUpdate { RequestId = org.Request.RequestId, DeliveryId = org.Request.RequestId + ":2", Attempt = 2, Status = "delivered" });
        Assert.True(dupOutcome.Ignored);
        var lateFailed = await d.RecordDeliveryOutcomeAsync(DiscussionActor.System(), new DiscussionRequestDeliveryUpdate { RequestId = org.Request.RequestId, DeliveryId = org.Request.RequestId + ":2", Attempt = 2, Status = "failed", ErrorCode = "late" });
        Assert.True(lateFailed.Ignored);
        Assert.Equal("delivered", lateFailed.Status);
        var cancelDelivered = await d.CancelRequestAsync(Leader, org.Request.RequestId, "too late");
        Assert.True(cancelDelivered!.Ignored);
        Assert.Equal("delivered", cancelDelivered.Status);
        var afterDelivered = await d.ReadAsync(Leader, new DiscussionReadQuery { IncludeRequests = true, Limit = 10 });
        Assert.Null(afterDelivered.StaleRequest);
        Assert.Equal(0, afterDelivered.Delivery.PendingCount);
        Assert.Equal(org.Request.RequestId, afterDelivered.Delivery.LastRequestId);

        var prep = await d.RequestAsync(User, new DiscussionRequestCommand { Action = "prepare-discussion", RequestKey = "prep-1", Note = "please prepare" });
        Assert.Equal("prepare", prep.Request.Kind);
        Assert.Equal(prep.Request.RequestId, (await d.GetRequestAsync(Leader, prep.Request.RequestId))!.RequestId);
        var cancelled = await d.CancelRequestAsync(Leader, prep.Request.RequestId, "user withdrew");
        Assert.Equal("cancelled", cancelled!.Status);
        var cancelClaim = await d.ClaimDeliveryAsync(DiscussionActor.System(), prep.Request.RequestId, "late-del", 1);
        Assert.True(cancelClaim!.Ignored);
        var cancelOutcome = await d.RecordDeliveryOutcomeAsync(DiscussionActor.System(), new DiscussionRequestDeliveryUpdate { RequestId = prep.Request.RequestId, DeliveryId = "late-del", Attempt = 1, Status = "delivered" });
        Assert.True(cancelOutcome.Ignored);
        Assert.Equal("cancelled", cancelOutcome.Status);
        Assert.Empty(await d.ListPendingDeliveriesAsync(DiscussionActor.System(), 10));

        var raceReq = await d.RequestAsync(User, new DiscussionRequestCommand { Action = "prepare-discussion", RequestKey = "claim-race" });
        var raceClaims = await Task.WhenAll(
            d.ClaimDeliveryAsync(DiscussionActor.System(), raceReq.Request.RequestId, "worker-A", 1),
            d.ClaimDeliveryAsync(DiscussionActor.System(), raceReq.Request.RequestId, "worker-B", 1));
        var raceIds = new[] { "worker-A", "worker-B" };
        var winnerIndex = raceClaims[0] is not null && !raceClaims[0]!.Ignored ? 0 : 1;
        var loserIndex = 1 - winnerIndex;
        var winnerId = raceIds[winnerIndex];
        var loserAttemptId = raceIds[loserIndex];
        var winners = raceClaims.Where(c => c is not null && !c.Ignored).ToList();
        Assert.Single(winners);
        var losers = raceClaims.Where(c => c is not null && c.Ignored).ToList();
        Assert.Single(losers);
        var winner = winners[0]!;
        var loser = losers[0]!;
        Assert.Equal(1, winner.Attempts);
        Assert.Equal(1, loser.Attempts);
        var storedRace = await d.GetRequestAsync(Leader, raceReq.Request.RequestId);
        Assert.Equal(winner.DeliveryId, storedRace!.DeliveryId);
        Assert.Equal(winnerId, storedRace.DeliveryId);
        Assert.Equal("pending", storedRace.Status);
        var loserOutcome = await d.RecordDeliveryOutcomeAsync(DiscussionActor.System(), new DiscussionRequestDeliveryUpdate { RequestId = raceReq.Request.RequestId, DeliveryId = loserAttemptId, Attempt = 1, Status = "delivered" });
        Assert.True(loserOutcome.Ignored);
        Assert.Equal("pending", loserOutcome.Status);
        Assert.Equal("pending", (await d.GetRequestAsync(Leader, raceReq.Request.RequestId))!.Status);
        var winnerOutcome = await d.RecordDeliveryOutcomeAsync(DiscussionActor.System(), new DiscussionRequestDeliveryUpdate { RequestId = raceReq.Request.RequestId, DeliveryId = winnerId, Attempt = 1, Status = "delivered" });
        Assert.False(winnerOutcome.Ignored);
        Assert.Equal("delivered", winnerOutcome.Status);
        var lateRetryClaim = await d.ClaimDeliveryAsync(DiscussionActor.System(), raceReq.Request.RequestId, "worker-C", 2);
        Assert.True(lateRetryClaim!.Ignored);
        Assert.Equal("delivered", lateRetryClaim.Status);

        var pendingPrep = await d.RequestAsync(User, new DiscussionRequestCommand { Action = "prepare-review", RequestKey = "prep-member" });
        Assert.Equal("pending", pendingPrep.Request.Status);
        await ExpectAsync(() => d.RequestAsync(Outsider, new DiscussionRequestCommand { Action = "prepare-discussion" }), "forbidden");
        await ExpectAsync(() => d.ClaimDeliveryAsync(Member, pendingPrep.Request.RequestId, "m-del", 1), "forbidden");
        await ExpectAsync(() => d.RecordDeliveryOutcomeAsync(Member, new DiscussionRequestDeliveryUpdate { RequestId = pendingPrep.Request.RequestId, DeliveryId = "m-del", Attempt = 1, Status = "delivered" }), "forbidden");
        await ExpectAsync(() => d.CancelRequestAsync(Member, pendingPrep.Request.RequestId, "nope"), "forbidden");
        var pub2 = await d.WriteAsync(Leader, new DiscussionWriteCommand { Action = "publish", BaseRevision = 2, Mode = "review", Title = "Second", Intro = "Two", Items = new() { Item("i2", "Q2") }, CommandId = "req-pub2" });
        Assert.Equal(3, pub2.Revision);
        var superseded = await d.GetRequestAsync(Leader, pendingPrep.Request.RequestId);
        Assert.Equal("superseded", superseded!.Status);
        Assert.Equal(3, superseded.ConsumedByRevision);
        Assert.Equal("round:2", superseded.SupersededByRequestId);
        var supersededClaim = await d.ClaimDeliveryAsync(DiscussionActor.System(), pendingPrep.Request.RequestId, "s-del", 1);
        Assert.True(supersededClaim!.Ignored);
        Assert.Equal("superseded", supersededClaim.Status);
        var archivedRound = await d.GetRoundAsync(Leader, 1);
        Assert.True(archivedRound!.ReadOnly);
        Assert.NotNull(archivedRound.ArchivedAtMs);
        var events = await SnapshotAllAsync(d);
        Assert.Equal(3, events.Count);
        Assert.All(events, e => Assert.Equal("discussion.updated", e.EventType));
        var registryPath = FindRepoFile("contracts/events/v1/registry.json");
        using var registry = JsonDocument.Parse(await File.ReadAllTextAsync(registryPath));
        var entries = registry.RootElement.GetProperty("events").EnumerateArray().ToList();
        foreach (var type in new[] { "discussion.updated", "task.comment.added" })
        {
            var entry = entries.Single(e => e.GetProperty("type").GetString() == type);
            Assert.True(entry.GetProperty("writable").GetBoolean());
            Assert.Equal(1, entry.GetProperty("typeVersion").GetInt32());
            var schemaPath = Path.Combine(Path.GetDirectoryName(registryPath)!, entry.GetProperty("payloadSchema").GetString()!);
            using var schema = JsonDocument.Parse(await File.ReadAllTextAsync(schemaPath));
            var allowed = schema.RootElement.GetProperty("properties").EnumerateObject().Select(p => p.Name).OrderBy(n => n, StringComparer.Ordinal).ToList();
            var required = schema.RootElement.GetProperty("required").EnumerateArray().Select(p => p.GetString()!).OrderBy(n => n, StringComparer.Ordinal).ToList();
            Assert.False(schema.RootElement.GetProperty("additionalProperties").GetBoolean());
            Assert.All(required, r => Assert.Contains(r, allowed));
            if (type == "discussion.updated")
            {
                Assert.Equal(new[] { "awaitingLeaderCount", "mode", "pendingCount", "revision", "round", "status", "totalCount" }, allowed);
                foreach (var e in events)
                {
                    var keys = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(e.PayloadJson)!.Keys.OrderBy(k => k, StringComparer.Ordinal).ToList();
                    Assert.Equal(allowed, keys);
                }
            }
            else
            {
                Assert.Equal(new[] { "authorRef", "commentId", "editedAt", "removedBy", "textLength", "textPreview", "textSha256" }, allowed);
            }
        }
        Assert.DoesNotContain(entries, e => new[] { "discussion.published", "discussion.patched", "discussion.resolved", "discussion.kept", "discussion.removed", "discussion.answered" }.Contains(e.GetProperty("type").GetString()));
        var canonical = OutboxCanonicalizer.CanonicalizeObject(new Dictionary<string, object?> { ["taskId"] = "m0.1", ["kind"] = "impl", ["parentId"] = null, ["status"] = "inprocess", ["weight"] = 3 });
        Assert.Equal("{\"kind\":\"impl\",\"parentId\":null,\"status\":\"inprocess\",\"taskId\":\"m0.1\",\"weight\":3}", canonical);
        Assert.Equal(64, OutboxCanonicalizer.PayloadHash(canonical).Length);
        var golden = OutboxEnvelopeFactory.BuildEnvelopeWithId("evt-01J0000000000000000000000A", "team/team1/discussion", "discussion", 1, "discussion.updated", 1, 1766500000000, "session", "sess-leader", "lead", "cmd-1", new Dictionary<string, object?> { ["round"] = 2, ["revision"] = 7, ["totalCount"] = 5, ["pendingCount"] = 2, ["awaitingLeaderCount"] = 1, ["status"] = "active", ["mode"] = "discussion" });
        Assert.Equal("{\"awaitingLeaderCount\":1,\"mode\":\"discussion\",\"pendingCount\":2,\"revision\":7,\"round\":2,\"status\":\"active\",\"totalCount\":5}", golden.PayloadJson);
        Assert.Equal(OutboxCanonicalizer.PayloadHash(golden.PayloadJson), golden.PayloadHash);
        Assert.StartsWith("{\"actorKind\":\"session\",\"actorMemberId\":\"lead\",\"actorSessionId\":\"sess-leader\",\"commandId\":\"cmd-1\",\"eventId\":\"evt-01J0000000000000000000000A\",\"eventType\":\"discussion.updated\"", OutboxCanonicalizer.CanonicalEnvelope(golden));
        await ExpectAsync(() => Task.FromResult(OutboxEnvelopeFactory.BuildEnvelope("team/team1/discussion", "discussion", 1, "discussion.published", 1, 1, "session", "sess-leader", null, "x", new Dictionary<string, object?> { ["round"] = 1 })), "event_type_unregistered");
        await ExpectAsync(() => Task.FromResult(OutboxEnvelopeFactory.BuildEnvelope("team/team1/discussion", "discussion", 1, "discussion.updated", 2, 1, "session", "sess-leader", null, "x", new Dictionary<string, object?> { ["round"] = 1 })), "event_type_version_unsupported");
        await ExpectAsync(() => Task.FromResult(OutboxEnvelopeFactory.BuildEnvelope("team/team1/discussion", "discussion", 1, "discussion.updated", 1, 1, "user", null, null, "x", new Dictionary<string, object?> { ["round"] = 1 })), "outbox_actor_invalid");

        var c = Comments(host, "t-reg");
        await c.AppendAsync(Member, new TaskCommentCommand { Text = "registry preview body that must not leak", CommandId = "reg-c1" });
        var ce = (await SnapshotAllAsync(c)).Single();
        Assert.Equal("task.comment.added", ce.EventType);
        Assert.Equal("task:t-reg", ce.StreamId);
        Assert.Equal("session", ce.ActorKind);
        Assert.Equal("sess-dev", ce.ActorSessionId);
        Assert.Equal("dev-1", ce.ActorMemberId);
        Assert.Equal("reg-c1", ce.CommandId);
        var cp = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(ce.PayloadJson)!;
        Assert.Equal(new[] { "authorRef", "commentId", "editedAt", "removedBy", "textLength", "textPreview", "textSha256" }, cp.Keys.OrderBy(k => k, StringComparer.Ordinal));
        Assert.Equal("session:sess-dev", cp["authorRef"].GetString());
        Assert.DoesNotContain("taskId", cp.Keys);
        var latest = DiscussionProjector.ToIngestedLatestEvent(ce, 77);
        Assert.Equal("dev-1", latest.By);
        Assert.Equal("task:t-reg", latest.StreamScope);
        Assert.Equal("t-reg", latest.TaskId);
        Assert.Null(DiscussionProjector.ProjectAuditFact(DiscussionProjector.ToSourceLatestEvent(ce)));
        var audit = DiscussionProjector.ProjectAuditFact(latest)!;
        var auditJson = JsonSerializer.Serialize(audit);
        Assert.DoesNotContain("registry preview", auditJson);
        Assert.DoesNotContain("textPreview", auditJson);
        Assert.DoesNotContain("authorRef", auditJson);
        Assert.DoesNotContain("sess-dev", auditJson);
        Assert.Equal("t-reg", audit.TaskId);
        Assert.Equal("c-1", audit.CommentId);
        Assert.Equal(40, audit.TextLength);
        Assert.Equal(ce.PayloadHash, OutboxCanonicalizer.PayloadHash(ce.PayloadJson));
        await ExpectAsync(() => Task.FromResult(DiscussionProjector.ToIngestedLatestEvent(ce, 0)), "invalid-input");
    }

    private static string FindRepoFile(string relative)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(dir.FullName, relative);
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        throw new InvalidOperationException("repo file not found: " + relative);
    }
}

internal sealed class GrainOutboxReader : IOutboxCommittedReader
{
    private readonly HostHandle _host;
    public GrainOutboxReader(HostHandle host) { _host = host; }
    public async Task<OutboxSourceCommittedSnapshot?> ReadAsync(string sourceGrainKey)
    {
        if (sourceGrainKey.EndsWith("/discussion", StringComparison.Ordinal))
            return await _host.Grains.GetGrain<IDiscussionGrain>(sourceGrainKey).ReadCommittedOutboxSnapshotAsync();
        if (sourceGrainKey.EndsWith("/comments", StringComparison.Ordinal))
            return await _host.Grains.GetGrain<ITaskCommentGrain>(sourceGrainKey).ReadCommittedOutboxSnapshotAsync();
        return null;
    }
}
