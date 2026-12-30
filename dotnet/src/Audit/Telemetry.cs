using System.Text.Json;

namespace DshMossTeam.Audit;

public sealed record ToolDiagnosticPolicy
{
    public bool Enabled { get; init; }
    public bool CaptureRawArgs { get; init; }
    public bool CaptureBody { get; init; }
    public IReadOnlyList<string> AllowedFields { get; init; } = Array.Empty<string>();
    public IReadOnlyList<string> RedactFields { get; init; } = Array.Empty<string>();
    public int SampleRateBp { get; init; }
    public long RetentionMs { get; init; } = 86_400_000;
    public int MaxBytes { get; init; } = 65_536;
}

public sealed class TelemetryPolicyConfig
{
    public bool LocalDebugAuditEnabled { get; init; }
    public bool KillSwitch { get; init; }
    public string PolicyRevision { get; init; } = "1.0.0";
    public IReadOnlyDictionary<string, ToolDiagnosticPolicy> Tools { get; init; } = new Dictionary<string, ToolDiagnosticPolicy>(StringComparer.Ordinal);
    public bool ExternalTransmissionEnabled { get; init; }
}

public sealed record LocalDiagnosticCapture
{
    public string ToolName { get; init; } = string.Empty;
    public string PolicyRevision { get; init; } = string.Empty;
    public JsonElement RawArgsDiagnostics { get; init; }
    public IReadOnlyList<string> RedactedFields { get; init; } = Array.Empty<string>();
    public IReadOnlyList<string> OmittedFields { get; init; } = Array.Empty<string>();
    public bool LocalOnly { get; init; } = true;
    public bool ExternalTransmission { get; init; }
    public long RetentionMs { get; init; }
}

public sealed class TelemetryPolicy
{
    private static readonly string[] SensitiveFragments = { "secret", "token", "password", "passwd", "authorization", "cookie", "apikey", "api_key", "credential", "signature", "privatekey", "private_key" };
    private readonly TelemetryPolicyConfig config;
    public static TelemetryPolicy Default { get; } = new(new TelemetryPolicyConfig());
    public string PolicyRevision => config.PolicyRevision;
    public bool ExternalTransmissionAllowed => false;

    public TelemetryPolicy(TelemetryPolicyConfig config)
    {
        this.config = config;
        if (config.ExternalTransmissionEnabled) throw new AuditValidationException("telemetry external transmission is not allowed for audit diagnostics");
    }

    public bool LocalDebugAuditEnabled => config.LocalDebugAuditEnabled && !config.KillSwitch;

    public bool ShouldCapture(string toolName)
    {
        return config.LocalDebugAuditEnabled && !config.KillSwitch && config.Tools.TryGetValue(toolName, out var policy) && policy.Enabled;
    }

    public bool IsFieldAllowed(string toolName, string field)
    {
        if (!ShouldCapture(toolName) || !config.Tools.TryGetValue(toolName, out var policy)) return false;
        if (IsSensitive(field) || policy.RedactFields.Contains(field, StringComparer.OrdinalIgnoreCase)) return false;
        return policy.AllowedFields.Count == 0 || policy.AllowedFields.Contains(field, StringComparer.OrdinalIgnoreCase);
    }

    public bool ShouldSample(string toolName, string sampleKey)
    {
        if (!config.Tools.TryGetValue(toolName, out var policy)) return false;
        if (policy.SampleRateBp <= 0) return false;
        if (policy.SampleRateBp >= 10000) return true;
        var hash = AuditJson.Sha256Hex(sampleKey);
        var bucket = Convert.ToInt32(hash[..8], 16) % 10000;
        return bucket < policy.SampleRateBp;
    }

    public LocalDiagnosticCapture? CaptureLocalDiagnostics(string toolName, IReadOnlyDictionary<string, JsonElement> args, string sampleKey)
    {
        if (!ShouldCapture(toolName) || !config.Tools.TryGetValue(toolName, out var policy)) return null;
        if (!policy.CaptureRawArgs && !policy.CaptureBody) return null;
        if (!ShouldSample(toolName, sampleKey)) return null;
        var redacted = new List<string>();
        var omitted = new List<string>();
        var buffer = new MemoryStream();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            var budget = Math.Max(1024, policy.MaxBytes);
            foreach (var pair in args.OrderBy(p => p.Key, StringComparer.Ordinal))
            {
                if (policy.AllowedFields.Count > 0 && !policy.AllowedFields.Contains(pair.Key, StringComparer.OrdinalIgnoreCase))
                {
                    omitted.Add(pair.Key);
                    continue;
                }
                if (IsSensitive(pair.Key) || policy.RedactFields.Contains(pair.Key, StringComparer.OrdinalIgnoreCase))
                {
                    redacted.Add(pair.Key);
                    writer.WriteString(pair.Key, "[redacted]");
                    continue;
                }
                var serialized = AuditJson.Serialize(pair.Value);
                if (serialized.Length > budget)
                {
                    omitted.Add(pair.Key);
                    continue;
                }
                budget -= serialized.Length;
                writer.WritePropertyName(pair.Key);
                pair.Value.WriteTo(writer);
            }
            writer.WriteEndObject();
        }
        using var doc = JsonDocument.Parse(buffer.ToArray());
        return new LocalDiagnosticCapture
        {
            ToolName = toolName,
            PolicyRevision = config.PolicyRevision,
            RawArgsDiagnostics = doc.RootElement.Clone(),
            RedactedFields = redacted,
            OmittedFields = omitted,
            LocalOnly = true,
            ExternalTransmission = false,
            RetentionMs = Math.Max(0, policy.RetentionMs)
        };
    }

    public FactBase SanitizeForDefaultStorage(FactBase fact)
    {
        return fact with
        {
            RawArgsDiagnostics = null,
            LocalTranscriptRef = null,
            RawOutputRef = null,
            DiagnosticBlobRef = null,
            RuleSpecificTypedParams = null
        };
    }

    public FactBase AttachLocalDiagnostics(FactBase fact, LocalDiagnosticCapture? capture)
    {
        if (capture is null || capture.ExternalTransmission || !capture.LocalOnly) return SanitizeForDefaultStorage(fact);
        if (!ShouldCapture(capture.ToolName)) return SanitizeForDefaultStorage(fact);
        return fact with { RawArgsDiagnostics = capture.RawArgsDiagnostics };
    }

    public void AssertLocalSpoolEntry(AuditSpoolEntry entry)
    {
        if (!entry.LocalOnly || entry.ExternalTransmission) throw new AuditValidationException("spool entries must be local-only and never externally transmitted");
    }

    private static bool IsSensitive(string field)
    {
        var normalized = field.Replace("-", "_").ToLowerInvariant();
        return SensitiveFragments.Any(f => normalized.Contains(f, StringComparison.Ordinal));
    }
}

public sealed record AuditSpoolEntry
{
    public string SpoolId { get; init; } = string.Empty;
    public string Stream { get; init; } = string.Empty;
    public string? TeamId { get; init; }
    public string? SessionId { get; init; }
    public string Kind { get; init; } = "observation";
    public string IdempotencyKey { get; init; } = string.Empty;
    public long OccurredAtMs { get; init; }
    public long RecordedAtMs { get; init; }
    public string PayloadJson { get; init; } = "{}";
    public bool LocalOnly { get; init; } = true;
    public bool ExternalTransmission { get; init; }
    public string? PolicyRevision { get; init; }
    public long? ExpiresAtMs { get; init; }
}

public interface IAuditSpoolBackend
{
    Task<IReadOnlyList<AuditSpoolEntry>> ReadAsync(string stream, CancellationToken cancellationToken = default);
    Task WriteAsync(string stream, IReadOnlyList<AuditSpoolEntry> entries, CancellationToken cancellationToken = default);
}

public sealed class InMemoryAuditSpoolBackend : IAuditSpoolBackend
{
    private readonly object gate = new();
    private readonly Dictionary<string, List<AuditSpoolEntry>> streams = new(StringComparer.Ordinal);

    public Task<IReadOnlyList<AuditSpoolEntry>> ReadAsync(string stream, CancellationToken cancellationToken = default)
    {
        lock (gate) return Task.FromResult<IReadOnlyList<AuditSpoolEntry>>(streams.TryGetValue(stream, out var list) ? list.ToArray() : Array.Empty<AuditSpoolEntry>());
    }

    public Task WriteAsync(string stream, IReadOnlyList<AuditSpoolEntry> entries, CancellationToken cancellationToken = default)
    {
        lock (gate) streams[stream] = entries.ToList();
        return Task.CompletedTask;
    }
}

public sealed record SpoolAppendResult(string SpoolId, bool AlreadyPresent, int PendingCount, AuditSpoolEntry Entry);

public sealed class AuditSpool
{
    private readonly IAuditSpoolBackend backend;
    private readonly IAuditClock clock;
    private readonly TelemetryPolicy policy;
    private readonly int maxEntriesPerStream;
    private readonly long defaultRetentionMs;

    public AuditSpool(IAuditSpoolBackend backend, IAuditClock? clock = null, TelemetryPolicy? policy = null, int maxEntriesPerStream = 2048, long defaultRetentionMs = 86_400_000)
    {
        this.backend = backend;
        this.clock = clock ?? new SystemAuditClock();
        this.policy = policy ?? TelemetryPolicy.Default;
        this.maxEntriesPerStream = Math.Max(1, maxEntriesPerStream);
        this.defaultRetentionMs = Math.Max(0, defaultRetentionMs);
        if (this.policy.ExternalTransmissionAllowed) throw new AuditValidationException("external transmission is forbidden");
    }

    public async Task<SpoolAppendResult> AppendAsync(AuditSpoolEntry entry, CancellationToken cancellationToken = default)
    {
        policy.AssertLocalSpoolEntry(entry);
        if (string.IsNullOrWhiteSpace(entry.Stream) || string.IsNullOrWhiteSpace(entry.IdempotencyKey)) throw new AuditValidationException("stream and idempotencyKey are required");
        var now = clock.NowMs;
        var existing = (await backend.ReadAsync(entry.Stream, cancellationToken)).Where(e => now < (e.ExpiresAtMs ?? long.MaxValue)).ToList();
        var duplicate = existing.FirstOrDefault(e => e.IdempotencyKey == entry.IdempotencyKey);
        if (duplicate is not null)
        {
            if (duplicate.PayloadJson != entry.PayloadJson || duplicate.Kind != entry.Kind) throw new AuditValidationException("spool idempotency key reused with different payload");
            return new SpoolAppendResult(duplicate.SpoolId, true, existing.Count, duplicate);
        }
        var id = "spool-" + AuditJson.Sha256Hex(string.Join("|", entry.Stream, entry.IdempotencyKey, entry.PayloadJson)).Substring(0, 20);
        var stored = entry with
        {
            SpoolId = string.IsNullOrWhiteSpace(entry.SpoolId) ? id : entry.SpoolId,
            LocalOnly = true,
            ExternalTransmission = false,
            RecordedAtMs = now,
            PolicyRevision = entry.PolicyRevision ?? policy.PolicyRevision,
            ExpiresAtMs = entry.ExpiresAtMs ?? (defaultRetentionMs > 0 ? now + defaultRetentionMs : null)
        };
        existing.Add(stored);
        if (existing.Count > maxEntriesPerStream) existing = existing.Skip(existing.Count - maxEntriesPerStream).ToList();
        await backend.WriteAsync(entry.Stream, existing, cancellationToken);
        return new SpoolAppendResult(stored.SpoolId, false, existing.Count, stored);
    }

    public Task<IReadOnlyList<AuditSpoolEntry>> ReadAsync(string stream, CancellationToken cancellationToken = default) => backend.ReadAsync(stream, cancellationToken);

    public async Task<int> PurgeExpiredAsync(string stream, CancellationToken cancellationToken = default)
    {
        var now = clock.NowMs;
        var entries = (await backend.ReadAsync(stream, cancellationToken)).ToArray();
        var kept = entries.Where(e => now < (e.ExpiresAtMs ?? long.MaxValue)).ToList();
        await backend.WriteAsync(stream, kept, cancellationToken);
        return entries.Length - kept.Count;
    }

    public async Task<int> AckAsync(string stream, IEnumerable<string> spoolIds, CancellationToken cancellationToken = default)
    {
        var ids = spoolIds.ToHashSet(StringComparer.Ordinal);
        var entries = (await backend.ReadAsync(stream, cancellationToken)).ToArray();
        var kept = entries.Where(e => !ids.Contains(e.SpoolId)).ToList();
        await backend.WriteAsync(stream, kept, cancellationToken);
        return entries.Length - kept.Count;
    }
}
