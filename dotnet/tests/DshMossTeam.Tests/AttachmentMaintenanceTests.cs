using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Orleans.Serialization;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentMaintenanceTests
{
    private static readonly DiscussionActor Leader = DiscussionActor.Session("sess-leader");
    private static readonly DiscussionActor Member = DiscussionActor.Session("sess-dev");

    private static string Hex(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static string Hex(string text) => Hex(Encoding.UTF8.GetBytes(text));

    private static AttachmentException ExpectAtt(Exception? error, string code, int http)
    {
        Assert.NotNull(error);
        var attachment = AttachmentErrors.Find(error);
        Assert.True(attachment is not null, $"expected attachment error '{code}', got {error!.GetType().Name}: {error.Message} | full: {error}");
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

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, string root)
    {
        AttachmentTestHooks.Reset();
        AttachmentMaintenanceTestHooks.Reset();
        AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy;
        AttachmentTestHooks.AllowDirectRead = true;
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var initial = await host.Commands.GetTeamStateAsync("team1");
        var bound = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", initial.LeaderEpoch, reason: "test-setup");
        await host.Commands.UpsertMemberAsync("team1", "dev-1", "Developer One", "member", "sess-dev", "descriptor", null, bound.LeaderEpoch);
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "t1")).InitializeAsync("Task One");
        await host.Commands.PatchConfigAsync("team1", null, new Dictionary<string, string?> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "reviewed,review,docs,final" }, expectedLeaderEpoch: bound.LeaderEpoch);
        return host;
    }

    private static async Task SetupBoardAsync(HostHandle host)
    {
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p3-root", Title = "Root L1", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p3-module", ParentId = "m1", Title = "Module", Kind = "module" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p3-leaf", ParentId = "m1.1", Title = "Leaf", Kind = "impl" });
        var state = await board.GetBoardAsync();
        Assert.Contains("m1.1.1", state.Nodes.Keys);
    }

    private static AttachmentWriteRequest Upload(string taskId, string text, string name = "report.txt", string? commandId = null, string operation = "upload") => new()
    {
        Operation = operation, TaskId = taskId, Name = name, Mime = "text/plain", Size = Encoding.UTF8.GetByteCount(text), ContentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(text)), CommandId = commandId,
    };

    private static AttachmentReconcileService Reconcile(HostHandle host) => new(host.RegistryProvider, host.Grains, host.Services.GetRequiredService<Serializer>());
    private static AttachmentMigrationService Migration(HostHandle host) => new(host.RegistryProvider, host.Grains, host.Services.GetRequiredService<Serializer>(), host.Services.GetService(typeof(TeamOpsBarrier)) as TeamOpsBarrier);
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

    private static async Task<string> SeedLegacyAsync(HostHandle host, string root, string attachmentId, string taskId, string name, string content, bool writeBlob = true, string? blobContent = null, string? blobRefOverride = null)
    {
        var tempId = "seedtmp" + Guid.NewGuid().ToString("N")[..12];
        var tempGrain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", tempId));
        var receipt = await tempGrain.WriteAsync(Member, Upload("t1", content, name, "seed-" + tempId, "upload"));
        Assert.Equal("ready", receipt.Meta.Status);
        var record = await ReadRecordAsync(host, tempId);
        var state = record.CommittedState;
        var bytes = Encoding.UTF8.GetBytes(content);
        var sha = Hex(bytes);
        var blobRef = blobRefOverride ?? (AttachmentRules.BlobRefPrefix + "team1/" + attachmentId + "/v1-" + sha + ".bin");
        state.AttachmentId = attachmentId; state.TaskId = taskId; state.RelativePath = ""; state.L1Id = ""; state.ContentRootRelative = ""; state.BlobRef = blobRef;
        state.Versions = new List<AttachmentVersionRecord>(); state.MigratedAtMs = 0; state.MigratedVersion = 0; state.OriginalName = name; state.Name = name; state.Sha256 = sha; state.Size = bytes.LongLength;
        state.Status = "ready"; state.QuarantineReason = ""; state.PendingUpload = null; state.QuotaReservationBytes = 0;
        await InsertRowAsync(host, attachmentId, Envelope(record, SerializerOf(host)));
        await DeleteRowAsync(host, tempId);
        var rootTeamDir = Path.Combine(root, ".moss-team", "_root", "attachments", "team");
        if (Directory.Exists(rootTeamDir)) foreach (var existing in Directory.GetFiles(rootTeamDir, tempId + "__*")) File.Delete(existing);
        if (writeBlob && blobRefOverride is null)
        {
            var dir = Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", attachmentId);
            Directory.CreateDirectory(dir);
            await File.WriteAllTextAsync(Path.Combine(dir, "v1-" + sha + ".bin"), blobContent ?? content);
        }
        return blobRef;
    }

    private static string Tree(string root)
    {
        var entries = new List<string>();
        void Walk(string dir, string rel)
        {
            foreach (var entry in Directory.EnumerateFileSystemEntries(dir).OrderBy(x => x, StringComparer.Ordinal))
            {
                var name = Path.GetFileName(entry);
                var childRel = rel.Length == 0 ? name : rel + "/" + name;
                FileAttributes attributes;
                try { attributes = File.GetAttributes(entry); } catch { continue; }
                if ((attributes & FileAttributes.ReparsePoint) != 0) { entries.Add("L " + childRel); continue; }
                if ((attributes & FileAttributes.Directory) != 0) { entries.Add("D " + childRel); Walk(entry, childRel); }
                else
                {
                    if (name.Contains(".sqlite", StringComparison.OrdinalIgnoreCase)) { entries.Add("F " + childRel); continue; }
                    string content;
                    try
                    {
                        using var stream = new FileStream(entry, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                        content = Hex(SHA256.HashData(stream));
                    }
                    catch (IOException) { content = "busy"; }
                    entries.Add("F " + childRel + " " + content);
                }
            }
        }
        Walk(root, "");
        return Hex(string.Join("\n", entries));
    }

    private static string? CreateJunction(string link, string target)
    {
        Directory.CreateDirectory(target);
        var process = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("cmd.exe", "/c mklink /J \"" + link + "\" \"" + target + "\"") { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true });
        process!.WaitForExit(10000);
        return Directory.Exists(link) ? null : "junction creation failed";
    }

    private static void RemoveJunction(string link)
    {
        if (Directory.Exists(link)) System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("cmd.exe", "/c rmdir \"" + link + "\"") { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true })!.WaitForExit(10000);
    }

    private static async Task<HostHandle> StartTwoTeamsAsync(TestWorkspace ws, string root)
    {
        AttachmentTestHooks.Reset();
        AttachmentMaintenanceTestHooks.Reset();
        AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy;
        AttachmentTestHooks.AllowDirectRead = true;
        var host = await HostHandle.StartAsync(ws, new[]
        {
            new TeamRegistration { TeamId = "team_1", WorkspaceRoot = root },
            new TeamRegistration { TeamId = "teamX1", WorkspaceRoot = root },
        });
        await host.WaitReadyAsync();
        foreach (var (team, leaderSession, devSession) in new[] { ("team_1", "sess-leader-1", "sess-dev-1"), ("teamX1", "sess-leader-2", "sess-dev-2") })
        {
            var initial = await host.Commands.GetTeamStateAsync(team);
            var bound = await host.Commands.BindLeaderWithCasAsync(team, leaderSession, initial.LeaderEpoch, reason: "test-setup");
            await host.Commands.UpsertMemberAsync(team, "dev-1", "Developer One", "member", devSession, "descriptor", null, bound.LeaderEpoch);
            await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(team, "t1")).InitializeAsync("Task One");
        }
        return host;
    }

    [Fact]
    public async Task Reconcile_dry_run_lists_all_issue_kinds_without_touching_files_or_metadata()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        await SetupBoardAsync(host);
        var taskDir = Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1");
        var ok = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-ok"));
        await ok.WriteAsync(Member, Upload("m1.1.1", "OK-BODY-0123456789", "ok.txt", "ok-v1"));
        var miss = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-miss"));
        await miss.WriteAsync(Member, Upload("m1.1.1", "MISSING-BODY", "miss.txt", "miss-v1"));
        File.Delete(Path.Combine(taskDir, "att-miss__v1__miss.txt"));
        var tampered = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-type"));
        await tampered.WriteAsync(Member, Upload("m1.1.1", "TAMPER-BODY-A", "type.txt", "type-v1"));
        await File.WriteAllTextAsync(Path.Combine(taskDir, "att-type__v1__type.txt"), "TAMPER-BODY-X");
        var truncated = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-size"));
        await truncated.WriteAsync(Member, Upload("m1.1.1", "SIZE-BODY-12345", "size.txt", "size-v1"));
        await File.WriteAllTextAsync(Path.Combine(taskDir, "att-size__v1__size.txt"), "SIZE");
        var orphanPath = Path.Combine(taskDir, "att-stray__v1__stray.txt");
        await File.WriteAllTextAsync(orphanPath, "ORPHAN-BODY");
        var tempPath = Path.Combine(taskDir, ".att-tmp__v9__abc.tmp");
        await File.WriteAllTextAsync(tempPath, "STALE-TEMP");
        File.SetLastWriteTimeUtc(tempPath, DateTime.UtcNow.AddDays(-3));
        await SeedLegacyAsync(host, root, "att-esc", "t1", "escape.txt", "ESCAPE-BODY", writeBlob: false, blobRefOverride: "blob:attachments/team1/../evil/v1-" + new string('a', 64) + ".bin");
        var legacyOrphanDir = Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-legorphan");
        Directory.CreateDirectory(legacyOrphanDir);
        await File.WriteAllTextAsync(Path.Combine(legacyOrphanDir, "v1-" + Hex("LEGACY-ORPHAN-BODY") + ".bin"), "LEGACY-ORPHAN-BODY");
        var targetDir = Path.Combine(root, "junction-target");
        Directory.CreateDirectory(targetDir);
        await File.WriteAllTextAsync(Path.Combine(targetDir, "hidden-by-junction.txt"), "NOT-AN-ORPHAN");
        var junctionError = CreateJunction(Path.Combine(taskDir, "junction-link"), targetDir);
        Assert.Null(junctionError);

        var before = Tree(root);
        var report = await Reconcile(host).RunAsync("team1", new AttachmentReconcileOptions { PageSize = 2, DelayBetweenPagesMs = 1, FilePageSize = 2, DelayBetweenFilePagesMs = 1, StaleTempAge = TimeSpan.FromHours(1), RunId = "dry-run-1", NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
        var after = Tree(root);
        Assert.Equal(before, after);
        Assert.True(report.DryRun);
        Assert.Empty(report.Repairs);
        Assert.True(report.Pages >= 2, "expected paginated scan");
        Assert.True(report.FilePages >= 2, "expected paged file enumeration");
        Assert.False(report.FileScanTruncated);
        Assert.True(report.ItemsScanned >= 5);
        Assert.Contains(report.Issues, i => i.Kind == AttachmentReconcileIssueKinds.Missing && i.AttachmentId == "att-miss" && i.Area == "new");
        Assert.Contains(report.Issues, i => i.Kind == AttachmentReconcileIssueKinds.HashMismatch && i.AttachmentId == "att-type" && i.ExpectedSha256 == Hex("TAMPER-BODY-A") && i.ActualSha256 == Hex("TAMPER-BODY-X"));
        Assert.Contains(report.Issues, i => i.Kind == AttachmentReconcileIssueKinds.SizeMismatch && i.AttachmentId == "att-size" && i.ExpectedSize == 15 && i.ActualSize == 4);
        Assert.Contains(report.Issues, i => i.Kind == AttachmentReconcileIssueKinds.HashMismatch && i.AttachmentId == "att-size");
        Assert.Contains(report.Issues, i => i.Kind == AttachmentReconcileIssueKinds.Orphan && i.RelativePath == "m1/attachments/m1.1.1/att-stray__v1__stray.txt");
        Assert.Contains(report.Issues, i => i.Kind == AttachmentReconcileIssueKinds.TempStale && i.RelativePath == "m1/attachments/m1.1.1/.att-tmp__v9__abc.tmp");
        Assert.Contains(report.Issues, i => i.Kind == AttachmentReconcileIssueKinds.UnexpectedReparse && i.RelativePath == "m1/attachments/m1.1.1/junction-link");
        Assert.Contains(report.Issues, i => i.Kind == AttachmentReconcileIssueKinds.PathEscape && i.AttachmentId == "att-esc" && i.Area == "legacy");
        Assert.Contains(report.Issues, i => i.Kind == AttachmentReconcileIssueKinds.Orphan && i.Area == "legacy" && i.AttachmentId == "att-legorphan");
        Assert.DoesNotContain(report.Issues, i => i.Kind == AttachmentReconcileIssueKinds.Orphan && i.RelativePath.Contains("hidden-by-junction"));
        Assert.Equal("ready", (await ok.GetAsync(Leader)).Status);
        Assert.Equal("ready", (await tampered.GetAsync(Leader)).Status);
    }

    [Fact]
    public async Task Reconcile_repair_marks_recovery_or_quarantines_with_preserved_evidence_and_reruns_clean()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        await SetupBoardAsync(host);
        var taskDir = Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1");
        var ok = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-ok"));
        await ok.WriteAsync(Member, Upload("m1.1.1", "OK-BODY-REPAIR", "ok.txt", "ok-v1"));
        var miss = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-miss"));
        await miss.WriteAsync(Member, Upload("m1.1.1", "MISSING-BODY", "miss.txt", "miss-v1"));
        File.Delete(Path.Combine(taskDir, "att-miss__v1__miss.txt"));
        var hash = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-hash"));
        await hash.WriteAsync(Member, Upload("m1.1.1", "HASH-BODY-AAA", "hash.txt", "hash-v1"));
        await File.WriteAllTextAsync(Path.Combine(taskDir, "att-hash__v1__hash.txt"), "HASH-BODY-BBB");
        var size = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-size"));
        await size.WriteAsync(Member, Upload("m1.1.1", "SIZE-BODY-12345", "size.txt", "size-v1"));
        await File.WriteAllTextAsync(Path.Combine(taskDir, "att-size__v1__size.txt"), "SIZE");
        var orphanPath = Path.Combine(taskDir, "att-stray__v1__stray.txt");
        await File.WriteAllTextAsync(orphanPath, "ORPHAN-EVIDENCE");
        var tempPath = Path.Combine(taskDir, ".att-tmp__v9__abc.tmp");
        await File.WriteAllTextAsync(tempPath, "TEMP-EVIDENCE");
        File.SetLastWriteTimeUtc(tempPath, DateTime.UtcNow.AddDays(-3));
        var targetDir = Path.Combine(root, "junction-target");
        Directory.CreateDirectory(targetDir);
        await File.WriteAllTextAsync(Path.Combine(targetDir, "victim.txt"), "JUNCTION-TARGET-DATA");
        Assert.Null(CreateJunction(Path.Combine(taskDir, "junction-link"), targetDir));

        var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var dry = await Reconcile(host).RunAsync("team1", new AttachmentReconcileOptions { Repair = false, StaleTempAge = TimeSpan.FromHours(1), RunId = "repair-dry", NowMs = nowMs });
        Assert.True(dry.DryRun);
        Assert.Empty(dry.Repairs);
        Assert.True(File.Exists(Path.Combine(taskDir, "att-hash__v1__hash.txt")));
        Assert.True(File.Exists(orphanPath));
        Assert.Equal("ready", (await hash.GetAsync(Leader)).Status);

        var repaired = await Reconcile(host).RunAsync("team1", new AttachmentReconcileOptions { Repair = true, StaleTempAge = TimeSpan.FromHours(1), RunId = "repair-1", NowMs = nowMs });
        Assert.False(repaired.DryRun);
        var missStatus = (await miss.GetAsync(Leader)).Status;
        Assert.True(missStatus == "recovery_needed", "status=" + missStatus + " repairs=" + JsonSerializer.Serialize(repaired.Repairs));
        await ExpectAttAsync(() => miss.GetContentAsync(Leader), "invalid_attachment", 400);
        await ExpectAttAsync(() => miss.WriteAsync(Member, Upload("m1.1.1", "MISSING-RETRY", "miss.txt", "miss-v2", "add")), "invalid_attachment", 400);
        var hashMeta = await hash.GetAsync(Leader);
        Assert.Equal("quarantined", hashMeta.Status);
        var hashRaw = await ReadStateAsync(host, "att-hash");
        Assert.Equal("quarantined", hashRaw.Status);
        Assert.Equal("hash_mismatch", hashRaw.QuarantineReason);
        Assert.False(File.Exists(Path.Combine(taskDir, "att-hash__v1__hash.txt")));
        var hashEvidence = Directory.GetFiles(Path.Combine(root, ".moss-team", "_quarantine", "attachments", "att-hash", "repair-1"), "*", SearchOption.AllDirectories);
        Assert.Single(hashEvidence);
        Assert.Equal("HASH-BODY-BBB", await File.ReadAllTextAsync(hashEvidence[0]));
        await ExpectAttAsync(() => hash.GetContentAsync(Leader), "invalid_attachment", 400);
        var sizeRaw = await ReadStateAsync(host, "att-size");
        Assert.Equal("quarantined", sizeRaw.Status);
        Assert.Equal("size_mismatch", sizeRaw.QuarantineReason);
        Assert.False(File.Exists(Path.Combine(taskDir, "att-size__v1__size.txt")));
        var sizeEvidence = Directory.GetFiles(Path.Combine(root, ".moss-team", "_quarantine", "attachments", "att-size", "repair-1"), "*", SearchOption.AllDirectories);
        Assert.Single(sizeEvidence);
        Assert.Equal("SIZE", await File.ReadAllTextAsync(sizeEvidence[0]));
        Assert.False(File.Exists(orphanPath));
        var orphanEvidence = Directory.GetFiles(Path.Combine(root, ".moss-team", "_quarantine", "attachments", "orphans", "repair-1"), "*");
        Assert.Single(orphanEvidence);
        Assert.Equal("ORPHAN-EVIDENCE", await File.ReadAllTextAsync(orphanEvidence[0]));
        Assert.False(File.Exists(tempPath));
        var tempEvidence = Directory.GetFiles(Path.Combine(root, ".moss-team", "_quarantine", "attachments", "temp", "repair-1"), "*");
        Assert.Single(tempEvidence);
        Assert.Equal("TEMP-EVIDENCE", await File.ReadAllTextAsync(tempEvidence[0]));
        var orphanRepair = Assert.Single(repaired.Repairs, r => r.IssueKind == AttachmentReconcileIssueKinds.Orphan);
        Assert.Equal("moved", orphanRepair.Result);
        Assert.Equal(nowMs + (long)TimeSpan.FromHours(24).TotalMilliseconds, orphanRepair.GraceUntilMs);
        Assert.Equal(nowMs + (long)TimeSpan.FromDays(7).TotalMilliseconds, orphanRepair.QuarantineUntilMs);
        Assert.True(Directory.Exists(Path.Combine(taskDir, "junction-link")));
        Assert.Equal("JUNCTION-TARGET-DATA", await File.ReadAllTextAsync(Path.Combine(targetDir, "victim.txt")));
        Assert.Contains(repaired.Repairs, r => r.IssueKind == AttachmentReconcileIssueKinds.UnexpectedReparse && r.Result == "manual_review");
        Assert.Equal("ready", (await ok.GetAsync(Leader)).Status);
        Assert.Equal("OK-BODY-REPAIR", Encoding.UTF8.GetString(Convert.FromBase64String((await ok.GetContentAsync(Leader)).Base64)));

        var rerun = await Reconcile(host).RunAsync("team1", new AttachmentReconcileOptions { Repair = false, StaleTempAge = TimeSpan.FromHours(1), RunId = "repair-dry-2", NowMs = nowMs + 1000 });
        Assert.DoesNotContain(rerun.Issues, i => i.Kind is AttachmentReconcileIssueKinds.Missing or AttachmentReconcileIssueKinds.SizeMismatch or AttachmentReconcileIssueKinds.HashMismatch or AttachmentReconcileIssueKinds.Orphan or AttachmentReconcileIssueKinds.TempStale);
        Assert.Contains(rerun.Issues, i => i.Kind == AttachmentReconcileIssueKinds.UnexpectedReparse);
    }

    [Fact]
    public async Task Reconcile_legacy_metadata_reports_missing_integrity_and_orphans_and_quarantine_keeps_evidence()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        await SeedLegacyAsync(host, root, "att-legacy-ok", "t1", "ok.txt", "LEGACY-OK-BODY");
        await SeedLegacyAsync(host, root, "att-legacy-missing", "t1", "missing.txt", "LEGACY-MISSING-BODY", writeBlob: false);
        await SeedLegacyAsync(host, root, "att-legacy-bad", "t1", "bad.txt", "LEGACY-BAD-ORIGINAL", blobContent: "LEGACY-BAD-TAMPERED");
        var orphanDir = Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-legacy-orphan");
        Directory.CreateDirectory(orphanDir);
        await File.WriteAllTextAsync(Path.Combine(orphanDir, "v1-" + Hex("LEGACY-ORPHAN") + ".bin"), "LEGACY-ORPHAN");
        var junctionTarget = Path.Combine(root, "legacy-junction-target");
        Directory.CreateDirectory(junctionTarget);
        Assert.Null(CreateJunction(Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-legacy-junction"), junctionTarget));

        var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var dry = await Reconcile(host).RunAsync("team1", new AttachmentReconcileOptions { Repair = false, RunId = "legacy-dry", NowMs = nowMs });
        Assert.Contains(dry.Issues, i => i.Kind == AttachmentReconcileIssueKinds.Missing && i.Area == "legacy" && i.AttachmentId == "att-legacy-missing");
        Assert.DoesNotContain(dry.Issues, i => i.Kind == AttachmentReconcileIssueKinds.SizeMismatch && i.Area == "legacy" && i.AttachmentId == "att-legacy-bad");
        Assert.Contains(dry.Issues, i => i.Kind == AttachmentReconcileIssueKinds.HashMismatch && i.Area == "legacy" && i.AttachmentId == "att-legacy-bad");
        Assert.Contains(dry.Issues, i => i.Kind == AttachmentReconcileIssueKinds.Orphan && i.Area == "legacy" && i.AttachmentId == "att-legacy-orphan");
        Assert.Contains(dry.Issues, i => i.Kind == AttachmentReconcileIssueKinds.UnexpectedReparse && i.Area == "legacy" && i.AttachmentId == "att-legacy-junction");
        Assert.DoesNotContain(dry.Issues, i => i.AttachmentId == "att-legacy-ok");
        Assert.Equal("ready", (await host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-legacy-ok")).GetAsync(Leader)).Status);
        Assert.Equal("LEGACY-OK-BODY", Encoding.UTF8.GetString(Convert.FromBase64String((await host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-legacy-ok")).GetContentAsync(Leader)).Base64)));

        var repaired = await Reconcile(host).RunAsync("team1", new AttachmentReconcileOptions { Repair = true, RunId = "legacy-repair", NowMs = nowMs });
        Assert.Equal("recovery_needed", (await ReadStateAsync(host, "att-legacy-missing")).Status);
        var badState = await ReadStateAsync(host, "att-legacy-bad");
        Assert.Equal("quarantined", badState.Status);
        Assert.Equal("hash_mismatch", badState.QuarantineReason);
        Assert.False(File.Exists(Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-legacy-bad", "v1-" + Hex("LEGACY-BAD-ORIGINAL") + ".bin")));
        var evidence = Directory.GetFiles(Path.Combine(root, ".moss-team", "_quarantine", "attachments", "att-legacy-bad", "legacy-repair", "legacy"), "*");
        Assert.Single(evidence);
        Assert.Equal("LEGACY-BAD-TAMPERED", await File.ReadAllTextAsync(evidence[0]));
        var orphanEvidence = Directory.GetFiles(Path.Combine(root, ".moss-team", "_quarantine", "attachments", "orphans", "legacy-repair"), "*");
        Assert.Single(orphanEvidence);
        Assert.Equal("LEGACY-ORPHAN", await File.ReadAllTextAsync(orphanEvidence[0]));
        Assert.True(Directory.Exists(Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-legacy-junction")));
        Assert.Equal("ready", (await ReadStateAsync(host, "att-legacy-ok")).Status);
        Assert.Contains(repaired.Repairs, r => r.IssueKind == AttachmentReconcileIssueKinds.UnexpectedReparse && r.Result == "manual_review");
    }

    private sealed record Attempt(AttachmentWriteReceipt? Receipt, Exception? Error);

    private static async Task<Attempt> RecordAsync(Func<Task<AttachmentWriteReceipt>> action)
    {
        try { return new Attempt(await action().ConfigureAwait(false), null); }
        catch (Exception error) { return new Attempt(null, error); }
    }

    [Fact]
    public async Task Migration_plan_executes_l1_and_root_migration_preserves_legacy_and_is_idempotent()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        try
        {
            await SetupBoardAsync(host);
            var native = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-native"));
            await native.WriteAsync(Member, Upload("m1.1.1", "NATIVE-NEW-BODY", "native.txt", "native-v1"));
            var shaA = Hex("MIGRATE-L1-A");
            await SeedLegacyAsync(host, root, "att-mig-a", "m1.1.1", "架构 评审.md", "MIGRATE-L1-A");
            await SeedLegacyAsync(host, root, "att-mig-b", "", "team-scope.txt", "MIGRATE-ROOT-B");
            await SeedLegacyAsync(host, root, "att-mig-unknown", "ghost-task", "unknown.txt", "MIGRATE-UNKNOWN");
            await SeedLegacyAsync(host, root, "att-mig-missing", "m1.1.1", "missing.txt", "MIGRATE-MISSING", writeBlob: false);
            await SeedLegacyAsync(host, root, "att-mig-bad", "m1.1.1", "bad.txt", "MIGRATE-BAD-ORIG", blobContent: "MIGRATE-BAD-TAMPER");
            await SeedLegacyAsync(host, root, "att-mig-conflict", "m1.1.1", "conflict.txt", "MIGRATE-CONFLICT");
            await SeedLegacyAsync(host, root, "att-mig-resume", "m1.1.1", "resume.txt", "MIGRATE-RESUME");
            var taskDir = Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1");
            Directory.CreateDirectory(taskDir);
            var conflictTarget = Path.Combine(taskDir, "att-mig-conflict__v1__conflict.txt");
            await File.WriteAllTextAsync(conflictTarget, "PRE-EXISTING-CONFLICT");
            var resumeTarget = Path.Combine(taskDir, "att-mig-resume__v1__resume.txt");
            await File.WriteAllTextAsync(resumeTarget, "MIGRATE-RESUME");
            var legacyDir = Path.Combine(root, ".moss-team", "blobs", "attachments", "team1");
            var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var beforePlan = Tree(root);
            var plan = await Migration(host).PlanAsync("team1", new AttachmentMigrationOptions { RunId = "plan-1", NowMs = nowMs, MaxItems = 1000 });
            Assert.Equal(beforePlan, Tree(root));
            Assert.True(plan.DryRun);
            var item = plan.Items.Single(i => i.AttachmentId == "att-mig-a");
            Assert.Equal("planned", item.Status);
            Assert.Equal("m1", item.L1Id);
            Assert.Equal("m1/attachments/m1.1.1/att-mig-a__v1__架构_评审.md", item.TargetRelativePath);
            Assert.Equal(".moss-team/blobs/attachments/team1/att-mig-a/v1-" + shaA + ".bin", item.LegacyRelativePath);
            var rootItem = plan.Items.Single(i => i.AttachmentId == "att-mig-b");
            Assert.Equal("planned", rootItem.Status);
            Assert.Equal("", rootItem.L1Id);
            Assert.Equal("_root/attachments/team/att-mig-b__v1__team-scope.txt", rootItem.TargetRelativePath);
            var nativeItem = plan.Items.Single(i => i.AttachmentId == "att-native");
            Assert.Equal("skipped", nativeItem.Status);
            Assert.Contains("native_new_layout", nativeItem.Reasons);
            Assert.Contains("unknown_task", plan.Items.Single(i => i.AttachmentId == "att-mig-unknown").Reasons);
            Assert.Equal("quarantine_candidate", plan.Items.Single(i => i.AttachmentId == "att-mig-unknown").Status);
            Assert.Contains("missing_legacy_blob", plan.Items.Single(i => i.AttachmentId == "att-mig-missing").Reasons);
            Assert.Contains("legacy_integrity_mismatch", plan.Items.Single(i => i.AttachmentId == "att-mig-bad").Reasons);
            Assert.Contains("target_conflict", plan.Items.Single(i => i.AttachmentId == "att-mig-conflict").Reasons);
            var resumeItem = plan.Items.Single(i => i.AttachmentId == "att-mig-resume");
            Assert.Equal("planned", resumeItem.Status);
            Assert.Contains("target_exists_same_content_reuse", resumeItem.Flags);

            var run = await Migration(host).ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "run-1", PageSize = 3, DelayBetweenPagesMs = 1, NowMs = nowMs });
            Assert.False(run.DryRun);
            Assert.Equal("migrated", run.Outcomes.Single(o => o.AttachmentId == "att-mig-a").Outcome);
            Assert.Equal("migrated", run.Outcomes.Single(o => o.AttachmentId == "att-mig-b").Outcome);
            Assert.Equal("reused_and_migrated", run.Outcomes.Single(o => o.AttachmentId == "att-mig-resume").Outcome);
            Assert.Equal("quarantined", run.Outcomes.Single(o => o.AttachmentId == "att-mig-unknown").Outcome);
            Assert.Equal("quarantined", run.Outcomes.Single(o => o.AttachmentId == "att-mig-missing").Outcome);
            Assert.Equal("quarantined", run.Outcomes.Single(o => o.AttachmentId == "att-mig-bad").Outcome);
            Assert.Equal("quarantined", run.Outcomes.Single(o => o.AttachmentId == "att-mig-conflict").Outcome);
            Assert.Equal("skipped", run.Outcomes.Single(o => o.AttachmentId == "att-native").Outcome);
            var migratedGrain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-mig-a"));
            var migratedMeta = await migratedGrain.GetAsync(Leader);
            Assert.Equal("ready", migratedMeta.Status);
            Assert.Equal(1, migratedMeta.Version);
            Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-mig-a/v1-" + shaA + ".bin", migratedMeta.BlobRef);
            var descriptor = await migratedGrain.GetContentDescriptorAsync(Leader);
            Assert.Equal("m1/attachments/m1.1.1/att-mig-a__v1__架构_评审.md", descriptor.RelativePath);
            Assert.Equal(".moss-team", descriptor.ContentRootRelative);
            Assert.Equal("m1", descriptor.L1Id);
            Assert.True(descriptor.MigratedAtMs > 0);
            Assert.Equal(1, descriptor.MigratedVersion);
            var targetPath = Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1", "att-mig-a__v1__架构_评审.md");
            var legacyPath = Path.Combine(legacyDir, "att-mig-a", "v1-" + shaA + ".bin");
            Assert.Equal("MIGRATE-L1-A", await File.ReadAllTextAsync(targetPath));
            Assert.Equal("MIGRATE-L1-A", await File.ReadAllTextAsync(legacyPath));
            var raw = await ReadStateAsync(host, "att-mig-a");
            var versionRecord = Assert.Single(raw.Versions);
            Assert.Equal(1, versionRecord.Version);
            Assert.Equal("m1/attachments/m1.1.1/att-mig-a__v1__架构_评审.md", versionRecord.RelativePath);
            Assert.Equal(raw.BlobRef, versionRecord.BlobRef);
            Assert.Equal("ready", versionRecord.Status);
            var rootTarget = Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-mig-b__v1__team-scope.txt");
            Assert.Equal("MIGRATE-ROOT-B", await File.ReadAllTextAsync(rootTarget));
            Assert.Equal("_root/attachments/team/att-mig-b__v1__team-scope.txt", (await host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-mig-b")).GetContentDescriptorAsync(Leader)).RelativePath);
            Assert.Equal("quarantined", (await ReadStateAsync(host, "att-mig-unknown")).Status);
            Assert.Equal("MIGRATE-UNKNOWN", await File.ReadAllTextAsync(Path.Combine(legacyDir, "att-mig-unknown", "v1-" + Hex("MIGRATE-UNKNOWN") + ".bin")));
            Assert.Equal("quarantined", (await ReadStateAsync(host, "att-mig-bad")).Status);
            Assert.Equal("MIGRATE-BAD-TAMPER", await File.ReadAllTextAsync(Path.Combine(legacyDir, "att-mig-bad", "v1-" + Hex("MIGRATE-BAD-ORIG") + ".bin")));
            Assert.Equal("PRE-EXISTING-CONFLICT", await File.ReadAllTextAsync(conflictTarget));
            Assert.Equal("MIGRATE-RESUME", await File.ReadAllTextAsync(resumeTarget));
            Assert.Equal("MIGRATE-RESUME", await File.ReadAllTextAsync(Path.Combine(legacyDir, "att-mig-resume", "v1-" + Hex("MIGRATE-RESUME") + ".bin")));
            var journalPath = Path.Combine(root, ".moss-team", "_migration", "attachments", "journal.jsonl");
            Assert.True(File.Exists(journalPath));
            var records = File.ReadAllLines(journalPath).Where(l => !string.IsNullOrWhiteSpace(l)).Select(l => JsonSerializer.Deserialize<AttachmentMigrationJournalRecord>(l)!).ToList();
            Assert.Contains(records, r => r.AttachmentId == "att-mig-a" && r.Outcome == "migrated" && r.RunId == "run-1");
            Assert.Contains(records, r => r.AttachmentId == "att-mig-unknown" && r.Outcome == "quarantined");

            var rerun = await Migration(host).ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "run-2", NowMs = nowMs + 1000 });
            Assert.Equal("skipped", rerun.Outcomes.Single(o => o.AttachmentId == "att-mig-a").Outcome);
            Assert.Contains("already_migrated", rerun.Outcomes.Single(o => o.AttachmentId == "att-mig-a").Reasons);
            Assert.Equal("skipped", rerun.Outcomes.Single(o => o.AttachmentId == "att-mig-b").Outcome);
            Assert.DoesNotContain(rerun.Outcomes, o => o.Outcome == "migrated");
            Assert.Equal("MIGRATE-L1-A", await File.ReadAllTextAsync(targetPath));
            Assert.Equal("MIGRATE-L1-A", await File.ReadAllTextAsync(legacyPath));

            var v2 = await migratedGrain.WriteAsync(Member, Upload("m1.1.1", "MIGRATE-V2-NEW", "架构 评审.md", "mig-a-v2", "add"));
            Assert.Equal("ready", v2.Meta.Status);
            Assert.Equal(2, v2.Meta.Version);
            var v2Path = Path.Combine(taskDir, "att-mig-a__v2__架构_评审.md");
            Assert.Equal("MIGRATE-V2-NEW", await File.ReadAllTextAsync(v2Path));
            Assert.Equal("MIGRATE-L1-A", await File.ReadAllTextAsync(targetPath));
            Assert.Equal("MIGRATE-L1-A", await File.ReadAllTextAsync(legacyPath));
            var v2Descriptor = await migratedGrain.GetContentDescriptorAsync(Leader);
            Assert.Equal(2, v2Descriptor.Version);
            Assert.Equal(1, v2Descriptor.MigratedVersion);
            Assert.Equal(1, (await ReadStateAsync(host, "att-mig-a")).MigratedVersion);
            Assert.Equal(Hex("MIGRATE-V2-NEW"), v2.Meta.Sha256);
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Dual;
            Assert.Equal("MIGRATE-V2-NEW", Encoding.UTF8.GetString(Convert.FromBase64String((await migratedGrain.GetContentAsync(Leader)).Base64)));
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.New;
            Assert.Equal("MIGRATE-V2-NEW", Encoding.UTF8.GetString(Convert.FromBase64String((await migratedGrain.GetContentAsync(Leader)).Base64)));
        }
        finally { AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy; AttachmentMaintenanceTestHooks.Reset(); }
    }

    [Fact]
    public async Task Dual_read_modes_verify_both_copies_fail_closed_and_support_rollback()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        try
        {
            await SetupBoardAsync(host);
            await SeedLegacyAsync(host, root, "att-dual", "m1.1.1", "dual.txt", "DUAL-BODY-ORIGINAL");
            var run = await Migration(host).ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "mig-dual", NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
            Assert.Equal("migrated", run.Outcomes.Single(o => o.AttachmentId == "att-dual").Outcome);
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-dual"));
            var reader = new FileAttachmentContentReader(host.Grains, host.RegistryProvider);
            var taskDir = Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1");
            var newPath = Path.Combine(taskDir, "att-dual__v1__dual.txt");
            var legacyPath = Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-dual", "v1-" + Hex("DUAL-BODY-ORIGINAL") + ".bin");
            async Task<string> ReadTextAsync() => Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64));
            async Task<string> ReadPreparedAsync()
            {
                var descriptor = await grain.GetContentDescriptorAsync(Leader);
                await using var verified = await reader.PrepareAsync(descriptor);
                using var buffer = new MemoryStream();
                await verified.CopyToAsync(buffer);
                return Encoding.UTF8.GetString(buffer.ToArray());
            }

            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy;
            Assert.Equal("DUAL-BODY-ORIGINAL", await ReadTextAsync());
            Assert.Equal("DUAL-BODY-ORIGINAL", await ReadPreparedAsync());
            await File.WriteAllTextAsync(legacyPath, "DUAL-BODY-TAMPERED");
            await ExpectAttAsync(() => ReadTextAsync(), "attachment_integrity_failed", 409);
            await File.WriteAllTextAsync(legacyPath, "DUAL-BODY-ORIGINAL");

            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Dual;
            Assert.Equal("DUAL-BODY-ORIGINAL", await ReadTextAsync());
            Assert.Equal("DUAL-BODY-ORIGINAL", await ReadPreparedAsync());
            await File.WriteAllTextAsync(legacyPath, "DUAL-BODY-TAMPERED");
            await ExpectAttAsync(() => ReadTextAsync(), "attachment_integrity_failed", 409);
            await ExpectAttAsync(() => ReadPreparedAsync(), "attachment_integrity_failed", 409);
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.New;
            Assert.Equal("DUAL-BODY-ORIGINAL", await ReadTextAsync());
            Assert.Equal("DUAL-BODY-ORIGINAL", await ReadPreparedAsync());
            await File.WriteAllTextAsync(legacyPath, "DUAL-BODY-ORIGINAL");

            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Dual;
            File.Delete(newPath);
            await ExpectAttAsync(() => ReadTextAsync(), "attachment_missing", 410);
            await ExpectAttAsync(() => ReadPreparedAsync(), "attachment_missing", 410);
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy;
            Assert.Equal("DUAL-BODY-ORIGINAL", await ReadTextAsync());
            await File.WriteAllTextAsync(newPath, "DUAL-BODY-ORIGINAL");

            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Dual;
            File.Delete(legacyPath);
            await ExpectAttAsync(() => ReadTextAsync(), "attachment_integrity_failed", 409);
            await ExpectAttAsync(() => ReadPreparedAsync(), "attachment_integrity_failed", 409);
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.New;
            Assert.Equal("DUAL-BODY-ORIGINAL", await ReadTextAsync());
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy;
            await ExpectAttAsync(() => ReadTextAsync(), "attachment_missing", 410);
            await File.WriteAllTextAsync(legacyPath, "DUAL-BODY-ORIGINAL");
            Assert.Equal("DUAL-BODY-ORIGINAL", await ReadTextAsync());
        }
        finally { AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy; AttachmentMaintenanceTestHooks.Reset(); }
    }

    [Fact]
    public async Task Grain_final_cas_uses_upload_nonce_and_concurrent_same_version_adds_never_cross_commit()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        try
        {
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-cas"));
            await grain.WriteAsync(Member, Upload("t1", "CAS-V1-BODY", "cas.txt", "cas-v1"));
            AttachmentTestHooks.BeforeFinalReservationCheck = s => { if (s.PendingUpload is not null) { s.PendingUpload.UploadNonce = "foreign-nonce"; s.QuotaReservationBytes = 777; } };
            await ExpectAttAsync(() => grain.WriteAsync(Member, Upload("t1", "CAS-V2-A", "cas.txt", "cas-v2-a", "add")), "version_conflict", 409);
            AttachmentTestHooks.BeforeFinalReservationCheck = null;
            var afterConflict = await ReadStateAsync(host, "att-cas");
            Assert.Equal(1, afterConflict.Version);
            Assert.Equal("ready", afterConflict.Status);
            Assert.Equal(Hex("CAS-V1-BODY"), afterConflict.Sha256);
            Assert.True(afterConflict.PendingUpload is null || afterConflict.PendingUpload.UploadNonce != "foreign-nonce");
            Assert.Equal("CAS-V1-BODY", Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64)));
            var v2 = await grain.WriteAsync(Member, Upload("t1", "CAS-V2-A", "cas.txt", "cas-v2-b", "add"));
            Assert.Equal(2, v2.Meta.Version);
            Assert.Equal("CAS-V2-A", Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64)));

            var grain2 = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-release"));
            await grain2.WriteAsync(Member, Upload("t1", "RELEASE-V1", "release.txt", "release-v1"));
            AttachmentTestHooks.AfterUploadReservation = () => throw new InvalidOperationException("injected-after-reservation");
            await Assert.ThrowsAnyAsync<Exception>(() => grain2.WriteAsync(Member, Upload("t1", "RELEASE-V2-FAIL", "release.txt", "release-v2-fail", "add")));
            AttachmentTestHooks.AfterUploadReservation = null;
            var released = await ReadStateAsync(host, "att-release");
            Assert.Equal(1, released.Version);
            Assert.Null(released.PendingUpload);
            Assert.Equal(0, released.QuotaReservationBytes);
            Assert.Equal("RELEASE-V1", Encoding.UTF8.GetString(Convert.FromBase64String((await grain2.GetContentAsync(Leader)).Base64)));
            var retry = await grain2.WriteAsync(Member, Upload("t1", "RELEASE-V2-OK", "release.txt", "release-v2-ok", "add"));
            Assert.Equal(2, retry.Meta.Version);
            Assert.Equal("RELEASE-V2-OK", Encoding.UTF8.GetString(Convert.FromBase64String((await grain2.GetContentAsync(Leader)).Base64)));

            var grain3 = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-conc"));
            await grain3.WriteAsync(Member, Upload("t1", "CONC-V1", "conc.txt", "conc-v1"));
            Task<AttachmentWriteReceipt>? second = null;
            var armed = 1;
            AttachmentTestHooks.AfterUploadReservation = () =>
            {
                if (Interlocked.Exchange(ref armed, 0) == 1)
                {
                    using (ExecutionContext.SuppressFlow())
                    {
                        var started = new TaskCompletionSource<AttachmentWriteReceipt>(TaskCreationOptions.RunContinuationsAsynchronously);
                        second = started.Task;
                        _ = Task.Run(async () =>
                        {
                            try { started.SetResult(await grain3.WriteAsync(Member, Upload("t1", "CONC-A", "conc.txt", "conc-a", "add"))); }
                            catch (Exception error) { started.SetException(error); }
                        });
                    }
                }
                return Task.CompletedTask;
            };
            var firstOutcome = await RecordAsync(() => grain3.WriteAsync(Member, Upload("t1", "CONC-B", "conc.txt", "conc-b", "add")));
            AttachmentTestHooks.AfterUploadReservation = null;
            Assert.NotNull(second);
            var secondOutcome = await RecordAsync(() => second!);
            var successes = new List<AttachmentWriteReceipt> { firstOutcome.Receipt, secondOutcome.Receipt }.Where(r => r is not null).Select(r => r!).ToList();
            Assert.InRange(successes.Count, 0, 2);
            foreach (var failure in new[] { firstOutcome.Error, secondOutcome.Error }.Where(e => e is not null))
            {
                var attachment = AttachmentErrors.Find(failure);
                Assert.True(attachment is not null, "unexpected failure: " + failure!.ToString());
                Assert.Contains(attachment!.Code, new[] { "version_conflict", "attachment_blob_conflict" });
                Assert.Equal(409, attachment.Http);
            }
            var finalMeta = await grain3.GetAsync(Leader);
            Assert.Equal("ready", finalMeta.Status);
            var finalContent = Encoding.UTF8.GetString(Convert.FromBase64String((await grain3.GetContentAsync(Leader)).Base64));
            if (successes.Count == 0)
            {
                Assert.Equal(1, finalMeta.Version);
                Assert.Equal("CONC-V1", finalContent);
                var orphanTarget = Path.Combine(root, ".moss-team", "_root", "attachments", "team", "att-conc__v2__conc.txt");
                Assert.True(File.Exists(orphanTarget));
                var orphanContent = await File.ReadAllTextAsync(orphanTarget);
                Assert.Contains(orphanContent, new[] { "CONC-A", "CONC-B" });
                var recovery = await grain3.WriteAsync(Member, Upload("t1", orphanContent, "conc.txt", "conc-recover", "add"));
                Assert.Equal(2, recovery.Meta.Version);
                Assert.Equal(orphanContent, Encoding.UTF8.GetString(Convert.FromBase64String((await grain3.GetContentAsync(Leader)).Base64)));
            }
            else if (successes.Count == 2)
            {
                var versions = successes.Select(s => s.Meta.Version).OrderBy(v => v).ToArray();
                Assert.Equal(new[] { 2, 3 }, versions);
                Assert.True(finalMeta.Version >= 2);
                Assert.Equal(successes.Single(s => s.Meta.Version == 3).Meta.Sha256, Hex(finalContent));
            }
            else
            {
                Assert.True(finalMeta.Version >= 2);
                Assert.Contains(finalContent, new[] { "CONC-A", "CONC-B" });
                Assert.Equal(successes[0].Meta.Version, finalMeta.Version);
                Assert.Equal(successes[0].Meta.Sha256, finalMeta.Sha256);
            }
            var finalRaw = await ReadStateAsync(host, "att-conc");
            Assert.Null(finalRaw.PendingUpload);
            Assert.Equal(0, finalRaw.QuotaReservationBytes);
            Assert.Equal(1, finalRaw.Versions.Count(v => v.Status == "ready"));
            Assert.Equal(finalRaw.Version, finalRaw.Versions.Single(v => v.Status == "ready").Version);
            Assert.Equal(Hex(Encoding.UTF8.GetString(Convert.FromBase64String((await grain3.GetContentAsync(Leader)).Base64))), finalRaw.Sha256);
        }
        finally { AttachmentTestHooks.Reset(); AttachmentMaintenanceTestHooks.Reset(); }
    }

    [Fact]
    public async Task Migration_claim_rejects_concurrent_new_version_write_then_completes_and_keeps_legacy_source()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        try
        {
            await SetupBoardAsync(host);
            await SeedLegacyAsync(host, root, "att-mig-claim", "m1.1.1", "claimed.txt", "CLAIM-LEGACY-BODY");
            var rejected = false;
            AttachmentMaintenanceTestHooks.AfterMigrationPublishBeforeApply = async (teamId, attachmentId) =>
            {
                var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, attachmentId));
                var error = await ExpectAttAsync(() => grain.WriteAsync(Member, Upload("m1.1.1", "CONCURRENT-V2", "claimed.txt", "claim-v2", "add")), "version_conflict", 409);
                Assert.Contains("migration", error.Message);
                rejected = true;
            };
            var run = await Migration(host).ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "mig-claim", NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
            Assert.True(rejected);
            Assert.Equal("migrated", run.Outcomes.Single(o => o.AttachmentId == "att-mig-claim").Outcome);
            var raw = await ReadStateAsync(host, "att-mig-claim");
            Assert.Equal("ready", raw.Status);
            Assert.Equal(1, raw.Version);
            Assert.Equal(1, raw.MigratedVersion);
            Assert.True(raw.MigratedAtMs > 0);
            var taskDir = Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1");
            Assert.Equal("CLAIM-LEGACY-BODY", await File.ReadAllTextAsync(Path.Combine(taskDir, "att-mig-claim__v1__claimed.txt")));
            Assert.Equal("CLAIM-LEGACY-BODY", await File.ReadAllTextAsync(Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-mig-claim", "v1-" + Hex("CLAIM-LEGACY-BODY") + ".bin")));
            Assert.DoesNotContain(Directory.GetFileSystemEntries(taskDir), entry => entry.Contains("att-mig-claim__v2__"));
            var grainAfter = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-mig-claim"));
            var v2 = await grainAfter.WriteAsync(Member, Upload("m1.1.1", "NEXT-VERSION", "claimed.txt", "claim-v3", "add"));
            Assert.Equal(2, v2.Meta.Version);
            Assert.Equal("NEXT-VERSION", Encoding.UTF8.GetString(Convert.FromBase64String((await grainAfter.GetContentAsync(Leader)).Base64)));
        }
        finally { AttachmentTestHooks.Reset(); AttachmentMaintenanceTestHooks.Reset(); AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy; }
    }

    [Fact]
    public async Task Migrated_current_content_marker_survives_tag_version_bump_for_dual_verification_and_legacy_rollback()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        try
        {
            await SetupBoardAsync(host);
            await SeedLegacyAsync(host, root, "att-tag", "m1.1.1", "tag.txt", "TAGGED-LEGACY-BODY");
            var run = await Migration(host).ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "mig-tag", NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
            Assert.Equal("migrated", run.Outcomes.Single(o => o.AttachmentId == "att-tag").Outcome);
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-tag"));
            var reader = new FileAttachmentContentReader(host.Grains, host.RegistryProvider);
            var originalSha = Hex("TAGGED-LEGACY-BODY");
            var tagged = await grain.UpdateTagsAsync(Leader, new AttachmentTagsPatch { ExpectedVersion = 1, Tags = new List<string> { "reviewed" }, CommandId = "tag-bump" });
            Assert.Equal(2, tagged.Meta.Version);
            var raw = await ReadStateAsync(host, "att-tag");
            Assert.Equal(2, raw.Version);
            Assert.Equal(originalSha, raw.Sha256);
            Assert.Equal(1, raw.MigratedVersion);
            Assert.Equal(originalSha, raw.MigratedSha256);
            var taskDir = Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1");
            var newPath = Path.Combine(taskDir, "att-tag__v1__tag.txt");
            var legacyDir = Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-tag");
            var legacyPath = Path.Combine(legacyDir, "v1-" + originalSha + ".bin");
            async Task<string> ReadTextAsync() => Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64));
            async Task<string> ReadPreparedAsync()
            {
                var descriptor = await grain.GetContentDescriptorAsync(Leader);
                Assert.Equal(originalSha, descriptor.MigratedSha256);
                Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-tag/v1-" + originalSha + ".bin", descriptor.MigratedBlobRef);
                Assert.True(descriptor.Version >= 2);
                await using var verified = await reader.PrepareAsync(descriptor);
                using var buffer = new MemoryStream();
                await verified.CopyToAsync(buffer);
                return Encoding.UTF8.GetString(buffer.ToArray());
            }

            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Dual;
            Assert.Equal("TAGGED-LEGACY-BODY", await ReadTextAsync());
            Assert.Equal("TAGGED-LEGACY-BODY", await ReadPreparedAsync());
            await File.WriteAllTextAsync(legacyPath, "TAGGED-LEGACY-XODY");
            await ExpectAttAsync(() => ReadTextAsync(), "attachment_integrity_failed", 409);
            await ExpectAttAsync(() => ReadPreparedAsync(), "attachment_integrity_failed", 409);
            await File.WriteAllTextAsync(legacyPath, "TAGGED-LEGACY-BODY");
            File.Delete(newPath);
            await ExpectAttAsync(() => ReadTextAsync(), "attachment_missing", 410);
            await ExpectAttAsync(() => ReadPreparedAsync(), "attachment_missing", 410);
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy;
            Assert.Equal("TAGGED-LEGACY-BODY", await ReadTextAsync());
            Assert.Equal("TAGGED-LEGACY-BODY", await ReadPreparedAsync());
            await File.WriteAllTextAsync(newPath, "TAGGED-LEGACY-XODY");
            Assert.Equal("TAGGED-LEGACY-BODY", await ReadTextAsync());
            await File.WriteAllTextAsync(newPath, "TAGGED-LEGACY-BODY");

            var realDir = legacyDir + "-real";
            Directory.Move(legacyDir, realDir);
            Assert.Null(CreateJunction(legacyDir, realDir));
            try
            {
                AttachmentStoragePolicy.Mode = AttachmentStorageMode.Dual;
                await ExpectAttAsync(() => ReadTextAsync(), "attachment_integrity_failed", 409);
                await ExpectAttAsync(() => ReadPreparedAsync(), "attachment_integrity_failed", 409);
            }
            finally
            {
                RemoveJunction(legacyDir);
                Directory.Move(realDir, legacyDir);
            }
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Dual;
            Assert.Equal("TAGGED-LEGACY-BODY", await ReadTextAsync());

            var same = await grain.WriteAsync(Member, Upload("m1.1.1", "TAGGED-LEGACY-BODY", "tag.txt", "tag-v3-same", "add"));
            Assert.Equal("ready", same.Meta.Status);
            Assert.Equal(3, same.Meta.Version);
            Assert.Equal(originalSha, same.Meta.Sha256);
            Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-tag/v3-" + originalSha + ".bin", same.Meta.BlobRef);
            var samePath = Path.Combine(taskDir, "att-tag__v3__tag.txt");
            Assert.Equal("TAGGED-LEGACY-BODY", await File.ReadAllTextAsync(samePath));
            var rawAfterSame = await ReadStateAsync(host, "att-tag");
            Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-tag/v1-" + originalSha + ".bin", rawAfterSame.MigratedBlobRef);
            Assert.Equal(same.Meta.BlobRef, rawAfterSame.BlobRef);
            Assert.NotEqual(rawAfterSame.MigratedBlobRef, rawAfterSame.BlobRef);
            Assert.Equal(originalSha, rawAfterSame.MigratedSha256);
            Assert.Equal(1, rawAfterSame.MigratedVersion);
            var sameDescriptor = await grain.GetContentDescriptorAsync(Leader);
            Assert.False(new AttachmentStorageReadTarget(sameDescriptor.RelativePath, sameDescriptor.BlobRef, sameDescriptor.Sha256, sameDescriptor.Size, sameDescriptor.ContentRootRelative, sameDescriptor.MigratedAtMs, sameDescriptor.MigratedVersion, sameDescriptor.Version, sameDescriptor.MigratedSha256, sameDescriptor.MigratedBlobRef).IsMigratedCurrent);
            await File.WriteAllTextAsync(legacyPath, "TAGGED-LEGACY-XODY");
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Dual;
            Assert.Equal("TAGGED-LEGACY-BODY", await ReadTextAsync());
            Assert.Equal("TAGGED-LEGACY-BODY", await ReadPreparedAsync());
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy;
            Assert.Equal("TAGGED-LEGACY-BODY", await ReadTextAsync());
            Assert.Equal("TAGGED-LEGACY-BODY", await ReadPreparedAsync());
            var next = await grain.WriteAsync(Member, Upload("m1.1.1", "TAGGED-V4-NEW", "tag.txt", "tag-v4", "add"));
            Assert.Equal("ready", next.Meta.Status);
            Assert.Equal(4, next.Meta.Version);
            var nextPath = Path.Combine(taskDir, "att-tag__v4__tag.txt");
            Assert.Equal("TAGGED-V4-NEW", await File.ReadAllTextAsync(nextPath));
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Dual;
            Assert.Equal("TAGGED-V4-NEW", await ReadTextAsync());
            Assert.Equal("TAGGED-V4-NEW", await ReadPreparedAsync());
            AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy;
            Assert.Equal("TAGGED-V4-NEW", await ReadTextAsync());
            Assert.Equal("TAGGED-V4-NEW", await ReadPreparedAsync());
        }
        finally { AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy; AttachmentMaintenanceTestHooks.Reset(); AttachmentTestHooks.Reset(); }
    }

    [Fact]
    public async Task First_upload_release_is_nonce_protected_and_concurrent_first_uploads_never_clear_winner_reservation()
    {
        var relative = "_root/attachments/team/att-x__v1__x.txt";
        var pending = new AttachmentPendingUpload { Version = 1, RelativePath = relative, UploadNonce = "nonce-A", Size = 5 };
        Assert.True(AttachmentUploadReservationRules.Matches(pending, 1, relative, "nonce-A"));
        Assert.False(AttachmentUploadReservationRules.Matches(pending, 1, relative, "nonce-B"));
        Assert.False(AttachmentUploadReservationRules.Matches(pending, 1, relative, ""));
        Assert.True(AttachmentUploadReservationRules.Matches(new AttachmentPendingUpload { Version = 1, RelativePath = relative, UploadNonce = "" }, 1, relative, ""));
        var uploading = new AttachmentState
        {
            TeamId = "team1", AttachmentId = "att-x", TaskId = "t1", Version = 1, Status = "uploading",
            PendingUpload = new AttachmentPendingUpload { Version = 1, RelativePath = relative, UploadNonce = "nonce-B", Size = 5 }, QuotaReservationBytes = 5,
        };
        Assert.False(AttachmentUploadReservationRules.CanResetFirstUpload(uploading, false));
        Assert.False(AttachmentUploadReservationRules.CanResetFirstUpload(uploading, AttachmentUploadReservationRules.Matches(uploading.PendingUpload, 1, relative, "nonce-A")));
        Assert.True(AttachmentUploadReservationRules.CanResetFirstUpload(uploading, true));
        Assert.False(AttachmentUploadReservationRules.CanResetFirstUpload(new AttachmentState(), false));
        Assert.True(AttachmentUploadReservationRules.CanResetFirstUpload(new AttachmentState { Status = "uploading", Version = 1 }, false));

        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        try
        {
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-first"));
            Task<AttachmentWriteReceipt>? second = null;
            var armed = 1;
            AttachmentTestHooks.AfterUploadReservation = () =>
            {
                if (Interlocked.Exchange(ref armed, 0) == 1)
                {
                    using (ExecutionContext.SuppressFlow())
                    {
                        var started = new TaskCompletionSource<AttachmentWriteReceipt>(TaskCreationOptions.RunContinuationsAsynchronously);
                        second = started.Task;
                        _ = Task.Run(async () =>
                        {
                            try { started.SetResult(await grain.WriteAsync(Member, Upload("t1", "FIRST-CONCURRENT-BODY", "first.txt", "first-b"))); }
                            catch (Exception error) { started.SetException(error); }
                        });
                    }
                }
                return Task.CompletedTask;
            };
            var firstOutcome = await RecordAsync(() => grain.WriteAsync(Member, Upload("t1", "FIRST-CONCURRENT-BODY", "first.txt", "first-a")));
            AttachmentTestHooks.AfterUploadReservation = null;
            Assert.NotNull(second);
            var secondOutcome = await RecordAsync(() => second!);
            var successes = new List<AttachmentWriteReceipt> { firstOutcome.Receipt, secondOutcome.Receipt }.Where(r => r is not null).Select(r => r!).ToList();
            Assert.InRange(successes.Count, 1, 2);
            foreach (var failure in new[] { firstOutcome.Error, secondOutcome.Error }.Where(e => e is not null))
            {
                var attachment = AttachmentErrors.Find(failure);
                Assert.True(attachment is not null, "unexpected failure: " + failure!.ToString());
                Assert.Contains(attachment!.Code, new[] { "version_conflict", "attachment_blob_conflict" });
                Assert.Equal(409, attachment.Http);
            }
            var meta = await grain.GetAsync(Leader);
            Assert.Equal("ready", meta.Status);
            Assert.Equal(successes.Select(s => s.Meta.Version).Max(), meta.Version);
            Assert.Equal("FIRST-CONCURRENT-BODY", Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64)));
            var raw = await ReadStateAsync(host, "att-first");
            Assert.Null(raw.PendingUpload);
            Assert.Equal(0, raw.QuotaReservationBytes);
            var teamRoot = Path.Combine(root, ".moss-team", "_root", "attachments", "team");
            Assert.True(File.Exists(Path.Combine(teamRoot, "att-first__v1__first.txt")));
            Assert.Equal("FIRST-CONCURRENT-BODY", await File.ReadAllTextAsync(Path.Combine(teamRoot, "att-first__v1__first.txt")));
            if (successes.Count == 2)
            {
                Assert.Equal(new[] { 1, 2 }, successes.Select(s => s.Meta.Version).OrderBy(v => v).ToArray());
                Assert.Equal("FIRST-CONCURRENT-BODY", await File.ReadAllTextAsync(Path.Combine(teamRoot, "att-first__v2__first.txt")));
            }
        }
        finally { AttachmentTestHooks.Reset(); AttachmentMaintenanceTestHooks.Reset(); }
    }

    [Fact]
    public async Task Maintenance_directory_chain_rejects_junction_in_quarantine_and_migration_without_outside_writes()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        try
        {
            await SetupBoardAsync(host);
            var hash = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-jhash"));
            await hash.WriteAsync(Member, Upload("m1.1.1", "JHASH-BODY-AAAA", "jhash.txt", "jhash-v1"));
            await File.WriteAllTextAsync(Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1", "att-jhash__v1__jhash.txt"), "JHASH-BODY-BBBB");
            var outsideQ = Path.Combine(root, "outside-quarantine");
            Directory.CreateDirectory(outsideQ);
            var qJunction = Path.Combine(root, ".moss-team", "_quarantine");
            Assert.Null(CreateJunction(qJunction, outsideQ));
            var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            try
            {
                var repaired = await Reconcile(host).RunAsync("team1", new AttachmentReconcileOptions { Repair = true, RunId = "junc-repair", NowMs = nowMs });
                var raw = await ReadStateAsync(host, "att-jhash");
                Assert.Equal("quarantined", raw.Status);
                Assert.Equal("hash_mismatch", raw.QuarantineReason);
                Assert.Empty(Directory.GetFiles(outsideQ, "*", SearchOption.AllDirectories));
                Assert.True(File.Exists(Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1", "att-jhash__v1__jhash.txt")));
                var repair = Assert.Single(repaired.Repairs, r => r.IssueKind == AttachmentReconcileIssueKinds.HashMismatch);
                Assert.Contains("evidence move failed", repair.Detail ?? "");
                Assert.Equal("", repair.EvidenceRelativePath ?? "");
            }
            finally { RemoveJunction(qJunction); }

            await SeedLegacyAsync(host, root, "att-jmig", "m1.1.1", "jmig.txt", "JMIG-BODY");
            var outsideM = Path.Combine(root, "outside-migration");
            Directory.CreateDirectory(outsideM);
            var mJunction = Path.Combine(root, ".moss-team", "_migration");
            Assert.Null(CreateJunction(mJunction, outsideM));
            try
            {
                var run = await Migration(host).ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "junc-mig", NowMs = nowMs });
                Assert.Equal("migrated", run.Outcomes.Single(o => o.AttachmentId == "att-jmig").Outcome);
                Assert.Contains(run.Warnings, w => w.StartsWith("journal_append_failed:invalid_attachment", StringComparison.Ordinal));
                Assert.Empty(Directory.GetFiles(outsideM, "*", SearchOption.AllDirectories));
                Assert.True(File.Exists(Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1", "att-jmig__v1__jmig.txt")));
                Assert.True(File.Exists(Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-jmig", "v1-" + Hex("JMIG-BODY") + ".bin")));
            }
            finally { RemoveJunction(mJunction); }
            var storeForPaths = new FileAttachmentBlobStore(host.RegistryProvider);
            Exception? badColon = null;
            try { storeForPaths.EnsureMaintenanceDirectory("team1", null, "_quarantine/bad:name"); } catch (Exception error) { badColon = error; }
            ExpectAtt(badColon, "invalid_attachment", 400);
            Exception? badTrailing = null;
            try { storeForPaths.EnsureMaintenanceDirectory("team1", null, "_migration/bad."); } catch (Exception error) { badTrailing = error; }
            ExpectAtt(badTrailing, "invalid_attachment", 400);
            await ExpectAttAsync(() => Reconcile(host).RunAsync("team1", new AttachmentReconcileOptions { RunId = "../escape" }), "invalid_attachment", 400);
            await ExpectAttAsync(() => Migration(host).ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "a/b" }), "invalid_attachment", 400);
        }
        finally { AttachmentTestHooks.Reset(); AttachmentMaintenanceTestHooks.Reset(); }
    }

    [Fact]
    public async Task Maintenance_metadata_reader_escapes_like_and_journal_path_is_per_team()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartTwoTeamsAsync(ws, root);
        try
        {
            var first = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team_1", "att-under"));
            var firstReceipt = await first.WriteAsync(DiscussionActor.Session("sess-dev-1"), Upload("t1", "UNDERSCORE-BODY", "u.txt", "u-1"));
            Assert.Equal("ready", firstReceipt.Meta.Status);
            var second = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("teamX1", "att-x"));
            var secondReceipt = await second.WriteAsync(DiscussionActor.Session("sess-leader-2"), Upload("t1", "X1-BODY", "x.txt", "x-1"));
            Assert.Equal("ready", secondReceipt.Meta.Status);

            var rowsOne = AttachmentMaintenanceMetadata.ReadRows(host.RegistryProvider, SerializerOf(host), "team_1");
            Assert.Equal("att-under", Assert.Single(rowsOne).AttachmentId);
            var rowsTwo = AttachmentMaintenanceMetadata.ReadRows(host.RegistryProvider, SerializerOf(host), "teamX1");
            Assert.Equal("att-x", Assert.Single(rowsTwo).AttachmentId);
            Assert.Equal("team\\_1", AttachmentMaintenanceMetadata.EscapeLike("team_1"));
            Assert.Equal("a\\%b\\\\c", AttachmentMaintenanceMetadata.EscapeLike("a%b\\c"));

            var store = new FileAttachmentBlobStore(host.RegistryProvider);
            var journal = new AttachmentMigrationJournal(store);
            var journalPath = journal.PathFor("team_1").Replace('\\', '/');
            Assert.EndsWith(".moss-team/teams/team_1/_migration/attachments/journal.jsonl", journalPath);
            journal.Append(new AttachmentMigrationJournalRecord { RunId = "j1", TeamId = "team_1", AttachmentId = "att-under", ItemKey = "team_1/att-under/v1", Version = 1, Outcome = "migrated", TargetRelativePath = "t1/attachments/t1/att-under__v1__u.txt", AtMs = 1 });
            Assert.True(File.Exists(journal.PathFor("team_1")));
            Assert.False(Directory.Exists(Path.Combine(root, ".moss-team", "_migration")));
            Assert.Single(journal.Read("team_1"));
            Assert.Empty(journal.Read("teamX1"));

            var run = await Migration(host).ExecuteAsync("team_1", new AttachmentMigrationOptions { RunId = "multi-team-run", NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
            Assert.Equal(".moss-team/teams/team_1/_migration/attachments/journal.jsonl", run.JournalRelativePath);
            var skipped = run.Outcomes.Single(o => o.AttachmentId == "att-under");
            Assert.Equal("skipped", skipped.Outcome);
            Assert.Contains("native_new_layout", skipped.Reasons);
            Assert.Single(journal.Read("team_1"));
            Assert.Empty(journal.Read("teamX1"));
        }
        finally { AttachmentTestHooks.Reset(); AttachmentMaintenanceTestHooks.Reset(); }
    }

    [Fact]
    public async Task Grain_maintenance_methods_require_system_actor_and_reject_mismatched_target()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        try
        {
            await SetupBoardAsync(host);
            await SeedLegacyAsync(host, root, "att-auth", "m1.1.1", "auth.txt", "AUTH-BODY");
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-auth"));
            var before = await ReadStateAsync(host, "att-auth");
            var target = "m1/attachments/m1.1.1/att-auth__v1__auth.txt";
            AttachmentMigrationApplyRequest MigReq(string value) => new()
            {
                TeamId = "team1", AttachmentId = "att-auth", ExpectedVersion = before.Version, ExpectedSha256 = before.Sha256, ExpectedSize = before.Size, ExpectedBlobRef = before.BlobRef,
                TargetRelativePath = value, L1Id = "m1", ContentRootRelative = ".moss-team", OriginalName = "auth.txt", SanitizedName = "auth.txt", OriginalCreatedAtMs = before.CreatedAtMs,
                OriginalCreatedBy = "dev-1", AppliedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            };
            await ExpectAttAsync(() => grain.ApplyMigrationAsync(Member, MigReq(target)), "forbidden", 403);
            await ExpectAttAsync(() => grain.ApplyMigrationAsync(Leader, MigReq(target)), "forbidden", 403);
            await ExpectAttAsync(() => grain.ApplyMaintenanceStatusAsync(Member, new AttachmentMaintenanceStatusRequest
            {
                TeamId = "team1", AttachmentId = "att-auth", ExpectedVersion = before.Version, ExpectedSha256 = before.Sha256, ExpectedSize = before.Size,
                ExpectedRelativePath = before.RelativePath ?? "", ExpectedBlobRef = before.BlobRef ?? "", NewStatus = "quarantined", Reason = "unauthorized-test", AppliedAtMs = 1,
            }), "forbidden", 403);
            var unchanged = await ReadStateAsync(host, "att-auth");
            Assert.Equal("ready", unchanged.Status);
            Assert.Equal("", unchanged.RelativePath);

            await ExpectAttAsync(() => grain.ApplyMigrationAsync(DiscussionActor.System(), MigReq("m1/attachments/other/att-auth__v1__auth.txt")), "invalid_attachment", 400);
            await ExpectAttAsync(() => grain.ApplyMigrationAsync(DiscussionActor.System(), MigReq("m9/attachments/m1.1.1/att-auth__v1__auth.txt")), "invalid_attachment", 400);
            await ExpectAttAsync(() => grain.ApplyMigrationAsync(DiscussionActor.System(), MigReq("_root/attachments/team/att-auth__v1__auth.txt")), "invalid_attachment", 400);
            await ExpectAttAsync(() => grain.ApplyMigrationAsync(DiscussionActor.System(), MigReq("m1/attachments/m1.1.1/att-auth__v2__auth.txt")), "invalid_attachment", 400);
            Assert.Equal("ready", (await ReadStateAsync(host, "att-auth")).Status);
            Assert.Equal("", (await ReadStateAsync(host, "att-auth")).RelativePath);

            var run = await Migration(host).ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "auth-mig", NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
            Assert.Equal("migrated", run.Outcomes.Single(o => o.AttachmentId == "att-auth").Outcome);
            Assert.Equal(target, (await ReadStateAsync(host, "att-auth")).RelativePath);
        }
        finally { AttachmentTestHooks.Reset(); AttachmentMaintenanceTestHooks.Reset(); AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy; }
    }

    [Fact]
    public async Task Same_content_new_version_after_migration_reads_new_path_in_dual_and_legacy()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        try
        {
            await SetupBoardAsync(host);
            const string body = "SAME-BODY";
            var originalSha = Hex(body);
            await SeedLegacyAsync(host, root, "att-same", "m1.1.1", "same.txt", body);
            var run = await Migration(host).ExecuteAsync("team1", new AttachmentMigrationOptions { RunId = "mig-same", NowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
            Assert.Equal("migrated", run.Outcomes.Single(o => o.AttachmentId == "att-same").Outcome);
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-same"));
            var reader = new FileAttachmentContentReader(host.Grains, host.RegistryProvider);
            var same = await grain.WriteAsync(Member, Upload("m1.1.1", body, "same.txt", "same-v2", "add"));
            Assert.Equal("ready", same.Meta.Status);
            Assert.Equal(2, same.Meta.Version);
            Assert.Equal(originalSha, same.Meta.Sha256);
            Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-same/v2-" + originalSha + ".bin", same.Meta.BlobRef);
            var raw = await ReadStateAsync(host, "att-same");
            Assert.Equal(2, raw.Version);
            Assert.Equal(originalSha, raw.Sha256);
            Assert.Equal(AttachmentRules.BlobRefPrefix + "team1/att-same/v1-" + originalSha + ".bin", raw.MigratedBlobRef);
            Assert.Equal(same.Meta.BlobRef, raw.BlobRef);
            Assert.Equal(originalSha, raw.MigratedSha256);
            Assert.Equal(1, raw.MigratedVersion);
            var taskDir = Path.Combine(root, ".moss-team", "m1", "attachments", "m1.1.1");
            Assert.Equal(body, await File.ReadAllTextAsync(Path.Combine(taskDir, "att-same__v2__same.txt")));
            var legacyPath = Path.Combine(root, ".moss-team", "blobs", "attachments", "team1", "att-same", "v1-" + originalSha + ".bin");
            Assert.True(File.Exists(legacyPath));
            async Task<string> ReadTextAsync() => Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64));
            async Task<string> ReadPreparedAsync()
            {
                var descriptor = await grain.GetContentDescriptorAsync(Leader);
                await using var verified = await reader.PrepareAsync(descriptor);
                using var buffer = new MemoryStream();
                await verified.CopyToAsync(buffer);
                return Encoding.UTF8.GetString(buffer.ToArray());
            }
            foreach (var mode in new[] { AttachmentStorageMode.Dual, AttachmentStorageMode.Legacy, AttachmentStorageMode.New })
            {
                AttachmentStoragePolicy.Mode = mode;
                Assert.Equal(body, await ReadTextAsync());
                Assert.Equal(body, await ReadPreparedAsync());
            }
            File.Delete(legacyPath);
            foreach (var mode in new[] { AttachmentStorageMode.Dual, AttachmentStorageMode.Legacy })
            {
                AttachmentStoragePolicy.Mode = mode;
                Assert.Equal(body, await ReadTextAsync());
                Assert.Equal(body, await ReadPreparedAsync());
            }
            var next = await grain.WriteAsync(Member, Upload("m1.1.1", "SAME-V3-DIFFERENT", "same.txt", "same-v3", "add"));
            Assert.Equal(3, next.Meta.Version);
            Assert.Equal("SAME-V3-DIFFERENT", await File.ReadAllTextAsync(Path.Combine(taskDir, "att-same__v3__same.txt")));
            foreach (var mode in new[] { AttachmentStorageMode.Dual, AttachmentStorageMode.Legacy, AttachmentStorageMode.New })
            {
                AttachmentStoragePolicy.Mode = mode;
                Assert.Equal("SAME-V3-DIFFERENT", await ReadTextAsync());
                Assert.Equal("SAME-V3-DIFFERENT", await ReadPreparedAsync());
            }
        }
        finally { AttachmentStoragePolicy.Mode = AttachmentStorageMode.Legacy; AttachmentMaintenanceTestHooks.Reset(); AttachmentTestHooks.Reset(); }
    }

    [Fact]
    public async Task First_upload_aba_stale_prior_null_cannot_overwrite_committed_v1()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        await using var host = await StartAsync(ws, root);
        try
        {
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-aba"));
            Task<AttachmentWriteReceipt>? second = null;
            var armed = 1;
            AttachmentTestHooks.AfterUploadReservation = () =>
            {
                if (Interlocked.Exchange(ref armed, 0) == 1)
                {
                    using (ExecutionContext.SuppressFlow())
                    {
                        var started = new TaskCompletionSource<AttachmentWriteReceipt>(TaskCreationOptions.RunContinuationsAsynchronously);
                        second = started.Task;
                        _ = Task.Run(async () =>
                        {
                            try { started.SetResult(await grain.WriteAsync(Member, Upload("t1", "ABA-OTHER-BODY", "other.txt", "aba-b"))); }
                            catch (Exception error) { started.SetException(error); }
                        });
                    }
                }
                return Task.CompletedTask;
            };
            var firstOutcome = await RecordAsync(() => grain.WriteAsync(Member, Upload("t1", "ABA-FIRST-BODY", "first.txt", "aba-a")));
            AttachmentTestHooks.AfterUploadReservation = null;
            Assert.NotNull(second);
            var secondOutcome = await RecordAsync(() => second!);
            var successes = new List<AttachmentWriteReceipt> { firstOutcome.Receipt, secondOutcome.Receipt }.Where(r => r is not null).Select(r => r!).ToList();
            Assert.InRange(successes.Count, 1, 2);
            foreach (var failure in new[] { firstOutcome.Error, secondOutcome.Error }.Where(e => e is not null))
            {
                var attachment = AttachmentErrors.Find(failure);
                Assert.True(attachment is not null, "unexpected failure: " + failure!.ToString());
                Assert.Contains(attachment!.Code, new[] { "version_conflict", "attachment_blob_conflict" });
                Assert.Equal(409, attachment.Http);
            }
            var firstSha = Hex("ABA-FIRST-BODY");
            var otherSha = Hex("ABA-OTHER-BODY");
            if (successes.Count == 2) Assert.Equal(new[] { 1, 2 }, successes.Select(s => s.Meta.Version).OrderBy(v => v).ToArray());
            var finalMeta = await grain.GetAsync(Leader);
            Assert.Equal("ready", finalMeta.Status);
            var winner = successes.Single(s => s.Meta.Version == finalMeta.Version);
            Assert.Equal(winner.Meta.Version, finalMeta.Version);
            Assert.Equal(winner.Meta.Sha256, finalMeta.Sha256);
            Assert.Equal(winner.Meta.Name, finalMeta.Name);
            Assert.Contains(winner.Meta.Sha256, new[] { firstSha, otherSha });
            var expectedText = winner.Meta.Sha256 == firstSha ? "ABA-FIRST-BODY" : "ABA-OTHER-BODY";
            Assert.Equal(expectedText, Encoding.UTF8.GetString(Convert.FromBase64String((await grain.GetContentAsync(Leader)).Base64)));
            var raw = await ReadStateAsync(host, "att-aba");
            Assert.Null(raw.PendingUpload);
            Assert.Equal(0, raw.QuotaReservationBytes);
            var readyVersion = Assert.Single(raw.Versions, v => v.Status == "ready");
            Assert.Equal(finalMeta.Version, readyVersion.Version);
        }
        finally { AttachmentTestHooks.Reset(); AttachmentMaintenanceTestHooks.Reset(); }
    }
}
