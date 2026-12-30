using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Orleans.Serialization;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentIntegrationTests
{
    private static readonly DiscussionActor Leader = DiscussionActor.Session("sess-leader");
    private static readonly DiscussionActor Member = DiscussionActor.Session("sess-dev");

    private static string Hex(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static string Hex(string text) => Hex(Encoding.UTF8.GetBytes(text));

    private static AttachmentException ExpectAtt(Exception? error, string code, int http)
    {
        Assert.NotNull(error);
        var attachment = AttachmentErrors.Find(error);
        Assert.True(attachment is not null, $"expected attachment error '{code}', got {error!.GetType().Name}: {error.Message}");
        Assert.Equal(code, attachment!.Code);
        Assert.Equal(http, attachment.Http);
        return attachment;
    }

    private static async Task<AttachmentException> ExpectAttAsync(Func<Task> action, string code, int http)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); } catch (Exception error) { caught = error; }
        return ExpectAtt(caught, code, http);
    }

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, string root, AttachmentStorageOptions? options = null)
    {
        AttachmentTestHooks.Reset();
        AttachmentMaintenanceTestHooks.Reset();
        AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy;
        AttachmentTestHooks.AllowDirectRead = true;
        var host = await HostHandle.StartWithConfigAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } }, _ => { }, configureServices: services => { if (options is not null) services.AddSingleton(options); });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var bound = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", initial.LeaderEpoch, reason: "test-setup");
        await host.Commands.UpsertMemberAsync("team1", "dev-1", "Developer One", "member", "sess-dev", "descriptor", null, bound.LeaderEpoch);
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "t1")).InitializeAsync("Task One");
        await host.Commands.PatchConfigAsync("team1", null, new Dictionary<string, string?> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "reviewed,review,docs,final" }, expectedLeaderEpoch: bound.LeaderEpoch);
        return host;
    }

    private static AttachmentWriteRequest Upload(string taskId, string text, string name = "report.txt", string? commandId = null, string operation = "upload") => new()
    {
        Operation = operation, TaskId = taskId, Name = name, Mime = "text/plain", Size = Encoding.UTF8.GetByteCount(text), ContentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(text)), CommandId = commandId,
    };

    private static Serializer SerializerOf(HostHandle host) => host.Services.GetRequiredService<Serializer>();

    private static string DbPath(HostHandle host) => host.RegistryProvider.Current!.TryGet("team1", out var registration) ? registration.DbPathResolved : throw new InvalidOperationException("team db missing");

    private static byte[] Envelope(Orleans.Transactions.TransactionalStateRecord<AttachmentState> record, Serializer serializer)
    {
        var payload = serializer.SerializeToArray(record);
        var recordType = typeof(Orleans.Transactions.TransactionalStateRecord<AttachmentState>);
        var typeName = Encoding.UTF8.GetBytes(recordType.FullName + "|" + recordType.Assembly.GetName().Name);
        var bytes = new byte[4 + 1 + 2 + typeName.Length + payload.Length];
        Buffer.BlockCopy(Encoding.ASCII.GetBytes("DMTG"), 0, bytes, 0, 4);
        bytes[4] = 1;
        bytes[5] = (byte)(typeName.Length & 0xFF);
        bytes[6] = (byte)((typeName.Length >> 8) & 0xFF);
        Buffer.BlockCopy(typeName, 0, bytes, 7, typeName.Length);
        Buffer.BlockCopy(payload, 0, bytes, 7 + typeName.Length, payload.Length);
        return bytes;
    }

    private static Orleans.Transactions.TransactionalStateRecord<AttachmentState> DecodeRecord(byte[] bytes, Serializer serializer)
    {
        Assert.Equal((byte)'D', bytes[0]);
        Assert.Equal((byte)'M', bytes[1]);
        Assert.Equal((byte)'T', bytes[2]);
        Assert.Equal((byte)'G', bytes[3]);
        var typeLength = bytes[5] | (bytes[6] << 8);
        var payload = new byte[bytes.Length - 7 - typeLength];
        Buffer.BlockCopy(bytes, 7 + typeLength, payload, 0, payload.Length);
        return serializer.Deserialize<Orleans.Transactions.TransactionalStateRecord<AttachmentState>>(payload) ?? throw new InvalidOperationException("record decode failed");
    }

    private static async Task<Orleans.Transactions.TransactionalStateRecord<AttachmentState>> ReadRecordAsync(HostHandle host, string attachmentId)
    {
        await using var connection = new SqliteConnection("Data Source=" + DbPath(host) + ";Mode=ReadOnly;Pooling=False");
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT payload FROM grain_state WHERE state_name='attachment' AND grain_id=$gid";
        command.Parameters.AddWithValue("$gid", "team/team1/attachment/" + attachmentId);
        var payload = await command.ExecuteScalarAsync();
        Assert.NotNull(payload);
        return DecodeRecord((byte[])payload!, SerializerOf(host));
    }

    private static async Task<AttachmentState> ReadStateAsync(HostHandle host, string attachmentId) => (await ReadRecordAsync(host, attachmentId)).CommittedState;

    private static async Task MutateStateAsync(HostHandle host, string attachmentId, Action<AttachmentState> mutate)
    {
        var record = await ReadRecordAsync(host, attachmentId);
        mutate(record.CommittedState);
        var envelope = Envelope(record, SerializerOf(host));
        await using var connection = new SqliteConnection("Data Source=" + DbPath(host) + ";Pooling=False;Default Timeout=15");
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandText = "UPDATE grain_state SET payload=$p, updated_at=$u WHERE state_name='attachment' AND grain_id=$gid";
        command.Parameters.AddWithValue("$gid", "team/team1/attachment/" + attachmentId);
        command.Parameters.AddWithValue("$p", envelope);
        command.Parameters.AddWithValue("$u", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        Assert.Equal(1, await command.ExecuteNonQueryAsync());
    }

    private static async Task InsertRowAsync(HostHandle host, string attachmentId, byte[] envelope)
    {
        await using var connection = new SqliteConnection("Data Source=" + DbPath(host) + ";Pooling=False;Default Timeout=15");
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandText = "INSERT INTO grain_state(state_name,grain_id,etag,payload,updated_at) VALUES('attachment',$gid,$etag,$p,$u)";
        command.Parameters.AddWithValue("$gid", "team/team1/attachment/" + attachmentId);
        command.Parameters.AddWithValue("$etag", "seed-" + Guid.NewGuid().ToString("N"));
        command.Parameters.AddWithValue("$p", envelope);
        command.Parameters.AddWithValue("$u", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        await command.ExecuteNonQueryAsync();
    }

    private static async Task DeleteRowAsync(HostHandle host, string attachmentId)
    {
        await using var connection = new SqliteConnection("Data Source=" + DbPath(host) + ";Pooling=False;Default Timeout=15");
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandText = "DELETE FROM grain_state WHERE state_name='attachment' AND grain_id=$gid";
        command.Parameters.AddWithValue("$gid", "team/team1/attachment/" + attachmentId);
        await command.ExecuteNonQueryAsync();
    }

    private static async Task<string> SeedLegacyAsync(HostHandle host, string root, string attachmentId, string taskId, string name, string content)
    {
        var tempId = "seedtmp" + Guid.NewGuid().ToString("N")[..12];
        var tempGrain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", tempId));
        var receipt = await tempGrain.WriteAsync(Member, Upload("t1", content, name, "seed-" + tempId, "upload"));
        Assert.Equal("ready", receipt.Meta.Status);
        var record = await ReadRecordAsync(host, tempId);
        var state = record.CommittedState;
        var bytes = Encoding.UTF8.GetBytes(content);
        var sha = Hex(bytes);
        var blobRef = AttachmentRules.BlobRefPrefix + "team1/" + attachmentId + "/v1-" + sha + ".bin";
        state.AttachmentId = attachmentId; state.TaskId = taskId; state.RelativePath = ""; state.L1Id = ""; state.ContentRootRelative = ""; state.BlobRef = blobRef;
        state.Versions = new List<AttachmentVersionRecord>(); state.MigratedAtMs = 0; state.MigratedVersion = 0; state.MigratedSha256 = ""; state.MigratedBlobRef = "";
        state.OriginalName = name; state.Name = name; state.Sha256 = sha; state.Size = bytes.LongLength;
        state.Status = "ready"; state.QuarantineReason = ""; state.PendingUpload = null; state.QuotaReservationBytes = 0;
        await InsertRowAsync(host, attachmentId, Envelope(record, SerializerOf(host)));
        await DeleteRowAsync(host, tempId);
        var rootTeamDir = Path.Combine(root, ".moss-team", "_root", "attachments", "team");
        if (Directory.Exists(rootTeamDir)) foreach (var existing in Directory.GetFiles(rootTeamDir, tempId + "__*")) File.Delete(existing);
        await host.Grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key("team1")).ReleaseUsageAsync("_root", bytes.LongLength, 1);
        var dir = Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", attachmentId);
        Directory.CreateDirectory(dir);
        await File.WriteAllTextAsync(Path.Combine(dir, "v1-" + sha + ".bin"), content);
        return blobRef;
    }

    private static async Task SeedHistoricalUnaccountedAsync(HostHandle host, string root, string attachmentId, string name, string oldBody, string curBody)
    {
        var tempId = "seedhist" + Guid.NewGuid().ToString("N")[..10];
        var tempGrain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", tempId));
        Assert.Equal("ready", (await tempGrain.WriteAsync(Member, Upload("t1", oldBody, name, "seed1-" + tempId))).Meta.Status);
        Assert.Equal("ready", (await tempGrain.WriteAsync(Member, Upload("t1", curBody, name, "seed2-" + tempId, "add"))).Meta.Status);
        var record = await ReadRecordAsync(host, tempId);
        var state = record.CommittedState;
        var dir = Path.Combine(root, ".moss-team", "_root", "attachments", "team");
        foreach (var version in state.Versions)
        {
            var oldFile = Path.Combine(dir, tempId + "__v" + version.Version + "__" + name);
            var newFile = Path.Combine(dir, attachmentId + "__v" + version.Version + "__" + name);
            Assert.True(File.Exists(oldFile));
            File.Move(oldFile, newFile);
            version.RelativePath = "_root/attachments/team/" + attachmentId + "__v" + version.Version + "__" + name;
        }
        var oldRec = state.Versions.Single(v => v.Version == 1);
        var curRec = state.Versions.Single(v => v.Version == 2);
        oldRec.BlobRef = AttachmentRules.BlobRefPrefix + "team1/" + attachmentId + "/v1-" + Hex(oldBody) + ".bin";
        oldRec.QuotaAccounted = false;
        curRec.BlobRef = AttachmentRules.BlobRefPrefix + "team1/" + attachmentId + "/v2-" + Hex(curBody) + ".bin";
        curRec.QuotaAccounted = true;
        state.AttachmentId = attachmentId;
        state.RelativePath = curRec.RelativePath;
        state.BlobRef = curRec.BlobRef;
        state.Sha256 = Hex(curBody);
        state.Size = Encoding.UTF8.GetByteCount(curBody);
        await InsertRowAsync(host, attachmentId, Envelope(record, SerializerOf(host)));
        await DeleteRowAsync(host, tempId);
    }

    private static async Task SetupBoardAsync(HostHandle host)
    {
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "int-root", Title = "Root L1", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "int-module", ParentId = "m1", Title = "Module", Kind = "module" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "int-leaf", ParentId = "m1.1", Title = "Leaf", Kind = "impl" });
        var state = await board.GetBoardAsync();
        Assert.Contains("m1.1.1", state.Nodes.Keys);
    }

    [Fact]
    public async Task Integration_upload_combines_upload_nonce_barrier_and_quota_accounting()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var options = new AttachmentStorageOptions { L1HardMaxBytes = 1000, L1HardMaxFiles = 10, TeamHardMaxBytes = 100000, TeamHardMaxFiles = 100, SoftThresholdRatio = 0.8 };
        await using var host = await StartAsync(ws, root, options);
        var barrier = host.Services.GetRequiredService<TeamOpsBarrier>();
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-int-up"));
        const string body = "INTEGRATION-UPLOAD-BODY";
        var hold = await barrier.EnterBarrierAsync("team1", 1000);
        var blocked = grain.WriteAsync(Member, Upload("t1", body, "up.txt", "int-up-1"));
        await Task.Delay(200);
        Assert.False(blocked.IsCompleted);
        hold.Dispose();
        var receipt = await blocked.WaitAsync(TimeSpan.FromSeconds(15));
        Assert.Equal("ready", receipt.Meta.Status);
        Assert.Equal(1, receipt.Meta.Version);
        Assert.Equal(0, barrier.ActiveWrites("team1"));
        var raw = await ReadStateAsync(host, "att-int-up");
        Assert.Null(raw.PendingUpload);
        Assert.Equal(0, raw.QuotaReservationBytes);
        var version = Assert.Single(raw.Versions);
        Assert.Equal(1, version.Version);
        Assert.True(version.QuotaAccounted);
        Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-int-up/v1-" + Hex(body) + ".bin", raw.BlobRef);
        var usage = await host.Grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key("team1")).GetUsageAsync();
        Assert.Equal(1, usage.TeamFiles);
        Assert.Equal(Encoding.UTF8.GetByteCount(body), usage.TeamBytes);
        var second = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-int-over"));
        await ExpectAttAsync(() => second.WriteAsync(Member, Upload("t1", new string('z', 990), "over.txt", "int-up-2")), "attachment_quota_exceeded", 413);
        var usageAfter = await host.Grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key("team1")).GetUsageAsync();
        Assert.Equal(1, usageAfter.TeamFiles);
        Assert.Equal(Encoding.UTF8.GetByteCount(body), usageAfter.TeamBytes);
        Assert.Equal(0, usageAfter.ReservedFiles);
        Assert.Equal(0, usageAfter.ReservedBytes);
    }

    [Fact]
    public async Task Integration_migration_runs_under_barrier_and_reserves_commits_and_releases_quota()
    {
        const string body = "MIGRATION-QUOTA-BODY-LONGER-THAN-TEN";
        {
            using var ws = new TestWorkspace();
            var root = ws.Workspace("ws");
            var tight = new AttachmentStorageOptions { L1HardMaxBytes = 40, L1HardMaxFiles = 10, TeamHardMaxBytes = 100000, TeamHardMaxFiles = 100, SoftThresholdRatio = 0.8 };
            await using var host = await StartAsync(ws, root, tight);
            await SetupBoardAsync(host);
            var fill = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-fill"));
            var fillReceipt = await fill.WriteAsync(Member, Upload("m1.1.1", new string('f', 30), "fill.txt", "int-fill-1"));
            Assert.Equal("ready", fillReceipt.Meta.Status);
            await SeedLegacyAsync(host, root, "att-mig-q", "m1.1.1", "mig-q.txt", body);
            var service = new AttachmentMigrationService(host.RegistryProvider, host.Grains, SerializerOf(host), host.Services.GetRequiredService<TeamOpsBarrier>());
            var result = await service.ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "int-mig-q", NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
            var outcome = result.Outcomes.Single(o => o.AttachmentId == "att-mig-q");
            Assert.Equal("failed", outcome.Outcome);
            Assert.Contains("attachment_quota_exceeded", outcome.Detail);
            Assert.Contains("attachment_quota_exceeded", outcome.Reasons);
            var raw = await ReadStateAsync(host, "att-mig-q");
            Assert.Equal("ready", raw.Status);
            Assert.Equal("", raw.RelativePath);
            Assert.Empty(raw.Versions);
            Assert.False(File.Exists(Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1", "att-mig-q__v1__mig-q.txt")));
            Assert.True(File.Exists(Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-mig-q", "v1-" + Hex(body) + ".bin")));
            var usage = await host.Grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key("team1")).GetUsageAsync();
            Assert.Equal(1, usage.TeamFiles);
            Assert.Equal(30, usage.TeamBytes);
            Assert.Equal(0, usage.ReservedFiles);
        }
        {
            using var ws = new TestWorkspace();
            var root = ws.Workspace("ws");
            await using var host = await StartAsync(ws, root);
            await SetupBoardAsync(host);
            await SeedLegacyAsync(host, root, "att-mig-b", "m1.1.1", "mig-b.txt", body);
            var barrier = host.Services.GetRequiredService<TeamOpsBarrier>();
            var service = new AttachmentMigrationService(host.RegistryProvider, host.Grains, SerializerOf(host), barrier);
            var hold = await barrier.EnterBarrierAsync("team1", 1000);
            var run = service.ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "int-mig-b", NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
            await Task.Delay(200);
            Assert.False(run.IsCompleted);
            hold.Dispose();
            var result = await run.WaitAsync(TimeSpan.FromSeconds(20));
            var outcome = result.Outcomes.Single(o => o.AttachmentId == "att-mig-b");
            Assert.Equal("migrated", outcome.Outcome);
            Assert.Equal(0, barrier.ActiveWrites("team1"));
            var raw = await ReadStateAsync(host, "att-mig-b");
            Assert.Equal("ready", raw.Status);
            Assert.Equal("m1/attachments/m1.1.1/att-mig-b__v1__mig-b.txt", raw.RelativePath);
            var version = Assert.Single(raw.Versions);
            Assert.Equal(1, version.Version);
            Assert.True(version.QuotaAccounted);
            Assert.Equal(raw.BlobRef, version.BlobRef);
            Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-mig-b/v1-" + Hex(body) + ".bin", raw.MigratedBlobRef);
            Assert.Equal(1, raw.MigratedVersion);
            var usage = await host.Grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key("team1")).GetUsageAsync();
            Assert.Equal(1, usage.TeamFiles);
            Assert.Equal(Encoding.UTF8.GetByteCount(body), usage.TeamBytes);
            Assert.Equal(0, usage.ReservedFiles);
            Assert.True(File.Exists(Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1", "att-mig-b__v1__mig-b.txt")));
            Assert.True(File.Exists(Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-mig-b", "v1-" + Hex(body) + ".bin")));
            var again = await service.ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "int-mig-b2", NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
            Assert.Equal("skipped", again.Outcomes.Single(o => o.AttachmentId == "att-mig-b").Outcome);
            var usageAfter = await host.Grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key("team1")).GetUsageAsync();
            Assert.Equal(1, usageAfter.TeamFiles);
            Assert.Equal(Encoding.UTF8.GetByteCount(body), usageAfter.TeamBytes);
        }
    }

    [Fact]
    public async Task Integration_sweep_requires_complete_metadata_backed_active_set_and_reconcile_agrees()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var options = new AttachmentStorageOptions { TempFileTtl = TimeSpan.FromHours(24), OrphanGrace = TimeSpan.FromHours(24), QuarantineMaxBytes = 1024 * 1024 };
        await using var host = await StartAsync(ws, root, options);
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-sweep"));
        await grain.WriteAsync(Member, Upload("t1", "SWEEP-ACTIVE-BODY", "sweep.txt", "sw-1"));
        var active = (await ReadStateAsync(host, "att-sweep")).RelativePath;
        Assert.False(string.IsNullOrEmpty(active));
        var store = new FileAttachmentBlobStore(host.RegistryProvider);
        var activeDir = Path.GetDirectoryName(store.ResolvePhysicalPath("team1", active, null))!;
        var ghost = Path.Combine(activeDir, "att-ghost__v1__ghost.txt");
        await File.WriteAllTextAsync(ghost, "GHOST-ORPHAN");
        File.SetLastWriteTimeUtc(ghost, DateTime.UtcNow.AddDays(-2));
        var maintenance = new AttachmentMaintenanceService(host.Grains, host.RegistryProvider, host.Services.GetRequiredService<TeamOpsBarrier>(), options, null, SerializerOf(host));
        await ExpectAttAsync(() => maintenance.SweepStaleAsync("team1", Leader, Array.Empty<string>(), dryRun: true), "attachment_sweep_active_set_required", 400);
        await ExpectAttAsync(() => maintenance.SweepStaleAsync("team1", Leader, Array.Empty<string>(), dryRun: false), "attachment_sweep_active_set_required", 400);
        await ExpectAttAsync(() => maintenance.SweepStaleAsync("team1", Leader, new[] { "_root/attachments/team/att-other__v1__x.txt" }, dryRun: true), "attachment_sweep_active_set_incomplete", 400);
        await ExpectAttAsync(() => maintenance.SweepStaleAsync("team1", Leader, new[] { "_root/attachments/team/att-other__v1__x.txt" }, dryRun: false), "attachment_sweep_active_set_incomplete", 400);
        Assert.True(File.Exists(ghost));
        var preview = await maintenance.SweepStaleAsync("team1", Leader, new[] { active }, dryRun: true);
        Assert.Contains("_root/attachments/team/att-ghost__v1__ghost.txt", preview.Orphans);
        Assert.DoesNotContain(active, preview.Orphans);
        Assert.Contains("_root/attachments/team/att-ghost__v1__ghost.txt", preview.Quarantined);
        Assert.True(File.Exists(ghost));
        var reconcile = new AttachmentReconcileService(host.RegistryProvider, host.Grains, SerializerOf(host));
        var scan = await reconcile.RunAsync("team1", new AttachmentReconcileOptions { Repair = false, NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
        Assert.Contains(scan.Issues, i => i.Kind == AttachmentReconcileIssueKinds.Orphan && i.RelativePath == "_root/attachments/team/att-ghost__v1__ghost.txt");
        Assert.DoesNotContain(scan.Issues, i => i.RelativePath == active);
        var swept = await maintenance.SweepStaleAsync("team1", Leader, new[] { active }, dryRun: false);
        Assert.Contains("_root/attachments/team/att-ghost__v1__ghost.txt", swept.Quarantined);
        Assert.False(File.Exists(ghost));
        Assert.True(File.Exists(store.ResolvePhysicalPath("team1", active, null)));
        Assert.Equal("SWEEP-ACTIVE-BODY", Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64)));
    }

    [Fact]
    public async Task Integration_backup_export_manifest_uses_p5_plan_and_version_records_restores_and_fails_closed_on_legacy()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        var ops = host.Services.GetRequiredService<TeamOpsService>();
        var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-int-bk"));
        await grain.WriteAsync(Member, Upload("t1", "BACKUP-V1-BODY", "bk.txt", "bk-1"));
        const string v2 = "BACKUP-V2-BODY-LONGER";
        var added = await grain.WriteAsync(Member, Upload("t1", v2, "bk.txt", "bk-2", "add"));
        Assert.Equal(2, added.Meta.Version);
        var tagged = await grain.UpdateTagsAsync(Leader, new AttachmentTagsPatch { ExpectedVersion = 2, Tags = new List<string> { "reviewed" }, CommandId = "bk-tag" });
        Assert.Equal(3, tagged.Meta.Version);
        var state = await ReadStateAsync(host, "att-int-bk");
        Assert.Equal(3, state.Version);
        Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-int-bk/v2-" + Hex(v2) + ".bin", state.BlobRef);
        var plan = AttachmentExportPackager.PlanFromStates("team1", new[] { state });
        var planned = Assert.Single(plan);
        Assert.Equal(2, planned.Version);
        Assert.Equal(state.BlobRef, plan[0].LogicalRef);
        var manifest = await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-int-1" });
        Assert.True(manifest.AttachmentManifestIncluded);
        var att = Assert.Single(manifest.Files.Where(f => f.Role == "attachment"));
        Assert.Equal("att-int-bk", att.AttachmentId);
        Assert.Equal(2, att.Version);
        Assert.NotEqual(state.Version, att.Version);
        Assert.Equal(state.BlobRef, att.RefId);
        Assert.Equal(Hex(v2), att.Sha256);
        Assert.Equal(Encoding.UTF8.GetByteCount(v2), att.Bytes);
        Assert.Equal("team", att.TaskId);
        var backupDir = Path.Combine(ws.BackupDirectory, "team1", "ops", "backups", "bk-int-1");
        var exportDir = Path.Combine(backupDir, "attachment-export");
        var exportManifestPath = Path.Combine(exportDir, AttachmentExportPackager.ManifestFileName);
        Assert.True(File.Exists(exportManifestPath));
        var exportJson = await File.ReadAllTextAsync(exportManifestPath);
        Assert.Contains("\"schema\": \"moss-attachment-export/v1\"", exportJson);
        var exportVerify = await AttachmentExportPackager.VerifyAsync(exportDir);
        Assert.True(exportVerify.Ok, string.Join(",", exportVerify.Errors));
        Assert.Equal(1, exportVerify.Attachments);
        var backupPhysical = Path.Combine(backupDir, att.Path!.Replace('/', Path.DirectorySeparatorChar));
        Assert.StartsWith("attachment-export/attachments/", att.Path);
        Assert.Equal(v2, await File.ReadAllTextAsync(backupPhysical));
        var verified = await ops.VerifyBackupAsync("team1", "bk-int-1");
        Assert.True(verified.CoreValid);
        Assert.False(verified.DegradedAttachments);
        var physical = new FileAttachmentBlobStore(host.RegistryProvider).ResolvePhysicalPath("team1", state.RelativePath, state.ContentRootRelative);
        var legacyDir = Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-legacy");
        Directory.CreateDirectory(legacyDir);
        var legacyFile = Path.Combine(legacyDir, "v1-" + new string('a', 64) + ".bin");
        await File.WriteAllTextAsync(legacyFile, "LEGACY-NOT-MIGRATED");
        await ExpectAttAsync(() => ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-int-legacy" }), "attachment_legacy_backup_requires_migration", 409);
        Assert.False(Directory.Exists(Path.Combine(ws.BackupDirectory, "team1", "ops", "backups", "bk-int-legacy")));
        Directory.Delete(Path.Combine(root, ".moss-team", "blobs", "attachments", "team1"), recursive: true);
        var afterCleanup = await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-int-2" });
        Assert.True(afterCleanup.AttachmentManifestIncluded);
        Assert.Single(afterCleanup.Files.Where(f => f.Role == "attachment"));

        await File.WriteAllTextAsync(physical, "CURRENT-TAMPERED-BACKUP");
        var restored = await ops.ApplyRestoreAsync("team1", "bk-int-1", new TeamOpsRestoreRequest { Confirm = true, ConfirmTeamId = "team1" });
        Assert.True(restored.Applied);
        Assert.Equal("restored", restored.State);
        Assert.False(restored.DegradedAttachments);
        Assert.Equal(v2, await File.ReadAllTextAsync(physical));
        await File.WriteAllTextAsync(backupPhysical, "TAMPERED-EXPORT-PACKAGE");
        var degradedVerify = await ops.VerifyBackupAsync("team1", "bk-int-1");
        Assert.True(degradedVerify.DegradedAttachments);
        Assert.Contains(degradedVerify.Warnings, w => w.StartsWith("attachment_export_manifest_invalid", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Integration_gc_releases_usage_only_for_accounted_versions()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var options = new AttachmentStorageOptions { RetainVersions = 1, RetainWindow = TimeSpan.FromDays(30), GcGrace = TimeSpan.FromHours(24), QuarantineRetention = TimeSpan.FromDays(7), QuarantineMaxBytes = 1024 * 1024 };
        await using var host = await StartAsync(ws, root, options);
        var keep = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-keep"));
        await keep.WriteAsync(Member, Upload("t1", "KEEP-BODY", "keep.txt", "k-1"));
        await SeedHistoricalUnaccountedAsync(host, root, "att-hist", "hist.txt", "HIST-OLD-BODY", "HIST-CUR-BODY");
        var hist = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-hist"));
        var ctrl = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-ctrl"));
        await ctrl.WriteAsync(Member, Upload("t1", "CTRL-OLD-BODY", "ctrl.txt", "c-1"));
        await ctrl.WriteAsync(Member, Upload("t1", "CTRL-CUR-BODY-LONGER", "ctrl.txt", "c-2", "add"));
        var initial = await host.Grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key("team1")).GetUsageAsync();
        Assert.Equal(5, initial.TeamFiles);
        const long totalBytes = 9 + 13 + 13 + 13 + 20;
        Assert.Equal(totalBytes, initial.TeamBytes);
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + (long)TimeSpan.FromDays(31).TotalMilliseconds;
        try
        {
            AttachmentTestHooks.NowMsOverride = now;
            var histPending = await hist.CollectGarbageAsync(Leader);
            Assert.Single(histPending.PendingRefs);
            var ctrlPending = await ctrl.CollectGarbageAsync(Leader);
            Assert.Single(ctrlPending.PendingRefs);
            AttachmentTestHooks.NowMsOverride = now + (long)TimeSpan.FromHours(25).TotalMilliseconds;
            var histMoved = await hist.CollectGarbageAsync(Leader);
            Assert.Single(histMoved.QuarantinedRefs);
            Assert.Single(histMoved.DeletedRefs);
            var afterUnaccounted = await host.Grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key("team1")).GetUsageAsync();
            Assert.Equal(5, afterUnaccounted.TeamFiles);
            Assert.Equal(totalBytes, afterUnaccounted.TeamBytes);
            var ctrlMoved = await ctrl.CollectGarbageAsync(Leader);
            Assert.Single(ctrlMoved.QuarantinedRefs);
            var afterAccounted = await host.Grains.GetGrain<IAttachmentQuotaGrain>(AttachmentQuotaKeys.Key("team1")).GetUsageAsync();
            Assert.Equal(4, afterAccounted.TeamFiles);
            Assert.Equal(totalBytes - 13, afterAccounted.TeamBytes);
            Assert.Equal("KEEP-BODY", Encoding.UTF8.GetString(Convert.FromBase64String((await keep.GetContentAsync(Leader)).Base64)));
        }
        finally { AttachmentTestHooks.NowMsOverride = null; }
    }

    [Fact]
    public async Task Integration_serialization_ids_are_unique_and_roundtrip_survive_serializer()
    {
        var offenders = new List<string>();
        var found = new HashSet<string>(StringComparer.Ordinal);
        foreach (var type in typeof(AttachmentState).Assembly.GetTypes().Where(t => t.IsClass && t.Namespace == "DshMossTeam.Platform"))
        {
            var properties = type.GetProperties(BindingFlags.Public | BindingFlags.Instance)
                .Select(p => (p.Name, Attr: p.GetCustomAttributes(typeof(Orleans.IdAttribute), true).OfType<Orleans.IdAttribute>().FirstOrDefault()))
                .Where(x => x.Attr is not null).ToList();
            if (properties.Count == 0) continue;
            found.Add(type.Name);
            var duplicates = properties.GroupBy(x => x.Attr!.Id).Where(g => g.Count() > 1).ToList();
            if (duplicates.Count > 0) offenders.Add(type.Name + ":" + string.Join(",", duplicates.Select(g => g.Key + "=" + string.Join("/", g.Select(x => x.Name)))));
        }
        Assert.Empty(offenders);
        Assert.Contains("AttachmentState", found);
        Assert.Contains("AttachmentContentDescriptor", found);
        Assert.Contains("AttachmentVersionRecord", found);
        Assert.Contains("AttachmentGcResult", found);
        Assert.Contains("AttachmentMigrationApplyRequest", found);

        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        var serializer = SerializerOf(host);
        var state = new AttachmentState
        {
            TeamId = "team1", AttachmentId = "att-rt", TaskId = "t1", Version = 7, Status = "ready", Sha256 = new string('a', 64), Size = 11,
            RelativePath = "_root/attachments/team/att-rt__v6__r.txt", L1Id = "", BlobRef = AttachmentRules.BlobRefPrefix + "team1/att-rt/v6-" + new string('a', 64) + ".bin",
            MigratedAtMs = 1700000000000, MigratedVersion = 6, MigratedSha256 = new string('a', 64), MigratedBlobRef = AttachmentRules.BlobRefPrefix + "team1/att-rt/v6-" + new string('a', 64) + ".bin",
            PendingUpload = new AttachmentPendingUpload { Version = 7, UploadNonce = "nonce-rt", RelativePath = "_root/x.tmp", Size = 3, Sha256 = new string('b', 64), SanitizedName = "r.txt", CreatedAtMs = 5 },
            Versions = new List<AttachmentVersionRecord>
            {
                new() { Version = 6, RelativePath = "_root/attachments/team/att-rt__v6__r.txt", Size = 11, Sha256 = new string('a', 64), Status = "ready", BlobRef = AttachmentRules.BlobRefPrefix + "team1/att-rt/v6-" + new string('a', 64) + ".bin", QuotaAccounted = true, GcPendingSinceMs = 1, GcGraceUntilMs = 2, QuarantinedAtMs = 3, QuarantineRelativePath = "_quarantine/gc/run/files/x", GcRunId = "gc-run" },
                new() { Version = 5, RelativePath = "_root/old.txt", Size = 9, Sha256 = new string('c', 64), Status = "quarantined", QuarantineRelativePath = "_quarantine/gc/run/files/old", GcRunId = "gc-run", QuotaAccounted = false },
            },
        };
        var back = serializer.Deserialize<AttachmentState>(serializer.SerializeToArray(state));
        Assert.Equal(state.MigratedSha256, back.MigratedSha256);
        Assert.Equal(state.MigratedBlobRef, back.MigratedBlobRef);
        Assert.Equal(state.MigratedVersion, back.MigratedVersion);
        Assert.Equal("nonce-rt", back.PendingUpload!.UploadNonce);
        Assert.Equal(7, back.Version);
        var v6 = back.Versions.Single(v => v.Version == 6);
        Assert.True(v6.QuotaAccounted);
        Assert.Equal("gc-run", v6.GcRunId);
        Assert.Equal("_quarantine/gc/run/files/x", v6.QuarantineRelativePath);
        Assert.Equal(1, v6.GcPendingSinceMs);
        Assert.Equal(2, v6.GcGraceUntilMs);
        Assert.Equal(3, v6.QuarantinedAtMs);
        Assert.False(back.Versions.Single(v => v.Version == 5).QuotaAccounted);
        var descriptor = new AttachmentContentDescriptor { Version = 7, Sha256 = state.Sha256, Size = state.Size, BlobRef = state.BlobRef, RelativePath = state.RelativePath, MigratedAtMs = state.MigratedAtMs, MigratedVersion = state.MigratedVersion, MigratedSha256 = state.MigratedSha256, MigratedBlobRef = state.MigratedBlobRef };
        var descriptorBack = serializer.Deserialize<AttachmentContentDescriptor>(serializer.SerializeToArray(descriptor));
        Assert.Equal(state.MigratedBlobRef, descriptorBack.MigratedBlobRef);
        Assert.Equal(state.MigratedSha256, descriptorBack.MigratedSha256);
        var gc = new AttachmentGcResult { DeletedRefs = new List<string> { "a" }, KeptRefs = new List<string> { "b" }, PendingRefs = new List<string> { "p" }, QuarantinedRefs = new List<string> { "q" }, RunId = "gc-run", NowMs = 99 };
        var gcBack = serializer.Deserialize<AttachmentGcResult>(serializer.SerializeToArray(gc));
        Assert.Equal("gc-run", gcBack.RunId);
        Assert.Equal(99, gcBack.NowMs);
        Assert.Equal("p", Assert.Single(gcBack.PendingRefs));
        Assert.Equal("q", Assert.Single(gcBack.QuarantinedRefs));
        var request = new AttachmentMigrationApplyRequest { TeamId = "team1", AttachmentId = "att-rt", QuotaAccounted = true, TargetRelativePath = "m1/attachments/t/att-rt__v1__r.txt" };
        Assert.True(serializer.Deserialize<AttachmentMigrationApplyRequest>(serializer.SerializeToArray(request)).QuotaAccounted);
        Assert.NotNull(back.Versions);
    }
}
