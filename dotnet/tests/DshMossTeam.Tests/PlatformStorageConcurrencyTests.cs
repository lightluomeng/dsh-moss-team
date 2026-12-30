using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class PlatformStorageConcurrencyTests
{
    private static async Task<(TeamDatabase Db, TeamRegistration Registration, DshMossTeamOptions Options)> OpenAsync(TestWorkspace ws)
    {
        var root = ws.Workspace("ws");
        var registration = new TeamRegistration { TeamId = "team1", WorkspaceRoot = root, DbPath = Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite") };
        var options = ws.Options(new[] { registration });
        var db = new TeamDatabase(registration, options);
        await db.OpenAsync();
        return (db, registration, options);
    }

    [Fact]
    public async Task Health_check_does_not_race_writer_commands_during_concurrent_writes()
    {
        using var ws = new TestWorkspace();
        var (db, _, _) = await OpenAsync(ws);
        await using var _db = db;
        var payload = new byte[256];
        var writers = Enumerable.Range(0, 4).Select(i => Task.Run(async () =>
        {
            for (var n = 0; n < 120; n += 1)
            {
                var key = $"team/team1/attachment/w{i}-{n}";
                await db.WriteRawAsync("attachment", key, payload, null).ConfigureAwait(false);
            }
        })).ToArray();
        var health = Enumerable.Range(0, 4).Select(_ => Task.Run(async () =>
        {
            for (var n = 0; n < 160; n += 1)
            {
                var (ok, _, _) = await db.CheckHealthAsync().ConfigureAwait(false);
                Assert.True(ok);
            }
        })).ToArray();
        await Task.WhenAll(writers.Concat(health)).WaitAsync(TimeSpan.FromSeconds(60));
    }

    [Fact]
    public async Task Shutdown_is_idempotent_and_does_not_dispose_inflight_read_connections()
    {
        using var ws = new TestWorkspace();
        var (db, _, _) = await OpenAsync(ws);
        var payload = new byte[64];
        for (var i = 0; i < 32; i += 1) await db.WriteRawAsync("attachment", $"team/team1/attachment/seed-{i}", payload, null);
        var cts = new CancellationTokenSource();
        var readers = Enumerable.Range(0, 8).Select(i => Task.Run(async () =>
        {
            while (!cts.IsCancellationRequested)
            {
                try
                {
                    var row = await db.ReadRawAsync("attachment", $"team/team1/attachment/seed-{i % 32}").ConfigureAwait(false);
                    Assert.NotNull(row);
                }
                catch (TeamStorageException ex) when (ex.Code is "db-not-open" or "sqlite-busy")
                {
                    break;
                }
            }
        })).ToArray();
        await Task.Delay(50);
        var shutdowns = Enumerable.Range(0, 4).Select(_ => db.ShutdownGracefullyAsync()).ToArray();
        var results = await Task.WhenAll(shutdowns);
        Assert.All(results, r => Assert.True(r.Ok, r.Error));
        await Task.Delay(100);
        cts.Cancel();
        await Task.WhenAll(readers);
        await db.ShutdownGracefullyAsync();
        await db.DisposeAsync();
    }

    [Fact]
    public async Task Host_health_monitor_does_not_evict_or_race_outbox_directory_writes()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configure: o => o.HealthCheckIntervalMs = 10);
        try
        {
            await host.WaitReadyAsync();
            var manager = host.Services.GetRequiredService<TeamDatabaseManager>();
            var db = await manager.GetOrOpenAsync("team1");
            var payload = new byte[512];
            var writers = Enumerable.Range(0, 4).Select(i => Task.Run(async () =>
            {
                for (var n = 0; n < 80; n += 1)
                {
                    await db.WriteRawAsync("outboxDirectory", $"team/team1/outbox-directory/load-{i}-{n}", payload, null).ConfigureAwait(false);
                }
            })).ToArray();
            await Task.WhenAll(writers).WaitAsync(TimeSpan.FromSeconds(60));
            Assert.Equal(200, (await host.GetHealthAsync("/health/ready")).Status);
            Assert.True(manager.IsOpen("team1"));
            Assert.NotNull(await db.ReadRawAsync("outboxDirectory", "team/team1/outbox-directory/load-3-79"));
        }
        finally
        {
            await host.DisposeAsync();
        }
    }

    [Fact]
    public async Task Manager_evict_and_get_or_open_do_not_overlap_old_and_new_instances_on_same_db()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, configure: o => o.HealthCheckIntervalMs = 600000);
        try
        {
            await host.WaitReadyAsync();
            var manager = host.Services.GetRequiredService<TeamDatabaseManager>();
            var payload = new byte[128];
            var writers = Enumerable.Range(0, 4).Select(i => Task.Run(async () =>
            {
                for (var n = 0; n < 40; n += 1)
                {
                    try
                    {
                        var db = await manager.GetOrOpenAsync("team1").ConfigureAwait(false);
                        await db.WriteRawAsync("outboxDirectory", $"team/team1/outbox-directory/evict-{i}-{n}", payload, null).ConfigureAwait(false);
                        await db.ReadRawAsync("outboxDirectory", $"team/team1/outbox-directory/evict-{i}-{n}").ConfigureAwait(false);
                    }
                    catch (TeamStorageException ex) when (ex.Code is "db-not-open" or "sqlite-busy")
                    {
                    }
                    await Task.Yield();
                }
            })).ToArray();
            var evicts = Enumerable.Range(0, 2).Select(i => Task.Run(async () =>
            {
                for (var n = 0; n < 8; n += 1)
                {
                    await manager.EvictTeamAsync("team1").ConfigureAwait(false);
                    await Task.Delay(5);
                }
            })).ToArray();
            await Task.WhenAll(writers.Concat(evicts)).WaitAsync(TimeSpan.FromSeconds(60));
            var finalDb = await manager.GetOrOpenAsync("team1");
            await finalDb.WriteRawAsync("outboxDirectory", "team/team1/outbox-directory/final", payload, null);
            Assert.NotNull(await finalDb.ReadRawAsync("outboxDirectory", "team/team1/outbox-directory/final"));
        }
        finally
        {
            await host.DisposeAsync();
        }
    }
}
