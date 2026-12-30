namespace DshMossTeam.Platform;

public enum AttachmentStorageMode
{
    Legacy = 0,
    Dual = 1,
    New = 2,
}

public sealed record AttachmentStorageReadTarget(string RelativePath, string BlobRef, string Sha256, long Size, string? ContentRootRelative, long MigratedAtMs, int MigratedVersion, int Version, string MigratedSha256, string MigratedBlobRef)
{
    public bool IsMigratedCurrent =>
        MigratedAtMs > 0 && (
            (!string.IsNullOrEmpty(MigratedBlobRef) && string.Equals(MigratedBlobRef, BlobRef, StringComparison.Ordinal))
            || (string.IsNullOrEmpty(MigratedBlobRef) && MigratedVersion > 0 && MigratedVersion == Version));
}

public static class AttachmentUploadReservationRules
{
    public static bool Matches(AttachmentPendingUpload? pending, int version, string relativePath, string uploadNonce)
    {
        if (pending is null) return false;
        if (pending.Version != version || !string.Equals(pending.RelativePath, relativePath, StringComparison.Ordinal)) return false;
        if (!string.Equals(pending.UploadNonce ?? "", uploadNonce ?? "", StringComparison.Ordinal)) return false;
        return true;
    }

    public static bool CanResetFirstUpload(AttachmentState state, bool ownsReservation)
    {
        if (state.Version != 1 || !string.Equals(state.Status, "uploading", StringComparison.Ordinal) || !string.IsNullOrEmpty(state.BlobRef)) return false;
        if (state.Versions is { Count: > 0 }) return false;
        if (ownsReservation) return true;
        return state.PendingUpload is null && state.QuotaReservationBytes == 0;
    }
}

public static class AttachmentStoragePolicy
{
    private static volatile AttachmentStorageMode mode = ReadEnvironment();

    public static AttachmentStorageMode Mode
    {
        get => mode;
        set => mode = value;
    }

    public static string EnvironmentVariable => "MOSS_TEAM_ATTACHMENT_STORAGE_MODE";

    private static AttachmentStorageMode ReadEnvironment()
    {
        var raw = Environment.GetEnvironmentVariable(EnvironmentVariable);
        return Enum.TryParse<AttachmentStorageMode>(raw, ignoreCase: true, out var parsed) ? parsed : AttachmentStorageMode.Legacy;
    }

    public static void ResetFromEnvironment() => mode = ReadEnvironment();
}

public static class AttachmentStorageReadRouter
{
    private static bool HasLegacyReference(AttachmentStorageReadTarget target) => !string.IsNullOrEmpty(target.BlobRef) && target.BlobRef.StartsWith(AttachmentRules.BlobRefPrefix, StringComparison.Ordinal);

    public static async Task<byte[]> ReadBytesAsync(FileAttachmentBlobStore store, string teamId, AttachmentStorageReadTarget target, CancellationToken ct = default)
    {
        var mode = AttachmentStoragePolicy.Mode;
        var pinned = string.IsNullOrEmpty(target.ContentRootRelative) ? null : target.ContentRootRelative;
        if (mode == AttachmentStorageMode.New)
        {
            if (string.IsNullOrEmpty(target.RelativePath))
                throw AttachmentErrors.Fail("attachment_missing", 410, "attachment is not in the new storage layout and storage mode is new-only");
            return await store.ReadAsync(teamId, target.RelativePath, target.Sha256, target.Size, pinned, ct).ConfigureAwait(false);
        }
        if (mode == AttachmentStorageMode.Dual && !string.IsNullOrEmpty(target.RelativePath))
        {
            if (target.IsMigratedCurrent)
            {
                if (!HasLegacyReference(target)) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "dual-read legacy copy reference is missing for a migrated attachment");
                await VerifyDualLegacyAsync(store, teamId, target, ct).ConfigureAwait(false);
            }
            return await store.ReadAsync(teamId, target.RelativePath, target.Sha256, target.Size, pinned, ct).ConfigureAwait(false);
        }
        if (mode == AttachmentStorageMode.Legacy && target.IsMigratedCurrent && HasLegacyReference(target))
        {
            var legacyBytes = await store.ReadLegacyAsync(teamId, target.BlobRef, target.Sha256, target.Size, ct).ConfigureAwait(false);
            if (legacyBytes is null) throw AttachmentErrors.Fail("attachment_missing", 410, "legacy attachment blob missing");
            return legacyBytes;
        }
        if (!string.IsNullOrEmpty(target.RelativePath))
            return await store.ReadAsync(teamId, target.RelativePath, target.Sha256, target.Size, pinned, ct).ConfigureAwait(false);
        if (!HasLegacyReference(target)) throw AttachmentErrors.Fail("attachment_missing", 410, "attachment blob missing");
        var bytes = await store.ReadLegacyAsync(teamId, target.BlobRef, target.Sha256, target.Size, ct).ConfigureAwait(false);
        if (bytes is null) throw AttachmentErrors.Fail("attachment_missing", 410, "legacy attachment blob missing");
        return bytes;
    }

    public static async Task<VerifiedAttachmentFile> OpenVerifiedAsync(FileAttachmentBlobStore store, string teamId, AttachmentStorageReadTarget target, CancellationToken ct = default)
    {
        var mode = AttachmentStoragePolicy.Mode;
        var pinned = string.IsNullOrEmpty(target.ContentRootRelative) ? null : target.ContentRootRelative;
        if (mode == AttachmentStorageMode.New)
        {
            if (string.IsNullOrEmpty(target.RelativePath))
                throw AttachmentErrors.Fail("attachment_missing", 410, "attachment is not in the new storage layout and storage mode is new-only");
            return await store.OpenVerifiedAsync(teamId, target.RelativePath, target.Sha256, target.Size, pinned, ct).ConfigureAwait(false);
        }
        if (mode == AttachmentStorageMode.Dual && !string.IsNullOrEmpty(target.RelativePath))
        {
            var verified = await store.OpenVerifiedAsync(teamId, target.RelativePath, target.Sha256, target.Size, pinned, ct).ConfigureAwait(false);
            try
            {
                if (target.IsMigratedCurrent)
                {
                    if (!HasLegacyReference(target)) throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "dual-read legacy copy reference is missing for a migrated attachment");
                    await VerifyDualLegacyAsync(store, teamId, target, ct).ConfigureAwait(false);
                }
                return verified;
            }
            catch
            {
                await verified.DisposeAsync().ConfigureAwait(false);
                throw;
            }
        }
        if (mode == AttachmentStorageMode.Legacy && target.IsMigratedCurrent && HasLegacyReference(target))
        {
            var bytes = await store.ReadLegacyAsync(teamId, target.BlobRef, target.Sha256, target.Size, ct).ConfigureAwait(false);
            if (bytes is null) throw AttachmentErrors.Fail("attachment_missing", 410, "legacy attachment blob missing");
            return VerifiedAttachmentFile.FromBuffer(bytes, target.Sha256, target.RelativePath, pinned ?? target.ContentRootRelative ?? "");
        }
        if (!string.IsNullOrEmpty(target.RelativePath))
            return await store.OpenVerifiedAsync(teamId, target.RelativePath, target.Sha256, target.Size, pinned, ct).ConfigureAwait(false);
        if (!HasLegacyReference(target)) throw AttachmentErrors.Fail("attachment_missing", 410, "attachment blob missing");
        var legacy = await store.ReadLegacyAsync(teamId, target.BlobRef, target.Sha256, target.Size, ct).ConfigureAwait(false);
        if (legacy is null) throw AttachmentErrors.Fail("attachment_missing", 410, "legacy attachment blob missing");
        return VerifiedAttachmentFile.FromBuffer(legacy, target.Sha256, "", pinned ?? target.ContentRootRelative ?? "");
    }

    private static async Task VerifyDualLegacyAsync(FileAttachmentBlobStore store, string teamId, AttachmentStorageReadTarget target, CancellationToken ct)
    {
        try
        {
            await store.VerifyLegacyAsync(teamId, target.BlobRef, target.Sha256, target.Size, ct).ConfigureAwait(false);
        }
        catch (Exception error) when (AttachmentErrors.Find(error) is { } attachment && attachment.Code is "attachment_missing" or "attachment_integrity_failed" or "invalid_attachment")
        {
            throw AttachmentErrors.Fail("attachment_integrity_failed", 409, "dual-read legacy copy is missing or inconsistent with verified metadata", retryable: false);
        }
    }
}
