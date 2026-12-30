using System.Text.Json;

namespace DshMossTeam.Audit;

public static class BuiltInRules
{
    public const string GuardLeaderAskNonCoopId = "guard-leader-ask-non-coop";
    public const string GuardBasicPermissionId = "guard-basic-permission";
    public const string ToolFailureWindowId = "tool-failure-window";
    public const string TurnSourceUnknownId = "turn-source-unknown";
    public const string AuditDiscussionAwaitingLeaderId = "audit-discussion-awaiting-leader";
    public const string DiscussionStateId = "discussion-state";
    public const string DiscussionStateLegacyMigrationId = "discussion.state";

    private static readonly IReadOnlyDictionary<string, string> Catalog = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        [GuardLeaderAskNonCoopId] = """
        {
          "ruleId": "guard-leader-ask-non-coop",
          "ruleVersion": "1.0.0",
          "title": "Leader must not ask tool in non-coop mode",
          "scope": { "factTypes": ["ToolCallFact"] },
          "when": {
            "all": [
              { "eventType": "ToolCallFact" },
              { "compare": { "field": "toolName", "op": "eq", "value": "ask_user_question" } },
              { "compare": { "field": "role", "op": "eq", "value": "leader" } },
              { "compare": { "field": "contextFlags.coop", "op": "eq", "value": false } }
            ]
          },
          "emit": {
            "severity": "medium",
            "messageCode": "GUARD_LEADER_ASK_NON_COOP",
            "templateId": "guard.leader.ask.noncoop",
            "effect": "deny",
            "params": { "tool": "ask_user_question" }
          },
          "fallback": { "onMissingFields": "not_evaluated", "onError": "fail_closed" },
          "shadow": false,
          "enabled": true,
          "limits": { "maxDepth": 8, "maxNodes": 32, "maxFindingsPerEval": 5 }
        }
        """,
        [GuardBasicPermissionId] = """
        {
          "ruleId": "guard-basic-permission",
          "ruleVersion": "1.0.0",
          "title": "Unknown or other tool categories require leader or system authority",
          "scope": { "factTypes": ["ToolCallFact"] },
          "when": {
            "all": [
              { "eventType": "ToolCallFact" },
              { "inSet": { "field": "toolCategory", "values": ["unknown", "other"] } },
              { "not": { "inSet": { "field": "role", "values": ["leader", "system"] } } }
            ]
          },
          "emit": {
            "severity": "high",
            "messageCode": "GUARD_BASIC_PERMISSION",
            "templateId": "guard.basic.permission",
            "effect": "deny",
            "params": { "tool": "unknown-or-other", "policy": "basic-unknown-tool" }
          },
          "fallback": { "onMissingFields": "not_evaluated", "onError": "fail_closed" },
          "shadow": false,
          "enabled": true
        }
        """,
        [ToolFailureWindowId] = """
        {
          "ruleId": "tool-failure-window",
          "ruleVersion": "1.0.0",
          "title": "Three or more tool failures in a rolling fifteen minute window",
          "scope": { "factTypes": ["ToolCallFact"] },
          "when": {
            "count": {
              "where": { "inSet": { "field": "outcome", "values": ["error", "deny"] } },
              "op": "gte",
              "value": 3
            }
          },
          "window": { "select": "atMs", "ms": 900000 },
          "groupBy": ["sessionId", "toolName"],
          "emit": {
            "severity": "high",
            "messageCode": "TOOL_FAILURE_WINDOW",
            "templateId": "audit.tool.failure.window",
            "effect": "warn",
            "params": { "windowMs": 900000 }
          },
          "fallback": { "onMissingFields": "warn", "onError": "observe" },
          "shadow": false,
          "enabled": true
        }
        """,
        [TurnSourceUnknownId] = """
        {
          "ruleId": "turn-source-unknown",
          "ruleVersion": "1.0.0",
          "title": "Turn source is unknown and needs audit review",
          "scope": { "factTypes": ["TurnFact"] },
          "when": {
            "all": [
              { "eventType": "TurnFact" },
              { "compare": { "field": "sourceKind", "op": "eq", "value": "unknown" } }
            ]
          },
          "emit": {
            "severity": "low",
            "messageCode": "TURN_SOURCE_UNKNOWN",
            "templateId": "audit.turn.source.unknown",
            "effect": "audit",
            "params": { "sourceKind": "unknown" }
          },
          "fallback": { "onMissingFields": "not_evaluated", "onError": "observe" },
          "shadow": false,
          "enabled": true
        }
        """,
        [AuditDiscussionAwaitingLeaderId] = """
        {
          "ruleId": "audit-discussion-awaiting-leader",
          "ruleVersion": "1.0.0",
          "title": "Leader has an active discussion round awaiting leader decisions",
          "scope": { "factTypes": ["DiscussionFact"] },
          "when": {
            "all": [
              { "eventType": "DiscussionFact" },
              { "compare": { "field": "DiscussionFact.role", "op": "eq", "value": "leader" } },
              { "compare": { "field": "DiscussionFact.discussion.available", "op": "eq", "value": true } },
              { "compare": { "field": "DiscussionFact.discussion.hasActiveRound", "op": "eq", "value": true } },
              { "compare": { "field": "DiscussionFact.discussion.total", "op": "gt", "value": 0 } },
              { "compare": { "field": "DiscussionFact.discussion.pending", "op": "eq", "value": 0 } },
              { "compare": { "field": "DiscussionFact.discussion.awaitingLeader", "op": "gt", "value": 0 } }
            ]
          },
          "emit": {
            "severity": "medium",
            "messageCode": "AUDIT_DISCUSSION_AWAITING_LEADER",
            "templateId": "audit.discussion.awaiting.leader",
            "effect": "remind"
          },
          "fallback": { "onMissingFields": "not_evaluated", "onError": "observe" },
          "shadow": false,
          "enabled": true
        }
        """,
        [DiscussionStateId] = """
        {
          "ruleId": "discussion-state",
          "ruleVersion": "1.0.0",
          "title": "Active discussion round state observation",
          "scope": { "factTypes": ["DiscussionFact"] },
          "when": {
            "all": [
              { "eventType": "DiscussionFact" },
              { "compare": { "field": "DiscussionFact.discussion.available", "op": "eq", "value": true } },
              { "compare": { "field": "DiscussionFact.discussion.hasActiveRound", "op": "eq", "value": true } },
              { "compare": { "field": "DiscussionFact.discussion.total", "op": "gt", "value": 0 } }
            ]
          },
          "emit": {
            "severity": "low",
            "messageCode": "AUDIT_DISCUSSION_STATE",
            "templateId": "audit.discussion.state",
            "effect": "remind"
          },
          "fallback": { "onMissingFields": "not_evaluated", "onError": "observe" },
          "shadow": false,
          "enabled": true
        }
        """
    };

    public static IReadOnlyList<string> RuleIds => Catalog.Keys.OrderBy(x => x, StringComparer.Ordinal).ToArray();
    public static IReadOnlyList<string> AllJson() => Catalog.Values.ToArray();
    public static string Json(string ruleId) => Catalog.TryGetValue(ruleId, out var json) ? json : throw new KeyNotFoundException(ruleId);

    public static string BasicPermissionRuleJson(string ruleId, string toolName, IEnumerable<string> allowedRoles)
    {
        var roleArray = allowedRoles.ToArray();
        var document = new
        {
            ruleId,
            ruleVersion = "1.0.0",
            title = $"Basic permission for {toolName}",
            scope = new { factTypes = new[] { nameof(ToolCallFact) } },
            when = new
            {
                all = new object[]
                {
                    new { eventType = nameof(ToolCallFact) },
                    new { compare = new { field = "toolName", op = "eq", value = toolName } },
                    new { not = new { inSet = new { field = "role", values = roleArray } } }
                }
            },
            emit = new
            {
                severity = "high",
                messageCode = "GUARD_BASIC_PERMISSION",
                templateId = "guard.basic.permission",
                effect = "deny",
                @params = new Dictionary<string, object> { ["tool"] = toolName }
            },
            fallback = new { onMissingFields = "not_evaluated", onError = "fail_closed" },
            shadow = false,
            enabled = true
        };
        return JsonSerializer.Serialize(document, AuditJson.Options);
    }
}
