using System.Runtime.CompilerServices;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Orleans.Serialization;
using Orleans.Transactions;

namespace DshMossTeam.Platform;

public sealed class AttachmentReconcileOptions
{
    public bool Repair { get; set; }
    public int PageSize { get; set; } = 100;
    public int DelayBetweenPagesMs { get; set; } = 5;
    public int FilePageSize { get; set; } = 200;
    public int DelayBetweenFilePagesMs { get; set; } = 0;
    public int MaxScannedFiles { get; set; } = int.MaxValue;
    public int MaxItems { get; set; } = int.MaxValue;
    public TimeSpan StaleTempAge { get; set; } = TimeSpan.FromHours(24);
    public bool ScanLegacy { get; set; } = true;
    public string RunId { get; set; } = "";
    public long NowMs { get; set; }
}

public sealed class AttachmentReconcileIssue
{
    public string Kind { get; set; } = "";
    public string Area { get; set; } = "new";
    public string TeamId { get; set; } = "";
    public string AttachmentId { get; set; } = "";
    public string TaskId { get; set; } = "";
    public int Version { get; set; }
    public string RelativePath { get; set; } = "";
    public string BlobRef { get; set; } = "";
    public long ExpectedSize { get; set; }
    public long ActualSize { get; set; }
    public string ExpectedSha256 { get; set; } = "";
    public string ActualSha256 { get; set; } = "";
    public string Detail { get; set; } = "";
    public string RepairAction { get; set; } = "";
}

public sealed class AttachmentReconcileRepair
{
    public string IssueKind { get; set; } = "";
    public string Area { get; set; } = "new";
    public string AttachmentId { get; set; } = "";
    public string RelativePath { get; set; } = "";
    public string Action { get; set; } = "";
    public string Result { get; set; } = "";
    public string EvidenceRelativePath { get; set; } = "";
    public long GraceUntilMs { get; set; }
    public long QuarantineUntilMs { get; set; }
    public string Detail { get; set; } = "";
}

public sealed class AttachmentReconcileReport
{
    public string TeamId { get; set; } = "";
    public string RunId { get; set; } = "";
    public bool DryRun { get; set; } = true;
    public long StartedAtMs { get; set; }
    public long DurationMs { get; set; }
    public int Pages { get; set; }
    public int ItemsScanned { get; set; }
    public int MetadataRows { get; set; }
    public int MetadataCorrupt { get; set; }
    public int ScannedNewFiles { get; set; }
    public int ScannedLegacyFiles { get; set; }
    public int FilePages { get; set; }
    public bool FileScanTruncated { get; set; }
    public List<AttachmentReconcileIssue> Issues { get; set; } = new();
    public List<AttachmentReconcileRepair> Repairs { get; set; } = new();
}

public sealed class AttachmentMetadataRow
{
    public string GrainId { get; set; } = "";
    public string AttachmentId { get; set; } = "";
    public AttachmentState? State { get; set; }
    public string Error { get; set; } = "";
}

public static class AttachmentMaintenanceMetadata
{
    public static string EscapeLike(string value) => (value ?? "").Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");

    public static List<AttachmentMetadataRow> ReadRows(TeamRegistryProvider registryProvider, Serializer serializer, string teamId)
    {
        var registry = registryProvider.Current;
        if (registry is null || !registry.TryGet(teamId, out var registration) || string.IsNullOrWhiteSpace(registration.DbPathResolved))
            throw AttachmentErrors.Fail("invalid_attachment", 400, "team database unavailable for attachment maintenance");
        var rows = new List<AttachmentMetadataRow>();
        using var connection = new SqliteConnection("Data Source=" + registration.DbPathResolved + ";Mode=ReadOnly;Pooling=False");
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT grain_id, payload FROM grain_state WHERE state_name='attachment' AND grain_id LIKE $prefix ESCAPE '\\' ORDER BY grain_id";
        var attachmentPrefix = TeamKeys.AttachmentPrefix(teamId);
        command.Parameters.AddWithValue("$prefix", EscapeLike(attachmentPrefix) + "%");
        var exactPrefix = attachmentPrefix;
        using var reader = command.ExecuteReader();
        while (reader.Read())
        {
            var grainId = reader.GetString(0);
            if (!grainId.StartsWith(exactPrefix, StringComparison.Ordinal)) continue;
            var payload = (byte[])reader.GetValue(1);
            var row = new AttachmentMetadataRow { GrainId = grainId, AttachmentId = grainId.Contains('/') ? grainId[(grainId.LastIndexOf('/') + 1)..] : grainId };
            try
            {
                row.State = DecodeState(payload, serializer);
            }
            catch (Exception error)
            {
                row.Error = error.GetType().Name + ": " + error.Message;
            }
            rows.Add(row);
        }
        return rows;
    }

    public static AttachmentState DecodeState(byte[] bytes, Serializer serializer)
    {
        if (bytes.Length < 7 || bytes[0] != (byte)'D' || bytes[1] != (byte)'M' || bytes[2] != (byte)'T' || bytes[3] != (byte)'G') throw new InvalidDataException("bad grain state envelope magic");
        if (bytes[4] != 1) throw new InvalidDataException("unsupported grain state envelope version");
        var typeLength = bytes[5] | (bytes[6] << 8);
        if (typeLength == 0 || bytes.Length < 7 + typeLength) throw new InvalidDataException("bad grain state envelope type length");
        var typeTag = Encoding.UTF8.GetString(bytes, 7, typeLength);
        if (!typeTag.StartsWith("Orleans.Transactions.TransactionalStateRecord`1[[DshMossTeam.Platform.AttachmentState", StringComparison.Ordinal)) throw new InvalidDataException("grain state is not an attachment state record");
        var payload = new byte[bytes.Length - 7 - typeLength];
        Buffer.BlockCopy(bytes, 7 + typeLength, payload, 0, payload.Length);
        var record = serializer.Deserialize<TransactionalStateRecord<AttachmentState>>(payload) ?? throw new InvalidDataException("attachment state payload is empty");
        return record.CommittedState ?? throw new InvalidDataException("attachment state record has no committed state");
    }
}

public sealed class AttachmentTaskIndexBackfillReport
{
    public int Scanned { get; set; }
    public int Registered { get; set; }
    public int SkippedDeleted { get; set; }
    public int SkippedInvalid { get; set; }
    public int Corrupt { get; set; }
}

public static class AttachmentTaskIndexBackfill
{
    public static async Task<AttachmentTaskIndexBackfillReport> RunAsync(TeamRegistryProvider registryProvider, IGrainFactory grains, Serializer serializer, string teamId, CancellationToken ct = default)
    {
        var rows = AttachmentMaintenanceMetadata.ReadRows(registryProvider, serializer, teamId);
        return await RunRowsAsync(rows, grains, teamId, ct).ConfigureAwait(false);
    }

    public static async Task<AttachmentTaskIndexBackfillReport> RunRowsAsync(IReadOnlyList<AttachmentMetadataRow> rows, IGrainFactory grains, string teamId, CancellationToken ct = default)
    {
        var report = new AttachmentTaskIndexBackfillReport { Scanned = rows.Count };
        foreach (var row in rows)
        {
            ct.ThrowIfCancellationRequested();
            var state = row.State;
            if (state is null) { report.Corrupt++; continue; }
            if (string.Equals(state.Status, "deleted", StringComparison.Ordinal)) { report.SkippedDeleted++; continue; }
            if (string.IsNullOrWhiteSpace(state.AttachmentId) || string.IsNullOrWhiteSpace(state.TaskId) || !string.Equals(state.TeamId, teamId, StringComparison.Ordinal)) { report.SkippedInvalid++; continue; }
            try
            {
                var id = AttachmentKeys.ValidateAttachmentId(state.AttachmentId);
                string indexKey;
                try { indexKey = AttachmentTaskIndexKeys.IndexKey(teamId, state.TaskId); }
                catch (InvalidOperationException) { report.SkippedInvalid++; continue; }
                var index = grains.GetGrain<IAttachmentTaskIndexGrain>(indexKey);
                await index.RegisterAsync(DiscussionActor.System(), id).ConfigureAwait(false);
                report.Registered++;
            }
            catch (ArgumentException) { report.SkippedInvalid++; }
            catch (InvalidOperationException) { report.SkippedInvalid++; }
        }
        return report;
    }
}

public sealed class AttachmentReconcileService
{
    private static readonly Regex L1Name = new("^[a-z0-9][a-z0-9._-]{0,63}$", RegexOptions.CultureInvariant);
    private static readonly HashSet<string> ReservedTopNames = new(StringComparer.OrdinalIgnoreCase) { "teams", "blobs", "materials", "backups", "turn-journal", "registry", "audit-spool", "attachments", "quarantine", "migration" };
    private readonly TeamRegistryProvider registryProvider;
    private readonly IGrainFactory grains;
    private readonly Serializer serializer;
    private readonly FileAttachmentBlobStore store;

    public AttachmentReconcileService(TeamRegistryProvider registryProvider, IGrainFactory grains, Serializer serializer)
    {
        this.registryProvider = registryProvider;
        this.grains = grains;
        this.serializer = serializer;
        store = new FileAttachmentBlobStore(registryProvider);
    }

    private static bool HasReparse(string path)
    {
        try
        {
            if (!File.Exists(path) && !Directory.Exists(path)) return false;
            return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
        }
        catch { return false; }
    }

    private static string Posix(string value) => value.Replace('\\', '/');

    private static void AddLegacyRef(Dictionary<string, HashSet<string>> refs, string attachmentId, string reference)
    {
        if (string.IsNullOrEmpty(attachmentId) || string.IsNullOrEmpty(reference)) return;
        if (!refs.TryGetValue(attachmentId, out var set)) { set = new HashSet<string>(StringComparer.Ordinal); refs[attachmentId] = set; }
        set.Add(reference);
    }

    public async Task<AttachmentReconcileReport> RunAsync(string teamId, AttachmentReconcileOptions? options = null, CancellationToken ct = default)
    {
        options ??= new AttachmentReconcileOptions();
        var runId = AttachmentMaintenancePaths.ValidateRunId(string.IsNullOrWhiteSpace(options.RunId) ? "reconcile-" + Guid.NewGuid().ToString("N")[..12] : options.RunId);
        var nowMs = options.NowMs > 0 ? options.NowMs : DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var report = new AttachmentReconcileReport { TeamId = teamId, RunId = runId, DryRun = !options.Repair, StartedAtMs = nowMs };
        var rows = AttachmentMaintenanceMetadata.ReadRows(registryProvider, serializer, teamId);
        report.MetadataRows = rows.Count;
        var states = new List<AttachmentState>();
        foreach (var row in rows)
        {
            if (row.State is not null) { if (!string.IsNullOrEmpty(row.State.AttachmentId)) states.Add(row.State); }
            else
            {
                report.MetadataCorrupt++;
                report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.MetadataCorrupt, Area = "new", TeamId = teamId, AttachmentId = row.AttachmentId, Detail = row.Error, RepairAction = options.Repair ? "none:manual_review" : "" });
            }
        }
        var newRoot = store.GetContentRoot(teamId, null);
        var refNew = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var refLegacy = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        foreach (var state in states)
        {
            if (!string.IsNullOrEmpty(state.RelativePath)) refNew.Add(Posix(state.RelativePath));
            if (!string.IsNullOrEmpty(state.BlobRef)) AddLegacyRef(refLegacy, state.AttachmentId, state.BlobRef);
            foreach (var version in state.Versions ?? new List<AttachmentVersionRecord>())
            {
                if (!string.IsNullOrEmpty(version.RelativePath)) refNew.Add(Posix(version.RelativePath));
                if (!string.IsNullOrEmpty(version.BlobRef)) AddLegacyRef(refLegacy, state.AttachmentId, version.BlobRef);
            }
        }
        var pageSize = Math.Max(1, options.PageSize);
        for (var offset = 0; offset < states.Count && report.ItemsScanned < options.MaxItems; offset += pageSize)
        {
            if (report.Pages > 0 && options.DelayBetweenPagesMs > 0) await Task.Delay(options.DelayBetweenPagesMs, ct).ConfigureAwait(false);
            report.Pages++;
            foreach (var state in states.Skip(offset).Take(pageSize))
            {
                if (report.ItemsScanned >= options.MaxItems) break;
                report.ItemsScanned++;
                CheckState(teamId, state, report, nowMs);
            }
            ct.ThrowIfCancellationRequested();
        }
        await ScanNewAreaAsync(teamId, newRoot, refNew, report, options, nowMs, ct).ConfigureAwait(false);
        if (options.ScanLegacy) await ScanLegacyAreaAsync(teamId, refLegacy, report, options, nowMs, ct).ConfigureAwait(false);
        if (options.Repair) await RepairAsync(teamId, newRoot, states, rows, report, options, nowMs).ConfigureAwait(false);
        report.DurationMs = Math.Max(0, (options.NowMs > 0 ? options.NowMs : DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) - nowMs);
        return report;
    }

    private void CheckState(string teamId, AttachmentState state, AttachmentReconcileReport report, long nowMs)
    {
        if (!string.Equals(state.Status, "ready", StringComparison.Ordinal)) return;
        var area = "new";
        var relativePath = "";
        var blobRef = "";
        (string Status, long Size, string Sha256, string Detail) probe;
        if (!string.IsNullOrEmpty(state.RelativePath))
        {
            relativePath = Posix(state.RelativePath);
            probe = store.ProbeNewFile(teamId, state.RelativePath, string.IsNullOrEmpty(state.ContentRootRelative) ? null : state.ContentRootRelative);
        }
        else if (!string.IsNullOrEmpty(state.BlobRef))
        {
            area = "legacy";
            blobRef = state.BlobRef;
            probe = store.ProbeLegacyFile(teamId, state.BlobRef);
        }
        else
        {
            report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.Missing, Area = area, TeamId = teamId, AttachmentId = state.AttachmentId, TaskId = state.TaskId ?? "", Version = state.Version, ExpectedSize = state.Size, ExpectedSha256 = state.Sha256 ?? "", Detail = "metadata has neither relativePath nor blobRef" });
            return;
        }
        AttachmentReconcileIssue Issue(string kind, string detail) => new()
        {
            Kind = kind, Area = area, TeamId = teamId, AttachmentId = state.AttachmentId, TaskId = state.TaskId ?? "", Version = state.Version,
            RelativePath = relativePath, BlobRef = blobRef, ExpectedSize = state.Size, ActualSize = probe.Size, ExpectedSha256 = state.Sha256 ?? "", ActualSha256 = probe.Sha256, Detail = detail,
        };
        switch (probe.Status)
        {
            case "missing":
                report.Issues.Add(Issue(AttachmentReconcileIssueKinds.Missing, area == "legacy" ? "legacy blob missing" : "blob missing"));
                return;
            case "reparse":
                report.Issues.Add(Issue(AttachmentReconcileIssueKinds.UnexpectedReparse, probe.Detail));
                return;
            case "invalid":
            case "error":
                report.Issues.Add(Issue(AttachmentReconcileIssueKinds.PathEscape, probe.Detail));
                return;
            case "ok":
                if (probe.Size != state.Size) report.Issues.Add(Issue(AttachmentReconcileIssueKinds.SizeMismatch, "size differs from metadata"));
                if (!string.Equals(probe.Sha256, state.Sha256, StringComparison.Ordinal)) report.Issues.Add(Issue(AttachmentReconcileIssueKinds.HashMismatch, "sha256 differs from metadata"));
                return;
        }
    }

    private async Task ScanNewAreaAsync(string teamId, string newRoot, HashSet<string> refNew, AttachmentReconcileReport report, AttachmentReconcileOptions options, long nowMs, CancellationToken ct)
    {
        var root = Path.GetFullPath(newRoot);
        if (!Directory.Exists(root)) return;
        if (HasReparse(root)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "new", TeamId = teamId, Detail = "content root is a reparse point" }); return; }
        var filePageSize = Math.Max(1, options.FilePageSize);
        IEnumerable<string> topEntries;
        try { topEntries = Directory.EnumerateFileSystemEntries(root, "*", SearchOption.TopDirectoryOnly).OrderBy(x => x, StringComparer.Ordinal).ToList(); }
        catch (IOException) { return; }
        foreach (var top in topEntries)
        {
            if (report.FileScanTruncated) break;
            var name = Path.GetFileName(top);
            if (name == "_root")
            {
                if (HasReparse(top)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "new", TeamId = teamId, RelativePath = "_root", Detail = "reparse point in attachment path" }); continue; }
                var attachments = Path.Combine(top, "attachments");
                if (!Directory.Exists(attachments)) continue;
                if (HasReparse(attachments)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "new", TeamId = teamId, RelativePath = "_root/attachments", Detail = "reparse point in attachment path" }); continue; }
                var teamDir = Path.Combine(attachments, "team");
                if (!Directory.Exists(teamDir)) continue;
                if (HasReparse(teamDir)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "new", TeamId = teamId, RelativePath = "_root/attachments/team", Detail = "reparse point in attachment path" }); continue; }
                await foreach (var page in EnumerateEntryPagesAsync(teamDir, filePageSize, ct).ConfigureAwait(false))
                {
                    report.FilePages++;
                    foreach (var entry in page)
                    {
                        if (report.ScannedNewFiles + report.ScannedLegacyFiles >= options.MaxScannedFiles) { report.FileScanTruncated = true; break; }
                        var fileName = Path.GetFileName(entry);
                        var rel = "_root/attachments/team/" + fileName;
                        if (HasReparse(entry)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "new", TeamId = teamId, RelativePath = rel, Detail = "reparse point in attachment path" }); continue; }
                        if (!File.Exists(entry)) continue;
                        report.ScannedNewFiles++;
                        EvaluateFile(rel, entry, refNew, teamId, report, options, nowMs);
                    }
                    if (report.FileScanTruncated) break;
                    if (options.DelayBetweenFilePagesMs > 0) await Task.Delay(options.DelayBetweenFilePagesMs, ct).ConfigureAwait(false);
                }
                continue;
            }
            if (name.StartsWith('_') || name.StartsWith('.') || !L1Name.IsMatch(name) || ReservedTopNames.Contains(name)) continue;
            if (HasReparse(top)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "new", TeamId = teamId, RelativePath = name, Detail = "reparse point in attachment path" }); continue; }
            if (!Directory.Exists(top)) continue;
            var l1Attachments = Path.Combine(top, "attachments");
            if (!Directory.Exists(l1Attachments)) continue;
            if (HasReparse(l1Attachments)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "new", TeamId = teamId, RelativePath = name + "/attachments", Detail = "reparse point in attachment path" }); continue; }
            foreach (var taskDir in SafeEntries(l1Attachments))
            {
                if (report.FileScanTruncated) break;
                var taskName = Path.GetFileName(taskDir);
                var relTask = name + "/attachments/" + taskName;
                if (HasReparse(taskDir)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "new", TeamId = teamId, RelativePath = relTask, Detail = "reparse point in attachment path" }); continue; }
                if (!Directory.Exists(taskDir)) continue;
                await foreach (var page in EnumerateEntryPagesAsync(taskDir, filePageSize, ct).ConfigureAwait(false))
                {
                    report.FilePages++;
                    foreach (var entry in page)
                    {
                        if (report.ScannedNewFiles + report.ScannedLegacyFiles >= options.MaxScannedFiles) { report.FileScanTruncated = true; break; }
                        var fileName = Path.GetFileName(entry);
                        var rel = relTask + "/" + fileName;
                        if (HasReparse(entry)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "new", TeamId = teamId, RelativePath = rel, Detail = "reparse point in attachment path" }); continue; }
                        if (!File.Exists(entry)) continue;
                        report.ScannedNewFiles++;
                        EvaluateFile(rel, entry, refNew, teamId, report, options, nowMs);
                    }
                    if (report.FileScanTruncated) break;
                    if (options.DelayBetweenFilePagesMs > 0) await Task.Delay(options.DelayBetweenFilePagesMs, ct).ConfigureAwait(false);
                }
            }
        }
    }

    private static async IAsyncEnumerable<List<string>> EnumerateEntryPagesAsync(string directory, int pageSize, [EnumeratorCancellation] CancellationToken ct)
    {
        IEnumerator<string>? iterator = null;
        try { iterator = Directory.EnumerateFileSystemEntries(directory, "*", SearchOption.TopDirectoryOnly).GetEnumerator(); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { yield break; }
        try
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                var page = new List<string>(pageSize);
                var exhausted = false;
                try
                {
                    while (page.Count < pageSize)
                    {
                        if (!iterator.MoveNext()) { exhausted = true; break; }
                        page.Add(iterator.Current);
                    }
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException) { exhausted = true; }
                if (page.Count == 0) yield break;
                yield return page;
                if (exhausted) yield break;
            }
        }
        finally { iterator?.Dispose(); }
    }

    private async Task ScanLegacyAreaAsync(string teamId, Dictionary<string, HashSet<string>> refLegacy, AttachmentReconcileReport report, AttachmentReconcileOptions options, long nowMs, CancellationToken ct)
    {
        var workspace = TeamPathPolicy.NormalizePath(registrations(teamId).WorkspaceRoot);
        var current = workspace;
        var parts = new[] { ".moss-team", "blobs", "attachments", teamId };
        foreach (var part in parts)
        {
            current = Path.Combine(current, part);
            if (!Directory.Exists(current)) return;
            if (HasReparse(current)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "legacy", TeamId = teamId, RelativePath = ".moss-team/blobs/attachments/" + teamId, Detail = "reparse point in legacy path chain at " + part }); return; }
        }
        var filePageSize = Math.Max(1, options.FilePageSize);
        foreach (var attDir in SafeEntries(current))
        {
            if (report.FileScanTruncated) break;
            var attName = Path.GetFileName(attDir);
            if (HasReparse(attDir)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "legacy", TeamId = teamId, AttachmentId = attName, BlobRef = ".moss-team/blobs/attachments/" + teamId + "/" + attName, Detail = "reparse point in legacy attachment directory" }); continue; }
            if (!Directory.Exists(attDir)) continue;
            await foreach (var page in EnumerateEntryPagesAsync(attDir, filePageSize, ct).ConfigureAwait(false))
            {
                report.FilePages++;
                foreach (var entry in page)
                {
                    if (report.ScannedNewFiles + report.ScannedLegacyFiles >= options.MaxScannedFiles) { report.FileScanTruncated = true; break; }
                    var fileName = Path.GetFileName(entry);
                    var logical = AttachmentRules.BlobRefPrefix + teamId + "/" + attName + "/" + fileName;
                    if (HasReparse(entry)) { report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.UnexpectedReparse, Area = "legacy", TeamId = teamId, AttachmentId = attName, BlobRef = logical, Detail = "reparse point in legacy attachment directory" }); continue; }
                    if (!File.Exists(entry)) continue;
                    report.ScannedLegacyFiles++;
                    long size;
                    try { size = new FileInfo(entry).Length; } catch (IOException) { continue; }
                    var referenced = refLegacy.TryGetValue(attName, out var set) && set.Contains(logical);
                    if (!referenced) report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.Orphan, Area = "legacy", TeamId = teamId, AttachmentId = attName, BlobRef = logical, ActualSize = size, Detail = "legacy file is not referenced by attachment metadata" });
                }
                if (report.FileScanTruncated) break;
                if (options.DelayBetweenFilePagesMs > 0) await Task.Delay(options.DelayBetweenFilePagesMs, ct).ConfigureAwait(false);
            }
        }
    }

    private static List<string> SafeEntries(string directory)
    {
        try { return Directory.EnumerateFileSystemEntries(directory, "*", SearchOption.TopDirectoryOnly).OrderBy(x => x, StringComparer.Ordinal).ToList(); }
        catch (IOException) { return new List<string>(); }
        catch (UnauthorizedAccessException) { return new List<string>(); }
    }

    private static void EvaluateFile(string rel, string fullPath, HashSet<string> refNew, string teamId, AttachmentReconcileReport report, AttachmentReconcileOptions options, long nowMs)
    {
        var name = Path.GetFileName(rel);
        long size;
        try { size = new FileInfo(fullPath).Length; } catch (IOException) { return; }
        if (name.StartsWith('.') && name.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase))
        {
            var modifiedMs = new DateTimeOffset(File.GetLastWriteTimeUtc(fullPath)).ToUnixTimeMilliseconds();
            if (TimeSpan.FromMilliseconds(Math.Max(0, nowMs - modifiedMs)) >= options.StaleTempAge)
                report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.TempStale, Area = "new", TeamId = teamId, RelativePath = rel, ActualSize = size, Detail = "stale temp file" });
            return;
        }
        if (!refNew.Contains(rel))
            report.Issues.Add(new AttachmentReconcileIssue { Kind = AttachmentReconcileIssueKinds.Orphan, Area = "new", TeamId = teamId, RelativePath = rel, ActualSize = size, Detail = "file is not referenced by ready/version metadata" });
    }

    private TeamRegistration registrations(string teamId)
    {
        if (registryProvider.Current is null || !registryProvider.Current.TryGet(teamId, out var registration) || string.IsNullOrWhiteSpace(registration.WorkspaceRoot))
            throw AttachmentErrors.Fail("invalid_attachment", 400, "team workspace unavailable");
        return registration;
    }

    private static string UniqueTarget(string directory, string fileName)
    {
        var target = Path.Combine(directory, fileName);
        if (!File.Exists(target)) return target;
        var stem = Path.GetFileNameWithoutExtension(fileName);
        var extension = Path.GetExtension(fileName);
        for (var i = 1; i < 1000; i++)
        {
            var candidate = Path.Combine(directory, stem + "-" + i.ToString(CultureInfo.InvariantCulture) + extension);
            if (!File.Exists(candidate)) return candidate;
        }
        return Path.Combine(directory, stem + "-" + Guid.NewGuid().ToString("N") + extension);
    }

    private async Task RepairAsync(string teamId, string newRoot, List<AttachmentState> states, List<AttachmentMetadataRow> rows, AttachmentReconcileReport report, AttachmentReconcileOptions options, long nowMs)
    {
        var stateById = new Dictionary<string, AttachmentState>(StringComparer.Ordinal);
        foreach (var state in states) stateById[state.AttachmentId] = state;
        var moved = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var graceUntil = nowMs + (long)store.Options.GcGrace.TotalMilliseconds;
        var quarantineUntil = nowMs + (long)store.Options.QuarantineRetention.TotalMilliseconds;
        foreach (var issue in report.Issues.ToList())
        {
            if (issue.Kind == AttachmentReconcileIssueKinds.MetadataCorrupt)
            {
                issue.RepairAction = "none:manual_review";
                report.Repairs.Add(new AttachmentReconcileRepair { IssueKind = issue.Kind, AttachmentId = issue.AttachmentId, Action = "none", Result = "manual_review", Detail = issue.Detail });
                continue;
            }
            var metadataScoped = !string.IsNullOrEmpty(issue.AttachmentId) && stateById.ContainsKey(issue.AttachmentId) && issue.Kind is AttachmentReconcileIssueKinds.Missing or AttachmentReconcileIssueKinds.SizeMismatch or AttachmentReconcileIssueKinds.HashMismatch or AttachmentReconcileIssueKinds.PathEscape or AttachmentReconcileIssueKinds.UnexpectedReparse;
            if (metadataScoped)
            {
                var state = stateById[issue.AttachmentId];
                var newStatus = issue.Kind == AttachmentReconcileIssueKinds.Missing ? AttachmentMaintenanceStatuses.RecoveryNeeded : AttachmentMaintenanceStatuses.Quarantined;
                var reason = issue.Kind + (issue.Kind == AttachmentReconcileIssueKinds.Missing ? ":" + (issue.Area == "legacy" ? "legacy_blob_or_reference_missing" : "blob_missing") : "");
                var repair = new AttachmentReconcileRepair { IssueKind = issue.Kind, Area = issue.Area, AttachmentId = issue.AttachmentId, RelativePath = issue.RelativePath, Action = newStatus == AttachmentMaintenanceStatuses.RecoveryNeeded ? "mark_recovery_needed" : "mark_quarantined" };
                try
                {
                    var result = await grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, issue.AttachmentId)).ApplyMaintenanceStatusAsync(DiscussionActor.System(), new AttachmentMaintenanceStatusRequest
                    {
                        TeamId = teamId, AttachmentId = issue.AttachmentId, ExpectedVersion = state.Version, ExpectedSha256 = state.Sha256 ?? "", ExpectedSize = state.Size,
                        ExpectedRelativePath = state.RelativePath ?? "", ExpectedBlobRef = state.BlobRef ?? "", NewStatus = newStatus, Reason = reason, AppliedAtMs = nowMs,
                    }).ConfigureAwait(false);
                    repair.Result = result.Applied ? "applied" : (result.Unchanged ? "unchanged:" + result.Status : result.Status);
                    repair.Detail = result.Status;
                    issue.RepairAction = repair.Action + ":" + repair.Result;
                    if ((issue.Kind is AttachmentReconcileIssueKinds.SizeMismatch or AttachmentReconcileIssueKinds.HashMismatch) && (result.Applied || result.Unchanged))
                    {
                        string? source = null;
                        try { source = issue.Area == "legacy" ? store.LegacyPhysicalPathFor(teamId, issue.BlobRef) : store.ResolvePhysicalPath(teamId, issue.RelativePath, string.IsNullOrEmpty(state.ContentRootRelative) ? null : state.ContentRootRelative); }
                        catch (Exception) { source = null; }
                        if (source is not null && File.Exists(source) && !HasReparse(source) && moved.Add(source))
                        {
                            try
                            {
                                var fileName = Path.GetFileName(source);
                                var relativeDir = "_quarantine/attachments/" + issue.AttachmentId + "/" + report.RunId + (issue.Area == "legacy" ? "/legacy" : "");
                                var dir = store.EnsureMaintenanceDirectory(teamId, string.IsNullOrEmpty(state.ContentRootRelative) ? null : state.ContentRootRelative, relativeDir);
                                var target = UniqueTarget(dir, fileName);
                                File.Move(source, target, overwrite: false);
                                moved.Add(target);
                                repair.EvidenceRelativePath = Posix(Path.GetRelativePath(newRoot, target));
                                repair.Action += "+move_evidence_to_quarantine";
                            }
                            catch (Exception error) when (error is IOException or UnauthorizedAccessException || AttachmentErrors.Find(error) is not null)
                            {
                                repair.Detail += "; evidence move failed: " + (AttachmentErrors.Find(error)?.Code ?? error.GetType().Name);
                            }
                        }
                    }
                }
                catch (Exception error) when (AttachmentErrors.Find(error) is { } attachment)
                {
                    repair.Result = "error:" + attachment.Code;
                    repair.Detail = attachment.Message;
                    issue.RepairAction = repair.Action + ":" + repair.Result;
                }
                report.Repairs.Add(repair);
                continue;
            }
            if (issue.Kind is AttachmentReconcileIssueKinds.Orphan or AttachmentReconcileIssueKinds.TempStale)
            {
                string? source = null;
                if (issue.Area == "legacy") source = store.LegacyPhysicalPathFor(teamId, issue.BlobRef);
                else if (!string.IsNullOrEmpty(issue.RelativePath))
                {
                    try
                    {
                        var rootFull = Path.GetFullPath(newRoot).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                        var candidate = Path.GetFullPath(Path.Combine(newRoot, issue.RelativePath.Replace('/', Path.DirectorySeparatorChar)));
                        if (candidate.StartsWith(rootFull, StringComparison.OrdinalIgnoreCase)) source = candidate;
                    }
                    catch (Exception) { source = null; }
                }
                var repair = new AttachmentReconcileRepair { IssueKind = issue.Kind, Area = issue.Area, AttachmentId = issue.AttachmentId, RelativePath = issue.Area == "legacy" ? issue.BlobRef : issue.RelativePath, Action = "move_to_quarantine", GraceUntilMs = graceUntil, QuarantineUntilMs = quarantineUntil };
                if (source is null || !File.Exists(source) || HasReparse(source))
                {
                    repair.Result = source is null || !File.Exists(source) ? "missing_source" : "reparse_skipped";
                }
                else if (!moved.Add(source))
                {
                    repair.Result = "already_moved";
                }
                else
                {
                    try
                    {
                        var flat = issue.Area == "legacy" ? (string.IsNullOrEmpty(issue.AttachmentId) ? "legacy" : issue.AttachmentId + "__") + issue.AttachmentId.Length + "__" + Path.GetFileName(source) : issue.RelativePath.Replace('/', '_');
                        var sub = issue.Kind == AttachmentReconcileIssueKinds.TempStale ? "temp" : "orphans";
                        var dir = store.EnsureMaintenanceDirectory(teamId, null, "_quarantine/attachments/" + sub + "/" + report.RunId);
                        var target = UniqueTarget(dir, flat);
                        File.Move(source, target, overwrite: false);
                        moved.Add(target);
                        repair.Result = "moved";
                        repair.EvidenceRelativePath = Posix(Path.GetRelativePath(newRoot, target));
                        issue.RepairAction = "moved_to_quarantine";
                    }
                    catch (Exception error) when (error is IOException or UnauthorizedAccessException || AttachmentErrors.Find(error) is not null)
                    {
                        repair.Result = "error:" + (AttachmentErrors.Find(error)?.Code ?? error.GetType().Name);
                        repair.Detail = error.Message;
                    }
                }
                report.Repairs.Add(repair);
                continue;
            }
            if (issue.Kind == AttachmentReconcileIssueKinds.UnexpectedReparse)
            {
                issue.RepairAction = "none:manual_review";
                report.Repairs.Add(new AttachmentReconcileRepair { IssueKind = issue.Kind, Area = issue.Area, AttachmentId = issue.AttachmentId, RelativePath = string.IsNullOrEmpty(issue.RelativePath) ? issue.BlobRef : issue.RelativePath, Action = "none", Result = "manual_review", Detail = issue.Detail });
            }
        }
    }
}
