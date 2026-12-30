using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamSettingsTests
{
    private const string OwnerToken = "owner-settings-secret-0123456789";
    private const string LeaderSession = "settings-leader-1";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws)
    {
        var hooks = new HooksOptions { PanelToken = "panel-settings", AdminToken = "admin-settings", AdapterToken = "adapter-settings" };
        return await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace() } }, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, string? token, string? session, object? body = null)
    {
        var req = new HttpRequestMessage(method, path);
        if (token is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (session is not null) req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is not null) req.Content = new StringContent(body is string s ? s : JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task<(int Status, string Body)> SendAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
    }

    private static async Task BootstrapAsync(HostHandle host)
    {
        var r = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/tools/dmt_board_init", OwnerToken, LeaderSession, new { commandId = "settings-board-init", arguments = new { title = "Settings Board" } }));
        Assert.Equal(200, r.Status);
        await host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1")).BindLeaderAsync(LeaderSession);
        await host.Services.GetRequiredService<AuthoritySnapshotCache>().RefreshAsync("team1");
    }

    private static async Task<long> EpochAsync(HostHandle host)
    {
        using var doc = JsonDocument.Parse((await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/runtime", OwnerToken, LeaderSession))).Body);
        return doc.RootElement.GetProperty("leaderEpoch").GetInt64();
    }

    private static JsonElement Field(string body, string key)
    {
        using var doc = JsonDocument.Parse(body);
        var root = doc.RootElement;
        var fields = root.TryGetProperty("fields", out var direct) ? direct : root.GetProperty("state").GetProperty("fields");
        return fields.EnumerateArray().Single(f => f.GetProperty("key").GetString() == key).Clone();
    }

    [Fact]
    public void Policy_normalizes_aliases_rejects_invalid_and_falls_back_on_empty()
    {
        var accepted = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = " 75 ", ["mode"] = "auto" });
        Assert.True(accepted.Ok);
        Assert.Equal("75", accepted.Normalized![TeamSettingsPolicy.CoopTtlMinutesKey]);
        Assert.Null(accepted.Normalized[TeamSettingsPolicy.CoopTtlMinutesUiAlias]);
        Assert.Equal("auto", accepted.Normalized["mode"]);

        var alias = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "5" });
        Assert.True(alias.Ok);
        Assert.Equal("5", alias.Normalized![TeamSettingsPolicy.CoopTtlMinutesKey]);
        Assert.Null(alias.Normalized[TeamSettingsPolicy.CoopTtlMinutesUiAlias]);

        foreach (var bad in new[] { "0", "1441", "1.5", "abc", "-1" })
        {
            var rejected = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = bad });
            Assert.False(rejected.Ok, bad);
            Assert.Equal(TeamSettingsPolicy.CoopTtlMinutesKey, rejected.Field);
        }
        var mismatch = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "10" });
        Assert.False(mismatch.Ok);
        var partialDelete = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "" });
        Assert.False(partialDelete.Ok);
        var uiEdit = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "60", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "1" }, new Dictionary<string, string>());
        Assert.True(uiEdit.Ok);
        Assert.Equal("1", uiEdit.Normalized![TeamSettingsPolicy.CoopTtlMinutesKey]);
        var uiEditSaved = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "7" }, new Dictionary<string, string> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5" });
        Assert.True(uiEditSaved.Ok);
        Assert.Equal("7", uiEditSaved.Normalized![TeamSettingsPolicy.CoopTtlMinutesKey]);
        var bothChanged = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "6", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "7" }, new Dictionary<string, string> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5" });
        Assert.False(bothChanged.Ok);
        var uiClear = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "" }, new Dictionary<string, string> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5" });
        Assert.True(uiClear.Ok);
        Assert.Null(uiClear.Normalized![TeamSettingsPolicy.CoopTtlMinutesKey]);

        var cleared = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "" });
        Assert.True(cleared.Ok);
        Assert.Null(cleared.Normalized![TeamSettingsPolicy.CoopTtlMinutesKey]);
        Assert.Null(cleared.Normalized[TeamSettingsPolicy.CoopTtlMinutesUiAlias]);
        var deleted = TeamSettingsPolicy.NormalizePatch(new Dictionary<string, string?> { [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = null });
        Assert.True(deleted.Ok);
        Assert.Null(deleted.Normalized![TeamSettingsPolicy.CoopTtlMinutesKey]);

        var values = new Dictionary<string, string> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "12" };
        var resolved = TeamSettingsPolicy.ResolveCoopTtl(values);
        Assert.True(resolved.Explicit);
        Assert.Equal(12, resolved.Minutes);
        Assert.Equal("team-config", resolved.Source);
        var legacy = TeamSettingsPolicy.ResolveCoopTtl(new Dictionary<string, string> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "bad" });
        Assert.False(legacy.Explicit);
        Assert.Equal(60, legacy.Minutes);
        Assert.NotNull(legacy.StoredError);

        Assert.True(TeamSettingsPolicy.TryNormalizeAttachmentTagLibrary(" 评审 , 紧急 ，评审 ", out var tagCanonical, out _));
        Assert.Equal("评审,紧急", tagCanonical);
        Assert.True(TeamSettingsPolicy.TryNormalizeAttachmentTagLibrary(" , ", out var emptyTagCanonical, out _));
        Assert.Null(emptyTagCanonical);
        foreach (var badTags in new[] { "交付", "评审,交付", "评审\u0001紧急", new string('x', 33), string.Join(",", Enumerable.Range(1, 33).Select(i => "t" + i)) })
        {
            Assert.False(TeamSettingsPolicy.TryNormalizeAttachmentTagLibrary(badTags, out _, out var tagError), badTags);
            Assert.False(string.IsNullOrWhiteSpace(tagError));
        }
        var tagLibrary = TeamSettingsPolicy.ResolveAttachmentTagLibrary(new Dictionary<string, string> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "评审,紧急" });
        Assert.True(tagLibrary.Explicit);
        Assert.Equal(new[] { "评审", "紧急" }, tagLibrary.CustomTags);
        Assert.Equal(new[] { "调查", "交付", "验收", "评审", "紧急" }, tagLibrary.AllowedLabels);
        Assert.True(TeamSettingsPolicy.AllowsAttachmentTag(tagLibrary, "交付"));
        Assert.True(TeamSettingsPolicy.AllowsAttachmentTag(tagLibrary, "评审"));
        Assert.False(TeamSettingsPolicy.AllowsAttachmentTag(tagLibrary, "库外"));
        Assert.True(TeamSettingsPolicy.AllowsAttachmentTag(tagLibrary, "库外", new[] { "库外" }));
        var badStoredLibrary = TeamSettingsPolicy.ResolveAttachmentTagLibrary(new Dictionary<string, string> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "交付,评审,ok" });
        Assert.True(badStoredLibrary.Explicit);
        Assert.Equal(new[] { "评审", "ok" }, badStoredLibrary.CustomTags);
        Assert.NotNull(badStoredLibrary.StoredError);
        var defaultLibrary = TeamSettingsPolicy.ResolveAttachmentTagLibrary(new Dictionary<string, string>());
        Assert.False(defaultLibrary.Explicit);
        Assert.Empty(defaultLibrary.CustomTags);
    }

    [Fact]
    public async Task Config_saves_validates_authorizes_aliases_and_drives_coop_ttl_expiry_and_restart_persist()
    {
        using var ws = new TestWorkspace();
        HostHandle host = await StartAsync(ws);
        long expiresAt;
        try
        {
            await host.WaitReadyAsync();
            await BootstrapAsync(host);
            var epoch = await EpochAsync(host);
            var initial = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession));
            Assert.Equal(200, initial.Status);
            using (var doc = JsonDocument.Parse(initial.Body))
            {
                Assert.Equal(1, doc.RootElement.GetProperty("schemaVersion").GetInt32());
                Assert.Contains(TeamSettingsPolicy.CoopTtlMinutesKey, doc.RootElement.GetProperty("effectiveKeys").EnumerateArray().Select(e => e.GetString()));
                Assert.Contains("cooperativeMode.ttlMinutes", doc.RootElement.GetProperty("fields").EnumerateArray().Select(f => f.GetProperty("key").GetString()));
                Assert.Contains("coop.ttlMinutes", doc.RootElement.GetProperty("fields").EnumerateArray().Select(f => f.GetProperty("key").GetString()));
            }
            var initialField = Field(initial.Body, TeamSettingsPolicy.CoopTtlMinutesKey);
            Assert.Equal("60", initialField.GetProperty("value").GetString());
            Assert.Equal("default", initialField.GetProperty("source").GetString());
            Assert.True(initialField.GetProperty("effective").GetBoolean());
            Assert.Equal(1, initialField.GetProperty("min").GetInt64());
            Assert.Equal(1440, initialField.GetProperty("max").GetInt64());

            var forbidden = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, "owner-stranger", new { expectedRevision = 0, commandId = "cfg-forbidden", patch = new { cooperativeMode_ttl = "5" } }));
            Assert.Equal(403, forbidden.Status);
            var forbiddenField = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = 0, commandId = "cfg-forbidden-field", patch = new { cooperativeMode_ttl = "5" } }));
            Assert.Equal(200, forbiddenField.Status);
            var revision = 1L;

            foreach (var bad in new[] { "0", "1441", "1.5", "abc" })
            {
                var res = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = revision, commandId = "cfg-bad-" + bad, patch = new Dictionary<string, object> { [TeamSettingsPolicy.CoopTtlMinutesKey] = bad } }));
                Assert.Equal(400, res.Status);
                Assert.Contains("invalid_field", res.Body);
                Assert.Contains(TeamSettingsPolicy.CoopTtlMinutesKey, res.Body);
            }
            var numberType = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = revision, commandId = "cfg-number", patch = new { cooperativeMode_ttl = 5 } }));
            Assert.Equal(400, numberType.Status);
            var conflict = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = revision, commandId = "cfg-conflict", patch = new Dictionary<string, object> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "10" } }));
            Assert.Equal(400, conflict.Status);
            Assert.Contains("invalid_field", conflict.Body);

            var save = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = revision, commandId = "cfg-save", expectedLeaderEpoch = epoch, patch = new Dictionary<string, object> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5", ["mode"] = "auto" } }));
            Assert.Equal(200, save.Status);
            revision += 1;
            Assert.Equal("5", Field(save.Body, TeamSettingsPolicy.CoopTtlMinutesKey).GetProperty("value").GetString());
            Assert.Equal("5", Field(save.Body, TeamSettingsPolicy.CoopTtlMinutesUiAlias).GetProperty("value").GetString());
            Assert.Equal("team-config", Field(save.Body, TeamSettingsPolicy.CoopTtlMinutesKey).GetProperty("source").GetString());
            var replay = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = revision - 1, commandId = "cfg-save", expectedLeaderEpoch = epoch, patch = new Dictionary<string, object> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5", ["mode"] = "auto" } }));
            Assert.Equal(200, replay.Status);
            Assert.Equal(save.Body, replay.Body);
            var stale = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = revision - 1, commandId = "cfg-stale", patch = new Dictionary<string, object> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "6" } }));
            Assert.Equal(409, stale.Status);

            var team = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
            var state = await team.GetStateAsync();
            Assert.Equal("5", state.ConfigValues[TeamSettingsPolicy.CoopTtlMinutesKey]);
            Assert.False(state.ConfigValues.ContainsKey(TeamSettingsPolicy.CoopTtlMinutesUiAlias));
            Assert.Equal("auto", state.ConfigValues["mode"]);

            var aliasSave = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = revision, commandId = "cfg-alias", expectedLeaderEpoch = epoch, patch = new Dictionary<string, object> { [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "7" } }));
            Assert.Equal(200, aliasSave.Status);
            revision += 1;
            Assert.Equal("7", Field(aliasSave.Body, TeamSettingsPolicy.CoopTtlMinutesKey).GetProperty("value").GetString());
            state = await team.GetStateAsync();
            Assert.Equal("7", state.ConfigValues[TeamSettingsPolicy.CoopTtlMinutesKey]);
            Assert.False(state.ConfigValues.ContainsKey(TeamSettingsPolicy.CoopTtlMinutesUiAlias));

            var before = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var coop = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession, new { enabled = true, ttlMs = 3_600_000, expectedLeaderEpoch = epoch, commandId = "coop-saved-ttl" }));
            Assert.Equal(200, coop.Status);
            using (var doc = JsonDocument.Parse(coop.Body))
            {
                Assert.True(doc.RootElement.GetProperty("ok").GetBoolean());
                Assert.Equal(7 * 60_000L, doc.RootElement.GetProperty("effectiveTtlMs").GetInt64());
                Assert.Equal("team-config", doc.RootElement.GetProperty("ttlSource").GetString());
                Assert.Equal(7, doc.RootElement.GetProperty("configuredTtlMinutes").GetInt32());
                var st = doc.RootElement.GetProperty("state");
                expiresAt = st.GetProperty("expiresAtMs").GetInt64();
                Assert.InRange(expiresAt - before, 7 * 60_000L - 2000, 7 * 60_000L + 5000);
                Assert.Equal("on", st.GetProperty("status").GetString());
                Assert.Equal("team-config", st.GetProperty("ttlSource").GetString());
                Assert.Equal(7, st.GetProperty("configuredTtlMinutes").GetInt32());
            }
            var coopGet = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession));
            using (var doc = JsonDocument.Parse(coopGet.Body))
            {
                Assert.Equal("on", doc.RootElement.GetProperty("status").GetString());
                Assert.Equal(7, doc.RootElement.GetProperty("configuredTtlMinutes").GetInt32());
                Assert.Equal("team-config", doc.RootElement.GetProperty("ttlSource").GetString());
                Assert.Equal(expiresAt, doc.RootElement.GetProperty("expiresAtMs").GetInt64());
            }
            var renew = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession, new { enabled = true, expectedLeaderEpoch = epoch, commandId = "coop-renew" }));
            Assert.Equal(200, renew.Status);
            using (var doc = JsonDocument.Parse(renew.Body))
            {
                Assert.Equal(7 * 60_000L, doc.RootElement.GetProperty("effectiveTtlMs").GetInt64());
                Assert.Equal("team-config", doc.RootElement.GetProperty("ttlSource").GetString());
                Assert.True(doc.RootElement.GetProperty("state").GetProperty("expiresAtMs").GetInt64() >= expiresAt);
            }

            var clear = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = revision, commandId = "cfg-clear", expectedLeaderEpoch = epoch, patch = new Dictionary<string, object> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "" } }));
            Assert.Equal(200, clear.Status);
            revision += 1;
            Assert.Equal("60", Field(clear.Body, TeamSettingsPolicy.CoopTtlMinutesKey).GetProperty("value").GetString());
            Assert.Equal("default", Field(clear.Body, TeamSettingsPolicy.CoopTtlMinutesKey).GetProperty("source").GetString());
            state = await team.GetStateAsync();
            Assert.False(state.ConfigValues.ContainsKey(TeamSettingsPolicy.CoopTtlMinutesKey));
            Assert.False(state.ConfigValues.ContainsKey(TeamSettingsPolicy.CoopTtlMinutesUiAlias));

            var fromRequest = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession, new { enabled = true, ttlMs = 60_000, expectedLeaderEpoch = epoch, commandId = "coop-request-ttl" }));
            Assert.Equal(200, fromRequest.Status);
            using (var doc = JsonDocument.Parse(fromRequest.Body))
            {
                Assert.Equal(60_000L, doc.RootElement.GetProperty("effectiveTtlMs").GetInt64());
                Assert.Equal("request", doc.RootElement.GetProperty("ttlSource").GetString());
                Assert.Equal(60, doc.RootElement.GetProperty("configuredTtlMinutes").GetInt32());
            }
            var defaultTtl = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession, new { enabled = true, expectedLeaderEpoch = epoch, commandId = "coop-default-ttl" }));
            Assert.Equal(200, defaultTtl.Status);
            using (var doc = JsonDocument.Parse(defaultTtl.Body))
            {
                Assert.Equal(60 * 60_000L, doc.RootElement.GetProperty("effectiveTtlMs").GetInt64());
                Assert.Equal("default", doc.RootElement.GetProperty("ttlSource").GetString());
            }
            var invalidRequestTtl = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession, new { enabled = true, ttlMs = 1_000, expectedLeaderEpoch = epoch, commandId = "coop-bad-ttl" }));
            Assert.Equal(400, invalidRequestTtl.Status);

            var persist = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = revision, commandId = "cfg-persist", expectedLeaderEpoch = epoch, patch = new Dictionary<string, object> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "12" } }));
            Assert.Equal(200, persist.Status);
            revision += 1;
            var persistCoop = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession, new { enabled = true, ttlMs = 3_600_000, expectedLeaderEpoch = epoch, commandId = "coop-persist" }));
            Assert.Equal(200, persistCoop.Status);
            using (var doc = JsonDocument.Parse(persistCoop.Body)) expiresAt = doc.RootElement.GetProperty("state").GetProperty("expiresAtMs").GetInt64();
            await host.DisposeAsync();

            host = await StartAsync(ws);
            await host.WaitReadyAsync();
            var afterRestart = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession));
            Assert.Equal(200, afterRestart.Status);
            Assert.Equal("12", Field(afterRestart.Body, TeamSettingsPolicy.CoopTtlMinutesKey).GetProperty("value").GetString());
            Assert.Equal("team-config", Field(afterRestart.Body, TeamSettingsPolicy.CoopTtlMinutesKey).GetProperty("source").GetString());
            Assert.Equal("12", Field(afterRestart.Body, TeamSettingsPolicy.CoopTtlMinutesUiAlias).GetProperty("value").GetString());
            Assert.Equal("auto", Field(afterRestart.Body, "mode").GetProperty("value").GetString());
            var coopAfterRestart = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession));
            using (var doc = JsonDocument.Parse(coopAfterRestart.Body))
            {
                Assert.True(doc.RootElement.GetProperty("enabled").GetBoolean());
                Assert.Equal("on", doc.RootElement.GetProperty("status").GetString());
                Assert.Equal(expiresAt, doc.RootElement.GetProperty("expiresAtMs").GetInt64());
                Assert.Equal(12, doc.RootElement.GetProperty("configuredTtlMinutes").GetInt32());
                Assert.Equal("team-config", doc.RootElement.GetProperty("ttlSource").GetString());
            }

            var team2 = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
            var epoch2 = await EpochAsync(host);
            var shortExpiry = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 150;
            await team2.SetCooperativeWithOptionsAsync(true, shortExpiry, epoch2);
            await Task.Delay(280);
            var expired = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/coop", OwnerToken, LeaderSession));
            using (var doc = JsonDocument.Parse(expired.Body)) Assert.Equal("expired", doc.RootElement.GetProperty("status").GetString());
            var expiredState = await team2.GetStateAsync();
            var snapshot = TeamAuthority.SnapshotOf(expiredState);
            Assert.False(snapshot.CooperativeEnabled);
            Assert.Equal("expired", snapshot.CoopStatus);
        }
        finally
        {
            await host.DisposeAsync();
        }
    }

    [Fact]
    public async Task Config_replays_state_dependent_ttl_commands_idempotently_and_rejects_different_body()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        await BootstrapAsync(host);
        var epoch = await EpochAsync(host);
        var team = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));

        async Task<(int Status, string Body)> PostAsync(long expectedRevision, string commandId, Dictionary<string, object?> patch)
        {
            var raw = JsonSerializer.Serialize(new { expectedRevision, commandId, expectedLeaderEpoch = epoch, patch });
            return await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, raw));
        }
        async Task AssertConfigAsync(long revision, string? expectedTtl)
        {
            var state = await team.GetStateAsync();
            Assert.Equal(revision, state.ConfigRevision);
            Assert.False(state.ConfigValues.ContainsKey(TeamSettingsPolicy.CoopTtlMinutesUiAlias));
            Assert.Equal(expectedTtl, state.ConfigValues.TryGetValue(TeamSettingsPolicy.CoopTtlMinutesKey, out var stored) ? stored : null);
            var read = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession));
            Assert.Equal(200, read.Status);
            Assert.Equal(expectedTtl ?? "60", Field(read.Body, TeamSettingsPolicy.CoopTtlMinutesKey).GetProperty("value").GetString());
            Assert.Equal(expectedTtl ?? "60", Field(read.Body, TeamSettingsPolicy.CoopTtlMinutesUiAlias).GetProperty("value").GetString());
            Assert.Equal(expectedTtl is null ? "default" : "team-config", Field(read.Body, TeamSettingsPolicy.CoopTtlMinutesKey).GetProperty("source").GetString());
        }

        var saved = await PostAsync(0, "replay-save-5", new Dictionary<string, object?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5" });
        Assert.Equal(200, saved.Status);
        await AssertConfigAsync(1, "5");

        var clearPatch = new Dictionary<string, object?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "" };
        var clearRaw = JsonSerializer.Serialize(new { expectedRevision = 1L, commandId = "rev-ui-clear", expectedLeaderEpoch = epoch, patch = clearPatch });
        var firstClear = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, clearRaw));
        Assert.Equal(200, firstClear.Status);
        using (var doc = JsonDocument.Parse(firstClear.Body)) Assert.Equal(2, doc.RootElement.GetProperty("revision").GetInt64());
        await AssertConfigAsync(2, null);
        for (var i = 0; i < 3; i++)
        {
            var replay = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, clearRaw));
            Assert.Equal(200, replay.Status);
            Assert.Equal(firstClear.Body, replay.Body);
            await AssertConfigAsync(2, null);
        }
        var sameIdDifferentBody = await PostAsync(2, "rev-ui-clear", new Dictionary<string, object?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "5", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "6" });
        Assert.Equal(409, sameIdDifferentBody.Status);
        Assert.Contains("command_id_conflict", sameIdDifferentBody.Body);
        await AssertConfigAsync(2, null);

        var savedAgain = await PostAsync(2, "replay-save-9", new Dictionary<string, object?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "9" });
        Assert.Equal(200, savedAgain.Status);
        await AssertConfigAsync(3, "9");
        var replayAfterOtherChange = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, clearRaw));
        Assert.Equal(200, replayAfterOtherChange.Status);
        Assert.Equal(firstClear.Body, replayAfterOtherChange.Body);
        await AssertConfigAsync(3, "9");

        var editPatch = new Dictionary<string, object?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "9", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "4" };
        var editRaw = JsonSerializer.Serialize(new { expectedRevision = 3L, commandId = "rev-ui-edit", expectedLeaderEpoch = epoch, patch = editPatch });
        var firstEdit = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, editRaw));
        Assert.Equal(200, firstEdit.Status);
        using (var doc = JsonDocument.Parse(firstEdit.Body)) Assert.Equal(4, doc.RootElement.GetProperty("revision").GetInt64());
        await AssertConfigAsync(4, "4");
        var replayEdit = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, editRaw));
        Assert.Equal(200, replayEdit.Status);
        Assert.Equal(firstEdit.Body, replayEdit.Body);
        await AssertConfigAsync(4, "4");
        var editDifferentBody = await PostAsync(4, "rev-ui-edit", new Dictionary<string, object?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "4", [TeamSettingsPolicy.CoopTtlMinutesUiAlias] = "8" });
        Assert.Equal(409, editDifferentBody.Status);
        Assert.Contains("command_id_conflict", editDifferentBody.Body);
        await AssertConfigAsync(4, "4");

        var canonicalDeletePatch = new Dictionary<string, object?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = null };
        var canonicalDeleteRaw = JsonSerializer.Serialize(new { expectedRevision = 4L, commandId = "rev-canon-delete", expectedLeaderEpoch = epoch, patch = canonicalDeletePatch });
        var firstDelete = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, canonicalDeleteRaw));
        Assert.Equal(200, firstDelete.Status);
        using (var doc = JsonDocument.Parse(firstDelete.Body)) Assert.Equal(5, doc.RootElement.GetProperty("revision").GetInt64());
        await AssertConfigAsync(5, null);
        var replayDelete = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, canonicalDeleteRaw));
        Assert.Equal(200, replayDelete.Status);
        Assert.Equal(firstDelete.Body, replayDelete.Body);
        await AssertConfigAsync(5, null);
        var deleteDifferentBody = await PostAsync(5, "rev-canon-delete", new Dictionary<string, object?> { [TeamSettingsPolicy.CoopTtlMinutesKey] = "6" });
        Assert.Equal(409, deleteDifferentBody.Status);
        Assert.Contains("command_id_conflict", deleteDifferentBody.Body);
        await AssertConfigAsync(5, null);
    }

    [Fact]
    public async Task Config_attachments_tag_library_validates_normalizes_persists_and_replays()
    {
        using var ws = new TestWorkspace();
        HostHandle host = await StartAsync(ws);
        try
        {
            await host.WaitReadyAsync();
            await BootstrapAsync(host);
            var epoch = await EpochAsync(host);
            var initial = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession));
            Assert.Equal(200, initial.Status);
            using (var doc = JsonDocument.Parse(initial.Body))
            {
                Assert.Contains(TeamSettingsPolicy.AttachmentsTagLibraryKey, doc.RootElement.GetProperty("effectiveKeys").EnumerateArray().Select(e => e.GetString()));
                Assert.DoesNotContain(TeamSettingsPolicy.AttachmentsTagLibraryKey, doc.RootElement.GetProperty("storedOnlyKeys").EnumerateArray().Select(e => e.GetString()));
                Assert.Equal(9, doc.RootElement.GetProperty("storedOnlyKeys").GetArrayLength());
            }
            var initialField = Field(initial.Body, TeamSettingsPolicy.AttachmentsTagLibraryKey);
            Assert.Equal("", initialField.GetProperty("value").GetString());
            Assert.Equal("default", initialField.GetProperty("source").GetString());
            Assert.True(initialField.GetProperty("effective").GetBoolean());

            Assert.Equal(403, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, "owner-stranger", new { expectedRevision = 0, commandId = "taglib-owner-stranger", patch = new Dictionary<string, object> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "评审" } }))).Status);
            Assert.Equal(403, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, "not-the-leader", new { expectedRevision = 0, commandId = "taglib-wrong-leader", patch = new Dictionary<string, object> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "评审" } }))).Status);
            var badValues = new[] { "交付", "评审,交付", "评审\u0001紧急", new string('x', 33), string.Join(",", Enumerable.Range(1, 33).Select(i => "t" + i)) };
            for (var i = 0; i < badValues.Length; i++)
            {
                var raw = JsonSerializer.Serialize(new { expectedRevision = 0L, commandId = "taglib-bad-" + i, expectedLeaderEpoch = epoch, patch = new Dictionary<string, string?> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = badValues[i] } });
                var bad = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, raw));
                Assert.Equal(400, bad.Status);
                Assert.Contains("invalid_field", bad.Body);
                Assert.Contains(TeamSettingsPolicy.AttachmentsTagLibraryKey, bad.Body);
            }
            var afterBad = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession));
            using (var doc = JsonDocument.Parse(afterBad.Body)) Assert.Equal(0, doc.RootElement.GetProperty("revision").GetInt64());
            Assert.Equal("", Field(afterBad.Body, TeamSettingsPolicy.AttachmentsTagLibraryKey).GetProperty("value").GetString());

            var saveRaw = JsonSerializer.Serialize(new { expectedRevision = 0L, commandId = "taglib-save", expectedLeaderEpoch = epoch, patch = new Dictionary<string, string?> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = " 评审 , 紧急 ，评审 " } });
            var saved = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, saveRaw));
            Assert.Equal(200, saved.Status);
            using (var doc = JsonDocument.Parse(saved.Body)) Assert.Equal(1, doc.RootElement.GetProperty("revision").GetInt64());
            Assert.Equal("评审,紧急", Field(saved.Body, TeamSettingsPolicy.AttachmentsTagLibraryKey).GetProperty("value").GetString());
            Assert.Equal("team-config", Field(saved.Body, TeamSettingsPolicy.AttachmentsTagLibraryKey).GetProperty("source").GetString());
            Assert.True(Field(saved.Body, TeamSettingsPolicy.AttachmentsTagLibraryKey).GetProperty("effective").GetBoolean());
            var team = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
            Assert.Equal("评审,紧急", (await team.GetStateAsync()).ConfigValues[TeamSettingsPolicy.AttachmentsTagLibraryKey]);
            var replay = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, saveRaw));
            Assert.Equal(200, replay.Status);
            Assert.Equal(saved.Body, replay.Body);
            var conflictRaw = JsonSerializer.Serialize(new { expectedRevision = 1L, commandId = "taglib-save", expectedLeaderEpoch = epoch, patch = new Dictionary<string, string?> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "评审" } });
            Assert.Equal(409, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, conflictRaw))).Status);

            var update = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = 1L, commandId = "taglib-update", expectedLeaderEpoch = epoch, patch = new Dictionary<string, object> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "评审,紧急,上线" } }));
            Assert.Equal(200, update.Status);
            Assert.Equal("评审,紧急,上线", Field(update.Body, TeamSettingsPolicy.AttachmentsTagLibraryKey).GetProperty("value").GetString());

            var clearRaw = JsonSerializer.Serialize(new { expectedRevision = 2L, commandId = "taglib-clear", expectedLeaderEpoch = epoch, patch = new Dictionary<string, string?> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "" } });
            var cleared = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, clearRaw));
            Assert.Equal(200, cleared.Status);
            using (var doc = JsonDocument.Parse(cleared.Body)) Assert.Equal(3, doc.RootElement.GetProperty("revision").GetInt64());
            Assert.Equal("", Field(cleared.Body, TeamSettingsPolicy.AttachmentsTagLibraryKey).GetProperty("value").GetString());
            Assert.Equal("default", Field(cleared.Body, TeamSettingsPolicy.AttachmentsTagLibraryKey).GetProperty("source").GetString());
            Assert.False((await team.GetStateAsync()).ConfigValues.ContainsKey(TeamSettingsPolicy.AttachmentsTagLibraryKey));
            for (var i = 0; i < 2; i++)
            {
                var replayClear = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, clearRaw));
                Assert.Equal(200, replayClear.Status);
                Assert.Equal(cleared.Body, replayClear.Body);
            }
            Assert.Equal(409, (await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, JsonSerializer.Serialize(new { expectedRevision = 3L, commandId = "taglib-clear", expectedLeaderEpoch = epoch, patch = new Dictionary<string, string?> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "评审" } })))).Status);

            var persist = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession, new { expectedRevision = 3L, commandId = "taglib-persist", expectedLeaderEpoch = epoch, patch = new Dictionary<string, object> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "评审,紧急" } }));
            Assert.Equal(200, persist.Status);
            using (var doc = JsonDocument.Parse(persist.Body)) Assert.Equal(4, doc.RootElement.GetProperty("revision").GetInt64());
            await host.DisposeAsync();
            host = await StartAsync(ws);
            await host.WaitReadyAsync();
            var afterRestart = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/settings/config", OwnerToken, LeaderSession));
            Assert.Equal(200, afterRestart.Status);
            Assert.Equal("评审,紧急", Field(afterRestart.Body, TeamSettingsPolicy.AttachmentsTagLibraryKey).GetProperty("value").GetString());
            Assert.Equal("team-config", Field(afterRestart.Body, TeamSettingsPolicy.AttachmentsTagLibraryKey).GetProperty("source").GetString());
            using (var doc = JsonDocument.Parse(afterRestart.Body)) Assert.Equal(4, doc.RootElement.GetProperty("revision").GetInt64());
        }
        finally
        {
            await host.DisposeAsync();
        }
    }
}
