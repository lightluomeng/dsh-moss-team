using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Orleans;

namespace DshMossTeam.Platform;

public sealed class TeamOpsException : Exception
{
    public string Code { get; }
    public int HttpStatus { get; }
    public bool Retryable { get; }
    public TeamOpsException(string code, string message, int httpStatus = 400, bool retryable = false) : base(message)
    {
        Code = code;
        HttpStatus = httpStatus;
        Retryable = retryable;
    }
}

public static class TeamOpsLimits
{
    public const int DefaultBarrierTimeoutMs = 2000;
    public const int MaxBarrierTimeoutMs = 30000;
    public const int MaxManifestBytes = 1_048_576;
    public const int MaxBackupsPerTeam = 128;
    public const int DefaultBackupRetentionCount = 8;
    public const int MaxMaterialFiles = 1024;
    public const long MaxMaterialBytes = 32L * 1024 * 1024;
    public const int MaxExportJobsPerTeam = 128;
    public const int DefaultExportMaxRows = 1000;
    public const int MaxExportRows = 10000;
    public const long DefaultExportMaxBytes = 2L * 1024 * 1024;
    public const long MaxExportBytes = 32L * 1024 * 1024;
    public const long DefaultExportRetentionMs = 24L * 60 * 60 * 1000;
    public const long DefaultStagingStaleMs = 60L * 60 * 1000;
    public const long ExportLeaseMs = 30_000;
    public const int ExportMaxAttemptsDefault = 3;
}

public sealed class TeamOpsBarrier
{
    private sealed class Gate
    {
        public int ActiveWrites;
        public bool BarrierActive;
        public TaskCompletionSource? BarrierReleased;
        public TaskCompletionSource? WritesDrained;
    }

    private readonly ConcurrentDictionary<string, Gate> _gates = new(StringComparer.Ordinal);
    private Gate Get(string teamId) => _gates.GetOrAdd(teamId, _ => new Gate());

    public bool IsBarrierActive(string teamId) { var g = Get(teamId); lock (g) return g.BarrierActive; }
    public int ActiveWrites(string teamId) { var g = Get(teamId); lock (g) return g.ActiveWrites; }

    public async Task<IDisposable> EnterWriteAsync(string teamId, int timeoutMs = TeamOpsLimits.DefaultBarrierTimeoutMs, CancellationToken ct = default)
    {
        var gate = Get(teamId);
        var deadline = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Clamp(timeoutMs, 0, TeamOpsLimits.MaxBarrierTimeoutMs);
        while (true)
        {
            Task waitTask;
            lock (gate)
            {
                if (!gate.BarrierActive)
                {
                    gate.ActiveWrites++;
                    return new WriteLease(gate);
                }
                waitTask = gate.BarrierReleased!.Task;
            }
            var remaining = deadline - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (remaining <= 0) throw new TeamOpsException("backup_barrier_timeout", "team is under backup/restore barrier; retry later", 503, true);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromMilliseconds(remaining));
            try { await Task.WhenAny(waitTask, Task.Delay(Timeout.Infinite, timeoutCts.Token)).ConfigureAwait(false); }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new TeamOpsException("backup_barrier_timeout", "team is under backup/restore barrier; retry later", 503, true); }
            if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
        }
    }

    public async Task<T> WithWriteAsync<T>(string teamId, Func<Task<T>> action, int timeoutMs = TeamOpsLimits.DefaultBarrierTimeoutMs, CancellationToken ct = default)
    {
        using var lease = await EnterWriteAsync(teamId, timeoutMs, ct).ConfigureAwait(false);
        return await action().ConfigureAwait(false);
    }

    public async Task<IDisposable> EnterBarrierAsync(string teamId, int timeoutMs = TeamOpsLimits.DefaultBarrierTimeoutMs, CancellationToken ct = default)
    {
        var gate = Get(teamId);
        var deadline = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Clamp(timeoutMs, 0, TeamOpsLimits.MaxBarrierTimeoutMs);
        Task drainTask;
        lock (gate)
        {
            if (gate.BarrierActive) throw new TeamOpsException("backup_barrier_conflict", "another backup/restore barrier is active", 409, true);
            gate.BarrierActive = true;
            gate.BarrierReleased = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            if (gate.ActiveWrites == 0)
            {
                gate.WritesDrained = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                gate.WritesDrained.TrySetResult();
            }
            else gate.WritesDrained = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            drainTask = gate.WritesDrained.Task;
        }
        try
        {
            var remaining = deadline - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (remaining <= 0 && !drainTask.IsCompleted) throw new TeamOpsException("backup_barrier_timeout", "in-flight writes did not drain", 503, true);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromMilliseconds(Math.Max(0, remaining)));
            var completed = await Task.WhenAny(drainTask, Task.Delay(Timeout.Infinite, timeoutCts.Token)).ConfigureAwait(false);
            if (completed != drainTask)
            {
                if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
                throw new TeamOpsException("backup_barrier_timeout", "in-flight writes did not drain", 503, true);
            }
            return new BarrierLease(gate);
        }
        catch
        {
            ReleaseBarrier(gate);
            throw;
        }
    }

    private static void ReleaseBarrier(Gate gate)
    {
        TaskCompletionSource? released;
        lock (gate)
        {
            if (!gate.BarrierActive) return;
            gate.BarrierActive = false;
            released = gate.BarrierReleased;
            gate.BarrierReleased = null;
        }
        released?.TrySetResult();
    }

    private sealed class WriteLease : IDisposable
    {
        private Gate? _gate;
        public WriteLease(Gate gate) { _gate = gate; }
        public void Dispose()
        {
            var gate = Interlocked.Exchange(ref _gate, null);
            if (gate is null) return;
            lock (gate)
            {
                gate.ActiveWrites = Math.Max(0, gate.ActiveWrites - 1);
                if (gate.ActiveWrites == 0 && gate.WritesDrained is not null) gate.WritesDrained.TrySetResult();
            }
        }
    }

    private sealed class BarrierLease : IDisposable
    {
        private Gate? _gate;
        public BarrierLease(Gate gate) { _gate = gate; }
        public void Dispose()
        {
            var gate = Interlocked.Exchange(ref _gate, null);
            if (gate is not null) ReleaseBarrier(gate);
        }
    }
}

public sealed class TeamOpsBackupFile
{
    public string Path { get; set; } = string.Empty;
    public string Role { get; set; } = string.Empty;
    public long Bytes { get; set; }
    public string Sha256 { get; set; } = string.Empty;
    public string? RefId { get; set; }
    public string? AttachmentId { get; set; }
    public int? Version { get; set; }
    public string? RelativePath { get; set; }
    public string? L1Id { get; set; }
    public string? TaskId { get; set; }
    public string? ContentRootRelative { get; set; }
}

public sealed class TeamOpsBackupMaterial
{
    public string RefId { get; set; } = string.Empty;
    public string Strategy { get; set; } = "external-ref";
    public string? FilePath { get; set; }
    public string? RelativePath { get; set; }
    public long Bytes { get; set; }
    public string Sha256 { get; set; } = string.Empty;
    public bool Required { get; set; }
}

public sealed class TeamOpsBackupManifest
{
    public string ManifestVersion { get; set; } = "1.0.0";
    public string BackupId { get; set; } = string.Empty;
    public string TeamId { get; set; } = string.Empty;
    public long CreatedAtMs { get; set; }
    public string ContractVersion { get; set; } = "audit/ledger/outbox/v11";
    public int DbSchemaVersion { get; set; }
    public string Incarnation { get; set; } = string.Empty;
    public long SourceAuthoritySeq { get; set; }
    public long LeaderEpoch { get; set; }
    public long GrainRows { get; set; }
    public List<string> Tables { get; set; } = new();
    public Dictionary<string, long> GrainStateCounts { get; set; } = new(StringComparer.Ordinal);
    public List<TeamOpsBackupFile> Files { get; set; } = new();
    public List<TeamOpsBackupMaterial> Materials { get; set; } = new();
    public bool IncludesOutboxLedgerProof { get; set; } = true;
    public bool AttachmentManifestIncluded { get; set; }
    public string SnapshotMethod { get; set; } = "sqlite-online-backup";
    public string? Reason { get; set; }
}

public sealed class TeamOpsMaterialDeclaration
{
    public string RefId { get; set; } = string.Empty;
    public string RelativePath { get; set; } = string.Empty;
    public bool CopyIntoBackup { get; set; }
    public bool Required { get; set; }
}

public sealed class TeamOpsBackupRequest
{
    public string? BackupId { get; set; }
    public string? Reason { get; set; }
    public List<TeamOpsMaterialDeclaration> Materials { get; set; } = new();
}

public sealed class TeamOpsBackupSummary
{
    public string BackupId { get; set; } = string.Empty;
    public string TeamId { get; set; } = string.Empty;
    public long CreatedAtMs { get; set; }
    public int DbSchemaVersion { get; set; }
    public string Incarnation { get; set; } = string.Empty;
    public long SourceAuthoritySeq { get; set; }
    public int FileCount { get; set; }
    public long TotalBytes { get; set; }
}

public sealed class TeamOpsBackupVerification
{
    public string BackupId { get; set; } = string.Empty;
    public string TeamId { get; set; } = string.Empty;
    public bool Ok { get; set; }
    public bool CoreValid { get; set; }
    public bool Degraded { get; set; }
    public string State { get; set; } = "blocked";
    public List<string> Errors { get; set; } = new();
    public List<string> Warnings { get; set; } = new();
    public List<string> MissingMaterialRefs { get; set; } = new();
    public List<string> MissingAttachmentRefs { get; set; } = new();
    public bool DegradedAttachments { get; set; }
    public List<string> AttachmentWarnings { get; set; } = new();
    public TeamOpsBackupManifest? Manifest { get; set; }
}

public sealed class TeamOpsRestorePreview
{
    public string BackupId { get; set; } = string.Empty;
    public string TeamId { get; set; } = string.Empty;
    public bool CanApply { get; set; }
    public bool CoreValid { get; set; }
    public bool Degraded { get; set; }
    public string State { get; set; } = "blocked";
    public string ProposedIncarnation { get; set; } = string.Empty;
    public string? CurrentIncarnation { get; set; }
    public List<string> Errors { get; set; } = new();
    public List<string> Warnings { get; set; } = new();
}

public sealed class TeamOpsRestoreRequest
{
    public bool Confirm { get; set; }
    public string? ConfirmTeamId { get; set; }
    public int BarrierTimeoutMs { get; set; } = TeamOpsLimits.DefaultBarrierTimeoutMs;
}

public sealed class TeamOpsRecoveryState
{
    public string TeamId { get; set; } = string.Empty;
    public string Incarnation { get; set; } = string.Empty;
    public string PreviousIncarnation { get; set; } = string.Empty;
    public string BackupId { get; set; } = string.Empty;
    public long RestoredAtMs { get; set; }
    public bool DegradedMaterials { get; set; }
    public List<string> MaterialWarnings { get; set; } = new();
    public bool DegradedAttachments { get; set; }
    public List<string> AttachmentWarnings { get; set; } = new();
    public bool TokensInvalidated { get; set; } = true;
    public bool SnapshotRequired { get; set; } = true;
    public long TokensInvalidBeforeMs { get; set; }
    public long AuthorityCacheInvalidBeforeMs { get; set; }
    public string Phase { get; set; } = "active";
}

public sealed class TeamOpsRestoreResult
{
    public bool Applied { get; set; }
    public string BackupId { get; set; } = string.Empty;
    public string TeamId { get; set; } = string.Empty;
    public string Incarnation { get; set; } = string.Empty;
    public string PreviousIncarnation { get; set; } = string.Empty;
    public bool Degraded { get; set; }
    public bool DegradedAttachments { get; set; }
    public string State { get; set; } = "restored";
    public bool TokensInvalidated { get; set; }
    public bool SnapshotRequired { get; set; }
    public List<string> Warnings { get; set; } = new();
}

public sealed class TeamOpsContinuationDecision
{
    public bool Valid { get; set; }
    public bool SnapshotRequired { get; set; }
    public string Code { get; set; } = "ok";
    public string Incarnation { get; set; } = string.Empty;
}

public sealed class TeamOpsInventory
{
    public string TeamId { get; set; } = string.Empty;
    public long CapturedAtMs { get; set; }
    public int SchemaVersion { get; set; }
    public string Incarnation { get; set; } = string.Empty;
    public string LastShutdown { get; set; } = string.Empty;
    public string JournalMode { get; set; } = string.Empty;
    public long GrainRows { get; set; }
    public long WalSizeBytes { get; set; }
    public long DbSizeBytes { get; set; }
    public List<string> Tables { get; set; } = new();
    public Dictionary<string, long> GrainStateCounts { get; set; } = new(StringComparer.Ordinal);
    public List<int> MigrationVersions { get; set; } = new();
    public bool LegacyBoardDetected { get; set; }
}

public sealed class TeamOpsHealth
{
    public string TeamId { get; set; } = string.Empty;
    public string Status { get; set; } = "ready";
    public string Code { get; set; } = "ready";
    public bool Retryable { get; set; }
    public bool CoreReady { get; set; }
    public bool Degraded { get; set; }
    public string Reason { get; set; } = "ready";
    public bool BackupBarrierActive { get; set; }
    public bool LegacyBoardDetected { get; set; }
    public int SchemaVersion { get; set; }
    public string Incarnation { get; set; } = string.Empty;
    public TeamOpsRecoveryState? Recovery { get; set; }
}

public sealed class TeamOpsExportRequest
{
    public string CommandId { get; set; } = string.Empty;
    public string? ExportId { get; set; }
    public string Format { get; set; } = "jsonl";
    public int MaxRows { get; set; } = TeamOpsLimits.DefaultExportMaxRows;
    public long MaxBytes { get; set; } = TeamOpsLimits.DefaultExportMaxBytes;
    public int MaxAttempts { get; set; } = TeamOpsLimits.ExportMaxAttemptsDefault;
}

public sealed class TeamOpsExportJob
{
    public string ExportId { get; set; } = string.Empty;
    public string TeamId { get; set; } = string.Empty;
    public string CommandId { get; set; } = string.Empty;
    public string RequestHash { get; set; } = string.Empty;
    public string Format { get; set; } = "jsonl";
    public string State { get; set; } = "queued";
    public int Attempts { get; set; }
    public int MaxAttempts { get; set; } = TeamOpsLimits.ExportMaxAttemptsDefault;
    public int MaxRows { get; set; }
    public long MaxBytes { get; set; }
    public int RowCount { get; set; }
    public long Bytes { get; set; }
    public string? Sha256 { get; set; }
    public string? OutputFile { get; set; }
    public string? ErrorCode { get; set; }
    public bool Retryable { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long NextAttemptAtMs { get; set; }
    public long? CompletedAtMs { get; set; }
    public string? LeaseId { get; set; }
    public long? LeaseExpiresAtMs { get; set; }
}

public sealed class TeamOpsExportChunk
{
    public IReadOnlyList<string> Lines { get; set; } = Array.Empty<string>();
    public int NextOffset { get; set; }
    public bool HasMore { get; set; }
}

public interface ITeamOpsExportSource
{
    Task<TeamOpsExportChunk> ReadAsync(string teamId, int offset, int limit, CancellationToken cancellationToken = default);
}

public sealed class TeamOpsCleanupResult
{
    public int Removed { get; set; }
    public int Kept { get; set; }
    public int Protected { get; set; }
    public int Failed { get; set; }
    public List<string> RemovedIds { get; set; } = new();
}

public static class OpsSafePath
{
    private static readonly HashSet<string> ReservedDeviceNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
    };
    public static TeamOpsException Unsafe(string message = "unsafe path") => new("unsafe_path", message, 400);

    public static bool IsLinkOrReparse(string path)
    {
        try
        {
            var attrs = File.GetAttributes(path);
            if ((attrs & FileAttributes.ReparsePoint) != 0) return true;
            FileSystemInfo info = Directory.Exists(path) ? new DirectoryInfo(path) : new FileInfo(path);
            return info.LinkTarget is not null;
        }
        catch { return false; }
    }

    public static bool IsReservedDeviceName(string name)
    {
        var stem = name.Split('.')[0];
        return ReservedDeviceNames.Contains(stem);
    }

    public static string ValidateSafeId(string? value, string code, int max = 80)
    {
        var id = (value ?? "").Trim();
        if (id.Length == 0 || id.Length > max || !id.All(c => c <= 127) || !Regex.IsMatch(id, "^[A-Za-z0-9][A-Za-z0-9._-]*$") || id.Contains("..", StringComparison.Ordinal) || id.EndsWith(".", StringComparison.Ordinal) || IsReservedDeviceName(id))
            throw new TeamOpsException(code, "invalid identifier", 400);
        return id;
    }

    public static string ValidateRelativePath(string? relative, bool allowUnicode = true)
    {
        var text = (relative ?? "").Trim().Normalize(NormalizationForm.FormC);
        if (text.Length == 0 || text.Length > 512 || text.StartsWith("/", StringComparison.Ordinal) || text.StartsWith("\\", StringComparison.Ordinal) || text.Contains(':')) throw Unsafe("invalid relative path");
        var segments = text.Split(new[] { '/', '\\' });
        foreach (var segment in segments)
        {
            if (segment.Length == 0 || segment == "." || segment == ".." || segment.Any(char.IsControl) || segment.EndsWith(' ') || segment.EndsWith('.')) throw Unsafe("invalid relative path segment");
            if (!allowUnicode && segment.Any(c => c > 127)) throw Unsafe("non-ascii path segment");
            if (segment.Any(c => c is '<' or '>' or '"' or '|' or '?' or '*')) throw Unsafe("invalid path character");
            if (IsReservedDeviceName(segment)) throw Unsafe("reserved device name");
        }
        return string.Join("/", segments);
    }

    public static string NoLinkPath(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) throw Unsafe("empty path");
        var full = Path.GetFullPath(path);
        var root = Path.GetPathRoot(full);
        if (string.IsNullOrEmpty(root)) throw Unsafe("path has no root");
        var rest = full.Substring(root.Length).Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
        var current = root;
        foreach (var part in rest)
        {
            if (part == "." || part == ".." || part.Any(char.IsControl) || part.Contains(':')) throw Unsafe("invalid path segment");
            current = Path.Combine(current, part);
            if (File.Exists(current) || Directory.Exists(current))
            {
                if (IsLinkOrReparse(current)) throw Unsafe("reparse point or symlink is not allowed");
            }
        }
        return full;
    }

    public static string EnsureDirectory(string path)
    {
        var full = NoLinkPath(path);
        if (File.Exists(full) && !Directory.Exists(full)) throw Unsafe("path is not a directory");
        if (!Directory.Exists(full)) Directory.CreateDirectory(full);
        NoLinkPath(full);
        if (!Directory.Exists(full) || IsLinkOrReparse(full)) throw Unsafe("directory unavailable");
        return full;
    }

    public static string EnsureChildDirectory(string parent, string name)
    {
        ValidateRelativePath(name, allowUnicode: true);
        if (name.Contains('/') || name.Contains('\\')) throw Unsafe("invalid child name");
        var parentFull = EnsureDirectory(parent);
        return EnsureDirectory(Path.Combine(parentFull, name));
    }

    public static bool IsWithin(string root, string fullPath)
    {
        var rootFull = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var candidate = Path.GetFullPath(fullPath);
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        return string.Equals(candidate, rootFull, comparison) || candidate.StartsWith(rootFull + Path.DirectorySeparatorChar, comparison);
    }

    public static string ResolveRegularFile(string root, string relative)
    {
        var rootFull = EnsureDirectory(root);
        var normalized = ValidateRelativePath(relative, allowUnicode: true);
        var parts = normalized.Split('/');
        var current = rootFull;
        for (var i = 0; i < parts.Length; i++)
        {
            var next = Path.Combine(current, parts[i]);
            if (i < parts.Length - 1)
            {
                if (!Directory.Exists(next)) throw new FileNotFoundException("directory missing");
                if (IsLinkOrReparse(next)) throw Unsafe("intermediate path is a link or junction");
                current = next;
            }
            else
            {
                if (Directory.Exists(next) || !File.Exists(next)) throw new FileNotFoundException("regular file missing");
                NoLinkPath(next);
                if (IsLinkOrReparse(next)) throw Unsafe("file is a link or reparse point");
                var full = Path.GetFullPath(next);
                if (!IsWithin(rootFull, full)) throw Unsafe("path escapes root");
                return full;
            }
            if (!IsWithin(rootFull, Path.GetFullPath(current))) throw Unsafe("path escapes root");
        }
        throw Unsafe("invalid file path");
    }

    public static string ResolveWorkspaceFile(string workspaceRoot, string relative)
    {
        var rootFull = EnsureDirectory(workspaceRoot);
        if (IsLinkOrReparse(rootFull)) throw Unsafe("workspace root is a link");
        return ResolveRegularFile(rootFull, relative);
    }

    public static string ResolveExistingChildDirectory(string parent, string name)
    {
        ValidateSafeId(name, "invalid_path");
        var parentFull = EnsureDirectory(parent);
        var full = Path.GetFullPath(Path.Combine(parentFull, name));
        if (!IsWithin(parentFull, full)) throw Unsafe("unsafe child directory");
        if (IsLinkOrReparse(full)) throw Unsafe("child directory is a link or reparse point");
        if (!Directory.Exists(full)) throw new DirectoryNotFoundException("child directory missing");
        NoLinkPath(full);
        return full;
    }

    public static void AtomicWriteBytes(string directory, string fileName, byte[] bytes)
    {
        ValidateRelativePath(fileName, allowUnicode: false);
        if (fileName.Contains('/') || fileName.Contains('\\')) throw Unsafe("invalid file name");
        var dir = EnsureDirectory(directory);
        var target = Path.Combine(dir, fileName);
        if (!IsWithin(dir, target)) throw Unsafe("target escapes directory");
        if (File.Exists(target) && IsLinkOrReparse(target)) throw Unsafe("target is a link or reparse point");
        var temp = Path.Combine(dir, ".tmp-" + Guid.NewGuid().ToString("N"));
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            NoLinkPath(temp);
            if (File.Exists(target) && IsLinkOrReparse(target)) throw Unsafe("target is a link or reparse point");
            File.Move(temp, target, true);
            NoLinkPath(target);
            if (!File.Exists(target) || IsLinkOrReparse(target)) throw Unsafe("target verification failed");
        }
        catch
        {
            try { if (File.Exists(temp) && !IsLinkOrReparse(temp)) File.Delete(temp); } catch { }
            throw;
        }
    }

    public static void SafeMoveFile(string tempPath, string directory, string fileName)
    {
        ValidateRelativePath(fileName, allowUnicode: false);
        if (fileName.Contains('/') || fileName.Contains('\\')) throw Unsafe("invalid file name");
        var dir = EnsureDirectory(directory);
        var tempFull = NoLinkPath(tempPath);
        if (!IsWithin(dir, tempFull) || !File.Exists(tempFull) || IsLinkOrReparse(tempFull)) throw Unsafe("unsafe temp file");
        var target = Path.Combine(dir, fileName);
        if (!IsWithin(dir, target)) throw Unsafe("target escapes directory");
        if (File.Exists(target) && IsLinkOrReparse(target)) throw Unsafe("target is a link");
        File.Move(tempFull, target, true);
        NoLinkPath(target);
        if (!File.Exists(target) || IsLinkOrReparse(target) || !IsWithin(dir, target)) throw Unsafe("target verification failed");
    }

    public static void SafeDeleteFile(string path)
    {
        var full = NoLinkPath(path);
        if (File.Exists(full))
        {
            if (IsLinkOrReparse(full)) throw Unsafe("refusing to delete link");
            File.Delete(full);
        }
    }

    public static void SafeDeleteDirectory(string path)
    {
        var full = NoLinkPath(path);
        if (Directory.Exists(full))
        {
            if (IsLinkOrReparse(full)) throw Unsafe("refusing to delete link");
            Directory.Delete(full, true);
        }
    }
}

public sealed class TeamOpsService
{
    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        WriteIndented = false
    };
    private static readonly Regex SafeId = new("^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$", RegexOptions.Compiled);
    private readonly TeamDatabaseManager _databases;
    private readonly TeamRegistryProvider? _registry;
    private readonly DshMossTeamOptions _options;
    private readonly IGrainFactory? _grains;
    private readonly ITeamOpsExportSource? _exportSource;
    private readonly Func<long> _nowMs;
    private readonly Orleans.Serialization.Serializer? _serializer;
    public TeamOpsBarrier Barrier { get; }
    public Action<string>? RestoreFaultInjector { get; set; }
    public string? LastRollbackError { get; private set; }

    public TeamOpsService(TeamDatabaseManager databases, TeamRegistryProvider? registry, DshMossTeamOptions options, TeamOpsBarrier? barrier = null, IGrainFactory? grains = null, ITeamOpsExportSource? exportSource = null, Func<long>? nowMs = null, Orleans.Serialization.Serializer? serializer = null)
    {
        _databases = databases;
        _registry = registry;
        _options = options;
        _grains = grains;
        _exportSource = exportSource;
        _nowMs = nowMs ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        _serializer = serializer;
        Barrier = barrier ?? new TeamOpsBarrier();
    }

    private string BackupBase => string.IsNullOrWhiteSpace(_options.BackupDirectory) ? TeamPathPolicy.DefaultBackupDirectory() : TeamPathPolicy.NormalizePath(_options.BackupDirectory!);
    private string BaseRoot() => OpsSafePath.EnsureDirectory(BackupBase);
    private string OpsRoot(string teamId) => OpsSafePath.EnsureChildDirectory(OpsSafePath.EnsureChildDirectory(BaseRoot(), SafeTeam(teamId)), "ops");
    private string BackupsRoot(string teamId) => OpsSafePath.EnsureChildDirectory(OpsRoot(teamId), "backups");
    private string ExportsRoot(string teamId) => OpsSafePath.EnsureChildDirectory(OpsRoot(teamId), "exports");
    private string RecoveryPath(string teamId) => Path.Combine(OpsRoot(teamId), "recovery.json");
    private static string SafeTeam(string teamId) => OpsSafePath.ValidateSafeId(TeamPathPolicy.ValidateTeamId(teamId), "invalid_team_id", 64);
    private static string ValidateId(string? value, string code, int max = 80)
    {
        return OpsSafePath.ValidateSafeId(value, code, max);
    }
    private void RequireTeam(string teamId)
    {
        SafeTeam(teamId);
        if (_registry is not null && !_registry.Current.TryGet(teamId, out _)) throw new TeamOpsException("unknown_team", "unknown team", 404);
    }
    private TeamRegistration Registration(string teamId)
    {
        if (_registry is not null && _registry.Current.TryGet(teamId, out var registration)) return registration;
        throw new TeamOpsException("unknown_team", "unknown team", 404);
    }
    private static string Sha256File(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        return Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
    }
    private static void AtomicWriteText(string path, string text)
    {
        var dir = Path.GetDirectoryName(path) ?? throw OpsSafePath.Unsafe("invalid directory");
        var name = Path.GetFileName(path);
        OpsSafePath.AtomicWriteBytes(dir, name, new UTF8Encoding(false).GetBytes(text));
    }
    private static string ResolveSafe(string root, string relative) => OpsSafePath.ResolveRegularFile(root, relative);
    private static SqliteConnection OpenReadOnly(string path)
    {
        var cs = new SqliteConnectionStringBuilder { DataSource = path, Mode = SqliteOpenMode.ReadOnly, Pooling = false, Cache = SqliteCacheMode.Private }.ToString();
        return new SqliteConnection(cs);
    }

    public async Task<TeamOpsInventory> GetInventoryAsync(string teamId, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        var db = await _databases.GetOrOpenAsync(teamId, ct).ConfigureAwait(false);
        var diag = await db.GetDiagnosticsAsync(ct).ConfigureAwait(false);
        var inventory = new TeamOpsInventory
        {
            TeamId = teamId, CapturedAtMs = _nowMs(), SchemaVersion = diag.SchemaVersion, Incarnation = diag.Incarnation, LastShutdown = diag.LastShutdown,
            JournalMode = diag.JournalMode, GrainRows = diag.GrainRows, WalSizeBytes = diag.WalSizeBytes, DbSizeBytes = diag.DbSizeBytes
        };
        await using var conn = OpenReadOnly(db.DbPath);
        await conn.OpenAsync(ct).ConfigureAwait(false);
        await using (var cmd = conn.CreateCommand())
        {
            cmd.CommandText = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name";
            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false)) inventory.Tables.Add(reader.GetString(0));
        }
        if (inventory.Tables.Contains("grain_state"))
        {
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT state_name, COUNT(*) FROM grain_state GROUP BY state_name ORDER BY state_name";
            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false)) inventory.GrainStateCounts[reader.GetString(0)] = reader.GetInt64(1);
        }
        if (inventory.Tables.Contains("schema_migrations"))
        {
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT version FROM schema_migrations ORDER BY version";
            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false)) inventory.MigrationVersions.Add(reader.GetInt32(0));
        }
        if (_registry is not null && _registry.Current.TryGet(teamId, out var registration) && !string.IsNullOrWhiteSpace(registration.WorkspaceRoot))
        {
            var legacy = Path.Combine(registration.WorkspaceRoot, ".moss-team");
            inventory.LegacyBoardDetected = new[] { "tasks.jsonl", "tasks.meta.json", "tasks.archived.jsonl" }.Any(f => File.Exists(Path.Combine(legacy, f)));
        }
        return inventory;
    }

    public async Task<TeamOpsBackupManifest> CreateBackupAsync(string teamId, TeamOpsBackupRequest? request = null, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        request ??= new TeamOpsBackupRequest();
        var now = _nowMs();
        var backupId = request.BackupId is null ? "bk-" + now.ToString("yyyyMMddHHmmssfff") + "-" + Guid.NewGuid().ToString("N")[..8] : ValidateId(request.BackupId, "invalid_backup_id");
        if (request.Materials.Count > TeamOpsLimits.MaxMaterialFiles) throw new TeamOpsException("backup_material_limit", "too many materials", 413);
        var root = BackupsRoot(teamId);
        Directory.CreateDirectory(root);
        var finalDir = Path.Combine(root, backupId);
        if (Directory.Exists(finalDir) || File.Exists(finalDir)) throw new TeamOpsException("backup_exists", "backup id already exists", 409);
        var staging = Path.Combine(root, ".staging-" + backupId + "-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(staging);
        var barrier = await Barrier.EnterBarrierAsync(teamId, TeamOpsLimits.DefaultBarrierTimeoutMs, ct).ConfigureAwait(false);
        try
        {
            var db = await _databases.GetOrOpenAsync(teamId, ct).ConfigureAwait(false);
            var inventory = await GetInventoryAsync(teamId, ct).ConfigureAwait(false);
            var dbSnapshot = Path.Combine(staging, "team.sqlite");
            var srcCs = new SqliteConnectionStringBuilder { DataSource = db.DbPath, Mode = SqliteOpenMode.ReadOnly, Pooling = false, Cache = SqliteCacheMode.Private }.ToString();
            await using (var source = new SqliteConnection(srcCs))
            await using (var dest = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbSnapshot, Mode = SqliteOpenMode.ReadWriteCreate, Pooling = false, Cache = SqliteCacheMode.Private }.ToString()))
            {
                await source.OpenAsync(ct).ConfigureAwait(false);
                await dest.OpenAsync(ct).ConfigureAwait(false);
                source.BackupDatabase(dest);
            }
            var integrity = await CheckDatabaseAsync(dbSnapshot, teamId, ct).ConfigureAwait(false);
            if (integrity.Errors.Count > 0) throw new TeamOpsException("backup_integrity_failed", string.Join(",", integrity.Errors), 500);
            var authSeq = 0L;
            var leaderEpoch = 0L;
            var stateIncarnation = inventory.Incarnation;
            if (_grains is not null)
            {
                var team = await _grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync().ConfigureAwait(true);
                authSeq = team.AuthoritySeq;
                leaderEpoch = team.LeaderEpoch;
                if (!string.IsNullOrEmpty(team.Incarnation)) stateIncarnation = team.Incarnation;
            }
            var manifest = new TeamOpsBackupManifest
            {
                BackupId = backupId, TeamId = teamId, CreatedAtMs = now, DbSchemaVersion = inventory.SchemaVersion, Incarnation = stateIncarnation,
                SourceAuthoritySeq = authSeq, LeaderEpoch = leaderEpoch, GrainRows = inventory.GrainRows, Tables = inventory.Tables.ToList(),
                GrainStateCounts = new Dictionary<string, long>(inventory.GrainStateCounts, StringComparer.Ordinal),
                Files = new List<TeamOpsBackupFile> { new() { Path = "team.sqlite", Role = "team_db", Bytes = new FileInfo(dbSnapshot).Length, Sha256 = Sha256File(dbSnapshot) } },
                Reason = string.IsNullOrWhiteSpace(request.Reason) ? null : request.Reason!.Trim()[..Math.Min(request.Reason!.Trim().Length, 120)]
            };
            var registration = Registration(teamId);
            var workspaceRoot = registration.WorkspaceRoot;
            for (var i = 0; i < request.Materials.Count; i++)
            {
                var declaration = request.Materials[i];
                var refId = ValidateId(declaration.RefId, "invalid_material_ref");
                if (manifest.Materials.Any(m => m.RefId == refId)) throw new TeamOpsException("invalid_material_ref", "duplicate material refId", 400);
                if (string.IsNullOrWhiteSpace(workspaceRoot)) throw new TeamOpsException("workspace_unavailable", "workspace root unavailable", 400);
                var relative = OpsSafePath.ValidateRelativePath(declaration.RelativePath, allowUnicode: true);
                string sourcePath;
                try { sourcePath = OpsSafePath.ResolveWorkspaceFile(workspaceRoot, relative); }
                catch (FileNotFoundException) { throw new TeamOpsException("backup_material_unavailable", "declared material is missing", 409); }
                catch (DirectoryNotFoundException) { throw new TeamOpsException("backup_material_unavailable", "declared material is missing", 409); }
                var materialRelative = "materials/" + i.ToString("D4") + ".bin";
                var materialPath = Path.Combine(staging, "materials", i.ToString("D4") + ".bin");
                var (sha, bytes) = CopyHashMaterial(workspaceRoot, sourcePath, declaration.CopyIntoBackup ? materialPath : null);
                if (declaration.CopyIntoBackup)
                {
                    var copied = OpsSafePath.ResolveRegularFile(staging, materialRelative);
                    if (new FileInfo(copied).Length != bytes || !string.Equals(Sha256File(copied), sha, StringComparison.Ordinal)) throw OpsSafePath.Unsafe("material copy verification failed");
                    manifest.Files.Add(new TeamOpsBackupFile { Path = materialRelative, Role = "material", Bytes = bytes, Sha256 = sha, RefId = refId });
                    manifest.Materials.Add(new TeamOpsBackupMaterial { RefId = refId, Strategy = "included", FilePath = materialRelative, Bytes = bytes, Sha256 = sha, Required = declaration.Required });
                }
                else manifest.Materials.Add(new TeamOpsBackupMaterial { RefId = refId, Strategy = "external-ref", RelativePath = relative, Bytes = bytes, Sha256 = sha, Required = declaration.Required });
            }
        if (_registry is not null) AttachmentBackupSupport.CopyIntoBackup(_registry, teamId, staging, manifest, ct, _serializer);
            var manifestJson = JsonSerializer.Serialize(manifest, Json);
            if (Encoding.UTF8.GetByteCount(manifestJson) > TeamOpsLimits.MaxManifestBytes) throw new TeamOpsException("backup_manifest_too_large", "manifest too large", 413);
            AtomicWriteText(Path.Combine(staging, "manifest.json"), manifestJson);
            Directory.Move(staging, finalDir);
            OpsSafePath.NoLinkPath(finalDir);
            if (!Directory.Exists(finalDir) || OpsSafePath.IsLinkOrReparse(finalDir)) throw OpsSafePath.Unsafe("backup directory verification failed");
            return manifest;
        }
        catch
        {
            try { if (Directory.Exists(staging)) Directory.Delete(staging, true); } catch { }
            throw;
        }
        finally { barrier.Dispose(); }
    }

    private static (string Sha256, long Bytes) CopyHashMaterial(string workspaceRoot, string sourcePath, string? destinationPath)
    {
        var rootFull = OpsSafePath.EnsureDirectory(workspaceRoot);
        var checkPath = OpsSafePath.NoLinkPath(sourcePath);
        if (!OpsSafePath.IsWithin(rootFull, checkPath) || OpsSafePath.IsLinkOrReparse(checkPath)) throw OpsSafePath.Unsafe("material is outside workspace or is a link");
        var before = new FileInfo(checkPath);
        if (!before.Exists || (before.Attributes & FileAttributes.Directory) != 0) throw new TeamOpsException("backup_material_unavailable", "declared material is missing", 409);
        if (before.Length > TeamOpsLimits.MaxMaterialBytes) throw new TeamOpsException("backup_material_limit", "material too large", 413);
        FileStream? dest = null;
        try
        {
            if (destinationPath is not null)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(destinationPath)!);
                dest = new FileStream(destinationPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            }
            using var source = new FileStream(checkPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (OpsSafePath.IsLinkOrReparse(checkPath)) throw OpsSafePath.Unsafe("material is a link");
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var buffer = new byte[81920];
            long total = 0;
            while (true)
            {
                var read = source.Read(buffer, 0, buffer.Length);
                if (read <= 0) break;
                total += read;
                if (total > TeamOpsLimits.MaxMaterialBytes) throw new TeamOpsException("backup_material_limit", "material too large", 413);
                hash.AppendData(buffer, 0, read);
                if (dest is not null) dest.Write(buffer, 0, read);
            }
            dest?.Flush(true);
            if (OpsSafePath.IsLinkOrReparse(checkPath)) throw OpsSafePath.Unsafe("material changed to a link");
            var after = new FileInfo(checkPath);
            if (!after.Exists || after.Length != total) throw OpsSafePath.Unsafe("material changed while reading");
            var digest = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
            return (digest, total);
        }
        catch (FileNotFoundException) { throw new TeamOpsException("backup_material_unavailable", "declared material is missing", 409); }
        finally { dest?.Dispose(); }
    }

    private async Task<(bool CoreValid, List<string> Errors, TeamOpsBackupManifest? Manifest, string? DbPath)> ReadAndVerifyCoreAsync(string teamId, string backupId, CancellationToken ct)
    {
        var errors = new List<string>();
        string dir;
        try { dir = OpsSafePath.ResolveExistingChildDirectory(BackupsRoot(teamId), ValidateId(backupId, "invalid_backup_id")); }
        catch (TeamOpsException) { return (false, new List<string> { "unsafe_path" }, null, null); }
        catch (IOException) { return (false, new List<string> { "manifest_missing" }, null, null); }
        string manifestPath;
        try { manifestPath = OpsSafePath.ResolveRegularFile(dir, "manifest.json"); }
        catch (TeamOpsException) { return (false, new List<string> { "unsafe_path" }, null, null); }
        catch (IOException) { return (false, new List<string> { "manifest_missing" }, null, null); }
        TeamOpsBackupManifest? manifest;
        try
        {
            var info = new FileInfo(manifestPath);
            if (info.Length > TeamOpsLimits.MaxManifestBytes) return (false, new List<string> { "manifest_too_large" }, null, null);
            manifest = JsonSerializer.Deserialize<TeamOpsBackupManifest>(File.ReadAllText(manifestPath), Json);
        }
        catch { return (false, new List<string> { "manifest_invalid" }, null, null); }
        if (manifest is null) return (false, new List<string> { "manifest_invalid" }, null, null);
        if (!string.Equals(manifest.TeamId, teamId, StringComparison.Ordinal)) errors.Add("backup_team_mismatch");
        if (!string.Equals(manifest.BackupId, backupId, StringComparison.Ordinal)) errors.Add("backup_id_mismatch");
        if (manifest.DbSchemaVersion != TeamDatabase.CurrentSchemaVersion) errors.Add("backup_schema_incompatible");
        var teamDbFile = manifest.Files.FirstOrDefault(f => f.Role == "team_db");
        if (teamDbFile is null) errors.Add("backup_core_missing:team_db");
        else
        {
            string dbPath;
            try { dbPath = OpsSafePath.ResolveRegularFile(dir, teamDbFile.Path); }
            catch (TeamOpsException) { errors.Add("backup_core_invalid_path"); dbPath = ""; }
            catch (IOException) { errors.Add("backup_core_missing:team_db"); dbPath = ""; }
            if (dbPath.Length == 0) { }
            else if (!File.Exists(dbPath)) errors.Add("backup_core_missing:team_db");
            else
            {
                var info = new FileInfo(dbPath);
                if (info.Length != teamDbFile.Bytes) errors.Add("backup_core_hash_mismatch:team_db");
                else if (!string.Equals(Sha256File(dbPath), teamDbFile.Sha256, StringComparison.OrdinalIgnoreCase)) errors.Add("backup_core_hash_mismatch:team_db");
                else
                {
                    var check = await CheckDatabaseAsync(dbPath, teamId, ct).ConfigureAwait(false);
                    errors.AddRange(check.Errors);
                    if (check.SchemaVersion != manifest.DbSchemaVersion) errors.Add("backup_schema_mismatch");
                }
            }
        }
        return (errors.Count == 0, errors, manifest, dir);
    }

    private async Task<(List<string> Errors, int SchemaVersion)> CheckDatabaseAsync(string dbPath, string teamId, CancellationToken ct)
    {
        var errors = new List<string>();
        var schemaVersion = 0;
        try
        {
            await using var conn = OpenReadOnly(dbPath);
            await conn.OpenAsync(ct).ConfigureAwait(false);
            await using (var cmd = conn.CreateCommand())
            {
                cmd.CommandText = "PRAGMA integrity_check";
                var result = (await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false))?.ToString() ?? "";
                if (!string.Equals(result, "ok", StringComparison.OrdinalIgnoreCase)) errors.Add("backup_integrity_failed");
            }
            await using (var cmd = conn.CreateCommand())
            {
                cmd.CommandText = "PRAGMA foreign_key_check";
                await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
                if (await reader.ReadAsync(ct).ConfigureAwait(false)) errors.Add("backup_foreign_key_failed");
            }
            foreach (var table in new[] { "grain_state", "schema_migrations", "team_meta" })
            {
                await using var cmd = conn.CreateCommand();
                cmd.CommandText = "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=$name";
                cmd.Parameters.AddWithValue("$name", table);
                var count = Convert.ToInt64(await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false) ?? 0L);
                if (count == 0) errors.Add("backup_core_missing:" + table);
            }
            if (errors.Count == 0)
            {
                await using (var cmd = conn.CreateCommand())
                {
                    cmd.CommandText = "SELECT team_id, schema_version FROM team_meta LIMIT 1";
                    await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
                    if (!await reader.ReadAsync(ct).ConfigureAwait(false)) errors.Add("backup_team_meta_missing");
                    else
                    {
                        if (!string.Equals(reader.GetString(0), teamId, StringComparison.OrdinalIgnoreCase)) errors.Add("backup_team_mismatch");
                        schemaVersion = reader.GetInt32(1);
                    }
                }
                await using (var cmd = conn.CreateCommand())
                {
                    cmd.CommandText = "SELECT COALESCE(MAX(version),0) FROM schema_migrations";
                    var maxVersion = Convert.ToInt32(await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false) ?? 0);
                    if (maxVersion != schemaVersion) errors.Add("backup_schema_mismatch");
                }
                if (schemaVersion != TeamDatabase.CurrentSchemaVersion) errors.Add("backup_schema_incompatible");
            }
        }
        catch { errors.Add("backup_db_unreadable"); }
        return (errors.Distinct(StringComparer.Ordinal).ToList(), schemaVersion);
    }

    public async Task<TeamOpsBackupVerification> VerifyBackupAsync(string teamId, string backupId, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        backupId = ValidateId(backupId, "invalid_backup_id");
        var result = new TeamOpsBackupVerification { BackupId = backupId, TeamId = teamId };
        var (coreValid, errors, manifest, dir) = await ReadAndVerifyCoreAsync(teamId, backupId, ct).ConfigureAwait(false);
        result.CoreValid = coreValid;
        result.Errors = errors;
        result.Manifest = manifest;
        if (manifest is null || dir is null)
        {
            result.Ok = false; result.State = "blocked"; return result;
        }
        if (!manifest.AttachmentManifestIncluded)
        {
            result.DegradedAttachments = true;
            result.Warnings.Add("attachment_manifest_missing");
            result.AttachmentWarnings.Add("attachment_manifest_missing");
        }
        else if (manifest.Files.Any(f => f.Role == "attachment"))
        {
            AttachmentExportVerification? exportVerification = null;
            try { exportVerification = await AttachmentExportPackager.VerifyAsync(Path.Combine(dir, "attachment-export"), ct).ConfigureAwait(false); }
            catch { }
            if (exportVerification is null || !exportVerification.Ok)
            {
                result.DegradedAttachments = true;
                var detail = exportVerification is null ? "attachment_export_verify_error" : string.Join(",", exportVerification.Errors.Take(4));
                result.Warnings.Add("attachment_export_manifest_invalid:" + detail);
                result.AttachmentWarnings.Add("attachment_export_manifest_invalid:" + detail);
                foreach (var attachmentFile in manifest.Files.Where(f => f.Role == "attachment"))
                {
                    var exportId = (attachmentFile.AttachmentId ?? "attachment") + "@v" + attachmentFile.Version;
                    if (!result.MissingAttachmentRefs.Contains(exportId)) result.MissingAttachmentRefs.Add(exportId);
                }
            }
        }
        foreach (var file in manifest.Files)
        {
            if (file.Role is "team_db" or "manifest") continue;
            if (file.Role == "attachment")
            {
                var attId = (file.AttachmentId ?? "attachment") + "@v" + file.Version;
                if (!AttachmentBackupSupport.VerifyBackupFile(dir, file))
                {
                    result.DegradedAttachments = true;
                    result.Warnings.Add("attachment_missing_or_changed:" + attId);
                    result.MissingAttachmentRefs.Add(attId);
                    result.AttachmentWarnings.Add("attachment_missing_or_changed:" + attId);
                }
                continue;
            }
            string full;
            try { full = OpsSafePath.ResolveRegularFile(dir, file.Path); }
            catch { result.Warnings.Add("material_invalid_path:" + (file.RefId ?? file.Role)); result.MissingMaterialRefs.Add(file.RefId ?? file.Role); continue; }
            if (!File.Exists(full) || new FileInfo(full).Length != file.Bytes || !string.Equals(Sha256File(full), file.Sha256, StringComparison.OrdinalIgnoreCase))
            {
                var refId = file.RefId ?? file.Role;
                result.Warnings.Add("material_missing_or_changed:" + refId); result.MissingMaterialRefs.Add(refId);
            }
        }
        var workspace = _registry is not null && _registry.Current.TryGet(teamId, out var registration) ? registration.WorkspaceRoot : null;
        foreach (var material in manifest.Materials)
        {
            if (material.Strategy == "included")
            {
                if (result.MissingMaterialRefs.Contains(material.RefId)) continue;
                continue;
            }
            if (material.Strategy != "external-ref") { result.Warnings.Add("material_strategy_unsupported:" + material.RefId); result.MissingMaterialRefs.Add(material.RefId); continue; }
            var existsAndMatches = false;
            try
            {
                if (!string.IsNullOrWhiteSpace(workspace) && !string.IsNullOrWhiteSpace(material.RelativePath))
                {
                    var full = OpsSafePath.ResolveWorkspaceFile(workspace, material.RelativePath ?? "");
                    existsAndMatches = File.Exists(full) && new FileInfo(full).Length == material.Bytes && string.Equals(Sha256File(full), material.Sha256, StringComparison.OrdinalIgnoreCase);
                }
            }
            catch { existsAndMatches = false; }
            if (!existsAndMatches)
            {
                result.Warnings.Add("material_missing_or_changed:" + material.RefId);
                result.MissingMaterialRefs.Add(material.RefId);
            }
        }
        result.Degraded = result.MissingMaterialRefs.Count > 0;
        result.Ok = result.CoreValid;
        result.State = !result.CoreValid ? "blocked" : result.DegradedAttachments ? (result.Degraded ? "degraded-materials+attachments" : "degraded-attachments") : result.Degraded ? "degraded-materials" : "verified";
        return result;
    }

    public async Task<List<TeamOpsBackupSummary>> ListBackupsAsync(string teamId, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        var root = BackupsRoot(teamId);
        var list = new List<TeamOpsBackupSummary>();
        if (!Directory.Exists(root)) return list;
        foreach (var dir in Directory.EnumerateDirectories(root))
        {
            var name = Path.GetFileName(dir);
            if (name.StartsWith(".staging-", StringComparison.Ordinal)) continue;
            if (OpsSafePath.IsLinkOrReparse(dir) || !OpsSafePath.IsWithin(root, dir)) continue;
            string manifestPath;
            try { manifestPath = OpsSafePath.ResolveRegularFile(dir, "manifest.json"); } catch { continue; }
            try
            {
                var manifest = JsonSerializer.Deserialize<TeamOpsBackupManifest>(File.ReadAllText(manifestPath), Json);
                if (manifest is null || !string.Equals(manifest.TeamId, teamId, StringComparison.Ordinal)) continue;
                list.Add(new TeamOpsBackupSummary { BackupId = manifest.BackupId, TeamId = manifest.TeamId, CreatedAtMs = manifest.CreatedAtMs, DbSchemaVersion = manifest.DbSchemaVersion, Incarnation = manifest.Incarnation, SourceAuthoritySeq = manifest.SourceAuthoritySeq, FileCount = manifest.Files.Count, TotalBytes = manifest.Files.Sum(f => f.Bytes) });
            }
            catch { }
        }
        await Task.CompletedTask.ConfigureAwait(false);
        return list.OrderByDescending(x => x.CreatedAtMs).ThenByDescending(x => x.BackupId, StringComparer.Ordinal).ToList();
    }

    public async Task<TeamOpsBackupManifest?> InspectBackupAsync(string teamId, string backupId, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        backupId = ValidateId(backupId, "invalid_backup_id");
        var (_, _, manifest, _) = await ReadAndVerifyCoreAsync(teamId, backupId, ct).ConfigureAwait(false);
        return manifest;
    }

    public async Task<TeamOpsRestorePreview> PreviewRestoreAsync(string teamId, string backupId, CancellationToken ct = default)
    {
        var verification = await VerifyBackupAsync(teamId, backupId, ct).ConfigureAwait(false);
        var recovery = await GetRecoveryStateAsync(teamId, ct).ConfigureAwait(false);
        return new TeamOpsRestorePreview
        {
            BackupId = backupId, TeamId = teamId, CanApply = verification.CoreValid, CoreValid = verification.CoreValid, Degraded = verification.Degraded,
            State = !verification.CoreValid ? "blocked" : verification.DegradedAttachments ? "degraded-attachments" : verification.Degraded ? "degraded-materials" : "ready-to-restore", ProposedIncarnation = Guid.NewGuid().ToString("N"),
            CurrentIncarnation = recovery?.Incarnation ?? verification.Manifest?.Incarnation, Errors = verification.Errors, Warnings = verification.Warnings
        };
    }

    public async Task<TeamOpsRestoreResult> ApplyRestoreAsync(string teamId, string backupId, TeamOpsRestoreRequest? request, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        request ??= new TeamOpsRestoreRequest();
        if (!request.Confirm) throw new TeamOpsException("restore_confirm_required", "restore requires explicit confirm", 400);
        if (request.ConfirmTeamId is not null && !string.Equals(request.ConfirmTeamId, teamId, StringComparison.Ordinal)) throw new TeamOpsException("restore_team_mismatch", "confirmTeamId mismatch", 400);
        backupId = ValidateId(backupId, "invalid_backup_id");
        var verification = await VerifyBackupAsync(teamId, backupId, ct).ConfigureAwait(false);
        if (!verification.CoreValid || verification.Manifest is null)
            throw new TeamOpsException("restore_blocked", "backup core validation failed: " + string.Join(",", verification.Errors), 409, false);
        var db = await _databases.GetOrOpenAsync(teamId, ct).ConfigureAwait(false);
        var dbPath = db.DbPath;
        ValidateDbPathSafety(dbPath);
        var backupDir = OpsSafePath.ResolveExistingChildDirectory(BackupsRoot(teamId), backupId);
        var backupDbPath = OpsSafePath.ResolveRegularFile(backupDir, verification.Manifest.Files.First(f => f.Role == "team_db").Path);
        var barrier = await Barrier.EnterBarrierAsync(teamId, request.BarrierTimeoutMs, ct).ConfigureAwait(false);
        var token = Guid.NewGuid().ToString("N");
        var dbDir = Path.GetDirectoryName(dbPath)!;
        var staging = OpsSafePath.NoLinkPath(Path.Combine(dbDir, Path.GetFileName(dbPath) + ".restore-" + token + ".tmp"));
        byte[]? oldRecoveryBytes = null;
        string? rollbackDb = null;
        string? oldDbIncarnation = null;
        var modified = false;
        var stage = "prepare";
        var newIncarnation = Guid.NewGuid().ToString("N");
        var attachmentOutcome = new AttachmentRestoreOutcome();
        var now = _nowMs();
        var previousIncarnation = verification.Manifest.Incarnation;
        try
        {
            oldRecoveryBytes = ReadRecoveryBytesRaw(teamId);
            var previous = await GetRecoveryStateAsync(teamId, ct).ConfigureAwait(false);
            previousIncarnation = previous?.Incarnation ?? verification.Manifest.Incarnation;
            oldDbIncarnation = (await db.GetDiagnosticsAsync(ct).ConfigureAwait(false)).Incarnation;
            stage = "staging";
            if (OpsSafePath.IsLinkOrReparse(staging)) throw OpsSafePath.Unsafe("staging path is a link");
            RetryIo(() => CopyFileExclusive(backupDbPath, staging));
            var check = await CheckDatabaseAsync(staging, teamId, ct).ConfigureAwait(false);
            if (check.Errors.Count > 0) throw new TeamOpsException("restore_verify_failed", "staging verification failed", 409);
            await using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = staging, Mode = SqliteOpenMode.ReadWrite, Pooling = false }.ToString()))
            {
                await conn.OpenAsync(ct).ConfigureAwait(false);
                await using var cmd = conn.CreateCommand();
                cmd.CommandText = "UPDATE team_meta SET incarnation=$inc, updated_at=$now, last_shutdown='restored' WHERE team_id=$team";
                cmd.Parameters.AddWithValue("$inc", newIncarnation);
                cmd.Parameters.AddWithValue("$now", now);
                cmd.Parameters.AddWithValue("$team", teamId);
                if (await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false) != 1) throw new TeamOpsException("restore_team_meta_missing", "team_meta update failed", 409);
            }
            var stagingCheck = await CheckDatabaseAsync(staging, teamId, ct).ConfigureAwait(false);
            if (stagingCheck.Errors.Count > 0) throw new TeamOpsException("restore_verify_failed", "staging verification failed", 409);
            modified = true;
            stage = "evict";
            await _databases.EvictTeamAsync(teamId, ct).ConfigureAwait(false);
            stage = "rollback-copy";
            string? savedRollback = null;
            await RetryIoAsync(async () =>
            {
                await _databases.EvictTeamAsync(teamId, ct).ConfigureAwait(false);
                savedRollback = SaveRollbackCopy(dbPath, token);
                return true;
            }, 40).ConfigureAwait(false);
            rollbackDb = savedRollback;
            InvokeRestoreFault("after_evict");
            stage = "intent";
            var intent = new TeamOpsRecoveryState
            {
                TeamId = teamId, Incarnation = newIncarnation, PreviousIncarnation = previousIncarnation, BackupId = backupId, RestoredAtMs = now,
                DegradedMaterials = verification.Degraded, MaterialWarnings = verification.Warnings.ToList(), DegradedAttachments = verification.DegradedAttachments, AttachmentWarnings = verification.AttachmentWarnings.ToList(), TokensInvalidated = true, SnapshotRequired = true,
                TokensInvalidBeforeMs = now, AuthorityCacheInvalidBeforeMs = now, Phase = "restoring"
            };
            InvokeRestoreFault("before_recovery_intent");
            AtomicWriteText(RecoveryPath(teamId), JsonSerializer.Serialize(intent, Json));
            InvokeRestoreFault("after_recovery_intent");
            stage = "swap";
            await RetryIoAsync(async () =>
            {
                await _databases.EvictTeamAsync(teamId, ct).ConfigureAwait(false);
                foreach (var suffix in new[] { "-wal", "-shm" }) OpsSafePath.SafeDeleteFile(dbPath + suffix);
                ValidateDbPathSafety(dbPath);
                File.Move(staging, dbPath, true);
                ValidateDbPathSafety(dbPath);
                return true;
            }, 60).ConfigureAwait(false);
            InvokeRestoreFault("after_swap");
            stage = "reopen";
            var reopened = await _databases.GetOrOpenAsync(teamId, ct).ConfigureAwait(false);
            InvokeRestoreFault("after_reopen");
            var diag = await reopened.GetDiagnosticsAsync(ct).ConfigureAwait(false);
            InvokeRestoreFault("before_incarnation_check");
            if (!string.Equals(diag.Incarnation, newIncarnation, StringComparison.Ordinal)) throw new TeamOpsException("restore_incarnation_failed", "incarnation rotation failed", 500);
            InvokeRestoreFault("before_recovery_commit");
            if (verification.Manifest.AttachmentManifestIncluded && _registry is not null)
            {
                try { attachmentOutcome = AttachmentBackupSupport.ApplyRestore(_registry, teamId, backupDir, verification.Manifest, token, now); }
                catch { AttachmentBackupSupport.RollbackRestore(_registry, teamId, attachmentOutcome); throw; }
            }
            stage = "recovery-commit";
            var degradedAttachmentsFinal = verification.DegradedAttachments || attachmentOutcome.Degraded.Count > 0;
            var attachmentWarningsFinal = verification.AttachmentWarnings.Concat(attachmentOutcome.Warnings).Distinct(StringComparer.Ordinal).ToList();
            intent.DegradedAttachments = degradedAttachmentsFinal;
            intent.AttachmentWarnings = attachmentWarningsFinal;
            var allWarningsFinal = verification.Warnings.Concat(attachmentOutcome.Warnings).Distinct(StringComparer.Ordinal).ToList();
            intent.Phase = "active";
            AtomicWriteText(RecoveryPath(teamId), JsonSerializer.Serialize(intent, Json));
            try { DeleteRollbackCopy(rollbackDb); } catch { }
            rollbackDb = null;
            return new TeamOpsRestoreResult
            {
                Applied = true, BackupId = backupId, TeamId = teamId, Incarnation = newIncarnation, PreviousIncarnation = previousIncarnation, Degraded = verification.Degraded || degradedAttachmentsFinal, DegradedAttachments = degradedAttachmentsFinal,
                State = degradedAttachmentsFinal ? (verification.Degraded ? "degraded-materials+attachments" : "degraded-attachments") : verification.Degraded ? "degraded-materials" : "restored", TokensInvalidated = true, SnapshotRequired = true, Warnings = allWarningsFinal
            };
        }
        catch (Exception ex)
        {
            var original = ex as TeamOpsException ?? new TeamOpsException("restore_failed", "restore failed at " + stage + ": " + ex.GetType().Name, 500, true);
            if (!modified) throw original;
            if (_registry is not null && attachmentOutcome.Changes.Count > 0) AttachmentBackupSupport.RollbackRestore(_registry, teamId, attachmentOutcome);
            var rollbackOk = await TryRollbackRestoreAsync(teamId, dbPath, rollbackDb, oldRecoveryBytes, oldDbIncarnation).ConfigureAwait(false);
            if (!rollbackOk)
            {
                try
                {
                    var failed = new TeamOpsRecoveryState
                    {
                        TeamId = teamId, Incarnation = newIncarnation, PreviousIncarnation = previousIncarnation, BackupId = backupId, RestoredAtMs = now,
                        DegradedMaterials = verification.Degraded, MaterialWarnings = verification.Warnings.ToList(), DegradedAttachments = verification.DegradedAttachments, AttachmentWarnings = verification.AttachmentWarnings.ToList(), TokensInvalidated = true, SnapshotRequired = true,
                        TokensInvalidBeforeMs = now, AuthorityCacheInvalidBeforeMs = now, Phase = "rollback_failed"
                    };
                    AtomicWriteText(RecoveryPath(teamId), JsonSerializer.Serialize(failed, Json));
                }
                catch { }
                throw new TeamOpsException("restore_rollback_failed", "restore failed and rollback could not be confirmed; service is fail-closed", 500, true);
            }
            throw original;
        }
        finally
        {
            try { if (File.Exists(staging)) OpsSafePath.SafeDeleteFile(staging); } catch { }
            barrier.Dispose();
        }
    }

    private void InvokeRestoreFault(string point) => RestoreFaultInjector?.Invoke(point);

    private static void ValidateDbPathSafety(string dbPath)
    {
        var full = OpsSafePath.NoLinkPath(dbPath);
        var dir = Path.GetDirectoryName(full);
        if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) throw OpsSafePath.Unsafe("db directory unavailable");
        OpsSafePath.NoLinkPath(dir);
        if (OpsSafePath.IsLinkOrReparse(dir)) throw OpsSafePath.Unsafe("db directory is a link");
        if (File.Exists(full) && OpsSafePath.IsLinkOrReparse(full)) throw OpsSafePath.Unsafe("db path is a link");
    }

    private static void CopyFileExclusive(string source, string destination)
    {
        using var input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read);
        using var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        input.CopyTo(output, 81920);
        output.Flush(true);
    }

    private static void CopyFileExclusiveSharedSource(string source, string destination)
    {
        using var input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        input.CopyTo(output, 81920);
        output.Flush(true);
    }

    private static void RetryIo(Action action, int attempts = 40)
    {
        for (var i = 0; ; i++)
        {
            try { action(); return; }
            catch (IOException) when (i < attempts - 1) { Thread.Sleep(Math.Min(100, 10 + i * 5)); }
        }
    }

    private static async Task<T> RetryIoAsync<T>(Func<Task<T>> action, int attempts = 40)
    {
        for (var i = 0; ; i++)
        {
            try { return await action().ConfigureAwait(false); }
            catch (IOException) when (i < attempts - 1) { await Task.Delay(Math.Min(100, 10 + i * 5)).ConfigureAwait(false); }
        }
    }

    private static string SaveRollbackCopy(string dbPath, string token)
    {
        ValidateDbPathSafety(dbPath);
        var directory = Path.GetDirectoryName(dbPath)!;
        var rollback = OpsSafePath.NoLinkPath(Path.Combine(directory, Path.GetFileName(dbPath) + ".ops-rollback-" + token));
        var wal = rollback + "-wal";
        var shm = rollback + "-shm";
        if (File.Exists(rollback) || File.Exists(wal) || File.Exists(shm)) throw OpsSafePath.Unsafe("rollback path already exists");
        try
        {
            CopyFileExclusiveSharedSource(dbPath, rollback);
            if (File.Exists(dbPath + "-wal")) CopyFileExclusiveSharedSource(dbPath + "-wal", wal);
            if (File.Exists(dbPath + "-shm")) CopyFileExclusiveSharedSource(dbPath + "-shm", shm);
            return rollback;
        }
        catch
        {
            try { OpsSafePath.SafeDeleteFile(rollback); } catch { }
            try { OpsSafePath.SafeDeleteFile(wal); } catch { }
            try { OpsSafePath.SafeDeleteFile(shm); } catch { }
            throw;
        }
    }

    private static void DeleteRollbackCopy(string rollbackDb)
    {
        foreach (var path in new[] { rollbackDb, rollbackDb + "-wal", rollbackDb + "-shm" })
        {
            try { OpsSafePath.SafeDeleteFile(path); } catch { }
        }
    }

    private byte[]? ReadRecoveryBytesRaw(string teamId)
    {
        var opsRoot = OpsRoot(teamId);
        var path = Path.Combine(opsRoot, "recovery.json");
        if (OpsSafePath.IsLinkOrReparse(path)) throw OpsSafePath.Unsafe("recovery state is a link");
        if (!File.Exists(path)) return null;
        var full = OpsSafePath.ResolveRegularFile(opsRoot, "recovery.json");
        return File.ReadAllBytes(full);
    }

    private void RestoreRecoveryBytesRaw(string teamId, byte[]? oldBytes)
    {
        var opsRoot = OpsRoot(teamId);
        if (oldBytes is null)
        {
            var path = Path.Combine(opsRoot, "recovery.json");
            if (File.Exists(path))
            {
                if (OpsSafePath.IsLinkOrReparse(path)) throw OpsSafePath.Unsafe("recovery state is a link");
                OpsSafePath.SafeDeleteFile(path);
            }
            return;
        }
        OpsSafePath.AtomicWriteBytes(opsRoot, "recovery.json", oldBytes);
    }

    private async Task<bool> TryRollbackRestoreAsync(string teamId, string dbPath, string? rollbackDb, byte[]? oldRecoveryBytes, string? oldDbIncarnation)
    {
        LastRollbackError = null;
        var rbStage = "start";
        try
        {
            if (rollbackDb is not null)
            {
                ValidateDbPathSafety(dbPath);
                if (OpsSafePath.IsLinkOrReparse(rollbackDb)) return false;
                if (!File.Exists(rollbackDb)) return false;
                rbStage = "copy-files";
                await RetryIoAsync(async () =>
                {
                    await _databases.EvictTeamAsync(teamId, CancellationToken.None).ConfigureAwait(false);
                    OpsSafePath.SafeDeleteFile(dbPath);
                    OpsSafePath.SafeDeleteFile(dbPath + "-wal");
                    OpsSafePath.SafeDeleteFile(dbPath + "-shm");
                    CopyFileExclusive(rollbackDb, dbPath);
                    if (File.Exists(rollbackDb + "-wal")) CopyFileExclusive(rollbackDb + "-wal", dbPath + "-wal");
                    OpsSafePath.SafeDeleteFile(dbPath + "-shm");
                    return true;
                }, 80).ConfigureAwait(false);
            }
            else
            {
                rbStage = "evict-no-copy";
                await _databases.EvictTeamAsync(teamId, CancellationToken.None).ConfigureAwait(false);
            }
            rbStage = "reopen";
            InvokeRestoreFault("during_rollback_reopen");
            var reopenedDiag = await RetryIoAsync(async () =>
            {
                var reopened = await _databases.GetOrOpenAsync(teamId, CancellationToken.None).ConfigureAwait(false);
                var diag = await reopened.GetDiagnosticsAsync(CancellationToken.None).ConfigureAwait(false);
                return diag.Incarnation;
            }).ConfigureAwait(false);
            if (oldDbIncarnation is not null && !string.Equals(reopenedDiag, oldDbIncarnation, StringComparison.Ordinal)) return false;
            rbStage = "restore-recovery";
            RetryIo(() => RestoreRecoveryBytesRaw(teamId, oldRecoveryBytes));
            if (rollbackDb is not null) DeleteRollbackCopy(rollbackDb);
            return true;
        }
        catch (Exception ex) { LastRollbackError = rbStage + ":" + (ex is TeamOpsException ops ? ops.Code : ex.GetType().Name); return false; }
    }

    public async Task<TeamOpsRecoveryState?> GetRecoveryStateAsync(string teamId, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        await Task.CompletedTask.ConfigureAwait(false);
        var opsRoot = OpsRoot(teamId);
        var path = Path.Combine(opsRoot, "recovery.json");
        if (OpsSafePath.IsLinkOrReparse(path)) throw OpsSafePath.Unsafe("recovery state is a link");
        if (!File.Exists(path)) return null;
        string full;
        try { full = OpsSafePath.ResolveRegularFile(opsRoot, "recovery.json"); }
        catch (IOException) { throw new TeamOpsException("recovery_state_invalid", "recovery state unreadable", 500); }
        try
        {
            var state = JsonSerializer.Deserialize<TeamOpsRecoveryState>(File.ReadAllText(full), Json);
            if (state is null) throw new TeamOpsException("recovery_state_invalid", "recovery state invalid", 500);
            if (string.IsNullOrEmpty(state.Phase)) state.Phase = "active";
            return state;
        }
        catch (TeamOpsException) { throw; }
        catch { throw new TeamOpsException("recovery_state_invalid", "recovery state invalid", 500); }
    }

    public async Task<TeamOpsContinuationDecision> ValidateContinuationAsync(string teamId, string? tokenIncarnation, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        var recovery = await GetRecoveryStateAsync(teamId, ct).ConfigureAwait(false);
        if (recovery is null) return new TeamOpsContinuationDecision { Valid = true, SnapshotRequired = false, Code = "ok", Incarnation = "" };
        if (!string.Equals(recovery.Phase, "active", StringComparison.Ordinal))
            return new TeamOpsContinuationDecision { Valid = false, SnapshotRequired = true, Code = recovery.Phase == "rollback_failed" ? "restore_rollback_failed" : "restore_in_progress", Incarnation = recovery.Incarnation };
        if (!string.Equals(tokenIncarnation, recovery.Incarnation, StringComparison.Ordinal))
            return new TeamOpsContinuationDecision { Valid = false, SnapshotRequired = true, Code = "restore_incarnation_changed", Incarnation = recovery.Incarnation };
        return new TeamOpsContinuationDecision { Valid = true, SnapshotRequired = false, Code = "ok", Incarnation = recovery.Incarnation };
    }

    public async Task<TeamOpsHealth> GetOpsHealthAsync(string teamId, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        var recovery = await GetRecoveryStateAsync(teamId, ct).ConfigureAwait(false);
        var degraded = recovery?.DegradedMaterials == true;
        bool coreReady = true; string code = "ready"; bool retryable = false; string reason = "ready"; int schema = 0; string incarnation = "";
        try
        {
            var db = await _databases.GetOrOpenAsync(teamId, ct).ConfigureAwait(false);
            var diag = await db.GetDiagnosticsAsync(ct).ConfigureAwait(false);
            schema = diag.SchemaVersion; incarnation = diag.Incarnation;
            var health = await db.CheckHealthAsync(ct).ConfigureAwait(false);
            coreReady = health.Ok; if (!health.Ok) { code = health.Code ?? "db_unhealthy"; reason = "team database unavailable"; retryable = true; }
        }
        catch (Exception ex) { coreReady = false; code = ex is TeamOpsException ops ? ops.Code : "db_unavailable"; reason = "team database unavailable"; retryable = true; }
        var legacy = false;
        if (_registry is not null && _registry.Current.TryGet(teamId, out var registration) && !string.IsNullOrWhiteSpace(registration.WorkspaceRoot))
        {
            var legacyDir = Path.Combine(registration.WorkspaceRoot, ".moss-team");
            legacy = new[] { "tasks.jsonl", "tasks.meta.json", "tasks.archived.jsonl" }.Any(f => File.Exists(Path.Combine(legacyDir, f)));
        }
        var status = degraded && coreReady ? "degraded-materials" : coreReady ? "ready" : "unhealthy";
        if (degraded && coreReady) { code = "degraded-materials"; reason = "restored team has missing external materials"; retryable = false; }
        if (recovery is not null && !string.Equals(recovery.Phase, "active", StringComparison.Ordinal))
        {
            status = "unhealthy";
            coreReady = false;
            code = recovery.Phase == "rollback_failed" ? "restore_rollback_failed" : "restore_in_progress";
            reason = "team restore is not committed";
            retryable = true;
        }
        return new TeamOpsHealth
        {
            TeamId = teamId, Status = status, Code = code, Retryable = retryable, CoreReady = coreReady, Degraded = degraded, Reason = reason,
            BackupBarrierActive = Barrier.IsBarrierActive(teamId), LegacyBoardDetected = legacy, SchemaVersion = schema, Incarnation = incarnation, Recovery = recovery
        };
    }

    private ITeamOpsExportSource ExportSource => _exportSource ?? new TeamOpsInventoryExportSource(this);

    private sealed class TeamOpsInventoryExportSource : ITeamOpsExportSource
    {
        private readonly TeamOpsService _owner;
        public TeamOpsInventoryExportSource(TeamOpsService owner) { _owner = owner; }
        public async Task<TeamOpsExportChunk> ReadAsync(string teamId, int offset, int limit, CancellationToken cancellationToken = default)
        {
            if (offset > 0) return new TeamOpsExportChunk { Lines = Array.Empty<string>(), NextOffset = offset, HasMore = false };
            var inventory = await _owner.GetInventoryAsync(teamId, cancellationToken).ConfigureAwait(false);
            var summary = new { type = "teamOpsInventory", inventory.TeamId, inventory.SchemaVersion, inventory.Incarnation, inventory.GrainRows, inventory.Tables, inventory.MigrationVersions };
            return new TeamOpsExportChunk { Lines = new[] { JsonSerializer.Serialize(summary, Json) }, NextOffset = offset + 1, HasMore = false };
        }
    }

    private string ExportDir(string teamId, string exportId) => Path.Combine(ExportsRoot(teamId), exportId);
    private TeamOpsExportJob ReadJob(string path) => JsonSerializer.Deserialize<TeamOpsExportJob>(File.ReadAllText(path), Json) ?? throw new TeamOpsException("export_job_corrupt", "export job unreadable", 500);
    private void SaveJob(string teamId, TeamOpsExportJob job)
    {
        var dir = OpsSafePath.EnsureChildDirectory(ExportsRoot(teamId), ValidateId(job.ExportId, "invalid_export_id"));
        AtomicWriteText(Path.Combine(dir, "job.json"), JsonSerializer.Serialize(job, Json));
    }

    public async Task<TeamOpsExportJob> StartExportAsync(string teamId, TeamOpsExportRequest request, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        if (request is null) throw new TeamOpsException("invalid_export_request", "request required", 400);
        var commandId = ValidateId(request.CommandId, "invalid_command_id", 128);
        if (!string.Equals(request.Format, "jsonl", StringComparison.Ordinal)) throw new TeamOpsException("export_format_unsupported", "only jsonl is supported", 400);
        if (request.MaxRows < 1 || request.MaxRows > TeamOpsLimits.MaxExportRows) throw new TeamOpsException("export_limit_invalid", "maxRows out of range", 400);
        if (request.MaxBytes < 1 || request.MaxBytes > TeamOpsLimits.MaxExportBytes) throw new TeamOpsException("export_limit_invalid", "maxBytes out of range", 400);
        var maxAttempts = Math.Clamp(request.MaxAttempts, 1, 10);
        var exportId = request.ExportId is null ? "job-" + Guid.NewGuid().ToString("N")[..16] : ValidateId(request.ExportId, "invalid_export_id");
        var root = ExportsRoot(teamId);
        var existing = await ListExportsAsync(teamId, ct).ConfigureAwait(false);
        var requestHash = SHA256.HashData(Encoding.UTF8.GetBytes($"{commandId}|{request.Format}|{request.MaxRows}|{request.MaxBytes}|{maxAttempts}"));
        var requestHashHex = Convert.ToHexString(requestHash).ToLowerInvariant();
        var sameCommand = existing.FirstOrDefault(j => j.CommandId == commandId);
        if (sameCommand is not null)
        {
            if (sameCommand.RequestHash != requestHashHex) throw new TeamOpsException("export_idempotency_conflict", "commandId reused with different export request", 409);
            return sameCommand;
        }
        if (existing.Count >= TeamOpsLimits.MaxExportJobsPerTeam) throw new TeamOpsException("export_capacity", "per-team export job capacity reached", 429, true);
        var jobDir = OpsSafePath.NoLinkPath(Path.Combine(root, exportId));
        if (Directory.Exists(jobDir) || File.Exists(jobDir)) throw new TeamOpsException("export_exists", "exportId already exists", 409);
        var now = _nowMs();
        var job = new TeamOpsExportJob
        {
            ExportId = exportId, TeamId = teamId, CommandId = commandId, RequestHash = requestHashHex, Format = request.Format, State = "queued",
            MaxRows = request.MaxRows, MaxBytes = request.MaxBytes, MaxAttempts = maxAttempts, CreatedAtMs = now, UpdatedAtMs = now, NextAttemptAtMs = now
        };
        SaveJob(teamId, job);
        return job;
    }

    public async Task<TeamOpsExportJob> RunExportAsync(string teamId, string exportId, bool ignoreBackoff = false, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        exportId = ValidateId(exportId, "invalid_export_id");
        string exportDir;
        try { exportDir = OpsSafePath.ResolveExistingChildDirectory(ExportsRoot(teamId), exportId); }
        catch (IOException) { throw new TeamOpsException("export_not_found", "export job not found", 404); }
        string jobPath;
        try { jobPath = OpsSafePath.ResolveRegularFile(exportDir, "job.json"); }
        catch (IOException) { throw new TeamOpsException("export_not_found", "export job not found", 404); }
        var job = ReadJob(jobPath);
        if (job.State == "completed") return job;
        if (job.State == "dead_letter") return job;
        var now = _nowMs();
        if (job.State == "running" && job.LeaseExpiresAtMs is long lease && lease > now) throw new TeamOpsException("export_in_progress", "export job is leased by another worker", 409, true);
        if (job.State == "failed" && !ignoreBackoff && job.NextAttemptAtMs > now) return job;
        if (job.State == "failed" && job.Attempts >= job.MaxAttempts) { job.State = "dead_letter"; job.Retryable = false; job.UpdatedAtMs = now; SaveJob(teamId, job); return job; }
        job.State = "running";
        job.Attempts++;
        job.UpdatedAtMs = now;
        job.LeaseId = Guid.NewGuid().ToString("N");
        job.LeaseExpiresAtMs = now + TeamOpsLimits.ExportLeaseMs;
        job.NextAttemptAtMs = 0;
        SaveJob(teamId, job);
        var tempName = "export.jsonl.tmp-" + job.LeaseId;
        var temp = Path.Combine(exportDir, tempName);
        var output = Path.Combine(exportDir, "export.jsonl");
        var permanent = false;
        try
        {
            if (OpsSafePath.IsLinkOrReparse(temp) || OpsSafePath.IsLinkOrReparse(output)) throw OpsSafePath.Unsafe("export target is a link");
            var source = ExportSource;
            var offset = 0;
            var rows = 0;
            long bytes = 0;
            await using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                while (true)
                {
                    var limit = Math.Min(256, job.MaxRows - rows);
                    if (limit <= 0) break;
                    var chunk = await source.ReadAsync(teamId, offset, limit, ct).ConfigureAwait(false);
                    if (chunk is null || chunk.Lines.Count == 0)
                    {
                        if (chunk?.HasMore == true) throw new TeamOpsException("export_source_protocol_error", "source returned empty chunk with hasMore", 502, true);
                        break;
                    }
                    if (chunk.Lines.Count > limit) { permanent = true; throw new TeamOpsException("export_bounded_exceeded", "source chunk exceeds requested limit", 502, false); }
                    foreach (var line in chunk.Lines)
                    {
                        var encoded = Encoding.UTF8.GetBytes((line ?? "") + "\n");
                        rows++;
                        bytes += encoded.Length;
                        if (rows > job.MaxRows || bytes > job.MaxBytes) { permanent = true; throw new TeamOpsException("export_bounded_exceeded", "export row/byte bound exceeded", 502, false); }
                        await stream.WriteAsync(encoded, ct).ConfigureAwait(false);
                    }
                    if (!chunk.HasMore) break;
                    if (chunk.NextOffset <= offset) { permanent = true; throw new TeamOpsException("export_source_protocol_error", "source cursor did not advance", 502, false); }
                    offset = chunk.NextOffset;
                }
            }
            var sha = Sha256File(temp);
            OpsSafePath.SafeMoveFile(temp, exportDir, "export.jsonl");
            job.State = "completed"; job.RowCount = rows; job.Bytes = bytes; job.Sha256 = sha; job.OutputFile = "export.jsonl"; job.ErrorCode = null; job.Retryable = false;
            job.CompletedAtMs = _nowMs(); job.UpdatedAtMs = job.CompletedAtMs.Value; job.LeaseId = null; job.LeaseExpiresAtMs = null;
            SaveJob(teamId, job);
            return job;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            try { if (File.Exists(temp)) OpsSafePath.SafeDeleteFile(temp); } catch { }
            var code = ex is TeamOpsException ops ? ops.Code : "export_source_failed";
            permanent = permanent || code is "export_bounded_exceeded" or "export_source_protocol_error" && ex is TeamOpsException { Retryable: false };
            job.Attempts = Math.Max(1, job.Attempts);
            job.State = permanent || job.Attempts >= job.MaxAttempts ? "dead_letter" : "failed";
            job.ErrorCode = code;
            job.Retryable = job.State == "failed";
            job.UpdatedAtMs = _nowMs();
            job.NextAttemptAtMs = job.State == "failed" ? job.UpdatedAtMs + Math.Min(60_000, 1000L * (1 << Math.Min(6, job.Attempts - 1))) : 0;
            job.LeaseId = null; job.LeaseExpiresAtMs = null;
            SaveJob(teamId, job);
            return job;
        }
    }

    public async Task<TeamOpsExportJob?> GetExportAsync(string teamId, string exportId, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        exportId = ValidateId(exportId, "invalid_export_id");
        await Task.CompletedTask.ConfigureAwait(false);
        try
        {
            var dir = OpsSafePath.ResolveExistingChildDirectory(ExportsRoot(teamId), exportId);
            var path = OpsSafePath.ResolveRegularFile(dir, "job.json");
            return ReadJob(path);
        }
        catch (IOException) { return null; }
    }

    public async Task<List<TeamOpsExportJob>> ListExportsAsync(string teamId, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        await Task.CompletedTask.ConfigureAwait(false);
        var root = ExportsRoot(teamId);
        var list = new List<TeamOpsExportJob>();
        if (!Directory.Exists(root)) return list;
        foreach (var dir in Directory.EnumerateDirectories(root))
        {
            if (OpsSafePath.IsLinkOrReparse(dir) || !OpsSafePath.IsWithin(root, dir)) continue;
            string path;
            try { path = OpsSafePath.ResolveRegularFile(dir, "job.json"); } catch { continue; }
            try { var job = ReadJob(path); if (job.TeamId == teamId) list.Add(job); } catch { }
        }
        return list.OrderByDescending(j => j.CreatedAtMs).ThenBy(j => j.ExportId, StringComparer.Ordinal).ToList();
    }

    public async Task<TeamOpsCleanupResult> CleanupBackupsAsync(string teamId, int keepCount = TeamOpsLimits.DefaultBackupRetentionCount, long? olderThanMs = null, IEnumerable<string>? protectedBackupIds = null, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        if (keepCount < 1) throw new TeamOpsException("invalid_retention", "keepCount must be >= 1", 400);
        var protectedIds = new HashSet<string>(protectedBackupIds ?? Array.Empty<string>(), StringComparer.Ordinal);
        var all = await ListBackupsAsync(teamId, ct).ConfigureAwait(false);
        var result = new TeamOpsCleanupResult();
        var keep = new HashSet<string>(all.Take(keepCount).Select(x => x.BackupId), StringComparer.Ordinal);
        foreach (var id in protectedIds) keep.Add(id);
        var now = _nowMs();
        foreach (var summary in all)
        {
            if (keep.Contains(summary.BackupId)) { if (protectedIds.Contains(summary.BackupId)) result.Protected++; else result.Kept++; continue; }
            if (olderThanMs.HasValue && summary.CreatedAtMs > now - olderThanMs.Value) { result.Kept++; continue; }
            try
            {
                var dir = OpsSafePath.ResolveExistingChildDirectory(BackupsRoot(teamId), ValidateId(summary.BackupId, "invalid_backup_id"));
                OpsSafePath.SafeDeleteDirectory(dir);
                result.Removed++; result.RemovedIds.Add(summary.BackupId);
            }
            catch { result.Failed++; }
        }
        return result;
    }

    public async Task<TeamOpsCleanupResult> CleanupExportsAsync(string teamId, long retentionMs = TeamOpsLimits.DefaultExportRetentionMs, IEnumerable<string>? protectedExportIds = null, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        var protectedIds = new HashSet<string>(protectedExportIds ?? Array.Empty<string>(), StringComparer.Ordinal);
        var jobs = await ListExportsAsync(teamId, ct).ConfigureAwait(false);
        var now = _nowMs();
        var result = new TeamOpsCleanupResult();
        foreach (var job in jobs)
        {
            if (protectedIds.Contains(job.ExportId)) { result.Protected++; continue; }
            if (job.State is "queued" or "running") { result.Kept++; continue; }
            if (job.UpdatedAtMs > now - retentionMs) { result.Kept++; continue; }
            try
            {
                var dir = OpsSafePath.ResolveExistingChildDirectory(ExportsRoot(teamId), ValidateId(job.ExportId, "invalid_export_id"));
                OpsSafePath.SafeDeleteDirectory(dir);
                result.Removed++; result.RemovedIds.Add(job.ExportId);
            }
            catch { result.Failed++; }
        }
        return result;
    }

    public async Task<TeamOpsCleanupResult> CleanupStagingAsync(string teamId, long? staleAfterMs = null, CancellationToken ct = default)
    {
        RequireTeam(teamId);
        var stale = staleAfterMs ?? TeamOpsLimits.DefaultStagingStaleMs;
        var cutoff = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - stale;
        var result = new TeamOpsCleanupResult();
        await Task.CompletedTask.ConfigureAwait(false);
        var backupRoot = BackupsRoot(teamId);
        if (Directory.Exists(backupRoot))
        {
            foreach (var dir in Directory.EnumerateDirectories(backupRoot))
            {
                var name = Path.GetFileName(dir);
                if (!name.StartsWith(".staging-", StringComparison.Ordinal)) continue;
                try
                {
                    if (OpsSafePath.IsLinkOrReparse(dir) || !OpsSafePath.IsWithin(backupRoot, dir)) { result.Failed++; continue; }
                    if ((long)(new DirectoryInfo(dir).LastWriteTimeUtc - DateTime.UnixEpoch).TotalMilliseconds > cutoff) { result.Kept++; continue; }
                    OpsSafePath.SafeDeleteDirectory(dir); result.Removed++; result.RemovedIds.Add(name);
                }
                catch { result.Failed++; }
            }
        }
        var exportRoot = ExportsRoot(teamId);
        if (Directory.Exists(exportRoot))
        {
            foreach (var dir in Directory.EnumerateDirectories(exportRoot))
            {
                if (OpsSafePath.IsLinkOrReparse(dir) || !OpsSafePath.IsWithin(exportRoot, dir)) { result.Failed++; continue; }
                try
                {
                    var jobPath = OpsSafePath.ResolveRegularFile(dir, "job.json");
                    if (File.Exists(jobPath))
                    {
                        var job = ReadJob(jobPath);
                        if (job.State == "running" && job.LeaseExpiresAtMs is long lease && lease > _nowMs()) continue;
                    }
                }
                catch { }
                foreach (var temp in Directory.EnumerateFiles(dir, "export.jsonl.tmp-*"))
                {
                    try
                    {
                        if (OpsSafePath.IsLinkOrReparse(temp)) { result.Failed++; continue; }
                        if ((long)(File.GetLastWriteTimeUtc(temp) - DateTime.UnixEpoch).TotalMilliseconds > cutoff) continue;
                        OpsSafePath.SafeDeleteFile(temp); result.Removed++;
                    }
                    catch { result.Failed++; }
                }
            }
        }
        if (_registry is not null && _registry.Current.TryGet(teamId, out var registration) && !string.IsNullOrWhiteSpace(registration.WorkspaceRoot))
        {
            var dbDir = Path.GetDirectoryName(registration.DbPathResolved ?? registration.DbPath);
            if (!string.IsNullOrWhiteSpace(dbDir) && Directory.Exists(dbDir))
            {
                try
                {
                    OpsSafePath.NoLinkPath(dbDir);
                    foreach (var temp in Directory.EnumerateFiles(dbDir, "*.restore-*.tmp"))
                    {
                        try
                        {
                            if (OpsSafePath.IsLinkOrReparse(temp)) { result.Failed++; continue; }
                            if ((long)(File.GetLastWriteTimeUtc(temp) - DateTime.UnixEpoch).TotalMilliseconds > cutoff) continue;
                            OpsSafePath.SafeDeleteFile(temp); result.Removed++;
                        }
                        catch { result.Failed++; }
                    }
                }
                catch { result.Failed++; }
            }
        }
        return result;
    }
}
