using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class OutboxTakeLocalSnapshotTests
{
    private sealed class Rig : IAsyncDisposable
    {
        public required HostHandle Host { get; init; }
        public required OutboxCommittedReaderRegistry Registry { get; init; }
        public IBoardGrain Board => Host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        public IOutboxPumpGrain Pump => Host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");

        public static async Task<Rig> StartAsync(TestWorkspace ws)
        {
            var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace("ws") } });
            await host.WaitReadyAsync();
            var initial = await host.Commands.GetTeamStateAsync("team1");
            var leader = await host.Commands.BindLeaderWithCasAsync("team1", "sess-leader", initial.LeaderEpoch, reason: "test-setup");
            await host.Commands.UpsertMemberAsync("team1", "dev-1", "Developer One", "member", "sess-dev", "descriptor", null, leader.LeaderEpoch);
            return new Rig { Host = host, Registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>() };
        }

        public async Task<OutboxPumpCycleResult> PumpAsync(int timeoutSeconds = 5)
        {
            var cycle = await Pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 64, MaxEvents = 256 }).WaitAsync(TimeSpan.FromSeconds(timeoutSeconds));
            Assert.DoesNotContain(cycle.Sources, s => s.Status is "take_failed" or "snapshot_rebuilding");
            return cycle;
        }

        public async ValueTask DisposeAsync() => await Host.DisposeAsync();
    }

    [Fact]
    public async Task Cold_reader_pump_and_direct_takes_complete_for_team_board_and_task()
    {
        using var ws = new TestWorkspace();
        await using var rig = await Rig.StartAsync(ws);
        await rig.Board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c-root", Title = "Root", Kind = "scenario" });
        await rig.Board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c-child", ParentId = "m1", Title = "Child", Kind = "impl" });
        rig.Registry.Reader = new OutboxCommittedReader(rig.Host.Grains, ttlMs: 0);
        var first = await rig.PumpAsync();
        Assert.Contains(first.Sources, s => s.SourceGrainKey == "team/team1");
        Assert.Contains(first.Sources, s => s.SourceGrainKey.EndsWith("/board", StringComparison.Ordinal) || s.SourceGrainKey.Contains("/task/", StringComparison.Ordinal));
        Assert.True(first.Acked > 0, $"acked={first.Acked}");
        var second = await rig.PumpAsync();
        Assert.True(second.FeedSeq >= first.FeedSeq);
        ((IOutboxCommittedReaderControl)rig.Registry.Reader!).InvalidateAll();
        var team = await rig.Host.Grains.GetGrain<ITeamGrain>("team/team1").TakeOutboxSnapshotAsync("lease-team", 16, 16384).WaitAsync(TimeSpan.FromSeconds(5));
        var board = await rig.Board.TakeOutboxSnapshotAsync("lease-board", 16, 16384).WaitAsync(TimeSpan.FromSeconds(5));
        var task = await rig.Host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m1")).TakeOutboxSnapshotAsync("lease-task", 16, 16384).WaitAsync(TimeSpan.FromSeconds(5));
        Assert.NotNull(team);
        Assert.NotNull(board);
        Assert.NotNull(task);
    }

    [Fact]
    public async Task Pump_with_cold_and_invalidated_reader_completes_after_archive_then_remove()
    {
        using var ws = new TestWorkspace();
        await using var rig = await Rig.StartAsync(ws);
        await rig.Board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ar-root", Title = "Root", Kind = "scenario" });
        await rig.Board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ar-active", ParentId = "m1", Title = "Active", Kind = "impl" });
        await rig.Board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ar-arch", ParentId = "m1", Title = "Archived", Kind = "impl" });
        await rig.Board.CreateTaskAsync(new TaskCreateRequest { CommandId = "ar-rem", ParentId = "m1", Title = "Removed", Kind = "impl" });
        rig.Registry.Reader = new OutboxCommittedReader(rig.Host.Grains, ttlMs: 0);
        await rig.PumpAsync();
        var archived = await rig.Board.ArchiveTaskAsync(new TaskArchiveRequest { CommandId = "ar-archive", TaskId = "m1.2", Trigger = "user", Reason = "old", ActorKind = "system" });
        Assert.True(archived.Count >= 1);
        ((IOutboxCommittedReaderControl)rig.Registry.Reader!).InvalidateAll();
        await rig.PumpAsync();
        var removed = await rig.Board.RemoveTaskAsync(new TaskRemoveRequest { CommandId = "ar-remove", TaskId = "m1.3", Reason = "cleanup", ActorKind = "system" });
        Assert.True(removed.Count >= 1);
        ((IOutboxCommittedReaderControl)rig.Registry.Reader!).InvalidateAll();
        for (var i = 0; i < 3; i++) await rig.PumpAsync();
    }

    [Fact]
    public async Task Missing_reader_keeps_snapshot_rebuilding_semantics()
    {
        using var ws = new TestWorkspace();
        await using var rig = await Rig.StartAsync(ws);
        await rig.Board.CreateTaskAsync(new TaskCreateRequest { CommandId = "mr-root", Title = "Root", Kind = "scenario" });
        var pump = rig.Pump;
        _ = await pump.GetBackupInventoryAsync();
        rig.Registry.Reader = null;
        var cycle = await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 64, MaxEvents = 256 }).WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(0, cycle.Acked);
        Assert.Contains(cycle.Sources, s => s.SourceGrainKey == "team/team1" && s.Status == "snapshot_rebuilding" && s.ErrorCode == OutboxErrorCodes.SnapshotRebuilding && s.Retryable);
        Assert.Contains(cycle.Sources, s => s.SourceGrainKey.EndsWith("/board", StringComparison.Ordinal) && s.Status == "snapshot_rebuilding" && s.Retryable);
    }

    [Fact]
    public async Task Cold_reader_direct_takes_complete_for_member_discussion_comment_attachment_and_schedule()
    {
        using var ws = new TestWorkspace();
        await using var rig = await Rig.StartAsync(ws);
        rig.Registry.Reader = new OutboxCommittedReader(rig.Host.Grains, ttlMs: 0);
        var timeout = TimeSpan.FromSeconds(5);
        var member = await rig.Host.Grains.GetGrain<IMemberGrain>(TeamKeys.MemberKey("team1", "dev-1")).TakeOutboxSnapshotAsync("lease-member", 16, 16384).WaitAsync(timeout);
        var discussion = await rig.Host.Grains.GetGrain<IDiscussionGrain>(DiscussionKeys.DiscussionKey("team1")).TakeOutboxSnapshotAsync("lease-discussion", 16, 16384).WaitAsync(timeout);
        var comment = await rig.Host.Grains.GetGrain<ITaskCommentGrain>(DiscussionKeys.TaskCommentKey("team1", "m1")).TakeOutboxSnapshotAsync("lease-comment", 16, 16384).WaitAsync(timeout);
        var attachment = await rig.Host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-1")).TakeOutboxSnapshotAsync("lease-attachment", 16, 16384).WaitAsync(timeout);
        var schedule = await rig.Host.Grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey("team1")).TakeOutboxSnapshotAsync("lease-schedule", 16, 16384).WaitAsync(timeout);
        Assert.NotNull(member);
        Assert.NotNull(discussion);
        Assert.NotNull(comment);
        Assert.NotNull(attachment);
        Assert.NotNull(schedule);
    }
}
