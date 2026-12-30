using System.Globalization;

namespace DshMossTeam.Audit;

public static class FindingSemanticIdentity
{
    public const string LegacyVersion = "legacy-v1";
    public const string SemanticVersion = "finding-identity-v2";
    public const string FixedBucketVersion = "semantic-window-fixed-bucket-v1";
    public const string LogicalWindowVersion = "semantic-window-logical-v1";

    public static string ComputeV2(AuditFinding finding, string ruleSourceHash)
    {
        ArgumentNullException.ThrowIfNull(finding);
        if (string.IsNullOrWhiteSpace(ruleSourceHash)) throw new ArgumentException("rule source hash required", nameof(ruleSourceHash));
        var evidence = string.Join(",", finding.EvidenceRefs.Select(id => id.Length.ToString(CultureInfo.InvariantCulture) + ":" + id));
        var material = string.Join("|",
            SemanticVersion,
            finding.RuleId,
            finding.RuleVersion,
            finding.RuleSchemaVersion,
            ruleSourceHash,
            finding.PolicyRevision ?? "",
            finding.GroupKey ?? "",
            finding.Verdict,
            finding.Effect ?? "",
            finding.Status,
            finding.TemplateId ?? "",
            finding.Window?.DurationMs?.ToString(CultureInfo.InvariantCulture) ?? "",
            evidence);
        return "finding-v2-" + AuditJson.Sha256Hex(material);
    }

    public static string FixedBucket(AuditFinding finding, long eventTimeMs)
    {
        ArgumentNullException.ThrowIfNull(finding);
        var duration = finding.Window?.DurationMs ?? throw new ArgumentException("window duration required", nameof(finding));
        if (duration <= 0) throw new ArgumentOutOfRangeException(nameof(finding), "window duration must be positive");
        var bucket = Math.DivRem(eventTimeMs, duration, out var remainder);
        if (remainder < 0) bucket--;
        var groupHash = AuditJson.Sha256Hex(finding.GroupKey ?? "")[..24];
        return string.Join("|", FixedBucketVersion, finding.RuleId, finding.RuleVersion, groupHash, duration.ToString(CultureInfo.InvariantCulture), bucket.ToString(CultureInfo.InvariantCulture));
    }

    public static string LogicalWindow(AuditFinding finding, long windowOrdinal)
    {
        ArgumentNullException.ThrowIfNull(finding);
        if (windowOrdinal < 0) throw new ArgumentOutOfRangeException(nameof(windowOrdinal));
        var duration = finding.Window?.DurationMs ?? throw new ArgumentException("window duration required", nameof(finding));
        if (duration <= 0) throw new ArgumentOutOfRangeException(nameof(finding), "window duration must be positive");
        var groupHash = AuditJson.Sha256Hex(finding.GroupKey ?? "")[..24];
        return string.Join("|", LogicalWindowVersion, finding.RuleId, finding.RuleVersion, groupHash, duration.ToString(CultureInfo.InvariantCulture), windowOrdinal.ToString(CultureInfo.InvariantCulture));
    }
}
