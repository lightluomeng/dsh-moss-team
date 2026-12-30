using System.Collections.Concurrent;
using DshMossTeam.Platform;
using Orleans;

namespace DshMossTeam.Host;

public sealed record WorkspaceTeamOnboardResult(TeamRegistration Team, bool Created, AuthoritySnapshot Snapshot);

public sealed record WorkspaceTeamBootstrapResult(TeamRegistration Team, bool Created, bool AlreadyBound, AuthoritySnapshot Snapshot);

public sealed class WorkspaceBootstrapConflictException : Exception
{
    public string Code { get; }
    public int HttpStatus { get; }
    public WorkspaceBootstrapConflictException(string code, string message, int httpStatus = 409) : base(message)
    {
        Code = code;
        HttpStatus = httpStatus;
    }
}

public sealed class WorkspaceTeamOnboardingCoordinator
{
    private readonly TeamRegistryProvider provider;
    private readonly TeamDatabaseManager manager;
    private readonly TeamCommandService commands;
    private readonly AuthoritySnapshotCache cache;
    private readonly ReadinessState readiness;
    private readonly IGrainFactory grains;
    private readonly ConcurrentDictionary<string, SemaphoreSlim> gates = new(StringComparer.OrdinalIgnoreCase);
    public TimeSpan PrepareTimeout { get; set; } = TimeSpan.FromSeconds(30);

    public WorkspaceTeamOnboardingCoordinator(TeamRegistryProvider provider, TeamDatabaseManager manager, TeamCommandService commands, AuthoritySnapshotCache cache, ReadinessState readiness, IGrainFactory grains)
    {
        this.provider = provider;
        this.manager = manager;
        this.commands = commands;
        this.cache = cache;
        this.readiness = readiness;
        this.grains = grains;
    }

    public async Task<WorkspaceTeamOnboardResult> OnboardAsync(string teamId, string workspaceRoot, string ownerSessionId, string? requestedName, CancellationToken ct)
    {
        var gate = gates.GetOrAdd(teamId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
    var (team, created) = await provider.StageWorkspaceTeamAsync(teamId, workspaceRoot, ct).ConfigureAwait(false);
    var lease = cache.AcquirePublishLease(teamId);
    string? abandonedOwnerSessionId = null;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(PrepareTimeout);
            try
            {
                await manager.GetOrOpenAsync(teamId, timeout.Token).ConfigureAwait(false);
                timeout.Token.ThrowIfCancellationRequested();
                var name = string.IsNullOrWhiteSpace(requestedName) ? team.TeamId : requestedName!;
                await Track(commands.EnsureInitializedAsync(teamId, name, timeout.Token, lease)).WaitAsync(timeout.Token).ConfigureAwait(false);
                var grain = grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId));
                var state = await Track(grain.GetStateAsync()).WaitAsync(timeout.Token).ConfigureAwait(false);
                timeout.Token.ThrowIfCancellationRequested();
                if (!created && !string.IsNullOrWhiteSpace(state.LeaderSessionId) && !string.Equals(state.LeaderSessionId, ownerSessionId, StringComparison.Ordinal))
                {
                    throw new WorkspaceBootstrapConflictException("workspace_already_bound", "workspace already has a bound leader; ensure cannot change it");
                }
                AuthoritySnapshot snapshot;
                if (!cache.IsWarm(teamId))
                {
                    snapshot = await Track(commands.RefreshAsync(teamId, timeout.Token, lease)).WaitAsync(timeout.Token).ConfigureAwait(false);
                }
                await WaitUntilReadyAsync(timeout.Token).ConfigureAwait(false);
                timeout.Token.ThrowIfCancellationRequested();
      if (string.Equals(state.LeaderSessionId, ownerSessionId, StringComparison.Ordinal))
      {
        snapshot = await Track(commands.RefreshAsync(teamId, timeout.Token, lease)).WaitAsync(timeout.Token).ConfigureAwait(false);
      }
      else
      {
        abandonedOwnerSessionId = ownerSessionId;
        snapshot = await Track(commands.BindLeaderAsync(teamId, ownerSessionId, timeout.Token, lease)).WaitAsync(timeout.Token).ConfigureAwait(false);
      }
                if (!cache.IsWarm(teamId))
                {
                    snapshot = await Track(commands.RefreshAsync(teamId, timeout.Token, lease)).WaitAsync(timeout.Token).ConfigureAwait(false);
                }
                if (!cache.IsWarm(teamId)) throw new InvalidOperationException("authority snapshot cache not warm after onboarding");
                timeout.Token.ThrowIfCancellationRequested();
                var published = created ? await provider.CommitStagedWorkspaceTeamAsync(teamId, CancellationToken.None).ConfigureAwait(false) : team;
                lease.Complete();
                return new WorkspaceTeamOnboardResult(published, created, snapshot);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested && timeout.IsCancellationRequested)
            {
        await RollbackAsync(teamId, created, lease, abandonedOwnerSessionId).ConfigureAwait(false);
                throw new TimeoutException("workspace team onboarding timed out before readiness");
            }
            catch
            {
        await RollbackAsync(teamId, created, lease, abandonedOwnerSessionId).ConfigureAwait(false);
                throw;
            }
        }
        finally { gate.Release(); }
    }

    public async Task<WorkspaceTeamBootstrapResult> OnboardFirstLeaderAsync(string teamId, string workspaceRoot, string sessionId, string? requestedName, CancellationToken ct)
    {
        var gate = gates.GetOrAdd(teamId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
    var (team, created) = await provider.StageWorkspaceTeamAsync(teamId, workspaceRoot, ct).ConfigureAwait(false);
    var lease = cache.AcquirePublishLease(teamId);
    string? abandonedOwnerSessionId = null;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(PrepareTimeout);
            try
            {
                await manager.GetOrOpenAsync(teamId, timeout.Token).ConfigureAwait(false);
                timeout.Token.ThrowIfCancellationRequested();
                var grain = grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId));
                var state = await Track(grain.GetStateAsync()).WaitAsync(timeout.Token).ConfigureAwait(false);
                if (!string.IsNullOrWhiteSpace(state.LeaderSessionId))
                {
                    if (string.Equals(state.LeaderSessionId, sessionId, StringComparison.Ordinal))
                    {
                        await WaitUntilReadyAsync(timeout.Token).ConfigureAwait(false);
                        if (!cache.IsWarm(teamId)) _ = await Track(commands.RefreshAsync(teamId, timeout.Token, lease)).WaitAsync(timeout.Token).ConfigureAwait(false);
                        if (!cache.IsWarm(teamId) || !cache.TryGetWarmSnapshot(teamId, out var warm)) throw new InvalidOperationException("authority snapshot cache not warm after first-board replay");
                        timeout.Token.ThrowIfCancellationRequested();
                        lease.Complete();
                        return new WorkspaceTeamBootstrapResult(team, false, true, warm);
                    }
                    if (!created) throw new WorkspaceBootstrapConflictException("workspace_already_bound", "workspace already has a bound leader; first-board bootstrap cannot change it");
                }
                var name = string.IsNullOrWhiteSpace(requestedName) ? team.TeamId : requestedName!;
                await Track(commands.EnsureInitializedAsync(teamId, name, timeout.Token, lease)).WaitAsync(timeout.Token).ConfigureAwait(false);
                await WaitUntilReadyAsync(timeout.Token).ConfigureAwait(false);
                timeout.Token.ThrowIfCancellationRequested();
      abandonedOwnerSessionId = sessionId;
      var snapshot = await Track(commands.BindLeaderAsync(teamId, sessionId, timeout.Token, lease)).WaitAsync(timeout.Token).ConfigureAwait(false);
                if (!cache.IsWarm(teamId)) snapshot = await Track(commands.RefreshAsync(teamId, timeout.Token, lease)).WaitAsync(timeout.Token).ConfigureAwait(false);
                if (!cache.IsWarm(teamId)) throw new InvalidOperationException("authority snapshot cache not warm after first-board bootstrap");
                timeout.Token.ThrowIfCancellationRequested();
                var published = created ? await provider.CommitStagedWorkspaceTeamAsync(teamId, CancellationToken.None).ConfigureAwait(false) : team;
                lease.Complete();
                return new WorkspaceTeamBootstrapResult(published, created, false, snapshot);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested && timeout.IsCancellationRequested)
            {
        await RollbackAsync(teamId, created, lease, abandonedOwnerSessionId).ConfigureAwait(false);
                throw new TimeoutException("first-board bootstrap timed out before readiness");
            }
            catch
            {
        await RollbackAsync(teamId, created, lease, abandonedOwnerSessionId).ConfigureAwait(false);
                throw;
            }
        }
        finally { gate.Release(); }
    }

    private async Task WaitUntilReadyAsync(CancellationToken ct)
    {
        if (readiness.Snapshot("workspace-onboarding").IsReady) return;
        while (!ct.IsCancellationRequested)
        {
            if (readiness.Snapshot("workspace-onboarding").IsReady) return;
            await Task.Delay(25, ct).ConfigureAwait(false);
        }
        ct.ThrowIfCancellationRequested();
    }

    private static T Track<T>(T task) where T : Task
    {
        _ = task.ContinueWith(static completed => _ = completed.Exception, CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        return task;
    }

  private async Task RollbackAsync(string teamId, bool created, AuthorityPublishLease? lease, string? abandonedOwnerSessionId)
    {
        if (lease is not null)
        {
            if (created) lease.Revoke();
            else lease.Complete();
        }
    Exception? compensationError = null;
    if (!string.IsNullOrWhiteSpace(abandonedOwnerSessionId))
    {
      try
      {
        var grain = grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId));
        await Track(grain.ReleaseLeaderOnRollbackAsync(abandonedOwnerSessionId, "onboarding_rollback")).WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
      }
      catch (Exception error) { compensationError = error; }
    }
    if (created) provider.AbortStagedWorkspaceTeam(teamId);
    if (created) try { await manager.EvictTeamAsync(teamId, CancellationToken.None).ConfigureAwait(false); } catch { }
    if (compensationError is not null) throw new InvalidOperationException("workspace team onboarding rollback could not release abandoned leader binding", compensationError);
  }
}
