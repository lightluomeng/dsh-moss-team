using System.Security.Cryptography;
using System.Text;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentP4Tests
{
    private static readonly DiscussionActor Leader = DiscussionActor.Session("sess-leader");
    private static readonly DiscussionActor Member = DiscussionActor.Session("sess-dev");

    private static byte[] Bytes(string text) => Encoding.UTF8.GetBytes(text);

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, string root, AttachmentStorageOptions? options = null)
    {
        AttachmentTestHooks.Reset();
        AttachmentTestHooks.AllowDirectRead = true;
        var host = await HostHandle.StartWithConfigAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, _ => { }, configureServices: services => { if (options is not null) services.AddSingleton(options); });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var bound = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", initial.LeaderEpoch, reason: "test-setup");
        await host.Commands.UpsertMemberAsync("team1", "dev-1", "Developer One", "member", "sess-dev", "descriptor", null, bound.LeaderEpoch);
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "t1")).InitializeAsync("Task One");
        return host;
    }

    private static AttachmentWriteRequest Upload(string taskId, string text, string name = "report.txt", string operation = "upload", string? commandId = null, string mime = "text/plain") => new()
    {
        Operation = operation, TaskId = taskId, Name = name, Mime = mime, Size = Encoding.UTF8.GetByteCount(text), ContentBase64 = Convert.ToBase64String(Bytes(text)), CommandId = commandId,
    };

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

    private static async Task<string> PhysicalAsync(HostHandle host, string attachmentId, string actor = "sess-leader", string taskId = "t1")
    {
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", attachmentId));
        var descriptor = await grain.GetContentDescriptorAsync(DiscussionActor.Session(actor));
        var store = new FileAttachmentBlobStore(host.RegistryProvider);
        return store.ResolvePhysicalPath("team1", descriptor.RelativePath, descriptor.ContentRootRelative);
    }

    [Fact]
    public async Task P4_backup_includes_attachment_manifest_restores_files_and_degrades_on_bad_or_legacy_backup()
    {
        const string body = "BACKUP-BODY-1-CONTENT";
        {
            using var ws = new TestWorkspace();
            var root = ws.Workspace("ws");
            await using var host = await StartAsync(ws, root);
            var ops = host.Services.GetRequiredService<TeamOpsService>();
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-b1"));
            await grain.WriteAsync(Member, Upload("t1", body, "note.txt", "upload", "p4-up-1"));
            var physical = await PhysicalAsync(host, "att-b1");
            var dir = Path.GetDirectoryName(physical)!;
            await File.WriteAllTextAsync(Path.Combine(dir, ".att-b1__v1__ignored.tmp"), "TEMP-MUST-NOT-BACKUP");

            var manifest = await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-p4-1" });
            Assert.True(manifest.AttachmentManifestIncluded);
            var att = Assert.Single(manifest.Files.Where(f => f.Role == "attachment"));
            Assert.Equal("att-b1", att.AttachmentId);
            Assert.Equal(1, att.Version);
            Assert.Equal(body, await File.ReadAllTextAsync(physical));
            Assert.Equal(Encoding.UTF8.GetByteCount(body), att.Bytes);
            Assert.Equal(Convert.ToHexString(SHA256.HashData(Bytes(body))).ToLowerInvariant(), att.Sha256);
            Assert.Equal((await grain.GetAsync(Leader)).BlobRef, att.RefId);
            Assert.StartsWith("_root/attachments/team/", att.RelativePath);
            Assert.Equal("team", att.TaskId);
            Assert.DoesNotContain(manifest.Files, f => f.Path.Contains("ignored.tmp", StringComparison.Ordinal));
            var backupDir = Path.Combine(ws.BackupDirectory, "team1", "ops", "backups", "bk-p4-1");
            var backupPhysical = Path.Combine(backupDir, att.Path!.Replace('/', Path.DirectorySeparatorChar));
            Assert.True(File.Exists(backupPhysical));
            Assert.Equal(body, await File.ReadAllTextAsync(backupPhysical));

            await File.WriteAllTextAsync(physical, "CURRENT-TAMPERED-XXXX");
            var restored = await ops.ApplyRestoreAsync("team1", "bk-p4-1", new TeamOpsRestoreRequest { Confirm = true, ConfirmTeamId = "team1" });
            Assert.True(restored.Applied);
            Assert.Equal("restored", restored.State);
            Assert.False(restored.DegradedAttachments);
            Assert.Equal(body, await File.ReadAllTextAsync(physical));
            var quarantined = Directory.GetFiles(Path.Combine(root, ".moss-team", "_quarantine", "restore"), "*", SearchOption.AllDirectories);
            Assert.Contains(quarantined, f => File.ReadAllText(f) == "CURRENT-TAMPERED-XXXX");
        }

        {
            using var ws = new TestWorkspace();
            var root = ws.Workspace("ws");
            await using var host = await StartAsync(ws, root);
            var ops = host.Services.GetRequiredService<TeamOpsService>();
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-b2"));
            await grain.WriteAsync(Member, Upload("t1", body, "note.txt", "upload", "p4-up-2"));
            var physical = await PhysicalAsync(host, "att-b2");
            var manifest = await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-p4-2" });
            var att = manifest.Files.Single(f => f.Role == "attachment");
            var backupPhysical = Path.Combine(ws.BackupDirectory, "team1", "ops", "backups", "bk-p4-2", att.Path!.Replace('/', Path.DirectorySeparatorChar));
            await File.WriteAllTextAsync(backupPhysical, "CORRUPT-BACKUP-COPY");
            await File.WriteAllTextAsync(physical, "TAMPER-AGAIN-YYYYYY");
            var verifiedBad = await ops.VerifyBackupAsync("team1", "bk-p4-2");
            Assert.True(verifiedBad.DegradedAttachments);
            Assert.Equal("degraded-attachments", verifiedBad.State);
            Assert.Contains(verifiedBad.MissingAttachmentRefs, r => r.StartsWith("att-b2@v1", StringComparison.Ordinal));
            var degraded = await ops.ApplyRestoreAsync("team1", "bk-p4-2", new TeamOpsRestoreRequest { Confirm = true, ConfirmTeamId = "team1" });
            Assert.True(degraded.Applied);
            Assert.Equal("degraded-attachments", degraded.State);
            Assert.True(degraded.DegradedAttachments);
            Assert.True(degraded.Degraded);
            Assert.Equal("TAMPER-AGAIN-YYYYYY", await File.ReadAllTextAsync(physical));

        }

        {
            using var ws = new TestWorkspace();
            var root = ws.Workspace("ws");
            await using var host = await StartAsync(ws, root);
            var ops = host.Services.GetRequiredService<TeamOpsService>();
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-b3"));
            await grain.WriteAsync(Member, Upload("t1", body, "note.txt", "upload", "p4-up-3"));
            var physical = await PhysicalAsync(host, "att-b3");
            await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-p4-3" });
            var manifestPath = Path.Combine(ws.BackupDirectory, "team1", "ops", "backups", "bk-p4-3", "manifest.json");
            var json = await File.ReadAllTextAsync(manifestPath);
            Assert.Contains("\"attachmentManifestIncluded\":true", json);
            await File.WriteAllTextAsync(manifestPath, json.Replace("\"attachmentManifestIncluded\":true", "\"attachmentManifestIncluded\":false"));
            await File.WriteAllTextAsync(physical, "OLD-TARGET-ZZZZZZZZ");
            var verifiedOld = await ops.VerifyBackupAsync("team1", "bk-p4-3");
            Assert.True(verifiedOld.DegradedAttachments);
            Assert.Equal("degraded-attachments", verifiedOld.State);
            Assert.Contains("attachment_manifest_missing", verifiedOld.Warnings);
            var restoreOld = await ops.ApplyRestoreAsync("team1", "bk-p4-3", new TeamOpsRestoreRequest { Confirm = true, ConfirmTeamId = "team1" });
            Assert.Equal("degraded-attachments", restoreOld.State);
            Assert.True(restoreOld.DegradedAttachments);
            Assert.Equal("OLD-TARGET-ZZZZZZZZ", await File.ReadAllTextAsync(physical));

        }
    }

    [Fact]
    public async Task P4_gc_marks_pending_with_grace_moves_to_quarantine_releases_usage_then_purges_by_retention()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var options = new AttachmentStorageOptions { RetainVersions = 1, RetainWindow = TimeSpan.FromDays(30), GcGrace = TimeSpan.FromHours(24), QuarantineRetention = TimeSpan.FromDays(7), QuarantineMaxBytes = 1024 * 1024 };
        await using var host = await StartAsync(ws, root, options);
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-gc"));
        await grain.WriteAsync(Member, Upload("t1", "GC-VERSION-ONE-BODY", "gc.txt", "upload", "gc-1"));
        await grain.WriteAsync(Member, Upload("t1", "GC-VERSION-TWO-BODY-LONGER", "gc.txt", "add", "gc-2"));
        var v2Path = await PhysicalAsync(host, "att-gc");
        var v1Path = v2Path.Replace("__v2__", "__v1__", StringComparison.Ordinal);
        Assert.True(File.Exists(v1Path));
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + (long)TimeSpan.FromDays(31).TotalMilliseconds;
        AttachmentTestHooks.NowMsOverride = now;
        try
        {
            var dry = await grain.CollectGarbageAsync(Leader, dryRun: true);
            Assert.Single(dry.DeletedRefs);
            Assert.Contains("v1-", dry.DeletedRefs[0]);
            Assert.Single(dry.KeptRefs);
            Assert.Contains("v2-", dry.KeptRefs[0]);
            Assert.True(File.Exists(v1Path));

            var marked = await grain.CollectGarbageAsync(Leader);
            Assert.Single(marked.PendingRefs);
            Assert.Empty(marked.DeletedRefs);
            Assert.True(File.Exists(v1Path));
            var stillPending = await grain.CollectGarbageAsync(Leader);
            Assert.Single(stillPending.PendingRefs);
            Assert.Empty(stillPending.DeletedRefs);
            Assert.True(File.Exists(v1Path));

            AttachmentTestHooks.NowMsOverride = now + (long)TimeSpan.FromHours(25).TotalMilliseconds;
            var moved = await grain.CollectGarbageAsync(Leader);
            Assert.Single(moved.QuarantinedRefs);
            Assert.Single(moved.DeletedRefs);
            Assert.False(string.IsNullOrEmpty(moved.RunId));
            Assert.False(File.Exists(v1Path));
            Assert.True(File.Exists(v2Path));
            var qFile = Path.Combine(root, ".moss-team", "_quarantine", "gc", moved.RunId, "files", "_root", "attachments", "team", Path.GetFileName(v1Path));
            Assert.True(File.Exists(qFile));
            Assert.Equal("GC-VERSION-ONE-BODY", await File.ReadAllTextAsync(qFile));
            var manifestPath = Path.Combine(root, ".moss-team", "_quarantine", "gc", moved.RunId, "manifest.json");
            var manifestText = await File.ReadAllTextAsync(manifestPath);
            Assert.Contains("\"role\":\"attachment\"", manifestText);
            Assert.Contains("\"attachmentId\":\"att-gc\"", manifestText);
            Assert.Contains("\"reason\":\"gc_history\"", manifestText);
            Assert.Contains("\"sha256\":", manifestText);
            Assert.Empty((await grain.CollectGarbageAsync(Leader)).DeletedRefs);

            var maintenance = new AttachmentMaintenanceService(host.Grains, host.RegistryProvider, host.Services.GetRequiredService<TeamOpsBarrier>(), options, () => AttachmentTestHooks.NowMsOverride ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            var usage = await maintenance.GetUsageAsync("team1", Leader);
            Assert.Equal(1, usage.TeamFiles);
            Assert.Equal("GC-VERSION-TWO-BODY-LONGER".Length, usage.TeamBytes);
            await ExpectAttAsync(() => maintenance.GetUsageAsync("team1", Member), "forbidden", 403);
            await ExpectAttAsync(() => maintenance.PurgeQuarantineAsync("team1", Member, approve: true), "forbidden", 403);

            var purgeDry = await maintenance.PurgeQuarantineAsync("team1", Leader, approve: false, dryRun: true);
            Assert.Empty(purgeDry.Purged);
            Assert.True(File.Exists(qFile));
            AttachmentTestHooks.NowMsOverride = now + (long)TimeSpan.FromDays(9).TotalMilliseconds;
            var purged = await maintenance.PurgeQuarantineAsync("team1", Leader, approve: false, dryRun: false);
            Assert.Single(purged.Purged);
            Assert.Equal("att-gc", purged.Purged[0].AttachmentId);
            Assert.False(File.Exists(qFile));
            Assert.False(File.Exists(manifestPath));
            var usageAfter = await maintenance.GetUsageAsync("team1", Leader);
            Assert.Equal(1, usageAfter.TeamFiles);
        }
        finally { AttachmentTestHooks.NowMsOverride = null; }
    }

    [Fact]
    public async Task P4_l1_and_team_quota_soft_hard_reject_without_touching_existing_versions_and_disk_watermark_507()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var options = new AttachmentStorageOptions { L1HardMaxBytes = 1000, L1HardMaxFiles = 10, TeamHardMaxBytes = 100000, TeamHardMaxFiles = 100, SoftThresholdRatio = 0.8 };
        await using (var host = await StartAsync(ws, root, options))
        {
            var a = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-qa"));
            await a.WriteAsync(Member, Upload("t1", new string('a', 400), "a.txt", "upload", "q-a1"));
            var maintenance = new AttachmentMaintenanceService(host.Grains, host.RegistryProvider, host.Services.GetRequiredService<TeamOpsBarrier>(), options);
            var usage1 = await maintenance.GetUsageAsync("team1", Leader);
            Assert.Equal(400, usage1.TeamBytes);
            Assert.False(usage1.L1.Single(i => i.L1Id == "_root").SoftLimitExceeded);
            var b = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-qb"));
            await b.WriteAsync(Member, Upload("t1", new string('b', 400), "b.txt", "upload", "q-b1"));
            var usage2 = await maintenance.GetUsageAsync("team1", Leader);
            Assert.Equal(800, usage2.TeamBytes);
            Assert.True(usage2.L1.Single(i => i.L1Id == "_root").SoftLimitExceeded);
            Assert.Contains("l1_soft_limit_exceeded:_root", usage2.Alerts);

            var c = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-qc"));
            var l1Error = await ExpectAttAsync(() => c.WriteAsync(Member, Upload("t1", new string('c', 300), "c.txt", "upload", "q-c1")), "attachment_quota_exceeded", 413);
            Assert.Equal("l1", l1Error.Details["scope"]);
            await ExpectAttAsync(() => c.GetAsync(Leader), "not_found", 404);
            Assert.False(File.Exists(Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-qc__v1__c.txt")));

            await b.WriteAsync(Member, Upload("t1", new string('d', 100), "b.txt", "add", "q-b2"));
            Assert.Equal(2, (await b.GetAsync(Leader)).Version);
            Assert.Equal(new string('d', 100), Encoding.UTF8.GetString(Convert.FromBase64String((await b.GetContentAsync(Leader)).Base64)));
            Assert.True(File.Exists(Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-qb__v1__b.txt")));
            await ExpectAttAsync(() => a.WriteAsync(Member, Upload("t1", new string('e', 200), "a.txt", "add", "q-a2")), "attachment_quota_exceeded", 413);
            Assert.Equal(1, (await a.GetAsync(Leader)).Version);
            Assert.Equal(new string('a', 400), Encoding.UTF8.GetString(Convert.FromBase64String((await a.GetContentAsync(Leader)).Base64)));
            var usage3 = await maintenance.GetUsageAsync("team1", Leader);
            Assert.Equal(900, usage3.TeamBytes);
            Assert.Equal(3, usage3.TeamFiles);
            Assert.Equal(2, usage3.RejectedReservationsTotal);
            Assert.True(usage3.L1.Single(i => i.L1Id == "_root").SoftLimitExceeded);
            Assert.Contains("l1_soft_limit_exceeded:_root", usage3.Alerts);
        }

        using var wsTeam = new TestWorkspace();
        var rootTeam = wsTeam.Workspace("ws");
        var teamOptions = new AttachmentStorageOptions { L1HardMaxBytes = 100000, L1HardMaxFiles = 100, TeamHardMaxBytes = 1200, TeamHardMaxFiles = 10, SoftThresholdRatio = 0.8 };
        await using (var hostTeam = await StartAsync(wsTeam, rootTeam, teamOptions))
        {
            var ta = hostTeam.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-ta"));
            var tb = hostTeam.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-tb"));
            await ta.WriteAsync(Member, Upload("t1", new string('a', 500), "ta.txt", "upload", "t-a"));
            await tb.WriteAsync(Member, Upload("t1", new string('b', 500), "tb.txt", "upload", "t-b"));
            var teamMaint = new AttachmentMaintenanceService(hostTeam.Grains, hostTeam.RegistryProvider, hostTeam.Services.GetRequiredService<TeamOpsBarrier>(), teamOptions);
            var teamUsage = await teamMaint.GetUsageAsync("team1", Leader);
            Assert.True(teamUsage.TeamSoftLimitExceeded);
            Assert.Contains("team_soft_limit_exceeded", teamUsage.Alerts);
            var tc = hostTeam.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-tc"));
            var teamError = await ExpectAttAsync(() => tc.WriteAsync(Member, Upload("t1", new string('c', 300), "tc.txt", "upload", "t-c")), "attachment_quota_exceeded", 413);
            Assert.Equal("team", teamError.Details["scope"]);
            await ExpectAttAsync(() => tc.GetAsync(Leader), "not_found", 404);
            var updateError = await ExpectAttAsync(() => ta.WriteAsync(Member, Upload("t1", new string('x', 300), "ta.txt", "add", "t-a2")), "attachment_quota_exceeded", 413);
            Assert.Equal("team", updateError.Details["scope"]);
            Assert.Equal(1, (await ta.GetAsync(Leader)).Version);
            Assert.Equal(new string('a', 500), Encoding.UTF8.GetString(Convert.FromBase64String((await ta.GetContentAsync(Leader)).Base64)));
            Assert.True(File.Exists(Path.Combine(rootTeam, ".moss-team", "_root", "attachments", "team", "att-ta__v1__ta.txt")));
            var teamUsage3 = await teamMaint.GetUsageAsync("team1", Leader);
            Assert.Equal(1000, teamUsage3.TeamBytes);
            Assert.Equal(2, teamUsage3.TeamFiles);
            Assert.Equal(2, teamUsage3.RejectedReservationsTotal);
        }

        using var ws2 = new TestWorkspace();
        var root2 = ws2.Workspace("ws");
        var diskOptions = new AttachmentStorageOptions { DiskWatermarkBytes = long.MaxValue / 2 };
        await using (var host2 = await StartAsync(ws2, root2, diskOptions))
        {
            var g = host2.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-disk"));
            await ExpectAttAsync(() => g.WriteAsync(Member, Upload("t1", "DISK-FULL-BODY", "d.txt", "upload", "disk-1")), "insufficient_storage", 507);
            await ExpectAttAsync(() => g.GetAsync(Leader), "not_found", 404);
            var maintenance = new AttachmentMaintenanceService(host2.Grains, host2.RegistryProvider, host2.Services.GetRequiredService<TeamOpsBarrier>(), diskOptions);
            var usage = await maintenance.GetUsageAsync("team1", Leader);
            Assert.Equal(0, usage.TeamBytes);
            Assert.Equal(0, usage.TeamFiles);
            Assert.Equal(0, usage.ActiveReservations);
            Assert.False(File.Exists(Path.Combine(root2, ".moss-team", "_root", "attachments", "team", "att-disk__v1__d.txt")));
        }
    }

    [Fact]
    public async Task P4_barrier_blocks_attachment_write_and_gc_until_released()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        var barrier = host.Services.GetRequiredService<TeamOpsBarrier>();
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-barrier"));
        var hold = await barrier.EnterBarrierAsync("team1", 1000);
        var write = grain.WriteAsync(Member, Upload("t1", "BARRIER-BODY", "bar.txt", "upload", "bar-1"));
        await Task.Delay(150);
        Assert.False(write.IsCompleted);
        hold.Dispose();
        var receipt = await write.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("ready", receipt.Meta.Status);
        Assert.True(barrier.ActiveWrites("team1") == 0);

        var hold2 = await barrier.EnterBarrierAsync("team1", 1000);
        var gc = grain.CollectGarbageAsync(Leader);
        await Task.Delay(150);
        Assert.False(gc.IsCompleted);
        hold2.Dispose();
        var gcResult = await gc.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.NotNull(gcResult);
    }

    [Fact]
    public async Task P4_stale_temp_and_orphans_move_to_quarantine_with_ttl_and_limit_checks()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var options = new AttachmentStorageOptions { TempFileTtl = TimeSpan.FromHours(1), OrphanGrace = TimeSpan.FromHours(1), QuarantineMaxBytes = 1024 * 1024 };
        await using var host = await StartAsync(ws, root, options);
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-keep"));
        await grain.WriteAsync(Member, Upload("t1", "KEEP-BODY", "keep.txt", "upload", "keep-1"));
        var keep = await PhysicalAsync(host, "att-keep");
        var dir = Path.GetDirectoryName(keep)!;
        var temp = Path.Combine(dir, ".att-stale__v1__temp.tmp");
        var orphan = Path.Combine(dir, "att-orphan__v1__gone.txt");
        var recent = Path.Combine(dir, "att-recent__v1__new.txt");
        await File.WriteAllTextAsync(temp, "STALE-TEMP-BODY");
        await File.WriteAllTextAsync(orphan, "ORPHAN-BODY-OLD");
        await File.WriteAllTextAsync(recent, "RECENT-ORPHAN-BODY");
        var old = DateTime.UtcNow.AddHours(-3);
        File.SetLastWriteTimeUtc(temp, old);
        File.SetLastWriteTimeUtc(orphan, old);
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var maintenance = new AttachmentMaintenanceService(host.Grains, host.RegistryProvider, host.Services.GetRequiredService<TeamOpsBarrier>(), options, () => now);
        await ExpectAttAsync(() => maintenance.SweepStaleAsync("team1", Member, new[] { "_root/attachments/team/att-keep__v1__keep.txt" }), "forbidden", 403);
        var sweep = await maintenance.SweepStaleAsync("team1", Leader, new[] { "_root/attachments/team/att-keep__v1__keep.txt" });
        Assert.Contains(sweep.StaleTemp, p => p.EndsWith(".tmp", StringComparison.Ordinal));
        Assert.Single(sweep.Orphans);
        Assert.Equal(2, sweep.Quarantined.Count);
        Assert.False(File.Exists(temp));
        Assert.False(File.Exists(orphan));
        Assert.True(File.Exists(recent));
        Assert.True(File.Exists(keep));
        var qRoot = Path.Combine(root, ".moss-team", "_quarantine", "gc", sweep.RunId, "files");
        Assert.True(Directory.Exists(qRoot));
        Assert.NotEmpty(Directory.GetFiles(qRoot, "*", SearchOption.AllDirectories));
        var runs = await maintenance.ListQuarantineAsync("team1", Leader);
        Assert.Single(runs);
        Assert.Equal(2, runs[0].Entries.Count);
        Assert.All(runs[0].Entries, e => Assert.Equal("stale_file", e.Role));
        Assert.Contains(runs[0].Entries, e => e.Reason == "stale_temp");
        Assert.Contains(runs[0].Entries, e => e.Reason == "orphan");

        var tight = new AttachmentStorageOptions { TempFileTtl = TimeSpan.FromMinutes(1), OrphanGrace = TimeSpan.FromMinutes(1), QuarantineMaxBytes = 4 };
        var bigTemp = Path.Combine(dir, ".att-big__v1__big.tmp");
        await File.WriteAllTextAsync(bigTemp, "THIS-TEMP-IS-BIGGER-THAN-QUOTA");
        File.SetLastWriteTimeUtc(bigTemp, DateTime.UtcNow.AddHours(-2));
        var tightMaint = new AttachmentMaintenanceService(host.Grains, host.RegistryProvider, host.Services.GetRequiredService<TeamOpsBarrier>(), tight, () => now);
        var blocked = await tightMaint.SweepStaleAsync("team1", Leader, new[] { "_root/attachments/team/att-keep__v1__keep.txt" });
        Assert.Contains(blocked.Skipped, p => p.EndsWith(".tmp", StringComparison.Ordinal));
        Assert.Contains("quarantine_limit_exceeded", blocked.Alerts);
        Assert.True(File.Exists(bigTemp));
    }
}
