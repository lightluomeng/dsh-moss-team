using System.Text.Json;
using Orleans;
using Orleans.Concurrency;
using Orleans.Transactions.Abstractions;

namespace DshMossTeam.Platform;

public interface ISubtreeSagaGrain : IGrainWithStringKey
{
    Task<SubtreeSagaSummary> SubmitAsync(DiscussionActor actor, SubtreeSagaStartRequest request);
    Task<SubtreeSagaSummary> GetAsync(DiscussionActor actor);
    Task<SubtreeSagaSummary> AdvanceAsync(DiscussionActor actor, SubtreeSagaAdvanceRequest request);
    Task<SubtreeSagaSummary> CancelAsync(DiscussionActor actor, string? reason = null);
    Task<SubtreeSagaSummary> ResumeAsync(DiscussionActor actor);
}

public interface ISubtreeSagaIndexGrain : IGrainWithStringKey
{
    Task RegisterAsync(DiscussionActor actor, string sagaKey);
    Task<List<string>> ListAsync(DiscussionActor actor);
}

internal static class SubtreeSagaAuthority
{
    public static void EnsureActor(DiscussionActor? actor)
    {
        if (actor is null || string.IsNullOrWhiteSpace(actor.ActorKind)) throw SubtreeSagaErrors.Fail("saga_forbidden", "actor required");
        var kind = actor.ActorKind.Trim().ToLowerInvariant();
        if (kind is not ("session" or "user" or "system")) throw SubtreeSagaErrors.Fail("saga_forbidden", "invalid actor kind");
        if (kind is "session" or "user" && string.IsNullOrWhiteSpace(actor.SessionId)) throw SubtreeSagaErrors.Fail("saga_forbidden", "actor session required");
        if (kind == "system" && !string.Equals(actor.SessionId, "system", StringComparison.Ordinal)) throw SubtreeSagaErrors.Fail("saga_forbidden", "invalid system actor");
    }
}

[Reentrant]
public sealed class SubtreeSagaGrain : Grain, ISubtreeSagaGrain
{
    private readonly IPersistentState<SubtreeSagaState> _state;
    private readonly IGrainFactory _grains;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private SubtreeSagaState State => _state.State ??= new SubtreeSagaState();
    private string TeamId => SubtreeSagaKeys.ParseTeamId(this.GetPrimaryKeyString());
    private string SagaId => this.GetPrimaryKeyString().Split('/').Last();
    private string IndexKey => SubtreeSagaKeys.IndexKey(TeamId);
    private IBoardGrain Board => _grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(TeamId));
    private static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public SubtreeSagaGrain([PersistentState("subtreeSaga")] IPersistentState<SubtreeSagaState> state, IGrainFactory grains)
    {
        _state = state;
        _grains = grains;
    }

    private async Task<T> MutateAsync<T>(Func<SubtreeSagaState, T> action)
    {
        await _gate.WaitAsync().ConfigureAwait(true);
        try
        {
            var previous = _state.State;
            var working = previous is null ? new SubtreeSagaState() : Clone(previous);
            var result = action(working);
            _state.State = working;
            if (SubtreeSagaTestHooks.TakeFailNextWrite())
            {
                if (previous is not null) _state.State = previous;
                throw new InvalidOperationException("injected saga write failure");
            }
            try { await _state.WriteStateAsync().ConfigureAwait(true); }
            catch
            {
                if (previous is not null) _state.State = previous;
                throw;
            }
            return result;
        }
        finally { _gate.Release(); }
    }

    private static void Normalize(SubtreeSagaState s)
    {
        s.RecentProcessedIds ??= new List<string>();
        s.LastCommittedIds ??= new List<string>();
        s.PendingTaskIds ??= new List<string>();
    }

    private static SubtreeSagaState Clone(SubtreeSagaState s)
    {
        Normalize(s);
        return new SubtreeSagaState
        {
            SagaId = s.SagaId, TeamId = s.TeamId, CommandId = s.CommandId, PayloadHash = s.PayloadHash, Operation = s.Operation, RootTaskId = s.RootTaskId,
            BatchSize = s.BatchSize, Reason = s.Reason, Trigger = s.Trigger, ActorSessionId = s.ActorSessionId, ActorKind = s.ActorKind, ActorMemberId = s.ActorMemberId,
            Phase = s.Phase, Cursor = s.Cursor, ProcessedCount = s.ProcessedCount, RecentProcessedIds = new List<string>(s.RecentProcessedIds), Attempts = s.Attempts,
            ReplanCount = s.ReplanCount, DeadLetterCode = s.DeadLetterCode, DeadLetterReason = s.DeadLetterReason, LastErrorCode = s.LastErrorCode,
            LastBatchCommandId = s.LastBatchCommandId, LastCommittedIds = new List<string>(s.LastCommittedIds), PendingBatchCommandId = s.PendingBatchCommandId,
            PendingTaskIds = new List<string>(s.PendingTaskIds), PendingTreeRev = s.PendingTreeRev, PendingRootNodeRev = s.PendingRootNodeRev,
            LeaseOwner = s.LeaseOwner, LeaseId = s.LeaseId, LeaseUntilMs = s.LeaseUntilMs, Reconciled = s.Reconciled, CreatedAtMs = s.CreatedAtMs,
            UpdatedAtMs = s.UpdatedAtMs, CompletedAtMs = s.CompletedAtMs, NextAttemptAtMs = s.NextAttemptAtMs, LastTreeRev = s.LastTreeRev, LastActiveRemaining = s.LastActiveRemaining,
            CancelRequested = s.CancelRequested,
        };
    }

    private async Task<SubtreeSagaState> ReadAsync()
    {
        await _gate.WaitAsync().ConfigureAwait(true);
        try
        {
            if (_state.State is null || string.IsNullOrEmpty(_state.State.SagaId)) throw SubtreeSagaErrors.Fail("saga_not_found", "saga not found");
            return Clone(_state.State);
        }
        finally { _gate.Release(); }
    }

    public async Task<SubtreeSagaSummary> SubmitAsync(DiscussionActor actor, SubtreeSagaStartRequest request)
    {
        SubtreeSagaAuthority.EnsureActor(actor);
        if (request is null) throw SubtreeSagaErrors.Fail("saga_invalid_request", "request required");
        var commandId = (request.CommandId ?? "").Trim();
        if (commandId.Length == 0 || commandId.Length > 128 || commandId.Any(char.IsControl)) throw SubtreeSagaErrors.Fail("saga_invalid_request", "commandId invalid");
        var operation = (request.Operation ?? "").Trim().ToLowerInvariant();
        if (operation is not ("archive" or "remove")) throw SubtreeSagaErrors.Fail("saga_invalid_request", "operation must be archive or remove");
        var rootTaskId = (request.RootTaskId ?? "").Trim();
        if (rootTaskId.Length == 0 || rootTaskId.Length > 128) throw SubtreeSagaErrors.Fail("saga_invalid_request", "rootTaskId required");
        var batchSize = request.BatchSize ?? BoardTaskBatchLimits.DefaultBatchSize;
        var maxBatch = operation == "archive" ? SubtreeSagaLimits.MaxBatchArchive : SubtreeSagaLimits.MaxBatchRemove;
        if (batchSize < 1 || batchSize > maxBatch) throw SubtreeSagaErrors.Fail("saga_invalid_request", $"batchSize must be 1..{maxBatch}");
        var reason = (request.Reason ?? "").Trim();
        if (reason.Length > 500) throw SubtreeSagaErrors.Fail("saga_invalid_request", "reason too long");
        var trigger = string.IsNullOrWhiteSpace(request.Trigger) ? "system" : request.Trigger.Trim();
        if (trigger is not ("user" or "auto" or "system" or "legacy")) throw SubtreeSagaErrors.Fail("saga_invalid_request", "invalid trigger");
        var actorKind = string.IsNullOrWhiteSpace(actor.ActorKind) ? "system" : actor.ActorKind.Trim().ToLowerInvariant();
        var actorSession = actor.SessionId ?? "";
        var actorMember = request.ActorMemberId;
        var payloadHash = SubtreeSagaKeys.Hash(JsonSerializer.Serialize(new { operation, rootTaskId, batchSize, reason, trigger, actorKind, actorSession, actorMember }));
        var teamId = TeamId;
        var sagaId = SagaId;
        var created = await MutateAsync(s =>
        {
            Normalize(s);
            var now = NowMs;
            if (!string.IsNullOrEmpty(s.SagaId))
            {
                if (!string.Equals(s.PayloadHash, payloadHash, StringComparison.Ordinal)) throw SubtreeSagaErrors.Fail("saga_command_conflict", "commandId already bound to a different saga request");
                return SubtreeSagaMapping.Summary(s, "replayed", replayed: true);
            }
            s.SagaId = sagaId;
            s.TeamId = teamId;
            s.CommandId = commandId;
            s.PayloadHash = payloadHash;
            s.Operation = operation;
            s.RootTaskId = rootTaskId;
            s.BatchSize = batchSize;
            s.Reason = reason;
            s.Trigger = trigger;
            s.ActorSessionId = actorSession;
            s.ActorKind = actorKind;
            s.ActorMemberId = actorMember;
            s.Phase = SubtreeSagaPhases.Pending;
            s.CreatedAtMs = now;
            s.UpdatedAtMs = now;
            return SubtreeSagaMapping.Summary(s, "submitted");
        }).ConfigureAwait(true);
        await _grains.GetGrain<ISubtreeSagaIndexGrain>(IndexKey).RegisterAsync(DiscussionActor.System(), this.GetPrimaryKeyString()).ConfigureAwait(true);
        return created;
    }

    public async Task<SubtreeSagaSummary> GetAsync(DiscussionActor actor)
    {
        SubtreeSagaAuthority.EnsureActor(actor);
        var state = await ReadAsync().ConfigureAwait(true);
        return SubtreeSagaMapping.Summary(state, "status");
    }

    private static bool IsTerminal(string phase) => phase is SubtreeSagaPhases.Completed or SubtreeSagaPhases.Cancelled or SubtreeSagaPhases.Conflict;

    private async Task<(SubtreePageNode? Root, long TreeRev, List<string> Eligible, bool HasMorePages)> PlanAsync(string rootTaskId, int batchSize)
    {
        string? cursor = null;
        var eligible = new List<string>();
        SubtreePageNode? root = null;
        long treeRev = 0;
        for (var pages = 0; pages < 256; pages += 1)
        {
            var page = await Board.GetSubtreePageAsync(new TaskSubtreePageRequest { RootTaskId = rootTaskId, PageSize = 256, Cursor = cursor }).ConfigureAwait(true);
            if (pages == 0) { treeRev = page.TreeRev; root = page.Nodes.FirstOrDefault(n => n.TaskId == rootTaskId); }
            foreach (var node in page.Nodes)
            {
                if (node.Active && !node.Archived && !node.Removed) eligible.Add(node.TaskId);
                if (eligible.Count >= batchSize) return (root, treeRev, eligible.Take(batchSize).ToList(), true);
            }
            if (!page.HasMore || string.IsNullOrEmpty(page.NextCursor)) return (root, treeRev, eligible, false);
            cursor = page.NextCursor;
        }
        return (root, treeRev, eligible.Take(batchSize).ToList(), true);
    }

    public async Task<SubtreeSagaSummary> AdvanceAsync(DiscussionActor actor, SubtreeSagaAdvanceRequest request)
    {
        SubtreeSagaAuthority.EnsureActor(actor);
        request ??= new SubtreeSagaAdvanceRequest();
        var worker = (request.WorkerId ?? "").Trim();
        if (worker.Length == 0 || worker.Length > 128) throw SubtreeSagaErrors.Fail("saga_invalid_request", "workerId required");
        var ttl = request.LeaseTtlMs;
        if (ttl < 1 || ttl > SubtreeSagaLimits.MaxLeaseTtlMs) throw SubtreeSagaErrors.Fail("saga_invalid_request", "invalid lease ttl");
        var now = NowMs;
        var leaseToken = "lease-" + Guid.NewGuid().ToString("N");
        var grant = await MutateAsync(s =>
        {
            Normalize(s);
            if (string.IsNullOrEmpty(s.SagaId)) throw SubtreeSagaErrors.Fail("saga_not_found", "saga not found");
            if (IsTerminal(s.Phase) || s.Phase == SubtreeSagaPhases.DeadLetter) return "NONE";
            if (s.NextAttemptAtMs > now && !request.IgnoreBackoff) return "NONE";
            if (!string.IsNullOrEmpty(s.LeaseOwner) && s.LeaseUntilMs.HasValue && s.LeaseUntilMs.Value > now) return "BUSY";
            if (actor.ActorKind != "system" && !string.Equals(actor.SessionId, s.ActorSessionId, StringComparison.Ordinal) && !string.Equals(s.ActorKind, "system", StringComparison.Ordinal)) return "NONE";
            s.LeaseOwner = worker;
            s.LeaseId = leaseToken;
            s.LeaseUntilMs = now + ttl;
            if (s.Phase is SubtreeSagaPhases.Pending or SubtreeSagaPhases.WaitingRetry) s.Phase = SubtreeSagaPhases.Running;
            s.UpdatedAtMs = now;
            return "OK";
        }).ConfigureAwait(true);
        if (grant == "BUSY") { var snap = await ReadAsync().ConfigureAwait(true); return SubtreeSagaMapping.Summary(snap, "lease_busy", leaseBusy: true); }
        if (grant != "OK") { var snap = await ReadAsync().ConfigureAwait(true); return SubtreeSagaMapping.Summary(snap, "noop"); }
        try
        {
            var snapshot = await ReadAsync().ConfigureAwait(true);
            if (snapshot.PendingBatchCommandId is null)
            {
                var rootId = snapshot.RootTaskId;
                var batchSize = snapshot.BatchSize;
                if (snapshot.Operation == "remove")
                {
                    var check = await Board.PrecheckRemoveReferencesAsync(new TaskRemoveReferenceRequest { RootTaskId = rootId }).ConfigureAwait(true);
                    if (!check.Safe)
                    {
                        var reason = string.Join(",", check.References.Take(8).Select(r => $"{r.ReferrerTaskId}->{r.TargetTaskId}"));
                        return await ApplyFailureAsync(leaseToken, "task_referenced", reason, false, 0).ConfigureAwait(true);
                    }
                }
                var page = await PlanAsync(rootId, batchSize).ConfigureAwait(true);
                if (page.Root is null) return await ApplyFailureAsync(leaseToken, "task_not_found", "root task not found", false, 0).ConfigureAwait(true);
                var root = page.Root;
                var matchingTerminal = snapshot.Operation == "archive" ? root.Archived : root.Removed;
                if (matchingTerminal && page.Eligible.Count == 0)
                    return await ApplyFinalAsync(leaseToken, reconciled: true).ConfigureAwait(true);
                if (snapshot.Operation == "archive" && root.Removed)
                    return await ApplyConflictAsync(leaseToken, "root_removed", "root was externally removed").ConfigureAwait(true);
                if (snapshot.Operation == "remove" && root.Archived)
                    return await ApplyConflictAsync(leaseToken, "root_archived", "root was externally archived").ConfigureAwait(true);
                if (matchingTerminal && page.Eligible.Count > 0 && snapshot.Cursor == 0 && string.IsNullOrEmpty(snapshot.LastBatchCommandId))
                    return await ApplyConflictAsync(leaseToken, "root_terminal_with_active_descendants", "root is terminal but active descendants remain").ConfigureAwait(true);
                if (page.Eligible.Count == 0)
                    return await ApplyFinalAsync(leaseToken, reconciled: false).ConfigureAwait(true);
                if (snapshot.Operation == "remove")
                {
                    var check2 = await Board.PrecheckRemoveReferencesAsync(new TaskRemoveReferenceRequest { RootTaskId = rootId }).ConfigureAwait(true);
                    if (!check2.Safe)
                    {
                        var reason2 = string.Join(",", check2.References.Take(8).Select(r => $"{r.ReferrerTaskId}->{r.TargetTaskId}"));
                        return await ApplyFailureAsync(leaseToken, "task_referenced", reason2, false, 0).ConfigureAwait(true);
                    }
                }
                var planned = await MutateAsync(s =>
                {
                    Normalize(s);
                    if (!string.Equals(s.LeaseId, leaseToken, StringComparison.Ordinal)) return "LOST";
                    s.PendingBatchCommandId = $"{s.SagaId}-b{s.Cursor}";
                    s.PendingTaskIds = new List<string>(page.Eligible);
                    s.PendingTreeRev = page.TreeRev;
                    s.PendingRootNodeRev = root.NodeRev;
                    s.UpdatedAtMs = NowMs;
                    return "OK";
                }).ConfigureAwait(true);
                if (planned != "OK") { var lost = await ReadAsync().ConfigureAwait(true); return SubtreeSagaMapping.Summary(lost, "lease_lost"); }
                snapshot = await ReadAsync().ConfigureAwait(true);
            }
            TaskBatchResult result;
            var hold = SubtreeSagaTestHooks.TakeHold();
            if (hold > 0) await Task.Delay(hold).ConfigureAwait(true);
            try
            {
                if (snapshot.Operation == "archive")
                {
                    result = await Board.ArchiveTaskBatchAsync(new TaskBatchArchiveRequest
                    {
                        CommandId = snapshot.PendingBatchCommandId!, RootTaskId = snapshot.RootTaskId, BatchSize = snapshot.BatchSize,
                        ExpectedTreeRev = snapshot.PendingTreeRev, ExpectedNodeRev = snapshot.PendingRootNodeRev, ExpectedTaskIds = new List<string>(snapshot.PendingTaskIds),
                        Trigger = "system", Reason = string.IsNullOrEmpty(snapshot.Reason) ? null : snapshot.Reason,
                        ActorSessionId = string.IsNullOrEmpty(snapshot.ActorSessionId) ? null : snapshot.ActorSessionId, ActorKind = snapshot.ActorKind, ActorMemberId = snapshot.ActorMemberId,
                    }).ConfigureAwait(true);
                }
                else
                {
                    result = await Board.RemoveTaskBatchAsync(new TaskBatchRemoveRequest
                    {
                        CommandId = snapshot.PendingBatchCommandId!, RootTaskId = snapshot.RootTaskId, BatchSize = snapshot.BatchSize,
                        ExpectedTreeRev = snapshot.PendingTreeRev, ExpectedNodeRev = snapshot.PendingRootNodeRev, ExpectedTaskIds = new List<string>(snapshot.PendingTaskIds),
                        Reason = string.IsNullOrEmpty(snapshot.Reason) ? null : snapshot.Reason,
                        ActorSessionId = string.IsNullOrEmpty(snapshot.ActorSessionId) ? null : snapshot.ActorSessionId, ActorKind = snapshot.ActorKind, ActorMemberId = snapshot.ActorMemberId,
                    }).ConfigureAwait(true);
                }
            }
            catch (Exception ex) when (ex is not SubtreeSagaException)
            {
                var code = ExtractBoardCode(ex) ?? "board_command_failed";
                var retryable = code is "outbox_backpressure" or "directory_unavailable";
                var retryAfter = retryable ? (int)(SubtreeSagaMapping.ExtractRetryAfter(ex.Message) ?? SubtreeSagaLimits.RetryAfterMs) : 0;
                if (code is "tree_rev_conflict" or "rev_conflict")
                {
                    var replan = await MutateAsync(s =>
                    {
                        Normalize(s);
                        if (!string.Equals(s.LeaseId, leaseToken, StringComparison.Ordinal)) return SubtreeSagaMapping.Summary(s, "lease_lost");
                        s.PendingBatchCommandId = null; s.PendingTaskIds = new List<string>(); s.PendingTreeRev = 0; s.PendingRootNodeRev = 0;
                        s.ReplanCount += 1; s.Attempts = 0; s.LastErrorCode = code; s.Phase = SubtreeSagaPhases.Pending; s.NextAttemptAtMs = 0;
                        s.LeaseOwner = null; s.LeaseId = null; s.LeaseUntilMs = null; s.UpdatedAtMs = NowMs;
                        return SubtreeSagaMapping.Summary(s, "replanned");
                    }).ConfigureAwait(true);
                    return replan;
                }
                return await ApplyFailureAsync(leaseToken, code, ex.Message, retryable, retryAfter).ConfigureAwait(true);
            }
            var holdAfter = SubtreeSagaTestHooks.TakeHoldAfterBatch();
            if (holdAfter > 0) await Task.Delay(holdAfter).ConfigureAwait(true);
            return await ApplyResultAsync(leaseToken, result).ConfigureAwait(true);
        }
        catch (Exception ex) when (ex is not SubtreeSagaException)
        {
            var code = ExtractBoardCode(ex) ?? "saga_worker_failed";
            var retryable = code is "outbox_backpressure" or "directory_unavailable";
            return await ApplyFailureAsync(leaseToken, code, ex.Message, retryable, retryable ? SubtreeSagaLimits.RetryAfterMs : 0).ConfigureAwait(true);
        }
    }

    private static string? ExtractBoardCode(Exception ex)
    {
        for (var cur = ex; cur is not null; cur = cur.InnerException)
        {
            var code = BoardTaskErrors.ExtractCode(cur.Message);
            if (!string.IsNullOrEmpty(code)) return code;
            var extracted = BoardTaskErrors.ExtractCode(cur.InnerException?.Message);
            if (!string.IsNullOrEmpty(extracted)) return extracted;
        }
        return null;
    }

    private async Task<SubtreeSagaSummary> ApplyResultAsync(string leaseToken, TaskBatchResult result)
    {
        return await MutateAsync(s =>
        {
            Normalize(s);
            if (!string.Equals(s.LeaseId, leaseToken, StringComparison.Ordinal)) return SubtreeSagaMapping.Summary(s, "lease_lost");
            var now = NowMs;
            s.LastBatchCommandId = result.CommandId;
            s.LastCommittedIds = new List<string>(result.CommittedIds);
            s.LastTreeRev = result.TreeRev;
            s.LastActiveRemaining = result.ActiveRemaining;
            s.LeaseOwner = null; s.LeaseId = null; s.LeaseUntilMs = null; s.UpdatedAtMs = now;
            var cancel = s.CancelRequested || s.Phase == SubtreeSagaPhases.Cancelling;
            if (result.Replanned)
            {
                s.PendingBatchCommandId = null; s.PendingTaskIds = new List<string>(); s.PendingTreeRev = 0; s.PendingRootNodeRev = 0;
                if (cancel)
                {
                    s.Phase = SubtreeSagaPhases.Cancelled; s.CompletedAtMs = now; s.NextAttemptAtMs = 0;
                    return SubtreeSagaMapping.Summary(s, "cancelled_after_batch");
                }
                s.ReplanCount += 1; s.Attempts = 0; s.LastErrorCode = "replanned"; s.Phase = SubtreeSagaPhases.Pending; s.NextAttemptAtMs = 0;
                return SubtreeSagaMapping.Summary(s, "replanned");
            }
            if (result.CommittedIds.Count > 0)
            {
                s.Cursor += result.CommittedIds.Count;
                s.ProcessedCount = s.Cursor;
                foreach (var id in result.CommittedIds)
                {
                    s.RecentProcessedIds.Add(id);
                    if (s.RecentProcessedIds.Count > SubtreeSagaLimits.MaxRecentProcessedIds) s.RecentProcessedIds.RemoveAt(0);
                }
                s.Attempts = 0; s.LastErrorCode = null; s.DeadLetterCode = null; s.DeadLetterReason = null;
                s.PendingBatchCommandId = null; s.PendingTaskIds = new List<string>(); s.PendingTreeRev = 0; s.PendingRootNodeRev = 0;
                if (cancel)
                {
                    s.Phase = SubtreeSagaPhases.Cancelled; s.CompletedAtMs = now; s.NextAttemptAtMs = 0;
                    return SubtreeSagaMapping.Summary(s, "cancelled_after_batch");
                }
                s.Phase = SubtreeSagaPhases.Pending; s.NextAttemptAtMs = 0;
                return SubtreeSagaMapping.Summary(s, "advanced");
            }
            s.PendingBatchCommandId = null; s.PendingTaskIds = new List<string>(); s.PendingTreeRev = 0; s.PendingRootNodeRev = 0;
            if (cancel)
            {
                s.Phase = SubtreeSagaPhases.Cancelled; s.CompletedAtMs = now; s.NextAttemptAtMs = 0;
                return SubtreeSagaMapping.Summary(s, "cancelled_after_batch");
            }
            s.Phase = SubtreeSagaPhases.Pending; s.NextAttemptAtMs = 0;
            s.ReplanCount += 1;
            return SubtreeSagaMapping.Summary(s, "replanned");
        }).ConfigureAwait(true);
    }

    private async Task<SubtreeSagaSummary> ApplyFailureAsync(string leaseToken, string code, string message, bool retryable, int retryAfterMs)
    {
        var text = message.Length > 500 ? message.Substring(0, 500) : message;
        return await MutateAsync(s =>
        {
            Normalize(s);
            if (!string.Equals(s.LeaseId, leaseToken, StringComparison.Ordinal)) return SubtreeSagaMapping.Summary(s, "lease_lost");
            var now = NowMs;
            s.Attempts += 1; s.LastErrorCode = code; s.DeadLetterReason = text; s.UpdatedAtMs = now;
            s.LeaseOwner = null; s.LeaseId = null; s.LeaseUntilMs = null;
            var cancel = s.CancelRequested || s.Phase == SubtreeSagaPhases.Cancelling;
            if (cancel)
            {
                if (retryable)
                {
                    s.Phase = SubtreeSagaPhases.Cancelling;
                    s.NextAttemptAtMs = now + Math.Max(1, retryAfterMs);
                    return SubtreeSagaMapping.Summary(s, "cancel_retry");
                }
                s.PendingBatchCommandId = null; s.PendingTaskIds = new List<string>(); s.PendingTreeRev = 0; s.PendingRootNodeRev = 0;
                s.Phase = SubtreeSagaPhases.Cancelled; s.CompletedAtMs = now; s.NextAttemptAtMs = 0;
                return SubtreeSagaMapping.Summary(s, "cancelled_after_batch");
            }
            if (retryable && s.Attempts < SubtreeSagaLimits.MaxAttempts)
            {
                s.Phase = SubtreeSagaPhases.WaitingRetry;
                s.NextAttemptAtMs = now + Math.Max(1, retryAfterMs);
                return SubtreeSagaMapping.Summary(s, "retry");
            }
            s.Phase = SubtreeSagaPhases.DeadLetter;
            s.DeadLetterCode = code;
            s.DeadLetterReason = text;
            s.NextAttemptAtMs = 0;
            if (!retryable)
            {
                s.PendingBatchCommandId = null; s.PendingTaskIds = new List<string>(); s.PendingTreeRev = 0; s.PendingRootNodeRev = 0;
            }
            return SubtreeSagaMapping.Summary(s, retryable ? "dead_letter" : "failed");
        }).ConfigureAwait(true);
    }

    private async Task<SubtreeSagaSummary> ApplyFinalAsync(string leaseToken, bool reconciled)
    {
        return await MutateAsync(s =>
        {
            Normalize(s);
            if (!string.Equals(s.LeaseId, leaseToken, StringComparison.Ordinal)) return SubtreeSagaMapping.Summary(s, "lease_lost");
            var now = NowMs;
            s.Phase = SubtreeSagaPhases.Completed; s.Reconciled = reconciled; s.CompletedAtMs = now; s.UpdatedAtMs = now;
            s.PendingBatchCommandId = null; s.PendingTaskIds = new List<string>(); s.PendingTreeRev = 0; s.PendingRootNodeRev = 0;
            s.LeaseOwner = null; s.LeaseId = null; s.LeaseUntilMs = null; s.NextAttemptAtMs = 0; s.LastActiveRemaining = 0;
            return SubtreeSagaMapping.Summary(s, reconciled ? "reconciled" : "completed");
        }).ConfigureAwait(true);
    }

    private async Task<SubtreeSagaSummary> ApplyConflictAsync(string leaseToken, string code, string message)
    {
        return await MutateAsync(s =>
        {
            Normalize(s);
            if (!string.Equals(s.LeaseId, leaseToken, StringComparison.Ordinal)) return SubtreeSagaMapping.Summary(s, "lease_lost");
            var now = NowMs;
            s.Phase = SubtreeSagaPhases.Conflict; s.DeadLetterCode = code; s.DeadLetterReason = message; s.LastErrorCode = code;
            s.CompletedAtMs = now; s.UpdatedAtMs = now; s.LeaseOwner = null; s.LeaseId = null; s.LeaseUntilMs = null;
            s.PendingBatchCommandId = null; s.PendingTaskIds = new List<string>(); s.PendingTreeRev = 0; s.PendingRootNodeRev = 0;
            return SubtreeSagaMapping.Summary(s, "conflict");
        }).ConfigureAwait(true);
    }

    public async Task<SubtreeSagaSummary> CancelAsync(DiscussionActor actor, string? reason = null)
    {
        SubtreeSagaAuthority.EnsureActor(actor);
        return await MutateAsync(s =>
        {
            Normalize(s);
            if (string.IsNullOrEmpty(s.SagaId)) throw SubtreeSagaErrors.Fail("saga_not_found", "saga not found");
            if (s.Phase == SubtreeSagaPhases.Completed || s.Phase == SubtreeSagaPhases.Conflict) throw SubtreeSagaErrors.Fail("saga_not_cancellable", "completed/conflict saga cannot be cancelled");
            if (actor.ActorKind != "system" && !string.Equals(actor.SessionId, s.ActorSessionId, StringComparison.Ordinal)) throw SubtreeSagaErrors.Fail("saga_forbidden", "only requester/leader/system may cancel");
            if (s.Phase == SubtreeSagaPhases.Cancelled) return SubtreeSagaMapping.Summary(s, "noop");
            var now = NowMs;
            if (!string.IsNullOrEmpty(s.PendingBatchCommandId))
            {
                s.CancelRequested = true;
                s.Phase = SubtreeSagaPhases.Cancelling;
                if (!string.IsNullOrWhiteSpace(reason)) s.DeadLetterReason = reason.Trim();
                s.UpdatedAtMs = now;
                return SubtreeSagaMapping.Summary(s, "cancel_requested");
            }
            s.Phase = SubtreeSagaPhases.Cancelled; s.CancelRequested = true; s.CompletedAtMs = now; s.UpdatedAtMs = now;
            s.DeadLetterReason = string.IsNullOrWhiteSpace(reason) ? "cancelled" : reason.Trim();
            s.LeaseOwner = null; s.LeaseId = null; s.LeaseUntilMs = null; s.NextAttemptAtMs = 0;
            return SubtreeSagaMapping.Summary(s, "cancelled");
        }).ConfigureAwait(true);
    }

    public async Task<SubtreeSagaSummary> ResumeAsync(DiscussionActor actor)
    {
        SubtreeSagaAuthority.EnsureActor(actor);
        return await MutateAsync(s =>
        {
            Normalize(s);
            if (string.IsNullOrEmpty(s.SagaId)) throw SubtreeSagaErrors.Fail("saga_not_found", "saga not found");
            if (s.Phase != SubtreeSagaPhases.DeadLetter) throw SubtreeSagaErrors.Fail("saga_not_resumable", "only dead_letter saga can be resumed");
            if (actor.ActorKind != "system" && !string.Equals(actor.SessionId, s.ActorSessionId, StringComparison.Ordinal)) throw SubtreeSagaErrors.Fail("saga_forbidden", "only requester/leader/system may resume");
            var now = NowMs;
            s.Phase = SubtreeSagaPhases.Pending;
            s.Attempts = 0; s.NextAttemptAtMs = 0; s.DeadLetterCode = null; s.DeadLetterReason = null; s.LastErrorCode = null;
            s.LeaseOwner = null; s.LeaseId = null; s.LeaseUntilMs = null; s.UpdatedAtMs = now;
            return SubtreeSagaMapping.Summary(s, "resumed");
        }).ConfigureAwait(true);
    }
}

public sealed class SubtreeSagaIndexGrain : Grain, ISubtreeSagaIndexGrain
{
    private readonly IPersistentState<SubtreeSagaIndexState> _state;
    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private SubtreeSagaIndexState State => _state.State ??= new SubtreeSagaIndexState();
    public SubtreeSagaIndexGrain([PersistentState("subtreeSagaIndex")] IPersistentState<SubtreeSagaIndexState> state) { _state = state; }
    public async Task RegisterAsync(DiscussionActor actor, string sagaKey)
    {
        SubtreeSagaAuthority.EnsureActor(actor);
        var teamId = TeamId;
        var s = State;
        s.TeamId = teamId;
        s.SagaKeys ??= new List<string>();
        if (!s.SagaKeys.Contains(sagaKey, StringComparer.Ordinal)) s.SagaKeys.Add(sagaKey);
        await _state.WriteStateAsync().ConfigureAwait(true);
    }
    public async Task<List<string>> ListAsync(DiscussionActor actor)
    {
        SubtreeSagaAuthority.EnsureActor(actor);
        var keys = State.SagaKeys;
        return await Task.FromResult(keys is null ? new List<string>() : new List<string>(keys)).ConfigureAwait(true);
    }
}
