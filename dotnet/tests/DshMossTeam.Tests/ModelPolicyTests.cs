using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class ModelPolicyTests
{
    private const string OwnerToken = "model-policy-owner-secret-0123456789";
    private const string LeaderSession = "owner-leader-model";
    private const string TeamId = "team-mp";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws)
    {
        var hooks = new HooksOptions { PanelToken = "panel-mp", AdminToken = "admin-mp", AdapterToken = "adapter-mp" };
        return await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = TeamId, WorkspaceRoot = ws.Workspace() } }, configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
    }

    private static async Task BindAsync(HostHandle host)
    {
        await host.Commands.EnsureInitializedAsync(TeamId, "Model Policy Team");
        await host.Commands.BindLeaderAsync(TeamId, LeaderSession);
        await host.AuthorityCache.RefreshAsync(TeamId);
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, object? body = null, string? token = OwnerToken, string? session = LeaderSession, bool owner = true)
    {
        var req = new HttpRequestMessage(method, $"/v1/teams/{TeamId}{path}");
        if (token is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (owner && session is not null) req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is not null) req.Content = new StringContent(body is string s ? s : JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task<(int Status, string Body, JsonDocument? Json)> SendAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        var body = await resp.Content.ReadAsStringAsync();
        JsonDocument? doc = null;
        try { doc = JsonDocument.Parse(body); } catch { }
        return ((int)resp.StatusCode, body, doc);
    }

    private static object Catalog(bool includeChat = true, string providerName = "DeepSeek", long? capturedAtMs = null, object? defaultSelection = null)
    {
        var models = new List<object>();
        if (includeChat)
        {
            models.Add(new { id = "deepseek-chat", name = "DeepSeek Chat", description = "General model", reasoning = new { defaultEffort = "medium", efforts = new[] { "low", "medium", "high" } } });
        }
        models.Add(new { id = "deepseek-reasoner", name = "DeepSeek Reasoner", description = "Reasoning model", reasoning = new { defaultEffort = "high", efforts = new[] { "high" } } });
        var groups = new object[]
        {
            new { id = "deepseek", name = providerName, models },
            new { id = "openai", name = "OpenAI", models = new object[] { new { id = "gpt-a", name = "GPT A" } } },
        };
        return capturedAtMs.HasValue
            ? new { groups, defaultSelection = defaultSelection, capturedAtMs = capturedAtMs.Value }
            : new { groups, @default = defaultSelection };
    }

    private static object RolePolicy(string leaderModel = "deepseek-chat", string leaderEffort = "medium", string memberModel = "deepseek-chat", string memberEffort = "low") => new
    {
        mode = "role",
        leader = new { provider = "deepseek", model = leaderModel, reasoningEffort = leaderEffort },
        member = new { provider = "deepseek", model = memberModel, reasoningEffort = memberEffort },
    };

    [Fact]
    public async Task Model_policy_endpoint_is_real_requires_catalog_and_round_trips_legacy_role_policy()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BindAsync(host);
        var initial = await SendAsync(host, Request(HttpMethod.Get, "/settings/model-policy"));
        Assert.Equal(200, initial.Status);
        using (var doc = JsonDocument.Parse(initial.Body))
        {
            var root = doc.RootElement;
            Assert.True(root.GetProperty("ok").GetBoolean());
            Assert.True(root.GetProperty("supported").GetBoolean());
            Assert.Equal(0, root.GetProperty("revision").GetInt64());
            Assert.Equal(0, root.GetProperty("catalogRevision").GetInt64());
            Assert.Equal("unavailable", root.GetProperty("catalogStatus").GetString());
            Assert.Equal("catalog_not_synced", root.GetProperty("reason").GetString());
            Assert.Equal(0, root.GetProperty("availableModels").GetArrayLength());
            Assert.True(root.TryGetProperty("policy", out var policyEl));
            Assert.Equal(JsonValueKind.Null, policyEl.ValueKind);
            Assert.True(root.GetProperty("readOnly").GetBoolean() == false);
            Assert.True(root.GetProperty("canEdit").GetBoolean());
        }
        Assert.DoesNotContain("supported\":false", initial.Body, StringComparison.Ordinal);

        var beforeCatalog = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 0, commandId = "mp-before-catalog", policy = RolePolicy() }));
        Assert.Equal(409, beforeCatalog.Status);
        using (var doc = JsonDocument.Parse(beforeCatalog.Body))
        {
            Assert.Equal("catalog_not_synced", doc.RootElement.GetProperty("error").GetProperty("code").GetString());
            Assert.True(doc.RootElement.GetProperty("error").GetProperty("retryable").GetBoolean());
        }
        var unchanged = await SendAsync(host, Request(HttpMethod.Get, "/settings/model-policy"));
        using (var doc = JsonDocument.Parse(unchanged.Body)) Assert.Equal(0, doc.RootElement.GetProperty("revision").GetInt64());

        var synced = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy/catalog", new { catalog = Catalog() }));
        Assert.Equal(200, synced.Status);
        using (var doc = JsonDocument.Parse(synced.Body))
        {
            var root = doc.RootElement;
            Assert.True(root.GetProperty("ok").GetBoolean());
            Assert.True(root.GetProperty("executed").GetBoolean());
            Assert.True(root.GetProperty("changed").GetBoolean());
            Assert.Equal(1, root.GetProperty("catalogRevision").GetInt64());
            Assert.Equal("ready", root.GetProperty("catalogStatus").GetString());
            Assert.Equal(3, root.GetProperty("availableModels").GetArrayLength());
            var models = root.GetProperty("availableModels").EnumerateArray().Select(x => x.GetProperty("id").GetString()).ToList();
            Assert.Contains("deepseek/deepseek-chat", models);
            Assert.Contains("deepseek/deepseek-reasoner", models);
            Assert.Contains("openai/gpt-a", models);
            var catalog = root.GetProperty("catalog");
            Assert.Equal("dsh-model-catalog", catalog.GetProperty("source").GetString());
            Assert.Equal(3, catalog.GetProperty("modelCount").GetInt32());
            var chat = catalog.GetProperty("groups")[0].GetProperty("models")[0];
            Assert.Equal("medium", chat.GetProperty("reasoning").GetProperty("defaultEffort").GetString());
            Assert.Equal(3, chat.GetProperty("reasoning").GetProperty("efforts").GetArrayLength());
        }
        var syncedAgain = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy/catalog", new { catalog = Catalog() }));
        Assert.Equal(200, syncedAgain.Status);
        using (var doc = JsonDocument.Parse(syncedAgain.Body))
        {
            Assert.False(doc.RootElement.GetProperty("changed").GetBoolean());
            Assert.Equal(1, doc.RootElement.GetProperty("catalogRevision").GetInt64());
        }
    }

    [Fact]
    public async Task Model_policy_saves_legacy_role_and_member_overrides_with_idempotency_cas_and_clear()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BindAsync(host);
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy/catalog", new { catalog = Catalog() }))).Status);

        var roleBody = new { expectedRevision = 0, commandId = "mp-role-1", policy = RolePolicy() };
        var saved = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", roleBody));
        Assert.Equal(200, saved.Status);
        using (var doc = JsonDocument.Parse(saved.Body))
        {
            var root = doc.RootElement;
            Assert.True(root.GetProperty("ok").GetBoolean());
            Assert.True(root.GetProperty("executed").GetBoolean());
            Assert.True(root.GetProperty("changed").GetBoolean());
            Assert.Equal(1, root.GetProperty("revision").GetInt64());
            Assert.Equal(1, root.GetProperty("policyRevision").GetInt64());
            Assert.Equal("mp-role-1", root.GetProperty("commandId").GetString());
            var policy = root.GetProperty("policy");
            Assert.Equal("role", policy.GetProperty("mode").GetString());
            Assert.Equal("deepseek-chat", policy.GetProperty("leader").GetProperty("model").GetString());
            Assert.Equal("medium", policy.GetProperty("leader").GetProperty("reasoningEffort").GetString());
            Assert.Equal("low", policy.GetProperty("member").GetProperty("reasoningEffort").GetString());
            Assert.Equal("deepseek/deepseek-chat", root.GetProperty("roles")[0].GetProperty("defaultModel").GetString());
            Assert.True(root.GetProperty("policyValidAgainstCatalog").GetBoolean());
            Assert.Equal(0, root.GetProperty("unavailable").GetArrayLength());
        }
        var reread = await SendAsync(host, Request(HttpMethod.Get, "/settings/model-policy"));
        using (var doc = JsonDocument.Parse(reread.Body))
        {
            var root = doc.RootElement;
            Assert.Equal(1, root.GetProperty("revision").GetInt64());
            Assert.Equal("role", root.GetProperty("policy").GetProperty("mode").GetString());
            Assert.Equal("deepseek-chat", root.GetProperty("policy").GetProperty("member").GetProperty("model").GetString());
            Assert.Equal(1, root.GetProperty("catalogRevision").GetInt64());
            Assert.True(root.GetProperty("leaderEpoch").GetInt64() > 0);
        }

        var replay = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", roleBody));
        Assert.Equal(200, replay.Status);
        using (var doc = JsonDocument.Parse(replay.Body)) Assert.Equal(1, doc.RootElement.GetProperty("revision").GetInt64());
        var afterReplay = await SendAsync(host, Request(HttpMethod.Get, "/settings/model-policy"));
        using (var doc = JsonDocument.Parse(afterReplay.Body)) Assert.Equal(1, doc.RootElement.GetProperty("revision").GetInt64());

        var conflictId = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-role-1", policy = new { mode = "member", members = new Dictionary<string, object> { ["subagent-1"] = new { provider = "deepseek", model = "deepseek-reasoner", reasoningEffort = "high" } } } }));
        Assert.Equal(409, conflictId.Status);
        using (var doc = JsonDocument.Parse(conflictId.Body)) Assert.Equal("command_id_conflict", doc.RootElement.GetProperty("error").GetProperty("code").GetString());

        var stale = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 0, commandId = "mp-stale-rev", policy = RolePolicy("deepseek-reasoner", "high", "deepseek-reasoner", "high") }));
        Assert.Equal(409, stale.Status);
        using (var doc = JsonDocument.Parse(stale.Body))
        {
            Assert.Equal("revision_conflict", doc.RootElement.GetProperty("error").GetProperty("code").GetString());
            Assert.False(doc.RootElement.GetProperty("error").GetProperty("retryable").GetBoolean());
        }

        var memberPolicy = new
        {
            schemaVersion = 1,
            mode = "member",
            members = new Dictionary<string, object>
            {
                ["subagent-1"] = new { provider = "deepseek", model = "deepseek-reasoner", reasoningEffort = "high" },
                ["subagent-2"] = new { provider = "openai", model = "gpt-a" },
            },
        };
        var memberSaved = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-member-2", policy = memberPolicy }));
        Assert.Equal(200, memberSaved.Status);
        using (var doc = JsonDocument.Parse(memberSaved.Body))
        {
            var root = doc.RootElement;
            Assert.Equal(2, root.GetProperty("revision").GetInt64());
            Assert.Equal("member", root.GetProperty("policy").GetProperty("mode").GetString());
            Assert.Equal("deepseek-reasoner", root.GetProperty("policy").GetProperty("members").GetProperty("subagent-1").GetProperty("model").GetString());
            Assert.Equal("gpt-a", root.GetProperty("policy").GetProperty("members").GetProperty("subagent-2").GetProperty("model").GetString());
        }
        var teamStateBeforeClear = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(TeamId)).GetStateAsync();
        Assert.Equal(2, teamStateBeforeClear.ModelPolicyRevision);

        var cleared = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 2, commandId = "mp-clear-3", policy = (object?)null }));
        Assert.Equal(200, cleared.Status);
        using (var doc = JsonDocument.Parse(cleared.Body))
        {
            var root = doc.RootElement;
            Assert.True(root.GetProperty("cleared").GetBoolean());
            Assert.Equal(3, root.GetProperty("revision").GetInt64());
            Assert.True(root.TryGetProperty("policy", out var policyEl));
            Assert.Equal(JsonValueKind.Null, policyEl.ValueKind);
        }
        var afterClear = await SendAsync(host, Request(HttpMethod.Get, "/settings/model-policy"));
        using (var doc = JsonDocument.Parse(afterClear.Body))
        {
            Assert.Equal(3, doc.RootElement.GetProperty("revision").GetInt64());
            Assert.True(doc.RootElement.TryGetProperty("policy", out var policyEl));
            Assert.Equal(JsonValueKind.Null, policyEl.ValueKind);
            Assert.Equal(1, doc.RootElement.GetProperty("catalogRevision").GetInt64());
        }
        var teamStateAfterClear = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(TeamId)).GetStateAsync();
        Assert.Equal(3, teamStateAfterClear.ModelPolicyRevision);
    }

    [Fact]
    public async Task Model_policy_rejects_invalid_input_unavailable_models_auth_and_keeps_policy_atomic()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BindAsync(host);
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy/catalog", new { catalog = Catalog() }))).Status);
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 0, commandId = "mp-good-1", policy = RolePolicy() }))).Status);

        async Task<string?> ErrorCodeAsync(HttpRequestMessage req, int expectedStatus)
        {
            var result = await SendAsync(host, req);
            Assert.Equal(expectedStatus, result.Status);
            using var doc = JsonDocument.Parse(result.Body);
            return doc.RootElement.GetProperty("error").GetProperty("code").GetString();
        }

        Assert.Equal("model_unavailable", await ErrorCodeAsync(Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-bad-model", policy = RolePolicy("missing-model", "medium", "deepseek-chat", "low") }), 409));
        Assert.Equal("invalid_reasoning_effort", await ErrorCodeAsync(Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-bad-effort", policy = RolePolicy("deepseek-chat", "extreme", "deepseek-chat", "low") }), 400));
        Assert.Equal("unknown_field", await ErrorCodeAsync(Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-extra-field", policy = new { mode = "role", leader = new { provider = "deepseek", model = "deepseek-chat" }, member = new { provider = "deepseek", model = "deepseek-chat" }, evil = true } }), 400));
        Assert.Equal("invalid_policy", await ErrorCodeAsync(Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-missing-member", policy = new { mode = "role", leader = new { provider = "deepseek", model = "deepseek-chat" } } }), 400));
        Assert.Equal("revision_required", await ErrorCodeAsync(Request(HttpMethod.Post, "/settings/model-policy", new { commandId = "mp-no-rev", policy = RolePolicy() }), 400));
        Assert.Equal("invalid_command_id", await ErrorCodeAsync(Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "../bad", policy = RolePolicy() }), 400));
        Assert.Equal("stale_leader_epoch", await ErrorCodeAsync(Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-stale-epoch", expectedLeaderEpoch = 999, policy = RolePolicy() }), 409));
        var invalidCatalog = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy/catalog", new { catalog = new { groups = new object[] { new { id = "deepseek", name = "A", models = new object[] { new { id = "same" }, new { id = "same" } } } } } }));
        Assert.Equal(400, invalidCatalog.Status);
        using (var doc = JsonDocument.Parse(invalidCatalog.Body)) Assert.Equal("invalid_catalog", doc.RootElement.GetProperty("error").GetProperty("code").GetString());

        var wrongToken = await SendAsync(host, Request(HttpMethod.Get, "/settings/model-policy", token: "wrong-token"));
        Assert.Equal(401, wrongToken.Status);
        var noToken = await SendAsync(host, Request(HttpMethod.Get, "/settings/model-policy", token: null));
        Assert.Equal(401, noToken.Status);
        var memberGet = await SendAsync(host, Request(HttpMethod.Get, "/settings/model-policy", session: "member-session"));
        Assert.Equal(200, memberGet.Status);
        using (var doc = JsonDocument.Parse(memberGet.Body))
        {
            Assert.True(doc.RootElement.GetProperty("readOnly").GetBoolean());
            Assert.False(doc.RootElement.GetProperty("canEdit").GetBoolean());
            Assert.Equal(1, doc.RootElement.GetProperty("revision").GetInt64());
        }
        Assert.Equal("forbidden_leader", await ErrorCodeAsync(Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-member-write", policy = RolePolicy() }, session: "member-session"), 403));
        Assert.Equal("forbidden_leader", await ErrorCodeAsync(Request(HttpMethod.Post, "/settings/model-policy/catalog", new { catalog = Catalog() }, session: "member-session"), 403));

        var afterErrors = await SendAsync(host, Request(HttpMethod.Get, "/settings/model-policy"));
        using (var doc = JsonDocument.Parse(afterErrors.Body))
        {
            var root = doc.RootElement;
            Assert.Equal(1, root.GetProperty("revision").GetInt64());
            Assert.Equal("deepseek-chat", root.GetProperty("policy").GetProperty("leader").GetProperty("model").GetString());
            Assert.Equal(1, root.GetProperty("catalogRevision").GetInt64());
        }

        var resynced = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy/catalog", new { catalog = Catalog(includeChat: false) }));
        Assert.Equal(200, resynced.Status);
        using (var doc = JsonDocument.Parse(resynced.Body))
        {
            Assert.True(doc.RootElement.GetProperty("changed").GetBoolean());
            Assert.Equal(2, doc.RootElement.GetProperty("catalogRevision").GetInt64());
            Assert.False(doc.RootElement.GetProperty("policyValidAgainstCatalog").GetBoolean());
            Assert.Equal("policy_contains_unavailable_models", doc.RootElement.GetProperty("reason").GetString());
            Assert.Contains("leader", doc.RootElement.GetProperty("unavailable").EnumerateArray().Select(x => x.GetString()));
        }
        Assert.Equal("model_unavailable", await ErrorCodeAsync(Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-after-catalog-change", policy = RolePolicy() }), 409));
        var fixedPolicy = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-after-catalog-fixed", policy = RolePolicy("deepseek-reasoner", "high", "deepseek-reasoner", "high") }));
        Assert.Equal(200, fixedPolicy.Status);
        using (var doc = JsonDocument.Parse(fixedPolicy.Body))
        {
            Assert.Equal(2, doc.RootElement.GetProperty("revision").GetInt64());
            Assert.True(doc.RootElement.GetProperty("policyValidAgainstCatalog").GetBoolean());
        }
    }

    [Fact]
    public async Task Model_policy_persists_across_host_restart_and_keeps_catalog_and_member_overrides()
    {
        using var ws = new TestWorkspace();
        var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BindAsync(host);
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy/catalog", new { catalog = Catalog(defaultSelection: new { provider = "deepseek", model = "deepseek-chat", reasoningEffort = "medium" }) }))).Status);
        var saved = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 0, commandId = "mp-persist-1", policy = new { mode = "member", roles = new { leader = new { provider = "deepseek", model = "deepseek-chat" }, member = new { provider = "deepseek", model = "deepseek-reasoner", reasoningEffort = "high" } }, members = new Dictionary<string, object> { ["subagent-persist"] = new { provider = "openai", model = "gpt-a" } } } }));
        Assert.Equal(200, saved.Status);
        await host.StopAsync();

        var restarted = await StartAsync(ws);
        try
        {
            await restarted.WaitReadyAsync();
            var reread = await SendAsync(restarted, Request(HttpMethod.Get, "/settings/model-policy"));
            Assert.Equal(200, reread.Status);
            using var doc = JsonDocument.Parse(reread.Body);
            var root = doc.RootElement;
            Assert.Equal(1, root.GetProperty("revision").GetInt64());
            Assert.Equal(1, root.GetProperty("catalogRevision").GetInt64());
            Assert.Equal("ready", root.GetProperty("catalogStatus").GetString());
            Assert.Equal(3, root.GetProperty("availableModels").GetArrayLength());
            Assert.Equal("deepseek-chat", root.GetProperty("catalog").GetProperty("default").GetProperty("model").GetString());
            Assert.Equal("member", root.GetProperty("policy").GetProperty("mode").GetString());
            Assert.Equal("gpt-a", root.GetProperty("policy").GetProperty("members").GetProperty("subagent-persist").GetProperty("model").GetString());
            Assert.True(root.GetProperty("policyValidAgainstCatalog").GetBoolean());
            var updated = await SendAsync(restarted, Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 1, commandId = "mp-persist-update", policy = RolePolicy("deepseek-reasoner", "high", "deepseek-reasoner", "high") }));
            Assert.Equal(200, updated.Status);
            using var updatedDoc = JsonDocument.Parse(updated.Body);
            Assert.Equal(2, updatedDoc.RootElement.GetProperty("revision").GetInt64());
            Assert.Equal("role", updatedDoc.RootElement.GetProperty("policy").GetProperty("mode").GetString());
        }
        finally { await restarted.DisposeAsync(); }
    }

    [Fact]
    public async Task Model_policy_concurrent_writes_with_same_revision_have_one_winner_and_one_conflict()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BindAsync(host);
        Assert.Equal(200, (await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy/catalog", new { catalog = Catalog() }))).Status);
        var requests = new[]
        {
            Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 0, commandId = "mp-race-a", policy = RolePolicy() }),
            Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 0, commandId = "mp-race-b", policy = RolePolicy("deepseek-reasoner", "high", "deepseek-reasoner", "high") }),
        };
        var results = await Task.WhenAll(requests.Select(req => SendAsync(host, req)));
        Assert.Equal(new[] { 200, 409 }, results.Select(r => r.Status).OrderBy(x => x).ToArray());
        var conflict = results.Single(r => r.Status == 409);
        using (var doc = JsonDocument.Parse(conflict.Body)) Assert.Equal("revision_conflict", doc.RootElement.GetProperty("error").GetProperty("code").GetString());
        var final = await SendAsync(host, Request(HttpMethod.Get, "/settings/model-policy"));
        using (var doc = JsonDocument.Parse(final.Body))
        {
            Assert.Equal(1, doc.RootElement.GetProperty("revision").GetInt64());
            Assert.Equal(1, doc.RootElement.GetProperty("catalogRevision").GetInt64());
        }
        var teamState = await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(TeamId)).GetStateAsync();
        Assert.Equal(1, teamState.ModelPolicyRevision);
    }

    [Fact]
    public async Task Model_policy_empty_catalog_reports_empty_state_not_selectable_models()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BindAsync(host);
        var synced = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy/catalog", new { catalog = new { groups = Array.Empty<object>() } }));
        Assert.Equal(200, synced.Status);
        using (var doc = JsonDocument.Parse(synced.Body))
        {
            var root = doc.RootElement;
            Assert.Equal("ready", root.GetProperty("catalogStatus").GetString());
            Assert.True(root.GetProperty("catalogEmpty").GetBoolean());
            Assert.Equal("catalog_empty", root.GetProperty("reason").GetString());
            Assert.Equal(0, root.GetProperty("availableModels").GetArrayLength());
            Assert.Equal(0, root.GetProperty("catalog").GetProperty("modelCount").GetInt32());
            Assert.True(root.GetProperty("catalog").GetProperty("empty").GetBoolean());
            Assert.Equal(1, root.GetProperty("catalogRevision").GetInt64());
        }
        var save = await SendAsync(host, Request(HttpMethod.Post, "/settings/model-policy", new { expectedRevision = 0, commandId = "mp-empty-catalog", policy = RolePolicy() }));
        Assert.Equal(409, save.Status);
        using (var doc = JsonDocument.Parse(save.Body)) Assert.Equal("model_unavailable", doc.RootElement.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public void Model_policy_codec_rejects_ambiguous_or_unknown_shapes()
    {
        using var doc = JsonDocument.Parse("{\"mode\":\"role\",\"leader\":{\"provider\":\" p \",\"model\":\" m \"},\"member\":{\"provider\":\"p\",\"model\":\"m\"},\"schemaVersion\":1}");
        var parsed = ModelPolicyCodec.ParsePolicy(doc.RootElement);
        Assert.NotNull(parsed);
        Assert.Equal("p", parsed!.Leader!.Provider);
        Assert.Equal("m", parsed.Member!.Model);
        using var conflict = JsonDocument.Parse("{\"mode\":\"role\",\"leader\":{\"provider\":\"p\",\"model\":\"a\"},\"roles\":{\"leader\":{\"provider\":\"p\",\"model\":\"b\"},\"member\":{\"provider\":\"p\",\"model\":\"m\"}}}");
        Assert.Equal("invalid_policy", ModelPolicyErrors.Find(Assert.Throws<InvalidOperationException>(() => ModelPolicyCodec.ParsePolicy(conflict.RootElement)))!.Value.Code);
        using var both = JsonDocument.Parse("{\"mode\":\"member\",\"members\":{\"a\":{\"provider\":\"p\",\"model\":\"m\"}},\"memberOverrides\":{\"b\":{\"provider\":\"p\",\"model\":\"m\"}}}");
        Assert.Equal("invalid_policy", ModelPolicyErrors.Find(Assert.Throws<InvalidOperationException>(() => ModelPolicyCodec.ParsePolicy(both.RootElement)))!.Value.Code);
        using var none = JsonDocument.Parse("{\"mode\":\"member\",\"members\":{}}");
        Assert.Equal("invalid_policy", ModelPolicyErrors.Find(Assert.Throws<InvalidOperationException>(() => ModelPolicyCodec.ParsePolicy(none.RootElement)))!.Value.Code);
        using var catalog = JsonDocument.Parse("{\"value\":{\"groups\":[{\"id\":\"p\",\"models\":[{\"id\":\"m\",\"reasoning\":{\"defaultEffort\":\"high\",\"efforts\":[\"low\",\"high\"]}}]}]}}");
        var normalized = ModelPolicyCodec.ParseCatalog(catalog.RootElement, "dsh-model-catalog", 1000);
        Assert.Single(normalized.Groups);
        Assert.Equal("high", normalized.Groups[0].Models[0].DefaultEffort);
        Assert.Equal("dsh-model-catalog", normalized.Source);
        Assert.Equal(1000, normalized.CapturedAtMs);
        Assert.Equal(64, normalized.Digest.Length);
        using var rc4Catalog = JsonDocument.Parse("{\"groups\":[{\"id\":\"deepseek-official\",\"name\":\"DeepSeek API\",\"models\":[{\"id\":\"deepseek-flash\",\"name\":\"DeepSeek-V4.1-Flash\",\"reasoning\":{\"defaultEffort\":\"high\",\"efforts\":[{\"id\":\"off\",\"name\":\"Off\"},{\"id\":\"low\",\"name\":\"Low\"},{\"id\":\"high\",\"name\":\"High\"},{\"id\":\"max\",\"name\":\"Max\"}]}},{\"id\":\"deepseek-v4-pro\",\"reasoning\":{\"defaultEffort\":\"high\",\"efforts\":[\"off\",\"low\",\"high\",{\"id\":\"max\"}]}}]}]}");
        var rc4 = ModelPolicyCodec.ParseCatalog(rc4Catalog.RootElement, "dsh-model-directory", 2000);
        Assert.Equal("deepseek-official", rc4.Groups[0].Id);
        Assert.Equal(new[] { "deepseek-flash", "deepseek-v4-pro" }, rc4.Groups[0].Models.Select(m => m.Id).ToArray());
        Assert.Equal(new[] { "off", "low", "high", "max" }, rc4.Groups[0].Models[0].Efforts.ToArray());
        Assert.Equal("high", rc4.Groups[0].Models[0].DefaultEffort);
        using var badDefault = JsonDocument.Parse("{\"groups\":[{\"id\":\"p\",\"models\":[{\"id\":\"m\",\"reasoning\":{\"defaultEffort\":\"medium\",\"efforts\":[{\"id\":\"low\"},{\"id\":\"high\"}]}}]}]}");
        Assert.Equal("invalid_catalog", ModelPolicyErrors.Find(Assert.Throws<InvalidOperationException>(() => ModelPolicyCodec.ParseCatalog(badDefault.RootElement, "dsh-model-catalog", 2000)))!.Value.Code);
        using var badEffort = JsonDocument.Parse("{\"groups\":[{\"id\":\"p\",\"models\":[{\"id\":\"m\",\"reasoning\":{\"efforts\":[{\"name\":\"missing id\"}]}}]}]}");
        Assert.Equal("invalid_catalog", ModelPolicyErrors.Find(Assert.Throws<InvalidOperationException>(() => ModelPolicyCodec.ParseCatalog(badEffort.RootElement, "dsh-model-catalog", 2000)))!.Value.Code);
    }
}
