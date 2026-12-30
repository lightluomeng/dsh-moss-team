using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DshMossTeam.Audit;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Http;
using Orleans;

namespace DshMossTeam.Host;

public sealed class HostOwnerCommandLedger
{
    private sealed record Receipt(string Fingerprint, int Status, string Body);
    private readonly ConcurrentDictionary<string, Receipt> _receipts = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _locks = new(StringComparer.Ordinal);

    public async Task<(int Status, string Body)> ExecuteAsync(string key, string fingerprint, Func<Task<(int Status, string Body)>> action, CancellationToken ct)
    {
        var gate = _locks.GetOrAdd(key, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_receipts.TryGetValue(key, out var receipt))
            {
                if (!string.Equals(receipt.Fingerprint, fingerprint, StringComparison.Ordinal))
                {
                    var conflict = JsonSerializer.Serialize(new { error = new { code = "command_id_conflict", message = "commandId reused with different request", retryable = false } });
                    return (409, conflict);
                }
                return (receipt.Status, receipt.Body);
            }
            var result = await action().ConfigureAwait(false);
            _receipts[key] = new Receipt(fingerprint, result.Status, result.Body);
            return result;
        }
        finally { gate.Release(); }
    }
}

public static partial class HostOwnerModules
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };
    private static readonly HashSet<string> ReadTools = new(StringComparer.Ordinal)
    {
        "dmt_summary", "dmt_list", "dmt_detail", "dmt_tree", "dmt_events", "dmt_content_read", "dmt_discussion_read", "dmt_archivable", "dmt_board_maintain",
    };
    private static readonly HashSet<string> WriteTools = new(StringComparer.Ordinal)
    {
        "dmt_create", "dmt_change", "dmt_comment", "dmt_block", "dmt_unblock", "dmt_start", "dmt_progress", "dmt_submit", "dmt_complete", "dmt_accept",
        "dmt_reopen", "dmt_stage_to", "dmt_arrange", "dmt_move", "dmt_remove", "dmt_archive", "dmt_purge", "dmt_discussion_write",
    };
    private static readonly HashSet<string> ValidRoles = new(StringComparer.Ordinal) { "leader", "member", "reviewer", "analyst" };
    private static readonly string[] RoleOrder = ["leader", "member", "reviewer", "analyst"];

    public static IEndpointRouteBuilder MapHostOwnerModules(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapPost("/v1/teams/{teamId}/owner-tools/{toolName}", (Func<HttpContext, Task<IResult>>)OwnerToolAsync);
        endpoints.MapGet("/v1/teams/{teamId}/settings/config", (Func<HttpContext, Task<IResult>>)ConfigGetAsync);
        endpoints.MapPost("/v1/teams/{teamId}/settings/config", (Func<HttpContext, Task<IResult>>)ConfigPostAsync);
        endpoints.MapGet("/v1/teams/{teamId}/settings/model-policy", (Func<HttpContext, Task<IResult>>)ModelPolicyGetAsync);
        endpoints.MapPost("/v1/teams/{teamId}/settings/model-policy", (Func<HttpContext, Task<IResult>>)ModelPolicyPostAsync);
        endpoints.MapPost("/v1/teams/{teamId}/settings/model-policy/catalog", (Func<HttpContext, Task<IResult>>)ModelPolicyCatalogPostAsync);
        endpoints.MapGet("/v1/teams/{teamId}/settings/commander", (Func<HttpContext, Task<IResult>>)CommanderGetAsync);
        endpoints.MapPost("/v1/teams/{teamId}/settings/commander", (Func<HttpContext, Task<IResult>>)CommanderPostAsync);
        endpoints.MapGet("/v1/teams/{teamId}/settings/context-prune", (Func<HttpContext, Task<IResult>>)ContextPruneGetAsync);
        endpoints.MapPost("/v1/teams/{teamId}/settings/context-prune", (Func<HttpContext, Task<IResult>>)ContextPrunePostAsync);
        endpoints.MapGet("/v1/teams/{teamId}/settings/context-prune/decisions", (Func<HttpContext, Task<IResult>>)ContextPruneDecisionsAsync);
        endpoints.MapGet("/v1/teams/{teamId}/settings/leader-mode", (Func<HttpContext, Task<IResult>>)LeaderModeGetAsync);
        endpoints.MapPost("/v1/teams/{teamId}/settings/leader-mode", (Func<HttpContext, Task<IResult>>)LeaderModePostAsync);
        endpoints.MapGet("/v1/teams/{teamId}/settings/coop", (Func<HttpContext, Task<IResult>>)CoopGetAsync);
        endpoints.MapPost("/v1/teams/{teamId}/settings/coop", (Func<HttpContext, Task<IResult>>)CoopPostAsync);
        endpoints.MapGet("/v1/teams/{teamId}/settings/runtime", (Func<HttpContext, Task<IResult>>)RuntimeGetAsync);
        endpoints.MapGet("/v1/teams/{teamId}/settings/constraint-rules", (Func<HttpContext, Task<IResult>>)ConstraintRulesGetAsync);
        endpoints.MapPost("/v1/teams/{teamId}/settings/constraint-rules", (Func<HttpContext, Task<IResult>>)ConstraintRulePostAsync);
        endpoints.MapPost("/v1/teams/{teamId}/settings/constraint-rules/prompt", (Func<HttpContext, Task<IResult>>)ConstraintRulePromptPostAsync);
        endpoints.MapPost("/v1/teams/{teamId}/tasks/{taskId}/user-complete", (Func<HttpContext, Task<IResult>>)UserCompleteTaskAsync);
    endpoints.MapGet("/v1/teams/{teamId}/collaboration", (Func<HttpContext, Task<IResult>>)CollaborationGetAsync);
    endpoints.MapGet("/v1/teams/{teamId}/constraint/snapshot", (Func<HttpContext, Task<IResult>>)ConstraintSnapshotAsync);
        endpoints.MapPost("/v1/teams/{teamId}/collaboration/members/upsert", (Func<HttpContext, Task<IResult>>)MemberUpsertAsync);
        endpoints.MapPost("/v1/teams/{teamId}/collaboration/members/role", (Func<HttpContext, Task<IResult>>)MemberRoleAsync);
        endpoints.MapPost("/v1/teams/{teamId}/collaboration/members/session/bind", (Func<HttpContext, Task<IResult>>)MemberSessionBindAsync);
        endpoints.MapPost("/v1/teams/{teamId}/collaboration/members/session/unbind", (Func<HttpContext, Task<IResult>>)MemberSessionUnbindAsync);
    endpoints.MapPost("/v1/teams/{teamId}/collaboration/members/archive", (Func<HttpContext, Task<IResult>>)MemberArchiveAsync);
    endpoints.MapPost("/v1/teams/{teamId}/members/ready-to-rest", (Func<HttpContext, Task<IResult>>)MemberReadyToRestAsync);
    endpoints.MapGet("/v1/teams/{teamId}/members/ready-to-rest", (Func<HttpContext, Task<IResult>>)MemberReadyToRestGetAsync);
        endpoints.MapPost("/v1/teams/{teamId}/collaboration/roles/permissions", (Func<HttpContext, Task<IResult>>)RolePermissionsAsync);
        endpoints.MapGet("/v1/teams/{teamId}/audit/diagnostics", (Func<HttpContext, Task<IResult>>)AuditDiagnosticsAsync);
endpoints.MapGet("/v1/teams/{teamId}/audit/query", (Func<HttpContext, Task<IResult>>)AuditQueryAsync);
        endpoints.MapPost("/v1/workspace-teams/ensure", (Func<HttpContext, Task<IResult>>)EnsureWorkspaceTeamAsync);
        endpoints.MapPost("/v1/workspace-teams/bootstrap", (Func<HttpContext, Task<IResult>>)BootstrapWorkspaceTeamAsync);
        endpoints.MapPost("/v1/workspace-teams/leader-takeover", (Func<HttpContext, Task<IResult>>)TakeoverWorkspaceLeaderAsync);
        endpoints.MapPost("/v1/workspace-teams/claim", (Func<HttpContext, Task<IResult>>)ClaimWorkspaceTeamAsync);
        return endpoints;
    }

    private static async Task<IResult> TakeoverWorkspaceLeaderAsync(HttpContext ctx)
    {
        var (owner, authError) = await RequireOwnerAsync(ctx);
        if (authError is not null) return authError;
        string? rawRoot = null;
        string? fromSessionId = null;
        string? reason = null;
        string? requestedTeamId = null;
        long? expectedEpoch = null;
        try
        {
            using var doc = await JsonDocument.ParseAsync(ctx.Request.Body, cancellationToken: ctx.RequestAborted).ConfigureAwait(false);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return Error("invalid_request", "workspaceRoot and fromSessionId required");
            rawRoot = ElementStr(doc.RootElement, "workspaceRoot");
            fromSessionId = ElementStr(doc.RootElement, "fromSessionId");
            reason = ElementStr(doc.RootElement, "reason");
            requestedTeamId = ElementStr(doc.RootElement, "teamId");
            if (doc.RootElement.TryGetProperty("expectedLeaderEpoch", out var epochProp) && epochProp.ValueKind == JsonValueKind.Number && epochProp.TryGetInt64(out var epochValue)) expectedEpoch = epochValue;
        }
        catch { return Error("invalid_request", "invalid JSON body"); }
        if (string.IsNullOrWhiteSpace(rawRoot)) return Error("workspace_required", "workspaceRoot required");
        if (string.IsNullOrWhiteSpace(fromSessionId)) return Error("from_session_required", "fromSessionId required");
        try
        {
            var normalized = TeamPathPolicy.NormalizePath(rawRoot);
            if (!Directory.Exists(normalized)) return Error("workspace_missing", "workspaceRoot does not exist or is not a directory", 404);
            var key = normalized.Replace('\\', '/').TrimEnd('/').ToLowerInvariant();
            var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();
            var legacyTeamId = "ws-" + digest[..24];
            var registry = ctx.RequestServices.GetRequiredService<TeamRegistryProvider>();
            await registry.EnsureLoadedAsync(ctx.RequestAborted).ConfigureAwait(false);
            var teamId = !string.IsNullOrWhiteSpace(requestedTeamId) ? requestedTeamId!.Trim() : legacyTeamId;
            if (!registry.Loaded || !registry.Current.TryGet(teamId, out _)) return Error("unknown_team", "unknown team", 404);
            var options = ctx.RequestServices.GetRequiredService<DshMossTeamOptions>();
            var commands = ctx.RequestServices.GetRequiredService<TeamCommandService>();
            if (options.SessionTeamIdentityEnabled && SessionKeys.IsSessionId(owner!.OwnerSessionId) && !string.Equals(teamId, owner.OwnerSessionId, StringComparison.OrdinalIgnoreCase))
            {
                var targetTeamId = owner.OwnerSessionId;
                var migratedFrom = teamId;
                var backupDir = string.IsNullOrWhiteSpace(options.BackupDirectory) ? null : Path.Combine(options.BackupDirectory!, "session-reset");
                try
                {
                    await TeamIdentityMigration.RunAsync(registry, teamId, targetTeamId, new Dictionary<string, string>(), backupDir, commit: true, ctx.RequestAborted).ConfigureAwait(false);
                }
                catch (TeamRegistryException ex) when (ex.Code == "team-already-migrated")
                {
                    if (!registry.TryGetRegistration(targetTeamId, out _)) return Error("team_already_migrated_missing", "target session team registration missing", 409);
                }
                var targetGrain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<ITeamGrain>(TeamKeys.TeamKey(targetTeamId));
                var targetState = await targetGrain.GetStateAsync().ConfigureAwait(false);
                var boundState = targetState;
                if (!string.Equals(targetState.LeaderSessionId, targetTeamId, StringComparison.Ordinal))
                {
                    boundState = await commands.BindLeaderWithCasAsync(targetTeamId, targetTeamId, targetState.LeaderEpoch, null, string.IsNullOrWhiteSpace(reason) ? "session-reset" : reason!.Trim()).ConfigureAwait(false);
                }
                return Json(new { ok = true, teamId = targetTeamId, leaderSessionId = boundState.LeaderSessionId, leaderEpoch = boundState.LeaderEpoch, authoritySeq = boundState.AuthoritySeq, previousLeaderSessionId = fromSessionId, migratedFrom, migrated = true });
            }
            var grain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId));
            var state = await grain.GetStateAsync().ConfigureAwait(false);
            if (string.Equals(state.LeaderSessionId, owner!.OwnerSessionId, StringComparison.Ordinal))
                return Json(new { ok = true, teamId, leaderSessionId = state.LeaderSessionId, leaderEpoch = state.LeaderEpoch, authoritySeq = state.AuthoritySeq, previousLeaderSessionId = fromSessionId, alreadyLeader = true });
            if (!string.Equals(state.LeaderSessionId, fromSessionId, StringComparison.Ordinal))
                return Error("leader_changed", "team leader is no longer the expected session; takeover refused", 409);
            if (expectedEpoch.HasValue && expectedEpoch.Value != state.LeaderEpoch)
                return Error("stale_leader_epoch", $"expected leader epoch {expectedEpoch.Value}, current {state.LeaderEpoch}", 409);
            var reasonText = string.IsNullOrWhiteSpace(reason) ? "session-reset" : reason!.Trim();
            if (reasonText.Length > 256) reasonText = reasonText[..256];
            var updated = await commands.BindLeaderWithCasAsync(teamId, owner.OwnerSessionId, state.LeaderEpoch, null, reasonText).ConfigureAwait(false);
            return Json(new { ok = true, teamId, leaderSessionId = updated.LeaderSessionId, leaderEpoch = updated.LeaderEpoch, authoritySeq = updated.AuthoritySeq, previousLeaderSessionId = fromSessionId, alreadyLeader = false });
        }
        catch (Exception ex)
        {
            var m = MapCommandError(ex);
            var code = m.Code == "stale_leader_epoch" ? "stale_leader_epoch" : m.Code;
            return Error(code, m.Message, m.Code == "team_not_initialized" ? 409 : m.Status);
        }
    }

    private static async Task<IResult> BootstrapWorkspaceTeamAsync(HttpContext ctx)
    {
        var (owner, authError) = await RequireOwnerAsync(ctx);
        if (authError is not null) return authError;
        string? rawRoot = null;
        string? requestedName = null;
        try
        {
            using var doc = await JsonDocument.ParseAsync(ctx.Request.Body, cancellationToken: ctx.RequestAborted).ConfigureAwait(false);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return Error("invalid_request", "workspaceRoot required");
            if (doc.RootElement.TryGetProperty("workspaceRoot", out var rootProp) && rootProp.ValueKind == JsonValueKind.String) rawRoot = rootProp.GetString();
            if (doc.RootElement.TryGetProperty("name", out var nameProp) && nameProp.ValueKind == JsonValueKind.String) requestedName = nameProp.GetString();
        }
        catch { return Error("invalid_request", "invalid JSON body"); }
        if (string.IsNullOrWhiteSpace(rawRoot)) return Error("workspace_required", "workspaceRoot required");
        var startedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var requestId = "bootstrap-" + Guid.NewGuid().ToString("N");
        var auditor = ctx.RequestServices.GetService<HostOpsAuditor>();
        string? teamId = null;
        async Task AuditPostAsync(string status, string outcome, string? errorCode)
        {
            if (auditor is null) return;
            await auditor.RecordAsync(owner, string.IsNullOrWhiteSpace(teamId) ? "-" : teamId, "workspace.bootstrap", requestId, teamId, "post", requestId + ".post", status, outcome, errorCode, startedAtMs, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), null, null, null, ctx.RequestAborted).ConfigureAwait(false);
        }
        try
        {
            var normalized = TeamPathPolicy.NormalizePath(rawRoot);
            if (!Directory.Exists(normalized)) return Error("workspace_missing", "workspaceRoot does not exist or is not a directory", 404);
            var key = normalized.Replace('\\', '/').TrimEnd('/').ToLowerInvariant();
            var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();
            teamId = "ws-" + digest[..24];
            if (auditor is not null) await auditor.RecordAsync(owner, teamId, "workspace.bootstrap", requestId, teamId, "pre", requestId + ".pre", "pending", "allow", null, startedAtMs, null, null, null, null, ctx.RequestAborted).ConfigureAwait(false);
            var options = ctx.RequestServices.GetRequiredService<DshMossTeamOptions>();
            var normalizedCandidate = TeamRegistryStore.NormalizeTeams(new[] { new TeamRegistration { TeamId = teamId, WorkspaceRoot = normalized } }, options.StorageFileName)[0];
            var onboarder = ctx.RequestServices.GetRequiredService<WorkspaceTeamOnboardingCoordinator>();
            var initialName = string.IsNullOrWhiteSpace(requestedName) ? "工作区 " + Path.GetFileName(normalized.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)) : requestedName;
            var result = await onboarder.OnboardFirstLeaderAsync(teamId, normalizedCandidate.WorkspaceRoot, owner!.OwnerSessionId, initialName, ctx.RequestAborted).ConfigureAwait(false);
            await AuditPostAsync("ok", "allow", null).ConfigureAwait(false);
            var team = result.Team;
            var snapshot = result.Snapshot;
            return Json(new { ok = true, teamId = team.TeamId, workspaceRoot = team.WorkspaceRoot, workspaceKey = key, dbPath = team.DbPathResolved ?? team.DbPath, created = result.Created, alreadyBound = result.AlreadyBound, initialized = true, leaderSessionId = snapshot.LeaderSessionId, leaderEpoch = snapshot.LeaderEpoch, authoritySeq = snapshot.AuthoritySeq });
        }
        catch (WorkspaceBootstrapConflictException ex)
        {
            await AuditPostAsync("error", "error", ex.Code).ConfigureAwait(false);
            return Error(ex.Code, ex.Message, ex.HttpStatus);
        }
        catch (TeamRegistryException ex)
        {
            await AuditPostAsync("error", "error", ex.Code).ConfigureAwait(false);
            return Error(ex.Code, ex.Message, 400);
        }
        catch (ArgumentException ex)
        {
            await AuditPostAsync("error", "error", "invalid_workspace").ConfigureAwait(false);
            return Error("invalid_workspace", ex.Message, 400);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or TimeoutException or TeamStorageException)
        {
            var code = ex is TimeoutException ? "onboarding_timeout" : "db_unavailable";
            await AuditPostAsync("error", "error", code).ConfigureAwait(false);
            return Error(code, ex.Message, 503, true);
        }
        catch (Exception)
        {
            await AuditPostAsync("error", "error", "dependency_failed").ConfigureAwait(false);
            return Error("dependency_failed", "first-board bootstrap failed", 503, true);
        }
    }

    private static async Task<IResult> EnsureWorkspaceTeamAsync(HttpContext ctx)
{
var (owner, authError) = await RequireOwnerAsync(ctx);
if (authError is not null) return authError;
string? rawRoot = null;
string? requestedName = null;
var createOwnTeam = false;
try
{
using var doc = await JsonDocument.ParseAsync(ctx.Request.Body, cancellationToken: ctx.RequestAborted).ConfigureAwait(false);
if (doc.RootElement.ValueKind != JsonValueKind.Object) return Error("invalid_request", "workspaceRoot required");
if (doc.RootElement.TryGetProperty("workspaceRoot", out var rootProp)) rawRoot = rootProp.GetString();
if (doc.RootElement.TryGetProperty("name", out var nameProp)) requestedName = nameProp.GetString();
if (doc.RootElement.TryGetProperty("createNew", out var createProp) && createProp.ValueKind == JsonValueKind.True) createOwnTeam = true;
}
catch { return Error("invalid_request", "invalid JSON body"); }
if (string.IsNullOrWhiteSpace(rawRoot)) return Error("workspace_required", "workspaceRoot required");
try
{
var normalized = TeamPathPolicy.NormalizePath(rawRoot);
if (!Directory.Exists(normalized)) return Error("workspace_missing", "workspaceRoot does not exist or is not a directory", 404);
var key = normalized.Replace('\\', '/').TrimEnd('/').ToLowerInvariant();
var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();
var legacyTeamId = "ws-" + digest[..24];
var options = ctx.RequestServices.GetRequiredService<DshMossTeamOptions>();
var registryForPlan = ctx.RequestServices.GetRequiredService<TeamRegistryProvider>();
await registryForPlan.EnsureLoadedAsync(ctx.RequestAborted).ConfigureAwait(false);
var grainFactoryForPlan = ctx.RequestServices.GetRequiredService<IGrainFactory>();
var existingCandidates = new List<WorkspaceTeamClaimCandidate>();
foreach (var registrationForPlan in registryForPlan.Current.Teams)
{
    if (registrationForPlan is null || !registrationForPlan.Enabled || string.IsNullOrWhiteSpace(registrationForPlan.TeamId) || string.IsNullOrWhiteSpace(registrationForPlan.WorkspaceRoot)) continue;
    if (!string.Equals(TeamPathPolicy.NormalizePath(registrationForPlan.WorkspaceRoot), normalized, StringComparison.OrdinalIgnoreCase)) continue;
    string? leaderOfExisting = null;
    try { var existingGrain = grainFactoryForPlan.GetGrain<ITeamGrain>(TeamKeys.TeamKey(registrationForPlan.TeamId)); var existingState = await existingGrain.GetStateAsync().ConfigureAwait(false); leaderOfExisting = existingState?.LeaderSessionId; } catch { leaderOfExisting = null; }
    existingCandidates.Add(new WorkspaceTeamClaimCandidate(registrationForPlan.TeamId, registrationForPlan.WorkspaceRoot, leaderOfExisting, registrationForPlan.Enabled));
}
var ensurePlan = WorkspaceTeamEnsurePlanner.Plan(options.SessionTeamIdentityEnabled, owner!.OwnerSessionId, normalized, legacyTeamId, existingCandidates, createOwnTeam);
if (ensurePlan.Action == WorkspaceTeamClaimAction.PendingClaim || string.IsNullOrWhiteSpace(ensurePlan.TeamId))
{
    return PendingClaimJson(normalized, ensurePlan.ClaimCandidates.Select(candidate => new { candidate.TeamId, candidate.LeaderSessionId, Legacy = candidate.TeamId.StartsWith("ws-", StringComparison.Ordinal) }), options.SessionTeamIdentityEnabled ? "session" : "legacy");
}
if (ensurePlan.LegacyMode && string.Equals(ensurePlan.TeamId, legacyTeamId, StringComparison.OrdinalIgnoreCase))
{
    var primary = existingCandidates.FirstOrDefault(candidate => candidate is not null && candidate.Enabled
        && string.Equals(candidate.TeamId, legacyTeamId, StringComparison.OrdinalIgnoreCase)
        && !string.IsNullOrWhiteSpace(candidate.LeaderSessionId)
        && !string.Equals(candidate.LeaderSessionId, owner!.OwnerSessionId, StringComparison.Ordinal));
    if (primary is not null)
    {
        var pending = existingCandidates
            .Where(candidate => candidate is not null && candidate.Enabled && !string.IsNullOrWhiteSpace(candidate.TeamId) && !string.IsNullOrWhiteSpace(candidate.LeaderSessionId))
            .Where(candidate => !string.Equals(candidate.LeaderSessionId, owner!.OwnerSessionId, StringComparison.Ordinal))
            .OrderByDescending(candidate => string.Equals(candidate.TeamId, legacyTeamId, StringComparison.OrdinalIgnoreCase))
            .ThenBy(candidate => candidate.TeamId, StringComparer.Ordinal)
            .Select(candidate => new { candidate.TeamId, candidate.LeaderSessionId, Legacy = candidate.TeamId.StartsWith("ws-", StringComparison.Ordinal) });
        return PendingClaimJson(normalized, pending, "legacy");
    }
}
var teamId = ensurePlan.TeamId!;
var normalizedCandidate = TeamRegistryStore.NormalizeTeams(new[] { new TeamRegistration { TeamId = teamId, WorkspaceRoot = normalized } }, options.StorageFileName)[0];
var onboarder = ctx.RequestServices.GetRequiredService<WorkspaceTeamOnboardingCoordinator>();
var initialName = string.IsNullOrWhiteSpace(requestedName) ? "工作区 " + Path.GetFileName(normalized.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)) : requestedName;
var onboarded = await onboarder.OnboardAsync(teamId, normalizedCandidate.WorkspaceRoot, owner!.OwnerSessionId, initialName, ctx.RequestAborted).ConfigureAwait(false);
var team = onboarded.Team;
var created = onboarded.Created;
var snapshot = onboarded.Snapshot;
return Json(new { ok = true, teamId = team.TeamId, workspaceRoot = team.WorkspaceRoot, workspaceKey = key, dbPath = team.DbPathResolved ?? team.DbPath, created, initialized = true, leaderSessionId = snapshot.LeaderSessionId, leaderEpoch = snapshot.LeaderEpoch, authoritySeq = snapshot.AuthoritySeq });
}
        catch (TeamRegistryException ex) { return Error(ex.Code, ex.Message, 400); }
        catch (WorkspaceBootstrapConflictException ex) { return Error(ex.Code, ex.Message, 409); }
        catch (ArgumentException ex) { return Error("invalid_workspace", ex.Message, 400); }
catch (TeamStorageException ex) { return Error("db_unavailable", ex.Message, 503, true); }
catch (IOException ex) { return Error("db_unavailable", ex.Message, 503, true); }
catch (UnauthorizedAccessException ex) { return Error("dependency_failed", ex.Message, 503, true); }
catch (TimeoutException ex) { return Error("onboarding_timeout", ex.Message, 503, true); }
catch (Exception ex) { return Error("dependency_failed", ex.Message, 503, true); }
}

    private static IResult PendingClaimJson(string workspaceRoot, IEnumerable<object> candidates, string mode) =>
        Json(new
        {
            error = new { code = "pending_claim", message = "workspace already has a team owned by another session; explicit claim is required", retryable = false },
            pendingClaim = new { workspaceRoot, mode, candidates },
        }, 409);

    private static async Task<IResult> ClaimWorkspaceTeamAsync(HttpContext ctx)
    {
        var (owner, authError) = await RequireOwnerAsync(ctx);
        if (authError is not null) return authError;
        string? candidateTeamId = null;
        try
        {
            using var doc = await JsonDocument.ParseAsync(ctx.Request.Body, cancellationToken: ctx.RequestAborted).ConfigureAwait(false);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return Error("invalid_request", "teamId required");
            if (doc.RootElement.TryGetProperty("teamId", out var teamProp)) candidateTeamId = teamProp.GetString();
        }
        catch { return Error("invalid_request", "invalid JSON body"); }
        if (string.IsNullOrWhiteSpace(candidateTeamId)) return Error("invalid_request", "teamId required");
        var ownerSessionId = owner!.OwnerSessionId;
        if (!SessionKeys.IsSessionId(ownerSessionId)) return Error("invalid_session", "owner session id is not a session id", 400);
        try
        {
            var options = ctx.RequestServices.GetRequiredService<DshMossTeamOptions>();
            var registry = ctx.RequestServices.GetRequiredService<TeamRegistryProvider>();
            await registry.EnsureLoadedAsync(ctx.RequestAborted).ConfigureAwait(false);
            if (!registry.TryGetRegistration(candidateTeamId, out var sourceRegistration)) return Error("claim_candidate_missing", "claim candidate not found", 409);
            var root = TeamPathPolicy.NormalizePath(sourceRegistration.WorkspaceRoot);
            var grains = ctx.RequestServices.GetRequiredService<IGrainFactory>();
            var candidates = new List<WorkspaceTeamClaimCandidate>();
            foreach (var registration in registry.Current.Teams)
            {
                if (registration is null || !registration.Enabled || string.IsNullOrWhiteSpace(registration.TeamId) || string.IsNullOrWhiteSpace(registration.WorkspaceRoot)) continue;
                if (!string.Equals(TeamPathPolicy.NormalizePath(registration.WorkspaceRoot), root, StringComparison.OrdinalIgnoreCase)) continue;
                string? leader = null;
                try { var existingGrain = grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(registration.TeamId)); var existingState = await existingGrain.GetStateAsync().ConfigureAwait(false); leader = existingState?.LeaderSessionId; } catch { leader = null; }
                candidates.Add(new WorkspaceTeamClaimCandidate(registration.TeamId, registration.WorkspaceRoot, leader, registration.Enabled));
            }
            var target = candidates.FirstOrDefault(candidate => string.Equals(candidate.TeamId, candidateTeamId, StringComparison.OrdinalIgnoreCase));
            if (target is null) return Error("claim_candidate_missing", "claim candidate not found", 404);
            var decision = WorkspaceTeamClaimPolicy.Decide(root, ownerSessionId, candidates);
            if (decision.Action == WorkspaceTeamClaimAction.UseOwnTeam && string.Equals(decision.TeamId, target.TeamId, StringComparison.OrdinalIgnoreCase))
                return Json(new { ok = true, claimed = true, alreadyOwned = true, teamId = ownerSessionId, migratedFrom = (string?)null });
            string sourceTeamId;
            try { sourceTeamId = WorkspaceTeamClaimPolicy.ResolveClaimSourceTeamId(ownerSessionId, target, candidates); }
            catch (TeamRegistryException ex) { return Error(ex.Code, ex.Message, 409); }
            var backupDir = string.IsNullOrWhiteSpace(options.BackupDirectory) ? null : Path.Combine(options.BackupDirectory!, "m361-claim");
            var outcome = await TeamIdentityMigration.RunAsync(registry, sourceTeamId, ownerSessionId, new Dictionary<string, string>(), backupDir, commit: true, ctx.RequestAborted).ConfigureAwait(false);
            var newTeamKey = TeamKeys.TeamKey(outcome.NewTeam.TeamId);
            var newTeamState = await grains.GetGrain<ITeamGrain>(newTeamKey).GetStateAsync().ConfigureAwait(false);
            var bound = newTeamState;
            if (!string.Equals(newTeamState.LeaderSessionId, ownerSessionId, StringComparison.Ordinal))
            {
                var commands = ctx.RequestServices.GetRequiredService<TeamCommandService>();
                bound = await commands.BindLeaderWithCasAsync(outcome.NewTeam.TeamId, ownerSessionId, newTeamState.LeaderEpoch, null, "workspace-team-claim").ConfigureAwait(false);
            }
            return Json(new { ok = true, claimed = true, alreadyOwned = false, teamId = outcome.NewTeam.TeamId, migratedFrom = sourceTeamId, rewritten = outcome.Storage.GrainRowsRewritten, unmappedMembers = outcome.Storage.UnmappedMemberRows, leaderSessionId = bound.LeaderSessionId, leaderEpoch = bound.LeaderEpoch });
        }
        catch (TeamRegistryException ex) { return Error(ex.Code, ex.Message, 409); }
        catch (IOException ex) { return Error("claim_io_failed", ex.Message, 503, true); }
        catch (UnauthorizedAccessException ex) { return Error("claim_io_failed", ex.Message, 503, true); }
        catch (Exception ex) when (IsSqliteBusy(ex)) { return Error("claim_conflict", "团队正在被其他会话接手，请重试", 409, true); }
        catch (Exception ex) { return Error("claim_failed", ex.InnerException is null ? ex.Message : ex.Message + " | " + ex.InnerException.Message, 500); }
    }

    private static bool IsSqliteBusy(Exception exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is Microsoft.Data.Sqlite.SqliteException sqlite && (sqlite.SqliteErrorCode == 5 || sqlite.SqliteErrorCode == 6)) return true;
            if (current.Message.Contains("database is locked", StringComparison.OrdinalIgnoreCase) || current.Message.Contains("database table is locked", StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    private static IResult Json(object value, int status = 200) => Results.Json(value, JsonOptions, statusCode: status);
    private static IResult Error(string code, string message, int status = 400, bool retryable = false) => Json(new { error = new { code, message, retryable } }, status);
    private static IResult ToolError(string code, string message, int status, bool retryable = false, string source = "owner", bool? executed = null, Dictionary<string, object?>? details = null)
    {
        var error = new Dictionary<string, object?> { ["code"] = code, ["message"] = message, ["retryable"] = retryable, ["source"] = source };
        if (executed.HasValue) error["executed"] = executed.Value;
        if (details is not null) error["details"] = details;
        return Json(new { ok = false, data = (object?)null, error }, status);
    }

    private static async Task<(HostOwnerPrincipal? Owner, IResult? Error)> RequireOwnerAsync(HttpContext ctx)
    {
        var ip = ctx.Connection.RemoteIpAddress;
        if (ip is null || !IPAddress.IsLoopback(ip)) return (null, Error("owner_auth_unavailable", "owner authentication required", 403));
        var authenticator = ctx.RequestServices.GetService<IHostOwnerAuthenticator>();
        var owner = authenticator is null ? null : await authenticator.AuthenticateAsync(ctx, ctx.RequestAborted).ConfigureAwait(false);
        if (owner is null || string.IsNullOrWhiteSpace(owner.OwnerSessionId)) return (null, Error("owner_auth_unavailable", "owner authentication required", 401));
        return (owner, null);
    }

    private static bool TryTeam(HttpContext ctx, out string teamId)
    {
        teamId = (string)(ctx.Request.RouteValues["teamId"] ?? "");
        try { teamId = TeamPathPolicy.ValidateTeamId(teamId); return true; }
        catch { return false; }
    }

    private sealed record TeamContext(HostOwnerPrincipal Owner, string TeamId, TeamState State, ITeamGrain Grain);

    private static async Task<(TeamContext? Ctx, IResult? Error)> RequireTeamAsync(HttpContext ctx, bool requireBound = true)
    {
        var (owner, authError) = await RequireOwnerAsync(ctx);
        if (authError is not null) return (null, authError);
        if (!TryTeam(ctx, out var teamId)) return (null, Error("invalid_team", "invalid teamId", 400));
        var registry = ctx.RequestServices.GetRequiredService<TeamRegistryProvider>();
        if (!registry.Loaded || !registry.Current.TryGet(teamId, out _)) return (null, Error("unknown_team", "unknown team", 404));
        var grain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId));
        TeamState state;
        try { state = await grain.GetStateAsync().ConfigureAwait(false); }
        catch { return (null, Error("authority_unavailable", "team authority unavailable", 503, true)); }
        if (requireBound && string.IsNullOrWhiteSpace(state.LeaderSessionId)) return (null, Error("team_unbound", "team is unbound", 409));
        return (new TeamContext(owner!, teamId, state, grain), null);
    }

    private static bool IsLeader(TeamContext c) => string.Equals(c.State.LeaderSessionId, c.Owner.OwnerSessionId, StringComparison.Ordinal);

    private static (string Role, string? MemberId)? ResolveRealBinding(TeamState state, string ownerSession)
    {
        if (!string.IsNullOrWhiteSpace(state.LeaderSessionId) && string.Equals(state.LeaderSessionId, ownerSession, StringComparison.Ordinal))
            return ("leader", state.LeaderMemberId);
        foreach (var entry in state.MemberIndex.Values)
        {
            if (string.Equals(entry.Status, "active", StringComparison.Ordinal) && entry.ActiveSessionIds.Contains(ownerSession, StringComparer.Ordinal))
                return (entry.Role, entry.MemberId);
        }
        return null;
    }

    private static async Task<(string Raw, Dictionary<string, JsonElement>? Body, IResult? Error)> ReadObjectAsync(HttpContext ctx)
    {
        try
        {
            using var reader = new StreamReader(ctx.Request.Body, Encoding.UTF8);
            var raw = await reader.ReadToEndAsync(ctx.RequestAborted).ConfigureAwait(false);
            if (raw.Length > 262_144) return (raw, null, Error("request_too_large", "request body too large", 413));
            using var doc = JsonDocument.Parse(raw);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return (raw, null, Error("invalid_request", "JSON object required", 400));
            var body = doc.RootElement.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.Clone(), StringComparer.Ordinal);
            return (raw, body, null);
        }
        catch (JsonException) { return ("", null, Error("invalid_request", "invalid JSON", 400)); }
    }

    private static bool Unknown(Dictionary<string, JsonElement> body, params string[] allowed) => body.Keys.Any(k => !allowed.Contains(k, StringComparer.Ordinal));
    private static string? Str(Dictionary<string, JsonElement> body, string key) => body.TryGetValue(key, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    private static bool? Bool(Dictionary<string, JsonElement> body, string key) => body.TryGetValue(key, out var v) && v.ValueKind is JsonValueKind.True or JsonValueKind.False ? v.GetBoolean() : null;
    private static long? Long(Dictionary<string, JsonElement> body, string key) => body.TryGetValue(key, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n) ? n : null;

    private static (int Status, string Code, string Message) MapCommandError(Exception ex)
    {
        var command = TeamCommandErrors.Find(ex);
        var code = command?.Code ?? "operation_failed";
        var status = code.Contains("conflict", StringComparison.Ordinal) || code.Contains("stale", StringComparison.Ordinal) || code.Contains("already", StringComparison.Ordinal) || code.Contains("fence", StringComparison.Ordinal) || code.Contains("leader_epoch", StringComparison.Ordinal) ? 409
            : code.Contains("not_found", StringComparison.Ordinal) ? 404
            : code.Contains("forbidden", StringComparison.Ordinal) ? 403
            : code.Contains("invalid", StringComparison.Ordinal) || code.Contains("required", StringComparison.Ordinal) || code.Contains("expiry", StringComparison.Ordinal) ? 400
            : 400;
        return (status, code, "team command rejected: " + code);
    }

    private static string Fingerprint(string op, string raw) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(op + "|" + raw)));

    private static async Task<IResult> RunLedgerAsync(HttpContext ctx, string teamId, string op, string commandId, string raw, Func<Task<(int Status, string Body)>> action)
    {
        var ledger = ctx.RequestServices.GetRequiredService<HostOwnerCommandLedger>();
        var key = teamId + ":" + op + ":" + commandId;
        var result = await ledger.ExecuteAsync(key, Fingerprint(op, raw), action, ctx.RequestAborted).ConfigureAwait(false);
        return Results.Content(result.Body, "application/json; charset=utf-8", Encoding.UTF8, result.Status);
    }

    private static (string? CommandId, IResult? Error) RequireCommandId(Dictionary<string, JsonElement> body)
    {
        try { return (OpsSafePath.ValidateSafeId(Str(body, "commandId"), "invalid_command_id", 128), null); }
        catch { return (null, Error("invalid_command_id", "commandId is required", 400)); }
    }

    private static string Ser(object value) => JsonSerializer.Serialize(value, JsonOptions);

    private static async Task<IResult> OwnerToolAsync(HttpContext ctx)
    {
        var (ownerOrCtx, error) = await RequireTeamAsync(ctx);
        if (error is not null) return error;
        var c = ownerOrCtx!;
        var toolName = (string)(ctx.Request.RouteValues["toolName"] ?? "");
        var isRead = ReadTools.Contains(toolName);
        if (!isRead && !WriteTools.Contains(toolName)) return ToolError("owner_tool_not_allowed", "tool is not allowed on the owner-tools gateway", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx);
        if (bodyError is not null) return bodyError;
        if (Unknown(body!, "arguments", "commandId", "requestId", "correlationId", "causationId", "toolVersion", "clientInfo")) return ToolError("invalid_request", "invalid request envelope", 400);
        JsonElement arguments;
        if (body!.TryGetValue("arguments", out var args))
        {
            if (args.ValueKind != JsonValueKind.Object) return ToolError("invalid_arguments", "arguments must be an object", 400);
            arguments = args;
        }
        else arguments = JsonDocument.Parse("{}").RootElement.Clone();
        var rawCommandId = Str(body, "commandId");
        var commandId = string.IsNullOrWhiteSpace(rawCommandId) ? null : rawCommandId;
        var rawRequestId = Str(body, "requestId");
        var requestId = !string.IsNullOrWhiteSpace(rawRequestId) ? rawRequestId : (commandId ?? "owner-tool-" + Guid.NewGuid().ToString("N"));
        var effectiveCommandId = commandId ?? requestId;
        var correlation = new HookAuditCorrelation
        {
            RequestId = requestId, EventId = requestId, CommandId = effectiveCommandId,
            CorrelationId = Str(body, "correlationId"), CausationId = Str(body, "causationId"),
        };
        var binding = ResolveRealBinding(c.State, c.Owner.OwnerSessionId);
        if (binding is null) return ToolError("forbidden", "owner session is not bound to this team", 403, false, "authority");
        var role = binding.Value.Role;
        if (role is not ("leader" or "member" or "reviewer" or "analyst") || !ToolPolicyCatalog.IsAllowed(role, toolName))
            return ToolError("forbidden", "role is not allowed to execute tool", 403, false, "authority");
        var bindings = ctx.RequestServices.GetRequiredService<SessionBindingRegistry>();
        var registered = bindings.Register("owner-proof", new[] { new BootstrapSessionBinding { SessionId = c.Owner.OwnerSessionId, TeamId = c.TeamId, Role = role, MemberId = binding.Value.MemberId, LeaderEpoch = c.State.LeaderEpoch } });
        if (!registered.Ok) return ToolError(registered.Code ?? "forbidden", "owner session binding unavailable", 403, false, "authority");
        var dispatcher = ctx.RequestServices.GetRequiredService<AuthorizedToolDispatcher>();
        var perf = ctx.RequestServices.GetService<DebugPerfObserver>();
        var perfStarted = perf?.Enabled == true ? System.Diagnostics.Stopwatch.GetTimestamp() : 0;
        ToolDispatchResult dispatch;
        var previousTopLevelCommandId = ToolRequestContext.TopLevelCommandId.Value;
        ToolRequestContext.TopLevelCommandId.Value = effectiveCommandId;
        try
        {
            dispatch = await dispatcher.DispatchAsync(c.Owner.OwnerSessionId, c.TeamId, toolName, arguments, effectiveCommandId, ctx.RequestAborted, correlation).ConfigureAwait(false);
        }
        finally
        {
            ToolRequestContext.TopLevelCommandId.Value = previousTopLevelCommandId;
        }
        if (perf?.Enabled == true)
        {
            var elapsed = System.Diagnostics.Stopwatch.GetElapsedTime(perfStarted).TotalMilliseconds;
            var ok = dispatch.Status == "ok";
            perf.Record("tool-http", toolName, ok ? "ok" : dispatch.HttpStatus >= 500 ? "server-error" : "client-error", elapsed, errors: ok ? 0 : 1, toolName: toolName, commandId: effectiveCommandId);
        }
        if (dispatch.Status == "ok" && dispatch.Result.HasValue) return Results.Json(dispatch.Result.Value, JsonOptions, statusCode: 200);
        return ToolError(dispatch.ErrorCode.Length > 0 ? dispatch.ErrorCode : "tool_failed", dispatch.Message.Length > 0 ? dispatch.Message : "tool execution failed", dispatch.HttpStatus <= 0 ? 500 : dispatch.HttpStatus, dispatch.Retryable, "authority", dispatch.Executed, dispatch.Details);
    }

    private static async Task<bool> RecordOwnerToolAuditAsync(HttpContext ctx, HostOwnerPrincipal owner, string teamId, string toolName, string requestId, string? commandId, long leaderEpoch, string status, string outcome, string? errorCode, long startedAtMs, long endedAtMs, string raw)
    {
        var sink = ctx.RequestServices.GetService<IHookAuditSink>();
        if (sink is null) return false;
        var context = new HookAuditContext
        {
            RequestId = requestId, HookName = "owner-tools/http", TeamId = teamId, SessionId = owner.OwnerSessionId, Role = "owner", Actor = "owner",
            ToolName = toolName, ToolCategory = "dmt", ToolCallId = requestId, CommandId = commandId, OccurredAtMs = startedAtMs, Authority = null,
        };
        var candidate = new HookAuditToolCallCandidate
        {
            Context = context, ToolName = toolName, ToolCategory = "dmt", ToolCallId = requestId, CommandId = commandId,
            Status = status, Outcome = outcome, ErrorCode = errorCode, StartedAtMs = startedAtMs, EndedAtMs = endedAtMs,
            DurationMs = Math.Max(0, endedAtMs - startedAtMs), Attempts = 1, ResultTruncated = false, ResultSizeBytes = raw.Length,
        };
        try { await sink.RecordToolCallAsync(candidate, ctx.RequestAborted).ConfigureAwait(false); return true; }
        catch { return false; }
    }

    private static object ConfigView(TeamState s) => new
    {
        schemaVersion = 1,
        revision = s.ConfigRevision, source = "team-config", readOnly = false, restartRequiredFields = Array.Empty<string>(),
        effectiveKeys = TeamSettingsPolicy.EffectiveKeys,
        storedOnlyKeys = TeamSettingsPolicy.StoredOnlyKeys,
        warnings = TeamSettingsPolicy.ConfigWarnings(s),
        fields = TeamSettingsPolicy.BuildFields(s).Select(f => new
        {
            key = f.Key, label = f.Label, type = f.Type, value = f.Value, required = f.Required, readOnly = f.ReadOnly,
            restartRequired = f.RestartRequired, effective = f.Effective, group = f.Group, source = f.Source,
            @default = f.DefaultValue, min = f.Min, max = f.Max, aliasOf = f.AliasOf, description = f.Description,
        }).ToList(),
    };

    private static async Task<IResult> ConfigGetAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        return Json(ConfigView(c!.State));
    }

    private static string? ElementStr(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private sealed record ConstraintRuleInfo(bool EnabledByDefault, string Title, string Description, string? TemplateId, string? PromptText, bool PromptCustomizable);

    private static string ConstraintTriggerLabel(string trigger) => trigger switch
    {
        "turn/start" => "轮次开始",
        "turn/end" => "轮次结束",
        "tools/pre-execute" => "工具开始（执行前）",
        "tools/post-execute" => "工具结束（执行后）",
        "timer/tick" => "定时巡检",
        "context/prepare" => "上下文准备",
        _ => string.IsNullOrWhiteSpace(trigger) ? "未指定" : trigger,
    };

    private static string ConstraintActionLabel(string type) => type switch
    {
        "moss.prompt.inject" => "立刻提示",
        "moss.notify.send" => "追加提示",
        "moss.timer.sync" => "同步定时器",
        "moss.context.archive" => "归档会话上下文",
        "moss.member.readyToRest" => "清除准备休息标记",
        "moss.context.pruneToolResults" => "裁剪旧工具结果",
        "moss.context.compact" => "压缩上下文",
        "moss.attach.suggestPaths" => "交付附件引导",
        _ => string.IsNullOrWhiteSpace(type) ? "未指定" : type,
    };

    private static bool TryRuleInfo(string documentJson, string ruleId, out ConstraintRuleInfo info)
    {
        info = new ConstraintRuleInfo(true, ruleId, "", null, null, false);
        try
        {
            using var doc = JsonDocument.Parse(documentJson);
            if (!doc.RootElement.TryGetProperty("rules", out var rules) || rules.ValueKind != JsonValueKind.Array) return false;
            foreach (var rule in rules.EnumerateArray())
            {
                if (rule.ValueKind != JsonValueKind.Object) continue;
                if (!string.Equals(ElementStr(rule, "ruleId"), ruleId, StringComparison.Ordinal)) continue;
                var enabledByDefault = !(rule.TryGetProperty("enabled", out var enabled) && enabled.ValueKind == JsonValueKind.False);
                var templateId = ElementStr(rule, "templateId");
                var promptText = ElementStr(rule, "promptText");
                var customizable = false;
                if (!string.IsNullOrEmpty(templateId) && rule.TryGetProperty("actions", out var actions) && actions.ValueKind == JsonValueKind.Array)
                    foreach (var action in actions.EnumerateArray())
                    {
                        if (action.ValueKind != JsonValueKind.Object) continue;
                        var actionType = ElementStr(action, "type");
                        if (actionType is "moss.prompt.inject" or "moss.notify.send") { customizable = true; break; }
                    }
                info = new ConstraintRuleInfo(enabledByDefault, ElementStr(rule, "title") ?? ruleId, ElementStr(rule, "description") ?? "", templateId, promptText, customizable);
                return true;
            }
        }
        catch (JsonException) { return false; }
        return false;
    }

    private static object ConstraintRulesView(TeamState s, ConstraintRuleSetSnapshot? active)
    {
        var overrides = TeamSettingsPolicy.ResolveConstraintRuleOverrides(s.ConfigValues);
        var prompts = TeamSettingsPolicy.ResolveConstraintPromptOverrides(s.ConfigValues);
        var rules = new List<object>();
        var ruleIds = new HashSet<string>(StringComparer.Ordinal);
        if (active is not null)
        {
            try
            {
                using var doc = JsonDocument.Parse(active.DocumentJson);
                if (doc.RootElement.TryGetProperty("rules", out var rulesEl) && rulesEl.ValueKind == JsonValueKind.Array)
                {
                    foreach (var rule in rulesEl.EnumerateArray())
                    {
                        if (rule.ValueKind != JsonValueKind.Object) continue;
                        var ruleId = ElementStr(rule, "ruleId");
                        if (string.IsNullOrEmpty(ruleId)) continue;
                        ruleIds.Add(ruleId);
                        var enabledByDefault = !(rule.TryGetProperty("enabled", out var enabledEl) && enabledEl.ValueKind == JsonValueKind.False);
                        var enabled = overrides.TryGetValue(ruleId, out var overriddenEnabled) ? overriddenEnabled : enabledByDefault;
                        var roleScopes = new List<string>();
                        if (rule.TryGetProperty("scope", out var scopeEl) && scopeEl.ValueKind == JsonValueKind.Object && scopeEl.TryGetProperty("roles", out var rolesEl) && rolesEl.ValueKind == JsonValueKind.Array)
                            foreach (var item in rolesEl.EnumerateArray()) if (item.ValueKind == JsonValueKind.String && item.GetString() is { Length: > 0 } role) roleScopes.Add(role);
                        var actions = new List<object>();
                        var actionTypes = new List<string>();
                        if (rule.TryGetProperty("actions", out var actionsEl) && actionsEl.ValueKind == JsonValueKind.Array)
                            foreach (var action in actionsEl.EnumerateArray())
                            {
                                if (action.ValueKind != JsonValueKind.Object) continue;
                                var actionType = ElementStr(action, "type") ?? "";
                                actionTypes.Add(actionType);
                                actions.Add(new { actionId = ElementStr(action, "actionId") ?? "", type = actionType, label = ConstraintActionLabel(actionType), content = actionType is "moss.prompt.inject" or "moss.notify.send" });
                            }
                        var templateId = ElementStr(rule, "templateId");
                        var customizable = !string.IsNullOrEmpty(templateId) && actionTypes.Any(t => t is "moss.prompt.inject" or "moss.notify.send");
                        var defaultPromptText = customizable ? (ElementStr(rule, "promptText") ?? "") : "";
                        var customPrompt = "";
                        var hasPrompt = false;
                        if (customizable && prompts.TryGetValue(ruleId, out var resolvedPrompt)) { customPrompt = resolvedPrompt; hasPrompt = true; }
                        rules.Add(new
                        {
                            ruleId, title = ElementStr(rule, "title") ?? ruleId, trigger = ElementStr(rule, "trigger") ?? "",
                            checkpointLabel = ConstraintTriggerLabel(ElementStr(rule, "trigger") ?? ""),
                            description = ElementStr(rule, "description") ?? "",
                            conditionText = ElementStr(rule, "description") ?? "",
                            disposition = ElementStr(rule, "disposition") ?? "", severity = ElementStr(rule, "severity") ?? "",
                            roleScopes, actions, enabledByDefault, enabled, overridden = overrides.ContainsKey(ruleId) && overrides[ruleId] != enabledByDefault,
                            templateId, promptCustomizable = customizable, defaultPromptText,
                            promptText = customPrompt, promptOverridden = hasPrompt,
                        });
                    }
                }
            }
            catch (JsonException) { /* unreadable document reports as unavailable */ }
        }
        var applied = overrides.Where(pair => ruleIds.Contains(pair.Key)).OrderBy(pair => pair.Key, StringComparer.Ordinal)
            .Select(pair => new { ruleId = pair.Key, enabled = pair.Value }).ToList();
        return new
        {
            ok = true, available = active is not null, teamId = s.TeamId, configRevision = s.ConfigRevision,
            ruleSetRevision = active?.Revision, sourceHash = active?.SourceHash,
            rules, overrides = applied,
        };
    }

    private static async Task<IResult> ConstraintRulesGetAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        var store = ctx.RequestServices.GetService<ConstraintRuleSetStore>();
        ConstraintRuleSetSnapshot? active = null;
        if (store is not null) { store.EnsureFreshFromFile(); active = store.TryGetActive(); }
        return Json(ConstraintRulesView(c!.State, active));
    }

    private static async Task<IResult> ConstraintRulePostAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "ruleId", "enabled", "expectedRevision", "commandId", "expectedLeaderEpoch")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var ruleId = Str(body!, "ruleId");
        if (string.IsNullOrWhiteSpace(ruleId) || !TeamSettingsPolicy.IsConstraintRuleId(ruleId)) return Error("invalid_field", "ruleId is invalid", 400);
        var enabled = Bool(body!, "enabled"); if (enabled is null) return Error("invalid_field", "enabled boolean required", 400);
        var expectedRevision = Long(body!, "expectedRevision"); if (expectedRevision is null || expectedRevision < 0) return Error("revision_required", "expectedRevision required", 400);
        var expectedEpoch = Long(body!, "expectedLeaderEpoch") ?? c!.State.LeaderEpoch;
        var store = ctx.RequestServices.GetService<ConstraintRuleSetStore>();
        if (store is not null) store.EnsureFreshFromFile();
        var active = store?.TryGetActive();
        if (active is null) return Error("constraint_rule_set_unavailable", "constraint rule set unavailable", 409);
        if (!TryRuleInfo(active.DocumentJson, ruleId!, out var ruleInfo)) return Error("unknown_rule", "unknown constraint rule", 404);
        var enabledByDefault = ruleInfo.EnabledByDefault;
        var key = TeamSettingsPolicy.ConstraintRuleKey(ruleId!);
        var storedValue = enabled!.Value == enabledByDefault ? null : (enabled.Value ? "true" : "false");
        return await RunLedgerAsync(ctx, c!.TeamId, "settings.constraint-rule", commandId!, raw, async () =>
        {
            try
            {
                var updated = await c.Grain.PatchConfigAsync(null, new Dictionary<string, string?> { [key] = storedValue }, expectedRevision, expectedEpoch).ConfigureAwait(false);
                return (200, Ser(new { ok = true, revision = updated.ConfigRevision, changedRuleId = ruleId, enabled = enabled.Value, overridden = storedValue is not null, state = ConstraintRulesView(updated, active) }));
            }
            catch (Exception ex)
            {
                var m = MapCommandError(ex);
                var code = m.Code == "config_revision_conflict" ? "revision_conflict" : m.Code == "invalid_config" ? "invalid_field" : m.Code;
                return (m.Status, Ser(new { error = new { code, message = m.Message, retryable = false } }));
            }
        }).ConfigureAwait(false);
    }


    private static async Task<IResult> ConstraintRulePromptPostAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "ruleId", "promptText", "expectedRevision", "commandId", "expectedLeaderEpoch")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var ruleId = Str(body!, "ruleId");
        if (string.IsNullOrWhiteSpace(ruleId) || !TeamSettingsPolicy.IsConstraintRuleId(ruleId)) return Error("invalid_field", "ruleId is invalid", 400);
        var expectedRevision = Long(body!, "expectedRevision"); if (expectedRevision is null || expectedRevision < 0) return Error("revision_required", "expectedRevision required", 400);
        var expectedEpoch = Long(body!, "expectedLeaderEpoch") ?? c!.State.LeaderEpoch;
        if (!body!.TryGetValue("promptText", out var promptEl)) return Error("invalid_field", "promptText is required", 400);
        string? promptRaw;
        if (promptEl.ValueKind == JsonValueKind.Null) promptRaw = null;
        else if (promptEl.ValueKind == JsonValueKind.String) promptRaw = promptEl.GetString();
        else return Json(new { error = new { code = "invalid_field", message = "promptText must be a string or null", retryable = false, fields = new Dictionary<string, string> { ["promptText"] = "must be string or null" } } }, 400);
        if (!TeamSettingsPolicy.TryNormalizeConstraintPrompt(promptRaw, out var storedValue))
            return Json(new { error = new { code = "invalid_field", message = $"promptText must be a single line of 1..{TeamSettingsPolicy.MaxConstraintPromptCodePoints} Unicode code points without control characters", retryable = false, fields = new Dictionary<string, string> { ["promptText"] = $"must be 1..{TeamSettingsPolicy.MaxConstraintPromptCodePoints} code points without control characters" } } }, 400);
        var store = ctx.RequestServices.GetService<ConstraintRuleSetStore>();
        if (store is not null) store.EnsureFreshFromFile();
        var active = store?.TryGetActive();
        if (active is null) return Error("constraint_rule_set_unavailable", "constraint rule set unavailable", 409);
        if (!TryRuleInfo(active.DocumentJson, ruleId!, out var info)) return Error("unknown_rule", "unknown constraint rule", 404);
        if (!info.PromptCustomizable) return Error("rule_not_customizable", "constraint rule has no customizable prompt", 400);
        var key = TeamSettingsPolicy.ConstraintPromptKey(ruleId!);
        return await RunLedgerAsync(ctx, c!.TeamId, "settings.constraint-rule-prompt", commandId!, raw, async () =>
        {
            try
            {
                var updated = await c.Grain.PatchConfigAsync(null, new Dictionary<string, string?> { [key] = storedValue }, expectedRevision, expectedEpoch).ConfigureAwait(false);
                return (200, Ser(new { ok = true, revision = updated.ConfigRevision, changedRuleId = ruleId, promptText = storedValue ?? "", defaultPromptText = info.PromptText ?? "", promptOverridden = storedValue is not null, state = ConstraintRulesView(updated, active) }));
            }
            catch (Exception ex)
            {
                var m = MapCommandError(ex);
                var code = m.Code == "config_revision_conflict" ? "revision_conflict" : m.Code == "invalid_config" ? "invalid_field" : m.Code;
                return (m.Status, Ser(new { error = new { code, message = m.Message, retryable = false } }));
            }
        }).ConfigureAwait(false);
    }

    private static string CleanBoardMessage(string code, string message)
    {
        const string prefix = BoardTaskErrors.Prefix;
        if (string.IsNullOrEmpty(message) || !message.StartsWith(prefix, StringComparison.Ordinal)) return message;
        var rest = message.Substring(prefix.Length);
        var codePrefix = code + ": ";
        return rest.StartsWith(codePrefix, StringComparison.Ordinal) ? rest.Substring(codePrefix.Length) : rest;
    }

    private static async Task<IResult> UserCompleteTaskAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        var rawTaskId = (string)(ctx.Request.RouteValues["taskId"] ?? "");
        string taskId;
        try { taskId = BoardTaskValidation.ValidateTaskId(rawTaskId); }
        catch { return Error("invalid_field", "taskId is invalid", 400); }
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "commandId", "comment", "expectedRev", "expectedLeaderEpoch")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        string? comment = null;
        if (body!.TryGetValue("comment", out var commentEl) && commentEl.ValueKind != JsonValueKind.Null)
        {
            if (commentEl.ValueKind != JsonValueKind.String) return Error("invalid_field", "comment must be a string", 400);
            var trimmed = (commentEl.GetString() ?? "").Trim();
            if (trimmed.Length > 0)
            {
                var codePoints = 0;
                foreach (var _ in trimmed.EnumerateRunes()) codePoints++;
                if (trimmed.Any(char.IsControl) || codePoints > 500) return Error("invalid_field", "comment must be up to 500 code points without control characters", 400);
                comment = trimmed;
            }
        }
        long? expectedRev = null;
        if (body.TryGetValue("expectedRev", out var revEl) && revEl.ValueKind != JsonValueKind.Null)
        {
            if (revEl.ValueKind != JsonValueKind.Number || !revEl.TryGetInt64(out var rev) || rev < 1) return Error("invalid_field", "expectedRev must be a positive integer", 400);
            expectedRev = rev;
        }
        return await RunLedgerAsync(ctx, c!.TeamId, "tasks.user-complete", commandId!, raw, async () =>
        {
            try
            {
                var grain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<ITaskGrain>(TeamKeys.TaskKey(c.TeamId, taskId));
                var result = await grain.CompleteTaskAsync(new TaskSubmitRequest
                {
                    CommandId = commandId!, TaskId = taskId, ExpectedRev = expectedRev, CommentPreview = comment, TextRef = null,
                    ActorSessionId = c.Owner.OwnerSessionId, ActorKind = "user", ActorMemberId = null,
                }).ConfigureAwait(false);
                var subtree = result.SubtreeReview is { } review ? new { taskId = review.TaskId, childCount = review.ChildCount, unclosedCount = review.UnclosedCount, childIds = review.ChildIds } : null;
                return (200, Ser(new { ok = true, taskId = result.TaskId, status = result.Status, stage = result.Stage, flow = result.Flow, rev = result.Rev, eventTypes = result.EventTypes, replayed = result.Replayed, subtreeReview = subtree }));
            }
            catch (Exception ex)
            {
                var board = BoardTaskErrors.Find(ex);
                if (board is null) return (500, Ser(new { error = new { code = "operation_failed", message = "user completion failed", retryable = true } }));
                var message = CleanBoardMessage(board.Code, board.Message);
                var status = board.Code switch
                {
                    "user_completion_required" => 403,
                    "task_not_found" => 404,
                    "invalid_transition" or "task_blocked" or "rev_conflict" or "task_removed" or "task_archived" or "idempotency_conflict" or "command_id_conflict" => 409,
                    _ => 400,
                };
                var code = board.Code == "invalid_task_id" ? "invalid_field" : board.Code;
                return (status, Ser(new { error = new { code, message, retryable = false } }));
            }
        }).ConfigureAwait(false);
    }

    private static async Task<IResult> ConfigPostAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "expectedRevision", "commandId", "patch", "expectedLeaderEpoch")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var expectedRevision = Long(body!, "expectedRevision"); if (expectedRevision is null || expectedRevision < 0) return Error("revision_required", "expectedRevision required", 400);
        if (!body!.TryGetValue("patch", out var patchEl) || patchEl.ValueKind != JsonValueKind.Object) return Error("invalid_field", "patch object required", 400);
        var patch = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (var p in patchEl.EnumerateObject())
        {
            if (p.Value.ValueKind is JsonValueKind.Null) patch[p.Name] = null;
            else if (p.Value.ValueKind == JsonValueKind.String) patch[p.Name] = p.Value.GetString();
            else { var bad = Json(new { error = new { code = "invalid_field", message = "invalid field value", retryable = false, fields = new Dictionary<string, string> { [p.Name] = "must be string or null" } } }, 400); return bad; }
        }
        var expectedEpoch = Long(body!, "expectedLeaderEpoch") ?? c!.State.LeaderEpoch;
        return await RunLedgerAsync(ctx, c!.TeamId, "settings.config", commandId!, raw, async () =>
        {
            var fresh = await c.Grain.GetStateAsync().ConfigureAwait(false);
            var normalized = TeamSettingsPolicy.NormalizePatch(patch, fresh.ConfigValues);
            if (!normalized.Ok)
                return (400, Ser(new { error = new { code = "invalid_field", message = normalized.Message, retryable = false, fields = new Dictionary<string, string> { [normalized.Field!] = normalized.Message! } } }));
            try
            {
                var updated = await c.Grain.PatchConfigAsync(null, normalized.Normalized, expectedRevision, expectedEpoch).ConfigureAwait(false);
                return (200, Ser(new { ok = true, revision = updated.ConfigRevision, changedFields = patch.Keys.OrderBy(k => k, StringComparer.Ordinal).ToList(), restartRequired = false, executed = true, state = ConfigView(updated) }));
            }
            catch (Exception ex) { var m = MapCommandError(ex); var code = m.Code == "config_revision_conflict" ? "revision_conflict" : m.Code == "invalid_config" ? "invalid_field" : m.Code; return (m.Status, Ser(new { error = new { code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static object LeaderModeView(TeamState s)
    {
        var configured = s.LeaderMode.HeroToolBlacklist is { Count: > 0 } ? s.LeaderMode.HeroToolBlacklist : DshMossTeam.Platform.LeaderModes.DefaultHeroToolBlacklist.ToList();
        var rawMode = s.LeaderMode.UpdatedAtMs > 0 ? s.LeaderMode.Mode : (s.Commander.Enabled || s.CommanderEnabled ? LeaderModes.Commander : LeaderModes.Normal);
        var valid = DshMossTeam.Platform.LeaderModes.IsMode(rawMode);
        return new
        {
            mode = valid ? rawMode : "invalid",
            valid,
            modes = LeaderModes.All,
            ownerSessionId = s.LeaderMode.OwnerSessionId,
            leaderEpoch = s.LeaderMode.LeaderEpoch,
            revision = s.LeaderMode.Revision,
            updatedAtMs = s.LeaderMode.UpdatedAtMs,
            toolPolicyRevision = s.ToolPolicyRevision,
            commander = new { enabled = s.Commander.Enabled, defaultWhitelist = DshMossTeam.Platform.LeaderModes.DefaultCommanderWhitelist, whitelist = s.Commander.Whitelist, effectiveWhitelist = LeaderPolicy.CommanderPatterns(TeamAuthority.SnapshotOf(s)), whitelistRevision = s.Commander.WhitelistRevision },
            hero = new { toolBlacklist = configured, fallbackToDefault = s.LeaderMode.HeroBlacklistFallback, rejectedEntries = s.LeaderMode.HeroBlacklistRejected },
        };
    }

    private static async Task<IResult> LeaderModeGetAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        return Json(LeaderModeView(c!.State));
    }

    private static async Task<IResult> LeaderModePostAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "mode", "expectedLeaderEpoch", "commandId", "heroToolBlacklist")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var mode = Str(body!, "mode");
        if (string.IsNullOrWhiteSpace(mode)) return Error("invalid_field", "mode required", 400);
        var epoch = Long(body!, "expectedLeaderEpoch"); if (epoch is null) return Error("leader_epoch_required", "expectedLeaderEpoch required", 400);
        List<string>? heroBlacklist = null;
        if (body!.TryGetValue("heroToolBlacklist", out var hb))
        {
            if (hb.ValueKind != JsonValueKind.Array) return Error("invalid_field", "heroToolBlacklist must be array", 400);
            heroBlacklist = new List<string>();
            foreach (var item in hb.EnumerateArray()) { if (item.ValueKind != JsonValueKind.String) return Error("invalid_field", "heroToolBlacklist must contain strings", 400); heroBlacklist.Add(item.GetString()!); }
        }
        return await RunLedgerAsync(ctx, c.TeamId, "settings.leader-mode", commandId!, raw, async () =>
        {
            try
            {
                var updated = await c.Grain.SetLeaderModeAsync(c.Owner.OwnerSessionId, mode!, heroBlacklist, epoch).ConfigureAwait(false);
                var cache = ctx.RequestServices.GetService<AuthoritySnapshotCache>();
                if (cache is not null) await cache.RefreshAsync(c.TeamId, ctx.RequestAborted).ConfigureAwait(false);
                return (200, Ser(new { ok = true, state = LeaderModeView(updated), executed = true }));
            }
            catch (Exception ex) { var m = MapCommandError(ex); return (m.Status, Ser(new { error = new { code = m.Code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static ContextPrunePolicy ContextPrunePolicyOf(TeamState s) =>
        s.Facets is not null && s.Facets.TryGetValue(ContextPrunePolicy.FacetKey, out var raw) ? ContextPrunePolicy.Parse(raw) : ContextPrunePolicy.Defaults;

    private static object ContextPruneView(TeamState s)
    {
        var policy = ContextPrunePolicyOf(s);
        return new
        {
            defaultTurns = policy.DefaultTurns,
            rules = policy.Rules.Select(r => new { tool = r.Tool, turns = r.Turns }).ToList(),
            revision = policy.Revision,
            placeholderTemplate = ContextPrunePolicy.PlaceholderTemplate,
            placeholderVersion = 1,
            owner = "orleans",
            hook = HookProtocol.ContextPrune,
            actionKinds = new[] { "moss.context.replaceToolResult", "moss.context.pruneToolResults" },
            readOnly = false,
            warnings = policy.Warnings,
        };
    }

    private static async Task<IResult> ContextPruneGetAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        return Json(ContextPruneView(c!.State));
    }

    private static async Task<IResult> ContextPrunePostAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "defaultTurns", "rules", "expectedLeaderEpoch", "commandId")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var epoch = Long(body!, "expectedLeaderEpoch"); if (epoch is null) return Error("leader_epoch_required", "expectedLeaderEpoch required", 400);
        var current = ContextPrunePolicyOf(c.State);
        var defaultTurns = current.DefaultTurns;
        if (body!.TryGetValue("defaultTurns", out var dtEl))
        {
            if (dtEl.ValueKind != JsonValueKind.Number || !dtEl.TryGetInt32(out var dt) || dt < 0 || dt > 1000) return Error("invalid_field", "defaultTurns must be integer 0..1000", 400);
            defaultTurns = dt;
        }
        var rules = current.Rules.ToList();
        if (body.TryGetValue("rules", out var rulesEl))
        {
            if (rulesEl.ValueKind != JsonValueKind.Array) return Error("invalid_field", "rules must be array", 400);
            rules = new List<ContextPruneRule>();
            foreach (var item in rulesEl.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object) return Error("invalid_field", "rule must be object", 400);
                var tool = item.TryGetProperty("tool", out var toolEl) && toolEl.ValueKind == JsonValueKind.String ? (toolEl.GetString() ?? "").Trim() : "";
                var turns = 0;
                var turnsOk = item.TryGetProperty("turns", out var turnsEl) && turnsEl.ValueKind == JsonValueKind.Number && turnsEl.TryGetInt32(out turns) && turns >= 0 && turns <= 1000;
                if (tool.Length == 0 || tool.Length > 64 || tool.Any(ch => !(char.IsAsciiLetterOrDigit(ch) || ch is '_' or '-' or '.' or '*')) || !turnsOk) return Error("invalid_field", "each rule requires tool (<=64 safe chars) and turns (0..1000)", 400);
                if (rules.Any(r => string.Equals(r.Tool, tool, StringComparison.Ordinal))) return Error("invalid_field", "duplicate rule tool", 400);
                rules.Add(new ContextPruneRule(tool, turns));
            }
        }
        var next = new ContextPrunePolicy(defaultTurns, rules, current.Revision + 1, []);
        return await RunLedgerAsync(ctx, c.TeamId, "settings.context-prune", commandId!, raw, async () =>
        {
            try
            {
                var updated = await c.Grain.SetFacetAsync(ContextPrunePolicy.FacetKey, next.ToJson(next.Revision), epoch).ConfigureAwait(false);
                var cache = ctx.RequestServices.GetService<AuthoritySnapshotCache>();
                if (cache is not null) await cache.RefreshAsync(c.TeamId, ctx.RequestAborted).ConfigureAwait(false);
                return (200, Ser(new { ok = true, state = ContextPruneView(updated), executed = true }));
            }
            catch (Exception ex) { var m = MapCommandError(ex); return (m.Status, Ser(new { error = new { code = m.Code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static async Task<IResult> ContextPruneDecisionsAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        var limit = 50;
        if (ctx.Request.Query.TryGetValue("limit", out var rawLimit) && int.TryParse(rawLimit.FirstOrDefault(), out var parsed)) limit = Math.Clamp(parsed, 1, 256);
        var items = ContextPruneLedger.Recent(c.TeamId, limit).Select(d => new
        {
            decisionId = d.DecisionId, sessionId = d.SessionId, role = d.Role, memberId = d.MemberId, teamId = d.TeamId, turn = d.TurnId, decidedAtMs = d.DecidedAtMs,
            policyRevision = d.PolicyRevision, defaultTurns = d.DefaultTurns, placeholderTemplate = d.PlaceholderTemplate, placeholderVersion = d.PlaceholderVersion,
            pruned = d.PruneCount, kept = d.Items.Count - d.PruneCount, reasons = d.Reasons,
            items = d.Items.Select(i => new { @ref = i.Ref, toolName = i.ToolName, producedTurn = i.ProducedTurn, ageTurns = i.AgeTurns, keepTurns = i.KeepTurns, action = i.Action }).ToList(),
        }).ToList();
        return Json(new { teamId = c.TeamId, count = items.Count, items });
    }

    private static object CommanderView(TeamState s) => new
    {
        enabled = s.Commander.Enabled, ownerSession = s.Commander.OwnerSessionId, leaderEpoch = s.Commander.LeaderEpoch,
        whitelistRevision = s.Commander.WhitelistRevision, whitelist = s.Commander.Whitelist, updatedAtMs = s.Commander.UpdatedAtMs,
    };

    private static async Task<IResult> CommanderGetAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        return Json(CommanderView(c!.State));
    }

    private static async Task<IResult> CommanderPostAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "enabled", "whitelist", "expectedLeaderEpoch", "commandId")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var enabled = Bool(body!, "enabled"); if (enabled is null) return Error("invalid_field", "enabled boolean required", 400);
        var epoch = Long(body!, "expectedLeaderEpoch"); if (epoch is null) return Error("leader_epoch_required", "expectedLeaderEpoch required", 400);
        List<string>? whitelist = null;
        if (body!.TryGetValue("whitelist", out var wl))
        {
            if (wl.ValueKind != JsonValueKind.Array) return Error("invalid_field", "whitelist must be array", 400);
            whitelist = new List<string>();
            foreach (var item in wl.EnumerateArray()) { if (item.ValueKind != JsonValueKind.String) return Error("invalid_field", "whitelist must contain strings", 400); whitelist.Add(item.GetString()!); }
        }
        return await RunLedgerAsync(ctx, c.TeamId, "settings.commander", commandId!, raw, async () =>
        {
            try { var updated = await c.Grain.SetCommanderWithOptionsAsync(enabled.Value, whitelist, epoch).ConfigureAwait(false); return (200, Ser(new { ok = true, state = CommanderView(updated), executed = true })); }
            catch (Exception ex) { var m = MapCommandError(ex); return (m.Status, Ser(new { error = new { code = m.Code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static object CoopView(TeamState s, long now)
    {
        var configured = TeamSettingsPolicy.ResolveCoopTtl(s.ConfigValues);
        return new
        {
            enabled = s.Coop.Enabled, status = !s.Coop.Enabled ? "off" : s.Coop.ExpiresAtMs <= now ? "expired" : "on", expiresAtMs = s.Coop.ExpiresAtMs,
            ttlMs = s.Coop.ExpiresAtMs is long exp ? Math.Max(0, exp - now) : (long?)null, leaderEpoch = s.Coop.LeaderEpoch, ownerSession = s.Coop.OwnerSessionId, updatedAtMs = s.Coop.UpdatedAtMs,
            configuredTtlMinutes = configured.Minutes, ttlSource = configured.Source,
            warnings = configured.StoredError is null ? Array.Empty<string>() : new[] { configured.StoredError },
        };
    }

    private static async Task<IResult> CoopGetAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        return Json(CoopView(c!.State, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
    }

    private static async Task<IResult> CoopPostAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "enabled", "ttlMs", "expectedLeaderEpoch", "commandId")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var enabled = Bool(body!, "enabled"); if (enabled is null) return Error("invalid_field", "enabled boolean required", 400);
        var epoch = Long(body!, "expectedLeaderEpoch"); if (epoch is null) return Error("leader_epoch_required", "expectedLeaderEpoch required", 400);
        var ttl = Long(body!, "ttlMs");
        if (ttl is not null && (ttl < 30_000 || ttl > 86_400_000)) return Error("invalid_ttl", "ttlMs must be 30000..86400000", 400);
        return await RunLedgerAsync(ctx, c.TeamId, "settings.coop", commandId!, raw, async () =>
        {
            try
            {
                var fresh = await c.Grain.GetStateAsync().ConfigureAwait(false);
                var configured = TeamSettingsPolicy.ResolveCoopTtl(fresh.ConfigValues);
                var effectiveTtlMs = configured.Explicit ? configured.Minutes * 60_000L : ttl ?? configured.Minutes * 60_000L;
                var ttlSource = configured.Explicit ? "team-config" : ttl is not null ? "request" : "default";
                var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                long? expires = enabled.Value ? now + effectiveTtlMs : null;
                var updated = await c.Grain.SetCooperativeWithOptionsAsync(enabled.Value, expires, epoch).ConfigureAwait(false);
                return (200, Ser(new
                {
                    ok = true, state = CoopView(updated, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()), executed = true,
                    effectiveTtlMs = enabled.Value ? effectiveTtlMs : (long?)null, ttlSource,
                    configuredTtlMinutes = configured.Minutes,
                }));
            }
            catch (Exception ex) { var m = MapCommandError(ex); return (m.Status, Ser(new { error = new { code = m.Code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static async Task<IResult> RuntimeGetAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        var s = c!.State;
        return Json(new { teamId = c.TeamId, leaderBound = !string.IsNullOrWhiteSpace(s.LeaderSessionId), leaderEpoch = s.LeaderEpoch, authoritySeq = s.AuthoritySeq, configRevision = s.ConfigRevision, rosterRevision = s.RosterRevision, modelPolicyRevision = s.ModelPolicyRevision, modelPolicyId = s.ModelPolicyId, commanderEnabled = s.Commander.Enabled, cooperativeEnabled = s.Coop.Enabled, coopStatus = s.Coop.Status, initialized = s.Initialized });
    }

    private static async Task<IResult> CollaborationGetAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        var s = c!.State;
        return Json(new
        {
            rosterRevision = s.RosterRevision, readOnly = false,
            leader = new { memberId = s.LeaderMemberId, bound = !string.IsNullOrWhiteSpace(s.LeaderSessionId), leaderEpoch = s.LeaderEpoch },
            currentSession = c.Owner.OwnerSessionId,
            members = s.MemberIndex.Values.OrderBy(m => m.MemberId, StringComparer.Ordinal).Select(m => new { memberId = m.MemberId, name = m.Name, role = m.Role, status = m.Status, activeSessionIds = m.ActiveSessionIds, rev = m.Rev, updatedAtMs = m.UpdatedAtMs }).ToList(),
            roles = RoleOrder.Select(r => new { role = r, permissions = s.RolePermissions.TryGetValue(r, out var p) ? p : new List<string>() }).ToList(),
        });
    }

    private static async Task<IResult> MemberUpsertAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "memberId", "name", "role", "sessionId", "expectedRosterRevision", "expectedLeaderEpoch", "commandId")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var memberId = Str(body!, "memberId"); var name = Str(body!, "name"); var role = Str(body!, "role");
        if (string.IsNullOrWhiteSpace(memberId) || string.IsNullOrWhiteSpace(name) || role is null || !ValidRoles.Contains(role)) return Error("invalid_field", "memberId/name/valid role required", 400);
        var rosterRev = Long(body!, "expectedRosterRevision"); var epoch = Long(body!, "expectedLeaderEpoch");
        if (rosterRev is null || epoch is null) return Error("revision_required", "expectedRosterRevision and expectedLeaderEpoch required", 400);
        var sessionId = Str(body!, "sessionId");
        return await RunLedgerAsync(ctx, c.TeamId, "collab.member.upsert", commandId!, raw, async () =>
        {
            try { var updated = await c.Grain.UpsertMemberAsync(memberId, name, role, sessionId, null, rosterRev, epoch).ConfigureAwait(false); return (200, Ser(new { ok = true, rosterRevision = updated.RosterRevision, executed = true })); }
            catch (Exception ex) { var m = MapCommandError(ex); var code = m.Code.Replace("member_", ""); if (code == "revision_conflict") code = "roster_revision_conflict"; return (m.Status, Ser(new { error = new { code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static async Task<IResult> MemberRoleAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "memberId", "role", "expectedRosterRevision", "expectedLeaderEpoch", "commandId")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var memberId = Str(body!, "memberId"); var role = Str(body!, "role");
        if (string.IsNullOrWhiteSpace(memberId) || role is null || !ValidRoles.Contains(role)) return Error("invalid_field", "memberId/valid role required", 400);
        var rosterRev = Long(body!, "expectedRosterRevision"); var epoch = Long(body!, "expectedLeaderEpoch");
        if (rosterRev is null || epoch is null) return Error("revision_required", "expectedRosterRevision and expectedLeaderEpoch required", 400);
        return await RunLedgerAsync(ctx, c.TeamId, "collab.member.role", commandId!, raw, async () =>
        {
            try { var updated = await c.Grain.ChangeMemberRoleAsync(memberId, role, rosterRev, epoch).ConfigureAwait(false); return (200, Ser(new { ok = true, rosterRevision = updated.RosterRevision, executed = true })); }
            catch (Exception ex) { var m = MapCommandError(ex); var code = m.Code.Replace("member_", ""); if (code == "revision_conflict") code = "roster_revision_conflict"; return (m.Status, Ser(new { error = new { code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static async Task<IResult> MemberSessionBindAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "memberId", "sessionId", "descriptor", "expectedRosterRevision", "expectedLeaderEpoch", "commandId")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var memberId = Str(body!, "memberId"); var sessionId = Str(body!, "sessionId"); var rosterRev = Long(body!, "expectedRosterRevision"); var epoch = Long(body!, "expectedLeaderEpoch");
        if (string.IsNullOrWhiteSpace(memberId) || string.IsNullOrWhiteSpace(sessionId) || rosterRev is null || epoch is null) return Error("invalid_field", "memberId/sessionId/revisions required", 400);
        return await RunLedgerAsync(ctx, c.TeamId, "collab.member.session.bind", commandId!, raw, async () =>
        {
            try { var updated = await c.Grain.BindMemberSessionAsync(memberId, sessionId, Str(body!, "descriptor"), rosterRev, epoch).ConfigureAwait(false); return (200, Ser(new { ok = true, rosterRevision = updated.RosterRevision, executed = true })); }
            catch (Exception ex) { var m = MapCommandError(ex); return (m.Status, Ser(new { error = new { code = m.Code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static async Task<IResult> MemberSessionUnbindAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "memberId", "sessionId", "expectedRosterRevision", "expectedLeaderEpoch", "commandId")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var memberId = Str(body!, "memberId"); var sessionId = Str(body!, "sessionId"); var rosterRev = Long(body!, "expectedRosterRevision"); var epoch = Long(body!, "expectedLeaderEpoch");
        if (string.IsNullOrWhiteSpace(memberId) || string.IsNullOrWhiteSpace(sessionId) || rosterRev is null || epoch is null) return Error("invalid_field", "memberId/sessionId/revisions required", 400);
        return await RunLedgerAsync(ctx, c.TeamId, "collab.member.session.unbind", commandId!, raw, async () =>
        {
            try { var updated = await c.Grain.UnbindMemberSessionAsync(memberId, sessionId, rosterRev, epoch).ConfigureAwait(false); return (200, Ser(new { ok = true, rosterRevision = updated.RosterRevision, executed = true })); }
            catch (Exception ex) { var m = MapCommandError(ex); return (m.Status, Ser(new { error = new { code = m.Code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static async Task<IResult> ConstraintSnapshotAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var grains = ctx.RequestServices.GetRequiredService<IGrainFactory>();
        var board = await grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(c!.TeamId)).GetBoardAsync().ConfigureAwait(false);
        var activeNodes = board.Nodes.Values.Where(n => !n.RemovedMarker && !n.ArchivedMarker).ToList();
        var taskStates = await Task.WhenAll(activeNodes.Select(async n =>
        {
            try { return await grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(c.TeamId, n.TaskId)).GetAsync().ConfigureAwait(false); }
            catch { return null; }
        })).ConfigureAwait(false);
        var active = activeNodes.Select((node, index) =>
        {
            var state = taskStates[index];
            var status = state is not null && !string.IsNullOrWhiteSpace(state.Status) ? state.Status : (node.StatusShort ?? "todo");
            var agent = state is not null ? state.Agent : node.Agent;
            var blocked = state is not null ? state.Blocked : node.Blocked;
            var removed = state is not null && (state.Removed || state.Archived);
            var kind = state is not null && !string.IsNullOrWhiteSpace(state.Kind) ? state.Kind : (node.Kind ?? "impl");
            var stage = state is not null && !string.IsNullOrWhiteSpace(state.Stage) ? state.Stage : (node.StageShort ?? "");
            var mailbox = state is not null && state.Mailbox;
            var delayedUntilMs = state?.DelayedUntilMs;
            return new { node.TaskId, Status = status, Agent = agent, Blocked = blocked, Removed = removed, Kind = kind, Stage = stage, Mailbox = mailbox, DelayedUntilMs = delayedUntilMs };
        }).Where(item => !item.Removed).ToList();
        var inProgress = active.Where(n => string.Equals(n.Status, "inprocess", StringComparison.Ordinal)).ToList();
        var nowForActionable = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var actionable = active.Count(n => !n.Blocked && !n.Mailbox && string.Equals(n.Status, "todo", StringComparison.Ordinal)
            && n.Kind is not ("scenario" or "module" or "project" or "iteration")
            && n.Stage is not ("review" or "user-review")
            && (n.DelayedUntilMs is null || n.DelayedUntilMs <= nowForActionable));
        var unassigned = inProgress.Count(n => string.IsNullOrWhiteSpace(n.Agent));
        var byAssignee = inProgress.Where(n => !string.IsNullOrWhiteSpace(n.Agent)).GroupBy(n => n.Agent!, StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);
        var discussion = await grains.GetGrain<IDiscussionGrain>(DiscussionKeys.DiscussionKey(c.TeamId)).GetSummaryAsync().ConfigureAwait(false);
        var actor = DiscussionActor.Session(c.Owner.OwnerSessionId);
    var attachmentItems = new List<object>();
        var totalReady = 0; var totalSeen = 0; var complete = true;
        var includeAttachments = string.Equals(ctx.Request.Query["includeAttachments"].ToString(), "1", StringComparison.Ordinal);
        var taskIds = active.Select(n => n.TaskId).Where(id => !string.IsNullOrWhiteSpace(id)).Distinct(StringComparer.Ordinal).ToList();
        if (includeAttachments)
        {
            var aggregated = await AttachmentSnapshotAggregator.AggregateAsync(taskIds, (taskId, cursor) => grains.GetGrain<IAttachmentTaskIndexGrain>(AttachmentTaskIndexKeys.IndexKey(c.TeamId, taskId)).ListAsync(actor, new AttachmentListQuery { Limit = 100, Cursor = cursor })).ConfigureAwait(false);
            complete = complete && aggregated.Complete;
            attachmentItems = aggregated.Items.Select(pair => (object)new { attachmentId = pair.Item.AttachmentId, taskId = pair.TaskId, name = pair.Item.Name, mime = pair.Item.Mime, size = pair.Item.Size, version = pair.Item.Version, status = "ready" }).ToList();
            totalReady = attachmentItems.Count;
        }
        return Json(new
        {
            ok = true, teamId = c.TeamId,
            board = new { actionableCount = actionable, inProgressCount = inProgress.Count, unassignedInProgressCount = unassigned, revision = board.TreeRev },
            discussion = new { available = true, hasActiveRound = discussion.HasActiveRound, roundRevision = discussion.Revision, total = discussion.Total, pending = discussion.Pending, awaitingLeader = discussion.AwaitingLeader },
            inProgressByAssignee = byAssignee,
        attachments = includeAttachments ? new { available = true, complete, attachedCount = attachmentItems.Count, items = attachmentItems } : null,
        });
    }

    private static async Task<IResult> MemberReadyToRestGetAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var teamId = (string?)ctx.Request.RouteValues["teamId"];
        var memberId = ctx.Request.Query["memberId"].ToString(); var sessionId = ctx.Request.Query["sessionId"].ToString();
        if (string.IsNullOrWhiteSpace(teamId) || string.IsNullOrWhiteSpace(memberId) || string.IsNullOrWhiteSpace(sessionId)) return Error("invalid_field", "teamId/memberId/sessionId required", 400);
        var fresh = await c!.Grain.GetStateAsync().ConfigureAwait(false);
        var memberGrain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IMemberGrain>(TeamKeys.MemberKey(teamId, memberId));
        try
        {
            var member = await memberGrain.GetAsync().ConfigureAwait(false);
            var sessionMatches = string.Equals(member.ActiveSessionId, sessionId, StringComparison.Ordinal)
                || (member.SessionBindings.TryGetValue(sessionId, out var binding) && string.Equals(binding.State, "active", StringComparison.Ordinal));
            if (!sessionMatches) return Error("member_session_mismatch", "session does not belong to member", 409);
            return Json(new { ok = true, teamId, memberId, sessionId, readyToRest = member.ReadyToRest, memberRevision = member.Rev, membershipRevision = member.Rev, rosterRevision = fresh.RosterRevision, leaderEpoch = fresh.LeaderEpoch });
        }
        catch (Exception ex) { var m = MapCommandError(ex); return Error(m.Code, m.Message, m.Status, false); }
    }

    private static async Task<IResult> MemberReadyToRestAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "memberId", "sessionId", "ready", "expectedRosterRevision", "expectedLeaderEpoch")) return Error("invalid_request", "invalid request", 400);
        var memberId = Str(body!, "memberId"); var sessionId = Str(body!, "sessionId");
        var hasReady = body!.TryGetValue("ready", out var readyEl);
        var ready = hasReady && (readyEl.ValueKind == JsonValueKind.True || readyEl.ValueKind == JsonValueKind.False) ? readyEl.GetBoolean() : (bool?)null;
        var rosterRev = Long(body!, "expectedRosterRevision"); var epoch = Long(body!, "expectedLeaderEpoch");
        if (string.IsNullOrWhiteSpace(memberId) || string.IsNullOrWhiteSpace(sessionId) || ready is null || rosterRev is null || epoch is null) return Error("invalid_field", "memberId/sessionId/ready/revisions required", 400);
        var fresh = await c.Grain.GetStateAsync().ConfigureAwait(false);
        if (rosterRev.Value != fresh.RosterRevision) return Error("roster_revision_conflict", "roster revision does not match", 409);
        if (epoch.Value != fresh.LeaderEpoch) return Error("leader_epoch_conflict", "leader epoch does not match", 409);
        var memberGrain = ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IMemberGrain>(TeamKeys.MemberKey(c.TeamId, memberId!));
        try
        {
            var before = await memberGrain.GetAsync().ConfigureAwait(false);
            var sessionMatches = string.Equals(before.ActiveSessionId, sessionId, StringComparison.Ordinal)
                || (before.SessionBindings.TryGetValue(sessionId!, out var binding) && string.Equals(binding.State, "active", StringComparison.Ordinal));
            if (!sessionMatches) return Error("member_session_mismatch", "session does not belong to member", 409);
            var after = await memberGrain.SetReadyToRestAsync(memberId!, ready.Value, null).ConfigureAwait(false);
            return Json(new { ok = true, teamId = c.TeamId, memberId, sessionId, readyToRest = after.ReadyToRest, changed = before.ReadyToRest != after.ReadyToRest, memberRevision = after.Rev, membershipRevision = after.Rev, rosterRevision = fresh.RosterRevision, leaderEpoch = fresh.LeaderEpoch });
        }
        catch (Exception ex) { var m = MapCommandError(ex); return Error(m.Code, m.Message, m.Status, false); }
    }

    private static async Task<IResult> MemberArchiveAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "memberId", "expectedRosterRevision", "expectedLeaderEpoch", "commandId")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var memberId = Str(body!, "memberId"); var rosterRev = Long(body!, "expectedRosterRevision"); var epoch = Long(body!, "expectedLeaderEpoch");
        if (string.IsNullOrWhiteSpace(memberId) || rosterRev is null || epoch is null) return Error("invalid_field", "memberId/revisions required", 400);
        return await RunLedgerAsync(ctx, c.TeamId, "collab.member.archive", commandId!, raw, async () =>
        {
            try { var updated = await c.Grain.ArchiveMemberAsync(memberId, rosterRev, epoch).ConfigureAwait(false); return (200, Ser(new { ok = true, rosterRevision = updated.RosterRevision, executed = true })); }
            catch (Exception ex) { var m = MapCommandError(ex); return (m.Status, Ser(new { error = new { code = m.Code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static async Task<IResult> RolePermissionsAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        if (!IsLeader(c!)) return Error("forbidden", "leader authority required", 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx); if (bodyError is not null) return bodyError;
        if (Unknown(body!, "role", "permissions", "expectedLeaderEpoch", "commandId")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!); if (cmdError is not null) return cmdError;
        var role = Str(body!, "role"); if (role is null || !ValidRoles.Contains(role)) return Error("invalid_field", "valid role required", 400);
        var epoch = Long(body!, "expectedLeaderEpoch"); if (epoch is null) return Error("leader_epoch_required", "expectedLeaderEpoch required", 400);
        if (!body!.TryGetValue("permissions", out var pEl) || pEl.ValueKind != JsonValueKind.Array) return Error("invalid_field", "permissions array required", 400);
        var perms = new List<string>();
        foreach (var item in pEl.EnumerateArray()) { if (item.ValueKind != JsonValueKind.String) return Error("invalid_field", "permissions must be strings", 400); perms.Add(item.GetString()!); }
        return await RunLedgerAsync(ctx, c.TeamId, "collab.roles.permissions", commandId!, raw, async () =>
        {
            try
            {
                var updated = await c.Grain.SetRolePermissionsAsync(role, perms, epoch).ConfigureAwait(false);
                var roles = RoleOrder.Select(r => new { role = r, permissions = updated.RolePermissions.TryGetValue(r, out var p) ? p : new List<string>() }).ToList();
                return (200, Ser(new { ok = true, roles, executed = true }));
            }
            catch (Exception ex) { var m = MapCommandError(ex); return (m.Status, Ser(new { error = new { code = m.Code, message = m.Message, retryable = false } })); }
        }).ConfigureAwait(false);
    }

    private static async Task<IResult> AuditDiagnosticsAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        try
        {
            var ledger = ctx.RequestServices.GetRequiredService<AuditLedger>();
            var d = await ledger.GetS2DiagnosticsAsync(c!.TeamId, ctx.RequestAborted).ConfigureAwait(false);
            return Json(new
            {
                teamId = d.TeamId, projectorVersion = d.ProjectorVersion, throughFeedSeq = d.ThroughFeedSeq, projectedEvents = d.ProjectedEvents, projectedFacts = d.ProjectedFacts,
                notEvaluatedCount = d.NotEvaluatedCount, duplicates = d.Duplicates, feedGaps = d.FeedGaps, lastErrorCode = d.LastErrorCode,
                recentAppliedEventsStored = d.RecentAppliedEventsStored, appliedIdentitiesStored = d.AppliedIdentitiesStored, ruleStateEntries = d.RuleStateEntries,
                cooldownRuleIds = d.RuleStateCooldownRuleIds, revision = d.Revision,
            });
        }
        catch { return Error("audit_query_failed", "audit diagnostics unavailable", 503, true); }
    }

    private static async Task<IResult> AuditQueryAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx); if (error is not null) return error;
        var q = ctx.Request.Query;
        var limit = 50;
        if (q.TryGetValue("limit", out var limitRaw) && !int.TryParse(limitRaw.FirstOrDefault(), out limit)) return Error("invalid_query", "invalid limit", 400);
        long? fromSeq = null, toSeq = null;
        if (q.TryGetValue("fromFeedSeq", out var fromRaw)) { if (!long.TryParse(fromRaw.FirstOrDefault(), out var n)) return Error("invalid_query", "invalid fromFeedSeq", 400); fromSeq = n; }
        if (q.TryGetValue("toFeedSeq", out var toRaw)) { if (!long.TryParse(toRaw.FirstOrDefault(), out var n)) return Error("invalid_query", "invalid toFeedSeq", 400); toSeq = n; }
        try
        {
            var ledger = ctx.RequestServices.GetRequiredService<AuditLedger>();
            var page = await ledger.QueryS2Async(c!.TeamId, new AuditS2Query
            {
                Kind = q["kind"].FirstOrDefault(), Cursor = q["cursor"].FirstOrDefault(), Limit = limit,
                RuleId = q["ruleId"].FirstOrDefault(), EventType = q["eventType"].FirstOrDefault(), FromFeedSeq = fromSeq, ToFeedSeq = toSeq,
            }, new AuditQueryPrincipal { ActorId = c.Owner.OwnerSessionId, Role = "owner" }, ctx.RequestAborted).ConfigureAwait(false);
            if (!page.Allowed) return Error("forbidden", "audit query forbidden", 403);
            if (!string.IsNullOrEmpty(page.ErrorCode)) return Json(new { allowed = true, error = new { code = page.ErrorCode, message = "invalid audit query" }, limit = page.Limit }, 400);
            var items = page.Items.Select(i => new
            {
                itemKind = i.ItemKind, id = i.Id, type = i.Type, eventType = i.EventType, feedSeq = i.FeedSeq, occurredAtMs = i.OccurredAtMs, ruleId = i.RuleId,
                verdict = i.Verdict, severity = i.Severity, messageCode = i.MessageCode, code = i.Code, taskKind = i.TaskKind, taskStatus = i.TaskStatus,
                weight = i.Weight, field = i.Field, round = i.Round, revision = i.Revision, total = i.Total, pending = i.Pending,
                awaitingLeader = i.AwaitingLeader, discussionStatus = i.DiscussionStatus,
            }).ToList();
            return Json(new { allowed = true, items, nextCursor = page.NextCursor, hasMore = page.HasMore, limit = page.Limit, totalMatched = page.TotalMatched });
        }
        catch { return Error("audit_query_failed", "audit query unavailable", 503, true); }
    }
}
