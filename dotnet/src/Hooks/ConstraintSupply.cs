using System.Globalization;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace DshMossTeam.Hooks;

public sealed class ConstraintSupplyException : Exception
{
    public string Code { get; }
    public int Status { get; }
    public ConstraintSupplyException(int status, string code, string message) : base(message) { Status = status; Code = code; }
}

internal sealed class SimulatedCrashException : Exception
{
    public string Stage { get; }
    public SimulatedCrashException(string stage) : base("simulated crash at " + stage) { Stage = stage; }
}

public sealed class ConstraintSupplyOptions
{
    public string? RuleSetFile { get; init; }
    public int MaxDocumentBytes { get; init; } = 1_500_000;
    public int MaxHistoryRevisions { get; init; } = 8;
    public int MaxStateBytes { get; init; } = 8_000_000;
    public int MaxAuditBytes { get; init; } = 1_000_000;
    internal Action<string>? CommitStageReached { get; init; }
    internal Func<string, byte[]>? ExistingFileReader { get; init; }
    public IReadOnlyList<string> Ports { get; init; } = new[] { "moss.prompt.inject@1", "moss.notify.send@1", "moss.timer.sync@1", "moss.context.archive@1", "moss.context.pruneToolResults@1", "moss.context.compact@1", "moss.member.readyToRest@1", "moss.attach.suggestPaths@1", "moss.tool.restrict@1" };

    public static ConstraintSupplyOptions FromConfiguration(IConfiguration? configuration)
    {
        var file = configuration?["DshMossTeam:ConstraintSupply:RuleSetFile"] ?? Environment.GetEnvironmentVariable("MOSS_TEAM_CONSTRAINT_RULE_SET_FILE");
        var portsRaw = configuration?["DshMossTeam:ConstraintSupply:Ports"] ?? Environment.GetEnvironmentVariable("MOSS_TEAM_CONSTRAINT_PORTS");
        var ports = string.IsNullOrWhiteSpace(portsRaw) ? null : portsRaw.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
        return new ConstraintSupplyOptions { RuleSetFile = string.IsNullOrWhiteSpace(file) ? null : file, Ports = ports is { Count: > 0 } ? ports : new ConstraintSupplyOptions().Ports };
    }
}

public sealed record ConstraintRuleSetSnapshot(string Revision, string SourceHash, string ContentHash, string DocumentJson, long PublishSeq, long PublishedAtMs, string ETag);

public sealed class ConstraintRuleSetStore
{
    private readonly object gate = new();
    private readonly ConstraintSupplyOptions options;
    private ConstraintWriterLease? writerLease;
    private readonly Dictionary<string, ConstraintRuleSetSnapshot> history = new(StringComparer.Ordinal);
    private ConstraintRuleSetSnapshot? active;
    private string? fileHash;
    private long publishSeq;
    private readonly List<string> auditLog = new();
    private bool degraded;
    private string? StateFile => string.IsNullOrWhiteSpace(options.RuleSetFile) ? null : options.RuleSetFile + ".state.json";
    private string? AuditFile => string.IsNullOrWhiteSpace(options.RuleSetFile) ? null : options.RuleSetFile + ".audit.jsonl";
    private string? IntentFile => string.IsNullOrWhiteSpace(options.RuleSetFile) ? null : options.RuleSetFile + ".intent.json";
    private string? MarkerFile => string.IsNullOrWhiteSpace(options.RuleSetFile) ? null : options.RuleSetFile + ".commit.json";
    private string? DegradedFile => string.IsNullOrWhiteSpace(options.RuleSetFile) ? null : options.RuleSetFile + ".degraded.json";
    private string? InactiveFile => string.IsNullOrWhiteSpace(options.RuleSetFile) ? null : options.RuleSetFile + ".inactive.json";
    public string? LastError { get; private set; }
    public bool IsDegraded { get { lock (gate) return degraded; } }
    public string? RuleSetFilePath => string.IsNullOrWhiteSpace(options.RuleSetFile) ? null : options.RuleSetFile;
    public IReadOnlyList<string> AuditLog { get { lock (gate) return auditLog.ToList(); } }

    public ConstraintRuleSetStore(ConstraintSupplyOptions? options = null)
    {
        this.options = options ?? new ConstraintSupplyOptions();
        if (!string.IsNullOrWhiteSpace(this.options.RuleSetFile) && !Path.IsPathFullyQualified(this.options.RuleSetFile)) throw new ConstraintSupplyException(422, "constraint_rule_set_path_relative", "RuleSetFile must be an absolute path");
        var builtin = LoadBuiltinRuleSet();
        if (string.IsNullOrWhiteSpace(this.options.RuleSetFile))
        {
            if (!string.IsNullOrWhiteSpace(builtin))
            {
                lock (gate)
                {
                    try { PublishCore(builtin!, persist: false, actor: "builtin"); }
                    catch (ConstraintSupplyException error) { LastError = error.Code; }
                }
            }
            return;
        }
        if (!string.IsNullOrWhiteSpace(this.options.RuleSetFile))
        {
            try
            {
                SeedBuiltinRuleSetIfNeeded(builtin);
                EnsureRegularPath(this.options.RuleSetFile);
                writerLease = ConstraintWriterLease.TryAcquire(this.options.RuleSetFile, out _);
                if (writerLease is not null) RecoverIfNeeded();
                if (!degraded)
                {
                    if (File.Exists(this.options.RuleSetFile)) TryLoadInitial(this.options.RuleSetFile);
                    LoadAudit();
                }
            }
            catch (ConstraintSupplyException error) { LastError = error.Code; }
        }
    }

    private static string? LoadBuiltinRuleSet()
    {
        try
        {
            using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("DshMossTeam.Hooks.ConstraintRuleSet.builtin.json");
            if (stream is null) return null;
            using var reader = new StreamReader(stream, Encoding.UTF8);
            return reader.ReadToEnd();
        }
        catch { return null; }
    }

    private void SeedBuiltinRuleSetIfNeeded(string? builtin)
    {
        if (string.IsNullOrWhiteSpace(builtin) || string.IsNullOrWhiteSpace(options.RuleSetFile)) return;
        var path = options.RuleSetFile!;
        var write = !File.Exists(path);
        if (!write)
        {
            try
            {
                using var existingDoc = JsonDocument.Parse(File.ReadAllText(path));
                using var builtinDoc = JsonDocument.Parse(builtin);
                var existingRevision = existingDoc.RootElement.TryGetProperty("ruleSetRevision", out var er) && er.ValueKind == JsonValueKind.String ? er.GetString() : null;
                var builtinRevision = builtinDoc.RootElement.TryGetProperty("ruleSetRevision", out var br) && br.ValueKind == JsonValueKind.String ? br.GetString() : null;
                if (existingRevision is not null && existingRevision.StartsWith("moss.builtin.first-batch.", StringComparison.Ordinal) && !string.Equals(existingRevision, builtinRevision, StringComparison.Ordinal)) write = true;
            }
            catch { /* invalid custom file follows the regular load failure path */ }
        }
        if (!write) return;
        var directory = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
        File.WriteAllText(path, builtin, new UTF8Encoding(false));
    }

    public void EnsureWriter()
    {
        if (string.IsNullOrWhiteSpace(options.RuleSetFile)) return;
        lock (gate)
        {
            if (writerLease is { IsHeld: true }) return;
            var lease = ConstraintWriterLease.TryAcquire(options.RuleSetFile, out var busy);
            if (lease is null)
            {
                if (busy) throw new ConstraintSupplyException(423, "constraint_rule_set_writer_locked", "another process holds the writer lease for this rule set file");
                LastError = "constraint_rule_set_io_error";
                throw new ConstraintSupplyException(500, "constraint_rule_set_io_error", "constraint writer lease could not be acquired");
            }
            writerLease = lease;
            ReloadAsWriter();
        }
    }

    private void ReloadAsWriter()
    {
        history.Clear();
        auditLog.Clear();
        publishSeq = 0;
        active = null;
        fileHash = null;
        degraded = false;
        LastError = null;
        try
        {
            EnsureRegularPath(options.RuleSetFile!);
            RecoverIfNeeded();
            if (!degraded)
            {
                if (File.Exists(options.RuleSetFile)) TryLoadInitial(options.RuleSetFile);
                LoadAudit();
            }
        }
        catch (ConstraintSupplyException error) { LastError = error.Code; }
    }

    private void TryLoadInitial(string path)
    {
        string? stateError = null;
        try
        {
            EnsureRegularPath(path);
            if (new FileInfo(path).Length > options.MaxDocumentBytes) throw new ConstraintSupplyException(413, "constraint_rule_set_too_large", "rule set document exceeds size limit");
            var bytes = File.ReadAllBytes(path);
            var text = Encoding.UTF8.GetString(bytes);
            fileHash = ContentHash(bytes);
            if (StateFile is not null && File.Exists(StateFile))
            {
                try
                {
                    EnsureRegularPath(StateFile);
                    if (new FileInfo(StateFile).Length > options.MaxStateBytes) throw new ConstraintSupplyException(422, "constraint_rule_set_state_too_large", "constraint rule set state exceeds size limit");
                    using var state = JsonDocument.Parse(File.ReadAllText(StateFile));
                    var stateRoot = state.RootElement;
                    var stateSeq = stateRoot.GetProperty("publishSeq").GetInt64();
                    if (stateSeq < 0) throw new ConstraintSupplyException(422, "constraint_rule_set_state_invalid", "state publishSeq invalid");
                    var activeRevision = stateRoot.GetProperty("activeRevision").GetString() ?? "";
                    var count = 0;
                    foreach (var entry in stateRoot.GetProperty("history").EnumerateArray())
                    {
                        count += 1;
                        if (count > options.MaxHistoryRevisions) throw new ConstraintSupplyException(422, "constraint_rule_set_state_invalid", "state history exceeds revision limit");
                        var documentJson = entry.GetProperty("documentJson").GetString() ?? "";
                        ConstraintRuleSetValidator.Validate(documentJson, options.MaxDocumentBytes);
                        var (docRevision, docSourceHash) = ParseIdentity(documentJson);
                        var entryRevision = entry.GetProperty("revision").GetString() ?? "";
                        var entrySourceHash = entry.GetProperty("sourceHash").GetString() ?? "";
                        var entryContentHash = entry.GetProperty("contentHash").GetString() ?? "";
                        var computedContentHash = ContentHash(Encoding.UTF8.GetBytes(documentJson));
                        if (!string.Equals(entryRevision, docRevision, StringComparison.Ordinal) || !string.Equals(entrySourceHash, docSourceHash, StringComparison.Ordinal) || !string.Equals(entryContentHash, computedContentHash, StringComparison.Ordinal)) throw new ConstraintSupplyException(422, "constraint_rule_set_state_mismatch", "state entry does not match document content");
                        var entrySeq = entry.GetProperty("publishSeq").GetInt64();
                        if (entrySeq < 1 || entrySeq > stateSeq) throw new ConstraintSupplyException(422, "constraint_rule_set_state_invalid", "state entry publishSeq invalid");
                        var snapshot = new ConstraintRuleSetSnapshot(entryRevision, entrySourceHash, entryContentHash, documentJson, entrySeq, entry.GetProperty("publishedAtMs").GetInt64(), "\"" + entryContentHash + "\"");
                        if (history.ContainsKey(snapshot.Revision)) throw new ConstraintSupplyException(422, "constraint_rule_set_state_invalid", "state contains duplicate revision");
                        history[snapshot.Revision] = snapshot;
                        publishSeq = Math.Max(publishSeq, snapshot.PublishSeq);
                    }
                    publishSeq = Math.Max(publishSeq, stateSeq);
                    if (history.TryGetValue(activeRevision, out var restored) && restored.ContentHash == fileHash)
                    {
                        if (InactiveFile is not null && File.Exists(InactiveFile))
                        {
                            active = null;
                            fileHash = null;
                            LastError = "constraint_rule_set_invalidated";
                            return;
                        }
                        active = restored;
                        LastError = null;
                        return;
                    }
                }
                catch (Exception error)
                {
                    stateError = error is ConstraintSupplyException supply ? supply.Code : "constraint_rule_set_state_invalid";
                    history.Clear();
                    publishSeq = 0;
                }
            }
            if (stateError is not null && InactiveFile is not null && File.Exists(InactiveFile))
            {
                active = null;
                degraded = true;
                LastError = stateError;
                return;
            }
            if (InactiveFile is not null && File.Exists(InactiveFile))
            {
                active = null;
                fileHash = null;
                LastError = "constraint_rule_set_invalidated";
                return;
            }
            PublishCore(text, persist: false);
            if (stateError is not null) LastError = stateError;
        }
        catch (Exception error) { LastError = error is ConstraintSupplyException supply ? supply.Code : error.Message; }
    }

    private static string ContentHash(byte[] bytes) => "sha256:" + Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    private static (string Revision, string SourceHash) ParseIdentity(string documentJson)
    {
        using var doc = JsonDocument.Parse(documentJson);
        return (doc.RootElement.GetProperty("ruleSetRevision").GetString()!, doc.RootElement.GetProperty("sourceHash").GetString()!);
    }

    public ConstraintRuleSetSnapshot Publish(string documentJson, string actor = "admin")
    {
        lock (gate)
        {
            EnsureWriter();
            var snapshot = PublishCore(documentJson, persist: !string.IsNullOrWhiteSpace(options.RuleSetFile), actor);
            if (InactiveFile is not null && File.Exists(InactiveFile)) { File.Delete(InactiveFile); DurableFs.FlushDirectory(Path.GetDirectoryName(InactiveFile)); }
            return snapshot;
        }
    }

    private ConstraintRuleSetSnapshot PublishCore(string documentJson, bool persist, string actor = "system")
    {
        if (degraded) throw new ConstraintSupplyException(503, "constraint_rule_set_degraded", "constraint rule set store is degraded; recovery required");
        ConstraintRuleSetValidator.Validate(documentJson, options.MaxDocumentBytes);
        var (revision, sourceHash) = ParseIdentity(documentJson);
        var bytes = Encoding.UTF8.GetBytes(documentJson);
        var hash = ContentHash(bytes);
        if (history.TryGetValue(revision, out var existing))
        {
            if (existing.ContentHash != hash || existing.SourceHash != sourceHash) throw new ConstraintSupplyException(409, "constraint_rule_set_revision_conflict", "same revision cannot change content or sourceHash");
            if (active is not null && active.Revision == revision && active.ContentHash == hash) return active;
            return CommitSnapshot(existing with { PublishSeq = publishSeq + 1, PublishedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }, bytes, persist, actor, "publish-reactivate");
        }
        return CommitSnapshot(new ConstraintRuleSetSnapshot(revision, sourceHash, hash, documentJson, publishSeq + 1, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), "\"" + hash + "\""), bytes, persist, actor, "publish");
    }

    private ConstraintRuleSetSnapshot CommitSnapshot(ConstraintRuleSetSnapshot snapshot, byte[] bytes, bool persistDocument, string actor, string action)
    {
        if (degraded) throw new ConstraintSupplyException(503, "constraint_rule_set_degraded", "constraint rule set store is degraded; recovery required");
        List<ConstraintRuleSetSnapshot> kept;
        byte[]? stateBytes;
        AuditPreparation audit;
        try
        {
            kept = SelectHistory(snapshot, out stateBytes);
            audit = PrepareAudit(actor, action, snapshot.Revision, snapshot.ContentHash);
        }
        catch (ConstraintSupplyException error)
        {
            LastError = error.Code;
            throw;
        }
        if (StateFile is null)
        {
            AddAuditMemory(audit.Entry);
            publishSeq = snapshot.PublishSeq;
            history.Clear();
            foreach (var item in kept) history[item.Revision] = item;
            active = snapshot;
            fileHash = snapshot.ContentHash;
            LastError = null;
            return snapshot;
        }
        OldFileSnapshot oldDocument;
        OldFileSnapshot oldState;
        try
        {
            oldDocument = ReadOldFileSnapshot(options.RuleSetFile!);
            oldState = ReadOldFileSnapshot(StateFile);
        }
        catch (ConstraintSupplyException error)
        {
            LastError = error.Code;
            throw;
        }
        var opId = Guid.NewGuid().ToString("N");
        var intent = new CommitIntent
        {
            OpId = opId, Actor = actor, Action = action, Revision = snapshot.Revision, ContentHash = snapshot.ContentHash, PublishSeq = snapshot.PublishSeq,
            WroteDocument = persistDocument,
            OldDocumentExisted = oldDocument.Existed, OldDocument = oldDocument.Base64,
            OldStateExisted = oldState.Existed, OldState = oldState.Base64,
            OldAuditExisted = audit.OldBytes is not null, OldAudit = EncodeBytes(audit.OldBytes),
            TargetDocumentHash = ContentHash(bytes), TargetStateHash = ContentHash(stateBytes!), TargetAuditHash = ContentHash(audit.NewBytes),
            TargetRevision = snapshot.Revision, TargetContentHash = snapshot.ContentHash, TargetPublishSeq = snapshot.PublishSeq,
        };
        intent = intent with { Checksum = IntentChecksum(intent) };
        try
        {
            EnsureRegularPath(IntentFile!);
            AtomicWrite(IntentFile!, JsonSerializer.SerializeToUtf8Bytes(intent));
        }
        catch (ConstraintSupplyException error)
        {
            LastError = error.Code;
            throw;
        }
        options.CommitStageReached?.Invoke("after-intent");
        try
        {
            try
            {
                EnsureRegularPath(AuditFile!);
                AtomicWrite(AuditFile!, audit.NewBytes);
            }
            catch (Exception error) when (error is ConstraintSupplyException or IOException or UnauthorizedAccessException)
            {
                throw new ConstraintSupplyException(500, "constraint_rule_set_audit_failed", "constraint rule set audit persistence failed: " + (error is ConstraintSupplyException supply ? supply.Code : error.GetType().Name));
            }
            options.CommitStageReached?.Invoke("after-audit");
            if (persistDocument) PersistDocument(bytes);
            options.CommitStageReached?.Invoke("after-document");
            EnsureRegularPath(StateFile);
            AtomicWrite(StateFile, stateBytes!);
            options.CommitStageReached?.Invoke("after-state");
            var marker = BuildMarker(opId, snapshot, bytes, stateBytes, audit.NewBytes);
            EnsureRegularPath(MarkerFile!);
            AtomicWrite(MarkerFile!, JsonSerializer.SerializeToUtf8Bytes(marker));
            options.CommitStageReached?.Invoke("after-marker");
        }
        catch (ConstraintSupplyException error)
        {
            var rolledBack = RollbackIntentFiles(intent);
            if (!rolledBack)
            {
                degraded = true;
                active = null;
                fileHash = null;
                MarkDegraded("constraint_rule_set_recovery_failed", opId);
                LastError = "constraint_rule_set_recovery_failed";
                throw new ConstraintSupplyException(500, "constraint_rule_set_recovery_failed", "constraint rule set commit recovery failed; store degraded");
            }
            TryDeleteFile(IntentFile!);
            LastError = error.Code;
            throw;
        }
        TryDeleteFile(IntentFile!);
        AddAuditMemory(audit.Entry);
        publishSeq = snapshot.PublishSeq;
        history.Clear();
        foreach (var item in kept) history[item.Revision] = item;
        active = snapshot;
        fileHash = snapshot.ContentHash;
        LastError = null;
        return snapshot;
    }

    private sealed record CommitIntent
    {
        public string OpId { get; init; } = "";
        public string Actor { get; init; } = "";
        public string Action { get; init; } = "";
        public string Revision { get; init; } = "";
        public string ContentHash { get; init; } = "";
        public long PublishSeq { get; init; }
        public bool WroteDocument { get; init; }
        public bool OldDocumentExisted { get; init; }
        public string? OldDocument { get; init; }
        public bool OldStateExisted { get; init; }
        public string? OldState { get; init; }
        public bool OldAuditExisted { get; init; }
        public string? OldAudit { get; init; }
        public string TargetDocumentHash { get; init; } = "";
        public string? TargetStateHash { get; init; }
        public string TargetAuditHash { get; init; } = "";
        public string TargetRevision { get; init; } = "";
        public string TargetContentHash { get; init; } = "";
        public long TargetPublishSeq { get; init; }
        public string Checksum { get; init; } = "";
    }

    private sealed record CommitMarker(string OpId, string Revision, string ContentHash, long PublishSeq, string DocumentHash, string? StateHash, string AuditHash, string Checksum);

    private static string IntentChecksum(CommitIntent intent) => ContentHash(Encoding.UTF8.GetBytes(string.Join("|", new[] { intent.OpId, intent.Actor, intent.Action, intent.Revision, intent.ContentHash, intent.PublishSeq.ToString(CultureInfo.InvariantCulture), intent.WroteDocument.ToString(), intent.OldDocumentExisted.ToString(), intent.OldDocument ?? "", intent.OldStateExisted.ToString(), intent.OldState ?? "", intent.OldAuditExisted.ToString(), intent.OldAudit ?? "", intent.TargetDocumentHash, intent.TargetStateHash ?? "", intent.TargetAuditHash, intent.TargetRevision, intent.TargetContentHash, intent.TargetPublishSeq.ToString(CultureInfo.InvariantCulture) })));

    private static string MarkerChecksum(CommitMarker marker) => ContentHash(Encoding.UTF8.GetBytes(string.Join("|", new[] { marker.OpId, marker.Revision, marker.ContentHash, marker.PublishSeq.ToString(CultureInfo.InvariantCulture), marker.DocumentHash, marker.StateHash ?? "", marker.AuditHash })));

    private static CommitMarker BuildMarker(string opId, ConstraintRuleSetSnapshot snapshot, byte[] documentBytes, byte[] stateBytes, byte[] auditBytes)
    {
        var marker = new CommitMarker(opId, snapshot.Revision, snapshot.ContentHash, snapshot.PublishSeq, ContentHash(documentBytes), ContentHash(stateBytes), ContentHash(auditBytes), "");
        return marker with { Checksum = MarkerChecksum(marker) };
    }

    private static string? EncodeBytes(byte[]? bytes) => bytes is null ? null : Convert.ToBase64String(bytes);

    private static byte[]? DecodeBytes(string? text)
    {
        if (text is null) return null;
        try { return Convert.FromBase64String(text); } catch (FormatException) { throw new ConstraintSupplyException(500, "constraint_rule_set_recovery_failed", "invalid intent payload encoding"); }
    }

    private sealed record OldFileSnapshot(bool Existed, string? Base64);

    private OldFileSnapshot ReadOldFileSnapshot(string path)
    {
        EnsureRegularPath(path);
        if (!File.Exists(path)) return new OldFileSnapshot(false, null);
        try
        {
            var reader = options.ExistingFileReader ?? File.ReadAllBytes;
            var bytes = reader(path);
            return new OldFileSnapshot(true, Convert.ToBase64String(bytes));
        }
        catch (FileNotFoundException)
        {
            if (!File.Exists(path)) return new OldFileSnapshot(false, null);
            throw new ConstraintSupplyException(500, "constraint_rule_set_io_error", "existing constraint file became unreadable before commit");
        }
        catch (DirectoryNotFoundException)
        {
            if (!File.Exists(path)) return new OldFileSnapshot(false, null);
            throw new ConstraintSupplyException(500, "constraint_rule_set_io_error", "existing constraint file directory unavailable before commit");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new ConstraintSupplyException(500, "constraint_rule_set_io_error", "failed to read existing constraint file before commit: " + error.GetType().Name);
        }
    }

    private static bool RestoreFileSafe(string path, bool oldExisted, byte[]? oldBytes)
    {
        try
        {
            if (!oldExisted)
            {
                if (File.Exists(path)) File.Delete(path);
                return true;
            }
            if (oldBytes is null) return false;
            if (File.Exists(path))
            {
                try { if (File.ReadAllBytes(path).AsSpan().SequenceEqual(oldBytes)) return true; } catch { }
            }
            AtomicWrite(path, oldBytes);
            return true;
        }
        catch { return false; }
    }

    private bool RollbackIntentFiles(CommitIntent intent)
    {
        try
        {
            var ok = true;
            if (intent.WroteDocument)
            {
                var oldDocument = intent.OldDocumentExisted ? DecodeBytes(intent.OldDocument) : null;
                if (intent.OldDocumentExisted && oldDocument is null) return false;
                ok &= RestoreFileSafe(options.RuleSetFile!, intent.OldDocumentExisted, oldDocument);
            }
            var oldState = intent.OldStateExisted ? DecodeBytes(intent.OldState) : null;
            if (intent.OldStateExisted && oldState is null) return false;
            ok &= RestoreFileSafe(StateFile!, intent.OldStateExisted, oldState);
            var oldAudit = intent.OldAuditExisted ? DecodeBytes(intent.OldAudit) : null;
            if (intent.OldAuditExisted && oldAudit is null) return false;
            ok &= RestoreFileSafe(AuditFile!, intent.OldAuditExisted, oldAudit);
            return ok;
        }
        catch { return false; }
    }

    private static void TryDeleteFile(string path)
    {
        try { if (File.Exists(path)) File.Delete(path); } catch { }
    }

    private void MarkDegraded(string code, string opId)
    {
        try
        {
            if (DegradedFile is null) return;
            AtomicWrite(DegradedFile, JsonSerializer.SerializeToUtf8Bytes(new { atMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), code, opId }));
        }
        catch { LastError = code; }
    }

    private void RecoverIfNeeded()
    {
        try
        {
            if (DegradedFile is not null && File.Exists(DegradedFile))
            {
                degraded = true;
                LastError = "constraint_rule_set_degraded";
                return;
            }
            if (IntentFile is null || !File.Exists(IntentFile)) return;
            EnsureRegularPath(IntentFile);
            if (new FileInfo(IntentFile).Length > 64_000_000) throw new ConstraintSupplyException(500, "constraint_rule_set_intent_corrupt", "intent exceeds size limit");
            CommitIntent? intent;
            try
            {
                intent = JsonSerializer.Deserialize<CommitIntent>(File.ReadAllText(IntentFile));
                if (intent is null || string.IsNullOrEmpty(intent.OpId) || intent.Checksum != IntentChecksum(intent)) throw new ConstraintSupplyException(500, "constraint_rule_set_intent_corrupt", "intent checksum mismatch");
                if (intent.OldDocumentExisted != (intent.OldDocument is not null) || intent.OldStateExisted != (intent.OldState is not null) || intent.OldAuditExisted != (intent.OldAudit is not null)
                    || string.IsNullOrEmpty(intent.TargetRevision) || intent.TargetRevision != intent.Revision || intent.TargetContentHash != intent.ContentHash || intent.TargetPublishSeq != intent.PublishSeq
                    || string.IsNullOrEmpty(intent.TargetDocumentHash) || string.IsNullOrEmpty(intent.TargetStateHash) || string.IsNullOrEmpty(intent.TargetAuditHash)) throw new ConstraintSupplyException(500, "constraint_rule_set_intent_corrupt", "intent Existed/payload/target metadata inconsistent");
            }
            catch
            {
                degraded = true;
                MarkDegraded("constraint_rule_set_intent_corrupt", "");
                LastError = "constraint_rule_set_intent_corrupt";
                return;
            }
            var committed = false;
            if (MarkerFile is not null && File.Exists(MarkerFile))
            {
                try
                {
                    var marker = JsonSerializer.Deserialize<CommitMarker>(File.ReadAllText(MarkerFile));
                    if (marker is not null && marker.OpId == intent.OpId && marker.Checksum == MarkerChecksum(marker))
                    {
                        if (marker.Revision != intent.TargetRevision || marker.ContentHash != intent.TargetContentHash || marker.PublishSeq != intent.TargetPublishSeq
                            || marker.DocumentHash != intent.TargetDocumentHash || marker.StateHash != intent.TargetStateHash || marker.AuditHash != intent.TargetAuditHash)
                        {
                            degraded = true;
                            MarkDegraded("constraint_rule_set_recovery_failed", intent.OpId);
                            LastError = "constraint_rule_set_recovery_failed";
                            return;
                        }
                        var documentOk = File.Exists(options.RuleSetFile) && ContentHash(File.ReadAllBytes(options.RuleSetFile)) == intent.TargetDocumentHash;
                        var stateOk = intent.TargetStateHash is null ? !File.Exists(StateFile) : File.Exists(StateFile) && ContentHash(File.ReadAllBytes(StateFile)) == intent.TargetStateHash;
                        var auditOk = ContentHash(File.Exists(AuditFile) ? File.ReadAllBytes(AuditFile) : Array.Empty<byte>()) == intent.TargetAuditHash;
                        if (documentOk && stateOk && auditOk) committed = true;
                        else
                        {
                            degraded = true;
                            MarkDegraded("constraint_rule_set_recovery_failed", intent.OpId);
                            LastError = "constraint_rule_set_recovery_failed";
                            return;
                        }
                    }
                }
                catch { committed = false; }
            }
            if (committed)
            {
                TryDeleteFile(IntentFile);
                return;
            }
            if (!RollbackIntentFiles(intent))
            {
                degraded = true;
                MarkDegraded("constraint_rule_set_recovery_failed", intent.OpId);
                LastError = "constraint_rule_set_recovery_failed";
                return;
            }
            TryDeleteFile(IntentFile);
        }
        catch (Exception error)
        {
            degraded = true;
            MarkDegraded(error is ConstraintSupplyException supply && supply.Code == "constraint_rule_set_intent_corrupt" ? "constraint_rule_set_intent_corrupt" : "constraint_rule_set_recovery_failed", "");
            LastError = error is ConstraintSupplyException supplyError && supplyError.Code == "constraint_rule_set_intent_corrupt" ? "constraint_rule_set_intent_corrupt" : "constraint_rule_set_recovery_failed";
        }
    }

    private void EnsureRegularPath(string path)
    {
        if (Directory.Exists(path)) throw new ConstraintSupplyException(409, "constraint_rule_set_path_directory", "rule set path is a directory");
        var probe = path;
        while (!string.IsNullOrEmpty(probe))
        {
            if ((File.Exists(probe) || Directory.Exists(probe)) && (File.GetAttributes(probe) & FileAttributes.ReparsePoint) != 0) throw new ConstraintSupplyException(409, "constraint_rule_set_path_reparse", "rule set path or parent must not be a symlink or reparse point");
            var parent = Path.GetDirectoryName(probe);
            if (string.Equals(parent, probe, StringComparison.Ordinal)) break;
            probe = parent;
        }
    }

    private static void RestrictPermissions(string path)
    {
        DurableFs.RestrictPermissions(path);
    }

    private static void AtomicWrite(string path, byte[] bytes)
    {
        var temp = path + ".tmp-" + Guid.NewGuid().ToString("N");
        try
        {
            var dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            RestrictPermissions(temp);
            File.Move(temp, path, overwrite: true);
            DurableFs.FlushDirectory(dir);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            throw new ConstraintSupplyException(500, "constraint_rule_set_io_error", "constraint rule set persistence failed: " + error.GetType().Name);
        }
        finally
        {
            try { if (File.Exists(temp)) File.Delete(temp); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }

    private void PersistDocument(byte[] bytes)
    {
        var path = options.RuleSetFile!;
        EnsureRegularPath(path);
        AtomicWrite(path, bytes);
    }

    private List<ConstraintRuleSetSnapshot> SelectHistory(ConstraintRuleSetSnapshot snapshot, out byte[]? stateBytes)
    {
        var maxRevisions = Math.Max(1, options.MaxHistoryRevisions);
        var candidates = history.Values.Where(item => item.Revision != snapshot.Revision).OrderByDescending(item => item.PublishSeq).Take(maxRevisions - 1).ToList();
        candidates.Insert(0, snapshot);
        if (StateFile is null) { stateBytes = null; return candidates; }
        while (true)
        {
            var entries = candidates.Select(item => new { revision = item.Revision, sourceHash = item.SourceHash, contentHash = item.ContentHash, documentJson = item.DocumentJson, publishSeq = item.PublishSeq, publishedAtMs = item.PublishedAtMs }).ToList();
            stateBytes = JsonSerializer.SerializeToUtf8Bytes(new { publishSeq = snapshot.PublishSeq, activeRevision = snapshot.Revision, history = entries });
            if (stateBytes.Length <= options.MaxStateBytes) return candidates;
            if (candidates.Count <= 1) throw new ConstraintSupplyException(422, "constraint_rule_set_state_too_large", "constraint rule set state exceeds size limit");
            candidates.RemoveAt(candidates.Count - 1);
        }
    }

    private sealed record AuditPreparation(string Entry, byte[] NewBytes, byte[]? OldBytes);

    private AuditPreparation PrepareAudit(string actor, string action, string revision, string contentHash = "")
    {
        var time = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var entry = time.ToString(CultureInfo.InvariantCulture) + "|" + actor + "|" + action + "|" + revision + "|" + contentHash;
        if (AuditFile is null)
        {
            return new AuditPreparation(entry, Array.Empty<byte>(), null);
        }
        byte[]? previousBytes = null;
        try
        {
            EnsureRegularPath(AuditFile);
            var line = JsonSerializer.Serialize(new { atMs = time, actor, action, revision, contentHash }) + "\n";
            var existing = new List<string>();
            if (File.Exists(AuditFile))
            {
                if (new FileInfo(AuditFile).Length > options.MaxAuditBytes) throw new ConstraintSupplyException(422, "constraint_rule_set_audit_too_large", "audit log exceeds size limit");
                previousBytes = File.ReadAllBytes(AuditFile);
                existing.AddRange(Encoding.UTF8.GetString(previousBytes).Split('\n', StringSplitOptions.RemoveEmptyEntries));
            }
            existing.Add(line.TrimEnd('\n'));
            while (existing.Count > 256) existing.RemoveAt(0);
            byte[] bytes;
            while (true)
            {
                bytes = Encoding.UTF8.GetBytes(string.Join("\n", existing) + "\n");
                if (bytes.Length <= options.MaxAuditBytes) break;
                if (existing.Count <= 1) throw new ConstraintSupplyException(413, "constraint_rule_set_audit_too_large", "audit entry exceeds audit size limit");
                existing.RemoveAt(0);
            }
            return new AuditPreparation(entry, bytes, previousBytes);
        }
        catch (Exception error) when (error is ConstraintSupplyException or IOException or UnauthorizedAccessException)
        {
            LastError = "constraint_rule_set_audit_failed";
            throw new ConstraintSupplyException(500, "constraint_rule_set_audit_failed", "constraint rule set audit persistence failed: " + (error is ConstraintSupplyException supply ? supply.Code : error.GetType().Name));
        }
    }

    private void AppendAudit(string actor, string action, string revision, string contentHash = "")
    {
        var prepared = PrepareAudit(actor, action, revision, contentHash);
        if (AuditFile is not null)
        {
            try
            {
                EnsureRegularPath(AuditFile);
                AtomicWrite(AuditFile, prepared.NewBytes);
            }
            catch (Exception error) when (error is ConstraintSupplyException or IOException or UnauthorizedAccessException)
            {
                LastError = "constraint_rule_set_audit_failed";
                throw new ConstraintSupplyException(500, "constraint_rule_set_audit_failed", "constraint rule set audit persistence failed: " + (error is ConstraintSupplyException supply ? supply.Code : error.GetType().Name));
            }
        }
        AddAuditMemory(prepared.Entry);
    }

    private void AddAuditMemory(string entry)
    {
        auditLog.Add(entry);
        if (auditLog.Count > 256) auditLog.RemoveAt(0);
    }

    private void LoadAudit()
    {
        if (AuditFile is null) return;
        if (Directory.Exists(AuditFile)) { LastError = "constraint_rule_set_audit_invalid"; return; }
        if (!File.Exists(AuditFile)) return;
        try
        {
            EnsureRegularPath(AuditFile);
            if (new FileInfo(AuditFile).Length > options.MaxAuditBytes) { LastError = "constraint_rule_set_audit_too_large"; return; }
            foreach (var line in File.ReadLines(AuditFile).TakeLast(256))
            {
                using var doc = JsonDocument.Parse(line);
                var root = doc.RootElement;
                auditLog.Add(root.GetProperty("atMs").GetInt64().ToString(CultureInfo.InvariantCulture) + "|" + root.GetProperty("actor").GetString() + "|" + root.GetProperty("action").GetString() + "|" + root.GetProperty("revision").GetString() + "|" + (root.GetProperty("contentHash").GetString() ?? ""));
            }
        }
        catch (Exception error) { LastError = error is ConstraintSupplyException supply ? supply.Code : "constraint_rule_set_audit_invalid"; }
    }

    public void EnsureFreshFromFile()
    {
        if (string.IsNullOrWhiteSpace(options.RuleSetFile)) return;
        lock (gate)
        {
            if (writerLease is not { IsHeld: true }) return;
            if (degraded) { LastError = "constraint_rule_set_degraded"; return; }
            if (!File.Exists(options.RuleSetFile)) { LastError = "constraint_rule_set_unavailable"; return; }
            try
            {
                EnsureRegularPath(options.RuleSetFile);
                if (InactiveFile is not null && File.Exists(InactiveFile))
                {
                    active = null;
                    fileHash = null;
                    LastError = "constraint_rule_set_invalidated";
                    return;
                }
                if (new FileInfo(options.RuleSetFile).Length > options.MaxDocumentBytes) throw new ConstraintSupplyException(413, "constraint_rule_set_too_large", "rule set document exceeds size limit");
                var bytes = File.ReadAllBytes(options.RuleSetFile);
                var hash = ContentHash(bytes);
                if (active is not null && hash == fileHash) { LastError = null; return; }
                PublishCore(Encoding.UTF8.GetString(bytes), persist: false, "reload");
            }
            catch (Exception error)
            {
                LastError = error is ConstraintSupplyException supply ? supply.Code : "constraint_rule_set_reload_failed";
            }
        }
    }

    public ConstraintRuleSetSnapshot RollbackTo(string targetRevision, string actor = "admin")
    {
        lock (gate)
        {
            EnsureWriter();
            if (degraded) throw new ConstraintSupplyException(503, "constraint_rule_set_degraded", "constraint rule set store is degraded; recovery required");
            if (string.IsNullOrWhiteSpace(targetRevision) || !history.TryGetValue(targetRevision, out var target)) throw new ConstraintSupplyException(404, "constraint_rule_set_unknown_revision", "target revision is not cached");
            var snapshot = target with { PublishSeq = publishSeq + 1, PublishedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
            var committed = CommitSnapshot(snapshot, Encoding.UTF8.GetBytes(target.DocumentJson), !string.IsNullOrWhiteSpace(options.RuleSetFile), actor, "rollback");
            if (InactiveFile is not null && File.Exists(InactiveFile)) { File.Delete(InactiveFile); DurableFs.FlushDirectory(Path.GetDirectoryName(InactiveFile)); }
            return committed;
        }
    }

    public void Invalidate(string actor = "admin")
    {
        lock (gate)
        {
            EnsureWriter();
            if (degraded) throw new ConstraintSupplyException(503, "constraint_rule_set_degraded", "constraint rule set store is degraded; recovery required");
            var previous = active;
            var prepared = PrepareAudit(actor, "invalidate", previous?.Revision ?? "", previous?.ContentHash ?? "");
            if (AuditFile is not null && prepared.NewBytes.Length > 0)
            {
                try { AtomicWrite(AuditFile, prepared.NewBytes); }
                catch (Exception error) when (error is ConstraintSupplyException or IOException or UnauthorizedAccessException)
                {
                    RestoreAuditAfterFailure(AuditFile, prepared.OldBytes);
                    LastError = "constraint_rule_set_audit_failed";
                    throw new ConstraintSupplyException(500, "constraint_rule_set_audit_failed", "constraint rule set audit persistence failed: " + (error is ConstraintSupplyException supply ? supply.Code : error.GetType().Name));
                }
            }
            if (InactiveFile is not null)
            {
                try { AtomicWrite(InactiveFile, Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { active = false, revision = previous?.Revision ?? "", atMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }))); }
                catch (Exception error) when (error is ConstraintSupplyException or IOException or UnauthorizedAccessException)
                {
                    try { if (File.Exists(InactiveFile)) File.Delete(InactiveFile); DurableFs.FlushDirectory(Path.GetDirectoryName(InactiveFile)); } catch { }
                    if (AuditFile is not null && prepared.NewBytes.Length > 0) RestoreAuditAfterFailure(AuditFile, prepared.OldBytes);
                    LastError = "constraint_rule_set_invalidate_failed";
                    throw new ConstraintSupplyException(500, "constraint_rule_set_persist_failed", "constraint invalidate tombstone persistence failed");
                }
            }
            AddAuditMemory(prepared.Entry);
            active = null;
            fileHash = null;
            LastError = "constraint_rule_set_invalidated";
        }
    }

    private static void RestoreAuditAfterFailure(string auditFile, byte[]? oldBytes)
    {
        try
        {
            if (oldBytes is null) { if (File.Exists(auditFile)) File.Delete(auditFile); }
            else AtomicWrite(auditFile, oldBytes);
        }
        catch { }
    }

    public ConstraintRuleSetSnapshot? TryGetActive()
    {
        lock (gate) return active;
    }

    public IReadOnlyCollection<string> CachedRevisions { get { lock (gate) return history.Keys.ToList(); } }
    public long PublishSeq { get { lock (gate) return publishSeq; } }
}

public sealed class ConstraintSupplyService
{
    private readonly ConstraintRuleSetStore store;
    private readonly SessionBindingRegistry bindings;
    private readonly ConstraintSupplyOptions options;
    private readonly Func<string, CancellationToken, Task<AuthoritySnapshot?>> loadAuthority;
    private readonly Func<string, CancellationToken, Task<IReadOnlyDictionary<string, string>?>>? loadTeamConfig;

    public ConstraintSupplyService(ConstraintRuleSetStore store, SessionBindingRegistry bindings, ConstraintSupplyOptions options, Func<string, CancellationToken, Task<AuthoritySnapshot?>> loadAuthority,
        Func<string, CancellationToken, Task<IReadOnlyDictionary<string, string>?>>? loadTeamConfig = null)
    {
        this.store = store;
        this.bindings = bindings;
        this.options = options;
        this.loadAuthority = loadAuthority;
        this.loadTeamConfig = loadTeamConfig;
    }

    public async Task<(object Body, string ETag)> BuildForSessionAsync(string sessionId, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || !bindings.TryGet(sessionId, out var registered)) throw new ConstraintSupplyException(404, "unknown_session", "session binding not registered");
        var teamId = registered.Binding.TeamId;
        AuthoritySnapshot? snapshot;
        try { snapshot = await loadAuthority(teamId, ct); }
        catch { snapshot = null; }
        if (snapshot is null) throw new ConstraintSupplyException(503, "authority_unavailable", "authority snapshot unavailable");
        if (!string.Equals(snapshot.TeamId, teamId, StringComparison.OrdinalIgnoreCase) || !AuthoritySnapshotValidator.IsInitialized(snapshot) || !AuthoritySnapshotValidator.CanAuthorize(snapshot)) throw new ConstraintSupplyException(503, "authority_stale", "authority snapshot is not authorizable");
        if (snapshot.AuthoritySeq <= 0 || snapshot.LeaderEpoch < 0 || !snapshot.LeaderModeValid || snapshot.LeaderMode is not ("normal" or "commander" or "hero")) throw new ConstraintSupplyException(503, "authority_stale", "authority snapshot fields invalid");
        store.EnsureFreshFromFile();
        var active = store.TryGetActive();
        if (active is null) throw new ConstraintSupplyException(503, "constraint_rule_set_unavailable", store.LastError ?? "constraint rule set unavailable");
        using var doc = JsonDocument.Parse(active.DocumentJson);
        var ports = options.Ports.Select(ParsePort).Distinct().ToList();
        IReadOnlyDictionary<string, string>? teamConfig = null;
        if (loadTeamConfig is not null)
        {
            try { teamConfig = await loadTeamConfig(teamId, ct).ConfigureAwait(false); }
            catch { teamConfig = null; }
        }
        var overrides = BuildRuleOverrides(teamConfig, doc.RootElement);
        var promptOverrides = BuildPromptOverrides(teamConfig, doc.RootElement);
        var body = new Dictionary<string, object?>
        {
            ["sessionId"] = sessionId, ["teamId"] = teamId, ["role"] = registered.Binding.Role, ["memberId"] = registered.Binding.MemberId,
            ["initialized"] = true, ["authorizable"] = true, ["code"] = "authorizable", ["flags"] = Array.Empty<string>(),
            ["authoritySeq"] = snapshot.AuthoritySeq, ["leaderEpoch"] = snapshot.LeaderEpoch, ["leaderMode"] = snapshot.LeaderMode, ["leaderModeValid"] = snapshot.LeaderModeValid,
            ["toolPolicyRevision"] = snapshot.ToolPolicyRevision,
            ["policyRevision"] = snapshot.PolicyRevision.ToString(CultureInfo.InvariantCulture),
            ["configRevision"] = snapshot.ConfigRevision,
            ["ruleSetRevision"] = active.Revision,
            ["ruleSetSourceHash"] = active.SourceHash,
            ["authorityRuleSetRevisionNumber"] = snapshot.RuleSetRevision,
            ["constraintCapabilities"] = new { ports },
            ["ruleSetDocument"] = doc.RootElement.Clone(),
        };
        if (overrides.Count > 0)
        {
            body["ruleConfig"] = new Dictionary<string, object?>
            {
                ["protocolVersion"] = "1.0", ["teamId"] = teamId, ["configRevision"] = snapshot.ConfigRevision,
                ["ruleSetRevision"] = active.Revision, ["overrides"] = overrides,
            };
        }
        if (promptOverrides.Count > 0) body["promptOverrides"] = promptOverrides;
        return (body, active.ETag);
    }

    private static List<Dictionary<string, object?>> BuildRuleOverrides(IReadOnlyDictionary<string, string>? teamConfig, JsonElement document)
    {
        var entries = new SortedDictionary<string, Dictionary<string, object?>>(StringComparer.Ordinal);
        Dictionary<string, object?> Entry(string ruleId)
        {
            if (!entries.TryGetValue(ruleId, out var entry))
            {
                entry = new Dictionary<string, object?> { ["ruleId"] = ruleId };
                entries[ruleId] = entry;
            }
            return entry;
        }
        var wanted = TeamSettingsPolicy.ResolveConstraintRuleOverrides(teamConfig);
        var defaults = new Dictionary<string, bool>(StringComparer.Ordinal);
        if (document.TryGetProperty("rules", out var rules) && rules.ValueKind == JsonValueKind.Array)
        {
            foreach (var rule in rules.EnumerateArray())
            {
                if (rule.ValueKind != JsonValueKind.Object || !rule.TryGetProperty("ruleId", out var idElement) || idElement.ValueKind != JsonValueKind.String) continue;
                var id = idElement.GetString();
                if (string.IsNullOrEmpty(id)) continue;
                var enabledByDefault = !(rule.TryGetProperty("enabled", out var enabledElement) && enabledElement.ValueKind == JsonValueKind.False);
                defaults[id] = enabledByDefault;
                if (teamConfig is not null && rule.TryGetProperty("params", out var paramsElement) && paramsElement.ValueKind == JsonValueKind.Object)
                {
                    var paramOverride = BuildParamOverride(teamConfig, id, paramsElement);
                    if (paramOverride is not null) Entry(id)["params"] = paramOverride;
                }
            }
        }
        foreach (var pair in wanted.OrderBy(item => item.Key, StringComparer.Ordinal))
        {
            if (!defaults.TryGetValue(pair.Key, out var enabledByDefault) || enabledByDefault == pair.Value) continue;
            Entry(pair.Key)["enabled"] = pair.Value;
        }
        return entries.Values.ToList();
    }

    private static Dictionary<string, object?>? BuildParamOverride(IReadOnlyDictionary<string, string>? teamConfig, string ruleId, JsonElement defaultParams)
    {
        if (teamConfig is null || ruleId is not ("moss.context.prune.by-role" or "moss.context.compact.by-role")) return null;
        var changed = false;
        var roles = new[] { "leader", "developer", "analyst", "reviewer" };
        var keepTurns = new Dictionary<string, object?>(StringComparer.Ordinal);
        var thresholds = new Dictionary<string, object?>(StringComparer.Ordinal);
        var keepPrefix = ruleId == "moss.context.prune.by-role" ? "context.prune.keepTurns" : "context.compact.keepTurns";
        var thresholdPrefix = "context.compact.thresholdTokens";
        foreach (var role in roles)
        {
            var keepDefault = ReadDefaultInt(defaultParams, "keepTurnsByRole", role);
            var keepValue = ReadConfigInt(teamConfig, $"{keepPrefix}.{role}", keepDefault, 1, 200);
            if (keepValue != keepDefault) changed = true;
            keepTurns[role] = keepValue;
            if (ruleId == "moss.context.compact.by-role")
            {
                var thresholdDefault = ReadDefaultInt(defaultParams, "thresholdTokensByRole", role);
                var thresholdValue = ReadConfigInt(teamConfig, $"{thresholdPrefix}.{role}", thresholdDefault, 0, 100_000_000);
                if (thresholdValue != thresholdDefault) changed = true;
                thresholds[role] = thresholdValue;
            }
        }
        if (ruleId == "moss.context.prune.by-role")
        {
            var minDefault = ReadDefaultInt(defaultParams, "minToolResultCount", null);
            var minValue = ReadConfigInt(teamConfig, "context.prune.minToolResultCount", minDefault, 1, 100);
            if (minValue != minDefault) changed = true;
            if (!changed) return null;
            return new Dictionary<string, object?> { ["keepTurnsByRole"] = keepTurns, ["minToolResultCount"] = minValue };
        }
        if (!changed) return null;
        return new Dictionary<string, object?> { ["keepTurnsByRole"] = keepTurns, ["thresholdTokensByRole"] = thresholds };
    }

    private static int ReadDefaultInt(JsonElement paramsElement, string name, string? subKey)
    {
        if (!paramsElement.TryGetProperty(name, out var value)) return 0;
        if (subKey is null) return value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number) ? number : 0;
        if (value.ValueKind != JsonValueKind.Object || !value.TryGetProperty(subKey, out var nested)) return 0;
        return nested.ValueKind == JsonValueKind.Number && nested.TryGetInt32(out var nestedNumber) ? nestedNumber : 0;
    }

    private static int ReadConfigInt(IReadOnlyDictionary<string, string> values, string key, int fallback, int min, int max)
    {
        if (!values.TryGetValue(key, out var raw) || string.IsNullOrWhiteSpace(raw)) return fallback;
        return int.TryParse(raw.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var parsed) && parsed >= min && parsed <= max ? parsed : fallback;
    }

    private static Dictionary<string, string> BuildPromptOverrides(IReadOnlyDictionary<string, string>? teamConfig, JsonElement document)
    {
        var wanted = TeamSettingsPolicy.ResolveConstraintPromptOverrides(teamConfig);
        if (wanted.Count == 0) return new Dictionary<string, string>(StringComparer.Ordinal);
        var templates = new Dictionary<string, string>(StringComparer.Ordinal);
        if (document.TryGetProperty("rules", out var rules) && rules.ValueKind == JsonValueKind.Array)
        {
            foreach (var rule in rules.EnumerateArray())
            {
                if (rule.ValueKind != JsonValueKind.Object) continue;
                if (!rule.TryGetProperty("ruleId", out var idElement) || idElement.ValueKind != JsonValueKind.String) continue;
                var ruleId = idElement.GetString();
                if (string.IsNullOrEmpty(ruleId)) continue;
                if (!rule.TryGetProperty("templateId", out var templateElement) || templateElement.ValueKind != JsonValueKind.String) continue;
                var templateId = templateElement.GetString();
                if (string.IsNullOrEmpty(templateId)) continue;
                var customizable = false;
                if (rule.TryGetProperty("actions", out var actions) && actions.ValueKind == JsonValueKind.Array)
                {
                    foreach (var action in actions.EnumerateArray())
                    {
                        if (action.ValueKind != JsonValueKind.Object) continue;
                        if (!action.TryGetProperty("type", out var typeElement) || typeElement.ValueKind != JsonValueKind.String) continue;
                        var actionType = typeElement.GetString();
                        if (actionType is "moss.prompt.inject" or "moss.notify.send") { customizable = true; break; }
                    }
                }
                if (!customizable) continue;
                templates[ruleId!] = templateId!;
            }
        }
        var byTemplate = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var pair in wanted.OrderBy(item => item.Key, StringComparer.Ordinal))
        {
            if (!templates.TryGetValue(pair.Key, out var templateId)) continue;
            if (!TeamSettingsPolicy.TryNormalizeConstraintPrompt(pair.Value, out var normalized) || normalized is null) continue;
            byTemplate[templateId] = normalized;
        }
        return byTemplate.OrderBy(item => item.Key, StringComparer.Ordinal).ToDictionary(item => item.Key, item => item.Value, StringComparer.Ordinal);
    }

    public sealed record ConstraintCapabilityPort(string type, int version);

    private static object ParsePort(string raw)
    {
        var parts = raw.Split('@', 2);
        if (parts.Length != 2 || !int.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out var version) || version < 1) throw new ConstraintSupplyException(500, "constraint_capability_invalid", "invalid configured constraint capability port");
        return new ConstraintCapabilityPort(parts[0], version);
    }
}

public static class ConstraintSupplyHttp
{
    private static bool IsLoopback(HttpContext ctx) => ctx.Connection.RemoteIpAddress is null || IPAddress.IsLoopback(ctx.Connection.RemoteIpAddress);

    private static bool TokenEquals(string? expected, string? actual) => !string.IsNullOrEmpty(expected) && !string.IsNullOrEmpty(actual) && TokenUtil.FixedEquals(expected, actual);

    private static string? Bearer(HttpContext ctx)
    {
        var header = ctx.Request.Headers.Authorization.ToString();
        return header.StartsWith("Bearer ", StringComparison.Ordinal) ? header["Bearer ".Length..].Trim() : null;
    }

    private static bool IsAdmin(HttpContext ctx, HooksOptions options)
    {
        var token = Bearer(ctx);
        return TokenEquals(options.AdminToken, token) || TokenEquals(options.AdapterToken, token);
    }

    private static string ActorOf(HttpContext ctx, HooksOptions options)
    {
        var token = Bearer(ctx);
        if (TokenEquals(options.AdminToken, token)) return "admin";
        if (TokenEquals(options.AdapterToken, token)) return "adapter";
        if (TokenEquals(options.PanelToken, token)) return "panel";
        var sessions = ctx.RequestServices.GetRequiredService<SessionTokenRegistry>();
        return sessions.TryResolve(token, out var boundSession) ? "session:" + boundSession : "unknown";
    }

    private static bool IsSupplyAuthorized(HttpContext ctx, HooksOptions options, string sessionId)
    {
        var token = Bearer(ctx);
        if (TokenEquals(options.AdapterToken, token) || TokenEquals(options.AdminToken, token) || TokenEquals(options.PanelToken, token)) return true;
        var sessions = ctx.RequestServices.GetRequiredService<SessionTokenRegistry>();
        return sessions.TryResolve(token, out var boundSession) && string.Equals(boundSession, sessionId, StringComparison.Ordinal);
    }

    public static IServiceCollection AddDshMossTeamConstraintSupply(this IServiceCollection services, IConfiguration? configuration = null,
        Func<IServiceProvider, Func<string, CancellationToken, Task<IReadOnlyDictionary<string, string>?>>>? teamConfigLoader = null)
    {
        services.AddSingleton(ConstraintSupplyOptions.FromConfiguration(configuration));
        services.AddSingleton<ConstraintIdempotency>();
        services.AddSingleton(sp => new ConstraintRuleSetStore(sp.GetRequiredService<ConstraintSupplyOptions>()));
        services.AddSingleton(sp => new ConstraintSupplyService(
            sp.GetRequiredService<ConstraintRuleSetStore>(), sp.GetRequiredService<SessionBindingRegistry>(), sp.GetRequiredService<ConstraintSupplyOptions>(),
            async (teamId, ct) => await sp.GetRequiredService<AuthoritySnapshotCache>().RefreshAsync(teamId, ct),
            teamConfigLoader?.Invoke(sp)));
        return services;
    }

    public static IEndpointRouteBuilder MapDshMossTeamConstraintSupply(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/v1/session/{sessionId}/constraint-supply", (Func<HttpContext, Task<IResult>>)HandleSupply);
        endpoints.MapPost("/v1/constraint/rule-set/publish", (Func<HttpContext, Task<IResult>>)HandlePublish);
        endpoints.MapPost("/v1/constraint/rule-set/rollback", (Func<HttpContext, Task<IResult>>)HandleRollback);
        endpoints.MapPost("/v1/constraint/rule-set/invalidate", (Func<HttpContext, Task<IResult>>)HandleInvalidate);
        endpoints.MapGet("/v1/constraint/rule-set/status", (Func<HttpContext, Task<IResult>>)HandleStatus);
        return endpoints;
    }

    private static async Task<IResult> Guard(HttpContext ctx, Func<Task<IResult>> action)
    {
        if (!IsLoopback(ctx)) return Results.Json(new { error = new { code = "loopback_required", message = "loopback required" } }, statusCode: 403);
        try { return await action(); }
        catch (ConstraintSupplyException error)
        {
            return Results.Json(new { ok = false, error = new { code = error.Code, message = error.Message, retryable = error.Status >= 500 } }, statusCode: error.Status);
        }
        catch (IOException)
        {
            return Results.Json(new { ok = false, error = new { code = "constraint_rule_set_io_error", message = "constraint supply I/O failure", retryable = true } }, statusCode: 500);
        }
    }

    private static Task<IResult> HandleSupply(HttpContext ctx) => Guard(ctx, async () =>
    {
        var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
        var sessionId = ctx.Request.RouteValues["sessionId"]?.ToString() ?? "";
        if (!IsSupplyAuthorized(ctx, options, sessionId)) return Results.Json(new { ok = false, error = new { code = "unauthorized", message = "invalid token" } }, statusCode: 401);
        var service = ctx.RequestServices.GetRequiredService<ConstraintSupplyService>();
        var (body, etag) = await service.BuildForSessionAsync(sessionId, ctx.RequestAborted);
        ctx.Response.Headers.ETag = etag;
        ctx.Response.Headers.CacheControl = "no-store";
        return Results.Json(body, statusCode: 200);
    });

    private static async Task<string?> ReadLimitedBody(HttpContext ctx, int maxBytes)
    {
        if (ctx.Request.ContentLength is long length && length > maxBytes) throw new ConstraintSupplyException(413, "constraint_rule_set_too_large", "request body exceeds size limit");
        using var reader = new StreamReader(ctx.Request.Body, Encoding.UTF8);
        var buffer = new char[maxBytes + 1];
        var total = 0;
        while (true)
        {
            var read = await reader.ReadAsync(buffer.AsMemory(total, buffer.Length - total), ctx.RequestAborted);
            if (read == 0) break;
            total += read;
            if (total > maxBytes) throw new ConstraintSupplyException(413, "constraint_rule_set_too_large", "request body exceeds size limit");
        }
        return new string(buffer, 0, total);
    }

    private static Task<IResult> HandlePublish(HttpContext ctx) => Guard(ctx, async () =>
    {
        var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
        if (!IsAdmin(ctx, options)) return Results.Json(new { ok = false, error = new { code = "forbidden", message = "admin token required" } }, statusCode: 403);
        var supply = ctx.RequestServices.GetRequiredService<ConstraintSupplyOptions>();
        var text = await ReadLimitedBody(ctx, supply.MaxDocumentBytes);
        var store = ctx.RequestServices.GetRequiredService<ConstraintRuleSetStore>();
        var actor = ActorOf(ctx, options);
        return ctx.RequestServices.GetRequiredService<ConstraintIdempotency>().Execute(ctx, store, "publish", text ?? "", () =>
        {
            var snapshot = store.Publish(text ?? "", actor);
            return (200, (object)new { ok = true, revision = snapshot.Revision, sourceHash = snapshot.SourceHash, contentHash = snapshot.ContentHash, publishSeq = snapshot.PublishSeq, etag = snapshot.ETag });
        });
    });

    private static Task<IResult> HandleRollback(HttpContext ctx) => Guard(ctx, async () =>
    {
        var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
        if (!IsAdmin(ctx, options)) return Results.Json(new { ok = false, error = new { code = "forbidden", message = "admin token required" } }, statusCode: 403);
        var text = await ReadLimitedBody(ctx, 4096);
        JsonDocument doc;
        try { doc = JsonDocument.Parse(text ?? ""); } catch (JsonException) { throw new ConstraintSupplyException(400, "invalid_request", "invalid JSON body"); }
        using (doc)
        {
            if (doc.RootElement.ValueKind != JsonValueKind.Object || !doc.RootElement.TryGetProperty("targetRevision", out var target) || target.ValueKind != JsonValueKind.String) throw new ConstraintSupplyException(400, "invalid_request", "targetRevision required");
            var store = ctx.RequestServices.GetRequiredService<ConstraintRuleSetStore>();
            var idempotency = ctx.RequestServices.GetRequiredService<ConstraintIdempotency>();
            var actor = ActorOf(ctx, options);
            var targetRevision = target.GetString() ?? "";
            return idempotency.Execute(ctx, store, "rollback", text ?? "", () =>
            {
                var snapshot = store.RollbackTo(targetRevision, actor);
                return (200, (object)new { ok = true, revision = snapshot.Revision, publishSeq = snapshot.PublishSeq, contentHash = snapshot.ContentHash });
            });
        }
    });

    private static Task<IResult> HandleInvalidate(HttpContext ctx) => Guard(ctx, async () =>
    {
        var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
        if (!IsAdmin(ctx, options)) return Results.Json(new { ok = false, error = new { code = "forbidden", message = "admin token required" } }, statusCode: 403);
        var store = ctx.RequestServices.GetRequiredService<ConstraintRuleSetStore>();
        var idempotency = ctx.RequestServices.GetRequiredService<ConstraintIdempotency>();
        var actor = ActorOf(ctx, options);
        await Task.CompletedTask;
        return idempotency.Execute(ctx, store, "invalidate", "", () =>
        {
            store.Invalidate(actor);
            return (200, (object)new { ok = true, active = false });
        });
    });

    private static Task<IResult> HandleStatus(HttpContext ctx) => Guard(ctx, async () =>
    {
        var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
        if (!IsAdmin(ctx, options)) return Results.Json(new { ok = false, error = new { code = "forbidden", message = "admin token required" } }, statusCode: 403);
        var store = ctx.RequestServices.GetRequiredService<ConstraintRuleSetStore>();
        var active = store.TryGetActive();
        var basePath = store.RuleSetFilePath;
        var intentPresent = !string.IsNullOrWhiteSpace(basePath) && File.Exists(basePath + ".intent.json");
        var degradedMarker = !string.IsNullOrWhiteSpace(basePath) && File.Exists(basePath + ".degraded.json");
        string? degradedCode = null;
        if (degradedMarker)
        {
            try
            {
                using var document = JsonDocument.Parse(File.ReadAllText(basePath + ".degraded.json"));
                degradedCode = document.RootElement.TryGetProperty("code", out var code) ? code.GetString() : null;
            }
            catch (Exception) { degradedCode = null; }
        }
        await Task.CompletedTask;
        return Results.Json(new
        {
            ok = true, active = active is not null, activeRevision = active?.Revision, activeSourceHash = active?.SourceHash,
            activeContentHash = active?.ContentHash, publishSeq = active?.PublishSeq, lastError = store.LastError,
            degraded = store.IsDegraded || degradedMarker, degradedCode, degradedMarker, intentPresent,
            auditCount = store.AuditLog.Count, ruleSetFileConfigured = !string.IsNullOrWhiteSpace(basePath),
        }, statusCode: 200);
    });
}
