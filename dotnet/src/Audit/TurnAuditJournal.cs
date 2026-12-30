using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;

namespace DshMossTeam.Audit;

public sealed record TurnAuditJournalRecord
{
    public int SchemaVersion { get; init; } = 1;
    public string ScopeKey { get; init; } = string.Empty;
    public string IdempotencyKey { get; init; } = string.Empty;
    public string SummaryJson { get; init; } = string.Empty;
    public string RecordChecksum { get; init; } = string.Empty;

    public static string Checksum(string scopeKey, string idempotencyKey, string summaryJson) =>
        AuditJson.Sha256Hex("dsh-moss-turn-journal-v1\n" + scopeKey + "\n" + idempotencyKey + "\n" + summaryJson);
}

public sealed record TurnAuditJournalAppendResult(bool Appended, int Count, TurnAuditJournalRecord Record);

public interface ITurnAuditJournalStore
{
    Task<TurnAuditJournalAppendResult> AppendAsync(string teamId, string scopeKey, string idempotencyKey, TurnAuditSummary summary, CancellationToken cancellationToken = default);
    Task<IReadOnlyList<TurnAuditJournalRecord>> ReadScopeAsync(string teamId, string scopeKey, CancellationToken cancellationToken = default);
}

public sealed class FileTurnAuditJournalStore : ITurnAuditJournalStore, IDisposable
{
    private readonly string? directory;
    private readonly Func<string, string>? directoryResolver;
    private readonly SemaphoreSlim gate = new(1, 1);

    public FileTurnAuditJournalStore(string directory)
    {
        if (string.IsNullOrWhiteSpace(directory)) throw new ArgumentException("journal directory required", nameof(directory));
        this.directory = Path.GetFullPath(directory);
        Directory.CreateDirectory(this.directory);
    }

    public FileTurnAuditJournalStore(Func<string, string> directoryResolver)
    {
        this.directoryResolver = directoryResolver ?? throw new ArgumentNullException(nameof(directoryResolver));
    }

    private string PathFor(string teamId, string scopeKey)
    {
        if (string.IsNullOrWhiteSpace(teamId) || teamId.Length > 256 || teamId.Any(char.IsControl)) throw new ArgumentException("valid teamId required for journal scope", nameof(teamId));
        if (directoryResolver is null) return Path.Combine(directory!, AuditJson.Sha256Hex(scopeKey) + ".jsonl");
        var resolved = directoryResolver(teamId);
        if (string.IsNullOrWhiteSpace(resolved)) throw new InvalidOperationException("turn journal directory resolver returned empty; fail-closed");
        var teamDirectory = Path.GetFullPath(resolved);
        Directory.CreateDirectory(teamDirectory);
        return Path.Combine(teamDirectory, AuditJson.Sha256Hex(teamId + "\n" + scopeKey) + ".jsonl");
    }

    private static string ValidateSummary(TurnAuditSummary summary)
    {
        if (!TurnAuditHotProjection.IsSupportedDigest(summary)) throw new InvalidOperationException("turn journal refuses unsupported or mismatched digest version; fail-closed");
        if (summary.SealGeneration < 0) throw new InvalidOperationException("turn journal refuses negative seal generation; fail-closed");
        var json = AuditJson.Canonicalize(AuditJson.SerializeInternal(summary));
        var restored = AuditJson.Deserialize<TurnAuditSummary>(json) ?? throw new InvalidOperationException("turn summary deserialize failed");
        if (!TurnAuditHotProjection.IsSupportedDigest(restored) || restored.Digest != summary.Digest || restored.FactCount != summary.FactCount) throw new InvalidOperationException("turn summary canonical roundtrip mismatch");
        return json;
    }

    private static string ValidateRecord(TurnAuditJournalRecord record, string? expectedScope = null)
    {
        if (record.SchemaVersion != 1) throw new InvalidOperationException("unsupported turn journal schema; fail-closed");
        if (string.IsNullOrWhiteSpace(record.ScopeKey) || string.IsNullOrWhiteSpace(record.IdempotencyKey)) throw new InvalidOperationException("turn journal scope/idempotency required");
        if (expectedScope is not null && record.ScopeKey != expectedScope) throw new InvalidOperationException("turn journal scope mismatch; fail-closed");
        var summary = AuditJson.Deserialize<TurnAuditSummary>(record.SummaryJson) ?? throw new InvalidOperationException("turn journal summary missing");
        var canonical = ValidateSummary(summary);
        if (canonical != record.SummaryJson || record.RecordChecksum != TurnAuditJournalRecord.Checksum(record.ScopeKey, record.IdempotencyKey, record.SummaryJson)) throw new InvalidOperationException("turn journal checksum mismatch; fail-closed");
        return record.SummaryJson;
    }

    private static string SemanticJson(TurnAuditSummary summary)
    {
        var normalized = AuditJson.Deserialize<TurnAuditSummary>(AuditJson.SerializeInternal(summary)) ?? throw new InvalidOperationException("turn summary canonical copy failed");
        normalized.SealedAtMs = 0;
        normalized.WorkspaceId = "";
        return AuditJson.Canonicalize(AuditJson.SerializeInternal(normalized));
    }

    private static bool IsLegacySealKey(string key) => key.StartsWith("seal:", StringComparison.Ordinal) && key.Count(c => c == ':') == 3;

    public async Task<TurnAuditJournalAppendResult> AppendAsync(string teamId, string scopeKey, string idempotencyKey, TurnAuditSummary summary, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(scopeKey) || string.IsNullOrWhiteSpace(idempotencyKey)) throw new ArgumentException("scopeKey/idempotencyKey required");
        if (!string.Equals(teamId, summary.TeamId, StringComparison.OrdinalIgnoreCase) || string.IsNullOrWhiteSpace(summary.ScopeCanonical) || string.IsNullOrWhiteSpace(summary.WorkspaceId)) throw new InvalidOperationException("turn journal requires team/workspace/canonical scope identity; fail-closed");
        if (!summary.ScopeKey.Contains(summary.TurnId, StringComparison.Ordinal)) throw new InvalidOperationException("turn journal scope key must bind turn identity");
        var json = ValidateSummary(summary);
        var record = new TurnAuditJournalRecord { ScopeKey = scopeKey, IdempotencyKey = idempotencyKey, SummaryJson = json, RecordChecksum = TurnAuditJournalRecord.Checksum(scopeKey, idempotencyKey, json) };
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var existing = await ReadScopeCoreAsync(teamId, scopeKey, cancellationToken).ConfigureAwait(false);
            var prior = existing.FirstOrDefault(r => r.IdempotencyKey == idempotencyKey);
            if (prior is not null)
            {
                var priorSummary = AuditJson.Deserialize<TurnAuditSummary>(prior.SummaryJson) ?? throw new InvalidOperationException("turn journal prior summary missing");
                if (prior.RecordChecksum == record.RecordChecksum || SemanticJson(priorSummary) == SemanticJson(summary)) return new TurnAuditJournalAppendResult(false, existing.Count, prior);
                throw new InvalidOperationException("turn journal idempotency conflict; fail-closed");
            }
            if (!IsLegacySealKey(idempotencyKey))
            {
                var semantic = SemanticJson(summary);
                foreach (var candidate in existing.Where(r => IsLegacySealKey(r.IdempotencyKey)))
                {
                    var priorSummary = AuditJson.Deserialize<TurnAuditSummary>(candidate.SummaryJson) ?? throw new InvalidOperationException("turn journal prior summary missing");
                    if (priorSummary.SealGeneration == summary.SealGeneration && SemanticJson(priorSummary) == semantic) return new TurnAuditJournalAppendResult(false, existing.Count, candidate);
                }
            }
            var line = AuditJson.SerializeInternal(record) + "\n";
            await using var stream = new FileStream(PathFor(teamId, scopeKey), FileMode.Append, FileAccess.Write, FileShare.Read, 4096, FileOptions.Asynchronous | FileOptions.WriteThrough);
            var bytes = Encoding.UTF8.GetBytes(line);
            await stream.WriteAsync(bytes, cancellationToken).ConfigureAwait(false);
            await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
            stream.Flush(flushToDisk: true);
            return new TurnAuditJournalAppendResult(true, existing.Count + 1, record);
        }
        finally { gate.Release(); }
    }

    private async Task<List<TurnAuditJournalRecord>> ReadScopeCoreAsync(string teamId, string scopeKey, CancellationToken cancellationToken)
    {
        var file = PathFor(teamId, scopeKey);
        var records = new List<TurnAuditJournalRecord>();
        if (!File.Exists(file)) return records;
        using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 4096, FileOptions.Asynchronous | FileOptions.SequentialScan);
        using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: false);
        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var line = await reader.ReadLineAsync(cancellationToken).ConfigureAwait(false);
            if (line is null) break;
            if (line.Length == 0) continue;
            var record = AuditJson.Deserialize<TurnAuditJournalRecord>(line) ?? throw new InvalidOperationException("turn journal record invalid; fail-closed");
            ValidateRecord(record, scopeKey);
            records.Add(record);
        }
        return records;
    }

    public async Task<IReadOnlyList<TurnAuditJournalRecord>> ReadScopeAsync(string teamId, string scopeKey, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(scopeKey)) throw new ArgumentException("scopeKey required", nameof(scopeKey));
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try { return await ReadScopeCoreAsync(teamId, scopeKey, cancellationToken).ConfigureAwait(false); }
        finally { gate.Release(); }
    }

    public void Dispose() => gate.Dispose();
}
