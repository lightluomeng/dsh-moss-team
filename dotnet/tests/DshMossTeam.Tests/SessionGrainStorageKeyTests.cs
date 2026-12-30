using System;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class SessionGrainStorageKeyTests
{
    private const string Leader = "session-11111111-2222-3333-4444-555555555555";

    [Fact]
    public void SqliteGrainStorage_ResolvesSessionRootedKeysToTheirSessionId()
    {
        Assert.Equal(Leader, SqliteGrainStorage.TeamIdOfKey($"session/{Leader}"));
        Assert.Equal(Leader, SqliteGrainStorage.TeamIdOfKey($"session/{Leader}/board"));
        Assert.Equal(Leader, SqliteGrainStorage.TeamIdOfKey($"session/{Leader}/member"));
        Assert.Equal(Leader, SqliteGrainStorage.TeamIdOfKey($"session/{Leader}/audit"));
    }

    [Fact]
    public void SqliteGrainStorage_KeepsLegacyTeamKeysAndRejectsUnknownRoots()
    {
        Assert.Equal("ws-0123456789abcdef01234567", SqliteGrainStorage.TeamIdOfKey("team/ws-0123456789abcdef01234567/board"));
        Assert.Throws<TeamStorageException>(() => SqliteGrainStorage.TeamIdOfKey($"session/ws-0123456789abcdef01234567/board"));
        Assert.Throws<TeamStorageException>(() => SqliteGrainStorage.TeamIdOfKey("board/x"));
        Assert.Throws<TeamStorageException>(() => SqliteGrainStorage.TeamIdOfKey("team/"));
    }
}
