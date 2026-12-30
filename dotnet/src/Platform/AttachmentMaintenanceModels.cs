using Orleans;

namespace DshMossTeam.Platform;

[GenerateSerializer]
public sealed class AttachmentMigrationApplyRequest
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public string AttachmentId { get; set; } = "";
    [Id(2)] public int ExpectedVersion { get; set; }
    [Id(3)] public string ExpectedSha256 { get; set; } = "";
    [Id(4)] public long ExpectedSize { get; set; }
    [Id(5)] public string ExpectedBlobRef { get; set; } = "";
    [Id(6)] public string TargetRelativePath { get; set; } = "";
    [Id(7)] public string L1Id { get; set; } = "";
    [Id(8)] public string ContentRootRelative { get; set; } = "";
    [Id(9)] public string OriginalName { get; set; } = "";
    [Id(10)] public string SanitizedName { get; set; } = "";
    [Id(11)] public long OriginalCreatedAtMs { get; set; }
    [Id(12)] public string OriginalCreatedBy { get; set; } = "";
    [Id(13)] public long AppliedAtMs { get; set; }
    [Id(14)] public bool QuotaAccounted { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentMigrationApplyResult
{
    [Id(0)] public string Status { get; set; } = "";
    [Id(1)] public int Version { get; set; }
    [Id(2)] public string RelativePath { get; set; } = "";
    [Id(3)] public long MigratedAtMs { get; set; }
    [Id(4)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentMaintenanceStatusRequest
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public string AttachmentId { get; set; } = "";
    [Id(2)] public int ExpectedVersion { get; set; }
    [Id(3)] public string ExpectedSha256 { get; set; } = "";
    [Id(4)] public long ExpectedSize { get; set; }
    [Id(5)] public string ExpectedRelativePath { get; set; } = "";
    [Id(6)] public string ExpectedBlobRef { get; set; } = "";
    [Id(7)] public string NewStatus { get; set; } = "";
    [Id(8)] public string Reason { get; set; } = "";
    [Id(9)] public long AppliedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentMaintenanceStatusResult
{
    [Id(0)] public bool Applied { get; set; }
    [Id(1)] public bool Unchanged { get; set; }
    [Id(2)] public string Status { get; set; } = "";
    [Id(3)] public int Version { get; set; }
    [Id(4)] public string QuarantineReason { get; set; } = "";
}

public static class AttachmentMaintenanceStatuses
{
    public const string RecoveryNeeded = "recovery_needed";
    public const string Quarantined = "quarantined";
}

public static class AttachmentMaintenancePaths
{
    public static string ValidateRunId(string? runId)
    {
        var value = runId ?? "";
        if (value.Length == 0 || value.Length > 64 || value is "." or ".." || value.EndsWith('.')) throw AttachmentErrors.Fail("invalid_attachment", 400, "maintenance runId is invalid");
        foreach (var ch in value)
        {
            if (ch < 0x20 || ch == 0x7f || ch is '/' or '\\' or ':' or '<' or '>' or '"' or '|' or '?' or '*' or ' ') throw AttachmentErrors.Fail("invalid_attachment", 400, "maintenance runId contains unsafe characters");
        }
        return value;
    }
}

public static class AttachmentReconcileIssueKinds
{
    public const string Missing = "missing";
    public const string Orphan = "orphan";
    public const string TempStale = "temp_stale";
    public const string SizeMismatch = "size_mismatch";
    public const string HashMismatch = "hash_mismatch";
    public const string UnexpectedReparse = "unexpected_reparse";
    public const string PathEscape = "path_escape";
    public const string MetadataCorrupt = "metadata_corrupt";
}

public static class AttachmentMigrationReasons
{
    public const string UnknownTask = "unknown_task";
    public const string TaskRemoved = "task_removed";
    public const string BoardCycleOrInvalidL1 = "board_cycle_or_invalid_l1";
    public const string InvalidTaskOrL1Id = "invalid_task_or_l1_id";
    public const string InvalidAttachmentId = "invalid_attachment_id";
    public const string MalformedBlobRef = "malformed_blob_ref";
    public const string MissingLegacyBlob = "missing_legacy_blob";
    public const string LegacyIntegrityMismatch = "legacy_integrity_mismatch";
    public const string LegacyPathUnsafe = "legacy_path_unsafe";
    public const string Oversized = "oversized";
    public const string TargetConflict = "target_conflict";
    public const string MetadataInvalid = "metadata_invalid";
    public const string MetadataCorrupt = "metadata_corrupt";
    public const string BoardUnavailable = "board_unavailable";
}
