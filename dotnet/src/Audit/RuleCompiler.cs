using System.Text.Json;
using System.Text.RegularExpressions;

namespace DshMossTeam.Audit;

public static class RuleLimits
{
    public const int MaxDepth = 16;
    public const int MaxNodes = 128;
    public const int MaxArrayValues = 100;
    public const int MaxStringLength = 256;
    public const int MaxGroups = 10000;
    public const int MaxFactsPerWindow = 10000;
    public const int MaxGroupsRuleLimit = 256;
    public const int MaxFindingsPerEval = 100;
    public const long MaxWindowMs = 86_400_000L;
    public const long MaxSeqSpan = 1_000_000L;
}

public static class RuleSetCompiler
{
    private static readonly Regex RuleIdPattern = new("^[a-z][a-z0-9-]{2,63}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex RuleVersionPattern = new("^[0-9]+\\.[0-9]+\\.[0-9]+$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex MessageCodePattern = new("^[A-Z][A-Z0-9_]{1,63}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex TemplateIdPattern = new("^[a-z][a-z0-9.-]{2,63}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly IReadOnlySet<string> ForbiddenKeys = new HashSet<string>(StringComparer.Ordinal) { "eval", "script", "code", "function", "Function", "reflection", "reflect", "io", "http", "file", "regex", "lambda", "compile", "process", "shell", "constructor", "prototype", "__proto__" };
    private static readonly IReadOnlySet<string> RootKeys = new HashSet<string>(StringComparer.Ordinal) { "ruleId", "ruleVersion", "title", "scope", "when", "window", "groupBy", "emit", "fallback", "shadow", "enabled", "limits" };
    private static readonly IReadOnlySet<string> ScopeKeys = new HashSet<string>(StringComparer.Ordinal) { "factTypes" };
    private static readonly IReadOnlySet<string> EmitKeys = new HashSet<string>(StringComparer.Ordinal) { "severity", "messageCode", "templateId", "effect", "params", "cooldownMs" };
    private static readonly IReadOnlySet<string> EffectKeys = new HashSet<string>(StringComparer.Ordinal) { "type", "level", "templateId", "messageCode", "templateRevision", "params", "paramsFrom", "reasonCode" };
    private static readonly IReadOnlySet<string> WindowKeys = new HashSet<string>(StringComparer.Ordinal) { "select", "ms", "seqSpan" };
    private static readonly IReadOnlySet<string> LimitKeys = new HashSet<string>(StringComparer.Ordinal) { "maxFactsPerWindow", "maxDepth", "maxGroups", "maxFindingsPerEval", "maxNodes" };
    private static readonly IReadOnlySet<string> FallbackKeys = new HashSet<string>(StringComparer.Ordinal) { "onMissingFields", "onError" };
    private static readonly IReadOnlySet<string> AggregateKeys = new HashSet<string>(StringComparer.Ordinal) { "op", "operation", "field", "threshold", "unit", "where", "factor", "distinctField" };
    private static readonly IReadOnlySet<string> ThresholdKeys = new HashSet<string>(StringComparer.Ordinal) { "op", "value", "unit", "bp" };
    private static readonly IReadOnlySet<string> ConsecutiveKeys = new HashSet<string>(StringComparer.Ordinal) { "count", "threshold", "orderBy", "field", "where" };
    private static readonly IReadOnlySet<string> CooldownKeys = new HashSet<string>(StringComparer.Ordinal) { "durationMs", "perGroup" };
    private static readonly IReadOnlySet<string> CompareOps = new HashSet<string>(StringComparer.Ordinal) { "eq", "neq", "gt", "gte", "lt", "lte" };
    private static readonly IReadOnlySet<string> AggregateOps = new HashSet<string>(StringComparer.Ordinal) { "count", "sum", "avg", "min", "max", "distinctCount", "distinct_count", "consecutive" };

    public static RuleCompileResult Compile(string revision, IEnumerable<string> ruleJson)
    {
        var diagnostics = new List<RuleDiagnostic>();
        if (string.IsNullOrWhiteSpace(revision)) diagnostics.Add(Diag("INVALID_REVISION", "rule set revision is required", "/revision"));
        var elements = new List<(string Json, JsonElement Element)>();
        foreach (var json in ruleJson)
        {
            try
            {
                using var doc = JsonDocument.Parse(json);
                elements.Add((AuditJson.CanonicalizeElement(doc.RootElement), doc.RootElement.Clone()));
            }
            catch (JsonException ex)
            {
                diagnostics.Add(Diag("INVALID_JSON", ex.Message, "/"));
            }
        }
        return CompileElements(revision, elements, diagnostics);
    }

    public static RuleCompileResult CompileElements(string revision, IEnumerable<JsonElement> ruleElements)
    {
        var diagnostics = new List<RuleDiagnostic>();
        if (string.IsNullOrWhiteSpace(revision)) diagnostics.Add(Diag("INVALID_REVISION", "rule set revision is required", "/revision"));
        var elements = new List<(string Json, JsonElement Element)>();
        foreach (var element in ruleElements) elements.Add((AuditJson.CanonicalizeElement(element), element));
        return CompileElements(revision, elements, diagnostics);
    }

    private static RuleCompileResult CompileElements(string revision, List<(string Json, JsonElement Element)> elements, List<RuleDiagnostic> diagnostics)
    {
        var rules = new List<CompiledRule>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        for (var i = 0; i < elements.Count; i++)
        {
            var pointer = $"/{i}";
            var compiled = CompileRule(elements[i].Element, elements[i].Json, pointer, diagnostics);
            if (compiled is null) continue;
            if (!seen.Add(compiled.RuleId))
            {
                diagnostics.Add(Diag("DUPLICATE_RULE_ID", $"ruleId '{compiled.RuleId}' is duplicated", pointer + "/ruleId", compiled.RuleId));
                continue;
            }
            rules.Add(compiled);
        }
        if (diagnostics.Count > 0) return new RuleCompileResult { Diagnostics = diagnostics };
        var ordered = rules.OrderByDescending(r => r.Emit.Effect == "deny" ? 1 : 0).ThenBy(r => r.RuleId, StringComparer.Ordinal).ToArray();
        var sourceHash = AuditJson.Sha256Hex(string.Join("\n", elements.Select(e => e.Json)));
        return new RuleCompileResult { Snapshot = new RuleSetSnapshot(revision, sourceHash, ordered, elements.Select(e => e.Json).ToArray()), Diagnostics = Array.Empty<RuleDiagnostic>() };
    }

    private static CompiledRule? CompileRule(JsonElement root, string sourceJson, string pointer, List<RuleDiagnostic> diagnostics)
    {
        var before = diagnostics.Count;
        if (root.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("INVALID_RULE", "rule must be a JSON object", pointer));
            return null;
        }
        RejectForbidden(root, pointer, diagnostics, null);
        foreach (var p in root.EnumerateObject())
        {
            if (!RootKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported rule keyword '{p.Name}'", pointer + "/" + p.Name));
        }
        var ruleId = GetString(root, "ruleId");
        if (string.IsNullOrWhiteSpace(ruleId)) diagnostics.Add(Diag("MISSING_REQUIRED", "ruleId is required", pointer + "/ruleId"));
        else if (!RuleIdPattern.IsMatch(ruleId)) diagnostics.Add(Diag("INVALID_RULE_ID", "ruleId must match ^[a-z][a-z0-9-]{2,63}$", pointer + "/ruleId", ruleId));
        var ruleVersion = GetString(root, "ruleVersion");
        if (string.IsNullOrWhiteSpace(ruleVersion)) diagnostics.Add(Diag("MISSING_REQUIRED", "ruleVersion is required", pointer + "/ruleVersion", ruleId));
        else if (!RuleVersionPattern.IsMatch(ruleVersion)) diagnostics.Add(Diag("INVALID_RULE_VERSION", "ruleVersion must be semver MAJOR.MINOR.PATCH", pointer + "/ruleVersion", ruleId));
        var ruleSchemaVersion = "1.0.0";
        var title = GetString(root, "title");
        if (title is not null && title.Length > 200) diagnostics.Add(Diag("LIMIT_EXCEEDED", "title maxLength is 200", pointer + "/title", ruleId));

        var scope = CompileScope(root, pointer, ruleId, diagnostics);
        var defaultFact = scope.FactTypes.Count == 1 ? scope.FactTypes[0] : null;
        RuleNode? when = null;
        if (!root.TryGetProperty("when", out var whenElement))
        {
            diagnostics.Add(Diag("MISSING_REQUIRED", "when is required", pointer + "/when", ruleId));
        }
        else
        {
            var nodeCount = 0;
            when = CompileNode(whenElement, defaultFact, pointer + "/when", 1, null, ref nodeCount, diagnostics, ruleId);
        }

        RuleWindowSpec? window = null;
        var groupBy = new List<string>();
        var orderBy = new List<RuleOrderBy>();
        if (root.TryGetProperty("window", out var windowElement) && windowElement.ValueKind == JsonValueKind.Object)
        {
            foreach (var p in windowElement.EnumerateObject())
            {
                if (!WindowKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported window keyword '{p.Name}'", pointer + "/window/" + p.Name, ruleId));
            }
            window = CompileWindowContract(windowElement, pointer + "/window", ruleId, diagnostics);
        }
        if (root.TryGetProperty("groupBy", out var groupElement)) AddStrings(groupElement, groupBy);
        foreach (var field in groupBy.Distinct(StringComparer.Ordinal))
        {
            ValidateField(factType: defaultFact ?? scope.FactTypes[0], field, pointer + "/groupBy", ruleId, diagnostics, allowMultiFact: scope.FactTypes.Count > 1);
        }
        if (groupBy.Count > 8) diagnostics.Add(Diag("LIMIT_EXCEEDED", "groupBy supports at most 8 fields", pointer + "/groupBy", ruleId));
        if (orderBy.Count == 0) orderBy.Add(new RuleOrderBy { Field = window?.Select is "recordedAtMs" or "feedSeq" ? window.Select : "atMs" });
        AggregateSpec? aggregate = null;
        var emit = CompileEmitContract(root, pointer, ruleId, diagnostics);
        var limits = CompileLimitsContract(root, pointer, ruleId, diagnostics);
        var shadow = GetBool(root, "shadow") ?? false;
        var enabled = GetBool(root, "enabled") ?? true;
        if (when is not null && DepthOf(when) > limits.MaxDepth)
        {
            diagnostics.Add(Diag("LIMIT_EXCEEDED", $"rule AST depth exceeds maxDepth {limits.MaxDepth}", pointer + "/when", ruleId));
        }
        if (when is not null && NodeCountOf(when) > limits.MaxNodes)
        {
            diagnostics.Add(Diag("LIMIT_EXCEEDED", $"rule AST nodes exceed maxNodes {limits.MaxNodes}", pointer + "/when", ruleId));
        }
        var onUnknown = CompileFallback(root, emit, pointer, ruleId, diagnostics);
        if (diagnostics.Count > before) return null;
        return new CompiledRule
        {
            RuleId = ruleId!,
            RuleVersion = ruleVersion!,
            RuleSchemaVersion = ruleSchemaVersion,
            Title = title,
            Scope = scope,
            When = when!,
            Window = window,
            GroupBy = groupBy.Distinct(StringComparer.Ordinal).ToArray(),
            OrderBy = orderBy,
            Aggregate = aggregate,
            Emit = emit,
            Shadow = shadow,
            Enabled = enabled,
            Limits = limits,
            OnUnknown = onUnknown,
            SourceHash = AuditJson.Sha256Hex(sourceJson)
        };
    }

    private static RuleScope CompileScope(JsonElement root, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        if (!root.TryGetProperty("scope", out var scope) || scope.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("MISSING_REQUIRED", "scope is required and must be an object", pointer + "/scope", ruleId));
            return new RuleScope();
        }
        foreach (var p in scope.EnumerateObject())
        {
            if (!ScopeKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported scope keyword '{p.Name}'", pointer + "/scope/" + p.Name, ruleId));
        }
        var factTypes = new List<string>();
        if (!scope.TryGetProperty("factTypes", out var ft) || ft.ValueKind != JsonValueKind.Array || ft.GetArrayLength() == 0)
        {
            diagnostics.Add(Diag("MISSING_REQUIRED", "scope.factTypes must be a non-empty array", pointer + "/scope/factTypes", ruleId));
        }
        else
        {
            foreach (var item in ft.EnumerateArray())
            {
                var type = item.ValueKind == JsonValueKind.String ? item.GetString() : null;
                if (string.IsNullOrEmpty(type) || !S0Contract.RuleScopeFactTypes.Contains(type))
                {
                    diagnostics.Add(Diag("UNKNOWN_FACT_TYPE", $"fact type '{type}' is not in S0 rule scope allowlist", pointer + "/scope/factTypes", ruleId, available: S0Contract.RuleScopeFactTypes.OrderBy(x => x, StringComparer.Ordinal).ToArray()));
                }
                else factTypes.Add(type);
            }
        }
        IReadOnlyList<string>? Strings(string name)
        {
            if (!scope.TryGetProperty(name, out var e) || e.ValueKind == JsonValueKind.Null) return null;
            if (e.ValueKind == JsonValueKind.String) return e.GetString() == "*" ? null : new[] { e.GetString()! };
            if (e.ValueKind != JsonValueKind.Array) { diagnostics.Add(Diag("TYPE_MISMATCH", $"scope.{name} must be string or array", pointer + "/scope/" + name, ruleId)); return null; }
            var list = new List<string>();
            foreach (var item in e.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.String) { diagnostics.Add(Diag("TYPE_MISMATCH", $"scope.{name} items must be strings", pointer + "/scope/" + name, ruleId)); return null; }
                list.Add(item.GetString()!);
            }
            return list.Count == 0 ? null : list;
        }
        return new RuleScope
        {
            FactTypes = factTypes.Distinct(StringComparer.Ordinal).ToArray(),
            Roles = Strings("roles"),
            Tools = Strings("tools"),
            ToolCategories = Strings("toolCategories"),
            Members = Strings("members"),
            TeamIds = Strings("teamIds"),
            Hooks = Strings("hooks"),
            SessionKinds = Strings("sessionKinds")
        };
    }

    private static RuleWindowSpec CompileWindow(JsonElement element, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        var select = GetString(element, "select") ?? "atMs";
        if (select is not ("atMs" or "recordedAtMs" or "feedSeq"))
        {
            diagnostics.Add(Diag("INVALID_WINDOW", $"unsupported window.select '{select}'", pointer + "/select", ruleId));
        }
        var ms = GetLong(element, "ms") ?? GetLong(element, "durationMs");
        var seqSpan = GetLong(element, "seqSpan");
        if (ms is null && seqSpan is null)
        {
            diagnostics.Add(Diag("INVALID_WINDOW", "window requires ms/durationMs or seqSpan", pointer, ruleId));
        }
        if (ms is not null && (ms < 1 || ms > RuleLimits.MaxWindowMs))
        {
            diagnostics.Add(Diag("INVALID_WINDOW", $"window ms must be in [1, {RuleLimits.MaxWindowMs}]", pointer + "/ms", ruleId));
        }
        if (seqSpan is not null && (seqSpan < 1 || seqSpan > RuleLimits.MaxFactsPerWindow))
        {
            diagnostics.Add(Diag("INVALID_WINDOW", "window seqSpan out of range", pointer + "/seqSpan", ruleId));
        }
        var allowedGaps = GetLong(element, "allowedGaps");
        if (allowedGaps is not null && allowedGaps != 0)
        {
            diagnostics.Add(Diag("INVALID_WINDOW", "window.allowedGaps is fixed to 0 for v1", pointer + "/allowedGaps", ruleId));
        }
        return new RuleWindowSpec { Select = select, Ms = ms, SeqSpan = seqSpan, Present = ms is not null || seqSpan is not null };
    }

    private static RuleEmitSpec CompileEmit(JsonElement root, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        JsonElement emit;
        var fromEffect = false;
        if (root.TryGetProperty("emit", out var e))
        {
            emit = e;
        }
        else if (root.TryGetProperty("effect", out var eff))
        {
            emit = eff;
            fromEffect = true;
        }
        else
        {
            diagnostics.Add(Diag("MISSING_REQUIRED", "emit/effect is required", pointer + "/emit", ruleId));
            return new RuleEmitSpec();
        }
        if (emit.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", "emit/effect must be an object", pointer + (fromEffect ? "/effect" : "/emit"), ruleId));
            return new RuleEmitSpec();
        }
        var basePointer = pointer + (fromEffect ? "/effect" : "/emit");
        foreach (var p in emit.EnumerateObject())
        {
            if (!EmitKeys.Contains(p.Name) && !(fromEffect && EffectKeys.Contains(p.Name))) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported emit keyword '{p.Name}'", basePointer + "/" + p.Name, ruleId));
            if (ForbiddenKeys.Contains(p.Name)) diagnostics.Add(Diag("FORBIDDEN_NODE", $"forbidden keyword '{p.Name}'", basePointer + "/" + p.Name, ruleId));
        }
        var rawSeverity = GetString(emit, "severity") ?? (fromEffect ? GetString(emit, "level") : null) ?? "info";
        var severity = rawSeverity.ToLowerInvariant() switch
        {
            "warn" or "warning" => "medium",
            "error" => "high",
            "info" or "low" or "medium" or "high" or "critical" => rawSeverity.ToLowerInvariant(),
            _ => ""
        };
        if (severity.Length == 0) diagnostics.Add(Diag("INVALID_ENUM", $"unsupported emit.severity '{rawSeverity}'", basePointer + "/severity", ruleId));
        var templateId = GetString(emit, "templateId") ?? string.Empty;
        if (templateId.Length == 0) diagnostics.Add(Diag("MISSING_REQUIRED", "emit.templateId is required", basePointer + "/templateId", ruleId));
        var from = fromEffect ? emit : emit;
        var messageCode = GetString(from, "messageCode");
        if (string.IsNullOrWhiteSpace(messageCode)) messageCode = fromEffect ? templateId.ToUpperInvariant().Replace('.', '_') : string.Empty;
        if (string.IsNullOrWhiteSpace(messageCode)) diagnostics.Add(Diag("MISSING_REQUIRED", "emit.messageCode is required", basePointer + "/messageCode", ruleId));
        var effect = GetString(emit, "type") ?? GetString(emit, "effect") ?? "remind";
        if (effect is not ("remind" or "warn" or "deny" or "prompt" or "state" or "count" or "allow"))
        {
            diagnostics.Add(Diag("INVALID_ENUM", $"unsupported emit.effect '{effect}'", basePointer + "/type", ruleId));
        }
        var reasonCode = GetString(emit, "reasonCode");
        if (effect == "deny" && string.IsNullOrWhiteSpace(reasonCode)) reasonCode = "rule-deny";
        var paramsMap = new Dictionary<string, RuleValue>(StringComparer.Ordinal);
        var typedParams = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        if (emit.TryGetProperty("params", out var prm))
        {
            if (prm.ValueKind != JsonValueKind.Object) diagnostics.Add(Diag("TYPE_MISMATCH", "emit.params must be an object", basePointer + "/params", ruleId));
            else
            {
                foreach (var p in prm.EnumerateObject())
                {
                    paramsMap[p.Name] = RuleValue.FromJson(p.Value);
                    typedParams[p.Name] = p.Value.Clone();
                }
            }
        }
        Dictionary<string, string>? paramsFrom = null;
        if (emit.TryGetProperty("paramsFrom", out var pf))
        {
            if (pf.ValueKind != JsonValueKind.Object) diagnostics.Add(Diag("TYPE_MISMATCH", "paramsFrom must be an object", basePointer + "/paramsFrom", ruleId));
            else
            {
                paramsFrom = new Dictionary<string, string>(StringComparer.Ordinal);
                foreach (var p in pf.EnumerateObject())
                {
                    if (p.Value.ValueKind != JsonValueKind.String) { diagnostics.Add(Diag("TYPE_MISMATCH", "paramsFrom values must be strings", basePointer + "/paramsFrom/" + p.Name, ruleId)); continue; }
                    var source = p.Value.GetString()!;
                    if (source is not ("aggregate.value" or "window.durationMs" or "window.withinMs" or "consecutive.count" or "facts.count" or "rule.id"))
                    {
                        diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported paramsFrom source '{source}'", basePointer + "/paramsFrom/" + p.Name, ruleId));
                    }
                    else paramsFrom[p.Name] = source;
                }
            }
        }
        var cooldownMs = GetLong(emit, "cooldownMs") ?? 0;
        if (root.TryGetProperty("cooldown", out var cd))
        {
            if (cd.ValueKind == JsonValueKind.Number && cd.TryGetInt64(out var numericCooldown)) cooldownMs = numericCooldown;
            else if (cd.ValueKind == JsonValueKind.Object)
            {
                foreach (var p in cd.EnumerateObject()) if (!CooldownKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported cooldown keyword '{p.Name}'", pointer + "/cooldown/" + p.Name, ruleId));
                cooldownMs = GetLong(cd, "durationMs") ?? cooldownMs;
                if (GetBool(cd, "perGroup") == false) diagnostics.Add(Diag("INVALID_EMIT", "cooldown.perGroup=false is not supported in v1", pointer + "/cooldown/perGroup", ruleId));
            }
            else diagnostics.Add(Diag("TYPE_MISMATCH", "cooldown must be number or object", pointer + "/cooldown", ruleId));
        }
        if (cooldownMs < 0) diagnostics.Add(Diag("INVALID_EMIT", "cooldownMs must be >= 0", basePointer + "/cooldownMs", ruleId));
        return new RuleEmitSpec
        {
            Severity = severity,
            MessageCode = messageCode ?? string.Empty,
            TemplateId = templateId,
            TemplateRevision = GetString(emit, "templateRevision") ?? "1.0.0",
            TypedParams = paramsMap,
            ParamsFrom = paramsFrom,
            Effect = effect,
            ReasonCode = reasonCode,
            CooldownMs = cooldownMs
        };
    }

    private static RuleLimitsSpec CompileLimits(JsonElement root, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        if (!root.TryGetProperty("limits", out var limits)) return new RuleLimitsSpec();
        if (limits.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", "limits must be an object", pointer + "/limits", ruleId));
            return new RuleLimitsSpec();
        }
        foreach (var p in limits.EnumerateObject()) if (!LimitKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported limit '{p.Name}'", pointer + "/limits/" + p.Name, ruleId));
        var maxFacts = GetLong(limits, "maxFactsPerWindow");
        var maxDepth = GetLong(limits, "maxDepth");
        var maxGroups = GetLong(limits, "maxGroups");
        var maxFindings = GetLong(limits, "maxFindingsPerEval");
        if (maxFacts is not null && (maxFacts < 1 || maxFacts > RuleLimits.MaxFactsPerWindow)) diagnostics.Add(Diag("LIMIT_EXCEEDED", $"maxFactsPerWindow must be in [1,{RuleLimits.MaxFactsPerWindow}]", pointer + "/limits/maxFactsPerWindow", ruleId));
        if (maxDepth is not null && (maxDepth < 1 || maxDepth > RuleLimits.MaxDepth)) diagnostics.Add(Diag("LIMIT_EXCEEDED", $"maxDepth must be in [1,{RuleLimits.MaxDepth}]", pointer + "/limits/maxDepth", ruleId));
        if (maxGroups is not null && (maxGroups < 1 || maxGroups > RuleLimits.MaxGroupsRuleLimit)) diagnostics.Add(Diag("LIMIT_EXCEEDED", $"maxGroups must be in [1,{RuleLimits.MaxGroupsRuleLimit}]", pointer + "/limits/maxGroups", ruleId));
        if (maxFindings is not null && (maxFindings < 1 || maxFindings > RuleLimits.MaxFindingsPerEval)) diagnostics.Add(Diag("LIMIT_EXCEEDED", $"maxFindingsPerEval must be in [1,{RuleLimits.MaxFindingsPerEval}]", pointer + "/limits/maxFindingsPerEval", ruleId));
        return new RuleLimitsSpec
        {
            MaxFactsPerWindow = (int)(maxFacts ?? RuleLimits.MaxFactsPerWindow),
            MaxDepth = (int)(maxDepth ?? RuleLimits.MaxDepth),
            MaxGroups = (int)(maxGroups ?? RuleLimits.MaxGroups),
            MaxFindingsPerEval = (int)(maxFindings ?? RuleLimits.MaxFindingsPerEval)
        };
    }

    private static UnknownBehavior ParseOnUnknown(JsonElement root, RuleEmitSpec emit, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        var raw = GetString(root, "onUnknown");
        if (raw is not null)
        {
            return raw.ToLowerInvariant() switch
            {
                "deny" => UnknownBehavior.Deny,
                "warn" => UnknownBehavior.Warn,
                "not_evaluated" or "not-evaluated" => UnknownBehavior.NotEvaluated,
                _ => Report(diagnostics, "INVALID_ENUM", $"unsupported onUnknown '{raw}'", pointer + "/onUnknown", ruleId)
            };
        }
        return emit.Effect == "deny" ? UnknownBehavior.Deny : UnknownBehavior.NotEvaluated;
    }

    private static UnknownBehavior Report(List<RuleDiagnostic> diagnostics, string code, string message, string pointer, string? ruleId)
    {
        diagnostics.Add(Diag(code, message, pointer, ruleId));
        return UnknownBehavior.NotEvaluated;
    }

    private static RuleWindowSpec CompileWindowContract(JsonElement element, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        if (element.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("INVALID_WINDOW", "window must be an object", pointer, ruleId));
            return new RuleWindowSpec();
        }
        foreach (var p in element.EnumerateObject()) if (!WindowKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported window keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        var select = GetString(element, "select") ?? "atMs";
        if (select is not ("atMs" or "recordedAtMs" or "feedSeq")) diagnostics.Add(Diag("INVALID_WINDOW", $"unsupported window.select '{select}'", pointer + "/select", ruleId));
        var ms = GetLong(element, "ms");
        var seqSpan = GetLong(element, "seqSpan");
        if (ms is null && seqSpan is null) diagnostics.Add(Diag("INVALID_WINDOW", "window requires ms or seqSpan", pointer, ruleId));
        if (ms is not null && (ms < 1 || ms > RuleLimits.MaxWindowMs)) diagnostics.Add(Diag("INVALID_WINDOW", $"window.ms must be in [1,{RuleLimits.MaxWindowMs}]", pointer + "/ms", ruleId));
        if (seqSpan is not null && (seqSpan < 1 || seqSpan > RuleLimits.MaxSeqSpan)) diagnostics.Add(Diag("INVALID_WINDOW", $"window.seqSpan must be in [1,{RuleLimits.MaxSeqSpan}]", pointer + "/seqSpan", ruleId));
        return new RuleWindowSpec { Select = select, Ms = ms, SeqSpan = seqSpan, Present = ms is not null || seqSpan is not null };
    }

    private static RuleEmitSpec CompileEmitContract(JsonElement root, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        if (!root.TryGetProperty("emit", out var emit) || emit.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("MISSING_REQUIRED", "emit is required and must be an object", pointer + "/emit", ruleId));
            return new RuleEmitSpec();
        }
        foreach (var p in emit.EnumerateObject()) if (!EmitKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported emit keyword '{p.Name}'", pointer + "/emit/" + p.Name, ruleId));
        var severity = GetString(emit, "severity") ?? string.Empty;
        if (severity is not ("info" or "low" or "medium" or "high" or "critical")) diagnostics.Add(Diag("INVALID_ENUM", $"unsupported emit.severity '{severity}'", pointer + "/emit/severity", ruleId));
        var messageCode = GetString(emit, "messageCode") ?? string.Empty;
        if (messageCode.Length == 0) diagnostics.Add(Diag("MISSING_REQUIRED", "emit.messageCode is required", pointer + "/emit/messageCode", ruleId));
        else if (!MessageCodePattern.IsMatch(messageCode)) diagnostics.Add(Diag("INVALID_EMIT", "emit.messageCode must match ^[A-Z][A-Z0-9_]{1,63}$", pointer + "/emit/messageCode", ruleId));
        var templateId = GetString(emit, "templateId") ?? string.Empty;
        if (templateId.Length == 0) diagnostics.Add(Diag("MISSING_REQUIRED", "emit.templateId is required", pointer + "/emit/templateId", ruleId));
        else if (!TemplateIdPattern.IsMatch(templateId)) diagnostics.Add(Diag("INVALID_EMIT", "emit.templateId has invalid format", pointer + "/emit/templateId", ruleId));
        var effect = GetString(emit, "effect") ?? "audit";
        if (effect is not ("deny" or "warn" or "remind" or "audit")) diagnostics.Add(Diag("INVALID_ENUM", $"unsupported emit.effect '{effect}'", pointer + "/emit/effect", ruleId));
        var paramsMap = new Dictionary<string, RuleValue>(StringComparer.Ordinal);
        if (emit.TryGetProperty("params", out var prm))
        {
            if (prm.ValueKind != JsonValueKind.Object) diagnostics.Add(Diag("TYPE_MISMATCH", "emit.params must be an object", pointer + "/emit/params", ruleId));
            else foreach (var pair in prm.EnumerateObject())
            {
                if (pair.Value.ValueKind is JsonValueKind.Object or JsonValueKind.Array)
                {
                    diagnostics.Add(Diag("TYPE_MISMATCH", "emit.params values must be scalar Const", pointer + "/emit/params/" + pair.Name, ruleId));
                    continue;
                }
                if (pair.Value.ValueKind == JsonValueKind.String && (pair.Value.GetString() ?? string.Empty).Length > RuleLimits.MaxStringLength)
                {
                    diagnostics.Add(Diag("LIMIT_EXCEEDED", "emit.params string exceeds 256 chars", pointer + "/emit/params/" + pair.Name, ruleId));
                    continue;
                }
                paramsMap[pair.Name] = RuleValue.FromJson(pair.Value);
            }
        }
        var cooldownMs = GetLong(emit, "cooldownMs") ?? 0;
        if (cooldownMs < 0 || cooldownMs > 86_400_000) diagnostics.Add(Diag("INVALID_EMIT", "cooldownMs must be in [0,86400000]", pointer + "/emit/cooldownMs", ruleId));
        return new RuleEmitSpec
        {
            Severity = severity,
            MessageCode = messageCode,
            TemplateId = templateId,
            TemplateRevision = "1.0.0",
            TypedParams = paramsMap,
            Effect = effect,
            ReasonCode = effect == "deny" ? messageCode : null,
            CooldownMs = cooldownMs
        };
    }

    private static RuleLimitsSpec CompileLimitsContract(JsonElement root, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        if (!root.TryGetProperty("limits", out var limits)) return new RuleLimitsSpec();
        if (limits.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", "limits must be an object", pointer + "/limits", ruleId));
            return new RuleLimitsSpec();
        }
        foreach (var p in limits.EnumerateObject()) if (!LimitKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported limit '{p.Name}'", pointer + "/limits/" + p.Name, ruleId));
        var maxFacts = GetLong(limits, "maxFactsPerWindow");
        var maxDepth = GetLong(limits, "maxDepth");
        var maxGroups = GetLong(limits, "maxGroups");
        var maxFindings = GetLong(limits, "maxFindingsPerEval");
        var maxNodes = GetLong(limits, "maxNodes");
        if (maxFacts is not null && (maxFacts < 1 || maxFacts > RuleLimits.MaxFactsPerWindow)) diagnostics.Add(Diag("LIMIT_EXCEEDED", $"maxFactsPerWindow must be in [1,{RuleLimits.MaxFactsPerWindow}]", pointer + "/limits/maxFactsPerWindow", ruleId));
        if (maxDepth is not null && (maxDepth < 1 || maxDepth > RuleLimits.MaxDepth)) diagnostics.Add(Diag("LIMIT_EXCEEDED", $"maxDepth must be in [1,{RuleLimits.MaxDepth}]", pointer + "/limits/maxDepth", ruleId));
        if (maxGroups is not null && (maxGroups < 1 || maxGroups > RuleLimits.MaxGroupsRuleLimit)) diagnostics.Add(Diag("LIMIT_EXCEEDED", $"maxGroups must be in [1,{RuleLimits.MaxGroupsRuleLimit}]", pointer + "/limits/maxGroups", ruleId));
        if (maxFindings is not null && (maxFindings < 1 || maxFindings > RuleLimits.MaxFindingsPerEval)) diagnostics.Add(Diag("LIMIT_EXCEEDED", $"maxFindingsPerEval must be in [1,{RuleLimits.MaxFindingsPerEval}]", pointer + "/limits/maxFindingsPerEval", ruleId));
        if (maxNodes is not null && (maxNodes < 1 || maxNodes > RuleLimits.MaxNodes)) diagnostics.Add(Diag("LIMIT_EXCEEDED", $"maxNodes must be in [1,{RuleLimits.MaxNodes}]", pointer + "/limits/maxNodes", ruleId));
        return new RuleLimitsSpec
        {
            MaxFactsPerWindow = (int)(maxFacts ?? RuleLimits.MaxFactsPerWindow),
            MaxDepth = (int)(maxDepth ?? RuleLimits.MaxDepth),
            MaxGroups = (int)(maxGroups ?? RuleLimits.MaxGroups),
            MaxFindingsPerEval = (int)(maxFindings ?? RuleLimits.MaxFindingsPerEval),
            MaxNodes = (int)(maxNodes ?? RuleLimits.MaxNodes)
        };
    }

    private static UnknownBehavior CompileFallback(JsonElement root, RuleEmitSpec emit, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        string? onMissing = null;
        string? onError = null;
        if (root.TryGetProperty("fallback", out var fallback))
        {
            if (fallback.ValueKind != JsonValueKind.Object) diagnostics.Add(Diag("TYPE_MISMATCH", "fallback must be an object", pointer + "/fallback", ruleId));
            else
            {
                foreach (var p in fallback.EnumerateObject())
                {
                    if (!FallbackKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported fallback keyword '{p.Name}'", pointer + "/fallback/" + p.Name, ruleId));
                }
                onMissing = GetString(fallback, "onMissingFields");
                onError = GetString(fallback, "onError");
                if (onMissing is not null && onMissing is not ("not_evaluated" or "warn")) diagnostics.Add(Diag("INVALID_ENUM", $"unsupported onMissingFields '{onMissing}'", pointer + "/fallback/onMissingFields", ruleId));
                if (onError is not null && onError is not ("fail_closed" or "observe" or "audit_only")) diagnostics.Add(Diag("INVALID_ENUM", $"unsupported onError '{onError}'", pointer + "/fallback/onError", ruleId));
            }
        }
        if (emit.Effect == "deny" || onError == "fail_closed") return UnknownBehavior.Deny;
        if (onMissing == "warn") return UnknownBehavior.Warn;
        return UnknownBehavior.NotEvaluated;
    }

    private static RuleNode? CompileNode(JsonElement node, string? defaultFact, string pointer, int depth, string? elementParent, ref int nodeCount, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        if (depth > RuleLimits.MaxDepth)
        {
            diagnostics.Add(Diag("LIMIT_EXCEEDED", $"AST depth exceeds {RuleLimits.MaxDepth}", pointer, ruleId));
            return null;
        }
        nodeCount++;
        if (nodeCount > RuleLimits.MaxNodes)
        {
            if (nodeCount == RuleLimits.MaxNodes + 1) diagnostics.Add(Diag("LIMIT_EXCEEDED", $"AST node count exceeds {RuleLimits.MaxNodes}", pointer, ruleId));
            return null;
        }
        if (node.ValueKind == JsonValueKind.True) return new BoolNode(true);
        if (node.ValueKind == JsonValueKind.False) return new BoolNode(false);
        if (node.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("INVALID_NODE", "when node must be an object or boolean", pointer, ruleId));
            return null;
        }
        RejectForbidden(node, pointer, diagnostics, ruleId);
        if (node.TryGetProperty("op", out _))
        {
            diagnostics.Add(Diag("FORBIDDEN_NODE", "legacy op/args nodes are not part of the closed v1 AST", pointer + "/op", ruleId));
            return null;
        }
        if (node.TryGetProperty("compare", out var compare)) return CompileCompareContract(node, compare, defaultFact, pointer, diagnostics, ruleId);
        if (node.TryGetProperty("inSet", out var inSet)) return CompileInSetContract(node, inSet, defaultFact, pointer, diagnostics, ruleId);
        if (node.TryGetProperty("exists", out var exists)) return CompileExistsContract(node, exists, defaultFact, pointer, diagnostics, ruleId);
        if (node.TryGetProperty("count", out var count)) return CompileCountContract(node, count, defaultFact, pointer, depth, elementParent, ref nodeCount, diagnostics, ruleId);
        if (node.TryGetProperty("aggregate", out var aggregate)) return CompileAggregateContract(node, aggregate, defaultFact, pointer, diagnostics, ruleId);
        if (node.TryGetProperty("consecutive", out var consecutive)) return CompileConsecutiveContract(node, consecutive, defaultFact, pointer, diagnostics, ruleId);
        if (node.TryGetProperty("all", out var all)) return CompileAllAny(node, all, isAll: true, defaultFact, pointer, depth, elementParent, ref nodeCount, diagnostics, ruleId);
        if (node.TryGetProperty("any", out var any)) return CompileAllAny(node, any, isAll: false, defaultFact, pointer, depth, elementParent, ref nodeCount, diagnostics, ruleId);
        if (node.TryGetProperty("not", out var not)) return CompileNot(node, not, defaultFact, pointer, depth, elementParent, ref nodeCount, diagnostics, ruleId);
        if (node.TryGetProperty("eventType", out var et)) return CompileEventType(node, et, pointer, diagnostics, ruleId);
        diagnostics.Add(Diag("UNKNOWN_OPERATOR", "node requires a supported closed AST constructor (all/any/not/compare/inSet/exists/count/aggregate/consecutive/eventType)", pointer, ruleId));
        return null;
    }

    private static RuleNode? CompileAllAny(JsonElement node, JsonElement children, bool isAll, string? defaultFact, string pointer, int depth, string? elementParent, ref int nodeCount, List<RuleDiagnostic> diagnostics, string? ruleId, bool isOpForm = false)
    {
        var allowed = isOpForm ? new HashSet<string>(StringComparer.Ordinal) { "op", "args" } : new HashSet<string>(StringComparer.Ordinal) { isAll ? "all" : "any" };
        foreach (var p in node.EnumerateObject()) if (!allowed.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported { (isAll ? "all" : "any") } keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        if (children.ValueKind != JsonValueKind.Array || children.GetArrayLength() == 0)
        {
            diagnostics.Add(Diag("INVALID_ARITY", $"{ (isAll ? "all" : "any") } requires a non-empty array", pointer, ruleId));
            return null;
        }
        if (children.GetArrayLength() > 16)
        {
            diagnostics.Add(Diag("LIMIT_EXCEEDED", "logical node supports at most 16 children", pointer, ruleId));
            return null;
        }
        var fact = GetString(node, "fact") ?? defaultFact;
        var compiled = new List<RuleNode>();
        foreach (var child in children.EnumerateArray())
        {
            var c = CompileNode(child, fact, pointer, depth + 1, elementParent, ref nodeCount, diagnostics, ruleId);
            if (c is not null) compiled.Add(c);
        }
        return compiled.Count == 0 ? null : isAll ? new AndNode(compiled) : new OrNode(compiled);
    }

    private static RuleNode? CompileNot(JsonElement node, JsonElement child, string? defaultFact, string pointer, int depth, string? elementParent, ref int nodeCount, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        foreach (var p in node.EnumerateObject())
        {
            if (p.Name is not ("not" or "op")) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported not keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        }
        var c = CompileNode(child, defaultFact, pointer + "/not", depth + 1, elementParent, ref nodeCount, diagnostics, ruleId);
        return c is null ? null : new NotNode(c);
    }

    private static RuleNode? CompileConst(JsonElement node, JsonElement c, string pointer, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        if (c.ValueKind is JsonValueKind.True or JsonValueKind.False) return new BoolNode(c.GetBoolean());
        diagnostics.Add(Diag("TYPE_MISMATCH", "const must be boolean", pointer + "/const", ruleId));
        return null;
    }

    private static RuleNode? CompileEventType(JsonElement node, JsonElement et, string pointer, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        foreach (var p in node.EnumerateObject()) if (p.Name is not ("eventType")) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported eventType keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        if (et.ValueKind != JsonValueKind.String) { diagnostics.Add(Diag("TYPE_MISMATCH", "eventType must be a string", pointer, ruleId)); return null; }
        return new EventTypeNode(ValidateFactType(et.GetString()!, pointer, diagnostics, ruleId));
    }

    private static RuleNode? CompileCompactField(JsonElement node, JsonElement fieldElement, string? defaultFact, string pointer, int depth, string? elementParent, ref int nodeCount, List<RuleDiagnostic> diagnostics, string? ruleId, bool opForm = false)
    {
        if (fieldElement.ValueKind != JsonValueKind.String) { diagnostics.Add(Diag("TYPE_MISMATCH", "field must be a string", pointer + "/field", ruleId)); return null; }
        var field = fieldElement.GetString()!;
        var fact = GetString(node, "fact") ?? defaultFact;
        if (elementParent is null && fact is null)
        {
            diagnostics.Add(Diag("FACT_REQUIRED", "field node requires fact when scope has multiple fact types", pointer, ruleId));
            return null;
        }
        FieldDescriptor? descriptor = null;
        if (elementParent is not null)
        {
            if (!FieldRegistry.TryGetElementField(elementParent, field, out descriptor))
            {
                diagnostics.Add(Diag("UNKNOWN_FIELD", $"unknown element field '{field}' in {elementParent}", pointer + "/field", ruleId, available: ElementFields(elementParent)));
                return null;
            }
        }
        else
        {
            if (!FieldRegistry.TryGet(fact!, field, out descriptor))
            {
                diagnostics.Add(Diag("UNKNOWN_FIELD", $"unknown field '{field}' for {fact}", pointer + "/field", ruleId, available: FieldRegistry.AvailableFields(fact!)));
                return null;
            }
        }
        var comparatorKey = node.EnumerateObject().Select(p => p.Name).FirstOrDefault(k => k is "eq" or "neq" or "gt" or "gte" or "lt" or "lte" or "in" or "notIn" or "exists" or "contains" or "intersects" or "forAll");
        if (comparatorKey is null)
        {
            if (node.TryGetProperty("field", out _) && node.EnumerateObject().All(p => p.Name is "field" or "fact")) return new FieldNode(fact ?? "", field);
            diagnostics.Add(Diag("UNKNOWN_OPERATOR", $"field node '{field}' has no supported comparator", pointer, ruleId));
            return null;
        }
        var synthetic = BuildSyntheticOperator(node, comparatorKey, field, fact);
        return CompileOperatorNode(synthetic, synthetic.TryGetProperty("op", out var op) ? op.GetString()! : "eq", fact, pointer, depth, elementParent, ref nodeCount, diagnostics, ruleId);
    }

    private static JsonElement BuildSyntheticOperator(JsonElement node, string key, string field, string? fact)
    {
        var buffer = new MemoryStream();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteString("op", key switch { "eq" => "eq", "neq" => "neq", "gt" => "gt", "gte" => "gte", "lt" => "lt", "lte" => "lte", "in" => "in", "notIn" => "notIn", "exists" => "exists", "contains" => "contains", "intersects" => "intersects", "forAll" => "forAll", _ => key });
            writer.WriteString("field", field);
            if (fact is not null) writer.WriteString("fact", fact);
            foreach (var p in node.EnumerateObject())
            {
                if (p.Name is "field" or "fact" or "eq" or "neq" or "gt" or "gte" or "lt" or "lte" or "in" or "notIn" or "exists" or "contains" or "intersects" or "forAll") continue;
                if (p.Name is "in" or "intersects") { writer.WritePropertyName("values"); p.Value.WriteTo(writer); continue; }
                if (p.Name == "exists") { writer.WritePropertyName("value"); p.Value.WriteTo(writer); continue; }
                p.Value.WriteTo(writer);
            }
            if (key is "eq" or "neq" or "gt" or "gte" or "lt" or "lte" && node.TryGetProperty(key, out var scalar))
            {
                writer.WritePropertyName("value");
                scalar.WriteTo(writer);
            }
            if (key is "in" or "notIn")
            {
                var inline = node.TryGetProperty(key, out var v) ? v : default;
                if (inline.ValueKind == JsonValueKind.Array)
                {
                    writer.WritePropertyName("values");
                    inline.WriteTo(writer);
                }
                else if (inline.ValueKind != JsonValueKind.Undefined)
                {
                    writer.WritePropertyName("values");
                    writer.WriteStartArray(); inline.WriteTo(writer); writer.WriteEndArray();
                }
            }
            if (key == "contains" && node.TryGetProperty("contains", out var cv)) { writer.WritePropertyName("value"); cv.WriteTo(writer); }
            if (key == "intersects" && node.TryGetProperty("intersects", out var iv)) { writer.WritePropertyName("values"); iv.WriteTo(writer); }
            if (key == "exists" && node.TryGetProperty("exists", out var ev)) { writer.WritePropertyName("value"); ev.WriteTo(writer); }
            if (key == "forAll" && node.TryGetProperty("forAll", out var fv)) { writer.WritePropertyName("where"); fv.WriteTo(writer); }
            if (node.TryGetProperty("where", out var where)) { writer.WritePropertyName("where"); where.WriteTo(writer); }
            if (node.TryGetProperty("value", out var value) && (key is "eq" or "neq" or "gt" or "gte" or "lt" or "lte")) { writer.WritePropertyName("value"); value.WriteTo(writer); }
            if (node.TryGetProperty("threshold", out var threshold)) { writer.WritePropertyName("threshold"); threshold.WriteTo(writer); }
            if (node.TryGetProperty("unit", out var unit)) { writer.WritePropertyName("unit"); unit.WriteTo(writer); }
            writer.WriteEndObject();
        }
        using var doc = JsonDocument.Parse(buffer.ToArray());
        return doc.RootElement.Clone();
    }

    private static RuleNode? CompileOperatorNode(JsonElement node, string rawOp, string? defaultFact, string pointer, int depth, string? elementParent, ref int nodeCount, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        var op = rawOp switch { "notIn" => "notIn", "not_in" => "notIn", "forAll" => "forAll", "for_all" => "forAll", "distinctCount" => "distinctCount", "distinct_count" => "distinctCount", _ => rawOp };
        var allowed = new HashSet<string>(StringComparer.Ordinal) { "op" };
        if (op is "eq" or "neq" or "gt" or "gte" or "lt" or "lte")
        {
            allowed.UnionWith(new[] { "fact", "field", "value" });
            foreach (var p in node.EnumerateObject()) if (!allowed.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported keyword '{p.Name}' in {op}", pointer + "/" + p.Name, ruleId));
            var field = ResolveField(node, defaultFact, out var fact, pointer, ruleId, diagnostics);
            if (field is null) return null;
            if (fact is null && elementParent is null) { diagnostics.Add(Diag("FACT_REQUIRED", $"{op} requires fact", pointer + "/fact", ruleId)); return null; }
            var descriptor = BindField(fact, field, elementParent, pointer + "/field", ruleId, diagnostics);
            if (descriptor is null) return null;
            if (!node.TryGetProperty("value", out var v)) { diagnostics.Add(Diag("MISSING_REQUIRED", $"{op} requires value", pointer + "/value", ruleId)); return null; }
            var literal = RuleValue.FromJson(v);
            if (!ValidateLiteral(descriptor, literal, op, pointer + "/value", ruleId, diagnostics)) return null;
            if ((op is "gt" or "gte" or "lt" or "lte") && literal.Kind != RuleValueKind.Number)
            {
                diagnostics.Add(Diag("TYPE_MISMATCH", $"{op} requires numeric literal", pointer + "/value", ruleId));
                return null;
            }
            return new CompareNode(fact ?? "", field, op, literal);
        }
        if (op is "in" or "notIn" or "intersects")
        {
            allowed.UnionWith(new[] { "fact", "field", "values" });
            foreach (var p in node.EnumerateObject()) if (!allowed.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported keyword '{p.Name}' in {op}", pointer + "/" + p.Name, ruleId));
            var field = ResolveField(node, defaultFact, out var fact, pointer, ruleId, diagnostics);
            if (field is null) return null;
            var descriptor = BindField(fact, field, elementParent, pointer + "/field", ruleId, diagnostics);
            if (descriptor is null) return null;
            if (!node.TryGetProperty("values", out var values) || values.ValueKind != JsonValueKind.Array)
            {
                diagnostics.Add(Diag("TYPE_MISMATCH", $"{op} requires values array", pointer + "/values", ruleId));
                return null;
            }
            if (values.GetArrayLength() == 0 || values.GetArrayLength() > RuleLimits.MaxArrayValues)
            {
                diagnostics.Add(Diag("LIMIT_EXCEEDED", $"values length must be in [1,{RuleLimits.MaxArrayValues}]", pointer + "/values", ruleId));
                return null;
            }
            if (op == "intersects" && !descriptor.IsCollection && descriptor.Type != FieldType.Array)
            {
                diagnostics.Add(Diag("TYPE_MISMATCH", "intersects requires an array field", pointer + "/field", ruleId));
                return null;
            }
            var literals = new List<RuleValue>();
            foreach (var item in values.EnumerateArray())
            {
                var literal = RuleValue.FromJson(item);
                if (!descriptor.IsCollection && descriptor.Type != FieldType.Array && !ValidateLiteral(descriptor, literal, op, pointer + "/values", ruleId, diagnostics)) return null;
                literals.Add(literal);
            }
            return op == "intersects" ? new IntersectsNode(fact ?? "", field, literals) : new InNode(fact ?? "", field, literals, op == "notIn");
        }
        if (op == "contains")
        {
            allowed.UnionWith(new[] { "fact", "field", "value" });
            foreach (var p in node.EnumerateObject()) if (!allowed.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported keyword '{p.Name}' in contains", pointer + "/" + p.Name, ruleId));
            var field = ResolveField(node, defaultFact, out var fact, pointer, ruleId, diagnostics);
            if (field is null) return null;
            var descriptor = BindField(fact, field, elementParent, pointer + "/field", ruleId, diagnostics);
            if (descriptor is null) return null;
            if (!descriptor.IsCollection && descriptor.Type != FieldType.Array) { diagnostics.Add(Diag("TYPE_MISMATCH", "contains requires an array field", pointer + "/field", ruleId)); return null; }
            if (!node.TryGetProperty("value", out var cv)) { diagnostics.Add(Diag("MISSING_REQUIRED", "contains requires value", pointer + "/value", ruleId)); return null; }
            return new ContainsNode(fact ?? "", field, RuleValue.FromJson(cv));
        }
        if (op is "exists" or "forAll")
        {
            allowed.UnionWith(new[] { "fact", "field", "where", "value" });
            foreach (var p in node.EnumerateObject()) if (!allowed.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported keyword '{p.Name}' in {op}", pointer + "/" + p.Name, ruleId));
            var field = ResolveField(node, defaultFact, out var fact, pointer, ruleId, diagnostics);
            if (field is null) return null;
            var descriptor = BindField(fact, field, elementParent, pointer + "/field", ruleId, diagnostics);
            if (descriptor is null) return null;
            if (!descriptor.IsCollection && descriptor.Type != FieldType.Array)
            {
                diagnostics.Add(Diag("TYPE_MISMATCH", $"{op} requires an array field", pointer + "/field", ruleId));
                return null;
            }
            RuleNode? where = null;
            if (node.TryGetProperty("where", out var whereElement))
            {
                where = CompileNode(whereElement, null, pointer + "/where", depth + 1, field.Split('.').Last(), ref nodeCount, diagnostics, ruleId);
                if (where is null) return null;
            }
            if (op == "forAll" && where is null) { diagnostics.Add(Diag("MISSING_REQUIRED", "forAll requires where", pointer + "/where", ruleId)); return null; }
            var expected = true;
            if (node.TryGetProperty("value", out var ev))
            {
                if (ev.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) { diagnostics.Add(Diag("TYPE_MISMATCH", $"{op}.value must be boolean", pointer + "/value", ruleId)); return null; }
                expected = ev.GetBoolean();
            }
            return op == "exists" ? new ExistsNode(fact ?? "", field, where, expected) : new ForAllNode(fact ?? "", field, where!);
        }
        if (AggregateOps.Contains(op))
        {
            allowed.UnionWith(new[] { "fact", "field", "threshold", "where", "unit" });
            foreach (var p in node.EnumerateObject()) if (!allowed.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported keyword '{p.Name}' in {op}", pointer + "/" + p.Name, ruleId));
            var fact = GetString(node, "fact") ?? defaultFact;
            if (fact is null) { diagnostics.Add(Diag("FACT_REQUIRED", $"{op} requires fact", pointer + "/fact", ruleId)); return null; }
            if (!FieldRegistry.FactTypes.Contains(fact)) { diagnostics.Add(Diag("UNKNOWN_FACT_TYPE", $"unknown fact type '{fact}'", pointer + "/fact", ruleId)); return null; }
            var aggregateOp = op == "consecutive" ? AggregateOperation.Consecutive : ParseAggregateOp(op);
            var thresholdElement = node.TryGetProperty("threshold", out var th) ? th : default;
            if (thresholdElement.ValueKind == JsonValueKind.Undefined) { diagnostics.Add(Diag("MISSING_REQUIRED", $"{op} requires threshold", pointer + "/threshold", ruleId)); return null; }
            var threshold = ParseThreshold(thresholdElement, pointer + "/threshold", ruleId, diagnostics);
            if (threshold is null) return null;
            string? aggField = GetString(node, "field");
            if (aggField is not null)
            {
                var desc = BindField(fact, aggField, null, pointer + "/field", ruleId, diagnostics);
                if (desc is null) return null;
            }
            RuleNode? where = null;
            if (node.TryGetProperty("where", out var wh))
            {
                where = CompileNode(wh, fact, pointer + "/where", depth + 1, null, ref nodeCount, diagnostics, ruleId);
                if (where is null) return null;
            }
            var spec = new AggregateSpec { Operation = aggregateOp, Field = aggField, Comparator = threshold.Value.Comparator, Threshold = threshold.Value.Value, Unit = threshold.Value.Unit ?? GetString(node, "unit"), Where = where, RequiredConsecutive = aggregateOp == AggregateOperation.Consecutive ? ToInt(threshold.Value.Value) : null };
            return new AggregateNode(fact, spec, where);
        }
        diagnostics.Add(Diag("UNKNOWN_OPERATOR", $"unsupported operator '{rawOp}'", pointer + "/op", ruleId));
        return null;
    }

    private static RuleNode? CompileCompareContract(JsonElement node, JsonElement compare, string? defaultFact, string pointer, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        foreach (var p in node.EnumerateObject()) if (p.Name != "compare") diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported compare keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        if (compare.ValueKind != JsonValueKind.Object) { diagnostics.Add(Diag("TYPE_MISMATCH", "compare must be an object", pointer + "/compare", ruleId)); return null; }
        foreach (var p in compare.EnumerateObject()) if (p.Name is not ("field" or "op" or "value")) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported compare keyword '{p.Name}'", pointer + "/compare/" + p.Name, ruleId));
        if (defaultFact is null) { diagnostics.Add(Diag("FACT_REQUIRED", "compare requires a single-fact scope", pointer + "/compare", ruleId)); return null; }
        var field = GetString(compare, "field");
        if (field is null) { diagnostics.Add(Diag("MISSING_REQUIRED", "compare.field is required", pointer + "/compare/field", ruleId)); return null; }
        field = NormalizeS2Field(defaultFact, field);
        var descriptor = BindField(defaultFact, field, null, pointer + "/compare/field", ruleId, diagnostics);
        if (descriptor is null) return null;
        var rawOp = GetString(compare, "op");
        var op = rawOp switch { "ne" => "neq", "eq" or "neq" or "gt" or "gte" or "lt" or "lte" or "contains" or "startsWith" or "endsWith" or "in" => rawOp, _ => null };
        if (op is null) { diagnostics.Add(Diag("UNKNOWN_OPERATOR", $"unsupported compare op '{rawOp}'", pointer + "/compare/op", ruleId)); return null; }
        if (!compare.TryGetProperty("value", out var valueElement)) { diagnostics.Add(Diag("MISSING_REQUIRED", "compare.value is required", pointer + "/compare/value", ruleId)); return null; }
        var literal = RuleValue.FromJson(valueElement);
        if (op is "contains" or "startsWith" or "endsWith")
        {
            if (descriptor.Type is not (FieldType.String or FieldType.Enum) || literal.Kind != RuleValueKind.String)
            {
                diagnostics.Add(Diag("TYPE_MISMATCH", $"{op} requires string/Enum field and string literal", pointer + "/compare", ruleId));
                return null;
            }
            if ((literal.StringValue ?? string.Empty).Length > RuleLimits.MaxStringLength)
            {
                diagnostics.Add(Diag("LIMIT_EXCEEDED", "string literal exceeds 256 chars", pointer + "/compare/value", ruleId));
                return null;
            }
        }
        else if (op == "in")
        {
            if (literal.Kind is RuleValueKind.Array or RuleValueKind.Object or RuleValueKind.Missing)
            {
                diagnostics.Add(Diag("TYPE_MISMATCH", "compare.in literal must be scalar Const", pointer + "/compare/value", ruleId));
                return null;
            }
        }
        else if (!ValidateLiteral(descriptor, literal, op, pointer + "/compare/value", ruleId, diagnostics)) return null;
        if ((op is "gt" or "gte" or "lt" or "lte") && literal.Kind != RuleValueKind.Number)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", $"{op} requires numeric literal", pointer + "/compare/value", ruleId));
            return null;
        }
        return new CompareNode(defaultFact, field, op, literal);
    }

    private static RuleNode? CompileInSetContract(JsonElement node, JsonElement inSet, string? defaultFact, string pointer, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        foreach (var p in node.EnumerateObject()) if (p.Name != "inSet") diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported inSet keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        if (inSet.ValueKind != JsonValueKind.Object) { diagnostics.Add(Diag("TYPE_MISMATCH", "inSet must be an object", pointer + "/inSet", ruleId)); return null; }
        foreach (var p in inSet.EnumerateObject()) if (p.Name is not ("field" or "values")) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported inSet keyword '{p.Name}'", pointer + "/inSet/" + p.Name, ruleId));
        if (defaultFact is null) { diagnostics.Add(Diag("FACT_REQUIRED", "inSet requires a single-fact scope", pointer + "/inSet", ruleId)); return null; }
        var field = GetString(inSet, "field");
        if (field is null) { diagnostics.Add(Diag("MISSING_REQUIRED", "inSet.field is required", pointer + "/inSet/field", ruleId)); return null; }
        field = NormalizeS2Field(defaultFact, field);
        var descriptor = BindField(defaultFact, field, null, pointer + "/inSet/field", ruleId, diagnostics);
        if (descriptor is null) return null;
        if (!inSet.TryGetProperty("values", out var values) || values.ValueKind != JsonValueKind.Array) { diagnostics.Add(Diag("TYPE_MISMATCH", "inSet.values must be an array", pointer + "/inSet/values", ruleId)); return null; }
        if (values.GetArrayLength() < 1 || values.GetArrayLength() > RuleLimits.MaxArrayValues) { diagnostics.Add(Diag("LIMIT_EXCEEDED", $"inSet.values length must be in [1,{RuleLimits.MaxArrayValues}]", pointer + "/inSet/values", ruleId)); return null; }
        var literals = new List<RuleValue>();
        foreach (var item in values.EnumerateArray())
        {
            if (item.ValueKind is JsonValueKind.Object or JsonValueKind.Array) { diagnostics.Add(Diag("TYPE_MISMATCH", "inSet values must be scalar Const", pointer + "/inSet/values", ruleId)); return null; }
            var literal = RuleValue.FromJson(item);
            if (!ValidateLiteral(descriptor, literal, "eq", pointer + "/inSet/values", ruleId, diagnostics)) return null;
            literals.Add(literal);
        }
        return new InNode(defaultFact, field, literals, false);
    }

    private static RuleNode? CompileExistsContract(JsonElement node, JsonElement exists, string? defaultFact, string pointer, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        foreach (var p in node.EnumerateObject()) if (p.Name != "exists") diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported exists keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        if (exists.ValueKind != JsonValueKind.Object) { diagnostics.Add(Diag("TYPE_MISMATCH", "exists must be an object", pointer + "/exists", ruleId)); return null; }
        foreach (var p in exists.EnumerateObject()) if (p.Name != "field") diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported exists keyword '{p.Name}'", pointer + "/exists/" + p.Name, ruleId));
        if (defaultFact is null) { diagnostics.Add(Diag("FACT_REQUIRED", "exists requires a single-fact scope", pointer + "/exists", ruleId)); return null; }
        var field = GetString(exists, "field");
        if (field is null) { diagnostics.Add(Diag("MISSING_REQUIRED", "exists.field is required", pointer + "/exists/field", ruleId)); return null; }
        if (BindField(defaultFact, field, null, pointer + "/exists/field", ruleId, diagnostics) is null) return null;
        return new ExistsNode(defaultFact, field, null, true);
    }

    private static RuleNode? CompileCountContract(JsonElement node, JsonElement count, string? defaultFact, string pointer, int depth, string? elementParent, ref int nodeCount, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        foreach (var p in node.EnumerateObject()) if (p.Name != "count") diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported count keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        if (count.ValueKind != JsonValueKind.Object) { diagnostics.Add(Diag("TYPE_MISMATCH", "count must be an object", pointer + "/count", ruleId)); return null; }
        foreach (var p in count.EnumerateObject()) if (p.Name is not ("field" or "where" or "op" or "value")) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported count keyword '{p.Name}'", pointer + "/count/" + p.Name, ruleId));
        if (defaultFact is null) { diagnostics.Add(Diag("FACT_REQUIRED", "count requires a single-fact scope", pointer + "/count", ruleId)); return null; }
        var field = GetString(count, "field");
        if (field is not null && BindField(defaultFact, field, null, pointer + "/count/field", ruleId, diagnostics) is null) return null;
        var rawOp = GetString(count, "op");
        var op = NormalizeCompareOp(rawOp);
        if (op is null) { diagnostics.Add(Diag("UNKNOWN_OPERATOR", $"unsupported count op '{rawOp}'", pointer + "/count/op", ruleId)); return null; }
        var value = GetLong(count, "value");
        if (value is null || value < 0 || value > 100000) { diagnostics.Add(Diag("INVALID_AGGREGATE", "count.value must be an integer in [0,100000]", pointer + "/count/value", ruleId)); return null; }
        RuleNode? where = null;
        if (count.TryGetProperty("where", out var whereElement))
        {
            where = CompileNode(whereElement, defaultFact, pointer + "/count/where", depth + 1, elementParent, ref nodeCount, diagnostics, ruleId);
            if (where is null) return null;
        }
        return new CountNode(defaultFact, field, where, op, value.Value);
    }

    private static RuleNode? CompileAggregateContract(JsonElement node, JsonElement aggregate, string? defaultFact, string pointer, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        foreach (var p in node.EnumerateObject()) if (p.Name != "aggregate") diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported aggregate keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        if (aggregate.ValueKind != JsonValueKind.Object) { diagnostics.Add(Diag("TYPE_MISMATCH", "aggregate must be an object", pointer + "/aggregate", ruleId)); return null; }
        foreach (var p in aggregate.EnumerateObject()) if (p.Name is not ("fn" or "field" or "groupBy" or "op" or "value")) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported aggregate keyword '{p.Name}'", pointer + "/aggregate/" + p.Name, ruleId));
        if (defaultFact is null) { diagnostics.Add(Diag("FACT_REQUIRED", "aggregate requires a single-fact scope", pointer + "/aggregate", ruleId)); return null; }
        var fn = GetString(aggregate, "fn");
        if (fn is not ("count" or "sum" or "avg" or "min" or "max")) { diagnostics.Add(Diag("INVALID_AGGREGATE", $"unsupported aggregate fn '{fn}'", pointer + "/aggregate/fn", ruleId)); return null; }
        var field = GetString(aggregate, "field");
        if (fn != "count" && field is null) { diagnostics.Add(Diag("MISSING_REQUIRED", $"aggregate {fn} requires field", pointer + "/aggregate/field", ruleId)); return null; }
        if (field is not null)
        {
            var desc = BindField(defaultFact, field, null, pointer + "/aggregate/field", ruleId, diagnostics);
            if (desc is null) return null;
            if (fn != "count" && desc.Type is not (FieldType.Int64 or FieldType.Number)) { diagnostics.Add(Diag("TYPE_MISMATCH", $"aggregate {fn} requires numeric field", pointer + "/aggregate/field", ruleId)); return null; }
        }
        var groupBy = new List<string>();
        if (aggregate.TryGetProperty("groupBy", out var gb))
        {
            if (gb.ValueKind != JsonValueKind.Array) { diagnostics.Add(Diag("TYPE_MISMATCH", "aggregate.groupBy must be an array", pointer + "/aggregate/groupBy", ruleId)); return null; }
            foreach (var item in gb.EnumerateArray())
            {
                var f = item.ValueKind == JsonValueKind.String ? item.GetString() : null;
                if (f is null) { diagnostics.Add(Diag("TYPE_MISMATCH", "aggregate.groupBy items must be strings", pointer + "/aggregate/groupBy", ruleId)); return null; }
                if (BindField(defaultFact, f, null, pointer + "/aggregate/groupBy", ruleId, diagnostics) is null) return null;
                groupBy.Add(f);
            }
            if (groupBy.Count > 8) { diagnostics.Add(Diag("LIMIT_EXCEEDED", "aggregate.groupBy supports at most 8 fields", pointer + "/aggregate/groupBy", ruleId)); return null; }
        }
        var rawOp = GetString(aggregate, "op");
        var op = NormalizeCompareOp(rawOp);
        if (op is null) { diagnostics.Add(Diag("UNKNOWN_OPERATOR", $"unsupported aggregate op '{rawOp}'", pointer + "/aggregate/op", ruleId)); return null; }
        if (!aggregate.TryGetProperty("value", out var valueElement) || valueElement.ValueKind != JsonValueKind.Number) { diagnostics.Add(Diag("TYPE_MISMATCH", "aggregate.value must be a number", pointer + "/aggregate/value", ruleId)); return null; }
        return new AggregateExprNode(defaultFact, fn, field, groupBy, op, valueElement.GetDecimal());
    }

    private static RuleNode? CompileConsecutiveContract(JsonElement node, JsonElement consecutive, string? defaultFact, string pointer, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        foreach (var p in node.EnumerateObject()) if (p.Name != "consecutive") diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported consecutive keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        if (consecutive.ValueKind != JsonValueKind.Object) { diagnostics.Add(Diag("TYPE_MISMATCH", "consecutive must be an object", pointer + "/consecutive", ruleId)); return null; }
        foreach (var p in consecutive.EnumerateObject()) if (p.Name is not ("field" or "equals" or "count")) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported consecutive keyword '{p.Name}'", pointer + "/consecutive/" + p.Name, ruleId));
        if (defaultFact is null) { diagnostics.Add(Diag("FACT_REQUIRED", "consecutive requires a single-fact scope", pointer + "/consecutive", ruleId)); return null; }
        var field = GetString(consecutive, "field");
        if (field is null) { diagnostics.Add(Diag("MISSING_REQUIRED", "consecutive.field is required", pointer + "/consecutive/field", ruleId)); return null; }
        var descriptor = BindField(defaultFact, field, null, pointer + "/consecutive/field", ruleId, diagnostics);
        if (descriptor is null) return null;
        RuleValue? equals = null;
        if (consecutive.TryGetProperty("equals", out var eq))
        {
            equals = RuleValue.FromJson(eq);
            if (!ValidateLiteral(descriptor, equals, "eq", pointer + "/consecutive/equals", ruleId, diagnostics)) return null;
        }
        var count = GetLong(consecutive, "count");
        if (count is null || count < 2 || count > 1000) { diagnostics.Add(Diag("INVALID_AGGREGATE", "consecutive.count must be in [2,1000]", pointer + "/consecutive/count", ruleId)); return null; }
        return new ConsecutiveNode(defaultFact, field, equals, (int)count.Value);
    }

    private static string? NormalizeCompareOp(string? op)
    {
        return op switch
        {
            "eq" or "gt" or "gte" or "lt" or "lte" or "contains" or "startsWith" or "endsWith" or "in" => op,
            "ne" => "neq",
            _ => null
        };
    }

    private static AggregateSpec? CompileAggregate(JsonElement element, string? defaultFact, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        if (element.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", "aggregate must be an object", pointer, ruleId));
            return null;
        }
        foreach (var p in element.EnumerateObject()) if (!AggregateKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported aggregate keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        var opText = GetString(element, "op") ?? GetString(element, "operation");
        if (opText is null || !AggregateOps.Contains(opText)) { diagnostics.Add(Diag("INVALID_AGGREGATE", $"unsupported aggregate op '{opText}'", pointer + "/op", ruleId)); return null; }
        var op = opText == "consecutive" ? AggregateOperation.Consecutive : ParseAggregateOp(opText);
        var fact = defaultFact ?? FieldRegistry.FactTypes.First();
        var field = GetString(element, "field") ?? GetString(element, "distinctField");
        if (field is not null)
        {
            var desc = BindField(fact, field, null, pointer + "/field", ruleId, diagnostics);
            if (desc is null) return null;
            if (op is not (AggregateOperation.Count or AggregateOperation.Consecutive or AggregateOperation.DistinctCount) && desc.Type is not (FieldType.Int64 or FieldType.Number))
            {
                diagnostics.Add(Diag("TYPE_MISMATCH", $"aggregate {opText} requires a numeric field", pointer + "/field", ruleId));
                return null;
            }
        }
        else if (op is AggregateOperation.Sum or AggregateOperation.Avg or AggregateOperation.Min or AggregateOperation.Max or AggregateOperation.DistinctCount)
        {
            diagnostics.Add(Diag("MISSING_REQUIRED", $"aggregate {opText} requires field", pointer + "/field", ruleId));
            return null;
        }
        if (!element.TryGetProperty("threshold", out var thresholdElement))
        {
            diagnostics.Add(Diag("MISSING_REQUIRED", "aggregate requires threshold", pointer + "/threshold", ruleId));
            return null;
        }
        var threshold = ParseThreshold(thresholdElement, pointer + "/threshold", ruleId, diagnostics);
        if (threshold is null) return null;
        RuleNode? where = null;
        if (element.TryGetProperty("where", out var wh))
        {
            var count = 0;
            where = CompileNode(wh, fact, pointer + "/where", 1, null, ref count, diagnostics, ruleId);
            if (where is null) return null;
        }
        if (op == AggregateOperation.Consecutive && threshold.Value.Value.Kind != RuleValueKind.Number)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", "consecutive threshold must be numeric", pointer + "/threshold/value", ruleId));
            return null;
        }
        return new AggregateSpec { Operation = op, Field = field, Comparator = threshold.Value.Comparator, Threshold = threshold.Value.Value, Unit = threshold.Value.Unit ?? GetString(element, "unit"), Where = where, RequiredConsecutive = op == AggregateOperation.Consecutive ? ToInt(threshold.Value.Value) : null };
    }

    private static AggregateSpec? CompileConsecutive(JsonElement element, string? defaultFact, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        if (element.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", "consecutive must be an object", pointer, ruleId));
            return null;
        }
        foreach (var p in element.EnumerateObject()) if (!ConsecutiveKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported consecutive keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        var count = GetLong(element, "count");
        RuleValue threshold;
        if (count is not null) threshold = RuleValue.From(count.Value);
        else if (element.TryGetProperty("threshold", out var tv))
        {
            if (tv.ValueKind == JsonValueKind.Number) threshold = RuleValue.FromJson(tv);
            else
            {
                var t = ParseThreshold(tv, pointer + "/threshold", ruleId, diagnostics);
                if (t is null) return null;
                threshold = t.Value.Value;
            }
        }
        else { diagnostics.Add(Diag("MISSING_REQUIRED", "consecutive requires count/threshold", pointer, ruleId)); return null; }
        if (threshold.Kind != RuleValueKind.Number || threshold.NumberValue < 1) { diagnostics.Add(Diag("INVALID_AGGREGATE", "consecutive threshold must be >= 1", pointer, ruleId)); return null; }
        string? field = GetString(element, "field");
        if (field is not null)
        {
            var desc = BindField(defaultFact ?? FieldRegistry.FactTypes.First(), field, null, pointer + "/field", ruleId, diagnostics);
            if (desc is null) return null;
        }
        RuleNode? where = null;
        if (element.TryGetProperty("where", out var wh))
        {
            var c = 0;
            where = CompileNode(wh, defaultFact, pointer + "/where", 1, null, ref c, diagnostics, ruleId);
        }
        return new AggregateSpec { Operation = AggregateOperation.Consecutive, Field = field, Comparator = "gte", Threshold = threshold, Unit = "count", Where = where, RequiredConsecutive = ToInt(threshold) };
    }

    private static (string Comparator, RuleValue Value, string? Unit)? ParseThreshold(JsonElement element, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        if (element.ValueKind == JsonValueKind.Number)
        {
            return ("gte", RuleValue.FromJson(element), null);
        }
        if (element.ValueKind != JsonValueKind.Object)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", "threshold must be a number or object", pointer, ruleId));
            return null;
        }
        foreach (var p in element.EnumerateObject()) if (!ThresholdKeys.Contains(p.Name)) diagnostics.Add(Diag("UNSUPPORTED_KEYWORD", $"unsupported threshold keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        var cmp = GetString(element, "op") ?? "gte";
        if (!CompareOps.Contains(cmp)) { diagnostics.Add(Diag("INVALID_AGGREGATE", $"unsupported threshold op '{cmp}'", pointer + "/op", ruleId)); return null; }
        if (!element.TryGetProperty("value", out var value)) { diagnostics.Add(Diag("MISSING_REQUIRED", "threshold requires value", pointer + "/value", ruleId)); return null; }
        var literal = RuleValue.FromJson(value);
        if (literal.Kind != RuleValueKind.Number) { diagnostics.Add(Diag("TYPE_MISMATCH", "threshold value must be numeric", pointer + "/value", ruleId)); return null; }
        return (cmp, literal, GetString(element, "unit") ?? (GetBool(element, "bp") == true ? "bp" : null));
    }

    private static AggregateOperation ParseAggregateOp(string op) => op switch
    {
        "count" => AggregateOperation.Count,
        "sum" => AggregateOperation.Sum,
        "avg" => AggregateOperation.Avg,
        "min" => AggregateOperation.Min,
        "max" => AggregateOperation.Max,
        "distinctCount" or "distinct_count" => AggregateOperation.DistinctCount,
        "consecutive" => AggregateOperation.Consecutive,
        _ => AggregateOperation.None
    };

    private static FieldDescriptor? BindField(string? factType, string field, string? elementParent, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        if (elementParent is null && TryBindS2Field(factType, field, out var s2Descriptor)) return s2Descriptor;
        if (!S0Contract.IsRuleFieldAllowed(field))
        {
            diagnostics.Add(Diag("UNKNOWN_FIELD", $"field '{field}' is not in the S0 closed Field allowlist", pointer, ruleId, "Field regex from contracts/audit/v1/rules/rule.schema.json"));
            return null;
        }
        if (elementParent is not null)
        {
            if (FieldRegistry.TryGetElementField(elementParent, field, out var elementDescriptor)) return elementDescriptor;
            diagnostics.Add(Diag("UNKNOWN_FIELD", $"unknown element field '{field}' in {elementParent}", pointer, ruleId, available: ElementFields(elementParent)));
            return null;
        }
        if (factType is null)
        {
            diagnostics.Add(Diag("FACT_REQUIRED", "field requires fact", pointer, ruleId));
            return null;
        }
        if (!FieldRegistry.TryGet(factType, field, out var descriptor))
        {
            if (!TrySynthesizeContractField(factType, field, out descriptor))
            {
                diagnostics.Add(Diag("UNKNOWN_FIELD", $"unknown field '{field}' for {factType}", pointer, ruleId, available: FieldRegistry.AvailableFields(factType)));
                return null;
            }
        }
        return descriptor;
    }

    private static bool TrySynthesizeContractField(string factType, string field, out FieldDescriptor descriptor)
    {
        descriptor = null!;
        if (field.StartsWith("payload.", StringComparison.Ordinal))
        {
            descriptor = new FieldDescriptor(factType, field, FieldType.Json, Description: "S0 contract payload field");
            return true;
        }
        if (field.StartsWith("contextFlags.", StringComparison.Ordinal))
        {
            var isBool = field is "contextFlags.coop" or "contextFlags.coopEnabled" or "contextFlags.commanderEnabled";
            descriptor = new FieldDescriptor(factType, field, isBool ? FieldType.Bool : FieldType.Json, Nullable: true, Description: "S0 contract contextFlags field");
            return true;
        }
        var kind = field switch
        {
            "toolCategory" => FieldType.Enum,
            "outcome" => FieldType.Enum,
            "phase" => FieldType.Enum,
            "sourceKind" => FieldType.Enum,
            "authoritySeq" or "leaderEpoch" => FieldType.Int64,
            "eventType" or "type" or "toolName" or "role" or "teamId" or "sessionId" or "turnId" or "commandId" or "decisionId" or "policyOutcome" or "actor.kind" or "actor.id" or "actor.role" => FieldType.String,
            _ => FieldType.Json
        };
        IReadOnlySet<string>? enums = field switch
        {
            "toolCategory" => AuditVocabulary.ToolCategories,
            "outcome" => AuditVocabulary.ToolOutcomes,
            "phase" => AuditVocabulary.ToolPhases,
            "sourceKind" => AuditVocabulary.SourceKinds,
            _ => null
        };
        descriptor = new FieldDescriptor(factType, field, kind, Nullable: true, EnumValues: enums, Description: "S0 contract field");
        return true;
    }

    private static string[] ElementFields(string parent)
    {
        var names = new List<string>();
        foreach (var field in new[] { "name", "value", "policyRevision", "extractorVersion", "redacted", "taskId", "kind", "isWorkNode", "status", "settled", "delayed", "blocked", "agent", "executor.kind", "executor.who", "executor.present", "memberId", "role", "running" })
        {
            if (FieldRegistry.TryGetElementField(parent, field, out _)) names.Add(field);
        }
        return names.ToArray();
    }

    private static bool ValidateLiteral(FieldDescriptor descriptor, RuleValue literal, string op, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        if (literal.Kind == RuleValueKind.Missing)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", "literal cannot be missing", pointer, ruleId));
            return false;
        }
        if (literal.Kind == RuleValueKind.Null)
        {
            if (!descriptor.Nullable && op is not ("neq" or "notIn"))
            {
                diagnostics.Add(Diag("TYPE_MISMATCH", $"field '{descriptor.Path}' is not nullable", pointer, ruleId));
                return false;
            }
            return true;
        }
        if (descriptor.IsCollection || descriptor.Type == FieldType.Array)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", $"field '{descriptor.Path}' is an array; use exists/forAll/contains/intersects/in", pointer, ruleId));
            return false;
        }
        var ok = descriptor.Type switch
        {
            FieldType.String => literal.Kind == RuleValueKind.String,
            FieldType.Enum => literal.Kind == RuleValueKind.String && (descriptor.EnumValues is null || descriptor.EnumValues.Contains(literal.StringValue ?? string.Empty)),
            FieldType.Int64 or FieldType.Number => literal.Kind == RuleValueKind.Number,
            FieldType.Bool => literal.Kind == RuleValueKind.Bool,
            FieldType.Json => literal.Kind is RuleValueKind.String or RuleValueKind.Number or RuleValueKind.Bool or RuleValueKind.Array or RuleValueKind.Object,
            _ => false
        };
        if (!ok)
        {
            diagnostics.Add(Diag("TYPE_MISMATCH", $"literal type {literal.Kind} is incompatible with field '{descriptor.Path}' ({descriptor.Type})", pointer, ruleId, descriptor.Type.ToString(), literal.Kind.ToString()));
            return false;
        }
        return true;
    }

    private static void ValidateField(string factType, string field, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics, bool allowMultiFact)
    {
        if (factType == nameof(DiscussionFact) && IsS2DiscussionField(field)) return;
        if (!S0Contract.IsRuleFieldAllowed(field))
        {
            diagnostics.Add(Diag("UNKNOWN_FIELD", $"field '{field}' is not in the S0 closed Field allowlist", pointer, ruleId));
            return;
        }
        // S0 contract validation is by the closed Field regex above; fact-specific absence is fail-closed at evaluation (Unknown -> not_evaluated).
    }

    private static readonly HashSet<string> S2DiscussionFields = new(StringComparer.Ordinal)
    {
        "discussion.available", "discussion.hasActiveRound", "discussion.total", "discussion.pending", "discussion.awaitingLeader", "discussion.round", "discussion.revision", "discussion.status"
    };

    private static bool IsS2DiscussionField(string field) => S2DiscussionFields.Contains(field);

    private static string NormalizeS2Field(string? factType, string field) =>
        factType == nameof(DiscussionFact) && field.StartsWith("DiscussionFact.", StringComparison.Ordinal) ? field["DiscussionFact.".Length..] : field;

    private static bool TryBindS2Field(string? factType, string field, out FieldDescriptor descriptor)
    {
        descriptor = null!;
        field = NormalizeS2Field(factType, field);
        if (factType != nameof(DiscussionFact) || !S2DiscussionFields.Contains(field)) return false;
        var baseField = field["discussion.".Length..];
        if (!FieldRegistry.TryGet(nameof(DiscussionFact), baseField, out var baseDescriptor)) return false;
        descriptor = baseDescriptor with { Path = field };
        return true;
    }

    private static (string? Fact, string? EmbeddedField) ResolveFactField(string? defaultFact, string? fact, string field)
    {
        if (fact is not null && fact.Contains('.', StringComparison.Ordinal))
        {
            var prefix = fact[..fact.IndexOf('.')];
            if (FieldRegistry.FactTypes.Contains(prefix)) return (prefix, fact[(prefix.Length + 1)..]);
        }
        if (fact is not null) return (fact, null);
        if (field.StartsWith("ToolCallFact.", StringComparison.Ordinal) || field.StartsWith("AuthorityContextFact.", StringComparison.Ordinal) || field.StartsWith("DecisionRecord.", StringComparison.Ordinal) ||
            field.StartsWith("TurnFact.", StringComparison.Ordinal) || field.StartsWith("SessionFact.", StringComparison.Ordinal) || field.StartsWith("BoardFact.", StringComparison.Ordinal) ||
            field.StartsWith("TeamRosterFact.", StringComparison.Ordinal) || field.StartsWith("PatrolFact.", StringComparison.Ordinal) || field.StartsWith("DiscussionFact.", StringComparison.Ordinal) || field.StartsWith("DomainFact.", StringComparison.Ordinal))
        {
            var prefix = field[..field.IndexOf('.')];
            if (FieldRegistry.FactTypes.Contains(prefix)) return (prefix, field[(prefix.Length + 1)..]);
        }
        return (defaultFact, null);
    }

    private static string? ResolveField(JsonElement node, string? defaultFact, out string? fact, string pointer, string? ruleId, List<RuleDiagnostic> diagnostics)
    {
        var rawFact = GetString(node, "fact");
        var field = GetString(node, "field");
        fact = rawFact;
        if (field is null && rawFact is not null && rawFact.Contains('.', StringComparison.Ordinal))
        {
            var (f, embedded) = ResolveFactField(defaultFact, rawFact, string.Empty);
            if (embedded is not null)
            {
                fact = f;
                field = embedded;
            }
        }
        if (field is not null)
        {
            var (f, embedded) = ResolveFactField(defaultFact, rawFact, field);
            fact = f;
            if (embedded is not null) field = embedded;
        }
        if (string.IsNullOrEmpty(field))
        {
            diagnostics.Add(Diag("MISSING_REQUIRED", "operator requires field", pointer + "/field", ruleId));
            return null;
        }
        return field;
    }

    private static string ValidateFactType(string type, string pointer, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        if (!FieldRegistry.FactTypes.Contains(type))
        {
            diagnostics.Add(Diag("UNKNOWN_FACT_TYPE", $"unknown fact type '{type}'", pointer, ruleId, available: FieldRegistry.FactTypes.ToArray()));
        }
        return type;
    }

    private static void RejectForbidden(JsonElement node, string pointer, List<RuleDiagnostic> diagnostics, string? ruleId)
    {
        foreach (var p in node.EnumerateObject())
        {
            if (ForbiddenKeys.Contains(p.Name)) diagnostics.Add(Diag("FORBIDDEN_NODE", $"forbidden keyword '{p.Name}'", pointer + "/" + p.Name, ruleId));
        }
    }

    private static void AddStrings(JsonElement element, List<string> target)
    {
        if (element.ValueKind == JsonValueKind.String) target.Add(element.GetString()!);
        else if (element.ValueKind == JsonValueKind.Array) foreach (var item in element.EnumerateArray()) if (item.ValueKind == JsonValueKind.String) target.Add(item.GetString()!);
    }

    private static void AddOrderBy(JsonElement element, List<RuleOrderBy> target)
    {
        if (element.ValueKind == JsonValueKind.String) target.Add(new RuleOrderBy { Field = element.GetString()! });
        else if (element.ValueKind == JsonValueKind.Array) foreach (var item in element.EnumerateArray()) AddOrderBy(item, target);
        else if (element.ValueKind == JsonValueKind.Object)
        {
            var field = GetString(element, "field");
            if (field is not null) target.Add(new RuleOrderBy { Field = field, Descending = string.Equals(GetString(element, "direction"), "desc", StringComparison.OrdinalIgnoreCase) || GetBool(element, "desc") == true });
        }
    }

    private static int DepthOf(RuleNode node) => node switch
    {
        AndNode a => 1 + (a.Children.Count == 0 ? 0 : a.Children.Max(DepthOf)),
        OrNode o => 1 + (o.Children.Count == 0 ? 0 : o.Children.Max(DepthOf)),
        NotNode n => 1 + DepthOf(n.Child),
        ExistsNode e => 1 + (e.Where is null ? 0 : DepthOf(e.Where)),
        ForAllNode f => 1 + DepthOf(f.Where),
        AggregateNode g => 1 + (g.Where is null ? 0 : DepthOf(g.Where)),
        _ => 1
    };

    private static int NodeCountOf(RuleNode node) => node switch
    {
        AndNode a => 1 + a.Children.Sum(NodeCountOf),
        OrNode o => 1 + o.Children.Sum(NodeCountOf),
        NotNode n => 1 + NodeCountOf(n.Child),
        ExistsNode e => 1 + (e.Where is null ? 0 : NodeCountOf(e.Where)),
        ForAllNode f => 1 + NodeCountOf(f.Where),
        AggregateNode g => 1 + (g.Where is null ? 0 : NodeCountOf(g.Where)),
        CountNode c => 1 + (c.Where is null ? 0 : NodeCountOf(c.Where)),
        _ => 1
    };

    private static int ToInt(RuleValue value) => value.Kind == RuleValueKind.Number ? (int)Math.Clamp(value.NumberValue, 0, int.MaxValue) : 0;

    private static string? GetString(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var value)) return null;
        return value.ValueKind switch
        {
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => value.GetRawText(),
            _ => null
        };
    }

    private static string? GetStringOrNumber(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var value)) return null;
        return value.ValueKind switch
        {
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => value.GetRawText(),
            _ => null
        };
    }

    private static long? GetLong(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.Number) return null;
        return value.TryGetInt64(out var l) ? l : null;
    }

    private static bool? GetBool(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var value)) return null;
        return value.ValueKind switch { JsonValueKind.True => true, JsonValueKind.False => false, _ => null };
    }

    private static RuleDiagnostic Diag(string code, string message, string pointer, string? ruleId = null, string? expected = null, string? actual = null, IReadOnlyList<string>? available = null)
    {
        return new RuleDiagnostic { Code = code, Message = message, Pointer = pointer, RuleId = ruleId, Expected = expected, Actual = actual, Available = available };
    }
}

public sealed class RuleRegistry
{
    private readonly object gate = new();
    private readonly Dictionary<string, RuleSetSnapshot> cache = new(StringComparer.Ordinal);
    private readonly List<string> history = new();
    public RuleSetSnapshot? Active { get; private set; }
    public IReadOnlyList<RuleDiagnostic> LastDiagnostics { get; private set; } = Array.Empty<RuleDiagnostic>();
    public IReadOnlyList<string> History { get { lock (gate) return history.ToArray(); } }
    public IReadOnlyCollection<string> CachedRevisions { get { lock (gate) return cache.Keys.ToArray(); } }

    public RuleCompileResult TryPublish(string revision, IEnumerable<string> ruleJson)
    {
        var result = RuleSetCompiler.Compile(revision, ruleJson);
        lock (gate)
        {
            if (!result.Ok || result.Snapshot is null)
            {
                LastDiagnostics = result.Diagnostics;
                return result;
            }
            cache[revision] = result.Snapshot;
            Active = result.Snapshot;
            LastDiagnostics = Array.Empty<RuleDiagnostic>();
            history.Add(revision);
            return result;
        }
    }

    public RuleCompileResult RollbackAs(string newRevision, string targetRevision)
    {
        RuleSetSnapshot target;
        lock (gate)
        {
            if (!cache.TryGetValue(targetRevision, out target!))
            {
                var missing = new[] { new RuleDiagnostic { Code = "UNKNOWN_REVISION", Message = $"revision '{targetRevision}' is not cached", Pointer = "/revision" } };
                LastDiagnostics = missing;
                return new RuleCompileResult { Diagnostics = missing };
            }
        }
        return TryPublish(newRevision, target.SourceRules);
    }

    public bool TryActivate(string revision)
    {
        lock (gate)
        {
            if (!cache.TryGetValue(revision, out var snapshot)) return false;
            Active = snapshot;
            if (!history.Contains(revision, StringComparer.Ordinal)) history.Add(revision);
            return true;
        }
    }
}
