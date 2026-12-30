using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class DebugPerfTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "moss-debug-perf-" + Guid.NewGuid().ToString("N"));
    public void Dispose() { try { if (Directory.Exists(_dir)) Directory.Delete(_dir, true); } catch { } }

    private static async Task<bool> WaitUntilAsync(Func<bool> condition, int timeoutMs = 6000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            if (condition()) return true;
            await Task.Delay(50).ConfigureAwait(false);
        }
        return condition();
    }

    [Fact]
    public async Task Debug_off_creates_no_file_and_records_nothing()
    {
        var options = new DshMossDebugOptions { Enabled = false, Directory = _dir, WindowMs = 1000 };
        var observer = new DebugPerfObserver(options, NullLogger<DebugPerfObserver>.Instance);
        Assert.False(observer.Enabled);
        await observer.StartAsync(CancellationToken.None).ConfigureAwait(false);
        for (var i = 0; i < 20; i++) observer.Record("http", "GET", "ok", 1.5);
        observer.RecordRouteHit("GET /v1/debug/perf");
        await Task.Delay(150).ConfigureAwait(false);
        await observer.StopAsync(CancellationToken.None).ConfigureAwait(false);
        observer.Dispose();
        Assert.Equal(0, observer.RecordedCalls);
        Assert.False(Directory.Exists(_dir) && Directory.EnumerateFiles(_dir, "*", SearchOption.AllDirectories).Any());
        var snapshot = observer.Snapshot();
        Assert.False(snapshot.Enabled);
        Assert.Empty(snapshot.Windows);
        Assert.Equal(0, snapshot.LinesWritten);
    }

    [Fact]
    public async Task Debug_on_emits_moss_perf_v1_lines_with_percentiles_and_resource_sample()
    {
        var options = new DshMossDebugOptions { Enabled = true, Directory = _dir, WindowMs = 1000, MaxWindows = 5, MaxBytesPerFile = 2 * 1024 * 1024, MaxRotatedFiles = 1 };
        var observer = new DebugPerfObserver(options, NullLogger<DebugPerfObserver>.Instance);
        await observer.StartAsync(CancellationToken.None).ConfigureAwait(false);
        for (var i = 1; i <= 10; i++) observer.Record("tool-http", "dmt_list", "ok", i, bytes: 100, rows: i, commandId: "cmd-raw-secret-0001", toolName: "dmt_list");
        observer.Record("http", "GET", "server-error", 50, errors: 1, timeouts: 1, retries: 2, backpressure: 3);
        observer.Record("http", "GET", "server-error", 70, errors: 1);
        var flushed = await WaitUntilAsync(() => observer.Snapshot().LinesWritten >= 3, 5000).ConfigureAwait(false);
        Assert.True(flushed, "debug on must flush NDJSON lines after a window");
        await observer.StopAsync(CancellationToken.None).ConfigureAwait(false);
        observer.Dispose();
        var file = Path.Combine(_dir, "perf-debug.jsonl");
        Assert.True(File.Exists(file));
        var raw = await File.ReadAllTextAsync(file).ConfigureAwait(false);
        var lines = raw.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.NotEmpty(lines);
        foreach (var line in lines)
        {
            Assert.True(Encoding.UTF8.GetByteCount(line) <= 4096);
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            Assert.Equal("moss.perf@1", root.GetProperty("schema").GetString());
            foreach (var field in new[] { "module", "atMs", "windowMs", "op", "outcome", "count", "errors", "timeout", "retries", "queueDepth", "p50Ms", "p95Ms", "p99Ms", "maxMs", "sampleCount", "bytes", "rows", "backpressure" })
                Assert.True(root.TryGetProperty(field, out _), "missing field " + field);
            Assert.DoesNotContain("cmd-raw-secret-0001", line);
            Assert.DoesNotContain("owner-secret", line);
            Assert.DoesNotContain("C:\\\\", line);
        }
        var tool = lines.Select(l => JsonDocument.Parse(l).RootElement).First(r => r.GetProperty("module").GetString() == "tool-http");
        Assert.Equal("dmt_list", tool.GetProperty("op").GetString());
        Assert.Equal(10, tool.GetProperty("count").GetInt64());
        Assert.Equal(10, tool.GetProperty("sampleCount").GetInt64());
        Assert.Equal(10, tool.GetProperty("maxMs").GetDouble());
        Assert.False(tool.TryGetProperty("p50Ms", out var p50) && p50.ValueKind == JsonValueKind.Null);
        Assert.Equal(5, tool.GetProperty("p50Ms").GetDouble(), 1);
        Assert.Equal(10, tool.GetProperty("p99Ms").GetDouble());
        Assert.Equal(DebugPerfObserver.HashId("cmd-raw-secret-0001"), tool.GetProperty("commandId").GetString());
        var err = lines.Select(l => JsonDocument.Parse(l).RootElement).First(r => r.GetProperty("module").GetString() == "http");
        Assert.Equal(2, err.GetProperty("count").GetInt64());
        Assert.Equal(2, err.GetProperty("errors").GetInt64());
        Assert.Equal(1, err.GetProperty("timeout").GetInt64());
        Assert.Equal(2, err.GetProperty("retries").GetInt64());
        Assert.Equal(3, err.GetProperty("backpressure").GetInt64());
        Assert.Equal(JsonValueKind.Null, err.GetProperty("p95Ms").ValueKind);
        Assert.Equal("insufficient-samples", err.GetProperty("percentilesReason").GetString());
        var resource = lines.Select(l => JsonDocument.Parse(l).RootElement).First(r => r.GetProperty("module").GetString() == "resource");
        Assert.True(resource.GetProperty("memory").GetProperty("workingSetBytes").GetInt64() > 0);
        Assert.Equal(JsonValueKind.Number, resource.GetProperty("memory").GetProperty("cpuPercent").ValueKind);
        Assert.True(resource.GetProperty("memory").GetProperty("cpuPercent").GetDouble() >= 0);
        Assert.True(resource.GetProperty("memory").GetProperty("cpuProcessorTimeMs").GetDouble() > 0);
        Assert.True(resource.GetProperty("memory").GetProperty("cpuIntervalMs").GetInt64() > 0);
        Assert.Equal(Environment.ProcessorCount, resource.GetProperty("memory").GetProperty("cpuCores").GetInt32());
        Assert.True(resource.GetProperty("memory").GetProperty("gcHeapBytes").GetInt64() > 0);
    }

    [Fact]
    public async Task Debug_on_rotates_bounded_file_and_ring_windows()
    {
        var options = new DshMossDebugOptions { Enabled = true, Directory = _dir, WindowMs = 1000, MaxWindows = 2, MaxBytesPerFile = 1400, MaxRotatedFiles = 1 };
        var observer = new DebugPerfObserver(options, NullLogger<DebugPerfObserver>.Instance);
        await observer.StartAsync(CancellationToken.None).ConfigureAwait(false);
        for (var round = 0; round < 6; round++)
        {
            for (var i = 0; i < 14; i++) observer.Record("http", "route-" + round + "-" + i, "ok", 1, bytes: 10);
            await Task.Delay(220).ConfigureAwait(false);
        }
        var rotated = await WaitUntilAsync(() => File.Exists(Path.Combine(_dir, "perf-debug.jsonl.1")), 8000).ConfigureAwait(false);
        Assert.True(rotated, "expected rotation to perf-debug.jsonl.1");
        await observer.StopAsync(CancellationToken.None).ConfigureAwait(false);
        var snap = observer.Snapshot();
        observer.Dispose();
        Assert.True(snap.Rotations >= 1);
        Assert.True(snap.Windows.Count <= 2);
        var files = Directory.GetFiles(_dir, "perf-debug.jsonl*");
        Assert.True(files.Length <= 2, "only current + .1 are retained, got " + files.Length);
        Assert.All(files, f => Assert.True(new FileInfo(f).Length <= 1400 + 5000, "rotated file bounded: " + new FileInfo(f).Length));
    }

    [Fact]
    public async Task Debug_on_write_failure_degrades_without_throwing()
    {
        Directory.CreateDirectory(_dir);
        var blocker = Path.Combine(_dir, "not-a-directory");
        await File.WriteAllTextAsync(blocker, "x").ConfigureAwait(false);
        var options = new DshMossDebugOptions { Enabled = true, Directory = Path.Combine(blocker, "logs"), WindowMs = 1000, MaxRotatedFiles = 1 };
        var observer = new DebugPerfObserver(options, NullLogger<DebugPerfObserver>.Instance);
        await observer.StartAsync(CancellationToken.None).ConfigureAwait(false);
        observer.Record("http", "GET", "ok", 1);
        var failed = await WaitUntilAsync(() => observer.Snapshot().WriteErrors > 0 && observer.Snapshot().DroppedLines > 0, 5000).ConfigureAwait(false);
        Assert.True(failed, "write failure should increment writeErrors/droppedLines");
        await observer.StopAsync(CancellationToken.None).ConfigureAwait(false);
        observer.Dispose();
        Assert.True(observer.Snapshot().DroppedLines > 0);
    }

    private static async Task<(HostHandle Host, string AdminToken)> StartHostAsync(TestWorkspace ws, bool enabled, string dir, Action<DshMossDebugOptions>? configureDebug = null)
    {
        const string admin = "admin-debug-perf-0123456789";
        var hooks = new HooksOptions { PanelToken = "panel-d", AdminToken = admin, AdapterToken = "adapter-d" };
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } }, configure: o => { o.DebugPerf.Enabled = enabled; o.DebugPerf.Directory = dir; configureDebug?.Invoke(o.DebugPerf); }, configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddDshMossTeamToolFacade();
        }).ConfigureAwait(false);
        return (host, admin);
    }

    private static HttpRequestMessage Get(string url, string? admin = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, url);
        if (admin is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", admin);
        return req;
    }

    [Fact]
    public async Task Debug_routes_require_admin_or_owner_and_debug_on_and_old_paths_do_not_exist()
    {
        using var ws = new TestWorkspace();
        var dir = Path.Combine(ws.Root, "debug-logs");
        var (host, admin) = await StartHostAsync(ws, enabled: false, dir).ConfigureAwait(false);
        await using (host)
        {
            await host.WaitReadyAsync().ConfigureAwait(false);
            Assert.False(host.Services.GetRequiredService<DebugPerfObserver>().Enabled);
            using (var unauth = await host.Client.SendAsync(Get("/v1/debug/perf")).ConfigureAwait(false)) Assert.Equal(401, (int)unauth.StatusCode);
            using (var offPerf = await host.Client.SendAsync(Get("/v1/debug/perf")).ConfigureAwait(false)) { }
            var off = await Send(host, Get("/v1/debug/perf", admin)).ConfigureAwait(false);
            Assert.Equal(200, off.Status);
            Assert.Equal(JsonValueKind.False, JsonDocument.Parse(off.Body).RootElement.GetProperty("enabled").ValueKind);
            var offRoutes = await Send(host, Get("/v1/debug/routes", admin)).ConfigureAwait(false);
            Assert.Equal(404, offRoutes.Status);
            Assert.Contains("debug_disabled", offRoutes.Body);
            foreach (var oldPath in new[] { "/moss-team/debug/perf", "/moss-team/sense/routes", "/moss-team/debug/routes" })
            {
                using var resp = await host.Client.GetAsync(oldPath).ConfigureAwait(false);
                Assert.Equal(404, (int)resp.StatusCode);
            }
            Assert.False(Directory.Exists(dir) && Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories).Any());
        }
        var dirOn = Path.Combine(ws.Root, "debug-logs-on");
        var (hostOn, adminOn) = await StartHostAsync(ws, enabled: true, dirOn, d => { d.WindowMs = 1000; d.MaxWindows = 5; d.MaxRotatedFiles = 1; }).ConfigureAwait(false);
        await using (hostOn)
        {
            await hostOn.WaitReadyAsync().ConfigureAwait(false);
            for (var i = 0; i < 3; i++) { using var live = await hostOn.Client.GetAsync("/health/live").ConfigureAwait(false); Assert.Equal(200, (int)live.StatusCode); }
            var perf = await Send(hostOn, Get("/v1/debug/perf?limit=2&offset=0", adminOn)).ConfigureAwait(false);
            Assert.Equal(200, perf.Status);
            using (var doc = JsonDocument.Parse(perf.Body))
            {
                var root = doc.RootElement;
                Assert.True(root.GetProperty("enabled").GetBoolean());
                Assert.Equal("moss.perf@1", root.GetProperty("schema").GetString());
                Assert.Equal(1000, root.GetProperty("windowMs").GetInt32());
                Assert.True(root.GetProperty("recordedCalls").GetInt64() > 0);
                var windows = root.GetProperty("windows");
                Assert.True(windows.GetProperty("limit").GetInt32() == 2);
                Assert.Equal(JsonValueKind.Array, windows.GetProperty("items").ValueKind);
                Assert.False(perf.Body.Contains("admin-debug-perf-0123456789"));
            }
            var routes = await Send(hostOn, Get("/v1/debug/routes", adminOn)).ConfigureAwait(false);
            Assert.Equal(200, routes.Status);
            using (var doc = JsonDocument.Parse(routes.Body))
            {
                Assert.True(doc.RootElement.GetProperty("enabled").GetBoolean());
                var list = doc.RootElement.GetProperty("routes").EnumerateArray().Select(r => r.GetProperty("route").GetString()).ToList();
                Assert.Contains("/v1/debug/perf", list);
                Assert.Contains("/v1/debug/routes", list);
                Assert.Contains("/v1/teams/{teamId}/owner-tools/{toolName}", list);
                Assert.DoesNotContain("/moss-team/debug/perf", list);
                var perfRoute = doc.RootElement.GetProperty("routes").EnumerateArray().First(r => r.GetProperty("route").GetString() == "/v1/debug/perf");
                Assert.True(perfRoute.GetProperty("hits").GetInt64() >= 1);
            }
            var hostDiag = await Send(hostOn, Get("/v1/debug/host", adminOn)).ConfigureAwait(false);
            Assert.Equal(200, hostDiag.Status);
            using (var doc = JsonDocument.Parse(hostDiag.Body)) { Assert.True(doc.RootElement.GetProperty("pid").GetInt32() > 0); Assert.True(doc.RootElement.GetProperty("workingSetBytes").GetInt64() > 0); }
            var timing = await Send(hostOn, Get("/v1/debug/tool-timing", adminOn)).ConfigureAwait(false);
            Assert.Equal(200, timing.Status);
            using (var doc = JsonDocument.Parse(timing.Body)) { Assert.True(doc.RootElement.GetProperty("enabled").GetBoolean()); Assert.Equal(JsonValueKind.Array, doc.RootElement.GetProperty("rows").ValueKind); }
            var unsupported = await Send(hostOn, Get("/v1/debug/workflow", adminOn)).ConfigureAwait(false);
            Assert.Equal(200, unsupported.Status);
            Assert.Contains("\"supported\":false", unsupported.Body);
            using var put = await hostOn.Client.SendAsync(new HttpRequestMessage(HttpMethod.Put, "/v1/debug/workflow") { Content = new StringContent("{}", Encoding.UTF8, "application/json"), Headers = { Authorization = new AuthenticationHeaderValue("Bearer", adminOn) } }).ConfigureAwait(false);
            Assert.Equal(501, (int)put.StatusCode);
        }
    }

    [Fact]
    public async Task Debug_on_instruments_longpoll_and_exposes_real_schedule_rules_audit()
    {
        using var ws = new TestWorkspace();
        var dir = Path.Combine(ws.Root, "debug-logs-mod");
        const string admin = "admin-debug-perf-0123456789";
        const string panel = "panel-d";
        var hooks = new HooksOptions { PanelToken = panel, AdminToken = admin, AdapterToken = "adapter-d" };
        var host = await HostHandle.StartFromOptionsAsync(ws.Options(new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } }, o => { o.DebugPerf.Enabled = true; o.DebugPerf.Directory = dir; o.DebugPerf.WindowMs = 1000; o.DebugPerf.MaxWindows = 10; }), configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddDshMossTeamToolFacade();
        }).ConfigureAwait(false);
        await using (host)
        {
            await host.WaitReadyAsync().ConfigureAwait(false);
            var feed = host.Grains.GetGrain<DshMossTeam.Platform.ITeamEventFeedGrain>("team/team1/events-feed");
            var status = await feed.GetStatusAsync().ConfigureAwait(false);
            var missing = new HttpRequestMessage(HttpMethod.Get, "/v1/teams/team1/events/long-poll?sinceRev=0&waitMs=0");
            missing.Headers.Authorization = new AuthenticationHeaderValue("Bearer", panel);
            var r1 = await Send(host, missing).ConfigureAwait(false);
            Assert.Equal(200, r1.Status);
            var live = new HttpRequestMessage(HttpMethod.Get, $"/v1/teams/team1/events/long-poll?sinceRev={status.FeedSeq}&incarnation={status.Incarnation}&waitMs=0&limit=16");
            live.Headers.Authorization = new AuthenticationHeaderValue("Bearer", panel);
            var r2 = await Send(host, live).ConfigureAwait(false);
            Assert.Equal(200, r2.Status);
            var timerReq = new HttpRequestMessage(HttpMethod.Get, "/v1/debug/schedule/timers?teamId=team1&limit=10");
            timerReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", admin);
            var timers = await Send(host, timerReq).ConfigureAwait(false);
            Assert.Equal(200, timers.Status);
            Assert.Contains("\"supported\":true", timers.Body);
            Assert.Contains("\"jobsTotal\"", timers.Body);
            var rulesReq = new HttpRequestMessage(HttpMethod.Get, "/v1/debug/rules?teamId=team1");
            rulesReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", admin);
            var rules = await Send(host, rulesReq).ConfigureAwait(false);
            Assert.Equal(200, rules.Status);
            Assert.Contains("\"supported\":true", rules.Body);
            Assert.Contains("\"ruleStateEntries\"", rules.Body);
            var auditReq = new HttpRequestMessage(HttpMethod.Get, "/v1/debug/audit?teamId=team1&limit=5");
            auditReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", admin);
            var audit = await Send(host, auditReq).ConfigureAwait(false);
            Assert.Equal(200, audit.Status);
            Assert.Contains("\"allowed\":true", audit.Body);
            Assert.Contains("\"items\"", audit.Body);
            using (var ready = await host.Client.GetAsync("/health/ready").ConfigureAwait(false)) Assert.Equal(200, (int)ready.StatusCode);
            var missingTeam = new HttpRequestMessage(HttpMethod.Get, "/v1/debug/rules");
            missingTeam.Headers.Authorization = new AuthenticationHeaderValue("Bearer", admin);
            var bad = await Send(host, missingTeam).ConfigureAwait(false);
            Assert.Equal(400, bad.Status);
            // wait for at least one window flush, then assert longpoll entries appear with moss.perf@1 fields
            var observer = host.Services.GetRequiredService<DebugPerfObserver>();
            var sawLongPoll = await WaitUntilAsync(() =>
            {
                var snap = observer.Snapshot();
                return snap.Windows.Any(w => w.Entries.Any(e => e.Module == "longpoll"));
            }, 5000).ConfigureAwait(false);
            Assert.True(sawLongPoll, "longpoll instrumentation should reach observer windows");
            try { await feed.IngestBatchAsync(new DshMossTeam.Platform.TeamEventIngestRequest { BatchId = "perf-probe-batch", Entries = new List<DshMossTeam.Platform.OutboxEnvelope>() }).ConfigureAwait(false); } catch { /* rejection still records a real outcome */ }
            var sawGrainWait = await WaitUntilAsync(() => observer.Snapshot().Windows.Any(w => w.Entries.Any(e => e.Module == "longpoll" && e.Op == "grain-wait")), 5000).ConfigureAwait(false);
            Assert.True(sawGrainWait, "grain-level longpoll wait should be observed");
            var sawAppend = await WaitUntilAsync(() => observer.Snapshot().Windows.Any(w => w.Entries.Any(e => e.Module == "segment" && e.Op == "feed-append")), 5000).ConfigureAwait(false);
            Assert.True(sawAppend, "TeamEventFeedGrain ingest should be observed as segment/feed-append");
            var snap = host.Services.GetRequiredService<DebugPerfObserver>().Snapshot();
            var ops = snap.Windows.SelectMany(w => w.Entries).Where(e => e.Module == "longpoll").Select(e => e.Op + ":" + e.Outcome).ToList();
            Assert.Contains("snapshot-required:ok", ops);
            Assert.Contains(ops, x => x.StartsWith("wait:", StringComparison.Ordinal));
            Assert.Contains(snap.Windows.SelectMany(w => w.Entries), e => e.Module == "http" && e.Op == "health/ready" && e.Outcome == "ready" && e.Count >= 1);
        }
    }

    [Fact]
    public async Task Debug_on_records_real_sqlite_and_grain_storage_ops_while_off_installs_no_sink()
    {
        using var wsOff = new TestWorkspace();
        var dirOff = Path.Combine(wsOff.Root, "debug-logs-off");
        var (hostOff, _) = await StartHostAsync(wsOff, enabled: false, dirOff).ConfigureAwait(false);
        await using (hostOff)
        {
            await hostOff.WaitReadyAsync().ConfigureAwait(false);
            Assert.Null(hostOff.Options.DebugSink);
            Assert.False(Directory.Exists(dirOff) && Directory.EnumerateFileSystemEntries(dirOff).Any());
        }
        using var ws = new TestWorkspace();
        var dir = Path.Combine(ws.Root, "debug-logs-store");
        var (host, _) = await StartHostAsync(ws, enabled: true, dir, d => { d.WindowMs = 1000; d.MaxWindows = 5; d.MaxRotatedFiles = 1; }).ConfigureAwait(false);
        await using (host)
        {
            await host.WaitReadyAsync().ConfigureAwait(false);
            Assert.NotNull(host.Options.DebugSink);
            var commands = host.Services.GetRequiredService<TeamCommandService>();
            for (var i = 0; i < 3; i++)
                await commands.EnsureInitializedAsync("team1", "team1").ConfigureAwait(false);
            var db = await host.Databases.GetOrOpenAsync("team1").ConfigureAwait(false);
            _ = await db.ReadRawAsync("grainstate", "team/team1/probe-missing").ConfigureAwait(false);
            var observer = host.Services.GetRequiredService<DebugPerfObserver>();
            var sawSqlite = await WaitUntilAsync(() => observer.Snapshot().Windows.Any(w => w.Entries.Any(e => e.Module == "sqlite")), 8000).ConfigureAwait(false);
            var sawGrain = await WaitUntilAsync(() => observer.Snapshot().Windows.Any(w => w.Entries.Any(e => e.Module == "grain")), 8000).ConfigureAwait(false);
            Assert.True(sawSqlite, "sqlite read/write instrumentation should reach observer windows");
            Assert.True(sawGrain, "grain state storage instrumentation should reach observer windows");
            var entries = observer.Snapshot().Windows.SelectMany(w => w.Entries).ToList();
            var sqliteOps = entries.Where(e => e.Module == "sqlite").Select(e => e.Op + ":" + e.Outcome).Distinct().ToList();
            Assert.Contains("write:ok", sqliteOps);
            Assert.Contains(sqliteOps, x => x.StartsWith("read:", StringComparison.Ordinal));
            Assert.True(entries.Where(e => e.Module == "sqlite" && e.Op == "write").Sum(e => e.Bytes) > 0, "sqlite write bytes recorded");
            var grainOps = entries.Where(e => e.Module == "grain").Select(e => e.Op + ":" + e.Outcome).Distinct().ToList();
            Assert.Contains(grainOps, x => x.StartsWith("state-read:", StringComparison.Ordinal));
            Assert.Contains("state-write:ok", grainOps);
            Assert.True(entries.Where(e => e.Module == "grain").Sum(e => e.Count) > 0);
            // no raw state keys / sql / payload text in observer entries
            var allText = string.Join("\n", entries.Select(e => e.Op + "|" + e.Outcome + "|" + (e.ToolName ?? "") + "|" + (e.CommandId ?? "") + "|" + (e.CorrelationId ?? "")));
            Assert.DoesNotContain("grain_state", allText);
            Assert.DoesNotContain("SELECT", allText, StringComparison.OrdinalIgnoreCase);
        }
    }

    [Fact]
    public async Task Debug_routes_expose_real_patrol_behavior_audit_summary_sessions_refs_archive()
    {
        using var ws = new TestWorkspace();
        var dir = Path.Combine(ws.Root, "debug-logs-more");
        const string admin = "admin-debug-perf-0123456789";
        var (host, adminToken) = await StartHostAsync(ws, enabled: true, dir, d => { d.WindowMs = 1000; d.MaxWindows = 5; }).ConfigureAwait(false);
        await using (host)
        {
            await host.WaitReadyAsync().ConfigureAwait(false);
            var commands = host.Services.GetRequiredService<TeamCommandService>();
            var team = await commands.EnsureInitializedAsync("team1", "team1").ConfigureAwait(false);
            await commands.BindLeaderAsync("team1", "owner-session-1").ConfigureAwait(false);
            var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            var created = await board.CreateTaskAsync(new TaskCreateRequest { Title = "Archived Probe", Weight = 2, Kind = "impl", CommandId = "probe-create-1" }).ConfigureAwait(false);
            var taskGrain = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", created.TaskId));
            var task = await taskGrain.GetAsync().ConfigureAwait(false);
            task.Refs = new List<string> { "tasks/probe/report.md", "tasks/probe/" };
            await taskGrain.UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "probe-update-1", TaskId = created.TaskId, Refs = task.Refs }).ConfigureAwait(false);
            foreach (var path in new[] { "/v1/debug/patrol?teamId=team1", "/v1/debug/behavior?teamId=team1", "/v1/debug/audit/turns?teamId=team1", "/v1/debug/sessions?teamId=team1", "/v1/debug/refs?teamId=team1", "/v1/debug/archive?teamId=team1", "/v1/debug/attachments?teamId=team1" })
            {
                var req = new HttpRequestMessage(HttpMethod.Get, path);
                req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", adminToken);
                var res = await Send(host, req).ConfigureAwait(false);
                Assert.True(res.Status == 200, path + " -> " + res.Status + " " + res.Body);
                Assert.Contains("\"supported\":true", res.Body);
            }
            var refsReq = new HttpRequestMessage(HttpMethod.Get, "/v1/debug/refs?teamId=team1");
            refsReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", adminToken);
            var refsBody = (await Send(host, refsReq).ConfigureAwait(false)).Body;
            Assert.Contains("\"rawPathsIncluded\":false", refsBody);
            Assert.DoesNotContain("tasks/probe", refsBody);
            Assert.Contains("\"tasksScanned\":1", refsBody);
            var sessionsReq = new HttpRequestMessage(HttpMethod.Get, "/v1/debug/sessions?teamId=team1");
            sessionsReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", adminToken);
            var sessionsBody = (await Send(host, sessionsReq).ConfigureAwait(false)).Body;
            Assert.DoesNotContain("owner-session-1", sessionsBody);
            Assert.Contains("\"leaderBound\":true", sessionsBody);
            var archiveReq = new HttpRequestMessage(HttpMethod.Get, "/v1/debug/archive?teamId=team1");
            archiveReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", adminToken);
            var archiveBody = (await Send(host, archiveReq).ConfigureAwait(false)).Body;
            Assert.Contains("\"archivedCount\":0", archiveBody);
            Assert.Contains("\"totalNodes\":", archiveBody);
            foreach (var path in new[] { "/v1/debug/patrol?teamId=bad%2Fteam", "/v1/debug/archive" })
            {
                var bad = new HttpRequestMessage(HttpMethod.Get, path);
                bad.Headers.Authorization = new AuthenticationHeaderValue("Bearer", adminToken);
                var badRes = await Send(host, bad).ConfigureAwait(false);
                Assert.Equal(400, badRes.Status);
            }
        }
    }

    [Fact]
    public async Task Debug_overhead_measurement_off_vs_on()
    {
        static async Task<(double P50, double P95, double Avg)> MeasureAsync(HostHandle host, int count)
        {
            var warmed = 0;
            for (var i = 0; i < 10; i++) { using var w = await host.Client.GetAsync("/health/live").ConfigureAwait(false); warmed += (int)w.StatusCode == 200 ? 1 : 0; }
            var samples = new List<double>(count);
            for (var i = 0; i < count; i++)
            {
                var sw = System.Diagnostics.Stopwatch.GetTimestamp();
                using var resp = await host.Client.GetAsync("/health/live").ConfigureAwait(false);
                Assert.Equal(200, (int)resp.StatusCode);
                samples.Add(System.Diagnostics.Stopwatch.GetElapsedTime(sw).TotalMilliseconds);
            }
            samples.Sort();
            return (samples[samples.Count / 2], samples[(int)Math.Floor(samples.Count * 0.95)], samples.Average());
        }
        using var ws = new TestWorkspace();
        var before = GC.GetTotalMemory(true);
        var (offHost, _) = await StartHostAsync(ws, enabled: false, Path.Combine(ws.Root, "overhead-off")).ConfigureAwait(false);
        double offP50, offP95, offAvg;
        await using (offHost)
        {
            await offHost.WaitReadyAsync().ConfigureAwait(false);
            var r = await MeasureAsync(offHost, 120).ConfigureAwait(false);
            (offP50, offP95, offAvg) = r;
        }
        var baseMem = GC.GetTotalMemory(true);
        var (onHost, _) = await StartHostAsync(ws, enabled: true, Path.Combine(ws.Root, "overhead-on"), d => { d.WindowMs = 1000; d.MaxWindows = 20; d.MaxRotatedFiles = 1; }).ConfigureAwait(false);
        double onP50, onP95, onAvg;
        await using (onHost)
        {
            await onHost.WaitReadyAsync().ConfigureAwait(false);
            var r = await MeasureAsync(onHost, 120).ConfigureAwait(false);
            (onP50, onP95, onAvg) = r;
            await Task.Delay(1200).ConfigureAwait(false);
        }
        var onDelta = GC.GetTotalMemory(true) - baseMem;
        var detail = $"debug-off: p50={offP50:0.###}ms p95={offP95:0.###}ms avg={offAvg:0.###}ms; debug-on: p50={onP50:0.###}ms p95={onP95:0.###}ms avg={onAvg:0.###}ms; latency-ratio(p50)={(offP50 > 0 ? onP50 / offP50 : 0):0.##}; on-gc-heap-delta={onDelta / 1024.0 / 1024.0:0.##}MiB; baseline-heap={(before / 1024.0 / 1024.0):0.##}MiB";
        System.IO.File.WriteAllText(Path.Combine(Path.GetTempPath(), "moss-debug-perf-overhead.txt"), detail);
        Assert.True(offP50 > 0 && onP50 > 0, detail);
        Assert.True(onP50 <= Math.Max(offP50 * 5, offP50 + 5), detail);
        Assert.True(Math.Abs(onDelta) <= 64L * 1024 * 1024, detail);
    }

    private static async Task<(int Status, string Body)> Send(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req).ConfigureAwait(false);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync().ConfigureAwait(false));
    }
}
