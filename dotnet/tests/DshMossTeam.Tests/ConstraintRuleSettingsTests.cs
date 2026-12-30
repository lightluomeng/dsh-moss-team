using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class ConstraintRuleSettingsTests
{
    private const string OwnerToken = "owner-rule-settings-secret-0123456789";
    private const string LeaderSession = "rule-settings-leader-1";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws)
    {
        var hooks = new HooksOptions { PanelToken = "panel-rs", AdminToken = "admin-rs", AdapterToken = "adapter-rs" };
        return await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } }, configureApp: app => app.MapDshMossTeamHooks(), configureServices: s =>
        {
            s.AddSingleton(hooks);
            s.AddDshMossTeamHooks(hooks);
            s.AddDshMossTeamToolFacade();
            s.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, string? token, string? session, object? body = null, bool owner = true)
    {
        var req = new HttpRequestMessage(method, path);
        if (token is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (owner && session is not null) req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is not null) req.Content = new StringContent(body is string s ? s : JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task<(int Status, string Body)> SendAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
    }

    private static async Task BootstrapBoardAsync(HostHandle host)
    {
        var r = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/tools/dmt_board_init", OwnerToken, LeaderSession, new { commandId = "owner-board-init", arguments = new { title = "Owner Board" } }));
        Assert.Equal(200, r.Status);
        await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).BindLeaderAsync(LeaderSession);
        await host.Services.GetRequiredService<AuthoritySnapshotCache>().RefreshAsync("team1");
    }

    private static string RuleDocument()
    {
        static SortedDictionary<string, object?> Rule(string ruleId, bool? enabled, bool customizable = false)
        {
            var rule = new SortedDictionary<string, object?>(StringComparer.Ordinal)
            {
                ["actions"] = Array.Empty<object>(), ["autoExecutable"] = customizable, ["disposition"] = "continue",
                ["description"] = "Description of " + ruleId,
                ["reasonCode"] = "TEST_RULE", ["ruleId"] = ruleId, ["ruleVersion"] = "1.0.0",
                ["scope"] = new SortedDictionary<string, object?>(StringComparer.Ordinal) { ["roles"] = new[] { "leader" } },
                ["severity"] = "info", ["title"] = "Rule " + ruleId, ["trigger"] = "turn/end", ["when"] = true,
            };
            if (customizable)
            {
                rule["templateId"] = "constraint.test.alpha.v1";
                rule["promptText"] = "Default prompt {actionableCount}";
                rule["templateRevision"] = "1";
                rule["actions"] = new[]
                {
                    new SortedDictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["actionId"] = "remind", ["type"] = "moss.prompt.inject", ["version"] = 1,
                        ["params"] = new SortedDictionary<string, object?>(StringComparer.Ordinal), ["idempotencyKey"] = "k-${scope.sessionId}",
                    },
                };
            }
            if (enabled.HasValue) rule["enabled"] = enabled.Value;
            return rule;
        }
        var root = new SortedDictionary<string, object?>(StringComparer.Ordinal)
        {
            ["protocolVersion"] = "1.0", ["ruleSetRevision"] = "moss.test.rules.v1",
            ["rules"] = new[] { Rule("moss.test.alpha", null, customizable: true), Rule("moss.test.beta", false) },
            ["schemaVersion"] = "1.0",
        };
        var canonical = JsonSerializer.Serialize(root);
        var computed = "sha256:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant();
        root["sourceHash"] = computed;
        return JsonSerializer.Serialize(root);
    }

    [Fact]
    public void Constraint_rule_keys_parse_validate_and_hide_from_effective_config_fields()
    {
        Assert.True(TeamSettingsPolicy.IsConstraintRuleId("moss.test.alpha"));
        Assert.False(TeamSettingsPolicy.IsConstraintRuleId("Bad Rule"));
        Assert.False(TeamSettingsPolicy.IsConstraintRuleId("single"));
        Assert.False(TeamSettingsPolicy.IsConstraintRuleId(""));
        var key = TeamSettingsPolicy.ConstraintRuleKey("moss.test.alpha");
        Assert.Equal("rules.moss.test.alpha.enabled", key);
        Assert.True(key.Length <= 64);
        Assert.True(TeamSettingsPolicy.TryParseConstraintRuleKey(key, out var ruleId, out _));
        Assert.Equal("moss.test.alpha", ruleId);
        Assert.False(TeamSettingsPolicy.TryParseConstraintRuleKey("rules.Bad.enabled", out _, out _));
        Assert.False(TeamSettingsPolicy.TryParseConstraintRuleKey("cooperativeMode.ttlMinutes", out _, out _));
        var values = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            [key] = "false", ["rules.moss.test.beta.enabled"] = "true", ["rules.moss.test.gamma.enabled"] = "nonsense", ["cooperativeMode.ttlMinutes"] = "30",
        };
        var overrides = TeamSettingsPolicy.ResolveConstraintRuleOverrides(values);
        Assert.Equal(2, overrides.Count);
        Assert.False(overrides["moss.test.alpha"]);
        Assert.True(overrides["moss.test.beta"]);
        var state = new TeamState { TeamId = "team1", ConfigValues = values };
        var fields = TeamSettingsPolicy.BuildFields(state);
        Assert.DoesNotContain(fields, field => field.Key.StartsWith("rules.", StringComparison.Ordinal));
        Assert.Contains(fields, field => field.Key == TeamSettingsPolicy.CoopTtlMinutesKey);
    }

    [Fact]
    public async Task Constraint_rules_endpoint_lists_rules_and_toggles_overrides_with_cas_and_leader_only_writes()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BootstrapBoardAsync(host);
        var store = host.Services.GetRequiredService<ConstraintRuleSetStore>();
        store.Publish(RuleDocument(), "test");

        var initial = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/constraint-rules", OwnerToken, LeaderSession));
        Assert.Equal(200, initial.Status);
        long revision;
        using (var doc = JsonDocument.Parse(initial.Body))
        {
            var root = doc.RootElement;
            Assert.True(root.GetProperty("ok").GetBoolean());
            Assert.True(root.GetProperty("available").GetBoolean());
            Assert.Equal("moss.test.rules.v1", root.GetProperty("ruleSetRevision").GetString());
            var rules = root.GetProperty("rules");
            Assert.Equal(2, rules.GetArrayLength());
            var alpha = rules[0];
            Assert.Equal("moss.test.alpha", alpha.GetProperty("ruleId").GetString());
            Assert.True(alpha.GetProperty("enabledByDefault").GetBoolean());
            Assert.True(alpha.GetProperty("enabled").GetBoolean());
            Assert.False(alpha.GetProperty("overridden").GetBoolean());
            Assert.Equal("turn/end", alpha.GetProperty("trigger").GetString());
            Assert.Equal("leader", alpha.GetProperty("roleScopes")[0].GetString());
            var beta = rules[1];
            Assert.Equal("moss.test.beta", beta.GetProperty("ruleId").GetString());
            Assert.False(beta.GetProperty("enabledByDefault").GetBoolean());
            Assert.False(beta.GetProperty("enabled").GetBoolean());
            revision = root.GetProperty("configRevision").GetInt64();
        }

        var disabled = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", enabled = false, expectedRevision = revision, commandId = "cr-alpha-off" }));
        Assert.Equal(200, disabled.Status);
        using (var doc = JsonDocument.Parse(disabled.Body))
        {
            Assert.True(doc.RootElement.GetProperty("ok").GetBoolean());
            Assert.True(doc.RootElement.GetProperty("overridden").GetBoolean());
            Assert.Equal(revision + 1, doc.RootElement.GetProperty("revision").GetInt64());
            var alpha = doc.RootElement.GetProperty("state").GetProperty("rules")[0];
            Assert.False(alpha.GetProperty("enabled").GetBoolean());
            Assert.True(alpha.GetProperty("overridden").GetBoolean());
        }
        var afterDisable = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/constraint-rules", OwnerToken, LeaderSession));
        using (var doc = JsonDocument.Parse(afterDisable.Body))
        {
            Assert.Equal(revision + 1, doc.RootElement.GetProperty("configRevision").GetInt64());
            var alpha = doc.RootElement.GetProperty("rules")[0];
            Assert.False(alpha.GetProperty("enabled").GetBoolean());
            Assert.True(alpha.GetProperty("overridden").GetBoolean());
            Assert.Equal("moss.test.alpha", doc.RootElement.GetProperty("overrides")[0].GetProperty("ruleId").GetString());
            Assert.False(doc.RootElement.GetProperty("overrides")[0].GetProperty("enabled").GetBoolean());
        }
        var config = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession));
        Assert.DoesNotContain("rules.moss.test.alpha.enabled", config.Body);

        var stale = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", enabled = true, expectedRevision = revision, commandId = "cr-alpha-stale" }));
        Assert.Equal(409, stale.Status);
        Assert.Contains("revision_conflict", stale.Body);

        var enabledBack = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", enabled = true, expectedRevision = revision + 1, commandId = "cr-alpha-on" }));
        Assert.Equal(200, enabledBack.Status);
        using (var doc = JsonDocument.Parse(enabledBack.Body))
        {
            Assert.False(doc.RootElement.GetProperty("overridden").GetBoolean());
            var alpha = doc.RootElement.GetProperty("state").GetProperty("rules")[0];
            Assert.True(alpha.GetProperty("enabled").GetBoolean());
            Assert.False(alpha.GetProperty("overridden").GetBoolean());
            Assert.Equal(0, doc.RootElement.GetProperty("state").GetProperty("overrides").GetArrayLength());
        }

        var unknown = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules", OwnerToken, LeaderSession, new { ruleId = "moss.test.unknown", enabled = false, expectedRevision = revision + 2, commandId = "cr-unknown" }));
        Assert.Equal(404, unknown.Status);
        Assert.Contains("unknown_rule", unknown.Body);
        var invalid = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules", OwnerToken, LeaderSession, new { ruleId = "Bad Rule", enabled = false, expectedRevision = revision + 2, commandId = "cr-invalid" }));
        Assert.Equal(400, invalid.Status);
        var stranger = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules", OwnerToken, "owner-stranger", new { ruleId = "moss.test.alpha", enabled = false, expectedRevision = revision + 2, commandId = "cr-stranger" }));
        Assert.Equal(403, stranger.Status);
        var missingEnabled = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", expectedRevision = revision + 2, commandId = "cr-no-enabled" }));
        Assert.Equal(400, missingEnabled.Status);
    }

    [Fact]
    public void Constraint_prompt_keys_parse_validate_and_resolve_without_polluting_config_fields()
    {
        Assert.Equal("rules.moss.test.alpha.prompt", TeamSettingsPolicy.ConstraintPromptKey("moss.test.alpha"));
        Assert.True(TeamSettingsPolicy.ConstraintPromptKey("moss.experiment.attach.suggest-local-paths").Length <= 64);
        Assert.True(TeamSettingsPolicy.TryParseConstraintPromptKey("rules.moss.test.alpha.prompt", out var ruleId));
        Assert.Equal("moss.test.alpha", ruleId);
        Assert.False(TeamSettingsPolicy.TryParseConstraintPromptKey("rules.Bad.prompt", out _));
        Assert.False(TeamSettingsPolicy.TryParseConstraintPromptKey("rules.moss.test.alpha.enabled", out _));
        Assert.False(TeamSettingsPolicy.TryParseConstraintRuleKey("rules.moss.test.alpha.prompt", out _, out _));

        Assert.True(TeamSettingsPolicy.TryNormalizeConstraintPrompt("  自定义  ", out var normalized));
        Assert.Equal("自定义", normalized);
        Assert.True(TeamSettingsPolicy.TryNormalizeConstraintPrompt("   ", out var blank));
        Assert.Null(blank);
        Assert.True(TeamSettingsPolicy.TryNormalizeConstraintPrompt(null, out var none));
        Assert.Null(none);
        Assert.True(TeamSettingsPolicy.TryNormalizeConstraintPrompt(new string('x', 500), out var max));
        Assert.Equal(500, max!.Length);
        Assert.False(TeamSettingsPolicy.TryNormalizeConstraintPrompt(new string('x', 501), out _));
        Assert.False(TeamSettingsPolicy.TryNormalizeConstraintPrompt("a\nb", out _));
        Assert.False(TeamSettingsPolicy.TryNormalizeConstraintPrompt("a\tb", out _));
        Assert.False(TeamSettingsPolicy.TryNormalizeConstraintPrompt("a\u0007b", out _));

        var values = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["rules.moss.test.alpha.prompt"] = "  自定义  ", ["rules.moss.test.beta.prompt"] = "其他", ["rules.moss.test.gamma.prompt"] = "  ",
            ["rules.moss.test.delta.prompt"] = new string('x', 501), ["rules.moss.test.alpha.enabled"] = "false",
        };
        var prompts = TeamSettingsPolicy.ResolveConstraintPromptOverrides(values);
        Assert.Equal(2, prompts.Count);
        Assert.Equal("自定义", prompts["moss.test.alpha"]);
        Assert.Equal("其他", prompts["moss.test.beta"]);
        Assert.False(prompts.ContainsKey("moss.test.gamma"));
        var rules = TeamSettingsPolicy.ResolveConstraintRuleOverrides(values);
        Assert.Single(rules);
        Assert.False(rules["moss.test.alpha"]);
        var state = new TeamState { TeamId = "team1", ConfigValues = values };
        var fields = TeamSettingsPolicy.BuildFields(state);
        Assert.DoesNotContain(fields, field => field.Key.StartsWith("rules.", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Constraint_prompt_endpoint_saves_clears_validates_with_cas_ledger_and_leader_only_writes()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BootstrapBoardAsync(host);
        var store = host.Services.GetRequiredService<ConstraintRuleSetStore>();
        store.Publish(RuleDocument(), "test");
        var grain = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));

        var initial = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/constraint-rules", OwnerToken, LeaderSession));
        Assert.Equal(200, initial.Status);
        long revision;
        long authoritySeq;
        using (var doc = JsonDocument.Parse(initial.Body))
        {
            var alpha = doc.RootElement.GetProperty("rules")[0];
            Assert.Equal("Description of moss.test.alpha", alpha.GetProperty("description").GetString());
            Assert.Equal("constraint.test.alpha.v1", alpha.GetProperty("templateId").GetString());
            Assert.True(alpha.GetProperty("promptCustomizable").GetBoolean());
            Assert.Equal("Default prompt {actionableCount}", alpha.GetProperty("defaultPromptText").GetString());
            Assert.Equal("", alpha.GetProperty("promptText").GetString());
            Assert.False(alpha.GetProperty("promptOverridden").GetBoolean());
            var beta = doc.RootElement.GetProperty("rules")[1];
            Assert.Equal("Description of moss.test.beta", beta.GetProperty("description").GetString());
            Assert.False(beta.GetProperty("promptCustomizable").GetBoolean());
            Assert.Equal("", beta.GetProperty("defaultPromptText").GetString());
            revision = doc.RootElement.GetProperty("configRevision").GetInt64();
        }
        authoritySeq = (await grain.GetStateAsync()).AuthoritySeq;

        var saved = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", promptText = "  自定义 {actionableCount}  ", expectedRevision = revision, commandId = "cp-save-1" }));
        Assert.Equal(200, saved.Status);
        using (var doc = JsonDocument.Parse(saved.Body))
        {
            Assert.True(doc.RootElement.GetProperty("ok").GetBoolean());
            Assert.Equal(revision + 1, doc.RootElement.GetProperty("revision").GetInt64());
            Assert.Equal("moss.test.alpha", doc.RootElement.GetProperty("changedRuleId").GetString());
            Assert.Equal("自定义 {actionableCount}", doc.RootElement.GetProperty("promptText").GetString());
            Assert.Equal("Default prompt {actionableCount}", doc.RootElement.GetProperty("defaultPromptText").GetString());
            Assert.True(doc.RootElement.GetProperty("promptOverridden").GetBoolean());
            var alpha = doc.RootElement.GetProperty("state").GetProperty("rules")[0];
            Assert.Equal("自定义 {actionableCount}", alpha.GetProperty("promptText").GetString());
            Assert.True(alpha.GetProperty("promptOverridden").GetBoolean());
        }
        var afterSave = await grain.GetStateAsync();
        Assert.Equal(revision + 1, afterSave.ConfigRevision);
        Assert.Equal(authoritySeq + 1, afterSave.AuthoritySeq);
        Assert.Equal("自定义 {actionableCount}", afterSave.ConfigValues[TeamSettingsPolicy.ConstraintPromptKey("moss.test.alpha")]);

        var replay = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", promptText = "  自定义 {actionableCount}  ", expectedRevision = revision, commandId = "cp-save-1" }));
        Assert.Equal(200, replay.Status);
        Assert.Equal(revision + 1, (await grain.GetStateAsync()).ConfigRevision);
        var conflict = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", promptText = "不同", expectedRevision = revision, commandId = "cp-save-1" }));
        Assert.Equal(409, conflict.Status);
        Assert.Contains("command_id_conflict", conflict.Body);

        var reread = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/constraint-rules", OwnerToken, LeaderSession));
        using (var doc = JsonDocument.Parse(reread.Body))
        {
            Assert.Equal(revision + 1, doc.RootElement.GetProperty("configRevision").GetInt64());
            var alpha = doc.RootElement.GetProperty("rules")[0];
            Assert.Equal("自定义 {actionableCount}", alpha.GetProperty("promptText").GetString());
            Assert.True(alpha.GetProperty("promptOverridden").GetBoolean());
        }
        var config = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession));
        Assert.DoesNotContain("rules.moss.test.alpha.prompt", config.Body);

        var stale = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", promptText = "x", expectedRevision = revision, commandId = "cp-stale" }));
        Assert.Equal(409, stale.Status);
        Assert.Contains("revision_conflict", stale.Body);

        var stranger = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, "owner-stranger", new { ruleId = "moss.test.alpha", promptText = "x", expectedRevision = revision + 1, commandId = "cp-stranger" }));
        Assert.Equal(403, stranger.Status);
        Assert.Contains("forbidden", stranger.Body);

        var unknown = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, LeaderSession, new { ruleId = "moss.test.unknown", promptText = "x", expectedRevision = revision + 1, commandId = "cp-unknown" }));
        Assert.Equal(404, unknown.Status);
        Assert.Contains("unknown_rule", unknown.Body);
        var notCustomizable = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, LeaderSession, new { ruleId = "moss.test.beta", promptText = "x", expectedRevision = revision + 1, commandId = "cp-beta" }));
        Assert.Equal(400, notCustomizable.Status);
        Assert.Contains("rule_not_customizable", notCustomizable.Body);

        foreach (var invalidPrompt in new object[] { new string('x', 501), "a\nb", "a\tb", "a\u0007b", 5, true })
        {
            var invalid = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", promptText = invalidPrompt, expectedRevision = revision + 1, commandId = "cp-invalid-" + Guid.NewGuid().ToString("N") }));
            Assert.Equal(400, invalid.Status);
            Assert.Contains("invalid_field", invalid.Body);
        }
        var max = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", promptText = new string('y', 500), expectedRevision = revision + 1, commandId = "cp-max" }));
        Assert.Equal(200, max.Status);

        var cleared = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", promptText = (string?)null, expectedRevision = revision + 2, commandId = "cp-clear" }));
        Assert.Equal(200, cleared.Status);
        using (var doc = JsonDocument.Parse(cleared.Body))
        {
            Assert.Equal(revision + 3, doc.RootElement.GetProperty("revision").GetInt64());
            Assert.Equal("", doc.RootElement.GetProperty("promptText").GetString());
            Assert.False(doc.RootElement.GetProperty("promptOverridden").GetBoolean());
            var alpha = doc.RootElement.GetProperty("state").GetProperty("rules")[0];
            Assert.Equal("", alpha.GetProperty("promptText").GetString());
            Assert.False(alpha.GetProperty("promptOverridden").GetBoolean());
        }
        Assert.False((await grain.GetStateAsync()).ConfigValues.ContainsKey(TeamSettingsPolicy.ConstraintPromptKey("moss.test.alpha")));
        var whitespace = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/constraint-rules/prompt", OwnerToken, LeaderSession, new { ruleId = "moss.test.alpha", promptText = "   ", expectedRevision = revision + 3, commandId = "cp-blank" }));
        Assert.Equal(200, whitespace.Status);
        Assert.False((await grain.GetStateAsync()).ConfigValues.ContainsKey(TeamSettingsPolicy.ConstraintPromptKey("moss.test.alpha")));
    }
}
