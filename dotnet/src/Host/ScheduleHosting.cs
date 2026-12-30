using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace DshMossTeam.Host;

public sealed class ScheduleRuntimeOptions
{
    public bool Enabled { get; set; } = true;
    public bool AutoRegisterPatrol { get; set; }
    public int PollIntervalMs { get; set; } = 1000;
    public int LeaseMs { get; set; } = 30_000;
    public int MaxJobsPerTick { get; set; } = 16;
    public long PatrolIntervalMs { get; set; } = 60_000;
    public string WorkerId { get; set; } = "schedule-governor";
}

public static class ScheduleHostingExtensions
{
    public static IServiceCollection AddDshMossTeamSchedule(this IServiceCollection services, Action<ScheduleRuntimeOptions>? configure = null)
    {
        var options = new ScheduleRuntimeOptions();
        configure?.Invoke(options);
        services.TryAddSingleton<IScheduleClock, SystemScheduleClock>();
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IScheduleJobHandler, DelayedTaskScheduleHandler>());
        services.AddSingleton(options);
        services.AddHostedService<ScheduleGovernorService>();
        return services;
    }
}

public sealed class ScheduleGovernorService : BackgroundService
{
    private readonly TeamRegistryProvider _registryProvider;
    private readonly IGrainFactory _grains;
    private readonly IScheduleClock _clock;
    private readonly ScheduleRuntimeOptions _options;
    private readonly IReadOnlyList<IScheduleJobHandler> _handlers;
    private readonly ILogger<ScheduleGovernorService> _logger;
    private readonly HostOperationsCoordinator _operations;
    private readonly HashSet<string> _patrolRegistered = new(StringComparer.Ordinal);

    public ScheduleGovernorService(TeamRegistryProvider registryProvider, IGrainFactory grains, IScheduleClock clock, ScheduleRuntimeOptions options, IEnumerable<IScheduleJobHandler> handlers, ILogger<ScheduleGovernorService> logger, HostOperationsCoordinator? operations = null)
    {
        _registryProvider = registryProvider;
        _grains = grains;
        _clock = clock;
        _options = options;
        _handlers = handlers.ToList();
        _logger = logger;
        _operations = operations ?? new HostOperationsCoordinator();
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await Task.Yield();
        var pollMs = Math.Clamp(_options.PollIntervalMs, 50, 60_000);
        while (!stoppingToken.IsCancellationRequested && _options.Enabled)
        {
            try
            {
                await TickTeamsAsync(stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex) { _logger.LogDebug("[moss-team] schedule governor tick skipped: {Type}", ex.GetType().Name); }
            try { await Task.Delay(pollMs, stoppingToken).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }
        }
    }

    private async Task TickTeamsAsync(CancellationToken ct)
    {
        if (!_registryProvider.Loaded) return;
        var registry = _registryProvider.Current;
        if (registry is null) return;
        var leaseMs = Math.Clamp(_options.LeaseMs, ScheduleRules.MinLeaseMs, ScheduleRules.MaxLeaseMs);
        var maxJobs = Math.Clamp(_options.MaxJobsPerTick, 1, ScheduleRules.MaxJobsPerTickHard);
        foreach (var team in registry.Teams.Where(t => t.Enabled))
        {
            if (ct.IsCancellationRequested) return;
            if (!_operations.TryBeginOperation(team.TeamId, out var operationLease)) continue;
            using var lease = new TrackedOperationLease(operationLease);
            try
            {
                var grain = _grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey(team.TeamId));
                if (_options.AutoRegisterPatrol && !_patrolRegistered.Contains(team.TeamId))
                {
                    try
                    {
                        var interval = Math.Clamp(_options.PatrolIntervalMs, ScheduleRules.MinIntervalMs, ScheduleRules.MaxIntervalMs);
                        await grain.EnsurePatrolJobAsync(ScheduleActor.System(), new SchedulePatrolRequest { IntervalMs = interval, PayloadRef = "scope:patrol" }).ConfigureAwait(false);
                        _patrolRegistered.Add(team.TeamId);
                    }
                    catch (Exception ex) { _logger.LogDebug("[moss-team] schedule patrol ensure deferred team={Team} type={Type}", team.TeamId, ex.GetType().Name); }
                }
                var tick = await grain.TickAsync(ScheduleActor.System(), new ScheduleTickRequest { WorkerId = _options.WorkerId, MaxJobs = maxJobs, LeaseMs = leaseMs }).ConfigureAwait(false);
                foreach (var job in tick.Claimed)
                {
                    if (ct.IsCancellationRequested) return;
                    await DispatchAsync(grain, team.TeamId, job, ct).ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception ex) { _logger.LogDebug("[moss-team] schedule team tick failed team={Team} type={Type}", team.TeamId, ex.GetType().Name); }
        }
    }

    private async Task DispatchAsync(IScheduleGrain grain, string teamId, ScheduleDueJob job, CancellationToken ct)
    {
        var handlers = _handlers.Where(h => h.CanHandle(job.Kind)).ToList();
        if (handlers.Count == 0)
        {
            await TryFailAsync(grain, job, "no_handler").ConfigureAwait(false);
            return;
        }
        try
        {
            var previousTeamId = ScheduleDispatchContext.TeamId.Value;
            ScheduleDispatchContext.TeamId.Value = teamId;
            try
            {
            foreach (var handler in handlers) await handler.HandleAsync(job, ct).ConfigureAwait(false);
            await grain.CompleteJobAsync(ScheduleActor.System(), new ScheduleCompleteRequest { JobId = job.JobId, LeaseId = job.LeaseId, ResultCode = "handled" }).ConfigureAwait(false);
            }
            finally { ScheduleDispatchContext.TeamId.Value = previousTeamId; }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return;
        }
        catch (Exception ex)
        {
            var code = ex is ScheduleDispatchException dispatch && !string.IsNullOrWhiteSpace(dispatch.Code) ? dispatch.Code.Trim() : "handler_error";
            if (code.Length > ScheduleRules.MaxErrorCodeLength) code = code.Substring(0, ScheduleRules.MaxErrorCodeLength);
            await TryFailAsync(grain, job, code).ConfigureAwait(false);
            _logger.LogDebug("[moss-team] schedule job handler failed team={Team} job={JobId} kind={Kind} code={Code}", teamId, job.JobId, job.Kind, code);
        }
    }

    private static async Task TryFailAsync(IScheduleGrain grain, ScheduleDueJob job, string code)
    {
        try
        {
            await grain.FailJobAsync(ScheduleActor.System(), new ScheduleFailRequest { JobId = job.JobId, LeaseId = job.LeaseId, ErrorCode = code, Retryable = true }).ConfigureAwait(false);
        }
        catch (Exception)
        {
        }
    }
}
