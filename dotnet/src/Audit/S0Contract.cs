using System.Text.RegularExpressions;

namespace DshMossTeam.Audit;

public static class S0Contract
{
    public static readonly IReadOnlySet<string> RuleScopeFactTypes = new HashSet<string>(StringComparer.Ordinal)
    {
        nameof(SessionFact),
        nameof(TurnFact),
        nameof(ToolCallFact),
        nameof(DecisionRecord),
        nameof(AuditFinding),
        nameof(BoardFact),
        nameof(TeamRosterFact),
        nameof(PatrolFact),
        nameof(DiscussionFact),
        nameof(AuthorityContextFact)
    };

    private static readonly Regex RuleFieldPattern = new(
        "^(eventType|type|sourceKind|toolName|toolCategory|role|outcome|phase|actor\\.(kind|id|role)|teamId|sessionId|turnId|commandId|decisionId|policyOutcome|authoritySeq|leaderEpoch|contextFlags\\.[A-Za-z][A-Za-z0-9_]{0,40}|payload(\\.[A-Za-z][A-Za-z0-9_]{0,40}){1,4})$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    public static bool IsRuleFieldAllowed(string field)
    {
        return !string.IsNullOrEmpty(field) && field.Length <= 128 && RuleFieldPattern.IsMatch(field);
    }
}
