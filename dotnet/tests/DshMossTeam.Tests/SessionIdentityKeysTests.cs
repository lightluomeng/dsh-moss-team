using System;
using System.Collections.Generic;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class SessionIdentityKeysTests
{
    private const string Leader = "session-11111111-2222-3333-4444-555555555555";
    private const string Member = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    [Fact]
    public void SessionKeys_UseSessionIdsAsAggregateRoots()
    {
        Assert.True(SessionKeys.IsSessionId(Leader));
        Assert.False(SessionKeys.IsSessionId("ws-0123456789abcdef01234567"));
        Assert.False(SessionKeys.IsSessionId(null));
        Assert.False(SessionKeys.IsSessionId("session-"));
        Assert.Equal($"session/{Leader}", SessionKeys.LeaderKey(Leader));
        Assert.Equal($"session/{Leader}/board", SessionKeys.BoardKey(Leader));
        Assert.Equal($"session/{Leader}/discussion", SessionKeys.DiscussionKey(Leader));
        Assert.Equal($"session/{Leader}/schedule", SessionKeys.ScheduleKey(Leader));
        Assert.Equal($"session/{Leader}/model-policy", SessionKeys.ModelPolicyKey(Leader));
        Assert.Equal($"session/{Leader}/outbox-directory", SessionKeys.OutboxDirectoryKey(Leader));
        Assert.Equal($"session/{Leader}/task-card-index", SessionKeys.TaskCardIndexKey(Leader));
        Assert.Equal($"session/{Leader}/retention-readers", SessionKeys.RetentionReadersKey(Leader));
        Assert.Equal($"session/{Leader}/member/{Member}", SessionKeys.MemberKey(Leader, Member));
        Assert.Equal($"session/{Member}/audit", SessionKeys.AuditLedgerKey(Member));
        Assert.Equal("task/t1.2", SessionKeys.TaskKey("t1.2"));
        Assert.Equal("task/t1.2/comments", SessionKeys.TaskCommentsKey("t1.2"));
        Assert.Equal(Leader, SessionKeys.OwnerSessionIdOfKey(SessionKeys.BoardKey(Leader)));
        Assert.Equal(Leader, SessionKeys.OwnerSessionIdOfKey($"session/{Leader}/attachment/a-1"));
        Assert.Null(SessionKeys.OwnerSessionIdOfKey("team/ws-0123456789abcdef01234567/board"));
        Assert.Equal("t1.2", SessionKeys.TaskIdOfStableKey("task/t1.2/comments"));
        Assert.Null(SessionKeys.TaskIdOfStableKey("team/ws-0123456789abcdef01234567/task/t1.2"));
    }

    [Fact]
    public void SessionKeys_RejectUnsafeSegments()
    {
        Assert.Throws<ArgumentException>(() => SessionKeys.LeaderKey(""));
        Assert.Throws<ArgumentException>(() => SessionKeys.LeaderKey("session-x/../evil"));
        Assert.Throws<ArgumentException>(() => SessionKeys.MemberKey(Leader, "a/b"));
        Assert.Throws<ArgumentException>(() => SessionKeys.TaskKey("t/1"));
    }

    [Fact]
    public void MigrationPlan_MapsLegacyTeamTreeToLeaderSessionTreeAndKeepsTasksStable()
    {
        var identity = new LegacyTeamIdentity(
            "ws-0123456789abcdef01234567",
            "D:\\DEV\\yunshu-station",
            Leader,
            new Dictionary<string, string> { ["developer-1"] = Member, ["developer-9"] = "session-99999999-8888-7777-6666-555555555555" });
        var plan = SessionKeyMigrationPlan.Build(identity);
        var map = new Dictionary<string, string>();
        foreach (var pair in plan) map[pair.Key] = pair.Value;
        var oldRoot = "team/ws-0123456789abcdef01234567";
        Assert.Equal($"session/{Leader}", map[oldRoot]);
        Assert.Equal($"session/{Leader}/board", map[$"{oldRoot}/board"]);
        Assert.Equal($"session/{Leader}/discussion", map[$"{oldRoot}/discussion"]);
        Assert.Equal($"session/{Leader}/schedule", map[$"{oldRoot}/schedule"]);
        Assert.Equal($"session/{Leader}/audit", map[$"{oldRoot}/audit"]);
        Assert.Equal($"session/{Leader}/member/{Member}", map[$"{oldRoot}/member/developer-1"]);
        Assert.Equal($"session/{Leader}/member/session-99999999-8888-7777-6666-555555555555", map[$"{oldRoot}/member/developer-9"]);
        Assert.DoesNotContain(map.Values, value => value.StartsWith("team/ws-", StringComparison.Ordinal));
        Assert.DoesNotContain(map.Keys, key => key.Contains("/task/"));
    }

    [Fact]
    public void MigrationPlan_RequiresSessionIdLeaderAndReportsUnmappedLegacyMembers()
    {
        var bad = new LegacyTeamIdentity("ws-0123456789abcdef01234567", "D:\\DEV\\x", "ws-0123456789abcdef01234567", new Dictionary<string, string>());
        Assert.Throws<ArgumentException>(() => SessionKeyMigrationPlan.Build(bad));

        var legacyMemberKeys = new[]
        {
            "team/ws-0123456789abcdef01234567/member/developer-1",
            "team/ws-0123456789abcdef01234567/member/developer-2",
            "team/ws-0123456789abcdef01234567/member/developer-3",
            "team/ws-0123456789abcdef01234567/task/t1",
        };
        var unmapped = SessionKeyMigrationPlan.UnmappedLegacyMembers(
            "ws-0123456789abcdef01234567",
            legacyMemberKeys,
            new Dictionary<string, string> { ["developer-1"] = Member, ["developer-3"] = "not-a-session" });
        Assert.Equal(new[] { "developer-2", "developer-3" }, unmapped);
    }
}
