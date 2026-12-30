using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentSnapshotAggregationTests
{
    private static AttachmentListItem Item(string id, string status = "ready") => new() { AttachmentId = id, Status = status, Name = id + ".md", Mime = "text/markdown", Size = 1, Version = 1 };
    private static AttachmentListPage Page(string taskId, int count, string status = "ready", string prefix = "a", bool hasMore = false, string? next = null) => new() { TaskId = taskId, HasMore = hasMore, NextCursor = next, Items = Enumerable.Range(0, count).Select(i => Item($"{prefix}-{taskId}-{i}", status)).ToList() };

    [Fact]
    public async Task SamePageOverflowStopsImmediatelyAtMaxReadyAndMarksIncomplete()
    {
        var calls = 0;
        var result = await AttachmentSnapshotAggregator.AggregateAsync(["m1"], (_, _) => { calls++; return Task.FromResult<AttachmentListPage?>(Page("m1", 1001, hasMore: true, next: "unused")); });
        Assert.False(result.Complete);
        Assert.Equal(1000, result.AttachedCount);
        Assert.Equal(1, calls);
    }

    [Fact]
    public async Task CrossPageAndCrossTaskOverflowAndPageCapAreBounded()
    {
        var pageCalls = 0;
        var pages = await AttachmentSnapshotAggregator.AggregateAsync(["m1"], (_, cursor) => { pageCalls++; return Task.FromResult<AttachmentListPage?>(Page("m1", 50, prefix: "p" + pageCalls, hasMore: true, next: "more-" + pageCalls)); });
        Assert.False(pages.Complete);
        Assert.Equal(1000, pages.AttachedCount);
        Assert.Equal(20, pageCalls);
        var taskCalls = 0;
        var tasks = await AttachmentSnapshotAggregator.AggregateAsync(["m1", "m2"], (task, _) => { taskCalls++; return Task.FromResult<AttachmentListPage?>(Page(task, 600, prefix: "t")); });
        Assert.False(tasks.Complete);
        Assert.Equal(1000, tasks.AttachedCount);
        Assert.Equal(2, taskCalls);
    }

    [Fact]
    public async Task MaxTasksCapsAt256AndLeavesRestUnread()
    {
        var ids = Enumerable.Range(0, 257).Select(i => "m" + i).ToList();
        var calls = 0;
        var result = await AttachmentSnapshotAggregator.AggregateAsync(ids, (task, _) => { calls++; return Task.FromResult<AttachmentListPage?>(Page(task, 1)); });
        Assert.False(result.Complete);
        Assert.Equal(256, result.AttachedCount);
        Assert.Equal(256, calls);
        Assert.Equal(0, result.Items.Count(pair => pair.TaskId == "m256"));
    }

    [Fact]
    public async Task MaxSeenCapsSeenItemsIncludingNonReadyAndMarksIncomplete()
    {
        var calls = 0;
        var result = await AttachmentSnapshotAggregator.AggregateAsync(["m1"], (_, _) => { calls++; return Task.FromResult<AttachmentListPage?>(Page("m1", 1000, status: "uploading", hasMore: true, next: "next")); });
        Assert.False(result.Complete);
        Assert.Equal(0, result.AttachedCount);
        Assert.Equal(1, calls);
    }

    [Fact]
    public async Task MissingNextCursorThrowAndNullAreIncompleteWithoutEscapingAndNonReadyAreFiltered()
    {
        var missingCursor = await AttachmentSnapshotAggregator.AggregateAsync(["m1"], (_, _) => Task.FromResult<AttachmentListPage?>(Page("m1", 1, hasMore: true, next: " ")));
        Assert.False(missingCursor.Complete);
        Assert.Equal(1, missingCursor.AttachedCount);
        var thrown = await AttachmentSnapshotAggregator.AggregateAsync(["m1", "m2"], (task, _) => task == "m1" ? Task.FromResult<AttachmentListPage?>(Page("m1", 1)) : throw new InvalidOperationException("index down"));
        Assert.False(thrown.Complete);
        Assert.Equal(1, thrown.AttachedCount);
        var nullPage = await AttachmentSnapshotAggregator.AggregateAsync(["m1"], (_, _) => Task.FromResult<AttachmentListPage?>(null));
        Assert.False(nullPage.Complete);
        Assert.Equal(0, nullPage.AttachedCount);
        var filtered = await AttachmentSnapshotAggregator.AggregateAsync(["m1"], (_, _) => Task.FromResult<AttachmentListPage?>(new AttachmentListPage { TaskId = "m1", Items = [Item("ready-1"), Item("up", "uploading"), Item("deleted", "deleted"), Item("ready-2")] }));
        Assert.True(filtered.Complete);
        Assert.Equal(2, filtered.AttachedCount);
        Assert.Equal(["ready-1", "ready-2"], filtered.Items.Select(pair => pair.Item.AttachmentId).ToArray());
        Assert.All(filtered.Items, pair => Assert.Equal("m1", pair.TaskId));
    }
}
