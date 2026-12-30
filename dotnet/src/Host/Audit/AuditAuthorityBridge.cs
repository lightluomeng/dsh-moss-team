using System.Globalization;
using DshMossTeam.Audit;
using DshMossTeam.Platform;

namespace DshMossTeam.Host;

public static class AuditAuthorityBridge
{
    public static EvaluationAuthority? FromCache(AuthoritySnapshotCache cache, string teamId, string? role = null)
    {
        if (cache is null) throw new ArgumentNullException(nameof(cache));
        var lookup = cache.TryGet(teamId);
        if (!lookup.Available || lookup.Snapshot is null) return null;
        var snapshot = lookup.Snapshot;
        return new EvaluationAuthority
        {
            TeamId = snapshot.TeamId,
            Initialized = snapshot.Initialized,
            Available = true,
            Status = snapshot.Status,
            Incarnation = snapshot.Incarnation,
            LeaderSessionId = snapshot.LeaderSessionId,
            AuthoritySeq = snapshot.AuthoritySeq,
            LeaderEpoch = snapshot.LeaderEpoch,
            Role = role,
            ObservedAtMs = snapshot.GeneratedAtMs,
            CommanderEnabled = snapshot.CommanderEnabled,
            CoopEnabled = snapshot.CooperativeEnabled,
            ConfigRevision = snapshot.ConfigRevision.ToString(CultureInfo.InvariantCulture),
            HasSnapshot = true,
        };
    }
}
