using System.Text;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamDatabaseTests
{
    private static TeamRegistration Registration(TestWorkspace ws, string teamId = "team1", string wsName = "ws")
    {
        var root = ws.Workspace(wsName);
        return TeamRegistryStore.NormalizeTeams(new[] { new TeamRegistration { TeamId = teamId, WorkspaceRoot = root } }, "dsh-moss-team.sqlite")[0];
    }

    [Fact]
    public async Task Fresh_database_has_wal_full_schema_and_only_allowed_tables()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        var options = ws.Options();
        await using var db = new TeamDatabase(reg, options);
        await db.OpenAsync();
        var diag = await db.GetDiagnosticsAsync();
        Assert.Equal(1, diag.SchemaVersion);
        Assert.Equal("wal", diag.JournalMode.ToLowerInvariant());
        Assert.Equal(2, diag.Synchronous);
        Assert.Equal(options.BusyTimeoutMs, diag.BusyTimeoutMs);
        Assert.Equal(1, diag.ForeignKeys);
        Assert.Equal("running", diag.LastShutdown);
        Assert.Equal(2, diag.ReadPoolCapacity);
        Assert.NotEmpty(diag.Incarnation);
        await using var conn = new SqliteConnection($"Data Source={db.DbPath};Mode=ReadOnly;Pooling=False");
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name";
        var names = new List<string>();
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync()) names.Add(reader.GetString(0));
        Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, names);
    }

    [Fact]
    public async Task Etag_cas_insert_update_conflict_and_clear_semantics()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        var options = ws.Options();
        await using var db = new TeamDatabase(reg, options);
        await db.OpenAsync();
        Assert.Null(await db.ReadRawAsync("team", "team/t1"));
        var etag1 = await db.WriteRawAsync("team", "team/t1", Encoding.UTF8.GetBytes("one"), null);
        Assert.False(string.IsNullOrWhiteSpace(etag1));
        var row1 = await db.ReadRawAsync("team", "team/t1");
        Assert.NotNull(row1);
        Assert.Equal(etag1, row1!.Etag);
        Assert.Equal("one", Encoding.UTF8.GetString(row1.Payload));
        var conflictInsert = await Assert.ThrowsAsync<EtagConflictException>(() => db.WriteRawAsync("team", "team/t1", Encoding.UTF8.GetBytes("dup"), null));
        Assert.Equal(etag1, conflictInsert.Actual);
        var conflictUpdate = await Assert.ThrowsAsync<EtagConflictException>(() => db.WriteRawAsync("team", "team/t1", Encoding.UTF8.GetBytes("stale"), "wrong"));
        Assert.Equal("wrong", conflictUpdate.Expected);
        Assert.Equal(etag1, conflictUpdate.Actual);
        var etag2 = await db.WriteRawAsync("team", "team/t1", Encoding.UTF8.GetBytes("two"), etag1);
        Assert.NotEqual(etag1, etag2);
        Assert.Equal("two", Encoding.UTF8.GetString((await db.ReadRawAsync("team", "team/t1"))!.Payload));
        await Assert.ThrowsAsync<EtagConflictException>(() => db.ClearRawAsync("team", "team/t1", "wrong"));
        await Assert.ThrowsAsync<EtagConflictException>(() => db.ClearRawAsync("team", "team/t1", null));
        await db.ClearRawAsync("team", "team/t1", etag2);
        Assert.Null(await db.ReadRawAsync("team", "team/t1"));
        await db.ClearRawAsync("team", "team/t1", etag2);
        await Assert.ThrowsAnyAsync<ArgumentException>(() => db.WriteRawAsync("", "team/t1", new byte[] { 1 }, null));
    }

    [Fact]
    public async Task Concurrent_competing_cas_writes_yield_exactly_one_winner_and_distinct_rows_all_succeed()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        var options = ws.Options();
        await using var db = new TeamDatabase(reg, options);
        await db.OpenAsync();
        var baseEtag = await db.WriteRawAsync("board", "team/t1/board", new byte[] { 0 }, null);
        var tasks = Enumerable.Range(0, 16).Select(i => Task.Run(async () =>
        {
            try { await db.WriteRawAsync("board", "team/t1/board", new[] { (byte)(i + 1) }, baseEtag); return true; }
            catch (EtagConflictException) { return false; }
        })).ToList();
        var results = await Task.WhenAll(tasks);
        Assert.Equal(1, results.Count(x => x));
        Assert.Equal(15, results.Count(x => !x));
        var final = await db.ReadRawAsync("board", "team/t1/board");
        Assert.NotNull(final);
        Assert.NotEqual(baseEtag, final!.Etag);

        var distinct = Enumerable.Range(0, 20).Select(i => db.WriteRawAsync("task", $"team/t1/task/m{i}", new[] { (byte)i, (byte)(i + 1) }, null)).ToList();
        var etags = await Task.WhenAll(distinct);
        Assert.Equal(20, etags.Distinct().Count());
        var parallelReads = await Task.WhenAll(Enumerable.Range(0, 20).Select(i => db.ReadRawAsync("task", $"team/t1/task/m{i}")));
        Assert.All(parallelReads, r => Assert.NotNull(r));
        Assert.Equal(21, await db.CountGrainRowsAsync());
    }

    [Fact]
    public async Task Two_database_instances_share_cas_and_second_sees_committed_rows()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        var options = ws.Options();
        await using var db1 = new TeamDatabase(reg, options);
        await db1.OpenAsync();
        var etag = await db1.WriteRawAsync("team", "team/t1", Encoding.UTF8.GetBytes("v1"), null);
        await using var db2 = new TeamDatabase(reg, options);
        await db2.OpenAsync();
        Assert.Equal(etag, (await db2.ReadRawAsync("team", "team/t1"))!.Etag);
        var race = await Task.WhenAll(
            TryWrite(db1, etag, "A"),
            TryWrite(db2, etag, "B"));
        Assert.Equal(1, race.Count(x => x));
        var final = await db1.ReadRawAsync("team", "team/t1");
        var final2 = await db2.ReadRawAsync("team", "team/t1");
        Assert.NotNull(final);
        Assert.NotNull(final2);
        Assert.Equal(final!.Etag, final2!.Etag);
        Assert.NotEqual(etag, final.Etag);
        static async Task<bool> TryWrite(TeamDatabase db, string expected, string text)
        {
            try { await db.WriteRawAsync("team", "team/t1", Encoding.UTF8.GetBytes(text), expected); return true; }
            catch (EtagConflictException) { return false; }
        }
    }

    [Fact]
    public async Task Busy_lock_times_out_as_storage_error_and_recovers_after_release()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        var options = ws.Options(configure: o => o.BusyTimeoutMs = 60);
        await using var db = new TeamDatabase(reg, options);
        await db.OpenAsync();
        await using var blocker = new SqliteConnection($"Data Source={db.DbPath};Mode=ReadWriteCreate;Pooling=False;Default Timeout=5");
        await blocker.OpenAsync();
        await using var begin = blocker.CreateCommand();
        begin.CommandText = "BEGIN IMMEDIATE";
        await begin.ExecuteNonQueryAsync();
        await blocker.CreateCommand().Also(c => c.CommandText = "UPDATE team_meta SET updated_at=updated_at").ExecuteNonQueryAsync();
        var ex = await Assert.ThrowsAsync<TeamStorageException>(() => db.WriteRawAsync("team", "team/t1", new byte[] { 1 }, null));
        Assert.Equal("sqlite-busy", ex.Code);
        Assert.Equal(0, await db.CountGrainRowsAsync());
        await using (var rollback = blocker.CreateCommand()) { rollback.CommandText = "ROLLBACK"; await rollback.ExecuteNonQueryAsync(); }
        var etag = await db.WriteRawAsync("team", "team/t1", new byte[] { 1 }, null);
        Assert.False(string.IsNullOrEmpty(etag));
    }

    [Fact]
    public async Task Readonly_open_allows_reads_but_rejects_writes_with_sqlite_readonly()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        await using (var writer = new TeamDatabase(reg, ws.Options()))
        {
            await writer.OpenAsync();
            await writer.WriteRawAsync("team", "team/t1", new byte[] { 7 }, null);
            await writer.ShutdownGracefullyAsync();
        }
        var readOnlyOptions = ws.Options(configure: o => o.ReadOnlyForTests = true);
        await using var ro = new TeamDatabase(reg, readOnlyOptions);
        await ro.OpenAsync();
        var row = await ro.ReadRawAsync("team", "team/t1");
        Assert.NotNull(row);
        Assert.Equal((byte)7, row!.Payload[0]);
        var ex = await Assert.ThrowsAsync<TeamStorageException>(() => ro.WriteRawAsync("team", "team/t1", new byte[] { 8 }, row.Etag));
        Assert.Equal("sqlite-readonly", ex.Code);
        var shutdown = await ro.ShutdownGracefullyAsync();
        Assert.True(shutdown.Ok);
        Assert.Null(shutdown.Error);
        await using var check = new SqliteConnection($"Data Source={ro.DbPath};Mode=ReadOnly;Pooling=False");
        await check.OpenAsync();
        await using var meta = check.CreateCommand();
        meta.CommandText = "SELECT last_shutdown FROM team_meta LIMIT 1";
        Assert.Equal("clean", Convert.ToString(await meta.ExecuteScalarAsync()));
    }

    [Fact]
    public async Task Disk_full_injection_fails_without_updating_etag_or_payload_and_reopen_recovers()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        var options = ws.Options(configure: o => o.SqliteMaxPageCount = 60);
        await using (var db = new TeamDatabase(reg, options))
        {
            await db.OpenAsync();
            var etag = await db.WriteRawAsync("team", "team/t1", new byte[] { 1, 2, 3 }, null);
            var ex = await Assert.ThrowsAsync<TeamStorageException>(() => db.WriteRawAsync("team", "team/t1", new byte[1024 * 1024], etag));
            Assert.Equal("sqlite-full", ex.Code);
            var row = await db.ReadRawAsync("team", "team/t1");
            Assert.Equal(etag, row!.Etag);
            Assert.Equal(new byte[] { 1, 2, 3 }, row.Payload);
        }
        await using var reopened = new TeamDatabase(reg, ws.Options(configure: o => o.SqliteMaxPageCount = 100000));
        await reopened.OpenAsync();
        var row2 = await reopened.ReadRawAsync("team", "team/t1");
        Assert.NotNull(row2);
        Assert.Equal(new byte[] { 1, 2, 3 }, row2!.Payload);
    }

    [Fact]
    public async Task Corrupted_database_file_fails_open_instead_of_becoming_empty()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        await using (var db = new TeamDatabase(reg, ws.Options()))
        {
            await db.OpenAsync();
            await db.WriteRawAsync("team", "team/t1", new byte[] { 1 }, null);
        }
        await File.WriteAllBytesAsync(reg.DbPathResolved!, Encoding.ASCII.GetBytes("this is not a sqlite database file at all"));
        await using var broken = new TeamDatabase(reg, ws.Options());
        var ex = await Record.ExceptionAsync(() => broken.OpenAsync());
        Assert.NotNull(ex);
        Assert.True(ex is TeamStorageException || ex is SchemaUpgradeException, ex.GetType().FullName);
    }

    [Fact]
    public async Task Schema_migration_backs_up_existing_database_and_reports_upgrade_state()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        Directory.CreateDirectory(Path.GetDirectoryName(reg.DbPathResolved!)!);
        await using (var raw = new SqliteConnection($"Data Source={reg.DbPathResolved};Mode=ReadWriteCreate;Pooling=False"))
        {
            await raw.OpenAsync();
            await using var cmd = raw.CreateCommand();
            cmd.CommandText = "CREATE TABLE legacy_marker(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO legacy_marker VALUES (1,'before-migration');";
            await cmd.ExecuteNonQueryAsync();
        }
        var events = new List<bool>();
        var options = ws.Options();
        await using var db = new TeamDatabase(reg, options) { SchemaUpgradeChanged = active => { lock (events) events.Add(active); } };
        await db.OpenAsync();
        Assert.Contains(true, events);
        Assert.False(events[^1]);
        var backups = Directory.GetFiles(Path.Combine(options.BackupDirectory!, "team1"), "*.sqlite");
        Assert.Single(backups);
        await using (var backup = new SqliteConnection($"Data Source={backups[0]};Mode=ReadOnly;Pooling=False"))
        {
            await backup.OpenAsync();
            await using var cmd = backup.CreateCommand();
            cmd.CommandText = "SELECT note FROM legacy_marker";
            Assert.Equal("before-migration", Convert.ToString(await cmd.ExecuteScalarAsync()));
        }
        Assert.Equal(1, (await db.GetDiagnosticsAsync()).SchemaVersion);
        await db.WriteRawAsync("team", "team/t1", new byte[] { 5 }, null);
    }

    [Fact]
    public async Task Graceful_shutdown_checkpoints_marks_clean_and_persists_across_restart()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        var options = ws.Options();
        string etag;
        await using (var db = new TeamDatabase(reg, options))
        {
            await db.OpenAsync();
            etag = await db.WriteRawAsync("team", "team/t1", Encoding.UTF8.GetBytes("persist"), null);
            var (ok, error) = await db.ShutdownGracefullyAsync();
            Assert.True(ok, error);
        }
        var walPath = reg.DbPathResolved + "-wal";
        Assert.True(!File.Exists(walPath) || new FileInfo(walPath).Length == 0);
        await using (var raw = new SqliteConnection($"Data Source={reg.DbPathResolved};Mode=ReadOnly;Pooling=False"))
        {
            await raw.OpenAsync();
            await using var cmd = raw.CreateCommand();
            cmd.CommandText = "SELECT last_shutdown FROM team_meta LIMIT 1";
            Assert.Equal("clean", Convert.ToString(await cmd.ExecuteScalarAsync()));
        }
        await using (var db2 = new TeamDatabase(reg, options))
        {
            await db2.OpenAsync();
            var row = await db2.ReadRawAsync("team", "team/t1");
            Assert.NotNull(row);
            Assert.Equal(etag, row!.Etag);
            Assert.Equal("persist", Encoding.UTF8.GetString(row.Payload));
            await Assert.ThrowsAsync<EtagConflictException>(() => db2.WriteRawAsync("team", "team/t1", new byte[] { 9 }, "old"));
            await db2.WriteRawAsync("team", "team/t1", Encoding.UTF8.GetBytes("persist2"), etag);
        }
    }

    [Fact]
    public async Task Committed_writes_in_wal_are_visible_to_second_instance_and_survive_copy_recovery()
    {
        using var ws = new TestWorkspace();
        var reg = Registration(ws);
        var options = ws.Options();
        await using var db = new TeamDatabase(reg, options);
        await db.OpenAsync();
        var etag = await db.WriteRawAsync("team", "team/t1", Encoding.UTF8.GetBytes("wal-data"), null);
        Assert.True(File.Exists(reg.DbPathResolved + "-wal"));
        await using (var peer = new TeamDatabase(reg, options))
        {
            await peer.OpenAsync();
            var row = await peer.ReadRawAsync("team", "team/t1");
            Assert.NotNull(row);
            Assert.Equal(etag, row!.Etag);
            Assert.Equal("wal-data", Encoding.UTF8.GetString(row.Payload));
        }
        var recoveryRoot = ws.Workspace("recovered");
        var recoveryDb = Path.Combine(recoveryRoot, ".moss-team", "dsh-moss-team.sqlite");
        Directory.CreateDirectory(Path.GetDirectoryName(recoveryDb)!);
        foreach (var suffix in new[] { "", "-wal", "-shm" })
            if (File.Exists(reg.DbPathResolved + suffix)) File.Copy(reg.DbPathResolved + suffix, recoveryDb + suffix, overwrite: true);
        var copied = new TeamRegistration { TeamId = "team1", WorkspaceRoot = recoveryRoot, DbPath = recoveryDb, DbPathResolved = recoveryDb };
        await using var recovered = new TeamDatabase(copied, ws.Options());
        await recovered.OpenAsync();
        var recoveredRow = await recovered.ReadRawAsync("team", "team/t1");
        Assert.NotNull(recoveredRow);
        Assert.Equal("wal-data", Encoding.UTF8.GetString(recoveredRow!.Payload));
        var newEtag = await recovered.WriteRawAsync("team", "team/t1", Encoding.UTF8.GetBytes("recovered-write"), recoveredRow.Etag);
        Assert.NotEqual(recoveredRow.Etag, newEtag);
    }

    [Fact]
    public async Task Two_teams_use_independent_databases_and_rows()
    {
        using var ws = new TestWorkspace();
        var regA = Registration(ws, "alpha", "ws-alpha");
        var regB = Registration(ws, "beta", "ws-beta");
        await using var dbA = new TeamDatabase(regA, ws.Options());
        await using var dbB = new TeamDatabase(regB, ws.Options());
        await dbA.OpenAsync(); await dbB.OpenAsync();
        await dbA.WriteRawAsync("team", "team/alpha", Encoding.UTF8.GetBytes("A"), null);
        await dbB.WriteRawAsync("team", "team/alpha", Encoding.UTF8.GetBytes("B"), null);
        Assert.Equal("A", Encoding.UTF8.GetString((await dbA.ReadRawAsync("team", "team/alpha"))!.Payload));
        Assert.Equal("B", Encoding.UTF8.GetString((await dbB.ReadRawAsync("team", "team/alpha"))!.Payload));
        Assert.NotEqual(dbA.DbPath, dbB.DbPath);
        await dbA.ShutdownGracefullyAsync(); await dbB.ShutdownGracefullyAsync();
    }
}

internal static class SqliteCommandTestExtensions
{
    public static T Also<T>(this T value, Action<T> action) { action(value); return value; }
}
