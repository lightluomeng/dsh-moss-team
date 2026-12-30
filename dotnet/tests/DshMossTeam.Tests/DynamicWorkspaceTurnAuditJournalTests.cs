using System.Net.Http.Headers;
using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using DshMossTeam.Audit;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class DynamicWorkspaceTurnAuditJournalTests
{
    private const string OwnerToken = "owner-journal-secret-0123456789";
    private static readonly ConcurrentQueue<string> CapturedLogs = new();

    private sealed class CapturingLoggerProvider : ILoggerProvider
    {
        public ILogger CreateLogger(string categoryName) => new CapturingLogger(categoryName);
        public void Dispose() { }
    }

    private sealed class CapturingLogger(string category) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => logLevel >= LogLevel.Warning;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (IsEnabled(logLevel)) CapturedLogs.Enqueue(category + ": " + formatter(state, exception) + (exception is null ? "" : " EX=" + exception.GetType().Name + ":" + exception.Message));
        }
    }

    private static string Captured() => string.Join(" || ", CapturedLogs.ToArray().TakeLast(8));

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, params TeamRegistration[] teams)
    {
        return await HostHandle.StartAsync(ws, teams, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
            services.AddSingleton<ILoggerProvider>(new CapturingLoggerProvider());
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

    private static Task<(int Status, string Body)> CreateTaskAsync(HostHandle host, string teamId, string session, string title, string commandId) =>
        SendAsync(host, Request(HttpMethod.Post, $"/v1/teams/{teamId}/owner-tools/dmt_create", session, new { toolVersion = "1", arguments = new { title, kind = "impl", weight = 2 }, commandId }));

    private static async Task RegisterDynamicAsync(HostHandle host, string teamId, string workspaceRoot, string session)
    {
        var coordinator = host.Services.GetRequiredService<WorkspaceTeamOnboardingCoordinator>();
        await coordinator.OnboardAsync(teamId, workspaceRoot, session, teamId, CancellationToken.None);
    }

    private static void AssertUnder(string root, string candidate)
    {
        var fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        Assert.StartsWith(fullRoot, Path.GetFullPath(candidate), StringComparison.OrdinalIgnoreCase);
    }

    private static TurnAuditSummary Summary(string teamId, string tag)
    {
        const long t0 = 1766500000000L;
        Assert.True(AuditScopeKey.TryCreate(teamId, "leader", "s-journal-" + tag, out var scope, out _));
        var projection = TurnAuditHotProjection.Create(scope!);
        var fact = new ToolCallFact { FactId = "j-" + tag, OccurredAtMs = t0, TeamId = teamId, SessionId = "s-journal-" + tag, ToolCallId = "call-" + tag, ToolName = "dmt_list", Outcome = "ok", Status = "ok" };
        Assert.True(projection.TryAppend("turn-journal-" + tag, "rev-1", "key-" + tag, "hash-" + tag, "hot", new FactBase[] { fact }, Array.Empty<AuditFinding>(), t0).Ok);
        var summary = projection.Seal("turn-journal-" + tag, "rev-1", t0 + 1000);
        summary.WorkspaceId = "workspace/" + tag;
        return summary;
    }

    [Fact]
    public async Task Dynamically_registered_workspace_team_resolves_journal_from_registry_and_tool_call_does_not_return_audit_503()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot });
        await host.WaitReadyAsync();
        var dynamicRoot = ws.Workspace("dynamic-a");
        await RegisterDynamicAsync(host, "ws-dynamic-a", dynamicRoot, "dyn-leader-a");
        await host.WaitReadyAsync();
        Assert.DoesNotContain(host.Options.Teams, team => string.Equals(team.TeamId, "ws-dynamic-a", StringComparison.OrdinalIgnoreCase));
        var journalDir = TurnAuditJournalPaths.TeamDirectory(host.RegistryProvider, "ws-dynamic-a");
        AssertUnder(Path.Combine(dynamicRoot, ".moss-team", "turn-journal"), journalDir);
        Assert.NotEqual(journalDir, TurnAuditJournalPaths.TeamDirectory(host.RegistryProvider, "static-team"));
        var created = await CreateTaskAsync(host, "ws-dynamic-a", "dyn-leader-a", "Dynamic A task", "dyn-create-a");
        Assert.True(created.Status == 200, created.Body + " LOGS=" + Captured());
        Assert.DoesNotContain("audit_sink_failed", created.Body);
        var journalStore = host.Services.GetRequiredService<ITurnAuditJournalStore>();
        var summaryFact = Summary("ws-dynamic-a", "dyn-a");
        var appended = await journalStore.AppendAsync("ws-dynamic-a", summaryFact.ScopeKey, "seal-dyn-a", summaryFact);
        Assert.True(appended.Appended);
        Assert.NotEmpty(Directory.GetFiles(journalDir, "*.jsonl"));
        var summary = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/ws-dynamic-a/owner-tools/dmt_summary", "dyn-leader-a", new { toolVersion = "1", arguments = new { }, commandId = "dyn-summary-a" }));
        Assert.True(summary.Status == 200, summary.Body);
        Assert.DoesNotContain("audit_sink_failed", summary.Body);
    }

    [Fact]
    public async Task Static_team_keeps_registry_journal_path_and_multiple_dynamic_teams_are_isolated_under_concurrency()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        await using var host = await StartAsync(ws, new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot });
        await host.WaitReadyAsync();
        var dynamicRoots = new Dictionary<string, string> { ["ws-dyn-a"] = ws.Workspace("dyn-a"), ["ws-dyn-b"] = ws.Workspace("dyn-b"), ["ws-dyn-c"] = ws.Workspace("dyn-c") };
        await Task.WhenAll(dynamicRoots.Select(pair => Task.Run(() => RegisterDynamicAsync(host, pair.Key, pair.Value, "leader-" + pair.Key))));
        await host.WaitReadyAsync();
        var ensuredDirectories = await Task.WhenAll(Enumerable.Range(0, 24).Select(i => Task.Run(() =>
        {
            var teamId = i % 2 == 0 ? "ws-dyn-a" : "ws-dyn-b";
            return (TeamId: teamId, Directory: TurnAuditJournalPaths.TeamDirectory(host.RegistryProvider, teamId));
        })));
        foreach (var item in ensuredDirectories) AssertUnder(Path.Combine(dynamicRoots[item.TeamId], ".moss-team", "turn-journal"), item.Directory);
        var a = await CreateTaskAsync(host, "ws-dyn-a", "leader-ws-dyn-a", "Only A", "multi-create-a");
        var b = await CreateTaskAsync(host, "ws-dyn-b", "leader-ws-dyn-b", "Only B", "multi-create-b");
        Assert.True(a.Status == 200, a.Body);
        Assert.True(b.Status == 200, b.Body);
        var dirA = TurnAuditJournalPaths.TeamDirectory(host.RegistryProvider, "ws-dyn-a");
        var dirB = TurnAuditJournalPaths.TeamDirectory(host.RegistryProvider, "ws-dyn-b");
        Assert.NotEqual(dirA, dirB);
        var journalStore = host.Services.GetRequiredService<ITurnAuditJournalStore>();
        var summaryA = Summary("ws-dyn-a", "multi-a");
        var summaryB = Summary("ws-dyn-b", "multi-b");
        Assert.True((await journalStore.AppendAsync("ws-dyn-a", summaryA.ScopeKey, "seal-multi-a", summaryA)).Appended);
        Assert.True((await journalStore.AppendAsync("ws-dyn-b", summaryB.ScopeKey, "seal-multi-b", summaryB)).Appended);
        Assert.NotEmpty(Directory.GetFiles(dirA, "*.jsonl"));
        Assert.NotEmpty(Directory.GetFiles(dirB, "*.jsonl"));
        Assert.All(Directory.GetFiles(dirA, "*.jsonl"), file => AssertUnder(dynamicRoots["ws-dyn-a"], file));
        Assert.All(Directory.GetFiles(dirB, "*.jsonl"), file => AssertUnder(dynamicRoots["ws-dyn-b"], file));
        var staticDir = TurnAuditJournalPaths.TeamDirectory(host.RegistryProvider, "static-team");
        AssertUnder(Path.Combine(staticRoot, ".moss-team", "turn-journal"), staticDir);
        Assert.DoesNotContain(host.Options.Teams, team => team.TeamId.StartsWith("ws-dyn-", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task Dynamic_workspace_teams_and_journal_paths_survive_restart_from_registry()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        var dynamicRoot = ws.Workspace("dynamic-restart");
        string expectedDir;
        string expectedFile;
        var first = await StartAsync(ws, new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot });
        try
        {
            await first.WaitReadyAsync();
            await RegisterDynamicAsync(first, "ws-restart", dynamicRoot, "leader-restart");
            await first.WaitReadyAsync();
            expectedDir = TurnAuditJournalPaths.TeamDirectory(first.RegistryProvider, "ws-restart");
            var created = await CreateTaskAsync(first, "ws-restart", "leader-restart", "Persisted task", "restart-create");
            Assert.True(created.Status == 200, created.Body);
            var summaryFact = Summary("ws-restart", "restart");
            var journalStore = first.Services.GetRequiredService<ITurnAuditJournalStore>();
            Assert.True((await journalStore.AppendAsync("ws-restart", summaryFact.ScopeKey, "seal-restart", summaryFact)).Appended);
            expectedFile = Assert.Single(Directory.GetFiles(expectedDir, "*.jsonl"));
        }
        finally { await first.DisposeAsync(); }
        var second = await StartAsync(ws, new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot });
        try
        {
            await second.WaitReadyAsync();
            Assert.True(second.RegistryProvider.Loaded);
            Assert.True(second.RegistryProvider.Current.TryGet("ws-restart", out var loaded));
            Assert.Equal(Path.GetFullPath(dynamicRoot), Path.GetFullPath(loaded!.WorkspaceRoot), ignoreCase: true);
            Assert.DoesNotContain(second.Options.Teams, team => team.TeamId == "ws-restart");
            var restartedDir = TurnAuditJournalPaths.TeamDirectory(second.RegistryProvider, "ws-restart");
            Assert.Equal(expectedDir, restartedDir);
            Assert.True(File.Exists(expectedFile));
            var reopenedStore = second.Services.GetRequiredService<ITurnAuditJournalStore>();
            var replay = await reopenedStore.ReadScopeAsync("ws-restart", Summary("ws-restart", "restart").ScopeKey);
            Assert.Single(replay);
            var summary = await SendAsync(second, Request(HttpMethod.Post, "/v1/teams/ws-restart/owner-tools/dmt_summary", "leader-restart", new { toolVersion = "1", arguments = new { }, commandId = "restart-summary" }));
            Assert.True(summary.Status == 200, summary.Body);
            Assert.DoesNotContain("audit_sink_failed", summary.Body);
            Assert.Contains(Path.GetFileName(expectedFile), Directory.GetFiles(restartedDir, "*.jsonl").Select(Path.GetFileName));
        }
        finally { await second.DisposeAsync(); }
    }

    [Fact]
    public async Task Journal_path_resolution_fails_closed_for_unloaded_missing_unknown_reparse_and_empty_team()
    {
        using var ws = new TestWorkspace();
        var staticRoot = ws.Workspace("static");
        var options = ws.Options(new[] { new TeamRegistration { TeamId = "static-team", WorkspaceRoot = staticRoot } });
        var unloaded = new TeamRegistryProvider(options);
        Assert.Throws<InvalidOperationException>(() => TurnAuditJournalPaths.TeamDirectory(unloaded, "static-team"));
        await unloaded.EnsureLoadedAsync();
        Assert.Throws<InvalidOperationException>(() => TurnAuditJournalPaths.TeamDirectory(unloaded, "unknown-team"));
        Assert.Throws<InvalidOperationException>(() => TurnAuditJournalPaths.TeamDirectory(unloaded, ""));
        var missingRoot = Path.Combine(ws.Root, "missing-workspace");
        unloaded.SetForTests(new TeamRegistry(new[] { new TeamRegistration { TeamId = "missing-team", WorkspaceRoot = missingRoot, DbPath = Path.Combine(ws.Root, "missing-team.sqlite") } }));
        Assert.Throws<InvalidOperationException>(() => TurnAuditJournalPaths.TeamDirectory(unloaded, "missing-team"));
        Assert.Throws<InvalidOperationException>(() => TurnAuditJournalPaths.TeamDirectory((TeamRegistryProvider?)null, "static-team"));
        var realRoot = ws.Workspace("journal-link-root");
        var outside = ws.Workspace("outside");
        Directory.CreateDirectory(Path.Combine(realRoot, ".moss-team"));
        var journalLink = Path.Combine(realRoot, ".moss-team", "turn-journal");
        if (!TryCreateJunction(journalLink, outside)) throw Xunit.Sdk.SkipException.ForSkip("mklink /J unavailable; reparse journal check skipped");
        try
        {
            unloaded.SetForTests(new TeamRegistry(new[] { new TeamRegistration { TeamId = "link-team", WorkspaceRoot = realRoot, DbPath = Path.Combine(ws.Root, "link-team.sqlite") } }));
            var ex = Assert.Throws<InvalidOperationException>(() => TurnAuditJournalPaths.TeamDirectory(unloaded, "link-team"));
            Assert.Contains("reparse", ex.Message, StringComparison.OrdinalIgnoreCase);
        }
        finally { TryDeleteDirectory(journalLink); }
        var alias = Path.Combine(ws.Root, "workspace-alias");
        if (TryCreateJunction(alias, realRoot))
        {
            try
            {
                unloaded.SetForTests(new TeamRegistry(new[] { new TeamRegistration { TeamId = "alias-team", WorkspaceRoot = alias, DbPath = Path.Combine(ws.Root, "alias-team.sqlite") } }));
                var ex = Assert.Throws<InvalidOperationException>(() => TurnAuditJournalPaths.TeamDirectory(unloaded, "alias-team"));
                Assert.Contains("reparse", ex.Message, StringComparison.OrdinalIgnoreCase);
            }
            finally { TryDeleteDirectory(alias); }
        }
    }

    private static bool TryCreateJunction(string link, string target)
    {
        try
        {
            var psi = new System.Diagnostics.ProcessStartInfo("cmd", $"/c mklink /J \"{link}\" \"{target}\"") { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true };
            using var proc = System.Diagnostics.Process.Start(psi);
            if (proc is null) return false;
            proc.WaitForExit(5000);
            return proc.ExitCode == 0 && Directory.Exists(link);
        }
        catch { return false; }
    }

    private static void TryDeleteDirectory(string path)
    {
        try { if (Directory.Exists(path)) Directory.Delete(path); } catch { }
    }

}
