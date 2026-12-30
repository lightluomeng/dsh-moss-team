using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class ReadinessUnitTests
{
    [Fact]
    public void Live_is_always_alive_and_ready_progresses_through_starting_warming_schema_draining_and_recovery()
    {
        var state = new ReadinessState();
        var live = new LiveResponse();
        Assert.Equal("alive", live.Status);
        var starting = state.Snapshot("svc-1", 1000);
        Assert.Equal(503, starting.HttpStatus);
        Assert.Equal("starting", starting.Code);
        Assert.True(starting.Retryable);
        Assert.Equal(1000, starting.RetryAfterMs);
        Assert.Equal("svc-1", starting.ServiceInstanceId);

        state.BeginWarm("warming_authority");
        Assert.Equal("warming_authority", state.Snapshot("svc-1", 1000).Code);
        state.SetSchemaUpgradeInProgress(true);
        var schema = state.Snapshot("svc-1", 1000);
        Assert.Equal("schema_upgrade_in_progress", schema.Code);
        Assert.Equal(503, schema.HttpStatus);
        Assert.True(schema.Retryable);
        state.SetSchemaUpgradeInProgress(false);
        state.MarkReady(7);
        var ready = state.Snapshot("svc-1", 1000);
        Assert.Equal(200, ready.HttpStatus);
        Assert.Equal("ready", ready.Status);
        Assert.Equal("ready", ready.Code);
        Assert.False(ready.Retryable);
        Assert.Equal(7, ready.AuthoritySeq);

        state.BeginDraining();
        var draining = state.Snapshot("svc-1", 1000);
        Assert.Equal(503, draining.HttpStatus);
        Assert.Equal("draining", draining.Code);
        Assert.True(draining.Retryable);
        Assert.Equal("alive", new LiveResponse().Status);
    }

    [Fact]
    public void Failure_reasons_are_sanitized_and_cache_missing_is_fail_closed()
    {
        var state = new ReadinessState();
        state.BeginWarm();
        state.MarkFailed("sqlite_unavailable", "cannot open C:\\Users\\Secret\\workspace\\.moss-team\\dsh-moss-team.sqlite\nline2", retryable: true);
        var bad = state.Snapshot("svc-2", 250);
        Assert.Equal(503, bad.HttpStatus);
        Assert.Equal("sqlite_unavailable", bad.Code);
        Assert.True(bad.Retryable);
        Assert.DoesNotContain("Secret", bad.Reason);
        Assert.DoesNotContain("workspace", bad.Reason);
        Assert.Contains("<path>", bad.Reason);
        state.MarkReady(3);
        var ready = state.Snapshot("svc-2", 250);
        Assert.Equal(200, ready.HttpStatus);
        Assert.Null(ready.RetryAfterMs);

        var cache = new AuthoritySnapshotCache(new TeamRegistryProvider(new DshMossTeamOptions()), null!);
        Assert.False(cache.TryGet("missing").Available);
        Assert.Equal("authority_unavailable", cache.TryGet("missing").Code);
        Assert.False(cache.IsReady("missing"));
        Assert.True(ReadinessClassifier.Classify(new TeamStorageException("sqlite-full", "full")).Code == "sqlite_unavailable");
        Assert.Equal("db_unavailable", ReadinessClassifier.Classify(new IOException("io")).Code);
    }
}
