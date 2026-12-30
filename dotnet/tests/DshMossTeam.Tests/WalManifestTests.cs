using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class WalManifestTests
{
    private static WalManifest Sample() => new() { TeamId = "team-a", ScopeKey = "leader:s1:hot", Generation = 2, ActiveId = "g2-active", ActiveFileName = "g2-active.wal", ActiveMaxSeq = 5, CommittedCheckpointAppliedWalSequence = 0, Sealed = new() { new WalSegmentEntry { Id = "g1-1", MaxSeq = 1, Sealed = true, FileName = "g1-1.wal.sealed.00000000000000000001" }, new WalSegmentEntry { Id = "g1-2", MaxSeq = 2, Sealed = true, FileName = "g1-2.wal.sealed.00000000000000000002" } } };

    [Fact]
    public void Manifest_roundtrip_atomic_save_and_fail_closed_validation()
    {
        var root = Path.Combine(Path.GetTempPath(), "moss-manifest-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new WalManifestStore((_, _) => root);
            Assert.False(store.Load("team-a", "leader:s1:hot").Exists);
            Directory.CreateDirectory(root);
            foreach (var name in new[] { "g1-1.wal.sealed.00000000000000000001", "g1-2.wal.sealed.00000000000000000002", "g2-active.wal" }) File.WriteAllText(Path.Combine(root, name), "segment");
            var manifest = Sample();
            store.Save(manifest);
            var loaded = store.Load("team-a", "leader:s1:hot");
            Assert.True(loaded.Valid);
            Assert.Equal(2, loaded.Manifest!.Generation);
            Assert.Equal(5, loaded.Manifest.ActiveMaxSeq);
            Assert.Equal(2, loaded.Manifest.Sealed.Count);
            File.Delete(Path.Combine(root, "g1-2.wal.sealed.00000000000000000002"));
            Assert.Equal("manifest-sealed-missing", store.Load("team-a", "leader:s1:hot").Error);
            File.WriteAllText(Path.Combine(root, "g1-2.wal.sealed.00000000000000000002"), "segment");
            File.Delete(Path.Combine(root, "g2-active.wal"));
            Assert.Equal("manifest-active-missing", store.Load("team-a", "leader:s1:hot").Error);
            File.WriteAllText(Path.Combine(root, "g2-active.wal"), "segment");
            Assert.DoesNotContain(Directory.GetFiles(root), p => p.Contains(".tmp-"));
            var file = Directory.GetFiles(root, "wal-manifest-*.json").Single();
            var json = File.ReadAllText(file);
            Assert.False(WalManifestCodec.TryParse(json, "team-b", "leader:s1:hot", out _, out var scopeError));
            Assert.Equal("manifest-scope", scopeError);
            Assert.False(WalManifestCodec.TryParse(json.Replace("g2-active", "g2-tampered"), "team-a", "leader:s1:hot", out _, out var checksumError));
            Assert.Equal("manifest-checksum", checksumError);
            var gap = Sample(); gap.Sealed[1].MaxSeq = 1;
            Assert.Throws<InvalidDataException>(() => WalManifestCodec.Serialize(gap));
            var duplicate = Sample(); duplicate.Sealed[1].Id = "g1-1";
            Assert.Throws<InvalidDataException>(() => WalManifestCodec.Serialize(duplicate));
            File.WriteAllText(file, "{torn");
            Assert.False(store.Load("team-a", "leader:s1:hot").Valid);
            var staleTmp = file + ".tmp-orphan";
            File.WriteAllText(staleTmp, "{torn");
            store.Save(Sample());
            Assert.True(store.Load("team-a", "leader:s1:hot").Valid);
            Assert.True(File.Exists(staleTmp));
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    [Fact]
    public void Legacy_segments_migrate_once_and_remain_recoverable_after_reset()
    {
        var root = Path.Combine(Path.GetTempPath(), "moss-manifest-wire-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = new FileTurnAuditCheckpointStore(_ => root);
            TurnAuditWalRecord Record(long seq) => new() { TeamId = "team-a", ScopeKey = "leader:s1:hot", Sequence = seq, TurnId = "turn-shared", TurnRevision = "r1", IdempotencyKey = "k" + seq, RequestHash = "h" + seq, Kind = "hot-toolcall", Facts = new(), Findings = new(), NowMs = seq };
            files.AppendWal("team-a", "leader:s1:hot", Record(1));
            files.AppendWal("team-a", "leader:s1:hot", Record(2));
            files.RotateWal("team-a", "leader:s1:hot");
            files.AppendWal("team-a", "leader:s1:hot", Record(3));
            Assert.Equal(new long[] { 1, 2, 3 }, files.LoadWal("team-a", "leader:s1:hot").Records.Select(r => r.Sequence));
            var manifestFile = Directory.GetFiles(root, "wal-manifest-*.json").Single();
            var first = File.ReadAllText(manifestFile);
            var store = new WalManifestStore((_, _) => root);
            var migrated = store.Load("team-a", "leader:s1:hot");
            Assert.True(migrated.Valid);
            Assert.Equal(Path.GetFileName(Directory.GetFiles(root, "*.wal").Single()), migrated.Manifest!.ActiveFileName);
            Assert.EndsWith(".wal.sealed.00000000000000000002", migrated.Manifest.Sealed.Single().FileName);
            Assert.True(File.Exists(Path.Combine(root, migrated.Manifest.Sealed.Single().FileName)));
            Assert.Equal(new long[] { 1, 2, 3 }, files.LoadWal("team-a", "leader:s1:hot").Records.Select(r => r.Sequence));
            Assert.Equal(first, File.ReadAllText(manifestFile));
            File.Delete(manifestFile);
            File.WriteAllText(manifestFile + ".tmp-orphan", "{torn");
            Assert.Equal(new long[] { 1, 2, 3 }, files.LoadWal("team-a", "leader:s1:hot").Records.Select(r => r.Sequence));
            Assert.True(File.Exists(manifestFile));
            files.ResetWal("team-a", "leader:s1:hot", 2);
            Assert.False(File.Exists(manifestFile));
            var afterReset = files.LoadWal("team-a", "leader:s1:hot");
            Assert.True(afterReset.Valid);
            Assert.Equal(new long[] { 3 }, afterReset.Records.Select(r => r.Sequence));
            var rebuilt = store.Load("team-a", "leader:s1:hot");
            Assert.True(rebuilt.Valid);
            Assert.Equal(2, rebuilt.Manifest!.CommittedCheckpointAppliedWalSequence);
            var oldSchema = first.Replace("\"schemaVersion\":2", "\"schemaVersion\":1").Replace("\"SchemaVersion\":2", "\"SchemaVersion\":1");
            Assert.NotEqual(first, oldSchema);
            Assert.False(WalManifestCodec.TryParse(oldSchema, "team-a", "leader:s1:hot", out _, out var schemaError));
            Assert.Equal("manifest-schema", schemaError);
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    [Fact]
    public void Interrupted_manifest_invalidation_and_base_transition_recover_without_delta_loss()
    {
        var root = Path.Combine(Path.GetTempPath(), "moss-manifest-window-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = new FileTurnAuditCheckpointStore(_ => root);
            TurnAuditWalRecord Record(long seq) => new() { TeamId = "team-a", ScopeKey = "leader:s1:hot", Sequence = seq, TurnId = "turn-shared", TurnRevision = "r1", IdempotencyKey = "w" + seq, RequestHash = "h" + seq, Kind = "hot-toolcall", Facts = new(), Findings = new(), NowMs = seq };
            files.AppendWal("team-a", "leader:s1:hot", Record(1));
            files.AppendWal("team-a", "leader:s1:hot", Record(2));
            files.RotateWal("team-a", "leader:s1:hot");
            files.AppendWal("team-a", "leader:s1:hot", Record(3));
            files.LoadWal("team-a", "leader:s1:hot");
            var manifest = Directory.GetFiles(root, "wal-manifest-*.json").Single();
            var baseFile = Directory.GetFiles(root, "*.wal").Single(x => !x.Contains(".sealed.")) + ".base";
            File.Delete(manifest);
            Assert.Equal(new long[] { 1, 2, 3 }, files.LoadWal("team-a", "leader:s1:hot").Records.Select(r => r.Sequence));
            File.Delete(manifest);
            var active = Directory.GetFiles(root, "*.wal").Single(x => !x.Contains(".sealed."));
            files.AppendWal("team-a", "leader:s1:hot", Record(4));
            Assert.Equal(new long[] { 1, 2, 3, 4 }, files.LoadWal("team-a", "leader:s1:hot").Records.Select(r => r.Sequence));
            File.Delete(manifest);
            File.WriteAllText(baseFile, "2");
            File.Delete(Directory.GetFiles(root, "*.wal.sealed.*").Single());
            var afterPartialCleanup = files.LoadWal("team-a", "leader:s1:hot");
            Assert.True(afterPartialCleanup.Valid);
            Assert.Equal(new long[] { 3, 4 }, afterPartialCleanup.Records.Select(r => r.Sequence));
            File.Delete(manifest);
            File.WriteAllText(baseFile, "torn");
            Assert.Equal("wal-base-invalid", files.LoadWal("team-a", "leader:s1:hot").Error);
            Assert.True(File.Exists(active));
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    [Fact]
    public void Malformed_or_negative_base_fails_closed_while_missing_base_starts_at_zero()
    {
        var root = Path.Combine(Path.GetTempPath(), "moss-base-corrupt-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = new FileTurnAuditCheckpointStore(_ => root);
            TurnAuditWalRecord Record(long seq) => new() { TeamId = "team-a", ScopeKey = "hot", Sequence = seq, TurnId = "turn", TurnRevision = "r1", IdempotencyKey = "k" + seq, RequestHash = "h" + seq, Kind = "hot-toolcall", Facts = new(), Findings = new(), NowMs = seq };
            files.AppendWal("team-a", "hot", Record(1));
            var missingBase = files.LoadWal("team-a", "hot");
            Assert.True(missingBase.Valid);
            Assert.Equal(new long[] { 1 }, missingBase.Records.Select(r => r.Sequence));
            var active = Directory.GetFiles(root, "*.wal").Single(x => !x.Contains(".sealed."));
            var baseFile = active + ".base";
            foreach (var invalid in new[] { "-1", "torn", "+1", " 1", "999999999999999999999999" })
            {
                File.WriteAllText(baseFile, invalid);
                var bytes = File.ReadAllBytes(baseFile);
                var loaded = files.LoadWal("team-a", "hot");
                Assert.True(loaded.Exists);
                Assert.False(loaded.Valid);
                Assert.Equal("wal-base-invalid", loaded.Error);
                Assert.Empty(loaded.Records);
                Assert.Equal(bytes, File.ReadAllBytes(baseFile));
            }
            File.WriteAllText(baseFile, "1");
            var covered = files.LoadWal("team-a", "hot");
            Assert.True(covered.Valid);
            Assert.Empty(covered.Records);
            File.Delete(baseFile);
            Assert.Equal(new long[] { 1 }, files.LoadWal("team-a", "hot").Records.Select(r => r.Sequence));
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }
}
