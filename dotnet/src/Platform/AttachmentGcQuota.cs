using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Orleans;
using Orleans.Transactions.Abstractions;

namespace DshMossTeam.Platform;

public static class AttachmentQuotaKeys
{
    public static string Key(string teamId) => TeamKeys.TeamKey(teamId) + "/attachment-quota";
}

[GenerateSerializer]
public sealed class AttachmentL1Usage
{
    [Id(0)] public long Bytes { get; set; }
    [Id(1)] public int Files { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentQuotaReservationRecord
{
    [Id(0)] public string ReservationId { get; set; } = "";
    [Id(1)] public string L1Id { get; set; } = "";
    [Id(2)] public string AttachmentId { get; set; } = "";
    [Id(3)] public int Version { get; set; }
    [Id(4)] public long Bytes { get; set; }
    [Id(5)] public int Files { get; set; }
    [Id(6)] public long CreatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentQuotaState
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public Dictionary<string, AttachmentL1Usage> L1 { get; set; } = new(StringComparer.Ordinal);
    [Id(2)] public long TeamBytes { get; set; }
    [Id(3)] public int TeamFiles { get; set; }
    [Id(4)] public List<AttachmentQuotaReservationRecord> Reservations { get; set; } = new();
    [Id(5)] public long UpdatedAtMs { get; set; }
    [Id(6)] public long CommittedFilesTotal { get; set; }
    [Id(7)] public long ReleasedFilesTotal { get; set; }
    [Id(8)] public long RejectedReservationsTotal { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentQuotaReservationRequest
{
    [Id(0)] public string ReservationId { get; set; } = "";
    [Id(1)] public string L1Id { get; set; } = "_root";
    [Id(2)] public string AttachmentId { get; set; } = "";
    [Id(3)] public int Version { get; set; }
    [Id(4)] public long Bytes { get; set; }
    [Id(5)] public int Files { get; set; } = 1;
    [Id(6)] public long NowMs { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentQuotaReservationResult
{
    [Id(0)] public bool Ok { get; set; }
    [Id(1)] public string Code { get; set; } = "";
    [Id(2)] public int Http { get; set; }
    [Id(3)] public string Scope { get; set; } = "";
    [Id(4)] public long UsedBytes { get; set; }
    [Id(5)] public int UsedFiles { get; set; }
    [Id(6)] public long LimitBytes { get; set; }
    [Id(7)] public int LimitFiles { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentL1UsageSnapshot
{
    [Id(0)] public string L1Id { get; set; } = "";
    [Id(1)] public long Bytes { get; set; }
    [Id(2)] public int Files { get; set; }
    [Id(3)] public long ReservedBytes { get; set; }
    [Id(4)] public int ReservedFiles { get; set; }
    [Id(5)] public long LimitBytes { get; set; }
    [Id(6)] public int LimitFiles { get; set; }
    [Id(7)] public bool SoftLimitExceeded { get; set; }
    [Id(8)] public bool HardLimitExceeded { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentUsageSnapshot
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public long TeamBytes { get; set; }
    [Id(2)] public int TeamFiles { get; set; }
    [Id(3)] public long ReservedBytes { get; set; }
    [Id(4)] public int ReservedFiles { get; set; }
    [Id(5)] public long TeamLimitBytes { get; set; }
    [Id(6)] public int TeamLimitFiles { get; set; }
    [Id(7)] public bool TeamSoftLimitExceeded { get; set; }
    [Id(8)] public bool TeamHardLimitExceeded { get; set; }
    [Id(9)] public List<AttachmentL1UsageSnapshot> L1 { get; set; } = new();
    [Id(10)] public List<string> Alerts { get; set; } = new();
    [Id(11)] public long UpdatedAtMs { get; set; }
    [Id(12)] public long CommittedFilesTotal { get; set; }
    [Id(13)] public long ReleasedFilesTotal { get; set; }
    [Id(14)] public long RejectedReservationsTotal { get; set; }
    [Id(15)] public int ActiveReservations { get; set; }
}

public interface IAttachmentQuotaGrain : IGrainWithStringKey
{
    Task<AttachmentQuotaReservationResult> ReserveAsync(AttachmentQuotaReservationRequest request);
    Task CommitAsync(string reservationId);
    Task ReleaseAsync(string reservationId);
    Task ReleaseUsageAsync(string l1Id, long bytes, int files);
    Task<AttachmentUsageSnapshot> GetUsageAsync();
}

public sealed class AttachmentQuotaGrain : Grain, IAttachmentQuotaGrain
{
    private readonly IPersistentState<AttachmentQuotaState> _state;
    private readonly IServiceProvider _services;
    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());

    public AttachmentQuotaGrain([PersistentState("attachmentQuota")] IPersistentState<AttachmentQuotaState> state, IServiceProvider services)
    {
        _state = state;
        _services = services;
    }

    private AttachmentStorageOptions Options => _services.GetService(typeof(AttachmentStorageOptions)) as AttachmentStorageOptions ?? new AttachmentStorageOptions();

    private static void Normalize(AttachmentQuotaState state, string teamId)
    {
        state.TeamId = teamId;
        state.L1 ??= new Dictionary<string, AttachmentL1Usage>(StringComparer.Ordinal);
        state.Reservations ??= new List<AttachmentQuotaReservationRecord>();
        state.TeamBytes = Math.Max(0, state.TeamBytes);
        state.TeamFiles = Math.Max(0, state.TeamFiles);
    }

    private static bool SweepExpired(AttachmentQuotaState state, AttachmentStorageOptions options, long nowMs)
    {
        if (state.Reservations.Count == 0) return false;
        var ttl = (long)options.ReservationTtl.TotalMilliseconds;
        if (ttl <= 0) return false;
        return state.Reservations.RemoveAll(r => nowMs - r.CreatedAtMs > ttl) > 0;
    }

    public async Task<AttachmentQuotaReservationResult> ReserveAsync(AttachmentQuotaReservationRequest request)
    {
        var options = Options;
        var s = _state.State;
        Normalize(s, TeamId);
        SweepExpired(s, options, request.NowMs);
        var l1Id = string.IsNullOrWhiteSpace(request.L1Id) ? "_root" : request.L1Id;
        s.L1.TryGetValue(l1Id, out var usage);
        var resL1Bytes = s.Reservations.Where(r => r.L1Id == l1Id).Sum(r => r.Bytes);
        var resL1Files = s.Reservations.Where(r => r.L1Id == l1Id).Sum(r => r.Files);
        var resTeamBytes = s.Reservations.Sum(r => r.Bytes);
        var resTeamFiles = s.Reservations.Sum(r => r.Files);
        var l1Bytes = (usage?.Bytes ?? 0) + resL1Bytes + request.Bytes;
        var l1Files = (usage?.Files ?? 0) + resL1Files + request.Files;
        var teamBytes = s.TeamBytes + resTeamBytes + request.Bytes;
        var teamFiles = s.TeamFiles + resTeamFiles + request.Files;
        AttachmentQuotaReservationResult result;
        if (l1Bytes > options.L1HardMaxBytes || l1Files > options.L1HardMaxFiles)
        {
            s.RejectedReservationsTotal++;
            result = new AttachmentQuotaReservationResult { Ok = false, Code = "attachment_quota_exceeded", Http = 413, Scope = "l1", UsedBytes = l1Bytes, UsedFiles = l1Files, LimitBytes = options.L1HardMaxBytes, LimitFiles = options.L1HardMaxFiles };
        }
        else if (teamBytes > options.TeamHardMaxBytes || teamFiles > options.TeamHardMaxFiles)
        {
            s.RejectedReservationsTotal++;
            result = new AttachmentQuotaReservationResult { Ok = false, Code = "attachment_quota_exceeded", Http = 413, Scope = "team", UsedBytes = teamBytes, UsedFiles = teamFiles, LimitBytes = options.TeamHardMaxBytes, LimitFiles = options.TeamHardMaxFiles };
        }
        else
        {
            s.Reservations.RemoveAll(r => r.ReservationId == request.ReservationId);
            s.Reservations.Add(new AttachmentQuotaReservationRecord { ReservationId = request.ReservationId, L1Id = l1Id, AttachmentId = request.AttachmentId, Version = request.Version, Bytes = request.Bytes, Files = request.Files, CreatedAtMs = request.NowMs });
            s.UpdatedAtMs = request.NowMs;
            result = new AttachmentQuotaReservationResult { Ok = true, Code = "ok", Http = 200, Scope = "l1", UsedBytes = l1Bytes, UsedFiles = l1Files, LimitBytes = options.L1HardMaxBytes, LimitFiles = options.L1HardMaxFiles };
        }
        await _state.WriteStateAsync().ConfigureAwait(true);
        return result;
    }

    public async Task CommitAsync(string reservationId)
    {
        var s = _state.State;
        Normalize(s, TeamId);
        var reservation = s.Reservations.FirstOrDefault(r => r.ReservationId == reservationId);
        if (reservation is not null)
        {
            if (!s.L1.TryGetValue(reservation.L1Id, out var usage)) s.L1[reservation.L1Id] = usage = new AttachmentL1Usage();
            usage.Bytes += reservation.Bytes;
            usage.Files += reservation.Files;
            s.TeamBytes += reservation.Bytes;
            s.TeamFiles += reservation.Files;
            s.CommittedFilesTotal += reservation.Files;
            s.UpdatedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            s.Reservations.Remove(reservation);
            await _state.WriteStateAsync().ConfigureAwait(true);
        }
    }

    public async Task ReleaseAsync(string reservationId)
    {
        var s = _state.State;
        Normalize(s, TeamId);
        if (s.Reservations.RemoveAll(r => r.ReservationId == reservationId) > 0) await _state.WriteStateAsync().ConfigureAwait(true);
    }

    public async Task ReleaseUsageAsync(string l1Id, long bytes, int files)
    {
        var s = _state.State;
        Normalize(s, TeamId);
        var key = string.IsNullOrWhiteSpace(l1Id) ? "_root" : l1Id;
        if (s.L1.TryGetValue(key, out var usage))
        {
            usage.Bytes = Math.Max(0, usage.Bytes - Math.Max(0, bytes));
            usage.Files = Math.Max(0, usage.Files - Math.Max(0, files));
        }
        s.TeamBytes = Math.Max(0, s.TeamBytes - Math.Max(0, bytes));
        s.TeamFiles = Math.Max(0, s.TeamFiles - Math.Max(0, files));
        s.ReleasedFilesTotal += Math.Max(0, files);
        s.UpdatedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        await _state.WriteStateAsync().ConfigureAwait(true);
    }

    public async Task<AttachmentUsageSnapshot> GetUsageAsync()
    {
        var options = Options;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var s = _state.State;
        Normalize(s, TeamId);
        if (SweepExpired(s, options, now)) await _state.WriteStateAsync().ConfigureAwait(true);
        var snapshot = new AttachmentUsageSnapshot
        {
            TeamId = TeamId, TeamBytes = s.TeamBytes, TeamFiles = s.TeamFiles, ReservedBytes = s.Reservations.Sum(r => r.Bytes), ReservedFiles = s.Reservations.Sum(r => r.Files),
            TeamLimitBytes = options.TeamHardMaxBytes, TeamLimitFiles = options.TeamHardMaxFiles, UpdatedAtMs = s.UpdatedAtMs,
            CommittedFilesTotal = s.CommittedFilesTotal, ReleasedFilesTotal = s.ReleasedFilesTotal, RejectedReservationsTotal = s.RejectedReservationsTotal, ActiveReservations = s.Reservations.Count,
        };
        var softRatio = Math.Clamp(options.SoftThresholdRatio, 0.01, 1.0);
        snapshot.TeamHardLimitExceeded = snapshot.TeamBytes + snapshot.ReservedBytes > options.TeamHardMaxBytes || snapshot.TeamFiles + snapshot.ReservedFiles > options.TeamHardMaxFiles;
        snapshot.TeamSoftLimitExceeded = !snapshot.TeamHardLimitExceeded && (snapshot.TeamBytes + snapshot.ReservedBytes >= (long)(options.TeamHardMaxBytes * softRatio) || snapshot.TeamFiles + snapshot.ReservedFiles >= (int)(options.TeamHardMaxFiles * softRatio));
        if (snapshot.TeamHardLimitExceeded) snapshot.Alerts.Add("team_hard_limit_exceeded");
        else if (snapshot.TeamSoftLimitExceeded) snapshot.Alerts.Add("team_soft_limit_exceeded");
        foreach (var pair in s.L1.OrderBy(p => p.Key, StringComparer.Ordinal))
        {
            var reservedBytes = s.Reservations.Where(r => r.L1Id == pair.Key).Sum(r => r.Bytes);
            var reservedFiles = s.Reservations.Where(r => r.L1Id == pair.Key).Sum(r => r.Files);
            var totalBytes = pair.Value.Bytes + reservedBytes;
            var totalFiles = pair.Value.Files + reservedFiles;
            var item = new AttachmentL1UsageSnapshot
            {
                L1Id = pair.Key, Bytes = pair.Value.Bytes, Files = pair.Value.Files, ReservedBytes = reservedBytes, ReservedFiles = reservedFiles,
                LimitBytes = options.L1HardMaxBytes, LimitFiles = options.L1HardMaxFiles,
            };
            item.HardLimitExceeded = totalBytes > options.L1HardMaxBytes || totalFiles > options.L1HardMaxFiles;
            item.SoftLimitExceeded = !item.HardLimitExceeded && (totalBytes >= (long)(options.L1HardMaxBytes * softRatio) || totalFiles >= (int)(options.L1HardMaxFiles * softRatio));
            if (item.HardLimitExceeded) snapshot.Alerts.Add("l1_hard_limit_exceeded:" + pair.Key);
            else if (item.SoftLimitExceeded) snapshot.Alerts.Add("l1_soft_limit_exceeded:" + pair.Key);
            snapshot.L1.Add(item);
        }
        return snapshot;
    }
}

[GenerateSerializer]
public sealed class AttachmentQuarantineEntry
{
    [Id(0)] public string Role { get; set; } = "attachment";
    [Id(1)] public string AttachmentId { get; set; } = "";
    [Id(2)] public int Version { get; set; }
    [Id(3)] public string Sha256 { get; set; } = "";
    [Id(4)] public long Size { get; set; }
    [Id(5)] public string RelativePath { get; set; } = "";
    [Id(6)] public string QuarantinedRelativePath { get; set; } = "";
    [Id(7)] public string L1Id { get; set; } = "";
    [Id(8)] public string TaskId { get; set; } = "";
    [Id(9)] public string BlobRef { get; set; } = "";
    [Id(10)] public string Reason { get; set; } = "";
    [Id(11)] public long MovedAtMs { get; set; }
    [Id(12)] public long OriginalCreatedAtMs { get; set; }
    [Id(13)] public bool Restorable { get; set; } = true;
    [Id(14)] public string RunId { get; set; } = "";
}

[GenerateSerializer]
public sealed class AttachmentQuarantineManifest
{
    [Id(0)] public string RunId { get; set; } = "";
    [Id(1)] public string TeamId { get; set; } = "";
    [Id(2)] public long CreatedAtMs { get; set; }
    [Id(3)] public List<AttachmentQuarantineEntry> Entries { get; set; } = new();
    [Id(4)] public long RetentionMs { get; set; }
    [Id(5)] public long MaxBytes { get; set; }
}

public sealed class AttachmentQuarantinePurge
{
    public string RunId { get; set; } = "";
    public List<AttachmentQuarantineEntry> Entries { get; set; } = new();
    public List<AttachmentQuarantineEntry> Purged { get; set; } = new();
    public bool DryRun { get; set; }
    public long RemainingBytes { get; set; }
    public int RemainingCount { get; set; }
}

public sealed class AttachmentQuarantineStore
{
    private readonly TeamRegistryProvider _registry;
    private readonly AttachmentStorageOptions _options;
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };

    public AttachmentQuarantineStore(TeamRegistryProvider registry, AttachmentStorageOptions? options = null)
    {
        _registry = registry;
        _options = options ?? new AttachmentStorageOptions();
    }

    private string ContentRoot(string teamId, string? pinned)
    {
        var store = new FileAttachmentBlobStore(_registry) { Options = _options };
        return store.GetContentRoot(teamId, pinned);
    }

    private static string SafeCombine(string root, string relative)
    {
        var full = Path.GetFullPath(Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)));
        var prefix = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        if (!full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw AttachmentErrors.Fail("invalid_attachment", 400, "quarantine path escapes content root");
        return full;
    }

    private static void EnsureNoReparseChain(string root, string target)
    {
        var current = Path.GetFullPath(root);
        var rel = Path.GetRelativePath(current, target);
        foreach (var part in rel.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, part);
            if (!File.Exists(current) && !Directory.Exists(current)) break;
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw AttachmentErrors.Fail("invalid_attachment", 400, "quarantine path crosses a reparse point");
        }
    }

    private void EnsureDirectory(string root, string dir)
    {
        var full = Path.GetFullPath(dir);
        var prefix = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        if (!full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw AttachmentErrors.Fail("invalid_attachment", 400, "quarantine directory escapes content root");
        var current = Path.GetFullPath(root);
        foreach (var part in Path.GetRelativePath(current, full).Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, part);
            if (Directory.Exists(current)) { EnsureNoReparseChain(root, current); continue; }
            if (File.Exists(current)) throw AttachmentErrors.Fail("invalid_attachment", 400, "quarantine path component is not a directory");
            Directory.CreateDirectory(current);
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw AttachmentErrors.Fail("invalid_attachment", 400, "quarantine directory is a reparse point");
        }
    }

    private string RunDir(string root, string runId)
    {
        AttachmentGcIds.ValidateRunId(runId);
        return SafeCombine(root, "_quarantine/gc/" + runId);
    }

    private string ManifestPath(string root, string runId) => SafeCombine(RunDir(root, runId), "manifest.json");

    public AttachmentQuarantineManifest? ReadManifest(string teamId, string? pinned, string runId)
    {
        var root = ContentRoot(teamId, pinned);
        var path = ManifestPath(root, runId);
        if (!File.Exists(path)) return null;
        EnsureNoReparseChain(root, path);
        var manifest = JsonSerializer.Deserialize<AttachmentQuarantineManifest>(File.ReadAllText(path, Encoding.UTF8), Json);
        return manifest;
    }

    public List<AttachmentQuarantineManifest> ListManifests(string teamId, string? pinned)
    {
        var root = ContentRoot(teamId, pinned);
        var gcRoot = SafeCombine(root, "_quarantine/gc");
        var result = new List<AttachmentQuarantineManifest>();
        if (!Directory.Exists(gcRoot)) return result;
        if ((File.GetAttributes(gcRoot) & FileAttributes.ReparsePoint) != 0) throw AttachmentErrors.Fail("invalid_attachment", 400, "quarantine root is a reparse point");
        foreach (var dir in Directory.GetDirectories(gcRoot).OrderBy(d => d, StringComparer.Ordinal))
        {
            var runId = Path.GetFileName(dir);
            if (!AttachmentGcIds.IsSafeRunId(runId)) continue;
            var manifest = ReadManifest(teamId, pinned, runId);
            if (manifest is not null) result.Add(manifest);
        }
        return result;
    }

    private void WriteManifest(string root, AttachmentQuarantineManifest manifest)
    {
        var path = ManifestPath(root, manifest.RunId);
        EnsureDirectory(root, Path.GetDirectoryName(path)!);
        var temp = path + ".tmp-" + Guid.NewGuid().ToString("N");
        var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(manifest, Json));
        using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
        {
            stream.Write(bytes, 0, bytes.Length);
            stream.Flush(true);
        }
        File.Move(temp, path, overwrite: true);
    }

    private long QuarantinedBytes(List<AttachmentQuarantineManifest> manifests) => manifests.Sum(m => m.Entries.Sum(e => e.Size));

    private static string Sha256File(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        return Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
    }

    public async Task<AttachmentQuarantineEntry> MoveAttachmentAsync(string teamId, string? pinned, string runId, AttachmentStorageLocation location, string sha256, long size, string l1Id, string taskId, string blobRef, long originalCreatedAtMs, long nowMs, string reason)
    {
        var root = ContentRoot(teamId, pinned);
        var source = new FileAttachmentBlobStore(_registry) { Options = _options }.ResolvePhysicalPath(teamId, location.RelativePath, pinned);
        if (!File.Exists(source)) throw AttachmentErrors.Fail("attachment_missing", 410, "attachment blob missing");
        EnsureNoReparseChain(root, source);
        var manifests = ListManifests(teamId, pinned);
        if (QuarantinedBytes(manifests) + size > _options.QuarantineMaxBytes) throw AttachmentErrors.Fail("quarantine_limit_exceeded", 507, "attachment quarantine limit exceeded", retryable: true);
        var entry = new AttachmentQuarantineEntry
        {
            Role = "attachment", AttachmentId = location.AttachmentId, Version = location.Version, Sha256 = sha256, Size = size, RelativePath = location.RelativePath,
            QuarantinedRelativePath = "_quarantine/gc/" + runId + "/files/" + location.RelativePath, L1Id = l1Id ?? "", TaskId = taskId, BlobRef = blobRef,
            Reason = reason, MovedAtMs = nowMs, OriginalCreatedAtMs = originalCreatedAtMs, Restorable = true, RunId = runId,
        };
        var target = SafeCombine(root, entry.QuarantinedRelativePath);
        EnsureDirectory(root, Path.GetDirectoryName(target)!);
        if (File.Exists(target)) throw AttachmentErrors.Fail("invalid_attachment", 409, "quarantine target already exists");
        File.Move(source, target, overwrite: false);
        try
        {
            var manifest = manifests.FirstOrDefault(m => m.RunId == runId) ?? new AttachmentQuarantineManifest { RunId = runId, TeamId = teamId, CreatedAtMs = nowMs, RetentionMs = (long)_options.QuarantineRetention.TotalMilliseconds, MaxBytes = _options.QuarantineMaxBytes };
            manifest.Entries.Add(entry);
            WriteManifest(root, manifest);
        }
        catch
        {
            try { if (File.Exists(target) && !File.Exists(source)) File.Move(target, source, overwrite: false); } catch { }
            throw;
        }
        await Task.CompletedTask.ConfigureAwait(false);
        return entry;
    }

    public async Task<AttachmentQuarantineEntry> MoveStaleFileAsync(string teamId, string? pinned, string runId, string relativePath, long nowMs, string reason)
    {
        var root = ContentRoot(teamId, pinned);
        var source = SafeCombine(root, relativePath);
        if (!File.Exists(source)) throw AttachmentErrors.Fail("attachment_missing", 410, "stale file missing");
        EnsureNoReparseChain(root, source);
        var size = new FileInfo(source).Length;
        var manifests = ListManifests(teamId, pinned);
        if (QuarantinedBytes(manifests) + size > _options.QuarantineMaxBytes) throw AttachmentErrors.Fail("quarantine_limit_exceeded", 507, "attachment quarantine limit exceeded", retryable: true);
        var sha = Sha256File(source);
        var entry = new AttachmentQuarantineEntry
        {
            Role = "stale_file", AttachmentId = "", Version = 0, Sha256 = sha, Size = size, RelativePath = relativePath,
            QuarantinedRelativePath = "_quarantine/gc/" + runId + "/files/" + relativePath, Reason = reason, MovedAtMs = nowMs, Restorable = true, RunId = runId,
        };
        var target = SafeCombine(root, entry.QuarantinedRelativePath);
        EnsureDirectory(root, Path.GetDirectoryName(target)!);
        if (File.Exists(target)) throw AttachmentErrors.Fail("invalid_attachment", 409, "quarantine target already exists");
        File.Move(source, target, overwrite: false);
        try
        {
            var manifest = manifests.FirstOrDefault(m => m.RunId == runId) ?? new AttachmentQuarantineManifest { RunId = runId, TeamId = teamId, CreatedAtMs = nowMs, RetentionMs = (long)_options.QuarantineRetention.TotalMilliseconds, MaxBytes = _options.QuarantineMaxBytes };
            manifest.Entries.Add(entry);
            WriteManifest(root, manifest);
        }
        catch
        {
            try { if (File.Exists(target) && !File.Exists(source)) File.Move(target, source, overwrite: false); } catch { }
            throw;
        }
        await Task.CompletedTask.ConfigureAwait(false);
        return entry;
    }

    public async Task<AttachmentQuarantinePurge> PurgeAsync(string teamId, string? pinned, bool approve, bool dryRun, long nowMs, long? retentionMs = null)
    {
        var root = ContentRoot(teamId, pinned);
        var retention = retentionMs ?? (long)_options.QuarantineRetention.TotalMilliseconds;
        var result = new AttachmentQuarantinePurge { RunId = "purge-" + nowMs + "-" + Guid.NewGuid().ToString("N")[..8], DryRun = dryRun };
        foreach (var manifest in ListManifests(teamId, pinned))
        {
            var effectiveRetention = retentionMs ?? (manifest.RetentionMs > 0 ? manifest.RetentionMs : retention);
            var due = manifest.Entries.Where(e => approve || nowMs - e.MovedAtMs >= effectiveRetention).ToList();
            if (due.Count == 0) continue;
            if (dryRun) { result.Purged.AddRange(due); continue; }
            var purgedHere = new List<AttachmentQuarantineEntry>();
            foreach (var entry in due)
            {
                var physical = SafeCombine(root, entry.QuarantinedRelativePath);
                EnsureNoReparseChain(root, physical);
                if (File.Exists(physical)) File.Delete(physical);
                purgedHere.Add(entry);
                result.Purged.Add(entry);
            }
            manifest.Entries.RemoveAll(e => purgedHere.Contains(e));
            if (manifest.Entries.Count == 0)
            {
                var manifestPath = ManifestPath(root, manifest.RunId);
                if (File.Exists(manifestPath)) File.Delete(manifestPath);
                var runDir = RunDir(root, manifest.RunId);
                try { if (Directory.Exists(runDir)) Directory.Delete(runDir, true); } catch { }
            }
            else WriteManifest(root, manifest);
        }
        var remaining = dryRun ? ListManifests(teamId, pinned).Where(m => m.RunId != result.RunId).ToList() : ListManifests(teamId, pinned);
        if (dryRun)
        {
            var allBytes = QuarantinedBytes(remaining) - result.Purged.Sum(e => e.Size);
            result.RemainingBytes = Math.Max(0, allBytes);
            result.RemainingCount = remaining.Sum(m => m.Entries.Count) - result.Purged.Count;
        }
        else
        {
            result.RemainingBytes = QuarantinedBytes(remaining);
            result.RemainingCount = remaining.Sum(m => m.Entries.Count);
        }
        await Task.CompletedTask.ConfigureAwait(false);
        return result;
    }

    public List<AttachmentQuarantineEntry> AllEntries(string teamId, string? pinned) => ListManifests(teamId, pinned).SelectMany(m => m.Entries).ToList();
}

public static class AttachmentGcIds
{
    public static bool IsSafeRunId(string? value) => !string.IsNullOrEmpty(value) && value.Length <= 80 && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');
    public static string ValidateRunId(string? value)
    {
        if (!IsSafeRunId(value)) throw AttachmentErrors.Fail("invalid_attachment", 400, "invalid gc run id");
        return value!;
    }
}

public sealed class AttachmentSweepResult
{
    public string RunId { get; set; } = "";
    public bool DryRun { get; set; }
    public List<string> StaleTemp { get; set; } = new();
    public List<string> Orphans { get; set; } = new();
    public List<string> Quarantined { get; set; } = new();
    public List<string> Skipped { get; set; } = new();
    public List<string> Alerts { get; set; } = new();
}

public sealed class AttachmentMaintenanceService
{
    private readonly IGrainFactory _grains;
    private readonly TeamRegistryProvider _registry;
    private readonly TeamOpsBarrier? _barrier;
    private readonly AttachmentStorageOptions _options;
    private readonly Func<long> _now;
    private readonly AttachmentQuarantineStore _quarantine;
    private readonly Orleans.Serialization.Serializer? _serializer;

    public AttachmentMaintenanceService(IGrainFactory grains, TeamRegistryProvider registry, TeamOpsBarrier? barrier = null, AttachmentStorageOptions? options = null, Func<long>? nowMs = null, Orleans.Serialization.Serializer? serializer = null)
    {
        _grains = grains;
        _registry = registry;
        _barrier = barrier;
        _options = options ?? new AttachmentStorageOptions();
        _now = nowMs ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        _quarantine = new AttachmentQuarantineStore(registry, _options);
        _serializer = serializer;
    }

    private async Task RequireOperatorAsync(string teamId, DiscussionActor actor)
    {
        if (actor is null) throw AttachmentErrors.Fail("forbidden", 403, "actor required");
        if (actor.ActorKind == "user") return;
        TeamState team;
        try { team = await _grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync().ConfigureAwait(false); }
        catch { throw AttachmentErrors.Fail("forbidden", 403, "team authority unavailable"); }
        if (actor.ActorKind == "session" && !string.IsNullOrWhiteSpace(team.LeaderSessionId) && string.Equals(team.LeaderSessionId, actor.SessionId, StringComparison.Ordinal)) return;
        throw AttachmentErrors.Fail("forbidden", 403, "attachment maintenance requires owner or leader");
    }

    private async Task<IDisposable?> AcquireWriteAsync(string teamId)
    {
        if (_barrier is null) return null;
        return await _barrier.EnterWriteAsync(teamId, TeamOpsLimits.DefaultBarrierTimeoutMs).ConfigureAwait(false);
    }

    public async Task<AttachmentUsageSnapshot> GetUsageAsync(string teamId, DiscussionActor actor)
    {
        await RequireOperatorAsync(teamId, actor).ConfigureAwait(false);
        return await _grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key(teamId)).GetUsageAsync().ConfigureAwait(false);
    }

    public async Task<AttachmentQuarantinePurge> PurgeQuarantineAsync(string teamId, DiscussionActor actor, bool approve = false, bool dryRun = false)
    {
        await RequireOperatorAsync(teamId, actor).ConfigureAwait(false);
        using var lease = await AcquireWriteAsync(teamId).ConfigureAwait(false);
        return await _quarantine.PurgeAsync(teamId, null, approve, dryRun, _now()).ConfigureAwait(false);
    }

    public async Task<List<AttachmentQuarantineManifest>> ListQuarantineAsync(string teamId, DiscussionActor actor)
    {
        await RequireOperatorAsync(teamId, actor).ConfigureAwait(false);
        return _quarantine.ListManifests(teamId, null);
    }

    public async Task<AttachmentSweepResult> SweepStaleAsync(string teamId, DiscussionActor actor, IReadOnlyCollection<string> activeRelativePaths, bool dryRun = false)
    {
        await RequireOperatorAsync(teamId, actor).ConfigureAwait(false);
        var provided = (activeRelativePaths ?? Array.Empty<string>()).Where(p => !string.IsNullOrWhiteSpace(p)).Select(p => p.Replace('\\', '/').Trim('/')).ToList();
        if (provided.Count == 0) throw AttachmentErrors.Fail("attachment_sweep_active_set_required", 400, "activeRelativePaths must be non-empty");
        using var lease = await AcquireWriteAsync(teamId).ConfigureAwait(false);
        var now = _now();
        var authoritative = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (_serializer is not null)
        {
            foreach (var row in AttachmentMaintenanceMetadata.ReadRows(_registry, _serializer, teamId))
            {
                var state = row.State;
                if (state is null) continue;
                var paths = new[] { state.RelativePath }.Concat((state.Versions ?? new List<AttachmentVersionRecord>()).Select(v => v.RelativePath));
                foreach (var candidate in paths) if (!string.IsNullOrWhiteSpace(candidate)) authoritative.Add(candidate.Replace('\\', '/').Trim('/'));
            }
        }
        var missing = authoritative.Where(p => !provided.Any(x => string.Equals(x, p, StringComparison.OrdinalIgnoreCase))).OrderBy(p => p, StringComparer.Ordinal).ToList();
        if (missing.Count > 0) throw AttachmentErrors.Fail("attachment_sweep_active_set_incomplete", 400, "activeRelativePaths is missing metadata-referenced paths: " + string.Join(",", missing.Take(3)));
        var active = new HashSet<string>(provided.Concat(authoritative), StringComparer.OrdinalIgnoreCase);
        var result = new AttachmentSweepResult { RunId = "gc-" + now + "-" + Guid.NewGuid().ToString("N")[..8], DryRun = dryRun };
        var store = new FileAttachmentBlobStore(_registry) { Options = _options };
        var root = store.GetContentRoot(teamId, null);
        var tempTtl = (long)_options.TempFileTtl.TotalMilliseconds;
        var orphanGrace = (long)_options.OrphanGrace.TotalMilliseconds;
        foreach (var relative in EnumerateLayoutFiles(root))
        {
            var fileName = Path.GetFileName(relative);
            var isTemp = fileName.StartsWith('.') && fileName.Contains(".tmp", StringComparison.OrdinalIgnoreCase);
            var ageMs = now - new DateTimeOffset(File.GetLastWriteTimeUtc(SafePath(root, relative))).ToUnixTimeMilliseconds();
            string? reason = null;
            if (isTemp && ageMs >= tempTtl) reason = "stale_temp";
            else if (!isTemp && !active.Contains(relative) && ageMs >= orphanGrace) reason = "orphan";
            if (reason is null) continue;
            if (reason == "stale_temp") result.StaleTemp.Add(relative); else result.Orphans.Add(relative);
            if (dryRun) { result.Quarantined.Add(relative); continue; }
            try
            {
                _quarantine.MoveStaleFileAsync(teamId, null, result.RunId, relative, now, reason).GetAwaiter().GetResult();
                result.Quarantined.Add(relative);
            }
            catch (Exception ex)
            {
                var error = AttachmentErrors.Find(ex);
                if (error is not null && error.Code == "quarantine_limit_exceeded") { result.Skipped.Add(relative); if (!result.Alerts.Contains("quarantine_limit_exceeded")) result.Alerts.Add("quarantine_limit_exceeded"); }
                else if (error is not null && error.Code == "attachment_missing") { }
                else throw;
            }
        }
        return result;
    }

    private static string SafePath(string root, string relative)
    {
        var full = Path.GetFullPath(Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)));
        var prefix = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        if (!full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment path escapes content root");
        return full;
    }

    private static IEnumerable<string> EnumerateLayoutFiles(string root)
    {
        if (!Directory.Exists(root)) yield break;
        foreach (var top in Directory.GetDirectories(root).OrderBy(d => d, StringComparer.Ordinal))
        {
            var name = Path.GetFileName(top);
            if (name.StartsWith('.') || (File.GetAttributes(top) & FileAttributes.ReparsePoint) != 0) continue;
            if (name == "_quarantine") continue;
            if (name == "_root")
            {
                var teamDir = Path.Combine(top, "attachments", "team");
                foreach (var file in SafeFiles(teamDir)) yield return "_root/attachments/team/" + Path.GetFileName(file);
                continue;
            }
            var attachments = Path.Combine(top, "attachments");
            if (!Directory.Exists(attachments)) continue;
            foreach (var taskDir in Directory.GetDirectories(attachments).OrderBy(d => d, StringComparer.Ordinal))
            {
                if ((File.GetAttributes(taskDir) & FileAttributes.ReparsePoint) != 0) continue;
                var task = Path.GetFileName(taskDir);
                foreach (var file in SafeFiles(taskDir)) yield return name + "/attachments/" + task + "/" + Path.GetFileName(file);
            }
        }
    }

    private static IEnumerable<string> SafeFiles(string dir)
    {
        if (!Directory.Exists(dir)) yield break;
        foreach (var file in Directory.GetFiles(dir).OrderBy(f => f, StringComparer.Ordinal))
        {
            var attrs = File.GetAttributes(file);
            if ((attrs & FileAttributes.ReparsePoint) != 0) continue;
            yield return file;
        }
    }
}
