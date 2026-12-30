using System.Net;
using System.Text.RegularExpressions;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Orleans;

namespace DshMossTeam.Host;

public static class HostOpsHttpModule
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };
    private static readonly Regex RouteTeam = new("^/v1/teams/([^/]+)/", RegexOptions.Compiled | RegexOptions.CultureInvariant);

    public static IEndpointRouteBuilder MapHostOpsRoutes(this IEndpointRouteBuilder endpoints)
    {
        var group = endpoints.MapGroup("/v1/teams/{teamId}/ops");
        group.MapGet("/health", (Func<HttpContext, Task<IResult>>)HealthAsync);
        group.MapGet("/inventory", (Func<HttpContext, Task<IResult>>)InventoryAsync);
        group.MapGet("/recovery", (Func<HttpContext, Task<IResult>>)RecoveryAsync);
        group.MapGet("/backups", (Func<HttpContext, Task<IResult>>)BackupsAsync);
        group.MapGet("/exports", (Func<HttpContext, Task<IResult>>)ExportsAsync);
        group.MapPost("/backups", (Func<HttpContext, Task<IResult>>)CreateBackupAsync);
        group.MapPost("/backups/{backupId}/verify", (Func<HttpContext, Task<IResult>>)VerifyBackupAsync);
        group.MapPost("/restores/preview", (Func<HttpContext, Task<IResult>>)PreviewRestoreAsync);
        group.MapPost("/restores/apply", (Func<HttpContext, Task<IResult>>)ApplyRestoreAsync);
        group.MapPost("/exports", (Func<HttpContext, Task<IResult>>)CreateExportAsync);
        group.MapPost("/cleanup", (Func<HttpContext, Task<IResult>>)CleanupAsync);
        return endpoints;
    }

    private static bool IsLoopback(HttpContext ctx)
    {
        var ip = ctx.Connection.RemoteIpAddress;
        return ip is not null && IPAddress.IsLoopback(ip);
    }

    private static async Task<(HostOwnerPrincipal? Owner, IResult? Error)> OwnerAsync(HttpContext ctx)
    {
        if (!IsLoopback(ctx)) return (null, OpsError("loopback_required", "仅允许回环地址访问", false, 403));
        var auth = ctx.RequestServices.GetService<IHostOwnerAuthenticator>();
        if (auth is null) return (null, OpsError("owner_auth_unavailable", "owner authentication unavailable", false, 401));
        var owner = await auth.AuthenticateAsync(ctx, ctx.RequestAborted).ConfigureAwait(false);
        if (owner is null || string.IsNullOrWhiteSpace(owner.OwnerSessionId)) return (null, OpsError("owner_auth_unavailable", "owner authentication required", false, 401));
        return (owner, null);
    }

    private static bool TryTeam(HttpContext ctx, out string teamId)
    {
        teamId = (string)(ctx.Request.RouteValues["teamId"] ?? "");
        try { teamId = TeamPathPolicy.ValidateTeamId(teamId); return true; }
        catch { return false; }
    }

    private static IResult OpsError(string code, string message, bool retryable, int status = 400, long? retryAfterMs = null)
    {
        var error = new Dictionary<string, object?> { ["code"] = code, ["message"] = message, ["retryable"] = retryable };
        if (retryAfterMs.HasValue) error["retryAfterMs"] = retryAfterMs.Value;
        return Results.Json(new Dictionary<string, object?> { ["error"] = error }, JsonOptions, statusCode: status);
    }

    private static IResult AuditSinkFailed(bool executed, string? targetId, string? idempotencyKey, string requestId)
    {
        var error = new Dictionary<string, object?>
        {
            ["code"] = "audit_sink_failed", ["httpStatus"] = 503, ["retryable"] = true, ["executed"] = executed,
            ["targetId"] = targetId, ["idempotencyKey"] = idempotencyKey, ["requestId"] = requestId, ["message"] = "ops audit sink unavailable",
        };
        return Results.Json(new Dictionary<string, object?> { ["error"] = error }, JsonOptions, statusCode: 503);
    }

    private static IResult FromOps(TeamOpsException ex, string? requestId = null, bool? executed = null)
    {
        var status = ex.HttpStatus <= 0 ? 400 : ex.HttpStatus;
        var message = ex.Code switch
        {
            "restore_confirm_required" => "restore requires explicit confirm",
            "restore_team_mismatch" => "confirmTeamId mismatch",
            "restore_blocked" => "backup core validation failed",
            "restore_rollback_failed" => "restore failed and rollback could not be confirmed",
            "restore_security_invalidation_failed" => "restore security invalidation failed; team is blocked for reconciliation",
            "restore_deactivation_failed" => "grain deactivation failed before restore",
            "restore_drain_timeout" => "in-flight operations did not drain",
            "restore_in_progress" => "restore is not committed",
            "backup_exists" => "backup already exists",
            "export_idempotency_conflict" => "commandId reused with different export request",
            "export_in_progress" => "export job is leased by another worker",
            "export_capacity" => "export capacity reached",
            "invalid_backup_id" => "invalid backupId",
            "invalid_export_id" => "invalid exportId",
            "invalid_command_id" => "invalid commandId",
            "invalid_material_ref" => "invalid material refId",
            "unsafe_path" => "unsafe path",
            "unknown_team" => "unknown team",
            _ => "operation rejected: " + ex.Code,
        };
        if (requestId is not null && ex.Code == "audit_sink_failed") return AuditSinkFailed(ex.HttpStatus == 500 ? true : false, null, null, requestId);
        if (executed.HasValue)
        {
            var error = new Dictionary<string, object?> { ["code"] = ex.Code, ["message"] = message, ["retryable"] = ex.Retryable, ["executed"] = executed.Value };
            if (ex.Retryable) error["retryAfterMs"] = 1000;
            return Results.Json(new Dictionary<string, object?> { ["error"] = error }, JsonOptions, statusCode: status);
        }
        return OpsError(ex.Code, message, ex.Retryable, status, ex.Retryable ? 1000 : null);
    }

    private static IResult FromException(Exception ex, string? requestId = null)
    {
        if (ex is TeamOpsException ops) return FromOps(ops, requestId);
        return OpsError("ops_failed", "operation failed", true, 500, 1000);
    }

    private static async Task<Dictionary<string, JsonElement>?> ReadBodyAsync(HttpContext ctx)
    {
        try
        {
            using var doc = await JsonDocument.ParseAsync(ctx.Request.Body, cancellationToken: ctx.RequestAborted).ConfigureAwait(false);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return null;
            return doc.RootElement.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.Clone(), StringComparer.Ordinal);
        }
        catch { return null; }
    }

    private static string? Str(Dictionary<string, JsonElement> body, string name) =>
        body.TryGetValue(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    private static bool? Bool(Dictionary<string, JsonElement> body, string name) =>
        body.TryGetValue(name, out var v) && v.ValueKind is JsonValueKind.True or JsonValueKind.False ? v.GetBoolean() : null;
    private static int? Int(Dictionary<string, JsonElement> body, string name) =>
        body.TryGetValue(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n) ? n : null;
    private static long? Long(Dictionary<string, JsonElement> body, string name) =>
        body.TryGetValue(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n) ? n : null;
    private static List<string>? StrList(Dictionary<string, JsonElement> body, string name)
    {
        if (!body.TryGetValue(name, out var v)) return null;
        if (v.ValueKind != JsonValueKind.Array) throw new TeamOpsException("invalid_request", "invalid list", 400);
        var list = new List<string>();
        foreach (var item in v.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) throw new TeamOpsException("invalid_request", "invalid list item", 400);
            list.Add(item.GetString()!);
        }
        return list;
    }

    private static bool Unknown(Dictionary<string, JsonElement> body, params string[] allowed) => body.Keys.Any(k => !allowed.Contains(k, StringComparer.Ordinal));
    private static string RequestId() => "ops-" + Guid.NewGuid().ToString("N");

    private sealed class MutationScope
    {
        public required HostOpsAuditor Auditor { get; init; }
        public HostOwnerPrincipal? Owner { get; init; }
        public required string TeamId { get; init; }
        public required string Op { get; init; }
        public required string RequestId { get; init; }
        public string? TargetId { get; set; }
        public string? IdempotencyKey { get; set; }
        public long StartedAtMs { get; init; } = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        public async Task<IResult> RejectAsync(string code, int status, string? message = null, bool retryable = false)
        {
            var ok = await Auditor.RecordAsync(Owner, TeamId, Op, RequestId, TargetId, "pre", RequestId + ".pre", "denied", "deny", code, StartedAtMs, null, null, null, IdempotencyKey, CancellationToken.None).ConfigureAwait(false);
            return ok ? OpsError(code, message ?? "request rejected", retryable, status) : AuditSinkFailed(false, TargetId, IdempotencyKey, RequestId);
        }

        public async Task<IResult?> BeginAsync()
        {
            var ok = await Auditor.RecordAsync(Owner, TeamId, Op, RequestId, TargetId, "pre", RequestId + ".pre", "pending", "allow", null, StartedAtMs, null, null, null, IdempotencyKey, CancellationToken.None).ConfigureAwait(false);
            return ok ? null : AuditSinkFailed(false, TargetId, IdempotencyKey, RequestId);
        }

        public async Task<IResult> CompleteAsync(IResult success, bool executed, int? itemCount = null, long? sizeBytes = null)
        {
            var ok = await Auditor.RecordAsync(Owner, TeamId, Op, RequestId, TargetId, "post", RequestId + ".post", "ok", "allow", null, StartedAtMs, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), itemCount, sizeBytes, IdempotencyKey, CancellationToken.None).ConfigureAwait(false);
            return ok ? success : AuditSinkFailed(executed, TargetId, IdempotencyKey, RequestId);
        }

        public async Task<IResult> FailAsync(IResult error, string code, bool executed)
        {
            var ok = await Auditor.RecordAsync(Owner, TeamId, Op, RequestId, TargetId, "post", RequestId + ".post", "error", "error", code, StartedAtMs, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), null, null, IdempotencyKey, CancellationToken.None).ConfigureAwait(false);
            return ok ? error : AuditSinkFailed(executed, TargetId, IdempotencyKey, RequestId);
        }
    }

    private static async Task<IResult> UnauthorizedMutationAsync(HttpContext ctx, string teamId, string op, string requestId, string errorCode)
    {
        var auditor = ctx.RequestServices.GetRequiredService<HostOpsAuditor>();
        var ok = await auditor.RecordAsync(null, string.IsNullOrWhiteSpace(teamId) ? "-" : teamId, op, requestId, null, "pre", requestId + ".pre", "denied", "deny", errorCode, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), null, null, null, null, CancellationToken.None).ConfigureAwait(false);
        return ok ? OpsError(errorCode, "owner authentication required", false, errorCode == "loopback_required" ? 403 : 401) : AuditSinkFailed(false, null, null, requestId);
    }

    private static async Task<IResult> ReadOwnerAsync(HttpContext ctx, Func<IServiceProvider, Task<IResult>> action)
    {
        var (owner, error) = await OwnerAsync(ctx);
        if (error is not null) return error;
        return await action(ctx.RequestServices).ConfigureAwait(false);
    }

    private static object ManifestSummary(TeamOpsBackupManifest m) => new
    {
        backupId = m.BackupId, teamId = m.TeamId, createdAtMs = m.CreatedAtMs, dbSchemaVersion = m.DbSchemaVersion, incarnation = m.Incarnation,
        sourceAuthoritySeq = m.SourceAuthoritySeq, leaderEpoch = m.LeaderEpoch, grainRows = m.GrainRows, fileCount = m.Files.Count,
        totalBytes = m.Files.Sum(f => f.Bytes), materials = m.Materials.Select(x => new { refId = x.RefId, strategy = x.Strategy, bytes = x.Bytes, sha256 = x.Sha256, required = x.Required }).ToList(), includesOutboxLedgerProof = m.IncludesOutboxLedgerProof,
    };

    private static object RecoveryView(TeamOpsRecoveryState s) => new
    {
        teamId = s.TeamId, incarnation = s.Incarnation, previousIncarnation = s.PreviousIncarnation, backupId = s.BackupId, restoredAtMs = s.RestoredAtMs,
        degradedMaterials = s.DegradedMaterials, materialWarnings = s.MaterialWarnings, phase = s.Phase, tokensInvalidated = s.TokensInvalidated,
        snapshotRequired = s.SnapshotRequired, tokensInvalidBeforeMs = s.TokensInvalidBeforeMs, authorityCacheInvalidBeforeMs = s.AuthorityCacheInvalidBeforeMs,
    };

    private static object HealthView(TeamOpsHealth h) => new
    {
        teamId = h.TeamId, status = h.Status, code = h.Code, retryable = h.Retryable, coreReady = h.CoreReady, degraded = h.Degraded, reason = h.Reason,
        backupBarrierActive = h.BackupBarrierActive, legacyBoardDetected = h.LegacyBoardDetected, schemaVersion = h.SchemaVersion, incarnation = h.Incarnation,
        recovery = h.Recovery is null ? null : RecoveryView(h.Recovery),
    };

    private static object ExportView(TeamOpsExportJob j) => new
    {
        exportId = j.ExportId, teamId = j.TeamId, commandId = j.CommandId, format = j.Format, state = j.State, attempts = j.Attempts, maxAttempts = j.MaxAttempts,
        maxRows = j.MaxRows, maxBytes = j.MaxBytes, rowCount = j.RowCount, bytes = j.Bytes, sha256 = j.Sha256, errorCode = j.ErrorCode, retryable = j.Retryable,
        createdAtMs = j.CreatedAtMs, updatedAtMs = j.UpdatedAtMs, nextAttemptAtMs = j.NextAttemptAtMs, completedAtMs = j.CompletedAtMs, restricted = true, source = "inventory-summary-only",
    };

    private static async Task<IResult> HealthAsync(HttpContext ctx)
    {
        var (owner, error) = await OwnerAsync(ctx);
        if (error is not null) return error;
        if (!TryTeam(ctx, out var teamId)) return OpsError("invalid_team", "invalid teamId", false, 400);
        try { return Results.Json(HealthView(await ctx.RequestServices.GetRequiredService<TeamOpsService>().GetOpsHealthAsync(teamId, ctx.RequestAborted)), JsonOptions); }
        catch (Exception ex) { return FromException(ex); }
    }

    private static async Task<IResult> InventoryAsync(HttpContext ctx)
    {
        var (owner, error) = await OwnerAsync(ctx);
        if (error is not null) return error;
        if (!TryTeam(ctx, out var teamId)) return OpsError("invalid_team", "invalid teamId", false, 400);
        try { return Results.Json(await ctx.RequestServices.GetRequiredService<TeamOpsService>().GetInventoryAsync(teamId, ctx.RequestAborted), JsonOptions); }
        catch (Exception ex) { return FromException(ex); }
    }

    private static async Task<IResult> RecoveryAsync(HttpContext ctx)
    {
        var (owner, error) = await OwnerAsync(ctx);
        if (error is not null) return error;
        if (!TryTeam(ctx, out var teamId)) return OpsError("invalid_team", "invalid teamId", false, 400);
        try
        {
            var state = await ctx.RequestServices.GetRequiredService<TeamOpsService>().GetRecoveryStateAsync(teamId, ctx.RequestAborted);
            return state is null ? OpsError("recovery_not_available", "no recovery state recorded", false, 404) : Results.Json(RecoveryView(state), JsonOptions);
        }
        catch (Exception ex) { return FromException(ex); }
    }

    private static async Task<IResult> BackupsAsync(HttpContext ctx)
    {
        var (owner, error) = await OwnerAsync(ctx);
        if (error is not null) return error;
        if (!TryTeam(ctx, out var teamId)) return OpsError("invalid_team", "invalid teamId", false, 400);
        try
        {
            var list = await ctx.RequestServices.GetRequiredService<TeamOpsService>().ListBackupsAsync(teamId, ctx.RequestAborted);
            return Results.Json(new { items = list.Select(b => new { backupId = b.BackupId, teamId = b.TeamId, createdAtMs = b.CreatedAtMs, dbSchemaVersion = b.DbSchemaVersion, incarnation = b.Incarnation, sourceAuthoritySeq = b.SourceAuthoritySeq, fileCount = b.FileCount, totalBytes = b.TotalBytes }).ToList(), count = list.Count }, JsonOptions);
        }
        catch (Exception ex) { return FromException(ex); }
    }

    private static async Task<IResult> ExportsAsync(HttpContext ctx)
    {
        var (owner, error) = await OwnerAsync(ctx);
        if (error is not null) return error;
        if (!TryTeam(ctx, out var teamId)) return OpsError("invalid_team", "invalid teamId", false, 400);
        try
        {
            var list = await ctx.RequestServices.GetRequiredService<TeamOpsService>().ListExportsAsync(teamId, ctx.RequestAborted);
            return Results.Json(new { items = list.Select(ExportView).ToList(), count = list.Count }, JsonOptions);
        }
        catch (Exception ex) { return FromException(ex); }
    }

    private static async Task<IResult> CreateBackupAsync(HttpContext ctx)
    {
        var requestId = RequestId();
        var (owner, authError) = await OwnerAsync(ctx);
        var teamValid = TryTeam(ctx, out var teamId);
        if (authError is not null) return await UnauthorizedMutationAsync(ctx, teamId, "backup.create", requestId, IsLoopback(ctx) ? "owner_auth_unavailable" : "loopback_required");
        var scope = new MutationScope { Auditor = ctx.RequestServices.GetRequiredService<HostOpsAuditor>(), Owner = owner, TeamId = teamId, Op = "backup.create", RequestId = requestId };
        if (!teamValid) return await scope.RejectAsync("invalid_team", 400);
        var body = await ReadBodyAsync(ctx);
        if (body is null || Unknown(body, "backupId", "reason", "materials")) return await scope.RejectAsync("invalid_request", 400);
        var backupIdRaw = Str(body, "backupId");
        string backupId;
        try { backupId = OpsSafePath.ValidateSafeId(backupIdRaw, "invalid_backup_id"); } catch { return await scope.RejectAsync("invalid_backup_id", 400); }
        scope.TargetId = backupId; scope.IdempotencyKey = backupId;
        try
        {
            var existing = await ctx.RequestServices.GetRequiredService<TeamOpsService>().ListBackupsAsync(teamId, ctx.RequestAborted);
            if (existing.Any(b => b.BackupId == backupId)) return await scope.RejectAsync("backup_exists", 409);
            var materials = new List<TeamOpsMaterialDeclaration>();
            if (body.TryGetValue("materials", out var mats))
            {
                if (mats.ValueKind != JsonValueKind.Array) return await scope.RejectAsync("invalid_request", 400);
                foreach (var item in mats.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.Object || item.EnumerateObject().Any(p => p.Name is not ("refId" or "relativePath" or "copyIntoBackup" or "required"))) return await scope.RejectAsync("invalid_request", 400);
                    var refId = item.TryGetProperty("refId", out var r) && r.ValueKind == JsonValueKind.String ? r.GetString() : null;
                    var rel = item.TryGetProperty("relativePath", out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
                    if (refId is null || rel is null) return await scope.RejectAsync("invalid_request", 400);
                    materials.Add(new TeamOpsMaterialDeclaration { RefId = refId, RelativePath = rel, CopyIntoBackup = item.TryGetProperty("copyIntoBackup", out var c) && c.ValueKind == JsonValueKind.True, Required = item.TryGetProperty("required", out var q) && q.ValueKind == JsonValueKind.True });
                }
            }
            var reason = Str(body, "reason");
            var pre = await scope.BeginAsync(); if (pre is not null) return pre;
            try
            {
                var manifest = await ctx.RequestServices.GetRequiredService<TeamOpsService>().CreateBackupAsync(teamId, new TeamOpsBackupRequest { BackupId = backupId, Reason = reason, Materials = materials }, ctx.RequestAborted);
                return await scope.CompleteAsync(Results.Json(new { ok = true, backup = ManifestSummary(manifest), executed = true }, JsonOptions), true, 1, manifest.Files.Sum(f => f.Bytes));
            }
            catch (TeamOpsException ex) { return await scope.FailAsync(FromOps(ex, requestId), ex.Code, false); }
            catch (Exception) { return await scope.FailAsync(OpsError("ops_failed", "backup failed", true, 500), "ops_failed", false); }
        }
        catch (TeamOpsException ex) { return await scope.RejectAsync(ex.Code, ex.HttpStatus <= 0 ? 400 : ex.HttpStatus, null, ex.Retryable); }
    }

    private static async Task<IResult> VerifyBackupAsync(HttpContext ctx)
    {
        var requestId = RequestId();
        var (owner, authError) = await OwnerAsync(ctx);
        var teamValid = TryTeam(ctx, out var teamId);
        if (authError is not null) return await UnauthorizedMutationAsync(ctx, teamId, "backup.verify", requestId, IsLoopback(ctx) ? "owner_auth_unavailable" : "loopback_required");
        var scope = new MutationScope { Auditor = ctx.RequestServices.GetRequiredService<HostOpsAuditor>(), Owner = owner, TeamId = teamId, Op = "backup.verify", RequestId = requestId };
        if (!teamValid) return await scope.RejectAsync("invalid_team", 400);
        string backupId;
        try { backupId = OpsSafePath.ValidateSafeId((string)(ctx.Request.RouteValues["backupId"] ?? ""), "invalid_backup_id"); } catch { return await scope.RejectAsync("invalid_backup_id", 400); }
        scope.TargetId = backupId;
        var pre = await scope.BeginAsync(); if (pre is not null) return pre;
        try
        {
            var v = await ctx.RequestServices.GetRequiredService<TeamOpsService>().VerifyBackupAsync(teamId, backupId, ctx.RequestAborted);
            var result = Results.Json(new { ok = v.Ok, coreValid = v.CoreValid, degraded = v.Degraded, state = v.State, errors = v.Errors, warnings = v.Warnings, missingMaterialRefs = v.MissingMaterialRefs, manifest = v.Manifest is null ? null : ManifestSummary(v.Manifest), executed = false }, JsonOptions);
            return await scope.CompleteAsync(result, false, 1, null);
        }
        catch (TeamOpsException ex) { return await scope.FailAsync(FromOps(ex, requestId), ex.Code, false); }
        catch (Exception) { return await scope.FailAsync(OpsError("ops_failed", "verify failed", true, 500), "ops_failed", false); }
    }

    private static async Task<IResult> PreviewRestoreAsync(HttpContext ctx)
    {
        var requestId = RequestId();
        var (owner, authError) = await OwnerAsync(ctx);
        var teamValid = TryTeam(ctx, out var teamId);
        if (authError is not null) return await UnauthorizedMutationAsync(ctx, teamId, "restore.preview", requestId, IsLoopback(ctx) ? "owner_auth_unavailable" : "loopback_required");
        var scope = new MutationScope { Auditor = ctx.RequestServices.GetRequiredService<HostOpsAuditor>(), Owner = owner, TeamId = teamId, Op = "restore.preview", RequestId = requestId };
        if (!teamValid) return await scope.RejectAsync("invalid_team", 400);
        var body = await ReadBodyAsync(ctx);
        if (body is null || Unknown(body, "backupId")) return await scope.RejectAsync("invalid_request", 400);
        string backupId;
        try { backupId = OpsSafePath.ValidateSafeId(Str(body, "backupId"), "invalid_backup_id"); } catch { return await scope.RejectAsync("invalid_backup_id", 400); }
        scope.TargetId = backupId; scope.IdempotencyKey = backupId;
        var pre = await scope.BeginAsync(); if (pre is not null) return pre;
        try
        {
            var p = await ctx.RequestServices.GetRequiredService<TeamOpsService>().PreviewRestoreAsync(teamId, backupId, ctx.RequestAborted);
            var result = Results.Json(new { ok = p.CanApply, backupId = p.BackupId, teamId = p.TeamId, canApply = p.CanApply, coreValid = p.CoreValid, degraded = p.Degraded, state = p.State, proposedIncarnation = p.ProposedIncarnation, currentIncarnation = p.CurrentIncarnation, errors = p.Errors, warnings = p.Warnings, executed = false }, JsonOptions);
            return await scope.CompleteAsync(result, false, 1, null);
        }
        catch (TeamOpsException ex) { return await scope.FailAsync(FromOps(ex, requestId), ex.Code, false); }
        catch (Exception) { return await scope.FailAsync(OpsError("ops_failed", "preview failed", true, 500), "ops_failed", false); }
    }

    private static async Task<IResult> ApplyRestoreAsync(HttpContext ctx)
    {
        var requestId = RequestId();
        var (owner, authError) = await OwnerAsync(ctx);
        var teamValid = TryTeam(ctx, out var teamId);
        if (authError is not null) return await UnauthorizedMutationAsync(ctx, teamId, "restore.apply", requestId, IsLoopback(ctx) ? "owner_auth_unavailable" : "loopback_required");
        var scope = new MutationScope { Auditor = ctx.RequestServices.GetRequiredService<HostOpsAuditor>(), Owner = owner, TeamId = teamId, Op = "restore.apply", RequestId = requestId };
        if (!teamValid) return await scope.RejectAsync("invalid_team", 400);
        var body = await ReadBodyAsync(ctx);
        if (body is null || Unknown(body, "backupId", "confirm", "confirmTeamId")) return await scope.RejectAsync("invalid_request", 400);
        string backupId;
        try { backupId = OpsSafePath.ValidateSafeId(Str(body, "backupId"), "invalid_backup_id"); } catch { return await scope.RejectAsync("invalid_backup_id", 400); }
        scope.TargetId = backupId; scope.IdempotencyKey = backupId;
        var confirm = Bool(body, "confirm");
        if (confirm != true) return await scope.RejectAsync("restore_confirm_required", 400);
        var confirmTeamId = Str(body, "confirmTeamId");
        if (confirmTeamId is not null && !string.Equals(confirmTeamId, teamId, StringComparison.Ordinal)) return await scope.RejectAsync("restore_team_mismatch", 400);
        try
        {
            var ops = ctx.RequestServices.GetRequiredService<TeamOpsService>();
            var coordinator = ctx.RequestServices.GetRequiredService<HostOperationsCoordinator>();
            if (coordinator.IsBlocked(teamId))
            {
                var preBlocked = await scope.BeginAsync(); if (preBlocked is not null) return preBlocked;
                try
                {
                    var execution = await ctx.RequestServices.GetRequiredService<HostRestoreOrchestrator>().ApplyAsync(teamId, backupId, true, confirmTeamId, ctx.RequestAborted);
                    var rec = execution.Recovery!;
                    var recovered = Results.Json(new { ok = true, alreadyApplied = true, recovered = true, executed = true, backupId, teamId, incarnation = rec.Incarnation, previousIncarnation = rec.PreviousIncarnation, degraded = rec.DegradedMaterials, state = rec.DegradedMaterials ? "degraded-materials" : "restored", tokensInvalidated = true, snapshotRequired = true }, JsonOptions);
                    return await scope.CompleteAsync(recovered, true, 1, null);
                }
                catch (TeamOpsException ex) { return await scope.FailAsync(FromOps(ex, requestId, true), ex.Code, true); }
                catch (Exception) { return await scope.FailAsync(OpsError("restore_security_invalidation_failed", "restore security invalidation failed", true, 503), "restore_security_invalidation_failed", true); }
            }
            var recovery = await ops.GetRecoveryStateAsync(teamId, ctx.RequestAborted);
            if (recovery is not null && !string.Equals(recovery.Phase, "active", StringComparison.Ordinal))
                return await scope.RejectAsync(recovery.Phase == "rollback_failed" ? "restore_rollback_failed" : "restore_in_progress", recovery.Phase == "rollback_failed" ? 503 : 409);
            if (recovery is not null && string.Equals(recovery.Phase, "active", StringComparison.Ordinal) && string.Equals(recovery.BackupId, backupId, StringComparison.Ordinal))
            {
                var preAlready = await scope.BeginAsync(); if (preAlready is not null) return preAlready;
                var already = Results.Json(new { ok = true, alreadyApplied = true, executed = false, backupId, teamId, incarnation = recovery.Incarnation, previousIncarnation = recovery.PreviousIncarnation, degraded = recovery.DegradedMaterials, state = recovery.DegradedMaterials ? "degraded-materials" : "restored", snapshotRequired = true, recovered = true }, JsonOptions);
                return await scope.CompleteAsync(already, false, 1, null);
            }
            var pre = await scope.BeginAsync(); if (pre is not null) return pre;
            try
            {
                var orchestrator = ctx.RequestServices.GetRequiredService<HostRestoreOrchestrator>();
                var execution = await orchestrator.ApplyAsync(teamId, backupId, true, confirmTeamId, ctx.RequestAborted);
                if (execution.AlreadyApplied)
                {
                    var rec = execution.Recovery!;
                    var bodyResult = Results.Json(new { ok = true, alreadyApplied = true, recovered = execution.RecoveredInvalidation, executed = execution.RecoveredInvalidation, backupId, teamId, incarnation = rec.Incarnation, previousIncarnation = rec.PreviousIncarnation, degraded = rec.DegradedMaterials, state = rec.DegradedMaterials ? "degraded-materials" : "restored", tokensInvalidated = execution.RecoveredInvalidation ? true : (bool?)null, snapshotRequired = true }, JsonOptions);
                    return await scope.CompleteAsync(bodyResult, execution.RecoveredInvalidation, 1, null);
                }
                var r = execution.Result!;
                var okResult = Results.Json(new { ok = true, applied = r.Applied, backupId = r.BackupId, teamId = r.TeamId, incarnation = r.Incarnation, previousIncarnation = r.PreviousIncarnation, degraded = r.Degraded, state = r.State, tokensInvalidated = r.TokensInvalidated, snapshotRequired = r.SnapshotRequired, warnings = r.Warnings, executed = true }, JsonOptions);
                return await scope.CompleteAsync(okResult, true, 1, null);
            }
            catch (TeamOpsException ex)
            {
                var executed = ex.Code is "restore_rollback_failed" or "restore_failed" or "restore_security_invalidation_failed";
                return await scope.FailAsync(FromOps(ex, requestId, executed), ex.Code, executed);
            }
            catch (Exception) { return await scope.FailAsync(OpsError("restore_failed", "restore failed", true, 500), "restore_failed", true); }
        }
        catch (TeamOpsException ex) { return await scope.RejectAsync(ex.Code, ex.HttpStatus <= 0 ? 400 : ex.HttpStatus, null, ex.Retryable); }
    }

    private static async Task<IResult> CreateExportAsync(HttpContext ctx)
    {
        var requestId = RequestId();
        var (owner, authError) = await OwnerAsync(ctx);
        var teamValid = TryTeam(ctx, out var teamId);
        if (authError is not null) return await UnauthorizedMutationAsync(ctx, teamId, "export.create", requestId, IsLoopback(ctx) ? "owner_auth_unavailable" : "loopback_required");
        var scope = new MutationScope { Auditor = ctx.RequestServices.GetRequiredService<HostOpsAuditor>(), Owner = owner, TeamId = teamId, Op = "export.create", RequestId = requestId };
        if (!teamValid) return await scope.RejectAsync("invalid_team", 400);
        var body = await ReadBodyAsync(ctx);
        if (body is null || Unknown(body, "commandId", "exportId", "format", "maxRows", "maxBytes", "maxAttempts")) return await scope.RejectAsync("invalid_request", 400);
        string commandId;
        try { commandId = OpsSafePath.ValidateSafeId(Str(body, "commandId"), "invalid_command_id", 128); } catch { return await scope.RejectAsync("invalid_command_id", 400); }
        string? exportId = null;
        if (body.ContainsKey("exportId"))
        {
            try { exportId = OpsSafePath.ValidateSafeId(Str(body, "exportId"), "invalid_export_id"); } catch { return await scope.RejectAsync("invalid_export_id", 400); }
        }
        scope.TargetId = exportId ?? commandId; scope.IdempotencyKey = commandId;
        var format = Str(body, "format") ?? "jsonl";
        if (format != "jsonl") return await scope.RejectAsync("export_format_unsupported", 400);
        var maxRows = Int(body, "maxRows") ?? TeamOpsLimits.DefaultExportMaxRows;
        var maxBytes = Long(body, "maxBytes") ?? TeamOpsLimits.DefaultExportMaxBytes;
        var maxAttempts = Int(body, "maxAttempts") ?? TeamOpsLimits.ExportMaxAttemptsDefault;
        if (maxRows < 1 || maxRows > TeamOpsLimits.MaxExportRows || maxBytes < 1 || maxBytes > TeamOpsLimits.MaxExportBytes) return await scope.RejectAsync("export_limit_invalid", 400);
        var pre = await scope.BeginAsync(); if (pre is not null) return pre;
        try
        {
            var job = await ctx.RequestServices.GetRequiredService<TeamOpsService>().StartExportAsync(teamId, new TeamOpsExportRequest { CommandId = commandId, ExportId = exportId ?? "export-" + Guid.NewGuid().ToString("N")[..16], Format = format, MaxRows = maxRows, MaxBytes = maxBytes, MaxAttempts = maxAttempts }, ctx.RequestAborted);
            return await scope.CompleteAsync(Results.Json(new { ok = true, job = ExportView(job), executed = true }, JsonOptions), true, 1, null);
        }
        catch (TeamOpsException ex) { return await scope.FailAsync(FromOps(ex, requestId), ex.Code, false); }
        catch (Exception) { return await scope.FailAsync(OpsError("ops_failed", "export create failed", true, 500), "ops_failed", false); }
    }

    private static async Task<IResult> CleanupAsync(HttpContext ctx)
    {
        var requestId = RequestId();
        var (owner, authError) = await OwnerAsync(ctx);
        var teamValid = TryTeam(ctx, out var teamId);
        if (authError is not null) return await UnauthorizedMutationAsync(ctx, teamId, "cleanup", requestId, IsLoopback(ctx) ? "owner_auth_unavailable" : "loopback_required");
        var scope = new MutationScope { Auditor = ctx.RequestServices.GetRequiredService<HostOpsAuditor>(), Owner = owner, TeamId = teamId, Op = "cleanup", RequestId = requestId };
        if (!teamValid) return await scope.RejectAsync("invalid_team", 400);
        var body = await ReadBodyAsync(ctx);
        if (body is null) return await scope.RejectAsync("invalid_request", 400);
        var mode = Str(body, "mode") ?? "";
        if (mode is not ("backups" or "exports" or "staging")) return await scope.RejectAsync("invalid_cleanup_request", 400);
        scope.TargetId = mode; scope.IdempotencyKey = mode;
        var allowed = mode switch
        {
            "backups" => new[] { "mode", "keepCount", "olderThanMs", "protectedBackupIds" },
            "exports" => new[] { "mode", "retentionMs", "protectedExportIds" },
            _ => new[] { "mode", "staleAfterMs" },
        };
        if (Unknown(body, allowed)) return await scope.RejectAsync("invalid_cleanup_request", 400);
        try
        {
            var pre = await scope.BeginAsync(); if (pre is not null) return pre;
            var ops = ctx.RequestServices.GetRequiredService<TeamOpsService>();
            TeamOpsCleanupResult result;
            if (mode == "backups")
            {
                var keepCount = Int(body, "keepCount") ?? TeamOpsLimits.DefaultBackupRetentionCount;
                if (keepCount < 1) return await scope.FailAsync(OpsError("invalid_retention", "keepCount must be >= 1", false, 400), "invalid_retention", false);
                var protectedIds = StrList(body, "protectedBackupIds");
                if (protectedIds is not null) foreach (var id in protectedIds) OpsSafePath.ValidateSafeId(id, "invalid_backup_id");
                result = await ops.CleanupBackupsAsync(teamId, keepCount, Long(body, "olderThanMs"), protectedIds, ctx.RequestAborted);
            }
            else if (mode == "exports")
            {
                var retentionMs = Long(body, "retentionMs") ?? TeamOpsLimits.DefaultExportRetentionMs;
                if (retentionMs < 0) return await scope.FailAsync(OpsError("invalid_cleanup_request", "retentionMs must be non-negative", false, 400), "invalid_cleanup_request", false);
                var protectedIds = StrList(body, "protectedExportIds");
                if (protectedIds is not null) foreach (var id in protectedIds) OpsSafePath.ValidateSafeId(id, "invalid_export_id");
                result = await ops.CleanupExportsAsync(teamId, retentionMs, protectedIds, ctx.RequestAborted);
            }
            else result = await ops.CleanupStagingAsync(teamId, Long(body, "staleAfterMs"), ctx.RequestAborted);
            return await scope.CompleteAsync(Results.Json(new { ok = true, mode, removed = result.Removed, kept = result.Kept, @protected = result.Protected, failed = result.Failed, removedIds = result.RemovedIds, executed = true }, JsonOptions), true, result.Removed, null);
        }
        catch (TeamOpsException ex)
        {
            var executed = ex.Code is not ("invalid_retention" or "invalid_cleanup_request" or "invalid_backup_id" or "invalid_export_id" or "invalid_request");
            return await scope.FailAsync(FromOps(ex, requestId), ex.Code, executed);
        }
        catch (Exception) { return await scope.FailAsync(OpsError("ops_failed", "cleanup failed", true, 500), "ops_failed", true); }
    }

    public static IApplicationBuilder UseHostOperationsIntake(this IApplicationBuilder app)
    {
        return app.Use(async (context, next) =>
        {
            var method = context.Request.Method;
            var path = context.Request.Path.Value ?? "";
            string? teamId = null;
            var match = RouteTeam.Match(path);
            if (match.Success)
            {
                try { teamId = TeamPathPolicy.ValidateTeamId(Uri.UnescapeDataString(match.Groups[1].Value)); } catch { teamId = null; }
            }
            async Task WriteBusyAsync(HostOperationsCoordinator coordinator)
            {
                var blockedCode = coordinator.AnyBlockedCode;
                context.Response.StatusCode = 503;
                context.Response.Headers.RetryAfter = "1";
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsync(JsonSerializer.Serialize(new { error = new { code = blockedCode ?? "restore_in_progress", message = blockedCode is null ? "team restore in progress" : "team blocked pending restore security reconciliation", retryable = true, executed = false } })).ConfigureAwait(false);
            }
            var isOps = teamId is not null && path.StartsWith("/v1/teams/", StringComparison.Ordinal) && path.Contains("/ops/", StringComparison.Ordinal);
            var coordinator = context.RequestServices.GetService<HostOperationsCoordinator>();
            if (isOps)
            {
                var isRecoveryGet = HttpMethods.IsGet(method) && path.EndsWith("/ops/recovery", StringComparison.Ordinal);
                var isApplyRetry = HttpMethods.IsPost(method) && path.EndsWith("/ops/restores/apply", StringComparison.Ordinal);
                if (isRecoveryGet || isApplyRetry) { await next().ConfigureAwait(false); return; }
                if (coordinator is not null)
                {
                    if (!coordinator.TryBeginHttpOperation(teamId, out var opsLease)) { await WriteBusyAsync(coordinator).ConfigureAwait(false); return; }
                    using (opsLease) { await next().ConfigureAwait(false); return; }
                }
                await next().ConfigureAwait(false);
                return;
            }
            if (HttpMethods.IsGet(method) || HttpMethods.IsHead(method) || HttpMethods.IsOptions(method)) { await next().ConfigureAwait(false); return; }
            IDisposable? httpLease = null;
            if (coordinator is not null)
            {
                if (!coordinator.TryBeginHttpOperation(teamId, out httpLease)) { await WriteBusyAsync(coordinator).ConfigureAwait(false); return; }
            }
            try
            {
                var barrier = context.RequestServices.GetService<TeamOpsBarrier>();
                if (teamId is not null && barrier is not null)
                {
                    var options = context.RequestServices.GetService<HostOperationsOptions>();
                    try
                    {
                        using var barrierLease = await barrier.EnterWriteAsync(teamId, Math.Clamp(options?.IntakeBarrierTimeoutMs ?? 1500, 0, TeamOpsLimits.MaxBarrierTimeoutMs), context.RequestAborted).ConfigureAwait(false);
                        await next().ConfigureAwait(false);
                        return;
                    }
                    catch (TeamOpsException ex)
                    {
                        context.Response.StatusCode = 503;
                        context.Response.Headers.RetryAfter = "1";
                        context.Response.ContentType = "application/json; charset=utf-8";
                        await context.Response.WriteAsync(JsonSerializer.Serialize(new { error = new { code = ex.Code, message = "team is under backup/restore barrier", retryable = true, executed = false } })).ConfigureAwait(false);
                        return;
                    }
                    catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested) { return; }
                }
                await next().ConfigureAwait(false);
            }
            finally { httpLease?.Dispose(); }
        });
    }

    public static IApplicationBuilder UseHostOwnerBootstrapGate(this IApplicationBuilder app)
    {
        return app.Use(async (context, next) =>
        {
            var path = context.Request.Path.Value ?? "";
            if (!HttpMethods.IsPost(context.Request.Method) || !path.StartsWith("/v1/teams/", StringComparison.Ordinal) || !path.EndsWith("/tools/dmt_board_init", StringComparison.Ordinal)) { await next(); return; }
            var auth = context.RequestServices.GetService<IHostOwnerAuthenticator>();
            var owner = auth is null ? null : await auth.AuthenticateAsync(context, context.RequestAborted).ConfigureAwait(false);
            if (owner is null) { await next(); return; }
            var requestId = RequestId();
            var auditor = context.RequestServices.GetRequiredService<HostOpsAuditor>();
            var segments = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
            var teamRaw = segments.Length >= 3 ? Uri.UnescapeDataString(segments[2]) : "";
            string teamId;
            try { teamId = TeamPathPolicy.ValidateTeamId(teamRaw); } catch
            {
                var okAudit = await auditor.RecordAsync(owner, "-", "bootstrap", requestId, null, "pre", requestId + ".pre", "denied", "deny", "invalid_team", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), null, null, null, teamRaw, CancellationToken.None).ConfigureAwait(false);
                context.Response.StatusCode = okAudit ? 400 : 503; context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsync(JsonSerializer.Serialize<object>(okAudit ? (object)new { error = new { code = "invalid_team", message = "invalid teamId", retryable = false } } : new { error = new { code = "audit_sink_failed", httpStatus = 503, retryable = true, executed = false, requestId } })).ConfigureAwait(false);
                return;
            }
            var preAudit = await auditor.RecordAsync(owner, teamId, "bootstrap", requestId, teamId, "pre", requestId + ".pre", "pending", "allow", null, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), null, null, null, null, CancellationToken.None).ConfigureAwait(false);
            if (!preAudit)
            {
                context.Response.StatusCode = 503; context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsync(JsonSerializer.Serialize(new { error = new { code = "audit_sink_failed", httpStatus = 503, retryable = true, executed = false, targetId = teamId, requestId } })).ConfigureAwait(false);
                return;
            }
            var registry = context.RequestServices.GetRequiredService<TeamRegistryProvider>();
            if (!registry.Loaded || !registry.Current.TryGet(teamId, out _))
            {
                await DenyBootstrapAsync(context, auditor, owner, teamId, requestId, "unknown_team", 404, false);
                return;
            }
            TeamState state;
            try { state = await context.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync().ConfigureAwait(false); }
            catch
            {
                await DenyBootstrapAsync(context, auditor, owner, teamId, requestId, "authority_unavailable", 503, true);
                return;
            }
            if (!string.IsNullOrWhiteSpace(state.LeaderSessionId))
            {
                await DenyBootstrapAsync(context, auditor, owner, teamId, requestId, "team_already_bound", 409, false);
                return;
            }
            Dictionary<string, JsonElement>? body;
            try
            {
                using var doc = await JsonDocument.ParseAsync(context.Request.Body, cancellationToken: context.RequestAborted).ConfigureAwait(false);
                if (doc.RootElement.ValueKind != JsonValueKind.Object) throw new JsonException();
                body = doc.RootElement.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.Clone(), StringComparer.Ordinal);
            }
            catch
            {
                await DenyBootstrapAsync(context, auditor, owner, teamId, requestId, "invalid_request", 400, false);
                return;
            }
            if (body.Keys.Any(k => k is not ("toolVersion" or "arguments" or "commandId" or "requestId" or "correlationId" or "causationId" or "clientInfo")))
            {
                await DenyBootstrapAsync(context, auditor, owner, teamId, requestId, "invalid_request", 400, false);
                return;
            }
            JsonElement arguments;
            if (body.TryGetValue("arguments", out var args))
            {
                if (args.ValueKind != JsonValueKind.Object) { await DenyBootstrapAsync(context, auditor, owner, teamId, requestId, "invalid_request", 400, false); return; }
                arguments = args.Clone();
            }
            else arguments = JsonDocument.Parse("{}").RootElement.Clone();
            var snapshot = new AuthoritySnapshot
            {
                TeamId = teamId, LeaderSessionId = null, LeaderEpoch = state.LeaderEpoch, AuthoritySeq = state.AuthoritySeq,
                ConfigRevision = state.ConfigRevision, CommanderEnabled = state.CommanderEnabled, CooperativeEnabled = state.CooperativeEnabled,
                Incarnation = state.Incarnation, Initialized = state.Initialized, Status = "unbound", GeneratedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            };
            var dispatch = new ToolDispatchContext { SessionId = owner.OwnerSessionId, TeamId = teamId, Role = "leader", MemberId = null, Snapshot = snapshot, ToolName = "dmt_board_init" };
            try
            {
                var started = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                var result = await context.RequestServices.GetRequiredService<ToolFacade>().ExecuteAsync("dmt_board_init", arguments, dispatch, context.RequestAborted).ConfigureAwait(false);
                if (!result.TryGetProperty("ok", out var okProp) || okProp.ValueKind != JsonValueKind.True)
                {
                    var code = result.TryGetProperty("error", out var err) && err.ValueKind == JsonValueKind.Object && err.TryGetProperty("code", out var cp) && cp.ValueKind == JsonValueKind.String ? cp.GetString()! : "bootstrap_failed";
                    var retryableProp = result.TryGetProperty("error", out var err2) && err2.ValueKind == JsonValueKind.Object && err2.TryGetProperty("retryable", out var rp) && rp.ValueKind == JsonValueKind.True;
                    var postErr = await auditor.RecordAsync(owner, teamId, "bootstrap", requestId, teamId, "post", requestId + ".post", "error", "error", code, started, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), null, null, null, CancellationToken.None).ConfigureAwait(false);
                    var status = code is "forbidden" or "actor_required" ? 403 : code is "authority_unavailable" or "authority_unbound" ? 409 : 400;
                    context.Response.StatusCode = postErr ? status : 503; context.Response.ContentType = "application/json; charset=utf-8";
                    await context.Response.WriteAsync(JsonSerializer.Serialize<object>(postErr ? (object)new { error = new { code, message = "bootstrap rejected", retryable = retryableProp } } : new { error = new { code = "audit_sink_failed", httpStatus = 503, retryable = true, executed = true, targetId = teamId, requestId } })).ConfigureAwait(false);
                    return;
                }
                var postAudit = await auditor.RecordAsync(owner, teamId, "bootstrap", requestId, teamId, "post", requestId + ".post", "ok", "allow", null, started, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), 1, null, null, CancellationToken.None).ConfigureAwait(false);
                if (!postAudit)
                {
                    context.Response.StatusCode = 503; context.Response.ContentType = "application/json; charset=utf-8";
                    await context.Response.WriteAsync(JsonSerializer.Serialize(new { error = new { code = "audit_sink_failed", httpStatus = 503, retryable = true, executed = true, targetId = teamId, requestId } })).ConfigureAwait(false);
                    return;
                }
                context.Response.StatusCode = 200; context.Response.ContentType = "application/json; charset=utf-8";
                var commandId = body.TryGetValue("commandId", out var cid) && cid.ValueKind == JsonValueKind.String ? cid.GetString() : null;
                await context.Response.WriteAsync(JsonSerializer.Serialize(new { ok = true, result, commandId })).ConfigureAwait(false);
            }
            catch (Exception)
            {
                var failed = await auditor.RecordAsync(owner, teamId, "bootstrap", requestId, teamId, "post", requestId + ".post", "error", "error", "bootstrap_failed", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), null, null, null, null, CancellationToken.None).ConfigureAwait(false);
                context.Response.StatusCode = failed ? 500 : 503; context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsync(JsonSerializer.Serialize<object>(failed ? (object)new { error = new { code = "bootstrap_failed", message = "bootstrap failed", retryable = false } } : new { error = new { code = "audit_sink_failed", httpStatus = 503, retryable = true, executed = true, targetId = teamId, requestId } })).ConfigureAwait(false);
            }
        });
    }

    private static async Task DenyBootstrapAsync(HttpContext context, HostOpsAuditor auditor, HostOwnerPrincipal owner, string teamId, string requestId, string code, int status, bool retryable)
    {
        var okAudit = await auditor.RecordAsync(owner, teamId, "bootstrap", requestId, teamId, "pre", requestId + ".pre", "denied", "deny", code, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), null, null, null, null, CancellationToken.None).ConfigureAwait(false);
        context.Response.StatusCode = okAudit ? status : 503; context.Response.ContentType = "application/json; charset=utf-8";
        await context.Response.WriteAsync(JsonSerializer.Serialize<object>(okAudit ? (object)new { error = new { code, message = "bootstrap rejected", retryable } } : new { error = new { code = "audit_sink_failed", httpStatus = 503, retryable = true, executed = false, targetId = teamId, requestId } })).ConfigureAwait(false);
    }
}
