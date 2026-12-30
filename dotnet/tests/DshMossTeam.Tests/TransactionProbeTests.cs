using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Orleans;
using Orleans.Transactions.Abstractions;
using Xunit;

namespace DshMossTeam.Tests;

[GenerateSerializer]
public sealed class TransactionProbeState
{
    [Id(0)] public int Counter { get; set; }
}

public interface ITransactionProbeGrain : IGrainWithStringKey
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task RunAsync(string teamId, string sessionId, bool failAfterWrites);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<int> GetCounterAsync();
}

public sealed class TransactionProbeGrain : Grain, ITransactionProbeGrain
{
    private readonly ITransactionalState<TransactionProbeState> _state;
    public TransactionProbeGrain([TransactionalState("probe")] ITransactionalState<TransactionProbeState> state) { _state = state; }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task RunAsync(string teamId, string sessionId, bool failAfterWrites)
    {
        await _state.PerformUpdate(s => { s.Counter++; return s; });
        await GrainFactory.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).BindLeaderAsync(sessionId);
        if (failAfterWrites) throw new InvalidOperationException("probe intentional rollback after writes");
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<int> GetCounterAsync() => await _state.PerformRead(s => s.Counter);
}

public sealed class TransactionProbeTests
{
    [Fact]
    public async Task Real_sqlite_transactions_commit_and_rollback_across_grains()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        await host.Commands.InitializeTeamAsync("team1", "Probe");
        var probeKey = "team/team1/probe/p1";
        var probe = host.Grains.GetGrain<ITransactionProbeGrain>(probeKey);
        await probe.RunAsync("team1", "leader-commit-1", false);
        Assert.Equal(1, await probe.GetCounterAsync());
        Assert.Equal("leader-commit-1", (await host.Commands.RefreshAsync("team1")).LeaderSessionId);

        var aborted = await Assert.ThrowsAsync<Orleans.Transactions.OrleansTransactionAbortedException>(() => probe.RunAsync("team1", "leader-must-rollback", true));
        Assert.IsType<InvalidOperationException>(aborted.InnerException);
        Assert.Equal(1, await probe.GetCounterAsync());
        var afterAbort = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).GetAuthoritySnapshotAsync();
        Assert.Equal("leader-commit-1", afterAbort.LeaderSessionId);
        await host.Commands.RefreshAsync("team1");
        Assert.Equal("leader-commit-1", host.AuthorityCache.TryGet("team1").Snapshot!.LeaderSessionId);

        await using var conn = new SqliteConnection($"Data Source={Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite")};Mode=ReadOnly;Pooling=False");
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT payload FROM grain_state WHERE state_name='probe' AND grain_id=$g";
        cmd.Parameters.AddWithValue("$g", probeKey);
        var payload = (byte[])(await cmd.ExecuteScalarAsync())!;
        Assert.Contains("TransactionalStateRecord", System.Text.Encoding.UTF8.GetString(payload));
    }
}
