using System.Text;

namespace DshMossTeam.Platform;

public static class BoardTaskQueries
{
    private const int CursorVersion = 1;

    public static TreeSkeletonResult BuildTreeSkeleton(BoardState state, TreeQuery query)
    {
        if (query is null) throw BoardTaskErrors.Fail("invalid_tree_query", "query is required");
        var depth = query.Depth;
        var limit = query.Limit;
        if (depth < 1 || depth > 8) throw BoardTaskErrors.Fail("invalid_tree_query", "depth must be 1..8");
        if (limit < 1 || limit > 1000) throw BoardTaskErrors.Fail("invalid_tree_query", "limit must be 1..1000");
        var rootTaskId = query.RootTaskId is null ? null : BoardTaskValidation.NormalizeParentId(query.RootTaskId);
        var offset = 0;
        if (!string.IsNullOrEmpty(query.Cursor)) (offset, rootTaskId) = DecodeCursor(query.Cursor!, state.TreeRev, depth, rootTaskId, query.IncludeArchived, query.IncludeRemoved);
        var nodes = state.Nodes ?? new Dictionary<string, BoardNode>();
        var childrenOrder = state.ChildrenOrder ?? new Dictionary<string, List<string>>();
        var rootIds = state.RootIds ?? new List<string>();
        if (rootTaskId is not null)
        {
            if (!nodes.TryGetValue(rootTaskId, out var rootNode)) throw BoardTaskErrors.Fail("task_not_found", $"root task '{rootTaskId}' not found");
            if (rootNode.RemovedMarker && !query.IncludeRemoved) throw BoardTaskErrors.Fail("task_not_found", $"root task '{rootTaskId}' is removed");
            if (rootNode.ArchivedMarker && !query.IncludeArchived) throw BoardTaskErrors.Fail("task_not_found", $"root task '{rootTaskId}' is archived");
        }
        var roots = rootTaskId is null ? rootIds : new List<string> { rootTaskId };
        var visited = new HashSet<string>(StringComparer.Ordinal);
        var total = 0;
        var page = new List<TreeNodeSkeleton>(Math.Min(limit, 256));
        Traverse(roots, 1);
        var hasMore = total > offset + page.Count;
        var nextCursor = hasMore ? EncodeCursor(state.TreeRev, offset + page.Count, depth, rootTaskId, query.IncludeArchived, query.IncludeRemoved) : null;
        return new TreeSkeletonResult
        {
            TreeRev = state.TreeRev,
            Nodes = page,
            NextCursor = nextCursor,
            HasMore = hasMore,
            Truncated = hasMore,
            OmittedCount = Math.Max(0, total - offset - page.Count),
            TotalVisible = total,
        };

        void Traverse(List<string> ids, int level)
        {
            foreach (var id in ids)
            {
                if (!nodes.TryGetValue(id, out var node)) continue;
                if (!visited.Add(id)) continue;
                if (node.RemovedMarker && !query.IncludeRemoved) continue;
                if (node.ArchivedMarker && !query.IncludeArchived) continue;
                var index = total++;
                if (index >= offset && page.Count < limit)
                {
                    var childCount = 0;
                    if (childrenOrder.TryGetValue(id, out var children))
                    {
                        foreach (var childId in children)
                        {
                            if (nodes.TryGetValue(childId, out var child) && !child.RemovedMarker) childCount++;
                        }
                    }
                    page.Add(new TreeNodeSkeleton
                    {
                        TaskId = node.TaskId,
                        ParentId = node.ParentId,
                        SiblingRank = node.SiblingRank,
                        RootId = node.RootId,
                        Depth = level,
                        TitleShort = node.TitleShort ?? "",
                        Kind = node.Kind ?? "impl",
                        Weight = node.Weight,
                        StatusShort = node.StatusShort ?? "todo",
                        StageShort = node.StageShort ?? "",
                        Agent = node.Agent,
                        Blocked = node.Blocked,
                        Archived = node.ArchivedMarker,
                        Removed = node.RemovedMarker,
                        ChildCount = childCount,
                        FlowShort = node.FlowShort ?? "",
                    });
                }
                if (level < depth && childrenOrder.TryGetValue(id, out var childIds))
                {
                    Traverse(childIds, level + 1);
                }
            }
        }
    }

    private static string EncodeCursor(long treeRev, int offset, int depth, string? rootTaskId, bool includeArchived, bool includeRemoved)
    {
        var payload = $"{CursorVersion}|{treeRev}|{offset}|{depth}|{rootTaskId ?? ""}|{(includeArchived ? 1 : 0)}|{(includeRemoved ? 1 : 0)}";
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(payload)).Replace('+', '-').Replace('/', '_').TrimEnd('=');
    }

    private static (int Offset, string? RootTaskId) DecodeCursor(string cursor, long treeRev, int depth, string? rootTaskId, bool includeArchived, bool includeRemoved)
    {
        string payload;
        try
        {
            var text = cursor.Replace('-', '+').Replace('_', '/');
            while (text.Length % 4 != 0) text += "=";
            payload = Encoding.UTF8.GetString(Convert.FromBase64String(text));
        }
        catch
        {
            throw BoardTaskErrors.Fail("cursor_invalid", "tree cursor is invalid");
        }
        var parts = payload.Split('|');
        if (parts.Length != 7 || parts[0] != CursorVersion.ToString()) throw BoardTaskErrors.Fail("cursor_invalid", "tree cursor is invalid");
        if (!long.TryParse(parts[1], out var cursorTreeRev) || cursorTreeRev != treeRev) throw BoardTaskErrors.Fail("cursor_stale", "tree cursor is stale for current treeRev");
        if (!int.TryParse(parts[2], out var offset) || offset < 0) throw BoardTaskErrors.Fail("cursor_invalid", "tree cursor is invalid");
        if (!int.TryParse(parts[3], out var cursorDepth) || cursorDepth != depth) throw BoardTaskErrors.Fail("cursor_invalid", "tree cursor does not match query depth");
        var cursorRoot = parts[4].Length == 0 ? null : parts[4];
        if (!string.Equals(cursorRoot, rootTaskId, StringComparison.Ordinal)) throw BoardTaskErrors.Fail("cursor_invalid", "tree cursor does not match query root");
        var cursorArchived = parts[5] == "1";
        var cursorRemoved = parts[6] == "1";
        if (cursorArchived != includeArchived || cursorRemoved != includeRemoved) throw BoardTaskErrors.Fail("cursor_invalid", "tree cursor does not match query flags");
        return (offset, rootTaskId);
    }
}
