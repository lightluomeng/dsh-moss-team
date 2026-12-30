using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public class RuleCompilerTests
{
    private static string Rule(string when, string extra = "", string id = "test-rule") => $$"""
    {
      "ruleId": "{{id}}",
      "ruleVersion": "1.0.0",
      "scope": { "factTypes": ["ToolCallFact"] },
      "when": {{when}},
      "emit": { "severity": "medium", "messageCode": "TEST_RULE", "templateId": "test.rule", "effect": "warn", "params": { "x": 1 } },
      {{extra}}
      "enabled": true
    }
    """;

    [Fact]
    public void Builtins_compile_to_one_immutable_snapshot()
    {
        var result = RuleSetCompiler.Compile("rules-v1", BuiltInRules.AllJson());
        Assert.True(result.Ok, string.Join("\n", result.Diagnostics.Select(d => $"{d.Code} {d.Pointer} {d.Message}")));
        Assert.Equal(6, result.Snapshot!.Rules.Count);
        Assert.Equal(BuiltInRules.RuleIds.OrderBy(x => x), result.Snapshot.Rules.Select(r => r.RuleId).OrderBy(x => x));
        Assert.Equal("deny", result.Snapshot.Rules[0].Emit.Effect);
        Assert.Equal(BuiltInRules.GuardBasicPermissionId, result.Snapshot.Rules[0].RuleId);
        Assert.Equal("deny", result.Snapshot.Rules[0].Emit.Effect);
        Assert.Equal(UnknownBehavior.Deny, result.Snapshot.ById[BuiltInRules.GuardLeaderAskNonCoopId].OnUnknown);
        Assert.Equal(UnknownBehavior.Warn, result.Snapshot.ById[BuiltInRules.ToolFailureWindowId].OnUnknown);
    }

    [Fact]
    public void Contract_examples_compile_and_have_safe_shadow_defaults()
    {
        foreach (var file in new[] { "guard-leader-ask-non-coop.json", "tool-failure-window.json" })
        {
            var json = File.ReadAllText(Fx.ContractPath("audit", "v1", "rules", "examples", file));
            var result = RuleSetCompiler.Compile("contract-" + file, new[] { json });
            Assert.True(result.Ok, string.Join("\n", result.Diagnostics.Select(d => $"{d.Code} {d.Pointer} {d.Message}")));
            var rule = result.Snapshot!.Rules.Single();
            Assert.True(rule.Shadow);
            Assert.False(rule.Enabled);
            Assert.Equal(rule.Emit.Effect == "deny" ? UnknownBehavior.Deny : UnknownBehavior.Warn, rule.OnUnknown);
        }
    }

    [Theory]
    [InlineData("eval-node.json", "FORBIDDEN_NODE")]
    [InlineData("io-node.json", "FORBIDDEN_NODE")]
    [InlineData("dynamic-path.json", "UNKNOWN_FIELD")]
    [InlineData("unknown-operator.json", "UNKNOWN_OPERATOR")]
    [InlineData("excessive-depth.json", "LIMIT_EXCEEDED")]
    public void Contract_negative_examples_are_rejected_with_pointer(string file, string expectedCode)
    {
        var json = File.ReadAllText(Fx.ContractPath("audit", "v1", "rules", "negative", file));
        var result = RuleSetCompiler.Compile("negative", new[] { json });
        Assert.False(result.Ok);
        Assert.Null(result.Snapshot);
        Assert.Contains(result.Diagnostics, d => d.Code == expectedCode && d.Pointer.StartsWith("/0", StringComparison.Ordinal));
    }

    [Fact]
    public void Closed_ast_rejects_unknown_root_emit_scope_and_node_keys()
    {
        var invalid = new[]
        {
            Rule("true").Replace("\"enabled\": true", "\"enabled\": true, \"priority\": 100"),
            Rule("true").Replace("\"ruleVersion\": \"1.0.0\"", "\"ruleVersion\": \"1.0.0\", \"ruleSchemaVersion\": \"1.0.0\""),
            Rule("{\"where\": {\"field\": \"toolName\", \"eq\": \"x\"}}"),
            Rule("{\"compare\": {\"field\": \"toolName\", \"op\": \"eq\", \"value\": \"x\", \"extra\": 1}}"),
            Rule("{\"all\": []}"),
            Rule("{\"not\": {\"eventType\": \"ToolCallFact\"}, \"fact\": \"ToolCallFact\"}"),
            Rule("{\"compare\": {\"field\": \"toolName\", \"op\": \"regex\", \"value\": \"x\"}}"),
            Rule("true").Replace("\"messageCode\": \"TEST_RULE\"", "\"messageCode\": \"lowercase\""),
            Rule("true").Replace("\"templateId\": \"test.rule\"", "\"templateId\": \"Bad Template\""),
            Rule("true").Replace("\"params\": { \"x\": 1 }", "\"params\": { \"x\": { \"nested\": true } }"),
            Rule("true").Replace("\"effect\": \"warn\"", "\"effect\": \"allow\""),
            Rule("true").Replace("\"severity\": \"medium\"", "\"severity\": \"warn\""),
            Rule("true").Replace("\"scope\": { \"factTypes\": [\"ToolCallFact\"] }", "\"scope\": { \"factTypes\": [\"ToolCallFact\"], \"roles\": [\"leader\"] }"),
            Rule("true").Replace("\"ruleId\": \"test-rule\"", "\"ruleId\": \"tool.failure.window\""),
            Rule("true").Replace("\"ruleVersion\": \"1.0.0\"", "\"ruleVersion\": \"1.0\""),
            Rule("{\"compare\": {\"field\": \"toolName\", \"op\": \"eq\", \"value\": \"x\"}}").Replace("\"factTypes\": [\"ToolCallFact\"]", "\"factTypes\": [\"UnknownFact\"]"),
            Rule("{\"compare\": {\"field\": \"notAField\", \"op\": \"eq\", \"value\": \"x\"}}"),
            Rule("{\"compare\": {\"field\": \"toolName\", \"op\": \"eq\", \"value\": 123}}"),
            Rule("{\"inSet\": {\"field\": \"outcome\", \"values\": [\"not-an-outcome\"]}}"),
            Rule("{\"compare\": {\"field\": \"toolName\", \"op\": \"gte\", \"value\": 1}}"),
            Rule("{\"eval\": \"1+1\"}"),
            Rule("{\"constructor\": \"x\"}"),
            Rule("{\"compare\": {\"field\": \"payload.__proto__.x\", \"op\": \"eq\", \"value\": 1}}")
        };
        for (var i = 0; i < invalid.Length; i++)
        {
            var result = RuleSetCompiler.Compile("bad-" + i, new[] { invalid[i] });
            Assert.False(result.Ok, "case " + i + " should be rejected");
            Assert.NotEmpty(result.Diagnostics);
            Assert.All(result.Diagnostics, d => Assert.False(string.IsNullOrWhiteSpace(d.Pointer)));
        }
    }

    [Fact]
    public void Versions_limits_windows_and_arrays_are_bounded()
    {
        var tooLongWindow = Rule("true", "\"window\": { \"select\": \"atMs\", \"ms\": 86400001 },");
        Assert.Contains(RuleSetCompiler.Compile("r", new[] { tooLongWindow }).Diagnostics, d => d.Code == "INVALID_WINDOW" && d.Pointer.EndsWith("/window/ms"));
        var badSelect = Rule("true", "\"window\": { \"select\": \"future\", \"ms\": 10 },");
        Assert.Contains(RuleSetCompiler.Compile("r", new[] { badSelect }).Diagnostics, d => d.Code == "INVALID_WINDOW");
        var tooManyGroups = Rule("true", "\"groupBy\": [" + string.Join(",", Enumerable.Range(0, 9).Select(i => "\"toolName\"")) + "],");
        Assert.Contains(RuleSetCompiler.Compile("r", new[] { tooManyGroups }).Diagnostics, d => d.Code == "LIMIT_EXCEEDED" && d.Pointer.EndsWith("/groupBy"));
        var badInSet = Rule("{\"inSet\": {\"field\": \"toolName\", \"values\": [" + string.Join(",", Enumerable.Range(0, 101).Select(i => "\"v" + i + "\"")) + "]}}");
        Assert.Contains(RuleSetCompiler.Compile("r", new[] { badInSet }).Diagnostics, d => d.Code == "LIMIT_EXCEEDED");
        var badConsecutive = Rule("{\"consecutive\": {\"field\": \"outcome\", \"equals\": \"error\", \"count\": 1}}");
        Assert.Contains(RuleSetCompiler.Compile("r", new[] { badConsecutive }).Diagnostics, d => d.Code == "INVALID_AGGREGATE");
        var tooDeep = Rule(string.Concat(Enumerable.Repeat("{\"not\":", 17)) + "{\"eventType\":\"ToolCallFact\"}" + new string('}', 17));
        Assert.Contains(RuleSetCompiler.Compile("r", new[] { tooDeep }).Diagnostics, d => d.Code == "LIMIT_EXCEEDED");
        var tooManyNodes = Rule("{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [{\"all\": [");
        Assert.False(RuleSetCompiler.Compile("r", new[] { tooManyNodes }).Ok);
        var limitConflict = Rule("{\"not\":{\"compare\": {\"field\": \"toolName\", \"op\": \"eq\", \"value\": \"x\"}}}", "\"limits\": { \"maxNodes\": 1 },");
        Assert.Contains(RuleSetCompiler.Compile("r", new[] { limitConflict }).Diagnostics, d => d.Code == "LIMIT_EXCEEDED" && d.Pointer == "/0/when");
        var badMax = Rule("true", "\"limits\": { \"maxNodes\": 129 },");
        Assert.Contains(RuleSetCompiler.Compile("r", new[] { badMax }).Diagnostics, d => d.Code == "LIMIT_EXCEEDED" && d.Pointer.EndsWith("/limits/maxNodes"));
        var duplicate = RuleSetCompiler.Compile("r", new[] { Rule("true"), Rule("true") });
        Assert.Contains(duplicate.Diagnostics, d => d.Code == "DUPLICATE_RULE_ID");
        var invalidJson = RuleSetCompiler.Compile("r", new[] { "{not-json" });
        Assert.Contains(invalidJson.Diagnostics, d => d.Code == "INVALID_JSON");
        var blankRevision = RuleSetCompiler.Compile("", new[] { Rule("true") });
        Assert.Contains(blankRevision.Diagnostics, d => d.Code == "INVALID_REVISION");
    }

    [Fact]
    public void Supports_closed_ast_operators_types_and_bp_units()
    {
        var when = """
        {
          "all": [
            { "eventType": "ToolCallFact" },
            { "any": [
              { "compare": { "field": "toolName", "op": "startsWith", "value": "ask_" } },
              { "compare": { "field": "toolName", "op": "endsWith", "value": "_question" } },
              { "compare": { "field": "toolName", "op": "contains", "value": "user" } }
            ] },
            { "not": { "compare": { "field": "outcome", "op": "eq", "value": "allow" } } },
            { "compare": { "field": "outcome", "op": "ne", "value": "allow" } },
            { "compare": { "field": "outcome", "op": "in", "value": "error" } },
            { "inSet": { "field": "toolCategory", "values": ["dmt", "team-reply"] } },
            { "exists": { "field": "decisionId" } },
            { "compare": { "field": "leaderEpoch", "op": "gte", "value": 1 } },
            { "compare": { "field": "role", "op": "eq", "value": "leader" } }
          ]
        }
        """;
        var compiled = Fx.Compile(Rule(when));
        Assert.True(compiled.Rules.Count == 1);
        var aggregateWhen = """
        {
          "aggregate": {
            "fn": "avg",
            "field": "leaderEpoch",
            "op": "gte",
            "value": 1.5
          }
        }
        """;
        Assert.True(Fx.Compile(Rule(aggregateWhen)).Rules.Count == 1);
        var bpRule = Fx.Compile(Rule("{\"count\": {\"where\": {\"inSet\": {\"field\": \"outcome\", \"values\": [\"error\"]}}, \"op\": \"gte\", \"value\": 2}}", "\"window\": { \"select\": \"atMs\", \"ms\": 1000 },"));
        Assert.Equal(1000, bpRule.Rules[0].Window!.Ms);
    }

    [Fact]
    public void RuleRegistry_hot_update_rejects_invalid_keeps_active_and_supports_cache_rollback()
    {
        var registry = new RuleRegistry();
        var r1 = Fx.Compile(Rule("{\"compare\": {\"field\": \"toolName\", \"op\": \"eq\", \"value\": \"a\"}}", id: "rule-a"));
        var publish1 = registry.TryPublish("r1", new[] { Rule("{\"compare\": {\"field\": \"toolName\", \"op\": \"eq\", \"value\": \"a\"}}", id: "rule-a") });
        Assert.True(publish1.Ok);
        Assert.Equal("r1", registry.Active!.Revision);
        var publish2 = registry.TryPublish("r2", new[] { Rule("{\"compare\": {\"field\": \"toolName\", \"op\": \"eq\", \"value\": \"b\"}}", id: "rule-b") });
        Assert.True(publish2.Ok);
        Assert.Equal("r2", registry.Active!.Revision);
        var invalid = registry.TryPublish("r3", new[] { Rule("{\"eval\": \"1+1\"}") });
        Assert.False(invalid.Ok);
        Assert.Equal("r2", registry.Active!.Revision);
        Assert.Contains(registry.LastDiagnostics, d => d.Code == "FORBIDDEN_NODE");
        Assert.Contains("r1", registry.CachedRevisions);
        Assert.Contains("r2", registry.CachedRevisions);
        Assert.DoesNotContain("r3", registry.CachedRevisions);
        var rollback = registry.RollbackAs("r4", "r1");
        Assert.True(rollback.Ok);
        Assert.Equal("r4", registry.Active!.Revision);
        Assert.Equal(publish1.Snapshot!.SourceHash, registry.Active.SourceHash);
        Assert.True(registry.TryActivate("r1"));
        Assert.Equal("r1", registry.Active!.Revision);
        Assert.False(registry.TryActivate("missing"));
        var missingRollback = registry.RollbackAs("r5", "missing");
        Assert.False(missingRollback.Ok);
        Assert.Contains(missingRollback.Diagnostics, d => d.Code == "UNKNOWN_REVISION");
        Assert.Equal("r1", registry.Active!.Revision);
    }

    [Fact]
    public void S0_illegal_scope_and_extension_fields_are_rejected_with_pointer()
    {
        string DomainRule(string field) => $$"""
        {
          "ruleId": "domain-probe",
          "ruleVersion": "1.0.0",
          "scope": { "factTypes": ["DomainFact"] },
          "when": { "compare": { "field": "{{field}}", "op": "eq", "value": "m0" } },
          "emit": { "severity": "low", "messageCode": "DOMAIN_PROBE", "templateId": "test.rule", "effect": "warn" }
        }
        """;
        var domain = RuleSetCompiler.Compile("r", new[] { DomainRule("payload.taskId") });
        Assert.False(domain.Ok);
        Assert.Contains(domain.Diagnostics, d => d.Code == "UNKNOWN_FACT_TYPE" && d.Pointer == "/0/scope/factTypes");
        var registry = new RuleRegistry();
        Assert.False(registry.TryPublish("r-domain", new[] { DomainRule("payload.taskId") }).Ok);
        Assert.Null(registry.Active);

        foreach (var field in new[] { "attempts", "durationMs", "status", "errorCode", "toolCallId", "startedAtMs", "paramFacts" })
        {
            var numeric = field is "attempts" or "durationMs" or "startedAtMs" or "errorCode";
            var value = numeric ? "2" : "\"x\"";
            var rule = Rule("{\"compare\": {\"field\": \"" + field + "\", \"op\": \"" + (numeric && field != "errorCode" ? "gte" : "eq") + "\", \"value\": " + value + "}}", id: "illegal-" + field.ToLowerInvariant());
            var result = RuleSetCompiler.Compile("r-" + field, new[] { rule });
            Assert.False(result.Ok, field + " must be rejected by S0 Field allowlist");
            Assert.Contains(result.Diagnostics, d => d.Code == "UNKNOWN_FIELD" && d.Pointer == "/0/when/compare/field");
            Assert.False(new RuleRegistry().TryPublish("r-" + field, new[] { rule }).Ok);
        }

        var payloadRule = Rule("{\"compare\": {\"field\": \"payload.status\", \"op\": \"eq\", \"value\": \"todo\"}}", id: "payload-contract");
        var payloadResult = RuleSetCompiler.Compile("r-payload", new[] { payloadRule });
        Assert.True(payloadResult.Ok, string.Join("\n", payloadResult.Diagnostics.Select(d => $"{d.Code} {d.Pointer} {d.Message}")));
        var payloadEval = RuleEvaluator.Evaluate(payloadResult.Snapshot!, Fx.Snapshot(Fx.Tool("tool-1")), new TimeProviderSnapshot { NowMs = Fx.T0 + 10 });
        Assert.Equal("not_evaluated", Assert.Single(payloadEval.Findings).Verdict);
        var proto = Rule("{\"compare\": {\"field\": \"payload.__proto__.x\", \"op\": \"eq\", \"value\": 1}}", id: "payload-proto");
        Assert.False(RuleSetCompiler.Compile("r-proto", new[] { proto }).Ok);
    }
}
