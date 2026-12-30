using System;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class WorkspaceTeamClaimSourceTests
{
    private const string Owner = "session-11111111-2222-3333-4444-555555555555";
    private const string Other = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private const string Legacy = "ws-0123456789abcdef01234567";
    private const string Root = "C:\\DEV\\yunshu-station";

    [Fact]
    public void ResolveClaimSource_ReturnsTheOtherSessionsOrLegacyTeamAsMigrationSource()
    {
        var sessionTeam = new WorkspaceTeamClaimCandidate(Other, Root, Other);
        var legacyTeam = new WorkspaceTeamClaimCandidate(Legacy, Root, null);
        var all = new[] { sessionTeam, legacyTeam };
        Assert.Equal(Other, WorkspaceTeamClaimPolicy.ResolveClaimSourceTeamId(Owner, sessionTeam, all));
        Assert.Equal(Legacy, WorkspaceTeamClaimPolicy.ResolveClaimSourceTeamId(Owner, legacyTeam, all));
    }

    [Fact]
    public void ResolveClaimSource_RejectsAlreadyOwnedOrMissingTargets()
    {
        var own = new WorkspaceTeamClaimCandidate(Owner, Root, Owner);
        var other = new WorkspaceTeamClaimCandidate(Other, Root, Other);
        Assert.Throws<TeamRegistryException>(() => WorkspaceTeamClaimPolicy.ResolveClaimSourceTeamId(Owner, own, new[] { own, other }));
        Assert.Throws<TeamRegistryException>(() => WorkspaceTeamClaimPolicy.ResolveClaimSourceTeamId(Owner, other, new[] { other, new WorkspaceTeamClaimCandidate("session-second-own", Root, Owner) }));
        Assert.Throws<TeamRegistryException>(() => WorkspaceTeamClaimPolicy.ResolveClaimSourceTeamId(Owner, other, new[] { own }));
        Assert.Throws<ArgumentException>(() => WorkspaceTeamClaimPolicy.ResolveClaimSourceTeamId("not-a-session", other, new[] { other }));
    }
}
