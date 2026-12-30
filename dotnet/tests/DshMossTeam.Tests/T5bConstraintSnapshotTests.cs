using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Orleans.Core.Internal;
using Orleans.Serialization;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class T5bConstraintSnapshotTests
{
    private const string OwnerToken = "owner-t5b-snapshot-0123456789abcdef";
    private const string AdapterToken = "adapter-t5b-snapshot-0123456789abcdef";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws)
    {
        var options = ws.Options(Array.Empty<TeamRegistration>());
        var host = await HostHandle.StartFromOptionsAsync(options, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddDshMossTeamToolFacade();
            services.AddDshMossTeamHooks(new HooksOptions { AdapterToken = AdapterToken, PanelToken = AdapterToken + "-panel", AdminToken = AdapterToken + "-admin" });
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
        await host.WaitReadyAsync();
        return host;
    }

    private static string TeamIdFor(string root)
    {
        var key = TeamPathPolicy.NormalizePath(root).Replace('\\', '/').TrimEnd('/').ToLowerInvariant();
        var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();
        return "ws-" + digest[..24];
    }

    private static HttpRequestMessage OwnerRequest(HttpMethod method, string path, string session, object? body = null)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", OwnerToken);
        request.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is not null) request.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return request;
    }

    private static HttpRequestMessage AdapterRequest(HttpMethod method, string path, object? body = null)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", AdapterToken);
        if (body is not null) request.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return request;
    }

    private static async Task<(int Status, string Body, JsonElement Json)> SendAsync(HostHandle host, HttpRequestMessage request)
    {
        using var response = await host.Client.SendAsync(request);
        var body = await response.Content.ReadAsStringAsync();
        JsonElement json = default;
        try { using var doc = JsonDocument.Parse(body); json = doc.RootElement.Clone(); } catch { }
        return ((int)response.StatusCode, body, json);
    }

    [Fact]
    public async Task Constraint_snapshot_is_owner_leader_only_typed_read_only_and_contains_no_raw_task_text()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("snapshot");
        var host = await StartAsync(ws);
        await using var lifetime = host;
        var teamId = TeamIdFor(root);
        var boot = await SendAsync(host, OwnerRequest(HttpMethod.Post, "/v1/workspace-teams/bootstrap", "sess-leader", new { workspaceRoot = root }));
        Assert.True(boot.Status == 200, boot.Body);
        var registered = await SendAsync(host, AdapterRequest(HttpMethod.Post, "/v1/bootstrap", new { adapterInstanceId = "t5b-snapshot-adapter", bindings = new[] { new { sessionId = "sess-leader", teamId, role = "leader" }, new { sessionId = "sess-dev", teamId, role = "member" } } }));
        Assert.True(registered.Status == 200, registered.Body);

        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "snap-root", Title = "Root Secret Title", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "snap-a", ParentId = "m1", Title = "Alpha secret body", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "snap-b", ParentId = "m1", Title = "Beta secret body", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "snap-c", ParentId = "m1", Title = "Gamma secret body", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "snap-arch", Title = "Archived Secret Title", Kind = "scenario" });
        var dev1Task = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(teamId, "m1.1"));
        await dev1Task.ArrangeTaskAsync(new TaskArrangeRequest { CommandId = "snap-p1", TaskId = "m1.1", Agent = "dev-1", ActorSessionId = "sess-leader", ActorKind = "session" });
        var dev2Task = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(teamId, "m1.2"));
        await dev2Task.StartTaskAsync(new TaskStartRequest { CommandId = "snap-p2", TaskId = "m1.2", ActorSessionId = "sess-dev", ActorKind = "session" });
        var doneTask = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(teamId, "m1.3"));
        await doneTask.StartTaskAsync(new TaskStartRequest { CommandId = "snap-p3a", TaskId = "m1.3", ActorSessionId = "sess-dev", ActorKind = "session" });
        await doneTask.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "snap-p3b", TaskId = "m1.3", ActorSessionId = "sess-dev", ActorKind = "session" });
        await doneTask.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "snap-p3c", TaskId = "m1.3", ActorSessionId = "sess-dev", ActorKind = "session" });
        await board.ArchiveTaskAsync(new TaskArchiveRequest { CommandId = "snap-archive", TaskId = "m2", Trigger = "user", Reason = "hidden" });
        var state = await board.GetBoardAsync();
        var path = $"/v1/teams/{teamId}/constraint/snapshot";

        var ok = await SendAsync(host, OwnerRequest(HttpMethod.Get, path, "sess-leader"));
        Assert.True(ok.Status == 200, ok.Body);
        Assert.Equal(teamId, ok.Json.GetProperty("teamId").GetString());
        var boardJson = ok.Json.GetProperty("board");
        Assert.Equal(0, boardJson.GetProperty("actionableCount").GetInt32());
        Assert.Equal(2, boardJson.GetProperty("inProgressCount").GetInt32());
        Assert.Equal(1, boardJson.GetProperty("unassignedInProgressCount").GetInt32());
        Assert.Equal(state.TreeRev, boardJson.GetProperty("revision").GetInt64());
        Assert.Equal(JsonValueKind.Number, boardJson.GetProperty("actionableCount").ValueKind);
        var byAssignee = ok.Json.GetProperty("inProgressByAssignee");
        Assert.Equal(1, byAssignee.GetProperty("dev-1").GetInt32());
        Assert.False(byAssignee.TryGetProperty("dev-2", out _));
        var rootTask = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(teamId, "m1"));
        await rootTask.UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "snap-block-root", TaskId = "m1", Blocked = true, WaitFor = new List<string> { "leader" }, ActorSessionId = "sess-leader", ActorKind = "session" });
        var blockedSnapshot = await SendAsync(host, OwnerRequest(HttpMethod.Get, path, "sess-leader"));
        Assert.True(blockedSnapshot.Status == 200, blockedSnapshot.Body);
        Assert.Equal(0, blockedSnapshot.Json.GetProperty("board").GetProperty("actionableCount").GetInt32());
        Assert.Equal(2, blockedSnapshot.Json.GetProperty("board").GetProperty("inProgressCount").GetInt32());
        Assert.Equal(1, blockedSnapshot.Json.GetProperty("board").GetProperty("unassignedInProgressCount").GetInt32());
        var discussion = ok.Json.GetProperty("discussion");
        Assert.True(discussion.GetProperty("available").GetBoolean());
        Assert.False(discussion.GetProperty("hasActiveRound").GetBoolean());
        Assert.Equal(0, discussion.GetProperty("roundRevision").GetInt64());
        Assert.Equal(0, discussion.GetProperty("total").GetInt32());
        Assert.Equal(0, discussion.GetProperty("pending").GetInt32());
        Assert.Equal(0, discussion.GetProperty("awaitingLeader").GetInt32());
        foreach (var secret in new[] { "Root Secret Title", "Alpha secret body", "Beta secret body", "Gamma secret body", "Archived Secret Title", "Brief", "Detail", "Refs" })
            Assert.DoesNotContain(secret, ok.Body, StringComparison.Ordinal);

        var nonLeader = await SendAsync(host, OwnerRequest(HttpMethod.Get, path, "sess-dev"));
        Assert.True(nonLeader.Status == 403, nonLeader.Body);
        var adapter = await SendAsync(host, AdapterRequest(HttpMethod.Get, path));
        Assert.True(adapter.Status == 401 || adapter.Status == 403, adapter.Body);
        var withoutCredentials = await SendAsync(host, new HttpRequestMessage(HttpMethod.Get, path));
        Assert.Equal(401, withoutCredentials.Status);
        var wrongBearer = new HttpRequestMessage(HttpMethod.Get, path);
        wrongBearer.Headers.Authorization = new AuthenticationHeaderValue("Bearer", "not-owner-token");
        wrongBearer.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, "sess-leader");
        var wrongBearerResult = await SendAsync(host, wrongBearer);
        Assert.Equal(401, wrongBearerResult.Status);
        var unknownSession = await SendAsync(host, OwnerRequest(HttpMethod.Get, path, "sess-unknown"));
        Assert.True(unknownSession.Status == 401 || unknownSession.Status == 403 || unknownSession.Status == 404, unknownSession.Body);
        var crossTeam = await SendAsync(host, OwnerRequest(HttpMethod.Get, "/v1/teams/ws-000000000000000000000000/constraint/snapshot", "sess-leader"));
        Assert.True(crossTeam.Status == 403 || crossTeam.Status == 404, crossTeam.Body);
        var post = await SendAsync(host, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { }));
        Assert.True(post.Status == 405, post.Body);
    }

    [Fact]
    public async Task Constraint_snapshot_attachments_uses_real_attachment_write_and_task_index_and_returns_only_ready_minimal_metadata()
    {
        AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy;
        AttachmentTestHooks.Reset();
        AttachmentTestHooks.AllowDirectRead = true;
        using var ws = new TestWorkspace();
        var root = ws.Workspace("snapshot-att");
        var host = await StartAsync(ws);
        await using var lifetime = host;
        var teamId = TeamIdFor(root);
        var boot = await SendAsync(host, OwnerRequest(HttpMethod.Post, "/v1/workspace-teams/bootstrap", "sess-leader", new { workspaceRoot = root }));
        Assert.True(boot.Status == 200, boot.Body);
        var registered = await SendAsync(host, AdapterRequest(HttpMethod.Post, "/v1/bootstrap", new { adapterInstanceId = "t5b-snapshot-att-adapter", bindings = new[] { new { sessionId = "sess-leader", teamId, role = "leader" }, new { sessionId = "sess-dev", teamId, role = "member" } } }));
        Assert.True(registered.Status == 200, registered.Body);
        var collab = await SendAsync(host, OwnerRequest(HttpMethod.Get, $"/v1/teams/{teamId}/collaboration", "sess-leader"));
        Assert.True(collab.Status == 200, collab.Body);
        var epoch = collab.Json.GetProperty("leader").GetProperty("leaderEpoch").GetInt64();
        var roster = collab.Json.GetProperty("rosterRevision").GetInt64();
        var upsert = await SendAsync(host, OwnerRequest(HttpMethod.Post, $"/v1/teams/{teamId}/collaboration/members/upsert", "sess-leader", new { memberId = "dev-1", name = "dev-1", role = "member", sessionId = "sess-dev", expectedRosterRevision = roster, expectedLeaderEpoch = epoch, commandId = "t5b-snapshot-att-upsert" }));
        Assert.True(upsert.Status == 200, upsert.Body);
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "att-root", Title = "Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "att-root-2", Title = "Archived", Kind = "scenario" });
        await board.ArchiveTaskAsync(new TaskArchiveRequest { CommandId = "att-archive", TaskId = "m2", Trigger = "user", Reason = "hidden" });
        var member = DiscussionActor.Session("sess-dev");
        static AttachmentWriteRequest Request(string taskId, string name, string operation, string text, string commandId) => new() { Operation = operation, TaskId = taskId, Name = name, Mime = "text/plain", Size = Encoding.UTF8.GetByteCount(text), ContentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(text)), CommandId = commandId };
        const string readyBody = "READY_BODY_MUST_NOT_APPEAR";
        var readyGrain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, "att-ready-1"));
        var readyReceipt = await readyGrain.WriteAsync(member, Request("m1", "ready-plan.md", "upload", readyBody, "att-ready-cmd"));
        Assert.Equal("ready", readyReceipt.Meta.Status);
        var uploadingGrain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, "att-uploading-1"));
        var uploadingReceipt = await uploadingGrain.WriteAsync(member, Request("m1", "uploading-secret-name.md", "init", "", "att-up-cmd"));
        Assert.Equal("uploading", uploadingReceipt.Meta.Status);
        var otherGrain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, "att-other-1"));
        var otherReceipt = await otherGrain.WriteAsync(member, Request("m2", "archived-secret-name.md", "upload", "OTHER_TASK_BODY", "att-other-cmd"));
        Assert.Equal("ready", otherReceipt.Meta.Status);
        var path = $"/v1/teams/{teamId}/constraint/snapshot?includeAttachments=1";
        var ok = await SendAsync(host, OwnerRequest(HttpMethod.Get, path, "sess-leader"));
        Assert.True(ok.Status == 200, ok.Body);
    var attachments = ok.Json.GetProperty("attachments");
    Assert.True(attachments.GetProperty("available").GetBoolean());
    Assert.True(attachments.GetProperty("complete").GetBoolean());
    Assert.Equal(1, attachments.GetProperty("attachedCount").GetInt32());
    Assert.False(attachments.TryGetProperty("totalReady", out _));
    Assert.False(attachments.TryGetProperty("totalSeen", out _));
    Assert.False(attachments.TryGetProperty("tasks", out _));
    var items = attachments.GetProperty("items");
    Assert.Equal(1, items.GetArrayLength());
    var item = items[0];
        Assert.Equal("att-ready-1", item.GetProperty("attachmentId").GetString());
        Assert.Equal("m1", item.GetProperty("taskId").GetString());
        Assert.Equal("ready-plan.md", item.GetProperty("name").GetString());
        Assert.Equal("ready", item.GetProperty("status").GetString());
        Assert.Equal(7, item.EnumerateObject().Count());
        foreach (var forbidden in new[] { readyBody, "uploading-secret-name.md", "archived-secret-name.md", "blobRef", "relativePath", "uploadedBySessionId", "createdBy", "tags", "content" })
            Assert.DoesNotContain(forbidden, ok.Body, StringComparison.OrdinalIgnoreCase);
        var without = await SendAsync(host, OwnerRequest(HttpMethod.Get, $"/v1/teams/{teamId}/constraint/snapshot", "sess-leader"));
        Assert.True(without.Status == 200, without.Body);
        Assert.True(!without.Json.TryGetProperty("attachments", out var withoutAttachments) || withoutAttachments.ValueKind == JsonValueKind.Null);
        var nonLeader = await SendAsync(host, OwnerRequest(HttpMethod.Get, path, "sess-dev"));
        Assert.Equal(403, nonLeader.Status);
        var visible = host.Grains.GetGrain<IAttachmentTaskIndexGrain>(AttachmentTaskIndexKeys.IndexKey(teamId, "m1")).ListAsync(DiscussionActor.Session("sess-leader"), new AttachmentListQuery { Limit = 100 }).GetAwaiter().GetResult().Items;
        Assert.Equal(2, visible.Count);
    Assert.Equal(1, visible.Count(row => row.Status == "ready"));
    Assert.Equal(1, visible.Count(row => row.Status == "uploading"));
    var serializer = host.Services.GetRequiredService<Serializer>();
    var backfillOne = await AttachmentTaskIndexBackfill.RunAsync(host.RegistryProvider, host.Grains, serializer, teamId);
    var backfillTwo = await AttachmentTaskIndexBackfill.RunAsync(host.RegistryProvider, host.Grains, serializer, teamId);
    Assert.Equal(3, backfillOne.Scanned);
    Assert.Equal(3, backfillOne.Registered);
    Assert.Equal(0, backfillOne.SkippedDeleted);
    Assert.Equal(0, backfillOne.Corrupt);
    Assert.Equal(backfillOne.Scanned, backfillTwo.Scanned);
    Assert.Equal(backfillOne.Registered, backfillTwo.Registered);
    var afterBackfill = (await host.Grains.GetGrain<IAttachmentTaskIndexGrain>(AttachmentTaskIndexKeys.IndexKey(teamId, "m1")).ListAsync(DiscussionActor.Session("sess-leader"), new AttachmentListQuery { Limit = 20 })).Items;
    Assert.Equal(2, afterBackfill.Count);
    Assert.Equal(1, afterBackfill.Count(row => row.Status == "ready"));
    Assert.Equal(1, afterBackfill.Count(row => row.Status == "uploading"));
    var m1Key = AttachmentTaskIndexKeys.IndexKey(teamId, "m1");
    await host.Grains.GetGrain<IAttachmentTaskIndexGrain>(m1Key).AsReference<IGrainManagementExtension>().DeactivateOnIdle();
    await Task.Delay(500);
    var dbPath = host.RegistryProvider.Current!.TryGet(teamId, out var registration) ? registration.DbPathResolved : throw new InvalidOperationException("team database unavailable");
    using (var connection = new SqliteConnection("Data Source=" + dbPath + ";Pooling=False"))
    {
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "DELETE FROM grain_state WHERE state_name='attachmentTaskIndex' AND grain_id LIKE $prefix";
        command.Parameters.AddWithValue("$prefix", "%" + m1Key + "%");
        Assert.True(command.ExecuteNonQuery() >= 1, "test setup must remove only the materialized index grain state");
    }
    var missing = (await host.Grains.GetGrain<IAttachmentTaskIndexGrain>(m1Key).ListAsync(DiscussionActor.Session("sess-leader"), new AttachmentListQuery { Limit = 100 })).Items;
    Assert.Empty(missing);
    var missingSnapshot = await SendAsync(host, OwnerRequest(HttpMethod.Get, path, "sess-leader"));
    Assert.True(missingSnapshot.Status == 200, missingSnapshot.Body);
    Assert.Equal(0, missingSnapshot.Json.GetProperty("attachments").GetProperty("attachedCount").GetInt32());
    Assert.Empty(missingSnapshot.Json.GetProperty("attachments").GetProperty("items").EnumerateArray());
    var repaired = await AttachmentTaskIndexBackfill.RunAsync(host.RegistryProvider, host.Grains, serializer, teamId);
    Assert.Equal(3, repaired.Scanned);
    Assert.Equal(3, repaired.Registered);
    var restored = (await host.Grains.GetGrain<IAttachmentTaskIndexGrain>(m1Key).ListAsync(DiscussionActor.Session("sess-leader"), new AttachmentListQuery { Limit = 100 })).Items;
    Assert.Equal(2, restored.Count);
    Assert.Equal(1, restored.Count(row => row.Status == "ready"));
    Assert.Equal(1, restored.Count(row => row.Status == "uploading"));
    var restoredSnapshot = await SendAsync(host, OwnerRequest(HttpMethod.Get, path, "sess-leader"));
    Assert.True(restoredSnapshot.Status == 200, restoredSnapshot.Body);
    var restoredAttachments = restoredSnapshot.Json.GetProperty("attachments");
    Assert.True(restoredAttachments.GetProperty("available").GetBoolean());
    Assert.True(restoredAttachments.GetProperty("complete").GetBoolean());
    Assert.Equal(1, restoredAttachments.GetProperty("attachedCount").GetInt32());
    var restoredItems = restoredAttachments.GetProperty("items");
    Assert.Equal(1, restoredItems.GetArrayLength());
    Assert.Equal("att-ready-1", restoredItems[0].GetProperty("attachmentId").GetString());
    Assert.Equal("m1", restoredItems[0].GetProperty("taskId").GetString());
    Assert.Equal("ready", restoredItems[0].GetProperty("status").GetString());
    static AttachmentState BackfillState(string teamId, string attachmentId, string taskId, string status) => new() { TeamId = teamId, AttachmentId = attachmentId, TaskId = taskId, Status = status, Name = "synthetic.md", Mime = "text/markdown", Size = 1, Version = 1 };
    var mixedRows = new List<AttachmentMetadataRow>
    {
        new() { GrainId = "synthetic-valid", AttachmentId = "att-ready-1", State = BackfillState(teamId, "att-ready-1", "m1", "ready") },
        new() { GrainId = "synthetic-deleted", AttachmentId = "att-deleted-1", State = BackfillState(teamId, "att-deleted-1", "m1", "deleted") },
        new() { GrainId = "synthetic-empty-task", AttachmentId = "att-empty-task", State = BackfillState(teamId, "att-empty-task", "", "ready") },
        new() { GrainId = "synthetic-bad-task", AttachmentId = "att-bad-task", State = BackfillState(teamId, "att-bad-task", "../bad", "ready") },
        new() { GrainId = "synthetic-empty-id", AttachmentId = "att-empty-id", State = BackfillState(teamId, "", "m1", "ready") },
        new() { GrainId = "synthetic-wrong-team", AttachmentId = "att-wrong-team", State = BackfillState("other-team", "att-wrong-team", "m1", "ready") },
        new() { GrainId = "synthetic-corrupt", AttachmentId = "att-corrupt", State = null, Error = "corrupt" },
    };
    var beforeMixedAttachments = restoredSnapshot.Json.GetProperty("attachments").GetRawText();
    var beforeMixedList = (await host.Grains.GetGrain<IAttachmentTaskIndexGrain>(m1Key).ListAsync(DiscussionActor.Session("sess-leader"), new AttachmentListQuery { Limit = 100 })).Items;
    var mixed = await AttachmentTaskIndexBackfill.RunRowsAsync(mixedRows, host.Grains, teamId);
    Assert.Equal(7, mixed.Scanned);
    Assert.Equal(1, mixed.Registered);
    Assert.Equal(1, mixed.SkippedDeleted);
    Assert.Equal(4, mixed.SkippedInvalid);
    Assert.Equal(1, mixed.Corrupt);
    var mixedList = (await host.Grains.GetGrain<IAttachmentTaskIndexGrain>(m1Key).ListAsync(DiscussionActor.Session("sess-leader"), new AttachmentListQuery { Limit = 100 })).Items;
    Assert.Equal(beforeMixedList.Count, mixedList.Count);
    Assert.Equal(1, mixedList.Count(row => row.Status == "ready"));
    Assert.Equal(1, mixedList.Count(row => row.Status == "uploading"));
    var afterMixedSnapshot = await SendAsync(host, OwnerRequest(HttpMethod.Get, path, "sess-leader"));
    Assert.True(afterMixedSnapshot.Status == 200, afterMixedSnapshot.Body);
    Assert.Equal(beforeMixedAttachments, afterMixedSnapshot.Json.GetProperty("attachments").GetRawText());
}

    [Fact]
    public async Task Constraint_snapshot_actionable_excludes_containers_and_awaiting_acceptance_todos()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("snapshot-actionable");
        var host = await StartAsync(ws);
        await using var lifetime = host;
        var teamId = TeamIdFor(root);
        var boot = await SendAsync(host, OwnerRequest(HttpMethod.Post, "/v1/workspace-teams/bootstrap", "sess-leader", new { workspaceRoot = root }));
        Assert.True(boot.Status == 200, boot.Body);
        var registered = await SendAsync(host, AdapterRequest(HttpMethod.Post, "/v1/bootstrap", new { adapterInstanceId = "t5b-actionable-adapter", bindings = new[] { new { sessionId = "sess-leader", teamId, role = "leader" } } }));
        Assert.True(registered.Status == 200, registered.Body);

        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "act-root", Title = "Root container", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "act-module", ParentId = "m1", Title = "Module container", Kind = "module" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "act-work", ParentId = "m1.1", Title = "Ready task", Kind = "impl" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "act-review", ParentId = "m1.1", Title = "Submitted task", Kind = "impl" });
        var reviewTask = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(teamId, "m1.1.2"));
        await reviewTask.StartTaskAsync(new TaskStartRequest { CommandId = "act-start", TaskId = "m1.1.2", ActorSessionId = "sess-dev", ActorKind = "session" });
        await reviewTask.SubmitTaskAsync(new TaskSubmitRequest { CommandId = "act-submit", TaskId = "m1.1.2", ActorSessionId = "sess-dev", ActorKind = "session" });
        var submitted = await reviewTask.GetAsync();
        Assert.Equal("review", submitted.Stage);

        var ok = await SendAsync(host, OwnerRequest(HttpMethod.Get, $"/v1/teams/{teamId}/constraint/snapshot", "sess-leader"));
        Assert.True(ok.Status == 200, ok.Body);
        var boardJson = ok.Json.GetProperty("board");
        Assert.Equal(1, boardJson.GetProperty("actionableCount").GetInt32());
        Assert.Equal(0, boardJson.GetProperty("inProgressCount").GetInt32());
    }
}
