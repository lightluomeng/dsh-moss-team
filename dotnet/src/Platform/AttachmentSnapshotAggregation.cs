namespace DshMossTeam.Platform;

public sealed class AttachmentSnapshotAggregationResult
{
    public bool Complete { get; init; }
    public int AttachedCount { get; init; }
    public IReadOnlyList<(string TaskId, AttachmentListItem Item)> Items { get; init; } = [];
}

public static class AttachmentSnapshotAggregator
{
    public const int MaxTasks = 256;
    public const int MaxReady = 1000;
    public const int MaxSeen = 1000;
    public const int MaxPagesPerTask = 20;

    public static async Task<AttachmentSnapshotAggregationResult> AggregateAsync(IReadOnlyList<string> taskIds, Func<string, string?, Task<AttachmentListPage?>> listPage, CancellationToken ct = default)
    {
        var complete = true;
        var overflow = false;
        var totalSeen = 0;
        var items = new List<(string TaskId, AttachmentListItem Item)>();
        if (taskIds.Count > MaxTasks) complete = false;
        foreach (var taskId in taskIds.Take(MaxTasks))
        {
            ct.ThrowIfCancellationRequested();
            if (overflow) break;
            string? cursor = null;
            var pages = 0;
            while (true)
            {
                if (++pages > MaxPagesPerTask || totalSeen >= MaxSeen) { complete = false; break; }
                AttachmentListPage? page;
                try { page = await listPage(taskId, cursor).ConfigureAwait(false); }
                catch { complete = false; break; }
                if (page is null) { complete = false; break; }
                foreach (var item in page.Items)
                {
                    if (totalSeen >= MaxSeen) { complete = false; break; }
                    totalSeen++;
                    if (!string.Equals(item.Status, "ready", StringComparison.Ordinal)) continue;
                    if (items.Count >= MaxReady) { complete = false; overflow = true; break; }
                    items.Add((taskId, item));
                }
                if (overflow) break;
                if (!page.HasMore) break;
                if (string.IsNullOrWhiteSpace(page.NextCursor)) { complete = false; break; }
                cursor = page.NextCursor;
            }
        }
        return new AttachmentSnapshotAggregationResult { Complete = complete, AttachedCount = items.Count, Items = items };
    }
}
