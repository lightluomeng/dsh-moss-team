using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public class AuditLedgerTests
{
    private static (AuditLedger Ledger, InMemoryAuditGrainStore Store, FixedClock Clock) Create()
    {
        var store = new InMemoryAuditGrainStore();
        var clock = new FixedClock(Fx.T0 + 50);
        return (new AuditLedger(store, clock), store, clock);
    }

    [Fact]
    public async Task Commit_is_idempotent_with_persisted_receipt_and_rejects_key_reuse()
    {
        var (ledger, store, _) = Create();
        var turn = Fx.Turn("turn-1", "closed", at: Fx.T0);
        var first = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { turn }, "fact-key-1");
        Assert.Equal(AuditCommitStatus.Committed, first.Status);
        Assert.NotNull(first.Receipt);
        Assert.Equal(1, first.Receipt!.Revision);
        Assert.StartsWith("rcpt-", first.Receipt.ReceiptId);
        Assert.Contains(turn.FactId, first.Receipt.RefIds);
        Assert.Equal(1, store.WriteCount);
        var state = await ledger.GetStateAsync(Fx.Team);
        Assert.NotNull(state);
        Assert.Equal(1, state!.Revision);
        Assert.Single(state.Facts);
        Assert.Equal(Fx.T0 + 50, state.Facts[0].RecordedAtMs);
        Assert.True(state.Receipts.ContainsKey("fact-key-1"));

        var replay = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { turn }, "fact-key-1");
        Assert.Equal(AuditCommitStatus.AlreadyCommitted, replay.Status);
        Assert.Equal(first.Receipt.ReceiptId, replay.Receipt!.ReceiptId);
        Assert.Equal(1, store.WriteCount);
        Assert.Single((await ledger.GetStateAsync(Fx.Team))!.Facts);

        var reused = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { Fx.Tool("other-tool") }, "fact-key-1");
        Assert.Equal(AuditCommitStatus.ValidationFailed, reused.Status);
        Assert.Equal("IDEMPOTENCY_KEY_REUSED", reused.ErrorCode);
        Assert.Equal(1, store.WriteCount);

        var second = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { Fx.Tool("tool-1") }, "fact-key-2");
        Assert.Equal(AuditCommitStatus.Committed, second.Status);
        Assert.Equal(2, second.Receipt!.Revision);
        Assert.Equal(2, store.WriteCount);
    }

    [Fact]
    public async Task Validation_failures_and_immutable_fact_or_association_changes_are_rejected_without_writes()
    {
        var (ledger, store, _) = Create();
        var invalid = new SessionFact { FactId = "bad-session", SessionId = "s1", ActorKind = "teamSession" };
        var invalidResult = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { invalid }, "bad-key");
        Assert.Equal(AuditCommitStatus.ValidationFailed, invalidResult.Status);
        Assert.Contains(invalidResult.Errors, e => e.Contains("/preset"));
        Assert.Equal(0, store.WriteCount);

        var tool = Fx.Tool("tool-1", decisionId: "dec-1");
        Assert.Equal(AuditCommitStatus.Committed, (await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { tool, Fx.Decision("dec-1", "rec-1") }, "base")).Status);
        var conflicting = tool with { Outcome = "error" };
        var conflict = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { conflicting }, "conflict-fact");
        Assert.Equal(AuditCommitStatus.ValidationFailed, conflict.Status);
        Assert.Contains(conflict.Errors, e => e.Contains("immutable conflict"));

        var relink = Fx.Tool("tool-alt", decisionId: "dec-2") with { ToolCallId = "call-tool-1", ToolName = "ask_user_question" };
        var relinkResult = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { relink }, "relink");
        Assert.Equal(AuditCommitStatus.ValidationFailed, relinkResult.Status);
        Assert.Contains(relinkResult.Errors, e => e.Contains("already linked"));

        var secondDecision = Fx.Decision("dec-1", "rec-2", outcome: "deny");
        var dupDecision = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { secondDecision }, "dup-decision");
        Assert.Equal(AuditCommitStatus.ValidationFailed, dupDecision.Status);
        Assert.Contains(dupDecision.Errors, e => e.Contains("already recorded"));
        Assert.Equal(1, store.WriteCount);
    }

    [Fact]
    public async Task TurnProjection_handles_out_of_order_facts_attempts_errors_terminal_lock_and_missing_usage()
    {
        var toolOpen = Fx.Tool("tool-1", "dsh_test", outcome: "allow", status: "ok", attempts: 2, at: Fx.T0, actorRole: "leader");
        var toolError = Fx.Tool("tool-2", "dsh_test", outcome: "error", status: "error", attempts: 2, errorCode: "E1", truncated: 3, at: Fx.T0 + 1, actorRole: "leader");
        var decision = Fx.Decision("dec-1", "rec-1", decidedAt: Fx.T0 + 2, toolCallId: "call-tool-1");
        var turn = Fx.Turn("turn-1", "closed", at: Fx.T0, endedAtMs: Fx.T0 + 100, durationMs: 100, roleAtStart: "leader", usage: null, timing: new TurnTiming { WallMs = 100 });
        var state = TurnProjection.Build(new FactBase[] { toolError, decision, toolOpen, turn });
        var entry = Assert.Single(state.Turns).Value;
        Assert.Equal("closed", entry.Status);
        Assert.True(entry.Terminal);
        Assert.Equal("turn-1", entry.TurnId);
        Assert.Equal("s1", entry.SessionId);
        Assert.Equal(Fx.Team, entry.TeamId);
        Assert.Equal(2, entry.ToolCallCount);
        Assert.Equal(4, entry.TotalAttempts);
        Assert.Equal(1, entry.ErrorCount);
        Assert.Equal(100, entry.DurationMs);
        Assert.Null(entry.Usage);
        Assert.Empty(state.OrphanToolCalls);
        Assert.Contains("dec-1", entry.DecisionIds);
        var toolProj = entry.ToolCalls.Single(t => t.ToolCallId == "call-tool-2");
        Assert.Equal("error", toolProj.Status);
        Assert.Equal("E1", toolProj.ErrorCode);
        Assert.Equal(3, toolProj.TruncatedCount);
        Assert.Equal(2, toolProj.Attempts);
        var linkedTool = entry.ToolCalls.Single(t => t.ToolCallId == "call-tool-1");
        Assert.Equal("dec-1", linkedTool.DecisionId);

        var reopen = Fx.Turn("turn-1", "open", at: Fx.T0 + 200, factId: "turn-fact-reopen");
        var afterReopen = TurnProjection.Build(new FactBase[] { turn, reopen });
        Assert.Equal("closed", afterReopen.Turns["turn-1"].Status);
        Assert.Contains("turn-1", afterReopen.RejectedReopens);

        var usageMissing = Fx.Turn("turn-2", "completed", at: Fx.T0, usage: new TokenUsage { InputTokens = null, NullReasons = new List<string> { "input:not-reported" } });
        var projected = TurnProjection.Build(new FactBase[] { usageMissing }).Turns["turn-2"];
        Assert.Equal("closed", projected.Status);
        Assert.Null(projected.Usage!.InputTokens);
        Assert.Contains("input:not-reported", projected.Usage.NullReasons);
    }

    [Fact]
    public async Task Decision_journal_links_decision_toolcall_command_and_event_to_findings_evidence()
    {
        var (ledger, _, _) = Create();
        var tool = Fx.Tool("tool-1", decisionId: "dec-1", outcome: "deny", category: "team-reply");
        var turn = Fx.Turn("turn-1", "closed", at: Fx.T0);
        var decision = Fx.Decision("dec-1", "rec-1", outcome: "deny", decidedAt: Fx.T0 + 1, toolCallId: "call-tool-1", commandId: "cmd-1", eventId: "evt-1", evidence: new List<string> { "tool-1" });
        var commit = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { turn, tool, decision }, "facts-chain");
        Assert.Equal(AuditCommitStatus.Committed, commit.Status);
        var finding = Fx.Finding("finding-1", evidenceRefs: new List<string> { "tool-1" }, toolCallId: "call-tool-1", decisionId: "dec-1", commandId: "cmd-1", eventId: "evt-1");
        var appendFindings = await ledger.AppendFindingsAsync(Fx.Team, new[] { finding }, "findings-chain");
        Assert.Equal(AuditCommitStatus.Committed, appendFindings.Status);
        Assert.Equal(2, appendFindings.Receipt!.Revision);

        var byDecision = await ledger.GetTraceAsync(Fx.Team, decisionId: "dec-1");
        Assert.Equal(new[] { "dec-1" }, byDecision.DecisionIds);
        Assert.Contains("call-tool-1", byDecision.ToolCallIds);
        Assert.Contains("cmd-1", byDecision.CommandIds);
        Assert.Contains("evt-1", byDecision.EventIds);
        Assert.Contains("finding-1", byDecision.FindingIds);
        Assert.Contains("tool-1", byDecision.EvidenceRefs);
        var byTool = await ledger.GetTraceAsync(Fx.Team, toolCallId: "call-tool-1");
        Assert.Equal(byDecision.DecisionIds, byTool.DecisionIds);
        var byCommand = await ledger.GetTraceAsync(Fx.Team, commandId: "cmd-1");
        Assert.Contains("dec-1", byCommand.DecisionIds);
        var byEvent = await ledger.GetTraceAsync(Fx.Team, eventId: "evt-1");
        Assert.Equal(byDecision.DecisionIds, byEvent.DecisionIds);
        Assert.Single(byTool.Decisions);
        Assert.Single((await ledger.GetStateAsync(Fx.Team))!.Journal.Decisions);
    }

    [Fact]
    public async Task Findings_are_validated_idempotent_and_immutable()
    {
        var (ledger, store, _) = Create();
        var invalid = await ledger.AppendFindingsAsync(Fx.Team, new[] { Fx.Finding("bad", severity: "bogus") }, "bad-finding");
        Assert.Equal(AuditCommitStatus.ValidationFailed, invalid.Status);
        Assert.Equal(0, store.WriteCount);
        var finding = Fx.Finding("finding-1");
        var first = await ledger.AppendFindingsAsync(Fx.Team, new[] { finding }, "finding-key");
        Assert.Equal(AuditCommitStatus.Committed, first.Status);
        var again = await ledger.AppendFindingsAsync(Fx.Team, new[] { finding }, "finding-key");
        Assert.Equal(AuditCommitStatus.AlreadyCommitted, again.Status);
        var diff = await ledger.AppendFindingsAsync(Fx.Team, new[] { finding with { Severity = "low" } }, "finding-key-2");
        Assert.Equal(AuditCommitStatus.ValidationFailed, diff.Status);
        Assert.Contains(diff.Errors, e => e.Contains("immutable conflict"));
        Assert.Single((await ledger.GetStateAsync(Fx.Team))!.Findings);
    }

    [Fact]
    public async Task InDoubt_before_and_after_commit_and_conflict_are_recovered_by_idempotent_retry()
    {
        var (ledger, store, _) = Create();
        var turn = Fx.Turn("turn-1", "closed", at: Fx.T0);
        Assert.Equal(AuditCommitStatus.Committed, (await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { turn }, "initial")).Status);

        store.FailNextWriteAfterCommit = true;
        var afterCommit = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { Fx.Tool("tool-1") }, "after-commit");
        Assert.Equal(AuditCommitStatus.InDoubt, afterCommit.Status);
        Assert.NotNull(afterCommit.Receipt);
        var retryAfterCommit = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { Fx.Tool("tool-1") }, "after-commit");
        Assert.Equal(AuditCommitStatus.AlreadyCommitted, retryAfterCommit.Status);
        Assert.Equal(2, retryAfterCommit.Receipt!.Revision);
        Assert.Equal(2, (await ledger.GetStateAsync(Fx.Team))!.Revision);

        store.FailNextWriteBeforeCommit = true;
        var beforeCommit = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { Fx.Tool("tool-2") }, "before-commit");
        Assert.Equal(AuditCommitStatus.InDoubt, beforeCommit.Status);
        var retryBeforeCommit = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { Fx.Tool("tool-2") }, "before-commit");
        Assert.Equal(AuditCommitStatus.Committed, retryBeforeCommit.Status);
        Assert.Equal(3, retryBeforeCommit.Receipt!.Revision);

        store.ConflictInjected = 1;
        var conflicted = await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { Fx.Tool("tool-3") }, "conflict-retry");
        Assert.Equal(AuditCommitStatus.Committed, conflicted.Status);
        Assert.Equal(4, conflicted.Receipt!.Revision);
        var state = await ledger.GetStateAsync(Fx.Team);
        Assert.Equal(4, state!.Facts.Count);
        Assert.Equal(new[] { "tool-1", "tool-2", "tool-3" }, state.Facts.OfType<ToolCallFact>().Select(t => t.FactId).OrderBy(x => x).ToArray());
    }

    [Fact]
    public async Task State_serialization_recovery_repairs_projections_and_persists_idempotently()
    {
        var (ledger, store, _) = Create();
        var turn = Fx.Turn("turn-1", "closed", at: Fx.T0);
        var tool = Fx.Tool("tool-1", outcome: "error", status: "error", attempts: 2, durationMs: 12);
        var decision = Fx.Decision("dec-1", "rec-1", decidedAt: Fx.T0 + 1, toolCallId: "call-tool-1");
        Assert.Equal(AuditCommitStatus.Committed, (await ledger.AppendFactsAsync(Fx.Team, new FactBase[] { turn, tool, decision }, "grain-commit")).Status);
        var state = (await ledger.GetStateAsync(Fx.Team))!;
        var json = AuditJson.Serialize(state);
        var round = AuditJson.Deserialize<AuditLedgerState>(json)!;
        Assert.Equal(state.Revision, round.Revision);
        Assert.Equal(state.Facts.Count, round.Facts.Count);
        Assert.IsType<TurnFact>(round.Facts.Single(f => f.FactId == turn.FactId));
        Assert.IsType<ToolCallFact>(round.Facts.Single(f => f.FactId == tool.FactId));
        Assert.IsType<DecisionRecord>(round.Facts.Single(f => f.FactId == decision.FactId));
        Assert.Equal(state.TurnProjection.Turns["turn-1"].ToolCallCount, round.TurnProjection.Turns["turn-1"].ToolCallCount);
        Assert.Single(round.Journal.Decisions);

        var healthy = await ledger.RecoverAsync(Fx.Team);
        Assert.True(healthy.Valid);
        Assert.False(healthy.ProjectionRepaired);
        Assert.False(healthy.JournalRepaired);
        Assert.Equal(1, healthy.Revision);
        Assert.Equal(3, healthy.Facts);
        var repairNoop = await ledger.RepairAsync(Fx.Team);
        Assert.Equal(AuditCommitStatus.AlreadyCommitted, repairNoop.Status);

        var corrupt = state.DeepClone();
        corrupt.TurnProjection = new TurnProjectionState();
        corrupt.Journal = new DecisionJournalState();
        store.ReplaceStateForTest(Fx.Team, corrupt);
        var damaged = await ledger.RecoverAsync(Fx.Team);
        Assert.True(damaged.Valid);
        Assert.True(damaged.ProjectionRepaired);
        Assert.True(damaged.JournalRepaired);
        Assert.Contains("turn-1", damaged.RebuiltState!.TurnProjection.Turns.Keys);
        Assert.Single(damaged.RebuiltState.Journal.Decisions);
        var repaired = await ledger.RepairAsync(Fx.Team);
        Assert.Equal(AuditCommitStatus.Committed, repaired.Status);
        Assert.Equal(2, repaired.Receipt!.Revision);
        var fixedState = await ledger.GetStateAsync(Fx.Team);
        Assert.Equal("turn-1", fixedState!.TurnProjection.Turns.Keys.Single());
        Assert.Equal(2, fixedState.Revision);
        Assert.Equal(1, fixedState.Receipts["grain-commit"].Revision);
        var again = await ledger.RepairAsync(Fx.Team);
        Assert.Equal(AuditCommitStatus.AlreadyCommitted, again.Status);
    }
}
