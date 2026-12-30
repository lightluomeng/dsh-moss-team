using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;
using System.Text.Json;
using Orleans;

namespace DshMossTeam.Platform;

public static class AttachmentKeys
{
    public static string ValidateAttachmentId(string? attachmentId)
    {
        var value = attachmentId ?? "";
        if (value.Length == 0 || value.Length > 64) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachmentId must be 1..64 safe characters");
        if (!((value[0] >= 'a' && value[0] <= 'z') || char.IsAsciiDigit(value[0]))) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachmentId must start with a lowercase ASCII letter or digit");
        foreach (var ch in value)
        {
            if ((ch >= 'a' && ch <= 'z') || char.IsAsciiDigit(ch) || ch == '_' || ch == '-') continue;
            throw AttachmentErrors.Fail("invalid_attachment", 400, "attachmentId contains unsafe characters");
        }
        return value;
    }

    public static string AttachmentKey(string teamId, string attachmentId) => $"{TeamKeys.TeamKey(teamId)}/attachment/{ValidateAttachmentId(attachmentId)}";
    public static string TagKey(string teamId) => $"{TeamKeys.TeamKey(teamId)}/attachment-tags";

    public static (string TeamId, string AttachmentId) ParseAttachmentKey(string key)
    {
        var marker = "/attachment/";
        var idx = (key ?? "").IndexOf(marker, StringComparison.Ordinal);
        var prefixParts = idx < 0 ? Array.Empty<string>() : key.Substring(0, idx).Split('/');
        if (prefixParts.Length != 2 || prefixParts[1].Length == 0 || (prefixParts[0] != "team" && prefixParts[0] != "session")) throw AttachmentErrors.Fail("invalid_attachment", 400, "invalid attachment key");
        var teamId = prefixParts[1];
        var attachmentId = ValidateAttachmentId(key.Substring(idx + marker.Length));
        if (!string.Equals(key, AttachmentKey(teamId, attachmentId), StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "invalid attachment key");
        return (teamId, attachmentId);
    }
}

public sealed class AttachmentException : Exception
{
    public string Code { get; }
    public int Http { get; }
    public List<string> OffendingTags { get; }
    public bool Retryable { get; }
    public Dictionary<string, string> Details { get; }
    public AttachmentException(string code, int http, string message, List<string>? offendingTags = null, bool retryable = false, Dictionary<string, string>? details = null) : base(message)
    {
        Code = code;
        Http = http;
        OffendingTags = offendingTags ?? new List<string>();
        Retryable = retryable;
        Details = details ?? new Dictionary<string, string>();
    }
}

public static class AttachmentErrors
{
    private const string Prefix = "attachment_command:";
    public static InvalidOperationException Fail(string code, int http, string message, List<string>? offendingTags = null, bool retryable = false, Dictionary<string, string>? details = null)
    {
        var payload = JsonSerializer.Serialize(new { code, http, message, offendingTags = offendingTags ?? new List<string>(), retryable, details = details ?? new Dictionary<string, string>() });
        return new InvalidOperationException(Prefix + Convert.ToBase64String(Encoding.UTF8.GetBytes(payload)));
    }

    public static AttachmentException? Find(Exception? exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is AttachmentException attachment) return attachment;
            var message = current.Message;
            if (string.IsNullOrEmpty(message) || !message.StartsWith(Prefix, StringComparison.Ordinal)) continue;
            try
            {
                using var doc = JsonDocument.Parse(Encoding.UTF8.GetString(Convert.FromBase64String(message.Substring(Prefix.Length))));
                var root = doc.RootElement;
                var offending = root.TryGetProperty("offendingTags", out var arr) && arr.ValueKind == JsonValueKind.Array ? arr.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.String).Select(e => e.GetString()!).ToList() : new List<string>();
                var details = root.TryGetProperty("details", out var det) && det.ValueKind == JsonValueKind.Object ? det.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.ToString()) : new Dictionary<string, string>();
                return new AttachmentException(root.GetProperty("code").GetString() ?? "", root.GetProperty("http").GetInt32(), root.GetProperty("message").GetString() ?? "", offending, root.TryGetProperty("retryable", out var r) && r.GetBoolean(), details);
            }
            catch { }
        }
        return null;
    }
}

public static class AttachmentRules
{
    public const int MaxTags = 8;
    public const int MaxLabelCodePoints = 32;
    public const int MaxTagIdLength = 64;
    public const int MaxNameLength = 255;
    public const int MaxMimeLength = 128;
    public const int MaxBase64Chars = 24 * 1024 * 1024;
    public const int MaxProcessedCommands = 64;
    public const int MaxTagEntries = 500;
    public const int MaxOutboxEvents = OutboxRules.DefaultMaxEvents;
    public const int MaxOutboxBytes = OutboxRules.DefaultMaxBytes;
    public const string BlobRefPrefix = "blob:attachments/";
    public const long MaxContentShimBytes = 8 * 1024 * 1024;
}

[GenerateSerializer]
public sealed class AttachmentTagRefState
{
    [Id(0)] public string TagId { get; set; } = "";
    [Id(1)] public string Label { get; set; } = "";
}

[GenerateSerializer]
public sealed class AttachmentTagRef
{
    [Id(0)] public string TagId { get; set; } = "";
    [Id(1)] public string Label { get; set; } = "";
}

[GenerateSerializer]
public sealed class AttachmentMeta
{
    [Id(0)] public string AttachmentId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public string Name { get; set; } = "";
    [Id(3)] public string Mime { get; set; } = "";
    [Id(4)] public long Size { get; set; }
    [Id(5)] public int Version { get; set; }
    [Id(6)] public string Sha256 { get; set; } = "";
    [Id(7)] public List<AttachmentTagRef> Tags { get; set; } = new();
    [Id(8)] public string Status { get; set; } = "uploading";
    [Id(9)] public string CreatedAt { get; set; } = "";
    [Id(10)] public string UpdatedAt { get; set; } = "";
    [Id(11)] public string BlobRef { get; set; } = "";
}

[GenerateSerializer]
public sealed class AttachmentWriteRequest
{
    [Id(0)] public string Operation { get; set; } = "";
    [Id(1)] public string? AttachmentId { get; set; }
    [Id(2)] public int? ExpectedVersion { get; set; }
    [Id(3)] public string? CommandId { get; set; }
    [Id(4)] public string TaskId { get; set; } = "";
    [Id(5)] public string Name { get; set; } = "";
    [Id(6)] public string Mime { get; set; } = "";
    [Id(7)] public long Size { get; set; }
    [Id(8)] public string? Sha256 { get; set; }
    [Id(9)] public string? ContentBase64 { get; set; }
    [Id(10)] public List<string>? Tags { get; set; }
    [Id(11)] public bool AllowNewTags { get; set; } = true;
}

[GenerateSerializer]
public sealed class AttachmentWriteReceipt
{
    [Id(0)] public bool Ok { get; set; } = true;
    [Id(1)] public AttachmentMeta Meta { get; set; } = new();
    [Id(2)] public bool Replayed { get; set; }
    [Id(3)] public bool Unchanged { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentTagsPatch
{
    [Id(0)] public int ExpectedVersion { get; set; }
    [Id(1)] public List<string> Tags { get; set; } = new();
    [Id(2)] public string? CommandId { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentDeleteRequest
{
    [Id(0)] public int? ExpectedVersion { get; set; }
    [Id(1)] public string? CommandId { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentDeleteResult
{
    [Id(0)] public bool Ok { get; set; } = true;
    [Id(1)] public string AttachmentId { get; set; } = "";
    [Id(2)] public string Status { get; set; } = "deleted";
    [Id(3)] public int Version { get; set; }
    [Id(4)] public bool Replayed { get; set; }
    [Id(5)] public bool Unchanged { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentGcResult
{
    [Id(0)] public bool DryRun { get; set; }
    [Id(1)] public List<string> DeletedRefs { get; set; } = new();
    [Id(2)] public List<string> KeptRefs { get; set; } = new();
    [Id(3)] public List<string> PendingRefs { get; set; } = new();
    [Id(4)] public List<string> QuarantinedRefs { get; set; } = new();
    [Id(5)] public string RunId { get; set; } = "";
    [Id(6)] public long NowMs { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentContent
{
    [Id(0)] public AttachmentMeta Meta { get; set; } = new();
    [Id(1)] public string Base64 { get; set; } = "";
}

[GenerateSerializer]
public sealed class AttachmentContentDescriptor
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public string AttachmentId { get; set; } = "";
    [Id(2)] public string TaskId { get; set; } = "";
    [Id(3)] public int Version { get; set; }
    [Id(4)] public long Size { get; set; }
    [Id(5)] public string Sha256 { get; set; } = "";
    [Id(6)] public string Mime { get; set; } = "";
    [Id(7)] public string Status { get; set; } = "";
    [Id(8)] public string BlobRef { get; set; } = "";
    [Id(9)] public string RelativePath { get; set; } = "";
    [Id(10)] public string ContentRootRelative { get; set; } = "";
    [Id(11)] public string L1Id { get; set; } = "";
    [Id(12)] public string Name { get; set; } = "";
    [Id(13)] public long MigratedAtMs { get; set; }
    [Id(14)] public int MigratedVersion { get; set; }
    [Id(15)] public string MigratedSha256 { get; set; } = "";
    [Id(16)] public string MigratedBlobRef { get; set; } = "";
}

[GenerateSerializer]
public sealed class AttachmentProcessedCommandState
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string Fingerprint { get; set; } = "";
    [Id(2)] public string Kind { get; set; } = "";
    [Id(3)] public AttachmentMeta Meta { get; set; } = new();
    [Id(4)] public string Status { get; set; } = "";
    [Id(5)] public int Version { get; set; }
    [Id(6)] public bool Unchanged { get; set; }
    [Id(7)] public long StoredAtMs { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentVersionRecord
{
    [Id(0)] public int Version { get; set; }
    [Id(1)] public string RelativePath { get; set; } = "";
    [Id(2)] public long Size { get; set; }
    [Id(3)] public string Sha256 { get; set; } = "";
    [Id(4)] public string OriginalName { get; set; } = "";
    [Id(5)] public string SanitizedName { get; set; } = "";
    [Id(6)] public long CreatedAtMs { get; set; }
    [Id(7)] public string CreatedBy { get; set; } = "";
    [Id(8)] public string Status { get; set; } = "ready";
    [Id(9)] public long RetiredAtMs { get; set; }
    [Id(10)] public string BlobRef { get; set; } = "";
    [Id(11)] public long GcPendingSinceMs { get; set; }
    [Id(12)] public long GcGraceUntilMs { get; set; }
    [Id(13)] public long QuarantinedAtMs { get; set; }
    [Id(14)] public string QuarantineRelativePath { get; set; } = "";
    [Id(15)] public string GcRunId { get; set; } = "";
    [Id(16)] public bool QuotaAccounted { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentPendingUpload
{
    [Id(0)] public int Version { get; set; }
    [Id(1)] public string RelativePath { get; set; } = "";
    [Id(2)] public long Size { get; set; }
    [Id(3)] public string Sha256 { get; set; } = "";
    [Id(4)] public string OriginalName { get; set; } = "";
    [Id(5)] public string SanitizedName { get; set; } = "";
    [Id(6)] public long CreatedAtMs { get; set; }
    [Id(7)] public string CreatedBy { get; set; } = "";
    [Id(8)] public string UploadNonce { get; set; } = "";
}

[GenerateSerializer]
public sealed class AttachmentState
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public string AttachmentId { get; set; } = "";
    [Id(2)] public string TaskId { get; set; } = "";
    [Id(3)] public string Name { get; set; } = "";
    [Id(4)] public string Mime { get; set; } = "";
    [Id(5)] public long Size { get; set; }
    [Id(6)] public string Sha256 { get; set; } = "";
    [Id(7)] public int Version { get; set; }
    [Id(8)] public string Status { get; set; } = "uploading";
    [Id(9)] public string BlobRef { get; set; } = "";
    [Id(10)] public long CreatedAtMs { get; set; }
    [Id(11)] public long UpdatedAtMs { get; set; }
    [Id(12)] public string UploadedBySessionId { get; set; } = "";
    [Id(13)] public List<AttachmentTagRefState> Tags { get; set; } = new();
    [Id(14)] public List<AttachmentProcessedCommandState> ProcessedCommands { get; set; } = new();
    [Id(15)] public List<OutboxEnvelope> Outbox { get; set; } = new();
    [Id(16)] public ulong NextLocalSeq { get; set; } = 1;
    [Id(17)] public ulong OutboxGeneration { get; set; }
    [Id(18)] public int OutboxBytes { get; set; }
    [Id(19)] public ulong LastAckedBatchGeneration { get; set; }
    [Id(20)] public List<AckedOutboxBatch> RecentAckedBatches { get; set; } = new();
    [Id(21)] public int OutboxMaxEvents { get; set; } = AttachmentRules.MaxOutboxEvents;
    [Id(22)] public int OutboxMaxBytes { get; set; } = AttachmentRules.MaxOutboxBytes;
    [Id(23)] public string L1Id { get; set; } = "";
    [Id(24)] public string RelativePath { get; set; } = "";
    [Id(25)] public string OriginalName { get; set; } = "";
    [Id(26)] public string SanitizedName { get; set; } = "";
    [Id(27)] public string CreatedBy { get; set; } = "";
    [Id(28)] public List<AttachmentVersionRecord> Versions { get; set; } = new();
    [Id(29)] public long QuotaReservationBytes { get; set; }
    [Id(30)] public string ContentRootRelative { get; set; } = "";
    [Id(31)] public AttachmentPendingUpload? PendingUpload { get; set; }
    [Id(32)] public string QuarantineReason { get; set; } = "";
    [Id(33)] public long MigratedAtMs { get; set; }
    [Id(34)] public int MigratedVersion { get; set; }
    [Id(35)] public string MigratedSha256 { get; set; } = "";
    [Id(36)] public string MigratedBlobRef { get; set; } = "";
}

[GenerateSerializer]
public sealed class AttachmentTagEntryState
{
    [Id(0)] public string TagId { get; set; } = "";
    [Id(1)] public string Label { get; set; } = "";
    [Id(2)] public string NormalizedKey { get; set; } = "";
    [Id(3)] public List<string> Aliases { get; set; } = new();
    [Id(4)] public int UsageCount { get; set; }
    [Id(5)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentTagState
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public int Version { get; set; }
    [Id(2)] public List<AttachmentTagEntryState> Tags { get; set; } = new();
}

[GenerateSerializer]
public sealed class AttachmentTagResolveRequest
{
    [Id(0)] public List<string> RawTags { get; set; } = new();
    [Id(1)] public bool AllowNewTags { get; set; } = true;
    [Id(2)] public string? CommandId { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentTagResolveResult
{
    [Id(0)] public bool Ok { get; set; } = true;
    [Id(1)] public List<AttachmentTagRef> Tags { get; set; } = new();
    [Id(2)] public List<string> OffendingTags { get; set; } = new();
    [Id(3)] public List<string> CreatedTagIds { get; set; } = new();
    [Id(4)] public int Version { get; set; }
}

[GenerateSerializer]
public sealed class AttachmentUsageAdjustment
{
    [Id(0)] public List<string> AddedTagIds { get; set; } = new();
    [Id(1)] public List<string> RemovedTagIds { get; set; } = new();
}

[GenerateSerializer]
public sealed class AttachmentTagSuggestionResult
{
    [Id(0)] public List<AttachmentTagRef> Items { get; set; } = new();
    [Id(1)] public int Version { get; set; }
}

[GenerateSerializer]
public sealed class LegacyTagInventory
{
    [Id(0)] public bool Found { get; set; }
    [Id(1)] public string SourcePath { get; set; } = "";
    [Id(2)] public List<string> RawTags { get; set; } = new();
    [Id(3)] public bool ReadOnly { get; set; } = true;
    [Id(4)] public bool Imported { get; set; }
}

public static class AttachmentTagNormalizer
{
    public static string NormalizeLabel(string? raw)
    {
        if (raw is null) return "";
        var form = raw.Normalize(NormalizationForm.FormC);
        var builder = new StringBuilder();
        var inSpace = true;
        foreach (var ch in form)
        {
            if (char.IsWhiteSpace(ch)) { inSpace = true; continue; }
            if (ch < 0x20 || ch == 0x7f) continue;
            if (inSpace && builder.Length > 0) builder.Append(' ');
            builder.Append(ch);
            inSpace = false;
        }
        return builder.ToString();
    }

    public static string KeyOf(string normalizedLabel) => normalizedLabel.Normalize(NormalizationForm.FormC).ToUpperInvariant().ToLowerInvariant();
    public static int CpLen(string text) => text.EnumerateRunes().Count();
    public static string Sha256Hex(string text) => Convert.ToHexString(SHA256.HashData(new UTF8Encoding(false).GetBytes(text))).ToLowerInvariant();
    public static string NewTagId(string normalizedKey) => "tag-" + Sha256Hex(normalizedKey).Substring(0, 12);
    public static string ToIso(long ms) => DateTimeOffset.FromUnixTimeMilliseconds(ms).ToString("O", CultureInfo.InvariantCulture);

    public static (List<string> Labels, List<string> Offending) ValidateRawTags(IReadOnlyList<string>? raw)
    {
        var labels = new List<string>();
        var offending = new List<string>();
        var inputs = raw ?? new List<string>();
        if (inputs.Count > AttachmentRules.MaxTags)
        {
            offending.AddRange(inputs.Select(x => (x ?? "").Trim()).Take(AttachmentRules.MaxTags + 1));
            return (labels, offending);
        }
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in inputs)
        {
            var label = NormalizeLabel(item);
            if (label.Length == 0 || CpLen(label) > AttachmentRules.MaxLabelCodePoints)
            {
                offending.Add((item ?? "").Trim());
                continue;
            }
            var key = KeyOf(label);
            if (!seen.Add(key)) continue;
            labels.Add(label);
        }
        return (labels, offending.Distinct(StringComparer.Ordinal).ToList());
    }
}
