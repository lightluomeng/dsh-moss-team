using System.Diagnostics;
using System.Text.Json;
using DshMossTeam.Audit;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Orleans;

namespace DshMossTeam.Host;

/// <summary>Independent /v1/debug/* diagnostics (no legacy alias/redirect/hit-count). All routes require loopback + admin token or owner proof; debug-off only exposes {enabled:false} on perf and 404 elsewhere.</summary>
public static class DebugRoutesModule
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };

    public static IEndpointRouteBuilder MapDebugRoutes(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/v1/debug/perf", (Func<HttpContext, Task<IResult>>)PerfAsync);
        endpoints.MapGet("/v1/debug/routes", (Func<HttpContext, Task<IResult>>)RoutesAsync);
        endpoints.MapGet("/v1/debug/host", (Func<HttpContext, Task<IResult>>)HostAsync);
        endpoints.MapGet("/v1/debug/tool-timing", (Func<HttpContext, Task<IResult>>)ToolTimingAsync);
        endpoints.MapGet("/v1/debug/sessions", (Func<HttpContext, Task<IResult>>)SessionsAsync);
        endpoints.MapGet("/v1/debug/schedule/timers", (Func<HttpContext, Task<IResult>>)ScheduleTimersAsync);
        endpoints.MapGet("/v1/debug/workflow-config", (Func<HttpContext, Task<IResult>>)(ctx => UnsupportedAsync(ctx, "workflow-config", "workflow configuration is not stored in the Host service; Node/DSH owns it in S2")));
        endpoints.MapGet("/v1/debug/workflow", (Func<HttpContext, Task<IResult>>)(ctx => UnsupportedAsync(ctx, "workflow", "workflow configuration is not stored in the Host service; Node/DSH owns it in S2")));
        endpoints.MapPut("/v1/debug/workflow", (Func<HttpContext, Task<IResult>>)WorkflowPutAsync);
        endpoints.MapGet("/v1/debug/patrol", (Func<HttpContext, Task<IResult>>)PatrolAsync);
        endpoints.MapGet("/v1/debug/audit/turns", (Func<HttpContext, Task<IResult>>)AuditTurnsAsync);
        endpoints.MapGet("/v1/debug/rules", (Func<HttpContext, Task<IResult>>)RulesAsync);
        endpoints.MapGet("/v1/debug/behavior", (Func<HttpContext, Task<IResult>>)BehaviorAsync);
        endpoints.MapGet("/v1/debug/audit", (Func<HttpContext, Task<IResult>>)AuditAsync);
        endpoints.MapGet("/v1/debug/refs", (Func<HttpContext, Task<IResult>>)RefsAsync);
        endpoints.MapGet("/v1/debug/attachments", (Func<HttpContext, Task<IResult>>)AttachmentsAsync);
        endpoints.MapGet("/v1/debug/archive", (Func<HttpContext, Task<IResult>>)ArchiveAsync);
        return endpoints;
    }

    private static IResult Json(object value, int status = 200) => Results.Json(value, JsonOptions, statusCode: status);
    private static IResult Error(string code, string message, int status) => Json(new { error = new { code, message, retryable = false } }, status);

    private static async Task<(bool Ok, IResult? Error)> AuthorizeAsync(HttpContext ctx)
    {
        var ip = ctx.Connection.RemoteIpAddress;
        if (ip is null || !System.Net.IPAddress.IsLoopback(ip)) return (false, Error("loopback_required", "debug diagnostics require loopback", 403));
        var hooks = ctx.RequestServices.GetService<HooksOptions>();
        var header = ctx.Request.Headers.Authorization.ToString();
        if (hooks is not null && header.StartsWith("Bearer ", StringComparison.Ordinal))
        {
            var token = header["Bearer ".Length..].Trim();
            if (token.Length > 0 && !string.IsNullOrEmpty(hooks.AdminToken) && TokenUtil.FixedEquals(hooks.AdminToken, token)) return (true, null);
        }
        var authenticator = ctx.RequestServices.GetService<IHostOwnerAuthenticator>();
        var owner = authenticator is null ? null : await authenticator.AuthenticateAsync(ctx, ctx.RequestAborted).ConfigureAwait(false);
        if (owner is not null && !string.IsNullOrWhiteSpace(owner.OwnerSessionId)) return (true, null);
        return (false, Error("unauthorized", "debug diagnostics require admin token or owner proof", 401));
    }

    private static async Task<IResult> GateAsync(HttpContext ctx, DebugPerfObserver observer)
    {
        var (ok, error) = await AuthorizeAsync(ctx).ConfigureAwait(false);
        if (!ok) return error!;
        if (!observer.Enabled) return Error("debug_disabled", "debug performance observation is disabled", 404);
        return null!;
    }

    private static async Task<IResult> UnsupportedAsync(HttpContext ctx, string capability, string reason)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        return Json(new { supported = false, capability, reason, debug = true });
    }

    private static int IntQuery(HttpContext ctx, string key, int fallback, int min, int max)
    {
        if (!ctx.Request.Query.TryGetValue(key, out var raw)) return fallback;
        return int.TryParse(raw.FirstOrDefault(), out var value) ? Math.Clamp(value, min, max) : fallback;
    }

    private static async Task<IResult> PerfAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var (ok, error) = await AuthorizeAsync(ctx).ConfigureAwait(false);
        if (!ok) return error!;
        if (!observer.Enabled) return Json(new { enabled = false });
        var snapshot = observer.Snapshot();
        var limit = IntQuery(ctx, "limit", snapshot.MaxWindows, 1, 100);
        var offset = IntQuery(ctx, "offset", 0, 0, 100000);
        var total = snapshot.Windows.Count;
        var page = snapshot.Windows.Skip(offset).Take(limit).Select(w => new
        {
            atMs = w.AtMs, windowMs = w.WindowMs,
            entries = w.Entries.Select(e =>
            {
                var pct = DebugPerfObserver.PercentilesOf(e.Samples, e.Count, 5);
                return new
                {
                    module = e.Module, op = e.Op, outcome = e.Outcome, count = e.Count, errors = e.Errors, timeout = e.Timeouts, retries = e.Retries,
                    queueDepth = e.MaxQueueDepth, p50Ms = pct.P50, p95Ms = pct.P95, p99Ms = pct.P99, maxMs = e.Count == 0 ? (double?)null : e.MaxMs,
                    sampleCount = e.Samples.Count, bytes = e.Bytes, rows = e.Rows, backpressure = e.Backpressure, toolName = e.ToolName, commandId = e.CommandId, correlationId = e.CorrelationId,
                    percentilesReason = pct.Reason,
                };
            }).ToList(),
        }).ToList();
        return Json(new
        {
            enabled = true, schema = snapshot.Schema, pid = snapshot.Pid, startedAtMs = snapshot.StartedAtMs, windowMs = snapshot.WindowMs, maxWindows = snapshot.MaxWindows,
            maxBytesPerFile = snapshot.MaxBytesPerFile, maxRotatedFiles = snapshot.MaxRotatedFiles, fileName = snapshot.FileName,
            linesWritten = snapshot.LinesWritten, rotations = snapshot.Rotations, writeErrors = snapshot.WriteErrors, droppedLines = snapshot.DroppedLines,
            recordedCalls = snapshot.RecordedCalls, flushes = snapshot.Flushes,
            windows = new { total, limit, offset, hasMore = offset + page.Count < total, items = page },
        });
    }

    private static async Task<IResult> RoutesAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        var dataSource = ctx.RequestServices.GetService<EndpointDataSource>();
        var hits = observer.Snapshot().RouteHits;
        var list = new List<(string Methods, string Route, long Hits, string Source)>();
        if (dataSource is not null)
        {
            foreach (var ep in dataSource.Endpoints.OfType<RouteEndpoint>())
            {
                var methods = ep.Metadata.GetMetadata<HttpMethodMetadata>()?.HttpMethods ?? (IReadOnlyList<string>)Array.Empty<string>();
                var raw = ep.RoutePattern.RawText ?? string.Empty;
                var key = (methods.Count > 0 ? string.Join(",", methods) : "ANY") + " " + raw;
                var count = hits.TryGetValue(key, out var value) ? value : 0;
                list.Add((methods.Count > 0 ? string.Join(",", methods) : "ANY", "/" + raw.TrimStart('/'), count, ep.DisplayName ?? "endpoint"));
            }
        }
        var routes = list.OrderBy(r => r.Route, StringComparer.Ordinal).ThenBy(r => r.Methods, StringComparer.Ordinal).Select(r => new { methods = r.Methods, route = r.Route, hits = r.Hits, source = r.Source }).ToList();
        return Json(new { enabled = true, count = routes.Count, routes });
    }

    private static async Task<IResult> HostAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        var proc = Process.GetCurrentProcess();
        return Json(new
        {
            pid = Environment.ProcessId, uptimeMs = (long)(DateTime.UtcNow - proc.StartTime.ToUniversalTime()).TotalMilliseconds,
            processorCount = Environment.ProcessorCount, workingSetBytes = Environment.WorkingSet, gcHeapBytes = GC.GetTotalMemory(false),
            threadPoolThreads = ThreadPool.ThreadCount, gc = new { gen0 = GC.CollectionCount(0), gen1 = GC.CollectionCount(1), gen2 = GC.CollectionCount(2) },
            runtime = System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription, os = System.Runtime.InteropServices.RuntimeInformation.OSDescription,
            debugEnabled = observer.Enabled,
        });
    }

    private static async Task<IResult> ToolTimingAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        var snapshot = observer.Snapshot();
        var rows = snapshot.Windows.SelectMany(w => w.Entries).Where(e => e.Module is "tool-http" or "debug-hook" or "http").GroupBy(e => new { e.Module, e.Op, e.Outcome }).Select(g => new
        {
            module = g.Key.Module, op = g.Key.Op, outcome = g.Key.Outcome, count = g.Sum(e => e.Count), errors = g.Sum(e => e.Errors),
            maxMs = g.Max(e => e.MaxMs), samples = g.Sum(e => e.Samples.Count),
        }).OrderByDescending(x => x.maxMs).Take(100).ToList();
        return Json(new { enabled = true, schema = snapshot.Schema, rows });
    }

    private static async Task<IResult> WorkflowPutAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        return Json(new { supported = false, capability = "workflow", reason = "workflow configuration is not stored in the Host service; use the authoritative Node/DSH config API", executed = false }, 501);
    }

    private static bool TryTeamQuery(HttpContext ctx, out string teamId)
    {
        teamId = ctx.Request.Query["teamId"].FirstOrDefault() ?? string.Empty;
        try { teamId = TeamPathPolicy.ValidateTeamId(teamId); return true; }
        catch { return false; }
    }

    private static async Task<IResult> ScheduleTimersAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        if (!TryTeamQuery(ctx, out var teamId)) return Error("invalid_params", "teamId query parameter is required", 400);
        try
        {
            var grains = ctx.RequestServices.GetRequiredService<IGrainFactory>();
            var grain = grains.GetGrain<IScheduleGrain>(ScheduleKeys.ScheduleKey(teamId));
            var status = await grain.GetStatusAsync(ScheduleActor.System()).ConfigureAwait(false);
            var limit = IntQuery(ctx, "limit", 50, 1, 200);
            var page = await grain.ListJobsAsync(ScheduleActor.System(), new ScheduleQuery { Limit = limit, State = ctx.Request.Query["state"].FirstOrDefault(), Kind = ctx.Request.Query["kind"].FirstOrDefault(), Cursor = ctx.Request.Query["cursor"].FirstOrDefault() }).ConfigureAwait(false);
            return Json(new
            {
                supported = true, teamId, nowMs = status.NowMs, jobsTotal = status.JobsTotal, active = status.Active, pending = status.Pending, leased = status.Leased,
                fired = status.Fired, cancelled = status.Cancelled, deadLetter = status.DeadLetter, nextDueAtMs = status.NextDueAtMs, patrolRegistered = status.PatrolRegistered,
                outboxCount = status.OutboxCount, outboxBytes = status.OutboxBytes, updatedAtMs = status.UpdatedAtMs,
                jobs = new { limit, hasMore = page.HasMore, nextCursor = page.NextCursor, items = page.Items.Select(j => new { jobId = j.JobId, kind = j.Kind, state = j.State, dueAtMs = j.DueAtMs, intervalMs = j.IntervalMs, attempts = j.Attempts, maxAttempts = j.MaxAttempts, lastErrorCode = j.LastErrorCode, lastResultCode = j.LastResultCode, updatedAtMs = j.UpdatedAtMs }).ToList() },
            });
        }
        catch (Exception) { return Error("schedule_unavailable", "schedule diagnostics unavailable", 503); }
    }

    private static async Task<IResult> RulesAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        if (!TryTeamQuery(ctx, out var teamId)) return Error("invalid_params", "teamId query parameter is required", 400);
        try
        {
            var ledger = ctx.RequestServices.GetRequiredService<AuditLedger>();
            var d = await ledger.GetS2DiagnosticsAsync(teamId, ctx.RequestAborted).ConfigureAwait(false);
            return Json(new
            {
                supported = true, teamId, projectorVersion = d.ProjectorVersion, throughFeedSeq = d.ThroughFeedSeq, projectedEvents = d.ProjectedEvents, projectedFacts = d.ProjectedFacts,
                notEvaluatedCount = d.NotEvaluatedCount, duplicates = d.Duplicates, feedGaps = d.FeedGaps, lastErrorCode = d.LastErrorCode,
                ruleStateEntries = d.RuleStateEntries, cooldownRuleIds = d.RuleStateCooldownRuleIds, revision = d.Revision,
            });
        }
        catch (Exception) { return Error("audit_query_failed", "rule diagnostics unavailable", 503); }
    }

    private static async Task<IResult> AuditAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        if (!TryTeamQuery(ctx, out var teamId)) return Error("invalid_params", "teamId query parameter is required", 400);
        var limit = IntQuery(ctx, "limit", 50, 1, 100);
        long? fromSeq = null, toSeq = null;
        if (ctx.Request.Query.TryGetValue("fromFeedSeq", out var fromRaw)) { if (!long.TryParse(fromRaw.FirstOrDefault(), out var n)) return Error("invalid_query", "invalid fromFeedSeq", 400); fromSeq = n; }
        if (ctx.Request.Query.TryGetValue("toFeedSeq", out var toRaw)) { if (!long.TryParse(toRaw.FirstOrDefault(), out var n)) return Error("invalid_query", "invalid toFeedSeq", 400); toSeq = n; }
        try
        {
            var ledger = ctx.RequestServices.GetRequiredService<AuditLedger>();
            var page = await ledger.QueryS2Async(teamId, new AuditS2Query
            {
                Kind = ctx.Request.Query["kind"].FirstOrDefault(), Cursor = ctx.Request.Query["cursor"].FirstOrDefault(), Limit = limit,
                RuleId = ctx.Request.Query["ruleId"].FirstOrDefault(), EventType = ctx.Request.Query["eventType"].FirstOrDefault(), FromFeedSeq = fromSeq, ToFeedSeq = toSeq,
            }, new AuditQueryPrincipal { ActorId = "debug-admin", Role = "admin" }, ctx.RequestAborted).ConfigureAwait(false);
            if (!page.Allowed) return Error("forbidden", "audit query forbidden", 403);
            if (!string.IsNullOrEmpty(page.ErrorCode)) return Error("invalid_query", "invalid audit query", 400);
            var items = page.Items.Select(i => new
            {
                itemKind = i.ItemKind, id = i.Id, type = i.Type, eventType = i.EventType, feedSeq = i.FeedSeq, occurredAtMs = i.OccurredAtMs, ruleId = i.RuleId,
                verdict = i.Verdict, severity = i.Severity, messageCode = i.MessageCode, code = i.Code, taskKind = i.TaskKind, taskStatus = i.TaskStatus,
                weight = i.Weight, field = i.Field, round = i.Round, revision = i.Revision, total = i.Total, pending = i.Pending,
                awaitingLeader = i.AwaitingLeader, discussionStatus = i.DiscussionStatus,
            }).ToList();
            return Json(new { allowed = true, teamId, items, nextCursor = page.NextCursor, hasMore = page.HasMore, limit = page.Limit, totalMatched = page.TotalMatched });
        }
        catch (Exception) { return Error("audit_query_failed", "audit query unavailable", 503); }
    }

    private static async Task<TeamState?> ReadTeamStateAsync(HttpContext ctx, string teamId)
    {
        var grains = ctx.RequestServices.GetRequiredService<IGrainFactory>();
        var grain = grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId));
        try { return await grain.GetStateAsync().ConfigureAwait(false); }
        catch { return null; }
    }

    private static async Task<IResult> PatrolAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        if (!TryTeamQuery(ctx, out var teamId)) return Error("invalid_params", "teamId query parameter is required", 400);
        var state = await ReadTeamStateAsync(ctx, teamId).ConfigureAwait(false);
        if (state is null) return Error("team_unavailable", "team state unavailable", 503);
        var p = state.Patrol ?? new PatrolSummaryState();
        return Json(new { supported = true, teamId, enabled = p.Enabled, want = p.Want, own = p.Own, ownPaused = p.OwnPaused, boardOpen = p.BoardOpen, nextDueAtMs = p.NextDueAtMs, lastPatrolAtMs = p.LastPatrolAtMs, reason = p.Reason, revision = p.Revision, updatedAtMs = p.UpdatedAtMs, patrolRevision = state.PatrolRevision });
    }

    private static async Task<IResult> BehaviorAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        if (!TryTeamQuery(ctx, out var teamId)) return Error("invalid_params", "teamId query parameter is required", 400);
        var state = await ReadTeamStateAsync(ctx, teamId).ConfigureAwait(false);
        if (state is null) return Error("team_unavailable", "team state unavailable", 503);
        var b = state.Behavior ?? new BehaviorSummaryState();
        return Json(new { supported = true, teamId, enabled = b.Enabled, mode = b.Mode, lastReminderAtMs = b.LastReminderAtMs, settingKeys = (b.Settings ?? new Dictionary<string, string>()).Keys.OrderBy(k => k, StringComparer.Ordinal).ToList(), reason = b.Reason, revision = b.Revision, updatedAtMs = b.UpdatedAtMs, behaviorRevision = state.BehaviorRevision });
    }

    private static async Task<IResult> AuditTurnsAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        if (!TryTeamQuery(ctx, out var teamId)) return Error("invalid_params", "teamId query parameter is required", 400);
        var state = await ReadTeamStateAsync(ctx, teamId).ConfigureAwait(false);
        if (state is null) return Error("team_unavailable", "team state unavailable", 503);
        var a = state.Audit ?? new AuditSummaryState();
        return Json(new { supported = true, teamId, scope = "host-audit-summary", decisionCount = a.DecisionCount, findingCount = a.FindingCount, lastDecisionId = a.LastDecisionId, lastFindingId = a.LastFindingId, lastAuditAtMs = a.LastAuditAtMs, revision = a.Revision, updatedAtMs = a.UpdatedAtMs, auditSummaryRevision = state.AuditSummaryRevision, turnDetailOwner = "node-host" });
    }

    private static async Task<IResult> SessionsAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        if (!TryTeamQuery(ctx, out var teamId)) return Error("invalid_params", "teamId query parameter is required", 400);
        var state = await ReadTeamStateAsync(ctx, teamId).ConfigureAwait(false);
        if (state is null) return Error("team_unavailable", "team state unavailable", 503);
        var members = state.MemberIndex ?? new Dictionary<string, MemberIndexEntryState>();
        var bindings = members.Values.Select(m => new
        {
            memberId = m.MemberId, role = m.Role, status = m.Status, activeSessionCount = m.ActiveSessionIds?.Count ?? 0,
            activeSessions = (m.ActiveSessionIds ?? new List<string>()).Select(id => DebugPerfObserver.HashId(id)).ToList(), rev = m.Rev, updatedAtMs = m.UpdatedAtMs,
        }).OrderBy(m => m.memberId, StringComparer.Ordinal).ToList();
        return Json(new { supported = true, teamId, scope = "host-team-session-bindings", leaderBound = !string.IsNullOrEmpty(state.LeaderSessionId), leaderSessionHash = DebugPerfObserver.HashId(state.LeaderSessionId), leaderEpoch = state.LeaderEpoch, rosterRevision = state.RosterRevision, sessionIndexSize = state.SessionIndex?.Count ?? 0, boundSessions = bindings.Sum(m => m.activeSessionCount), members = bindings, promptContentOwner = "node-host" });
    }

    private static async Task<IResult> RefsAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        if (!TryTeamQuery(ctx, out var teamId)) return Error("invalid_params", "teamId query parameter is required", 400);
        var limit = IntQuery(ctx, "limit", 100, 1, 500);
        try
        {
            var grains = ctx.RequestServices.GetRequiredService<IGrainFactory>();
            var board = await grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync().ConfigureAwait(false);
            var ids = board.Nodes.Values.Where(n => !n.RemovedMarker).OrderBy(n => n.TaskId, StringComparer.Ordinal).Take(limit).Select(n => n.TaskId).ToList();
            var tasksScanned = 0; var tasksWithRefs = 0; var totalRefs = 0; var dirs = 0; var files = 0; var maxRefs = 0;
            foreach (var taskId in ids)
            {
                var task = await grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(teamId, taskId)).GetAsync().ConfigureAwait(false);
                if (task is null) continue;
                tasksScanned++;
                var refs = task.Refs ?? new List<string>();
                if (refs.Count > 0) { tasksWithRefs++; totalRefs += refs.Count; if (refs.Count > maxRefs) maxRefs = refs.Count; }
                foreach (var r in refs) { if (r.EndsWith("/", StringComparison.Ordinal)) dirs++; else files++; }
            }
            return Json(new { supported = true, teamId, totalTasks = board.Nodes.Count, tasksScanned, scanLimit = limit, truncated = ids.Count < board.Nodes.Values.Count(n => !n.RemovedMarker), tasksWithRefs, totalRefs, fileEntries = files, directoryEntries = dirs, maxRefsPerTask = maxRefs, rawPathsIncluded = false });
        }
        catch (Exception) { return Error("refs_unavailable", "ref diagnostics unavailable", 503); }
    }

    private static async Task<IResult> ArchiveAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        if (!TryTeamQuery(ctx, out var teamId)) return Error("invalid_params", "teamId query parameter is required", 400);
        var limit = IntQuery(ctx, "limit", 50, 1, 200);
        var offset = IntQuery(ctx, "offset", 0, 0, 100000);
        try
        {
            var grains = ctx.RequestServices.GetRequiredService<IGrainFactory>();
            var board = await grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync().ConfigureAwait(false);
            var nodes = board.Nodes.Values.ToList();
            var archived = nodes.Where(n => n.ArchivedMarker && !n.RemovedMarker).OrderBy(n => n.TaskId, StringComparer.Ordinal).ToList();
            var removed = nodes.Where(n => n.RemovedMarker).ToList();
            var page = archived.Skip(offset).Take(limit).Select(n => new { taskId = n.TaskId, kind = n.Kind, status = n.StatusShort, flow = n.FlowShort, stage = n.StageShort, taskRev = n.TaskRev, updatedAtMs = n.UpdatedAtMs }).ToList();
            return Json(new
            {
                supported = true, teamId, treeRev = board.TreeRev, totalNodes = nodes.Count, archivedCount = archived.Count, removedCount = removed.Count, activeCount = nodes.Count - archived.Count - removed.Count,
                archived = new { total = archived.Count, limit, offset, hasMore = offset + page.Count < archived.Count, items = page },
                archiveIndex = "task-grain-archived-marker",
            });
        }
        catch (Exception) { return Error("archive_unavailable", "archive diagnostics unavailable", 503); }
    }

    private static async Task<IResult> AttachmentsAsync(HttpContext ctx)
    {
        var observer = ctx.RequestServices.GetRequiredService<DebugPerfObserver>();
        var gate = await GateAsync(ctx, observer).ConfigureAwait(false);
        if (gate is not null) return gate;
        if (!TryTeamQuery(ctx, out var teamId)) return Error("invalid_params", "teamId query parameter is required", 400);
        var limit = IntQuery(ctx, "limit", 100, 1, 500);
        try
        {
            var grains = ctx.RequestServices.GetRequiredService<IGrainFactory>();
            var board = await grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(teamId)).GetBoardAsync().ConfigureAwait(false);
            var ids = board.Nodes.Values.Where(n => !n.RemovedMarker).OrderBy(n => n.TaskId, StringComparer.Ordinal).Take(limit).Select(n => n.TaskId).ToList();
            var rows = new List<(string TaskId, int Count)>();
            var tasksWithAttachments = 0;
            foreach (var taskId in ids)
            {
                var index = grains.GetGrain<IAttachmentTaskIndexGrain>(AttachmentTaskIndexKeys.IndexKey(teamId, taskId));
                var count = await index.CountAsync(DiscussionActor.System()).ConfigureAwait(false);
                if (count.Count > 0) { tasksWithAttachments++; rows.Add((taskId, count.Count)); }
            }
            rows = rows.OrderByDescending(r => r.Count).ThenBy(r => r.TaskId, StringComparer.Ordinal).Take(50).ToList();
            return Json(new
            {
                supported = true, teamId, scope = "per-task-attachment-counts", totalNodes = board.Nodes.Count, tasksScanned = ids.Count, scanLimit = limit,
                truncated = ids.Count < board.Nodes.Values.Count(n => !n.RemovedMarker), tasksWithAttachments, totalAttachments = rows.Sum(r => r.Count),
                topTasks = rows.Select(r => new { taskId = r.TaskId, count = r.Count }).ToList(), contentOrPathsIncluded = false,
            });
        }
        catch (Exception) { return Error("attachments_unavailable", "attachment diagnostics unavailable", 503); }
    }
}
