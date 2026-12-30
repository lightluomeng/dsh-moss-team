using System.Net.Http.Json;
using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class HostSmokeTests
{
    [Fact]
    public async Task Host_starts_live_ready_and_persists_minimal_grains_across_restart()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var team = new TeamRegistration { TeamId = "team1", WorkspaceRoot = root };
        await using (var host = await HostHandle.StartAsync(ws, new[] { team }))
        {
            var live = await host.GetHealthAsync("/health/live");
            Assert.Equal(200, live.Status);
            Assert.Contains("\"status\":\"alive\"", live.Body);
            await host.WaitReadyAsync();
            var ready = await host.GetHealthAsync("/health/ready");
            Assert.Equal(200, ready.Status);
            using var doc = JsonDocument.Parse(ready.Body);
            Assert.Equal("ready", doc.RootElement.GetProperty("status").GetString());
            Assert.Equal("ready", doc.RootElement.GetProperty("code").GetString());
            Assert.False(doc.RootElement.GetProperty("retryable").GetBoolean());
            Assert.Equal(host.Options.ServiceInstanceId, doc.RootElement.GetProperty("serviceInstanceId").GetString());
            Assert.True(doc.RootElement.GetProperty("authoritySeq").GetInt64() >= 1);

            var unbound = host.AuthorityCache.TryGet("team1");
            Assert.False(unbound.Available);
            Assert.False(unbound.Authorizable);
            Assert.True(unbound.Initialized);
            Assert.Equal("authority_unbound", unbound.Code);
            Assert.Null(unbound.Snapshot);
            Assert.True(host.AuthorityCache.IsWarm("team1"));
            Assert.True(host.AuthorityCache.TryGetWarmSnapshot("team1", out var warmSnapshot));
            Assert.NotNull(warmSnapshot);
            Assert.True(warmSnapshot!.Initialized);
            Assert.True(warmSnapshot.AuthoritySeq >= 1);
            Assert.Null(warmSnapshot.LeaderSessionId);

            var teamSnap = await host.Commands.InitializeTeamAsync("team1", "Alpha");
            Assert.True(teamSnap.Initialized);
            teamSnap = await host.Commands.BindLeaderAsync("team1", "leader-session-1");
            Assert.Equal("leader-session-1", teamSnap.LeaderSessionId);
            Assert.True(teamSnap.LeaderEpoch >= 1);
            Assert.True(host.AuthorityCache.TryGet("team1").Available);
            Assert.True(host.AuthorityCache.TryGet("team1").Authorizable);
            teamSnap = await host.Commands.SetCommanderAsync("team1", true);
            Assert.True(teamSnap.CommanderEnabled);
            var lookup = host.AuthorityCache.TryGet("team1");
            Assert.True(lookup.Available);
            Assert.Equal("leader-session-1", lookup.Snapshot!.LeaderSessionId);
            Assert.True(lookup.Snapshot.CommanderEnabled);

            var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            var taskId = await board.CreateRootTaskAsync("First task");
            Assert.Equal("m1", taskId);
            var task = await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", taskId)).GetAsync();
            Assert.Equal("First task", task.Title);
            var boardState = await board.GetBoardAsync();
            Assert.Contains(taskId, boardState.RootIds);
            Assert.Contains(taskId, boardState.Nodes.Keys);
            var memberGrain = host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-1"));
            var member = await memberGrain.BindAsync("member-1", "Alice", "member-session-1");
            Assert.Equal("member-session-1", member.ActiveSessionId);
        }

        using var connection = new SqliteConnection($"Data Source={Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite")};Mode=ReadOnly;Pooling=False");
        await connection.OpenAsync();
        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = "SELECT last_shutdown FROM team_meta LIMIT 1";
            Assert.Equal("clean", Convert.ToString(await cmd.ExecuteScalarAsync()));
        }
        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = "SELECT state_name, grain_id, payload FROM grain_state ORDER BY state_name, grain_id";
            var rows = new List<(string, string, byte[])>();
            await using var reader = await cmd.ExecuteReaderAsync();
            while (await reader.ReadAsync()) rows.Add((reader.GetString(0), reader.GetString(1), (byte[])reader.GetValue(2)));
            Assert.Contains(rows, r => r.Item1 == "team" && r.Item2 == "team/team1");
            Assert.Contains(rows, r => r.Item1 == "board" && r.Item2 == "team/team1/board");
            Assert.Contains(rows, r => r.Item1 == "task" && r.Item2 == "team/team1/task/m1");
            Assert.Contains(rows, r => r.Item1 == "member" && r.Item2 == "team/team1/member/member-1");
            Assert.All(rows, r => Assert.StartsWith("DMTG", System.Text.Encoding.ASCII.GetString(r.Item3, 0, 4)));
            var teamPayload = System.Text.Encoding.UTF8.GetString(rows.First(r => r.Item1 == "team").Item3);
            Assert.Contains("TransactionalStateRecord", teamPayload);
        }

        await using (var host2 = await HostHandle.StartAsync(ws, new[] { team }))
        {
            await host2.WaitReadyAsync();
            var team2 = await host2.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).GetAuthoritySnapshotAsync();
            Assert.Equal("leader-session-1", team2.LeaderSessionId);
            Assert.True(team2.CommanderEnabled);
            var task2 = await host2.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m1")).GetAsync();
            Assert.Equal("First task", task2.Title);
            var board2 = await host2.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1")).GetBoardAsync();
            Assert.Contains("m1", board2.RootIds);
            var member2 = await host2.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "member-1")).GetAsync();
            Assert.Equal("member-session-1", member2.ActiveSessionId);
            Assert.True(host2.AuthorityCache.TryGet("team1").Available);
        }
    }
}
