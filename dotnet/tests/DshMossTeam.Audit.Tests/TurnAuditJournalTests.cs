using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public sealed class TurnAuditJournalTests
{
    private static AuditScopeKey Scope(string role, string session, string team = "team-a")
    {
        Assert.True(AuditScopeKey.TryCreate(team, role, session, out var scope, out var error));
        return scope!;
    }

    private static TurnAuditSummary Summary(int count, string tag = "v1", string team = "team-a")
    {
        const long t0 = 1766500000000L;
        var p = TurnAuditHotProjection.Create(Scope("leader", "s1", team));
        for (var i = 0; i < count; i++)
        {
            var f = new ToolCallFact { FactId = "j-" + tag + "-" + i, OccurredAtMs = t0 + i, TeamId = team, SessionId = "s1", ToolCallId = "c-" + i, ToolName = "dmt_list", Outcome = "ok", Status = "ok" };
            Assert.True(p.TryAppend("turn-journal", "rev-" + tag, "k-" + tag + "-" + i, "h-" + i, "hot", new FactBase[] { f }, Array.Empty<AuditFinding>(), t0 + i).Ok);
        }
        var summary = p.Seal("turn-journal", "rev-" + tag, t0 + 5000);
        summary.WorkspaceId = "workspace/test";
        return summary;
    }

    [Fact]
    public async Task Scope_journal_is_durable_idempotent_conflict_safe_and_recovers_after_reopen()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-turn-journal-" + Guid.NewGuid().ToString("N"));
        try
        {
            var summary = Summary(129);
            using (var store = new FileTurnAuditJournalStore(dir))
            {
                var first = await store.AppendAsync("team-a", "team-a/leader/s1/turn/turn-journal", "seal-1", summary);
                Assert.True(first.Appended);
                Assert.Equal(1, first.Count);
                var duplicate = await store.AppendAsync("team-a", "team-a/leader/s1/turn/turn-journal", "seal-1", summary);
                Assert.False(duplicate.Appended);
                Assert.Equal(1, duplicate.Count);
                await Assert.ThrowsAsync<InvalidOperationException>(() => store.AppendAsync("team-a", "team-a/leader/s1/turn/turn-journal", "seal-1", Summary(129, "v2")));
                var unknown = Summary(129);
                unknown.DigestVersion = "unknown-v9";
                await Assert.ThrowsAsync<InvalidOperationException>(() => store.AppendAsync("team-a", "team-a/leader/s1/turn/turn-journal", "seal-unknown", unknown));
                var second = await store.AppendAsync("team-a", "team-a/leader/s1/turn/turn-journal", "seal-2", Summary(129, "v2"));
                Assert.True(second.Appended);
                Assert.Equal(2, second.Count);
                Assert.Empty(await store.ReadScopeAsync("team-a", "team-a/member/s2/turn/turn-journal"));
            }
            using (var reopened = new FileTurnAuditJournalStore(dir))
            {
                var records = await reopened.ReadScopeAsync("team-a", "team-a/leader/s1/turn/turn-journal");
                Assert.Equal(new[] { "seal-1", "seal-2" }, records.Select(r => r.IdempotencyKey));
                var replayed = AuditJson.Deserialize<TurnAuditSummary>(records[0].SummaryJson);
                Assert.NotNull(replayed);
                Assert.Equal(summary.Digest, replayed!.Digest);
                Assert.Equal("hot-chain-content-sha256-v1", replayed.DigestVersion);
            }
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task Concurrent_appends_are_serialized_and_tampered_journal_is_rejected()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-turn-journal-" + Guid.NewGuid().ToString("N"));
        try
        {
            using var store = new FileTurnAuditJournalStore(dir);
            var summary = Summary(3);
            var tasks = Enumerable.Range(0, 16).Select(i => store.AppendAsync("team-a", "scope/a/turn/turn-journal", "same-" + i, summary));
            var results = await Task.WhenAll(tasks);
            Assert.All(results, r => Assert.True(r.Appended));
            Assert.Equal(16, (await store.ReadScopeAsync("team-a", "scope/a/turn/turn-journal")).Count);
            var file = Assert.Single(Directory.GetFiles(dir, "*.jsonl"));
            Assert.Contains("\"summaryJson\":", File.ReadAllText(file));
            var tampered = File.ReadAllText(file).Replace(summary.Digest, new string('a', 64));
            Assert.NotEqual(File.ReadAllText(file), tampered);
            File.WriteAllText(file, tampered);
            await Assert.ThrowsAsync<InvalidOperationException>(() => store.ReadScopeAsync("team-a", "scope/a/turn/turn-journal"));
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task Resolver_partitions_teams_and_scopes_into_independent_directories_and_files()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-turn-journal-" + Guid.NewGuid().ToString("N"));
        try
        {
            using var store = new FileTurnAuditJournalStore(team => Path.Combine(dir, team));
            var sharedScope = "same/scope/turn/turn-journal";
            var a = await store.AppendAsync("team-a", sharedScope, "seal-1", Summary(3, "a", "team-a"));
            var b = await store.AppendAsync("team-b", sharedScope, "seal-1", Summary(3, "b", "team-b"));
            Assert.True(a.Appended);
            Assert.True(b.Appended);
            Assert.Single(await store.ReadScopeAsync("team-a", sharedScope));
            Assert.Single(await store.ReadScopeAsync("team-b", sharedScope));
            Assert.Equal(2, Directory.GetFiles(dir, "*.jsonl", SearchOption.AllDirectories).Length);
            Assert.NotEqual(Path.GetDirectoryName(Assert.Single(Directory.GetFiles(dir, "*.jsonl", SearchOption.AllDirectories), f => Path.GetFileName(f).StartsWith(AuditJson.Sha256Hex("team-a\n" + sharedScope)[..8], StringComparison.Ordinal))), Path.GetDirectoryName(Assert.Single(Directory.GetFiles(dir, "*.jsonl", SearchOption.AllDirectories), f => Path.GetFileName(f).StartsWith(AuditJson.Sha256Hex("team-b\n" + sharedScope)[..8], StringComparison.Ordinal))));
            await Assert.ThrowsAsync<InvalidOperationException>(() => store.AppendAsync("team-b", sharedScope, "seal-wrong", Summary(3, "a", "team-a")));
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task Seal_identity_deduplicates_same_content_retries_but_keeps_generations_and_rejects_same_key_conflicts()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-turn-journal-" + Guid.NewGuid().ToString("N"));
        try
        {
            using var store = new FileTurnAuditJournalStore(dir);
            const string scope = "team-a/leader/s1/turn/turn-journal";
            var original = Summary(3);
            var legacy = await store.AppendAsync("team-a", scope, "seal:turn-journal:rev-v1:legacy-sorted-sha256-v1", original);
            Assert.True(legacy.Appended);
            var retry = AuditJson.Deserialize<TurnAuditSummary>(AuditJson.SerializeInternal(original))!;
            retry.SealedAtMs += 12345;
            retry.WorkspaceId = "workspace/other";
            var deduplicated = await store.AppendAsync("team-a", scope, "seal:turn-journal:rev-v1:0:legacy-sorted-sha256-v1:" + original.Digest, retry);
            Assert.False(deduplicated.Appended);
            Assert.Equal(legacy.Record.IdempotencyKey, deduplicated.Record.IdempotencyKey);
            Assert.Equal(1, deduplicated.Count);
            var nextGeneration = AuditJson.Deserialize<TurnAuditSummary>(AuditJson.SerializeInternal(original))!;
            nextGeneration.SealGeneration = 1;
            var independent = await store.AppendAsync("team-a", scope, "seal:turn-journal:rev-v1:1:legacy-sorted-sha256-v1:" + original.Digest, nextGeneration);
            Assert.True(independent.Appended);
            Assert.Equal(2, independent.Count);
            var conflicting = AuditJson.Deserialize<TurnAuditSummary>(AuditJson.SerializeInternal(original))!;
            conflicting.FactCount++;
            conflicting.Digest = new string('a', 64);
            const string conflictScope = "team-a/leader/s1/turn/turn-conflict";
            Assert.True((await store.AppendAsync("team-a", conflictScope, "same-new-key", original)).Appended);
            await Assert.ThrowsAsync<InvalidOperationException>(() => store.AppendAsync("team-a", conflictScope, "same-new-key", conflicting));
            Assert.Equal(2, (await store.ReadScopeAsync("team-a", scope)).Count);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }
}
