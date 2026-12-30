using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class WalManifestCorruptTests
{
    [Fact]
    public void Oversize_and_malformed_manifest_fail_closed_without_rewriting()
    {
        var root = Path.Combine(Path.GetTempPath(), "moss-manifest-corrupt-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(root);
            foreach (var name in new[] { "a.wal", "b.wal.sealed.00000000000000000001", "c.wal.sealed.00000000000000000002" }) File.WriteAllText(Path.Combine(root, name), "");
            var store = new WalManifestStore((_, _) => root);
            var valid = new WalManifest { SchemaVersion = 2, TeamId = "team-a", ScopeKey = "hot", Generation = 1, ActiveId = "a-active", ActiveFileName = "a.wal", ActiveMaxSeq = 2, Sealed = new() { new WalSegmentEntry { Id = "b", FileName = "b.wal.sealed.00000000000000000001", MaxSeq = 1, Sealed = true }, new WalSegmentEntry { Id = "c", FileName = "c.wal.sealed.00000000000000000002", MaxSeq = 2, Sealed = true } } };
            store.Save(valid);
            var target = Directory.GetFiles(root, "wal-manifest-*.json").Single();
            var original = File.ReadAllText(target);
            Assert.True(store.Load("team-a", "hot").Valid);
            var cases = new[]
            {
                new string(' ', 4 * 1024 * 1024 + 1),
                "{torn",
                original.Replace("\"schemaVersion\":2", "\"schemaVersion\":3"),
                original.Replace("\"schemaVersion\":2", "\"schemaVersion\":1"),
                original.Replace("\"generation\":1", "\"generation\":0"),
                original.Replace("\"activeMaxSeq\":2", "\"activeMaxSeq\":-1"),
                original.Replace("\"fileName\":\"c.wal.sealed.00000000000000000002\"", "\"fileName\":\"../escape.wal\""),
                original.Replace("\"maxSeq\":2", "\"maxSeq\":1"),
                original.Replace("\"activeFileName\":\"a.wal\"", "\"activeFileName\":\"missing.wal\""),
                original.Replace("\"activeId\":\"a-active\"", "")
            };
            foreach (var content in cases)
            {
                Assert.NotEqual(original, content);
                File.WriteAllText(target, content);
                var bytes = File.ReadAllBytes(target);
                var loaded = store.Load("team-a", "hot");
                Assert.True(loaded.Exists);
                Assert.False(loaded.Valid);
                Assert.Null(loaded.Manifest);
                Assert.Equal(bytes, File.ReadAllBytes(target));
            }
            File.WriteAllText(target, original);
            var wrongScope = store.Load("team-a", "other");
            Assert.False(wrongScope.Exists);
            Assert.False(store.Load("team-b", "hot").Exists);
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }
}
