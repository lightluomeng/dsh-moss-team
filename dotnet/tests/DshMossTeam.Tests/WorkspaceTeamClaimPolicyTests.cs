using System;
using System.Collections.Generic;
using System.Linq;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class WorkspaceTeamClaimPolicyTests
{
    private const string NewSession = "session-11111111-2222-3333-4444-555555555555";
    private const string OldSession = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private const string LegacyTeam = "ws-0123456789abcdef01234567";
    private const string Root = "C:\\DEV\\yunshu-station";

    [Fact]
    public void Decide_CreatesANewSessionTeamWhenTheWorkspaceHasNoTeams()
    {
        var decision = WorkspaceTeamClaimPolicy.Decide(Root, NewSession, Array.Empty<WorkspaceTeamClaimCandidate>());
        Assert.Equal(WorkspaceTeamClaimAction.CreateNew, decision.Action);
        Assert.Equal(NewSession, decision.TeamId);
        Assert.Empty(decision.Candidates);
        Assert.Throws<ArgumentException>(() => WorkspaceTeamClaimPolicy.Decide(Root, "ws-0123456789abcdef01234567", Array.Empty<WorkspaceTeamClaimCandidate>()));
    }

    [Fact]
    public void Decide_UsesTheTeamAlreadyOwnedByTheSameSession()
    {
        var existing = new[]
        {
            new WorkspaceTeamClaimCandidate(NewSession, Root, NewSession),
            new WorkspaceTeamClaimCandidate(OldSession, Root.ToLowerInvariant(), OldSession),
        };
        var decision = WorkspaceTeamClaimPolicy.Decide(Root.ToUpperInvariant(), NewSession, existing);
        Assert.Equal(WorkspaceTeamClaimAction.UseOwnTeam, decision.Action);
        Assert.Equal(NewSession, decision.TeamId);
        Assert.Empty(decision.Candidates);
    }

    [Fact]
    public void Decide_ReturnsPendingClaimWhenAnotherSessionOrLegacyBoardOwnsTheWorkspace()
    {
        var existing = new[]
        {
            new WorkspaceTeamClaimCandidate(OldSession, Root, OldSession),
            new WorkspaceTeamClaimCandidate(LegacyTeam, Root, "session-99999999-8888-7777-6666-555555555555"),
            new WorkspaceTeamClaimCandidate("session-other-workspace", "C:\\DEV\\other", "session-other-workspace"),
            new WorkspaceTeamClaimCandidate("session-disabled", Root, "session-disabled", Enabled: false),
        };
        var decision = WorkspaceTeamClaimPolicy.Decide(Root, NewSession, existing);
        Assert.Equal(WorkspaceTeamClaimAction.PendingClaim, decision.Action);
        Assert.Null(decision.TeamId);
        Assert.Equal(2, decision.Candidates.Count);
        Assert.DoesNotContain(decision.Candidates, team => team.TeamId == "session-other-workspace");
        Assert.DoesNotContain(decision.Candidates, team => team.TeamId == "session-disabled");
        Assert.Contains(decision.Candidates, team => team.TeamId == LegacyTeam);
    }

    [Fact]
    public void ResolveClaimTarget_ValidatesTheConfirmedCandidateAndTheCurrentOwner()
    {
        var legacy = new WorkspaceTeamClaimCandidate(LegacyTeam, Root, OldSession);
        var other = new WorkspaceTeamClaimCandidate(OldSession, Root, OldSession);
        var all = new[] { legacy, other };
        Assert.Equal(OldSession, WorkspaceTeamClaimPolicy.ResolveClaimTargetTeamId(NewSession, other, all));
        Assert.Equal(OldSession, WorkspaceTeamClaimPolicy.ResolveClaimTargetTeamId(NewSession, legacy, all));

        var unownedLegacy = new WorkspaceTeamClaimCandidate(LegacyTeam, Root, null);
        Assert.Throws<TeamRegistryException>(() => WorkspaceTeamClaimPolicy.ResolveClaimTargetTeamId(NewSession, unownedLegacy, new[] { unownedLegacy }));

        var own = new WorkspaceTeamClaimCandidate(NewSession, Root, NewSession);
        Assert.Throws<TeamRegistryException>(() => WorkspaceTeamClaimPolicy.ResolveClaimTargetTeamId(NewSession, own, new[] { own }));
        Assert.Throws<TeamRegistryException>(() => WorkspaceTeamClaimPolicy.ResolveClaimTargetTeamId(NewSession, other, new[] { legacy, new WorkspaceTeamClaimCandidate("session-third", Root, NewSession) }));
        Assert.Throws<TeamRegistryException>(() => WorkspaceTeamClaimPolicy.ResolveClaimTargetTeamId(NewSession, other, new[] { legacy }));
        Assert.Throws<TeamRegistryException>(() => WorkspaceTeamClaimPolicy.ResolveClaimTargetTeamId(NewSession, new WorkspaceTeamClaimCandidate("weird-id", Root, OldSession), new[] { new WorkspaceTeamClaimCandidate("weird-id", Root, OldSession) }));
    }

    [Fact]
    public void Decide_AsksTheLegacyOwnerToConfirmMigrationAndAllowsClaimingItsLegacyTeam()
    {
        var legacyOwned = new WorkspaceTeamClaimCandidate(LegacyTeam, Root, NewSession);
        var decision = WorkspaceTeamClaimPolicy.Decide(Root, NewSession, new[] { legacyOwned });
        Assert.Equal(WorkspaceTeamClaimAction.PendingClaim, decision.Action);
        Assert.Null(decision.TeamId);
        Assert.Single(decision.Candidates);
        Assert.Equal(LegacyTeam, decision.Candidates[0].TeamId);
        Assert.Equal(LegacyTeam, WorkspaceTeamClaimPolicy.ResolveClaimSourceTeamId(NewSession, legacyOwned, new[] { legacyOwned }));
        Assert.Equal(NewSession, WorkspaceTeamClaimPolicy.ResolveClaimTargetTeamId(NewSession, legacyOwned, new[] { legacyOwned }));
    }

    [Fact]
    public void Decide_PrefersSessionScopedTeamOverRemainingLegacyAlias()
    {
        var all = new[]
        {
            new WorkspaceTeamClaimCandidate(LegacyTeam, Root, NewSession),
            new WorkspaceTeamClaimCandidate(NewSession, Root, NewSession),
            new WorkspaceTeamClaimCandidate(OldSession, Root, OldSession),
        };
        var own = WorkspaceTeamClaimPolicy.Decide(Root, NewSession, all);
        Assert.Equal(WorkspaceTeamClaimAction.UseOwnTeam, own.Action);
        Assert.Equal(NewSession, own.TeamId);
        var other = WorkspaceTeamClaimPolicy.Decide(Root, "session-99999999-8888-7777-6666-555555555555", all);
        Assert.Equal(WorkspaceTeamClaimAction.PendingClaim, other.Action);
        Assert.Contains(other.Candidates, team => team.TeamId == NewSession);
    }
}
