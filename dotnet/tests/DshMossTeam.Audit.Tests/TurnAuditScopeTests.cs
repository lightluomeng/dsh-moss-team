using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public sealed class TurnAuditScopeTests
{
    private static AuditScopeKey Scope(string role = "leader", string session = "s1", string? agent = null, string? root = null, string? parent = null)
    {
        Assert.True(AuditScopeKey.TryCreate("team-a", role, session, out var scope, out var error, agent, root, parent), error);
        return scope!;
    }

    private static ToolCallFact Failure(string factId, string session, string tool, long atMs) => new()
    {
        FactId = factId, OccurredAtMs = atMs, TeamId = "team-a", SessionId = session, ToolCallId = "call-" + factId,
        ToolName = tool, Phase = "post-execute", Outcome = "error", Status = "error", StartedAtMs = atMs,
    };

    private static ToolCallFact Success(string factId, string session, string tool, long atMs) => new()
    {
        FactId = factId, OccurredAtMs = atMs, TeamId = "team-a", SessionId = session, ToolCallId = "call-" + factId,
        ToolName = tool, Phase = "post-execute", Outcome = "ok", Status = "ok", StartedAtMs = atMs,
    };

    [Fact]
    public void Scope_keys_isolate_different_roles_and_same_role_different_sessions_and_lineages()
    {
        var leaderS1 = Scope("leader", "s1");
        var leaderS2 = Scope("leader", "s2");
        var memberS1 = Scope("member", "s1");
        var child = Scope("leader", "s1", agent: "child-agent", root: "s1", parent: "s1");
        Assert.NotEqual(leaderS1, leaderS2);
        Assert.NotEqual(leaderS1, memberS1);
        Assert.NotEqual(leaderS1, child);
        Assert.Equal("leader", leaderS1.RoleScope);
        Assert.False(AuditScopeKey.TryCreate("team-a", "", "s1", out _, out var error));
        Assert.NotNull(error);
    }

    [Fact]
    public void Same_turn_id_in_different_scopes_never_shares_facts_windows_warnings_or_receipts()
    {
        var leaderS1 = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        var leaderS2 = TurnAuditHotProjection.Create(Scope("leader", "s2"));
        var memberS1 = TurnAuditHotProjection.Create(Scope("member", "s1"));
        var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var receiptA = leaderS1.TryAppend("turn-1", "r1", "key-1", "hash-1", "facts", new FactBase[] { Failure("f1", "s1", "dmt_list", t0) }, Array.Empty<AuditFinding>(), t0);
        var receiptB = leaderS2.TryAppend("turn-1", "r1", "key-1", "hash-1", "facts", new FactBase[] { Failure("f2", "s2", "dmt_list", t0) }, Array.Empty<AuditFinding>(), t0);
        var receiptC = memberS1.TryAppend("turn-1", "r1", "key-1", "hash-1", "facts", new FactBase[] { Failure("f3", "s1", "dmt_list", t0) }, Array.Empty<AuditFinding>(), t0);
        Assert.True(receiptA.Ok && receiptB.Ok && receiptC.Ok);
        Assert.NotEqual(receiptA.Receipt!.ReceiptId, receiptB.Receipt!.ReceiptId);
        Assert.NotEqual(receiptA.Receipt.ReceiptId, receiptC.Receipt!.ReceiptId);
        Assert.Single(leaderS1.ActiveFacts);
        Assert.Equal("f1", leaderS1.ActiveFacts[0].FactId);
        Assert.Equal("f2", leaderS2.ActiveFacts[0].FactId);
        Assert.Equal("f3", memberS1.ActiveFacts[0].FactId);
        Assert.Single(leaderS1.ToolFailureWindows["dmt_list|s1"]);
        Assert.Single(leaderS2.ToolFailureWindows["dmt_list|s2"]);
        Assert.DoesNotContain(leaderS1.WarningKeys, key => key.Contains("|s2"));
        Assert.True(leaderS1.TryAppend("turn-1", "r1", "key-1", "hash-1", "facts", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), t0).Receipt is not null);
        Assert.False(leaderS1.TryAppend("turn-1", "r1", "key-1", "different", "facts", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), t0).Ok);
    }

    [Fact]
    public void Sealed_summary_is_bounded_to_recent_50_and_switch_clears_only_active_turn_of_same_scope()
    {
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        const long t0 = 1766500000000L;
        for (var i = 0; i < 55; i++)
        {
            var turn = "turn-" + i;
            Assert.True(projection.TryAppend(turn, "r" + i, "key-" + i, "h" + i, "facts", new FactBase[] { Failure("f" + i, "s1", "dmt_list", t0 + i) }, Array.Empty<AuditFinding>(), t0 + i).Ok);
        }
        Assert.InRange(projection.RecentSummaries.Count, 1, 50);
        Assert.True(projection.RecentSummaries.Count <= 50);
        Assert.Equal("turn-54", projection.CurrentTurnId);
        Assert.Single(projection.ActiveFacts);
    }

    [Fact]
    public void Hot_projection_indexes_receipts_and_facts_across_sustained_same_turn_appends()
    {
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        const long t0 = 1766500000000L;
        for (var i = 0; i < 1500; i++)
        {
            var fact = Failure("sustained-" + i, "s1", "dmt_list", t0 + i);
            var result = projection.TryAppend("turn-sustained", "r1", "key-" + i, "hash-" + i, "facts", new FactBase[] { fact }, Array.Empty<AuditFinding>(), t0 + i);
            Assert.True(result.Ok);
        }
        Assert.Equal(1024, projection.Receipts.Count);
        Assert.Equal(TurnAuditHotProjection.RecentFactLimit, projection.ActiveFacts.Count);
        Assert.Equal(1500, projection.ActiveFactCount);
        Assert.True(projection.HasFact(nameof(ToolCallFact), "sustained-1499"));
        Assert.False(projection.HasFact(nameof(ToolCallFact), "sustained-0"));
        Assert.False(projection.TryAppend("turn-sustained", "r1", "key-1499", "different", "facts", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), t0 + 1500).Ok);
        Assert.True(projection.TryAppend("turn-sustained", "r1", "key-1499", "hash-1499", "facts", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), t0 + 1500).Ok);
        var sealedSummary = projection.Seal("turn-sustained", "r1", t0 + 1501);
        Assert.Equal(1500, sealedSummary.FactCount);
        Assert.Equal("hot-chain-content-sha256-v1", sealedSummary.DigestVersion);
        Assert.Equal(64, sealedSummary.Digest.Length);
        Assert.Same(sealedSummary, projection.Seal("turn-sustained", "r1", t0 + 1502));
        Assert.Equal(0, projection.ActiveFactCount);
        Assert.Empty(projection.ActiveFacts);
        Assert.False(projection.HasFact(nameof(ToolCallFact), "sustained-1499"));
    }

    [Fact]
    public void Digest_is_versioned_legacy_exact_when_fitting_and_order_sensitive_chain_after_eviction()
    {
        const long t0 = 1766500000000L;
        var small = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        small.TryAppend("turn-small", "r1", "a", "ha", "facts", new FactBase[] { Failure("f-b", "s1", "dmt_list", t0), Failure("f-a", "s1", "dmt_list", t0 + 1) }, Array.Empty<AuditFinding>(), t0 + 2);
        var smallSummary = small.Seal("turn-small", "r1", t0 + 3);
        Assert.Equal("legacy-sorted-sha256-v1", smallSummary.DigestVersion);
        Assert.True(TurnAuditHotProjection.IsSupportedDigest(smallSummary));
        Assert.Equal(AuditJson.Sha256Hex("ToolCallFact:f-a|ToolCallFact:f-b"), smallSummary.Digest);
        Assert.Single(small.RecentSummaries);
        Assert.Same(smallSummary, small.Seal("turn-small", "r1", t0 + 4));
        Assert.Single(small.RecentSummaries);

        string DigestFor(int count, Action<List<int>> mutate, Func<int, int, ToolCallFact>? make = null)
        {
            var ids = Enumerable.Range(0, count).ToList();
            mutate(ids);
            var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
            for (var i = 0; i < ids.Count; i++) projection.TryAppend("turn-large", "r1", "k" + i, "h" + i, "facts", new FactBase[] { make is null ? Failure("f" + ids[i], "s1", "dmt_list", t0 + i) : make(i, ids[i]) }, Array.Empty<AuditFinding>(), t0 + i);
            var summary = projection.Seal("turn-large", "r1", t0 + 5000);
            Assert.Equal(ids.Count, summary.FactCount);
            Assert.Equal("hot-chain-content-sha256-v1", summary.DigestVersion);
            Assert.Equal(64, summary.Digest.Length);
            return summary.Digest;
        }
        var baseline = DigestFor(130, ids => { });
        Assert.Equal(baseline, DigestFor(130, ids => { }));
        Assert.NotEqual(baseline, DigestFor(130, ids => { (ids[128], ids[129]) = (ids[129], ids[128]); }));
        Assert.NotEqual(baseline, DigestFor(130, ids => { ids[129] = ids[128]; }));
        Assert.NotEqual(baseline, DigestFor(130, ids => { ids[129] = 9999; }));
        Assert.NotEqual(baseline, DigestFor(131, ids => { }));
        var deleted = baseline;
        var shorter = DigestFor(130, ids => { ids.RemoveAt(64); });
        Assert.NotEqual(deleted, shorter);
        Assert.NotEqual(baseline, DigestFor(130, ids => { }, (i, id) => i == 129 ? Failure("f" + id, "s1", "dmt_list", t0 + i) with { Outcome = "deny", Status = "denied" } : Failure("f" + id, "s1", "dmt_list", t0 + i)));
        Assert.NotEqual(baseline, DigestFor(130, ids => { }, (i, id) => Failure("f" + id, "s1", i == 129 ? "dmt_list_changed" : "dmt_list", t0 + i)));
        Assert.NotEqual(baseline, DigestFor(130, ids => { }, (i, id) => Failure("f" + id, "s1", "dmt_list", t0 + i) with { DurationMs = i == 129 ? 99 : null }));
    }

    [Fact]
    public void Canonical_content_digest_has_fixed_test_vector_and_covers_business_fields_with_same_identity()
    {
        const long t0 = 1766500000000L;
        var original = Failure("fact-vector", "s1", "dmt_list", t0) with { Outcome = "error", Status = "error", DurationMs = 17, ResultSizeBytes = 42, ErrorCode = "VECTOR_REASON", Phase = "post-execute", StepNo = 7 };
        var canonical = AuditJson.Canonicalize(AuditJson.SerializeInternal(original));
        Assert.Equal("972d49c5eae9b9c491a01d89bdc6399c2ba9dc13925fee1474f47974f4fbddf3", AuditJson.Sha256Hex(canonical));
        Assert.Contains("\"factId\":\"fact-vector\"", canonical);
        Assert.Contains("\"toolName\":\"dmt_list\"", canonical);
        Assert.Contains("\"durationMs\":17", canonical);
        var mutated = original with { ResultSizeBytes = 43 };
        Assert.NotEqual(AuditJson.Sha256Hex(canonical), AuditJson.Sha256Hex(AuditJson.Canonicalize(AuditJson.SerializeInternal(mutated))));

        TurnAuditHotProjection Build(ToolCallFact last)
        {
            var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
            for (var i = 0; i < 129; i++)
            {
                var fact = i == 128 ? last : Failure("same-id-" + i, "s1", "dmt_list", t0 + i);
                projection.TryAppend("turn-vector", "r1", "key-" + i, "hash-" + i, "facts", new FactBase[] { fact }, Array.Empty<AuditFinding>(), t0 + i);
            }
            return projection;
        }
        var baselineFact = Failure("same-id-last", "s1", "dmt_list", t0 + 128);
        var baselineProjection = Build(baselineFact);
        var baselineSummary = baselineProjection.Seal("turn-vector", "r1", t0 + 500);
        var baselineDigest = baselineSummary.Digest;
        Assert.Equal("edfceb29c83848086708c2b63e4e6ffe9efa7902509deb6c9cc42c49bc430b92", baselineDigest);
        Assert.True(TurnAuditHotProjection.IsSupportedDigest(baselineSummary));
        var persisted = new AuditLedgerState { TeamId = "team-a", Revision = 7, HotSummaries = { baselineSummary } };
        var restored = persisted.DeepClone();
        Assert.Equal("hot-chain-content-sha256-v1", Assert.Single(restored.HotSummaries).DigestVersion);
        Assert.Equal(baselineDigest, restored.HotSummaries[0].Digest);
        Assert.True(TurnAuditHotProjection.IsSupportedDigest(restored.HotSummaries[0]));
        Assert.False(TurnAuditHotProjection.IsSupportedDigest(new TurnAuditSummary { FactCount = 129, DigestVersion = TurnAuditSummary.LegacyDigestVersion, Digest = baselineDigest }));
        Assert.False(TurnAuditHotProjection.IsSupportedDigest(new TurnAuditSummary { FactCount = 129, DigestVersion = TurnAuditSummary.HotChainDigestVersion, Digest = baselineDigest.ToUpperInvariant() }));
        Assert.NotEqual(baselineDigest, Build(baselineFact with { Outcome = "deny", Status = "denied" }).Seal("turn-vector", "r1", t0 + 500).Digest);
        Assert.NotEqual(baselineDigest, Build(baselineFact with { ToolName = "dmt_create" }).Seal("turn-vector", "r1", t0 + 500).Digest);
        Assert.NotEqual(baselineDigest, Build(baselineFact with { SessionId = "s2" }).Seal("turn-vector", "r1", t0 + 500).Digest);
        Assert.NotEqual(baselineDigest, Build(baselineFact with { ErrorCode = "CHANGED" }).Seal("turn-vector", "r1", t0 + 500).Digest);
        Assert.NotEqual(baselineDigest, Build(baselineFact with { ResultSizeBytes = 1234 }).Seal("turn-vector", "r1", t0 + 500).Digest);
        Assert.NotEqual(baselineDigest, Build(baselineFact with { DurationMs = 55 }).Seal("turn-vector", "r1", t0 + 500).Digest);

        var allFacts = new List<FactBase>();
        for (var i = 0; i < 129; i++) allFacts.Add(i == 128 ? baselineFact : Failure("same-id-" + i, "s1", "dmt_list", t0 + i));
        var verified = Build(baselineFact).Seal("turn-vector", "r1", t0 + 500);
        Assert.True(TurnAuditHotProjection.VerifyDigest(allFacts, verified));
        var tamperedFacts = allFacts.ToList();
        tamperedFacts[128] = baselineFact with { Outcome = "ok" };
        Assert.False(TurnAuditHotProjection.VerifyDigest(tamperedFacts, verified));
        var reorderedFacts = allFacts.ToList();
        (reorderedFacts[127], reorderedFacts[128]) = (reorderedFacts[128], reorderedFacts[127]);
        Assert.False(TurnAuditHotProjection.VerifyDigest(reorderedFacts, verified));
        Assert.False(TurnAuditHotProjection.VerifyDigest(allFacts, new TurnAuditSummary { FactCount = 129, DigestVersion = TurnAuditSummary.HotChainDigestVersion, Digest = new string('a', 64) }));
        Assert.False(TurnAuditHotProjection.VerifyDigest(allFacts, new TurnAuditSummary { FactCount = 129, DigestVersion = "unknown-v9", Digest = baselineDigest }));
        Assert.Throws<InvalidOperationException>(() => TurnAuditHotProjection.EnsureDigest(tamperedFacts, verified));
        Assert.Throws<InvalidOperationException>(() => TurnAuditHotProjection.EnsureDigest(allFacts, new TurnAuditSummary { FactCount = 129, DigestVersion = "unknown-v9", Digest = baselineDigest }));

        var legacyFacts = new List<FactBase> { Failure("legacy-a", "s1", "dmt_list", t0), Failure("legacy-b", "s1", "dmt_list", t0 + 1) };
        var legacyProjection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        legacyProjection.TryAppend("legacy-turn", "r1", "legacy", "legacy-hash", "facts", legacyFacts, Array.Empty<AuditFinding>(), t0 + 2);
        var legacySummary = legacyProjection.Seal("legacy-turn", "r1", t0 + 3);
        Assert.True(TurnAuditHotProjection.VerifyDigest(legacyFacts.AsEnumerable().Reverse().ToList(), legacySummary));
        Assert.False(TurnAuditHotProjection.VerifyDigest(new List<FactBase> { Failure("legacy-a", "s1", "dmt_list", t0), Failure("legacy-c", "s1", "dmt_list", t0 + 1) }, legacySummary));
        Assert.False(TurnAuditHotProjection.VerifyDigest(legacyFacts, new TurnAuditSummary { FactCount = 2, DigestVersion = "unknown-v9", Digest = legacySummary.Digest }));
    }

    [Fact]
    public void Failure_windows_warning_keys_and_cooldowns_survive_active_fact_window_eviction()
    {
        const long t0 = 1766500000000L;
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        for (var i = 0; i < 3; i++) projection.TryAppend("turn-long", "r1", "err-" + i, "h" + i, "facts", new FactBase[] { Failure("err-fact-" + i, "s1", "dmt_list", t0 + i) }, Array.Empty<AuditFinding>(), t0 + i);
        var finding = new AuditFinding { FindingId = "find-suppressed", RuleId = "tool-failure-window", SessionId = "s1", Status = "suppressed", Verdict = "hit" };
        projection.TryAppend("turn-long", "r1", "finding", "hf", "facts", Array.Empty<FactBase>(), new[] { finding }, t0 + 3);
        for (var i = 0; i < 300; i++) projection.TryAppend("turn-long", "r1", "ok-" + i, "ho" + i, "facts", new FactBase[] { Success("ok-fact-" + i, "s1", "dmt_list", t0 + 4 + i) }, Array.Empty<AuditFinding>(), t0 + 4 + i);
        Assert.Equal(TurnAuditHotProjection.RecentFactLimit, projection.ActiveFacts.Count);
        Assert.Equal(3, projection.ToolFailureWindows["dmt_list|s1"].Count);
        Assert.Contains("tool-failure-window|dmt_list|s1", projection.WarningKeys, StringComparer.Ordinal);
        Assert.Contains("tool-failure-window|find-suppressed", projection.WarningKeys, StringComparer.Ordinal);
        Assert.Equal(t0 + 3, projection.Cooldowns["tool-failure-window|s1"]);
        var summary = projection.Seal("turn-long", "r1", t0 + 400);
        Assert.Equal(303, summary.FactCount);
        Assert.Equal(3, summary.ErrorCount);
        Assert.Equal(1, summary.FindingCount);
    }

    [Fact]
    public void Warning_keys_use_normalized_ids_and_evict_oldest_at_bounded_limit()
    {
        const long t0 = 1766500000000L;
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        for (var i = 0; i < 3; i++) projection.TryAppend("turn-keys", "r1", "err-" + i, "h" + i, "facts", new FactBase[] { Failure("err-" + i, "s1", "dmt_list", t0 + i) }, Array.Empty<AuditFinding>(), t0 + i);
        Assert.Contains("tool-failure-window|dmt_list|s1", projection.WarningKeys, StringComparer.Ordinal);
        Assert.DoesNotContain(projection.WarningKeys, k => k.EndsWith("|" + (t0 + 2), StringComparison.Ordinal));
        for (var i = 0; i < TurnAuditHotProjection.WarningKeyLimit + 100; i++)
            projection.TryAppend("turn-keys", "r1", "f-" + i, "hf" + i, "facts", Array.Empty<FactBase>(), new[] { new AuditFinding { FindingId = "finding-" + i, RuleId = "r", Status = "open", Verdict = "hit" } }, t0 + 10 + i);
        Assert.Equal(TurnAuditHotProjection.WarningKeyLimit, projection.WarningKeys.Count);
        Assert.Contains("r|finding-" + (TurnAuditHotProjection.WarningKeyLimit + 99), projection.WarningKeys, StringComparer.Ordinal);
        Assert.DoesNotContain("r|finding-0", projection.WarningKeys, StringComparer.Ordinal);
    }

    [Fact]
    public void Failure_window_threshold_is_two_misses_then_hits_on_third_fourth_and_fifth()
    {
        const long t0 = 1766500000000L;
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        string[] keys = { "tool-failure-window|dmt_list|s1" };
        for (var i = 0; i < 5; i++)
        {
            Assert.True(projection.TryAppend("turn-threshold", "r1", "e" + i, "h" + i, "facts", new FactBase[] { Failure("f" + i, "s1", "dmt_list", t0 + i) }, Array.Empty<AuditFinding>(), t0 + i).Ok);
            Assert.Equal(i + 1, projection.ToolFailureWindows["dmt_list|s1"].Count);
            Assert.Equal(i >= 2, projection.WarningKeys.Contains(keys[0]));
        }
        var fourth = projection.TryAppend("turn-threshold", "r1", "deny-4", "hd4", "facts", new FactBase[] { Failure("deny-f", "s1", "dmt_list", t0 + 5) with { Outcome = "deny", Status = "denied" } }, Array.Empty<AuditFinding>(), t0 + 5);
        Assert.True(fourth.Ok);
        Assert.Equal(6, projection.ToolFailureWindows["dmt_list|s1"].Count);
        Assert.Single(projection.WarningKeys);
    }

    [Fact]
    public void Failure_window_expires_on_time_progress_and_success_does_not_close_it()
    {
        const long t0 = 1766500000000L;
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        for (var i = 0; i < 3; i++) Assert.True(projection.TryAppend("turn-expiry", "r1", "e" + i, "h" + i, "facts", new FactBase[] { Failure("f" + i, "s1", "dmt_list", t0 + i) }, Array.Empty<AuditFinding>(), t0 + i).Ok);
        Assert.True(projection.TryAppend("turn-expiry", "r1", "ok-in-window", "ho", "facts", new FactBase[] { Success("ok-1", "s1", "dmt_list", t0 + 10) }, Array.Empty<AuditFinding>(), t0 + 10).Ok);
        Assert.Equal(3, projection.ToolFailureWindows["dmt_list|s1"].Count);
        Assert.Contains("tool-failure-window|dmt_list|s1", projection.WarningKeys);
        var expiryNow = t0 + TurnAuditHotProjection.ToolFailureWindowMs + 10;
        Assert.True(projection.TryAppend("turn-expiry", "r1", "ok-expire", "hox", "facts", new FactBase[] { Success("ok-2", "s1", "dmt_list", expiryNow) }, Array.Empty<AuditFinding>(), expiryNow).Ok);
        Assert.Empty(projection.ToolFailureWindows);
        Assert.Empty(projection.WarningKeys);
        Assert.True(projection.TryAppend("turn-expiry", "r1", "after-expire", "ha", "facts", new FactBase[] { Failure("f-after", "s1", "dmt_list", expiryNow + 1) }, Array.Empty<AuditFinding>(), expiryNow + 1).Ok);
        Assert.Single(projection.ToolFailureWindows["dmt_list|s1"]);
        Assert.Empty(projection.WarningKeys);
    }

    [Fact]
    public void Evicted_failure_rule_warning_is_restored_when_another_failure_keeps_window_at_threshold()
    {
        const long t0 = 1766500000000L;
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        for (var i = 0; i < 3; i++) projection.TryAppend("turn-readd", "r1", "e" + i, "h" + i, "facts", new FactBase[] { Failure("f" + i, "s1", "dmt_list", t0 + i) }, Array.Empty<AuditFinding>(), t0 + i);
        for (var i = 0; i < TurnAuditHotProjection.WarningKeyLimit; i++) projection.TryAppend("turn-readd", "r1", "x" + i, "hx" + i, "facts", Array.Empty<FactBase>(), new[] { new AuditFinding { FindingId = "finding-x" + i, RuleId = "r", Status = "open", Verdict = "hit" } }, t0 + 10 + i);
        Assert.DoesNotContain("tool-failure-window|dmt_list|s1", projection.WarningKeys);
        Assert.Equal(3, projection.ToolFailureWindows["dmt_list|s1"].Count);
        Assert.True(projection.TryAppend("turn-readd", "r1", "e-late", "hl", "facts", new FactBase[] { Failure("f-late", "s1", "dmt_list", t0 + 600) }, Array.Empty<AuditFinding>(), t0 + 600).Ok);
        Assert.Equal(4, projection.ToolFailureWindows["dmt_list|s1"].Count);
        Assert.Contains("tool-failure-window|dmt_list|s1", projection.WarningKeys);
        Assert.Equal(TurnAuditHotProjection.WarningKeyLimit, projection.WarningKeys.Count);
    }

    [Fact]
    public void Hot_branch_replays_with_empty_delta_are_idempotent_and_conflicts_fail_closed()
    {
        const long t0 = 1766500000000L;
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        var sealCalls = 0;
        projection.OnSeal = _ => sealCalls++;
        var kinds = new[] { "hot-policy", "hot-toolcall", "hot-observation" };
        var firstReceipts = new List<AuditReceipt>();
        for (var i = 0; i < kinds.Length; i++)
        {
            var key = "idempotent-" + i;
            var hash = "candidate-hash-" + i;
            var fact = Success("replay-fact-" + i, "s1", "dmt_list", t0 + i);
            var first = projection.TryAppend("turn-replay", "r1", key, hash, kinds[i], new FactBase[] { fact }, Array.Empty<AuditFinding>(), t0 + i);
            Assert.True(first.Ok);
            Assert.False(first.Conflict);
            Assert.NotNull(first.Receipt);
            firstReceipts.Add(first.Receipt!);
            Assert.Equal(i + 1, projection.ActiveFactCount);
            Assert.Equal(i + 1, projection.Receipts.Count);
            var replay = projection.TryAppend("turn-replay", "r1", key, hash, kinds[i], Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), t0 + 10 + i);
            Assert.True(replay.Ok);
            Assert.False(replay.Conflict);
            Assert.Same(first.Receipt, replay.Receipt);
            Assert.Equal(i + 1, projection.ActiveFactCount);
            Assert.Equal(i + 1, projection.Receipts.Count);
            var changedHash = projection.TryAppend("turn-replay", "r1", key, hash + "-changed", kinds[i], Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), t0 + 20 + i);
            Assert.False(changedHash.Ok);
            Assert.True(changedHash.Conflict);
            var changedKind = projection.TryAppend("turn-replay", "r1", key, hash, "hot-other", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), t0 + 30 + i);
            Assert.False(changedKind.Ok);
            Assert.True(changedKind.Conflict);
        }
        Assert.Equal(0, sealCalls);
        Assert.Empty(projection.RecentSummaries);
        var nextFact = Success("next-turn-fact", "s1", "dmt_list", t0 + 100);
        var switched = projection.TryAppend("turn-next", "r1", "next-key", "next-hash", "hot-toolcall", new FactBase[] { nextFact }, Array.Empty<AuditFinding>(), t0 + 100);
        Assert.True(switched.Ok);
        Assert.Equal(1, sealCalls);
        Assert.Single(projection.RecentSummaries);
        Assert.Equal(1, projection.ActiveFactCount);
        Assert.Equal("turn-next", projection.CurrentTurnId);
        var oldReplay = projection.TryAppend("turn-replay", "r1", "idempotent-0", "candidate-hash-0", kinds[0], Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), t0 + 101);
        Assert.True(oldReplay.Ok);
        Assert.Same(firstReceipts[0], oldReplay.Receipt);
        Assert.Equal(1, sealCalls);
        Assert.Equal("turn-next", projection.CurrentTurnId);
        Assert.Equal(1, projection.ActiveFactCount);
        var nextReplay = projection.TryAppend("turn-next", "r1", "next-key", "next-hash", "hot-toolcall", Array.Empty<FactBase>(), Array.Empty<AuditFinding>(), t0 + 102);
        Assert.True(nextReplay.Ok);
        Assert.Same(switched.Receipt, nextReplay.Receipt);
        Assert.Equal(1, sealCalls);
        var summary = projection.Seal("turn-next", "r1", t0 + 103);
        Assert.Same(summary, projection.Seal("turn-next", "r1", t0 + 104));
        Assert.Equal(2, sealCalls);
        Assert.Equal(0, projection.ActiveFactCount);
    }

    [Fact]
    public void Durable_seal_callback_failure_keeps_active_turn_and_retry_commits_once()
    {
        const long t0 = 1766500000000L;
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        projection.TryAppend("turn-durable", "r1", "key", "hash", "facts", new FactBase[] { Failure("durable-fact", "s1", "dmt_list", t0) }, Array.Empty<AuditFinding>(), t0);
        var delivered = new List<TurnAuditSummary>();
        var fail = true;
        projection.OnSeal = summary => { if (fail) throw new IOException("journal unavailable"); delivered.Add(summary); };
        Assert.Throws<IOException>(() => projection.Seal("turn-durable", "r1", t0 + 1));
        Assert.Equal(1, projection.ActiveFactCount);
        Assert.Empty(projection.RecentSummaries);
        Assert.Equal("turn-durable", projection.CurrentTurnId);
        Assert.Empty(delivered);
        fail = false;
        var committed = projection.Seal("turn-durable", "r1", t0 + 2);
        Assert.Single(delivered);
        Assert.Equal(committed.Digest, delivered[0].Digest);
        Assert.Equal(0, projection.ActiveFactCount);
        Assert.Same(committed, projection.Seal("turn-durable", "r1", t0 + 3));
        Assert.Single(delivered);
    }

    [Fact]
    public void Seal_retry_reuses_exact_summary_and_new_facts_after_seal_open_a_distinct_generation()
    {
        const long t0 = 1766500000000L;
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        Assert.True(projection.TryAppend("turn-gen", "r1", "k1", "h1", "facts", new FactBase[] { Success("gen-f1", "s1", "dmt_list", t0) }, Array.Empty<AuditFinding>(), t0).Ok);
        var fail = true;
        var delivered = new List<TurnAuditSummary>();
        projection.OnSeal = summary => { if (fail) throw new IOException("journal unavailable"); delivered.Add(summary); };
        Assert.Throws<IOException>(() => projection.Seal("turn-gen", "r1", t0 + 1));
        fail = false;
        var first = projection.Seal("turn-gen", "r1", t0 + 99);
        Assert.Equal(0, first.SealGeneration);
        Assert.Equal(t0 + 1, first.SealedAtMs);
        Assert.Single(delivered);
        Assert.True(projection.TryAppend("turn-gen", "r1", "k2", "h2", "facts", new FactBase[] { Success("gen-f2", "s1", "dmt_list", t0 + 2) }, Array.Empty<AuditFinding>(), t0 + 2).Ok);
        var second = projection.Seal("turn-gen", "r1", t0 + 100);
        Assert.Equal(1, second.SealGeneration);
        Assert.NotEqual(first.Digest, second.Digest);
        Assert.Equal(2, delivered.Count);
        Assert.False(ReferenceEquals(first, second));
    }

    [Fact]
    public void New_facts_after_failed_seal_abandon_pending_generation_without_losing_them()
    {
        const long t0 = 1766500000000L;
        var projection = TurnAuditHotProjection.Create(Scope("leader", "s1"));
        Assert.True(projection.TryAppend("turn-pending", "r1", "k1", "h1", "facts", new FactBase[] { Success("pending-f1", "s1", "dmt_list", t0) }, Array.Empty<AuditFinding>(), t0).Ok);
        var delivered = new List<TurnAuditSummary>();
        var fail = true;
        projection.OnSeal = summary => { if (fail) throw new IOException("journal unavailable"); delivered.Add(summary); };
        Assert.Throws<IOException>(() => projection.Seal("turn-pending", "r1", t0 + 1));
        fail = false;
        Assert.True(projection.TryAppend("turn-pending", "r1", "k2", "h2", "facts", new FactBase[] { Success("pending-f2", "s1", "dmt_list", t0 + 2) }, Array.Empty<AuditFinding>(), t0 + 2).Ok);
        var summary = projection.Seal("turn-pending", "r1", t0 + 3);
        Assert.Equal(1, summary.SealGeneration);
        Assert.Equal(2, summary.FactCount);
        Assert.Single(delivered);
    }
}
