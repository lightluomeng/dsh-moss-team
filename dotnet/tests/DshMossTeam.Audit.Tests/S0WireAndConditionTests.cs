using System.Text.Json;
using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public class S0WireAndConditionTests
{
    private static readonly Dictionary<string, JsonElement> Payloads = new()
    {
        ["task.created"] = Json(new { taskId = "task-1", kind = "impl", status = "inprocess", weight = 3 }),
        ["task.field.changed"] = Json(new { taskId = "task-1", field = "status", changedAtMs = Fx.T0 }),
        ["task.comment.added"] = Json(new { taskId = "task-1", commentId = "comment-1", textLength = 12 }),
        ["task.blocked"] = Json(new { taskId = "task-1", status = "todo", blockedBy = "leader", waitFor = new[] { "leader", "user" } }),
        ["task.unblocked"] = Json(new { taskId = "task-1", status = "inprocess", unblockedBy = "user", reason = "ok" }),
        ["task.submitted"] = Json(new { taskId = "task-1", status = "todo", stage = "review" }),
        ["task.accepted"] = Json(new { taskId = "task-1", accepted = true, reviewed = true }),
        ["task.reopened"] = Json(new { taskId = "task-1", fromStage = "review", toStage = "development", status = "todo", reason = "rework" }),
        ["task.removed"] = Json(new { taskId = "task-1", removed = true }),
        ["task.archived"] = Json(new { rootId = "m0", archivedCount = 2, reason = "cleanup" }),
        ["attachment.completed"] = Json(new { attachmentId = "att-1", taskId = "task-1", size = 42, sha256 = "abc", mime = "text/plain", tagIds = new[] { "tag-1" } }),
        ["attachment.tags.changed"] = Json(new { attachmentId = "att-1", tagIds = new[] { "tag-1" }, version = 2 }),
        ["discussion.updated"] = Json(new { round = 2, revision = 4, totalCount = 5, pendingCount = 2, awaitingLeaderCount = 1, status = "active" })
    };

    private static JsonElement Json(object value) => JsonSerializer.SerializeToElement(value, AuditJson.Options);

    private static string ReadContract(string relative) => File.ReadAllText(Fx.ContractPath("audit", "v1", relative));

    private static (bool Ok, List<string> Errors) CheckClosedSchema(string schemaName, string wireJson)
    {
        using var schemaDoc = JsonDocument.Parse(ReadContract(Path.Combine("schemas", schemaName + ".schema.json")));
        using var valueDoc = JsonDocument.Parse(wireJson);
        var schema = schemaDoc.RootElement;
        var value = valueDoc.RootElement;
        var errors = new List<string>();
        if (schema.TryGetProperty("additionalProperties", out var additional) && additional.ValueKind == JsonValueKind.False)
        {
            var allowed = schema.GetProperty("properties").EnumerateObject().Select(p => p.Name).ToHashSet(StringComparer.Ordinal);
            foreach (var prop in value.EnumerateObject())
            {
                if (!allowed.Contains(prop.Name)) errors.Add("additional property not allowed: " + prop.Name);
            }
        }
        if (schema.TryGetProperty("required", out var required))
        {
            foreach (var name in required.EnumerateArray().Select(x => x.GetString()!))
            {
                if (!value.TryGetProperty(name, out _)) errors.Add("missing required: " + name);
            }
        }
        return (errors.Count == 0, errors);
    }

    private static FactBase Domain(string eventType, object payload, string id = "draft-x")
        => Fx.Draft(eventType, id, "evt-" + id, Fx.T0, payload: payload).ToFact(1, Fx.T0 + 1);

    [Fact]
    public void C1_wire_output_is_strict_S0_closed_for_every_fact_and_finding_and_internal_state_stays_internal()
    {
        var diag = Json(new { command = "local diagnostic" });
        var finding = Fx.Finding("finding-wire", evidenceRefs: new List<string> { "fact-1" }) with
        {
            RuleSchemaVersion = "1.0.0",
            Verdict = "hit",
            Shadow = false,
            CreatedAtMs = Fx.T0,
            SampleIds = new List<string> { "fact-1" },
            Effect = "deny",
            ReasonCode = "reason",
            TurnId = "turn-1",
            Window = new FindingWindow { FromMs = Fx.T0, ToMs = Fx.T0 + 1, DurationMs = 1, Select = "atMs" },
            Measured = new FindingMeasurement { Aggregate = "count", Value = 1, Comparator = "gte", Threshold = 1, ThresholdMet = true },
            TypedParams = new Dictionary<string, JsonElement> { ["k"] = Json("v") }
        };
        var findingWire = AuditJson.Serialize(finding);
        var findingCheck = CheckClosedSchema("AuditFinding", findingWire);
        Assert.True(findingCheck.Ok, string.Join("; ", findingCheck.Errors) + " :: " + findingWire);
        foreach (var forbidden in new[] { "ruleSchemaVersion", "verdict", "shadow", "sampleIds", "createdAtMs", "effect", "reasonCode", "turnId", "window", "measured", "consecutiveCount", "suppression", "diagnosticCode", "toolCallId", "decisionId" })
        {
            Assert.DoesNotContain("\"" + forbidden + "\"", findingWire);
        }
        var badFinding = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(findingWire)!;
        badFinding["ruleSchemaVersion"] = Json("1.0.0");
        Assert.False(CheckClosedSchema("AuditFinding", JsonSerializer.Serialize(badFinding)).Ok);

        var tool = Fx.Tool("tool-wire", "ask_user_question", "team-reply", "error", at: Fx.T0, decisionId: "dec-1", errorCode: "E1", attempts: 2, truncated: 3,
            paramFacts: new List<ParamFact> { new() { Name = "x", Value = Json("y"), Redacted = true } }, timing: new ToolTiming { WallMs = 5 },
            resultSizeBytes: 10, resultTruncated: true, summaryHash: "hash", resultItemCount: 4) with
        {
            Status = "error",
            TeamReply = true,
            StartedAtMs = Fx.T0,
            EndedAtMs = Fx.T0 + 5,
            ActorRole = "leader",
            RawArgsDiagnostics = diag,
            DiagnosticBlobRef = "local://diag"
        };
        var toolWire = AuditJson.Serialize(tool);
        Assert.True(CheckClosedSchema("ToolCallFact", toolWire).Ok, toolWire);
        foreach (var forbidden in new[] { "status", "resultTruncated", "teamReply", "paramFacts", "timing", "startedAtMs", "endedAtMs", "summaryHash", "resultItemCount", "actorRole", "actorKind" })
        {
            Assert.DoesNotContain("\"" + forbidden + "\"", toolWire);
        }
        Assert.Contains("\"attempts\":2", toolWire);
        Assert.Contains("\"truncatedCount\":3", toolWire);
        Assert.Contains("\"localDiagnosticsRef\":\"local://diag\"", toolWire);
        var internalTool = AuditJson.SerializeInternal(tool);
        Assert.Contains("\"status\":\"error\"", internalTool);
        Assert.Contains("\"teamReply\":true", internalTool);

        var decision = Fx.Decision("dec-wire", "rec-wire", outcome: "deny", decidedAt: Fx.T0, toolCallId: "call-tool-wire", commandId: "cmd-1", eventId: "evt-1",
            evidence: new List<string> { "e1" }) with
        {
            HookName = "tools/pre-execute",
            HookKind = "tool",
            HookVersion = "1.0.0",
            Channel = "sync",
            RuleId = "guard-leader-ask-non-coop",
            RuleVersion = "1.0.0",
            ResolvedActions = new List<string> { "deny" },
            TemplateRevision = "1.0.0",
            Subject = Json(new { x = 1 }),
            ApplicationId = "app-1"
        };
        var decisionWire = AuditJson.Serialize(decision);
        var dc = CheckClosedSchema("DecisionRecord", decisionWire);
        Assert.True(dc.Ok, string.Join("; ", dc.Errors) + " :: " + decisionWire);
        foreach (var forbidden in new[] { "hookName", "hookKind", "hookVersion", "channel", "ruleId", "ruleVersion", "resolvedActions", "factId", "occurredAtMs", "commandId", "eventId", "turnId", "applicationId", "templateRevision" })
        {
            Assert.DoesNotContain("\"" + forbidden + "\"", decisionWire);
        }
        Assert.Contains("\"recordId\":\"rec-wire\"", decisionWire);
        Assert.Contains("\"contextFlags\":", decisionWire);
        var badDecision = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(decisionWire)!;
        badDecision["hookName"] = Json("hooks/pre");
        Assert.False(CheckClosedSchema("DecisionRecord", JsonSerializer.Serialize(badDecision)).Ok);

        var draft = Fx.Draft("task.created", "draft-wire", "evt-draft", Fx.T0);
        var draftWire = AuditJson.Serialize(draft);
        Assert.True(CheckClosedSchema("DomainFactDraft", draftWire).Ok, draftWire);
        Assert.Contains("\"type\":\"DomainFactDraft\"", draftWire);
        Assert.DoesNotContain("feedSeq", draftWire);
        Assert.DoesNotContain("sourceLocalSeq", draftWire);
        var badDraft = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(draftWire)!;
        badDraft["feedSeq"] = Json(1);
        Assert.False(CheckClosedSchema("DomainFactDraft", JsonSerializer.Serialize(badDraft)).Ok);

        var facts = new FactBase[]
        {
            new SessionFact { FactId = "session-wire", OccurredAtMs = Fx.T0, SessionId = "s1", Preset = "team", ActorKind = "teamSession", Status = "active", SourceWatermark = new SourceWatermark { LastAppliedSourceSeq = 2, Generation = 1 }, RoleHint = "leader", RootSessionId = "root", LastSeenAtMs = Fx.T0 },
            Fx.Turn("turn-wire", "closed", at: Fx.T0, endedAtMs: Fx.T0 + 10, durationMs: 10, usage: new TokenUsage { InputTokens = 10, OutputTokens = 5, NullReasons = new List<string>() }, timing: new TurnTiming { WallMs = 10 }, stepCount: 2, roleAtStart: "leader") with { SelfSessionId = "s1", Model = "m", Provider = "p", FinalOutcome = "stop", ToolCallCount = 1, ErrorCount = 0, LeaderEpochAtStart = 1 },
            tool,
            decision,
            new BoardFact { FactId = "board-wire", OccurredAtMs = Fx.T0, TeamId = Fx.Team, TreeRev = 4, ObservedAtMs = Fx.T0, Complete = true, WorkNodes = new List<BoardWorkNode> { new() { TaskId = "m0", Kind = "impl", IsWorkNode = true, Status = "todo" } }, Inconsistencies = new List<BoardInconsistency>() },
            new TeamRosterFact { FactId = "roster-wire", OccurredAtMs = Fx.T0, TeamId = Fx.Team, ObservedAtMs = Fx.T0, Available = true, Reason = null, Members = new List<RosterMember> { new() { Name = "leader", Role = "leader", Running = true } }, RunningNames = new List<string> { "leader" } },
            new PatrolFact { FactId = "patrol-wire", OccurredAtMs = Fx.T0, TeamId = Fx.Team, ObservedAtMs = Fx.T0, Want = true, Own = true, OwnPaused = false, BoardOpen = true, Reason = "ok", SnapshotId = "snap" },
            new DiscussionFact { FactId = "discussion-wire", OccurredAtMs = Fx.T0, TeamId = Fx.Team, ObservedAtMs = Fx.T0, Available = true, HasActiveRound = true, Round = 1, Revision = 2, Total = 3, Pending = 1, Answered = 2, AwaitingLeader = 1, Counts = new Dictionary<string, long> { ["total"] = 3 }, Reason = "ok", Status = "active" },
            Fx.Authority("leader", false) with { FactId = "auth-wire", ObservedAtMs = Fx.T0 },
            Domain("task.created", Payloads["task.created"], "domain-wire")
        };
        foreach (var fact in facts)
        {
            var wire = AuditJson.Serialize(fact);
            var check = CheckClosedSchema(fact.Type, wire);
            Assert.True(check.Ok, fact.Type + ": " + string.Join("; ", check.Errors) + " :: " + wire);
        }
        Assert.DoesNotContain("\"initialized\"", AuditJson.Serialize(facts.OfType<AuthorityContextFact>().Single()));
        Assert.DoesNotContain("\"available\"", AuditJson.Serialize(facts.OfType<AuthorityContextFact>().Single()));
        Assert.DoesNotContain("sourceLocalSeq", AuditJson.Serialize(facts.OfType<DomainFact>().Single()));
        Assert.DoesNotContain("payloadSchemaVersion", AuditJson.Serialize(facts.OfType<DomainFact>().Single()));
        Assert.DoesNotContain("durationMs", AuditJson.Serialize(facts.OfType<TurnFact>().Single()));
        Assert.DoesNotContain("\"observedAtMs\"", AuditJson.Serialize(facts.OfType<BoardFact>().Single()));
        Assert.Contains("\"status\":\"completed\"", AuditJson.Serialize(facts.OfType<TurnFact>().Single()));
    }

    [Fact]
    public void C3_domain_registry_validates_each_event_closed_schema_and_matches_contracts()
    {
        var eventsDir = Path.Combine(Fx.ContractPath("audit", "v1", "domain-events"));
        var contractFiles = Directory.GetFiles(eventsDir, "*.schema.json").Concat(new[] { Path.Combine(eventsDir, "s2", "discussion.updated.schema.json") }).ToArray();
        Assert.Equal(13, DomainEventRegistry.EventTypes.Count);
        Assert.Equal(13, contractFiles.Length);
        foreach (var file in contractFiles)
        {
            var eventType = Path.GetFileName(file).Replace(".schema.json", "");
            using var doc = JsonDocument.Parse(File.ReadAllText(file));
            var allowed = doc.RootElement.GetProperty("properties").EnumerateObject().Select(p => p.Name).OrderBy(x => x, StringComparer.Ordinal).ToArray();
            var required = doc.RootElement.GetProperty("required").EnumerateArray().Select(x => x.GetString()!).ToArray();
            Assert.Equal(allowed, DomainEventRegistry.SchemaAllowedFields(eventType));
            Assert.Equal(required.OrderBy(x => x, StringComparer.Ordinal), DomainEventRegistry.SchemaRequiredFields(eventType).OrderBy(x => x, StringComparer.Ordinal));
            var fact = Domain(eventType, Payloads[eventType], "valid-" + eventType.Replace('.', '-'));
            Assert.True(FieldRegistry.ValidateFact(fact).Valid, eventType + ": " + string.Join("; ", FieldRegistry.ValidateFact(fact).Errors.Select(e => e.ToString())));
        }

        var crossEvent = Domain("task.created", new { taskId = "m0", kind = "impl", status = "todo", weight = 2, tagIds = new[] { "x" } });
        var crossErrors = FieldRegistry.ValidateFact(crossEvent).Errors;
        Assert.Contains(crossErrors, e => e.Code == "unknown-domain-payload-field" && e.Pointer == "/payload/tagIds");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("task.created", new { taskId = "m0", kind = "impl", status = "todo", weight = "2" })).Errors, e => e.Code == "invalid-domain-payload-type" && e.Pointer == "/payload/weight");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("task.created", new { taskId = "m0", kind = "impl", status = "blocked", weight = 2 })).Errors, e => e.Code == "invalid-domain-payload-enum" && e.Pointer == "/payload/status");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("task.created", new { taskId = "m0", kind = "impl", status = "todo", weight = 6 })).Errors, e => e.Code == "invalid-unit" && e.Pointer == "/payload/weight");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("task.created", new { taskId = "m0", kind = "impl", status = "todo", weight = 6 })).Errors, e => e.Code == "invalid-domain-payload-value" && e.Pointer == "/payload/weight");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("task.created", new { kind = "impl", status = "todo", weight = 2 })).Errors, e => e.Code == "missing-domain-payload-field" && e.Pointer == "/payload/taskId");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("task.removed", new { taskId = "m0", removed = false })).Errors, e => e.Code == "invalid-domain-payload-value" && e.Pointer == "/payload/removed");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("task.blocked", new { taskId = "m0", status = "todo", blockedBy = "leader", waitFor = new[] { "boss" } })).Errors, e => e.Code == "invalid-domain-payload-enum" && e.Pointer == "/payload/waitFor/0");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("attachment.completed", new { attachmentId = "a", taskId = "t", size = 1, sha256 = "s", mime = "m", tagIds = new[] { "t" }, tags = new[] { new { tagId = "t", label = new string('x', 33) } } })).Errors, e => e.Code == "invalid-domain-payload-value" && e.Pointer == "/payload/tags/0/label");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("attachment.tags.changed", new { attachmentId = "a", tagIds = Enumerable.Range(0, 9).Select(i => "t" + i).ToArray(), version = 1 })).Errors, e => e.Code == "invalid-domain-payload-value" && e.Pointer == "/payload/tagIds");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("task.archived", new { rootId = "m0", archivedCount = 0, reason = "x" })).Errors, e => e.Code == "invalid-domain-payload-value" && e.Pointer == "/payload/archivedCount");
        Assert.Contains(FieldRegistry.ValidateFact(Domain("attachment.completed", new { attachmentId = "a", taskId = "t", size = -1, sha256 = "s", mime = "m", tagIds = new[] { "t" } })).Errors, e => e.Code == "invalid-domain-payload-value" && e.Pointer == "/payload/size");
    }

    [Fact]
    public async Task C4_finding_required_fields_types_and_ledger_append_are_enforced()
    {
        var empty = new AuditFinding { FindingId = "f2", Severity = "high", Status = "open" };
        var invalid = FieldRegistry.ValidateFinding(empty);
        Assert.False(invalid.Valid);
        foreach (var pointer in new[] { "/occurredAtMs", "/ruleId", "/ruleVersion", "/subject" })
        {
            Assert.Contains(invalid.Errors, e => e.Code == "missing-required" && e.Pointer == pointer);
        }
        var valid = Fx.Finding("valid-finding");
        Assert.True(FieldRegistry.ValidateFinding(valid).Valid, string.Join("; ", FieldRegistry.ValidateFinding(valid).Errors.Select(e => e.ToString())));
        Assert.False(FieldRegistry.ValidateFinding(valid with { OccurredAtMs = -1 }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { RuleId = " " }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { RuleVersion = "" }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { Subject = null }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { Subject = Json("not-an-object") }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { Subject = Json(new[] { 1, 2 }) }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { Severity = "warn" }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { Status = "bad" }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { Type = "Wrong" }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { SchemaVersion = "2.0.0" }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { EvidenceRefs = null! }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { EvidenceRefs = Enumerable.Range(0, 65).Select(i => "e" + i).ToList() }).Valid);
        Assert.False(FieldRegistry.ValidateFinding(valid with { EvidenceRefs = new List<string> { "" } }).Valid);

        var store = new InMemoryAuditGrainStore();
        var ledger = new AuditLedger(store, new FixedClock(Fx.T0 + 1));
        foreach (var bad in new[] { empty, valid with { Subject = null }, valid with { RuleId = "" }, valid with { OccurredAtMs = 0 } })
        {
            var result = await ledger.AppendFindingsAsync(Fx.Team, new[] { bad }, "bad-finding-" + bad.FindingId + "-" + bad.RuleId + "-" + bad.OccurredAtMs + "-" + bad.Subject?.ValueKind);
            Assert.Equal(AuditCommitStatus.ValidationFailed, result.Status);
            Assert.Contains(result.Errors, e => e.Contains("/occurredAtMs") || e.Contains("/ruleId") || e.Contains("/subject"));
        }
        Assert.Null(await ledger.GetStateAsync(Fx.Team));
        Assert.Equal(0, store.WriteCount);
        var ok = await ledger.AppendFindingsAsync(Fx.Team, new[] { valid }, "good-finding");
        Assert.Equal(AuditCommitStatus.Committed, ok.Status);
        Assert.Single((await ledger.GetStateAsync(Fx.Team))!.Findings);
    }
}
