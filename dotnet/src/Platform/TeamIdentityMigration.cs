using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace DshMossTeam.Platform;

public sealed record TeamIdentityMigrationOutcome(
    TeamRegistration OldTeam,
    TeamRegistration NewTeam,
    TeamStorageMigrationResult Storage);

public static class TeamIdentityMigration
{
    public static async Task<TeamIdentityMigrationOutcome> RunAsync(
        TeamRegistryProvider provider,
        string oldTeamId,
        string leaderSessionId,
        IReadOnlyDictionary<string, string> memberSessionsByMemberId,
        string? backupDirectory,
        bool commit = true,
        CancellationToken ct = default)
    {
        if (provider is null) throw new ArgumentNullException(nameof(provider));
        if (string.IsNullOrWhiteSpace(oldTeamId)) throw new ArgumentException("old team id required", nameof(oldTeamId));
        if (!SessionKeys.IsSessionId(leaderSessionId)) throw new ArgumentException("leader session id is not a session id", nameof(leaderSessionId));
        if (string.Equals(oldTeamId, leaderSessionId, StringComparison.OrdinalIgnoreCase)) throw new ArgumentException("leader session id must differ from the legacy team id", nameof(leaderSessionId));
        await provider.EnsureLoadedAsync(ct).ConfigureAwait(false);
        if (!provider.TryGetRegistration(oldTeamId, out var oldTeam)) throw new TeamRegistryException("unknown-team", $"未知旧 teamId: {oldTeamId}");
        if (provider.TryGetRegistration(leaderSessionId, out _)) throw new TeamRegistryException("team-already-migrated", $"会话团队已存在: {leaderSessionId}");
        var oldDbPath = !string.IsNullOrWhiteSpace(oldTeam.DbPathResolved) ? oldTeam.DbPathResolved! : oldTeam.DbPath;
        if (string.IsNullOrWhiteSpace(oldDbPath)) throw new TeamRegistryException("invalid-db-path", $"旧 team {oldTeamId} 未解析数据库路径");
        if (!File.Exists(oldDbPath)) throw new FileNotFoundException("旧团队数据库不存在，无法迁移", oldDbPath);

        var (staged, created) = await provider.StageWorkspaceTeamAsync(leaderSessionId, oldTeam.WorkspaceRoot, ct).ConfigureAwait(false);
        if (!created) throw new TeamRegistryException("team-registration-in-progress", $"会话团队 {leaderSessionId} 已在注册中");
        try
        {
            var targetDbPath = !string.IsNullOrWhiteSpace(staged.DbPathResolved) ? staged.DbPathResolved! : staged.DbPath;
            if (string.IsNullOrWhiteSpace(targetDbPath)) throw new TeamRegistryException("invalid-db-path", $"新团队 {leaderSessionId} 未解析数据库路径");
            var identity = new LegacyTeamIdentity(oldTeamId, oldTeam.WorkspaceRoot, leaderSessionId, memberSessionsByMemberId ?? new Dictionary<string, string>());
            var storage = await TeamStorageMigration.MigrateAsync(oldDbPath, targetDbPath!, backupDirectory, identity, ct).ConfigureAwait(false);
            if (!commit)
            {
                provider.AbortStagedWorkspaceTeam(leaderSessionId);
                return new TeamIdentityMigrationOutcome(oldTeam, staged, storage);
            }
            var published = await provider.CommitStagedWorkspaceTeamAsync(leaderSessionId, ct).ConfigureAwait(false);
            return new TeamIdentityMigrationOutcome(oldTeam, published, storage);
        }
        catch
        {
            provider.AbortStagedWorkspaceTeam(leaderSessionId);
            throw;
        }
    }
}
