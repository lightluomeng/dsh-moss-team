using DshMossTeam.Platform;
using Orleans;

namespace DshMossTeam.Host;

public sealed class ProgressiveReadException : Exception
{
    public string Code { get; }

    public bool Retryable { get; }

    public ProgressiveReadException(string code, string message, bool retryable = true) : base(message)
    {
        Code = code;
        Retryable = retryable;
    }
}

public sealed class ProgressiveReads
{
    private readonly IGrainFactory _grains;

    public ProgressiveReads(IGrainFactory grains)
    {
        _grains = grains;
    }

    public static string IndexKey(string teamId) => TaskCardIndexOps.Key(teamId);

    private ITaskCardIndexGrain Index(string teamId) => _grains.GetGrain<ITaskCardIndexGrain>(IndexKey(teamId));

    public async Task<TaskCardIndexStatus> EnsureFreshStatusAsync(string teamId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        ProjectionSyncResult sync;
        try
        {
            sync = await Index(teamId).SyncFromFeedAsync(new ProjectionSyncRequest
            {
                MaxPages = ReadModelLimits.MaxSyncPages,
                PageEvents = ReadModelLimits.MaxSyncPageEventsEffective,
            }).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception)
        {
            throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
        }
        ct.ThrowIfCancellationRequested();
        if (sync is null) throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
        if (sync.Stale || !string.IsNullOrEmpty(sync.ErrorCode))
        {
            var reason = sync.ErrorCode ?? sync.StaleReason ?? "stale";
            throw new ProgressiveReadException("read_model_stale", $"读模型尚未同步到当前 Feed：{reason}（through={sync.ThroughFeedSeq}, feed={sync.FeedSeq}）", true);
        }
        TaskCardIndexStatus status;
        try
        {
            status = await Index(teamId).GetStatusAsync().ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception)
        {
            throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
        }
        ct.ThrowIfCancellationRequested();
        if (status is null || !status.Built || status.Stale || string.IsNullOrEmpty(status.Incarnation) || string.IsNullOrEmpty(status.FeedIncarnation))
            throw new ProgressiveReadException("read_model_stale", $"读模型尚未就绪：{status?.StaleReason ?? "not_built"}", true);
        BoardState board;
        ReadModelSnapshot head;
        try
        {
            board = await _grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync().ConfigureAwait(false);
            head = await Index(teamId).GetSnapshotAsync(1).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception)
        {
            throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
        }
        ct.ThrowIfCancellationRequested();
        if (board.TreeRev != head.Board.TreeRev || board.Nodes.Count != head.Board.TotalNodes)
        {
            ProjectionRebuildResult rebuilt;
            try
            {
                rebuilt = await Index(teamId).RebuildAsync(new ProjectionRebuildRequest()).ConfigureAwait(false);
                status = await Index(teamId).GetStatusAsync().ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception)
            {
                throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
            }
            ct.ThrowIfCancellationRequested();
            if (rebuilt is null || !rebuilt.Success || status is null || !status.Built || status.Stale || string.IsNullOrEmpty(status.FeedIncarnation))
                throw new ProgressiveReadException("read_model_stale", $"读模型尚未同步：{rebuilt?.StaleReason ?? status?.StaleReason ?? "rebuild_failed"}", true);
        }
        return status;
    }

    public async Task<ReadModelSnapshot> AcquireSnapshotAsync(string teamId, int maxCards = ReadModelLimits.MaxCardsPerPage, CancellationToken ct = default)
    {
        var acquired = await AcquireSnapshotWithStatusAsync(teamId, maxCards, ct).ConfigureAwait(false);
        return acquired.Snapshot;
    }

    public async Task<(ReadModelSnapshot Snapshot, TaskCardIndexStatus Status)> AcquireSnapshotWithStatusAsync(string teamId, int maxCards = ReadModelLimits.MaxCardsPerPage, CancellationToken ct = default)
    {
        var limit = Math.Clamp(maxCards, 1, ReadModelLimits.MaxCardsPerPage);
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var status = await EnsureFreshStatusAsync(teamId, ct).ConfigureAwait(false);
            ReadModelSnapshot snapshot;
            try
            {
                snapshot = await Index(teamId).GetSnapshotAsync(limit).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception)
            {
                throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
            }
            ct.ThrowIfCancellationRequested();
            if (snapshot.Stale) throw new ProgressiveReadException("read_model_stale", $"读模型尚未同步：{snapshot.StaleReason ?? "stale"}", true);
            if (!string.Equals(snapshot.Incarnation, status.FeedIncarnation, StringComparison.Ordinal)
                || snapshot.FeedSeq != status.ThroughFeedSeq || snapshot.Rev != status.ThroughFeedSeq)
            {
                if (attempt == 0) continue;
                throw new ProgressiveReadException("read_model_incarnation_changed", "读模型快照与当前 incarnation/ThroughFeedSeq 不一致，请重建", true);
            }
            return (snapshot, status);
        }
        throw new ProgressiveReadException("read_model_incarnation_changed", "读模型快照与当前 incarnation/ThroughFeedSeq 不一致，请重建", true);
    }

    public async Task<List<ProjectedTaskCard>> ListAllCardsAsync(string teamId, CancellationToken ct = default)
    {
        await EnsureFreshStatusAsync(teamId, ct).ConfigureAwait(false);
        return await ReadAllCardsCoreAsync(teamId, ct).ConfigureAwait(false);
    }

    public async Task<(ReadModelSnapshot Snapshot, TaskCardIndexStatus Status, List<ProjectedTaskCard> Cards)> AcquireListSnapshotAsync(string teamId, CancellationToken ct = default)
    {
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var status = await EnsureFreshStatusAsync(teamId, ct).ConfigureAwait(false);
            ReadModelSnapshot snapshot;
            List<ProjectedTaskCard> cards;
            TaskCardIndexStatus after;
            try
            {
                snapshot = await Index(teamId).GetSnapshotAsync(1).ConfigureAwait(false);
                cards = await ReadAllCardsCoreAsync(teamId, ct).ConfigureAwait(false);
                after = await Index(teamId).GetStatusAsync().ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (ProgressiveReadException)
            {
                throw;
            }
            catch (Exception)
            {
                throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
            }
            ct.ThrowIfCancellationRequested();
            if (snapshot.Stale) throw new ProgressiveReadException("read_model_stale", $"读模型尚未同步：{snapshot.StaleReason ?? "stale"}", true);
            if (!string.Equals(snapshot.Incarnation, status.FeedIncarnation, StringComparison.Ordinal)
                || snapshot.FeedSeq != status.ThroughFeedSeq || snapshot.Rev != status.ThroughFeedSeq)
            {
                if (attempt == 0) continue;
                throw new ProgressiveReadException("read_model_incarnation_changed", "读模型快照与当前 incarnation/ThroughFeedSeq 不一致，请重建", true);
            }
            if (after.Incarnation != status.Incarnation || after.FeedIncarnation != status.FeedIncarnation || after.ThroughFeedSeq != status.ThroughFeedSeq
                || after.RebuiltAtMs != status.RebuiltAtMs || after.Stale)
            {
                if (attempt == 0) continue;
                throw new ProgressiveReadException("read_model_incarnation_changed", "读模型在分页快照读取期间发生变化，请重试", true);
            }
            return (snapshot, status, cards);
        }
        throw new ProgressiveReadException("read_model_incarnation_changed", "读模型在分页快照读取期间发生变化，请重试", true);
    }

    private async Task<List<ProjectedTaskCard>> ReadAllCardsCoreAsync(string teamId, CancellationToken ct)
    {
        var cards = new List<ProjectedTaskCard>();
        string? cursor = null;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        for (var pageIndex = 0; pageIndex < 128; pageIndex++)
        {
            TaskCardPage page;
            try
            {
                page = await Index(teamId).ListCardsAsync(new TaskCardListQuery
                {
                    Cursor = cursor,
                    Limit = ReadModelLimits.MaxCardsPerPage,
                    IncludeArchived = true,
                    IncludeRemoved = true,
                }).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (OutboxContractException ex)
            {
                throw new ToolParamException(ex.Code, ex.Message);
            }
            catch (Exception)
            {
                throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
            }
            ct.ThrowIfCancellationRequested();
            cards.AddRange(page.Cards);
            if (!page.HasMore) return cards;
            if (string.IsNullOrEmpty(page.NextCursor) || !seen.Add(page.NextCursor!))
                throw new ProgressiveReadException("read_model_cursor_invalid", "读模型分页游标异常", true);
            cursor = page.NextCursor;
        }
        throw new ProgressiveReadException("read_model_card_limit", "读模型卡片数量超过单次渐进读上限", true);
    }

    public async Task<TaskCardPage> ListCardsAsync(string teamId, TaskCardListQuery query, CancellationToken ct = default)
    {
        await EnsureFreshStatusAsync(teamId, ct).ConfigureAwait(false);
        try
        {
            return await Index(teamId).ListCardsAsync(query).ConfigureAwait(false);
        }
        catch (OutboxContractException ex)
        {
            throw new ToolParamException(ex.Code, ex.Message);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception)
        {
            throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
        }
    }

    public async Task<RecentEventsPage> GetRecentEventsAsync(string teamId, RecentEventsQuery query, CancellationToken ct = default)
    {
        await EnsureFreshStatusAsync(teamId, ct).ConfigureAwait(false);
        try
        {
            return await Index(teamId).GetRecentEventsAsync(query).ConfigureAwait(false);
        }
        catch (OutboxContractException ex)
        {
            throw new ToolParamException(ex.Code, ex.Message);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception)
        {
            throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
        }
    }

    public async Task<ProjectedTaskCard?> GetCardAsync(string teamId, string taskId, CancellationToken ct = default)
    {
        await EnsureFreshStatusAsync(teamId, ct).ConfigureAwait(false);
        try
        {
            return await Index(teamId).GetCardAsync(taskId).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception)
        {
            throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
        }
    }

    public async Task<ProjectedTurnSummary?> GetTurnAsync(string teamId, string sessionId, int limit = ReadModelLimits.MaxTurnEvents, CancellationToken ct = default)
    {
        await EnsureFreshStatusAsync(teamId, ct).ConfigureAwait(false);
        try
        {
            return await Index(teamId).GetTurnProjectionAsync(sessionId, limit).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception)
        {
            throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
        }
    }

    public async Task<List<AuditDomainFactInput>> GetAuditInputsAsync(string teamId, long afterFeedSeq, int limit = 200, CancellationToken ct = default)
    {
        await EnsureFreshStatusAsync(teamId, ct).ConfigureAwait(false);
        try
        {
            return await Index(teamId).GetAuditInputsAsync(afterFeedSeq, limit).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception)
        {
            throw new ProgressiveReadException("read_model_unavailable", "读模型暂不可用", true);
        }
    }
}
