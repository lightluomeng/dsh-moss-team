using System.Text.Json;

namespace DshMossTeam.Host;

internal static class ToolParamValidator
{
    private static readonly HashSet<string> Common = new(["commandId", "extensions"], StringComparer.Ordinal);

    private static readonly Dictionary<string, string[]> Allowed = new(StringComparer.Ordinal)
    {
        ["dmt_summary"] = ["status", "statuses", "blocked", "activeOnly", "archivedOnly", "updateAfter", "parentId", "ids", "unblockedWithinHours", "sinceLimit", "includeFocus", "roles", "cardsLimit", "recentEventsLimit", "rootsLimit", "since"],
        ["dmt_list"] = ["status", "statuses", "blocked", "activeOnly", "archivedOnly", "updateAfter", "parentId", "ids", "limit", "fields", "view", "cursor"],
        ["dmt_detail"] = ["id", "taskId", "limit", "cursor", "sections", "include"],
        ["dmt_create"] = ["parentId", "title", "weight", "kind", "brief", "detail", "agent", "delayedUntil", "mailbox", "forceEmptyRefs", "flow"],
        ["dmt_change"] = ["id", "taskId", "field", "value", "reason", "mode", "delayedUntil", "forceEmptyRefs"],
        ["dmt_comment"] = ["id", "taskId", "text", "forceEmptyRefs"],
        ["dmt_block"] = ["id", "taskId", "reason", "waitFor", "preTask"],
        ["dmt_unblock"] = ["id", "taskId", "reason"],
        ["dmt_start"] = ["id", "taskId", "reason"],
        ["dmt_progress"] = ["id", "taskId", "field", "value", "reason", "mode", "forceEmptyRefs"],
        ["dmt_submit"] = ["id", "taskId", "comment", "reason", "confirmCoverage", "coverageNote", "outcome"],
        ["dmt_complete"] = ["id", "taskId", "comment", "next", "reason", "outcome", "forceEmptyRefs"],
        ["dmt_accept"] = ["id", "taskId", "comment", "next", "skipTo", "reason", "force"],
        ["dmt_reopen"] = ["id", "taskId", "reason"],
        ["dmt_stage_to"] = ["id", "taskId", "stage", "reason"],
        ["dmt_arrange"] = ["id", "taskId", "agent", "reason"],
        ["dmt_move"] = ["id", "taskId", "beforeId", "afterId"],
        ["dmt_remove"] = ["id", "taskId", "reason"],
        ["dmt_archive"] = ["id", "taskId", "days", "reason", "dryRun", "confirm"],
        ["dmt_archivable"] = ["days"],
        ["dmt_purge"] = ["days", "confirm"],
        ["dmt_board_init"] = ["title", "weight", "kind", "takeOver", "confirm", "reason"],
        ["dmt_board_maintain"] = ["dryRun"],
        ["dmt_export"] = ["to"],
        ["dmt_discussion_read"] = ["round", "includeArchived", "includeRequests"],
        ["dmt_discussion_write"] = ["action", "baseRevision", "round", "mode", "title", "intro", "expiresAt", "scope", "items", "addItems", "itemIds", "answers", "resolution", "note", "reason"],
        ["dmt_agent_archive"] = ["sessionId", "note", "defer", "action", "source", "reasonCode"],
        ["dmt_session_reset"] = ["target", "confirm", "dryRun", "keepSessions"],
        ["dmt_report_issue"] = ["title", "detail", "target", "sourceKey", "dryRun"],
        ["dmt_report_bug"] = ["title", "detail", "sourceKey"],
        ["dmt_tree"] = ["taskId", "depth", "limit", "cursor", "expandClosed", "expandArchived"],
        ["dmt_events"] = ["taskId", "types", "panelVisible", "since", "until", "limit", "cursor", "order", "includeLegacy"],
        ["dmt_content_read"] = ["ref", "offset", "maxBytes", "encoding"],
    };

    private static readonly Dictionary<string, string[]> Required = new(StringComparer.Ordinal)
    {
        ["dmt_create"] = ["title", "weight"],
        ["dmt_change"] = ["field", "value"],
        ["dmt_comment"] = ["text"],
        ["dmt_block"] = ["reason"],
        ["dmt_unblock"] = ["reason"],
        ["dmt_reopen"] = ["reason"],
        ["dmt_stage_to"] = ["stage", "reason"],
        ["dmt_arrange"] = ["agent"],
        ["dmt_discussion_write"] = ["action", "baseRevision"],
        ["dmt_agent_archive"] = ["sessionId"],
        ["dmt_report_issue"] = ["title", "detail"],
        ["dmt_report_bug"] = ["title", "detail"],
        ["dmt_content_read"] = ["ref"],
    };

    private static readonly Dictionary<string, string> Types = new(StringComparer.Ordinal)
    {
        ["commandId"] = "string", ["id"] = "string", ["taskId"] = "string", ["title"] = "string", ["kind"] = "string", ["brief"] = "string", ["detail"] = "string",
        ["parentId"] = "string?", ["field"] = "string", ["reason"] = "string", ["mode"] = "string", ["delayedUntil"] = "string?", ["agent"] = "string?",
        ["flow"] = "string", ["text"] = "string", ["comment"] = "string", ["coverageNote"] = "string", ["outcome"] = "string", ["next"] = "string", ["skipTo"] = "string",
        ["stage"] = "string", ["beforeId"] = "string", ["afterId"] = "string", ["confirm"] = "string", ["to"] = "string",
        ["sessionId"] = "string", ["action"] = "string", ["source"] = "string", ["reasonCode"] = "string", ["target"] = "string", ["sourceKey"] = "string",
        ["intro"] = "string", ["expiresAt"] = "string?", ["resolution"] = "string", ["note"] = "string", ["ref"] = "string", ["encoding"] = "string",
        ["status"] = "string", ["updateAfter"] = "string", ["cursor"] = "string", ["view"] = "string", ["since"] = "string", ["until"] = "string", ["order"] = "string",
        ["weight"] = "integer", ["days"] = "integer", ["sinceLimit"] = "integer", ["cardsLimit"] = "integer", ["recentEventsLimit"] = "integer", ["rootsLimit"] = "integer",
        ["limit"] = "integer", ["round"] = "integer", ["baseRevision"] = "integer", ["offset"] = "integer", ["maxBytes"] = "integer", ["depth"] = "integer",
        ["unblockedWithinHours"] = "number", ["bound"] = "boolean", ["mailbox"] = "boolean", ["forceEmptyRefs"] = "boolean", ["blocked"] = "boolean", ["activeOnly"] = "boolean",
        ["archivedOnly"] = "boolean", ["includeFocus"] = "boolean", ["confirmCoverage"] = "boolean", ["force"] = "boolean", ["dryRun"] = "boolean", ["takeOver"] = "boolean",
        ["includeArchived"] = "boolean", ["includeRequests"] = "boolean", ["expandClosed"] = "boolean", ["expandArchived"] = "boolean", ["panelVisible"] = "boolean",
        ["includeLegacy"] = "boolean", ["defer"] = "boolean",
        ["statuses"] = "array", ["ids"] = "array", ["roles"] = "array", ["fields"] = "array", ["sections"] = "array", ["include"] = "array", ["waitFor"] = "array", ["preTask"] = "array",
        ["itemIds"] = "array", ["answers"] = "array", ["items"] = "array", ["addItems"] = "array", ["types"] = "array", ["keepSessions"] = "array",
        ["scope"] = "object", ["extensions"] = "object", ["value"] = "any",
    };

    private static readonly Dictionary<string, HashSet<string>> Enums = new(StringComparer.Ordinal)
    {
        ["change.field"] = new(["title", "brief", "detail", "outcome", "status", "agent", "kind", "weight", "refs", "reason", "delayedUntil", "mailbox", "stage", "flow"], StringComparer.Ordinal),
        ["change.mode"] = new(["replace", "append"], StringComparer.Ordinal),
        ["progress.field"] = new(["status", "refs", "reason"], StringComparer.Ordinal),
        ["progress.mode"] = new(["append"], StringComparer.Ordinal),
        ["create.kind"] = new(["scenario", "module", "analysis", "impl", "report", "project", "iteration"], StringComparer.Ordinal),
        ["complete.next"] = new(["leader", "member", "user"], StringComparer.Ordinal),
        ["accept.next"] = new(["leader", "member", "user"], StringComparer.Ordinal),
        ["accept.skipTo"] = new(["leader", "member", "user", "end"], StringComparer.Ordinal),
        ["archive.confirm"] = new(["archive"], StringComparer.Ordinal),
        ["purge.confirm"] = new(["purge-all"], StringComparer.Ordinal),
        ["board_init.kind"] = new(["scenario", "module", "analysis", "impl", "report", "project", "iteration"], StringComparer.Ordinal),
        ["board_init.confirm"] = new(["takeover"], StringComparer.Ordinal),
        ["discussion_write.action"] = new(["publish", "patch", "resolve", "keep", "remove"], StringComparer.Ordinal),
        ["discussion_write.mode"] = new(["discussion", "review"], StringComparer.Ordinal),
        ["agent_archive.action"] = new(["archive", "status", "cancel"], StringComparer.Ordinal),
        ["agent_archive.source"] = new(["manual", "manual-quality"], StringComparer.Ordinal),
        ["session_reset.target"] = new(["leader"], StringComparer.Ordinal),
        ["session_reset.confirm"] = new(["reset"], StringComparer.Ordinal),
        ["events.order"] = new(["asc", "desc"], StringComparer.Ordinal),
        ["content_read.encoding"] = new(["utf-8"], StringComparer.Ordinal),
    };

    public static void Validate(string toolName, JsonElement args)
    {
        if (!Allowed.TryGetValue(toolName, out var allowed)) throw new ToolParamException("tool_not_found", "工具不存在");
        if (args.ValueKind != JsonValueKind.Object) throw new ToolParamException("invalid_params", "arguments 必须是对象");
        var names = new HashSet<string>(allowed, StringComparer.Ordinal);
        names.UnionWith(Common);
        foreach (var property in args.EnumerateObject())
        {
            if (!names.Contains(property.Name)) throw new ToolParamException("invalid_params", $"未知字段: {property.Name}");
            ValidateType(toolName, property.Name, property.Value);
        }
        if (Required.TryGetValue(toolName, out var required))
        {
            foreach (var name in required)
            {
                if (!args.TryGetProperty(name, out var value)) throw new ToolParamException("invalid_params", $"缺少必填字段: {name}");
                if (value.ValueKind == JsonValueKind.Null && !(toolName == "dmt_change" && name == "value")) throw new ToolParamException("invalid_params", $"缺少必填字段: {name}");
                if (value.ValueKind == JsonValueKind.String && string.IsNullOrWhiteSpace(value.GetString())) throw new ToolParamException("invalid_params", $"{name} 不能为空");
            }
        }
        if (args.TryGetProperty("extensions", out var ext) && ext.ValueKind == JsonValueKind.Object)
        {
            foreach (var property in ext.EnumerateObject()) if (!property.Name.StartsWith("x-", StringComparison.Ordinal)) throw new ToolParamException("invalid_params", "extensions 只允许 x-* 命名空间");
        }
        ValidateRanges(toolName, args);
        ValidateEnums(toolName, args);
        if (toolName == "dmt_discussion_write") ValidateDiscussionWrite(args);
    }

    private static void ValidateType(string toolName, string name, JsonElement value)
    {
        if (name is "agent" && toolName == "dmt_arrange")
        {
            if (value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString())) throw new ToolParamException("invalid_params", "agent 必须是非空字符串");
            return;
        }
        if (!Types.TryGetValue(name, out var type)) return;
        if (value.ValueKind == JsonValueKind.Null) { if (type.EndsWith('?')) return; throw new ToolParamException("invalid_params", $"{name} 不能为 null"); }
        if (type == "any") return;
        if (name == "commandId" && (value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString()))) throw new ToolParamException("invalid_params", "commandId 必须是非空字符串");
        var actual = value.ValueKind switch
        {
            JsonValueKind.String => "string",
            JsonValueKind.True or JsonValueKind.False => "boolean",
            JsonValueKind.Number => value.TryGetInt32(out _) ? "integer" : "number",
            JsonValueKind.Array => "array",
            JsonValueKind.Object => "object",
            _ => "unknown",
        };
        var expected = type.TrimEnd('?');
        if (expected == "string" && actual != "string") throw new ToolParamException("invalid_params", $"{name} 类型错误");
        if (expected == "integer" && actual != "integer") throw new ToolParamException("invalid_params", $"{name} 必须是整数");
        if (expected == "number" && actual is not ("integer" or "number")) throw new ToolParamException("invalid_params", $"{name} 必须是数字");
        if (expected is "boolean" or "array" or "object" && actual != expected) throw new ToolParamException("invalid_params", $"{name} 类型错误");
    }

    private static void ValidateRanges(string toolName, JsonElement args)
    {
        void Range(string name, int min, int max)
        {
            if (args.TryGetProperty(name, out var value) && value.ValueKind != JsonValueKind.Null)
            {
                var v = value.GetInt32();
                if (v < min || v > max) throw new ToolParamException("invalid_params", $"{name} 必须在 {min}..{max} 之间");
            }
        }
        Range("weight", 1, 5);
        Range("days", 0, int.MaxValue);
        Range("limit", 1, 100);
        Range("depth", 1, 8);
        Range("round", 1, int.MaxValue);
        Range("offset", 0, int.MaxValue);
        Range("maxBytes", 1, int.MaxValue);
        Range("baseRevision", 0, int.MaxValue);
        Range("cardsLimit", 0, 15);
        Range("recentEventsLimit", 0, 20);
        Range("rootsLimit", 0, 20);
        Range("sinceLimit", 0, 20);
        if (args.TryGetProperty("unblockedWithinHours", out var hours) && hours.ValueKind != JsonValueKind.Null && hours.GetDouble() < 0) throw new ToolParamException("invalid_params", "unblockedWithinHours 不能为负");
        if (toolName == "dmt_list") Range("limit", 1, 50);
        if (toolName == "dmt_detail") Range("limit", 1, 50);
        if (toolName == "dmt_events") Range("limit", 1, 50);
        if (toolName == "dmt_tree") { Range("limit", 1, 100); Range("depth", 1, 8); }
    }

    private static void ValidateEnums(string toolName, JsonElement args)
    {
        var prefix = toolName.StartsWith("dmt_", StringComparison.Ordinal) ? toolName[4..] : toolName;
        foreach (var property in args.EnumerateObject())
        {
            if (property.Value.ValueKind != JsonValueKind.String) continue;
            if (Enums.TryGetValue(prefix + "." + property.Name, out var allowed) && !allowed.Contains(property.Value.GetString() ?? ""))
                throw new ToolParamException("invalid_params", $"{property.Name} 取值非法");
        }
        if (toolName == "dmt_create" && args.TryGetProperty("kind", out var createKind) && createKind.ValueKind == JsonValueKind.String && !Enums["create.kind"].Contains(createKind.GetString() ?? ""))
            throw new ToolParamException("invalid_params", "kind 取值非法");
        if (toolName == "dmt_board_init" && args.TryGetProperty("kind", out var initKind) && initKind.ValueKind == JsonValueKind.String && !Enums["board_init.kind"].Contains(initKind.GetString() ?? ""))
            throw new ToolParamException("invalid_params", "kind 取值非法");
    }

    private static void ValidateDiscussionWrite(JsonElement args)
    {
        if (args.TryGetProperty("items", out var items) && items.ValueKind == JsonValueKind.Array)
        {
            if (items.GetArrayLength() < 1 || items.GetArrayLength() > 50) throw new ToolParamException("invalid_params", "items 必须为 1..50 项");
            foreach (var item in items.EnumerateArray()) ValidateDiscussionItem(item, allowId: true);
        }
        if (args.TryGetProperty("addItems", out var add) && add.ValueKind == JsonValueKind.Array)
        {
            if (add.GetArrayLength() > 50) throw new ToolParamException("invalid_params", "addItems 最多 50 项");
            foreach (var item in add.EnumerateArray()) ValidateDiscussionItem(item, allowId: true);
        }
        if (args.TryGetProperty("itemIds", out var itemIds) && itemIds.ValueKind == JsonValueKind.Array)
        {
            if (itemIds.GetArrayLength() < 1 || itemIds.GetArrayLength() > 50) throw new ToolParamException("invalid_params", "itemIds 必须为 1..50 项");
        }
        if (args.TryGetProperty("answers", out var answers) && answers.ValueKind == JsonValueKind.Array && answers.GetArrayLength() > 50) throw new ToolParamException("invalid_params", "answers 最多 50 项");
        if (args.TryGetProperty("title", out var title) && title.ValueKind == JsonValueKind.String && title.GetString()!.Length > 120) throw new ToolParamException("invalid_params", "title 最多 120 字符");
        if (args.TryGetProperty("intro", out var intro) && intro.ValueKind == JsonValueKind.String && intro.GetString()!.Length > 2000) throw new ToolParamException("invalid_params", "intro 最多 2000 字符");
    }

    private static void ValidateDiscussionItem(JsonElement item, bool allowId)
    {
        if (item.ValueKind != JsonValueKind.Object) throw new ToolParamException("invalid_params", "items[] 必须是对象");
        var allowed = new HashSet<string>(["id", "order", "title", "context", "sourceRefs", "selection", "allowOther", "options"], StringComparer.Ordinal);
        if (!allowId) allowed.Remove("id");
        foreach (var property in item.EnumerateObject()) if (!allowed.Contains(property.Name)) throw new ToolParamException("invalid_params", $"items[] 未知字段: {property.Name}");
        if (!item.TryGetProperty("title", out var title) || title.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(title.GetString())) throw new ToolParamException("invalid_params", "items[].title 必填");
    }
}
