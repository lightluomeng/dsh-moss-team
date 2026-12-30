using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Orleans;

namespace DshMossTeam.Host;

public sealed partial class ToolFacade
{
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
        public Dictionary<string, List<ProjectedTaskCard>> AllChildren { get; init; } = new(StringComparer.Ordinal);
        public Dictionary<string, SubtreeStats> Stats { get; init; } = new(StringComparer.Ordinal);
    }

    private static CardGraph BuildGraph(IEnumerable<ProjectedTaskCard> cards)
    {
        var all = cards.ToList();
        var byId = all.ToDictionary(c => c.TaskId, StringComparer.Ordinal);
        var children = new Dictionary<string, List<ProjectedTaskCard>>(StringComparer.Ordinal);
        var allChildren = new Dictionary<string, List<ProjectedTaskCard>>(StringComparer.Ordinal);
        foreach (var card in all)
        {
            if (string.IsNullOrEmpty(card.ParentId) || !byId.ContainsKey(card.ParentId!)) continue;
            if (!allChildren.TryGetValue(card.ParentId!, out var ac)) allChildren[card.ParentId!] = ac = new List<ProjectedTaskCard>();
            ac.Add(card);
            if (card.Removed) continue;
            if (!children.TryGetValue(card.ParentId!, out var cc)) children[card.ParentId!] = cc = new List<ProjectedTaskCard>();
            cc.Add(card);
        }
        foreach (var list in children.Values) list.Sort((a, b) => a.SiblingRank != b.SiblingRank ? a.SiblingRank.CompareTo(b.SiblingRank) : string.CompareOrdinal(a.TaskId, b.TaskId));
        foreach (var list in allChildren.Values) list.Sort((a, b) => a.SiblingRank != b.SiblingRank ? a.SiblingRank.CompareTo(b.SiblingRank) : string.CompareOrdinal(a.TaskId, b.TaskId));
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
        return new CardGraph { All = all, ById = byId, Children = children, AllChildren = allChildren, Stats = stats };
    }

    private static string? NullableText(string? value) => string.IsNullOrEmpty(value) ? null : value;

    private DiscussionActor AttachmentReader(ToolDispatchContext ctx) => DiscussionActor.Session(ctx.SessionId);

    private async Task<Dictionary<string, int>> LoadAttachmentCountsAsync(ToolDispatchContext ctx, IEnumerable<ProjectedTaskCard> cards)
    {
        var counts = new Dictionary<string, int>(StringComparer.Ordinal);
        var actor = AttachmentReader(ctx);
        foreach (var taskId in cards.Where(c => !c.Removed).Select(c => c.TaskId).Distinct(StringComparer.Ordinal))
        {
            try
            {
                var count = ReadModelTestHooks.AttachmentCountOverride is not null
                    ? await ReadModelTestHooks.AttachmentCountOverride(ctx.TeamId, taskId).ConfigureAwait(false)
                    : await _grains.GetGrain<IAttachmentTaskIndexGrain>(AttachmentTaskIndexKeys.IndexKey(ctx.TeamId, taskId)).CountAsync(actor).ConfigureAwait(false);
                counts[taskId] = count.Count;
            }
            catch (Exception ex) when (AttachmentErrors.Find(ex) is { Code: "forbidden" or "tags_forbidden" })
            {
                throw;
            }
            catch (Exception)
            {
                throw new ProgressiveReadException("read_model_stale", "附件索引暂不可用，无法确认附件计数", true);
            }
        }
        return counts;
    }

    private async Task<AttachmentListPage> LoadAttachmentPageAsync(ToolDispatchContext ctx, string taskId)
    {
        try
        {
            return ReadModelTestHooks.AttachmentListOverride is not null
                ? await ReadModelTestHooks.AttachmentListOverride(ctx.TeamId, taskId).ConfigureAwait(false)
                : await _grains.GetGrain<IAttachmentTaskIndexGrain>(AttachmentTaskIndexKeys.IndexKey(ctx.TeamId, taskId)).ListAsync(AttachmentReader(ctx), new AttachmentListQuery { Limit = 20 }).ConfigureAwait(false);
        }
        catch (Exception ex) when (AttachmentErrors.Find(ex) is { Code: "forbidden" or "tags_forbidden" })
        {
            throw;
        }
        catch (Exception)
        {
            throw new ProgressiveReadException("read_model_stale", "附件索引暂不可用，无法读取附件列表", true);
        }
    }

    private static Dictionary<string, object?> MapAttachmentItem(AttachmentListItem item) => ToolJson.Map(
        ("id", item.AttachmentId), ("attachmentId", item.AttachmentId), ("taskId", item.TaskId), ("version", item.Version), ("status", item.Status),
        ("name", item.Name), ("mime", item.Mime), ("size", item.Size), ("sha256", string.IsNullOrEmpty(item.Sha256) ? null : item.Sha256),
        ("tagIds", item.Tags.Select(t => t.TagId).ToList()),
        ("tags", item.Tags.Select(t => (object)ToolJson.Map(("tagId", t.TagId), ("label", t.Label))).ToList()),
        ("createdAt", string.IsNullOrEmpty(item.CreatedAt) ? null : item.CreatedAt), ("updatedAt", string.IsNullOrEmpty(item.UpdatedAt) ? null : item.UpdatedAt));

    private static Dictionary<string, object?>? MapProjectedEvent(ProjectedTaskEvent? evt)
    {
        if (evt is null) return null;
        var by = string.IsNullOrEmpty(evt.By) ? null : evt.By;
        var preview = string.IsNullOrEmpty(evt.DiscussionMode) ? evt.EventType : evt.EventType + ":" + evt.DiscussionMode;
        return ToolJson.Map(
            ("eventId", evt.EventId), ("type", evt.EventType), ("at", ToolJson.Iso(evt.OccurredAtMs)), ("by", by),
            ("summary", evt.EventType), ("preview", preview), ("truncated", false));
    }

    private static Dictionary<string, object?> MapTaskCard(ProjectedTaskCard card, CardGraph graph, IReadOnlyDictionary<string, int>? attachmentCounts = null)
    {
        graph.Stats.TryGetValue(card.TaskId, out var stats);
        var children = graph.Children.TryGetValue(card.TaskId, out var kids) ? kids : new List<ProjectedTaskCard>();
        var top = new List<object>();
        foreach (var child in children.Take(3).Where(c => !c.Removed))
            top.Add(ToolJson.Map(("id", child.TaskId), ("title", child.TitleShort), ("status", NormalizeStatus(child.Status)), ("kind", NullableText(child.Kind))));
        var openChildren = children.Count(c => !c.Removed && !c.Archived && c.Status != "completed");
        var blocked = (!card.Archived && card.Blocked ? 1 : 0) + (stats?.Blocked ?? 0);
        var digest = ToolJson.Map(
            ("parentId", NullableText(card.ParentId)), ("childrenCount", children.Count(c => !c.Removed)), ("openChildrenCount", openChildren),
            ("descendantCount", stats?.Descendants ?? 0), ("openDescendantCount", stats?.OpenDescendants ?? 0), ("unownedOpenCount", stats?.UnownedOpen ?? 0),
            ("blockedCount", blocked), ("topChildren", top), ("hasMoreChildren", children.Count(c => !c.Removed) > top.Count));
        var waitFor = (card.WaitFor ?? new List<string>()).Where(w => w is "user" or "leader" or "member").Distinct(StringComparer.Ordinal).ToList();
        var assignTo = !string.IsNullOrWhiteSpace(card.Agent) ? card.Agent : !string.IsNullOrWhiteSpace(card.OwnerMemberId) ? card.OwnerMemberId : NullableText(card.OwnerSessionId);
        var weight = card.Weight is >= 1 and <= 5 ? (int?)card.Weight : null;
        return ToolJson.Map(
            ("id", card.TaskId), ("title", card.TitleShort), ("titleTruncated", card.TitleShort.Length >= 120),
            ("descPreview", ToolJson.Map(("text", card.DescPreview ?? ""), ("truncated", card.DescPreviewTruncated))),
            ("status", NormalizeStatus(card.Status)), ("kind", NullableText(card.Kind)), ("weight", weight),
            ("flow", NullableText(card.Flow)), ("stage", NullableText(card.Stage)), ("assignTo", assignTo),
            ("agent", NullableText(card.Agent)), ("attachmentsCount", attachmentCounts is not null && attachmentCounts.TryGetValue(card.TaskId, out var attachments) ? attachments : 0), ("blocked", card.Blocked), ("waitFor", waitFor), ("mailbox", card.Mailbox),
            ("latestEvent", MapProjectedEvent(card.LatestEvent)), ("updatedAt", ToolJson.Iso(card.UpdatedAtMs)), ("treeDigest", digest));
    }

    private static string NormalizeStatus(string? status) => status is "inprocess" or "completed" ? status : "todo";

    private static Dictionary<string, object?> MapRecentEvent(ProjectedTaskEvent evt, CardGraph graph)
    {
        var title = evt.TaskId is not null && graph.ById.TryGetValue(evt.TaskId, out var card) ? card.TitleShort : "";
        var mode = string.IsNullOrEmpty(evt.DiscussionMode) ? evt.EventType : evt.EventType + ":" + evt.DiscussionMode;
        return ToolJson.Map(
            ("eventId", evt.EventId), ("nodeId", NullableText(evt.TaskId)), ("title", title), ("type", evt.EventType),
            ("at", ToolJson.Iso(evt.OccurredAtMs)), ("by", NullableText(evt.By)), ("summary", evt.EventType), ("preview", mode), ("truncated", false));
    }

    private static Dictionary<string, object?> MapRootDigest(CardGraph graph, IReadOnlyList<string> rootIds, string? parentId = null)
    {
        var roots = rootIds.Where(id => graph.ById.TryGetValue(id, out var c) && !c.Removed).Select(id => graph.ById[id]).ToList();
        int descendants = 0, openDescendants = 0, unowned = 0, blocked = 0;
        foreach (var root in roots)
        {
            var s = graph.Stats.TryGetValue(root.TaskId, out var st) ? st : new SubtreeStats();
            var open = !root.Archived && root.Status != "completed";
            descendants += 1 + s.Descendants;
            openDescendants += (open ? 1 : 0) + s.OpenDescendants;
            unowned += (open && string.IsNullOrWhiteSpace(root.Agent) ? 1 : 0) + s.UnownedOpen;
            blocked += (!root.Archived && root.Blocked ? 1 : 0) + s.Blocked;
        }
        var top = roots.Take(3).Select(r => (object)ToolJson.Map(("id", r.TaskId), ("title", r.TitleShort), ("status", NormalizeStatus(r.Status)), ("kind", NullableText(r.Kind)))).ToList();
        return ToolJson.Map(
            ("parentId", parentId), ("childrenCount", roots.Count), ("openChildrenCount", roots.Count(r => !r.Archived && r.Status != "completed")),
            ("descendantCount", descendants), ("openDescendantCount", openDescendants), ("unownedOpenCount", unowned), ("blockedCount", blocked),
            ("topChildren", top), ("hasMoreChildren", roots.Count > top.Count));
    }

    private static Dictionary<string, object?> MapTreeNode(ProjectedTaskCard card, int depth, CardGraph graph, ISet<string>? includedIds = null, IReadOnlyDictionary<string, int>? attachmentCounts = null)
    {
        var stats = graph.Stats.TryGetValue(card.TaskId, out var st) ? st : new SubtreeStats();
        var children = graph.Children.TryGetValue(card.TaskId, out var kids) ? kids : new List<ProjectedTaskCard>();
        var liveChildren = children.Where(c => !c.Removed).ToList();
        var hasMoreChildren = liveChildren.Any(c => includedIds is null || !includedIds.Contains(c.TaskId));
        var openChildren = children.Count(c => !c.Removed && !c.Archived && c.Status != "completed");
        var waitFor = (card.WaitFor ?? new List<string>()).Where(w => w is "user" or "leader" or "member").Distinct(StringComparer.Ordinal).ToList();
        var assignTo = !string.IsNullOrWhiteSpace(card.Agent) ? card.Agent : !string.IsNullOrWhiteSpace(card.OwnerMemberId) ? card.OwnerMemberId : NullableText(card.OwnerSessionId);
        var weight = card.Weight is >= 1 and <= 5 ? (int?)card.Weight : null;
        return ToolJson.Map(
            ("id", card.TaskId), ("title", card.TitleShort), ("titleTruncated", card.TitleShort.Length >= 120),
            ("kind", NullableText(card.Kind)), ("weight", weight), ("status", NormalizeStatus(card.Status)), ("stage", NullableText(card.Stage)),
            ("assignTo", assignTo), ("attachmentsCount", attachmentCounts is not null && attachmentCounts.TryGetValue(card.TaskId, out var attachments) ? attachments : 0), ("blocked", card.Blocked), ("waitFor", waitFor),
            ("parentId", NullableText(card.ParentId)), ("depth", depth), ("childrenCount", children.Count(c => !c.Removed)),
            ("openChildrenCount", openChildren), ("descendantCount", stats.Descendants), ("openDescendantCount", stats.OpenDescendants),
            ("hasMoreChildren", hasMoreChildren));
    }

    private async Task<object> SummaryAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var snapshot = await _reads.AcquireSnapshotAsync(ctx.TeamId).ConfigureAwait(false);
        var allCards = await _reads.ListAllCardsAsync(ctx.TeamId).ConfigureAwait(false);
        var graph = BuildGraph(allCards);
        var cardsLimit = Math.Clamp(ToolJson.OptionalInt(args, "cardsLimit") ?? 5, 0, 15);
        var eventsLimit = Math.Clamp(ToolJson.OptionalInt(args, "recentEventsLimit") ?? 5, 0, 20);
        var includeFocus = ToolJson.OptionalBool(args, "includeFocus") ?? false;
        var statuses = ToolJson.OptionalStringList(args, "statuses");
        var legacyStatus = ToolJson.OptionalString(args, "status");
        if (!string.IsNullOrWhiteSpace(legacyStatus))
        {
            statuses ??= new List<string>();
            if (legacyStatus is not ("all" or "active")) statuses.AddRange(legacyStatus.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));
        }
        var activeOnly = ToolJson.OptionalBool(args, "activeOnly") ?? false;
        var archivedOnly = ToolJson.OptionalBool(args, "archivedOnly") ?? false;
        var blocked = ToolJson.OptionalBool(args, "blocked");
        var parentId = ToolJson.OptionalStringOrNull(args, "parentId");
        var ids = ToolJson.OptionalStringList(args, "ids");
        var updateAfter = ToolJson.OptionalString(args, "updateAfter") is { Length: > 0 } afterRaw ? ToolJson.ParseIsoMs(afterRaw, "updateAfter") : (long?)null;
        IEnumerable<ProjectedTaskCard> scoped = allCards;
        if (!string.IsNullOrWhiteSpace(legacyStatus) && legacyStatus != "all") scoped = scoped.Where(c => !c.Removed);
        if (archivedOnly) scoped = scoped.Where(c => c.Archived);
        else if (!archivedOnly && !(statuses?.Contains("archived", StringComparer.Ordinal) ?? false)) scoped = scoped.Where(c => !c.Archived);
        if (activeOnly) scoped = scoped.Where(c => !c.Archived && !c.Removed);
        if (blocked.HasValue) scoped = scoped.Where(c => c.Blocked == blocked.Value);
        if (parentId is not null) scoped = scoped.Where(c => string.Equals(c.ParentId ?? "", parentId, StringComparison.Ordinal));
        if (ids is { Count: > 0 }) { var idSet = ids.ToHashSet(StringComparer.Ordinal); scoped = scoped.Where(c => idSet.Contains(c.TaskId)); }
        if (updateAfter.HasValue) scoped = scoped.Where(c => c.UpdatedAtMs > updateAfter.Value);
        if (statuses is { Count: > 0 })
        {
            var set = statuses.ToHashSet(StringComparer.Ordinal);
            scoped = scoped.Where(c => set.Contains(c.Status) || c.Archived && set.Contains("archived") || c.Removed && set.Contains("removed"));
        }
        var scopedList = scoped.ToList();
        var active = scopedList.Where(c => !c.Removed && !c.Archived).ToList();
        var archived = scopedList.Where(c => !c.Removed && c.Archived).ToList();
        var todo = active.Count(c => c.Status == "todo");
        var inprocess = active.Count(c => c.Status == "inprocess");
        var completed = active.Count(c => c.Status == "completed");
        var counts = ToolJson.Map(("todo", todo), ("inprocess", inprocess), ("completed", completed), ("archived", archived.Count), ("total", active.Count));
        var nonRemoved = allCards.Where(c => !c.Removed).ToList();
        var removed = allCards.Where(c => c.Removed).ToList();
        var totals = ToolJson.Map(("rows", allCards.Count), ("live", nonRemoved.Count), ("removed", removed.Count),
            ("completed", nonRemoved.Count(c => !c.Archived && c.Status == "completed")), ("active", nonRemoved.Count(c => !c.Archived && c.Status != "completed")),
            ("containers", nonRemoved.Count(c => TaskFlowCatalog.IsContainerKind(c.Kind))));
        var workInprocess = active.Count(c => c.Status == "inprocess" && !TaskFlowCatalog.IsContainerKind(c.Kind));
        var containers = active.Where(c => TaskFlowCatalog.IsContainerKind(c.Kind)).ToList();
        var leaves = active.Where(c => !(graph.Children.TryGetValue(c.TaskId, out var kids) && kids.Any(k => !k.Removed && !k.Archived))).ToList();
        var leafOpen = leaves.Where(c => c.Status != "completed").ToList();
        var stale = (int)Math.Max(0, (ToolJson.OptionalInt(args, "unblockedWithinHours") ?? 24));
        var focus = includeFocus ? await BuildFocusProgressiveAsync(ctx, graph, active, cardsLimit).ConfigureAwait(false)
            : ToolJson.Map(("needMe", Array.Empty<object>()), ("needUser", Array.Empty<object>()), ("ready", Array.Empty<object>()),
                ("waiting", Array.Empty<object>()), ("orphan", Array.Empty<object>()), ("blockedNoOwner", Array.Empty<object>()),
                ("stale", Array.Empty<object>()), ("justUnblocked", Array.Empty<object>()), ("mismatch", Array.Empty<object>()), ("unboarded", Array.Empty<object>()));
        var topDesc = active.OrderByDescending(c => c.UpdatedAtMs).ThenBy(c => c.TaskId, StringComparer.Ordinal).Take(cardsLimit).ToList();
        var topCounts = await LoadAttachmentCountsAsync(ctx, topDesc).ConfigureAwait(false);
        var taskCards = topDesc.Select(c => (object)MapTaskCard(c, graph, topCounts)).ToList();
        var recentEvents = new List<ProjectedTaskEvent>();
        var recentHasMore = false;
        if (eventsLimit > 0)
        {
            var recentPage = await _reads.GetRecentEventsAsync(ctx.TeamId, new RecentEventsQuery { Limit = eventsLimit }).ConfigureAwait(false);
            recentEvents = recentPage.Events;
            recentHasMore = recentPage.HasMore;
        }
        var recentMapped = recentEvents.Select(e => (object)MapRecentEvent(e, graph)).ToList();
        var omitted = Math.Max(0, active.Count - taskCards.Count);
        var eventsCursor = recentHasMore && recentEvents.Count > 0 ? recentEvents[^1].FeedSeq.ToString(CultureInfo.InvariantCulture) : null;
        var rootDigest = MapRootDigest(graph, snapshot.Board.RootTaskIds);
        return ToolJson.Map(
            ("counts", counts), ("totals", totals), ("work", ToolJson.Map(("inprocess", workInprocess))),
            ("container", ToolJson.Map(("open", containers.Count(c => c.Status != "completed")), ("closed", containers.Count(c => c.Status == "completed")),
                ("empty", containers.Count(c => !(graph.Children.TryGetValue(c.TaskId, out var kids) && kids.Any(k => !k.Removed && !k.Archived)))))),
            ("leaf", ToolJson.Map(("total", leaves.Count), ("open", leafOpen.Count), ("unownedOpen", leafOpen.Count(c => string.IsNullOrWhiteSpace(c.Agent))))),
            ("aggregate", ToolJson.Map(("inProgress", workInprocess), ("pendingReview", active.Count(c => c.Stage is "review" or "delivery" && c.Status == "todo")),
                ("blocked", active.Count(c => c.Blocked)), ("processed", completed))),
            ("focus", focus), ("treeDigest", rootDigest), ("taskCards", taskCards), ("recentEvents", recentMapped),
            ("more", ToolJson.Map(("taskCardsNextCursor", (string?)null), ("eventsCursor", eventsCursor), ("omittedCount", omitted), ("hasMore", active.Count > taskCards.Count))),
            ("since", null), ("sinceSource", "none"));
    }

    private async Task<Dictionary<string, object?>> BuildFocusProgressiveAsync(ToolDispatchContext ctx, CardGraph graph, List<ProjectedTaskCard> active, int cardsLimit)
    {
        if (cardsLimit <= 0)
            return ToolJson.Map(("needMe", Array.Empty<object>()), ("needUser", Array.Empty<object>()), ("ready", Array.Empty<object>()),
                ("waiting", Array.Empty<object>()), ("orphan", Array.Empty<object>()), ("blockedNoOwner", Array.Empty<object>()),
                ("stale", Array.Empty<object>()), ("justUnblocked", Array.Empty<object>()), ("mismatch", Array.Empty<object>()), ("unboarded", Array.Empty<object>()));
        var blocked = active.Where(c => c.Blocked).ToList();
        var needMeCards = blocked.Where(c => c.WaitFor.Contains("leader", StringComparer.Ordinal)).Take(cardsLimit).ToList();
        var needUserCards = blocked.Where(c => c.WaitFor.Contains("user", StringComparer.Ordinal)).Take(cardsLimit).ToList();
        var readyCards = active.Where(c => !c.Blocked && c.Status == "todo" && !(graph.Children.TryGetValue(c.TaskId, out var kids) && kids.Any(k => !k.Removed && !k.Archived))).Take(cardsLimit).ToList();
        var waitingCards = active.Where(c => c.Status != "completed" && TaskFlowCatalog.IsContainerKind(c.Kind) && graph.Children.TryGetValue(c.TaskId, out var kids) && kids.Any(k => !k.Removed && !k.Archived)).Take(cardsLimit).ToList();
        var orphanCards = readyCards.Where(c => string.IsNullOrWhiteSpace(c.Agent)).ToList();
        var blockedNoOwnerCards = blocked.Where(c => string.IsNullOrWhiteSpace(c.Agent)).Take(cardsLimit).ToList();
        var focusCounts = await LoadAttachmentCountsAsync(ctx, needMeCards.Concat(needUserCards).Concat(readyCards).Concat(waitingCards).Concat(orphanCards).Concat(blockedNoOwnerCards)).ConfigureAwait(false);
        var needMe = needMeCards.Select(c => (object)MapTaskCard(c, graph, focusCounts)).ToList();
        var needUser = needUserCards.Select(c => (object)MapTaskCard(c, graph, focusCounts)).ToList();
        var ready = readyCards.Select(c => (object)MapTaskCard(c, graph, focusCounts)).ToList();
        var waiting = waitingCards.Select(c => (object)MapTaskCard(c, graph, focusCounts)).ToList();
        var orphan = orphanCards.Select(c => (object)MapTaskCard(c, graph, focusCounts)).ToList();
        var blockedNoOwner = blockedNoOwnerCards.Select(c => (object)MapTaskCard(c, graph, focusCounts)).ToList();
        return ToolJson.Map(
            ("needMe", needMe), ("needUser", needUser), ("ready", ready), ("waiting", waiting), ("orphan", orphan), ("blockedNoOwner", blockedNoOwner),
            ("stale", Array.Empty<object>()), ("justUnblocked", Array.Empty<object>()), ("mismatch", Array.Empty<object>()), ("unboarded", Array.Empty<object>()));
    }

    private static string ListFilterFingerprint(string? legacyStatus, IEnumerable<string>? statuses, bool activeOnly, bool archivedOnly, bool? blocked, string? parentId, IEnumerable<string>? ids, long? updateAfter)
    {
        var canonical = string.Join("|",
            "legacy=" + (legacyStatus ?? ""),
            "statuses=" + string.Join(",", (statuses ?? Enumerable.Empty<string>()).Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal)),
            "active=" + (activeOnly ? "1" : "0"),
            "archived=" + (archivedOnly ? "1" : "0"),
            "blocked=" + (blocked.HasValue ? (blocked.Value ? "1" : "0") : "-"),
            "parent=" + (parentId ?? "\u0001"),
            "ids=" + string.Join(",", (ids ?? Enumerable.Empty<string>()).Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal)),
            "updateAfter=" + (updateAfter?.ToString(CultureInfo.InvariantCulture) ?? ""));
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant()[..32];
    }

    private static string ListCursorSignature(IEnumerable<string> fields)
    {
        var canonical = string.Join("|", fields) + "|moss-list-cursor-v1";
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant()[..24];
    }

    private static string EncodeListCursor(string feedIncarnation, string projectionIncarnation, long treeRev, long rev, long rebuiltAt, string sort, string filter, int offset, string lastTaskId)
    {
        var fields = new[]
        {
            "1", feedIncarnation, projectionIncarnation, treeRev.ToString(CultureInfo.InvariantCulture), rev.ToString(CultureInfo.InvariantCulture),
            rebuiltAt.ToString(CultureInfo.InvariantCulture), sort, filter, offset.ToString(CultureInfo.InvariantCulture), lastTaskId,
        };
        var payload = string.Join("|", fields) + "|" + ListCursorSignature(fields);
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(payload)).Replace('+', '-').Replace('/', '_').TrimEnd('=');
    }

    private static (int Offset, string LastTaskId) DecodeListCursor(string cursor, string feedIncarnation, string projectionIncarnation, long treeRev, long rev, long rebuiltAt, string sort, string filter)
    {
        string payload;
        try
        {
            var text = cursor.Replace('-', '+').Replace('_', '/');
            while (text.Length % 4 != 0) text += "=";
            payload = Encoding.UTF8.GetString(Convert.FromBase64String(text));
        }
        catch { throw new ToolParamException("cursor_invalid", "游标已失效，请从第一页重新查询"); }
        var parts = payload.Split('|');
        if (parts.Length != 11 || parts[0] != "1" || !string.Equals(parts[10], ListCursorSignature(parts.Take(10)), StringComparison.Ordinal))
            throw new ToolParamException("cursor_invalid", "游标已失效，请从第一页重新查询");
        if (!string.Equals(parts[1], feedIncarnation, StringComparison.Ordinal) || !string.Equals(parts[2], projectionIncarnation, StringComparison.Ordinal)
            || !long.TryParse(parts[3], out var cursorTreeRev) || cursorTreeRev != treeRev
            || !long.TryParse(parts[4], out var cursorRev) || cursorRev != rev
            || !long.TryParse(parts[5], out var cursorRebuiltAt) || cursorRebuiltAt != rebuiltAt
            || !string.Equals(parts[6], sort, StringComparison.Ordinal) || !string.Equals(parts[7], filter, StringComparison.Ordinal))
            throw new ToolParamException("cursor_invalid", "游标已失效，请从第一页重新查询");
        if (!int.TryParse(parts[8], out var offset) || offset < 0)
            throw new ToolParamException("cursor_invalid", "游标已失效，请从第一页重新查询");
        return (offset, parts[9]);
    }

    private async Task<object> ListAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var head = await _reads.AcquireListSnapshotAsync(ctx.TeamId).ConfigureAwait(false);
        var snapshot = head.Snapshot;
        var status = head.Status;
        var allCards = head.Cards;
        var graph = BuildGraph(allCards);
        var statuses = ToolJson.OptionalStringList(args, "statuses");
        var legacyStatus = ToolJson.OptionalString(args, "status");
        if (!string.IsNullOrWhiteSpace(legacyStatus))
        {
            statuses ??= new List<string>();
            if (legacyStatus is not ("all" or "active")) statuses.AddRange(legacyStatus.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));
        }
        var activeOnly = ToolJson.OptionalBool(args, "activeOnly") ?? false;
        var archivedOnly = ToolJson.OptionalBool(args, "archivedOnly") ?? false;
        var blocked = ToolJson.OptionalBool(args, "blocked");
        var parentId = ToolJson.OptionalStringOrNull(args, "parentId");
        var ids = ToolJson.OptionalStringList(args, "ids");
        var updateAfter = ToolJson.OptionalString(args, "updateAfter") is { Length: > 0 } after ? ToolJson.ParseIsoMs(after, "updateAfter") : (long?)null;
        IEnumerable<ProjectedTaskCard> query = allCards;
        if (legacyStatus != "all") query = query.Where(c => !c.Removed);
        if (archivedOnly) query = query.Where(c => c.Archived);
        else if (legacyStatus != "all" && !(statuses?.Contains("archived", StringComparer.Ordinal) ?? false)) query = query.Where(c => !c.Archived);
        if (activeOnly) query = query.Where(c => !c.Archived && !c.Removed);
        if (blocked.HasValue) query = query.Where(c => c.Blocked == blocked.Value);
        if (parentId is not null) query = query.Where(c => string.Equals(c.ParentId ?? "", parentId, StringComparison.Ordinal));
        if (ids is { Count: > 0 }) { var set = ids.ToHashSet(StringComparer.Ordinal); query = query.Where(c => set.Contains(c.TaskId)); }
        if (updateAfter.HasValue) query = query.Where(c => c.UpdatedAtMs > updateAfter.Value);
        if (statuses is { Count: > 0 })
        {
            var set = statuses.ToHashSet(StringComparer.Ordinal);
            query = query.Where(c => set.Contains(c.Status) || c.Archived && set.Contains("archived") || c.Removed && set.Contains("removed"));
        }
        var ordered = query.OrderBy(c => c.RootId, StringComparer.Ordinal).ThenBy(c => c.Depth).ThenBy(c => c.SiblingRank).ThenBy(c => c.TaskId, StringComparer.Ordinal).ToList();
        var limit = Math.Clamp(ToolJson.OptionalInt(args, "limit") ?? 20, 1, 50);
        var cursor = ToolJson.OptionalString(args, "cursor");
        var filterHash = ListFilterFingerprint(legacyStatus, statuses, activeOnly, archivedOnly, blocked, parentId, ids, updateAfter);
        var offset = 0;
        if (!string.IsNullOrWhiteSpace(cursor))
        {
            var decoded = DecodeListCursor(cursor, snapshot.Incarnation, status.Incarnation, snapshot.Board.TreeRev, snapshot.Rev, status.RebuiltAtMs, "tree", filterHash);
            offset = decoded.Offset;
            if (offset > ordered.Count || offset > 0 && (offset - 1 >= ordered.Count || !string.Equals(ordered[offset - 1].TaskId, decoded.LastTaskId, StringComparison.Ordinal)))
                throw new ToolParamException("cursor_invalid", "游标已失效，请从第一页重新查询");
        }
        var page = ordered.Skip(offset).Take(limit).ToList();
        var pageCounts = await LoadAttachmentCountsAsync(ctx, page).ConfigureAwait(false);
        var items = page.Select(c => (object)MapTaskCard(c, graph, pageCounts)).ToList();
        var truncated = offset + page.Count < ordered.Count;
        var view = ToolJson.OptionalString(args, "view") ?? "taskcard";
        var nextCursor = truncated && page.Count > 0
            ? EncodeListCursor(snapshot.Incarnation, status.Incarnation, snapshot.Board.TreeRev, snapshot.Rev, status.RebuiltAtMs, "tree", filterHash, offset + page.Count, page[^1].TaskId)
            : null;
        return ToolJson.Map(
            ("items", items), ("total", ordered.Count), ("nextCursor", nextCursor),
            ("truncated", truncated), ("omittedCount", Math.Max(0, ordered.Count - offset - page.Count)), ("view", view));
    }

    private async Task<object> DetailAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var taskId = ToolJson.TaskId(args);
        var card = await _reads.GetCardAsync(ctx.TeamId, taskId).ConfigureAwait(false);
        if (card is null) throw BoardTaskErrors.Fail("task_not_found", $"task '{taskId}' not found");
        var allCards = await _reads.ListAllCardsAsync(ctx.TeamId).ConfigureAwait(false);
        var graph = BuildGraph(allCards);
        var requested = ToolJson.OptionalStringList(args, "sections") ?? ToolJson.OptionalStringList(args, "include") ?? new List<string>();
        var sections = new List<string> { "core" };
        foreach (var section in requested)
        {
            if (!new[] { "core", "detail", "tree", "events", "comments", "attachments", "children", "refs", "reviews" }.Contains(section, StringComparer.Ordinal))
                throw new ToolParamException("invalid_params", $"未知 section: {section}");
            if (!sections.Contains(section, StringComparer.Ordinal)) sections.Add(section);
        }
        var detailCounts = await LoadAttachmentCountsAsync(ctx, new[] { card }).ConfigureAwait(false);
        var mappedCard = MapTaskCard(card, graph, detailCounts);
        var core = ToolJson.Map(
            ("id", card.TaskId), ("title", card.TitleShort), ("titleTruncated", card.TitleShort.Length >= 120), ("descPreview", mappedCard["descPreview"]),
            ("status", mappedCard["status"]), ("kind", mappedCard["kind"]), ("weight", mappedCard["weight"]), ("flow", mappedCard["flow"]), ("stage", mappedCard["stage"]),
            ("agent", NullableText(card.Agent)), ("assignTo", mappedCard["assignTo"]), ("blocked", card.Blocked), ("mailbox", card.Mailbox), ("waitFor", mappedCard["waitFor"]),
            ("blockReason", NullableText(card.BlockReason)), ("createdAt", null), ("updatedAt", ToolJson.Iso(card.UpdatedAtMs)), ("done", null), ("removed", card.Removed), ("rev", card.TaskRev));
        var data = ToolJson.Map(("core", core), ("sections", sections));
        TaskState? state = null;
        async Task<TaskState> StateAsync()
        {
            state ??= await TaskGrain(ctx, taskId).GetAsync().ConfigureAwait(false);
            return state;
        }
        if (sections.Contains("detail"))
        {
            var task = await StateAsync().ConfigureAwait(false);
            data["detail"] = string.IsNullOrEmpty(task.Detail) ? null : task.Detail;
        }
        if (sections.Contains("events"))
        {
            var events = await EventsDataAsync(args, ctx, taskId).ConfigureAwait(false);
            data["events"] = ToolJson.Map(("items", events["items"]), ("nextCursor", events["nextCursor"]), ("hasMore", events["hasMore"]), ("truncated", events["truncated"]));
        }
        if (sections.Contains("comments"))
        {
            var commentsGrain = _grains.GetGrain<ITaskCommentGrain>(DiscussionKeys.TaskCommentKey(ctx.TeamId, taskId));
            var page = await commentsGrain.ListAsync(DiscussionActor.Session(ctx.SessionId), new CommentPageQuery
            {
                Limit = Math.Clamp(ToolJson.OptionalInt(args, "limit") ?? 20, 1, 50), Cursor = ToolJson.OptionalString(args, "cursor"),
            }).ConfigureAwait(false);
            var items = page.Items.Select(c => (object)ToolJson.Map(
                ("id", c.CommentId), ("author", string.IsNullOrEmpty(c.AuthorSessionId) ? null : c.AuthorSessionId), ("text", c.InlineText ?? c.TextPreview),
                ("preview", c.TextPreview), ("ref", c.Ref), ("createdAt", ToolJson.Iso(c.CreatedAtMs)), ("updatedAt", (string?)null))).ToList();
            data["comments"] = ToolJson.Map(("items", items), ("nextCursor", page.NextCursor), ("hasMore", page.HasMore), ("truncated", page.HasMore));
        }
        if (sections.Contains("attachments"))
        {
            var attachmentPage = await LoadAttachmentPageAsync(ctx, taskId).ConfigureAwait(false);
            data["attachments"] = ToolJson.Map(
                ("items", attachmentPage.Items.Select(i => (object)MapAttachmentItem(i)).ToList()),
                ("nextCursor", attachmentPage.NextCursor), ("hasMore", attachmentPage.HasMore), ("truncated", attachmentPage.HasMore));
        }
        if (sections.Contains("children"))
        {
            var kids = graph.Children.TryGetValue(taskId, out var childCards) ? childCards.Where(c => !c.Removed).Take(50).ToList() : new List<ProjectedTaskCard>();
            var childCounts = await LoadAttachmentCountsAsync(ctx, kids).ConfigureAwait(false);
            data["children"] = kids.Select(c => (object)MapTaskCard(c, graph, childCounts)).ToList();
        }
        if (sections.Contains("refs"))
        {
            var task = await StateAsync().ConfigureAwait(false);
            var refs = new List<object>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var resolvedRefs = await AttachmentRefResolver.ResolveTaskRefsAsync(_grains, ctx.TeamId, taskId, task.Refs, DiscussionActor.Session(ctx.SessionId)).ConfigureAwait(false);
            foreach (var resolved in resolvedRefs)
            {
                if (!seen.Add(resolved.Ref)) continue;
                refs.Add(ToolJson.Map(("path", resolved.Ref), ("kind", resolved.Kind), ("bytes", resolved.Bytes), ("sha256", resolved.Sha256)));
            }
            if (!string.IsNullOrWhiteSpace(task.DetailRef) && seen.Add(task.DetailRef))
                refs.Add(ToolJson.Map(("path", task.DetailRef), ("kind", "detail_ref"), ("bytes", (long?)null), ("sha256", (string?)null)));
            data["refs"] = refs;
        }
        if (sections.Contains("reviews")) data["reviews"] = Array.Empty<object>();
        if (sections.Contains("tree"))
        {
            var kids = graph.Children.TryGetValue(taskId, out var childCards)
                ? childCards.Where(c => !c.Removed && !c.Archived && c.Status != "completed").Take(50).ToList()
                : new List<ProjectedTaskCard>();
            var ids = kids.Select(c => c.TaskId).ToHashSet(StringComparer.Ordinal);
            var treeCounts = await LoadAttachmentCountsAsync(ctx, kids).ConfigureAwait(false);
            data["tree"] = kids.Select(c => (object)MapTreeNode(c, 1, graph, ids, treeCounts)).ToList();
        }
        return data;
    }

    private static string TreeCursorSignature(IEnumerable<string> fields)
    {
        var canonical = string.Join("|", fields) + "|moss-tree-cursor-v1";
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant()[..24];
    }

    private static string EncodeTreeCursor(long treeRev, int offset, int depth, string? rootTaskId, bool expandClosed, bool expandArchived)
    {
        var fields = new[] { "1", treeRev.ToString(CultureInfo.InvariantCulture), offset.ToString(CultureInfo.InvariantCulture), depth.ToString(CultureInfo.InvariantCulture), rootTaskId ?? "", expandClosed ? "1" : "0", expandArchived ? "1" : "0" };
        var payload = string.Join("|", fields) + "|" + TreeCursorSignature(fields);
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(payload)).Replace('+', '-').Replace('/', '_').TrimEnd('=');
    }

    private static int DecodeTreeCursor(string cursor, long treeRev, int depth, string? rootTaskId, bool expandClosed, bool expandArchived)
    {
        string payload;
        try
        {
            var text = cursor.Replace('-', '+').Replace('_', '/');
            while (text.Length % 4 != 0) text += "=";
            payload = Encoding.UTF8.GetString(Convert.FromBase64String(text));
        }
        catch { throw new ToolParamException("invalid_params", "cursor 非法"); }
        var parts = payload.Split('|');
        if (parts.Length != 8 || parts[0] != "1" || !string.Equals(parts[7], TreeCursorSignature(parts.Take(7)), StringComparison.Ordinal))
            throw new ToolParamException("cursor_invalid", "tree cursor 非法或已篡改");
        if (!long.TryParse(parts[1], out var rev) || rev != treeRev)
            throw new ToolParamException("cursor_invalid", "tree cursor 不适用于当前树版本或查询");
        if (!int.TryParse(parts[2], out var offset) || offset < 0 || !int.TryParse(parts[3], out var cursorDepth) || cursorDepth != depth
            || !string.Equals(parts[4], rootTaskId ?? "", StringComparison.Ordinal) || (parts[5] == "1") != expandClosed || (parts[6] == "1") != expandArchived)
            throw new ToolParamException("cursor_invalid", "tree cursor 与查询不匹配");
        return offset;
    }

    private async Task<object> TreeAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var snapshot = await _reads.AcquireSnapshotAsync(ctx.TeamId).ConfigureAwait(false);
        var allCards = await _reads.ListAllCardsAsync(ctx.TeamId).ConfigureAwait(false);
        var graph = BuildGraph(allCards);
        var depth = Math.Clamp(ToolJson.OptionalInt(args, "depth") ?? 1, 1, 8);
        var limit = Math.Clamp(ToolJson.OptionalInt(args, "limit") ?? 20, 1, 100);
        var rootTaskId = ToolJson.OptionalString(args, "taskId");
        var expandClosed = ToolJson.OptionalBool(args, "expandClosed") ?? false;
        var expandArchived = ToolJson.OptionalBool(args, "expandArchived") ?? false;
        var offset = 0;
        var cursor = ToolJson.OptionalString(args, "cursor");
        if (!string.IsNullOrEmpty(cursor)) offset = DecodeTreeCursor(cursor, snapshot.Board.TreeRev, depth, rootTaskId, expandClosed, expandArchived);
        if (rootTaskId is not null)
        {
            if (!graph.ById.TryGetValue(rootTaskId, out var rootCard)) throw BoardTaskErrors.Fail("task_not_found", $"root task '{rootTaskId}' not found");
            if (rootCard.Removed) throw BoardTaskErrors.Fail("task_not_found", $"root task '{rootTaskId}' is removed");
            if (rootCard.Archived && !expandArchived) throw BoardTaskErrors.Fail("task_not_found", $"root task '{rootTaskId}' is archived");
        }
        var roots = rootTaskId is null
            ? snapshot.Board.RootTaskIds.Where(id => graph.ById.ContainsKey(id)).ToList()
            : new List<string> { rootTaskId };
        var visited = new HashSet<string>(StringComparer.Ordinal);
        var total = 0;
        var pageCards = new List<(ProjectedTaskCard Card, int Level)>();
        void Traverse(List<string> ids, int level)
        {
            foreach (var id in ids)
            {
                if (!graph.ById.TryGetValue(id, out var card)) continue;
                if (!visited.Add(id)) continue;
                if (card.Removed) continue;
                if (card.Archived && !expandArchived) continue;
                if (card.Status == "completed" && !expandClosed && !(level == 1 && rootTaskId is not null)) continue;
                var index = total++;
                if (index >= offset && pageCards.Count < limit) pageCards.Add((card, level));
                if (level < depth && graph.Children.TryGetValue(id, out var kids)) Traverse(kids.Select(k => k.TaskId).ToList(), level + 1);
            }
        }
        Traverse(roots, 1);
        var pageIds = pageCards.Select(p => p.Card.TaskId).ToHashSet(StringComparer.Ordinal);
        var treeCounts = await LoadAttachmentCountsAsync(ctx, pageCards.Select(p => p.Card)).ConfigureAwait(false);
        var page = pageCards.Select(p => (object)MapTreeNode(p.Card, p.Level, graph, pageIds, treeCounts)).ToList();
        var hasMore = total > offset + page.Count;
        var nextCursor = hasMore ? EncodeTreeCursor(snapshot.Board.TreeRev, offset + page.Count, depth, rootTaskId, expandClosed, expandArchived) : null;
        return ToolJson.Map(
            ("nodes", page), ("total", total), ("nextCursor", nextCursor), ("hasMore", hasMore), ("truncated", hasMore),
            ("omittedCount", Math.Max(0, total - offset - page.Count)), ("depth", depth));
    }

    private static string? EventTaskId(TeamEventRecord record)
    {
        var resolved = ReadModelProjector.ResolveTaskId(record);
        if (!string.IsNullOrWhiteSpace(resolved)) return resolved;
        if (!string.IsNullOrWhiteSpace(record.AggregateId)) return record.AggregateId;
        return null;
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
                    return value.GetString()!.Length <= 120 ? value.GetString()! : value.GetString()![..120];
            }
            if (root.TryGetProperty("changed", out var changed) && changed.TryGetProperty("valuePreview", out var nested) && nested.ValueKind == JsonValueKind.String)
            {
                var text = nested.GetString()!;
                return text.Length <= 120 ? text : text[..120];
            }
        }
        catch { }
        return record.EventType;
    }

    private static string? EventBy(TeamEventRecord record)
    {
        var actor = record.Actor;
        if (actor is null) return null;
        if (!string.IsNullOrWhiteSpace(actor.MemberId)) return "member:" + actor.MemberId.Trim();
        return actor.Kind switch
        {
            "user" => "user",
            "leader" => "leader",
            "member" => "member",
            "system" => "system",
            "session" => "leader",
            _ => null,
        };
    }

    private static Dictionary<string, object?> EventPreviewMap(TeamEventRecord record) => ToolJson.Map(
        ("eventId", record.EventId), ("type", record.EventType), ("at", ToolJson.Iso(record.OccurredAtMs)), ("by", EventBy(record)),
        ("summary", record.EventType), ("preview", EventPreviewText(record)), ("taskId", EventTaskId(record)),
        ("panelVisible", record.PanelVisible), ("truncated", false));

    private async Task<Dictionary<string, object?>> EventsDataAsync(JsonElement args, ToolDispatchContext ctx, string? fixedTaskId = null)
    {
        var limit = Math.Clamp(ToolJson.OptionalInt(args, "limit") ?? 20, 1, 50);
        var order = ToolJson.OptionalString(args, "order") ?? "desc";
        if (order is not ("asc" or "desc")) throw new ToolParamException("invalid_params", "order 必须是 asc 或 desc");
        var taskId = fixedTaskId ?? ToolJson.OptionalString(args, "taskId");
        var types = ToolJson.OptionalStringList(args, "types");
        var typeSet = types is { Count: > 0 } ? types.ToHashSet(StringComparer.Ordinal) : null;
        var panelVisible = ToolJson.OptionalBool(args, "panelVisible");
        var includeLegacy = ToolJson.OptionalBool(args, "includeLegacy") ?? false;
        long? since = ToolJson.OptionalString(args, "since") is { Length: > 0 } sinceRaw ? ToolJson.ParseIsoMs(sinceRaw, "since") : null;
        long? until = ToolJson.OptionalString(args, "until") is { Length: > 0 } untilRaw ? ToolJson.ParseIsoMs(untilRaw, "until") : null;
        var cursorText = ToolJson.OptionalString(args, "cursor");
        long cursorSeq = 0;
        if (!string.IsNullOrWhiteSpace(cursorText) && (!long.TryParse(cursorText, out cursorSeq) || cursorSeq < 0))
            throw new ToolParamException("invalid_params", "cursor 非法");
        bool Matches(TeamEventRecord record)
        {
            if (panelVisible.HasValue) { if (record.PanelVisible != panelVisible.Value) return false; }
            else if (fixedTaskId is null && !record.PanelVisible) return false;
            if (typeSet is not null && !typeSet.Contains(record.EventType)) return false;
            if (taskId is not null && !string.Equals(EventTaskId(record), taskId, StringComparison.Ordinal)) return false;
            if (!includeLegacy && record.EventType == "task.legacy.event") return false;
            if (since.HasValue && record.OccurredAtMs < since.Value) return false;
            if (until.HasValue && record.OccurredAtMs > until.Value) return false;
            return true;
        }
        var feed = _grains.GetGrain<ITeamEventFeedGrain>(TeamKeys.EventsFeedKey(ctx.TeamId));
        TeamEventFeedStatus status;
        try { status = await feed.GetStatusAsync().ConfigureAwait(false); }
        catch { throw new ProgressiveReadException("feed_unavailable", "事件流暂不可用", true); }
        var matched = new List<TeamEventRecord>();
        var scanned = 0;
        const int chunk = 256;
        const int maxScan = 4096;
        try
        {
            if (order == "asc")
            {
                long position = cursorSeq;
                while (position < status.FeedSeq && scanned < maxScan && matched.Count <= limit)
                {
                    var take = (int)Math.Min(chunk, status.FeedSeq - position);
                    var records = await feed.ReadEventsAsync(position, take).ConfigureAwait(false);
                    if (records.Count == 0) break;
                    foreach (var record in records.OrderBy(r => r.FeedSeq))
                    {
                        scanned++;
                        position = Math.Max(position, record.FeedSeq);
                        if (Matches(record)) matched.Add(record);
                        if (matched.Count > limit) break;
                    }
                }
            }
            else
            {
                long ceiling = status.FeedSeq;
                if (!string.IsNullOrWhiteSpace(cursorText)) ceiling = Math.Min(ceiling, cursorSeq - 1);
                while (ceiling > 0 && scanned < maxScan && matched.Count <= limit)
                {
                    var take = (int)Math.Min(chunk, ceiling);
                    var records = await feed.ReadEventsAsync(ceiling - take, take).ConfigureAwait(false);
                    if (records.Count == 0) break;
                    foreach (var record in records.OrderByDescending(r => r.FeedSeq))
                    {
                        if (record.FeedSeq > ceiling) continue;
                        scanned++;
                        if (Matches(record)) matched.Add(record);
                        if (matched.Count > limit) break;
                    }
                    var oldest = records.Min(r => r.FeedSeq);
                    if (oldest <= 1) break;
                    ceiling = Math.Min(ceiling, oldest - 1);
                }
            }
        }
        catch { throw new ProgressiveReadException("feed_unavailable", "事件流暂不可用", true); }
        var hasMore = matched.Count > limit || scanned >= maxScan && matched.Count >= limit;
        var page = matched.Take(limit).ToList();
        var items = page.Select(r => (object)EventPreviewMap(r)).ToList();
        string? nextCursor = hasMore && page.Count > 0 ? page[^1].FeedSeq.ToString(CultureInfo.InvariantCulture) : null;
        return ToolJson.Map(
            ("items", items), ("nextCursor", nextCursor), ("hasMore", hasMore), ("truncated", hasMore),
            ("omittedCount", hasMore ? Math.Max(1, matched.Count - limit) : 0));
    }

    private async Task<object> EventsAsync(JsonElement args, ToolDispatchContext ctx) => await EventsDataAsync(args, ctx).ConfigureAwait(false);

    private static bool IsTextMime(string? mime)
    {
        var value = (mime ?? "").ToLowerInvariant();
        return value.StartsWith("text/", StringComparison.Ordinal) || value == "application/json" || value == "application/xml"
            || value.EndsWith("+json", StringComparison.Ordinal) || value.EndsWith("+xml", StringComparison.Ordinal);
    }

    private static Dictionary<string, object?> TextSlice(string logicalRef, byte[] bytes, int offset, int maxBytes, string mime, string? shaOverride = null)
    {
        if (offset < 0 || offset > bytes.Length) throw new ToolParamException("invalid_params", "offset 超出内容长度");
        if (offset < bytes.Length && (bytes[offset] & 0xC0) == 0x80)
            throw new ToolParamException("invalid_params", "offset 未落在 UTF-8 字符边界");
        var end = Math.Min(bytes.Length, offset + maxBytes);
        while (end < bytes.Length && end > offset && (bytes[end] & 0xC0) == 0x80) end--;
        if (end == offset && offset < bytes.Length)
        {
            var width = Utf8Width(bytes[offset]);
            if (width is < 1 or > 4 || offset + width > bytes.Length)
                throw new ProgressiveReadException("text_encoding_invalid", "文本内容不是合法 UTF-8", false);
            end = offset + width;
        }
        var take = end - offset;
        string content;
        try { content = new UTF8Encoding(false, true).GetString(bytes, offset, take); }
        catch (DecoderFallbackException) { throw new ProgressiveReadException("text_encoding_invalid", "文本内容不是合法 UTF-8", false); }
        var truncated = end < bytes.Length;
        var nextOffset = truncated ? (int?)end : null;
        var sha = shaOverride ?? Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
        return ToolJson.Map(
            ("ref", logicalRef), ("offset", offset), ("nextOffset", nextOffset), ("truncated", truncated), ("content", content),
            ("kind", "text"), ("totalBytes", bytes.Length), ("sha256", sha), ("mime", mime));
    }

    private static Dictionary<string, object?> TextSliceWindow(string logicalRef, byte[] window, long totalBytes, int offset, int maxBytes, string mime, string sha)
    {
        if (offset < 0 || offset > totalBytes) throw new ToolParamException("invalid_params", "offset 超出内容长度");
        if (window.Length > 0 && (window[0] & 0xC0) == 0x80)
            throw new ToolParamException("invalid_params", "offset 未落在 UTF-8 字符边界");
        var length = window.Length;
        var localEnd = Math.Min(length, maxBytes);
        while (localEnd < length && localEnd > 0 && (window[localEnd] & 0xC0) == 0x80) localEnd--;
        if (localEnd == 0 && length > 0)
        {
            var width = Utf8Width(window[0]);
            if (width is < 1 or > 4 || width > length)
                throw new ProgressiveReadException("text_encoding_invalid", "文本内容不是合法 UTF-8", false);
            localEnd = width;
        }
        string content;
        try { content = new UTF8Encoding(false, true).GetString(window, 0, localEnd); }
        catch (DecoderFallbackException) { throw new ProgressiveReadException("text_encoding_invalid", "文本内容不是合法 UTF-8", false); }
        var endAbsolute = (long)offset + localEnd;
        var truncated = endAbsolute < totalBytes;
        var nextOffset = truncated ? (int?)endAbsolute : null;
        return ToolJson.Map(
            ("ref", logicalRef), ("offset", offset), ("nextOffset", nextOffset), ("truncated", truncated), ("content", content),
            ("kind", "text"), ("totalBytes", checked((int)totalBytes)), ("sha256", sha), ("mime", mime));
    }

    private static int Utf8Width(byte lead) => lead switch
    {
        < 0x80 => 1,
        >= 0xC2 and <= 0xDF => 2,
        >= 0xE0 and <= 0xEF => 3,
        >= 0xF0 and <= 0xF4 => 4,
        _ => 0,
    };

    private string ResolveDiscussionBlobPath(string teamId, string hash)
    {
        var registry = _registryProvider.Current;
        if (registry is null || !registry.TryGet(teamId, out var registration) || string.IsNullOrWhiteSpace(registration.WorkspaceRoot))
            throw new ProgressiveReadException("blob_unavailable", "内容存储暂不可用", true);
        var workspace = Path.GetFullPath(registration.WorkspaceRoot);
        var target = Path.GetFullPath(Path.Combine(workspace, ".moss-team", "blobs", "discussion", hash + ".txt"));
        var root = Path.GetFullPath(Path.Combine(workspace, ".moss-team", "blobs", "discussion"));
        if (!target.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal))
            throw new ProgressiveReadException("blob_path_rejected", "内容路径被拒绝", false);
        var current = workspace;
        foreach (var part in new[] { ".moss-team", "blobs", "discussion", hash + ".txt" })
        {
            current = Path.Combine(current, part);
            if (!File.Exists(current) && !Directory.Exists(current)) break;
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                throw new ProgressiveReadException("blob_path_rejected", "内容路径被拒绝", false);
        }
        return target;
    }

    private async Task<object> ContentReadAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var reference = ToolJson.RequiredString(args, "ref");
        var offset = ToolJson.OptionalInt(args, "offset") ?? 0;
        var requested = ToolJson.OptionalInt(args, "maxBytes") ?? 65536;
        if (offset < 0) throw new ToolParamException("invalid_params", "offset 必须为非负整数");
        if (requested < 1) throw new ToolParamException("invalid_params", "maxBytes 必须为正");
        var maxBytes = Math.Min(requested, 65536);
        if (reference.StartsWith(FileDiscussionBlobStore.RefPrefix, StringComparison.Ordinal))
        {
            if (!FileDiscussionBlobStore.TryHashOfRef(reference, out var hash)) throw new ToolParamException("invalid_params", "ref 非法");
            var discussion = _grains.GetGrain<IDiscussionGrain>(DiscussionKeys.DiscussionKey(ctx.TeamId));
            await discussion.ReadAsync(DiscussionActor.Session(ctx.SessionId), new DiscussionReadQuery { Limit = 1, IncludeArchived = false, IncludeRequests = false }).ConfigureAwait(false);
            var path = ResolveDiscussionBlobPath(ctx.TeamId, hash);
            if (!File.Exists(path)) throw new ProgressiveReadException("not_found", "ref 不存在或不可读", false);
            byte[] bytes;
            try { bytes = await File.ReadAllBytesAsync(path).ConfigureAwait(false); }
            catch { throw new ProgressiveReadException("blob_unavailable", "内容存储暂不可用", true); }
            var actual = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
            if (!string.Equals(actual, hash, StringComparison.Ordinal))
                throw new ProgressiveReadException("blob_integrity_failed", "内容完整性校验失败", false);
            return TextSlice(FileDiscussionBlobStore.RefPrefix + hash, bytes, offset, maxBytes, "text/plain; charset=utf-8", actual);
        }
        if (reference.StartsWith(AttachmentRules.BlobRefPrefix, StringComparison.Ordinal))
        {
            var parts = reference.Substring(AttachmentRules.BlobRefPrefix.Length).Split('/');
            if (parts.Length != 3 || !string.Equals(parts[0], ctx.TeamId, StringComparison.Ordinal)
                || !Regex.IsMatch(parts[1], "^[a-z0-9][a-z0-9_-]{0,63}$") || !Regex.IsMatch(parts[2], @"^v[1-9][0-9]*-[a-f0-9]{64}\.bin$"))
                throw new ProgressiveReadException("not_found", "ref 不存在或不可读", false);
            IAttachmentGrain attachment;
            try { attachment = _grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(ctx.TeamId, parts[1])); }
            catch { throw new ProgressiveReadException("not_found", "ref 不存在或不可读", false); }
            var actor = DiscussionActor.Session(ctx.SessionId);
            IAttachmentContentReader reader = new FileAttachmentContentReader(_grains, _registryProvider);
            AttachmentContentDescriptor descriptor;
            try { descriptor = await reader.DescribeAsync(ctx.TeamId, parts[1], actor).ConfigureAwait(false); }
            catch (Exception ex) when (AttachmentErrors.Find(ex) is { Code: "not_found" })
            {
                throw new ProgressiveReadException("not_found", "ref 不存在或不可读", false);
            }
            if (!string.Equals(descriptor.BlobRef, reference, StringComparison.Ordinal))
                throw new ProgressiveReadException("not_found", "ref 不存在或不可读", false);
            var logicalRef = descriptor.BlobRef;
            if (IsTextMime(descriptor.Mime))
            {
                VerifiedAttachmentFile prepared;
                try { prepared = await reader.PrepareAsync(descriptor).ConfigureAwait(false); }
                catch (Exception ex) when (AttachmentErrors.Find(ex) is { Code: "attachment_missing" }) { throw new ProgressiveReadException("not_found", "ref 不存在或不可读", false); }
                catch (Exception ex) when (AttachmentErrors.Find(ex) is { Code: "attachment_integrity_failed" }) { throw new ProgressiveReadException("blob_integrity_failed", "内容完整性校验失败", false); }
                await using (prepared)
                {
                    if (offset > prepared.Length) throw new ToolParamException("invalid_params", "offset 超出内容长度");
                    var window = await prepared.ReadRangeAsync(offset, maxBytes + 4).ConfigureAwait(false);
                    return TextSliceWindow(logicalRef, window, prepared.Length, offset, maxBytes, descriptor.Mime, prepared.Sha256);
                }
            }
            if (offset != 0) throw new ToolParamException("invalid_params", "二进制内容不支持 offset");
            if (maxBytes < 1) throw new ToolParamException("invalid_params", "maxBytes 必须为正");
            VerifiedAttachmentFile verifiedBinary;
            try { verifiedBinary = await reader.PrepareAsync(descriptor).ConfigureAwait(false); }
            catch (Exception ex) when (AttachmentErrors.Find(ex) is { Code: "attachment_missing" }) { throw new ProgressiveReadException("not_found", "ref 不存在或不可读", false); }
            catch (Exception ex) when (AttachmentErrors.Find(ex) is { Code: "attachment_integrity_failed" }) { throw new ProgressiveReadException("blob_integrity_failed", "内容完整性校验失败", false); }
            await using (verifiedBinary)
            {
                return ToolJson.Map(
                    ("ref", logicalRef), ("offset", 0), ("nextOffset", (int?)null), ("truncated", false), ("content", (string?)null),
                    ("kind", "binary"), ("totalBytes", checked((int)verifiedBinary.Length)), ("sha256", verifiedBinary.Sha256), ("mime", descriptor.Mime));
            }
        }
        throw new ToolParamException("unsupported_ref", "不支持的 ref 类型");
    }

    private async Task<object> ArchivableProgressiveAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var days = ToolJson.OptionalInt(args, "days") ?? 7;
        var allCards = await _reads.ListAllCardsAsync(ctx.TeamId).ConfigureAwait(false);
        var graph = BuildGraph(allCards);
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var candidates = new List<object>();
        var wouldRemove = new List<string>();
        foreach (var card in graph.All.Where(c => c.Removed).OrderBy(c => c.UpdatedAtMs).ThenBy(c => c.TaskId, StringComparer.Ordinal))
        {
            var ageMs = Math.Max(0, now - card.UpdatedAtMs);
            if (ageMs < (long)days * 86_400_000) continue;
            var ageDays = (int)(ageMs / 86_400_000);
            candidates.Add(ToolJson.Map(
                ("id", card.TaskId), ("title", card.TitleShort), ("status", NormalizeStatus(card.Status)), ("kind", card.Kind),
                ("agent", NullableText(card.Agent)), ("done", null), ("updateTime", ToolJson.Iso(card.UpdatedAtMs)),
                ("ageDays", ageDays), ("ageMs", ageMs), ("ageHuman", ageDays + "d")));
            var hasChildren = graph.AllChildren.TryGetValue(card.TaskId, out var kids) && kids.Count > 0;
            if (!hasChildren) wouldRemove.Add(card.TaskId);
        }
        return ToolJson.Map(
            ("days", days), ("candidates", candidates), ("excludedByDependents", Array.Empty<object>()),
            ("wouldRemove", wouldRemove), ("count", candidates.Count));
    }

    private async Task<object> BoardMaintainProgressiveAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var dryRun = ToolJson.OptionalBool(args, "dryRun") ?? false;
        var result = await Board(ctx).BoardMaintainAsync(new BoardMaintainRequest { DryRun = dryRun }).ConfigureAwait(false);
        var snapshot = await _reads.AcquireSnapshotAsync(ctx.TeamId).ConfigureAwait(false);
        var issues = new List<object>();
        foreach (var raw in result.Inconsistencies ?? new List<string>())
        {
            var split = raw.Split(':', 3);
            var code = split[0];
            string? nodeId = split.Length > 1 && split[1].Length > 0 && !split[1].Contains(' ') ? split[1] : null;
            issues.Add(ToolJson.Map(("code", code), ("nodeId", nodeId), ("message", raw)));
        }
        var maintainCards = await _reads.ListAllCardsAsync(ctx.TeamId).ConfigureAwait(false);
        foreach (var issue in await DelayTimerIssuesAsync(ctx, maintainCards).ConfigureAwait(false)) issues.Add(issue);
        var todo = snapshot.TreeDigest.ByStatus.TryGetValue("todo", out var t) ? t : 0;
        var inprocess = snapshot.TreeDigest.ByStatus.TryGetValue("inprocess", out var p) ? p : 0;
        var completed = snapshot.TreeDigest.ByStatus.TryGetValue("completed", out var c) ? c : 0;
        var counts = ToolJson.Map(("todo", todo), ("inprocess", inprocess), ("completed", completed), ("total", todo + inprocess + completed));
        return ToolJson.Map(
            ("board", ToolJson.Map(("counts", counts), ("inconsistencies", issues))),
            ("actions", Array.Empty<object>()), ("inconsistencies", issues),
            ("archive", ToolJson.Map(("candidates", 0), ("archived", 0), ("ids", Array.Empty<string>()))),
            ("advice", issues.Count == 0 ? "no inconsistencies" : $"found {issues.Count} inconsistencies"), ("dryRun", dryRun));
    }

    private async Task<List<object>> DelayTimerIssuesAsync(ToolDispatchContext ctx, List<ProjectedTaskCard> allCards)
    {
        var issues = new List<object>();
        IScheduleGrain schedule;
        try { schedule = _grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey(ctx.TeamId)); }
        catch { return issues; }
        var delayed = allCards.Where(c => !c.Archived && !c.Removed && c.DelayedUntilMs is > 0 && c.Status != "completed").ToList();
        var checkedIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var card in delayed)
        {
            checkedIds.Add(card.TaskId);
            var dueMs = card.DelayedUntilMs!.Value;
            var due = ToolJson.Iso(dueMs);
            ScheduleJobView? job;
            try { job = await schedule.GetJobAsync(ScheduleActor.System(), ScheduleKeys.DelayedJobId(card.TaskId)).ConfigureAwait(false); }
            catch { continue; }
            if (job is null)
            {
                issues.Add(ToolJson.Map(
                    ("code", "delayed_without_timer"), ("nodeId", card.TaskId),
                    ("message", $"delayed_without_timer:{card.TaskId}: 任务「{card.TitleShort}」延迟到 {due}，但对应的定时提醒没有注册，到点不会自动回到待办。重新设置 delayedUntil（dmt_change field=delayedUntil，换成不同的时间；或先清除再设置）可重新登记；不再需要延迟就清除它。")));
                continue;
            }
            if (job.State is not ("pending" or "leased"))
            {
                issues.Add(ToolJson.Map(
                    ("code", "delayed_timer_inactive"), ("nodeId", card.TaskId),
                    ("message", $"delayed_timer_inactive:{card.TaskId}: 任务「{card.TitleShort}」仍处于延迟状态（至 {due}），但定时提醒 {job.JobId} 已是 {job.State} 状态，到点不会回到待办。重新设置 delayedUntil（dmt_change field=delayedUntil，换成不同的时间；或先清除再设置）可重新登记；不再需要延迟就清除它。")));
                continue;
            }
            if (job.DueAtMs != dueMs)
            {
                issues.Add(ToolJson.Map(
                    ("code", "delayed_timer_mismatch"), ("nodeId", card.TaskId),
                    ("message", $"delayed_timer_mismatch:{card.TaskId}: 任务「{card.TitleShort}」延迟到 {due}，但定时提醒 {job.JobId} 的到期时间是 {ToolJson.Iso(job.DueAtMs)}，两者不一致。重新设置 delayedUntil（dmt_change field=delayedUntil，改成正确的到期时间）可对齐。")));
            }
        }
        try
        {
            var page = await schedule.ListJobsAsync(ScheduleActor.System(), new ScheduleQuery { Kind = ScheduleJobKinds.DelayedTask, Limit = 200 }).ConfigureAwait(false);
            foreach (var job in page.Items.Where(j => j.State is "pending" or "leased"))
            {
                const string prefix = "delayedTask:";
                if (!job.JobId.StartsWith(prefix, StringComparison.Ordinal)) continue;
                var taskId = job.JobId.Substring(prefix.Length);
                if (checkedIds.Contains(taskId)) continue;
                var card = allCards.FirstOrDefault(c => string.Equals(c.TaskId, taskId, StringComparison.Ordinal));
                var stillDelayed = card is not null && !card.Archived && !card.Removed && card.Status != "completed" && card.DelayedUntilMs is > 0;
                if (stillDelayed) continue;
                issues.Add(ToolJson.Map(
                    ("code", "timer_without_delayed_task"), ("nodeId", taskId),
                    ("message", $"timer_without_delayed_task:{taskId}: 定时提醒 {job.JobId} 仍处于 {job.State} 状态（到期 {ToolJson.Iso(job.DueAtMs)}），但任务已不在延迟中。请重新设置该任务的 delayedUntil（改成不同的时间；或先清除再设置）以对齐定时提醒。")));
            }
        }
        catch { /* schedule jobs unavailable: only the per-task reads above are authoritative */ }
        return issues;
    }

    private async Task<object> DiscussionReadAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var grain = _grains.GetGrain<IDiscussionGrain>(DiscussionKeys.DiscussionKey(ctx.TeamId));
        var query = new DiscussionReadQuery
        {
            Round = ToolJson.OptionalInt(args, "round"), IncludeArchived = ToolJson.OptionalBool(args, "includeArchived") ?? false,
            IncludeRequests = ToolJson.OptionalBool(args, "includeRequests") ?? true,
        };
        var result = await grain.ReadAsync(DiscussionActor.Session(ctx.SessionId), query).ConfigureAwait(false);
        var detail = result.RoundDetail;
        var roundsFrozen = result.Rounds.Select(r => (object)ToolJson.Map(("round", r.Round), ("title", r.Title), ("status", r.Status))).ToList();
        var roundsRich = result.Rounds.Select(r => (object)ToolJson.Map(("round", r.Round), ("title", r.Title), ("status", r.Status), ("mode", r.Mode), ("archived", r.Archived), ("baseRevision", r.BaseRevision), ("expiresAt", r.ExpiresAt))).ToList();
        var itemsFrozen = new List<object>();
        var itemsRich = new List<object>();
        foreach (var item in result.Page.Items)
        {
            var optionsFrozen = item.Options.Select(o => (object)ToolJson.Map(("id", o.Id), ("label", o.Label))).ToList();
            var optionsRich = item.Options.Select(o => (object)ToolJson.Map(("id", o.Id), ("label", o.Label), ("description", o.Description))).ToList();
            var answer = item.Answer is null ? null : item.AnswerSummary ?? (item.Answer.Selected.Count > 0 ? string.Join(",", item.Answer.Selected) : item.Answer.OtherText ?? item.Answer.Note);
            var answerDetail = item.Answer is null ? null : ToolJson.Map(("kind", item.Answer.Kind), ("selected", item.Answer.Selected), ("otherText", item.Answer.OtherText), ("note", item.Answer.Note), ("answerRevision", item.Answer.AnswerRevision), ("answeredAtMs", item.Answer.AnsweredAtMs), ("updatedAtMs", item.Answer.UpdatedAtMs));
            itemsFrozen.Add(ToolJson.Map(("id", item.Id), ("title", item.Title), ("context", item.Context), ("selection", item.Selection), ("allowOther", item.AllowOther), ("options", optionsFrozen), ("answer", answer), ("disposition", item.Disposition)));
            itemsRich.Add(ToolJson.Map(
                ("id", item.Id), ("order", item.Order), ("title", item.Title), ("context", item.Context), ("sourceRefs", item.SourceRefs), ("selection", item.Selection), ("allowOther", item.AllowOther),
                ("options", optionsRich), ("answer", answer), ("answerDetail", answerDetail), ("disposition", item.Disposition), ("resolution", item.Resolution),
                ("displayState", item.DisplayState), ("derivedVerdict", item.DerivedVerdict), ("answerRevision", item.AnswerRevision), ("dispositionBy", item.DispositionBy), ("dispositionAtMs", item.DispositionAtMs)));
        }
        var requestsFrozen = query.IncludeRequests ? result.Requests.Select(r => (object)ToolJson.Map(("kind", r.Kind), ("status", r.Status), ("at", r.At))).ToList() : new List<object>();
        var requestsRich = query.IncludeRequests ? result.Requests.Select(r => (object)ToolJson.Map(("kind", r.Kind), ("status", r.Status), ("at", r.At), ("requestId", r.RequestId), ("round", r.Round), ("attempts", r.Attempts), ("errorCode", r.ErrorCode))).ToList() : new List<object>();
        var countsFrozen = ToolJson.Map(("items", result.Counts.Items), ("answers", result.Counts.Answers), ("resolved", result.Counts.Resolved));
        var countsRich = ToolJson.Map(("items", result.Counts.Items), ("answers", result.Counts.Answers), ("pending", result.Counts.Pending), ("answered", result.Counts.Answered), ("excluded", result.Counts.Excluded), ("shelved", result.Counts.Shelved), ("explained", result.Counts.Explained), ("resolved", result.Counts.Resolved), ("removed", result.Counts.Removed), ("awaitingLeader", result.Counts.AwaitingLeader), ("total", result.Counts.Total));
        var frozen = ToolJson.Map(
            ("hasBoard", result.HasBoard), ("round", result.Round), ("rounds", roundsFrozen), ("counts", countsFrozen),
            ("pendingCount", result.PendingCount), ("awaitingLeaderCount", result.AwaitingLeaderCount), ("items", itemsFrozen), ("requests", requestsFrozen),
            ("includeArchived", query.IncludeArchived), ("includeRequests", query.IncludeRequests));
        var rich = ToolJson.Map(
            ("hasBoard", result.HasBoard), ("round", result.Round), ("isArchived", result.IsArchived), ("revision", result.Revision), ("rounds", roundsRich),
            ("mode", detail?.Mode), ("title", detail?.Title), ("intro", detail?.Intro), ("status", detail?.Status),
            ("scope", detail is null ? null : ToolJson.Map(("taskIds", detail.Scope.TaskIds), ("includeDescendants", detail.Scope.IncludeDescendants))),
            ("expiresAt", detail?.ExpiresAt), ("publishedAtMs", detail?.PublishedAtMs), ("updatedAtMs", detail?.UpdatedAtMs), ("archivedAtMs", detail?.ArchivedAtMs),
            ("baseRevision", detail?.BaseRevision), ("readOnly", detail?.ReadOnly ?? result.IsArchived), ("expiredNow", detail?.ExpiredNow ?? false),
            ("counts", countsRich),
            ("pendingCount", result.PendingCount), ("awaitingLeaderCount", result.AwaitingLeaderCount), ("items", itemsRich), ("requests", requestsRich),
            ("delivery", ToolJson.Map(("pendingCount", result.Delivery.PendingCount), ("lastRequestId", result.Delivery.LastRequestId), ("lastRequestKind", result.Delivery.LastRequestKind), ("lastRequestStatus", result.Delivery.LastRequestStatus), ("lastRequestAtMs", result.Delivery.LastRequestAtMs), ("attempts", result.Delivery.Attempts), ("lastErrorCode", result.Delivery.LastErrorCode), ("lastError", result.Delivery.LastError), ("deliveryId", result.Delivery.DeliveryId))),
            ("includeArchived", query.IncludeArchived), ("includeRequests", query.IncludeRequests));
        return ToolResults.OkWithExtensions(frozen, new Dictionary<string, object?> { ["x-moss-discussion-ui"] = rich });
    }
}
