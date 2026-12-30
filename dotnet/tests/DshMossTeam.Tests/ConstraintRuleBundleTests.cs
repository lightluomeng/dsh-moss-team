using System.Reflection;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class ConstraintRuleBundleTests
{
    [Fact]
    public void BuiltinRuleSetIsAvailableWithoutExternalFileAndSeedsMissingRuleSetFile()
    {
        var store = new ConstraintRuleSetStore();
        var active = store.TryGetActive();
        Assert.NotNull(active);
        Assert.Equal("moss.builtin.first-batch.v14", active!.Revision);
        Assert.Contains("moss.context.prune.by-role", active.DocumentJson);
        Assert.Contains("moss.context.compact.by-role", active.DocumentJson);

        using var workspace = new TestWorkspace();
        var ruleSetPath = Path.Combine(workspace.Root, "moss", "constraint", "rule-set.json");
        var seeded = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = ruleSetPath });
        Assert.True(File.Exists(ruleSetPath), "lastError=" + seeded.LastError + " path=" + ruleSetPath);
        Assert.Equal("moss.builtin.first-batch.v14", seeded.TryGetActive()!.Revision);
        Assert.Contains("moss.context.compact.by-role", File.ReadAllText(ruleSetPath));
    }

    [Fact]
    public void ContextThresholdSettingsAreExposedAndTurnIntoRuleParamOverrides()
    {
        var fields = TeamSettingsPolicy.BuildFields(new TeamState());
        var leaderKey = fields.Single(field => field.Key == "context.prune.keepTurns.leader");
        Assert.Equal("25", leaderKey.DefaultValue);
        Assert.Equal("1", fields.Single(field => field.Key == "context.prune.minToolResultCount").DefaultValue);
        Assert.Equal("0", fields.Single(field => field.Key == "context.compact.thresholdTokens.leader").DefaultValue);

        var store = new ConstraintRuleSetStore();
        var active = store.TryGetActive()!;
        using var document = JsonDocument.Parse(active.DocumentJson);
        var config = new Dictionary<string, string>
        {
            ["context.prune.keepTurns.leader"] = "12",
            ["context.prune.keepTurns.developer"] = "6",
            ["context.prune.minToolResultCount"] = "2",
            ["context.compact.keepTurns.leader"] = "30",
            ["context.compact.thresholdTokens.leader"] = "5000",
        };
        var method = typeof(ConstraintSupplyService).GetMethod("BuildRuleOverrides", BindingFlags.NonPublic | BindingFlags.Static)!;
        var result = (List<Dictionary<string, object?>>)method.Invoke(null, new object?[] { config, document.RootElement })!;
        var prune = result.Single(entry => (string)entry["ruleId"]! == "moss.context.prune.by-role");
        var pruneParams = Assert.IsType<Dictionary<string, object?>>(prune["params"]);
        var pruneKeep = Assert.IsType<Dictionary<string, object?>>(pruneParams["keepTurnsByRole"]);
        Assert.Equal(12, pruneKeep["leader"]);
        Assert.Equal(6, pruneKeep["developer"]);
        Assert.Equal(8, pruneKeep["analyst"]);
        Assert.Equal(2, pruneParams["minToolResultCount"]);
        var compact = result.Single(entry => (string)entry["ruleId"]! == "moss.context.compact.by-role");
        var compactParams = Assert.IsType<Dictionary<string, object?>>(compact["params"]);
        var compactKeep = Assert.IsType<Dictionary<string, object?>>(compactParams["keepTurnsByRole"]);
        var compactThresholds = Assert.IsType<Dictionary<string, object?>>(compactParams["thresholdTokensByRole"]);
        Assert.Equal(30, compactKeep["leader"]);
        Assert.Equal(5000, compactThresholds["leader"]);
        Assert.Equal(0, compactThresholds["developer"]);
    }
}
