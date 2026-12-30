using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentRefsExportTests
{
    private static string Sha(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static string TempDir(string tag) => Path.Combine(Path.GetTempPath(), "moss-p5-" + tag + "-" + Guid.NewGuid().ToString("N"));

    [Fact]
    public void Codec_roundtrips_canonical_blob_ref_and_classifies_plain_refs_without_claiming_attachment()
    {
        var sha = new string('a', 64);
        var canonical = AttachmentRefCodec.Format("team1", "att-1", 3, sha);
        Assert.Equal("blob:attachments/team1/att-1/v3-" + sha + ".bin", canonical);
        Assert.True(AttachmentRefCodec.TryParse(canonical, out var parsed));
        Assert.Equal("team1", parsed.TeamId);
        Assert.Equal("att-1", parsed.AttachmentId);
        Assert.Equal(3, parsed.Version);
        Assert.Equal(sha, parsed.Sha256);
        Assert.Equal(canonical, parsed.Canonical);
        Assert.Equal(AttachmentRefKind.Attachment, AttachmentRefCodec.Classify(canonical));
        Assert.Equal(AttachmentRefKind.WorkspacePath, AttachmentRefCodec.Classify("report.md"));
        Assert.Equal(AttachmentRefKind.WorkspacePath, AttachmentRefCodec.Classify("tasks/m1/report.md"));
        Assert.Equal(AttachmentRefKind.Artifact, AttachmentRefCodec.Classify("artifact:report.md"));
        Assert.Equal(AttachmentRefKind.Other, AttachmentRefCodec.Classify("https://example.invalid/report.md"));
        Assert.Equal(AttachmentRefKind.Empty, AttachmentRefCodec.Classify("   "));
        Assert.False(AttachmentRefCodec.TryParse("report.md", out _));
        Assert.False(AttachmentRefCodec.TryParse("artifact:report.md", out _));
        Assert.Equal(AttachmentRefKind.InvalidAttachmentRef, AttachmentRefCodec.Classify("blob:attachments/team1/att-1/v0-" + sha + ".bin"));
    }

    [Fact]
    public void Codec_rejects_traversal_foreign_layout_and_malformed_segments()
    {
        var sha = new string('b', 64);
        var bad = new[]
        {
            "blob:attachments/team1/../v1-" + sha + ".bin",
            "blob:attachments/team1/att-1/v1-" + sha.ToUpperInvariant() + ".bin",
            "blob:attachments/team1/att-1/v01-" + sha + ".bin",
            "blob:attachments/team1/att-1/v1-" + sha + ".bin/extra",
            "blob:attachments/team1\\att-1/v1-" + sha + ".bin",
            "blob:attachments/team1/att.1/v1-" + sha + ".bin",
            "blob:attachments/team1/att-1/v1-" + sha.Substring(1) + ".bin",
            "blob:attachments/team/1/att-1/v1-" + sha + ".bin",
            "blob:attachments/team1/att-1/v2147483648-" + sha + ".bin",
        };
        foreach (var raw in bad)
        {
            Assert.False(AttachmentRefCodec.TryParse(raw, out _), raw);
            Assert.Equal(AttachmentRefKind.InvalidAttachmentRef, AttachmentRefCodec.Classify(raw));
        }
        Assert.Throws<FormatException>(() => AttachmentRefCodec.Format("team1", "att-1", 0, sha));
        Assert.ThrowsAny<Exception>(() => AttachmentRefCodec.Format("team1", "../att", 1, sha));
    }

    [Fact]
    public void Export_path_policy_accepts_only_contained_l1_attachment_layouts_and_excludes_sensitive_dirs()
    {
        Assert.True(AttachmentExportPathPolicy.TryValidateAttachmentRelativePath("m1/attachments/m1/att-1__v1__report.txt", out var normalized, out _));
        Assert.Equal("m1/attachments/m1/att-1__v1__report.txt", normalized);
        Assert.True(AttachmentExportPathPolicy.TryValidateAttachmentRelativePath("_root/attachments/team/att-root__v1__report.txt", out _, out _));
        foreach (var bad in new[] { "", "report.md", "m1/report.md", "../m1/attachments/x", "m1/attachments/../../evil", "/abs/m1/attachments/x", "C:/m1/attachments/x", "m1\\attachments\\x", "m1/attachments/a:stream", "m1/attachments/../x", "_quarantine/attachments/x", "runtime/logs/attachments/x" })
            Assert.False(AttachmentExportPathPolicy.TryValidateAttachmentRelativePath(bad, out _, out _), bad);
        Assert.True(AttachmentExportPathPolicy.IsExcludedFromDefaultExport(".moss-team/runtime/logs/app.log"));
        Assert.True(AttachmentExportPathPolicy.IsExcludedFromDefaultExport("backups/2026/db.bin"));
        Assert.True(AttachmentExportPathPolicy.IsExcludedFromDefaultExport("_quarantine/gc/run/file.bin"));
        Assert.True(AttachmentExportPathPolicy.IsExcludedFromDefaultExport(".moss-team/credentials.json"));
        Assert.False(AttachmentExportPathPolicy.IsExcludedFromDefaultExport("m1/attachments/m1/att-1__v1__report.txt"));
    }

    [Fact]
    public void Legacy_materials_are_read_only_retained_and_only_hash_size_proven_files_map_to_attachment_refs()
    {
        var ws = TempDir("materials");
        var materials = Path.Combine(ws, ".moss-team", "materials");
        var proofBytes = Encoding.UTF8.GetBytes("proven attachment content");
        var externalBytes = Encoding.UTF8.GetBytes("external teamops material");
        var archiveBytes = Encoding.UTF8.GetBytes("archive material");
        Directory.CreateDirectory(Path.Combine(materials, ".orleans-blobs", "ab"));
        Directory.CreateDirectory(Path.Combine(materials, "notes"));
        Directory.CreateDirectory(Path.Combine(materials, ".orleans-archive", "aa"));
        File.WriteAllBytes(Path.Combine(materials, ".orleans-blobs", "ab", "proof.bin"), proofBytes);
        File.WriteAllBytes(Path.Combine(materials, "notes", "external.txt"), externalBytes);
        File.WriteAllBytes(Path.Combine(materials, ".orleans-archive", "aa", "old.bin"), archiveBytes);
        var before = Directory.GetFiles(materials, "*", SearchOption.AllDirectories).OrderBy(x => x, StringComparer.Ordinal).ToDictionary(x => Path.GetRelativePath(materials, x).Replace('\\', '/'), x => Convert.ToHexString(File.ReadAllBytes(x)));
        var proofSha = Sha(proofBytes);
        var logical = AttachmentRefCodec.Format("team1", "att-proof", 2, proofSha);
        var result = LegacyMaterialsNormalizer.Normalize(ws, "team1", new[] { new LegacyMaterialAttachmentProof { LogicalRef = logical, Sha256 = proofSha, Size = proofBytes.Length, TargetRelativePath = "m1/attachments/t1/att-proof__v2__report.txt", Source = "manifest+sha+explicit-ref" } });
        Assert.True(result.MaterialsRootPresent);
        Assert.False(result.WorkspaceMutated);
        Assert.Equal(3, result.Files.Count);
        Assert.Equal(1, result.ProvenAttachmentCandidates);
        Assert.Equal(2, result.UnresolvedExternal);
        var proven = result.Files.Single(f => f.MaterialsRelativePath == ".orleans-blobs/ab/proof.bin");
        Assert.Equal("orleans-blobs", proven.SourceKind);
        Assert.Equal("proven_attachment_candidate", proven.Disposition);
        Assert.Equal(logical, proven.AttachmentRef);
        Assert.Equal("att-proof", proven.AttachmentId);
        Assert.Equal(2, proven.Version);
        Assert.Equal("m1/attachments/t1/att-proof__v2__report.txt", proven.MigrationTargetRelativePath);
        Assert.True(proven.RetainedReadOnly);
        Assert.False(proven.MigrationExecuted);
        var external = result.Files.Single(f => f.MaterialsRelativePath == "notes/external.txt");
        Assert.Equal("unresolved_external", external.Disposition);
        Assert.Null(external.AttachmentRef);
        Assert.True(external.RetainedReadOnly);
        Assert.Equal("orleans-archive", result.Files.Single(f => f.MaterialsRelativePath == ".orleans-archive/aa/old.bin").SourceKind);
        var after = Directory.GetFiles(materials, "*", SearchOption.AllDirectories).OrderBy(x => x, StringComparer.Ordinal).ToDictionary(x => Path.GetRelativePath(materials, x).Replace('\\', '/'), x => Convert.ToHexString(File.ReadAllBytes(x)));
        Assert.Equal(before, after);
        var mismatch = LegacyMaterialsNormalizer.Normalize(ws, "team1", new[] { new LegacyMaterialAttachmentProof { LogicalRef = logical, Sha256 = new string('0', 64), Size = proofBytes.Length } });
        Assert.Equal(0, mismatch.ProvenAttachmentCandidates);
        Assert.Equal(3, mismatch.UnresolvedExternal);
        Directory.Delete(ws, true);
    }

    [Fact]
    public async Task Export_manifest_records_ref_version_sha_relative_path_and_package_contains_only_typed_attachments()
    {
        var root = TempDir("export");
        var contentRoot = Path.Combine(root, "content");
        var output = Path.Combine(root, "pack");
        var typedBytes = Encoding.UTF8.GetBytes("typed attachment body");
        var rel = "m1/attachments/t1/att-1__v1__report.txt";
        Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(contentRoot, rel))!);
        await File.WriteAllBytesAsync(Path.Combine(contentRoot, rel), typedBytes);
        Directory.CreateDirectory(Path.Combine(contentRoot, ".moss-team", "runtime", "logs"));
        await File.WriteAllTextAsync(Path.Combine(contentRoot, ".moss-team", "runtime", "logs", "app.log"), "secret runtime log");
        await File.WriteAllTextAsync(Path.Combine(contentRoot, "credentials.json"), "{\"token\":\"secret\"}");
        Directory.CreateDirectory(Path.Combine(contentRoot, "backups"));
        await File.WriteAllTextAsync(Path.Combine(contentRoot, "backups", "old.db"), "backup");
        Directory.CreateDirectory(Path.Combine(contentRoot, "_quarantine", "gc"));
        await File.WriteAllTextAsync(Path.Combine(contentRoot, "_quarantine", "gc", "pending.bin"), "quarantine");
        await File.WriteAllTextAsync(Path.Combine(contentRoot, "report.md"), "plain workspace report is not an attachment");
        var sha = Sha(typedBytes);
        var logical = AttachmentRefCodec.Format("team1", "att-1", 1, sha);
        var record = new AttachmentExportEntry { LogicalRef = logical, AttachmentId = "att-1", TaskId = "t1", Version = 1, Sha256 = sha, Bytes = typedBytes.Length, Mime = "text/plain", Name = "report.txt", L1Id = "m1", RelativePath = rel };
        var manifest = await AttachmentExportPackager.ExportAsync("team1", contentRoot, output, new[] { record }, true, 1798370000000);
        Assert.True(manifest.IncludesAttachmentContent);
        Assert.False(manifest.IncludesRuntimeLogs);
        Assert.False(manifest.IncludesCredentials);
        Assert.False(manifest.IncludesBackups);
        Assert.False(manifest.IncludesQuarantine);
        var entry = Assert.Single(manifest.Attachments);
        Assert.Equal(logical, entry.LogicalRef);
        Assert.Equal(1, entry.Version);
        Assert.Equal(sha, entry.Sha256);
        Assert.Equal(rel, entry.RelativePath);
        Assert.Equal("attachments/" + rel, entry.PackagePath);
        var packaged = Path.Combine(output, "attachments", "m1", "attachments", "t1", "att-1__v1__report.txt");
        Assert.Equal(typedBytes, await File.ReadAllBytesAsync(packaged));
        var files = Directory.GetFiles(output, "*", SearchOption.AllDirectories).Select(p => Path.GetRelativePath(output, p).Replace('\\', '/')).OrderBy(x => x, StringComparer.Ordinal).ToArray();
        Assert.Equal(new[] { "attachments-manifest.json", "attachments/" + rel }, files);
        Assert.DoesNotContain(files, f => f.Contains("logs") || f.Contains("credentials") || f.Contains("backups") || f.Contains("quarantine") || f == "report.md");
        var text = await File.ReadAllTextAsync(Path.Combine(output, "attachments-manifest.json"));
        Assert.Contains("\"logicalRef\": \"" + logical + "\"", text);
        Assert.Contains("\"relativePath\": \"" + rel + "\"", text);
        var verified = await AttachmentExportPackager.VerifyAsync(output);
        Assert.True(verified.Ok, string.Join(",", verified.Errors));
        Assert.Equal(1, verified.Attachments);
        await File.WriteAllTextAsync(packaged, "tampered");
        var bad = await AttachmentExportPackager.VerifyAsync(output);
        Assert.False(bad.Ok);
        Assert.Contains("package_integrity_failed", bad.Errors);
        Directory.Delete(root, true);
    }

    [Fact]
    public async Task Export_manifest_only_mode_has_no_content_and_missing_or_escaping_source_is_rejected()
    {
        var root = TempDir("exportmanifest");
        var contentRoot = Path.Combine(root, "content");
        Directory.CreateDirectory(contentRoot);
        var bytes = Encoding.UTF8.GetBytes("abc");
        var sha = Sha(bytes);
        var logical = AttachmentRefCodec.Format("team1", "att-1", 1, sha);
        var rel = "m1/attachments/t1/att-1__v1__a.txt";
        Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(contentRoot, rel))!);
        await File.WriteAllBytesAsync(Path.Combine(contentRoot, rel), bytes);
        var record = new AttachmentExportEntry { LogicalRef = logical, AttachmentId = "att-1", TaskId = "t1", Version = 1, Sha256 = sha, Bytes = bytes.Length, Mime = "text/plain", Name = "a.txt", L1Id = "m1", RelativePath = rel };
        var manifestOutput = Path.Combine(root, "manifest-only");
        var manifest = await AttachmentExportPackager.ExportAsync("team1", contentRoot, manifestOutput, new[] { record }, false, 1);
        Assert.False(manifest.IncludesAttachmentContent);
        Assert.Null(manifest.Attachments[0].PackagePath);
        Assert.Equal(new[] { "attachments-manifest.json" }, Directory.GetFiles(manifestOutput, "*", SearchOption.AllDirectories).Select(p => Path.GetFileName(p)).ToArray());
        Assert.True((await AttachmentExportPackager.VerifyAsync(manifestOutput)).Ok);
        var missingOutput = Path.Combine(root, "missing");
        var missing = new AttachmentExportEntry { LogicalRef = logical, AttachmentId = "att-1", TaskId = "t1", Version = 1, Sha256 = sha, Bytes = bytes.Length, RelativePath = "m1/attachments/t1/att-1__v1__missing.txt" };
        var ex = await Assert.ThrowsAsync<AttachmentExportException>(() => AttachmentExportPackager.ExportAsync("team1", contentRoot, missingOutput, new[] { missing }, true, 1));
        Assert.Equal("attachment_source_missing", ex.Code);
        var escape = new AttachmentExportEntry { LogicalRef = logical, AttachmentId = "att-1", TaskId = "t1", Version = 1, Sha256 = sha, Bytes = bytes.Length, RelativePath = "m1/attachments/../../credentials.json" };
        var rejected = await Assert.ThrowsAsync<AttachmentExportException>(() => AttachmentExportPackager.ExportAsync("team1", contentRoot, Path.Combine(root, "escape"), new[] { escape }, true, 1));
        Assert.Equal("attachment_path_rejected", rejected.Code);
        Directory.Delete(root, true);
    }

    [Fact]
    public async Task Export_plan_from_states_uses_only_ready_typed_metadata_and_does_not_pick_plain_report_md()
    {
        var content = Encoding.UTF8.GetBytes("ready once");
        var sha = Sha(content);
        var states = new[]
        {
            new AttachmentState { AttachmentId = "att-ready", TaskId = "t1", Status = "ready", Version = 1, Sha256 = sha, Size = content.Length, Mime = "text/plain", OriginalName = "report.md", L1Id = "m1", RelativePath = "m1/attachments/t1/att-ready__v1__report.md", Versions = new() { new AttachmentVersionRecord { Version = 1, Status = "ready", Sha256 = sha, Size = content.Length, OriginalName = "report.md", RelativePath = "m1/attachments/t1/att-ready__v1__report.md" } } },
            new AttachmentState { AttachmentId = "att-uploading", TaskId = "t1", Status = "uploading", Version = 1, Sha256 = sha, RelativePath = "m1/attachments/t1/att-uploading__v1__report.md" },
            new AttachmentState { AttachmentId = "att-plain", TaskId = "t1", Status = "ready", Version = 1, Sha256 = sha, RelativePath = "report.md" },
        };
        var plan = AttachmentExportPackager.PlanFromStates("team1", states);
        var only = Assert.Single(plan);
        Assert.Equal("att-ready", only.AttachmentId);
        Assert.Equal("m1/attachments/t1/att-ready__v1__report.md", only.RelativePath);
        Assert.Equal(sha, only.Sha256);
        Assert.DoesNotContain(plan, p => p.AttachmentId == "att-uploading" || p.RelativePath == "report.md");
        var root = TempDir("plan");
        var contentRoot = Path.Combine(root, "content");
        Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(contentRoot, only.RelativePath))!);
        await File.WriteAllBytesAsync(Path.Combine(contentRoot, only.RelativePath), content);
        await File.WriteAllTextAsync(Path.Combine(contentRoot, "report.md"), "plain report untouched");
        var outDir = Path.Combine(root, "out");
        await AttachmentExportPackager.ExportAsync("team1", contentRoot, outDir, plan, true, 1);
        Assert.False(File.Exists(Path.Combine(outDir, "attachments", "report.md")));
        Assert.True(File.Exists(Path.Combine(outDir, "attachments", only.RelativePath)));
        Directory.Delete(root, true);
    }

    [Fact]
    public async Task Dotted_team_id_roundtrips_codec_plan_and_export_with_same_team_policy()
    {
        const string teamId = "team.one";
        Assert.Equal(teamId, TeamPathPolicy.ValidateTeamId(teamId));
        var bytes = Encoding.UTF8.GetBytes("dotted team export");
        var sha = Sha(bytes);
        var logical = AttachmentRefCodec.Format(teamId, "att-dot", 2, sha);
        Assert.Equal("blob:attachments/team.one/att-dot/v2-" + sha + ".bin", logical);
        Assert.True(AttachmentRefCodec.TryParse(logical, out var parsed));
        Assert.Equal(teamId, parsed.TeamId);
        Assert.Equal(2, parsed.Version);
        Assert.Equal(AttachmentRefKind.Attachment, AttachmentRefCodec.Classify(logical));
        var rel = "m1/attachments/t1/att-dot__v2__report.txt";
        var state = new AttachmentState { AttachmentId = "att-dot", TaskId = "t1", Status = "ready", Version = 2, Sha256 = sha, Size = bytes.Length, Mime = "text/plain", OriginalName = "report.txt", L1Id = "m1", RelativePath = rel };
        var plan = AttachmentExportPackager.PlanFromStates(teamId, new[] { state });
        var only = Assert.Single(plan);
        Assert.Equal(logical, only.LogicalRef);
        var root = TempDir("dotted");
        var contentRoot = Path.Combine(root, "content");
        Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(contentRoot, rel))!);
        await File.WriteAllBytesAsync(Path.Combine(contentRoot, rel), bytes);
        var output = Path.Combine(root, "out");
        var manifest = await AttachmentExportPackager.ExportAsync(teamId, contentRoot, output, plan, true, 1);
        Assert.Equal(teamId, manifest.TeamId);
        Assert.Equal(logical, Assert.Single(manifest.Attachments).LogicalRef);
        Assert.True((await AttachmentExportPackager.VerifyAsync(output)).Ok);
        Assert.Throws<FormatException>(() => AttachmentRefCodec.Format("..", "att-dot", 1, sha));
        Assert.Throws<FormatException>(() => AttachmentRefCodec.Format("team", "att-dot", 1, sha));
        Assert.Throws<FormatException>(() => AttachmentRefCodec.Format(".hidden", "att-dot", 1, sha));
        Assert.False(AttachmentRefCodec.TryParse("blob:attachments/.hidden/att-dot/v1-" + sha + ".bin", out _));
        Directory.Delete(root, true);
    }

    [Fact]
    public async Task Verify_handles_null_entries_bad_flags_and_unlisted_or_forbidden_package_files_as_fail_closed()
    {
        var root = TempDir("verify-hard");
        var contentRoot = Path.Combine(root, "content");
        var output = Path.Combine(root, "out");
        var bytes = Encoding.UTF8.GetBytes("verified package");
        var rel = "m1/attachments/t1/att-verify__v1__report.txt";
        Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(contentRoot, rel))!);
        await File.WriteAllBytesAsync(Path.Combine(contentRoot, rel), bytes);
        var sha = Sha(bytes);
        var logical = AttachmentRefCodec.Format("team.one", "att-verify", 1, sha);
        var record = new AttachmentExportEntry { LogicalRef = logical, AttachmentId = "att-verify", TaskId = "t1", Version = 1, Sha256 = sha, Bytes = bytes.Length, Mime = "text/plain", Name = "report.txt", L1Id = "m1", RelativePath = rel };
        await AttachmentExportPackager.ExportAsync("team.one", contentRoot, output, new[] { record }, true, 1);
        var manifestPath = Path.Combine(output, AttachmentExportPackager.ManifestFileName);
        var original = await File.ReadAllTextAsync(manifestPath);
        Assert.True((await AttachmentExportPackager.VerifyAsync(output)).Ok);
        foreach (var property in new[] { "includesRuntimeLogs", "includesCredentials", "includesBackups", "includesQuarantine" })
        {
            await File.WriteAllTextAsync(manifestPath, original.Replace("\"" + property + "\": false", "\"" + property + "\": true"));
            var result = await AttachmentExportPackager.VerifyAsync(output);
            Assert.False(result.Ok, property);
            Assert.Contains(result.Errors, e => e.StartsWith("unsafe_manifest_flag_", StringComparison.Ordinal));
        }
        var nullable = JsonNode.Parse(original)!.AsObject();
        nullable["attachments"] = null;
        await File.WriteAllTextAsync(manifestPath, nullable.ToJsonString());
        var missing = await AttachmentExportPackager.VerifyAsync(output);
        Assert.False(missing.Ok);
        Assert.Contains("attachments_missing", missing.Errors);
        var nullEntry = JsonNode.Parse(original)!.AsObject();
        nullEntry["attachments"] = new JsonArray(new JsonNode?[] { null });
        await File.WriteAllTextAsync(manifestPath, nullEntry.ToJsonString());
        var nullResult = await AttachmentExportPackager.VerifyAsync(output);
        Assert.False(nullResult.Ok);
        Assert.Contains("attachment_entry_null", nullResult.Errors);
        await File.WriteAllTextAsync(manifestPath, original);
        Assert.True((await AttachmentExportPackager.VerifyAsync(output)).Ok);
        await File.WriteAllTextAsync(Path.Combine(output, "credentials.json"), "{\"token\":\"do-not-trust\"}");
        Directory.CreateDirectory(Path.Combine(output, "runtime", "logs"));
        await File.WriteAllTextAsync(Path.Combine(output, "runtime", "logs", "app.log"), "unlisted runtime log");
        var tampered = await AttachmentExportPackager.VerifyAsync(output);
        Assert.False(tampered.Ok);
        Assert.Contains("forbidden_package_file", tampered.Errors);
        Assert.Contains("unlisted_package_file", tampered.Errors);
        File.Delete(Path.Combine(output, "credentials.json"));
        File.Delete(Path.Combine(output, "runtime", "logs", "app.log"));
        await File.WriteAllTextAsync(Path.Combine(output, "extra.txt"), "unlisted benign");
        var extra = await AttachmentExportPackager.VerifyAsync(output);
        Assert.False(extra.Ok);
        Assert.Contains("unlisted_package_file", extra.Errors);
        Assert.DoesNotContain("forbidden_package_file", extra.Errors);
        File.Delete(Path.Combine(output, "extra.txt"));
        var emptyDirs = await AttachmentExportPackager.VerifyAsync(output);
        Assert.False(emptyDirs.Ok);
        Assert.Contains("unlisted_package_directory", emptyDirs.Errors);
        Assert.Contains("forbidden_package_directory", emptyDirs.Errors);
        Directory.Delete(Path.Combine(output, "runtime"), true);
        Assert.True((await AttachmentExportPackager.VerifyAsync(output)).Ok);
        var duplicate = JsonNode.Parse(original)!.AsObject();
        var entries = duplicate["attachments"]!.AsArray();
        entries.Add(entries[0]!.DeepClone());
        await File.WriteAllTextAsync(manifestPath, duplicate.ToJsonString());
        var duplicateResult = await AttachmentExportPackager.VerifyAsync(output);
        Assert.False(duplicateResult.Ok);
        Assert.Contains("duplicate_attachment_entry", duplicateResult.Errors);
        var omittedSchema = JsonNode.Parse(original)!.AsObject();
        omittedSchema.Remove("schema");
        await File.WriteAllTextAsync(manifestPath, omittedSchema.ToJsonString());
        var schemaResult = await AttachmentExportPackager.VerifyAsync(output);
        Assert.False(schemaResult.Ok);
        Assert.Contains("manifest_schema_invalid", schemaResult.Errors);
        await File.WriteAllTextAsync(manifestPath, original);
        Assert.True((await AttachmentExportPackager.VerifyAsync(output)).Ok);
        Directory.Delete(root, true);
    }

    [Fact]
    public async Task Legacy_materials_filters_proofs_by_team_and_rejects_unsafe_target_path_without_writing()
    {
        var ws = TempDir("materials-hard");
        var materials = Path.Combine(ws, ".moss-team", "materials");
        Directory.CreateDirectory(materials);
        var bytes = Encoding.UTF8.GetBytes("team scoped material");
        await File.WriteAllBytesAsync(Path.Combine(materials, "proof.bin"), bytes);
        var sha = Sha(bytes);
        var dottedRef = AttachmentRefCodec.Format("team.one", "att-dot", 1, sha);
        var proof = new LegacyMaterialAttachmentProof { LogicalRef = dottedRef, Sha256 = sha, Size = bytes.Length, TargetRelativePath = "m1/attachments/t1/att-dot__v1__report.txt" };
        var own = LegacyMaterialsNormalizer.Normalize(ws, "team.one", new[] { proof });
        var candidate = Assert.Single(own.Files);
        Assert.Equal("proven_attachment_candidate", candidate.Disposition);
        Assert.Equal(dottedRef, candidate.AttachmentRef);
        Assert.Equal(proof.TargetRelativePath, candidate.MigrationTargetRelativePath);
        var foreign = LegacyMaterialsNormalizer.Normalize(ws, "team.other", new[] { proof });
        var unresolvedForeign = Assert.Single(foreign.Files);
        Assert.Equal("unresolved_external", unresolvedForeign.Disposition);
        Assert.Null(unresolvedForeign.AttachmentRef);
        Assert.Null(unresolvedForeign.MigrationTargetRelativePath);
        var unsafeProof = new LegacyMaterialAttachmentProof { LogicalRef = dottedRef, Sha256 = sha, Size = bytes.Length, TargetRelativePath = "../escape/a.txt" };
        var unsafeResult = LegacyMaterialsNormalizer.Normalize(ws, "team.one", new[] { unsafeProof });
        var unresolvedUnsafe = Assert.Single(unsafeResult.Files);
        Assert.Equal("unresolved_external", unresolvedUnsafe.Disposition);
        Assert.Equal("invalid_target_relative_path", unresolvedUnsafe.Reason);
        Assert.Null(unresolvedUnsafe.AttachmentRef);
        Assert.Null(unresolvedUnsafe.MigrationTargetRelativePath);
        Assert.True(unresolvedUnsafe.RetainedReadOnly);
        Assert.False(unsafeResult.WorkspaceMutated);
        Assert.Equal(bytes, await File.ReadAllBytesAsync(Path.Combine(materials, "proof.bin")));
        Assert.False(Directory.Exists(Path.Combine(ws, "escape")));
        Directory.Delete(ws, true);
    }

    [Fact]
    public void Legacy_backup_without_attachment_manifest_is_degraded_for_p4_without_mutating_input()
    {
        const string oldManifest = "{\"manifestVersion\":\"1.0.0\",\"backupId\":\"b1\",\"files\":[],\"materials\":[]}";
        var degraded = LegacyBackupAttachmentInspector.InspectManifest(oldManifest);
        Assert.True(degraded.Degraded);
        Assert.Equal("degraded-attachments", degraded.Status);
        Assert.Equal("legacy-missing-attachment-manifest", degraded.Reason);
        Assert.True(degraded.HandledByP4Restore);
        Assert.False(degraded.BackupMutated);
        Assert.False(degraded.HasAttachmentManifest);
        var current = LegacyBackupAttachmentInspector.InspectManifest("{\"manifestVersion\":\"2.0.0\",\"attachments\":[{\"logicalRef\":\"blob:attachments/team1/att-1/v1-" + new string('c', 64) + ".bin\"}]}");
        Assert.False(current.Degraded);
        Assert.Equal("ok", current.Status);
        Assert.Equal(1, current.AttachmentRecords);
        Assert.True(LegacyBackupAttachmentInspector.InspectManifest(null).Degraded);
        Assert.True(LegacyBackupAttachmentInspector.InspectManifest("not-json").Degraded);
    }

    [Theory]
    [InlineData("team.one")]
    [InlineData("team1")]
    public async Task Dmt_detail_refs_and_export_plan_keep_ready_attachment_after_repeated_tag_updates(string teamId)
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        AttachmentTestHooks.Reset();
        AttachmentTestHooks.AllowDirectRead = true;
        await using var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = teamId, WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync(teamId);
        var bound = await host.Commands.BindLeaderWithCasAsync(teamId, "sess-leader", initial.LeaderEpoch, reason: "p5-test");
        await host.Commands.UpsertMemberAsync(teamId, "dev-1", "Developer One", "member", "sess-dev", "descriptor", null, bound.LeaderEpoch);
        var facade = new ToolFacade(host.Grains, host.RegistryProvider);
        ToolDispatchContext Ctx() => new() { SessionId = "sess-leader", TeamId = teamId, Role = "leader", Snapshot = host.Commands.GetAuthority(teamId).Snapshot! };
        var created = await facade.ExecuteAsync("dmt_create", JsonSerializer.SerializeToElement(new { title = "Resolver Task", weight = 3, kind = "impl", commandId = "p5-create-1" }), Ctx(), CancellationToken.None);
        Assert.True(created.GetProperty("ok").GetBoolean(), created.ToString());
        var taskId = created.GetProperty("data").GetProperty("taskId").GetString()!;
        var bytes = Encoding.UTF8.GetBytes("typed attachment for resolver");
        var attachment = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, "att-ref"));
        var receipt = await attachment.WriteAsync(DiscussionActor.Session("sess-dev"), new AttachmentWriteRequest { Operation = "upload", TaskId = taskId, Name = "report.txt", Mime = "text/plain", Size = bytes.Length, ContentBase64 = Convert.ToBase64String(bytes), CommandId = "p5-upload-1" });
        var meta = receipt.Meta;
        Assert.Equal("ready", meta.Status);
        Assert.Equal(1, meta.Version);
        Assert.Equal(teamId, TeamPathPolicy.ValidateTeamId(teamId));
        Assert.True(AttachmentRefCodec.TryParse(meta.BlobRef, out var parsedMetaRef));
        Assert.Equal(teamId, parsedMetaRef.TeamId);
        Assert.Equal(1, parsedMetaRef.Version);
        var stale = AttachmentRefCodec.Format(teamId, meta.AttachmentId, 99, meta.Sha256);
        var foreignTeam = AttachmentRefCodec.Format("team2", meta.AttachmentId, meta.Version, meta.Sha256);
        var forgedV2 = AttachmentRefCodec.Format(teamId, meta.AttachmentId, 2, meta.Sha256);
        var refs = new List<string> { meta.BlobRef, "artifact:report.md", "report.md", "tasks/" + taskId + "/report.md", meta.BlobRef, stale, foreignTeam, forgedV2 };
        var changed = await facade.ExecuteAsync("dmt_change", JsonSerializer.SerializeToElement(new { id = taskId, field = "refs", value = refs, commandId = "p5-refs-1" }), Ctx(), CancellationToken.None);
        Assert.True(changed.GetProperty("ok").GetBoolean(), changed.ToString());
        async Task<List<JsonElement>> DetailRefsAsync()
        {
            var detail = await facade.ExecuteAsync("dmt_detail", JsonSerializer.SerializeToElement(new { id = taskId, sections = new[] { "refs" } }), Ctx(), CancellationToken.None);
            Assert.True(detail.GetProperty("ok").GetBoolean(), detail.ToString());
            return detail.GetProperty("data").GetProperty("refs").EnumerateArray().ToList();
        }
        void AssertTyped(List<JsonElement> current)
        {
            var resolved = Assert.Single(current, x => x.GetProperty("path").GetString() == meta.BlobRef);
            Assert.Equal("attachment", resolved.GetProperty("kind").GetString());
            Assert.Equal(bytes.Length, resolved.GetProperty("bytes").GetInt64());
            Assert.Equal(meta.Sha256, resolved.GetProperty("sha256").GetString());
            foreach (var plain in new[] { "artifact:report.md", "report.md", "tasks/" + taskId + "/report.md" })
            {
                var item = Assert.Single(current, x => x.GetProperty("path").GetString() == plain);
                Assert.Equal("ref", item.GetProperty("kind").GetString());
                Assert.Equal(JsonValueKind.Null, item.GetProperty("bytes").ValueKind);
                Assert.Equal(JsonValueKind.Null, item.GetProperty("sha256").ValueKind);
            }
            foreach (var rejected in new[] { stale, foreignTeam, forgedV2 })
            {
                var item = Assert.Single(current, x => x.GetProperty("path").GetString() == rejected);
                Assert.Equal("unresolved_attachment", item.GetProperty("kind").GetString());
                Assert.Equal(JsonValueKind.Null, item.GetProperty("bytes").ValueKind);
                Assert.Equal(JsonValueKind.Null, item.GetProperty("sha256").ValueKind);
            }
        }
        AssertTyped(await DetailRefsAsync());
        var actor = DiscussionActor.Session("sess-dev");
        var taggedOnce = await attachment.UpdateTagsAsync(actor, new AttachmentTagsPatch { ExpectedVersion = meta.Version, Tags = new(), CommandId = "p5-tags-1" });
        Assert.True(taggedOnce.Ok);
        Assert.Equal(2, taggedOnce.Meta.Version);
        Assert.Equal(meta.BlobRef, taggedOnce.Meta.BlobRef);
        Assert.Equal(meta.Sha256, taggedOnce.Meta.Sha256);
        Assert.Equal(meta.Size, taggedOnce.Meta.Size);
        Assert.Equal("ready", taggedOnce.Meta.Status);
        AssertTyped(await DetailRefsAsync());
        var taggedTwice = await attachment.UpdateTagsAsync(actor, new AttachmentTagsPatch { ExpectedVersion = taggedOnce.Meta.Version, Tags = new(), CommandId = "p5-tags-2" });
        Assert.True(taggedTwice.Ok);
        Assert.Equal(3, taggedTwice.Meta.Version);
        Assert.Equal(meta.BlobRef, taggedTwice.Meta.BlobRef);
        Assert.Equal(meta.Sha256, taggedTwice.Meta.Sha256);
        Assert.Equal(meta.Size, taggedTwice.Meta.Size);
        Assert.Equal("ready", taggedTwice.Meta.Status);
        AssertTyped(await DetailRefsAsync());
        var afterTags = await attachment.GetAsync(actor);
        Assert.Equal(3, afterTags.Version);
        Assert.Equal(meta.BlobRef, afterTags.BlobRef);
        var descriptor = await attachment.GetContentDescriptorAsync(actor);
        Assert.Equal(meta.BlobRef, descriptor.BlobRef);
        Assert.Equal(3, descriptor.Version);
        var fallbackState = new AttachmentState { AttachmentId = meta.AttachmentId, TaskId = taskId, Status = afterTags.Status, Version = afterTags.Version, Sha256 = afterTags.Sha256, Size = afterTags.Size, Mime = afterTags.Mime, OriginalName = afterTags.Name, L1Id = descriptor.L1Id, RelativePath = descriptor.RelativePath, BlobRef = afterTags.BlobRef };
        var fallbackPlan = AttachmentExportPackager.PlanFromStates(teamId, new[] { fallbackState });
        var plannedFallback = Assert.Single(fallbackPlan);
        Assert.Equal(meta.BlobRef, plannedFallback.LogicalRef);
        Assert.Equal(1, plannedFallback.Version);
        var versionedState = new AttachmentState { AttachmentId = meta.AttachmentId, TaskId = taskId, Status = afterTags.Status, Version = afterTags.Version, Sha256 = afterTags.Sha256, Size = afterTags.Size, Mime = afterTags.Mime, OriginalName = afterTags.Name, L1Id = descriptor.L1Id, RelativePath = descriptor.RelativePath, BlobRef = afterTags.BlobRef, Versions = new() { new AttachmentVersionRecord { Version = 1, Status = "ready", Sha256 = afterTags.Sha256, Size = afterTags.Size, OriginalName = afterTags.Name, RelativePath = descriptor.RelativePath, BlobRef = afterTags.BlobRef } } };
        var versionedPlan = AttachmentExportPackager.PlanFromStates(teamId, new[] { versionedState });
        var plannedVersioned = Assert.Single(versionedPlan);
        Assert.Equal(meta.BlobRef, plannedVersioned.LogicalRef);
        Assert.Equal(1, plannedVersioned.Version);
        var temp = TempDir("tagged-host-export");
        var contentRoot = Path.Combine(temp, "content");
        Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(contentRoot, plannedFallback.RelativePath))!);
        await File.WriteAllBytesAsync(Path.Combine(contentRoot, plannedFallback.RelativePath), bytes);
        var output = Path.Combine(temp, "pack");
        var exported = await AttachmentExportPackager.ExportAsync(teamId, contentRoot, output, fallbackPlan, true, 1);
        Assert.Equal(teamId, exported.TeamId);
        var exportedEntry = Assert.Single(exported.Attachments);
        Assert.Equal(meta.BlobRef, exportedEntry.LogicalRef);
        Assert.Equal(1, exportedEntry.Version);
        var verified = await AttachmentExportPackager.VerifyAsync(output);
        Assert.True(verified.Ok, string.Join(",", verified.Errors));
        Directory.Delete(temp, true);
    }
}
