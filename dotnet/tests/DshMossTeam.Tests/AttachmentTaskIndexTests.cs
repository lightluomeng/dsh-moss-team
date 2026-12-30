using System.Text;
using System.Text.Json;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentTaskIndexTests
{
    private static readonly DiscussionActor Leader = DiscussionActor.Session("sess-leader");
    private static readonly DiscussionActor Reviewer = DiscussionActor.Session("sess-rev");
    private static readonly DiscussionActor Outsider = DiscussionActor.Session("sess-stranger");

    private static async Task<(HostHandle Host, string Root)> StartAsync(TestWorkspace ws, bool twoTeams = false)
    {
        var root = ws.Workspace("ws");
        var regs = new List<TeamRegistration> { new() { TeamId = "team1", WorkspaceRoot = root } };
        if (twoTeams) regs.Add(new TeamRegistration { TeamId = "team2", WorkspaceRoot = root });
        var host = await HostHandle.StartAsync(ws, regs);
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var leader = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", initial.LeaderEpoch, reason: "test-setup");
        await host.Commands.UpsertMemberAsync("team1", "rev-1", "Reviewer", "reviewer", "sess-rev", "descriptor", null, leader.LeaderEpoch);
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "t1")).InitializeAsync("Task One");
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "t2")).InitializeAsync("Task Two");
        await host.Commands.PatchConfigAsync("team1", null, new Dictionary<string, string?> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "docs,final,review,reviewed" }, expectedLeaderEpoch: leader.LeaderEpoch);
        return (host, root);
    }

    private static IAttachmentTaskIndexGrain Index(HostHandle host, string taskId, string teamId = "team1") => host.Grains.GetGrain<IAttachmentTaskIndexGrain>(AttachmentTaskIndexKeys.IndexKey(teamId, taskId));
    private static IAttachmentGrain Att(HostHandle host, string id, string teamId = "team1") => host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, id));
    private static string B64(string text) => Convert.ToBase64String(Encoding.UTF8.GetBytes(text));

    private static AttachmentWriteRequest Upload(string taskId, string text, string id, List<string>? tags = null) => new()
    {
        Operation = "upload", TaskId = taskId, Name = id + ".txt", Mime = "text/plain", Size = Encoding.UTF8.GetByteCount(text), ContentBase64 = B64(text), Tags = tags, CommandId = "up-" + id, AttachmentId = id,
    };

    private static async Task<AttachmentException> ExpectAttAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); } catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected attachment error {code}");
        var error = AttachmentErrors.Find(caught);
        Assert.True(error is not null, $"expected attachment error {code}, got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, error!.Code);
        return error;
    }

    [Fact]
    public async Task Task_index_empty_unknown_permissions_cross_team_and_pagination_validation()
    {
        using var ws = new TestWorkspace();
        var (host, _) = await StartAsync(ws, twoTeams: true);
        await using var _h = host;
        var index = Index(host, "t1");
        var zero = await index.CountAsync(Leader);
        Assert.Equal(0, zero.Count);
        var empty = await index.ListAsync(Leader, new AttachmentListQuery { Limit = 20 });
        Assert.Empty(empty.Items);
        Assert.Equal(0, empty.Total);
        Assert.False(empty.HasMore);
        Assert.Null(empty.NextCursor);
        var unknownTask = Index(host, "task-not-exist");
        Assert.Equal(0, (await unknownTask.CountAsync(Leader)).Count);
        Assert.Empty((await unknownTask.ListAsync(Leader, new AttachmentListQuery())).Items);
        await ExpectAttAsync(() => index.ListAsync(Outsider, new AttachmentListQuery()), "forbidden");
        await ExpectAttAsync(() => index.CountAsync(Outsider), "forbidden");
        Assert.Equal(0, (await index.CountAsync(Reviewer)).Count);
        await ExpectAttAsync(() => index.ListAsync(Leader, new AttachmentListQuery { Limit = 0 }), "invalid_attachment");
        await ExpectAttAsync(() => index.ListAsync(Leader, new AttachmentListQuery { Limit = 101 }), "invalid_attachment");
        await ExpectAttAsync(() => index.ListAsync(Leader, new AttachmentListQuery { Cursor = "-1" }), "invalid_attachment");
        await ExpectAttAsync(() => index.ListAsync(Leader, new AttachmentListQuery { Cursor = "abc" }), "invalid_attachment");
        await ExpectAttAsync(() => Task.FromResult(AttachmentTaskIndexKeys.IndexKey("team1", "a/b")), "invalid_attachment");
        await Att(host, "att-team1").WriteAsync(Leader, Upload("t1", "team1-body", "att-team1"));
        var team2Index = Index(host, "t1", "team2");
        await ExpectAttAsync(() => team2Index.CountAsync(Leader), "forbidden");
        await ExpectAttAsync(() => Att(host, "att-x", "team2").WriteAsync(Leader, Upload("t1", "x", "att-x")), "forbidden");
    }

    [Fact]
    public async Task Task_index_lifecycle_paging_restart_concurrency_idempotency_and_no_leak()
    {
        using var ws = new TestWorkspace();
        var (host, root) = await StartAsync(ws);
        var index = Index(host, "t1");
        await Att(host, "att-a").WriteAsync(Leader, new AttachmentWriteRequest { Operation = "init", TaskId = "t1", AttachmentId = "att-a", Name = "a.txt", Mime = "text/plain", Size = 5, Tags = new() { "review" }, CommandId = "init-a" });
        await Att(host, "att-b").WriteAsync(Leader, Upload("t1", "SECRET-BODY-B", "att-b", new() { "docs" }));
        await Att(host, "att-c").WriteAsync(Leader, Upload("t1", "SECRET-BODY-C", "att-c"));
        await Att(host, "att-d").WriteAsync(Leader, Upload("t2", "OTHER-TASK", "att-d"));
        await Att(host, "att-a").WriteAsync(Leader, new AttachmentWriteRequest { Operation = "complete", TaskId = "t1", AttachmentId = "att-a", Name = "a.txt", Mime = "text/plain", Size = 5, ContentBase64 = B64("AAAAB"), CommandId = "complete-a" });
        await Att(host, "att-b").WriteAsync(Leader, new AttachmentWriteRequest { Operation = "add", TaskId = "t1", AttachmentId = "att-b", Name = "b.txt", Mime = "text/plain", Size = 13, ContentBase64 = B64("SECRET-BODY-2"), Tags = new() { "docs", "final" }, CommandId = "add-b" });
        await Att(host, "att-b").UpdateTagsAsync(Leader, new AttachmentTagsPatch { ExpectedVersion = 2, Tags = new() { "final" }, CommandId = "tags-b" });
        await Att(host, "att-b").CollectGarbageAsync(Leader);
        var count = await index.CountAsync(Reviewer);
        Assert.Equal(3, count.Count);
        var page1 = await index.ListAsync(Reviewer, new AttachmentListQuery { Limit = 2 });
        Assert.Equal(3, page1.Total);
        Assert.Equal(2, page1.Items.Count);
        Assert.True(page1.HasMore);
        Assert.Equal("2", page1.NextCursor);
        var page2 = await index.ListAsync(Reviewer, new AttachmentListQuery { Limit = 2, Cursor = page1.NextCursor });
        Assert.Single(page2.Items);
        Assert.False(page2.HasMore);
        var all = page1.Items.Concat(page2.Items).ToList();
        Assert.Equal(3, all.Select(i => i.AttachmentId).Distinct().Count());
        Assert.Equal(all.OrderBy(i => i.CreatedAt, StringComparer.Ordinal).ThenBy(i => i.AttachmentId, StringComparer.Ordinal).Select(i => i.AttachmentId), all.Select(i => i.AttachmentId));
        var b = all.Single(i => i.AttachmentId == "att-b");
        Assert.Equal(3, b.Version);
        Assert.Equal("ready", b.Status);
        Assert.Equal(new[] { "final" }, b.Tags.Select(t => t.Label));
        Assert.Equal(13, b.Size);
        var a = all.Single(i => i.AttachmentId == "att-a");
        Assert.Equal("ready", a.Status);
        Assert.Equal(new[] { "review" }, a.Tags.Select(t => t.Label));
        var json = JsonSerializer.Serialize(new { page1, page2 });
        Assert.DoesNotContain("SECRET-BODY", json);
        Assert.DoesNotContain("blob:", json);
        Assert.DoesNotContain(root, json);
        Assert.DoesNotContain("BlobRef", json);
        var replay = await Att(host, "att-b").WriteAsync(Leader, Upload("t1", "SECRET-BODY-B", "att-b", new() { "docs" }));
        Assert.True(replay.Replayed);
        Assert.Equal(3, (await index.CountAsync(Leader)).Count);

        var deleted = await Att(host, "att-c").DeleteAsync(Leader, new AttachmentDeleteRequest { ExpectedVersion = 1, CommandId = "del-c" });
        Assert.Equal("deleted", deleted.Status);
        await Att(host, "att-c").CollectGarbageAsync(Leader);
        var afterDelete = await index.ListAsync(Leader, new AttachmentListQuery { Limit = 100 });
        Assert.Equal(2, afterDelete.Total);
        Assert.Equal(2, (await index.CountAsync(Leader)).Count);
        Assert.DoesNotContain(afterDelete.Items, i => i.AttachmentId == "att-c");
        Assert.Equal(1, (await Index(host, "t2").CountAsync(Leader)).Count);

        await host.DisposeAsync();
        host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var restartedIndex = Index(host, "t1");
        Assert.Equal(2, (await restartedIndex.CountAsync(Leader)).Count);
        var restartedList = await restartedIndex.ListAsync(Leader, new AttachmentListQuery { Limit = 100 });
        Assert.Equal(2, restartedList.Total);
        Assert.Equal(2, restartedList.Items.Count);

        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "t3")).InitializeAsync("Task Three");
        var concurrent = Enumerable.Range(1, 8).Select(i => Att(host, "con-" + i).WriteAsync(Leader, Upload("t3", "CONCURRENT-" + i, "con-" + i))).ToArray();
        await Task.WhenAll(concurrent).WaitAsync(TimeSpan.FromSeconds(60));
        var cIndex = Index(host, "t3");
        var cCount = await cIndex.CountAsync(Leader);
        var cList = await cIndex.ListAsync(Leader, new AttachmentListQuery { Limit = 100 });
        Assert.Equal(8, cCount.Count);
        Assert.Equal(8, cList.Total);
        Assert.Equal(8, cList.Items.Count);
        Assert.Equal(8, cList.Items.Select(i => i.AttachmentId).Distinct().Count());
        Assert.Equal(cCount.Count, cList.Total);
        await host.DisposeAsync();
        host = null!;
    }
}
