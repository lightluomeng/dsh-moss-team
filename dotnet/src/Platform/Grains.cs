using Orleans;
using Orleans.Runtime;
using Orleans.Transactions.Abstractions;

namespace DshMossTeam.Platform;

public interface ITeamGrain : IGrainWithStringKey, IOutboxSource
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AuthoritySnapshot> InitializeAsync(string name);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AuthoritySnapshot> BindLeaderAsync(string sessionId);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AuthoritySnapshot> SetCommanderAsync(bool enabled);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AuthoritySnapshot> SetCooperativeAsync(bool enabled);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AuthoritySnapshot> SetConfigRevisionAsync(long revision);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AuthoritySnapshot> GetAuthoritySnapshotAsync();
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> GetStateAsync();
  [Transaction(TransactionOption.CreateOrJoin)]
  Task<TeamState> BindLeaderWithCasAsync(string sessionId, string? memberId, long? expectedLeaderEpoch, string? reason);
  [Transaction(TransactionOption.CreateOrJoin)]
  Task<TeamState> ReleaseLeaderOnRollbackAsync(string expectedSessionId, string? reason);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> SetCommanderWithOptionsAsync(bool enabled, List<string>? whitelist, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> SetLeaderModeAsync(string sessionId, string mode, List<string>? heroToolBlacklist, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> SetCooperativeWithOptionsAsync(bool enabled, long? expiresAtMs, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> PatchConfigAsync(string? modelPolicyId, Dictionary<string, string?>? values, long? expectedConfigRevision, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> SetConfigRevisionsAsync(long? toolPolicyRevision, long? policyRevision, long? ruleSetRevision, long? whitelistRevision, long? modelPolicyRevision, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> SetFacetAsync(string key, string value, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> RemoveFacetAsync(string key, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> SetFeatureAsync(string key, string value, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> RemoveFeatureAsync(string key, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> SetRolePermissionsAsync(string role, List<string> permissions, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> UpsertMemberAsync(string memberId, string name, string role, string? sessionId, string? sessionDescriptor, long? expectedRosterRevision, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> RenameMemberAsync(string memberId, string name, long? expectedRosterRevision, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> ChangeMemberRoleAsync(string memberId, string role, long? expectedRosterRevision, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> BindMemberSessionAsync(string memberId, string sessionId, string? descriptor, long? expectedRosterRevision, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> UnbindMemberSessionAsync(string memberId, string sessionId, long? expectedRosterRevision, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> ArchiveMemberAsync(string memberId, long? expectedRosterRevision, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> UpdatePatrolSummaryAsync(bool want, int own, int ownPaused, int boardOpen, bool enabled, long? nextDueAtMs, string? reason, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> UpdateBehaviorSummaryAsync(bool enabled, string? mode, Dictionary<string, string>? settings, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<TeamState> UpdateAuditSummaryAsync(long? decisionCount, long? findingCount, string? lastDecisionId, string? lastFindingId, long? lastAuditAtMs, long? expectedLeaderEpoch);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync();
}

public interface IBoardGrain : IGrainWithStringKey, IOutboxSource
{
    Task<string> CreateRootTaskAsync(string title);
    Task<BoardState> GetBoardAsync();
    Task<TaskCreateResult> CreateTaskAsync(TaskCreateRequest request);
    Task<MoveTaskResult> MoveTaskAsync(MoveTaskRequest request);
    Task<TreeSkeletonResult> GetTreeSkeletonAsync(TreeQuery query);
    Task<BoardProjectionResult> ApplyTaskProjectionAsync(TaskProjectionUpdate request);
    Task<BoardLifecycleResult> RemoveTaskAsync(TaskRemoveRequest request);
    Task<BoardLifecycleResult> ArchiveTaskAsync(TaskArchiveRequest request);
    Task<BoardLifecycleResult> RestoreTaskAsync(TaskRestoreRequest request);
    Task<BoardLifecycleResult> PurgeTaskAsync(TaskPurgeRequest request);
    Task<BoardLifecycleResult> BoardInitAsync(BoardInitRequest request);
    Task<BoardLifecycleResult> BoardMaintainAsync(BoardMaintainRequest request);
    Task<TaskBatchResult> ArchiveTaskBatchAsync(TaskBatchArchiveRequest request);
    Task<TaskBatchResult> RemoveTaskBatchAsync(TaskBatchRemoveRequest request);
    Task<TaskSubtreePageResult> GetSubtreePageAsync(TaskSubtreePageRequest request);
    Task<TaskRemoveReferenceResult> PrecheckRemoveReferencesAsync(TaskRemoveReferenceRequest request);
}

public interface ITaskGrain : IGrainWithStringKey, IOutboxSource
{
    Task<TaskState> InitializeAsync(string title);
    Task<TaskState> RenameAsync(string title);
    Task<TaskState> GetAsync();
    Task<TaskState> InitializeCreatedAsync(TaskInitializeRequest request);
    Task<TaskCardProjectionState> GetCardAsync();
    Task<TaskUpdateResult> UpdateTaskFieldsAsync(TaskFieldPatchRequest request);
    Task<TaskLifecycleResult> ChangeTaskAsync(TaskFieldPatchRequest request);
    Task<TaskLifecycleResult> StartTaskAsync(TaskStartRequest request);
    Task<TaskLifecycleResult> ProgressTaskAsync(TaskProgressRequest request);
    Task<TaskLifecycleResult> SubmitTaskAsync(TaskSubmitRequest request);
    Task<TaskLifecycleResult> CompleteTaskAsync(TaskSubmitRequest request);
    Task<TaskLifecycleResult> AcceptTaskAsync(TaskAcceptRequest request);
    Task<TaskLifecycleResult> ReopenTaskAsync(TaskReopenRequest request);
    Task<TaskLifecycleResult> StageToTaskAsync(TaskStageToRequest request);
    Task<TaskLifecycleResult> ArrangeTaskAsync(TaskArrangeRequest request);
}

public interface IMemberGrain : IGrainWithStringKey, IOutboxSource
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<MemberState> BindAsync(string memberId, string name, string sessionId);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<MemberState> GetAsync();
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<MemberState> ApplyUpsertAsync(string memberId, string name, string role, string? sessionId, string? sessionDescriptor, long? expectedRev);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<MemberState> RenameAsync(string memberId, string name, long? expectedRev);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<MemberState> ChangeRoleAsync(string memberId, string role, long? expectedRev);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<MemberState> BindSessionAsync(string memberId, string sessionId, string? descriptor, long? expectedRev);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<MemberState> UnbindSessionAsync(string memberId, string sessionId, long? expectedRev);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<MemberState> ArchiveAsync(string memberId, long? expectedRev);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<MemberState> SetReadyToRestAsync(string memberId, bool ready, long? expectedRev);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync();
}

public sealed class TeamGrain : Grain, ITeamGrain
{
    private const int MaxLeaderHistory = 32;
    private const int MaxFacets = 64;
    private const int MaxFeatures = 32;
    private readonly ITransactionalState<TeamState> _state;
    private readonly IGrainFactory _grains;
    private readonly TeamRegistryProvider _registryProvider;
    private readonly OutboxCommittedReaderRegistry _outboxReader;
    private readonly Dictionary<string, IssuedOutboxBatch> _issuedBatches = new(StringComparer.Ordinal);

    public TeamGrain([TransactionalState("team")] ITransactionalState<TeamState> state, IGrainFactory grains, TeamRegistryProvider registryProvider, OutboxCommittedReaderRegistry outboxReader)
    {
        _state = state;
        _grains = grains;
        _registryProvider = registryProvider;
        _outboxReader = outboxReader;
    }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private string SourceGrainKey => TeamKeys.TeamKey(TeamId);
    private const string StreamId = "team";

    private static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private async Task EnsureOutboxRegisteredAsync()
    {
        try { await _grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey(TeamId)).EnsureRegisteredAsync(SourceGrainKey, StreamId).ConfigureAwait(true); }
        catch (OutboxContractException) { throw; }
        catch (Exception ex) { throw new OutboxContractException("directory_unavailable", "team outbox directory unavailable", retryable: true, retryAfterMs: TeamOutboxLimits.DefaultRetryAfterMs, details: "directory_unavailable", inner: ex); }
    }

    private void AppendOutbox(TeamState state, IReadOnlyList<TeamOutboxDraft> drafts, long now)
    {
        var plan = TeamOutbox.PlanAppend(state.Outbox, state.OutboxBytes, state.NextLocalSeq, state.OutboxGeneration, state.OutboxMaxEvents, state.OutboxMaxBytes, SourceGrainKey, StreamId, drafts, now, TeamOutboxTestHooks.For(SourceGrainKey));
        if (plan.Events.Count == 0) return;
        state.Outbox.AddRange(plan.Events);
        state.NextLocalSeq = plan.NextLocalSeq;
        state.OutboxBytes = plan.NewBytes;
        state.OutboxGeneration = plan.NewGeneration;
    }

    private OutboxSourceCommittedSnapshot OutboxSnapshotOf(TeamState state) => new()
    {
        SourceGrainKey = SourceGrainKey,
        StreamId = StreamId,
        Generation = state.OutboxGeneration,
        OutboxBytes = state.OutboxBytes,
        NextLocalSeq = state.NextLocalSeq,
        LastAckedBatchGeneration = state.LastAckedBatchGeneration,
        Entries = state.Outbox.OrderBy(e => e.LocalSeq).Select(OutboxEngine.CopyEnvelope).ToList(),
        RecentAckedBatches = state.RecentAckedBatches.Select(OutboxEngine.CopyAckedBatch).ToList(),
    };

    private void RememberIssued(OutboxBatch batch)
    {
        if (batch.IsEmpty) return;
        _issuedBatches[batch.BatchId] = new IssuedOutboxBatch
        {
            BatchId = batch.BatchId, LeaseId = batch.LeaseId, Generation = batch.Generation,
            Entries = batch.Entries.Select(e => new AckedOutboxEntry { EventId = e.EventId, LocalSeq = e.LocalSeq, PayloadHash = e.PayloadHash }).ToList(),
        };
        while (_issuedBatches.Count > TeamOutboxLimits.MaxRecentAckedBatches)
        {
            var oldest = _issuedBatches.Keys.First();
            if (oldest == batch.BatchId) break;
            _issuedBatches.Remove(oldest);
        }
    }

    private AuthoritySnapshot SnapshotOf(TeamState state) => TeamAuthority.SnapshotOf(state);

    private static void RequireLeaderFence(TeamState state, long? expectedLeaderEpoch)
    {
        if (!state.Initialized) throw TeamCommandErrors.Fail("team_not_initialized", "team not initialized");
        if (string.IsNullOrWhiteSpace(state.LeaderSessionId)) throw TeamCommandErrors.Fail("leader_not_bound", "leader is not bound");
        if (!expectedLeaderEpoch.HasValue) throw TeamCommandErrors.Fail("leader_epoch_required", "leader-only commands require expectedLeaderEpoch");
        if (expectedLeaderEpoch.Value != state.LeaderEpoch)
            throw TeamCommandErrors.Fail("stale_leader_epoch", $"expected leader epoch {expectedLeaderEpoch.Value}, current {state.LeaderEpoch}");
    }

    private static void EnsureRosterRevision(TeamState state, long? expectedRosterRevision)
    {
        if (expectedRosterRevision.HasValue && expectedRosterRevision.Value != state.RosterRevision)
            throw TeamCommandErrors.Fail("roster_revision_conflict", $"expected roster revision {expectedRosterRevision.Value}, current {state.RosterRevision}");
    }

    private static List<string> ActiveSessionsOf(MemberState member) =>
        member.SessionBindings is null ? new List<string>() : member.SessionBindings.Values.Where(b => b.State == "active").Select(b => b.SessionId).OrderBy(s => s, StringComparer.Ordinal).ToList();

    private static void ApplyMemberIndex(TeamState state, MemberState member)
    {
        var active = member.Status == "active";
        var normalized = TeamAuthority.NormalizeMemberName(member.Name);
        foreach (var entry in state.MemberIndex.Values)
        {
            if (entry.MemberId == member.MemberId || entry.Status != "active") continue;
            if (string.Equals(entry.NormalizedName, normalized, StringComparison.Ordinal))
                throw TeamCommandErrors.Fail("member_name_conflict", $"member name '{member.Name}' is already used by active member '{entry.MemberId}'");
        }
        var activeSessions = active ? ActiveSessionsOf(member) : new List<string>();
        foreach (var sessionId in activeSessions)
        {
            if (state.SessionIndex.TryGetValue(sessionId, out var owner) && owner != member.MemberId)
                throw TeamCommandErrors.Fail("session_already_bound", $"session '{sessionId}' is already bound to member '{owner}'");
        }
        foreach (var key in state.SessionIndex.Where(p => p.Value == member.MemberId).Select(p => p.Key).ToList()) state.SessionIndex.Remove(key);
        foreach (var sessionId in activeSessions) state.SessionIndex[sessionId] = member.MemberId;
        state.MemberIndex[member.MemberId] = new MemberIndexEntryState
        {
            MemberId = member.MemberId,
            Name = member.Name,
            NormalizedName = normalized,
            Role = member.Role,
            Status = member.Status,
            ActiveSessionIds = activeSessions,
            Rev = member.Rev,
            UpdatedAtMs = member.UpdatedAtMs,
        };
    }

    private async Task<MemberState> LoadExistingMemberAsync(TeamState current, string memberId)
    {
        var memberGrain = _grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey(TeamId, memberId));
        var member = await memberGrain.GetAsync().ConfigureAwait(true);
        if (string.IsNullOrEmpty(member.MemberId))
        {
            if (current.MemberIndex.TryGetValue(memberId, out var entry) && entry.Status == "active") throw TeamCommandErrors.Fail("member_state_missing", $"member '{memberId}' index exists without profile");
            throw TeamCommandErrors.Fail("member_not_found", $"member '{memberId}' does not exist");
        }
        return member;
    }

    private async Task<TeamState> BindLeaderCoreAsync(string sessionId, string? memberId, long? expectedLeaderEpoch, string? reason)
    {
        var teamId = TeamId;
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        var updated = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            if (!s.Initialized) throw TeamCommandErrors.Fail("team_not_initialized", "team not initialized");
            if (expectedLeaderEpoch.HasValue && expectedLeaderEpoch.Value != s.LeaderEpoch)
                throw TeamCommandErrors.Fail("stale_leader_epoch", $"expected leader epoch {expectedLeaderEpoch.Value}, current {s.LeaderEpoch}");
            var session = TeamAuthority.ValidateSessionId(sessionId);
            var member = string.IsNullOrWhiteSpace(memberId) ? null : TeamAuthority.ValidateMemberId(memberId);
            if (member is not null)
            {
                if (!s.MemberIndex.TryGetValue(member, out var entry) || entry.Status != "active")
                    throw TeamCommandErrors.Fail("member_not_found", $"leader member '{member}' is not an active member");
            }
            var reasonText = string.IsNullOrWhiteSpace(reason) ? "bind" : TeamAuthority.ValidateOptionalText(reason, 256, "invalid_leader_reason", "leader reason") ?? "bind";
            var previousEpoch = s.LeaderEpoch;
            var previous = s.LeaderSessionId;
            if (s.LeaderHistory.Count > 0)
            {
                var lastCurrent = s.LeaderHistory.LastOrDefault(h => h.ReplacedAtMs is null);
                if (lastCurrent is not null && string.Equals(lastCurrent.SessionId, previous, StringComparison.Ordinal)) lastCurrent.ReplacedAtMs = now;
            }
            s.LeaderSessionId = session;
            s.LeaderMemberId = member;
            s.LeaderEpoch = Math.Max(1, s.LeaderEpoch + 1);
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.LeaderBoundAtMs = now;
            s.LeaderHistory.Add(new LeaderBindingState { SessionId = session, MemberId = member, Epoch = s.LeaderEpoch, BoundAtMs = now, Reason = reasonText });
            if (s.LeaderHistory.Count > MaxLeaderHistory) s.LeaderHistory.RemoveRange(0, s.LeaderHistory.Count - MaxLeaderHistory);
            s.CommanderEnabled = false;
            if (s.Commander.Whitelist is { Count: > 0 }) s.WhitelistRevision = Math.Max(1, s.WhitelistRevision + 1);
            s.Commander = new CommanderState { Enabled = false, LeaderEpoch = s.LeaderEpoch, WhitelistRevision = s.WhitelistRevision, Whitelist = new List<string>(), UpdatedAtMs = now };
            var previousMode = s.LeaderMode.UpdatedAtMs > 0 ? s.LeaderMode.Mode : LeaderModes.Normal;
            var modeWasScoped = s.LeaderMode.UpdatedAtMs > 0 && (!string.Equals(previousMode, LeaderModes.Normal, StringComparison.Ordinal) || !string.IsNullOrEmpty(s.LeaderMode.OwnerSessionId));
            s.LeaderMode.Mode = LeaderModes.Normal;
            s.LeaderMode.OwnerSessionId = null;
            s.LeaderMode.LeaderEpoch = s.LeaderEpoch;
            s.LeaderMode.UpdatedAtMs = now;
            if (modeWasScoped) { s.LeaderMode.Revision = Math.Max(1, s.LeaderMode.Revision + 1); s.ToolPolicyRevision = Math.Max(1, s.ToolPolicyRevision + 1); }
            s.Coop = new CoopState { Enabled = false, Status = "off", LeaderEpoch = s.LeaderEpoch, UpdatedAtMs = now };
            s.CooperativeEnabled = false;
            s.Features ??= new Dictionary<string, string>();
            AppendOutbox(s, new[] { TeamOutbox.TeamLeaderChanged(session, s.LeaderEpoch, previousEpoch > 0 ? previousEpoch : (long?)null, reasonText) }, now);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
        return updated;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AuthoritySnapshot> InitializeAsync(string name)
    {
        var teamId = TeamId;
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        var updated = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            var wasInitialized = s.Initialized;
            var previousName = s.Name ?? "";
            if (string.IsNullOrEmpty(s.Incarnation)) s.Incarnation = Guid.NewGuid().ToString("N");
            var requested = (name ?? "").Trim();
            var changedName = requested.Length > 0 && !string.Equals(s.Name, requested, StringComparison.Ordinal);
            if (string.IsNullOrWhiteSpace(s.Name) || changedName) s.Name = requested;
            if (!s.Initialized)
            {
                s.Initialized = true;
                if (s.Status == "active" && s.AuthoritySeq == 0) { s.AuthoritySeq = 1; s.LeaderEpoch = Math.Max(1, s.LeaderEpoch); }
                if (s.AuthoritySeq <= 0) s.AuthoritySeq = 1;
                if (s.LeaderEpoch <= 0) s.LeaderEpoch = 1;
            }
            else if (changedName)
            {
                s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            }
            var drafts = new List<TeamOutboxDraft>();
            if (!wasInitialized && !string.IsNullOrWhiteSpace(s.Name)) drafts.Add(TeamOutbox.TeamCreated(s.Name, string.IsNullOrEmpty(s.Status) ? "active" : s.Status));
            else if (changedName && !string.IsNullOrWhiteSpace(s.Name)) drafts.Add(TeamOutbox.TeamRenamed(s.Name, string.IsNullOrWhiteSpace(previousName) ? null : previousName));
            if (drafts.Count > 0) AppendOutbox(s, drafts, now);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
        return SnapshotOf(updated);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AuthoritySnapshot> BindLeaderAsync(string sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) throw new ArgumentException("sessionId 不能为空", nameof(sessionId));
        var updated = await BindLeaderCoreAsync(sessionId.Trim(), null, null, "bind").ConfigureAwait(true);
        return SnapshotOf(updated);
    }

  [Transaction(TransactionOption.CreateOrJoin)]
  public async Task<TeamState> BindLeaderWithCasAsync(string sessionId, string? memberId, long? expectedLeaderEpoch, string? reason)
    {
        if (!expectedLeaderEpoch.HasValue) throw TeamCommandErrors.Fail("leader_epoch_required", "leader takeover requires expectedLeaderEpoch");
    return await BindLeaderCoreAsync(sessionId, memberId, expectedLeaderEpoch, reason).ConfigureAwait(true);
  }

  [Transaction(TransactionOption.CreateOrJoin)]
  public async Task<TeamState> ReleaseLeaderOnRollbackAsync(string expectedSessionId, string? reason)
  {
    var teamId = TeamId;
    var expected = TeamAuthority.ValidateSessionId(expectedSessionId);
    var reasonText = string.IsNullOrWhiteSpace(reason) ? "rollback" : TeamAuthority.ValidateOptionalText(reason, 256, "invalid_leader_reason", "leader reason") ?? "rollback";
    await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
    return await _state.PerformUpdate(s =>
    {
      var now = NowMs;
      TeamAuthority.Normalize(s, teamId, _registryProvider, now);
      if (!s.Initialized || !string.Equals(s.LeaderSessionId, expected, StringComparison.Ordinal)) return s;
      var previousEpoch = s.LeaderEpoch;
      if (s.LeaderHistory.Count > 0)
      {
        var lastCurrent = s.LeaderHistory.LastOrDefault(h => h.ReplacedAtMs is null);
        if (lastCurrent is not null && string.Equals(lastCurrent.SessionId, expected, StringComparison.Ordinal)) lastCurrent.ReplacedAtMs = now;
      }
      s.LeaderSessionId = null;
      s.LeaderMemberId = null;
      s.LeaderEpoch = Math.Max(1, s.LeaderEpoch + 1);
      s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
      s.LeaderBoundAtMs = 0;
      AppendOutbox(s, new[] { TeamOutbox.TeamLeaderChanged(null, s.LeaderEpoch, previousEpoch > 0 ? previousEpoch : (long?)null, reasonText) }, now);
      s.UpdatedAtMs = now;
      return s;
    }).ConfigureAwait(true);
  }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AuthoritySnapshot> SetCommanderAsync(bool enabled)
    {
        var teamId = TeamId;
        var updated = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            if (!s.Initialized) throw new InvalidOperationException("team not initialized");
            s.Commander.Enabled = enabled;
            s.Commander.OwnerSessionId = s.LeaderSessionId;
            s.Commander.LeaderEpoch = s.LeaderEpoch;
            s.Commander.UpdatedAtMs = now;
            s.CommanderEnabled = enabled;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
        return SnapshotOf(updated);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> SetCommanderWithOptionsAsync(bool enabled, List<string>? whitelist, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            var validated = whitelist is null ? null : TeamAuthority.ValidateWhitelist(whitelist);
            var whitelistChanged = validated is not null && !s.Commander.Whitelist.SequenceEqual(validated, StringComparer.Ordinal);
            var changed = s.Commander.Enabled != enabled || whitelistChanged || !string.Equals(s.Commander.OwnerSessionId, s.LeaderSessionId, StringComparison.Ordinal) || s.Commander.LeaderEpoch != s.LeaderEpoch;
            if (!changed) return s;
            s.Commander.Enabled = enabled;
            s.Commander.OwnerSessionId = s.LeaderSessionId;
            s.Commander.LeaderEpoch = s.LeaderEpoch;
            if (validated is not null) s.Commander.Whitelist = validated;
            if (whitelistChanged)
            {
                s.WhitelistRevision = Math.Max(1, s.WhitelistRevision + 1);
                s.Commander.WhitelistRevision = s.WhitelistRevision;
            }
            s.Commander.UpdatedAtMs = now;
            s.CommanderEnabled = enabled;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> SetLeaderModeAsync(string sessionId, string mode, List<string>? heroToolBlacklist, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            if (!s.Initialized) throw TeamCommandErrors.Fail("team_not_initialized", "team not initialized");
            if (string.IsNullOrEmpty(s.LeaderSessionId) || !string.Equals(s.LeaderSessionId, sessionId, StringComparison.Ordinal))
                throw TeamCommandErrors.Fail("leader_mode_forbidden", "only the current bound leader may switch leader mode");
            RequireLeaderFence(s, expectedLeaderEpoch);
            if (s.LeaderMode.UpdatedAtMs > 0 && !LeaderModes.IsMode(s.LeaderMode.Mode))
                throw TeamCommandErrors.Fail("leader_mode_state_invalid", "stored leader mode is invalid; rebind the leader to recover");
            var normalized = (mode ?? "").Trim().ToLowerInvariant();
            if (!LeaderModes.IsMode(normalized))
                throw TeamCommandErrors.Fail("invalid_leader_mode", "mode must be normal, commander or hero");
            var changed = !string.Equals(s.LeaderMode.Mode, normalized, StringComparison.Ordinal)
                || !string.Equals(s.LeaderMode.OwnerSessionId, sessionId, StringComparison.Ordinal)
                || s.LeaderMode.LeaderEpoch != s.LeaderEpoch
                || s.Commander.Enabled != string.Equals(normalized, LeaderModes.Commander, StringComparison.Ordinal);
            if (heroToolBlacklist is not null)
            {
                var valid = heroToolBlacklist.Where(n => !string.IsNullOrWhiteSpace(n) && n.Length <= 64 && n.All(c => char.IsLetterOrDigit(c) || c is '_' or '-' or '.' or '*')).Select(n => n.Trim()).Distinct(StringComparer.Ordinal).ToList();
                var rejected = heroToolBlacklist.Count - valid.Count;
                if (valid.Count == 0)
                {
                    s.LeaderMode.HeroToolBlacklist = new List<string>();
                    s.LeaderMode.HeroBlacklistFallback = true;
                    s.LeaderMode.HeroBlacklistRejected = rejected;
                }
                else
                {
                    s.LeaderMode.HeroToolBlacklist = valid;
                    s.LeaderMode.HeroBlacklistFallback = false;
                    s.LeaderMode.HeroBlacklistRejected = Math.Max(0, rejected);
                }
                changed = true;
            }
            s.LeaderMode.Mode = normalized;
            s.LeaderMode.OwnerSessionId = sessionId;
            s.LeaderMode.LeaderEpoch = s.LeaderEpoch;
            s.LeaderMode.UpdatedAtMs = now;
            s.Commander.Enabled = string.Equals(normalized, LeaderModes.Commander, StringComparison.Ordinal);
            s.Commander.OwnerSessionId = s.LeaderSessionId;
            s.Commander.LeaderEpoch = s.LeaderEpoch;
            s.Commander.UpdatedAtMs = now;
            s.CommanderEnabled = s.Commander.Enabled;
            if (changed)
            {
                s.LeaderMode.Revision = Math.Max(1, s.LeaderMode.Revision + 1);
                s.ToolPolicyRevision = Math.Max(1, s.ToolPolicyRevision + 1);
                s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
                s.UpdatedAtMs = now;
            }
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AuthoritySnapshot> SetCooperativeAsync(bool enabled)
    {
        var teamId = TeamId;
        var updated = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            if (!s.Initialized) throw new InvalidOperationException("team not initialized");
            s.Coop.Enabled = enabled;
            s.Coop.OwnerSessionId = s.LeaderSessionId;
            s.Coop.LeaderEpoch = s.LeaderEpoch;
            s.Coop.ExpiresAtMs = null;
            s.Coop.Status = enabled ? "on" : "off";
            s.Coop.UpdatedAtMs = now;
            s.CooperativeEnabled = enabled;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
        return SnapshotOf(updated);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> SetCooperativeWithOptionsAsync(bool enabled, long? expiresAtMs, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            var expiry = enabled ? expiresAtMs : null;
            if (enabled && expiry.HasValue && expiry.Value <= now) throw TeamCommandErrors.Fail("coop_expiry_invalid", "coop expiry must be in the future");
            var changed = s.Coop.Enabled != enabled || s.Coop.ExpiresAtMs != expiry || !string.Equals(s.Coop.OwnerSessionId, s.LeaderSessionId, StringComparison.Ordinal) || s.Coop.LeaderEpoch != s.LeaderEpoch;
            if (!changed) return s;
            s.Coop.Enabled = enabled;
            s.Coop.OwnerSessionId = s.LeaderSessionId;
            s.Coop.LeaderEpoch = s.LeaderEpoch;
            s.Coop.ExpiresAtMs = expiry;
            s.Coop.Status = !enabled ? "off" : "on";
            s.Coop.UpdatedAtMs = now;
            s.CooperativeEnabled = enabled;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AuthoritySnapshot> SetConfigRevisionAsync(long revision)
    {
        if (revision < 0) throw new ArgumentOutOfRangeException(nameof(revision));
        var teamId = TeamId;
        var updated = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            if (!s.Initialized) throw new InvalidOperationException("team not initialized");
            s.ConfigRevision = revision;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
        return SnapshotOf(updated);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> PatchConfigAsync(string? modelPolicyId, Dictionary<string, string?>? values, long? expectedConfigRevision, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            if (expectedConfigRevision.HasValue && expectedConfigRevision.Value != s.ConfigRevision)
                throw TeamCommandErrors.Fail("config_revision_conflict", $"expected config revision {expectedConfigRevision.Value}, current {s.ConfigRevision}");
            var next = new Dictionary<string, string>(s.ConfigValues, StringComparer.Ordinal);
            if (values is not null)
            {
                foreach (var pair in values)
                {
                    var key = (pair.Key ?? "").Trim();
                    if (key.Length == 0 || key.Length > 64 || key.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_config", "config key must be 1-64 non-control characters");
                    if (pair.Value is null) { next.Remove(key); continue; }
                    if (pair.Value.Length > 2048 || pair.Value.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_config", "config value exceeds 2048 characters or contains control characters");
                    next[key] = pair.Value;
                }
                if (next.Count > 64) throw TeamCommandErrors.Fail("invalid_config", "config values are limited to 64 entries");
            }
            string? nextModel = null;
            var modelSpecified = modelPolicyId is not null;
            if (modelSpecified)
            {
                nextModel = modelPolicyId!.Trim();
                if (nextModel.Length == 0) nextModel = null;
                if (nextModel is not null && (nextModel.Length > 128 || nextModel.Any(char.IsControl))) throw TeamCommandErrors.Fail("invalid_config", "modelPolicyId exceeds 128 characters or contains control characters");
            }
            var valuesChanged = next.Count != s.ConfigValues.Count || next.Any(pair => !s.ConfigValues.TryGetValue(pair.Key, out var old) || !string.Equals(old, pair.Value, StringComparison.Ordinal));
            var modelChanged = modelSpecified && !string.Equals(s.ModelPolicyId, nextModel, StringComparison.Ordinal);
            if (!valuesChanged && !modelChanged) return s;
            s.ConfigValues = next;
            if (modelChanged)
            {
                s.ModelPolicyId = nextModel;
                s.ModelPolicyRevision = Math.Max(1, s.ModelPolicyRevision + 1);
            }
            s.ConfigRevision = Math.Max(1, s.ConfigRevision + 1);
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> SetConfigRevisionsAsync(long? toolPolicyRevision, long? policyRevision, long? ruleSetRevision, long? whitelistRevision, long? modelPolicyRevision, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            void Check(long? value, long current, string name)
            {
                if (!value.HasValue) return;
                if (value.Value < 0) throw TeamCommandErrors.Fail("invalid_config_revision", name + " cannot be negative");
                if (value.Value < current) throw TeamCommandErrors.Fail("revision_regression", $"{name} cannot regress from {current} to {value.Value}");
            }
            Check(toolPolicyRevision, s.ToolPolicyRevision, "toolPolicyRevision");
            Check(policyRevision, s.PolicyRevision, "policyRevision");
            Check(ruleSetRevision, s.RuleSetRevision, "ruleSetRevision");
            Check(whitelistRevision, s.WhitelistRevision, "whitelistRevision");
            Check(modelPolicyRevision, s.ModelPolicyRevision, "modelPolicyRevision");
            var changed = (toolPolicyRevision.HasValue && toolPolicyRevision.Value != s.ToolPolicyRevision)
                || (policyRevision.HasValue && policyRevision.Value != s.PolicyRevision)
                || (ruleSetRevision.HasValue && ruleSetRevision.Value != s.RuleSetRevision)
                || (whitelistRevision.HasValue && whitelistRevision.Value != s.WhitelistRevision)
                || (modelPolicyRevision.HasValue && modelPolicyRevision.Value != s.ModelPolicyRevision);
            if (!changed) return s;
            if (toolPolicyRevision.HasValue) s.ToolPolicyRevision = toolPolicyRevision.Value;
            if (policyRevision.HasValue) s.PolicyRevision = policyRevision.Value;
            if (ruleSetRevision.HasValue) s.RuleSetRevision = ruleSetRevision.Value;
            if (whitelistRevision.HasValue) s.WhitelistRevision = whitelistRevision.Value;
            if (modelPolicyRevision.HasValue) s.ModelPolicyRevision = modelPolicyRevision.Value;
            s.ConfigRevision = Math.Max(1, s.ConfigRevision + 1);
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> SetFacetAsync(string key, string value, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            var name = (key ?? "").Trim();
            if (name.Length == 0 || name.Length > 64 || name.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_facet", "facet key must be 1-64 non-control characters");
            var text = value ?? "";
            if (text.Length > 1024 || text.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_facet", "facet value exceeds 1024 characters or contains control characters");
            if (s.Facets.TryGetValue(name, out var existing) && string.Equals(existing, text, StringComparison.Ordinal)) return s;
            if (!s.Facets.ContainsKey(name) && s.Facets.Count >= MaxFacets) throw TeamCommandErrors.Fail("facet_limit", $"facets are limited to {MaxFacets} entries");
            s.Facets[name] = text;
            s.FacetRevision++;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> RemoveFacetAsync(string key, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            var name = (key ?? "").Trim();
            if (!s.Facets.Remove(name)) return s;
            s.FacetRevision++;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> SetFeatureAsync(string key, string value, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            var name = (key ?? "").Trim();
            if (name.Length == 0 || name.Length > 64 || name.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_feature", "feature key must be 1-64 non-control characters");
            var text = value ?? "";
            if (text.Length > 256 || text.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_feature", "feature value exceeds 256 characters or contains control characters");
            if (s.Features.TryGetValue(name, out var existing) && string.Equals(existing, text, StringComparison.Ordinal)) return s;
            if (!s.Features.ContainsKey(name) && s.Features.Count >= MaxFeatures) throw TeamCommandErrors.Fail("feature_limit", $"features are limited to {MaxFeatures} entries");
            s.Features[name] = text;
            s.FeaturesRevision++;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> RemoveFeatureAsync(string key, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            var name = (key ?? "").Trim();
            if (!s.Features.Remove(name)) return s;
            s.FeaturesRevision++;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> SetRolePermissionsAsync(string role, List<string> permissions, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            var normalizedRole = (role ?? "").Trim();
            if (!TeamAuthority.AllRoles.Contains(normalizedRole, StringComparer.Ordinal)) throw TeamCommandErrors.Fail("invalid_role", $"unknown role '{normalizedRole}'");
            var validated = TeamAuthority.ValidatePermissions(permissions);
            var existing = s.RolePermissions.TryGetValue(normalizedRole, out var current) ? current : new List<string>();
            if (existing.SequenceEqual(validated, StringComparer.Ordinal)) return s;
            s.RolePermissions[normalizedRole] = validated;
            s.RosterRevision = Math.Max(1, s.RosterRevision + 1);
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> UpsertMemberAsync(string memberId, string name, string role, string? sessionId, string? sessionDescriptor, long? expectedRosterRevision, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        var id = TeamAuthority.ValidateMemberId(memberId);
        var displayName = TeamAuthority.DisplayMemberName(name);
        var normalizedName = TeamAuthority.NormalizeMemberName(name);
        var normalizedRole = TeamAuthority.ValidateMemberRole(role);
        var session = string.IsNullOrWhiteSpace(sessionId) ? null : TeamAuthority.ValidateSessionId(sessionId);
        var descriptor = TeamAuthority.ValidateOptionalText(sessionDescriptor, 128, "invalid_session_descriptor", "session descriptor");
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        var current = await _state.PerformRead(s => s).ConfigureAwait(true);
        RequireLeaderFence(current, expectedLeaderEpoch);
        foreach (var entry in current.MemberIndex.Values)
        {
            if (entry.MemberId == id || entry.Status != "active") continue;
            if (string.Equals(entry.NormalizedName, normalizedName, StringComparison.Ordinal)) throw TeamCommandErrors.Fail("member_name_conflict", $"member name '{displayName}' is already used by active member '{entry.MemberId}'");
        }
        if (session is not null && current.SessionIndex.TryGetValue(session, out var owner) && owner != id) throw TeamCommandErrors.Fail("session_already_bound", $"session '{session}' is already bound to member '{owner}'");
        var memberGrain = _grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey(teamId, id));
        var member = await memberGrain.ApplyUpsertAsync(id, displayName, normalizedRole, session, descriptor, null).ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            EnsureRosterRevision(s, expectedRosterRevision);
            ApplyMemberIndex(s, member);
            s.RosterRevision = Math.Max(1, s.RosterRevision + 1);
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> RenameMemberAsync(string memberId, string name, long? expectedRosterRevision, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        var id = TeamAuthority.ValidateMemberId(memberId);
        var displayName = TeamAuthority.DisplayMemberName(name);
        var normalizedName = TeamAuthority.NormalizeMemberName(name);
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        var current = await _state.PerformRead(s => s).ConfigureAwait(true);
        RequireLeaderFence(current, expectedLeaderEpoch);
        foreach (var entry in current.MemberIndex.Values)
        {
            if (entry.MemberId == id || entry.Status != "active") continue;
            if (string.Equals(entry.NormalizedName, normalizedName, StringComparison.Ordinal)) throw TeamCommandErrors.Fail("member_name_conflict", $"member name '{displayName}' is already used by active member '{entry.MemberId}'");
        }
        var existing = await LoadExistingMemberAsync(current, id).ConfigureAwait(true);
        if (existing.Status == "archived") throw TeamCommandErrors.Fail("member_archived", $"member '{id}' is archived");
        var memberGrain = _grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey(teamId, id));
        var member = await memberGrain.RenameAsync(id, displayName, null).ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            EnsureRosterRevision(s, expectedRosterRevision);
            ApplyMemberIndex(s, member);
            s.RosterRevision = Math.Max(1, s.RosterRevision + 1);
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> ChangeMemberRoleAsync(string memberId, string role, long? expectedRosterRevision, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        var id = TeamAuthority.ValidateMemberId(memberId);
        var normalizedRole = TeamAuthority.ValidateMemberRole(role);
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        var current = await _state.PerformRead(s => s).ConfigureAwait(true);
        RequireLeaderFence(current, expectedLeaderEpoch);
        var existing = await LoadExistingMemberAsync(current, id).ConfigureAwait(true);
        if (existing.Status == "archived") throw TeamCommandErrors.Fail("member_archived", $"member '{id}' is archived");
        var memberGrain = _grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey(teamId, id));
        var member = await memberGrain.ChangeRoleAsync(id, normalizedRole, null).ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            EnsureRosterRevision(s, expectedRosterRevision);
            ApplyMemberIndex(s, member);
            s.RosterRevision = Math.Max(1, s.RosterRevision + 1);
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> BindMemberSessionAsync(string memberId, string sessionId, string? descriptor, long? expectedRosterRevision, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        var id = TeamAuthority.ValidateMemberId(memberId);
        var session = TeamAuthority.ValidateSessionId(sessionId);
        var desc = TeamAuthority.ValidateOptionalText(descriptor, 128, "invalid_session_descriptor", "session descriptor");
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        var current = await _state.PerformRead(s => s).ConfigureAwait(true);
        RequireLeaderFence(current, expectedLeaderEpoch);
        if (current.SessionIndex.TryGetValue(session, out var owner) && owner != id) throw TeamCommandErrors.Fail("session_already_bound", $"session '{session}' is already bound to member '{owner}'");
        var existing = await LoadExistingMemberAsync(current, id).ConfigureAwait(true);
        if (existing.Status == "archived") throw TeamCommandErrors.Fail("member_archived", $"member '{id}' is archived");
        var memberGrain = _grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey(teamId, id));
        var member = await memberGrain.BindSessionAsync(id, session, desc, null).ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            EnsureRosterRevision(s, expectedRosterRevision);
            ApplyMemberIndex(s, member);
            s.RosterRevision = Math.Max(1, s.RosterRevision + 1);
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> UnbindMemberSessionAsync(string memberId, string sessionId, long? expectedRosterRevision, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        var id = TeamAuthority.ValidateMemberId(memberId);
        var session = TeamAuthority.ValidateSessionId(sessionId);
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        var current = await _state.PerformRead(s => s).ConfigureAwait(true);
        RequireLeaderFence(current, expectedLeaderEpoch);
        var existing = await LoadExistingMemberAsync(current, id).ConfigureAwait(true);
        if (existing.Status == "archived") throw TeamCommandErrors.Fail("member_archived", $"member '{id}' is archived");
        var memberGrain = _grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey(teamId, id));
        var member = await memberGrain.UnbindSessionAsync(id, session, null).ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            EnsureRosterRevision(s, expectedRosterRevision);
            ApplyMemberIndex(s, member);
            s.RosterRevision = Math.Max(1, s.RosterRevision + 1);
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> ArchiveMemberAsync(string memberId, long? expectedRosterRevision, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        var id = TeamAuthority.ValidateMemberId(memberId);
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        var current = await _state.PerformRead(s => s).ConfigureAwait(true);
        RequireLeaderFence(current, expectedLeaderEpoch);
        if (string.Equals(current.LeaderMemberId, id, StringComparison.Ordinal)) throw TeamCommandErrors.Fail("member_is_leader", $"member '{id}' is the bound leader and cannot be archived");
        var existing = await LoadExistingMemberAsync(current, id).ConfigureAwait(true);
        if (existing.Status == "archived")
        {
            EnsureRosterRevision(current, expectedRosterRevision);
            return await _state.PerformRead(s => s).ConfigureAwait(true);
        }
        var memberGrain = _grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey(teamId, id));
        var member = await memberGrain.ArchiveAsync(id, null).ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            EnsureRosterRevision(s, expectedRosterRevision);
            ApplyMemberIndex(s, member);
            s.RosterRevision = Math.Max(1, s.RosterRevision + 1);
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> UpdatePatrolSummaryAsync(bool want, int own, int ownPaused, int boardOpen, bool enabled, long? nextDueAtMs, string? reason, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            if (own < 0 || ownPaused < 0 || boardOpen < 0) throw TeamCommandErrors.Fail("invalid_patrol", "patrol counters cannot be negative");
            if (nextDueAtMs is < 0) throw TeamCommandErrors.Fail("invalid_patrol", "nextDueAtMs cannot be negative");
            var text = TeamAuthority.ValidateOptionalText(reason, 160, "invalid_patrol", "patrol reason");
            var changed = s.Patrol.Want != want || s.Patrol.Own != own || s.Patrol.OwnPaused != ownPaused || s.Patrol.BoardOpen != boardOpen || s.Patrol.Enabled != enabled || s.Patrol.NextDueAtMs != nextDueAtMs || !string.Equals(s.Patrol.Reason, text, StringComparison.Ordinal);
            if (!changed) return s;
            s.Patrol = new PatrolSummaryState { Want = want, Own = own, OwnPaused = ownPaused, BoardOpen = boardOpen, Enabled = enabled, NextDueAtMs = nextDueAtMs, LastPatrolAtMs = now, Reason = text, Revision = s.Patrol.Revision + 1, UpdatedAtMs = now };
            s.PatrolRevision = s.Patrol.Revision;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> UpdateBehaviorSummaryAsync(bool enabled, string? mode, Dictionary<string, string>? settings, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            var modeText = TeamAuthority.ValidateOptionalText(mode, 64, "invalid_behavior", "behavior mode");
            var validatedSettings = settings is null ? null : TeamAuthority.ValidateSettings(settings);
            var settingsChanged = validatedSettings is not null && !SettingsEqual(s.Behavior.Settings, validatedSettings);
            var changed = s.Behavior.Enabled != enabled || !string.Equals(s.Behavior.Mode, modeText, StringComparison.Ordinal) || settingsChanged;
            if (!changed) return s;
            s.Behavior.Enabled = enabled;
            s.Behavior.Mode = modeText;
            if (validatedSettings is not null) s.Behavior.Settings = validatedSettings;
            s.Behavior.Revision++;
            s.Behavior.UpdatedAtMs = now;
            s.BehaviorRevision = s.Behavior.Revision;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    private static bool SettingsEqual(Dictionary<string, string>? a, Dictionary<string, string> b)
    {
        var left = a ?? new Dictionary<string, string>();
        return left.Count == b.Count && left.All(pair => b.TryGetValue(pair.Key, out var value) && string.Equals(value, pair.Value, StringComparison.Ordinal));
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> UpdateAuditSummaryAsync(long? decisionCount, long? findingCount, string? lastDecisionId, string? lastFindingId, long? lastAuditAtMs, long? expectedLeaderEpoch)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamAuthority.Normalize(s, teamId, _registryProvider, now);
            RequireLeaderFence(s, expectedLeaderEpoch);
            if (decisionCount is < 0 || findingCount is < 0 || lastAuditAtMs is < 0) throw TeamCommandErrors.Fail("invalid_audit_summary", "audit summary counters cannot be negative");
            if (decisionCount.HasValue && decisionCount.Value < s.Audit.DecisionCount) throw TeamCommandErrors.Fail("invalid_audit_summary", "decisionCount cannot regress");
            if (findingCount.HasValue && findingCount.Value < s.Audit.FindingCount) throw TeamCommandErrors.Fail("invalid_audit_summary", "findingCount cannot regress");
            var lastDecision = TeamAuthority.ValidateOptionalText(lastDecisionId, 128, "invalid_audit_summary", "lastDecisionId");
            var lastFinding = TeamAuthority.ValidateOptionalText(lastFindingId, 128, "invalid_audit_summary", "lastFindingId");
            var changed = (decisionCount.HasValue && decisionCount.Value != s.Audit.DecisionCount)
                || (findingCount.HasValue && findingCount.Value != s.Audit.FindingCount)
                || (lastDecision is not null && !string.Equals(lastDecision, s.Audit.LastDecisionId, StringComparison.Ordinal))
                || (lastFinding is not null && !string.Equals(lastFinding, s.Audit.LastFindingId, StringComparison.Ordinal))
                || (lastAuditAtMs.HasValue && lastAuditAtMs.Value != s.Audit.LastAuditAtMs);
            if (!changed) return s;
            if (decisionCount.HasValue) s.Audit.DecisionCount = decisionCount.Value;
            if (findingCount.HasValue) s.Audit.FindingCount = findingCount.Value;
            if (lastDecision is not null) s.Audit.LastDecisionId = lastDecision;
            if (lastFinding is not null) s.Audit.LastFindingId = lastFinding;
            if (lastAuditAtMs.HasValue) s.Audit.LastAuditAtMs = lastAuditAtMs.Value;
            s.Audit.Revision++;
            s.Audit.UpdatedAtMs = now;
            s.AuditSummaryRevision = s.Audit.Revision;
            s.AuthoritySeq = Math.Max(1, s.AuthoritySeq + 1);
            s.UpdatedAtMs = now;
            return s;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AuthoritySnapshot> GetAuthoritySnapshotAsync()
    {
        var state = await _state.PerformRead(s => s).ConfigureAwait(true);
        var snapshot = SnapshotOf(state);
        snapshot.TeamId = TeamId;
        return snapshot;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<TeamState> GetStateAsync() => await _state.PerformRead(s => s).ConfigureAwait(true);

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync()
    {
        var teamId = TeamId;
        var now = NowMs;
        return await _state.PerformRead(s =>
        {
            TeamOutbox.Normalize(s);
            s.TeamId = teamId;
            return OutboxSnapshotOf(s);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes)
    {
        OutboxSourceCommittedSnapshot? snapshot = null;
        var reader = _outboxReader?.Reader;
        if (reader is not null)
        {
            try { snapshot = await _state.PerformRead(s => { TeamOutbox.Normalize(s); s.TeamId = TeamId; return OutboxSnapshotOf(s); }).ConfigureAwait(true); }
            catch (Exception ex) when (ex is not OutboxContractException) { throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed snapshot reader failed", retryable: true, details: "reader_failed", retryAfterMs: 1000, inner: ex); }
            if (snapshot is null) throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot is rebuilding", retryable: true, details: "snapshot_absent", retryAfterMs: 1000);
        }
        else throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot reader is not available", retryable: true, details: "reader_absent", retryAfterMs: 1000);
        if (!string.Equals(snapshot.SourceGrainKey, SourceGrainKey, StringComparison.Ordinal) || !string.Equals(snapshot.StreamId, StreamId, StringComparison.Ordinal))
            throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "committed snapshot source/stream mismatch");
        OutboxBatch batch;
        try { batch = OutboxEngine.TakeSlice(snapshot, SourceGrainKey, StreamId, leaseId, maxEvents, maxBytes); }
        catch (OutboxContractException) { throw; }
        catch (Exception ex) { throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "team committed snapshot invalid: " + ex.Message, inner: ex); }
        RememberIssued(batch);
        return batch;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null)
    {
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            TeamOutbox.Normalize(s);
            s.TeamId = teamId;
            _issuedBatches.TryGetValue(batchId ?? "", out var issued);
            var plan = OutboxEngine.PlanAck(SourceGrainKey, StreamId, s.Outbox, s.OutboxBytes, s.OutboxGeneration, s.LastAckedBatchGeneration, s.RecentAckedBatches, batchId, receipts, payloadHashes, generation, leaseId, issued, now);
            if (!plan.AlreadyAcked)
            {
                s.Outbox.RemoveRange(0, plan.DeleteCount);
                s.OutboxBytes = plan.NewBytes;
                s.OutboxGeneration = plan.NewGeneration;
                s.LastAckedBatchGeneration = plan.NewLastAckedBatchGeneration;
                s.RecentAckedBatches = plan.NewRecentAckedBatches;
                s.UpdatedAtMs = now;
            }
            return plan.Result;
        }).ConfigureAwait(true);
    }
}

public sealed class MemberGrain : Grain, IMemberGrain
{
    private readonly ITransactionalState<MemberState> _state;
    private readonly IGrainFactory _grains;
    private readonly OutboxCommittedReaderRegistry _outboxReader;
    private readonly Dictionary<string, IssuedOutboxBatch> _issuedBatches = new(StringComparer.Ordinal);
    public MemberGrain([TransactionalState("member")] ITransactionalState<MemberState> state, IGrainFactory grains, OutboxCommittedReaderRegistry outboxReader)
    {
        _state = state;
        _grains = grains;
        _outboxReader = outboxReader;
    }
    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private string MemberId => TeamKeys.MemberIdOfKey(this.GetPrimaryKeyString());
    private string SourceGrainKey => TeamKeys.MemberKey(TeamId, MemberId);
    private string StreamId => $"member:{MemberId}";
    private static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private async Task EnsureOutboxRegisteredAsync()
    {
        try { await _grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey(TeamId)).EnsureRegisteredAsync(SourceGrainKey, StreamId).ConfigureAwait(true); }
        catch (OutboxContractException) { throw; }
        catch (Exception ex) { throw new OutboxContractException("directory_unavailable", "member outbox directory unavailable", retryable: true, retryAfterMs: TeamOutboxLimits.DefaultRetryAfterMs, details: "directory_unavailable", inner: ex); }
    }

    private void AppendOutbox(MemberState state, IReadOnlyList<TeamOutboxDraft> drafts, long now)
    {
        var plan = TeamOutbox.PlanAppend(state.Outbox, state.OutboxBytes, state.NextLocalSeq, state.OutboxGeneration, state.OutboxMaxEvents, state.OutboxMaxBytes, SourceGrainKey, StreamId, drafts, now, TeamOutboxTestHooks.For(SourceGrainKey));
        if (plan.Events.Count == 0) return;
        state.Outbox.AddRange(plan.Events);
        state.NextLocalSeq = plan.NextLocalSeq;
        state.OutboxBytes = plan.NewBytes;
        state.OutboxGeneration = plan.NewGeneration;
    }

    private OutboxSourceCommittedSnapshot OutboxSnapshotOf(MemberState state)
    {
        var outbox = state.Outbox ?? new List<OutboxEnvelope>();
        return new OutboxSourceCommittedSnapshot
        {
            SourceGrainKey = SourceGrainKey,
            StreamId = StreamId,
            Generation = state.OutboxGeneration,
            OutboxBytes = outbox.Count == 0 ? 0 : state.OutboxBytes,
            NextLocalSeq = state.NextLocalSeq < 1 ? 1 : state.NextLocalSeq,
            LastAckedBatchGeneration = state.LastAckedBatchGeneration,
            Entries = outbox.OrderBy(e => e.LocalSeq).Select(OutboxEngine.CopyEnvelope).ToList(),
            RecentAckedBatches = (state.RecentAckedBatches ?? new List<AckedOutboxBatch>()).Select(OutboxEngine.CopyAckedBatch).ToList(),
        };
    }

    private void RememberIssued(OutboxBatch batch)
    {
        if (batch.IsEmpty) return;
        _issuedBatches[batch.BatchId] = new IssuedOutboxBatch
        {
            BatchId = batch.BatchId, LeaseId = batch.LeaseId, Generation = batch.Generation,
            Entries = batch.Entries.Select(e => new AckedOutboxEntry { EventId = e.EventId, LocalSeq = e.LocalSeq, PayloadHash = e.PayloadHash }).ToList(),
        };
        while (_issuedBatches.Count > TeamOutboxLimits.MaxRecentAckedBatches)
        {
            var oldest = _issuedBatches.Keys.First();
            if (oldest == batch.BatchId) break;
            _issuedBatches.Remove(oldest);
        }
    }

    private static bool IsRegisteredMemberRole(string? role) => role is "leader" or "member" or "reviewer" or "analyst";

    private static void NormalizeCollections(MemberState state, long now)
    {
        TeamOutbox.Normalize(state);
        state.SessionBindings ??= new Dictionary<string, MemberSessionBindingState>(StringComparer.Ordinal);
        state.Capabilities ??= new Dictionary<string, string>(StringComparer.Ordinal);
        if (string.IsNullOrWhiteSpace(state.Role)) state.Role = "member";
        if (state.CreatedAtMs <= 0) state.CreatedAtMs = now;
        state.ActiveSessionId = LatestActiveSession(state);
    }

    private static void Normalize(MemberState state, string memberId, long now)
    {
        if (string.IsNullOrEmpty(state.MemberId)) state.MemberId = memberId;
        NormalizeCollections(state, now);
    }

    private static string? LatestActiveSession(MemberState state)
    {
        var active = state.SessionBindings?.Values.Where(b => b.State == "active").OrderByDescending(b => b.BoundAtMs).ThenBy(b => b.SessionId, StringComparer.Ordinal).FirstOrDefault();
        return active?.SessionId;
    }

    private static void RequireKey(string keyMember, string memberId)
    {
        if (!string.Equals(keyMember, memberId, StringComparison.OrdinalIgnoreCase)) throw TeamCommandErrors.Fail("member_key_mismatch", "memberId 与 grain key 不一致");
    }

    private static void RequireExisting(MemberState state, string keyMember)
    {
        if (string.IsNullOrEmpty(state.MemberId) || !string.Equals(state.MemberId, keyMember, StringComparison.OrdinalIgnoreCase))
            throw TeamCommandErrors.Fail("member_not_found", "member does not exist");
    }

    private static void RequireActive(MemberState state)
    {
        if (string.IsNullOrEmpty(state.MemberId)) throw TeamCommandErrors.Fail("member_not_found", "member does not exist");
        if (state.Status == "archived") throw TeamCommandErrors.Fail("member_archived", "member is archived");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<MemberState> BindAsync(string memberId, string name, string sessionId)
    {
        if (string.IsNullOrWhiteSpace(memberId) || string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(sessionId)) throw new ArgumentException("memberId/name/sessionId 不能为空");
        var keyMember = MemberId;
        if (!string.Equals(keyMember, memberId, StringComparison.OrdinalIgnoreCase)) throw new ArgumentException("memberId 与 grain key 不一致");
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var display = TeamAuthority.DisplayMemberName(name);
            var session = sessionId.Trim();
            if (!string.IsNullOrEmpty(s.MemberId) && s.Status == "archived") throw TeamCommandErrors.Fail("member_archived", $"member '{keyMember}' is archived");
            var existed = !string.IsNullOrEmpty(s.MemberId);
            var oldName = s.Name ?? "";
            Normalize(s, keyMember, now);
            var wasActiveBinding = s.SessionBindings.TryGetValue(session, out var oldBinding) && oldBinding.State == "active";
            s.MemberId = keyMember;
            s.Name = display;
            if (string.IsNullOrWhiteSpace(s.Role)) s.Role = "member";
            s.SessionBindings[session] = new MemberSessionBindingState { SessionId = session, Descriptor = "legacy-bind", State = "active", BoundAtMs = now };
            s.ActiveSessionId = LatestActiveSession(s) ?? session;
            s.Status = "active";
            s.Rev = Math.Max(1, s.Rev + 1);
            s.UpdatedAtMs = now;
            var drafts = new List<TeamOutboxDraft>();
            if (!existed)
            {
                if (IsRegisteredMemberRole(s.Role)) drafts.Add(TeamOutbox.MemberAdded(keyMember, display, s.Role, "active", session));
            }
            else if (!string.Equals(oldName, display, StringComparison.Ordinal)) drafts.Add(TeamOutbox.MemberRenamed(keyMember, display, oldName));
            if (!wasActiveBinding) drafts.Add(TeamOutbox.MemberSessionBound(keyMember, session));
            if (drafts.Count > 0) AppendOutbox(s, drafts, now);
            return s;
        });
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<MemberState> ApplyUpsertAsync(string memberId, string name, string role, string? sessionId, string? sessionDescriptor, long? expectedRev)
    {
        var keyMember = MemberId;
        RequireKey(keyMember, memberId);
        var display = TeamAuthority.DisplayMemberName(name);
        var normalizedRole = TeamAuthority.ValidateMemberRole(role);
        var session = string.IsNullOrWhiteSpace(sessionId) ? null : TeamAuthority.ValidateSessionId(sessionId);
        var descriptor = TeamAuthority.ValidateOptionalText(sessionDescriptor, 128, "invalid_session_descriptor", "session descriptor");
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var existed = !string.IsNullOrEmpty(s.MemberId);
            var oldName = s.Name ?? "";
            var oldRole = string.IsNullOrWhiteSpace(s.Role) ? "member" : s.Role;
            Normalize(s, keyMember, now);
            if (expectedRev.HasValue && s.Rev != expectedRev.Value) throw TeamCommandErrors.Fail("member_rev_conflict", $"expected member rev {expectedRev.Value}, current {s.Rev}");
            var wasArchived = !string.IsNullOrEmpty(s.MemberId) && s.Status == "archived";
            var sessionWasActive = session is null || (s.SessionBindings.TryGetValue(session, out var oldBinding) && oldBinding.State == "active");
            s.MemberId = keyMember;
            s.Name = display;
            s.Role = normalizedRole;
            s.Status = "active";
            if (wasArchived)
            {
                s.ArchivedAtMs = 0;
                s.ReadyToRest = false;
                s.ReadyToRestUpdatedAtMs = 0;
            }
            if (session is not null)
            {
                s.SessionBindings[session] = new MemberSessionBindingState { SessionId = session, Descriptor = descriptor, State = "active", BoundAtMs = now };
            }
            s.ActiveSessionId = LatestActiveSession(s);
            s.Rev = Math.Max(1, s.Rev + 1);
            s.UpdatedAtMs = now;
            var drafts = new List<TeamOutboxDraft>();
            if (!existed)
            {
                if (IsRegisteredMemberRole(normalizedRole)) drafts.Add(TeamOutbox.MemberAdded(keyMember, display, normalizedRole, "active", session));
            }
            else
            {
                if (!string.Equals(oldName, display, StringComparison.Ordinal)) drafts.Add(TeamOutbox.MemberRenamed(keyMember, display, oldName));
                if (!string.Equals(oldRole, normalizedRole, StringComparison.Ordinal) && IsRegisteredMemberRole(normalizedRole)) drafts.Add(TeamOutbox.MemberRoleChanged(keyMember, normalizedRole, IsRegisteredMemberRole(oldRole) ? oldRole : null));
                if (session is not null && !sessionWasActive) drafts.Add(TeamOutbox.MemberSessionBound(keyMember, session));
            }
            if (drafts.Count > 0) AppendOutbox(s, drafts, now);
            return s;
        });
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<MemberState> RenameAsync(string memberId, string name, long? expectedRev)
    {
        var keyMember = MemberId;
        RequireKey(keyMember, memberId);
        var display = TeamAuthority.DisplayMemberName(name);
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            RequireExisting(s, keyMember);
            NormalizeCollections(s, now);
            RequireActive(s);
            if (expectedRev.HasValue && s.Rev != expectedRev.Value) throw TeamCommandErrors.Fail("member_rev_conflict", $"expected member rev {expectedRev.Value}, current {s.Rev}");
            var oldName = s.Name ?? "";
            s.Name = display;
            s.Rev = Math.Max(1, s.Rev + 1);
            s.UpdatedAtMs = now;
            if (!string.Equals(oldName, display, StringComparison.Ordinal)) AppendOutbox(s, new[] { TeamOutbox.MemberRenamed(keyMember, display, oldName) }, now);
            return s;
        });
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<MemberState> ChangeRoleAsync(string memberId, string role, long? expectedRev)
    {
        var keyMember = MemberId;
        RequireKey(keyMember, memberId);
        var normalizedRole = TeamAuthority.ValidateMemberRole(role);
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            RequireExisting(s, keyMember);
            NormalizeCollections(s, now);
            RequireActive(s);
            if (expectedRev.HasValue && s.Rev != expectedRev.Value) throw TeamCommandErrors.Fail("member_rev_conflict", $"expected member rev {expectedRev.Value}, current {s.Rev}");
            var oldRole = string.IsNullOrWhiteSpace(s.Role) ? "member" : s.Role;
            s.Role = normalizedRole;
            s.Rev = Math.Max(1, s.Rev + 1);
            s.UpdatedAtMs = now;
            if (!string.Equals(oldRole, normalizedRole, StringComparison.Ordinal) && IsRegisteredMemberRole(normalizedRole))
                AppendOutbox(s, new[] { TeamOutbox.MemberRoleChanged(keyMember, normalizedRole, IsRegisteredMemberRole(oldRole) ? oldRole : null) }, now);
            return s;
        });
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<MemberState> BindSessionAsync(string memberId, string sessionId, string? descriptor, long? expectedRev)
    {
        var keyMember = MemberId;
        RequireKey(keyMember, memberId);
        var session = TeamAuthority.ValidateSessionId(sessionId);
        var desc = TeamAuthority.ValidateOptionalText(descriptor, 128, "invalid_session_descriptor", "session descriptor");
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            RequireExisting(s, keyMember);
            NormalizeCollections(s, now);
            RequireActive(s);
            if (expectedRev.HasValue && s.Rev != expectedRev.Value) throw TeamCommandErrors.Fail("member_rev_conflict", $"expected member rev {expectedRev.Value}, current {s.Rev}");
            s.SessionBindings.TryGetValue(session, out var oldBinding);
            var bindingChanged = oldBinding is null || oldBinding.State != "active" || !string.Equals(oldBinding.Descriptor, desc, StringComparison.Ordinal);
            s.SessionBindings[session] = new MemberSessionBindingState { SessionId = session, Descriptor = desc, State = "active", BoundAtMs = now };
            s.ActiveSessionId = LatestActiveSession(s) ?? session;
            s.Rev = Math.Max(1, s.Rev + 1);
            s.UpdatedAtMs = now;
            if (bindingChanged) AppendOutbox(s, new[] { TeamOutbox.MemberSessionBound(keyMember, session) }, now);
            return s;
        });
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<MemberState> UnbindSessionAsync(string memberId, string sessionId, long? expectedRev)
    {
        var keyMember = MemberId;
        RequireKey(keyMember, memberId);
        var session = TeamAuthority.ValidateSessionId(sessionId);
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            RequireExisting(s, keyMember);
            NormalizeCollections(s, now);
            RequireActive(s);
            if (expectedRev.HasValue && s.Rev != expectedRev.Value) throw TeamCommandErrors.Fail("member_rev_conflict", $"expected member rev {expectedRev.Value}, current {s.Rev}");
            if (!s.SessionBindings.TryGetValue(session, out var binding) || binding.State != "active") throw TeamCommandErrors.Fail("session_not_bound", $"session '{session}' is not actively bound to member '{keyMember}'");
            binding.State = "unbound";
            binding.UnboundAtMs = now;
            s.ActiveSessionId = LatestActiveSession(s);
            s.Rev = Math.Max(1, s.Rev + 1);
            s.UpdatedAtMs = now;
            AppendOutbox(s, new[] { TeamOutbox.MemberSessionUnbound(keyMember, session) }, now);
            return s;
        });
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<MemberState> ArchiveAsync(string memberId, long? expectedRev)
    {
        var keyMember = MemberId;
        RequireKey(keyMember, memberId);
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            RequireExisting(s, keyMember);
            NormalizeCollections(s, now);
            RequireActive(s);
            if (expectedRev.HasValue && s.Rev != expectedRev.Value) throw TeamCommandErrors.Fail("member_rev_conflict", $"expected member rev {expectedRev.Value}, current {s.Rev}");
            foreach (var binding in s.SessionBindings.Values.Where(b => b.State == "active"))
            {
                binding.State = "unbound";
                binding.UnboundAtMs = now;
            }
            s.Status = "archived";
            s.ArchivedAtMs = now;
            s.ActiveSessionId = null;
            s.Rev = Math.Max(1, s.Rev + 1);
            s.UpdatedAtMs = now;
            AppendOutbox(s, new[] { TeamOutbox.MemberArchived(keyMember, now) }, now);
            return s;
        });
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<MemberState> GetAsync() => await _state.PerformRead(s => s);

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<MemberState> SetReadyToRestAsync(string memberId, bool ready, long? expectedRev)
    {
        var keyMember = MemberId;
        RequireKey(keyMember, memberId);
        await EnsureOutboxRegisteredAsync().ConfigureAwait(true);
        return await _state.PerformUpdate(s =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            RequireExisting(s, keyMember);
            NormalizeCollections(s, now);
            RequireActive(s);
            if (expectedRev.HasValue && s.Rev != expectedRev.Value) throw TeamCommandErrors.Fail("member_rev_conflict", $"expected member rev {expectedRev.Value}, current {s.Rev}");
            if (s.ReadyToRest == ready) return s;
            s.ReadyToRest = ready;
            s.ReadyToRestUpdatedAtMs = now;
            s.Rev = Math.Max(1, s.Rev + 1);
            s.UpdatedAtMs = now;
            return s;
        });
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync() => await _state.PerformRead(s => OutboxSnapshotOf(s)).ConfigureAwait(true);

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes)
    {
        OutboxSourceCommittedSnapshot? snapshot = null;
        var reader = _outboxReader?.Reader;
        if (reader is not null)
        {
            try { snapshot = await _state.PerformRead(s => OutboxSnapshotOf(s)).ConfigureAwait(true); }
            catch (Exception ex) when (ex is not OutboxContractException) { throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed snapshot reader failed", retryable: true, details: "reader_failed", retryAfterMs: 1000, inner: ex); }
            if (snapshot is null) throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot is rebuilding", retryable: true, details: "snapshot_absent", retryAfterMs: 1000);
        }
        else throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot reader is not available", retryable: true, details: "reader_absent", retryAfterMs: 1000);
        if (!string.Equals(snapshot.SourceGrainKey, SourceGrainKey, StringComparison.Ordinal) || !string.Equals(snapshot.StreamId, StreamId, StringComparison.Ordinal))
            throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "committed snapshot source/stream mismatch");
        OutboxBatch batch;
        try { batch = OutboxEngine.TakeSlice(snapshot, SourceGrainKey, StreamId, leaseId, maxEvents, maxBytes); }
        catch (OutboxContractException) { throw; }
        catch (Exception ex) { throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "member committed snapshot invalid: " + ex.Message, inner: ex); }
        RememberIssued(batch);
        return batch;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null) => await _state.PerformUpdate(s =>
    {
        var now = NowMs;
        TeamOutbox.Normalize(s);
        _issuedBatches.TryGetValue(batchId ?? "", out var issued);
        var plan = OutboxEngine.PlanAck(SourceGrainKey, StreamId, s.Outbox, s.OutboxBytes, s.OutboxGeneration, s.LastAckedBatchGeneration, s.RecentAckedBatches, batchId, receipts, payloadHashes, generation, leaseId, issued, now);
        if (!plan.AlreadyAcked)
        {
            s.Outbox.RemoveRange(0, plan.DeleteCount);
            s.OutboxBytes = plan.NewBytes;
            s.OutboxGeneration = plan.NewGeneration;
            s.LastAckedBatchGeneration = plan.NewLastAckedBatchGeneration;
            s.RecentAckedBatches = plan.NewRecentAckedBatches;
            s.UpdatedAtMs = now;
        }
        return plan.Result;
    }).ConfigureAwait(true);
}
