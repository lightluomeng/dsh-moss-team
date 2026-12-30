using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TurnAuditCorruptFileTests
{
    [Fact]
    public void Checkpoint_checksum_schema_identity_parse_and_size_fail_closed_without_rewriting()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-checkpoint-integrity-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            files.Save(new TurnAuditCheckpoint { SchemaVersion = 1, TeamId = "team-a", ScopeKey = "hot", ActiveSeq = 3 });
            var path = Directory.GetFiles(dir, "*.checkpoint.json").Single();
            var original = File.ReadAllBytes(path);
            var json = System.Text.Encoding.UTF8.GetString(original);
            var checksum = AuditJson.Deserialize<TurnAuditCheckpoint>(json)!;
            checksum.Checksum = new string('A', 64);
            var schema = AuditJson.Deserialize<TurnAuditCheckpoint>(json)!;
            schema.SchemaVersion = 2;
            var identity = AuditJson.Deserialize<TurnAuditCheckpoint>(json)!;
            identity.TeamId = "team-b";
            var cases = new (Func<byte[]> Content, string? Error)[]
            {
                (() => System.Text.Encoding.UTF8.GetBytes(AuditJson.SerializeInternal(checksum)), "checksum-mismatch"),
                (() => System.Text.Encoding.UTF8.GetBytes(AuditJson.SerializeInternal(schema)), "invalid-identity"),
                (() => System.Text.Encoding.UTF8.GetBytes(AuditJson.SerializeInternal(identity)), "invalid-identity"),
                (() => System.Text.Encoding.UTF8.GetBytes("{}"), "invalid-identity"),
                (() => System.Text.Encoding.UTF8.GetBytes("{\"SchemaVersion\":1,\"Checksum\":"), null),
                (() => new byte[64 * 1024 * 1024 + 1], "checkpoint-too-large"),
            };
            foreach (var item in cases)
            {
                var damaged = item.Content();
                File.WriteAllBytes(path, damaged);
                var loaded = files.Load("team-a", "hot");
                Assert.True(loaded.Exists);
                Assert.False(loaded.Valid);
                Assert.Null(loaded.Checkpoint);
                if (item.Error is not null) Assert.Equal(item.Error, loaded.Error); else Assert.False(string.IsNullOrEmpty(loaded.Error));
                Assert.Equal(damaged, File.ReadAllBytes(path));
                Assert.ThrowsAny<Exception>(() => files.Save(new TurnAuditCheckpoint { SchemaVersion = 1, TeamId = "team-a", ScopeKey = "hot", ActiveSeq = 99 }));
                Assert.Equal(damaged, File.ReadAllBytes(path));
                Assert.Empty(Directory.GetFiles(dir, "*.tmp-*", SearchOption.AllDirectories));
            }
            File.WriteAllBytes(path, original);
            var recovered = files.Load("team-a", "hot");
            Assert.True(recovered.Valid);
            Assert.Equal(3, recovered.Checkpoint!.ActiveSeq);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public void Wal_active_and_sealed_checksum_schema_scope_parse_and_size_fail_closed_without_rewriting()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-wal-integrity-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = new FileTurnAuditCheckpointStore(_ => dir);
            TurnAuditWalRecord Record(long seq) => new() { SchemaVersion = 1, TeamId = "team-a", ScopeKey = "hot", Sequence = seq, TurnId = "turn", TurnRevision = "r1", IdempotencyKey = "k" + seq, RequestHash = "h" + seq, Kind = "hot-toolcall", Facts = new(), Findings = new(), NowMs = seq };
            files.AppendWal("team-a", "hot", Record(1));
            files.RotateWal("team-a", "hot");
            files.AppendWal("team-a", "hot", Record(2));
            var initial = files.LoadWal("team-a", "hot");
            Assert.True(initial.Valid);
            Assert.Equal(new long[] { 1, 2 }, initial.Records.Select(r => r.Sequence));
            var sealedPath = Directory.GetFiles(dir, "*.wal.sealed.*").Single();
            var activePath = Directory.GetFiles(dir, "*.wal").Single(x => !x.Contains(".sealed."));
            Assert.Equal("wal-manifest", Directory.GetFiles(dir, "*.json").Single().Split('\\').Last().Split('-').Take(2).Aggregate((a, b) => a + "-" + b));
            var manifestPath = Directory.GetFiles(dir, "*.json").Single();
            var originalManifest = File.ReadAllBytes(manifestPath);
            foreach (var target in new[] { activePath, sealedPath })
            {
                var original = File.ReadAllBytes(target);
                var text = System.Text.Encoding.UTF8.GetString(original).TrimEnd('\n');
                var parsed = AuditJson.Deserialize<TurnAuditWalRecord>(text)!;
                var badChecksum = AuditJson.Deserialize<TurnAuditWalRecord>(text)!;
                badChecksum.Checksum = new string('A', 64);
                var badSchema = AuditJson.Deserialize<TurnAuditWalRecord>(text)!;
                badSchema.SchemaVersion = 2;
                var badScope = AuditJson.Deserialize<TurnAuditWalRecord>(text)!;
                badScope.ScopeKey = "other";
                var badTeam = AuditJson.Deserialize<TurnAuditWalRecord>(text)!;
                badTeam.TeamId = "team-b";
                Assert.Equal("team-a", parsed.TeamId);
                var lines = new (Func<byte[]> Content, string? Error)[]
                {
                    (() => System.Text.Encoding.UTF8.GetBytes(AuditJson.SerializeInternal(badChecksum) + "\n"), "wal-record-invalid"),
                    (() => System.Text.Encoding.UTF8.GetBytes(AuditJson.SerializeInternal(badSchema) + "\n"), "wal-record-invalid"),
                    (() => System.Text.Encoding.UTF8.GetBytes(AuditJson.SerializeInternal(badScope) + "\n"), "wal-record-invalid"),
                    (() => System.Text.Encoding.UTF8.GetBytes(AuditJson.SerializeInternal(badTeam) + "\n"), "wal-record-invalid"),
                    (() => System.Text.Encoding.UTF8.GetBytes("{}\n"), "wal-record-invalid"),
                    (() => System.Text.Encoding.UTF8.GetBytes("{not-json}\n"), null),
                    (() => new byte[16 * 1024 * 1024 + 1], "wal-segment-too-large"),
                };
                foreach (var item in lines)
                {
                    var damaged = item.Content();
                    File.WriteAllBytes(target, damaged);
                    var loaded = files.LoadWal("team-a", "hot");
                    Assert.True(loaded.Exists);
                    Assert.False(loaded.Valid);
                    Assert.Empty(loaded.Records);
                    if (item.Error is not null) Assert.Equal(item.Error, loaded.Error); else Assert.False(string.IsNullOrEmpty(loaded.Error));
                    Assert.Equal(damaged, File.ReadAllBytes(target));
                    Assert.Equal(originalManifest, File.ReadAllBytes(manifestPath));
                }
                File.WriteAllBytes(target, original);
            }
            var recovered = files.LoadWal("team-a", "hot");
            Assert.True(recovered.Valid);
            Assert.Equal(new long[] { 1, 2 }, recovered.Records.Select(r => r.Sequence));
            Assert.Equal(originalManifest, File.ReadAllBytes(manifestPath));
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }
}
