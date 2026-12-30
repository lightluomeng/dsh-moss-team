using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;

[assembly: Xunit.CollectionBehavior(DisableTestParallelization = true)]

namespace DshMossTeam.Hooks.Tests;

public sealed class HooksHostHandle : IAsyncDisposable
{
    public required WebApplication App { get; init; }
    public required HttpClient Client { get; init; }
    public required DshMossTeamOptions Options { get; init; }
    public required HooksOptions HooksOptions { get; init; }
    public string BaseUrl { get; init; } = "";
    public IServiceProvider Services => App.Services;
    public TeamCommandService Commands => App.Services.GetRequiredService<TeamCommandService>();
    public ReadinessState Readiness => App.Services.GetRequiredService<ReadinessState>();
    public AuthoritySnapshotCache Cache => App.Services.GetRequiredService<AuthoritySnapshotCache>();
    public AuthorizedToolDispatcher Dispatcher => App.Services.GetRequiredService<AuthorizedToolDispatcher>();
    private bool _stopped;

    public async Task StopAsync()
    {
        if (_stopped) return;
        _stopped = true;
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        try { await App.StopAsync(cts.Token); } catch { }
        await App.DisposeAsync();
        Client.Dispose();
    }
    public async ValueTask DisposeAsync() => await StopAsync();
}

public static class HooksTestFactory
{
    public static int FreePort()
    {
        var listener = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0);
        listener.Start();
        var port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    public static async Task<HooksHostHandle> StartAsync(Action<HooksOptions>? configureHooks = null, string teamId = "team-a", Action<IServiceCollection>? configureServices = null)
    {
        var root = Path.Combine(Path.GetTempPath(), "dsh-moss-team-hooks-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var ws = Path.Combine(root, "ws");
        Directory.CreateDirectory(ws);
        var options = new DshMossTeamOptions
        {
            ServiceInstanceId = Guid.NewGuid().ToString("N"), Port = 0, SiloPort = FreePort(), GatewayPort = FreePort(),
            ServiceId = "dsh-moss-team-hooks-tests", ClusterId = "dsh-moss-team-hooks-tests-" + Guid.NewGuid().ToString("N"),
            RegistryPath = Path.Combine(root, "registry", "teams.json"), BackupDirectory = Path.Combine(root, "backups"),
            HealthCheckIntervalMs = 100, StartupRetryDelayMs = 100, BusyTimeoutMs = 500, IntakeDrainTimeoutMs = 500,
            ShutdownGraceSeconds = 10, Teams = [new TeamRegistration { TeamId = teamId, WorkspaceRoot = ws }],
        };
        var hooksOptions = new HooksOptions
        {
            AdapterToken = "adapter-test-token-" + Guid.NewGuid().ToString("N"),
            AdminToken = "admin-test-token-" + Guid.NewGuid().ToString("N"),
            PanelToken = "panel-test-token-" + Guid.NewGuid().ToString("N"),
        };
        configureHooks?.Invoke(hooksOptions);
        var app = HostApp.Build(options, null, services =>
        {
            services.AddDshMossTeamHooks(hooksOptions);
            configureServices?.Invoke(services);
        }, web => web.MapDshMossTeamHooks());
        await app.StartAsync();
        var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()?.Addresses;
        var baseUrl = addresses?.FirstOrDefault() ?? throw new InvalidOperationException("Kestrel address not found");
        var client = new HttpClient { BaseAddress = new Uri(baseUrl), Timeout = TimeSpan.FromSeconds(15) };
        var handle = new HooksHostHandle { App = app, Client = client, Options = options, HooksOptions = hooksOptions, BaseUrl = baseUrl };
        await WaitUntilAsync(async () =>
        {
            using var response = await client.GetAsync("/health/ready");
            return response.StatusCode == System.Net.HttpStatusCode.OK;
        });
        return handle;
    }

    public static async Task WaitUntilAsync(Func<Task<bool>> condition, int timeoutMs = 20000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        Exception? last = null;
        while (DateTime.UtcNow < deadline)
        {
            try { if (await condition()) return; } catch (Exception ex) { last = ex; }
            await Task.Delay(100);
        }
        throw new TimeoutException("condition not met in time" + (last is null ? "" : ": " + last.Message));
    }

    public static async Task<(int Status, JsonElement? Body, HttpResponseMessage Response)> SendAsync(HttpClient client, string method, string path, string? token, object? body = null, Dictionary<string, string>? headers = null)
    {
        using var request = new HttpRequestMessage(new HttpMethod(method), path);
        if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (headers is not null) foreach (var kv in headers) request.Headers.TryAddWithoutValidation(kv.Key, kv.Value);
        if (body is not null)
        {
            var json = body is string s ? s : JsonSerializer.Serialize(body, new JsonSerializerOptions(JsonSerializerDefaults.Web));
            request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        }
        var response = await client.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();
        JsonElement? element = null;
        if (text.Length > 0)
        {
            try { using var doc = JsonDocument.Parse(text); element = doc.RootElement.Clone(); } catch { }
        }
        return ((int)response.StatusCode, element, response);
    }

    public static object PreExecute(string requestId, string hookName, string hook, string sessionId, object? binding, object? toolCall, long seq = 1, string? idempotencyKey = null)
    {
        var dict = new Dictionary<string, object?>
        {
            ["protocolVersion"] = "1.0", ["requestId"] = requestId, ["hookName"] = hookName, ["hook"] = hook,
            ["session"] = new Dictionary<string, object?> { ["sessionId"] = sessionId, ["trustedTeamBinding"] = binding },
            ["occurredAtMs"] = 1766500000000L, ["seq"] = seq,
        };
        if (toolCall is not null) dict["toolCall"] = toolCall;
        if (idempotencyKey is not null) dict["idempotencyKey"] = idempotencyKey;
        return dict;
    }

    public static object ToolCall(string callId, string toolName, object? args = null) => new Dictionary<string, object?> { ["callId"] = callId, ["toolName"] = toolName, ["args"] = args ?? new Dictionary<string, object?>() };
}
