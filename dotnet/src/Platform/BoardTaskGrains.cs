using System.Runtime.ExceptionServices;
using Orleans;
using Orleans.Runtime;
using Orleans.Transactions.Abstractions;

namespace DshMossTeam.Platform;

public static class TaskDelayedScheduleTestHooks
{
    public static Action<string>? AfterScheduleSync { get; set; }

    public static void Reset() { AfterScheduleSync = null; }
}

public interface IBoardStateGrain : IGrainWithStringKey
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskCreateResult> CreateTaskAsync(TaskCreateRequest request, string expectedTaskId);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<MoveTaskResult> MoveTaskAsync(MoveTaskRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TreeSkeletonResult> GetTreeSkeletonAsync(TreeQuery query);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<BoardProjectionResult> ApplyTaskProjectionAsync(TaskProjectionUpdate request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<BoardState> GetBoardAsync();
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<string> PreviewCreateTaskIdAsync(string? parentId);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskBatchResult> ArchiveTaskBatchAsync(TaskBatchArchiveRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskBatchResult> RemoveTaskBatchAsync(TaskBatchRemoveRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskSubtreePageResult> GetSubtreePageAsync(TaskSubtreePageRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskRemoveReferenceResult> PrecheckRemoveReferencesAsync(TaskRemoveReferenceRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<BoardLifecycleResult> RemoveTaskAsync(TaskRemoveRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<BoardLifecycleResult> ArchiveTaskAsync(TaskArchiveRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<BoardLifecycleResult> RestoreTaskAsync(TaskRestoreRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<BoardLifecycleResult> PurgeTaskAsync(TaskPurgeRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<BoardLifecycleResult> BoardInitAsync(BoardInitRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<BoardLifecycleResult> BoardMaintainAsync(BoardMaintainRequest request);
}

public interface ITaskStateGrain : IGrainWithStringKey
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskState> InitializeAsync(string title);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskState> RenameAsync(string title);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskState> GetAsync();
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskState> InitializeCreatedAsync(TaskInitializeRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskCardProjectionState> GetCardAsync();
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskUpdateResult> UpdateTaskFieldsAsync(TaskFieldPatchRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> ChangeTaskAsync(TaskFieldPatchRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> StartTaskAsync(TaskStartRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> ProgressTaskAsync(TaskProgressRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> SubmitTaskAsync(TaskSubmitRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> CompleteTaskAsync(TaskSubmitRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> AcceptTaskAsync(TaskAcceptRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> ReopenTaskAsync(TaskReopenRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> StageToTaskAsync(TaskStageToRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> ArrangeTaskAsync(TaskArrangeRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> MarkArchivedAsync(string commandId, string trigger, string? reason, bool restore, long nowMs);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TaskLifecycleResult> MarkRemovedAsync(string commandId, string? reason, bool restore, long nowMs);
}

public sealed class BoardStateGrain : Grain, IBoardStateGrain
{
    private readonly ITransactionalState<BoardState> _state;
    private readonly IGrainFactory _grains;
    private readonly OutboxCommittedReaderRegistry _outboxReader;
    private readonly Dictionary<string, IssuedOutboxBatch> _issuedBatches = new(StringComparer.Ordinal);

    public BoardStateGrain([TransactionalState("board")] ITransactionalState<BoardState> state, IGrainFactory grains, OutboxCommittedReaderRegistry outboxReader)
    {
        _state = state;
        _grains = grains;
        _outboxReader = outboxReader;
    }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private string SourceGrainKey => TeamKeys.BoardKey(TeamId);
    private const string StreamId = "board";
    private static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static CommandResultState? CachedResult(BoardState state, string commandId, string payloadHash)
    {
        if (state.CommandResults is null || !state.CommandResults.TryGetValue(commandId, out var existing)) return null;
        if (!string.Equals(existing.PayloadHash, payloadHash, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("idempotency_conflict", $"commandId '{commandId}' was used with a different payload");
        return existing;
    }

    private static TaskCreateResult ToCreateResult(CommandResultState cached) => new()
    {
        TaskId = cached.TaskId ?? "", ParentId = cached.ParentId, TaskRev = cached.TaskRev, TreeRev = cached.TreeRev, SiblingRank = cached.SiblingRank,
        Status = cached.Status ?? "todo", Replayed = true,
    };

    private static MoveTaskResult ToMoveResult(CommandResultState cached) => new()
    {
        TaskId = cached.TaskId ?? "", ParentId = cached.ParentId, SiblingRank = cached.SiblingRank, TreeRev = cached.TreeRev, Replayed = true,
    };

    private async Task<OutboxSourceCommittedSnapshot> GetCommittedSnapshotAsync()
    {
        var reader = _outboxReader.Reader;
        if (reader is null) throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot reader is not available", retryable: true, details: "reader_absent", retryAfterMs: 1000);
        var state = await _state.PerformRead(s => { var copy = BoardStateOps.Copy(s); BoardStateOps.Normalize(copy, TeamId, NowMs); return copy; }).ConfigureAwait(true);
        return new OutboxSourceCommittedSnapshot
        {
            SourceGrainKey = SourceGrainKey, StreamId = StreamId, Generation = state.OutboxGeneration, OutboxBytes = state.OutboxBytes,
            NextLocalSeq = state.NextLocalSeq, LastAckedBatchGeneration = state.LastAckedBatchGeneration,
            Entries = state.Outbox.Select(OutboxEngine.CopyEnvelope).ToList(), RecentAckedBatches = state.RecentAckedBatches.Select(OutboxEngine.CopyAckedBatch).ToList(),
        };
    }

    private void RememberIssuedBatch(OutboxBatch batch)
    {
        if (batch.IsEmpty) return;
        _issuedBatches[batch.BatchId] = new IssuedOutboxBatch
        {
            BatchId = batch.BatchId, LeaseId = batch.LeaseId, Generation = batch.Generation,
            Entries = batch.Entries.Select(e => new AckedOutboxEntry { EventId = e.EventId, LocalSeq = e.LocalSeq, PayloadHash = e.PayloadHash }).ToList(),
        };
        while (_issuedBatches.Count > BoardTaskOutboxLimits.MaxRecentAckedBatches)
        {
            var oldest = _issuedBatches.Keys.First();
            if (oldest == batch.BatchId) break;
            _issuedBatches.Remove(oldest);
        }
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes)
    {
        OutboxEngine.ValidateTakeArguments(leaseId, maxEvents, maxBytes);
        var snapshot = await GetCommittedSnapshotAsync().ConfigureAwait(true);
        var batch = OutboxEngine.TakeSlice(snapshot, SourceGrainKey, StreamId, leaseId, maxEvents, maxBytes);
        RememberIssuedBatch(batch);
        return batch;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null)
    {
        OutboxAckPlan? plan = null;
        await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            BoardStateOps.Normalize(s, TeamId, now);
            IssuedOutboxBatch? issued = null;
            if (!string.IsNullOrEmpty(batchId)) _issuedBatches.TryGetValue(batchId, out issued);
            plan = OutboxEngine.PlanAck(SourceGrainKey, StreamId, s.Outbox, s.OutboxBytes, s.OutboxGeneration, s.LastAckedBatchGeneration, s.RecentAckedBatches, batchId, receipts, payloadHashes, generation, leaseId, issued, now);
            if (!plan.AlreadyAcked && plan.DeleteCount > 0)
            {
                s.Outbox.RemoveRange(0, plan.DeleteCount);
                s.OutboxBytes = plan.NewBytes;
                s.OutboxGeneration = plan.NewGeneration;
                s.LastAckedBatchGeneration = plan.NewLastAckedBatchGeneration;
                s.RecentAckedBatches = plan.NewRecentAckedBatches;
                s.UpdatedAtMs = now;
            }
            return s;
        }).ConfigureAwait(true);
        if (!string.IsNullOrEmpty(batchId)) _issuedBatches.Remove(batchId);
        return plan?.Result ?? throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "ack produced no plan");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskCreateResult> CreateTaskAsync(TaskCreateRequest request, string expectedTaskId)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var teamId = TeamId;
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        var actor = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var payloadHash = BoardTaskHash.Create(request);
        if (string.IsNullOrWhiteSpace(expectedTaskId)) throw BoardTaskErrors.Fail("create_expected_missing", "expectedTaskId is required");
        var cached = await _state.PerformRead(s => CachedResult(s, commandId, payloadHash)).ConfigureAwait(true);
        if (cached is not null) return ToCreateResult(cached);
        var nowPreview = NowMs;
        var parentIdPreview = BoardTaskValidation.NormalizeParentId(request.ParentId);
        var predictedSpec = BoardTaskValidation.ResolveCreate(expectedTaskId, parentIdPreview, request, nowPreview);
        var predictedDraft = BoardTaskEventPayloads.TaskCreated(predictedSpec, 0);
        OutboxEngine.PlanAppend(Array.Empty<OutboxEnvelope>(), 0, 1, 0, BoardTaskOutboxLimits.DefaultMaxEvents, BoardTaskOutboxLimits.DefaultMaxBytes, TeamKeys.TaskKey(teamId, expectedTaskId), $"task:{expectedTaskId}", new[] { predictedDraft }, actor.SessionId, actor.Kind, actor.MemberId, nowPreview, commandId);

        TaskCreateResult? result = null;
        await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            BoardStateOps.Normalize(s, teamId, now);
            var cachedNow = CachedResult(s, commandId, payloadHash);
            if (cachedNow is not null) { result = ToCreateResult(cachedNow); return s; }
            var parentId = BoardTaskValidation.NormalizeParentId(request.ParentId);
            BoardNode? parentNode = null;
            if (parentId is not null)
            {
                if (!s.Nodes.TryGetValue(parentId, out parentNode)) throw BoardTaskErrors.Fail("parent_not_found", $"parent task '{parentId}' not found");
                if (parentNode.RemovedMarker) throw BoardTaskErrors.Fail("parent_removed", $"parent task '{parentId}' is removed");
                if (parentNode.ArchivedMarker) throw BoardTaskErrors.Fail("parent_archived", $"parent task '{parentId}' is archived");
                if (!TaskFlowCatalog.IsContainerKind(parentNode.Kind)) throw BoardTaskErrors.Fail("parent_not_container", $"parent task '{parentId}' kind '{parentNode.Kind}' is not a container");
            }
            if (request.ExpectedTreeRev.HasValue && request.ExpectedTreeRev.Value != s.TreeRev) throw BoardTaskErrors.Fail("tree_rev_conflict", $"expected treeRev {request.ExpectedTreeRev.Value}, current {s.TreeRev}");
            long seq;
            string taskId;
            if (parentId is null)
            {
                seq = Math.Max(s.RootIdSeq, s.IdSeq.TryGetValue("/", out var currentRoot) ? currentRoot : 0) + 1;
                taskId = $"m{seq}";
                if (s.Nodes.ContainsKey(taskId)) throw BoardTaskErrors.Fail("task_id_conflict", $"task id '{taskId}' already exists");
            }
            else
            {
                seq = (s.IdSeq.TryGetValue(parentId, out var current) ? current : 0) + 1;
                taskId = $"{parentId}.{seq}";
                if (s.Nodes.ContainsKey(taskId)) throw BoardTaskErrors.Fail("task_id_conflict", $"task id '{taskId}' already exists");
            }
            if (!string.Equals(taskId, expectedTaskId, StringComparison.Ordinal))
                throw BoardTaskErrors.Fail("create_id_conflict", $"retryable=true;retryAfterMs=0;expected={expectedTaskId};actual={taskId}");
            var spec = BoardTaskValidation.ResolveCreate(taskId, parentId, request, now);
            if (request.BeforeId is not null && request.AfterId is not null) throw BoardTaskErrors.Fail("invalid_order", "beforeId and afterId cannot both be specified");
            var beforeId = string.IsNullOrWhiteSpace(request.BeforeId) ? null : BoardTaskValidation.ValidateTaskId(request.BeforeId);
            var afterId = string.IsNullOrWhiteSpace(request.AfterId) ? null : BoardTaskValidation.ValidateTaskId(request.AfterId);
            var siblings = BoardStateOps.GetSiblingList(s, parentId);
            int insertIndex;
            if (beforeId is not null)
            {
                insertIndex = siblings.IndexOf(beforeId);
                if (insertIndex < 0) throw BoardTaskErrors.Fail("invalid_order", $"beforeId '{beforeId}' is not a sibling under the target parent");
            }
            else if (afterId is not null)
            {
                var index = siblings.IndexOf(afterId);
                if (index < 0) throw BoardTaskErrors.Fail("invalid_order", $"afterId '{afterId}' is not a sibling under the target parent");
                insertIndex = index + 1;
            }
            else insertIndex = siblings.Count;
            if (parentId is null)
            {
                s.RootIdSeq = seq;
                s.IdSeq["/"] = seq;
            }
            else s.IdSeq[parentId] = seq;
            var rootId = parentId is null ? taskId : (!string.IsNullOrEmpty(parentNode!.RootId) ? parentNode.RootId : parentId);
            var node = new BoardNode
            {
                TaskId = taskId, ParentId = parentId, SiblingRank = insertIndex, RootId = rootId,
                TitleShort = BoardTaskValidation.Truncate(spec.Title, 120, 480), Kind = spec.Kind, Weight = spec.Weight, StatusShort = spec.Status,
                StageShort = spec.Stage, FlowShort = spec.Flow, Agent = spec.Agent, Blocked = spec.Blocked, TaskRev = 1, UpdatedAtMs = now,
            };
            siblings.Insert(insertIndex, taskId);
            s.Nodes[taskId] = node;
            s.ChildrenOrder[taskId] = new List<string>();
            BoardStateOps.ReindexSiblings(s, siblings);
            s.TreeRev = Math.Max(1, s.TreeRev + 1);
            s.UpdatedAtMs = now;
            BoardStateOps.RefreshDerivedAfterMutation(s, parentId, parentId, now);
            BoardStateOps.AddCommandResult(s.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = "create", PayloadHash = payloadHash, ResultCode = "ok", TaskId = taskId, ParentId = parentId,
                TaskRev = 1, TreeRev = s.TreeRev, SiblingRank = insertIndex, Status = spec.Status, AtMs = now,
            });
            result = new TaskCreateResult { TaskId = taskId, ParentId = parentId, TaskRev = 1, TreeRev = s.TreeRev, SiblingRank = insertIndex, Status = spec.Status, Replayed = false };
            return s;
        }).ConfigureAwait(true);
        if (result is null) throw BoardTaskErrors.Fail("create_failed", "create command produced no result");
        if (result.Replayed) return result;
        if (!string.Equals(result.TaskId, expectedTaskId, StringComparison.Ordinal))
            throw BoardTaskErrors.Fail("create_id_conflict", $"retryable=true;retryAfterMs=0;expected={expectedTaskId};actual={result.TaskId}");
        var init = new TaskInitializeRequest
        {
            TaskId = result.TaskId, ParentId = result.ParentId, CommandId = commandId, Title = request.Title, Brief = request.Brief, Detail = request.Detail, DetailRef = request.DetailRef,
            Kind = request.Kind, Weight = request.Weight, Flow = request.Flow, Stage = request.Stage, FlowSource = request.FlowSource, Agent = request.Agent,
            OwnerMemberId = request.OwnerMemberId, OwnerSessionId = request.OwnerSessionId, Blocked = request.Blocked, BlockReason = request.BlockReason, BlockedBy = request.BlockedBy,
            WaitFor = request.WaitFor, PreTask = request.PreTask, DelayedUntilMs = request.DelayedUntilMs, Mailbox = request.Mailbox, Refs = request.Refs, Status = request.Status,
            ActorSessionId = actor.SessionId, ActorKind = actor.Kind, ActorMemberId = actor.MemberId, Order = result.SiblingRank,
        };
        var taskGrain = _grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey(teamId, result.TaskId));
        await taskGrain.InitializeCreatedAsync(init).ConfigureAwait(true);
        return result;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<MoveTaskResult> MoveTaskAsync(MoveTaskRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var teamId = TeamId;
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        var actor = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var payloadHash = BoardTaskHash.Move(request);
        var cached = await _state.PerformRead(s => CachedResult(s, commandId, payloadHash)).ConfigureAwait(true);
        if (cached is not null) return ToMoveResult(cached);
        MoveTaskResult? result = null;
        await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            BoardStateOps.Normalize(s, teamId, now);
            var cachedNow = CachedResult(s, commandId, payloadHash);
            if (cachedNow is not null) { result = ToMoveResult(cachedNow); return s; }
            if (request.ExpectedTreeRev.HasValue && request.ExpectedTreeRev.Value != s.TreeRev) throw BoardTaskErrors.Fail("tree_rev_conflict", $"expected treeRev {request.ExpectedTreeRev.Value}, current {s.TreeRev}");
            var taskId = BoardTaskValidation.ValidateTaskId(request.TaskId);
            if (!s.Nodes.TryGetValue(taskId, out var node)) throw BoardTaskErrors.Fail("task_not_found", $"task '{taskId}' not found");
            if (node.RemovedMarker) throw BoardTaskErrors.Fail("task_removed", $"task '{taskId}' is removed");
            if (node.ArchivedMarker) throw BoardTaskErrors.Fail("task_archived", $"task '{taskId}' is archived");
            var newParentId = BoardTaskValidation.NormalizeParentId(request.ParentId);
            if (newParentId is not null)
            {
                if (newParentId == taskId) throw BoardTaskErrors.Fail("cycle_detected", "a task cannot be its own parent");
                if (!s.Nodes.TryGetValue(newParentId, out var newParent)) throw BoardTaskErrors.Fail("parent_not_found", $"parent task '{newParentId}' not found");
                if (newParent.RemovedMarker) throw BoardTaskErrors.Fail("parent_removed", $"parent task '{newParentId}' is removed");
                if (newParent.ArchivedMarker) throw BoardTaskErrors.Fail("parent_archived", $"parent task '{newParentId}' is archived");
                if (!TaskFlowCatalog.IsContainerKind(newParent.Kind)) throw BoardTaskErrors.Fail("parent_not_container", $"parent task '{newParentId}' kind '{newParent.Kind}' is not a container");
                var cursor = newParent;
                var guard = 0;
                while (cursor is not null)
                {
                    if (cursor.TaskId == taskId) throw BoardTaskErrors.Fail("cycle_detected", "move would create a cycle");
                    if (++guard > 100000) throw BoardTaskErrors.Fail("cycle_detected", "parent chain is cyclic");
                    cursor = cursor.ParentId is not null && s.Nodes.TryGetValue(cursor.ParentId, out var parentOfCursor) ? parentOfCursor : null;
                }
            }
            var orderSpecs = (string.IsNullOrWhiteSpace(request.BeforeId) ? 0 : 1) + (string.IsNullOrWhiteSpace(request.AfterId) ? 0 : 1) + (request.Index.HasValue ? 1 : 0);
            if (orderSpecs > 1) throw BoardTaskErrors.Fail("invalid_order", "only one of beforeId, afterId, index may be specified");
            var beforeId = string.IsNullOrWhiteSpace(request.BeforeId) ? null : BoardTaskValidation.ValidateTaskId(request.BeforeId);
            var afterId = string.IsNullOrWhiteSpace(request.AfterId) ? null : BoardTaskValidation.ValidateTaskId(request.AfterId);
            if (beforeId is not null && beforeId == taskId) throw BoardTaskErrors.Fail("invalid_order", "beforeId cannot be the moved task");
            if (afterId is not null && afterId == taskId) throw BoardTaskErrors.Fail("invalid_order", "afterId cannot be the moved task");
            var oldParent = node.ParentId;
            List<string> oldList;
            if (oldParent is null) oldList = s.RootIds;
            else if (!s.ChildrenOrder.TryGetValue(oldParent, out oldList!)) throw BoardTaskErrors.Fail("invalid_tree_state", $"parent '{oldParent}' is missing child order");
            var oldIndex = oldList.IndexOf(taskId);
            if (oldIndex < 0) throw BoardTaskErrors.Fail("invalid_tree_state", $"task '{taskId}' is missing from its parent's child order");
            List<string> newList;
            var newListExists = true;
            if (newParentId is null) newList = s.RootIds;
            else if (!s.ChildrenOrder.TryGetValue(newParentId, out newList!)) { newList = new List<string>(); newListExists = false; }
            var tempNew = new List<string>(newList);
            tempNew.Remove(taskId);
            int insertIndex;
            if (beforeId is not null)
            {
                insertIndex = tempNew.IndexOf(beforeId);
                if (insertIndex < 0) throw BoardTaskErrors.Fail("invalid_order", $"beforeId '{beforeId}' is not a sibling under the target parent");
            }
            else if (afterId is not null)
            {
                var index = tempNew.IndexOf(afterId);
                if (index < 0) throw BoardTaskErrors.Fail("invalid_order", $"afterId '{afterId}' is not a sibling under the target parent");
                insertIndex = index + 1;
            }
            else if (request.Index.HasValue)
            {
                if (request.Index.Value < 0 || request.Index.Value > tempNew.Count) throw BoardTaskErrors.Fail("invalid_order", $"index {request.Index.Value} is out of range 0..{tempNew.Count}");
                insertIndex = request.Index.Value;
            }
            else insertIndex = tempNew.Count;
            var changed = oldParent != newParentId || oldIndex != insertIndex;
            PlannedOutboxAppend? plan = null;
            if (changed)
            {
                var draft = BoardTaskEventPayloads.MoveEvent(oldParent != newParentId, taskId, newParentId, oldParent, insertIndex, oldIndex);
                plan = OutboxEngine.PlanAppend(s.Outbox, s.OutboxBytes, s.NextLocalSeq, s.OutboxGeneration, s.OutboxMaxEvents, s.OutboxMaxBytes, SourceGrainKey, StreamId, new[] { draft }, actor.SessionId, actor.Kind, actor.MemberId, now, commandId);
            }
            if (newParentId is not null && !newListExists) s.ChildrenOrder[newParentId] = newList;
            oldList.Remove(taskId);
            if (!ReferenceEquals(oldList, newList)) newList.Remove(taskId);
            newList.Insert(insertIndex, taskId);
            node.ParentId = newParentId;
            node.SiblingRank = insertIndex;
            var rootId = newParentId is null ? taskId : (s.Nodes.TryGetValue(newParentId, out var targetParent) && !string.IsNullOrEmpty(targetParent.RootId) ? targetParent.RootId : newParentId);
            BoardStateOps.UpdateSubtreeRoot(s, taskId, rootId);
            BoardStateOps.ReindexSiblings(s, oldList);
            if (!ReferenceEquals(oldList, newList)) BoardStateOps.ReindexSiblings(s, newList);
            node.UpdatedAtMs = now;
            s.UpdatedAtMs = now;
            if (changed)
            {
                s.TreeRev = Math.Max(1, s.TreeRev + 1);
                if (plan is not null && plan.Events.Count > 0)
                {
                    s.Outbox.AddRange(plan.Events);
                    s.NextLocalSeq = plan.NextLocalSeq;
                    s.OutboxBytes = plan.NewBytes;
                    s.OutboxGeneration = plan.NewGeneration;
                }
            }
            BoardStateOps.RefreshDerivedAfterMutation(s, oldParent, newParentId, now);
            BoardStateOps.AddCommandResult(s.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = "move", PayloadHash = payloadHash, ResultCode = "ok", TaskId = taskId, ParentId = newParentId,
                TaskRev = node.TaskRev, TreeRev = s.TreeRev, SiblingRank = insertIndex, Status = node.StatusShort, AtMs = now,
            });
            result = new MoveTaskResult { TaskId = taskId, ParentId = newParentId, SiblingRank = insertIndex, TreeRev = s.TreeRev, Replayed = false };
            return s;
        }).ConfigureAwait(true);
        return result ?? throw BoardTaskErrors.Fail("move_failed", "move command produced no result");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TreeSkeletonResult> GetTreeSkeletonAsync(TreeQuery query) =>
        await _state.PerformRead(s => BoardTaskQueries.BuildTreeSkeleton(s, query ?? new TreeQuery())).ConfigureAwait(true);

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<BoardProjectionResult> ApplyTaskProjectionAsync(TaskProjectionUpdate request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var teamId = TeamId;
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        var payloadHash = BoardTaskHash.Projection(request);
        var cached = await _state.PerformRead(s => CachedResult(s, commandId, payloadHash)).ConfigureAwait(true);
        if (cached is not null) return new BoardProjectionResult { TaskId = cached.TaskId ?? "", TreeRev = cached.TreeRev, Replayed = true };
        BoardProjectionResult? result = null;
        await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            BoardStateOps.Normalize(s, teamId, now);
            var cachedNow = CachedResult(s, commandId, payloadHash);
            if (cachedNow is not null) { result = new BoardProjectionResult { TaskId = cachedNow.TaskId ?? "", TreeRev = cachedNow.TreeRev, Replayed = true }; return s; }
            if (request.ExpectedTreeRev.HasValue && request.ExpectedTreeRev.Value != s.TreeRev) throw BoardTaskErrors.Fail("tree_rev_conflict", $"expected treeRev {request.ExpectedTreeRev.Value}, current {s.TreeRev}");
            var taskId = BoardTaskValidation.ValidateTaskId(request.TaskId);
            if (!s.Nodes.TryGetValue(taskId, out var node)) throw BoardTaskErrors.Fail("task_not_found", $"task '{taskId}' not found");
            if (node.RemovedMarker) throw BoardTaskErrors.Fail("task_removed", $"task '{taskId}' is removed");
            if (request.TaskRev.HasValue && request.TaskRev.Value < node.TaskRev) throw BoardTaskErrors.Fail("rev_conflict", $"projection taskRev {request.TaskRev.Value} is older than current {node.TaskRev}");
            var changed = new List<string>();
            var next = BoardStateOps.CopyNode(node);
            if (request.TitleShort is not null)
            {
                var title = BoardTaskValidation.Truncate(BoardTaskValidation.ValidateTitle(request.TitleShort), 120, 480);
                if (!string.Equals(title, next.TitleShort, StringComparison.Ordinal)) { next.TitleShort = title; changed.Add("titleShort"); }
            }
            if (request.StatusShort is not null)
            {
                var status = BoardTaskValidation.ValidateStatus(request.StatusShort, node.StatusShort);
                if (!string.Equals(status, next.StatusShort, StringComparison.Ordinal)) { next.StatusShort = status; changed.Add("statusShort"); }
            }
            if (request.StageShort is not null)
            {
                var stage = BoardTaskValidation.ValidateText(request.StageShort, 64, 256, false, "invalid_stage", "stageShort");
                if (!string.Equals(stage, next.StageShort, StringComparison.Ordinal)) { next.StageShort = stage; changed.Add("stageShort"); }
            }
            if (request.FlowShort is not null)
            {
                var flow = BoardTaskValidation.ValidateText(request.FlowShort, 32, 128, false, "invalid_flow", "flowShort");
                if (!string.Equals(flow, next.FlowShort, StringComparison.Ordinal)) { next.FlowShort = flow; changed.Add("flowShort"); }
            }
            if (request.Agent is not null)
            {
                var agent = BoardTaskValidation.ValidateOptionalLine(request.Agent, 64, "invalid_agent", "agent");
                if (!string.Equals(agent, next.Agent, StringComparison.Ordinal)) { next.Agent = agent; changed.Add("agent"); }
            }
            if (request.Weight.HasValue)
            {
                var weight = BoardTaskValidation.ValidateWeight(request.Weight.Value);
                if (weight != next.Weight) { next.Weight = weight; changed.Add("weight"); }
            }
            if (request.Blocked.HasValue && request.Blocked.Value != next.Blocked) { next.Blocked = request.Blocked.Value; changed.Add("blocked"); }
            if (request.TaskRev.HasValue && request.TaskRev.Value != next.TaskRev) { next.TaskRev = request.TaskRev.Value; changed.Add("taskRev"); }
            if (changed.Count > 0)
            {
                next.UpdatedAtMs = now;
                node.TitleShort = next.TitleShort; node.StatusShort = next.StatusShort; node.StageShort = next.StageShort; node.FlowShort = next.FlowShort;
                node.Agent = next.Agent; node.Weight = next.Weight; node.Blocked = next.Blocked; node.TaskRev = next.TaskRev; node.UpdatedAtMs = now;
                s.TreeRev = Math.Max(1, s.TreeRev + 1);
                s.UpdatedAtMs = now;
                BoardStateOps.RefreshDerivedAfterMutation(s, node.ParentId, node.ParentId, now);
            }
            BoardStateOps.AddCommandResult(s.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = "projection", PayloadHash = payloadHash, ResultCode = "ok", TaskId = taskId, ParentId = node.ParentId,
                TaskRev = node.TaskRev, TreeRev = s.TreeRev, SiblingRank = node.SiblingRank, Status = node.StatusShort, AtMs = now,
            });
            result = new BoardProjectionResult { TaskId = taskId, TreeRev = s.TreeRev, Replayed = false };
            return s;
        }).ConfigureAwait(true);
        return result ?? throw BoardTaskErrors.Fail("projection_failed", "projection command produced no result");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<BoardState> GetBoardAsync() => await _state.PerformRead(s =>
    {
        var now = NowMs;
        var copy = BoardStateOps.Copy(s);
        BoardStateOps.Normalize(copy, TeamId, now);
        return copy;
    }).ConfigureAwait(true);

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<string> PreviewCreateTaskIdAsync(string? parentId)
    {
        var normalizedParent = BoardTaskValidation.NormalizeParentId(parentId);
        return await _state.PerformRead(s =>
        {
            if (normalizedParent is null)
            {
                var rootSeq = s.IdSeq is not null && s.IdSeq.TryGetValue("/", out var stored) ? stored : 0;
                return $"m{Math.Max(s.RootIdSeq, rootSeq) + 1}";
            }
            var childSeq = s.IdSeq is not null && s.IdSeq.TryGetValue(normalizedParent, out var current) ? current : 0;
            return $"{normalizedParent}.{childSeq + 1}";
        }).ConfigureAwait(true);
    }

    private static List<string> SubtreeIds(BoardState state, string rootTaskId)
    {
        var result = new List<string>();
        var queue = new Queue<string>();
        queue.Enqueue(rootTaskId);
        while (queue.Count > 0)
        {
            var id = queue.Dequeue();
            if (!state.Nodes.ContainsKey(id) || result.Contains(id)) continue;
            result.Add(id);
            if (state.ChildrenOrder.TryGetValue(id, out var children))
                foreach (var child in children) if (state.Nodes.ContainsKey(child)) queue.Enqueue(child);
        }
        return result;
    }

    private static string DerivedCommandId(string commandId, string op, string taskId) => $"{op}-{OutboxCanonicalizer.Sha256Hex(commandId + "|" + op + "|" + taskId).Substring(0, 60)}";

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<BoardLifecycleResult> RemoveTaskAsync(TaskRemoveRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var teamId = TeamId;
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        var actor = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var payloadHash = TaskLifecycleHash.Compute(request);
        BoardLifecycleResult? result = null;
        long now = NowMs;
        await _state.PerformUpdate(s =>
        {
            now = NowMs;
            BoardStateOps.Normalize(s, teamId, now);
            var cached = CachedResult(s, commandId, payloadHash);
            if (cached is not null) { result = new BoardLifecycleResult { Operation = "remove", TaskId = cached.TaskId ?? "", TreeRev = cached.TreeRev, Replayed = true, Count = 0 }; return s; }
            if (request.ExpectedTreeRev.HasValue && request.ExpectedTreeRev.Value != s.TreeRev) throw BoardTaskErrors.Fail("tree_rev_conflict", $"expected treeRev {request.ExpectedTreeRev.Value}, current {s.TreeRev}");
            var taskId = BoardTaskValidation.ValidateTaskId(request.TaskId);
            if (!s.Nodes.TryGetValue(taskId, out var node)) throw BoardTaskErrors.Fail("task_not_found", $"task '{taskId}' not found");
            if (node.RemovedMarker) throw BoardTaskErrors.Fail("task_removed", $"task '{taskId}' is already removed");
            if (node.ArchivedMarker) throw BoardTaskErrors.Fail("task_archived", $"task '{taskId}' is archived");
            var ids = SubtreeIds(s, taskId);
            if (ids.Count > 16) throw BoardTaskErrors.Fail("remove_threshold_exceeded", $"remove subtree has {ids.Count} nodes; small-transaction threshold is 16");
            foreach (var id in ids)
            {
                var sub = s.Nodes[id];
                if (sub.ArchivedMarker) throw BoardTaskErrors.Fail("task_archived", $"subtree node '{id}' is archived");
                sub.RemovedMarker = true;
                sub.UpdatedAtMs = now;
            }
            s.TreeRev = Math.Max(1, s.TreeRev + 1);
            s.UpdatedAtMs = now;
            BoardStateOps.RefreshDerivedAfterMutation(s, node.ParentId, node.ParentId, now);
            BoardStateOps.AddCommandResult(s.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = "remove", PayloadHash = payloadHash, ResultCode = "ok", TaskId = taskId, ParentId = node.ParentId,
                TaskRev = node.TaskRev, TreeRev = s.TreeRev, SiblingRank = node.SiblingRank, Status = node.StatusShort, AtMs = now,
            });
            result = new BoardLifecycleResult { Operation = "remove", TaskId = taskId, TreeRev = s.TreeRev, Replayed = false, AffectedTaskIds = ids, Count = ids.Count };
            return s;
        }).ConfigureAwait(true);
        if (result is null) throw BoardTaskErrors.Fail("remove_failed", "remove produced no result");
        if (result.Replayed) return result;
        foreach (var id in result.AffectedTaskIds)
        {
            var worker = _grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey(TeamId, id));
            await worker.MarkRemovedAsync(DerivedCommandId(commandId, "rm", id), request.Reason, false, now).ConfigureAwait(true);
        }
        return result;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<BoardLifecycleResult> ArchiveTaskAsync(TaskArchiveRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var teamId = TeamId;
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var trigger = string.IsNullOrWhiteSpace(request.Trigger) ? "user" : request.Trigger.Trim();
        if (trigger is not ("user" or "auto" or "system" or "legacy")) throw BoardTaskErrors.Fail("invalid_trigger", "archive trigger must be user|auto|system|legacy");
        var payloadHash = TaskLifecycleHash.Compute(request);
        BoardLifecycleResult? result = null;
        long now = NowMs;
        await _state.PerformUpdate(s =>
        {
            now = NowMs;
            BoardStateOps.Normalize(s, teamId, now);
            var cached = CachedResult(s, commandId, payloadHash);
            if (cached is not null) { result = new BoardLifecycleResult { Operation = "archive", TaskId = cached.TaskId ?? "", TreeRev = cached.TreeRev, Replayed = true, Trigger = trigger }; return s; }
            if (request.ExpectedTreeRev.HasValue && request.ExpectedTreeRev.Value != s.TreeRev) throw BoardTaskErrors.Fail("tree_rev_conflict", $"expected treeRev {request.ExpectedTreeRev.Value}, current {s.TreeRev}");
            var taskId = BoardTaskValidation.ValidateTaskId(request.TaskId);
            if (!s.Nodes.TryGetValue(taskId, out var node)) throw BoardTaskErrors.Fail("task_not_found", $"task '{taskId}' not found");
            if (node.RemovedMarker) throw BoardTaskErrors.Fail("task_removed", $"task '{taskId}' is removed");
            if (node.ArchivedMarker) throw BoardTaskErrors.Fail("task_archived", $"task '{taskId}' is already archived");
            var ids = SubtreeIds(s, taskId);
            if (ids.Count > 64) throw BoardTaskErrors.Fail("archive_threshold_exceeded", $"archive subtree has {ids.Count} nodes; small-transaction threshold is 64");
            foreach (var id in ids) { var n = s.Nodes[id]; n.ArchivedMarker = true; n.UpdatedAtMs = now; }
            s.TreeRev = Math.Max(1, s.TreeRev + 1);
            s.UpdatedAtMs = now;
            BoardStateOps.RefreshDerivedAfterMutation(s, node.ParentId, node.ParentId, now);
            BoardStateOps.AddCommandResult(s.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = "archive", PayloadHash = payloadHash, ResultCode = "ok", TaskId = taskId, ParentId = node.ParentId,
                TaskRev = node.TaskRev, TreeRev = s.TreeRev, SiblingRank = node.SiblingRank, Status = node.StatusShort, AtMs = now,
            });
            result = new BoardLifecycleResult { Operation = "archive", TaskId = taskId, TreeRev = s.TreeRev, Replayed = false, AffectedTaskIds = ids, Count = ids.Count, Trigger = trigger };
            return s;
        }).ConfigureAwait(true);
        if (result is null) throw BoardTaskErrors.Fail("archive_failed", "archive produced no result");
        if (result.Replayed) return result;
        foreach (var id in result.AffectedTaskIds)
        {
            var worker = _grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey(TeamId, id));
            await worker.MarkArchivedAsync(DerivedCommandId(commandId, "ar", id), trigger, request.Reason, false, now).ConfigureAwait(true);
        }
        return result;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<BoardLifecycleResult> RestoreTaskAsync(TaskRestoreRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var teamId = TeamId;
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var payloadHash = TaskLifecycleHash.Compute(request);
        BoardLifecycleResult? result = null;
        var restoreKinds = new Dictionary<string, bool>(StringComparer.Ordinal);
        long now = NowMs;
        await _state.PerformUpdate(s =>
        {
            now = NowMs;
            BoardStateOps.Normalize(s, teamId, now);
            var cached = CachedResult(s, commandId, payloadHash);
            if (cached is not null) { result = new BoardLifecycleResult { Operation = "restore", TaskId = cached.TaskId ?? "", TreeRev = cached.TreeRev, Replayed = true }; return s; }
            if (request.ExpectedTreeRev.HasValue && request.ExpectedTreeRev.Value != s.TreeRev) throw BoardTaskErrors.Fail("tree_rev_conflict", $"expected treeRev {request.ExpectedTreeRev.Value}, current {s.TreeRev}");
            var taskId = BoardTaskValidation.ValidateTaskId(request.TaskId);
            if (!s.Nodes.TryGetValue(taskId, out var node)) throw BoardTaskErrors.Fail("task_not_found", $"task '{taskId}' not found");
            var ids = SubtreeIds(s, taskId);
            var affected = new List<string>();
            foreach (var id in ids)
            {
                var n = s.Nodes[id];
                if (!n.ArchivedMarker && !n.RemovedMarker) continue;
                restoreKinds[id] = n.RemovedMarker;
                n.ArchivedMarker = false;
                n.RemovedMarker = false;
                n.UpdatedAtMs = now;
                affected.Add(id);
            }
            if (affected.Count == 0) throw BoardTaskErrors.Fail("not_archived_or_removed", $"task '{taskId}' is not archived or removed");
            s.TreeRev = Math.Max(1, s.TreeRev + 1);
            s.UpdatedAtMs = now;
            BoardStateOps.RefreshDerivedAfterMutation(s, node.ParentId, node.ParentId, now);
            BoardStateOps.AddCommandResult(s.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = "restore", PayloadHash = payloadHash, ResultCode = "ok", TaskId = taskId, ParentId = node.ParentId,
                TaskRev = node.TaskRev, TreeRev = s.TreeRev, SiblingRank = node.SiblingRank, Status = node.StatusShort, AtMs = now,
            });
            result = new BoardLifecycleResult { Operation = "restore", TaskId = taskId, TreeRev = s.TreeRev, Replayed = false, AffectedTaskIds = affected, Count = affected.Count };
            return s;
        }).ConfigureAwait(true);
        if (result is null) throw BoardTaskErrors.Fail("restore_failed", "restore produced no result");
        if (result.Replayed) return result;
        foreach (var id in result.AffectedTaskIds)
        {
            var worker = _grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey(TeamId, id));
            if (restoreKinds.TryGetValue(id, out var wasRemoved) && wasRemoved)
                await worker.MarkRemovedAsync(DerivedCommandId(commandId, "rs", id), request.Reason, true, now).ConfigureAwait(true);
            else
                await worker.MarkArchivedAsync(DerivedCommandId(commandId, "us", id), "user", request.Reason, true, now).ConfigureAwait(true);
        }
        return result;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<BoardLifecycleResult> PurgeTaskAsync(TaskPurgeRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var teamId = TeamId;
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var payloadHash = TaskLifecycleHash.Compute(request);
        BoardLifecycleResult? result = null;
        await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            BoardStateOps.Normalize(s, teamId, now);
            var cached = CachedResult(s, commandId, payloadHash);
            if (cached is not null) { result = new BoardLifecycleResult { Operation = "purge", TaskId = cached.TaskId ?? "", TreeRev = cached.TreeRev, Replayed = true }; return s; }
            if (request.ExpectedTreeRev.HasValue && request.ExpectedTreeRev.Value != s.TreeRev) throw BoardTaskErrors.Fail("tree_rev_conflict", $"expected treeRev {request.ExpectedTreeRev.Value}, current {s.TreeRev}");
            var taskId = BoardTaskValidation.ValidateTaskId(request.TaskId);
            if (!s.Nodes.TryGetValue(taskId, out var node)) throw BoardTaskErrors.Fail("task_not_found", $"task '{taskId}' not found");
            if (!node.RemovedMarker) throw BoardTaskErrors.Fail("task_not_removed", $"task '{taskId}' must be removed before purge");
            if (s.ChildrenOrder.TryGetValue(taskId, out var kids) && kids.Count > 0) throw BoardTaskErrors.Fail("not_leaf", $"task '{taskId}' still has child records");
            if (node.ParentId is null) s.RootIds.Remove(taskId);
            else if (s.ChildrenOrder.TryGetValue(node.ParentId, out var siblings)) { siblings.Remove(taskId); BoardStateOps.ReindexSiblings(s, siblings); }
            s.Nodes.Remove(taskId);
            s.ChildrenOrder.Remove(taskId);
            s.TreeRev = Math.Max(1, s.TreeRev + 1);
            s.UpdatedAtMs = now;
            BoardStateOps.RefreshDerivedAfterMutation(s, node.ParentId, node.ParentId, now);
            BoardStateOps.AddCommandResult(s.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = "purge", PayloadHash = payloadHash, ResultCode = "ok", TaskId = taskId, ParentId = node.ParentId,
                TaskRev = node.TaskRev, TreeRev = s.TreeRev, SiblingRank = node.SiblingRank, Status = node.StatusShort, AtMs = now,
            });
            result = new BoardLifecycleResult { Operation = "purge", TaskId = taskId, TreeRev = s.TreeRev, Replayed = false, AffectedTaskIds = new List<string> { taskId }, Count = 1 };
            return s;
        }).ConfigureAwait(true);
        return result ?? throw BoardTaskErrors.Fail("purge_failed", "purge produced no result");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<BoardLifecycleResult> BoardInitAsync(BoardInitRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var teamId = TeamId;
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        if (request.TakeOver)
        {
            if (!string.Equals(request.Confirm, "takeover", StringComparison.Ordinal)) throw BoardTaskErrors.Fail("takeover_confirm_required", "takeOver requires confirm='takeover'");
            if (string.IsNullOrWhiteSpace(request.Reason)) throw BoardTaskErrors.Fail("reason_required", "takeOver requires a non-empty reason");
        }
        var payloadHash = TaskLifecycleHash.Compute(request);
        BoardLifecycleResult? result = null;
        await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            BoardStateOps.Normalize(s, teamId, now);
            var cached = CachedResult(s, commandId, payloadHash);
            if (cached is not null) { result = new BoardLifecycleResult { Operation = request.TakeOver ? "takeover" : "board_init", TreeRev = cached.TreeRev, Replayed = true }; return s; }
            BoardStateOps.AddCommandResult(s.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = request.TakeOver ? "takeover" : "board_init", PayloadHash = payloadHash, ResultCode = "ok", TaskId = "",
                ParentId = null, TaskRev = 0, TreeRev = s.TreeRev, SiblingRank = 0, Status = "initialized", AtMs = now,
            });
            s.UpdatedAtMs = now;
            result = new BoardLifecycleResult { Operation = request.TakeOver ? "takeover" : "board_init", TreeRev = s.TreeRev, Replayed = false, Trigger = request.TakeOver ? "takeover" : "init" };
            return s;
        }).ConfigureAwait(true);
        return result ?? throw BoardTaskErrors.Fail("board_init_failed", "board_init produced no result");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<BoardLifecycleResult> BoardMaintainAsync(BoardMaintainRequest request) => await _state.PerformRead(s =>
    {
        var now = NowMs;
        var copy = BoardStateOps.Copy(s);
        BoardStateOps.Normalize(copy, TeamId, now);
        var issues = new List<string>();
        foreach (var root in copy.RootIds) if (!copy.Nodes.ContainsKey(root)) issues.Add($"root_missing:{root}");
        foreach (var pair in copy.ChildrenOrder)
        {
            var seen = new HashSet<string>(StringComparer.Ordinal);
            for (var i = 0; i < pair.Value.Count; i++)
            {
                var id = pair.Value[i];
                if (!seen.Add(id)) { issues.Add($"duplicate_child:{pair.Key}:{id}"); continue; }
                if (!copy.Nodes.TryGetValue(id, out var child)) { issues.Add($"child_missing:{pair.Key}:{id}"); continue; }
                if (child.ParentId != (pair.Key == "/" ? null : pair.Key)) issues.Add($"parent_mismatch:{id}");
                if (child.SiblingRank != i) issues.Add($"rank_mismatch:{id}:{i}:{child.SiblingRank}");
            }
        }
        foreach (var node in copy.Nodes.Values)
        {
            if (node.ParentId is not null && (!copy.Nodes.TryGetValue(node.ParentId, out var parent) || !TaskFlowCatalog.IsContainerKind(parent.Kind))) issues.Add($"parent_invalid:{node.TaskId}");
            if (node.ParentId is not null && copy.Nodes.TryGetValue(node.ParentId, out var p) && (p.RemovedMarker || p.ArchivedMarker) && !node.RemovedMarker && !node.ArchivedMarker) issues.Add($"active_under_hidden_parent:{node.TaskId}");
        }
        return new BoardLifecycleResult { Operation = "board_maintain", TaskId = "", TreeRev = copy.TreeRev, Replayed = false, Inconsistencies = issues, Count = issues.Count, DryRun = true };
    }).ConfigureAwait(true);
    private async Task<List<TaskRemoveReference>> FindRemoveRefsAsync(List<string> targetIds)
    {
        var refs = new List<TaskRemoveReference>(); var targets = new HashSet<string>(targetIds, StringComparer.Ordinal);
        var snap = await _state.PerformRead(s => { var c = BoardStateOps.Copy(s); BoardStateOps.Normalize(c, TeamId, NowMs); return c; }).ConfigureAwait(true);
        foreach (var n in snap.Nodes.Values)
        {
            if (n.RemovedMarker || n.ArchivedMarker) continue;
            var st = await _grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey(TeamId, n.TaskId)).GetAsync().ConfigureAwait(true);
            if (st.PreTask is null) continue;
            foreach (var x in st.PreTask) if (targets.Contains(x)) refs.Add(new TaskRemoveReference { ReferrerTaskId = n.TaskId, TargetTaskId = x });
        }
        return refs;
    }

    private static List<SubtreePageNode> PageOrder(BoardState s, string root)
    {
        var list = new List<SubtreePageNode>();
        void Walk(string id, int d)
        {
            if (!s.Nodes.TryGetValue(id, out var n)) return;
            list.Add(new SubtreePageNode { TaskId = id, ParentId = n.ParentId, RootId = n.RootId, SiblingRank = n.SiblingRank, Depth = d, StatusShort = n.StatusShort, NodeRev = n.TaskRev, Archived = n.ArchivedMarker, Removed = n.RemovedMarker, Active = !n.ArchivedMarker && !n.RemovedMarker });
            if (s.ChildrenOrder.TryGetValue(id, out var kids)) foreach (var k in kids) Walk(k, d + 1);
        }
        Walk(root, 0); return list;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskRemoveReferenceResult> PrecheckRemoveReferencesAsync(TaskRemoveReferenceRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var root = BoardTaskValidation.ValidateTaskId(request.RootTaskId);
        var snap = await _state.PerformRead(s => { var c = BoardStateOps.Copy(s); BoardStateOps.Normalize(c, TeamId, NowMs); return c; }).ConfigureAwait(true);
        if (!snap.Nodes.ContainsKey(root)) throw BoardTaskErrors.Fail("task_not_found", $"task '{root}' not found");
        var ids = SubtreeIds(snap, root).Where(x => !snap.Nodes[x].RemovedMarker).ToList();
        var refs = await FindRemoveRefsAsync(ids).ConfigureAwait(true);
        return new TaskRemoveReferenceResult { Safe = refs.Count == 0, TargetTaskIds = ids, References = refs };
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskSubtreePageResult> GetSubtreePageAsync(TaskSubtreePageRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var root = BoardTaskValidation.ValidateTaskId(request.RootTaskId);
        if (request.PageSize < 1 || request.PageSize > BoardTaskBatchLimits.MaxPageSize) throw BoardTaskErrors.Fail("invalid_page_size", $"pageSize must be 1..256");
        var off = 0; if (!string.IsNullOrWhiteSpace(request.Cursor) && (!int.TryParse(request.Cursor, out off) || off < 0)) throw BoardTaskErrors.Fail("invalid_cursor", "bad cursor");
        return await _state.PerformRead(s =>
        {
            var c = BoardStateOps.Copy(s); BoardStateOps.Normalize(c, TeamId, NowMs);
            if (!c.Nodes.ContainsKey(root)) throw BoardTaskErrors.Fail("task_not_found", $"task '{root}' not found");
            var all = PageOrder(c, root); if (off > all.Count) throw BoardTaskErrors.Fail("invalid_cursor", "cursor beyond subtree");
            var page = all.Skip(off).Take(request.PageSize).ToList(); var next = off + page.Count; var more = next < all.Count;
            return new TaskSubtreePageResult { RootTaskId = root, TreeRev = c.TreeRev, TotalNodes = all.Count, HasMore = more, NextCursor = more ? next.ToString() : null, Nodes = page };
        }).ConfigureAwait(true);
    }

    private static TaskBatchResult ToBatchResult(CommandResultState cached, string commandId, string root, string expectedOp)
    {
        if (!string.Equals(cached.Operation, expectedOp, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("idempotency_conflict", $"commandId '{commandId}' was used with a different operation");
        return new TaskBatchResult { CommandId = commandId, RootTaskId = root, Operation = cached.Operation, CommittedIds = cached.EventTypes?.ToList() ?? new List<string>(), HasMore = cached.Signed ?? false, ActiveRemaining = int.TryParse(cached.Status, out var rem) ? rem : 0, TreeRev = cached.TreeRev, Replanned = false, Replayed = true };
    }

    private async Task<TaskBatchResult> ExecuteBatchAsync(bool archive, TaskBatchArchiveRequest? ar, TaskBatchRemoveRequest? rr)
    {
        var commandId = BoardTaskValidation.ValidateCommandId(archive ? ar!.CommandId : rr!.CommandId);
        var actor = BoardTaskActor.Normalize(archive ? ar!.ActorSessionId : rr!.ActorSessionId, archive ? ar!.ActorKind : rr!.ActorKind, archive ? ar!.ActorMemberId : rr!.ActorMemberId);
        var root = BoardTaskValidation.ValidateTaskId(archive ? ar!.RootTaskId : rr!.RootTaskId);
        var bs = (archive ? ar!.BatchSize : rr!.BatchSize) ?? BoardTaskBatchLimits.DefaultBatchSize;
        var max = archive ? BoardTaskBatchLimits.MaxArchiveBatchSize : BoardTaskBatchLimits.MaxRemoveBatchSize;
        if (bs < 1 || bs > max) throw BoardTaskErrors.Fail("invalid_batch_size", $"batchSize must be 1..{max}");
        var op = archive ? "archive_batch" : "remove_batch";
        var trigger = archive ? (string.IsNullOrWhiteSpace(ar!.Trigger) ? "user" : ar.Trigger.Trim()) : "user";
        if (archive && trigger is not ("user" or "auto" or "system" or "legacy")) throw BoardTaskErrors.Fail("invalid_trigger", "bad trigger");
        var reason = archive ? ar!.Reason : rr!.Reason;
        var rev = archive ? ar!.ExpectedTreeRev : rr!.ExpectedTreeRev;
        var nrev = archive ? ar!.ExpectedNodeRev : rr!.ExpectedNodeRev;
        var logicalExpected = archive ? ar!.ExpectedTaskIds : rr!.ExpectedTaskIds;
        var plannedIds = archive ? (ar!.PlannedTaskIds ?? ar!.ExpectedTaskIds) : (rr!.PlannedTaskIds ?? rr!.ExpectedTaskIds);
        var hash = TaskLifecycleHash.Compute(new { operation = op, commandId, root, batchSize = bs, expectedTreeRev = rev, expectedNodeRev = nrev, trigger, reason, expectedTaskIds = logicalExpected, actorSessionId = actor.SessionId, actorKind = actor.Kind, actorMemberId = actor.MemberId });
        var cachedBefore = await _state.PerformRead(s =>
        {
            var c = BoardStateOps.Copy(s); BoardStateOps.Normalize(c, TeamId, NowMs);
            return CachedResult(c, commandId, hash);
        }).ConfigureAwait(true);
        if (cachedBefore is not null) return ToBatchResult(cachedBefore, commandId, root, op);
        if (!archive)
        {
            var snap = await _state.PerformRead(s => { var c = BoardStateOps.Copy(s); BoardStateOps.Normalize(c, TeamId, NowMs); return c; }).ConfigureAwait(true);
            if (snap.Nodes.TryGetValue(root, out var rn)
                && !(rn.ArchivedMarker && !rn.RemovedMarker)
                && !(rev.HasValue && rev.Value != snap.TreeRev)
                && !(nrev.HasValue && nrev.Value != rn.TaskRev))
            {
                var ids = SubtreeIds(snap, root).Where(x => !snap.Nodes[x].RemovedMarker).ToList();
                var refs = await FindRemoveRefsAsync(ids).ConfigureAwait(true);
                if (refs.Count > 0)
                {
                    var cachedNow = await _state.PerformRead(s =>
                    {
                        var c = BoardStateOps.Copy(s); BoardStateOps.Normalize(c, TeamId, NowMs);
                        return CachedResult(c, commandId, hash);
                    }).ConfigureAwait(true);
                    if (cachedNow is not null) return ToBatchResult(cachedNow, commandId, root, op);
                    throw BoardTaskErrors.Fail("task_referenced", $"task subtree is referenced by {string.Join(",", refs.Select(r => r.ReferrerTaskId).Distinct())}");
                }
            }
        }
        TaskBatchResult? result = null; var committed = new List<string>(); long now = NowMs;
        await _state.PerformUpdate(s =>
        {
            now = NowMs; BoardStateOps.Normalize(s, TeamId, now);
            var cached = CachedResult(s, commandId, hash);
            if (cached is not null)
            {
                result = ToBatchResult(cached, commandId, root, op);
                return s;
            }
            if (!s.Nodes.TryGetValue(root, out var r)) throw BoardTaskErrors.Fail("task_not_found", $"task '{root}' not found");
            if (archive && r.RemovedMarker) throw BoardTaskErrors.Fail("task_removed", "root removed");
            if (!archive && r.ArchivedMarker && !r.RemovedMarker) throw BoardTaskErrors.Fail("task_archived", "root archived");
            if (rev.HasValue && rev.Value != s.TreeRev) throw BoardTaskErrors.Fail("tree_rev_conflict", $"expected treeRev {rev.Value}, current {s.TreeRev}");
            if (nrev.HasValue && nrev.Value != r.TaskRev) throw BoardTaskErrors.Fail("rev_conflict", $"expected node rev {nrev.Value}, current {r.TaskRev}");
            var ordered = SubtreeIds(s, root);
            if (!archive && ordered.Any(x => s.Nodes[x].ArchivedMarker && !s.Nodes[x].RemovedMarker)) throw BoardTaskErrors.Fail("task_archived", "subtree contains archived nodes");
            var eligible = ordered.Where(x => archive ? (!s.Nodes[x].ArchivedMarker && !s.Nodes[x].RemovedMarker) : !s.Nodes[x].RemovedMarker).ToList();
            var planned = plannedIds ?? new List<string>();
            if (planned.Count > bs) throw BoardTaskErrors.Fail("invalid_batch_size", "plannedTaskIds exceeds batchSize");
            if ((planned.Count == 0 && eligible.Count > 0) || planned.Any(x => !eligible.Contains(x)))
            {
                result = new TaskBatchResult { CommandId = commandId, RootTaskId = root, Operation = op, CommittedIds = new List<string>(), HasMore = eligible.Count > 0, ActiveRemaining = eligible.Count, TreeRev = s.TreeRev, Replanned = true, Replayed = false };
                return s;
            }
            committed = planned.ToList();
            foreach (var id in committed) { var n = s.Nodes[id]; if (archive) n.ArchivedMarker = true; else n.RemovedMarker = true; n.UpdatedAtMs = now; }
            var left = eligible.Count - committed.Count;
            if (committed.Count > 0) { s.TreeRev = Math.Max(1, s.TreeRev + 1); s.UpdatedAtMs = now; BoardStateOps.RefreshDerivedAfterMutation(s, r.ParentId, r.ParentId, now); }
            BoardStateOps.AddCommandResult(s.CommandResults, new CommandResultState { CommandId = commandId, Operation = op, PayloadHash = hash, ResultCode = "ok", TaskId = root, ParentId = r.ParentId, TaskRev = r.TaskRev, TreeRev = s.TreeRev, SiblingRank = r.SiblingRank, Status = left.ToString(), AtMs = now, EventTypes = committed.ToList(), Signed = left > 0 });
            result = new TaskBatchResult { CommandId = commandId, RootTaskId = root, Operation = op, CommittedIds = committed.ToList(), HasMore = left > 0, ActiveRemaining = left, TreeRev = s.TreeRev, Replanned = false, Replayed = false };
            return s;
        }).ConfigureAwait(true);
        if (result is null) throw BoardTaskErrors.Fail("batch_failed", "batch produced no result");
        if (!result.Replayed)
        {
            foreach (var id in result.CommittedIds)
            {
                var tw = _grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey(TeamId, id));
                var cid = DerivedCommandId(commandId, archive ? "ab" : "rb", id);
                if (archive) await tw.MarkArchivedAsync(cid, trigger, reason, false, now).ConfigureAwait(true);
                else await tw.MarkRemovedAsync(cid, reason, false, now).ConfigureAwait(true);
            }
        }
        return result;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public Task<TaskBatchResult> ArchiveTaskBatchAsync(TaskBatchArchiveRequest request) => ExecuteBatchAsync(true, request, null);

    [Transaction(TransactionOption.CreateOrJoin)]
    public Task<TaskBatchResult> RemoveTaskBatchAsync(TaskBatchRemoveRequest request) => ExecuteBatchAsync(false, null, request);
}

public sealed class TaskStateGrain : Grain, ITaskStateGrain
{
    private readonly ITransactionalState<TaskState> _state;
    private readonly OutboxCommittedReaderRegistry _outboxReader;
    private readonly IGrainFactory _grains;
    private readonly Dictionary<string, IssuedOutboxBatch> _issuedBatches = new(StringComparer.Ordinal);
    public TaskStateGrain([TransactionalState("task")] ITransactionalState<TaskState> state, OutboxCommittedReaderRegistry outboxReader, IGrainFactory grains) { _state = state; _outboxReader = outboxReader; _grains = grains; }
    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private string TaskId => TeamKeys.TaskIdOfKey(this.GetPrimaryKeyString());
    private string SourceGrainKey => TeamKeys.TaskKey(TeamId, TaskId);
    private string StreamId => $"task:{TaskId}";
    private static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static bool HasScheduledDelayed(TaskState? state) =>
        state is not null && state.DelayedUntilMs.HasValue && state.DelayedUntilMs.Value > 0
        && !state.Archived && !state.Removed && !string.Equals(state.Status, "completed", StringComparison.Ordinal);

    private async Task SyncDelayedScheduleAsync(TaskState? before, TaskState after, string taskCommandId, string? reason = null)
    {
        var beforeScheduled = HasScheduledDelayed(before);
        var afterScheduled = HasScheduledDelayed(after);
        if (afterScheduled)
        {
            if (beforeScheduled && before!.DelayedUntilMs == after.DelayedUntilMs) return;
            var dueAtMs = after.DelayedUntilMs!.Value;
            var commandId = "delay-" + OutboxCanonicalizer.Sha256Hex($"{TeamId}|{TaskId}|{taskCommandId}|{dueAtMs}");
            await _grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey(TeamId)).ScheduleDelayedTaskAsync(
                ScheduleActor.System(), new ScheduleDelayedTaskRequest { CommandId = commandId, TaskId = TaskId, DelayedUntilMs = dueAtMs }).ConfigureAwait(true);
            TaskDelayedScheduleTestHooks.AfterScheduleSync?.Invoke(taskCommandId);
            return;
        }
        if (!beforeScheduled) return;
        var cancelId = "delay-cancel-" + OutboxCanonicalizer.Sha256Hex($"{TeamId}|{TaskId}|{taskCommandId}");
        await _grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey(TeamId)).CancelDelayedTaskAsync(
            ScheduleActor.System(), new ScheduleDelayedTaskCancelRequest { CommandId = cancelId, TaskId = TaskId, Reason = string.IsNullOrWhiteSpace(reason) ? "task_changed" : reason }).ConfigureAwait(true);
        TaskDelayedScheduleTestHooks.AfterScheduleSync?.Invoke(taskCommandId);
    }

    private async Task<OutboxSourceCommittedSnapshot> GetCommittedSnapshotAsync()
    {
        var reader = _outboxReader.Reader;
        if (reader is null) throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot reader is not available", retryable: true, details: "reader_absent", retryAfterMs: 1000);
        var state = await _state.PerformRead(s => string.IsNullOrEmpty(s.TaskId) ? s : TaskStateOps.NormalizeCopy(s, TaskId, NowMs)).ConfigureAwait(true);
        return new OutboxSourceCommittedSnapshot
        {
            SourceGrainKey = SourceGrainKey, StreamId = StreamId, Generation = state.OutboxGeneration, OutboxBytes = state.OutboxBytes,
            NextLocalSeq = state.NextLocalSeq, LastAckedBatchGeneration = state.LastAckedBatchGeneration,
            Entries = state.Outbox.Select(OutboxEngine.CopyEnvelope).ToList(), RecentAckedBatches = state.RecentAckedBatches.Select(OutboxEngine.CopyAckedBatch).ToList(),
        };
    }

    private void RememberIssuedBatch(OutboxBatch batch)
    {
        if (batch.IsEmpty) return;
        _issuedBatches[batch.BatchId] = new IssuedOutboxBatch
        {
            BatchId = batch.BatchId, LeaseId = batch.LeaseId, Generation = batch.Generation,
            Entries = batch.Entries.Select(e => new AckedOutboxEntry { EventId = e.EventId, LocalSeq = e.LocalSeq, PayloadHash = e.PayloadHash }).ToList(),
        };
        while (_issuedBatches.Count > BoardTaskOutboxLimits.MaxRecentAckedBatches)
        {
            var oldest = _issuedBatches.Keys.First();
            if (oldest == batch.BatchId) break;
            _issuedBatches.Remove(oldest);
        }
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes)
    {
        OutboxEngine.ValidateTakeArguments(leaseId, maxEvents, maxBytes);
        var snapshot = await GetCommittedSnapshotAsync().ConfigureAwait(true);
        var batch = OutboxEngine.TakeSlice(snapshot, SourceGrainKey, StreamId, leaseId, maxEvents, maxBytes);
        RememberIssuedBatch(batch);
        return batch;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null)
    {
        OutboxAckPlan? plan = null;
        await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TaskStateOps.Normalize(s, TaskId, now);
            IssuedOutboxBatch? issued = null;
            if (!string.IsNullOrEmpty(batchId)) _issuedBatches.TryGetValue(batchId, out issued);
            plan = OutboxEngine.PlanAck(SourceGrainKey, StreamId, s.Outbox, s.OutboxBytes, s.OutboxGeneration, s.LastAckedBatchGeneration, s.RecentAckedBatches, batchId, receipts, payloadHashes, generation, leaseId, issued, now);
            if (!plan.AlreadyAcked && plan.DeleteCount > 0)
            {
                s.Outbox.RemoveRange(0, plan.DeleteCount);
                s.OutboxBytes = plan.NewBytes;
                s.OutboxGeneration = plan.NewGeneration;
                s.LastAckedBatchGeneration = plan.NewLastAckedBatchGeneration;
                s.RecentAckedBatches = plan.NewRecentAckedBatches;
                s.UpdatedAtMs = now;
            }
            return s;
        }).ConfigureAwait(true);
        if (!string.IsNullOrEmpty(batchId)) _issuedBatches.Remove(batchId);
        return plan?.Result ?? throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "ack produced no plan");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskState> InitializeAsync(string title)
    {
        if (string.IsNullOrWhiteSpace(title)) throw new ArgumentException("title 不能为空", nameof(title));
        var taskId = TaskId;
        return await _state.PerformUpdate(s =>
        {
            if (!string.IsNullOrEmpty(s.TaskId)) throw new InvalidOperationException($"任务已存在: {s.TaskId}");
            var now = NowMs;
            var spec = new TaskSpec { TaskId = taskId, Title = BoardTaskValidation.ValidateTitle(title), Kind = "impl", Weight = 2, Flow = "imp", Stage = "development", FlowSource = "kind", Status = "todo" };
            TaskStateOps.Assign(s, TaskStateOps.FromSpec(spec, now));
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskState> RenameAsync(string title)
    {
        if (string.IsNullOrWhiteSpace(title)) throw new ArgumentException("title 不能为空", nameof(title));
        var taskId = TaskId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            if (string.IsNullOrEmpty(s.TaskId)) throw new InvalidOperationException("任务不存在");
            TaskStateOps.Normalize(s, taskId, now);
            var draft = TaskStateOps.Clone(s);
            draft.TaskId = taskId;
            draft.Title = BoardTaskValidation.ValidateTitle(title);
            draft.Rev = Math.Max(1, draft.Rev + 1);
            draft.UpdatedAtMs = now;
            draft.CardProjection = TaskCardBuilder.Build(draft, now);
            TaskStateOps.Assign(s, draft);
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskState> GetAsync() => await _state.PerformRead(s =>
    {
        if (string.IsNullOrEmpty(s.TaskId)) return s;
        return TaskStateOps.NormalizeCopy(s, TaskId, NowMs);
    }).ConfigureAwait(true);

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskState> InitializeCreatedAsync(TaskInitializeRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        if (request.Title is null) throw BoardTaskErrors.Fail("invalid_title", "title is required");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        var keyId = TaskId;
        var requestId = BoardTaskValidation.ValidateTaskId(request.TaskId);
        if (!string.Equals(keyId, requestId, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("task_key_mismatch", "request taskId does not match grain key");
        var actor = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var payloadHash = BoardTaskHash.Init(request);
        TaskState? finalState = null;
        var replayed = false;
        await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            if (!string.IsNullOrEmpty(s.TaskId))
            {
                if (s.CommandResults is not null && s.CommandResults.TryGetValue(commandId, out var existing))
                {
                    if (!string.Equals(existing.PayloadHash, payloadHash, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("idempotency_conflict", $"commandId '{commandId}' was used with a different payload");
                    TaskStateOps.Normalize(s, keyId, now);
                    replayed = true;
                    finalState = s;
                    return s;
                }
                throw BoardTaskErrors.Fail("task_exists", $"task '{keyId}' already exists");
            }
            var spec = BoardTaskValidation.ResolveInit(request, now);
            if (!string.Equals(spec.TaskId, keyId, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("task_key_mismatch", "request taskId does not match grain key");
            var draft = TaskStateOps.FromSpec(spec, now);
            var createdDraft = BoardTaskEventPayloads.TaskCreated(spec, request.Order);
            var plan = OutboxEngine.PlanAppend(draft.Outbox, draft.OutboxBytes, draft.NextLocalSeq, draft.OutboxGeneration, draft.OutboxMaxEvents, draft.OutboxMaxBytes, SourceGrainKey, StreamId, new[] { createdDraft }, actor.SessionId, actor.Kind, actor.MemberId, now, commandId);
            BoardStateOps.AddCommandResult(draft.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = "create", PayloadHash = payloadHash, ResultCode = "ok", TaskId = keyId, ParentId = request.ParentId,
                TaskRev = 1, TreeRev = 0, SiblingRank = request.Order, Status = draft.Status, AtMs = now,
            });
            draft.Outbox.AddRange(plan.Events);
            draft.NextLocalSeq = plan.NextLocalSeq;
            draft.OutboxBytes = plan.NewBytes;
            draft.OutboxGeneration = plan.NewGeneration;
            TaskStateOps.Assign(s, draft);
            finalState = draft;
            return s;
        }).ConfigureAwait(true);
        if (!replayed && finalState is not null) await SyncDelayedScheduleAsync(null, finalState, commandId, "task_created").ConfigureAwait(true);
        return finalState ?? throw BoardTaskErrors.Fail("create_failed", "create command produced no state");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskCardProjectionState> GetCardAsync() => await _state.PerformRead(s =>
    {
        if (string.IsNullOrEmpty(s.TaskId)) return new TaskCardProjectionState();
        var copy = TaskStateOps.NormalizeCopy(s, TaskId, NowMs);
        return TaskStateOps.EnsureCard(copy, NowMs);
    }).ConfigureAwait(true);

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskUpdateResult> UpdateTaskFieldsAsync(TaskFieldPatchRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var keyId = TaskId;
        var requestId = BoardTaskValidation.ValidateTaskId(request.TaskId);
        if (!string.Equals(keyId, requestId, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("task_key_mismatch", "request taskId does not match grain key");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        var actor = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var payloadHash = BoardTaskHash.TaskPatch(request);
        TaskUpdateResult? result = null;
        TaskState? beforeState = null;
        TaskState? afterState = null;
        var replayed = false;
        await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            if (string.IsNullOrEmpty(s.TaskId)) throw BoardTaskErrors.Fail("task_not_found", $"task '{keyId}' does not exist");
            if (s.Removed) throw BoardTaskErrors.Fail("task_removed", $"task '{keyId}' is removed");
            if (s.Archived) throw BoardTaskErrors.Fail("task_archived", $"task '{keyId}' is archived");
            var baseState = TaskStateOps.NormalizeCopy(s, keyId, now);
            if (baseState.CommandResults is not null && baseState.CommandResults.TryGetValue(commandId, out var existing))
            {
                if (!string.Equals(existing.PayloadHash, payloadHash, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("idempotency_conflict", $"commandId '{commandId}' was used with a different payload");
                result = new TaskUpdateResult { TaskId = keyId, Rev = existing.TaskRev, UpdatedAtMs = existing.AtMs, Replayed = true };
                replayed = true;
                return s;
            }
            if (request.ExpectedRev.HasValue && request.ExpectedRev.Value != baseState.Rev) throw BoardTaskErrors.Fail("rev_conflict", $"expected rev {request.ExpectedRev.Value}, current {baseState.Rev}");
            var draft = TaskStateOps.Clone(baseState);
            var (changed, _) = TaskStateOps.ApplyPatch(draft, request, now);
            var eventDrafts = changed ? BoardTaskEventPayloads.TaskUpdated(baseState, draft) : new List<OutboxEventDraft>();
            var plan = OutboxEngine.PlanAppend(baseState.Outbox, baseState.OutboxBytes, baseState.NextLocalSeq, baseState.OutboxGeneration, baseState.OutboxMaxEvents, baseState.OutboxMaxBytes, SourceGrainKey, StreamId, eventDrafts, actor.SessionId, actor.Kind, actor.MemberId, now, commandId);
            if (changed)
            {
                draft.Rev = Math.Max(1, baseState.Rev + 1);
                draft.UpdatedAtMs = now;
                draft.CardProjection = TaskCardBuilder.Build(draft, now);
                if (plan.Events.Count > 0)
                {
                    draft.Outbox.AddRange(plan.Events);
                    draft.NextLocalSeq = plan.NextLocalSeq;
                    draft.OutboxBytes = plan.NewBytes;
                    draft.OutboxGeneration = plan.NewGeneration;
                }
            }
            BoardStateOps.AddCommandResult(draft.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = "patch", PayloadHash = payloadHash, ResultCode = "ok", TaskId = keyId, ParentId = null,
                TaskRev = draft.Rev, TreeRev = 0, SiblingRank = 0, Status = draft.Status, AtMs = now,
            });
            result = new TaskUpdateResult { TaskId = keyId, Rev = draft.Rev, UpdatedAtMs = changed ? now : baseState.UpdatedAtMs, Replayed = false };
            beforeState = baseState;
            afterState = draft;
            TaskStateOps.Assign(s, draft);
            return s;
        }).ConfigureAwait(true);
        if (!replayed && beforeState is not null && afterState is not null) await SyncDelayedScheduleAsync(beforeState, afterState, commandId, "task_patch").ConfigureAwait(true);
        return result ?? throw BoardTaskErrors.Fail("update_failed", "update command produced no result");
    }

    private async Task<TaskLifecycleResult> ExecuteLifecycleAsync<TRequest>(
        TRequest request,
        string commandId,
        string requestTaskId,
        long? expectedRev,
        string? actorSessionId,
        string? actorKind,
        string? actorMemberId,
        Func<TaskState, (string SessionId, string Kind, string? MemberId), long, TaskLifecyclePlan> planFactory) where TRequest : notnull
    {
        var keyId = TaskId;
        var requestId = BoardTaskValidation.ValidateTaskId(requestTaskId);
        if (!string.Equals(keyId, requestId, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("task_key_mismatch", "request taskId does not match grain key");
        var actor = BoardTaskActor.Normalize(actorSessionId, actorKind, actorMemberId);
        var payloadHash = TaskLifecycleHash.Compute(request);
        TaskLifecycleResult? result = null;
        TaskState? beforeState = null;
        TaskState? afterState = null;
        var replayed = false;
        var operation = "lifecycle";
        await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            if (string.IsNullOrEmpty(s.TaskId)) throw BoardTaskErrors.Fail("task_not_found", $"task '{keyId}' does not exist");
            var baseline = TaskStateOps.NormalizeCopy(s, keyId, now);
            if (baseline.CommandResults is not null && baseline.CommandResults.TryGetValue(commandId, out var existing))
            {
                if (!string.Equals(existing.PayloadHash, payloadHash, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("idempotency_conflict", $"commandId '{commandId}' was used with a different payload");
                result = new TaskLifecycleResult
                {
                    TaskId = keyId, Rev = existing.TaskRev, Status = baseline.Status, Stage = baseline.Stage, Flow = baseline.Flow, Replayed = true,
                    Signed = existing.Signed ?? false, AliasedToSubmit = existing.AliasedToSubmit ?? false, EventTypes = existing.EventTypes is null ? new List<string>() : new List<string>(existing.EventTypes),
                    CoverageNote = existing.CoverageNote, WakeHint = existing.WakeHint,
                };
                replayed = true;
                return s;
            }
            if (expectedRev.HasValue && expectedRev.Value != baseline.Rev) throw BoardTaskErrors.Fail("rev_conflict", $"expected rev {expectedRev.Value}, current {baseline.Rev}");
            var plan = planFactory(baseline, actor, now);
            var planned = OutboxEngine.PlanAppend(baseline.Outbox, baseline.OutboxBytes, baseline.NextLocalSeq, baseline.OutboxGeneration, baseline.OutboxMaxEvents, baseline.OutboxMaxBytes, SourceGrainKey, StreamId, plan.Events, actor.SessionId, actor.Kind, actor.MemberId, now, commandId);
            var draft = plan.Draft;
            if (plan.Events.Count > 0)
            {
                draft.Outbox.AddRange(planned.Events);
                draft.NextLocalSeq = planned.NextLocalSeq;
                draft.OutboxBytes = planned.NewBytes;
                draft.OutboxGeneration = planned.NewGeneration;
            }
            BoardStateOps.AddCommandResult(draft.CommandResults, new CommandResultState
            {
                CommandId = commandId, Operation = plan.Operation, PayloadHash = payloadHash, ResultCode = "ok", TaskId = keyId, ParentId = null,
                TaskRev = draft.Rev, TreeRev = 0, SiblingRank = 0, Status = draft.Status, AtMs = now,
                EventTypes = plan.Events.Select(e => e.EventType).ToList(), Signed = plan.Signed, AliasedToSubmit = plan.AliasedToSubmit, CoverageNote = plan.CoverageNote, WakeHint = plan.WakeHint,
            });
            beforeState = baseline;
            afterState = draft;
            operation = plan.Operation;
            TaskStateOps.Assign(s, draft);
            result = new TaskLifecycleResult
            {
                TaskId = keyId, Rev = draft.Rev, Status = draft.Status, Stage = draft.Stage, Flow = draft.Flow, Replayed = false, Signed = plan.Signed,
                AliasedToSubmit = plan.AliasedToSubmit, EventTypes = plan.Events.Select(e => e.EventType).ToList(), WakeHint = plan.WakeHint, CoverageNote = plan.CoverageNote,
            };
            return s;
        }).ConfigureAwait(true);
        if (!replayed && beforeState is not null && afterState is not null) await SyncDelayedScheduleAsync(beforeState, afterState, commandId, operation).ConfigureAwait(true);
        return result ?? throw BoardTaskErrors.Fail("lifecycle_failed", "lifecycle command produced no result");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> ChangeTaskAsync(TaskFieldPatchRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        return await ExecuteLifecycleAsync(request, commandId, request.TaskId, request.ExpectedRev, request.ActorSessionId, request.ActorKind, request.ActorMemberId, (state, _, now) => TaskLifecycleEngine.Change(state, request, now)).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> StartTaskAsync(TaskStartRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        return await ExecuteLifecycleAsync(request, commandId, request.TaskId, request.ExpectedRev, request.ActorSessionId, request.ActorKind, request.ActorMemberId, (state, _, now) => TaskLifecycleEngine.Start(state, request, now)).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> ProgressTaskAsync(TaskProgressRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        return await ExecuteLifecycleAsync(request, commandId, request.TaskId, request.ExpectedRev, request.ActorSessionId, request.ActorKind, request.ActorMemberId, (state, _, now) => TaskLifecycleEngine.Progress(state, request, now)).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> SubmitTaskAsync(TaskSubmitRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        return await ExecuteLifecycleAsync(request, commandId, request.TaskId, request.ExpectedRev, request.ActorSessionId, request.ActorKind, request.ActorMemberId, (state, actor, now) => TaskLifecycleEngine.Submit(state, request, actor, now, "submit")).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> CompleteTaskAsync(TaskSubmitRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        return await ExecuteLifecycleAsync(request, commandId, request.TaskId, request.ExpectedRev, request.ActorSessionId, request.ActorKind, request.ActorMemberId, (state, actor, now) => TaskLifecycleEngine.Submit(state, request, actor, now, "complete")).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> AcceptTaskAsync(TaskAcceptRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        return await ExecuteLifecycleAsync(request, commandId, request.TaskId, request.ExpectedRev, request.ActorSessionId, request.ActorKind, request.ActorMemberId, (state, actor, now) => TaskLifecycleEngine.Accept(state, request, actor, now)).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> ReopenTaskAsync(TaskReopenRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        return await ExecuteLifecycleAsync(request, commandId, request.TaskId, request.ExpectedRev, request.ActorSessionId, request.ActorKind, request.ActorMemberId, (state, _, now) => TaskLifecycleEngine.Reopen(state, request, now)).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> StageToTaskAsync(TaskStageToRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        return await ExecuteLifecycleAsync(request, commandId, request.TaskId, request.ExpectedRev, request.ActorSessionId, request.ActorKind, request.ActorMemberId, (state, _, now) => TaskLifecycleEngine.StageTo(state, request, now)).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> ArrangeTaskAsync(TaskArrangeRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var commandId = BoardTaskValidation.ValidateCommandId(request.CommandId);
        return await ExecuteLifecycleAsync(request, commandId, request.TaskId, request.ExpectedRev, request.ActorSessionId, request.ActorKind, request.ActorMemberId, (state, _, now) => TaskLifecycleEngine.Arrange(state, request, now)).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> MarkArchivedAsync(string commandId, string trigger, string? reason, bool restore, long nowMs)
    {
        var keyId = TaskId;
        var normalizedCommandId = BoardTaskValidation.ValidateCommandId(commandId);
        var payloadHash = TaskLifecycleHash.Compute(new { op = restore ? "unarchive" : "archive", normalizedCommandId, keyId, trigger, reason });
        TaskLifecycleResult? result = null;
        TaskState? beforeState = null;
        TaskState? afterState = null;
        var replayed = false;
        await _state.PerformUpdate(s =>
        {
            var now = nowMs > 0 ? nowMs : NowMs;
            if (string.IsNullOrEmpty(s.TaskId)) throw BoardTaskErrors.Fail("task_not_found", $"task '{keyId}' does not exist");
            var baseline = TaskStateOps.NormalizeCopy(s, keyId, now);
            if (baseline.CommandResults is not null && baseline.CommandResults.TryGetValue(normalizedCommandId, out var existing))
            {
                if (!string.Equals(existing.PayloadHash, payloadHash, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("idempotency_conflict", $"commandId '{normalizedCommandId}' was used with a different payload");
                result = new TaskLifecycleResult { TaskId = keyId, Rev = existing.TaskRev, Status = baseline.Status, Stage = baseline.Stage, Flow = baseline.Flow, Replayed = true };
                replayed = true;
                return s;
            }
            if (!restore)
            {
                if (baseline.Removed) throw BoardTaskErrors.Fail("task_removed", $"task '{keyId}' is removed");
                if (baseline.Archived) { result = new TaskLifecycleResult { TaskId = keyId, Rev = baseline.Rev, Status = baseline.Status, Stage = baseline.Stage, Flow = baseline.Flow }; return s; }
            }
            else if (!baseline.Archived) { result = new TaskLifecycleResult { TaskId = keyId, Rev = baseline.Rev, Status = baseline.Status, Stage = baseline.Stage, Flow = baseline.Flow }; return s; }
            var draft = TaskStateOps.Clone(baseline);
            TaskLifecycleEvents.Iso(now);
            OutboxEventDraft draftEvent;
            if (restore)
            {
                draft.Archived = false;
                draft.ArchivedAtMs = null;
                draftEvent = TaskLifecycleEvents.Unarchived(keyId, reason, now);
            }
            else
            {
                draft.Archived = true;
                draft.ArchivedAtMs = now;
                draftEvent = TaskLifecycleEvents.Archived(keyId, trigger, reason, now);
            }
            draft.Rev = baseline.Rev + 1;
            draft.UpdatedAtMs = now;
            draft.CardProjection = TaskCardBuilder.Build(draft, now);
            var planned = OutboxEngine.PlanAppend(baseline.Outbox, baseline.OutboxBytes, baseline.NextLocalSeq, baseline.OutboxGeneration, baseline.OutboxMaxEvents, baseline.OutboxMaxBytes, SourceGrainKey, StreamId, new[] { draftEvent }, null, "system", null, now, normalizedCommandId);
            draft.Outbox.AddRange(planned.Events);
            draft.NextLocalSeq = planned.NextLocalSeq;
            draft.OutboxBytes = planned.NewBytes;
            draft.OutboxGeneration = planned.NewGeneration;
            BoardStateOps.AddCommandResult(draft.CommandResults, new CommandResultState
            {
                CommandId = normalizedCommandId, Operation = restore ? "unarchive" : "archive", PayloadHash = payloadHash, ResultCode = "ok", TaskId = keyId, ParentId = null,
                TaskRev = draft.Rev, TreeRev = 0, SiblingRank = 0, Status = draft.Status, AtMs = now,
            });
            beforeState = baseline;
            afterState = draft;
            TaskStateOps.Assign(s, draft);
            result = new TaskLifecycleResult { TaskId = keyId, Rev = draft.Rev, Status = draft.Status, Stage = draft.Stage, Flow = draft.Flow, EventTypes = new List<string> { draftEvent.EventType } };
            return s;
        }).ConfigureAwait(true);
        if (!replayed && beforeState is not null && afterState is not null) await SyncDelayedScheduleAsync(beforeState, afterState, normalizedCommandId, restore ? "task_restored" : "task_archived").ConfigureAwait(true);
        return result ?? throw BoardTaskErrors.Fail("archive_failed", "archive command produced no result");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TaskLifecycleResult> MarkRemovedAsync(string commandId, string? reason, bool restore, long nowMs)
    {
        var keyId = TaskId;
        var normalizedCommandId = BoardTaskValidation.ValidateCommandId(commandId);
        var payloadHash = TaskLifecycleHash.Compute(new { op = restore ? "restore" : "remove", normalizedCommandId, keyId, reason });
        TaskLifecycleResult? result = null;
        TaskState? beforeState = null;
        TaskState? afterState = null;
        var replayed = false;
        await _state.PerformUpdate(s =>
        {
            var now = nowMs > 0 ? nowMs : NowMs;
            if (string.IsNullOrEmpty(s.TaskId)) throw BoardTaskErrors.Fail("task_not_found", $"task '{keyId}' does not exist");
            var baseline = TaskStateOps.NormalizeCopy(s, keyId, now);
            if (baseline.CommandResults is not null && baseline.CommandResults.TryGetValue(normalizedCommandId, out var existing))
            {
                if (!string.Equals(existing.PayloadHash, payloadHash, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("idempotency_conflict", $"commandId '{normalizedCommandId}' was used with a different payload");
                result = new TaskLifecycleResult { TaskId = keyId, Rev = existing.TaskRev, Status = baseline.Status, Stage = baseline.Stage, Flow = baseline.Flow, Replayed = true };
                replayed = true;
                return s;
            }
            if (!restore)
            {
                if (baseline.Archived) throw BoardTaskErrors.Fail("task_archived", $"task '{keyId}' is archived");
                if (baseline.Removed) { result = new TaskLifecycleResult { TaskId = keyId, Rev = baseline.Rev, Status = baseline.Status, Stage = baseline.Stage, Flow = baseline.Flow }; return s; }
            }
            else if (!baseline.Removed) { result = new TaskLifecycleResult { TaskId = keyId, Rev = baseline.Rev, Status = baseline.Status, Stage = baseline.Stage, Flow = baseline.Flow }; return s; }
            var draft = TaskStateOps.Clone(baseline);
            OutboxEventDraft draftEvent;
            if (restore)
            {
                draft.Removed = false;
                draft.RemovedAtMs = null;
                draftEvent = TaskLifecycleEvents.Restored(keyId, reason, now);
            }
            else
            {
                draft.Removed = true;
                draft.RemovedAtMs = now;
                draftEvent = TaskLifecycleEvents.Removed(keyId, reason, now);
            }
            draft.Rev = baseline.Rev + 1;
            draft.UpdatedAtMs = now;
            draft.CardProjection = TaskCardBuilder.Build(draft, now);
            var planned = OutboxEngine.PlanAppend(baseline.Outbox, baseline.OutboxBytes, baseline.NextLocalSeq, baseline.OutboxGeneration, baseline.OutboxMaxEvents, baseline.OutboxMaxBytes, SourceGrainKey, StreamId, new[] { draftEvent }, null, "system", null, now, normalizedCommandId);
            draft.Outbox.AddRange(planned.Events);
            draft.NextLocalSeq = planned.NextLocalSeq;
            draft.OutboxBytes = planned.NewBytes;
            draft.OutboxGeneration = planned.NewGeneration;
            BoardStateOps.AddCommandResult(draft.CommandResults, new CommandResultState
            {
                CommandId = normalizedCommandId, Operation = restore ? "restore" : "remove", PayloadHash = payloadHash, ResultCode = "ok", TaskId = keyId, ParentId = null,
                TaskRev = draft.Rev, TreeRev = 0, SiblingRank = 0, Status = draft.Status, AtMs = now,
            });
            beforeState = baseline;
            afterState = draft;
            TaskStateOps.Assign(s, draft);
            result = new TaskLifecycleResult { TaskId = keyId, Rev = draft.Rev, Status = draft.Status, Stage = draft.Stage, Flow = draft.Flow, EventTypes = new List<string> { draftEvent.EventType } };
            return s;
        }).ConfigureAwait(true);
        if (!replayed && beforeState is not null && afterState is not null) await SyncDelayedScheduleAsync(beforeState, afterState, normalizedCommandId, restore ? "task_restored" : "task_removed").ConfigureAwait(true);
        return result ?? throw BoardTaskErrors.Fail("remove_failed", "remove command produced no result");
    }
}

public sealed class BoardGrain : Grain, IBoardGrain
{
    private readonly IGrainFactory _grains;

    public BoardGrain(IGrainFactory grains)
    {
        _grains = grains;
    }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private string SourceGrainKey => TeamKeys.BoardKey(TeamId);
    private const string StreamId = "board";
    private IBoardStateGrain Worker => _grains.GetGrain<IBoardStateGrain>(this.GetPrimaryKeyString());

    private async Task EnsureRegisteredAsync(string sourceGrainKey, string streamId)
    {
        try
        {
            var directory = _grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey(TeamId));
            await directory.EnsureRegisteredAsync(sourceGrainKey, streamId).ConfigureAwait(true);
        }
        catch (Exception ex)
        {
            throw BoardTaskErrors.Fail("directory_unavailable", $"retryable=true;retryAfterMs=1000;{ex.Message}");
        }
    }

    private static async Task<T> OutboxAware<T>(Func<Task<T>> call)
    {
        try { return await call().ConfigureAwait(true); }
        catch (Exception ex)
        {
            var contract = OutboxContractErrors.Find(ex);
            if (contract is not null && !ReferenceEquals(contract, ex)) ExceptionDispatchInfo.Capture(contract).Throw();
            throw;
        }
    }

    public async Task<string> CreateRootTaskAsync(string title)
    {
        if (string.IsNullOrWhiteSpace(title)) throw new ArgumentException("title 不能为空", nameof(title));
        var request = new TaskCreateRequest { CommandId = $"legacy-{Guid.NewGuid():N}", Title = title.Trim(), Kind = "impl", Weight = 2, Status = "todo" };
        var result = await CreateTaskAsync(request).ConfigureAwait(true);
        return result.TaskId;
    }

    public async Task<TaskCreateResult> CreateTaskAsync(TaskCreateRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        _ = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        _ = BoardTaskHash.Create(request);
        var parentIdPreview = BoardTaskValidation.NormalizeParentId(request.ParentId);
        for (var attempt = 0; attempt < 64; attempt++)
        {
            var expectedTaskId = await Worker.PreviewCreateTaskIdAsync(parentIdPreview).ConfigureAwait(true);
            await EnsureRegisteredAsync(SourceGrainKey, StreamId).ConfigureAwait(true);
            await EnsureRegisteredAsync(TeamKeys.TaskKey(TeamId, expectedTaskId), $"task:{expectedTaskId}").ConfigureAwait(true);
            try
            {
                return await OutboxAware(() => Worker.CreateTaskAsync(request, expectedTaskId)).ConfigureAwait(true);
            }
            catch (Exception ex) when (BoardTaskErrors.CodeOf(ex) == "create_id_conflict")
            {
            }
        }
        throw BoardTaskErrors.Fail("create_contention", "retryable=true;retryAfterMs=50;create_id_conflict_exhausted");
    }

    public async Task<MoveTaskResult> MoveTaskAsync(MoveTaskRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        await EnsureRegisteredAsync(SourceGrainKey, StreamId).ConfigureAwait(true);
        return await OutboxAware(() => Worker.MoveTaskAsync(request)).ConfigureAwait(true);
    }

    public async Task<TreeSkeletonResult> GetTreeSkeletonAsync(TreeQuery query) => await Worker.GetTreeSkeletonAsync(query).ConfigureAwait(true);

    public async Task<BoardProjectionResult> ApplyTaskProjectionAsync(TaskProjectionUpdate request) => await OutboxAware(() => Worker.ApplyTaskProjectionAsync(request)).ConfigureAwait(true);

    public async Task<BoardState> GetBoardAsync() => await Worker.GetBoardAsync().ConfigureAwait(true);

    public async Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes) => await OutboxAware(() => Worker.TakeOutboxSnapshotAsync(leaseId, maxEvents, maxBytes)).ConfigureAwait(true);

    public async Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null) =>
        await OutboxAware(() => Worker.AckOutboxAsync(batchId, receipts, payloadHashes, generation, leaseId)).ConfigureAwait(true);

    private static List<string> CollectSubtree(BoardState state, string rootTaskId)
    {
        var ids = new List<string>();
        var queue = new Queue<string>();
        queue.Enqueue(rootTaskId);
        while (queue.Count > 0)
        {
            var id = queue.Dequeue();
            if (!state.Nodes.ContainsKey(id) || ids.Contains(id)) continue;
            ids.Add(id);
            if (state.ChildrenOrder.TryGetValue(id, out var children))
                foreach (var child in children) if (state.Nodes.ContainsKey(child)) queue.Enqueue(child);
        }
        return ids;
    }

    private async Task RegisterBoardAndTasksAsync(IEnumerable<string> taskIds)
    {
        await EnsureRegisteredAsync(SourceGrainKey, StreamId).ConfigureAwait(true);
        foreach (var id in taskIds.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal))
            await EnsureRegisteredAsync(TeamKeys.TaskKey(TeamId, id), $"task:{id}").ConfigureAwait(true);
    }

    public async Task<BoardLifecycleResult> RemoveTaskAsync(TaskRemoveRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        _ = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var taskId = BoardTaskValidation.ValidateTaskId(request.TaskId);
        var state = await Worker.GetBoardAsync().ConfigureAwait(true);
        var subtree = CollectSubtree(state, taskId);
        if (state.Nodes.TryGetValue(taskId, out var target) && !target.RemovedMarker && !target.ArchivedMarker)
        {
            foreach (var other in state.Nodes.Values)
            {
                if (other.TaskId == taskId || other.RemovedMarker || other.ArchivedMarker) continue;
                var otherState = await _grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey(TeamId, other.TaskId)).GetAsync().ConfigureAwait(true);
                if (otherState.PreTask is not null && otherState.PreTask.Contains(taskId, StringComparer.Ordinal))
                    throw BoardTaskErrors.Fail("task_referenced", $"task '{taskId}' is referenced by PreTask of '{other.TaskId}'");
            }
        }
        if (request.ExpectedRev.HasValue)
        {
            var rootTask = await _grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey(TeamId, taskId)).GetAsync().ConfigureAwait(true);
            if (!string.IsNullOrEmpty(rootTask.TaskId) && rootTask.Rev != request.ExpectedRev.Value) throw BoardTaskErrors.Fail("rev_conflict", $"expected rev {request.ExpectedRev.Value}, current {rootTask.Rev}");
        }        var wholePre = await Worker.PrecheckRemoveReferencesAsync(new TaskRemoveReferenceRequest { RootTaskId = taskId }).ConfigureAwait(true);
        if (!wholePre.Safe) throw BoardTaskErrors.Fail("task_referenced", $"task subtree is referenced by {string.Join(",", wholePre.References.Select(r => r.ReferrerTaskId).Distinct())}");        await RegisterBoardAndTasksAsync(subtree).ConfigureAwait(true);
        return await OutboxAware(() => Worker.RemoveTaskAsync(request)).ConfigureAwait(true);
    }

    public async Task<BoardLifecycleResult> ArchiveTaskAsync(TaskArchiveRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        _ = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var taskId = BoardTaskValidation.ValidateTaskId(request.TaskId);
        var state = await Worker.GetBoardAsync().ConfigureAwait(true);
        var subtree = CollectSubtree(state, taskId);
        if (request.ExpectedRev.HasValue)
        {
            var rootTask = await _grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey(TeamId, taskId)).GetAsync().ConfigureAwait(true);
            if (!string.IsNullOrEmpty(rootTask.TaskId) && rootTask.Rev != request.ExpectedRev.Value) throw BoardTaskErrors.Fail("rev_conflict", $"expected rev {request.ExpectedRev.Value}, current {rootTask.Rev}");
        }        await RegisterBoardAndTasksAsync(subtree).ConfigureAwait(true);
        return await OutboxAware(() => Worker.ArchiveTaskAsync(request)).ConfigureAwait(true);
    }

    public async Task<BoardLifecycleResult> RestoreTaskAsync(TaskRestoreRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        _ = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var taskId = BoardTaskValidation.ValidateTaskId(request.TaskId);
        var state = await Worker.GetBoardAsync().ConfigureAwait(true);
        var subtree = CollectSubtree(state, taskId);
        await RegisterBoardAndTasksAsync(subtree).ConfigureAwait(true);
        return await OutboxAware(() => Worker.RestoreTaskAsync(request)).ConfigureAwait(true);
    }

    public async Task<BoardLifecycleResult> PurgeTaskAsync(TaskPurgeRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        _ = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        await EnsureRegisteredAsync(SourceGrainKey, StreamId).ConfigureAwait(true);
        return await OutboxAware(() => Worker.PurgeTaskAsync(request)).ConfigureAwait(true);
    }

    public async Task<BoardLifecycleResult> BoardInitAsync(BoardInitRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        _ = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        await EnsureRegisteredAsync(SourceGrainKey, StreamId).ConfigureAwait(true);
        return await OutboxAware(() => Worker.BoardInitAsync(request)).ConfigureAwait(true);
    }

    public async Task<BoardLifecycleResult> BoardMaintainAsync(BoardMaintainRequest request) =>
        await Worker.BoardMaintainAsync(request ?? new BoardMaintainRequest()).ConfigureAwait(true);
    private async Task RegisterBoardAndPlannedTasksAsync(IEnumerable<string> ids)
    {
        await EnsureRegisteredAsync(SourceGrainKey, StreamId).ConfigureAwait(true);
        foreach (var id in ids.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal)) await EnsureRegisteredAsync(TeamKeys.TaskKey(TeamId, id), $"task:{id}").ConfigureAwait(true);
    }

    public async Task<TaskBatchResult> ArchiveTaskBatchAsync(TaskBatchArchiveRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        _ = BoardTaskValidation.ValidateCommandId(request.CommandId); _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var root = BoardTaskValidation.ValidateTaskId(request.RootTaskId); var bs = request.BatchSize ?? BoardTaskBatchLimits.DefaultBatchSize;
        if (bs < 1 || bs > BoardTaskBatchLimits.MaxArchiveBatchSize) throw BoardTaskErrors.Fail("invalid_batch_size", $"batchSize must be 1..{BoardTaskBatchLimits.MaxArchiveBatchSize}");
        var state = await Worker.GetBoardAsync().ConfigureAwait(true);
        if (!state.Nodes.ContainsKey(root)) throw BoardTaskErrors.Fail("task_not_found", $"task '{root}' not found");
        var planned = request.ExpectedTaskIds is not null ? request.ExpectedTaskIds.ToList() : CollectSubtree(state, root).Where(id => !state.Nodes[id].ArchivedMarker && !state.Nodes[id].RemovedMarker).Take(bs).ToList();
        if (planned.Count > bs) throw BoardTaskErrors.Fail("invalid_batch_size", "planned batch exceeds batchSize");
        await RegisterBoardAndPlannedTasksAsync(planned).ConfigureAwait(true);
        var d = new TaskBatchArchiveRequest { CommandId = request.CommandId, RootTaskId = request.RootTaskId, BatchSize = request.BatchSize, ExpectedTreeRev = request.ExpectedTreeRev, ExpectedNodeRev = request.ExpectedNodeRev, ExpectedTaskIds = request.ExpectedTaskIds, PlannedTaskIds = planned, Trigger = request.Trigger, Reason = request.Reason, ActorSessionId = request.ActorSessionId, ActorKind = request.ActorKind, ActorMemberId = request.ActorMemberId };
        return await OutboxAware(() => Worker.ArchiveTaskBatchAsync(d)).ConfigureAwait(true);
    }

    public async Task<TaskBatchResult> RemoveTaskBatchAsync(TaskBatchRemoveRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        _ = BoardTaskValidation.ValidateCommandId(request.CommandId); _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        var root = BoardTaskValidation.ValidateTaskId(request.RootTaskId); var bs = request.BatchSize ?? BoardTaskBatchLimits.DefaultBatchSize;
        if (bs < 1 || bs > BoardTaskBatchLimits.MaxRemoveBatchSize) throw BoardTaskErrors.Fail("invalid_batch_size", $"batchSize must be 1..{BoardTaskBatchLimits.MaxRemoveBatchSize}");
        var state = await Worker.GetBoardAsync().ConfigureAwait(true);
        if (!state.Nodes.ContainsKey(root)) throw BoardTaskErrors.Fail("task_not_found", $"task '{root}' not found");
        var planned = request.ExpectedTaskIds is not null ? request.ExpectedTaskIds.ToList() : CollectSubtree(state, root).Where(id => !state.Nodes[id].RemovedMarker && !state.Nodes[id].ArchivedMarker).Take(bs).ToList();
        if (planned.Count > bs) throw BoardTaskErrors.Fail("invalid_batch_size", "planned batch exceeds batchSize");
        await RegisterBoardAndPlannedTasksAsync(planned).ConfigureAwait(true);
        var d = new TaskBatchRemoveRequest { CommandId = request.CommandId, RootTaskId = request.RootTaskId, BatchSize = request.BatchSize, ExpectedTreeRev = request.ExpectedTreeRev, ExpectedNodeRev = request.ExpectedNodeRev, ExpectedTaskIds = request.ExpectedTaskIds, PlannedTaskIds = planned, Reason = request.Reason, ActorSessionId = request.ActorSessionId, ActorKind = request.ActorKind, ActorMemberId = request.ActorMemberId };
        return await OutboxAware(() => Worker.RemoveTaskBatchAsync(d)).ConfigureAwait(true);
    }

    public async Task<TaskSubtreePageResult> GetSubtreePageAsync(TaskSubtreePageRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        return await Worker.GetSubtreePageAsync(request).ConfigureAwait(true);
    }

    public async Task<TaskRemoveReferenceResult> PrecheckRemoveReferencesAsync(TaskRemoveReferenceRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        return await Worker.PrecheckRemoveReferencesAsync(request).ConfigureAwait(true);
    }
}

public sealed class TaskGrain : Grain, ITaskGrain
{
    private readonly IGrainFactory _grains;

    public TaskGrain(IGrainFactory grains)
    {
        _grains = grains;
    }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private string TaskId => TeamKeys.TaskIdOfKey(this.GetPrimaryKeyString());
    private string SourceGrainKey => TeamKeys.TaskKey(TeamId, TaskId);
    private string StreamId => $"task:{TaskId}";
    private ITaskStateGrain Worker => _grains.GetGrain<ITaskStateGrain>(this.GetPrimaryKeyString());

    private async Task EnsureRegisteredAsync()
    {
        try
        {
            var directory = _grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey(TeamId));
            await directory.EnsureRegisteredAsync(SourceGrainKey, StreamId).ConfigureAwait(true);
        }
        catch (Exception ex)
        {
            throw BoardTaskErrors.Fail("directory_unavailable", $"retryable=true;retryAfterMs=1000;{ex.Message}");
        }
    }

    private static async Task<T> OutboxAware<T>(Func<Task<T>> call)
    {
        try { return await call().ConfigureAwait(true); }
        catch (Exception ex)
        {
            var contract = OutboxContractErrors.Find(ex);
            if (contract is not null && !ReferenceEquals(contract, ex)) ExceptionDispatchInfo.Capture(contract).Throw();
            throw;
        }
    }

    public async Task<TaskState> InitializeAsync(string title) => await OutboxAware(() => Worker.InitializeAsync(title)).ConfigureAwait(true);

    public async Task<TaskState> RenameAsync(string title) => await OutboxAware(() => Worker.RenameAsync(title)).ConfigureAwait(true);

    public async Task<TaskState> GetAsync() => await Worker.GetAsync().ConfigureAwait(true);

    public async Task<TaskState> InitializeCreatedAsync(TaskInitializeRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        if (request.Title is null) throw BoardTaskErrors.Fail("invalid_title", "title is required");
        var requestId = BoardTaskValidation.ValidateTaskId(request.TaskId);
        if (!string.Equals(TaskId, requestId, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("task_key_mismatch", "request taskId does not match grain key");
        _ = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        _ = BoardTaskHash.Init(request);
        await EnsureRegisteredAsync().ConfigureAwait(true);
        return await OutboxAware(() => Worker.InitializeCreatedAsync(request)).ConfigureAwait(true);
    }

    public async Task<TaskCardProjectionState> GetCardAsync() => await Worker.GetCardAsync().ConfigureAwait(true);

    public async Task<TaskUpdateResult> UpdateTaskFieldsAsync(TaskFieldPatchRequest request)
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var requestId = BoardTaskValidation.ValidateTaskId(request.TaskId);
        if (!string.Equals(TaskId, requestId, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("task_key_mismatch", "request taskId does not match grain key");
        _ = BoardTaskValidation.ValidateCommandId(request.CommandId);
        _ = BoardTaskActor.Normalize(request.ActorSessionId, request.ActorKind, request.ActorMemberId);
        _ = BoardTaskHash.TaskPatch(request);
        await EnsureRegisteredAsync().ConfigureAwait(true);
        var result = await OutboxAware(() => Worker.UpdateTaskFieldsAsync(request)).ConfigureAwait(true);
        await SyncCardProjectionAsync().ConfigureAwait(true);
        return result;
    }

    public async Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes) => await OutboxAware(() => Worker.TakeOutboxSnapshotAsync(leaseId, maxEvents, maxBytes)).ConfigureAwait(true);

    public async Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null) =>
        await OutboxAware(() => Worker.AckOutboxAsync(batchId, receipts, payloadHashes, generation, leaseId)).ConfigureAwait(true);

    private async Task<TaskLifecycleResult> ExecuteLifecycleAsync<TRequest>(TRequest request, string taskId, string commandId, string? actorSessionId, string? actorKind, string? actorMemberId, Func<ITaskStateGrain, Task<TaskLifecycleResult>> invoke) where TRequest : notnull
    {
        if (request is null) throw BoardTaskErrors.Fail("invalid_request", "request is required");
        var requestId = BoardTaskValidation.ValidateTaskId(taskId);
        if (!string.Equals(TaskId, requestId, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("task_key_mismatch", "request taskId does not match grain key");
        _ = BoardTaskValidation.ValidateCommandId(commandId);
        _ = BoardTaskActor.Normalize(actorSessionId, actorKind, actorMemberId);
        await EnsureRegisteredAsync().ConfigureAwait(true);
        var result = await OutboxAware(() => invoke(Worker)).ConfigureAwait(true);
        await SyncCardProjectionAsync().ConfigureAwait(true);
        try
        {
            var board = await _grains.GetGrain<IBoardStateGrain>(TeamKeys.BoardKey(TeamId)).GetBoardAsync().ConfigureAwait(true);
            if (board.Nodes.TryGetValue(TaskId, out var node) && board.ChildrenOrder.TryGetValue(TaskId, out var childOrder) && childOrder.Any(id => board.Nodes.ContainsKey(id) && !board.Nodes[id].RemovedMarker))
            {
                var children = childOrder.Where(id => board.Nodes.ContainsKey(id) && !board.Nodes[id].RemovedMarker).ToList();
                if (children.Count > 0)
                {
                    result.SubtreeReview = new SubtreeReviewInfo
                    {
                        TaskId = TaskId, ChildCount = children.Count, ChildIds = children,
                        UnclosedCount = children.Count(id => !string.Equals(board.Nodes[id].StatusShort, "completed", StringComparison.Ordinal)),
                    };
                }
            }
        }
        catch (Exception) { }
        return result;
    }

    private async Task SyncCardProjectionAsync()
    {
        try
        {
            var card = await OutboxAware(() => Worker.GetCardAsync()).ConfigureAwait(true);
            if (card is null || string.IsNullOrEmpty(card.TaskId)) return;
            var index = _grains.GetGrain<ITaskCardIndexGrain>(TaskCardIndexOps.Key(TeamId));
            await index.ApplyCardProjectionAsync(card).ConfigureAwait(true);
        }
        catch (Exception)
        {
        }
    }

    public async Task<TaskLifecycleResult> ChangeTaskAsync(TaskFieldPatchRequest request) =>
        await ExecuteLifecycleAsync(request, request?.TaskId ?? "", request?.CommandId ?? "", request?.ActorSessionId, request?.ActorKind, request?.ActorMemberId, worker => worker.ChangeTaskAsync(request!)).ConfigureAwait(true);

    public async Task<TaskLifecycleResult> StartTaskAsync(TaskStartRequest request) =>
        await ExecuteLifecycleAsync(request, request?.TaskId ?? "", request?.CommandId ?? "", request?.ActorSessionId, request?.ActorKind, request?.ActorMemberId, worker => worker.StartTaskAsync(request!)).ConfigureAwait(true);

    public async Task<TaskLifecycleResult> ProgressTaskAsync(TaskProgressRequest request) =>
        await ExecuteLifecycleAsync(request, request?.TaskId ?? "", request?.CommandId ?? "", request?.ActorSessionId, request?.ActorKind, request?.ActorMemberId, worker => worker.ProgressTaskAsync(request!)).ConfigureAwait(true);

    public async Task<TaskLifecycleResult> SubmitTaskAsync(TaskSubmitRequest request) =>
        await ExecuteLifecycleAsync(request, request?.TaskId ?? "", request?.CommandId ?? "", request?.ActorSessionId, request?.ActorKind, request?.ActorMemberId, worker => worker.SubmitTaskAsync(request!)).ConfigureAwait(true);

    public async Task<TaskLifecycleResult> CompleteTaskAsync(TaskSubmitRequest request) =>
        await ExecuteLifecycleAsync(request, request?.TaskId ?? "", request?.CommandId ?? "", request?.ActorSessionId, request?.ActorKind, request?.ActorMemberId, worker => worker.CompleteTaskAsync(request!)).ConfigureAwait(true);

    public async Task<TaskLifecycleResult> AcceptTaskAsync(TaskAcceptRequest request) =>
        await ExecuteLifecycleAsync(request, request?.TaskId ?? "", request?.CommandId ?? "", request?.ActorSessionId, request?.ActorKind, request?.ActorMemberId, worker => worker.AcceptTaskAsync(request!)).ConfigureAwait(true);

    public async Task<TaskLifecycleResult> ReopenTaskAsync(TaskReopenRequest request) =>
        await ExecuteLifecycleAsync(request, request?.TaskId ?? "", request?.CommandId ?? "", request?.ActorSessionId, request?.ActorKind, request?.ActorMemberId, worker => worker.ReopenTaskAsync(request!)).ConfigureAwait(true);

    public async Task<TaskLifecycleResult> StageToTaskAsync(TaskStageToRequest request) =>
        await ExecuteLifecycleAsync(request, request?.TaskId ?? "", request?.CommandId ?? "", request?.ActorSessionId, request?.ActorKind, request?.ActorMemberId, worker => worker.StageToTaskAsync(request!)).ConfigureAwait(true);

    public async Task<TaskLifecycleResult> ArrangeTaskAsync(TaskArrangeRequest request) =>
        await ExecuteLifecycleAsync(request, request?.TaskId ?? "", request?.CommandId ?? "", request?.ActorSessionId, request?.ActorKind, request?.ActorMemberId, worker => worker.ArrangeTaskAsync(request!)).ConfigureAwait(true);
}
