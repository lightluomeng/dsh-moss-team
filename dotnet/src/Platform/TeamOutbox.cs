using System.Globalization;
using System.Text;
using System.Text.Json;

namespace DshMossTeam.Platform;

public static class TeamOutboxLimits
{
    public const int DefaultMaxEvents = 256;
    public const int DefaultMaxBytes = 1_048_576;
    public const int HardMaxEvents = 256;
    public const int HardMaxBytes = 1_048_576;
    public const int MaxPayloadBytes = 1024;
    public const int MaxEnvelopeBytes = 4096;
    public const int MaxRecentAckedBatches = 64;
    public const int DefaultRetryAfterMs = 1000;
}

public static class TeamOutboxTestHooks
{
    public sealed class Limits
    {
        public int? MaxEvents { get; set; }
        public int? MaxBytes { get; set; }
    }

    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, Limits> BySource = new(StringComparer.Ordinal);
    public static Limits? For(string sourceGrainKey) => BySource.TryGetValue(sourceGrainKey, out var limits) ? limits : null;
    public static Limits Limit(string sourceGrainKey) => BySource.GetOrAdd(sourceGrainKey, _ => new Limits());
    public static void Reset() => BySource.Clear();
}

public sealed class TeamOutboxDraft
{
    public string EventType { get; set; } = "";
    public string PayloadJson { get; set; } = "";
}

public sealed class TeamOutboxAppendPlan
{
    public List<OutboxEnvelope> Events { get; set; } = new();
    public ulong NextLocalSeq { get; set; }
    public int NewBytes { get; set; }
    public ulong NewGeneration { get; set; }
}

public static class TeamOutbox
{
    private static readonly HashSet<string> RegisteredTypes = new(StringComparer.Ordinal)
    {
        "team.created", "team.renamed", "team.feature.changed", "team.archived", "team.board.initialized", "team.leader.changed",
        "member.added", "member.renamed", "member.role.changed", "member.session.bound", "member.session.unbound", "member.archived",
    };

    public static readonly string[] MemberRoles = ["leader", "member", "reviewer", "analyst"];
    public static readonly string[] TeamSourceStream = ["team"];

    public static string Iso(long ms) => DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    public static string Truncate(string? value, int max)
    {
        if (string.IsNullOrEmpty(value)) return "";
        if (value.Length <= max) return value;
        var runes = value.EnumerateRunes();
        var sb = new StringBuilder();
        var count = 0;
        foreach (var rune in runes)
        {
            if (count++ >= max) break;
            sb.Append(rune.ToString());
        }
        return sb.ToString();
    }

    private static string? Preview(string? value, int max = 120)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var text = Truncate(value.Trim(), max);
        return text.Length == 0 ? null : text;
    }

    public static void Normalize(TeamState state)
    {
        state.Outbox ??= new List<OutboxEnvelope>();
        state.RecentAckedBatches ??= new List<AckedOutboxBatch>();
        if (state.OutboxMaxEvents <= 0) state.OutboxMaxEvents = TeamOutboxLimits.DefaultMaxEvents;
        if (state.OutboxMaxBytes <= 0) state.OutboxMaxBytes = TeamOutboxLimits.DefaultMaxBytes;
        state.OutboxMaxEvents = Math.Min(state.OutboxMaxEvents, TeamOutboxLimits.HardMaxEvents);
        state.OutboxMaxBytes = Math.Min(state.OutboxMaxBytes, TeamOutboxLimits.HardMaxBytes);
        if (state.NextLocalSeq < 1) state.NextLocalSeq = state.Outbox.Count == 0 ? 1 : state.Outbox.Max(e => e.LocalSeq) + 1;
        if (state.Outbox.Count == 0) state.OutboxBytes = 0;
    }

    public static void Normalize(MemberState state)
    {
        state.Outbox ??= new List<OutboxEnvelope>();
        state.RecentAckedBatches ??= new List<AckedOutboxBatch>();
        if (state.OutboxMaxEvents <= 0) state.OutboxMaxEvents = TeamOutboxLimits.DefaultMaxEvents;
        if (state.OutboxMaxBytes <= 0) state.OutboxMaxBytes = TeamOutboxLimits.DefaultMaxBytes;
        state.OutboxMaxEvents = Math.Min(state.OutboxMaxEvents, TeamOutboxLimits.HardMaxEvents);
        state.OutboxMaxBytes = Math.Min(state.OutboxMaxBytes, TeamOutboxLimits.HardMaxBytes);
        if (state.NextLocalSeq < 1) state.NextLocalSeq = state.Outbox.Count == 0 ? 1 : state.Outbox.Max(e => e.LocalSeq) + 1;
        if (state.Outbox.Count == 0) state.OutboxBytes = 0;
    }

    private static void ValidateExisting(IReadOnlyList<OutboxEnvelope> entries, int outboxBytes)
    {
        try { OutboxEngine.ValidateOutboxList(entries, outboxBytes); }
        catch (OutboxContractException) { throw; }
        catch (Exception ex) { throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "team/member outbox corrupt: " + ex.Message, inner: ex); }
    }

    public static TeamOutboxAppendPlan PlanAppend(IReadOnlyList<OutboxEnvelope> current, int currentBytes, ulong nextLocalSeq, ulong currentGeneration, int maxEvents, int maxBytes, string sourceGrainKey, string streamId, IReadOnlyList<TeamOutboxDraft> drafts, long occurredAtMs, TeamOutboxTestHooks.Limits? limits = null)
    {
        var effectiveEvents = limits?.MaxEvents ?? maxEvents;
        var effectiveBytes = limits?.MaxBytes ?? maxBytes;
        if (effectiveEvents <= 0 || effectiveEvents > TeamOutboxLimits.HardMaxEvents || effectiveBytes <= 0 || effectiveBytes > TeamOutboxLimits.HardMaxBytes)
            throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "invalid team/member outbox limits");
        ValidateExisting(current, currentBytes);
        if (nextLocalSeq < 1) nextLocalSeq = 1;
        if (drafts.Count == 0)
            return new TeamOutboxAppendPlan { Events = new List<OutboxEnvelope>(), NextLocalSeq = nextLocalSeq, NewBytes = currentBytes, NewGeneration = currentGeneration };
        var events = new List<OutboxEnvelope>(drafts.Count);
        var addedBytes = 0;
        for (var i = 0; i < drafts.Count; i++)
        {
            var draft = drafts[i];
            var payload = ValidatePayload(draft.EventType, draft.PayloadJson);
            var envelope = new OutboxEnvelope
            {
                SourceGrainKey = sourceGrainKey,
                StreamId = streamId,
                LocalSeq = nextLocalSeq + (ulong)i,
                EventId = "evt-" + Guid.NewGuid().ToString("N"),
                EventType = draft.EventType,
                TypeVersion = 1,
                OccurredAtMs = occurredAtMs,
                ActorSessionId = "system",
                ActorKind = "system",
                ActorMemberId = null,
                CommandId = null,
                PayloadJson = payload,
                PayloadHash = OutboxCanonicalizer.PayloadHash(payload),
            };
            var bytes = OutboxCanonicalizer.EnvelopeBytes(envelope);
            if (bytes > TeamOutboxLimits.MaxEnvelopeBytes)
                throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, $"team/member envelope bytes {bytes} exceeds {TeamOutboxLimits.MaxEnvelopeBytes}");
            addedBytes += bytes;
            events.Add(envelope);
        }
        var newCount = (long)current.Count + events.Count;
        var newBytes = (long)currentBytes + addedBytes;
        if (newCount > effectiveEvents || newBytes > effectiveBytes)
        {
            var details = $"retryable=true;retryAfterMs={TeamOutboxLimits.DefaultRetryAfterMs};limitEvents={effectiveEvents};limitBytes={effectiveBytes};currentEvents={current.Count};currentBytes={currentBytes};neededEvents={events.Count};neededBytes={addedBytes}";
            throw new OutboxContractException(OutboxErrorCodes.Backpressure, "team/member outbox backpressure; " + details, retryable: true, details: details, retryAfterMs: TeamOutboxLimits.DefaultRetryAfterMs);
        }
        return new TeamOutboxAppendPlan { Events = events, NextLocalSeq = nextLocalSeq + (ulong)events.Count, NewBytes = (int)newBytes, NewGeneration = currentGeneration + 1 };
    }

    public static TeamOutboxDraft TeamCreated(string name, string status = "active", IEnumerable<string>? features = null) => Draft("team.created", new Dictionary<string, object?>
    {
        ["name"] = Truncate(name, 200),
        ["featuresDelta"] = (features ?? Array.Empty<string>()).Select(x => Truncate(x, 64)).Distinct(StringComparer.Ordinal).Take(50).ToList(),
        ["status"] = status,
    });

    public static TeamOutboxDraft TeamRenamed(string name, string? previousName) => Draft("team.renamed", new Dictionary<string, object?>
    {
        ["name"] = Truncate(name, 200),
        ["previousName"] = string.IsNullOrEmpty(previousName) ? null : Truncate(previousName, 200),
    });

    public static TeamOutboxDraft TeamLeaderChanged(string? sessionId, long epoch, long? previousEpoch, string? reason) => Draft("team.leader.changed", new Dictionary<string, object?>
    {
        ["sessionId"] = string.IsNullOrEmpty(sessionId) ? null : Truncate(sessionId, 128),
        ["epoch"] = epoch,
        ["previousEpoch"] = previousEpoch,
        ["reasonPreview"] = Preview(reason),
    });

    public static TeamOutboxDraft MemberAdded(string memberId, string name, string role, string status, string? sessionId = null) => Draft("member.added", new Dictionary<string, object?>
    {
        ["memberId"] = Truncate(memberId, 128),
        ["name"] = Truncate(name, 100),
        ["role"] = role,
        ["status"] = status,
        ["sessionId"] = string.IsNullOrEmpty(sessionId) ? null : Truncate(sessionId, 128),
    });

    public static TeamOutboxDraft MemberRenamed(string memberId, string name, string? previousName) => Draft("member.renamed", new Dictionary<string, object?>
    {
        ["memberId"] = Truncate(memberId, 128),
        ["name"] = Truncate(name, 100),
        ["previousName"] = string.IsNullOrEmpty(previousName) ? null : Truncate(previousName, 100),
    });

    public static TeamOutboxDraft MemberRoleChanged(string memberId, string role, string? previousRole) => Draft("member.role.changed", new Dictionary<string, object?>
    {
        ["memberId"] = Truncate(memberId, 128),
        ["role"] = role,
        ["previousRole"] = previousRole,
    });

    public static TeamOutboxDraft MemberSessionBound(string memberId, string sessionId, string? reason = null) => Draft("member.session.bound", new Dictionary<string, object?>
    {
        ["memberId"] = Truncate(memberId, 128),
        ["sessionId"] = Truncate(sessionId, 128),
        ["reasonPreview"] = Preview(reason),
    });

    public static TeamOutboxDraft MemberSessionUnbound(string memberId, string sessionId, string? reason = null) => Draft("member.session.unbound", new Dictionary<string, object?>
    {
        ["memberId"] = Truncate(memberId, 128),
        ["sessionId"] = Truncate(sessionId, 128),
        ["reasonPreview"] = Preview(reason),
    });

    public static TeamOutboxDraft MemberArchived(string memberId, long archivedAtMs, string? reason = null) => Draft("member.archived", new Dictionary<string, object?>
    {
        ["memberId"] = Truncate(memberId, 128),
        ["status"] = "archived",
        ["archivedAt"] = Iso(archivedAtMs),
        ["reasonPreview"] = Preview(reason),
    });

    public static TeamOutboxDraft TeamArchived(long archivedAtMs, string? reason = null) => Draft("team.archived", new Dictionary<string, object?>
    {
        ["status"] = "archived",
        ["archivedAt"] = Iso(archivedAtMs),
        ["reasonPreview"] = Preview(reason),
    });

    public static TeamOutboxDraft TeamFeatureChanged(IEnumerable<string> featuresDelta, long configRevision) => Draft("team.feature.changed", new Dictionary<string, object?>
    {
        ["featuresDelta"] = featuresDelta.Select(x => Truncate(x, 64)).Distinct(StringComparer.Ordinal).Take(50).ToList(),
        ["configRevision"] = configRevision,
    });

    public static TeamOutboxDraft TeamBoardInitialized(string? rootTaskId, string? leaderSessionId, long leaderEpoch, long configRevision) => Draft("team.board.initialized", new Dictionary<string, object?>
    {
        ["rootTaskId"] = string.IsNullOrEmpty(rootTaskId) ? null : Truncate(rootTaskId, 128),
        ["leaderSessionId"] = string.IsNullOrEmpty(leaderSessionId) ? null : Truncate(leaderSessionId, 128),
        ["leaderEpoch"] = leaderEpoch,
        ["configRevision"] = configRevision,
    });

    private static TeamOutboxDraft Draft(string eventType, Dictionary<string, object?> payload) => new()
    {
        EventType = eventType,
        PayloadJson = OutboxCanonicalizer.CanonicalizeObject(payload),
    };

    private static OutboxContractException Invalid(string message) => new(OutboxErrorCodes.PayloadNotCanonical, message);

    private static void RequireClosed(JsonElement obj, string[] allowed, string[] required)
    {
        var allowedSet = new HashSet<string>(allowed, StringComparer.Ordinal);
        foreach (var property in obj.EnumerateObject())
            if (!allowedSet.Contains(property.Name)) throw Invalid($"unexpected property '{property.Name}'");
        foreach (var name in required)
            if (!obj.TryGetProperty(name, out _)) throw Invalid($"missing required property '{name}'");
    }

    private static void RequireString(JsonElement obj, string name, int min, int max, bool nullable, bool optional = false)
    {
        if (!obj.TryGetProperty(name, out var value))
        {
            if (optional) return;
            throw Invalid($"missing property '{name}'");
        }
        if (value.ValueKind == JsonValueKind.Null)
        {
            if (nullable) return;
            throw Invalid($"property '{name}' cannot be null");
        }
        if (value.ValueKind != JsonValueKind.String) throw Invalid($"property '{name}' must be a string");
        var text = value.GetString() ?? "";
        var count = text.EnumerateRunes().Count();
        if (count < min || count > max) throw Invalid($"property '{name}' length out of range");
    }

    private static void RequireInteger(JsonElement obj, string name, long min, bool nullable)
    {
        if (!obj.TryGetProperty(name, out var value))
        {
            throw Invalid($"missing property '{name}'");
        }
        if (value.ValueKind == JsonValueKind.Null)
        {
            if (nullable) return;
            throw Invalid($"property '{name}' cannot be null");
        }
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var number) || number < min) throw Invalid($"property '{name}' must be an integer >= {min}");
    }

    private static void RequireEnum(JsonElement obj, string name, string[] values, bool nullable)
    {
        if (!obj.TryGetProperty(name, out var value))
        {
            throw Invalid($"missing property '{name}'");
        }
        if (value.ValueKind == JsonValueKind.Null)
        {
            if (nullable) return;
            throw Invalid($"property '{name}' cannot be null");
        }
        if (value.ValueKind != JsonValueKind.String || !values.Contains(value.GetString() ?? "", StringComparer.Ordinal)) throw Invalid($"property '{name}' has unsupported value");
    }

    private static void RequireFeatures(JsonElement obj)
    {
        if (!obj.TryGetProperty("featuresDelta", out var value) || value.ValueKind != JsonValueKind.Array) throw Invalid("featuresDelta must be an array");
        var count = 0;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in value.EnumerateArray())
        {
            count++;
            if (count > 50) throw Invalid("featuresDelta exceeds 50 items");
            if (item.ValueKind != JsonValueKind.String) throw Invalid("featuresDelta items must be strings");
            var text = item.GetString() ?? "";
            var length = text.EnumerateRunes().Count();
            if (length < 1 || length > 64 || !seen.Add(text)) throw Invalid("featuresDelta item invalid or duplicated");
        }
    }

    private static void RequireDateTime(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String || !DateTimeOffset.TryParse(value.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out _)) throw Invalid($"property '{name}' must be date-time");
    }

    public static string ValidatePayload(string eventType, string payloadJson)
    {
        if (!RegisteredTypes.Contains(eventType)) throw new OutboxContractException(OutboxErrorCodes.EventTypeUnregistered, $"event type '{eventType}' is not registered");
        if (string.IsNullOrEmpty(payloadJson) || Encoding.UTF8.GetByteCount(payloadJson) > TeamOutboxLimits.MaxPayloadBytes) throw new OutboxContractException(OutboxErrorCodes.EventTooLarge, "payloadJson exceeds 1024 UTF-8 bytes");
        JsonDocument document;
        try { document = JsonDocument.Parse(payloadJson); }
        catch (JsonException ex) { throw new OutboxContractException(OutboxErrorCodes.PayloadNotCanonical, "payloadJson is not valid JSON", inner: ex); }
        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object) throw Invalid("payloadJson must be an object");
            var canonical = OutboxCanonicalizer.Canonicalize(root);
            if (!string.Equals(canonical, payloadJson, StringComparison.Ordinal)) throw Invalid("payloadJson is not canonical");
            switch (eventType)
            {
                case "team.created":
                    RequireClosed(root, ["name", "featuresDelta", "status"], ["name", "featuresDelta", "status"]);
                    RequireString(root, "name", 1, 200, false);
                    RequireFeatures(root);
                    RequireEnum(root, "status", ["active", "archived", "deleted"], false);
                    break;
                case "team.renamed":
                    RequireClosed(root, ["name", "previousName"], ["name", "previousName"]);
                    RequireString(root, "name", 1, 200, false);
                    RequireString(root, "previousName", 1, 200, true);
                    break;
                case "team.feature.changed":
                    RequireClosed(root, ["featuresDelta", "configRevision"], ["featuresDelta", "configRevision"]);
                    RequireFeatures(root);
                    RequireInteger(root, "configRevision", 0, false);
                    break;
                case "team.archived":
                    RequireClosed(root, ["status", "archivedAt", "reasonPreview"], ["status", "archivedAt", "reasonPreview"]);
                    RequireEnum(root, "status", ["archived"], false);
                    RequireDateTime(root, "archivedAt");
                    RequireString(root, "reasonPreview", 1, 120, true);
                    break;
                case "team.board.initialized":
                    RequireClosed(root, ["rootTaskId", "leaderSessionId", "leaderEpoch", "configRevision"], ["rootTaskId", "leaderSessionId", "leaderEpoch", "configRevision"]);
                    RequireString(root, "rootTaskId", 1, 128, true);
                    RequireString(root, "leaderSessionId", 1, 128, true);
                    RequireInteger(root, "leaderEpoch", 0, false);
                    RequireInteger(root, "configRevision", 0, false);
                    break;
                case "team.leader.changed":
                    RequireClosed(root, ["sessionId", "epoch", "previousEpoch", "reasonPreview"], ["sessionId", "epoch", "previousEpoch", "reasonPreview"]);
                    RequireString(root, "sessionId", 1, 128, true);
                    RequireInteger(root, "epoch", 0, false);
                    RequireInteger(root, "previousEpoch", 0, true);
                    RequireString(root, "reasonPreview", 1, 120, true);
                    break;
                case "member.added":
                    RequireClosed(root, ["memberId", "name", "role", "status", "sessionId", "reasonPreview"], ["memberId", "name", "role", "status"]);
                    RequireString(root, "memberId", 1, 128, false);
                    RequireString(root, "name", 1, 100, false);
                    RequireEnum(root, "role", MemberRoles, false);
                    RequireEnum(root, "status", ["active", "archived"], false);
                    RequireString(root, "sessionId", 1, 128, true, true);
                    RequireString(root, "reasonPreview", 1, 120, true, true);
                    break;
                case "member.renamed":
                    RequireClosed(root, ["memberId", "name", "previousName"], ["memberId", "name", "previousName"]);
                    RequireString(root, "memberId", 1, 128, false);
                    RequireString(root, "name", 1, 100, false);
                    RequireString(root, "previousName", 1, 100, true);
                    break;
                case "member.role.changed":
                    RequireClosed(root, ["memberId", "role", "previousRole"], ["memberId", "role", "previousRole"]);
                    RequireString(root, "memberId", 1, 128, false);
                    RequireEnum(root, "role", MemberRoles, false);
                    RequireEnum(root, "previousRole", MemberRoles, true);
                    break;
                case "member.session.bound":
                case "member.session.unbound":
                    RequireClosed(root, ["memberId", "sessionId", "reasonPreview"], ["memberId", "sessionId"]);
                    RequireString(root, "memberId", 1, 128, false);
                    RequireString(root, "sessionId", 1, 128, false);
                    RequireString(root, "reasonPreview", 1, 120, true, true);
                    break;
                case "member.archived":
                    RequireClosed(root, ["memberId", "status", "archivedAt", "reasonPreview"], ["memberId", "status", "archivedAt"]);
                    RequireString(root, "memberId", 1, 128, false);
                    RequireEnum(root, "status", ["archived"], false);
                    RequireDateTime(root, "archivedAt");
                    RequireString(root, "reasonPreview", 1, 120, true, true);
                    break;
                default:
                    throw new OutboxContractException(OutboxErrorCodes.EventTypeUnregistered, $"event type '{eventType}' is not registered");
            }
        }
        return payloadJson;
    }
}
