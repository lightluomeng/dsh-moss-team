using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace DshMossTeam.Platform;

public sealed record TeamSettingPatchResult(bool Ok, Dictionary<string, string?>? Normalized, string? Field, string? Message);

public sealed record TeamSettingField(
    string Key, string Label, string Type, string Group, string Value, string? DefaultValue,
    long? Min, long? Max, string Source, bool Effective, bool Required, bool ReadOnly, bool RestartRequired,
    string? AliasOf, string? Description);

public readonly record struct CoopTtlResolution(int Minutes, bool Explicit, string Source, string? StoredError, string? StoredKey);

public sealed record AttachmentTagLibraryResolution(IReadOnlyList<string> CustomTags, IReadOnlyList<string> AllowedLabels, bool Explicit, string CanonicalValue, string? StoredError);

public static class TeamSettingsPolicy
{
    public const string CoopTtlMinutesKey = "cooperativeMode.ttlMinutes";
    public const string CoopTtlMinutesUiAlias = "coop.ttlMinutes";
    public const int DefaultCoopTtlMinutes = 60;
    public const int MinCoopTtlMinutes = 1;
    public const int MaxCoopTtlMinutes = 1440;
    public const string AttachmentsTagLibraryKey = "attachments.tagLibrary";
    public const int MaxAttachmentTagLibraryTags = 32;
    public const int MaxAttachmentTagCodePoints = 32;
    public static IReadOnlyList<string> BuiltinAttachmentTags { get; } = new[] { "调查", "交付", "验收" };
    public const string ConstraintRulePrefix = "rules.";
    public const string ConstraintRuleSuffix = ".enabled";
    public const string ConstraintPromptSuffix = ".prompt";
    public const int MaxConstraintPromptCodePoints = 500;
    private static readonly Regex ConstraintRuleIdPattern = new("^[a-z][a-z0-9-]{1,31}(\\.[a-z][a-z0-9-]{1,31})+$", RegexOptions.Compiled);

    public static string ConstraintRuleKey(string ruleId) => ConstraintRulePrefix + ruleId + ConstraintRuleSuffix;

    public static string ConstraintPromptKey(string ruleId) => ConstraintRulePrefix + ruleId + ConstraintPromptSuffix;

    public static bool TryParseConstraintRuleKey(string? key, out string ruleId, out bool enabled)
    {
        ruleId = "";
        enabled = true;
        if (string.IsNullOrEmpty(key) || !key.StartsWith(ConstraintRulePrefix, StringComparison.Ordinal) || !key.EndsWith(ConstraintRuleSuffix, StringComparison.Ordinal)) return false;
        var inner = key.Substring(ConstraintRulePrefix.Length, key.Length - ConstraintRulePrefix.Length - ConstraintRuleSuffix.Length);
        if (!ConstraintRuleIdPattern.IsMatch(inner)) return false;
        ruleId = inner;
        return true;
    }

    public static bool TryParseConstraintPromptKey(string? key, out string ruleId)
    {
        ruleId = "";
        if (string.IsNullOrEmpty(key) || !key.StartsWith(ConstraintRulePrefix, StringComparison.Ordinal) || !key.EndsWith(ConstraintPromptSuffix, StringComparison.Ordinal)) return false;
        var inner = key.Substring(ConstraintRulePrefix.Length, key.Length - ConstraintRulePrefix.Length - ConstraintPromptSuffix.Length);
        if (!ConstraintRuleIdPattern.IsMatch(inner)) return false;
        ruleId = inner;
        return true;
    }

    public static bool TryNormalizeConstraintPrompt(string? raw, out string? normalized)
    {
        normalized = null;
        if (raw is null) return true;
        var trimmed = raw.Trim();
        if (trimmed.Length == 0) return true;
        foreach (var ch in trimmed) if (char.IsControl(ch)) return false;
        var codePoints = 0;
        foreach (var _ in trimmed.EnumerateRunes()) codePoints++;
        if (codePoints < 1 || codePoints > MaxConstraintPromptCodePoints) return false;
        normalized = trimmed;
        return true;
    }

    public static IReadOnlyDictionary<string, string> ResolveConstraintPromptOverrides(IReadOnlyDictionary<string, string>? values)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        if (values is null) return result;
        foreach (var pair in values)
        {
            if (!TryParseConstraintPromptKey(pair.Key, out var ruleId)) continue;
            if (!TryNormalizeConstraintPrompt(pair.Value, out var normalized) || normalized is null) continue;
            result[ruleId] = normalized;
        }
        return result;
    }

    public static bool IsConstraintRuleId(string? ruleId) => !string.IsNullOrEmpty(ruleId) && ConstraintRuleIdPattern.IsMatch(ruleId);

    public static IReadOnlyDictionary<string, bool> ResolveConstraintRuleOverrides(IReadOnlyDictionary<string, string>? values)
    {
        var result = new Dictionary<string, bool>(StringComparer.Ordinal);
        if (values is null) return result;
        foreach (var pair in values)
        {
            if (!TryParseConstraintRuleKey(pair.Key, out var ruleId, out _)) continue;
            var raw = pair.Value?.Trim();
            if (string.Equals(raw, "true", StringComparison.OrdinalIgnoreCase)) result[ruleId] = true;
            else if (string.Equals(raw, "false", StringComparison.OrdinalIgnoreCase)) result[ruleId] = false;
        }
        return result;
    }

    private sealed record Definition(
        string Key, string Label, string Type, string Group, string DefaultValue, bool Effective,
        long? Min, long? Max, string Description);

    private static readonly Definition[] BaseDefinitions =
    {
        new(CoopTtlMinutesKey, "协同模式 TTL（分钟）", "integer", "cooperativeMode", "60", true, MinCoopTtlMinutes, MaxCoopTtlMinutes,
            "协同模式开启后的有效时长（1–1440 分钟，默认 60）；保存后对新的开启或续期生效，不追溯调整已有到期时间。"),
        new("team.assetsDir", "团队资产目录（相对工作区）", "string", "team", "", false, null, null, "留空使用工作区内建目录。"),
        new("thresholds.stallTurns", "连续干活判定间隔（轮）", "integer", "thresholds", "5", false, null, null, "连续多轮无进展才判定停滞。"),
        new("thresholds.reminderCooldown", "提醒冷却（轮）", "integer", "thresholds", "3", false, null, null, "两次提醒之间的最小轮数。"),
        new("thresholds.auditWindow", "审计窗口（轮）", "integer", "thresholds", "10", false, null, null, "巡检/审计观察窗口。"),
        new("thresholds.maxReminders", "窗口内最多提醒次数", "integer", "thresholds", "3", false, null, null, "同一窗口内提醒上限。"),
        new("thresholds.squeezeAfterMiss", "错过几窗后放宽压缩（0=不补）", "integer", "thresholds", "0", false, null, null, "0 表示不自动放宽。"),
        new("patrol.prompt", "巡检提示词", "string", "patrol", "", false, null, null, "留空使用内置巡检提示词。"),
        new("constraints.text", "约束/纪律文案补充", "string", "constraints", "", false, null, null, "留空使用内置团队纪律。"),
        new(AttachmentsTagLibraryKey, "附件标签库", "string", "attachments", "", true, null, null, "逗号分隔的自定义标签（最多32个，每个1–32码点，不含内置 调查/交付/验收）；配置后附件新标签仅允许内置+自定义或本附件已有标签，留空沿用自由标签。"),
        new("issues.destination", "插件问题落点", "string", "issues", "", false, null, null, "留空使用默认落点。"),
    };

    private static IEnumerable<Definition> ContextThresholdDefinitions()
    {
        foreach (var role in new[] { "leader", "developer", "analyst", "reviewer" })
        {
            var keepDefault = role == "leader" ? "25" : "8";
            yield return new($"context.prune.keepTurns.{role}", $"裁剪旧工具结果：{role} 保留轮次", "integer", "contextThresholds", keepDefault, true, 1, 200, "裁剪上下文时按角色保留的最近轮数。");
            yield return new($"context.compact.keepTurns.{role}", $"压缩上下文：{role} 保留轮次", "integer", "contextThresholds", keepDefault, true, 1, 200, "压缩上下文时按角色保留的最近轮数。");
            yield return new($"context.compact.thresholdTokens.{role}", $"压缩上下文：{role} token 阈值", "integer", "contextThresholds", "0", true, 0, 100000000, "估算 token 达到该值才触发压缩；0 表示不设 token 门槛。");
        }
        yield return new("context.prune.minToolResultCount", "裁剪旧工具结果：最少工具结果数", "integer", "contextThresholds", "1", true, 1, 100, "工具结果数量达到该值才触发裁剪。");
    }

    private static readonly Definition[] Definitions = [.. BaseDefinitions, .. ContextThresholdDefinitions()];

    private static readonly HashSet<string> InternalKeys = new(StringComparer.Ordinal) { CoopTtlMinutesKey, CoopTtlMinutesUiAlias };

    public static IReadOnlyList<string> EffectiveKeys { get; } = new[] { CoopTtlMinutesKey, AttachmentsTagLibraryKey };

    public static IReadOnlyList<string> StoredOnlyKeys { get; } = Definitions.Where(d => !d.Effective).Select(d => d.Key).ToArray();

    public static bool IsInternalKey(string key) => InternalKeys.Contains(key);

    public static bool TryParseCoopTtlMinutes(string? raw, out int minutes)
    {
        minutes = 0;
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var text = raw.Trim();
        if (!int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed)) return false;
        if (parsed < MinCoopTtlMinutes || parsed > MaxCoopTtlMinutes) return false;
        minutes = parsed;
        return true;
    }

    public static CoopTtlResolution ResolveCoopTtl(IReadOnlyDictionary<string, string>? values)
    {
        if (values is not null)
        {
            foreach (var key in new[] { CoopTtlMinutesKey, CoopTtlMinutesUiAlias })
            {
                if (!values.TryGetValue(key, out var raw) || string.IsNullOrWhiteSpace(raw)) continue;
                if (TryParseCoopTtlMinutes(raw, out var minutes))
                    return new CoopTtlResolution(minutes, true, "team-config", null, key);
                return new CoopTtlResolution(DefaultCoopTtlMinutes, false, "default", $"已保存的 {key} 不是 {MinCoopTtlMinutes}–{MaxCoopTtlMinutes} 的整数，已回退默认 {DefaultCoopTtlMinutes}", key);
            }
        }
        return new CoopTtlResolution(DefaultCoopTtlMinutes, false, "default", null, null);
    }

    public static bool TryNormalizeAttachmentTagLibrary(string? raw, out string? canonical, out string? error)
    {
        canonical = null;
        error = null;
        var text = raw ?? "";
        if (text.Length == 0) return true;
        if (text.Any(ch => ch < 0x20 || ch == 0x7f))
        {
            error = "must not contain control characters";
            return false;
        }
        var labels = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var segment in text.Split(new[] { ',', '，' }, StringSplitOptions.None))
        {
            var trimmed = segment.Trim();
            if (trimmed.Length == 0) continue;
            var label = AttachmentTagNormalizer.NormalizeLabel(trimmed);
            if (label.Length == 0 || AttachmentTagNormalizer.CpLen(label) > MaxAttachmentTagCodePoints)
            {
                error = $"each tag must be 1..{MaxAttachmentTagCodePoints} Unicode code points";
                return false;
            }
            var key = AttachmentTagNormalizer.KeyOf(label);
            if (BuiltinAttachmentTags.Any(b => string.Equals(AttachmentTagNormalizer.KeyOf(b), key, StringComparison.Ordinal)))
            {
                error = $"must not duplicate builtin attachment tag: {label}";
                return false;
            }
            if (!seen.Add(key)) continue;
            labels.Add(label);
            if (labels.Count > MaxAttachmentTagLibraryTags)
            {
                error = $"at most {MaxAttachmentTagLibraryTags} custom tags are allowed";
                return false;
            }
        }
        canonical = labels.Count == 0 ? null : string.Join(",", labels);
        return true;
    }

    public static AttachmentTagLibraryResolution ResolveAttachmentTagLibrary(IReadOnlyDictionary<string, string>? values)
    {
        if (values is null || !values.TryGetValue(AttachmentsTagLibraryKey, out var raw) || string.IsNullOrWhiteSpace(raw))
            return new AttachmentTagLibraryResolution(Array.Empty<string>(), BuiltinAttachmentTags.ToArray(), false, "", null);
        if (TryNormalizeAttachmentTagLibrary(raw, out var canonical, out _))
        {
            if (canonical is null)
                return new AttachmentTagLibraryResolution(Array.Empty<string>(), BuiltinAttachmentTags.ToArray(), false, "", null);
            var labels = canonical.Split(',').ToList();
            return new AttachmentTagLibraryResolution(labels, BuiltinAttachmentTags.Concat(labels).ToArray(), true, canonical, null);
        }
        var sanitized = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var segment in raw.Split(new[] { ',', '，' }, StringSplitOptions.None))
        {
            var trimmed = segment.Trim();
            if (trimmed.Length == 0 || trimmed.Any(ch => ch < 0x20 || ch == 0x7f)) continue;
            var label = AttachmentTagNormalizer.NormalizeLabel(trimmed);
            if (label.Length == 0 || AttachmentTagNormalizer.CpLen(label) > MaxAttachmentTagCodePoints) continue;
            var key = AttachmentTagNormalizer.KeyOf(label);
            if (BuiltinAttachmentTags.Any(b => string.Equals(AttachmentTagNormalizer.KeyOf(b), key, StringComparison.Ordinal))) continue;
            if (!seen.Add(key)) continue;
            sanitized.Add(label);
            if (sanitized.Count >= MaxAttachmentTagLibraryTags) break;
        }
        var warning = $"已保存的 {AttachmentsTagLibraryKey} 含非法项，已忽略无效部分";
        var canonicalValue = sanitized.Count == 0 ? "" : string.Join(",", sanitized);
        var allowed = BuiltinAttachmentTags.Concat(sanitized).ToArray();
        return new AttachmentTagLibraryResolution(sanitized, allowed, sanitized.Count > 0, canonicalValue, warning);
    }

    public static bool AllowsAttachmentTag(AttachmentTagLibraryResolution library, string? label, IEnumerable<string>? currentLabels = null)
    {
        var normalized = AttachmentTagNormalizer.NormalizeLabel(label);
        if (normalized.Length == 0) return false;
        var key = AttachmentTagNormalizer.KeyOf(normalized);
        if (library.AllowedLabels.Any(item => string.Equals(AttachmentTagNormalizer.KeyOf(item), key, StringComparison.Ordinal))) return true;
        if (currentLabels is null) return false;
        return currentLabels.Any(item => string.Equals(AttachmentTagNormalizer.KeyOf(AttachmentTagNormalizer.NormalizeLabel(item)), key, StringComparison.Ordinal));
    }

    public static TeamSettingPatchResult NormalizePatch(IReadOnlyDictionary<string, string?> patch, IReadOnlyDictionary<string, string>? current = null)
    {
        var normalized = new Dictionary<string, string?>(StringComparer.Ordinal);
        var canonicalPresent = false;
        var aliasPresent = false;
        string? canonicalRaw = null;
        string? aliasRaw = null;
        var tagLibraryPresent = false;
        string? tagLibraryRaw = null;
        foreach (var pair in patch)
        {
            if (pair.Key == CoopTtlMinutesKey) { canonicalPresent = true; canonicalRaw = pair.Value; continue; }
            if (pair.Key == CoopTtlMinutesUiAlias) { aliasPresent = true; aliasRaw = pair.Value; continue; }
            if (pair.Key == AttachmentsTagLibraryKey) { tagLibraryPresent = true; tagLibraryRaw = pair.Value; continue; }
            normalized[pair.Key] = pair.Value;
        }
        if (tagLibraryPresent)
        {
            if (!TryNormalizeAttachmentTagLibrary(tagLibraryRaw, out var tagCanonical, out var tagError))
                return Invalid(AttachmentsTagLibraryKey, tagError!);
            normalized[AttachmentsTagLibraryKey] = tagCanonical;
        }
        if (!canonicalPresent && !aliasPresent) return new(true, normalized, null, null);

        var canonicalEmpty = !canonicalPresent || string.IsNullOrWhiteSpace(canonicalRaw);
        var aliasEmpty = !aliasPresent || string.IsNullOrWhiteSpace(aliasRaw);
        int? canonicalMinutes = null;
        int? aliasMinutes = null;
        if (!canonicalEmpty)
        {
            if (!TryParseCoopTtlMinutes(canonicalRaw, out var parsed))
                return Invalid(CoopTtlMinutesKey, $"must be an integer from {MinCoopTtlMinutes} to {MaxCoopTtlMinutes}");
            canonicalMinutes = parsed;
        }
        if (!aliasEmpty)
        {
            if (!TryParseCoopTtlMinutes(aliasRaw, out var parsed))
                return Invalid(CoopTtlMinutesUiAlias, $"must be an integer from {MinCoopTtlMinutes} to {MaxCoopTtlMinutes}");
            aliasMinutes = parsed;
        }
        var currentMinutes = ResolveCoopTtl(current).Minutes;
        var currentText = currentMinutes.ToString(CultureInfo.InvariantCulture);
        var canonicalText = canonicalEmpty ? null : canonicalRaw!.Trim();
        var aliasText = aliasEmpty ? null : aliasRaw!.Trim();
        var canonicalUnchanged = canonicalPresent && (canonicalEmpty || canonicalText == currentText);
        var aliasUnchanged = aliasPresent && (aliasEmpty || aliasText == currentText);
        int? value;
        if (canonicalPresent && aliasPresent && canonicalEmpty != aliasEmpty)
        {
            var nonEmptyKey = canonicalEmpty ? CoopTtlMinutesUiAlias : CoopTtlMinutesKey;
            var nonEmptyUnchanged = canonicalEmpty ? aliasUnchanged : canonicalUnchanged;
            if (!nonEmptyUnchanged) return Invalid(nonEmptyKey, "conflicting delete and value for cooperativeMode.ttlMinutes and coop.ttlMinutes");
            value = null;
        }
        else if (canonicalMinutes.HasValue && aliasMinutes.HasValue && canonicalMinutes.Value != aliasMinutes.Value)
        {
            if (canonicalUnchanged && !aliasUnchanged) value = aliasMinutes;
            else if (aliasUnchanged && !canonicalUnchanged) value = canonicalMinutes;
            else return Invalid(CoopTtlMinutesKey, "cooperativeMode.ttlMinutes and coop.ttlMinutes must match");
        }
        else value = canonicalMinutes ?? aliasMinutes;
        if (value.HasValue)
        {
            normalized[CoopTtlMinutesKey] = value.Value.ToString(CultureInfo.InvariantCulture);
            normalized[CoopTtlMinutesUiAlias] = null;
        }
        else
        {
            normalized[CoopTtlMinutesKey] = null;
            normalized[CoopTtlMinutesUiAlias] = null;
        }
        return new(true, normalized, null, null);
    }

    private static TeamSettingPatchResult Invalid(string field, string message) => new(false, null, field, message);

    public static IReadOnlyList<TeamSettingField> BuildFields(TeamState state)
    {
        var values = state.ConfigValues ?? new Dictionary<string, string>();
        var ttl = ResolveCoopTtl(values);
        var tagLibrary = ResolveAttachmentTagLibrary(values);
        var fields = new List<TeamSettingField>();
        foreach (var definition in Definitions)
        {
            var stored = values.TryGetValue(definition.Key, out var raw) && !string.IsNullOrWhiteSpace(raw);
            string value;
            string source;
            if (definition.Key == CoopTtlMinutesKey)
            {
                value = ttl.Minutes.ToString(CultureInfo.InvariantCulture);
                source = ttl.Source == "team-config" ? "team-config" : "default";
            }
            else if (definition.Key == AttachmentsTagLibraryKey)
            {
                value = tagLibrary.CanonicalValue;
                source = tagLibrary.Explicit ? "team-config" : "default";
            }
            else
            {
                value = stored ? raw! : definition.DefaultValue;
                source = stored ? "team-config" : "default";
            }
            fields.Add(new TeamSettingField(
                definition.Key, definition.Label, definition.Type, definition.Group, value, definition.DefaultValue,
                definition.Min, definition.Max, source, definition.Effective, false, false, false, null, definition.Description));
            if (definition.Key == CoopTtlMinutesKey)
            {
                fields.Add(new TeamSettingField(
                    CoopTtlMinutesUiAlias, definition.Label, definition.Type, definition.Group, value, definition.DefaultValue,
                    definition.Min, definition.Max, source, definition.Effective, false, false, false, CoopTtlMinutesKey, definition.Description));
            }
        }
        var known = Definitions.Select(d => d.Key).ToHashSet(StringComparer.Ordinal);
        known.Add(CoopTtlMinutesUiAlias);
        foreach (var pair in values.OrderBy(p => p.Key, StringComparer.Ordinal))
        {
            if (known.Contains(pair.Key)) continue;
            if (pair.Key.StartsWith(ConstraintRulePrefix, StringComparison.Ordinal)) continue;
            fields.Add(new TeamSettingField(pair.Key, pair.Key, "string", "custom", pair.Value, null, null, null, "team-config", false, false, false, false, null, null));
        }
        return fields;
    }

    public static IReadOnlyList<string> ConfigWarnings(TeamState state)
    {
        var resolution = ResolveCoopTtl(state.ConfigValues);
        var tagLibrary = ResolveAttachmentTagLibrary(state.ConfigValues);
        var warnings = new List<string>();
        if (resolution.StoredError is not null) warnings.Add(resolution.StoredError);
        if (tagLibrary.StoredError is not null) warnings.Add(tagLibrary.StoredError);
        return warnings;
    }
}
