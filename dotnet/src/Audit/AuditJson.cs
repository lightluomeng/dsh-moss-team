using System.Security.Cryptography;
using System.Buffers;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace DshMossTeam.Audit;

public static class AuditJson
{
    public static readonly JsonSerializerOptions InternalOptions = CreateInternalOptions();

    public static readonly JsonSerializerOptions Options = CreateWireOptions();

    private static JsonSerializerOptions CreateInternalOptions()
    {
        return new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            PropertyNameCaseInsensitive = true,
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
            WriteIndented = false,
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
            Converters = { new FactBaseInternalConverter() }
        };
    }

    private static JsonSerializerOptions CreateWireOptions()
    {
        var options = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            PropertyNameCaseInsensitive = true,
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
            WriteIndented = false,
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        };
        options.Converters.Add(new WireFactBaseConverter());
        options.Converters.Add(new WireFactConverter<SessionFact>());
        options.Converters.Add(new WireFactConverter<TurnFact>());
        options.Converters.Add(new WireFactConverter<ToolCallFact>());
        options.Converters.Add(new WireFactConverter<DecisionRecord>());
        options.Converters.Add(new WireFactConverter<BoardFact>());
        options.Converters.Add(new WireFactConverter<TeamRosterFact>());
        options.Converters.Add(new WireFactConverter<PatrolFact>());
        options.Converters.Add(new WireFactConverter<DiscussionFact>());
        options.Converters.Add(new WireFactConverter<AuthorityContextFact>());
        options.Converters.Add(new WireFactConverter<DomainFact>());
        options.Converters.Add(new WireAuditFindingConverter());
        options.Converters.Add(new WireDomainFactDraftConverter());
        return options;
    }

    public static string Serialize<T>(T value)
    {
        if (value is AuditLedgerState) return JsonSerializer.Serialize(value, InternalOptions);
        return JsonSerializer.Serialize(value, Options);
    }

    public static string SerializeInternal<T>(T value) => JsonSerializer.Serialize(value, InternalOptions);

    public static T? Deserialize<T>(string json) => JsonSerializer.Deserialize<T>(json, InternalOptions);

    public static T? DeserializeWire<T>(string json) => JsonSerializer.Deserialize<T>(json, InternalOptions);

    public static JsonElement ToElement<T>(T value) => JsonSerializer.SerializeToElement(value, Options);

    public static string Sha256Hex(string text)
    {
        Span<byte> hash = stackalloc byte[32];
        var maxBytes = Encoding.UTF8.GetMaxByteCount(text.Length);
        byte[]? rented = null;
        var buffer = maxBytes <= 2048 ? stackalloc byte[2048] : (rented = ArrayPool<byte>.Shared.Rent(maxBytes));
        try
        {
            var length = Encoding.UTF8.GetBytes(text, buffer);
            SHA256.HashData(buffer[..length], hash);
            return Convert.ToHexStringLower(hash);
        }
        finally
        {
            if (rented is not null) ArrayPool<byte>.Shared.Return(rented);
        }
    }

    public static string CanonicalizeElement(JsonElement element)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream, new JsonWriterOptions { Indented = false, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping }))
        {
            WriteCanonical(writer, element);
        }
        return Encoding.UTF8.GetString(stream.ToArray());
    }

    public static string Canonicalize(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return CanonicalizeElement(doc.RootElement);
    }

    private static void WriteCanonical(Utf8JsonWriter writer, JsonElement value)
    {
        switch (value.ValueKind)
        {
            case JsonValueKind.Object:
                writer.WriteStartObject();
                foreach (var property in value.EnumerateObject().OrderBy(p => p.Name, StringComparer.Ordinal))
                {
                    writer.WritePropertyName(property.Name);
                    WriteCanonical(writer, property.Value);
                }
                writer.WriteEndObject();
                break;
            case JsonValueKind.Array:
                writer.WriteStartArray();
                foreach (var item in value.EnumerateArray()) WriteCanonical(writer, item);
                writer.WriteEndArray();
                break;
            case JsonValueKind.String:
                writer.WriteStringValue(value.GetString());
                break;
            case JsonValueKind.Number:
                if (value.TryGetInt64(out var integer)) writer.WriteNumberValue(integer);
                else writer.WriteNumberValue(value.GetDecimal());
                break;
            case JsonValueKind.True:
                writer.WriteBooleanValue(true);
                break;
            case JsonValueKind.False:
                writer.WriteBooleanValue(false);
                break;
            default:
                writer.WriteNullValue();
                break;
        }
    }
}

public static class AuditWire
{
    public static JsonNode? ToWireNode(FactBase value)
    {
        var internalNode = JsonSerializer.SerializeToNode(value, value.GetType(), AuditJson.InternalOptions);
        var filtered = FilterNode(internalNode, value.Type);
        if (filtered is JsonObject obj)
        {
            if (value is TurnFact && obj.TryGetPropertyValue("status", out var statusNode) && statusNode is JsonValue statusValue && statusValue.TryGetValue<string>(out var status))
            {
                obj["status"] = status switch { "open" => "started", "closed" => "completed", _ => status };
            }
            if (value is DecisionRecord)
            {
                if (obj.TryGetPropertyValue("outcome", out var outcomeNode) && outcomeNode is JsonValue outcomeValue && outcomeValue.TryGetValue<string>(out var outcome))
                {
                    obj["outcome"] = NormalizeDecisionOutcome(outcome);
                }
                if (obj.TryGetPropertyValue("policyOutcome", out var policyNode) && policyNode is JsonValue policyValue && policyValue.TryGetValue<string>(out var policy))
                {
                    obj["policyOutcome"] = NormalizePolicyOutcome(policy);
                }
            }
        }
        return filtered;
    }

    private static string NormalizeDecisionOutcome(string outcome) => outcome switch
    {
        "continue" or "deny" or "error" or "warn" or "prompt" => outcome,
        "allow" or "not-executed" => "continue",
        _ => "error"
    };

    private static string NormalizePolicyOutcome(string outcome) => outcome switch
    {
        "allow" or "deny" or "error" or "warn" or "not-evaluated" or "fail-closed" => outcome,
        "not_evaluated" => "not-evaluated",
        _ => "error"
    };

    public static JsonNode? ToWireNode(AuditFinding value)
    {
        var internalNode = JsonSerializer.SerializeToNode(value, AuditJson.InternalOptions);
        return FilterNode(internalNode, nameof(AuditFinding));
    }

    public static JsonNode? ToWireNode(DomainFactDraft value)
    {
        var internalNode = JsonSerializer.SerializeToNode(value, AuditJson.InternalOptions);
        if (internalNode is JsonObject draftObject) draftObject["type"] = nameof(DomainFactDraft);
        return FilterNode(internalNode, nameof(DomainFactDraft));
    }

    public static JsonObject FilterNode(JsonNode? node, string schemaType)
    {
        if (node is not JsonObject source || !S0WireSchemaTable.AllowedProperties.TryGetValue(schemaType, out var allowed))
        {
            return new JsonObject();
        }
        var result = new JsonObject();
        foreach (var property in allowed)
        {
            if (source.TryGetPropertyValue(property, out var value) && value is not null)
            {
                result[property] = value.DeepClone();
            }
        }
        if (allowed.Contains("localDiagnosticsRef", StringComparer.Ordinal) && !result.ContainsKey("localDiagnosticsRef"))
        {
            foreach (var internalName in new[] { "localDiagnosticsRef", "diagnosticBlobRef", "localTranscriptRef", "rawOutputRef" })
            {
                if (source.TryGetPropertyValue(internalName, out var value) && value is not null)
                {
                    result["localDiagnosticsRef"] = value.DeepClone();
                    break;
                }
            }
        }
        return result;
    }
}

public sealed class FactBaseInternalConverter : JsonConverter<FactBase>
{
    public override FactBase? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var doc = JsonDocument.ParseValue(ref reader);
        return FactJson.ParseFact(doc.RootElement);
    }

    public override void Write(Utf8JsonWriter writer, FactBase value, JsonSerializerOptions options)
    {
        JsonSerializer.Serialize(writer, value, value.GetType(), options);
    }
}

public sealed class FactBaseJsonConverter : JsonConverter<FactBase>
{
    public override FactBase? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var doc = JsonDocument.ParseValue(ref reader);
        return FactJson.ParseFact(doc.RootElement);
    }

    public override void Write(Utf8JsonWriter writer, FactBase value, JsonSerializerOptions options)
    {
        AuditWire.ToWireNode(value)?.WriteTo(writer, new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
    }
}

public sealed class WireFactBaseConverter : JsonConverter<FactBase>
{
    public override FactBase? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var doc = JsonDocument.ParseValue(ref reader);
        return FactJson.ParseFact(doc.RootElement);
    }

    public override void Write(Utf8JsonWriter writer, FactBase value, JsonSerializerOptions options)
    {
        AuditWire.ToWireNode(value)?.WriteTo(writer, new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
    }
}

public sealed class WireFactConverter<T> : JsonConverter<T> where T : FactBase
{
    public override T? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var doc = JsonDocument.ParseValue(ref reader);
        return (T)FactJson.ParseFact(doc.RootElement);
    }

    public override void Write(Utf8JsonWriter writer, T value, JsonSerializerOptions options)
    {
        AuditWire.ToWireNode(value)?.WriteTo(writer, new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
    }
}

public sealed class WireAuditFindingConverter : JsonConverter<AuditFinding>
{
    public override AuditFinding? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var doc = JsonDocument.ParseValue(ref reader);
        return JsonSerializer.Deserialize<AuditFinding>(doc.RootElement.GetRawText(), AuditJson.InternalOptions);
    }

    public override void Write(Utf8JsonWriter writer, AuditFinding value, JsonSerializerOptions options)
    {
        AuditWire.ToWireNode(value)?.WriteTo(writer, new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
    }
}

public sealed class WireDomainFactDraftConverter : JsonConverter<DomainFactDraft>
{
    public override DomainFactDraft? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var doc = JsonDocument.ParseValue(ref reader);
        return JsonSerializer.Deserialize<DomainFactDraft>(doc.RootElement.GetRawText(), AuditJson.InternalOptions);
    }

    public override void Write(Utf8JsonWriter writer, DomainFactDraft value, JsonSerializerOptions options)
    {
        AuditWire.ToWireNode(value)?.WriteTo(writer, new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
    }
}
