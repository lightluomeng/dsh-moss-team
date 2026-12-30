using System.Text.Json;
using DshMossTeam.Platform;

namespace DshMossTeam.Host;

internal sealed class ToolParamException : Exception
{
    public string Code { get; }

    public ToolParamException(string code, string message) : base(message)
    {
        Code = code;
    }
}

internal sealed record ToolError(string Code, string Message, bool Retryable, string Source);

internal static class ToolRequestContext
{
    public static readonly AsyncLocal<string?> TopLevelCommandId = new();
}

internal static class ToolResults
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public static JsonElement Ok(object data) => JsonSerializer.SerializeToElement(new Dictionary<string, object?>
    {
        ["ok"] = true,
        ["data"] = data,
    }, JsonOptions);

    public static JsonElement OkWithExtensions(object data, IReadOnlyDictionary<string, object?> extensions) => JsonSerializer.SerializeToElement(new Dictionary<string, object?>
    {
        ["ok"] = true,
        ["data"] = data,
        ["extensions"] = extensions,
    }, JsonOptions);

    public static JsonElement Error(ToolError error) => JsonSerializer.SerializeToElement(new Dictionary<string, object?>
    {
        ["ok"] = false,
        ["data"] = null,
        ["error"] = new Dictionary<string, object?>
        {
            ["code"] = error.Code,
            ["message"] = error.Message,
            ["retryable"] = error.Retryable,
            ["source"] = error.Source,
        },
    }, JsonOptions);

    public static ToolError FromException(Exception exception)
    {
        if (exception is ToolParamException parameter) return new ToolError(parameter.Code, parameter.Message, false, "validation");
        if (exception is ProgressiveReadException progressive) return new ToolError(progressive.Code, progressive.Message, progressive.Retryable, "fail_closed");
        if (exception is TimeoutException or OperationCanceledException) return new ToolError("authority_timeout", "授权或领域调用超时", true, "fail_closed");
        var board = BoardTaskErrors.Find(exception);
        if (board is not null) return Classify(board.Code, CleanBoardMessage(board.Code, board.Message), IsRetryable(board.Code));
        var discussion = DiscussionErrors.Find(exception);
        if (discussion is not null) return Classify(discussion.Code, discussion.Message, IsRetryable(discussion.Code));
        var attachment = AttachmentErrors.Find(exception);
        if (attachment is not null) return Classify(attachment.Code, attachment.Message, attachment.Retryable);
        var outbox = OutboxContractErrors.Find(exception);
        if (outbox is not null) return Classify(outbox.Code, outbox.Message, outbox.Retryable);
        var scheduleCode = ScheduleErrors.CodeOf(exception);
        if (scheduleCode is not null) return Classify(scheduleCode, "调度命令执行失败", false);
        return new ToolError("tool_failed", "工具执行失败", false, "fail_closed");
    }

    private static string CleanBoardMessage(string code, string message)
    {
        const string prefix = BoardTaskErrors.Prefix;
        if (string.IsNullOrEmpty(message) || !message.StartsWith(prefix, StringComparison.Ordinal)) return message;
        var rest = message.Substring(prefix.Length);
        var codePrefix = code + ": ";
        return rest.StartsWith(codePrefix, StringComparison.Ordinal) ? rest.Substring(codePrefix.Length) : rest;
    }

    private static bool IsRetryable(string code) => code is "outbox_backpressure" or "directory_unavailable" or "snapshot_rebuilding" or "authority_unavailable" or "team-unavailable" or "too-many-requests";

    private static ToolError Classify(string code, string message, bool retryable)
    {
        var source = code switch
        {
            _ when code.Contains("not_found", StringComparison.Ordinal) || code is "not-found" or "no-board" or "item-not-found" or "comment-not-found" => "not_found",
            _ when code.Contains("conflict", StringComparison.Ordinal) || code is "rev_conflict" or "tree_rev_conflict" or "idempotency_conflict" or "outbox_backpressure" or "directory_unavailable" or "snapshot_rebuilding" or "too-many-requests" => "conflict",
            _ when code is "forbidden" or "ROLE_FORBIDDEN" or "self-accept" or "user_completion_required" => "authority",
            _ when retryable => "fail_closed",
            _ => "validation",
        };
        return new ToolError(code, message, retryable, source);
    }
}

internal static class ToolJson
{
    public static string RequiredString(JsonElement args, string name)
    {
        if (!args.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString()))
            throw new ToolParamException("invalid_params", $"{name} 必须是非空字符串");
        return value.GetString()!.Trim();
    }

    public static string? OptionalString(JsonElement args, string name)
    {
        if (!args.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null) return null;
        if (value.ValueKind != JsonValueKind.String) throw new ToolParamException("invalid_params", $"{name} 必须是字符串");
        return value.GetString();
    }

    public static string? OptionalStringOrNull(JsonElement args, string name) => OptionalString(args, name);

    public static bool? OptionalBool(JsonElement args, string name)
    {
        if (!args.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null) return null;
        if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw new ToolParamException("invalid_params", $"{name} 必须是布尔值");
        return value.GetBoolean();
    }

    public static int? OptionalInt(JsonElement args, string name)
    {
        if (!args.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null) return null;
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out var result)) throw new ToolParamException("invalid_params", $"{name} 必须是整数");
        return result;
    }

    public static long? OptionalLong(JsonElement args, string name)
    {
        if (!args.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null) return null;
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var result)) throw new ToolParamException("invalid_params", $"{name} 必须是整数");
        return result;
    }

    public static List<string>? OptionalStringList(JsonElement args, string name)
    {
        if (!args.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null) return null;
        if (value.ValueKind != JsonValueKind.Array) throw new ToolParamException("invalid_params", $"{name} 必须是字符串数组");
        var result = new List<string>();
        foreach (var item in value.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) throw new ToolParamException("invalid_params", $"{name} 必须是字符串数组");
            var text = item.GetString();
            if (text is null) throw new ToolParamException("invalid_params", $"{name} 必须是字符串数组");
            result.Add(text);
        }
        return result;
    }

    public static string TaskId(JsonElement args)
    {
        var id = OptionalString(args, "id") ?? OptionalString(args, "taskId");
        if (string.IsNullOrWhiteSpace(id)) throw new ToolParamException("invalid_params", "id/taskId 至少提供一个");
        if (!string.IsNullOrWhiteSpace(args.TryGetProperty("id", out _) ? OptionalString(args, "id") : null)
            && args.TryGetProperty("taskId", out var alias) && alias.ValueKind == JsonValueKind.String
            && !string.Equals(OptionalString(args, "id"), alias.GetString(), StringComparison.Ordinal))
            throw new ToolParamException("invalid_params", "id 与 taskId 不一致");
        return id.Trim();
    }

    public static long ParseIsoMs(string? value, string name)
    {
        if (string.IsNullOrWhiteSpace(value) || !DateTimeOffset.TryParse(value, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind, out var parsed))
            throw new ToolParamException("invalid_params", $"{name} 必须是 ISO 时间");
        return parsed.ToUnixTimeMilliseconds();
    }

    public static string? Iso(long? ms) => ms.HasValue ? DateTimeOffset.FromUnixTimeMilliseconds(ms.Value).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture) : null;

    public static string Iso(long ms) => Iso((long?)ms)!;

    public static string CommandId(JsonElement args, string toolName) => OptionalString(args, "commandId") is { Length: > 0 } supplied ? supplied : "dmt-" + Guid.NewGuid().ToString("N");

    public static Dictionary<string, object?> Map(params (string Key, object? Value)[] pairs)
    {
        var map = new Dictionary<string, object?>(StringComparer.Ordinal);
        foreach (var (key, value) in pairs) map[key] = value;
        return map;
    }

    public static void RequireRange(int? value, int min, int max, string name)
    {
        if (value.HasValue && (value.Value < min || value.Value > max)) throw new ToolParamException("invalid_params", $"{name} 必须在 {min}..{max} 之间");
    }
}
