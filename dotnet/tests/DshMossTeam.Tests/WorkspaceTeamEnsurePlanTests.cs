using System;
using System.Collections.Generic;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class WorkspaceTeamEnsurePlanTests
{
    private const string Owner = "session-11111111-2222-3333-4444-555555555555";
    private const string Other = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private const string Legacy = "ws-0123456789abcdef01234567";
    private const string Root = "C:\\DEV\\yunshu-station";

    [Fact]
    public void Plan_WithoutSessionIdentityFeature_KeepsLegacyWorkspaceTeamBinding()
    {
        var plan = WorkspaceTeamEnsurePlanner.Plan(false, Owner, Root, Legacy, new[] { new WorkspaceTeamClaimCandidate(Other, Root, Other) });
        Assert.True(plan.LegacyMode);
        Assert.Equal(WorkspaceTeamClaimAction.CreateNew, plan.Action);
        Assert.Equal(Legacy, plan.TeamId);
        Assert.Empty(plan.ClaimCandidates);
    }

    [Fact]
    public void Plan_WithFeatureAndSessionOwner_AppliesCreateUseOwnAndPendingClaim()
    {
        var create = WorkspaceTeamEnsurePlanner.Plan(true, Owner, Root, Legacy, Array.Empty<WorkspaceTeamClaimCandidate>());
        Assert.False(create.LegacyMode);
        Assert.Equal(WorkspaceTeamClaimAction.CreateNew, create.Action);
        Assert.Equal(Owner, create.TeamId);

        var own = WorkspaceTeamEnsurePlanner.Plan(true, Owner, Root, Legacy, new[] { new WorkspaceTeamClaimCandidate(Owner, Root, Owner) });
        Assert.Equal(WorkspaceTeamClaimAction.UseOwnTeam, own.Action);
        Assert.Equal(Owner, own.TeamId);

        var pending = WorkspaceTeamEnsurePlanner.Plan(true, Owner, Root, Legacy, new[] { new WorkspaceTeamClaimCandidate(Other, Root, Other), new WorkspaceTeamClaimCandidate(Legacy, Root, Other) });
        Assert.Equal(WorkspaceTeamClaimAction.PendingClaim, pending.Action);
        Assert.Null(pending.TeamId);
        Assert.Equal(2, pending.ClaimCandidates.Count);
    }

    [Fact]
    public void Plan_WithExplicitCreateOwnTeam_CreatesOwnTeamWhenDecliningExistingPanels()
    {
        var fresh = WorkspaceTeamEnsurePlanner.Plan(true, Owner, Root, Legacy, new[] { new WorkspaceTeamClaimCandidate(Other, Root, Other) }, createOwnTeam: true);
        Assert.False(fresh.LegacyMode);
        Assert.Equal(WorkspaceTeamClaimAction.CreateNew, fresh.Action);
        Assert.Equal(Owner, fresh.TeamId);
        Assert.Empty(fresh.ClaimCandidates);

        var legacyDecline = WorkspaceTeamEnsurePlanner.Plan(true, Owner, Root, Legacy, new[] { new WorkspaceTeamClaimCandidate(Legacy, Root, Other, true) }, createOwnTeam: true);
        Assert.Equal(WorkspaceTeamClaimAction.CreateNew, legacyDecline.Action);
        Assert.Equal(Owner, legacyDecline.TeamId);

        var alreadyOwn = WorkspaceTeamEnsurePlanner.Plan(true, Owner, Root, Legacy, new[] { new WorkspaceTeamClaimCandidate(Other, Root, Other), new WorkspaceTeamClaimCandidate(Owner, Root, Owner) }, createOwnTeam: true);
        Assert.Equal(WorkspaceTeamClaimAction.UseOwnTeam, alreadyOwn.Action);
        Assert.Equal(Owner, alreadyOwn.TeamId);

        var declineLegacyOwn = WorkspaceTeamEnsurePlanner.Plan(true, Owner, Root, Legacy, new[] { new WorkspaceTeamClaimCandidate(Legacy, Root, Owner, true) }, createOwnTeam: true);
        Assert.Equal(WorkspaceTeamClaimAction.CreateNew, declineLegacyOwn.Action);
        Assert.Equal(Owner, declineLegacyOwn.TeamId);

        var disabled = WorkspaceTeamEnsurePlanner.Plan(false, Owner, Root, Legacy, new[] { new WorkspaceTeamClaimCandidate(Other, Root, Other) }, createOwnTeam: true);
        Assert.True(disabled.LegacyMode);
        Assert.Equal(Legacy, disabled.TeamId);
    }

    [Fact]
    public void Plan_WithFeatureButNonSessionOwnerFallsBackToLegacy()
    {
        var plan = WorkspaceTeamEnsurePlanner.Plan(true, "owner-session-a", Root, Legacy, new[] { new WorkspaceTeamClaimCandidate(Other, Root, Other) });
        Assert.True(plan.LegacyMode);
        Assert.Equal(Legacy, plan.TeamId);
    }

    [Fact]
    public void CandidatesForWorkspace_FiltersByRootAndReadsLeaderSessionTolerantly()
    {
        var registrations = new[]
        {
            new TeamRegistration { TeamId = Legacy, WorkspaceRoot = Root, Enabled = true },
            new TeamRegistration { TeamId = Other, WorkspaceRoot = Root.ToLowerInvariant(), Enabled = true },
            new TeamRegistration { TeamId = "session-disabled", WorkspaceRoot = Root, Enabled = false },
            new TeamRegistration { TeamId = "session-elsewhere", WorkspaceRoot = "C:\\DEV\\other", Enabled = true },
        };
        var candidates = WorkspaceTeamEnsurePlanner.CandidatesForWorkspace(registrations, TeamPathPolicy.NormalizePath(Root), teamId =>
        {
            if (teamId == Legacy) return Other;
            throw new InvalidOperationException("grain unavailable");
        });
        Assert.Equal(2, candidates.Count);
        Assert.Contains(candidates, candidate => candidate.TeamId == Legacy && candidate.LeaderSessionId == Other);
        Assert.Contains(candidates, candidate => candidate.TeamId == Other && candidate.LeaderSessionId == null);
    }
}
