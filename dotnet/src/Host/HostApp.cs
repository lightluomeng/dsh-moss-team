using System.Diagnostics;
using System.Net;
using System.Text.Json;
using DshMossTeam.Audit;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Orleans;
using Orleans.Configuration;
using Orleans.Hosting;
using Orleans.Runtime.Hosting;
using Orleans.Serialization;
using Microsoft.AspNetCore.Routing;

namespace DshMossTeam.Host;

public static class HostApp
{
    public static WebApplication Build(DshMossTeamOptions options, Action<ISiloBuilder>? configureSilo = null, Action<IServiceCollection>? configureServices = null, Action<WebApplication>? configureApp = null)
    {
        var builder = WebApplication.CreateBuilder();
        return Build(builder, options, configureSilo, configureServices, configureApp);
    }

    public static WebApplication Build(WebApplicationBuilder builder, DshMossTeamOptions options, Action<ISiloBuilder>? configureSilo = null, Action<IServiceCollection>? configureServices = null, Action<WebApplication>? configureApp = null)
    {
        builder.Services.AddSingleton(options);
        builder.Services.AddSingleton<TeamRegistryProvider>();
        builder.Services.AddSingleton<TeamDatabaseManager>();
        builder.Services.AddSingleton<ReadinessState>();
        builder.Services.AddSingleton<InFlightTracker>();
        builder.Services.AddSingleton<AuthoritySnapshotCache>();
        builder.Services.AddSingleton<OutboxCommittedReaderRegistry>();
        builder.Services.AddSingleton<HostOwnerCommandLedger>();
        builder.Services.AddSingleton(options.DebugPerf);
        builder.Services.AddSingleton<DebugPerfObserver>();
        builder.Services.AddSingleton<DshMossTeam.Platform.IDebugPerfSink>(sp => sp.GetRequiredService<DebugPerfObserver>());
        if (options.DebugPerf.Enabled) builder.Services.AddHostedService(sp => sp.GetRequiredService<DebugPerfObserver>());
        builder.Services.TryAddSingleton(() =>
        {
            var operations = new HostOperationsOptions
            {
                OwnerToken = builder.Configuration["DshMossTeam:OwnerToken"] ?? Environment.GetEnvironmentVariable("MOSS_TEAM_OWNER_TOKEN") ?? "",
            };
            if (builder.Configuration.GetValue<bool?>("DshMossTeam:HostOps:EnableRetentionGc") is bool retentionEnabled) operations.EnableRetentionGc = retentionEnabled;
            var retentionTeams = builder.Configuration.GetSection("DshMossTeam:HostOps:RetentionTeamIds").Get<string[]>();
            if (retentionTeams is { Length: > 0 }) operations.RetentionTeamIds = retentionTeams.Where(x => !string.IsNullOrWhiteSpace(x)).ToList();
            if (int.TryParse(builder.Configuration["DshMossTeam:HostOps:RetentionIntervalMs"], out var retentionInterval) && retentionInterval > 0) operations.RetentionIntervalMs = retentionInterval;
            return operations;
        });
        builder.Services.AddDshMossTeamHostOperations();
        builder.Services.AddSingleton<Orleans.IOutgoingGrainCallFilter, OutboxContractExceptionOutgoingFilter>();
        builder.Services.AddSingleton<TeamCommandService>();
        builder.Services.AddSingleton<WorkspaceTeamOnboardingCoordinator>();
        builder.Services.AddHostedService<GracefulLifecycleService>();
        builder.Services.AddDshMossTeamParentWatchdog();
        builder.Services.AddAuditPlatform(options);
        builder.Services.AddDshMossTeamConstraintSupply(builder.Configuration, rootProvider => async (teamId, ct) =>
        {
            var grain = rootProvider.GetRequiredService<IGrainFactory>().GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId));
            var state = await grain.GetStateAsync().ConfigureAwait(false);
            return state?.ConfigValues;
        });
        builder.WebHost.ConfigureKestrel(kestrel =>
        {
            var address = IPAddress.TryParse(options.BindAddress, out var parsed) ? parsed : IPAddress.Loopback;
            kestrel.Listen(address, options.Port);
        });
        builder.Logging.SetMinimumLevel(LogLevel.Information);
        builder.Logging.AddFilter("Microsoft.AspNetCore", LogLevel.Warning);
        builder.Logging.AddFilter("Orleans", LogLevel.Warning);
        builder.Logging.AddFilter("Polly", LogLevel.Warning);
        builder.Logging.AddFilter<Microsoft.Extensions.Logging.EventLog.EventLogLoggerProvider>(null, LogLevel.None);

        builder.UseOrleans(siloBuilder =>
        {
            siloBuilder.Configure<SiloOptions>(silo => silo.SiloName = "dsh-moss-team");
            siloBuilder.UseLocalhostClustering(
                siloPort: options.SiloPort,
                gatewayPort: options.GatewayPort,
                serviceId: options.ServiceId,
                clusterId: options.ClusterId + "-" + options.ServiceInstanceId);
            siloBuilder.UseTransactions();
            siloBuilder.Services.AddGrainStorage("Default", (sp, name) => new SqliteGrainStorage(
                sp.GetRequiredService<TeamRegistryProvider>(),
                sp.GetRequiredService<TeamDatabaseManager>(),
                sp.GetRequiredService<Serializer>()));
            configureSilo?.Invoke(siloBuilder);
        });
        builder.Services.AddHostedService<StartupWarmupService>();
        configureServices?.Invoke(builder.Services);
        if (!builder.Services.Any(d => d.ServiceType == typeof(ScheduleRuntimeOptions)))
        {
            var scheduleSection = builder.Configuration.GetSection("DshMossTeam:Schedule");
            var scheduleOptions = scheduleSection.Get<ScheduleRuntimeOptions>() ?? new ScheduleRuntimeOptions();
            var scheduleEnabled = scheduleSection.GetValue<bool?>("Enabled") ?? false;
            builder.Services.AddDshMossTeamSchedule(schedule =>
            {
                schedule.Enabled = scheduleEnabled;
                schedule.AutoRegisterPatrol = false;
                schedule.PollIntervalMs = Math.Clamp(scheduleOptions.PollIntervalMs, 50, 60_000);
                schedule.LeaseMs = Math.Clamp(scheduleOptions.LeaseMs, 1000, 120_000);
                schedule.MaxJobsPerTick = Math.Clamp(scheduleOptions.MaxJobsPerTick, 1, 256);
                schedule.PatrolIntervalMs = Math.Max(1000, scheduleOptions.PatrolIntervalMs);
                schedule.WorkerId = string.IsNullOrWhiteSpace(scheduleOptions.WorkerId) ? "schedule-governor" : scheduleOptions.WorkerId;
            });
        }
        var hooksRegistered = builder.Services.Any(d => d.ServiceType == typeof(HooksOptions));
        if (!hooksRegistered)
        {
            var hooksOptions = builder.Configuration.GetSection("DshMossTeam:Hooks").Get<HooksOptions>() ?? new HooksOptions();
            builder.Services.AddDshMossTeamHooks(hooksOptions);
            builder.Services.AddSingleton<ITurnAuditJournalStore>(sp => new FileTurnAuditJournalStore(teamId => TurnAuditJournalPaths.TeamDirectory(sp.GetRequiredService<TeamRegistryProvider>(), teamId)));
            builder.Services.AddSingleton<IHookAuditSink, HostAuditSink>();
        }

        var app = builder.Build();
        var readiness = app.Services.GetRequiredService<ReadinessState>();
        var tracker = app.Services.GetRequiredService<InFlightTracker>();
        var logger = app.Services.GetRequiredService<ILoggerFactory>().CreateLogger("DshMossTeam.Host");
        app.Use(async (context, next) =>
        {
            if (context.Request.Path.StartsWithSegments("/health"))
            {
                await next(context);
                return;
            }
            if (readiness.IsDraining)
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                context.Response.Headers.RetryAfter = "1";
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsync(JsonSerializer.Serialize(new { ok = false, error = new { code = "server_draining", message = "service is draining", retryable = true } }));
                return;
            }
            tracker.Enter();
            try { await next(context); }
            finally { tracker.Exit(); }
        });
        var debugPerf = app.Services.GetRequiredService<DebugPerfObserver>();
        options.DebugSink = debugPerf.Enabled ? debugPerf : null;
        app.Use(async (context, next) =>
        {
            if (!debugPerf.Enabled) { await next(); return; }
            var started = Stopwatch.GetTimestamp();
            var failed = false;
            try { await next(); }
            catch { failed = true; throw; }
            finally
            {
                var elapsed = Stopwatch.GetElapsedTime(started).TotalMilliseconds;
                var status = context.Response.StatusCode;
                var outcome = failed || status >= 500 ? "server-error" : status >= 400 ? "client-error" : "ok";
                var method = context.Request.Method;
                var endpoint = context.GetEndpoint() as RouteEndpoint;
                var route = endpoint?.RoutePattern.RawText ?? string.Empty;
                debugPerf.Record("http", method, outcome, elapsed, errors: failed || status >= 500 ? 1 : 0, bytes: 0);
                if (route.Length > 0) debugPerf.RecordRouteHit(method + " " + route);
                if (HttpMethods.IsPost(method) && route.Contains("/tools/{toolName}", StringComparison.Ordinal) && !route.Contains("owner-tools", StringComparison.Ordinal))
                {
                    var tool = context.Request.RouteValues["toolName"]?.ToString() ?? "unknown";
                    debugPerf.Record("tool-http", tool, outcome, elapsed, errors: failed || status >= 500 ? 1 : 0, toolName: tool, commandId: context.Request.Headers["X-Moss-Command-Id"].FirstOrDefault());
                }
            }
        });
        app.UseHostOperationsIntake();
        app.UseHostOwnerBootstrapGate();
        app.MapGet("/health/live", () => Results.Json(new LiveResponse { Status = "alive" }, statusCode: 200));
        app.MapGet("/health/ready", async (HttpContext context) =>
        {
            var perfObserver = context.RequestServices.GetService<DebugPerfObserver>();
            var perfOn = perfObserver?.Enabled == true;
            var started = perfOn ? Stopwatch.GetTimestamp() : 0;
            var response = await EvaluateReadyAsync(context.RequestAborted, app.Services, options, readiness);
            context.Response.Headers.CacheControl = "no-store";
            if (perfOn) perfObserver!.Record("http", "health/ready", response.Status ?? "unknown", Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: response.HttpStatus == 200 ? 0 : 1, rows: response.HttpStatus == 200 ? 1 : 0);
            return Results.Json(response, statusCode: response.HttpStatus);
        });
        if (!hooksRegistered) app.MapDshMossTeamHooks();
        app.MapDshMossTeamConstraintSupply();
        configureApp?.Invoke(app);
        if (!HasRoute(app, "/v1/teams/{teamId}/events/snapshot") && !HasRoute(app, "/v1/teams/{teamId}/pending-deliveries")) app.MapDshMossTeamBff();
        if (!HasRoute(app, "/v1/teams/{teamId}/attachments/{attachmentId}")) app.MapAttachmentRoutes(HostOperationsHosting.ResolveOwnerAttachmentActorAsync);
        app.MapHostOpsRoutes();
        app.MapHostOwnerModules();
        app.MapDshMossTeamLifecycle();
        app.MapDebugRoutes();
        return app;
    }

    private static bool HasRoute(WebApplication app, string rawText) =>
        ((IEndpointRouteBuilder)app).DataSources.SelectMany(ds => ds.Endpoints).OfType<RouteEndpoint>().Any(e => string.Equals(e.RoutePattern.RawText, rawText, StringComparison.Ordinal));

    public static async Task<ReadyResponse> EvaluateReadyAsync(CancellationToken ct, IServiceProvider services, DshMossTeamOptions options, ReadinessState? readinessOverride = null)
    {
        var readiness = readinessOverride ?? services.GetRequiredService<ReadinessState>();
        var registryProvider = services.GetRequiredService<TeamRegistryProvider>();
        var manager = services.GetRequiredService<TeamDatabaseManager>();
        var cache = services.GetRequiredService<AuthoritySnapshotCache>();
        var retryAfter = (long)Math.Max(250, options.HealthCheckIntervalMs);
        var snapshot = readiness.Snapshot(options.ServiceInstanceId, retryAfter);
        if (snapshot.HttpStatus != 200) return snapshot;
        var hostOperations = services.GetService<HostOperationsCoordinator>();
        if (hostOperations is not null && hostOperations.AnyRestoreInProgress) return Unhealthy(hostOperations.AnyBlockedCode ?? "restore_in_progress", hostOperations.AnyBlockedCode is null ? "team restore in progress" : "team blocked pending restore security reconciliation", true, options, retryAfter);
        if (!registryProvider.Loaded) return Unhealthy("dependency_failed", "team registry not loaded", true, options, retryAfter);
        var enabledTeams = registryProvider.Current.Teams.Where(t => t.Enabled).ToList();
        try
        {
            var health = await manager.CheckAllHealthAsync(ct);
            foreach (var team in enabledTeams)
            {
                if (!health.TryGetValue(team.TeamId, out var status) || !status.Ok)
                {
                    var code = status.Code == "sqlite_unavailable" ? "sqlite_unavailable" : "db_unavailable";
                    return Unhealthy(code, status.Error ?? "team database health check failed", true, options, retryAfter);
                }
                if (!cache.IsWarm(team.TeamId))
                {
                    var detail = cache.TryGetLastError(team.TeamId, out var lastError) ? " (" + lastError + ")" : "";
                    return Unhealthy("dependency_failed", $"authority snapshot cache unavailable: {team.TeamId}{detail}", true, options, retryAfter);
                }
            }
            long authoritySeq = 0;
            foreach (var team in enabledTeams)
            {
                if (!cache.TryGetWarmSnapshot(team.TeamId, out var warmSnapshot) || warmSnapshot is null) return Unhealthy("dependency_failed", "authority snapshot missing/uninitialized", true, options, retryAfter);
                authoritySeq = Math.Max(authoritySeq, warmSnapshot.AuthoritySeq);
            }
            return new ReadyResponse { Status = "ready", Code = "ready", Retryable = false, Reason = "ready", CheckedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), ServiceInstanceId = options.ServiceInstanceId, AuthoritySeq = authoritySeq, HttpStatus = 200 };
        }
        catch (Exception ex)
        {
            var (code, retryable) = ReadinessClassifier.Classify(ex);
            return Unhealthy(code, ex.Message, retryable, options, retryAfter);
        }
    }

    private static ReadyResponse Unhealthy(string code, string reason, bool retryable, DshMossTeamOptions options, long retryAfter) => new()
    {
        Status = "unhealthy", Code = code, Retryable = retryable, Reason = ReadinessState.SanitizeReason(reason),
        CheckedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), RetryAfterMs = retryable ? retryAfter : null,
        ServiceInstanceId = options.ServiceInstanceId, HttpStatus = 503,
    };
}

public sealed class StartupWarmupService : BackgroundService
{
    private readonly TeamRegistryProvider _registryProvider;
    private readonly TeamDatabaseManager _manager;
    private readonly AuthoritySnapshotCache _cache;
    private readonly TeamCommandService _commands;
    private readonly AuditLedger _auditLedger;
    private readonly ReadinessState _readiness;
    private readonly DshMossTeamOptions _options;
    private readonly ILogger<StartupWarmupService> _logger;
    private readonly HostOperationsCoordinator _hostOperations;

    public StartupWarmupService(TeamRegistryProvider registryProvider, TeamDatabaseManager manager, AuthoritySnapshotCache cache, TeamCommandService commands, AuditLedger auditLedger, ReadinessState readiness, DshMossTeamOptions options, ILogger<StartupWarmupService> logger, HostOperationsCoordinator? hostOperations = null)
    {
        _registryProvider = registryProvider; _manager = manager; _cache = cache; _commands = commands; _auditLedger = auditLedger; _readiness = readiness; _options = options; _logger = logger;
        _hostOperations = hostOperations ?? new HostOperationsCoordinator();
        _manager.SchemaUpgradeChanged = active => _readiness.SetSchemaUpgradeInProgress(active);
    }

    public async Task<bool> WarmOnceAsync(CancellationToken ct)
    {
        _readiness.BeginWarm(_registryProvider.Loaded ? "warming_authority" : "starting");
        try
        {
            _readiness.SetWarmStep("warming_registry", null, "loading team registry");
            var registry = await _registryProvider.EnsureLoadedAsync(ct).ConfigureAwait(false);
            _readiness.BeginWarm("warming_authority", "warming team authority");
            foreach (var team in registry.Teams.Where(t => t.Enabled && !_hostOperations.IsPaused(t.TeamId)))
            {
                _readiness.SetWarmStep("opening_team_database", team.TeamId, $"opening team database: {team.TeamId}");
                await _manager.GetOrOpenAsync(team.TeamId, ct).ConfigureAwait(false);
            }
            _readiness.SetWarmStep("checking_team_database", null, "checking team database health");
            var health = await _manager.CheckAllHealthAsync(ct).ConfigureAwait(false);
            foreach (var team in registry.Teams.Where(t => t.Enabled && !_hostOperations.IsPaused(t.TeamId)))
            {
                if (!health.TryGetValue(team.TeamId, out var status) || !status.Ok)
                {
                    await _manager.EvictTeamAsync(team.TeamId, ct).ConfigureAwait(false);
                    var code = status.Code == "sqlite_unavailable" ? "sqlite_unavailable" : "db_unavailable";
                    _readiness.MarkFailed(code, status.Error ?? "team database health check failed", true);
                    return false;
                }
            }
            foreach (var team in registry.Teams.Where(t => t.Enabled && !_hostOperations.IsPaused(t.TeamId)))
            {
                _readiness.SetWarmStep("initializing_team_state", team.TeamId, $"initializing team authority state: {team.TeamId}");
                await _commands.EnsureInitializedAsync(team.TeamId, team.TeamId).ConfigureAwait(false);
            }
            foreach (var team in registry.Teams.Where(t => t.Enabled && !_hostOperations.IsPaused(t.TeamId)))
            {
                _readiness.SetWarmStep("warming_authority_snapshot", team.TeamId, $"warming authority snapshot: {team.TeamId}");
                await _cache.RefreshAsync(team.TeamId, ct).ConfigureAwait(false);
            }
            foreach (var team in registry.Teams.Where(t => t.Enabled && !_hostOperations.IsPaused(t.TeamId)))
            {
                _readiness.SetWarmStep("recovering_audit_ledger", team.TeamId, $"recovering audit ledger: {team.TeamId}");
                var recovery = await _auditLedger.RecoverAsync(team.TeamId, ct).ConfigureAwait(false);
                if (!recovery.Valid) throw new InvalidOperationException("audit ledger recovery invalid: " + string.Join("; ", recovery.Errors));
                if (recovery.ProjectionRepaired || recovery.JournalRepaired)
                {
                    var repaired = await _auditLedger.RepairAsync(team.TeamId, ct).ConfigureAwait(false);
                    if (!repaired.Ok && repaired.Status != AuditCommitStatus.AlreadyCommitted) throw new InvalidOperationException("audit ledger repair failed: " + repaired.ErrorCode);
                }
            }
            long seq = 0;
            foreach (var team in registry.Teams.Where(t => t.Enabled && !_hostOperations.IsPaused(t.TeamId)))
            {
                _readiness.SetWarmStep("verifying_authority", team.TeamId, $"verifying warmed authority: {team.TeamId}");
                if (!_cache.TryGetWarmSnapshot(team.TeamId, out var warmSnapshot) || warmSnapshot is null) throw new InvalidOperationException("authority snapshot missing/uninitialized after warmup");
                seq = Math.Max(seq, warmSnapshot.AuthoritySeq);
            }
            _readiness.MarkReady(seq);
            _logger.LogInformation("[moss-team] warmup complete: teams={Teams} authoritySeq={Seq}", registry.Teams.Count, seq);
            return true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { return false; }
        catch (Exception ex)
        {
            var (code, retryable) = ReadinessClassifier.Classify(ex);
            _readiness.MarkFailed(code, ex.Message, retryable);
            _logger.LogWarning("[moss-team] warmup failed code={Code} retryable={Retryable} error={Error}", code, retryable, ReadinessState.SanitizeReason(ex.Message));
            return false;
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await Task.Yield();
        while (!stoppingToken.IsCancellationRequested && !_readiness.IsDraining)
        {
            bool ok;
            if (!_readiness.IsWarmCompleted) ok = await WarmOnceAsync(stoppingToken).ConfigureAwait(false);
            else ok = await MonitorOnceAsync(stoppingToken).ConfigureAwait(false);
            if (!ok && !stoppingToken.IsCancellationRequested) _logger.LogDebug("[moss-team] warmup/monitor not ready; retry scheduled");
            try { await Task.Delay(Math.Max(100, _options.HealthCheckIntervalMs), stoppingToken).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }
        }
    }

    private async Task<bool> MonitorOnceAsync(CancellationToken ct)
    {
        try
        {
            var registry = _registryProvider.Current;
            var health = await _manager.CheckAllHealthAsync(ct).ConfigureAwait(false);
            foreach (var team in registry.Teams.Where(t => t.Enabled && !_hostOperations.IsPaused(t.TeamId)))
            {
                if (!health.TryGetValue(team.TeamId, out var status) || !status.Ok)
                {
                    var code = status.Code == "sqlite_unavailable" ? "sqlite_unavailable" : "db_unavailable";
                    await _manager.EvictTeamAsync(team.TeamId, ct).ConfigureAwait(false);
                    _readiness.MarkDegraded(code, status.Error ?? "team database unhealthy", true);
                    return false;
                }
                await _commands.EnsureInitializedAsync(team.TeamId, team.TeamId).ConfigureAwait(false);
                if (!_cache.IsWarm(team.TeamId))
                {
                    _readiness.MarkDegraded("dependency_failed", $"reconciling authority snapshot: {team.TeamId}", true);
                    await _cache.RefreshAsync(team.TeamId, ct).ConfigureAwait(false);
                }
            }
            long seq = 0;
            foreach (var team in registry.Teams.Where(t => t.Enabled && !_hostOperations.IsPaused(t.TeamId)))
            {
                if (!_cache.TryGetWarmSnapshot(team.TeamId, out var warmSnapshot) || warmSnapshot is null) { _readiness.MarkDegraded("dependency_failed", "authority snapshot missing/uninitialized", true); return false; }
                seq = Math.Max(seq, warmSnapshot.AuthoritySeq);
            }
            _readiness.MarkReady(seq);
            return true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { return false; }
        catch (Exception ex)
        {
            var (code, retryable) = ReadinessClassifier.Classify(ex);
            _readiness.MarkDegraded(code, ex.Message, retryable);
            return false;
        }
    }
}

public sealed class GracefulLifecycleService : IHostedService
{
    private readonly IHostApplicationLifetime _lifetime;
    private readonly ReadinessState _readiness;
    private readonly InFlightTracker _tracker;
    private readonly TeamDatabaseManager _manager;
    private readonly DshMossTeamOptions _options;
    private readonly ILogger<GracefulLifecycleService> _logger;
    private readonly Stopwatch _stopwatch = new();
    private bool _intakeDrainTimedOut;

    public GracefulLifecycleService(IHostApplicationLifetime lifetime, ReadinessState readiness, InFlightTracker tracker, TeamDatabaseManager manager, DshMossTeamOptions options, ILogger<GracefulLifecycleService> logger)
    {
        _lifetime = lifetime; _readiness = readiness; _tracker = tracker; _manager = manager; _options = options; _logger = logger;
        _lifetime.ApplicationStopping.Register(OnApplicationStopping);
    }

    private void OnApplicationStopping()
    {
        _stopwatch.Restart();
        _readiness.BeginDraining();
        _logger.LogInformation("[moss-team] shutdown_started phase=draining inflight={Inflight}", _tracker.Count);
        var drained = _tracker.WaitForZero(TimeSpan.FromMilliseconds(Math.Max(0, _options.IntakeDrainTimeoutMs)));
        if (!drained)
        {
            _intakeDrainTimedOut = true;
            Environment.ExitCode = 1;
            _logger.LogWarning("[moss-team] intake drain timed out inflight={Inflight} forced_timeout=true", _tracker.Count);
        }
        else _logger.LogInformation("[moss-team] intake drained inflight=0 elapsedMs={Elapsed}", _stopwatch.ElapsedMilliseconds);
    }

    public Task StartAsync(CancellationToken cancellationToken) { _stopwatch.Restart(); return Task.CompletedTask; }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(Math.Max(1, _options.ShutdownGraceSeconds)));
        try
        {
            await _manager.StopAllAsync(timeoutCts.Token).ConfigureAwait(false);
            _logger.LogInformation("[moss-team] shutdown_complete phase=checkpoint_close elapsedMs={Elapsed} forced_timeout={Forced}", _stopwatch.ElapsedMilliseconds, _intakeDrainTimedOut || Environment.ExitCode != 0);
        }
        catch (Exception ex)
        {
            Environment.ExitCode = 1;
            _logger.LogWarning("[moss-team] shutdown checkpoint/close incomplete forced_timeout=true error={Error}", ReadinessState.SanitizeReason(ex.Message));
        }
    }
}
