using System.Diagnostics;
using System.Text.Json;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class D1IntegrationTests
{
    private static readonly string OutDir = Environment.GetEnvironmentVariable("MOSS_D1_OUT_DIR") is { Length: > 0 } dir ? dir : Path.GetTempPath();

    private static void WriteReading(string name, object value)
    {
        try
        {
            Directory.CreateDirectory(OutDir);
            File.WriteAllText(Path.Combine(OutDir, name), JsonSerializer.Serialize(value, new JsonSerializerOptions { WriteIndented = true }));
        }
        catch { /* readings are diagnostic evidence; never fail the test on write */ }
    }

    [Fact]
    public async Task D1_multi_team_2_10_100_isolated_databases_and_readiness()
    {
        var readings = new List<object>();
        foreach (var count in new[] { 2, 10, 100 })
        {
            using var ws = new TestWorkspace();
            var teams = Enumerable.Range(1, count).Select(i => new TeamRegistration { TeamId = "team" + i, WorkspaceRoot = ws.Workspace("ws" + i) }).ToList();
            var cpuBefore = Process.GetCurrentProcess().TotalProcessorTime;
            var sw = Stopwatch.StartNew();
            var host = await HostHandle.StartAsync(ws, teams, configure: o => { o.HealthCheckIntervalMs = 200; }).ConfigureAwait(false);
            try
            {
                await host.WaitReadyAsync(120000).ConfigureAwait(false);
                sw.Stop();
                Assert.Equal(count, host.RegistryProvider.Current.Teams.Count(t => t.Enabled));
                var first = "team1";
                var last = "team" + count;
                var board1 = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(first));
                var boardLast = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(last));
                var created1 = await board1.CreateTaskAsync(new TaskCreateRequest { Title = "Alpha Team", Weight = 2, Kind = "impl", CommandId = $"d1-mt-{count}-a" }).ConfigureAwait(false);
                var createdLast = await boardLast.CreateTaskAsync(new TaskCreateRequest { Title = "Last Team", Weight = 2, Kind = "impl", CommandId = $"d1-mt-{count}-z" }).ConfigureAwait(false);
                var state1 = await board1.GetBoardAsync().ConfigureAwait(false);
                var stateLast = await boardLast.GetBoardAsync().ConfigureAwait(false);
                Assert.Contains(state1.Nodes.Values, n => n.TaskId == created1.TaskId && n.TitleShort == "Alpha Team");
                Assert.DoesNotContain(state1.Nodes.Values, n => n.TitleShort == "Last Team");
                Assert.Contains(stateLast.Nodes.Values, n => n.TaskId == createdLast.TaskId && n.TitleShort == "Last Team");
                Assert.DoesNotContain(stateLast.Nodes.Values, n => n.TitleShort == "Alpha Team");
                // distinct databases per team
                var db1 = await host.Databases.GetOrOpenAsync(first).ConfigureAwait(false);
                var dbLast = await host.Databases.GetOrOpenAsync(last).ConfigureAwait(false);
                Assert.NotEqual(Path.GetFullPath(db1.DbPath), Path.GetFullPath(dbLast.DbPath));
                for (var i = 1; i <= count; i++)
                {
                    var t = "team" + i;
                    var db = await host.Databases.GetOrOpenAsync(t).ConfigureAwait(false);
                    Assert.True(File.Exists(db.DbPath), "missing database for " + t);
                    Assert.Contains(Path.DirectorySeparatorChar + "ws" + i, Path.GetFullPath(db.DbPath));
                }
                using var live = await host.Client.GetAsync("/health/live").ConfigureAwait(false);
                using var ready = await host.Client.GetAsync("/health/ready").ConfigureAwait(false);
                Assert.Equal(200, (int)live.StatusCode);
                Assert.Equal(200, (int)ready.StatusCode);
                var proc = Process.GetCurrentProcess();
                var cpuAfter = Process.GetCurrentProcess().TotalProcessorTime;
                var reading = new { teamCount = count, startupAndReadyMs = sw.ElapsedMilliseconds, cpuMsDuringStartup = Math.Round((cpuAfter - cpuBefore).TotalMilliseconds), workingSetMB = Math.Round(Environment.WorkingSet / 1048576.0, 2), gcHeapMB = Math.Round(GC.GetTotalMemory(false) / 1048576.0, 2), threadPoolThreads = ThreadPool.ThreadCount, isolated = true };
                readings.Add(reading);
                WriteReading($"d1-multiteam-{count}.json", reading);
            }
            finally
            {
                await host.DisposeAsync().ConfigureAwait(false);
            }
        }
        WriteReading("d1-multiteam.json", readings);
    }

    [Fact]
    public async Task D1_cross_grain_concurrent_creates_updates_and_sqlite_busy_recovery()
    {
        using var ws = new TestWorkspace();
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } }, configure: o => { o.BusyTimeoutMs = 300; }).ConfigureAwait(false);
        await using (host)
        {
            await host.WaitReadyAsync().ConfigureAwait(false);
            var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            const int n = 16;
            var results = await Task.WhenAll(Enumerable.Range(0, n).Select(i => board.CreateTaskAsync(new TaskCreateRequest { Title = "Conc " + i, Weight = 2, Kind = "impl", CommandId = "d1-conc-" + i })));
            Assert.Equal(n, results.Select(r => r.TaskId).Distinct().Count());
            var dup = await Task.WhenAll(board.CreateTaskAsync(new TaskCreateRequest { Title = "Dup", Weight = 2, Kind = "impl", CommandId = "d1-dup" }), board.CreateTaskAsync(new TaskCreateRequest { Title = "Dup", Weight = 2, Kind = "impl", CommandId = "d1-dup" }));
            Assert.Equal(dup[0].TaskId, dup[1].TaskId);
            // cross-grain concurrent updates: each task grain independently
            await Task.WhenAll(results.Select((r, i) => host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", r.TaskId)).UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "d1-upd-" + i, TaskId = r.TaskId, Brief = "brief-" + i })));
            for (var i = 0; i < n; i++)
            {
                var task = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", results[i].TaskId)).GetAsync().ConfigureAwait(false);
                Assert.Equal("brief-" + i, task.Brief);
            }
            // SQLite BUSY: external writer holds IMMEDIATE lock; host write must fail closed with sqlite-busy, then recover after release
            var db = await host.Databases.GetOrOpenAsync("team1").ConfigureAwait(false);
            using var lockConn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = db.DbPath, Pooling = false, DefaultTimeout = 2 }.ToString());
            await lockConn.OpenAsync().ConfigureAwait(false);
            await using (var begin = lockConn.CreateCommand())
            {
                begin.CommandText = "BEGIN IMMEDIATE";
                await begin.ExecuteNonQueryAsync().ConfigureAwait(false);
            }
            Exception? busyError = null;
            try
            {
                await board.CreateTaskAsync(new TaskCreateRequest { Title = "Should Fail Busy", Weight = 2, Kind = "impl", CommandId = "d1-busy-1" }).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                busyError = ex;
            }
            Assert.NotNull(busyError);
            var busyText = busyError!.ToString();
            Assert.True(busyText.Contains("sqlite-busy", StringComparison.OrdinalIgnoreCase) || busyText.Contains("SQLITE_BUSY", StringComparison.OrdinalIgnoreCase) || busyText.Contains("busy", StringComparison.OrdinalIgnoreCase), "expected busy failure, got: " + busyText[..Math.Min(800, busyText.Length)]);
            using (var rollback = lockConn.CreateCommand())
            {
                rollback.CommandText = "ROLLBACK";
                await rollback.ExecuteNonQueryAsync().ConfigureAwait(false);
            }
            var recovered = await board.CreateTaskAsync(new TaskCreateRequest { Title = "Recovered After Busy", Weight = 2, Kind = "impl", CommandId = "d1-busy-2" }).ConfigureAwait(false);
            Assert.NotNull(recovered.TaskId);
            var boardAfter = await board.GetBoardAsync().ConfigureAwait(false);
            Assert.Contains(boardAfter.Nodes.Values, x => x.TaskId == recovered.TaskId);
            var busyCount = boardAfter.Nodes.Values.Count(x => x.TitleShort == "Should Fail Busy");
            Assert.Equal(0, busyCount);
            using var ready = await host.Client.GetAsync("/health/ready").ConfigureAwait(false);
            Assert.Equal(200, (int)ready.StatusCode);
        }
    }
}
