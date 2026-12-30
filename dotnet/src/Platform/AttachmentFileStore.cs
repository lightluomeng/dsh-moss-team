using System.Buffers;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace DshMossTeam.Platform;

public sealed class AttachmentStorageOptions
{
    public long MaxUploadBytes { get; set; } = (long)AttachmentRules.MaxBase64Chars / 4 * 3;
    public long L1HardMaxBytes { get; set; } = 1L * 1024 * 1024 * 1024;
    public int L1HardMaxFiles { get; set; } = 5000;
    public long TeamHardMaxBytes { get; set; } = 4L * 1024 * 1024 * 1024;
    public int TeamHardMaxFiles { get; set; } = 20000;
    public int RetainVersions { get; set; } = 5;
    public TimeSpan RetainWindow { get; set; } = TimeSpan.FromDays(30);
    public TimeSpan GcGrace { get; set; } = TimeSpan.FromHours(24);
    public TimeSpan QuarantineRetention { get; set; } = TimeSpan.FromDays(7);
    public long QuarantineMaxBytes { get; set; } = 512L * 1024 * 1024;
    public double DiskWatermarkRatio { get; set; } = 0.05;
    public long DiskWatermarkBytes { get; set; } = 2L * 1024 * 1024 * 1024;
    public double SoftThresholdRatio { get; set; } = 0.8;
    public TimeSpan ReservationTtl { get; set; } = TimeSpan.FromHours(1);
    public TimeSpan TempFileTtl { get; set; } = TimeSpan.FromHours(24);
    public TimeSpan OrphanGrace { get; set; } = TimeSpan.FromHours(24);
}

public static class AttachmentNameSanitizer
{
    public const int MaxSanitizedUtf8Bytes = 180;
    public const int MaxFileNameUtf8Bytes = 240;
    private static readonly HashSet<string> ReservedDeviceNames = new(StringComparer.OrdinalIgnoreCase) { "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9" };

    public static string Sanitize(string? originalName)
    {
        var raw = (originalName ?? "").Normalize(NormalizationForm.FormC);
        var builder = new StringBuilder();
        var lastUnderscore = false;
        var lastDot = false;
        foreach (var rune in raw.EnumerateRunes())
        {
            var value = rune.Value;
            string piece;
            if (value < 0x20 || value == 0x7f || Rune.GetUnicodeCategory(rune) == System.Globalization.UnicodeCategory.Control)
            {
                piece = "_";
            }
            else if (value <= 0xffff && "<>:\"/\\|?*".Contains((char)value))
            {
                piece = "_";
            }
            else if (Rune.IsWhiteSpace(rune))
            {
                piece = "_";
            }
            else if (value == '.')
            {
                if (lastDot || builder.Length == 0) continue;
                piece = ".";
            }
            else
            {
                piece = rune.ToString();
            }
            if (piece == "_")
            {
                if (lastUnderscore) continue;
                lastUnderscore = true; lastDot = false;
            }
            else if (piece == ".")
            {
                lastDot = true; lastUnderscore = false;
            }
            else
            {
                lastUnderscore = false; lastDot = false;
            }
            builder.Append(piece);
        }
        var text = builder.ToString().Trim('_', '.');
        if (text.Length == 0) text = "file";
        var stem = text.Split('.')[0];
        if (ReservedDeviceNames.Contains(stem)) text = "file_" + text;
        text = TruncateUtf8(text, MaxSanitizedUtf8Bytes);
        text = text.Trim('_', '.');
        if (text.Length == 0) text = "file";
        return text;
    }

    public static string TruncateUtf8(string value, int maxBytes)
    {
        if (Encoding.UTF8.GetByteCount(value) <= maxBytes) return value;
        var builder = new StringBuilder();
        var used = 0;
        foreach (var rune in value.EnumerateRunes())
        {
            var bytes = Encoding.UTF8.GetByteCount(rune.ToString());
            if (used + bytes > maxBytes) break;
            builder.Append(rune.ToString());
            used += bytes;
        }
        return builder.ToString();
    }

    public static bool ContainsOnlySafeFileNameChars(string value)
    {
        if (string.IsNullOrEmpty(value)) return false;
        foreach (var rune in value.EnumerateRunes())
        {
            var v = rune.Value;
            if (v < 0x20 || v == 0x7f || Rune.GetUnicodeCategory(rune) == System.Globalization.UnicodeCategory.Control) return false;
            if ("<>:\"/\\|?*".Contains((char)v) && v <= 0x7f) return false;
        }
        return true;
    }
}

public sealed class AttachmentStorageLocation
{
    public string TeamId { get; set; } = "";
    public string AttachmentId { get; set; } = "";
    public string TaskId { get; set; } = "";
    public string? L1Id { get; set; }
    public int Version { get; set; }
    public string OriginalName { get; set; } = "";
    public string SanitizedName { get; set; } = "";
    public string FileName { get; set; } = "";
    public string ContentRootRelative { get; set; } = "";
    public string RelativePath { get; set; } = "";
    public string Scope { get; set; } = "";
}

public sealed class AttachmentStagedFile : IDisposable
{
    public string TeamId { get; init; } = "";
    public string AttachmentId { get; init; } = "";
    public int Version { get; init; }
    public string TempPath { get; set; } = "";
    public string TargetPath { get; init; } = "";
    public string Directory { get; init; } = "";
    public string RelativePath { get; init; } = "";
    public string ContentRootRelative { get; init; } = "";
    public long Size { get; init; }
    public string Sha256 { get; init; } = "";
    private bool consumed;
    public void MarkConsumed() => consumed = true;
    public void Dispose()
    {
        if (consumed) return;
        consumed = true;
        try { if (File.Exists(TempPath)) File.Delete(TempPath); } catch { }
    }
}

public sealed class AttachmentPublishResult
{
    public string Outcome { get; set; } = "published";
    public string RelativePath { get; set; } = "";
    public string? QuarantineRelativePath { get; set; }
}

public sealed class VerifiedAttachmentFile : IAsyncDisposable
{
    private FileStream? stream;
    private readonly byte[]? buffer;
    public long Length { get; }
    public string Sha256 { get; }
    public string RelativePath { get; }
    public string ContentRootRelative { get; }

    private VerifiedAttachmentFile(FileStream? stream, byte[]? buffer, long length, string sha256, string relativePath, string contentRootRelative)
    {
        this.stream = stream;
        this.buffer = buffer;
        Length = length;
        Sha256 = sha256;
        RelativePath = relativePath;
        ContentRootRelative = contentRootRelative;
    }

    internal static VerifiedAttachmentFile FromStream(FileStream stream, long length, string sha256, string relativePath, string contentRootRelative) => new(stream, null, length, sha256, relativePath, contentRootRelative);
    internal static VerifiedAttachmentFile FromBuffer(byte[] buffer, string sha256, string relativePath, string contentRootRelative) => new(null, buffer, buffer.LongLength, sha256, relativePath, contentRootRelative);

    public async Task<byte[]> ReadRangeAsync(long offset, int maxBytes, CancellationToken ct = default)
    {
        if (offset < 0 || offset > Length) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment range offset is out of bounds");
        if (maxBytes < 0) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment range length is invalid");
        if (maxBytes == 0 || offset == Length) return Array.Empty<byte>();
        var want = (int)Math.Min(maxBytes, Length - offset);
        var result = new byte[want];
        if (buffer is not null)
        {
            Buffer.BlockCopy(buffer, (int)offset, result, 0, want);
            return result;
        }
        var source = stream ?? throw new ObjectDisposedException(nameof(VerifiedAttachmentFile));
        source.Seek(offset, SeekOrigin.Begin);
        var total = 0;
        while (total < want)
        {
            var read = await source.ReadAsync(result.AsMemory(total, want - total), ct).ConfigureAwait(false);
            if (read <= 0) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "attachment blob shortened during read");
            total += read;
        }
        return result;
    }

    public async Task CopyToAsync(Stream destination, CancellationToken ct = default)
    {
        if (destination is null) throw new ArgumentNullException(nameof(destination));
        if (buffer is not null)
        {
            const int chunk = 81920;
            for (var offset = 0; offset < buffer.Length; offset += chunk)
            {
                var take = Math.Min(chunk, buffer.Length - offset);
                await destination.WriteAsync(buffer.AsMemory(offset, take), ct).ConfigureAwait(false);
            }
            await destination.FlushAsync(ct).ConfigureAwait(false);
            return;
        }
        var source = stream ?? throw new ObjectDisposedException(nameof(VerifiedAttachmentFile));
        source.Seek(0, SeekOrigin.Begin);
        var rented = ArrayPool<byte>.Shared.Rent(81920);
        try
        {
            long total = 0;
            int read;
            while ((read = await source.ReadAsync(rented.AsMemory(0, rented.Length), ct).ConfigureAwait(false)) > 0)
            {
                total += read;
                if (total > Length) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "attachment blob grew during read");
                await destination.WriteAsync(rented.AsMemory(0, read), ct).ConfigureAwait(false);
            }
            if (total != Length) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "attachment blob shortened during read");
            await destination.FlushAsync(ct).ConfigureAwait(false);
        }
        finally { ArrayPool<byte>.Shared.Return(rented); }
    }

    public async ValueTask DisposeAsync()
    {
        var held = Interlocked.Exchange(ref stream, null);
        if (held is not null) await held.DisposeAsync().ConfigureAwait(false);
    }
}

public interface IAttachmentBlobStore
{
    AttachmentStorageOptions Options { get; }
    string ResolveContentRootRelative(string teamId, string? pinnedContentRootRelative = null);
    string GetContentRoot(string teamId, string? pinnedContentRootRelative = null);
    string ResolvePhysicalPath(string teamId, string relativePath, string? pinnedContentRootRelative = null);
    AttachmentStorageLocation ResolveLocation(string teamId, string attachmentId, string taskId, string? l1Id, int version, string originalName, string? pinnedContentRootRelative = null);
    string LogicalRef(string teamId, string attachmentId, int version, string sha256);
    Task<AttachmentStagedFile> StageAsync(string teamId, AttachmentStorageLocation location, Stream content, string? pinnedContentRootRelative = null, CancellationToken ct = default);
    Task<AttachmentPublishResult> PublishAsync(string teamId, AttachmentStorageLocation location, AttachmentStagedFile staged, string? pinnedContentRootRelative = null, CancellationToken ct = default);
    Task<byte[]> ReadAsync(string teamId, string relativePath, string expectedSha256, long expectedSize, string? pinnedContentRootRelative = null, CancellationToken ct = default);
    Task<VerifiedAttachmentFile> OpenVerifiedAsync(string teamId, string relativePath, string expectedSha256, long expectedSize, string? pinnedContentRootRelative = null, CancellationToken ct = default);
    bool Exists(string teamId, string relativePath, string? pinnedContentRootRelative = null);
    bool Delete(string teamId, string relativePath, string? pinnedContentRootRelative = null);
    Task<byte[]?> ReadLegacyAsync(string teamId, string? logicalBlobRef, string expectedSha256, long expectedSize, CancellationToken ct = default);
    bool DeleteLegacy(string teamId, string reference);
    List<string> ListLegacy(string teamId, string attachmentId);
}

public static class AttachmentL1Resolver
{
    private static readonly Regex SafeSegment = new("^[a-z0-9][a-z0-9._-]{0,63}$", RegexOptions.CultureInvariant);
    private static readonly HashSet<string> ReservedSegments = new(StringComparer.OrdinalIgnoreCase) { "_root", "_quarantine", "_migration", ".migration", "attachments", "teams", "blobs", "materials", "turn-journal", "registry", "backups", "audit-spool", "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9" };

    public static string ValidateSegment(string? value, string kind)
    {
        var segment = value ?? "";
        if (segment.Length == 0 || segment.Length > 64) throw AttachmentErrors.Fail("invalid_attachment", 400, kind + " id is invalid for attachment storage");
        if (segment[0] is '.' or '_') throw AttachmentErrors.Fail("invalid_attachment", 400, kind + " id uses a reserved prefix");
        if (!SafeSegment.IsMatch(segment)) throw AttachmentErrors.Fail("invalid_attachment", 400, kind + " id contains unsafe characters");
        if (segment.Contains("..", StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, kind + " id is invalid");
        if (segment.EndsWith('.')) throw AttachmentErrors.Fail("invalid_attachment", 400, kind + " id must not end with a dot");
        if (ReservedSegments.Contains(segment)) throw AttachmentErrors.Fail("invalid_attachment", 400, kind + " id uses a reserved name");
        return segment;
    }

    public static string? ResolveL1Id(BoardState? board, string taskId)
    {
        if (board is null || board.Nodes is null || board.Nodes.Count == 0) return null;
        if (!board.Nodes.TryGetValue(taskId ?? "", out var current) || current is null || current.RemovedMarker) return null;
        var visited = new HashSet<string>(StringComparer.Ordinal) { current.TaskId };
        while (!string.IsNullOrWhiteSpace(current.ParentId) && current.ParentId != "/")
        {
            var parentId = current.ParentId!;
            if (!board.Nodes.TryGetValue(parentId, out var parent) || parent is null) break;
            if (!visited.Add(parent.TaskId)) throw AttachmentErrors.Fail("invalid_attachment", 400, "board task hierarchy contains a cycle");
            current = parent;
        }
        var l1 = ValidateSegment(current.TaskId, "l1");
        return l1;
    }
}

public sealed class FileAttachmentBlobStore : IAttachmentBlobStore
{
    private readonly TeamRegistryProvider _registryProvider;
    public AttachmentStorageOptions Options { get; set; } = new();
    public Func<string, (long Free, long Total)>? DriveSpaceProvider { get; set; }
    private static readonly char Sep = Path.DirectorySeparatorChar;

    public FileAttachmentBlobStore(TeamRegistryProvider registryProvider) { _registryProvider = registryProvider; }

    private TeamRegistration Registration(string teamId)
    {
        var registry = _registryProvider.Current;
        if (registry is null || !registry.TryGet(teamId, out var registration) || string.IsNullOrWhiteSpace(registration.WorkspaceRoot))
            throw AttachmentErrors.Fail("invalid_attachment", 400, "team workspace unavailable");
        return registration;
    }

    private string WorkspaceRoot(string teamId) => TeamPathPolicy.NormalizePath(Registration(teamId).WorkspaceRoot);

    public string ResolveContentRootRelative(string teamId, string? pinnedContentRootRelative = null)
    {
        TeamKeys.TeamKey(teamId);
        if (!string.IsNullOrWhiteSpace(pinnedContentRootRelative))
        {
            var pinned = pinnedContentRootRelative!.Replace('\\', '/').Trim('/');
            if (string.Equals(pinned, ".moss-team", StringComparison.OrdinalIgnoreCase)) return ".moss-team";
            const string teamsPrefix = ".moss-team/teams/";
            if (pinned.StartsWith(teamsPrefix, StringComparison.OrdinalIgnoreCase))
            {
                var pinnedTeamId = pinned.Substring(teamsPrefix.Length);
                if (pinnedTeamId.Length > 0 && !pinnedTeamId.Contains('/') && IsRelatedTeamRoot(teamId, pinnedTeamId))
                    return ".moss-team/teams/" + pinnedTeamId;
            }
            throw AttachmentErrors.Fail("invalid_attachment", 400, "stored attachment content root is invalid");
        }
        var registry = _registryProvider.Current!;
        var workspace = WorkspaceRoot(teamId);
        var sameWorkspace = registry.Teams.Count(t => string.Equals(TeamPathPolicy.NormalizePath(t.WorkspaceRoot), workspace, StringComparison.OrdinalIgnoreCase));
        return sameWorkspace > 1 ? ".moss-team/teams/" + teamId : ".moss-team";
    }

    private bool IsRelatedTeamRoot(string teamId, string pinnedTeamId)
    {
        if (string.Equals(teamId, pinnedTeamId, StringComparison.Ordinal)) return true;
        var registry = _registryProvider.Current;
        if (registry is null || !registry.TryGet(pinnedTeamId, out var pinnedRegistration) || string.IsNullOrWhiteSpace(pinnedRegistration.WorkspaceRoot)) return false;
        var workspace = WorkspaceRoot(teamId);
        return string.Equals(TeamPathPolicy.NormalizePath(pinnedRegistration.WorkspaceRoot), workspace, StringComparison.OrdinalIgnoreCase);
    }

    public string GetContentRoot(string teamId, string? pinnedContentRootRelative = null)
    {
        var workspace = WorkspaceRoot(teamId);
        if (!Directory.Exists(workspace)) throw AttachmentErrors.Fail("invalid_attachment", 400, "team workspace unavailable");
        EnsureNotReparse(workspace, "workspace root");
        var relative = ResolveContentRootRelative(teamId, pinnedContentRootRelative);
        var root = Path.GetFullPath(Path.Combine(workspace, relative.Replace('/', Sep)));
        if (!IsUnder(workspace, root)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment content root escapes workspace");
        return root;
    }

    private static bool IsUnder(string root, string target)
    {
        var normalizedRoot = Path.GetFullPath(root).TrimEnd(Sep);
        var normalizedTarget = Path.GetFullPath(target);
        return normalizedTarget.StartsWith(normalizedRoot + Sep, StringComparison.OrdinalIgnoreCase);
    }

    private static void EnsureNotReparse(string path, string label)
    {
        try
        {
            if (!File.Exists(path) && !Directory.Exists(path)) return;
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment path crosses a reparse point: " + label);
        }
        catch (AttachmentException) { throw; }
        catch (Exception ex) when (AttachmentErrors.Find(ex) is null) { throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment path is unavailable: " + label); }
    }

    private static string[] SplitRelative(string relativePath)
    {
        if (string.IsNullOrEmpty(relativePath) || relativePath.StartsWith('/') || relativePath.StartsWith('\\') || relativePath.Contains('\\') || relativePath.Contains(':')) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment relative path is invalid");
        var parts = relativePath.Split('/');
        foreach (var part in parts)
        {
            if (part.Length == 0 || part is "." or "..") throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment relative path is invalid");
            foreach (var ch in part) if (ch < 0x20 || ch == 0x7f || ch == ':' || ch is '<' or '>' or '"' or '|' or '?' or '*') throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment relative path contains unsafe characters");
        }
        return parts;
    }

    public AttachmentStorageLocation ResolveLocation(string teamId, string attachmentId, string taskId, string? l1Id, int version, string originalName, string? pinnedContentRootRelative = null)
    {
        TeamKeys.TeamKey(teamId);
        AttachmentKeys.ValidateAttachmentId(attachmentId);
        var task = AttachmentL1Resolver.ValidateSegment(taskId, "task");
        if (version < 1) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment version must be >= 1");
        string? l1 = null;
        if (!string.IsNullOrEmpty(l1Id)) l1 = AttachmentL1Resolver.ValidateSegment(l1Id, "l1");
        var filePrefix = $"{attachmentId}__v{version}__";
        var remainingBytes = Math.Min(AttachmentNameSanitizer.MaxSanitizedUtf8Bytes, AttachmentNameSanitizer.MaxFileNameUtf8Bytes - Encoding.UTF8.GetByteCount(filePrefix));
        if (remainingBytes < 4) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment file name budget is too small");
        var sanitized = AttachmentNameSanitizer.TruncateUtf8(AttachmentNameSanitizer.Sanitize(originalName), remainingBytes).Trim('_', '.');
        if (sanitized.Length == 0) sanitized = "file";
        var fileName = filePrefix + sanitized;
        var contentRootRelative = ResolveContentRootRelative(teamId, pinnedContentRootRelative);
        var relativePath = l1 is null ? $"_root/attachments/team/{fileName}" : $"{l1}/attachments/{task}/{fileName}";
        _ = SplitRelative(relativePath);
        return new AttachmentStorageLocation
        {
            TeamId = teamId, AttachmentId = attachmentId, TaskId = task, L1Id = l1, Version = version, OriginalName = originalName, SanitizedName = sanitized,
            FileName = fileName, ContentRootRelative = contentRootRelative, RelativePath = relativePath, Scope = l1 is null ? "root" : "l1",
        };
    }

    public string LogicalRef(string teamId, string attachmentId, int version, string sha256) =>
        AttachmentRules.BlobRefPrefix + teamId + "/" + attachmentId + "/v" + version.ToString(System.Globalization.CultureInfo.InvariantCulture) + "-" + sha256 + ".bin";

    public string ResolvePhysicalPath(string teamId, string relativePath, string? pinnedContentRootRelative = null)
    {
        var parts = SplitRelative(relativePath);
        if (parts.Length < 4) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment relative path is invalid");
        if (string.Equals(parts[0], "_root", StringComparison.Ordinal))
        {
            if (parts.Length != 4 || parts[1] != "attachments" || parts[2] != "team") throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment relative path is invalid");
        }
        else if (string.Equals(parts[0], "_quarantine", StringComparison.OrdinalIgnoreCase) || parts[0].StartsWith('.') || parts[0].StartsWith('_'))
        {
            throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment relative path uses a reserved segment");
        }
        else
        {
            AttachmentL1Resolver.ValidateSegment(parts[0], "l1");
            if (parts.Length != 4 || parts[1] != "attachments") throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment relative path is invalid");
            AttachmentL1Resolver.ValidateSegment(parts[2], "task");
        }
        if (!AttachmentNameSanitizer.ContainsOnlySafeFileNameChars(parts[3]) || parts[3].StartsWith('.') || parts[3].EndsWith('.') || parts[3].EndsWith(' ')) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment file name is unsafe");
        var root = GetContentRoot(teamId, pinnedContentRootRelative);
        var physical = Path.GetFullPath(Path.Combine(root, string.Join(Sep, parts)));
        if (!IsUnder(root, physical)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment path escapes content root");
        return physical;
    }

    private string EnsureDirectoryChain(string teamId, string contentRootRelative, string relativeDirectory, bool create)
    {
        var workspace = WorkspaceRoot(teamId);
        if (!Directory.Exists(workspace)) throw AttachmentErrors.Fail("invalid_attachment", 400, "team workspace unavailable");
        EnsureNotReparse(workspace, "workspace root");
        var current = workspace;
        var segments = contentRootRelative.Split('/', StringSplitOptions.RemoveEmptyEntries).Concat(relativeDirectory.Split('/', StringSplitOptions.RemoveEmptyEntries)).ToArray();
        foreach (var part in segments)
        {
            if (part is "." or ".." || part.Length == 0) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment directory segment is invalid");
            foreach (var ch in part) if (ch < 0x20 || ch == 0x7f || ch is '/' or '\\' or ':' or '<' or '>' or '"' or '|' or '?' or '*') throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment directory segment contains unsafe characters");
            if (part.EndsWith('.') || part.EndsWith(' ')) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment directory segment has a trailing dot or space");
            current = Path.Combine(current, part);
            if (Directory.Exists(current))
            {
                EnsureNotReparse(current, part);
                continue;
            }
            if (File.Exists(current)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment path component is not a directory");
            if (!create) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment directory is missing");
            Directory.CreateDirectory(current);
            EnsureNotReparse(current, part);
        }
        if (!IsUnder(workspace, current)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment directory escapes workspace");
        return current;
    }

    private string EnsureExistingChain(string teamId, string contentRootRelative, string relativePath)
    {
        var workspace = WorkspaceRoot(teamId);
        var current = workspace;
        EnsureNotReparse(current, "workspace root");
        var rootParts = contentRootRelative.Split('/', StringSplitOptions.RemoveEmptyEntries);
        var pathParts = SplitRelative(relativePath);
        foreach (var part in rootParts.Concat(pathParts))
        {
            current = Path.Combine(current, part);
            if (!Directory.Exists(current) && !File.Exists(current)) throw AttachmentErrors.Fail("attachment_missing", 410, "attachment blob missing");
            EnsureNotReparse(current, part);
        }
        if (!IsUnder(workspace, current)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment path escapes content root");
        return current;
    }

    public string EnsureMaintenanceDirectory(string teamId, string? pinnedContentRootRelative, string relativeDirectory)
    {
        var pinned = ResolveContentRootRelative(teamId, pinnedContentRootRelative);
        return EnsureDirectoryChain(teamId, pinned, relativeDirectory, create: true);
    }

    private static string Sha256Hex(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "GetFinalPathNameByHandleW")]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder buffer, uint length, uint flags);

    private static void VerifyHandleIdentity(SafeFileHandle handle, string expectedPath)
    {
        if (!OperatingSystem.IsWindows()) return;
        var buffer = new StringBuilder(1024);
        var result = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
        if (result == 0) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment file handle identity unavailable");
        if (result >= buffer.Capacity)
        {
            buffer = new StringBuilder((int)result + 1);
            result = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
            if (result == 0 || result >= buffer.Capacity) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment file handle identity unavailable");
        }
        var actual = buffer.ToString();
        if (actual.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) actual = @"\\" + actual.Substring(8);
        else if (actual.StartsWith(@"\\?\", StringComparison.Ordinal)) actual = actual.Substring(4);
        var expected = Path.GetFullPath(expectedPath);
        if (!string.Equals(Path.GetFullPath(actual), expected, StringComparison.OrdinalIgnoreCase)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment file handle identity mismatch");
    }

    private void EnsureDiskHeadroom(string contentRoot, long incomingBytes)
    {
        long free, total;
        if (DriveSpaceProvider is not null) (free, total) = DriveSpaceProvider(contentRoot);
        else
        {
            var drive = new DriveInfo(Path.GetPathRoot(contentRoot)!);
            free = drive.AvailableFreeSpace;
            total = drive.TotalSize;
        }
        var reserve = Math.Max(Options.DiskWatermarkBytes, (long)(total * Options.DiskWatermarkRatio));
        if (free < reserve || free - incomingBytes < Options.DiskWatermarkBytes)
            throw AttachmentErrors.Fail("insufficient_storage", 507, "insufficient storage for attachment upload", retryable: false);
    }

    public async Task<AttachmentStagedFile> StageAsync(string teamId, AttachmentStorageLocation location, Stream content, string? pinnedContentRootRelative = null, CancellationToken ct = default)
    {
        if (content is null) throw AttachmentErrors.Fail("invalid_attachment", 400, "content stream is required");
        var pinned = string.IsNullOrEmpty(pinnedContentRootRelative) ? location.ContentRootRelative : pinnedContentRootRelative;
        var contentRoot = GetContentRoot(teamId, pinned);
        var relativeDir = location.RelativePath.Substring(0, location.RelativePath.Length - location.FileName.Length).TrimEnd('/');
        var directory = EnsureDirectoryChain(teamId, pinned, relativeDir, create: true);
        var targetPath = Path.GetFullPath(Path.Combine(directory, location.FileName));
        if (!IsUnder(contentRoot, targetPath)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment path escapes content root");
        EnsureDiskHeadroom(contentRoot, 0);
        var tempPath = Path.Combine(directory, $".{location.AttachmentId}__v{location.Version}__{Guid.NewGuid():N}.tmp");
        FileStream? stream = null;
        var buffer = ArrayPool<byte>.Shared.Rent(81920);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        long total = 0;
        try
        {
            stream = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, FileOptions.Asynchronous | FileOptions.WriteThrough);
            VerifyHandleIdentity(stream.SafeFileHandle, tempPath);
            EnsureNotReparse(directory, "attachment directory");
            int read;
            while ((read = await content.ReadAsync(buffer.AsMemory(0, buffer.Length), ct).ConfigureAwait(false)) > 0)
            {
                total += read;
                if (total > Options.MaxUploadBytes) throw AttachmentErrors.Fail("invalid_attachment", 400, "content too large");
                hash.AppendData(buffer, 0, read);
                await stream.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
            }
            await stream.FlushAsync(ct).ConfigureAwait(false);
            stream.Flush(flushToDisk: true);
            stream.Dispose();
            stream = null;
            EnsureDiskHeadroom(contentRoot, total);
            EnsureNotReparse(directory, "attachment directory");
            return new AttachmentStagedFile
            {
                TeamId = teamId, AttachmentId = location.AttachmentId, Version = location.Version, TempPath = tempPath, TargetPath = targetPath, Directory = directory,
                RelativePath = location.RelativePath, ContentRootRelative = pinned, Size = total, Sha256 = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant(),
            };
        }
        catch
        {
            if (stream is not null) { try { stream.Dispose(); } catch { } }
            try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
            throw;
        }
        finally { ArrayPool<byte>.Shared.Return(buffer); }
    }

    private string QuarantineStaged(string teamId, string pinned, AttachmentStorageLocation location, string tempPath)
    {
        var relativeDir = "_quarantine/attachments/" + location.AttachmentId;
        var dir = EnsureDirectoryChain(teamId, pinned, relativeDir, create: true);
        var name = $"{location.AttachmentId}__v{location.Version}__{Guid.NewGuid():N}.conflict.tmp";
        var target = Path.Combine(dir, name);
        File.Move(tempPath, target, overwrite: false);
        return relativeDir + "/" + name;
    }

    private async Task<AttachmentPublishResult> HandleExistingTargetAsync(string teamId, string pinned, AttachmentStorageLocation location, AttachmentStagedFile staged, string target)
    {
        if (Directory.Exists(target))
        {
            QuarantineStaged(teamId, pinned, location, staged.TempPath);
            staged.MarkConsumed();
            throw AttachmentErrors.Fail("attachment_blob_conflict", 409, "attachment target conflicts with an existing directory; staged content quarantined");
        }
        EnsureNotReparse(target, location.FileName);
        var info = new FileInfo(target);
        bool same = false;
        if (info.Exists && info.Length == staged.Size)
        {
            await using var existing = new FileStream(target, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous | FileOptions.SequentialScan);
            VerifyHandleIdentity(existing.SafeFileHandle, target);
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var buf = ArrayPool<byte>.Shared.Rent(81920);
            try
            {
                int read;
                while ((read = await existing.ReadAsync(buf.AsMemory(0, buf.Length)).ConfigureAwait(false)) > 0) hash.AppendData(buf, 0, read);
            }
            finally { ArrayPool<byte>.Shared.Return(buf); }
            same = string.Equals(Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant(), staged.Sha256, StringComparison.Ordinal);
        }
        if (same)
        {
            staged.Dispose();
            staged.MarkConsumed();
            return new AttachmentPublishResult { Outcome = "reused", RelativePath = location.RelativePath };
        }
        QuarantineStaged(teamId, pinned, location, staged.TempPath);
        staged.MarkConsumed();
        throw AttachmentErrors.Fail("attachment_blob_conflict", 409, "attachment target already exists with different content; staged content quarantined");
    }

    public async Task<AttachmentPublishResult> PublishAsync(string teamId, AttachmentStorageLocation location, AttachmentStagedFile staged, string? pinnedContentRootRelative = null, CancellationToken ct = default)
    {
        if (staged is null || !string.Equals(staged.TeamId, teamId, StringComparison.Ordinal) || !string.Equals(staged.AttachmentId, location.AttachmentId, StringComparison.Ordinal) || staged.Version != location.Version || !string.Equals(staged.RelativePath, location.RelativePath, StringComparison.Ordinal))
            throw AttachmentErrors.Fail("invalid_attachment", 400, "staged upload does not match attachment location");
        if (!File.Exists(staged.TempPath)) throw AttachmentErrors.Fail("invalid_attachment", 400, "staged upload is missing");
        var pinned = string.IsNullOrEmpty(pinnedContentRootRelative) ? location.ContentRootRelative : pinnedContentRootRelative;
        var contentRoot = GetContentRoot(teamId, pinned);
        var relativeDir = location.RelativePath.Substring(0, location.RelativePath.Length - location.FileName.Length).TrimEnd('/');
        var directory = EnsureDirectoryChain(teamId, pinned, relativeDir, create: true);
        var target = Path.GetFullPath(Path.Combine(directory, location.FileName));
        if (!IsUnder(contentRoot, target)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment path escapes content root");
        if (File.Exists(target) || Directory.Exists(target)) return await HandleExistingTargetAsync(teamId, pinned, location, staged, target).ConfigureAwait(false);
        var tempSha = await HashFileAsync(staged.TempPath, ct).ConfigureAwait(false);
        var tempLength = new FileInfo(staged.TempPath).Length;
        if (!string.Equals(tempSha, staged.Sha256, StringComparison.OrdinalIgnoreCase) || tempLength != staged.Size)
        {
            try { QuarantineStaged(teamId, pinned, location, staged.TempPath); staged.MarkConsumed(); } catch { }
            throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "staged upload changed before publish");
        }
        try
        {
            File.Move(staged.TempPath, target, overwrite: false);
        }
        catch (IOException) when (File.Exists(target) || Directory.Exists(target))
        {
            return await HandleExistingTargetAsync(teamId, pinned, location, staged, target).ConfigureAwait(false);
        }
        staged.MarkConsumed();
        EnsureNotReparse(directory, "attachment directory");
        EnsureNotReparse(target, location.FileName);
        var info = new FileInfo(target);
        if (!info.Exists || info.Length != staged.Size) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "published attachment size mismatch");
        return new AttachmentPublishResult { Outcome = "published", RelativePath = location.RelativePath };
    }

    public async Task<byte[]> ReadAsync(string teamId, string relativePath, string expectedSha256, long expectedSize, string? pinnedContentRootRelative = null, CancellationToken ct = default)
    {
        var pinned = ResolveContentRootRelative(teamId, pinnedContentRootRelative);
        var physical = ResolvePhysicalPath(teamId, relativePath, pinned);
        if (!File.Exists(physical) || Directory.Exists(physical)) throw AttachmentErrors.Fail("attachment_missing", 410, "attachment blob missing");
        var checkedPath = EnsureExistingChain(teamId, pinned, relativePath);
        if (!string.Equals(checkedPath, physical, StringComparison.OrdinalIgnoreCase)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment path mismatch");
        FileStream stream;
        try { stream = new FileStream(physical, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous | FileOptions.SequentialScan); }
        catch (FileNotFoundException) { throw AttachmentErrors.Fail("attachment_missing", 410, "attachment blob missing"); }
        catch (DirectoryNotFoundException) { throw AttachmentErrors.Fail("attachment_missing", 410, "attachment blob missing"); }
        await using (stream)
        {
            VerifyHandleIdentity(stream.SafeFileHandle, physical);
            EnsureExistingChain(teamId, pinned, relativePath);
            if (stream.Length != expectedSize) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "attachment blob size mismatch");
            var buffer = ArrayPool<byte>.Shared.Rent(81920);
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            using var memory = new MemoryStream(expectedSize > int.MaxValue ? 0 : (int)expectedSize);
            try
            {
                int read;
                while ((read = await stream.ReadAsync(buffer.AsMemory(0, buffer.Length), ct).ConfigureAwait(false)) > 0)
                {
                    hash.AppendData(buffer, 0, read);
                    memory.Write(buffer, 0, read);
                }
            }
            finally { ArrayPool<byte>.Shared.Return(buffer); }
            var actual = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
            if (!string.Equals(actual, expectedSha256, StringComparison.Ordinal) || memory.Length != expectedSize)
                throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "attachment blob integrity mismatch");
            return memory.ToArray();
        }
    }

    public async Task<VerifiedAttachmentFile> OpenVerifiedAsync(string teamId, string relativePath, string expectedSha256, long expectedSize, string? pinnedContentRootRelative = null, CancellationToken ct = default)
    {
        var pinned = ResolveContentRootRelative(teamId, pinnedContentRootRelative);
        var physical = ResolvePhysicalPath(teamId, relativePath, pinned);
        if (!File.Exists(physical) || Directory.Exists(physical)) throw AttachmentErrors.Fail("attachment_missing", 410, "attachment blob missing");
        var checkedPath = EnsureExistingChain(teamId, pinned, relativePath);
        if (!string.Equals(checkedPath, physical, StringComparison.OrdinalIgnoreCase)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment path mismatch");
        FileStream stream;
        try { stream = new FileStream(physical, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous | FileOptions.SequentialScan); }
        catch (FileNotFoundException) { throw AttachmentErrors.Fail("attachment_missing", 410, "attachment blob missing"); }
        catch (DirectoryNotFoundException) { throw AttachmentErrors.Fail("attachment_missing", 410, "attachment blob missing"); }
        try
        {
            VerifyHandleIdentity(stream.SafeFileHandle, physical);
            EnsureExistingChain(teamId, pinned, relativePath);
            if (stream.Length != expectedSize) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "attachment blob size mismatch");
            var rented = ArrayPool<byte>.Shared.Rent(81920);
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            long total = 0;
            try
            {
                int read;
                while ((read = await stream.ReadAsync(rented.AsMemory(0, rented.Length), ct).ConfigureAwait(false)) > 0)
                {
                    total += read;
                    hash.AppendData(rented, 0, read);
                }
            }
            finally { ArrayPool<byte>.Shared.Return(rented); }
            if (total != expectedSize) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "attachment blob size mismatch");
            var actual = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
            if (!string.Equals(actual, expectedSha256, StringComparison.OrdinalIgnoreCase)) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "attachment blob integrity mismatch");
            stream.Seek(0, SeekOrigin.Begin);
            return VerifiedAttachmentFile.FromStream(stream, expectedSize, actual, relativePath, pinned);
        }
        catch
        {
            await stream.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    public bool Exists(string teamId, string relativePath, string? pinnedContentRootRelative = null)
    {
        try
        {
            var pinned = ResolveContentRootRelative(teamId, pinnedContentRootRelative);
            var physical = ResolvePhysicalPath(teamId, relativePath, pinned);
            EnsureExistingChainNoReparse(teamId, pinned, relativePath);
            if (!File.Exists(physical)) return false;
            EnsureNotReparse(physical, "attachment blob");
            return true;
        }
        catch (AttachmentException) { throw; }
        catch (Exception ex) when (AttachmentErrors.Find(ex) is null) { return false; }
    }

    public bool Delete(string teamId, string relativePath, string? pinnedContentRootRelative = null)
    {
        var pinned = ResolveContentRootRelative(teamId, pinnedContentRootRelative);
        var physical = ResolvePhysicalPath(teamId, relativePath, pinned);
        if (!File.Exists(physical)) return false;
        EnsureNotReparse(physical, "attachment blob");
        EnsureExistingChain(teamId, pinned, relativePath);
        File.Delete(physical);
        return true;
    }

    private string? LegacyPhysicalPath(string teamId, string? reference)
    {
        if (string.IsNullOrEmpty(reference) || !reference.StartsWith(AttachmentRules.BlobRefPrefix, StringComparison.Ordinal)) return null;
        var rel = reference.Substring(AttachmentRules.BlobRefPrefix.Length).Replace('\\', '/');
        var parts = rel.Split('/');
        if (parts.Length != 3 || !string.Equals(parts[0], teamId, StringComparison.Ordinal)) return null;
        try
        {
            AttachmentKeys.ValidateAttachmentId(parts[1]);
            if (!Regex.IsMatch(parts[2], @"^v[1-9][0-9]*-[a-f0-9]{64}\.bin$")) return null;
            var root = Path.GetFullPath(Path.Combine(WorkspaceRoot(teamId), ".moss-team", "blobs", "attachments"));
            var path = Path.GetFullPath(Path.Combine(root, parts[0], parts[1], parts[2]));
            if (!IsUnder(root, path)) return null;
            return path;
        }
        catch (Exception ex) when (AttachmentErrors.Find(ex) is null) { return null; }
    }

    public string? LegacyPhysicalPathFor(string teamId, string? reference) => LegacyPhysicalPath(teamId, reference);

    private static bool HasReparsePoint(string path)
    {
        try
        {
            if (!File.Exists(path) && !Directory.Exists(path)) return false;
            return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
        }
        catch { return false; }
    }

    private void EnsureExistingChainNoReparse(string teamId, string pinned, string relativePath)
    {
        var workspace = WorkspaceRoot(teamId);
        EnsureNotReparse(workspace, "workspace root");
        var current = workspace;
        var parts = pinned.Split('/', StringSplitOptions.RemoveEmptyEntries).Concat(SplitRelative(relativePath)).ToArray();
        foreach (var part in parts)
        {
            current = Path.Combine(current, part);
            if (!Directory.Exists(current) && !File.Exists(current)) return;
            EnsureNotReparse(current, part);
        }
    }

    private void EnsureLegacyChain(string teamId, string physicalPath, bool allowMissing)
    {
        var workspace = WorkspaceRoot(teamId);
        EnsureNotReparse(workspace, "workspace root");
        var relative = Path.GetRelativePath(workspace, physicalPath);
        var current = workspace;
        foreach (var part in relative.Split(new[] { Sep, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries))
        {
            if (part is "." or "..") throw AttachmentErrors.Fail("invalid_attachment", 400, "legacy attachment path is invalid");
            current = Path.Combine(current, part);
            if (!Directory.Exists(current) && !File.Exists(current))
            {
                if (allowMissing) return;
                throw AttachmentErrors.Fail("attachment_missing", 410, "legacy attachment blob missing");
            }
            EnsureNotReparse(current, part);
        }
    }

    private static async Task<string> HashFileAsync(string path, CancellationToken ct = default)
    {
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous | FileOptions.SequentialScan);
        var rented = ArrayPool<byte>.Shared.Rent(81920);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        try
        {
            int read;
            while ((read = await stream.ReadAsync(rented.AsMemory(0, rented.Length), ct).ConfigureAwait(false)) > 0) hash.AppendData(rented, 0, read);
        }
        finally { ArrayPool<byte>.Shared.Return(rented); }
        return Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
    }

    public async Task VerifyLegacyAsync(string teamId, string logicalBlobRef, string expectedSha256, long expectedSize, CancellationToken ct = default)
    {
        var path = LegacyPhysicalPath(teamId, logicalBlobRef);
        if (path is null) throw AttachmentErrors.Fail("attachment_missing", 410, "legacy attachment blob missing");
        EnsureLegacyChain(teamId, path, allowMissing: false);
        if (!File.Exists(path)) throw AttachmentErrors.Fail("attachment_missing", 410, "legacy attachment blob missing");
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous | FileOptions.SequentialScan);
        VerifyHandleIdentity(stream.SafeFileHandle, path);
        if (stream.Length != expectedSize) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "legacy attachment blob size mismatch");
        var rented = ArrayPool<byte>.Shared.Rent(81920);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        long total = 0;
        try
        {
            int read;
            while ((read = await stream.ReadAsync(rented.AsMemory(0, rented.Length), ct).ConfigureAwait(false)) > 0) { total += read; hash.AppendData(rented, 0, read); }
        }
        finally { ArrayPool<byte>.Shared.Return(rented); }
        if (total != expectedSize || !string.Equals(Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant(), expectedSha256, StringComparison.Ordinal))
            throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "legacy attachment blob integrity mismatch");
    }

    public FileStream OpenLegacyForCopy(string teamId, string logicalBlobRef)
    {
        var path = LegacyPhysicalPath(teamId, logicalBlobRef);
        if (path is null) throw AttachmentErrors.Fail("invalid_attachment", 400, "legacy attachment blob reference is invalid");
        EnsureLegacyChain(teamId, path, allowMissing: false);
        if (!File.Exists(path)) throw AttachmentErrors.Fail("attachment_missing", 410, "legacy attachment blob missing");
        var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous | FileOptions.SequentialScan);
        VerifyHandleIdentity(stream.SafeFileHandle, path);
        return stream;
    }

    public (string Status, long Size, string Sha256, string Detail) ProbeNewFile(string teamId, string relativePath, string? pinnedContentRootRelative = null)
    {
        try
        {
            var pinned = ResolveContentRootRelative(teamId, pinnedContentRootRelative);
            var physical = ResolvePhysicalPath(teamId, relativePath, pinned);
            var workspace = WorkspaceRoot(teamId);
            if (HasReparsePoint(workspace)) return ("reparse", 0, "", "workspace root is a reparse point");
            var current = workspace;
            foreach (var part in pinned.Split('/', StringSplitOptions.RemoveEmptyEntries).Concat(SplitRelative(relativePath)))
            {
                current = Path.Combine(current, part);
                if (!Directory.Exists(current) && !File.Exists(current)) return ("missing", 0, "", "path component missing");
                if (HasReparsePoint(current)) return ("reparse", 0, "", "reparse point in path chain");
            }
            if (Directory.Exists(physical)) return ("invalid", 0, "", "attachment blob path is a directory");
            if (!File.Exists(physical)) return ("missing", 0, "", "attachment blob missing");
            using var stream = new FileStream(physical, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.SequentialScan);
            VerifyHandleIdentity(stream.SafeFileHandle, physical);
            var length = stream.Length;
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var rented = ArrayPool<byte>.Shared.Rent(81920);
            try { int read; while ((read = stream.Read(rented, 0, rented.Length)) > 0) hash.AppendData(rented, 0, read); }
            finally { ArrayPool<byte>.Shared.Return(rented); }
            return ("ok", length, Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant(), "");
        }
        catch (AttachmentException ex) { return ("invalid", 0, "", ex.Code + ": " + ex.Message); }
        catch (IOException ex) { return ("error", 0, "", ex.GetType().Name); }
        catch (UnauthorizedAccessException ex) { return ("error", 0, "", ex.GetType().Name); }
    }

    public (string Status, long Size, string Sha256, string Detail) ProbeLegacyFile(string teamId, string logicalBlobRef)
    {
        try
        {
            var path = LegacyPhysicalPath(teamId, logicalBlobRef);
            if (path is null) return ("invalid", 0, "", "legacy blob reference is invalid");
            var workspace = WorkspaceRoot(teamId);
            if (HasReparsePoint(workspace)) return ("reparse", 0, "", "workspace root is a reparse point");
            var current = workspace;
            foreach (var part in Path.GetRelativePath(workspace, path).Split(new[] { Sep, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries))
            {
                current = Path.Combine(current, part);
                if (!Directory.Exists(current) && !File.Exists(current)) return ("missing", 0, "", "legacy path component missing");
                if (HasReparsePoint(current)) return ("reparse", 0, "", "reparse point in legacy path chain");
            }
            if (!File.Exists(path)) return ("missing", 0, "", "legacy blob missing");
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.SequentialScan);
            VerifyHandleIdentity(stream.SafeFileHandle, path);
            var length = stream.Length;
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var rented = ArrayPool<byte>.Shared.Rent(81920);
            try { int read; while ((read = stream.Read(rented, 0, rented.Length)) > 0) hash.AppendData(rented, 0, read); }
            finally { ArrayPool<byte>.Shared.Return(rented); }
            return ("ok", length, Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant(), "");
        }
        catch (AttachmentException ex) { return ("invalid", 0, "", ex.Code + ": " + ex.Message); }
        catch (IOException ex) { return ("error", 0, "", ex.GetType().Name); }
        catch (UnauthorizedAccessException ex) { return ("error", 0, "", ex.GetType().Name); }
    }

    public async Task<byte[]?> ReadLegacyAsync(string teamId, string? logicalBlobRef, string expectedSha256, long expectedSize, CancellationToken ct = default)
    {
        var path = LegacyPhysicalPath(teamId, logicalBlobRef);
        if (path is null) return null;
        EnsureLegacyChain(teamId, path, allowMissing: true);
        if (!File.Exists(path)) throw AttachmentErrors.Fail("attachment_missing", 410, "legacy attachment blob missing");
        EnsureNotReparse(path, "legacy attachment blob");
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous | FileOptions.SequentialScan);
        VerifyHandleIdentity(stream.SafeFileHandle, path);
        if (stream.Length != expectedSize) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "legacy attachment blob size mismatch");
        using var memory = new MemoryStream(expectedSize > int.MaxValue ? 0 : (int)expectedSize);
        await stream.CopyToAsync(memory, ct).ConfigureAwait(false);
        var bytes = memory.ToArray();
        if (!string.Equals(Sha256Hex(bytes), expectedSha256, StringComparison.Ordinal)) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "legacy attachment blob integrity mismatch");
        return bytes;
    }

    public string? LegacyDirectory(string teamId, string attachmentId)
    {
        try
        {
            AttachmentKeys.ValidateAttachmentId(attachmentId);
            var workspace = WorkspaceRoot(teamId);
            var root = Path.GetFullPath(Path.Combine(workspace, ".moss-team", "blobs", "attachments"));
            return Path.GetFullPath(Path.Combine(root, teamId, attachmentId));
        }
        catch (Exception ex) when (AttachmentErrors.Find(ex) is null) { return null; }
    }

    public bool DeleteLegacy(string teamId, string reference)
    {
        var path = LegacyPhysicalPath(teamId, reference);
        if (path is null || !File.Exists(path)) return false;
        EnsureLegacyChain(teamId, path, allowMissing: false);
        EnsureNotReparse(path, "legacy attachment blob");
        File.Delete(path);
        try { var dir = Path.GetDirectoryName(path); if (dir is not null && Directory.Exists(dir) && !Directory.EnumerateFileSystemEntries(dir).Any()) Directory.Delete(dir); } catch { }
        return true;
    }

    public List<string> ListLegacy(string teamId, string attachmentId)
    {
        var refs = new List<string>();
        var dir = LegacyDirectory(teamId, attachmentId);
        if (dir is null || !Directory.Exists(dir)) return refs;
        try
        {
            var legacyRoot = Path.GetFullPath(Path.Combine(WorkspaceRoot(teamId), ".moss-team", "blobs", "attachments"));
            EnsureLegacyChain(teamId, dir, allowMissing: true);
            if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0) return refs;
            if (!IsUnder(legacyRoot, dir + Sep)) return refs;
        }
        catch { return refs; }
        foreach (var file in Directory.GetFiles(dir, "*.bin").OrderBy(f => f, StringComparer.Ordinal))
        {
            if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) continue;
            refs.Add(AttachmentRules.BlobRefPrefix + teamId + "/" + attachmentId + "/" + Path.GetFileName(file));
        }
        return refs;
    }
}
