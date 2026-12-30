using System.Globalization;
using Orleans;
using Orleans.Transactions.Abstractions;

namespace DshMossTeam.Platform;

public interface IScheduleGrain : IGrainWithStringKey, IOutboxSource
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleCommandReceipt> RegisterAsync(ScheduleActor actor, ScheduleRegisterRequest request);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleCommandReceipt> ScheduleDelayedTaskAsync(ScheduleActor actor, ScheduleDelayedTaskRequest request);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleCommandReceipt> CancelDelayedTaskAsync(ScheduleActor actor, ScheduleDelayedTaskCancelRequest request);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleCommandReceipt> CancelJobAsync(ScheduleActor actor, ScheduleCancelRequest request);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleCommandReceipt> EnsurePatrolJobAsync(ScheduleActor actor, SchedulePatrolRequest request);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleTickResult> TickAsync(ScheduleActor actor, ScheduleTickRequest request);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleSettlementResult> CompleteJobAsync(ScheduleActor actor, ScheduleCompleteRequest request);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleSettlementResult> FailJobAsync(ScheduleActor actor, ScheduleFailRequest request);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleJobView?> GetJobAsync(ScheduleActor actor, string jobId);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleJobPage> ListJobsAsync(ScheduleActor actor, ScheduleQuery query);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<ScheduleStatus> GetStatusAsync(ScheduleActor actor);

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync();
}

public sealed class ScheduleGrain : Grain, IScheduleGrain
{
    private readonly ITransactionalState<ScheduleState> _state;
    private readonly IGrainFactory _grains;
    private readonly IServiceProvider _services;
    private readonly OutboxCommittedReaderRegistry _outboxReader;
    private readonly Dictionary<string, IssuedOutboxBatch> _issuedBatches = new(StringComparer.Ordinal);

    public ScheduleGrain([TransactionalState("schedule")] ITransactionalState<ScheduleState> state, IGrainFactory grains, IServiceProvider services, OutboxCommittedReaderRegistry outboxReader)
    {
        _state = state;
        _grains = grains;
        _services = services;
        _outboxReader = outboxReader;
    }

    private string TeamId => ScheduleKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private string SourceGrainKey => ScheduleKeys.ScheduleKey(TeamId);
    private string StreamId => ScheduleKeys.StreamId(TeamId);
    private long NowMs => (_services.GetService(typeof(IScheduleClock)) as IScheduleClock ?? SystemScheduleClock.Instance).NowMs();

    private async Task EnsureDirectoryAsync()
    {
        try
        {
            var directory = _services?.GetService(typeof(IOutboxDirectory)) as IOutboxDirectory;
            if (directory is null) directory = _grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey(TeamId));
            await directory.EnsureRegisteredAsync(SourceGrainKey, StreamId).ConfigureAwait(true);
        }
        catch (Exception ex) when (OutboxContractErrors.Find(ex) is null && ScheduleErrors.CodeOf(ex) is null)
        {
            throw ScheduleErrors.Fail("directory_unavailable", "schedule outbox directory unavailable: " + ex.GetType().Name);
        }
    }

    private static void Normalize(ScheduleState state, string teamId, long now)
    {
        state.TeamId = teamId;
        state.Jobs ??= new List<ScheduleJobState>();
        state.ProcessedCommands ??= new List<ScheduleProcessedCommandState>();
        state.Outbox ??= new List<OutboxEnvelope>();
        state.RecentAckedBatches ??= new List<AckedOutboxBatch>();
        if (state.NextLocalSeq < 1) state.NextLocalSeq = state.Outbox.Count == 0 ? 1 : state.Outbox.Max(e => e.LocalSeq) + 1;
        if (state.CreatedAtMs <= 0) state.CreatedAtMs = now;
        if (state.UpdatedAtMs <= 0) state.UpdatedAtMs = now;
        state.OutboxBytes = OutboxStateOps.BytesOf(state.Outbox);
    }

    private static void RequireSystem(ScheduleActor? actor)
    {
        if (actor is null || !string.Equals((actor.ActorKind ?? "").Trim(), "system", StringComparison.OrdinalIgnoreCase)) throw ScheduleErrors.Fail("forbidden", "schedule commands require the host system actor");
        if (!string.IsNullOrEmpty(actor.SessionId) && !string.Equals(actor.SessionId, "system", StringComparison.Ordinal)) throw ScheduleErrors.Fail("forbidden", "system actor session id is fixed");
    }

    private static string NormalizeCommandId(string? raw)
    {
        var value = (raw ?? "").Trim();
        if (value.Length == 0) return "scmd-" + Guid.NewGuid().ToString("N");
        if (value.Length > ScheduleRules.MaxCommandIdLength || value.Any(char.IsControl)) throw ScheduleErrors.Fail("invalid_input", "commandId is invalid");
        return value;
    }

    private static string NormalizeIdentifier(string? raw, string field, int maxLength)
    {
        var value = (raw ?? "").Trim();
        if (value.Length == 0 || value.Length > maxLength || value.Any(char.IsControl)) throw ScheduleErrors.Fail("invalid_input", $"{field} is required and bounded");
        return value;
    }

    private static string NormalizePayloadRef(string? raw)
    {
        var value = (raw ?? "").Trim();
        if (value.Length > ScheduleRules.MaxPayloadRefLength || value.Any(char.IsControl)) throw ScheduleErrors.Fail("invalid_input", "payloadRef is invalid");
        return value;
    }

    private static string? NormalizeReason(string? raw)
    {
        if (raw is null) return null;
        var value = raw.Trim();
        if (value.Length == 0) return null;
        if (value.Length > ScheduleRules.MaxErrorCodeLength || value.Any(char.IsControl)) throw ScheduleErrors.Fail("invalid_input", "reason is invalid");
        return value;
    }

    private static long ValidateDueAt(long value)
    {
        if (value < 0 || value > ScheduleRules.MaxDueAtMs) throw ScheduleErrors.Fail("invalid_input", "dueAtMs is out of range");
        return value;
    }

    private static long ValidateInterval(string kind, long intervalMs)
    {
        if (intervalMs == 0)
        {
            if (kind == ScheduleJobKinds.Patrol) throw ScheduleErrors.Fail("invalid_input", "patrol requires an interval");
            return 0;
        }
        if (kind == ScheduleJobKinds.DelayedTask) throw ScheduleErrors.Fail("invalid_input", "delayedTask reminders are one-shot");
        if (intervalMs < ScheduleRules.MinIntervalMs || intervalMs > ScheduleRules.MaxIntervalMs) throw ScheduleErrors.Fail("invalid_input", "intervalMs is out of range");
        return intervalMs;
    }

    private static int ValidateMaxAttempts(int? raw)
    {
        var value = raw ?? ScheduleRules.DefaultMaxAttempts;
        if (value < 1 || value > ScheduleRules.MaxAttemptsHard) throw ScheduleErrors.Fail("invalid_input", "maxAttempts is out of range");
        return value;
    }

    private static string Fingerprint(string action, params object?[] fields)
    {
        var payload = new Dictionary<string, object?>();
        payload["action"] = action;
        for (var i = 0; i < fields.Length; i += 2) payload[(string)fields[i]!] = fields[i + 1];
        return OutboxCanonicalizer.Sha256Hex(OutboxCanonicalizer.CanonicalizeObject(payload));
    }

    private static ScheduleJobState? FindJob(ScheduleState state, string? jobId) => jobId is null ? null : state.Jobs.FirstOrDefault(j => string.Equals(j.JobId, jobId, StringComparison.Ordinal));

    private static ScheduleJobView ToView(ScheduleJobState job) => new()
    {
        JobId = job.JobId,
        Kind = job.Kind,
        DueAtMs = job.DueAtMs,
        NextAttemptAtMs = job.NextAttemptAtMs,
        IntervalMs = job.IntervalMs,
        PayloadRef = job.PayloadRef,
        State = job.State,
        Attempts = job.Attempts,
        MaxAttempts = job.MaxAttempts,
        LeaseId = job.LeaseId,
        LeaseUntilMs = job.LeaseUntilMs,
        LastFiredAtMs = job.LastFiredAtMs,
        CompletedAtMs = job.CompletedAtMs,
        CancelledAtMs = job.CancelledAtMs,
        DeadLetterAtMs = job.DeadLetterAtMs,
        LastErrorCode = job.LastErrorCode,
        CancelReason = job.CancelReason,
        LastResultCode = job.LastResultCode,
        CreatedAtMs = job.CreatedAtMs,
        UpdatedAtMs = job.UpdatedAtMs,
    };

    private static ScheduleCommandReceipt Receipt(ScheduleState state, string jobId, string status, bool replayed)
    {
        var job = FindJob(state, jobId);
        return new ScheduleCommandReceipt { JobId = jobId, Status = status, Replayed = replayed, Job = job is null ? null : ToView(job) };
    }

    private static ScheduleCommandReceipt? FindReplay(ScheduleState state, string commandId, string fingerprint, string action)
    {
        var replay = state.ProcessedCommands.FirstOrDefault(p => string.Equals(p.CommandId, commandId, StringComparison.Ordinal));
        if (replay is null) return null;
        if (!string.Equals(replay.Fingerprint, fingerprint, StringComparison.Ordinal) || !string.Equals(replay.Action, action, StringComparison.Ordinal)) throw ScheduleErrors.Fail("idempotency_conflict", $"commandId '{commandId}' was used with a different payload");
        return Receipt(state, replay.JobId, replay.Status, true);
    }

    private static void StoreProcessed(ScheduleState state, string commandId, string fingerprint, string action, string jobId, string status, long now)
    {
        state.ProcessedCommands.Add(new ScheduleProcessedCommandState { CommandId = commandId, Fingerprint = fingerprint, Action = action, JobId = jobId, Status = status, StoredAtMs = now });
        if (state.ProcessedCommands.Count > ScheduleRules.MaxProcessedCommands)
        {
            var remove = state.ProcessedCommands.Count - ScheduleRules.MaxProcessedCommands;
            state.ProcessedCommands.RemoveRange(0, remove);
        }
    }

    private static void PruneTerminal(ScheduleState state)
    {
        var max = Math.Clamp(ScheduleLimitTestHooks.MaxTerminalJobs ?? ScheduleRules.MaxTerminalJobs, 1, 100_000);
        var terminal = state.Jobs.Where(j => ScheduleJobStates.IsTerminal(j.State)).OrderByDescending(j => j.UpdatedAtMs).ThenByDescending(j => j.JobId, StringComparer.Ordinal).ToList();
        if (terminal.Count <= max) return;
        var remove = terminal.Skip(max).Select(j => j.JobId).ToHashSet(StringComparer.Ordinal);
        state.Jobs.RemoveAll(j => remove.Contains(j.JobId));
    }

    private static void RequireActiveCapacity(ScheduleState state, string? replacingJobId)
    {
        var max = Math.Clamp(ScheduleLimitTestHooks.MaxActiveJobs ?? ScheduleRules.MaxActiveJobs, 1, 100_000);
        var active = state.Jobs.Count(j => ScheduleJobStates.IsActive(j.State) && !string.Equals(j.JobId, replacingJobId, StringComparison.Ordinal));
        if (active >= max) throw ScheduleErrors.Fail("schedule_capacity", $"active schedule jobs reached limit {max}");
    }

    private static long RetryBackoffMs(int attempts)
    {
        var shift = Math.Clamp(attempts - 1, 0, 6);
        return Math.Min(ScheduleRules.MaxRetryDelayMs, (long)ScheduleRules.BaseRetryDelayMs << shift);
    }

    private static long NextRecurringDue(long previousDueAtMs, long intervalMs, long now)
    {
        long next;
        if (now <= previousDueAtMs && previousDueAtMs <= ScheduleRules.MaxDueAtMs - intervalMs) next = previousDueAtMs + intervalMs;
        else
        {
            var baseDue = previousDueAtMs <= now ? previousDueAtMs : now;
            var delta = Math.Max(0, now - baseDue);
            var steps = delta / intervalMs + 1;
            long candidate;
            try { candidate = checked(baseDue + steps * intervalMs); }
            catch (OverflowException) { candidate = ScheduleRules.MaxDueAtMs; }
            next = candidate;
        }
        if (next <= now) next = now < ScheduleRules.MaxDueAtMs ? now + 1 : ScheduleRules.MaxDueAtMs;
        return Math.Clamp(next, 0, ScheduleRules.MaxDueAtMs);
    }

    private static string NewLeaseId() => "lease-" + Guid.NewGuid().ToString("N");

    private static ScheduleCommandReceipt RegisterCore(ScheduleState state, string commandIdInput, string jobIdInput, string kindInput, long dueAtInput, long intervalInput, string? payloadRefInput, int? maxAttemptsInput, bool patrolEnsure, long now)
    {
        var commandId = NormalizeCommandId(commandIdInput);
        var jobId = NormalizeIdentifier(jobIdInput, "jobId", ScheduleRules.MaxJobIdLength);
        var kind = kindInput ?? "";
        if (!ScheduleJobKinds.IsValid(kind)) throw ScheduleErrors.Fail("invalid_input", $"unsupported schedule kind '{kind}'");
        var dueAtMs = ValidateDueAt(dueAtInput);
        var intervalMs = ValidateInterval(kind, intervalInput);
        var payloadRef = NormalizePayloadRef(payloadRefInput);
        var maxAttempts = ValidateMaxAttempts(maxAttemptsInput);
        var fingerprint = Fingerprint("register", "jobId", jobId, "kind", kind, "dueAtMs", dueAtMs, "intervalMs", intervalMs, "payloadRef", payloadRef, "maxAttempts", maxAttempts, "patrolEnsure", patrolEnsure);
        var replay = FindReplay(state, commandId, fingerprint, "register");
        if (replay is not null) return replay;
        var existing = FindJob(state, jobId);
        var drafts = new List<ScheduleEventDraft>();
        string status;
        if (existing is null)
        {
            RequireActiveCapacity(state, null);
            existing = new ScheduleJobState
            {
                JobId = jobId, Kind = kind, DueAtMs = dueAtMs, NextAttemptAtMs = dueAtMs, IntervalMs = intervalMs, PayloadRef = payloadRef,
                State = ScheduleJobStates.Pending, Attempts = 0, MaxAttempts = maxAttempts, CreatedAtMs = now, UpdatedAtMs = now,
            };
            state.Jobs.Add(existing);
            drafts.Add(ScheduleEventPayloads.Created(existing, now));
            status = "created";
        }
        else if (ScheduleJobStates.IsActive(existing.State))
        {
            var same = string.Equals(existing.Kind, kind, StringComparison.Ordinal) && existing.IntervalMs == intervalMs && string.Equals(existing.PayloadRef, payloadRef, StringComparison.Ordinal) && existing.MaxAttempts == maxAttempts && (patrolEnsure || existing.DueAtMs == dueAtMs);
            if (same)
            {
                status = "unchanged";
            }
            else
            {
                existing.Kind = kind;
                existing.DueAtMs = dueAtMs;
                existing.NextAttemptAtMs = dueAtMs;
                existing.IntervalMs = intervalMs;
                existing.PayloadRef = payloadRef;
                existing.MaxAttempts = maxAttempts;
                existing.State = ScheduleJobStates.Pending;
                existing.Attempts = 0;
                existing.LeaseId = null;
                existing.LeaseUntilMs = null;
                existing.LastFiredAtMs = null;
                existing.CompletedAtMs = null;
                existing.CancelledAtMs = null;
                existing.DeadLetterAtMs = null;
                existing.LastErrorCode = null;
                existing.CancelReason = null;
                existing.LastResultCode = null;
                existing.LastSettlement = null;
                existing.LastSettlementLeaseId = null;
                existing.LastSettlementAtMs = null;
                existing.UpdatedAtMs = now;
                drafts.Add(ScheduleEventPayloads.Created(existing, now));
                status = "updated";
            }
        }
        else
        {
            RequireActiveCapacity(state, jobId);
            existing.Kind = kind;
            existing.DueAtMs = dueAtMs;
            existing.NextAttemptAtMs = dueAtMs;
            existing.IntervalMs = intervalMs;
            existing.PayloadRef = payloadRef;
            existing.MaxAttempts = maxAttempts;
            existing.State = ScheduleJobStates.Pending;
            existing.Attempts = 0;
            existing.LeaseId = null;
            existing.LeaseUntilMs = null;
            existing.LastFiredAtMs = null;
            existing.CompletedAtMs = null;
            existing.CancelledAtMs = null;
            existing.DeadLetterAtMs = null;
            existing.LastErrorCode = null;
            existing.CancelReason = null;
            existing.LastResultCode = null;
            existing.LastSettlement = null;
            existing.LastSettlementLeaseId = null;
            existing.LastSettlementAtMs = null;
            existing.CreatedAtMs = now;
            existing.UpdatedAtMs = now;
            drafts.Add(ScheduleEventPayloads.Created(existing, now));
            status = "created";
        }
        ScheduleOutbox.Append(state, drafts, now);
        state.UpdatedAtMs = now;
        PruneTerminal(state);
        StoreProcessed(state, commandId, fingerprint, "register", jobId, status, now);
        return Receipt(state, jobId, status, false);
    }

    private static ScheduleCommandReceipt CancelCore(ScheduleState state, string? commandIdInput, string jobIdInput, string? reasonInput, long now)
    {
        var commandId = NormalizeCommandId(commandIdInput);
        var jobId = NormalizeIdentifier(jobIdInput, "jobId", ScheduleRules.MaxJobIdLength);
        var reason = NormalizeReason(reasonInput);
        var fingerprint = Fingerprint("cancel", "jobId", jobId, "reason", reason);
        var replay = FindReplay(state, commandId, fingerprint, "cancel");
        if (replay is not null) return replay;
        var job = FindJob(state, jobId);
        string status;
        if (job is null) status = "not_found";
        else if (job.State == ScheduleJobStates.Cancelled) status = "already_cancelled";
        else if (job.State == ScheduleJobStates.Fired || job.State == ScheduleJobStates.DeadLetter) status = "already_terminal";
        else
        {
            job.State = ScheduleJobStates.Cancelled;
            job.CancelledAtMs = now;
            job.CancelReason = reason;
            job.LeaseId = null;
            job.LeaseUntilMs = null;
            job.UpdatedAtMs = now;
            ScheduleOutbox.Append(state, new[] { ScheduleEventPayloads.Cancelled(job) }, now);
            state.UpdatedAtMs = now;
            status = "cancelled";
        }
        PruneTerminal(state);
        StoreProcessed(state, commandId, fingerprint, "cancel", jobId, status, now);
        return Receipt(state, jobId, status, false);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleCommandReceipt> RegisterAsync(ScheduleActor actor, ScheduleRegisterRequest request)
    {
        RequireSystem(actor);
        if (request is null) throw ScheduleErrors.Fail("invalid_input", "request is required");
        await EnsureDirectoryAsync().ConfigureAwait(true);
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, now);
            s.TeamId = teamId;
            return RegisterCore(s, request.CommandId ?? "", request.JobId, request.Kind, request.DueAtMs, request.IntervalMs, request.PayloadRef, request.MaxAttempts, false, now);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleCommandReceipt> ScheduleDelayedTaskAsync(ScheduleActor actor, ScheduleDelayedTaskRequest request)
    {
        RequireSystem(actor);
        if (request is null) throw ScheduleErrors.Fail("invalid_input", "request is required");
        var taskId = NormalizeIdentifier(request.TaskId, "taskId", 100);
        await EnsureDirectoryAsync().ConfigureAwait(true);
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, now);
            s.TeamId = teamId;
            return RegisterCore(s, request.CommandId ?? "", ScheduleKeys.DelayedJobId(taskId), ScheduleJobKinds.DelayedTask, request.DelayedUntilMs, 0, "task:" + taskId, request.MaxAttempts, false, now);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleCommandReceipt> CancelDelayedTaskAsync(ScheduleActor actor, ScheduleDelayedTaskCancelRequest request)
    {
        RequireSystem(actor);
        if (request is null) throw ScheduleErrors.Fail("invalid_input", "request is required");
        var taskId = NormalizeIdentifier(request.TaskId, "taskId", 100);
        await EnsureDirectoryAsync().ConfigureAwait(true);
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, now);
            s.TeamId = teamId;
            return CancelCore(s, request.CommandId, ScheduleKeys.DelayedJobId(taskId), request.Reason, now);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleCommandReceipt> CancelJobAsync(ScheduleActor actor, ScheduleCancelRequest request)
    {
        RequireSystem(actor);
        if (request is null) throw ScheduleErrors.Fail("invalid_input", "request is required");
        await EnsureDirectoryAsync().ConfigureAwait(true);
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, now);
            s.TeamId = teamId;
            return CancelCore(s, request.CommandId, request.JobId, request.Reason, now);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleCommandReceipt> EnsurePatrolJobAsync(ScheduleActor actor, SchedulePatrolRequest request)
    {
        RequireSystem(actor);
        if (request is null) throw ScheduleErrors.Fail("invalid_input", "request is required");
        var intervalMs = ValidateInterval(ScheduleJobKinds.Patrol, request.IntervalMs);
        var payloadRef = string.IsNullOrWhiteSpace(request.PayloadRef) ? "scope:patrol" : request.PayloadRef;
        await EnsureDirectoryAsync().ConfigureAwait(true);
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, now);
            s.TeamId = teamId;
            var dueAt = now > ScheduleRules.MaxDueAtMs - intervalMs ? ScheduleRules.MaxDueAtMs : now + intervalMs;
            return RegisterCore(s, request.CommandId ?? "", ScheduleKeys.PatrolJobId, ScheduleJobKinds.Patrol, dueAt, intervalMs, payloadRef, request.MaxAttempts, true, now);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleTickResult> TickAsync(ScheduleActor actor, ScheduleTickRequest request)
    {
        RequireSystem(actor);
        request ??= new ScheduleTickRequest();
        var workerId = NormalizeIdentifier(request.WorkerId, "workerId", ScheduleRules.MaxJobIdLength);
        var requestedMax = request.MaxJobs ?? ScheduleRules.MaxJobsPerTick;
        var hardMax = Math.Clamp(ScheduleLimitTestHooks.MaxJobsPerTick ?? ScheduleRules.MaxJobsPerTickHard, 1, ScheduleRules.MaxJobsPerTickHard);
        if (requestedMax < 1 || requestedMax > hardMax) throw ScheduleErrors.Fail("invalid_input", $"maxJobs must be 1..{hardMax}");
        var leaseMs = request.LeaseMs ?? ScheduleRules.DefaultLeaseMs;
        if (leaseMs < ScheduleRules.MinLeaseMs || leaseMs > ScheduleRules.MaxLeaseMs) throw ScheduleErrors.Fail("invalid_input", "leaseMs is out of range");
        await EnsureDirectoryAsync().ConfigureAwait(true);
        var teamId = TeamId;
        var maxTerminal = Math.Clamp(ScheduleLimitTestHooks.MaxTerminalJobs ?? ScheduleRules.MaxTerminalJobs, 1, 100_000);
        var hasWork = await _state.PerformRead(s =>
        {
            var readNow = NowMs;
            var jobs = s?.Jobs;
            if (jobs is null) return false;
            var due = jobs.Any(j => (j.State == ScheduleJobStates.Pending && j.DueAtMs <= readNow && j.NextAttemptAtMs <= readNow) || (j.State == ScheduleJobStates.Leased && j.LeaseUntilMs.HasValue && j.LeaseUntilMs.Value <= readNow));
            return due || jobs.Count(j => ScheduleJobStates.IsTerminal(j.State)) > maxTerminal;
        }).ConfigureAwait(true);
        if (!hasWork) return new ScheduleTickResult { NowMs = NowMs };
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, now);
            s.TeamId = teamId;
            var result = new ScheduleTickResult { NowMs = now };
            var candidates = s.Jobs
                .Where(j => (j.State == ScheduleJobStates.Pending && j.DueAtMs <= now && j.NextAttemptAtMs <= now) || (j.State == ScheduleJobStates.Leased && j.LeaseUntilMs.HasValue && j.LeaseUntilMs.Value <= now))
                .OrderBy(j => j.DueAtMs).ThenBy(j => j.JobId, StringComparer.Ordinal)
                .Take(requestedMax).ToList();
            var drafts = new List<ScheduleEventDraft>();
            var claimed = new List<ScheduleDueJob>();
            var mutated = false;
            foreach (var job in candidates)
            {
                if (job.State == ScheduleJobStates.Leased)
                {
                    if (job.Attempts >= job.MaxAttempts)
                    {
                        job.State = ScheduleJobStates.DeadLetter;
                        job.LeaseId = null;
                        job.LeaseUntilMs = null;
                        job.DeadLetterAtMs = now;
                        job.LastErrorCode = "lease_expired";
                        job.LastSettlement = "dead_letter";
                        job.LastSettlementAtMs = now;
                        job.UpdatedAtMs = now;
                        result.DeadLetteredJobIds.Add(job.JobId);
                        mutated = true;
                        continue;
                    }
                }
                job.Attempts += 1;
                job.State = ScheduleJobStates.Leased;
                job.LeaseId = NewLeaseId();
                job.LeaseUntilMs = now + leaseMs;
                job.LastFiredAtMs = now;
                job.LastSettlement = null;
                job.LastSettlementLeaseId = null;
                job.LastSettlementAtMs = null;
                job.UpdatedAtMs = now;
                var dueCode = ScheduleResultCodes.DueCode(job.Kind);
                drafts.Add(ScheduleEventPayloads.Fired(job, now, dueCode));
                claimed.Add(new ScheduleDueJob
                {
                    JobId = job.JobId,
                    Kind = job.Kind,
                    DueAtMs = job.DueAtMs,
                    Attempt = job.Attempts,
                    LeaseId = job.LeaseId,
                    LeaseUntilMs = job.LeaseUntilMs.Value,
                    PayloadRef = job.PayloadRef,
                    DispatchKey = $"schedule:{job.JobId}:{job.DueAtMs.ToString(CultureInfo.InvariantCulture)}",
                });
                mutated = true;
            }
            if (drafts.Count > 0) ScheduleOutbox.Append(s, drafts, now);
            if (mutated) s.UpdatedAtMs = now;
            PruneTerminal(s);
            result.Claimed = claimed;
            return result;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleSettlementResult> CompleteJobAsync(ScheduleActor actor, ScheduleCompleteRequest request)
    {
        RequireSystem(actor);
        if (request is null) throw ScheduleErrors.Fail("invalid_input", "request is required");
        var jobId = NormalizeIdentifier(request.JobId, "jobId", ScheduleRules.MaxJobIdLength);
        var leaseId = NormalizeIdentifier(request.LeaseId, "leaseId", 128);
        var resultCode = NormalizeReason(request.ResultCode);
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, now);
            s.TeamId = teamId;
            var job = FindJob(s, jobId) ?? throw ScheduleErrors.Fail("job_not_found", $"schedule job '{jobId}' not found");
            string status;
            if (job.State == ScheduleJobStates.Cancelled) status = "ignored";
            else if (job.State != ScheduleJobStates.Leased)
            {
                if (string.Equals(job.LastSettlementLeaseId, leaseId, StringComparison.Ordinal) && job.LastSettlement == "completed") status = "replayed";
                else throw ScheduleErrors.Fail("schedule_lease_mismatch", "leaseId does not match the active lease");
            }
            else
            {
                if (!string.Equals(job.LeaseId, leaseId, StringComparison.Ordinal)) throw ScheduleErrors.Fail("schedule_lease_mismatch", "leaseId does not match the active lease");
                job.LeaseId = null;
                job.LeaseUntilMs = null;
                job.LastErrorCode = null;
                job.LastResultCode = resultCode;
                job.LastSettlement = "completed";
                job.LastSettlementLeaseId = leaseId;
                job.LastSettlementAtMs = now;
                if (job.IntervalMs > 0)
                {
                    job.State = ScheduleJobStates.Pending;
                    job.Attempts = 0;
                    job.DueAtMs = NextRecurringDue(job.DueAtMs, job.IntervalMs, now);
                    job.NextAttemptAtMs = job.DueAtMs;
                }
                else
                {
                    job.State = ScheduleJobStates.Fired;
                    job.CompletedAtMs = now;
                }
                job.UpdatedAtMs = now;
                s.UpdatedAtMs = now;
                status = "completed";
                PruneTerminal(s);
            }
            return new ScheduleSettlementResult { JobId = jobId, Status = status, Job = ToView(job) };
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleSettlementResult> FailJobAsync(ScheduleActor actor, ScheduleFailRequest request)
    {
        RequireSystem(actor);
        if (request is null) throw ScheduleErrors.Fail("invalid_input", "request is required");
        var jobId = NormalizeIdentifier(request.JobId, "jobId", ScheduleRules.MaxJobIdLength);
        var leaseId = NormalizeIdentifier(request.LeaseId, "leaseId", 128);
        var errorCode = NormalizeReason(request.ErrorCode) ?? "handler_error";
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, now);
            s.TeamId = teamId;
            var job = FindJob(s, jobId) ?? throw ScheduleErrors.Fail("job_not_found", $"schedule job '{jobId}' not found");
            string status;
            if (job.State == ScheduleJobStates.Cancelled) status = "ignored";
            else if (job.State != ScheduleJobStates.Leased)
            {
                if (string.Equals(job.LastSettlementLeaseId, leaseId, StringComparison.Ordinal) && (job.LastSettlement == "retrying" || job.LastSettlement == "dead_letter")) status = job.LastSettlement == "dead_letter" ? "dead_letter" : "retrying";
                else if (string.Equals(job.LastSettlementLeaseId, leaseId, StringComparison.Ordinal) && job.LastSettlement == "completed") status = "ignored";
                else throw ScheduleErrors.Fail("schedule_lease_mismatch", "leaseId does not match the active lease");
            }
            else
            {
                if (!string.Equals(job.LeaseId, leaseId, StringComparison.Ordinal)) throw ScheduleErrors.Fail("schedule_lease_mismatch", "leaseId does not match the active lease");
                job.LeaseId = null;
                job.LeaseUntilMs = null;
                job.LastErrorCode = errorCode;
                job.LastSettlementLeaseId = leaseId;
                job.LastSettlementAtMs = now;
                job.UpdatedAtMs = now;
                if (!request.Retryable || job.Attempts >= job.MaxAttempts)
                {
                    job.State = ScheduleJobStates.DeadLetter;
                    job.DeadLetterAtMs = now;
                    job.LastSettlement = "dead_letter";
                    status = "dead_letter";
                }
                else
                {
                    job.State = ScheduleJobStates.Pending;
                    job.NextAttemptAtMs = now + RetryBackoffMs(job.Attempts);
                    job.LastSettlement = "retrying";
                    status = "retrying";
                }
                s.UpdatedAtMs = now;
                PruneTerminal(s);
            }
            return new ScheduleSettlementResult { JobId = jobId, Status = status, Job = ToView(job) };
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleJobView?> GetJobAsync(ScheduleActor actor, string jobId)
    {
        RequireSystem(actor);
        var teamId = TeamId;
        var now = NowMs;
        return await _state.PerformRead(s =>
        {
            if (s is null) return null;
            Normalize(s, teamId, now);
            var job = FindJob(s, jobId);
            return job is null ? null : ToView(job);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleJobPage> ListJobsAsync(ScheduleActor actor, ScheduleQuery query)
    {
        RequireSystem(actor);
        query ??= new ScheduleQuery();
        if (query.Kind is not null && !ScheduleJobKinds.IsValid(query.Kind)) throw ScheduleErrors.Fail("invalid_input", "kind is invalid");
        if (query.State is not null && !ScheduleJobStates.IsValid(query.State)) throw ScheduleErrors.Fail("invalid_input", "state is invalid");
        var limit = query.Limit ?? 50;
        if (limit < 1 || limit > 200) throw ScheduleErrors.Fail("invalid_input", "limit must be 1..200");
        var offset = 0;
        if (!string.IsNullOrEmpty(query.Cursor) && (!int.TryParse(query.Cursor, NumberStyles.None, CultureInfo.InvariantCulture, out offset) || offset < 0)) throw ScheduleErrors.Fail("invalid_input", "cursor is invalid");
        var teamId = TeamId;
        var now = NowMs;
        return await _state.PerformRead(s =>
        {
            if (s is null) return new ScheduleJobPage();
            Normalize(s, teamId, now);
            var filtered = s.Jobs.Where(j => (query.Kind is null || string.Equals(j.Kind, query.Kind, StringComparison.Ordinal)) && (query.State is null || string.Equals(j.State, query.State, StringComparison.Ordinal)))
                .OrderBy(j => j.DueAtMs).ThenBy(j => j.JobId, StringComparer.Ordinal).ToList();
            var items = filtered.Skip(offset).Take(limit).Select(ToView).ToList();
            var hasMore = offset + limit < filtered.Count;
            return new ScheduleJobPage { Items = items, NextCursor = hasMore ? (offset + limit).ToString(CultureInfo.InvariantCulture) : null, HasMore = hasMore };
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<ScheduleStatus> GetStatusAsync(ScheduleActor actor)
    {
        RequireSystem(actor);
        var teamId = TeamId;
        var now = NowMs;
        return await _state.PerformRead(s =>
        {
            if (s is null) return new ScheduleStatus { TeamId = teamId, NowMs = now };
            Normalize(s, teamId, now);
            var pending = s.Jobs.Where(j => j.State == ScheduleJobStates.Pending).ToList();
            var patrol = FindJob(s, ScheduleKeys.PatrolJobId);
            return new ScheduleStatus
            {
                TeamId = teamId,
                NowMs = now,
                JobsTotal = s.Jobs.Count,
                Active = s.Jobs.Count(j => ScheduleJobStates.IsActive(j.State)),
                Pending = pending.Count,
                Leased = s.Jobs.Count(j => j.State == ScheduleJobStates.Leased),
                Fired = s.Jobs.Count(j => j.State == ScheduleJobStates.Fired),
                Cancelled = s.Jobs.Count(j => j.State == ScheduleJobStates.Cancelled),
                DeadLetter = s.Jobs.Count(j => j.State == ScheduleJobStates.DeadLetter),
                NextDueAtMs = pending.Count == 0 ? null : pending.Min(j => j.DueAtMs),
                PatrolRegistered = patrol is not null && ScheduleJobStates.IsActive(patrol.State),
                OutboxCount = s.Outbox.Count,
                OutboxBytes = s.OutboxBytes,
                OutboxGeneration = s.OutboxGeneration,
                UpdatedAtMs = s.UpdatedAtMs,
            };
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync()
    {
        var teamId = TeamId;
        var now = NowMs;
        return await _state.PerformRead(s =>
        {
            var state = s ?? new ScheduleState();
            Normalize(state, teamId, now);
            return SnapshotOf(state);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes)
    {
        var teamId = TeamId;
        var now = NowMs;
        OutboxSourceCommittedSnapshot? snapshot = null;
        var reader = _outboxReader?.Reader;
        if (reader is not null)
        {
            try { snapshot = await _state.PerformRead(s => { var state = s ?? new ScheduleState(); Normalize(state, teamId, now); return SnapshotOf(state); }).ConfigureAwait(true); }
            catch (Exception ex) when (ex is not OutboxContractException) { throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed snapshot reader failed", retryable: true, details: "reader_failed", retryAfterMs: 1000, inner: ex); }
            if (snapshot is null) throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot is rebuilding", retryable: true, details: "snapshot_absent", retryAfterMs: 1000);
        }
        else
        {
            throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot reader is not available", retryable: true, details: "reader_absent", retryAfterMs: 1000);
        }
        if (!string.Equals(snapshot.SourceGrainKey, SourceGrainKey, StringComparison.Ordinal) || !string.Equals(snapshot.StreamId, StreamId, StringComparison.Ordinal))
            throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "committed snapshot source/stream mismatch");
        var batch = OutboxEngine.TakeSlice(snapshot, SourceGrainKey, StreamId, leaseId, maxEvents, maxBytes);
        RememberIssued(batch);
        return batch;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, now);
            s.TeamId = teamId;
            _issuedBatches.TryGetValue(batchId ?? "", out var issued);
            var plan = OutboxEngine.PlanAck(SourceGrainKey, StreamId, s.Outbox, s.OutboxBytes, s.OutboxGeneration, s.LastAckedBatchGeneration, s.RecentAckedBatches, batchId, receipts, payloadHashes, generation, leaseId, issued, now);
            if (!plan.AlreadyAcked)
            {
                s.Outbox.RemoveRange(0, plan.DeleteCount);
                s.OutboxBytes = plan.NewBytes;
                s.OutboxGeneration = plan.NewGeneration;
                s.LastAckedBatchGeneration = plan.NewLastAckedBatchGeneration;
                s.RecentAckedBatches = plan.NewRecentAckedBatches;
                s.UpdatedAtMs = now;
            }
            return plan.Result;
        }).ConfigureAwait(true);
    }

    private OutboxSourceCommittedSnapshot SnapshotOf(ScheduleState state) => new()
    {
        SourceGrainKey = SourceGrainKey,
        StreamId = StreamId,
        Generation = state.OutboxGeneration,
        OutboxBytes = state.OutboxBytes,
        NextLocalSeq = state.NextLocalSeq,
        LastAckedBatchGeneration = state.LastAckedBatchGeneration,
        Entries = state.Outbox.OrderBy(e => e.LocalSeq).Select(OutboxEngine.CopyEnvelope).ToList(),
        RecentAckedBatches = state.RecentAckedBatches.Select(OutboxEngine.CopyAckedBatch).ToList(),
    };

    private void RememberIssued(OutboxBatch batch)
    {
        if (batch.IsEmpty) return;
        _issuedBatches[batch.BatchId] = new IssuedOutboxBatch
        {
            BatchId = batch.BatchId,
            LeaseId = batch.LeaseId,
            Generation = batch.Generation,
            Entries = batch.Entries.Select(e => new AckedOutboxEntry { EventId = e.EventId, LocalSeq = e.LocalSeq, PayloadHash = e.PayloadHash }).ToList(),
        };
        if (_issuedBatches.Count > ScheduleRules.MaxOutboxEvents) _issuedBatches.Remove(_issuedBatches.Keys.First());
    }
}
