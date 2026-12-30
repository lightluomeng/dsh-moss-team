using Orleans;

namespace DshMossTeam.Platform;

public interface IAttachmentContentReader
{
    Task<AttachmentContentDescriptor> DescribeAsync(string teamId, string attachmentId, DiscussionActor actor, CancellationToken ct = default);
    Task<VerifiedAttachmentFile> PrepareAsync(AttachmentContentDescriptor descriptor, CancellationToken ct = default);
}

public sealed class FileAttachmentContentReader : IAttachmentContentReader
{
    private readonly IGrainFactory _grains;
    private readonly FileAttachmentBlobStore _store;

    public FileAttachmentContentReader(IGrainFactory grains, TeamRegistryProvider registryProvider)
    {
        _grains = grains;
        _store = new FileAttachmentBlobStore(registryProvider);
    }

    public Task<AttachmentContentDescriptor> DescribeAsync(string teamId, string attachmentId, DiscussionActor actor, CancellationToken ct = default)
    {
        var id = AttachmentKeys.ValidateAttachmentId(attachmentId);
        return _grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, id)).GetContentDescriptorAsync(actor);
    }

    public async Task<VerifiedAttachmentFile> PrepareAsync(AttachmentContentDescriptor descriptor, CancellationToken ct = default)
    {
        if (descriptor is null) throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment descriptor required");
        if (!string.Equals(descriptor.Status, "ready", StringComparison.Ordinal) || !IsSha256(descriptor.Sha256) || descriptor.Size < 0)
            throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment content is not ready");
        var target = new AttachmentStorageReadTarget(descriptor.RelativePath ?? "", descriptor.BlobRef ?? "", descriptor.Sha256, descriptor.Size, string.IsNullOrEmpty(descriptor.ContentRootRelative) ? null : descriptor.ContentRootRelative, descriptor.MigratedAtMs, descriptor.MigratedVersion, descriptor.Version, descriptor.MigratedSha256 ?? "", descriptor.MigratedBlobRef ?? "");
        return await AttachmentStorageReadRouter.OpenVerifiedAsync(_store, descriptor.TeamId, target, ct).ConfigureAwait(false);
    }

    private static bool IsSha256(string? value) => value is not null && value.Length == 64 && value.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));
}
