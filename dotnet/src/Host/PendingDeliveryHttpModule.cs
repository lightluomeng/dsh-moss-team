using System.Net;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Orleans;

namespace DshMossTeam.Host;

public static class PendingDeliveryHttpModule
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public static IEndpointRouteBuilder MapDshMossTeamPendingDeliveries(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/v1/teams/{teamId}/pending-deliveries", (Func<HttpContext, Task<IResult>>)ListRequestsAsync);
        endpoints.MapGet("/v1/teams/{teamId}/pending-deliveries/{requestId}", (Func<HttpContext, Task<IResult>>)GetRequestAsync);
        endpoints.MapPost("/v1/teams/{teamId}/pending-deliveries/{requestId}/claim", (Func<HttpContext, Task<IResult>>)ClaimAsync);
        endpoints.MapPost("/v1/teams/{teamId}/pending-deliveries/{requestId}/outcome", (Func<HttpContext, Task<IResult>>)OutcomeAsync);
        endpoints.MapGet("/v1/teams/{teamId}/outbox/pending-deliveries", (Func<HttpContext, Task<IResult>>)ListOutboxPendingAsync);
        endpoints.MapPost("/v1/teams/{teamId}/outbox/dead-letter/{batchId}/requeue", (Func<HttpContext, Task<IResult>>)RequeueDeadLetterAsync);
        return endpoints;
    }

    private static bool IsAdapter(HttpContext ctx)
    {
        if (ctx.Connection.RemoteIpAddress is not null && !IPAddress.IsLoopback(ctx.Connection.RemoteIpAddress)) return false;
        var options = ctx.RequestServices.GetRequiredService<HooksOptions>();
        var header = ctx.Request.Headers.Authorization.ToString();
        if (!header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) return false;
        var token = header["Bearer ".Length..].Trim();
        return TokenUtil.FixedEquals(options.AdapterToken, token);
    }

    private static IDiscussionGrain Discussion(HttpContext ctx, string teamId) =>
        ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IDiscussionGrain>(DiscussionKeys.DiscussionKey(teamId));

    private static (DebugPerfObserver? Perf, long Started) PerfStart(HttpContext ctx)
    {
        var perf = ctx.RequestServices.GetService<DebugPerfObserver>();
        return (perf?.Enabled == true ? perf : null, perf?.Enabled == true ? System.Diagnostics.Stopwatch.GetTimestamp() : 0);
    }

    private static async Task<Dictionary<string, object?>> ReadObjectAsync(HttpContext ctx)
    {
        using var doc = await JsonDocument.ParseAsync(ctx.Request.Body, cancellationToken: ctx.RequestAborted);
        if (doc.RootElement.ValueKind != JsonValueKind.Object) throw new ToolParamException("invalid_request", "请求体必须是对象");
        var map = new Dictionary<string, object?>(StringComparer.Ordinal);
        foreach (var property in doc.RootElement.EnumerateObject()) map[property.Name] = property.Value.Clone();
        return map;
    }

    private static string? StringOf(Dictionary<string, object?> body, string name) =>
        body.TryGetValue(name, out var value) && value is JsonElement element && element.ValueKind == JsonValueKind.String ? element.GetString() : null;

    private static int? IntOf(Dictionary<string, object?> body, string name) =>
        body.TryGetValue(name, out var value) && value is JsonElement element && element.ValueKind == JsonValueKind.Number && element.TryGetInt32(out var number) ? number : null;

    private static Dictionary<string, object?> RequestView(DiscussionRequestState request) => ToolJson.Map(
        ("requestId", request.RequestId), ("requestKey", request.RequestKey), ("kind", request.Kind), ("action", request.Action),
        ("status", request.Status), ("round", request.Round), ("baseRevision", request.BaseRevision), ("attempts", request.Attempts),
        ("deliveryId", request.DeliveryId), ("note", request.Note), ("createdAtMs", request.CreatedAtMs), ("updatedAtMs", request.UpdatedAtMs),
        ("deliveredAtMs", request.DeliveredAtMs), ("consumedAtMs", request.ConsumedAtMs), ("errorCode", request.ErrorCode),
        ("providerMessageId", request.ProviderMessageId), ("cancelledAtMs", request.CancelledAtMs), ("supersededByRequestId", request.SupersededByRequestId));

    private static Dictionary<string, object?> OutcomeView(DiscussionDeliveryOutcome outcome) => ToolJson.Map(
        ("ok", outcome.Ok), ("requestId", outcome.RequestId), ("status", outcome.Status), ("ignored", outcome.Ignored),
        ("retained", outcome.Retained), ("attempts", outcome.Attempts), ("deliveryId", outcome.DeliveryId));

    private static async Task<IResult> ListRequestsAsync(HttpContext ctx)
    {
        if (!IsAdapter(ctx)) return Error(401, "unauthorized", "adapter token required", false, "authority");
        try
        {
            var teamId = (string)ctx.Request.RouteValues["teamId"]!;
            var limit = 50;
            if (ctx.Request.Query.TryGetValue("limit", out var raw) && (!int.TryParse(raw.FirstOrDefault(), out limit) || limit is < 1 or > 100)) throw new ToolParamException("invalid_params", "limit 必须在 1..100 之间");
            var includeFailed = ctx.Request.Query.TryGetValue("includeFailed", out var rawIncludeFailed) && (string.Equals(rawIncludeFailed.FirstOrDefault(), "1", StringComparison.Ordinal) || string.Equals(rawIncludeFailed.FirstOrDefault(), "true", StringComparison.OrdinalIgnoreCase));
            var list = await Discussion(ctx, teamId).ListPendingDeliveriesAsync(DiscussionActor.System(), limit, includeFailed).ConfigureAwait(false);
            return Results.Json(ToolJson.Map(("items", list.Select(RequestView).ToList()), ("count", list.Count), ("serverTimeMs", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())), JsonOptions, statusCode: 200);
        }
        catch (Exception ex) { return FromException(ctx, ex); }
    }

    private static async Task<IResult> GetRequestAsync(HttpContext ctx)
    {
        if (!IsAdapter(ctx)) return Error(401, "unauthorized", "adapter token required", false, "authority");
        try
        {
            var teamId = (string)ctx.Request.RouteValues["teamId"]!;
            var requestId = (string)ctx.Request.RouteValues["requestId"]!;
            var request = await Discussion(ctx, teamId).GetRequestAsync(DiscussionActor.System(), requestId).ConfigureAwait(false);
            return request is null ? Error(404, "not-found", "request not found", false, "not_found") : Results.Json(RequestView(request), JsonOptions, statusCode: 200);
        }
        catch (Exception ex) { return FromException(ctx, ex); }
    }

    private static async Task<IResult> ClaimAsync(HttpContext ctx)
    {
        if (!IsAdapter(ctx)) return Error(401, "unauthorized", "adapter token required", false, "authority");
        var (perf, perfStarted) = PerfStart(ctx);
        try
        {
            var teamId = (string)ctx.Request.RouteValues["teamId"]!;
            var requestId = (string)ctx.Request.RouteValues["requestId"]!;
            var body = await ReadObjectAsync(ctx).ConfigureAwait(false);
            var attempt = IntOf(body, "attempt") ?? throw new ToolParamException("invalid_params", "attempt 必填");
            var deliveryId = StringOf(body, "deliveryId");
            if (string.IsNullOrWhiteSpace(deliveryId)) deliveryId = $"{requestId}:{attempt}";
            var outcome = await Discussion(ctx, teamId).ClaimDeliveryAsync(DiscussionActor.System(), requestId, deliveryId!, attempt).ConfigureAwait(false);
            if (perf is not null) perf.Record("outbox", "delivery-claim", outcome is null ? "not-found" : "ok", System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds, errors: outcome is null ? 1 : 0, retries: attempt - 1);
            return outcome is null ? Error(404, "not-found", "request not found", false, "not_found") : Results.Json(OutcomeView(outcome), JsonOptions, statusCode: 200);
        }
        catch (Exception ex) { if (perf is not null) perf.Record("outbox", "delivery-claim", "error", System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds, errors: 1); return FromException(ctx, ex); }
    }

    private static async Task<IResult> OutcomeAsync(HttpContext ctx)
    {
        if (!IsAdapter(ctx)) return Error(401, "unauthorized", "adapter token required", false, "authority");
        var (perf, perfStarted) = PerfStart(ctx);
        try
        {
            var teamId = (string)ctx.Request.RouteValues["teamId"]!;
            var requestId = (string)ctx.Request.RouteValues["requestId"]!;
            var body = await ReadObjectAsync(ctx).ConfigureAwait(false);
            var update = new DiscussionRequestDeliveryUpdate
            {
                RequestId = requestId, DeliveryId = StringOf(body, "deliveryId"), Attempt = IntOf(body, "attempt") ?? throw new ToolParamException("invalid_params", "attempt 必填"),
                Status = StringOf(body, "status") ?? throw new ToolParamException("invalid_params", "status 必填"), ErrorCode = StringOf(body, "errorCode"),
                Error = StringOf(body, "error"), ProviderMessageId = StringOf(body, "providerMessageId"),
            };
            var outcome = await Discussion(ctx, teamId).RecordDeliveryOutcomeAsync(DiscussionActor.System(), update).ConfigureAwait(false);
            if (perf is not null) perf.Record("outbox", "delivery-outcome", update.Status ?? "unknown", System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds, errors: string.Equals(update.Status, "failed", StringComparison.OrdinalIgnoreCase) ? 1 : 0);
            return Results.Json(OutcomeView(outcome), JsonOptions, statusCode: 200);
        }
        catch (Exception ex) { if (perf is not null) perf.Record("outbox", "delivery-outcome", "error", System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds, errors: 1); return FromException(ctx, ex); }
    }

    private static async Task<IResult> ListOutboxPendingAsync(HttpContext ctx)
    {
        if (!IsAdapter(ctx)) return Error(401, "unauthorized", "adapter token required", false, "authority");
        try
        {
            var teamId = (string)ctx.Request.RouteValues["teamId"]!;
            var pump = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IOutboxPumpGrain>(TeamKeys.OutboxPumpKey(teamId));
            var list = await pump.ListPendingDeliveriesAsync().ConfigureAwait(false);
            var items = list.Select(p => ToolJson.Map(
                ("batchId", p.BatchId), ("sourceGrainKey", p.SourceGrainKey), ("streamId", p.StreamId), ("generation", p.Generation),
                ("attempts", p.Attempts), ("status", p.Status), ("lastErrorCode", p.LastErrorCode), ("lastErrorRetryable", p.LastErrorRetryable),
                ("entryCount", p.Entries.Count), ("eventTypes", p.Entries.Select(e => e.EventType).Distinct(StringComparer.Ordinal).ToList()),
                ("createdAtMs", p.CreatedAtMs), ("updatedAtMs", p.UpdatedAtMs), ("nextAttemptAtMs", p.NextAttemptAtMs))).ToList();
            return Results.Json(ToolJson.Map(("items", items), ("count", items.Count), ("serverTimeMs", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())), JsonOptions, statusCode: 200);
        }
        catch (Exception ex) { return FromException(ctx, ex); }
    }

    private static async Task<IResult> RequeueDeadLetterAsync(HttpContext ctx)
    {
        if (!IsAdapter(ctx)) return Error(401, "unauthorized", "adapter token required", false, "authority");
        var (perf, perfStarted) = PerfStart(ctx);
        try
        {
            var teamId = (string)ctx.Request.RouteValues["teamId"]!;
            var batchId = (string)ctx.Request.RouteValues["batchId"]!;
            var pump = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IOutboxPumpGrain>(TeamKeys.OutboxPumpKey(teamId));
            var requeued = await pump.RequeueDeadLetterAsync(batchId).ConfigureAwait(false);
            if (perf is not null) perf.Record("outbox", "dead-letter-requeue", requeued ? "ok" : "not-found", System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds, errors: requeued ? 0 : 1, retries: 1);
            return Results.Json(ToolJson.Map(("ok", requeued), ("batchId", batchId), ("requeued", requeued)), JsonOptions, statusCode: requeued ? 200 : 404);
        }
        catch (Exception ex) { return FromException(ctx, ex); }
    }

    private static IResult FromException(HttpContext ctx, Exception ex)
    {
        var error = ToolResults.FromException(ex);
        var status = error.Code switch
        {
            "forbidden" or "ROLE_FORBIDDEN" => 403,
            "not-found" or "not_found" or "no-board" or "item-not-found" => 404,
            "too-many-requests" => 429,
            "team-unavailable" or "outbox_backpressure" or "directory_unavailable" or "snapshot_rebuilding" => 503,
            "revision-conflict" or "command-id-conflict" or "round-immutable" or "item-removed" or "stale_leader_epoch" => 409,
            _ => 400,
        };
        return Error(status, error.Code, error.Message, error.Retryable, error.Source);
    }

    private static IResult Error(int status, string code, string message, bool retryable, string source) =>
        Results.Json(ToolJson.Map(("error", ToolJson.Map(("code", code), ("message", message), ("retryable", retryable), ("source", source)))), JsonOptions, statusCode: status);
}
