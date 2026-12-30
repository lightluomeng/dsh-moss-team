using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class PendingDeliveryHttpTests
{
    private const string AdapterToken = "pending-http-adapter-token";

    [Fact]
    public async Task Adapter_pending_delivery_routes_use_a6_claim_outcome_and_a4_pump_inventory()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var options = ws.Options(teams);
        var builder = WebApplication.CreateBuilder();
        builder.Configuration["DshMossTeam:Hooks:AdapterToken"] = AdapterToken;
        var app = HostApp.Build(builder, options, configureServices: services => services.AddDshMossTeamToolFacade(), configureApp: endpoints => endpoints.MapDshMossTeamPendingDeliveries());
        await app.StartAsync();
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        using var client = new HttpClient { BaseAddress = new Uri(address), Timeout = TimeSpan.FromSeconds(10) };
        try
        {
            await TestWorkspace.WaitUntilAsync(async () => (await client.GetAsync("/health/ready")).IsSuccessStatusCode);
            await app.Services.GetRequiredService<TeamCommandService>().BindLeaderAsync("team1", "sess-leader");
            var discussion = app.Services.GetRequiredService<IGrainFactory>().GetGrain<IDiscussionGrain>(DiscussionKeys.DiscussionKey("team1"));
            var requested = await discussion.RequestAsync(DiscussionActor.User("sess-user"), new DiscussionRequestCommand { Action = "prepare-review", RequestKey = "pending-http-1", Note = "please review" });
            Assert.Equal("pending", requested.Request.Status);

            using var unauthorized = await client.GetAsync("/v1/teams/team1/pending-deliveries");
            Assert.Equal(401, (int)unauthorized.StatusCode);

            var list = await GetJsonAsync(client, "/v1/teams/team1/pending-deliveries?limit=10");
            Assert.Equal(1, list.GetProperty("count").GetInt32());
            var item = list.GetProperty("items")[0];
            var requestId = item.GetProperty("requestId").GetString()!;
            Assert.Equal("pending", item.GetProperty("status").GetString());

            var claim = await PostJsonAsync(client, $"/v1/teams/team1/pending-deliveries/{requestId}/claim", new { deliveryId = "delivery-1", attempt = 1 });
            Assert.Equal(200, claim.Status);
            Assert.Equal("pending", claim.Body.GetProperty("status").GetString());
            Assert.False(claim.Body.GetProperty("ignored").GetBoolean());
            Assert.Equal("delivery-1", claim.Body.GetProperty("deliveryId").GetString());

            var outcome = await PostJsonAsync(client, $"/v1/teams/team1/pending-deliveries/{requestId}/outcome", new { deliveryId = "delivery-1", attempt = 1, status = "delivered", providerMessageId = "msg-1" });
            Assert.Equal(200, outcome.Status);
            Assert.Equal("delivered", outcome.Body.GetProperty("status").GetString());
            Assert.False(outcome.Body.GetProperty("ignored").GetBoolean());

            var detail = await GetJsonAsync(client, $"/v1/teams/team1/pending-deliveries/{requestId}");
            Assert.Equal("delivered", detail.GetProperty("status").GetString());
            var after = await GetJsonAsync(client, "/v1/teams/team1/pending-deliveries");
            Assert.Equal(0, after.GetProperty("count").GetInt32());

            var outbox = await GetJsonAsync(client, "/v1/teams/team1/outbox/pending-deliveries");
            Assert.True(outbox.TryGetProperty("items", out var items) && items.ValueKind == JsonValueKind.Array);
            var requeue = await PostJsonAsync(client, "/v1/teams/team1/outbox/dead-letter/missing-batch/requeue", new { });
            Assert.Equal(404, requeue.Status);
        }
        finally
        {
            await app.StopAsync();
            await app.DisposeAsync();
        }
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, object? body)
    {
        var request = new HttpRequestMessage(method, path) { Content = body is null ? null : new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json") };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", AdapterToken);
        return request;
    }

    private static async Task<JsonElement> GetJsonAsync(HttpClient client, string path)
    {
        using var response = await client.SendAsync(Request(HttpMethod.Get, path, null));
        var text = await response.Content.ReadAsStringAsync();
        Assert.True(response.IsSuccessStatusCode, text);
        using var doc = JsonDocument.Parse(text);
        return doc.RootElement.Clone();
    }

    private static async Task<(int Status, JsonElement Body)> PostJsonAsync(HttpClient client, string path, object body)
    {
        using var response = await client.SendAsync(Request(HttpMethod.Post, path, body));
        var text = await response.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(text);
        return ((int)response.StatusCode, doc.RootElement.Clone());
    }
}
