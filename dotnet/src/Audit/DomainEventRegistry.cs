using System.Text.Json;

namespace DshMossTeam.Audit;

public sealed record DomainEventDefinition
{
    public string EventType { get; init; } = string.Empty;
    public string SchemaVersion { get; init; } = "1.0.0";
    public string TypeVersion { get; init; } = "1.0.0";
    public IReadOnlyList<string> RequiredFields { get; init; } = Array.Empty<string>();
    public IReadOnlyDictionary<string, string> UnitFields { get; init; } = new Dictionary<string, string>();
}

public static class DomainEventRegistry
{
    private static readonly IReadOnlyDictionary<string, DomainEventDefinition> Registry = Build();
    private static readonly IReadOnlyDictionary<string, JsonElement> ParsedSchemas = ParseSchemas();
    public static IReadOnlyCollection<string> EventTypes => Registry.Keys.OrderBy(x => x, StringComparer.Ordinal).ToArray();
    public static IReadOnlyCollection<string> AllFieldNames { get; } = ParsedSchemas.Values
        .SelectMany(s => s.TryGetProperty("properties", out var props) ? props.EnumerateObject().Select(p => p.Name) : Enumerable.Empty<string>())
        .Distinct(StringComparer.Ordinal)
        .ToArray();

    public static bool TryGet(string eventType, out DomainEventDefinition definition) => Registry.TryGetValue(eventType, out definition!);

    public static IReadOnlyList<string> SchemaAllowedFields(string eventType)
    {
        return ParsedSchemas.TryGetValue(eventType, out var schema) && schema.TryGetProperty("properties", out var props)
            ? props.EnumerateObject().Select(p => p.Name).OrderBy(x => x, StringComparer.Ordinal).ToArray()
            : Array.Empty<string>();
    }

    public static IReadOnlyList<string> SchemaRequiredFields(string eventType)
    {
        return ParsedSchemas.TryGetValue(eventType, out var schema) && schema.TryGetProperty("required", out var required)
            ? required.EnumerateArray().Select(x => x.GetString() ?? string.Empty).ToArray()
            : Array.Empty<string>();
    }

    public static IReadOnlyList<FactValidationError> ValidatePayload(string eventType, JsonElement? payload)
    {
        var errors = new List<FactValidationError>();
        if (!Registry.TryGetValue(eventType, out var definition))
        {
            errors.Add(new("unknown-domain-event-type", "/eventType", $"unknown domain eventType '{eventType}'"));
            return errors;
        }
        if (!payload.HasValue || payload.Value.ValueKind != JsonValueKind.Object)
        {
            errors.Add(new("invalid-domain-payload", "/payload", "payload must be an object"));
            return errors;
        }
        if (!ParsedSchemas.TryGetValue(eventType, out var schema))
        {
            errors.Add(new("invalid-domain-schema", "/eventType", $"no frozen schema for eventType '{eventType}'"));
            return errors;
        }
        ValidateSchema(schema, payload.Value, "/payload", errors, isRoot: true);
        if (eventType == "task.created" && payload.Value.TryGetProperty("weight", out var weightElement))
        {
            if (weightElement.ValueKind != JsonValueKind.Number || !weightElement.TryGetInt32(out var weight) || weight < 1 || weight > 5)
            {
                errors.Add(new("invalid-unit", "/payload/weight", "task.created weight must be an integer in [1,5]"));
            }
        }
        foreach (var property in payload.Value.EnumerateObject())
        {
            if (definition.UnitFields.TryGetValue(property.Name, out var unit) && property.Value.ValueKind == JsonValueKind.Number)
            {
                if (!property.Value.TryGetInt64(out var numeric) || numeric < 0)
                {
                    errors.Add(new("invalid-unit", "/payload/" + property.Name, $"field '{property.Name}' must be a non-negative integer ({unit})"));
                }
            }
        }
        return errors;
    }

    private static void ValidateSchema(JsonElement schema, JsonElement value, string pointer, List<FactValidationError> errors, bool isRoot = false)
    {
        if (schema.TryGetProperty("type", out var typeElement))
        {
            var allowedTypes = typeElement.ValueKind == JsonValueKind.Array
                ? typeElement.EnumerateArray().Select(x => x.GetString() ?? string.Empty).ToArray()
                : new[] { typeElement.GetString() ?? string.Empty };
            var actual = ValueType(value);
            if (!allowedTypes.Contains(actual, StringComparer.Ordinal))
            {
                errors.Add(new("invalid-domain-payload-type", pointer, $"expected type [{string.Join(",", allowedTypes)}], got {actual}"));
                return;
            }
        }
        if (schema.TryGetProperty("const", out var constValue) && !JsonElementEquals(value, constValue))
        {
            errors.Add(new("invalid-domain-payload-value", pointer, $"value must equal {constValue.GetRawText()}"));
        }
        if (schema.TryGetProperty("enum", out var enumValues) && enumValues.ValueKind == JsonValueKind.Array && !enumValues.EnumerateArray().Any(v => JsonElementEquals(value, v)))
        {
            errors.Add(new("invalid-domain-payload-enum", pointer, $"value '{value.GetRawText()}' is not in enum [{string.Join(",", enumValues.EnumerateArray().Select(v => v.GetRawText()))}]"));
        }
        if (value.ValueKind == JsonValueKind.Number)
        {
            if (!value.TryGetDecimal(out var number))
            {
                errors.Add(new("invalid-domain-payload-type", pointer, "number is not representable"));
            }
            else
            {
                if (schema.TryGetProperty("minimum", out var min) && min.TryGetDecimal(out var minimum) && number < minimum)
                {
                    errors.Add(new("invalid-domain-payload-value", pointer, $"value {number} is below minimum {minimum}"));
                }
                if (schema.TryGetProperty("maximum", out var max) && max.TryGetDecimal(out var maximum) && number > maximum)
                {
                    errors.Add(new("invalid-domain-payload-value", pointer, $"value {number} is above maximum {maximum}"));
                }
            }
        }
        if (value.ValueKind == JsonValueKind.String)
        {
            var text = value.GetString() ?? string.Empty;
            if (schema.TryGetProperty("maxLength", out var maxLength) && maxLength.TryGetInt32(out var maxLen) && text.Length > maxLen)
            {
                errors.Add(new("invalid-domain-payload-value", pointer, $"string length {text.Length} exceeds maxLength {maxLen}"));
            }
            if (schema.TryGetProperty("minLength", out var minLength) && minLength.TryGetInt32(out var minLen) && text.Length < minLen)
            {
                errors.Add(new("invalid-domain-payload-value", pointer, $"string length {text.Length} is below minLength {minLen}"));
            }
        }
        if (value.ValueKind == JsonValueKind.Array)
        {
            var count = value.GetArrayLength();
            if (schema.TryGetProperty("minItems", out var minItems) && minItems.TryGetInt32(out var min) && count < min)
            {
                errors.Add(new("invalid-domain-payload-value", pointer, $"array has {count} items, minimum is {min}"));
            }
            if (schema.TryGetProperty("maxItems", out var maxItems) && maxItems.TryGetInt32(out var max) && count > max)
            {
                errors.Add(new("invalid-domain-payload-value", pointer, $"array has {count} items, maximum is {max}"));
            }
            if (schema.TryGetProperty("uniqueItems", out var unique) && unique.ValueKind == JsonValueKind.True)
            {
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var item in value.EnumerateArray())
                {
                    if (!seen.Add(AuditJson.CanonicalizeElement(item))) errors.Add(new("invalid-domain-payload-value", pointer, "array items must be unique"));
                }
            }
            if (schema.TryGetProperty("items", out var itemSchema))
            {
                var index = 0;
                foreach (var item in value.EnumerateArray())
                {
                    ValidateSchema(itemSchema, item, pointer + "/" + index, errors);
                    index++;
                }
            }
        }
        if (value.ValueKind == JsonValueKind.Object)
        {
            var properties = schema.TryGetProperty("properties", out var props) && props.ValueKind == JsonValueKind.Object
                ? props.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.Clone(), StringComparer.Ordinal)
                : new Dictionary<string, JsonElement>(StringComparer.Ordinal);
            if (schema.TryGetProperty("required", out var required) && required.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in required.EnumerateArray())
                {
                    var name = item.GetString() ?? string.Empty;
                    if (!value.TryGetProperty(name, out _))
                    {
                        errors.Add(new("missing-domain-payload-field", pointer + "/" + name, $"required payload field '{name}' is missing"));
                    }
                }
            }
            var additionalAllowed = !schema.TryGetProperty("additionalProperties", out var additional) || additional.ValueKind != JsonValueKind.False;
            foreach (var property in value.EnumerateObject())
            {
                if (properties.TryGetValue(property.Name, out var propertySchema))
                {
                    ValidateSchema(propertySchema, property.Value, pointer + "/" + property.Name, errors);
                }
                else if (!additionalAllowed)
                {
                    errors.Add(new("unknown-domain-payload-field", pointer + "/" + property.Name, $"unknown payload field '{property.Name}' for this eventType"));
                }
            }
        }
    }

    private static string ValueType(JsonElement value) => value.ValueKind switch
    {
        JsonValueKind.String => "string",
        JsonValueKind.Number => value.TryGetInt64(out _) ? "integer" : "number",
        JsonValueKind.True or JsonValueKind.False => "boolean",
        JsonValueKind.Array => "array",
        JsonValueKind.Object => "object",
        JsonValueKind.Null => "null",
        _ => "undefined"
    };

    private static bool JsonElementEquals(JsonElement a, JsonElement b)
    {
        if (a.ValueKind != b.ValueKind) return false;
        return a.ValueKind switch
        {
            JsonValueKind.String => a.GetString() == b.GetString(),
            JsonValueKind.Number => a.TryGetDecimal(out var da) && b.TryGetDecimal(out var db) && da == db,
            JsonValueKind.True or JsonValueKind.False => true,
            JsonValueKind.Null => true,
            _ => AuditJson.CanonicalizeElement(a) == AuditJson.CanonicalizeElement(b)
        };
    }

    private static IReadOnlyDictionary<string, JsonElement> ParseSchemas()
    {
        var result = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var pair in DomainEventSchemaTable.Schemas)
        {
            using var doc = JsonDocument.Parse(pair.Value);
            result[pair.Key] = doc.RootElement.Clone();
        }
        using (var s2 = JsonDocument.Parse(DiscussionUpdatedSchema))
        {
            result["discussion.updated"] = s2.RootElement.Clone();
        }
        return result;
    }

    private const string DiscussionUpdatedSchema = """
    {
      "type": "object",
      "required": ["round", "revision", "totalCount", "pendingCount", "awaitingLeaderCount", "status"],
      "properties": {
        "round": { "type": "integer", "minimum": 1 },
        "revision": { "type": "integer", "minimum": 0 },
        "totalCount": { "type": "integer", "minimum": 0 },
        "pendingCount": { "type": "integer", "minimum": 0 },
        "awaitingLeaderCount": { "type": "integer", "minimum": 0 },
        "status": { "type": "string", "enum": ["active", "closed", "archived"] }
      },
      "additionalProperties": false
    }
    """;

    private static IReadOnlyDictionary<string, DomainEventDefinition> Build()
    {
        var list = new[]
        {
            Def("task.created", new[] { "taskId", "kind", "status", "weight" }),
            Def("task.field.changed", new[] { "taskId", "field", "changedAtMs" }, new Dictionary<string, string> { ["changedAtMs"] = "ms" }),
            Def("task.comment.added", new[] { "taskId", "commentId", "textLength" }, new Dictionary<string, string> { ["textLength"] = "code-points" }),
            Def("task.blocked", new[] { "taskId", "status", "blockedBy", "waitFor" }),
            Def("task.unblocked", new[] { "taskId", "status", "unblockedBy", "reason" }),
            Def("task.submitted", new[] { "taskId", "status", "stage" }),
            Def("task.accepted", new[] { "taskId", "accepted", "reviewed" }),
            Def("task.reopened", new[] { "taskId", "fromStage", "toStage", "status", "reason" }),
            Def("task.removed", new[] { "taskId", "removed" }),
            Def("task.archived", new[] { "rootId", "archivedCount", "reason" }),
            Def("attachment.completed", new[] { "attachmentId", "taskId", "size", "sha256", "mime", "tagIds" }, new Dictionary<string, string> { ["size"] = "bytes" }),
            Def("attachment.tags.changed", new[] { "attachmentId", "tagIds", "version" }),
            Def("discussion.updated", new[] { "round", "revision", "totalCount", "pendingCount", "awaitingLeaderCount", "status" }, new Dictionary<string, string> { ["round"] = "count", ["revision"] = "revision", ["totalCount"] = "count", ["pendingCount"] = "count", ["awaitingLeaderCount"] = "count" })
        };
        return list.ToDictionary(d => d.EventType, StringComparer.Ordinal);
    }

    private static DomainEventDefinition Def(string eventType, string[] required, Dictionary<string, string>? units = null)
        => new() { EventType = eventType, RequiredFields = required, UnitFields = (IReadOnlyDictionary<string, string>?)units ?? new Dictionary<string, string>() };
}
