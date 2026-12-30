using System.Text.Json;
using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public class AuditS2Tests
{
    private static DomainFactProjectionInput TaskCreated(long feedSeq = 1, string eventId = "evt-created") => new()
    {
        EventId = eventId, EventType = "task.created", FeedSeq = feedSeq, OccurredAtMs = Fx.T0, TeamId = Fx.Team,
        TaskId = "m1.1", Kind = "impl", Status = "todo", Weight = 3, ActorKind = "session", ActorSessionId = "s1", ActorMemberId = "m1"
    };

    private static DomainFactProjectionInput Discussion(long feedSeq = 2, string eventId = "evt-discussion", int round = 2, int pending = 2, int awaiting = 1, string status = "active") => new()
    {
        EventId = eventId, EventType = "discussion.updated", FeedSeq = feedSeq, OccurredAtMs = Fx.T0 + 100, TeamId = Fx.Team,
        Round = round, Revision = 4, TotalCount = 5, PendingCount = pending, AwaitingLeaderCount = awaiting, Status = status, ActorKind = "system", ActorSessionId = "system"
    };

    private static readonly AuditQueryPrincipal Owner = new() { ActorId = "owner-1", Role = "owner" };

    [Fact]
    public void Projector_maps_only_whitelisted_typed_fields_and_requires_feed_seq_for_fact_conversion()
    {
        var created = DomainFactProjector.Project(TaskCreated(), Fx.T0 + 500);
        Assert.Equal(DomainFactProjectionStatus.Projected, created.Status);
        Assert.NotNull(created.Draft);
        Assert.NotNull(created.Fact);
        Assert.Null(created.Discussion);
        Assert.DoesNotContain("feedSeq", AuditJson.Serialize(created.Draft));
        Assert.Equal(1, created.Fact!.FeedSeq);
        Assert.Equal("df-evt-created", created.Fact.FactId);
        Assert.True(FieldRegistry.ValidateFact(created.Fact).Valid);
        using (var doc = JsonDocument.Parse(AuditJson.SerializeInternal(created.Fact.Payload)))
        {
            Assert.Equal(new[] { "kind", "status", "taskId", "weight" }, doc.RootElement.EnumerateObject().Select(p => p.Name).OrderBy(x => x, StringComparer.Ordinal).ToArray());
            Assert.DoesNotContain("titleShort", AuditJson.SerializeInternal(created.Fact.Payload));
        }

        var changed = DomainFactProjector.Project(new DomainFactProjectionInput { EventId = "evt-field", EventType = "task.field.changed", FeedSeq = 2, OccurredAtMs = Fx.T0 + 10, TeamId = Fx.Team, TaskId = "m1.1", Field = "title" }, Fx.T0 + 500);
        Assert.Equal(DomainFactProjectionStatus.Projected, changed.Status);
        using (var doc = JsonDocument.Parse(AuditJson.SerializeInternal(changed.Fact!.Payload)))
        {
            Assert.Equal(Fx.T0 + 10, doc.RootElement.GetProperty("changedAtMs").GetInt64());
            Assert.Equal(new[] { "changedAtMs", "field", "taskId" }, doc.RootElement.EnumerateObject().Select(p => p.Name).OrderBy(x => x, StringComparer.Ordinal).ToArray());
            Assert.DoesNotContain("valuePreview", AuditJson.SerializeInternal(changed.Fact.Payload));
        }

        var comment = DomainFactProjector.Project(new DomainFactProjectionInput { EventId = "evt-comment", EventType = "task.comment.added", FeedSeq = 3, OccurredAtMs = Fx.T0 + 20, TeamId = Fx.Team, TaskId = "m1.1", CommentId = "c1", TextLength = 12, TextSha256 = new string('a', 64) }, Fx.T0 + 500);
        Assert.Equal(DomainFactProjectionStatus.Projected, comment.Status);
        using (var doc = JsonDocument.Parse(AuditJson.SerializeInternal(comment.Fact!.Payload)))
        {
            Assert.Equal(new[] { "commentId", "taskId", "textLength", "textSha256" }, doc.RootElement.EnumerateObject().Select(p => p.Name).OrderBy(x => x, StringComparer.Ordinal).ToArray());
            Assert.DoesNotContain("textPreview", AuditJson.SerializeInternal(comment.Fact.Payload));
        }

        var removed = DomainFactProjector.Project(new DomainFactProjectionInput { EventId = "evt-removed", EventType = "task.removed", FeedSeq = 4, OccurredAtMs = Fx.T0 + 30, TeamId = Fx.Team, TaskId = "m1.1", Removed = true }, Fx.T0 + 500);
        Assert.Equal(DomainFactProjectionStatus.Projected, removed.Status);
        var invalidRemoved = DomainFactProjector.Project(new DomainFactProjectionInput { EventId = "evt-removed-bad", EventType = "task.removed", FeedSeq = 5, OccurredAtMs = Fx.T0 + 30, TeamId = Fx.Team, TaskId = "m1.1", Removed = false }, Fx.T0 + 500);
        Assert.Equal(DomainFactProjectionStatus.NotEvaluated, invalidRemoved.Status);
        Assert.Equal("invalid_projection_input", invalidRemoved.Code);
        Assert.Null(invalidRemoved.Fact);

        var discussion = DomainFactProjector.Project(Discussion(), Fx.T0 + 500);
        Assert.Equal(DomainFactProjectionStatus.Projected, discussion.Status);
        Assert.NotNull(discussion.Fact);
        Assert.NotNull(discussion.Discussion);
        using (var doc = JsonDocument.Parse(AuditJson.SerializeInternal(discussion.Fact!.Payload)))
        {
            Assert.Equal(new[] { "awaitingLeaderCount", "pendingCount", "revision", "round", "status", "totalCount" }, doc.RootElement.EnumerateObject().Select(p => p.Name).OrderBy(x => x, StringComparer.Ordinal).ToArray());
            Assert.DoesNotContain("mode", AuditJson.SerializeInternal(discussion.Fact.Payload));
        }
        var summary = discussion.Discussion!;
        Assert.Equal("discussion-evt-discussion", summary.FactId);
        Assert.True(summary.Available);
        Assert.True(summary.HasActiveRound);
        Assert.Equal(2, summary.Round);
        Assert.Equal(4, summary.Revision);
        Assert.Equal(5, summary.Total);
        Assert.Equal(2, summary.Pending);
        Assert.Equal(1, summary.AwaitingLeader);
        Assert.Equal("active", summary.Status);
        Assert.Equal(Fx.T0 + 100, summary.ObservedAtMs);
        Assert.Null(summary.Counts);
        Assert.True(FieldRegistry.ValidateFact(summary).Valid);
        var closed = DomainFactProjector.Project(Discussion(feedSeq: 6, eventId: "evt-closed", status: "closed"), Fx.T0 + 500);
        Assert.False(closed.Discussion!.HasActiveRound);
        var archived = DomainFactProjector.Project(Discussion(feedSeq: 7, eventId: "evt-archived", status: "archived"), Fx.T0 + 500);
        Assert.False(archived.Discussion!.HasActiveRound);

        Assert.DoesNotContain(typeof(DomainFactProjectionInput).GetProperties(), p => p.Name.Contains("Mode", StringComparison.OrdinalIgnoreCase));
        Assert.DoesNotContain(typeof(DomainFactProjectionInput).GetProperties(), p => p.Name.Contains("Payload", StringComparison.OrdinalIgnoreCase));
        var draftMissingFeed = DomainFactProjector.Draft(TaskCreated(feedSeq: 0));
        Assert.Equal(DomainFactProjectionStatus.Projected, draftMissingFeed.Status);
        Assert.NotNull(draftMissingFeed.Draft);
        Assert.Null(draftMissingFeed.Fact);
        Assert.False(typeof(FactBase).IsAssignableFrom(typeof(DomainFactDraft)));
        var noFeed = DomainFactProjector.Project(TaskCreated(feedSeq: 0), Fx.T0 + 500);
        Assert.Equal(DomainFactProjectionStatus.NotEvaluated, noFeed.Status);
        Assert.Equal("feed_seq_missing", noFeed.Code);
        Assert.Null(noFeed.Fact);
        Assert.Null(noFeed.Draft);
        var missingField = DomainFactProjector.Project(new DomainFactProjectionInput { EventId = "evt-bad", EventType = "task.created", FeedSeq = 8, OccurredAtMs = Fx.T0, TeamId = Fx.Team, TaskId = "x", Kind = "impl", Status = "todo" }, Fx.T0 + 500);
        Assert.Equal(DomainFactProjectionStatus.NotEvaluated, missingField.Status);
        Assert.Equal("invalid_projection_input", missingField.Code);
        Assert.Null(missingField.Fact);
        var notReady = DomainFactProjector.Project(new DomainFactProjectionInput { EventId = "evt-team", EventType = "team.created", FeedSeq = 9, OccurredAtMs = Fx.T0, TeamId = Fx.Team }, Fx.T0 + 500);
        Assert.Equal(DomainFactProjectionStatus.NotEvaluated, notReady.Status);
        Assert.Equal("not_projected_v1", notReady.Code);
        Assert.Null(notReady.Draft);
        Assert.Null(notReady.Fact);
        Assert.Null(notReady.Discussion);

        var badPayloads = new object[]
        {
            new { round = 2, revision = 4, totalCount = 5, pendingCount = 2, awaitingLeaderCount = 1, status = "active", mode = "review" },
            new { round = 2, revision = 4, totalCount = 5, pendingCount = 2, awaitingLeaderCount = 1, status = "bogus" },
            new { round = 0, revision = 4, totalCount = 5, pendingCount = 2, awaitingLeaderCount = 1, status = "active" },
            new { round = 2, revision = 4, totalCount = 5, pendingCount = -1, awaitingLeaderCount = 1, status = "active" },
            new { round = 2, revision = 4, totalCount = 5, pendingCount = 2, awaitingLeaderCount = 1 },
            new { round = 2, revision = 4, totalCount = 5, pendingCount = 2, awaitingLeaderCount = 1, status = "active", answers = new[] { "x" } },
        };
        foreach (var payload in badPayloads)
        {
            var element = JsonSerializer.SerializeToElement(payload, AuditJson.Options);
            Assert.NotEmpty(DomainEventRegistry.ValidatePayload("discussion.updated", element));
        }
        var whitelist = JsonDocument.Parse(File.ReadAllText(Fx.ContractPath("audit", "v1", "domain-events", "whitelist.json")));
        var allowed = whitelist.RootElement.GetProperty("events").GetProperty("discussion.updated").GetProperty("allowedPayloadFields").EnumerateArray().Select(x => x.GetString()).OrderBy(x => x, StringComparer.Ordinal).ToArray();
        Assert.Equal(new[] { "awaitingLeaderCount", "pendingCount", "revision", "round", "status", "totalCount" }, allowed);
        Assert.DoesNotContain("mode", AuditJson.SerializeInternal(discussion.Fact.Payload));
    }

    [Fact]
    public void Discussion_rules_evaluate_typed_summary_and_fail_safe_to_not_evaluated_without_authority()
    {
        var compiled = RuleSetCompiler.Compile("s2-rules", BuiltInRules.AllJson());
        Assert.True(compiled.Ok, string.Join("; ", compiled.Diagnostics.Select(d => d.Code + ":" + d.Pointer + ":" + d.Message)));
        Assert.Equal(6, compiled.Snapshot!.Rules.Count);
        Assert.Contains(BuiltInRules.AuditDiscussionAwaitingLeaderId, compiled.Snapshot.Rules.Select(r => r.RuleId));
        Assert.Contains(BuiltInRules.DiscussionStateId, compiled.Snapshot.Rules.Select(r => r.RuleId));
        var rules = RuleSetCompiler.Compile("discussion-rules", new[] { BuiltInRules.Json(BuiltInRules.AuditDiscussionAwaitingLeaderId), BuiltInRules.Json(BuiltInRules.DiscussionStateId) }).Snapshot!;
        var projected = DomainFactProjector.Project(Discussion(pending: 0), Fx.T0 + 500);
        var leaderFacts = Fx.Snapshot(projected.Discussion!, Fx.Authority("leader"));
        var leaderResult = RuleEvaluator.Evaluate(rules, leaderFacts, new TimeProviderSnapshot { NowMs = Fx.T0 + 1000 });
        Assert.Equal(2, leaderResult.Findings.Count);
        Assert.Contains(leaderResult.Findings, f => f.RuleId == BuiltInRules.AuditDiscussionAwaitingLeaderId && f.Verdict == "hit" && f.Effect == "remind");
        Assert.Contains(leaderResult.Findings, f => f.RuleId == BuiltInRules.DiscussionStateId && f.Verdict == "hit");
        Assert.All(leaderResult.Findings, f => Assert.True(FieldRegistry.ValidateFinding(f).Valid));

        var pendingResult = RuleEvaluator.Evaluate(rules, Fx.Snapshot(DomainFactProjector.Project(Discussion(feedSeq: 2, eventId: "evt-pending", pending: 1), Fx.T0 + 500).Discussion!, Fx.Authority("leader")), new TimeProviderSnapshot { NowMs = Fx.T0 + 1000 });
        Assert.DoesNotContain(pendingResult.Findings, f => f.RuleId == BuiltInRules.AuditDiscussionAwaitingLeaderId && f.Verdict == "hit");
        Assert.Contains(pendingResult.Findings, f => f.RuleId == BuiltInRules.DiscussionStateId && f.Verdict == "hit");
        var memberResult = RuleEvaluator.Evaluate(rules, Fx.Snapshot(projected.Discussion!, Fx.Authority("member")), new TimeProviderSnapshot { NowMs = Fx.T0 + 1000 });
        Assert.DoesNotContain(memberResult.Findings, f => f.RuleId == BuiltInRules.AuditDiscussionAwaitingLeaderId && f.Verdict == "hit");
        Assert.Contains(memberResult.Findings, f => f.RuleId == BuiltInRules.DiscussionStateId && f.Verdict == "hit");

        var noAuthority = RuleEvaluator.Evaluate(rules, FactsSnapshot.FromFacts("no-auth", new FactBase[] { projected.Discussion! }, Fx.Team), new TimeProviderSnapshot { NowMs = Fx.T0 + 1000 });
        var awaitingUnknown = Assert.Single(noAuthority.Findings, f => f.RuleId == BuiltInRules.AuditDiscussionAwaitingLeaderId);
        Assert.Equal("not_evaluated", awaitingUnknown.Verdict);
        Assert.Equal("not-evaluated", awaitingUnknown.Status);
        Assert.False(noAuthority.Findings.Any(f => f.Verdict == "hit" && f.RuleId == BuiltInRules.AuditDiscussionAwaitingLeaderId));
        Assert.Contains(noAuthority.Findings, f => f.RuleId == BuiltInRules.DiscussionStateId && f.Verdict == "hit");
        var unavailable = projected.Discussion! with { Available = false };
        var unavailableResult = RuleEvaluator.Evaluate(rules, Fx.Snapshot(unavailable, Fx.Authority("leader")), new TimeProviderSnapshot { NowMs = Fx.T0 + 1000 });
        Assert.DoesNotContain(unavailableResult.Findings, f => f.Verdict == "hit");
    }

    [Fact]
    public async Task Incremental_ledger_projects_idempotently_rejects_gap_backpressure_and_persists_diagnostics_across_restart()
    {
        var store = new InMemoryAuditGrainStore();
        var clock = new FixedClock(Fx.T0 + 500);
        var ledger = new AuditLedger(store, clock);
        var batch = new[]
        {
            TaskCreated(feedSeq: 1, eventId: "evt-1"),
            Discussion(feedSeq: 2, eventId: "evt-2"),
            new DomainFactProjectionInput { EventId = "evt-3", EventType = "team.created", FeedSeq = 3, OccurredAtMs = Fx.T0 + 200, TeamId = Fx.Team },
            new DomainFactProjectionInput { EventId = "evt-4", EventType = "discussion.updated", FeedSeq = 4, OccurredAtMs = Fx.T0 + 300, TeamId = Fx.Team, Round = 2, Revision = 4, TotalCount = 5, PendingCount = 2, AwaitingLeaderCount = 1 },
            new DomainFactProjectionInput { EventId = "evt-5", EventType = "task.removed", FeedSeq = 5, OccurredAtMs = Fx.T0 + 400, TeamId = Fx.Team, TaskId = "m1.1", Removed = true },
        };
        var first = await ledger.ApplyS2DomainEventsAsync(Fx.Team, batch, "s2-ingest-1");
        Assert.Equal(AuditCommitStatus.Committed, first.Commit.Status);
        Assert.Equal(5, first.AppliedEvents);
        Assert.Equal(3, first.ProjectedEvents);
        Assert.Equal(4, first.ProjectedFacts);
        Assert.Equal(2, first.NotEvaluatedEvents);
        Assert.Equal(5, first.ThroughFeedSeq);
        Assert.Equal(new[] { "not_projected_v1", "invalid_projection_input" }, first.Diagnostics.Select(d => d.Code).ToArray());
        Assert.Equal(1, store.WriteCount);
        var state = await ledger.GetStateAsync(Fx.Team);
        Assert.NotNull(state);
        Assert.Equal(5, state!.S2.ThroughFeedSeq);
        Assert.Equal(3, state.Facts.OfType<DomainFact>().Count());
        Assert.Single(state.Facts.OfType<DiscussionFact>());
        Assert.Equal(4, state.Facts.Count);
        Assert.DoesNotContain(state.Facts.OfType<DomainFact>(), f => f.EventType == "team.created");
        var diagnostics = await ledger.GetS2DiagnosticsAsync(Fx.Team);
        Assert.Equal(DomainFactProjector.ProjectorVersion, diagnostics.ProjectorVersion);
        Assert.Equal(5, diagnostics.ThroughFeedSeq);
        Assert.Equal(3, diagnostics.ProjectedEvents);
        Assert.Equal(4, diagnostics.ProjectedFacts);
        Assert.Equal(2, diagnostics.NotEvaluatedCount);
        Assert.Equal(1, diagnostics.Revision);

        var replaySameKey = await ledger.ApplyS2DomainEventsAsync(Fx.Team, batch, "s2-ingest-1");
        Assert.Equal(AuditCommitStatus.AlreadyCommitted, replaySameKey.Commit.Status);
        Assert.Equal(1, store.WriteCount);
        Assert.Equal(4, (await ledger.GetStateAsync(Fx.Team))!.Facts.Count);
        var reusedKey = await ledger.ApplyS2DomainEventsAsync(Fx.Team, new[] { TaskCreated(feedSeq: 6, eventId: "evt-6") }, "s2-ingest-1");
        Assert.Equal(AuditCommitStatus.ValidationFailed, reusedKey.Commit.Status);
        Assert.Equal("IDEMPOTENCY_KEY_REUSED", reusedKey.Commit.ErrorCode);
        Assert.Equal(1, store.WriteCount);
        var replayNewKey = await ledger.ApplyS2DomainEventsAsync(Fx.Team, batch, "s2-ingest-replay");
        Assert.Equal(AuditCommitStatus.Committed, replayNewKey.Commit.Status);
        Assert.Equal(5, replayNewKey.Duplicates);
        Assert.Equal(0, replayNewKey.ProjectedEvents);
        Assert.Equal(5, replayNewKey.ThroughFeedSeq);
        var afterReplay = await ledger.GetStateAsync(Fx.Team);
        Assert.Equal(4, afterReplay!.Facts.Count);
        Assert.Equal(5, afterReplay.S2.ThroughFeedSeq);
        var writesAfterReplay = store.WriteCount;

        var gap = await ledger.ApplyS2DomainEventsAsync(Fx.Team, new[] { TaskCreated(feedSeq: 7, eventId: "evt-7") }, "s2-gap");
        Assert.Equal(AuditCommitStatus.ValidationFailed, gap.Commit.Status);
        Assert.Equal("FEED_GAP", gap.Commit.ErrorCode);
        Assert.Equal(writesAfterReplay, store.WriteCount);
        Assert.Equal(5, (await ledger.GetStateAsync(Fx.Team))!.S2.ThroughFeedSeq);
        var conflict = await ledger.ApplyS2DomainEventsAsync(Fx.Team, new[] { TaskCreated(feedSeq: 1, eventId: "evt-different") }, "s2-conflict");
        Assert.Equal(AuditCommitStatus.ValidationFailed, conflict.Commit.Status);
        Assert.Equal("FEED_SEQ_CONFLICT", conflict.Commit.ErrorCode);
        Assert.Equal(writesAfterReplay, store.WriteCount);
        var invalidSeq = await ledger.ApplyS2DomainEventsAsync(Fx.Team, new[] { TaskCreated(feedSeq: 0, eventId: "evt-zero") }, "s2-zero");
        Assert.Equal(AuditCommitStatus.ValidationFailed, invalidSeq.Commit.Status);
        Assert.Equal("FEED_SEQ_INVALID", invalidSeq.Commit.ErrorCode);
        Assert.Equal(writesAfterReplay, store.WriteCount);
        var huge = Enumerable.Range(6, AuditS2Limits.MaxBatchEvents + 1).Select(i => new DomainFactProjectionInput { EventId = "evt-huge-" + i, EventType = "team.created", FeedSeq = i, OccurredAtMs = Fx.T0 + i, TeamId = Fx.Team }).ToArray();
        var backpressure = await ledger.ApplyS2DomainEventsAsync(Fx.Team, huge, "s2-huge");
        Assert.Equal(AuditCommitStatus.ValidationFailed, backpressure.Commit.Status);
        Assert.Equal("PROJECTION_BACKPRESSURE", backpressure.Commit.ErrorCode);
        Assert.Equal(writesAfterReplay, store.WriteCount);

        var readyAfter = await ledger.ApplyS2DomainEventsAsync(Fx.Team, new[] { TaskCreated(feedSeq: 6, eventId: "evt-6") }, "s2-ingest-2");
        Assert.Equal(AuditCommitStatus.Committed, readyAfter.Commit.Status);
        Assert.Equal(6, readyAfter.ThroughFeedSeq);
        Assert.Equal(1, readyAfter.ProjectedEvents);
        var restartedStore = store;
        var restartedLedger = new AuditLedger(restartedStore, new FixedClock(Fx.T0 + 1000));
        var restartedDiagnostics = await restartedLedger.GetS2DiagnosticsAsync(Fx.Team);
        Assert.Equal(6, restartedDiagnostics.ThroughFeedSeq);
        Assert.Equal(4, restartedDiagnostics.ProjectedEvents);
        Assert.Equal(5, restartedDiagnostics.ProjectedFacts);
        Assert.Equal(2, restartedDiagnostics.NotEvaluatedCount);
        Assert.Equal(2, restartedDiagnostics.NotEvaluated.Count);
        var restartedState = await restartedLedger.GetStateAsync(Fx.Team);
        Assert.Equal(6, restartedState!.S2.ThroughFeedSeq);
        Assert.Equal(5, restartedState.Facts.Count);

        var ownerPage = await restartedLedger.QueryS2Async(Fx.Team, new AuditS2Query { Kind = "domain", Limit = 2 }, Owner);
        Assert.True(ownerPage.Allowed);
        Assert.Equal(2, ownerPage.Items.Count);
        Assert.True(ownerPage.HasMore);
        Assert.Equal(4, ownerPage.TotalMatched);
        Assert.NotNull(ownerPage.NextCursor);
        var secondPage = await restartedLedger.QueryS2Async(Fx.Team, new AuditS2Query { Kind = "domain", Limit = 2, Cursor = ownerPage.NextCursor }, Owner);
        Assert.Equal(2, secondPage.Items.Count);
        Assert.False(secondPage.HasMore);
        Assert.Empty(ownerPage.Items.Select(i => i.Id).Intersect(secondPage.Items.Select(i => i.Id)));
        var pageJson = AuditJson.Serialize(ownerPage);
        Assert.DoesNotContain("payload", pageJson, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("textPreview", pageJson, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("titleShort", pageJson, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("SECRET", pageJson, StringComparison.Ordinal);
        var discussionPage = await restartedLedger.QueryS2Async(Fx.Team, new AuditS2Query { Kind = "discussion" }, Owner);
        var discussionItem = Assert.Single(discussionPage.Items);
        Assert.Equal(2, discussionItem.Round);
        Assert.Equal(5, discussionItem.Total);
        Assert.Equal("active", discussionItem.DiscussionStatus);
        var notEvalPage = await restartedLedger.QueryS2Async(Fx.Team, new AuditS2Query { Kind = "not_evaluated" }, Owner);
        Assert.Equal(2, notEvalPage.Items.Count);
        Assert.All(notEvalPage.Items, i => Assert.Equal("not_evaluated", i.ItemKind));
        var forbidden = await restartedLedger.QueryS2Async(Fx.Team, new AuditS2Query(), new AuditQueryPrincipal { ActorId = "member-1", Role = "member" });
        Assert.False(forbidden.Allowed);
        Assert.Equal("forbidden", forbidden.ErrorCode);
        Assert.Empty(forbidden.Items);
        var anonymous = await restartedLedger.QueryS2Async(Fx.Team, new AuditS2Query(), new AuditQueryPrincipal { ActorId = "", Role = "admin" });
        Assert.False(anonymous.Allowed);
        var invalidLimit = await restartedLedger.QueryS2Async(Fx.Team, new AuditS2Query { Limit = 101 }, Owner);
        Assert.Equal("invalid_query", invalidLimit.ErrorCode);
        var invalidCursor = await restartedLedger.QueryS2Async(Fx.Team, new AuditS2Query { Cursor = "bad" }, Owner);
        Assert.Equal("invalid_cursor", invalidCursor.ErrorCode);

        var sent = 0;
        var batchIndex = 0;
        foreach (var count in new[] { 256, 256, 8 })
        {
            var many = Enumerable.Range(0, count).Select(j => new DomainFactProjectionInput { EventId = "evt-many-" + (7 + sent + j), EventType = "team.created", FeedSeq = 7 + sent + j, OccurredAtMs = Fx.T0 + 1000 + j, TeamId = Fx.Team }).ToArray();
            var manyResult = await restartedLedger.ApplyS2DomainEventsAsync(Fx.Team, many, "s2-many-" + batchIndex);
            Assert.Equal(AuditCommitStatus.Committed, manyResult.Commit.Status);
            Assert.Equal(many.Length, manyResult.NotEvaluatedEvents);
            sent += count;
            batchIndex++;
        }
        var bounded = await restartedLedger.GetS2DiagnosticsAsync(Fx.Team);
        Assert.Equal(522, bounded.NotEvaluatedCount);
        Assert.Equal(64, bounded.NotEvaluated.Count);
        Assert.Equal(526, bounded.ThroughFeedSeq);
        var boundedState = await restartedLedger.GetStateAsync(Fx.Team);
        Assert.Equal(5, boundedState!.Facts.Count);
        Assert.Equal(AuditS2Limits.MaxNotEvaluatedStored, boundedState.S2.NotEvaluated.Count);
        Assert.Equal(526, boundedState.S2.RecentAppliedEvents.Count);
    }

    [Fact]
    public async Task Rule_state_and_cooldown_persist_across_restart_and_suppress_duplicate_hits()
    {
        var store = new InMemoryAuditGrainStore();
        var clock = new FixedClock(Fx.T0 + 500);
        var ledger = new AuditLedger(store, clock);
        var ingest = await ledger.ApplyS2DomainEventsAsync(Fx.Team, new[] { Discussion(feedSeq: 1, eventId: "evt-discussion-rule", pending: 0) }, "s2-rule-ingest");
        Assert.Equal(AuditCommitStatus.Committed, ingest.Commit.Status);
        var cooldownRule = """
        {
          "ruleId": "discussion-cooldown-remind",
          "ruleVersion": "1.0.0",
          "title": "Discussion awaiting leader with cooldown",
          "scope": { "factTypes": ["DiscussionFact"] },
          "when": {
            "all": [
              { "eventType": "DiscussionFact" },
              { "compare": { "field": "DiscussionFact.role", "op": "eq", "value": "leader" } },
              { "compare": { "field": "DiscussionFact.discussion.available", "op": "eq", "value": true } },
              { "compare": { "field": "DiscussionFact.discussion.hasActiveRound", "op": "eq", "value": true } },
              { "compare": { "field": "DiscussionFact.discussion.awaitingLeader", "op": "gt", "value": 0 } }
            ]
          },
          "emit": { "severity": "medium", "messageCode": "DISCUSSION_COOLDOWN_REMIND", "templateId": "audit.discussion.awaiting.leader", "effect": "remind", "cooldownMs": 60000 },
          "fallback": { "onMissingFields": "not_evaluated", "onError": "observe" },
          "shadow": false,
          "enabled": true
        }
        """;
        var compiled = RuleSetCompiler.Compile("cooldown-v1", new[] { cooldownRule });
        Assert.True(compiled.Ok, string.Join("; ", compiled.Diagnostics.Select(d => d.Code + ":" + d.Pointer + ":" + d.Message)));
        var rules = compiled.Snapshot!;
        var authority = AuthorityProjector.FromAuthorityFact(Fx.Authority("leader"));
        Assert.True(authority.IsAuthorizable);
        var first = await ledger.EvaluateS2RulesAsync(Fx.Team, rules, Fx.T0 + 1000, authority, "pol-1", "eval-1");
        Assert.Equal(AuditCommitStatus.Committed, first.Commit.Status);
        Assert.NotNull(first.Evaluation);
        var firstHit = Assert.Single(first.Evaluation!.Findings, f => f.RuleId == "discussion-cooldown-remind");
        Assert.Equal("hit", firstHit.Verdict);
        var stateAfterFirst = await ledger.GetStateAsync(Fx.Team);
        Assert.Single(stateAfterFirst!.Findings);
        Assert.Contains("discussion-cooldown-remind|", stateAfterFirst.S2.RuleStateEntries.Keys.Single());
        var diagnostics = await ledger.GetS2DiagnosticsAsync(Fx.Team);
        Assert.Equal(1, diagnostics.RuleStateEntries);
        Assert.Contains("discussion-cooldown-remind", diagnostics.RuleStateCooldownRuleIds);

        var restartedLedger = new AuditLedger(store, new FixedClock(Fx.T0 + 2000));
        var second = await restartedLedger.EvaluateS2RulesAsync(Fx.Team, rules, Fx.T0 + 2000, authority, "pol-1", "eval-2");
        Assert.Equal(AuditCommitStatus.Committed, second.Commit.Status);
        var suppressed = Assert.Single(second.Evaluation!.Findings, f => f.RuleId == "discussion-cooldown-remind");
        Assert.Equal("suppressed", suppressed.Verdict);
        Assert.Equal("cooldown", suppressed.Suppression);
        Assert.Equal(1, second.Evaluation.Counters.Suppressed);
        Assert.Equal(0, second.Evaluation.Counters.Hits);
        var replay = await restartedLedger.EvaluateS2RulesAsync(Fx.Team, rules, Fx.T0 + 2000, authority, "pol-1", "eval-2");
        Assert.Equal(AuditCommitStatus.AlreadyCommitted, replay.Commit.Status);

        var laterLedger = new AuditLedger(store, new FixedClock(Fx.T0 + 120000));
        var third = await laterLedger.EvaluateS2RulesAsync(Fx.Team, rules, Fx.T0 + 120000, authority, "pol-1", "eval-3");
        Assert.Equal(AuditCommitStatus.Committed, third.Commit.Status);
        var laterHit = Assert.Single(third.Evaluation!.Findings, f => f.RuleId == "discussion-cooldown-remind");
        Assert.Equal("hit", laterHit.Verdict);
        Assert.Equal(1, third.Evaluation.Counters.Hits);
        var findingsPage = await laterLedger.QueryS2Async(Fx.Team, new AuditS2Query { Kind = "finding", RuleId = "discussion-cooldown-remind" }, Owner);
        Assert.True(findingsPage.Allowed);
        Assert.Equal(3, findingsPage.TotalMatched);
        Assert.Contains(findingsPage.Items, i => i.Verdict == "hit");
        Assert.Contains(findingsPage.Items, i => i.Verdict == "suppressed");
        var allRules = RuleSetCompiler.Compile("all-s2", BuiltInRules.AllJson());
        Assert.Equal(6, allRules.Snapshot!.Rules.Count);
        Assert.All(allRules.Snapshot.Rules, r => Assert.True(r.Scope.FactTypes.Count > 0));
        var shadow = RuleSetCompiler.Compile("shadow-check", new[] { BuiltInRules.Json(BuiltInRules.AuditDiscussionAwaitingLeaderId).Replace("\"shadow\": false", "\"shadow\": true") });
        Assert.True(shadow.Ok);
        Assert.True(shadow.Snapshot!.ById[BuiltInRules.AuditDiscussionAwaitingLeaderId].Shadow);
        var shadowResult = RuleEvaluator.Evaluate(shadow.Snapshot, Fx.Snapshot((await laterLedger.GetStateAsync(Fx.Team))!.Facts.OfType<DiscussionFact>().Single(), Fx.Authority("leader")), new TimeProviderSnapshot { NowMs = Fx.T0 + 130000 }, authority);
        Assert.Empty(shadowResult.Findings);
        Assert.NotEmpty(shadowResult.ShadowFindings);
        Assert.Equal("shadow_hit", shadowResult.ShadowFindings.Single().Verdict);
    }

    [Fact]
    public async Task Feed_identity_index_proves_duplicates_conflicts_beyond_recent_window_and_is_bounded()
    {
        static DomainFactProjectionInput NotReady(long seq, string? eventId = null, long? at = null) => new()
        {
            EventId = eventId ?? "evt-seq-" + seq, EventType = "team.created", FeedSeq = seq, OccurredAtMs = at ?? Fx.T0 + seq, TeamId = Fx.Team
        };
        var store = new InMemoryAuditGrainStore();
        var clock = new FixedClock(Fx.T0 + 500);
        var ledger = new AuditLedger(store, clock);
        for (var start = 1; start <= 2100; start += 250)
        {
            var batch = Enumerable.Range(start, Math.Min(250, 2101 - start)).Select(i => NotReady(i)).ToArray();
            var result = await ledger.ApplyS2DomainEventsAsync(Fx.Team, batch, "bulk-" + start);
            Assert.Equal(AuditCommitStatus.Committed, result.Commit.Status);
        }
        var state = await ledger.GetStateAsync(Fx.Team);
        Assert.NotNull(state);
        Assert.Equal(2100, state!.S2.ThroughFeedSeq);
        Assert.Equal(2100, state.S2.AppliedIdentities.Count);
        Assert.Equal(AuditS2Limits.MaxRecentAppliedEvents, state.S2.RecentAppliedEvents.Count);
        Assert.DoesNotContain(state.S2.RecentAppliedEvents, e => e.FeedSeq == 1 || e.FeedSeq == 52);
        Assert.Equal("evt-seq-1", state.S2.AppliedIdentities[0].EventId);
        Assert.Equal(64, state.S2.AppliedIdentities[0].Fingerprint.Length);
        Assert.Equal("evt-seq-2100", state.S2.AppliedIdentities[^1].EventId);
        var s2Json = AuditJson.SerializeInternal(state.S2);
        Assert.True(s2Json.Length < 1_200_000, $"S2 persisted identity/diagnostic state exceeded 1.2M chars budget: {s2Json.Length}");
        Assert.True(s2Json.Length / 2100 <= 512, $"average per feed identity exceeds 512 chars: {s2Json.Length / 2100}");
        var diagnostics = await ledger.GetS2DiagnosticsAsync(Fx.Team);
        Assert.Equal(2100, diagnostics.ThroughFeedSeq);
        Assert.Equal(2100, diagnostics.AppliedIdentitiesStored);
        Assert.Equal(AuditS2Limits.MaxRecentAppliedEvents, diagnostics.RecentAppliedEventsStored);
        Assert.Empty(state.Facts);

        var writesBefore = store.WriteCount;
        var beforeState = AuditJson.SerializeInternal(await ledger.GetStateAsync(Fx.Team));
        var duplicateOld = await ledger.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(1) }, "old-dup-1");
        Assert.Equal(AuditCommitStatus.Committed, duplicateOld.Commit.Status);
        Assert.Equal(1, duplicateOld.Duplicates);
        Assert.Equal(0, duplicateOld.ProjectedEvents);
        Assert.Equal(0, duplicateOld.NotEvaluatedEvents);
        Assert.Equal(2100, duplicateOld.ThroughFeedSeq);
        var afterDuplicate = await ledger.GetStateAsync(Fx.Team);
        Assert.Equal(2100, afterDuplicate!.S2.ThroughFeedSeq);
        Assert.Equal(2100, afterDuplicate.S2.AppliedIdentities.Count);
        Assert.Equal(2100, afterDuplicate.S2.NotEvaluatedCount);
        Assert.Equal(AuditS2Limits.MaxNotEvaluatedStored, afterDuplicate.S2.NotEvaluated.Count);
        Assert.Equal(AuditS2Limits.MaxRecentAppliedEvents, afterDuplicate.S2.RecentAppliedEvents.Count);
        writesBefore++;

        var conflictEventId = await ledger.ApplyS2DomainEventsAsync(Fx.Team, new[] { new DomainFactProjectionInput { EventId = "evt-different", EventType = "team.created", FeedSeq = 1, OccurredAtMs = Fx.T0 + 1, TeamId = Fx.Team } }, "old-conflict-eventid");
        Assert.Equal(AuditCommitStatus.ValidationFailed, conflictEventId.Commit.Status);
        Assert.Equal("FEED_SEQ_CONFLICT", conflictEventId.Commit.ErrorCode);
        Assert.Equal(writesBefore, store.WriteCount);
        Assert.Equal(2100, (await ledger.GetStateAsync(Fx.Team))!.S2.ThroughFeedSeq);
        Assert.Equal(2100, (await ledger.GetStateAsync(Fx.Team))!.S2.AppliedIdentities.Count);
        var conflictHash = await ledger.ApplyS2DomainEventsAsync(Fx.Team, new[] { new DomainFactProjectionInput { EventId = "evt-seq-1", EventType = "team.created", FeedSeq = 1, OccurredAtMs = Fx.T0 + 99999, TeamId = Fx.Team } }, "old-conflict-hash");
        Assert.Equal(AuditCommitStatus.ValidationFailed, conflictHash.Commit.Status);
        Assert.Equal("IDEMPOTENCY_CONFLICT", conflictHash.Commit.ErrorCode);
        Assert.Equal(writesBefore, store.WriteCount);
        var conflict52 = await ledger.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(52, eventId: "evt-other-52") }, "old-conflict-52");
        Assert.Equal(AuditCommitStatus.ValidationFailed, conflict52.Commit.Status);
        Assert.Equal("FEED_SEQ_CONFLICT", conflict52.Commit.ErrorCode);
        var afterConflicts = await ledger.GetStateAsync(Fx.Team);
        Assert.Equal(2100, afterConflicts!.S2.ThroughFeedSeq);
        Assert.Equal(2100, afterConflicts.S2.AppliedIdentities.Count);
        Assert.Equal(2100, afterConflicts.S2.NotEvaluatedCount);
        Assert.Empty(afterConflicts.Facts);
        Assert.Equal(writesBefore, store.WriteCount);

        var restarted = new AuditLedger(store, new FixedClock(Fx.T0 + 7000));
        var restartedBefore = AuditJson.SerializeInternal(await restarted.GetStateAsync(Fx.Team));
        var restartedConflict = await restarted.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(1, eventId: "evt-restart-different") }, "restart-conflict-1");
        Assert.Equal(AuditCommitStatus.ValidationFailed, restartedConflict.Commit.Status);
        Assert.Equal("FEED_SEQ_CONFLICT", restartedConflict.Commit.ErrorCode);
        var restartedHashConflict = await restarted.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(52, at: Fx.T0 + 88888) }, "restart-conflict-hash-52");
        Assert.Equal(AuditCommitStatus.ValidationFailed, restartedHashConflict.Commit.Status);
        Assert.Equal("IDEMPOTENCY_CONFLICT", restartedHashConflict.Commit.ErrorCode);
        Assert.Equal(writesBefore, store.WriteCount);
        Assert.Equal(restartedBefore, AuditJson.SerializeInternal(await restarted.GetStateAsync(Fx.Team)));
        var restartedDuplicate = await restarted.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(52), NotReady(1) }, "restart-dup-old");
        Assert.Equal(AuditCommitStatus.Committed, restartedDuplicate.Commit.Status);
        Assert.Equal(2, restartedDuplicate.Duplicates);
        Assert.Equal(2100, restartedDuplicate.ThroughFeedSeq);
        Assert.Equal(2100, (await restarted.GetStateAsync(Fx.Team))!.S2.AppliedIdentities.Count);

        var nextBatch = new[] { NotReady(2101), NotReady(2102) };
        var next = await restarted.ApplyS2DomainEventsAsync(Fx.Team, nextBatch, "restart-next");
        Assert.Equal(AuditCommitStatus.Committed, next.Commit.Status);
        Assert.Equal(2102, next.ThroughFeedSeq);
        Assert.Equal(2102, (await restarted.GetStateAsync(Fx.Team))!.S2.AppliedIdentities.Count);
        var oldAfterNext = await restarted.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(52, eventId: "evt-after-next-other") }, "after-next-old-conflict");
        Assert.Equal(AuditCommitStatus.ValidationFailed, oldAfterNext.Commit.Status);
        Assert.Equal("FEED_SEQ_CONFLICT", oldAfterNext.Commit.ErrorCode);
        Assert.Equal(2102, (await restarted.GetStateAsync(Fx.Team))!.S2.ThroughFeedSeq);

        var capStore = new InMemoryAuditGrainStore();
        var capLedger = new AuditLedger(capStore, new FixedClock(Fx.T0 + 500));
        var four = Enumerable.Range(1, 4).Select(i => NotReady(i)).ToArray();
        var cappedOk = await capLedger.ApplyS2DomainEventsAsync(Fx.Team, four, "cap-ok", maxTrackedEvents: 4);
        Assert.Equal(AuditCommitStatus.Committed, cappedOk.Commit.Status);
        Assert.Equal(4, (await capLedger.GetStateAsync(Fx.Team))!.S2.AppliedIdentities.Count);
        var capWrites = capStore.WriteCount;
        var capState = AuditJson.SerializeInternal(await capLedger.GetStateAsync(Fx.Team));
        var cappedReject = await capLedger.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(5) }, "cap-over", maxTrackedEvents: 4);
        Assert.Equal(AuditCommitStatus.ValidationFailed, cappedReject.Commit.Status);
        Assert.Equal("FEED_IDENTITY_CAPACITY", cappedReject.Commit.ErrorCode);
        Assert.Equal(capWrites, capStore.WriteCount);
        Assert.Equal(capState, AuditJson.SerializeInternal(await capLedger.GetStateAsync(Fx.Team)));
        var capRecovered = await capLedger.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(5) }, "cap-over", maxTrackedEvents: 5);
        Assert.Equal(AuditCommitStatus.Committed, capRecovered.Commit.Status);
        Assert.Equal(5, (await capLedger.GetStateAsync(Fx.Team))!.S2.AppliedIdentities.Count);

        var legacyStore = new InMemoryAuditGrainStore();
        legacyStore.ReplaceStateForTest(Fx.Team, new AuditLedgerState
        {
            TeamId = Fx.Team, Revision = 1,
            S2 = new AuditS2State { ThroughFeedSeq = 1, RecentAppliedEvents = new List<AuditS2AppliedEvent> { new() { FeedSeq = 1, EventId = "evt-seq-1", EventType = "team.created", Outcome = "not_evaluated", Code = "not_projected_v1" } } }
        });
        var legacyLedger = new AuditLedger(legacyStore, new FixedClock(Fx.T0 + 500));
        var legacyResult = await legacyLedger.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(1) }, "legacy-dup");
        Assert.Equal(AuditCommitStatus.ValidationFailed, legacyResult.Commit.Status);
        Assert.Equal("FEED_IDENTITY_UNVERIFIABLE", legacyResult.Commit.ErrorCode);
        Assert.Equal(0, legacyStore.WriteCount);
        var legacyNext = await legacyLedger.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(2) }, "legacy-next");
        Assert.Equal(AuditCommitStatus.ValidationFailed, legacyNext.Commit.Status);
        Assert.Equal("FEED_IDENTITY_UNVERIFIABLE", legacyNext.Commit.ErrorCode);
        Assert.Equal(0, legacyStore.WriteCount);

        var corruptStore = new InMemoryAuditGrainStore();
        corruptStore.ReplaceStateForTest(Fx.Team, new AuditLedgerState
        {
            TeamId = Fx.Team, Revision = 1,
            S2 = new AuditS2State { ThroughFeedSeq = 1, AppliedIdentities = new List<AuditS2AppliedIdentity> { new() { FeedSeq = 1, EventId = "evt-seq-1", Fingerprint = "short" } } }
        });
        var corruptLedger = new AuditLedger(corruptStore, new FixedClock(Fx.T0 + 500));
        var corruptResult = await corruptLedger.ApplyS2DomainEventsAsync(Fx.Team, new[] { NotReady(1) }, "corrupt-id");
        Assert.Equal(AuditCommitStatus.ValidationFailed, corruptResult.Commit.Status);
        Assert.Equal("FEED_IDENTITY_CORRUPT", corruptResult.Commit.ErrorCode);
        Assert.Equal(0, corruptStore.WriteCount);
    }
}
