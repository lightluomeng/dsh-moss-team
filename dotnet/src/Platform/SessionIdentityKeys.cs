using System;
using System.Collections.Generic;
using System.Linq;

namespace DshMossTeam.Platform;

public sealed record LegacyTeamIdentity(string TeamId, string WorkspaceRoot, string LeaderSessionId, IReadOnlyDictionary<string, string> MemberSessionsByMemberId);

public static class SessionKeys
{
    public const string RootPrefix = "session/";

    public static bool IsSessionId(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value.StartsWith("session-", StringComparison.Ordinal) && value.Length > "session-".Length;

    public static string Validate(string? value, string param = "sessionId")
    {
        if (string.IsNullOrWhiteSpace(value) || value.Contains('/') || value.Contains('\\') || value.Contains("..") || value.Any(char.IsControl))
            throw new ArgumentException("无效的会话 id", param);
        return value;
    }

    public static string LeaderKey(string leaderSessionId) => $"{RootPrefix}{Validate(leaderSessionId)}";

    public static string BoardKey(string leaderSessionId) => $"{LeaderKey(leaderSessionId)}/board";

    public static string OutboxDirectoryKey(string leaderSessionId) => $"{LeaderKey(leaderSessionId)}/outbox-directory";

    public static string TaskCardIndexKey(string leaderSessionId) => $"{LeaderKey(leaderSessionId)}/task-card-index";

    public static string DiscussionKey(string leaderSessionId) => $"{LeaderKey(leaderSessionId)}/discussion";

    public static string ScheduleKey(string leaderSessionId) => $"{LeaderKey(leaderSessionId)}/schedule";

    public static string ModelPolicyKey(string leaderSessionId) => $"{LeaderKey(leaderSessionId)}/model-policy";

    public static string RetentionReadersKey(string leaderSessionId) => $"{LeaderKey(leaderSessionId)}/retention-readers";

    public static string SubtreeSagaKey(string leaderSessionId, string taskId) => $"{LeaderKey(leaderSessionId)}/subtree-saga/{Validate(taskId, "taskId")}";

    public static string AttachmentKey(string leaderSessionId, string attachmentId) => $"{LeaderKey(leaderSessionId)}/attachment/{Validate(attachmentId, "attachmentId")}";

    public static string MemberKey(string leaderSessionId, string memberSessionId) => $"{LeaderKey(leaderSessionId)}/member/{Validate(memberSessionId)}";

    public static string AuditLedgerKey(string sessionId) => $"{RootPrefix}{Validate(sessionId)}/audit";

    public static string TaskKey(string taskId) => $"task/{Validate(taskId, "taskId")}";

    public static string TaskCommentsKey(string taskId) => $"{TaskKey(taskId)}/comments";

    public static string? OwnerSessionIdOfKey(string? key)
    {
        if (string.IsNullOrEmpty(key) || !key.StartsWith(RootPrefix, StringComparison.Ordinal)) return null;
        var rest = key.Substring(RootPrefix.Length);
        var slash = rest.IndexOf('/');
        var id = slash < 0 ? rest : rest.Substring(0, slash);
        return IsSessionId(id) ? id : null;
    }

    public static string? TaskIdOfStableKey(string? key)
    {
        const string prefix = "task/";
        if (string.IsNullOrEmpty(key) || !key.StartsWith(prefix, StringComparison.Ordinal)) return null;
        var rest = key.Substring(prefix.Length);
        var slash = rest.IndexOf('/');
        return (slash < 0 ? rest : rest.Substring(0, slash)) is { Length: > 0 } id ? id : null;
    }
}

public static class SessionKeyMigrationPlan
{
    public static IReadOnlyList<KeyValuePair<string, string>> Build(LegacyTeamIdentity identity)
    {
        if (identity is null) throw new ArgumentNullException(nameof(identity));
        var leader = SessionKeys.IsSessionId(identity.LeaderSessionId)
            ? identity.LeaderSessionId
            : throw new ArgumentException("leader session id is not a session id", nameof(identity));
        var oldRoot = SessionKeys.IsSessionId(identity.TeamId) ? SessionKeys.LeaderKey(identity.TeamId) : $"team/{identity.TeamId}";
        var plan = new List<KeyValuePair<string, string>>
        {
            new(oldRoot, SessionKeys.LeaderKey(leader)),
            new($"{oldRoot}/board", SessionKeys.BoardKey(leader)),
            new($"{oldRoot}/outbox-directory", SessionKeys.OutboxDirectoryKey(leader)),
            new($"{oldRoot}/task-card-index", SessionKeys.TaskCardIndexKey(leader)),
            new($"{oldRoot}/discussion", SessionKeys.DiscussionKey(leader)),
            new($"{oldRoot}/schedule", SessionKeys.ScheduleKey(leader)),
            new($"{oldRoot}/model-policy", SessionKeys.ModelPolicyKey(leader)),
            new($"{oldRoot}/retention-readers", SessionKeys.RetentionReadersKey(leader)),
            new($"{oldRoot}/audit", SessionKeys.AuditLedgerKey(leader)),
        };
        foreach (var pair in identity.MemberSessionsByMemberId ?? new Dictionary<string, string>())
        {
            if (string.IsNullOrWhiteSpace(pair.Key) || !SessionKeys.IsSessionId(pair.Value)) continue;
            plan.Add(new($"{oldRoot}/member/{pair.Key}", SessionKeys.MemberKey(leader, pair.Value)));
        }
        return plan;
    }

    public static IReadOnlyList<string> UnmappedLegacyMembers(string teamId, IEnumerable<string> legacyMemberKeys, IReadOnlyDictionary<string, string> memberSessionsByMemberId)
    {
        var prefix = (SessionKeys.IsSessionId(teamId) ? SessionKeys.LeaderKey(teamId) : $"team/{teamId}") + "/member/";
        var mapped = new HashSet<string>((memberSessionsByMemberId ?? new Dictionary<string, string>()).Where(pair => SessionKeys.IsSessionId(pair.Value)).Select(pair => pair.Key), StringComparer.Ordinal);
        return legacyMemberKeys.Where(key => key.StartsWith(prefix, StringComparison.Ordinal))
            .Select(key => key.Substring(prefix.Length))
            .Where(memberId => !mapped.Contains(memberId))
            .OrderBy(memberId => memberId, StringComparer.Ordinal)
            .ToList();
    }
}
