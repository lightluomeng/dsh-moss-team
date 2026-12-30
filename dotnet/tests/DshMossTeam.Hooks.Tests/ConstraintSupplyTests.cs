using System.Text;
using System.Text.Json;
using System.Security.Cryptography;
using System.Diagnostics;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace DshMossTeam.Hooks.Tests;

public sealed class ConstraintSupplyTests
{
    private static SortedDictionary<string, object?> RuleDoc(string revision, string marker = "xx")
    {
        var rule = new SortedDictionary<string, object?>(StringComparer.Ordinal)
        {
            ["actions"] = Array.Empty<object>(), ["autoExecutable"] = false, ["disposition"] = "continue",
            ["reasonCode"] = "TEST_RULE", ["ruleId"] = "moss.test." + marker, ["ruleVersion"] = "1.0.0",
            ["scope"] = new SortedDictionary<string, object?>(StringComparer.Ordinal) { ["roles"] = new[] { "leader" } },
            ["severity"] = "info", ["trigger"] = "turn/end", ["when"] = true,
        };
        var root = new SortedDictionary<string, object?>(StringComparer.Ordinal)
        {
            ["protocolVersion"] = "1.0",
            ["ruleSetRevision"] = revision,
            ["rules"] = new[] { rule },
            ["schemaVersion"] = "1.0",
        };
        if (marker != "xx") root["notes"] = marker;
        return root;
    }

    private static string Seal(SortedDictionary<string, object?> root, string? overrideHash = null)
    {
        var canonical = JsonSerializer.Serialize(root);
        var computed = "sha256:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant();
        root["sourceHash"] = overrideHash ?? computed;
        return JsonSerializer.Serialize(root);
    }

    private static string Doc(string revision, string hashChar = "a", string marker = "xx")
    {
        var root = RuleDoc(revision, marker);
        return hashChar == "a" ? Seal(root) : Seal(root, "sha256:" + new string(hashChar[0], 64));
    }

    [Fact]
    public void Store_publishes_atomically_rejects_same_revision_drift_and_rolls_back_with_monotonic_seq()
    {
        var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions());
        var first = store.Publish(Doc("v1"));
        Assert.Equal("v1", first.Revision);
        Assert.Equal(1, first.PublishSeq);
        Assert.StartsWith("sha256:", first.ContentHash);
        Assert.Equal(first, store.Publish(Doc("v1")));
        var conflict = Assert.Throws<ConstraintSupplyException>(() => store.Publish(Doc("v1", "a", "changed")));
        Assert.Equal(409, conflict.Status);
        Assert.Equal("constraint_rule_set_revision_conflict", conflict.Code);
        var second = store.Publish(Doc("v2"));
        Assert.Equal(2, second.PublishSeq);
        var rolled = store.RollbackTo("v1");
        Assert.Equal("v1", rolled.Revision);
        Assert.Equal(3, rolled.PublishSeq);
        Assert.Contains("v1", store.CachedRevisions);
        Assert.Contains("v2", store.CachedRevisions);
        store.Invalidate();
        Assert.Null(store.TryGetActive());
        Assert.Equal("v1", store.RollbackTo("v1").Revision);
        Assert.Throws<ConstraintSupplyException>(() => store.RollbackTo("missing"));
    }

    [Fact]
    public void Store_enforces_size_and_schema_limits()
    {
        var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { MaxDocumentBytes = 120 });
        var huge = Assert.Throws<ConstraintSupplyException>(() => store.Publish(Doc("v1")));
        Assert.Equal(413, huge.Status);
        Assert.Equal("constraint_rule_set_too_large", huge.Code);
        var normal = new ConstraintRuleSetStore(new ConstraintSupplyOptions());
        Assert.Equal("constraint_rule_set_schema", Assert.Throws<ConstraintSupplyException>(() => normal.Publish("{\"schemaVersion\":\"1.0\",\"protocolVersion\":\"1.0\",\"ruleSetRevision\":\"v1\",\"sourceHash\":\"sha256:" + new string('a', 64) + "\"}")).Code);
        Assert.Equal("constraint_rule_set_invalid_json", Assert.Throws<ConstraintSupplyException>(() => normal.Publish("{")).Code);
        Assert.Equal("constraint_rule_set_empty", Assert.Throws<ConstraintSupplyException>(() => normal.Publish(" ")).Code);
    }

    [Fact]
    public void Validator_accepts_real_node_builtin_rule_set_and_rejects_content_tamper()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "node", "constraint"))) dir = dir.Parent;
        Assert.NotNull(dir);
        var fixture = Path.Combine(dir!.FullName, "dotnet", "tests", "DshMossTeam.Hooks.Tests", "constraint-builtin-valid.json");
        var document = File.ReadAllText(fixture);
        ConstraintRuleSetValidator.Validate(document, 1_500_000);
        var tampered = document.Replace("\"ruleVersion\": \"1.0.0\"", "\"ruleVersion\": \"1.0.1\"", StringComparison.Ordinal);
        Assert.NotEqual(document, tampered);
        Assert.Equal("constraint_rule_set_hash_mismatch", Assert.Throws<ConstraintSupplyException>(() => ConstraintRuleSetValidator.Validate(tampered, 1_500_000)).Code);
    }

    [Fact]
    public void Store_rejects_hash_mismatch_unknown_fields_duplicate_keys_and_incomplete_rule_schema()
    {
        var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions());
        var hashMismatch = Assert.Throws<ConstraintSupplyException>(() => store.Publish(Doc("v1", "b")));
        Assert.Equal("constraint_rule_set_hash_mismatch", hashMismatch.Code);
        var unknownRoot = RuleDoc("v1");
        unknownRoot["unexpected"] = true;
        Assert.Equal("constraint_rule_set_schema", Assert.Throws<ConstraintSupplyException>(() => store.Publish(Seal(unknownRoot))).Code);
        var incomplete = RuleDoc("v1");
        incomplete["rules"] = new[] { new SortedDictionary<string, object?>(StringComparer.Ordinal) { ["ruleId"] = "moss.test.x", ["trigger"] = "turn/end" } };
        Assert.Equal("constraint_rule_set_schema", Assert.Throws<ConstraintSupplyException>(() => store.Publish(Seal(incomplete))).Code);
        var valid = Doc("v1");
        var duplicate = valid.Replace("\"protocolVersion\":\"1.0\"", "\"protocolVersion\":\"1.0\",\"protocolVersion\":\"1.0\"", StringComparison.Ordinal);
        Assert.Equal("constraint_rule_set_duplicate_key", Assert.Throws<ConstraintSupplyException>(() => store.Publish(duplicate)).Code);
        Assert.Null(store.TryGetActive());
        Assert.Null(store.LastError);
    }

    [Fact]
    public void Store_republish_cached_revision_reactivates_persists_and_advances_seq_but_same_active_is_idempotent()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            var first = store.Publish(Doc("v1"));
            var second = store.Publish(Doc("v2"));
            Assert.Equal(2, second.PublishSeq);
            var reactivated = store.Publish(Doc("v1"));
            Assert.Equal("v1", reactivated.Revision);
            Assert.Equal(3, reactivated.PublishSeq);
            Assert.Equal("v1", store.TryGetActive()!.Revision);
            Assert.Equal(3, store.TryGetActive()!.PublishSeq);
            Assert.Contains("ruleSetRevision\":\"v1", File.ReadAllText(path));
            Assert.Equal(3, store.Publish(Doc("v1")).PublishSeq);
            var reloaded = new ConstraintRuleSetStore(options);
            Assert.Equal("v1", reloaded.TryGetActive()!.Revision);
            Assert.Equal(3, reloaded.TryGetActive()!.PublishSeq);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_invalidate_then_reload_recovers_active_and_clears_error_or_reports_missing_file()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            File.WriteAllText(path, Doc("v1"), new UTF8Encoding(false));
            var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = path });
            Assert.Equal("v1", store.TryGetActive()!.Revision);
            store.Invalidate("admin");
            Assert.Null(store.TryGetActive());
            Assert.Equal("constraint_rule_set_invalidated", store.LastError);
            store.EnsureFreshFromFile();
            Assert.Null(store.TryGetActive());
            Assert.Equal("constraint_rule_set_invalidated", store.LastError);
            File.Delete(path);
            store.Invalidate("admin");
            store.EnsureFreshFromFile();
            Assert.Null(store.TryGetActive());
            Assert.Equal("constraint_rule_set_unavailable", store.LastError);
            File.WriteAllText(path, Doc("v2"), new UTF8Encoding(false));
            store.EnsureFreshFromFile();
            Assert.Null(store.TryGetActive());
            Assert.Equal("constraint_rule_set_invalidated", store.LastError);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_rollback_writes_document_and_history_across_restart()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            store.Publish(Doc("v1"));
            store.Publish(Doc("v2"));
            var rolled = store.RollbackTo("v1");
            Assert.Equal(3, rolled.PublishSeq);
            Assert.Contains("ruleSetRevision\":\"v1", File.ReadAllText(path));
            var restarted = new ConstraintRuleSetStore(options);
            Assert.Equal("v1", restarted.TryGetActive()!.Revision);
            Assert.Equal(3, restarted.TryGetActive()!.PublishSeq);
            Assert.Contains("v2", restarted.CachedRevisions);
            var back = restarted.RollbackTo("v2");
            Assert.Equal(4, back.PublishSeq);
            var restartedAgain = new ConstraintRuleSetStore(options);
            Assert.Equal("v2", restartedAgain.TryGetActive()!.Revision);
            Assert.Equal(4, restartedAgain.PublishSeq);
            Assert.Contains("v1", restartedAgain.CachedRevisions);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_maps_io_failure_cleans_temp_files_and_rejects_directory_or_reparse_target()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var directoryTarget = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = dir });
            Assert.Equal("constraint_rule_set_path_directory", directoryTarget.LastError);
            var blocker = Path.Combine(dir, "not-a-dir");
            File.WriteAllText(blocker, "x");
            var badPath = Path.Combine(blocker, "rules.json");
            var bad = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = badPath });
            var error = Assert.Throws<ConstraintSupplyException>(() => bad.Publish(Doc("v1")));
            Assert.Equal("constraint_rule_set_io_error", error.Code);
            Assert.Equal("constraint_rule_set_io_error", bad.LastError);
            Assert.Null(bad.TryGetActive());
            Assert.Empty(Directory.GetFiles(dir, "*.tmp-*"));
            var goodPath = Path.Combine(dir, "rules.json");
            var good = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = goodPath });
            var snapshot = good.Publish(Doc("v1"), "audit-actor");
            Assert.Equal("v1", snapshot.Revision);
            Assert.Empty(Directory.GetFiles(dir, "*.tmp-*"));
            Assert.True(File.Exists(goodPath + ".state.json"));
            Assert.Contains(good.AuditLog, entry => entry.Contains("|audit-actor|publish|v1|"));
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_persists_publishes_hot_reloads_and_keeps_last_good_on_drift_or_invalid_file()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            File.WriteAllText(path, Doc("v1"), new UTF8Encoding(false));
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            Assert.Equal("v1", store.TryGetActive()!.Revision);
            File.WriteAllText(path, Doc("v2"), new UTF8Encoding(false));
            store.EnsureFreshFromFile();
            Assert.Equal("v2", store.TryGetActive()!.Revision);
            Assert.Equal(2, store.TryGetActive()!.PublishSeq);
            File.WriteAllText(path, Doc("v2", "a", "tampered"), new UTF8Encoding(false));
            store.EnsureFreshFromFile();
            Assert.Equal("v2", store.TryGetActive()!.Revision);
            Assert.Equal("constraint_rule_set_revision_conflict", store.LastError);
            File.WriteAllText(path, "{", new UTF8Encoding(false));
            store.EnsureFreshFromFile();
            Assert.Equal("v2", store.TryGetActive()!.Revision);
            var published = store.Publish(Doc("v3"));
            Assert.Equal(3, published.PublishSeq);
            var reloaded = new ConstraintRuleSetStore(options);
            Assert.Equal("v3", reloaded.TryGetActive()!.Revision);
            Assert.Equal(published.ContentHash, reloaded.TryGetActive()!.ContentHash);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public async Task Service_binds_session_and_returns_authority_full_fields_rule_document_capabilities()
    {
        var registry = new SessionBindingRegistry();
        Assert.True(registry.Register("adapter-1", new[] { new BootstrapSessionBinding { SessionId = "s-leader", TeamId = "team-a", Role = "leader" } }).Ok);
        var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions());
        store.Publish(Doc("moss.test.v1"));
        AuthoritySnapshot? loaded = new AuthoritySnapshot
        {
            TeamId = "team-a", LeaderSessionId = "s-leader", LeaderEpoch = 3, AuthoritySeq = 10, ConfigRevision = 5,
            PolicyRevision = 9, RuleSetRevision = 1, ToolPolicyRevision = 4, Status = "active", Incarnation = "inc-1", Initialized = true,
            LeaderMode = "normal", LeaderModeValid = true,
        };
        var service = new ConstraintSupplyService(store, registry, new ConstraintSupplyOptions(), (_, _) => Task.FromResult(loaded));
        var (body, etag) = await service.BuildForSessionAsync("s-leader");
        Assert.Equal(store.TryGetActive()!.ETag, etag);
        var json = JsonSerializer.Serialize(body, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        Assert.Equal("s-leader", root.GetProperty("sessionId").GetString());
        Assert.Equal("team-a", root.GetProperty("teamId").GetString());
        Assert.Equal(10, root.GetProperty("authoritySeq").GetInt64());
        Assert.Equal(3, root.GetProperty("leaderEpoch").GetInt64());
        Assert.Equal("9", root.GetProperty("policyRevision").GetString());
        Assert.Equal(5, root.GetProperty("configRevision").GetInt64());
        Assert.Equal("moss.test.v1", root.GetProperty("ruleSetRevision").GetString());
        Assert.Equal(store.TryGetActive()!.SourceHash, root.GetProperty("ruleSetSourceHash").GetString());
        Assert.Equal("moss.test.v1", root.GetProperty("ruleSetDocument").GetProperty("ruleSetRevision").GetString());
        Assert.True(root.GetProperty("constraintCapabilities").GetProperty("ports").GetArrayLength() >= 9);

        var unavailable = new ConstraintSupplyService(store, registry, new ConstraintSupplyOptions(), (_, _) => Task.FromResult<AuthoritySnapshot?>(null));
        var error = await Assert.ThrowsAsync<ConstraintSupplyException>(() => unavailable.BuildForSessionAsync("s-leader"));
        Assert.Equal(503, error.Status);
        Assert.Equal("authority_unavailable", error.Code);
        var unknown = await Assert.ThrowsAsync<ConstraintSupplyException>(() => service.BuildForSessionAsync("missing"));
        Assert.Equal("unknown_session", unknown.Code);
        loaded = null;
        var stale = await Assert.ThrowsAsync<ConstraintSupplyException>(() => service.BuildForSessionAsync("s-leader"));
        Assert.Equal("authority_unavailable", stale.Code);
        store.Invalidate();
        loaded = new AuthoritySnapshot { TeamId = "team-a", LeaderSessionId = "s-leader", LeaderEpoch = 3, AuthoritySeq = 10, ConfigRevision = 5, PolicyRevision = 9, RuleSetRevision = 1, Status = "active", Incarnation = "inc-1", Initialized = true, LeaderMode = "normal", LeaderModeValid = true };
        var missingRules = await Assert.ThrowsAsync<ConstraintSupplyException>(() => service.BuildForSessionAsync("s-leader"));
        Assert.Equal("constraint_rule_set_unavailable", missingRules.Code);
    }

    [Fact]
    public async Task Routes_enforce_loopback_tokens_etag_no_store_and_record_admin_mutation_audit()
    {
        var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions());
        var supplyOptions = new ConstraintSupplyOptions();
        var registry = new SessionBindingRegistry();
        Assert.True(registry.Register("adapter-route", new[] { new BootstrapSessionBinding { SessionId = "route-leader", TeamId = "team-a", Role = "leader" } }).Ok);
        AuthoritySnapshot snapshot = new()
        {
            TeamId = "team-a", LeaderSessionId = "route-leader", LeaderEpoch = 3, AuthoritySeq = 10, ConfigRevision = 5,
            PolicyRevision = 9, RuleSetRevision = 1, ToolPolicyRevision = 4, Status = "active", Incarnation = "inc-1", Initialized = true,
            LeaderMode = "normal", LeaderModeValid = true,
        };
        await using var host = await HooksTestFactory.StartAsync(configureServices: services =>
        {
            services.AddSingleton(registry);
            services.AddSingleton(supplyOptions);
            services.AddSingleton(store);
            services.AddSingleton(new ConstraintSupplyService(store, registry, supplyOptions, (_, _) => Task.FromResult<AuthoritySnapshot?>(snapshot)));
        });
        var sessionTokens = host.Services.GetRequiredService<SessionTokenRegistry>();
        var selfToken = sessionTokens.Issue("route-leader");
        var otherToken = sessionTokens.Issue("route-other");
        var docV1 = Doc("route-v1");
        var docV2 = Doc("route-v2");
        var admin = host.HooksOptions.AdminToken;
        var adapter = host.HooksOptions.AdapterToken;
        var panel = host.HooksOptions.PanelToken;

        var publishNoToken = await HooksTestFactory.SendAsync(host.Client, "POST", "/v1/constraint/rule-set/publish", null, docV1);
        Assert.Equal(403, publishNoToken.Status);
        var publishPanel = await HooksTestFactory.SendAsync(host.Client, "POST", "/v1/constraint/rule-set/publish", panel, docV1);
        Assert.Equal(403, publishPanel.Status);
        var publishAdmin = await HooksTestFactory.SendAsync(host.Client, "POST", "/v1/constraint/rule-set/publish", admin, docV1);
        Assert.Equal(200, publishAdmin.Status);
        Assert.Equal("route-v1", publishAdmin.Body!.Value.GetProperty("revision").GetString());
        Assert.Contains(store.AuditLog, entry => entry.Contains("|admin|publish|route-v1|"));
        var publishAdapter = await HooksTestFactory.SendAsync(host.Client, "POST", "/v1/constraint/rule-set/publish", adapter, docV2);
        Assert.Equal(200, publishAdapter.Status);
        Assert.Contains(store.AuditLog, entry => entry.Contains("|adapter|publish|route-v2|"));

        var noToken = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/session/route-leader/constraint-supply", null);
        Assert.Equal(401, noToken.Status);
        var wrongToken = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/session/route-leader/constraint-supply", "wrong-token");
        Assert.Equal(401, wrongToken.Status);
        var otherSession = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/session/route-leader/constraint-supply", otherToken);
        Assert.Equal(401, otherSession.Status);
        foreach (var token in new[] { selfToken, admin, adapter, panel })
        {
            var response = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/session/route-leader/constraint-supply", token);
            Assert.Equal(200, response.Status);
            Assert.Equal(store.TryGetActive()!.ETag, response.Response.Headers.ETag?.Tag);
            Assert.Contains("no-store", response.Response.Headers.CacheControl?.ToString() ?? "");
            Assert.Equal("route-v2", response.Body!.Value.GetProperty("ruleSetRevision").GetString());
        }

        var rollbackPanel = await HooksTestFactory.SendAsync(host.Client, "POST", "/v1/constraint/rule-set/rollback", panel, new { targetRevision = "route-v1" });
        Assert.Equal(403, rollbackPanel.Status);
        var rollbackAdapter = await HooksTestFactory.SendAsync(host.Client, "POST", "/v1/constraint/rule-set/rollback", adapter, new { targetRevision = "route-v1" });
        Assert.Equal(200, rollbackAdapter.Status);
        Assert.Contains(store.AuditLog, entry => entry.Contains("|adapter|rollback|route-v1|"));
        var invalidateAdapter = await HooksTestFactory.SendAsync(host.Client, "POST", "/v1/constraint/rule-set/invalidate", adapter, new { });
        Assert.Equal(200, invalidateAdapter.Status);
        Assert.Contains(store.AuditLog, entry => entry.Contains("|adapter|invalidate|route-v1"));
        var unavailable = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/session/route-leader/constraint-supply", admin);
        Assert.Equal(503, unavailable.Status);
        Assert.Equal("constraint_rule_set_unavailable", unavailable.Body!.Value.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public async Task Routes_expose_degraded_management_status_to_admin_and_adapter_only()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-supply-status-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var healthy = new ConstraintRuleSetStore(options);
            healthy.Publish(Doc("v1"));
            File.WriteAllText(path + ".intent.json", "{broken", new UTF8Encoding(false));
            var degradedStore = new ConstraintRuleSetStore(options);
            Assert.True(degradedStore.IsDegraded);
            Assert.Null(degradedStore.TryGetActive());
            Assert.Equal("constraint_rule_set_intent_corrupt", degradedStore.LastError);
            Assert.True(File.Exists(path + ".degraded.json"));
            var registry = new SessionBindingRegistry();
            var supplyOptions = new ConstraintSupplyOptions();
            await using var host = await HooksTestFactory.StartAsync(configureServices: services =>
            {
                services.AddSingleton(registry);
                services.AddSingleton(supplyOptions);
                services.AddSingleton(degradedStore);
                services.AddSingleton(new ConstraintSupplyService(degradedStore, registry, supplyOptions, (_, _) => Task.FromResult<AuthoritySnapshot?>(null)));
            });
            var noToken = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/constraint/rule-set/status", null);
            Assert.Equal(403, noToken.Status);
            var wrongToken = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/constraint/rule-set/status", "wrong-token");
            Assert.Equal(403, wrongToken.Status);
            var admin = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/constraint/rule-set/status", host.HooksOptions.AdminToken);
            Assert.Equal(200, admin.Status);
            var body = admin.Body!.Value;
            Assert.True(body.GetProperty("degraded").GetBoolean());
            Assert.Equal("constraint_rule_set_intent_corrupt", body.GetProperty("degradedCode").GetString());
            Assert.Equal("constraint_rule_set_intent_corrupt", body.GetProperty("lastError").GetString());
            Assert.True(body.GetProperty("degradedMarker").GetBoolean());
            Assert.True(body.GetProperty("intentPresent").GetBoolean());
            Assert.False(body.GetProperty("active").GetBoolean());
            Assert.True(body.GetProperty("ruleSetFileConfigured").GetBoolean());
            var adapter = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/constraint/rule-set/status", host.HooksOptions.AdapterToken);
            Assert.Equal(200, adapter.Status);
            Assert.True(adapter.Body!.Value.GetProperty("degraded").GetBoolean());
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public async Task Routes_status_never_echoes_tokens_and_serves_consistent_concurrent_reads()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-supply-status-concurrent-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            var published = store.Publish(Doc("v1"));
            var registry = new SessionBindingRegistry();
            var supplyOptions = new ConstraintSupplyOptions();
            await using var host = await HooksTestFactory.StartAsync(configureServices: services =>
            {
                services.AddSingleton(registry);
                services.AddSingleton(supplyOptions);
                services.AddSingleton(store);
                services.AddSingleton(new ConstraintSupplyService(store, registry, supplyOptions, (_, _) => Task.FromResult<AuthoritySnapshot?>(null)));
            });
            var stateBefore = File.ReadAllBytes(path + ".state.json");
            var auditBefore = File.ReadAllBytes(path + ".audit.jsonl");
            var wrongToken = "wrong-status-token-must-not-echo";
            var denied = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/constraint/rule-set/status", wrongToken);
            Assert.Equal(403, denied.Status);
            var deniedText = await denied.Response.Content.ReadAsStringAsync();
            Assert.DoesNotContain(wrongToken, deniedText);
            Assert.DoesNotContain(host.HooksOptions.AdminToken, deniedText);
            Assert.DoesNotContain(host.HooksOptions.AdapterToken, deniedText);
            Assert.Equal("forbidden", denied.Body!.Value.GetProperty("error").GetProperty("code").GetString());
            var read = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/constraint/rule-set/status", host.HooksOptions.AdminToken);
            Assert.Equal(200, read.Status);
            var readText = await read.Response.Content.ReadAsStringAsync();
            Assert.DoesNotContain(host.HooksOptions.AdminToken, readText);
            Assert.DoesNotContain(host.HooksOptions.AdapterToken, readText);
            Assert.DoesNotContain(host.HooksOptions.PanelToken, readText);
            var body = read.Body!.Value;
            Assert.True(body.GetProperty("active").GetBoolean());
            Assert.Equal("v1", body.GetProperty("activeRevision").GetString());
            Assert.Equal(published.SourceHash, body.GetProperty("activeSourceHash").GetString());
            Assert.Equal(published.ContentHash, body.GetProperty("activeContentHash").GetString());
            Assert.Equal(1, body.GetProperty("publishSeq").GetInt64());
            Assert.False(body.GetProperty("degraded").GetBoolean());
            Assert.False(body.GetProperty("degradedMarker").GetBoolean());
            Assert.False(body.GetProperty("intentPresent").GetBoolean());
            Assert.True(body.GetProperty("lastError").ValueKind == JsonValueKind.Null);
            var reads = await Task.WhenAll(Enumerable.Range(0, 24).Select(_ => HooksTestFactory.SendAsync(host.Client, "GET", "/v1/constraint/rule-set/status", host.HooksOptions.AdminToken)));
            Assert.All(reads, item =>
            {
                Assert.Equal(200, item.Status);
                var value = item.Body!.Value;
                Assert.True(value.GetProperty("active").GetBoolean());
                Assert.Equal("v1", value.GetProperty("activeRevision").GetString());
                Assert.Equal(published.SourceHash, value.GetProperty("activeSourceHash").GetString());
                Assert.Equal(1, value.GetProperty("publishSeq").GetInt64());
                Assert.False(value.GetProperty("degraded").GetBoolean());
                Assert.False(value.GetProperty("intentPresent").GetBoolean());
                Assert.Equal(read.Body!.Value.GetProperty("auditCount").GetInt32(), value.GetProperty("auditCount").GetInt32());
            });
            Assert.Equal(stateBefore, File.ReadAllBytes(path + ".state.json"));
            Assert.Equal(auditBefore, File.ReadAllBytes(path + ".audit.jsonl"));
            Assert.Equal("v1", store.TryGetActive()!.Revision);
            var wrongMethod = await HooksTestFactory.SendAsync(host.Client, "POST", "/v1/constraint/rule-set/status", host.HooksOptions.AdminToken);
            Assert.Equal(405, wrongMethod.Status);
            var invalidated = await HooksTestFactory.SendAsync(host.Client, "POST", "/v1/constraint/rule-set/invalidate", host.HooksOptions.AdminToken);
            Assert.Equal(200, invalidated.Status);
            var afterInvalidate = await HooksTestFactory.SendAsync(host.Client, "GET", "/v1/constraint/rule-set/status", host.HooksOptions.AdapterToken);
            Assert.Equal(200, afterInvalidate.Status);
            var invalidBody = afterInvalidate.Body!.Value;
            Assert.False(invalidBody.GetProperty("active").GetBoolean());
            Assert.True(invalidBody.GetProperty("activeRevision").ValueKind == JsonValueKind.Null);
            Assert.True(invalidBody.GetProperty("publishSeq").ValueKind == JsonValueKind.Null);
            Assert.Equal("constraint_rule_set_invalidated", invalidBody.GetProperty("lastError").GetString());
            Assert.False(invalidBody.GetProperty("degraded").GetBoolean());
            Assert.False(invalidBody.GetProperty("degradedMarker").GetBoolean());
            Assert.True(invalidBody.GetProperty("ruleSetFileConfigured").GetBoolean());
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public async Task Real_kestrel_host_and_node_client_roundtrip_large_supply_document_over_network()
    {
        var root = FindRepoRoot();
        var dir = Path.Combine(Path.GetTempPath(), "moss-supply-e2e-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var probe = Path.Combine(root, "node", "test", "constraint-supply-e2e-probe.mjs");
            var docPath = Path.Combine(dir, "large-rule-set.json");
            var generated = await RunNodeAsync($"\"{probe}\" generate \"{docPath}\" 1200000");
            Assert.Equal(0, generated.Exit);
            using var generatedJson = JsonDocument.Parse(generated.Stdout.Trim().Split('\n').Last());
            var expectedRules = generatedJson.RootElement.GetProperty("rules").GetInt32();
            var generatedSourceHash = generatedJson.RootElement.GetProperty("sourceHash").GetString();
            var largeDocument = File.ReadAllText(docPath);
            Assert.InRange(new FileInfo(docPath).Length, 1_000_001, 1_500_000);
            var storeOptions = new ConstraintSupplyOptions { RuleSetFile = Path.Combine(dir, "host-rules.json") };
            var store = new ConstraintRuleSetStore(storeOptions);
            var supplyOptions = new ConstraintSupplyOptions();
            var registry = new SessionBindingRegistry();
            Assert.True(registry.Register("adapter-e2e", new[] { new BootstrapSessionBinding { SessionId = "route-leader", TeamId = "team-a", Role = "leader" } }).Ok);
            AuthoritySnapshot snapshot = new()
            {
                TeamId = "team-a", LeaderSessionId = "route-leader", LeaderEpoch = 3, AuthoritySeq = 10, ConfigRevision = 5,
                PolicyRevision = 9, RuleSetRevision = 1, ToolPolicyRevision = 4, Status = "active", Incarnation = "inc-1", Initialized = true,
                LeaderMode = "normal", LeaderModeValid = true,
            };
            await using var host = await HooksTestFactory.StartAsync(configureServices: services =>
            {
                services.AddSingleton(registry);
                services.AddSingleton(supplyOptions);
                services.AddSingleton(store);
                services.AddSingleton(new ConstraintSupplyService(store, registry, supplyOptions, (_, _) => Task.FromResult<AuthoritySnapshot?>(snapshot)));
            });
            using var e2eClient = new HttpClient { BaseAddress = host.Client.BaseAddress, Timeout = TimeSpan.FromSeconds(30) };
            var publishStarted = Stopwatch.StartNew();
            var publish = await HooksTestFactory.SendAsync(e2eClient, "POST", "/v1/constraint/rule-set/publish", host.HooksOptions.AdminToken, largeDocument);
            publishStarted.Stop();
            Assert.Equal(200, publish.Status);
            var active = store.TryGetActive()!;
            Assert.Equal("moss.e2e.large.v1", active.Revision);
            Assert.Equal(generatedSourceHash, active.SourceHash);
            Assert.True(File.Exists(storeOptions.RuleSetFile));
            var hostFileHash = HashText(File.ReadAllText(storeOptions.RuleSetFile!));
            Assert.Equal(active.ContentHash, hostFileHash);
            var fetched = await RunNodeAsync($"\"{probe}\" fetch \"{host.BaseUrl}\" \"{host.HooksOptions.AdapterToken}\" \"route-leader\" \"{docPath}\" 5");
            Assert.True(fetched.Exit == 0, fetched.Stderr);
            using var fetchedJson = JsonDocument.Parse(fetched.Stdout.Trim().Split('\n').Last());
            var info = fetchedJson.RootElement;
            Assert.Equal(expectedRules, info.GetProperty("rules").GetInt32());
            Assert.Equal("moss.e2e.large.v1", info.GetProperty("ruleSetRevision").GetString());
            Assert.True(info.GetProperty("responseBytes").GetInt64() > 1_000_000);
            Assert.True(info.GetProperty("fetchMs").GetDouble() > 0);
            Assert.True(info.GetProperty("maxFetchMs").GetDouble() >= info.GetProperty("fetchMs").GetDouble());
            Assert.Equal(5, info.GetProperty("runs").GetArrayLength());
            Assert.All(info.GetProperty("runs").EnumerateArray(), run => Assert.True(run.GetDouble() > 0));
            Assert.Equal(generatedSourceHash, info.GetProperty("ruleSetSourceHash").GetString());
            Assert.Equal(generatedSourceHash, info.GetProperty("expectedSourceHash").GetString());
            Assert.Equal(generatedSourceHash, info.GetProperty("recompiledSourceHash").GetString());
            Assert.True(info.GetProperty("sourceHashMatch").GetBoolean());
            Assert.True(info.GetProperty("perRuleMatch").GetBoolean());
            Assert.Equal(expectedRules, info.GetProperty("expectedRules").GetInt32());
            Assert.Equal(200, info.GetProperty("headersStatus").GetInt32());
            Assert.Equal(active.ETag, info.GetProperty("etag").GetString());
            Assert.Contains("no-store", info.GetProperty("cacheControl").GetString() ?? "");
            Assert.Equal(401, info.GetProperty("wrongTokenStatus").GetInt32());
            Assert.Equal("response_too_large", info.GetProperty("ordinaryRejected").GetString());
            Assert.Equal("response_too_large", info.GetProperty("tightLimitRejected").GetString());
            Assert.Equal("timeout", info.GetProperty("timeoutRejected").GetString());
            Assert.Equal("cancelled", info.GetProperty("cancelledRejected").GetString());
            var oversizedPath = Path.Combine(dir, "oversized-rule-set.json");
            var generatedOversized = await RunNodeAsync($"\"{probe}\" generate \"{oversizedPath}\" 1600000 \"moss.e2e.oversize.v1\"");
            Assert.Equal(0, generatedOversized.Exit);
            Assert.True(new FileInfo(oversizedPath).Length > 1_500_000);
            var oversizedDocument = File.ReadAllText(oversizedPath);
            var publishTooLarge = await HooksTestFactory.SendAsync(e2eClient, "POST", "/v1/constraint/rule-set/publish", host.HooksOptions.AdminToken, oversizedDocument);
            Assert.Equal(413, publishTooLarge.Status);
            Assert.Equal("constraint_rule_set_too_large", publishTooLarge.Body!.Value.GetProperty("error").GetProperty("code").GetString());
            var malformedOversized = await HooksTestFactory.SendAsync(e2eClient, "POST", "/v1/constraint/rule-set/publish", host.HooksOptions.AdminToken, new string('{', 1_600_000));
            Assert.Equal(413, malformedOversized.Status);
            Assert.Equal("constraint_rule_set_too_large", malformedOversized.Body!.Value.GetProperty("error").GetProperty("code").GetString());
            var malformed = await HooksTestFactory.SendAsync(e2eClient, "POST", "/v1/constraint/rule-set/publish", host.HooksOptions.AdminToken, "{\"bad\":");
            Assert.True(malformed.Status >= 400 && malformed.Status < 500);
            var malformedCode = malformed.Body!.Value.GetProperty("error").GetProperty("code").GetString();
            Assert.Equal("constraint_rule_set_invalid_json", malformedCode);
            Assert.Equal("moss.e2e.large.v1", store.TryGetActive()!.Revision);
            Assert.Equal(generatedSourceHash, store.TryGetActive()!.SourceHash);
            Assert.Equal(hostFileHash, HashText(File.ReadAllText(storeOptions.RuleSetFile!)));
            Assert.True(publishStarted.ElapsedMilliseconds >= 0);
            var artifactPath = Environment.GetEnvironmentVariable("MOSS_SUPPLY_E2E_ARTIFACT");
            if (!string.IsNullOrEmpty(artifactPath))
            {
                File.WriteAllText(artifactPath, JsonSerializer.Serialize(new
                {
                    host = "real Kestrel loopback + real Node MossHttpClient",
                    documentBytes = new FileInfo(docPath).Length, rules = expectedRules,
                    publishMs = publishStarted.ElapsedMilliseconds,
                    fetchMs = info.GetProperty("fetchMs").GetDouble(), responseBytes = info.GetProperty("responseBytes").GetInt64(),
                    maxFetchMs = info.GetProperty("maxFetchMs").GetDouble(), runs = info.GetProperty("runs").EnumerateArray().Select(x => x.GetDouble()).ToArray(),
                    ordinaryRejected = info.GetProperty("ordinaryRejected").GetString(), tightLimitRejected = info.GetProperty("tightLimitRejected").GetString(),
                    timeoutRejected = info.GetProperty("timeoutRejected").GetString(), cancelledRejected = info.GetProperty("cancelledRejected").GetString(),
                    sourceHashMatch = info.GetProperty("sourceHashMatch").GetBoolean(), perRuleMatch = info.GetProperty("perRuleMatch").GetBoolean(),
                    etag = info.GetProperty("etag").GetString(), cacheControl = info.GetProperty("cacheControl").GetString(),
                    wrongTokenStatus = info.GetProperty("wrongTokenStatus").GetInt32(), hostFileHash, hostFileBytes = new FileInfo(storeOptions.RuleSetFile!).Length,
                    oversizedStatus = publishTooLarge.Status, malformedOversizedStatus = malformedOversized.Status,
                    malformedStatus = malformed.Status, malformedCode,
                }));
            }
        }
        finally { TryDelete(dir); }
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "node", "constraint"))) dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("repo root not found");
    }

    [Fact]
    public async Task Node_child_runner_times_out_cancels_and_kills_process_tree()
    {
        var timed = Stopwatch.StartNew();
        await Assert.ThrowsAsync<TimeoutException>(() => RunNodeAsync("-e \"setInterval(()=>{},1000)\"", 250));
        timed.Stop();
        Assert.True(timed.ElapsedMilliseconds < 5000);
        using var cancellation = new CancellationTokenSource(180);
        var cancelled = Stopwatch.StartNew();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => RunNodeAsync("-e \"setInterval(()=>{},1000)\"", 15000, cancellation.Token));
        cancelled.Stop();
        Assert.True(cancelled.ElapsedMilliseconds < 5000);
    }

    private static async Task<(int Exit, string Stdout, string Stderr)> RunNodeAsync(string arguments, int timeoutMs = 15000, CancellationToken cancellationToken = default)
    {
        using var process = Process.Start(new ProcessStartInfo("node", arguments)
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
        }) ?? throw new InvalidOperationException("node process could not start");
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(timeoutMs);
        try { await process.WaitForExitAsync(timeout.Token); }
        catch (OperationCanceledException)
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { }
            try { await process.WaitForExitAsync(); } catch { }
            try { await Task.WhenAll(stdout, stderr).WaitAsync(TimeSpan.FromSeconds(2)); } catch { }
            if (cancellationToken.IsCancellationRequested) throw new OperationCanceledException("node process cancelled", cancellationToken);
            throw new TimeoutException($"node process exceeded {timeoutMs}ms");
        }
        return (process.ExitCode, await stdout, await stderr);
    }

    [Fact]
    public void Store_rejects_cross_mismatched_sidecar_and_rebuilds_from_actual_file_with_error()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            var v1 = store.Publish(Doc("v1"));
            var v2 = store.Publish(Doc("v2"));
            var statePath = path + ".state.json";
            var stateText = File.ReadAllText(statePath);
            stateText = stateText.Replace(v1.ContentHash, v2.ContentHash, StringComparison.Ordinal).Replace("\"activeRevision\":\"v2\"", "\"activeRevision\":\"v1\"", StringComparison.Ordinal);
            File.WriteAllText(statePath, stateText, new UTF8Encoding(false));
            var restored = new ConstraintRuleSetStore(options);
            Assert.Equal("v2", restored.TryGetActive()!.Revision);
            Assert.Equal(v2.ContentHash, restored.TryGetActive()!.ContentHash);
            Assert.Contains("\"ruleSetRevision\":\"v2\"", restored.TryGetActive()!.DocumentJson);
            Assert.Equal("constraint_rule_set_state_mismatch", restored.LastError);
            Assert.Equal(v2.ContentHash, ContentHashOf(File.ReadAllBytes(path)));
            var fresh = new ConstraintRuleSetStore(options);
            Assert.Equal("v2", fresh.TryGetActive()!.Revision);
            Assert.Null(fresh.LastError);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_bounds_history_state_and_audit_sizes_and_enforces_rollback_window_across_restart()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var options = new ConstraintSupplyOptions { RuleSetFile = path, MaxHistoryRevisions = 3, MaxStateBytes = 8_000_000, MaxAuditBytes = 200_000 };
            var store = new ConstraintRuleSetStore(options);
            foreach (var revision in new[] { "v1", "v2", "v3", "v4" }) store.Publish(Doc(revision));
            Assert.Equal(3, store.CachedRevisions.Count);
            Assert.DoesNotContain("v1", store.CachedRevisions);
            Assert.Equal("constraint_rule_set_unknown_revision", Assert.Throws<ConstraintSupplyException>(() => store.RollbackTo("v1")).Code);
            Assert.True(new FileInfo(path + ".state.json").Length <= options.MaxStateBytes);
            var rolled = store.RollbackTo("v2");
            Assert.Equal(5, rolled.PublishSeq);
            var restarted = new ConstraintRuleSetStore(options);
            Assert.Equal("v2", restarted.TryGetActive()!.Revision);
            Assert.Null(restarted.LastError);
            Assert.Equal(5, restarted.TryGetActive()!.PublishSeq);
            Assert.True(restarted.CachedRevisions.Count <= 3);
            Assert.DoesNotContain("v1", restarted.CachedRevisions);
            Assert.Equal(6, restarted.RollbackTo("v4").PublishSeq);
            var tight = new ConstraintSupplyOptions { RuleSetFile = Path.Combine(dir, "tight.json"), MaxHistoryRevisions = 3, MaxStateBytes = 300 };
            var tooSmall = new ConstraintRuleSetStore(tight);
            var error = Assert.Throws<ConstraintSupplyException>(() => tooSmall.Publish(Doc("v1")));
            Assert.Equal("constraint_rule_set_state_too_large", error.Code);
            Assert.Equal("constraint_rule_set_state_too_large", tooSmall.LastError);
            Assert.False(File.Exists(Path.Combine(dir, "tight.json")));
            File.WriteAllText(path + ".state.json", new string('x', 8_000_001), new UTF8Encoding(false));
            var oversizedState = new ConstraintRuleSetStore(options);
            Assert.Equal("v4", oversizedState.TryGetActive()!.Revision);
            Assert.Equal("constraint_rule_set_state_too_large", oversizedState.LastError);
            Assert.True(new FileInfo(path + ".state.json").Length <= options.MaxStateBytes);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_keeps_durable_bounded_audit_with_active_revision_on_invalidate_and_recovers_file_cache_semantics()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            store.Publish(Doc("v1"), "admin");
            store.Publish(Doc("v2"), "adapter");
            store.Invalidate("panel");
            Assert.Null(store.TryGetActive());
            Assert.Equal("constraint_rule_set_invalidated", store.LastError);
            Assert.Contains(store.AuditLog, entry => entry.Contains("|panel|invalidate|v2|"));
            Assert.True(File.Exists(path + ".audit.jsonl"));
            File.WriteAllText(path + ".audit.jsonl", string.Concat(Enumerable.Repeat("{\"atMs\":1,\"actor\":\"a\",\"action\":\"publish\",\"revision\":\"r\",\"contentHash\":\"h\"}\n", 300)), new UTF8Encoding(false));
            var restarted = new ConstraintRuleSetStore(options);
            Assert.Null(restarted.TryGetActive());
            Assert.Equal("constraint_rule_set_invalidated", restarted.LastError);
            Assert.InRange(restarted.AuditLog.Count, 1, 256);
            Assert.Contains(restarted.AuditLog, entry => entry.Contains("|a|publish|r|h"));
            Assert.InRange(restarted.AuditLog.Count, 1, 256);
            restarted.Invalidate("admin");
            restarted.EnsureFreshFromFile();
            Assert.Null(restarted.TryGetActive());
            Assert.Equal("constraint_rule_set_invalidated", restarted.LastError);
            var reactivated = restarted.Publish(Doc("v3"), "admin");
            Assert.Equal("v3", reactivated.Revision);
            Assert.Equal(3, reactivated.PublishSeq);
            Assert.Equal("v3", restarted.TryGetActive()!.Revision);
            Assert.False(File.Exists(path + ".inactive.json"));
            var inMemory = new ConstraintRuleSetStore(new ConstraintSupplyOptions());
            inMemory.Publish(Doc("v1"));
            inMemory.Invalidate();
            inMemory.EnsureFreshFromFile();
            Assert.Null(inMemory.TryGetActive());
            Assert.Equal("constraint_rule_set_invalidated", inMemory.LastError);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_rejects_reparse_parent_path_when_symlink_creation_is_available()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        var target = Path.Combine(dir, "target");
        var link = Path.Combine(dir, "link");
        Directory.CreateDirectory(target);
        try
        {
            try { Directory.CreateSymbolicLink(link, target); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                using var process = Process.Start(new ProcessStartInfo("cmd.exe", "/c mklink /J \"" + link + "\" \"" + target + "\"") { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true });
                Assert.NotNull(process);
                process!.WaitForExit(5000);
                Assert.True(Directory.Exists(link) && (File.GetAttributes(link) & FileAttributes.ReparsePoint) != 0, "unable to create symlink or junction for reparse test");
            }
            Assert.True((File.GetAttributes(link) & FileAttributes.ReparsePoint) != 0);
            var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = Path.Combine(link, "rules.json") });
            Assert.Equal("constraint_rule_set_path_reparse", store.LastError);
            var nested = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = Path.Combine(link, "sub", "rules.json") });
            Assert.Equal("constraint_rule_set_path_reparse", nested.LastError);
        }
        finally { TryDelete(dir); }
    }

    private static string ContentHashOf(byte[] bytes) => "sha256:" + Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    [Fact]
    public void Store_audit_failure_is_a_commit_point_and_leaves_publish_rollback_invalidate_reload_unchanged()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var auditPath = path + ".audit.jsonl";
            var statePath = path + ".state.json";
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            var v1 = store.Publish(Doc("v1"), "admin");
            var originalFile = File.ReadAllBytes(path);
            var originalState = File.ReadAllBytes(statePath);
            var originalAudit = File.ReadAllBytes(auditPath);
            var originalLog = store.AuditLog.ToList();
            File.Delete(auditPath);
            Directory.CreateDirectory(auditPath);
            var publishError = Assert.Throws<ConstraintSupplyException>(() => store.Publish(Doc("v2"), "admin"));
            Assert.Equal("constraint_rule_set_audit_failed", publishError.Code);
            Assert.Equal("constraint_rule_set_audit_failed", store.LastError);
            Assert.Equal("v1", store.TryGetActive()!.Revision);
            Assert.Equal(1, store.TryGetActive()!.PublishSeq);
            Assert.Equal(v1.ContentHash, store.TryGetActive()!.ContentHash);
            Assert.Equal(originalFile, File.ReadAllBytes(path));
            Assert.Equal(originalState, File.ReadAllBytes(statePath));
            Assert.Equal(new[] { "v1" }, store.CachedRevisions.ToArray());
            Assert.Equal(originalLog, store.AuditLog.ToArray());
            Directory.Delete(auditPath);
            File.WriteAllBytes(auditPath, originalAudit);
            var invalidateSetup = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = Path.Combine(dir, "inv.json") });
            var invPath = Path.Combine(dir, "inv.json");
            var invAudit = invPath + ".audit.jsonl";
            invalidateSetup.Publish(Doc("v1"));
            invalidateSetup.Publish(Doc("v2"));
            var invFile = File.ReadAllBytes(invPath);
            var invState = File.ReadAllBytes(invPath + ".state.json");
            var invLog = invalidateSetup.AuditLog.ToList();
            File.Delete(invAudit);
            Directory.CreateDirectory(invAudit);
            var rollbackError = Assert.Throws<ConstraintSupplyException>(() => invalidateSetup.RollbackTo("v1", "admin"));
            Assert.Equal("constraint_rule_set_audit_failed", rollbackError.Code);
            Assert.Equal("constraint_rule_set_audit_failed", invalidateSetup.LastError);
            Assert.Equal("v2", invalidateSetup.TryGetActive()!.Revision);
            Assert.Equal(2, invalidateSetup.TryGetActive()!.PublishSeq);
            Assert.Equal(invFile, File.ReadAllBytes(invPath));
            Assert.Equal(invState, File.ReadAllBytes(invPath + ".state.json"));
            Assert.Equal(invLog, invalidateSetup.AuditLog.ToArray());
            var invalidateError = Assert.Throws<ConstraintSupplyException>(() => invalidateSetup.Invalidate("admin"));
            Assert.Equal("constraint_rule_set_audit_failed", invalidateError.Code);
            Assert.Equal("constraint_rule_set_audit_failed", invalidateSetup.LastError);
            Assert.Equal("v2", invalidateSetup.TryGetActive()!.Revision);
            Assert.Equal(invLog, invalidateSetup.AuditLog.ToArray());
            Directory.Delete(invAudit);
            var reloadPath = Path.Combine(dir, "reload.json");
            var reloadAudit = reloadPath + ".audit.jsonl";
            var reload = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = reloadPath });
            reload.Publish(Doc("v1"));
            var reloadLog = reload.AuditLog.ToList();
            File.WriteAllText(reloadPath, Doc("v2"), new UTF8Encoding(false));
            File.Delete(reloadAudit);
            Directory.CreateDirectory(reloadAudit);
            reload.EnsureFreshFromFile();
            Assert.Equal("constraint_rule_set_audit_failed", reload.LastError);
            Assert.Equal("v1", reload.TryGetActive()!.Revision);
            Assert.Equal(new[] { "v1" }, reload.CachedRevisions.ToArray());
            Assert.Equal(reloadLog, reload.AuditLog.ToArray());
            Directory.Delete(reloadAudit);
            reload.EnsureFreshFromFile();
            Assert.Equal("v2", reload.TryGetActive()!.Revision);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_bounds_new_audit_size_and_reports_bad_or_oversized_audit_on_load()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var auditPath = path + ".audit.jsonl";
            var bounded = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = path, MaxAuditBytes = 180 });
            bounded.Publish(Doc("v1"));
            bounded.Publish(Doc("v2"));
            bounded.Publish(Doc("v3"));
            Assert.True(new FileInfo(auditPath).Length <= 180);
            var restartedBounded = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = path, MaxAuditBytes = 180 });
            Assert.Contains(restartedBounded.AuditLog, entry => entry.Contains("|publish|v3|"));
            Assert.True(restartedBounded.AuditLog.Count <= 2);
            var tooSmallPath = Path.Combine(dir, "small.json");
            var tooSmall = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = tooSmallPath, MaxAuditBytes = 10 });
            var error = Assert.Throws<ConstraintSupplyException>(() => tooSmall.Publish(Doc("v1")));
            Assert.Equal("constraint_rule_set_audit_failed", error.Code);
            Assert.Equal("constraint_rule_set_audit_failed", tooSmall.LastError);
            Assert.Null(tooSmall.TryGetActive());
            Assert.False(File.Exists(tooSmallPath));
            Assert.Empty(tooSmall.AuditLog);
            File.WriteAllText(auditPath, "{bad-json}\n", new UTF8Encoding(false));
            var bad = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = path });
            Assert.Equal("v3", bad.TryGetActive()!.Revision);
            Assert.Equal("constraint_rule_set_audit_invalid", bad.LastError);
            File.WriteAllText(auditPath, new string('x', 1_000_001), new UTF8Encoding(false));
            var oversized = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = path });
            Assert.Equal("v3", oversized.TryGetActive()!.Revision);
            Assert.Equal("constraint_rule_set_audit_too_large", oversized.LastError);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_readonly_audit_write_failure_is_commit_safe()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var auditPath = path + ".audit.jsonl";
            var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = path });
            store.Publish(Doc("v1"));
            var fileBefore = File.ReadAllBytes(path);
            var stateBefore = File.ReadAllBytes(path + ".state.json");
            var logBefore = store.AuditLog.ToList();
            File.SetAttributes(auditPath, FileAttributes.ReadOnly);
            try
            {
                var error = Assert.Throws<ConstraintSupplyException>(() => store.Publish(Doc("v2")));
                Assert.Equal("constraint_rule_set_audit_failed", error.Code);
                Assert.Equal("constraint_rule_set_audit_failed", store.LastError);
                Assert.Equal("v1", store.TryGetActive()!.Revision);
                Assert.Equal(fileBefore, File.ReadAllBytes(path));
                Assert.Equal(stateBefore, File.ReadAllBytes(path + ".state.json"));
                Assert.Equal(logBefore, store.AuditLog.ToArray());
            }
            finally { File.SetAttributes(auditPath, FileAttributes.Normal); }
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_state_write_failure_rolls_back_document_and_audit_without_revival()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var auditPath = path + ".audit.jsonl";
            var statePath = path + ".state.json";
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            var v1 = store.Publish(Doc("v1"));
            var docBefore = File.ReadAllBytes(path);
            var stateBefore = File.ReadAllBytes(statePath);
            var auditBefore = File.ReadAllBytes(auditPath);
            var logBefore = store.AuditLog.ToList();
            File.Delete(statePath);
            Directory.CreateDirectory(statePath);
            var publishError = Assert.Throws<ConstraintSupplyException>(() => store.Publish(Doc("v2")));
            Assert.Equal("constraint_rule_set_path_directory", publishError.Code);
            Assert.Equal("constraint_rule_set_path_directory", store.LastError);
            Assert.Equal("v1", store.TryGetActive()!.Revision);
            Assert.Equal(1, store.TryGetActive()!.PublishSeq);
            Assert.Equal(v1.ContentHash, store.TryGetActive()!.ContentHash);
            Assert.Equal(docBefore, File.ReadAllBytes(path));
            Assert.Equal(auditBefore, File.ReadAllBytes(auditPath));
            Assert.Equal(logBefore, store.AuditLog.ToArray());
            Assert.Equal(new[] { "v1" }, store.CachedRevisions.ToArray());
            Assert.False(File.Exists(path + ".intent.json"));
            Directory.Delete(statePath);
            store.EnsureFreshFromFile();
            Assert.Equal("v1", store.TryGetActive()!.Revision);
            Assert.Equal(docBefore, File.ReadAllBytes(path));
            Assert.Equal(new[] { "v1" }, store.CachedRevisions.ToArray());
            var restarted = new ConstraintRuleSetStore(options);
            Assert.Equal("v1", restarted.TryGetActive()!.Revision);
            Assert.Equal(docBefore, File.ReadAllBytes(path));
            Assert.DoesNotContain(restarted.AuditLog, entry => entry.Contains("|publish|v2|"));
            ConstraintWriterLease.ReleaseAllForTests();
            Directory.Delete(dir, true);
            Directory.CreateDirectory(dir);

            var rollbackStore = new ConstraintRuleSetStore(options);
            rollbackStore.Publish(Doc("v1"));
            var v2 = rollbackStore.Publish(Doc("v2"));
            var rollbackDoc = File.ReadAllBytes(path);
            var rollbackAudit = File.ReadAllBytes(auditPath);
            var rollbackLog = rollbackStore.AuditLog.ToList();
            File.Delete(statePath);
            Directory.CreateDirectory(statePath);
            var rollbackError = Assert.Throws<ConstraintSupplyException>(() => rollbackStore.RollbackTo("v1"));
            Assert.Equal("constraint_rule_set_path_directory", rollbackError.Code);
            Assert.Equal("v2", rollbackStore.TryGetActive()!.Revision);
            Assert.Equal(2, rollbackStore.TryGetActive()!.PublishSeq);
            Assert.Equal(v2.ContentHash, rollbackStore.TryGetActive()!.ContentHash);
            Assert.Equal(rollbackDoc, File.ReadAllBytes(path));
            Assert.Equal(rollbackAudit, File.ReadAllBytes(auditPath));
            Assert.Equal(rollbackLog, rollbackStore.AuditLog.ToArray());
            Directory.Delete(statePath);
            rollbackStore.EnsureFreshFromFile();
            Assert.Equal("v2", rollbackStore.TryGetActive()!.Revision);
            Assert.Equal(rollbackDoc, File.ReadAllBytes(path));
            Assert.DoesNotContain(rollbackStore.AuditLog, entry => entry.Contains("|rollback|v1|"));

            var readonlyStore = new ConstraintRuleSetStore(options);
            readonlyStore.Publish(Doc("v1"));
            var roDoc = File.ReadAllBytes(path);
            var roAudit = File.ReadAllBytes(auditPath);
            var roLog = readonlyStore.AuditLog.ToList();
            File.SetAttributes(statePath, FileAttributes.ReadOnly);
            try
            {
                var roError = Assert.Throws<ConstraintSupplyException>(() => readonlyStore.Publish(Doc("v2")));
                Assert.Equal("constraint_rule_set_io_error", roError.Code);
                Assert.Equal("v1", readonlyStore.TryGetActive()!.Revision);
                Assert.Equal(roDoc, File.ReadAllBytes(path));
                Assert.Equal(roAudit, File.ReadAllBytes(auditPath));
                Assert.Equal(roLog, readonlyStore.AuditLog.ToArray());
                Assert.False(File.Exists(path + ".intent.json"));
            }
            finally { File.SetAttributes(statePath, FileAttributes.Normal); }
            readonlyStore.EnsureFreshFromFile();
            Assert.Equal("v1", readonlyStore.TryGetActive()!.Revision);
            Assert.Equal(roDoc, File.ReadAllBytes(path));
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_recovers_each_crash_prefix_deterministically_and_retry_does_not_duplicate_audit()
    {
        foreach (var stage in new[] { "after-intent", "after-audit", "after-document", "after-state", "after-marker" })
        {
            var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            try
            {
                var path = Path.Combine(dir, "rules.json");
                var auditPath = path + ".audit.jsonl";
                var statePath = path + ".state.json";
                var options = new ConstraintSupplyOptions { RuleSetFile = path };
                var baseline = new ConstraintRuleSetStore(options);
                baseline.Publish(Doc("v1"));
                var docV1 = File.ReadAllBytes(path);
                var stateV1 = File.ReadAllBytes(statePath);
                var auditV1 = File.ReadAllBytes(auditPath);
                var crashed = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = path, CommitStageReached = reached => { if (reached == stage) throw new SimulatedCrashException(reached); } });
                var crash = Assert.Throws<SimulatedCrashException>(() => crashed.Publish(Doc("v2")));
                Assert.Equal(stage, crash.Stage);
                Assert.True(File.Exists(path + ".intent.json"));
                var recovered = new ConstraintRuleSetStore(options);
                Assert.Null(recovered.LastError);
                Assert.False(File.Exists(path + ".intent.json"));
                if (stage == "after-marker")
                {
                    Assert.Equal("v2", recovered.TryGetActive()!.Revision);
                    Assert.Equal(2, recovered.TryGetActive()!.PublishSeq);
                    Assert.Equal(1, recovered.AuditLog.Count(entry => entry.Contains("|publish|v2|")));
                }
                else
                {
                    Assert.Equal("v1", recovered.TryGetActive()!.Revision);
                    Assert.Equal(1, recovered.TryGetActive()!.PublishSeq);
                    Assert.Equal(docV1, File.ReadAllBytes(path));
                    Assert.Equal(stateV1, File.ReadAllBytes(statePath));
                    Assert.Equal(auditV1, File.ReadAllBytes(auditPath));
                    Assert.DoesNotContain(recovered.AuditLog, entry => entry.Contains("|publish|v2|"));
                    recovered.EnsureFreshFromFile();
                    Assert.Equal("v1", recovered.TryGetActive()!.Revision);
                }
                var retried = recovered.Publish(Doc("v2"), "admin");
                Assert.Equal("v2", retried.Revision);
                Assert.Equal(2, retried.PublishSeq);
                Assert.Equal(1, recovered.AuditLog.Count(entry => entry.Contains("|publish|v2|")));
                var stable = new ConstraintRuleSetStore(options);
                Assert.Equal("v2", stable.TryGetActive()!.Revision);
                Assert.Equal(2, stable.TryGetActive()!.PublishSeq);
                Assert.Equal(1, stable.AuditLog.Count(entry => entry.Contains("|publish|v2|")));
                var idempotent = stable.Publish(Doc("v2"), "admin");
                Assert.Equal(2, idempotent.PublishSeq);
                Assert.Equal(1, stable.AuditLog.Count(entry => entry.Contains("|publish|v2|")));
            }
            finally { TryDelete(dir); }
        }
    }

    [Fact]
    public void Store_publish_directory_flush_failures_roll_back_or_fail_before_mutation_and_retry_is_clean()
    {
        for (var failAt = 1; failAt <= 5; failAt += 1)
        {
            var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            try
            {
                var path = Path.Combine(dir, "rules.json");
                var statePath = path + ".state.json";
                var auditPath = path + ".audit.jsonl";
                var options = new ConstraintSupplyOptions { RuleSetFile = path };
                var baseline = new ConstraintRuleSetStore(options);
                baseline.Publish(Doc("v1"));
                var docV1 = File.ReadAllBytes(path);
                var stateV1 = File.ReadAllBytes(statePath);
                var auditV1 = File.ReadAllBytes(auditPath);
                var calls = 0;
                var crashing = new ConstraintRuleSetStore(options);
                DurableFs.DirectoryFlushFaultInjector = _ => { calls += 1; if (calls == failAt) throw new IOException("injected publish flush failure at " + failAt); };
                try
                {
                    var error = Assert.Throws<ConstraintSupplyException>(() => crashing.Publish(Doc("v2"), "admin"));
                    Assert.Contains(error.Code, new[] { "constraint_rule_set_io_error", "constraint_rule_set_audit_failed" });
                    Assert.True(calls >= failAt);
                    var reopened = new ConstraintRuleSetStore(options);
                    Assert.Null(reopened.LastError);
                    Assert.Equal("v1", reopened.TryGetActive()!.Revision);
                    Assert.Equal(1, reopened.TryGetActive()!.PublishSeq);
                    Assert.Equal(docV1, File.ReadAllBytes(path));
                    Assert.Equal(stateV1, File.ReadAllBytes(statePath));
                    Assert.Equal(auditV1, File.ReadAllBytes(auditPath));
                    Assert.DoesNotContain(reopened.AuditLog, entry => entry.Contains("|publish|v2|"));
                    Assert.False(File.Exists(path + ".intent.json"));
                    var retried = reopened.Publish(Doc("v2"), "admin");
                    Assert.Equal("v2", retried.Revision);
                    Assert.Equal(2, retried.PublishSeq);
                    Assert.Equal(1, reopened.AuditLog.Count(entry => entry.Contains("|publish|v2|")));
                }
                finally { DurableFs.DirectoryFlushFaultInjector = null; }
            }
            finally { DurableFs.DirectoryFlushFaultInjector = null; TryDelete(dir); }
        }
    }

    [Fact]
    public void Store_rollback_and_invalidate_directory_flush_failure_preserve_old_state_and_retry()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            store.Publish(Doc("v1"));
            store.Publish(Doc("v2"));
            var docV2 = File.ReadAllBytes(path);
            var auditV2 = File.ReadAllBytes(path + ".audit.jsonl");
            DurableFs.DirectoryFlushFaultInjector = _ => throw new IOException("injected rollback flush failure");
            try
            {
                var rbError = Assert.Throws<ConstraintSupplyException>(() => store.RollbackTo("v1", "admin"));
                Assert.Contains(rbError.Code, new[] { "constraint_rule_set_io_error", "constraint_rule_set_audit_failed" });
                Assert.Equal("v2", store.TryGetActive()!.Revision);
                Assert.Equal(docV2, File.ReadAllBytes(path));
                var reopened = new ConstraintRuleSetStore(options);
                Assert.Null(reopened.LastError);
                Assert.Equal("v2", reopened.TryGetActive()!.Revision);
                Assert.Equal(docV2, File.ReadAllBytes(path));
                Assert.Equal(auditV2, File.ReadAllBytes(path + ".audit.jsonl"));
                Assert.DoesNotContain(reopened.AuditLog, entry => entry.Contains("|rollback|v1|"));
            }
            finally { DurableFs.DirectoryFlushFaultInjector = null; }
            var rolled = store.RollbackTo("v1", "admin");
            Assert.Equal("v1", rolled.Revision);
            Assert.Equal(3, rolled.PublishSeq);
            Assert.Equal(1, store.AuditLog.Count(entry => entry.Contains("|rollback|v1|")));
            DurableFs.DirectoryFlushFaultInjector = _ => throw new IOException("injected invalidate flush failure");
            try
            {
                var invError = Assert.Throws<ConstraintSupplyException>(() => store.Invalidate("admin"));
                Assert.Contains(invError.Code, new[] { "constraint_rule_set_io_error", "constraint_rule_set_audit_failed" });
                Assert.Equal("v1", store.TryGetActive()!.Revision);
                Assert.False(File.Exists(path + ".inactive.json"));
                var reopened = new ConstraintRuleSetStore(options);
                Assert.Equal("v1", reopened.TryGetActive()!.Revision);
                Assert.DoesNotContain(reopened.AuditLog, entry => entry.Contains("|invalidate|"));
            }
            finally { DurableFs.DirectoryFlushFaultInjector = null; }
            var tombstoneCalls = 0;
            DurableFs.DirectoryFlushFaultInjector = _ => { tombstoneCalls += 1; if (tombstoneCalls == 2) throw new IOException("injected invalidate tombstone flush failure"); };
            try
            {
                var tombstoneError = Assert.Throws<ConstraintSupplyException>(() => store.Invalidate("admin"));
                Assert.Equal("constraint_rule_set_persist_failed", tombstoneError.Code);
                Assert.Equal("v1", store.TryGetActive()!.Revision);
                Assert.False(File.Exists(path + ".inactive.json"));
                var reopened = new ConstraintRuleSetStore(options);
                Assert.Equal("v1", reopened.TryGetActive()!.Revision);
                Assert.DoesNotContain(reopened.AuditLog, entry => entry.Contains("|invalidate|"));
            }
            finally { DurableFs.DirectoryFlushFaultInjector = null; }
            store.Invalidate("admin");
            Assert.Null(store.TryGetActive());
            Assert.Equal(1, store.AuditLog.Count(entry => entry.Contains("|invalidate|")));
        }
        finally { DurableFs.DirectoryFlushFaultInjector = null; TryDelete(dir); }
    }

    [Fact]
    public void Store_persists_degraded_fail_closed_on_intent_or_recovery_failure()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var auditPath = path + ".audit.jsonl";
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var baseline = new ConstraintRuleSetStore(options);
            baseline.Publish(Doc("v1"));
            var crashed = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = path, CommitStageReached = reached => { if (reached == "after-document") throw new SimulatedCrashException(reached); } });
            Assert.Throws<SimulatedCrashException>(() => crashed.Publish(Doc("v2")));
            File.Delete(auditPath);
            Directory.CreateDirectory(auditPath);
            var failedRecovery = new ConstraintRuleSetStore(options);
            Assert.Null(failedRecovery.TryGetActive());
            Assert.Equal("constraint_rule_set_recovery_failed", failedRecovery.LastError);
            Assert.True(File.Exists(path + ".degraded.json"));
            Assert.True(File.Exists(path + ".intent.json"));
            Assert.Equal("constraint_rule_set_degraded", Assert.Throws<ConstraintSupplyException>(() => failedRecovery.Publish(Doc("v3"))).Code);
            failedRecovery.EnsureFreshFromFile();
            Assert.Equal("constraint_rule_set_degraded", failedRecovery.LastError);
            Assert.Null(failedRecovery.TryGetActive());
            var stillDegraded = new ConstraintRuleSetStore(options);
            Assert.Equal("constraint_rule_set_degraded", stillDegraded.LastError);
            Assert.Equal("constraint_rule_set_degraded", Assert.Throws<ConstraintSupplyException>(() => stillDegraded.Invalidate()).Code);
            Directory.Delete(auditPath, true);
            ConstraintWriterLease.ReleaseAllForTests();
            Directory.Delete(dir, true);
            Directory.CreateDirectory(dir);

            File.WriteAllText(path + ".intent.json", "{corrupt-intent", new UTF8Encoding(false));
            var corrupt = new ConstraintRuleSetStore(options);
            Assert.Null(corrupt.TryGetActive());
            Assert.Equal("constraint_rule_set_intent_corrupt", corrupt.LastError);
            Assert.True(File.Exists(path + ".degraded.json"));
            var corruptReload = new ConstraintRuleSetStore(options);
            Assert.Equal("constraint_rule_set_degraded", corruptReload.LastError);
            Assert.Null(corruptReload.TryGetActive());
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_unreadable_existing_files_fail_closed_before_any_write_without_data_loss_or_degraded()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var statePath = path + ".state.json";
            var auditPath = path + ".audit.jsonl";
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            store.Publish(Doc("v1"));
            var docV1 = File.ReadAllBytes(path);
            var stateV1 = File.ReadAllBytes(statePath);
            var auditV1 = File.ReadAllBytes(auditPath);
            var logV1 = store.AuditLog.ToList();

            using (var denyReadRules = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.Delete))
            {
                var error = Assert.Throws<ConstraintSupplyException>(() => store.Publish(Doc("v2")));
                Assert.Equal("constraint_rule_set_io_error", error.Code);
                Assert.Equal("constraint_rule_set_io_error", store.LastError);
                Assert.True(File.Exists(path));
                Assert.Equal(stateV1, File.ReadAllBytes(statePath));
                Assert.Equal(auditV1, File.ReadAllBytes(auditPath));
                Assert.Equal(logV1, store.AuditLog.ToArray());
                Assert.Equal("v1", store.TryGetActive()!.Revision);
                Assert.False(File.Exists(path + ".intent.json"));
                Assert.False(File.Exists(path + ".degraded.json"));
            }
            Assert.Equal(docV1, File.ReadAllBytes(path));
            var restarted = new ConstraintRuleSetStore(options);
            Assert.Equal("v1", restarted.TryGetActive()!.Revision);
            Assert.Null(restarted.LastError);
            Assert.Equal(docV1, File.ReadAllBytes(path));

            using (var denyReadState = new FileStream(statePath, FileMode.Open, FileAccess.ReadWrite, FileShare.Delete))
            {
                var error = Assert.Throws<ConstraintSupplyException>(() => restarted.Publish(Doc("v2")));
                Assert.Equal("constraint_rule_set_io_error", error.Code);
                Assert.Equal("constraint_rule_set_io_error", restarted.LastError);
                Assert.Equal(docV1, File.ReadAllBytes(path));
                Assert.Equal(auditV1, File.ReadAllBytes(auditPath));
                Assert.Equal("v1", restarted.TryGetActive()!.Revision);
                Assert.False(File.Exists(path + ".intent.json"));
                Assert.False(File.Exists(path + ".degraded.json"));
            }
            Assert.Equal(stateV1, File.ReadAllBytes(statePath));
            restarted = new ConstraintRuleSetStore(options);
            Assert.Equal("v1", restarted.TryGetActive()!.Revision);
            Assert.Null(restarted.LastError);

            File.Delete(statePath);
            Directory.CreateDirectory(statePath);
            using (var denyReadWithBadState = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.Delete))
            {
                var error = Assert.Throws<ConstraintSupplyException>(() => restarted.Publish(Doc("v2")));
                Assert.Equal("constraint_rule_set_io_error", error.Code);
                Assert.True(File.Exists(path));
                Assert.Equal(auditV1, File.ReadAllBytes(auditPath));
                Assert.Equal("v1", restarted.TryGetActive()!.Revision);
                Assert.False(File.Exists(path + ".intent.json"));
                Assert.False(File.Exists(path + ".degraded.json"));
            }
            Assert.Equal(docV1, File.ReadAllBytes(path));
            Directory.Delete(statePath);
            restarted = new ConstraintRuleSetStore(options);
            Assert.Equal("v1", restarted.TryGetActive()!.Revision);
            Assert.Null(restarted.LastError);
            Assert.Equal(docV1, File.ReadAllBytes(path));
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_unauthorized_or_file_not_found_read_races_fail_closed_while_genuine_absence_is_known_absent()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var statePath = path + ".state.json";
            var auditPath = path + ".audit.jsonl";
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var baseline = new ConstraintRuleSetStore(options);
            baseline.Publish(Doc("v1"));
            var docV1 = File.ReadAllBytes(path);
            var stateV1 = File.ReadAllBytes(statePath);
            var auditV1 = File.ReadAllBytes(auditPath);
            var logV1 = baseline.AuditLog.ToList();

            var unauthorizedOptions = new ConstraintSupplyOptions { RuleSetFile = path, ExistingFileReader = p => p == path ? throw new UnauthorizedAccessException("simulated ACL deny") : File.ReadAllBytes(p) };
            var unauthorizedStore = new ConstraintRuleSetStore(unauthorizedOptions);
            var unauthorized = Assert.Throws<ConstraintSupplyException>(() => unauthorizedStore.Publish(Doc("v2")));
            Assert.Equal("constraint_rule_set_io_error", unauthorized.Code);
            Assert.Equal("v1", unauthorizedStore.TryGetActive()!.Revision);
            Assert.Equal(docV1, File.ReadAllBytes(path));
            Assert.Equal(stateV1, File.ReadAllBytes(statePath));
            Assert.Equal(auditV1, File.ReadAllBytes(auditPath));
            Assert.Equal(logV1, unauthorizedStore.AuditLog.ToArray());
            Assert.False(File.Exists(path + ".intent.json"));
            Assert.False(File.Exists(path + ".degraded.json"));
            var afterUnauthorized = new ConstraintRuleSetStore(options);
            Assert.Equal("v1", afterUnauthorized.TryGetActive()!.Revision);
            Assert.Null(afterUnauthorized.LastError);

            var vanishedOptions = new ConstraintSupplyOptions { RuleSetFile = path, ExistingFileReader = p => p == path ? throw new FileNotFoundException("simulated vanished file", path) : File.ReadAllBytes(p) };
            var vanishedStore = new ConstraintRuleSetStore(vanishedOptions);
            var vanished = Assert.Throws<ConstraintSupplyException>(() => vanishedStore.Publish(Doc("v2")));
            Assert.Equal("constraint_rule_set_io_error", vanished.Code);
            Assert.True(File.Exists(path));
            Assert.Equal(docV1, File.ReadAllBytes(path));
            Assert.Equal(stateV1, File.ReadAllBytes(statePath));
            Assert.Equal(auditV1, File.ReadAllBytes(auditPath));
            Assert.Equal("v1", vanishedStore.TryGetActive()!.Revision);
            Assert.False(File.Exists(path + ".intent.json"));
            Assert.False(File.Exists(path + ".degraded.json"));

            File.Delete(statePath);
            var genuineAbsentStore = new ConstraintRuleSetStore(options);
            var committed = genuineAbsentStore.Publish(Doc("v2"));
            Assert.Equal("v2", committed.Revision);
            Assert.Equal(2, committed.PublishSeq);
            Assert.True(File.Exists(statePath));
            Assert.Contains("ruleSetRevision\":\"v2", File.ReadAllText(path));
            Assert.Contains(genuineAbsentStore.AuditLog, entry => entry.Contains("|publish|v2|"));
            Assert.False(File.Exists(path + ".intent.json"));
            Assert.False(File.Exists(path + ".degraded.json"));
            Assert.Null(genuineAbsentStore.LastError);
            var afterAbsentCommit = new ConstraintRuleSetStore(options);
            Assert.Equal("v2", afterAbsentCommit.TryGetActive()!.Revision);
            Assert.Null(afterAbsentCommit.LastError);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_rejects_marker_metadata_mismatch_with_valid_checksum_and_tampered_marker_checksum_rolls_back()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var markerPath = path + ".commit.json";
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var baseline = new ConstraintRuleSetStore(options);
            baseline.Publish(Doc("v1"));
            var crashed = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = path, CommitStageReached = reached => { if (reached == "after-marker") throw new SimulatedCrashException(reached); } });
            Assert.Throws<SimulatedCrashException>(() => crashed.Publish(Doc("v2")));
            using (var markerDoc = JsonDocument.Parse(File.ReadAllText(markerPath)))
            {
                var root = markerDoc.RootElement;
                var opId = root.GetProperty("OpId").GetString()!;
                var revision = root.GetProperty("Revision").GetString()!;
                var contentHash = root.GetProperty("ContentHash").GetString()!;
                const long publishSeq = 2;
                var documentHash = root.GetProperty("DocumentHash").GetString()!;
                var stateHash = root.GetProperty("StateHash").GetString()!;
                var auditHash = root.GetProperty("AuditHash").GetString()!;
                var tamperedRevision = "v9";
                var checksum = HashText(string.Join("|", new[] { opId, tamperedRevision, contentHash, publishSeq.ToString(), documentHash, stateHash, auditHash }));
                var tampered = JsonSerializer.Serialize(new { OpId = opId, Revision = tamperedRevision, ContentHash = contentHash, PublishSeq = publishSeq, DocumentHash = documentHash, StateHash = stateHash, AuditHash = auditHash, Checksum = checksum });
                File.WriteAllText(markerPath, tampered, new UTF8Encoding(false));
            }
            var metadataMismatch = new ConstraintRuleSetStore(options);
            Assert.Null(metadataMismatch.TryGetActive());
            Assert.Equal("constraint_rule_set_recovery_failed", metadataMismatch.LastError);
            Assert.True(File.Exists(path + ".degraded.json"));
            Assert.True(File.Exists(path + ".intent.json"));
            Assert.Equal("constraint_rule_set_degraded", Assert.Throws<ConstraintSupplyException>(() => metadataMismatch.Publish(Doc("v3"))).Code);
            ConstraintWriterLease.ReleaseAllForTests();
            Directory.Delete(dir, true);
            Directory.CreateDirectory(dir);

            var baseline2 = new ConstraintRuleSetStore(options);
            baseline2.Publish(Doc("v1"));
            var crashed2 = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = path, CommitStageReached = reached => { if (reached == "after-marker") throw new SimulatedCrashException(reached); } });
            Assert.Throws<SimulatedCrashException>(() => crashed2.Publish(Doc("v2")));
            var markerText = File.ReadAllText(markerPath);
            File.WriteAllText(markerPath, markerText.Replace("\"Revision\":\"v2\"", "\"Revision\":\"v9\"", StringComparison.Ordinal), new UTF8Encoding(false));
            var checksumMismatch = new ConstraintRuleSetStore(options);
            Assert.Equal("v1", checksumMismatch.TryGetActive()!.Revision);
            Assert.Null(checksumMismatch.LastError);
            Assert.False(File.Exists(path + ".intent.json"));
            Assert.DoesNotContain(checksumMismatch.AuditLog, entry => entry.Contains("|publish|v2|"));
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public async Task Benchmark_supply_commit_write_amplification_for_large_history()
    {
        var artifactPath = Environment.GetEnvironmentVariable("MOSS_SUPPLY_BENCH_ARTIFACT");
        if (string.IsNullOrEmpty(artifactPath)) return;
        var root = FindRepoRoot();
        var dir = Path.Combine(Path.GetTempPath(), "moss-supply-bench-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var probe = Path.Combine(root, "node", "test", "constraint-supply-e2e-probe.mjs");
            var path = Path.Combine(dir, "rules.json");
            var currentRevision = "";
            var stageMs = new Dictionary<string, double>();
            long lastIntentBytes = 0;
            var sw = new Stopwatch();
            var options = new ConstraintSupplyOptions
            {
                RuleSetFile = path, MaxHistoryRevisions = 10, MaxStateBytes = 12_000_000,
                CommitStageReached = stage =>
                {
                    stageMs[stage] = sw.Elapsed.TotalMilliseconds;
                    if (stage == "after-intent") lastIntentBytes = new FileInfo(path + ".intent.json").Length;
                },
            };
            var store = new ConstraintRuleSetStore(options);
            var records = new List<object>();
            for (var index = 1; index <= 8; index += 1)
            {
                currentRevision = "moss.e2e.bench.v" + index;
                var docPath = Path.Combine(dir, "rule-set-" + index + ".json");
                var generated = await RunNodeAsync($"\"{probe}\" generate \"{docPath}\" 1200000 \"{currentRevision}\"");
                Assert.True(generated.Exit == 0, generated.Stderr);
                var document = File.ReadAllText(docPath);
                stageMs.Clear();
                lastIntentBytes = 0;
                sw.Restart();
                var snapshot = store.Publish(document);
                sw.Stop();
                Assert.Equal(currentRevision, snapshot.Revision);
                records.Add(new
                {
                    operation = "publish", revision = currentRevision, documentBytes = new FileInfo(docPath).Length,
                    totalMs = sw.Elapsed.TotalMilliseconds, intentBytes = lastIntentBytes,
                    afterIntentMs = stageMs.GetValueOrDefault("after-intent"), afterAuditMs = stageMs.GetValueOrDefault("after-audit"),
                    afterDocumentMs = stageMs.GetValueOrDefault("after-document"), afterStateMs = stageMs.GetValueOrDefault("after-state"),
                    afterMarkerMs = stageMs.GetValueOrDefault("after-marker"),
                    stateBytes = new FileInfo(path + ".state.json").Length, auditBytes = new FileInfo(path + ".audit.jsonl").Length,
                });
            }
            stageMs.Clear();
            lastIntentBytes = 0;
            sw.Restart();
            var rolled = store.RollbackTo("moss.e2e.bench.v7");
            sw.Stop();
            Assert.Equal("moss.e2e.bench.v7", rolled.Revision);
            records.Add(new
            {
                operation = "rollback", revision = rolled.Revision, totalMs = sw.Elapsed.TotalMilliseconds, intentBytes = lastIntentBytes,
                afterIntentMs = stageMs.GetValueOrDefault("after-intent"), afterAuditMs = stageMs.GetValueOrDefault("after-audit"),
                afterDocumentMs = stageMs.GetValueOrDefault("after-document"), afterStateMs = stageMs.GetValueOrDefault("after-state"),
                afterMarkerMs = stageMs.GetValueOrDefault("after-marker"), stateBytes = new FileInfo(path + ".state.json").Length,
                auditBytes = new FileInfo(path + ".audit.jsonl").Length, publishSeq = rolled.PublishSeq,
            });
            File.WriteAllText(artifactPath, JsonSerializer.Serialize(new
            {
                host = "file-backed ConstraintRuleSetStore real fsync/rename/ACL; single process; no DSH/model",
                maxHistoryRevisions = options.MaxHistoryRevisions, maxStateBytes = options.MaxStateBytes,
                finalActive = store.TryGetActive()!.Revision, cachedRevisions = store.CachedRevisions.Count, records,
            }, new JsonSerializerOptions { WriteIndented = true }));
        }
        finally { TryDelete(dir); }
    }

    private static DefaultHttpContext ReceiptCtx(string? key)
    {
        var ctx = new DefaultHttpContext();
        ctx.RequestServices = new ServiceCollection().AddLogging().BuildServiceProvider();
        if (key is not null) ctx.Request.Headers["Idempotency-Key"] = key;
        return ctx;
    }

    private static async Task<(int Status, string Body)> ReceiptResult(IResult result, HttpContext ctx)
    {
        ctx.Response.Body = new MemoryStream();
        await result.ExecuteAsync(ctx);
        ctx.Response.Body.Position = 0;
        return (ctx.Response.StatusCode, await new StreamReader(ctx.Response.Body).ReadToEndAsync());
    }

    private static string ReceiptFingerprint(string action, string payload) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(action + "\n" + payload))).ToLowerInvariant();

    private static string ReceiptChecksum(string fingerprint, string state, int status, string response) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(fingerprint + "\n" + state + "\n" + status + "\n" + response))).ToLowerInvariant();

    [Fact]
    public async Task Idempotency_receipt_replays_original_result_conflicts_and_survives_restart()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-idem-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var file = Path.Combine(dir, "rules.json");
            var docA = Seal(RuleDoc("idem-v1", "xx"));
            var docB = Seal(RuleDoc("idem-v2", "yy"));
            var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = file });
            var idem = new ConstraintIdempotency();
            Func<(int, object)> publishA = () => { var s = store.Publish(docA, "admin"); return (200, (object)new { revision = s.Revision, publishSeq = s.PublishSeq, etag = s.ETag }); };
            var first = await ReceiptResult(idem.Execute(ReceiptCtx("key-a"), store, "publish", docA, publishA), ReceiptCtx(null));
            Assert.Equal(200, first.Status);
            Assert.Contains("\"publishSeq\":1", first.Body);
            var replay = await ReceiptResult(idem.Execute(ReceiptCtx("key-a"), store, "publish", docA, publishA), ReceiptCtx(null));
            Assert.Equal(first, replay);
            Assert.Single(store.AuditLog);
            Assert.Equal(1, store.TryGetActive()!.PublishSeq);
            var conflict = await ReceiptResult(idem.Execute(ReceiptCtx("key-a"), store, "publish", docB, () => throw new InvalidOperationException("must not execute")), ReceiptCtx(null));
            Assert.Equal(409, conflict.Status);
            Assert.Contains("idempotency_conflict", conflict.Body);
            var restartedStore = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = file });
            var restartedIdem = new ConstraintIdempotency();
            var restartReplay = await ReceiptResult(restartedIdem.Execute(ReceiptCtx("key-a"), restartedStore, "publish", docA, () => throw new InvalidOperationException("must not execute")), ReceiptCtx(null));
            Assert.Equal(first, restartReplay);
            Assert.Equal(1, restartedStore.TryGetActive()!.PublishSeq);
            var next = await ReceiptResult(restartedIdem.Execute(ReceiptCtx("key-b"), restartedStore, "publish", docB, () => { var s = restartedStore.Publish(docB, "admin"); return (200, (object)new { revision = s.Revision, publishSeq = s.PublishSeq }); }), ReceiptCtx(null));
            Assert.Equal(200, next.Status);
            Assert.Contains("\"publishSeq\":2", next.Body);
            Assert.Equal(2, restartedStore.AuditLog.Count);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public async Task Idempotency_pending_corrupt_invalid_key_and_receipt_write_failure_fail_closed()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-idem-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var file = Path.Combine(dir, "rules.json");
            var doc = Seal(RuleDoc("idem-fail-v1", "zz"));
            var pathFor = (string key) => file + ".receipt-" + HashText(key).Substring(7) + ".json";
            var pendingFp = ReceiptFingerprint("publish", doc);
            File.WriteAllText(pathFor("pending-key"), JsonSerializer.Serialize(new { Fingerprint = pendingFp, State = "pending", Status = 0, ResponseJson = "", Checksum = ReceiptChecksum(pendingFp, "pending", 0, "") }));
            var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = file });
            var idem = new ConstraintIdempotency();
            var pending = await ReceiptResult(idem.Execute(ReceiptCtx("pending-key"), store, "publish", doc, () => throw new InvalidOperationException("must not execute")), ReceiptCtx(null));
            Assert.Equal(503, pending.Status);
            Assert.Contains("idempotency_reconcile_required", pending.Body);
            Assert.Null(store.TryGetActive());
            File.WriteAllText(pathFor("corrupt-key"), "{not-json");
            var corrupt = await Assert.ThrowsAsync<ConstraintSupplyException>(async () => await ReceiptResult(idem.Execute(ReceiptCtx("corrupt-key"), store, "publish", doc, () => throw new InvalidOperationException("must not execute")), ReceiptCtx(null)));
            Assert.Equal("idempotency_receipt_corrupt", corrupt.Code);
            var invalid = await ReceiptResult(idem.Execute(ReceiptCtx("bad key"), store, "publish", doc, () => throw new InvalidOperationException("must not execute")), ReceiptCtx(null));
            Assert.Equal(400, invalid.Status);
            Assert.Contains("invalid_idempotency_key", invalid.Body);
            Directory.CreateDirectory(pathFor("blocked-key"));
            var called = false;
            var blocked = await ReceiptResult(idem.Execute(ReceiptCtx("blocked-key"), store, "publish", doc, () => { called = true; return (200, (object)new { ok = true }); }), ReceiptCtx(null));
            Assert.Equal(500, blocked.Status);
            Assert.Contains("idempotency_receipt_write_failed", blocked.Body);
            Assert.False(called);
            Assert.Null(store.TryGetActive());
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public async Task Idempotency_done_directory_flush_failure_never_reports_success_or_repeats_operation()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-idem-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var file = Path.Combine(dir, "rules.json");
            var doc = Seal(RuleDoc("idem-flush-v1", "qq"));
            var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = file });
            var idem = new ConstraintIdempotency();
            var called = 0;
            try
            {
                var failed = await ReceiptResult(idem.Execute(ReceiptCtx("flush-key"), store, "publish", doc, () => { called += 1; var s = store.Publish(doc, "admin"); DurableFs.DirectoryFlushFaultInjector = _ => throw new IOException("injected done dir flush failure"); return (200, (object)new { publishSeq = s.PublishSeq, revision = s.Revision }); }), ReceiptCtx(null));
                Assert.Equal(500, failed.Status);
                Assert.Contains("idempotency_receipt_write_failed", failed.Body);
            }
            finally { DurableFs.DirectoryFlushFaultInjector = null; }
            Assert.Equal(1, called);
            Assert.Equal(1, store.TryGetActive()!.PublishSeq);
            var retry = await ReceiptResult(idem.Execute(ReceiptCtx("flush-key"), store, "publish", doc, () => { called += 1; throw new InvalidOperationException("must not execute twice"); }), ReceiptCtx(null));
            Assert.Contains(retry.Status, new[] { 200, 503 });
            if (retry.Status == 200) Assert.Contains("\"publishSeq\":1", retry.Body);
            else Assert.Contains("idempotency_reconcile_required", retry.Body);
            Assert.Equal(1, called);
            Assert.Equal(1, store.TryGetActive()!.PublishSeq);
            var next = await ReceiptResult(idem.Execute(ReceiptCtx("flush-key-2"), store, "publish", Seal(RuleDoc("idem-flush-v2", "rr")), () => { var s = store.Publish(Seal(RuleDoc("idem-flush-v2", "rr")), "admin"); return (200, (object)new { publishSeq = s.PublishSeq }); }), ReceiptCtx(null));
            Assert.Equal(200, next.Status);
            Assert.Contains("\"publishSeq\":2", next.Body);
        }
        finally { DurableFs.DirectoryFlushFaultInjector = null; TryDelete(dir); }
    }

    [Fact]
    public async Task Idempotency_gc_only_removes_expired_done_receipts_until_quota_and_preserves_pending_corrupt_and_store_files()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-idem-gc-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var file = Path.Combine(dir, "rules.json");
            var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = file });
            store.Publish(Doc("active-v1"), "admin");
            var baseline = new[] { file, file + ".state.json", file + ".audit.jsonl" }.ToDictionary(p => p, File.ReadAllBytes);
            var idem = new ConstraintIdempotency { ReceiptTtlMs = 60_000, ReceiptMaxCount = 3 };
            var payload = Doc("idem-gc-payload");
            async Task<(int Status, string Body)> MakeResult(string key) => await ReceiptResult(idem.Execute(ReceiptCtx(key), store, "publish", payload, () => (200, (object)new { ok = true, key })), ReceiptCtx(null));
            string PathFor(string key) => file + ".receipt-" + HashText(key).Substring(7) + ".json";
            var a = await MakeResult("gc-a"); var b = await MakeResult("gc-b"); var c = await MakeResult("gc-c");
            var old = DateTime.UtcNow.AddHours(-2);
            File.SetLastWriteTimeUtc(PathFor("gc-a"), old);
            File.SetLastWriteTimeUtc(PathFor("gc-b"), old);
            var pendingKey = "gc-pending"; var pendingFp = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes("publish\n" + payload))).ToLowerInvariant();
            var pendingJson = JsonSerializer.Serialize(new { Fingerprint = pendingFp, State = "pending", Status = 0, ResponseJson = "", Checksum = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(pendingFp + "\npending\n0\n"))).ToLowerInvariant() });
            var pendingPath = PathFor(pendingKey);
            File.WriteAllText(pendingPath, pendingJson); File.SetLastWriteTimeUtc(pendingPath, old);
            var corruptPath = PathFor("gc-corrupt"); const string corruptJson = "{broken"; File.WriteAllText(corruptPath, corruptJson); File.SetLastWriteTimeUtc(corruptPath, old);
            var d = await MakeResult("gc-d");
            Assert.Equal(200, a.Status); Assert.Equal(200, b.Status); Assert.Equal(200, c.Status); Assert.Equal(200, d.Status);
            Assert.False(File.Exists(PathFor("gc-a")));
            Assert.False(File.Exists(PathFor("gc-b")));
            Assert.True(File.Exists(PathFor("gc-c")));
            Assert.True(File.Exists(PathFor("gc-d")));
            Assert.Equal(pendingJson, File.ReadAllText(pendingPath));
            Assert.Equal(corruptJson, File.ReadAllText(corruptPath));
            Assert.Equal(4, Directory.GetFiles(dir, "*.receipt-*.json").Length);
            var replayC = await MakeResult("gc-c"); Assert.Equal(200, replayC.Status);
            var pendingResult = await MakeResult(pendingKey); Assert.Equal(503, pendingResult.Status); Assert.Contains("idempotency_reconcile_required", pendingResult.Body);
            var corruptError = await Assert.ThrowsAsync<ConstraintSupplyException>(async () => await MakeResult("gc-corrupt"));
            Assert.Equal("idempotency_receipt_corrupt", corruptError.Code);
            foreach (var pair in baseline) Assert.Equal(pair.Value, File.ReadAllBytes(pair.Key));
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public async Task Idempotency_malformed_receipt_types_overflow_and_root_are_corrupt_without_rewrite_or_execution()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-idem-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var file = Path.Combine(dir, "rules.json");
            var doc = Seal(RuleDoc("idem-malformed-v1", "ss"));
            var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = file });
            var idem = new ConstraintIdempotency();
            var fp = ReceiptFingerprint("publish", doc);
            var malformed = new Dictionary<string, string>
            {
                ["root-array"] = "[]",
                ["root-null"] = "null",
                ["number-type"] = JsonSerializer.Serialize(new { Fingerprint = 123, State = "pending", Status = 0, ResponseJson = "", Checksum = "x" }),
                ["status-string"] = JsonSerializer.Serialize(new { Fingerprint = fp, State = "pending", Status = "0", ResponseJson = "", Checksum = "x" }),
                ["status-overflow"] = "{\"Fingerprint\":\"" + fp + "\",\"State\":\"pending\",\"Status\":999999999999999999999999,\"ResponseJson\":\"\",\"Checksum\":\"x\"}",
                ["missing-field"] = JsonSerializer.Serialize(new { Fingerprint = fp, State = "pending", Status = 0, ResponseJson = "" }),
                ["extra-field"] = JsonSerializer.Serialize(new { Fingerprint = fp, State = "pending", Status = 0, ResponseJson = "", Checksum = "x", Extra = 1 }),
                ["invalid-done-status"] = JsonSerializer.Serialize(new { Fingerprint = fp, State = "done", Status = 99, ResponseJson = "{}", Checksum = "x" })
            };
            foreach (var pair in malformed)
            {
                var key = "malformed-" + pair.Key;
                var path = file + ".receipt-" + HashText(key).Substring(7) + ".json";
                File.WriteAllText(path, pair.Value);
                var called = false;
                var error = await Assert.ThrowsAsync<ConstraintSupplyException>(async () => await ReceiptResult(idem.Execute(ReceiptCtx(key), store, "publish", doc, () => { called = true; return (200, (object)new { ok = true }); }), ReceiptCtx(null)));
                Assert.Equal("idempotency_receipt_corrupt", error.Code);
                Assert.False(called);
                Assert.Equal(pair.Value, File.ReadAllText(path));
                Assert.Null(store.TryGetActive());
            }
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public void Store_corrupt_state_with_tombstone_stays_degraded_and_preserves_state_error()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-constraint-supply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var path = Path.Combine(dir, "rules.json");
            var options = new ConstraintSupplyOptions { RuleSetFile = path };
            var store = new ConstraintRuleSetStore(options);
            store.Publish(Doc("v1"), "admin");
            store.Publish(Doc("v2"), "admin");
            store.Invalidate("admin");
            Assert.True(File.Exists(path + ".inactive.json"));
            File.WriteAllText(path + ".state.json", "{broken-state");
            var restarted = new ConstraintRuleSetStore(options);
            Assert.Null(restarted.TryGetActive());
            Assert.True(restarted.IsDegraded);
            Assert.NotEqual("constraint_rule_set_invalidated", restarted.LastError);
            Assert.Contains("state", restarted.LastError);
            var error = Assert.Throws<ConstraintSupplyException>(() => restarted.Publish(Doc("v3"), "admin"));
            Assert.Equal("constraint_rule_set_degraded", error.Code);
            Assert.True(File.Exists(path + ".inactive.json"));
        }
        finally { TryDelete(dir); }
    }

    private static string HashText(string text) => "sha256:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();

    [Fact]
    public async Task Idempotency_gc_keeps_future_mtime_and_undeletable_done_and_is_a_soft_quota_until_failures_clear()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-idem-gc-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var file = Path.Combine(dir, "rules.json");
            var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = file });
            store.Publish(Doc("gc-soft-v1"), "admin");
            var idem = new ConstraintIdempotency { ReceiptTtlMs = 60_000, ReceiptMaxCount = 2 };
            string PathFor(string key) => file + ".receipt-" + HashText(key).Substring(7) + ".json";
            async Task<(int Status, string Body)> MakeResult(string key) => await ReceiptResult(idem.Execute(ReceiptCtx(key), store, "publish", Doc("gc-soft-" + key), () => (200, (object)new { ok = true, key })), ReceiptCtx(null));
            var a = await MakeResult("soft-a"); var b = await MakeResult("soft-b"); var c = await MakeResult("soft-c"); var d = await MakeResult("soft-d");
            Assert.Equal(200, a.Status); Assert.Equal(200, b.Status); Assert.Equal(200, c.Status); Assert.Equal(200, d.Status);
            var old = DateTime.UtcNow.AddHours(-2);
            File.SetLastWriteTimeUtc(PathFor("soft-a"), old);
            File.SetLastWriteTimeUtc(PathFor("soft-b"), old);
            File.SetLastWriteTimeUtc(PathFor("soft-c"), old);
            File.SetLastWriteTimeUtc(PathFor("soft-d"), DateTime.UtcNow.AddHours(2));
            using (var held = new FileStream(PathFor("soft-a"), FileMode.Open, FileAccess.Read, FileShare.None))
            {
                var e = await MakeResult("soft-e");
                Assert.Equal(200, e.Status);
                Assert.True(File.Exists(PathFor("soft-a")));
                Assert.False(File.Exists(PathFor("soft-b")));
                Assert.False(File.Exists(PathFor("soft-c")));
                Assert.True(File.Exists(PathFor("soft-d")));
                Assert.True(File.Exists(PathFor("soft-e")));
                Assert.Equal(3, Directory.GetFiles(dir, "*.receipt-*.json").Length);
                var f = await MakeResult("soft-f");
                Assert.Equal(200, f.Status);
                Assert.True(File.Exists(PathFor("soft-a")));
                Assert.True(File.Exists(PathFor("soft-d")));
                Assert.Equal(4, Directory.GetFiles(dir, "*.receipt-*.json").Length);
            }
            var replayA = await MakeResult("soft-a");
            Assert.Equal(200, replayA.Status);
            Assert.Contains("\"key\":\"soft-a\"", replayA.Body);
            File.SetLastWriteTimeUtc(PathFor("soft-e"), old);
            File.SetLastWriteTimeUtc(PathFor("soft-f"), old);
            var g = await MakeResult("soft-g");
            Assert.Equal(200, g.Status);
            Assert.False(File.Exists(PathFor("soft-a")));
            Assert.True(File.Exists(PathFor("soft-d")));
            Assert.True(File.Exists(PathFor("soft-g")));
            Assert.Equal(2, Directory.GetFiles(dir, "*.receipt-*.json").Length);
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public async Task Idempotency_gc_on_tombstoned_store_only_removes_receipts_and_never_touches_store_files_or_memory()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-idem-gc-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var file = Path.Combine(dir, "rules.json");
            var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions { RuleSetFile = file });
            store.Publish(Doc("gc-tomb-v1"), "admin");
            var idem = new ConstraintIdempotency { ReceiptTtlMs = 60_000, ReceiptMaxCount = 2 };
            string PathFor(string key) => file + ".receipt-" + HashText(key).Substring(7) + ".json";
            async Task<(int Status, string Body)> MakeResult(string key, string payload) => await ReceiptResult(idem.Execute(ReceiptCtx(key), store, "publish", payload, () => (200, (object)new { ok = true, key })), ReceiptCtx(null));
            var k1 = await MakeResult("tomb-k1", Doc("gc-tomb-h1"));
            var k2 = await MakeResult("tomb-k2", Doc("gc-tomb-h2"));
            Assert.Equal(200, k1.Status); Assert.Equal(200, k2.Status);
            var old = DateTime.UtcNow.AddHours(-2);
            File.SetLastWriteTimeUtc(PathFor("tomb-k1"), old);
            File.SetLastWriteTimeUtc(PathFor("tomb-k2"), old);
            store.Invalidate("admin");
            var tombstone = file + ".inactive.json";
            Assert.True(File.Exists(tombstone));
            var baseline = new[] { file, file + ".state.json", file + ".audit.jsonl", tombstone }.ToDictionary(p => p, File.ReadAllBytes);
            var revisions = store.CachedRevisions.OrderBy(x => x, StringComparer.Ordinal).ToArray();
            var seq = store.PublishSeq;
            var auditCount = store.AuditLog.Count;
            var failed = await Assert.ThrowsAsync<InvalidOperationException>(async () => await ReceiptResult(idem.Execute(ReceiptCtx("tomb-throw"), store, "publish", Doc("gc-tomb-x"), () => throw new InvalidOperationException("no-op")), ReceiptCtx(null)));
            Assert.Equal("no-op", failed.Message);
            Assert.False(File.Exists(PathFor("tomb-k1")));
            Assert.True(File.Exists(PathFor("tomb-k2")));
            Assert.False(File.Exists(PathFor("tomb-throw")));
            foreach (var pair in baseline) Assert.Equal(pair.Value, File.ReadAllBytes(pair.Key));
            Assert.Null(store.TryGetActive());
            Assert.Equal("constraint_rule_set_invalidated", store.LastError);
            Assert.Equal(revisions, store.CachedRevisions.OrderBy(x => x, StringComparer.Ordinal).ToArray());
            Assert.Equal(seq, store.PublishSeq);
            Assert.Equal(auditCount, store.AuditLog.Count);
            var replay = await MakeResult("tomb-k2", Doc("gc-tomb-h2"));
            Assert.Equal(200, replay.Status);
            Assert.Contains("\"key\":\"tomb-k2\"", replay.Body);
            foreach (var pair in baseline) Assert.Equal(pair.Value, File.ReadAllBytes(pair.Key));
            Assert.Null(store.TryGetActive());
            Assert.Equal("constraint_rule_set_invalidated", store.LastError);
            Assert.Equal(seq, store.PublishSeq);
            Assert.Equal(auditCount, store.AuditLog.Count);
            Assert.Single(Directory.GetFiles(dir, "*.receipt-*.json"));
        }
        finally { TryDelete(dir); }
    }

    [Fact]
    public async Task Store_denies_second_writer_lease_until_holder_releases_and_then_takes_over_with_reload()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-lease-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var file = Path.Combine(dir, "rules.json");
            var options = new ConstraintSupplyOptions { RuleSetFile = file };
            var store = new ConstraintRuleSetStore(options);
            store.Publish(Doc("lease-v1"), "admin");
            var lockPath = file + ".writer.lock";
            Assert.True(File.Exists(lockPath));
            string ownerText;
            using (var ownerReader = new FileStream(lockPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (var ownerTextReader = new StreamReader(ownerReader)) ownerText = ownerTextReader.ReadToEnd();
            Assert.Contains("\"pid\":" + Environment.ProcessId, ownerText);
            ConstraintWriterLease.ReleaseAllForTests();
            ConstraintRuleSetStore second;
            using (var foreign = new FileStream(lockPath, FileMode.Open, FileAccess.ReadWrite, FileShare.Read))
            {
                var baseline = new[] { file, file + ".state.json", file + ".audit.jsonl" }.ToDictionary(p => p, File.ReadAllBytes);
                second = new ConstraintRuleSetStore(options);
                Assert.Equal("lease-v1", second.TryGetActive()!.Revision);
                Assert.False(second.IsDegraded);
                second.EnsureFreshFromFile();
                var publishError = Assert.Throws<ConstraintSupplyException>(() => second.Publish(Doc("lease-v2"), "admin"));
                Assert.Equal(423, publishError.Status);
                Assert.Equal("constraint_rule_set_writer_locked", publishError.Code);
                var rollbackError = Assert.Throws<ConstraintSupplyException>(() => second.RollbackTo("lease-v1", "admin"));
                Assert.Equal("constraint_rule_set_writer_locked", rollbackError.Code);
                var invalidateError = Assert.Throws<ConstraintSupplyException>(() => second.Invalidate("admin"));
                Assert.Equal("constraint_rule_set_writer_locked", invalidateError.Code);
                var idem = new ConstraintIdempotency();
                var called = false;
                var denied = await Assert.ThrowsAsync<ConstraintSupplyException>(async () => await ReceiptResult(idem.Execute(ReceiptCtx("lease-key"), second, "publish", Doc("lease-v2"), () => { called = true; return (200, (object)new { ok = true }); }), ReceiptCtx(null)));
                Assert.Equal(423, denied.Status);
                Assert.Equal("constraint_rule_set_writer_locked", denied.Code);
                Assert.False(called);
                Assert.Empty(Directory.GetFiles(dir, "*.receipt-*.json"));
                Assert.Empty(Directory.GetFiles(dir, "*.tmp-*"));
                foreach (var pair in baseline) Assert.Equal(pair.Value, File.ReadAllBytes(pair.Key));
                Assert.Equal("lease-v1", second.TryGetActive()!.Revision);
                Assert.Equal(1, second.PublishSeq);
            }
            var taken = second.Publish(Doc("lease-v2"), "admin");
            Assert.Equal("lease-v2", taken.Revision);
            Assert.Equal(2, taken.PublishSeq);
            var rolled = second.RollbackTo("lease-v1", "admin");
            Assert.Equal("lease-v1", rolled.Revision);
            Assert.Equal(3, rolled.PublishSeq);
            var reader = new ConstraintRuleSetStore(options);
            Assert.Equal("lease-v1", reader.TryGetActive()!.Revision);
            Assert.Equal(3, reader.PublishSeq);
        }
        finally { TryDelete(dir); }
    }

    private static void TryDelete(string dir)
    {
        try
        {
            ConstraintWriterLease.ReleaseAllForTests();
            if (Directory.Exists(dir))
            {
                foreach (var file in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories)) File.SetAttributes(file, FileAttributes.Normal);
                Directory.Delete(dir, true);
            }
        }
        catch { }
    }

    [Fact]
    public async Task Supply_attaches_prompt_overrides_for_customizable_rules_in_the_active_document_and_skips_dirty_values()
    {
        static SortedDictionary<string, object?> PromptRule(string ruleId, string? templateId, string? actionType, string? promptText = null)
        {
            var rule = new SortedDictionary<string, object?>(StringComparer.Ordinal)
            {
                ["actions"] = actionType is null ? Array.Empty<object>() : new[]
                {
                    new SortedDictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["actionId"] = "act", ["type"] = actionType, ["version"] = 1,
                        ["params"] = new SortedDictionary<string, object?>(StringComparer.Ordinal), ["idempotencyKey"] = "k",
                    },
                },
                ["autoExecutable"] = actionType is not null, ["disposition"] = "continue",
                ["reasonCode"] = "TEST_RULE", ["ruleId"] = ruleId, ["ruleVersion"] = "1.0.0",
                ["scope"] = new SortedDictionary<string, object?>(StringComparer.Ordinal) { ["roles"] = new[] { "leader" } },
                ["severity"] = "info", ["trigger"] = "turn/end", ["when"] = true,
            };
            if (templateId is not null) { rule["templateId"] = templateId; rule["templateRevision"] = "1"; }
            if (promptText is not null) rule["promptText"] = promptText;
            return rule;
        }
        var root = new SortedDictionary<string, object?>(StringComparer.Ordinal)
        {
            ["protocolVersion"] = "1.0", ["ruleSetRevision"] = "moss.test.prompt.v1", ["schemaVersion"] = "1.0",
            ["rules"] = new[]
            {
                PromptRule("moss.test.custom", "constraint.test.custom.v1", "moss.prompt.inject", "default-one"),
                PromptRule("moss.test.custom2", "constraint.test.custom.v1", "moss.prompt.inject", "default-two"),
                PromptRule("moss.test.notify", "constraint.test.notify.v1", "moss.notify.send", "default-notify"),
                PromptRule("moss.test.other", "constraint.test.other.v1", "moss.context.pruneToolResults"),
                PromptRule("moss.test.plain", null, null),
                PromptRule("moss.test.dirty", "constraint.test.dirty.v1", "moss.prompt.inject"),
            },
        };
        var sealedDoc = Seal(root);
        var store = new ConstraintRuleSetStore(new ConstraintSupplyOptions());
        store.Publish(sealedDoc);
        var registry = new SessionBindingRegistry();
        Assert.True(registry.Register("adapter-1", new[] { new BootstrapSessionBinding { SessionId = "s-leader", TeamId = "team-a", Role = "leader" } }).Ok);
        var snapshot = new AuthoritySnapshot
        {
            TeamId = "team-a", LeaderSessionId = "s-leader", LeaderEpoch = 3, AuthoritySeq = 10, ConfigRevision = 5,
            PolicyRevision = 9, RuleSetRevision = 1, ToolPolicyRevision = 4, Status = "active", Incarnation = "inc-1", Initialized = true,
            LeaderMode = "normal", LeaderModeValid = true,
        };
        IReadOnlyDictionary<string, string>? teamConfig = null;
        var service = new ConstraintSupplyService(store, registry, new ConstraintSupplyOptions(), (_, _) => Task.FromResult<AuthoritySnapshot?>(snapshot), (_, _) => Task.FromResult(teamConfig));
        var jsonOptions = new JsonSerializerOptions(JsonSerializerDefaults.Web);

        var (bareBody, _) = await service.BuildForSessionAsync("s-leader");
        using (var bare = JsonDocument.Parse(JsonSerializer.Serialize(bareBody, jsonOptions)))
        {
            Assert.False(bare.RootElement.TryGetProperty("promptOverrides", out _));
            Assert.False(bare.RootElement.TryGetProperty("ruleConfig", out _));
        }

        teamConfig = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["rules.moss.test.custom.prompt"] = "  第一条  ",
            ["rules.moss.test.custom2.prompt"] = "后者覆盖",
            ["rules.moss.test.notify.prompt"] = "通知文案",
            ["rules.moss.test.plain.prompt"] = "不应下发",
            ["rules.moss.test.other.prompt"] = "不可定制",
            ["rules.moss.test.ghost.prompt"] = "未知规则",
            ["rules.moss.test.dirty.prompt"] = new string('x', 501),
            ["rules.moss.test.custom.enabled"] = "false",
        };
        var (body, _) = await service.BuildForSessionAsync("s-leader");
        using (var doc = JsonDocument.Parse(JsonSerializer.Serialize(body, jsonOptions)))
        {
            var rootEl = doc.RootElement;
            var prompts = rootEl.GetProperty("promptOverrides");
            var names = prompts.EnumerateObject().Select(item => item.Name).ToArray();
            Assert.Equal(new[] { "constraint.test.custom.v1", "constraint.test.notify.v1" }, names);
            Assert.Equal("后者覆盖", prompts.GetProperty("constraint.test.custom.v1").GetString());
            Assert.Equal("通知文案", prompts.GetProperty("constraint.test.notify.v1").GetString());
            var ruleConfig = rootEl.GetProperty("ruleConfig");
            Assert.Equal(5, ruleConfig.GetProperty("configRevision").GetInt64());
            Assert.Equal("moss.test.prompt.v1", ruleConfig.GetProperty("ruleSetRevision").GetString());
            var overrides = ruleConfig.GetProperty("overrides").EnumerateArray().ToArray();
            Assert.Single(overrides);
            Assert.Equal("moss.test.custom", overrides[0].GetProperty("ruleId").GetString());
            Assert.False(overrides[0].GetProperty("enabled").GetBoolean());
            Assert.DoesNotContain("第一条", ruleConfig.GetRawText());
        }
    }
}
