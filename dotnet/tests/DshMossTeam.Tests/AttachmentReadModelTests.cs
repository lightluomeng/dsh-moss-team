using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentReadModelTests
{
    private static readonly DiscussionActor Leader = DiscussionActor.Session("sess-leader");
    private static readonly DiscussionActor Reviewer = DiscussionActor.Session("sess-reviewer");

    private sealed class Rig : IAsyncDisposable
    {
        public required HostHandle Host { get; init; }
        public required ToolFacade Facade { get; init; }
        public static async Task<Rig> StartAsync(TestWorkspace ws)
        {
            var root = ws.Workspace("ws");
            var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
            await host.WaitReadyAsync();
            var initial = await host.Commands.GetTeamStateAsync("team1");
            var leader = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", initial.LeaderEpoch, reason: "test-setup");
            await host.Commands.UpsertMemberAsync("team1", "rev-1", "Reviewer", "reviewer", "sess-reviewer", "descriptor", null, leader.LeaderEpoch);
            var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
            if (registry.Reader is null) registry.Reader = new OutboxCommittedReader(host.Grains, 250);
            return new Rig { Host = host, Facade = new ToolFacade(host.Grains, host.RegistryProvider) };
        }

        public async Task PumpAsync()
        {
            var pump = Host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
            for (var i = 0; i < 4; i += 1) await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 64, MaxEvents = 256 });
        }

        public async Task<JsonElement> ToolAsync(string tool, object args, string session = "sess-leader", string role = "leader")
        {
            var context = new ToolDispatchContext { SessionId = session, TeamId = "team1", Role = role, Snapshot = Host.Commands.GetAuthority("team1").Snapshot! };
            return await Facade.ExecuteAsync(tool, JsonSerializer.SerializeToElement(args), context, CancellationToken.None);
        }

        public async Task<string> CreateAsync(string title, string kind, string? parentId = null)
        {
            var args = new Dictionary<string, object?> { ["title"] = title, ["kind"] = kind, ["weight"] = 3, ["brief"] = "brief", ["commandId"] = "c-" + Guid.NewGuid().ToString("N") };
            if (parentId is not null) args["parentId"] = parentId;
            var result = await ToolAsync("dmt_create", args);
            Assert.True(result.GetProperty("ok").GetBoolean(), result.GetRawText());
            return result.GetProperty("data").GetProperty("taskId").GetString()!;
        }

        public async Task UploadAsync(string attachmentId, string taskId, string body, List<string>? tags = null)
        {
            var grain = Host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", attachmentId));
            await grain.WriteAsync(Leader, new AttachmentWriteRequest
            {
                Operation = "upload", TaskId = taskId, AttachmentId = attachmentId, Name = attachmentId + ".txt", Mime = "text/plain",
                Size = Encoding.UTF8.GetByteCount(body), ContentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(body)), Tags = tags, CommandId = "up-" + attachmentId,
            });
        }

        public async ValueTask DisposeAsync() => await Host.DisposeAsync();
    }

    private static JsonElement Data(JsonElement result)
    {
        Assert.True(result.GetProperty("ok").GetBoolean(), result.GetRawText());
        return result.GetProperty("data");
    }

    [Fact]
    public async Task Summary_list_tree_detail_use_real_attachment_counts_page_and_safe_metadata()
    {
        using var ws = new TestWorkspace();
        var rig = await Rig.StartAsync(ws);
        try
        {
            var root = await rig.CreateAsync("Root", "scenario");
            var child = await rig.CreateAsync("Child With Attachments", "impl", root);
            var empty = await rig.CreateAsync("Child Empty", "impl", root);
            await rig.PumpAsync();
            var uploads = Enumerable.Range(1, 21).Select(i => rig.UploadAsync("att-" + i, child, "SECRET-ATTACH-BODY-" + i)).ToArray();
            await Task.WhenAll(uploads).WaitAsync(TimeSpan.FromSeconds(60));
            var summary = Data(await rig.ToolAsync("dmt_summary", new { cardsLimit = 10, recentEventsLimit = 1 }));
            var cards = summary.GetProperty("taskCards").EnumerateArray().ToList();
            var childCard = cards.Single(c => c.GetProperty("id").GetString() == child);
            Assert.Equal(21, childCard.GetProperty("attachmentsCount").GetInt32());
            Assert.Equal(0, cards.Single(c => c.GetProperty("id").GetString() == empty).GetProperty("attachmentsCount").GetInt32());
            var list = Data(await rig.ToolAsync("dmt_list", new { limit = 10 }));
            Assert.All(list.GetProperty("items").EnumerateArray().Where(i => i.GetProperty("id").GetString() == empty), i => Assert.Equal(0, i.GetProperty("attachmentsCount").GetInt32()));
            Assert.Equal(21, list.GetProperty("items").EnumerateArray().Single(i => i.GetProperty("id").GetString() == child).GetProperty("attachmentsCount").GetInt32());
            var tree = Data(await rig.ToolAsync("dmt_tree", new { depth = 2, limit = 10 }));
            var nodes = tree.GetProperty("nodes").EnumerateArray().ToList();
            Assert.Equal(21, nodes.Single(n => n.GetProperty("id").GetString() == child).GetProperty("attachmentsCount").GetInt32());
            var detail = Data(await rig.ToolAsync("dmt_detail", new { id = child, sections = new[] { "attachments" } }));
            var attachments = detail.GetProperty("attachments");
            var items = attachments.GetProperty("items").EnumerateArray().ToList();
            Assert.Equal(20, items.Count);
            Assert.True(attachments.GetProperty("hasMore").GetBoolean());
            Assert.True(attachments.GetProperty("truncated").GetBoolean());
            Assert.Equal("20", attachments.GetProperty("nextCursor").GetString());
            Assert.Equal(20, items.Select(i => i.GetProperty("id").GetString()).Distinct().Count());
            var first = items[0];
            Assert.Equal(first.GetProperty("id").GetString(), first.GetProperty("attachmentId").GetString());
            Assert.Equal(child, first.GetProperty("taskId").GetString());
            Assert.Equal("ready", first.GetProperty("status").GetString());
            Assert.Equal(1, first.GetProperty("version").GetInt32());
            Assert.Equal("text/plain", first.GetProperty("mime").GetString());
            Assert.True(first.GetProperty("size").GetInt32() > 0);
            Assert.True(first.GetProperty("size").GetInt32() >= 20);
            Assert.Equal(64, first.GetProperty("sha256").GetString()!.Length);
            Assert.True(first.TryGetProperty("tagIds", out _));
            Assert.False(first.TryGetProperty("blobRef", out _));
            Assert.False(first.TryGetProperty("text", out _));
            var detailJson = detail.GetRawText();
            Assert.DoesNotContain("SECRET-ATTACH-BODY", detailJson);
            Assert.DoesNotContain("blob:", detailJson);
            Assert.DoesNotContain(ws.Workspace("ws"), detailJson);
            var summaryJson = summary.GetRawText();
            Assert.DoesNotContain("SECRET-ATTACH-BODY", summaryJson);
            Assert.DoesNotContain("blob:", summaryJson);
            var emptyDetail = Data(await rig.ToolAsync("dmt_detail", new { id = empty, sections = new[] { "attachments" } }));
            Assert.Empty(emptyDetail.GetProperty("attachments").GetProperty("items").EnumerateArray());
            Assert.False(emptyDetail.GetProperty("attachments").GetProperty("hasMore").GetBoolean());
            Assert.False(emptyDetail.GetProperty("attachments").GetProperty("truncated").GetBoolean());

            var deleted = await rig.Host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-1")).DeleteAsync(Leader, new AttachmentDeleteRequest { ExpectedVersion = 1, CommandId = "del-att-1" });
            Assert.Equal("deleted", deleted.Status);
            var afterDelete = Data(await rig.ToolAsync("dmt_detail", new { id = child, sections = new[] { "attachments" } }));
            Assert.Equal(20, afterDelete.GetProperty("attachments").GetProperty("items").EnumerateArray().Count());
            Assert.False(afterDelete.GetProperty("attachments").GetProperty("hasMore").GetBoolean());
            var afterSummary = Data(await rig.ToolAsync("dmt_summary", new { cardsLimit = 10, recentEventsLimit = 1 }));
            Assert.Equal(20, afterSummary.GetProperty("taskCards").EnumerateArray().Single(c => c.GetProperty("id").GetString() == child).GetProperty("attachmentsCount").GetInt32());
        }
        finally { await rig.DisposeAsync(); }
    }

    [Fact]
    public async Task Attachment_index_failure_is_fail_closed_stale_not_zero_and_permission_is_authority()
    {
        using var ws = new TestWorkspace();
        var rig = await Rig.StartAsync(ws);
        try
        {
            var root = await rig.CreateAsync("Root", "scenario");
            await rig.PumpAsync();
            try
            {
                ReadModelTestHooks.AttachmentCountOverride = (_, _) => Task.FromException<AttachmentTaskCount>(new TimeoutException("a8 timeout"));
                var timedOut = await rig.ToolAsync("dmt_summary", new { cardsLimit = 5, recentEventsLimit = 1 });
                Assert.False(timedOut.GetProperty("ok").GetBoolean());
                var error = timedOut.GetProperty("error");
                Assert.Equal("read_model_stale", error.GetProperty("code").GetString());
                Assert.True(error.GetProperty("retryable").GetBoolean());
                Assert.Equal("fail_closed", error.GetProperty("source").GetString());
                Assert.False(timedOut.TryGetProperty("data", out var bad) && bad.ValueKind is JsonValueKind.Object);
                ReadModelTestHooks.AttachmentCountOverride = (_, _) => Task.FromException<AttachmentTaskCount>(new InvalidOperationException("index down"));
                var unavailable = await rig.ToolAsync("dmt_list", new { limit = 5 });
                Assert.False(unavailable.GetProperty("ok").GetBoolean());
                Assert.Equal("read_model_stale", unavailable.GetProperty("error").GetProperty("code").GetString());
                Assert.True(unavailable.GetProperty("error").GetProperty("retryable").GetBoolean());
                ReadModelTestHooks.AttachmentListOverride = (_, _) => Task.FromException<AttachmentListPage>(new TimeoutException("a8 list timeout"));
                var detailFailed = await rig.ToolAsync("dmt_detail", new { id = root, sections = new[] { "attachments" } });
                Assert.False(detailFailed.GetProperty("ok").GetBoolean());
                Assert.Equal("read_model_stale", detailFailed.GetProperty("error").GetProperty("code").GetString());
                Assert.True(detailFailed.GetProperty("error").GetProperty("retryable").GetBoolean());
                ReadModelTestHooks.AttachmentCountOverride = (_, _) => Task.FromException<AttachmentTaskCount>(AttachmentErrors.Fail("forbidden", 403, "no permission"));
                var forbidden = await rig.ToolAsync("dmt_summary", new { cardsLimit = 5 });
                Assert.False(forbidden.GetProperty("ok").GetBoolean());
                Assert.Equal("forbidden", forbidden.GetProperty("error").GetProperty("code").GetString());
                Assert.False(forbidden.GetProperty("error").GetProperty("retryable").GetBoolean());
                Assert.Equal("authority", forbidden.GetProperty("error").GetProperty("source").GetString());
            }
            finally
            {
                ReadModelTestHooks.AttachmentCountOverride = null;
                ReadModelTestHooks.AttachmentListOverride = null;
            }
            var recovered = await rig.ToolAsync("dmt_summary", new { cardsLimit = 5, recentEventsLimit = 1 });
            Assert.True(recovered.GetProperty("ok").GetBoolean(), recovered.GetRawText());
            Assert.Equal(0, Data(recovered).GetProperty("taskCards").EnumerateArray().Single().GetProperty("attachmentsCount").GetInt32());
            var outsider = await rig.ToolAsync("dmt_summary", new { cardsLimit = 5 }, "sess-outsider", "member");
            Assert.False(outsider.GetProperty("ok").GetBoolean());
            Assert.Equal("forbidden", outsider.GetProperty("error").GetProperty("code").GetString());
            Assert.False(outsider.GetProperty("error").GetProperty("retryable").GetBoolean());
            var reviewer = await rig.ToolAsync("dmt_summary", new { cardsLimit = 5 }, "sess-reviewer", "reviewer");
            Assert.True(reviewer.GetProperty("ok").GetBoolean(), reviewer.GetRawText());
        }
        finally { await rig.DisposeAsync(); }
    }
}
