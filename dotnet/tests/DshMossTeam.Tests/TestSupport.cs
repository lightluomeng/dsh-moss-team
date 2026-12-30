using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text.Json;
using DshMossTeam.Audit;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Orleans.Hosting;

[assembly: Xunit.CollectionBehavior(DisableTestParallelization = true)]

namespace DshMossTeam.Tests;

public sealed class TestWorkspace : IDisposable
{
    public string Root { get; }
    public string RegistryPath { get; }
    public string BackupDirectory { get; }
    public TestWorkspace()
    {
        Root = Path.Combine(Path.GetTempPath(), "dsh-moss-team-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Root);
        RegistryPath = Path.Combine(Root, "registry", "teams.json");
        BackupDirectory = Path.Combine(Root, "backups");
    }
    public string Workspace(string name = "ws")
    {
        var dir = Path.Combine(Root, name);
        Directory.CreateDirectory(dir);
        return dir;
    }
    public DshMossTeamOptions Options(IEnumerable<TeamRegistration>? teams = null, Action<DshMossTeamOptions>? configure = null)
    {
        var options = new DshMossTeamOptions
        {
            ServiceInstanceId = Guid.NewGuid().ToString("N"),
            Port = 0,
            SiloPort = FreePort(),
            GatewayPort = FreePort(),
            ServiceId = "dsh-moss-team-tests",
            ClusterId = "dsh-moss-team-tests-" + Guid.NewGuid().ToString("N"),
            RegistryPath = RegistryPath,
            BackupDirectory = BackupDirectory,
            HealthCheckIntervalMs = 100,
            StartupRetryDelayMs = 100,
            BusyTimeoutMs = 500,
            MaxReadConnectionsPerTeam = 2,
            IntakeDrainTimeoutMs = 500,
            ShutdownGraceSeconds = 10,
            AuditSpoolDirectory = Path.Combine(Root, "audit-spool"),
            Teams = teams?.Select(t => new TeamRegistration { TeamId = t.TeamId, WorkspaceRoot = t.WorkspaceRoot, DbPath = t.DbPath, DbPathResolved = t.DbPathResolved, Enabled = t.Enabled }).ToList() ?? new(),
        };
        configure?.Invoke(options);
        return options;
    }
    public static int FreePort()
    {
        var listener = new TcpListener(System.Net.IPAddress.Loopback, 0);
        listener.Start();
        var port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }
    public static async Task WaitUntilAsync(Func<Task<bool>> condition, int timeoutMs = 20000, int intervalMs = 100)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        Exception? last = null;
        while (DateTime.UtcNow < deadline)
        {
            try { if (await condition().ConfigureAwait(false)) return; }
            catch (Exception ex) { last = ex; }
            await Task.Delay(intervalMs).ConfigureAwait(false);
        }
        throw new TimeoutException("condition not met in time" + (last is null ? "" : ": " + last.Message));
    }
    public void Dispose()
    {
        try { if (Directory.Exists(Root)) Directory.Delete(Root, recursive: true); } catch { }
    }
}

public sealed class HostHandle : IAsyncDisposable
{
    public WebApplication App { get; }
    public HttpClient Client { get; }
    public DshMossTeamOptions Options { get; }
    public string BaseUrl { get; }
    public IServiceProvider Services => App.Services;
    public IGrainFactory Grains => App.Services.GetRequiredService<IGrainFactory>();
    public TeamRegistryProvider RegistryProvider => App.Services.GetRequiredService<TeamRegistryProvider>();
    public TeamCommandService Commands => App.Services.GetRequiredService<TeamCommandService>();
    public AuthoritySnapshotCache AuthorityCache => App.Services.GetRequiredService<AuthoritySnapshotCache>();
    public TeamDatabaseManager Databases => App.Services.GetRequiredService<TeamDatabaseManager>();
    public ReadinessState Readiness => App.Services.GetRequiredService<ReadinessState>();
    public IAuditGrainStore AuditStore => App.Services.GetRequiredService<IAuditGrainStore>();
    public AuditLedger AuditLedger => App.Services.GetRequiredService<AuditLedger>();
    public AuditSpool AuditSpool => App.Services.GetRequiredService<AuditSpool>();
    public IAuditSpoolBackend AuditSpoolBackend => App.Services.GetRequiredService<IAuditSpoolBackend>();
    public IAuditClock AuditClock => App.Services.GetRequiredService<IAuditClock>();

    private HostHandle(WebApplication app, HttpClient client, DshMossTeamOptions options, string baseUrl)
    {
        App = app; Client = client; Options = options; BaseUrl = baseUrl;
    }
    private bool _stopped;

    public static async Task<HostHandle> StartAsync(TestWorkspace workspace, IEnumerable<TeamRegistration>? teams, Action<DshMossTeamOptions>? configure = null, Action<ISiloBuilder>? configureSilo = null, Action<WebApplication>? configureApp = null, Action<IServiceCollection>? configureServices = null)
    {
        var options = workspace.Options(teams, configure);
        return await StartFromOptionsAsync(options, configureSilo, configureApp, configureServices).ConfigureAwait(false);
    }

    public static async Task<HostHandle> StartFromOptionsAsync(DshMossTeamOptions options, Action<ISiloBuilder>? configureSilo = null, Action<WebApplication>? configureApp = null, Action<IServiceCollection>? configureServices = null)
    {
        var app = HostApp.Build(options, configureSilo, configureServices, configureApp);
        return await StartApplicationAsync(app, options).ConfigureAwait(false);
    }

    public static async Task<HostHandle> StartWithConfigAsync(TestWorkspace workspace, IEnumerable<TeamRegistration>? teams, Action<WebApplicationBuilder> configureBuilder, Action<DshMossTeamOptions>? configure = null, Action<IServiceCollection>? configureServices = null)
    {
        var options = workspace.Options(teams, configure);
        var builder = WebApplication.CreateBuilder();
        configureBuilder(builder);
        var app = HostApp.Build(builder, options, null, configureServices);
        return await StartApplicationAsync(app, options).ConfigureAwait(false);
    }

    private static async Task<HostHandle> StartApplicationAsync(WebApplication app, DshMossTeamOptions options)
    {
        await app.StartAsync().ConfigureAwait(false);
        var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()?.Addresses;
        var baseUrl = addresses?.FirstOrDefault() ?? throw new InvalidOperationException("Kestrel address not found");
        var client = new HttpClient { BaseAddress = new Uri(baseUrl), Timeout = TimeSpan.FromSeconds(10) };
        return new HostHandle(app, client, options, baseUrl);
    }

    public async Task WaitReadyAsync(int timeoutMs = 20000)
    {
        await TestWorkspace.WaitUntilAsync(async () =>
        {
            using var response = await Client.GetAsync("/health/ready").ConfigureAwait(false);
            return response.StatusCode == System.Net.HttpStatusCode.OK;
        }, timeoutMs).ConfigureAwait(false);
    }

    public async Task<(int Status, string Body)> GetHealthAsync(string path)
    {
        using var response = await Client.GetAsync(path).ConfigureAwait(false);
        return ((int)response.StatusCode, await response.Content.ReadAsStringAsync().ConfigureAwait(false));
    }

    public async Task StopAsync()
    {
        if (_stopped) return;
        _stopped = true;
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        await App.StopAsync(cts.Token).ConfigureAwait(false);
        await App.DisposeAsync().ConfigureAwait(false);
        Client.Dispose();
    }

    public async ValueTask DisposeAsync()
    {
        try { await StopAsync().ConfigureAwait(false); } catch { try { Client.Dispose(); } catch { } }
    }
}
