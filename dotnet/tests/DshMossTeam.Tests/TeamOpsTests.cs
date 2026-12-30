using System.Text;
using System.Text.Json;
using System.Diagnostics;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamOpsTests
{
    private sealed class Clock
    {
        public long Now { get; set; }
        public Clock(long now) { Now = now; }
        public void Advance(long ms) => Now += ms;
    }

    private sealed class ScriptedExportSource : ITeamOpsExportSource
    {
        public int Calls;
        public bool FailFirst;
        public string Mode = "normal";
        public async Task<TeamOpsExportChunk> ReadAsync(string teamId, int offset, int limit, CancellationToken cancellationToken = default)
        {
            Calls++;
            await Task.Yield();
            if (FailFirst && Calls == 1) throw new IOException("injected transient export source failure");
            if (Mode == "flood") return new TeamOpsExportChunk { Lines = new[] { "{\"line\":\"a\"}", "{\"line\":\"b\"}", "{\"line\":\"c\"}" }, NextOffset = offset + 3, HasMore = false };
            if (Mode == "chunk-too-large") return new TeamOpsExportChunk { Lines = Enumerable.Range(0, 300).Select(i => "{\"line\":" + i + "}").ToArray(), NextOffset = offset + 300, HasMore = false };
            if (offset == 0) return new TeamOpsExportChunk { Lines = new[] { "{\"line\":\"alpha\"}" }, NextOffset = 1, HasMore = true };
            if (offset == 1) return new TeamOpsExportChunk { Lines = new[] { "{\"line\":\"beta\"}" }, NextOffset = 2, HasMore = false };
            return new TeamOpsExportChunk { Lines = Array.Empty<string>(), NextOffset = offset, HasMore = false };
        }
    }

    private static async Task<(HostHandle Host, TeamOpsService Ops, string Root)> StartOpsAsync(TestWorkspace ws, Clock clock, ITeamOpsExportSource? source = null, string teamId = "team1")
    {
        var root = ws.Workspace("ws-" + teamId);
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = teamId, WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        var ops = new TeamOpsService(host.Services.GetRequiredService<TeamDatabaseManager>(), host.Services.GetRequiredService<TeamRegistryProvider>(), host.Options, grains: host.Grains, exportSource: source, nowMs: () => clock.Now);
        return (host, ops, root);
    }

    [Fact]
    public async Task Barrier_blocks_new_writes_drains_inflight_times_out_and_isolates_teams()
    {
        var barrier = new TeamOpsBarrier();
        var write1 = await barrier.EnterWriteAsync("team1", 500);
        Assert.Equal(1, barrier.ActiveWrites("team1"));
        var entering = barrier.EnterBarrierAsync("team1", 1000);
        await Task.Delay(30);
        Assert.True(barrier.IsBarrierActive("team1"));
        var blocked = await Assert.ThrowsAsync<TeamOpsException>(() => barrier.EnterWriteAsync("team1", 50));
        Assert.Equal("backup_barrier_timeout", blocked.Code);
        Assert.Equal(503, blocked.HttpStatus);
        Assert.True(blocked.Retryable);
        using (await barrier.EnterWriteAsync("team2", 100)) { Assert.Equal(1, barrier.ActiveWrites("team2")); }
        var conflict = await Assert.ThrowsAsync<TeamOpsException>(() => barrier.EnterBarrierAsync("team1", 100));
        Assert.Equal("backup_barrier_conflict", conflict.Code);
        Assert.False(entering.IsCompleted);
        write1.Dispose();
        using var barrierLease = await entering;
        Assert.True(barrier.IsBarrierActive("team1"));
        Assert.Equal(0, barrier.ActiveWrites("team1"));
        barrierLease.Dispose();
        Assert.False(barrier.IsBarrierActive("team1"));
        using (await barrier.EnterWriteAsync("team1", 100)) { }
        var write2 = await barrier.EnterWriteAsync("team1", 100);
        var timedOut = await Assert.ThrowsAsync<TeamOpsException>(() => barrier.EnterBarrierAsync("team1", 30));
        Assert.Equal("backup_barrier_timeout", timedOut.Code);
        Assert.True(timedOut.Retryable);
        Assert.False(barrier.IsBarrierActive("team1"));
        write2.Dispose();
        var result = await barrier.WithWriteAsync("team1", () => Task.FromResult(42), 100);
        Assert.Equal(42, result);
        Assert.Equal(0, barrier.ActiveWrites("team1"));
    }

    [Fact]
    public async Task Backup_manifest_real_orleans_sqlite_inventory_materials_verify_corruption_and_degraded_materials()
    {
        using var ws = new TestWorkspace();
        var clock = new Clock(1766500000000L);
        var (host, ops, root) = await StartOpsAsync(ws, clock);
        await using var _h = host;
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ops-t1", Title = "Secret Board Title", Kind = "scenario" });
        var team = host.Grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey("team1"));
        await team.BindLeaderAsync("sess-ops-leader");
        var epoch = (await team.GetStateAsync()).LeaderEpoch;
        await team.UpsertMemberAsync("m-ops-1", "Ops Member", "analyst", "sess-ops-m", null, null, epoch);
        await File.WriteAllBytesAsync(Path.Combine(root, "blob.bin"), Encoding.UTF8.GetBytes("ops-material-body-SECRET"));
        var inventory = await ops.GetInventoryAsync("team1");
        Assert.Equal("team1", inventory.TeamId);
        Assert.Equal(TeamDatabase.CurrentSchemaVersion, inventory.SchemaVersion);
        Assert.False(inventory.LegacyBoardDetected);
        Assert.Contains("grain_state", inventory.Tables);
        Assert.Contains("schema_migrations", inventory.Tables);
        Assert.Contains("team_meta", inventory.Tables);
        Assert.NotEmpty(inventory.GrainStateCounts);
        Assert.True(inventory.GrainRows >= 4, "expected real Orleans grains in team sqlite: " + string.Join(",", inventory.GrainStateCounts));
        Assert.Contains(1, inventory.MigrationVersions);

        var backup = await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest
        {
            BackupId = "bk-ops-1",
            Reason = "test snapshot",
            Materials = new List<TeamOpsMaterialDeclaration>
            {
                new() { RefId = "blob-included", RelativePath = "blob.bin", CopyIntoBackup = true },
                new() { RefId = "blob-external", RelativePath = "blob.bin", CopyIntoBackup = false },
            }
        });
        Assert.Equal("bk-ops-1", backup.BackupId);
        Assert.Equal("team1", backup.TeamId);
        Assert.Equal(TeamDatabase.CurrentSchemaVersion, backup.DbSchemaVersion);
        Assert.True(backup.SourceAuthoritySeq > 0);
        Assert.True(backup.LeaderEpoch > 0);
        Assert.True(backup.GrainRows >= 4);
        Assert.True(backup.IncludesOutboxLedgerProof);
        Assert.Contains("team.sqlite", backup.Files.Select(f => f.Path));
        Assert.Contains(backup.Files, f => f.Role == "material" && f.RefId == "blob-included");
        Assert.Equal(2, backup.Materials.Count);
        Assert.Contains(backup.Materials, m => m.RefId == "blob-included" && m.Strategy == "included");
        Assert.Contains(backup.Materials, m => m.RefId == "blob-external" && m.Strategy == "external-ref" && m.Bytes > 0 && m.Sha256.Length == 64);
        var manifestJson = JsonSerializer.Serialize(backup, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
        Assert.DoesNotContain("Secret Board Title", manifestJson);
        Assert.DoesNotContain("ops-material-body-SECRET", manifestJson);
        Assert.DoesNotContain("payload", manifestJson, StringComparison.OrdinalIgnoreCase);
        var listed = await ops.ListBackupsAsync("team1");
        Assert.Contains(listed, b => b.BackupId == "bk-ops-1" && b.FileCount == 2 && b.Incarnation == backup.Incarnation);
        var inspected = await ops.InspectBackupAsync("team1", "bk-ops-1");
        Assert.NotNull(inspected);
        Assert.Equal(backup.Incarnation, inspected!.Incarnation);
        var verified = await ops.VerifyBackupAsync("team1", "bk-ops-1");
        Assert.True(verified.Ok);
        Assert.True(verified.CoreValid);
        Assert.False(verified.Degraded);
        Assert.Equal("verified", verified.State);
        Assert.Empty(verified.Errors);
        Assert.Equal("bk-ops-1", verified.Manifest!.BackupId);

        await Assert.ThrowsAsync<TeamOpsException>(() => ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-ops-1" }));
        await Assert.ThrowsAsync<TeamOpsException>(() => ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { Materials = new List<TeamOpsMaterialDeclaration> { new() { RefId = "missing", RelativePath = "nope.bin" } } }));
        await Assert.ThrowsAsync<TeamOpsException>(() => ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { Materials = new List<TeamOpsMaterialDeclaration> { new() { RefId = "escape", RelativePath = "../outside.bin" } } }));

        File.Delete(Path.Combine(root, "blob.bin"));
        var degraded = await ops.VerifyBackupAsync("team1", "bk-ops-1");
        Assert.True(degraded.CoreValid);
        Assert.True(degraded.Degraded);
        Assert.Equal("degraded-materials", degraded.State);
        Assert.True(degraded.Ok);
        Assert.Contains("material_missing_or_changed:blob-external", degraded.Warnings);
        Assert.Equal(new[] { "blob-external" }, degraded.MissingMaterialRefs.ToArray());

        clock.Advance(1000);
        var backup2 = await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-ops-corrupt" });
        var corruptDir = Path.Combine(ws.Root, "backups", "team1", "ops", "backups", "bk-ops-corrupt");
        Assert.True(Directory.Exists(corruptDir));
        var dbFile = Path.Combine(corruptDir, "team.sqlite");
        using (var fs = new FileStream(dbFile, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { fs.Position = Math.Min(200, fs.Length - 1); fs.WriteByte(0xFF); }
        var badHash = await ops.VerifyBackupAsync("team1", "bk-ops-corrupt");
        Assert.False(badHash.CoreValid);
        Assert.Equal("blocked", badHash.State);
        Assert.Contains("backup_core_hash_mismatch:team_db", badHash.Errors);
        var previewBlocked = await ops.PreviewRestoreAsync("team1", "bk-ops-corrupt");
        Assert.False(previewBlocked.CanApply);
        Assert.Equal("blocked", previewBlocked.State);
        var blockedRestore = await Assert.ThrowsAsync<TeamOpsException>(() => ops.ApplyRestoreAsync("team1", "bk-ops-corrupt", new TeamOpsRestoreRequest { Confirm = true }));
        Assert.Equal("restore_blocked", blockedRestore.Code);
        Assert.Equal("team1", backup2.TeamId);

        clock.Advance(1000);
        await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-ops-missing-copy" });
        var missingDir = Path.Combine(ws.Root, "backups", "team1", "ops", "backups", "bk-ops-missing-copy");
        File.Delete(Path.Combine(missingDir, "team.sqlite"));
        var missingCore = await ops.VerifyBackupAsync("team1", "bk-ops-missing-copy");
        Assert.False(missingCore.CoreValid);
        Assert.Contains("backup_core_missing:team_db", missingCore.Errors);
        var missingManifest = await ops.VerifyBackupAsync("team1", "bk-does-not-exist");
        Assert.False(missingManifest.CoreValid);
        Assert.Contains("manifest_missing", missingManifest.Errors);
    }

    [Fact]
    public async Task Restore_apply_rotates_incarnation_invalidates_old_tokens_isolates_degraded_materials_and_survives_restart()
    {
        using var ws = new TestWorkspace();
        var clock = new Clock(1766501000000L);
        var root = ws.Workspace("ws-restore");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var first = await HostHandle.StartAsync(ws, teams);
        var ops = new TeamOpsService(first.Services.GetRequiredService<TeamDatabaseManager>(), first.Services.GetRequiredService<TeamRegistryProvider>(), first.Options, grains: first.Grains, nowMs: () => clock.Now);
        string backupIncarnation;
        TeamOpsRestoreResult restore;
        var firstStopped = false;
        try
        {
            await first.WaitReadyAsync();
            var board = first.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "restore-t1", Title = "Root Before Backup", Kind = "scenario" });
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "restore-t2", ParentId = "m1", Title = "Child Before Backup", Kind = "impl" });
            await File.WriteAllTextAsync(Path.Combine(root, "blob.bin"), "external-material");
            var backup = await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest
            {
                BackupId = "bk-restore-1",
                Materials = new List<TeamOpsMaterialDeclaration> { new() { RefId = "blob-1", RelativePath = "blob.bin" } }
            });
            backupIncarnation = backup.Incarnation;
            Assert.False(string.IsNullOrEmpty(backupIncarnation));
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "restore-after-backup", Title = "After Backup Must Disappear", Kind = "scenario" });
            var before = await board.GetBoardAsync();
            Assert.True(before.Nodes.Count >= 3);
            File.Delete(Path.Combine(root, "blob.bin"));
            var preview = await ops.PreviewRestoreAsync("team1", "bk-restore-1");
            Assert.True(preview.CanApply);
            Assert.True(preview.Degraded);
            Assert.Equal("degraded-materials", preview.State);
            Assert.Equal(new[] { "material_missing_or_changed:blob-1" }, preview.Warnings.ToArray());
            var confirmRequired = await Assert.ThrowsAsync<TeamOpsException>(() => ops.ApplyRestoreAsync("team1", "bk-restore-1", new TeamOpsRestoreRequest { Confirm = false }));
            Assert.Equal("restore_confirm_required", confirmRequired.Code);
            var mismatch = await Assert.ThrowsAsync<TeamOpsException>(() => ops.ApplyRestoreAsync("team1", "bk-restore-1", new TeamOpsRestoreRequest { Confirm = true, ConfirmTeamId = "team2" }));
            Assert.Equal("restore_team_mismatch", mismatch.Code);
            restore = await ops.ApplyRestoreAsync("team1", "bk-restore-1", new TeamOpsRestoreRequest { Confirm = true, ConfirmTeamId = "team1" });
            Assert.True(restore.Applied);
            Assert.Equal("degraded-materials", restore.State);
            Assert.True(restore.Degraded);
            Assert.True(restore.TokensInvalidated);
            Assert.True(restore.SnapshotRequired);
            Assert.NotEqual(backupIncarnation, restore.Incarnation);
            Assert.Equal(backupIncarnation, restore.PreviousIncarnation);
            var reopenedDb = await first.Services.GetRequiredService<TeamDatabaseManager>().GetOrOpenAsync("team1");
            var diag = await reopenedDb.GetDiagnosticsAsync();
            Assert.Equal(restore.Incarnation, diag.Incarnation);
            var recovery = await ops.GetRecoveryStateAsync("team1");
            Assert.NotNull(recovery);
            Assert.Equal(restore.Incarnation, recovery!.Incarnation);
            Assert.Equal(backupIncarnation, recovery.PreviousIncarnation);
            Assert.True(recovery.DegradedMaterials);
            Assert.True(recovery.SnapshotRequired);
            Assert.True(recovery.TokensInvalidated);
            Assert.True(recovery.AuthorityCacheInvalidBeforeMs > 0);
            var oldToken = await ops.ValidateContinuationAsync("team1", backupIncarnation);
            Assert.False(oldToken.Valid);
            Assert.True(oldToken.SnapshotRequired);
            Assert.Equal("restore_incarnation_changed", oldToken.Code);
            var noToken = await ops.ValidateContinuationAsync("team1", null);
            Assert.False(noToken.Valid);
            Assert.True(noToken.SnapshotRequired);
            var newToken = await ops.ValidateContinuationAsync("team1", restore.Incarnation);
            Assert.True(newToken.Valid);
            Assert.False(newToken.SnapshotRequired);
            Assert.Equal(restore.Incarnation, newToken.Incarnation);
            var health = await ops.GetOpsHealthAsync("team1");
            Assert.Equal("degraded-materials", health.Status);
            Assert.True(health.Degraded);
            Assert.True(health.CoreReady);
            Assert.Equal(restore.Incarnation, health.Incarnation);
            Assert.Contains("material_missing_or_changed:blob-1", health.Recovery!.MaterialWarnings);
            var recoveryCopyForSecond = restore;
            await first.StopAsync();
            firstStopped = true;
            var second = await HostHandle.StartAsync(ws, teams);
            try
            {
                await second.WaitReadyAsync();
                var ops2 = new TeamOpsService(second.Services.GetRequiredService<TeamDatabaseManager>(), second.Services.GetRequiredService<TeamRegistryProvider>(), second.Options, grains: second.Grains, nowMs: () => clock.Now);
                var oldAfterRestart = await ops2.ValidateContinuationAsync("team1", backupIncarnation);
                Assert.False(oldAfterRestart.Valid);
                Assert.True(oldAfterRestart.SnapshotRequired);
                var newAfterRestart = await ops2.ValidateContinuationAsync("team1", recoveryCopyForSecond.Incarnation);
                Assert.True(newAfterRestart.Valid);
                Assert.Equal(recoveryCopyForSecond.Incarnation, newAfterRestart.Incarnation);
                var health2 = await ops2.GetOpsHealthAsync("team1");
                Assert.Equal("degraded-materials", health2.Status);
                Assert.Equal(recoveryCopyForSecond.Incarnation, health2.Incarnation);
                var recoveredBoard = second.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
                var boardAfterRestart = await recoveredBoard.GetBoardAsync();
                Assert.Equal(2, boardAfterRestart.Nodes.Count);
                await recoveredBoard.CreateTaskAsync(new TaskCreateRequest { CommandId = "restore-write-after", Title = "Writable After Restore", Kind = "scenario" });
                var tamper = await ops2.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-tamper-core" });
                var tamperPath = Path.Combine(ws.Root, "backups", "team1", "ops", "backups", "bk-tamper-core", "team.sqlite");
                await File.AppendAllTextAsync(tamperPath, "corrupt-tail");
                var tampered = await Assert.ThrowsAsync<TeamOpsException>(() => ops2.ApplyRestoreAsync("team1", "bk-tamper-core", new TeamOpsRestoreRequest { Confirm = true }));
                Assert.Equal("restore_blocked", tampered.Code);
                var recoveryAfterReject = await ops2.GetRecoveryStateAsync("team1");
                Assert.Equal(recoveryCopyForSecond.Incarnation, recoveryAfterReject!.Incarnation);
                var stillInventory = await ops2.GetInventoryAsync("team1");
                Assert.True(stillInventory.GrainRows >= 1);
                Assert.Equal("team1", tamper.TeamId);
                var stillBoard = await recoveredBoard.GetBoardAsync();
                Assert.Equal(3, stillBoard.Nodes.Count);
            }
            finally { await second.StopAsync(); }
        }
        finally { if (!firstStopped) await first.StopAsync(); }
    }

    [Fact]
    public async Task Export_jobs_are_idempotent_bounded_retryable_recoverable_and_cleanup_respects_ttl_and_protection()
    {
        using var ws = new TestWorkspace();
        var clock = new Clock(1766502000000L);
        var source = new ScriptedExportSource { FailFirst = true };
        var (host, ops, _) = await StartOpsAsync(ws, clock, source);
        await using var _h = host;
        var request = new TeamOpsExportRequest { CommandId = "export-cmd-1", ExportId = "exp-1", Format = "jsonl", MaxRows = 5, MaxBytes = 4096, MaxAttempts = 2 };
        var started = await ops.StartExportAsync("team1", request);
        Assert.Equal("queued", started.State);
        Assert.Equal(0, started.Attempts);
        var replay = await ops.StartExportAsync("team1", request);
        Assert.Equal("exp-1", replay.ExportId);
        Assert.Equal(started.CommandId, replay.CommandId);
        var conflict = await Assert.ThrowsAsync<TeamOpsException>(() => ops.StartExportAsync("team1", new TeamOpsExportRequest { CommandId = "export-cmd-1", ExportId = "exp-other", MaxRows = 6 }));
        Assert.Equal("export_idempotency_conflict", conflict.Code);
        await Assert.ThrowsAsync<TeamOpsException>(() => ops.StartExportAsync("team1", new TeamOpsExportRequest { CommandId = "export-bad-format", Format = "xml" }));
        await Assert.ThrowsAsync<TeamOpsException>(() => ops.StartExportAsync("team1", new TeamOpsExportRequest { CommandId = "export-bad-limit", MaxRows = TeamOpsLimits.MaxExportRows + 1 }));

        var failed = await ops.RunExportAsync("team1", "exp-1");
        Assert.Equal("failed", failed.State);
        Assert.Equal(1, failed.Attempts);
        Assert.Equal("export_source_failed", failed.ErrorCode);
        Assert.True(failed.Retryable);
        Assert.True(failed.NextAttemptAtMs > failed.UpdatedAtMs);
        Assert.Null(failed.Sha256);
        var jobDir = Path.Combine(ws.Root, "backups", "team1", "ops", "exports", "exp-1");
        Assert.False(File.Exists(Path.Combine(jobDir, "export.jsonl")));
        Assert.Empty(Directory.GetFiles(jobDir, "export.jsonl.tmp-*"));
        clock.Advance(100);
        source.FailFirst = false;
        var notDue = await ops.RunExportAsync("team1", "exp-1");
        Assert.Equal("failed", notDue.State);
        Assert.Equal(1, notDue.Attempts);
        clock.Advance(5000);
        var completed = await ops.RunExportAsync("team1", "exp-1");
        Assert.Equal("completed", completed.State);
        Assert.Equal(2, completed.Attempts);
        Assert.Equal(2, completed.RowCount);
        Assert.Equal("export.jsonl", completed.OutputFile);
        Assert.NotNull(completed.Sha256);
        Assert.Equal(64, completed.Sha256!.Length);
        Assert.True(completed.Bytes > 0);
        var output = Path.Combine(jobDir, "export.jsonl");
        Assert.Equal("{\"line\":\"alpha\"}\n{\"line\":\"beta\"}\n", await File.ReadAllTextAsync(output));
        Assert.Equal(new FileInfo(output).Length, completed.Bytes);
        var jobJson = await File.ReadAllTextAsync(Path.Combine(jobDir, "job.json"));
        Assert.DoesNotContain("alpha", jobJson);
        Assert.DoesNotContain("beta", jobJson);
        var again = await ops.RunExportAsync("team1", "exp-1");
        Assert.Equal("completed", again.State);
        Assert.Equal(completed.Attempts, again.Attempts);
        Assert.Equal(completed.Sha256, again.Sha256);
        var replayAfterDone = await ops.StartExportAsync("team1", request);
        Assert.Equal("completed", replayAfterDone.State);
        Assert.Equal("exp-1", replayAfterDone.ExportId);
        Assert.Single(await ops.ListExportsAsync("team1"));
        var inspect = await ops.GetExportAsync("team1", "exp-1");
        Assert.Equal(completed.Sha256, inspect!.Sha256);

        source.Mode = "flood";
        await ops.StartExportAsync("team1", new TeamOpsExportRequest { CommandId = "export-cmd-bounds", ExportId = "exp-bounds", MaxRows = 2, MaxBytes = 4096, MaxAttempts = 3 });
        var bounds = await ops.RunExportAsync("team1", "exp-bounds");
        Assert.Equal("dead_letter", bounds.State);
        Assert.Equal("export_bounded_exceeded", bounds.ErrorCode);
        Assert.False(bounds.Retryable);
        Assert.Null(bounds.Sha256);
        Assert.False(File.Exists(Path.Combine(ws.Root, "backups", "team1", "ops", "exports", "exp-bounds", "export.jsonl")));
        Assert.Empty(Directory.GetFiles(Path.Combine(ws.Root, "backups", "team1", "ops", "exports", "exp-bounds"), "export.jsonl.tmp-*"));
        source.Mode = "chunk-too-large";
        await ops.StartExportAsync("team1", new TeamOpsExportRequest { CommandId = "export-cmd-chunk", ExportId = "exp-chunk", MaxRows = 1000, MaxBytes = 1_000_000, MaxAttempts = 3 });
        var chunkReject = await ops.RunExportAsync("team1", "exp-chunk");
        Assert.Equal("dead_letter", chunkReject.State);
        Assert.Equal("export_bounded_exceeded", chunkReject.ErrorCode);

        await ops.StartExportAsync("team1", new TeamOpsExportRequest { CommandId = "export-cmd-queued", ExportId = "exp-queued" });
        var staleTemp = Path.Combine(jobDir, "export.jsonl.tmp-stale");
        await File.WriteAllTextAsync(staleTemp, "partial");
        File.SetLastWriteTimeUtc(staleTemp, DateTime.UtcNow.AddHours(-3));
        var staging = await ops.CleanupStagingAsync("team1", staleAfterMs: 60_000);
        Assert.True(staging.Removed >= 1);
        Assert.False(File.Exists(staleTemp));
        clock.Advance(2 * 24 * 60 * 60 * 1000);
        var protectedCleanup = await ops.CleanupExportsAsync("team1", retentionMs: 1000, protectedExportIds: new[] { "exp-1" });
        Assert.Contains("exp-1", (await ops.ListExportsAsync("team1")).Select(j => j.ExportId));
        Assert.Contains("exp-queued", (await ops.ListExportsAsync("team1")).Select(j => j.ExportId));
        Assert.DoesNotContain("exp-bounds", (await ops.ListExportsAsync("team1")).Select(j => j.ExportId));
        Assert.Equal(1, protectedCleanup.Protected);
        Assert.True(protectedCleanup.Removed >= 1);
        Assert.True(File.Exists(output));
        var finalCleanup = await ops.CleanupExportsAsync("team1", retentionMs: 1000);
        Assert.DoesNotContain("exp-1", (await ops.ListExportsAsync("team1")).Select(j => j.ExportId));
        Assert.False(File.Exists(output));
        Assert.True(finalCleanup.Removed >= 1);
    }

    [Fact]
    public async Task Cleanup_backups_keeps_latest_and_protected_removes_staging_and_legacy_board_never_blocks_ready()
    {
        using var ws = new TestWorkspace();
        var clock = new Clock(1766503000000L);
        var (host, ops, root) = await StartOpsAsync(ws, clock);
        await using var _h = host;
        var backupRoot = Path.Combine(ws.Root, "backups", "team1", "ops", "backups");
        for (var i = 1; i <= 5; i++)
        {
            clock.Advance(1000);
            await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-clean-" + i });
        }
        var staging = Path.Combine(backupRoot, ".staging-old");
        Directory.CreateDirectory(staging);
        Directory.SetLastWriteTimeUtc(staging, DateTime.UtcNow.AddHours(-3));
        var stagingClean = await ops.CleanupStagingAsync("team1", staleAfterMs: 60_000);
        Assert.Contains(".staging-old", stagingClean.RemovedIds);
        Assert.False(Directory.Exists(staging));
        var keep2 = await ops.CleanupBackupsAsync("team1", keepCount: 2);
        Assert.Equal(3, keep2.Removed);
        Assert.Equal(new[] { "bk-clean-1", "bk-clean-2", "bk-clean-3" }, keep2.RemovedIds.OrderBy(x => x, StringComparer.Ordinal).ToArray());
        var remaining = await ops.ListBackupsAsync("team1");
        Assert.Equal(new[] { "bk-clean-5", "bk-clean-4" }, remaining.Select(b => b.BackupId).ToArray());
        var protect = await ops.CleanupBackupsAsync("team1", keepCount: 1, protectedBackupIds: new[] { "bk-clean-4" });
        Assert.Equal(0, protect.Removed);
        Assert.Equal(1, protect.Protected);
        Assert.Equal(1, protect.Kept);
        Assert.Equal(2, (await ops.ListBackupsAsync("team1")).Count);
        clock.Advance(1000);
        await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-clean-6" });
        var keepOneProtectOld = await ops.CleanupBackupsAsync("team1", keepCount: 1, protectedBackupIds: new[] { "bk-clean-4" });
        Assert.Contains("bk-clean-6", (await ops.ListBackupsAsync("team1")).Select(b => b.BackupId));
        Assert.Contains("bk-clean-4", (await ops.ListBackupsAsync("team1")).Select(b => b.BackupId));
        Assert.DoesNotContain("bk-clean-5", (await ops.ListBackupsAsync("team1")).Select(b => b.BackupId));
        Assert.Equal(1, keepOneProtectOld.Removed);
        await Assert.ThrowsAsync<TeamOpsException>(() => ops.CleanupBackupsAsync("team1", keepCount: 0));

        var legacyDir = Path.Combine(root, ".moss-team");
        Directory.CreateDirectory(legacyDir);
        var legacyFile = Path.Combine(legacyDir, "tasks.jsonl");
        await File.WriteAllTextAsync(legacyFile, "{\"legacy\":true}\n");
        var before = await File.ReadAllTextAsync(legacyFile);
        var inventory = await ops.GetInventoryAsync("team1");
        Assert.True(inventory.LegacyBoardDetected);
        var health = await ops.GetOpsHealthAsync("team1");
        Assert.Equal("ready", health.Status);
        Assert.Equal("ready", health.Code);
        Assert.True(health.CoreReady);
        Assert.False(health.Degraded);
        Assert.True(health.LegacyBoardDetected);
        Assert.Equal(TeamDatabase.CurrentSchemaVersion, health.SchemaVersion);
        Assert.Equal(before, await File.ReadAllTextAsync(legacyFile));
        Assert.True(File.Exists(legacyFile));
        await Assert.ThrowsAsync<TeamOpsException>(() => ops.GetInventoryAsync("unknown-team"));
        await Assert.ThrowsAsync<TeamOpsException>(() => ops.VerifyBackupAsync("team1", "../escape"));
    }

    private static void CreateJunction(string link, string target)
    {
        Directory.CreateDirectory(target);
        if (OperatingSystem.IsWindows())
        {
            var psi = new ProcessStartInfo("cmd.exe", "/c mklink /J \"" + link + "\" \"" + target + "\"") { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
            using var process = Process.Start(psi) ?? throw new InvalidOperationException("failed to start mklink");
            var stdout = process.StandardOutput.ReadToEnd();
            var stderr = process.StandardError.ReadToEnd();
            process.WaitForExit();
            if (process.ExitCode != 0) throw new InvalidOperationException("mklink /J failed: " + stdout + stderr);
        }
        else Directory.CreateSymbolicLink(link, target);
        Assert.True(Directory.Exists(link));
        Assert.True((File.GetAttributes(link) & FileAttributes.ReparsePoint) != 0 || new DirectoryInfo(link).LinkTarget is not null || OperatingSystem.IsWindows());
    }

    [Fact]
    public async Task Ops_paths_reject_real_junctions_reserved_ids_and_never_touch_outside_targets()
    {
        foreach (var bad in new[] { "bk:ads", "bk.", "CON", "..", "bk/evil", "bk\\evil", "bk-é", ".hidden", "PRN.txt", "" })
            Assert.Throws<TeamOpsException>(() => OpsSafePath.ValidateSafeId(bad, "invalid_id"));
        foreach (var bad in new[] { "../x", "a:b", "CON", "sub./a", "a /b", "file.txt:ads", "sub/content.txt:stream", "a//b", "/abs", "C:\\abs" })
            Assert.Throws<TeamOpsException>(() => OpsSafePath.ValidateRelativePath(bad));
        Assert.Equal("ok.bin", OpsSafePath.ValidateRelativePath("ok.bin"));
        Assert.Equal("sub/file-1.txt", OpsSafePath.ValidateRelativePath("sub\\file-1.txt"));

        using var wsA = new TestWorkspace();
        var clock = new Clock(1766504000000L);
        var (hostA, opsA, rootA) = await StartOpsAsync(wsA, clock);
        await using var _a = hostA;
        var outsideA = wsA.Workspace("outside-material");
        var secretFile = Path.Combine(outsideA, "secret.bin");
        await File.WriteAllTextAsync(secretFile, "OUTSIDE-SECRET");
        var linkDir = Path.Combine(rootA, "linked-dir");
        CreateJunction(linkDir, outsideA);
        foreach (var copy in new[] { true, false })
        {
            var rejected = await Assert.ThrowsAsync<TeamOpsException>(() => opsA.CreateBackupAsync("team1", new TeamOpsBackupRequest
            {
                BackupId = "bk-mat-" + copy,
                Materials = new List<TeamOpsMaterialDeclaration> { new() { RefId = "m1", RelativePath = "linked-dir/secret.bin", CopyIntoBackup = copy } }
            }));
            Assert.Equal("unsafe_path", rejected.Code);
        }
        Assert.Equal("OUTSIDE-SECRET", await File.ReadAllTextAsync(secretFile));
        Assert.Empty(Directory.GetFiles(Path.Combine(wsA.Root, "backups", "team1", "ops", "backups"), "*", SearchOption.AllDirectories));
        await Assert.ThrowsAsync<TeamOpsException>(() => opsA.CreateBackupAsync("team1", new TeamOpsBackupRequest { Materials = new List<TeamOpsMaterialDeclaration> { new() { RefId = "ads", RelativePath = "plain.bin:secret" } } }));
        await Assert.ThrowsAsync<TeamOpsException>(() => opsA.CreateBackupAsync("team1", new TeamOpsBackupRequest { Materials = new List<TeamOpsMaterialDeclaration> { new() { RefId = "dev", RelativePath = "CON" } } }));
        var fileLink = Path.Combine(rootA, "material-link.bin");
        var fileLinkCreated = false;
        try { File.CreateSymbolicLink(fileLink, secretFile); fileLinkCreated = true; } catch (UnauthorizedAccessException) { } catch (IOException) { } catch (PlatformNotSupportedException) { }
        if (fileLinkCreated)
        {
            var fileLinkRejected = await Assert.ThrowsAsync<TeamOpsException>(() => opsA.CreateBackupAsync("team1", new TeamOpsBackupRequest { Materials = new List<TeamOpsMaterialDeclaration> { new() { RefId = "link", RelativePath = "material-link.bin", CopyIntoBackup = true } } }));
            Assert.Equal("unsafe_path", fileLinkRejected.Code);
            Assert.Equal("OUTSIDE-SECRET", await File.ReadAllTextAsync(secretFile));
        }

        using var wsB = new TestWorkspace();
        var (hostB, opsB, _) = await StartOpsAsync(wsB, clock);
        await using var _b = hostB;
        var opsDirB = Path.Combine(wsB.Root, "backups", "team1", "ops");
        Directory.CreateDirectory(opsDirB);
        var outsideB = wsB.Workspace("outside-backups");
        var markerB = Path.Combine(outsideB, "marker.txt");
        await File.WriteAllTextAsync(markerB, "keep");
        CreateJunction(Path.Combine(opsDirB, "backups"), outsideB);
        var backupsRejected = await Assert.ThrowsAsync<TeamOpsException>(() => opsB.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-junction" }));
        Assert.Equal("unsafe_path", backupsRejected.Code);
        await Assert.ThrowsAsync<TeamOpsException>(() => opsB.ListBackupsAsync("team1"));
        Assert.Equal(new[] { markerB }, Directory.GetFiles(outsideB));
        Assert.Equal("keep", await File.ReadAllTextAsync(markerB));

        using var wsC = new TestWorkspace();
        var (hostC, opsC, _) = await StartOpsAsync(wsC, clock);
        await using var _c = hostC;
        var opsDirC = Path.Combine(wsC.Root, "backups", "team1", "ops");
        Directory.CreateDirectory(opsDirC);
        var outsideC = wsC.Workspace("outside-exports");
        var markerC = Path.Combine(outsideC, "marker.txt");
        await File.WriteAllTextAsync(markerC, "keep");
        CreateJunction(Path.Combine(opsDirC, "exports"), outsideC);
        var exportsRejected = await Assert.ThrowsAsync<TeamOpsException>(() => opsC.StartExportAsync("team1", new TeamOpsExportRequest { CommandId = "exp-junction" }));
        Assert.Equal("unsafe_path", exportsRejected.Code);
        Assert.Equal(new[] { markerC }, Directory.GetFiles(outsideC));
        Assert.Equal("keep", await File.ReadAllTextAsync(markerC));

        using var wsD = new TestWorkspace();
        var (hostD, opsD, _) = await StartOpsAsync(wsD, clock);
        await using var _d = hostD;
        var opsDirD = Path.Combine(wsD.Root, "backups", "team1", "ops");
        Directory.CreateDirectory(opsDirD);
        var outsideD = wsD.Workspace("outside-recovery");
        var markerD = Path.Combine(outsideD, "marker.txt");
        await File.WriteAllTextAsync(markerD, "keep");
        CreateJunction(Path.Combine(opsDirD, "recovery.json"), outsideD);
        var recoveryRejected = await Assert.ThrowsAsync<TeamOpsException>(() => opsD.GetRecoveryStateAsync("team1"));
        Assert.Equal("unsafe_path", recoveryRejected.Code);
        await Assert.ThrowsAsync<TeamOpsException>(() => opsD.ValidateContinuationAsync("team1", "old"));
        Assert.Equal(new[] { markerD }, Directory.GetFiles(outsideD));
        Assert.Equal("keep", await File.ReadAllTextAsync(markerD));

        using var wsE = new TestWorkspace();
        var (hostE, opsE, _) = await StartOpsAsync(wsE, clock);
        await using var _e = hostE;
        await opsE.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-good" });
        var backupRootE = Path.Combine(wsE.Root, "backups", "team1", "ops", "backups");
        var outsideClean = wsE.Workspace("outside-clean");
        var markerClean = Path.Combine(outsideClean, "sentinel.txt");
        await File.WriteAllTextAsync(markerClean, "keep");
        CreateJunction(Path.Combine(backupRootE, "bk-evil"), outsideClean);
        CreateJunction(Path.Combine(backupRootE, ".staging-evil"), outsideClean);
        var listed = await opsE.ListBackupsAsync("team1");
        Assert.Equal(new[] { "bk-good" }, listed.Select(b => b.BackupId).ToArray());
        await opsE.CleanupBackupsAsync("team1", keepCount: 1);
        var staging = await opsE.CleanupStagingAsync("team1", staleAfterMs: 0);
        Assert.True(staging.Failed >= 1);
        Assert.True(Directory.Exists(outsideClean));
        Assert.Equal("keep", await File.ReadAllTextAsync(markerClean));
        Assert.True(Directory.Exists(Path.Combine(backupRootE, "bk-evil")));

        await opsE.StartExportAsync("team1", new TeamOpsExportRequest { CommandId = "exp-link-cmd", ExportId = "exp-link" });
        var exportDirE = Path.Combine(wsE.Root, "backups", "team1", "ops", "exports", "exp-link");
        var outsideOut = wsE.Workspace("outside-output");
        var markerOut = Path.Combine(outsideOut, "keep.txt");
        await File.WriteAllTextAsync(markerOut, "keep");
        CreateJunction(Path.Combine(exportDirE, "export.jsonl"), outsideOut);
        var exportLink = await opsE.RunExportAsync("team1", "exp-link");
        Assert.Equal("failed", exportLink.State);
        Assert.Equal("unsafe_path", exportLink.ErrorCode);
        Assert.Equal(new[] { markerOut }, Directory.GetFiles(outsideOut));
        Assert.Equal("keep", await File.ReadAllTextAsync(markerOut));
        Assert.Empty(Directory.GetFiles(exportDirE, "export.jsonl.tmp-*"));
    }

    [Fact]
    public async Task Restore_fault_injections_rollback_old_db_incarnation_recovery_and_tokens()
    {
        using var ws = new TestWorkspace();
        var clock = new Clock(1766505000000L);
        var root = ws.Workspace("ws-rollback");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var host = await HostHandle.StartAsync(ws, teams, configure: o => o.HealthCheckIntervalMs = 600_000);
        var stopped = false;
        try
        {
            await host.WaitReadyAsync();
            var ops = new TeamOpsService(host.Services.GetRequiredService<TeamDatabaseManager>(), host.Services.GetRequiredService<TeamRegistryProvider>(), host.Options, grains: host.Grains, nowMs: () => clock.Now);
            var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rb-t1", Title = "Rollback Root", Kind = "scenario" });
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rb-t2", ParentId = "m1", Title = "Rollback Child", Kind = "impl" });
            await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-rb-1" });
            var backup2 = await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-rb-2" });
            Assert.Equal("team1", backup2.TeamId);
            var oldInc = (await (await host.Databases.GetOrOpenAsync("team1")).GetDiagnosticsAsync()).Incarnation;
            var dbDir = Path.GetDirectoryName((await host.Databases.GetOrOpenAsync("team1")).DbPath)!;
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "rb-t3", Title = "After Backup Kept On Rollback", Kind = "scenario" });
            Assert.Equal(3, (await board.GetBoardAsync()).Nodes.Count);
            foreach (var point in new[] { "after_evict", "after_recovery_intent", "after_swap", "after_reopen", "before_incarnation_check", "before_recovery_commit" })
            {
                ops.RestoreFaultInjector = p => { if (p == point) throw new InvalidOperationException("injected fault at " + point); };
                var failure = await Assert.ThrowsAsync<TeamOpsException>(() => ops.ApplyRestoreAsync("team1", "bk-rb-1", new TeamOpsRestoreRequest { Confirm = true }));
                Assert.True(failure.Code == "restore_failed", point + " got " + failure.Code + " rollback=" + ops.LastRollbackError);
                Assert.Null(await ops.GetRecoveryStateAsync("team1"));
                var diag = await (await host.Databases.GetOrOpenAsync("team1")).GetDiagnosticsAsync();
                Assert.Equal(oldInc, diag.Incarnation);
                var continuation = await ops.ValidateContinuationAsync("team1", oldInc);
                Assert.True(continuation.Valid, point + " old token must remain valid after rollback");
                Assert.False(continuation.SnapshotRequired);
                Assert.Equal(oldInc, diag.Incarnation);
                Assert.Equal(3, (await board.GetBoardAsync()).Nodes.Count);
                Assert.Empty(Directory.GetFiles(dbDir, "*.ops-rollback-*"));
                Assert.Empty(Directory.GetFiles(dbDir, "*.restore-*.tmp"));
                var inventory = await ops.GetInventoryAsync("team1");
                Assert.True(inventory.GrainRows >= 5);
            }
            ops.RestoreFaultInjector = null;
            var success = await ops.ApplyRestoreAsync("team1", "bk-rb-1", new TeamOpsRestoreRequest { Confirm = true });
            Assert.True(success.Applied);
            var incA = success.Incarnation;
            Assert.NotEqual(oldInc, incA);
            var recoveryA = await ops.GetRecoveryStateAsync("team1");
            Assert.NotNull(recoveryA);
            Assert.Equal(incA, recoveryA!.Incarnation);
            Assert.Equal("active", recoveryA.Phase);
            ops.RestoreFaultInjector = p => { if (p == "after_swap") throw new InvalidOperationException("injected second restore failure"); };
            var secondFailure = await Assert.ThrowsAsync<TeamOpsException>(() => ops.ApplyRestoreAsync("team1", "bk-rb-2", new TeamOpsRestoreRequest { Confirm = true }));
            Assert.Equal("restore_failed", secondFailure.Code);
            var recoveryAfter = await ops.GetRecoveryStateAsync("team1");
            Assert.NotNull(recoveryAfter);
            Assert.Equal(incA, recoveryAfter!.Incarnation);
            Assert.Equal("active", recoveryAfter.Phase);
            Assert.False((await ops.ValidateContinuationAsync("team1", oldInc)).Valid);
            Assert.True((await ops.ValidateContinuationAsync("team1", incA)).Valid);
            var diagAfter = await (await host.Databases.GetOrOpenAsync("team1")).GetDiagnosticsAsync();
            Assert.Equal(incA, diagAfter.Incarnation);
            Assert.Empty(Directory.GetFiles(dbDir, "*.ops-rollback-*"));
            ops.RestoreFaultInjector = null;
            await host.StopAsync();
            stopped = true;
            await using var second = await HostHandle.StartAsync(ws, teams, configure: o => o.HealthCheckIntervalMs = 600_000);
            await second.WaitReadyAsync();
            var ops2 = new TeamOpsService(second.Services.GetRequiredService<TeamDatabaseManager>(), second.Services.GetRequiredService<TeamRegistryProvider>(), second.Options, grains: second.Grains, nowMs: () => clock.Now);
            var board2 = second.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            Assert.Equal(2, (await board2.GetBoardAsync()).Nodes.Count);
            var recovered = await ops2.GetRecoveryStateAsync("team1");
            Assert.Equal(incA, recovered!.Incarnation);
            Assert.Equal("active", recovered.Phase);
            Assert.False((await ops2.ValidateContinuationAsync("team1", oldInc)).Valid);
            Assert.True((await ops2.ValidateContinuationAsync("team1", incA)).Valid);
        }
        finally { if (!stopped) await host.StopAsync(); }
    }

    [Fact]
    public async Task Restore_rollback_reopen_failure_leaves_fail_closed_state_and_rejects_old_and_new_tokens()
    {
        using var ws = new TestWorkspace();
        var clock = new Clock(1766506000000L);
        var (host, ops, _) = await StartOpsAsync(ws, clock);
        await using var _h = host;
        var board = host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "fc-t1", Title = "Fail Closed Root", Kind = "scenario" });
        await ops.CreateBackupAsync("team1", new TeamOpsBackupRequest { BackupId = "bk-fail-closed" });
        var oldInc = (await (await host.Databases.GetOrOpenAsync("team1")).GetDiagnosticsAsync()).Incarnation;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "fc-t2", Title = "After Backup", Kind = "scenario" });
        ops.RestoreFaultInjector = p =>
        {
            if (p == "after_swap" || p == "during_rollback_reopen") throw new InvalidOperationException("injected fail-closed fault at " + p);
        };
        var failed = await Assert.ThrowsAsync<TeamOpsException>(() => ops.ApplyRestoreAsync("team1", "bk-fail-closed", new TeamOpsRestoreRequest { Confirm = true }));
        Assert.Equal("restore_rollback_failed", failed.Code);
        var recovery = await ops.GetRecoveryStateAsync("team1");
        Assert.NotNull(recovery);
        Assert.Equal("rollback_failed", recovery!.Phase);
        Assert.True(recovery.SnapshotRequired);
        Assert.True(recovery.TokensInvalidated);
        Assert.NotEqual(oldInc, recovery.Incarnation);
        var oldToken = await ops.ValidateContinuationAsync("team1", oldInc);
        Assert.False(oldToken.Valid);
        Assert.True(oldToken.SnapshotRequired);
        Assert.Equal("restore_rollback_failed", oldToken.Code);
        var newToken = await ops.ValidateContinuationAsync("team1", recovery.Incarnation);
        Assert.False(newToken.Valid);
        Assert.True(newToken.SnapshotRequired);
        Assert.Equal("restore_rollback_failed", newToken.Code);
        var health = await ops.GetOpsHealthAsync("team1");
        Assert.Equal("unhealthy", health.Status);
        Assert.False(health.CoreReady);
        Assert.Equal("restore_rollback_failed", health.Code);
        Assert.True(health.Retryable);
    }

}
