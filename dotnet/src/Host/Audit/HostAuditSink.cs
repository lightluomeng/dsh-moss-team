using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using DshMossTeam.Audit;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.Extensions.Logging;

namespace DshMossTeam.Host;

public sealed class HostAuditSink : IHookAuditSink
{
    private readonly AuditLedger ledger;
    private readonly AuthoritySnapshotCache authorityCache;
    private readonly AuditSpool spool;
    private readonly IAuditClock clock;
    private readonly RuleRegistry rules;
    private readonly ILogger<HostAuditSink> logger;
    private readonly TurnAuditHotCache hotCache;
    private readonly FileTurnAuditCheckpointStore hotCheckpointStore;
    private readonly ITurnAuditJournalStore hotJournal;
    private readonly TeamRegistryProvider registry;
    private readonly ConcurrentDictionary<string, SemaphoreSlim> teamGates = new(StringComparer.Ordinal);
    private long hotToolCallCount;
    private long hotToolCallTicks;
    private long hotToolCallAllocatedBytes;
    private long hotPolicyCount;
    private long hotPolicyTicks;
    private long hotPolicyAllocatedBytes;
    private long hotPolicyAppendTicks;
    private long hotPolicyAppendAllocatedBytes;
    private long hotPolicyMaxTicks;
    private long hotPolicyOver20Ms;
    private long hotPolicyAppendMaxTicks;
    private readonly long[] slowPolicySequence = new long[64];
    private readonly long[] slowPolicyTicks = new long[64];

    public HostAuditSink(AuditLedger ledger, AuthoritySnapshotCache authorityCache, AuditSpool spool, IAuditClock clock, RuleRegistry rules, ILogger<HostAuditSink> logger, ITurnAuditJournalStore? hotJournal = null, TeamRegistryProvider? registry = null)
    {
        this.ledger = ledger;
        this.authorityCache = authorityCache;
        this.spool = spool;
        this.clock = clock;
        this.rules = rules;
        this.registry = registry ?? throw new InvalidOperationException("team registry is required for turn journal paths");
        this.hotJournal = hotJournal ?? new FileTurnAuditJournalStore(teamId => TurnAuditJournalPaths.TeamDirectory(this.registry, teamId));
        this.hotCheckpointStore = new FileTurnAuditCheckpointStore(teamId => Path.Combine(TurnAuditJournalPaths.TeamDirectory(this.registry, teamId), "hot-checkpoints"));
        this.hotCache = new TurnAuditHotCache(hotCheckpointStore, backgroundWalBytes: 4 * 1024 * 1024, deferSealCheckpoint: true);
        hotCache.OnSeal = summary =>
        {
            var workspace = TurnAuditJournalPaths.ResolveWorkspace(this.registry, summary.TeamId);
            summary.WorkspaceId = TurnAuditJournalPaths.WorkspaceId(workspace);
            TurnAuditSealBinding.Write(this.hotJournal, summary);
        };
        this.logger = logger;
    }

    public async ValueTask<HookPolicyVerdict?> EvaluatePreExecuteAsync(HookAuditContext context, CancellationToken cancellationToken = default)
    {
        try { return await EvaluatePreExecuteCoreAsync(context, cancellationToken).ConfigureAwait(false); }
        catch (Exception ex)
        {
            logger.LogError(ex, "hook policy evaluation failed team={TeamId} session={SessionId} hook={HookName} request={RequestId} tool={ToolName}", context?.TeamId, context?.SessionId, context?.HookName, context?.RequestId, context?.ToolName);
            throw;
        }
    }

    private async ValueTask<HookPolicyVerdict?> EvaluatePreExecuteCoreAsync(HookAuditContext context, CancellationToken cancellationToken = default)
    {
        ValidateContext(context);
        var authority = ResolveAuthoritative(context);
        var gate = TeamGate(context.TeamId);
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (hotCache.IsBuiltInActive(rules) && await hotCache.IsFastTeamAsync(context.TeamId, ledger, cancellationToken).ConfigureAwait(false))
            {
                var hotOccurred = EffectiveOccurred(context, clock.NowMs);
                var hotCandidate = BuildPreToolFact(context, authority, "tool-eval-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId + "|" + context.RequestId + "|" + (context.ToolName ?? "")).Substring(0, 24), "", outcome: "allow", status: "pending", occurredAtMs: hotOccurred, durationMs: null);
                var hotSnapshot = FactsSnapshot.FromFacts("hook:hot", new FactBase[] { hotCandidate }, context.TeamId);
                if (hotSnapshot.Incomplete || hotSnapshot.ValidationErrors.Count > 0) throw new InvalidOperationException("audit hot candidate snapshot invalid; fail-closed");
                var hotEval = RuleEvaluator.Evaluate(rules.Active!, hotSnapshot, new TimeProviderSnapshot { NowMs = hotOccurred + 1 }, authority);
                var hotRelevant = hotEval.Findings.Where(f => f.EvidenceRefs.Contains(hotCandidate.FactId)).ToList();
                var hotNotEvaluated = hotRelevant.FirstOrDefault(f => IsDenyEffect(f) && f.Verdict == "not_evaluated");
                if (hotNotEvaluated is not null) throw new InvalidOperationException("audit rule not_evaluated fail-closed: " + hotNotEvaluated.RuleId);
                var hotDenied = hotRelevant.FirstOrDefault(f => IsDenyEffect(f) && f.Verdict == "hit");
                if (hotDenied is null) return null;
                return new HookPolicyVerdict
                {
                    Outcome = "deny", RuleId = hotDenied.RuleId, RuleVersion = hotDenied.RuleVersion,
                    ReasonCode = hotDenied.ReasonCode ?? hotDenied.MessageCode ?? hotDenied.RuleId,
                    MessageCode = hotDenied.MessageCode ?? "POLICY_DENIED", TemplateId = hotDenied.TemplateId,
                    Info = new Dictionary<string, object?> { ["ruleId"] = hotDenied.RuleId, ["ruleVersion"] = hotDenied.RuleVersion, ["templateId"] = hotDenied.TemplateId },
                };
            }
            var state = await ledger.GetStateReadOnlyAsync(context.TeamId, cancellationToken).ConfigureAwait(false);
            var occurred = EffectiveOccurred(context, clock.NowMs);
            var candidate = BuildPreToolFact(context, authority, "tool-eval-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId + "|" + context.RequestId + "|" + (context.ToolName ?? "")).Substring(0, 24), "", outcome: "allow", status: "pending", occurredAtMs: occurred, durationMs: null);
            var facts = (state?.Facts ?? new List<FactBase>()).Concat(new FactBase[] { candidate });
            var evaluation = EvaluateRules(context.TeamId, state?.Revision ?? 0, facts, authority);
            var relevant = evaluation.Findings.Where(f => f.EvidenceRefs.Contains(candidate.FactId)).ToList();
            var notEvaluated = relevant.FirstOrDefault(f => IsDenyEffect(f) && f.Verdict == "not_evaluated");
            if (notEvaluated is not null) throw new InvalidOperationException("audit rule not_evaluated fail-closed: " + notEvaluated.RuleId);
            var denied = relevant.FirstOrDefault(f => IsDenyEffect(f) && f.Verdict == "hit");
            if (denied is null) return null;
            return new HookPolicyVerdict
            {
                Outcome = "deny",
                RuleId = denied.RuleId,
                RuleVersion = denied.RuleVersion,
                ReasonCode = denied.ReasonCode ?? denied.MessageCode ?? denied.RuleId,
                MessageCode = denied.MessageCode ?? "POLICY_DENIED",
                TemplateId = denied.TemplateId,
                Info = new Dictionary<string, object?> { ["ruleId"] = denied.RuleId, ["ruleVersion"] = denied.RuleVersion, ["templateId"] = denied.TemplateId },
            };
        }
        finally
        {
            gate.Release();
        }
    }

    public async ValueTask RecordPolicyDecisionAsync(HookAuditDecisionCandidate decision, CancellationToken cancellationToken = default)
    {
        try { await RecordPolicyDecisionCoreAsync(decision, cancellationToken).ConfigureAwait(false); }
        catch (Exception ex) { logger.LogError(ex, "hook audit policy decision failed"); throw; }
    }

    private async Task RecordPolicyDecisionCoreAsync(HookAuditDecisionCandidate decision, CancellationToken cancellationToken = default)
    {
        if (decision is null || decision.Context is null) throw new InvalidOperationException("policy decision candidate is required");
        var context = decision.Context;
        ValidateContext(context);
        var authority = ResolveAuthoritative(context);
        var outcome = decision.Outcome.Equals("allow", StringComparison.OrdinalIgnoreCase) ? "allow" : decision.Outcome.Equals("deny", StringComparison.OrdinalIgnoreCase) ? "deny" : throw new InvalidOperationException("non-policy decision outcome cannot be recorded as a DecisionRecord");
        var gate = TeamGate(context.TeamId);
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var now = clock.NowMs;
            var occurred = EffectiveOccurred(context, now);
            var decisionAt = decision.DecidedAtMs > 0 ? decision.DecidedAtMs : now;
            if (hotCache.IsBuiltInActive(rules) && await hotCache.IsFastTeamAsync(context.TeamId, ledger, cancellationToken).ConfigureAwait(false))
            {
                var hotDecisionId = string.IsNullOrWhiteSpace(decision.DecisionId) ? "dec-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId + "|" + context.RequestId + "|" + outcome).Substring(0, 24) : decision.DecisionId;
                var hotToolCallId = EffectiveToolCallId(context, hotDecisionId);
                var hotEventId = EffectiveEventId(context);
                var hotTurnId = AutoTurnId(context);
                var hotSessionFactId = AutoSessionFactId(context);
                var hotTurnFactId = AutoTurnFactId(context);
                var hotRecordId = "rec-" + hotDecisionId;
                var hotPreFactId = "tool-pre-" + hotDecisionId;
                var hotDecisionRecord = BuildDecisionRecord(decision, context, authority, hotDecisionId, hotRecordId, hotToolCallId, hotEventId, hotTurnId, hotPreFactId, outcome, decisionAt, occurred);
                var hotPreToolFact = BuildPreToolFact(context, authority, hotPreFactId, hotDecisionId, outcome, outcome == "allow" ? "pending" : "denied", occurred, decision.LatencyMs);
                if (AuditScopeKey.TryCreate(context.TeamId, context.Role, context.SessionId, out var hotScope, out _, context.Actor ?? context.MemberId, null, null) && hotScope is not null)
                {
                    var policyStarted = System.Diagnostics.Stopwatch.GetTimestamp();
                    var policyAllocatedBefore = GC.GetAllocatedBytesForCurrentThread();
                    var hotTurnRev = (context.LeaderEpochAtRegistration?.ToString() ?? "") + ":" + (context.Authority?.LeaderEpoch.ToString() ?? "");
                    var hotProjection = hotCache.GetProjection(hotScope, hotTurnId, hotTurnRev, decisionAt);
                    var hotFacts = new List<FactBase>();
                    if (!hotProjection.HasFact(nameof(SessionFact), hotSessionFactId)) hotFacts.Add(BuildSessionFact(context, authority, hotSessionFactId, occurred, hotEventId, closed: false));
                    if (!hotProjection.HasFact(nameof(TurnFact), hotTurnFactId)) hotFacts.Add(BuildTurnFact(context, authority, hotTurnFactId, hotTurnId, occurred, hotEventId, "started"));
                    if (!hotProjection.HasFact(nameof(DecisionRecord), hotDecisionRecord.FactId)) hotFacts.Add(hotDecisionRecord);
                    if (!hotProjection.HasFact(nameof(ToolCallFact), hotPreToolFact.FactId)) hotFacts.Add(hotPreToolFact);
                    var hotFindings = new List<AuditFinding>();
                        if (hotFacts.Count > 0)
                        {
                            var hotFactsSnap = FactsSnapshot.FromFacts("hook:hot-find", hotFacts, context.TeamId);
                            if (hotFactsSnap.Incomplete || hotFactsSnap.ValidationErrors.Count > 0) throw new InvalidOperationException("audit hot facts snapshot invalid; fail-closed");
                            var hotEval = RuleEvaluator.Evaluate(rules.Active!, hotFactsSnap, new TimeProviderSnapshot { NowMs = decisionAt + 1 }, authority);
                            var hotIds = new HashSet<string>(hotFacts.Select(f => f.FactId), StringComparer.Ordinal);
                            hotFindings = hotEval.Findings.Where(f => f.Verdict == "hit" && f.EvidenceRefs.Any(hotIds.Contains)).ToList();
                        }
                        var hotRequestHash = AuditJson.Sha256Hex(TurnAuditSummary.DigestProtocolRevision + "|" + AuditJson.SerializeInternal(new FactBase[] { hotDecisionRecord, hotPreToolFact }));
                        var policyAppendStarted = System.Diagnostics.Stopwatch.GetTimestamp();
                        var policyAppendAllocatedBefore = GC.GetAllocatedBytesForCurrentThread();
                        var hotAppended = await hotCache.AppendAsync(hotScope, hotTurnId, hotTurnRev, "hook-policy-" + hotDecisionId, hotRequestHash, "hot-policy", hotFacts, hotFindings, decisionAt).ConfigureAwait(false);
                        var policyAppendElapsed = System.Diagnostics.Stopwatch.GetTimestamp() - policyAppendStarted;
                        Interlocked.Add(ref hotPolicyAppendTicks, policyAppendElapsed);
                        Interlocked.Add(ref hotPolicyAppendAllocatedBytes, GC.GetAllocatedBytesForCurrentThread() - policyAppendAllocatedBefore);
                        UpdateMax(ref hotPolicyAppendMaxTicks, policyAppendElapsed);
                        if (hotAppended.Conflict) throw new InvalidOperationException("audit hot idempotency conflict; fail-closed");
                        if (!hotAppended.Ok) throw new InvalidOperationException("audit hot append failed; fail-closed");
                        var policySequence = Interlocked.Increment(ref hotPolicyCount);
                        var policyElapsed = System.Diagnostics.Stopwatch.GetTimestamp() - policyStarted;
                        Interlocked.Add(ref hotPolicyTicks, policyElapsed);
                        Interlocked.Add(ref hotPolicyAllocatedBytes, GC.GetAllocatedBytesForCurrentThread() - policyAllocatedBefore);
                        UpdateMax(ref hotPolicyMaxTicks, policyElapsed);
                        if (policyElapsed * 1000.0 / System.Diagnostics.Stopwatch.Frequency > 20)
                        {
                            Interlocked.Increment(ref hotPolicyOver20Ms);
                            var slot = (int)(policySequence & 63);
                            Volatile.Write(ref slowPolicyTicks[slot], policyElapsed);
                            Volatile.Write(ref slowPolicySequence[slot], policySequence);
                        }
                        return;
                }
            }
            var decisionId = string.IsNullOrWhiteSpace(decision.DecisionId) ? "dec-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId + "|" + context.RequestId + "|" + outcome).Substring(0, 24) : decision.DecisionId;
            var toolCallId = EffectiveToolCallId(context, decisionId);
            var eventId = EffectiveEventId(context);
            var turnId = AutoTurnId(context);
            var sessionFactId = AutoSessionFactId(context);
            var turnFactId = AutoTurnFactId(context);
            var recordId = "rec-" + decisionId;
            var preFactId = "tool-pre-" + decisionId;
            var decisionRecord = BuildDecisionRecord(decision, context, authority, decisionId, recordId, toolCallId, eventId, turnId, preFactId, outcome, decisionAt, occurred);
            var preToolFact = BuildPreToolFact(context, authority, preFactId, decisionId, outcome, outcome == "allow" ? "pending" : "denied", occurred, decision.LatencyMs);
            var existing = await ledger.GetStateReadOnlyAsync(context.TeamId, cancellationToken).ConfigureAwait(false);
            var facts = new List<FactBase>();
            if (!HasFact(existing, nameof(SessionFact), sessionFactId)) facts.Add(BuildSessionFact(context, authority, sessionFactId, occurred, eventId, closed: false));
            if (!HasFact(existing, nameof(TurnFact), turnFactId)) facts.Add(BuildTurnFact(context, authority, turnFactId, turnId, occurred, eventId, "started"));
            if (!HasFact(existing, nameof(DecisionRecord), decisionRecord.FactId)) facts.Add(decisionRecord);
            if (!HasFact(existing, nameof(ToolCallFact), preToolFact.FactId)) facts.Add(preToolFact);
            AuditCommitResult? appended = null;
            if (facts.Count > 0)
            {
                appended = await ledger.AppendFactsAsync(context.TeamId, facts, "hook-policy-" + decisionId, cancellationToken).ConfigureAwait(false);
                if (!appended.Ok) throw new InvalidOperationException($"audit policy facts write failed: {appended.Status}/{appended.ErrorCode}: {appended.ErrorMessage}");
            }
            var state = appended?.State ?? await ledger.GetStateReadOnlyAsync(context.TeamId, cancellationToken).ConfigureAwait(false) ?? throw new InvalidOperationException("audit state missing after policy write");
            var currentIds = new HashSet<string>(StringComparer.Ordinal) { sessionFactId, turnFactId, decisionRecord.FactId, preFactId };
            await AppendFindingsAsync(context.TeamId, state, currentIds, authority, "hook-policy-findings-" + decisionId, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }

    public async ValueTask RecordToolCallAsync(HookAuditToolCallCandidate toolCall, CancellationToken cancellationToken = default)
    {
        if (toolCall is null || toolCall.Context is null) throw new InvalidOperationException("tool call candidate is required");
        var context = toolCall.Context;
        ValidateContext(context);
        var authority = context.Authority is null ? null : ResolveAuthoritative(context);
        var gate = TeamGate(context.TeamId);
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var now = clock.NowMs;
            var toolCallId = string.IsNullOrWhiteSpace(toolCall.ToolCallId) ? EffectiveToolCallId(context, toolCall.DecisionId ?? "tool") : toolCall.ToolCallId;
            var factId = "tool-exec-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId + "|" + toolCallId).Substring(0, 24);
            var fact = BuildToolResultFact(toolCall, context, authority, factId, toolCallId, now);
            if (hotCache.IsBuiltInActive(rules) && await hotCache.IsFastTeamAsync(context.TeamId, ledger, cancellationToken).ConfigureAwait(false))
            {
                var hotTurnId = AutoTurnId(context);
                var hotTurnRev = (context.LeaderEpochAtRegistration?.ToString() ?? "") + ":" + (context.Authority?.LeaderEpoch.ToString() ?? "");
                if (AuditScopeKey.TryCreate(context.TeamId, context.Role, context.SessionId, out var hotScope, out _, context.Actor ?? context.MemberId, null, null) && hotScope is not null)
                {
                    var hotStarted = System.Diagnostics.Stopwatch.GetTimestamp();
                    var hotAllocatedBefore = GC.GetAllocatedBytesForCurrentThread();
                    var hotProjection = hotCache.GetProjection(hotScope, hotTurnId, hotTurnRev, now);
                    var hotFacts = new List<FactBase>();
                    if (authority is not null)
                    {
                        var hotSessionFactId = AutoSessionFactId(context);
                        var hotTurnFactId = AutoTurnFactId(context);
                        var hotEventId = EffectiveEventId(context);
                        if (!hotProjection.HasFact(nameof(SessionFact), hotSessionFactId)) hotFacts.Add(BuildSessionFact(context, authority, hotSessionFactId, fact.OccurredAtMs, hotEventId, closed: false));
                        if (!hotProjection.HasFact(nameof(TurnFact), hotTurnFactId)) hotFacts.Add(BuildTurnFact(context, authority, hotTurnFactId, hotTurnId, fact.OccurredAtMs, hotEventId, "started"));
                    }
                    if (!hotProjection.HasFact(nameof(ToolCallFact), factId)) hotFacts.Add(fact);
                    var hotEvalFacts = hotProjection.ActiveFactsForEvaluation.Concat(hotFacts).ToList();
                    var hotFindings = new List<AuditFinding>();
                    if (hotEvalFacts.Count > 0)
                    {
                        var hotFactsSnap = FactsSnapshot.FromFacts("hook:hot-toolcall-find", hotEvalFacts, context.TeamId);
                        if (hotFactsSnap.Incomplete || hotFactsSnap.ValidationErrors.Count > 0) throw new InvalidOperationException("audit hot tool facts snapshot invalid; fail-closed");
                        var hotEval = RuleEvaluator.Evaluate(rules.Active!, hotFactsSnap, new TimeProviderSnapshot { NowMs = now + 1 }, authority);
                        var hotIds = new HashSet<string>(hotEvalFacts.Select(f => f.FactId), StringComparer.Ordinal);
                        hotFindings = hotEval.Findings.Where(f => f.Verdict == "hit" && f.EvidenceRefs.Any(hotIds.Contains)).ToList();
                    }
                    var hotRequestHash = AuditJson.Sha256Hex(TurnAuditSummary.DigestProtocolRevision + "|tool-idempotency-v2|" + AuditJson.SerializeInternal(new[] { StableToolIdempotencyFact(fact) }));
                    var hotAppended = await hotCache.AppendAsync(hotScope, hotTurnId, hotTurnRev, "hook-toolcall-" + factId, hotRequestHash, "hot-toolcall", hotFacts, hotFindings, now).ConfigureAwait(false);
                    if (hotAppended.Conflict) throw new InvalidOperationException("audit hot toolcall idempotency conflict; fail-closed");
                    if (!hotAppended.Ok) throw new InvalidOperationException("audit hot toolcall append failed; fail-closed");
                    Interlocked.Increment(ref hotToolCallCount);
                    Interlocked.Add(ref hotToolCallTicks, System.Diagnostics.Stopwatch.GetTimestamp() - hotStarted);
                    Interlocked.Add(ref hotToolCallAllocatedBytes, GC.GetAllocatedBytesForCurrentThread() - hotAllocatedBefore);
                    return;
                }
            }
            var existing = await ledger.GetStateReadOnlyAsync(context.TeamId, cancellationToken).ConfigureAwait(false);
            var facts = new List<FactBase>();
            var currentIds = new HashSet<string>(StringComparer.Ordinal) { factId };
            if (authority is not null)
            {
                var sessionFactId = AutoSessionFactId(context);
                var turnFactId = AutoTurnFactId(context);
                var eventId = EffectiveEventId(context);
                if (!HasFact(existing, nameof(SessionFact), sessionFactId)) facts.Add(BuildSessionFact(context, authority, sessionFactId, fact.OccurredAtMs, eventId, closed: false));
                if (!HasFact(existing, nameof(TurnFact), turnFactId)) facts.Add(BuildTurnFact(context, authority, turnFactId, AutoTurnId(context), fact.OccurredAtMs, eventId, "started"));
                currentIds.Add(sessionFactId);
                currentIds.Add(turnFactId);
            }
            if (!HasFact(existing, nameof(ToolCallFact), factId)) facts.Add(fact);
            AuditCommitResult? appended = null;
            if (facts.Count > 0)
            {
                appended = await ledger.AppendFactsAsync(context.TeamId, facts, "hook-toolcall-" + factId, cancellationToken).ConfigureAwait(false);
                if (!appended.Ok) throw new InvalidOperationException($"audit tool call write failed: {appended.Status}/{appended.ErrorCode}: {appended.ErrorMessage}");
            }
            var state = appended?.State ?? await ledger.GetStateReadOnlyAsync(context.TeamId, cancellationToken).ConfigureAwait(false) ?? throw new InvalidOperationException("audit state missing after tool call write");
            await AppendFindingsAsync(context.TeamId, state, currentIds, authority, "hook-toolcall-findings-" + factId, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }

    public IReadOnlyList<object> ReadHotAuditDiagnostics() => hotCache.ReadDiagnostics();

    private static void UpdateMax(ref long target, long value)
    {
        long current;
        while (value > (current = Volatile.Read(ref target)) && Interlocked.CompareExchange(ref target, value, current) != current) { }
    }

    public object ReadHotOperationMetrics()
    {
        static double Ms(long ticks) => ticks * 1000.0 / System.Diagnostics.Stopwatch.Frequency;
        return new
        {
            backgroundSaveCount = hotCache.BackgroundSaveCount, backgroundSaveTotalMs = Ms(hotCache.BackgroundSaveTicks),
            backgroundSupersededCount = hotCache.BackgroundSupersededCount, backgroundResetCount = hotCache.BackgroundResetCount,
            backgroundTriggerSequences = hotCache.BackgroundTriggerSequences,
            backgroundEvents = hotCache.BackgroundEvents,
            walAppendCount = hotCheckpointStore.WalAppendCount, walBytesWritten = hotCheckpointStore.WalBytesWritten, walFlushTotalMs = Ms(hotCheckpointStore.WalFlushTicks),
            walFsyncCount = hotCheckpointStore.WalFsyncCount,
            walFlushMaxMs = Ms(hotCheckpointStore.WalFlushMaxTicks),
            checkpointSaveAttemptCount = hotCheckpointStore.CheckpointSaveCount, checkpointSaveTotalMs = Ms(hotCheckpointStore.CheckpointSaveTicks),
            walResetCount = hotCheckpointStore.WalResetCount, walResetTotalMs = Ms(hotCheckpointStore.WalResetTicks),
            gc0 = GC.CollectionCount(0), gc1 = GC.CollectionCount(1), gc2 = GC.CollectionCount(2), totalAllocatedBytes = GC.GetTotalAllocatedBytes(false),
            managedHeapBytes = GC.GetTotalMemory(false), workingSetBytes = Environment.WorkingSet, privateBytes = System.Diagnostics.Process.GetCurrentProcess().PrivateMemorySize64,
            hotToolCallCount = Interlocked.Read(ref hotToolCallCount), hotToolCallTotalMs = Ms(Interlocked.Read(ref hotToolCallTicks)), hotToolCallAllocatedBytes = Interlocked.Read(ref hotToolCallAllocatedBytes),
            hotPolicyCount = Interlocked.Read(ref hotPolicyCount), hotPolicyTotalMs = Ms(Interlocked.Read(ref hotPolicyTicks)), hotPolicyAllocatedBytes = Interlocked.Read(ref hotPolicyAllocatedBytes),
            hotPolicyAppendTotalMs = Ms(Interlocked.Read(ref hotPolicyAppendTicks)), hotPolicyAppendAllocatedBytes = Interlocked.Read(ref hotPolicyAppendAllocatedBytes),
            hotPolicyMaxMs = Ms(Volatile.Read(ref hotPolicyMaxTicks)), hotPolicyOver20Ms = Interlocked.Read(ref hotPolicyOver20Ms), hotPolicyAppendMaxMs = Ms(Volatile.Read(ref hotPolicyAppendMaxTicks)),
            slowPolicy = Enumerable.Range(0, 64).Where(i => Volatile.Read(ref slowPolicySequence[i]) > 0).Select(i => new { sequence = Interlocked.Read(ref slowPolicySequence[i]), ms = Ms(Interlocked.Read(ref slowPolicyTicks[i])) }).OrderBy(x => x.sequence).ToArray(),
            appendSuccessCount = hotCache.AppendSuccessCount, appendAllocatedBytes = hotCache.AppendAllocatedBytes, appendTryAllocatedBytes = hotCache.AppendTryAllocatedBytes, appendWalAllocatedBytes = hotCache.AppendWalAllocatedBytes,
            appendTryTotalMs = Ms(hotCache.AppendTryTicks), appendWalTotalMs = Ms(hotCache.AppendWalTicks),
        };
    }

    public async Task<object> ReadPersistedAuditDiagnosticsAsync(string teamId, CancellationToken cancellationToken = default)
    {
        var state = await ledger.GetStateReadOnlyAsync(teamId, cancellationToken).ConfigureAwait(false);
        return new { revision = state?.Revision ?? 0, facts = state?.Facts.Count ?? 0, findings = state?.Findings.Count ?? 0, findingRecords = state?.Findings ?? new List<AuditFinding>() };
    }

    public async ValueTask RecordObservationAsync(HookAuditObservationCandidate observation, CancellationToken cancellationToken = default)
    {
        if (observation is null || observation.Context is null) throw new InvalidOperationException("observation candidate is required");
        var context = observation.Context;
        ValidateContext(context);
        var gate = TeamGate(context.TeamId);
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var now = clock.NowMs;
            var eventId = !string.IsNullOrWhiteSpace(observation.EventId) ? observation.EventId! : EffectiveEventId(context);
            var occurred = context.OccurredAtMs > 0 ? context.OccurredAtMs : observation.ObservedAtMs > 0 ? observation.ObservedAtMs : now;
            var spoolKey = "obs-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId + "|" + observation.HookName + "|" + eventId + "|" + observation.Seq.ToString(CultureInfo.InvariantCulture)).Substring(0, 24);
            var payload = JsonSerializer.Serialize(new Dictionary<string, object?>
            {
                ["hookName"] = observation.HookName,
                ["kind"] = observation.Kind,
                ["eventId"] = eventId,
                ["turnId"] = observation.TurnId,
                ["teamId"] = context.TeamId,
                ["sessionId"] = context.SessionId,
                ["role"] = context.Role,
                ["sourceKind"] = "observation",
                ["seq"] = observation.Seq,
            });
            var entry = new AuditSpoolEntry
            {
                Stream = "audit-observation:" + context.TeamId,
                TeamId = context.TeamId,
                SessionId = context.SessionId,
                Kind = "observation",
                IdempotencyKey = spoolKey,
                OccurredAtMs = occurred,
                PayloadJson = payload,
                LocalOnly = true,
                ExternalTransmission = false,
            };
            await spool.AppendAsync(entry, cancellationToken).ConfigureAwait(false);
            FactBase? fact = observation.Kind switch
            {
                "turn" => BuildTurnFact(context, null, "turn-obs-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId + "|" + observation.HookName + "|" + eventId + "|" + observation.Seq.ToString(CultureInfo.InvariantCulture)).Substring(0, 24), observation.TurnId ?? eventId, occurred, eventId, TurnStatusFor(observation.HookName), observation.SelfIds.Count > 0 ? observation.SelfIds : new[] { eventId }),
                "session" => BuildSessionFact(context, null, "session-obs-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId + "|" + observation.HookName + "|" + eventId + "|" + observation.Seq.ToString(CultureInfo.InvariantCulture)).Substring(0, 24), occurred, eventId, observation.HookName.Contains("closed", StringComparison.OrdinalIgnoreCase)),
                _ => null,
            };
            if (fact is null) return;
            if (hotCache.IsBuiltInActive(rules) && await hotCache.IsFastTeamAsync(context.TeamId, ledger, cancellationToken).ConfigureAwait(false))
            {
                var hotTurnId = observation.Kind == "turn" ? observation.TurnId ?? eventId : AutoTurnId(context);
                var hotTurnRev = (context.LeaderEpochAtRegistration?.ToString() ?? "") + ":" + (context.Authority?.LeaderEpoch.ToString() ?? "");
                if (AuditScopeKey.TryCreate(context.TeamId, context.Role, context.SessionId, out var hotScope, out _, context.Actor ?? context.MemberId, null, null) && hotScope is not null)
                {
                    var hotProjection = hotCache.GetProjection(hotScope, hotTurnId, hotTurnRev, now);
                    var hotFacts = new List<FactBase>();
                    if (!hotProjection.HasFact(fact.Type, fact.FactId)) hotFacts.Add(fact);
                    var hotEvalFacts = hotProjection.ActiveFactsForEvaluation.Concat(hotFacts).ToList();
                    var hotFindings = new List<AuditFinding>();
                    var observationAuthority = TryResolveOptional(context);
                    if (hotEvalFacts.Count > 0)
                    {
                        var hotFactsSnap = FactsSnapshot.FromFacts("hook:hot-observation-find", hotEvalFacts, context.TeamId);
                        if (hotFactsSnap.Incomplete || hotFactsSnap.ValidationErrors.Count > 0) throw new InvalidOperationException("audit hot observation snapshot invalid; fail-closed");
                        var hotEval = RuleEvaluator.Evaluate(rules.Active!, hotFactsSnap, new TimeProviderSnapshot { NowMs = now + 1 }, observationAuthority);
                        var notEvaluated = hotEval.Findings.FirstOrDefault(f => IsDenyEffect(f) && f.Verdict == "not_evaluated");
                        if (notEvaluated is not null) throw new InvalidOperationException("audit hot rule not_evaluated fail-closed: " + notEvaluated.RuleId);
                        var hotIds = new HashSet<string>(hotFacts.Select(f => f.FactId), StringComparer.Ordinal);
                        hotFindings = hotEval.Findings.Where(f => f.Verdict == "hit" && f.EvidenceRefs.Any(hotIds.Contains)).ToList();
                    }
                    var hotRequestHash = AuditJson.Sha256Hex(TurnAuditSummary.DigestProtocolRevision + "|" + AuditJson.SerializeInternal(new[] { fact }));
                    var hotAppended = await hotCache.AppendAsync(hotScope, hotTurnId, hotTurnRev, "hook-observation-" + fact.FactId, hotRequestHash, "hot-observation", hotFacts, hotFindings, now).ConfigureAwait(false);
                    if (hotAppended.Conflict) throw new InvalidOperationException("audit hot observation idempotency conflict; fail-closed");
                    if (!hotAppended.Ok) throw new InvalidOperationException("audit hot observation append failed; fail-closed");
                    return;
                }
            }
            var existing = await ledger.GetStateReadOnlyAsync(context.TeamId, cancellationToken).ConfigureAwait(false);
            if (!HasFact(existing, fact.Type, fact.FactId))
            {
                var appended = await ledger.AppendFactsAsync(context.TeamId, new[] { fact }, "hook-observation-" + fact.FactId, cancellationToken).ConfigureAwait(false);
                if (!appended.Ok) throw new InvalidOperationException($"audit observation write failed: {appended.Status}/{appended.ErrorCode}: {appended.ErrorMessage}");
                existing = appended.State ?? existing;
            }
            var state = existing ?? await ledger.GetStateReadOnlyAsync(context.TeamId, cancellationToken).ConfigureAwait(false) ?? throw new InvalidOperationException("audit state missing after observation write");
            var authority = TryResolveOptional(context);
            var currentIds = new HashSet<string>(StringComparer.Ordinal) { fact.FactId };
            await AppendFindingsAsync(context.TeamId, state, currentIds, authority, "hook-observation-findings-" + fact.FactId, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }

    private async Task AppendFindingsAsync(string teamId, AuditLedgerState state, HashSet<string> currentFactIds, EvaluationAuthority? authority, string idempotencyKey, CancellationToken ct)
    {
        var evaluation = EvaluateRules(teamId, state.Revision, state.Facts, authority);
        var notEvaluated = evaluation.Findings.FirstOrDefault(f => IsDenyEffect(f) && f.Verdict == "not_evaluated");
        if (notEvaluated is not null) throw new InvalidOperationException("audit rule not_evaluated fail-closed: " + notEvaluated.RuleId);
        var findings = evaluation.Findings
            .Where(f => f.Verdict == "hit" && f.EvidenceRefs.Any(r => currentFactIds.Contains(r)) && !HasEquivalentFinding(state.Findings, f))
            .ToList();
        if (findings.Count == 0) return;
        var appended = await ledger.AppendFindingsAsync(teamId, findings, idempotencyKey, ct).ConfigureAwait(false);
        if (!appended.Ok) throw new InvalidOperationException($"audit findings write failed: {appended.Status}/{appended.ErrorCode}: {appended.ErrorMessage}");
    }

    private RuleEvaluationResult EvaluateRules(string teamId, long revision, IEnumerable<FactBase> facts, EvaluationAuthority? authority)
    {
        var snapshot = FactsSnapshot.FromFacts("hook:" + teamId + ":" + revision.ToString(CultureInfo.InvariantCulture), facts, teamId);
        if (snapshot.Incomplete || snapshot.ValidationErrors.Count > 0)
            throw new InvalidOperationException("audit facts snapshot incomplete: " + string.Join("; ", snapshot.ValidationErrors.Take(4)));
        var active = rules.Active ?? throw new InvalidOperationException("audit built-in rules are not active");
        var nowMs = snapshot.MaxOccurredAtMs > 0 ? snapshot.MaxOccurredAtMs + 1 : clock.NowMs;
        return RuleEvaluator.Evaluate(active, snapshot, new TimeProviderSnapshot { NowMs = nowMs }, authority);
    }

    private EvaluationAuthority ResolveAuthoritative(HookAuditContext context)
    {
        if (context.Authority is null || !context.Authority.Initialized) throw new InvalidOperationException("authority snapshot unavailable; fail-closed");
        var authority = AuditAuthorityBridge.FromCache(authorityCache, context.TeamId, context.Role);
        if (authority is null || !authority.IsAuthorizable) throw new InvalidOperationException("authority not authorizable; fail-closed");
        if (!string.Equals(authority.Incarnation, context.Authority.Incarnation, StringComparison.Ordinal)
            || !string.Equals(authority.LeaderSessionId, context.Authority.LeaderSessionId, StringComparison.Ordinal)
            || (authority.LeaderEpoch ?? 0) != context.Authority.LeaderEpoch
            || (authority.AuthoritySeq ?? 0) != context.Authority.AuthoritySeq)
            throw new InvalidOperationException("authority snapshot changed or invalid; fail-closed");
        return authority;
    }

    private EvaluationAuthority? TryResolveOptional(HookAuditContext context)
    {
        try
        {
            var authority = AuditAuthorityBridge.FromCache(authorityCache, context.TeamId, context.Role);
            return authority is not null && authority.IsAuthorizable ? authority : null;
        }
        catch
        {
            return null;
        }
    }

    private static void ValidateContext(HookAuditContext context)
    {
        if (context is null) throw new InvalidOperationException("hook audit context is required");
        if (string.IsNullOrWhiteSpace(context.TeamId) || string.IsNullOrWhiteSpace(context.SessionId)) throw new InvalidOperationException("hook audit context team/session required");
    }

    private SemaphoreSlim TeamGate(string teamId) => teamGates.GetOrAdd(teamId, _ => new SemaphoreSlim(1, 1));

    private static bool IsDenyEffect(AuditFinding finding) => string.Equals(finding.Effect, "deny", StringComparison.Ordinal);

    private static bool HasEquivalentFinding(IReadOnlyList<AuditFinding> existing, AuditFinding finding) =>
        existing.Any(e => e.RuleId == finding.RuleId && e.RuleVersion == finding.RuleVersion && e.Verdict == finding.Verdict
            && e.MessageCode == finding.MessageCode && e.TemplateId == finding.TemplateId && e.GroupKey == finding.GroupKey
            && e.EvidenceRefs.SequenceEqual(finding.EvidenceRefs, StringComparer.Ordinal));

    private static bool HasFact(AuditLedgerState? state, string type, string factId) =>
        state is not null && state.Facts.Any(f => f.Type == type && string.Equals(f.FactId, factId, StringComparison.Ordinal));

    private static string EffectiveEventId(HookAuditContext context)
    {
        if (!string.IsNullOrWhiteSpace(context.EventId)) return context.EventId!;
        if (!string.IsNullOrWhiteSpace(context.RequestId)) return context.RequestId;
        return "evt-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId + "|" + (context.ToolCallId ?? "") + "|" + context.OccurredAtMs.ToString(CultureInfo.InvariantCulture)).Substring(0, 20);
    }

    private static long EffectiveOccurred(HookAuditContext context, long nowMs) => context.OccurredAtMs > 0 ? context.OccurredAtMs : nowMs;

    private static string EffectiveToolCallId(HookAuditContext context, string decisionId)
    {
        if (!string.IsNullOrWhiteSpace(context.ToolCallId)) return context.ToolCallId!;
        return "call-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId + "|" + context.RequestId + "|" + (context.ToolName ?? "") + "|" + decisionId).Substring(0, 20);
    }

    private static string AutoTurnId(HookAuditContext context) => "turn-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId).Substring(0, 16);

    private static string AutoSessionFactId(HookAuditContext context) => "session-auto-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId).Substring(0, 20);

    private static string AutoTurnFactId(HookAuditContext context) => "turn-auto-" + AuditJson.Sha256Hex(context.TeamId + "|" + context.SessionId).Substring(0, 20);

    private static string MapToolCategory(string? category)
    {
        if (string.Equals(category, "fixed", StringComparison.OrdinalIgnoreCase)) return "dmt";
        if (string.IsNullOrWhiteSpace(category)) return "unknown";
        return AuditVocabulary.ToolCategories.Contains(category) ? category : "unknown";
    }

    private static string ActorKindFor(string? role) => !string.IsNullOrWhiteSpace(role) && AuditVocabulary.ActorKinds.Contains(role) ? role! : "unknown";

    private static string AuditRole(string? role) => !string.IsNullOrWhiteSpace(role) && AuditVocabulary.Roles.Contains(role) ? role! : "unknown";

    private static ActorRef BuildActor(HookAuditContext context, long? leaderEpoch) => new()
    {
        Kind = string.IsNullOrWhiteSpace(context.MemberId) ? "role" : "member",
        Id = !string.IsNullOrWhiteSpace(context.MemberId) ? context.MemberId : context.Role,
        Role = AuditRole(context.Role),
        LeaderEpoch = context.LeaderEpochAtRegistration ?? leaderEpoch,
    };

    private static string TurnStatusFor(string hookName)
    {
        if (hookName.EndsWith("/start", StringComparison.OrdinalIgnoreCase) || hookName.EndsWith("turn-start", StringComparison.OrdinalIgnoreCase)) return "started";
        if (hookName.EndsWith("/end", StringComparison.OrdinalIgnoreCase) || hookName.EndsWith("turn-end", StringComparison.OrdinalIgnoreCase)) return "closed";
        return "unknown";
    }

    private static SessionFact BuildSessionFact(HookAuditContext context, EvaluationAuthority? authority, string factId, long occurred, string eventId, bool closed) => new()
    {
        FactId = factId,
        OccurredAtMs = occurred,
        TeamId = context.TeamId,
        SessionId = context.SessionId,
        EventId = eventId,
        Actor = BuildActor(context, authority?.LeaderEpoch),
        ActorKind = ActorKindFor(context.Role),
        ActorRole = AuditRole(context.Role),
        Preset = "dsh",
        Status = closed ? "closed" : "active",
        MemberId = context.MemberId,
        RoleHint = AuditRole(context.Role),
        StartedAtMs = occurred,
        EndedAtMs = closed ? occurred : null,
        LastSeenAtMs = occurred,
    };

    private static TurnFact BuildTurnFact(HookAuditContext context, EvaluationAuthority? authority, string factId, string turnId, long occurred, string eventId, string status, IReadOnlyList<string>? selfIds = null) => new()
    {
        FactId = factId,
        OccurredAtMs = occurred,
        TeamId = context.TeamId,
        SessionId = context.SessionId,
        TurnId = turnId,
        EventId = eventId,
        Actor = BuildActor(context, authority?.LeaderEpoch),
        ActorKind = ActorKindFor(context.Role),
        ActorRole = AuditRole(context.Role),
        SourceKind = "unknown",
        SelfIds = (selfIds is { Count: > 0 } ? selfIds : new[] { context.SessionId }).Distinct(StringComparer.Ordinal).ToList(),
        Status = AuditVocabulary.TurnStatuses.Contains(status) ? status : "unknown",
        RoleAtStart = AuditVocabulary.TurnRoles.Contains(context.Role) ? context.Role : "unknown",
        SessionTurnNo = 1,
        StartedAtMs = occurred,
        EndedAtMs = status == "closed" ? occurred : null,
        LeaderEpochAtStart = context.LeaderEpochAtRegistration ?? authority?.LeaderEpoch,
        SelfSessionId = context.SessionId,
        SelfMemberId = context.MemberId,
    };

    private static DecisionRecord BuildDecisionRecord(HookAuditDecisionCandidate decision, HookAuditContext context, EvaluationAuthority authority, string decisionId, string recordId, string toolCallId, string eventId, string turnId, string preFactId, string outcome, long decisionAt, long occurred) => new()
    {
        FactId = recordId,
        RecordId = recordId,
        DecisionId = decisionId,
        OccurredAtMs = occurred,
        TeamId = context.TeamId,
        SessionId = context.SessionId,
        TurnId = turnId,
        ToolCallId = toolCallId,
        CommandId = string.IsNullOrWhiteSpace(context.CommandId) ? null : context.CommandId,
        EventId = eventId,
        CorrelationId = context.CorrelationId,
        CausationId = context.CausationId,
        Actor = BuildActor(context, authority.LeaderEpoch),
        ActorKind = ActorKindFor(context.Role),
        ActorRole = AuditRole(context.Role),
        Outcome = outcome,
        PolicyOutcome = outcome,
        DecidedAtMs = decisionAt,
        LatencyMs = decision.LatencyMs is >= 0 ? decision.LatencyMs : null,
        HookName = !string.IsNullOrWhiteSpace(decision.HookName) ? decision.HookName : context.HookName,
        HookKind = "tool",
        HookVersion = "1.0.0",
        ConfigRevision = authority.ConfigRevision?.ToString(CultureInfo.InvariantCulture),
        AuthoritySeq = authority.AuthoritySeq,
        LeaderEpoch = authority.LeaderEpoch,
        Role = AuditRole(context.Role),
        Commander = authority.CommanderEnabled == true ? "on" : "off",
        RuleId = decision.RuleId,
        RuleVersion = decision.RuleVersion,
        ReasonCode = decision.ReasonCode,
        MessageCode = decision.MessageCode,
        TemplateId = decision.TemplateId,
        EvidenceRefs = new List<string> { preFactId },
        ContextFlags = new ContextFlags
        {
            AuthorityInitialized = authority.Initialized,
            AuthorityAvailable = authority.Available,
            AuthorityStatus = authority.Status,
            Incarnation = authority.Incarnation,
            LeaderSessionId = authority.LeaderSessionId,
            CommanderEnabled = authority.CommanderEnabled,
            CoopEnabled = authority.CoopEnabled,
            ConfigPolicyRevision = authority.ConfigRevision?.ToString(CultureInfo.InvariantCulture),
            AuthoritySeq = authority.AuthoritySeq,
            LeaderEpoch = authority.LeaderEpoch,
        },
    };

    private static ToolCallFact BuildPreToolFact(HookAuditContext context, EvaluationAuthority authority, string factId, string decisionId, string outcome, string status, long occurredAtMs, long? durationMs) => new()
    {
        FactId = factId,
        OccurredAtMs = occurredAtMs,
        TeamId = context.TeamId,
        SessionId = context.SessionId,
        TurnId = AutoTurnId(context),
        ToolCallId = EffectiveToolCallId(context, string.IsNullOrWhiteSpace(decisionId) ? factId : decisionId),
        DecisionId = string.IsNullOrWhiteSpace(decisionId) ? null : decisionId,
        CommandId = string.IsNullOrWhiteSpace(context.CommandId) ? null : context.CommandId,
        EventId = EffectiveEventId(context),
        CorrelationId = context.CorrelationId,
        CausationId = context.CausationId,
        Actor = BuildActor(context, authority.LeaderEpoch),
        ActorKind = ActorKindFor(context.Role),
        ActorRole = AuditRole(context.Role),
        ToolName = context.ToolName ?? "",
        ToolCategory = MapToolCategory(context.ToolCategory),
        Phase = "pre-execute",
        Outcome = outcome,
        Status = status,
        StartedAtMs = occurredAtMs,
        DurationMs = durationMs is >= 0 ? durationMs : null,
        Attempts = 1,
        LeaderEpoch = authority.LeaderEpoch,
        ErrorCode = outcome == "deny" ? "POLICY_DENIED" : null,
        Source = "orleans-authority",
    };

    private ToolCallFact BuildToolResultFact(HookAuditToolCallCandidate candidate, HookAuditContext context, EvaluationAuthority? authority, string factId, string toolCallId, long now)
    {
        var outcome = candidate.Outcome is "allow" or "deny" or "error" ? candidate.Outcome : candidate.Status == "ok" ? "allow" : candidate.Status == "denied" ? "deny" : "error";
        var status = candidate.Status switch
        {
            "ok" or "success" => "ok",
            "denied" => "denied",
            "pending" => "pending",
            "timeout" => "timeout",
            "cancelled" or "interrupted" => candidate.Status,
            "error" => "error",
            _ => outcome == "allow" ? "ok" : outcome == "deny" ? "denied" : "error",
        };
        var started = candidate.StartedAtMs > 0 ? candidate.StartedAtMs : context.OccurredAtMs > 0 ? context.OccurredAtMs : now;
        var duration = candidate.DurationMs >= 0 ? candidate.DurationMs : (long?)null;
        var ended = candidate.EndedAtMs > 0 ? candidate.EndedAtMs : duration.HasValue ? started + duration.Value : started;
        return new ToolCallFact
        {
            FactId = factId,
            OccurredAtMs = started,
            TeamId = context.TeamId,
            SessionId = context.SessionId,
            TurnId = AutoTurnId(context),
            ToolCallId = toolCallId,
            DecisionId = string.IsNullOrWhiteSpace(candidate.DecisionId) ? null : candidate.DecisionId,
            CommandId = !string.IsNullOrWhiteSpace(candidate.CommandId) ? candidate.CommandId : string.IsNullOrWhiteSpace(context.CommandId) ? null : context.CommandId,
            EventId = !string.IsNullOrWhiteSpace(context.EventId) ? context.EventId : EffectiveEventId(context),
            CorrelationId = context.CorrelationId,
            CausationId = context.CausationId,
            Actor = BuildActor(context, authority?.LeaderEpoch),
            ActorKind = ActorKindFor(context.Role),
            ActorRole = AuditRole(context.Role),
            ToolName = !string.IsNullOrWhiteSpace(candidate.ToolName) ? candidate.ToolName : context.ToolName ?? "",
            ToolCategory = MapToolCategory(!string.IsNullOrWhiteSpace(candidate.ToolCategory) ? candidate.ToolCategory : context.ToolCategory),
            Phase = "post-execute",
            Outcome = outcome,
            Status = status,
            StartedAtMs = started,
            EndedAtMs = ended,
            DurationMs = duration,
            Attempts = candidate.Attempts >= 1 ? candidate.Attempts : 1,
            ErrorCode = string.IsNullOrWhiteSpace(candidate.ErrorCode) ? null : candidate.ErrorCode,
            ResultSizeBytes = candidate.ResultSizeBytes is >= 0 ? candidate.ResultSizeBytes : null,
            ResultTruncated = candidate.ResultTruncated,
            ResultItemCount = candidate.ResultItemCount is >= 0 ? candidate.ResultItemCount : null,
            LeaderEpoch = authority?.LeaderEpoch ?? context.LeaderEpochAtRegistration,
            Source = authority is null ? "fail-closed" : "orleans-authority",
        };
    }

    private static ToolCallFact StableToolIdempotencyFact(ToolCallFact fact) => new()
    {
        FactId = fact.FactId, TeamId = fact.TeamId, SessionId = fact.SessionId, TurnId = fact.TurnId, ToolCallId = fact.ToolCallId, DecisionId = fact.DecisionId, CommandId = fact.CommandId,
        ToolName = fact.ToolName, ToolCategory = fact.ToolCategory, Phase = fact.Phase, Outcome = fact.Outcome, Status = fact.Status, Attempts = fact.Attempts, ErrorCode = fact.ErrorCode,
        ResultSizeBytes = fact.ResultSizeBytes, ResultTruncated = fact.ResultTruncated, ResultItemCount = fact.ResultItemCount, TruncatedCount = fact.TruncatedCount, SummaryHash = fact.SummaryHash,
        ActorRole = fact.ActorRole, ParamFacts = fact.ParamFacts,
    };
}
