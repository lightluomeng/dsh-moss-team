using Orleans;

namespace DshMossTeam.Platform;

public static class AttachmentTaskIndexKeys
{
    public const int DefaultLimit = 20;
    public const int MaxLimit = 100;

    public static string ValidateTaskId(string? taskId)
    {
        var value = taskId ?? "";
        if (value.Length == 0 || value.Length > 128) throw AttachmentErrors.Fail("invalid_attachment", 400, "taskId must be 1..128");
        if (value.Any(c => char.IsControl(c) || c == '/' || c == '\\')) throw AttachmentErrors.Fail("invalid_attachment", 400, "taskId contains unsafe characters");
        return value;
    }

    public static string IndexKey(string teamId, string taskId) => $"{TeamKeys.TeamKey(teamId)}/attachment-index/{ValidateTaskId(taskId)}";

    public static (string TeamId, string TaskId) ParseIndexKey(string key)
    {
        var marker = "/attachment-index/";
        var idx = (key ?? "").IndexOf(marker, StringComparison.Ordinal);
        var prefixParts = idx < 0 ? Array.Empty<string>() : key.Substring(0, idx).Split('/');
        if (prefixParts.Length != 2 || prefixParts[1].Length == 0 || (prefixParts[0] != "team" && prefixParts[0] != "session")) throw AttachmentErrors.Fail("invalid_attachment", 400, "invalid attachment index key");
        var teamId = prefixParts[1];
        var taskId = ValidateTaskId(key.Substring(idx + marker.Length));
        if (!string.Equals(key, IndexKey(teamId, taskId), StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "invalid attachment index key");
        return (teamId, taskId);
    }
}

[GenerateSerializer]
public sealed class AttachmentListItem
{
    [Id(0)] public string AttachmentId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public string Name { get; set; } = "";
    [Id(3)] public string Mime { get; set; } = "";
    [Id(4)] public long Size { get; set; }
    [Id(5)] public int Version { get; set; }
    [Id(6)] public string Status { get; set; } = "";
    [Id(7)] public string Sha256 { get; set; } = "";
    [Id(8)] public List<AttachmentTagRef> Tags { get; set; } = new();
    [Id(9)] public string CreatedAt { get; set; } = "";
    [Id(10)] public string UpdatedAt { get; set; } = "";
}

[GenerateSerializer]
public sealed class AttachmentListQuery
{
    [Id(0)] public int? Limit { get; set; }
    [Id(1)] public string? Cursor { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentListPage
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public List<AttachmentListItem> Items { get; set; } = new();
    [Id(2)] public int Total { get; set; }
    [Id(3)] public string? NextCursor { get; set; }
    [Id(4)] public bool HasMore { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentTaskCount
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public int Count { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentTaskIndexState
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public List<string> AttachmentIds { get; set; } = new();
}

public interface IAttachmentTaskIndexGrain : IGrainWithStringKey
{
    Task RegisterAsync(DiscussionActor actor, string attachmentId);
    Task<AttachmentTaskCount> CountAsync(DiscussionActor actor);
    Task<AttachmentListPage> ListAsync(DiscussionActor actor, AttachmentListQuery query);
}

public sealed class AttachmentTaskIndexGrain : Grain, IAttachmentTaskIndexGrain
{
    private readonly IPersistentState<AttachmentTaskIndexState> _state;
    private readonly IGrainFactory _grains;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private (string TeamId, string TaskId) KeyParts => AttachmentTaskIndexKeys.ParseIndexKey(this.GetPrimaryKeyString());
    private AttachmentTaskIndexState State => _state.State ??= new AttachmentTaskIndexState();

    public AttachmentTaskIndexGrain([PersistentState("attachmentTaskIndex")] IPersistentState<AttachmentTaskIndexState> state, IGrainFactory grains)
    {
        _state = state;
        _grains = grains;
    }

    public async Task RegisterAsync(DiscussionActor actor, string attachmentId)
    {
        AttachmentAuthority.EnsureActor(actor);
        if (actor.ActorKind != "system" || !string.Equals(actor.SessionId, "system", StringComparison.Ordinal)) throw AttachmentErrors.Fail("forbidden", 403, "attachment index is internal");
        var id = AttachmentKeys.ValidateAttachmentId(attachmentId);
        var (teamId, taskId) = KeyParts;
        await _gate.WaitAsync().ConfigureAwait(true);
        try
        {
            var state = State;
            state.TeamId = teamId;
            state.TaskId = taskId;
            state.AttachmentIds ??= new List<string>();
            if (state.AttachmentIds.Contains(id, StringComparer.Ordinal)) return;
            state.AttachmentIds.Add(id);
            await _state.WriteStateAsync().ConfigureAwait(true);
        }
        finally { _gate.Release(); }
    }

    private async Task<List<AttachmentListItem>> LoadVisibleAsync(DiscussionActor actor)
    {
        var (teamId, taskId) = KeyParts;
        var team = await AttachmentAuthority.LoadTeamAsync(_grains, teamId).ConfigureAwait(true);
        AttachmentAuthority.RequireReader(team, actor);
        List<string> ids;
        await _gate.WaitAsync().ConfigureAwait(true);
        try { ids = (State.AttachmentIds ?? new List<string>()).Distinct(StringComparer.Ordinal).ToList(); }
        finally { _gate.Release(); }
        var items = new List<AttachmentListItem>();
        foreach (var id in ids)
        {
            AttachmentMeta meta;
            try { meta = await _grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, id)).GetAsync(DiscussionActor.System()).ConfigureAwait(true); }
            catch (Exception ex) when (AttachmentErrors.Find(ex) is not null) { continue; }
            if (meta.Status == "deleted" || !string.Equals(meta.TaskId, taskId, StringComparison.Ordinal)) continue;
            items.Add(new AttachmentListItem
            {
                AttachmentId = meta.AttachmentId,
                TaskId = meta.TaskId,
                Name = meta.Name,
                Mime = meta.Mime,
                Size = meta.Size,
                Version = meta.Version,
                Status = meta.Status,
                Sha256 = meta.Sha256,
                Tags = meta.Tags.Select(t => new AttachmentTagRef { TagId = t.TagId, Label = t.Label }).ToList(),
                CreatedAt = meta.CreatedAt,
                UpdatedAt = meta.UpdatedAt,
            });
        }
        return items.OrderBy(i => i.CreatedAt, StringComparer.Ordinal).ThenBy(i => i.AttachmentId, StringComparer.Ordinal).ToList();
    }

    public async Task<AttachmentTaskCount> CountAsync(DiscussionActor actor)
    {
        var items = await LoadVisibleAsync(actor).ConfigureAwait(true);
        return new AttachmentTaskCount { TaskId = KeyParts.TaskId, Count = items.Count };
    }

    public async Task<AttachmentListPage> ListAsync(DiscussionActor actor, AttachmentListQuery query)
    {
        query ??= new AttachmentListQuery();
        var limit = query.Limit ?? AttachmentTaskIndexKeys.DefaultLimit;
        if (limit < 1 || limit > AttachmentTaskIndexKeys.MaxLimit) throw AttachmentErrors.Fail("invalid_attachment", 400, $"limit must be 1..{AttachmentTaskIndexKeys.MaxLimit}");
        var offset = 0;
        if (!string.IsNullOrEmpty(query.Cursor) && (!int.TryParse(query.Cursor, out offset) || offset < 0)) throw AttachmentErrors.Fail("invalid_attachment", 400, "cursor invalid");
        var items = await LoadVisibleAsync(actor).ConfigureAwait(true);
        var pageItems = items.Skip(offset).Take(limit).ToList();
        var hasMore = offset + pageItems.Count < items.Count;
        return new AttachmentListPage { TaskId = KeyParts.TaskId, Items = pageItems, Total = items.Count, NextCursor = hasMore ? (offset + pageItems.Count).ToString() : null, HasMore = hasMore };
    }
}
