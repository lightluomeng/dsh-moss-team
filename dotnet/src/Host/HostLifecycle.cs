using System.Diagnostics;
using System.Net;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace DshMossTeam.Host;

public static class HostLifecycle
{
    public const string ParentPidEnvironment = "MOSS_TEAM_HOST_PARENT_PID";
    public const string ParentStartEnvironment = "MOSS_TEAM_HOST_PARENT_START_MS";

    public static IServiceCollection AddDshMossTeamParentWatchdog(this IServiceCollection services)
    {
        if (!int.TryParse(Environment.GetEnvironmentVariable(ParentPidEnvironment), out var pid) || pid <= 0) return services;
        long? expectedStart = long.TryParse(Environment.GetEnvironmentVariable(ParentStartEnvironment), out var start) ? start : null;
        services.AddHostedService(sp => new ParentProcessWatchdogService(pid, expectedStart, sp.GetRequiredService<IHostApplicationLifetime>()));
        return services;
    }

    public static IEndpointRouteBuilder MapDshMossTeamLifecycle(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapPost("/v1/host/shutdown", async (HttpContext context) =>
        {
            var ip = context.Connection.RemoteIpAddress;
            if (ip is null || !IPAddress.IsLoopback(ip)) return Results.Json(new { ok = false, error = new { code = "loopback_required" } }, statusCode: 403);
            var authenticator = context.RequestServices.GetService<IHostOwnerAuthenticator>();
            var owner = authenticator is null ? null : await authenticator.AuthenticateAsync(context, context.RequestAborted).ConfigureAwait(false);
            if (owner is null) return Results.Json(new { ok = false, error = new { code = "owner_required" } }, statusCode: 401);
            var lifetime = context.RequestServices.GetRequiredService<IHostApplicationLifetime>();
            _ = Task.Run(async () =>
            {
                await Task.Delay(100).ConfigureAwait(false);
                lifetime.StopApplication();
            });
            context.Response.Headers.CacheControl = "no-store";
            return Results.Json(new { ok = true, stopping = true }, statusCode: 202);
        });
        return endpoints;
    }
}

internal sealed class ParentProcessWatchdogService : BackgroundService
{
    private readonly int parentPid;
    private readonly long? expectedStartMs;
    private readonly IHostApplicationLifetime lifetime;

    public ParentProcessWatchdogService(int parentPid, long? expectedStartMs, IHostApplicationLifetime lifetime)
    {
        this.parentPid = parentPid;
        this.expectedStartMs = expectedStartMs;
        this.lifetime = lifetime;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        Process? parent = null;
        try
        {
            parent = Process.GetProcessById(parentPid);
            if (expectedStartMs is long expected)
            {
                var actual = new DateTimeOffset(parent.StartTime.ToUniversalTime(), TimeSpan.Zero).ToUnixTimeMilliseconds();
                if (Math.Abs(actual - expected) > 5000)
                {
                    lifetime.StopApplication();
                    return;
                }
            }
        }
        catch
        {
            lifetime.StopApplication();
            return;
        }
        try
        {
            while (!stoppingToken.IsCancellationRequested)
            {
                try
                {
                    if (parent.HasExited)
                    {
                        lifetime.StopApplication();
                        return;
                    }
                }
                catch
                {
                    lifetime.StopApplication();
                    return;
                }
                await Task.Delay(500, stoppingToken).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
        finally
        {
            parent.Dispose();
        }
    }
}
