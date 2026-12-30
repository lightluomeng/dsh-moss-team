using System;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamKeysSessionBridgeTests
{
    private const string Leader = "session-11111111-2222-3333-4444-555555555555";
    private const string LegacyTeam = "ws-0123456789abcdef01234567";

    [Fact]
    public void TeamKeys_UseSessionRootsWhenTeamIdIsALeaderSessionId()
    {
        Assert.Equal($"session/{Leader}", TeamKeys.TeamKey(Leader));
        Assert.Equal($"session/{Leader}/board", TeamKeys.BoardKey(Leader));
        Assert.Equal($"session/{Leader}/outbox-directory", TeamKeys.OutboxDirectoryKey(Leader));
        Assert.Equal($"session/{Leader}/discussion", $"{TeamKeys.TeamKey(Leader)}/discussion");
        Assert.Equal($"session/{Leader}/schedule", $"{TeamKeys.TeamKey(Leader)}/schedule");
        Assert.Equal($"session/{Leader}/task/t1.2", TeamKeys.TaskKey(Leader, "t1.2"));
        Assert.Equal($"session/{Leader}/task/t1.2/comments", $"{TeamKeys.TaskKey(Leader, "t1.2")}/comments");
        Assert.Equal(Leader, TeamKeys.TeamIdOfKey(TeamKeys.TeamKey(Leader)));
        Assert.Equal("t1.2", TeamKeys.TaskIdOfKey(TeamKeys.TaskKey(Leader, "t1.2")));
        Assert.Equal("t1.2", TeamKeys.TaskIdOfKey("task/t1.2"));
        Assert.Equal("t1.2", TeamKeys.TaskIdOfKey("task/t1.2/comments"));
    }

    [Fact]
    public void TeamKeys_KeepLegacyWorkspaceTeamKeysUnchanged()
    {
        Assert.Equal($"team/{LegacyTeam}", TeamKeys.TeamKey(LegacyTeam));
        Assert.Equal($"team/{LegacyTeam}/board", TeamKeys.BoardKey(LegacyTeam));
        Assert.Equal($"team/{LegacyTeam}/discussion", $"{TeamKeys.TeamKey(LegacyTeam)}/discussion");
        Assert.Equal($"team/{LegacyTeam}/task/t1.2", TeamKeys.TaskKey(LegacyTeam, "t1.2"));
        Assert.Equal($"team/{LegacyTeam}/member/developer-1", TeamKeys.MemberKey(LegacyTeam, "developer-1"));
        Assert.Equal(LegacyTeam, TeamKeys.TeamIdOfKey(TeamKeys.TeamKey(LegacyTeam)));
        Assert.Equal("t1.2", TeamKeys.TaskIdOfKey(TeamKeys.TaskKey(LegacyTeam, "t1.2")));
        Assert.Equal("developer-1", TeamKeys.MemberIdOfKey(TeamKeys.MemberKey(LegacyTeam, "developer-1")));
    }

    [Fact]
    public void TeamKeys_RejectMalformedKeys()
    {
        Assert.Throws<ArgumentException>(() => TeamKeys.TeamIdOfKey("board/x"));
        Assert.Throws<ArgumentException>(() => TeamKeys.TaskIdOfKey("session/x/board"));
        Assert.Throws<TeamRegistryException>(() => TeamKeys.TeamKey("team/ws-bad"));
    }
}
