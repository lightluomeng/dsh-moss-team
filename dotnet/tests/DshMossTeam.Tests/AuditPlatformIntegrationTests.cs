using System.Net;
using System.Text;
using DshMossTeam.Audit;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class FixedAuditClock : IAuditClock
{
    public long Value { get; set; }

    public FixedAuditClock(long value) { Value = value; }

    public long NowMs => Value;
}

internal static class AuditFx
{
    public const long T0 = 1766500000000L;

    public static TurnFact Turn(string teamId, string turnId = "turn-1", string? factId = null, long at = T0) => new()
    {
        FactId = factId ?? "turn-fact-" + turnId,
        OccurredAtMs = at,
        TeamId = teamId,
        SessionId = "s1",
        TurnId = turnId,
        Status = "closed",
        SourceKind = "user",
        ActorKind = "member",
        SelfIds = new List<string> { "s1" },
        RoleAtStart = "member",
        SessionTurnNo = 1,
        StartedAtMs = at,
        LeaderEpochAtStart = 1,
    };

    public static ToolCallFact Tool(string teamId, string id = "tool-1", string decisionId = "dec-1", long at = T0, string turnId = "turn-1") => new()
    {
        FactId = id,
        OccurredAtMs = at,
        TeamId = teamId,
        SessionId = "s1",
        TurnId = turnId,
        ToolCallId = "call-" + id,
        ToolName = "dmt_summary",
        ToolCategory = "dmt",
        Phase = "post-execute",
        Outcome = "allow",
        StartedAtMs = at,
        Attempts = 1,
        TruncatedCount = 0,
        DecisionId = decisionId,
        ActorRole = "member",
        Actor = new ActorRef { Kind = "member", Id = "actor-1", Role = "member", LeaderEpoch = 1 },
    };

    public static DecisionRecord Decision(string teamId, string decisionId = "dec-1", string recordId = "rec-1", string? toolCallId = "call-tool-1", long at = T0) => new()
    {
        FactId = recordId,
        SchemaVersion = "1.0.0",
        RecordId = recordId,
        DecisionId = decisionId,
        Outcome = "deny",
        PolicyOutcome = "deny",
        DecidedAtMs = at,
        OccurredAtMs = at,
        TeamId = teamId,
        SessionId = "s1",
        TurnId = "turn-1",
        ToolCallId = toolCallId,
        CommandId = "cmd-1",
        EventId = "evt-1",
        AuthoritySeq = 1,
        LeaderEpoch = 1,
        Role = "leader",
        Commander = "on",
        PolicyRevision = "pol-1",
        ConfigRevision = "cfg-1",
        ToolsRevision = "tools-1",
        RuleSetRevision = "rules-1",
        ReasonCode = "reason-code",
        MessageCode = "TEST_DENY",
        TemplateId = "test.deny",
        HookName = "tools/pre-execute",
        HookKind = "tool",
        HookVersion = "1.0.0",
        EvidenceRefs = new List<string>(),
        CorrelationId = "corr-1",
        CausationId = "cmd-1",
        ContextFlags = new ContextFlags { AuthoritySeq = 1, LeaderEpoch = 1, CoopEnabled = false, CommanderEnabled = true, PolicyRevision = "pol-1" },
    };

    public static FactBase[] Chain(string teamId, string turnId = "turn-1", string factId = "turn-fact-1", string decisionId = "dec-1", string recordId = "rec-1", string toolFactId = "tool-1", string toolCallId = "call-tool-1") =>
    [
        Turn(teamId, turnId, factId),
        Tool(teamId, toolFactId, decisionId, turnId: turnId) with { ToolCallId = toolCallId },
        Decision(teamId, decisionId, recordId, toolCallId),
    ];

    public static AuditSpoolEntry Entry(string stream, string key, string payload = "{\"note\":\"obs\"}") => new()
    {
        Stream = stream,
        TeamId = "team1",
        Kind = "observation",
        IdempotencyKey = key,
        OccurredAtMs = T0,
        PayloadJson = payload,
        LocalOnly = true,
        ExternalTransmission = false,
    };
}

internal sealed class FaultingAuditGrainStore : IAuditGrainStore
{
    private readonly IAuditGrainStore inner;

    public FaultingAuditGrainStore(IAuditGrainStore inner) { this.inner = inner; }

    public bool ThrowOnWrite { get; set; }

    public bool LoseReplyAfterCommit { get; set; }

    public bool ConflictOnce { get; set; }

    public Task<AuditGrainSnapshot?> ReadAsync(string teamId, CancellationToken cancellationToken = default) => inner.ReadAsync(teamId, cancellationToken);

    public async Task<AuditGrainWriteResult> WriteAsync(string teamId, long expectedRevision, AuditLedgerState nextState, CancellationToken cancellationToken = default)
    {
        if (ConflictOnce)
        {
            ConflictOnce = false;
            var current = await inner.ReadAsync(teamId, cancellationToken).ConfigureAwait(false);
            return new AuditGrainWriteResult(false, current?.Revision ?? 0, "conflict", "injected revision conflict", current?.State, false);
        }
        if (ThrowOnWrite)
        {
            ThrowOnWrite = false;
            throw new IOException("injected write failure before commit");
        }
        var result = await inner.WriteAsync(teamId, expectedRevision, nextState, cancellationToken).ConfigureAwait(false);
        if (result.Ok && LoseReplyAfterCommit)
        {
            LoseReplyAfterCommit = false;
            return new AuditGrainWriteResult(false, result.Revision, "INDUCED_IO_AFTER_COMMIT", "reply lost after commit", null, InDoubt: true);
        }
        return result;
    }
}

public sealed class AuditPlatformIntegrationTests
{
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

    private static async Task<(string StateName, string GrainId, byte[] Payload)?> ReadAuditRowAsync(string dbPath, string teamId)
    {
        await using var conn = new SqliteConnection($"Data Source={dbPath};Mode=ReadOnly;Pooling=False");
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT state_name, grain_id, payload FROM grain_state WHERE grain_id = @id";
        cmd.Parameters.AddWithValue("@id", $"team/{teamId}/audit");
        await using var reader = await cmd.ExecuteReaderAsync();
        if (!await reader.ReadAsync()) return null;
        return (reader.GetString(0), reader.GetString(1), (byte[])reader.GetValue(2));
    }

    [Fact]
    public async Task Host_registers_audit_platform_and_hooks_without_memory_fallbacks()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        Assert.IsType<SqliteAuditGrainStore>(host.AuditStore);
        Assert.IsType<LocalFileAuditSpoolBackend>(host.AuditSpoolBackend);
        Assert.IsType<SystemAuditClock>(host.AuditClock);
        Assert.NotNull(host.AuditLedger);
        Assert.NotNull(host.AuditSpool);
        Assert.NotNull(host.Services.GetRequiredService<TelemetryPolicy>());
        var options = host.Services.GetRequiredService<AuditPlatformOptions>();
        Assert.StartsWith(Path.GetFullPath(ws.Root), options.SpoolDirectory, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(host.Services.GetServices<IAuditGrainStore>(), s => s is InMemoryAuditGrainStore);
        Assert.DoesNotContain(host.Services.GetServices<IAuditSpoolBackend>(), s => s is InMemoryAuditSpoolBackend);
        using var info = await host.Client.GetAsync("/v1/info");
        Assert.Equal(HttpStatusCode.Unauthorized, info.StatusCode);
        var live = await host.GetHealthAsync("/health/live");
        Assert.Equal(200, live.Status);
    }

    [Fact]
    public async Task Ledger_commits_idempotent_reject_key_reuse_persist_projection_journal_and_restart_reloads()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        string firstReceiptId;
        string stateHash;
        var dbPath = Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite");
        var host = await HostHandle.StartAsync(ws, teams);
        await host.WaitReadyAsync();
        try
        {
            var ledger = host.AuditLedger;
            var chain = AuditFx.Chain("team1");
            var first = await ledger.AppendFactsAsync("team1", chain, "facts-chain");
            Assert.Equal(AuditCommitStatus.Committed, first.Status);
            Assert.NotNull(first.Receipt);
            Assert.Equal(1, first.Receipt!.Revision);
            firstReceiptId = first.Receipt.ReceiptId;
            var state = await ledger.GetStateAsync("team1");
            Assert.NotNull(state);
            Assert.Equal(1, state!.Revision);
            Assert.Equal(3, state.Facts.Count);
            Assert.Contains("turn-1", state.TurnProjection.Turns.Keys);
            Assert.Contains(state.Journal.Decisions, d => d.DecisionId == "dec-1");
            Assert.Contains("facts-chain", state.Receipts.Keys);
            stateHash = AuditLedger.StateHash(state);

            var replay = await ledger.AppendFactsAsync("team1", AuditFx.Chain("team1"), "facts-chain");
            Assert.Equal(AuditCommitStatus.AlreadyCommitted, replay.Status);
            Assert.Equal(firstReceiptId, replay.Receipt!.ReceiptId);
            Assert.Equal(1, (await ledger.GetStateAsync("team1"))!.Revision);

            var reused = await ledger.AppendFactsAsync("team1", new FactBase[] { AuditFx.Turn("team1", "turn-other", "turn-fact-other") }, "facts-chain");
            Assert.Equal(AuditCommitStatus.ValidationFailed, reused.Status);
            Assert.Equal("IDEMPOTENCY_KEY_REUSED", reused.ErrorCode);
            Assert.Equal(1, (await ledger.GetStateAsync("team1"))!.Revision);

            Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, await TablesAsync(dbPath));
            var row = await ReadAuditRowAsync(dbPath, "team1");
            Assert.NotNull(row);
            Assert.Equal("auditLedger", row!.Value.StateName);
            Assert.Equal("team/team1/audit", row.Value.GrainId);
            Assert.Equal("DMTG", Encoding.ASCII.GetString(row.Value.Payload, 0, 4));
            var payloadText = Encoding.UTF8.GetString(row.Value.Payload);
            Assert.Contains("TransactionalStateRecord", payloadText);
            Assert.Contains("facts-chain", payloadText);
        }
        finally
        {
            await host.StopAsync();
        }

        await using var restarted = await HostHandle.StartAsync(ws, teams);
        await restarted.WaitReadyAsync();
        var reloaded = await restarted.AuditLedger.GetStateAsync("team1");
        Assert.NotNull(reloaded);
        Assert.Equal(1, reloaded!.Revision);
        Assert.Equal(3, reloaded.Facts.Count);
        Assert.Equal(stateHash, AuditLedger.StateHash(reloaded));
        Assert.Contains("facts-chain", reloaded.Receipts.Keys);
        Assert.Contains("turn-1", reloaded.TurnProjection.Turns.Keys);
        Assert.Contains(reloaded.Journal.Decisions, d => d.DecisionId == "dec-1");
        var replayAfterRestart = await restarted.AuditLedger.AppendFactsAsync("team1", AuditFx.Chain("team1"), "facts-chain");
        Assert.Equal(AuditCommitStatus.AlreadyCommitted, replayAfterRestart.Status);
        Assert.Equal(firstReceiptId, replayAfterRestart.Receipt!.ReceiptId);
        var recovered = await restarted.AuditLedger.RecoverAsync("team1");
        Assert.True(recovered.Valid);
        Assert.False(recovered.ProjectionRepaired);
        Assert.False(recovered.JournalRepaired);
        Assert.Equal(1, recovered.Revision);
    }

    [Fact]
    public async Task Direct_store_cas_conflict_and_parallel_ledger_commits_retry()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var ledger = host.AuditLedger;
        var store = host.AuditStore;
        Assert.Null(await store.ReadAsync("team1"));
        var first = await ledger.AppendFactsAsync("team1", new FactBase[] { AuditFx.Turn("team1") }, "first-key");
        Assert.Equal(AuditCommitStatus.Committed, first.Status);
        var snapshot = await store.ReadAsync("team1");
        Assert.NotNull(snapshot);
        Assert.Equal(1, snapshot!.Revision);

        var staleNext = snapshot.State.DeepClone();
        staleNext.Revision = 1;
        var conflict = await store.WriteAsync("team1", 0, staleNext);
        Assert.False(conflict.Ok);
        Assert.Equal("conflict", conflict.ErrorCode);
        Assert.False(conflict.InDoubt);
        Assert.NotNull(conflict.Current);
        Assert.Equal(1, conflict.Current!.Revision);
        Assert.Single(conflict.Current.Facts);

        var next = snapshot.State.DeepClone();
        next.Revision = 2;
        next.Receipts["direct-write"] = new AuditReceipt { ReceiptId = "rcpt-direct", TeamId = "team1", IdempotencyKey = "direct-write", Kind = "test", Revision = 2 };
        var written = await store.WriteAsync("team1", 1, next);
        Assert.True(written.Ok);
        Assert.Equal(2, written.Revision);
        var readBack = await store.ReadAsync("team1");
        Assert.Equal(2, readBack!.Revision);
        Assert.Contains("direct-write", readBack.State.Receipts.Keys);

        using var ws2 = new TestWorkspace();
        var root2 = ws2.Workspace();
        await using var host2 = await HostHandle.StartAsync(ws2, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root2 } });
        await host2.WaitReadyAsync();
        var parallel = await Task.WhenAll(
            host2.AuditLedger.AppendFactsAsync("team1", new FactBase[] { AuditFx.Turn("team1", "turn-a", "fact-a") }, "parallel-a"),
            host2.AuditLedger.AppendFactsAsync("team1", new FactBase[] { AuditFx.Turn("team1", "turn-b", "fact-b") }, "parallel-b"));
        Assert.All(parallel, r => Assert.Equal(AuditCommitStatus.Committed, r.Status));
        var final = await host2.AuditLedger.GetStateAsync("team1");
        Assert.NotNull(final);
        Assert.Equal(2, final!.Revision);
        Assert.Equal(2, final.Facts.Count);
        Assert.Contains("parallel-a", final.Receipts.Keys);
        Assert.Contains("parallel-b", final.Receipts.Keys);
    }

    [Fact]
    public async Task InDoubt_and_recover_repair_are_backed_by_real_sqlite_grain()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var real = host.AuditStore;
        var clock = new FixedAuditClock(AuditFx.T0);
        var fault = new FaultingAuditGrainStore(real);
        var faultLedger = new AuditLedger(fault, clock);

        fault.ThrowOnWrite = true;
        var lostBefore = await faultLedger.AppendFactsAsync("team1", new FactBase[] { AuditFx.Turn("team1", "turn-a", "fact-a") }, "in-doubt-before");
        Assert.Equal(AuditCommitStatus.InDoubt, lostBefore.Status);
        Assert.Equal("WRITE_IN_DOUBT", lostBefore.ErrorCode);
        Assert.Null(await real.ReadAsync("team1"));
        var retried = await faultLedger.AppendFactsAsync("team1", new FactBase[] { AuditFx.Turn("team1", "turn-a", "fact-a") }, "in-doubt-before");
        Assert.Equal(AuditCommitStatus.Committed, retried.Status);
        Assert.Equal(1, retried.Receipt!.Revision);

        fault.LoseReplyAfterCommit = true;
        var secondBatch = AuditFx.Chain("team1", "turn-b", "fact-b", "dec-b", "rec-b", "tool-b", "call-tool-b");
        var lostAfter = await faultLedger.AppendFactsAsync("team1", secondBatch, "in-doubt-after");
        Assert.Equal(AuditCommitStatus.InDoubt, lostAfter.Status);
        Assert.Equal("INDUCED_IO_AFTER_COMMIT", lostAfter.ErrorCode);
        var committedReality = await real.ReadAsync("team1");
        Assert.NotNull(committedReality);
        Assert.Equal(2, committedReality!.Revision);
        Assert.Contains("in-doubt-after", committedReality.State.Receipts.Keys);
        var replayAfterLostReply = await faultLedger.AppendFactsAsync("team1", secondBatch, "in-doubt-after");
        Assert.Equal(AuditCommitStatus.AlreadyCommitted, replayAfterLostReply.Status);
        Assert.Equal(2, (await real.ReadAsync("team1"))!.Revision);

        var corrupt = committedReality.State.DeepClone();
        corrupt.TurnProjection.Turns.Clear();
        corrupt.Journal.Decisions.Clear();
        corrupt.Revision = 3;
        var corruptedWrite = await real.WriteAsync("team1", 2, corrupt);
        Assert.True(corruptedWrite.Ok);
        var ledger = new AuditLedger(real, clock);
        var report = await ledger.RecoverAsync("team1");
        Assert.True(report.Valid);
        Assert.True(report.ProjectionRepaired);
        Assert.True(report.JournalRepaired);
        var repair = await ledger.RepairAsync("team1");
        Assert.Equal(AuditCommitStatus.Committed, repair.Status);
        Assert.Equal(4, repair.Receipt!.Revision);
        var repaired = (await real.ReadAsync("team1"))!;
        Assert.Equal(4, repaired.Revision);
        Assert.NotEmpty(repaired.State.TurnProjection.Turns);
        Assert.NotEmpty(repaired.State.Journal.Decisions);
        var secondRepair = await ledger.RepairAsync("team1");
        Assert.Equal(AuditCommitStatus.AlreadyCommitted, secondRepair.Status);
        var finalRecover = await ledger.RecoverAsync("team1");
        Assert.True(finalRecover.Valid);
        Assert.False(finalRecover.ProjectionRepaired);
        Assert.False(finalRecover.JournalRepaired);
    }

    [Fact]
    public async Task Multi_team_ledger_isolation_and_authority_bridge_fail_closed()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var teams = new[]
        {
            new TeamRegistration { TeamId = "team1", WorkspaceRoot = root },
            new TeamRegistration { TeamId = "team2", WorkspaceRoot = root },
        };
        await using var host = await HostHandle.StartAsync(ws, teams);
        await host.WaitReadyAsync();
        var one = await host.AuditLedger.AppendFactsAsync("team1", new FactBase[] { AuditFx.Turn("team1", "turn-one", "fact-one") }, "key-one");
        var two = await host.AuditLedger.AppendFactsAsync("team2", new FactBase[] { AuditFx.Turn("team2", "turn-two", "fact-two") }, "key-two");
        Assert.Equal(AuditCommitStatus.Committed, one.Status);
        Assert.Equal(AuditCommitStatus.Committed, two.Status);
        var state1 = (await host.AuditLedger.GetStateAsync("team1"))!;
        var state2 = (await host.AuditLedger.GetStateAsync("team2"))!;
        Assert.Single(state1.Facts);
        Assert.Single(state2.Facts);
        Assert.Contains("turn-one", state1.TurnProjection.Turns.Keys);
        Assert.Equal("turn-two", state2.TurnProjection.Turns.Keys.Single());
        Assert.DoesNotContain("turn-two", state1.TurnProjection.Turns.Keys);
        Assert.DoesNotContain("turn-one", state2.TurnProjection.Turns.Keys);
        var db1 = Path.Combine(root, ".moss-team", "teams", "team1", "dsh-moss-team.sqlite");
        var db2 = Path.Combine(root, ".moss-team", "teams", "team2", "dsh-moss-team.sqlite");
        Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, await TablesAsync(db1));
        Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, await TablesAsync(db2));
        Assert.Equal("team/team1/audit", (await ReadAuditRowAsync(db1, "team1"))!.Value.GrainId);
        Assert.Equal("team/team2/audit", (await ReadAuditRowAsync(db2, "team2"))!.Value.GrainId);
        Assert.Null(await ReadAuditRowAsync(db1, "team2"));

        Assert.Null(AuditAuthorityBridge.FromCache(host.AuthorityCache, "team1", "leader"));
        Assert.Null(AuditAuthorityBridge.FromCache(host.AuthorityCache, "team2", "leader"));
        await host.Commands.BindLeaderAsync("team1", "leader-session-1");
        var allowed = AuditAuthorityBridge.FromCache(host.AuthorityCache, "team1", "leader");
        Assert.NotNull(allowed);
        Assert.True(allowed!.IsAuthorizable);
        Assert.Equal("team1", allowed.TeamId);
        var attacker = AuditAuthorityBridge.FromCache(host.AuthorityCache, "team1", "attacker");
        Assert.NotNull(attacker);
        Assert.False(attacker!.IsAuthorizable);
        Assert.Null(AuditAuthorityBridge.FromCache(host.AuthorityCache, "team2", "leader"));
        Assert.Equal("authority_unbound", host.AuthorityCache.TryGet("team2").Code);
    }

    [Fact]
    public async Task Host_di_clock_is_overridable_and_system_clock_is_utc_ms()
    {
        var clock = new SystemAuditClock();
        var before = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var now = clock.NowMs;
        var after = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        Assert.InRange(now, before, after);

        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var fixedClock = new FixedAuditClock(AuditFx.T0 + 123);
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configureServices: s => s.AddSingleton<IAuditClock>(fixedClock));
        await host.WaitReadyAsync();
        Assert.Same(fixedClock, host.AuditClock);
        var result = await host.AuditLedger.AppendFactsAsync("team1", new FactBase[] { AuditFx.Turn("team1") }, "clock-key");
        Assert.Equal(AuditCommitStatus.Committed, result.Status);
        var state = (await host.AuditLedger.GetStateAsync("team1"))!;
        Assert.Equal(AuditFx.T0 + 123, state.Facts[0].RecordedAtMs!.Value);
        var appended = await host.AuditSpool.AppendAsync(AuditFx.Entry("obs", "clock-entry"));
        Assert.False(appended.AlreadyPresent);
        Assert.Equal(AuditFx.T0 + 123, appended.Entry.RecordedAtMs);
        Assert.Equal(AuditFx.T0 + 123 + host.Options.AuditSpoolRetentionMs, appended.Entry.ExpiresAtMs!.Value);
    }

    [Fact]
    public async Task Spool_local_only_idempotency_expiry_ack_restart_and_capacity()
    {
        using var ws = new TestWorkspace();
        var dir = Path.Combine(ws.Root, "spool");
        var options = new AuditPlatformOptions { SpoolDirectory = dir, MaxEntriesPerStream = 3, MaxBytesPerStream = 64 * 1024, RotateAfterBytes = 0, MaxRotatedFiles = 2, DefaultRetentionMs = 1000 };
        var clock = new FixedAuditClock(AuditFx.T0);
        var backend = new LocalFileAuditSpoolBackend(options);
        var spool = new AuditSpool(backend, clock, TelemetryPolicy.Default, maxEntriesPerStream: 3, defaultRetentionMs: 1000);
        var first = await spool.AppendAsync(AuditFx.Entry("obs", "k1", "{\"v\":1}"));
        Assert.False(first.AlreadyPresent);
        var duplicate = await spool.AppendAsync(AuditFx.Entry("obs", "k1", "{\"v\":1}"));
        Assert.True(duplicate.AlreadyPresent);
        Assert.Equal(first.SpoolId, duplicate.SpoolId);
        Assert.Single(await spool.ReadAsync("obs"));
        await Assert.ThrowsAsync<AuditValidationException>(() => spool.AppendAsync(AuditFx.Entry("obs", "k1", "{\"v\":2}")));
        await Assert.ThrowsAsync<AuditValidationException>(() => spool.AppendAsync(AuditFx.Entry("obs", "bad-local", "{}") with { LocalOnly = false }));
        await Assert.ThrowsAsync<AuditValidationException>(() => spool.AppendAsync(AuditFx.Entry("obs", "bad-external", "{}") with { ExternalTransmission = true }));

        await spool.AppendAsync(AuditFx.Entry("obs", "k2", "{\"v\":2}"));
        await spool.AppendAsync(AuditFx.Entry("obs", "k3", "{\"v\":3}"));
        var capped = await spool.ReadAsync("obs");
        Assert.Equal(3, capped.Count);
        await spool.AppendAsync(AuditFx.Entry("obs", "k4", "{\"v\":4}"));
        capped = await spool.ReadAsync("obs");
        Assert.Equal(3, capped.Count);
        Assert.DoesNotContain(capped, e => e.IdempotencyKey == "k1");
        Assert.Contains(capped, e => e.IdempotencyKey == "k4");

        var smallBackend = new LocalFileAuditSpoolBackend(options with { MaxEntriesPerStream = 2 });
        await Assert.ThrowsAsync<AuditSpoolCapacityException>(() => smallBackend.WriteAsync("obs", new[] { AuditFx.Entry("obs", "x1"), AuditFx.Entry("obs", "x2"), AuditFx.Entry("obs", "x3") }));
        var tinyBackend = new LocalFileAuditSpoolBackend(options with { MaxBytesPerStream = 10 });
        await Assert.ThrowsAsync<AuditSpoolCapacityException>(() => tinyBackend.WriteAsync("obs", new[] { AuditFx.Entry("obs", "big", new string('x', 100)) }));

        clock.Value = AuditFx.T0 + 1500;
        var purged = await spool.PurgeExpiredAsync("obs");
        Assert.Equal(3, purged);
        Assert.Empty(await spool.ReadAsync("obs"));

        var a1 = await spool.AppendAsync(AuditFx.Entry("obs", "a1", "{\"a\":1}"));
        var a2 = await spool.AppendAsync(AuditFx.Entry("obs", "a2", "{\"a\":2}"));
        var ack = await spool.AckAsync("obs", new[] { a1.Entry.SpoolId });
        Assert.Equal(1, ack);
        var remaining = await spool.ReadAsync("obs");
        Assert.Single(remaining);
        Assert.Equal(a2.SpoolId, remaining[0].SpoolId);

        var restartedBackend = new LocalFileAuditSpoolBackend(options);
        var restartedSpool = new AuditSpool(restartedBackend, clock, TelemetryPolicy.Default, maxEntriesPerStream: 3, defaultRetentionMs: 1000);
        var reloaded = await restartedSpool.ReadAsync("obs");
        Assert.Single(reloaded);
        Assert.Equal(a2.Entry.IdempotencyKey, reloaded[0].IdempotencyKey);
        Assert.Equal(a2.Entry.PayloadJson, reloaded[0].PayloadJson);
        var afterRestart = await restartedSpool.AppendAsync(AuditFx.Entry("obs", "a3", "{\"a\":3}"));
        Assert.False(afterRestart.AlreadyPresent);
        Assert.Equal(2, (await restartedSpool.ReadAsync("obs")).Count);
        Assert.Single(Directory.GetFiles(dir, "*.json", SearchOption.TopDirectoryOnly));

        await restartedSpool.AckAsync("obs", new[] { a2.SpoolId, afterRestart.SpoolId });
        Assert.Empty(await restartedSpool.ReadAsync("obs"));
    }

    [Fact]
    public async Task Spool_rotates_and_prunes_bounded_files()
    {
        using var ws = new TestWorkspace();
        var dir = Path.Combine(ws.Root, "spool-rotate");
        var options = new AuditPlatformOptions { SpoolDirectory = dir, MaxEntriesPerStream = 20, MaxBytesPerStream = 128 * 1024, RotateAfterBytes = 64, MaxRotatedFiles = 2, DefaultRetentionMs = 60_000 };
        var clock = new FixedAuditClock(AuditFx.T0);
        var backend = new LocalFileAuditSpoolBackend(options);
        var spool = new AuditSpool(backend, clock, TelemetryPolicy.Default, maxEntriesPerStream: 20, defaultRetentionMs: 60_000);
        var payload = "{\"blob\":\"" + new string('a', 180) + "\"}";
        for (var i = 0; i < 6; i++) await spool.AppendAsync(AuditFx.Entry("rotate", "key-" + i, payload));
        var entries = await spool.ReadAsync("rotate");
        Assert.Equal(6, entries.Count);
        var rotatedDir = Path.Combine(dir, "rotated");
        Assert.True(Directory.Exists(rotatedDir));
        var rotated = Directory.GetFiles(rotatedDir, "*.json");
        Assert.InRange(rotated.Length, 1, 2);
        var restarted = new AuditSpool(new LocalFileAuditSpoolBackend(options), clock, TelemetryPolicy.Default, maxEntriesPerStream: 20, defaultRetentionMs: 60_000);
        Assert.Equal(6, (await restarted.ReadAsync("rotate")).Count);
        for (var i = 6; i < 10; i++) await restarted.AppendAsync(AuditFx.Entry("rotate", "key-" + i, payload));
        Assert.InRange(Directory.GetFiles(rotatedDir, "*.json").Length, 1, 2);
        Assert.Equal(10, (await restarted.ReadAsync("rotate")).Count);
        await restarted.AckAsync("rotate", (await restarted.ReadAsync("rotate")).Select(e => e.SpoolId));
        Assert.Empty(await restarted.ReadAsync("rotate"));
        Assert.InRange(Directory.GetFiles(rotatedDir, "*.json").Length, 0, 2);
    }
}
