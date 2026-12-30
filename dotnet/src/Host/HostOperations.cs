using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Orleans;

namespace DshMossTeam.Host;

public sealed class HostOperationsOptions
{
    public string OwnerToken { get; set; } = string.Empty;
    public bool EnableOutboxPumpWorker { get; set; }
    public int PumpIntervalMs { get; set; } = 1000;
    public int PumpMaxSources { get; set; } = 16;
    public int PumpMaxEvents { get; set; } = 128;
    public int PumpMaxBytes { get; set; } = OutboxPumpLimits.DefaultMaxBytes;
    public int PumpLeaseMs { get; set; } = 10_000;
    public int PumpCallTimeoutMs { get; set; } = 20_000;
    public int PumpFailureBackoffMs { get; set; } = 2000;
    public bool EnableSagaWorker { get; set; }
    public int SagaIntervalMs { get; set; } = 1000;
    public int SagaLeaseTtlMs { get; set; } = SubtreeSagaLimits.DefaultLeaseTtlMs;
    public int SagaCallTimeoutMs { get; set; } = 15_000;
    public bool EnableRetentionGc { get; set; }
    public int RetentionIntervalMs { get; set; } = 60_000;
    public int RetentionMaxTeamsPerCycle { get; set; } = 4;
    public List<string> RetentionTeamIds { get; set; } = new();
    public int RetentionCallTimeoutMs { get; set; } = 30_000;
    public int IntakeBarrierTimeoutMs { get; set; } = 1500;
    public int RestoreDrainTimeoutMs { get; set; } = 5000;
    public string WorkerId { get; set; } = "host-ops-" + Environment.ProcessId;

    public static HostOperationsOptions Production(string ownerToken) => new()
    {
        OwnerToken = ownerToken,
        EnableOutboxPumpWorker = true,
        EnableSagaWorker = true,
        EnableRetentionGc = true,
        PumpIntervalMs = 1000,
        SagaIntervalMs = 1000,
        RetentionIntervalMs = 60_000,
    };
}

public sealed class HostOwnerPrincipal
{
    public string OwnerSessionId { get; init; } = string.Empty;
}

public interface IHostOwnerAuthenticator
{
    Task<HostOwnerPrincipal?> AuthenticateAsync(HttpContext ctx, CancellationToken ct = default);
}

public sealed class C1OwnerTokenAuthenticator : IHostOwnerAuthenticator
{
    public const string OwnerSessionHeader = "X-Moss-Owner-Session-Id";
    private static readonly Regex OwnerSessionPattern = new("^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private readonly HostOperationsOptions _options;
    private readonly HooksOptions _hooks;

    public C1OwnerTokenAuthenticator(HostOperationsOptions options, HooksOptions hooks)
    {
        if (hooks is null) throw new ArgumentNullException(nameof(hooks));
        _options = options;
        _hooks = hooks;
    }

    public Task<HostOwnerPrincipal?> AuthenticateAsync(HttpContext ctx, CancellationToken ct = default)
    {
        var ip = ctx.Connection.RemoteIpAddress;
        if (ip is null || !IPAddress.IsLoopback(ip)) return Task.FromResult<HostOwnerPrincipal?>(null);
        var expected = _options.OwnerToken?.Trim() ?? "";
        if (expected.Length == 0) return Task.FromResult<HostOwnerPrincipal?>(null);
        if (TokenUtil.FixedEquals(_hooks.PanelToken, expected) || TokenUtil.FixedEquals(_hooks.AdminToken, expected) || TokenUtil.FixedEquals(_hooks.AdapterToken, expected))
            return Task.FromResult<HostOwnerPrincipal?>(null);
        var header = ctx.Request.Headers.Authorization.ToString();
        if (!header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) return Task.FromResult<HostOwnerPrincipal?>(null);
        var supplied = header["Bearer ".Length..].Trim();
        if (supplied.Length == 0 || !TokenUtil.FixedEquals(expected, supplied)) return Task.FromResult<HostOwnerPrincipal?>(null);
        var owner = ctx.Request.Headers[OwnerSessionHeader].ToString().Trim();
        if (!OwnerSessionPattern.IsMatch(owner)) return Task.FromResult<HostOwnerPrincipal?>(null);
        return Task.FromResult<HostOwnerPrincipal?>(new HostOwnerPrincipal { OwnerSessionId = owner });
    }
}

public sealed class HostOpsAuditor
{
    private readonly IHookAuditSink? _sink;
    public HostOpsAuditor(IHookAuditSink? sink = null) { _sink = sink; }

    public async Task<bool> RecordAsync(HostOwnerPrincipal? owner, string teamId, string op, string requestId, string? targetId, string phase, string toolCallId, string status, string outcome, string? errorCode, long startedAtMs, long? endedAtMs = null, int? itemCount = null, long? sizeBytes = null, string? idempotencyKey = null, CancellationToken ct = default)
    {
        if (_sink is null) return false;
        var ended = endedAtMs ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var session = owner?.OwnerSessionId ?? "anonymous";
        var toolName = "ops." + op;
        var context = new HookAuditContext
        {
            RequestId = requestId, HookName = "ops", TeamId = teamId, SessionId = session, Role = "unknown", Actor = "owner",
            ToolName = toolName, ToolCategory = "unknown", ToolCallId = toolCallId, CommandId = targetId, IdempotencyKey = idempotencyKey,
            OccurredAtMs = startedAtMs, Authority = null,
        };
        var candidate = new HookAuditToolCallCandidate
        {
            Context = context, ToolName = toolName, ToolCategory = "unknown", ToolCallId = toolCallId, CommandId = targetId,
            Status = status, Outcome = outcome, ErrorCode = errorCode, StartedAtMs = startedAtMs, EndedAtMs = ended,
            DurationMs = Math.Max(0, ended - startedAtMs), Attempts = 1, ResultItemCount = itemCount, ResultSizeBytes = sizeBytes, ResultTruncated = false,
        };
        try { await _sink.RecordToolCallAsync(candidate, ct).ConfigureAwait(false); return true; }
        catch { return false; }
    }
}

public sealed class HostOperationsCoordinator
{
    private sealed class TeamGate
    {
        public readonly SemaphoreSlim RestoreGate = new(1, 1);
        public int Paused;
        public int ActiveOps;
        public string? BlockedCode;
    }
    private readonly ConcurrentDictionary<string, TeamGate> _gates = new(StringComparer.Ordinal);
    private readonly object _admissionSync = new();
    private int _globalActiveOps;
    private TeamGate Gate(string teamId) => _gates.GetOrAdd(teamId, _ => new TeamGate());
    private bool AnyRestoreLocked()
    {
        foreach (var gate in _gates.Values) if (gate.Paused > 0 || gate.BlockedCode is not null) return true;
        return false;
    }
    public bool IsPaused(string teamId) { lock (_admissionSync) { var gate = Gate(teamId); return gate.Paused > 0 || gate.BlockedCode is not null; } }
    public bool IsBlocked(string teamId) { lock (_admissionSync) return Gate(teamId).BlockedCode is not null; }
    public string? BlockedCode(string teamId) { lock (_admissionSync) return Gate(teamId).BlockedCode; }
    public string? AnyBlockedCode
    {
        get
        {
            lock (_admissionSync) foreach (var gate in _gates.Values) if (gate.BlockedCode is not null) return gate.BlockedCode;
            return null;
        }
    }
    public void BlockTeam(string teamId, string code) { lock (_admissionSync) Gate(teamId).BlockedCode = code; }
    public void ClearBlock(string teamId) { lock (_admissionSync) Gate(teamId).BlockedCode = null; }
    public int ActiveOperations(string teamId) { lock (_admissionSync) return Gate(teamId).ActiveOps; }
    public int GlobalActiveOperations { get { lock (_admissionSync) return _globalActiveOps; } }
    public bool AnyRestoreInProgress
    {
        get
        {
            lock (_admissionSync) return AnyRestoreLocked();
        }
    }

    public bool TryBeginOperation(string teamId, out IDisposable lease)
    {
        lock (_admissionSync)
        {
            var gate = Gate(teamId);
            if (gate.Paused > 0 || gate.BlockedCode is not null) { lease = null!; return false; }
            gate.ActiveOps++;
            lease = new AdmissionLease(this, gate, false);
            return true;
        }
    }

    public bool TryBeginHttpOperation(string? teamId, out IDisposable lease)
    {
        lock (_admissionSync)
        {
            if (AnyRestoreLocked()) { lease = null!; return false; }
            if (teamId is null)
            {
                _globalActiveOps++;
                lease = new AdmissionLease(this, null, true);
                return true;
            }
            var gate = Gate(teamId);
            if (gate.Paused > 0 || gate.BlockedCode is not null) { lease = null!; return false; }
            gate.ActiveOps++;
            lease = new AdmissionLease(this, gate, false);
            return true;
        }
    }

    public async Task<bool> WaitForOperationsAsync(string teamId, int timeoutMs, CancellationToken ct = default)
    {
        var gate = Gate(teamId);
        var deadline = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Max(0, timeoutMs);
        while (true)
        {
            lock (_admissionSync) if (gate.ActiveOps == 0 && _globalActiveOps == 0) return true;
            if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= deadline) return false;
            await Task.Delay(10, ct).ConfigureAwait(false);
        }
    }

    private sealed class AdmissionLease : IDisposable
    {
        private readonly HostOperationsCoordinator _owner;
        private readonly TeamGate? _gate;
        private readonly bool _global;
        private int _released;
        public AdmissionLease(HostOperationsCoordinator owner, TeamGate? gate, bool global) { _owner = owner; _gate = gate; _global = global; }
        public void Dispose()
        {
            if (Interlocked.Exchange(ref _released, 1) != 0) return;
            lock (_owner._admissionSync)
            {
                if (_global) _owner._globalActiveOps--;
                else _gate!.ActiveOps--;
            }
        }
    }

    public async Task<IDisposable> BeginRestoreAsync(string teamId, CancellationToken ct = default)
    {
        var gate = Gate(teamId);
        await gate.RestoreGate.WaitAsync(ct).ConfigureAwait(false);
        lock (_admissionSync) gate.Paused++;
        return new PauseLease(this, gate);
    }

    private sealed class PauseLease : IDisposable
    {
        private readonly HostOperationsCoordinator _owner;
        private TeamGate? _gate;
        public PauseLease(HostOperationsCoordinator owner, TeamGate gate) { _owner = owner; _gate = gate; }
        public void Dispose()
        {
            var gate = Interlocked.Exchange(ref _gate, null);
            if (gate is null) return;
            lock (_owner._admissionSync) gate.Paused--;
            gate.RestoreGate.Release();
        }
    }
}

internal sealed class TrackedOperationLease : IDisposable
{
    private readonly IDisposable _lease;
    private int _released;
    private int _deferred;
    public TrackedOperationLease(IDisposable lease) { _lease = lease; }
    public bool Deferred => Volatile.Read(ref _deferred) != 0;
    public void Dispose() => Release();
    public void Release()
    {
        if (Interlocked.CompareExchange(ref _released, 1, 0) == 0) _lease.Dispose();
    }
    public void ReleaseWhenCompletes(Task task)
    {
        if (task.IsCompleted) { Release(); return; }
        Volatile.Write(ref _deferred, 1);
        _ = task.ContinueWith(_ => Release(), CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
    }
}

public sealed class HostOperationsRuntime
{
    private readonly ConcurrentDictionary<string, string> _lastErrors = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, long> _lastRuns = new(StringComparer.Ordinal);
    public void NoteRun(string worker, long atMs) => _lastRuns[worker] = atMs;
    public void NoteError(string worker, string code) { _lastRuns[worker] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); _lastErrors[worker] = code; }
    public IReadOnlyDictionary<string, object?> Snapshot() => new Dictionary<string, object?>
    {
        ["lastRuns"] = new Dictionary<string, long>(_lastRuns, StringComparer.Ordinal),
        ["lastErrors"] = new Dictionary<string, string>(_lastErrors, StringComparer.Ordinal),
    };
}

public sealed class HostOutboxPumpWorker : BackgroundService
{
    private readonly TeamRegistryProvider _registry;
    private readonly IGrainFactory _grains;
    private readonly ReadinessState _readiness;
    private readonly HostOperationsOptions _options;
    private readonly HostOperationsCoordinator _coordinator;
    private readonly HostOperationsRuntime _runtime;
    private readonly ILogger<HostOutboxPumpWorker> _logger;
    private readonly DebugPerfObserver? _perf;
    private readonly ConcurrentDictionary<string, (int Failures, long NextMs)> _backoff = new(StringComparer.Ordinal);

    public HostOutboxPumpWorker(TeamRegistryProvider registry, IGrainFactory grains, ReadinessState readiness, HostOperationsOptions options, HostOperationsCoordinator coordinator, HostOperationsRuntime runtime, ILogger<HostOutboxPumpWorker> logger, DebugPerfObserver? perf = null)
    {
        _registry = registry; _grains = grains; _readiness = readiness; _options = options; _coordinator = coordinator; _runtime = runtime; _logger = logger; _perf = perf?.Enabled == true ? perf : null;
    }

    public async Task<OutboxPumpCycleResult?> PumpTeamOnceAsync(string teamId, CancellationToken ct)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (_backoff.TryGetValue(teamId, out var state) && state.NextMs > now) return null;
        if (!_coordinator.TryBeginOperation(teamId, out var opLease)) return null;
        var tracked = new TrackedOperationLease(opLease);
        Task<OutboxPumpCycleResult>? pumpTask = null;
        var perfOn = _perf is not null;
        var perfStarted = perfOn ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        try
        {
            var pump = _grains.GetGrain<IOutboxPumpGrain>($"{TeamKeys.TeamKey(teamId)}/outbox-pump");
            var request = new OutboxPumpRequest
            {
                MaxSources = Math.Clamp(_options.PumpMaxSources, 1, OutboxPumpLimits.MaxSources),
                MaxEvents = Math.Clamp(_options.PumpMaxEvents, 1, OutboxPumpLimits.MaxEvents),
                MaxBytes = Math.Clamp(_options.PumpMaxBytes, OutboxPumpLimits.MinMaxBytes, OutboxPumpLimits.MaxMaxBytes),
                LeaseMs = Math.Clamp(_options.PumpLeaseMs, OutboxPumpLimits.MinLeaseMs, OutboxPumpLimits.MaxLeaseMs),
            };
            pumpTask = pump.PumpOnceAsync(request);
            var result = await pumpTask.WaitAsync(TimeSpan.FromMilliseconds(Math.Max(1000, _options.PumpCallTimeoutMs)), ct).ConfigureAwait(false);
            tracked.Release();
            _backoff.TryRemove(teamId, out _);
            _runtime.NoteRun("pump", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            if (perfOn) _perf!.Record("outbox", "pump-cycle", result.Failed > 0 ? "partial" : "ok", System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds, errors: result.Failed, rows: result.IngestedEvents, bytes: result.Pumped, backpressure: result.DeadLettered + result.Failed > 0 ? result.DeadLettered : 0);
            return result;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            if (pumpTask is not null) tracked.ReleaseWhenCompletes(pumpTask); else tracked.Release();
            throw;
        }
        catch (Exception ex)
        {
            if (pumpTask is not null) tracked.ReleaseWhenCompletes(pumpTask); else tracked.Release();
            var failures = _backoff.TryGetValue(teamId, out var prev) ? prev.Failures + 1 : 1;
            var delay = Math.Min(60_000, Math.Max(100, _options.PumpFailureBackoffMs) * (1 << Math.Min(4, failures - 1)));
            _backoff[teamId] = (failures, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + delay);
            _runtime.NoteError("pump", ex is TimeoutException ? "pump_timeout" : ex.GetType().Name);
            if (perfOn) _perf!.Record("outbox", "pump-cycle", ex is TimeoutException ? "timeout" : "failed", System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds, errors: ex is TimeoutException ? 0 : 1, timeouts: ex is TimeoutException ? 1 : 0, retries: failures - 1);
            _logger.LogDebug("[moss-team] pump team={Team} failure={Type} backoffMs={Delay}", teamId, ex is TimeoutException ? "pump_timeout" : ex.GetType().Name, delay);
            return null;
        }
        finally { if (!tracked.Deferred) tracked.Release(); }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await Task.Yield();
        if (!_options.EnableOutboxPumpWorker) return;
        var interval = Math.Clamp(_options.PumpIntervalMs, 50, 60_000);
        while (!stoppingToken.IsCancellationRequested && !_readiness.IsDraining)
        {
            try
            {
                if (_registry.Loaded && _readiness.IsWarmCompleted)
                {
                    foreach (var team in _registry.Current.Teams.Where(t => t.Enabled))
                    {
                        if (stoppingToken.IsCancellationRequested || _readiness.IsDraining) break;
                        await PumpTeamOnceAsync(team.TeamId, stoppingToken).ConfigureAwait(false);
                    }
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex) { _runtime.NoteError("pump", ex.GetType().Name); }
            try { await Task.Delay(interval, stoppingToken).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }
        }
    }
}

public sealed class HostSagaWorker : BackgroundService
{
    private readonly TeamRegistryProvider _registry;
    private readonly IGrainFactory _grains;
    private readonly ReadinessState _readiness;
    private readonly HostOperationsOptions _options;
    private readonly HostOperationsCoordinator _coordinator;
    private readonly HostOperationsRuntime _runtime;
    private readonly ILogger<HostSagaWorker> _logger;
    private readonly ConcurrentDictionary<string, long> _backoff = new(StringComparer.Ordinal);

    public HostSagaWorker(TeamRegistryProvider registry, IGrainFactory grains, ReadinessState readiness, HostOperationsOptions options, HostOperationsCoordinator coordinator, HostOperationsRuntime runtime, ILogger<HostSagaWorker> logger)
    {
        _registry = registry; _grains = grains; _readiness = readiness; _options = options; _coordinator = coordinator; _runtime = runtime; _logger = logger;
    }

    public async Task<int> AdvanceTeamOnceAsync(string teamId, CancellationToken ct)
    {
        if (!_coordinator.TryBeginOperation(teamId, out var opLease)) return 0;
        var tracked = new TrackedOperationLease(opLease);
        var count = 0;
        Task? activeTask = null;
        try
        {
            var index = _grains.GetGrain<ISubtreeSagaIndexGrain>(SubtreeSagaKeys.IndexKey(teamId));
            var listTask = index.ListAsync(DiscussionActor.System());
            activeTask = listTask;
            var keys = await listTask.WaitAsync(TimeSpan.FromMilliseconds(Math.Max(1000, _options.SagaCallTimeoutMs)), ct).ConfigureAwait(false);
            activeTask = null;
            foreach (var key in keys)
            {
                if (ct.IsCancellationRequested) break;
                var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                if (_backoff.TryGetValue(key, out var next) && next > now) continue;
                Task<SubtreeSagaSummary>? advanceTask = null;
                try
                {
                    var saga = _grains.GetGrain<ISubtreeSagaGrain>(key);
                    advanceTask = saga.AdvanceAsync(DiscussionActor.System(), new SubtreeSagaAdvanceRequest { WorkerId = _options.WorkerId, LeaseTtlMs = Math.Clamp(_options.SagaLeaseTtlMs, 1000, SubtreeSagaLimits.MaxLeaseTtlMs) });
                    activeTask = advanceTask;
                    var summary = await advanceTask.WaitAsync(TimeSpan.FromMilliseconds(Math.Max(1000, _options.SagaCallTimeoutMs)), ct).ConfigureAwait(false);
                    activeTask = null;
                    if (summary.Phase is SubtreeSagaPhases.Completed or SubtreeSagaPhases.Cancelled or SubtreeSagaPhases.Conflict or SubtreeSagaPhases.DeadLetter)
                    {
                        _backoff.TryRemove(key, out _);
                        continue;
                    }
                    count++;
                    if (summary.Outcome is "noop" or "none") _backoff[key] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Max(250, _options.SagaIntervalMs);
                    else _backoff.TryRemove(key, out _);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    if (advanceTask is not null) tracked.ReleaseWhenCompletes(advanceTask); else if (activeTask is not null) tracked.ReleaseWhenCompletes(activeTask);
                    throw;
                }
                catch (Exception ex)
                {
                    if (advanceTask is not null && !advanceTask.IsCompleted) tracked.ReleaseWhenCompletes(advanceTask);
                    _backoff[key] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Clamp(_options.SagaIntervalMs * 2, 250, 60_000);
                    _runtime.NoteError("saga", ex is TimeoutException ? "saga_timeout" : ex.GetType().Name);
                    _logger.LogDebug("[moss-team] saga advance skipped team={Team} type={Type}", teamId, ex is TimeoutException ? "saga_timeout" : ex.GetType().Name);
                    if (tracked.Deferred) break;
                }
            }
            if (!tracked.Deferred) tracked.Release();
            _runtime.NoteRun("saga", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            if (activeTask is not null) tracked.ReleaseWhenCompletes(activeTask); else tracked.Release();
            throw;
        }
        catch (Exception ex)
        {
            if (activeTask is not null) tracked.ReleaseWhenCompletes(activeTask); else tracked.Release();
            _runtime.NoteError("saga", ex is TimeoutException ? "saga_timeout" : ex.GetType().Name);
            _logger.LogDebug("[moss-team] saga index failed team={Team} type={Type}", teamId, ex is TimeoutException ? "saga_timeout" : ex.GetType().Name);
        }
        finally { if (!tracked.Deferred) tracked.Release(); }
        return count;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await Task.Yield();
        if (!_options.EnableSagaWorker) return;
        var interval = Math.Clamp(_options.SagaIntervalMs, 50, 60_000);
        while (!stoppingToken.IsCancellationRequested && !_readiness.IsDraining)
        {
            try
            {
                if (_registry.Loaded && _readiness.IsWarmCompleted)
                {
                    foreach (var team in _registry.Current.Teams.Where(t => t.Enabled))
                    {
                        if (stoppingToken.IsCancellationRequested || _readiness.IsDraining) break;
                        await AdvanceTeamOnceAsync(team.TeamId, stoppingToken).ConfigureAwait(false);
                    }
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex) { _runtime.NoteError("saga", ex.GetType().Name); }
            try { await Task.Delay(interval, stoppingToken).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }
        }
    }
}

public sealed class HostRetentionGcWorker : BackgroundService
{
    private readonly TeamRegistryProvider _registry;
    private readonly ReadinessState _readiness;
    private readonly HostOperationsOptions _options;
    private readonly HostOperationsCoordinator _coordinator;
    private readonly HostOperationsRuntime _runtime;
    private readonly ILogger<HostRetentionGcWorker> _logger;
    private readonly IGrainFactory _grains;
    private RetentionGcCoordinator? _coordinatorGc;
    private string _signature = "";

    public HostRetentionGcWorker(TeamRegistryProvider registry, IGrainFactory grains, ReadinessState readiness, HostOperationsOptions options, HostOperationsCoordinator coordinator, HostOperationsRuntime runtime, ILogger<HostRetentionGcWorker> logger)
    {
        _registry = registry; _grains = grains; _readiness = readiness; _options = options; _coordinator = coordinator; _runtime = runtime; _logger = logger;
    }

    public async Task<RetentionGcCycleResult?> RunOnceAsync(CancellationToken ct)
    {
        if (!_options.EnableRetentionGc) return null;
        if (!_registry.Loaded) return null;
        var whitelist = _options.RetentionTeamIds?.Where(x => !string.IsNullOrWhiteSpace(x)).ToHashSet(StringComparer.Ordinal);
        var filter = whitelist is { Count: > 0 } ? whitelist : null;
        var teams = _registry.Current.Teams.Where(t => t.Enabled && (filter is null || filter.Contains(t.TeamId))).Select(t => t.TeamId).OrderBy(x => x, StringComparer.Ordinal).ToList();
        if (teams.Count == 0) return null;
        foreach (var teamId in teams)
        {
            try { await RetentionReaderPinRegistrar.PinProjectionAsync(_grains, teamId, null, ct).ConfigureAwait(false); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception ex) { _runtime.NoteError("retention_pin", ex.GetType().Name); _logger.LogDebug("[moss-team] retention projection pin skipped team={Team} type={Type}", teamId, ex.GetType().Name); }
            try
            {
                if (_coordinator.TryBeginOperation(teamId, out var pumpGcLease))
                {
                    try { await _grains.GetGrain<IOutboxPumpGrain>($"{TeamKeys.TeamKey(teamId)}/outbox-pump").GarbageCollectAsync().ConfigureAwait(false); }
                    finally { pumpGcLease.Dispose(); }
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception ex) { _runtime.NoteError("outbox_pump_gc", ex.GetType().Name); _logger.LogDebug("[moss-team] outbox pump gc skipped team={Team} type={Type}", teamId, ex.GetType().Name); }
        }
        var leases = new List<TrackedOperationLease>();
        foreach (var teamId in teams)
        {
            if (!_coordinator.TryBeginOperation(teamId, out var lease))
            {
                foreach (var held in leases) held.Release();
                return null;
            }
            leases.Add(new TrackedOperationLease(lease));
        }
        Task<RetentionGcCycleResult>? cycleTask = null;
        var signature = string.Join(",", teams);
        if (_coordinatorGc is null || signature != _signature)
        {
            _coordinatorGc = new RetentionGcCoordinator(_grains, new RetentionGcOptions { Teams = teams, MaxTeamsPerCycle = Math.Clamp(_options.RetentionMaxTeamsPerCycle, 1, 64) });
            _signature = signature;
        }
        try
        {
            cycleTask = _coordinatorGc.RunCycleAsync(ct);
            var result = await cycleTask.WaitAsync(TimeSpan.FromMilliseconds(Math.Max(1000, _options.RetentionCallTimeoutMs)), ct).ConfigureAwait(false);
            foreach (var held in leases) held.Release();
            _runtime.NoteRun("retention", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            return result;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            if (cycleTask is not null) foreach (var held in leases) held.ReleaseWhenCompletes(cycleTask); else foreach (var held in leases) held.Release();
            throw;
        }
        catch (Exception ex)
        {
            if (cycleTask is not null) foreach (var held in leases) held.ReleaseWhenCompletes(cycleTask); else foreach (var held in leases) held.Release();
            _runtime.NoteError("retention", ex.GetType().Name);
            _logger.LogDebug("[moss-team] retention gc skipped type={Type}", ex.GetType().Name);
            return null;
        }
        finally { foreach (var held in leases) if (!held.Deferred) held.Release(); }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await Task.Yield();
        if (!_options.EnableRetentionGc) return;
        var interval = Math.Clamp(_options.RetentionIntervalMs, 100, 3_600_000);
        while (!stoppingToken.IsCancellationRequested && !_readiness.IsDraining)
        {
            try { if (_registry.Loaded && _readiness.IsWarmCompleted) await RunOnceAsync(stoppingToken).ConfigureAwait(false); }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex) { _runtime.NoteError("retention", ex.GetType().Name); }
            try { await Task.Delay(interval, stoppingToken).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }
        }
    }
}

public sealed class HostRestoreExecutionResult
{
    public bool AlreadyApplied { get; init; }
    public bool RecoveredInvalidation { get; init; }
    public TeamOpsRestoreResult? Result { get; init; }
    public TeamOpsRecoveryState? Recovery { get; init; }
}

public interface IHostSessionInvalidator
{
    Task InvalidateAsync(string teamId, CancellationToken ct = default);
}

public sealed class HostSessionInvalidator : IHostSessionInvalidator
{
    private readonly AuthoritySnapshotCache _authorityCache;
    private readonly SessionTokenRegistry _sessionTokens;
    public HostSessionInvalidator(AuthoritySnapshotCache authorityCache, SessionTokenRegistry sessionTokens)
    {
        _authorityCache = authorityCache;
        _sessionTokens = sessionTokens;
    }
    public Task InvalidateAsync(string teamId, CancellationToken ct = default)
    {
        _authorityCache.Invalidate(teamId);
        _sessionTokens.RotateAll();
        return Task.CompletedTask;
    }
}

public sealed class HostRestoreOrchestrator
{
    private readonly TeamOpsService _ops;
    private readonly HostOperationsCoordinator _coordinator;
    private readonly TeamOpsBarrier _barrier;
    private readonly IHostSessionInvalidator _invalidations;
    private readonly IGrainFactory _grains;
    private readonly HostOperationsOptions _options;
    private readonly ILogger<HostRestoreOrchestrator> _logger;

    public HostRestoreOrchestrator(TeamOpsService ops, HostOperationsCoordinator coordinator, TeamOpsBarrier barrier, IGrainFactory grains, HostOperationsOptions options, ILogger<HostRestoreOrchestrator> logger, IHostSessionInvalidator invalidations)
    {
        _ops = ops; _coordinator = coordinator; _barrier = barrier; _grains = grains; _options = options; _logger = logger; _invalidations = invalidations;
    }

    private async Task ForceActivationAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        await _grains.GetGrain<IManagementGrain>(0).ForceActivationCollection(TimeSpan.Zero).ConfigureAwait(false);
    }

    private async Task RunSecurityInvalidationAsync(string teamId, CancellationToken ct)
    {
        try
        {
            await _invalidations.InvalidateAsync(teamId, ct).ConfigureAwait(false);
            await ForceActivationAsync(ct).ConfigureAwait(false);
        }
        catch
        {
            _coordinator.BlockTeam(teamId, "restore_security_invalidation_failed");
            throw new TeamOpsException("restore_security_invalidation_failed", "restore security invalidation failed; team remains blocked for reconciliation", 503, true);
        }
    }

    public async Task<HostRestoreExecutionResult> ApplyAsync(string teamId, string backupId, bool confirm, string? confirmTeamId, CancellationToken ct)
    {
        if (!confirm) throw new TeamOpsException("restore_confirm_required", "restore requires explicit confirm", 400);
        if (confirmTeamId is not null && !string.Equals(confirmTeamId, teamId, StringComparison.Ordinal)) throw new TeamOpsException("restore_team_mismatch", "confirmTeamId mismatch", 400);
        using var pause = await _coordinator.BeginRestoreAsync(teamId, ct).ConfigureAwait(false);
        if (_coordinator.IsBlocked(teamId))
        {
            await RunSecurityInvalidationAsync(teamId, ct).ConfigureAwait(false);
            _coordinator.ClearBlock(teamId);
            return new HostRestoreExecutionResult { AlreadyApplied = true, RecoveredInvalidation = true, Recovery = await _ops.GetRecoveryStateAsync(teamId, ct).ConfigureAwait(false) };
        }
        var recovery = await _ops.GetRecoveryStateAsync(teamId, ct).ConfigureAwait(false);
        if (recovery is not null && !string.Equals(recovery.Phase, "active", StringComparison.Ordinal))
            throw new TeamOpsException(recovery.Phase == "rollback_failed" ? "restore_rollback_failed" : "restore_in_progress", "restore is not committed; operator reconciliation required", recovery.Phase == "rollback_failed" ? 503 : 409, false);
        if (recovery is not null && string.Equals(recovery.Phase, "active", StringComparison.Ordinal) && string.Equals(recovery.BackupId, backupId, StringComparison.Ordinal))
            return new HostRestoreExecutionResult { AlreadyApplied = true, Recovery = recovery };
        var deadline = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Max(100, _options.RestoreDrainTimeoutMs);
        while (_barrier.ActiveWrites(teamId) > 0 || _coordinator.ActiveOperations(teamId) > 0 || _coordinator.GlobalActiveOperations > 0)
        {
            if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= deadline) throw new TeamOpsException("restore_drain_timeout", "in-flight operations did not drain", 503, true);
            await Task.Delay(25, ct).ConfigureAwait(false);
        }
        try
        {
            await ForceActivationAsync(ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { throw new TeamOpsException("restore_deactivation_failed", "grain deactivation failed before restore", 503, true); }
        var result = await _ops.ApplyRestoreAsync(teamId, backupId, new TeamOpsRestoreRequest { Confirm = true, ConfirmTeamId = teamId }, ct).ConfigureAwait(false);
        await RunSecurityInvalidationAsync(teamId, ct).ConfigureAwait(false);
        _coordinator.ClearBlock(teamId);
        return new HostRestoreExecutionResult { Result = result, Recovery = await _ops.GetRecoveryStateAsync(teamId, ct).ConfigureAwait(false) };
    }
}

public static class HostOperationsHosting
{
    public static IServiceCollection AddDshMossTeamHostOperations(this IServiceCollection services)
    {
        services.TryAddSingleton<HostOperationsOptions>();
        services.TryAddSingleton<HostOperationsCoordinator>();
        services.TryAddSingleton<HostOperationsRuntime>();
        services.TryAddSingleton<TeamOpsBarrier>();
        services.TryAddSingleton<TeamOpsService>(sp => new TeamOpsService(
            sp.GetRequiredService<TeamDatabaseManager>(), sp.GetRequiredService<TeamRegistryProvider>(), sp.GetRequiredService<DshMossTeamOptions>(),
            sp.GetRequiredService<TeamOpsBarrier>(), sp.GetRequiredService<IGrainFactory>(), null, null, sp.GetRequiredService<Orleans.Serialization.Serializer>()));
        services.TryAddSingleton<AttachmentStorageOptions>();
        services.TryAddSingleton<AttachmentMaintenanceService>(sp => new AttachmentMaintenanceService(
            sp.GetRequiredService<IGrainFactory>(), sp.GetRequiredService<TeamRegistryProvider>(), sp.GetRequiredService<TeamOpsBarrier>(),
            sp.GetService<AttachmentStorageOptions>(), null, sp.GetRequiredService<Orleans.Serialization.Serializer>()));
        services.TryAddSingleton<IHostOwnerAuthenticator, C1OwnerTokenAuthenticator>();
        services.TryAddSingleton<IHostSessionInvalidator, HostSessionInvalidator>();
        services.TryAddSingleton<HostOpsAuditor>();
        services.TryAddSingleton<HostRestoreOrchestrator>();
        services.AddHostedService<HostOutboxPumpWorker>();
        services.AddHostedService<HostSagaWorker>();
        services.AddHostedService<HostRetentionGcWorker>();
        return services;
    }

    public static async Task<DiscussionActor?> ResolveOwnerAttachmentActorAsync(HttpContext ctx)
    {
        var auth = ctx.RequestServices.GetService<IHostOwnerAuthenticator>();
        if (auth is null) return null;
        var owner = await auth.AuthenticateAsync(ctx, ctx.RequestAborted).ConfigureAwait(false);
        if (owner is null || string.IsNullOrWhiteSpace(owner.OwnerSessionId)) return null;
        var rawTeamId = ctx.Request.RouteValues["teamId"]?.ToString() ?? "";
        string teamId;
        try { teamId = TeamPathPolicy.ValidateTeamId(rawTeamId); }
        catch { return DiscussionActor.User(owner.OwnerSessionId); }
        var cache = ctx.RequestServices.GetService<AuthoritySnapshotCache>();
        if (cache is not null && cache.TryGetWarmSnapshot(teamId, out var snapshot) && snapshot is not null
            && string.Equals(snapshot.LeaderSessionId, owner.OwnerSessionId, StringComparison.Ordinal))
            return DiscussionActor.Session(owner.OwnerSessionId);
        return DiscussionActor.User(owner.OwnerSessionId);
    }
}
