using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Text;
using Microsoft.Data.Sqlite;
using Orleans;
using Orleans.Runtime;
using Orleans.Serialization;
using Orleans.Storage;

namespace DshMossTeam.Platform;

public sealed class TeamRegistryProvider
{
    private readonly DshMossTeamOptions _options;
    private readonly TeamRegistryStore _store;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly ConcurrentDictionary<string, TeamRegistration> _pending = new(StringComparer.OrdinalIgnoreCase);
    private volatile TeamRegistry? _current;
    public TeamRegistryProvider(DshMossTeamOptions options)
    {
        _options = options;
        _store = new TeamRegistryStore(options);
    }
    public TeamRegistry Current => _current ?? TeamRegistry.Empty;
    public bool Loaded => _current is not null;

    public async Task<TeamRegistry> EnsureLoadedAsync(CancellationToken ct = default)
    {
        if (_current is not null) return _current;
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await EnsureLoadedLockedAsync(ct).ConfigureAwait(false);
        }
        finally { _gate.Release(); }
    }

    private async Task<TeamRegistry> EnsureLoadedLockedAsync(CancellationToken ct)
    {
        if (_current is not null) return _current;
        var snapshot = await _store.LoadMergedAsync(ct).ConfigureAwait(false);
        _current = new TeamRegistry(snapshot.Teams);
        return _current;
    }

    public void SetForTests(TeamRegistry registry)
    {
        _pending.Clear();
        _current = registry;
    }

    public bool TryGetRegistration(string teamId, out TeamRegistration registration)
    {
        var current = _current;
        if (current is not null && current.TryGet(teamId, out registration)) return true;
        if (_pending.TryGetValue(teamId, out registration!)) return true;
        registration = null!;
        return false;
    }

    public bool IsPendingWorkspaceTeam(string teamId) => _pending.ContainsKey(teamId);

    public async Task<(TeamRegistration Team, bool Created)> StageWorkspaceTeamAsync(string teamId, string workspaceRoot, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var current = await EnsureLoadedLockedAsync(ct).ConfigureAwait(false);
            var prior = current.Teams.FirstOrDefault(t => string.Equals(t.TeamId, teamId, StringComparison.OrdinalIgnoreCase));
            if (prior is not null)
            {
                if (!string.Equals(TeamPathPolicy.NormalizePath(prior.WorkspaceRoot), TeamPathPolicy.NormalizePath(workspaceRoot), StringComparison.OrdinalIgnoreCase)) throw new TeamRegistryException("workspace-team-mismatch", $"teamId {teamId} 已绑定到其它工作区");
                return (prior, false);
            }
            if (_pending.ContainsKey(teamId)) throw new TeamRegistryException("team-registration-in-progress", $"teamId {teamId} 正在注册中");
            var candidate = new TeamRegistration { TeamId = teamId, WorkspaceRoot = workspaceRoot, Enabled = true };
            var normalized = TeamRegistryStore.NormalizeTeams(current.Teams.Concat(_pending.Values).Append(candidate).ToList(), _options.StorageFileName);
            TeamRegistryStore.ValidateUnique(normalized);
            var staged = normalized.First(t => string.Equals(t.TeamId, teamId, StringComparison.OrdinalIgnoreCase));
            _pending[teamId] = staged;
            return (staged, true);
        }
        finally { _gate.Release(); }
    }

    public async Task<TeamRegistration> CommitStagedWorkspaceTeamAsync(string teamId, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var current = await EnsureLoadedLockedAsync(ct).ConfigureAwait(false);
            if (current.TryGet(teamId, out var already))
            {
                _pending.TryRemove(teamId, out _);
                return already;
            }
            if (!_pending.TryGetValue(teamId, out var staged)) throw new TeamRegistryException("team-not-staged", $"teamId {teamId} 未处于待发布注册状态");
            var normalized = TeamRegistryStore.NormalizeTeams(current.Teams.Append(staged).ToList(), _options.StorageFileName);
            TeamRegistryStore.ValidateUnique(normalized);
            await _store.SaveAsync(new TeamRegistrySnapshot { Version = 1, Teams = normalized }, ct).ConfigureAwait(false);
            _current = new TeamRegistry(normalized);
            _pending.TryRemove(teamId, out _);
            return normalized.First(t => string.Equals(t.TeamId, teamId, StringComparison.OrdinalIgnoreCase));
        }
        finally { _gate.Release(); }
    }

    public bool AbortStagedWorkspaceTeam(string teamId) => _pending.TryRemove(teamId, out _);
}

public sealed class TeamDatabaseManager : IAsyncDisposable
{
    private readonly TeamRegistryProvider _registryProvider;
    private readonly DshMossTeamOptions _options;
    private readonly ConcurrentDictionary<string, TeamDatabase> _databases = new(StringComparer.OrdinalIgnoreCase);
    private readonly SemaphoreSlim _openGate = new(1, 1);
    private bool _stopping;
    public Action<bool>? SchemaUpgradeChanged { get; set; }

    public TeamDatabaseManager(TeamRegistryProvider registryProvider, DshMossTeamOptions options)
    {
        _registryProvider = registryProvider;
        _options = options;
    }

    public IDebugPerfSink? DebugSink => _options.DebugSink?.Enabled == true ? _options.DebugSink : null;

    public async Task<TeamDatabase> GetOrOpenAsync(string teamId, CancellationToken ct = default)
    {
        if (!_registryProvider.TryGetRegistration(teamId, out var registration)) throw new TeamRegistryException("unknown-team", $"未知 teamId: {teamId}");
        await _openGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_stopping) throw new TeamStorageException("db-not-open", "team database manager is shutting down");
            if (_databases.TryGetValue(teamId, out var existing)) return existing;
            var db = new TeamDatabase(registration, _options) { SchemaUpgradeChanged = SchemaUpgradeChanged };
            await db.OpenAsync(ct).ConfigureAwait(false);
            _databases[teamId] = db;
            return db;
        }
        finally { _openGate.Release(); }
    }

    public IEnumerable<string> OpenTeamIds => _databases.Keys.ToList();
    public bool IsOpen(string teamId) => _databases.TryGetValue(teamId, out var db) && !db.SchemaUpgradeInProgress;

    public async Task EvictTeamAsync(string teamId, CancellationToken ct = default)
    {
        await _openGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_databases.TryRemove(teamId, out var db))
            {
                try { await db.ShutdownGracefullyAsync(ct).ConfigureAwait(false); } catch { }
                try { await db.DisposeAsync().ConfigureAwait(false); } catch { }
            }
        }
        finally { _openGate.Release(); }
    }

    public async Task<Dictionary<string, (bool Ok, string Code, string? Error)>> CheckAllHealthAsync(CancellationToken ct = default)
    {
        var result = new Dictionary<string, (bool, string, string?)>(StringComparer.OrdinalIgnoreCase);
        foreach (var team in _registryProvider.Current.Teams.Where(t => t.Enabled))
        {
            if (!_databases.TryGetValue(team.TeamId, out var db)) { result[team.TeamId] = (false, "db_unavailable", "database not opened"); continue; }
            result[team.TeamId] = await db.CheckHealthAsync(ct).ConfigureAwait(false);
        }
        return result;
    }

    public async Task StopAllAsync(CancellationToken ct = default)
    {
        var failures = new List<string>();
        await _openGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            _stopping = true;
            foreach (var pair in _databases)
            {
                try
                {
                    var (ok, error) = await pair.Value.ShutdownGracefullyAsync(ct).ConfigureAwait(false);
                    if (!ok) failures.Add($"{pair.Key}:{error}");
                }
                catch (Exception ex) { failures.Add($"{pair.Key}:{ex.Message}"); }
            }
            _databases.Clear();
        }
        finally { _openGate.Release(); }
        if (failures.Count > 0) throw new IOException("团队数据库优雅关闭未完全成功: " + string.Join(", ", failures));
    }

    public async ValueTask DisposeAsync() { try { await StopAllAsync().ConfigureAwait(false); } catch { } }
}

public sealed class SqliteGrainStorage : IGrainStorage
{
    private static readonly byte[] Magic = Encoding.ASCII.GetBytes("DMTG");
    private const byte EnvelopeVersion = 1;
    private readonly TeamRegistryProvider _registryProvider;
    private readonly TeamDatabaseManager _databaseManager;
    private readonly Serializer _serializer;
    public SqliteGrainStorage(TeamRegistryProvider registryProvider, TeamDatabaseManager databaseManager, Serializer serializer)
    {
        _registryProvider = registryProvider;
        _databaseManager = databaseManager;
        _serializer = serializer;
    }

    public static string TeamIdOfGrainId(GrainId grainId)
    {
        var key = grainId.Key.ToString();
        return TeamIdOfKey(key);
    }

    public static string TeamIdOfKey(string key)
    {
        var text = key ?? string.Empty;
        if (text.StartsWith("session/", StringComparison.Ordinal))
        {
            var sessionRest = text.Substring(8);
            var sessionSlash = sessionRest.IndexOf('/');
            var sessionId = sessionSlash >= 0 ? sessionRest.Substring(0, sessionSlash) : sessionRest;
            if (!SessionKeys.IsSessionId(sessionId)) throw new TeamStorageException("invalid-team-key", "session grain key 缺少会话 id");
            return sessionId;
        }
        if (!text.StartsWith("team/", StringComparison.Ordinal)) throw new TeamStorageException("invalid-team-key", "grain key 必须以 team/ 或 session/ 开头");
        var rest = text.Substring(5);
        var slash = rest.IndexOf('/');
        var teamId = slash >= 0 ? rest.Substring(0, slash) : rest;
        if (string.IsNullOrWhiteSpace(teamId)) throw new TeamStorageException("invalid-team-key", "grain key 缺少 teamId");
        return teamId;
    }

    private async Task<(TeamDatabase Db, string GrainKey, string StateName)> ResolveAsync<T>(string stateName, GrainId grainId, CancellationToken ct)
    {
        var key = grainId.Key.ToString();
        var teamId = TeamIdOfKey(key);
        if (!_registryProvider.TryGetRegistration(teamId, out _)) throw new TeamStorageException("unknown-team", $"未知 teamId: {teamId}");
        if (string.IsNullOrWhiteSpace(stateName)) throw new TeamStorageException("invalid-state-name", "stateName 不能为空");
        var db = await _databaseManager.GetOrOpenAsync(teamId, ct).ConfigureAwait(false);
        return (db, key, stateName);
    }

    public async Task ReadStateAsync<T>(string stateName, GrainId grainId, IGrainState<T> grainState)
    {
        var ct = CancellationToken.None;
        var sink = _databaseManager.DebugSink;
        var started = sink is not null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        try
        {
            var (db, key, name) = await ResolveAsync<T>(stateName, grainId, ct).ConfigureAwait(false);
            var row = await db.ReadRawAsync(name, key, ct).ConfigureAwait(false);
            if (row is null)
            {
                grainState.State = Activator.CreateInstance<T>() ?? default!;
                grainState.ETag = null;
                grainState.RecordExists = false;
                if (sink is not null) sink.Record("grain", "state-read", "missing", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, rows: 1);
                return;
            }
            try
            {
                grainState.State = DecodeEnvelope<T>(row.Payload);
            }
            catch (Exception ex) when (ex is not TeamStorageException)
            {
                throw new TeamStorageException("state-corrupt", $"grain state 反序列化失败（{typeof(T).FullName}）: {ex.Message}", 0, ex);
            }
            grainState.ETag = row.Etag;
            grainState.RecordExists = true;
            if (sink is not null) sink.Record("grain", "state-read", "ok", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, rows: 1, bytes: row.Payload.Length);
        }
        catch (Exception) when (sink is not null)
        {
            sink.Record("grain", "state-read", "error", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1, rows: 1);
            throw;
        }
    }

    public async Task WriteStateAsync<T>(string stateName, GrainId grainId, IGrainState<T> grainState)
    {
        var ct = CancellationToken.None;
        var sink = _databaseManager.DebugSink;
        var started = sink is not null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        try
        {
            var (db, key, name) = await ResolveAsync<T>(stateName, grainId, ct).ConfigureAwait(false);
            var bytes = EncodeEnvelope(grainState.State);
            try
            {
                var newEtag = await db.WriteRawAsync(name, key, bytes, grainState.ETag, ct).ConfigureAwait(false);
                grainState.ETag = newEtag;
                grainState.RecordExists = true;
                if (sink is not null) sink.Record("grain", "state-write", "ok", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, rows: 1, bytes: bytes.Length);
            }
            catch (EtagConflictException ex)
            {
                if (sink is not null) sink.Record("grain", "state-write", "etag-conflict", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1, rows: 1);
                throw new InconsistentStateException(ex.Message, ex.Expected, ex.Actual);
            }
        }
        catch (Exception ex) when (sink is not null && ex is not InconsistentStateException)
        {
            sink.Record("grain", "state-write", "error", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1, rows: 1);
            throw;
        }
    }

    public async Task ClearStateAsync<T>(string stateName, GrainId grainId, IGrainState<T> grainState)
    {
        var ct = CancellationToken.None;
        var sink = _databaseManager.DebugSink;
        var started = sink is not null ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        try
        {
            var (db, key, name) = await ResolveAsync<T>(stateName, grainId, ct).ConfigureAwait(false);
            try
            {
                await db.ClearRawAsync(name, key, grainState.ETag, ct).ConfigureAwait(false);
                grainState.ETag = null;
                grainState.RecordExists = false;
                if (sink is not null) sink.Record("grain", "state-clear", "ok", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, rows: 1);
            }
            catch (EtagConflictException ex)
            {
                if (sink is not null) sink.Record("grain", "state-clear", "etag-conflict", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1);
                throw new InconsistentStateException(ex.Message, ex.Expected, ex.Actual);
            }
        }
        catch (Exception ex) when (sink is not null && ex is not InconsistentStateException)
        {
            sink.Record("grain", "state-clear", "error", System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalMilliseconds, errors: 1);
            throw;
        }
    }

    private static string TypeTagOf(Type type) => $"{type.FullName}|{type.Assembly.GetName().Name}";

    private byte[] EncodeEnvelope<T>(T state)
    {
        var payload = _serializer.SerializeToArray(state);
        var typeName = Encoding.UTF8.GetBytes(TypeTagOf(typeof(T)));
        var bytes = new byte[4 + 1 + 2 + typeName.Length + payload.Length];
        Buffer.BlockCopy(Magic, 0, bytes, 0, 4);
        bytes[4] = EnvelopeVersion;
        BinaryPrimitives.WriteUInt16LittleEndian(bytes.AsSpan(5, 2), checked((ushort)typeName.Length));
        Buffer.BlockCopy(typeName, 0, bytes, 7, typeName.Length);
        Buffer.BlockCopy(payload, 0, bytes, 7 + typeName.Length, payload.Length);
        return bytes;
    }

    private T DecodeEnvelope<T>(byte[] bytes)
    {
        if (bytes.Length < 7 || !bytes.AsSpan(0, 4).SequenceEqual(Magic)) throw new InvalidDataException("grain state envelope magic/长度非法");
        if (bytes[4] != EnvelopeVersion) throw new InvalidDataException($"grain state envelope 版本不支持: {bytes[4]}");
        var typeLen = BinaryPrimitives.ReadUInt16LittleEndian(bytes.AsSpan(5, 2));
        if (typeLen == 0 || bytes.Length < 7 + typeLen) throw new InvalidDataException("grain state type header 非法");
        var typeName = Encoding.UTF8.GetString(bytes, 7, typeLen);
        var expected = TypeTagOf(typeof(T));
        if (!string.Equals(typeName, expected, StringComparison.Ordinal)) throw new InvalidDataException($"grain state 类型不匹配: 期望 {expected}, 实际 {typeName}");
        var payload = new byte[bytes.Length - 7 - typeLen];
        Buffer.BlockCopy(bytes, 7 + typeLen, payload, 0, payload.Length);
        return _serializer.Deserialize<T>(payload)!;
    }
}
