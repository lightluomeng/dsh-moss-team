using System.Text.Json;
using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public class FactAndRegistryTests
{
    [Fact]
    public void FieldRegistry_exposes_typed_units_enums_and_unknown_fields_are_absent()
    {
        Assert.True(FieldRegistry.TryGet(nameof(ToolCallFact), "outcome", out var outcome));
        Assert.Equal(FieldType.Enum, outcome.Type);
        Assert.Contains("deny", outcome.EnumValues!);
        Assert.True(FieldRegistry.TryGet(nameof(TurnFact), "durationMs", out var duration));
        Assert.Equal(FieldUnit.DurationMs, duration.Unit);
        Assert.True(FieldRegistry.TryGet(nameof(TurnFact), "usage.inputTokens", out var tokens));
        Assert.Equal(FieldType.Int64, tokens.Type);
        Assert.True(FieldRegistry.TryGet(nameof(DecisionRecord), "contextFlags.coop", out var coop));
        Assert.Equal(FieldType.Bool, coop.Type);
        Assert.True(FieldRegistry.TryGet(nameof(ToolCallFact), "paramFacts", out var paramsField));
        Assert.True(paramsField.IsCollection);
        Assert.False(FieldRegistry.TryGet(nameof(ToolCallFact), "rawArgs", out _));
        Assert.False(FieldRegistry.TryGet(nameof(ToolCallFact), "payload.__proto__.x", out _));
        Assert.Contains(nameof(AuthorityContextFact), FieldRegistry.FactTypes);
    }

    [Fact]
    public void Schema_version_required_fields_enums_units_and_nullability_are_validated()
    {
        Assert.True(FieldRegistry.ValidateFact(Fx.Turn()).Valid);
        Assert.True(FieldRegistry.ValidateFact(Fx.Tool()).Valid);
        Assert.True(FieldRegistry.ValidateFact(Fx.Authority()).Valid);
        Assert.True(FieldRegistry.ValidateFact(Fx.Decision()).Valid);

        var missingPreset = new SessionFact { FactId = "s", SessionId = "s1", ActorKind = "teamSession" };
        var e1 = FieldRegistry.ValidateFact(missingPreset);
        Assert.False(e1.Valid);
        Assert.Contains(e1.Errors, e => e.Code == "missing-required" && e.Pointer == "/preset");

        var badVersion = Fx.Turn() with { SchemaVersion = "2.0.0" };
        Assert.Contains(FieldRegistry.ValidateFact(badVersion).Errors, e => e.Code == "schema-version" && e.Pointer == "/schemaVersion");

        var badCategory = Fx.Tool() with { ToolCategory = "made-up" };
        Assert.Contains(FieldRegistry.ValidateFact(badCategory).Errors, e => e.Code == "invalid-enum" && e.Pointer == "/toolCategory");

        var badAttempts = Fx.Tool() with { Attempts = 0 };
        Assert.Contains(FieldRegistry.ValidateFact(badAttempts).Errors, e => e.Code == "invalid-unit" && e.Pointer == "/attempts");

        var negativeDuration = Fx.Tool() with { DurationMs = -1 };
        Assert.Contains(FieldRegistry.ValidateFact(negativeDuration).Errors, e => e.Code == "invalid-unit");

        var badSourceKind = Fx.Turn() with { SourceKind = "guess" };
        Assert.Contains(FieldRegistry.ValidateFact(badSourceKind).Errors, e => e.Code == "invalid-enum" && e.Pointer == "/sourceKind");

        var badFinding = Fx.Finding(severity: "bogus");
        Assert.False(FieldRegistry.ValidateFinding(badFinding).Valid);
        var tooManyEvidence = Fx.Finding(evidenceRefs: Enumerable.Range(0, 65).Select(i => "e" + i).ToList());
        Assert.Contains(FieldRegistry.ValidateFinding(tooManyEvidence).Errors, e => e.Code == "limit-exceeded" && e.Pointer == "/evidenceRefs");
    }

    [Fact]
    public void Usage_missing_is_null_with_reason_not_zero()
    {
        var usage = new TokenUsage { InputTokens = null, OutputTokens = null, NullReasons = new List<string> { "input:not-reported", "output:not-reported" } };
        var turn = Fx.Turn(usage: usage);
        var snapshot = Fx.Snapshot(turn);
        var ctx = new EvalContext(turn, snapshot.Facts, snapshot.Facts, new EvaluationAuthority(), snapshot, Fx.T0 + 1);
        var value = FactFieldAccessor.Get(turn, "usage.inputTokens", ctx);
        Assert.Equal(RuleValueKind.Null, value.Kind);
        Assert.Equal(2, turn.Usage!.NullReasons.Count);
        Assert.Null(turn.Usage.InputTokens);
        Assert.True(FieldRegistry.ValidateFact(turn).Valid);
    }

    [Fact]
    public void FactsSnapshot_normalizes_dedupes_sorts_and_marks_conflicts_and_gaps()
    {
        var late = Fx.Tool("tool-2", at: Fx.T0 + 2000);
        var early = Fx.Tool("tool-1", at: Fx.T0);
        var dup = early;
        var snapshot = FactsSnapshot.FromFacts("rev", new FactBase[] { late, early, dup }, Fx.Team);
        Assert.Equal(2, snapshot.Facts.Count);
        Assert.Equal(1, snapshot.DuplicateCount);
        Assert.Equal(0, snapshot.ConflictCount);
        Assert.False(snapshot.Incomplete);
        Assert.Equal("tool-1", snapshot.Facts[0].FactId);
        Assert.Equal("tool-2", snapshot.Facts[1].FactId);

        var conflict = Fx.Tool("tool-1", at: Fx.T0) with { Outcome = "error" };
        var conflicted = FactsSnapshot.FromFacts("rev", new FactBase[] { early, conflict }, Fx.Team);
        Assert.Equal(1, conflicted.ConflictCount);
        Assert.True(conflicted.Incomplete);

        var d1 = Fx.Draft("task.created", "draft-1", "evt-1", Fx.T0).ToFact(1, Fx.T0 + 1);
        var d3 = Fx.Draft("task.created", "draft-3", "evt-3", Fx.T0 + 2).ToFact(3, Fx.T0 + 3);
        var gapped = FactsSnapshot.FromFacts("rev", new FactBase[] { d1, d3 }, Fx.Team);
        Assert.True(gapped.Incomplete);
        Assert.Contains(gapped.Gaps, g => g.Kind == "feed-seq-gap" && g.ExpectedSeq == 2);
        Assert.False(typeof(FactBase).IsAssignableFrom(typeof(DomainFactDraft)));
    }

    [Fact]
    public void DomainFactDraft_has_no_feedSeq_and_projects_to_frozen_DomainFact()
    {
        var draft = Fx.Draft("task.created", "draft-1", "evt-1", Fx.T0);
        Assert.True(FieldRegistry.ValidateDraft(draft).Valid);
        var draftJson = AuditJson.Serialize(draft);
        Assert.DoesNotContain("feedSeq", draftJson);
        Assert.Null(draft.CommandId);
        Assert.Throws<ArgumentOutOfRangeException>(() => draft.ToFact(0, Fx.T0 + 1));
        var fact = draft.ToFact(7, Fx.T0 + 100, "1.0.0");
        Assert.Equal(7, fact.FeedSeq);
        Assert.Equal(Fx.T0 + 100, fact.RecordedAtMs);
        Assert.Equal("task.created", fact.EventType);
        Assert.True(FieldRegistry.ValidateFact(fact).Valid);
        Assert.True(FieldRegistry.ValidateFact(fact with { FeedSeq = 0 }).Errors.Any(e => e.Pointer == "/feedSeq"));
        Assert.True(FieldRegistry.ValidateFact(fact with { RecordedAtMs = null }).Errors.Any(e => e.Pointer == "/recordedAtMs"));
    }

    [Fact]
    public void DomainEventRegistry_validates_per_event_required_fields_unknown_events_and_units()
    {
        var valid = new[] { "task.created", "task.field.changed", "task.comment.added", "task.blocked", "task.unblocked", "task.submitted", "task.accepted", "task.reopened", "task.removed", "task.archived", "attachment.completed", "attachment.tags.changed", "discussion.updated" };
        foreach (var eventType in valid) Assert.True(DomainEventRegistry.TryGet(eventType, out _));
        Assert.Equal(13, DomainEventRegistry.EventTypes.Count);
        var draft = Fx.Draft("task.created", payload: new { taskId = "task-1", kind = "impl", status = "inprocess", weight = 0 });
        var invalid = draft.ToFact(1, Fx.T0 + 1);
        Assert.Contains(FieldRegistry.ValidateFact(invalid).Errors, e => e.Code == "invalid-unit" && e.Pointer == "/payload/weight");
        var unknown = Fx.Draft("task.created", payload: new { taskId = "task-1", kind = "impl", status = "inprocess", weight = 3, secretBody = "SECRET_SENTINEL" }).ToFact(1, Fx.T0 + 1);
        Assert.Contains(FieldRegistry.ValidateFact(unknown).Errors, e => e.Code == "unknown-domain-payload-field" && e.Pointer == "/payload/secretBody");
        var unknownType = Fx.Draft("team.made.up", payload: new { taskId = "x" }).ToFact(1, Fx.T0 + 1);
        Assert.Contains(FieldRegistry.ValidateFact(unknownType).Errors, e => e.Code == "invalid-domain-event-type");
    }

    [Fact]
    public void Contract_fixtures_parse_into_typed_facts_and_roundtrip()
    {
        var dir = Fx.ContractPath("fixtures", "golden", "facts");
        var files = Directory.GetFiles(dir, "*.json");
        Assert.NotEmpty(files);
        foreach (var file in files)
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(file));
            if (!doc.RootElement.TryGetProperty("type", out var typeElement)) continue;
            var type = typeElement.GetString();
            if (type == nameof(AuditFinding))
            {
                var finding = AuditJson.Deserialize<AuditFinding>(File.ReadAllText(file));
                Assert.NotNull(finding);
                Assert.True(FieldRegistry.ValidateFinding(finding!).Valid);
                continue;
            }
            if (type == "DomainFactDraft")
            {
                var draft = AuditJson.Deserialize<DomainFactDraft>(File.ReadAllText(file));
                Assert.NotNull(draft);
                Assert.True(FieldRegistry.ValidateDraft(draft!).Valid, file + ": " + string.Join("; ", FieldRegistry.ValidateDraft(draft!).Errors.Select(e => e.ToString())));
                continue;
            }
            var fact = FactJson.ParseFact(doc.RootElement);
            Assert.NotNull(fact);
            var json = AuditJson.Serialize(fact);
            Assert.Contains("\"type\":\"" + type + "\"", json);
            var validation = FieldRegistry.ValidateFact(fact);
            Assert.True(validation.Valid, file + ": " + string.Join("; ", validation.Errors.Select(e => e.ToString())));
            var reparsed = FactJson.ParseFact(json);
            Assert.Equal(type, reparsed.Type);
        }
    }
}
