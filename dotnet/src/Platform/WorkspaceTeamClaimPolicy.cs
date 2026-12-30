using System;
using System.Collections.Generic;
using System.Linq;

namespace DshMossTeam.Platform;

public sealed record WorkspaceTeamClaimCandidate(string TeamId, string WorkspaceRoot, string? LeaderSessionId, bool Enabled = true);

public enum WorkspaceTeamClaimAction
{
    CreateNew,
    UseOwnTeam,
    PendingClaim,
}

public sealed record WorkspaceTeamClaimDecision(
    WorkspaceTeamClaimAction Action,
    string WorkspaceRoot,
    string OwnerSessionId,
    string? TeamId,
    IReadOnlyList<WorkspaceTeamClaimCandidate> Candidates);

public static class WorkspaceTeamClaimPolicy
{
    public static WorkspaceTeamClaimDecision Decide(string workspaceRoot, string ownerSessionId, IEnumerable<WorkspaceTeamClaimCandidate> existingTeams)
    {
        if (string.IsNullOrWhiteSpace(workspaceRoot)) throw new ArgumentException("workspace root required", nameof(workspaceRoot));
        if (!SessionKeys.IsSessionId(ownerSessionId)) throw new ArgumentException("owner must be a session id", nameof(ownerSessionId));
        var normalizedRoot = TeamPathPolicy.NormalizePath(workspaceRoot);
        var candidates = (existingTeams ?? Enumerable.Empty<WorkspaceTeamClaimCandidate>())
            .Where(team => team is not null && team.Enabled && !string.IsNullOrWhiteSpace(team.TeamId) && !string.IsNullOrWhiteSpace(team.WorkspaceRoot))
            .Where(team => string.Equals(TeamPathPolicy.NormalizePath(team.WorkspaceRoot), normalizedRoot, StringComparison.OrdinalIgnoreCase))
            .ToList();
        var own = candidates.FirstOrDefault(team => string.Equals(team.LeaderSessionId, ownerSessionId, StringComparison.Ordinal)
                && !team.TeamId.StartsWith("ws-", StringComparison.OrdinalIgnoreCase))
            ?? candidates.FirstOrDefault(team => string.Equals(team.LeaderSessionId, ownerSessionId, StringComparison.Ordinal));
        if (own is not null)
        {
            if (!own.TeamId.StartsWith("ws-", StringComparison.OrdinalIgnoreCase))
                return new WorkspaceTeamClaimDecision(WorkspaceTeamClaimAction.UseOwnTeam, normalizedRoot, ownerSessionId, own.TeamId, Array.Empty<WorkspaceTeamClaimCandidate>());
            var ownLegacyPending = new List<WorkspaceTeamClaimCandidate> { own };
            ownLegacyPending.AddRange(candidates
                .Where(team => !string.Equals(team.TeamId, own.TeamId, StringComparison.OrdinalIgnoreCase))
                .OrderBy(team => team.TeamId, StringComparer.Ordinal));
            return new WorkspaceTeamClaimDecision(WorkspaceTeamClaimAction.PendingClaim, normalizedRoot, ownerSessionId, null, ownLegacyPending);
        }
        if (candidates.Count == 0)
        {
            return new WorkspaceTeamClaimDecision(WorkspaceTeamClaimAction.CreateNew, normalizedRoot, ownerSessionId, ownerSessionId, Array.Empty<WorkspaceTeamClaimCandidate>());
        }
        var others = candidates
            .Where(team => !string.Equals(team.LeaderSessionId, ownerSessionId, StringComparison.Ordinal))
            .OrderBy(team => team.TeamId, StringComparer.Ordinal)
            .ToList();
        return new WorkspaceTeamClaimDecision(WorkspaceTeamClaimAction.PendingClaim, normalizedRoot, ownerSessionId, null, others);
    }

    public static string ResolveClaimSourceTeamId(string ownerSessionId, WorkspaceTeamClaimCandidate candidate, IEnumerable<WorkspaceTeamClaimCandidate> existingTeams)
    {
        if (!SessionKeys.IsSessionId(ownerSessionId)) throw new ArgumentException("owner must be a session id", nameof(ownerSessionId));
        if (candidate is null) throw new ArgumentNullException(nameof(candidate));
        var teams = (existingTeams ?? Enumerable.Empty<WorkspaceTeamClaimCandidate>()).Where(team => team is not null).ToList();
        var target = teams.FirstOrDefault(team => string.Equals(team.TeamId, candidate.TeamId, StringComparison.OrdinalIgnoreCase));
        if (target is null) throw new TeamRegistryException("claim-candidate-missing", $"接手目标团队不存在: {candidate.TeamId}");
        if (string.Equals(target.LeaderSessionId, ownerSessionId, StringComparison.Ordinal) && !target.TeamId.StartsWith("ws-", StringComparison.OrdinalIgnoreCase)) throw new TeamRegistryException("already-claimed-by-self", $"团队 {target.TeamId} 已属于当前会话");
        var ownSameRoot = teams.Any(team => string.Equals(TeamPathPolicy.NormalizePath(team.WorkspaceRoot), TeamPathPolicy.NormalizePath(target.WorkspaceRoot), StringComparison.OrdinalIgnoreCase)
            && string.Equals(team.LeaderSessionId, ownerSessionId, StringComparison.Ordinal)
            && !string.Equals(team.TeamId, target.TeamId, StringComparison.OrdinalIgnoreCase));
        if (ownSameRoot) throw new TeamRegistryException("already-owns-workspace-team", "当前会话已拥有该工作区的团队");
        return target.TeamId;
    }

    public static string ResolveClaimTargetTeamId(string ownerSessionId, WorkspaceTeamClaimCandidate candidate, IEnumerable<WorkspaceTeamClaimCandidate> existingTeams)
    {
        if (!SessionKeys.IsSessionId(ownerSessionId)) throw new ArgumentException("owner must be a session id", nameof(ownerSessionId));
        if (candidate is null) throw new ArgumentNullException(nameof(candidate));
        var teams = (existingTeams ?? Enumerable.Empty<WorkspaceTeamClaimCandidate>()).Where(team => team is not null).ToList();
        if (!teams.Any(team => string.Equals(team.TeamId, candidate.TeamId, StringComparison.OrdinalIgnoreCase)))
            throw new TeamRegistryException("claim-candidate-missing", $"接手目标团队不存在: {candidate.TeamId}");
        var target = teams.First(team => string.Equals(team.TeamId, candidate.TeamId, StringComparison.OrdinalIgnoreCase));
        if (!string.IsNullOrWhiteSpace(target.LeaderSessionId) && string.Equals(target.LeaderSessionId, ownerSessionId, StringComparison.Ordinal) && !target.TeamId.StartsWith("ws-", StringComparison.OrdinalIgnoreCase))
            throw new TeamRegistryException("already-claimed-by-self", $"团队 {candidate.TeamId} 已属于当前会话");
        var sameRootOther = teams.Any(team => string.Equals(TeamPathPolicy.NormalizePath(team.WorkspaceRoot), TeamPathPolicy.NormalizePath(target.WorkspaceRoot), StringComparison.OrdinalIgnoreCase)
            && string.Equals(team.LeaderSessionId, ownerSessionId, StringComparison.Ordinal)
            && !string.Equals(team.TeamId, target.TeamId, StringComparison.OrdinalIgnoreCase));
        if (sameRootOther) throw new TeamRegistryException("already-owns-workspace-team", "当前会话已拥有该工作区的团队");
        if (target.TeamId.StartsWith("ws-", StringComparison.Ordinal))
        {
            if (string.IsNullOrWhiteSpace(target.LeaderSessionId)) throw new TeamRegistryException("legacy-team-unowned", "旧团队缺少 leader 会话，无法迁移接手");
            return target.LeaderSessionId;
        }
        if (!SessionKeys.IsSessionId(target.TeamId)) throw new TeamRegistryException("claim-unsupported-team-id", $"无法接手的团队 id: {target.TeamId}");
        return target.TeamId;
    }
}
