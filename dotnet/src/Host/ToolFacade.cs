using System.Globalization;
using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Orleans;

namespace DshMossTeam.Host;

public sealed partial class ToolFacade
{
    private static readonly HashSet<string> HostRetained = new(["dmt_agent_archive", "dmt_session_reset"], StringComparer.Ordinal);
    private readonly IGrainFactory _grains;
    private readonly TeamRegistryProvider _registryProvider;
    private readonly ProgressiveReads _reads;

    public ToolFacade(IGrainFactory grains, TeamRegistryProvider registryProvider)
    {
        _grains = grains;
        _registryProvider = registryProvider;
        _reads = new ProgressiveReads(grains);
    }

    public async Task<JsonElement> ExecuteAsync(string toolName, JsonElement args, ToolDispatchContext context, CancellationToken ct)
    {
        try
        {
            ToolParamValidator.Validate(toolName, args);
            ct.ThrowIfCancellationRequested();
            if (HostRetained.Contains(toolName))
                return ToolResults.Error(new ToolError("host_retained", "该工具由宿主执行，请通过 host bridge 调用", false, "host"));
            if (toolName == "dmt_export")
                return ToolResults.Error(new ToolError("host_required", "dmt_export 需要宿主流式落盘", false, "host"));
            var data = toolName switch
            {
                "dmt_create" => await CreateAsync(args, context).ConfigureAwait(false),
                "dmt_change" => await ChangeAsync(args, context).ConfigureAwait(false),
                "dmt_comment" => await CommentAsync(args, context).ConfigureAwait(false),
                "dmt_block" => await BlockAsync(args, context).ConfigureAwait(false),
                "dmt_unblock" => await UnblockAsync(args, context).ConfigureAwait(false),
                "dmt_start" => await StartAsync(args, context).ConfigureAwait(false),
                "dmt_progress" => await ProgressAsync(args, context).ConfigureAwait(false),
                "dmt_submit" => await SubmitAsync(args, context, "submit").ConfigureAwait(false),
                "dmt_complete" => await SubmitAsync(args, context, "complete").ConfigureAwait(false),
                "dmt_accept" => await AcceptAsync(args, context).ConfigureAwait(false),
                "dmt_reopen" => await ReopenAsync(args, context).ConfigureAwait(false),
                "dmt_stage_to" => await StageToAsync(args, context).ConfigureAwait(false),
                "dmt_arrange" => await ArrangeAsync(args, context).ConfigureAwait(false),
                "dmt_move" => await MoveAsync(args, context).ConfigureAwait(false),
                "dmt_remove" => await RemoveAsync(args, context).ConfigureAwait(false),
                "dmt_archive" => await ArchiveAsync(args, context).ConfigureAwait(false),
                "dmt_archivable" => await ArchivableProgressiveAsync(args, context).ConfigureAwait(false),
                "dmt_purge" => await PurgeAsync(args, context).ConfigureAwait(false),
                "dmt_board_init" => await BoardInitAsync(args, context).ConfigureAwait(false),
                "dmt_board_maintain" => await BoardMaintainProgressiveAsync(args, context).ConfigureAwait(false),
                "dmt_discussion_read" => await DiscussionReadAsync(args, context).ConfigureAwait(false),
                "dmt_discussion_write" => await DiscussionWriteAsync(args, context).ConfigureAwait(false),
                "dmt_report_bug" => await ReportBugAsync(args, context).ConfigureAwait(false),
                "dmt_report_issue" => await ReportIssueAsync(args, context).ConfigureAwait(false),
                "dmt_summary" => await SummaryAsync(args, context).ConfigureAwait(false),
                "dmt_list" => await ListAsync(args, context).ConfigureAwait(false),
                "dmt_detail" => await DetailAsync(args, context).ConfigureAwait(false),
                "dmt_tree" => await TreeAsync(args, context).ConfigureAwait(false),
                "dmt_events" => await EventsAsync(args, context).ConfigureAwait(false),
                "dmt_content_read" => await ContentReadAsync(args, context).ConfigureAwait(false),
                _ => throw new ToolParamException("tool_not_found", "工具不存在"),
            };
            return data is JsonElement element ? element : ToolResults.Ok(data);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return ToolResults.Error(new ToolError("cancelled", "请求已取消", true, "fail_closed"));
        }
        catch (Exception ex)
        {
            return ToolResults.Error(ToolResults.FromException(ex));
        }
    }

    private IBoardGrain Board(ToolDispatchContext ctx) => _grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey(ctx.TeamId));

    private ITaskGrain TaskGrain(ToolDispatchContext ctx, string taskId) => _grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey(ctx.TeamId, taskId));

    private static string ServerCommandId(JsonElement args)
    {
        var argument = ToolJson.OptionalString(args, "commandId")?.Trim();
        var topLevel = ToolRequestContext.TopLevelCommandId.Value?.Trim();
        if (!string.IsNullOrEmpty(argument) && !string.IsNullOrEmpty(topLevel) && !string.Equals(argument, topLevel, StringComparison.Ordinal))
            throw new ToolParamException("command_id_mismatch", "arguments.commandId 与顶层 commandId 不一致");
        if (!string.IsNullOrEmpty(argument)) return argument;
        if (!string.IsNullOrEmpty(topLevel)) return topLevel;
        return "dmt-" + Guid.NewGuid().ToString("N");
    }

    private static string SessionKind(ToolDispatchContext ctx) => ctx.Role == "leader" ? "session" : "session";

    private static string NormalizeKind(string? kind) => kind switch
    {
        null or "" => "impl",
        "project" or "iteration" => "scenario",
        _ => kind,
    };

    private static string TextValue(JsonElement value, string field)
    {
        if (value.ValueKind != JsonValueKind.String) throw new ToolParamException("invalid_params", $"{field} 必须是字符串");
        return value.GetString()!;
    }

    private static string TextOrEmpty(JsonElement value, string field) => value.ValueKind == JsonValueKind.Null ? "" : TextValue(value, field);

    private static async Task<string> LastEventIdAsync(ITaskGrain grain)
    {
        var state = await grain.GetAsync().ConfigureAwait(false);
        return state.Outbox is { Count: > 0 } ? state.Outbox[^1].EventId : "";
    }

    private async Task<object> CreateAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var title = ToolJson.RequiredString(args, "title");
        var weight = args.GetProperty("weight").GetInt32();
        var kind = NormalizeKind(ToolJson.OptionalString(args, "kind"));
        long? delayedMs = ToolJson.OptionalString(args, "delayedUntil") is { Length: > 0 } delayed ? ToolJson.ParseIsoMs(delayed, "delayedUntil") : null;
        var request = new TaskCreateRequest
        {
            CommandId = commandId,
            ParentId = ToolJson.OptionalStringOrNull(args, "parentId"),
            Title = title,
            Weight = weight,
            Kind = kind,
            Brief = ToolJson.OptionalString(args, "brief"),
            Detail = ToolJson.OptionalString(args, "detail"),
            Agent = ToolJson.OptionalString(args, "agent"),
            DelayedUntilMs = delayedMs,
            Mailbox = ToolJson.OptionalBool(args, "mailbox") ?? false,
            Flow = ToolJson.OptionalString(args, "flow"),
            ActorSessionId = ctx.SessionId,
            ActorKind = SessionKind(ctx),
            ActorMemberId = ctx.MemberId,
        };
        var result = await Board(ctx).CreateTaskAsync(request).ConfigureAwait(false);
        var state = await TaskGrain(ctx, result.TaskId).GetAsync().ConfigureAwait(false);
        var node = ToolJson.Map(
            ("id", result.TaskId),
            ("title", state.Title),
            ("kind", state.Kind),
            ("weight", state.Weight),
            ("status", state.Status),
            ("parentId", result.ParentId),
            ("agent", state.Agent));
        return ToolJson.Map(
            ("commandId", commandId),
            ("taskId", result.TaskId),
            ("node", node),
            ("parentId", result.ParentId),
            ("kind", state.Kind),
            ("status", state.Status),
            ("autoStatus", null),
            ("flow", state.Flow),
            ("stage", state.Stage),
            ("flowSource", state.FlowSource),
            ("rev", state.Rev > 0 ? state.Rev : result.TaskRev),
            ("propagated", Array.Empty<object>()),
            ("changedIds", new[] { result.TaskId }),
            ("warnings", Array.Empty<object>()),
            ("eventsPending", false));
    }

    private async Task<object> ChangeAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var field = ToolJson.RequiredString(args, "field");
        var value = args.GetProperty("value");
        var reason = ToolJson.OptionalString(args, "reason");
        var grain = TaskGrain(ctx, taskId);
        var baseline = await grain.GetAsync().ConfigureAwait(false);
        if (string.IsNullOrEmpty(baseline.TaskId)) throw BoardTaskErrors.Fail("task_not_found", $"task '{taskId}' not found");
        if (field == "status")
        {
            var status = value.ValueKind == JsonValueKind.String ? value.GetString() : null;
            if (status != "inprocess") throw new ToolParamException("invalid_transition", "status 只能通过 dmt_progress 置为 inprocess，或使用 submit/complete 完成任务");
            var progress = await grain.ProgressTaskAsync(new TaskProgressRequest
            {
                CommandId = commandId, TaskId = taskId, Status = "inprocess", ProgressPreview = reason,
                ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
            }).ConfigureAwait(false);
            return ToolJson.Map(("commandId", commandId), ("taskId", taskId), ("changedFields", new[] { field }), ("rev", progress.Rev), ("affected", Array.Empty<object>()), ("warnings", Array.Empty<object>()));
        }
        if (field is "stage" or "flow")
        {
            if (value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString())) throw new ToolParamException("invalid_params", $"{field} 必须是非空字符串");
            var targetStage = field == "stage" ? value.GetString()! : baseline.Stage;
            var targetFlow = field == "flow" ? value.GetString()! : null;
            var staged = await grain.StageToTaskAsync(new TaskStageToRequest
            {
                CommandId = commandId, TaskId = taskId, Stage = targetStage, Flow = targetFlow, Reason = string.IsNullOrWhiteSpace(reason) ? "change " + field : reason!,
                ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
            }).ConfigureAwait(false);
            return ToolJson.Map(("commandId", commandId), ("taskId", taskId), ("changedFields", new[] { field }), ("rev", staged.Rev), ("affected", Array.Empty<object>()), ("warnings", Array.Empty<object>()));
        }
        if (field == "kind") throw new ToolParamException("invalid_params", "kind 不可修改");
        var patch = new TaskFieldPatchRequest
        {
            CommandId = commandId, TaskId = taskId,
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        };
        switch (field)
        {
            case "title": patch.Title = TextValue(value, "value"); break;
            case "brief": patch.Brief = TextOrEmpty(value, "value"); break;
            case "detail": patch.Detail = TextOrEmpty(value, "value"); break;
            case "outcome": patch.Outcome = TextOrEmpty(value, "value"); break;
            case "agent": patch.Agent = TextOrEmpty(value, "value"); break;
            case "weight":
                if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out var weight)) throw new ToolParamException("invalid_params", "weight 必须是整数");
                patch.Weight = weight; break;
            case "refs":
                if (value.ValueKind == JsonValueKind.Null) patch.Refs = new List<string>();
                else if (value.ValueKind == JsonValueKind.Array) patch.Refs = value.EnumerateArray().Select(x => x.GetString() ?? "").ToList();
                else if (value.ValueKind == JsonValueKind.String) patch.Refs = new List<string> { value.GetString()! };
                else throw new ToolParamException("invalid_params", "refs 必须是字符串数组");
                break;
            case "mailbox":
                if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw new ToolParamException("invalid_params", "mailbox 必须是布尔值");
                patch.Mailbox = value.GetBoolean(); break;
            case "delayedUntil":
                var rawDelayed = args.TryGetProperty("delayedUntil", out var explicitDelayed) ? explicitDelayed : value;
                if (rawDelayed.ValueKind == JsonValueKind.Null || rawDelayed.ValueKind == JsonValueKind.String && string.IsNullOrWhiteSpace(rawDelayed.GetString())) patch.ClearDelayedUntil = true;
                else if (rawDelayed.ValueKind == JsonValueKind.String) patch.DelayedUntilMs = ToolJson.ParseIsoMs(rawDelayed.GetString(), "delayedUntil");
                else throw new ToolParamException("invalid_params", "delayedUntil 必须是 ISO 时间或 null");
                break;
            case "reason":
                if (!baseline.Blocked) throw new ToolParamException("invalid_transition", "reason 仅可用于已阻塞任务");
                patch.BlockReason = TextValue(value, "value"); break;
            default: throw new ToolParamException("invalid_params", $"不支持的字段: {field}");
        }
        var result = await grain.ChangeTaskAsync(patch).ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", commandId),
            ("taskId", taskId),
            ("changedFields", result.Replayed ? Array.Empty<string>() : new[] { field }),
            ("rev", result.Rev),
            ("affected", Array.Empty<object>()),
            ("warnings", Array.Empty<object>()));
    }

    private async Task<object> CommentAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var text = ToolJson.RequiredString(args, "text");
        var grain = _grains.GetGrain<ITaskCommentGrain>(DiscussionKeys.TaskCommentKey(ctx.TeamId, taskId));
        var receipt = await grain.AppendAsync(DiscussionActor.Session(ctx.SessionId), new TaskCommentCommand { Text = text, CommandId = commandId }).ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", receipt.CommandId),
            ("taskId", receipt.TaskId),
            ("commentId", receipt.CommentId),
            ("textLength", receipt.TextLength),
            ("textSha256", receipt.TextSha256),
            ("preview", receipt.Preview),
            ("ref", receipt.Ref),
            ("eventId", receipt.EventId),
            ("rev", receipt.Rev));
    }

    private async Task<object> BlockAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var reason = ToolJson.RequiredString(args, "reason");
        var waitFor = ToolJson.OptionalStringList(args, "waitFor") ?? new List<string> { "leader" };
        var preTask = ToolJson.OptionalStringList(args, "preTask");
        var blockedBy = ctx.MemberId ?? ctx.Role;
        var patch = new TaskFieldPatchRequest
        {
            CommandId = commandId, TaskId = taskId, Blocked = true, BlockReason = reason, BlockedBy = blockedBy, WaitFor = waitFor, PreTask = preTask,
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        };
        var result = await TaskGrain(ctx, taskId).ChangeTaskAsync(patch).ConfigureAwait(false);
        var state = await TaskGrain(ctx, taskId).GetAsync().ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", commandId), ("taskId", taskId), ("blocked", true), ("blockedBy", state.BlockedBy ?? blockedBy),
            ("blockReason", state.BlockReason ?? reason), ("waitFor", state.WaitFor), ("preTask", state.PreTask),
            ("status", "todo"), ("rev", result.Rev), ("eventId", await LastEventIdAsync(TaskGrain(ctx, taskId)).ConfigureAwait(false)));
    }

    private async Task<object> UnblockAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var reason = ToolJson.RequiredString(args, "reason");
        var patch = new TaskFieldPatchRequest
        {
            CommandId = commandId, TaskId = taskId, Blocked = false,
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        };
        var result = await TaskGrain(ctx, taskId).ChangeTaskAsync(patch).ConfigureAwait(false);
        var state = await TaskGrain(ctx, taskId).GetAsync().ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", commandId), ("taskId", taskId), ("blocked", false), ("unblockedBy", ctx.MemberId ?? ctx.SessionId),
            ("unblockReason", reason), ("status", state.Status), ("rev", result.Rev), ("eventId", await LastEventIdAsync(TaskGrain(ctx, taskId)).ConfigureAwait(false)));
    }

    private async Task<object> StartAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var result = await TaskGrain(ctx, taskId).StartTaskAsync(new TaskStartRequest
        {
            CommandId = commandId, TaskId = taskId, ProgressPreview = ToolJson.OptionalString(args, "reason"),
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId, ActorRole = ctx.Role,
        }).ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", commandId), ("taskId", taskId), ("status", "inprocess"), ("rev", result.Rev),
            ("eventId", await LastEventIdAsync(TaskGrain(ctx, taskId)).ConfigureAwait(false)));
    }

    private async Task<object> ProgressAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var field = ToolJson.RequiredString(args, "field");
        var value = args.GetProperty("value");
        var mode = ToolJson.OptionalString(args, "mode");
        if (mode is not null && field != "reason") throw new ToolParamException("invalid_params", "mode=append 仅允许 field=reason");
        var grain = TaskGrain(ctx, taskId);
        string? preview = null;
        string? textRef = null;
        string? status = null;
        if (field == "status")
        {
            status = value.ValueKind == JsonValueKind.String ? value.GetString() : null;
            if (status != "inprocess") throw new ToolParamException("invalid_transition", "progress 只能置为 inprocess");
            preview = ToolJson.OptionalString(args, "reason");
        }
        else if (field == "refs")
        {
            textRef = value.ValueKind switch
            {
                JsonValueKind.String => value.GetString(),
                JsonValueKind.Array => string.Join(",", value.EnumerateArray().Select(v => v.GetString() ?? "")),
                JsonValueKind.Null => null,
                _ => throw new ToolParamException("invalid_params", "refs 必须是字符串或字符串数组"),
            };
        }
        else if (field == "reason")
        {
            var text = value.ValueKind == JsonValueKind.String ? value.GetString()! : throw new ToolParamException("invalid_params", "reason 必须是字符串");
            if (mode == "append")
            {
                var baseline = await grain.GetAsync().ConfigureAwait(false);
                preview = string.IsNullOrEmpty(baseline.ProgressPreview) ? text : baseline.ProgressPreview + "\n" + text;
            }
            else preview = text;
        }
        else throw new ToolParamException("invalid_params", $"不支持的 progress 字段: {field}");
        var result = await grain.ProgressTaskAsync(new TaskProgressRequest
        {
            CommandId = commandId, TaskId = taskId, Status = status, ProgressPreview = preview, TextRef = textRef,
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        }).ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", commandId), ("taskId", taskId), ("field", field), ("changedFields", new[] { field }), ("status", result.Status),
            ("rev", result.Rev), ("warnings", Array.Empty<object>()), ("eventId", await LastEventIdAsync(grain).ConfigureAwait(false)));
    }

    private async Task<object> SubmitAsync(JsonElement args, ToolDispatchContext ctx, string operation)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var grain = TaskGrain(ctx, taskId);
        var baseline = await grain.GetAsync().ConfigureAwait(false);
        var request = new TaskSubmitRequest
        {
            CommandId = commandId, TaskId = taskId, CommentPreview = ToolJson.OptionalString(args, "comment"),
            ConfirmCoverage = ToolJson.OptionalBool(args, "confirmCoverage") ?? false, CoverageNote = ToolJson.OptionalString(args, "coverageNote"),
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        };
        var result = operation == "complete" ? await grain.CompleteTaskAsync(request).ConfigureAwait(false) : await grain.SubmitTaskAsync(request).ConfigureAwait(false);
        if (operation == "complete")
        {
            return ToolJson.Map(
                ("commandId", commandId), ("taskId", taskId), ("status", result.Status), ("flow", result.Flow), ("stage", result.Stage),
                ("reviewed", null), ("outcome", null), ("aliasedTo", "submit"), ("changedIds", Array.Empty<string>()), ("warnings", Array.Empty<object>()));
        }
        object? subtree = null;
        if (result.SubtreeReview is { } review && review.ChildIds.Count > 0)
        {
            var items = new List<object>();
            foreach (var childId in review.ChildIds.Take(32))
            {
                var child = await TaskGrain(ctx, childId).GetAsync().ConfigureAwait(false);
                items.Add(ToolJson.Map(("id", childId), ("title", child.Title)));
            }
            subtree = ToolJson.Map(("unclosed", review.UnclosedCount), ("items", items));
        }
        return ToolJson.Map(
            ("commandId", commandId), ("taskId", taskId), ("fromStatus", baseline.Status), ("toStatus", result.Status), ("status", result.Status),
            ("flow", result.Flow), ("stage", result.Stage), ("reviewed", null), ("outcome", null), ("changedIds", new[] { taskId }),
            ("subtreeReview", subtree), ("outcomeReview", null), ("warnings", Array.Empty<object>()));
    }

    private async Task<object> AcceptAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var grain = TaskGrain(ctx, taskId);
        var baseline = await grain.GetAsync().ConfigureAwait(false);
        var request = new TaskAcceptRequest
        {
            CommandId = commandId, TaskId = taskId, CommentPreview = ToolJson.OptionalString(args, "comment"), TextRef = ToolJson.OptionalString(args, "reason"),
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        };
        var result = await grain.AcceptTaskAsync(request).ConfigureAwait(false);
        var ignored = new List<string>();
        if (result.AliasedToSubmit)
        {
            foreach (var name in new[] { "next", "skipTo", "force" }) if (args.TryGetProperty(name, out _)) ignored.Add(name);
        }
        var alias = result.AliasedToSubmit ? "submit" : null;
        var eventId = result.Signed ? await LastEventIdAsync(grain).ConfigureAwait(false) : null;
        var reviewed = ToolJson.Map(
            ("signed", result.Signed),
            ("eventId", eventId),
            ("by", result.Signed ? ctx.SessionId : null),
            ("comment", result.Signed ? ToolJson.OptionalString(args, "comment") : null));
        return ToolJson.Map(
            ("commandId", commandId), ("taskId", taskId), ("aliasedTo", alias), ("acceptId", result.AliasedToSubmit ? null : commandId),
            ("accepted", true), ("reviewed", reviewed), ("outcome", null), ("status", result.Status), ("stage", result.Stage),
            ("ignoredParams", ignored), ("fromStatus", baseline.Status), ("toStatus", result.Status), ("flow", result.Flow),
            ("changedIds", new[] { taskId }), ("warnings", Array.Empty<object>()));
    }

    private async Task<object> ReopenAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var reason = ToolJson.RequiredString(args, "reason");
        var grain = TaskGrain(ctx, taskId);
        var baseline = await grain.GetAsync().ConfigureAwait(false);
        var result = await grain.ReopenTaskAsync(new TaskReopenRequest
        {
            CommandId = commandId, TaskId = taskId, Reason = reason,
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        }).ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", commandId), ("taskId", taskId), ("reopened", true), ("fromStage", baseline.Stage), ("toStage", result.Stage),
            ("status", "todo"), ("agent", null), ("cleared", new[] { "block", "reviewed", "delayedUntil" }), ("reason", reason),
            ("rev", result.Rev), ("eventId", null));
    }

    private async Task<object> StageToAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var stage = ToolJson.RequiredString(args, "stage");
        var reason = ToolJson.RequiredString(args, "reason");
        var grain = TaskGrain(ctx, taskId);
        var baseline = await grain.GetAsync().ConfigureAwait(false);
        var result = await grain.StageToTaskAsync(new TaskStageToRequest
        {
            CommandId = commandId, TaskId = taskId, Stage = stage, Reason = reason,
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        }).ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", commandId), ("taskId", taskId), ("stage", result.Stage), ("previousStage", baseline.Stage), ("status", result.Status),
            ("agent", null), ("reason", reason), ("rev", result.Rev), ("eventId", await LastEventIdAsync(grain).ConfigureAwait(false)));
    }

    private async Task<object> ArrangeAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var agent = ToolJson.RequiredString(args, "agent");
        var result = await TaskGrain(ctx, taskId).ArrangeTaskAsync(new TaskArrangeRequest
        {
            CommandId = commandId, TaskId = taskId, Agent = agent,
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        }).ConfigureAwait(false);
        var leaderDesignated = TaskAgentNames.IsLeaderDesignation(agent)
            || string.Equals(agent, ctx.Snapshot.LeaderMemberId, StringComparison.OrdinalIgnoreCase)
            || string.Equals(agent, ctx.Snapshot.LeaderSessionId, StringComparison.OrdinalIgnoreCase);
        var wake = !leaderDesignated && result.WakeHint is { Length: > 0 } hint ? ToolJson.Map(("agent", agent), ("running", false), ("message", hint)) : null;
        return ToolJson.Map(
            ("commandId", commandId), ("taskId", taskId), ("agent", agent), ("status", "inprocess"),
            ("wakeHint", wake), ("reason", ToolJson.OptionalString(args, "reason")), ("rev", result.Rev));
    }

    private async Task<object> MoveAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var board = await Board(ctx).GetBoardAsync().ConfigureAwait(false);
        if (!board.Nodes.TryGetValue(taskId, out var node)) throw BoardTaskErrors.Fail("task_not_found", $"task '{taskId}' not found");
        var beforeId = ToolJson.OptionalString(args, "beforeId");
        var afterId = ToolJson.OptionalString(args, "afterId");
        var result = await Board(ctx).MoveTaskAsync(new MoveTaskRequest
        {
            CommandId = commandId, TaskId = taskId, ParentId = node.ParentId, BeforeId = beforeId, AfterId = afterId,
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        }).ConfigureAwait(false);
        var state = await TaskGrain(ctx, taskId).GetAsync().ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", commandId), ("taskId", taskId), ("parentId", result.ParentId), ("beforeId", beforeId), ("afterId", afterId),
            ("order", result.SiblingRank), ("rev", state.Rev), ("changedIds", new[] { taskId }));
    }

    private async Task<object> RemoveAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var taskId = ToolJson.TaskId(args);
        var board = await Board(ctx).GetBoardAsync().ConfigureAwait(false);
        board.Nodes.TryGetValue(taskId, out var node);
        var state = await TaskGrain(ctx, taskId).GetAsync().ConfigureAwait(false);
        var children = board.ChildrenOrder.TryGetValue(taskId, out var childIds) ? childIds : new List<string>();
        var childItems = new List<object>();
        foreach (var childId in children)
        {
            var childTitle = board.Nodes.TryGetValue(childId, out var childNode) ? childNode.TitleShort : "";
            childItems.Add(ToolJson.Map(("id", childId), ("title", childTitle)));
        }
        await Board(ctx).RemoveTaskAsync(new TaskRemoveRequest
        {
            CommandId = commandId, TaskId = taskId, Reason = ToolJson.OptionalString(args, "reason"),
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        }).ConfigureAwait(false);
        var plan = ToolJson.Map(
            ("id", taskId), ("title", state.Title ?? node?.TitleShort ?? ""), ("status", state.Status ?? node?.StatusShort ?? ""),
            ("children", childItems), ("refs", state.Refs ?? new List<string>()), ("artifacts", Array.Empty<string>()),
            ("materials", ToolJson.Map(("deleted", Array.Empty<string>()), ("leftover", Array.Empty<object>()))),
            ("skippedReferrers", Array.Empty<object>()));
        return ToolJson.Map(("commandId", commandId), ("taskId", taskId), ("removed", true), ("removalPlan", plan));
    }

    private async Task<object> ArchiveAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var dryRun = ToolJson.OptionalBool(args, "dryRun") ?? false;
        var days = ToolJson.OptionalInt(args, "days") ?? 7;
        var reason = ToolJson.OptionalString(args, "reason");
        var explicitId = ToolJson.OptionalString(args, "id") ?? ToolJson.OptionalString(args, "taskId");
        var board = Board(ctx);
        var snapshot = await board.GetBoardAsync().ConfigureAwait(false);
        if (!string.IsNullOrWhiteSpace(explicitId))
        {
            var taskId = explicitId.Trim();
            var nodeFound = snapshot.Nodes.TryGetValue(taskId, out var node);
            if (!nodeFound) throw BoardTaskErrors.Fail("task_not_found", $"task '{taskId}' not found");
            var candidates = new List<object>();
            if (dryRun)
            {
                var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                candidates.Add(ToolJson.Map(
                    ("id", taskId), ("title", node!.TitleShort), ("kind", node.Kind), ("status", node.StatusShort),
                    ("lastUpdate", ToolJson.Iso(node.UpdatedAtMs)), ("ageDays", (int)Math.Max(0, (now - node.UpdatedAtMs) / 86_400_000)),
                    ("eligible", !node.ArchivedMarker && !node.RemovedMarker), ("reason", (string?)null)));
                return ToolJson.Map(("commandId", commandId), ("dryRun", true), ("candidates", candidates), ("archivedRootIds", Array.Empty<string>()),
                    ("skipped", Array.Empty<object>()), ("count", 0), ("reason", reason));
            }
            var result = await board.ArchiveTaskAsync(new TaskArchiveRequest
            {
                CommandId = commandId, TaskId = taskId, Trigger = "user", Reason = reason,
                ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
            }).ConfigureAwait(false);
            return ToolJson.Map(("commandId", commandId), ("dryRun", false), ("candidates", Array.Empty<object>()),
                ("archivedRootIds", new[] { taskId }), ("skipped", Array.Empty<object>()), ("count", 1), ("reason", reason));
        }
        var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var roots = new List<object>();
        var eligibleIds = new List<string>();
        foreach (var rootId in snapshot.RootIds)
        {
            if (!snapshot.Nodes.TryGetValue(rootId, out var node) || node.ArchivedMarker || node.RemovedMarker) continue;
            var ageMs = Math.Max(0, nowMs - node.UpdatedAtMs);
            if (ageMs < (long)days * 86_400_000) continue;
            roots.Add(ToolJson.Map(("id", rootId), ("title", node.TitleShort), ("kind", node.Kind), ("status", node.StatusShort),
                ("lastUpdate", ToolJson.Iso(node.UpdatedAtMs)), ("ageDays", (int)(ageMs / 86_400_000)), ("eligible", true), ("reason", (string?)null)));
            eligibleIds.Add(rootId);
        }
        if (dryRun || ToolJson.OptionalString(args, "confirm") != "archive")
        {
            return ToolJson.Map(("commandId", commandId), ("dryRun", true), ("candidates", roots), ("archivedRootIds", Array.Empty<string>()),
                ("skipped", Array.Empty<object>()), ("count", 0), ("reason", reason));
        }
        var archived = new List<string>();
        var skipped = new List<object>();
        var index = 0;
        foreach (var rootId in eligibleIds)
        {
            try
            {
                await board.ArchiveTaskAsync(new TaskArchiveRequest
                {
                    CommandId = commandId + "-" + index++, TaskId = rootId, Trigger = "auto", Reason = reason,
                    ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
                }).ConfigureAwait(false);
                archived.Add(rootId);
            }
            catch (Exception ex)
            {
                skipped.Add(ToolJson.Map(("id", rootId), ("reason", BoardTaskErrors.CodeOf(ex) ?? ex.GetType().Name)));
            }
        }
        return ToolJson.Map(("commandId", commandId), ("dryRun", false), ("candidates", roots), ("archivedRootIds", archived),
            ("skipped", skipped), ("count", archived.Count), ("reason", reason));
    }

    private async Task<object> ArchivableAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var days = ToolJson.OptionalInt(args, "days") ?? 7;
        var snapshot = await Board(ctx).GetBoardAsync().ConfigureAwait(false);
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var candidates = new List<object>();
        var wouldRemove = new List<string>();
        var removedNodes = snapshot.Nodes.Values.Where(n => n.RemovedMarker).OrderBy(n => n.UpdatedAtMs).ThenBy(n => n.TaskId, StringComparer.Ordinal).ToList();
        foreach (var node in removedNodes)
        {
            var state = await TaskGrain(ctx, node.TaskId).GetAsync().ConfigureAwait(false);
            var at = state.RemovedAtMs ?? node.UpdatedAtMs;
            var ageMs = Math.Max(0, now - at);
            if (ageMs < (long)days * 86_400_000) continue;
            var ageDays = (int)(ageMs / 86_400_000);
            candidates.Add(ToolJson.Map(
                ("id", node.TaskId), ("title", node.TitleShort), ("status", node.StatusShort), ("kind", node.Kind), ("agent", node.Agent),
                ("done", ToolJson.Iso(state.DoneAtMs)), ("updateTime", ToolJson.Iso(node.UpdatedAtMs)), ("ageDays", ageDays),
                ("ageMs", ageMs), ("ageHuman", ageDays + "d")));
            var hasChildren = snapshot.ChildrenOrder.TryGetValue(node.TaskId, out var kids) && kids.Count > 0;
            if (!hasChildren) wouldRemove.Add(node.TaskId);
        }
        return ToolJson.Map(
            ("days", days), ("candidates", candidates), ("excludedByDependents", Array.Empty<object>()),
            ("wouldRemove", wouldRemove), ("count", candidates.Count));
    }

    private async Task<object> PurgeAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var days = ToolJson.OptionalInt(args, "days") ?? 7;
        if (days == 0 && ToolJson.OptionalString(args, "confirm") != "purge-all")
            throw new ToolParamException("confirm_required", "days=0 requires confirm='purge-all'");
        var board = Board(ctx);
        var purged = new List<string>();
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var skipped = new List<object>();
        var guard = 0;
        while (guard++ < 512)
        {
            var snapshot = await board.GetBoardAsync().ConfigureAwait(false);
            var candidate = snapshot.Nodes.Values
                .Where(n => n.RemovedMarker)
                .Where(n => !(snapshot.ChildrenOrder.TryGetValue(n.TaskId, out var kids) && kids.Count > 0))
                .OrderBy(n => n.UpdatedAtMs).ThenBy(n => n.TaskId, StringComparer.Ordinal).ToList();
            var progress = false;
            foreach (var node in candidate)
            {
                var state = await TaskGrain(ctx, node.TaskId).GetAsync().ConfigureAwait(false);
                var at = state.RemovedAtMs ?? node.UpdatedAtMs;
                if (now - at < (long)days * 86_400_000) continue;
                try
                {
                    await board.PurgeTaskAsync(new TaskPurgeRequest
                    {
                        CommandId = commandId + "-" + purged.Count, TaskId = node.TaskId,
                        ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
                    }).ConfigureAwait(false);
                    purged.Add(node.TaskId);
                    progress = true;
                }
                catch (Exception ex)
                {
                    skipped.Add(ToolJson.Map(("id", node.TaskId), ("skippedReferrers", new[] { BoardTaskErrors.CodeOf(ex) ?? ex.GetType().Name })));
                }
            }
            if (!progress) break;
        }
        return ToolJson.Map(
            ("commandId", commandId), ("purgedRows", purged.Count), ("purgedIds", purged), ("skippedReferrers", skipped),
            ("removedArtifacts", Array.Empty<string>()), ("days", days));
    }

    private async Task<object> BoardInitAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var board = Board(ctx);
        var before = await board.GetBoardAsync().ConfigureAwait(false);
        var activeRoots = before.RootIds.Where(id => before.Nodes.TryGetValue(id, out var rootNode) && !rootNode.RemovedMarker && !rootNode.ArchivedMarker).ToList();
        var wasEmpty = activeRoots.Count == 0;
        var takeOver = ToolJson.OptionalBool(args, "takeOver") ?? false;
        await board.BoardInitAsync(new BoardInitRequest
        {
            CommandId = commandId, TakeOver = takeOver, Confirm = ToolJson.OptionalString(args, "confirm"),
            Reason = ToolJson.OptionalString(args, "reason"),
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        }).ConfigureAwait(false);
        string rootId;
        var created = false;
        var title = ToolJson.OptionalString(args, "title");
        var createRoot = wasEmpty && !string.IsNullOrWhiteSpace(title);
        if (createRoot)
        {
            var create = await board.CreateTaskAsync(new TaskCreateRequest
            {
                CommandId = commandId + "-root", ParentId = null, Title = title!.Trim(),
                Weight = ToolJson.OptionalInt(args, "weight") ?? 3, Kind = NormalizeKind(ToolJson.OptionalString(args, "kind") ?? "scenario"),
                ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
            }).ConfigureAwait(false);
            rootId = create.TaskId;
            created = true;
        }
        else if (!wasEmpty) rootId = activeRoots[0];
        else
        {
            return ToolJson.Map(
                ("commandId", commandId), ("created", false), ("taskId", null), ("node", null),
                ("flow", null), ("stage", null),
                ("leaderBound", string.Equals(ctx.Snapshot.LeaderSessionId, ctx.SessionId, StringComparison.Ordinal)),
                ("takeOver", takeOver), ("reason", ToolJson.OptionalString(args, "reason")), ("initialized", true));
        }
        var snapshot = await board.GetBoardAsync().ConfigureAwait(false);
        snapshot.Nodes.TryGetValue(rootId, out var node);
        var state = await TaskGrain(ctx, rootId).GetAsync().ConfigureAwait(false);
        var nodeMap = ToolJson.Map(
            ("id", rootId), ("title", node?.TitleShort ?? state.Title), ("kind", node?.Kind ?? state.Kind),
            ("status", node?.StatusShort ?? state.Status), ("weight", node?.Weight ?? state.Weight),
            ("flow", state.Flow), ("stage", state.Stage));
        return ToolJson.Map(
            ("commandId", commandId), ("created", created), ("taskId", rootId), ("node", nodeMap),
            ("flow", state.Flow), ("stage", state.Stage),
            ("leaderBound", string.Equals(ctx.Snapshot.LeaderSessionId, ctx.SessionId, StringComparison.Ordinal)),
            ("takeOver", takeOver), ("reason", ToolJson.OptionalString(args, "reason")));
    }

    private async Task<object> BoardMaintainAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var dryRun = ToolJson.OptionalBool(args, "dryRun") ?? false;
        var result = await Board(ctx).BoardMaintainAsync(new BoardMaintainRequest { DryRun = dryRun }).ConfigureAwait(false);
        var snapshot = await Board(ctx).GetBoardAsync().ConfigureAwait(false);
        var issues = new List<object>();
        foreach (var raw in result.Inconsistencies ?? new List<string>())
        {
            var split = raw.Split(':', 3);
            var code = split[0];
            string? nodeId = split.Length > 1 && split[1].Length > 0 && !split[1].Contains(' ') ? split[1] : null;
            issues.Add(ToolJson.Map(("code", code), ("nodeId", nodeId), ("message", raw)));
        }
        var active = snapshot.Nodes.Values.Where(n => !n.RemovedMarker && !n.ArchivedMarker).ToList();
        var counts = ToolJson.Map(
            ("todo", active.Count(n => n.StatusShort == "todo")),
            ("inprocess", active.Count(n => n.StatusShort == "inprocess")),
            ("completed", active.Count(n => n.StatusShort == "completed")),
            ("total", active.Count));
        return ToolJson.Map(
            ("board", ToolJson.Map(("counts", counts), ("inconsistencies", issues))),
            ("actions", Array.Empty<object>()), ("inconsistencies", issues),
            ("archive", ToolJson.Map(("candidates", 0), ("archived", 0), ("ids", Array.Empty<string>()))),
            ("advice", issues.Count == 0 ? "no inconsistencies" : $"found {issues.Count} inconsistencies"), ("dryRun", dryRun));
    }

    private async Task<object> ReportBugAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var title = ToolJson.RequiredString(args, "title");
        var detail = ToolJson.RequiredString(args, "detail");
        var snapshot = await Board(ctx).GetBoardAsync().ConfigureAwait(false);
        var container = snapshot.Nodes.Values.FirstOrDefault(n => n.TitleShort == "插件问题" && !n.ArchivedMarker && !n.RemovedMarker && n.Kind == "module");
        var created = await Board(ctx).CreateTaskAsync(new TaskCreateRequest
        {
            CommandId = commandId, ParentId = container?.TaskId, Title = title, Kind = "analysis", Weight = 3,
            Brief = detail.Length > 100 ? detail[..100] : detail, Detail = detail,
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        }).ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", commandId), ("nodeId", created.TaskId), ("title", title), ("deduped", created.Replayed),
            ("resolvedBy", container is not null ? "title" : "root"), ("commentAppended", false));
    }

    private async Task<object> ReportIssueAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var title = ToolJson.RequiredString(args, "title");
        var detail = ToolJson.RequiredString(args, "detail");
        var target = ToolJson.OptionalString(args, "target") ?? "current";
        var dryRun = ToolJson.OptionalBool(args, "dryRun") ?? false;
        if (target is not ("current" or "self") && !string.Equals(target, ctx.TeamId, StringComparison.Ordinal))
            throw new ToolParamException("unknown_target", $"target '{target}' is not registered in this host");
        if (dryRun) return ToolJson.Map(("commandId", commandId), ("title", title), ("target", target), ("created", false), ("deduped", false), ("dryRun", true), ("nodeId", (string?)null), ("existingNodeId", (string?)null), ("url", (string?)null));
        var created = await Board(ctx).CreateTaskAsync(new TaskCreateRequest
        {
            CommandId = commandId, ParentId = null, Title = title, Kind = "analysis", Weight = 3,
            Brief = detail.Length > 100 ? detail[..100] : detail, Detail = detail,
            ActorSessionId = ctx.SessionId, ActorKind = SessionKind(ctx), ActorMemberId = ctx.MemberId,
        }).ConfigureAwait(false);
        return ToolJson.Map(
            ("commandId", commandId), ("title", title), ("target", target), ("created", true), ("deduped", created.Replayed), ("dryRun", false),
            ("nodeId", created.TaskId), ("existingNodeId", (string?)null), ("url", (string?)null));
    }
}
