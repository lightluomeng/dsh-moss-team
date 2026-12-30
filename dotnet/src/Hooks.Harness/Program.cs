using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace DshMossTeam.Hooks.Harness;

public static class Program
{
    public static async Task<int> Main(string[] args)
    {
        var options = ParseArgs(args);
        var root = options.GetValueOrDefault("root") ?? Path.Combine(Path.GetTempPath(), "moss-team-s1b-harness-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var workspace = Path.Combine(root, "workspace");
        Directory.CreateDirectory(workspace);
        var port = int.Parse(options.GetValueOrDefault("port") ?? "0");
        var team = options.GetValueOrDefault("team") ?? "team-a";
        var leader = options.GetValueOrDefault("leader") ?? "sess-leader";
        var adapterToken = options.GetValueOrDefault("adapter-token") ?? "";
        var adminToken = options.GetValueOrDefault("admin-token") ?? "";
        var panelToken = options.GetValueOrDefault("panel-token") ?? "";
        var realTools = options.ContainsKey("real-tools");
        if (adapterToken.Length == 0) { Console.Error.WriteLine("adapter-token required"); return 2; }
        var platformOptions = new DshMossTeamOptions
        {
            ServiceInstanceId = Guid.NewGuid().ToString("N"), Port = port,
            BindAddress = "127.0.0.1",
            SiloPort = FreePort(), GatewayPort = FreePort(),
            ServiceId = "dsh-moss-team-s1b-harness", ClusterId = "dsh-moss-team-s1b-harness-" + Guid.NewGuid().ToString("N"),
            RegistryPath = Path.Combine(root, "registry", "teams.json"), BackupDirectory = Path.Combine(root, "backups"),
            AuditSpoolDirectory = Path.Combine(root, "audit-spool"),
            HealthCheckIntervalMs = 100, StartupRetryDelayMs = 100, BusyTimeoutMs = 500, IntakeDrainTimeoutMs = 500,
            ShutdownGraceSeconds = 10,
            Teams = [new TeamRegistration { TeamId = team, WorkspaceRoot = workspace }],
        };
        var builder = WebApplication.CreateBuilder();
        builder.Configuration["DshMossTeam:Hooks:AdapterToken"] = adapterToken;
        builder.Configuration["DshMossTeam:Hooks:AdminToken"] = adminToken;
        builder.Configuration["DshMossTeam:Hooks:PanelToken"] = panelToken;
        builder.Configuration["DshMossTeam:Hooks:ServerName"] = "dsh-moss-team-s1b-harness";
        builder.Configuration["DshMossTeam:HostOps:EnableRetentionGc"] = options.ContainsKey("no-retention-gc") ? "false" : "true";
        var app = HostApp.Build(builder, platformOptions, configureServices: realTools ? services => services.AddDshMossTeamToolFacade() : null);
        if (options.ContainsKey("audit-hot-probe"))
        {
            app.MapGet("/harness/audit-hot-diagnostics", async (HttpContext http) =>
            {
                if (!string.Equals(http.Request.Headers.Authorization.ToString(), "Bearer " + adapterToken, StringComparison.Ordinal)) return Results.Json(new { ok = false, error = new { code = "unauthorized" } }, statusCode: 401);
                var sink = http.RequestServices.GetRequiredService<IHookAuditSink>();
                if (sink is not HostAuditSink hostSink) return Results.Json(new { ok = false, error = new { code = "diagnostics_unavailable" } }, statusCode: 404);
                var diagTeam = http.Request.Query["team"].ToString();
                if (diagTeam.Length == 0) diagTeam = team;
                if (diagTeam.Length > 128 || !diagTeam.All(c => char.IsLetterOrDigit(c) || c is '-' or '_' or '.')) return Results.Json(new { ok = false, error = new { code = "invalid_team" } }, statusCode: 400);
                var persisted = await hostSink.ReadPersistedAuditDiagnosticsAsync(diagTeam, http.RequestAborted);
                return Results.Json(new { ok = true, projections = hostSink.ReadHotAuditDiagnostics(), persisted, metrics = hostSink.ReadHotOperationMetrics() });
            });
        }
        if (options.ContainsKey("audit-hot-test-inject"))
        {
            app.MapPost("/harness/audit-hot-test-inject", async (HttpContext http) =>
            {
                if (!string.Equals(http.Request.Headers.Authorization.ToString(), "Bearer " + adapterToken, StringComparison.Ordinal)) return Results.Json(new { ok = false, error = new { code = "unauthorized" } }, statusCode: 401);
                var sink = http.RequestServices.GetRequiredService<IHookAuditSink>();
                if (sink is not HostAuditSink hostSink) return Results.Json(new { ok = false, error = new { code = "injection_unavailable" } }, statusCode: 404);
                JsonDocument doc;
                try { doc = await JsonDocument.ParseAsync(http.Request.Body); }
                catch (JsonException) { return Results.Json(new { ok = false, error = new { code = "invalid_json" } }, statusCode: 400); }
                using (doc)
                {
                var root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object) return Results.Json(new { ok = false, error = new { code = "invalid_body" } }, statusCode: 400);
                var allowed = new HashSet<string>(StringComparer.Ordinal) { "toolName", "toolCallId", "status", "outcome", "errorCode", "sessionId", "role" };
                var values = new Dictionary<string, string>(StringComparer.Ordinal);
                foreach (var prop in root.EnumerateObject())
                {
                    if (!allowed.Contains(prop.Name)) return Results.Json(new { ok = false, error = new { code = "invalid_field" } }, statusCode: 400);
                    if (prop.Value.ValueKind != JsonValueKind.String) return Results.Json(new { ok = false, error = new { code = "invalid_value" } }, statusCode: 400);
                    values[prop.Name] = prop.Value.GetString() ?? "";
                }
                if (!values.TryGetValue("toolName", out var toolName) || !values.TryGetValue("status", out var status) || !values.TryGetValue("outcome", out var outcome)
                    || string.IsNullOrWhiteSpace(toolName) || toolName.Length > 128 || status.Length > 32 || outcome.Length > 32)
                    return Results.Json(new { ok = false, error = new { code = "invalid_value" } }, statusCode: 400);
                if ((status, outcome) is not (("ok", "allow") or ("error", "error") or ("denied", "deny")))
                    return Results.Json(new { ok = false, error = new { code = "invalid_value" } }, statusCode: 400);
                var sessionId = values.TryGetValue("sessionId", out var sid) && sid.Length > 0 ? sid : leader;
                var role = values.TryGetValue("role", out var rl) && rl.Length > 0 ? rl : "leader";
                var toolCallId = values.TryGetValue("toolCallId", out var tcid) && tcid.Length > 0 ? tcid : "test-" + Guid.NewGuid().ToString("N");
                var errorCode = values.TryGetValue("errorCode", out var ec) ? ec : status == "error" ? "INJECTED_ERROR" : "";
                if (sessionId.Length > 256 || role.Length > 64 || toolCallId.Length > 256 || errorCode.Length > 128)
                    return Results.Json(new { ok = false, error = new { code = "invalid_value" } }, statusCode: 400);
                var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                var candidate = new HookAuditToolCallCandidate
                {
                    Context = new HookAuditContext { RequestId = "test-" + Guid.NewGuid().ToString("N"), HookName = "audit-hot-test-inject", TeamId = team, SessionId = sessionId, Role = role, Actor = role, ToolName = toolName, ToolCallId = toolCallId, OccurredAtMs = now },
                    ToolName = toolName, ToolCallId = toolCallId, Status = status, Outcome = outcome,
                    ErrorCode = errorCode,
                    StartedAtMs = now, EndedAtMs = now, DurationMs = 0, Attempts = 1,
                };
                await hostSink.RecordToolCallAsync(candidate, http.RequestAborted);
                return Results.Json(new { ok = true, injected = new { status, outcome } });
                }
            });
        }
        app.MapPost("/harness/bind-leader", async (HttpContext http) =>
        {
            var authorization = http.Request.Headers.Authorization.ToString();
            if (!string.Equals(authorization, "Bearer " + adapterToken, StringComparison.Ordinal))
                return Results.Json(new { ok = false, error = new { code = "unauthorized" } }, statusCode: 401);
            using var doc = await JsonDocument.ParseAsync(http.Request.Body);
            var sessionId = doc.RootElement.TryGetProperty("sessionId", out var sid) ? sid.GetString() : null;
            var requestedTeam = doc.RootElement.TryGetProperty("teamId", out var tid) ? tid.GetString() : null;
            if (string.IsNullOrWhiteSpace(sessionId)) return Results.Json(new { ok = false, error = new { code = "invalid_session" } }, statusCode: 400);
            var commands = http.RequestServices.GetRequiredService<TeamCommandService>();
            var snapshot = await commands.BindLeaderAsync(string.IsNullOrWhiteSpace(requestedTeam) ? team : requestedTeam!, sessionId!);
            return Results.Json(new { ok = true, teamId = snapshot.TeamId, sessionId = snapshot.LeaderSessionId, authoritySeq = snapshot.AuthoritySeq, leaderEpoch = snapshot.LeaderEpoch });
        });
        await app.StartAsync();
        var commands = app.Services.GetRequiredService<TeamCommandService>();
        await RetryStartupAsync(() => commands.EnsureInitializedAsync(team, team), TimeSpan.FromSeconds(30));
        await RetryStartupAsync(() => commands.BindLeaderAsync(team, leader), TimeSpan.FromSeconds(30));
        var dispatcher = app.Services.GetRequiredService<AuthorizedToolDispatcher>();
        if (!realTools) dispatcher.RegisterHandler("dmt_summary", (args, context, ct) =>
        {
            using var doc = JsonDocument.Parse("{\"ok\":true,\"data\":{\"smoke\":true,\"tool\":\"dmt_summary\",\"role\":\"" + context.Role + "\",\"authoritySeq\":" + context.Snapshot.AuthoritySeq + "}}");
            return Task.FromResult(doc.RootElement.Clone());
        });
        var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()?.Addresses;
        var baseUrl = addresses?.FirstOrDefault() ?? throw new InvalidOperationException("Kestrel address not found");
        Console.WriteLine("MOSS_HARNESS_READY " + baseUrl);
        Console.Out.Flush();
        await app.WaitForShutdownAsync();
        return 0;
    }

    private static Dictionary<string, string> ParseArgs(string[] args)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        for (var i = 0; i < args.Length; i++)
        {
            if (!args[i].StartsWith("--", StringComparison.Ordinal)) continue;
            var key = args[i].Substring(2);
            if (i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal)) { result[key] = args[++i]; }
            else result[key] = "true";
        }
        return result;
    }

    private static async Task<T> RetryStartupAsync<T>(Func<Task<T>> action, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (true)
        {
            try { return await action(); }
            catch (Exception error) when (DateTime.UtcNow < deadline)
            {
                Console.Error.WriteLine("MOSS_HARNESS_STARTUP_RETRY " + error.GetType().Name + ": " + error.Message);
                Console.Error.Flush();
                await Task.Delay(100);
            }
        }
    }

    private static int FreePort()
    {
        var listener = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0);
        listener.Start();
        var port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }
}
