using System.Text.RegularExpressions;
using DshMossTeam.Platform;
using Orleans;
using Orleans.Runtime;

namespace DshMossTeam.Platform;

public static class RetentionReaderPinRules
{
    public const int MaxPinsPerTeam = 256;
    public const int MinTtlMs = 1000;
    public const int MaxTtlMs = 300000;
    public const int DefaultTtlMs = 30000;
    public const int MaxReaderIdLength = 128;
    public const int MaxIncarnationLength = 128;
    public const int MaxOwnerSessionLength = 128;
    public const int MaxReaderKindLength = 32;
    private static readonly Regex SafeId = new("^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$", RegexOptions.Compiled);
    public static readonly string[] Kinds = ["snapshot", "list", "tree", "longpoll", "cursor", "reader"];

    public static bool IsSafeId(string? value) => !string.IsNullOrEmpty(value) && value.Length <= MaxReaderIdLength && SafeId.IsMatch(value);

    public static void ValidateRequest(RetentionReaderPinRequest request)
    {
        if (request is null || !IsSafeId(request.ReaderId)) throw new OutboxContractException("invalid_reader_id", "readerId is invalid", retryable: false);
        if (string.IsNullOrWhiteSpace(request.Kind) || request.Kind.Length > MaxReaderKindLength || !Kinds.Contains(request.Kind, StringComparer.Ordinal))
            throw new OutboxContractException("invalid_pin_kind", "reader kind is invalid", retryable: false);
        if (string.IsNullOrWhiteSpace(request.Incarnation) || request.Incarnation.Length > MaxIncarnationLength || request.Incarnation.Any(char.IsControl))
            throw new OutboxContractException("invalid_incarnation", "incarnation is invalid", retryable: false);
        if (request.CursorSinceFeedSeq < 0) throw new OutboxContractException("invalid_cursor", "cursor must be non-negative", retryable: false);
        if (request.TtlMs < MinTtlMs || request.TtlMs > MaxTtlMs) throw new OutboxContractException("invalid_ttl", "ttl is out of range", retryable: false);
        if (request.OwnerSession is { Length: > MaxOwnerSessionLength } || request.OwnerSession is not null && !IsSafeId(request.OwnerSession))
            throw new OutboxContractException("invalid_owner_session", "ownerSession is invalid", retryable: false);
    }
}

public static class RetentionReaderPinTestHooks
{
    public static Func<string, TeamEventFeedStatus?>? FeedStatusOverride { get; set; }
    public static bool ThrowOnWatermark { get; set; }
}

[GenerateSerializer]
public sealed class RetentionReaderPinRequest
{
    [Id(0)] public string ReaderId { get; set; } = "";
    [Id(1)] public string Kind { get; set; } = "snapshot";
    [Id(2)] public string Incarnation { get; set; } = "";
    [Id(3)] public long CursorSinceFeedSeq { get; set; }
    [Id(4)] public int TtlMs { get; set; } = RetentionReaderPinRules.DefaultTtlMs;
    [Id(5)] public string? OwnerSession { get; set; }
    [Id(6)] public long? NowMs { get; set; }
}

[GenerateSerializer]
public sealed class RetentionReaderPin
{
    [Id(0)] public string ReaderId { get; set; } = "";
    [Id(1)] public string Kind { get; set; } = "snapshot";
    [Id(2)] public string Incarnation { get; set; } = "";
    [Id(3)] public long CursorSinceFeedSeq { get; set; }
    [Id(4)] public int TtlMs { get; set; }
    [Id(5)] public long UpdatedAtMs { get; set; }
    [Id(6)] public long ExpiresAtMs { get; set; }
    [Id(7)] public string? OwnerSession { get; set; }
}

[GenerateSerializer]
public sealed class RetentionReaderPinAck
{
    [Id(0)] public string ReaderId { get; set; } = "";
    [Id(1)] public bool Removed { get; set; }
    [Id(2)] public bool AlreadyAbsent { get; set; }
    [Id(3)] public int ActivePinCount { get; set; }
}

[GenerateSerializer]
public sealed class RetentionReaderPinWatermark
{
    [Id(0)] public string Status { get; set; } = "unknown";
    [Id(1)] public string Incarnation { get; set; } = "";
    [Id(2)] public long FeedSeq { get; set; }
    [Id(3)] public long RetentionFloorSeq { get; set; } = 1;
    [Id(4)] public int ActivePinCount { get; set; }
    [Id(5)] public long? MinActiveCursorSinceFeedSeq { get; set; }
    [Id(6)] public long? SafeWatermarkCandidateFeedSeq { get; set; }
    [Id(7)] public bool HasKnownReaderForIncarnation { get; set; }
    [Id(8)] public int ExpiredRemoved { get; set; }
    [Id(9)] public int StaleIncarnationRemoved { get; set; }
    [Id(10)] public long ObservedAtMs { get; set; }
    [Id(11)] public string? Diagnostic { get; set; }
    [Id(12)] public List<RetentionReaderPin> Pins { get; set; } = new();
}

[GenerateSerializer]
public sealed class RetentionReaderPinState
{
    [Id(0)] public List<RetentionReaderPin> Pins { get; set; } = new();
    [Id(1)] public string? LastRegisteredIncarnation { get; set; }
    [Id(2)] public long Revision { get; set; }
    [Id(3)] public long LastCleanupAtMs { get; set; }
}

public interface IRetentionReaderPinGrain : IGrainWithStringKey
{
    Task<RetentionReaderPin> RegisterAsync(RetentionReaderPinRequest request);
    Task<RetentionReaderPin> HeartbeatAsync(RetentionReaderPinRequest request);
    Task<RetentionReaderPin> UpdateAsync(RetentionReaderPinRequest request);
    Task<RetentionReaderPinAck> UnregisterAsync(string readerId, string incarnation, string? ownerSession = null);
    Task<RetentionReaderPinWatermark> GetWatermarkAsync(long? nowMs = null);
    Task<RetentionReaderPinWatermark> CleanupExpiredAsync(long? nowMs = null);
}

public static class RetentionKeys
{
    public static string ReaderPinsKey(string teamId) => $"{TeamKeys.TeamKey(teamId)}/retention-readers";
}

public static class RetentionReaderPinRegistrar
{
    public const string ProjectionReaderId = "projection:card-index";
    public const string ProjectionReaderKind = "cursor";

    public static async Task<RetentionReaderPin?> PinProjectionAsync(IGrainFactory grains, string teamId, long? nowMs = null, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(teamId) || teamId.Length > 128 || teamId.Any(char.IsControl)) return null;
        ct.ThrowIfCancellationRequested();
        var feed = grains.GetGrain<ITeamEventFeedGrain>(TeamKeys.EventsFeedKey(teamId));
        var status = await feed.GetStatusAsync().ConfigureAwait(false);
        if (status is null || string.IsNullOrEmpty(status.Incarnation)) return null;
        var floor = status.RetentionFloorSeq <= 0 ? 1 : status.RetentionFloorSeq;
        var indexStatus = await grains.GetGrain<ITaskCardIndexGrain>(TaskCardIndexOps.Key(teamId)).GetStatusAsync().ConfigureAwait(false);
        long cursor;
        if (indexStatus is null || !indexStatus.Built || !string.Equals(indexStatus.FeedIncarnation, status.Incarnation, StringComparison.Ordinal))
            cursor = Math.Max(0, floor - 1);
        else
            cursor = Math.Min(Math.Max(0, indexStatus.ThroughFeedSeq), status.FeedSeq);
        if (cursor < floor - 1) cursor = Math.Max(0, floor - 1);
        ct.ThrowIfCancellationRequested();
        var pins = grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey(teamId));
        var request = new RetentionReaderPinRequest
        {
            ReaderId = ProjectionReaderId, Kind = ProjectionReaderKind, Incarnation = status.Incarnation, CursorSinceFeedSeq = cursor,
            TtlMs = RetentionReaderPinRules.MaxTtlMs, NowMs = nowMs,
        };
        try { return await pins.UpdateAsync(request).ConfigureAwait(false); }
        catch (OutboxContractException) { return await pins.RegisterAsync(request).ConfigureAwait(false); }
    }
}

public sealed class RetentionReaderPinGrain : Grain, IRetentionReaderPinGrain
{
    private readonly IPersistentState<RetentionReaderPinState> _state;
    private readonly IGrainFactory _grains;
    private readonly SemaphoreSlim _gate = new(1, 1);

    public RetentionReaderPinGrain([PersistentState("retentionReaderPins")] IPersistentState<RetentionReaderPinState> state, IGrainFactory grains)
    {
        _state = state;
        _grains = grains;
    }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private string FeedKey => TeamKeys.EventsFeedKey(TeamId);
    private static long ClockMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static RetentionReaderPinState Clone(RetentionReaderPinState? state) => new()
    {
        Pins = (state?.Pins ?? new List<RetentionReaderPin>()).Select(CopyPin).ToList(),
        LastRegisteredIncarnation = state?.LastRegisteredIncarnation,
        Revision = state?.Revision ?? 0,
        LastCleanupAtMs = state?.LastCleanupAtMs ?? 0,
    };

    private static RetentionReaderPin CopyPin(RetentionReaderPin pin) => new()
    {
        ReaderId = pin.ReaderId, Kind = pin.Kind, Incarnation = pin.Incarnation, CursorSinceFeedSeq = pin.CursorSinceFeedSeq,
        TtlMs = pin.TtlMs, UpdatedAtMs = pin.UpdatedAtMs, ExpiresAtMs = pin.ExpiresAtMs, OwnerSession = pin.OwnerSession,
    };

    private static int CleanupState(RetentionReaderPinState state, long now, string? currentIncarnation, out int expired, out int staleIncarnation)
    {
        state.Pins ??= new List<RetentionReaderPin>();
        var beforeExpired = state.Pins.Count;
        state.Pins.RemoveAll(pin => pin.ExpiresAtMs <= now);
        expired = beforeExpired - state.Pins.Count;
        var beforeStale = state.Pins.Count;
        if (!string.IsNullOrEmpty(currentIncarnation)) state.Pins.RemoveAll(pin => !string.Equals(pin.Incarnation, currentIncarnation, StringComparison.Ordinal));
        staleIncarnation = beforeStale - state.Pins.Count;
        state.LastCleanupAtMs = now;
        return expired + staleIncarnation;
    }

    private async Task<TeamEventFeedStatus?> ReadFeedStatusAsync()
    {
        try
        {
            var overrideStatus = RetentionReaderPinTestHooks.FeedStatusOverride?.Invoke(TeamId);
            if (overrideStatus is not null) return overrideStatus;
            return await _grains.GetGrain<ITeamEventFeedGrain>(FeedKey).GetStatusAsync().ConfigureAwait(true);
        }
        catch
        {
            return null;
        }
    }

    private async Task<TeamEventFeedStatus> RequireFeedStatusAsync()
    {
        var status = await ReadFeedStatusAsync().ConfigureAwait(true);
        if (status is null || string.IsNullOrEmpty(status.Incarnation))
            throw new OutboxContractException("feed_unavailable", "feed status unavailable for reader pin", retryable: true);
        return status;
    }

    private static void ValidateCursorAgainstFeed(RetentionReaderPinRequest request, TeamEventFeedStatus feed)
    {
        if (!string.Equals(request.Incarnation, feed.Incarnation, StringComparison.Ordinal))
            throw new OutboxContractException("incarnation_mismatch", "reader pin incarnation does not match current feed", retryable: false);
        if (request.CursorSinceFeedSeq > feed.FeedSeq)
            throw new OutboxContractException("invalid_cursor", "cursor exceeds current feed sequence", retryable: false);
        var floor = feed.RetentionFloorSeq <= 0 ? 1 : feed.RetentionFloorSeq;
        if (request.CursorSinceFeedSeq < floor - 1)
            throw new OutboxContractException(TeamEventErrorCodes.RetentionCompacted, "cursor predates retention floor; full snapshot required", retryable: false, details: "fullSnapshotRequired");
    }

    private async Task<RetentionReaderPin> RegisterCoreAsync(RetentionReaderPinRequest request, bool heartbeatOnly, bool updateOnly)
    {
        request ??= new RetentionReaderPinRequest();
        RetentionReaderPinRules.ValidateRequest(request);
        var feed = await RequireFeedStatusAsync().ConfigureAwait(true);
        ValidateCursorAgainstFeed(request, feed);
        await _gate.WaitAsync().ConfigureAwait(true);
        try
        {
            var previous = Clone(_state.State);
            var next = Clone(_state.State);
            var now = request.NowMs ?? ClockMs;
            CleanupState(next, now, feed.Incarnation, out _, out _);
            var existing = next.Pins.FirstOrDefault(p => string.Equals(p.ReaderId, request.ReaderId, StringComparison.Ordinal));
            if (existing is not null && !string.IsNullOrEmpty(existing.OwnerSession) && !string.IsNullOrEmpty(request.OwnerSession)
                && !string.Equals(existing.OwnerSession, request.OwnerSession, StringComparison.Ordinal))
                throw new OutboxContractException("forbidden", "reader pin owner mismatch", retryable: false);
            if ((heartbeatOnly || updateOnly) && existing is null)
                throw new OutboxContractException("pin_not_found", heartbeatOnly ? "reader pin not found or expired; register again" : "reader pin not found", retryable: false);
            if (existing is null && next.Pins.Count >= RetentionReaderPinRules.MaxPinsPerTeam)
                throw new OutboxContractException("pin_capacity_exceeded", "reader pin capacity reached", retryable: false);
            var pin = new RetentionReaderPin
            {
                ReaderId = request.ReaderId, Kind = request.Kind, Incarnation = feed.Incarnation, CursorSinceFeedSeq = request.CursorSinceFeedSeq,
                TtlMs = request.TtlMs, UpdatedAtMs = now, ExpiresAtMs = now + request.TtlMs,
                OwnerSession = !string.IsNullOrEmpty(request.OwnerSession) ? request.OwnerSession : existing?.OwnerSession,
            };
            next.Pins.RemoveAll(p => string.Equals(p.ReaderId, request.ReaderId, StringComparison.Ordinal));
            next.Pins.Add(pin);
            next.LastRegisteredIncarnation = feed.Incarnation;
            next.Revision++;
            _state.State = next;
            try { await _state.WriteStateAsync().ConfigureAwait(true); }
            catch
            {
                _state.State = previous;
                throw new OutboxContractException("pin_store_unavailable", "reader pin store write failed", retryable: true);
            }
            return CopyPin(pin);
        }
        finally { _gate.Release(); }
    }

    public Task<RetentionReaderPin> RegisterAsync(RetentionReaderPinRequest request) => RegisterCoreAsync(request, heartbeatOnly: false, updateOnly: false);
    public Task<RetentionReaderPin> HeartbeatAsync(RetentionReaderPinRequest request) => RegisterCoreAsync(request, heartbeatOnly: true, updateOnly: false);
    public Task<RetentionReaderPin> UpdateAsync(RetentionReaderPinRequest request) => RegisterCoreAsync(request, heartbeatOnly: false, updateOnly: true);

    public async Task<RetentionReaderPinAck> UnregisterAsync(string readerId, string incarnation, string? ownerSession = null)
    {
        if (!RetentionReaderPinRules.IsSafeId(readerId)) throw new OutboxContractException("invalid_reader_id", "readerId is invalid", retryable: false);
        if (string.IsNullOrWhiteSpace(incarnation) || incarnation.Length > RetentionReaderPinRules.MaxIncarnationLength)
            throw new OutboxContractException("invalid_incarnation", "incarnation is invalid", retryable: false);
        if (ownerSession is not null && !RetentionReaderPinRules.IsSafeId(ownerSession))
            throw new OutboxContractException("invalid_owner_session", "ownerSession is invalid", retryable: false);
        await _gate.WaitAsync().ConfigureAwait(true);
        try
        {
            var previous = Clone(_state.State);
            var next = Clone(_state.State);
            var existing = next.Pins.FirstOrDefault(p => string.Equals(p.ReaderId, readerId, StringComparison.Ordinal));
            if (existing is null)
                return new RetentionReaderPinAck { ReaderId = readerId, AlreadyAbsent = true, ActivePinCount = next.Pins.Count };
            if (!string.Equals(existing.Incarnation, incarnation, StringComparison.Ordinal))
                return new RetentionReaderPinAck { ReaderId = readerId, AlreadyAbsent = false, ActivePinCount = next.Pins.Count };
            if (!string.IsNullOrEmpty(existing.OwnerSession) && !string.IsNullOrEmpty(ownerSession) && !string.Equals(existing.OwnerSession, ownerSession, StringComparison.Ordinal))
                throw new OutboxContractException("forbidden", "reader pin owner mismatch", retryable: false);
            next.Pins.Remove(existing);
            next.Revision++;
            _state.State = next;
            try { await _state.WriteStateAsync().ConfigureAwait(true); }
            catch
            {
                _state.State = previous;
                throw new OutboxContractException("pin_store_unavailable", "reader pin store write failed", retryable: true);
            }
            return new RetentionReaderPinAck { ReaderId = readerId, Removed = true, ActivePinCount = next.Pins.Count };
        }
        finally { _gate.Release(); }
    }

    private static RetentionReaderPinWatermark Unknown(long now, string? diagnostic, TeamEventFeedStatus? feed = null) => new()
    {
        Status = "unknown", Incarnation = feed?.Incarnation ?? "", FeedSeq = feed?.FeedSeq ?? 0,
        RetentionFloorSeq = feed is null || feed.RetentionFloorSeq <= 0 ? 1 : feed.RetentionFloorSeq,
        ObservedAtMs = now, Diagnostic = diagnostic,
    };

    public async Task<RetentionReaderPinWatermark> GetWatermarkAsync(long? nowMs = null)
    {
        if (RetentionReaderPinTestHooks.ThrowOnWatermark)
            throw new OutboxContractException("pin_store_unavailable", "reader pin store unavailable", retryable: true);
        var now = nowMs ?? ClockMs;
        var feed = await ReadFeedStatusAsync().ConfigureAwait(true);
        if (feed is null) return Unknown(now, "feed_unavailable");
        if (string.IsNullOrEmpty(feed.Incarnation)) return Unknown(now, "feed_uninitialized", feed);
        await _gate.WaitAsync().ConfigureAwait(true);
        try
        {
            var previous = Clone(_state.State);
            var next = Clone(_state.State);
            var changed = CleanupState(next, now, feed.Incarnation, out var expired, out var stale);
            if (changed > 0)
            {
                next.Revision++;
                _state.State = next;
                try { await _state.WriteStateAsync().ConfigureAwait(true); }
                catch
                {
                    _state.State = previous;
                    return Unknown(now, "pin_store_unavailable", feed);
                }
            }
            var active = next.Pins.Where(p => string.Equals(p.Incarnation, feed.Incarnation, StringComparison.Ordinal) && p.ExpiresAtMs > now)
                .OrderBy(p => p.ReaderId, StringComparer.Ordinal).ToList();
            var known = active.Count > 0 || string.Equals(next.LastRegisteredIncarnation, feed.Incarnation, StringComparison.Ordinal);
            var floor = feed.RetentionFloorSeq <= 0 ? 1 : feed.RetentionFloorSeq;
            if (!known)
            {
                return new RetentionReaderPinWatermark
                {
                    Status = "unknown", Incarnation = feed.Incarnation, FeedSeq = feed.FeedSeq, RetentionFloorSeq = floor,
                    ActivePinCount = 0, HasKnownReaderForIncarnation = false, ExpiredRemoved = expired, StaleIncarnationRemoved = stale,
                    ObservedAtMs = now, Diagnostic = "no_reader_watermark_for_incarnation",
                };
            }
            var minCursor = active.Count > 0 ? active.Min(p => p.CursorSinceFeedSeq) : (long?)null;
            var candidate = Math.Min(minCursor ?? feed.FeedSeq, feed.FeedSeq);
            return new RetentionReaderPinWatermark
            {
                Status = "ok", Incarnation = feed.Incarnation, FeedSeq = feed.FeedSeq, RetentionFloorSeq = floor,
                ActivePinCount = active.Count, MinActiveCursorSinceFeedSeq = minCursor, SafeWatermarkCandidateFeedSeq = candidate,
                HasKnownReaderForIncarnation = true, ExpiredRemoved = expired, StaleIncarnationRemoved = stale, ObservedAtMs = now,
                Diagnostic = active.Count == 0 ? "zero_active_pins_known_reader" : "ok", Pins = active.Select(CopyPin).ToList(),
            };
        }
        finally { _gate.Release(); }
    }

    public Task<RetentionReaderPinWatermark> CleanupExpiredAsync(long? nowMs = null) => GetWatermarkAsync(nowMs);
}

public sealed class RetentionGcOptions
{
    public List<string> Teams { get; set; } = new();
    public int MaxTeamsPerCycle { get; set; } = 16;
    public long BackoffMs { get; set; } = 5000;
    public long MaxBackoffMs { get; set; } = 60000;
    public int MaxPendingBatchIds { get; set; } = 512;
    public TeamEventRetentionPolicy? Policy { get; set; }
    public bool DryRun { get; set; }
}

public sealed class RetentionGcTeamResult
{
    public string TeamId { get; init; } = "";
    public bool Executed { get; init; }
    public bool Skipped { get; init; }
    public bool Failed { get; init; }
    public bool Reentrant { get; init; }
    public string Reason { get; init; } = "";
    public string Diagnostic { get; init; } = "";
    public long? SafeWatermarkFeedSeq { get; init; }
    public long? MinRetainFeedSeq { get; init; }
    public int ProtectedBatchCount { get; init; }
    public int ActiveReaderPinCount { get; init; }
    public long? MinActiveReaderCursor { get; init; }
    public int ActiveWaiterCount { get; init; }
    public long? MinWaiterSinceFeedSeq { get; init; }
    public long FeedSeq { get; init; }
    public long RetentionFloorSeq { get; init; }
    public int RemovedSegments { get; init; }
    public int RemovedEvents { get; init; }
    public int RemovedProofs { get; init; }
    public int RetainedEvents { get; init; }
    public long RetainedBytes { get; init; }
    public bool CapacityExceeded { get; init; }
    public bool BlockedByWatermark { get; init; }
    public bool Idempotent { get; init; }
    public bool DryRun { get; init; }
    public long? BackoffUntilMs { get; init; }
}

public sealed class RetentionGcCycleResult
{
    public long ObservedAtMs { get; init; }
    public bool Reentrant { get; init; }
    public int Executed { get; init; }
    public int Skipped { get; init; }
    public int Failed { get; init; }
    public List<RetentionGcTeamResult> Results { get; init; } = new();
}

public sealed class RetentionGcCoordinator
{
    private readonly IGrainFactory _grains;
    private readonly RetentionGcOptions _options;
    private readonly Func<long> _clockMs;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly Dictionary<string, (int Failures, long UntilMs)> _backoff = new(StringComparer.Ordinal);
    private int _nextTeamIndex;

    public RetentionGcCoordinator(IGrainFactory grains, RetentionGcOptions options, Func<long>? clockMs = null)
    {
        _grains = grains;
        _options = options ?? new RetentionGcOptions();
        _clockMs = clockMs ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        if (_options.Teams is null || _options.Teams.Count > 64) throw new ArgumentOutOfRangeException(nameof(options), "teams must be 1..64");
        if (_options.Teams.Any(team => string.IsNullOrWhiteSpace(team) || team.Length > 128 || team.Any(char.IsControl)))
            throw new ArgumentException("team id is invalid", nameof(options));
        if (_options.MaxTeamsPerCycle < 1 || _options.BackoffMs < 1 || _options.MaxBackoffMs < _options.BackoffMs || _options.MaxPendingBatchIds < 1 || _options.MaxPendingBatchIds > 512)
            throw new ArgumentOutOfRangeException(nameof(options), "retention gc options invalid");
    }

    public async Task<RetentionGcCycleResult> RunCycleAsync(CancellationToken ct = default)
    {
        var observedAt = _clockMs();
        ct.ThrowIfCancellationRequested();
        if (!await _gate.WaitAsync(0, ct).ConfigureAwait(true))
            return new RetentionGcCycleResult { ObservedAtMs = observedAt, Reentrant = true };
        try
        {
            var results = new List<RetentionGcTeamResult>();
            var teams = _options.Teams.Distinct(StringComparer.Ordinal).ToList();
            if (teams.Count > 0)
            {
                var take = Math.Min(teams.Count, Math.Clamp(_options.MaxTeamsPerCycle, 1, 64));
                for (var i = 0; i < take; i++)
                {
                    ct.ThrowIfCancellationRequested();
                    var team = teams[(_nextTeamIndex + i) % teams.Count];
                    results.Add(await RunTeamCoreAsync(team, ct).ConfigureAwait(true));
                }
                _nextTeamIndex = (_nextTeamIndex + take) % teams.Count;
            }
            return new RetentionGcCycleResult
            {
                ObservedAtMs = observedAt, Executed = results.Count(r => r.Executed), Skipped = results.Count(r => r.Skipped), Failed = results.Count(r => r.Failed),
                Results = results,
            };
        }
        finally { _gate.Release(); }
    }

    public async Task<RetentionGcTeamResult> RunForTeamAsync(string teamId, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(teamId) || teamId.Length > 128 || teamId.Any(char.IsControl))
            throw new ArgumentException("team id is invalid", nameof(teamId));
        ct.ThrowIfCancellationRequested();
        if (!await _gate.WaitAsync(0, ct).ConfigureAwait(true))
            return new RetentionGcTeamResult { TeamId = teamId, Skipped = true, Reentrant = true, Reason = "reentrant", Diagnostic = "coordinator_reentrant" };
        try
        {
            return await RunTeamCoreAsync(teamId, ct).ConfigureAwait(true);
        }
        finally { _gate.Release(); }
    }

    private static string SanitizeCode(string? code)
    {
        if (string.IsNullOrEmpty(code) || code.Length > 64 || !code.All(c => char.IsLetterOrDigit(c) || c is '_' or '-' or '.')) return "retention_gc_failed";
        if (code is "retention_failed") return "retention_failed";
        return code;
    }

    private RetentionGcTeamResult BackoffSkip(string teamId, string reason, long now)
    {
        var prior = _backoff.TryGetValue(teamId, out var existing) ? existing.Failures : 0;
        var failures = Math.Min(prior + 1, 6);
        var delay = _options.BackoffMs;
        for (var i = 1; i < failures; i++) delay = Math.Min(_options.MaxBackoffMs, delay * 2);
        var until = now + delay;
        _backoff[teamId] = (failures, until);
        return new RetentionGcTeamResult { TeamId = teamId, Skipped = true, Failed = true, Reason = "backoff", Diagnostic = reason, BackoffUntilMs = until };
    }

    private async Task<RetentionGcTeamResult> RunTeamCoreAsync(string teamId, CancellationToken ct)
    {
        var now = _clockMs();
        if (_backoff.TryGetValue(teamId, out var backoff) && now < backoff.UntilMs)
            return new RetentionGcTeamResult { TeamId = teamId, Skipped = true, Reason = "backoff", Diagnostic = "backoff_active", BackoffUntilMs = backoff.UntilMs };
        try
        {
            var feed = _grains.GetGrain<ITeamEventFeedGrain>(TeamKeys.EventsFeedKey(teamId));
            var status = await feed.GetStatusAsync().ConfigureAwait(true);
            ct.ThrowIfCancellationRequested();
            if (status is null || string.IsNullOrEmpty(status.Incarnation))
                return BackoffSkip(teamId, "feed_uninitialized", now);
            var pins = _grains.GetGrain<IRetentionReaderPinGrain>(RetentionKeys.ReaderPinsKey(teamId));
            RetentionReaderPinWatermark watermark;
            try { watermark = await pins.GetWatermarkAsync(now).ConfigureAwait(true); }
            catch { return BackoffSkip(teamId, "reader_registry_unavailable", now); }
            ct.ThrowIfCancellationRequested();
            if (watermark is null || watermark.Status != "ok")
                return new RetentionGcTeamResult { TeamId = teamId, Skipped = true, Reason = "watermark_unknown", Diagnostic = watermark?.Diagnostic ?? "reader_watermark_unknown", FeedSeq = status.FeedSeq, RetentionFloorSeq = status.RetentionFloorSeq };
            if (!string.Equals(watermark.Incarnation, status.Incarnation, StringComparison.Ordinal))
                return new RetentionGcTeamResult { TeamId = teamId, Skipped = true, Reason = "incarnation_mismatch", Diagnostic = "incarnation_mismatch", FeedSeq = status.FeedSeq, RetentionFloorSeq = status.RetentionFloorSeq, ActiveReaderPinCount = watermark.ActivePinCount };
            if (!watermark.SafeWatermarkCandidateFeedSeq.HasValue)
                return new RetentionGcTeamResult { TeamId = teamId, Skipped = true, Reason = "watermark_missing", Diagnostic = "safe_watermark_missing", FeedSeq = status.FeedSeq, RetentionFloorSeq = status.RetentionFloorSeq, ActiveReaderPinCount = watermark.ActivePinCount };
            var safe = Math.Min(status.FeedSeq, watermark.SafeWatermarkCandidateFeedSeq.Value);
            if (status.MinWaiterSinceFeedSeq.HasValue) safe = Math.Min(safe, status.MinWaiterSinceFeedSeq.Value);
            var minRetain = watermark.MinActiveCursorSinceFeedSeq.HasValue ? Math.Min(long.MaxValue - 1, watermark.MinActiveCursorSinceFeedSeq.Value + 1) : 0;
            if (minRetain > 0) safe = Math.Min(safe, minRetain - 1);
            if (safe < 0) safe = 0;
            var pump = _grains.GetGrain<IOutboxPumpGrain>(TeamKeys.OutboxPumpKey(teamId));
            List<OutboxPumpPendingBatch> pending;
            try { pending = await pump.ListPendingDeliveriesAsync().ConfigureAwait(true); }
            catch { return BackoffSkip(teamId, "pump_pending_unavailable", now); }
            ct.ThrowIfCancellationRequested();
            var activePending = pending is null ? null : pending.Where(item => item is not null && item.Status == "pending").ToList();
            if (activePending is null || activePending.Count > _options.MaxPendingBatchIds || activePending.Count > 512)
                return BackoffSkip(teamId, "pump_pending_overflow", now);
            var protectedIds = new List<string>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var item in activePending)
            {
                if (string.IsNullOrWhiteSpace(item.BatchId) || item.BatchId.Length > 128 || item.BatchId.Any(char.IsControl))
                    return BackoffSkip(teamId, "pump_pending_invalid", now);
                if (seen.Add(item.BatchId)) protectedIds.Add(item.BatchId);
            }
            var request = new TeamEventRetentionRequest
            {
                Policy = _options.Policy, SafeWatermarkFeedSeq = safe, MinRetainFeedSeq = minRetain, ProtectedBatchIds = protectedIds, NowMs = now, DryRun = _options.DryRun,
            };
            var enforced = await feed.EnforceRetentionAsync(request).ConfigureAwait(true);
            ct.ThrowIfCancellationRequested();
            _backoff.Remove(teamId);
            return new RetentionGcTeamResult
            {
                TeamId = teamId, Executed = true, Reason = enforced.Reason, Diagnostic = "ok", SafeWatermarkFeedSeq = safe, MinRetainFeedSeq = minRetain,
                ProtectedBatchCount = protectedIds.Count, ActiveReaderPinCount = watermark.ActivePinCount, MinActiveReaderCursor = watermark.MinActiveCursorSinceFeedSeq,
                ActiveWaiterCount = status.ActiveWaiterCount, MinWaiterSinceFeedSeq = status.MinWaiterSinceFeedSeq, FeedSeq = enforced.FeedSeq,
                RetentionFloorSeq = enforced.RetentionFloorSeq, RemovedSegments = enforced.RemovedSegments, RemovedEvents = enforced.RemovedEvents,
                RemovedProofs = enforced.RemovedProofs, RetainedEvents = enforced.RetainedEvents, RetainedBytes = enforced.RetainedBytes,
                CapacityExceeded = enforced.CapacityExceeded, BlockedByWatermark = enforced.BlockedByWatermark, Idempotent = enforced.Idempotent, DryRun = enforced.DryRun,
            };
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex)
        {
            var code = SanitizeCode(OutboxContractErrors.Find(ex)?.Code);
            return BackoffSkip(teamId, code, now);
        }
    }
}
