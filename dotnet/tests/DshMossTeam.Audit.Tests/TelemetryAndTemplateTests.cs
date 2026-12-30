using System.Text.Json;
using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public class TelemetryAndTemplateTests
{
    private static JsonElement Json(object value) => JsonSerializer.SerializeToElement(value, AuditJson.Options);
    private static string Render(Dictionary<string, object?> parameters) => JsonSerializer.Serialize(parameters, AuditJson.Options);

    [Fact]
    public void Default_telemetry_is_lightweight_and_strips_local_diagnostics_and_secrets()
    {
        var policy = TelemetryPolicy.Default;
        Assert.False(policy.ShouldCapture("bash"));
        Assert.False(policy.ExternalTransmissionAllowed);
        Assert.Null(policy.CaptureLocalDiagnostics("bash", new Dictionary<string, JsonElement> { ["command"] = Json("echo SECRET_SENTINEL") }, "sample"));
        var fact = Fx.Tool("tool-1") with { RawArgsDiagnostics = Json(new { command = "echo SECRET_SENTINEL", token = "SECRET_TOKEN" }), DiagnosticBlobRef = "local://diag" };
        var clean = policy.SanitizeForDefaultStorage(fact);
        Assert.Null(clean.RawArgsDiagnostics);
        Assert.Null(clean.DiagnosticBlobRef);
        var json = AuditJson.Serialize(clean);
        Assert.DoesNotContain("SECRET_SENTINEL", json);
        Assert.DoesNotContain("SECRET_TOKEN", json);
        Assert.DoesNotContain("rawArgsDiagnostics", json);
        Assert.Null(policy.AttachLocalDiagnostics(fact, null).RawArgsDiagnostics);
    }

    [Fact]
    public void Opt_in_local_debug_audit_captures_allowlisted_fields_with_redaction_retention_and_kill_switch()
    {
        var config = new TelemetryPolicyConfig
        {
            LocalDebugAuditEnabled = true,
            PolicyRevision = "debug-pol-1",
            Tools = new Dictionary<string, ToolDiagnosticPolicy>
            {
                ["bash"] = new()
                {
                    Enabled = true,
                    CaptureRawArgs = true,
                    AllowedFields = new[] { "command", "token", "password", "note" },
                    RedactFields = new[] { "command" },
                    SampleRateBp = 10000,
                    RetentionMs = 60000,
                    MaxBytes = 4096
                }
            }
        };
        var policy = new TelemetryPolicy(config);
        Assert.True(policy.ShouldCapture("bash"));
        Assert.False(policy.ShouldCapture("edit"));
        Assert.True(policy.IsFieldAllowed("bash", "note"));
        Assert.False(policy.IsFieldAllowed("bash", "token"));
        var capture = policy.CaptureLocalDiagnostics("bash", new Dictionary<string, JsonElement>
        {
            ["command"] = Json("echo SECRET_SENTINEL"),
            ["token"] = Json("SECRET_TOKEN"),
            ["password"] = Json("SECRET_PASS"),
            ["note"] = Json("safe diagnostic note"),
            ["notAllowed"] = Json("DROP_ME")
        }, "sample-1");
        Assert.NotNull(capture);
        Assert.True(capture!.LocalOnly);
        Assert.False(capture.ExternalTransmission);
        Assert.Equal("debug-pol-1", capture.PolicyRevision);
        Assert.Equal(60000, capture.RetentionMs);
        Assert.Contains("command", capture.RedactedFields);
        Assert.Contains("token", capture.RedactedFields);
        Assert.Contains("password", capture.RedactedFields);
        Assert.Contains("notAllowed", capture.OmittedFields);
        var rawJson = AuditJson.Serialize(capture.RawArgsDiagnostics);
        Assert.DoesNotContain("SECRET_SENTINEL", rawJson);
        Assert.DoesNotContain("SECRET_TOKEN", rawJson);
        Assert.DoesNotContain("SECRET_PASS", rawJson);
        Assert.DoesNotContain("DROP_ME", rawJson);
        Assert.Contains("[redacted]", rawJson);
        Assert.Contains("safe diagnostic note", rawJson);
        var localFact = policy.AttachLocalDiagnostics(Fx.Tool("tool-1"), capture);
        Assert.NotNull(localFact.RawArgsDiagnostics);
        Assert.NotNull(policy.SanitizeForDefaultStorage(localFact).RawArgsDiagnostics is null ? "clean" : null);
        Assert.DoesNotContain("SECRET_TOKEN", AuditJson.Serialize(localFact));

        var killed = new TelemetryPolicy(new TelemetryPolicyConfig
        {
            LocalDebugAuditEnabled = true,
            KillSwitch = true,
            Tools = config.Tools
        });
        Assert.False(killed.ShouldCapture("bash"));
        Assert.Null(killed.CaptureLocalDiagnostics("bash", new Dictionary<string, JsonElement> { ["note"] = Json("x") }, "sample"));
        var noSampleConfig = new TelemetryPolicyConfig
        {
            LocalDebugAuditEnabled = true,
            Tools = new Dictionary<string, ToolDiagnosticPolicy> { ["bash"] = new ToolDiagnosticPolicy { Enabled = true, CaptureRawArgs = true, SampleRateBp = 0 } }
        };
        Assert.Null(new TelemetryPolicy(noSampleConfig).CaptureLocalDiagnostics("bash", new Dictionary<string, JsonElement> { ["note"] = Json("x") }, "sample"));
        Assert.Throws<AuditValidationException>(() => new TelemetryPolicy(new TelemetryPolicyConfig { ExternalTransmissionEnabled = true }));
    }

    [Fact]
    public async Task Spool_is_local_only_idempotent_retained_bounded_and_ackable()
    {
        var backend = new InMemoryAuditSpoolBackend();
        var clock = new FixedClock(Fx.T0 + 100);
        var spool = new AuditSpool(backend, clock, TelemetryPolicy.Default, maxEntriesPerStream: 2, defaultRetentionMs: 1000);
        AuditSpoolEntry Entry(string key, string payload = "{\"status\":\"ok\"}", bool local = true, bool external = false) => new()
        {
            Stream = Fx.Team + "/observation",
            TeamId = Fx.Team,
            SessionId = "s1",
            Kind = "observation",
            IdempotencyKey = key,
            OccurredAtMs = Fx.T0,
            PayloadJson = payload,
            LocalOnly = local,
            ExternalTransmission = external
        };
        var first = await spool.AppendAsync(Entry("k1"));
        Assert.False(first.AlreadyPresent);
        Assert.StartsWith("spool-", first.Entry.SpoolId);
        Assert.True(first.Entry.LocalOnly);
        Assert.False(first.Entry.ExternalTransmission);
        Assert.Equal(Fx.T0 + 100, first.Entry.RecordedAtMs);
        Assert.Equal(Fx.T0 + 1100, first.Entry.ExpiresAtMs);
        var replay = await spool.AppendAsync(Entry("k1"));
        Assert.True(replay.AlreadyPresent);
        Assert.Equal(first.Entry.SpoolId, replay.Entry.SpoolId);
        Assert.Equal(1, replay.PendingCount);
        await Assert.ThrowsAsync<AuditValidationException>(() => spool.AppendAsync(Entry("k1", "{\"status\":\"different\"}")));
        await Assert.ThrowsAsync<AuditValidationException>(() => spool.AppendAsync(Entry("external", local: true, external: true)));
        await Assert.ThrowsAsync<AuditValidationException>(() => spool.AppendAsync(Entry("nonlocal", local: false)));
        await spool.AppendAsync(Entry("k2"));
        await spool.AppendAsync(Entry("k3"));
        var bounded = await spool.ReadAsync(Fx.Team + "/observation");
        Assert.Equal(2, bounded.Count);
        Assert.DoesNotContain("k1", bounded.Select(e => e.IdempotencyKey));
        clock.Value = Fx.T0 + 1200;
        var purged = await spool.PurgeExpiredAsync(Fx.Team + "/observation");
        Assert.Equal(2, purged);
        Assert.Empty(await spool.ReadAsync(Fx.Team + "/observation"));
        clock.Value = Fx.T0 + 2000;
        var a = await spool.AppendAsync(Entry("a"));
        var b = await spool.AppendAsync(Entry("b"));
        var acked = await spool.AckAsync(Fx.Team + "/observation", new[] { a.Entry.SpoolId });
        Assert.Equal(1, acked);
        var remaining = await spool.ReadAsync(Fx.Team + "/observation");
        Assert.Equal(b.Entry.SpoolId, Assert.Single(remaining).SpoolId);
    }

    [Fact]
    public void Templates_are_versioned_typed_and_safe_on_missing_unknown_or_injection_params()
    {
        var tool = Json("ask_user_question");
        var ok = AuditTemplates.Render("guard.leader.ask.noncoop", "1.0.0", new Dictionary<string, JsonElement> { ["tool"] = tool });
        Assert.True(ok.Ok);
        Assert.Contains("ask_user_question", ok.Text);
        Assert.Contains("cooperative mode is off", ok.Text);
        var missing = AuditTemplates.Render("guard.leader.ask.noncoop", "1.0.0", new Dictionary<string, JsonElement>());
        Assert.False(missing.Ok);
        Assert.Equal("MISSING_TEMPLATE_PARAM", missing.ErrorCode);
        Assert.Equal("tool", missing.MissingParam);
        var nonscalar = AuditTemplates.Render("guard.leader.ask.noncoop", "1.0.0", new Dictionary<string, JsonElement> { ["tool"] = Json(new[] { "a", "b" }) });
        Assert.False(nonscalar.Ok);
        Assert.Equal("MISSING_TEMPLATE_PARAM", nonscalar.ErrorCode);
        var unknown = AuditTemplates.Render("not.a.template", "1.0.0", null);
        Assert.False(unknown.Ok);
        Assert.Equal("TEMPLATE_NOT_FOUND", unknown.ErrorCode);
        Assert.Contains("template unavailable", unknown.Text);
        var fallbackVersion = AuditTemplates.Render("guard.leader.ask.noncoop", "9.9.9", new Dictionary<string, JsonElement> { ["tool"] = tool });
        Assert.True(fallbackVersion.Ok);
        Assert.Equal("1.0.0", fallbackVersion.TemplateRevision);
        var injection = AuditTemplates.Render("guard.leader.ask.noncoop", "1.0.0", new Dictionary<string, JsonElement> { ["tool"] = Json("{windowMs} ${7*7}") });
        Assert.True(injection.Ok);
        Assert.Contains("{windowMs} ${7*7}", injection.Text);
        Assert.DoesNotContain("49", injection.Text);
        foreach (var id in new[] { "guard.leader.ask.noncoop", "audit.tool.failure.window", "guard.basic.permission", "turn.duration.high", "audit.turn.source.unknown" })
        {
            Assert.NotEmpty(AuditTemplates.Versions(id));
        }
    }

    [Fact]
    public void Rule_core_source_has_no_eval_reflection_external_io_or_wall_clock()
    {
        var dir = Path.Combine(Fx.RepoRoot(), "dotnet", "src", "Audit");
        var coreFiles = Directory.GetFiles(dir, "*.cs")
            .Where(f => !f.EndsWith("AuditLedger.cs", StringComparison.Ordinal) && !f.EndsWith("Telemetry.cs", StringComparison.Ordinal)
                && !f.EndsWith("TurnAuditCheckpoint.cs", StringComparison.Ordinal) && !f.EndsWith("WalManifest.cs", StringComparison.Ordinal))
            .ToArray();
        var forbidden = new[] { "System.Reflection", "HttpClient", "System.Net", "CSharpScript", "Activator.CreateInstance", "DateTime.Now", "DateTime.UtcNow", "DateTimeOffset.Now", "DateTimeOffset.UtcNow", "File.Read", "File.Write", "Directory.Get", "Process.Start" };
        foreach (var file in coreFiles)
        {
            var text = File.ReadAllText(file);
            foreach (var token in forbidden)
            {
                Assert.False(text.Contains(token, StringComparison.Ordinal), $"{Path.GetFileName(file)} contains forbidden token {token}");
            }
        }
        Assert.NotEmpty(coreFiles);
    }
}
