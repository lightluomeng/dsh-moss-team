using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class ToolFacadeTests
{
    private const string AdapterToken = "tool-facade-adapter-token";

    private sealed class ToolClient : IAsyncDisposable
    {
        public HostHandle Host { get; }
        private readonly Dictionary<string, string> _tokens = new(StringComparer.Ordinal);

        private ToolClient(HostHandle host)
        {
            Host = host;
        }

        public static async Task<ToolClient> StartAsync(TestWorkspace workspace)
        {
            var root = workspace.Workspace("ws");
            var host = await HostHandle.StartWithConfigAsync(
                workspace,
                new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } },
                builder => builder.Configuration["DshMossTeam:Hooks:AdapterToken"] = AdapterToken,
                configureServices: services => services.AddDshMossTeamToolFacade());
            await host.WaitReadyAsync();
            await host.Commands.BindLeaderAsync("team1", "sess-leader");
            var client = new ToolClient(host);
            var bindings = new object[]
            {
                new { sessionId = "sess-leader", teamId = "team1", role = "leader" },
                new { sessionId = "sess-member", teamId = "team1", role = "member", memberId = "member-1" },
                new { sessionId = "sess-reviewer", teamId = "team1", role = "reviewer", memberId = "reviewer-1" },
            };
            var request = new HttpRequestMessage(HttpMethod.Post, "/v1/bootstrap")
            {
                Content = new StringContent(JsonSerializer.Serialize(new { adapterInstanceId = "tool-tests", bindings }), Encoding.UTF8, "application/json"),
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", AdapterToken);
            using var response = await host.Client.SendAsync(request);
            var body = await response.Content.ReadAsStringAsync();
            Assert.True(response.IsSuccessStatusCode, body);
            using var doc = JsonDocument.Parse(body);
            foreach (var property in doc.RootElement.GetProperty("sessionTokens").EnumerateObject()) client._tokens[property.Name] = property.Value.GetString()!;
            return client;
        }

        public async Task<(int Status, JsonElement Body)> PostAsync(string path, string sessionId, object body)
        {
            var request = new HttpRequestMessage(HttpMethod.Post, path)
            {
                Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json"),
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _tokens[sessionId]);
            using var response = await Host.Client.SendAsync(request);
            var text = await response.Content.ReadAsStringAsync();
            using var doc = JsonDocument.Parse(text);
            return ((int)response.StatusCode, doc.RootElement.Clone());
        }

        public async Task<JsonElement> ToolAsync(string toolName, object args, string sessionId = "sess-leader", string? commandId = null)
        {
            var payload = new Dictionary<string, object?> { ["arguments"] = args };
            if (commandId is not null) payload["commandId"] = commandId;
            var (status, body) = await PostAsync($"/v1/teams/team1/tools/{toolName}", sessionId, payload);
            Assert.Equal(200, status);
            Assert.True(body.TryGetProperty("result", out var result), body.GetRawText());
            ToolSchemaValidator.ValidateResult(toolName, result);
            return result.Clone();
        }

        public async ValueTask DisposeAsync() => await Host.DisposeAsync();
    }

    [Fact]
    public async Task Leader_can_be_assigned_at_any_stage_and_never_gets_member_wake_hint()
    {
        using var ws = new TestWorkspace();
        await using var client = await ToolClient.StartAsync(ws);
        var host = client.Host;
        await client.ToolAsync("dmt_create", new { title = "Root", weight = 3, kind = "module", commandId = "ls-root" });
        await client.ToolAsync("dmt_create", new { parentId = "m1", title = "Container", weight = 3, kind = "module", commandId = "ls-container" });

        var created = await client.ToolAsync("dmt_create", new { parentId = "m1.1", title = "Leader Create", weight = 2, kind = "impl", agent = "leader", commandId = "ls-create" });
        Assert.True(created.GetProperty("ok").GetBoolean(), created.GetRawText());
        var createdId = DataString(created, "taskId");
        var createdTask = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", createdId)).GetAsync();
        Assert.Equal("leader", createdTask.Agent);

        var second = await client.ToolAsync("dmt_create", new { parentId = "m1.1", title = "Arrange Me", weight = 2, kind = "impl", commandId = "ls-create-2" });
        var secondId = DataString(second, "taskId");
        foreach (var leaderName in new[] { "leader", "lead", "leader-4" })
        {
            var arranged = await client.ToolAsync("dmt_arrange", new { id = secondId, agent = leaderName, reason = "leader takes it", commandId = "ls-arrange-" + leaderName });
            Assert.True(arranged.GetProperty("ok").GetBoolean(), arranged.GetRawText());
            Assert.Equal("inprocess", DataString(arranged, "status"));
            Assert.Equal(leaderName, DataString(arranged, "agent"));
            Assert.Equal(JsonValueKind.Null, arranged.GetProperty("data").GetProperty("wakeHint").ValueKind);
            var state = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", secondId)).GetAsync();
            Assert.Equal(leaderName, state.Agent);
            Assert.Equal("inprocess", state.Status);
        }

        var memberArranged = await client.ToolAsync("dmt_arrange", new { id = secondId, agent = "developer-7", reason = "delegate", commandId = "ls-arrange-member" });
        Assert.True(memberArranged.GetProperty("ok").GetBoolean(), memberArranged.GetRawText());
        var memberHint = memberArranged.GetProperty("data").GetProperty("wakeHint");
        Assert.Equal(JsonValueKind.Object, memberHint.ValueKind);
        Assert.Equal("developer-7", memberHint.GetProperty("agent").GetString());
        Assert.Equal("agent:developer-7", memberHint.GetProperty("message").GetString());
        Assert.False(memberHint.GetProperty("running").GetBoolean());

        var third = await client.ToolAsync("dmt_create", new { parentId = "m1.1", title = "Change Me", weight = 2, kind = "impl", commandId = "ls-create-3" });
        var thirdId = DataString(third, "taskId");
        var changed = await client.ToolAsync("dmt_change", new { id = thirdId, field = "agent", value = "leader", commandId = "ls-change-agent" });
        Assert.True(changed.GetProperty("ok").GetBoolean(), changed.GetRawText());
        var changedState = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", thirdId)).GetAsync();
        Assert.Equal("leader", changedState.Agent);

        // leader assigned in review stage and drives start -> progress -> submit to completion
        var staged = await client.ToolAsync("dmt_stage_to", new { id = createdId, stage = "review", reason = "ready for review", commandId = "ls-stage-review" });
        Assert.True(staged.GetProperty("ok").GetBoolean(), staged.GetRawText());
        Assert.Equal("review", DataString(staged, "stage"));
        var reviewArranged = await client.ToolAsync("dmt_arrange", new { id = createdId, agent = "leader", reason = "leader reviews", commandId = "ls-arrange-review" });
        Assert.True(reviewArranged.GetProperty("ok").GetBoolean(), reviewArranged.GetRawText());
        Assert.Equal("inprocess", DataString(reviewArranged, "status"));
        Assert.Equal(JsonValueKind.Null, reviewArranged.GetProperty("data").GetProperty("wakeHint").ValueKind);
        var reviewTask = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", createdId)).GetAsync();
        Assert.Equal("review", reviewTask.Stage);
        Assert.Equal("leader", reviewTask.Agent);
        Assert.Equal("inprocess", reviewTask.Status);

        var progressed = await client.ToolAsync("dmt_progress", new { id = createdId, field = "status", value = "inprocess", reason = "reviewing", commandId = "ls-progress" });
        Assert.True(progressed.GetProperty("ok").GetBoolean(), progressed.GetRawText());
        var reason = await client.ToolAsync("dmt_progress", new { id = createdId, field = "reason", value = "checked everything", commandId = "ls-progress-reason" });
        Assert.True(reason.GetProperty("ok").GetBoolean(), reason.GetRawText());
        var submitted = await client.ToolAsync("dmt_submit", new { id = createdId, reason = "review done", commandId = "ls-submit" });
        Assert.True(submitted.GetProperty("ok").GetBoolean(), submitted.GetRawText());
        var completedTask = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", createdId)).GetAsync();
        Assert.Equal("completed", completedTask.Status);
        Assert.Equal("review", completedTask.Stage);

        // todo task in review stage: leader can start it directly, then progress and submit
        var startMe = await client.ToolAsync("dmt_create", new { parentId = "m1.1", title = "Leader Start In Review", weight = 2, kind = "impl", commandId = "ls-create-4" });
        var startId = DataString(startMe, "taskId");
        var staged4 = await client.ToolAsync("dmt_stage_to", new { id = startId, stage = "review", reason = "review queue", commandId = "ls-stage-4" });
        Assert.True(staged4.GetProperty("ok").GetBoolean(), staged4.GetRawText());
        var started = await client.ToolAsync("dmt_start", new { id = startId, reason = "leader reviews", commandId = "ls-start" });
        Assert.True(started.GetProperty("ok").GetBoolean(), started.GetRawText());
        var startedState = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", startId)).GetAsync();
        Assert.Equal("inprocess", startedState.Status);
        Assert.Equal("review", startedState.Stage);
        var p4 = await client.ToolAsync("dmt_progress", new { id = startId, field = "reason", value = "review in progress", commandId = "ls-progress-4" });
        Assert.True(p4.GetProperty("ok").GetBoolean(), p4.GetRawText());
        var s4 = await client.ToolAsync("dmt_submit", new { id = startId, reason = "reviewed", commandId = "ls-submit-4" });
        Assert.True(s4.GetProperty("ok").GetBoolean(), s4.GetRawText());
        var done4 = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", startId)).GetAsync();
        Assert.Equal("completed", done4.Status);

        // stage rule for non-leader actors is unchanged: a member still cannot start a todo task sitting in review
        var memberStage = await client.ToolAsync("dmt_create", new { parentId = "m1.1", title = "Member Review Start", weight = 2, kind = "impl", commandId = "ls-create-5" });
        var memberStageId = DataString(memberStage, "taskId");
        await client.ToolAsync("dmt_stage_to", new { id = memberStageId, stage = "review", reason = "review queue", commandId = "ls-stage-5" });
        var memberStart = await client.ToolAsync("dmt_start", new { id = memberStageId, reason = "member tries", commandId = "ls-member-start" }, "sess-member");
        Assert.False(memberStart.GetProperty("ok").GetBoolean(), memberStart.GetRawText());
        Assert.Equal("invalid_transition", memberStart.GetProperty("error").GetProperty("code").GetString());

        // role policy unchanged: leader keeps arrange/create; member still lacks leader-only tools; reviewer keeps accept
        var gate = new OrleansAuthorityGate(host.AuthorityCache);
        var snapshot = host.AuthorityCache.TryGet("team1").Snapshot!;
        RegisteredSession Reg(string session, string role, string? memberId) => new() { SessionId = session, AdapterInstanceId = "ls", Binding = new SessionBinding("team1", role, memberId), LeaderEpochAtRegistration = snapshot.LeaderEpoch };
        Assert.True(gate.AuthorizeTool("sess-leader", Reg("sess-leader", "leader", null), "dmt_arrange").Allowed);
        var deniedArrange = gate.AuthorizeTool("sess-member", Reg("sess-member", "member", "member-1"), "dmt_arrange");
        Assert.True(deniedArrange.Denied);
        Assert.Equal("ROLE_FORBIDDEN", deniedArrange.MessageCode);
        var deniedCreate = gate.AuthorizeTool("sess-reviewer", Reg("sess-reviewer", "reviewer", "reviewer-1"), "dmt_create");
        Assert.True(deniedCreate.Denied);
        Assert.True(gate.AuthorizeTool("sess-reviewer", Reg("sess-reviewer", "reviewer", "reviewer-1"), "dmt_accept").Allowed);
        var deniedAccept = gate.AuthorizeTool("sess-member", Reg("sess-member", "member", "member-1"), "dmt_accept");
        Assert.True(deniedAccept.Denied);
        Assert.Equal("ROLE_FORBIDDEN", deniedAccept.MessageCode);
    }

    private static string ErrorCode(JsonElement result)
    {
        Assert.False(result.GetProperty("ok").GetBoolean(), result.GetRawText());
        return result.GetProperty("error").GetProperty("code").GetString()!;
    }

    private static string DataString(JsonElement result, string name)
    {
        Assert.True(result.GetProperty("ok").GetBoolean(), result.GetRawText());
        return result.GetProperty("data").GetProperty(name).GetString()!;
    }

    [Fact]
    public async Task All_33_fixed_tools_are_routed_through_authorized_http_dispatch()
    {
        using var ws = new TestWorkspace();
        await using var client = await ToolClient.StartAsync(ws);
        Assert.Equal(33, ToolPolicyCatalog.FixedToolNames.Count);
        foreach (var toolName in ToolPolicyCatalog.FixedToolNames.OrderBy(n => n, StringComparer.Ordinal))
        {
            var result = await client.ToolAsync(toolName, new { });
            Assert.True(result.TryGetProperty("ok", out var ok) && ok.ValueKind is JsonValueKind.True or JsonValueKind.False, $"{toolName}: {result.GetRawText()}");
            if (!ok.GetBoolean()) Assert.NotEqual("not_implemented", result.GetProperty("error").GetProperty("code").GetString());
        }
        var unknown = await client.PostAsync("/v1/teams/team1/tools/not_a_tool", "sess-leader", new { arguments = new { } });
        Assert.Equal(404, unknown.Status);
        Assert.Equal("tool_not_found", unknown.Body.GetProperty("error").GetProperty("code").GetString());
        var memberDenied = await client.PostAsync("/v1/teams/team1/tools/dmt_create", "sess-member", new { arguments = new { title = "forged", weight = 1 } });
        Assert.Equal(403, memberDenied.Status);
        Assert.Equal("ROLE_FORBIDDEN", memberDenied.Body.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public async Task Core_task_lifecycle_tools_map_to_real_domain_commands_and_reads()
    {
        using var ws = new TestWorkspace();
        await using var client = await ToolClient.StartAsync(ws);
        var root = await client.ToolAsync("dmt_create", new { title = "Root module", weight = 3, kind = "module", commandId = "cmd-root" });
        Assert.Equal("m1", DataString(root, "taskId"));
        var rootReplay = await client.ToolAsync("dmt_create", new { title = "Root module", weight = 3, kind = "module", commandId = "cmd-root" });
        Assert.Equal("m1", DataString(rootReplay, "taskId"));
        var child = await client.ToolAsync("dmt_create", new { parentId = "m1", title = "Child task", weight = 2, kind = "impl", commandId = "cmd-child" });
        Assert.Equal("m1.1", DataString(child, "taskId"));
        var changed = await client.ToolAsync("dmt_change", new { id = "m1.1", field = "title", value = "Renamed child", commandId = "cmd-change" });
        Assert.True(changed.GetProperty("ok").GetBoolean(), changed.GetRawText());
        var changedReplay = await client.ToolAsync("dmt_change", new { id = "m1.1", field = "title", value = "Renamed child", commandId = "cmd-change" });
        Assert.Equal(changed.GetProperty("data").GetProperty("rev").GetInt64(), changedReplay.GetProperty("data").GetProperty("rev").GetInt64());
        var blocked = await client.ToolAsync("dmt_block", new { id = "m1.1", reason = "need decision", waitFor = new[] { "leader" }, commandId = "cmd-block" });
        Assert.True(blocked.GetProperty("data").GetProperty("blocked").GetBoolean());
        var unblocked = await client.ToolAsync("dmt_unblock", new { id = "m1.1", reason = "decision ready", commandId = "cmd-unblock" });
        Assert.False(unblocked.GetProperty("data").GetProperty("blocked").GetBoolean());
        var started = await client.ToolAsync("dmt_start", new { id = "m1.1", reason = "begin", commandId = "cmd-start" });
        Assert.Equal("inprocess", DataString(started, "status"));
        var progressed = await client.ToolAsync("dmt_progress", new { id = "m1.1", field = "reason", value = "working on tests", commandId = "cmd-progress" });
        Assert.True(progressed.GetProperty("ok").GetBoolean(), progressed.GetRawText());
        var submitted = await client.ToolAsync("dmt_submit", new { id = "m1.1", comment = "ready for review", commandId = "cmd-submit" });
        Assert.Equal("todo", DataString(submitted, "status"));
        Assert.Equal("review", DataString(submitted, "stage"));
        var accepted = await client.ToolAsync("dmt_accept", new { id = "m1.1", comment = "looks good", commandId = "cmd-accept" }, "sess-reviewer");
        Assert.True(accepted.GetProperty("ok").GetBoolean(), accepted.GetRawText());
        Assert.Equal("completed", DataString(accepted, "status"));
        Assert.Equal("submit", DataString(accepted, "aliasedTo"));
        var signed = await client.ToolAsync("dmt_accept", new { id = "m1.1", comment = "signed review", commandId = "cmd-sign" }, "sess-reviewer");
        Assert.True(signed.GetProperty("ok").GetBoolean(), signed.GetRawText());
        Assert.Equal("completed", DataString(signed, "status"));
        Assert.True(signed.GetProperty("data").GetProperty("reviewed").GetProperty("signed").GetBoolean());
        var comment = await client.ToolAsync("dmt_comment", new { id = "m1.1", text = "short comment", commandId = "cmd-comment" });
        Assert.Equal("c-1", DataString(comment, "commentId"));
        var longText = new string('x', 1500);
        var longComment = await client.ToolAsync("dmt_comment", new { id = "m1.1", text = longText, commandId = "cmd-comment-long" });
        var reference = DataString(longComment, "ref");
        Assert.StartsWith("blob:discussion/", reference);
        var content = await client.ToolAsync("dmt_content_read", new { @ref = reference, offset = 0, maxBytes = 100 });
        Assert.Equal(new string('x', 100), DataString(content, "content"));
        Assert.True(content.GetProperty("data").GetProperty("truncated").GetBoolean());
        var list = await client.ToolAsync("dmt_list", new { });
        Assert.True(list.GetProperty("data").GetProperty("items").GetArrayLength() >= 2);
        var detail = await client.ToolAsync("dmt_detail", new { id = "m1.1", sections = new[] { "detail", "comments", "refs", "children" } });
        Assert.Equal("Renamed child", detail.GetProperty("data").GetProperty("core").GetProperty("title").GetString());
        Assert.Equal(2, detail.GetProperty("data").GetProperty("comments").GetProperty("items").GetArrayLength());
        var tree = await client.ToolAsync("dmt_tree", new { depth = 2, limit = 20, expandClosed = true });
        Assert.True(tree.GetProperty("data").GetProperty("nodes").GetArrayLength() >= 2);
        var summary = await client.ToolAsync("dmt_summary", new { includeFocus = true });
        Assert.True(summary.GetProperty("ok").GetBoolean(), summary.GetRawText());
        Assert.Equal(1, summary.GetProperty("data").GetProperty("counts").GetProperty("completed").GetInt32());
        var reopened = await client.ToolAsync("dmt_reopen", new { id = "m1.1", reason = "needs another pass", commandId = "cmd-reopen" }, "sess-reviewer");
        Assert.Equal("todo", DataString(reopened, "status"));
        var resumed = await client.ToolAsync("dmt_start", new { id = "m1.1", commandId = "cmd-start-2" });
        Assert.True(resumed.GetProperty("ok").GetBoolean(), resumed.GetRawText());
    }

    [Fact]
    public async Task Strict_params_permissions_and_idempotency_are_enforced_at_the_facade()
    {
        using var ws = new TestWorkspace();
        await using var client = await ToolClient.StartAsync(ws);
        var unknown = await client.ToolAsync("dmt_create", new { title = "x", weight = 2, bogus = true });
        Assert.Equal("invalid_params", ErrorCode(unknown));
        var missing = await client.ToolAsync("dmt_create", new { title = "x" });
        Assert.Equal("invalid_params", ErrorCode(missing));
        var wrongType = await client.ToolAsync("dmt_create", new { title = "x", weight = "two" });
        Assert.Equal("invalid_params", ErrorCode(wrongType));
        var badEnum = await client.ToolAsync("dmt_change", new { id = "m1", field = "bogus", value = "x" });
        Assert.Equal("invalid_params", ErrorCode(badEnum));
        var created = await client.ToolAsync("dmt_create", new { title = "Root", weight = 3, kind = "module", commandId = "idem-root" });
        Assert.Equal("m1", DataString(created, "taskId"));
        var duplicate = await client.ToolAsync("dmt_create", new { title = "Root", weight = 3, kind = "module", commandId = "idem-root" });
        Assert.Equal("m1", DataString(duplicate, "taskId"));
        var list = await client.ToolAsync("dmt_list", new { });
        Assert.Equal(1, list.GetProperty("data").GetProperty("total").GetInt32());
        var denied = await client.PostAsync("/v1/teams/team1/tools/dmt_archive", "sess-member", new { arguments = new { id = "m1" } });
        Assert.Equal(403, denied.Status);
        Assert.Equal("ROLE_FORBIDDEN", denied.Body.GetProperty("error").GetProperty("code").GetString());
        var hostRetained = await client.ToolAsync("dmt_agent_archive", new { sessionId = "sess-leader" });
        Assert.Equal("host_retained", ErrorCode(hostRetained));
        var export = await client.ToolAsync("dmt_export", new { });
        Assert.Equal("host_required", ErrorCode(export));
    }

    [Fact]
    public async Task Command_id_arguments_and_envelope_are_consistent_and_idempotent()
    {
        using var ws = new TestWorkspace();
        await using var client = await ToolClient.StartAsync(ws);
        var mismatch = await client.PostAsync("/v1/teams/team1/tools/dmt_create", "sess-leader", new
        {
            arguments = new { title = "Mismatch", weight = 2, kind = "module", commandId = "arg-command" },
            commandId = "envelope-command",
        });
        Assert.Equal(200, mismatch.Status);
        Assert.Equal("command_id_mismatch", ErrorCode(mismatch.Body.GetProperty("result")));
        var empty = await client.ToolAsync("dmt_list", new { });
        Assert.Equal(0, empty.GetProperty("data").GetProperty("total").GetInt32());

        var topOnly = new { arguments = new { title = "Top only", weight = 2, kind = "module" }, commandId = "top-only-command" };
        var first = await client.PostAsync("/v1/teams/team1/tools/dmt_create", "sess-leader", topOnly);
        var second = await client.PostAsync("/v1/teams/team1/tools/dmt_create", "sess-leader", topOnly);
        Assert.Equal("m1", first.Body.GetProperty("result").GetProperty("data").GetProperty("taskId").GetString());
        Assert.Equal("m1", second.Body.GetProperty("result").GetProperty("data").GetProperty("taskId").GetString());

        var argsOnly = await client.ToolAsync("dmt_create", new { title = "Args only", weight = 2, kind = "module", commandId = "args-only-command" });
        var argsReplay = await client.ToolAsync("dmt_create", new { title = "Args only", weight = 2, kind = "module", commandId = "args-only-command" });
        Assert.Equal("m2", DataString(argsOnly, "taskId"));
        Assert.Equal("m2", DataString(argsReplay, "taskId"));

        var bothSame = new { arguments = new { title = "Both same", weight = 2, kind = "module", commandId = "same-command" }, commandId = "same-command" };
        var bothFirst = await client.PostAsync("/v1/teams/team1/tools/dmt_create", "sess-leader", bothSame);
        var bothSecond = await client.PostAsync("/v1/teams/team1/tools/dmt_create", "sess-leader", bothSame);
        Assert.Equal("m3", bothFirst.Body.GetProperty("result").GetProperty("data").GetProperty("taskId").GetString());
        Assert.Equal("m3", bothSecond.Body.GetProperty("result").GetProperty("data").GetProperty("taskId").GetString());
        var list = await client.ToolAsync("dmt_list", new { });
        Assert.Equal(3, list.GetProperty("data").GetProperty("total").GetInt32());
    }

    [Fact]
    public async Task Events_archive_remove_purge_and_discussion_tools_use_durable_domain_paths()
    {
        using var ws = new TestWorkspace();
        await using var client = await ToolClient.StartAsync(ws);
        var init = await client.ToolAsync("dmt_board_init", new { title = "Board", weight = 3, kind = "scenario", commandId = "cmd-init" });
        Assert.Equal("m1", DataString(init, "taskId"));
        var tree = await client.ToolAsync("dmt_create", new { parentId = "m1", title = "Branch", weight = 3, kind = "module", commandId = "cmd-branch" });
        Assert.Equal("m1.1", DataString(tree, "taskId"));
        var leaf = await client.ToolAsync("dmt_create", new { parentId = "m1.1", title = "Leaf", weight = 2, kind = "impl", commandId = "cmd-leaf" });
        Assert.Equal("m1.1.1", DataString(leaf, "taskId"));
        var archived = await client.ToolAsync("dmt_archive", new { id = "m1.1", reason = "old branch", confirm = "archive", commandId = "cmd-archive" });
        Assert.True(archived.GetProperty("ok").GetBoolean(), archived.GetRawText());
        Assert.Equal(1, archived.GetProperty("data").GetProperty("count").GetInt32());
        var maintain = await client.ToolAsync("dmt_board_maintain", new { dryRun = true });
        Assert.True(maintain.GetProperty("ok").GetBoolean(), maintain.GetRawText());
        var second = await client.ToolAsync("dmt_create", new { parentId = "m1", title = "To remove", weight = 2, kind = "impl", commandId = "cmd-remove-task" });
        Assert.Equal("m1.2", DataString(second, "taskId"));
        var removed = await client.ToolAsync("dmt_remove", new { id = "m1.2", reason = "cleanup", commandId = "cmd-remove" });
        Assert.True(removed.GetProperty("data").GetProperty("removed").GetBoolean());
        var archivable = await client.ToolAsync("dmt_archivable", new { days = 0 });
        Assert.Contains("m1.2", archivable.GetProperty("data").GetProperty("wouldRemove").EnumerateArray().Select(x => x.GetString()!));
        var purge = await client.ToolAsync("dmt_purge", new { days = 0, confirm = "purge-all" });
        Assert.Equal(1, purge.GetProperty("data").GetProperty("purgedRows").GetInt32());
        var write = await client.ToolAsync("dmt_discussion_write", new
        {
            action = "publish", baseRevision = 0, mode = "discussion", title = "Review round",
            items = new object[] { new { title = "Question A", context = "context", options = new object[] { new { id = "yes", label = "Yes" }, new { id = "no", label = "No" } } } },
            commandId = "cmd-discussion",
        });
        Assert.True(write.GetProperty("ok").GetBoolean(), write.GetRawText());
        Assert.Equal(1, write.GetProperty("data").GetProperty("round").GetInt32());
        var read = await client.ToolAsync("dmt_discussion_read", new { includeRequests = true });
        Assert.True(read.GetProperty("data").GetProperty("hasBoard").GetBoolean());
        Assert.True(read.GetProperty("data").GetProperty("items").GetArrayLength() >= 1);
        var pump = client.Host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
        await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 32, MaxEvents = 64 });
        await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 32, MaxEvents = 64 });
        var events = await client.ToolAsync("dmt_events", new { limit = 20, panelVisible = true });
        Assert.True(events.GetProperty("ok").GetBoolean(), events.GetRawText());
        Assert.True(events.GetProperty("data").GetProperty("items").GetArrayLength() >= 1);
    }

    [Fact]
    public async Task Stage_arrange_move_complete_report_and_discussion_patch_round_trip_typed_results()
    {
        using var ws = new TestWorkspace();
        await using var client = await ToolClient.StartAsync(ws);
        var root = await client.ToolAsync("dmt_create", new { title = "Root", weight = 3, kind = "module", commandId = "extra-root" });
        Assert.Equal("m1", DataString(root, "taskId"));
        await client.ToolAsync("dmt_create", new { parentId = "m1", title = "Container", weight = 3, kind = "module", commandId = "extra-container" });
        var first = await client.ToolAsync("dmt_create", new { parentId = "m1.1", title = "First", weight = 2, kind = "impl", commandId = "extra-first" });
        Assert.Equal("m1.1.1", DataString(first, "taskId"));
        await client.ToolAsync("dmt_create", new { parentId = "m1.1", title = "Second", weight = 2, kind = "impl", commandId = "extra-second" });
        var staged = await client.ToolAsync("dmt_stage_to", new { id = "m1.1.1", stage = "review", reason = "ready for review", commandId = "extra-stage" });
        Assert.True(staged.GetProperty("ok").GetBoolean(), staged.GetRawText());
        Assert.Equal("review", DataString(staged, "stage"));
        var arranged = await client.ToolAsync("dmt_arrange", new { id = "m1.1.1", agent = "developer-9", reason = "assign", commandId = "extra-arrange" });
        Assert.True(arranged.GetProperty("ok").GetBoolean(), arranged.GetRawText());
        Assert.Equal("inprocess", DataString(arranged, "status"));
        var moved = await client.ToolAsync("dmt_move", new { id = "m1.1.2", beforeId = "m1.1.1", commandId = "extra-move" });
        Assert.Equal("m1.1", DataString(moved, "parentId"));
        Assert.Equal(0, moved.GetProperty("data").GetProperty("order").GetInt32());
        var completed = await client.ToolAsync("dmt_complete", new { id = "m1.1.1", comment = "done", commandId = "extra-complete" });
        Assert.Equal("completed", DataString(completed, "status"));
        Assert.Equal("submit", DataString(completed, "aliasedTo"));
        var signature = await client.ToolAsync("dmt_accept", new { id = "m1.1.1", comment = "signed", commandId = "extra-sign" }, "sess-reviewer");
        Assert.True(signature.GetProperty("ok").GetBoolean(), signature.GetRawText());
        Assert.True(signature.GetProperty("data").GetProperty("reviewed").GetProperty("signed").GetBoolean());
        Assert.Equal("completed", signature.GetProperty("data").GetProperty("status").GetString());
        var bug = await client.ToolAsync("dmt_report_bug", new { title = "Tool bug", detail = "observed issue" });
        Assert.True(bug.GetProperty("ok").GetBoolean(), bug.GetRawText());
        Assert.False(string.IsNullOrWhiteSpace(bug.GetProperty("data").GetProperty("nodeId").GetString()));
        var issue = await client.ToolAsync("dmt_report_issue", new { title = "Issue", detail = "dry run", target = "current", dryRun = true });
        Assert.True(issue.GetProperty("data").GetProperty("dryRun").GetBoolean());
        var archiveDry = await client.ToolAsync("dmt_archive", new { id = "m1", dryRun = true });
        Assert.True(archiveDry.GetProperty("data").GetProperty("dryRun").GetBoolean());
        Assert.Equal(0, archiveDry.GetProperty("data").GetProperty("archivedRootIds").GetArrayLength());
        var publish = await client.ToolAsync("dmt_discussion_write", new
        {
            action = "publish", baseRevision = 0, mode = "discussion", title = "Round", items = new object[]
            {
                new { id = "q1", title = "Choose", options = new object[] { new { id = "a", label = "A" }, new { id = "b", label = "B" } } },
            },
            commandId = "extra-publish",
        });
        Assert.True(publish.GetProperty("ok").GetBoolean(), publish.GetRawText());
        Assert.Equal(1, publish.GetProperty("data").GetProperty("revision").GetInt32());
        var patch = await client.ToolAsync("dmt_discussion_write", new
        {
            action = "patch", baseRevision = 1, title = "Round updated", commandId = "extra-patch",
        });
        Assert.True(patch.GetProperty("ok").GetBoolean(), patch.GetRawText());
        Assert.Equal(2, patch.GetProperty("data").GetProperty("revision").GetInt32());
        var tree = await client.ToolAsync("dmt_tree", new { taskId = "m1.1", depth = 2, limit = 20, expandClosed = true });
        Assert.True(tree.GetProperty("data").GetProperty("nodes").GetArrayLength() >= 2);
    }

    [Fact]
    public async Task Board_init_skips_removed_roots_and_reports_an_empty_board_instead_of_returning_the_deleted_root()
    {
        using var ws = new TestWorkspace();
        await using var client = await ToolClient.StartAsync(ws);
        var init = await client.ToolAsync("dmt_board_init", new { title = "Board", weight = 3, kind = "impl", commandId = "bi-rm-1" });
        Assert.Equal("m1", DataString(init, "taskId"));
        var removed = await client.ToolAsync("dmt_remove", new { id = "m1", reason = "empty board", commandId = "bi-rm-2" });
        Assert.True(removed.GetProperty("ok").GetBoolean(), removed.GetRawText());
        var again = await client.ToolAsync("dmt_board_init", new { commandId = "bi-rm-3" });
        Assert.True(again.GetProperty("ok").GetBoolean(), again.GetRawText());
        var data = again.GetProperty("data");
        Assert.False(data.GetProperty("created").GetBoolean());
        Assert.Equal(JsonValueKind.Null, data.GetProperty("taskId").ValueKind);
        var titled = await client.ToolAsync("dmt_board_init", new { title = "Real task", weight = 2, kind = "impl", commandId = "bi-rm-4" });
        Assert.True(titled.GetProperty("ok").GetBoolean(), titled.GetRawText());
        Assert.True(titled.GetProperty("data").GetProperty("created").GetBoolean());
        Assert.NotEqual(JsonValueKind.Null, titled.GetProperty("data").GetProperty("taskId").ValueKind);
    }
}
