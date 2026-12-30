using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class HostOperationsTests
{
    private const string OwnerToken = "owner-test-secret-0123456789abcdef";
    private const string OwnerSession = "owner-session-1";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, HostOperationsOptions? hostOps = null, RecordingAuditSink? sink = null, Action<IServiceCollection>? extraServices = null)
    {
        var root = ws.Workspace();
        var hooks = new HooksOptions { PanelToken = "panel-test-token", AdminToken = "admin-test-token", AdapterToken = "adapter-test-token" };
        return await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddDshMossTeamToolFacade();
            if (sink is not null) services.AddSingleton<IHookAuditSink>(sink);
            services.AddSingleton(hostOps ?? new HostOperationsOptions { OwnerToken = OwnerToken });
            extraServices?.Invoke(services);
        }).ConfigureAwait(false);
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, string? token = null, string? ownerSession = null, object? body = null, string? sessionId = null)
    {
        var request = new HttpRequestMessage(method, path);
        if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (ownerSession is not null) request.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, ownerSession);
        if (sessionId is not null) request.Headers.Add("X-Moss-Session-Id", sessionId);
        if (body is not null) request.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return request;
    }

    private static async Task<(int Status, string Body)> SendAsync(HostHandle host, HttpRequestMessage request)
    {
        using var response = await host.Client.SendAsync(request);
        return ((int)response.StatusCode, await response.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task Ops_and_attachments_require_owner_token_and_reject_weak_tokens()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        Assert.Equal(401, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/health"))).Status);
        Assert.Equal(401, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/health", "adapter-test-token", OwnerSession))).Status);
        Assert.Equal(401, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/health", "panel-test-token", OwnerSession))).Status);
        Assert.Equal(401, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/health", OwnerToken))).Status);
        var ok = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/health", OwnerToken, OwnerSession));
        Assert.Equal(200, ok.Status);
        using (var doc = JsonDocument.Parse(ok.Body))
        {
            Assert.Equal("team1", doc.RootElement.GetProperty("teamId").GetString());
            Assert.False(ok.Body.Contains(ws.Root, StringComparison.OrdinalIgnoreCase));
        }
        var noOwner = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/attachments/tag-suggestions?q=x"));
        Assert.Equal(403, noOwner.Status);
        var adapter = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/attachments/tag-suggestions?q=x", "adapter-test-token", sessionId: "sess-1"));
        Assert.Equal(403, adapter.Status);
        var owner = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/attachments/tag-suggestions?q=x", OwnerToken, OwnerSession));
        Assert.Equal(200, owner.Status);
    }

    [Fact]
    public async Task Schedule_defaults_disabled_with_only_real_delayed_task_handler()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        var options = host.Services.GetRequiredService<ScheduleRuntimeOptions>();
        Assert.False(options.Enabled);
        Assert.False(options.AutoRegisterPatrol);
        var handlers = host.Services.GetServices<IScheduleJobHandler>().ToList();
        Assert.Single(handlers);
        Assert.IsType<DelayedTaskScheduleHandler>(handlers[0]);
    }

    [Fact]
    public async Task Owner_token_matching_existing_hooks_token_is_rejected()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws, new HostOperationsOptions { OwnerToken = "adapter-test-token" });
        await host.WaitReadyAsync();
        Assert.Equal(401, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/health", "adapter-test-token", OwnerSession))).Status);
    }

    [Fact]
    public async Task Restore_drain_timeout_returns_503_zero_mutation_until_active_operations_finish()
    {
        using var ws = new TestWorkspace();
        var hostOps = new HostOperationsOptions { OwnerToken = OwnerToken, RestoreDrainTimeoutMs = 120 };
        await using var host = await StartAsync(ws, hostOps);
        await host.WaitReadyAsync();
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-drain-1" }))).Status);
        var coordinator = host.Services.GetRequiredService<HostOperationsCoordinator>();
        Assert.True(coordinator.TryBeginOperation("team1", out var activeLease));
        try
        {
            var timedOut = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/restores/apply", OwnerToken, OwnerSession, new { backupId = "b-drain-1", confirm = true }));
            Assert.Equal(503, timedOut.Status);
            Assert.Contains("restore_drain_timeout", timedOut.Body);
            using (var doc = JsonDocument.Parse(timedOut.Body))
            {
                Assert.False(doc.RootElement.GetProperty("error").GetProperty("executed").GetBoolean());
            }
            Assert.Equal(1, coordinator.ActiveOperations("team1"));
            Assert.Equal(404, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/recovery", OwnerToken, OwnerSession))).Status);
        }
        finally { activeLease.Dispose(); }
        Assert.Equal(0, coordinator.ActiveOperations("team1"));
        var applied = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/restores/apply", OwnerToken, OwnerSession, new { backupId = "b-drain-1", confirm = true }));
        Assert.Equal(200, applied.Status);
        Assert.Contains("\"executed\":true", applied.Body);
    }

    [Fact]
    public async Task Admitted_http_intake_is_drained_before_restore_and_ops_non_recovery_bypass_is_closed()
    {
        using var ws = new TestWorkspace();
        var hostOps = new HostOperationsOptions { OwnerToken = OwnerToken, RestoreDrainTimeoutMs = 150 };
        await using var host = await StartAsync(ws, hostOps);
        await host.WaitReadyAsync();
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-http-base" }))).Status);
        var coordinator = host.Services.GetRequiredService<HostOperationsCoordinator>();
        Assert.True(coordinator.TryBeginHttpOperation("team1", out var admittedLease));
        try
        {
            var timedOut = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/restores/apply", OwnerToken, OwnerSession, new { backupId = "b-http-base", confirm = true }));
            Assert.Equal(503, timedOut.Status);
            Assert.Contains("restore_drain_timeout", timedOut.Body);
            Assert.Equal(404, (await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/recovery", OwnerToken, OwnerSession))).Status);
        }
        finally { admittedLease.Dispose(); }
        using (await coordinator.BeginRestoreAsync("team1"))
        {
            var backupBlocked = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-http-blocked" }));
            Assert.Equal(503, backupBlocked.Status);
            Assert.Contains("restore_in_progress", backupBlocked.Body);
            var cleanupBlocked = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/cleanup", OwnerToken, OwnerSession, new { mode = "staging" }));
            Assert.Equal(503, cleanupBlocked.Status);
            var healthBlocked = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/health", OwnerToken, OwnerSession));
            Assert.Equal(503, healthBlocked.Status);
            var mutationBlocked = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments", OwnerToken, OwnerSession, new { operation = "create" }));
            Assert.Equal(503, mutationBlocked.Status);
            var recoveryAllowed = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/recovery", OwnerToken, OwnerSession));
            Assert.Equal(404, recoveryAllowed.Status);
        }
        var backups = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession));
        Assert.DoesNotContain("b-http-blocked", backups.Body);
        var applied = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/restores/apply", OwnerToken, OwnerSession, new { backupId = "b-http-base", confirm = true }));
        Assert.Equal(200, applied.Status);
    }

    [Fact]
    public async Task Concurrent_backup_export_cleanup_and_restore_preserve_admission_exclusivity()
    {
        using var ws = new TestWorkspace();
        var hostOps = new HostOperationsOptions { OwnerToken = OwnerToken, RestoreDrainTimeoutMs = 5000 };
        await using var host = await StartAsync(ws, hostOps);
        await host.WaitReadyAsync();
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-race-base" }))).Status);
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-race-old" }))).Status);
        var backupTask = SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-race-new" }));
        var exportTask = SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/exports", OwnerToken, OwnerSession, new { commandId = "cmd-race-1", exportId = "exp-race-1" }));
        var cleanupTask = SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/cleanup", OwnerToken, OwnerSession, new { mode = "backups", keepCount = 2 }));
        var restoreTask = SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/restores/apply", OwnerToken, OwnerSession, new { backupId = "b-race-base", confirm = true }));
        await Task.WhenAll(backupTask, exportTask, cleanupTask, restoreTask);
        var backup = await backupTask;
        var export = await exportTask;
        var cleanup = await cleanupTask;
        var restore = await restoreTask;
        Assert.Equal(200, restore.Status);
        Assert.Contains(restore.Status == 200 ? "\"applied\":true" : "", restore.Body);
        Assert.Contains(backup.Status, new[] { 200, 503 });
        Assert.Contains(export.Status, new[] { 200, 503 });
        Assert.Contains(cleanup.Status, new[] { 200, 503 });
        var backups = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession));
        if (backup.Status == 200) Assert.Contains("b-race-new", backups.Body);
        else { Assert.Contains("restore_in_progress", backup.Body); Assert.DoesNotContain("b-race-new", backups.Body); }
        var exports = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/exports", OwnerToken, OwnerSession));
        if (export.Status == 200) Assert.Contains("exp-race-1", exports.Body);
        else { Assert.Contains("restore_in_progress", export.Body); Assert.DoesNotContain("exp-race-1", exports.Body); }
        var recovery = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/recovery", OwnerToken, OwnerSession));
        Assert.Equal(200, recovery.Status);
        Assert.Contains("b-race-base", recovery.Body);
    }

    [Fact]
    public async Task Restore_invalidation_failure_blocks_team_and_retry_recovers_and_rotates_old_token()
    {
        using var ws = new TestWorkspace();
        SwitchingInvalidator? invalidator = null;
        await using var host = await StartAsync(ws, new HostOperationsOptions { OwnerToken = OwnerToken }, extraServices: services =>
            services.AddSingleton<IHostSessionInvalidator>(sp => invalidator = new SwitchingInvalidator(sp.GetRequiredService<AuthoritySnapshotCache>(), sp.GetRequiredService<SessionTokenRegistry>())));
        await host.WaitReadyAsync();
        await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).BindLeaderAsync("sess-old-leader");
        await host.Services.GetRequiredService<AuthoritySnapshotCache>().RefreshAsync("team1");
        var boot = await SendAsync(host, Request(HttpMethod.Post, "/v1/bootstrap", "adapter-test-token", body: new { adapterInstanceId = "adapter-test", bindings = new[] { new { sessionId = "sess-old-leader", teamId = "team1", role = "leader" } } }));
        Assert.Equal(200, boot.Status);
        string oldToken;
        using (var doc = JsonDocument.Parse(boot.Body)) oldToken = doc.RootElement.GetProperty("sessionTokens").GetProperty("sess-old-leader").GetString()!;
        var toolPath = "/v1/teams/team1/tools/dmt_list";
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, toolPath, oldToken, body: new { commandId = "old-call-1", arguments = new { } }))).Status);
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-sec-1" }))).Status);
        var failed = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/restores/apply", OwnerToken, OwnerSession, new { backupId = "b-sec-1", confirm = true }));
        Assert.Equal(503, failed.Status);
        Assert.Contains("restore_security_invalidation_failed", failed.Body);
        using (var doc = JsonDocument.Parse(failed.Body))
        {
            Assert.True(doc.RootElement.GetProperty("error").GetProperty("executed").GetBoolean());
        }
        var coordinator = host.Services.GetRequiredService<HostOperationsCoordinator>();
        Assert.True(coordinator.IsBlocked("team1"));
        var recovery = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/recovery", OwnerToken, OwnerSession));
        Assert.Equal(200, recovery.Status);
        Assert.Contains("\"phase\":\"active\"", recovery.Body);
        var blockedTool = await SendAsync(host, Request(HttpMethod.Post, toolPath, oldToken, body: new { commandId = "old-call-2", arguments = new { } }));
        Assert.Equal(503, blockedTool.Status);
        Assert.Contains("restore_security_invalidation_failed", blockedTool.Body);
        Assert.NotNull(invalidator);
        invalidator!.FailFirst = 0;
        var retry = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/restores/apply", OwnerToken, OwnerSession, new { backupId = "b-sec-1", confirm = true }));
        Assert.Equal(200, retry.Status);
        using (var doc = JsonDocument.Parse(retry.Body))
        {
            Assert.True(doc.RootElement.GetProperty("recovered").GetBoolean());
            Assert.True(doc.RootElement.GetProperty("alreadyApplied").GetBoolean());
            Assert.True(doc.RootElement.GetProperty("tokensInvalidated").GetBoolean());
        }
        Assert.False(coordinator.IsBlocked("team1"));
        Assert.Equal(401, (await SendAsync(host, Request(HttpMethod.Post, toolPath, oldToken, body: new { commandId = "old-call-3", arguments = new { } }))).Status);
    }

    [Fact]
    public async Task Opt_in_delayed_schedule_is_skipped_while_team_paused_and_fires_once_after_resume()
    {
        using var ws = new TestWorkspace();
        var clock = new TestScheduleClock(1_800_000_000_000);
        var root = ws.Workspace();
        await using var host = await HostHandle.StartWithConfigAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, builder =>
        {
            builder.Configuration["DshMossTeam:Schedule:Enabled"] = "true";
            builder.Configuration["DshMossTeam:Schedule:PollIntervalMs"] = "50";
            builder.Configuration["DshMossTeam:Schedule:LeaseMs"] = "1000";
        }, configureServices: services =>
        {
            services.AddSingleton<IScheduleClock>(clock);
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
        await host.WaitReadyAsync();
        var coordinator = host.Services.GetRequiredService<HostOperationsCoordinator>();
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        var due = clock.NowMs() + 1000;
        var schedule = host.Grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey("team1"));
        var task = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m1"));
        var jobId = ScheduleKeys.DelayedJobId("m1");
        using (await coordinator.BeginRestoreAsync("team1"))
        {
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "paused-delayed", Title = "Paused delayed", Weight = 2, Kind = "impl", DelayedUntilMs = due, ActorKind = "system" });
            clock.Advance(1000);
            await Task.Delay(400);
            Assert.Equal(due, (await task.GetAsync()).DelayedUntilMs);
            Assert.NotEqual(ScheduleJobStates.Cancelled, (await schedule.GetJobAsync(ScheduleActor.System(), jobId))?.State);
        }
        await TestWorkspace.WaitUntilAsync(async () =>
        {
            var state = await task.GetAsync();
            var job = await schedule.GetJobAsync(ScheduleActor.System(), jobId);
            return state.DelayedUntilMs is null && job?.State == ScheduleJobStates.Cancelled;
        }, 8000, 50);
        var pump = host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
        for (var i = 0; i < 4; i++) await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 32, MaxEvents = 128 });
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var events = await feed.ReadEventsAsync(0, 128);
        Assert.Equal(1, events.Count(e => e.EventType == "schedule.job.fired"));
        await Task.Delay(200);
        Assert.Equal(1, (await feed.ReadEventsAsync(0, 128)).Count(e => e.EventType == "schedule.job.fired"));
    }

    [Fact]
    public async Task Owner_bootstrap_only_allows_authenticated_owner_unbound_dmt_board_init()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        var path = "/v1/teams/team1/tools/dmt_board_init";
        var ok = await SendAsync(host, Request(HttpMethod.Post, path, OwnerToken, OwnerSession, new { commandId = "bootstrap-1", arguments = new { title = "Boot Board" } }));
        Assert.Equal(200, ok.Status);
        using (var doc = JsonDocument.Parse(ok.Body))
        {
            Assert.True(doc.RootElement.GetProperty("ok").GetBoolean());
            Assert.False(doc.RootElement.GetProperty("result").GetProperty("data").GetProperty("leaderBound").GetBoolean());
        }
        Assert.Equal(401, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/tools/dmt_list", OwnerToken, OwnerSession, new { arguments = new { } }))).Status);
        var adapter = await SendAsync(host, Request(HttpMethod.Post, path, "adapter-test-token", sessionId: "owner-session-1", body: new { commandId = "bootstrap-2", arguments = new { } }));
        Assert.NotEqual(200, adapter.Status);
        await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).BindLeaderAsync("bound-leader-session");
        Assert.Equal(409, (await SendAsync(host, Request(HttpMethod.Post, path, OwnerToken, OwnerSession, new { commandId = "bootstrap-3", arguments = new { } }))).Status);
        Assert.Equal(404, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team2/tools/dmt_board_init", OwnerToken, OwnerSession, new { commandId = "bootstrap-4", arguments = new { } }))).Status);
    }

    [Fact]
    public async Task Ops_backup_requires_owner_supplied_id_and_audits_pre_and_post()
    {
        using var ws = new TestWorkspace();
        var sink = new RecordingAuditSink();
        await using var host = await StartAsync(ws, new HostOperationsOptions { OwnerToken = OwnerToken }, sink);
        await host.WaitReadyAsync();
        var missing = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { reason = "no id" }));
        Assert.Equal(400, missing.Status);
        Assert.Contains("invalid_backup_id", missing.Body);
        Assert.Contains(sink.Calls, c => c.ToolCallId.EndsWith(".pre", StringComparison.Ordinal) && c.Status == "denied" && c.ErrorCode == "invalid_backup_id");
        var created = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-ops-1", reason = "test" }));
        Assert.Equal(200, created.Status);
        Assert.DoesNotContain(ws.Root, created.Body, StringComparison.OrdinalIgnoreCase);
        using (var doc = JsonDocument.Parse(created.Body))
        {
            Assert.Equal("b-ops-1", doc.RootElement.GetProperty("backup").GetProperty("backupId").GetString());
            Assert.True(doc.RootElement.GetProperty("executed").GetBoolean());
        }
        var forRequest = sink.Calls.Where(c => c.CommandId == "b-ops-1").ToList();
        Assert.Contains(forRequest, c => c.ToolCallId.EndsWith(".pre", StringComparison.Ordinal) && c.Status == "pending" && c.ToolName == "ops.backup.create" && c.Context.SessionId == OwnerSession && c.Context.Role == "unknown" && c.Context.Authority is null);
        Assert.Contains(forRequest, c => c.ToolCallId.EndsWith(".post", StringComparison.Ordinal) && c.Status == "ok" && c.Outcome == "allow");
        Assert.DoesNotContain(OwnerToken, forRequest.SelectMany(c => new[] { c.Context.SessionId, c.Context.ToolName, c.ErrorCode ?? "" }));
        var dup = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-ops-1" }));
        Assert.Equal(409, dup.Status);
        Assert.Contains("backup_exists", dup.Body);
        var list = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession));
        Assert.Equal(200, list.Status);
        Assert.Contains("b-ops-1", list.Body);
        Assert.DoesNotContain(ws.Root, list.Body, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Ops_audit_failure_pre_fails_closed_and_post_reports_executed_true()
    {
        using var ws = new TestWorkspace();
        var sink = new RecordingAuditSink { FailWhen = c => c.ToolCallId.EndsWith(".pre", StringComparison.Ordinal) };
        await using var host = await StartAsync(ws, new HostOperationsOptions { OwnerToken = OwnerToken }, sink);
        await host.WaitReadyAsync();
        var preFail = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-pre-fail" }));
        Assert.Equal(503, preFail.Status);
        using (var doc = JsonDocument.Parse(preFail.Body))
        {
            var e = doc.RootElement.GetProperty("error");
            Assert.Equal("audit_sink_failed", e.GetProperty("code").GetString());
            Assert.False(e.GetProperty("executed").GetBoolean());
            Assert.Equal("b-pre-fail", e.GetProperty("targetId").GetString());
        }
        var list = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession));
        Assert.DoesNotContain("b-pre-fail", list.Body);
        sink.FailWhen = c => c.ToolCallId.EndsWith(".post", StringComparison.Ordinal);
        var postFail = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-post-fail" }));
        Assert.Equal(503, postFail.Status);
        using (var doc = JsonDocument.Parse(postFail.Body))
        {
            var e = doc.RootElement.GetProperty("error");
            Assert.Equal("audit_sink_failed", e.GetProperty("code").GetString());
            Assert.True(e.GetProperty("executed").GetBoolean());
            Assert.Equal("b-post-fail", e.GetProperty("targetId").GetString());
            Assert.Equal("b-post-fail", e.GetProperty("idempotencyKey").GetString());
        }
        var after = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession));
        Assert.Contains("b-post-fail", after.Body);
        sink.FailWhen = null;
        var retry = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-post-fail" }));
        Assert.Equal(409, retry.Status);
    }

    [Fact]
    public async Task Pump_worker_periodically_pumps_team_and_member_outbox_and_honors_pause()
    {
        using var ws = new TestWorkspace();
        var hostOps = new HostOperationsOptions { OwnerToken = OwnerToken, EnableOutboxPumpWorker = true, PumpIntervalMs = 80, PumpCallTimeoutMs = 5000, PumpFailureBackoffMs = 100 };
        await using var host = await StartAsync(ws, hostOps);
        await host.WaitReadyAsync();
        var team = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
        await team.BindLeaderAsync("sess-pump-leader");
        await team.InitializeAsync("Pump Team");
        var member = host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "m-pump-1"));
        await member.BindAsync("m-pump-1", "Pump Member", "sess-pump-m1");
        await member.RenameAsync("m-pump-1", "Pump Renamed", null);
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        await TestWorkspace.WaitUntilAsync(async () => (await feed.ReadEventsAsync(0, 100)).Any(e => e.EventType == "member.renamed"), 8000, 50);
        var events = await feed.ReadEventsAsync(0, 100);
        Assert.Contains(events, e => e.EventType == "team.created");
        Assert.Contains(events, e => e.EventType == "member.renamed");
        var coordinator = host.Services.GetRequiredService<HostOperationsCoordinator>();
        var seqPaused = (await feed.GetStatusAsync()).FeedSeq;
        using (await coordinator.BeginRestoreAsync("team1"))
        {
            await member.RenameAsync("m-pump-1", "While Paused", null);
            await Task.Delay(350);
            Assert.Equal(seqPaused, (await feed.GetStatusAsync()).FeedSeq);
            Assert.Contains("restore_in_progress", await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments", OwnerToken, OwnerSession, new { operation = "create" })).ContinueWith(t => t.Result.Body));
        }
        await TestWorkspace.WaitUntilAsync(async () => (await feed.GetStatusAsync()).FeedSeq > seqPaused, 8000, 50);
    }

    [Fact]
    public async Task Restore_apply_requires_confirm_and_guard_returns_already_applied()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        var created = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/backups", OwnerToken, OwnerSession, new { backupId = "b-restore-1" }));
        Assert.Equal(200, created.Status);
        var confirm = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/restores/apply", OwnerToken, OwnerSession, new { backupId = "b-restore-1" }));
        Assert.Equal(400, confirm.Status);
        Assert.Contains("restore_confirm_required", confirm.Body);
        var applied = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/restores/apply", OwnerToken, OwnerSession, new { backupId = "b-restore-1", confirm = true }));
        Assert.Equal(200, applied.Status);
        string incarnation;
        using (var doc = JsonDocument.Parse(applied.Body))
        {
            Assert.True(doc.RootElement.GetProperty("applied").GetBoolean());
            Assert.True(doc.RootElement.GetProperty("executed").GetBoolean());
            incarnation = doc.RootElement.GetProperty("incarnation").GetString()!;
        }
        var recovery = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/recovery", OwnerToken, OwnerSession));
        Assert.Equal(200, recovery.Status);
        Assert.Contains("b-restore-1", recovery.Body);
        var again = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/ops/restores/apply", OwnerToken, OwnerSession, new { backupId = "b-restore-1", confirm = true }));
        Assert.Equal(200, again.Status);
        using (var doc = JsonDocument.Parse(again.Body))
        {
            Assert.True(doc.RootElement.GetProperty("alreadyApplied").GetBoolean());
            Assert.False(doc.RootElement.GetProperty("executed").GetBoolean());
            Assert.Equal(incarnation, doc.RootElement.GetProperty("incarnation").GetString());
        }
        var recoveryAfter = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/ops/recovery", OwnerToken, OwnerSession));
        using (var doc = JsonDocument.Parse(recoveryAfter.Body))
        {
            Assert.Equal(incarnation, doc.RootElement.GetProperty("incarnation").GetString());
        }
    }

    public sealed class RecordingAuditSink : IHookAuditSink
    {
        public List<HookAuditToolCallCandidate> Calls { get; } = new();
        public Func<HookAuditToolCallCandidate, bool>? FailWhen { get; set; }
        public ValueTask RecordToolCallAsync(HookAuditToolCallCandidate toolCall, CancellationToken cancellationToken = default)
        {
            if (FailWhen is not null && FailWhen(toolCall)) throw new InvalidOperationException("audit sink unavailable");
            lock (Calls) Calls.Add(toolCall);
            return ValueTask.CompletedTask;
        }
    }

    public sealed class SwitchingInvalidator : IHostSessionInvalidator
    {
        private readonly AuthoritySnapshotCache _cache;
        private readonly SessionTokenRegistry _tokens;
        private int _calls;
        public int FailFirst { get; set; } = 1;
        public SwitchingInvalidator(AuthoritySnapshotCache cache, SessionTokenRegistry tokens) { _cache = cache; _tokens = tokens; }
        public Task InvalidateAsync(string teamId, CancellationToken ct = default)
        {
            if (Interlocked.Increment(ref _calls) <= FailFirst) throw new InvalidOperationException("injected invalidation failure");
            _cache.Invalidate(teamId);
            _tokens.RotateAll();
            return Task.CompletedTask;
        }
    }

    private sealed class TestScheduleClock : IScheduleClock
    {
        private long _now;
        public TestScheduleClock(long start) { _now = start; }
        public long NowMs() => Interlocked.Read(ref _now);
        public void Advance(long ms) => Interlocked.Add(ref _now, ms);
    }
}
