using System.Text.Json;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public sealed class FindingSemanticIdentityTests
{
    private static AuditFinding Finding(string ruleVersion = "1.0.0", string group = "g", string verdict = "hit") => new()
    {
        FindingId = "finding-legacy-instance",
        RuleId = "tool-failure-window",
        RuleVersion = ruleVersion,
        RuleSchemaVersion = "1.0.0",
        PolicyRevision = "policy-7",
        GroupKey = group,
        Verdict = verdict,
        Effect = "warn",
        Status = "open",
        TemplateId = "tpl",
        CreatedAtMs = 1000,
        Window = new FindingWindow { FromMs = 0, ToMs = 900000, DurationMs = 900000 },
        EvidenceRefs = new List<string> { "fact-a", "fact-b", "fact-c" },
        Subject = JsonSerializer.SerializeToElement(new { eventId = "evt-1", snapshotRevision = "hook:hot-label" }),
    };

    [Fact]
    public void V2_identity_ignores_instance_fields_and_preserves_legacy_id()
    {
        var original = Finding();
        var first = FindingSemanticIdentity.ComputeV2(original, "source-sha-a");
        var equivalent = original with
        {
            FindingId = "finding-other-instance",
            CreatedAtMs = 9999,
            OccurredAtMs = 7777,
            Subject = JsonSerializer.SerializeToElement(new { eventId = "evt-2", snapshotRevision = "hook:team-a:99" }),
            Window = new FindingWindow { FromMs = 555555, ToMs = 1455555, DurationMs = 900000 },
        };
        Assert.Equal(first, FindingSemanticIdentity.ComputeV2(equivalent, "source-sha-a"));
        Assert.Equal("finding-legacy-instance", original.FindingId);
        Assert.StartsWith("finding-v2-", first);
    }

    [Fact]
    public void V2_identity_changes_with_semantic_definition_or_evidence()
    {
        var baseline = Finding();
        var hash = FindingSemanticIdentity.ComputeV2(baseline, "source-sha-a");
        Assert.NotEqual(hash, FindingSemanticIdentity.ComputeV2(baseline, "source-sha-b"));
        Assert.NotEqual(hash, FindingSemanticIdentity.ComputeV2(Finding(ruleVersion: "1.0.1"), "source-sha-a"));
        Assert.NotEqual(hash, FindingSemanticIdentity.ComputeV2(Finding(group: "other"), "source-sha-a"));
        Assert.NotEqual(hash, FindingSemanticIdentity.ComputeV2(Finding(verdict: "miss"), "source-sha-a"));
        Assert.NotEqual(hash, FindingSemanticIdentity.ComputeV2(baseline with { EvidenceRefs = new List<string> { "fact-b", "fact-a", "fact-c" } }, "source-sha-a"));
        Assert.NotEqual(hash, FindingSemanticIdentity.ComputeV2(baseline with { PolicyRevision = "policy-8" }, "source-sha-a"));
    }

    [Fact]
    public void Fixed_semantic_bucket_ignores_within_bucket_clock_and_isolates_group_rule_and_window()
    {
        var finding = Finding();
        var bucket0 = FindingSemanticIdentity.FixedBucket(finding, 1800001);
        Assert.Equal(bucket0, FindingSemanticIdentity.FixedBucket(finding, 2699999));
        Assert.NotEqual(bucket0, FindingSemanticIdentity.FixedBucket(finding, 2700000));
        Assert.NotEqual(bucket0, FindingSemanticIdentity.FixedBucket(Finding(group: "other"), 1800000));
        Assert.NotEqual(bucket0, FindingSemanticIdentity.FixedBucket(Finding(ruleVersion: "1.0.1"), 1800000));
        Assert.StartsWith("semantic-window-fixed-bucket-v1|", bucket0);
    }

    [Fact]
    public void Logical_window_key_is_stable_and_monotonic_by_ordinal_not_wall_clock()
    {
        var finding = Finding();
        var first = FindingSemanticIdentity.LogicalWindow(finding, 7);
        Assert.Equal(first, FindingSemanticIdentity.LogicalWindow(finding with { CreatedAtMs = 999999, Window = new FindingWindow { FromMs = 42, ToMs = 900042, DurationMs = 900000 } }, 7));
        Assert.NotEqual(first, FindingSemanticIdentity.LogicalWindow(finding, 8));
        Assert.NotEqual(first, FindingSemanticIdentity.LogicalWindow(Finding(ruleVersion: "1.0.1"), 7));
        Assert.StartsWith("semantic-window-logical-v1|", first);
    }
}
