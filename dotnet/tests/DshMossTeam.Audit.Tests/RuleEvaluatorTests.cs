using System.Diagnostics;
using System.Text.Json;
using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public class RuleEvaluatorTests
{
    private static RuleEvaluationResult Eval(string ruleJson, IEnumerable<FactBase> facts, long? now = null, RuleStateSnapshot? state = null, EvaluationOptions? options = null, EvaluationAuthority? authority = null, FactsSnapshot? snapshot = null, RuleSetSnapshot? rules = null)
    {
        rules ??= Fx.Compile(ruleJson);
        var snap = snapshot ?? Fx.Snapshot(facts.ToArray());
        return RuleEvaluator.Evaluate(rules, snap, new TimeProviderSnapshot { NowMs = now ?? Fx.T0 + 10_000 }, authority, state, options);
    }

    private static string RuleJson(
        string ruleId,
        string when,
        string scope = "[\"ToolCallFact\"]",
        string extraRoot = "",
        string emitExtra = "",
        string severity = "medium",
        string messageCode = "TEST_RULE",
        string templateId = "test.rule",
        string effect = "warn",
        bool shadow = false,
        bool enabled = true,
        string version = "1.0.0")
    {
        return $$"""
        {
          "ruleId": "{{ruleId}}",
          "ruleVersion": "{{version}}",
          "scope": { "factTypes": {{scope}} },
          "when": {{when}},
          {{extraRoot}}
          "emit": {
            "severity": "{{severity}}",
            "messageCode": "{{messageCode}}",
            "templateId": "{{templateId}}",
            "effect": "{{effect}}"
            {{(emitExtra.Length > 0 ? "," + emitExtra : "")}}
          },
          "fallback": { "onMissingFields": "not_evaluated", "onError": "{{(effect == "deny" ? "fail_closed" : "observe")}}" },
          "shadow": {{shadow.ToString().ToLowerInvariant()}},
          "enabled": {{enabled.ToString().ToLowerInvariant()}}
        }
        """;
    }

    private static string Compare(string field, string op, string valueJson) => $$"""{ "compare": { "field": "{{field}}", "op": "{{op}}", "value": {{valueJson}} } }""";
    private static string All(params string[] children) => "{ \"all\": [" + string.Join(",", children) + "] }";

    [Fact]
    public void Guard_leader_ask_non_coop_hits_denies_and_fails_closed_when_authority_missing_or_coop_unknown()
    {
        var rule = BuiltInRules.Json(BuiltInRules.GuardLeaderAskNonCoopId);
        var hit = Eval(rule, new FactBase[] { Fx.Authority("leader", false), Fx.Tool("tool-1", "ask_user_question") });
        var finding = Assert.Single(hit.Findings);
        Assert.Equal(BuiltInRules.GuardLeaderAskNonCoopId, finding.RuleId);
        Assert.Equal("hit", finding.Verdict);
        Assert.Equal("medium", finding.Severity);
        Assert.Equal("deny", finding.Effect);
        Assert.Equal("GUARD_LEADER_ASK_NON_COOP", finding.MessageCode);
        Assert.Equal("guard.leader.ask.noncoop", finding.TemplateId);
        Assert.Equal("GUARD_LEADER_ASK_NON_COOP", finding.ReasonCode);
        Assert.Contains("tool-1", finding.EvidenceRefs);
        Assert.True(FieldRegistry.ValidateFinding(finding).Valid);
        Assert.Equal(1, hit.Counters.Hits);

        Assert.Empty(Eval(rule, new FactBase[] { Fx.Authority("leader", true), Fx.Tool("tool-1", "ask_user_question") }).Findings);
        Assert.Empty(Eval(rule, new FactBase[] { Fx.Authority("member", false), Fx.Tool("tool-1", "ask_user_question") }).Findings);
        Assert.Empty(Eval(rule, new FactBase[] { Fx.Authority("leader", false), Fx.Tool("tool-1", "dmt_summary") }).Findings);

        var missing = Eval(rule, new FactBase[] { Fx.Tool("tool-1", "ask_user_question") });
        var unknownFinding = Assert.Single(missing.Findings);
        Assert.Equal("not_evaluated", unknownFinding.Verdict);
        Assert.Equal("not-evaluated", unknownFinding.Status);
        Assert.Equal("deny", unknownFinding.Effect);
        Assert.Contains(missing.Diagnostics, d => d.Code == "NOT_EVALUATED_FAIL_CLOSED");
        Assert.Equal(1, missing.Counters.NotEvaluated);

        var unknownCoop = Eval(rule, new FactBase[] { Fx.Authority("leader", null), Fx.Tool("tool-1", "ask_user_question") });
        Assert.Equal("not_evaluated", Assert.Single(unknownCoop.Findings).Verdict);
        Assert.Contains(unknownCoop.Diagnostics, d => d.Code == "NOT_EVALUATED_FAIL_CLOSED");
    }

    [Fact]
    public void Contract_guard_example_when_enabled_hits_and_fails_closed()
    {
        var raw = File.ReadAllText(Fx.ContractPath("audit", "v1", "rules", "examples", "guard-leader-ask-non-coop.json"));
        var enabled = raw.Replace("\"shadow\": true", "\"shadow\": false").Replace("\"enabled\": false", "\"enabled\": true");
        var rules = Fx.Compile(enabled);
        var hit = Eval(enabled, new FactBase[] { Fx.Authority("leader", false), Fx.Tool("tool-1", "ask_user_question") }, rules: rules);
        var finding = Assert.Single(hit.Findings);
        Assert.Equal("GUARD_LEADER_ASK_NON_COOP", finding.MessageCode);
        Assert.Equal("deny", finding.Effect);
        var missing = Eval(enabled, new FactBase[] { Fx.Tool("tool-1", "ask_user_question") }, rules: rules);
        Assert.Equal("not_evaluated", Assert.Single(missing.Findings).Verdict);
        Assert.Contains(missing.Diagnostics, d => d.Code == "NOT_EVALUATED_FAIL_CLOSED");
    }

    [Fact]
    public void Tool_failure_window_counts_grouped_outcomes_and_respects_boundaries()
    {
        var rule = BuiltInRules.Json(BuiltInRules.ToolFailureWindowId);
        var now = Fx.T0 + 5000;
        var errors = new FactBase[]
        {
            Fx.Tool("tool-1", "dsh_test", outcome: "error", at: Fx.T0),
            Fx.Tool("tool-2", "dsh_test", outcome: "error", at: Fx.T0 + 1000),
            Fx.Tool("tool-3", "dsh_test", outcome: "deny", at: Fx.T0 + 2000),
            Fx.Tool("tool-4", "dsh_test", outcome: "allow", at: Fx.T0 + 3000)
        };
        var result = Eval(rule, errors, now);
        var finding = Assert.Single(result.Findings);
        Assert.Equal("hit", finding.Verdict);
        Assert.Equal(BuiltInRules.ToolFailureWindowId, finding.RuleId);
        Assert.Equal("high", finding.Severity);
        Assert.Equal("warn", finding.Effect);
        Assert.Equal("TOOL_FAILURE_WINDOW", finding.MessageCode);
        Assert.Equal("audit.tool.failure.window", finding.TemplateId);
        Assert.Equal(3, finding.Measured!.Value);
        Assert.Equal("count", finding.Measured.Aggregate);
        Assert.Equal(now - 900000, finding.Window!.FromMs);
        Assert.Equal(now, finding.Window.ToMs);
        Assert.Equal(3, finding.EvidenceRefs.Count);
        Assert.DoesNotContain("tool-4", finding.EvidenceRefs);
        Assert.Contains("sessionId=\"s1\"", finding.GroupKey);
        Assert.Contains("toolName=\"dsh_test\"", finding.GroupKey);
        Assert.True(FieldRegistry.ValidateFinding(finding).Valid);
        var rendered = AuditTemplates.Render(finding.TemplateId, "1.0.0", finding.TypedParams);
        Assert.True(rendered.Ok);
        Assert.Contains("3 tool failures", rendered.Text);
        Assert.Contains("900000", rendered.Text);

        var two = Eval(rule, errors.Take(2).Append(errors[3]), now);
        Assert.Empty(two.Findings);
        Assert.True(two.Counters.NoHits >= 1);

        var split = Eval(rule, new FactBase[]
        {
            Fx.Tool("tool-1", "dsh_test", outcome: "error", at: Fx.T0, session: "s1"),
            Fx.Tool("tool-2", "dsh_test", outcome: "error", at: Fx.T0 + 1, session: "s1"),
            Fx.Tool("tool-3", "other_tool", outcome: "error", at: Fx.T0 + 2, session: "s1"),
            Fx.Tool("tool-4", "dsh_test", outcome: "error", at: Fx.T0 + 3, session: "s2")
        }, now);
        Assert.Empty(split.Findings);

        var boundaryHit = Eval(rule, new FactBase[]
        {
            Fx.Tool("tool-1", "dsh_test", outcome: "error", at: Fx.T0),
            Fx.Tool("tool-2", "dsh_test", outcome: "error", at: Fx.T0 + 100),
            Fx.Tool("tool-3", "dsh_test", outcome: "error", at: Fx.T0 + 200)
        }, Fx.T0 + 900000);
        Assert.Single(boundaryHit.Findings);
        var boundaryMiss = Eval(rule, new FactBase[]
        {
            Fx.Tool("tool-1", "dsh_test", outcome: "error", at: Fx.T0),
            Fx.Tool("tool-2", "dsh_test", outcome: "error", at: Fx.T0 + 100),
            Fx.Tool("tool-3", "dsh_test", outcome: "error", at: Fx.T0 + 200)
        }, Fx.T0 + 900001);
        Assert.Empty(boundaryMiss.Findings);
        var atToExcluded = Eval(rule, new FactBase[]
        {
            Fx.Tool("tool-1", "dsh_test", outcome: "error", at: Fx.T0),
            Fx.Tool("tool-2", "dsh_test", outcome: "error", at: Fx.T0 + 100),
            Fx.Tool("tool-3", "dsh_test", outcome: "error", at: Fx.T0 + 900000)
        }, Fx.T0 + 900000);
        Assert.Empty(atToExcluded.Findings);
    }

    [Fact]
    public void Missing_fields_gaps_incomplete_snapshot_and_group_limits_are_not_evaluated()
    {
        var compareError = RuleJson("rule-error-code", Compare("decisionId", "eq", "\"E1\""));
        var nullError = Eval(compareError, new FactBase[] { Fx.Tool("tool-1", outcome: "error", status: "error") });
        var unknown = Assert.Single(nullError.Findings);
        Assert.Equal("not_evaluated", unknown.Verdict);
        Assert.Equal("not-evaluated", unknown.Status);
        Assert.Contains("decisionId:null", nullError.Diagnostics.Single(d => d.Code == "NOT_EVALUATED_MISSING_FIELD").Actual);

        var denyUnknown = RuleJson("rule-deny-error-code", Compare("decisionId", "eq", "\"E1\""), effect: "deny");
        var denyResult = Eval(denyUnknown, new FactBase[] { Fx.Tool("tool-1", outcome: "error") });
        Assert.Equal("not_evaluated", Assert.Single(denyResult.Findings).Verdict);
        Assert.Contains(denyResult.Diagnostics, d => d.Code == "NOT_EVALUATED_FAIL_CLOSED");

        var facts = new FactBase[]
        {
            Fx.Tool("tool-1", "dsh_test", outcome: "error", at: Fx.T0, actorRole: "leader"),
            Fx.Tool("tool-2", "dsh_test", outcome: "error", at: Fx.T0 + 1, actorRole: "leader"),
            Fx.Tool("tool-3", "dsh_test", outcome: "error", at: Fx.T0 + 2, actorRole: "leader")
        };
        var incomplete = FactsSnapshot.FromFacts("gap", facts, Fx.Team, Fx.T0 + 10, forceIncomplete: true);
        var gapResult = Eval(BuiltInRules.Json(BuiltInRules.ToolFailureWindowId), facts, Fx.T0 + 5000, snapshot: incomplete);
        var gapFinding = Assert.Single(gapResult.Findings);
        Assert.Equal("not_evaluated", gapFinding.Verdict);
        Assert.Equal("SNAPSHOT_INCOMPLETE", gapFinding.DiagnosticCode);
        var allowedIncomplete = Eval(BuiltInRules.Json(BuiltInRules.ToolFailureWindowId), facts, Fx.T0 + 5000, snapshot: incomplete, options: new EvaluationOptions { AllowIncompleteSnapshot = true });
        Assert.Equal("hit", Assert.Single(allowedIncomplete.Findings).Verdict);

        var missingGroup = RuleJson("rule-missing-group", Compare("outcome", "eq", "\"error\""), extraRoot: "\"groupBy\": [\"decisionId\"],", emitExtra: "\"params\": { \"x\": 1 }");
        var groupResult = Eval(missingGroup, new FactBase[] { Fx.Tool("tool-1", outcome: "error") });
        Assert.Equal("MISSING_GROUP_FIELD", Assert.Single(groupResult.Findings).DiagnosticCode);

        var limitRule = RuleJson("rule-group-limit", Compare("outcome", "eq", "\"error\""), extraRoot: "\"groupBy\": [\"toolName\"],", emitExtra: "\"params\": { \"x\": 1 }").Replace("\"enabled\": true", "\"enabled\": true, \"limits\": { \"maxGroups\": 2 }");
        var limitResult = Eval(limitRule, new FactBase[]
        {
            Fx.Tool("tool-1", "a", outcome: "error"),
            Fx.Tool("tool-2", "b", outcome: "error"),
            Fx.Tool("tool-3", "c", outcome: "error")
        });
        Assert.Equal("LIMIT_GROUPS", Assert.Single(limitResult.Findings).DiagnosticCode);
        Assert.True(limitResult.Counters.LimitReached > 0);
    }

    [Fact]
    public void Compare_inSet_exists_logical_operators_work_on_typed_facts()
    {
        var when = All(
            "{\"eventType\":\"ToolCallFact\"}",
            Compare("toolName", "eq", "\"ask_user_question\""),
            Compare("outcome", "ne", "\"allow\""),
            Compare("outcome", "in", "\"error\""),
            Compare("leaderEpoch", "gt", "1"),
            Compare("leaderEpoch", "gte", "2"),
            Compare("leaderEpoch", "lt", "3"),
            Compare("leaderEpoch", "lte", "2"),
            Compare("toolName", "startsWith", "\"ask_\""),
            Compare("toolName", "endsWith", "\"_question\""),
            Compare("toolName", "contains", "\"user\""),
            "{\"inSet\":{\"field\":\"toolCategory\",\"values\":[\"dmt\",\"team-reply\"]}}",
            "{\"not\":{\"inSet\":{\"field\":\"toolCategory\",\"values\":[\"shell\",\"web\"]}}}",
            "{\"exists\":{\"field\":\"decisionId\"}}",
            "{ \"any\": [ " + Compare("outcome", "eq", "\"allow\"") + ", " + Compare("outcome", "eq", "\"error\"") + " ] }"
        );
        var rule = RuleJson("rule-operators", when, emitExtra: "\"params\": { \"n\": 2 }");
        var fact = Fx.Tool("tool-1", "ask_user_question", "dmt", "error", at: Fx.T0, decisionId: "dec-1", actorRole: "leader", attempts: 2);
        fact = fact with { LeaderEpoch = 2 };
        var result = Eval(rule, new FactBase[] { fact });
        var finding = Assert.Single(result.Findings);
        Assert.Equal("hit", finding.Verdict);
        Assert.Equal("error", Fx.Tool("tool-x", "dmt", outcome: "error").Outcome);
    }

    [Fact]
    public void Aggregate_nodes_cover_count_sum_avg_min_max_groupBy_and_missing_fields()
    {
        var facts = new FactBase[]
        {
            Fx.Tool("tool-1", "toolA", outcome: "error", at: Fx.T0) with { LeaderEpoch = 2 },
            Fx.Tool("tool-2", "toolA", outcome: "error", at: Fx.T0 + 1) with { LeaderEpoch = 3 },
            Fx.Tool("tool-3", "toolB", outcome: "error", at: Fx.T0 + 2) with { LeaderEpoch = 4 },
            Fx.Tool("tool-4", "toolB", outcome: "error", at: Fx.T0 + 3) with { LeaderEpoch = 5 }
        };
        var now = Fx.T0 + 1000;
        var window = "\"window\": { \"select\": \"atMs\", \"ms\": 10000 },";
        string Agg(string fn, string? field, string op, string value) => RuleJson(("rule-" + fn + (field == null ? "-all" : "-" + field)).ToLowerInvariant(), "{ \"aggregate\": { \"fn\": \"" + fn + "\"" + (field is null ? "" : ", \"field\": \"" + field + "\"") + ", \"op\": \"" + op + "\", \"value\": " + value + " } }", extraRoot: window, emitExtra: "\"params\": { \"x\": 1 }");

        Assert.Equal("hit", Assert.Single(Eval(Agg("count", null, "gte", "4"), facts, now).Findings).Verdict);
        Assert.Empty(Eval(Agg("count", null, "gte", "5"), facts, now).Findings);
        Assert.Equal(14m, Assert.Single(Eval(Agg("sum", "leaderEpoch", "gte", "14"), facts, now).Findings).Measured!.Value);
        Assert.Equal(3.5m, Assert.Single(Eval(Agg("avg", "leaderEpoch", "gte", "3.5"), facts, now).Findings).Measured!.Value);
        Assert.Equal(2m, Assert.Single(Eval(Agg("min", "leaderEpoch", "lte", "2"), facts, now).Findings).Measured!.Value);
        Assert.Equal(5m, Assert.Single(Eval(Agg("max", "leaderEpoch", "eq", "5"), facts, now).Findings).Measured!.Value);
        var grouped = Eval(Agg("sum", "leaderEpoch", "gte", "15"), facts, now);
        Assert.Empty(grouped.Findings);
        var groupedRule = RuleJson("rule-sum-group", "{ \"aggregate\": { \"fn\": \"sum\", \"field\": \"leaderEpoch\", \"groupBy\": [\"toolName\"], \"op\": \"gte\", \"value\": 7 } }", extraRoot: window, emitExtra: "\"params\": { \"x\": 1 }");
        var groupedResult = Eval(groupedRule, facts, now);
        var groupedFinding = Assert.Single(groupedResult.Findings);
        Assert.Equal("hit", groupedFinding.Verdict);
        Assert.Equal(9m, groupedFinding.Measured!.Value);
        Assert.Contains("tool-3", groupedFinding.EvidenceRefs);

        var withMissing = new FactBase[]
        {
            Fx.Tool("tool-1", "toolA", outcome: "error", at: Fx.T0) with { LeaderEpoch = 100 },
            Fx.Tool("tool-2", "toolA", outcome: "error", at: Fx.T0 + 1)
        };
        var missing = Eval(Agg("max", "leaderEpoch", "gte", "50"), withMissing, now);
        Assert.Equal("not_evaluated", Assert.Single(missing.Findings).Verdict);
    }

    [Fact]
    public void Consecutive_node_orders_runs_resets_on_gap_and_reports_count()
    {
        var rule = RuleJson("rule-consecutive", "{ \"consecutive\": { \"field\": \"outcome\", \"equals\": \"error\", \"count\": 2 } }", extraRoot: "\"window\": { \"select\": \"atMs\", \"ms\": 10000 }, \"groupBy\": [\"sessionId\"],", emitExtra: "\"params\": { \"x\": 1 }");
        var facts = new FactBase[]
        {
            Fx.Tool("tool-1", "toolA", outcome: "error", at: Fx.T0),
            Fx.Tool("tool-2", "toolA", outcome: "error", at: Fx.T0 + 1000),
            Fx.Tool("tool-3", "toolA", outcome: "allow", at: Fx.T0 + 2000),
            Fx.Tool("tool-4", "toolA", outcome: "error", at: Fx.T0 + 3000)
        };
        var result = Eval(rule, facts, Fx.T0 + 5000);
        var finding = Assert.Single(result.Findings);
        Assert.Equal("hit", finding.Verdict);
        Assert.Equal(2, finding.Measured!.Value);
        Assert.Equal(2, finding.ConsecutiveCount);
        Assert.Equal(new[] { "tool-1", "tool-2" }, finding.EvidenceRefs);
        var count3 = Fx.Compile(rule.Replace("\"count\": 2", "\"count\": 3"));
        Assert.Empty(RuleEvaluator.Evaluate(rule3Rules(), Fx.Snapshot(facts), new TimeProviderSnapshot { NowMs = Fx.T0 + 5000 }).Findings);

        static RuleSetSnapshot rule3Rules() => Fx.Compile(RuleJson("rule-consecutive-3", "{ \"consecutive\": { \"field\": \"outcome\", \"equals\": \"error\", \"count\": 3 } }", extraRoot: "\"window\": { \"select\": \"atMs\", \"ms\": 10000 }, \"groupBy\": [\"sessionId\"],", emitExtra: "\"params\": { \"x\": 1 }"));
        var missingRule = RuleJson("rule-consecutive-missing", "{ \"consecutive\": { \"field\": \"decisionId\", \"equals\": \"E1\", \"count\": 2 } }", extraRoot: "\"window\": { \"select\": \"atMs\", \"ms\": 10000 }, \"groupBy\": [\"sessionId\"],", emitExtra: "\"params\": { \"x\": 1 }");
        var missing = Eval(missingRule, new FactBase[]
        {
            Fx.Tool("tool-1", outcome: "error", decisionId: "E1", at: Fx.T0),
            Fx.Tool("tool-2", outcome: "error", decisionId: "E1", at: Fx.T0 + 1),
            Fx.Tool("tool-3", outcome: "error", at: Fx.T0 + 2)
        }, Fx.T0 + 100);
        Assert.Equal("hit", Assert.Single(missing.Findings).Verdict);
    }

    [Fact]
    public void Basic_permission_guard_and_generated_permission_rule()
    {
        var rule = BuiltInRules.Json(BuiltInRules.GuardBasicPermissionId);
        var hit = Eval(rule, new FactBase[] { Fx.Authority("member", false), Fx.Tool("tool-1", "mystery", category: "unknown", outcome: "allow") });
        var finding = Assert.Single(hit.Findings);
        Assert.Equal("hit", finding.Verdict);
        Assert.Equal("high", finding.Severity);
        Assert.Equal("deny", finding.Effect);
        Assert.Equal("GUARD_BASIC_PERMISSION", finding.ReasonCode);
        Assert.Equal("GUARD_BASIC_PERMISSION", finding.MessageCode);
        Assert.Equal(0, Eval(rule, new FactBase[] { Fx.Authority("leader", false), Fx.Tool("tool-1", "mystery", category: "other", outcome: "allow") }).Findings.Count);
        Assert.Empty(Eval(rule, new FactBase[] { Fx.Authority("member", false), Fx.Tool("tool-1", "dsh_test", category: "dmt", outcome: "allow") }).Findings);
        var missingRole = Eval(rule, new FactBase[] { Fx.Tool("tool-1", "mystery", category: "other", outcome: "allow") });
        Assert.Equal("not_evaluated", Assert.Single(missingRole.Findings).Verdict);
        Assert.Contains(missingRole.Diagnostics, d => d.Code == "NOT_EVALUATED_FAIL_CLOSED");

        var generated = BuiltInRules.BasicPermissionRuleJson("guard-basic-bash", "bash", new[] { "leader" });
        var generatedRules = Fx.Compile(generated);
        var deny = Eval(generated, new FactBase[] { Fx.Authority("member", false), Fx.Tool("tool-1", "bash", category: "dmt", outcome: "allow") }, rules: generatedRules);
        Assert.Equal("hit", Assert.Single(deny.Findings).Verdict);
        var allow = Eval(generated, new FactBase[] { Fx.Authority("leader", false), Fx.Tool("tool-1", "bash", category: "dmt", outcome: "allow") }, rules: generatedRules);
        Assert.Empty(allow.Findings);
        var unknown = Eval(generated, new FactBase[] { Fx.Tool("tool-1", "bash", category: "dmt", outcome: "allow") }, rules: generatedRules);
        Assert.Equal("not_evaluated", Assert.Single(unknown.Findings).Verdict);
    }

    [Fact]
    public void Turn_source_unknown_builtin_and_domain_facts_with_feed_seq()
    {
        var turnRule = BuiltInRules.Json(BuiltInRules.TurnSourceUnknownId);
        var hit = Eval(turnRule, new FactBase[] { Fx.Turn("turn-1", "closed", "unknown") });
        var finding = Assert.Single(hit.Findings);
        Assert.Equal("audit", finding.Effect);
        Assert.Equal("TURN_SOURCE_UNKNOWN", finding.MessageCode);
        Assert.True(AuditTemplates.Render(finding.TemplateId, "1.0.0", finding.TypedParams).Ok);
        Assert.Empty(Eval(turnRule, new FactBase[] { Fx.Turn("turn-1", "closed", "user") }).Findings);

        var domainRule = RuleJson("rule-domain-status", Compare("payload.status", "eq", "\"inprocess\""), scope: "[\"DomainFact\"]", emitExtra: "\"params\": { \"x\": 1 }");
        var domainCompile = RuleSetCompiler.Compile("r-domain", new[] { domainRule });
        Assert.False(domainCompile.Ok);
        Assert.Contains(domainCompile.Diagnostics, d => d.Code == "UNKNOWN_FACT_TYPE" && d.Pointer == "/0/scope/factTypes");
    }

    [Fact]
    public void Shadow_cooldown_versioning_and_state_reset_are_pure_state_transitions()
    {
        var shadowRule = RuleJson("rule-shadow", Compare("outcome", "eq", "\"error\""), shadow: true, emitExtra: "\"params\": { \"x\": 1 }");
        var facts = new FactBase[] { Fx.Tool("tool-1", outcome: "error", at: Fx.T0) };
        var shadow = Eval(shadowRule, facts);
        Assert.Empty(shadow.Findings);
        var shadowFinding = Assert.Single(shadow.ShadowFindings);
        Assert.True(shadowFinding.Shadow);
        Assert.Equal("shadow_hit", shadowFinding.Verdict);
        Assert.Equal(1, shadow.Counters.ShadowHits);
        Assert.Empty(shadow.NextState.Entries);
        var promotedRule = RuleJson("rule-shadow", Compare("outcome", "eq", "\"error\""), shadow: false, emitExtra: "\"params\": { \"x\": 1 }");
        var online = Eval(promotedRule, facts);
        Assert.Equal("hit", Assert.Single(online.Findings).Verdict);

        var cooldownRule = RuleJson("rule-cooldown", Compare("outcome", "eq", "\"error\""), emitExtra: "\"params\": { \"x\": 1 }, \"cooldownMs\": 1000", version: "1.0.0");
        var first = Eval(cooldownRule, facts, now: Fx.T0 + 5000);
        Assert.Equal("hit", Assert.Single(first.Findings).Verdict);
        Assert.True(first.NextState.Entries.ContainsKey("rule-cooldown|"));
        var suppressed = Eval(cooldownRule, facts, now: Fx.T0 + 5500, state: first.NextState);
        var suppressedFinding = Assert.Single(suppressed.Findings);
        Assert.Equal("suppressed", suppressedFinding.Verdict);
        Assert.Equal("suppressed", suppressedFinding.Status);
        Assert.Equal("cooldown", suppressedFinding.Suppression);
        Assert.Equal(1, suppressed.Counters.Suppressed);
        var afterCooldown = Eval(cooldownRule, facts, now: Fx.T0 + 6000, state: suppressed.NextState);
        Assert.Equal("hit", Assert.Single(afterCooldown.Findings).Verdict);
        var version2 = cooldownRule.Replace("\"ruleVersion\": \"1.0.0\"", "\"ruleVersion\": \"2.0.0\"");
        var afterVersion = Eval(version2, facts, now: Fx.T0 + 5100, state: first.NextState);
        Assert.Equal("hit", Assert.Single(afterVersion.Findings).Verdict);
        var policyB = Eval(cooldownRule, facts, now: Fx.T0 + 5100, state: first.NextState, options: new EvaluationOptions { PolicyRevision = "pol-2" });
        Assert.Equal("hit", Assert.Single(policyB.Findings).Verdict);
    }

    [Fact]
    public void Golden_replay_shuffle_and_finding_identity_are_deterministic()
    {
        var rule = BuiltInRules.Json(BuiltInRules.ToolFailureWindowId);
        var facts = new List<FactBase>
        {
            Fx.Tool("tool-1", "dsh_test", outcome: "error", at: Fx.T0),
            Fx.Tool("tool-2", "dsh_test", outcome: "deny", at: Fx.T0 + 1000),
            Fx.Tool("tool-3", "dsh_test", outcome: "error", at: Fx.T0 + 2000),
            Fx.Authority("leader", false)
        };
        var now = Fx.T0 + 5000;
        var rules = Fx.Compile(rule);
        var baseline = RuleEvaluator.Evaluate(rules, Fx.Snapshot(facts.ToArray()), new TimeProviderSnapshot { NowMs = now });
        var second = RuleEvaluator.Evaluate(rules, Fx.Snapshot(facts.ToArray()), new TimeProviderSnapshot { NowMs = now });
        var shuffled = RuleEvaluator.Evaluate(rules, Fx.Snapshot(facts.AsEnumerable().Reverse().ToArray()), new TimeProviderSnapshot { NowMs = now });
        Assert.Equal(AuditJson.Serialize(baseline.Findings), AuditJson.Serialize(second.Findings));
        Assert.Equal(AuditJson.Serialize(baseline.Findings), AuditJson.Serialize(shuffled.Findings));
        Assert.Equal(AuditJson.Serialize(baseline.Counters), AuditJson.Serialize(shuffled.Counters));
        var finding = Assert.Single(baseline.Findings);
        Assert.StartsWith("finding-", finding.FindingId);
        Assert.Equal("finding-" + finding.FindingId["finding-".Length..], shuffled.Findings[0].FindingId);
        Assert.Equal(finding.DedupeKey, shuffled.Findings[0].DedupeKey);
        Assert.Equal(Fx.T0, finding.OccurredAtMs);
        Assert.Equal(now, finding.CreatedAtMs);
        Assert.Equal("snap-1", JsonDocument.Parse(AuditJson.Serialize(finding.Subject)).RootElement.GetProperty("snapshotRevision").GetString());
        Assert.DoesNotContain("rawArgs", AuditJson.Serialize(finding));
    }

    [Fact]
    public void Fuzz_compiler_and_engine_never_throw_and_only_valid_findings_emerge()
    {
        var random = new Random(20261224);
        var fields = new[] { "toolName", "toolCategory", "role", "outcome", "phase", "sessionId", "attempts", "unknownField", "payload.__proto__.x" };
        var ops = new[] { "eq", "ne", "gt", "gte", "lt", "lte", "contains", "startsWith", "endsWith", "in", "regex", "eval" };
        var values = new[] { "\"x\"", "\"error\"", "1", "true", "null", "{}" };
        var validRules = 0;
        for (var i = 0; i < 160; i++)
        {
            var field = fields[random.Next(fields.Length)];
            var op = ops[random.Next(ops.Length)];
            var value = values[random.Next(values.Length)];
            var node = random.Next(5) switch
            {
                0 => "{\"compare\":{\"field\":\"" + field + "\",\"op\":\"" + op + "\",\"value\":" + value + "}}",
                1 => "{\"all\":[{\"eventType\":\"ToolCallFact\"},{\"inSet\":{\"field\":\"" + field + "\",\"values\":[ \"x\", 1 ]}}]}",
                2 => "{\"eval\":\"1+1\"}",
                3 => "{\"count\":{\"where\":{\"compare\":{\"field\":\"outcome\",\"op\":\"eq\",\"value\":\"error\"}},\"op\":\"gte\",\"value\":" + random.Next(0, 4) + "}}",
                _ => "{\"not\":{\"exists\":{\"field\":\"" + field + "\"}}}"
            };
            var id = "fuzz-" + i.ToString("D3");
            var rule = RuleJson(id, node, extraRoot: "\"window\": { \"select\": \"atMs\", \"ms\": 1000 }, \"groupBy\": [\"sessionId\"],", emitExtra: "\"params\": { \"x\": 1 }");
            var result = RuleSetCompiler.Compile("fuzz", new[] { rule });
            if (!result.Ok) continue;
            validRules++;
            var facts = new FactBase[] { Fx.Tool("fuzz-tool-1", "ask_user_question", "dmt", "error", at: Fx.T0), Fx.Tool("fuzz-tool-2", "dsh_test", "dmt", "allow", at: Fx.T0 + 1), Fx.Authority("leader", false) };
            var evaluated = RuleEvaluator.Evaluate(result.Snapshot!, Fx.Snapshot(facts), new TimeProviderSnapshot { NowMs = Fx.T0 + 5000 });
            foreach (var finding in evaluated.Findings.Concat(evaluated.ShadowFindings))
            {
                var valid = FieldRegistry.ValidateFinding(finding);
                Assert.True(valid.Valid, string.Join("; ", valid.Errors.Select(e => e.ToString())));
            }
            var again = RuleEvaluator.Evaluate(result.Snapshot!, Fx.Snapshot(facts), new TimeProviderSnapshot { NowMs = Fx.T0 + 5000 });
            Assert.Equal(AuditJson.Serialize(evaluated.Findings), AuditJson.Serialize(again.Findings));
        }
        Assert.True(validRules > 10);
    }

    [Fact]
    public void Basic_performance_window_evaluation_over_thousand_facts()
    {
        var facts = Enumerable.Range(0, 1000).Select(i => (FactBase)Fx.Tool("bulk-" + i, "dsh_test", outcome: i % 2 == 0 ? "error" : "allow", at: Fx.T0 + i)).ToArray();
        var snapshot = Fx.Snapshot(facts);
        var rules = Fx.Compile(BuiltInRules.Json(BuiltInRules.ToolFailureWindowId));
        var sw = Stopwatch.StartNew();
        var result = RuleEvaluator.Evaluate(rules, snapshot, new TimeProviderSnapshot { NowMs = Fx.T0 + 2000 });
        sw.Stop();
        var finding = Assert.Single(result.Findings);
        Assert.Equal(500, finding.Measured!.Value);
        Assert.True(sw.ElapsedMilliseconds < 5000, $"evaluation took {sw.ElapsedMilliseconds} ms");
    }
}
