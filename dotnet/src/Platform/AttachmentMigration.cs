using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Orleans.Serialization;

namespace DshMossTeam.Platform;

public static class AttachmentMaintenanceTestHooks
{
    public static Func<string, string, Task>? AfterMigrationPublishBeforeApply { get; set; }
    public static void Reset() { AfterMigrationPublishBeforeApply = null; }
}

internal static class AttachmentMigrationCoordinator
{
    private static readonly object Gate = new();
    private static readonly HashSet<string> Claimed = new(StringComparer.Ordinal);

    private static string Key(string teamId, string attachmentId) => teamId + "/" + attachmentId;

    public static bool TryClaim(string teamId, string attachmentId)
    {
        lock (Gate) return Claimed.Add(Key(teamId, attachmentId));
    }

    public static void Release(string teamId, string attachmentId)
    {
        lock (Gate) Claimed.Remove(Key(teamId, attachmentId));
    }

    public static bool IsClaimed(string teamId, string attachmentId)
    {
        lock (Gate) return Claimed.Contains(Key(teamId, attachmentId));
    }
}

public sealed class AttachmentMigrationOptions
{
    public int PageSize { get; set; } = 100;
    public int DelayBetweenPagesMs { get; set; } = 5;
    public int MaxItems { get; set; } = int.MaxValue;
    public string RunId { get; set; } = "";
    public long NowMs { get; set; }
}

public sealed class AttachmentMigrationItem
{
    public string AttachmentId { get; set; } = "";
    public string TaskId { get; set; } = "";
    public string L1Id { get; set; } = "";
    public int Version { get; set; }
    public long Size { get; set; }
    public string Sha256 { get; set; } = "";
    public string OriginalName { get; set; } = "";
    public string SanitizedName { get; set; } = "";
    public string FileName { get; set; } = "";
    public string ContentRootRelative { get; set; } = "";
    public string TargetRelativePath { get; set; } = "";
    public string LegacyBlobRef { get; set; } = "";
    public string LegacyRelativePath { get; set; } = "";
    public string Status { get; set; } = "";
    public string Detail { get; set; } = "";
    public List<string> Reasons { get; set; } = new();
    public List<string> Flags { get; set; } = new();
}

public sealed class AttachmentMigrationManifest
{
    public string TeamId { get; set; } = "";
    public string RunId { get; set; } = "";
    public bool DryRun { get; set; } = true;
    public long GeneratedAtMs { get; set; }
    public List<AttachmentMigrationItem> Items { get; set; } = new();
}

public sealed class AttachmentMigrationItemOutcome
{
    public string AttachmentId { get; set; } = "";
    public int Version { get; set; }
    public string Outcome { get; set; } = "";
    public string Detail { get; set; } = "";
    public List<string> Reasons { get; set; } = new();
    public string TargetRelativePath { get; set; } = "";
    public string LegacyRelativePath { get; set; } = "";
    public string EvidenceRelativePath { get; set; } = "";
    public long GraceUntilMs { get; set; }
    public long QuarantineUntilMs { get; set; }
}

public sealed class AttachmentMigrationRunResult
{
    public string TeamId { get; set; } = "";
    public string RunId { get; set; } = "";
    public bool DryRun { get; set; }
    public long GeneratedAtMs { get; set; }
    public string JournalRelativePath { get; set; } = "";
    public List<AttachmentMigrationItem> Items { get; set; } = new();
    public List<AttachmentMigrationItemOutcome> Outcomes { get; set; } = new();
    public List<string> Warnings { get; set; } = new();
}

public sealed class AttachmentMigrationJournalRecord
{
    public string RunId { get; set; } = "";
    public string TeamId { get; set; } = "";
    public string AttachmentId { get; set; } = "";
    public string ItemKey { get; set; } = "";
    public int Version { get; set; }
    public string Outcome { get; set; } = "";
    public string TargetRelativePath { get; set; } = "";
    public string Detail { get; set; } = "";
    public long AtMs { get; set; }
    public List<string> Reasons { get; set; } = new();
}

public sealed class AttachmentMigrationJournal
{
    private readonly FileAttachmentBlobStore store;
    public AttachmentMigrationJournal(FileAttachmentBlobStore store) { this.store = store; }

    public string PathFor(string teamId) => Path.Combine(store.GetContentRoot(teamId, null), "_migration", "attachments", "journal.jsonl");

    public List<AttachmentMigrationJournalRecord> Read(string teamId)
    {
        var records = new List<AttachmentMigrationJournalRecord>();
        var path = PathFor(teamId);
        if (!File.Exists(path)) return records;
        foreach (var line in File.ReadLines(path))
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            try
            {
                var record = JsonSerializer.Deserialize<AttachmentMigrationJournalRecord>(line);
                if (record is not null) records.Add(record);
            }
            catch (JsonException) { }
        }
        return records;
    }

    public void Append(AttachmentMigrationJournalRecord record)
    {
        var directory = store.EnsureMaintenanceDirectory(record.TeamId, null, "_migration/attachments");
        var path = Path.Combine(directory, "journal.jsonl");
        var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(record) + "\n");
        using var stream = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read, 4096, FileOptions.WriteThrough);
        stream.Write(bytes, 0, bytes.Length);
        stream.Flush(true);
    }
}

public sealed class AttachmentMigrationService
{
    private static readonly Regex L1Shape = new("^[a-z0-9][a-z0-9._-]{0,63}$", RegexOptions.CultureInvariant);
    private readonly TeamRegistryProvider registryProvider;
    private readonly IGrainFactory grains;
    private readonly Serializer serializer;
    private readonly FileAttachmentBlobStore store;
    private readonly TeamOpsBarrier? barrier;

    public AttachmentMigrationService(TeamRegistryProvider registryProvider, IGrainFactory grains, Serializer serializer, TeamOpsBarrier? barrier = null)
    {
        this.registryProvider = registryProvider;
        this.grains = grains;
        this.serializer = serializer;
        this.barrier = barrier;
        store = new FileAttachmentBlobStore(registryProvider);
    }

    private async Task<IDisposable?> EnterWriteGuardAsync(string teamId)
    {
        if (barrier is null) return null;
        try { return await barrier.EnterWriteAsync(teamId, TeamOpsLimits.DefaultBarrierTimeoutMs).ConfigureAwait(false); }
        catch (TeamOpsException ex) { throw AttachmentErrors.Fail(ex.Code, ex.HttpStatus, ex.Message, retryable: ex.Retryable); }
    }

    private static bool IsSha256(string? value) => value is not null && value.Length == 64 && value.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));

    private async Task<(BoardState? Board, string Error)> LoadBoardAsync(string teamId)
    {
        try
        {
            var board = await grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync().ConfigureAwait(false);
            return (board, "");
        }
        catch (Exception error) when (AttachmentErrors.Find(error) is null)
        {
            return (null, "board_unavailable:" + error.GetType().Name);
        }
    }

    private static string NewRunId() => "migrate-" + Guid.NewGuid().ToString("N")[..12];

    public async Task<AttachmentMigrationManifest> PlanAsync(string teamId, AttachmentMigrationOptions? options = null, CancellationToken ct = default)
    {
        options ??= new AttachmentMigrationOptions();
        var runId = AttachmentMaintenancePaths.ValidateRunId(string.IsNullOrWhiteSpace(options.RunId) ? NewRunId() : options.RunId);
        var nowMs = options.NowMs > 0 ? options.NowMs : DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var manifest = new AttachmentMigrationManifest { TeamId = teamId, RunId = runId, GeneratedAtMs = nowMs, DryRun = true };
        var (board, boardError) = await LoadBoardAsync(teamId).ConfigureAwait(false);
        var rows = AttachmentMaintenanceMetadata.ReadRows(registryProvider, serializer, teamId);
        foreach (var row in rows)
        {
            if (manifest.Items.Count >= options.MaxItems) break;
            if (row.State is null)
            {
                manifest.Items.Add(new AttachmentMigrationItem { AttachmentId = row.AttachmentId, Status = "quarantine_candidate", Reasons = new List<string> { AttachmentMigrationReasons.MetadataCorrupt }, Detail = row.Error });
                continue;
            }
            if (string.IsNullOrEmpty(row.State.AttachmentId)) continue;
            manifest.Items.Add(BuildItem(teamId, row.State, board, boardError));
        }
        return manifest;
    }

    private AttachmentMigrationItem BuildItem(string teamId, AttachmentState state, BoardState? board, string boardError)
    {
        var originalName = string.IsNullOrEmpty(state.OriginalName) ? (state.Name ?? "") : state.OriginalName;
        var item = new AttachmentMigrationItem
        {
            AttachmentId = state.AttachmentId, TaskId = state.TaskId ?? "", Version = state.Version, Size = state.Size, Sha256 = state.Sha256 ?? "",
            LegacyBlobRef = state.BlobRef ?? "", OriginalName = originalName, ContentRootRelative = string.IsNullOrEmpty(state.ContentRootRelative) ? store.ResolveContentRootRelative(teamId) : state.ContentRootRelative,
        };
        void Quarantine(string reason, string detail = "") { item.Status = "quarantine_candidate"; item.Reasons.Add(reason); if (!string.IsNullOrEmpty(detail)) item.Detail = detail; }
        if (!string.Equals(state.Status, "ready", StringComparison.Ordinal)) { item.Status = "skipped"; item.Reasons.Add("non_ready_" + state.Status); return item; }
        if (!string.IsNullOrEmpty(state.RelativePath))
        {
            item.Status = "skipped";
            item.Reasons.Add(state.MigratedAtMs > 0 ? "already_migrated" : "native_new_layout");
            item.TargetRelativePath = state.RelativePath;
            item.L1Id = state.L1Id ?? "";
            return item;
        }
        try { AttachmentKeys.ValidateAttachmentId(state.AttachmentId); } catch (AttachmentException) { Quarantine(AttachmentMigrationReasons.InvalidAttachmentId); return item; }
        if (string.IsNullOrEmpty(state.BlobRef) || store.LegacyPhysicalPathFor(teamId, state.BlobRef) is null) { Quarantine(AttachmentMigrationReasons.MalformedBlobRef); return item; }
        if (state.Version < 1 || state.Size < 0 || !IsSha256(state.Sha256) || string.IsNullOrEmpty(originalName)) { Quarantine(AttachmentMigrationReasons.MetadataInvalid); return item; }
        if (state.Size > store.Options.MaxUploadBytes) { Quarantine(AttachmentMigrationReasons.Oversized); return item; }
        var taskId = item.TaskId;
        string? l1 = null;
        var pinned = item.ContentRootRelative;
        if (!string.IsNullOrEmpty(taskId))
        {
            if (!string.IsNullOrEmpty(boardError)) { item.Status = "blocked"; item.Reasons.Add(AttachmentMigrationReasons.BoardUnavailable); item.Detail = boardError; return item; }
            if (board?.Nodes is null || !board.Nodes.TryGetValue(taskId, out var node) || node is null) { Quarantine(AttachmentMigrationReasons.UnknownTask); return item; }
            if (node.RemovedMarker) { Quarantine(AttachmentMigrationReasons.TaskRemoved); return item; }
            try { l1 = AttachmentL1Resolver.ResolveL1Id(board, taskId); } catch (AttachmentException error) { Quarantine(AttachmentMigrationReasons.BoardCycleOrInvalidL1, error.Message); return item; }
            if (l1 is null) { Quarantine(AttachmentMigrationReasons.UnknownTask, "no L1 resolved from Board parent chain"); return item; }
            if (!L1Shape.IsMatch(l1)) { Quarantine(AttachmentMigrationReasons.BoardCycleOrInvalidL1, "resolved L1 id has invalid shape"); return item; }
        }
        AttachmentStorageLocation location;
        try
        {
            if (l1 is not null)
            {
                location = store.ResolveLocation(teamId, state.AttachmentId, taskId, l1, state.Version, originalName, pinned);
            }
            else
            {
                var prefix = state.AttachmentId + "__v" + state.Version.ToString(CultureInfo.InvariantCulture) + "__";
                var remainingBytes = Math.Min(AttachmentNameSanitizer.MaxSanitizedUtf8Bytes, AttachmentNameSanitizer.MaxFileNameUtf8Bytes - Encoding.UTF8.GetByteCount(prefix));
                if (remainingBytes < 4) { Quarantine(AttachmentMigrationReasons.MetadataInvalid); return item; }
                var sanitized = AttachmentNameSanitizer.TruncateUtf8(AttachmentNameSanitizer.Sanitize(originalName), remainingBytes).Trim('_', '.');
                if (sanitized.Length == 0) sanitized = "file";
                var fileName = prefix + sanitized;
                var relative = "_root/attachments/team/" + fileName;
                location = new AttachmentStorageLocation { TeamId = teamId, AttachmentId = state.AttachmentId, TaskId = taskId, L1Id = null, Version = state.Version, OriginalName = originalName, SanitizedName = sanitized, FileName = fileName, ContentRootRelative = pinned, RelativePath = relative, Scope = "root" };
                _ = store.ResolvePhysicalPath(teamId, relative, pinned);
            }
        }
        catch (AttachmentException error) { Quarantine(AttachmentMigrationReasons.InvalidTaskOrL1Id, error.Message); return item; }
        item.L1Id = l1 ?? "";
        item.ContentRootRelative = location.ContentRootRelative;
        item.TargetRelativePath = location.RelativePath;
        item.SanitizedName = location.SanitizedName;
        item.FileName = location.FileName;
        item.LegacyRelativePath = ".moss-team/blobs/attachments/" + state.BlobRef[AttachmentRules.BlobRefPrefix.Length..];
        var probe = store.ProbeLegacyFile(teamId, state.BlobRef);
        switch (probe.Status)
        {
            case "missing": Quarantine(AttachmentMigrationReasons.MissingLegacyBlob); return item;
            case "reparse": Quarantine(AttachmentMigrationReasons.LegacyPathUnsafe, "reparse point in legacy path chain"); return item;
            case "invalid": Quarantine(AttachmentMigrationReasons.InvalidTaskOrL1Id, probe.Detail); return item;
            case "error": item.Status = "blocked"; item.Reasons.Add("legacy_probe_error"); item.Detail = probe.Detail; return item;
            case "ok":
                if (probe.Size != state.Size || !string.Equals(probe.Sha256, state.Sha256, StringComparison.Ordinal)) { Quarantine(AttachmentMigrationReasons.LegacyIntegrityMismatch, "legacy content differs from metadata size/sha256"); return item; }
                break;
        }
        var target = store.ProbeNewFile(teamId, location.RelativePath, location.ContentRootRelative);
        if (target.Status == "ok")
        {
            if (target.Size == state.Size && string.Equals(target.Sha256, state.Sha256, StringComparison.Ordinal)) item.Flags.Add("target_exists_same_content_reuse");
            else { Quarantine(AttachmentMigrationReasons.TargetConflict, "target path already exists with different content"); return item; }
        }
        else if (target.Status is "reparse" or "invalid") { Quarantine(AttachmentMigrationReasons.TargetConflict, "target path is a reparse point or invalid"); return item; }
        item.Status = "planned";
        return item;
    }

    public async Task<AttachmentMigrationRunResult> ExecuteAsync(string teamId, AttachmentMigrationOptions? options = null, CancellationToken ct = default)
    {
        options ??= new AttachmentMigrationOptions();
        var runId = AttachmentMaintenancePaths.ValidateRunId(string.IsNullOrWhiteSpace(options.RunId) ? NewRunId() : options.RunId);
        using var writeGuard = await EnterWriteGuardAsync(teamId).ConfigureAwait(false);
        var nowMs = options.NowMs > 0 ? options.NowMs : DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var journal = new AttachmentMigrationJournal(store);
        var result = new AttachmentMigrationRunResult { TeamId = teamId, RunId = runId, GeneratedAtMs = nowMs, DryRun = false, JournalRelativePath = store.ResolveContentRootRelative(teamId) + "/_migration/attachments/journal.jsonl" };
        var (board, boardError) = await LoadBoardAsync(teamId).ConfigureAwait(false);
        var rows = AttachmentMaintenanceMetadata.ReadRows(registryProvider, serializer, teamId);
        var states = new List<AttachmentState>();
        foreach (var row in rows)
        {
            if (row.State is null)
            {
                var outcome = new AttachmentMigrationItemOutcome { AttachmentId = row.AttachmentId, Outcome = "quarantined", Detail = "metadata_corrupt: " + row.Error, Reasons = { AttachmentMigrationReasons.MetadataCorrupt } };
                result.Outcomes.Add(outcome);
                Append(journal, result, runId, teamId, row.AttachmentId, 0, outcome.Outcome, "", outcome.Detail, nowMs, outcome.Reasons);
                continue;
            }
            if (string.IsNullOrEmpty(row.State.AttachmentId)) continue;
            states.Add(row.State);
        }
        var pageSize = Math.Max(1, options.PageSize);
        for (var index = 0; index < states.Count && result.Items.Count < options.MaxItems; index++)
        {
            if (index > 0 && index % pageSize == 0 && options.DelayBetweenPagesMs > 0) await Task.Delay(options.DelayBetweenPagesMs, ct).ConfigureAwait(false);
            ct.ThrowIfCancellationRequested();
            var state = states[index];
            var item = BuildItem(teamId, state, board, boardError);
            result.Items.Add(item);
            AttachmentMigrationItemOutcome outcome;
            if (item.Status == "skipped")
            {
                outcome = new AttachmentMigrationItemOutcome { AttachmentId = item.AttachmentId, Version = item.Version, Outcome = "skipped", Reasons = new List<string>(item.Reasons), TargetRelativePath = item.TargetRelativePath, LegacyRelativePath = item.LegacyRelativePath };
                result.Outcomes.Add(outcome);
                continue;
            }
            if (item.Status == "blocked")
            {
                outcome = new AttachmentMigrationItemOutcome { AttachmentId = item.AttachmentId, Version = item.Version, Outcome = "blocked", Reasons = new List<string>(item.Reasons), Detail = item.Detail, LegacyRelativePath = item.LegacyRelativePath };
                result.Outcomes.Add(outcome);
                continue;
            }
            if (item.Status == "quarantine_candidate")
            {
                outcome = await QuarantineMetadataAsync(teamId, state, item, item.Reasons.Count > 0 ? item.Reasons[0] : AttachmentMigrationReasons.MetadataInvalid, nowMs).ConfigureAwait(false);
                outcome.LegacyRelativePath = item.LegacyRelativePath;
                outcome.TargetRelativePath = item.TargetRelativePath;
                result.Outcomes.Add(outcome);
                Append(journal, result, runId, teamId, item.AttachmentId, item.Version, outcome.Outcome, item.TargetRelativePath, outcome.Detail, nowMs, outcome.Reasons);
                continue;
            }
            outcome = await ExecutePlannedAsync(teamId, state, item, runId, nowMs, options, journal, result, ct).ConfigureAwait(false);
            result.Outcomes.Add(outcome);
            Append(journal, result, runId, teamId, item.AttachmentId, item.Version, outcome.Outcome, outcome.TargetRelativePath, outcome.Detail, nowMs, outcome.Reasons);
        }
        return result;
    }

    private void Append(AttachmentMigrationJournal journal, AttachmentMigrationRunResult result, string runId, string teamId, string attachmentId, int version, string outcome, string target, string detail, long nowMs, List<string> reasons)
    {
        try
        {
            journal.Append(new AttachmentMigrationJournalRecord { RunId = runId, TeamId = teamId, AttachmentId = attachmentId, ItemKey = teamId + "/" + attachmentId + "/v" + version.ToString(CultureInfo.InvariantCulture), Version = version, Outcome = outcome, TargetRelativePath = target, Detail = detail, AtMs = nowMs, Reasons = new List<string>(reasons) });
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException || AttachmentErrors.Find(error) is not null)
        {
            result.Warnings.Add("journal_append_failed:" + (AttachmentErrors.Find(error)?.Code ?? error.GetType().Name));
        }
    }

    private async Task<AttachmentMigrationItemOutcome> QuarantineMetadataAsync(string teamId, AttachmentState state, AttachmentMigrationItem item, string reason, long nowMs)
    {
        var outcome = new AttachmentMigrationItemOutcome { AttachmentId = item.AttachmentId, Version = item.Version, TargetRelativePath = item.TargetRelativePath, Reasons = new List<string> { reason } };
        try
        {
            var result = await grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, state.AttachmentId)).ApplyMaintenanceStatusAsync(DiscussionActor.System(), new AttachmentMaintenanceStatusRequest
            {
                TeamId = teamId, AttachmentId = state.AttachmentId, ExpectedVersion = state.Version, ExpectedSha256 = state.Sha256 ?? "", ExpectedSize = state.Size,
                ExpectedRelativePath = state.RelativePath ?? "", ExpectedBlobRef = state.BlobRef ?? "", NewStatus = AttachmentMaintenanceStatuses.Quarantined, Reason = "migration:" + reason, AppliedAtMs = nowMs,
            }).ConfigureAwait(false);
            if (result.Applied || result.Unchanged) { outcome.Outcome = "quarantined"; outcome.Detail = "metadata_status:" + result.Status; }
            else { outcome.Outcome = "concurrent"; outcome.Detail = "metadata changed concurrently: " + result.Status; }
        }
        catch (Exception error) when (AttachmentErrors.Find(error) is { } attachment)
        {
            outcome.Outcome = "failed";
            outcome.Detail = "quarantine_mutation_failed:" + attachment.Code + ": " + attachment.Message;
        }
        return outcome;
    }

    private async Task<AttachmentMigrationItemOutcome> ExecutePlannedAsync(string teamId, AttachmentState state, AttachmentMigrationItem item, string runId, long nowMs, AttachmentMigrationOptions options, AttachmentMigrationJournal journal, AttachmentMigrationRunResult result, CancellationToken ct)
    {
        var outcome = new AttachmentMigrationItemOutcome { AttachmentId = item.AttachmentId, Version = item.Version, TargetRelativePath = item.TargetRelativePath, LegacyRelativePath = item.LegacyRelativePath };
        if (!AttachmentMigrationCoordinator.TryClaim(teamId, item.AttachmentId))
        {
            outcome.Outcome = "concurrent";
            outcome.Detail = "migration already claimed for attachment";
            return outcome;
        }
        AttachmentStagedFile? staged = null;
        var quota = grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key(teamId));
        var quotaL1 = string.IsNullOrEmpty(item.L1Id) ? "_root" : item.L1Id;
        var quotaReservationId = "qm-" + Guid.NewGuid().ToString("N");
        var quotaReserved = false;
        var quotaCommitted = false;
        async Task ReleaseCommittedUsageAsync()
        {
            if (!quotaCommitted) return;
            try { await quota.ReleaseUsageAsync(quotaL1, item.Size, 1).ConfigureAwait(false); quotaCommitted = false; } catch { }
        }
        try
        {
            var reservation = await quota.ReserveAsync(new AttachmentQuotaReservationRequest
            {
                ReservationId = quotaReservationId, L1Id = quotaL1, AttachmentId = item.AttachmentId, Version = item.Version, Bytes = item.Size, Files = 1, NowMs = nowMs,
            }).ConfigureAwait(false);
            if (!reservation.Ok)
            {
                outcome.Outcome = "failed";
                outcome.Detail = reservation.Code + ": attachment quota exceeded";
                outcome.Reasons.Add(reservation.Code);
                return outcome;
            }
            quotaReserved = true;
            var location = new AttachmentStorageLocation
            {
                TeamId = teamId, AttachmentId = item.AttachmentId, TaskId = item.TaskId, L1Id = string.IsNullOrEmpty(item.L1Id) ? null : item.L1Id, Version = item.Version, OriginalName = item.OriginalName,
                SanitizedName = item.SanitizedName, FileName = item.FileName, ContentRootRelative = item.ContentRootRelative, RelativePath = item.TargetRelativePath, Scope = string.IsNullOrEmpty(item.L1Id) ? "root" : "l1",
            };
            await using var source = store.OpenLegacyForCopy(teamId, item.LegacyBlobRef);
            staged = await store.StageAsync(teamId, location, source, item.ContentRootRelative, ct).ConfigureAwait(false);
            if (staged.Size != item.Size || !string.Equals(staged.Sha256, item.Sha256, StringComparison.Ordinal))
            {
                staged.Dispose();
                staged = null;
                outcome.Outcome = "failed";
                outcome.Detail = "legacy source changed during copy; integrity mismatch";
                return outcome;
            }
            string publishOutcome;
            try
            {
                var published = await store.PublishAsync(teamId, location, staged, item.ContentRootRelative, ct).ConfigureAwait(false);
                staged = null;
                publishOutcome = published.Outcome;
            }
            catch (Exception error) when (AttachmentErrors.Find(error) is { Code: "attachment_blob_conflict" } conflict)
            {
                staged = null;
                var metadata = await QuarantineMetadataAsync(teamId, state, item, AttachmentMigrationReasons.TargetConflict, nowMs).ConfigureAwait(false);
                metadata.Detail = conflict.Message + "; " + metadata.Detail;
                return metadata;
            }
            if (AttachmentMaintenanceTestHooks.AfterMigrationPublishBeforeApply is { } hook) await hook(teamId, item.AttachmentId).ConfigureAwait(false);
            try { await quota.CommitAsync(quotaReservationId).ConfigureAwait(false); quotaReserved = false; quotaCommitted = true; }
            catch
            {
                outcome.Outcome = "failed";
                outcome.Detail = "quota_commit_failed";
                return outcome;
            }
            var applied = await grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, item.AttachmentId)).ApplyMigrationAsync(DiscussionActor.System(), new AttachmentMigrationApplyRequest
            {
                TeamId = teamId, AttachmentId = item.AttachmentId, ExpectedVersion = state.Version, ExpectedSha256 = state.Sha256 ?? "", ExpectedSize = state.Size, ExpectedBlobRef = state.BlobRef ?? "",
                TargetRelativePath = item.TargetRelativePath, L1Id = item.L1Id, ContentRootRelative = item.ContentRootRelative, OriginalName = item.OriginalName, SanitizedName = item.SanitizedName,
                OriginalCreatedAtMs = state.CreatedAtMs, OriginalCreatedBy = string.IsNullOrEmpty(state.CreatedBy) ? state.UploadedBySessionId ?? "" : state.CreatedBy, AppliedAtMs = nowMs,
                QuotaAccounted = true,
            }).ConfigureAwait(false);
            if (applied.Status == "applied") { outcome.Outcome = publishOutcome == "reused" ? "reused_and_migrated" : "migrated"; quotaCommitted = false; }
            else if (applied.Status == "already_migrated") { outcome.Outcome = "already_migrated"; await ReleaseCommittedUsageAsync().ConfigureAwait(false); }
            else
            {
                await ReleaseCommittedUsageAsync().ConfigureAwait(false);
                outcome.Outcome = "concurrent";
                outcome.Detail = "metadata changed before migration commit; published file at target is an orphan candidate: " + applied.Status;
                outcome.Reasons.Add("concurrent_modification");
            }
            return outcome;
        }
        catch (Exception error) when (AttachmentErrors.Find(error) is { } attachment)
        {
            outcome.Outcome = "failed";
            outcome.Detail = attachment.Code + ": " + attachment.Message;
            outcome.Reasons.Add(attachment.Code);
            return outcome;
        }
        catch (IOException error)
        {
            outcome.Outcome = "failed";
            outcome.Detail = "io_error: " + error.GetType().Name;
            return outcome;
        }
        finally
        {
            if (staged is not null)
            {
                try { staged.Dispose(); } catch { }
            }
            if (quotaReserved) { try { await quota.ReleaseAsync(quotaReservationId).ConfigureAwait(false); } catch { } }
            if (quotaCommitted) { try { await quota.ReleaseUsageAsync(quotaL1, item.Size, 1).ConfigureAwait(false); } catch { } }
            AttachmentMigrationCoordinator.Release(teamId, item.AttachmentId);
        }
    }
}
