using System;
using System.Collections.Generic;
using System.IO;
using System.Threading.Tasks;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamIdentityMigrationTests
{
    private const string Leader = "session-11111111-2222-3333-4444-555555555555";
    private const string Member = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private const string OldTeam = "ws-0123456789abcdef01234567";

    private static async Task ExecAsync(SqliteConnection connection, string sql)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = sql;
        await cmd.ExecuteNonQueryAsync();
    }

    [Fact]
    public async Task RunAsync_MigratesLegacyTeamIntoNewSessionTeamAndRegistersIt()
    {
        var root = Path.Combine(Path.GetTempPath(), "moss-m361-identity-" + Guid.NewGuid().ToString("N"));
        var workspace = Path.Combine(root, "ws");
        Directory.CreateDirectory(workspace);
        try
        {
            var options = new DshMossTeamOptions
            {
                RegistryPath = Path.Combine(root, "teams.json"),
                BackupDirectory = Path.Combine(root, "backups"),
                StorageFileName = "teams.sqlite",
                Teams = new List<TeamRegistration>(),
            };
            var provider = new TeamRegistryProvider(options);
            await provider.StageWorkspaceTeamAsync(OldTeam, workspace);
            var oldTeam = await provider.CommitStagedWorkspaceTeamAsync(OldTeam);
            var oldDb = oldTeam.DbPathResolved ?? oldTeam.DbPath!;
            Directory.CreateDirectory(Path.GetDirectoryName(oldDb)!);
            await using (var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = oldDb, Pooling = false }.ToString()))
            {
                await db.OpenAsync();
                await ExecAsync(db, "CREATE TABLE team_meta(team_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL)");
                await ExecAsync(db, "CREATE TABLE grain_state(state_name TEXT NOT NULL, grain_id TEXT NOT NULL, etag TEXT NOT NULL, payload BLOB NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(state_name,grain_id))");
                await ExecAsync(db, $"INSERT INTO team_meta(team_id,incarnation) VALUES('{OldTeam}','inc1')");
                foreach (var key in new[] { $"team/{OldTeam}", $"team/{OldTeam}/board", $"team/{OldTeam}/task/t1", $"team/{OldTeam}/member/developer-1" })
                {
                    await using var cmd = db.CreateCommand();
                    cmd.CommandText = "INSERT INTO grain_state(state_name,grain_id,etag,payload,updated_at) VALUES('s',$g,'e',X'01',1)";
                    cmd.Parameters.AddWithValue("$g", key);
                    await cmd.ExecuteNonQueryAsync();
                }
            }

            var result = await TeamIdentityMigration.RunAsync(
                provider, OldTeam, Leader,
                new Dictionary<string, string> { ["developer-1"] = Member },
                Path.Combine(root, "migration-backups"));

            Assert.Equal(Leader, result.NewTeam.TeamId);
            Assert.Equal(OldTeam, result.OldTeam.TeamId);
            Assert.Equal(4, result.Storage.GrainRowsRewritten);
            Assert.True(File.Exists(result.Storage.TargetPath));
            Assert.True(File.Exists(result.Storage.BackupPath));
            Assert.True(provider.TryGetRegistration(Leader, out var registered));
            Assert.Equal(Leader, registered.TeamId);
            Assert.True(provider.TryGetRegistration(OldTeam, out _));
            Assert.NotEqual(oldDb, result.NewTeam.DbPathResolved);

            await using (var newDb = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = result.NewTeam.DbPathResolved!, Pooling = false }.ToString()))
            {
                await newDb.OpenAsync();
                await using (var cmd = newDb.CreateCommand())
                {
                    cmd.CommandText = "SELECT team_id FROM team_meta";
                    Assert.Equal(Leader, (string?)await cmd.ExecuteScalarAsync());
                }
                await using (var cmd = newDb.CreateCommand())
                {
                    cmd.CommandText = "SELECT COUNT(*) FROM grain_state WHERE grain_id LIKE $p";
                    cmd.Parameters.AddWithValue("$p", $"session/{Leader}%");
                    Assert.Equal(4L, (long)(await cmd.ExecuteScalarAsync())!);
                }
                await using (var cmd = newDb.CreateCommand())
                {
                    cmd.CommandText = "SELECT COUNT(*) FROM grain_state WHERE grain_id=$g";
                    cmd.Parameters.AddWithValue("$g", $"session/{Leader}/task/t1");
                    Assert.Equal(1L, (long)(await cmd.ExecuteScalarAsync())!);
                }
                await using (var cmd = newDb.CreateCommand())
                {
                    cmd.CommandText = "SELECT COUNT(*) FROM grain_state WHERE grain_id=$g";
                    cmd.Parameters.AddWithValue("$g", $"session/{Leader}/member/{Member}");
                    Assert.Equal(1L, (long)(await cmd.ExecuteScalarAsync())!);
                }
            }

            await Assert.ThrowsAsync<TeamRegistryException>(() => TeamIdentityMigration.RunAsync(
                provider, OldTeam, Leader, new Dictionary<string, string>(), Path.Combine(root, "migration-backups")));
            await Assert.ThrowsAsync<ArgumentException>(() => TeamIdentityMigration.RunAsync(
                provider, OldTeam, "ws-0123456789abcdef99999999", new Dictionary<string, string>(), null));
        }
        finally
        {
            try { Directory.Delete(root, true); } catch { }
        }
    }

    [Fact]
    public async Task RunAsync_AbortsStagedRegistrationWhenMigrationFails()
    {
        var root = Path.Combine(Path.GetTempPath(), "moss-m361-identity-abort-" + Guid.NewGuid().ToString("N"));
        var workspace = Path.Combine(root, "ws");
        Directory.CreateDirectory(workspace);
        try
        {
            var provider = new TeamRegistryProvider(new DshMossTeamOptions
            {
                RegistryPath = Path.Combine(root, "teams.json"),
                BackupDirectory = Path.Combine(root, "backups"),
                StorageFileName = "teams.sqlite",
                Teams = new List<TeamRegistration>(),
            });
            await provider.StageWorkspaceTeamAsync(OldTeam, workspace);
            var oldTeam = await provider.CommitStagedWorkspaceTeamAsync(OldTeam);
            var oldDb = oldTeam.DbPathResolved ?? oldTeam.DbPath!;
            Directory.CreateDirectory(Path.GetDirectoryName(oldDb)!);
            await using (var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = oldDb, Pooling = false }.ToString()))
            {
                await db.OpenAsync();
                await ExecAsync(db, "CREATE TABLE team_meta(team_id TEXT PRIMARY KEY, incident TEXT)");
            }
            await Assert.ThrowsAnyAsync<Exception>(() => TeamIdentityMigration.RunAsync(provider, OldTeam, Leader, new Dictionary<string, string>(), null));
            Assert.False(provider.TryGetRegistration(Leader, out _));
        }
        finally
        {
            try { Directory.Delete(root, true); } catch { }
        }
    }
}
