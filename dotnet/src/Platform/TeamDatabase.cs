using System.Collections.Concurrent;
using System.Diagnostics;
using Microsoft.Data.Sqlite;

namespace DshMossTeam.Platform;

public sealed record StoredGrainRow(string Etag, byte[] Payload, long UpdatedAt);

public sealed class TeamDatabaseDiagnostics
{
    public string TeamId { get; init; } = "";
    public string DbPath { get; init; } = "";
    public int SchemaVersion { get; init; }
    public long GrainRows { get; init; }
    public string JournalMode { get; init; } = "";
    public int Synchronous { get; init; }
    public int BusyTimeoutMs { get; init; }
    public int ForeignKeys { get; init; }
    public long WalSizeBytes { get; init; }
    public long DbSizeBytes { get; init; }
    public string Incarnation { get; init; } = "";
    public string LastShutdown { get; init; } = "";
    public int ReadPoolCapacity { get; init; }
}

public sealed class TeamDatabase : IAsyncDisposable
{
    public const int CurrentSchemaVersion = 1;
    public const string SchemaV1Name = "initial-platform-schema";

    private readonly DshMossTeamOptions _options;
    private readonly TeamRegistration _registration;
    private readonly SemaphoreSlim _writeGate = new(1, 1);
    private readonly SemaphoreSlim _readSlots;
    private readonly ConcurrentBag<SqliteConnection> _readBag = new();
    private readonly List<SqliteConnection> _readConnections = new();
    private readonly object _readListLock = new();
    private SqliteConnection? _writer;
    private string _connectionString = "";
    private bool _opened;
    private bool _closed;
    private bool _upgrading;
    public string TeamId => _registration.TeamId;
    public string DbPath { get; }
    public string BackupDirectory { get; }
    public Action<bool>? SchemaUpgradeChanged { get; set; }
    public bool SchemaUpgradeInProgress => _upgrading;

    public TeamDatabase(TeamRegistration registration, DshMossTeamOptions options)
    {
        _registration = registration;
        _options = options;
        DbPath = registration.DbPathResolved ?? registration.DbPath ?? throw new TeamRegistryException("invalid-db-path", "缺少 dbPath");
        BackupDirectory = string.IsNullOrWhiteSpace(options.BackupDirectory)
            ? Path.Combine(TeamPathPolicy.DefaultBackupDirectory(), registration.TeamId)
            : Path.Combine(TeamPathPolicy.NormalizePath(options.BackupDirectory!), registration.TeamId);
        _readSlots = new SemaphoreSlim(Math.Max(1, options.MaxReadConnectionsPerTeam), Math.Max(1, options.MaxReadConnectionsPerTeam));
    }

    public async Task OpenAsync(CancellationToken ct = default)
    {
        if (_opened) return;
        if (_closed) throw new ObjectDisposedException(nameof(TeamDatabase));
        Directory.CreateDirectory(Path.GetDirectoryName(DbPath)!);
        var builder = new SqliteConnectionStringBuilder
        {
            DataSource = DbPath,
            Mode = _options.ReadOnlyForTests ? SqliteOpenMode.ReadOnly : SqliteOpenMode.ReadWriteCreate,
            Cache = SqliteCacheMode.Private,
            Pooling = false,
            ForeignKeys = true,
            DefaultTimeout = Math.Max(1, (int)Math.Ceiling(Math.Max(_options.BusyTimeoutMs, 1) / 1000.0)),
        };
        _connectionString = builder.ToString();
        _writer = new SqliteConnection(_connectionString);
        try
        {
            await _writer.OpenAsync(ct).ConfigureAwait(false);
            if (!_options.ReadOnlyForTests)
            {
                await ExecutePragmaAsync(_writer, $"PRAGMA busy_timeout={Math.Max(1, _options.BusyTimeoutMs)}", ct).ConfigureAwait(false);
                await ExecutePragmaAsync(_writer, "PRAGMA journal_mode=WAL", ct).ConfigureAwait(false);
                await ExecutePragmaAsync(_writer, "PRAGMA synchronous=FULL", ct).ConfigureAwait(false);
                await ExecutePragmaAsync(_writer, "PRAGMA foreign_keys=ON", ct).ConfigureAwait(false);
                await ExecutePragmaAsync(_writer, $"PRAGMA journal_size_limit={_options.WalSizeLimitBytes}", ct).ConfigureAwait(false);
                await ExecutePragmaAsync(_writer, $"PRAGMA cache_size={_options.CacheSizePages}", ct).ConfigureAwait(false);
                if (_options.SqliteMaxPageCount is > 0) await ExecutePragmaAsync(_writer, $"PRAGMA max_page_count={_options.SqliteMaxPageCount.Value}", ct).ConfigureAwait(false);
                await EnsureSchemaAsync(ct).ConfigureAwait(false);
                await UpdateMetaRunningAsync(ct).ConfigureAwait(false);
            }
            else
            {
                await ExecutePragmaAsync(_writer, "PRAGMA query_only=ON", ct).ConfigureAwait(false);
                await ValidateExistingSchemaAsync(ct).ConfigureAwait(false);
            }
            _opened = true;
        }
        catch (SqliteException ex)
        {
            SafeDisposeWriter();
            throw MapSqliteException(ex, "open");
        }
        catch
        {
            SafeDisposeWriter();
            throw;
        }
    }

    private static async Task ExecutePragmaAsync(SqliteConnection conn, string sql, CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static async Task<string> ScalarStringAsync(SqliteConnection conn, string sql, CancellationToken ct, SqliteTransaction? tx = null)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        var value = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
        return value?.ToString() ?? "";
    }

    private async Task<long> ExistingSchemaVersionAsync(SqliteConnection conn, CancellationToken ct)
    {
        var has = await ScalarStringAsync(conn, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='schema_migrations'", ct).ConfigureAwait(false);
        if (long.TryParse(has, out var count) && count == 0) return 0;
        var version = await ScalarStringAsync(conn, "SELECT COALESCE(MAX(version),0) FROM schema_migrations", ct).ConfigureAwait(false);
        return long.TryParse(version, out var v) ? v : 0;
    }

    private async Task<long> ExistingTableCountAsync(CancellationToken ct)
    {
        var value = await ScalarStringAsync(_writer!, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'", ct).ConfigureAwait(false);
        return long.TryParse(value, out var n) ? n : 0;
    }

    private async Task EnsureSchemaAsync(CancellationToken ct)
    {
        var current = await ExistingSchemaVersionAsync(_writer!, ct).ConfigureAwait(false);
        if (current > CurrentSchemaVersion) throw new SchemaUpgradeException($"数据库 schema 版本 {current} 高于服务支持的版本 {CurrentSchemaVersion}");
        if (current == CurrentSchemaVersion)
        {
            await ValidateTeamMetaAsync(ct).ConfigureAwait(false);
            return;
        }
        var hadTables = (await ExistingTableCountAsync(ct).ConfigureAwait(false)) > 0;
        _upgrading = true;
        if (hadTables) SchemaUpgradeChanged?.Invoke(true);
        string? backupPath = null;
        try
        {
            if (hadTables) backupPath = await BackupBeforeMigrationAsync(current, ct).ConfigureAwait(false);
            using var tx = _writer!.BeginTransaction();
            await MigrateToVersionAsync(_writer!, tx, CurrentSchemaVersion, ct).ConfigureAwait(false);
            tx.Commit();
        }
        catch (Exception ex) when (ex is not SchemaUpgradeException && ex is not TeamRegistryException)
        {
            if (backupPath is not null) TryRestoreBackup(backupPath);
            throw new SchemaUpgradeException("数据库 schema 升级失败", ex);
        }
        finally
        {
            _upgrading = false;
            if (hadTables) SchemaUpgradeChanged?.Invoke(false);
        }
        await ValidateTeamMetaAsync(ct).ConfigureAwait(false);
    }

    private async Task<string> BackupBeforeMigrationAsync(long fromVersion, CancellationToken ct)
    {
        Directory.CreateDirectory(BackupDirectory);
        var stamp = DateTime.UtcNow.ToString("yyyyMMddHHmmssfff");
        var path = Path.Combine(BackupDirectory, $"dsh-moss-team-{TeamId}-v{fromVersion}-{stamp}.sqlite");
        var destCs = new SqliteConnectionStringBuilder { DataSource = path, Mode = SqliteOpenMode.ReadWriteCreate, Pooling = false }.ToString();
        await using (var dest = new SqliteConnection(destCs))
        {
            await dest.OpenAsync(ct).ConfigureAwait(false);
            _writer!.BackupDatabase(dest);
        }
        if (!File.Exists(path)) throw new SchemaUpgradeException("迁移前备份未生成");
        return path;
    }

    private void TryRestoreBackup(string backupPath)
    {
        try
        {
            SafeDisposeWriter();
            foreach (var suffix in new[] { "", "-wal", "-shm" }) { try { if (File.Exists(DbPath + suffix)) File.Delete(DbPath + suffix); } catch { } }
            if (File.Exists(backupPath)) File.Copy(backupPath, DbPath, overwrite: true);
        }
        catch { /* original exception remains authoritative */ }
    }

    private async Task MigrateToVersionAsync(SqliteConnection conn, SqliteTransaction tx, int targetVersion, CancellationToken ct)
    {
        if (targetVersion >= 1)
        {
            var statements = new[]
            {
                "CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)",
                "CREATE TABLE IF NOT EXISTS team_meta(team_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, schema_version INTEGER NOT NULL, feed_seq_floor INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_shutdown TEXT NOT NULL DEFAULT 'running')",
                "CREATE TABLE IF NOT EXISTS grain_state(state_name TEXT NOT NULL, grain_id TEXT NOT NULL, etag TEXT NOT NULL, payload BLOB NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(state_name,grain_id))",
            };
            foreach (var sql in statements)
            {
                await using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = sql;
                await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            }
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            await using (var cmd = conn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandText = "INSERT OR IGNORE INTO schema_migrations(version,name,applied_at) VALUES(1,$name,$now)";
                cmd.Parameters.AddWithValue("$name", SchemaV1Name);
                cmd.Parameters.AddWithValue("$now", now);
                await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            }
            var existingTeam = await ScalarStringAsync(conn, "SELECT team_id FROM team_meta LIMIT 1", ct, tx).ConfigureAwait(false);
            if (!string.IsNullOrEmpty(existingTeam))
            {
                if (!string.Equals(existingTeam, TeamId, StringComparison.OrdinalIgnoreCase)) throw new TeamRegistryException("db-team-mismatch", "数据库 team_meta 与注册 Team 不一致");
                await using var update = conn.CreateCommand();
                update.Transaction = tx;
                update.CommandText = "UPDATE team_meta SET schema_version=$v, updated_at=$now WHERE team_id=$t";
                update.Parameters.AddWithValue("$v", targetVersion);
                update.Parameters.AddWithValue("$now", now);
                update.Parameters.AddWithValue("$t", TeamId);
                await update.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            }
            else
            {
                await using var insert = conn.CreateCommand();
                insert.Transaction = tx;
                insert.CommandText = "INSERT INTO team_meta(team_id,incarnation,schema_version,feed_seq_floor,created_at,updated_at,last_shutdown) VALUES($t,$inc,$v,0,$now,$now,'running')";
                insert.Parameters.AddWithValue("$t", TeamId);
                insert.Parameters.AddWithValue("$inc", Guid.NewGuid().ToString("N"));
                insert.Parameters.AddWithValue("$v", targetVersion);
                insert.Parameters.AddWithValue("$now", now);
                await insert.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            }
        }
    }

    private async Task ValidateExistingSchemaAsync(CancellationToken ct)
    {
        var version = await ExistingSchemaVersionAsync(_writer!, ct).ConfigureAwait(false);
        if (version != CurrentSchemaVersion) throw new SchemaUpgradeException($"数据库 schema 版本 {version} 不可用（需要 {CurrentSchemaVersion}）");
        await ValidateTeamMetaAsync(ct).ConfigureAwait(false);
    }

    private async Task ValidateTeamMetaAsync(CancellationToken ct)
    {
        var rowTeam = await ScalarStringAsync(_writer!, "SELECT team_id FROM team_meta LIMIT 1", ct).ConfigureAwait(false);
        if (string.IsNullOrEmpty(rowTeam)) throw new TeamRegistryException("db-team-missing", "数据库缺少 team_meta 绑定");
        if (!string.Equals(rowTeam, TeamId, StringComparison.OrdinalIgnoreCase)) throw new TeamRegistryException("db-team-mismatch", "数据库 team_meta.team_id 与注册 Team 不一致");
        var schema = await ScalarStringAsync(_writer!, "SELECT schema_version FROM team_meta LIMIT 1", ct).ConfigureAwait(false);
        if (!int.TryParse(schema, out var version) || version != CurrentSchemaVersion) throw new SchemaUpgradeException("team_meta.schema_version 与当前 schema 不一致");
    }

    private async Task UpdateMetaRunningAsync(CancellationToken ct)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        await using var cmd = _writer!.CreateCommand();
        cmd.CommandText = "UPDATE team_meta SET last_shutdown='running', updated_at=$now WHERE team_id=$t";
        cmd.Parameters.AddWithValue("$now", now);
        cmd.Parameters.AddWithValue("$t", TeamId);
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private async Task<SqliteConnection> AcquireReadConnectionAsync(CancellationToken ct)
    {
        if (!_opened || _closed) throw new TeamStorageException("db-not-open", "数据库尚未打开或已关闭");
        await _readSlots.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_closed || !_opened)
            {
                throw new TeamStorageException("db-not-open", "数据库尚未打开或已关闭");
            }
            if (_readBag.TryTake(out var reused)) return reused;
            var builder = new SqliteConnectionStringBuilder
            {
                DataSource = DbPath,
                Mode = _options.ReadOnlyForTests ? SqliteOpenMode.ReadOnly : SqliteOpenMode.ReadWrite,
                Cache = SqliteCacheMode.Private,
                Pooling = false,
                ForeignKeys = true,
                DefaultTimeout = Math.Max(1, (int)Math.Ceiling(Math.Max(_options.BusyTimeoutMs, 1) / 1000.0)),
            };
            var conn = new SqliteConnection(builder.ToString());
            await conn.OpenAsync(ct).ConfigureAwait(false);
            await ExecutePragmaAsync(conn, $"PRAGMA busy_timeout={Math.Max(1, _options.BusyTimeoutMs)}", ct).ConfigureAwait(false);
            await ExecutePragmaAsync(conn, "PRAGMA query_only=ON", ct).ConfigureAwait(false);
            await ExecutePragmaAsync(conn, "PRAGMA cache_size=" + _options.CacheSizePages, ct).ConfigureAwait(false);
            lock (_readListLock) _readConnections.Add(conn);
            return conn;
        }
        catch (SqliteException ex) { _readSlots.Release(); throw MapSqliteException(ex, "read-open"); }
        catch { _readSlots.Release(); throw; }
    }

    private void ReleaseReadConnection(SqliteConnection conn)
    {
        if (conn is null) return;
        if (_closed) { try { conn.Dispose(); } catch { } _readSlots.Release(); return; }
        _readBag.Add(conn);
        _readSlots.Release();
    }

    private async Task<T> WithReadAsync<T>(Func<SqliteConnection, Task<T>> action, CancellationToken ct)
    {
        var sink = _options.DebugSink?.Enabled == true ? _options.DebugSink : null;
        var started = sink is not null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        var conn = await AcquireReadConnectionAsync(ct).ConfigureAwait(false);
        try
        {
            var result = await action(conn).ConfigureAwait(false);
            if (sink is not null) sink.Record("sqlite", "read", "ok", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds);
            return result;
        }
        catch (SqliteException ex)
        {
            if (sink is not null) sink.Record("sqlite", "read", ex.SqliteErrorCode is 5 or 6 ? "busy" : "error", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1);
            throw MapSqliteException(ex, "read");
        }
        finally { ReleaseReadConnection(conn); }
    }

    public Task<StoredGrainRow?> ReadRawAsync(string stateName, string grainId, CancellationToken ct = default)
    {
        ValidateStateKey(stateName, grainId);
        return WithReadAsync(async conn =>
        {
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT etag,payload,updated_at FROM grain_state WHERE state_name=$s AND grain_id=$g";
            cmd.Parameters.AddWithValue("$s", stateName);
            cmd.Parameters.AddWithValue("$g", grainId);
            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (!await reader.ReadAsync(ct).ConfigureAwait(false)) return null;
            var etag = reader.GetString(0);
            var payload = (byte[])reader.GetValue(1);
            var updated = reader.GetInt64(2);
            return new StoredGrainRow(etag, payload, updated);
        }, ct);
    }

    public async Task<string> WriteRawAsync(string stateName, string grainId, byte[] payload, string? expectedEtag, CancellationToken ct = default)
    {
        ValidateStateKey(stateName, grainId);
        ArgumentNullException.ThrowIfNull(payload);
        var sink = _options.DebugSink?.Enabled == true ? _options.DebugSink : null;
        var started = sink is not null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        await _writeGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureUsableWriter();
            var newEtag = Guid.NewGuid().ToString("N");
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            bool insertMode = string.IsNullOrEmpty(expectedEtag);
            await using var cmd = _writer!.CreateCommand();
            if (insertMode)
            {
                cmd.CommandText = "INSERT INTO grain_state(state_name,grain_id,etag,payload,updated_at) VALUES($s,$g,$e,$p,$now) ON CONFLICT(state_name,grain_id) DO NOTHING";
            }
            else
            {
                cmd.CommandText = "UPDATE grain_state SET etag=$e,payload=$p,updated_at=$now WHERE state_name=$s AND grain_id=$g AND etag=$expected";
                cmd.Parameters.AddWithValue("$expected", expectedEtag!);
            }
            cmd.Parameters.AddWithValue("$s", stateName);
            cmd.Parameters.AddWithValue("$g", grainId);
            cmd.Parameters.AddWithValue("$e", newEtag);
            cmd.Parameters.AddWithValue("$p", payload);
            cmd.Parameters.AddWithValue("$now", now);
            int changed;
            try { changed = await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false); }
            catch (SqliteException ex)
            {
                if (sink is not null) sink.Record("sqlite", "write", ex.SqliteErrorCode is 5 or 6 ? "busy" : "error", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1, bytes: payload.Length);
                throw MapSqliteException(ex, "write");
            }
            if (changed == 0)
            {
                var actual = await ReadEtagOnWriterAsync(stateName, grainId, ct).ConfigureAwait(false);
                if (sink is not null) sink.Record("sqlite", "write", "etag-conflict", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1, bytes: payload.Length);
                throw new EtagConflictException(expectedEtag, actual);
            }
            if (sink is not null) sink.Record("sqlite", "write", "ok", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, bytes: payload.Length);
            return newEtag;
        }
        finally { _writeGate.Release(); }
    }

    private async Task<string?> ReadEtagOnWriterAsync(string stateName, string grainId, CancellationToken ct)
    {
        await using var cmd = _writer!.CreateCommand();
        cmd.CommandText = "SELECT etag FROM grain_state WHERE state_name=$s AND grain_id=$g";
        cmd.Parameters.AddWithValue("$s", stateName);
        cmd.Parameters.AddWithValue("$g", grainId);
        var value = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
        return value is null or DBNull ? null : value.ToString();
    }

    public async Task ClearRawAsync(string stateName, string grainId, string? expectedEtag, CancellationToken ct = default)
    {
        ValidateStateKey(stateName, grainId);
        var sink = _options.DebugSink?.Enabled == true ? _options.DebugSink : null;
        var started = sink is not null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        await _writeGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureUsableWriter();
            string? actual;
            try { actual = await ReadEtagOnWriterAsync(stateName, grainId, ct).ConfigureAwait(false); }
            catch (SqliteException ex) { throw MapSqliteException(ex, "clear-read"); }
            if (actual is null) return;
            if (string.IsNullOrEmpty(expectedEtag) || !string.Equals(expectedEtag, actual, StringComparison.Ordinal)) throw new EtagConflictException(expectedEtag, actual);
            await using var cmd = _writer!.CreateCommand();
            cmd.CommandText = "DELETE FROM grain_state WHERE state_name=$s AND grain_id=$g AND etag=$expected";
            cmd.Parameters.AddWithValue("$s", stateName);
            cmd.Parameters.AddWithValue("$g", grainId);
            cmd.Parameters.AddWithValue("$expected", expectedEtag!);
            int changed;
            try { changed = await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false); }
            catch (SqliteException ex) { throw MapSqliteException(ex, "clear"); }
            if (changed == 0)
            {
                if (sink is not null) sink.Record("sqlite", "clear", "etag-conflict", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1);
                throw new EtagConflictException(expectedEtag, await ReadEtagOnWriterAsync(stateName, grainId, ct).ConfigureAwait(false));
            }
            if (sink is not null) sink.Record("sqlite", "clear", "ok", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds);
        }
        catch (SqliteException ex)
        {
            if (sink is not null) sink.Record("sqlite", "clear", ex.SqliteErrorCode is 5 or 6 ? "busy" : "error", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1);
            throw;
        }
        finally { _writeGate.Release(); }
    }

    public async Task<long> CountGrainRowsAsync(CancellationToken ct = default)
    {
        return await WithReadAsync(async conn =>
        {
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT COUNT(*) FROM grain_state";
            var value = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
            return Convert.ToInt64(value ?? 0L);
        }, ct).ConfigureAwait(false);
    }

    public async Task<TeamDatabaseDiagnostics> GetDiagnosticsAsync(CancellationToken ct = default)
    {
        if (_writer is null) throw new TeamStorageException("db-not-open", "数据库尚未打开");
        var diag = await WithReadAsync(async conn =>
        {
            async Task<string> Scalar(string sql)
            {
                await using var cmd = conn.CreateCommand();
                cmd.CommandText = sql;
                var v = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
                return v?.ToString() ?? "";
            }
            var version = await Scalar("SELECT COALESCE(MAX(version),0) FROM schema_migrations").ConfigureAwait(false);
            var rows = await Scalar("SELECT COUNT(*) FROM grain_state").ConfigureAwait(false);
            var journal = await Scalar("PRAGMA journal_mode").ConfigureAwait(false);
            var sync = await Scalar("PRAGMA synchronous").ConfigureAwait(false);
            var busy = await Scalar("PRAGMA busy_timeout").ConfigureAwait(false);
            var fk = await Scalar("PRAGMA foreign_keys").ConfigureAwait(false);
            var inc = await Scalar("SELECT incarnation FROM team_meta LIMIT 1").ConfigureAwait(false);
            var lastShutdown = await Scalar("SELECT last_shutdown FROM team_meta LIMIT 1").ConfigureAwait(false);
            return new TeamDatabaseDiagnostics
            {
                TeamId = TeamId, DbPath = DbPath,
                SchemaVersion = int.TryParse(version, out var v) ? v : 0,
                GrainRows = long.TryParse(rows, out var r) ? r : 0,
                JournalMode = journal, Synchronous = int.TryParse(sync, out var s) ? s : 0,
                BusyTimeoutMs = int.TryParse(busy, out var b) ? b : 0,
                ForeignKeys = int.TryParse(fk, out var f) ? f : 0,
                WalSizeBytes = File.Exists(DbPath + "-wal") ? new FileInfo(DbPath + "-wal").Length : 0,
                DbSizeBytes = File.Exists(DbPath) ? new FileInfo(DbPath).Length : 0,
                Incarnation = inc, LastShutdown = lastShutdown,
                ReadPoolCapacity = Math.Max(1, _options.MaxReadConnectionsPerTeam),
            };
        }, ct).ConfigureAwait(false);
        return diag;
    }

    public async Task<(bool Ok, string Code, string? Error)> CheckHealthAsync(CancellationToken ct = default)
    {
        try
        {
            if (_closed || _writer is null) return (false, "db_unavailable", "database not open");
            await WithReadAsync(async conn =>
            {
                await using var cmd = conn.CreateCommand();
                cmd.CommandText = "SELECT COUNT(*) FROM sqlite_master";
                await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
                return true;
            }, ct).ConfigureAwait(false);
            if (!_options.ReadOnlyForTests)
            {
                await _writeGate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    if (_closed || _writer is null) return (false, "db_unavailable", "database not open");
                    if (!string.Equals(await ScalarStringAsync(_writer, "PRAGMA journal_mode", ct).ConfigureAwait(false), "wal", StringComparison.OrdinalIgnoreCase))
                        return (false, "sqlite_unavailable", "WAL mode unavailable");
                }
                finally { _writeGate.Release(); }
            }
            return (true, "ready", null);
        }
        catch (SqliteException ex) { var mapped = MapSqliteException(ex, "health"); return (false, mapped.Code.StartsWith("sqlite-") ? "sqlite_unavailable" : "db_unavailable", mapped.Message); }
        catch (TeamStorageException ex) { return (false, "sqlite_unavailable", ex.Message); }
        catch (Exception ex) { return (false, "db_unavailable", ex.Message); }
    }

    public async Task<(int Busy, int Log, int Checkpointed, bool TimedOut)> CheckpointAsync(CancellationToken ct = default)
    {
        await _writeGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureUsableWriter();
            await using var cmd = _writer!.CreateCommand();
            cmd.CommandText = "PRAGMA wal_checkpoint(TRUNCATE)";
            cmd.CommandTimeout = Math.Max(1, (int)Math.Ceiling(_options.CheckpointTimeoutMs / 1000.0));
            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (!await reader.ReadAsync(ct).ConfigureAwait(false)) return (0, 0, 0, false);
            var busy = reader.GetInt32(0); var log = reader.GetInt32(1); var ckpt = reader.GetInt32(2);
            return (busy, log, ckpt, busy != 0);
        }
        catch (SqliteException ex) { throw MapSqliteException(ex, "checkpoint"); }
        finally { _writeGate.Release(); }
    }

    public async Task<(bool Ok, string? Error)> ShutdownGracefullyAsync(CancellationToken ct = default)
    {
        if (_closed) return (true, null);
        await _writeGate.WaitAsync(ct).ConfigureAwait(false);
        var checkpointFailed = false;
        string? error = null;
        try
        {
            if (_closed) return (true, null);
            _closed = true;
            if (_writer is not null && !_options.ReadOnlyForTests)
            {
                try
                {
                    await using var cmd = _writer.CreateCommand();
                    cmd.CommandText = "PRAGMA wal_checkpoint(TRUNCATE)";
                    cmd.CommandTimeout = Math.Max(1, (int)Math.Ceiling(_options.CheckpointTimeoutMs / 1000.0));
                    await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
                    if (await reader.ReadAsync(ct).ConfigureAwait(false) && reader.GetInt32(0) != 0) { checkpointFailed = true; error = "wal-checkpoint-busy"; }
                }
                catch (Exception ex) { checkpointFailed = true; error = ex.Message; }
                if (!checkpointFailed)
                {
                    try
                    {
                        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                        await using var meta = _writer.CreateCommand();
                        meta.CommandText = "UPDATE team_meta SET last_shutdown=$s, updated_at=$now WHERE team_id=$t";
                        meta.Parameters.AddWithValue("$s", checkpointFailed ? "unclean" : "clean");
                        meta.Parameters.AddWithValue("$now", now);
                        meta.Parameters.AddWithValue("$t", TeamId);
                        await meta.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
                    }
                    catch (Exception ex) { error = ex.Message; }
                }
            }
        }
        finally
        {
            CloseConnections();
            _writeGate.Release();
        }
        return (!checkpointFailed && error is null, error);
    }

    private void CloseConnections()
    {
        try { _writer?.Dispose(); } catch { }
        _writer = null;
        while (_readBag.TryTake(out var conn)) { try { conn.Dispose(); } catch { } }
        lock (_readListLock) { _readConnections.Clear(); }
        _opened = false;
    }

    private void SafeDisposeWriter()
    {
        try { _writer?.Dispose(); } catch { }
        _writer = null;
    }

    private void EnsureUsableWriter()
    {
        if (_writer is null || _closed || !_opened) throw new TeamStorageException("db-not-open", "数据库尚未打开或已关闭");
    }

    private static void ValidateStateKey(string stateName, string grainId)
    {
        if (string.IsNullOrWhiteSpace(stateName)) throw new ArgumentException("stateName 不能为空", nameof(stateName));
        if (string.IsNullOrWhiteSpace(grainId)) throw new ArgumentException("grainId 不能为空", nameof(grainId));
    }

    public static TeamStorageException MapSqliteException(SqliteException ex, string operation)
    {
        var code = ex.SqliteErrorCode switch
        {
            5 or 6 => "sqlite-busy",
            8 => "sqlite-readonly",
            10 => "sqlite-io",
            11 or 26 => "sqlite-corrupt",
            13 => "sqlite-full",
            14 => "sqlite-cantopen",
            _ => "sqlite-failed",
        };
        return new TeamStorageException(code, $"SQLite {operation} failed ({ex.SqliteErrorCode}): {ex.Message}", ex.SqliteErrorCode, ex);
    }

    public async ValueTask DisposeAsync()
    {
        if (!_closed) await ShutdownGracefullyAsync().ConfigureAwait(false);
    }
}
