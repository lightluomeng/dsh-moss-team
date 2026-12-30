using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentTagLibraryTests
{
    private const string OwnerToken = "owner-taglib-secret-0123456789";
    private const string LeaderSession = "taglib-leader-1";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws)
    {
        var hooks = new HooksOptions { PanelToken = "panel-taglib", AdminToken = "admin-taglib", AdapterToken = "adapter-taglib" };
        return await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } }, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, object? body = null)
    {
        var req = new HttpRequestMessage(method, path);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", OwnerToken);
        req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, LeaderSession);
        if (body is not null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task<(int Status, string Body)> SendAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
    }

    private static async Task<(HostHandle Host, long Epoch)> BootstrapAsync(TestWorkspace ws)
    {
        var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        await host.Commands.BindLeaderWithCasAsync("team1", LeaderSession, initial.LeaderEpoch, reason: "taglib-test");
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "t1")).InitializeAsync("Task One");
        return (host, (await host.Commands.GetTeamStateAsync("team1")).LeaderEpoch);
    }

    private static async Task<(int Status, string Body)> SaveLibraryAsync(HostHandle host, long revision, long epoch, string commandId, string value)
    {
        return await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", new { expectedRevision = revision, commandId, expectedLeaderEpoch = epoch, patch = new Dictionary<string, object> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = value } }));
    }

    private static string FieldValue(string body)
    {
        using var doc = JsonDocument.Parse(body);
        var root = doc.RootElement;
        var fields = root.TryGetProperty("fields", out var direct) ? direct : root.GetProperty("state").GetProperty("fields");
        return fields.EnumerateArray().Single(f => f.GetProperty("key").GetString() == TeamSettingsPolicy.AttachmentsTagLibraryKey).GetProperty("value").GetString() ?? "";
    }

    private static AttachmentWriteRequest Upload(string text, List<string>? tags, bool allowNewTags = true, string commandId = "upload") => new()
    {
        Operation = "upload",
        TaskId = "t1",
        Name = "report.txt",
        Mime = "text/plain",
        Size = Encoding.UTF8.GetByteCount(text),
        ContentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(text)),
        Tags = tags,
        AllowNewTags = allowNewTags,
        CommandId = commandId,
    };

    private static IAttachmentGrain Att(HostHandle host, string id) => host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", id));
    private static IAttachmentTagGrain Tags(HostHandle host) => host.Grains.GetGrain<IAttachmentTagGrain>(AttachmentKeys.TagKey("team1"));

    private static async Task<AttachmentException> ExpectAttAsync(Func<Task> action, string code, int http)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); } catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected attachment error '{code}' but call succeeded");
        var error = AttachmentErrors.Find(caught);
        Assert.True(error is not null, $"expected attachment error '{code}', got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, error!.Code);
        Assert.Equal(http, error.Http);
        return error;
    }

    [Fact]
    public async Task Tag_library_setting_controls_suggestions_upload_update_and_free_form_fallback()
    {
        using var ws = new TestWorkspace();
        var (started, epoch) = await BootstrapAsync(ws);
        var host = started;
        var leader = DiscussionActor.Session(LeaderSession);
        try
        {
            var initial = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config"));
            Assert.Equal(200, initial.Status);
            Assert.Equal("", FieldValue(initial.Body));
            var defaultBlocked = Att(host, "att-lib-default");
            await ExpectAttAsync(() => defaultBlocked.WriteAsync(leader, Upload("attachment-default", new() { "自由标签" }, commandId: "lib-default-upload")), "tag_not_allowed", 422);

            var save = await SaveLibraryAsync(host, 0, epoch, "taglib-save", " 评审 , 紧急 ，评审 ");
            Assert.Equal(200, save.Status);
            Assert.Equal("评审,紧急", FieldValue(save.Body));
            var savedRead = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config"));
            Assert.Equal("评审,紧急", FieldValue(savedRead.Body));

            await host.DisposeAsync();
            host = await StartAsync(ws);
            await host.WaitReadyAsync();
            var afterRestart = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config"));
            Assert.Equal(200, afterRestart.Status);
            Assert.Equal("评审,紧急", FieldValue(afterRestart.Body));

            var suggestions = await Tags(host).SuggestAsync(leader, null, 20);
            Assert.Equal(new[] { "调查", "交付", "验收", "评审", "紧急" }, suggestions.Items.Select(t => t.Label).ToArray());
            Assert.Equal(suggestions.Items.Count, suggestions.Items.Select(t => t.TagId).Distinct(StringComparer.Ordinal).Count());
            var filtered = await Tags(host).SuggestAsync(leader, "评", 20);
            Assert.Equal(new[] { "评审" }, filtered.Items.Select(t => t.Label).ToArray());

            var a = Att(host, "att-lib-a");
            var created = await a.WriteAsync(leader, Upload("attachment-a", new() { "评审", "交付" }, commandId: "lib-a-upload"));
            Assert.Equal(new[] { "评审", "交付" }, created.Meta.Tags.Select(t => t.Label).ToArray());
            var b = Att(host, "att-lib-b");
            var blockedUpload = await ExpectAttAsync(() => b.WriteAsync(leader, Upload("attachment-b", new() { "库外标签" }, commandId: "lib-b-upload")), "tag_not_allowed", 422);
            Assert.Contains("库外标签", blockedUpload.OffendingTags);
            await ExpectAttAsync(() => b.GetAsync(leader), "not_found", 404);
            Assert.DoesNotContain((await Tags(host).SuggestAsync(leader, null, 50)).Items, t => t.Label == "库外标签");
            var c = Att(host, "att-lib-c");
            var allowNewFalse = await c.WriteAsync(leader, Upload("attachment-c", new() { "紧急" }, allowNewTags: false, commandId: "lib-c-upload"));
            Assert.Equal(new[] { "紧急" }, allowNewFalse.Meta.Tags.Select(t => t.Label).ToArray());

            var shrink = await SaveLibraryAsync(host, 1, epoch, "taglib-shrink", "紧急");
            Assert.Equal(200, shrink.Status);
            Assert.Equal("紧急", FieldValue(shrink.Body));
            var suggestionsAfterShrink = await Tags(host).SuggestAsync(leader, null, 20);
            Assert.Equal(new[] { "调查", "交付", "验收", "紧急" }.OrderBy(x => x, StringComparer.Ordinal).ToArray(), suggestionsAfterShrink.Items.Select(t => t.Label).OrderBy(x => x, StringComparer.Ordinal).ToArray());
            var d = Att(host, "att-lib-d");
            var blockedAfterShrink = await ExpectAttAsync(() => d.WriteAsync(leader, Upload("attachment-d", new() { "评审" }, commandId: "lib-d-upload")), "tag_not_allowed", 422);
            Assert.Contains("评审", blockedAfterShrink.OffendingTags);

            var keepCurrent = await a.UpdateTagsAsync(leader, new AttachmentTagsPatch { ExpectedVersion = 1, Tags = new() { "评审", "紧急" }, CommandId = "lib-a-keep" });
            Assert.Equal(2, keepCurrent.Meta.Version);
            Assert.Equal(new[] { "评审", "紧急" }, keepCurrent.Meta.Tags.Select(t => t.Label).ToArray());
            var removed = await a.UpdateTagsAsync(leader, new AttachmentTagsPatch { ExpectedVersion = 2, Tags = new() { "紧急" }, CommandId = "lib-a-remove" });
            Assert.Equal(3, removed.Meta.Version);
            Assert.Equal(new[] { "紧急" }, removed.Meta.Tags.Select(t => t.Label).ToArray());
            var blockedReadd = await ExpectAttAsync(() => a.UpdateTagsAsync(leader, new AttachmentTagsPatch { ExpectedVersion = 3, Tags = new() { "评审" }, CommandId = "lib-a-readd" }), "tag_not_allowed", 422);
            Assert.Contains("评审", blockedReadd.OffendingTags);
            Assert.Equal(3, (await a.GetAsync(leader)).Version);

            var clear = await SaveLibraryAsync(host, 2, epoch, "taglib-clear", "");
            Assert.Equal(200, clear.Status);
            Assert.Equal("", FieldValue(clear.Body));
            var suggestionsFree = await Tags(host).SuggestAsync(leader, null, 50);
            Assert.Contains(suggestionsFree.Items, t => t.Label == "评审");
            var e = Att(host, "att-lib-e");
            await ExpectAttAsync(() => e.WriteAsync(leader, Upload("attachment-e", new() { "自由标签" }, commandId: "lib-e-upload")), "tag_not_allowed", 422);
            var builtinAfterClear = Att(host, "att-lib-e-builtin");
            var allowedAfterClear = await builtinAfterClear.WriteAsync(leader, Upload("attachment-e-builtin", new() { "验收" }, commandId: "lib-e-builtin-upload"));
            Assert.Equal(new[] { "验收" }, allowedAfterClear.Meta.Tags.Select(t => t.Label).ToArray());
        }
        finally
        {
            await host.DisposeAsync();
        }
    }
}
