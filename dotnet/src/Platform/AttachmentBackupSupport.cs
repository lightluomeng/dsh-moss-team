using System.Security.Cryptography;
using System.Text.RegularExpressions;

namespace DshMossTeam.Platform;

public sealed class AttachmentRestoreChange
{
    public string RelativePath { get; set; } = "";
    public string TargetPath { get; set; } = "";
    public string? PriorQuarantinePath { get; set; }
    public bool Created { get; set; }
}

public sealed class AttachmentRestoreOutcome
{
    public List<string> Applied { get; set; } = new();
    public List<string> Identical { get; set; } = new();
    public List<string> QuarantinedExisting { get; set; } = new();
    public List<string> Degraded { get; set; } = new();
    public List<string> Warnings { get; set; } = new();
    public List<AttachmentRestoreChange> Changes { get; } = new();
}

public sealed class AttachmentBackupItem
{
    public string PhysicalPath { get; set; } = "";
    public string RelativePath { get; set; } = "";
    public string ContentRootRelative { get; set; } = "";
    public string AttachmentId { get; set; } = "";
    public int Version { get; set; }
    public string L1Id { get; set; } = "";
    public string TaskId { get; set; } = "";
    public string BlobRef { get; set; } = "";
    public string FileName { get; set; } = "";
}

public static class AttachmentBackupSupport
{
    private static readonly Regex StoredName = new("^(?<id>[a-z0-9][a-z0-9_-]{0,63})__v(?<ver>[1-9][0-9]*)__(?<name>.+)$", RegexOptions.CultureInvariant);

    public static string LogicalRef(string teamId, string attachmentId, int version, string sha256) => AttachmentRules.BlobRefPrefix + teamId + "/" + attachmentId + "/v" + version + "-" + sha256 + ".bin";

    public static List<AttachmentBackupItem> Enumerate(TeamRegistryProvider registry, string teamId)
    {
        var store = new FileAttachmentBlobStore(registry);
        var contentRootRelative = store.ResolveContentRootRelative(teamId);
        var root = store.GetContentRoot(teamId);
        var items = new List<AttachmentBackupItem>();
        if (!Directory.Exists(root)) return items;
        foreach (var top in Directory.GetDirectories(root).OrderBy(d => d, StringComparer.Ordinal))
        {
            var name = Path.GetFileName(top);
            if (name.StartsWith('.') || (File.GetAttributes(top) & FileAttributes.ReparsePoint) != 0) continue;
            if (name == "_quarantine") continue;
            if (name == "_root")
            {
                var teamDir = Path.Combine(top, "attachments", "team");
                AddItems(items, teamDir, "_root", "team", contentRootRelative, teamId, registry);
                continue;
            }
            if (name.StartsWith('_')) continue;
            var attachments = Path.Combine(top, "attachments");
            if (!Directory.Exists(attachments) || (File.GetAttributes(attachments) & FileAttributes.ReparsePoint) != 0) continue;
            foreach (var taskDir in Directory.GetDirectories(attachments).OrderBy(d => d, StringComparer.Ordinal))
            {
                if ((File.GetAttributes(taskDir) & FileAttributes.ReparsePoint) != 0) continue;
                AddItems(items, taskDir, name, Path.GetFileName(taskDir), contentRootRelative, teamId, registry);
            }
        }
        return items;
    }

    private static void AddItems(List<AttachmentBackupItem> items, string dir, string l1Id, string taskId, string contentRootRelative, string teamId, TeamRegistryProvider registry)
    {
        if (!Directory.Exists(dir)) return;
        var store = new FileAttachmentBlobStore(registry);
        foreach (var file in Directory.GetFiles(dir).OrderBy(f => f, StringComparer.Ordinal))
        {
            var fileName = Path.GetFileName(file);
            if (fileName.StartsWith('.')) continue;
            if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) continue;
            var match = StoredName.Match(fileName);
            if (!match.Success) continue;
            var relative = (l1Id == "_root" ? "_root/attachments/team/" : l1Id + "/attachments/" + taskId + "/") + fileName;
            string sha;
            using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                sha = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
            items.Add(new AttachmentBackupItem
            {
                PhysicalPath = file, RelativePath = relative, ContentRootRelative = contentRootRelative, AttachmentId = match.Groups["id"].Value, Version = int.Parse(match.Groups["ver"].Value, System.Globalization.CultureInfo.InvariantCulture),
                L1Id = l1Id == "_root" ? "" : l1Id, TaskId = taskId, FileName = fileName, BlobRef = LogicalRef(teamId, match.Groups["id"].Value, int.Parse(match.Groups["ver"].Value, System.Globalization.CultureInfo.InvariantCulture), sha),
            });
        }
    }

    private static void EnsureLegacyBackupBoundary(TeamRegistryProvider registry, IReadOnlyList<AttachmentState> states, string teamId)
    {
        var current = registry.Current;
        if (current is null || !current.TryGet(teamId, out var registration) || string.IsNullOrWhiteSpace(registration.WorkspaceRoot)) throw AttachmentErrors.Fail("invalid_attachment", 400, "team workspace unavailable");
        var dir = TeamPathPolicy.NormalizePath(registration.WorkspaceRoot);
        foreach (var part in new[] { ".moss-team", "blobs", "attachments", teamId })
        {
            dir = Path.Combine(dir, part);
            if (!Directory.Exists(dir)) return;
            if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0) throw AttachmentErrors.Fail("attachment_legacy_backup_requires_migration", 409, "legacy attachment directory crosses a reparse point: " + part);
        }
        var migrated = new HashSet<string>(states.Where(s => !string.IsNullOrEmpty(s.MigratedBlobRef)).Select(s => s.MigratedBlobRef), StringComparer.Ordinal);
        var pending = new Stack<string>();
        pending.Push(dir);
        var uncovered = new List<string>();
        while (pending.Count > 0)
        {
            var folder = pending.Pop();
            var info = new DirectoryInfo(folder);
            if ((info.Attributes & FileAttributes.ReparsePoint) != 0) throw AttachmentErrors.Fail("attachment_legacy_backup_requires_migration", 409, "legacy attachment directory crosses a reparse point");
            foreach (var sub in info.GetDirectories()) pending.Push(sub.FullName);
            foreach (var file in info.GetFiles())
            {
                if ((file.Attributes & FileAttributes.ReparsePoint) != 0) throw AttachmentErrors.Fail("attachment_legacy_backup_requires_migration", 409, "legacy attachment file is a reparse point");
                var relative = Path.GetRelativePath(dir, file.FullName).Replace('\\', '/');
                var logical = AttachmentRules.BlobRefPrefix + teamId + "/" + relative;
                if (!migrated.Contains(logical)) uncovered.Add(logical);
            }
        }
        if (uncovered.Count > 0) throw AttachmentErrors.Fail("attachment_legacy_backup_requires_migration", 409, "legacy attachment blobs must be migrated before backup: " + string.Join(",", uncovered.OrderBy(x => x, StringComparer.Ordinal).Take(3)));
    }

    public static void CopyIntoBackup(TeamRegistryProvider registry, string teamId, string stagingDir, TeamOpsBackupManifest manifest, CancellationToken ct = default, Orleans.Serialization.Serializer? serializer = null, long? nowMs = null)
    {
        manifest.AttachmentManifestIncluded = true;
        var store = new FileAttachmentBlobStore(registry);
        var contentRoot = store.GetContentRoot(teamId);
        var contentRootRelative = store.ResolveContentRootRelative(teamId);
        var states = new List<AttachmentState>();
        IReadOnlyList<AttachmentExportEntry> plan;
        if (serializer is not null)
        {
            var rows = AttachmentMaintenanceMetadata.ReadRows(registry, serializer, teamId);
            states = rows.Where(r => r.State is not null).Select(r => r.State!).ToList();
            EnsureLegacyBackupBoundary(registry, states, teamId);
            plan = AttachmentExportPackager.PlanFromStates(teamId, states);
        }
        else
        {
            EnsureLegacyBackupBoundary(registry, states, teamId);
            var fallback = new List<AttachmentExportEntry>();
            foreach (var item in Enumerate(registry, teamId))
            {
                if (!AttachmentRefCodec.TryParse(item.BlobRef, out var logical)) continue;
                fallback.Add(new AttachmentExportEntry
                {
                    LogicalRef = logical.Canonical, AttachmentId = logical.AttachmentId, TaskId = item.TaskId, Version = logical.Version, Sha256 = logical.Sha256,
                    Bytes = new FileInfo(item.PhysicalPath).Length, Mime = "", Name = item.FileName, L1Id = item.L1Id, RelativePath = item.RelativePath,
                });
            }
            plan = fallback;
        }
        var createdMs = nowMs ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var exportDir = Path.Combine(stagingDir, "attachment-export");
        AttachmentExportManifest exported;
        if (!Directory.Exists(contentRoot))
        {
            if (plan.Count > 0) throw AttachmentErrors.Fail("attachment_backup_source_missing", 409, "attachment content root missing");
            Directory.CreateDirectory(exportDir);
            string normalizedTeam;
            try { normalizedTeam = AttachmentRefCodec.NormalizeTeamId(teamId); }
            catch (FormatException) { throw AttachmentErrors.Fail("invalid_attachment", 400, "invalid team id for attachment export"); }
            var emptyManifest = new AttachmentExportManifest { TeamId = normalizedTeam, CreatedAtMs = createdMs, IncludesAttachmentContent = true };
            File.WriteAllText(Path.Combine(exportDir, AttachmentExportPackager.ManifestFileName), System.Text.Json.JsonSerializer.Serialize(emptyManifest, new System.Text.Json.JsonSerializerOptions { PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase, WriteIndented = true }));
            exported = emptyManifest;
        }
        else
        {
            try { exported = AttachmentExportPackager.ExportAsync(teamId, contentRoot, exportDir, plan, includeContent: true, createdMs, ct).GetAwaiter().GetResult(); }
            catch (AttachmentExportException ex) { throw AttachmentErrors.Fail("attachment_backup_export_failed", 409, "attachment export failed: " + ex.Message); }
        }
        AttachmentExportVerification verified;
        try { verified = AttachmentExportPackager.VerifyAsync(exportDir, ct).GetAwaiter().GetResult(); }
        catch (Exception error) when (error is AttachmentExportException or IOException or UnauthorizedAccessException) { throw AttachmentErrors.Fail("attachment_backup_export_invalid", 409, "attachment export verification failed"); }
        if (!verified.Ok) throw AttachmentErrors.Fail("attachment_backup_export_invalid", 409, "attachment export verification failed: " + string.Join(",", verified.Errors.Take(4)));
        var pinnedByAttachment = states.Where(s => !string.IsNullOrEmpty(s.ContentRootRelative)).GroupBy(s => s.AttachmentId).ToDictionary(g => g.Key, g => g.First().ContentRootRelative);
        foreach (var entry in exported.Attachments)
        {
            ct.ThrowIfCancellationRequested();
            if (string.IsNullOrEmpty(entry.PackagePath)) throw AttachmentErrors.Fail("attachment_backup_export_invalid", 409, "attachment export package path missing");
            var backupRelative = "attachment-export/" + entry.PackagePath;
            var full = Path.GetFullPath(Path.Combine(stagingDir, backupRelative.Replace('/', Path.DirectorySeparatorChar)));
            if (!File.Exists(full)) throw AttachmentErrors.Fail("attachment_backup_export_invalid", 409, "attachment export package file missing");
            var taskForManifest = entry.RelativePath.StartsWith("_root/", StringComparison.Ordinal) ? "team" : entry.TaskId;
            manifest.Files.Add(new TeamOpsBackupFile
            {
                Path = backupRelative, Role = "attachment", Bytes = entry.Bytes, Sha256 = entry.Sha256, RefId = entry.LogicalRef, AttachmentId = entry.AttachmentId, Version = entry.Version,
                RelativePath = entry.RelativePath, L1Id = entry.L1Id, TaskId = taskForManifest, ContentRootRelative = pinnedByAttachment.TryGetValue(entry.AttachmentId, out var pinned) && !string.IsNullOrEmpty(pinned) ? pinned : contentRootRelative,
            });
        }
    }

    public static bool VerifyBackupFile(string backupDir, TeamOpsBackupFile file)
    {
        try
        {
            var full = OpsSafePath.ResolveRegularFile(backupDir, file.Path);
            if (!File.Exists(full) || new FileInfo(full).Length != file.Bytes) return false;
            using var stream = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read);
            return string.Equals(Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant(), file.Sha256, StringComparison.OrdinalIgnoreCase);
        }
        catch { return false; }
    }

    public static AttachmentRestoreOutcome ApplyRestore(TeamRegistryProvider registry, string teamId, string backupDir, TeamOpsBackupManifest manifest, string token, long nowMs, AttachmentStorageOptions? options = null)
    {
        var outcome = new AttachmentRestoreOutcome();
        var store = new FileAttachmentBlobStore(registry) { Options = options ?? new AttachmentStorageOptions() };
        var contentRoot = store.GetContentRoot(teamId);
        var attachmentFiles = manifest.Files.Where(f => f.Role == "attachment").ToList();
        if (attachmentFiles.Count > 0)
        {
            AttachmentExportVerification exportVerification;
            try { exportVerification = AttachmentExportPackager.VerifyAsync(Path.Combine(backupDir, "attachment-export")).GetAwaiter().GetResult(); }
            catch { exportVerification = new AttachmentExportVerification { Ok = false }; exportVerification.Errors.Add("export_verify_exception"); }
            if (!exportVerification.Ok)
            {
                outcome.Warnings.Add("attachment_export_manifest_invalid");
                foreach (var file in attachmentFiles)
                {
                    var degradedId = (file.AttachmentId ?? "attachment") + "@v" + file.Version;
                    outcome.Degraded.Add(degradedId);
                    outcome.Warnings.Add("attachment_restore_degraded:" + degradedId);
                }
                return outcome;
            }
        }
        var quarantineRoot = Path.Combine(contentRoot, "_quarantine", "restore", token);
        foreach (var file in manifest.Files.Where(f => string.Equals(f.Role, "attachment", StringComparison.Ordinal)))
        {
            var id = string.IsNullOrEmpty(file.AttachmentId) ? file.RelativePath ?? "attachment" : file.AttachmentId + "@v" + file.Version;
            try
            {
                if (string.IsNullOrEmpty(file.RelativePath) || string.IsNullOrEmpty(file.AttachmentId) || file.Version is null or < 1) throw OpsSafePath.Unsafe("attachment manifest entry invalid");
                if (!VerifyBackupFile(backupDir, file)) throw AttachmentErrors.Fail("attachment_backup_missing_or_changed", 409, "attachment backup file missing or changed");
                var pinned = string.IsNullOrEmpty(file.ContentRootRelative) ? null : file.ContentRootRelative;
                var target = store.ResolvePhysicalPath(teamId, file.RelativePath!, pinned);
                var backupPhysical = OpsSafePath.ResolveRegularFile(backupDir, file.Path);
                if (File.Exists(target))
                {
                    if ((File.GetAttributes(target) & FileAttributes.ReparsePoint) != 0) throw AttachmentErrors.Fail("invalid_attachment", 400, "restore target is a reparse point");
                    var info = new FileInfo(target);
                    if (info.Length == file.Bytes)
                    {
                        using var existing = new FileStream(target, FileMode.Open, FileAccess.Read, FileShare.Read);
                        if (string.Equals(Convert.ToHexString(SHA256.HashData(existing)).ToLowerInvariant(), file.Sha256, StringComparison.OrdinalIgnoreCase)) { outcome.Identical.Add(file.RelativePath!); continue; }
                    }
                }
                var change = new AttachmentRestoreChange { RelativePath = file.RelativePath!, TargetPath = target, Created = !File.Exists(target) };
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                if (File.Exists(target))
                {
                    var quarantined = Path.GetFullPath(Path.Combine(quarantineRoot, file.RelativePath!.Replace('/', Path.DirectorySeparatorChar)));
                    var prefix = Path.GetFullPath(quarantineRoot).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                    if (!quarantined.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw OpsSafePath.Unsafe("restore quarantine path escapes");
                    Directory.CreateDirectory(Path.GetDirectoryName(quarantined)!);
                    File.Move(target, quarantined, overwrite: false);
                    change.PriorQuarantinePath = quarantined;
                    outcome.QuarantinedExisting.Add(file.RelativePath!);
                }
                var temp = target + ".restore-" + token + ".tmp";
                using (var input = new FileStream(backupPhysical, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, FileOptions.WriteThrough))
                {
                    input.CopyTo(output, 81920);
                    output.Flush(true);
                }
                using (var verify = new FileStream(temp, FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    if (new FileInfo(temp).Length != file.Bytes || !string.Equals(Convert.ToHexString(SHA256.HashData(verify)).ToLowerInvariant(), file.Sha256, StringComparison.OrdinalIgnoreCase))
                    {
                        verify.Dispose();
                        try { File.Delete(temp); } catch { }
                        throw AttachmentErrors.Fail("attachment_backup_missing_or_changed", 409, "attachment restore copy verification failed");
                    }
                }
                File.Move(temp, target, overwrite: false);
                outcome.Changes.Add(change);
                outcome.Applied.Add(file.RelativePath!);
            }
            catch (Exception ex)
            {
                var error = AttachmentErrors.Find(ex);
                if (error is not null && error.Code is "attachment_backup_missing_or_changed" or "attachment_integrity_failed" or "attachment_missing")
                {
                    outcome.Degraded.Add(id);
                    outcome.Warnings.Add("attachment_restore_degraded:" + id);
                    continue;
                }
                throw;
            }
        }
        return outcome;
    }

    public static void RollbackRestore(TeamRegistryProvider registry, string teamId, AttachmentRestoreOutcome outcome)
    {
        foreach (var change in outcome.Changes.AsEnumerable().Reverse())
        {
            try
            {
                if (File.Exists(change.TargetPath)) File.Delete(change.TargetPath);
                if (!string.IsNullOrEmpty(change.PriorQuarantinePath) && File.Exists(change.PriorQuarantinePath)) File.Move(change.PriorQuarantinePath, change.TargetPath, overwrite: false);
            }
            catch { }
        }
    }
}
