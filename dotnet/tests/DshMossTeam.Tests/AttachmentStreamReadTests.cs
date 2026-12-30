using System.Security.Cryptography;
using System.Text;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentStreamReadTests
{
    private static readonly DiscussionActor Leader = DiscussionActor.Session("sess-leader");
    private static readonly DiscussionActor Member = DiscussionActor.Session("sess-dev");

    private static string Hex(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static byte[] Bytes(string text) => Encoding.UTF8.GetBytes(text);

    private static async Task<AttachmentException> ExpectAttAsync(Func<Task> action, string code, int http)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); } catch (Exception ex) { caught = ex; }
        Assert.NotNull(caught);
        var error = AttachmentErrors.Find(caught);
        Assert.True(error is not null, $"expected attachment error '{code}', got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, error!.Code);
        Assert.Equal(http, error.Http);
        return error;
    }

    private static async Task<Exception?> CatchAsync(Func<Task> action)
    {
        try { await action().ConfigureAwait(false); return null; } catch (Exception ex) { return ex; }
    }

    private static async Task<FileAttachmentBlobStore> StoreAsync(TestWorkspace ws, string root)
    {
        var provider = new TeamRegistryProvider(ws.Options(new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }));
        await provider.EnsureLoadedAsync();
        return new FileAttachmentBlobStore(provider);
    }

    private static async Task<HostHandle> StartHostAsync(TestWorkspace ws, string root)
    {
        AttachmentTestHooks.Reset();
        AttachmentTestHooks.AllowDirectRead = true;
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var bound = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", initial.LeaderEpoch, reason: "test-setup");
        await host.Commands.UpsertMemberAsync("team1", "dev-1", "Developer One", "member", "sess-dev", "descriptor", null, bound.LeaderEpoch);
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "t1")).InitializeAsync("Task One");
        return host;
    }

    private static AttachmentWriteRequest Upload(string taskId, byte[] bytes, string name = "report.txt", string mime = "text/plain", string? commandId = null) => new()
    {
        Operation = "upload", TaskId = taskId, Name = name, Mime = mime, Size = bytes.LongLength, ContentBase64 = Convert.ToBase64String(bytes), CommandId = commandId,
    };

    [Fact]
    public async Task OpenVerified_prescans_full_file_then_serves_bounded_ranges_and_blocks_writers()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var store = await StoreAsync(ws, root);
        var location = store.ResolveLocation("team1", "att-verified", "m1.1.1", "m1", 1, "报告.bin");
        var content = new byte[300_000];
        new Random(4242).NextBytes(content);
        var sha = Hex(content);
        var staged = await store.StageAsync("team1", location, new MemoryStream(content));
        await store.PublishAsync("team1", location, staged);
        var physical = store.ResolvePhysicalPath("team1", location.RelativePath);

        await using (var verified = await store.OpenVerifiedAsync("team1", location.RelativePath, sha, content.LongLength))
        {
            Assert.Equal(content.LongLength, verified.Length);
            Assert.Equal(sha, verified.Sha256);
            Assert.Equal(content.AsSpan(0, 64).ToArray(), await verified.ReadRangeAsync(0, 64));
            Assert.Equal(content.AsSpan(12_345, 70_000).ToArray(), await verified.ReadRangeAsync(12_345, 70_000));
            Assert.Equal(content.AsSpan(content.Length - 10, 10).ToArray(), await verified.ReadRangeAsync(content.Length - 10, 100));
            Assert.Empty(await verified.ReadRangeAsync(content.Length, 16));
            var outOfRange = await CatchAsync(() => verified.ReadRangeAsync(content.LongLength + 1, 1));
            Assert.NotNull(AttachmentErrors.Find(outOfRange));
            Assert.Equal("invalid_attachment", AttachmentErrors.Find(outOfRange)!.Code);
            using var destination = new MemoryStream();
            await verified.CopyToAsync(destination);
            Assert.Equal(content, destination.ToArray());
            if (OperatingSystem.IsWindows())
                Assert.Throws<IOException>(() => new FileStream(physical, FileMode.Open, FileAccess.Write, FileShare.ReadWrite));
        }

        await ExpectAttAsync(() => store.OpenVerifiedAsync("team1", location.RelativePath, sha, content.LongLength - 1), "attachment_integrity_failed", 409);
        await File.WriteAllBytesAsync(physical, new byte[content.Length]);
        await ExpectAttAsync(() => store.OpenVerifiedAsync("team1", location.RelativePath, sha, content.LongLength), "attachment_integrity_failed", 409);
        File.Delete(physical);
        await ExpectAttAsync(() => store.OpenVerifiedAsync("team1", location.RelativePath, sha, content.LongLength), "attachment_missing", 410);
    }

    [Fact]
    public async Task GetContent_shim_is_limited_to_8MiB_while_descriptor_and_file_reader_serve_large_files()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartHostAsync(ws, root);
        var large = new byte[AttachmentRules.MaxContentShimBytes + 1];
        new Random(77).NextBytes(large);
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-large"));
        var uploaded = await grain.WriteAsync(Member, Upload("t1", large, "large.bin", "application/octet-stream", "large-up"));
        Assert.Equal("ready", uploaded.Meta.Status);
        Assert.Equal(large.LongLength, uploaded.Meta.Size);
        await ExpectAttAsync(() => grain.GetContentAsync(Leader), "attachment_too_large", 413);

        var descriptor = await grain.GetContentDescriptorAsync(Leader);
        Assert.Equal(uploaded.Meta.Version, descriptor.Version);
        Assert.Equal(uploaded.Meta.Sha256, descriptor.Sha256);
        Assert.Equal(large.LongLength, descriptor.Size);
        Assert.Contains("att-large__v1__large.bin", descriptor.RelativePath);
        var reader = new FileAttachmentContentReader(host.Grains, host.RegistryProvider);
        await using (var verified = await reader.PrepareAsync(descriptor))
        {
            Assert.Equal(large.LongLength, verified.Length);
            var window = await verified.ReadRangeAsync(AttachmentRules.MaxContentShimBytes - 16, 64);
            Assert.Equal(large.AsSpan((int)AttachmentRules.MaxContentShimBytes - 16, 17).ToArray(), window);
            await verified.CopyToAsync(Stream.Null);
        }

        var smallBody = Bytes("small shim body");
        var smallGrain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-small"));
        await smallGrain.WriteAsync(Member, Upload("t1", smallBody, "small.txt", "text/plain", "small-up"));
        var shim = await smallGrain.GetContentAsync(Leader);
        Assert.Equal(smallBody, Convert.FromBase64String(shim.Base64));
    }

    [Fact]
    public async Task Board_lookup_retries_transient_failures_and_fails_503_when_unavailable_without_writing()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartHostAsync(ws, root);
        try
        {
            var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p2-root", Title = "Root L1", Kind = "scenario" });
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p2-module", ParentId = "m1", Title = "Module", Kind = "module" });
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p2-leaf", ParentId = "m1.1", Title = "Leaf", Kind = "impl" });

            AttachmentTestHooks.BoardLookupFailuresRemaining = 2;
            AttachmentTestHooks.BoardLookupAttempts = 0;
            var retryGrain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-retry"));
            var written = await retryGrain.WriteAsync(Member, Upload("m1.1.1", Bytes("RETRY-OK-BODY"), "retry.txt", "text/plain", "retry-1"));
            Assert.Equal("ready", written.Meta.Status);
            Assert.Equal(3, AttachmentTestHooks.BoardLookupAttempts);
            Assert.Equal(0, AttachmentTestHooks.BoardLookupFailuresRemaining);
            Assert.True(File.Exists(Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1", "att-retry__v1__retry.txt")));

            AttachmentTestHooks.BoardLookupFailuresRemaining = 10;
            AttachmentTestHooks.BoardLookupAttempts = 0;
            var downGrain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-down"));
            var error = await ExpectAttAsync(() => downGrain.WriteAsync(Member, Upload("m1.1.1", Bytes("MUST-NOT-WRITE"), "down.txt", "text/plain", "down-1")), "board_unavailable", 503);
            Assert.True(error.Retryable);
            Assert.Equal(3, AttachmentTestHooks.BoardLookupAttempts);
            Assert.Equal(7, AttachmentTestHooks.BoardLookupFailuresRemaining);
            await ExpectAttAsync(() => downGrain.GetAsync(Leader), "not_found", 404);
            Assert.False(Directory.Exists(Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1")) && Directory.GetFiles(Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1"), "att-down*").Length > 0);
            Assert.False(Directory.Exists(Path.Combine(root, ".moss-team", "_root", "attachments", "team")) && Directory.GetFiles(Path.Combine(root, ".moss-team", "_root", "attachments", "team"), "att-down*").Length > 0);
        }
        finally { AttachmentTestHooks.Reset(); }
    }
}
