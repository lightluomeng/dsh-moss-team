using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using DshMossTeam.Audit;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Orleans.Runtime;
using Orleans.Storage;
using Orleans.Transactions.Abstractions;

namespace DshMossTeam.Host;

public static class AuditGrainKeys
{
    public const string StateName = "auditLedger";

    public static string LedgerKey(string teamId) => TeamKeys.AuditLedgerKey(teamId);
}

[GenerateSerializer]
public sealed class AuditLedgerGrainState
{
    [Id(0)] public string TeamId { get; set; } = "";

    [Id(1)] public long Revision { get; set; }

    [Id(2)] public string StateJson { get; set; } = "";

    [Id(3)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class AuditLedgerGrainSnapshot
{
    [Id(0)] public bool Exists { get; set; }

    [Id(1)] public long Revision { get; set; }

    [Id(2)] public string StateJson { get; set; } = "";
}

[GenerateSerializer]
public sealed class AuditLedgerGrainWriteResult
{
    [Id(0)] public bool Ok { get; set; }

    [Id(1)] public long Revision { get; set; }

    [Id(2)] public string? ErrorCode { get; set; }

    [Id(3)] public string? ErrorMessage { get; set; }

    [Id(4)] public string? CurrentStateJson { get; set; }

    [Id(5)] public bool InDoubt { get; set; }
}

public interface IAuditLedgerGrain : IGrainWithStringKey
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AuditLedgerGrainSnapshot> ReadAsync();

    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AuditLedgerGrainWriteResult> WriteAsync(long expectedRevision, string nextStateJson, long nextRevision);
}

public sealed class AuditLedgerGrain : Grain, IAuditLedgerGrain
{
    private readonly ITransactionalState<AuditLedgerGrainState> state;

    public AuditLedgerGrain([TransactionalState(AuditGrainKeys.StateName)] ITransactionalState<AuditLedgerGrainState> state)
    {
        this.state = state;
    }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AuditLedgerGrainSnapshot> ReadAsync()
    {
        var current = await state.PerformRead(s => new AuditLedgerGrainSnapshot
        {
            Exists = !string.IsNullOrEmpty(s.StateJson),
            Revision = s.Revision,
            StateJson = s.StateJson ?? "",
        }).ConfigureAwait(true);
        return current;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AuditLedgerGrainWriteResult> WriteAsync(long expectedRevision, string nextStateJson, long nextRevision)
    {
        if (string.IsNullOrEmpty(nextStateJson)) return new AuditLedgerGrainWriteResult { Ok = false, Revision = -1, ErrorCode = "invalid_state", ErrorMessage = "nextStateJson is required" };
        if (nextRevision != expectedRevision + 1) return new AuditLedgerGrainWriteResult { Ok = false, Revision = -1, ErrorCode = "invalid_revision", ErrorMessage = "nextRevision must equal expectedRevision + 1" };
        var teamId = TeamId;
        var current = await state.PerformRead(s => new AuditLedgerGrainState
        {
            TeamId = s.TeamId,
            Revision = s.Revision,
            StateJson = s.StateJson,
            UpdatedAtMs = s.UpdatedAtMs,
        }).ConfigureAwait(true);
        var exists = !string.IsNullOrEmpty(current.StateJson);
        if (exists && !string.IsNullOrEmpty(current.TeamId) && !string.Equals(current.TeamId, teamId, StringComparison.Ordinal))
            return new AuditLedgerGrainWriteResult { Ok = false, Revision = current.Revision, ErrorCode = "team-mismatch", ErrorMessage = "audit ledger state belongs to another team", CurrentStateJson = current.StateJson };
        var currentRevision = exists ? current.Revision : 0;
        if (expectedRevision != currentRevision)
            return new AuditLedgerGrainWriteResult { Ok = false, Revision = currentRevision, ErrorCode = "conflict", ErrorMessage = $"revision conflict: expected {expectedRevision}, actual {currentRevision}", CurrentStateJson = exists ? current.StateJson : null };
        var updated = await state.PerformUpdate(s =>
        {
            s.TeamId = teamId;
            s.Revision = nextRevision;
            s.StateJson = nextStateJson;
            s.UpdatedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            return new AuditLedgerGrainState { TeamId = s.TeamId, Revision = s.Revision, StateJson = s.StateJson, UpdatedAtMs = s.UpdatedAtMs };
        }).ConfigureAwait(true);
        return new AuditLedgerGrainWriteResult { Ok = true, Revision = updated.Revision };
    }
}

public sealed class SqliteAuditGrainStore : IAuditGrainStore, IAuditGrainReadCache
{
    private sealed record CacheEntry(long Revision, AuditLedgerState State, string StateJson);
    private readonly IGrainFactory grainFactory;
    private readonly ConcurrentDictionary<string, CacheEntry> cache = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, SemaphoreSlim> loadGates = new(StringComparer.Ordinal);

    public SqliteAuditGrainStore(IGrainFactory grainFactory)
    {
        this.grainFactory = grainFactory ?? throw new ArgumentNullException(nameof(grainFactory));
    }

    public async Task<AuditGrainSnapshot?> ReadAsync(string teamId, CancellationToken cancellationToken = default)
    {
        var id = TeamPathPolicy.ValidateTeamId(teamId);
        cancellationToken.ThrowIfCancellationRequested();
        var cached = await LoadEntryAsync(id, cancellationToken).ConfigureAwait(false);
        if (cached is null) return null;
        return new AuditGrainSnapshot(AuditJson.Deserialize<AuditLedgerState>(cached.StateJson) ?? throw new InvalidDataException("audit ledger state is empty"), cached.Revision);
    }

    public async Task<AuditGrainSnapshot?> ReadCachedAsync(string teamId, CancellationToken cancellationToken = default)
    {
        var entry = await LoadEntryAsync(TeamPathPolicy.ValidateTeamId(teamId), cancellationToken).ConfigureAwait(false);
        return entry is null ? null : new AuditGrainSnapshot(entry.State, entry.Revision);
    }

    private async Task<CacheEntry?> LoadEntryAsync(string id, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (cache.TryGetValue(id, out var hit)) return hit;
        var gate = loadGates.GetOrAdd(id, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (cache.TryGetValue(id, out hit)) return hit;
            var snapshot = await grainFactory.GetGrain<IAuditLedgerGrain>(AuditGrainKeys.LedgerKey(id)).ReadAsync().ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            if (!snapshot.Exists || string.IsNullOrEmpty(snapshot.StateJson)) return null;
            AuditLedgerState? state;
            try { state = AuditJson.Deserialize<AuditLedgerState>(snapshot.StateJson); }
            catch (Exception ex) { throw new InvalidDataException("audit ledger state is corrupt", ex); }
            if (state is null) throw new InvalidDataException("audit ledger state is empty");
            var entry = new CacheEntry(snapshot.Revision, state, snapshot.StateJson);
            cache[id] = entry;
            return entry;
        }
        finally { gate.Release(); }
    }

    public async Task<AuditGrainWriteResult> WriteAsync(string teamId, long expectedRevision, AuditLedgerState nextState, CancellationToken cancellationToken = default)
    {
        var id = TeamPathPolicy.ValidateTeamId(teamId);
        if (nextState is null) throw new ArgumentNullException(nameof(nextState));
        if (!string.Equals(nextState.TeamId, id, StringComparison.Ordinal))
            return new AuditGrainWriteResult(false, nextState.Revision, "team-mismatch", "audit ledger state teamId does not match target team");
        cancellationToken.ThrowIfCancellationRequested();
        var json = AuditJson.SerializeInternal(nextState);
        try
        {
            var result = await grainFactory.GetGrain<IAuditLedgerGrain>(AuditGrainKeys.LedgerKey(id)).WriteAsync(expectedRevision, json, nextState.Revision).ConfigureAwait(false);
            if (result.Ok)
            {
                UpdateCache(id, result.Revision, nextState, json);
                return new AuditGrainWriteResult(true, result.Revision);
            }
            AuditLedgerState? current = null;
            if (!string.IsNullOrEmpty(result.CurrentStateJson))
            {
                try { current = AuditJson.Deserialize<AuditLedgerState>(result.CurrentStateJson); if (current is not null) UpdateCache(id, result.Revision, current, result.CurrentStateJson!); } catch { current = null; }
            }
            return new AuditGrainWriteResult(false, result.Revision, result.ErrorCode, result.ErrorMessage, current, result.InDoubt);
        }
        catch (Exception ex) when (IsConflict(ex))
        {
            var current = await TryReadAsync(id).ConfigureAwait(false);
            return new AuditGrainWriteResult(false, current?.Revision ?? -1, "conflict", ex.Message, current?.State, false);
        }
        catch (TeamStorageException ex)
        {
            var current = await TryReadAsync(id).ConfigureAwait(false);
            return new AuditGrainWriteResult(false, current?.Revision ?? -1, ex.Code, ex.Message, current?.State, false);
        }
        catch (Exception ex)
        {
            var current = await TryReadAsync(id).ConfigureAwait(false);
            if (current is not null && current.Revision != expectedRevision)
                return new AuditGrainWriteResult(false, current.Revision, "conflict", ex.Message, current.State, false);
            return new AuditGrainWriteResult(false, current?.Revision ?? -1, "WRITE_IN_DOUBT", ex.Message, current?.State, true);
        }
    }

    private async Task<AuditGrainSnapshot?> TryReadAsync(string teamId)
    {
        try { return await ReadAsync(teamId, CancellationToken.None).ConfigureAwait(false); } catch { return null; }
    }

    private void UpdateCache(string teamId, long revision, AuditLedgerState state, string stateJson)
    {
        cache.AddOrUpdate(teamId, _ => new CacheEntry(revision, state, stateJson), (_, existing) => revision >= existing.Revision ? new CacheEntry(revision, state, stateJson) : existing);
    }

    private static bool IsConflict(Exception exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is InconsistentStateException || current is EtagConflictException) return true;
            if (current is TeamStorageException storage && storage.Code == "etag-conflict") return true;
        }
        return false;
    }
}

public sealed record AuditPlatformOptions
{
    public string SpoolDirectory { get; init; } = "";

    public int MaxEntriesPerStream { get; init; } = 2048;

    public long MaxBytesPerStream { get; init; } = 8 * 1024 * 1024;

    public long RotateAfterBytes { get; init; } = 1024 * 1024;

    public int MaxRotatedFiles { get; init; } = 2;

    public long DefaultRetentionMs { get; init; } = 24 * 60 * 60 * 1000;

    public static AuditPlatformOptions From(DshMossTeamOptions options)
    {
        if (options is null) throw new ArgumentNullException(nameof(options));
        var directory = string.IsNullOrWhiteSpace(options.AuditSpoolDirectory)
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "dsh-moss-team", "audit-spool")
            : Path.GetFullPath(options.AuditSpoolDirectory!);
        if (TeamPathPolicy.HasReparsePointInExistingPath(directory)) throw new InvalidOperationException("audit spool directory 不能经过 reparse point");
        if (options.AuditSpoolMaxEntriesPerStream <= 0) throw new ArgumentOutOfRangeException(nameof(options.AuditSpoolMaxEntriesPerStream));
        if (options.AuditSpoolMaxBytesPerStream <= 0) throw new ArgumentOutOfRangeException(nameof(options.AuditSpoolMaxBytesPerStream));
        if (options.AuditSpoolRotateAfterBytes < 0) throw new ArgumentOutOfRangeException(nameof(options.AuditSpoolRotateAfterBytes));
        if (options.AuditSpoolMaxRotatedFiles < 0) throw new ArgumentOutOfRangeException(nameof(options.AuditSpoolMaxRotatedFiles));
        if (options.AuditSpoolRetentionMs < 0) throw new ArgumentOutOfRangeException(nameof(options.AuditSpoolRetentionMs));
        return new AuditPlatformOptions
        {
            SpoolDirectory = directory,
            MaxEntriesPerStream = options.AuditSpoolMaxEntriesPerStream,
            MaxBytesPerStream = options.AuditSpoolMaxBytesPerStream,
            RotateAfterBytes = options.AuditSpoolRotateAfterBytes,
            MaxRotatedFiles = options.AuditSpoolMaxRotatedFiles,
            DefaultRetentionMs = options.AuditSpoolRetentionMs,
        };
    }
}

public sealed class AuditSpoolCapacityException : IOException
{
    public string Code { get; } = "spool_capacity";

    public AuditSpoolCapacityException(string message) : base(message) { }
}

public sealed class LocalFileAuditSpoolBackend : IAuditSpoolBackend
{
    private readonly AuditPlatformOptions options;
    private readonly string root;
    private readonly string rotatedRoot;
    private readonly ConcurrentDictionary<string, SemaphoreSlim> gates = new(StringComparer.Ordinal);

    public LocalFileAuditSpoolBackend(AuditPlatformOptions options)
    {
        this.options = options ?? throw new ArgumentNullException(nameof(options));
        if (string.IsNullOrWhiteSpace(options.SpoolDirectory)) throw new ArgumentException("audit spool directory is required", nameof(options));
        root = TeamPathPolicy.NormalizePath(options.SpoolDirectory);
        if (TeamPathPolicy.HasReparsePointInExistingPath(root)) throw new InvalidOperationException("audit spool directory 不能经过 reparse point");
        rotatedRoot = Path.Combine(root, "rotated");
    }

    public string Root => root;

    public async Task<IReadOnlyList<AuditSpoolEntry>> ReadAsync(string stream, CancellationToken cancellationToken = default)
    {
        var name = ValidateStream(stream);
        var gate = gates.GetOrAdd(name, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var path = ActivePath(name);
            if (!File.Exists(path)) return Array.Empty<AuditSpoolEntry>();
            EnsureNoReparse(path);
            var json = await File.ReadAllTextAsync(path, Encoding.UTF8, cancellationToken).ConfigureAwait(false);
            List<AuditSpoolEntry>? entries;
            try { entries = AuditJson.Deserialize<List<AuditSpoolEntry>>(json); }
            catch (Exception ex) { throw new InvalidDataException("audit spool file is corrupt", ex); }
            entries ??= new List<AuditSpoolEntry>();
            ValidateEntries(name, entries);
            return entries.AsReadOnly();
        }
        finally
        {
            gate.Release();
        }
    }

    public async Task WriteAsync(string stream, IReadOnlyList<AuditSpoolEntry> entries, CancellationToken cancellationToken = default)
    {
        var name = ValidateStream(stream);
        if (entries is null) throw new ArgumentNullException(nameof(entries));
        ValidateEntries(name, entries);
        if (entries.Count > options.MaxEntriesPerStream) throw new AuditSpoolCapacityException($"spool capacity exceeded: {entries.Count} entries > {options.MaxEntriesPerStream}");
        var json = AuditJson.SerializeInternal(entries);
        var bytes = Encoding.UTF8.GetBytes(json);
        if (bytes.LongLength > options.MaxBytesPerStream) throw new AuditSpoolCapacityException($"spool capacity exceeded: {bytes.LongLength} bytes > {options.MaxBytesPerStream}");
        var gate = gates.GetOrAdd(name, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            Directory.CreateDirectory(root);
            if (TeamPathPolicy.HasReparsePointInExistingPath(root)) throw new InvalidOperationException("audit spool directory 不能经过 reparse point");
            var path = ActivePath(name);
            EnsureNoReparse(path);
            if (entries.Count == 0)
            {
                DeleteIfExists(path);
                PruneRotated(name);
                return;
            }
            if (File.Exists(path) && options.RotateAfterBytes > 0 && new FileInfo(path).Length >= options.RotateAfterBytes)
            {
                Rotate(name, path);
            }
            await WriteAtomicAsync(path, bytes, cancellationToken).ConfigureAwait(false);
            PruneRotated(name);
        }
        finally
        {
            gate.Release();
        }
    }

    private async Task WriteAtomicAsync(string path, byte[] bytes, CancellationToken cancellationToken)
    {
        var temp = path + ".tmp-" + Guid.NewGuid().ToString("N");
        try
        {
            await using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                await stream.WriteAsync(bytes, cancellationToken).ConfigureAwait(false);
                await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
                stream.Flush(true);
            }
            File.Move(temp, path, true);
        }
        finally
        {
            DeleteIfExists(temp);
        }
    }

    private void Rotate(string stream, string activePath)
    {
        if (options.MaxRotatedFiles <= 0)
        {
            DeleteIfExists(activePath);
            return;
        }
        Directory.CreateDirectory(rotatedRoot);
        if (TeamPathPolicy.HasReparsePointInExistingPath(rotatedRoot)) throw new InvalidOperationException("audit spool rotated directory 不能经过 reparse point");
        var fileName = Path.GetFileNameWithoutExtension(activePath);
        var target = Path.Combine(rotatedRoot, $"{fileName}-{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}-{Guid.NewGuid().ToString("N")}.json");
        File.Move(activePath, target);
        PruneRotated(stream);
    }

    private void PruneRotated(string stream)
    {
        if (!Directory.Exists(rotatedRoot)) return;
        var hash = StreamHash(stream);
        var files = Directory.EnumerateFiles(rotatedRoot, hash + "-*.json").OrderByDescending(Path.GetFileName, StringComparer.Ordinal).ToList();
        var keep = Math.Max(0, options.MaxRotatedFiles);
        for (var i = keep; i < files.Count; i++) DeleteIfExists(files[i]);
    }

    private void DeleteIfExists(string path)
    {
        try { if (File.Exists(path)) File.Delete(path); } catch { }
    }

    private void EnsureNoReparse(string path)
    {
        if (TeamPathPolicy.HasReparsePointInExistingPath(path)) throw new InvalidOperationException("audit spool path 不能经过 reparse point");
    }

    private string ActivePath(string stream) => Path.Combine(root, StreamHash(stream) + ".json");

    private static string StreamHash(string stream) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(stream))).ToLowerInvariant()[..32];

    private static string ValidateStream(string? stream)
    {
        var value = (stream ?? "").Trim();
        if (value.Length == 0 || value.Length > 256 || value.Any(char.IsControl)) throw new ArgumentException("spool stream is invalid", nameof(stream));
        return value;
    }

    private static void ValidateEntries(string stream, IEnumerable<AuditSpoolEntry> entries)
    {
        foreach (var entry in entries)
        {
            if (entry is null) throw new ArgumentException("spool entries cannot contain null", nameof(entries));
            if (!entry.LocalOnly || entry.ExternalTransmission) throw new InvalidOperationException("spool entries must be local-only and never externally transmitted");
            if (!string.IsNullOrEmpty(entry.Stream) && !string.Equals(entry.Stream, stream, StringComparison.Ordinal)) throw new InvalidOperationException("spool entry stream does not match target stream");
        }
    }
}

public static class AuditPlatformServiceCollectionExtensions
{
    public static IServiceCollection AddAuditPlatform(this IServiceCollection services, DshMossTeamOptions options)
    {
        if (services is null) throw new ArgumentNullException(nameof(services));
        var auditOptions = AuditPlatformOptions.From(options);
        services.AddSingleton(auditOptions);
        services.AddSingleton<IAuditClock>(_ => new SystemAuditClock());
        services.AddSingleton<IAuditGrainStore, SqliteAuditGrainStore>();
        services.AddSingleton<IAuditSpoolBackend, LocalFileAuditSpoolBackend>();
        services.AddSingleton(TelemetryPolicy.Default);
        services.AddSingleton(_ =>
        {
            var registry = new RuleRegistry();
            var result = registry.TryPublish("s1-builtin-1", BuiltInRules.AllJson());
            if (!result.Ok || result.Snapshot is null) throw new InvalidOperationException("built-in audit rules failed to compile: " + string.Join("; ", result.Diagnostics.Select(d => d.Code + ":" + d.Message)));
            return registry;
        });
        services.AddSingleton<AuditLedger>();
        services.AddSingleton(sp => new AuditSpool(
            sp.GetRequiredService<IAuditSpoolBackend>(),
            sp.GetRequiredService<IAuditClock>(),
            sp.GetRequiredService<TelemetryPolicy>(),
            auditOptions.MaxEntriesPerStream,
            auditOptions.DefaultRetentionMs));
        return services;
    }
}
