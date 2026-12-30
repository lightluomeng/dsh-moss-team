using DshMossTeam.Audit;
using Xunit;

namespace DshMossTeam.Audit.Tests;

public sealed class WalGroupCommitTests
{
    private static TurnAuditWalRecord Record(long sequence) => new()
    {
        SchemaVersion = 1, TeamId = "team-a", ScopeKey = "hot", Sequence = sequence, TurnId = "turn", TurnRevision = "r1",
        IdempotencyKey = "group-k" + sequence, RequestHash = "group-h" + sequence, Kind = "hot-toolcall", Facts = new(), Findings = new(), NowMs = sequence,
    };

    [Fact]
    public async Task Concurrent_writers_share_one_fsync_and_each_ack_waits_for_that_flush()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-wal-group-" + Guid.NewGuid().ToString("N"));
        try
        {
            const int writers = 8;
            var store = new FileTurnAuditCheckpointStore(_ => dir, groupCommit: true);
            using var allowFlush = new ManualResetEventSlim(false);
            var hookCalls = 0;
            store.WalBeforeFlush = () =>
            {
                if (Interlocked.Increment(ref hookCalls) == 1)
                {
                    Assert.True(SpinWait.SpinUntil(() => store.PendingWalBatchCount >= writers, 5000));
                    Assert.True(allowFlush.Wait(5000));
                }
            };
            var tasks = Enumerable.Range(1, writers).Select(sequence => Task.Run(() => store.AppendWal("team-a", "hot", Record(sequence)))).ToArray();
            Assert.True(SpinWait.SpinUntil(() => store.PendingWalBatchCount >= writers && Volatile.Read(ref hookCalls) == 1, 5000));
            Assert.All(tasks, task => Assert.False(task.IsCompleted));
            Assert.Equal(0, store.WalAppendCount);
            Assert.Equal(0, store.WalFsyncCount);
            allowFlush.Set();
            await Task.WhenAll(tasks).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(writers, store.WalAppendCount);
            Assert.Equal(1, store.WalFsyncCount);
            var loaded = store.LoadWal("team-a", "hot");
            Assert.True(loaded.Valid, loaded.Error);
            Assert.Equal(Enumerable.Range(1, writers).Select(i => (long)i), loaded.Records.Select(r => r.Sequence));
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public void Single_stream_group_mode_uses_one_fsync_per_record()
    {
        var dir = Path.Combine(Path.GetTempPath(), "moss-wal-group-single-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new FileTurnAuditCheckpointStore(_ => dir, groupCommit: true);
            for (var sequence = 1; sequence <= 5; sequence++) store.AppendWal("team-a", "hot", Record(sequence));
            Assert.Equal(5, store.WalAppendCount);
            Assert.Equal(5, store.WalFsyncCount);
            Assert.True(store.LoadWal("team-a", "hot").Valid);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }
}
