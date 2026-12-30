using System.Text;
using System.Text.Json;
using DshMossTeam.Platform;
using DshMossTeam.Host;
using Microsoft.Data.Sqlite;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentTests
{
    private static readonly DiscussionActor Leader = DiscussionActor.Session("sess-leader");
    private static readonly DiscussionActor Member = DiscussionActor.Session("sess-dev");
    private static readonly DiscussionActor Member2 = DiscussionActor.Session("sess-dev2");
    private static readonly DiscussionActor Reviewer = DiscussionActor.Session("sess-rev");
    private static readonly DiscussionActor Outsider = DiscussionActor.Session("sess-stranger");

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, string teamId = "team1")
    {
        AttachmentTestHooks.Reset();
        AttachmentTestHooks.AllowDirectRead = true;
        var root = ws.Workspace("ws");
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = teamId, WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync(teamId);
        var leader = await host.Commands.BindLeaderWithCasAsync(teamId, "sess-leader", initial.LeaderEpoch, reason: "test-setup");
        await host.Commands.UpsertMemberAsync(teamId, "dev-1", "Developer One", "member", "sess-dev", "descriptor", null, leader.LeaderEpoch);
        await host.Commands.UpsertMemberAsync(teamId, "dev-2", "Developer Two", "member", "sess-dev2", "descriptor", null, leader.LeaderEpoch);
        await host.Commands.UpsertMemberAsync(teamId, "rev-1", "Reviewer One", "reviewer", "sess-rev", "descriptor", null, leader.LeaderEpoch);
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(teamId, "t1")).InitializeAsync("Task One");
        await host.Commands.PatchConfigAsync(teamId, null, new Dictionary<string, string?>
        {
            [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "review,docs,Review Notes,New Tag,final,known-new,btag,newtag,old,rtag-0,rtag-1,rtag-2,limtag,blocked-tag",
        }, expectedLeaderEpoch: leader.LeaderEpoch);
        return host;
    }

    private static IAttachmentGrain Att(HostHandle host, string id = "att-1", string teamId = "team1") => host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, id));
    private static IAttachmentTagGrain TagGrain(HostHandle host, string teamId = "team1") => host.Grains.GetGrain<IAttachmentTagGrain>(AttachmentKeys.TagKey(teamId));

    private static string B64(string text) => Convert.ToBase64String(Encoding.UTF8.GetBytes(text));
    private static string Sha(string text) => Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();

    private static async Task<AttachmentException> ExpectAttAsync(Func<Task> action, string code, int http)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); } catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected attachment error '{code}' but call succeeded");
        var error = AttachmentErrors.Find(caught);
        Assert.True(error is not null, $"expected attachment error '{code}', got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, error!.Code);
        Assert.Equal(http, error.Http);
        return error;
    }

    private static AttachmentWriteRequest Write(string op, string text, string? sha = null, List<string>? tags = null, bool allowNew = true, string? commandId = null, int? expectedVersion = null) => new()
    {
        Operation = op,
        AttachmentId = null,
        TaskId = "t1",
        Name = "report.txt",
        Mime = "text/plain",
        Size = op == "init" ? 5 : Encoding.UTF8.GetByteCount(text),
        Sha256 = sha,
        ContentBase64 = op == "init" ? null : B64(text),
        Tags = tags,
        AllowNewTags = allowNew,
        CommandId = commandId,
        ExpectedVersion = expectedVersion,
    };

    private static async Task<List<OutboxEnvelope>> SnapshotAsync(HostHandle host, string id = "att-1", string teamId = "team1")
    {
        var d = Att(host, id, teamId);
        var snap = await host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, id)).ReadCommittedOutboxSnapshotAsync();
        var batch = await OutboxSourceAccessor(d).TakeOutboxSnapshotAsync("att-lease", 128, 524288);
        return batch.Entries;
    }

    private static IOutboxSource OutboxSourceAccessor(IAttachmentGrain grain) => grain;

    private static async Task<byte[]?> GrainPayloadAsync(string dbPath, string grainId)
    {
        await using var conn = new SqliteConnection($"Data Source={dbPath};Mode=ReadOnly;Pooling=False");
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT payload FROM grain_state WHERE grain_id=$g LIMIT 1";
        cmd.Parameters.AddWithValue("$g", grainId);
        var value = await cmd.ExecuteScalarAsync();
        return value as byte[];
    }

    [Fact]
    public async Task R06_Positive_Init_Upload_Complete_Add_Tags_And_Blob()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        var a = Att(host, "att-1");
        var init = await a.WriteAsync(Member, Write("init", "", tags: new() { "review", "docs" }, commandId: "init-1"));
        Assert.Equal("uploading", init.Meta.Status);
        Assert.Equal(1, init.Meta.Version);
        Assert.Equal(new[] { "review", "docs" }, init.Meta.Tags.Select(t => t.Label));
        Assert.Equal("", init.Meta.BlobRef);
        var suggestions = await TagGrain(host).SuggestAsync(Leader, "rev", 20);
        Assert.Contains(suggestions.Items, t => t.Label == "review" && t.TagId == init.Meta.Tags[0].TagId);

        var body1 = "SECRET-ATTACHMENT-CONTENT-0123456789";
        var uploaded = await a.WriteAsync(Member, Write("upload", body1, commandId: "up-1"));
        Assert.Equal("ready", uploaded.Meta.Status);
        Assert.Equal(1, uploaded.Meta.Version);
        Assert.Equal(Sha(body1), uploaded.Meta.Sha256);
        Assert.StartsWith(AttachmentRules.BlobRefPrefix, uploaded.Meta.BlobRef);
        Assert.Equal(new[] { "review", "docs" }, uploaded.Meta.Tags.Select(t => t.Label));
        var content = await a.GetContentAsync(Leader);
        Assert.Equal(body1, Encoding.UTF8.GetString(Convert.FromBase64String(content.Base64)));
        var blobPath = Path.Combine(ws.Workspace("ws"), ".moss-team", "_root", "attachments", "team", "att-1__v1__report.txt");
        Assert.True(File.Exists(blobPath));
        Assert.Equal(body1, await File.ReadAllTextAsync(blobPath));

        var body2 = "VERSION-TWO-CONTENT";
        var added = await a.WriteAsync(Member, Write("add", body2, tags: new() { "Review", "docs", "New Tag" }, commandId: "add-1"));
        Assert.Equal(2, added.Meta.Version);
        Assert.Equal("ready", added.Meta.Status);
        Assert.Equal(3, added.Meta.Tags.Count);
        Assert.Contains(added.Meta.Tags, t => t.Label == "review");
        Assert.Contains(added.Meta.Tags, t => t.Label == "New Tag");
        Assert.Contains(added.Meta.Tags, t => t.Label == "docs");
        Assert.Equal(body2, Encoding.UTF8.GetString(Convert.FromBase64String((await a.GetContentAsync(Leader)).Base64)));
        var gcDry = await a.CollectGarbageAsync(Leader, dryRun: true);
        Assert.Empty(gcDry.DeletedRefs);
        Assert.Equal(2, gcDry.KeptRefs.Count);
        Assert.True(File.Exists(blobPath));
        var gc = await a.CollectGarbageAsync(Leader);
        Assert.Empty(gc.DeletedRefs);
        Assert.Equal(2, gc.KeptRefs.Count);
        Assert.True(File.Exists(blobPath));
        var events = await SnapshotAsync(host, "att-1");
        Assert.Equal(new[] { "attachment.status.changed", "attachment.status.changed", "attachment.version.added" }, events.Select(e => e.EventType));
        Assert.All(events, e => Assert.Equal("attachment:att-1", e.StreamId));
        Assert.All(events, e => Assert.DoesNotContain(body1, e.PayloadJson));
        Assert.All(events, e => Assert.DoesNotContain(body2, e.PayloadJson));
        var addedPayload = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(events[^1].PayloadJson)!;
        Assert.Equal("ready", addedPayload["status"].GetString());
        Assert.Equal(2, addedPayload["version"].GetInt32());
        Assert.Equal(3, addedPayload["tagIds"].GetArrayLength());
        Assert.False(addedPayload.ContainsKey("content"));

        var patched = await a.UpdateTagsAsync(Member, new AttachmentTagsPatch { ExpectedVersion = 2, Tags = new() { "Docs", "final" }, CommandId = "tags-1" });
        Assert.Equal(3, patched.Meta.Version);
        Assert.Equal(new[] { "docs", "final" }, patched.Meta.Tags.Select(t => t.Label));
        var finalTag = patched.Meta.Tags.Single(t => t.Label == "final").TagId;
        Assert.Contains((await TagGrain(host).SuggestAsync(Leader, "fin", 20)).Items, t => t.TagId == finalTag);
        var afterTags = await SnapshotAsync(host, "att-1");
        Assert.Equal(4, afterTags.Count);
        Assert.Equal("attachment.status.changed", afterTags[^1].EventType);
        Assert.Contains(finalTag, afterTags[^1].PayloadJson);

        var b = Att(host, "att-2");
        var cInit = await b.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "init", TaskId = "t1", Name = "complete.txt", Mime = "text/plain", Size = 13, Tags = new() { "review" }, CommandId = "init-c" });
        Assert.Equal("uploading", cInit.Meta.Status);
        var completed = await b.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "complete", TaskId = "t1", Name = "complete.txt", Mime = "text/plain", Size = 13, ContentBase64 = B64("COMPLETE-BODY"), CommandId = "complete-c" });
        Assert.Equal("ready", completed.Meta.Status);
        Assert.Equal(1, completed.Meta.Version);
        Assert.Equal("COMPLETE-BODY", Encoding.UTF8.GetString(Convert.FromBase64String((await b.GetContentAsync(Leader)).Base64)));
        Assert.Equal(new[] { "review" }, completed.Meta.Tags.Select(t => t.Label));

        var replay = await a.WriteAsync(Member, Write("upload", body1, commandId: "up-1"));
        Assert.True(replay.Replayed);
        Assert.Equal(1, replay.Meta.Version);
        var repeatedUpload = await a.UpdateTagsAsync(Member, new AttachmentTagsPatch { ExpectedVersion = 2, Tags = new() { "Docs", "final" }, CommandId = "tags-1" });
        Assert.True(repeatedUpload.Replayed);
        Assert.Equal(3, repeatedUpload.Meta.Version);
    }

    [Fact]
    public async Task R06_Negative_Tags_Unknown_And_No_HalfWrite()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        var a = Att(host, "att-bad");
        var tooMany = await ExpectAttAsync(() => a.WriteAsync(Leader, Write("init", "", tags: Enumerable.Range(1, 9).Select(i => "t" + i).ToList(), commandId: "bad-many")), "invalid_tags", 422);
        Assert.Equal(9, tooMany.OffendingTags.Count);
        await ExpectAttAsync(() => a.GetAsync(Leader), "not_found", 404);
        Assert.DoesNotContain((await TagGrain(host).SuggestAsync(Leader, null, 50)).Items, t => t.Label == "t1");

        var tooLong = await ExpectAttAsync(() => a.WriteAsync(Leader, Write("init", "", tags: new() { new string('x', 33) }, commandId: "bad-long")), "invalid_tags", 422);
        Assert.Single(tooLong.OffendingTags);
        await ExpectAttAsync(() => a.WriteAsync(Leader, Write("init", "", tags: new() { "   " }, commandId: "bad-blank")), "invalid_tags", 422);
        var unknown = await a.WriteAsync(Leader, Write("init", "", tags: new() { "known-new" }, allowNew: true, commandId: "known-1"));
        Assert.Equal("known-new", unknown.Meta.Tags.Single().Label);
        var a2 = Att(host, "att-unknown");
        var unknownError = await ExpectAttAsync(() => a2.WriteAsync(Leader, Write("init", "", tags: new() { "not-allowed" }, allowNew: false, commandId: "unknown-1")), "tag_not_allowed", 422);
        Assert.Contains("not-allowed", unknownError.OffendingTags);
        await ExpectAttAsync(() => a2.GetAsync(Leader), "not_found", 404);
        Assert.DoesNotContain((await TagGrain(host).SuggestAsync(Leader, null, 50)).Items, t => t.Label == "not-allowed");
        var events = await SnapshotAsync(host, "att-bad");
        Assert.Single(events);
        Assert.Equal("attachment.status.changed", events[0].EventType);

        var norm = Att(host, "att-norm");
        var normalized = await norm.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "upload", TaskId = "t1", Name = "n.txt", Mime = "text/plain", Size = 1, ContentBase64 = B64("n"), Tags = new() { "  Review   Notes ", "review notes", "REVIEW NOTES" }, CommandId = "norm-1" });
        Assert.Single(normalized.Meta.Tags);
        Assert.Equal("Review Notes", normalized.Meta.Tags[0].Label);
        Assert.Equal("ready", normalized.Meta.Status);
    }

    [Fact]
    public async Task R06_Negative_Permissions_Cas_And_Atomicity()
    {
        using var ws = new TestWorkspace();
        await using var host = await StartAsync(ws);
        var a = Att(host, "att-perm");
        await ExpectAttAsync(() => a.WriteAsync(Reviewer, Write("init", "", commandId: "rev-write")), "tags_forbidden", 403);
        await ExpectAttAsync(() => a.WriteAsync(Outsider, Write("init", "", commandId: "out-write")), "forbidden", 403);
        var created = await a.WriteAsync(Member, Write("upload", "perm-body", tags: new() { "review" }, commandId: "perm-up"));
        Assert.Equal("ready", created.Meta.Status);
        var before = await a.GetAsync(Leader);
        var eventsBefore = (await SnapshotAsync(host, "att-perm")).Count;
        await ExpectAttAsync(() => a.UpdateTagsAsync(Member2, new AttachmentTagsPatch { ExpectedVersion = 1, Tags = new() { "hacked" }, CommandId = "perm-other" }), "tags_forbidden", 403);
        await ExpectAttAsync(() => a.UpdateTagsAsync(Reviewer, new AttachmentTagsPatch { ExpectedVersion = 1, Tags = new() { "hacked" }, CommandId = "perm-rev" }), "tags_forbidden", 403);
        await ExpectAttAsync(() => a.UpdateTagsAsync(Outsider, new AttachmentTagsPatch { ExpectedVersion = 1, Tags = new() { "hacked" }, CommandId = "perm-out" }), "forbidden", 403);
        await ExpectAttAsync(() => a.UpdateTagsAsync(Member, new AttachmentTagsPatch { ExpectedVersion = 99, Tags = new() { "docs" }, CommandId = "perm-cas" }), "version_conflict", 409);
        await ExpectAttAsync(() => a.UpdateTagsAsync(Member, new AttachmentTagsPatch { ExpectedVersion = 1, Tags = Enumerable.Range(1, 9).Select(i => "z" + i).ToList(), CommandId = "perm-many" }), "invalid_tags", 422);
        var after = await a.GetAsync(Member2);
        Assert.Equal(before.Version, after.Version);
        Assert.Equal(before.Tags.Select(t => t.Label), after.Tags.Select(t => t.Label));
        Assert.Equal(eventsBefore, (await SnapshotAsync(host, "att-perm")).Count);
        Assert.DoesNotContain((await TagGrain(host).SuggestAsync(Leader, null, 50)).Items, t => t.Label == "hacked");
        Assert.True((await a.GetAsync(Reviewer)).AttachmentId == "att-perm");
        await ExpectAttAsync(() => a.GetAsync(Outsider), "forbidden", 403);

        var bad = Att(host, "att-badop");
        await ExpectAttAsync(() => bad.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "append", TaskId = "t1", Name = "a.txt", Mime = "text/plain", Size = 0 }), "invalid_attachment", 400);
        await ExpectAttAsync(() => bad.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "upload", TaskId = "t1", Name = "", Mime = "text/plain", Size = 1, ContentBase64 = B64("x") }), "invalid_attachment", 400);
        await ExpectAttAsync(() => bad.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "upload", TaskId = "t1", Name = "a.txt", Mime = "text/plain", Size = 1, ContentBase64 = "not-base64!" }), "invalid_attachment", 400);
        await ExpectAttAsync(() => bad.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "upload", TaskId = "t1", Name = "a.txt", Mime = "text/plain", Size = 5, ContentBase64 = B64("abc") }), "invalid_attachment", 400);
        await ExpectAttAsync(() => bad.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "upload", TaskId = "t1", Name = "a.txt", Mime = "text/plain", Size = 3, Sha256 = new string('0', 64), ContentBase64 = B64("abc") }), "invalid_attachment", 400);
        await ExpectAttAsync(() => bad.GetAsync(Leader), "not_found", 404);
        var badOpRoot = Path.Combine(ws.Workspace("ws"), ".moss-team", "_root", "attachments", "team");
        Assert.False(Directory.Exists(badOpRoot) && Directory.GetFiles(badOpRoot, "att-badop*").Length > 0);
        var missing = Att(host, "att-missing");
        await ExpectAttAsync(() => missing.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "complete", TaskId = "t1", Name = "a.txt", Mime = "text/plain", Size = 3, ContentBase64 = B64("abc") }), "not_found", 404);
        await ExpectAttAsync(() => missing.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "upload", TaskId = "no-such-task", Name = "a.txt", Mime = "text/plain", Size = 3, ContentBase64 = B64("abc") }), "not_found", 404);
        await ExpectAttAsync(() => a.WriteAsync(Member, new AttachmentWriteRequest { Operation = "init", AttachmentId = "att-perm", TaskId = "t1", Name = "a.txt", Mime = "text/plain", Size = 1, CommandId = "perm-init-again" }), "version_conflict", 409);
    }

    [Fact]
    public async Task R06_Blob_State_No_Body_Restart_Delete_Gc_Legacy_And_P0()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var host = await StartAsync(ws);
        var legacyPath = Path.Combine(root, ".moss-team", "moss-team-workflow.json");
        Directory.CreateDirectory(Path.GetDirectoryName(legacyPath)!);
        var legacyBytes = Encoding.UTF8.GetBytes("{\"attachmentTagLibrary\":[\"legacy-only-tag\"],\"taskConcurrent\":false}");
        await File.WriteAllBytesAsync(legacyPath, legacyBytes);
        var secret = "BODY-NEVER-IN-GRAIN-STATE-UNIQUE-987654321";
        var a = Att(host, "att-restart");
        var uploaded = await a.WriteAsync(Leader, Write("upload", secret, tags: new() { "review" }, commandId: "restart-up"));
        var dbPath = host.RegistryProvider.Current.TryGet("team1", out var reg) ? reg.DbPathResolved : throw new InvalidOperationException("team registration missing");
        var rawState = await GrainPayloadAsync(dbPath!, AttachmentKeys.AttachmentKey("team1", "att-restart"));
        Assert.NotNull(rawState);
        var stateText = Encoding.UTF8.GetString(rawState!);
        Assert.DoesNotContain(secret, stateText, StringComparison.Ordinal);
        Assert.DoesNotContain(B64(secret), stateText, StringComparison.Ordinal);
        var blobPath = Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-restart__v1__report.txt");
        Assert.True(File.Exists(blobPath));

        var legacySnapshot = await File.ReadAllBytesAsync(legacyPath);
        var inv = LegacyAttachmentTagInventory.ReadOnlyInventory(host.RegistryProvider.Current, "team1");
        Assert.True(inv.Found);
        Assert.True(inv.ReadOnly);
        Assert.False(inv.Imported);
        Assert.Contains("legacy-only-tag", inv.RawTags);
        Assert.Equal(legacySnapshot, await File.ReadAllBytesAsync(legacyPath));
        var aLegacy = Att(host, "att-legacy");
        await ExpectAttAsync(() => aLegacy.WriteAsync(Leader, Write("init", "", tags: new() { "legacy-only-tag" }, allowNew: false, commandId: "legacy-try")), "tag_not_allowed", 422);
        Assert.DoesNotContain((await TagGrain(host).SuggestAsync(Leader, null, 50)).Items, t => t.Label == "legacy-only-tag");

        await host.DisposeAsync();
        host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var recovered = Att(host, "att-restart");
        var meta = await recovered.GetAsync(Leader);
        Assert.Equal("ready", meta.Status);
        Assert.Equal(secret, Encoding.UTF8.GetString(Convert.FromBase64String((await recovered.GetContentAsync(Leader)).Base64)));
        var deleted = await recovered.DeleteAsync(Leader, new AttachmentDeleteRequest { ExpectedVersion = 1, CommandId = "del-1" });
        Assert.Equal("deleted", deleted.Status);
        Assert.Equal(2, deleted.Version);
        await ExpectAttAsync(() => recovered.GetContentAsync(Leader), "invalid_attachment", 400);
        var gcBase = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        AttachmentTestHooks.NowMsOverride = gcBase;
        try
        {
            var gc = await recovered.CollectGarbageAsync(Leader);
            Assert.Single(gc.PendingRefs);
            Assert.Empty(gc.DeletedRefs);
            Assert.True(File.Exists(blobPath));
            AttachmentTestHooks.NowMsOverride = gcBase + (long)TimeSpan.FromHours(25).TotalMilliseconds;
            var moved = await recovered.CollectGarbageAsync(Leader);
            Assert.Single(moved.DeletedRefs);
            Assert.Single(moved.QuarantinedRefs);
            Assert.False(File.Exists(blobPath));
            Assert.Empty((await recovered.CollectGarbageAsync(Leader)).DeletedRefs);
        }
        finally { AttachmentTestHooks.NowMsOverride = null; }

        var empty = Att(host, "att-no-reader");
        AttachmentTestHooks.AllowDirectRead = false;
        Exception? caught = null;
        try { await ((IOutboxSource)empty).TakeOutboxSnapshotAsync("lease-x", 10, 4096); } catch (Exception ex) { caught = ex; }
        OutboxContractException? contract = null;
        for (var cur = caught; cur is not null; cur = cur.InnerException) if (cur is OutboxContractException contractHit) { contract = contractHit; break; }
        Assert.True(contract is not null && contract!.Code == OutboxErrorCodes.SnapshotRebuilding && contract.Retryable, caught?.ToString());
        AttachmentTestHooks.AllowDirectRead = true;

        var c = Att(host, "att-ack");
        await c.WriteAsync(Leader, Write("upload", "ack-body", commandId: "ack-up"));
        var batch = await ((IOutboxSource)c).TakeOutboxSnapshotAsync("ack-lease", 10, 4096);
        Assert.Single(batch.Entries);
        var receipts = batch.Entries.Select((e, i) => new OutboxDeliveryReceipt { EventId = e.EventId, LocalSeq = e.LocalSeq, FeedSeq = 10 + i, PayloadHash = e.PayloadHash }).ToList();
        var hashes = batch.Entries.Select(e => e.PayloadHash).ToList();
        await ExpectOutboxAsync(() => ((IOutboxSource)c).AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, null), "outbox_lease_mismatch");
        var ack = await ((IOutboxSource)c).AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "ack-lease");
        Assert.Equal("acked", ack.Status);
        Assert.True(ack.OutboxEmpty);
    }

    private static async Task<OutboxContractException> ExpectOutboxAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); } catch (Exception ex) { caught = ex; }
        string? actual = null;
        for (var cur = caught; cur is not null; cur = cur.InnerException)
        {
            if (cur is OutboxContractException c) { actual = c.Code; break; }
            if (cur is DiscussionException d) { actual = d.Code; break; }
            var parsed = DiscussionErrors.Find(cur);
            if (parsed is not null) { actual = parsed.Code; break; }
        }
        Assert.True(actual == code, $"expected {code}, got {actual}: {caught}");
        return (OutboxContractException?)null!;
    }

    [Fact]
    public async Task A8_Security_Path_Owner_Immutable_And_Delete_Replay()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var host = await StartAsync(ws);
        try
        {
            await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "t2")).InitializeAsync("Task Two");
            var invalidIds = new[] { "..", ".", "a/../b", "a\\b", "bad:id", "UPPER", "-att", "_att", "att.", "att ", " att", new string('a', 65) };
            var idx = 0;
            foreach (var id in invalidIds)
            {
                idx += 1;
                await ExpectAttAsync(() => Task.FromResult(AttachmentKeys.AttachmentKey("team1", id)), "invalid_attachment", 400);
                var badGrain = host.Grains.GetGrain<IAttachmentGrain>($"team/team1/attachment/{id}");
                await ExpectAttAsync(() => badGrain.WriteAsync(Leader, new AttachmentWriteRequest { Operation = "upload", TaskId = "t1", Name = "x.txt", Mime = "text/plain", Size = 1, ContentBase64 = B64("x"), CommandId = $"bad-id-{idx}" }), "invalid_attachment", 400);
            }
            var blobRoot = Path.Combine(root, ".moss-team", "_root", "attachments", "team");
            Assert.False(Directory.Exists(blobRoot) && Directory.GetFiles(blobRoot, "*", SearchOption.AllDirectories).Length > 0);
            var directoryEntries = await host.Grains.GetGrain<IOutboxDirectory>("team/team1/outbox-directory").ScanAsync(200);
            Assert.DoesNotContain(directoryEntries, e => e.SourceGrainKey.Contains("/attachment/", StringComparison.Ordinal));
            Assert.Equal("att-1", AttachmentKeys.AttachmentKey("team1", "att-1").Split('/').Last());

            var owner = Att(host, "att-owner");
            var ownerBody = "owner-body";
            var created = await owner.WriteAsync(Leader, Write("upload", ownerBody, tags: new() { "review" }, commandId: "owner-up"));
            Assert.Equal("t1", created.Meta.TaskId);
            var ownerEvents = (await SnapshotAsync(host, "att-owner")).Count;
            var blobDir = blobRoot;
            var ownerBlobCount = Directory.GetFiles(blobDir).Length;
            var variants = new List<(List<string>? Tags, bool Allow)> { (null, true), (new List<string>(), true), (new() { "not-allowed" }, true), (new() { "not-allowed" }, false) };
            var opIndex = 0;
            foreach (var operation in new[] { "upload", "complete", "add" })
            {
                foreach (var (tags, allow) in variants)
                {
                    opIndex += 1;
                    var req = new AttachmentWriteRequest { Operation = operation, TaskId = "t2", Name = "report.txt", Mime = "text/plain", Size = Encoding.UTF8.GetByteCount(ownerBody), ContentBase64 = B64(ownerBody), Tags = tags, AllowNewTags = allow, CommandId = $"owner-change-{opIndex}" };
                    await ExpectAttAsync(() => owner.WriteAsync(Leader, req), "invalid_attachment", 400);
                }
            }
            var ownerAfter = await owner.GetAsync(Leader);
            Assert.Equal("t1", ownerAfter.TaskId);
            Assert.Equal(1, ownerAfter.Version);
            Assert.Equal(new[] { "review" }, ownerAfter.Tags.Select(t => t.Label));
            Assert.Equal(ownerEvents, (await SnapshotAsync(host, "att-owner")).Count);
            Assert.Equal(ownerBlobCount, Directory.GetFiles(blobDir).Length);
            Assert.DoesNotContain((await TagGrain(host).SuggestAsync(Leader, null, 50)).Items, t => t.Label == "not-allowed");

            var del = Att(host, "att-del");
            await del.WriteAsync(Leader, Write("upload", "del-body", commandId: "del-up"));
            var delReq = new AttachmentDeleteRequest { ExpectedVersion = 1, CommandId = "del-cmd" };
            var first = await del.DeleteAsync(Leader, delReq);
            Assert.False(first.Unchanged);
            Assert.False(first.Replayed);
            Assert.Equal("deleted", first.Status);
            Assert.Equal(2, first.Version);
            var replay = await del.DeleteAsync(Leader, delReq);
            Assert.True(replay.Replayed);
            Assert.Equal(2, replay.Version);
            Assert.Equal("deleted", replay.Status);
            await ExpectAttAsync(() => del.DeleteAsync(Leader, new AttachmentDeleteRequest { ExpectedVersion = 99, CommandId = "del-cmd" }), "version_conflict", 409);
            var fresh = await del.DeleteAsync(Leader, new AttachmentDeleteRequest { CommandId = "del-new" });
            Assert.True(fresh.Unchanged);
            Assert.Equal(2, fresh.Version);

            await host.DisposeAsync();
            host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
            await host.WaitReadyAsync();
            var delAfterRestart = await Att(host, "att-del").DeleteAsync(Leader, delReq);
            Assert.True(delAfterRestart.Replayed);
            Assert.Equal(2, delAfterRestart.Version);
            Assert.Equal("deleted", delAfterRestart.Status);
        }
        finally
        {
            AttachmentTestHooks.Reset();
            await host.DisposeAsync();
        }
    }

    [Fact]
    public async Task A8_Backpressure_Real_Boundaries_And_Http_Mapping()
    {
        using var ws = new TestWorkspace();
        var host = await StartAsync(ws);
        try
        {
            var a = Att(host, "att-real");
            await a.WriteAsync(Leader, Write("upload", "bp-real-body", commandId: "bp-real-up"));
            for (var i = 1; i <= 127; i += 1)
                await a.UpdateTagsAsync(Leader, new AttachmentTagsPatch { ExpectedVersion = i, Tags = new() { "rtag-" + (i % 3) }, CommandId = $"bp-tag-{i}" });
            var before = await a.GetAsync(Leader);
            Assert.Equal(128, before.Version);
            Assert.Equal(128, (await SnapshotAsync(host, "att-real")).Count);
            var beforeTags = before.Tags.Select(t => t.Label).ToList();
            Exception? caught = null;
            try { await a.UpdateTagsAsync(Leader, new AttachmentTagsPatch { ExpectedVersion = 128, Tags = new() { "blocked-tag" }, CommandId = "bp-129" }); }
            catch (Exception ex) { caught = ex; }
            Assert.NotNull(caught);
            var error = AttachmentErrors.Find(caught);
            Assert.NotNull(error);
            Assert.Equal("outbox_backpressure", error!.Code);
            Assert.Equal(503, error.Http);
            Assert.True(error.Retryable);
            Assert.True(error.Details.ContainsKey("retryAfterMs"));
            Assert.Equal((503, "outbox_backpressure", true), AttachmentHttpModule.DescribeError(caught!));
            var blocked = await a.GetAsync(Leader);
            Assert.Equal(128, blocked.Version);
            Assert.Equal(beforeTags, blocked.Tags.Select(t => t.Label));
            Assert.Equal(128, (await SnapshotAsync(host, "att-real")).Count);
            var batch = await ((IOutboxSource)a).TakeOutboxSnapshotAsync("bp-lease", 128, 524288);
            Assert.Equal(128, batch.Entries.Count);
            var receipts = batch.Entries.Select((e, i) => new OutboxDeliveryReceipt { EventId = e.EventId, LocalSeq = e.LocalSeq, FeedSeq = i + 1, PayloadHash = e.PayloadHash }).ToList();
            var ack = await ((IOutboxSource)a).AckOutboxAsync(batch.BatchId, receipts, batch.Entries.Select(e => e.PayloadHash).ToList(), batch.Generation, "bp-lease");
            Assert.Equal("acked", ack.Status);
            Assert.True(ack.OutboxEmpty);
            var retried = await a.UpdateTagsAsync(Leader, new AttachmentTagsPatch { ExpectedVersion = 128, Tags = new() { "blocked-tag" }, CommandId = "bp-129" });
            Assert.False(retried.Replayed);
            Assert.Equal(129, retried.Meta.Version);
            var afterRetry = await SnapshotAsync(host, "att-real");
            Assert.Single(afterRetry);
            Assert.Equal(129UL, afterRetry[0].LocalSeq);

            var limits = Att(host, "att-limits");
            AttachmentTestHooks.MaxEvents = 1;
            await limits.WriteAsync(Leader, Write("upload", "lim-v1", tags: new() { "old" }, commandId: "lim-up"));
            var limDir = Path.Combine(ws.Workspace("ws"), ".moss-team", "_root", "attachments", "team");
            var limBlobCount = Directory.GetFiles(limDir).Length;
            var addReq = Write("upload", "lim-v2", tags: new() { "newtag" }, commandId: "lim-add");
            await ExpectAttAsync(() => limits.WriteAsync(Leader, addReq), "outbox_backpressure", 503);
            await ExpectAttAsync(() => limits.UpdateTagsAsync(Leader, new AttachmentTagsPatch { ExpectedVersion = 1, Tags = new() { "limtag" }, CommandId = "lim-tags" }), "outbox_backpressure", 503);
            var delReq = new AttachmentDeleteRequest { ExpectedVersion = 1, CommandId = "lim-del" };
            await ExpectAttAsync(() => limits.DeleteAsync(Leader, delReq), "outbox_backpressure", 503);
            var limAfter = await limits.GetAsync(Leader);
            Assert.Equal(1, limAfter.Version);
            Assert.Equal("ready", limAfter.Status);
            Assert.Equal(new[] { "old" }, limAfter.Tags.Select(t => t.Label));
            Assert.Single(await SnapshotAsync(host, "att-limits"));
            Assert.Equal(limBlobCount, Directory.GetFiles(limDir).Length);
            var limSuggestions = (await TagGrain(host).SuggestAsync(Leader, null, 50)).Items.Select(t => t.Label).ToList();
            AttachmentTestHooks.MaxEvents = null;
            var deleted = await limits.DeleteAsync(Leader, delReq);
            Assert.False(deleted.Replayed);
            Assert.Equal("deleted", deleted.Status);
            Assert.Equal(2, deleted.Version);

            var bytesAtt = Att(host, "att-bytes");
            AttachmentTestHooks.MaxBytes = 10;
            var byteReq = Write("upload", "byte-body", tags: new() { "btag" }, commandId: "byte-up");
            await ExpectAttAsync(() => bytesAtt.WriteAsync(Leader, byteReq), "outbox_backpressure", 503);
            await ExpectAttAsync(() => bytesAtt.GetAsync(Leader), "not_found", 404);
            var bytesRoot = Path.Combine(ws.Workspace("ws"), ".moss-team", "_root", "attachments", "team");
            Assert.False(Directory.Exists(bytesRoot) && Directory.GetFiles(bytesRoot, "att-bytes*").Length > 0);
            AttachmentTestHooks.MaxBytes = null;
            var byteRetried = await bytesAtt.WriteAsync(Leader, byteReq);
            Assert.False(byteRetried.Replayed);
            Assert.Equal("ready", byteRetried.Meta.Status);
        }
        finally
        {
            AttachmentTestHooks.Reset();
        }
    }
}
