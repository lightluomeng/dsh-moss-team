using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Orleans;
using Orleans.Transactions.Abstractions;

namespace DshMossTeam.Platform;

public interface IAttachmentGrain : IGrainWithStringKey, IOutboxSource
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentMeta> GetAsync(DiscussionActor actor);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentContent> GetContentAsync(DiscussionActor actor);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentContentDescriptor> GetContentDescriptorAsync(DiscussionActor actor);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentWriteReceipt> WriteAsync(DiscussionActor actor, AttachmentWriteRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentWriteReceipt> UpdateTagsAsync(DiscussionActor actor, AttachmentTagsPatch request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentDeleteResult> DeleteAsync(DiscussionActor actor, AttachmentDeleteRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentGcResult> CollectGarbageAsync(DiscussionActor actor, bool dryRun = false);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentMigrationApplyResult> ApplyMigrationAsync(DiscussionActor actor, AttachmentMigrationApplyRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentMaintenanceStatusResult> ApplyMaintenanceStatusAsync(DiscussionActor actor, AttachmentMaintenanceStatusRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync();
}

public interface IAttachmentTagGrain : IGrainWithStringKey
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentTagSuggestionResult> SuggestAsync(DiscussionActor actor, string? q, int limit);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<AttachmentTagResolveResult> ResolveAsync(DiscussionActor actor, AttachmentTagResolveRequest request);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<int> ApplyUsageAsync(DiscussionActor actor, AttachmentUsageAdjustment adjustment);
}


internal static class AttachmentAuthority
{
    public static async Task<TeamState> LoadTeamAsync(IGrainFactory grains, string teamId)
    {
        try { return await grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync().ConfigureAwait(true); }
        catch (Exception ex) when (AttachmentErrors.Find(ex) is null) { throw AttachmentErrors.Fail("forbidden", 403, "team authority unavailable"); }
    }

    public static void EnsureActor(DiscussionActor? actor)
    {
        if (actor is null) throw AttachmentErrors.Fail("forbidden", 403, "actor required");
        var kind = string.IsNullOrWhiteSpace(actor.ActorKind) ? "session" : actor.ActorKind.Trim().ToLowerInvariant();
        if (kind == "session" && string.IsNullOrWhiteSpace(actor.SessionId)) throw AttachmentErrors.Fail("forbidden", 403, "session actor required");
        if (kind == "user" && string.IsNullOrWhiteSpace(actor.SessionId)) throw AttachmentErrors.Fail("forbidden", 403, "trusted user actor required");
        if (kind == "system" && !string.Equals(actor.SessionId, "system", StringComparison.Ordinal)) throw AttachmentErrors.Fail("forbidden", 403, "invalid system actor");
        if (kind is not ("session" or "user" or "system")) throw AttachmentErrors.Fail("forbidden", 403, "invalid actor");
    }

    public static bool IsLeader(TeamState team, DiscussionActor actor) =>
        actor.ActorKind == "session" && !string.IsNullOrWhiteSpace(team.LeaderSessionId) && string.Equals(team.LeaderSessionId, actor.SessionId, StringComparison.Ordinal);

    public static bool IsActiveSession(TeamState team, DiscussionActor actor)
    {
        if (actor.ActorKind != "session" || string.IsNullOrWhiteSpace(actor.SessionId)) return false;
        if (IsLeader(team, actor)) return true;
        if (team.SessionIndex is null || team.MemberIndex is null) return false;
        return team.SessionIndex.TryGetValue(actor.SessionId!, out var memberId) && team.MemberIndex.TryGetValue(memberId, out var entry) && string.Equals(entry.Status, "active", StringComparison.Ordinal);
    }

    public static void RequireReader(TeamState team, DiscussionActor actor)
    {
        EnsureActor(actor);
        if (actor.ActorKind is "user" or "system") return;
        if (!IsActiveSession(team, actor)) throw AttachmentErrors.Fail("forbidden", 403, "actor is not an active team session");
    }

    public static void RequireWriter(TeamState team, DiscussionActor actor)
    {
        EnsureActor(actor);
        if (actor.ActorKind != "session" || !IsActiveSession(team, actor)) throw AttachmentErrors.Fail("forbidden", 403, "actor lacks attach permission");
        if (team.SessionIndex is not null && team.SessionIndex.TryGetValue(actor.SessionId!, out var memberId) && team.MemberIndex is not null && team.MemberIndex.TryGetValue(memberId, out var entry) && string.Equals(entry.Role, "reviewer", StringComparison.OrdinalIgnoreCase) && !IsLeader(team, actor))
            throw AttachmentErrors.Fail("tags_forbidden", 403, "reviewer cannot modify attachments");
    }

    public static void RequireTagEditor(TeamState team, AttachmentState state, DiscussionActor actor)
    {
        RequireWriter(team, actor);
        if (!IsLeader(team, actor) && !string.Equals(state.UploadedBySessionId, actor.SessionId, StringComparison.Ordinal))
        throw AttachmentErrors.Fail("tags_forbidden", 403, "only uploader or leader may edit tags");
    }

    public static void RequireMaintenance(DiscussionActor? actor)
    {
        EnsureActor(actor);
        if (!string.Equals(actor!.ActorKind, "system", StringComparison.Ordinal)) throw AttachmentErrors.Fail("forbidden", 403, "attachment maintenance requires a system actor");
    }

    public static string? MemberIdOf(TeamState team, DiscussionActor actor)
    {
        if (actor.ActorKind != "session" || string.IsNullOrWhiteSpace(actor.SessionId)) return null;
        if (IsLeader(team, actor)) return team.LeaderMemberId;
        if (team.SessionIndex is not null && team.SessionIndex.TryGetValue(actor.SessionId!, out var memberId)) return memberId;
        return null;
    }
}

public static class AttachmentTestHooks
{
    public static bool AllowDirectRead { get; set; }
    public static int? MaxEvents { get; set; }
    public static int? MaxBytes { get; set; }
    public static bool FailNextFinalCommit { get; set; }
    public static int BoardLookupFailuresRemaining { get; set; }
    public static int BoardLookupAttempts { get; set; }
    public static Func<Task>? AfterUploadReservation { get; set; }
    public static Action<AttachmentState>? BeforeFinalReservationCheck { get; set; }
    public static long? NowMsOverride { get; set; }
    public static Dictionary<string, OutboxSourceCommittedSnapshot> TestSnapshots { get; } = new(StringComparer.Ordinal);
    public static void Reset() { AllowDirectRead = false; MaxEvents = null; MaxBytes = null; FailNextFinalCommit = false; BoardLookupFailuresRemaining = 0; BoardLookupAttempts = 0; AfterUploadReservation = null; BeforeFinalReservationCheck = null; NowMsOverride = null; TestSnapshots.Clear(); }
}

public sealed class AttachmentGrain : Grain, IAttachmentGrain
{
    private readonly ITransactionalState<AttachmentState> _state;
    private readonly IGrainFactory _grains;
    private readonly IServiceProvider _services;
    private readonly OutboxCommittedReaderRegistry _outboxReader;
    private readonly FileAttachmentBlobStore _blobs;
    private readonly TeamRegistryProvider _registryProvider;
    private readonly Dictionary<string, DiscussionIssuedOutboxBatch> _issuedBatches = new(StringComparer.Ordinal);
    private string TeamId => AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString()).TeamId;
    private string AttachmentId => AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString()).AttachmentId;
    private string SourceGrainKey => this.GetPrimaryKeyString();
    private string StreamId => "attachment:" + AttachmentId;
    private static long NowMs => AttachmentTestHooks.NowMsOverride ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public AttachmentGrain([TransactionalState("attachment")] ITransactionalState<AttachmentState> state, IGrainFactory grains, TeamRegistryProvider registryProvider, IServiceProvider services, OutboxCommittedReaderRegistry outboxReader)
    {
        _state = state;
        _grains = grains;
        _services = services;
        _outboxReader = outboxReader;
        _registryProvider = registryProvider;
        _blobs = new FileAttachmentBlobStore(registryProvider) { Options = services.GetService(typeof(AttachmentStorageOptions)) as AttachmentStorageOptions ?? new AttachmentStorageOptions() };
    }

    private static void Normalize(AttachmentState state, string teamId, string attachmentId, long now)
    {
        state.TeamId = teamId;
        if (string.IsNullOrEmpty(state.AttachmentId)) state.AttachmentId = attachmentId;
        state.Tags ??= new List<AttachmentTagRefState>();
        state.ProcessedCommands ??= new List<AttachmentProcessedCommandState>();
        state.Outbox ??= new List<OutboxEnvelope>();
        state.RecentAckedBatches ??= new List<AckedOutboxBatch>();
        state.Versions ??= new List<AttachmentVersionRecord>();
        state.L1Id ??= "";
        state.RelativePath ??= "";
        state.OriginalName ??= "";
        state.SanitizedName ??= "";
        state.CreatedBy ??= "";
        state.ContentRootRelative ??= "";
        state.QuarantineReason ??= "";
        state.MigratedAtMs = state.MigratedAtMs < 0 ? 0 : state.MigratedAtMs;
        if (state.MigratedVersion < 0) state.MigratedVersion = 0;
        state.MigratedSha256 ??= "";
        state.MigratedBlobRef ??= "";
        if (string.IsNullOrEmpty(state.OriginalName) && !string.IsNullOrEmpty(state.Name)) state.OriginalName = state.Name;
        if (string.IsNullOrEmpty(state.CreatedBy) && !string.IsNullOrEmpty(state.UploadedBySessionId)) state.CreatedBy = state.UploadedBySessionId;
        if (state.CreatedAtMs <= 0) state.CreatedAtMs = now;
        if (state.NextLocalSeq < 1) state.NextLocalSeq = 1;
        if (state.OutboxMaxEvents <= 0) state.OutboxMaxEvents = AttachmentRules.MaxOutboxEvents;
        if (state.OutboxMaxBytes <= 0) state.OutboxMaxBytes = AttachmentRules.MaxOutboxBytes;
        if (state.Outbox.Count > 0)
        {
            state.OutboxBytes = OutboxStateOps.BytesOf(state.Outbox);
            state.NextLocalSeq = Math.Max(state.NextLocalSeq, state.Outbox.Max(e => e.LocalSeq) + 1);
        }
        else state.OutboxBytes = 0;
    }

    private static AttachmentMeta MetaOf(AttachmentState state) => new()
    {
        AttachmentId = state.AttachmentId,
        TaskId = state.TaskId,
        Name = state.Name,
        Mime = state.Mime,
        Size = state.Size,
        Version = state.Version,
        Sha256 = state.Sha256,
        Tags = state.Tags.Select(t => new AttachmentTagRef { TagId = t.TagId, Label = t.Label }).ToList(),
        Status = state.Status,
        CreatedAt = AttachmentTagNormalizer.ToIso(state.CreatedAtMs),
        UpdatedAt = AttachmentTagNormalizer.ToIso(state.UpdatedAtMs),
        BlobRef = state.BlobRef,
    };

    private static AttachmentMeta CloneMeta(AttachmentMeta meta) => new()
    {
        AttachmentId = meta.AttachmentId, TaskId = meta.TaskId, Name = meta.Name, Mime = meta.Mime, Size = meta.Size, Version = meta.Version, Sha256 = meta.Sha256,
        Tags = meta.Tags.Select(t => new AttachmentTagRef { TagId = t.TagId, Label = t.Label }).ToList(), Status = meta.Status, CreatedAt = meta.CreatedAt, UpdatedAt = meta.UpdatedAt, BlobRef = meta.BlobRef,
    };

    private static void StoreProcessed(AttachmentState state, string commandId, string fingerprint, string kind, AttachmentMeta meta, bool unchanged, long now)
    {
        state.ProcessedCommands.Add(new AttachmentProcessedCommandState { CommandId = commandId, Fingerprint = fingerprint, Kind = kind, Meta = CloneMeta(meta), Version = meta.Version, Unchanged = unchanged, StoredAtMs = now });
        if (state.ProcessedCommands.Count > AttachmentRules.MaxProcessedCommands) state.ProcessedCommands.RemoveRange(0, state.ProcessedCommands.Count - AttachmentRules.MaxProcessedCommands);
    }

    private static void PruneProcessed(AttachmentState state)
    {
        if (state.ProcessedCommands.Count > AttachmentRules.MaxProcessedCommands) state.ProcessedCommands.RemoveRange(0, state.ProcessedCommands.Count - AttachmentRules.MaxProcessedCommands);
    }

    private static string NormalizeCommandId(string? raw, string prefix)
    {
        var value = (raw ?? "").Trim();
        if (value.Length == 0) return prefix + Guid.NewGuid().ToString("N");
        if (value.Length > 128) throw AttachmentErrors.Fail("invalid_attachment", 400, "commandId too long");
        return value;
    }

    private static string Sha256Hex(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static bool IsSha256(string? value) => value is not null && value.Length == 64 && value.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));

    private async Task EnsureDirectoryAsync()
    {
        try { await OutboxDirectoryHelper.EnsureRegisteredAsync(_services, _grains, TeamId, SourceGrainKey, StreamId).ConfigureAwait(true); }
        catch (Exception ex) when (AttachmentErrors.Find(ex) is null)
        {
            var contract = ex as OutboxContractException ?? ex.InnerException as OutboxContractException;
            if (contract is not null) throw contract;
            throw AttachmentErrors.Fail("directory_unavailable", 503, "outbox directory unavailable", retryable: true);
        }
    }

    private async Task EnsureIndexedAsync(string taskId)
    {
        await _grains.GetGrain<IAttachmentTaskIndexGrain>(AttachmentTaskIndexKeys.IndexKey(TeamId, taskId)).RegisterAsync(DiscussionActor.System(), AttachmentId).ConfigureAwait(true);
    }

    private async Task<TeamState> LoadTeamAsync() => await AttachmentAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);

    private async Task EnsureTaskAsync(string teamId, string taskId)
    {
        if (string.IsNullOrWhiteSpace(taskId) || taskId.Length > 128) throw AttachmentErrors.Fail("invalid_attachment", 400, "taskId is required");
        TaskState task;
        try { task = await _grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(teamId, taskId)).GetAsync().ConfigureAwait(true); }
        catch { throw AttachmentErrors.Fail("not_found", 404, "owner task not found"); }
        if (task is null || string.IsNullOrEmpty(task.TaskId) || string.Equals(task.TaskId, teamId, StringComparison.Ordinal) || task.Removed) throw AttachmentErrors.Fail("not_found", 404, "owner task not found");
    }

    private OutboxEnvelope BuildEnvelope(AttachmentState state, string eventType, long now, ulong localSeq, string commandId, DiscussionActor actor, TeamState team)
    {
        var status = state.Status;
        var payload = new Dictionary<string, object?>
        {
            ["attachmentId"] = state.AttachmentId,
            ["ownerTaskId"] = string.IsNullOrEmpty(state.TaskId) ? null : state.TaskId,
            ["name"] = state.Name,
            ["mime"] = state.Mime,
            ["size"] = state.Size,
            ["version"] = state.Version,
            ["status"] = status,
            ["tagIds"] = state.Tags.Select(t => t.TagId).ToList(),
        };
        if (!string.IsNullOrEmpty(state.Sha256))
        {
            if (!IsSha256(state.Sha256)) throw AttachmentErrors.Fail("invalid_attachment", 400, "invalid sha256");
            payload["sha256"] = state.Sha256;
        }
        if (eventType is OutboxEvents.AttachmentIndexed or OutboxEvents.AttachmentVersionAdded)
        {
            if (!IsSha256(state.Sha256)) throw AttachmentErrors.Fail("invalid_attachment", 400, "sha256 is required for indexed/version events");
            if (state.Status != "ready") throw AttachmentErrors.Fail("invalid_attachment", 400, "indexed/version events require ready status");
        }
        return OutboxEnvelopeFactory.BuildEnvelope(SourceGrainKey, StreamId, localSeq, eventType, OutboxEvents.V1, now, "session", actor.SessionId, AttachmentAuthority.MemberIdOf(team, actor), commandId, payload);
    }

    private static void AppendEnvelopes(AttachmentState state, IReadOnlyList<OutboxEnvelope> drafts)
    {
        if (drafts.Count == 0) return;
        state.Outbox.AddRange(drafts);
        state.OutboxBytes += OutboxStateOps.BytesOf(drafts);
        state.OutboxGeneration += 1;
        state.NextLocalSeq = Math.Max(state.NextLocalSeq, drafts.Max(d => d.LocalSeq) + 1);
    }

    private static void CheckCapacity(AttachmentState state, OutboxEnvelope draft)
    {
        var maxEvents = Math.Clamp(AttachmentTestHooks.MaxEvents ?? (state.OutboxMaxEvents > 0 ? state.OutboxMaxEvents : AttachmentRules.MaxOutboxEvents), 1, OutboxRules.MaxEventsHard);
        var maxBytes = Math.Clamp(AttachmentTestHooks.MaxBytes ?? (state.OutboxMaxBytes > 0 ? state.OutboxMaxBytes : AttachmentRules.MaxOutboxBytes), 1, OutboxRules.MaxBytesHard);
        try { OutboxStateOps.EnsureCapacity(state.Outbox ?? new List<OutboxEnvelope>(), state.OutboxBytes, maxEvents, maxBytes, new[] { draft }); }
        catch (Exception ex)
        {
            var disc = DiscussionErrors.Find(ex);
            if (disc is not null && disc.Code == "outbox_backpressure")
            {
                var details = disc.Details is { Count: > 0 } ? new Dictionary<string, string>(disc.Details) : new Dictionary<string, string>();
                details["retryable"] = "true";
                if (!details.ContainsKey("retryAfterMs")) details["retryAfterMs"] = "1000";
                throw AttachmentErrors.Fail("outbox_backpressure", 503, "outbox backpressure", retryable: true, details: details);
            }
            throw;
        }
    }

    private async Task<AttachmentTagResolveResult> ResolveTagsAsync(TeamState team, List<string>? rawTags, bool allowNewTags, string? commandId, IReadOnlyList<string>? currentTags = null)
    {
        var (_, offending) = AttachmentTagNormalizer.ValidateRawTags(rawTags);
        if (offending.Count > 0) throw AttachmentErrors.Fail("invalid_tags", 422, "too many tags or label >32 Unicode code points or unknown tag not allowed", offending);
        if (rawTags is null) return new AttachmentTagResolveResult { Ok = true, Tags = new List<AttachmentTagRef>() };
        var library = TeamSettingsPolicy.ResolveAttachmentTagLibrary(team.ConfigValues);
        var (labels, _) = AttachmentTagNormalizer.ValidateRawTags(rawTags);
        var blocked = labels.Where(label => !TeamSettingsPolicy.AllowsAttachmentTag(library, label, currentTags)).ToList();
        if (blocked.Count > 0) throw AttachmentErrors.Fail("tag_not_allowed", 422, "tag is not in team tag library or already on this attachment", blocked);
        allowNewTags = true;
        var tagGrain = _grains.GetGrain<IAttachmentTagGrain>(AttachmentKeys.TagKey(TeamId));
        var resolved = await tagGrain.ResolveAsync(DiscussionActor.System(), new AttachmentTagResolveRequest { RawTags = new List<string>(rawTags), AllowNewTags = allowNewTags, CommandId = commandId }).ConfigureAwait(true);
        if (!resolved.Ok || resolved.OffendingTags.Count > 0) throw AttachmentErrors.Fail("invalid_tags", 422, "too many tags or label >32 Unicode code points or unknown tag not allowed", resolved.OffendingTags);
        return resolved;
    }

    private async Task AdjustUsageAsync(List<string> oldTagIds, List<string> newTagIds)
    {
        var removed = oldTagIds.Where(id => !newTagIds.Contains(id, StringComparer.Ordinal)).ToList();
        var added = newTagIds.Where(id => !oldTagIds.Contains(id, StringComparer.Ordinal)).ToList();
        if (removed.Count == 0 && added.Count == 0) return;
        await _grains.GetGrain<IAttachmentTagGrain>(AttachmentKeys.TagKey(TeamId)).ApplyUsageAsync(DiscussionActor.System(), new AttachmentUsageAdjustment { AddedTagIds = added, RemovedTagIds = removed }).ConfigureAwait(true);
    }

    private async Task<AttachmentState?> ReadStateAsync()
    {
        var (teamId, attachmentId) = AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString());
        return await _state.PerformRead(s => s is null || string.IsNullOrEmpty(s.AttachmentId) ? null : CloneState(s, teamId, attachmentId)).ConfigureAwait(true);
    }

    private static AttachmentState CloneState(AttachmentState s, string teamId, string attachmentId)
    {
        return new AttachmentState
        {
            TeamId = s.TeamId, AttachmentId = s.AttachmentId, TaskId = s.TaskId, Name = s.Name, Mime = s.Mime, Size = s.Size, Sha256 = s.Sha256,
            Version = s.Version, Status = s.Status, BlobRef = s.BlobRef, CreatedAtMs = s.CreatedAtMs, UpdatedAtMs = s.UpdatedAtMs, UploadedBySessionId = s.UploadedBySessionId,
            Tags = (s.Tags ?? new List<AttachmentTagRefState>()).Select(t => new AttachmentTagRefState { TagId = t.TagId, Label = t.Label }).ToList(),
            ProcessedCommands = (s.ProcessedCommands ?? new List<AttachmentProcessedCommandState>()).Select(CloneProcessed).ToList(),
            Outbox = (s.Outbox ?? new List<OutboxEnvelope>()).Select(OutboxEnvelopeFactory.CloneEnvelope).ToList(),
            NextLocalSeq = s.NextLocalSeq, OutboxGeneration = s.OutboxGeneration, OutboxBytes = s.OutboxBytes, LastAckedBatchGeneration = s.LastAckedBatchGeneration,
            RecentAckedBatches = (s.RecentAckedBatches ?? new List<AckedOutboxBatch>()).ToList(), OutboxMaxEvents = s.OutboxMaxEvents, OutboxMaxBytes = s.OutboxMaxBytes,
            L1Id = s.L1Id ?? "", RelativePath = s.RelativePath ?? "", OriginalName = s.OriginalName ?? "", SanitizedName = s.SanitizedName ?? "", CreatedBy = s.CreatedBy ?? "",
            Versions = (s.Versions ?? new List<AttachmentVersionRecord>()).Select(v => new AttachmentVersionRecord { Version = v.Version, RelativePath = v.RelativePath ?? "", Size = v.Size, Sha256 = v.Sha256 ?? "", OriginalName = v.OriginalName ?? "", SanitizedName = v.SanitizedName ?? "", CreatedAtMs = v.CreatedAtMs, CreatedBy = v.CreatedBy ?? "", Status = v.Status ?? "", RetiredAtMs = v.RetiredAtMs, BlobRef = v.BlobRef ?? "", GcPendingSinceMs = v.GcPendingSinceMs, GcGraceUntilMs = v.GcGraceUntilMs, QuarantinedAtMs = v.QuarantinedAtMs, QuarantineRelativePath = v.QuarantineRelativePath ?? "", GcRunId = v.GcRunId ?? "", QuotaAccounted = v.QuotaAccounted }).ToList(),
            QuotaReservationBytes = s.QuotaReservationBytes, ContentRootRelative = s.ContentRootRelative ?? "",
            PendingUpload = s.PendingUpload is null ? null : new AttachmentPendingUpload { Version = s.PendingUpload.Version, RelativePath = s.PendingUpload.RelativePath ?? "", Size = s.PendingUpload.Size, Sha256 = s.PendingUpload.Sha256 ?? "", OriginalName = s.PendingUpload.OriginalName ?? "", SanitizedName = s.PendingUpload.SanitizedName ?? "", CreatedAtMs = s.PendingUpload.CreatedAtMs, CreatedBy = s.PendingUpload.CreatedBy ?? "", UploadNonce = s.PendingUpload.UploadNonce ?? "" },
            QuarantineReason = s.QuarantineReason ?? "",
            MigratedAtMs = s.MigratedAtMs,
            MigratedVersion = s.MigratedVersion,
            MigratedSha256 = s.MigratedSha256 ?? "",
            MigratedBlobRef = s.MigratedBlobRef ?? "",
        };
    }

    private static AttachmentProcessedCommandState CloneProcessed(AttachmentProcessedCommandState p) => new()
    {
        CommandId = p.CommandId, Fingerprint = p.Fingerprint, Kind = p.Kind, Meta = CloneMeta(p.Meta), Status = p.Status, Version = p.Version, Unchanged = p.Unchanged, StoredAtMs = p.StoredAtMs,
    };

    private static (string Name, string Mime) ValidateMetaFields(string? name, string? mime)
    {
        var n = (name ?? "").Trim();
        var m = (mime ?? "").Trim();
        if (n.Length == 0 || m.Length == 0) throw AttachmentErrors.Fail("invalid_attachment", 400, "missing file/metadata");
        if (AttachmentTagNormalizer.CpLen(n) > AttachmentRules.MaxNameLength || AttachmentTagNormalizer.CpLen(m) > AttachmentRules.MaxMimeLength) throw AttachmentErrors.Fail("invalid_attachment", 400, "name/mime too long");
        if (n.Any(char.IsControl) || m.Any(char.IsControl)) throw AttachmentErrors.Fail("invalid_attachment", 400, "name/mime contains control characters");
        return (n, m);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AttachmentMeta> GetAsync(DiscussionActor actor)
    {
        var team = await LoadTeamAsync().ConfigureAwait(true);
        AttachmentAuthority.RequireReader(team, actor);
        var state = await ReadStateAsync().ConfigureAwait(true);
        if (state is null) throw AttachmentErrors.Fail("not_found", 404, "attachment not found");
        return MetaOf(state);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AttachmentContent> GetContentAsync(DiscussionActor actor)
    {
        var team = await LoadTeamAsync().ConfigureAwait(true);
        AttachmentAuthority.RequireReader(team, actor);
        var state = await ReadStateAsync().ConfigureAwait(true);
        if (state is null) throw AttachmentErrors.Fail("not_found", 404, "attachment not found");
        if (state.Status != "ready" || string.IsNullOrEmpty(state.Sha256)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment content is not ready");
        if (state.Size > AttachmentRules.MaxContentShimBytes) throw AttachmentErrors.Fail("attachment_too_large", 413, "attachment exceeds legacy content shim limit");
        byte[]? bytes;
        if (!string.IsNullOrEmpty(state.RelativePath) || !string.IsNullOrEmpty(state.BlobRef))
            bytes = await AttachmentStorageReadRouter.ReadBytesAsync(_blobs, TeamId, ReadTargetOf(state)).ConfigureAwait(true);
        else bytes = null;
        if (bytes is null) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment blob missing");
        if (!string.Equals(Sha256Hex(bytes), state.Sha256, StringComparison.Ordinal) || bytes.LongLength != state.Size) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment blob integrity mismatch");
        return new AttachmentContent { Meta = MetaOf(state), Base64 = Convert.ToBase64String(bytes) };
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AttachmentContentDescriptor> GetContentDescriptorAsync(DiscussionActor actor)
    {
        var team = await LoadTeamAsync().ConfigureAwait(true);
        AttachmentAuthority.RequireReader(team, actor);
        var state = await ReadStateAsync().ConfigureAwait(true);
        if (state is null) throw AttachmentErrors.Fail("not_found", 404, "attachment not found");
        if (state.Status != "ready" || string.IsNullOrEmpty(state.Sha256)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment content is not ready");
        return new AttachmentContentDescriptor
        {
            TeamId = string.IsNullOrEmpty(state.TeamId) ? TeamId : state.TeamId, AttachmentId = AttachmentId, TaskId = state.TaskId, Version = state.Version, Size = state.Size, Sha256 = state.Sha256,
            Mime = state.Mime, Status = state.Status, BlobRef = state.BlobRef, RelativePath = state.RelativePath ?? "", ContentRootRelative = state.ContentRootRelative ?? "", L1Id = state.L1Id ?? "", Name = state.Name,
            MigratedAtMs = state.MigratedAtMs,
            MigratedVersion = state.MigratedVersion,
            MigratedSha256 = state.MigratedSha256 ?? "",
            MigratedBlobRef = state.MigratedBlobRef ?? "",
        };
    }

    private async Task<string?> ResolveL1IdAsync(string teamId, string taskId)
    {
        const int maxAttempts = 3;
        for (var attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                AttachmentTestHooks.BoardLookupAttempts++;
                if (AttachmentTestHooks.BoardLookupFailuresRemaining > 0)
                {
                    AttachmentTestHooks.BoardLookupFailuresRemaining--;
                    throw new InvalidOperationException("injected board lookup failure");
                }
                var board = await _grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync().ConfigureAwait(true);
                return AttachmentL1Resolver.ResolveL1Id(board, taskId);
            }
            catch (Exception ex) when (AttachmentErrors.Find(ex) is null)
            {
                if (attempt < maxAttempts) await Task.Delay(10 * attempt).ConfigureAwait(true);
            }
        }
        throw AttachmentErrors.Fail("board_unavailable", 503, "board hierarchy unavailable for attachment L1 resolution", retryable: true);
    }

    private static AttachmentStorageReadTarget ReadTargetOf(AttachmentState state) => new(state.RelativePath ?? "", state.BlobRef ?? "", state.Sha256 ?? "", state.Size, string.IsNullOrEmpty(state.ContentRootRelative) ? null : state.ContentRootRelative, state.MigratedAtMs, state.MigratedVersion, state.Version, state.MigratedSha256 ?? "", state.MigratedBlobRef ?? "");

    private async Task<byte[]?> ReadStoredContentAsync(AttachmentState state)
    {
        if (string.IsNullOrEmpty(state.RelativePath) && string.IsNullOrEmpty(state.BlobRef)) return null;
        try { return await AttachmentStorageReadRouter.ReadBytesAsync(_blobs, TeamId, ReadTargetOf(state)).ConfigureAwait(true); }
        catch (Exception ex) when (AttachmentErrors.Find(ex)?.Code == "attachment_missing") { throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment blob missing"); }
    }

    private async Task ReleaseUploadReservationAsync(string teamId, string attachmentId, AttachmentState? priorState, AttachmentStorageLocation location, int version, string uploadNonce = "")
    {
        try
        {
            await _state.PerformUpdate(s =>
            {
                var ownsReservation = AttachmentUploadReservationRules.Matches(s.PendingUpload, version, location.RelativePath, uploadNonce);
                if (ownsReservation)
                {
                    s.PendingUpload = null;
                    s.QuotaReservationBytes = 0;
                }
                if (priorState is null && AttachmentUploadReservationRules.CanResetFirstUpload(s, ownsReservation))
                {
                    s.TeamId = ""; s.AttachmentId = ""; s.TaskId = ""; s.Name = ""; s.Mime = ""; s.Size = 0; s.Sha256 = ""; s.Version = 0; s.Status = "uploading"; s.BlobRef = "";
                    s.L1Id = ""; s.RelativePath = ""; s.OriginalName = ""; s.SanitizedName = ""; s.CreatedBy = ""; s.ContentRootRelative = ""; s.PendingUpload = null; s.QuotaReservationBytes = 0; s.CreatedAtMs = 0; s.UpdatedAtMs = 0;
                }
                return 0;
            }).ConfigureAwait(true);
        }
        catch { }
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AttachmentWriteReceipt> WriteAsync(DiscussionActor actor, AttachmentWriteRequest request)
    {
        using var writeGuard = await EnterWriteGuardAsync().ConfigureAwait(true);
        var team = await LoadTeamAsync().ConfigureAwait(true);
        AttachmentAuthority.RequireWriter(team, actor);
        if (request is null) throw AttachmentErrors.Fail("invalid_attachment", 400, "missing file/metadata");
        var operation = (request.Operation ?? "").Trim().ToLowerInvariant();
        if (operation is not ("init" or "upload" or "complete" or "add")) throw AttachmentErrors.Fail("invalid_attachment", 400, "operation must be init/upload/complete/add");
        var (teamId, attachmentId) = AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString());
        if (!string.IsNullOrWhiteSpace(request.AttachmentId) && !string.Equals(request.AttachmentId.Trim(), attachmentId, StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachmentId does not match grain key");
        var taskId = (request.TaskId ?? "").Trim();
        var (name, mime) = ValidateMetaFields(request.Name, request.Mime);
        if (request.Size < 0) throw AttachmentErrors.Fail("invalid_attachment", 400, "size must be >= 0");
        var reqSha = request.Sha256?.Trim().ToLowerInvariant();
        if (!string.IsNullOrEmpty(reqSha) && !IsSha256(reqSha)) throw AttachmentErrors.Fail("invalid_attachment", 400, "invalid sha256");
        if (request.ContentBase64 is not null && request.ContentBase64.Length > AttachmentRules.MaxBase64Chars) throw AttachmentErrors.Fail("invalid_attachment", 400, "content too large");
        var commandId = NormalizeCommandId(request.CommandId, "acmd-");
        var fingerprint = AttachmentTagNormalizer.Sha256Hex(JsonSerializer.Serialize(new { kind = "write", operation, attachmentId, taskId, name, mime, request.Size, sha = reqSha, content = request.ContentBase64 is null ? "" : AttachmentTagNormalizer.Sha256Hex(request.ContentBase64), tags = request.Tags, request.AllowNewTags, request.ExpectedVersion }));
        var priorState = await ReadStateAsync().ConfigureAwait(true);
        if (priorState is not null)
        {
            var prior = priorState.ProcessedCommands.FirstOrDefault(p => string.Equals(p.CommandId, commandId, StringComparison.Ordinal));
            if (prior is not null)
            {
                if (prior.Kind != "write" || !string.Equals(prior.Fingerprint, fingerprint, StringComparison.Ordinal)) throw AttachmentErrors.Fail("version_conflict", 409, "commandId already used with different request");
                return new AttachmentWriteReceipt { Ok = true, Meta = CloneMeta(prior.Meta), Replayed = true, Unchanged = prior.Unchanged };
            }
        }
        if (priorState is not null && (operation is "upload" or "complete" or "add") && !string.Equals(taskId, priorState.TaskId, StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "owner task cannot change");
        await EnsureTaskAsync(teamId, taskId).ConfigureAwait(true);
        if (request.Tags is not null) { var (_, off) = AttachmentTagNormalizer.ValidateRawTags(request.Tags); if (off.Count > 0) throw AttachmentErrors.Fail("invalid_tags", 422, "too many tags or label >32 Unicode code points or unknown tag not allowed", off); }
        if (priorState is not null && priorState.Status == "deleted") throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment is deleted");
        if (priorState is not null && priorState.Status is "quarantined" or "recovery_needed") throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment is quarantined or requires reconcile recovery");
        if (priorState is not null && AttachmentMigrationCoordinator.IsClaimed(teamId, attachmentId)) throw AttachmentErrors.Fail("version_conflict", 409, "attachment migration is in progress");
        if (request.ExpectedVersion.HasValue && priorState is not null && request.ExpectedVersion.Value != priorState.Version) throw AttachmentErrors.Fail("version_conflict", 409, "expectedVersion mismatch");
        if (operation == "init" && priorState is not null) throw AttachmentErrors.Fail("version_conflict", 409, "attachment already exists");
        if (operation is "complete" or "add" && priorState is null) throw AttachmentErrors.Fail("not_found", 404, "attachment not found");
        if (operation is "upload" or "complete" or "add" && string.IsNullOrEmpty(request.ContentBase64) && string.IsNullOrEmpty(reqSha)) throw AttachmentErrors.Fail("invalid_attachment", 400, "sha256 or contentBase64 is required");
        byte[]? contentBytes = null;
        if (!string.IsNullOrEmpty(request.ContentBase64))
        {
            try { contentBytes = Convert.FromBase64String(request.ContentBase64); }
            catch (FormatException) { throw AttachmentErrors.Fail("invalid_attachment", 400, "contentBase64 is invalid"); }
            if (contentBytes.LongLength != request.Size) throw AttachmentErrors.Fail("invalid_attachment", 400, "size does not match content");
            var actual = Sha256Hex(contentBytes);
            if (!string.IsNullOrEmpty(reqSha) && !string.Equals(reqSha, actual, StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "sha256 does not match content");
            reqSha = actual;
        }
        else if (operation == "init" && !string.IsNullOrEmpty(reqSha))
        {
            reqSha = reqSha.ToLowerInvariant();
        }
        if (operation is "upload" or "complete" or "add" && contentBytes is null)
        {
            if (priorState is null || string.IsNullOrEmpty(priorState.BlobRef) || !string.Equals(priorState.Sha256, reqSha, StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "contentBase64 is required for a new blob");
            var existingBytes = await ReadStoredContentAsync(priorState).ConfigureAwait(true);
            if (existingBytes is null) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment blob missing");
            contentBytes = existingBytes;
            if (contentBytes.LongLength != request.Size) throw AttachmentErrors.Fail("invalid_attachment", 400, "size does not match content");
        }
        if (priorState is not null && operation is "upload" or "complete" or "add" && request.Size != priorState.Size && contentBytes is not null && request.Size != contentBytes.LongLength) throw AttachmentErrors.Fail("invalid_attachment", 400, "size mismatch");
        var oldTagIds = priorState?.Tags.Select(t => t.TagId).ToList() ?? new List<string>();
        var placeholderTags = request.Tags is null ? null : AttachmentTagNormalizer.ValidateRawTags(request.Tags).Labels.Select(l => new AttachmentTagRefState { TagId = new string('x', 64), Label = l }).ToList();
        var newTagIds = placeholderTags?.Select(t => t.TagId).ToList() ?? oldTagIds;
        var nowPreview = NowMs;
        int newVersion;
        string newStatus;
        bool unchanged = false;
        string eventType;
        if (priorState is null)
        {
            newVersion = 1;
            if (operation == "init")
            {
                newStatus = "uploading";
                eventType = OutboxEvents.AttachmentStatusChanged;
            }
            else
            {
                newStatus = "ready";
                eventType = OutboxEvents.AttachmentIndexed;
            }
        }
        else if (operation == "init") throw AttachmentErrors.Fail("version_conflict", 409, "attachment already exists");
        else if (operation == "complete" && priorState.Status == "ready")
        {
            if (contentBytes is not null && !string.Equals(Sha256Hex(contentBytes), priorState.Sha256, StringComparison.Ordinal)) throw AttachmentErrors.Fail("version_conflict", 409, "attachment already completed with different content");
            newVersion = priorState.Version;
            newStatus = "ready";
            eventType = OutboxEvents.AttachmentStatusChanged;
            unchanged = true;
        }
        else if (operation == "upload" && priorState.Status == "uploading")
        {
            newVersion = priorState.Version;
            newStatus = "ready";
            eventType = OutboxEvents.AttachmentStatusChanged;
        }
        else if (operation == "complete" && priorState.Status == "uploading")
        {
            newVersion = priorState.Version;
            newStatus = "ready";
            eventType = OutboxEvents.AttachmentStatusChanged;
        }
        else
        {
            newVersion = priorState.Version + 1;
            newStatus = "ready";
            eventType = operation == "upload" ? OutboxEvents.AttachmentVersionAdded : OutboxEvents.AttachmentVersionAdded;
        }
        var candidate = priorState is null ? new AttachmentState() : CloneState(priorState, teamId, attachmentId);
        candidate.TeamId = teamId;
        candidate.AttachmentId = attachmentId;
        candidate.TaskId = taskId;
        candidate.Name = name;
        candidate.Mime = mime;
        candidate.Size = contentBytes?.LongLength ?? request.Size;
        candidate.Sha256 = reqSha ?? "";
        candidate.Version = newVersion;
        candidate.Status = newStatus;
        candidate.Tags = placeholderTags ?? (priorState?.Tags.Select(t => new AttachmentTagRefState { TagId = t.TagId, Label = t.Label }).ToList() ?? new List<AttachmentTagRefState>());
        if (priorState is null) candidate.CreatedAtMs = nowPreview;
        candidate.UpdatedAtMs = nowPreview;
        var draftPreview = BuildEnvelope(candidate, eventType, nowPreview, Math.Max(1UL, candidate.NextLocalSeq), commandId, actor, team);
        if (!unchanged) CheckCapacity(candidate, draftPreview);
        AttachmentTagResolveResult? resolvedTags = null;
        if (!unchanged)
        {
            await EnsureDirectoryAsync().ConfigureAwait(true);
            await EnsureIndexedAsync(taskId).ConfigureAwait(true);
            if (request.Tags is not null)
            {
                    resolvedTags = await ResolveTagsAsync(team, request.Tags, request.AllowNewTags, commandId, priorState?.Tags.Select(t => t.Label).ToList()).ConfigureAwait(true);
                candidate.Tags = resolvedTags.Tags.Select(t => new AttachmentTagRefState { TagId = t.TagId, Label = t.Label }).ToList();
                newTagIds = candidate.Tags.Select(t => t.TagId).ToList();
                draftPreview = BuildEnvelope(candidate, eventType, nowPreview, Math.Max(1UL, candidate.NextLocalSeq), commandId, actor, team);
                CheckCapacity(candidate, draftPreview);
            }
        }
        var pinnedRoot = priorState is not null && !string.IsNullOrEmpty(priorState.ContentRootRelative) ? priorState.ContentRootRelative : _blobs.ResolveContentRootRelative(teamId);
        var resolvedL1 = priorState is not null && !string.IsNullOrEmpty(priorState.L1Id) ? priorState.L1Id : await ResolveL1IdAsync(teamId, taskId).ConfigureAwait(true);
        if (priorState is not null && !string.IsNullOrEmpty(priorState.L1Id) && !string.Equals(priorState.L1Id, resolvedL1, StringComparison.Ordinal))
            throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment L1 ownership cannot change");
        if (!string.IsNullOrEmpty(resolvedL1)) AttachmentL1Resolver.ValidateSegment(resolvedL1, "l1");
        var location = _blobs.ResolveLocation(teamId, attachmentId, taskId, resolvedL1, newVersion, name, pinnedRoot);
        var needsContentWrite = !unchanged && contentBytes is not null;
        var contentSha = contentBytes is not null ? Sha256Hex(contentBytes) : reqSha ?? "";
        var uploadNonce = needsContentWrite ? Guid.NewGuid().ToString("N") : "";
        AttachmentStagedFile? staged = null;
        string? newBlobRef = null;
        var quotaReservationId = needsContentWrite ? "q-" + Guid.NewGuid().ToString("N") : null;
        var quotaReserved = false;
        var quotaCommitted = false;
        if (needsContentWrite)
        {
            var quota = _grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key(TeamId));
            var reservation = await quota.ReserveAsync(new AttachmentQuotaReservationRequest
            {
                ReservationId = quotaReservationId!, L1Id = string.IsNullOrEmpty(resolvedL1) ? "_root" : resolvedL1, AttachmentId = attachmentId, Version = newVersion, Bytes = contentBytes!.LongLength, Files = 1, NowMs = NowMs,
            }).ConfigureAwait(true);
            if (!reservation.Ok)
                throw AttachmentErrors.Fail(reservation.Code, reservation.Http, "attachment quota exceeded", details: new Dictionary<string, string> { ["scope"] = reservation.Scope, ["usedBytes"] = reservation.UsedBytes.ToString(System.Globalization.CultureInfo.InvariantCulture), ["usedFiles"] = reservation.UsedFiles.ToString(System.Globalization.CultureInfo.InvariantCulture), ["limitBytes"] = reservation.LimitBytes.ToString(System.Globalization.CultureInfo.InvariantCulture), ["limitFiles"] = reservation.LimitFiles.ToString(System.Globalization.CultureInfo.InvariantCulture) });
            quotaReserved = true;
        }
        try
        {
            if (needsContentWrite)
            {
                var creator = AttachmentAuthority.MemberIdOf(team, actor) ?? actor.SessionId ?? "";
                var reservedBytes = contentBytes!.LongLength;
                var reserveReceipt = await _state.PerformUpdate(s =>
                {
                    var now = NowMs;
                    Normalize(s, teamId, attachmentId, now);
                    var priorCommand = s.ProcessedCommands.FirstOrDefault(p => string.Equals(p.CommandId, commandId, StringComparison.Ordinal));
                    if (priorCommand is not null)
                    {
                        if (priorCommand.Kind != "write" || !string.Equals(priorCommand.Fingerprint, fingerprint, StringComparison.Ordinal)) throw AttachmentErrors.Fail("version_conflict", 409, "commandId already used with different request");
                        return new AttachmentWriteReceipt { Ok = true, Meta = CloneMeta(priorCommand.Meta), Replayed = true, Unchanged = priorCommand.Unchanged };
                    }
            var existsNow = !string.IsNullOrEmpty(s.AttachmentId) && s.Version > 0;
            if (priorState is null && existsNow) throw AttachmentErrors.Fail("version_conflict", 409, "attachment was created concurrently");
                    if (existsNow && request.ExpectedVersion.HasValue && request.ExpectedVersion.Value != s.Version) throw AttachmentErrors.Fail("version_conflict", 409, "expectedVersion mismatch");
                    if (existsNow && priorState is not null && s.Version != priorState.Version) throw AttachmentErrors.Fail("version_conflict", 409, "attachment changed concurrently");
                    if (existsNow && s.Status == "deleted") throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment is deleted");
                    if (operation == "init" && existsNow) throw AttachmentErrors.Fail("version_conflict", 409, "attachment already exists");
                    if (operation is "complete" or "add" && !existsNow) throw AttachmentErrors.Fail("not_found", 404, "attachment not found");
                    if (existsNow && operation is "upload" or "complete" or "add" && !string.Equals(s.TaskId, taskId, StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "owner task cannot change");
                    if (!existsNow)
                    {
                        s.TeamId = teamId; s.AttachmentId = attachmentId; s.TaskId = taskId; s.Name = name; s.Mime = mime; s.Version = newVersion; s.Status = "uploading"; s.CreatedAtMs = now;
                    }
                    if (!existsNow || s.Status == "uploading")
                    {
                        if (string.IsNullOrEmpty(s.L1Id)) s.L1Id = resolvedL1 ?? "";
                        if (string.IsNullOrEmpty(s.ContentRootRelative)) s.ContentRootRelative = pinnedRoot;
                        if (string.IsNullOrEmpty(s.RelativePath)) s.RelativePath = location.RelativePath;
                        if (string.IsNullOrEmpty(s.OriginalName)) s.OriginalName = name;
                        if (string.IsNullOrEmpty(s.SanitizedName)) s.SanitizedName = location.SanitizedName;
                    }
                    if (string.IsNullOrEmpty(s.CreatedBy)) s.CreatedBy = creator;
                    s.QuotaReservationBytes = reservedBytes;
                    s.PendingUpload = new AttachmentPendingUpload { Version = newVersion, RelativePath = location.RelativePath, Size = reservedBytes, Sha256 = reqSha ?? "", OriginalName = name, SanitizedName = location.SanitizedName, CreatedAtMs = now, CreatedBy = creator, UploadNonce = uploadNonce };
                    return new AttachmentWriteReceipt { Ok = true, Meta = MetaOf(s), Replayed = false, Unchanged = false };
                }).ConfigureAwait(true);
                if (reserveReceipt.Replayed) return reserveReceipt;
                if (AttachmentTestHooks.AfterUploadReservation is { } afterReservation) await afterReservation().ConfigureAwait(true);
                staged = await _blobs.StageAsync(teamId, location, new MemoryStream(contentBytes, writable: false), pinnedRoot).ConfigureAwait(true);
                if (staged.Size != contentBytes.LongLength || !string.Equals(staged.Sha256, contentSha, StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "uploaded content failed integrity verification");
                await _blobs.PublishAsync(teamId, location, staged, pinnedRoot).ConfigureAwait(true);
                staged = null;
                newBlobRef = _blobs.LogicalRef(teamId, attachmentId, newVersion, contentSha);
            }
        }
        catch
        {
            if (staged is not null) staged.Dispose();
            await ReleaseUploadReservationAsync(teamId, attachmentId, priorState, location, newVersion, uploadNonce).ConfigureAwait(true);
            if (quotaReserved && quotaReservationId is not null) { try { await _grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key(TeamId)).ReleaseAsync(quotaReservationId).ConfigureAwait(true); } catch { } }
            throw;
        }
        var applied = false;
        try
        {
            var receipt = await _state.PerformUpdate(s =>
            {
                var now = NowMs;
                Normalize(s, teamId, attachmentId, now);
                s.TeamId = teamId;
                s.AttachmentId = attachmentId;
                if (AttachmentTestHooks.BeforeFinalReservationCheck is { } beforeFinalCheck) beforeFinalCheck(s);
                var prior = s.ProcessedCommands.FirstOrDefault(p => string.Equals(p.CommandId, commandId, StringComparison.Ordinal));
                if (prior is not null)
                {
                    if (prior.Kind != "write" || !string.Equals(prior.Fingerprint, fingerprint, StringComparison.Ordinal)) throw AttachmentErrors.Fail("version_conflict", 409, "commandId already used with different request");
                    return new AttachmentWriteReceipt { Ok = true, Meta = CloneMeta(prior.Meta), Replayed = true, Unchanged = prior.Unchanged };
                }
                var exists = !string.IsNullOrEmpty(s.AttachmentId) && s.Version > 0;
                if (exists && request.ExpectedVersion.HasValue && request.ExpectedVersion.Value != s.Version) throw AttachmentErrors.Fail("version_conflict", 409, "expectedVersion mismatch");
                if (operation == "init" && exists) throw AttachmentErrors.Fail("version_conflict", 409, "attachment already exists");
                if (operation is "complete" or "add" && !exists) throw AttachmentErrors.Fail("not_found", 404, "attachment not found");
                if (exists && s.Status == "deleted") throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment is deleted");
                if (exists && priorState is not null && s.Version != priorState.Version) throw AttachmentErrors.Fail("version_conflict", 409, "attachment changed concurrently");
                if (exists && (operation is "upload" or "complete" or "add") && !string.Equals(s.TaskId, taskId, StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "owner task cannot change");
                if (unchanged)
                {
                    var meta = MetaOf(s);
                    StoreProcessed(s, commandId, fingerprint, "write", meta, true, now);
                    PruneProcessed(s);
                    return new AttachmentWriteReceipt { Ok = true, Meta = meta, Replayed = false, Unchanged = true };
                }
                if (needsContentWrite && (s.PendingUpload is null || s.PendingUpload.Version != newVersion || !string.Equals(s.PendingUpload.RelativePath, location.RelativePath, StringComparison.Ordinal) || !string.Equals(s.PendingUpload.UploadNonce ?? "", uploadNonce, StringComparison.Ordinal)))
                    throw AttachmentErrors.Fail("version_conflict", 409, "upload reservation missing or changed");
                if (AttachmentTestHooks.FailNextFinalCommit) { AttachmentTestHooks.FailNextFinalCommit = false; throw AttachmentErrors.Fail("injected_commit_failure", 500, "injected final commit failure", retryable: true); }
                s.TaskId = taskId;
                s.Name = name;
                s.Mime = mime;
                s.Size = contentBytes?.LongLength ?? request.Size;
                s.Sha256 = reqSha ?? "";
                s.Version = newVersion;
                s.Status = newStatus;
                if (newBlobRef is not null) s.BlobRef = newBlobRef;
                s.Tags = (resolvedTags?.Tags ?? priorState?.Tags.Select(t => new AttachmentTagRef { TagId = t.TagId, Label = t.Label }).ToList() ?? new List<AttachmentTagRef>()).Select(t => new AttachmentTagRefState { TagId = t.TagId, Label = t.Label }).ToList();
                s.UpdatedAtMs = now;
                if (string.IsNullOrEmpty(s.UploadedBySessionId)) s.UploadedBySessionId = actor.SessionId ?? "";
                if (string.IsNullOrEmpty(s.CreatedBy)) s.CreatedBy = AttachmentAuthority.MemberIdOf(team, actor) ?? actor.SessionId ?? "";
                s.L1Id = resolvedL1 ?? "";
                s.ContentRootRelative = pinnedRoot;
                s.RelativePath = location.RelativePath;
                s.OriginalName = name;
                s.SanitizedName = location.SanitizedName;
                if (operation != "init")
                {
                    s.QuotaReservationBytes = 0;
                    s.PendingUpload = null;
                    s.Versions ??= new List<AttachmentVersionRecord>();
                    foreach (var older in s.Versions.Where(v => v.Version != newVersion && v.Status == "ready")) { older.Status = "retired"; older.RetiredAtMs = now; }
                    var record = s.Versions.FirstOrDefault(v => v.Version == newVersion);
                    if (record is null) { record = new AttachmentVersionRecord { Version = newVersion }; s.Versions.Add(record); }
                    record.RelativePath = location.RelativePath; record.Size = s.Size; record.Sha256 = s.Sha256; record.OriginalName = name; record.SanitizedName = location.SanitizedName;
            record.CreatedAtMs = now; record.CreatedBy = s.CreatedBy; record.Status = newStatus; record.RetiredAtMs = 0; record.BlobRef = s.BlobRef;
            record.QuotaAccounted = false;
                    s.Versions.Sort((a, b) => a.Version.CompareTo(b.Version));
                }
                var draft = BuildEnvelope(s, eventType, now, Math.Max(1UL, s.NextLocalSeq), commandId, actor, team);
                CheckCapacity(s, draft);
                AppendEnvelopes(s, new[] { draft });
                var receiptMeta = MetaOf(s);
                StoreProcessed(s, commandId, fingerprint, "write", receiptMeta, false, now);
                PruneProcessed(s);
                applied = true;
                return new AttachmentWriteReceipt { Ok = true, Meta = receiptMeta, Replayed = false, Unchanged = false };
            }).ConfigureAwait(true);
            if (applied)
            {
                await AdjustUsageAsync(oldTagIds, newTagIds).ConfigureAwait(true);
            if (quotaReserved && quotaReservationId is not null)
            {
                try { await _grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key(TeamId)).CommitAsync(quotaReservationId).ConfigureAwait(true); quotaCommitted = true; } catch { }
            }
            if (quotaCommitted)
            {
                try
                {
                    await _state.PerformUpdate(s =>
                    {
                        var committedRecord = (s.Versions ?? new List<AttachmentVersionRecord>()).FirstOrDefault(v => v.Version == newVersion);
                        if (committedRecord is not null) committedRecord.QuotaAccounted = true;
                        return 0;
                    }).ConfigureAwait(true);
                }
                catch { }
            }
                await RefreshTestSnapshotAsync().ConfigureAwait(true);
            }
            else if (quotaReserved && quotaReservationId is not null) { try { await _grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key(TeamId)).ReleaseAsync(quotaReservationId).ConfigureAwait(true); } catch { } }
            return receipt;
        }
        catch
        {
            if (needsContentWrite) await ReleaseUploadReservationAsync(teamId, attachmentId, priorState, location, newVersion, uploadNonce).ConfigureAwait(true);
            if (quotaReserved && quotaReservationId is not null) { try { await _grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key(TeamId)).ReleaseAsync(quotaReservationId).ConfigureAwait(true); } catch { } }
            throw;
        }
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AttachmentWriteReceipt> UpdateTagsAsync(DiscussionActor actor, AttachmentTagsPatch request)
    {
        using var writeGuard = await EnterWriteGuardAsync().ConfigureAwait(true);
        if (request is null) throw AttachmentErrors.Fail("invalid_attachment", 400, "request required");
        if (request.ExpectedVersion < 1) throw AttachmentErrors.Fail("version_conflict", 409, "expectedVersion is required");
        var team = await LoadTeamAsync().ConfigureAwait(true);
        var priorState = await ReadStateAsync().ConfigureAwait(true);
        if (priorState is null) throw AttachmentErrors.Fail("not_found", 404, "attachment not found");
        AttachmentAuthority.RequireTagEditor(team, priorState, actor);
        if (priorState.Status == "deleted") throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment is deleted");
        var (_, offending) = AttachmentTagNormalizer.ValidateRawTags(request.Tags);
        if (offending.Count > 0) throw AttachmentErrors.Fail("invalid_tags", 422, "too many tags or label >32 Unicode code points or unknown tag not allowed", offending);
        var commandId = NormalizeCommandId(request.CommandId, "tcmd-");
        var fingerprint = AttachmentTagNormalizer.Sha256Hex(JsonSerializer.Serialize(new { kind = "tags", attachmentId = AttachmentId, expectedVersion = request.ExpectedVersion, tags = request.Tags }));
        var prior = priorState.ProcessedCommands.FirstOrDefault(p => string.Equals(p.CommandId, commandId, StringComparison.Ordinal));
        if (prior is not null)
        {
            if (prior.Kind != "tags" || !string.Equals(prior.Fingerprint, fingerprint, StringComparison.Ordinal)) throw AttachmentErrors.Fail("version_conflict", 409, "commandId already used with different request");
            return new AttachmentWriteReceipt { Ok = true, Meta = CloneMeta(prior.Meta), Replayed = true, Unchanged = prior.Unchanged };
        }
        if (request.ExpectedVersion != priorState.Version) throw AttachmentErrors.Fail("version_conflict", 409, "expectedVersion mismatch");
        var newVersion = priorState.Version + 1;
        var oldTagIds = priorState.Tags.Select(t => t.TagId).ToList();
        var placeholderTags = AttachmentTagNormalizer.ValidateRawTags(request.Tags).Labels.Select(l => new AttachmentTagRefState { TagId = new string('x', 64), Label = l }).ToList();
        var newTagIds = placeholderTags.Select(t => t.TagId).ToList();
        var candidate = CloneState(priorState, TeamId, AttachmentId);
        candidate.Version = newVersion;
        candidate.Tags = placeholderTags;
        candidate.UpdatedAtMs = NowMs;
        var preview = BuildEnvelope(candidate, OutboxEvents.AttachmentStatusChanged, candidate.UpdatedAtMs, Math.Max(1UL, candidate.NextLocalSeq), commandId, actor, team);
        CheckCapacity(candidate, preview);
        await EnsureDirectoryAsync().ConfigureAwait(true);
        await EnsureIndexedAsync(priorState.TaskId).ConfigureAwait(true);
                var resolved = await ResolveTagsAsync(team, request.Tags, true, commandId, priorState.Tags.Select(t => t.Label).ToList()).ConfigureAwait(true);
        candidate.Tags = resolved.Tags.Select(t => new AttachmentTagRefState { TagId = t.TagId, Label = t.Label }).ToList();
        newTagIds = candidate.Tags.Select(t => t.TagId).ToList();
        preview = BuildEnvelope(candidate, OutboxEvents.AttachmentStatusChanged, candidate.UpdatedAtMs, Math.Max(1UL, candidate.NextLocalSeq), commandId, actor, team);
        CheckCapacity(candidate, preview);
        var (teamId, attachmentId) = AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString());
        var applied = false;
        var receipt = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, attachmentId, now);
            var replay = s.ProcessedCommands.FirstOrDefault(p => string.Equals(p.CommandId, commandId, StringComparison.Ordinal));
            if (replay is not null)
            {
                if (replay.Kind != "tags" || !string.Equals(replay.Fingerprint, fingerprint, StringComparison.Ordinal)) throw AttachmentErrors.Fail("version_conflict", 409, "commandId already used with different request");
                return new AttachmentWriteReceipt { Ok = true, Meta = CloneMeta(replay.Meta), Replayed = true, Unchanged = replay.Unchanged };
            }
            if (s.Version != priorState.Version) throw AttachmentErrors.Fail("version_conflict", 409, "attachment changed concurrently");
            s.Version = newVersion;
            s.Tags = resolved.Tags.Select(t => new AttachmentTagRefState { TagId = t.TagId, Label = t.Label }).ToList();
            s.UpdatedAtMs = now;
            var draft = BuildEnvelope(s, OutboxEvents.AttachmentStatusChanged, now, Math.Max(1UL, s.NextLocalSeq), commandId, actor, team);
            CheckCapacity(s, draft);
            AppendEnvelopes(s, new[] { draft });
            var meta = MetaOf(s);
            StoreProcessed(s, commandId, fingerprint, "tags", meta, false, now);
            PruneProcessed(s);
            applied = true;
            return new AttachmentWriteReceipt { Ok = true, Meta = meta, Replayed = false, Unchanged = false };
        }).ConfigureAwait(true);
        if (applied)
        {
            await AdjustUsageAsync(oldTagIds, newTagIds).ConfigureAwait(true);
            await RefreshTestSnapshotAsync().ConfigureAwait(true);
        }
        return receipt;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AttachmentDeleteResult> DeleteAsync(DiscussionActor actor, AttachmentDeleteRequest request)
    {
        using var writeGuard = await EnterWriteGuardAsync().ConfigureAwait(true);
        var team = await LoadTeamAsync().ConfigureAwait(true);
        var priorState = await ReadStateAsync().ConfigureAwait(true);
        if (priorState is null) throw AttachmentErrors.Fail("not_found", 404, "attachment not found");
        AttachmentAuthority.RequireTagEditor(team, priorState, actor);
        var commandId = NormalizeCommandId(request?.CommandId, "delcmd-");
        var fingerprint = AttachmentTagNormalizer.Sha256Hex(JsonSerializer.Serialize(new { kind = "delete", attachmentId = AttachmentId, expectedVersion = request?.ExpectedVersion }));
        var prior = priorState.ProcessedCommands.FirstOrDefault(p => string.Equals(p.CommandId, commandId, StringComparison.Ordinal));
        if (prior is not null)
        {
            if (prior.Kind != "delete" || !string.Equals(prior.Fingerprint, fingerprint, StringComparison.Ordinal)) throw AttachmentErrors.Fail("version_conflict", 409, "commandId already used with different request");
            return new AttachmentDeleteResult { Ok = true, AttachmentId = AttachmentId, Status = prior.Meta.Status, Version = prior.Version > 0 ? prior.Version : prior.Meta.Version, Replayed = true, Unchanged = prior.Unchanged };
        }
        if (request?.ExpectedVersion is int expected && expected != priorState.Version) throw AttachmentErrors.Fail("version_conflict", 409, "expectedVersion mismatch");
        if (priorState.Status == "deleted") return new AttachmentDeleteResult { Ok = true, AttachmentId = AttachmentId, Status = "deleted", Version = priorState.Version, Unchanged = true };
        await EnsureDirectoryAsync().ConfigureAwait(true);
        await EnsureIndexedAsync(priorState.TaskId).ConfigureAwait(true);
        var newVersion = priorState.Version + 1;
        var candidate = CloneState(priorState, TeamId, AttachmentId);
        candidate.Version = newVersion;
        candidate.Status = "deleted";
        candidate.UpdatedAtMs = NowMs;
        var preview = BuildEnvelope(candidate, OutboxEvents.AttachmentStatusChanged, candidate.UpdatedAtMs, Math.Max(1UL, candidate.NextLocalSeq), commandId, actor, team);
        CheckCapacity(candidate, preview);
        var (teamId, attachmentId) = AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString());
        var applied = false;
        var result = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, attachmentId, now);
            if (s.Status == "deleted") return new AttachmentDeleteResult { Ok = true, AttachmentId = attachmentId, Status = "deleted", Version = s.Version, Unchanged = true };
            if (s.Version != priorState.Version) throw AttachmentErrors.Fail("version_conflict", 409, "attachment changed concurrently");
            s.Version = newVersion;
            s.Status = "deleted";
            s.UpdatedAtMs = now;
            var draft = BuildEnvelope(s, OutboxEvents.AttachmentStatusChanged, now, Math.Max(1UL, s.NextLocalSeq), commandId, actor, team);
            CheckCapacity(s, draft);
            AppendEnvelopes(s, new[] { draft });
            var meta = MetaOf(s);
            StoreProcessed(s, commandId, fingerprint, "delete", meta, false, now);
            PruneProcessed(s);
            applied = true;
            return new AttachmentDeleteResult { Ok = true, AttachmentId = attachmentId, Status = "deleted", Version = newVersion, Unchanged = false };
        }).ConfigureAwait(true);
        if (applied) await RefreshTestSnapshotAsync().ConfigureAwait(true);
        return result;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AttachmentGcResult> CollectGarbageAsync(DiscussionActor actor, bool dryRun = false)
    {
        using var writeGuard = await EnterWriteGuardAsync().ConfigureAwait(true);
        var team = await LoadTeamAsync().ConfigureAwait(true);
        var state = await ReadStateAsync().ConfigureAwait(true);
        if (state is null) return new AttachmentGcResult { DryRun = dryRun, NowMs = NowMs };
        AttachmentAuthority.RequireTagEditor(team, state, actor);
        var now = NowMs;
        var options = _blobs.Options;
        var result = new AttachmentGcResult { DryRun = dryRun, NowMs = now };
        if (state.Status is "quarantined" or "recovery_needed")
        {
            foreach (var version in state.Versions ?? new List<AttachmentVersionRecord>())
            {
                if (string.IsNullOrEmpty(version.RelativePath)) continue;
                result.KeptRefs.Add(string.IsNullOrEmpty(version.BlobRef) ? _blobs.LogicalRef(TeamId, AttachmentId, version.Version, version.Sha256) : version.BlobRef);
            }
            if ((state.Versions ?? new List<AttachmentVersionRecord>()).Count == 0)
                foreach (var reference in _blobs.ListLegacy(TeamId, AttachmentId)) result.KeptRefs.Add(reference);
            return result;
        }
        if (state.Versions is not { Count: > 0 })
        {
            foreach (var reference in _blobs.ListLegacy(TeamId, AttachmentId)) result.KeptRefs.Add(reference);
            return result;
        }
        var pinned = string.IsNullOrEmpty(state.ContentRootRelative) ? null : state.ContentRootRelative;
        var protectedPath = state.Status is "ready" or "uploading" ? state.RelativePath : "";
        var versions = state.Versions.OrderBy(v => v.Version).ToList();
        var latest = new HashSet<int>(versions.OrderByDescending(v => v.Version).Take(Math.Max(0, options.RetainVersions)).Select(v => v.Version));
        var cutoff = now - (long)options.RetainWindow.TotalMilliseconds;
        var graceMs = (long)options.GcGrace.TotalMilliseconds;
        var toMark = new List<int>();
        var toMove = new List<AttachmentVersionRecord>();
        foreach (var version in versions)
        {
            if (string.IsNullOrEmpty(version.RelativePath)) continue;
            var logical = string.IsNullOrEmpty(version.BlobRef) ? _blobs.LogicalRef(TeamId, AttachmentId, version.Version, version.Sha256) : version.BlobRef;
            if (version.Status is "quarantined" or "recovery_needed") { result.KeptRefs.Add(logical); continue; }
            if (version.Status == "gc_pending")
            {
                if (version.GcGraceUntilMs <= now) { if (dryRun) result.DeletedRefs.Add(logical); else toMove.Add(version); }
                else { result.PendingRefs.Add(logical); result.KeptRefs.Add(logical); }
                continue;
            }
            if (!string.IsNullOrEmpty(protectedPath) && string.Equals(version.RelativePath, protectedPath, StringComparison.Ordinal)) { result.KeptRefs.Add(logical); continue; }
            var eligible = state.Status == "deleted" || (!latest.Contains(version.Version) && version.CreatedAtMs <= cutoff);
            if (!eligible) { result.KeptRefs.Add(logical); continue; }
            if (dryRun) result.DeletedRefs.Add(logical);
            else { toMark.Add(version.Version); result.PendingRefs.Add(logical); result.KeptRefs.Add(logical); }
        }
        if (dryRun || (toMark.Count == 0 && toMove.Count == 0)) return result;
        var runId = "gc-" + now + "-" + Guid.NewGuid().ToString("N")[..8];
        result.RunId = runId;
        if (toMark.Count > 0)
        {
            await _state.PerformUpdate(s =>
            {
                foreach (var v in s.Versions ?? new List<AttachmentVersionRecord>())
                {
                    if (toMark.Contains(v.Version) && (v.Status == "retired" || v.Status == "ready")) { v.Status = "gc_pending"; v.GcPendingSinceMs = now; v.GcGraceUntilMs = now + graceMs; }
                }
                s.UpdatedAtMs = now;
                return 0;
            }).ConfigureAwait(true);
        }
        var quarantineStore = new AttachmentQuarantineStore(_registryProvider, options);
        var moved = new List<(AttachmentVersionRecord Version, string Logical)>();
        var quota = _grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key(TeamId));
        foreach (var version in toMove)
        {
            var logical = string.IsNullOrEmpty(version.BlobRef) ? _blobs.LogicalRef(TeamId, AttachmentId, version.Version, version.Sha256) : version.BlobRef;
            var location = new AttachmentStorageLocation
            {
                TeamId = TeamId, AttachmentId = AttachmentId, TaskId = state.TaskId, L1Id = state.L1Id, Version = version.Version, RelativePath = version.RelativePath,
                ContentRootRelative = pinned ?? "", FileName = Path.GetFileName(version.RelativePath.Replace('/', Path.DirectorySeparatorChar)), OriginalName = version.OriginalName, SanitizedName = version.SanitizedName,
            };
            try
            {
                await quarantineStore.MoveAttachmentAsync(TeamId, pinned, runId, location, version.Sha256, version.Size, state.L1Id, state.TaskId, logical, version.CreatedAtMs, now, "gc_history").ConfigureAwait(true);
                moved.Add((version, logical));
            }
            catch (Exception ex)
            {
                var error = AttachmentErrors.Find(ex);
                if (error is not null && (error.Code == "quarantine_limit_exceeded" || error.Code == "attachment_missing")) { result.KeptRefs.Add(logical); continue; }
                throw;
            }
        }
        if (moved.Count > 0)
        {
            var movedVersions = new HashSet<int>(moved.Select(m => m.Version.Version));
            await _state.PerformUpdate(s =>
            {
                foreach (var v in s.Versions ?? new List<AttachmentVersionRecord>())
                {
                    if (!movedVersions.Contains(v.Version)) continue;
                    v.Status = "quarantined"; v.QuarantinedAtMs = now; v.GcRunId = runId; v.QuarantineRelativePath = "_quarantine/gc/" + runId + "/files/" + v.RelativePath;
                }
                s.UpdatedAtMs = now;
                return 0;
            }).ConfigureAwait(true);
            foreach (var item in moved)
            {
                result.QuarantinedRefs.Add(item.Logical);
                result.DeletedRefs.Add(item.Logical);
                if (item.Version.QuotaAccounted) { try { await quota.ReleaseUsageAsync(string.IsNullOrEmpty(state.L1Id) ? "_root" : state.L1Id, item.Version.Size, 1).ConfigureAwait(true); } catch { } }
            }
        }
        return result;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AttachmentMigrationApplyResult> ApplyMigrationAsync(DiscussionActor actor, AttachmentMigrationApplyRequest request)
    {
        AttachmentAuthority.RequireMaintenance(actor);
        if (request is null) throw AttachmentErrors.Fail("invalid_attachment", 400, "migration request required");
        var (teamId, attachmentId) = AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString());
        if (!string.Equals(request.TeamId, teamId, StringComparison.Ordinal) || !string.Equals(request.AttachmentId, attachmentId, StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "migration request scope mismatch");
        var pinned = _blobs.ResolveContentRootRelative(teamId, string.IsNullOrEmpty(request.ContentRootRelative) ? null : request.ContentRootRelative);
        _ = _blobs.ResolvePhysicalPath(teamId, request.TargetRelativePath, pinned);
        if (!string.IsNullOrEmpty(request.L1Id)) AttachmentL1Resolver.ValidateSegment(request.L1Id, "l1");
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, attachmentId, now);
            if (string.IsNullOrEmpty(s.AttachmentId)) return new AttachmentMigrationApplyResult { Status = "not_found" };
            if (s.Version != request.ExpectedVersion || !string.Equals(s.Sha256, request.ExpectedSha256, StringComparison.Ordinal) || s.Size != request.ExpectedSize || !string.Equals(s.BlobRef, request.ExpectedBlobRef, StringComparison.Ordinal))
                return new AttachmentMigrationApplyResult { Status = "stale", Version = s.Version, RelativePath = s.RelativePath ?? "", MigratedAtMs = s.MigratedAtMs };
            if (!string.IsNullOrEmpty(s.RelativePath))
            {
                if (s.MigratedAtMs > 0 && string.Equals(s.RelativePath, request.TargetRelativePath, StringComparison.Ordinal) && string.Equals(s.L1Id ?? "", request.L1Id ?? "", StringComparison.Ordinal) && string.Equals(s.ContentRootRelative ?? "", pinned, StringComparison.Ordinal))
                    return new AttachmentMigrationApplyResult { Status = "already_migrated", Version = s.Version, RelativePath = s.RelativePath, MigratedAtMs = s.MigratedAtMs, UpdatedAtMs = s.UpdatedAtMs };
                return new AttachmentMigrationApplyResult { Status = "stale", Version = s.Version, RelativePath = s.RelativePath, MigratedAtMs = s.MigratedAtMs };
            }
            if (s.Status != "ready") return new AttachmentMigrationApplyResult { Status = "stale", Version = s.Version, RelativePath = "", MigratedAtMs = s.MigratedAtMs };
            var parts = request.TargetRelativePath.Split('/');
            var fileNamePrefix = attachmentId + "__v" + s.Version.ToString(System.Globalization.CultureInfo.InvariantCulture) + "__";
            var l1 = request.L1Id ?? "";
            var shapeValid = l1.Length == 0
                ? string.IsNullOrEmpty(s.TaskId) && parts.Length == 4 && parts[0] == "_root" && parts[1] == "attachments" && parts[2] == "team" && parts[3].StartsWith(fileNamePrefix, StringComparison.Ordinal)
                : !string.IsNullOrEmpty(s.TaskId) && parts.Length == 4 && parts[0] == l1 && parts[1] == "attachments" && parts[2] == s.TaskId && parts[3].StartsWith(fileNamePrefix, StringComparison.Ordinal);
            if (!shapeValid) throw AttachmentErrors.Fail("invalid_attachment", 400, "migration target does not match attachment ownership and version");
            s.L1Id = request.L1Id ?? "";
            s.RelativePath = request.TargetRelativePath;
            s.SanitizedName = request.SanitizedName ?? "";
            s.OriginalName = string.IsNullOrEmpty(s.OriginalName) ? (request.OriginalName ?? s.Name ?? "") : s.OriginalName;
            s.ContentRootRelative = pinned;
            s.MigratedAtMs = request.AppliedAtMs > 0 ? request.AppliedAtMs : now;
            s.MigratedVersion = s.Version;
            s.MigratedSha256 = s.Sha256 ?? "";
            s.MigratedBlobRef = s.BlobRef ?? "";
            s.UpdatedAtMs = now;
            s.Versions ??= new List<AttachmentVersionRecord>();
            var record = s.Versions.FirstOrDefault(v => v.Version == s.Version);
            if (record is null) { record = new AttachmentVersionRecord { Version = s.Version }; s.Versions.Add(record); }
            record.RelativePath = request.TargetRelativePath;
            record.Size = s.Size;
            record.Sha256 = s.Sha256;
            record.OriginalName = s.OriginalName;
            record.SanitizedName = s.SanitizedName;
            record.CreatedAtMs = record.CreatedAtMs > 0 ? record.CreatedAtMs : (request.OriginalCreatedAtMs > 0 ? request.OriginalCreatedAtMs : s.CreatedAtMs);
            record.CreatedBy = string.IsNullOrEmpty(record.CreatedBy) ? (string.IsNullOrEmpty(s.CreatedBy) ? (request.OriginalCreatedBy ?? "") : s.CreatedBy) : record.CreatedBy;
            record.Status = "ready";
            record.RetiredAtMs = 0;
            record.BlobRef = s.BlobRef;
            record.QuotaAccounted = request.QuotaAccounted;
            s.Versions.Sort((a, b) => a.Version.CompareTo(b.Version));
            return new AttachmentMigrationApplyResult { Status = "applied", Version = s.Version, RelativePath = s.RelativePath, MigratedAtMs = s.MigratedAtMs, UpdatedAtMs = s.UpdatedAtMs };
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AttachmentMaintenanceStatusResult> ApplyMaintenanceStatusAsync(DiscussionActor actor, AttachmentMaintenanceStatusRequest request)
    {
        AttachmentAuthority.RequireMaintenance(actor);
        if (request is null) throw AttachmentErrors.Fail("invalid_attachment", 400, "maintenance status request required");
        if (request.NewStatus is not ("quarantined" or "recovery_needed")) throw AttachmentErrors.Fail("invalid_attachment", 400, "maintenance status is invalid");
        var (teamId, attachmentId) = AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString());
        if (!string.Equals(request.TeamId, teamId, StringComparison.Ordinal) || !string.Equals(request.AttachmentId, attachmentId, StringComparison.Ordinal)) throw AttachmentErrors.Fail("invalid_attachment", 400, "maintenance request scope mismatch");
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, attachmentId, now);
            if (string.IsNullOrEmpty(s.AttachmentId)) return new AttachmentMaintenanceStatusResult { Status = "not_found" };
            if (s.Version != request.ExpectedVersion || !string.Equals(s.Sha256, request.ExpectedSha256, StringComparison.Ordinal) || s.Size != request.ExpectedSize
                || !string.Equals(s.RelativePath ?? "", request.ExpectedRelativePath ?? "", StringComparison.Ordinal) || !string.Equals(s.BlobRef ?? "", request.ExpectedBlobRef ?? "", StringComparison.Ordinal))
                return new AttachmentMaintenanceStatusResult { Status = "stale", Version = s.Version };
            if (s.Status == request.NewStatus) return new AttachmentMaintenanceStatusResult { Unchanged = true, Status = s.Status, Version = s.Version, QuarantineReason = s.QuarantineReason ?? "" };
            if (s.Status != "ready") return new AttachmentMaintenanceStatusResult { Unchanged = true, Status = s.Status, Version = s.Version, QuarantineReason = s.QuarantineReason ?? "" };
            s.Status = request.NewStatus;
            s.QuarantineReason = request.Reason ?? "";
            s.UpdatedAtMs = request.AppliedAtMs > 0 ? request.AppliedAtMs : now;
            return new AttachmentMaintenanceStatusResult { Applied = true, Status = s.Status, Version = s.Version, QuarantineReason = s.QuarantineReason };
        }).ConfigureAwait(true);
    }

    private async Task<IDisposable?> EnterWriteGuardAsync()
    {
        if (_services.GetService(typeof(TeamOpsBarrier)) is not TeamOpsBarrier barrier) return null;
        try { return await barrier.EnterWriteAsync(TeamId, TeamOpsLimits.DefaultBarrierTimeoutMs).ConfigureAwait(true); }
        catch (TeamOpsException ex) { throw AttachmentErrors.Fail(ex.Code, ex.HttpStatus, ex.Message, retryable: ex.Retryable); }
    }
    private async Task RefreshTestSnapshotAsync()
    {
        if (!AttachmentTestHooks.AllowDirectRead) return;
        var (teamId, attachmentId) = AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString());
        var snapshot = await _state.PerformRead(s =>
        {
            var state = s ?? new AttachmentState();
            Normalize(state, teamId, attachmentId, NowMs);
            return SnapshotOf(state, SourceGrainKey, StreamId);
        }).ConfigureAwait(true);
        AttachmentTestHooks.TestSnapshots[SourceGrainKey] = snapshot;
    }

    private static OutboxSourceCommittedSnapshot SnapshotOf(AttachmentState state, string sourceGrainKey, string streamId) => new()
    {
        SourceGrainKey = sourceGrainKey, StreamId = streamId, Generation = state.OutboxGeneration, OutboxBytes = state.OutboxBytes,
        NextLocalSeq = Math.Max(1, state.NextLocalSeq), LastAckedBatchGeneration = state.LastAckedBatchGeneration,
        Entries = (state.Outbox ?? new List<OutboxEnvelope>()).Select(OutboxEnvelopeFactory.CloneEnvelope).ToList(),
        RecentAckedBatches = state.RecentAckedBatches ?? new List<AckedOutboxBatch>(),
    };

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync()
    {
        var (teamId, attachmentId) = AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString());
        return await _state.PerformRead(s =>
        {
            var state = s ?? new AttachmentState();
            Normalize(state, teamId, attachmentId, NowMs);
            return SnapshotOf(state, SourceGrainKey, StreamId);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes)
    {
        OutboxSourceCommittedSnapshot? snapshot = null;
        var reader = _outboxReader?.Reader;
        if (reader is not null)
        {
            try { snapshot = await _state.PerformRead(s => { var state = s ?? new AttachmentState(); Normalize(state, TeamId, AttachmentId, NowMs); return SnapshotOf(state, SourceGrainKey, StreamId); }).ConfigureAwait(true); }
            catch (Exception ex) when (ex is not OutboxContractException) { throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed snapshot reader failed", retryable: true, details: "reader_failed", retryAfterMs: 1000, inner: ex); }
            if (snapshot is null) throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot is rebuilding", retryable: true, details: "snapshot_absent", retryAfterMs: 1000);
        }
        else if (AttachmentTestHooks.AllowDirectRead)
        {
            snapshot = AttachmentTestHooks.TestSnapshots.TryGetValue(SourceGrainKey, out var cached)
                ? cached
                : new OutboxSourceCommittedSnapshot { SourceGrainKey = SourceGrainKey, StreamId = StreamId, Generation = 0, OutboxBytes = 0, NextLocalSeq = 1, Entries = new List<OutboxEnvelope>(), RecentAckedBatches = new List<AckedOutboxBatch>() };
        }
        else throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot reader is not available", retryable: true, details: "reader_absent", retryAfterMs: 1000);
        if (!string.Equals(snapshot.SourceGrainKey, SourceGrainKey, StringComparison.Ordinal) || !string.Equals(snapshot.StreamId, StreamId, StringComparison.Ordinal)) throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "committed snapshot source/stream mismatch");
        var batch = OutboxStateOps.TakeSnapshot(snapshot.Entries ?? new List<OutboxEnvelope>(), SourceGrainKey, StreamId, leaseId, maxEvents, maxBytes, snapshot.Generation);
        RememberIssued(batch);
        return batch;
    }

    private void RememberIssued(OutboxBatch batch)
    {
        if (batch.IsEmpty) return;
        _issuedBatches[batch.BatchId] = new DiscussionIssuedOutboxBatch { BatchId = batch.BatchId, LeaseId = batch.LeaseId, Generation = batch.Generation, Entries = batch.Entries.Select(e => new AckedOutboxEntry { EventId = e.EventId, LocalSeq = e.LocalSeq, PayloadHash = e.PayloadHash }).ToList() };
        if (_issuedBatches.Count > OutboxRules.MaxRecentAckedBatches) _issuedBatches.Remove(_issuedBatches.Keys.First());
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null)
    {
        var (teamId, attachmentId) = AttachmentKeys.ParseAttachmentKey(this.GetPrimaryKeyString());
        var ack = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId, attachmentId, now);
            s.TeamId = teamId;
            s.AttachmentId = attachmentId;
            _issuedBatches.TryGetValue(batchId ?? "", out var issued);
            var plan = OutboxStateOps.ComputeAck(s.Outbox ?? new List<OutboxEnvelope>(), s.OutboxBytes, s.OutboxGeneration, s.LastAckedBatchGeneration, s.RecentAckedBatches, SourceGrainKey, StreamId, batchId ?? "", receipts, payloadHashes, generation, leaseId, now, issued);
            if (!plan.Mutated) return plan.Result;
            s.Outbox = plan.Remaining;
            s.OutboxBytes = plan.OutboxBytes;
            s.OutboxGeneration = plan.OutboxGeneration;
            s.LastAckedBatchGeneration = plan.LastAckedBatchGeneration;
            s.RecentAckedBatches = plan.RecentAckedBatches;
            s.UpdatedAtMs = now;
            return plan.Result;
        }).ConfigureAwait(true);
        await RefreshTestSnapshotAsync().ConfigureAwait(true);
        return ack;
    }
}

public sealed class AttachmentTagGrain : Grain, IAttachmentTagGrain
{
    private readonly ITransactionalState<AttachmentTagState> _state;
    private readonly IGrainFactory _grains;
    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());
    private static long NowMs => AttachmentTestHooks.NowMsOverride ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public AttachmentTagGrain([TransactionalState("attachmentTags")] ITransactionalState<AttachmentTagState> state, IGrainFactory grains) { _state = state; _grains = grains; }

    private static void Normalize(AttachmentTagState state, string teamId)
    {
        state.TeamId = teamId;
        state.Tags ??= new List<AttachmentTagEntryState>();
        foreach (var tag in state.Tags) tag.Aliases ??= new List<string>();
    }

    private Task<TeamState> LoadTeamAsync() => AttachmentAuthority.LoadTeamAsync(_grains, TeamId);

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<AttachmentTagResolveResult> ResolveAsync(DiscussionActor actor, AttachmentTagResolveRequest request)
    {
        AttachmentAuthority.EnsureActor(actor);
        if (actor.ActorKind != "system") throw AttachmentErrors.Fail("forbidden", 403, "tag vocabulary is internal");
        request ??= new AttachmentTagResolveRequest();
        var teamId = TeamId;
        var (labels, basicOffending) = AttachmentTagNormalizer.ValidateRawTags(request.RawTags);
        if (basicOffending.Count > 0) return new AttachmentTagResolveResult { Ok = false, OffendingTags = basicOffending, Version = (await _state.PerformRead(s => s?.Version ?? 0).ConfigureAwait(true)) };
        return await _state.PerformUpdate(s =>
        {
            Normalize(s, teamId);
            s.TeamId = teamId;
            var result = new AttachmentTagResolveResult { Ok = true, Version = s.Version };
            foreach (var label in labels)
            {
                var key = AttachmentTagNormalizer.KeyOf(label);
                var entry = s.Tags.FirstOrDefault(t => string.Equals(t.NormalizedKey, key, StringComparison.Ordinal) || string.Equals(t.TagId, label, StringComparison.Ordinal) || (t.Aliases ?? new List<string>()).Any(a => string.Equals(AttachmentTagNormalizer.KeyOf(a), key, StringComparison.Ordinal)));
                if (entry is null)
                {
                    if (!request.AllowNewTags) { result.OffendingTags.Add(label); continue; }
                    if (s.Tags.Count >= AttachmentRules.MaxTagEntries) { result.OffendingTags.Add(label); continue; }
                    var id = AttachmentTagNormalizer.NewTagId(key);
                    if (s.Tags.Any(t => string.Equals(t.TagId, id, StringComparison.Ordinal))) id = "tag-" + Guid.NewGuid().ToString("N").Substring(0, 12);
                    entry = new AttachmentTagEntryState { TagId = id, Label = label, NormalizedKey = key, Aliases = new List<string>(), UsageCount = 0, UpdatedAtMs = NowMs };
                    s.Tags.Add(entry);
                    s.Version += 1;
                    result.CreatedTagIds.Add(id);
                }
                result.Tags.Add(new AttachmentTagRef { TagId = entry.TagId, Label = entry.Label });
            }
            if (result.OffendingTags.Count > 0) { result.Ok = false; result.Tags = new List<AttachmentTagRef>(); }
            result.Version = s.Version;
            return result;
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<int> ApplyUsageAsync(DiscussionActor actor, AttachmentUsageAdjustment adjustment)
    {
        AttachmentAuthority.EnsureActor(actor);
        if (actor.ActorKind != "system") throw AttachmentErrors.Fail("forbidden", 403, "tag vocabulary is internal");
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            Normalize(s, teamId);
            s.TeamId = teamId;
            var changed = false;
            foreach (var id in adjustment.RemovedTagIds ?? new List<string>())
            {
                var entry = s.Tags.FirstOrDefault(t => string.Equals(t.TagId, id, StringComparison.Ordinal));
                if (entry is null || entry.UsageCount <= 0) continue;
                entry.UsageCount -= 1;
                entry.UpdatedAtMs = now;
                changed = true;
            }
            foreach (var id in adjustment.AddedTagIds ?? new List<string>())
            {
                var entry = s.Tags.FirstOrDefault(t => string.Equals(t.TagId, id, StringComparison.Ordinal));
                if (entry is null) continue;
                entry.UsageCount += 1;
                entry.UpdatedAtMs = now;
                changed = true;
            }
            if (changed) s.Version += 1;
            return s.Version;
        }).ConfigureAwait(true);
    }

    private async Task<AttachmentTagSuggestionResult> SuggestionsAsync(DiscussionActor actor, string? q, int limit)
    {
        var team = await LoadTeamAsync().ConfigureAwait(true);
        AttachmentAuthority.RequireReader(team, actor);
        var library = TeamSettingsPolicy.ResolveAttachmentTagLibrary(team.ConfigValues);
        var query = (q ?? "").Trim();
        if (AttachmentTagNormalizer.CpLen(query) > 64) throw AttachmentErrors.Fail("invalid_attachment", 400, "q too long");
        if (limit < 1 || limit > 50) throw AttachmentErrors.Fail("invalid_attachment", 400, "limit must be 1..50");
        return await _state.PerformRead(s =>
        {
            var state = s ?? new AttachmentTagState();
            var existing = state.Tags ?? new List<AttachmentTagEntryState>();
            IEnumerable<AttachmentTagEntryState> tags = existing;
            if (library.Explicit)
            {
                var allowedKeys = library.AllowedLabels.Select(AttachmentTagNormalizer.KeyOf).ToHashSet(StringComparer.Ordinal);
                tags = tags.Where(t => allowedKeys.Contains(t.NormalizedKey));
            }
            if (query.Length > 0)
            {
                var qLower = query.ToLowerInvariant();
                tags = tags.Where(t => t.Label.ToLowerInvariant().Contains(qLower, StringComparison.Ordinal) || t.NormalizedKey.Contains(AttachmentTagNormalizer.KeyOf(query), StringComparison.Ordinal) || t.TagId.ToLowerInvariant().Contains(qLower, StringComparison.Ordinal));
            }
            var items = tags.OrderByDescending(t => t.UsageCount).ThenBy(t => t.NormalizedKey, StringComparer.Ordinal).ThenBy(t => t.TagId, StringComparer.Ordinal).Take(limit).Select(t => new AttachmentTagRef { TagId = t.TagId, Label = t.Label }).ToList();
            if (library.Explicit)
            {
                var present = items.Select(t => AttachmentTagNormalizer.KeyOf(t.Label)).ToHashSet(StringComparer.Ordinal);
                var qLower = query.ToLowerInvariant();
                foreach (var label in library.AllowedLabels)
                {
                    if (items.Count >= limit) break;
                    var key = AttachmentTagNormalizer.KeyOf(label);
                    if (!present.Add(key)) continue;
                    var entry = existing.FirstOrDefault(t => string.Equals(t.NormalizedKey, key, StringComparison.Ordinal));
                    var display = entry?.Label ?? label;
                    var tagId = entry?.TagId ?? AttachmentTagNormalizer.NewTagId(key);
                    if (query.Length > 0 && !display.ToLowerInvariant().Contains(qLower) && !key.Contains(AttachmentTagNormalizer.KeyOf(query), StringComparison.Ordinal) && !tagId.ToLowerInvariant().Contains(qLower)) continue;
                    items.Add(new AttachmentTagRef { TagId = tagId, Label = display });
                }
            }
            return new AttachmentTagSuggestionResult { Items = items, Version = state.Version };
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public Task<AttachmentTagSuggestionResult> SuggestAsync(DiscussionActor actor, string? q, int limit) => SuggestionsAsync(actor, q, limit);
}

public static class LegacyAttachmentTagInventory
{
    public static LegacyTagInventory ReadOnlyInventory(TeamRegistry registry, string teamId)
    {
        if (registry is null || !registry.TryGet(teamId, out var registration) || string.IsNullOrWhiteSpace(registration.WorkspaceRoot)) return new LegacyTagInventory { Found = false, ReadOnly = true, Imported = false };
        var root = Path.GetFullPath(registration.WorkspaceRoot);
        var candidates = new[] { Path.Combine(root, ".moss-team", "moss-team-workflow.json"), Path.Combine(root, "moss-team-workflow.json") };
        var path = candidates.FirstOrDefault(File.Exists);
        if (path is null) return new LegacyTagInventory { Found = false, ReadOnly = true, Imported = false };
        var result = new LegacyTagInventory { Found = true, SourcePath = path, ReadOnly = true, Imported = false };
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            if (doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("attachmentTagLibrary", out var arr) && arr.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in arr.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.String) continue;
                    var label = (item.GetString() ?? "").Trim();
                    if (label.Length > 0) result.RawTags.Add(label);
                }
            }
        }
        catch { }
        return result;
    }
}
