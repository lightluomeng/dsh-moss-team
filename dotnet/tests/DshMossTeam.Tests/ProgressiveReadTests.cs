using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class ProgressiveReadTests
{
    private const string AdapterToken = "progressive-read-adapter-token";

    private sealed class ReadClient : IAsyncDisposable
    {
        public HostHandle Host { get; }
        private readonly Dictionary<string, string> _tokens = new(StringComparer.Ordinal);

        private ReadClient(HostHandle host)
        {
            Host = host;
        }

        public static async Task<ReadClient> StartAsync(TestWorkspace workspace)
        {
            var root = workspace.Workspace("ws");
            var host = await HostHandle.StartWithConfigAsync(
                workspace,
                new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } },
                builder => builder.Configuration["DshMossTeam:Hooks:AdapterToken"] = AdapterToken,
                configureServices: services => services.AddDshMossTeamToolFacade());
            await host.WaitReadyAsync();
            await host.Commands.BindLeaderAsync("team1", "sess-leader");
            var client = new ReadClient(host);
            var bindings = new object[]
            {
                new { sessionId = "sess-leader", teamId = "team1", role = "leader" },
                new { sessionId = "sess-member", teamId = "team1", role = "member", memberId = "member-1" },
                new { sessionId = "sess-reviewer", teamId = "team1", role = "reviewer", memberId = "reviewer-1" },
            };
            var request = new HttpRequestMessage(HttpMethod.Post, "/v1/bootstrap")
            {
                Content = new StringContent(JsonSerializer.Serialize(new { adapterInstanceId = "progressive-read-tests", bindings }), Encoding.UTF8, "application/json"),
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", AdapterToken);
            using var response = await host.Client.SendAsync(request);
            var body = await response.Content.ReadAsStringAsync();
            Assert.True(response.IsSuccessStatusCode, body);
            using var doc = JsonDocument.Parse(body);
            foreach (var property in doc.RootElement.GetProperty("sessionTokens").EnumerateObject()) client._tokens[property.Name] = property.Value.GetString()!;
            return client;
        }

        public async Task<JsonElement> ToolAsync(string toolName, object args, string sessionId = "sess-leader")
        {
            var request = new HttpRequestMessage(HttpMethod.Post, $"/v1/teams/team1/tools/{toolName}")
            {
                Content = new StringContent(JsonSerializer.Serialize(new Dictionary<string, object?> { ["arguments"] = args }), Encoding.UTF8, "application/json"),
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _tokens[sessionId]);
            using var response = await Host.Client.SendAsync(request);
            var text = await response.Content.ReadAsStringAsync();
            using var doc = JsonDocument.Parse(text);
            Assert.Equal(200, (int)response.StatusCode);
            var result = doc.RootElement.GetProperty("result").Clone();
            ToolSchemaValidator.ValidateResult(toolName, result);
            return result;
        }

        public ToolDispatchContext Context(string sessionId, string role = "member", string? memberId = null) => new()
        {
            SessionId = sessionId, TeamId = "team1", Role = role, MemberId = memberId,
            Snapshot = Host.Commands.GetAuthority("team1").Snapshot!,
        };

        public async Task<JsonElement> ToolDirectAsync(string toolName, object args, string sessionId = "sess-leader")
        {
            var facade = new ToolFacade(Host.Grains, Host.RegistryProvider);
            var context = Context(sessionId, sessionId == "sess-leader" ? "leader" : "member", sessionId == "sess-member" ? "member-1" : null);
            var result = await facade.ExecuteAsync(toolName, JsonSerializer.SerializeToElement(args), context, CancellationToken.None);
            ToolSchemaValidator.ValidateResult(toolName, result);
            return result;
        }

        public async Task PumpAsync()
        {
            var registry = Host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
            if (registry.Reader is null) registry.Reader = new OutboxCommittedReader(Host.Grains, 250);
            var pump = Host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
            await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 64, MaxEvents = 256 });
            await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 64, MaxEvents = 256 });
        }

        public async ValueTask DisposeAsync() => await Host.DisposeAsync();
    }

    private static string DataString(JsonElement result, string name)
    {
        Assert.True(result.GetProperty("ok").GetBoolean(), result.GetRawText());
        return result.GetProperty("data").GetProperty(name).GetString()!;
    }

    private static JsonElement Data(JsonElement result)
    {
        Assert.True(result.GetProperty("ok").GetBoolean(), result.GetRawText());
        return result.GetProperty("data");
    }

    [Fact]
    public async Task Progressive_reads_consume_projection_with_cards_tree_events_detail_and_paging()
    {
        using var ws = new TestWorkspace();
        await using var client = await ReadClient.StartAsync(ws);
        var root = await client.ToolAsync("dmt_create", new { title = "Root", weight = 4, kind = "scenario", brief = "root brief", commandId = "p-root" });
        var rootId = DataString(root, "taskId");
        var first = await client.ToolAsync("dmt_create", new { parentId = rootId, title = "First", weight = 3, kind = "module", brief = "first description", commandId = "p-first" });
        var firstId = DataString(first, "taskId");
        var second = await client.ToolAsync("dmt_create", new { parentId = rootId, title = "Second", weight = 2, kind = "impl", commandId = "p-second" });
        var secondId = DataString(second, "taskId");
        var leaf = await client.ToolAsync("dmt_create", new { parentId = firstId, title = "Leaf", weight = 2, kind = "impl", commandId = "p-leaf" });
        var leafId = DataString(leaf, "taskId");
        await client.ToolAsync("dmt_change", new { id = firstId, field = "title", value = "First Renamed", commandId = "p-rename" });
        await client.ToolAsync("dmt_block", new { id = secondId, reason = "need leader", waitFor = new[] { "leader" }, commandId = "p-block" });
        var taskGrain = client.Host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", firstId));
        await taskGrain.ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "p-detail-ref", TaskId = firstId, DetailRef = "artifact:report.md", ActorSessionId = "sess-leader", ActorKind = "session" });
        await client.PumpAsync();
        var longComment = new string('x', 1500);
        var comment = await client.ToolAsync("dmt_comment", new { id = firstId, text = longComment, commandId = "p-comment" });
        var commentRef = DataString(comment, "ref");

        var summary = Data(await client.ToolAsync("dmt_summary", new { includeFocus = true, cardsLimit = 2, recentEventsLimit = 3 }));
        Assert.Equal(4, summary.GetProperty("counts").GetProperty("total").GetInt32());
        Assert.Equal(2, summary.GetProperty("container").GetProperty("open").GetInt32());
        Assert.Equal(4, summary.GetProperty("totals").GetProperty("live").GetInt32());
        Assert.Equal(2, summary.GetProperty("leaf").GetProperty("total").GetInt32());
        Assert.Equal(2, summary.GetProperty("taskCards").GetArrayLength());
        Assert.Equal(1, summary.GetProperty("treeDigest").GetProperty("childrenCount").GetInt32());
        Assert.Equal(4, summary.GetProperty("treeDigest").GetProperty("descendantCount").GetInt32());
        Assert.True(summary.GetProperty("more").GetProperty("hasMore").GetBoolean());
        Assert.Equal(2, summary.GetProperty("more").GetProperty("omittedCount").GetInt32());
        Assert.Contains(summary.GetProperty("focus").GetProperty("needMe").EnumerateArray(), c => c.GetProperty("id").GetString() == secondId);
        var summaryNoFocus = Data(await client.ToolAsync("dmt_summary", new { cardsLimit = 1, recentEventsLimit = 1 }));
        Assert.Equal(0, summaryNoFocus.GetProperty("focus").GetProperty("ready").GetArrayLength());
        var reads = new ProgressiveReads(client.Host.Grains);
        var turn = await reads.GetTurnAsync("team1", "sess-leader");
        Assert.NotNull(turn);
        Assert.True(turn!.RecentEvents.Count > 0);
        var auditInputs = await reads.GetAuditInputsAsync("team1", 0, 200);
        Assert.Contains(auditInputs, a => a.EventType == "task.created" && a.TaskId == rootId);
        Assert.All(auditInputs, a => Assert.Null(typeof(AuditDomainFactInput).GetProperty("Mode")));

        var page1 = Data(await client.ToolAsync("dmt_list", new { limit = 2 }));
        Assert.Equal(4, page1.GetProperty("total").GetInt32());
        Assert.Equal(2, page1.GetProperty("items").GetArrayLength());
        Assert.True(page1.GetProperty("truncated").GetBoolean());
        Assert.Equal(2, page1.GetProperty("omittedCount").GetInt32());
        var cursor = page1.GetProperty("nextCursor").GetString()!;
        var page2 = Data(await client.ToolAsync("dmt_list", new { limit = 2, cursor }));
        Assert.Equal(2, page2.GetProperty("items").GetArrayLength());
        Assert.False(page2.GetProperty("truncated").GetBoolean());
        var seenIds = page1.GetProperty("items").EnumerateArray().Concat(page2.GetProperty("items").EnumerateArray()).Select(c => c.GetProperty("id").GetString()).ToList();
        Assert.Equal(4, seenIds.Distinct().Count());
        var filtered = Data(await client.ToolAsync("dmt_list", new { statuses = new[] { "todo" }, blocked = true, parentId = rootId }));
        Assert.Equal(secondId, filtered.GetProperty("items")[0].GetProperty("id").GetString());
        Assert.True(filtered.GetProperty("items")[0].GetProperty("blocked").GetBoolean());
        Assert.Equal("leader", filtered.GetProperty("items")[0].GetProperty("waitFor")[0].GetString());
        var renamed = Data(await client.ToolAsync("dmt_list", new { ids = new[] { firstId }, fields = new[] { "brief", "refs" } }));
        Assert.Equal("First Renamed", renamed.GetProperty("items")[0].GetProperty("title").GetString());
        Assert.Equal("first description", renamed.GetProperty("items")[0].GetProperty("descPreview").GetProperty("text").GetString());

        var detail = Data(await client.ToolAsync("dmt_detail", new { id = firstId, sections = new[] { "detail", "tree", "events", "comments", "attachments", "children", "refs", "reviews" } }));
        Assert.Equal("First Renamed", detail.GetProperty("core").GetProperty("title").GetString());
        Assert.Equal("first description", detail.GetProperty("core").GetProperty("descPreview").GetProperty("text").GetString());
        Assert.Equal(1, detail.GetProperty("children").GetArrayLength());
        Assert.Equal(leafId, detail.GetProperty("children")[0].GetProperty("id").GetString());
        Assert.Contains(detail.GetProperty("comments").GetProperty("items").EnumerateArray(), c => c.GetProperty("ref").GetString() == commentRef);
        Assert.Contains(detail.GetProperty("refs").EnumerateArray(), r => r.GetProperty("path").GetString() == "artifact:report.md" && r.GetProperty("kind").GetString() == "detail_ref");
        Assert.Equal(0, detail.GetProperty("attachments").GetProperty("items").GetArrayLength());
        Assert.True(detail.GetProperty("events").GetProperty("items").GetArrayLength() >= 1);

        var treePage1 = Data(await client.ToolAsync("dmt_tree", new { depth = 2, limit = 2 }));
        Assert.Equal(3, treePage1.GetProperty("total").GetInt32());
        Assert.Equal(2, treePage1.GetProperty("nodes").GetArrayLength());
        Assert.True(treePage1.GetProperty("hasMore").GetBoolean());
        var treeCursor = treePage1.GetProperty("nextCursor").GetString()!;
        var treePage2 = Data(await client.ToolAsync("dmt_tree", new { depth = 2, limit = 2, cursor = treeCursor }));
        Assert.Equal(1, treePage2.GetProperty("nodes").GetArrayLength());
        Assert.False(treePage2.GetProperty("hasMore").GetBoolean());
        var subtree = Data(await client.ToolAsync("dmt_tree", new { taskId = firstId, depth = 2, limit = 10 }));
        Assert.Equal(2, subtree.GetProperty("nodes").GetArrayLength());
        Assert.Equal(1, subtree.GetProperty("nodes")[0].GetProperty("depth").GetInt32());
        Assert.Equal(2, subtree.GetProperty("nodes")[1].GetProperty("depth").GetInt32());

        var eventsAsc1 = Data(await client.ToolAsync("dmt_events", new { order = "asc", limit = 3, types = new[] { "task.created" } }));
        Assert.Equal(3, eventsAsc1.GetProperty("items").GetArrayLength());
        Assert.True(eventsAsc1.GetProperty("hasMore").GetBoolean());
        var eventsAsc2 = Data(await client.ToolAsync("dmt_events", new { order = "asc", limit = 3, cursor = eventsAsc1.GetProperty("nextCursor").GetString(), types = new[] { "task.created" } }));
        var ascAll = eventsAsc1.GetProperty("items").EnumerateArray().Concat(eventsAsc2.GetProperty("items").EnumerateArray()).ToList();
        Assert.True(ascAll.Count >= 4);
        Assert.Equal(ascAll.Count, ascAll.Select(e => e.GetProperty("eventId").GetString()).Distinct().Count());
        var eventsDesc = Data(await client.ToolAsync("dmt_events", new { order = "desc", limit = 2 }));
        Assert.Equal(2, eventsDesc.GetProperty("items").GetArrayLength());
        var eventsDescNext = Data(await client.ToolAsync("dmt_events", new { order = "desc", limit = 2, cursor = eventsDesc.GetProperty("nextCursor").GetString() }));
        Assert.DoesNotContain(eventsAge(eventsDesc), e => eventsAge(eventsDescNext).Any(x => x == e));

        var archivable = Data(await client.ToolAsync("dmt_archivable", new { days = 0 }));
        Assert.Equal(0, archivable.GetProperty("count").GetInt32());
        await client.ToolAsync("dmt_remove", new { id = leafId, reason = "cleanup", commandId = "p-remove" });
        var archivable2 = Data(await client.ToolAsync("dmt_archivable", new { days = 0 }));
        Assert.Contains(leafId, archivable2.GetProperty("wouldRemove").EnumerateArray().Select(x => x.GetString()!));
        var maintain = Data(await client.ToolAsync("dmt_board_maintain", new { dryRun = true }));
        Assert.True(maintain.GetProperty("board").GetProperty("counts").GetProperty("total").GetInt32() >= 3);
        Assert.Equal(0, maintain.GetProperty("inconsistencies").GetArrayLength());

        static IEnumerable<string> eventsAge(JsonElement events) => events.GetProperty("items").EnumerateArray().Select(e => e.GetProperty("eventId").GetString()!);
    }

    [Fact]
    public async Task Stale_projection_fails_closed_and_recovers_after_enrichment_retry()
    {
        using var ws = new TestWorkspace();
        await using var client = await ReadClient.StartAsync(ws);
        var created = await client.ToolAsync("dmt_create", new { title = "Task A", weight = 2, kind = "impl", commandId = "s-a" });
        var taskId = DataString(created, "taskId");
        await client.PumpAsync();
        var first = Data(await client.ToolAsync("dmt_list", new { }));
        Assert.Equal("Task A", first.GetProperty("items")[0].GetProperty("title").GetString());
        await client.ToolAsync("dmt_change", new { id = taskId, field = "title", value = "Task A Renamed", commandId = "s-rename" });
        await client.PumpAsync();
        var index = client.Host.Grains.GetGrain<ITaskCardIndexGrain>("team/team1/task-card-index");
        var throughBeforeFailure = (await index.GetStatusAsync()).ThroughFeedSeq;
        var oldHook = ReadModelTestHooks.BeforeTaskCardRead;
        try
        {
            ReadModelTestHooks.BeforeTaskCardRead = id => id == taskId ? new InvalidOperationException("injected") : null;
            var failed = await client.ToolAsync("dmt_list", new { });
            Assert.False(failed.GetProperty("ok").GetBoolean());
            Assert.Equal("read_model_stale", failed.GetProperty("error").GetProperty("code").GetString());
            Assert.True(failed.GetProperty("error").GetProperty("retryable").GetBoolean());
            Assert.Equal("fail_closed", failed.GetProperty("error").GetProperty("source").GetString());
            Assert.Equal(JsonValueKind.Null, failed.GetProperty("data").ValueKind);
            var staleStatus = await index.GetStatusAsync();
            Assert.True(staleStatus.Stale);
            Assert.Equal("task_enrichment_failed", staleStatus.StaleReason);
            Assert.Equal(throughBeforeFailure, staleStatus.ThroughFeedSeq);
        }
        finally
        {
            ReadModelTestHooks.BeforeTaskCardRead = oldHook;
        }
        var recovered = Data(await client.ToolAsync("dmt_list", new { }));
        Assert.Equal("Task A Renamed", recovered.GetProperty("items")[0].GetProperty("title").GetString());
        var indexAfter = client.Host.Grains.GetGrain<ITaskCardIndexGrain>("team/team1/task-card-index");
        var status = await indexAfter.GetStatusAsync();
        var feed = client.Host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var feedStatus = await feed.GetStatusAsync();
        Assert.False(status.Stale);
        Assert.Equal(feedStatus.FeedSeq, status.ThroughFeedSeq);
        await indexAfter.MarkStaleAsync("marked_stale");
        var refreshed = Data(await client.ToolAsync("dmt_summary", new { cardsLimit = 1 }));
        Assert.Equal("Task A Renamed", refreshed.GetProperty("taskCards")[0].GetProperty("title").GetString());
        Assert.False((await indexAfter.GetStatusAsync()).Stale);
    }

    [Fact]
    public async Task Content_read_authorizes_discussion_and_attachment_and_has_no_path_or_body_leak()
    {
        using var ws = new TestWorkspace();
        await using var client = await ReadClient.StartAsync(ws);
        var created = await client.ToolAsync("dmt_create", new { title = "Content Task", weight = 2, kind = "impl", commandId = "c-task" });
        var taskId = DataString(created, "taskId");
        var body = "SECRET_COMMENT_" + new string('y', 1400) + "_TAIL";
        var comment = await client.ToolAsync("dmt_comment", new { id = taskId, text = body, commandId = "c-comment" });
        var commentRef = DataString(comment, "ref");
        var read = Data(await client.ToolAsync("dmt_content_read", new { @ref = commentRef, offset = 15, maxBytes = 200 }));
        Assert.Equal(body.Substring(15, 200), read.GetProperty("content").GetString());
        Assert.Equal(215, read.GetProperty("nextOffset").GetInt32());
        Assert.True(read.GetProperty("truncated").GetBoolean());
        Assert.Equal(Encoding.UTF8.GetByteCount(body), read.GetProperty("totalBytes").GetInt32());
        Assert.Equal(Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(body))).ToLowerInvariant(), read.GetProperty("sha256").GetString());
        var paged = new StringBuilder();
        int? offset = 0;
        while (offset.HasValue)
        {
            var page = Data(await client.ToolAsync("dmt_content_read", new { @ref = commentRef, offset = offset.Value, maxBytes = 509 }));
            paged.Append(page.GetProperty("content").GetString());
            offset = page.GetProperty("nextOffset").ValueKind == JsonValueKind.Null ? null : page.GetProperty("nextOffset").GetInt32();
        }
        Assert.Equal(body, paged.ToString());

        var facade = new ToolFacade(client.Host.Grains, client.Host.RegistryProvider);
        var outsiderComment = await facade.ExecuteAsync("dmt_content_read", JsonSerializer.SerializeToElement(new { @ref = commentRef, offset = 0, maxBytes = 32 }), client.Context("sess-outsider"), CancellationToken.None);
        Assert.False(outsiderComment.GetProperty("ok").GetBoolean());
        Assert.Equal("forbidden", outsiderComment.GetProperty("error").GetProperty("code").GetString());
        Assert.Equal("authority", outsiderComment.GetProperty("error").GetProperty("source").GetString());
        Assert.DoesNotContain("SECRET_COMMENT", outsiderComment.GetRawText());
        Assert.DoesNotContain(ws.Root, outsiderComment.GetRawText());

        var otherTeamRef = AttachmentRules.BlobRefPrefix + "other/" + taskId + "/v1-" + new string('a', 64) + ".bin";
        var wrongTeam = await facade.ExecuteAsync("dmt_content_read", JsonSerializer.SerializeToElement(new { @ref = otherTeamRef }), client.Context("sess-leader", "leader"), CancellationToken.None);
        Assert.Equal("not_found", wrongTeam.GetProperty("error").GetProperty("code").GetString());
        var traversal = await facade.ExecuteAsync("dmt_content_read", JsonSerializer.SerializeToElement(new { @ref = "../outside.txt" }), client.Context("sess-leader", "leader"), CancellationToken.None);
        Assert.Equal("unsupported_ref", traversal.GetProperty("error").GetProperty("code").GetString());
        var artifact = await facade.ExecuteAsync("dmt_content_read", JsonSerializer.SerializeToElement(new { @ref = "artifact:report.md" }), client.Context("sess-leader", "leader"), CancellationToken.None);
        Assert.Equal("unsupported_ref", artifact.GetProperty("error").GetProperty("code").GetString());
        Assert.DoesNotContain("report.md", artifact.GetRawText());

        var binary = new byte[] { 0xFF, 0x00, 0x01, 0xFE, 0x7F };
        var binaryB64 = Convert.ToBase64String(binary);
        var binarySha = Convert.ToHexString(SHA256.HashData(binary)).ToLowerInvariant();
        var attachment = client.Host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-bin"));
        var uploaded = await attachment.WriteAsync(DiscussionActor.Session("sess-leader"), new AttachmentWriteRequest
        {
            Operation = "upload", TaskId = taskId, Name = "blob.bin", Mime = "application/octet-stream", Size = binary.Length, ContentBase64 = binaryB64, CommandId = "c-att-bin",
        });
        var blobRef = uploaded.Meta.BlobRef;
        var binaryRead = Data(await client.ToolAsync("dmt_content_read", new { @ref = blobRef, offset = 0, maxBytes = 16 }));
        Assert.Equal("binary", binaryRead.GetProperty("kind").GetString());
        Assert.Equal(JsonValueKind.Null, binaryRead.GetProperty("content").ValueKind);
        Assert.Equal(JsonValueKind.Null, binaryRead.GetProperty("nextOffset").ValueKind);
        Assert.False(binaryRead.GetProperty("truncated").GetBoolean());
        Assert.Equal(binary.Length, binaryRead.GetProperty("totalBytes").GetInt32());
        Assert.Equal(binarySha, binaryRead.GetProperty("sha256").GetString());
        Assert.Equal("application/octet-stream", binaryRead.GetProperty("mime").GetString());
        Assert.Equal(blobRef, binaryRead.GetProperty("ref").GetString());
        Assert.DoesNotContain(binaryB64, binaryRead.GetRawText());
        var badBinaryOffset = await facade.ExecuteAsync("dmt_content_read", JsonSerializer.SerializeToElement(new { @ref = blobRef, offset = 1 }), client.Context("sess-leader", "leader"), CancellationToken.None);
        Assert.Equal("invalid_params", badBinaryOffset.GetProperty("error").GetProperty("code").GetString());
        var outsiderAttachment = await facade.ExecuteAsync("dmt_content_read", JsonSerializer.SerializeToElement(new { @ref = blobRef, offset = 0, maxBytes = 16 }), client.Context("sess-outsider"), CancellationToken.None);
        Assert.Equal("forbidden", outsiderAttachment.GetProperty("error").GetProperty("code").GetString());
        Assert.DoesNotContain(binaryB64, outsiderAttachment.GetRawText());
        Assert.DoesNotContain(blobRef, outsiderAttachment.GetRawText());
        Assert.DoesNotContain(ws.Root, outsiderAttachment.GetRawText());

        var textBody = "hello attachment world";
        var textAttachment = client.Host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-text"));
        var textUploaded = await textAttachment.WriteAsync(DiscussionActor.Session("sess-leader"), new AttachmentWriteRequest
        {
            Operation = "upload", TaskId = taskId, Name = "note.txt", Mime = "text/plain", Size = Encoding.UTF8.GetByteCount(textBody),
            ContentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(textBody)), CommandId = "c-att-text",
        });
        var textRead = Data(await client.ToolAsync("dmt_content_read", new { @ref = textUploaded.Meta.BlobRef, offset = 6, maxBytes = 10 }));
        Assert.Equal("text", textRead.GetProperty("kind").GetString());
        Assert.Equal("attachment", textRead.GetProperty("content").GetString());
        Assert.Equal(16, textRead.GetProperty("nextOffset").GetInt32());
        Assert.True(textRead.GetProperty("truncated").GetBoolean());
    }

    [Fact]
    public async Task Big_board_513_reads_consume_projection_without_per_task_point_reads()
    {
        using var ws = new TestWorkspace();
        await using var client = await ReadClient.StartAsync(ws);
        var board = client.Host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        var root = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "b2-big-root", Title = "Big Root", Kind = "scenario", Weight = 4, Status = "todo" });
        for (var i = 1; i <= 512; i++)
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = $"b2-big-{i}", ParentId = root.TaskId, Title = $"Task {i}", Kind = "impl", Weight = 2, Status = "todo" });
        var summary = Data(await client.ToolAsync("dmt_summary", new { includeFocus = true, cardsLimit = 15, recentEventsLimit = 5 }));
        Assert.Equal(513, summary.GetProperty("counts").GetProperty("total").GetInt32());
        Assert.Equal(513, summary.GetProperty("totals").GetProperty("live").GetInt32());
        Assert.Equal(15, summary.GetProperty("taskCards").GetArrayLength());
        Assert.Equal(513, summary.GetProperty("treeDigest").GetProperty("descendantCount").GetInt32());
        Assert.Equal(1, summary.GetProperty("treeDigest").GetProperty("childrenCount").GetInt32());
        Assert.Equal(498, summary.GetProperty("more").GetProperty("omittedCount").GetInt32());
        var list = Data(await client.ToolAsync("dmt_list", new { limit = 50 }));
        Assert.Equal(513, list.GetProperty("total").GetInt32());
        Assert.Equal(50, list.GetProperty("items").GetArrayLength());
        Assert.Equal(463, list.GetProperty("omittedCount").GetInt32());
        var list2 = Data(await client.ToolAsync("dmt_list", new { limit = 50, cursor = list.GetProperty("nextCursor").GetString() }));
        Assert.Equal(50, list2.GetProperty("items").GetArrayLength());
        var tree = Data(await client.ToolAsync("dmt_tree", new { depth = 2, limit = 100 }));
        Assert.Equal(513, tree.GetProperty("total").GetInt32());
        Assert.Equal(100, tree.GetProperty("nodes").GetArrayLength());
        Assert.Equal(413, tree.GetProperty("omittedCount").GetInt32());
        var summaryDefault = await client.ToolAsync("dmt_summary", new { });
        var listDefault = await client.ToolAsync("dmt_list", new { limit = 20 });
        var treeDefault = await client.ToolAsync("dmt_tree", new { depth = 1, limit = 20 });
        Console.WriteLine($"B2_BUDGET_BYTES summaryData={Encoding.UTF8.GetByteCount(summaryDefault.GetProperty("data").GetRawText())} summaryResult={Encoding.UTF8.GetByteCount(summaryDefault.GetRawText())} listData={Encoding.UTF8.GetByteCount(listDefault.GetProperty("data").GetRawText())} listResult={Encoding.UTF8.GetByteCount(listDefault.GetRawText())} treeData={Encoding.UTF8.GetByteCount(treeDefault.GetProperty("data").GetRawText())} treeResult={Encoding.UTF8.GetByteCount(treeDefault.GetRawText())}");
        var oldHook = ReadModelTestHooks.BeforeTaskCardRead;
        var reads = new List<string>();
        try
        {
            ReadModelTestHooks.BeforeTaskCardRead = id => { reads.Add(id); return null; };
            var summaryAgain = Data(await client.ToolAsync("dmt_summary", new { includeFocus = true, cardsLimit = 10, recentEventsLimit = 5 }));
            var listAgain = Data(await client.ToolAsync("dmt_list", new { limit = 20 }));
            var treeAgain = Data(await client.ToolAsync("dmt_tree", new { depth = 1, limit = 20 }));
            Assert.Equal(513, summaryAgain.GetProperty("counts").GetProperty("total").GetInt32());
            Assert.Equal(20, listAgain.GetProperty("items").GetArrayLength());
            Assert.True(treeAgain.GetProperty("nodes").GetArrayLength() >= 1);
        }
        finally
        {
            ReadModelTestHooks.BeforeTaskCardRead = oldHook;
        }
        Assert.Empty(reads);
        var index = client.Host.Grains.GetGrain<ITaskCardIndexGrain>("team/team1/task-card-index");
        var status = await index.GetStatusAsync();
        Assert.False(status.Stale);
        Assert.True(status.Built);
        Assert.Equal(513, status.CardCount);
    }

    [Fact]
    public async Task Content_read_utf8_paging_preserves_chinese_emoji_mixed_ascii_and_rejects_mid_character_offset()
    {
        using var ws = new TestWorkspace();
        await using var client = await ReadClient.StartAsync(ws);
        var created = await client.ToolAsync("dmt_create", new { title = "UTF8 content", weight = 2, kind = "impl", commandId = "utf8-task" });
        var taskId = DataString(created, "taskId");
        var body = string.Concat(Enumerable.Repeat("中文内容😀", 100));
        var comment = await client.ToolAsync("dmt_comment", new { id = taskId, text = body, commandId = "utf8-comment" });
        var commentRef = DataString(comment, "ref");
        var first = Data(await client.ToolAsync("dmt_content_read", new { @ref = commentRef, offset = 0, maxBytes = 5 }));
        Assert.Equal("中", first.GetProperty("content").GetString());
        Assert.Equal(3, first.GetProperty("nextOffset").GetInt32());
        Assert.DoesNotContain("\uFFFD", first.GetProperty("content").GetString());
        var secondHttp = Data(await client.ToolAsync("dmt_content_read", new { @ref = commentRef, offset = 3, maxBytes = 5 }));
        Assert.Equal("文", secondHttp.GetProperty("content").GetString());
        Assert.Equal(6, secondHttp.GetProperty("nextOffset").GetInt32());
        var rebuilt = new StringBuilder();
        int? offset = first.GetProperty("nextOffset").ValueKind == JsonValueKind.Null ? null : first.GetProperty("nextOffset").GetInt32();
        rebuilt.Append(first.GetProperty("content").GetString());
        var pages = 0;
        while (offset.HasValue)
        {
            var page = Data(await client.ToolDirectAsync("dmt_content_read", new { @ref = commentRef, offset = offset.Value, maxBytes = 5 }));
            var content = page.GetProperty("content").GetString()!;
            Assert.DoesNotContain("\uFFFD", content);
            rebuilt.Append(content);
            pages++;
            if (page.GetProperty("nextOffset").ValueKind == JsonValueKind.Null)
            {
                Assert.False(page.GetProperty("truncated").GetBoolean());
                offset = null;
            }
            else
            {
                Assert.True(page.GetProperty("truncated").GetBoolean());
                var next = page.GetProperty("nextOffset").GetInt32();
                Assert.True(next > offset.Value);
                offset = next;
            }
        }
        Assert.Equal(body, rebuilt.ToString());
        Assert.True(pages > 100);
        var bytes = Encoding.UTF8.GetBytes(body);
        var mid = await client.ToolDirectAsync("dmt_content_read", new { @ref = commentRef, offset = 1, maxBytes = 5 });
        Assert.False(mid.GetProperty("ok").GetBoolean());
        Assert.Equal("invalid_params", mid.GetProperty("error").GetProperty("code").GetString());
        var pastEnd = await client.ToolDirectAsync("dmt_content_read", new { @ref = commentRef, offset = bytes.Length + 1, maxBytes = 5 });
        Assert.Equal("invalid_params", pastEnd.GetProperty("error").GetProperty("code").GetString());

        var smallBody = string.Concat(Enumerable.Repeat("中文😀A", 2));
        var smallRef = await new FileDiscussionBlobStore(client.Host.RegistryProvider).PutTextAsync("team1", smallBody);
        for (var maxBytes = 1; maxBytes <= 8; maxBytes++)
        {
            var smallText = new StringBuilder();
            int? smallOffset = 0;
            while (smallOffset.HasValue)
            {
                var page = Data(await client.ToolAsync("dmt_content_read", new { @ref = smallRef, offset = smallOffset.Value, maxBytes }));
                var content = page.GetProperty("content").GetString()!;
                Assert.DoesNotContain("\uFFFD", content);
                smallText.Append(content);
                smallOffset = page.GetProperty("nextOffset").ValueKind == JsonValueKind.Null ? null : page.GetProperty("nextOffset").GetInt32();
            }
            Assert.Equal(smallBody, smallText.ToString());
        }

        var mixed = string.Concat(Enumerable.Repeat("A中😀éB", 2));
        var textAttachment = client.Host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-utf8"));
        var uploaded = await textAttachment.WriteAsync(DiscussionActor.Session("sess-leader"), new AttachmentWriteRequest
        {
            Operation = "upload", TaskId = taskId, Name = "mixed.txt", Mime = "text/plain", Size = Encoding.UTF8.GetByteCount(mixed),
            ContentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(mixed)), CommandId = "utf8-attachment",
        });
        for (var maxBytes = 1; maxBytes <= 8; maxBytes++)
        {
            var attachmentText = new StringBuilder();
            int? attachmentOffset = 0;
            while (attachmentOffset.HasValue)
            {
                var page = Data(await client.ToolAsync("dmt_content_read", new { @ref = uploaded.Meta.BlobRef, offset = attachmentOffset.Value, maxBytes }));
                var content = page.GetProperty("content").GetString()!;
                Assert.DoesNotContain("\uFFFD", content);
                attachmentText.Append(content);
                attachmentOffset = page.GetProperty("nextOffset").ValueKind == JsonValueKind.Null ? null : page.GetProperty("nextOffset").GetInt32();
            }
            Assert.Equal(mixed, attachmentText.ToString());
        }
        var mixedMid = await client.ToolAsync("dmt_content_read", new { @ref = uploaded.Meta.BlobRef, offset = 2, maxBytes = 5 });
        Assert.Equal("invalid_params", mixedMid.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public async Task Tree_default_folds_completed_and_archived_branches_honors_independent_flags_and_reports_hidden_children()
    {
        using var ws = new TestWorkspace();
        await using var client = await ReadClient.StartAsync(ws);
        var root = await client.ToolAsync("dmt_create", new { title = "Tree Root", weight = 4, kind = "scenario", commandId = "fold-root" });
        var rootId = DataString(root, "taskId");
        var open = await client.ToolAsync("dmt_create", new { parentId = rootId, title = "Open child", weight = 2, kind = "impl", commandId = "fold-open" });
        var openId = DataString(open, "taskId");
        var completed = await client.ToolAsync("dmt_create", new { parentId = rootId, title = "Completed child", weight = 2, kind = "impl", commandId = "fold-completed" });
        var completedId = DataString(completed, "taskId");
        var startCompleted = await client.ToolAsync("dmt_start", new { id = completedId, reason = "begin", commandId = "fold-start" });
        Assert.True(startCompleted.GetProperty("ok").GetBoolean(), startCompleted.GetRawText());
        var submitCompleted = await client.ToolAsync("dmt_submit", new { id = completedId, comment = "done", commandId = "fold-submit" });
        Assert.True(submitCompleted.GetProperty("ok").GetBoolean(), submitCompleted.GetRawText());
        var acceptCompleted = await client.ToolAsync("dmt_accept", new { id = completedId, comment = "approved", commandId = "fold-accept" }, "sess-reviewer");
        Assert.True(acceptCompleted.GetProperty("ok").GetBoolean(), acceptCompleted.GetRawText());
        Assert.Equal("completed", DataString(acceptCompleted, "status"));
        var archived = await client.ToolAsync("dmt_create", new { parentId = rootId, title = "Archived child", weight = 2, kind = "impl", commandId = "fold-archived" });
        var archivedId = DataString(archived, "taskId");
        await client.ToolAsync("dmt_archive", new { id = archivedId, reason = "old", confirm = "archive", commandId = "fold-archive" });
        var completedArchived = await client.ToolAsync("dmt_create", new { parentId = rootId, title = "Completed archived child", weight = 2, kind = "impl", commandId = "fold-both" });
        var completedArchivedId = DataString(completedArchived, "taskId");
        var startBoth = await client.ToolAsync("dmt_start", new { id = completedArchivedId, reason = "begin", commandId = "fold-both-start" });
        Assert.True(startBoth.GetProperty("ok").GetBoolean(), startBoth.GetRawText());
        var submitBoth = await client.ToolAsync("dmt_submit", new { id = completedArchivedId, comment = "done", commandId = "fold-both-submit" });
        Assert.True(submitBoth.GetProperty("ok").GetBoolean(), submitBoth.GetRawText());
        var acceptBoth = await client.ToolAsync("dmt_accept", new { id = completedArchivedId, comment = "approved", commandId = "fold-both-accept" }, "sess-reviewer");
        Assert.True(acceptBoth.GetProperty("ok").GetBoolean(), acceptBoth.GetRawText());
        Assert.Equal("completed", DataString(acceptBoth, "status"));
        await client.ToolAsync("dmt_archive", new { id = completedArchivedId, reason = "done and old", confirm = "archive", commandId = "fold-both-archive" });
        await client.PumpAsync();

        static List<string> Ids(JsonElement tree) => tree.GetProperty("nodes").EnumerateArray().Select(n => n.GetProperty("id").GetString()!).ToList();
        static JsonElement Node(JsonElement tree, string id) => tree.GetProperty("nodes").EnumerateArray().Single(n => n.GetProperty("id").GetString() == id);

        var defaultTree = Data(await client.ToolAsync("dmt_tree", new { depth = 2, limit = 100 }));
        Assert.Equal(new[] { rootId, openId }, Ids(defaultTree).OrderBy(x => x, StringComparer.Ordinal).ToArray());
        Assert.True(Node(defaultTree, rootId).GetProperty("hasMoreChildren").GetBoolean());
        Assert.False(Node(defaultTree, openId).GetProperty("hasMoreChildren").GetBoolean());
        Assert.Equal(2, defaultTree.GetProperty("total").GetInt32());

        var closedTree = Data(await client.ToolAsync("dmt_tree", new { depth = 2, limit = 100, expandClosed = true }));
        Assert.Contains(completedId, Ids(closedTree));
        Assert.DoesNotContain(archivedId, Ids(closedTree));
        Assert.DoesNotContain(completedArchivedId, Ids(closedTree));
        Assert.True(Node(closedTree, rootId).GetProperty("hasMoreChildren").GetBoolean());
        Assert.False(Node(closedTree, completedId).GetProperty("hasMoreChildren").GetBoolean());

        var archivedTree = Data(await client.ToolAsync("dmt_tree", new { depth = 2, limit = 100, expandArchived = true }));
        Assert.Contains(archivedId, Ids(archivedTree));
        Assert.DoesNotContain(completedId, Ids(archivedTree));
        Assert.DoesNotContain(completedArchivedId, Ids(archivedTree));
        Assert.True(Node(archivedTree, rootId).GetProperty("hasMoreChildren").GetBoolean());

        var full = Data(await client.ToolAsync("dmt_tree", new { depth = 2, limit = 100, expandClosed = true, expandArchived = true }));
        Assert.Equal(5, full.GetProperty("total").GetInt32());
        Assert.Equal(5, Ids(full).Distinct().Count());
        Assert.False(Node(full, rootId).GetProperty("hasMoreChildren").GetBoolean());
        Assert.All(full.GetProperty("nodes").EnumerateArray().Where(n => n.GetProperty("id").GetString() != rootId), n => Assert.False(n.GetProperty("hasMoreChildren").GetBoolean()));

        var shallow = Data(await client.ToolAsync("dmt_tree", new { depth = 1, limit = 100, expandClosed = true, expandArchived = true }));
        Assert.Single(Ids(shallow));
        Assert.True(Node(shallow, rootId).GetProperty("hasMoreChildren").GetBoolean());

        var page1 = Data(await client.ToolAsync("dmt_tree", new { depth = 2, limit = 2, expandClosed = true, expandArchived = true }));
        Assert.True(Node(page1, rootId).GetProperty("hasMoreChildren").GetBoolean());
        var cursor = page1.GetProperty("nextCursor").GetString()!;
        var mismatched = await client.ToolAsync("dmt_tree", new { depth = 2, limit = 2, expandClosed = false, expandArchived = true, cursor });
        Assert.Equal("cursor_invalid", mismatched.GetProperty("error").GetProperty("code").GetString());
        var tampered = await client.ToolAsync("dmt_tree", new { depth = 2, limit = 2, expandClosed = true, expandArchived = true, cursor = cursor.Substring(0, cursor.Length - 1) + (cursor[^1] == 'A' ? 'B' : 'A') });
        Assert.Equal("cursor_invalid", tampered.GetProperty("error").GetProperty("code").GetString());
        var paged = new List<string>(Ids(page1));
        while (cursor is not null)
        {
            var page = Data(await client.ToolAsync("dmt_tree", new { depth = 2, limit = 2, expandClosed = true, expandArchived = true, cursor }));
            paged.AddRange(Ids(page));
            cursor = page.GetProperty("nextCursor").ValueKind == JsonValueKind.Null ? null : page.GetProperty("nextCursor").GetString();
        }
        Assert.Equal(5, paged.Count);
        Assert.Equal(5, paged.Distinct().Count());
        Assert.Equal(Ids(full).OrderBy(x => x, StringComparer.Ordinal), paged.OrderBy(x => x, StringComparer.Ordinal));
    }

    [Fact]
    public async Task List_opaque_cursor_binds_snapshot_and_filter_and_rejects_move_filter_rebuild_tamper()
    {
        using var ws = new TestWorkspace();
        await using var client = await ReadClient.StartAsync(ws);
        var root = await client.ToolAsync("dmt_create", new { title = "Cursor Root", weight = 4, kind = "scenario", commandId = "cur-root" });
        var rootId = DataString(root, "taskId");
        var a = await client.ToolAsync("dmt_create", new { parentId = rootId, title = "A", weight = 2, kind = "impl", commandId = "cur-a" });
        var aId = DataString(a, "taskId");
        var b = await client.ToolAsync("dmt_create", new { parentId = rootId, title = "B", weight = 2, kind = "impl", commandId = "cur-b" });
        var bId = DataString(b, "taskId");
        var c = await client.ToolAsync("dmt_create", new { parentId = rootId, title = "C", weight = 2, kind = "impl", commandId = "cur-c" });
        var cId = DataString(c, "taskId");
        await client.PumpAsync();
        static List<string> Ids(JsonElement list) => list.GetProperty("items").EnumerateArray().Select(c => c.GetProperty("id").GetString()!).ToList();

        var full = Data(await client.ToolAsync("dmt_list", new { limit = 50 }));
        Assert.Equal(4, full.GetProperty("total").GetInt32());
        var fullIds = Ids(full);
        var first = Data(await client.ToolAsync("dmt_list", new { limit = 2 }));
        var cursor1 = first.GetProperty("nextCursor").GetString()!;
        Assert.NotEqual(aId, cursor1);
        Assert.DoesNotContain(aId, cursor1);
        var second = Data(await client.ToolAsync("dmt_list", new { limit = 2, cursor = cursor1 }));
        Assert.Equal(fullIds, Ids(first).Concat(Ids(second)).ToList());
        Assert.Equal(4, Ids(first).Concat(Ids(second)).Distinct().Count());
        Assert.True(first.GetProperty("truncated").GetBoolean());
        Assert.False(second.GetProperty("truncated").GetBoolean());
        Assert.Equal(JsonValueKind.Null, second.GetProperty("nextCursor").ValueKind);
        var tamperedCursor = cursor1.Substring(0, cursor1.Length - 2) + (cursor1[^2] == 'A' ? "BB" : "AA");
        var tampered = await client.ToolAsync("dmt_list", new { limit = 2, cursor = tamperedCursor });
        Assert.Equal("cursor_invalid", tampered.GetProperty("error").GetProperty("code").GetString());

        await client.ToolAsync("dmt_move", new { id = aId, afterId = cId, commandId = "cur-move" });
        await client.PumpAsync();
        var movedOld = await client.ToolAsync("dmt_list", new { limit = 2, cursor = cursor1 });
        Assert.False(movedOld.GetProperty("ok").GetBoolean());
        Assert.Equal("cursor_invalid", movedOld.GetProperty("error").GetProperty("code").GetString());
        var movedFull = Data(await client.ToolAsync("dmt_list", new { limit = 50 }));
        var movedFirst = Data(await client.ToolAsync("dmt_list", new { limit = 2 }));
        var movedSecond = Data(await client.ToolAsync("dmt_list", new { limit = 2, cursor = movedFirst.GetProperty("nextCursor").GetString() }));
        Assert.Equal(Ids(movedFull), Ids(movedFirst).Concat(Ids(movedSecond)).ToList());
        Assert.Equal(4, Ids(movedFirst).Concat(Ids(movedSecond)).Distinct().Count());
        Assert.NotEqual(fullIds, Ids(movedFull));

        var todoFirst = Data(await client.ToolAsync("dmt_list", new { limit = 2, statuses = new[] { "todo" } }));
        var todoCursor = todoFirst.GetProperty("nextCursor").GetString()!;
        var filterChanged = await client.ToolAsync("dmt_list", new { limit = 2, statuses = new[] { "inprocess" }, cursor = todoCursor });
        Assert.Equal("cursor_invalid", filterChanged.GetProperty("error").GetProperty("code").GetString());
        await client.ToolAsync("dmt_start", new { id = bId, reason = "begin", commandId = "cur-start" });
        await client.PumpAsync();
        var statusChanged = await client.ToolAsync("dmt_list", new { limit = 2, statuses = new[] { "todo" }, cursor = todoCursor });
        Assert.Equal("cursor_invalid", statusChanged.GetProperty("error").GetProperty("code").GetString());

        var beforeArchive = Data(await client.ToolAsync("dmt_list", new { limit = 2 }));
        var archiveCursor = beforeArchive.GetProperty("nextCursor").GetString()!;
        await client.ToolAsync("dmt_archive", new { id = aId, reason = "old", confirm = "archive", commandId = "cur-archive" });
        await client.PumpAsync();
        var afterArchive = await client.ToolAsync("dmt_list", new { limit = 2, cursor = archiveCursor });
        Assert.Equal("cursor_invalid", afterArchive.GetProperty("error").GetProperty("code").GetString());

        var rebuildFirst = Data(await client.ToolAsync("dmt_list", new { limit = 2 }));
        var rebuildCursor = rebuildFirst.GetProperty("nextCursor").GetString()!;
        var index = client.Host.Grains.GetGrain<ITaskCardIndexGrain>("team/team1/task-card-index");
        var rebuilt = await index.RebuildAsync();
        Assert.True(rebuilt.Success, rebuilt.ErrorCode);
        var afterRebuild = await client.ToolAsync("dmt_list", new { limit = 2, cursor = rebuildCursor });
        Assert.Equal("cursor_invalid", afterRebuild.GetProperty("error").GetProperty("code").GetString());

        var insertFirst = Data(await client.ToolAsync("dmt_list", new { limit = 2 }));
        var insertCursor = insertFirst.GetProperty("nextCursor").GetString()!;
        await client.ToolAsync("dmt_create", new { parentId = rootId, title = "D", weight = 2, kind = "impl", commandId = "cur-d" });
        await client.PumpAsync();
        var afterInsert = await client.ToolAsync("dmt_list", new { limit = 2, cursor = insertCursor });
        Assert.Equal("cursor_invalid", afterInsert.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public async Task Immediate_tool_reads_reflect_lifecycle_writes_without_waiting_for_outbox_pump_and_preserve_block_reason()
    {
        using var ws = new TestWorkspace();
        await using var client = await ReadClient.StartAsync(ws);
        var created = Data(await client.ToolAsync("dmt_create", new { title = "Write read task", weight = 2, kind = "impl", mailbox = true, commandId = "m133-create" }));
        Assert.Equal("m1", created.GetProperty("taskId").GetString());
        Assert.Equal("todo", created.GetProperty("status").GetString());
        var createdDetail = Data(await client.ToolAsync("dmt_detail", new { id = "m1" }));
        var createdAt = createdDetail.GetProperty("core").GetProperty("updatedAt").GetString()!;
        Assert.Equal(1, createdDetail.GetProperty("core").GetProperty("rev").GetInt64());
        Assert.Equal("todo", createdDetail.GetProperty("core").GetProperty("status").GetString());
        Assert.True(createdDetail.GetProperty("core").GetProperty("mailbox").GetBoolean());

        var started = Data(await client.ToolAsync("dmt_start", new { id = "m1", reason = "begin write-read check", commandId = "m133-start" }));
        Assert.Equal("inprocess", started.GetProperty("status").GetString());
        Assert.Equal(2, started.GetProperty("rev").GetInt64());
        var duplicateStart = await client.ToolAsync("dmt_start", new { id = "m1", commandId = "m133-start-duplicate" });
        Assert.False(duplicateStart.GetProperty("ok").GetBoolean());
        Assert.Equal("invalid_transition", duplicateStart.GetProperty("error").GetProperty("code").GetString());
        Assert.Contains("'inprocess'", duplicateStart.GetProperty("error").GetProperty("message").GetString());

        var afterStartList = Data(await client.ToolAsync("dmt_list", new { ids = new[] { "m1" } }));
        Assert.Equal(1, afterStartList.GetProperty("total").GetInt32());
        var listed = afterStartList.GetProperty("items")[0];
        Assert.Equal("inprocess", listed.GetProperty("status").GetString());
        Assert.True(listed.GetProperty("mailbox").GetBoolean());
        Assert.True(string.CompareOrdinal(listed.GetProperty("updatedAt").GetString(), createdAt) > 0);
        Assert.Equal(1, Data(await client.ToolAsync("dmt_list", new { statuses = new[] { "inprocess" } })).GetProperty("total").GetInt32());
        Assert.Equal(0, Data(await client.ToolAsync("dmt_list", new { statuses = new[] { "todo" } })).GetProperty("total").GetInt32());

        var afterStartDetail = Data(await client.ToolAsync("dmt_detail", new { id = "m1" }));
        var core = afterStartDetail.GetProperty("core");
        Assert.Equal("inprocess", core.GetProperty("status").GetString());
        Assert.Equal(2, core.GetProperty("rev").GetInt64());
        Assert.True(string.CompareOrdinal(core.GetProperty("updatedAt").GetString(), createdAt) > 0);
        Assert.False(core.GetProperty("blocked").GetBoolean());
        Assert.True(core.GetProperty("mailbox").GetBoolean());
        Assert.Equal(JsonValueKind.Null, core.GetProperty("blockReason").ValueKind);

        var afterStartSummary = Data(await client.ToolAsync("dmt_summary", new { includeFocus = true, cardsLimit = 5 }));
        Assert.Equal(0, afterStartSummary.GetProperty("counts").GetProperty("todo").GetInt32());
        Assert.Equal(1, afterStartSummary.GetProperty("counts").GetProperty("inprocess").GetInt32());
        Assert.Equal(0, afterStartSummary.GetProperty("counts").GetProperty("completed").GetInt32());
        Assert.Equal(1, afterStartSummary.GetProperty("counts").GetProperty("total").GetInt32());
        Assert.Equal(1, afterStartSummary.GetProperty("totals").GetProperty("active").GetInt32());
        Assert.Equal(0, afterStartSummary.GetProperty("totals").GetProperty("completed").GetInt32());
        Assert.Equal(1, afterStartSummary.GetProperty("work").GetProperty("inprocess").GetInt32());
        Assert.Equal(1, afterStartSummary.GetProperty("aggregate").GetProperty("inProgress").GetInt32());
        Assert.Equal(0, afterStartSummary.GetProperty("aggregate").GetProperty("processed").GetInt32());
        Assert.Equal("inprocess", afterStartSummary.GetProperty("taskCards")[0].GetProperty("status").GetString());
        Assert.Equal("inprocess", afterStartSummary.GetProperty("treeDigest").GetProperty("topChildren")[0].GetProperty("status").GetString());
        Assert.Equal(0, afterStartSummary.GetProperty("focus").GetProperty("ready").GetArrayLength());
        Assert.Equal(0, afterStartSummary.GetProperty("focus").GetProperty("orphan").GetArrayLength());
        Assert.Equal(0, afterStartSummary.GetProperty("focus").GetProperty("waiting").GetArrayLength());

        const string blockReason = "等待用户确认 B 方案";
        var blocked = Data(await client.ToolAsync("dmt_block", new { id = "m1", reason = blockReason, commandId = "m133-block" }));
        Assert.True(blocked.GetProperty("blocked").GetBoolean());
        Assert.Equal(blockReason, blocked.GetProperty("blockReason").GetString());
        var blockedDetail = Data(await client.ToolAsync("dmt_detail", new { id = "m1" }));
        Assert.True(blockedDetail.GetProperty("core").GetProperty("blocked").GetBoolean());
        Assert.Equal(blockReason, blockedDetail.GetProperty("core").GetProperty("blockReason").GetString());
        Assert.Equal("leader", blockedDetail.GetProperty("core").GetProperty("waitFor")[0].GetString());
        Assert.Equal("inprocess", blockedDetail.GetProperty("core").GetProperty("status").GetString());
        Assert.True(blockedDetail.GetProperty("core").GetProperty("mailbox").GetBoolean());
        Assert.Equal(3, blockedDetail.GetProperty("core").GetProperty("rev").GetInt64());
        var blockedList = Data(await client.ToolAsync("dmt_list", new { blocked = true }));
        Assert.Equal(1, blockedList.GetProperty("total").GetInt32());
        Assert.Equal("m1", blockedList.GetProperty("items")[0].GetProperty("id").GetString());
        var blockedSummary = Data(await client.ToolAsync("dmt_summary", new { includeFocus = true, cardsLimit = 5 }));
        Assert.Equal(1, blockedSummary.GetProperty("aggregate").GetProperty("blocked").GetInt32());
        Assert.Equal(1, blockedSummary.GetProperty("focus").GetProperty("needMe").GetArrayLength());
        Assert.Equal("m1", blockedSummary.GetProperty("focus").GetProperty("needMe")[0].GetProperty("id").GetString());
        Assert.Equal(0, blockedSummary.GetProperty("focus").GetProperty("ready").GetArrayLength());
        Assert.Equal(0, blockedSummary.GetProperty("focus").GetProperty("orphan").GetArrayLength());

        var unblocked = Data(await client.ToolAsync("dmt_unblock", new { id = "m1", reason = "方案已确认", commandId = "m133-unblock" }));
        Assert.False(unblocked.GetProperty("blocked").GetBoolean());
        var unblockedDetail = Data(await client.ToolAsync("dmt_detail", new { id = "m1" }));
        Assert.False(unblockedDetail.GetProperty("core").GetProperty("blocked").GetBoolean());
        Assert.Equal(JsonValueKind.Null, unblockedDetail.GetProperty("core").GetProperty("blockReason").ValueKind);
        Assert.Equal("inprocess", unblockedDetail.GetProperty("core").GetProperty("status").GetString());
        Assert.Equal(4, unblockedDetail.GetProperty("core").GetProperty("rev").GetInt64());
        Assert.Equal(0, Data(await client.ToolAsync("dmt_list", new { blocked = true })).GetProperty("total").GetInt32());
        Assert.Equal(0, Data(await client.ToolAsync("dmt_summary", new { includeFocus = true, cardsLimit = 5 })).GetProperty("focus").GetProperty("ready").GetArrayLength());

        var progressed = Data(await client.ToolAsync("dmt_progress", new { id = "m1", field = "reason", value = "write-read verified", commandId = "m133-progress" }));
        Assert.Equal(5, progressed.GetProperty("rev").GetInt64());
        Assert.Equal("inprocess", progressed.GetProperty("status").GetString());
        Assert.Equal(5, Data(await client.ToolAsync("dmt_detail", new { id = "m1" })).GetProperty("core").GetProperty("rev").GetInt64());

        var submitted = Data(await client.ToolAsync("dmt_submit", new { id = "m1", comment = "ready for review", commandId = "m133-submit" }));
        Assert.Equal("todo", submitted.GetProperty("status").GetString());
        Assert.Equal("review", submitted.GetProperty("stage").GetString());
        var submittedDetail = Data(await client.ToolAsync("dmt_detail", new { id = "m1" }));
        Assert.Equal("todo", submittedDetail.GetProperty("core").GetProperty("status").GetString());
        Assert.Equal("review", submittedDetail.GetProperty("core").GetProperty("stage").GetString());
        Assert.Equal(6, submittedDetail.GetProperty("core").GetProperty("rev").GetInt64());
        Assert.Equal(1, Data(await client.ToolAsync("dmt_list", new { statuses = new[] { "todo" } })).GetProperty("total").GetInt32());
        var reviewSummary = Data(await client.ToolAsync("dmt_summary", new { includeFocus = true, cardsLimit = 5 }));
        Assert.Equal(1, reviewSummary.GetProperty("counts").GetProperty("todo").GetInt32());
        Assert.Equal(0, reviewSummary.GetProperty("work").GetProperty("inprocess").GetInt32());
        Assert.Equal(1, reviewSummary.GetProperty("aggregate").GetProperty("pendingReview").GetInt32());
        Assert.Equal(1, reviewSummary.GetProperty("focus").GetProperty("ready").GetArrayLength());
        Assert.Equal("m1", reviewSummary.GetProperty("focus").GetProperty("ready")[0].GetProperty("id").GetString());
        Assert.Equal(1, reviewSummary.GetProperty("focus").GetProperty("orphan").GetArrayLength());

        var accepted = Data(await client.ToolAsync("dmt_accept", new { id = "m1", comment = "approved", commandId = "m133-accept" }, "sess-reviewer"));
        Assert.Equal("completed", accepted.GetProperty("status").GetString());
        var completedDetail = Data(await client.ToolAsync("dmt_detail", new { id = "m1" }));
        Assert.Equal("completed", completedDetail.GetProperty("core").GetProperty("status").GetString());
        Assert.Equal(7, completedDetail.GetProperty("core").GetProperty("rev").GetInt64());
        var completedList = Data(await client.ToolAsync("dmt_list", new { statuses = new[] { "completed" } }));
        Assert.Equal(1, completedList.GetProperty("total").GetInt32());
        Assert.Equal("completed", completedList.GetProperty("items")[0].GetProperty("status").GetString());
        var completedSummary = Data(await client.ToolAsync("dmt_summary", new { includeFocus = true, cardsLimit = 5 }));
        Assert.Equal(0, completedSummary.GetProperty("counts").GetProperty("inprocess").GetInt32());
        Assert.Equal(1, completedSummary.GetProperty("counts").GetProperty("completed").GetInt32());
        Assert.Equal(0, completedSummary.GetProperty("totals").GetProperty("active").GetInt32());
        Assert.Equal(1, completedSummary.GetProperty("totals").GetProperty("completed").GetInt32());
        Assert.Equal(0, completedSummary.GetProperty("work").GetProperty("inprocess").GetInt32());
        Assert.Equal(1, completedSummary.GetProperty("aggregate").GetProperty("processed").GetInt32());
        Assert.Equal(0, completedSummary.GetProperty("focus").GetProperty("ready").GetArrayLength());
        Assert.Equal(0, completedSummary.GetProperty("focus").GetProperty("orphan").GetArrayLength());

        var created2 = Data(await client.ToolAsync("dmt_create", new { title = "Second lifecycle", weight = 2, kind = "impl", commandId = "m133-create-2" }));
        Assert.Equal("m2", created2.GetProperty("taskId").GetString());
        Assert.False(Data(await client.ToolAsync("dmt_detail", new { id = "m2" })).GetProperty("core").GetProperty("mailbox").GetBoolean());
        await client.ToolAsync("dmt_change", new { id = "m2", field = "title", value = "Second renamed", commandId = "m133-change-title" });
        var renamedList = Data(await client.ToolAsync("dmt_list", new { ids = new[] { "m2" } }));
        Assert.Equal("Second renamed", renamedList.GetProperty("items")[0].GetProperty("title").GetString());
        Assert.False(renamedList.GetProperty("items")[0].GetProperty("mailbox").GetBoolean());
        await client.ToolAsync("dmt_change", new { id = "m2", field = "mailbox", value = true, commandId = "m133-change-mailbox" });
        var mailboxList = Data(await client.ToolAsync("dmt_list", new { ids = new[] { "m2" } }));
        Assert.True(mailboxList.GetProperty("items")[0].GetProperty("mailbox").GetBoolean());
        Assert.True(Data(await client.ToolAsync("dmt_detail", new { id = "m2" })).GetProperty("core").GetProperty("mailbox").GetBoolean());
        await client.ToolAsync("dmt_stage_to", new { id = "m2", stage = "review", reason = "queue review", commandId = "m133-stage" });
        var stagedDetail = Data(await client.ToolAsync("dmt_detail", new { id = "m2" }));
        Assert.Equal("review", stagedDetail.GetProperty("core").GetProperty("stage").GetString());
        Assert.Equal("todo", stagedDetail.GetProperty("core").GetProperty("status").GetString());
        await client.ToolAsync("dmt_arrange", new { id = "m2", agent = "leader", reason = "leader reviews", commandId = "m133-arrange" });
        var arrangedDetail = Data(await client.ToolAsync("dmt_detail", new { id = "m2" }));
        Assert.Equal("inprocess", arrangedDetail.GetProperty("core").GetProperty("status").GetString());
        Assert.Equal("leader", arrangedDetail.GetProperty("core").GetProperty("agent").GetString());
        Assert.Equal("review", arrangedDetail.GetProperty("core").GetProperty("stage").GetString());
        Assert.Equal(0, Data(await client.ToolAsync("dmt_summary", new { includeFocus = true, cardsLimit = 5 })).GetProperty("focus").GetProperty("ready").GetArrayLength());
        await client.ToolAsync("dmt_reopen", new { id = "m2", reason = "needs another pass", commandId = "m133-reopen" }, "sess-reviewer");
        var reopenedDetail = Data(await client.ToolAsync("dmt_detail", new { id = "m2" }));
        Assert.Equal("todo", reopenedDetail.GetProperty("core").GetProperty("status").GetString());
        Assert.Equal("development", reopenedDetail.GetProperty("core").GetProperty("stage").GetString());
        Assert.Equal(JsonValueKind.Null, reopenedDetail.GetProperty("core").GetProperty("agent").ValueKind);
        Assert.Equal(1, Data(await client.ToolAsync("dmt_list", new { statuses = new[] { "todo" } })).GetProperty("total").GetInt32());
        var finalSummary = Data(await client.ToolAsync("dmt_summary", new { includeFocus = true, cardsLimit = 5 }));
        Assert.Equal(1, finalSummary.GetProperty("counts").GetProperty("todo").GetInt32());
        Assert.Equal(1, finalSummary.GetProperty("aggregate").GetProperty("processed").GetInt32());
        Assert.Equal("m2", finalSummary.GetProperty("focus").GetProperty("ready")[0].GetProperty("id").GetString());
    }

    [Fact]
    public async Task Content_read_streams_large_attachment_text_in_64k_pages_and_maps_integrity_or_missing_files()
    {
        using var ws = new TestWorkspace();
        await using var client = await ReadClient.StartAsync(ws);
        var created = await client.ToolAsync("dmt_create", new { title = "Stream content", weight = 2, kind = "impl", commandId = "p2-task" });
        var taskId = DataString(created, "taskId");
        var body = string.Concat(Enumerable.Repeat("附件流式读取-中文😀-ABC-0123456789\n", 16000));
        var bytes = Encoding.UTF8.GetBytes(body);
        var sha = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
        var attachment = client.Host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-large-text"));
        var uploaded = await attachment.WriteAsync(DiscussionActor.Session("sess-leader"), new AttachmentWriteRequest
        {
            Operation = "upload", TaskId = taskId, Name = "big.txt", Mime = "text/plain", Size = bytes.LongLength, ContentBase64 = Convert.ToBase64String(bytes), CommandId = "p2-large-text-up",
        });
        var pages = 0;
        var offset = 0;
        var rebuilt = new StringBuilder();
        int? next = 0;
        while (next.HasValue)
        {
            var page = Data(await client.ToolAsync("dmt_content_read", new { @ref = uploaded.Meta.BlobRef, offset, maxBytes = 65536 }));
            Assert.Equal("text", page.GetProperty("kind").GetString());
            Assert.Equal(sha, page.GetProperty("sha256").GetString());
            Assert.Equal(bytes.Length, page.GetProperty("totalBytes").GetInt32());
            Assert.Equal("text/plain", page.GetProperty("mime").GetString());
            Assert.Equal(offset, page.GetProperty("offset").GetInt32());
            var content = page.GetProperty("content").GetString()!;
            Assert.DoesNotContain("\uFFFD", content);
            rebuilt.Append(content);
            pages++;
            next = page.GetProperty("nextOffset").ValueKind == JsonValueKind.Null ? null : page.GetProperty("nextOffset").GetInt32();
            Assert.Equal(next.HasValue, page.GetProperty("truncated").GetBoolean());
            if (next.HasValue) { Assert.True(next.Value > offset); offset = next.Value; }
        }
        Assert.True(pages > 3);
        Assert.Equal(body, rebuilt.ToString());

        var descriptor = await attachment.GetContentDescriptorAsync(DiscussionActor.Session("sess-leader"));
        var store = new FileAttachmentBlobStore(client.Host.RegistryProvider);
        var physical = store.ResolvePhysicalPath("team1", descriptor.RelativePath, descriptor.ContentRootRelative);
        Assert.True(File.Exists(physical));
        var original = await File.ReadAllBytesAsync(physical);
        var tampered = (byte[])original.Clone();
        tampered[100] ^= 0x01;
        await File.WriteAllBytesAsync(physical, tampered);
        var damaged = await client.ToolDirectAsync("dmt_content_read", new { @ref = uploaded.Meta.BlobRef, offset = 0, maxBytes = 64 });
        Assert.False(damaged.GetProperty("ok").GetBoolean());
        Assert.Equal("blob_integrity_failed", damaged.GetProperty("error").GetProperty("code").GetString());
        Assert.DoesNotContain("附件流式读取", damaged.GetRawText());
        File.Delete(physical);
        var missing = await client.ToolDirectAsync("dmt_content_read", new { @ref = uploaded.Meta.BlobRef, offset = 0, maxBytes = 64 });
        Assert.False(missing.GetProperty("ok").GetBoolean());
        Assert.Equal("not_found", missing.GetProperty("error").GetProperty("code").GetString());
        Assert.Equal("ready", (await attachment.GetAsync(DiscussionActor.Session("sess-leader"))).Status);

        var binary = new byte[] { 0xFF, 0x00, 0x01, 0xFE, 0x7F, 0x10, 0x20 };
        var binAttachment = client.Host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-large-bin"));
        var binUploaded = await binAttachment.WriteAsync(DiscussionActor.Session("sess-leader"), new AttachmentWriteRequest
        {
            Operation = "upload", TaskId = taskId, Name = "blob.bin", Mime = "application/octet-stream", Size = binary.Length, ContentBase64 = Convert.ToBase64String(binary), CommandId = "p2-large-bin-up",
        });
        var binDescriptor = await binAttachment.GetContentDescriptorAsync(DiscussionActor.Session("sess-leader"));
        var binPhysical = store.ResolvePhysicalPath("team1", binDescriptor.RelativePath, binDescriptor.ContentRootRelative);
        var binBytes = await File.ReadAllBytesAsync(binPhysical);
        binBytes[0] ^= 0xFF;
        await File.WriteAllBytesAsync(binPhysical, binBytes);
        var binDamaged = await client.ToolDirectAsync("dmt_content_read", new { @ref = binUploaded.Meta.BlobRef, offset = 0, maxBytes = 16 });
        Assert.False(binDamaged.GetProperty("ok").GetBoolean());
        Assert.Equal("blob_integrity_failed", binDamaged.GetProperty("error").GetProperty("code").GetString());
        Assert.DoesNotContain(Convert.ToBase64String(binary), binDamaged.GetRawText());
    }
}
