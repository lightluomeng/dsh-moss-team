using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class DelayTimerConsistencyTests
{
    private const string AdapterToken = "delay-consistency-adapter-token";

    private sealed class Client : IAsyncDisposable
    {
        public HostHandle Host { get; }
        private readonly Dictionary<string, string> _tokens = new(StringComparer.Ordinal);

        private Client(HostHandle host) { Host = host; }

        public static async Task<Client> StartAsync(TestWorkspace workspace)
        {
            var root = workspace.Workspace("ws");
            var host = await HostHandle.StartWithConfigAsync(
                workspace,
                new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } },
                builder => builder.Configuration["DshMossTeam:Hooks:AdapterToken"] = AdapterToken,
                configureServices: services => { services.AddDshMossTeamToolFacade(); services.AddDshMossTeamSchedule(options => { options.Enabled = false; options.AutoRegisterPatrol = false; }); });
            await host.WaitReadyAsync();
            await host.Commands.BindLeaderAsync("team1", "sess-leader");
            var client = new Client(host);
            var bindings = new object[] { new { sessionId = "sess-leader", teamId = "team1", role = "leader" } };
            var request = new HttpRequestMessage(HttpMethod.Post, "/v1/bootstrap")
            {
                Content = new StringContent(JsonSerializer.Serialize(new { adapterInstanceId = "delay-tests", bindings }), Encoding.UTF8, "application/json"),
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", AdapterToken);
            using var response = await host.Client.SendAsync(request);
            var body = await response.Content.ReadAsStringAsync();
            Assert.True(response.IsSuccessStatusCode, body);
            using var doc = JsonDocument.Parse(body);
            foreach (var property in doc.RootElement.GetProperty("sessionTokens").EnumerateObject()) client._tokens[property.Name] = property.Value.GetString()!;
            return client;
        }

        public async Task<JsonElement> ToolAsync(string toolName, object args, string? commandId = null)
        {
            var payload = new Dictionary<string, object?> { ["arguments"] = args };
            if (commandId is not null) payload["commandId"] = commandId;
            var request = new HttpRequestMessage(HttpMethod.Post, $"/v1/teams/team1/tools/{toolName}")
            {
                Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json"),
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _tokens["sess-leader"]);
            using var response = await Host.Client.SendAsync(request);
            var text = await response.Content.ReadAsStringAsync();
            Assert.Equal(200, (int)response.StatusCode);
            using var doc = JsonDocument.Parse(text);
            Assert.True(doc.RootElement.TryGetProperty("result", out var result), text);
            ToolSchemaValidator.ValidateResult(toolName, result);
            return result.Clone();
        }

        public IScheduleGrain Schedule() => Host.Grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey("team1"));

        public ValueTask DisposeAsync() => Host.DisposeAsync();
    }

    private static List<(string Code, string? NodeId)> IssuesOf(JsonElement maintain)
        => maintain.GetProperty("data").GetProperty("inconsistencies").EnumerateArray()
            .Select(item => (item.GetProperty("code").GetString() ?? "", item.TryGetProperty("nodeId", out var n) && n.ValueKind == JsonValueKind.String ? n.GetString() : null))
            .ToList();

    [Fact]
    public async Task Delayed_task_with_registered_timer_is_clean_and_a_cancelled_timer_is_reported_with_repair_hint()
    {
        using var ws = new TestWorkspace();
        await using var client = await Client.StartAsync(ws);
        var due = DateTimeOffset.UtcNow.AddHours(2).ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
        var created = await client.ToolAsync("dmt_create", new { title = "延迟任务", weight = 2, kind = "impl", delayedUntil = due }, "cmd-create");
        Assert.True(created.GetProperty("ok").GetBoolean(), created.GetRawText());
        var taskId = created.GetProperty("data").GetProperty("taskId").GetString()!;

        var job = await client.Schedule().GetJobAsync(ScheduleActor.System(), ScheduleKeys.DelayedJobId(taskId));
        Assert.NotNull(job);
        Assert.Equal(ScheduleJobStates.Pending, job!.State);
        Assert.Equal(DateTimeOffset.Parse(due, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AssumeUniversal | System.Globalization.DateTimeStyles.AdjustToUniversal).ToUnixTimeMilliseconds(), job.DueAtMs);

        var healthy = await client.ToolAsync("dmt_board_maintain", new { dryRun = true });
        Assert.DoesNotContain(IssuesOf(healthy), issue => issue.Code.StartsWith("delayed_", StringComparison.Ordinal) || issue.Code == "timer_without_delayed_task");

        var cancelled = await client.Schedule().CancelDelayedTaskAsync(ScheduleActor.System(), new ScheduleDelayedTaskCancelRequest { CommandId = "test-cancel-1", TaskId = taskId, Reason = "test" });
        Assert.True(cancelled is not null);

        var broken = await client.ToolAsync("dmt_board_maintain", new { dryRun = true });
        var issues = IssuesOf(broken);
        var hit = Assert.Single(issues, issue => issue.Code == "delayed_timer_inactive");
        Assert.Equal(taskId, hit.NodeId);
        var message = broken.GetProperty("data").GetProperty("inconsistencies").EnumerateArray()
            .Single(item => item.GetProperty("code").GetString() == "delayed_timer_inactive").GetProperty("message").GetString()!;
        Assert.Contains("任务「延迟任务」", message);
        Assert.Contains("dmt_change", message);
        Assert.Contains("delayedUntil", message);

        var dueAgain = DateTimeOffset.UtcNow.AddHours(3).ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
        var rearm = await client.ToolAsync("dmt_change", new { id = taskId, field = "delayedUntil", value = dueAgain }, "cmd-rearm");
        Assert.True(rearm.GetProperty("ok").GetBoolean(), rearm.GetRawText());
        var rearmedJob = await client.Schedule().GetJobAsync(ScheduleActor.System(), ScheduleKeys.DelayedJobId(taskId));
        Assert.NotNull(rearmedJob);
        Assert.Equal(ScheduleJobStates.Pending, rearmedJob!.State);
        var rearmed = await client.ToolAsync("dmt_board_maintain", new { dryRun = true });
        Assert.DoesNotContain(IssuesOf(rearmed), issue => issue.Code.StartsWith("delayed_", StringComparison.Ordinal) || issue.Code == "timer_without_delayed_task");
    }

    [Fact]
    public async Task Active_delayed_timer_without_a_delayed_task_is_reported()
    {
        using var ws = new TestWorkspace();
        await using var client = await Client.StartAsync(ws);
        var due = DateTimeOffset.UtcNow.AddHours(3);
        var created = await client.ToolAsync("dmt_create", new { title = "普通任务", weight = 2, kind = "impl" }, "cmd-create-2");
        var taskId = created.GetProperty("data").GetProperty("taskId").GetString()!;

        var registered = await client.Schedule().ScheduleDelayedTaskAsync(ScheduleActor.System(), new ScheduleDelayedTaskRequest { CommandId = "test-orphan-register", TaskId = taskId, DelayedUntilMs = due.ToUnixTimeMilliseconds() });
        Assert.True(registered is not null);

        var maintain = await client.ToolAsync("dmt_board_maintain", new { dryRun = true });
        var issues = IssuesOf(maintain);
        var hit = Assert.Single(issues, issue => issue.Code == "timer_without_delayed_task");
        Assert.Equal(taskId, hit.NodeId);
        var message = maintain.GetProperty("data").GetProperty("inconsistencies").EnumerateArray()
            .Single(item => item.GetProperty("code").GetString() == "timer_without_delayed_task").GetProperty("message").GetString()!;
        Assert.Contains(ScheduleKeys.DelayedJobId(taskId), message);
        Assert.Contains("delayedUntil", message);
    }
}
