using System.Collections.Concurrent;
using Orleans;
using Orleans.Runtime;

namespace DshMossTeam.Platform;

[GenerateSerializer]
public sealed class TeamState
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public string Name { get; set; } = "";
    [Id(2)] public string Incarnation { get; set; } = "";
    [Id(3)] public string? LeaderSessionId { get; set; }
    [Id(4)] public long LeaderEpoch { get; set; }
    [Id(5)] public long AuthoritySeq { get; set; }
    [Id(6)] public long ConfigRevision { get; set; }
    [Id(7)] public bool CommanderEnabled { get; set; }
    [Id(8)] public bool CooperativeEnabled { get; set; }
    [Id(9)] public Dictionary<string, string> Facets { get; set; } = new();
    [Id(10)] public long UpdatedAtMs { get; set; }
    [Id(11)] public string Status { get; set; } = "active";
    [Id(12)] public bool Initialized { get; set; }
    [Id(13)] public int StateVersion { get; set; } = 1;
    [Id(14)] public string WorkspaceRoot { get; set; } = "";
    [Id(15)] public string? LeaderMemberId { get; set; }
    [Id(16)] public long LeaderBoundAtMs { get; set; }
    [Id(17)] public List<LeaderBindingState> LeaderHistory { get; set; } = new();
    [Id(18)] public long ToolPolicyRevision { get; set; }
    [Id(19)] public long PolicyRevision { get; set; }
    [Id(20)] public long RuleSetRevision { get; set; }
    [Id(21)] public long WhitelistRevision { get; set; }
    [Id(22)] public long ModelPolicyRevision { get; set; }
    [Id(23)] public string? ModelPolicyId { get; set; }
    [Id(24)] public Dictionary<string, string> ConfigValues { get; set; } = new();
    [Id(25)] public long RosterRevision { get; set; }
    [Id(26)] public Dictionary<string, MemberIndexEntryState> MemberIndex { get; set; } = new(StringComparer.Ordinal);
    [Id(27)] public Dictionary<string, string> SessionIndex { get; set; } = new(StringComparer.Ordinal);
    [Id(28)] public Dictionary<string, List<string>> RolePermissions { get; set; } = new(StringComparer.Ordinal);
    [Id(29)] public CommanderState Commander { get; set; } = new();
    [Id(30)] public CoopState Coop { get; set; } = new();
    [Id(31)] public PatrolSummaryState Patrol { get; set; } = new();
    [Id(32)] public BehaviorSummaryState Behavior { get; set; } = new();
    [Id(33)] public AuditSummaryState Audit { get; set; } = new();
    [Id(34)] public long PatrolRevision { get; set; }
    [Id(35)] public long BehaviorRevision { get; set; }
    [Id(36)] public long AuditSummaryRevision { get; set; }
    [Id(37)] public long FacetRevision { get; set; }
    [Id(38)] public Dictionary<string, string> Features { get; set; } = new();
    [Id(39)] public long FeaturesRevision { get; set; }
    [Id(40)] public List<OutboxEnvelope> Outbox { get; set; } = new();
    [Id(41)] public ulong NextLocalSeq { get; set; } = 1;
    [Id(42)] public ulong OutboxGeneration { get; set; }
    [Id(43)] public int OutboxBytes { get; set; }
    [Id(44)] public ulong LastAckedBatchGeneration { get; set; }
    [Id(45)] public List<AckedOutboxBatch> RecentAckedBatches { get; set; } = new();
    [Id(46)] public int OutboxMaxEvents { get; set; } = TeamOutboxLimits.DefaultMaxEvents;
    [Id(47)] public int OutboxMaxBytes { get; set; } = TeamOutboxLimits.DefaultMaxBytes;
    [Id(48)] public LeaderModeState LeaderMode { get; set; } = new();
}

[GenerateSerializer]
public sealed class BoardNode
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public string? ParentId { get; set; }
    [Id(2)] public int SiblingRank { get; set; }
    [Id(3)] public string RootId { get; set; } = "";
    [Id(4)] public string TitleShort { get; set; } = "";
    [Id(5)] public string Kind { get; set; } = "impl";
    [Id(6)] public int Weight { get; set; } = 2;
    [Id(7)] public string StatusShort { get; set; } = "todo";
    [Id(8)] public bool RemovedMarker { get; set; }
    [Id(9)] public bool ArchivedMarker { get; set; }
    [Id(10)] public string StageShort { get; set; } = "";
    [Id(11)] public string? Agent { get; set; }
    [Id(12)] public bool Blocked { get; set; }
    [Id(13)] public string FlowShort { get; set; } = "";
    [Id(14)] public long TaskRev { get; set; }
    [Id(15)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class BoardState
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public Dictionary<string, BoardNode> Nodes { get; set; } = new();
    [Id(2)] public Dictionary<string, List<string>> ChildrenOrder { get; set; } = new();
    [Id(3)] public Dictionary<string, long> IdSeq { get; set; } = new();
    [Id(4)] public List<string> RootIds { get; set; } = new();
    [Id(5)] public long RootIdSeq { get; set; }
    [Id(6)] public long TreeRev { get; set; }
    [Id(7)] public long UpdatedAtMs { get; set; }
    [Id(8)] public Dictionary<string, ParentProgressState> ParentProgress { get; set; } = new();
    [Id(9)] public BoardSummaryState Summary { get; set; } = new();
    [Id(10)] public Dictionary<string, CommandResultState> CommandResults { get; set; } = new();
    [Id(11)] public List<OutboxEnvelope> Outbox { get; set; } = new();
    [Id(12)] public int StateVersion { get; set; } = 3;
    [Id(13)] public ulong NextLocalSeq { get; set; } = 1;
    [Id(14)] public ulong OutboxGeneration { get; set; }
    [Id(15)] public int OutboxBytes { get; set; }
    [Id(16)] public ulong LastAckedBatchGeneration { get; set; }
    [Id(17)] public List<AckedOutboxBatch> RecentAckedBatches { get; set; } = new();
    [Id(18)] public int OutboxMaxEvents { get; set; } = BoardTaskOutboxLimits.DefaultMaxEvents;
    [Id(19)] public int OutboxMaxBytes { get; set; } = BoardTaskOutboxLimits.DefaultMaxBytes;
}

[GenerateSerializer]
public sealed class TaskState
{
    [Id(0)] public string TaskId { get; set; } = "";
    [Id(1)] public string Title { get; set; } = "";
    [Id(2)] public string Status { get; set; } = "todo";
    [Id(3)] public long Rev { get; set; }
    [Id(4)] public long UpdatedAtMs { get; set; }
    [Id(5)] public bool Archived { get; set; }
    [Id(6)] public bool Removed { get; set; }
    [Id(7)] public string Brief { get; set; } = "";
    [Id(8)] public string Detail { get; set; } = "";
    [Id(9)] public string DetailRef { get; set; } = "";
    [Id(10)] public string Kind { get; set; } = "impl";
    [Id(11)] public int Weight { get; set; } = 2;
    [Id(12)] public string Flow { get; set; } = "imp";
    [Id(13)] public string Stage { get; set; } = "development";
    [Id(14)] public string FlowSource { get; set; } = "kind";
    [Id(15)] public string? Agent { get; set; }
    [Id(16)] public string? OwnerMemberId { get; set; }
    [Id(17)] public string? OwnerSessionId { get; set; }
    [Id(18)] public bool Blocked { get; set; }
    [Id(19)] public string? BlockReason { get; set; }
    [Id(20)] public string? BlockedBy { get; set; }
    [Id(21)] public List<string> WaitFor { get; set; } = new();
    [Id(22)] public List<string> PreTask { get; set; } = new();
    [Id(23)] public long? DelayedUntilMs { get; set; }
    [Id(24)] public bool Mailbox { get; set; }
    [Id(25)] public List<string> Refs { get; set; } = new();
    [Id(26)] public long? DoneAtMs { get; set; }
    [Id(27)] public TaskCardProjectionState CardProjection { get; set; } = new();
    [Id(28)] public Dictionary<string, CommandResultState> CommandResults { get; set; } = new();
    [Id(29)] public List<OutboxEnvelope> Outbox { get; set; } = new();
    [Id(30)] public long CreatedAtMs { get; set; }
    [Id(31)] public int StateVersion { get; set; } = 4;
    [Id(32)] public ulong NextLocalSeq { get; set; } = 1;
    [Id(33)] public ulong OutboxGeneration { get; set; }
    [Id(34)] public int OutboxBytes { get; set; }
    [Id(35)] public ulong LastAckedBatchGeneration { get; set; }
    [Id(36)] public List<AckedOutboxBatch> RecentAckedBatches { get; set; } = new();
    [Id(37)] public int OutboxMaxEvents { get; set; } = BoardTaskOutboxLimits.DefaultMaxEvents;
    [Id(38)] public int OutboxMaxBytes { get; set; } = BoardTaskOutboxLimits.DefaultMaxBytes;
    [Id(39)] public string? ProgressPreview { get; set; }
    [Id(40)] public string? ProgressRef { get; set; }
    [Id(41)] public string? Outcome { get; set; }
    [Id(42)] public string? ReviewNote { get; set; }
    [Id(43)] public string? ReopenReason { get; set; }
    [Id(44)] public long? ReopenedAtMs { get; set; }
    [Id(45)] public long? ArchivedAtMs { get; set; }
    [Id(46)] public long? RemovedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class MemberState
{
    [Id(0)] public string MemberId { get; set; } = "";
    [Id(1)] public string Name { get; set; } = "";
    [Id(2)] public string? ActiveSessionId { get; set; }
    [Id(3)] public string Status { get; set; } = "active";
    [Id(4)] public long Rev { get; set; }
    [Id(5)] public long UpdatedAtMs { get; set; }
    [Id(6)] public string Role { get; set; } = "member";
    [Id(7)] public long CreatedAtMs { get; set; }
    [Id(8)] public long ArchivedAtMs { get; set; }
    [Id(9)] public Dictionary<string, MemberSessionBindingState> SessionBindings { get; set; } = new(StringComparer.Ordinal);
    [Id(10)] public Dictionary<string, string> Capabilities { get; set; } = new(StringComparer.Ordinal);
    [Id(11)] public List<OutboxEnvelope> Outbox { get; set; } = new();
    [Id(12)] public ulong NextLocalSeq { get; set; } = 1;
    [Id(13)] public ulong OutboxGeneration { get; set; }
    [Id(14)] public int OutboxBytes { get; set; }
    [Id(15)] public ulong LastAckedBatchGeneration { get; set; }
    [Id(16)] public List<AckedOutboxBatch> RecentAckedBatches { get; set; } = new();
    [Id(17)] public int OutboxMaxEvents { get; set; } = TeamOutboxLimits.DefaultMaxEvents;
    [Id(18)] public int OutboxMaxBytes { get; set; } = TeamOutboxLimits.DefaultMaxBytes;
    [Id(19)] public bool ReadyToRest { get; set; }
    [Id(20)] public long ReadyToRestUpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class AuthoritySnapshot
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public string? LeaderSessionId { get; set; }
    [Id(2)] public long LeaderEpoch { get; set; }
    [Id(3)] public long AuthoritySeq { get; set; }
    [Id(4)] public long ConfigRevision { get; set; }
    [Id(5)] public bool CommanderEnabled { get; set; }
    [Id(6)] public bool CooperativeEnabled { get; set; }
    [Id(7)] public Dictionary<string, string> Facets { get; set; } = new();
    [Id(8)] public long GeneratedAtMs { get; set; }
    [Id(9)] public string Status { get; set; } = "active";
    [Id(10)] public string Incarnation { get; set; } = "";
    [Id(11)] public bool Initialized { get; set; }
    [Id(12)] public string? LeaderMemberId { get; set; }
    [Id(13)] public long ToolPolicyRevision { get; set; }
    [Id(14)] public long PolicyRevision { get; set; }
    [Id(15)] public long RuleSetRevision { get; set; }
    [Id(16)] public long WhitelistRevision { get; set; }
    [Id(17)] public long ModelPolicyRevision { get; set; }
    [Id(18)] public string? ModelPolicyId { get; set; }
    [Id(19)] public long CommanderLeaderEpoch { get; set; }
    [Id(20)] public string? CommanderOwnerSessionId { get; set; }
    [Id(21)] public long CommanderWhitelistRevision { get; set; }
    [Id(22)] public List<string> CommanderWhitelist { get; set; } = new();
    [Id(23)] public long CoopLeaderEpoch { get; set; }
    [Id(24)] public string? CoopOwnerSessionId { get; set; }
    [Id(25)] public long? CoopExpiresAtMs { get; set; }
    [Id(26)] public string CoopStatus { get; set; } = "off";
    [Id(27)] public long RosterRevision { get; set; }
    [Id(28)] public Dictionary<string, string> Features { get; set; } = new();
    [Id(29)] public string LeaderMode { get; set; } = "normal";
    [Id(30)] public bool LeaderModeValid { get; set; } = true;
    [Id(31)] public string? LeaderModeOwnerSessionId { get; set; }
    [Id(32)] public long LeaderModeRevision { get; set; }
    [Id(33)] public List<string> HeroToolBlacklist { get; set; } = new();

    public AuthoritySnapshot Copy() => new()
    {
        TeamId = TeamId, LeaderSessionId = LeaderSessionId, LeaderEpoch = LeaderEpoch, AuthoritySeq = AuthoritySeq,
        ConfigRevision = ConfigRevision, CommanderEnabled = CommanderEnabled, CooperativeEnabled = CooperativeEnabled,
        Facets = new Dictionary<string, string>(Facets ?? new()), GeneratedAtMs = GeneratedAtMs, Status = Status, Incarnation = Incarnation, Initialized = Initialized,
        LeaderMemberId = LeaderMemberId, ToolPolicyRevision = ToolPolicyRevision, PolicyRevision = PolicyRevision, RuleSetRevision = RuleSetRevision,
        WhitelistRevision = WhitelistRevision, ModelPolicyRevision = ModelPolicyRevision, ModelPolicyId = ModelPolicyId,
        CommanderLeaderEpoch = CommanderLeaderEpoch, CommanderOwnerSessionId = CommanderOwnerSessionId, CommanderWhitelistRevision = CommanderWhitelistRevision,
        CommanderWhitelist = new List<string>(CommanderWhitelist ?? new List<string>()), CoopLeaderEpoch = CoopLeaderEpoch, CoopOwnerSessionId = CoopOwnerSessionId,
        CoopExpiresAtMs = CoopExpiresAtMs, CoopStatus = CoopStatus, RosterRevision = RosterRevision, Features = new Dictionary<string, string>(Features ?? new Dictionary<string, string>()),
        LeaderMode = LeaderMode, LeaderModeValid = LeaderModeValid, LeaderModeOwnerSessionId = LeaderModeOwnerSessionId, LeaderModeRevision = LeaderModeRevision,
        HeroToolBlacklist = new List<string>(HeroToolBlacklist ?? new List<string>()),
    };

    public AuthoritySnapshot NormalizeForTime(long nowMs)
    {
        var copy = Copy();
        if (copy.CooperativeEnabled && copy.CoopExpiresAtMs is long expires && expires <= nowMs)
        {
            copy.CooperativeEnabled = false;
            copy.CoopStatus = "expired";
        }
        return copy;
    }
}

public sealed class AuthorityUnavailableException : Exception
{
    public string Code { get; }
    public AuthorityUnavailableException(string code, string message) : base(message) { Code = code; }
}

public static class AuthoritySnapshotValidator
{
    public const string CodeUninitialized = "authority_uninitialized";
    public const string CodeUnbound = "authority_unbound";
    public const string CodeUnavailable = "authority_unavailable";

    public static bool IsInitialized(AuthoritySnapshot? snapshot)
    {
        if (snapshot is null) return false;
        if (!snapshot.Initialized) return false;
        if (string.IsNullOrWhiteSpace(snapshot.TeamId)) return false;
        string canonicalTeam;
        try { canonicalTeam = TeamPathPolicy.ValidateTeamId(snapshot.TeamId); } catch { return false; }
        if (!string.Equals(canonicalTeam, snapshot.TeamId, StringComparison.Ordinal)) return false;
        if (string.IsNullOrWhiteSpace(snapshot.Incarnation)) return false;
        if (!string.Equals(snapshot.Incarnation, snapshot.Incarnation.Trim(), StringComparison.Ordinal)) return false;
        if (string.Equals(snapshot.Incarnation, "uninitialized", StringComparison.OrdinalIgnoreCase)) return false;
        if (snapshot.AuthoritySeq <= 0) return false;
        return true;
    }

    public static bool CanAuthorize(AuthoritySnapshot? snapshot)
    {
        if (!IsInitialized(snapshot)) return false;
        if (string.IsNullOrWhiteSpace(snapshot!.LeaderSessionId)) return false;
        if (snapshot.LeaderEpoch <= 0) return false;
        if (!string.Equals(snapshot.Status, "active", StringComparison.Ordinal)) return false;
        return true;
    }

    public static (string Code, string Reason) NonAuthorizableReason(AuthoritySnapshot? snapshot)
    {
        if (snapshot is null || !snapshot.Initialized) return (CodeUninitialized, "authority snapshot uninitialized; fail-closed");
        if (!IsInitialized(snapshot)) return (CodeUninitialized, "authority snapshot incomplete/uninitialized; fail-closed");
        if (string.IsNullOrWhiteSpace(snapshot.LeaderSessionId)) return (CodeUnbound, "leader session not bound; authority not authorizable");
        if (snapshot.LeaderEpoch <= 0) return (CodeUnbound, "leader epoch invalid; authority not authorizable");
        if (snapshot.AuthoritySeq <= 0) return (CodeUnbound, "authority sequence invalid; authority not authorizable");
        if (!string.Equals(snapshot.Status, "active", StringComparison.Ordinal)) return (CodeUnbound, "team status not active; authority not authorizable");
        return (CodeUnbound, "authority not authorizable");
    }
}

public static class TeamKeys
{
    public static string TeamKey(string teamId) => SessionKeys.IsSessionId(teamId) ? SessionKeys.LeaderKey(teamId) : $"team/{TeamPathPolicy.ValidateTeamId(teamId)}";
    public static string BoardKey(string teamId) => $"{TeamKey(teamId)}/board";
    public static string OutboxDirectoryKey(string teamId) => $"{TeamKey(teamId)}/outbox-directory";
    public static string AuditLedgerKey(string teamId) => $"{TeamKey(teamId)}/audit";
    public static string EventsFeedKey(string teamId) => $"{TeamKey(teamId)}/events-feed";
    public static string OutboxPumpKey(string teamId) => $"{TeamKey(teamId)}/outbox-pump";
    public static string AttachmentPrefix(string teamId) => $"{TeamKey(teamId)}/attachment/";
    public static string AttachmentKey(string teamId, string attachmentId) => $"{TeamKey(teamId)}/attachment/{attachmentId}";
    public static string TurnAuditKey(string teamId, string prefix, string scopeHash) => $"{TeamKey(teamId)}/{prefix}/{scopeHash}";
    public static string TaskKey(string teamId, string taskId) => $"{TeamKey(teamId)}/task/{taskId}";
    public static string MemberKey(string teamId, string memberId) => $"{TeamKey(teamId)}/member/{memberId}";

    public static string TeamIdOfKey(string key)
    {
        var parts = (key ?? "").Split('/');
        if (parts.Length >= 2 && (string.Equals(parts[0], "team", StringComparison.Ordinal) || string.Equals(parts[0], "session", StringComparison.Ordinal))) return parts[1];
        throw new ArgumentException("无效的 team grain key", nameof(key));
    }

    public static string TaskIdOfKey(string key)
    {
        var marker = "/task/";
        var idx = key.IndexOf(marker, StringComparison.Ordinal);
        if (idx >= 0) return key.Substring(idx + marker.Length);
        const string stablePrefix = "task/";
        if (key.StartsWith(stablePrefix, StringComparison.Ordinal)) { var rest = key.Substring(stablePrefix.Length); var slash = rest.IndexOf('/'); return slash < 0 ? rest : rest.Substring(0, slash); }
        throw new ArgumentException("无效的 task grain key", nameof(key));
    }

    public static string MemberIdOfKey(string key)
    {
        var marker = "/member/";
        var idx = key.IndexOf(marker, StringComparison.Ordinal);
        if (idx < 0) throw new ArgumentException("无效的 member grain key", nameof(key));
        return key.Substring(idx + marker.Length);
    }
}

public sealed class AuthorityLookup
{
    public bool Available { get; init; }
    public bool Initialized { get; init; }
    public bool Authorizable { get; init; }
    public AuthoritySnapshot? Snapshot { get; init; }
    public string Code { get; init; } = "authority_unavailable";
    public string Reason { get; init; } = "authority snapshot missing; fail-closed";
    public static AuthorityLookup Missing(string teamId) => new() { Available = false, Initialized = false, Authorizable = false, Snapshot = null, Code = "authority_unavailable", Reason = $"team {teamId} authority snapshot unavailable; fail-closed" };
}

public sealed class AuthorityPublishLease
{
    private readonly AuthoritySnapshotCache cache;
    private int state;
    public string TeamId { get; }

    internal AuthorityPublishLease(AuthoritySnapshotCache cache, string teamId)
    {
        this.cache = cache;
        TeamId = teamId;
    }

    internal bool IsActive => Volatile.Read(ref state) == 0;
    public bool IsRevoked => Volatile.Read(ref state) == 1;
    public void Revoke() => cache.RevokePublishLease(this);
    public void Complete() => cache.CompletePublishLease(this);
    internal void MarkRevoked() => Interlocked.CompareExchange(ref state, 1, 0);
    internal void MarkCompleted() => Interlocked.CompareExchange(ref state, 2, 0);
}

public class AuthoritySnapshotCache
{
    private readonly TeamRegistryProvider _registryProvider;
    private readonly IGrainFactory _grainFactory;
    private readonly ConcurrentDictionary<string, AuthoritySnapshot> _snapshots = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, string> _lastErrors = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, long> _highWaterSeq = new(StringComparer.OrdinalIgnoreCase);
    private readonly object _gate = new();
    public AuthoritySnapshotCache(TeamRegistryProvider registryProvider, IGrainFactory grainFactory)
    {
        _registryProvider = registryProvider;
        _grainFactory = grainFactory;
    }

    public AuthorityPublishLease AcquirePublishLease(string teamId) => new(this, TeamPathPolicy.ValidateTeamId(teamId));

    public void RevokePublishLease(AuthorityPublishLease lease)
    {
        if (lease is null) return;
        lock (_gate)
        {
            if (!lease.IsActive) return;
            lease.MarkRevoked();
            _snapshots.TryRemove(lease.TeamId, out _);
        }
    }

    public void CompletePublishLease(AuthorityPublishLease lease)
    {
        if (lease is null) return;
        lock (_gate) { lease.MarkCompleted(); }
    }

    public AuthorityLookup TryGet(string teamId)
    {
        var id = (teamId ?? string.Empty).Trim();
        if (id.Length == 0 || !_snapshots.TryGetValue(id, out var snapshot)) return AuthorityLookup.Missing(id);
        snapshot = snapshot.NormalizeForTime(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        if (!AuthoritySnapshotValidator.IsInitialized(snapshot))
        {
            var (code, reason) = AuthoritySnapshotValidator.NonAuthorizableReason(snapshot);
            return new AuthorityLookup { Available = false, Initialized = snapshot.Initialized, Authorizable = false, Snapshot = null, Code = code, Reason = reason };
        }
        if (!AuthoritySnapshotValidator.CanAuthorize(snapshot))
        {
            var (code, reason) = AuthoritySnapshotValidator.NonAuthorizableReason(snapshot);
            return new AuthorityLookup { Available = false, Initialized = true, Authorizable = false, Snapshot = null, Code = code, Reason = reason };
        }
        return new AuthorityLookup { Available = true, Initialized = true, Authorizable = true, Snapshot = snapshot.Copy(), Code = "ready", Reason = "" };
    }

    public AuthorityLookup Authorize(string teamId) => TryGet(teamId);
    public bool IsWarm(string teamId) => _snapshots.TryGetValue(teamId ?? "", out var snapshot) && AuthoritySnapshotValidator.IsInitialized(snapshot);
    public bool IsReady(string teamId) => IsWarm(teamId);
    public bool TryGetWarmSnapshot(string teamId, out AuthoritySnapshot? snapshot)
    {
        snapshot = null;
        if (!_snapshots.TryGetValue(teamId ?? "", out var stored) || !AuthoritySnapshotValidator.IsInitialized(stored)) return false;
        snapshot = stored.NormalizeForTime(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        return true;
    }
    public IReadOnlyCollection<string> WarmedTeamIds => _snapshots.Keys.ToList();
    public bool TryGetLastError(string teamId, out string error) => _lastErrors.TryGetValue(teamId ?? "", out error!);

    public virtual void Publish(AuthoritySnapshot snapshot) => PublishCore(snapshot, allowReconcileEqual: false);

    public void Publish(AuthoritySnapshot snapshot, AuthorityPublishLease lease, CancellationToken ct = default) => PublishCore(snapshot, allowReconcileEqual: false, lease, ct);

    private void PublishCore(AuthoritySnapshot snapshot, bool allowReconcileEqual, AuthorityPublishLease? lease = null, CancellationToken ct = default)
    {
        if (snapshot is null) throw new ArgumentNullException(nameof(snapshot));
        if (string.IsNullOrWhiteSpace(snapshot.TeamId)) throw new ArgumentException("snapshot.teamId 不能为空", nameof(snapshot));
        lock (_gate)
        {
            if (lease is not null)
            {
                if (!lease.IsActive || !string.Equals(lease.TeamId, snapshot.TeamId, StringComparison.OrdinalIgnoreCase)) throw new OperationCanceledException("authority publish lease is no longer active");
                ct.ThrowIfCancellationRequested();
            }
            if (!AuthoritySnapshotValidator.IsInitialized(snapshot))
            {
                Invalidate(snapshot.TeamId);
                _lastErrors[snapshot.TeamId] = "authority_uninitialized: uninitialized snapshot cannot be published";
                throw new AuthorityUnavailableException(AuthoritySnapshotValidator.CodeUninitialized, "uninitialized authority snapshot cannot be published; fail-closed");
            }
            var id = snapshot.TeamId;
            var seq = snapshot.AuthoritySeq;
            var hasHigh = _highWaterSeq.TryGetValue(id, out var high);
            if (allowReconcileEqual)
            {
                if (hasHigh && seq < high)
                {
                    if (_snapshots.TryGetValue(id, out var newer) && AuthoritySnapshotValidator.CanAuthorize(newer) && newer.AuthoritySeq >= high)
                    {
                        _lastErrors.TryRemove(id, out _);
                        return;
                    }
                    Invalidate(id);
                    var stale = $"authority_stale: durable snapshot seq {seq} is older than published high-water {high}";
                    _lastErrors[id] = stale;
                    throw new AuthorityUnavailableException("authority_stale", stale);
                }
                _snapshots[id] = snapshot.Copy();
                _highWaterSeq[id] = Math.Max(seq, high);
                _lastErrors.TryRemove(id, out _);
                return;
            }
            if (_snapshots.TryGetValue(id, out var existing))
            {
                if (seq < existing.AuthoritySeq) return;
                if (seq == existing.AuthoritySeq)
                {
                    if (TeamAuthority.Equivalent(existing, snapshot)) return;
                    if (!AuthoritySnapshotValidator.CanAuthorize(existing) && AuthoritySnapshotValidator.CanAuthorize(snapshot))
                    {
                        _snapshots[id] = snapshot.Copy();
                        _highWaterSeq[id] = Math.Max(seq, high);
                        _lastErrors.TryRemove(id, out _);
                        return;
                    }
                    Invalidate(id);
                    var conflict = $"authority_seq_conflict: authoritySeq {seq} published with different content";
                    _lastErrors[id] = conflict;
                    throw new AuthorityUnavailableException("authority_stale", conflict);
                }
            }
            else if (hasHigh)
            {
                if (seq < high) return;
                if (seq == high) return;
            }
            if (seq < high) return;
            _snapshots[id] = snapshot.Copy();
            _highWaterSeq[id] = Math.Max(seq, high);
            _lastErrors.TryRemove(id, out _);
        }
    }

    public void RecordError(string teamId, Exception exception)
    {
        if (string.IsNullOrWhiteSpace(teamId)) return;
        _lastErrors[teamId] = exception.GetType().Name + ": " + exception.Message;
    }

    public void Invalidate(string teamId)
    {
        if (string.IsNullOrWhiteSpace(teamId)) return;
        lock (_gate) { _snapshots.TryRemove(teamId, out _); }
    }

    public async Task<AuthoritySnapshot> RefreshAsync(string teamId, CancellationToken ct = default, AuthorityPublishLease? lease = null)
    {
        var id = TeamPathPolicy.ValidateTeamId(teamId);
        try
        {
            ct.ThrowIfCancellationRequested();
            var grain = _grainFactory.GetGrain<ITeamGrain>(TeamKeys.TeamKey(id));
            var snapshot = await grain.GetAuthoritySnapshotAsync().ConfigureAwait(false);
            ct.ThrowIfCancellationRequested();
            if (snapshot is null || !string.Equals(snapshot.TeamId, id, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("authority snapshot invalid");
            if (!AuthoritySnapshotValidator.IsInitialized(snapshot))
            {
                if (lease is null)
                {
                    Invalidate(id);
                    _lastErrors[id] = "authority_uninitialized: snapshot uninitialized";
                }
                throw new AuthorityUnavailableException(AuthoritySnapshotValidator.CodeUninitialized, $"team {id} authority uninitialized; fail-closed");
            }
            PublishCore(snapshot, allowReconcileEqual: true, lease, ct);
            return _snapshots.TryGetValue(id, out var current) ? current.Copy() : snapshot.Copy();
        }
        catch (Exception ex)
        {
            if (lease is null)
            {
                Invalidate(id);
                _lastErrors[id] = ex.GetType().Name + ": " + ex.Message;
            }
            throw;
        }
    }

    public async Task<int> WarmAllAsync(CancellationToken ct = default)
    {
        var count = 0;
        foreach (var team in _registryProvider.Current.Teams.Where(t => t.Enabled))
        {
            await RefreshAsync(team.TeamId, ct).ConfigureAwait(false);
            count++;
        }
        return count;
    }

    public bool AllReady(IEnumerable<string> teamIds) => teamIds.All(id => IsWarm(id));
    public int SnapshotCount => _snapshots.Count;
}

public sealed class TeamCommandService
{
    private readonly IGrainFactory _grainFactory;
    private readonly AuthoritySnapshotCache _cache;
    public TeamCommandService(IGrainFactory grainFactory, AuthoritySnapshotCache cache)
    {
        _grainFactory = grainFactory;
        _cache = cache;
    }

    private async Task<AuthoritySnapshot> CommitAsync(string teamId, Func<ITeamGrain, Task<AuthoritySnapshot>> call, CancellationToken ct = default, AuthorityPublishLease? lease = null)
    {
        try
        {
            ct.ThrowIfCancellationRequested();
            if (lease is not null && !lease.IsActive) throw new OperationCanceledException("authority publish lease is no longer active");
            var snapshot = await call(_grainFactory.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId))).ConfigureAwait(false);
            ct.ThrowIfCancellationRequested();
            if (lease is null) _cache.Publish(snapshot);
            else _cache.Publish(snapshot, lease, ct);
            return snapshot;
        }
        catch
        {
            if (lease is null) _cache.Invalidate(teamId);
            throw;
        }
    }

    public Task<AuthoritySnapshot> InitializeTeamAsync(string teamId, string name, CancellationToken ct = default, AuthorityPublishLease? lease = null) => CommitAsync(teamId, g => g.InitializeAsync(name), ct, lease);
    public async Task<AuthoritySnapshot> EnsureInitializedAsync(string teamId, string? name = null, CancellationToken ct = default, AuthorityPublishLease? lease = null)
    {
        ct.ThrowIfCancellationRequested();
        var grain = _grainFactory.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId));
        var current = await grain.GetAuthoritySnapshotAsync().ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        if (lease is not null && !lease.IsActive) throw new OperationCanceledException("authority publish lease is no longer active");
        if (current.Initialized) return current;
        return await InitializeTeamAsync(teamId, string.IsNullOrWhiteSpace(name) ? teamId : name!, ct, lease).ConfigureAwait(false);
    }
    public Task<AuthoritySnapshot> BindLeaderAsync(string teamId, string sessionId, CancellationToken ct = default, AuthorityPublishLease? lease = null) => CommitAsync(teamId, g => g.BindLeaderAsync(sessionId), ct, lease);
    public Task<AuthoritySnapshot> SetCommanderAsync(string teamId, bool enabled) => CommitAsync(teamId, g => g.SetCommanderAsync(enabled));
    public Task<AuthoritySnapshot> SetCooperativeAsync(string teamId, bool enabled) => CommitAsync(teamId, g => g.SetCooperativeAsync(enabled));
    public Task<AuthoritySnapshot> SetConfigRevisionAsync(string teamId, long revision) => CommitAsync(teamId, g => g.SetConfigRevisionAsync(revision));
    public Task<AuthoritySnapshot> RefreshAsync(string teamId, CancellationToken ct = default, AuthorityPublishLease? lease = null) => _cache.RefreshAsync(teamId, ct, lease);
    public AuthorityLookup GetAuthority(string teamId) => _cache.TryGet(teamId);

    private async Task<TeamState> CommitStateAsync(string teamId, Func<ITeamGrain, Task<TeamState>> call)
    {
        Exception? last = null;
        for (var attempt = 0; attempt < 3; attempt++)
        {
            TeamState state;
            try
            {
                state = await call(_grainFactory.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId))).ConfigureAwait(false);
            }
            catch (Orleans.Transactions.OrleansTransactionAbortedException ex) when (attempt < 2 && !TeamCommandErrors.IsBusiness(ex))
            {
                last = ex;
                await Task.Delay(10 + attempt * 10).ConfigureAwait(false);
                continue;
            }
            try
            {
                _cache.Publish(TeamAuthority.SnapshotOf(state));
            }
            catch (Exception ex)
            {
                _cache.Invalidate(teamId);
                _cache.RecordError(teamId, ex);
                throw;
            }
            return state;
        }
        throw last!;
    }

    public async Task<TeamState> GetTeamStateAsync(string teamId) =>
        await _grainFactory.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync().ConfigureAwait(false);

    public Task<TeamState> BindLeaderWithCasAsync(string teamId, string sessionId, long? expectedLeaderEpoch = null, string? memberId = null, string? reason = null) =>
        CommitStateAsync(teamId, g => g.BindLeaderWithCasAsync(sessionId, memberId, expectedLeaderEpoch, reason));

    public Task<TeamState> SetCommanderWithOptionsAsync(string teamId, bool enabled, IReadOnlyList<string>? whitelist = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.SetCommanderWithOptionsAsync(enabled, whitelist?.ToList(), expectedLeaderEpoch));

    public Task<TeamState> SetLeaderModeAsync(string teamId, string sessionId, string mode, IReadOnlyList<string>? heroToolBlacklist = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.SetLeaderModeAsync(sessionId, mode, heroToolBlacklist?.ToList(), expectedLeaderEpoch));

    public Task<TeamState> SetCooperativeWithOptionsAsync(string teamId, bool enabled, long? expiresAtMs = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.SetCooperativeWithOptionsAsync(enabled, expiresAtMs, expectedLeaderEpoch));

    public Task<TeamState> PatchConfigAsync(string teamId, string? modelPolicyId, Dictionary<string, string?>? values, long? expectedConfigRevision = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.PatchConfigAsync(modelPolicyId, values, expectedConfigRevision, expectedLeaderEpoch));

    public Task<TeamState> SetConfigRevisionsAsync(string teamId, long? toolPolicyRevision = null, long? policyRevision = null, long? ruleSetRevision = null, long? whitelistRevision = null, long? modelPolicyRevision = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.SetConfigRevisionsAsync(toolPolicyRevision, policyRevision, ruleSetRevision, whitelistRevision, modelPolicyRevision, expectedLeaderEpoch));

    public Task<TeamState> SetFacetAsync(string teamId, string key, string value, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.SetFacetAsync(key, value, expectedLeaderEpoch));

    public Task<TeamState> RemoveFacetAsync(string teamId, string key, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.RemoveFacetAsync(key, expectedLeaderEpoch));

    public Task<TeamState> SetFeatureAsync(string teamId, string key, string value, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.SetFeatureAsync(key, value, expectedLeaderEpoch));

    public Task<TeamState> RemoveFeatureAsync(string teamId, string key, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.RemoveFeatureAsync(key, expectedLeaderEpoch));

    public Task<TeamState> SetRolePermissionsAsync(string teamId, string role, IReadOnlyList<string> permissions, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.SetRolePermissionsAsync(role, permissions.ToList(), expectedLeaderEpoch));

    public Task<TeamState> UpsertMemberAsync(string teamId, string memberId, string name, string role, string? sessionId = null, string? sessionDescriptor = null, long? expectedRosterRevision = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.UpsertMemberAsync(memberId, name, role, sessionId, sessionDescriptor, expectedRosterRevision, expectedLeaderEpoch));

    public Task<TeamState> RenameMemberAsync(string teamId, string memberId, string name, long? expectedRosterRevision = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.RenameMemberAsync(memberId, name, expectedRosterRevision, expectedLeaderEpoch));

    public Task<TeamState> ChangeMemberRoleAsync(string teamId, string memberId, string role, long? expectedRosterRevision = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.ChangeMemberRoleAsync(memberId, role, expectedRosterRevision, expectedLeaderEpoch));

    public Task<TeamState> BindMemberSessionAsync(string teamId, string memberId, string sessionId, string? descriptor = null, long? expectedRosterRevision = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.BindMemberSessionAsync(memberId, sessionId, descriptor, expectedRosterRevision, expectedLeaderEpoch));

    public Task<TeamState> UnbindMemberSessionAsync(string teamId, string memberId, string sessionId, long? expectedRosterRevision = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.UnbindMemberSessionAsync(memberId, sessionId, expectedRosterRevision, expectedLeaderEpoch));

    public Task<TeamState> ArchiveMemberAsync(string teamId, string memberId, long? expectedRosterRevision = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.ArchiveMemberAsync(memberId, expectedRosterRevision, expectedLeaderEpoch));

    public Task<TeamState> UpdatePatrolSummaryAsync(string teamId, bool want, int own, int ownPaused, int boardOpen, bool enabled, long? nextDueAtMs, string? reason, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.UpdatePatrolSummaryAsync(want, own, ownPaused, boardOpen, enabled, nextDueAtMs, reason, expectedLeaderEpoch));

    public Task<TeamState> UpdateBehaviorSummaryAsync(string teamId, bool enabled, string? mode, Dictionary<string, string>? settings = null, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.UpdateBehaviorSummaryAsync(enabled, mode, settings, expectedLeaderEpoch));

    public Task<TeamState> UpdateAuditSummaryAsync(string teamId, long? decisionCount, long? findingCount, string? lastDecisionId, string? lastFindingId, long? lastAuditAtMs, long? expectedLeaderEpoch = null) =>
        CommitStateAsync(teamId, g => g.UpdateAuditSummaryAsync(decisionCount, findingCount, lastDecisionId, lastFindingId, lastAuditAtMs, expectedLeaderEpoch));
}
