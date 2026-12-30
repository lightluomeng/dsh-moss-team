using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class HostOwnerModulesTests
{
    private const string OwnerToken = "owner-modules-secret-0123456789";
    private const string LeaderSession = "owner-leader-1";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, IHookAuditSink? auditSink = null, bool realAudit = false)
    {
        var hooks = new HooksOptions { PanelToken = "panel-mod", AdminToken = "admin-mod", AdapterToken = "adapter-mod" };
        return await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } }, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
            if (auditSink is not null) services.AddSingleton(auditSink);
            if (realAudit) services.AddSingleton<IHookAuditSink, HostAuditSink>();
        });
    }

    private sealed class ToggleAuditSink : IHookAuditSink
    {
        public bool ThrowToolCall { get; set; }
        public List<HookAuditToolCallCandidate> ToolCalls { get; } = [];
        public ValueTask<HookPolicyVerdict?> EvaluatePreExecuteAsync(HookAuditContext context, CancellationToken cancellationToken = default) => ValueTask.FromResult<HookPolicyVerdict?>(null);
        public ValueTask RecordToolCallAsync(HookAuditToolCallCandidate toolCall, CancellationToken cancellationToken = default)
        {
            if (ThrowToolCall) throw new InvalidOperationException("tool audit write failed");
            ToolCalls.Add(toolCall);
            return ValueTask.CompletedTask;
        }
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, string? token, string? session, object? body = null, bool owner = true)
    {
        var req = new HttpRequestMessage(method, path);
        if (token is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (owner && session is not null) req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is not null) req.Content = new StringContent(body is string s ? s : JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task<(int Status, string Body)> SendAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
    }

    private static async Task BootstrapBoardAsync(HostHandle host)
    {
        var r = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/tools/dmt_board_init", OwnerToken, LeaderSession, new { commandId = "owner-board-init", arguments = new { title = "Owner Board" } }));
        Assert.Equal(200, r.Status);
        await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).BindLeaderAsync(LeaderSession);
        await host.Services.GetRequiredService<AuthoritySnapshotCache>().RefreshAsync("team1");
    }

    private static async Task<long> LeaderEpochAsync(HostHandle host)
    {
        using var doc = JsonDocument.Parse((await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/runtime", OwnerToken, LeaderSession))).Body);
        return doc.RootElement.GetProperty("leaderEpoch").GetInt64();
    }

    [Fact]
    public async Task Owner_tools_enforces_owner_proof_allowlist_unbound_and_real_binding()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        var unbound = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_list", OwnerToken, LeaderSession, new { arguments = new { } }));
        Assert.Equal(409, unbound.Status);
        Assert.Contains("team_unbound", unbound.Body);
        Assert.Equal(409, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession))).Status);
        await BootstrapBoardAsync(host);
        Assert.Equal(401, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_list", "adapter-mod", LeaderSession, new { arguments = new { } }))).Status);
        Assert.Equal(401, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_list", "wrong-token", LeaderSession, new { arguments = new { } }))).Status);
        foreach (var bad in new[] { "dmt_board_init", "dmt_export", "dmt_report_bug", "dmt_agent_archive", "not_a_tool" })
        {
            var denied = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/" + bad, OwnerToken, LeaderSession, new { arguments = new { } }));
            Assert.Equal(403, denied.Status);
            Assert.Contains("owner_tool_not_allowed", denied.Body);
        }
        var read = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_list", OwnerToken, "owner-stranger", new { arguments = new { } }));
        Assert.Equal(403, read.Status);
        var leaderRead = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_list", OwnerToken, LeaderSession, new { arguments = new { } }));
        Assert.Equal(200, leaderRead.Status);
        using (var doc = JsonDocument.Parse(leaderRead.Body)) Assert.True(doc.RootElement.GetProperty("ok").GetBoolean(), leaderRead.Body);
        var strangerWrite = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_create", OwnerToken, "owner-stranger", new { commandId = "stranger-write", arguments = new { title = "x", weight = 2, kind = "impl" } }));
        Assert.Equal(403, strangerWrite.Status);
        var created = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_create", OwnerToken, LeaderSession, new { commandId = "owner-create-1", arguments = new { title = "Owner Task", weight = 2, kind = "impl" } }));
        Assert.Equal(200, created.Status);
        using (var doc = JsonDocument.Parse(created.Body)) Assert.True(doc.RootElement.GetProperty("ok").GetBoolean(), created.Body);
        Assert.Equal(404, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team2/owner-tools/dmt_list", OwnerToken, LeaderSession, new { arguments = new { } }))).Status);
    }

    [Fact]
    public async Task Owner_settings_config_and_commander_coop_cas_idempotency_and_real_model_policy()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BootstrapBoardAsync(host);
        var initial = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession));
        Assert.Equal(200, initial.Status);
        using (var doc = JsonDocument.Parse(initial.Body)) Assert.Equal(0, doc.RootElement.GetProperty("revision").GetInt64());
        var body = new { expectedRevision = 0, commandId = "cfg-1", patch = new { mode = "auto", title = "Team X" } };
        var saved = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, body));
        Assert.Equal(200, saved.Status);
        Assert.Contains("\"revision\":1", saved.Body);
        var replay = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, body));
        Assert.Equal(saved.Body, replay.Body);
        var conflict = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = 0, commandId = "cfg-1", patch = new { mode = "manual" } }));
        Assert.Equal(409, conflict.Status);
        Assert.Contains("command_id_conflict", conflict.Body);
        var stale = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = 0, commandId = "cfg-2", patch = new { mode = "manual" } }));
        Assert.Equal(409, stale.Status);
        Assert.Contains("revision_conflict", stale.Body);
        Assert.Equal(403, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, "owner-stranger", new { expectedRevision = 1, commandId = "cfg-stranger", patch = new { x = "y" } }))).Status);
        var read = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession));
        Assert.Contains("Team X", read.Body);
        var epoch = await LeaderEpochAsync(host);
        var cmd = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/commander", OwnerToken, LeaderSession, new { enabled = true, whitelist = new[] { "dmt_summary", "dmt_list" }, expectedLeaderEpoch = epoch, commandId = "cmd-1" }));
        Assert.Equal(200, cmd.Status);
        var cmdGet = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/commander", OwnerToken, LeaderSession));
        using (var doc = JsonDocument.Parse(cmdGet.Body)) Assert.True(doc.RootElement.GetProperty("enabled").GetBoolean());
        Assert.Equal(cmd.Body, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/commander", OwnerToken, LeaderSession, new { enabled = true, whitelist = new[] { "dmt_summary", "dmt_list" }, expectedLeaderEpoch = epoch, commandId = "cmd-1" }))).Body);
        Assert.Equal(400, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/commander", OwnerToken, LeaderSession, new { enabled = false, commandId = "cmd-no-epoch" }))).Status);
        var coop = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession, new { enabled = true, ttlMs = 60000, expectedLeaderEpoch = epoch, commandId = "coop-1" }));
        Assert.Equal(200, coop.Status);
        var coopGet = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession));
        using (var doc = JsonDocument.Parse(coopGet.Body))
        {
            Assert.True(doc.RootElement.GetProperty("enabled").GetBoolean());
            Assert.Equal("on", doc.RootElement.GetProperty("status").GetString());
        }
        Assert.Equal(400, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession, new { enabled = true, ttlMs = 1000, expectedLeaderEpoch = epoch, commandId = "coop-bad" }))).Status);
        var mp = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/model-policy", OwnerToken, LeaderSession));
        Assert.Equal(200, mp.Status);
        Assert.Contains("\"supported\":true", mp.Body);
        Assert.Contains("\"catalogStatus\":\"unavailable\"", mp.Body);
        var badMp = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/model-policy", OwnerToken, LeaderSession, new { commandId = "mp-1", expectedRevision = 0, policy = new { } }));
        Assert.Equal(400, badMp.Status);
        Assert.Contains("invalid_policy", badMp.Body);
    }

    [Fact]
    public async Task Owner_collaboration_member_role_session_lifecycle_cas_and_audit_query()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BootstrapBoardAsync(host);
        var epoch = await LeaderEpochAsync(host);
        var roster0 = JsonDocument.Parse((await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/collaboration", OwnerToken, LeaderSession))).Body).RootElement.GetProperty("rosterRevision").GetInt64();
        var up = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/collaboration/members/upsert", OwnerToken, LeaderSession, new { memberId = "m-1", name = "Member One", role = "member", sessionId = "sess-m1", expectedRosterRevision = roster0, expectedLeaderEpoch = epoch, commandId = "m-up-1" }));
        Assert.Equal(200, up.Status);
        long roster1; using (var doc = JsonDocument.Parse(up.Body)) roster1 = doc.RootElement.GetProperty("rosterRevision").GetInt64();
        Assert.Equal(up.Body, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/collaboration/members/upsert", OwnerToken, LeaderSession, new { memberId = "m-1", name = "Member One", role = "member", sessionId = "sess-m1", expectedRosterRevision = roster0, expectedLeaderEpoch = epoch, commandId = "m-up-1" }))).Body);
        var badRole = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/collaboration/members/role", OwnerToken, LeaderSession, new { memberId = "m-1", role = "owner", expectedRosterRevision = roster1, expectedLeaderEpoch = epoch, commandId = "m-role-bad" }));
        Assert.Equal(400, badRole.Status);
        var role = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/collaboration/members/role", OwnerToken, LeaderSession, new { memberId = "m-1", role = "reviewer", expectedRosterRevision = roster1, expectedLeaderEpoch = epoch, commandId = "m-role-1" }));
        Assert.Equal(200, role.Status);
        long roster2; using (var doc = JsonDocument.Parse(role.Body)) roster2 = doc.RootElement.GetProperty("rosterRevision").GetInt64();
        Assert.Equal(409, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/collaboration/members/role", OwnerToken, LeaderSession, new { memberId = "m-1", role = "member", expectedRosterRevision = roster1, expectedLeaderEpoch = epoch, commandId = "m-role-stale" }))).Status);
        var bind = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/collaboration/members/session/bind", OwnerToken, LeaderSession, new { memberId = "m-1", sessionId = "sess-m2", expectedRosterRevision = roster2, expectedLeaderEpoch = epoch, commandId = "m-bind-1" }));
        Assert.Equal(200, bind.Status); long roster3; using (var doc = JsonDocument.Parse(bind.Body)) roster3 = doc.RootElement.GetProperty("rosterRevision").GetInt64();
        var unbind = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/collaboration/members/session/unbind", OwnerToken, LeaderSession, new { memberId = "m-1", sessionId = "sess-m2", expectedRosterRevision = roster3, expectedLeaderEpoch = epoch, commandId = "m-unbind-1" }));
        Assert.Equal(200, unbind.Status); long roster4; using (var doc = JsonDocument.Parse(unbind.Body)) roster4 = doc.RootElement.GetProperty("rosterRevision").GetInt64();
        var perms = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/collaboration/roles/permissions", OwnerToken, LeaderSession, new { role = "reviewer", permissions = new[] { "dmt_summary", "dmt_accept" }, expectedLeaderEpoch = epoch, commandId = "role-p-1" }));
        Assert.Equal(200, perms.Status);
        var collab = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/collaboration", OwnerToken, LeaderSession));
        Assert.Contains("m-1", collab.Body);
        Assert.Contains("dmt_accept", collab.Body);
        long rosterAfterPerms; using (var doc = JsonDocument.Parse(collab.Body)) rosterAfterPerms = doc.RootElement.GetProperty("rosterRevision").GetInt64();
        Assert.Equal(403, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/collaboration/members/upsert", OwnerToken, "sess-m1", new { memberId = "m-2", name = "X", role = "member", sessionId = "s2", expectedRosterRevision = roster4, expectedLeaderEpoch = epoch, commandId = "m-up-stranger" }))).Status);
        var archive = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/collaboration/members/archive", OwnerToken, LeaderSession, new { memberId = "m-1", expectedRosterRevision = rosterAfterPerms, expectedLeaderEpoch = epoch, commandId = "m-arch-1" }));
        Assert.True(archive.Status == 200, archive.Body);
        Assert.Equal(401, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/audit/query", "adapter-mod", LeaderSession))).Status);
        var diag = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/audit/diagnostics", OwnerToken, LeaderSession));
        Assert.Equal(200, diag.Status);
        Assert.Contains("\"teamId\":\"team1\"", diag.Body);
        var q = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/audit/query?kind=domain&limit=5", OwnerToken, LeaderSession));
        Assert.Equal(200, q.Status);
        Assert.Contains("\"allowed\":true", q.Body);
        Assert.Equal(400, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/audit/query?kind=bogus", OwnerToken, LeaderSession))).Status);
        Assert.Equal(400, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/audit/query?cursor=bad", OwnerToken, LeaderSession))).Status);
    }

    [Fact]
    public async Task Owner_tools_missing_command_id_gets_unique_ids_and_does_not_conflict_on_real_audit_sink()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws, realAudit: true);
        await host.WaitReadyAsync();
        await BootstrapBoardAsync(host);
        var created = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_create", OwnerToken, LeaderSession, new { commandId = "owner-create-child-1", arguments = new { title = "Child", weight = 2, kind = "analysis" } }));
        Assert.Equal(200, created.Status);
        var detailRoot = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_detail", OwnerToken, LeaderSession, new { arguments = new { id = "m1" } }));
        Assert.Equal(200, detailRoot.Status);
        var detailChild = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_detail", OwnerToken, LeaderSession, new { arguments = new { id = "m1.1" } }));
        Assert.Equal(200, detailChild.Status);
        var detailAgain = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_detail", OwnerToken, LeaderSession, new { arguments = new { id = "m1" } }));
        Assert.Equal(200, detailAgain.Status);
        var createA = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_create", OwnerToken, LeaderSession, new { arguments = new { title = "No Cmd A", weight = 2, kind = "analysis" } }));
        Assert.Equal(200, createA.Status);
        var createB = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_create", OwnerToken, LeaderSession, new { arguments = new { title = "No Cmd B", weight = 2, kind = "analysis" } }));
        Assert.Equal(200, createB.Status);
        using (var docA = JsonDocument.Parse(createA.Body)) using (var docB = JsonDocument.Parse(createB.Body))
        {
            var idA = docA.RootElement.GetProperty("data").GetProperty("taskId").GetString();
            var idB = docB.RootElement.GetProperty("data").GetProperty("taskId").GetString();
            Assert.False(string.IsNullOrWhiteSpace(idA));
            Assert.False(string.IsNullOrWhiteSpace(idB));
            Assert.NotEqual(idA, idB);
        }
        var idemBody = new { commandId = "owner-create-idem-1", arguments = new { title = "Idem Task", weight = 2, kind = "analysis" } };
        var idem1 = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_create", OwnerToken, LeaderSession, idemBody));
        Assert.Equal(200, idem1.Status);
        var idem2 = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_create", OwnerToken, LeaderSession, idemBody));
        Assert.Equal(200, idem2.Status);
        using (var doc1 = JsonDocument.Parse(idem1.Body)) using (var doc2 = JsonDocument.Parse(idem2.Body))
        {
            Assert.Equal(doc1.RootElement.GetProperty("data").GetProperty("taskId").GetString(), doc2.RootElement.GetProperty("data").GetProperty("taskId").GetString());
            Assert.Equal(doc1.RootElement.GetProperty("data").GetProperty("commandId").GetString(), "owner-create-idem-1");
        }
        var listed = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_list", OwnerToken, LeaderSession, new { arguments = new { status = "all", limit = 50 } }));
        Assert.Equal(200, listed.Status);
        Assert.Equal(1, CountTasksWithTitle(listed.Body, "Idem Task"));
        Assert.Equal(1, CountTasksWithTitle(listed.Body, "No Cmd A"));
        Assert.Equal(1, CountTasksWithTitle(listed.Body, "No Cmd B"));
    }

    [Fact]
    public async Task Owner_tools_post_execute_audit_failure_reports_executed_non_retryable_and_handler_runs_once()
    {
        using var ws = new TestWorkspace();
        var sink = new ToggleAuditSink();
        await using var host = await StartAsync(ws, auditSink: sink);
        await host.WaitReadyAsync();
        await BootstrapBoardAsync(host);
        sink.ThrowToolCall = true;
        var failed = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_create", OwnerToken, LeaderSession, new { commandId = "owner-audit-fail-create", arguments = new { title = "Audit Fail Task", weight = 2, kind = "analysis" } }));
        Assert.Equal(502, failed.Status);
        using (var doc = JsonDocument.Parse(failed.Body))
        {
            var error = doc.RootElement.GetProperty("error");
            Assert.Equal("audit_record_failed_after_execute", error.GetProperty("code").GetString());
            Assert.False(error.GetProperty("retryable").GetBoolean());
            Assert.True(error.GetProperty("executed").GetBoolean());
            Assert.Contains("已执行", error.GetProperty("message").GetString());
            Assert.Contains("勿直接重试", error.GetProperty("message").GetString());
        }
        sink.ThrowToolCall = false;
        var listed = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/owner-tools/dmt_list", OwnerToken, LeaderSession, new { arguments = new { status = "all", limit = 50 } }));
        Assert.Equal(200, listed.Status);
        Assert.Contains("Audit Fail Task", listed.Body);
        Assert.Equal(1, CountTasksWithTitle(listed.Body, "Audit Fail Task"));
    }

    private static int CountTasksWithTitle(string body, string title)
    {
        using var doc = JsonDocument.Parse(body);
        var data = doc.RootElement.GetProperty("data");
        var items = data.TryGetProperty("items", out var direct) ? direct : data.GetProperty("result").GetProperty("data").GetProperty("items");
        return items.EnumerateArray().Count(item => item.TryGetProperty("title", out var t) && t.GetString() == title);
    }
}
