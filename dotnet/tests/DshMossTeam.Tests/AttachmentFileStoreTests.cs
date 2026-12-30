using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentFileStoreTests
{
    private static readonly DiscussionActor Leader = DiscussionActor.Session("sess-leader");
    private static readonly DiscussionActor Member = DiscussionActor.Session("sess-dev");

    private static string Hex(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static byte[] Bytes(string text) => Encoding.UTF8.GetBytes(text);

    private static async Task<FileAttachmentBlobStore> StoreAsync(TestWorkspace ws, params TeamRegistration[] teams)
    {
        var provider = new TeamRegistryProvider(ws.Options(teams));
        await provider.EnsureLoadedAsync();
        return new FileAttachmentBlobStore(provider);
    }

    private static AttachmentException ExpectError(Exception? caught, string code, int http)
    {
        Assert.NotNull(caught);
        var error = AttachmentErrors.Find(caught);
        Assert.True(error is not null, $"expected attachment error '{code}', got {caught!.GetType().Name}: {caught.Message}");
        Assert.Equal(code, error!.Code);
        Assert.Equal(http, error.Http);
        return error;
    }

    private static async Task<AttachmentException> ExpectAttAsync(Func<Task> action, string code, int http)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); } catch (Exception ex) { caught = ex; }
        return ExpectError(caught, code, http);
    }

    [Fact]
    public async Task Pinned_content_root_allows_a_team_inheriting_another_team_root_in_the_same_workspace()
    {
        using var ws = new TestWorkspace();
        var shared = ws.Workspace("shared-claim");
        var other = ws.Workspace("other-claim");
        const string oldTeam = "ws-0123456789abcdef01234567";
        const string leader = "session-11111111-2222-3333-4444-555555555555";
        var store = await StoreAsync(ws,
            new TeamRegistration { TeamId = oldTeam, WorkspaceRoot = shared },
            new TeamRegistration { TeamId = leader, WorkspaceRoot = shared },
            new TeamRegistration { TeamId = "team-other", WorkspaceRoot = other });
        Assert.Equal($".moss-team/teams/{oldTeam}", store.ResolveContentRootRelative(leader, $".moss-team/teams/{oldTeam}"));
        Assert.Equal($".moss-team/teams/{leader}", store.ResolveContentRootRelative(leader));
        Assert.Equal(".moss-team", store.ResolveContentRootRelative(leader, ".moss-team"));
        ExpectError(Record(() => store.ResolveContentRootRelative("team-other", $".moss-team/teams/{oldTeam}")), "invalid_attachment", 400);
        ExpectError(Record(() => store.ResolveContentRootRelative(leader, ".moss-team/teams/team-missing")), "invalid_attachment", 400);
        ExpectError(Record(() => store.ResolveContentRootRelative(leader, ".moss-team/teams/../escape")), "invalid_attachment", 400);
    }

    [Fact]
    public void Sanitizer_preserves_unicode_and_blocks_windows_hazards()
    {
        Assert.Equal("架构_评审.md", AttachmentNameSanitizer.Sanitize("架构 评审.md"));
        Assert.Equal("emoji😀_report✅.txt", AttachmentNameSanitizer.Sanitize("emoji😀 report✅.txt"));
        Assert.Equal("a_b_c_d_e_f_g_h_i_j.txt", AttachmentNameSanitizer.Sanitize("a<b>c:d\"e/f\\g|h?i*j.txt"));
        Assert.Equal("report.md", AttachmentNameSanitizer.Sanitize("report.md...  "));
        Assert.Equal("report.md", AttachmentNameSanitizer.Sanitize("report..md"));
        Assert.Equal("hidden", AttachmentNameSanitizer.Sanitize("..hidden"));
        Assert.Equal("file", AttachmentNameSanitizer.Sanitize("___...   "));
        Assert.Equal("file", AttachmentNameSanitizer.Sanitize(null));
        Assert.Equal("file_CON.txt", AttachmentNameSanitizer.Sanitize("CON.txt"));
        Assert.Equal("file_nul", AttachmentNameSanitizer.Sanitize("nul"));
        Assert.Equal("file_COM1", AttachmentNameSanitizer.Sanitize("COM1"));
        Assert.Equal("a_b_c.txt", AttachmentNameSanitizer.Sanitize("a\u0001b\tc.txt"));
        Assert.Equal("a_b.txt", AttachmentNameSanitizer.Sanitize("a:b.txt"));
        var longName = new string('中', 100);
        var sanitized = AttachmentNameSanitizer.Sanitize(longName);
        Assert.True(Encoding.UTF8.GetByteCount(sanitized) <= AttachmentNameSanitizer.MaxSanitizedUtf8Bytes);
        Assert.True(Encoding.UTF8.GetByteCount(sanitized) > 0);
        Assert.False(AttachmentNameSanitizer.ContainsOnlySafeFileNameChars("a:b"));
        Assert.False(AttachmentNameSanitizer.ContainsOnlySafeFileNameChars("a\\b"));
        Assert.True(AttachmentNameSanitizer.ContainsOnlySafeFileNameChars("架构_评审.md"));
    }

    [Fact]
    public async Task Storage_layout_uses_l1_root_and_multi_team_content_roots()
    {
        using var ws = new TestWorkspace();
        var shared = ws.Workspace("shared");
        var other = ws.Workspace("other");
        var store = await StoreAsync(ws,
            new TeamRegistration { TeamId = "team1", WorkspaceRoot = shared },
            new TeamRegistration { TeamId = "team2", WorkspaceRoot = shared },
            new TeamRegistration { TeamId = "team3", WorkspaceRoot = other });
        Assert.Equal(".moss-team/teams/team1", store.ResolveContentRootRelative("team1"));
        Assert.Equal(".moss-team/teams/team2", store.ResolveContentRootRelative("team2"));
        Assert.Equal(".moss-team", store.ResolveContentRootRelative("team3"));
        Assert.Equal(".moss-team", store.ResolveContentRootRelative("team1", ".moss-team"));
        Assert.Equal(Path.Combine(ws.Workspace("shared"), ".moss-team", "teams", "team1"), store.GetContentRoot("team1"));

        var l1 = store.ResolveLocation("team1", "att-0123abcd", "m1.1.1", "m1", 2, "架构 评审.md");
        Assert.Equal("m1/attachments/m1.1.1/att-0123abcd__v2__架构_评审.md", l1.RelativePath);
        Assert.Equal("架构_评审.md", l1.SanitizedName);
        Assert.Equal(".moss-team/teams/team1", l1.ContentRootRelative);
        var root = store.ResolveLocation("team3", "att-root", "t1", null, 1, "report.txt");
        Assert.Equal("_root/attachments/team/att-root__v1__report.txt", root.RelativePath);
        Assert.Equal(".moss-team", root.ContentRootRelative);
        var pinned = store.ResolveLocation("team1", "att-pinned", "m1.1.1", "m1", 1, "a.txt", ".moss-team");
        Assert.Equal(".moss-team", pinned.ContentRootRelative);
        var longFile = store.ResolveLocation("team1", "att-" + new string('a', 60), "m1", "m1", 12, new string('文', 100));
        Assert.True(Encoding.UTF8.GetByteCount(longFile.FileName) <= AttachmentNameSanitizer.MaxFileNameUtf8Bytes);

        foreach (var bad in new[] { "..", ".", ".hidden", "_root", "_quarantine", "_migration", ".migration", "attachments", "teams", "a/b", "a\\b", "C:", "con", "nul", "a:b", "UPPER", "a b", "", new string('a', 65), "a..b" })
            ExpectError(Record(() => AttachmentL1Resolver.ValidateSegment(bad, "l1")), "invalid_attachment", 400);

        foreach (var badPath in new[] { "m1/attachments/m1.1.1/../../evil", "/abs/file", "C:/x/y/z", "m1\\attachments\\m1\\file", "m1/attachments/m1.1.1/a.txt:stream", "_quarantine/attachments/x/y", "_root/attachments/other/x", "m1/attachments/m1.1.1/name. ", "m1/attachments/m1.1.1/bad?.txt" })
            ExpectError(Record(() => store.ResolvePhysicalPath("team1", badPath)), "invalid_attachment", 400);
    }

    private static Exception? Record(Action action)
    {
        try { action(); return null; } catch (Exception ex) { return ex; }
    }

    [Fact]
    public async Task Stage_publish_read_roundtrip_is_streaming_verified_and_no_overwrite()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var store = await StoreAsync(ws, new TeamRegistration { TeamId = "team1", WorkspaceRoot = root });
        var location = store.ResolveLocation("team1", "att-stream", "m1.1.1", "m1", 1, "架构 评审.md");
        var content = new byte[200_000];
        new Random(1234).NextBytes(content);
        var sha = Hex(content);

        var staged = await store.StageAsync("team1", location, new ChunkedStream(content, 4096));
        Assert.Equal(content.Length, staged.Size);
        Assert.Equal(sha, staged.Sha256);
        Assert.True(File.Exists(staged.TempPath));
        Assert.False(File.Exists(staged.TargetPath));
        var published = await store.PublishAsync("team1", location, staged);
        Assert.Equal("published", published.Outcome);
        var physical = store.ResolvePhysicalPath("team1", location.RelativePath);
        Assert.Equal(Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1", "att-stream__v1__架构_评审.md"), physical);
        Assert.True(File.Exists(physical));
        Assert.Equal(content, await File.ReadAllBytesAsync(physical));
        Assert.False(File.Exists(staged.TempPath));
        Assert.Equal(content, await store.ReadAsync("team1", location.RelativePath, sha, content.Length));

        var again = await store.StageAsync("team1", location, new MemoryStream(content));
        var reused = await store.PublishAsync("team1", location, again);
        Assert.Equal("reused", reused.Outcome);
        Assert.Equal(content, await File.ReadAllBytesAsync(physical));

        var conflicting = await store.StageAsync("team1", location, new MemoryStream(Bytes("different-content")));
        await ExpectAttAsync(() => store.PublishAsync("team1", location, conflicting), "attachment_blob_conflict", 409);
        Assert.Equal(content, await File.ReadAllBytesAsync(physical));
        var quarantineDir = Path.Combine(root, ".moss-team", "_quarantine", "attachments", "att-stream");
        Assert.True(Directory.Exists(quarantineDir));
        Assert.NotEmpty(Directory.GetFiles(quarantineDir, "*.conflict.tmp"));

        await ExpectAttAsync(() => store.ReadAsync("team1", location.RelativePath, new string('0', 64), content.Length), "attachment_integrity_failed", 409);
        File.WriteAllBytes(physical, Bytes("tampered"));
        await ExpectAttAsync(() => store.ReadAsync("team1", location.RelativePath, sha, content.Length), "attachment_integrity_failed", 409);
        File.Delete(physical);
        await ExpectAttAsync(() => store.ReadAsync("team1", location.RelativePath, sha, content.Length), "attachment_missing", 410);
    }

    [Fact]
    public async Task Stage_cleans_temp_on_partial_stream_and_enforces_limits_and_disk_watermark()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var store = await StoreAsync(ws, new TeamRegistration { TeamId = "team1", WorkspaceRoot = root });
        var location = store.ResolveLocation("team1", "att-err", "t1", null, 1, "report.txt");
        var dir = Path.Combine(root, ".moss-team", "_root", "attachments", "team");
        await Assert.ThrowsAsync<IOException>(() => store.StageAsync("team1", location, new ThrowingStream(Bytes("partial-data"))));
        Assert.False(Directory.Exists(dir) && Directory.GetFiles(dir, "*.tmp").Length > 0);
        Assert.False(File.Exists(store.ResolvePhysicalPath("team1", location.RelativePath)));

        store.Options.MaxUploadBytes = 10;
        await ExpectAttAsync(() => store.StageAsync("team1", location, new MemoryStream(new byte[11])), "invalid_attachment", 400);
        store.Options.MaxUploadBytes = 1024;
        Assert.False(Directory.Exists(dir) && Directory.GetFiles(dir, "*.tmp").Length > 0);
        store.DriveSpaceProvider = _ => (0, 100L * 1024 * 1024 * 1024);
        await ExpectAttAsync(() => store.StageAsync("team1", location, new MemoryStream(new byte[8])), "insufficient_storage", 507);
        Assert.False(File.Exists(store.ResolvePhysicalPath("team1", location.RelativePath)));
    }

    [Fact]
    public async Task Reparse_points_at_content_or_l1_or_task_segment_are_rejected()
    {
        if (!OperatingSystem.IsWindows()) return;
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var external = ws.Workspace("external");
        Directory.CreateDirectory(Path.Combine(external, "m1", "attachments", "m1.1.1"));
        var store = await StoreAsync(ws, new TeamRegistration { TeamId = "team1", WorkspaceRoot = root });
        var throughL1 = store.ResolveLocation("team1", "att-reparse", "m1.1.1", "m1", 1, "report.txt");
        var viaRoot = store.ResolveLocation("team1", "att-reparse-root", "t1", null, 1, "report.txt");

        var mossTeam = Path.Combine(root, ".moss-team");
        Assert.True(TryCreateJunction(mossTeam, external));
        try
        {
            await ExpectAttAsync(() => store.StageAsync("team1", throughL1, new MemoryStream(Bytes("abc"))), "invalid_attachment", 400);
            Assert.False(Directory.Exists(Path.Combine(external, "m1")) && Directory.GetFiles(Path.Combine(external, "m1"), "*.tmp", SearchOption.AllDirectories).Length > 0);
        }
        finally { try { Directory.Delete(mossTeam); } catch { } }

        Directory.CreateDirectory(mossTeam);
        var l1Dir = Path.Combine(mossTeam, "m1");
        Assert.True(TryCreateJunction(l1Dir, Path.Combine(external, "m1")));
        try
        {
            await ExpectAttAsync(() => store.StageAsync("team1", throughL1, new MemoryStream(Bytes("abc"))), "invalid_attachment", 400);
        }
        finally { try { Directory.Delete(l1Dir); } catch { } }

        Directory.CreateDirectory(Path.Combine(mossTeam, "m1", "attachments"));
        var taskDir = Path.Combine(mossTeam, "m1", "attachments", "m1.1.1");
        Assert.True(TryCreateJunction(taskDir, Path.Combine(external, "m1", "attachments", "m1.1.1")));
        try
        {
            await ExpectAttAsync(() => store.StageAsync("team1", throughL1, new MemoryStream(Bytes("abc"))), "invalid_attachment", 400);
        }
        finally { try { Directory.Delete(taskDir); } catch { } }

        var rootDir = Path.Combine(mossTeam, "_root");
        Assert.True(TryCreateJunction(rootDir, external));
        try
        {
            await ExpectAttAsync(() => store.StageAsync("team1", viaRoot, new MemoryStream(Bytes("abc"))), "invalid_attachment", 400);
        }
        finally { try { Directory.Delete(rootDir); } catch { } }
    }

    private static bool TryCreateJunction(string link, string target)
    {
        try
        {
            var psi = new ProcessStartInfo("cmd.exe", $"/c mklink /J \"{link}\" \"{target}\"") { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true };
            using var process = Process.Start(psi)!;
            process.WaitForExit(5000);
            return process.ExitCode == 0 && Directory.Exists(link);
        }
        catch { return false; }
    }

    [Fact]
    public async Task Legacy_layout_remains_read_only_accessible_for_old_logical_refs()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var store = await StoreAsync(ws, new TeamRegistration { TeamId = "team1", WorkspaceRoot = root });
        var content = Bytes("legacy-body");
        var sha = Hex(content);
        var legacyDir = Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-old");
        Directory.CreateDirectory(legacyDir);
        var file = $"v1-{sha}.bin";
        await File.WriteAllBytesAsync(Path.Combine(legacyDir, file), content);
        var logical = AttachmentRules.BlobRefPrefix + "team1/att-old/" + file;
        Assert.Equal(content, await store.ReadLegacyAsync("team1", logical, sha, content.Length));
        Assert.Equal(new[] { logical }, store.ListLegacy("team1", "att-old"));
        await ExpectAttAsync(() => store.ReadLegacyAsync("team1", logical, new string('0', 64), content.Length), "attachment_integrity_failed", 409);
        Assert.True(store.DeleteLegacy("team1", logical));
        Assert.False(File.Exists(Path.Combine(legacyDir, file)));
    }

    [Fact]
    public void L1_resolver_walks_real_board_parent_chain_and_rejects_cycles_or_reserved_top()
    {
        var board = new BoardState
        {
            Nodes =
            {
                ["m1"] = new BoardNode { TaskId = "m1", ParentId = null, ArchivedMarker = true },
                ["m1.1"] = new BoardNode { TaskId = "m1.1", ParentId = "m1", ArchivedMarker = true },
                ["m1.1.1"] = new BoardNode { TaskId = "m1.1.1", ParentId = "m1.1", ArchivedMarker = true },
                ["orphan"] = new BoardNode { TaskId = "orphan", ParentId = "missing-parent" },
                ["m2"] = new BoardNode { TaskId = "m2", ParentId = null, RemovedMarker = true },
                ["bad-cycle-a"] = new BoardNode { TaskId = "bad-cycle-a", ParentId = "bad-cycle-b" },
                ["bad-cycle-b"] = new BoardNode { TaskId = "bad-cycle-b", ParentId = "bad-cycle-a" },
                ["_reserved-top"] = new BoardNode { TaskId = "_reserved-top", ParentId = null },
                ["child-of-reserved"] = new BoardNode { TaskId = "child-of-reserved", ParentId = "_reserved-top" },
            },
        };
        Assert.Equal("m1", AttachmentL1Resolver.ResolveL1Id(board, "m1"));
        Assert.Equal("m1", AttachmentL1Resolver.ResolveL1Id(board, "m1.1"));
        Assert.Equal("m1", AttachmentL1Resolver.ResolveL1Id(board, "m1.1.1"));
        Assert.Equal("orphan", AttachmentL1Resolver.ResolveL1Id(board, "orphan"));
        Assert.Null(AttachmentL1Resolver.ResolveL1Id(board, "m2"));
        Assert.Null(AttachmentL1Resolver.ResolveL1Id(board, "no-such-task"));
        Assert.Null(AttachmentL1Resolver.ResolveL1Id(new BoardState(), "m1"));
        ExpectError(Record(() => AttachmentL1Resolver.ResolveL1Id(board, "bad-cycle-a")), "invalid_attachment", 400);
        ExpectError(Record(() => AttachmentL1Resolver.ResolveL1Id(board, "child-of-reserved")), "invalid_attachment", 400);
    }

    private static async Task<HostHandle> StartHostAsync(TestWorkspace ws, string root, params TeamRegistration[] teams)
    {
        if (teams.Length == 0) teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        AttachmentTestHooks.Reset();
        AttachmentTestHooks.AllowDirectRead = true;
        var host = await HostHandle.StartAsync(ws, teams);
        await host.WaitReadyAsync();
        foreach (var team in teams)
        {
            var initial = await host.Commands.GetTeamStateAsync(team.TeamId);
            var bound = await host.Commands.BindLeaderWithCasAsync(team.TeamId, "sess-leader", initial.LeaderEpoch, reason: "test-setup");
            await host.Commands.UpsertMemberAsync(team.TeamId, "dev-1", "Developer One", "member", "sess-dev", "descriptor", null, bound.LeaderEpoch);
            await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(team.TeamId, "t1")).InitializeAsync("Task One");
        }
        return host;
    }

    private static AttachmentWriteRequest Upload(string taskId, string text, string name = "report.txt", string? commandId = null, string operation = "upload", int? expectedVersion = null) => new()
    {
        Operation = operation, TaskId = taskId, Name = name, Mime = "text/plain", Size = Encoding.UTF8.GetByteCount(text), ContentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(text)), CommandId = commandId, ExpectedVersion = expectedVersion,
    };

    private static async Task SetupBoardAsync(HostHandle host)
    {
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p1-root", Title = "Root L1", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p1-module", ParentId = "m1", Title = "Module", Kind = "module" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p1-leaf", ParentId = "m1.1", Title = "Leaf", Kind = "impl" });
        var state = await board.GetBoardAsync();
        Assert.Contains("m1.1.1", state.Nodes.Keys);
    }

    [Fact]
    public async Task Grain_writes_l1_versions_and_gc_keeps_current_while_retiring_old()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartHostAsync(ws, root);
        await SetupBoardAsync(host);
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-l1"));
        var v1 = await grain.WriteAsync(Member, Upload("m1.1.1", "VERSION-ONE-L1", "架构 评审.md", "l1-v1"));
        Assert.Equal("ready", v1.Meta.Status);
        Assert.Equal(1, v1.Meta.Version);
        Assert.Equal("m1.1.1", v1.Meta.TaskId);
        Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-l1/v1-" + Hex(Bytes("VERSION-ONE-L1")) + ".bin", v1.Meta.BlobRef);
        var v1Path = Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1", "att-l1__v1__架构_评审.md");
        Assert.True(File.Exists(v1Path));
        Assert.Equal("VERSION-ONE-L1", await File.ReadAllTextAsync(v1Path));
        Assert.Equal("VERSION-ONE-L1", Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64)));

        var v2 = await grain.WriteAsync(Member, Upload("m1.1.1", "VERSION-TWO-L1", "架构 评审.md", "l1-v2", "add"));
        Assert.Equal(2, v2.Meta.Version);
        Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-l1/v2-" + Hex(Bytes("VERSION-TWO-L1")) + ".bin", v2.Meta.BlobRef);
        var v2Path = Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1", "att-l1__v2__架构_评审.md");
        Assert.True(File.Exists(v2Path));
        Assert.True(File.Exists(v1Path));
        Assert.Equal("VERSION-TWO-L1", await File.ReadAllTextAsync(v2Path));
        var dry = await grain.CollectGarbageAsync(Leader, dryRun: true);
        Assert.Empty(dry.DeletedRefs);
        Assert.Equal(2, dry.KeptRefs.Count);
        Assert.True(File.Exists(v1Path));
        var collected = await grain.CollectGarbageAsync(Leader);
        Assert.Empty(collected.DeletedRefs);
        Assert.True(File.Exists(v1Path));
        Assert.True(File.Exists(v2Path));
        Assert.Equal("VERSION-TWO-L1", Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64)));

        var rootTask = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-rootl1"));
        var rootWritten = await rootTask.WriteAsync(Leader, Upload("m1", "ROOT-TASK-BODY", "root.txt", "root-v1"));
        Assert.Equal("ready", rootWritten.Meta.Status);
        Assert.True(File.Exists(Path.Combine(root, ".moss-team", "m1", "attachments", "m1", "att-rootl1__v1__root.txt")));

        var plainTask = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-plain"));
        await plainTask.WriteAsync(Leader, Upload("t1", "PLAIN-BODY", "plain.txt", "plain-v1"));
        Assert.True(File.Exists(Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-plain__v1__plain.txt")));
    }

    [Fact]
    public async Task Grain_commit_failure_after_publish_leaves_orphan_then_reuses_without_overwrite()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartHostAsync(ws, root);
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-orphan"));
        AttachmentTestHooks.FailNextFinalCommit = true;
        var body = "ORPHAN-PUBLISH-BODY";
        await ExpectAttAsync(() => grain.WriteAsync(Leader, Upload("t1", body, "orphan.txt", "orphan-cmd-1")), "injected_commit_failure", 500);
        var path = Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-orphan__v1__orphan.txt");
        Assert.True(File.Exists(path));
        Assert.Equal(body, await File.ReadAllTextAsync(path));
        await ExpectAttAsync(() => grain.GetAsync(Leader), "not_found", 404);
        Assert.False(AttachmentTestHooks.FailNextFinalCommit);

        var retried = await grain.WriteAsync(Leader, Upload("t1", body, "orphan.txt", "orphan-cmd-1"));
        Assert.Equal("ready", retried.Meta.Status);
        Assert.Equal(1, retried.Meta.Version);
        Assert.Equal(body, Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64)));
        Assert.Equal(body, await File.ReadAllTextAsync(path));
        Assert.Single(Directory.GetFiles(Path.GetDirectoryName(path)!, "att-orphan*"));

        var v2 = await grain.WriteAsync(Leader, Upload("t1", "V2-ORPHAN-BODY", "orphan.txt", "orphan-cmd-2", "add"));
        Assert.Equal(2, v2.Meta.Version);
        AttachmentTestHooks.FailNextFinalCommit = true;
        await ExpectAttAsync(() => grain.WriteAsync(Leader, Upload("t1", "V3-ORPHAN-BODY", "orphan.txt", "orphan-cmd-3", "add")), "injected_commit_failure", 500);
        var current = await grain.GetAsync(Leader);
        Assert.Equal(2, current.Version);
        Assert.Equal("ready", current.Status);
        Assert.Equal("V2-ORPHAN-BODY", Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64)));
        Assert.True(File.Exists(Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-orphan__v3__orphan.txt")));
        var retriedV3 = await grain.WriteAsync(Leader, Upload("t1", "V3-ORPHAN-BODY", "orphan.txt", "orphan-cmd-3", "add"));
        Assert.Equal(3, retriedV3.Meta.Version);
        Assert.Equal("V3-ORPHAN-BODY", Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64)));
        Assert.True(File.Exists(Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-orphan__v1__orphan.txt")));
        Assert.True(File.Exists(Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-orphan__v2__orphan.txt")));
        Assert.True(File.Exists(Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-orphan__v3__orphan.txt")));
    }

    [Fact]
    public async Task Grain_ready_metadata_with_missing_or_tampered_file_reports_explicit_errors()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartHostAsync(ws, root);
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-integrity"));
        var body = "INTEGRITY-BODY-0123456789";
        await grain.WriteAsync(Leader, Upload("t1", body, "report.txt", "integrity-1"));
        var path = Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-integrity__v1__report.txt");
        Assert.True(File.Exists(path));
        var tampered = "XXXX" + body.Substring(4);
        await File.WriteAllTextAsync(path, tampered);
        await ExpectAttAsync(() => grain.GetContentAsync(Leader), "attachment_integrity_failed", 409);
        File.Delete(path);
        await ExpectAttAsync(() => grain.GetContentAsync(Leader), "attachment_missing", 410);
        Assert.Equal("ready", (await grain.GetAsync(Leader)).Status);
    }

    [Fact]
    public async Task Grain_multi_team_same_workspace_uses_per_team_content_roots()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root }, new TeamRegistration { TeamId = "team2", WorkspaceRoot = root } };
        await using var host = await StartHostAsync(ws, root, teams);
        var first = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-multi"));
        var second = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team2", "att-multi"));
        await first.WriteAsync(Leader, Upload("t1", "TEAM1-BODY", "same.txt", "multi-1"));
        await second.WriteAsync(Leader, Upload("t1", "TEAM2-BODY", "same.txt", "multi-2"));
        var p1 = Path.Combine(root, ".moss-team", "teams", "team1", "_root", "attachments", "team", "att-multi__v1__same.txt");
        var p2 = Path.Combine(root, ".moss-team", "teams", "team2", "_root", "attachments", "team", "att-multi__v1__same.txt");
        Assert.True(File.Exists(p1));
        Assert.True(File.Exists(p2));
        Assert.Equal("TEAM1-BODY", await File.ReadAllTextAsync(p1));
        Assert.Equal("TEAM2-BODY", await File.ReadAllTextAsync(p2));
    }

    private sealed class ChunkedStream : Stream
    {
        private readonly byte[] data;
        private readonly int chunk;
        private int offset;
        public ChunkedStream(byte[] data, int chunk) { this.data = data; this.chunk = chunk; }
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => data.Length;
        public override long Position { get => offset; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));
        public override int Read(Span<byte> buffer)
        {
            var take = Math.Min(Math.Min(chunk, buffer.Length), data.Length - offset);
            if (take <= 0) return 0;
            data.AsSpan(offset, take).CopyTo(buffer);
            offset += take;
            return take;
        }
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            var take = Math.Min(Math.Min(chunk, buffer.Length), data.Length - offset);
            if (take <= 0) return ValueTask.FromResult(0);
            data.AsSpan(offset, take).CopyTo(buffer.Span);
            offset += take;
            return ValueTask.FromResult(take);
        }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    private sealed class ThrowingStream : Stream
    {
        private readonly byte[] prefix;
        private bool thrown;
        public ThrowingStream(byte[] prefix) { this.prefix = prefix; }
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => 0; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new IOException("injected stream failure");
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (thrown) return ValueTask.FromException<int>(new IOException("injected stream failure"));
            thrown = true;
            var take = Math.Min(prefix.Length, buffer.Length);
            prefix.AsSpan(0, take).CopyTo(buffer.Span);
            return ValueTask.FromResult(take);
        }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
