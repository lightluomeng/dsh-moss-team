using DshMossTeam.Audit;
using DshMossTeam.Host;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TurnAuditHotCacheTests : IDisposable
{
    private const long T0 = 1766500000000L;
    private readonly string? previousThreshold;

    public TurnAuditHotCacheTests()
    {
        previousThreshold = Environment.GetEnvironmentVariable("MOSS_AUDIT_HOT_MIN_FACTS");
        Environment.SetEnvironmentVariable("MOSS_AUDIT_HOT_MIN_FACTS", null);
    }

    public void Dispose() => Environment.SetEnvironmentVariable("MOSS_AUDIT_HOT_MIN_FACTS", previousThreshold);

    [Fact]
    public void Default_published_builtin_rules_are_recognized_as_the_hot_ruleset()
    {
        var registry = new RuleRegistry();
        var published = registry.TryPublish("m159-default", BuiltInRules.AllJson());
        Assert.True(published.Ok);
        var cache = new TurnAuditHotCache();

        Assert.True(cache.IsBuiltInActive(registry));
    }

    [Fact]
    public void Builtin_rule_ids_with_changed_content_are_not_treated_as_hot_ruleset()
    {
        var modified = BuiltInRules.AllJson().Select(s => s.Replace("Leader must not ask tool in non-coop mode", "Changed builtin rule content", StringComparison.Ordinal)).ToList();
        var registry = new RuleRegistry();
        Assert.True(registry.TryPublish("changed-content", modified).Ok);
        Assert.False(new TurnAuditHotCache().IsBuiltInActive(registry));
    }

    [Fact]
    public async Task Fast_team_validation_recovers_when_previously_missing_state_appears()
    {
        Assert.Null(Environment.GetEnvironmentVariable("MOSS_AUDIT_HOT_MIN_FACTS"));
        var store = new InMemoryAuditGrainStore();
        var ledger = new AuditLedger(store);
        var cache = new TurnAuditHotCache();
        Assert.False(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
        store.ReplaceStateForTest("team-a", new AuditLedgerState { TeamId = "team-a", Revision = 1 });
        Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
    }

    private static SessionFact Session(string session, string role, string? root = null, string? parent = null) => new()
    {
        FactId = "session-" + session, OccurredAtMs = T0, TeamId = "team-a", SessionId = session, ActorRole = role, ActorKind = "leader", RootSessionId = root, ParentSessionId = parent, Status = "active", Preset = "dsh",
    };

    private static TurnFact Turn(string session, string role, string turn = "turn-shared") => new()
    {
        FactId = "turn-" + session + "-" + turn, OccurredAtMs = T0 + 1, TeamId = "team-a", SessionId = session, TurnId = turn, ActorRole = role, ActorKind = "leader", Status = "started", EventId = "old-event-" + session, SourceKind = "unknown", SelfIds = new List<string> { session },
    };

    private static ToolCallFact Tool(string id, string session, string role, string outcome = "ok", long offset = 2) => new()
    {
        FactId = id, OccurredAtMs = T0 + offset, TeamId = "team-a", SessionId = session, TurnId = "turn-shared", ToolCallId = id, ActorRole = role, ActorKind = "leader", ToolName = "dmt_list", ToolCategory = "dmt", Phase = "post-execute", Outcome = outcome, Status = outcome == "ok" ? "ok" : "error", Attempts = 1,
    };

    private static AuditReceipt Receipt(string key, long revision, params string[] refs) => new()
    {
        ReceiptId = "old-" + key, TeamId = "team-a", IdempotencyKey = key, Kind = "facts", RequestHash = "old-hash-" + key, Revision = revision, StateHash = "old-state-" + key, RefIds = refs.ToList(),
    };

    private static AuditLedgerState State(params FactBase[] facts)
    {
        var diagnostic = FactsSnapshot.FromFacts("test-fixture", facts, "team-a");
        if (diagnostic.Incomplete || diagnostic.ValidationErrors.Count > 0) throw new InvalidOperationException("fixture invalid: " + string.Join("; ", diagnostic.ValidationErrors));
        var state = new AuditLedgerState { TeamId = "team-a", Revision = 10, Facts = facts.ToList() };
        foreach (var receipt in new[] { Receipt("old-leader", 7, "turn-s1-turn-shared"), Receipt("old-member", 11, "turn-s2-turn-shared"), Receipt("old-anon", 13, "turn-s3-turn-shared") }) state.Receipts[receipt.IdempotencyKey] = receipt;
        return state;
    }

    private static AuditScopeKey Scope(string role, string session, string? root = null, string? parent = null)
    {
        Assert.True(AuditScopeKey.TryCreate("team-a", role, session, out var scope, out _, rootSessionId: root, parentSessionId: parent));
        return scope!;
    }

    [Fact]
    public async Task First_writes_seed_each_scope_independently_with_original_history_receipts_and_error_window()
    {
        var store = new InMemoryAuditGrainStore();
        var state = State(Session("s1", "leader"), Turn("s1", "leader"), Tool("old-error", "s1", "leader", "error", 2), Session("s2", "member"), Turn("s2", "member"), Tool("member-error", "s2", "member", "error", 3));
        var oldFinding = new AuditFinding { FindingId = "old-finding", TeamId = "team-a", SessionId = "s1", EvidenceRefs = new List<string> { "old-error" }, RuleId = "tool-failure-window", Status = "open", Verdict = "hit", CreatedAtMs = T0 + 2 };
        state.Findings.Add(oldFinding);
        store.ReplaceStateForTest("team-a", state);
        var ledger = new AuditLedger(store);
        var cache = new TurnAuditHotCache();
        Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
        var leader = Scope("leader", "s1");
        var member = Scope("member", "s2");
        var first = await cache.AppendAsync(leader, "turn-shared", "r1", "new-leader-1", "hash-1", "hot-toolcall", new FactBase[] { Tool("leader-new-1", "s1", "leader", "error", 4) }, Array.Empty<AuditFinding>(), T0 + 4);
        Assert.True(first.Ok);
        var second = await cache.AppendAsync(leader, "turn-shared", "r1", "new-leader-2", "hash-2", "hot-toolcall", new FactBase[] { Tool("leader-new-2", "s1", "leader", "error", 5) }, Array.Empty<AuditFinding>(), T0 + 5);
        Assert.True(second.Ok);
        var lp = cache.GetProjection(leader, "turn-shared", "r1", T0);
        Assert.Contains(lp.ActiveFindings, f => f.FindingId == "old-finding");
        Assert.True(lp.Receipts.Any(r => r.IdempotencyKey == "old-leader"), "seeded receipts: " + string.Join(",", lp.Receipts.Select(r => r.IdempotencyKey)) + " state refs: " + string.Join(";", state.Receipts.Values.Select(r => r.IdempotencyKey + "=" + string.Join("|", r.RefIds))));
        Assert.Equal("old-old-leader", lp.Receipts.Single(r => r.IdempotencyKey == "old-leader").ReceiptId);
        Assert.Equal(7, lp.Receipts.Single(r => r.IdempotencyKey == "old-leader").Revision);
        Assert.All(lp.Receipts.Where(r => r.IdempotencyKey.StartsWith("new-leader", StringComparison.Ordinal)), r => Assert.True(r.Revision > 7));
        Assert.Equal(new long[] { T0 + 2, T0 + 4, T0 + 5 }, lp.ToolFailureWindows["dmt_list|s1"].OrderBy(x => x).ToArray());
        Assert.Contains("tool-failure-window|dmt_list|s1", lp.WarningKeys);
        Assert.DoesNotContain(lp.ActiveFindings, f => f.FindingId == "old-finding" && f.TeamId != "team-a");
        Assert.DoesNotContain(lp.ActiveFacts, f => f.FactId == "member-error");
        Assert.All(lp.ActiveFacts.Where(f => f.FactId.StartsWith("new-leader", StringComparison.Ordinal)), f => Assert.Equal("old-event-s1", lp.ActiveFacts.OfType<TurnFact>().Single(t => t.FactId == "turn-s1-turn-shared").EventId));
        var m = await cache.AppendAsync(member, "turn-shared", "r1", "new-member-1", "hash-m", "hot-toolcall", new FactBase[] { Tool("member-new", "s2", "member", "ok", 6) }, Array.Empty<AuditFinding>(), T0 + 6);
        Assert.True(m.Ok);
        var mp = cache.GetProjection(member, "turn-shared", "r1", T0);
        Assert.Equal(4, mp.ActiveFactCount);
        Assert.Contains(mp.ActiveFacts, f => f.FactId == "member-error");
        Assert.DoesNotContain(mp.ActiveFacts, f => f.FactId == "old-error");
        Assert.Equal(11, mp.Receipts.Single(r => r.IdempotencyKey == "old-member").Revision);
        Assert.DoesNotContain(mp.ActiveFindings, f => f.FindingId == "old-finding");
    }

    [Fact]
    public async Task Concurrent_first_appends_seed_once_and_a_failed_scope_does_not_disable_other_scope()
    {
        var store = new InMemoryAuditGrainStore();
        store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader"), Session("s2", "member"), Turn("s2", "member")));
        var ledger = new AuditLedger(store);
        var cache = new TurnAuditHotCache();
        var member = Scope("member", "s2");
        var preexisting = cache.GetProjection(member, "turn-shared", "r1", T0);
        Assert.True(preexisting.TryAppend("turn-shared", "r1", "pre-existing", "pre-hash", "hot", new FactBase[] { Tool("pre-existing", "s2", "member") }, Array.Empty<AuditFinding>(), T0 + 20).Ok);
        Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
        var leader = Scope("leader", "s1");
        var tasks = Enumerable.Range(0, 8).Select(i => Task.Run(async () => await cache.AppendAsync(leader, "turn-shared", "r1", "concurrent-" + i, "hash-" + i, "hot-toolcall", new FactBase[] { Tool("concurrent-fact-" + i, "s1", "leader", "ok", 10 + i) }, Array.Empty<AuditFinding>(), T0 + 10 + i))).ToArray();
        var results = await Task.WhenAll(tasks);
        Assert.All(results, r => Assert.True(r.Ok));
        var lp = cache.GetProjection(leader, "turn-shared", "r1", T0);
        Assert.Equal(10, lp.ActiveFactCount);
        Assert.Equal(9, lp.Receipts.Count);
        var failed = await cache.AppendAsync(member, "turn-shared", "r1", "member-after-failed-seed", "hash-fail", "hot-toolcall", new FactBase[] { Tool("member-new", "s2", "member") }, Array.Empty<AuditFinding>(), T0 + 21);
        Assert.False(failed.Ok);
        var leaderAgain = await cache.AppendAsync(leader, "turn-shared", "r1", "leader-after-member-fail", "hash-ok", "hot-toolcall", new FactBase[] { Tool("leader-after", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 22);
        Assert.True(leaderAgain.Ok);
        Assert.Equal(11, lp.ActiveFactCount);
    }

    [Fact]
    public async Task Explicit_parent_scope_requires_matching_session_control_facts_and_conflicting_metadata_fails_closed()
    {
        var store = new InMemoryAuditGrainStore();
        store.ReplaceStateForTest("team-a", State(Session("s-child", "member", "s-root", "s-parent"), Turn("s-child", "member"), Tool("child-error", "s-child", "member", "error")));
        var ledger = new AuditLedger(store);
        var cache = new TurnAuditHotCache();
        Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
        var matching = Scope("member", "s-child", root: "s-root", parent: "s-parent");
        Assert.True((await cache.AppendAsync(matching, "turn-shared", "r1", "child-1", "h", "hot-toolcall", new FactBase[] { Tool("child-new", "s-child", "member") }, Array.Empty<AuditFinding>(), T0 + 10)).Ok);
        Assert.Equal(4, cache.GetProjection(matching, "turn-shared", "r1", T0).ActiveFactCount);
        var wrongParent = Scope("member", "s-child", root: "s-root", parent: "s-other");
        Assert.False((await cache.AppendAsync(wrongParent, "turn-shared", "r1", "wrong-parent", "h", "hot-toolcall", new FactBase[] { Tool("wrong-new", "s-child", "member") }, Array.Empty<AuditFinding>(), T0 + 11)).Ok);
        var wrongRoot = Scope("member", "s-child", root: "s-root2", parent: "s-parent");
        Assert.False((await cache.AppendAsync(wrongRoot, "turn-shared", "r1", "wrong-root", "h", "hot-toolcall", new FactBase[] { Tool("wrong-root-new", "s-child", "member") }, Array.Empty<AuditFinding>(), T0 + 12)).Ok);
        var defaultScope = Scope("member", "s-child");
        Assert.False((await cache.AppendAsync(defaultScope, "turn-shared", "r1", "default-wrong", "h", "hot-toolcall", new FactBase[] { Tool("default-new", "s-child", "member") }, Array.Empty<AuditFinding>(), T0 + 13)).Ok);
    }

    [Fact]
    public async Task File_checkpoint_restores_receipts_facts_sequence_and_fails_closed_per_scope_when_corrupt()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-hot-checkpoint-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader"), Session("s2", "member"), Turn("s2", "member")));
            var ledger = new AuditLedger(store);
            var leader = Scope("leader", "s1");
            var member = Scope("member", "s2");
            var firstCache = new TurnAuditHotCache(new FileTurnAuditCheckpointStore(_ => dir));
            Assert.True(await firstCache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var f1 = Tool("durable-f1", "s1", "leader", "error", 20);
            var first = await firstCache.AppendAsync(leader, "turn-shared", "r1", "durable-key-1", "durable-hash-1", "hot-toolcall", new FactBase[] { f1 }, Array.Empty<AuditFinding>(), T0 + 20);
            Assert.True(first.Ok);
            var m1 = await firstCache.AppendAsync(member, "turn-shared", "r1", "member-key-1", "member-hash-1", "hot-toolcall", new FactBase[] { Tool("member-f1", "s2", "member") }, Array.Empty<AuditFinding>(), T0 + 21);
            Assert.True(m1.Ok);
            var restarted = new TurnAuditHotCache(new FileTurnAuditCheckpointStore(_ => dir));
            Assert.True(await restarted.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var replay = await restarted.AppendAsync(leader, "turn-shared", "r1", "durable-key-1", "durable-hash-1", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 22);
            Assert.True(replay.Ok);
            Assert.Equal(first.Receipt!.ReceiptId, replay.Receipt!.ReceiptId);
            Assert.Equal(first.Receipt.Revision, replay.Receipt.Revision);
            var conflict = await restarted.AppendAsync(leader, "turn-shared", "r1", "durable-key-1", "different-hash", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 23);
            Assert.False(conflict.Ok);
            Assert.True(conflict.Conflict);
            var next = await restarted.AppendAsync(leader, "turn-shared", "r1", "durable-key-2", "durable-hash-2", "hot-toolcall", new FactBase[] { Tool("durable-f2", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 24);
            Assert.True(next.Ok);
            Assert.True(next.Receipt!.Revision > first.Receipt.Revision);
            var lp = restarted.GetProjection(leader, "turn-shared", "r1", T0);
            Assert.Equal(4, lp.ActiveFactCount);
            Assert.Contains(lp.ActiveFacts, f => f.FactId == "durable-f1");
            var leaderFile = Path.Combine(dir, AuditJson.Sha256Hex("team-a\n" + leader.Key("hot")) + ".checkpoint.json");
            var original = File.ReadAllText(leaderFile);
            File.WriteAllText(leaderFile, original[..(original.Length / 2)]);
            var damaged = new TurnAuditHotCache(new FileTurnAuditCheckpointStore(_ => dir));
            Assert.True(await damaged.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var leaderDenied = await damaged.AppendAsync(leader, "turn-shared", "r1", "after-corrupt", "h", "hot-toolcall", new FactBase[] { Tool("corrupt-new", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 25);
            Assert.False(leaderDenied.Ok);
            var memberSurvives = await damaged.AppendAsync(member, "turn-shared", "r1", "member-key-2", "member-hash-2", "hot-toolcall", new FactBase[] { Tool("member-f2", "s2", "member") }, Array.Empty<AuditFinding>(), T0 + 26);
            Assert.True(memberSurvives.Ok);
            var mp = damaged.GetProjection(member, "turn-shared", "r1", T0);
            Assert.Contains(mp.ActiveFacts, f => f.FactId == "member-f1");
            Assert.True(mp.Receipts.Single(r => r.IdempotencyKey == "member-key-1").Revision > 11);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task Seal_binding_recovers_same_key_conflict_by_preserving_both_summaries_and_deduplicates_legacy_retry()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-seal-binding-" + Guid.NewGuid().ToString("N"));
        try
        {
            using var store = new FileTurnAuditJournalStore(dir);
            Assert.True(AuditScopeKey.TryCreate("team-a", "leader", "s1", out var scope, out _));
            var projection = TurnAuditHotProjection.Create(scope!);
            var fact = new ToolCallFact { FactId = "seal-bind-f1", OccurredAtMs = 1766500000000, TeamId = "team-a", SessionId = "s1", ToolCallId = "c1", ToolName = "dmt_list", Outcome = "ok", Status = "ok" };
            Assert.True(projection.TryAppend("turn-bind", "r1", "k1", "h1", "hot", new FactBase[] { fact }, Array.Empty<AuditFinding>(), 1766500000000).Ok);
            var summary = projection.Seal("turn-bind", "r1", 1766500000001);
            summary.WorkspaceId = "workspace/test";
            var legacy = await store.AppendAsync("team-a", summary.ScopeKey, "seal:turn-bind:r1:" + summary.DigestVersion, summary);
            Assert.True(legacy.Appended);
            var retry = AuditJson.Deserialize<TurnAuditSummary>(AuditJson.SerializeInternal(summary))!;
            retry.SealedAtMs += 5000;
            TurnAuditSealBinding.Write(store, retry);
            Assert.Single(await store.ReadScopeAsync("team-a", summary.ScopeKey));
            var primaryKey = "seal:turn-bind:r1:0:" + summary.DigestVersion + ":" + summary.Digest;
            var differentContent = AuditJson.Deserialize<TurnAuditSummary>(AuditJson.SerializeInternal(summary))!;
            differentContent.FactCount++;
            var conflictDir = Path.Combine(dir, "conflict");
            using var conflictStore = new FileTurnAuditJournalStore(conflictDir);
            Assert.True((await conflictStore.AppendAsync("team-a", summary.ScopeKey, primaryKey, summary)).Appended);
            TurnAuditSealBinding.Write(conflictStore, differentContent);
            var records = await conflictStore.ReadScopeAsync("team-a", summary.ScopeKey);
            Assert.Equal(2, records.Count);
            Assert.Equal(primaryKey, records[0].IdempotencyKey);
            Assert.StartsWith("seal-recovery:", records[1].IdempotencyKey, StringComparison.Ordinal);
            Assert.Equal(summary.Digest, AuditJson.Deserialize<TurnAuditSummary>(records[0].SummaryJson)!.Digest);
            Assert.Equal(differentContent.FactCount, AuditJson.Deserialize<TurnAuditSummary>(records[1].SummaryJson)!.FactCount);
            var nextGeneration = AuditJson.Deserialize<TurnAuditSummary>(AuditJson.SerializeInternal(summary))!;
            nextGeneration.SealGeneration = 1;
            TurnAuditSealBinding.Write(store, nextGeneration);
            Assert.Equal(2, (await store.ReadScopeAsync("team-a", summary.ScopeKey)).Count);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    private sealed class FailingCheckpointStore : ITurnAuditCheckpointStore
    {
        public bool Fail;
        public int SaveCalls;
        public FileTurnAuditCheckpointStore Inner;
        public FailingCheckpointStore(string dir) { Inner = new FileTurnAuditCheckpointStore(_ => dir); }
        public TurnAuditCheckpointLoad Load(string teamId, string scopeKey) => Inner.Load(teamId, scopeKey);
        public TurnAuditWalLoad LoadWal(string teamId, string scopeKey) => Inner.LoadWal(teamId, scopeKey);
        public long GetWalSequence(string teamId, string scopeKey) => Inner.GetWalSequence(teamId, scopeKey);
        public long GetWalLength(string teamId, string scopeKey) => Inner.GetWalLength(teamId, scopeKey);
        public void ResetWal(string teamId, string scopeKey, long appliedSequence) => Inner.ResetWal(teamId, scopeKey, appliedSequence);
        public long RotateWal(string teamId, string scopeKey) => Inner.RotateWal(teamId, scopeKey);
        public void AppendWal(string teamId, string scopeKey, TurnAuditWalRecord record) { if (Fail) throw new IOException("injected wal append failure"); Inner.AppendWal(teamId, scopeKey, record); }
        public void Save(TurnAuditCheckpoint checkpoint) { SaveCalls++; if (Fail) throw new IOException("injected checkpoint save failure"); Inner.Save(checkpoint); }
    }

    [Fact]
    public async Task Journal_failure_after_checkpoint_commit_recovers_by_idempotent_reconcile_before_ack()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-hot-journal-recover-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader")));
            var ledger = new AuditLedger(store);
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            var cache = new TurnAuditHotCache(files);
            var leader = Scope("leader", "s1");
            var journalCalls = new List<string>();
            var failJournal = false;
            cache.OnSeal = summary => { journalCalls.Add(summary.TurnId); if (failJournal) throw new IOException("injected journal failure"); };
            Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            Assert.True((await cache.AppendAsync(leader, "turn-shared", "r1", "one-key", "one-hash", "hot-toolcall", new FactBase[] { Tool("one-fact", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 40)).Ok);
            failJournal = true;
            var failed = await cache.AppendAsync(leader, "turn-two", "r2", "two-key", "two-hash", "hot-toolcall", new FactBase[] { Tool("two-fact", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 41);
            Assert.False(failed.Ok);
            Assert.Contains("turn-shared", journalCalls);
            var committed = files.Load("team-a", leader.Key("hot"));
            Assert.True(committed.Valid);
            Assert.Equal("turn-two", committed.Checkpoint!.CurrentTurnId);
            Assert.Equal("turn-shared", committed.Checkpoint.LastSealed!.TurnId);
            Assert.Contains(committed.Checkpoint.Receipts, r => r.IdempotencyKey == "two-key");
            failJournal = false;
            journalCalls.Clear();
            var restarted = new TurnAuditHotCache(files) { OnSeal = summary => journalCalls.Add(summary.TurnId) };
            Assert.True(await restarted.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var recovered = await restarted.AppendAsync(leader, "turn-two", "r2", "two-key", "two-hash", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 42);
            Assert.True(recovered.Ok);
            Assert.Contains("turn-shared", journalCalls);
            var replay = await restarted.AppendAsync(leader, "turn-two", "r2", "two-key", "two-hash", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 43);
            Assert.True(replay.Ok);
            Assert.Equal(recovered.Receipt!.ReceiptId, replay.Receipt!.ReceiptId);
            Assert.Equal(recovered.Receipt.Revision, replay.Receipt.Revision);
            Assert.Single(replayProjection(restarted, leader).Receipts, r => r.IdempotencyKey == "two-key");
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    private static TurnAuditHotProjection replayProjection(TurnAuditHotCache cache, AuditScopeKey scope) => cache.GetProjection(scope, "turn-two", "r2", T0);

    [Fact]
    public async Task Wal_replays_in_order_and_rejects_corrupt_record_and_torn_tail_without_rewriting()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-hot-wal-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader")));
            var ledger = new AuditLedger(store);
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            var cache = new TurnAuditHotCache(files);
            var scope = Scope("leader", "s1");
            Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            Assert.True((await cache.AppendAsync(scope, "turn-shared", "r1", "wal-1", "h1", "hot-toolcall", new FactBase[] { Tool("wal-f1", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 60)).Ok);
            var version1 = cache.CaptureVersion(scope)!;
            Assert.True((await cache.AppendAsync(scope, "turn-shared", "r1", "wal-2", "h2", "hot-toolcall", new FactBase[] { Tool("wal-f2", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 61)).Ok);
            var version2 = cache.CaptureVersion(scope)!;
            Assert.Equal(1, version1.WalSequence);
            Assert.Equal(2, version2.WalSequence);
            Assert.Contains(version1.Receipts, r => r.IdempotencyKey == "wal-1");
            Assert.DoesNotContain(version1.Receipts, r => r.IdempotencyKey == "wal-2");
            Assert.DoesNotContain(version1.ActiveFacts, f => f.FactId == "wal-f2");
            Assert.True(version2.Receipts.Count > version1.Receipts.Count);
            Assert.Contains(version2.ActiveFacts, f => f.FactId == "wal-f2");
            Assert.True(version1.ActiveFactCount < version2.ActiveFactCount);
            var captureWatch = System.Diagnostics.Stopwatch.StartNew();
            for (var captureIndex = 0; captureIndex < 100; captureIndex++) _ = cache.CaptureVersion(scope);
            captureWatch.Stop();
            Console.WriteLine($"capture-average-us={captureWatch.Elapsed.TotalMicroseconds / 100:F2};facts={version2.ActiveFacts.Count};receipts={version2.Receipts.Count}");
            var walFile = Directory.GetFiles(dir, "*.wal").Single();
            var committedWal = File.ReadAllText(walFile);
            File.AppendAllText(walFile, "{\"partial\":");
            var tornBytes = File.ReadAllText(walFile);
            var tornLoad = files.LoadWal("team-a", scope.Key("hot"));
            Assert.False(tornLoad.Valid);
            Assert.Equal("wal-torn-tail", tornLoad.Error);
            Assert.Equal(tornBytes, File.ReadAllText(walFile));
            File.WriteAllText(walFile, committedWal);
            var tornRestart = new TurnAuditHotCache(files);
            Assert.True(await tornRestart.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var restored = tornRestart.GetProjection(scope, "turn-shared", "r1", T0);
            Assert.Contains(restored.ActiveFacts, f => f.FactId == "wal-f1");
            Assert.Contains(restored.ActiveFacts, f => f.FactId == "wal-f2");
            Assert.Equal(2, restored.Receipts.Count(r => r.IdempotencyKey is "wal-1" or "wal-2"));
            var lines = File.ReadAllLines(walFile);
            lines[0] = lines[0].Replace("wal-f1", "tampered");
            File.WriteAllLines(walFile, lines);
            var bad = new TurnAuditHotCache(files);
            Assert.True(await bad.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            Assert.False((await bad.AppendAsync(scope, "turn-shared", "r1", "wal-3", "h3", "hot-toolcall", new FactBase[] { Tool("wal-f3", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 62)).Ok);
            Assert.DoesNotContain(files.LoadWal("team-a", scope.Key("hot")).Records, r => r.IdempotencyKey == "wal-3");
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task Stale_writer_is_rejected_then_reloads_latest_checkpoint_without_lost_update()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-hot-cas-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader")));
            var ledger = new AuditLedger(store);
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            var first = new TurnAuditHotCache(files);
            var second = new TurnAuditHotCache(files);
            var scope = Scope("leader", "s1");
            Assert.True(await first.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            Assert.True((await first.AppendAsync(scope, "turn-a", "r1", "seed-key", "seed-hash", "hot-toolcall", new FactBase[] { Tool("seed-fact", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 50)).Ok);
            Assert.True((await second.AppendAsync(scope, "turn-a", "r1", "second-read", "second-read-hash", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 51)).Ok);
            var stale = await first.AppendAsync(scope, "turn-a", "r1", "stale-key", "stale-hash", "hot-toolcall", new FactBase[] { Tool("stale-fact", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 53);
            Assert.False(stale.Ok);
            var onDisk = files.Load("team-a", scope.Key("hot"));
            Assert.DoesNotContain(onDisk.Checkpoint!.Receipts, r => r.IdempotencyKey == "stale-key");
            Assert.DoesNotContain(onDisk.Checkpoint.ActiveFacts, f => f.FactId == "stale-fact");
            Assert.True((await second.AppendAsync(scope, "turn-a", "r1", "second-new", "second-new-hash", "hot-toolcall", new FactBase[] { Tool("second-fact", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 54)).Ok);
            Assert.True((await first.AppendAsync(scope, "turn-a", "r1", "first-new", "first-new-hash", "hot-toolcall", new FactBase[] { Tool("first-fact", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 52)).Ok);
            var merged = files.Load("team-a", scope.Key("hot"));
            var mergedKeys = merged.Checkpoint!.Receipts.Select(r => r.IdempotencyKey).Concat(files.LoadWal("team-a", scope.Key("hot")).Records.Select(r => r.IdempotencyKey)).ToList();
            Assert.Contains("first-new", mergedKeys);
            Assert.Contains("second-new", mergedKeys);
            Assert.Equal(4, files.GetWalSequence("team-a", scope.Key("hot")));
            Assert.True(merged.Checkpoint.WriteVersion >= 1);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task Failed_checkpoint_save_evicts_unacknowledged_state_and_sequence_survives_seal_and_restart()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-hot-rollback-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader")));
            var ledger = new AuditLedger(store);
            var faults = new FailingCheckpointStore(dir);
            var cache = new TurnAuditHotCache(faults);
            var leader = Scope("leader", "s1");
            Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            faults.Fail = true;
            var unacked = Tool("rollback-fact", "s1", "leader");
            var failed = await cache.AppendAsync(leader, "turn-shared", "r1", "rollback-key", "rollback-hash", "hot-toolcall", new FactBase[] { unacked }, Array.Empty<AuditFinding>(), T0 + 30);
            Assert.False(failed.Ok);
            faults.Fail = false;
            var accepted = Tool("accepted-fact", "s1", "leader");
            var ok = await cache.AppendAsync(leader, "turn-shared", "r1", "accepted-key", "accepted-hash", "hot-toolcall", new FactBase[] { accepted }, Array.Empty<AuditFinding>(), T0 + 31);
            Assert.True(ok.Ok);
            var savesAfterCommit = faults.SaveCalls;
            var fastReplay = await cache.AppendAsync(leader, "turn-shared", "r1", "accepted-key", "accepted-hash", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 31);
            Assert.True(fastReplay.Ok);
            Assert.Equal(ok.Receipt!.ReceiptId, fastReplay.Receipt!.ReceiptId);
            Assert.Equal(savesAfterCommit, faults.SaveCalls);
            var rejectedReplay = await cache.AppendAsync(leader, "turn-shared", "r1", "accepted-key", "different-hash", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 31);
            Assert.False(rejectedReplay.Ok);
            Assert.True(rejectedReplay.Conflict);
            Assert.Equal(savesAfterCommit, faults.SaveCalls);
            var loaded = faults.Inner.Load("team-a", leader.Key("hot"));
            Assert.True(loaded.Valid);
            Assert.DoesNotContain(loaded.Checkpoint!.ActiveFacts, f => f.FactId == "rollback-fact");
            Assert.DoesNotContain(loaded.Checkpoint.Receipts, r => r.IdempotencyKey == "rollback-key");
            Assert.Contains(faults.Inner.LoadWal("team-a", leader.Key("hot")).Records.SelectMany(r => r.Facts), f => f.FactId == "accepted-fact");
            var firstRev = ok.Receipt!.Revision;
            var turned = await cache.AppendAsync(leader, "turn-next", "r2", "next-turn-key", "next-hash", "hot-toolcall", new FactBase[] { Tool("next-fact", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 32);
            Assert.True(turned.Ok);
            Assert.True(turned.Receipt!.Revision > firstRev);
            var afterSeal = faults.Inner.Load("team-a", leader.Key("hot"));
            Assert.Equal("turn-next", afterSeal.Checkpoint!.CurrentTurnId);
            Assert.NotNull(afterSeal.Checkpoint.LastSealed);
            var restarted = new TurnAuditHotCache(faults.Inner);
            Assert.True(await restarted.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var next = await restarted.AppendAsync(leader, "turn-next", "r2", "after-restart-key", "after-hash", "hot-toolcall", new FactBase[] { Tool("after-fact", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 33);
            Assert.True(next.Ok);
            Assert.True(next.Receipt!.Revision > turned.Receipt.Revision);
            Assert.Contains(restarted.GetProjection(leader, "turn-next", "r2", T0).ActiveFacts, f => f.FactId == "next-fact");
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }
    [Fact]
    public void Segmented_wal_preserves_old_and_active_deltas_across_rotations_and_cleanup()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-hot-segments-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            TurnAuditWalRecord Record(long seq) => new() { TeamId = "team-a", ScopeKey = "leader:s1:hot", Sequence = seq, TurnId = "turn-shared", TurnRevision = "r1", IdempotencyKey = "key-" + seq, RequestHash = "hash-" + seq, Kind = "hot-toolcall", Facts = new() { Tool("seg-fact-" + seq, "s1", "leader") }, Findings = new(), NowMs = T0 + seq };
            files.AppendWal("team-a", "leader:s1:hot", Record(1));
            files.AppendWal("team-a", "leader:s1:hot", Record(2));
            Assert.Equal(2, files.RotateWal("team-a", "leader:s1:hot"));
            Assert.Equal(2, files.RotateWal("team-a", "leader:s1:hot"));
            files.AppendWal("team-a", "leader:s1:hot", Record(3));
            Assert.Equal(3, files.RotateWal("team-a", "leader:s1:hot"));
            files.AppendWal("team-a", "leader:s1:hot", Record(4));
            var before = files.LoadWal("team-a", "leader:s1:hot");
            Assert.True(before.Valid);
            Assert.Equal(new long[] { 1, 2, 3, 4 }, before.Records.Select(r => r.Sequence).ToArray());
            Assert.Equal(2, Directory.GetFiles(dir, "*.wal.sealed.*").Length);
            files.ResetWal("team-a", "leader:s1:hot", 3);
            Assert.Empty(Directory.GetFiles(dir, "*.wal.sealed.*"));
            Assert.True(File.Exists(Path.Combine(dir, Path.GetFileName(Directory.GetFiles(dir, "*.wal").Single(x => !x.Contains(".sealed."))))));
            var after = files.LoadWal("team-a", "leader:s1:hot");
            Assert.True(after.Valid);
            Assert.Equal(new long[] { 4 }, after.Records.Select(r => r.Sequence).ToArray());
            files.AppendWal("team-a", "leader:s1:hot", Record(5));
            var restarted = files.LoadWal("team-a", "leader:s1:hot");
            Assert.True(restarted.Valid);
            Assert.Equal(new long[] { 4, 5 }, restarted.Records.Select(r => r.Sequence).ToArray());
            var active = Directory.GetFiles(dir, "*.wal").Single(x => !x.Contains(".sealed."));
            File.AppendAllText(active, "{\"torn\":");
            var original = File.ReadAllText(active);
            var torn = files.LoadWal("team-a", "leader:s1:hot");
            Assert.False(torn.Valid);
            Assert.Equal("wal-torn-tail", torn.Error);
            Assert.Equal(original, File.ReadAllText(active));
            File.WriteAllText(active, original[..original.LastIndexOf('\n')].TrimEnd() + "\n");
            var lines = File.ReadAllLines(active);
            lines[0] = lines[0].Replace("seg-fact-4", "tampered");
            File.WriteAllLines(active, lines);
            Assert.False(files.LoadWal("team-a", "leader:s1:hot").Valid);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public void Segmented_wal_fails_closed_on_missing_segment_or_wrong_scope()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-hot-gaps-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            TurnAuditWalRecord Record(long seq) => new() { TeamId = "team-a", ScopeKey = "leader:s1:hot", Sequence = seq, TurnId = "turn-shared", TurnRevision = "r1", IdempotencyKey = "key-" + seq, RequestHash = "hash-" + seq, Kind = "hot-toolcall", Facts = new() { Tool("gap-fact-" + seq, "s1", "leader") }, Findings = new(), NowMs = T0 + seq };
            files.AppendWal("team-a", "leader:s1:hot", Record(1));
            files.AppendWal("team-a", "leader:s1:hot", Record(2));
            files.RotateWal("team-a", "leader:s1:hot");
            files.AppendWal("team-a", "leader:s1:hot", Record(3));
            files.RotateWal("team-a", "leader:s1:hot");
            files.AppendWal("team-a", "leader:s1:hot", Record(4));
            var wrong = Record(5);
            wrong.TeamId = "team-b";
            Assert.Throws<IOException>(() => files.AppendWal("team-a", "leader:s1:hot", wrong));
            var firstSealed = Directory.GetFiles(dir, "*.wal.sealed.*").OrderBy(x => x, StringComparer.Ordinal).First();
            File.Delete(firstSealed);
            var loaded = files.LoadWal("team-a", "leader:s1:hot");
            Assert.False(loaded.Valid);
            Assert.Equal("wal-sequence-invalid", loaded.Error);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task Background_compaction_keeps_appends_available_and_replays_delta_after_restart()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-background-worker-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader")));
            var ledger = new AuditLedger(store);
            var leader = Scope("leader", "s1");
            var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            var cache = new TurnAuditHotCache(files, 1) { BackgroundBeforeSave = async () => { entered.TrySetResult(); await release.Task; } };
            var diag = new List<string>();
            void Dump(string stage, IEnumerable<AuditReceipt> receipts) => diag.Add(stage + " count=" + receipts.Count() + " [" + string.Join(" | ", receipts.Select(r => $"{r.ReceiptId}/key={r.IdempotencyKey}/rev={r.Revision}/kind={r.Kind}/refs={string.Join(',', r.RefIds)}")) + "]");
            {
                var seededLedgerCache = new TurnAuditHotCache();
                Assert.True(await seededLedgerCache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
                Dump("A-before-seed", seededLedgerCache.GetProjection(leader, "turn-shared", "r1", T0).Receipts);
            }
            Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var first = await cache.AppendAsync(leader, "turn-shared", "r1", "bg-k1", "bg-h1", "hot-toolcall", new FactBase[] { Tool("bg-f1", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 30);
            Assert.True(first.Ok);
            Dump("A-after-first", cache.GetProjection(leader, "turn-shared", "r1", T0).Receipts);
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(1, cache.BackgroundWorkerCount);
            for (var i = 2; i <= 5; i++)
            {
                var appended = await cache.AppendAsync(leader, "turn-shared", "r1", "bg-k" + i, "bg-h" + i, "hot-toolcall", new FactBase[] { Tool("bg-f" + i, "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 30 + i);
                Assert.True(appended.Ok);
                Dump("B-after-k" + i, cache.GetProjection(leader, "turn-shared", "r1", T0).Receipts);
            }
            Assert.False(cache.WaitForBackgroundAsync().IsCompleted);
            release.TrySetResult();
            await cache.WaitForBackgroundAsync().WaitAsync(TimeSpan.FromSeconds(10));
            var committed = files.Load("team-a", leader.Key("hot"));
            Assert.True(committed.Valid);
            Assert.Equal(1, committed.Checkpoint!.AppliedWalSequence);
            Assert.Equal(5, files.GetWalSequence("team-a", leader.Key("hot")));
            Dump("C-worker-done-memory", cache.GetProjection(leader, "turn-shared", "r1", T0).Receipts);
            var restarted = new TurnAuditHotCache(new FileTurnAuditCheckpointStore(_ => dir));
            Assert.True(await restarted.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var replay = await restarted.AppendAsync(leader, "turn-shared", "r1", "bg-k5", "bg-h5", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 40);
            Assert.True(replay.Ok);
            Dump("E-after-replay-k5", restarted.GetProjection(leader, "turn-shared", "r1", T0).Receipts);
            var restored = restarted.GetProjection(leader, "turn-shared", "r1", T0);
            Dump("D-restart-restored", restored.Receipts);
            diag.Add("D-facts " + restored.ActiveFactCount + " [" + string.Join(" | ", restored.ActiveFacts.Select(f => $"{f.FactId}/{f.Type}")) + "]");
            var expectedReceipts = restored.Receipts.Select(r => (r.ReceiptId, r.IdempotencyKey, r.Revision, r.Kind)).ToList();
            Assert.Equal(6, restored.Receipts.Count);
            Assert.Equal(new[] { "old-leader", "bg-k1", "bg-k2", "bg-k3", "bg-k4", "bg-k5" }, restored.Receipts.Select(r => r.IdempotencyKey));
            Assert.Equal(new long[] { 7, 8, 9, 10, 11, 12 }, restored.Receipts.Select(r => r.Revision));
            Assert.Equal("old-old-leader", restored.Receipts[0].ReceiptId);
            Assert.Equal("facts", restored.Receipts[0].Kind);
            Assert.Equal(new[] { "turn-s1-turn-shared" }, restored.Receipts[0].RefIds);
            Assert.Equal(5, restored.Receipts.Count(r => r.Kind == "hot-toolcall"));
            Assert.Equal(6, restored.Receipts.Select(r => r.ReceiptId).Distinct().Count());
            Assert.Equal(replay.Receipt!.ReceiptId, restored.Receipts.Single(r => r.IdempotencyKey == "bg-k5").ReceiptId);
            Assert.Equal(replay.Receipt.Revision, restored.Receipts.Single(r => r.IdempotencyKey == "bg-k5").Revision);
            Assert.Equal(new[] { "bg-f1", "bg-f2", "bg-f3", "bg-f4", "bg-f5" }, restored.ActiveFacts.Where(f => f.FactId.StartsWith("bg-f", StringComparison.Ordinal)).Select(f => f.FactId));
            for (var i = 1; i <= 5; i++) Assert.Contains(restored.Receipts, r => r.IdempotencyKey == "bg-k" + i);
            Assert.Contains(restored.ActiveFacts, f => f.FactId == "bg-f1");
            Assert.Contains(restored.ActiveFacts, f => f.FactId == "bg-f5");
            Assert.True((await restarted.AppendAsync(leader, "turn-shared", "r1", "bg-k6", "bg-h6", "hot-toolcall", new FactBase[] { Tool("bg-f6", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 41)).Ok);
            Assert.Equal(6, files.GetWalSequence("team-a", leader.Key("hot")));
            var finalReceipts = restarted.GetProjection(leader, "turn-shared", "r1", T0).Receipts;
            Assert.Equal(expectedReceipts, finalReceipts.Take(6).Select(r => (r.ReceiptId, r.IdempotencyKey, r.Revision, r.Kind)));
            Assert.Equal(7, finalReceipts.Count);
            Assert.Equal("bg-k6", finalReceipts[6].IdempotencyKey);
            Assert.Equal(13, finalReceipts[6].Revision);
            if (Environment.GetEnvironmentVariable("MOSS_WORKER_DIAG") is { Length: > 0 } diagPath) File.WriteAllLines(diagPath, diag);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task Failed_background_save_keeps_wal_and_retries_without_duplicate_receipts()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-background-fail-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader")));
            var ledger = new AuditLedger(store);
            var leader = Scope("leader", "s1");
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            var fail = true;
            var cache = new TurnAuditHotCache(files, 1) { BackgroundBeforeSave = () => fail ? Task.FromException(new IOException("injected-before-save")) : Task.CompletedTask };
            Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var first = await cache.AppendAsync(leader, "turn-shared", "r1", "fail-k1", "fail-h1", "hot-toolcall", new FactBase[] { Tool("fail-f1", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 31);
            Assert.True(first.Ok);
            var deadline = DateTime.UtcNow.AddSeconds(5);
            while (cache.BackgroundWorkerCount != 0 && DateTime.UtcNow < deadline) await Task.Delay(10);
            Assert.Equal(0, cache.BackgroundWorkerCount);
            var beforeRetry = files.Load("team-a", leader.Key("hot"));
            Assert.True(beforeRetry.Valid);
            Assert.Equal(0, beforeRetry.Checkpoint!.AppliedWalSequence);
            Assert.Equal(1, files.GetWalSequence("team-a", leader.Key("hot")));
            Assert.Single(Directory.GetFiles(dir, "*.wal.sealed.*"));
            fail = false;
            var second = await cache.AppendAsync(leader, "turn-shared", "r1", "fail-k2", "fail-h2", "hot-toolcall", new FactBase[] { Tool("fail-f2", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 32);
            Assert.True(second.Ok);
            await cache.WaitForBackgroundAsync().WaitAsync(TimeSpan.FromSeconds(10));
            var committed = files.Load("team-a", leader.Key("hot"));
            Assert.Equal(2, committed.Checkpoint!.AppliedWalSequence);
            Assert.Equal(2, files.GetWalSequence("team-a", leader.Key("hot")));
            var restarted = new TurnAuditHotCache(new FileTurnAuditCheckpointStore(_ => dir));
            Assert.True(await restarted.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var replay = await restarted.AppendAsync(leader, "turn-shared", "r1", "fail-k2", "fail-h2", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 33);
            Assert.True(replay.Ok);
            var restored = restarted.GetProjection(leader, "turn-shared", "r1", T0);
            Assert.Equal(new[] { "old-leader", "fail-k1", "fail-k2" }, restored.Receipts.Select(r => r.IdempotencyKey));
            Assert.Equal(new long[] { 7, 8, 9 }, restored.Receipts.Select(r => r.Revision));
            Assert.Equal(restored.Receipts[2].ReceiptId, replay.Receipt!.ReceiptId);
            Assert.Equal(new[] { "session-s1", "turn-s1-turn-shared", "fail-f1", "fail-f2" }, restored.ActiveFacts.Select(f => f.FactId));
            Assert.Equal(3, restored.Receipts.Count);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task Shutdown_cancels_blocked_worker_without_advancing_checkpoint_or_losing_wal()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-background-shutdown-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader")));
            var ledger = new AuditLedger(store);
            var leader = Scope("leader", "s1");
            var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            var cache = new TurnAuditHotCache(files, 1) { BackgroundBeforeSave = async () => { entered.TrySetResult(); await release.Task; } };
            Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            Assert.True((await cache.AppendAsync(leader, "turn-shared", "r1", "stop-k1", "stop-h1", "hot-toolcall", new FactBase[] { Tool("stop-f1", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 34)).Ok);
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var shutdown = Task.Run(cache.ShutdownBackground);
            await Task.Delay(30);
            Assert.False(shutdown.IsCompleted);
            release.TrySetResult();
            await shutdown.WaitAsync(TimeSpan.FromSeconds(10));
            var deadline = DateTime.UtcNow.AddSeconds(5);
            while (cache.BackgroundWorkerCount != 0 && DateTime.UtcNow < deadline) await Task.Delay(10);
            Assert.Equal(0, cache.BackgroundWorkerCount);
            var stored = files.Load("team-a", leader.Key("hot"));
            Assert.True(stored.Valid);
            Assert.Equal(0, stored.Checkpoint!.AppliedWalSequence);
            Assert.Equal(1, files.GetWalSequence("team-a", leader.Key("hot")));
            Assert.Single(Directory.GetFiles(dir, "*.wal.sealed.*"));
            cache.ShutdownBackground();
            Assert.True((await cache.AppendAsync(leader, "turn-shared", "r1", "stop-k2", "stop-h2", "hot-toolcall", new FactBase[] { Tool("stop-f2", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 351)).Ok);
            await Task.Delay(50);
            Assert.Equal(0, cache.BackgroundWorkerCount);
            var afterShutdown = files.Load("team-a", leader.Key("hot"));
            Assert.Equal(0, afterShutdown.Checkpoint!.AppliedWalSequence);
            Assert.Equal(2, files.GetWalSequence("team-a", leader.Key("hot")));
            var restarted = new TurnAuditHotCache(new FileTurnAuditCheckpointStore(_ => dir));
            Assert.True(await restarted.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var replay = await restarted.AppendAsync(leader, "turn-shared", "r1", "stop-k1", "stop-h1", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 35);
            Assert.True(replay.Ok);
            var restored = restarted.GetProjection(leader, "turn-shared", "r1", T0);
            Assert.Equal(new[] { "old-leader", "stop-k1", "stop-k2" }, restored.Receipts.Select(r => r.IdempotencyKey));
            Assert.Equal(new long[] { 7, 8, 9 }, restored.Receipts.Select(r => r.Revision));
            Assert.Equal(restored.Receipts[1].ReceiptId, replay.Receipt!.ReceiptId);
            Assert.Equal(new[] { "session-s1", "turn-s1-turn-shared", "stop-f1", "stop-f2" }, restored.ActiveFacts.Select(f => f.FactId));
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Theory]
    [InlineData("after-save")]
    [InlineData("after-readback")]
    [InlineData("before-reset")]
    [InlineData("save-before-write")]
    [InlineData("save-after-write")]
    [InlineData("save-before-flush")]
    [InlineData("save-after-flush")]
    [InlineData("save-before-move")]
    [InlineData("save-after-move")]
    [InlineData("save-before-dir-sync")]
    [InlineData("save-after-dir-sync")]
    [InlineData("load-before-read")]
    public async Task Background_stage_failure_preserves_sealed_recovery_and_allows_retry(string failureStage)
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-background-reset-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader")));
            var ledger = new AuditLedger(store);
            var leader = Scope("leader", "s1");
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            var fail = true;
            var injectedLoads = 0;
            var cache = new TurnAuditHotCache(files, 1)
            {
                BackgroundBeforeSave = () => { if (failureStage.StartsWith("save-") || failureStage.StartsWith("load-")) files.StageFault = stage => { if (fail && stage == failureStage && (failureStage != "load-before-read" || ++injectedLoads >= 2)) throw new IOException("injected-" + failureStage); }; return Task.CompletedTask; },
                BackgroundStage = stage => { if (fail && stage == failureStage) throw new IOException("injected-" + failureStage); }
            };
            Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            Assert.True((await cache.AppendAsync(leader, "turn-shared", "r1", "reset-k1", "reset-h1", "hot-toolcall", new FactBase[] { Tool("reset-f1", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 36)).Ok);
            var deadline = DateTime.UtcNow.AddSeconds(5);
            while (cache.BackgroundWorkerCount != 0 && DateTime.UtcNow < deadline) await Task.Delay(10);
            Assert.Equal(0, cache.BackgroundWorkerCount);
            Assert.Empty(Directory.GetFiles(dir, "*.tmp-*", SearchOption.AllDirectories));
            files.StageFault = null;
            var checkpoint = files.Load("team-a", leader.Key("hot"));
            var early = failureStage is "save-before-write" or "save-after-write" or "save-before-flush" or "save-after-flush" or "save-before-move";
            Assert.Equal(early ? 0 : 1, checkpoint.Checkpoint!.AppliedWalSequence);
            Assert.Single(Directory.GetFiles(dir, "*.wal.sealed.*"));
            fail = false;
            Assert.True((await cache.AppendAsync(leader, "turn-shared", "r1", "reset-k2", "reset-h2", "hot-toolcall", new FactBase[] { Tool("reset-f2", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 37)).Ok);
            await cache.WaitForBackgroundAsync().WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(2 == files.Load("team-a", leader.Key("hot")).Checkpoint!.AppliedWalSequence, "retry did not commit: " + cache.LastBackgroundError?.Message + " wal=" + files.GetWalSequence("team-a", leader.Key("hot")) + " active=" + string.Join(",", Directory.GetFiles(dir).Select(Path.GetFileName)));
            Assert.Empty(Directory.GetFiles(dir, "*.wal.sealed.*"));
            var restarted = new TurnAuditHotCache(new FileTurnAuditCheckpointStore(_ => dir));
            Assert.True(await restarted.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
            var replay = await restarted.AppendAsync(leader, "turn-shared", "r1", "reset-k2", "reset-h2", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 38);
            Assert.True(replay.Ok);
            var restored = restarted.GetProjection(leader, "turn-shared", "r1", T0);
            Assert.Equal(new[] { "old-leader", "reset-k1", "reset-k2" }, restored.Receipts.Select(r => r.IdempotencyKey));
            Assert.Equal(new long[] { 7, 8, 9 }, restored.Receipts.Select(r => r.Revision));
            Assert.Equal(restored.Receipts[2].ReceiptId, replay.Receipt!.ReceiptId);
            Assert.Equal(new[] { "session-s1", "turn-s1-turn-shared", "reset-f1", "reset-f2" }, restored.ActiveFacts.Select(f => f.FactId));
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public void Corrupt_checkpoint_fails_closed_and_refuses_overwrite()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-checkpoint-corrupt-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            var checkpoint = new TurnAuditCheckpoint { SchemaVersion = 1, TeamId = "team-a", ScopeKey = "hot", AppliedWalSequence = 0 };
            files.Save(checkpoint);
            var path = Directory.GetFiles(dir, "*.checkpoint.json").Single();
            File.WriteAllText(path, "{\"SchemaVersion\":1,\"TeamId\":\"team-a\",\"ScopeKey\":\"hot\",\"AppliedWalSequence\":");
            var corrupt = File.ReadAllText(path);
            var loaded = files.Load("team-a", "hot");
            Assert.True(loaded.Exists);
            Assert.False(loaded.Valid);
            Assert.Null(loaded.Checkpoint);
            Assert.ThrowsAny<Exception>(() => files.Save(new TurnAuditCheckpoint { SchemaVersion = 1, TeamId = "team-a", ScopeKey = "hot", AppliedWalSequence = 1 }));
            Assert.Equal(corrupt, File.ReadAllText(path));
            Assert.Empty(Directory.GetFiles(dir, "*.tmp-*", SearchOption.AllDirectories));
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public void Torn_sealed_wal_is_rejected_without_rewriting_real_file()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-sealed-torn-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            TurnAuditWalRecord Record(long seq) => new() { TeamId = "team-a", ScopeKey = "hot", Sequence = seq, TurnId = "turn", TurnRevision = "r1", IdempotencyKey = "k" + seq, RequestHash = "h" + seq, Kind = "hot-toolcall", Facts = new(), Findings = new(), NowMs = seq };
            files.AppendWal("team-a", "hot", Record(1));
            files.RotateWal("team-a", "hot");
            files.AppendWal("team-a", "hot", Record(2));
            var valid = files.LoadWal("team-a", "hot");
            Assert.True(valid.Valid);
            Assert.Equal(new long[] { 1, 2 }, valid.Records.Select(r => r.Sequence));
            var sealedFile = Directory.GetFiles(dir, "*.wal.sealed.*").Single();
            File.AppendAllText(sealedFile, "{\"torn\":");
            var damaged = File.ReadAllBytes(sealedFile);
            var loaded = files.LoadWal("team-a", "hot");
            Assert.True(loaded.Exists);
            Assert.False(loaded.Valid);
            Assert.Equal("wal-torn-tail", loaded.Error);
            Assert.Equal(damaged, File.ReadAllBytes(sealedFile));
            Assert.Empty(loaded.Records);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public void Version_checkpoint_copies_own_nested_facts_and_receipts()
    {
        Assert.True(AuditScopeKey.TryCreate("team-a", "leader", "s1", out var scope, out _));
        var projection = TurnAuditHotProjection.Create(scope!);
        var parameters = new List<ParamFact> { new() { Name = "original" } };
        var fact = new ToolCallFact { FactId = "deep-f1", OccurredAtMs = T0, TeamId = "team-a", SessionId = "s1", ToolCallId = "c1", ToolName = "dmt_list", Outcome = "ok", Status = "ok", ParamFacts = parameters };
        var appended = projection.TryAppend("turn-deep", "r1", "deep-k1", "deep-h1", "hot-toolcall", new FactBase[] { fact }, Array.Empty<AuditFinding>(), T0);
        Assert.True(appended.Ok);
        var version = projection.CaptureVersion(1);
        Assert.IsType<ToolCallFact>(Assert.Single(version.ActiveFacts)).ParamFacts!.Add(new ParamFact { Name = "exposed-mutation" });
        version.Receipts[0].RefIds.Add("exposed-ref");
        Assert.IsType<ToolCallFact>(Assert.Single(projection.ActiveFacts)).ParamFacts!.Add(new ParamFact { Name = "projection-mutation" });
        projection.Receipts[0].RefIds.Add("projection-ref");
        Assert.Equal("original", Assert.Single(Assert.IsType<ToolCallFact>(Assert.Single(projection.ActiveFacts)).ParamFacts!).Name);
        Assert.Empty(projection.Receipts[0].RefIds);
        Assert.Single(Assert.IsType<ToolCallFact>(Assert.Single(version.ActiveFacts)).ParamFacts!);
        Assert.Empty(version.Receipts[0].RefIds);
        parameters.Add(new ParamFact { Name = "caller-mutation" });
        fact = fact with { ToolName = "mutated-record" };
        var first = version.CheckpointCopy();
        var firstFact = Assert.IsType<ToolCallFact>(Assert.Single(first.ActiveFacts));
        Assert.Equal("dmt_list", firstFact.ToolName);
        Assert.Equal("original", Assert.Single(firstFact.ParamFacts!).Name);
        firstFact.ParamFacts!.Add(new ParamFact { Name = "snapshot-mutation" });
        first.Receipts[0].RefIds.Add("forged-ref");
        first.TeamId = "forged-team";
        Assert.True(projection.TryAppend("turn-deep-next", "r2", "deep-k2", "deep-h2", "hot-toolcall", new FactBase[] { Tool("deep-f2", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 1).Ok);
        var second = version.CheckpointCopy();
        var secondFact = Assert.IsType<ToolCallFact>(Assert.Single(second.ActiveFacts));
        Assert.Equal("dmt_list", secondFact.ToolName);
        Assert.Equal("original", Assert.Single(secondFact.ParamFacts!).Name);
        Assert.Single(second.Receipts);
        Assert.Empty(second.Receipts[0].RefIds);
        Assert.Equal("team-a", second.TeamId);
        Assert.Equal("deep-f1", secondFact.FactId);
        Assert.Equal(1, version.WalSequence);
        var version2 = projection.CaptureVersion(2);
        var summaries = projection.RecentSummaries;
        Assert.Single(summaries);
        summaries[0].FactCount = 999;
        Assert.Equal(1, projection.RecentSummaries[0].FactCount);
        Assert.Equal(1, Assert.Single(version2.CheckpointCopy().RecentSummaries).FactCount);
    }

    [Fact]
    public void Large_version_capture_and_checkpoint_copy_are_independent_and_measured()
    {
        Assert.True(AuditScopeKey.TryCreate("team-a", "leader", "s1", out var scope, out _));
        var projection = TurnAuditHotProjection.Create(scope!);
        FactBase ToolFact(int i) => new ToolCallFact { FactId = "scale-f" + i, OccurredAtMs = T0 + i, TeamId = "team-a", SessionId = "s1", ToolCallId = "scale-c" + i, ToolName = "dmt_list", Outcome = "ok", Status = "ok", ParamFacts = new List<ParamFact> { new() { Name = "p" + i } } };
        var firstFacts = Enumerable.Range(0, 154).Select(ToolFact).Cast<FactBase>().ToList();
        Assert.True(projection.TryAppend("scale-turn", "r1", "scale-k0", "scale-h0", "hot-toolcall", firstFacts, Array.Empty<AuditFinding>(), T0).Ok);
        for (var i = 1; i < 1024; i++)
        {
            var result = projection.TryAppend("scale-turn", "r1", "scale-k" + i, "scale-h" + i, "hot-toolcall", new FactBase[] { ToolFact(i * 2 + 152), ToolFact(i * 2 + 153) }, Array.Empty<AuditFinding>(), T0 + i);
            Assert.True(result.Ok);
        }
        Assert.Equal(2200, projection.ActiveFactCount);
        Assert.Equal(128, projection.ActiveFacts.Count);
        Assert.Equal(1024, projection.Receipts.Count);
        var warm = projection.CaptureVersion(1);
        _ = warm.CheckpointCopy();
        var capture = new List<double>();
        var captureAllocated = new List<long>();
        for (var i = 0; i < 5; i++)
        {
            var before = GC.GetAllocatedBytesForCurrentThread();
            var watch = System.Diagnostics.Stopwatch.StartNew();
            _ = projection.CaptureVersion(i + 2);
            watch.Stop();
            capture.Add(watch.Elapsed.TotalMilliseconds);
            captureAllocated.Add(GC.GetAllocatedBytesForCurrentThread() - before);
        }
        var version = projection.CaptureVersion(100);
        var copy = new List<double>();
        var copyAllocated = new List<long>();
        for (var i = 0; i < 5; i++)
        {
            var before = GC.GetAllocatedBytesForCurrentThread();
            var watch = System.Diagnostics.Stopwatch.StartNew();
            var snapshot = version.CheckpointCopy();
            watch.Stop();
            Assert.Equal(2200, snapshot.ActiveFactCount);
            Assert.Equal(128, snapshot.ActiveFacts.Count);
            Assert.Equal(1024, snapshot.Receipts.Count);
            copy.Add(watch.Elapsed.TotalMilliseconds);
            copyAllocated.Add(GC.GetAllocatedBytesForCurrentThread() - before);
        }
        GC.Collect();
        GC.WaitForPendingFinalizers();
        GC.Collect();
        var baselineMemory = GC.GetTotalMemory(true);
        var retained = version.CheckpointCopy();
        var retainedDelta = GC.GetTotalMemory(true) - baselineMemory;
        Assert.Equal(2200, retained.ActiveFactCount);
        var storage = new List<double>();
        var storageAllocated = new List<long>();
        for (var i = 0; i < 5; i++)
        {
            var before = GC.GetAllocatedBytesForCurrentThread();
            var watch = System.Diagnostics.Stopwatch.StartNew();
            var snapshot = version.StorageSnapshot();
            watch.Stop();
            Assert.Equal(2200, snapshot.ActiveFactCount);
            Assert.Equal(1024, snapshot.Receipts.Count);
            storage.Add(watch.Elapsed.TotalMilliseconds);
            storageAllocated.Add(GC.GetAllocatedBytesForCurrentThread() - before);
        }
        Console.WriteLine($"m159-deep-scale facts=2200 activeKept=128 receipts=1024 captureMs=[{string.Join(",", capture.Select(x => x.ToString("F3", System.Globalization.CultureInfo.InvariantCulture)))}] captureAvgMs={capture.Average().ToString("F3", System.Globalization.CultureInfo.InvariantCulture)} captureAllocBytesAvg={captureAllocated.Average():F0} copyMs=[{string.Join(",", copy.Select(x => x.ToString("F3", System.Globalization.CultureInfo.InvariantCulture)))}] copyAvgMs={copy.Average().ToString("F3", System.Globalization.CultureInfo.InvariantCulture)} copyAllocBytesAvg={copyAllocated.Average():F0} retainedCheckpointApproxBytes={retainedDelta} storageMs=[{string.Join(",", storage.Select(x => x.ToString("F3", System.Globalization.CultureInfo.InvariantCulture)))}] storageAvgMs={storage.Average().ToString("F3", System.Globalization.CultureInfo.InvariantCulture)} storageAllocBytesAvg={storageAllocated.Average():F0}");
        var iterations = int.TryParse(Environment.GetEnvironmentVariable("MOSS_DEEP_SCALE_ITERS"), out var configured) && configured >= 100 ? configured : 1000;
        static string P(List<double> values, double q) => values.OrderBy(x => x).ElementAt((int)Math.Ceiling(values.Count * q) - 1).ToString("F3", System.Globalization.CultureInfo.InvariantCulture);
        double RunLoop(string name, int count, Func<TurnAuditCheckpoint> operation, out long allocatedDelta)
        {
            var samples = new List<double>(count);
            var peak = 0L;
            var allocatedBefore = GC.GetAllocatedBytesForCurrentThread();
            var gc0 = GC.CollectionCount(0);
            var gc1 = GC.CollectionCount(1);
            var gc2 = GC.CollectionCount(2);
            for (var i = 0; i < count; i++)
            {
                var watch = System.Diagnostics.Stopwatch.StartNew();
                var result = operation();
                watch.Stop();
                samples.Add(watch.Elapsed.TotalMilliseconds);
                if (result.Receipts.Count != 1024 || result.ActiveFactCount < 2200) throw new InvalidOperationException("scale snapshot mismatch");
                if ((i & 31) == 0) peak = Math.Max(peak, GC.GetTotalMemory(false));
            }
            allocatedDelta = GC.GetAllocatedBytesForCurrentThread() - allocatedBefore;
            var resultLine = $"{name} n={count} p50={P(samples, 0.50)} p95={P(samples, 0.95)} p99={P(samples, 0.99)} max={samples.Max().ToString("F3", System.Globalization.CultureInfo.InvariantCulture)} avg={samples.Average().ToString("F3", System.Globalization.CultureInfo.InvariantCulture)} totalAllocBytes={allocatedDelta} avgAllocBytes={allocatedDelta / count} gcDelta=({GC.CollectionCount(0) - gc0}/{GC.CollectionCount(1) - gc1}/{GC.CollectionCount(2) - gc2}) sampledPeakManagedBytes={peak}";
            Console.WriteLine("m159-sustained " + resultLine);
            return peak;
        }
        RunLoop("captureThenPublicCopy", iterations, () => projection.CaptureVersion(101).CheckpointCopy(), out _);
        RunLoop("captureThenStorageSnapshot", iterations, () => { var captured = projection.CaptureVersion(101); return captured.StorageSnapshot(); }, out _);
        RunLoop("storageSnapshot", iterations, () => version.StorageSnapshot(), out _);
        RunLoop("publicCheckpointCopy", iterations, () => version.CheckpointCopy(), out _);
        Assert.True(projection.TryAppend("scale-next", "r2", "scale-next-k", "scale-next-h", "hot-toolcall", new FactBase[] { ToolFact(9999) }, Array.Empty<AuditFinding>(), T0 + 2000).Ok);
        var after = version.CheckpointCopy();
        Assert.Equal(2200, after.ActiveFactCount);
        Assert.Equal(1024, after.Receipts.Count);
        Assert.Equal("scale-f2072", after.ActiveFacts[0].FactId);
        Assert.DoesNotContain(after.ActiveFacts, f => f.FactId == "scale-f9999");
        Assert.Equal(100, version.WalSequence);
    }

    [Fact]
    public async Task Multi_scope_workers_do_not_stack_and_overlap_sync_seal_without_losing_delta()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-multiscope-worker-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader"), Session("s2", "member"), Turn("s2", "member")));
            var ledger = new AuditLedger(store);
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            var started = 0;
            var bothStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var cache = new TurnAuditHotCache(files, 1) { BackgroundBeforeSave = async () => { if (Interlocked.Increment(ref started) >= 2) bothStarted.TrySetResult(); await release.Task; } };
            try
            {
                Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
                var leader = Scope("leader", "s1");
                var member = Scope("member", "s2");
                Assert.True((await cache.AppendAsync(leader, "turn-shared", "r1", "lead-k1", "lead-h1", "hot-toolcall", new FactBase[] { Tool("lead-f1", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 11)).Ok);
                Assert.True((await cache.AppendAsync(member, "turn-shared", "r1", "member-k1", "member-h1", "hot-toolcall", new FactBase[] { Tool("member-f1", "s2", "member") }, Array.Empty<AuditFinding>(), T0 + 12)).Ok);
                await bothStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
                Assert.Equal(2, cache.BackgroundWorkerCount);
                for (var i = 2; i <= 5; i++) Assert.True((await cache.AppendAsync(leader, "turn-shared", "r1", "lead-k" + i, "lead-h" + i, "hot-toolcall", new FactBase[] { Tool("lead-f" + i, "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 12 + i)).Ok);
                Assert.True((await cache.AppendAsync(member, "turn-shared", "r1", "member-k2", "member-h2", "hot-toolcall", new FactBase[] { Tool("member-f2", "s2", "member") }, Array.Empty<AuditFinding>(), T0 + 18)).Ok);
                Assert.Equal(2, cache.BackgroundWorkerCount);
                Assert.Equal(2, Volatile.Read(ref started));
                Assert.True((await cache.AppendAsync(leader, "turn-next", "r2", "lead-seal", "lead-hseal", "hot-toolcall", new FactBase[] { Tool("lead-fseal", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 19)).Ok);
                Assert.Equal(2, cache.BackgroundWorkerCount);
                release.TrySetResult();
                var deadline = DateTime.UtcNow.AddSeconds(10);
                while (cache.BackgroundWorkerCount != 0 && DateTime.UtcNow < deadline) await Task.Delay(10);
                Assert.Equal(0, cache.BackgroundWorkerCount);
                Assert.Null(cache.LastBackgroundError);
                var restart = new TurnAuditHotCache(files, 1);
                var leaderProjection = restart.GetProjection(leader, "turn-next", "r2", T0 + 20);
                Assert.Equal(new[] { "old-leader", "lead-k1", "lead-k2", "lead-k3", "lead-k4", "lead-k5", "lead-seal" }, leaderProjection.Receipts.Select(r => r.IdempotencyKey).ToArray());
                Assert.Equal(new[] { "lead-fseal" }, leaderProjection.ActiveFacts.OfType<ToolCallFact>().Select(f => f.FactId).ToArray());
                var sealedSummary = Assert.Single(leaderProjection.RecentSummaries);
                Assert.Equal("turn-shared", sealedSummary.TurnId);
                Assert.Equal(7, sealedSummary.FactCount);
                var memberProjection = restart.GetProjection(member, "turn-shared", "r1", T0 + 20);
                Assert.Equal(new[] { "old-member", "member-k1", "member-k2" }, memberProjection.Receipts.Select(r => r.IdempotencyKey).ToArray());
                Assert.Equal(new[] { "member-f1", "member-f2" }, memberProjection.ActiveFacts.OfType<ToolCallFact>().Select(f => f.FactId).ToArray());
                Assert.Empty(memberProjection.RecentSummaries);
            }
            finally { release.TrySetResult(); cache.ShutdownBackground(); }
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Theory]
    [InlineData("save-before-flush")]
    [InlineData("after-save")]
    [InlineData("after-readback")]
    [InlineData("before-reset")]
    public async Task Shutdown_during_save_or_readback_skips_reset_and_preserves_durable_checkpoint(string stage)
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-cancel-stage-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new InMemoryAuditGrainStore();
            store.ReplaceStateForTest("team-a", State(Session("s1", "leader"), Turn("s1", "leader")));
            var ledger = new AuditLedger(store);
            var leader = Scope("leader", "s1");
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            using var reached = new ManualResetEventSlim(false);
            using var release = new ManualResetEventSlim(false);
            var reachedAsync = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var cache = new TurnAuditHotCache(files, 1)
            {
                BackgroundBeforeSave = () => { if (stage == "save-before-flush") files.StageFault = current => { if (current == stage) { reached.Set(); reachedAsync.TrySetResult(); release.Wait(); } }; return Task.CompletedTask; },
                BackgroundStage = current => { if (current == stage) { reached.Set(); reachedAsync.TrySetResult(); release.Wait(); } },
            };
            try
            {
                Assert.True(await cache.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
                var first = await cache.AppendAsync(leader, "turn-shared", "r1", "cancel-k1", "cancel-h1", "hot-toolcall", new FactBase[] { Tool("cancel-f1", "s1", "leader") }, Array.Empty<AuditFinding>(), T0 + 41);
                Assert.True(first.Ok);
                await reachedAsync.Task.WaitAsync(TimeSpan.FromSeconds(5));
                var shutdownTask = Task.Run(() => cache.ShutdownBackground());
                await Task.Delay(50);
                Assert.False(shutdownTask.IsCompleted);
                release.Set();
                await shutdownTask.WaitAsync(TimeSpan.FromSeconds(5));
                await cache.WaitForBackgroundAsync().WaitAsync(TimeSpan.FromSeconds(5));
                Assert.Equal(0, cache.BackgroundWorkerCount);
                Assert.Null(cache.LastBackgroundError);
                files.StageFault = null;
                var checkpoint = files.Load("team-a", leader.Key("hot"));
                Assert.True(checkpoint.Valid);
                Assert.Equal(1, checkpoint.Checkpoint!.AppliedWalSequence);
                Assert.Single(Directory.GetFiles(dir, "*.wal.sealed.*"));
                var restart = new TurnAuditHotCache(new FileTurnAuditCheckpointStore(_ => dir));
                Assert.True(await restart.IsFastTeamAsync("team-a", ledger, CancellationToken.None));
                var replay = await restart.AppendAsync(leader, "turn-shared", "r1", "cancel-k1", "cancel-h1", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), T0 + 42);
                Assert.True(replay.Ok);
                Assert.Equal(first.Receipt!.ReceiptId, replay.Receipt!.ReceiptId);
                var restored = restart.GetProjection(leader, "turn-shared", "r1", T0 + 43);
                Assert.Equal(new[] { "old-leader", "cancel-k1" }, restored.Receipts.Select(r => r.IdempotencyKey).ToArray());
                Assert.Equal(new long[] { 7, 8 }, restored.Receipts.Select(r => r.Revision).ToArray());
                Assert.Contains(restored.ActiveFacts, f => f.FactId == "cancel-f1");
            }
            finally { release.Set(); cache.ShutdownBackground(); }
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }
}
