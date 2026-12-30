using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Host;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class AttachmentOwnerHttpTests
{
    private const string OwnerToken = "owner-attach-secret-0123456789";
    private const string Leader1 = "owner-leader-1";
    private const string Leader2 = "owner-leader-2";
    private const string LeaderNew = "owner-leader-new";
    private const string Member1 = "owner-member-1";
    private const string Reviewer1 = "owner-reviewer-1";

    private static async Task<HostHandle> StartAsync(TestWorkspace ws)
    {
        var hooks = new HooksOptions { PanelToken = "panel-owner-attach", AdminToken = "admin-owner-attach", AdapterToken = "adapter-owner-attach" };
        var teams = new[]
        {
            new TeamRegistration { TeamId = "team1", WorkspaceRoot = ws.Workspace("team1-ws") },
            new TeamRegistration { TeamId = "team2", WorkspaceRoot = ws.Workspace("team2-ws") },
        };
        return await HostHandle.StartAsync(ws, teams, configureApp: app => app.MapDshMossTeamHooks(), configureServices: services =>
        {
            services.AddSingleton(hooks);
            services.AddDshMossTeamHooks(hooks);
            services.AddDshMossTeamToolFacade();
            services.AddSingleton(new HostOperationsOptions { OwnerToken = OwnerToken });
        });
    }

    private static HttpRequestMessage Request(HttpMethod method, string path, string? session, object? body = null, string? token = OwnerToken)
    {
        var req = new HttpRequestMessage(method, path);
        if (token is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (session is not null) req.Headers.Add(C1OwnerTokenAuthenticator.OwnerSessionHeader, session);
        if (body is string raw) req.Content = new StringContent(raw, Encoding.UTF8, "application/json");
        else if (body is not null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return req;
    }

    private static async Task<(int Status, string Body)> SendAsync(HostHandle host, HttpRequestMessage req)
    {
        using var resp = await host.Client.SendAsync(req);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
    }

    private static object UploadBody(string taskId, string text, List<string>? tags, string commandId, int? expectedVersion = null, string operation = "upload") => new
    {
        operation,
        taskId,
        name = "report.txt",
        mime = "text/plain",
        size = Encoding.UTF8.GetByteCount(text),
        contentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(text)),
        tags,
        allowNewTags = true,
        commandId,
        expectedVersion,
    };

    private static string ErrorCode(string body)
    {
        using var doc = JsonDocument.Parse(body);
        return doc.RootElement.GetProperty("error").GetProperty("code").GetString() ?? "";
    }

    private static string[] Labels(string body)
    {
        using var doc = JsonDocument.Parse(body);
        return doc.RootElement.GetProperty("tags").EnumerateArray().Select(t => t.GetProperty("label").GetString() ?? "").ToArray();
    }

    private static int Version(string body)
    {
        using var doc = JsonDocument.Parse(body);
        return doc.RootElement.GetProperty("version").GetInt32();
    }

    private static async Task<(HostHandle Host, long Epoch1, long Epoch2)> BootstrapAsync(TestWorkspace ws)
    {
        var host = await StartAsync(ws);
        await host.WaitReadyAsync();
        var initial1 = await host.Commands.GetTeamStateAsync("team1");
        var leader1 = await host.Commands.BindLeaderWithCasAsync("team1", Leader1, initial1.LeaderEpoch, reason: "owner-attach-test");
        var initial2 = await host.Commands.GetTeamStateAsync("team2");
        var leader2 = await host.Commands.BindLeaderWithCasAsync("team2", Leader2, initial2.LeaderEpoch, reason: "owner-attach-test");
        await host.Commands.UpsertMemberAsync("team1", "dev-1", "Developer One", "member", Member1, "descriptor", null, leader1.LeaderEpoch);
        await host.Commands.UpsertMemberAsync("team1", "rev-1", "Reviewer One", "reviewer", Reviewer1, "descriptor", null, leader1.LeaderEpoch);
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "t1")).InitializeAsync("Owner Attach Task");
        await host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team2", "t2")).InitializeAsync("Owner Attach Task 2");
        return (host, (await host.Commands.GetTeamStateAsync("team1")).LeaderEpoch, (await host.Commands.GetTeamStateAsync("team2")).LeaderEpoch);
    }

    private static async Task SaveLibraryAsync(HostHandle host, long epoch)
    {
        var saved = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/settings/config", Leader1, new { expectedRevision = 0, commandId = "owner-attach-library", expectedLeaderEpoch = epoch, patch = new Dictionary<string, object> { [TeamSettingsPolicy.AttachmentsTagLibraryKey] = "评审,紧急" } }));
        Assert.Equal(200, saved.Status);
    }

    [Fact]
    public async Task Owner_http_flow_uploads_updates_tags_updates_version_deletes_and_reads_back()
    {
        using var ws = new TestWorkspace();
        var (host, epoch1, _) = await BootstrapAsync(ws);
        try
        {
            await SaveLibraryAsync(host, epoch1);
            var upload = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-owner-a", Leader1, UploadBody("t1", "owner-body-v1", new() { "评审", "交付" }, "owner-up-1")));
            Assert.Equal(200, upload.Status);
            Assert.Equal(1, Version(upload.Body));
            Assert.Equal(new[] { "评审", "交付" }, Labels(upload.Body));

            var blocked = await SendAsync(host, Request(HttpMethod.Patch, "/v1/teams/team1/attachments/att-owner-a/tags", Leader1, new { expectedVersion = 1, tags = new[] { "库外标签" }, commandId = "owner-tags-out" }));
            Assert.Equal(422, blocked.Status);
            Assert.Equal("tag_not_allowed", ErrorCode(blocked.Body));
            var afterBlocked = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/attachments/att-owner-a", Leader1));
            Assert.Equal(200, afterBlocked.Status);
            Assert.Equal(1, Version(afterBlocked.Body));
            Assert.Equal(new[] { "评审", "交付" }, Labels(afterBlocked.Body));

            var changed = await SendAsync(host, Request(HttpMethod.Patch, "/v1/teams/team1/attachments/att-owner-a/tags", Leader1, new { expectedVersion = 1, tags = new[] { "紧急" }, commandId = "owner-tags-1" }));
            Assert.Equal(200, changed.Status);
            Assert.Equal(2, Version(changed.Body));
            Assert.Equal(new[] { "紧急" }, Labels(changed.Body));
            var removed = await SendAsync(host, Request(HttpMethod.Patch, "/v1/teams/team1/attachments/att-owner-a/tags", Leader1, new { expectedVersion = 2, tags = Array.Empty<string>(), commandId = "owner-tags-2" }));
            Assert.Equal(200, removed.Status);
            Assert.Equal(3, Version(removed.Body));
            Assert.Empty(Labels(removed.Body));
            var added = await SendAsync(host, Request(HttpMethod.Patch, "/v1/teams/team1/attachments/att-owner-a/tags", Leader1, new { expectedVersion = 3, tags = new[] { "评审" }, commandId = "owner-tags-3" }));
            Assert.Equal(200, added.Status);
            Assert.Equal(4, Version(added.Body));
            Assert.Equal(new[] { "评审" }, Labels(added.Body));

            var newVersion = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-owner-a", Leader1, UploadBody("t1", "owner-body-v2", null, "owner-add-1", expectedVersion: 4, operation: "add")));
            Assert.Equal(200, newVersion.Status);
            Assert.Equal(5, Version(newVersion.Body));
            Assert.Equal(new[] { "评审" }, Labels(newVersion.Body));

            var deleted = await SendAsync(host, Request(HttpMethod.Delete, "/v1/teams/team1/attachments/att-owner-a?teamId=team1&commandId=owner-del-1&expectedVersion=5", Leader1));
            Assert.Equal(200, deleted.Status);
            using (var doc = JsonDocument.Parse(deleted.Body))
            {
                Assert.True(doc.RootElement.GetProperty("ok").GetBoolean());
                Assert.Equal("deleted", doc.RootElement.GetProperty("status").GetString());
                Assert.Equal(6, doc.RootElement.GetProperty("version").GetInt32());
                Assert.False(doc.RootElement.GetProperty("replayed").GetBoolean());
            }
            var readBack = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/attachments/att-owner-a", Leader1));
            Assert.Equal(200, readBack.Status);
            using (var doc = JsonDocument.Parse(readBack.Body))
            {
                Assert.Equal("deleted", doc.RootElement.GetProperty("status").GetString());
                Assert.Equal(6, doc.RootElement.GetProperty("version").GetInt32());
            }
            var replay = await SendAsync(host, Request(HttpMethod.Delete, "/v1/teams/team1/attachments/att-owner-a?teamId=team1&commandId=owner-del-1&expectedVersion=5", Leader1));
            Assert.Equal(200, replay.Status);
            using (var doc = JsonDocument.Parse(replay.Body))
            {
                Assert.Equal("deleted", doc.RootElement.GetProperty("status").GetString());
                Assert.Equal(6, doc.RootElement.GetProperty("version").GetInt32());
                Assert.True(doc.RootElement.GetProperty("replayed").GetBoolean());
            }
            var replayConflict = await SendAsync(host, Request(HttpMethod.Delete, "/v1/teams/team1/attachments/att-owner-a?teamId=team1&commandId=owner-del-1&expectedVersion=6", Leader1));
            Assert.Equal(409, replayConflict.Status);
            Assert.Equal("version_conflict", ErrorCode(replayConflict.Body));
            var badDelete = await SendAsync(host, Request(HttpMethod.Delete, "/v1/teams/team1/attachments/att-owner-a?teamId=team1&commandId=owner-del-bad&expectedVersion=abc", Leader1));
            Assert.Equal(400, badDelete.Status);
        }
        finally
        {
            await host.DisposeAsync();
        }
    }

    [Fact]
    public async Task Attachment_actor_bridge_rejects_unbound_wrong_team_reviewer_user_and_stale_sessions()
    {
        using var ws = new TestWorkspace();
        var (host, epoch1, _) = await BootstrapAsync(ws);
        try
        {
            await SaveLibraryAsync(host, epoch1);
            var first = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-owner-b", Leader1, UploadBody("t1", "owner-body", new() { "评审" }, "owner-b-up-1")));
            Assert.Equal(200, first.Status);
            var before = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/attachments/att-owner-b", Leader1));
            Assert.Equal(200, before.Status);

            var wrongSession = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-wrong", "forged-or-unbound-session", UploadBody("t1", "x", new() { "评审" }, "wrong-up-1")));
            Assert.Equal(403, wrongSession.Status);
            Assert.Equal("forbidden", ErrorCode(wrongSession.Body));
            var wrongSessionTag = await SendAsync(host, Request(HttpMethod.Patch, "/v1/teams/team1/attachments/att-owner-b/tags", "forged-or-unbound-session", new { expectedVersion = 1, tags = new[] { "紧急" }, commandId = "wrong-tag-1" }));
            Assert.Equal(403, wrongSessionTag.Status);
            var wrongSessionDelete = await SendAsync(host, Request(HttpMethod.Delete, "/v1/teams/team1/attachments/att-owner-b?teamId=team1&commandId=wrong-del-1&expectedVersion=1", "forged-or-unbound-session"));
            Assert.Equal(403, wrongSessionDelete.Status);
            var wrongSessionGet = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/attachments/att-wrong", Leader1));
            Assert.Equal(404, wrongSessionGet.Status);
            var unchanged = await SendAsync(host, Request(HttpMethod.Get, "/v1/teams/team1/attachments/att-owner-b", Leader1));
            Assert.Equal(1, Version(unchanged.Body));

            var noSession = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-nosession", null, UploadBody("t1", "x", new() { "评审" }, "nosession-up-1")));
            Assert.Equal(403, noSession.Status);
            var noToken = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-notoken", Leader1, UploadBody("t1", "x", new() { "评审" }, "notoken-up-1"), token: null));
            Assert.Equal(403, noToken.Status);
            var forgedOwnerToken = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-badtoken", Leader1, UploadBody("t1", "x", new() { "评审" }, "badtoken-up-1"), token: "wrong-owner-token"));
            Assert.Equal(403, forgedOwnerToken.Status);

            var wrongTeam = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team2/attachments?teamId=team2&attachmentId=att-cross", Leader1, UploadBody("t2", "x", new() { "评审" }, "cross-up-1")));
            Assert.Equal(403, wrongTeam.Status);
            Assert.Equal("forbidden", ErrorCode(wrongTeam.Body));
            var team2Leader = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team2/attachments?teamId=team2&attachmentId=att-team2", Leader2, UploadBody("t2", "team2-body", new() { "交付" }, "team2-up-1")));
            Assert.Equal(200, team2Leader.Status);

            var reviewer = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-reviewer", Reviewer1, UploadBody("t1", "x", new() { "评审" }, "reviewer-up-1")));
            Assert.Equal(403, reviewer.Status);
            Assert.Equal("forbidden", ErrorCode(reviewer.Body));

            var member = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-member", Member1, UploadBody("t1", "member-body", new() { "紧急" }, "member-up-1")));
            Assert.Equal(403, member.Status);
            Assert.Equal("forbidden", ErrorCode(member.Body));
            var memberDirect = await host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-member-direct")).WriteAsync(DiscussionActor.Session(Member1), new AttachmentWriteRequest
            {
                Operation = "upload", TaskId = "t1", Name = "member.txt", Mime = "text/plain", Size = 11,
                ContentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("member-body")), Tags = new() { "紧急" }, CommandId = "member-direct-up",
            });
            Assert.Equal(new[] { "紧急" }, memberDirect.Meta.Tags.Select(t => t.Label).ToArray());

            var userActor = DiscussionActor.User(Leader1);
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-user-actor"));
            Exception? caught = null;
            try { await grain.WriteAsync(userActor, new AttachmentWriteRequest { Operation = "upload", TaskId = "t1", Name = "x.txt", Mime = "text/plain", Size = 1, ContentBase64 = Convert.ToBase64String(new byte[] { 1 }), Tags = new() { "评审" }, CommandId = "user-actor-up" }); }
            catch (Exception ex) { caught = ex; }
            var userError = AttachmentErrors.Find(caught);
            Assert.NotNull(userError);
            Assert.Equal("forbidden", userError!.Code);
            Assert.Equal(403, userError.Http);

            var takeover = await host.Commands.BindLeaderWithCasAsync("team1", LeaderNew, epoch1, reason: "owner-session-rotation");
            var stale = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-stale", Leader1, UploadBody("t1", "x", new() { "评审" }, "stale-up-1")));
            Assert.Equal(403, stale.Status);
            Assert.Equal("forbidden", ErrorCode(stale.Body));
            var current = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-current", LeaderNew, UploadBody("t1", "current-body", new() { "评审" }, "current-up-1")));
            Assert.Equal(200, current.Status);
            Assert.Equal(takeover.LeaderEpoch, (await host.Commands.GetTeamStateAsync("team1")).LeaderEpoch);
        }
finally
{
await host.DisposeAsync();
}
}

[Fact]
public async Task Inline_image_content_endpoint_enforces_auth_media_size_expected_metadata_and_returns_exact_bytes()
{
using var ws = new TestWorkspace();
var (host, _, _) = await BootstrapAsync(ws);
try
{
async Task<(string Sha, int Version)> UploadImage(string attachmentId, string name, string mime, byte[] bytes, string commandId, string operation = "upload")
{
var body = new
{
operation,
taskId = "t1",
name,
mime,
size = bytes.Length,
contentBase64 = operation == "upload" ? Convert.ToBase64String(bytes) : null,
tags = Array.Empty<string>(),
allowNewTags = true,
commandId,
};
var uploaded = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=" + attachmentId, Leader1, body));
Assert.Equal(200, uploaded.Status);
return (Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant(), Version(uploaded.Body));
}
async Task<(int Status, byte[] Bytes, string Text, string? MediaType, string? Nosniff, string? CacheControl, bool HasDisposition)> GetContent(string path, string? session = Leader1, string? token = OwnerToken)
{
using var request = Request(HttpMethod.Get, path, session, token: token);
using var response = await host.Client.SendAsync(request);
var bytes = await response.Content.ReadAsByteArrayAsync();
var nosniff = response.Headers.TryGetValues("X-Content-Type-Options", out var nosniffValues) ? nosniffValues.Single() : null;
return ((int)response.StatusCode, bytes, Encoding.UTF8.GetString(bytes), response.Content.Headers.ContentType?.MediaType, nosniff, response.Headers.CacheControl?.ToString(), response.Content.Headers.Contains("Content-Disposition"));
}

var png = new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4 };
var jpeg = new byte[] { 0xFF, 0xD8, 0xFF, 0xE0, 5, 6, 7, 8 };
var webp = Encoding.ASCII.GetBytes("RIFF1234WEBPdata");
var gif = Encoding.ASCII.GetBytes("GIF89a-data");
var images = new[]
{
("att-png", "pixel.png", "image/png", png),
("att-jpeg", "pixel.jpg", "image/jpeg", jpeg),
("att-webp", "pixel.webp", "image/webp", webp),
("att-gif", "pixel.gif", "image/gif", gif),
};
var uploaded = new Dictionary<string, (string Sha, int Version, byte[] Bytes, string Mime)>();
foreach (var image in images)
{
var result = await UploadImage(image.Item1, image.Item2, image.Item3, image.Item4, "img-" + image.Item1);
uploaded[image.Item1] = (result.Sha, result.Version, image.Item4, image.Item3);
var fetched = await GetContent($"/v1/teams/team1/attachments/{image.Item1}/content");
Assert.Equal(200, fetched.Status);
Assert.Equal(image.Item4, fetched.Bytes);
Assert.Equal(image.Item3, fetched.MediaType);
Assert.Equal("nosniff", fetched.Nosniff);
Assert.Equal("no-store", fetched.CacheControl);
Assert.False(fetched.HasDisposition);
Assert.DoesNotContain(".moss-team", fetched.Text, StringComparison.OrdinalIgnoreCase);
Assert.DoesNotContain("blobs", fetched.Text, StringComparison.OrdinalIgnoreCase);
Assert.DoesNotContain(ws.Root, fetched.Text, StringComparison.OrdinalIgnoreCase);
}

var pngInfo = uploaded["att-png"];
var expected = await GetContent($"/v1/teams/team1/attachments/att-png/content?expectedVersion={pngInfo.Version}&expectedSha256={pngInfo.Sha}");
Assert.Equal(200, expected.Status);
Assert.Equal(png, expected.Bytes);
var wrongVersion = await GetContent("/v1/teams/team1/attachments/att-png/content?expectedVersion=99");
Assert.Equal(409, wrongVersion.Status);
Assert.Equal("version_conflict", ErrorCode(wrongVersion.Text));
Assert.DoesNotContain(".moss-team", wrongVersion.Text, StringComparison.OrdinalIgnoreCase);
var wrongSha = await GetContent("/v1/teams/team1/attachments/att-png/content?expectedSha256=" + new string('0', 64));
Assert.Equal(409, wrongSha.Status);
Assert.Equal("sha256_conflict", ErrorCode(wrongSha.Text));
var badVersion = await GetContent("/v1/teams/team1/attachments/att-png/content?expectedVersion=abc");
Assert.Equal(400, badVersion.Status);
Assert.Equal("invalid_attachment", ErrorCode(badVersion.Text));
var badSha = await GetContent("/v1/teams/team1/attachments/att-png/content?expectedSha256=not-a-sha");
Assert.Equal(400, badSha.Status);
Assert.Equal("invalid_attachment", ErrorCode(badSha.Text));

var noToken = await GetContent("/v1/teams/team1/attachments/att-png/content", token: null);
Assert.Equal(403, noToken.Status);
Assert.Equal("forbidden", ErrorCode(noToken.Text));
var noSession = await GetContent("/v1/teams/team1/attachments/att-png/content", session: null);
Assert.Equal(403, noSession.Status);
Assert.Equal("forbidden", ErrorCode(noSession.Text));
var wrongTeam = await GetContent("/v1/teams/team1/attachments/att-png/content", session: Leader2);
Assert.Equal(403, wrongTeam.Status);
Assert.Equal("forbidden", ErrorCode(wrongTeam.Text));
Assert.DoesNotContain("iVBOR", wrongTeam.Text);
var forbiddenBytes = await GetContent("/v1/teams/team1/attachments/att-png/content", token: "wrong-owner-token");
Assert.Equal(403, forbiddenBytes.Status);
Assert.Equal("forbidden", ErrorCode(forbiddenBytes.Text));
var missing = await GetContent("/v1/teams/team1/attachments/att-missing/content");
Assert.Equal(404, missing.Status);
Assert.Equal("not_found", ErrorCode(missing.Text));

var pendingUpload = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-pending-img", Leader1, new
{
operation = "init", taskId = "t1", name = "pending.png", mime = "image/png", size = 12, tags = Array.Empty<string>(), allowNewTags = true, commandId = "img-pending-init",
}));
Assert.Equal(200, pendingUpload.Status);
var notReady = await GetContent("/v1/teams/team1/attachments/att-pending-img/content");
Assert.Equal(409, notReady.Status);
Assert.Equal("attachment_not_ready", ErrorCode(notReady.Text));

foreach (var disallowed in new[]
{
("att-svg", "x.svg", "image/svg+xml"),
("att-html", "x.html", "text/html"),
("att-octet", "x.bin", "application/octet-stream"),
("att-text", "x.png", "text/plain"),
})
{
await UploadImage(disallowed.Item1, disallowed.Item2, disallowed.Item3, Encoding.UTF8.GetBytes("<script>alert(1)</script>"), "img-disallow-" + disallowed.Item1);
var rejected = await GetContent($"/v1/teams/team1/attachments/{disallowed.Item1}/content");
Assert.Equal(415, rejected.Status);
Assert.Equal("unsupported_media_type", ErrorCode(rejected.Text));
Assert.DoesNotContain("<script>", rejected.Text, StringComparison.OrdinalIgnoreCase);
}

var oversized = new byte[AttachmentHttpModule.MaxInlineImageBytes + 1];
oversized[0] = 0x89;
await UploadImage("att-huge", "huge.png", "image/png", oversized, "img-huge-upload");
var tooLarge = await GetContent("/v1/teams/team1/attachments/att-huge/content");
Assert.Equal(413, tooLarge.Status);
Assert.Equal("attachment_too_large", ErrorCode(tooLarge.Text));
Assert.DoesNotContain(".moss-team", tooLarge.Text, StringComparison.OrdinalIgnoreCase);
}
finally
{
await host.DisposeAsync();
}
}

    [Fact]
    public async Task Inline_image_content_endpoint_streams_max_size_image_and_maps_tampered_or_missing_files()
    {
        using var ws = new TestWorkspace();
        var (host, _, _) = await BootstrapAsync(ws);
        try
        {
            var bytes = new byte[AttachmentHttpModule.MaxInlineImageBytes];
            new Random(99).NextBytes(bytes);
            bytes[0] = 0x89; bytes[1] = 0x50; bytes[2] = 0x4E; bytes[3] = 0x47;
            var sha = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
            var body = new { operation = "upload", taskId = "t1", name = "big.png", mime = "image/png", size = bytes.Length, contentBase64 = Convert.ToBase64String(bytes), tags = Array.Empty<string>(), allowNewTags = true, commandId = "big-inline-up" };
            var uploaded = await SendAsync(host, Request(HttpMethod.Post, "/v1/teams/team1/attachments?teamId=team1&attachmentId=att-big", Leader1, body));
            Assert.Equal(200, uploaded.Status);
            using (var request = Request(HttpMethod.Get, $"/v1/teams/team1/attachments/att-big/content?expectedVersion=1&expectedSha256={sha}", Leader1))
            using (var response = await host.Client.SendAsync(request))
            {
                Assert.Equal(200, (int)response.StatusCode);
                Assert.Equal("image/png", response.Content.Headers.ContentType?.MediaType);
                Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
                Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
                Assert.Equal(bytes.Length, response.Content.Headers.ContentLength);
                Assert.False(response.Content.Headers.Contains("Content-Disposition"));
                var fetched = await response.Content.ReadAsByteArrayAsync();
                Assert.Equal(bytes.Length, fetched.Length);
                Assert.Equal(sha, Convert.ToHexString(SHA256.HashData(fetched)).ToLowerInvariant());
            }
            var grain = host.Grains.GetGrain<IAttachmentGrain>(AttachmentKeys.AttachmentKey("team1", "att-big"));
            var descriptor = await grain.GetContentDescriptorAsync(DiscussionActor.Session(Leader1));
            var store = new FileAttachmentBlobStore(host.RegistryProvider);
            var physical = store.ResolvePhysicalPath("team1", descriptor.RelativePath, descriptor.ContentRootRelative);
            var tamperedBytes = await File.ReadAllBytesAsync(physical);
            tamperedBytes[1000] ^= 0x01;
            await File.WriteAllBytesAsync(physical, tamperedBytes);
            using (var badRequest = Request(HttpMethod.Get, "/v1/teams/team1/attachments/att-big/content", Leader1))
            using (var badResponse = await host.Client.SendAsync(badRequest))
            {
                var text = await badResponse.Content.ReadAsStringAsync();
                Assert.Equal(409, (int)badResponse.StatusCode);
                Assert.Equal("blob_integrity_failed", ErrorCode(text));
                Assert.DoesNotContain("iVBOR", text);
                Assert.DoesNotContain(ws.Root, text, StringComparison.OrdinalIgnoreCase);
            }
            File.Delete(physical);
            using (var missingRequest = Request(HttpMethod.Get, "/v1/teams/team1/attachments/att-big/content", Leader1))
            using (var missingResponse = await host.Client.SendAsync(missingRequest))
            {
                var text = await missingResponse.Content.ReadAsStringAsync();
                Assert.Equal(400, (int)missingResponse.StatusCode);
                Assert.Equal("invalid_attachment", ErrorCode(text));
                Assert.DoesNotContain("iVBOR", text);
            }
        }
        finally { await host.DisposeAsync(); }
    }
}
