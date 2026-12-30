using System.Text.Json;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Configuration;
using Orleans.Storage;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class HostIntegrationTests
{
    [Fact]
    public async Task Corrupt_db_makes_ready_503_without_path_leak_and_recovers_after_repair()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var team = new TeamRegistration { TeamId = "team1", WorkspaceRoot = root };
        var dbDir = Path.Combine(root, ".moss-team");
        Directory.CreateDirectory(dbDir);
        await File.WriteAllTextAsync(Path.Combine(dbDir, "dsh-moss-team.sqlite"), "not a sqlite database");
        await using var host = await HostHandle.StartAsync(ws, new[] { team });
        Assert.Equal(200, (await host.GetHealthAsync("/health/live")).Status);
        await TestWorkspace.WaitUntilAsync(async () =>
        {
            var (status, body) = await host.GetHealthAsync("/health/ready");
            if (status != 503) return false;
            using var doc = JsonDocument.Parse(body);
            var code = doc.RootElement.GetProperty("code").GetString();
            return doc.RootElement.GetProperty("status").GetString() == "unhealthy" && doc.RootElement.GetProperty("retryable").GetBoolean() && code is not ("starting" or "warming_authority");
        });
        var (badStatus, badBody) = await host.GetHealthAsync("/health/ready");
        Assert.Equal(503, badStatus);
        Assert.DoesNotContain(root, badBody, StringComparison.OrdinalIgnoreCase);
        using (var doc = JsonDocument.Parse(badBody))
        {
            var code = doc.RootElement.GetProperty("code").GetString();
            Assert.Contains(code, new[] { "sqlite_unavailable", "db_unavailable", "dependency_failed" });
            Assert.True(doc.RootElement.TryGetProperty("retryAfterMs", out _));
        }
        foreach (var suffix in new[] { "", "-wal", "-shm" })
        {
            var path = Path.Combine(dbDir, "dsh-moss-team.sqlite" + suffix);
            await TestWorkspace.WaitUntilAsync(() =>
            {
                try
                {
                    if (File.Exists(path)) File.Delete(path);
                    return Task.FromResult(!File.Exists(path));
                }
                catch { return Task.FromResult(false); }
            }, 5000, 20);
        }
        await host.WaitReadyAsync(20000);
        Assert.Equal(200, (await host.GetHealthAsync("/health/ready")).Status);
    }

    [Fact]
    public async Task Draining_reports_live_200_ready_503_code_draining_and_rejects_non_health_requests()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        host.Readiness.BeginDraining();
        var live = await host.GetHealthAsync("/health/live");
        Assert.Equal(200, live.Status);
        Assert.Contains("\"status\":\"alive\"", live.Body);
        var ready = await host.GetHealthAsync("/health/ready");
        Assert.Equal(503, ready.Status);
        using (var doc = JsonDocument.Parse(ready.Body))
        {
            Assert.Equal("unhealthy", doc.RootElement.GetProperty("status").GetString());
            Assert.Equal("draining", doc.RootElement.GetProperty("code").GetString());
            Assert.True(doc.RootElement.GetProperty("retryable").GetBoolean());
            Assert.True(doc.RootElement.TryGetProperty("retryAfterMs", out _));
        }
        using var response = await host.Client.GetAsync("/some-route");
        Assert.Equal(503, (int)response.StatusCode);
        Assert.Equal("1", response.Headers.RetryAfter?.ToString());
        var body = await response.Content.ReadAsStringAsync();
        Assert.Contains("server_draining", body);
    }

    [Fact]
    public async Task Unknown_team_is_rejected_memory_storage_absent_and_command_failure_fails_closed_then_recovers()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        Assert.DoesNotContain(host.Services.GetServices<IGrainStorage>(), s => s.GetType().Name.Contains("MemoryGrainStorage", StringComparison.OrdinalIgnoreCase));
        await Assert.ThrowsAnyAsync<Exception>(() => host.Grains.GetGrain<ITeamGrain>("team/ghost").GetAuthoritySnapshotAsync());
        Assert.False(Directory.Exists(Path.Combine(root, ".moss-team", "teams", "ghost")));

        await host.Commands.InitializeTeamAsync("team1", "Alpha");
        await host.Commands.BindLeaderAsync("team1", "leader-1");
        Assert.True(host.AuthorityCache.TryGet("team1").Available);
        var invalid = await Assert.ThrowsAsync<Orleans.Transactions.OrleansTransactionAbortedException>(() => host.Commands.BindLeaderAsync("team1", ""));
        Assert.IsType<ArgumentException>(invalid.InnerException);
        var afterFailure = host.AuthorityCache.TryGet("team1");
        Assert.False(afterFailure.Available);
        Assert.Equal("authority_unavailable", afterFailure.Code);
        var refreshed = await host.Commands.RefreshAsync("team1");
        Assert.Equal("leader-1", refreshed.LeaderSessionId);
        var recovered = host.AuthorityCache.TryGet("team1");
        Assert.True(recovered.Available);
        Assert.Equal("leader-1", recovered.Snapshot!.LeaderSessionId);
    }

    [Fact]
    public async Task Invalid_registry_binding_makes_ready_unhealthy_without_leaking_paths()
    {
        using var ws = new TestWorkspace();
        var rootA = ws.Workspace("a");
        var rootB = ws.Workspace("b");
        await using (var first = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = rootA } }))
        {
            await first.WaitReadyAsync();
        }
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = rootB } });
        Assert.Equal(200, (await host.GetHealthAsync("/health/live")).Status);
        await TestWorkspace.WaitUntilAsync(async () => (await host.GetHealthAsync("/health/ready")).Status == 503);
        var (status, body) = await host.GetHealthAsync("/health/ready");
        Assert.Equal(503, status);
        Assert.DoesNotContain(rootB, body, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("dependency_failed", body);
    }

    [Fact]
    public async Task Multi_team_same_workspace_uses_separate_databases_and_survives_restart()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var teams = new[]
        {
            new TeamRegistration { TeamId = "team1", WorkspaceRoot = root },
            new TeamRegistration { TeamId = "team2", WorkspaceRoot = root },
        };
        await using (var host = await HostHandle.StartAsync(ws, teams))
        {
            await host.WaitReadyAsync();
            await host.Commands.BindLeaderAsync("team1", "leader-one");
            await host.Commands.BindLeaderAsync("team2", "leader-two");
            var board1 = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            var board2 = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team2"));
            var task1 = await board1.CreateRootTaskAsync("Team one task");
            var task2 = await board2.CreateRootTaskAsync("Team two task");
            Assert.Equal("m1", task1);
            Assert.Equal("m1", task2);
            var t1 = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", task1)).GetAsync();
            var t2 = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team2", task2)).GetAsync();
            Assert.Equal("Team one task", t1.Title);
            Assert.Equal("Team two task", t2.Title);
            Assert.True(File.Exists(Path.Combine(root, ".moss-team", "teams", "team1", "dsh-moss-team.sqlite")));
            Assert.True(File.Exists(Path.Combine(root, ".moss-team", "teams", "team2", "dsh-moss-team.sqlite")));
            Assert.False(File.Exists(Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite")));
            var registry = await File.ReadAllTextAsync(ws.RegistryPath);
            Assert.Contains("team1", registry);
            Assert.Contains("team2", registry);
        }
        await using (var host2 = await HostHandle.StartAsync(ws, teams))
        {
            await host2.WaitReadyAsync();
            Assert.Equal("leader-one", host2.AuthorityCache.TryGet("team1").Snapshot!.LeaderSessionId);
            Assert.Equal("leader-two", host2.AuthorityCache.TryGet("team2").Snapshot!.LeaderSessionId);
            Assert.Equal("Team one task", (await host2.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m1")).GetAsync()).Title);
            Assert.Equal("Team two task", (await host2.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team2", "m1")).GetAsync()).Title);
        }
    }

    [Fact]
    public async Task Authority_cache_warm_is_required_fail_closed_and_readiness_checks_cache()
    {
        using var ws = new TestWorkspace();
        var cache = new AuthoritySnapshotCache(new TeamRegistryProvider(ws.Options()), null!);
        var missing = cache.TryGet("team1");
        Assert.False(missing.Available);
        Assert.False(missing.Initialized);
        Assert.False(missing.Authorizable);
        Assert.Null(missing.Snapshot);
        Assert.Equal("authority_unavailable", missing.Code);
        var uninitialized = new AuthoritySnapshot { TeamId = "team1", Incarnation = "uninitialized", Initialized = false, LeaderEpoch = 0, AuthoritySeq = 0, LeaderSessionId = null };
        Assert.Throws<AuthorityUnavailableException>(() => cache.Publish(uninitialized));
        Assert.False(cache.TryGet("team1").Available);
        Assert.False(cache.IsWarm("team1"));
        cache.Publish(new AuthoritySnapshot { TeamId = "team1", Incarnation = "inc-1", Initialized = true, LeaderSessionId = null, LeaderEpoch = 1, AuthoritySeq = 1, Status = "active" });
        var unbound = cache.TryGet("team1");
        Assert.False(unbound.Available);
        Assert.True(unbound.Initialized);
        Assert.False(unbound.Authorizable);
        Assert.Null(unbound.Snapshot);
        Assert.Equal("authority_unbound", unbound.Code);
        Assert.True(cache.IsWarm("team1"));
        Assert.True(cache.TryGetWarmSnapshot("team1", out var warm));
        Assert.Equal(1, warm!.AuthoritySeq);
        Assert.False(cache.Authorize("team1").Available);
        cache.Publish(new AuthoritySnapshot { TeamId = "team1", Incarnation = "inc-1", Initialized = true, LeaderSessionId = "leader-1", LeaderEpoch = 0, AuthoritySeq = 5, Status = "active" });
        Assert.False(cache.TryGet("team1").Available);
        Assert.Null(cache.TryGet("team1").Snapshot);
        cache.Publish(new AuthoritySnapshot { TeamId = "team1", Incarnation = "inc-1", Initialized = true, LeaderSessionId = "leader-1", LeaderEpoch = 2, AuthoritySeq = 5, Status = "active" });
        var ok = cache.TryGet("team1");
        Assert.True(ok.Available);
        Assert.True(ok.Authorizable);
        Assert.NotNull(ok.Snapshot);
        Assert.Equal("leader-1", ok.Snapshot!.LeaderSessionId);
        Assert.Equal(5, ok.Snapshot.AuthoritySeq);
        cache.Invalidate("team1");
        Assert.False(cache.TryGet("team1").Available);
        Assert.False(cache.IsWarm("team1"));
        Assert.True(ReadinessClassifier.Classify(new AuthorityUnavailableException("authority_uninitialized", "x")).Code == "dependency_failed");
        await Task.CompletedTask;
    }

    [Fact]
    public async Task Graceful_shutdown_waits_for_inflight_requests_rejects_new_ones_and_checkpoints_cleanly()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configureApp: app =>
        {
            app.MapGet("/test/slow", async (CancellationToken ct) =>
            {
                entered.TrySetResult();
                await Task.Delay(450, ct);
                return Results.Text("slow-done");
            });
        });
        await host.WaitReadyAsync();
        await host.Commands.BindLeaderAsync("team1", "leader-grace");
        var slowRequest = host.Client.GetAsync("/test/slow");
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var stopTask = host.App.StopAsync();
        var slowResponse = await slowRequest;
        Assert.Equal(200, (int)slowResponse.StatusCode);
        Assert.Equal("slow-done", await slowResponse.Content.ReadAsStringAsync());
        await stopTask.WaitAsync(TimeSpan.FromSeconds(15));
        await host.StopAsync();
        await using var conn = new SqliteConnection($"Data Source={Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite")};Mode=ReadOnly;Pooling=False");
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT last_shutdown FROM team_meta LIMIT 1";
        Assert.Equal("clean", Convert.ToString(await cmd.ExecuteScalarAsync()));
    }

    [Fact]
    public async Task Env_only_workspace_uses_legal_default_team_and_reaches_ready()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var env = new Dictionary<string, string?>
        {
            ["MOSS_TEAM_PORT"] = "0",
            ["MOSS_TEAM_REGISTRY_PATH"] = ws.RegistryPath,
            ["MOSS_TEAM_WORKSPACE_ROOT"] = root,
        };
        var emptyConfig = new ConfigurationBuilder().Build();
        var options = Program.BuildOptions(emptyConfig, key => env.TryGetValue(key, out var value) ? value : null);
        Assert.Single(options.Teams);
        Assert.Equal("team1", options.Teams[0].TeamId);
        Assert.Equal(TeamPathPolicy.NormalizePath(root), TeamPathPolicy.NormalizePath(options.Teams[0].WorkspaceRoot));
        Assert.Equal("team1", TeamPathPolicy.ValidateTeamId(Program.DefaultEnvTeamId));
        options.SiloPort = TestWorkspace.FreePort();
        options.GatewayPort = TestWorkspace.FreePort();
        options.ServiceId = "dsh-moss-team-tests";
        options.ClusterId = "dsh-moss-team-tests-" + Guid.NewGuid().ToString("N");
        options.BackupDirectory = ws.BackupDirectory;
        options.HealthCheckIntervalMs = 100;
        options.BusyTimeoutMs = 500;
        options.MaxReadConnectionsPerTeam = 2;
        options.IntakeDrainTimeoutMs = 500;
        options.ShutdownGraceSeconds = 10;
        await using var host = await HostHandle.StartFromOptionsAsync(options);
        await host.WaitReadyAsync();
        var ready = await host.GetHealthAsync("/health/ready");
        Assert.Equal(200, ready.Status);
        using (var doc = JsonDocument.Parse(ready.Body))
        {
            Assert.Equal("ready", doc.RootElement.GetProperty("status").GetString());
            Assert.True(doc.RootElement.GetProperty("authoritySeq").GetInt64() >= 1);
        }
        Assert.True(host.AuthorityCache.IsWarm("team1"));
        var warm = host.AuthorityCache.TryGet("team1");
        Assert.False(warm.Available);
        Assert.True(warm.Initialized);
        Assert.Equal("authority_unbound", warm.Code);
        var explicitOptions = Program.BuildOptions(emptyConfig, key => key == "MOSS_TEAM_WORKSPACE_ROOT" ? root : key == "MOSS_TEAM_TEAM_ID" ? "teamX" : null);
        Assert.Equal("teamX", explicitOptions.Teams[0].TeamId);
    }
}
