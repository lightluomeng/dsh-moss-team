using System.Globalization;
using System.Text.Json;

namespace DshMossTeam.Audit;

public sealed record TemplateRenderResult(bool Ok, string Text, string TemplateId, string TemplateRevision, string? ErrorCode = null, string? MissingParam = null);

public sealed class MessageTemplate
{
    public string TemplateId { get; init; } = string.Empty;
    public string TemplateRevision { get; init; } = "1.0.0";
    public string Pattern { get; init; } = string.Empty;
    public IReadOnlyList<string> RequiredParams { get; init; } = Array.Empty<string>();
}

public static class AuditTemplates
{
    private static readonly Dictionary<string, List<MessageTemplate>> Templates = Build();

    public static IReadOnlyCollection<string> TemplateIds => Templates.Keys.OrderBy(x => x, StringComparer.Ordinal).ToArray();

    public static IReadOnlyList<MessageTemplate> Versions(string templateId)
    {
        return Templates.TryGetValue(templateId, out var list) ? list : Array.Empty<MessageTemplate>();
    }

    public static TemplateRenderResult Render(string templateId, string? templateRevision, IReadOnlyDictionary<string, JsonElement>? parameters)
    {
        var revision = string.IsNullOrWhiteSpace(templateRevision) ? "1.0.0" : templateRevision!;
        if (!Templates.TryGetValue(templateId, out var versions))
        {
            return new TemplateRenderResult(false, $"[template unavailable: {templateId}]", templateId, revision, "TEMPLATE_NOT_FOUND");
        }
        var template = versions.FirstOrDefault(v => v.TemplateRevision == revision) ?? versions.LastOrDefault();
        if (template is null)
        {
            return new TemplateRenderResult(false, $"[template unavailable: {templateId}]", templateId, revision, "TEMPLATE_NOT_FOUND");
        }
        var text = template.Pattern;
        foreach (var name in template.RequiredParams)
        {
            if (parameters is null || !parameters.TryGetValue(name, out var value) || !TryFormatScalar(value, out var formatted))
            {
                return new TemplateRenderResult(false, $"[template {templateId} missing param {name}]", templateId, template.TemplateRevision, "MISSING_TEMPLATE_PARAM", name);
            }
            text = text.Replace("{" + name + "}", formatted, StringComparison.Ordinal);
        }
        foreach (var pair in parameters ?? new Dictionary<string, JsonElement>())
        {
            if (!template.RequiredParams.Contains(pair.Key, StringComparer.Ordinal)) continue;
            if (!TryFormatScalar(pair.Value, out var formatted))
            {
                return new TemplateRenderResult(false, $"[template {templateId} invalid param {pair.Key}]", templateId, template.TemplateRevision, "INVALID_TEMPLATE_PARAM", pair.Key);
            }
        }
        return new TemplateRenderResult(true, text, templateId, template.TemplateRevision);
    }

    private static bool TryFormatScalar(JsonElement value, out string text)
    {
        text = value.ValueKind switch
        {
            JsonValueKind.String => value.GetString() ?? string.Empty,
            JsonValueKind.Number => value.TryGetInt64(out var l) ? l.ToString(CultureInfo.InvariantCulture) : value.GetDecimal().ToString("G29", CultureInfo.InvariantCulture),
            JsonValueKind.True => "true",
            JsonValueKind.False => "false",
            JsonValueKind.Null => "null",
            _ => string.Empty
        };
        if (text.Length > 256) text = text[..256];
        return value.ValueKind is JsonValueKind.String or JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False or JsonValueKind.Null;
    }

    private static Dictionary<string, List<MessageTemplate>> Build()
    {
        var list = new[]
        {
            new MessageTemplate { TemplateId = "guard.leader.ask.noncoop", TemplateRevision = "1.0.0", Pattern = "Leader tool {tool} requires user interaction while cooperative mode is off.", RequiredParams = new[] { "tool" } },
            new MessageTemplate { TemplateId = "audit.tool.failure.window", TemplateRevision = "1.0.0", Pattern = "{count} tool failures in the last {windowMs} ms.", RequiredParams = new[] { "count", "windowMs" } },
            new MessageTemplate { TemplateId = "guard.basic.permission", TemplateRevision = "1.0.0", Pattern = "Tool {tool} is not permitted by basic permission policy.", RequiredParams = new[] { "tool" } },
            new MessageTemplate { TemplateId = "turn.duration.high", TemplateRevision = "1.0.0", Pattern = "Measured turn duration value {count} exceeds the configured threshold.", RequiredParams = new[] { "count" } },
            new MessageTemplate { TemplateId = "audit.turn.source.unknown", TemplateRevision = "1.0.0", Pattern = "Turn sourceKind {sourceKind} requires audit review.", RequiredParams = new[] { "sourceKind" } },
            new MessageTemplate { TemplateId = "audit.discussion.awaiting.leader", TemplateRevision = "1.0.0", Pattern = "Active discussion round has items awaiting leader decisions.", RequiredParams = Array.Empty<string>() },
            new MessageTemplate { TemplateId = "audit.discussion.state", TemplateRevision = "1.0.0", Pattern = "Active discussion round state requires audit observation.", RequiredParams = Array.Empty<string>() }
        };
        return list.GroupBy(t => t.TemplateId, StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);
    }
}
