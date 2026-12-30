using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Platform;

namespace DshMossTeam.Hooks;

public sealed record ContextPruneRule(string Tool, int Turns);
public sealed record ContextPrunePolicy(int DefaultTurns, IReadOnlyList<ContextPruneRule> Rules, long Revision, IReadOnlyList<string> Warnings)
{
    public const int HardDefaultTurns = 5;
    public static readonly IReadOnlyList<string> SnapshotTools = ["dmt_summary", "dmt_list", "dmt_detail", "dmt_archivable", "dmt_board_maintain"];
    public static readonly string FacetKey = "contextPrune";
    public static readonly string PlaceholderTemplate = "moss.pruned.tool-result.v1";

    public static ContextPrunePolicy Defaults => new(HardDefaultTurns, SnapshotTools.Select(tool => new ContextPruneRule(tool, 1)).ToList(), 0, []);

    public static ContextPrunePolicy FromSnapshot(AuthoritySnapshot? snapshot)
    {
        if (snapshot is null || snapshot.Facets is null || !snapshot.Facets.TryGetValue(FacetKey, out var raw) || string.IsNullOrWhiteSpace(raw)) return Defaults;
        return Parse(raw, Defaults);
    }

    public static ContextPrunePolicy Parse(string? json, ContextPrunePolicy? fallback = null)
    {
        var baselines = fallback ?? Defaults;
        var warnings = new List<string>();
        if (string.IsNullOrWhiteSpace(json)) return baselines;
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) { warnings.Add("contextPrune policy must be an object"); return baselines; }
            var defaultTurns = baselines.DefaultTurns;
            if (root.TryGetProperty("defaultTurns", out var dt) && dt.ValueKind == JsonValueKind.Number && dt.TryGetInt32(out var parsedDefault) && parsedDefault >= 0 && parsedDefault <= 1000) defaultTurns = parsedDefault;
            else if (root.TryGetProperty("defaultTurns", out _)) warnings.Add("contextPrune.defaultTurns must be an integer 0..1000; keeping previous value");
            var rules = new List<ContextPruneRule>();
            if (root.TryGetProperty("rules", out var rulesEl) && rulesEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in rulesEl.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.Object) { warnings.Add("contextPrune rule must be an object"); continue; }
                    var tool = item.TryGetProperty("tool", out var t) && t.ValueKind == JsonValueKind.String ? (t.GetString() ?? "").Trim() : "";
                    var turns = 0;
                    var turnsOk = item.TryGetProperty("turns", out var turnsEl) && turnsEl.ValueKind == JsonValueKind.Number && turnsEl.TryGetInt32(out turns) && turns >= 0 && turns <= 1000;
                    if (tool.Length == 0 || tool.Length > 64 || tool.Any(c => !(char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '.' or '*')) || !turnsOk)
                    {
                        warnings.Add("contextPrune rule invalid; ignored");
                        continue;
                    }
                    if (rules.Any(r => string.Equals(r.Tool, tool, StringComparison.Ordinal))) rules.RemoveAll(r => string.Equals(r.Tool, tool, StringComparison.Ordinal));
                    rules.Add(new ContextPruneRule(tool, turns));
                }
            }
            else if (root.TryGetProperty("rules", out _)) warnings.Add("contextPrune.rules must be an array; keeping previous rules");
            if (rules.Count == 0 && baselines.Rules.Count > 0 && root.TryGetProperty("rules", out var existing) && existing.ValueKind == JsonValueKind.Array) rules = baselines.Rules.ToList();
            var revision = root.TryGetProperty("revision", out var rev) && rev.ValueKind == JsonValueKind.Number && rev.TryGetInt64(out var parsedRevision) ? parsedRevision : baselines.Revision;
            return new ContextPrunePolicy(defaultTurns, rules, revision, warnings);
        }
        catch (JsonException)
        {
            warnings.Add("contextPrune policy JSON invalid; using defaults");
            return baselines with { Warnings = warnings };
        }
    }

    public int TurnsFor(string? toolName)
    {
        var name = (toolName ?? "").Trim();
        if (name.Length == 0) return DefaultTurns;
        foreach (var rule in Rules)
        {
            if (rule.Tool.EndsWith("*", StringComparison.Ordinal) && rule.Tool.Length > 1)
            {
                if (name.StartsWith(rule.Tool[..^1], StringComparison.Ordinal)) return rule.Turns;
            }
            else if (string.Equals(rule.Tool, name, StringComparison.Ordinal)) return rule.Turns;
        }
        return DefaultTurns;
    }

    public string ToJson(long revision) => JsonSerializer.Serialize(new { defaultTurns = DefaultTurns, rules = Rules.Select(r => new { tool = r.Tool, turns = r.Turns }).ToArray(), revision });
}

public sealed record ContextPruneCandidate(string Ref, string ToolName, int ProducedTurn, int? SizeBytes, string? MessageId);
public sealed record ContextPruneItem(string Ref, string ToolName, int ProducedTurn, int AgeTurns, int KeepTurns, string Action);
public sealed class ContextPruneDecision
{
    public string DecisionId { get; init; } = "";
    public string TeamId { get; init; } = "";
    public string SessionId { get; init; } = "";
    public string Role { get; init; } = "";
    public string? MemberId { get; init; }
    public long TurnId { get; init; }
    public long DecidedAtMs { get; init; }
    public long PolicyRevision { get; init; }
    public int DefaultTurns { get; init; }
    public string PlaceholderTemplate { get; init; } = ContextPrunePolicy.PlaceholderTemplate;
    public int PlaceholderVersion { get; init; } = 1;
    public List<ContextPruneItem> Items { get; init; } = [];
    public List<string> Reasons { get; init; } = [];
    public int PruneCount => Items.Count(i => i.Action == "prune");
}

/// <summary>Bounded, idempotent per-team record of Orleans prune decisions (who/when/refs/policy revision/reason).</summary>
public static class ContextPruneLedger
{
    private const int MaxPerTeam = 256;
    private static readonly ConcurrentDictionary<string, Ledger> Teams = new(StringComparer.Ordinal);
    private sealed class Ledger { public readonly object Gate = new(); public readonly List<ContextPruneDecision> Items = new(); }

    public static ContextPruneDecision Record(ContextPruneDecision decision)
    {
        var ledger = Teams.GetOrAdd(decision.TeamId, _ => new Ledger());
        lock (ledger.Gate)
        {
            var existing = ledger.Items.FirstOrDefault(d => string.Equals(d.DecisionId, decision.DecisionId, StringComparison.Ordinal));
            if (existing is not null) return existing;
            ledger.Items.Add(decision);
            if (ledger.Items.Count > MaxPerTeam) ledger.Items.RemoveRange(0, ledger.Items.Count - MaxPerTeam);
            return decision;
        }
    }

    public static ContextPruneDecision? Find(string teamId, string decisionId)
    {
        if (!Teams.TryGetValue(teamId, out var ledger)) return null;
        lock (ledger.Gate) return ledger.Items.FirstOrDefault(d => string.Equals(d.DecisionId, decisionId, StringComparison.Ordinal));
    }

    public static IReadOnlyList<ContextPruneDecision> Recent(string teamId, int limit = 50)
    {
        if (!Teams.TryGetValue(teamId, out var ledger)) return [];
        lock (ledger.Gate) return ledger.Items.TakeLast(Math.Clamp(limit, 1, MaxPerTeam)).Reverse().ToList();
    }

    public static void ResetForTests() => Teams.Clear();
}

public static class ContextPruneEngine
{
    public static ContextPruneDecision? TryParse(string? argumentsJson, long turnId, out List<string> parseErrors)
    {
        parseErrors = [];
        if (string.IsNullOrWhiteSpace(argumentsJson)) { parseErrors.Add("missing arguments"); return null; }
        try
        {
            using var doc = JsonDocument.Parse(argumentsJson);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) { parseErrors.Add("arguments must be an object"); return null; }
            var turn = turnId;
            if (root.TryGetProperty("turn", out var turnEl) && turnEl.ValueKind == JsonValueKind.Number && turnEl.TryGetInt64(out var parsedTurn) && parsedTurn >= 0) turn = parsedTurn; else parseErrors.Add("turn missing or invalid; using callId hash");
            var candidates = new List<ContextPruneCandidate>();
            if (root.TryGetProperty("candidates", out var arr) && arr.ValueKind == JsonValueKind.Array)
            {
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var item in arr.EnumerateArray())
                {
                    if (candidates.Count >= 512) break;
                    if (item.ValueKind != JsonValueKind.Object) { parseErrors.Add("candidate must be object"); continue; }
                    var reference = item.TryGetProperty("ref", out var r) && r.ValueKind == JsonValueKind.String ? (r.GetString() ?? "") : "";
                    var tool = item.TryGetProperty("toolName", out var t) && t.ValueKind == JsonValueKind.String ? (t.GetString() ?? "") : "";
                    var produced = 0;
                    var producedOk = item.TryGetProperty("producedTurn", out var p) && p.ValueKind == JsonValueKind.Number && p.TryGetInt32(out produced) && produced >= 0;
                    if (reference.Length == 0 || reference.Length > 160 || reference.Any(char.IsControl) || !seen.Add(reference) || tool.Length == 0 || tool.Length > 64 || !producedOk)
                    {
                        parseErrors.Add("candidate invalid or duplicate; ignored");
                        continue;
                    }
                    int? size = item.TryGetProperty("sizeBytes", out var sz) && sz.ValueKind == JsonValueKind.Number && sz.TryGetInt32(out var s) && s >= 0 ? s : null;
                    string? messageId = item.TryGetProperty("messageId", out var mi) && mi.ValueKind == JsonValueKind.String ? mi.GetString() : null;
                    candidates.Add(new ContextPruneCandidate(reference, tool, produced, size, messageId));
                }
            }
            else { parseErrors.Add("candidates missing; nothing to prune"); return null; }
            var decision = new ContextPruneDecision { TurnId = turn, Items = candidates.Select(c => new ContextPruneItem(c.Ref, c.ToolName, c.ProducedTurn, 0, 0, "keep")).ToList() };
            return decision;
        }
        catch (JsonException) { parseErrors.Add("arguments JSON invalid"); return null; }
    }

    public static ContextPruneDecision Evaluate(ContextPruneDecision draft, ContextPrunePolicy policy, AuthoritySnapshot snapshot, RegisteredSession registered, string requestId, long nowMs)
    {
        var items = new List<ContextPruneItem>();
        var pruned = new List<ContextPruneItem>();
        foreach (var item in draft.Items)
        {
            var keepTurns = policy.TurnsFor(item.ToolName);
            var age = draft.TurnId - item.ProducedTurn;
            var action = age >= keepTurns ? "prune" : "keep";
            var evaluated = new ContextPruneItem(item.Ref, item.ToolName, item.ProducedTurn, Math.Max(0, (int)Math.Min(int.MaxValue, age)), keepTurns, action);
            items.Add(evaluated);
            if (action == "prune") pruned.Add(evaluated);
        }
        var seed = string.Join("|", new[] { registered.Binding.TeamId, registered.SessionId, draft.TurnId.ToString(CultureInfo.InvariantCulture), policy.Revision.ToString(CultureInfo.InvariantCulture), ContextPrunePolicy.PlaceholderTemplate, "v1", string.Join(",", pruned.Select(p => p.Ref).OrderBy(x => x, StringComparer.Ordinal)) });
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(seed))).ToLowerInvariant();
        var reasons = new List<string>();
        if (pruned.Count == 0) reasons.Add("nothing-to-prune");
        else reasons.Add("age>=keepTurns");
        return new ContextPruneDecision
        {
            DecisionId = "prune-" + hash[..24], TeamId = registered.Binding.TeamId, SessionId = registered.SessionId, Role = registered.Binding.Role, MemberId = registered.Binding.MemberId,
            TurnId = draft.TurnId, DecidedAtMs = nowMs, PolicyRevision = policy.Revision, DefaultTurns = policy.DefaultTurns, PlaceholderTemplate = ContextPrunePolicy.PlaceholderTemplate,
            PlaceholderVersion = 1, Items = items, Reasons = reasons,
        };
    }

    public static List<object> ActionsFor(ContextPruneDecision decision, ContextPrunePolicy policy, long nowMs)
    {
        var pruned = decision.Items.Where(i => i.Action == "prune").ToList();
        var actions = new List<object>();
        if (pruned.Count == 0) return actions;
        actions.Add(new Dictionary<string, object?>
        {
            ["kind"] = "moss.context.replaceToolResult",
            ["refs"] = pruned.Select(i => i.Ref).ToList(),
            ["template"] = decision.PlaceholderTemplate,
            ["version"] = decision.PlaceholderVersion,
            ["policyRevision"] = decision.PolicyRevision,
            ["decisionId"] = decision.DecisionId,
            ["reason"] = "age>=keepTurns",
            ["reasons"] = pruned.Select(i => new Dictionary<string, object?> { ["ref"] = i.Ref, ["toolName"] = i.ToolName, ["producedTurn"] = i.ProducedTurn, ["ageTurns"] = i.AgeTurns, ["keepTurns"] = i.KeepTurns }).ToList(),
            ["required"] = true,
            ["decidedAtMs"] = nowMs,
        });
        actions.Add(new Dictionary<string, object?>
        {
            ["kind"] = "moss.context.pruneToolResults",
            ["decisionId"] = decision.DecisionId,
            ["refs"] = pruned.Select(i => i.Ref).ToList(),
            ["policyRevision"] = decision.PolicyRevision,
            ["defaultTurns"] = policy.DefaultTurns,
            ["kept"] = decision.Items.Count(i => i.Action == "keep"),
            ["pruned"] = pruned.Count,
            ["generation"] = decision.PolicyRevision,
        });
        return actions;
    }

    public static Dictionary<string, object?> ExtensionsFor(ContextPruneDecision decision)
    {
        return new Dictionary<string, object?>
        {
            ["x-moss-context-prune"] = new Dictionary<string, object?>
            {
                ["decisionId"] = decision.DecisionId, ["policyRevision"] = decision.PolicyRevision, ["placeholderTemplate"] = decision.PlaceholderTemplate,
                ["version"] = decision.PlaceholderVersion, ["pruned"] = decision.PruneCount, ["kept"] = decision.Items.Count - decision.PruneCount, ["reason"] = string.Join(",", decision.Reasons),
            },
        };
    }
}
