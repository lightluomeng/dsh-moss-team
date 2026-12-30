using System.Net.Http.Headers;
using System.Text.Json;
using System.Collections.Concurrent;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class EventsBffTests
{
    private const string AdapterToken = "c1-adapter-token";
    private const string AdminToken = "c1-admin-token";
    private const string PanelToken = "c1-panel-token";

    private sealed class HostFixture : IAsyncDisposable
    {
        public WebApplication App { get; }
        public HttpClient Client { get; }
        public IGrainFactory Grains => App.Services.GetRequiredService<IGrainFactory>();

        private HostFixture(WebApplication app, HttpClient client)
        {
            App = app;
            Client = client;
        }

        public static async Task<HostFixture> StartAsync(TestWorkspace ws)
        {
            var root = ws.Workspace("ws");
            var options = ws.Options(new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
            var builder = WebApplication.CreateBuilder();
            builder.Configuration["DshMossTeam:Hooks:AdapterToken"] = AdapterToken;
            builder.Configuration["DshMossTeam:Hooks:AdminToken"] = AdminToken;
            builder.Configuration["DshMossTeam:Hooks:PanelToken"] = PanelToken;
            var app = HostApp.Build(builder, options, configureApp: endpoints => endpoints.MapDshMossTeamBff());
            await app.StartAsync();
            var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
            var client = new HttpClient { BaseAddress = new Uri(address), Timeout = TimeSpan.FromSeconds(15) };
            await TestWorkspace.WaitUntilAsync(async () => (await client.GetAsync("/health/ready")).IsSuccessStatusCode);
            await app.Services.GetRequiredService<TeamCommandService>().BindLeaderAsync("team1", "sess-leader");
            return new HostFixture(app, client);
        }

        public async Task<HttpResponseMessage> GetAsync(string path, string? token = PanelToken, CancellationToken ct = default)
        {
            var request = new HttpRequestMessage(HttpMethod.Get, path);
            if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            return await Client.SendAsync(request, ct);
        }

        public async Task<(int Status, JsonElement Body, TimeSpan Elapsed)> GetJsonAsync(string path, string? token = PanelToken, CancellationToken ct = default)
        {
            var started = Environment.TickCount64;
            using var response = await GetAsync(path, token, ct);
            var text = await response.Content.ReadAsStringAsync(ct);
            var elapsed = TimeSpan.FromMilliseconds(Environment.TickCount64 - started);
            using var doc = JsonDocument.Parse(text);
            return ((int)response.StatusCode, doc.RootElement.Clone(), elapsed);
        }

        public async Task<IBoardGrain> CreateRootAsync(string commandId = "root-cmd")
        {
            var board = Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            await board.CreateTaskAsync(new TaskCreateRequest
            {
                CommandId = commandId, Title = "Root", Weight = 3, Kind = "scenario", ParentId = null,
                ActorSessionId = "sess-leader", ActorKind = "session",
            });
            return board;
        }

        public async Task CreateChildAsync(string parentId, string title, string commandId)
        {
            var board = Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            await board.CreateTaskAsync(new TaskCreateRequest
            {
                CommandId = commandId, ParentId = parentId, Title = title, Weight = 2, Kind = "impl",
                ActorSessionId = "sess-leader", ActorKind = "session",
            });
        }

        public async Task ArchiveAsync(string taskId, string commandId)
        {
            var board = Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            await board.ArchiveTaskAsync(new TaskArchiveRequest
            {
                CommandId = commandId, TaskId = taskId, Trigger = "user", Reason = "visibility test", ActorSessionId = "sess-leader", ActorKind = "session",
            });
        }

        public async Task RemoveAsync(string taskId, string commandId)
        {
            var board = Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            await board.RemoveTaskAsync(new TaskRemoveRequest
            {
                CommandId = commandId, TaskId = taskId, Reason = "visibility test", ActorSessionId = "sess-leader", ActorKind = "session",
            });
        }

        public async Task UploadAttachmentAsync(string taskId, string attachmentId)
        {
            var attachment = Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", attachmentId));
            await attachment.WriteAsync(DiscussionActor.Session("sess-leader"), new AttachmentWriteRequest
            {
                Operation = "upload", TaskId = taskId, Name = attachmentId + ".txt", Mime = "text/plain", Size = 5, ContentBase64 = "aGVsbG8=", CommandId = "upload-" + attachmentId,
            });
        }

        public async Task PumpAsync()
        {
            var pump = Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
            for (var i = 0; i < 4; i++) await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 64, MaxEvents = 256 });
        }

        public async ValueTask DisposeAsync()
        {
            Client.Dispose();
            await App.StopAsync();
            await App.DisposeAsync();
        }
    }

    [Fact]
    public async Task Events_routes_require_loopback_token_and_bound_queries_and_mount_pending_bff_routes()
    {
        using var ws = new TestWorkspace();
        await using var host = await HostFixture.StartAsync(ws);
        using (var noToken = await host.GetAsync("/v1/teams/team1/events/long-poll", null)) Assert.Equal(401, (int)noToken.StatusCode);
        using (var wrong = await host.GetAsync("/v1/teams/team1/events/long-poll", "wrong")) Assert.Equal(401, (int)wrong.StatusCode);
        using (var badWait = await host.GetAsync("/v1/teams/team1/events/long-poll?waitMs=30001", PanelToken)) Assert.Equal(400, (int)badWait.StatusCode);
        using (var badLimit = await host.GetAsync("/v1/teams/team1/events/long-poll?limit=0", PanelToken)) Assert.Equal(400, (int)badLimit.StatusCode);
        var initial = await host.GetJsonAsync("/v1/teams/team1/events/long-poll", PanelToken);
        Assert.Equal(200, initial.Status);
        Assert.True(initial.Body.GetProperty("fullSnapshotRequired").GetBoolean());
        Assert.False(string.IsNullOrWhiteSpace(initial.Body.GetProperty("incarnation").GetString()));
        Assert.Equal(initial.Body.GetProperty("rev").GetInt64().ToString(), initial.Body.GetProperty("snapshotCursor").GetString());
        var pendingDenied = await host.GetJsonAsync("/v1/teams/team1/pending-deliveries", PanelToken);
        Assert.Equal(401, pendingDenied.Status);
        var pending = await host.GetJsonAsync("/v1/teams/team1/pending-deliveries", AdapterToken);
        Assert.Equal(200, pending.Status);
        Assert.True(pending.Body.TryGetProperty("items", out var items) && items.ValueKind == JsonValueKind.Array);
    }

    [Fact]
    public async Task Snapshot_and_long_poll_use_feed_and_read_models_with_fail_closed_reconnect_and_bounded_slow_consumer()
    {
        using var ws = new TestWorkspace();
        await using var host = await HostFixture.StartAsync(ws);
        var board = await host.CreateRootAsync();
        await host.PumpAsync();
        var attachment = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-events-1"));
        await attachment.WriteAsync(DiscussionActor.Session("sess-leader"), new AttachmentWriteRequest
        {
            Operation = "upload", TaskId = "m1", Name = "note.txt", Mime = "text/plain", Size = 5, ContentBase64 = "aGVsbG8=", CommandId = "att-events-1",
        });
        var snap = await host.GetJsonAsync("/v1/teams/team1/events/snapshot", PanelToken);
        Assert.Equal(200, snap.Status);
        var incarnation = snap.Body.GetProperty("incarnation").GetString()!;
        var rev = snap.Body.GetProperty("rev").GetInt64();
        Assert.False(string.IsNullOrWhiteSpace(incarnation));
        Assert.Equal(rev.ToString(), snap.Body.GetProperty("cursor").GetString());
        var snapshot = snap.Body.GetProperty("snapshot");
        Assert.True(snapshot.GetProperty("board").GetProperty("treeRev").GetInt64() >= 1);
        var rootCard = snapshot.GetProperty("taskCards").EnumerateArray().First(card => card.GetProperty("id").GetString() == "m1");
        Assert.Equal(1, rootCard.GetProperty("attachmentsCount").GetInt32());
        Assert.True(snapshot.GetProperty("treeDigest").GetProperty("totalNodes").GetInt32() >= 1);
        Assert.True(snapshot.GetProperty("focus").GetProperty("totalVisible").GetInt32() >= 1);
        Assert.True(snapshot.GetProperty("discussion").TryGetProperty("available", out _));

        var emptyPoll = await host.GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={rev}&incarnation={Uri.EscapeDataString(incarnation)}&waitMs=0&limit=10", PanelToken);
        Assert.Equal(200, emptyPoll.Status);
        Assert.False(emptyPoll.Body.GetProperty("fullSnapshotRequired").GetBoolean());
        Assert.Empty(emptyPoll.Body.GetProperty("events").EnumerateArray());
        Assert.Equal(rev, long.Parse(emptyPoll.Body.GetProperty("nextCursor").GetString()!));
        Assert.Equal(rev, emptyPoll.Body.GetProperty("rev").GetInt64());

        await host.CreateChildAsync("m1", "Child A", "child-a");
        await host.PumpAsync();
        var delta = await host.GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={rev}&incarnation={Uri.EscapeDataString(incarnation)}&waitMs=1000&limit=50", PanelToken);
        Assert.Equal(200, delta.Status);
        Assert.False(delta.Body.GetProperty("fullSnapshotRequired").GetBoolean());
        var events = delta.Body.GetProperty("events").EnumerateArray().ToList();
        Assert.NotEmpty(events);
        var firstRev = delta.Body.GetProperty("fromRev").GetInt64();
        var lastRev = delta.Body.GetProperty("toRev").GetInt64();
        Assert.True(firstRev >= rev + 1 && lastRev >= firstRev);
        var nextCursor = long.Parse(delta.Body.GetProperty("nextCursor").GetString()!);
        Assert.True(nextCursor >= lastRev);
        Assert.True(delta.Body.GetProperty("rev").GetInt64() >= nextCursor);
        var preview = events[0];
        Assert.True(preview.TryGetProperty("eventId", out _));
        Assert.True(preview.TryGetProperty("type", out _));
        Assert.True(preview.TryGetProperty("panelVisible", out _));
        Assert.False(preview.TryGetProperty("payloadJson", out _));
        Assert.False(preview.TryGetProperty("raw", out _));

        var timeout = await host.GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={nextCursor}&incarnation={Uri.EscapeDataString(incarnation)}&waitMs=120&limit=50", PanelToken);
        Assert.Equal(200, timeout.Status);
        Assert.Empty(timeout.Body.GetProperty("events").EnumerateArray());
        Assert.Equal(nextCursor, long.Parse(timeout.Body.GetProperty("nextCursor").GetString()!));
        Assert.False(timeout.Body.GetProperty("fullSnapshotRequired").GetBoolean());
        Assert.True(timeout.Elapsed >= TimeSpan.FromMilliseconds(80));

        var mismatch = await host.GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={nextCursor}&incarnation=other&waitMs=0&limit=10", PanelToken);
        Assert.True(mismatch.Body.GetProperty("fullSnapshotRequired").GetBoolean());
        Assert.Empty(mismatch.Body.GetProperty("events").EnumerateArray());
        Assert.Equal(mismatch.Body.GetProperty("rev").GetInt64().ToString(), mismatch.Body.GetProperty("snapshotCursor").GetString());
        var future = await host.GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={nextCursor + 1000}&incarnation={Uri.EscapeDataString(incarnation)}&waitMs=0&limit=10", PanelToken);
        Assert.True(future.Body.GetProperty("fullSnapshotRequired").GetBoolean());
        var missingIncarnation = await host.GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={nextCursor}&waitMs=0&limit=10", PanelToken);
        Assert.True(missingIncarnation.Body.GetProperty("fullSnapshotRequired").GetBoolean());

        await host.CreateChildAsync("m1", "Child B", "child-b");
        await host.PumpAsync();
        var slow = await host.GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={rev}&incarnation={Uri.EscapeDataString(incarnation)}&waitMs=0&limit=1", PanelToken);
        Assert.True(slow.Body.GetProperty("fullSnapshotRequired").GetBoolean());
        Assert.True(slow.Body.GetProperty("truncated").GetBoolean());
        Assert.True(slow.Body.GetProperty("hasMore").GetBoolean());
        Assert.True(slow.Body.GetProperty("omittedCount").GetInt32() > 0);
        Assert.Equal(slow.Body.GetProperty("rev").GetInt64().ToString(), slow.Body.GetProperty("snapshotCursor").GetString());
        Assert.Equal(1, slow.Body.GetProperty("events").GetArrayLength());

        await host.CreateChildAsync("m1", "Child C", "child-c");
        var refreshed = await host.GetJsonAsync("/v1/teams/team1/events/snapshot", PanelToken);
        Assert.Equal(200, refreshed.Status);
        Assert.Contains(refreshed.Body.GetProperty("snapshot").GetProperty("taskCards").EnumerateArray(), card => card.GetProperty("id").GetString() == "m1.3");

        var refreshedCursor = refreshed.Body.GetProperty("cursor").GetString()!;
        var refreshedIncarnation = Uri.EscapeDataString(refreshed.Body.GetProperty("incarnation").GetString()!);
        using var cts = new CancellationTokenSource(180);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => host.GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={refreshedCursor}&incarnation={refreshedIncarnation}&waitMs=30000&limit=10", PanelToken, cts.Token));
        var afterAbort = await host.GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={refreshedCursor}&incarnation={refreshedIncarnation}&waitMs=0&limit=10", PanelToken);
        Assert.Equal(200, afterAbort.Status);
    }

    [Fact]
    public async Task Long_poll_waiter_limit_returns_429_and_cancelled_waiters_are_released()
    {
        using var ws = new TestWorkspace();
        await using var host = await HostFixture.StartAsync(ws);
        await host.CreateRootAsync();
        await host.PumpAsync();
        var snap = await host.GetJsonAsync("/v1/teams/team1/events/snapshot", PanelToken);
        var rev = snap.Body.GetProperty("cursor").GetString()!;
        var incarnation = Uri.EscapeDataString(snap.Body.GetProperty("incarnation").GetString()!);
        var path = $"/v1/teams/team1/events/long-poll?sinceRev={rev}&incarnation={incarnation}&waitMs=30000&limit=10";
        using var cts = new CancellationTokenSource();
        var requests = Enumerable.Range(0, TeamEventLimits.MaxWaiters + 1).Select(_ => host.GetAsync(path, PanelToken, cts.Token)).ToList();
        var sawLimit = false;
        var deadline = Environment.TickCount64 + 8000;
        try
        {
            while (Environment.TickCount64 < deadline && !sawLimit)
            {
                foreach (var request in requests.Where(r => r.IsCompleted))
                {
                    if (!request.IsCompletedSuccessfully) continue;
                    var response = await request;
                    if ((int)response.StatusCode == 429)
                    {
                        sawLimit = true;
                        var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement;
                        Assert.Equal("waiter_limit_exceeded", body.GetProperty("error").GetProperty("code").GetString());
                        Assert.True(body.GetProperty("error").GetProperty("retryable").GetBoolean());
                    }
                    else if ((int)response.StatusCode == 200)
                    {
                        Assert.True(response.Content.Headers.ContentLength is null or < 8192);
                    }
                }
                if (!sawLimit) await Task.Delay(40);
            }
            Assert.True(sawLimit, "expected a 429 when the waiter limit is exceeded");
        }
        finally
        {
            cts.Cancel();
            var responses = await Task.WhenAll(requests.Select(async request =>
            {
                try { return await request; }
                catch { return (HttpResponseMessage?)null; }
            }));
            foreach (var response in responses) response?.Dispose();
        }
        var recovered = await host.GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={rev}&incarnation={incarnation}&waitMs=80&limit=10", PanelToken);
        Assert.Equal(200, recovered.Status);
        Assert.False(recovered.Body.GetProperty("fullSnapshotRequired").GetBoolean());
    }

    [Fact]
    public async Task Snapshot_is_atomic_under_concurrent_create_and_pump()
    {
        using var ws = new TestWorkspace();
        await using var host = await HostFixture.StartAsync(ws);
        await host.CreateRootAsync();
        await host.PumpAsync();
        var errors = new ConcurrentQueue<string>();
        var successes = 0;
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var writer = Task.Run(async () =>
        {
            var pump = host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
            for (var i = 0; i < 20; i++)
            {
                await host.CreateChildAsync("m1", $"Race child {i}", $"race-child-{i}");
                await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64 });
            }
        });
        var pollers = Enumerable.Range(0, 2).Select(poller => Task.Run(async () =>
        {
            long lastRev = -1;
            for (var i = 0; i < 40 && !cts.IsCancellationRequested; i++)
            {
                var response = await host.GetJsonAsync("/v1/teams/team1/events/snapshot", PanelToken, cts.Token);
                if (response.Status is 409 or 503)
                {
                    await Task.Delay(10);
                    continue;
                }
                if (response.Status != 200)
                {
                    errors.Enqueue($"poller{poller} status={response.Status}");
                    continue;
                }
                Interlocked.Increment(ref successes);
                var root = response.Body;
                var snapshot = root.GetProperty("snapshot");
                var board = snapshot.GetProperty("board");
                var cards = snapshot.GetProperty("taskCards");
                var digest = snapshot.GetProperty("treeDigest");
                var rev = root.GetProperty("rev").GetInt64();
                var total = board.GetProperty("totalNodes").GetInt32();
                var cardCount = cards.GetArrayLength();
                var digestTotal = digest.GetProperty("totalNodes").GetInt32();
                if (rev < lastRev) errors.Enqueue($"poller{poller} rev regressed {lastRev}->{rev}");
                lastRev = rev;
                if (root.GetProperty("cursor").GetString() != rev.ToString()) errors.Enqueue($"poller{poller} cursor mismatch rev={rev}");
                if (cardCount != total || digestTotal != total || board.GetProperty("rootCount").GetInt32() < 1) errors.Enqueue($"poller{poller} totals mismatch rev={rev} total={total} cards={cardCount} digest={digestTotal}");
                var rootCard = cards.EnumerateArray().FirstOrDefault(card => card.GetProperty("id").GetString() == "m1");
                if (rootCard.ValueKind != JsonValueKind.Object) { errors.Enqueue($"poller{poller} missing root card total={total}"); continue; }
                var rootChildren = rootCard.GetProperty("treeDigest").GetProperty("childrenCount").GetInt32();
                var actualChildren = cards.EnumerateArray().Count(card =>
                    card.TryGetProperty("treeDigest", out var digestProp)
                    && digestProp.TryGetProperty("parentId", out var parent)
                    && parent.ValueKind == JsonValueKind.String
                    && parent.GetString() == "m1");
                if (rootChildren != actualChildren || total < 1 + rootChildren)
                    errors.Enqueue($"poller{poller} mixed snapshot rev={rev} total={total} cards={cardCount} rootChildren={rootChildren} actualChildren={actualChildren}");
            }
        })).ToList();
        await Task.WhenAll(pollers.Append(writer));
        Assert.True(successes > 0, "expected at least one successful concurrent snapshot");
        Assert.True(errors.IsEmpty, string.Join("\n", errors.Take(12)));
    }

    [Fact]
    public async Task Snapshot_excludes_archived_and_removed_cards_and_counts_attachments_only_for_visible_cards()
    {
        using var ws = new TestWorkspace();
        await using var host = await HostFixture.StartAsync(ws);
        await host.CreateRootAsync();
        await host.CreateChildAsync("m1", "Active child", "vis-active");
        await host.CreateChildAsync("m1", "Archived child", "vis-archived");
        await host.CreateChildAsync("m1", "Removed child", "vis-removed");
        await host.UploadAttachmentAsync("m1.1", "att-active-1");
        await host.UploadAttachmentAsync("m1.2", "att-hidden-archived");
        await host.UploadAttachmentAsync("m1.3", "att-hidden-removed");
        await host.ArchiveAsync("m1.2", "vis-archive-cmd");
        await host.RemoveAsync("m1.3", "vis-remove-cmd");
        await host.PumpAsync();
        var counted = new ConcurrentBag<string>();
        EventsBffTestHooks.Reset();
        EventsBffTestHooks.AttachmentCountObserver = taskId => counted.Add(taskId);
        try
        {
            var snap = await host.GetJsonAsync("/v1/teams/team1/events/snapshot", PanelToken);
            Assert.Equal(200, snap.Status);
            var cards = snap.Body.GetProperty("snapshot").GetProperty("taskCards").EnumerateArray().ToList();
            var ids = cards.Select(card => card.GetProperty("id").GetString()!).OrderBy(id => id, StringComparer.Ordinal).ToList();
            Assert.Equal(new[] { "m1", "m1.1" }, ids);
            Assert.False(snap.Body.GetProperty("truncated").GetBoolean());
            Assert.Equal(0, snap.Body.GetProperty("omittedCount").GetInt32());
            Assert.Equal(1, cards.First(card => card.GetProperty("id").GetString() == "m1.1").GetProperty("attachmentsCount").GetInt32());
            Assert.Equal(new[] { "m1", "m1.1" }, counted.OrderBy(id => id, StringComparer.Ordinal).ToList());
            Assert.DoesNotContain("m1.2", counted);
            Assert.DoesNotContain("m1.3", counted);
        }
        finally { EventsBffTestHooks.Reset(); }
    }

    [Fact]
    public async Task Snapshot_hidden_only_board_has_empty_visible_cards_without_truncation_or_hidden_counts()
    {
        using var ws = new TestWorkspace();
        await using var host = await HostFixture.StartAsync(ws);
        await host.CreateRootAsync();
        await host.UploadAttachmentAsync("m1", "att-hidden-root");
        await host.ArchiveAsync("m1", "hidden-root-archive");
        await host.PumpAsync();
        var counted = new ConcurrentBag<string>();
        EventsBffTestHooks.Reset();
        EventsBffTestHooks.AttachmentCountObserver = taskId => counted.Add(taskId);
        try
        {
            var snap = await host.GetJsonAsync("/v1/teams/team1/events/snapshot", PanelToken);
            Assert.Equal(200, snap.Status);
            Assert.Empty(snap.Body.GetProperty("snapshot").GetProperty("taskCards").EnumerateArray());
            Assert.False(snap.Body.GetProperty("truncated").GetBoolean());
            Assert.Equal(0, snap.Body.GetProperty("omittedCount").GetInt32());
            Assert.Empty(counted);
        }
        finally { EventsBffTestHooks.Reset(); }
    }

    [Fact]
    public async Task Snapshot_visible_200_limit_does_not_count_hidden_cards_and_truncates_only_visible_overflow()
    {
        using var ws = new TestWorkspace();
        await using var host = await HostFixture.StartAsync(ws);
        await host.CreateRootAsync();
        for (var i = 1; i <= 199; i++) await host.CreateChildAsync("m1", $"Visible {i}", $"vis-bulk-{i}");
        await host.CreateChildAsync("m1", "Hidden archived", "vis-hidden-archive");
        await host.CreateChildAsync("m1", "Hidden removed", "vis-hidden-remove");
        await host.ArchiveAsync("m1.200", "bulk-archive-200");
        await host.RemoveAsync("m1.201", "bulk-remove-201");
        await host.PumpAsync();
        await host.PumpAsync();
        var counted = new ConcurrentBag<string>();
        EventsBffTestHooks.Reset();
        EventsBffTestHooks.AttachmentCountObserver = taskId => counted.Add(taskId);
        try
        {
            var first = await host.GetJsonAsync("/v1/teams/team1/events/snapshot", PanelToken);
            Assert.Equal(200, first.Status);
            var firstCards = first.Body.GetProperty("snapshot").GetProperty("taskCards").EnumerateArray().ToList();
            Assert.Equal(200, firstCards.Count);
            Assert.False(first.Body.GetProperty("truncated").GetBoolean());
            Assert.Equal(0, first.Body.GetProperty("omittedCount").GetInt32());
            Assert.DoesNotContain("m1.200", firstCards.Select(c => c.GetProperty("id").GetString()));
            Assert.DoesNotContain("m1.201", firstCards.Select(c => c.GetProperty("id").GetString()));
            Assert.Equal(200, counted.Count);
            Assert.DoesNotContain("m1.200", counted);
            Assert.DoesNotContain("m1.201", counted);

            await host.CreateChildAsync("m1", "Visible overflow", "vis-bulk-200");
            await host.PumpAsync();
            counted.Clear();
            var second = await host.GetJsonAsync("/v1/teams/team1/events/snapshot", PanelToken);
            Assert.Equal(200, second.Status);
            var secondCards = second.Body.GetProperty("snapshot").GetProperty("taskCards").EnumerateArray().ToList();
            Assert.Equal(200, secondCards.Count);
            Assert.True(second.Body.GetProperty("truncated").GetBoolean());
            Assert.Equal(1, second.Body.GetProperty("omittedCount").GetInt32());
            Assert.DoesNotContain("m1.200", secondCards.Select(c => c.GetProperty("id").GetString()));
            Assert.DoesNotContain("m1.201", secondCards.Select(c => c.GetProperty("id").GetString()));
            Assert.Equal(200, counted.Count);
            Assert.DoesNotContain("m1.200", counted);
            Assert.DoesNotContain("m1.201", counted);
        }
        finally { EventsBffTestHooks.Reset(); }
    }
}
