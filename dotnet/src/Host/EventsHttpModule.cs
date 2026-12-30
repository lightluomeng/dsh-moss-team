using System.Globalization;
using System.Net;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Orleans;

namespace DshMossTeam.Host;

public static class EventsBffTestHooks
{
    public static Action<string>? AttachmentCountObserver { get; set; }

    public static void Reset() { AttachmentCountObserver = null; }
}

public static class EventsHttpModule
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public static IEndpointRouteBuilder MapDshMossTeamEvents(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/v1/teams/{teamId}/events/long-poll", (Func<HttpContext, Task<IResult>>)LongPollAsync);
        endpoints.MapGet("/v1/teams/{teamId}/events/snapshot", (Func<HttpContext, Task<IResult>>)SnapshotAsync);
        return endpoints;
    }

    public static IEndpointRouteBuilder MapDshMossTeamBff(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapDshMossTeamPendingDeliveries();
        endpoints.MapDshMossTeamEvents();
        return endpoints;
    }

    private static bool Authorize(HttpContext ctx)
    {
        var ip = ctx.Connection.RemoteIpAddress;
        if (ip is not null && !IPAddress.IsLoopback(ip)) return false;
        var options = ctx.RequestServices.GetService<HooksOptions>();
        if (options is null) return false;
        var header = ctx.Request.Headers.Authorization.ToString();
        if (!header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) return false;
        var token = header["Bearer ".Length..].Trim();
        if (token.Length == 0) return false;
        return TokenUtil.FixedEquals(options.PanelToken, token) || TokenUtil.FixedEquals(options.AdminToken, token) || TokenUtil.FixedEquals(options.AdapterToken, token);
    }

    private static bool IsLoopback(HttpContext ctx)
    {
        var ip = ctx.Connection.RemoteIpAddress;
        return ip is null || IPAddress.IsLoopback(ip);
    }

    private static IResult Error(int status, string code, string message, bool retryable, int? retryAfterMs = null)
    {
        var error = ToolJson.Map(("code", code), ("message", message), ("retryable", retryable));
        if (retryAfterMs.HasValue) error["retryAfterMs"] = retryAfterMs.Value;
        return Results.Json(ToolJson.Map(("error", error)), JsonOptions, statusCode: status);
    }

    private static bool TryTeam(HttpContext ctx, out string teamId)
    {
        teamId = (string)(ctx.Request.RouteValues["teamId"] ?? "");
        try { teamId = TeamPathPolicy.ValidateTeamId(teamId); return true; }
        catch { return false; }
    }

    private static bool TryOptionalLong(HttpContext ctx, string name, out long? value)
    {
        value = null;
        if (!ctx.Request.Query.TryGetValue(name, out var raw) || raw.Count == 0) return true;
        var text = raw[0];
        if (string.IsNullOrWhiteSpace(text)) return true;
        if (!long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) || parsed < 0) return false;
        value = parsed;
        return true;
    }

    private static bool TryBoundedInt(HttpContext ctx, string name, int defaultValue, int min, int max, out int value)
    {
        value = defaultValue;
        if (!ctx.Request.Query.TryGetValue(name, out var raw) || raw.Count == 0) return true;
        if (!int.TryParse(raw[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) || parsed < min || parsed > max) return false;
        value = parsed;
        return true;
    }

    private static ITeamEventFeedGrain Feed(HttpContext ctx, string teamId) =>
        ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<ITeamEventFeedGrain>(TeamKeys.EventsFeedKey(teamId));

    private static async Task<IResult> SnapshotRequiredAsync(ITeamEventFeedGrain feed)
    {
        var status = await feed.GetStatusAsync().ConfigureAwait(false);
        var rev = status.FeedSeq;
        return Results.Json(ToolJson.Map(
            ("incarnation", status.Incarnation), ("rev", rev), ("fromRev", 0L), ("toRev", 0L),
            ("events", Array.Empty<object>()), ("nextCursor", (string?)null), ("hasMore", false), ("truncated", false),
            ("omittedCount", 0), ("fullSnapshotRequired", true), ("snapshotCursor", rev.ToString(CultureInfo.InvariantCulture))), JsonOptions, statusCode: 200);
    }

    private static async Task<IResult> LongPollAsync(HttpContext ctx)
    {
        if (!IsLoopback(ctx)) return Error(403, "loopback_required", "仅允许回环地址访问", false);
        if (!Authorize(ctx)) return Error(401, "unauthorized", "缺少或无效的认证令牌", false);
        if (!TryTeam(ctx, out var teamId)) return Error(400, "invalid_params", "teamId 非法", false);
        if (!TryOptionalLong(ctx, "sinceRev", out var sinceRev)) return Error(400, "invalid_params", "sinceRev 必须是非负整数", false);
        if (!TryBoundedInt(ctx, "waitMs", 25000, 0, TeamEventLimits.MaxWaitMs, out var waitMs)) return Error(400, "invalid_params", "waitMs 必须在 0..30000 之间", false);
        if (!TryBoundedInt(ctx, "limit", 64, 1, TeamEventLimits.MaxReadLimit, out var limit)) return Error(400, "invalid_params", "limit 必须在 1..256 之间", false);
        var incarnation = ctx.Request.Query["incarnation"].FirstOrDefault();
        if (string.IsNullOrWhiteSpace(incarnation)) incarnation = null;
        var feed = Feed(ctx, teamId);
        var perf = ctx.RequestServices.GetService<DebugPerfObserver>();
        var perfOn = perf?.Enabled == true;
        var perfStarted = perfOn ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        try
        {
            if (sinceRev is null || incarnation is null) { if (perfOn) perf!.Record("longpoll", "snapshot-required", "ok", 0); return await SnapshotRequiredAsync(feed).ConfigureAwait(false); }
            var waiterId = "bff-" + Guid.NewGuid().ToString("N");
            using var registration = ctx.RequestAborted.Register(() =>
            {
                try { _ = feed.CancelWaitAsync(waiterId); } catch { }
            });
            var result = await feed.WaitForEventsAsync(new TeamEventWaitRequest
            {
                Incarnation = incarnation, SinceFeedSeq = sinceRev, WaitMs = waitMs, Limit = limit, WaiterId = waiterId,
            }).ConfigureAwait(false);
            if (perfOn)
            {
                var elapsed = System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds;
                var outcome = ctx.RequestAborted.IsCancellationRequested ? "disconnected" : string.Equals(result.ErrorCode, TeamEventErrorCodes.WaiterLimit, StringComparison.Ordinal) ? "waiter-limit" : result.TimedOut ? "timeout" : result.Events.Count > 0 ? "events" : result.FullSnapshotRequired ? "snapshot-required" : "empty";
                perf!.Record("longpoll", "wait", outcome, elapsed, errors: result.FullSnapshotRequired ? 0 : (result.ErrorCode is null ? 0 : 1), timeouts: result.TimedOut ? 1 : 0, rows: result.Events.Count, bytes: result.Events.Count * 256L);
            }
            if (ctx.RequestAborted.IsCancellationRequested) return Results.Empty;
            if (string.Equals(result.ErrorCode, TeamEventErrorCodes.WaiterLimit, StringComparison.Ordinal))
                return Error(429, "waiter_limit_exceeded", "长轮询等待者已达上限，请稍后重试", true, 1000);
            if (result.FullSnapshotRequired) return await SnapshotRequiredAsync(feed).ConfigureAwait(false);
            var events = result.Events.Select(EventPreviewMap).ToList();
            var slow = result.HasMore && events.Count >= limit;
            if (slow)
            {
                return Results.Json(ToolJson.Map(
                    ("incarnation", result.Incarnation), ("rev", result.Rev), ("fromRev", result.FromFeedSeq), ("toRev", result.ToFeedSeq),
                    ("events", events), ("nextCursor", result.NextCursor), ("hasMore", true), ("truncated", true),
                    ("omittedCount", Math.Max(0, result.Rev - result.ToFeedSeq)),
                    ("fullSnapshotRequired", true), ("snapshotCursor", result.Rev.ToString(CultureInfo.InvariantCulture))), JsonOptions, statusCode: 200);
            }
            long fromRev = events.Count > 0 ? result.FromFeedSeq : sinceRev.Value;
            long toRev = events.Count > 0 ? result.ToFeedSeq : (result.TimedOut ? result.Rev : sinceRev.Value);
            var nextCursor = result.NextCursor ?? sinceRev.Value.ToString(CultureInfo.InvariantCulture);
            return Results.Json(ToolJson.Map(
                ("incarnation", result.Incarnation), ("rev", result.Rev), ("fromRev", fromRev), ("toRev", toRev),
                ("events", events), ("nextCursor", nextCursor), ("hasMore", false), ("truncated", false),
                ("omittedCount", 0), ("fullSnapshotRequired", false), ("snapshotCursor", (string?)null)), JsonOptions, statusCode: 200);
        }
        catch (OutboxContractException ex)
        {
            if (perfOn) perf!.Record("longpoll", "wait", "invalid", System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds, errors: 1);
            return Error(400, ex.Code, "长轮询参数或游标非法", false);
        }
        catch (Exception)
        {
            if (perfOn) perf!.Record("longpoll", "wait", "unavailable", System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds, errors: 1);
            return Error(503, "events_feed_unavailable", "事件流暂不可用", true);
        }
    }

    private static async Task<IResult> SnapshotAsync(HttpContext ctx)
    {
        if (!IsLoopback(ctx)) return Error(403, "loopback_required", "仅允许回环地址访问", false);
        if (!Authorize(ctx)) return Error(401, "unauthorized", "缺少或无效的认证令牌", false);
        if (!TryTeam(ctx, out var teamId)) return Error(400, "invalid_params", "teamId 非法", false);
        if (!TryOptionalLong(ctx, "sinceRev", out _)) return Error(400, "invalid_params", "sinceRev 必须是非负整数", false);
        if (ctx.Request.Query.TryGetValue("cursor", out var cursorValues) && cursorValues.Count > 0 && !string.IsNullOrWhiteSpace(cursorValues[0]))
        {
            if (!long.TryParse(cursorValues[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out var cursorRev) || cursorRev < 0)
                return Error(400, "invalid_params", "cursor 非法", false);
        }
        try
        {
            var grains = ctx.RequestServices.GetRequiredService<IGrainFactory>();
            var reads = new ProgressiveReads(grains);
            var (snapshot, status, allCards) = await reads.AcquireListSnapshotAsync(teamId, ctx.RequestAborted).ConfigureAwait(false);
            var graph = BuildGraph(allCards);
            var visibleAll = allCards.Where(c => !c.Archived && !c.Removed).ToList();
            var visibleCards = visibleAll.Take(ReadModelLimits.MaxCardsPerPage).ToList();
            var taskCards = new List<object>();
            foreach (var card in visibleCards)
            {
                var count = await CountAttachmentsAsync(grains, teamId, card.TaskId).ConfigureAwait(false);
                taskCards.Add(MapTaskCard(card, graph, count));
            }
            var board = ToolJson.Map(
                ("teamId", teamId), ("treeRev", snapshot.Board.TreeRev), ("totalNodes", snapshot.Board.TotalNodes),
                ("visibleNodes", snapshot.Board.VisibleNodes), ("rootCount", snapshot.Board.RootCount), ("rootTaskIds", snapshot.Board.RootTaskIds));
            var digest = ToolJson.Map(
                ("treeRev", snapshot.TreeDigest.TreeRev), ("totalNodes", snapshot.TreeDigest.TotalNodes), ("visibleNodes", snapshot.TreeDigest.VisibleNodes),
                ("rootCount", snapshot.TreeDigest.RootCount), ("archivedCount", snapshot.TreeDigest.ArchivedCount), ("removedCount", snapshot.TreeDigest.RemovedCount),
                ("blockedCount", snapshot.TreeDigest.BlockedCount), ("unassignedCount", snapshot.TreeDigest.UnassignedCount),
                ("unfinishedCount", snapshot.TreeDigest.UnfinishedCount), ("completedCount", snapshot.TreeDigest.CompletedCount),
                ("maxDepth", snapshot.TreeDigest.MaxDepth), ("byStatus", snapshot.TreeDigest.ByStatus), ("byKind", snapshot.TreeDigest.ByKind),
                ("byStage", snapshot.TreeDigest.ByStage), ("digestHash", snapshot.TreeDigest.DigestHash));
            var focus = ToolJson.Map(
                ("totalVisible", snapshot.Focus.TotalVisible), ("readyCount", snapshot.Focus.ReadyCount), ("inProcessCount", snapshot.Focus.InProcessCount),
                ("blockedCount", snapshot.Focus.BlockedCount), ("waitingCount", snapshot.Focus.WaitingCount), ("todoCount", snapshot.Focus.TodoCount),
                ("completedCount", snapshot.Focus.CompletedCount), ("unassignedCount", snapshot.Focus.UnassignedCount), ("delayedCount", snapshot.Focus.DelayedCount),
                ("readyTaskIds", snapshot.Focus.ReadyTaskIds), ("blockedTaskIds", snapshot.Focus.BlockedTaskIds), ("inProcessTaskIds", snapshot.Focus.InProcessTaskIds),
                ("maxGroupTaskIds", snapshot.Focus.MaxGroupTaskIds));
            var discussion = ToolJson.Map(
                ("available", snapshot.Discussion.Available), ("hasActiveRound", snapshot.Discussion.HasActiveRound), ("round", snapshot.Discussion.Round),
                ("revision", snapshot.Discussion.Revision), ("status", snapshot.Discussion.Status), ("mode", snapshot.Discussion.Mode),
                ("totalCount", snapshot.Discussion.TotalCount), ("pendingCount", snapshot.Discussion.PendingCount),
                ("awaitingLeaderCount", snapshot.Discussion.AwaitingLeaderCount), ("updatedAtMs", snapshot.Discussion.UpdatedAtMs));
            var data = ToolJson.Map(
                ("incarnation", status.FeedIncarnation), ("rev", status.ThroughFeedSeq), ("cursor", status.ThroughFeedSeq.ToString(CultureInfo.InvariantCulture)),
                ("snapshot", ToolJson.Map(("board", board), ("taskCards", taskCards), ("treeDigest", digest), ("focus", focus), ("discussion", discussion))),
                ("truncated", visibleAll.Count > visibleCards.Count), ("omittedCount", Math.Max(0, visibleAll.Count - visibleCards.Count)));
            return Results.Json(data, JsonOptions, statusCode: 200);
        }
        catch (ProgressiveReadException ex)
        {
            var status = ex.Code switch
            {
                "read_model_incarnation_changed" => 409,
                "read_model_cursor_invalid" => 400,
                _ => 503,
            };
            return Error(status, ex.Code, "读模型未就绪或已失效，请重建", true);
        }
        catch (Exception ex) when (AttachmentErrors.Find(ex) is not null)
        {
            return Error(503, "read_model_stale", "附件索引暂不可用，无法确认附件计数", true);
        }
        catch (OperationCanceledException)
        {
            return Results.Empty;
        }
        catch (Exception)
        {
            return Error(503, "read_model_unavailable", "读模型暂不可用", true);
        }
    }

    private sealed class SubtreeStats
    {
        public int Descendants { get; set; }
        public int OpenDescendants { get; set; }
        public int UnownedOpen { get; set; }
        public int Blocked { get; set; }
    }

    private sealed class CardGraph
    {
        public List<ProjectedTaskCard> All { get; init; } = new();
        public Dictionary<string, ProjectedTaskCard> ById { get; init; } = new(StringComparer.Ordinal);
        public Dictionary<string, List<ProjectedTaskCard>> Children { get; init; } = new(StringComparer.Ordinal);
        public Dictionary<string, SubtreeStats> Stats { get; init; } = new(StringComparer.Ordinal);
    }

    private static async Task<int> CountAttachmentsAsync(IGrainFactory grains, string teamId, string taskId)
    {
        EventsBffTestHooks.AttachmentCountObserver?.Invoke(taskId);
        var index = grains.GetGrain<IAttachmentTaskIndexGrain>(AttachmentTaskIndexKeys.IndexKey(teamId, taskId));
        var count = await index.CountAsync(DiscussionActor.System()).ConfigureAwait(false);
        if (count is null) throw AttachmentErrors.Fail("attachment_index_unavailable", 503, "attachment index returned no count");
        return count.Count;
    }

    private static CardGraph BuildGraph(IEnumerable<ProjectedTaskCard> cards)
    {
        var all = cards.ToList();
        var byId = all.ToDictionary(c => c.TaskId, StringComparer.Ordinal);
        var children = new Dictionary<string, List<ProjectedTaskCard>>(StringComparer.Ordinal);
        foreach (var card in all)
        {
            if (string.IsNullOrEmpty(card.ParentId) || !byId.ContainsKey(card.ParentId!) || card.Removed) continue;
            if (!children.TryGetValue(card.ParentId!, out var list)) children[card.ParentId!] = list = new List<ProjectedTaskCard>();
            list.Add(card);
        }
        foreach (var list in children.Values) list.Sort((a, b) => a.SiblingRank != b.SiblingRank ? a.SiblingRank.CompareTo(b.SiblingRank) : string.CompareOrdinal(a.TaskId, b.TaskId));
        var stats = all.Where(c => !c.Removed).ToDictionary(c => c.TaskId, _ => new SubtreeStats(), StringComparer.Ordinal);
        foreach (var card in all.Where(c => !c.Removed).OrderByDescending(c => c.Depth).ThenBy(c => c.TaskId, StringComparer.Ordinal))
        {
            if (string.IsNullOrEmpty(card.ParentId) || !stats.TryGetValue(card.ParentId!, out var parent)) continue;
            var self = stats[card.TaskId];
            var open = !card.Archived && card.Status != "completed";
            parent.Descendants += 1 + self.Descendants;
            parent.OpenDescendants += (open ? 1 : 0) + self.OpenDescendants;
            parent.UnownedOpen += (open && string.IsNullOrWhiteSpace(card.Agent) ? 1 : 0) + self.UnownedOpen;
            parent.Blocked += (!card.Archived && card.Blocked ? 1 : 0) + self.Blocked;
        }
        return new CardGraph { All = all, ById = byId, Children = children, Stats = stats };
    }

    private static string? NullableText(string? value) => string.IsNullOrEmpty(value) ? null : value;
    private static string NormalizeStatus(string? status) => status is "inprocess" or "completed" ? status : "todo";

    private static Dictionary<string, object?>? MapProjectedEvent(ProjectedTaskEvent? evt)
    {
        if (evt is null) return null;
        var preview = string.IsNullOrEmpty(evt.DiscussionMode) ? evt.EventType : evt.EventType + ":" + evt.DiscussionMode;
        return ToolJson.Map(("eventId", evt.EventId), ("type", evt.EventType), ("at", ToolJson.Iso(evt.OccurredAtMs)), ("by", NullableText(evt.By)),
            ("summary", evt.EventType), ("preview", preview), ("truncated", false));
    }

    private static Dictionary<string, object?> MapTaskCard(ProjectedTaskCard card, CardGraph graph, int attachmentsCount)
    {
        graph.Stats.TryGetValue(card.TaskId, out var stats);
        var children = graph.Children.TryGetValue(card.TaskId, out var kids) ? kids : new List<ProjectedTaskCard>();
        var top = children.Take(3).Select(c => (object)ToolJson.Map(("id", c.TaskId), ("title", c.TitleShort), ("status", NormalizeStatus(c.Status)), ("kind", NullableText(c.Kind)))).ToList();
        var openChildren = children.Count(c => !c.Archived && c.Status != "completed");
        var blocked = (!card.Archived && card.Blocked ? 1 : 0) + (stats?.Blocked ?? 0);
        var digest = ToolJson.Map(
            ("parentId", NullableText(card.ParentId)), ("childrenCount", children.Count), ("openChildrenCount", openChildren),
            ("descendantCount", stats?.Descendants ?? 0), ("openDescendantCount", stats?.OpenDescendants ?? 0), ("unownedOpenCount", stats?.UnownedOpen ?? 0),
            ("blockedCount", blocked), ("topChildren", top), ("hasMoreChildren", children.Count > top.Count));
        var waitFor = (card.WaitFor ?? new List<string>()).Where(w => w is "user" or "leader" or "member").Distinct(StringComparer.Ordinal).ToList();
        var assignTo = !string.IsNullOrWhiteSpace(card.Agent) ? card.Agent : !string.IsNullOrWhiteSpace(card.OwnerMemberId) ? card.OwnerMemberId : NullableText(card.OwnerSessionId);
        var weight = card.Weight is >= 1 and <= 5 ? (int?)card.Weight : null;
        return ToolJson.Map(
            ("id", card.TaskId), ("title", card.TitleShort), ("titleTruncated", card.TitleShort.Length >= 120),
            ("descPreview", ToolJson.Map(("text", card.DescPreview ?? ""), ("truncated", card.DescPreviewTruncated))),
            ("status", NormalizeStatus(card.Status)), ("kind", NullableText(card.Kind)), ("weight", weight), ("flow", NullableText(card.Flow)),
            ("stage", NullableText(card.Stage)), ("assignTo", assignTo), ("agent", NullableText(card.Agent)), ("attachmentsCount", attachmentsCount),
            ("blocked", card.Blocked), ("waitFor", waitFor), ("latestEvent", MapProjectedEvent(card.LatestEvent)),
            ("updatedAt", ToolJson.Iso(card.UpdatedAtMs)), ("treeDigest", digest));
    }

    private static string EventTaskId(TeamEventRecord record)
    {
        if (!string.IsNullOrWhiteSpace(record.AggregateId)) return record.AggregateId;
        if (record.StreamId.StartsWith("task:", StringComparison.Ordinal)) return record.StreamId[5..];
        try
        {
            using var doc = JsonDocument.Parse(record.PayloadJson);
            if (doc.RootElement.TryGetProperty("taskId", out var task) && task.ValueKind == JsonValueKind.String) return task.GetString() ?? "";
        }
        catch { }
        return "";
    }

    private static string EventPreviewText(TeamEventRecord record)
    {
        try
        {
            using var doc = JsonDocument.Parse(record.PayloadJson);
            var root = doc.RootElement;
            foreach (var name in new[] { "titleShort", "commentPreview", "progressPreview", "valuePreview", "reasonPreview", "verdict", "status", "toStage", "fromStage" })
            {
                if (root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(value.GetString()))
                {
                    var text = value.GetString()!;
                    return text.Length <= 120 ? text : text[..120];
                }
            }
        }
        catch { }
        return record.EventType;
    }

    private static string? EventBy(TeamEventRecord record)
    {
        var actor = record.Actor;
        if (actor is null) return null;
        if (!string.IsNullOrWhiteSpace(actor.DisplayName)) return actor.DisplayName;
        if (!string.IsNullOrWhiteSpace(actor.MemberId)) return actor.MemberId;
        if (!string.IsNullOrWhiteSpace(actor.SessionId)) return actor.Kind + ":" + actor.SessionId;
        return null;
    }

    private static Dictionary<string, object?> EventPreviewMap(TeamEventRecord record) => ToolJson.Map(
        ("eventId", record.EventId), ("type", record.EventType), ("at", ToolJson.Iso(record.OccurredAtMs)), ("by", EventBy(record)),
        ("summary", record.EventType), ("preview", EventPreviewText(record)), ("taskId", NullableText(EventTaskId(record))),
        ("panelVisible", record.PanelVisible), ("truncated", false));
}
