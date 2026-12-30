using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Orleans;

namespace DshMossTeam.Platform;

public sealed record AttachmentLogicalRef(string TeamId, string AttachmentId, int Version, string Sha256, string Canonical);

public enum AttachmentRefKind
{
    Empty,
    Attachment,
    InvalidAttachmentRef,
    WorkspacePath,
    Artifact,
    Other,
}

public static class AttachmentRefCodec
{
    public static string NormalizeTeamId(string? teamId)
    {
        try { return TeamPathPolicy.ValidateTeamId(teamId); }
        catch (Exception ex) { throw new FormatException("invalid attachment ref teamId", ex); }
    }

    public static string Format(string teamId, string attachmentId, int version, string sha256)
    {
        var team = NormalizeTeamId(teamId);
        var id = AttachmentKeys.ValidateAttachmentId(attachmentId);
        if (version < 1) throw new FormatException("invalid attachment ref version");
        if (!IsLowerHex64(sha256)) throw new FormatException("invalid attachment ref sha256");
        return AttachmentRules.BlobRefPrefix + team + "/" + id + "/v" + version.ToString(System.Globalization.CultureInfo.InvariantCulture) + "-" + sha256 + ".bin";
    }

    public static bool TryParse(string? raw, out AttachmentLogicalRef reference)
    {
        reference = null!;
        if (string.IsNullOrEmpty(raw) || !raw.StartsWith(AttachmentRules.BlobRefPrefix, StringComparison.Ordinal)) return false;
        var parts = raw.Substring(AttachmentRules.BlobRefPrefix.Length).Split('/');
        if (parts.Length != 3 || !IsCanonicalTeamId(parts[0])) return false;
        string id;
        try { id = AttachmentKeys.ValidateAttachmentId(parts[1]); }
        catch { return false; }
        var file = parts[2];
        var dash = file.IndexOf('-');
        if (dash < 2 || dash != file.LastIndexOf('-') || !file.EndsWith(".bin", StringComparison.Ordinal)) return false;
        var versionText = file.Substring(1, dash - 1);
        var sha = file.Substring(dash + 1, file.Length - dash - 1 - 4);
        if (file[0] != 'v' || versionText.Length == 0 || versionText[0] == '0' || !versionText.All(char.IsAsciiDigit)) return false;
        if (!int.TryParse(versionText, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var version) || version < 1) return false;
        if (!IsLowerHex64(sha)) return false;
        var canonical = AttachmentRules.BlobRefPrefix + parts[0] + "/" + id + "/v" + versionText + "-" + sha + ".bin";
        if (!string.Equals(canonical, raw, StringComparison.Ordinal)) return false;
        reference = new AttachmentLogicalRef(parts[0], id, version, sha, canonical);
        return true;
    }

    public static AttachmentRefKind Classify(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return AttachmentRefKind.Empty;
        if (raw.StartsWith(AttachmentRules.BlobRefPrefix, StringComparison.Ordinal)) return TryParse(raw, out _) ? AttachmentRefKind.Attachment : AttachmentRefKind.InvalidAttachmentRef;
        if (raw.StartsWith("artifact:", StringComparison.Ordinal)) return AttachmentRefKind.Artifact;
        if (raw.IndexOf(':') < 0 && !Path.IsPathRooted(raw)) return AttachmentRefKind.WorkspacePath;
        return AttachmentRefKind.Other;
    }

    internal static bool IsCanonicalTeamId(string? value)
    {
        if (string.IsNullOrEmpty(value)) return false;
        try { return string.Equals(TeamPathPolicy.ValidateTeamId(value), value, StringComparison.Ordinal); }
        catch { return false; }
    }

    internal static bool IsLowerHex64(string? value) => value is { Length: 64 } && value.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));
}

public sealed class ResolvedAttachmentRef
{
    public string Ref { get; set; } = "";
    public string Kind { get; set; } = "ref";
    public bool TypedAttachment { get; set; }
    public string? Reason { get; set; }
    public string? TeamId { get; set; }
    public string? AttachmentId { get; set; }
    public string? TaskId { get; set; }
    public int? Version { get; set; }
    public string? Sha256 { get; set; }
    public long? Bytes { get; set; }
    public string? Mime { get; set; }
    public string? Name { get; set; }
}

public static class AttachmentRefResolver
{
    public static async Task<List<ResolvedAttachmentRef>> ResolveTaskRefsAsync(IGrainFactory grains, string teamId, string taskId, IReadOnlyList<string>? refs, DiscussionActor actor)
    {
        var result = new List<ResolvedAttachmentRef>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var raw in refs ?? Array.Empty<string>())
        {
            if (string.IsNullOrWhiteSpace(raw) || !seen.Add(raw)) continue;
            var classification = AttachmentRefCodec.Classify(raw);
            var item = new ResolvedAttachmentRef { Ref = raw, Kind = "ref" };
            if (classification == AttachmentRefKind.Attachment)
            {
                AttachmentRefCodec.TryParse(raw, out var logical);
                item.TeamId = logical.TeamId;
                item.AttachmentId = logical.AttachmentId;
                item.Version = logical.Version;
                item.Sha256 = logical.Sha256;
                if (!string.Equals(logical.TeamId, teamId, StringComparison.Ordinal))
                {
                    item.Kind = "unresolved_attachment";
                    item.Reason = "foreign_team";
                }
                else
                {
                    AttachmentMeta? meta = null;
                    try
                    {
                        meta = await grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, logical.AttachmentId)).GetAsync(actor).ConfigureAwait(false);
                    }
                    catch (Exception ex) when (AttachmentErrors.Find(ex) is not null)
                    {
                        item.Kind = "unresolved_attachment";
                        item.Reason = AttachmentErrors.Find(ex)!.Code == "not_found" ? "not_found" : "metadata_unavailable";
                    }
                    if (meta is null)
                    {
                        if (item.Kind == "ref") { item.Kind = "unresolved_attachment"; item.Reason = "metadata_unavailable"; }
                    }
                    else if (!string.Equals(meta.Status, "ready", StringComparison.Ordinal))
                    {
                        item.Kind = "unresolved_attachment";
                        item.Reason = "not_ready";
                    }
                    else if (!string.Equals(meta.TaskId, taskId, StringComparison.Ordinal) || !string.Equals(meta.AttachmentId, logical.AttachmentId, StringComparison.Ordinal))
                    {
                        item.Kind = "unresolved_attachment";
                        item.Reason = "foreign_task";
                    }
                    else if (!string.Equals(meta.Sha256, logical.Sha256, StringComparison.Ordinal) || !string.Equals(meta.BlobRef, logical.Canonical, StringComparison.Ordinal))
                    {
                        item.Kind = "unresolved_attachment";
                        item.Reason = "metadata_mismatch";
                    }
                    else
                    {
                        item.Kind = "attachment";
                        item.TypedAttachment = true;
                        item.TaskId = meta.TaskId;
                        item.Bytes = meta.Size;
                        item.Mime = meta.Mime;
                        item.Name = meta.Name;
                        item.Sha256 = meta.Sha256;
                        item.Version = logical.Version;
                    }
                }
            }
            else if (classification == AttachmentRefKind.InvalidAttachmentRef)
            {
                item.Kind = "unresolved_attachment";
                item.Reason = "invalid_ref";
            }
            if (item.Kind == "unresolved_attachment")
            {
                item.Bytes = null;
                item.Sha256 = null;
            }
            result.Add(item);
        }
        return result;
    }
}

public sealed class LegacyMaterialAttachmentProof
{
    public string LogicalRef { get; set; } = "";
    public string Sha256 { get; set; } = "";
    public long Size { get; set; } = -1;
    public string? TargetRelativePath { get; set; }
    public string? Source { get; set; }
}

public sealed class LegacyMaterialClassification
{
    public string MaterialsRelativePath { get; set; } = "";
    public string WorkspaceRelativePath { get; set; } = "";
    public string SourceKind { get; set; } = "materials";
    public long Bytes { get; set; }
    public string Sha256 { get; set; } = "";
    public string Disposition { get; set; } = "unresolved_external";
    public string? Reason { get; set; }
    public string? AttachmentRef { get; set; }
    public string? AttachmentId { get; set; }
    public int? Version { get; set; }
    public string? MigrationTargetRelativePath { get; set; }
    public bool RetainedReadOnly { get; set; } = true;
    public bool MigrationExecuted { get; set; }
}

public sealed class LegacyMaterialsNormalization
{
    public string TeamId { get; set; } = "";
    public string MaterialsRootRelative { get; set; } = ".moss-team/materials";
    public bool MaterialsRootPresent { get; set; }
    public bool WorkspaceMutated { get; set; }
    public List<LegacyMaterialClassification> Files { get; set; } = new();
    public int ProvenAttachmentCandidates { get; set; }
    public int UnresolvedExternal { get; set; }
}

public static class LegacyMaterialsNormalizer
{
    public static LegacyMaterialsNormalization Normalize(string workspaceRoot, string teamId, IEnumerable<LegacyMaterialAttachmentProof>? proofs = null)
    {
        var normalizedTeam = AttachmentRefCodec.NormalizeTeamId(teamId);
        var root = Path.GetFullPath(workspaceRoot);
        var materials = Path.Combine(root, ".moss-team", "materials");
        var output = new LegacyMaterialsNormalization { TeamId = normalizedTeam, MaterialsRootPresent = Directory.Exists(materials) };
        if (!output.MaterialsRootPresent) return output;
        var proofMap = new Dictionary<string, List<(LegacyMaterialAttachmentProof Proof, AttachmentLogicalRef Ref, string? Target)>>(StringComparer.Ordinal);
        var invalidTargetShas = new HashSet<string>(StringComparer.Ordinal);
        foreach (var proof in proofs ?? Array.Empty<LegacyMaterialAttachmentProof>())
        {
            if (proof is null || !AttachmentRefCodec.TryParse(proof.LogicalRef, out var parsed)) continue;
            if (!string.Equals(parsed.TeamId, normalizedTeam, StringComparison.Ordinal)) continue;
            var sha = (proof.Sha256 ?? "").ToLowerInvariant();
            if (!AttachmentRefCodec.IsLowerHex64(sha) || !string.Equals(sha, parsed.Sha256, StringComparison.Ordinal) || proof.Size < 0) continue;
            string? target = null;
            if (!string.IsNullOrWhiteSpace(proof.TargetRelativePath))
            {
                if (!AttachmentExportPathPolicy.TryValidateAttachmentRelativePath(proof.TargetRelativePath, out var normalizedTarget, out _))
                {
                    invalidTargetShas.Add(sha);
                    continue;
                }
                target = normalizedTarget;
            }
            if (!proofMap.TryGetValue(sha, out var list)) { list = new(); proofMap[sha] = list; }
            list.Add((proof, parsed, target));
        }
        var pending = new Stack<string>();
        pending.Push(materials);
        while (pending.Count > 0)
        {
            var dir = pending.Pop();
            string[] entries;
            try { entries = Directory.GetFileSystemEntries(dir); }
            catch { continue; }
            Array.Sort(entries, StringComparer.Ordinal);
            foreach (var entry in entries)
            {
                FileAttributes attrs;
                try { attrs = File.GetAttributes(entry); } catch { continue; }
                var rel = Path.GetRelativePath(materials, entry).Replace('\\', '/');
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    output.Files.Add(new LegacyMaterialClassification { MaterialsRelativePath = rel, WorkspaceRelativePath = ".moss-team/materials/" + rel, SourceKind = SourceKindOf(rel), Disposition = "unresolved_external", Reason = "reparse_excluded" });
                    continue;
                }
                if ((attrs & FileAttributes.Directory) != 0) { pending.Push(entry); continue; }
                var item = new LegacyMaterialClassification { MaterialsRelativePath = rel, WorkspaceRelativePath = ".moss-team/materials/" + rel, SourceKind = SourceKindOf(rel) };
                try
                {
                    using var stream = new FileStream(entry, FileMode.Open, FileAccess.Read, FileShare.Read);
                    item.Bytes = stream.Length;
                    item.Sha256 = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
                }
                catch
                {
                    item.Disposition = "unresolved_external";
                    item.Reason = "unreadable";
                    output.Files.Add(item);
                    continue;
                }
                if (proofMap.TryGetValue(item.Sha256, out var matched) && matched.Count == 1 && (matched[0].Proof.Size == item.Bytes))
                {
                    var (proof, logical, target) = matched[0];
                    item.Disposition = "proven_attachment_candidate";
                    item.AttachmentRef = logical.Canonical;
                    item.AttachmentId = logical.AttachmentId;
                    item.Version = logical.Version;
                    item.MigrationTargetRelativePath = target;
                    item.Reason = "manifest_sha_explicit_reference";
                }
                else
                {
                    item.Disposition = "unresolved_external";
                    item.Reason = invalidTargetShas.Contains(item.Sha256) ? "invalid_target_relative_path" : proofMap.ContainsKey(item.Sha256) ? "ambiguous_or_size_mismatched_proof" : "no_attachment_proof_retained_as_teamops_material";
                }
                output.Files.Add(item);
            }
        }
        output.Files.Sort((a, b) => string.CompareOrdinal(a.MaterialsRelativePath, b.MaterialsRelativePath));
        output.ProvenAttachmentCandidates = output.Files.Count(f => f.Disposition == "proven_attachment_candidate");
        output.UnresolvedExternal = output.Files.Count(f => f.Disposition == "unresolved_external");
        return output;
    }

    private static string SourceKindOf(string rel)
    {
        if (rel.StartsWith(".orleans-blobs/", StringComparison.Ordinal)) return "orleans-blobs";
        if (rel.StartsWith(".orleans-archive/", StringComparison.Ordinal)) return "orleans-archive";
        return "materials";
    }
}

public sealed class AttachmentExportException : Exception
{
    public string Code { get; }
    public AttachmentExportException(string code, string message) : base(message) { Code = code; }
}

public static class AttachmentExportPathPolicy
{
    private static readonly HashSet<string> Reserved = new(StringComparer.OrdinalIgnoreCase) { "_quarantine", "quarantine", "backups", "backup", "logs", "log", "runtime", "credentials", ".dsh", ".orleans-blobs", ".orleans-archive", "turn-journal", "audit-spool" };
    public static bool TryValidateAttachmentRelativePath(string? relativePath, out string normalized, out string reason)
    {
        normalized = "";
        reason = "";
        if (string.IsNullOrWhiteSpace(relativePath)) { reason = "empty"; return false; }
        if (relativePath.IndexOf('\\') >= 0 || relativePath.StartsWith("/", StringComparison.Ordinal) || relativePath.IndexOf(':') >= 0) { reason = "rooted_or_ambiguous"; return false; }
        if (relativePath.Any(c => char.IsControl(c))) { reason = "control_char"; return false; }
        var parts = relativePath.Split('/');
        if (parts.Length < 3 || !string.Equals(parts[1], "attachments", StringComparison.Ordinal)) { reason = "not_l1_attachment_layout"; return false; }
        foreach (var part in parts)
        {
            if (part.Length == 0 || part == "." || part == ".." || part.EndsWith('.') || part.EndsWith(' ') || Reserved.Contains(part)) { reason = "segment_rejected"; return false; }
        }
        if (parts[0] != "_root")
        {
            try { AttachmentL1Resolver.ValidateSegment(parts[0], "l1Id"); }
            catch { reason = "invalid_l1_segment"; return false; }
        }
        normalized = string.Join('/', parts);
        return true;
    }

    public static bool IsExcludedFromDefaultExport(string? candidatePath)
    {
        if (string.IsNullOrWhiteSpace(candidatePath)) return true;
        var parts = candidatePath.Replace('\\', '/').Split('/', StringSplitOptions.RemoveEmptyEntries);
        return parts.Any(Reserved.Contains) || parts.Any(p => p.Contains("credential", StringComparison.OrdinalIgnoreCase) || p.Contains("secret", StringComparison.OrdinalIgnoreCase) || p.Contains("token", StringComparison.OrdinalIgnoreCase));
    }
}

public sealed class AttachmentExportEntry
{
    public string LogicalRef { get; set; } = "";
    public string AttachmentId { get; set; } = "";
    public string TaskId { get; set; } = "";
    public int Version { get; set; }
    public string Sha256 { get; set; } = "";
    public long Bytes { get; set; }
    public string Mime { get; set; } = "";
    public string Name { get; set; } = "";
    public string L1Id { get; set; } = "";
    public string RelativePath { get; set; } = "";
    public string? PackagePath { get; set; }
}

public sealed class AttachmentExportManifest
{
    public string Schema { get; set; } = "moss-attachment-export/v1";
    public string TeamId { get; set; } = "";
    public long CreatedAtMs { get; set; }
    public bool IncludesAttachmentContent { get; set; }
    public bool IncludesRuntimeLogs { get; set; }
    public bool IncludesCredentials { get; set; }
    public bool IncludesBackups { get; set; }
    public bool IncludesQuarantine { get; set; }
    public List<AttachmentExportEntry> Attachments { get; set; } = new();
}

public sealed class AttachmentExportVerification
{
    public bool Ok { get; set; }
    public int Attachments { get; set; }
    public List<string> Errors { get; set; } = new();
}

public static class AttachmentExportPackager
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, WriteIndented = true };
    public const string ManifestFileName = "attachments-manifest.json";

    public static IReadOnlyList<AttachmentExportEntry> PlanFromStates(string teamId, IEnumerable<AttachmentState> states)
    {
        var records = new List<AttachmentExportEntry>();
        string normalizedTeam;
        try { normalizedTeam = AttachmentRefCodec.NormalizeTeamId(teamId); }
        catch (FormatException) { return records; }
        foreach (var state in states ?? Array.Empty<AttachmentState>())
        {
            if (state is null || !string.Equals(state.Status, "ready", StringComparison.Ordinal)) continue;
            List<AttachmentVersionRecord> versions;
            if (state.Versions is { Count: > 0 }) versions = state.Versions;
            else if (!string.IsNullOrEmpty(state.BlobRef))
            {
                if (!AttachmentRefCodec.TryParse(state.BlobRef, out var blobRef) || !string.Equals(blobRef.TeamId, normalizedTeam, StringComparison.Ordinal) || !string.Equals(blobRef.AttachmentId, state.AttachmentId, StringComparison.Ordinal) || !string.Equals(blobRef.Sha256, state.Sha256, StringComparison.Ordinal)) continue;
                versions = new List<AttachmentVersionRecord> { new() { Version = blobRef.Version, RelativePath = state.RelativePath, Size = state.Size, Sha256 = blobRef.Sha256, Status = state.Status, OriginalName = state.OriginalName, BlobRef = state.BlobRef } };
            }
            else versions = new List<AttachmentVersionRecord> { new() { Version = state.Version, RelativePath = state.RelativePath, Size = state.Size, Sha256 = state.Sha256, Status = state.Status, OriginalName = state.OriginalName } };
            foreach (var version in versions)
            {
                if (version is null) continue;
                if (!string.Equals(version.Status, "ready", StringComparison.Ordinal)) continue;
                if (!AttachmentRefCodec.IsLowerHex64(version.Sha256)) continue;
                if (!AttachmentExportPathPolicy.TryValidateAttachmentRelativePath(version.RelativePath, out var rel, out _)) continue;
                string logical;
                try { logical = AttachmentRefCodec.Format(normalizedTeam, state.AttachmentId, version.Version, version.Sha256); }
                catch { continue; }
                if (!string.IsNullOrEmpty(version.BlobRef) && !string.Equals(version.BlobRef, logical, StringComparison.Ordinal)) continue;
                records.Add(new AttachmentExportEntry { LogicalRef = logical, AttachmentId = state.AttachmentId, TaskId = state.TaskId, Version = version.Version, Sha256 = version.Sha256, Bytes = version.Size, Mime = state.Mime, Name = string.IsNullOrEmpty(version.OriginalName) ? state.OriginalName : version.OriginalName, L1Id = state.L1Id, RelativePath = rel });
            }
        }
        return records;
    }

    public static async Task<AttachmentExportManifest> ExportAsync(string teamId, string contentRoot, string outputRoot, IReadOnlyList<AttachmentExportEntry> attachments, bool includeContent, long nowMs, CancellationToken ct = default)
    {
        string normalizedTeam;
        try { normalizedTeam = AttachmentRefCodec.NormalizeTeamId(teamId); }
        catch (FormatException) { throw new AttachmentExportException("invalid_team", "invalid teamId"); }
        if (attachments is null) throw new AttachmentExportException("invalid_export", "attachments required");
        var content = Path.GetFullPath(contentRoot);
        var output = Path.GetFullPath(outputRoot);
        if (!Directory.Exists(content)) throw new AttachmentExportException("content_root_missing", "content root missing");
        if (File.Exists(output) || Directory.Exists(output)) throw new AttachmentExportException("export_exists", "output root already exists");
        Directory.CreateDirectory(output);
        var manifest = new AttachmentExportManifest { TeamId = normalizedTeam, CreatedAtMs = nowMs, IncludesAttachmentContent = includeContent };
        try
        {
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var source in attachments)
            {
                if (source is null) continue;
                if (!AttachmentRefCodec.TryParse(source.LogicalRef, out var logical) || !string.Equals(logical.TeamId, normalizedTeam, StringComparison.Ordinal) || logical.AttachmentId != source.AttachmentId || logical.Version != source.Version || logical.Sha256 != source.Sha256) throw new AttachmentExportException("invalid_attachment_record", "attachment logical ref/version/sha mismatch");
                try { AttachmentTaskIndexKeys.ValidateTaskId(source.TaskId); } catch (AttachmentException) { throw new AttachmentExportException("invalid_task_id", "invalid attachment taskId"); }
                if (source.Bytes < 0) throw new AttachmentExportException("invalid_attachment_record", "negative size");
                if (!seen.Add(logical.Canonical + "|" + source.RelativePath)) throw new AttachmentExportException("duplicate_attachment_record", "duplicate attachment record");
                if (!AttachmentExportPathPolicy.TryValidateAttachmentRelativePath(source.RelativePath, out var rel, out var reason)) throw new AttachmentExportException("attachment_path_rejected", "relativePath rejected: " + reason);
                var record = new AttachmentExportEntry { LogicalRef = logical.Canonical, AttachmentId = logical.AttachmentId, TaskId = source.TaskId, Version = logical.Version, Sha256 = logical.Sha256, Bytes = source.Bytes, Mime = source.Mime ?? "", Name = source.Name ?? "", L1Id = source.L1Id ?? "", RelativePath = rel };
                if (includeContent)
                {
                    var physical = ContainedContentPath(content, rel);
                    var packageRel = "attachments/" + rel;
                    var packageFull = ContainedContentPath(output, packageRel);
                    Directory.CreateDirectory(Path.GetDirectoryName(packageFull)!);
                    var actual = await CopyAndHashAsync(physical, packageFull, ct).ConfigureAwait(false);
                    if (actual.Bytes != source.Bytes || !string.Equals(actual.Sha256, logical.Sha256, StringComparison.Ordinal)) throw new AttachmentExportException("attachment_integrity_failed", "source attachment bytes/hash do not match manifest");
                    record.PackagePath = packageRel;
                }
                manifest.Attachments.Add(record);
            }
            var json = JsonSerializer.Serialize(manifest, Json);
            await File.WriteAllTextAsync(Path.Combine(output, ManifestFileName), json, new UTF8Encoding(false), ct).ConfigureAwait(false);
            return manifest;
        }
        catch
        {
            try { if (Directory.Exists(output)) Directory.Delete(output, true); } catch { }
            throw;
        }
    }

    public static async Task<AttachmentExportVerification> VerifyAsync(string exportRoot, CancellationToken ct = default)
    {
        var result = new AttachmentExportVerification();
        var root = Path.GetFullPath(exportRoot);
        var manifestPath = Path.Combine(root, ManifestFileName);
        if (!File.Exists(manifestPath)) { result.Errors.Add("manifest_missing"); return result; }
        var manifestText = await File.ReadAllTextAsync(manifestPath, ct).ConfigureAwait(false);
        try
        {
            using var doc = JsonDocument.Parse(manifestText);
            if (doc.RootElement.ValueKind != JsonValueKind.Object || !doc.RootElement.TryGetProperty("schema", out var schema) || schema.ValueKind != JsonValueKind.String || schema.GetString() != "moss-attachment-export/v1") { result.Errors.Add("manifest_schema_invalid"); return result; }
        }
        catch (JsonException) { result.Errors.Add("manifest_invalid"); return result; }
        AttachmentExportManifest? manifest;
        try { manifest = JsonSerializer.Deserialize<AttachmentExportManifest>(manifestText, Json); }
        catch { result.Errors.Add("manifest_invalid"); return result; }
        if (manifest is null) { result.Errors.Add("manifest_invalid"); return result; }
        if (!AttachmentRefCodec.IsCanonicalTeamId(manifest.TeamId)) result.Errors.Add("team_id_invalid");
        if (manifest.IncludesRuntimeLogs) result.Errors.Add("unsafe_manifest_flag_runtime_logs");
        if (manifest.IncludesCredentials) result.Errors.Add("unsafe_manifest_flag_credentials");
        if (manifest.IncludesBackups) result.Errors.Add("unsafe_manifest_flag_backups");
        if (manifest.IncludesQuarantine) result.Errors.Add("unsafe_manifest_flag_quarantine");
        if (manifest.Attachments is null) { result.Errors.Add("attachments_missing"); result.Ok = false; return result; }
        result.Attachments = manifest.Attachments.Count;
        var expectedFiles = new HashSet<string>(StringComparer.Ordinal);
        var seenEntries = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in manifest.Attachments)
        {
            if (entry is null) { result.Errors.Add("attachment_entry_null"); continue; }
            if (!AttachmentRefCodec.TryParse(entry.LogicalRef, out var logical) || logical.TeamId != manifest.TeamId || logical.AttachmentId != entry.AttachmentId || logical.Version != entry.Version || logical.Sha256 != entry.Sha256) { result.Errors.Add("logical_ref_invalid"); continue; }
            if (!AttachmentExportPathPolicy.TryValidateAttachmentRelativePath(entry.RelativePath, out var normalizedRelative, out _)) { result.Errors.Add("relative_path_invalid"); continue; }
            if (!seenEntries.Add(logical.Canonical)) { result.Errors.Add("duplicate_attachment_entry"); continue; }
            if (!manifest.IncludesAttachmentContent) { if (!string.IsNullOrEmpty(entry.PackagePath)) result.Errors.Add("unexpected_package_path"); continue; }
            if (string.IsNullOrEmpty(entry.PackagePath)) { result.Errors.Add("package_path_missing"); continue; }
            var expectedPackagePath = "attachments/" + normalizedRelative;
            if (!string.Equals(entry.PackagePath, expectedPackagePath, StringComparison.Ordinal)) { result.Errors.Add("package_path_mismatch"); continue; }
            expectedFiles.Add(expectedPackagePath);
            string packageFull;
            try { packageFull = ContainedContentPath(root, expectedPackagePath); } catch (AttachmentExportException) { result.Errors.Add("package_path_rejected"); continue; }
            if (!File.Exists(packageFull)) continue;
            await using var stream = new FileStream(packageFull, FileMode.Open, FileAccess.Read, FileShare.Read);
            var sha = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
            if (stream.Length != entry.Bytes || sha != entry.Sha256) result.Errors.Add("package_integrity_failed");
        }
        var actualFiles = EnumeratePackageFiles(root, result.Errors, out var actualDirectories);
        foreach (var actual in actualFiles)
        {
            if (string.Equals(actual, ManifestFileName, StringComparison.Ordinal)) continue;
            if (expectedFiles.Contains(actual)) continue;
            if (AttachmentExportPathPolicy.IsExcludedFromDefaultExport(actual)) result.Errors.Add("forbidden_package_file");
            result.Errors.Add("unlisted_package_file");
        }
        foreach (var expected in expectedFiles)
        {
            if (!actualFiles.Contains(expected)) result.Errors.Add("package_file_missing");
        }
        var allowedDirectories = new HashSet<string>(StringComparer.Ordinal);
        if (manifest.IncludesAttachmentContent)
        {
            foreach (var expected in expectedFiles)
            {
                var parts = expected.Split('/');
                var current = "";
                for (var i = 0; i < parts.Length - 1; i++) { current = i == 0 ? parts[i] : current + "/" + parts[i]; allowedDirectories.Add(current); }
            }
        }
        foreach (var directory in actualDirectories)
        {
            if (allowedDirectories.Contains(directory)) continue;
            if (AttachmentExportPathPolicy.IsExcludedFromDefaultExport(directory)) result.Errors.Add("forbidden_package_directory");
            result.Errors.Add("unlisted_package_directory");
        }
        result.Ok = result.Errors.Count == 0;
        return result;
    }

    private static List<string> EnumeratePackageFiles(string root, List<string> errors, out List<string> directories)
    {
        var files = new List<string>();
        directories = new List<string>();
        var pending = new Stack<string>();
        pending.Push(root);
        while (pending.Count > 0)
        {
            var dir = pending.Pop();
            string[] entries;
            try { entries = Directory.GetFileSystemEntries(dir); }
            catch { errors.Add("package_enumerate_failed"); continue; }
            foreach (var entry in entries)
            {
                FileAttributes attrs;
                try { attrs = File.GetAttributes(entry); }
                catch { errors.Add("package_enumerate_failed"); continue; }
                if ((attrs & FileAttributes.ReparsePoint) != 0) { errors.Add("package_reparse_rejected"); continue; }
                if ((attrs & FileAttributes.Directory) != 0) { pending.Push(entry); directories.Add(Path.GetRelativePath(root, entry).Replace('\\', '/')); continue; }
                files.Add(Path.GetRelativePath(root, entry).Replace('\\', '/'));
            }
        }
        files.Sort(StringComparer.Ordinal);
        directories.Sort(StringComparer.Ordinal);
        return files;
    }

    private static string ContainedContentPath(string root, string relative)
    {
        if (relative.IndexOf('\\') >= 0 || relative.StartsWith("/", StringComparison.Ordinal) || relative.IndexOf(':') >= 0 || relative.Any(char.IsControl)) throw new AttachmentExportException("attachment_path_rejected", "path rejected");
        var parts = relative.Split('/');
        if (parts.Any(p => p.Length == 0 || p == "." || p == "..")) throw new AttachmentExportException("attachment_path_rejected", "path rejected");
        var current = root;
        foreach (var part in parts)
        {
            current = Path.Combine(current, part);
            if ((File.Exists(current) || Directory.Exists(current)) && ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)) throw new AttachmentExportException("attachment_path_rejected", "reparse path rejected");
        }
        var full = Path.GetFullPath(current);
        if (!full.StartsWith(root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new AttachmentExportException("attachment_path_rejected", "path escapes root");
        return full;
    }

    private static async Task<(long Bytes, string Sha256)> CopyAndHashAsync(string source, string destination, CancellationToken ct)
    {
        if (!File.Exists(source)) throw new AttachmentExportException("attachment_source_missing", "attachment source missing");
        await using var input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous | FileOptions.SequentialScan);
        await using var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, FileOptions.Asynchronous);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[81920];
        long total = 0;
        int read;
        while ((read = await input.ReadAsync(buffer.AsMemory(0, buffer.Length), ct).ConfigureAwait(false)) > 0)
        {
            hash.AppendData(buffer, 0, read);
            await output.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
            total += read;
        }
        await output.FlushAsync(ct).ConfigureAwait(false);
        return (total, Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant());
    }
}

public sealed class LegacyBackupAttachmentCompatibility
{
    public string Status { get; set; } = "degraded-attachments";
    public bool Degraded { get; set; } = true;
    public bool HasAttachmentManifest { get; set; }
    public string Reason { get; set; } = "legacy-missing-attachment-manifest";
    public bool HandledByP4Restore { get; set; } = true;
    public bool BackupMutated { get; set; }
    public int AttachmentRecords { get; set; }
}

public static class LegacyBackupAttachmentInspector
{
    public static LegacyBackupAttachmentCompatibility InspectManifest(string? manifestJson)
    {
        var result = new LegacyBackupAttachmentCompatibility();
        if (string.IsNullOrWhiteSpace(manifestJson)) return result;
        try
        {
            using var doc = JsonDocument.Parse(manifestJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return result;
            foreach (var property in doc.RootElement.EnumerateObject())
            {
                if (!string.Equals(property.Name, "attachments", StringComparison.OrdinalIgnoreCase) && !string.Equals(property.Name, "attachmentManifest", StringComparison.OrdinalIgnoreCase)) continue;
                if (property.Value.ValueKind == JsonValueKind.Array)
                {
                    result.HasAttachmentManifest = true;
                    result.AttachmentRecords = property.Value.GetArrayLength();
                    result.Degraded = false;
                    result.Status = "ok";
                    result.Reason = "attachment-manifest-present";
                    return result;
                }
            }
        }
        catch (JsonException)
        {
            result.Reason = "manifest-unreadable-degraded";
        }
        return result;
    }
}
