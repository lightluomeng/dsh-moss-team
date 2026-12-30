using System.Globalization;
using System.Text.Json;

namespace DshMossTeam.Audit;

public enum RuleValueKind
{
    Missing,
    Null,
    Bool,
    Number,
    String,
    Array,
    Object
}

public sealed class RuleValue : IEquatable<RuleValue>
{
    public static readonly RuleValue Missing = new(RuleValueKind.Missing);
    public static readonly RuleValue Null = new(RuleValueKind.Null);
    public static readonly RuleValue True = new(true);
    public static readonly RuleValue False = new(false);

    public RuleValueKind Kind { get; }
    public bool BoolValue { get; }
    public decimal NumberValue { get; }
    public string? StringValue { get; }
    public IReadOnlyList<RuleValue>? ArrayValue { get; }
    public IReadOnlyDictionary<string, RuleValue>? ObjectValue { get; }

    private RuleValue(RuleValueKind kind)
    {
        Kind = kind;
    }

    private RuleValue(bool value)
    {
        Kind = RuleValueKind.Bool;
        BoolValue = value;
    }

    private RuleValue(decimal value)
    {
        Kind = RuleValueKind.Number;
        NumberValue = value;
    }

    private RuleValue(string value)
    {
        Kind = RuleValueKind.String;
        StringValue = value;
    }

    private RuleValue(IReadOnlyList<RuleValue> value)
    {
        Kind = RuleValueKind.Array;
        ArrayValue = value;
    }

    private RuleValue(IReadOnlyDictionary<string, RuleValue> value)
    {
        Kind = RuleValueKind.Object;
        ObjectValue = value;
    }

    public static RuleValue From(bool value) => value ? True : False;
    public static RuleValue From(long value) => new((decimal)value);
    public static RuleValue From(int value) => new((decimal)value);
    public static RuleValue From(double value) => new((decimal)value);
    public static RuleValue From(decimal value) => new(value);
    public static RuleValue From(string? value) => value is null ? Null : new(value);

    public static RuleValue FromObject(object? value)
    {
        if (value is null) return Null;
        if (value is RuleValue rv) return rv;
        if (value is JsonElement element) return FromJson(element);
        if (value is bool b) return From(b);
        if (value is sbyte or byte or short or ushort or int or uint or long or ulong) return From(Convert.ToDecimal(value));
        if (value is float or double or decimal) return From(Convert.ToDecimal(value, CultureInfo.InvariantCulture));
        if (value is string s) return From(s);
        if (value is IEnumerable<string> strings) return FromArray(strings.Select(x => From(x)));
        if (value is System.Collections.IEnumerable enumerable)
        {
            var items = new List<RuleValue>();
            foreach (var item in enumerable) items.Add(FromObject(item));
            return FromArray(items);
        }
        return From(value.ToString());
    }

    public static RuleValue FromArray(IEnumerable<RuleValue> values) => new(values.ToArray());

    public static RuleValue FromObjectMap(IEnumerable<KeyValuePair<string, RuleValue>> values)
    {
        var map = new Dictionary<string, RuleValue>(StringComparer.Ordinal);
        foreach (var pair in values) map[pair.Key] = pair.Value;
        return new RuleValue(map);
    }

    public static RuleValue FromJson(JsonElement value)
    {
        switch (value.ValueKind)
        {
            case JsonValueKind.Null:
            case JsonValueKind.Undefined:
                return Null;
            case JsonValueKind.True:
                return True;
            case JsonValueKind.False:
                return False;
            case JsonValueKind.String:
                return From(value.GetString() ?? string.Empty);
            case JsonValueKind.Number:
                if (value.TryGetInt64(out var integer)) return From(integer);
                if (value.TryGetDecimal(out var number)) return From(number);
                return From(value.GetDouble());
            case JsonValueKind.Array:
                return FromArray(value.EnumerateArray().Select(FromJson));
            case JsonValueKind.Object:
                var map = new Dictionary<string, RuleValue>(StringComparer.Ordinal);
                foreach (var property in value.EnumerateObject()) map[property.Name] = FromJson(property.Value);
                return new RuleValue(map);
            default:
                return Missing;
        }
    }

    public bool IsMissing => Kind == RuleValueKind.Missing;
    public bool IsNull => Kind == RuleValueKind.Null;
    public bool IsNumber => Kind == RuleValueKind.Number;

    public bool TryGetNumber(out decimal value)
    {
        if (Kind == RuleValueKind.Number)
        {
            value = NumberValue;
            return true;
        }
        value = 0;
        return false;
    }

    public object? ToObject()
    {
        return Kind switch
        {
            RuleValueKind.Missing => null,
            RuleValueKind.Null => null,
            RuleValueKind.Bool => BoolValue,
            RuleValueKind.Number => decimal.Truncate(NumberValue) == NumberValue && NumberValue >= long.MinValue && NumberValue <= long.MaxValue ? (object)(long)NumberValue : (object)NumberValue,
            RuleValueKind.String => StringValue,
            RuleValueKind.Array => ArrayValue!.Select(v => v.ToObject()).ToArray(),
            RuleValueKind.Object => ObjectValue!.ToDictionary(p => p.Key, p => p.Value.ToObject()),
            _ => null
        };
    }

    public string ToCanonicalString()
    {
        return Kind switch
        {
            RuleValueKind.Missing => "<missing>",
            RuleValueKind.Null => "null",
            RuleValueKind.Bool => BoolValue ? "true" : "false",
            RuleValueKind.Number => NumberValue.ToString("G29", CultureInfo.InvariantCulture),
            RuleValueKind.String => JsonSerializer.Serialize(StringValue, AuditJson.Options),
            RuleValueKind.Array => "[" + string.Join(",", ArrayValue!.Select(v => v.ToCanonicalString())) + "]",
            RuleValueKind.Object => "{" + string.Join(",", ObjectValue!.OrderBy(p => p.Key, StringComparer.Ordinal).Select(p => JsonSerializer.Serialize(p.Key) + ":" + p.Value.ToCanonicalString())) + "}",
            _ => "null"
        };
    }

    public bool Equals(RuleValue? other)
    {
        if (other is null) return false;
        if (Kind != other.Kind) return false;
        return Kind switch
        {
            RuleValueKind.Missing or RuleValueKind.Null => true,
            RuleValueKind.Bool => BoolValue == other.BoolValue,
            RuleValueKind.Number => NumberValue == other.NumberValue,
            RuleValueKind.String => string.Equals(StringValue, other.StringValue, StringComparison.Ordinal),
            RuleValueKind.Array => ArrayValue!.SequenceEqual(other.ArrayValue!),
            RuleValueKind.Object => ObjectValue!.Count == other.ObjectValue!.Count && ObjectValue.All(p => other.ObjectValue.TryGetValue(p.Key, out var v) && p.Value.Equals(v)),
            _ => false
        };
    }

    public override bool Equals(object? obj) => obj is RuleValue other && Equals(other);
    public override int GetHashCode() => ToCanonicalString().GetHashCode(StringComparison.Ordinal);
    public override string ToString() => ToCanonicalString();
}
