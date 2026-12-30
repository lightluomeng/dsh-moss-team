using DshMossTeam.Audit;
using DshMossTeam.Platform;

namespace DshMossTeam.Host;

public static class TurnAuditJournalPaths
{
    public static string ResolveWorkspace(TeamRegistryProvider? registry, string teamId)
    {
        if (registry is null || string.IsNullOrWhiteSpace(teamId)) throw new InvalidOperationException("turn journal team workspace is not configured; fail-closed");
        if (!registry.Loaded) throw new InvalidOperationException("turn journal team registry is not loaded; fail-closed");
        if (!registry.Current.TryGet(teamId, out var registration) || registration is null || string.IsNullOrWhiteSpace(registration.WorkspaceRoot)) throw new InvalidOperationException("turn journal team workspace is not configured; fail-closed");
        var workspace = Path.GetFullPath(registration.WorkspaceRoot);
        if (!Directory.Exists(workspace) || TeamPathPolicy.HasReparsePointInExistingPath(workspace)) throw new InvalidOperationException("turn journal workspace missing or reparse; fail-closed");
        return workspace;
    }

    public static string ResolveWorkspace(DshMossTeamOptions? options, string teamId)
    {
        if (options is null || string.IsNullOrWhiteSpace(teamId)) throw new InvalidOperationException("turn journal team workspace is not configured; fail-closed");
        var registration = options.Teams?.FirstOrDefault(t => string.Equals(t.TeamId, teamId, StringComparison.OrdinalIgnoreCase));
        if (registration is null || string.IsNullOrWhiteSpace(registration.WorkspaceRoot)) throw new InvalidOperationException("turn journal team workspace is not configured; fail-closed");
        var workspace = Path.GetFullPath(registration.WorkspaceRoot);
        if (!Directory.Exists(workspace) || TeamPathPolicy.HasReparsePointInExistingPath(workspace)) throw new InvalidOperationException("turn journal workspace missing or reparse; fail-closed");
        return workspace;
    }

    public static string WorkspaceId(string workspace) => AuditJson.Sha256Hex(Path.GetFullPath(workspace).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToLowerInvariant());

    public static string TeamDirectory(DshMossTeamOptions? options, string teamId)
    {
        var workspace = ResolveWorkspace(options, teamId);
        var teamHash = AuditJson.Sha256Hex(teamId.Trim().ToLowerInvariant())[..24];
        var directory = Path.Combine(workspace, ".moss-team", "turn-journal", teamHash);
        if (TeamPathPolicy.HasReparsePointInExistingPath(directory)) throw new InvalidOperationException("turn journal directory is reparse; fail-closed");
        return directory;
    }

    public static string TeamDirectory(TeamRegistryProvider? registry, string teamId)
    {
        var workspace = ResolveWorkspace(registry, teamId);
        var teamHash = AuditJson.Sha256Hex(teamId.Trim().ToLowerInvariant())[..24];
        var directory = Path.Combine(workspace, ".moss-team", "turn-journal", teamHash);
        if (TeamPathPolicy.HasReparsePointInExistingPath(directory)) throw new InvalidOperationException("turn journal directory is reparse; fail-closed");
        return directory;
    }
}
