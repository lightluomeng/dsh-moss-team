using System;
using System.Collections.Generic;
using System.Linq;

namespace DshMossTeam.Platform;

public sealed record WorkspaceTeamEnsurePlan(
    bool LegacyMode,
    WorkspaceTeamClaimAction Action,
    string? TeamId,
    IReadOnlyList<WorkspaceTeamClaimCandidate> ClaimCandidates);

public static class WorkspaceTeamEnsurePlanner
{
    public static WorkspaceTeamEnsurePlan Plan(
        bool sessionTeamIdentityEnabled,
        string ownerSessionId,
        string normalizedWorkspaceRoot,
        string legacyTeamId,
        IEnumerable<WorkspaceTeamClaimCandidate> existingTeams,
        bool createOwnTeam = false)
    {
        if (string.IsNullOrWhiteSpace(normalizedWorkspaceRoot)) throw new ArgumentException("workspace root required", nameof(normalizedWorkspaceRoot));
        if (sessionTeamIdentityEnabled && SessionKeys.IsSessionId(ownerSessionId))
        {
            if (createOwnTeam)
            {
                var normalized = TeamPathPolicy.NormalizePath(normalizedWorkspaceRoot);
                var teams = (existingTeams ?? Enumerable.Empty<WorkspaceTeamClaimCandidate>()).ToList();
                var own = teams.FirstOrDefault(team => team is not null && team.Enabled
                    && !string.IsNullOrWhiteSpace(team.TeamId)
                    && !team.TeamId.StartsWith("ws-", StringComparison.OrdinalIgnoreCase)
                    && !string.IsNullOrWhiteSpace(team.WorkspaceRoot)
                    && string.Equals(TeamPathPolicy.NormalizePath(team.WorkspaceRoot), normalized, StringComparison.OrdinalIgnoreCase)
                    && string.Equals(team.LeaderSessionId, ownerSessionId, StringComparison.Ordinal));
                if (own is not null) return new WorkspaceTeamEnsurePlan(false, WorkspaceTeamClaimAction.UseOwnTeam, own.TeamId, Array.Empty<WorkspaceTeamClaimCandidate>());
                return new WorkspaceTeamEnsurePlan(false, WorkspaceTeamClaimAction.CreateNew, ownerSessionId, Array.Empty<WorkspaceTeamClaimCandidate>());
            }
            var decision = WorkspaceTeamClaimPolicy.Decide(normalizedWorkspaceRoot, ownerSessionId, existingTeams);
            return new WorkspaceTeamEnsurePlan(false, decision.Action, decision.TeamId, decision.Candidates);
        }
        var legacy = TeamPathPolicy.ValidateTeamId(legacyTeamId);
        return new WorkspaceTeamEnsurePlan(true, WorkspaceTeamClaimAction.CreateNew, legacy, Array.Empty<WorkspaceTeamClaimCandidate>());
    }

    public static IReadOnlyList<WorkspaceTeamClaimCandidate> CandidatesForWorkspace(
        IEnumerable<TeamRegistration> registrations,
        string normalizedWorkspaceRoot,
        Func<string, string?> leaderSessionIdOfTeam)
    {
        var result = new List<WorkspaceTeamClaimCandidate>();
        foreach (var registration in registrations ?? Enumerable.Empty<TeamRegistration>())
        {
            if (registration is null || !registration.Enabled || string.IsNullOrWhiteSpace(registration.TeamId)) continue;
            if (string.IsNullOrWhiteSpace(registration.WorkspaceRoot)) continue;
            if (!string.Equals(TeamPathPolicy.NormalizePath(registration.WorkspaceRoot), normalizedWorkspaceRoot, StringComparison.OrdinalIgnoreCase)) continue;
            string? leader = null;
            try { leader = leaderSessionIdOfTeam?.Invoke(registration.TeamId); } catch { leader = null; }
            result.Add(new WorkspaceTeamClaimCandidate(registration.TeamId, registration.WorkspaceRoot, leader, registration.Enabled));
        }
        return result;
    }
}
