using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Orleans;

namespace DshMossTeam.Host;

public static class AttachmentHttpModule
{
public const string RetiredPath = "/tasks-attachment-tags";
public const int RetiredStatus = 410;
public const int MaxInlineImageBytes = 8 * 1024 * 1024;
private static readonly HashSet<string> InlineImageMimeTypes = new(StringComparer.Ordinal) { "image/png", "image/jpeg", "image/webp", "image/gif" };
private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNameCaseInsensitive = true };

    public static IEndpointRouteBuilder MapAttachmentRoutes(this IEndpointRouteBuilder endpoints, Func<HttpContext, Task<DiscussionActor?>> resolveActor)
    {
        endpoints.MapPost("/v1/teams/{teamId}/attachments", (Func<HttpContext, Task<IResult>>)(async ctx =>
        {
            try
            {
                var teamId = (string)ctx.Request.RouteValues["teamId"]!;
                var actor = await resolveActor(ctx);
                if (actor is null) return Error(AttachmentErrors.Fail("forbidden", 403, "actor required"));
                var body = await JsonSerializer.DeserializeAsync<AttachmentWriteRequest>(ctx.Request.Body, JsonOptions) ?? throw AttachmentErrors.Fail("invalid_attachment", 400, "missing request body");
                var commandId = ctx.Request.Query["commandId"].FirstOrDefault() ?? body.CommandId;
                var attachmentId = ctx.Request.Query["attachmentId"].FirstOrDefault() ?? body.AttachmentId;
                var operation = (body.Operation ?? "").Trim().ToLowerInvariant();
                if (string.IsNullOrWhiteSpace(attachmentId))
                {
                    if (operation is "complete" or "add") throw AttachmentErrors.Fail("invalid_attachment", 400, "attachmentId is required for complete/add");
                    attachmentId = !string.IsNullOrWhiteSpace(commandId) ? "att-" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(teamId + "\n" + commandId))).ToLowerInvariant().Substring(0, 16) : "att-" + Guid.NewGuid().ToString("N");
                }
                if (ctx.Request.Query.TryGetValue("expectedVersion", out var ev) && int.TryParse(ev.FirstOrDefault(), out var expected)) body.ExpectedVersion = expected;
                body.AttachmentId = attachmentId;
                body.CommandId = commandId;
                var grain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, attachmentId));
                var receipt = await grain.WriteAsync(actor, body);
                return Results.Json(WireMeta(receipt.Meta), statusCode: 200);
            }
            catch (Exception ex) { return Handle(ex); }
        }));
        endpoints.MapPatch("/v1/teams/{teamId}/attachments/{attachmentId}/tags", (Func<HttpContext, Task<IResult>>)(async ctx =>
        {
            try
            {
                var teamId = (string)ctx.Request.RouteValues["teamId"]!;
                var attachmentId = (string)ctx.Request.RouteValues["attachmentId"]!;
                var actor = await resolveActor(ctx);
                if (actor is null) return Error(AttachmentErrors.Fail("forbidden", 403, "actor required"));
                var body = await JsonSerializer.DeserializeAsync<AttachmentTagsPatch>(ctx.Request.Body, JsonOptions) ?? throw AttachmentErrors.Fail("invalid_attachment", 400, "missing request body");
                if (string.IsNullOrWhiteSpace(body.CommandId)) body.CommandId = ctx.Request.Query["commandId"].FirstOrDefault();
                var grain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, attachmentId));
                var receipt = await grain.UpdateTagsAsync(actor, body);
                return Results.Json(WireMeta(receipt.Meta), statusCode: 200);
            }
            catch (Exception ex) { return Handle(ex); }
        }));
        endpoints.MapGet("/v1/teams/{teamId}/attachments/tag-suggestions", (Func<HttpContext, Task<IResult>>)(async ctx =>
        {
            try
            {
                var teamId = (string)ctx.Request.RouteValues["teamId"]!;
                var actor = await resolveActor(ctx);
                if (actor is null) return Error(AttachmentErrors.Fail("forbidden", 403, "actor required"));
                var q = ctx.Request.Query["q"].FirstOrDefault();
                var limit = 20;
                if (ctx.Request.Query.TryGetValue("limit", out var raw) && !(int.TryParse(raw.FirstOrDefault(), out limit) && limit is >= 1 and <= 50)) throw AttachmentErrors.Fail("invalid_attachment", 400, "limit must be 1..50");
                var grain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IAttachmentTagGrain>(AttachmentKeys.TagKey(teamId));
                var result = await grain.SuggestAsync(actor, q, limit);
                return Results.Json(new { items = result.Items.Select(t => new { tagId = t.TagId, label = t.Label }), version = result.Version }, statusCode: 200);
            }
            catch (Exception ex) { return Handle(ex); }
        }));
        endpoints.MapGet("/v1/teams/{teamId}/attachments/{attachmentId}", (Func<HttpContext, Task<IResult>>)(async ctx =>
        {
            try
            {
                var teamId = (string)ctx.Request.RouteValues["teamId"]!;
                var attachmentId = (string)ctx.Request.RouteValues["attachmentId"]!;
                var actor = await resolveActor(ctx);
                if (actor is null) return Error(AttachmentErrors.Fail("forbidden", 403, "actor required"));
                var grain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, attachmentId));
                return Results.Json(WireMeta(await grain.GetAsync(actor)), statusCode: 200);
            }
catch (Exception ex) { return Handle(ex); }
}));
endpoints.MapGet("/v1/teams/{teamId}/attachments/{attachmentId}/content", (Func<HttpContext, Task<IResult>>)(async ctx =>
{
try
{
var teamId = (string)ctx.Request.RouteValues["teamId"]!;
var attachmentId = (string)ctx.Request.RouteValues["attachmentId"]!;
var actor = await resolveActor(ctx);
if (actor is null) return Error(AttachmentErrors.Fail("forbidden", 403, "actor required"));
if (!string.Equals(actor.ActorKind, "session", StringComparison.Ordinal)) return Error(AttachmentErrors.Fail("forbidden", 403, "active team session required"));
var grain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, attachmentId));
var meta = await grain.GetAsync(actor);
if (!string.Equals(meta.Status, "ready", StringComparison.Ordinal)) throw AttachmentErrors.Fail("attachment_not_ready", 409, "attachment content is not ready");
var mime = (meta.Mime ?? "").Trim().ToLowerInvariant();
if (!InlineImageMimeTypes.Contains(mime)) throw AttachmentErrors.Fail("unsupported_media_type", 415, "attachment media type is not allowed for inline preview");
if (meta.Size < 0 || meta.Size > MaxInlineImageBytes) throw AttachmentErrors.Fail("attachment_too_large", 413, "attachment exceeds the 8 MiB inline image limit");
if (ctx.Request.Query.TryGetValue("expectedVersion", out var evRaw))
{
if (!int.TryParse(evRaw.FirstOrDefault(), out var expectedVersion)) throw AttachmentErrors.Fail("invalid_attachment", 400, "expectedVersion must be an integer");
if (expectedVersion != meta.Version) throw AttachmentErrors.Fail("version_conflict", 409, "attachment version does not match expectedVersion");
}
if (ctx.Request.Query.TryGetValue("expectedSha256", out var shaRaw))
{
var expectedSha = (shaRaw.FirstOrDefault() ?? "").Trim().ToLowerInvariant();
if (!IsSha256Hex(expectedSha)) throw AttachmentErrors.Fail("invalid_attachment", 400, "expectedSha256 must be a 64 character sha256");
if (!string.Equals(expectedSha, meta.Sha256, StringComparison.OrdinalIgnoreCase)) throw AttachmentErrors.Fail("sha256_conflict", 409, "attachment sha256 does not match expectedSha256");
}
                var grains = ctx.RequestServices.GetRequiredService<IGrainFactory>();
                var registryProvider = ctx.RequestServices.GetRequiredService<TeamRegistryProvider>();
                IAttachmentContentReader reader = new FileAttachmentContentReader(grains, registryProvider);
                var descriptor = await reader.DescribeAsync(teamId, attachmentId, actor, ctx.RequestAborted);
                if (!string.Equals(descriptor.Status, "ready", StringComparison.Ordinal) || descriptor.Version != meta.Version || !string.Equals(descriptor.Sha256, meta.Sha256, StringComparison.OrdinalIgnoreCase) || descriptor.Size != meta.Size || !string.Equals((descriptor.Mime ?? "").Trim().ToLowerInvariant(), mime, StringComparison.Ordinal))
                    throw AttachmentErrors.Fail("attachment_changed", 409, "attachment metadata changed during content read");
                VerifiedAttachmentFile verified;
                try { verified = await reader.PrepareAsync(descriptor, ctx.RequestAborted); }
                catch (Exception ex) when (AttachmentErrors.Find(ex) is { Code: "attachment_missing" }) { throw AttachmentErrors.Fail("invalid_attachment", 400, "attachment blob missing"); }
                catch (Exception ex) when (AttachmentErrors.Find(ex) is { Code: "attachment_integrity_failed" }) { throw AttachmentErrors.Fail("blob_integrity_failed", 409, "attachment blob integrity mismatch"); }
                await using (verified)
                {
                    if (verified.Length != meta.Size || !string.Equals(verified.Sha256, meta.Sha256, StringComparison.OrdinalIgnoreCase)) throw AttachmentErrors.Fail("blob_integrity_failed", 409, "attachment blob integrity mismatch");
                    ctx.Response.Headers["X-Content-Type-Options"] = "nosniff";
                    ctx.Response.Headers["Cache-Control"] = "no-store";
                    ctx.Response.ContentType = mime;
                    ctx.Response.ContentLength = verified.Length;
                    try { await verified.CopyToAsync(ctx.Response.Body, ctx.RequestAborted); }
                    catch (OperationCanceledException) { throw; }
                    catch { ctx.Abort(); throw; }
                }
                return Results.Empty;
}
catch (Exception ex) { return Handle(ex); }
}));
endpoints.MapDelete("/v1/teams/{teamId}/attachments/{attachmentId}", (Func<HttpContext, Task<IResult>>)(async ctx =>
        {
            try
            {
                var teamId = (string)ctx.Request.RouteValues["teamId"]!;
                var attachmentId = (string)ctx.Request.RouteValues["attachmentId"]!;
                var actor = await resolveActor(ctx);
                if (actor is null) return Error(AttachmentErrors.Fail("forbidden", 403, "actor required"));
                var request = new AttachmentDeleteRequest();
                var rawBody = await new StreamReader(ctx.Request.Body, Encoding.UTF8).ReadToEndAsync();
                if (rawBody.Length > 65_536) throw AttachmentErrors.Fail("invalid_attachment", 413, "request body too large");
                if (!string.IsNullOrWhiteSpace(rawBody))
                {
                    if (!ctx.Request.HasJsonContentType()) throw AttachmentErrors.Fail("invalid_attachment", 400, "application/json required");
                    try { request = JsonSerializer.Deserialize<AttachmentDeleteRequest>(rawBody, JsonOptions) ?? new AttachmentDeleteRequest(); }
                    catch (JsonException) { throw AttachmentErrors.Fail("invalid_attachment", 400, "invalid request body"); }
                }
                if (ctx.Request.Query.TryGetValue("expectedVersion", out var ev))
                {
                    if (!int.TryParse(ev.FirstOrDefault(), out var expected)) throw AttachmentErrors.Fail("invalid_attachment", 400, "expectedVersion must be an integer");
                    request.ExpectedVersion = expected;
                }
                var queryCommandId = ctx.Request.Query["commandId"].FirstOrDefault();
                if (!string.IsNullOrWhiteSpace(queryCommandId)) request.CommandId = queryCommandId;
                var grain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey(teamId, attachmentId));
                var result = await grain.DeleteAsync(actor, request);
                return Results.Json(new { ok = result.Ok, attachmentId = result.AttachmentId, status = result.Status, version = result.Version, replayed = result.Replayed, unchanged = result.Unchanged }, statusCode: 200);
            }
            catch (Exception ex) { return Handle(ex); }
        }));
        endpoints.MapMethods(RetiredPath, new[] { "GET", "POST", "PUT", "PATCH", "DELETE" }, (Func<IResult>)(() => Error(AttachmentErrors.Fail("retired", RetiredStatus, "standalone attachment tag library route is retired"))));
        return endpoints;
    }

    private static object WireMeta(AttachmentMeta meta) => new
    {
        attachmentId = meta.AttachmentId,
        taskId = meta.TaskId,
        name = meta.Name,
        mime = meta.Mime,
        size = meta.Size,
        version = meta.Version,
        sha256 = meta.Sha256,
        tags = meta.Tags.Select(t => new { tagId = t.TagId, label = t.Label }).ToList(),
        status = meta.Status,
        createdAt = meta.CreatedAt,
        updatedAt = meta.UpdatedAt,
    };

    private static IResult Error(Exception exception)
    {
        var error = AttachmentErrors.Find(exception) ?? new AttachmentException("invalid_attachment", 400, "invalid attachment request");
        return Results.Json(new
        {
            error = new
            {
                code = error.Code,
                http = error.Http,
                message = error.Message,
                offendingTags = error.OffendingTags.Count > 0 ? error.OffendingTags : null,
                retryable = error.Retryable,
            },
        }, statusCode: error.Http);
    }

    public static (int Http, string Code, bool Retryable) DescribeError(Exception exception)
    {
        var error = AttachmentErrors.Find(exception);
        if (error is not null) return (error.Http, error.Code, error.Retryable);
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is OutboxContractException contract) return (contract.Retryable ? 503 : 409, contract.Code, contract.Retryable);
        }
        return (400, "invalid_attachment", false);
    }

    private static IResult Handle(Exception ex)
    {
        var error = AttachmentErrors.Find(ex);
        if (error is not null) return Error(error);
        if (ex is OutboxContractException contract) return Results.Json(new { error = new { code = contract.Code, http = contract.Retryable ? 503 : 409, message = contract.Message, retryable = contract.Retryable } }, statusCode: contract.Retryable ? 503 : 409);
return Results.Json(new { error = new { code = "invalid_attachment", http = 400, message = "invalid attachment request", retryable = false } }, statusCode: 400);
}

private static bool IsSha256Hex(string value)
{
return value.Length == 64 && value.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));
}
}
