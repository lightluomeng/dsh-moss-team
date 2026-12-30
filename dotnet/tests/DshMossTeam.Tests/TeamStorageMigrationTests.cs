using System;
using System.Collections.Generic;
using System.IO;
using System.Threading.Tasks;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamStorageMigrationTests
{
    private const string Leader = "session-11111111-2222-3333-4444-555555555555";
    private const string Member = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private const string OldTeam = "ws-0123456789abcdef01234567";

    private static async Task<SqliteConnection> OpenAsync(string path)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        await connection.OpenAsync();
        return connection;
    }

    private static async Task ExecAsync(SqliteConnection connection, string sql)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = sql;
        await cmd.ExecuteNonQueryAsync();
    }

    [Fact]
    public async Task Migration_CopiesTeamDatabaseAndRewritesGrainKeysAndTeamIds()
    {
        var root = Path.Combine(Path.GetTempPath(), "moss-m361-migration-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var source = Path.Combine(root, "source.sqlite");
        var target = Path.Combine(root, "out", "target.sqlite");
        var backups = Path.Combine(root, "backups");
        try
        {
            await using (var db = await OpenAsync(source))
            {
                await ExecAsync(db, "CREATE TABLE team_meta(team_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL)");
                await ExecAsync(db, "CREATE TABLE grain_state(state_name TEXT NOT NULL, grain_id TEXT NOT NULL, etag TEXT NOT NULL, payload BLOB NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(state_name,grain_id))");
                await ExecAsync(db, "CREATE TABLE audit_entries(id TEXT PRIMARY KEY, team_id TEXT NOT NULL)");
                await ExecAsync(db, $"INSERT INTO team_meta(team_id,incarnation) VALUES('{OldTeam}','inc1')");
                await ExecAsync(db, $"INSERT INTO audit_entries(id,team_id) VALUES('a1','{OldTeam}'),('a2','other-team')");
                var grains = new[]
                {
                    $"team/{OldTeam}",
                    $"team/{OldTeam}/board",
                    $"team/{OldTeam}/task/t1.2",
                    $"team/{OldTeam}/task/t1.2/comments",
                    $"team/{OldTeam}/member/developer-1",
                    $"team/{OldTeam}/member/developer-2",
                    $"team/{OldTeam}/custom-thing",
                    "other-grain/foo",
                    $"team/{OldTeam}/audit",
                };
                foreach (var grain in grains)
                {
                    await using var cmd = db.CreateCommand();
                    cmd.CommandText = "INSERT INTO grain_state(state_name,grain_id,etag,payload,updated_at) VALUES('state',$g,'e1',X'0102',1)";
                    cmd.Parameters.AddWithValue("$g", grain);
                    await cmd.ExecuteNonQueryAsync();
                }
            }

            var identity = new LegacyTeamIdentity(OldTeam, root, Leader, new Dictionary<string, string> { ["developer-1"] = Member });
            var result = await TeamStorageMigration.MigrateAsync(source, target, backups, identity);

            Assert.Equal(7, result.GrainRowsRewritten);
            Assert.Equal(1, result.GrainRowsUnchanged);
            Assert.Equal(1, result.UnmappedMemberRows);
            Assert.Equal(2, result.TeamRowsUpdated);
            Assert.Equal(1, result.AuditLedgerRowsReset);
            Assert.True(File.Exists(result.BackupPath));
            Assert.False(string.Equals(Path.GetFullPath(source), Path.GetFullPath(target), StringComparison.OrdinalIgnoreCase));

            await using var outDb = await OpenAsync(target);
            var keys = new List<string>();
            await using (var cmd = outDb.CreateCommand())
            {
                cmd.CommandText = "SELECT grain_id FROM grain_state ORDER BY grain_id";
                await using var reader = await cmd.ExecuteReaderAsync();
                while (await reader.ReadAsync()) keys.Add(reader.GetString(0));
            }
            Assert.Contains($"session/{Leader}", keys);
            Assert.Contains($"session/{Leader}/board", keys);
            Assert.Contains($"session/{Leader}/task/t1.2", keys);
            Assert.Contains($"session/{Leader}/task/t1.2/comments", keys);
            Assert.Contains($"session/{Leader}/member/{Member}", keys);
            Assert.Contains($"session/{Leader}/custom-thing", keys);
            Assert.Contains($"session/{Leader}/member/developer-2", keys);
            Assert.Contains("other-grain/foo", keys);
            Assert.DoesNotContain($"team/{OldTeam}/board", keys);
            Assert.DoesNotContain($"session/{Leader}/audit", keys);
            await using (var cmd = outDb.CreateCommand())
            {
                cmd.CommandText = "SELECT team_id FROM team_meta";
                Assert.Equal(Leader, (string?)await cmd.ExecuteScalarAsync());
            }
            await using (var cmd = outDb.CreateCommand())
            {
                cmd.CommandText = "SELECT team_id FROM audit_entries WHERE id='a1'";
                Assert.Equal(Leader, (string?)await cmd.ExecuteScalarAsync());
            }
            await using (var cmd = outDb.CreateCommand())
            {
                cmd.CommandText = "SELECT team_id FROM audit_entries WHERE id='a2'";
                Assert.Equal("other-team", (string?)await cmd.ExecuteScalarAsync());
            }

            await using (var srcDb = await OpenAsync(source))
            {
                await using var cmd = srcDb.CreateCommand();
                cmd.CommandText = "SELECT COUNT(*) FROM grain_state WHERE grain_id LIKE 'team/ws-%'";
                Assert.Equal(8L, (long)(await cmd.ExecuteScalarAsync())!);
            }
        }
        finally
        {
            try { Directory.Delete(root, true); } catch { }
        }
    }

    [Fact]
    public async Task Migration_RefusesToOverwriteTargetOrUseNonSessionLeader()
    {
        var root = Path.Combine(Path.GetTempPath(), "moss-m361-migration-err-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var source = Path.Combine(root, "source.sqlite");
        var target = Path.Combine(root, "target.sqlite");
        try
        {
            await using (var db = await OpenAsync(source))
            {
                await ExecAsync(db, "CREATE TABLE team_meta(team_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL)");
                await ExecAsync(db, "CREATE TABLE grain_state(state_name TEXT NOT NULL, grain_id TEXT NOT NULL, etag TEXT NOT NULL, payload BLOB NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(state_name,grain_id))");
            }
            var badIdentity = new LegacyTeamIdentity(OldTeam, root, OldTeam, new Dictionary<string, string>());
            await Assert.ThrowsAsync<ArgumentException>(() => TeamStorageMigration.MigrateAsync(source, target, null, badIdentity));
            File.WriteAllBytes(target, new byte[] { 1, 2, 3 });
            var identity = new LegacyTeamIdentity(OldTeam, root, Leader, new Dictionary<string, string>());
            await Assert.ThrowsAsync<IOException>(() => TeamStorageMigration.MigrateAsync(source, target, null, identity));
            Assert.Equal(new byte[] { 1, 2, 3 }, File.ReadAllBytes(target));
        }
        finally
        {
            try { Directory.Delete(root, true); } catch { }
        }
    }
}
