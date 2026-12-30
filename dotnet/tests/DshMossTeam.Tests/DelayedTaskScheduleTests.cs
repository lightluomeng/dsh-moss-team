using System.Collections.Concurrent;
using System.Net.Http.Headers;
using System.Text.Json;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

[CollectionDefinition("DelayedTaskScheduleSerial", DisableParallelization = true)]
public sealed class DelayedTaskScheduleSerialCollection { }

[Collection("DelayedTaskScheduleSerial")]
public sealed class DelayedTaskScheduleTests
{
    private sealed class FakeClock : IScheduleClock
    {
        private long _now;
        public FakeClock(long start) { _now = start; }
        public long NowMs() => Interlocked.Read(ref _now);
        public void Advance(long ms) => Interlocked.Add(ref _now, ms);
        public void Set(long ms) => Interlocked.Exchange(ref _now, ms);
    }

    private static readonly long BaseNow = 1_800_000_000_000;
    private static readonly ScheduleActor SystemActor = ScheduleActor.System();

    private static async Task<HostHandle> StartAsync(TestWorkspace ws, FakeClock clock, string[]? teamIds = null)
    {
        ScheduleOutboxTestHooks.Reset();
        ScheduleLimitTestHooks.Reset();
        TaskDelayedScheduleTestHooks.Reset();
        var ids = teamIds ?? new[] { "team1" };
        var teams = ids.Select(id => new TeamRegistration { TeamId = id, WorkspaceRoot = ws.Workspace(ids.Length == 1 ? "ws" : "ws-" + id) }).ToArray();
        var host = await HostHandle.StartAsync(ws, teams, configureServices: services =>
        {
            services.AddSingleton<IScheduleClock>(clock);
            services.AddDshMossTeamSchedule(options => { options.Enabled = false; options.AutoRegisterPatrol = false; });
        });
        await host.WaitReadyAsync();
        return host;
    }

    private static DelayedTaskScheduleHandler Handler(HostHandle host) =>
        host.Services.GetServices<IScheduleJobHandler>().OfType<DelayedTaskScheduleHandler>().Single();

    private static async Task InvokeHandlerAsync(string teamId, DelayedTaskScheduleHandler handler, ScheduleDueJob job)
    {
        var previous = ScheduleDispatchContext.TeamId.Value;
        ScheduleDispatchContext.TeamId.Value = teamId;
        try { await handler.HandleAsync(job, CancellationToken.None); }
        finally { ScheduleDispatchContext.TeamId.Value = previous; }
    }

    private static IBoardGrain Board(HostHandle host, string teamId = "team1") => host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId));
    private static ITaskGrain TaskGrain(HostHandle host, string taskId, string teamId = "team1") => host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(teamId, taskId));
    private static ITaskStateGrain TaskState(HostHandle host, string taskId, string teamId = "team1") => host.Grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey(teamId, taskId));
    private static IScheduleGrain Schedule(HostHandle host, string teamId = "team1") => host.Grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey(teamId));
    private static string JobId(string taskId) => ScheduleKeys.DelayedJobId(taskId);

    private static async Task CreateTaskAsync(HostHandle host, string commandId, string title, long? delayedUntilMs = null, string? parentId = null, string teamId = "team1")
    {
        await Board(host, teamId).CreateTaskAsync(new TaskCreateRequest
        {
            CommandId = commandId, ParentId = parentId, Title = title, Weight = 2, Kind = "impl", DelayedUntilMs = delayedUntilMs,
            ActorKind = "system",
        });
    }

    private static async Task ExpectFailureAfterScheduleAsync(Func<Task> action)
    {
        var fired = 0;
        TaskDelayedScheduleTestHooks.AfterScheduleSync = _ => { fired += 1; throw new InvalidOperationException("forced_after_schedule"); };
        try
        {
            var exception = await Record.ExceptionAsync(action);
            Assert.NotNull(exception);
            Assert.True(fired > 0, "schedule hook was not reached; transaction/command may not have mutated");
        }
        finally { TaskDelayedScheduleTestHooks.Reset(); }
    }

    [Fact]
    public async Task Create_change_reschedule_clear_and_rollback_keep_task_state_and_schedule_job_together()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(BaseNow);
        await using var host = await StartAsync(ws, clock);
        var due1 = BaseNow + 10_000;
        await ExpectFailureAfterScheduleAsync(() => CreateTaskAsync(host, "create-fail", "Delayed root", due1));
        var board = await Board(host).GetBoardAsync();
        Assert.Empty(board.Nodes);
        Assert.Null(await Schedule(host).GetJobAsync(SystemActor, JobId("m1")));
        Assert.Equal("", (await TaskState(host, "m1").GetAsync()).TaskId);
        var ghostPump = host.Grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
        await ghostPump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 16, MaxEvents = 64 });
        var feed = host.Grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
        var feedStatus = await feed.GetStatusAsync();
        if (feedStatus.FeedSeq > 0)
        {
            var ghostEvents = await feed.ReadEventsAsync(0, 64);
            Assert.DoesNotContain(ghostEvents, e => e.EventType == "schedule.job.fired");
        }

        await CreateTaskAsync(host, "create-ok", "Delayed root", due1);
        var createdTask = await TaskState(host, "m1").GetAsync();
        Assert.Equal(due1, createdTask.DelayedUntilMs);
        var createdJob = await Schedule(host).GetJobAsync(SystemActor, JobId("m1"));
        Assert.NotNull(createdJob);
        Assert.Equal(ScheduleJobStates.Pending, createdJob!.State);
        Assert.Equal(due1, createdJob.DueAtMs);

        var due2 = BaseNow + 20_000;
        var revBeforeReschedule = createdTask.Rev;
        await ExpectFailureAfterScheduleAsync(() => TaskGrain(host, "m1").ChangeTaskAsync(new TaskFieldPatchRequest
        {
            CommandId = "reschedule-fail", TaskId = "m1", ExpectedRev = revBeforeReschedule, DelayedUntilMs = due2, ActorKind = "system",
        }));
        var afterFailedReschedule = await TaskState(host, "m1").GetAsync();
        Assert.Equal(revBeforeReschedule, afterFailedReschedule.Rev);
        Assert.Equal(due1, afterFailedReschedule.DelayedUntilMs);
        var jobAfterFailedReschedule = await Schedule(host).GetJobAsync(SystemActor, JobId("m1"));
        Assert.Equal(due1, jobAfterFailedReschedule!.DueAtMs);
        Assert.Equal(ScheduleJobStates.Pending, jobAfterFailedReschedule.State);

        var rescheduled = await TaskGrain(host, "m1").ChangeTaskAsync(new TaskFieldPatchRequest
        {
            CommandId = "reschedule-ok", TaskId = "m1", ExpectedRev = revBeforeReschedule, DelayedUntilMs = due2, ActorKind = "system",
        });
        Assert.Equal(due2, (await TaskState(host, "m1").GetAsync()).DelayedUntilMs);
        var jobAfterReschedule = await Schedule(host).GetJobAsync(SystemActor, JobId("m1"));
        Assert.Equal(due2, jobAfterReschedule!.DueAtMs);
        Assert.Equal(ScheduleJobStates.Pending, jobAfterReschedule.State);

        var revBeforeClear = rescheduled.Rev;
        await ExpectFailureAfterScheduleAsync(() => TaskGrain(host, "m1").ChangeTaskAsync(new TaskFieldPatchRequest
        {
            CommandId = "clear-fail", TaskId = "m1", ExpectedRev = revBeforeClear, ClearDelayedUntil = true, ActorKind = "system",
        }));
        Assert.Equal(due2, (await TaskState(host, "m1").GetAsync()).DelayedUntilMs);
        Assert.Equal(ScheduleJobStates.Pending, (await Schedule(host).GetJobAsync(SystemActor, JobId("m1")))!.State);

        await TaskGrain(host, "m1").ChangeTaskAsync(new TaskFieldPatchRequest
        {
            CommandId = "clear-ok", TaskId = "m1", ExpectedRev = revBeforeClear, ClearDelayedUntil = true, ActorKind = "system",
        });
        Assert.Null((await TaskState(host, "m1").GetAsync()).DelayedUntilMs);
        Assert.Equal(ScheduleJobStates.Cancelled, (await Schedule(host).GetJobAsync(SystemActor, JobId("m1")))!.State);

        await ExpectFailureAfterScheduleAsync(() => TaskGrain(host, "m1").UpdateTaskFieldsAsync(new TaskFieldPatchRequest
        {
            CommandId = "legacy-delay-fail", TaskId = "m1", DelayedUntilMs = BaseNow + 30_000, ActorKind = "system",
        }));
        Assert.Null((await TaskState(host, "m1").GetAsync()).DelayedUntilMs);
        Assert.Equal(ScheduleJobStates.Cancelled, (await Schedule(host).GetJobAsync(SystemActor, JobId("m1")))!.State);
        await TaskGrain(host, "m1").UpdateTaskFieldsAsync(new TaskFieldPatchRequest
        {
            CommandId = "legacy-delay-ok", TaskId = "m1", DelayedUntilMs = BaseNow + 30_000, ActorKind = "system",
        });
        Assert.Equal(BaseNow + 30_000, (await TaskState(host, "m1").GetAsync()).DelayedUntilMs);
        var legacyJob = await Schedule(host).GetJobAsync(SystemActor, JobId("m1"));
        Assert.Equal(ScheduleJobStates.Pending, legacyJob!.State);
        Assert.Equal(BaseNow + 30_000, legacyJob.DueAtMs);
    }

    [Fact]
    public async Task Completion_archive_remove_and_restore_rollback_cancel_or_recreate_reminders()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(BaseNow);
        await using var host = await StartAsync(ws, clock);
        var due = BaseNow + 30_000;
        await CreateTaskAsync(host, "lifecycle-delayed", "Delayed task", due);
        await TaskGrain(host, "m1").StartTaskAsync(new TaskStartRequest { CommandId = "start-m1", TaskId = "m1", ActorKind = "system" });
        await TaskGrain(host, "m1").SubmitTaskAsync(new TaskSubmitRequest { CommandId = "submit-review", TaskId = "m1", ActorKind = "system" });
        var beforeComplete = await TaskState(host, "m1").GetAsync();
        Assert.Equal("todo", beforeComplete.Status);
        Assert.Equal("review", beforeComplete.Stage);
        await ExpectFailureAfterScheduleAsync(() => TaskGrain(host, "m1").CompleteTaskAsync(new TaskSubmitRequest { CommandId = "complete-fail", TaskId = "m1", ActorKind = "system" }));
        var afterFailedComplete = await TaskState(host, "m1").GetAsync();
        Assert.Equal(beforeComplete.Rev, afterFailedComplete.Rev);
        Assert.Equal("todo", afterFailedComplete.Status);
        Assert.Equal("review", afterFailedComplete.Stage);
        Assert.Equal(due, afterFailedComplete.DelayedUntilMs);
        Assert.Equal(ScheduleJobStates.Pending, (await Schedule(host).GetJobAsync(SystemActor, JobId("m1")))!.State);
        await TaskGrain(host, "m1").CompleteTaskAsync(new TaskSubmitRequest { CommandId = "complete-ok", TaskId = "m1", ActorKind = "system" });
        Assert.Equal("completed", (await TaskState(host, "m1").GetAsync()).Status);
        Assert.Equal(ScheduleJobStates.Cancelled, (await Schedule(host).GetJobAsync(SystemActor, JobId("m1")))!.State);

        await CreateTaskAsync(host, "archive-delayed", "Archive delayed", due);
        await ExpectFailureAfterScheduleAsync(() => Board(host).ArchiveTaskAsync(new TaskArchiveRequest { CommandId = "archive-fail", TaskId = "m2", Trigger = "user", ActorKind = "system" }));
        var afterFailedArchive = await TaskState(host, "m2").GetAsync();
        Assert.False(afterFailedArchive.Archived);
        Assert.Equal(due, afterFailedArchive.DelayedUntilMs);
        Assert.Equal(ScheduleJobStates.Pending, (await Schedule(host).GetJobAsync(SystemActor, JobId("m2")))!.State);
        await Board(host).ArchiveTaskAsync(new TaskArchiveRequest { CommandId = "archive-ok", TaskId = "m2", Trigger = "user", ActorKind = "system" });
        Assert.True((await TaskState(host, "m2").GetAsync()).Archived);
        Assert.Equal(ScheduleJobStates.Cancelled, (await Schedule(host).GetJobAsync(SystemActor, JobId("m2")))!.State);
        await ExpectFailureAfterScheduleAsync(() => Board(host).RestoreTaskAsync(new TaskRestoreRequest { CommandId = "restore-fail", TaskId = "m2", ActorKind = "system" }));
        var afterFailedRestore = await TaskState(host, "m2").GetAsync();
        Assert.True(afterFailedRestore.Archived);
        Assert.Equal(ScheduleJobStates.Cancelled, (await Schedule(host).GetJobAsync(SystemActor, JobId("m2")))!.State);
        await Board(host).RestoreTaskAsync(new TaskRestoreRequest { CommandId = "restore-ok", TaskId = "m2", ActorKind = "system" });
        Assert.False((await TaskState(host, "m2").GetAsync()).Archived);
        var restoredJob = await Schedule(host).GetJobAsync(SystemActor, JobId("m2"));
        Assert.NotNull(restoredJob);
        Assert.Equal(ScheduleJobStates.Pending, restoredJob!.State);
        Assert.Equal(due, restoredJob.DueAtMs);

        await CreateTaskAsync(host, "remove-delayed", "Remove delayed", due);
        await ExpectFailureAfterScheduleAsync(() => Board(host).RemoveTaskAsync(new TaskRemoveRequest { CommandId = "remove-fail", TaskId = "m3", Reason = "test", ActorKind = "system" }));
        var afterFailedRemove = await TaskState(host, "m3").GetAsync();
        Assert.False(afterFailedRemove.Removed);
        Assert.Equal(due, afterFailedRemove.DelayedUntilMs);
        Assert.Equal(ScheduleJobStates.Pending, (await Schedule(host).GetJobAsync(SystemActor, JobId("m3")))!.State);
        await Board(host).RemoveTaskAsync(new TaskRemoveRequest { CommandId = "remove-ok", TaskId = "m3", Reason = "test", ActorKind = "system" });
        Assert.True((await TaskState(host, "m3").GetAsync()).Removed);
        Assert.Equal(ScheduleJobStates.Cancelled, (await Schedule(host).GetJobAsync(SystemActor, JobId("m3")))!.State);
    }

    [Fact]
    public async Task Real_handler_validates_authoritative_task_clears_once_and_ignores_stale_wrong_team_or_rescheduled_jobs()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(BaseNow);
        await using var host = await StartAsync(ws, clock, new[] { "team1", "team2" });
        var handler = Handler(host);
        var due = BaseNow + 5_000;
        await CreateTaskAsync(host, "handler-delayed", "Handler delayed", due);
        clock.Advance(5_000);
        var claimed = Assert.Single((await Schedule(host).TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 2_000 })).Claimed);
        Assert.Equal(JobId("m1"), claimed.JobId);
        await InvokeHandlerAsync("team1", handler, claimed);
        var cleared = await TaskState(host, "m1").GetAsync();
        Assert.Null(cleared.DelayedUntilMs);
        Assert.Equal("todo", cleared.Status);
        var job = await Schedule(host).GetJobAsync(SystemActor, JobId("m1"));
        Assert.Equal(ScheduleJobStates.Cancelled, job!.State);
        var settlement = await Schedule(host).CompleteJobAsync(SystemActor, new ScheduleCompleteRequest { JobId = claimed.JobId, LeaseId = claimed.LeaseId, ResultCode = "handled" });
        Assert.Equal("ignored", settlement.Status);
        var events = (await Schedule(host).ReadCommittedOutboxSnapshotAsync()).Entries;
        Assert.Contains(events, e => e.EventType == "schedule.job.created");
        Assert.Contains(events, e => e.EventType == "schedule.job.fired");
        Assert.Contains(events, e => e.EventType == "schedule.job.cancelled");
        var revAfterFirst = cleared.Rev;
        await InvokeHandlerAsync("team1", handler, claimed);
        var afterRepeat = await TaskState(host, "m1").GetAsync();
        Assert.Equal(revAfterFirst, afterRepeat.Rev);
        Assert.Null(afterRepeat.DelayedUntilMs);

        await CreateTaskAsync(host, "wrong-team-delayed", "Wrong team", due + 5_000);
        await InvokeHandlerAsync("team2", handler, new ScheduleDueJob { JobId = JobId("m2"), Kind = ScheduleJobKinds.DelayedTask, DueAtMs = due + 5_000, PayloadRef = "task:m2" });
        var wrongTeamTask = await TaskState(host, "m2").GetAsync();
        Assert.Equal(due + 5_000, wrongTeamTask.DelayedUntilMs);
        Assert.Equal(ScheduleJobStates.Pending, (await Schedule(host).GetJobAsync(SystemActor, JobId("m2")))!.State);

        await CreateTaskAsync(host, "reschedule-race", "Reschedule race", due);
        clock.Set(due);
        var oldClaim = Assert.Single((await Schedule(host).TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 2_000 })).Claimed, j => j.JobId == JobId("m3"));
        var newDue = due + 20_000;
        await TaskGrain(host, "m3").ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "race-reschedule", TaskId = "m3", DelayedUntilMs = newDue, ActorKind = "system" });
        await InvokeHandlerAsync("team1", handler, oldClaim);
        var raceTask = await TaskState(host, "m3").GetAsync();
        Assert.Equal(newDue, raceTask.DelayedUntilMs);
        var raceJob = await Schedule(host).GetJobAsync(SystemActor, JobId("m3"));
        Assert.Equal(ScheduleJobStates.Pending, raceJob!.State);
        Assert.Equal(newDue, raceJob.DueAtMs);
        clock.Set(newDue);
        var newClaim = Assert.Single((await Schedule(host).TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 2_000 })).Claimed, j => j.JobId == JobId("m3"));
        await InvokeHandlerAsync("team1", handler, newClaim);
        Assert.Null((await TaskState(host, "m3").GetAsync()).DelayedUntilMs);
    }

    [Fact]
    public async Task Real_governor_delivers_one_delayed_reminder_to_feed_readmodel_and_long_poll()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(BaseNow);
        const string panelToken = "delayed-e2e-panel";
        const string adapterToken = "delayed-e2e-adapter";
        var root = ws.Workspace("ws");
        var options = ws.Options(new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        var builder = WebApplication.CreateBuilder();
        builder.Configuration["DshMossTeam:Hooks:PanelToken"] = panelToken;
        builder.Configuration["DshMossTeam:Hooks:AdapterToken"] = adapterToken;
        var app = HostApp.Build(builder, options, configureServices: services =>
        {
            services.AddSingleton<IScheduleClock>(clock);
            services.AddDshMossTeamSchedule(opts =>
            {
                opts.Enabled = true; opts.AutoRegisterPatrol = false; opts.PollIntervalMs = 50; opts.LeaseMs = 1_000;
                opts.MaxJobsPerTick = 8; opts.WorkerId = "delayed-e2e";
            });
        }, configureApp: endpoints => endpoints.MapDshMossTeamEvents());
        await app.StartAsync();
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        using var client = new HttpClient { BaseAddress = new Uri(address), Timeout = TimeSpan.FromSeconds(15) };
        try
        {
            await TestWorkspace.WaitUntilAsync(async () => (await client.GetAsync("/health/ready")).IsSuccessStatusCode);
            var grains = app.Services.GetRequiredService<IGrainFactory>();
            var board = grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            var schedule = grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey("team1"));
            var pump = grains.GetGrain<IOutboxPumpGrain>("team/team1/outbox-pump");
            var due = BaseNow + 1_000;
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "e2e-delayed", Title = "E2E delayed", Weight = 2, Kind = "impl", DelayedUntilMs = due, ActorKind = "system" });
            for (var i = 0; i < 4; i++) await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 32, MaxEvents = 128 });
            var feed = grains.GetGrain<ITeamEventFeedGrain>("team/team1/events-feed");
            Assert.Contains(await feed.ReadEventsAsync(0, 64), e => e.EventType == "schedule.job.created");
            async Task<JsonElement> GetJsonAsync(string path)
            {
                var request = new HttpRequestMessage(HttpMethod.Get, path);
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", panelToken);
                using var response = await client.SendAsync(request);
                var text = await response.Content.ReadAsStringAsync();
                Assert.True(response.IsSuccessStatusCode, text);
                using var doc = JsonDocument.Parse(text);
                return doc.RootElement.Clone();
            }
            var before = await GetJsonAsync("/v1/teams/team1/events/snapshot");
            var cursor = before.GetProperty("cursor").GetString()!;
            var incarnation = Uri.EscapeDataString(before.GetProperty("incarnation").GetString()!);
            clock.Advance(1_000);
            await TestWorkspace.WaitUntilAsync(async () =>
            {
                var task = await grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m1")).GetAsync();
                var job = await schedule.GetJobAsync(SystemActor, JobId("m1"));
                return task.DelayedUntilMs is null && job?.State == ScheduleJobStates.Cancelled;
            }, 10_000, 50);
            for (var i = 0; i < 6; i++) await pump.PumpOnceAsync(new OutboxPumpRequest { MaxSources = 32, MaxEvents = 128 });
            var pollPath = $"/v1/teams/team1/events/long-poll?sinceRev={cursor}&incarnation={incarnation}&waitMs=1000&limit=50";
            var poll = await GetJsonAsync(pollPath);
            Assert.False(poll.GetProperty("fullSnapshotRequired").GetBoolean());
            var types = poll.GetProperty("events").EnumerateArray().Select(e => e.GetProperty("type").GetString()!).ToList();
            Assert.Equal(1, types.Count(t => t == "schedule.job.fired"));
            Assert.Equal(1, types.Count(t => t == "task.delay.cleared"));
            Assert.DoesNotContain("schedule.job.created", types);
            Assert.Contains("schedule.job.cancelled", types);
            var after = await GetJsonAsync("/v1/teams/team1/events/snapshot");
            var rootCard = after.GetProperty("snapshot").GetProperty("taskCards").EnumerateArray().Single(c => c.GetProperty("id").GetString() == "m1");
            Assert.Equal("task.delay.cleared", rootCard.GetProperty("latestEvent").GetProperty("type").GetString());
            var finalTask = await grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m1")).GetAsync();
            Assert.Null(finalTask.DelayedUntilMs);
            var secondPoll = await GetJsonAsync($"/v1/teams/team1/events/long-poll?sinceRev={poll.GetProperty("nextCursor").GetString()}&incarnation={incarnation}&waitMs=150&limit=50");
            Assert.Empty(secondPoll.GetProperty("events").EnumerateArray());
        }
        finally
        {
            client.Dispose();
            await app.StopAsync();
            await app.DisposeAsync();
        }
    }

    [Fact]
    public async Task Backpressure_rolls_back_task_and_schedule_together_and_multi_team_restart_preserves_isolation()
    {
        using var ws = new TestWorkspace();
        var clock = new FakeClock(BaseNow);
        await using (var host = await StartAsync(ws, clock, new[] { "team1", "team2" }))
        {
            try
            {
                ScheduleOutboxTestHooks.MaxEvents = 1;
                await CreateTaskAsync(host, "bp-m1", "First delayed", BaseNow + 1_000, teamId: "team1");
                var failed = await Record.ExceptionAsync(() => CreateTaskAsync(host, "bp-m2", "Second delayed", BaseNow + 2_000, teamId: "team1"));
                Assert.NotNull(failed);
                var board = await Board(host, "team1").GetBoardAsync();
                Assert.Equal(new[] { "m1" }, board.Nodes.Keys.ToArray());
                Assert.Null(await Schedule(host, "team1").GetJobAsync(SystemActor, JobId("m2")));
                Assert.Equal("", (await TaskState(host, "m2", "team1").GetAsync()).TaskId);
                Assert.NotNull(await Schedule(host, "team1").GetJobAsync(SystemActor, JobId("m1")));
            }
            finally { ScheduleOutboxTestHooks.Reset(); }

            await CreateTaskAsync(host, "team2-m1", "Team2 delayed", BaseNow + 9_000, teamId: "team2");
            Assert.Equal(BaseNow + 1_000, (await TaskState(host, "m1", "team1").GetAsync()).DelayedUntilMs);
            Assert.Equal(BaseNow + 9_000, (await TaskState(host, "m1", "team2").GetAsync()).DelayedUntilMs);
            await TaskGrain(host, "m1", "team1").ChangeTaskAsync(new TaskFieldPatchRequest { CommandId = "team1-clear", TaskId = "m1", ClearDelayedUntil = true, ActorKind = "system" });
            Assert.Equal(ScheduleJobStates.Cancelled, (await Schedule(host, "team1").GetJobAsync(SystemActor, JobId("m1")))!.State);
            Assert.Equal(ScheduleJobStates.Pending, (await Schedule(host, "team2").GetJobAsync(SystemActor, JobId("m1")))!.State);
            Assert.Equal(BaseNow + 9_000, (await TaskState(host, "m1", "team2").GetAsync()).DelayedUntilMs);
        }
        await using (var restarted = await StartAsync(ws, clock, new[] { "team1", "team2" }))
        {
            Assert.Null((await TaskState(restarted, "m1", "team1").GetAsync()).DelayedUntilMs);
            Assert.Equal(ScheduleJobStates.Cancelled, (await Schedule(restarted, "team1").GetJobAsync(SystemActor, JobId("m1")))!.State);
            var team2Task = await TaskState(restarted, "m1", "team2").GetAsync();
            Assert.Equal(BaseNow + 9_000, team2Task.DelayedUntilMs);
            var team2Job = await Schedule(restarted, "team2").GetJobAsync(SystemActor, JobId("m1"));
            Assert.Equal(ScheduleJobStates.Pending, team2Job!.State);
            Assert.Equal(BaseNow + 9_000, team2Job.DueAtMs);
            clock.Set(BaseNow + 9_000);
            var claim = Assert.Single((await Schedule(restarted, "team2").TickAsync(SystemActor, new ScheduleTickRequest { WorkerId = "w1", MaxJobs = 4, LeaseMs = 2_000 })).Claimed);
            await InvokeHandlerAsync("team2", Handler(restarted), claim);
            Assert.Null((await TaskState(restarted, "m1", "team2").GetAsync()).DelayedUntilMs);
            Assert.Equal(ScheduleJobStates.Cancelled, (await Schedule(restarted, "team2").GetJobAsync(SystemActor, JobId("m1")))!.State);
        }
    }
}
