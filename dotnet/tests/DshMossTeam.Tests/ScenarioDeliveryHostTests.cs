using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class ScenarioDeliveryHostTests
{
    private const string OwnerToken = "owner-scenario-delivery-secret-012345";
    private const string LeaderSession = "scenario-leader-1";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws)
    {
        var hooks = new HooksOptions { PanelToken = "panel-sd", AdminToken = "admin-sd", AdapterToken = "adapter-sd" };
        return await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } }, configureApp: app => app.MapDshMossTeamHooks(), configureServices: s =>
        {
            s.AddSingleton(hooks);
            s.AddDshMossTeamHooks(hooks);
            s.AddDshMossTeamToolFacade();
            s.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, string? token, string? session, object? body = null, bool owner = true)
    {
        var req = new HttpRequestMessage(method, path);
        if (token is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (owner && session is not null) req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is not null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task<(int Status, string Raw, JsonElement Body)> SendJsonAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        var raw = await resp.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(raw);
        return ((int)resp.StatusCode, raw, doc.RootElement.Clone());
    }

    private static async Task BootstrapBoardAsync(HostHandle host)
    {
        var init = await SendJsonAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/tools/dmt_board_init", OwnerToken, LeaderSession, new { commandId = "sd-board-init", arguments = new { title = "Scenario Delivery Board" } }));
        Assert.True(init.Status == 200, init.Raw);
        await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).BindLeaderAsync(LeaderSession);
        await host.Services.GetRequiredService<AuthoritySnapshotCache>().RefreshAsync("team1");
    }

    private static async Task<string> CreateScenarioAsync(HostHandle host, string commandId, string title = "L1 Scenario")
    {
        var created = await SendJsonAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_create", OwnerToken, LeaderSession, new { commandId, arguments = new { title, kind = "scenario", weight = 3 } }));
        Assert.Equal(200, created.Status);
        Assert.True(created.Body.GetProperty("ok").GetBoolean());
        return created.Body.GetProperty("data").GetProperty("taskId").GetString()!;
    }

    [Fact]
    public async Task User_complete_route_requires_owner_auth_rejects_forged_fields_and_completes_delivery_as_user()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BootstrapBoardAsync(host);
        var taskId = await CreateScenarioAsync(host, "sd-create-1");
        Assert.Matches("^m[0-9]+$", taskId);
        var grain = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", taskId));
        var created = await grain.GetAsync();
        Assert.Equal("scenario", created.Flow);
        Assert.Equal("development", created.Stage);

        var submitDev = await SendJsonAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_submit", OwnerToken, LeaderSession, new { commandId = "sd-submit-dev", arguments = new { id = taskId } }));
        Assert.Equal(200, submitDev.Status);
        Assert.Equal("delivery", submitDev.Body.GetProperty("data").GetProperty("stage").GetString());

        foreach (var tool in new[] { "dmt_submit", "dmt_complete", "dmt_accept" })
        {
            var denied = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/owner-tools/{tool}", OwnerToken, LeaderSession, new { commandId = "sd-denied-" + tool, arguments = new { id = taskId } }));
            Assert.False(denied.Body.GetProperty("ok").GetBoolean(), tool + " status " + denied.Status + " " + denied.Raw);
            var error = denied.Body.GetProperty("error");
            Assert.Equal("user_completion_required", error.GetProperty("code").GetString());
            Assert.True(denied.Status == 200 || denied.Status == 403, tool + " status " + denied.Status);
            Assert.Equal("authority", error.GetProperty("source").GetString());
            Assert.DoesNotContain("board_task_command:", error.GetProperty("message").GetString());
        }
        var afterDenied = await grain.GetAsync();
        Assert.Equal("todo", afterDenied.Status);
        Assert.Equal("delivery", afterDenied.Stage);

        var unauth = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{taskId}/user-complete", null, null, new { commandId = "uc-noauth" }, owner: false));
        Assert.Equal(401, unauth.Status);
        var wrongToken = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{taskId}/user-complete", "wrong-owner-token", LeaderSession, new { commandId = "uc-wrong-token" }));
        Assert.Equal(401, wrongToken.Status);

        var forged = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{taskId}/user-complete", OwnerToken, LeaderSession, new { commandId = "uc-forged", actorKind = "user", actorSessionId = "fake" }));
        Assert.Equal(400, forged.Status);
        Assert.Contains("invalid_request", forged.Raw);
        var noCommand = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{taskId}/user-complete", OwnerToken, LeaderSession, new { comment = "x" }));
        Assert.Equal(400, noCommand.Status);
        Assert.Contains("invalid_command_id", noCommand.Raw);
        var longComment = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{taskId}/user-complete", OwnerToken, LeaderSession, new { commandId = "uc-long", comment = new string('x', 501) }));
        Assert.Equal(400, longComment.Status);
        Assert.Contains("invalid_field", longComment.Raw);
        var badRev = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{taskId}/user-complete", OwnerToken, LeaderSession, new { commandId = "uc-badrev", expectedRev = 0 }));
        Assert.Equal(400, badRev.Status);
        Assert.Contains("invalid_field", badRev.Raw);
        var badTask = await SendJsonAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/tasks/bad!/user-complete", OwnerToken, LeaderSession, new { commandId = "uc-badtask" }));
        Assert.Equal(400, badTask.Status);

        var rev = (await grain.GetAsync()).Rev;
        var completeBody = new { commandId = "uc-m1", comment = "  已验收，交付通过  ", expectedRev = rev };
        var completed = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{taskId}/user-complete", OwnerToken, LeaderSession, completeBody));
        Assert.Equal(200, completed.Status);
        Assert.True(completed.Body.GetProperty("ok").GetBoolean());
        Assert.Equal(taskId, completed.Body.GetProperty("taskId").GetString());
        Assert.Equal("completed", completed.Body.GetProperty("status").GetString());
        Assert.Equal("delivery", completed.Body.GetProperty("stage").GetString());
        Assert.Equal("scenario", completed.Body.GetProperty("flow").GetString());
        Assert.Equal(rev + 1, completed.Body.GetProperty("rev").GetInt64());
        Assert.False(completed.Body.GetProperty("replayed").GetBoolean());
        Assert.Equal("task.submitted", Assert.Single(completed.Body.GetProperty("eventTypes").EnumerateArray()).GetString());

        var replay = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{taskId}/user-complete", OwnerToken, LeaderSession, completeBody));
        Assert.Equal(200, replay.Status);
        Assert.True(replay.Body.GetProperty("ok").GetBoolean());
        Assert.Equal(rev + 1, replay.Body.GetProperty("rev").GetInt64());
        Assert.Equal("completed", replay.Body.GetProperty("status").GetString());
        var conflict = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{taskId}/user-complete", OwnerToken, LeaderSession, new { commandId = "uc-m1", comment = "different payload", expectedRev = rev }));
        Assert.Equal(409, conflict.Status);
        Assert.Contains("command_id_conflict", conflict.Raw);

        var state = await grain.GetAsync();
        Assert.Equal(rev + 1, state.Rev);
        Assert.Equal("completed", state.Status);
        Assert.Equal("delivery", state.Stage);
        Assert.True(state.DoneAtMs > 0);
        var submitted = state.Outbox[^1];
        Assert.Equal("task.submitted", submitted.EventType);
        Assert.Equal("user", submitted.ActorKind);
        Assert.Equal(LeaderSession, submitted.ActorSessionId);
        Assert.Null(submitted.ActorMemberId);
        Assert.Equal("uc-m1", submitted.CommandId);
        Assert.True(submitted.OccurredAtMs > 0);
        using (var payload = JsonDocument.Parse(submitted.PayloadJson))
        {
            Assert.Equal("submitted", payload.RootElement.GetProperty("verdict").GetString());
            Assert.Equal("delivery", payload.RootElement.GetProperty("fromStage").GetString());
            Assert.Equal("delivery", payload.RootElement.GetProperty("toStage").GetString());
            Assert.Equal("已验收，交付通过", payload.RootElement.GetProperty("commentPreview").GetString());
        }

        var detail = await SendJsonAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_detail", OwnerToken, LeaderSession, new { commandId = "sd-detail", arguments = new { id = taskId, sections = new[] { "events", "core" } } }));
        Assert.Equal(200, detail.Status);
        var core = detail.Body.GetProperty("data").GetProperty("core");
        Assert.Equal("completed", core.GetProperty("status").GetString());
        Assert.Equal("delivery", core.GetProperty("stage").GetString());
        Assert.Equal("scenario", core.GetProperty("flow").GetString());

        await AssertCodeAsync(() => grain.CompleteTaskAsync(new TaskSubmitRequest { CommandId = "sd-direct-after-complete", TaskId = taskId, ActorKind = "user", ActorSessionId = LeaderSession }), "invalid_transition");
    }

    [Fact]
    public async Task User_complete_route_maps_invalid_transition_blocked_rev_conflict_and_not_found()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BootstrapBoardAsync(host);

        var early = await CreateScenarioAsync(host, "sd-create-early", "Early Scenario");
        var earlyDone = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{early}/user-complete", OwnerToken, LeaderSession, new { commandId = "uc-early" }));
        Assert.Equal(409, earlyDone.Status);
        Assert.Contains("invalid_transition", earlyDone.Raw);

        var blocked = await CreateScenarioAsync(host, "sd-create-blocked", "Blocked Scenario");
        var toDelivery = await SendJsonAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_submit", OwnerToken, LeaderSession, new { commandId = "sd-submit-blocked", arguments = new { id = blocked } }));
        Assert.Equal(200, toDelivery.Status);
        var block = await SendJsonAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_block", OwnerToken, LeaderSession, new { commandId = "sd-block", arguments = new { id = blocked, reason = "waiting for user", waitFor = new[] { "user" } } }));
        Assert.Equal(200, block.Status);
        var blockedDone = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{blocked}/user-complete", OwnerToken, LeaderSession, new { commandId = "uc-blocked" }));
        Assert.Equal(409, blockedDone.Status);
        Assert.Contains("task_blocked", blockedDone.Raw);

        var stale = await CreateScenarioAsync(host, "sd-create-stale", "Stale Scenario");
        var staleSubmit = await SendJsonAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_submit", OwnerToken, LeaderSession, new { commandId = "sd-submit-stale", arguments = new { id = stale } }));
        Assert.Equal(200, staleSubmit.Status);
        var staleDone = await SendJsonAsync(host, Request(HttpMethod.Post, $"/v1/teams/team1/tasks/{stale}/user-complete", OwnerToken, LeaderSession, new { commandId = "uc-stale", expectedRev = 1 }));
        Assert.Equal(409, staleDone.Status);
        Assert.Contains("rev_conflict", staleDone.Raw);

        var missing = await SendJsonAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/tasks/m99/user-complete", OwnerToken, LeaderSession, new { commandId = "uc-missing" }));
        Assert.Equal(404, missing.Status);
        Assert.Contains("task_not_found", missing.Raw);

        var unknownTeam = await SendJsonAsync(host, Request(HttpMethod.Post, "/v1/teams/team-unknown/tasks/m1/user-complete", OwnerToken, LeaderSession, new { commandId = "uc-unknown-team" }));
        Assert.Equal(404, unknownTeam.Status);
    }

    private static async Task<BoardTaskCommandException> AssertCodeAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected '{code}' but command succeeded");
        var found = BoardTaskErrors.Find(caught);
        Assert.True(found is not null, $"expected board task code '{code}', got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, found!.Code);
        return found;
    }
}
