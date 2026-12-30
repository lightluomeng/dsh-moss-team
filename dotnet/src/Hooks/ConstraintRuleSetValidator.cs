using System.Globalization;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace DshMossTeam.Hooks;

public static class ConstraintRuleSetValidator
{
    private static readonly Lazy<JsonDocument> SchemaDocument = new(() =>
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("DshMossTeam.Hooks.ConstraintRuleSet.v1.schema.json") ?? throw new InvalidOperationException("constraint rule set schema resource missing");
        return JsonDocument.Parse(stream);
    });

    public static void Validate(string documentJson, int maxBytes)
    {
        if (string.IsNullOrWhiteSpace(documentJson)) throw Invalid("constraint_rule_set_empty", "rule set document is required");
        var bytes = Encoding.UTF8.GetBytes(documentJson);
        if (bytes.Length > maxBytes) throw new ConstraintSupplyException(413, "constraint_rule_set_too_large", "rule set document exceeds size limit");
        JsonDocument doc;
        try { doc = JsonDocument.Parse(documentJson, new JsonDocumentOptions { AllowTrailingCommas = false }); }
        catch (JsonException) { throw Invalid("constraint_rule_set_invalid_json", "rule set document is not valid JSON"); }
        using (doc)
        {
            var root = doc.RootElement;
            DetectDuplicateKeys(root, "");
            var schemaRoot = SchemaDocument.Value.RootElement;
            var errors = new List<string>();
            ValidateNode(schemaRoot, root, schemaRoot, "", errors);
            if (errors.Count > 0) throw Invalid("constraint_rule_set_schema", "constraint rule set schema validation failed: " + errors[0]);
            var seenRuleIds = new HashSet<string>(StringComparer.Ordinal);
            foreach (var rule in root.GetProperty("rules").EnumerateArray())
            {
                var ruleId = rule.GetProperty("ruleId").GetString()!;
                if (!seenRuleIds.Add(ruleId)) throw Invalid("constraint_rule_set_schema", "duplicate ruleId: " + ruleId);
            }
            var copy = new SortedDictionary<string, object?>(StringComparer.Ordinal);
            foreach (var property in root.EnumerateObject()) if (property.Name != "sourceHash") copy[property.Name] = ToCanonicalValue(property.Value);
            var canonical = CanonicalSerialize(copy);
            var computed = "sha256:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant();
            var actual = root.GetProperty("sourceHash").GetString()!;
            if (!string.Equals(actual, computed, StringComparison.Ordinal)) throw new ConstraintSupplyException(422, "constraint_rule_set_hash_mismatch", "sourceHash does not match canonical rule set content: expected " + computed);
        }
    }

    private static ConstraintSupplyException Invalid(string code, string message) => new(422, code, message);

    private static void DetectDuplicateKeys(JsonElement element, string pointer)
    {
        if (element.ValueKind == JsonValueKind.Object)
        {
            var names = new HashSet<string>(StringComparer.Ordinal);
            foreach (var property in element.EnumerateObject())
            {
                if (!names.Add(property.Name)) throw Invalid("constraint_rule_set_duplicate_key", "duplicate JSON key at " + pointer + "/" + property.Name);
                DetectDuplicateKeys(property.Value, pointer + "/" + property.Name);
            }
        }
        else if (element.ValueKind == JsonValueKind.Array)
        {
            var index = 0;
            foreach (var item in element.EnumerateArray()) DetectDuplicateKeys(item, pointer + "/" + index++);
        }
    }

    private static JsonElement ResolveRef(JsonElement schema, string reference)
    {
        var root = SchemaDocument.Value.RootElement;
        var current = root;
        foreach (var raw in reference[2..].Split('/'))
        {
            var key = raw.Replace("~1", "/").Replace("~0", "~");
            current = current.GetProperty(key);
        }
        return current;
    }

    private static bool DeepEqual(JsonElement left, JsonElement right) => CanonicalSerialize(ToCanonicalValue(left)) == CanonicalSerialize(ToCanonicalValue(right));

    private static bool MatchesType(JsonElement value, string type)
    {
        return type switch
        {
            "object" => value.ValueKind == JsonValueKind.Object,
            "array" => value.ValueKind == JsonValueKind.Array,
            "string" => value.ValueKind == JsonValueKind.String,
            "boolean" => value.ValueKind is JsonValueKind.True or JsonValueKind.False,
            "null" => value.ValueKind == JsonValueKind.Null,
            "number" => value.ValueKind == JsonValueKind.Number,
            "integer" => value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) && double.IsFinite(number) && Math.Truncate(number) == number,
            _ => false,
        };
    }

    private static void ValidateNode(JsonElement schema, JsonElement value, JsonElement root, string pointer, List<string> errors)
    {
        if (errors.Count >= 16) return;
        if (schema.TryGetProperty("$ref", out var reference)) { ValidateNode(ResolveRef(root, reference.GetString()!), value, root, pointer, errors); return; }
        if (schema.TryGetProperty("type", out var typeSchema))
        {
            var allowed = typeSchema.ValueKind == JsonValueKind.Array ? typeSchema.EnumerateArray().Select(item => item.GetString()!).ToList() : new List<string> { typeSchema.GetString()! };
            if (!allowed.Any(type => MatchesType(value, type))) { errors.Add(pointer + ": expected " + string.Join("|", allowed) + " got " + value.ValueKind); return; }
        }
        if (schema.TryGetProperty("const", out var constant) && !DeepEqual(value, constant)) errors.Add(pointer + ": expected constant");
        if (schema.TryGetProperty("enum", out var allowedValues) && !allowedValues.EnumerateArray().Any(item => DeepEqual(value, item))) errors.Add(pointer + ": not in enum");
        if (value.ValueKind == JsonValueKind.String)
        {
            var text = value.GetString()!;
            if (schema.TryGetProperty("minLength", out var minLength) && text.Length < minLength.GetInt32()) errors.Add(pointer + ": shorter than minLength");
            if (schema.TryGetProperty("maxLength", out var maxLength) && text.Length > maxLength.GetInt32()) errors.Add(pointer + ": longer than maxLength");
            if (schema.TryGetProperty("pattern", out var pattern) && !Regex.IsMatch(text, pattern.GetString()!, RegexOptions.CultureInvariant)) errors.Add(pointer + ": pattern mismatch");
        }
        if (value.ValueKind == JsonValueKind.Number)
        {
            var number = value.GetDouble();
            if (schema.TryGetProperty("minimum", out var minimum) && number < minimum.GetDouble()) errors.Add(pointer + ": below minimum");
            if (schema.TryGetProperty("maximum", out var maximum) && number > maximum.GetDouble()) errors.Add(pointer + ": above maximum");
        }
        if (value.ValueKind == JsonValueKind.Array)
        {
            var count = value.GetArrayLength();
            if (schema.TryGetProperty("minItems", out var minItems) && count < minItems.GetInt32()) errors.Add(pointer + ": fewer than minItems");
            if (schema.TryGetProperty("maxItems", out var maxItems) && count > maxItems.GetInt32()) errors.Add(pointer + ": more than maxItems");
            if (schema.TryGetProperty("uniqueItems", out var unique) && unique.GetBoolean())
            {
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var item in value.EnumerateArray()) if (!seen.Add(CanonicalSerialize(ToCanonicalValue(item)))) errors.Add(pointer + ": duplicate array item");
            }
            if (schema.TryGetProperty("items", out var itemSchema))
            {
                var index = 0;
                foreach (var item in value.EnumerateArray()) ValidateNode(itemSchema, item, root, pointer + "/" + index++, errors);
            }
        }
        if (value.ValueKind == JsonValueKind.Object)
        {
            var names = value.EnumerateObject().Select(property => property.Name).ToList();
            if (schema.TryGetProperty("minProperties", out var minProperties) && names.Count < minProperties.GetInt32()) errors.Add(pointer + ": fewer than minProperties");
            if (schema.TryGetProperty("maxProperties", out var maxProperties) && names.Count > maxProperties.GetInt32()) errors.Add(pointer + ": more than maxProperties");
            var required = schema.TryGetProperty("required", out var requiredSchema) ? requiredSchema.EnumerateArray().Select(item => item.GetString()!).ToList() : new List<string>();
            foreach (var name in required) if (!names.Contains(name, StringComparer.Ordinal)) errors.Add(pointer + ": missing required property " + name);
            var properties = schema.TryGetProperty("properties", out var propertiesSchema) ? propertiesSchema : default;
            foreach (var property in value.EnumerateObject())
            {
                if (properties.ValueKind == JsonValueKind.Object && properties.TryGetProperty(property.Name, out var childSchema)) ValidateNode(childSchema, property.Value, root, pointer + "/" + property.Name, errors);
                else if (schema.TryGetProperty("additionalProperties", out var additional) && additional.ValueKind == JsonValueKind.False) errors.Add(pointer + "/" + property.Name + ": additionalProperties not allowed");
            }
        }
        if (schema.TryGetProperty("allOf", out var allOf)) foreach (var branch in allOf.EnumerateArray()) ValidateNode(branch, value, root, pointer, errors);
        if (schema.TryGetProperty("anyOf", out var anyOf))
        {
            var matched = false;
            foreach (var branch in anyOf.EnumerateArray()) { var branchErrors = new List<string>(); ValidateNode(branch, value, root, pointer, branchErrors); if (branchErrors.Count == 0) { matched = true; break; } }
            if (!matched) errors.Add(pointer + ": no anyOf branch matched");
        }
        if (schema.TryGetProperty("oneOf", out var oneOf))
        {
            var matches = 0;
            foreach (var branch in oneOf.EnumerateArray()) { var branchErrors = new List<string>(); ValidateNode(branch, value, root, pointer, branchErrors); if (branchErrors.Count == 0) matches += 1; }
            if (matches != 1) errors.Add(pointer + ": expected exactly one oneOf branch matched");
        }
    }

    private static object? ToCanonicalValue(JsonElement value)
    {
        return value.ValueKind switch
        {
            JsonValueKind.Object => new SortedDictionary<string, object?>(value.EnumerateObject().ToDictionary(property => property.Name, property => ToCanonicalValue(property.Value), StringComparer.Ordinal), StringComparer.Ordinal),
            JsonValueKind.Array => value.EnumerateArray().Select(ToCanonicalValue).ToList(),
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => new JsNumber(value),
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            JsonValueKind.Null => null,
            _ => null,
        };
    }

    private sealed record JsNumber(JsonElement Value);

    private static string CanonicalSerialize(object? value)
    {
        return value switch
        {
            null => "null",
            bool flag => flag ? "true" : "false",
            string text => Quote(text),
            JsNumber number => FormatNumber(number.Value),
            List<object?> list => "[" + string.Join(",", list.Select(CanonicalSerialize)) + "]",
            SortedDictionary<string, object?> map => "{" + string.Join(",", map.Select(pair => Quote(pair.Key) + ":" + CanonicalSerialize(pair.Value))) + "}",
            _ => "null",
        };
    }

    private static string Quote(string text)
    {
        var builder = new StringBuilder("\"");
        foreach (var character in text)
        {
            switch (character)
            {
                case '"': builder.Append("\\\""); break;
                case '\\': builder.Append("\\\\"); break;
                case '\b': builder.Append("\\b"); break;
                case '\f': builder.Append("\\f"); break;
                case '\n': builder.Append("\\n"); break;
                case '\r': builder.Append("\\r"); break;
                case '\t': builder.Append("\\t"); break;
                default:
                    if (character < 0x20) builder.Append("\\u").Append(((int)character).ToString("x4", CultureInfo.InvariantCulture));
                    else builder.Append(character);
                    break;
            }
        }
        return builder.Append('"').ToString();
    }

    private static string FormatNumber(JsonElement value)
    {
        if (value.TryGetInt64(out var integer)) return integer.ToString(CultureInfo.InvariantCulture);
        var number = value.GetDouble();
        if (number == 0) return "0";
        var rendered = number.ToString("R", CultureInfo.InvariantCulture);
        var exponentIndex = rendered.IndexOfAny(new[] { 'E', 'e' });
        if (exponentIndex < 0) return rendered;
        var mantissa = rendered[..exponentIndex];
        var exponent = int.Parse(rendered[(exponentIndex + 1)..], CultureInfo.InvariantCulture);
        var absolute = Math.Abs(number);
        if (absolute >= 1e-6 && absolute < 1e21)
        {
            var negative = mantissa.StartsWith("-", StringComparison.Ordinal);
            if (negative) mantissa = mantissa[1..];
            var digits = mantissa.Replace(".", "", StringComparison.Ordinal);
            var decimalIndex = mantissa.IndexOf('.');
            var shift = (decimalIndex < 0 ? mantissa.Length : decimalIndex) + exponent;
            string expanded;
            if (shift <= 0) expanded = "0." + new string('0', -shift) + digits;
            else if (shift >= digits.Length) expanded = digits + new string('0', shift - digits.Length);
            else expanded = digits[..shift] + "." + digits[shift..];
            expanded = expanded.TrimEnd('0').TrimEnd('.');
            return negative ? "-" + expanded : expanded;
        }
        return mantissa.TrimEnd('0').TrimEnd('.') + "e" + (exponent >= 0 ? "+" : "-") + Math.Abs(exponent).ToString(CultureInfo.InvariantCulture);
    }
}
