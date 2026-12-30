using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AuthorityGuardTests
{
    private static AuthoritySnapshot Valid() => new()
    {
        TeamId = "team1", Incarnation = "inc-1", Initialized = true, LeaderSessionId = "leader-1",
        LeaderEpoch = 1, AuthoritySeq = 1, ConfigRevision = 0, Status = "active",
    };

    [Fact]
    public void Validator_requires_initialized_identity_leader_epoch_sequence_and_active_status()
    {
        Assert.True(AuthoritySnapshotValidator.IsInitialized(Valid()));
        Assert.True(AuthoritySnapshotValidator.CanAuthorize(Valid()));
        Assert.False(AuthoritySnapshotValidator.IsInitialized(null));
        Assert.False(AuthoritySnapshotValidator.CanAuthorize(null));

        var uninitialized = new AuthoritySnapshot { TeamId = "team1", Incarnation = "uninitialized", Initialized = false, LeaderEpoch = 0, AuthoritySeq = 0 };
        Assert.False(AuthoritySnapshotValidator.IsInitialized(uninitialized));
        Assert.False(AuthoritySnapshotValidator.CanAuthorize(uninitialized));

        var seqZero = Valid(); seqZero.AuthoritySeq = 0;
        Assert.False(AuthoritySnapshotValidator.IsInitialized(seqZero));
        Assert.False(AuthoritySnapshotValidator.CanAuthorize(seqZero));

        var noIncarnation = Valid(); noIncarnation.Incarnation = "uninitialized";
        Assert.False(AuthoritySnapshotValidator.IsInitialized(noIncarnation));
        Assert.False(AuthoritySnapshotValidator.CanAuthorize(noIncarnation));
        var upperUninitialized = Valid(); upperUninitialized.Incarnation = "UNINITIALIZED";
        Assert.False(AuthoritySnapshotValidator.IsInitialized(upperUninitialized));
        var paddedIncarnation = Valid(); paddedIncarnation.Incarnation = " inc-1 ";
        Assert.False(AuthoritySnapshotValidator.IsInitialized(paddedIncarnation));
        var paddedTeam = Valid(); paddedTeam.TeamId = " team1 ";
        Assert.False(AuthoritySnapshotValidator.IsInitialized(paddedTeam));
        var reservedTeam = Valid(); reservedTeam.TeamId = "default";
        Assert.False(AuthoritySnapshotValidator.IsInitialized(reservedTeam));

        var noLeader = Valid(); noLeader.LeaderSessionId = null;
        Assert.True(AuthoritySnapshotValidator.IsInitialized(noLeader));
        Assert.False(AuthoritySnapshotValidator.CanAuthorize(noLeader));
        Assert.Equal("authority_unbound", AuthoritySnapshotValidator.NonAuthorizableReason(noLeader).Code);

        var zeroEpoch = Valid(); zeroEpoch.LeaderEpoch = 0;
        Assert.True(AuthoritySnapshotValidator.IsInitialized(zeroEpoch));
        Assert.False(AuthoritySnapshotValidator.CanAuthorize(zeroEpoch));
        Assert.Equal("authority_unbound", AuthoritySnapshotValidator.NonAuthorizableReason(zeroEpoch).Code);

        var inactive = Valid(); inactive.Status = "archived";
        Assert.True(AuthoritySnapshotValidator.IsInitialized(inactive));
        Assert.False(AuthoritySnapshotValidator.CanAuthorize(inactive));
    }

    [Fact]
    public void Cache_never_exposes_uninitialized_or_unbound_snapshot_as_authority_and_warm_is_not_authorization()
    {
        var cache = new AuthoritySnapshotCache(new TeamRegistryProvider(new DshMossTeamOptions()), null!);
        Assert.False(cache.TryGet("team1").Available);
        Assert.False(cache.TryGetWarmSnapshot("team1", out _));

        var uninitialized = new AuthoritySnapshot { TeamId = "team1", Incarnation = "uninitialized", Initialized = false, LeaderEpoch = 0, AuthoritySeq = 0 };
        Assert.Throws<AuthorityUnavailableException>(() => cache.Publish(uninitialized));
        Assert.False(cache.TryGetWarmSnapshot("team1", out _));
        Assert.Equal("authority_unavailable", cache.TryGet("team1").Code);

        var seqZero = Valid(); seqZero.Initialized = true; seqZero.AuthoritySeq = 0;
        Assert.Throws<AuthorityUnavailableException>(() => cache.Publish(seqZero));
        Assert.False(cache.TryGetWarmSnapshot("team1", out _));

        var unbound = Valid(); unbound.LeaderSessionId = null;
        cache.Publish(unbound);
        var unboundLookup = cache.TryGet("team1");
        Assert.False(unboundLookup.Available);
        Assert.False(unboundLookup.Authorizable);
        Assert.True(unboundLookup.Initialized);
        Assert.Null(unboundLookup.Snapshot);
        Assert.Equal("authority_unbound", unboundLookup.Code);
        Assert.True(cache.IsWarm("team1"));
        Assert.True(cache.TryGetWarmSnapshot("team1", out _));

        cache.Publish(Valid());
        var ok = cache.TryGet("team1");
        Assert.True(ok.Available);
        Assert.True(ok.Authorizable);
        Assert.NotNull(ok.Snapshot);
        Assert.Equal("leader-1", ok.Snapshot!.LeaderSessionId);
        Assert.Equal(1, ok.Snapshot.LeaderEpoch);
        Assert.Equal(1, ok.Snapshot.AuthoritySeq);
    }
}
