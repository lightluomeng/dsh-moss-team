using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace DshMossTeam.Tests;

internal static class ToolSchemaValidator
{
    private static readonly Lazy<string> ContractsRoot = new(FindContractsRoot);
    private static readonly ConcurrentDictionary<string, JsonElement> SchemaCache = new(StringComparer.Ordinal);
    private static readonly Lazy<JsonElement> Common = new(() => JsonDocument.Parse(File.ReadAllText(Path.Combine(ContractsRoot.Value, "tools", "v1", "common.defs.schema.json"))).RootElement.Clone());

    public static void ValidateResult(string toolName, JsonElement value)
    {
        var schema = SchemaCache.GetOrAdd(toolName, name => JsonDocument.Parse(File.ReadAllText(Path.Combine(ContractsRoot.Value, "tools", "v1", name + ".result.schema.json"))).RootElement.Clone());
        Validate(schema, value, schema, Common.Value, "$");
    }

    public static void ValidateParams(string toolName, JsonElement value)
    {
        var schema = SchemaCache.GetOrAdd(toolName + ".params", name => JsonDocument.Parse(File.ReadAllText(Path.Combine(ContractsRoot.Value, "tools", "v1", name[..^6] + ".params.schema.json"))).RootElement.Clone());
        Validate(schema, value, schema, Common.Value, "$");
    }

    private static string FindContractsRoot()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null)
        {
            var catalog = Path.Combine(directory.FullName, "contracts", "tools", "v1", "catalog.json");
            if (File.Exists(catalog)) return Path.Combine(directory.FullName, "contracts");
            directory = directory.Parent;
        }
        throw new DirectoryNotFoundException("contracts/tools/v1 not found above test output directory");
    }

    private static void Validate(JsonElement schema, JsonElement value, JsonElement root, JsonElement common, string path)
    {
        if (schema.ValueKind != JsonValueKind.Object) return;
        if (schema.TryGetProperty("$ref", out var reference) && reference.ValueKind == JsonValueKind.String)
        {
            var refText = reference.GetString()!;
            if (refText.StartsWith("#/", StringComparison.Ordinal)) Validate(ResolvePointer(root, refText[2..]), value, root, common, path);
            else if (refText.StartsWith("common.defs.schema.json#/", StringComparison.Ordinal)) Validate(ResolvePointer(common, refText["common.defs.schema.json#/".Length..]), value, root, common, path);
            else throw new InvalidOperationException($"{path}: unsupported $ref {refText}");
            return;
        }
        if (schema.TryGetProperty("type", out var typeNode))
        {
            var allowed = typeNode.ValueKind == JsonValueKind.Array ? typeNode.EnumerateArray().Select(t => t.GetString()!).ToList() : new List<string> { typeNode.GetString()! };
            var actual = KindOf(value);
            if (!(allowed.Contains(actual, StringComparer.Ordinal) || actual == "integer" && allowed.Contains("number", StringComparer.Ordinal)))
                throw new InvalidOperationException($"{path}: expected {string.Join("|", allowed)}, got {actual}: {value.GetRawText()}");
        }
        if (schema.TryGetProperty("const", out var constant) && !JsonEquals(constant, value)) throw new InvalidOperationException($"{path}: const mismatch, got {value.GetRawText()}");
        if (schema.TryGetProperty("enum", out var enumNode) && enumNode.ValueKind == JsonValueKind.Array && !enumNode.EnumerateArray().Any(e => JsonEquals(e, value)))
            throw new InvalidOperationException($"{path}: not in enum, got {value.GetRawText()}");
        if (value.ValueKind == JsonValueKind.String)
        {
            var text = value.GetString()!;
            var length = text.EnumerateRunes().Count();
            if (schema.TryGetProperty("minLength", out var minLength) && length < minLength.GetInt32()) throw new InvalidOperationException($"{path}: minLength {minLength.GetInt32()} got {length}");
            if (schema.TryGetProperty("maxLength", out var maxLength) && length > maxLength.GetInt32()) throw new InvalidOperationException($"{path}: maxLength {maxLength.GetInt32()} got {length}: {text}");
            if (schema.TryGetProperty("pattern", out var pattern) && !Regex.IsMatch(text, pattern.GetString()!)) throw new InvalidOperationException($"{path}: pattern {pattern.GetString()} got {text}");
            if (schema.TryGetProperty("format", out var format) && format.GetString() == "date-time" && (DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out _) == false || !text.StartsWith("20", StringComparison.Ordinal)))
                throw new InvalidOperationException($"{path}: invalid date-time {text}");
        }
        if (value.ValueKind == JsonValueKind.Number)
        {
            var number = value.GetDouble();
            if (schema.TryGetProperty("minimum", out var minimum) && number < minimum.GetDouble()) throw new InvalidOperationException($"{path}: minimum {minimum.GetDouble()} got {number}");
            if (schema.TryGetProperty("maximum", out var maximum) && number > maximum.GetDouble()) throw new InvalidOperationException($"{path}: maximum {maximum.GetDouble()} got {number}");
        }
        if (value.ValueKind == JsonValueKind.Array)
        {
            var length = value.GetArrayLength();
            if (schema.TryGetProperty("minItems", out var minItems) && length < minItems.GetInt32()) throw new InvalidOperationException($"{path}: minItems {minItems.GetInt32()} got {length}");
            if (schema.TryGetProperty("maxItems", out var maxItems) && length > maxItems.GetInt32()) throw new InvalidOperationException($"{path}: maxItems {maxItems.GetInt32()} got {length}");
            if (schema.TryGetProperty("uniqueItems", out var unique) && unique.ValueKind == JsonValueKind.True)
            {
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var item in value.EnumerateArray()) if (!seen.Add(item.GetRawText())) throw new InvalidOperationException($"{path}: duplicate item");
            }
            if (schema.TryGetProperty("items", out var items))
            {
                var index = 0;
                foreach (var item in value.EnumerateArray()) Validate(items, item, root, common, $"{path}[{index++}]");
            }
        }
        if (value.ValueKind == JsonValueKind.Object)
        {
            if (schema.TryGetProperty("required", out var required) && required.ValueKind == JsonValueKind.Array)
            {
                foreach (var nameNode in required.EnumerateArray())
                {
                    var name = nameNode.GetString()!;
                    if (!value.TryGetProperty(name, out _)) throw new InvalidOperationException($"{path}: missing required {name}: {value.GetRawText()}");
                }
            }
            var properties = schema.TryGetProperty("properties", out var props) ? props : default;
            var patterns = schema.TryGetProperty("patternProperties", out var pats) ? pats : default;
            foreach (var property in value.EnumerateObject())
            {
                var matched = false;
                if (properties.ValueKind == JsonValueKind.Object && properties.TryGetProperty(property.Name, out var propertySchema))
                {
                    matched = true;
                    Validate(propertySchema, property.Value, root, common, $"{path}.{property.Name}");
                }
                if (patterns.ValueKind == JsonValueKind.Object)
                {
                    foreach (var pat in patterns.EnumerateObject())
                    {
                        if (!Regex.IsMatch(property.Name, pat.Name)) continue;
                        matched = true;
                        Validate(pat.Value, property.Value, root, common, $"{path}.{property.Name}");
                    }
                }
                if (!matched && schema.TryGetProperty("additionalProperties", out var additional) && additional.ValueKind == JsonValueKind.False)
                    throw new InvalidOperationException($"{path}: additional property {property.Name}: {value.GetRawText()}");
            }
        }
        if (schema.TryGetProperty("allOf", out var allOf) && allOf.ValueKind == JsonValueKind.Array)
            foreach (var sub in allOf.EnumerateArray()) Validate(sub, value, root, common, path);
        if (schema.TryGetProperty("oneOf", out var oneOf) && oneOf.ValueKind == JsonValueKind.Array)
        {
            var matched = oneOf.EnumerateArray().Count(s => Matches(s, value, root, common, path));
            if (matched != 1) throw new InvalidOperationException($"{path}: oneOf matched {matched}: {value.GetRawText()}");
        }
        if (schema.TryGetProperty("anyOf", out var anyOf) && anyOf.ValueKind == JsonValueKind.Array)
        {
            var errors = new List<string>();
            var matched = false;
            foreach (var sub in anyOf.EnumerateArray())
            {
                try { Validate(sub, value, root, common, path); matched = true; break; }
                catch (Exception ex) { errors.Add(ex.Message); }
            }
            if (!matched) throw new InvalidOperationException($"{path}: anyOf matched 0: {value.GetRawText()} :: {string.Join(" | ", errors.Take(3))}");
        }
        if (schema.TryGetProperty("if", out var ifSchema))
        {
            var condition = Matches(ifSchema, value, root, common, path);
            if (condition && schema.TryGetProperty("then", out var thenSchema)) Validate(thenSchema, value, root, common, path);
            else if (!condition && schema.TryGetProperty("else", out var elseSchema)) Validate(elseSchema, value, root, common, path);
        }
        if (schema.TryGetProperty("not", out var notSchema) && Matches(notSchema, value, root, common, path)) throw new InvalidOperationException($"{path}: matched forbidden not schema");
    }

    private static bool Matches(JsonElement schema, JsonElement value, JsonElement root, JsonElement common, string path)
    {
        try { Validate(schema, value, root, common, path); return true; }
        catch { return false; }
    }

    private static string KindOf(JsonElement value) => value.ValueKind switch
    {
        JsonValueKind.Null => "null",
        JsonValueKind.True or JsonValueKind.False => "boolean",
        JsonValueKind.String => "string",
        JsonValueKind.Array => "array",
        JsonValueKind.Object => "object",
        JsonValueKind.Number => value.TryGetInt64(out _) ? "integer" : "number",
        _ => "unknown",
    };

    private static bool JsonEquals(JsonElement left, JsonElement right)
    {
        if (left.ValueKind != right.ValueKind) return false;
        return left.ValueKind switch
        {
            JsonValueKind.String => left.GetString() == right.GetString(),
            JsonValueKind.Number => left.GetDouble() == right.GetDouble(),
            JsonValueKind.True or JsonValueKind.False => left.GetBoolean() == right.GetBoolean(),
            JsonValueKind.Null => true,
            _ => left.GetRawText() == right.GetRawText(),
        };
    }

    private static JsonElement ResolvePointer(JsonElement root, string pointer)
    {
        var current = root;
        foreach (var part in pointer.Split('/'))
        {
            var key = part.Replace("~1", "/").Replace("~0", "~");
            current = current.GetProperty(key);
        }
        return current;
    }
}
