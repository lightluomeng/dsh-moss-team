using System.Net.Http.Headers;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Audit;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Xunit;

namespace DshMossTeam.Tests;

public class ThrowingGrainFactory : DispatchProxy
{
    public static IGrainFactory CreateThrowing() => DispatchProxy.Create<IGrainFactory, ThrowingGrainFactory>();

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) => throw new InvalidOperationException("simulated TeamGrain initialize failure");
}

public sealed class DelayedTeamGrainGate
{
    public string Method { get; }
    public int Skip { get; init; }
    public TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public int MatchCount;

    public DelayedTeamGrainGate(string method)
    {
        Method = method;
    }
}

public class DelayedTeamGrainProxy : DispatchProxy
{
    private ITeamGrain? inner;
    private DelayedTeamGrainGate? gate;

    public static ITeamGrain Create(ITeamGrain inner, DelayedTeamGrainGate gate)
    {
        var proxy = Create<ITeamGrain, DelayedTeamGrainProxy>();
        var typed = (DelayedTeamGrainProxy)(object)proxy;
        typed.inner = inner;
        typed.gate = gate;
        return proxy;
    }

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        if (targetMethod is not null && gate is not null && string.Equals(targetMethod.Name, gate.Method, StringComparison.Ordinal) && targetMethod.ReturnType == typeof(Task<AuthoritySnapshot>))
        {
            return DelayAsync(targetMethod, args);
        }
        return targetMethod!.Invoke(inner, args);
    }

    private async Task<AuthoritySnapshot> DelayAsync(MethodInfo method, object?[]? args)
    {
        var realTask = (Task<AuthoritySnapshot>)method.Invoke(inner, args)!;
        if (Interlocked.Increment(ref gate!.MatchCount) <= gate.Skip) return await realTask.ConfigureAwait(false);
        var snapshot = await realTask.ConfigureAwait(false);
        gate.Entered.TrySetResult();
        await gate.Release.Task.ConfigureAwait(false);
        return snapshot;
    }
}

public class DelayedGrainFactory : DispatchProxy
{
    private IGrainFactory? inner;
    private DelayedTeamGrainGate? gate;

    public static IGrainFactory Create(IGrainFactory inner, DelayedTeamGrainGate gate)
    {
        var proxy = Create<IGrainFactory, DelayedGrainFactory>();
        var typed = (DelayedGrainFactory)(object)proxy;
        typed.inner = inner;
        typed.gate = gate;
        return proxy;
    }

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        if (targetMethod is not null && string.Equals(targetMethod.Name, "GetGrain", StringComparison.Ordinal) && targetMethod.IsGenericMethod && targetMethod.GetGenericArguments()[0] == typeof(ITeamGrain))
        {
            var real = inner!.GetGrain<ITeamGrain>((string)args![0]!);
            return DelayedTeamGrainProxy.Create(real, gate!);
        }
        return targetMethod!.Invoke(inner, args);
    }
}

public sealed class CountingHookAuditSink : IHookAuditSink
{
    private int toolCallCount;
    public int ToolCallCount => Volatile.Read(ref toolCallCount);

    public ValueTask RecordToolCallAsync(HookAuditToolCallCandidate toolCall, CancellationToken cancellationToken = default)
    {
        Interlocked.Increment(ref toolCallCount);
        return ValueTask.CompletedTask;
    }
}

public sealed class WorkspaceTeamOnboardingReadinessTests
{
    private const string OwnerToken = "owner-onboarding-secret-0123456789";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, TeamRegistration[] teams, Action<DshMossTeamOptions>? configure = null)
    {
        return await HostHandle.StartAsync(ws, teams, configure: configure, configureServices: services =>
        {
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, string session, object? body = null)
    {
        var req = new HttpRequestMessage(method, path);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", OwnerToken);
        req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is not null) req.Content = new StringContent(body is string s ? s : JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task<(int Status, string Body)> SendAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
    }

    private static Task<(int Status, string Body)> EnsureAsync(HostHandle host, string root, string session, string? name = null, string? commandId = null)
    {
        var body = name is null ? (object)new { workspaceRoot = root } : new { workspaceRoot = root, name };
        return SendAsync(host, Request(HttpMethod.Post, "/v1/workspace-teams/ensure", session, body));
    }

    private static Task<(int Status, string Body)> ToolAsync(HostHandle host, string teamId, string toolName, string session, object arguments, string commandId)
    {
        return SendAsync(host, Request(HttpMethod.Post, $"/v1/teams/{teamId}/owner-tools/{toolName}", session, new { toolVersion = "1", arguments, commandId }));
    }

    private static string TeamIdFor(string root)
    {
        var key = TeamPathPolicy.NormalizePath(root).Replace('\\', '/').TrimEnd('/').ToLowerInvariant();
        var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();
        return "ws-" + digest[..24];
    }

    private static JsonElement EnsureOk(string body, int status)
    {
        Assert.True(status == 200, body);
        using var doc = JsonDocument.Parse(body);
        var root = doc.RootElement.Clone();
        Assert.True(root.GetProperty("ok").GetBoolean(), body);
        Assert.True(root.GetProperty("initialized").GetBoolean(), body);
        return root;
    }

    [Fact]
    public async Task Owner_registration_returns_ready_team_and_immediate_create_summary_succeed_without_retry()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 100);
        await host.WaitReadyAsync();
        var dynamicRoot = ws.Workspace("owner-immediate");
        var session = "owner-session-immediate";
        var ensure = await EnsureAsync(host, dynamicRoot, session, "Owner immediate");
        var ensured = EnsureOk(ensure.Body, ensure.Status);
        var teamId = ensured.GetProperty("teamId").GetString();
        Assert.Equal(TeamIdFor(dynamicRoot), teamId);
        Assert.True(ensured.GetProperty("created").GetBoolean());
        Assert.Equal(session, ensured.GetProperty("leaderSessionId").GetString());
        Assert.True(host.RegistryProvider.Current.TryGet(teamId!, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId!));
        Assert.True(host.Databases.IsOpen(teamId!));
        Assert.True(host.AuthorityCache.IsWarm(teamId!));
        Assert.True(host.Readiness.Snapshot("m190-test").IsReady);
        var create = await ToolAsync(host, teamId!, "dmt_create", session, new { title = "Immediate task", kind = "impl", weight = 2 }, "m190-immediate-create");
        Assert.True(create.Status == 200, create.Body);
        Assert.DoesNotContain("audit_sink_failed", create.Body);
        Assert.DoesNotContain("health_not_ready", create.Body);
        var summary = await ToolAsync(host, teamId!, "dmt_summary", session, new { }, "m190-immediate-summary");
        Assert.True(summary.Status == 200, summary.Body);
        Assert.DoesNotContain("audit_sink_failed", summary.Body);
        Assert.DoesNotContain("health_not_ready", summary.Body);
        using var doc = JsonDocument.Parse(summary.Body);
        Assert.Equal(1, doc.RootElement.GetProperty("data").GetProperty("counts").GetProperty("total").GetInt32());
    }

    [Fact]
    public async Task Pending_registration_is_invisible_to_monitor_and_warmup_until_commit()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 100);
        await host.WaitReadyAsync();
        var dynamicRoot = ws.Workspace("pending-monitor");
        var teamId = TeamIdFor(dynamicRoot);
        var staged = await host.RegistryProvider.StageWorkspaceTeamAsync(teamId, dynamicRoot);
        Assert.True(staged.Created);
        Assert.True(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
        Assert.False(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.DoesNotContain(host.Options.Teams, team => team.TeamId == teamId);
        Assert.DoesNotContain(teamId, File.ReadAllText(host.Options.RegistryPath));
        await Task.Delay(450);
        Assert.True(host.Readiness.Snapshot("m190-test").IsReady);
        var health = await SendAsync(host, new HttpRequestMessage(HttpMethod.Get, "/health/ready"));
        Assert.True(health.Status == 200, health.Body);
        var warm = host.Services.GetServices<IHostedService>().OfType<StartupWarmupService>().Single();
        Assert.True(await warm.WarmOnceAsync(CancellationToken.None));
        Assert.True(host.Readiness.Snapshot("m190-test").IsReady);
        Assert.False(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.True(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
        Assert.True(host.RegistryProvider.AbortStagedWorkspaceTeam(teamId));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
        Assert.True(host.Readiness.Snapshot("m190-test").IsReady);
    }

    [Fact]
    public async Task Concurrent_owner_registrations_and_monitor_are_ready_without_wait_or_retry()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 100);
        await host.WaitReadyAsync();
        var rootA = ws.Workspace("concurrent-a");
        var rootB = ws.Workspace("concurrent-b");
        var rootC = ws.Workspace("concurrent-c");
        var sessionA = "owner-session-concurrent-a";
        var sessionB = "owner-session-concurrent-b";
        var sessionC = "owner-session-concurrent-c";
        var nonReady = new List<string>();
        using var cts = new CancellationTokenSource();
        var healthWatch = Task.Run(async () =>
        {
            while (!cts.IsCancellationRequested)
            {
                using var resp = await host.Client.GetAsync("/health/ready");
                if ((int)resp.StatusCode != 200) nonReady.Add(((int)resp.StatusCode).ToString() + ":" + await resp.Content.ReadAsStringAsync());
                await Task.Delay(10);
            }
        });
        var ensureTasks = new[]
        {
            EnsureAsync(host, rootA, sessionA, "Concurrent A"),
            EnsureAsync(host, rootA, sessionA, "Concurrent A"),
            EnsureAsync(host, rootB, sessionB, "Concurrent B"),
            EnsureAsync(host, rootC, sessionC, "Concurrent C"),
        };
        var ensures = await Task.WhenAll(ensureTasks);
        cts.Cancel();
        await healthWatch;
        Assert.All(ensures, result => EnsureOk(result.Body, result.Status));
        Assert.Empty(nonReady);
        var rootsA = ensures.Take(2).Select(result => EnsureOk(result.Body, result.Status)).ToList();
        Assert.All(rootsA, root => Assert.Equal(TeamIdFor(rootA), root.GetProperty("teamId").GetString()));
        Assert.Equal(1, rootsA.Count(root => root.GetProperty("created").GetBoolean()));
        var teams = ensures.Select((result, index) => EnsureOk(result.Body, result.Status).GetProperty("teamId").GetString()!).ToList();
        Assert.Equal(3, teams.Distinct(StringComparer.OrdinalIgnoreCase).Count());
        Assert.True(host.Readiness.Snapshot("m190-test").IsReady);
        var sessionsByTeam = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            [teams[0]] = sessionA,
            [teams[2]] = sessionB,
            [teams[3]] = sessionC,
        };
        var summaries = await Task.WhenAll(teams.Select(teamId => ToolAsync(host, teamId, "dmt_summary", sessionsByTeam[teamId], new { }, "m190-concurrent-summary-" + teamId)));
        Assert.All(summaries, summary =>
        {
            Assert.True(summary.Status == 200, summary.Body);
            Assert.DoesNotContain("audit_sink_failed", summary.Body);
            Assert.DoesNotContain("health_not_ready", summary.Body);
        });
        Assert.All(teams, teamId => Assert.True(host.Databases.IsOpen(teamId) && host.AuthorityCache.IsWarm(teamId)));
    }

    [Fact]
    public async Task Db_open_failure_and_retry_same_workspace_roll_back_without_half_publish()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 100);
        await host.WaitReadyAsync();
        var dynamicRoot = ws.Workspace("db-open-failure");
        var teamId = TeamIdFor(dynamicRoot);
        var blocker = Path.Combine(dynamicRoot, ".moss-team");
        await File.WriteAllTextAsync(blocker, "not a directory");
        var failed = await EnsureAsync(host, dynamicRoot, "owner-session-dbfail", "DB fail");
        Assert.True(failed.Status == 503, failed.Body);
        Assert.Contains("db_unavailable", failed.Body);
        Assert.False(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
        Assert.False(host.Databases.IsOpen(teamId));
        Assert.False(host.AuthorityCache.IsWarm(teamId));
        Assert.DoesNotContain(teamId, File.ReadAllText(host.Options.RegistryPath));
        Assert.True(host.Readiness.Snapshot("m190-test").IsReady);
        File.Delete(blocker);
        var retry = await EnsureAsync(host, dynamicRoot, "owner-session-dbfail", "DB fail");
        var ensured = EnsureOk(retry.Body, retry.Status);
        Assert.Equal(teamId, ensured.GetProperty("teamId").GetString());
        Assert.True(ensured.GetProperty("created").GetBoolean());
        Assert.True(host.Databases.IsOpen(teamId));
        Assert.True(host.AuthorityCache.IsWarm(teamId));
        var summary = await ToolAsync(host, teamId, "dmt_summary", "owner-session-dbfail", new { }, "m190-dbfail-retry-summary");
        Assert.True(summary.Status == 200, summary.Body);
        Assert.DoesNotContain("audit_sink_failed", summary.Body);
    }

    [Fact]
    public async Task Timeout_and_cancellation_roll_back_without_publish_and_allow_ready_retry()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
        await host.WaitReadyAsync();
        var timeoutRoot = ws.Workspace("onboard-timeout");
        var timeoutTeam = TeamIdFor(timeoutRoot);
        var unready = new ReadinessState();
        var timed = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, host.Commands, host.AuthorityCache, unready, host.Grains) { PrepareTimeout = TimeSpan.FromMilliseconds(150) };
        var timeout = await Assert.ThrowsAsync<TimeoutException>(() => timed.OnboardAsync(timeoutTeam, timeoutRoot, "owner-timeout", "Timeout", CancellationToken.None));
        Assert.Contains("timed out", timeout.Message);
        Assert.False(host.RegistryProvider.Current.TryGet(timeoutTeam, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(timeoutTeam));
        Assert.False(host.Databases.IsOpen(timeoutTeam));
        Assert.False(host.AuthorityCache.IsWarm(timeoutTeam));
        Assert.DoesNotContain(timeoutTeam, File.ReadAllText(host.Options.RegistryPath));
        var cancelRoot = ws.Workspace("onboard-cancel");
        var cancelTeam = TeamIdFor(cancelRoot);
        var cancelling = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, host.Commands, host.AuthorityCache, new ReadinessState(), host.Grains) { PrepareTimeout = TimeSpan.FromSeconds(5) };
        using var cancel = new CancellationTokenSource(TimeSpan.FromMilliseconds(150));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => cancelling.OnboardAsync(cancelTeam, cancelRoot, "owner-cancel", "Cancel", cancel.Token));
        Assert.False(host.RegistryProvider.Current.TryGet(cancelTeam, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(cancelTeam));
        Assert.False(host.Databases.IsOpen(cancelTeam));
        Assert.False(host.AuthorityCache.IsWarm(cancelTeam));
        Assert.DoesNotContain(cancelTeam, File.ReadAllText(host.Options.RegistryPath));
        var ready = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, host.Commands, host.AuthorityCache, host.Readiness, host.Grains) { PrepareTimeout = TimeSpan.FromSeconds(5) };
        var onboarded = await ready.OnboardAsync(timeoutTeam, timeoutRoot, "owner-timeout", "Timeout", CancellationToken.None);
        Assert.True(onboarded.Created);
        Assert.True(onboarded.Team.TeamId == timeoutTeam);
        Assert.True(host.Databases.IsOpen(timeoutTeam));
        Assert.True(host.AuthorityCache.IsWarm(timeoutTeam));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(timeoutTeam));
        Assert.True(host.RegistryProvider.Current.TryGet(timeoutTeam, out _));
    }

    [Fact]
    public async Task Same_command_id_retry_after_retryable_readiness_or_authority_gate_is_safe()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
        await host.WaitReadyAsync();
        var dynamicRoot = ws.Workspace("retry-safe");
        var session = "owner-session-retry";
        var ensure = await EnsureAsync(host, dynamicRoot, session, "Retry safe");
        var ensured = EnsureOk(ensure.Body, ensure.Status);
        var teamId = ensured.GetProperty("teamId").GetString()!;
        var beforeFacts = (await host.AuditLedger.GetStateReadOnlyAsync(teamId))?.Facts.Count ?? 0;
        host.Readiness.MarkDegraded("db_unavailable", "simulated transient readiness gate", true);
        var gateBody = new { toolVersion = "1", arguments = new { }, commandId = "m190-retry-readiness" };
        var blocked = await SendAsync(host, Request(HttpMethod.Post, $"/v1/teams/{teamId}/owner-tools/dmt_summary", session, gateBody));
        Assert.True(blocked.Status == 503, blocked.Body);
        Assert.Contains("health_not_ready", blocked.Body);
        Assert.DoesNotContain("audit_sink_failed", blocked.Body);
        var afterGateFacts = (await host.AuditLedger.GetStateReadOnlyAsync(teamId))?.Facts.Count ?? 0;
        Assert.Equal(beforeFacts, afterGateFacts);
        host.Readiness.MarkReady(0);
        var retried = await SendAsync(host, Request(HttpMethod.Post, $"/v1/teams/{teamId}/owner-tools/dmt_summary", session, gateBody));
        Assert.True(retried.Status == 200, retried.Body);
        Assert.DoesNotContain("audit_sink_failed", retried.Body);
        host.AuthorityCache.Invalidate(teamId);
        var authorityBody = new { toolVersion = "1", arguments = new { }, commandId = "m190-retry-authority" };
        var unavailable = await SendAsync(host, Request(HttpMethod.Post, $"/v1/teams/{teamId}/owner-tools/dmt_summary", session, authorityBody));
        Assert.True(unavailable.Status == 503, unavailable.Body);
        Assert.Contains("authority_unavailable", unavailable.Body);
        Assert.DoesNotContain("audit_sink_failed", unavailable.Body);
        await host.Commands.RefreshAsync(teamId);
        var authorityRetry = await SendAsync(host, Request(HttpMethod.Post, $"/v1/teams/{teamId}/owner-tools/dmt_summary", session, authorityBody));
        Assert.True(authorityRetry.Status == 200, authorityRetry.Body);
        Assert.DoesNotContain("audit_sink_failed", authorityRetry.Body);
    }

    [Fact]
    public async Task Commit_persistence_failure_rolls_back_prepared_team_and_retry_succeeds()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
        await host.WaitReadyAsync();
        var dynamicRoot = ws.Workspace("commit-failure");
        var teamId = TeamIdFor(dynamicRoot);
        var registryPath = host.Options.RegistryPath;
        File.SetAttributes(registryPath, File.GetAttributes(registryPath) | FileAttributes.ReadOnly);
        try
        {
            var failed = await EnsureAsync(host, dynamicRoot, "owner-session-commitfail", "Commit fail");
            Assert.True(failed.Status == 503, failed.Body);
            Assert.False(host.RegistryProvider.Current.TryGet(teamId, out _));
            Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
            Assert.False(host.Databases.IsOpen(teamId));
            Assert.False(host.AuthorityCache.IsWarm(teamId));
            Assert.DoesNotContain(teamId, File.ReadAllText(registryPath));
        }
        finally
        {
            File.SetAttributes(registryPath, File.GetAttributes(registryPath) & ~FileAttributes.ReadOnly);
        }
        var retry = await EnsureAsync(host, dynamicRoot, "owner-session-commitfail", "Commit fail");
        var ensured = EnsureOk(retry.Body, retry.Status);
        Assert.Equal(teamId, ensured.GetProperty("teamId").GetString());
        Assert.True(host.Databases.IsOpen(teamId));
        Assert.True(host.AuthorityCache.IsWarm(teamId));
        var summary = await ToolAsync(host, teamId, "dmt_summary", "owner-session-commitfail", new { }, "m190-commitfail-retry-summary");
        Assert.True(summary.Status == 200, summary.Body);
        Assert.DoesNotContain("audit_sink_failed", summary.Body);
    }

    [Fact]
    public async Task Initialize_failure_evicts_opened_db_and_does_not_publish_team()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
        await host.WaitReadyAsync();
        var root = ws.Workspace("initialize-failure");
        var teamId = TeamIdFor(root);
        var failingCommands = new TeamCommandService(ThrowingGrainFactory.CreateThrowing(), host.AuthorityCache);
        var coordinator = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, failingCommands, host.AuthorityCache, host.Readiness, host.Grains);
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => coordinator.OnboardAsync(teamId, root, "owner-init-fail", "Init fail", CancellationToken.None));
        Assert.Contains("simulated TeamGrain initialize failure", failure.Message);
        Assert.False(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
        Assert.False(host.Databases.IsOpen(teamId));
        Assert.False(host.AuthorityCache.IsWarm(teamId));
        Assert.DoesNotContain(teamId, File.ReadAllText(host.Options.RegistryPath));
        Assert.True(host.Readiness.Snapshot("m190-test").IsReady);
    }

    [Fact]
    public async Task Owner_registration_waits_for_concurrent_startup_warmup_then_serves_immediately()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
        await host.WaitReadyAsync();
        var dynamicRoot = ws.Workspace("onboard-with-warmup");
        var warm = host.Services.GetServices<IHostedService>().OfType<StartupWarmupService>().Single();
        var session = "owner-session-warm";
        var ensureTask = EnsureAsync(host, dynamicRoot, session, "Warmup concurrent");
        var warmTask = warm.WarmOnceAsync(CancellationToken.None);
        var ensure = await ensureTask;
        Assert.True(await warmTask);
        var ensured = EnsureOk(ensure.Body, ensure.Status);
        var teamId = ensured.GetProperty("teamId").GetString()!;
        Assert.True(host.Readiness.Snapshot("m190-test").IsReady);
        var summary = await ToolAsync(host, teamId, "dmt_summary", session, new { }, "m190-warmup-concurrent-summary");
        Assert.True(summary.Status == 200, summary.Body);
        Assert.DoesNotContain("audit_sink_failed", summary.Body);
        Assert.DoesNotContain("health_not_ready", summary.Body);
    }

    [Fact]
    public async Task Late_initialize_completion_after_timeout_cannot_warm_or_pollute_new_owner_generation()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
        await host.WaitReadyAsync();
        var root = ws.Workspace("late-init");
        var teamId = TeamIdFor(root);
        var gate = new DelayedTeamGrainGate(nameof(ITeamGrain.InitializeAsync));
        var factory = DelayedGrainFactory.Create(host.Grains, gate);
        var commands = new TeamCommandService(factory, host.AuthorityCache);
        var coordinator = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, commands, host.AuthorityCache, host.Readiness, factory) { PrepareTimeout = TimeSpan.FromMilliseconds(250) };
        var first = coordinator.OnboardAsync(teamId, root, "owner-late-a", "Late init A", CancellationToken.None);
        await gate.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Assert.ThrowsAsync<TimeoutException>(() => first);
        Assert.False(host.AuthorityCache.IsWarm(teamId));
        Assert.False(host.Databases.IsOpen(teamId));
        Assert.False(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
        Assert.DoesNotContain(teamId, File.ReadAllText(host.Options.RegistryPath));
        var retry = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, host.Commands, host.AuthorityCache, host.Readiness, host.Grains) { PrepareTimeout = TimeSpan.FromSeconds(5) };
        var onboarded = await retry.OnboardAsync(teamId, root, "owner-late-new", "Late init B", CancellationToken.None);
        Assert.True(onboarded.Created);
        Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var warm));
        Assert.Equal("owner-late-new", warm!.LeaderSessionId);
        gate.Release.TrySetResult();
        await Task.Delay(350);
        Assert.True(host.AuthorityCache.IsWarm(teamId));
        Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var stillWarm));
        Assert.Equal("owner-late-new", stillWarm!.LeaderSessionId);
        Assert.True(host.Databases.IsOpen(teamId));
        Assert.True(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
        Assert.False(host.AuthorityCache.TryGetLastError(teamId, out _));
    }

    [Fact]
    public async Task Delayed_bind_leader_cancellation_rolls_back_and_late_completion_cannot_pollute_new_owner()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
        await host.WaitReadyAsync();
        var root = ws.Workspace("late-bind");
        var teamId = TeamIdFor(root);
        var gate = new DelayedTeamGrainGate(nameof(ITeamGrain.BindLeaderAsync));
        var factory = DelayedGrainFactory.Create(host.Grains, gate);
        var commands = new TeamCommandService(factory, host.AuthorityCache);
        var coordinator = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, commands, host.AuthorityCache, host.Readiness, factory) { PrepareTimeout = TimeSpan.FromSeconds(5) };
        using var cts = new CancellationTokenSource();
        var first = coordinator.OnboardAsync(teamId, root, "owner-bind-old", "Late bind old", cts.Token);
        await gate.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => first);
        Assert.False(host.AuthorityCache.IsWarm(teamId));
        Assert.False(host.Databases.IsOpen(teamId));
        Assert.False(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
        Assert.DoesNotContain(teamId, File.ReadAllText(host.Options.RegistryPath));
        var retry = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, host.Commands, host.AuthorityCache, host.Readiness, host.Grains) { PrepareTimeout = TimeSpan.FromSeconds(5) };
        var onboarded = await retry.OnboardAsync(teamId, root, "owner-bind-new", "Late bind new", CancellationToken.None);
        Assert.True(onboarded.Created);
        Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var warm));
        Assert.Equal("owner-bind-new", warm!.LeaderSessionId);
        gate.Release.TrySetResult();
        await Task.Delay(350);
        Assert.True(host.AuthorityCache.IsWarm(teamId));
        Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var stillWarm));
        Assert.Equal("owner-bind-new", stillWarm!.LeaderSessionId);
        Assert.True(host.Databases.IsOpen(teamId));
        Assert.True(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.False(host.AuthorityCache.TryGetLastError(teamId, out _));
    }

    [Fact]
    public async Task Delayed_refresh_token_cancel_and_lease_revoke_prevent_late_publication()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
        await host.WaitReadyAsync();
        var root = ws.Workspace("late-refresh");
        var teamId = TeamIdFor(root);
        var setup = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, host.Commands, host.AuthorityCache, host.Readiness, host.Grains) { PrepareTimeout = TimeSpan.FromSeconds(5) };
        Assert.True((await setup.OnboardAsync(teamId, root, "owner-refresh", "Refresh team", CancellationToken.None)).Created);
        var gateToken = new DelayedTeamGrainGate(nameof(ITeamGrain.GetAuthoritySnapshotAsync));
        var cacheToken = new AuthoritySnapshotCache(host.RegistryProvider, DelayedGrainFactory.Create(host.Grains, gateToken));
        using var cts = new CancellationTokenSource();
        var refreshTokenTask = cacheToken.RefreshAsync(teamId, cts.Token);
        await gateToken.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cts.Cancel();
        gateToken.Release.TrySetResult();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => refreshTokenTask);
        Assert.False(cacheToken.IsWarm(teamId));
        Assert.False(cacheToken.TryGetWarmSnapshot(teamId, out _));
        var gateLease = new DelayedTeamGrainGate(nameof(ITeamGrain.GetAuthoritySnapshotAsync));
        var cacheLease = new AuthoritySnapshotCache(host.RegistryProvider, DelayedGrainFactory.Create(host.Grains, gateLease));
        var lease = cacheLease.AcquirePublishLease(teamId);
        var refreshLeaseTask = cacheLease.RefreshAsync(teamId, CancellationToken.None, lease);
        await gateLease.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        lease.Revoke();
        gateLease.Release.TrySetResult();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => refreshLeaseTask);
        Assert.False(cacheLease.IsWarm(teamId));
        Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var oldWarm));
        var gateCoordinator = new DelayedTeamGrainGate(nameof(ITeamGrain.GetAuthoritySnapshotAsync)) { Skip = 1 };
        var coordinatorFactory = DelayedGrainFactory.Create(host.Grains, gateCoordinator);
        var coordinatorCache = new AuthoritySnapshotCache(host.RegistryProvider, coordinatorFactory);
        coordinatorCache.Publish(oldWarm!);
        var coordinatorCommands = new TeamCommandService(coordinatorFactory, coordinatorCache);
        var coordinator = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, coordinatorCommands, coordinatorCache, host.Readiness, coordinatorFactory) { PrepareTimeout = TimeSpan.FromSeconds(5) };
        using var coordinatorCts = new CancellationTokenSource();
        var reensure = coordinator.OnboardAsync(teamId, root, "owner-refresh", "Refresh existing", coordinatorCts.Token);
        await gateCoordinator.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        coordinatorCts.Cancel();
        gateCoordinator.Release.TrySetResult();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => reensure);
        await Task.Delay(250);
        Assert.True(coordinatorCache.IsWarm(teamId));
        Assert.True(coordinatorCache.TryGetWarmSnapshot(teamId, out var stillWarm));
        Assert.Equal(oldWarm!.LeaderSessionId, stillWarm!.LeaderSessionId);
        Assert.Equal(oldWarm.LeaderEpoch, stillWarm.LeaderEpoch);
        Assert.True(host.Databases.IsOpen(teamId));
        Assert.True(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
    }

    [Fact]
    public async Task Existing_team_reensure_timeout_keeps_old_cache_leader_and_db()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
        await host.WaitReadyAsync();
        var root = ws.Workspace("existing-reensure");
        var teamId = TeamIdFor(root);
        var setup = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, host.Commands, host.AuthorityCache, host.Readiness, host.Grains) { PrepareTimeout = TimeSpan.FromSeconds(5) };
        await setup.OnboardAsync(teamId, root, "owner-existing", "Existing", CancellationToken.None);
        Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var oldWarm));
        host.Readiness.MarkDegraded("db_unavailable", "simulated existing reensure timeout", true);
        var coordinator = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, host.Commands, host.AuthorityCache, host.Readiness, host.Grains) { PrepareTimeout = TimeSpan.FromMilliseconds(150) };
        await Assert.ThrowsAsync<TimeoutException>(() => coordinator.OnboardAsync(teamId, root, "owner-existing", "Existing retry", CancellationToken.None));
        Assert.True(host.AuthorityCache.IsWarm(teamId));
        Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var stillWarm));
        Assert.Equal(oldWarm!.LeaderSessionId, stillWarm!.LeaderSessionId);
        Assert.Equal(oldWarm.LeaderEpoch, stillWarm.LeaderEpoch);
        Assert.True(host.Databases.IsOpen(teamId));
        Assert.True(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
        var state = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync();
        Assert.Equal("owner-existing", state.LeaderSessionId);
        host.Readiness.MarkReady(0);
    }

    [Fact]
    public async Task Stale_authority_gate_is_409_retryable_without_audit_and_rebind_retry_same_command_succeeds()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
        await host.WaitReadyAsync();
        var root = ws.Workspace("stale-authority");
        var ensure = await EnsureAsync(host, root, "owner-stale-source", "Stale source");
        var teamId = EnsureOk(ensure.Body, ensure.Status).GetProperty("teamId").GetString()!;
        var lookup = host.AuthorityCache.TryGet(teamId);
        var snapshot = lookup.Snapshot!;
        var leaderSession = snapshot.LeaderSessionId;
        Assert.False(string.IsNullOrWhiteSpace(leaderSession));
        Assert.True(snapshot.LeaderEpoch > 1);
        var bindings = new SessionBindingRegistry();
        Assert.True(bindings.Register("m190-stale-adapter", new[] { new BootstrapSessionBinding { SessionId = leaderSession, TeamId = teamId, Role = "leader", LeaderEpoch = snapshot.LeaderEpoch - 1 } }).Ok);
        var sink = new CountingHookAuditSink();
        var dispatcher = new AuthorizedToolDispatcher(new OrleansAuthorityGate(host.AuthorityCache, host.Readiness), bindings, sink);
        dispatcher.RegisterHandler("dmt_list", (args, context, ct) => Task.FromResult(JsonDocument.Parse("{\"items\":[]}").RootElement.Clone()));
        var arguments = JsonDocument.Parse("{}").RootElement.Clone();
        var stale = await dispatcher.DispatchAsync(leaderSession, teamId, "dmt_list", arguments, "m190-stale-command", CancellationToken.None);
        Assert.Equal("error", stale.Status);
        Assert.Equal("authority_stale", stale.ErrorCode);
        Assert.True(stale.Retryable);
        Assert.Equal(409, stale.HttpStatus);
        Assert.Equal(0, sink.ToolCallCount);
        Assert.True(bindings.Register("m190-stale-adapter", new[] { new BootstrapSessionBinding { SessionId = leaderSession, TeamId = teamId, Role = "leader", LeaderEpoch = snapshot.LeaderEpoch } }).Ok);
        var retried = await dispatcher.DispatchAsync(leaderSession, teamId, "dmt_list", arguments, "m190-stale-command", CancellationToken.None);
        Assert.Equal("ok", retried.Status);
        Assert.Equal(200, retried.HttpStatus);
        Assert.Equal(1, sink.ToolCallCount);
    }

    [Fact]
    public async Task Http_owner_ensure_maps_generic_initialization_failure_to_retryable_json_and_rolls_back()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        var throwing = ThrowingGrainFactory.CreateThrowing();
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, configure: options => options.HealthCheckIntervalMs = 600_000, configureServices: services =>
        {
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
            services.AddSingleton(sp => new WorkspaceTeamOnboardingCoordinator(sp.GetRequiredService<TeamRegistryProvider>(), sp.GetRequiredService<TeamDatabaseManager>(), new TeamCommandService(throwing, sp.GetRequiredService<AuthoritySnapshotCache>()), sp.GetRequiredService<AuthoritySnapshotCache>(), sp.GetRequiredService<ReadinessState>(), sp.GetRequiredService<IGrainFactory>()));
        });
        await host.WaitReadyAsync();
        var root = ws.Workspace("http-init-failure");
        var teamId = TeamIdFor(root);
        var failed = await EnsureAsync(host, root, "owner-http-init-fail", "Init fail HTTP");
        Assert.True(failed.Status == 503, failed.Body);
        Assert.Contains("dependency_failed", failed.Body);
        Assert.Contains("\"retryable\":true", failed.Body);
        Assert.False(host.RegistryProvider.Current.TryGet(teamId, out _));
        Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
        Assert.False(host.Databases.IsOpen(teamId));
        Assert.False(host.AuthorityCache.IsWarm(teamId));
        Assert.DoesNotContain(teamId, File.ReadAllText(host.Options.RegistryPath));
Assert.True(host.Readiness.Snapshot("m190-test").IsReady);
}

[Fact]
public async Task Delayed_first_board_bind_timeout_releases_old_owner_before_retry()
{
using var ws = new TestWorkspace();
var staticRoot = ws.Workspace("static");
await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
await host.WaitReadyAsync();
var root = ws.Workspace("first-bind-timeout");
var teamId = TeamIdFor(root);
var gate = new DelayedTeamGrainGate(nameof(ITeamGrain.BindLeaderAsync));
var factory = DelayedGrainFactory.Create(host.Grains, gate);
var commands = new TeamCommandService(factory, host.AuthorityCache);
var coordinator = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, commands, host.AuthorityCache, host.Readiness, factory) { PrepareTimeout = TimeSpan.FromMilliseconds(150) };
await Assert.ThrowsAsync<TimeoutException>(() => coordinator.OnboardAsync(teamId, root, "owner-timeout-old", "Timeout old", CancellationToken.None));
Assert.False(host.AuthorityCache.IsWarm(teamId));
Assert.False(host.Databases.IsOpen(teamId));
Assert.False(host.RegistryProvider.Current.TryGet(teamId, out _));
Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
var retry = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, host.Commands, host.AuthorityCache, host.Readiness, host.Grains) { PrepareTimeout = TimeSpan.FromSeconds(5) };
var onboarded = await retry.OnboardAsync(teamId, root, "owner-timeout-new", "Timeout new", CancellationToken.None);
Assert.True(onboarded.Created);
Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var warm));
Assert.Equal("owner-timeout-new", warm!.LeaderSessionId);
gate.Release.TrySetResult();
await Task.Delay(250);
Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var stillWarm));
Assert.Equal("owner-timeout-new", stillWarm!.LeaderSessionId);
}

[Fact]
public async Task Delayed_first_board_bootstrap_cancel_releases_old_owner_before_retry()
{
using var ws = new TestWorkspace();
var staticRoot = ws.Workspace("static");
await using var host = await StartAsync(ws, new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } }, options => options.HealthCheckIntervalMs = 600_000);
await host.WaitReadyAsync();
var root = ws.Workspace("first-board-cancel");
var teamId = TeamIdFor(root);
var gate = new DelayedTeamGrainGate(nameof(ITeamGrain.BindLeaderAsync));
var factory = DelayedGrainFactory.Create(host.Grains, gate);
var commands = new TeamCommandService(factory, host.AuthorityCache);
var coordinator = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, commands, host.AuthorityCache, host.Readiness, factory) { PrepareTimeout = TimeSpan.FromSeconds(5) };
using var cts = new CancellationTokenSource();
var first = coordinator.OnboardFirstLeaderAsync(teamId, root, "first-board-old", "First board old", cts.Token);
await gate.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
cts.Cancel();
await Assert.ThrowsAnyAsync<OperationCanceledException>(() => first);
Assert.False(host.AuthorityCache.IsWarm(teamId));
Assert.False(host.Databases.IsOpen(teamId));
Assert.False(host.RegistryProvider.Current.TryGet(teamId, out _));
Assert.False(host.RegistryProvider.IsPendingWorkspaceTeam(teamId));
var retry = new WorkspaceTeamOnboardingCoordinator(host.RegistryProvider, host.Databases, host.Commands, host.AuthorityCache, host.Readiness, host.Grains) { PrepareTimeout = TimeSpan.FromSeconds(5) };
var onboarded = await retry.OnboardFirstLeaderAsync(teamId, root, "first-board-new", "First board new", CancellationToken.None);
Assert.True(onboarded.Created);
Assert.Equal("first-board-new", onboarded.Snapshot.LeaderSessionId);
gate.Release.TrySetResult();
await Task.Delay(250);
Assert.True(host.AuthorityCache.TryGetWarmSnapshot(teamId, out var stillWarm));
Assert.Equal("first-board-new", stillWarm!.LeaderSessionId);
var grain = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId));
Assert.Equal("first-board-new", (await grain.GetStateAsync()).LeaderSessionId);
}
}
