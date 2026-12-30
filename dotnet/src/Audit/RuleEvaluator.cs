using System.Globalization;
using System.Text.Json;

namespace DshMossTeam.Audit;

public enum Truth
{
    False,
    True,
    Unknown
}

public sealed record NodeEvaluation(Truth Truth, IReadOnlyList<string> MissingFields);

public sealed record RuleEvaluationOutcome(bool Hit, Truth Truth, string? GroupKey, decimal? Measured, AggregateOperation Aggregate, IReadOnlyList<FactBase> Evidence, IReadOnlyList<string> MissingFields, string? DiagnosticCode, string? Message, FindingWindow? Window)
{
    public static RuleEvaluationOutcome NotEvaluated(string? groupKey, IEnumerable<string> missing, string code, string message, FindingWindow? window = null)
        => new(false, Truth.Unknown, groupKey, null, AggregateOperation.None, Array.Empty<FactBase>(), missing.Distinct(StringComparer.Ordinal).ToArray(), code, message, window);
}

public static class RuleEvaluator
{
    public static RuleEvaluationResult Evaluate(RuleSetSnapshot rules, FactsSnapshot facts, TimeProviderSnapshot? time = null, EvaluationAuthority? authority = null, RuleStateSnapshot? state = null, EvaluationOptions? options = null, AuthorityContextFact? explicitAuthority = null)
    {
        var nowMs = time?.NowMs ?? (facts.HighWaterMs ?? Math.Max(facts.MaxOccurredAtMs, 0) + 1);
        var findings = new List<AuditFinding>();
        var shadowFindings = new List<AuditFinding>();
        var diagnostics = new List<RuleDiagnostic>();
        var counters = new EvaluationCounters();
        var next = new Dictionary<string, RuleStateEntry>(StringComparer.Ordinal);
        foreach (var pair in (state ?? RuleStateSnapshot.Empty).Entries)
        {
            var ruleId = pair.Key.Split('|', 2)[0];
            if (rules.ById.TryGetValue(ruleId, out var active) && pair.Value.RuleVersion == active.RuleVersion && (options?.PolicyRevision is null || pair.Value.PolicyRevision == options.PolicyRevision))
            {
                next[pair.Key] = pair.Value;
            }
        }
        var emittedOnline = 0;
        foreach (var rule in rules.Rules)
        {
            if (!rule.Enabled)
            {
                continue;
            }
            var ruleDiagnostics = new List<RuleDiagnostic>();
            var ruleCounters = new MutableCounters();
            var outcomes = EvaluateRuleCore(rule, facts, nowMs, authority, explicitAuthority, options ?? new EvaluationOptions(), ruleCounters, ruleDiagnostics);
            foreach (var outcome in outcomes)
            {
                var evidenceIds = outcome.Evidence.Select(f => string.IsNullOrWhiteSpace(f.FactId) ? (f.EventId ?? string.Empty) : f.FactId).Where(x => x.Length > 0).Distinct(StringComparer.Ordinal).Take(64).ToArray();
                var first = outcome.Evidence.FirstOrDefault();
                var hit = outcome.Truth == Truth.True && outcome.Hit;
                var notEvaluated = outcome.Truth == Truth.Unknown || outcome.DiagnosticCode is "LIMIT_FACTS" or "SNAPSHOT_INCOMPLETE" or "LIMIT_GROUPS" or "LIMIT_FINDINGS";
                if (!hit && !notEvaluated)
                {
                    ruleCounters.NoHits++;
                    if ((options?.EmitNoHit ?? false) || false)
                    {
                        var noHit = BuildFinding(rule, facts, nowMs, options, outcome, "no_hit", "open", null, evidenceIds, first, null);
                        AddFinding(rule, noHit, false, findings, shadowFindings, ref emittedOnline, options, ruleCounters, ruleDiagnostics);
                    }
                    continue;
                }
                var verdict = hit ? "hit" : "not_evaluated";
                var status = hit ? "open" : "not-evaluated";
                string? suppression = null;
                RuleStateEntry? existingState = null;
                var stateKey = rule.RuleId + "|" + (outcome.GroupKey ?? string.Empty);
                if (hit && rule.Emit.CooldownMs > 0 && !rule.Shadow && next.TryGetValue(stateKey, out existingState) && existingState.RuleVersion == rule.RuleVersion && (options?.PolicyRevision is null || existingState.PolicyRevision == options.PolicyRevision))
                {
                    if (existingState.LastHitAtMs + rule.Emit.CooldownMs > nowMs)
                    {
                        suppression = "cooldown";
                        verdict = "suppressed";
                        status = "suppressed";
                        hit = false;
                        ruleCounters.Suppressed++;
                    }
                }
                var finding = BuildFinding(rule, facts, nowMs, options, outcome, verdict, status, suppression, evidenceIds, first, existingState);
                if (rule.Shadow)
                {
                    finding = finding with { Shadow = true, Verdict = verdict == "hit" ? "shadow_hit" : verdict, Status = "suppressed", Suppression = suppression ?? "shadow" };
                    ruleCounters.ShadowHits++;
                }
                else if (hit)
                {
                    ruleCounters.Hits++;
                    next[stateKey] = new RuleStateEntry { LastHitAtMs = nowMs, RuleVersion = rule.RuleVersion, PolicyRevision = options?.PolicyRevision ?? existingState?.PolicyRevision, LastFindingAtMs = nowMs };
                }
                else if (verdict == "not_evaluated")
                {
                    ruleCounters.NotEvaluated++;
                }
                AddFinding(rule, finding, rule.Shadow, findings, shadowFindings, ref emittedOnline, options, ruleCounters, ruleDiagnostics);
            }
            counters = counters with
            {
                RulesEvaluated = counters.RulesEvaluated + 1,
                FactsScanned = counters.FactsScanned + ruleCounters.FactsScanned,
                GroupsEvaluated = counters.GroupsEvaluated + ruleCounters.GroupsEvaluated,
                Hits = counters.Hits + ruleCounters.Hits,
                ShadowHits = counters.ShadowHits + ruleCounters.ShadowHits,
                NoHits = counters.NoHits + ruleCounters.NoHits,
                NotEvaluated = counters.NotEvaluated + ruleCounters.NotEvaluated,
                Suppressed = counters.Suppressed + ruleCounters.Suppressed,
                LimitReached = counters.LimitReached + ruleCounters.LimitReached,
                UnknownFields = counters.UnknownFields + ruleCounters.UnknownFields,
                RulesSkippedShadow = counters.RulesSkippedShadow + (rule.Shadow ? 1 : 0)
            };
            diagnostics.AddRange(ruleDiagnostics);
        }
        return new RuleEvaluationResult { Findings = findings, ShadowFindings = shadowFindings, NextState = new RuleStateSnapshot(next), Counters = counters, Diagnostics = diagnostics };
    }

    public static RuleEvaluationResult EvaluateRule(CompiledRule rule, FactsSnapshot facts, TimeProviderSnapshot? time = null, EvaluationAuthority? authority = null, RuleStateSnapshot? state = null, EvaluationOptions? options = null, AuthorityContextFact? explicitAuthority = null)
    {
        var snapshot = new RuleSetSnapshot("single-rule", rule.SourceHash, new[] { rule });
        return Evaluate(snapshot, facts, time, authority, state, options, explicitAuthority);
    }

    public static IReadOnlyList<AuditFinding> EvaluateFindings(FactsSnapshot factsSnapshot, CompiledRule rule, RuleSetSnapshot policySnapshot, TimeProviderSnapshot? window = null, EvaluationAuthority? authority = null)
    {
        var active = policySnapshot.ById.TryGetValue(rule.RuleId, out var bound) ? bound : rule;
        return Evaluate(new RuleSetSnapshot(policySnapshot.Revision, policySnapshot.SourceHash, new[] { active }), factsSnapshot, window, authority).Findings;
    }

    private static List<RuleEvaluationOutcome> EvaluateRuleCore(CompiledRule rule, FactsSnapshot snapshot, long nowMs, EvaluationAuthority? injectedAuthority, AuthorityContextFact? explicitAuthority, EvaluationOptions options, MutableCounters counters, List<RuleDiagnostic> diagnostics)
    {
        var outcomes = new List<RuleEvaluationOutcome>();
        if (snapshot.Incomplete && !options.AllowIncompleteSnapshot)
        {
            outcomes.Add(RuleEvaluationOutcome.NotEvaluated(string.Empty, Array.Empty<string>(), "SNAPSHOT_INCOMPLETE", "facts snapshot is incomplete, has gaps, conflicts, or validation errors"));
            diagnostics.Add(new RuleDiagnostic { Code = "SNAPSHOT_INCOMPLETE", Message = "snapshot incomplete/conflicts/validation errors; rule not_evaluated", Pointer = "/" + rule.RuleId, RuleId = rule.RuleId });
            return outcomes;
        }
        var scoped = snapshot.Facts.Where(f => rule.Scope.FactTypes.Contains(f.Type, StringComparer.Ordinal)).ToArray();
        var scopedFacts = new List<FactBase>();
        foreach (var fact in scoped)
        {
            var auth = AuthorityProjector.Resolve(snapshot, explicitAuthority, injectedAuthority, fact.TeamId ?? snapshot.TeamId, fact.SessionId);
            if (MatchesScope(rule.Scope, fact, auth))
            {
                scopedFacts.Add(fact);
                counters.FactsScanned++;
            }
        }
        if (scopedFacts.Count == 0)
        {
            if (rule.Aggregate is { Operation: AggregateOperation.Count or AggregateOperation.Sum } && rule.Window is { Present: true })
            {
                outcomes.AddRange(EvaluateGroup(rule, snapshot, Array.Empty<FactBase>(), string.Empty, nowMs, injectedAuthority, explicitAuthority, options, counters, diagnostics));
            }
            return outcomes;
        }
        var groups = new Dictionary<string, List<FactBase>>(StringComparer.Ordinal);
        var missingGroupFields = new HashSet<string>(StringComparer.Ordinal);
        foreach (var fact in scopedFacts)
        {
            var auth = AuthorityProjector.Resolve(snapshot, explicitAuthority, injectedAuthority, fact.TeamId ?? snapshot.TeamId, fact.SessionId);
            var ctx = new EvalContext(fact, scopedFacts, snapshot.Facts, auth, snapshot, nowMs);
            var parts = new List<string>();
            foreach (var field in rule.GroupBy)
            {
                var value = FactFieldAccessor.Get(fact, field, ctx);
                if (value.Kind is RuleValueKind.Missing)
                {
                    missingGroupFields.Add(field);
                    parts.Add(field + "=<missing>");
                }
                else if (value.Kind is RuleValueKind.Null)
                {
                    missingGroupFields.Add(field);
                    parts.Add(field + "=<null>");
                }
                else parts.Add(field + "=" + value.ToCanonicalString());
            }
            var key = string.Join(";", parts);
            if (!groups.TryGetValue(key, out var list))
            {
                if (groups.Count >= Math.Min(rule.Limits.MaxGroups, options.MaxFactsPerWindow > 0 ? rule.Limits.MaxGroups : rule.Limits.MaxGroups))
                {
                    outcomes.Add(RuleEvaluationOutcome.NotEvaluated(string.Empty, Array.Empty<string>(), "LIMIT_GROUPS", $"group cardinality exceeds {rule.Limits.MaxGroups}"));
                    counters.LimitReached++;
                    diagnostics.Add(new RuleDiagnostic { Code = "LIMIT_GROUPS", Message = "group cardinality limit reached", Pointer = "/" + rule.RuleId + "/groupBy", RuleId = rule.RuleId });
                    return outcomes;
                }
                list = new List<FactBase>();
                groups[key] = list;
            }
            list.Add(fact);
        }
        if (missingGroupFields.Count > 0)
        {
            outcomes.Add(RuleEvaluationOutcome.NotEvaluated(string.Empty, missingGroupFields.Select(f => "groupBy:" + f), "MISSING_GROUP_FIELD", "groupBy field is missing or null"));
            counters.UnknownFields += missingGroupFields.Count;
            diagnostics.Add(new RuleDiagnostic { Code = "NOT_EVALUATED_MISSING_FIELD", Message = "missing groupBy field", Pointer = "/" + rule.RuleId + "/groupBy", RuleId = rule.RuleId, Expected = "non-null field", Actual = string.Join(",", missingGroupFields) });
            return outcomes;
        }
        foreach (var group in groups.OrderBy(g => g.Key, StringComparer.Ordinal))
        {
            var groupOutcomes = EvaluateGroup(rule, snapshot, group.Value, group.Key, nowMs, injectedAuthority, explicitAuthority, options, counters, diagnostics);
            outcomes.AddRange(groupOutcomes);
            if (outcomes.Count > rule.Limits.MaxFindingsPerEval)
            {
                outcomes.RemoveRange(rule.Limits.MaxFindingsPerEval, outcomes.Count - rule.Limits.MaxFindingsPerEval);
                counters.LimitReached++;
                diagnostics.Add(new RuleDiagnostic { Code = "LIMIT_FINDINGS", Message = "maxFindingsPerEval reached", Pointer = "/" + rule.RuleId, RuleId = rule.RuleId });
                break;
            }
        }
        return outcomes;
    }

    private static IEnumerable<RuleEvaluationOutcome> EvaluateGroup(CompiledRule rule, FactsSnapshot snapshot, IEnumerable<FactBase> groupInput, string groupKey, long nowMs, EvaluationAuthority? injectedAuthority, AuthorityContextFact? explicitAuthority, EvaluationOptions options, MutableCounters counters, List<RuleDiagnostic> diagnostics)
    {
        var groupFacts = groupInput.ToList();
        counters.GroupsEvaluated++;
        var auth = AuthorityProjector.Resolve(snapshot, explicitAuthority, injectedAuthority, snapshot.TeamId, groupFacts.FirstOrDefault()?.SessionId);
        var order = rule.OrderBy.Count > 0 ? rule.OrderBy : new[] { new RuleOrderBy { Field = "atMs" } };
        var sorted = groupFacts.OrderBy(f => f, Comparer<FactBase>.Create((a, b) => CompareFactsByOrder(a, b, order, snapshot, auth, nowMs))).ToList();
        var missingWindow = new HashSet<string>(StringComparer.Ordinal);
        List<FactBase> windowed;
        FindingWindow? findingWindow = null;
        if (rule.Window is { Present: true } window)
        {
            if (window.Ms is not null)
            {
                var fromMs = nowMs - window.Ms.Value;
                findingWindow = new FindingWindow { FromMs = fromMs, ToMs = nowMs, DurationMs = window.Ms, Select = window.Select, SeqSpan = window.SeqSpan };
                windowed = new List<FactBase>();
                foreach (var fact in sorted)
                {
                    var value = WindowValue(fact, window.Select, snapshot, auth, nowMs);
                    if (value is null)
                    {
                        missingWindow.Add(window.Select);
                        continue;
                    }
                    if (value.Value >= fromMs && value.Value < nowMs) windowed.Add(fact);
                }
            }
            else
            {
                var seqValues = new List<(FactBase Fact, long Seq)>();
                foreach (var fact in sorted)
                {
                    var value = WindowValue(fact, string.IsNullOrEmpty(window.Select) ? "feedSeq" : window.Select, snapshot, auth, nowMs);
                    if (value is null) missingWindow.Add("feedSeq");
                    else seqValues.Add((fact, value.Value));
                }
                if (seqValues.Count == 0)
                {
                    yield return RuleEvaluationOutcome.NotEvaluated(groupKey, missingWindow.Count == 0 ? new[] { "window" } : missingWindow, "MISSING_WINDOW_FIELD", "window select field is missing");
                    yield break;
                }
                var maxSeq = seqValues.Max(x => x.Seq);
                var span = window.SeqSpan ?? 1;
                var minExclusive = maxSeq - span;
                windowed = seqValues.Where(x => x.Seq > minExclusive && x.Seq <= maxSeq).Select(x => x.Fact).ToList();
                findingWindow = new FindingWindow { SeqSpan = span, Select = window.Select, ToMs = nowMs };
            }
            if (missingWindow.Count > 0)
            {
                counters.UnknownFields += missingWindow.Count;
                diagnostics.Add(new RuleDiagnostic { Code = "NOT_EVALUATED_MISSING_FIELD", Message = "window select field missing", Pointer = "/" + rule.RuleId + "/window", RuleId = rule.RuleId, Expected = window.Select, Actual = "missing" });
                yield return RuleEvaluationOutcome.NotEvaluated(groupKey, missingWindow, "MISSING_WINDOW_FIELD", "window select field missing or null", findingWindow);
                yield break;
            }
            var maxFacts = Math.Min(rule.Limits.MaxFactsPerWindow, options.MaxFactsPerWindow ?? RuleLimits.MaxFactsPerWindow);
            if (windowed.Count > maxFacts)
            {
                counters.LimitReached++;
                diagnostics.Add(new RuleDiagnostic { Code = "LIMIT_FACTS", Message = $"facts in window exceed {maxFacts}", Pointer = "/" + rule.RuleId + "/limits/maxFactsPerWindow", RuleId = rule.RuleId });
                yield return RuleEvaluationOutcome.NotEvaluated(groupKey, Array.Empty<string>(), "LIMIT_FACTS", $"facts in window exceed {maxFacts}", findingWindow);
                yield break;
            }
        }
        else
        {
            windowed = sorted;
        }

        var windows = new List<(FactBase Fact, NodeEvaluation Result)>();
        foreach (var fact in windowed)
        {
            var ctx = new EvalContext(fact, windowed, snapshot.Facts, auth, snapshot, nowMs);
            windows.Add((fact, EvalNode(rule.When, ctx, null, rule, diagnostics)));
        }
        var groupNode = FindGroupAggregate(rule.When);
        if (groupNode is not null && windowed.FirstOrDefault() is { } groupCandidate)
        {
            var groupCtx = new EvalContext(groupCandidate, windowed, snapshot.Facts, auth, snapshot, nowMs);
            var groupEval = EvalNode(rule.When, groupCtx, null, rule, diagnostics);
            var measured = EvalGroupAggregate(groupNode, groupCtx, rule, diagnostics);
            var evidence = measured.Evidence.Count > 0 ? measured.Evidence : windowed;
            if (groupEval.Truth == Truth.True)
            {
                yield return new RuleEvaluationOutcome(true, Truth.True, groupKey, measured.Measured, measured.Aggregate, evidence, Array.Empty<string>(), null, null, findingWindow);
            }
            else if (groupEval.Truth == Truth.Unknown)
            {
                counters.UnknownFields += groupEval.MissingFields.Count;
                var code = rule.OnUnknown == UnknownBehavior.Deny ? "NOT_EVALUATED_FAIL_CLOSED" : "NOT_EVALUATED_MISSING_FIELD";
                diagnostics.Add(new RuleDiagnostic { Code = code, Message = "group aggregate evaluation lacked facts; not_evaluated", Pointer = "/" + rule.RuleId + "/when", RuleId = rule.RuleId, Actual = string.Join(",", groupEval.MissingFields.Distinct(StringComparer.Ordinal).Take(8)) });
                yield return new RuleEvaluationOutcome(false, Truth.Unknown, groupKey, measured.Measured, measured.Aggregate, evidence, groupEval.MissingFields, code, "missing/unknown fact while evaluating group aggregate", findingWindow);
            }
            else
            {
                counters.NoHits++;
            }
            yield break;
        }
        if (rule.Aggregate is not null)
        {
            yield return EvaluateAggregate(rule, rule.Aggregate, windows, snapshot, groupKey, nowMs, findingWindow, options, counters, diagnostics, auth, explicitAuthority, injectedAuthority);
            yield break;
        }
        var unknownEmitted = false;
        foreach (var item in windows)
        {
            if (item.Result.Truth == Truth.True)
            {
                yield return new RuleEvaluationOutcome(true, Truth.True, groupKey, null, AggregateOperation.None, new[] { item.Fact }, Array.Empty<string>(), null, null, findingWindow);
            }
            else if (item.Result.Truth == Truth.Unknown)
            {
                counters.UnknownFields += item.Result.MissingFields.Count;
                if (!unknownEmitted)
                {
                    foreach (var missing in item.Result.MissingFields.Distinct(StringComparer.Ordinal))
                    {
                        diagnostics.Add(new RuleDiagnostic { Code = rule.OnUnknown == UnknownBehavior.Deny ? "NOT_EVALUATED_FAIL_CLOSED" : "NOT_EVALUATED_MISSING_FIELD", Message = rule.OnUnknown == UnknownBehavior.Deny ? "rule deny evaluation lacked facts; fail-closed not_evaluated" : "rule evaluation lacked facts; not_evaluated", Pointer = "/" + rule.RuleId + "/when", RuleId = rule.RuleId, Expected = "known field value", Actual = missing });
                    }
                    unknownEmitted = true;
                }
                var code = rule.OnUnknown == UnknownBehavior.Deny ? "NOT_EVALUATED_FAIL_CLOSED" : "NOT_EVALUATED_MISSING_FIELD";
                var message = rule.OnUnknown == UnknownBehavior.Deny ? "missing/unknown fact for deny rule; fail-closed" : "missing/unknown fact; not_evaluated";
                yield return RuleEvaluationOutcome.NotEvaluated(groupKey, item.Result.MissingFields, code, message, findingWindow) with { Evidence = new[] { item.Fact } };
            }
            else
            {
                counters.NoHits++;
            }
        }
    }

    private static RuleEvaluationOutcome EvaluateAggregate(CompiledRule rule, AggregateSpec aggregate, List<(FactBase Fact, NodeEvaluation Result)> windows, FactsSnapshot snapshot, string groupKey, long nowMs, FindingWindow? findingWindow, EvaluationOptions options, MutableCounters counters, List<RuleDiagnostic> diagnostics, EvaluationAuthority auth, AuthorityContextFact? explicitAuthority, EvaluationAuthority? injectedAuthority)
    {
        var matching = new List<FactBase>();
        var unknown = new List<string>();
        var orderedPairs = new List<(FactBase Fact, Truth Truth, NodeEvaluation Result)>();
        foreach (var item in windows)
        {
            var result = item.Result;
            if (aggregate.Where is not null)
            {
                var ctx = new EvalContext(item.Fact, windows.Select(w => w.Fact).ToArray(), snapshot.Facts, auth, snapshot, nowMs);
                var extra = EvalNode(aggregate.Where, ctx, null, rule, diagnostics);
                result = CombineAnd(result, extra);
            }
            orderedPairs.Add((item.Fact, result.Truth, result));
            if (result.Truth == Truth.True) matching.Add(item.Fact);
            else if (result.Truth == Truth.Unknown)
            {
                unknown.AddRange(result.MissingFields);
                counters.UnknownFields += result.MissingFields.Count;
            }
        }
        if (aggregate.Operation == AggregateOperation.Consecutive)
        {
            var required = aggregate.RequiredConsecutive ?? 1;
            var maxRun = 0;
            var run = 0;
            var runFacts = new List<FactBase>();
            var bestFacts = new List<FactBase>();
            var sawUnknown = false;
            foreach (var pair in orderedPairs)
            {
                if (pair.Truth == Truth.True)
                {
                    run++;
                    runFacts.Add(pair.Fact);
                    if (run > maxRun) { maxRun = run; bestFacts = new List<FactBase>(runFacts); }
                }
                else
                {
                    if (pair.Truth == Truth.Unknown) sawUnknown = true;
                    run = 0;
                    runFacts.Clear();
                }
            }
            var met = maxRun >= required;
            if (met || !sawUnknown)
            {
                return new RuleEvaluationOutcome(met, met ? Truth.True : Truth.False, groupKey, maxRun, AggregateOperation.Consecutive, met ? bestFacts : Array.Empty<FactBase>(), Array.Empty<string>(), null, null, findingWindow);
            }
            return RuleEvaluationOutcome.NotEvaluated(groupKey, unknown, "NOT_EVALUATED_MISSING_FIELD", "consecutive predicate had unknown values", findingWindow);
        }
        decimal? measured = null;
        var missingNumeric = new List<string>();
        switch (aggregate.Operation)
        {
            case AggregateOperation.Count:
                measured = matching.Count;
                break;
            case AggregateOperation.Sum:
                measured = 0m;
                foreach (var fact in matching)
                {
                    var value = ReadAggregateValue(fact, aggregate.Field!, snapshot, auth, nowMs);
                    if (value.Kind != RuleValueKind.Number) missingNumeric.Add(aggregate.Field! + (value.IsMissing ? ":missing" : ":non-numeric"));
                    else measured += value.NumberValue;
                }
                break;
            case AggregateOperation.Avg:
            case AggregateOperation.Min:
            case AggregateOperation.Max:
                var values = new List<decimal>();
                foreach (var fact in matching)
                {
                    var value = ReadAggregateValue(fact, aggregate.Field!, snapshot, auth, nowMs);
                    if (value.Kind != RuleValueKind.Number) missingNumeric.Add(aggregate.Field! + (value.IsMissing ? ":missing" : ":non-numeric"));
                    else values.Add(value.NumberValue);
                }
                if (values.Count > 0)
                {
                    measured = aggregate.Operation switch
                    {
                        AggregateOperation.Avg => values.Average(),
                        AggregateOperation.Min => values.Min(),
                        _ => values.Max()
                    };
                }
                else missingNumeric.Add(aggregate.Field! + ":no-values");
                break;
            case AggregateOperation.DistinctCount:
                var distinct = new HashSet<string>(StringComparer.Ordinal);
                foreach (var fact in matching)
                {
                    var value = ReadAggregateValue(fact, aggregate.Field!, snapshot, auth, nowMs);
                    if (value.Kind is RuleValueKind.Missing or RuleValueKind.Null) missingNumeric.Add(aggregate.Field! + ":missing");
                    else distinct.Add(value.ToCanonicalString());
                }
                measured = distinct.Count;
                break;
        }
        if (missingNumeric.Count > 0 && aggregate.Operation is not AggregateOperation.Count)
        {
            counters.UnknownFields += missingNumeric.Count;
            diagnostics.Add(new RuleDiagnostic { Code = "NOT_EVALUATED_MISSING_FIELD", Message = "aggregate field missing or non-numeric", Pointer = "/" + rule.RuleId + "/aggregate", RuleId = rule.RuleId, Expected = "numeric", Actual = string.Join(",", missingNumeric) });
            return RuleEvaluationOutcome.NotEvaluated(groupKey, missingNumeric, "NOT_EVALUATED_MISSING_FIELD", "aggregate field missing or non-numeric", findingWindow);
        }
        var metThreshold = measured.HasValue && CompareNumber(measured.Value, aggregate.Comparator, aggregate.Threshold);
        var hasUnknownPredicate = unknown.Count > 0;
        if (metThreshold)
        {
            return new RuleEvaluationOutcome(true, Truth.True, groupKey, measured, aggregate.Operation, matching, Array.Empty<string>(), null, null, findingWindow) with { Window = findingWindow };
        }
        if (hasUnknownPredicate)
        {
            counters.UnknownFields += unknown.Count;
            diagnostics.Add(new RuleDiagnostic { Code = rule.OnUnknown == UnknownBehavior.Deny ? "NOT_EVALUATED_FAIL_CLOSED" : "NOT_EVALUATED_MISSING_FIELD", Message = "aggregate predicate had unknown facts; not_evaluated", Pointer = "/" + rule.RuleId + "/when", RuleId = rule.RuleId, Actual = string.Join(",", unknown.Distinct(StringComparer.Ordinal).Take(8)) });
            return RuleEvaluationOutcome.NotEvaluated(groupKey, unknown, rule.OnUnknown == UnknownBehavior.Deny ? "NOT_EVALUATED_FAIL_CLOSED" : "NOT_EVALUATED_MISSING_FIELD", "aggregate had unknown predicate values", findingWindow);
        }
        if (aggregate.Operation is AggregateOperation.Avg or AggregateOperation.Min or AggregateOperation.Max && measured is null)
        {
            return RuleEvaluationOutcome.NotEvaluated(groupKey, new[] { aggregate.Field! }, "NOT_EVALUATED_MISSING_FIELD", "aggregate undefined for empty match set", findingWindow);
        }
        return new RuleEvaluationOutcome(false, Truth.False, groupKey, measured, aggregate.Operation, matching, Array.Empty<string>(), null, null, findingWindow);
    }

    private static NodeEvaluation CombineAnd(NodeEvaluation left, NodeEvaluation right)
    {
        if (left.Truth == Truth.False || right.Truth == Truth.False) return new NodeEvaluation(Truth.False, Array.Empty<string>());
        if (left.Truth == Truth.True && right.Truth == Truth.True) return new NodeEvaluation(Truth.True, Array.Empty<string>());
        return new NodeEvaluation(Truth.Unknown, left.MissingFields.Concat(right.MissingFields).Distinct(StringComparer.Ordinal).ToArray());
    }

    public static NodeEvaluation EvalNode(RuleNode node, EvalContext ctx, RuleValue? element, CompiledRule rule, List<RuleDiagnostic>? diagnostics = null)
    {
        switch (node)
        {
            case BoolNode b:
                return new NodeEvaluation(b.Value ? Truth.True : Truth.False, Array.Empty<string>());
            case AndNode and:
                {
                    var missing = new List<string>();
                    var unknown = false;
                    foreach (var child in and.Children)
                    {
                        var result = EvalNode(child, ctx, element, rule, diagnostics);
                        if (result.Truth == Truth.False) return new NodeEvaluation(Truth.False, Array.Empty<string>());
                        if (result.Truth == Truth.Unknown) { unknown = true; missing.AddRange(result.MissingFields); }
                    }
                    return unknown ? new NodeEvaluation(Truth.Unknown, missing.Distinct(StringComparer.Ordinal).ToArray()) : new NodeEvaluation(Truth.True, Array.Empty<string>());
                }
            case OrNode or:
                {
                    var missing = new List<string>();
                    var unknown = false;
                    foreach (var child in or.Children)
                    {
                        var result = EvalNode(child, ctx, element, rule, diagnostics);
                        if (result.Truth == Truth.True) return new NodeEvaluation(Truth.True, Array.Empty<string>());
                        if (result.Truth == Truth.Unknown) { unknown = true; missing.AddRange(result.MissingFields); }
                    }
                    return unknown ? new NodeEvaluation(Truth.Unknown, missing.Distinct(StringComparer.Ordinal).ToArray()) : new NodeEvaluation(Truth.False, Array.Empty<string>());
                }
            case NotNode not:
                {
                    var result = EvalNode(not.Child, ctx, element, rule, diagnostics);
                    return result.Truth == Truth.True ? new NodeEvaluation(Truth.False, Array.Empty<string>()) : result.Truth == Truth.False ? new NodeEvaluation(Truth.True, Array.Empty<string>()) : result;
                }
            case EventTypeNode et:
                if (element is not null) return new NodeEvaluation(Truth.Unknown, new[] { "eventType" });
                return new NodeEvaluation(ctx.Candidate?.Type == et.FactType ? Truth.True : Truth.False, Array.Empty<string>());
            case FieldNode fieldNode:
                {
                    var value = ReadField(ctx, element, fieldNode.FactType, fieldNode.Field);
                    if (value.IsMissing) return new NodeEvaluation(Truth.Unknown, new[] { fieldNode.Field + ":missing" });
                    if (value.Kind == RuleValueKind.Null) return new NodeEvaluation(Truth.Unknown, new[] { fieldNode.Field + ":null" });
                    return new NodeEvaluation(value.Kind == RuleValueKind.Bool ? (value.BoolValue ? Truth.True : Truth.False) : Truth.Unknown, value.Kind == RuleValueKind.Bool ? Array.Empty<string>() : new[] { fieldNode.Field + ":non-boolean" });
                }
            case CompareNode cmp:
                {
                    var value = ReadField(ctx, element, cmp.FactType, cmp.Field);
                    if (value.Kind is RuleValueKind.Missing or RuleValueKind.Null) return new NodeEvaluation(Truth.Unknown, new[] { cmp.Field + (value.IsMissing ? ":missing" : ":null") });
                    bool? result = CompareValue(value, cmp.Operator, cmp.Value);
                    if (result is null) return new NodeEvaluation(Truth.Unknown, new[] { cmp.Field + ":incomparable" });
                    return new NodeEvaluation(result.Value ? Truth.True : Truth.False, Array.Empty<string>());
                }
            case InNode inNode:
                {
                    var value = ReadField(ctx, element, inNode.FactType, inNode.Field);
                    if (value.Kind is RuleValueKind.Missing or RuleValueKind.Null) return new NodeEvaluation(Truth.Unknown, new[] { inNode.Field + (value.IsMissing ? ":missing" : ":null") });
                    var found = inNode.Values.Any(v => v.Equals(value));
                    return new NodeEvaluation((inNode.Negate ? !found : found) ? Truth.True : Truth.False, Array.Empty<string>());
                }
            case ContainsNode contains:
                {
                    var value = ReadField(ctx, element, contains.FactType, contains.Field);
                    if (value.Kind == RuleValueKind.Missing) return new NodeEvaluation(Truth.Unknown, new[] { contains.Field + ":missing" });
                    if (value.Kind == RuleValueKind.Null) return new NodeEvaluation(Truth.Unknown, new[] { contains.Field + ":null" });
                    if (value.Kind != RuleValueKind.Array) return new NodeEvaluation(Truth.Unknown, new[] { contains.Field + ":not-array" });
                    return new NodeEvaluation(value.ArrayValue!.Any(v => v.Equals(contains.Value)) ? Truth.True : Truth.False, Array.Empty<string>());
                }
            case IntersectsNode intersects:
                {
                    var value = ReadField(ctx, element, intersects.FactType, intersects.Field);
                    if (value.Kind == RuleValueKind.Missing) return new NodeEvaluation(Truth.Unknown, new[] { intersects.Field + ":missing" });
                    if (value.Kind == RuleValueKind.Null) return new NodeEvaluation(Truth.Unknown, new[] { intersects.Field + ":null" });
                    if (value.Kind != RuleValueKind.Array) return new NodeEvaluation(Truth.Unknown, new[] { intersects.Field + ":not-array" });
                    return new NodeEvaluation(value.ArrayValue!.Any(v => intersects.Values.Any(x => x.Equals(v))) ? Truth.True : Truth.False, Array.Empty<string>());
                }
            case ExistsNode exists:
                {
                    var value = ReadField(ctx, element, exists.FactType, exists.Field);
                    if (value.Kind == RuleValueKind.Missing) return new NodeEvaluation(Truth.Unknown, new[] { exists.Field + ":missing" });
                    if (exists.Where is null)
                    {
                        if (value.Kind == RuleValueKind.Null) return new NodeEvaluation(exists.Expected ? Truth.False : Truth.True, Array.Empty<string>());
                        if (value.Kind == RuleValueKind.Array)
                        {
                            var present = value.ArrayValue!.Count > 0;
                            return new NodeEvaluation((present == exists.Expected) ? Truth.True : Truth.False, Array.Empty<string>());
                        }
                        if (value.Kind == RuleValueKind.Object)
                        {
                            var present = value.ObjectValue!.Count > 0;
                            return new NodeEvaluation((present == exists.Expected) ? Truth.True : Truth.False, Array.Empty<string>());
                        }
                        return new NodeEvaluation(exists.Expected ? Truth.True : Truth.False, Array.Empty<string>());
                    }
                    if (value.Kind != RuleValueKind.Array) return new NodeEvaluation(Truth.Unknown, new[] { exists.Field + ":not-array" });
                    var anyTrue = false;
                    var anyUnknown = false;
                    var missing = new List<string>();
                    foreach (var item in value.ArrayValue!)
                    {
                        if (exists.Where is null) { anyTrue = true; break; }
                        var result = EvalNode(exists.Where, ctx, item, rule, diagnostics);
                        if (result.Truth == Truth.True) { anyTrue = true; break; }
                        if (result.Truth == Truth.Unknown) { anyUnknown = true; missing.AddRange(result.MissingFields); }
                    }
                    var truth = anyTrue ? Truth.True : anyUnknown ? Truth.Unknown : Truth.False;
                    if (exists.Expected) return new NodeEvaluation(truth, truth == Truth.Unknown ? missing.Distinct().ToArray() : Array.Empty<string>());
                    return truth == Truth.Unknown ? new NodeEvaluation(Truth.Unknown, missing.Distinct().ToArray()) : new NodeEvaluation(truth == Truth.False ? Truth.True : Truth.False, Array.Empty<string>());
                }
            case ForAllNode forAll:
                {
                    var value = ReadField(ctx, element, forAll.FactType, forAll.Field);
                    if (value.Kind is RuleValueKind.Missing or RuleValueKind.Null) return new NodeEvaluation(Truth.Unknown, new[] { forAll.Field + (value.IsMissing ? ":missing" : ":null") });
                    if (value.Kind != RuleValueKind.Array) return new NodeEvaluation(Truth.Unknown, new[] { forAll.Field + ":not-array" });
                    var anyUnknown = false;
                    var missing = new List<string>();
                    foreach (var item in value.ArrayValue!)
                    {
                        var result = EvalNode(forAll.Where, ctx, item, rule, diagnostics);
                        if (result.Truth == Truth.False) return new NodeEvaluation(Truth.False, Array.Empty<string>());
                        if (result.Truth == Truth.Unknown) { anyUnknown = true; missing.AddRange(result.MissingFields); }
                    }
                    return anyUnknown ? new NodeEvaluation(Truth.Unknown, missing.Distinct().ToArray()) : new NodeEvaluation(Truth.True, Array.Empty<string>());
                }
            case AggregateNode agg:
                {
                    var innerCtx = ctx with { GroupFacts = ctx.GroupFacts };
                    var fakeRule = rule with { When = agg.Where ?? new BoolNode(true), Aggregate = agg.Aggregate };
                    var facts = ctx.GroupFacts.Where(f => f.Type == agg.FactType).Select(f => (f, EvalNode(agg.Where ?? new BoolNode(true), new EvalContext(f, ctx.GroupFacts, ctx.SnapshotFacts, ctx.Authority, ctx.Snapshot, ctx.NowMs), null, rule, diagnostics))).ToList();
                    var outcomes = EvaluateAggregate(rule, agg.Aggregate, facts, ctx.Snapshot, string.Empty, ctx.NowMs, null, new EvaluationOptions(), new MutableCounters(), diagnostics, ctx.Authority, null, null);
                    return new NodeEvaluation(outcomes.Truth, outcomes.MissingFields);
                }
            case CountNode count:
                return EvalCountNode(count, ctx, rule, diagnostics).Result;
            case AggregateExprNode aggregateExpr:
                return EvalAggregateExprNode(aggregateExpr, ctx, rule, diagnostics).Result;
            case ConsecutiveNode consecutive:
                return EvalConsecutiveNode(consecutive, ctx, rule, diagnostics).Result;
            default:
                return new NodeEvaluation(Truth.Unknown, new[] { "unsupported-node" });
        }
    }

    private static RuleNode? FindGroupAggregate(RuleNode node) => node switch
    {
        CountNode => node,
        AggregateExprNode => node,
        ConsecutiveNode => node,
        AndNode a => a.Children.Select(FindGroupAggregate).FirstOrDefault(x => x is not null),
        OrNode o => o.Children.Select(FindGroupAggregate).FirstOrDefault(x => x is not null),
        NotNode n => FindGroupAggregate(n.Child),
        _ => null
    };

    private static (NodeEvaluation Result, decimal? Measured, AggregateOperation Aggregate, List<FactBase> Evidence) EvalGroupAggregate(RuleNode node, EvalContext ctx, CompiledRule rule, List<RuleDiagnostic>? diagnostics)
    {
        return node switch
        {
            CountNode count => EvalCountNode(count, ctx, rule, diagnostics ?? new List<RuleDiagnostic>()),
            AggregateExprNode aggregateExpr => EvalAggregateExprNode(aggregateExpr, ctx, rule, diagnostics ?? new List<RuleDiagnostic>()),
            ConsecutiveNode consecutive => EvalConsecutiveNode(consecutive, ctx, rule, diagnostics ?? new List<RuleDiagnostic>()),
            _ => (new NodeEvaluation(Truth.Unknown, new[] { "no-group-aggregate" }), null, AggregateOperation.None, new List<FactBase>())
        };
    }

    private static (NodeEvaluation Result, decimal? Measured, AggregateOperation Aggregate, List<FactBase> Evidence) EvalCountNode(CountNode count, EvalContext ctx, CompiledRule rule, List<RuleDiagnostic> diagnostics)
    {
        var facts = ctx.GroupFacts.Where(f => string.IsNullOrEmpty(count.FactType) || f.Type == count.FactType).ToArray();
        long matched = 0;
        var unknown = new List<string>();
        var evidence = new List<FactBase>();
        foreach (var fact in facts)
        {
            var factCtx = new EvalContext(fact, ctx.GroupFacts, ctx.SnapshotFacts, ctx.Authority, ctx.Snapshot, ctx.NowMs);
            if (count.Field is not null)
            {
                var value = FactFieldAccessor.Get(fact, count.Field, factCtx);
                if (value.Kind is RuleValueKind.Missing or RuleValueKind.Null) { unknown.Add(count.Field + ":missing"); continue; }
            }
            if (count.Where is not null)
            {
                var where = EvalNode(count.Where, factCtx, null, rule, diagnostics);
                if (where.Truth == Truth.False) continue;
                if (where.Truth == Truth.Unknown) { unknown.AddRange(where.MissingFields); continue; }
            }
            matched++;
            if (evidence.Count < 64) evidence.Add(fact);
        }
        var met = CompareNumber(matched, count.Comparator, RuleValue.From(count.Value));
        if (met) return (new NodeEvaluation(Truth.True, Array.Empty<string>()), matched, AggregateOperation.Count, evidence);
        if (unknown.Count > 0) return (new NodeEvaluation(Truth.Unknown, unknown.Distinct(StringComparer.Ordinal).ToArray()), matched, AggregateOperation.Count, evidence);
        return (new NodeEvaluation(Truth.False, Array.Empty<string>()), matched, AggregateOperation.Count, evidence);
    }

    private static (NodeEvaluation Result, decimal? Measured, AggregateOperation Aggregate, List<FactBase> Evidence) EvalAggregateExprNode(AggregateExprNode node, EvalContext ctx, CompiledRule rule, List<RuleDiagnostic> diagnostics)
    {
        var facts = ctx.GroupFacts.Where(f => string.IsNullOrEmpty(node.FactType) || f.Type == node.FactType).ToArray();
        var op = node.Function switch { "count" => AggregateOperation.Count, "sum" => AggregateOperation.Sum, "avg" => AggregateOperation.Avg, "min" => AggregateOperation.Min, "max" => AggregateOperation.Max, _ => AggregateOperation.None };
        List<List<FactBase>> groups;
        var missingGroups = new List<string>();
        if (node.GroupBy.Count == 0)
        {
            groups = new List<List<FactBase>> { facts.ToList() };
        }
        else
        {
            var map = new Dictionary<string, List<FactBase>>(StringComparer.Ordinal);
            foreach (var fact in facts)
            {
                var factCtx = new EvalContext(fact, ctx.GroupFacts, ctx.SnapshotFacts, ctx.Authority, ctx.Snapshot, ctx.NowMs);
                var parts = new List<string>();
                var missing = false;
                foreach (var field in node.GroupBy)
                {
                    var value = FactFieldAccessor.Get(fact, field, factCtx);
                    if (value.Kind is RuleValueKind.Missing or RuleValueKind.Null) { missingGroups.Add(field + ":missing"); missing = true; break; }
                    parts.Add(value.ToCanonicalString());
                }
                if (missing) continue;
                var key = string.Join("|", parts);
                if (!map.TryGetValue(key, out var list)) map[key] = list = new List<FactBase>();
                list.Add(fact);
            }
            groups = map.Values.ToList();
        }
        var unknown = new List<string>(missingGroups);
        decimal? bestMeasured = null;
        var bestEvidence = new List<FactBase>();
        var anyMet = false;
        foreach (var group in groups)
        {
            decimal? value;
            if (op == AggregateOperation.Count) value = group.Count;
            else
            {
                var values = new List<decimal>();
                var bad = false;
                foreach (var fact in group)
                {
                    var factCtx = new EvalContext(fact, ctx.GroupFacts, ctx.SnapshotFacts, ctx.Authority, ctx.Snapshot, ctx.NowMs);
                    var fieldValue = FactFieldAccessor.Get(fact, node.Field!, factCtx);
                    if (fieldValue.Kind != RuleValueKind.Number) { unknown.Add(node.Field! + ":missing-or-non-numeric"); bad = true; }
                    else values.Add(fieldValue.NumberValue);
                }
                if (bad || values.Count == 0) { value = null; if (values.Count == 0 && !bad) unknown.Add(node.Field! + ":no-values"); }
                else value = op switch { AggregateOperation.Sum => values.Sum(), AggregateOperation.Avg => values.Average(), AggregateOperation.Min => values.Min(), _ => values.Max() };
            }
            if (!value.HasValue) continue;
            if (!CompareNumber(value.Value, node.Comparator, RuleValue.From(node.Value))) continue;
            anyMet = true;
            bestMeasured = value;
            bestEvidence = group;
            break;
        }
        if (anyMet) return (new NodeEvaluation(Truth.True, Array.Empty<string>()), bestMeasured, op, bestEvidence);
        if (unknown.Count > 0) return (new NodeEvaluation(Truth.Unknown, unknown.Distinct(StringComparer.Ordinal).ToArray()), null, op, bestEvidence);
        return (new NodeEvaluation(Truth.False, Array.Empty<string>()), bestMeasured, op, bestEvidence);
    }

    private static (NodeEvaluation Result, decimal? Measured, AggregateOperation Aggregate, List<FactBase> Evidence) EvalConsecutiveNode(ConsecutiveNode node, EvalContext ctx, CompiledRule rule, List<RuleDiagnostic> diagnostics)
    {
        var facts = ctx.GroupFacts.Where(f => string.IsNullOrEmpty(node.FactType) || f.Type == node.FactType)
            .OrderBy(FactsSnapshot.TimeKey).ThenBy(FactsSnapshot.SeqKey).ThenBy(f => f.FactId, StringComparer.Ordinal).ToArray();
        var run = 0;
        var maxRun = 0;
        var runFacts = new List<FactBase>();
        var bestFacts = new List<FactBase>();
        var unknown = new List<string>();
        foreach (var fact in facts)
        {
            var factCtx = new EvalContext(fact, ctx.GroupFacts, ctx.SnapshotFacts, ctx.Authority, ctx.Snapshot, ctx.NowMs);
            var value = FactFieldAccessor.Get(fact, node.Field, factCtx);
            if (value.Kind is RuleValueKind.Missing or RuleValueKind.Null)
            {
                unknown.Add(node.Field + ":missing");
                run = 0;
                runFacts.Clear();
                continue;
            }
            var matches = node.EqualsValue is not null ? value.Equals(node.EqualsValue) : (value.Kind == RuleValueKind.Bool ? value.BoolValue : true);
            if (matches)
            {
                run++;
                runFacts.Add(fact);
                if (run > maxRun) { maxRun = run; bestFacts = new List<FactBase>(runFacts); }
            }
            else { run = 0; runFacts.Clear(); }
        }
        if (maxRun >= node.Count) return (new NodeEvaluation(Truth.True, Array.Empty<string>()), maxRun, AggregateOperation.Consecutive, bestFacts);
        if (unknown.Count > 0) return (new NodeEvaluation(Truth.Unknown, unknown.Distinct(StringComparer.Ordinal).ToArray()), maxRun, AggregateOperation.Consecutive, bestFacts);
        return (new NodeEvaluation(Truth.False, Array.Empty<string>()), maxRun, AggregateOperation.Consecutive, bestFacts);
    }

    private static RuleValue ReadField(EvalContext ctx, RuleValue? element, string factType, string field)
    {
        if (element is not null) return FactFieldAccessor.GetElementField(element, field);
        if (ctx.Candidate is not null && !string.IsNullOrEmpty(factType) && ctx.Candidate.Type != factType)
        {
            var matching = ctx.GroupFacts.FirstOrDefault(f => f.Type == factType);
            if (matching is not null) return FactFieldAccessor.Get(matching, field, ctx with { Candidate = matching });
        }
        return FactFieldAccessor.Get(ctx.Candidate, field, ctx);
    }

    private static RuleValue ReadAggregateValue(FactBase fact, string field, FactsSnapshot snapshot, EvaluationAuthority auth, long nowMs)
    {
        var ctx = new EvalContext(fact, new[] { fact }, snapshot.Facts, auth, snapshot, nowMs);
        return FactFieldAccessor.Get(fact, field, ctx);
    }

    private static bool MatchesScope(RuleScope scope, FactBase fact, EvaluationAuthority auth)
    {
        if (scope.TeamIds is not null && (fact.TeamId is null || !scope.TeamIds.Contains(fact.TeamId))) return false;
        if (scope.Roles is not null && (!auth.IsAuthorizable || auth.Role is null || !scope.Roles.Contains(auth.Role))) return false;
        if (scope.Tools is not null && (fact is not ToolCallFact tool || !scope.Tools.Contains(tool.ToolName))) return false;
        if (scope.ToolCategories is not null && (fact is not ToolCallFact category || !scope.ToolCategories.Contains(category.ToolCategory))) return false;
        if (scope.Hooks is not null && (fact is not DecisionRecord decision || (decision.HookName is null || !scope.Hooks.Contains(decision.HookName)))) return false;
        if (scope.Members is not null && !scope.Members.Contains(fact.Actor?.Id ?? fact.ActorKind ?? string.Empty)) return false;
        if (scope.SessionKinds is not null && (fact is not TurnFact turn || !scope.SessionKinds.Contains(turn.SourceKind))) return false;
        return true;
    }

    private static long? WindowValue(FactBase fact, string select, FactsSnapshot snapshot, EvaluationAuthority auth, long nowMs)
    {
        var ctx = new EvalContext(fact, new[] { fact }, snapshot.Facts, auth, snapshot, nowMs);
        var value = FactFieldAccessor.Get(fact, select is "atMs" or "" or null ? "atMs" : select, ctx);
        if (value.Kind == RuleValueKind.Number) return (long)value.NumberValue;
        return null;
    }

    private static int CompareFactsByOrder(FactBase a, FactBase b, IReadOnlyList<RuleOrderBy> order, FactsSnapshot snapshot, EvaluationAuthority auth, long nowMs)
    {
        foreach (var spec in order)
        {
            var va = FactFieldAccessor.Get(a, spec.Field, new EvalContext(a, new[] { a }, snapshot.Facts, auth, snapshot, nowMs));
            var vb = FactFieldAccessor.Get(b, spec.Field, new EvalContext(b, new[] { b }, snapshot.Facts, auth, snapshot, nowMs));
            int c;
            if (va.Kind == RuleValueKind.Number && vb.Kind == RuleValueKind.Number) c = va.NumberValue.CompareTo(vb.NumberValue);
            else c = string.CompareOrdinal(va.ToCanonicalString(), vb.ToCanonicalString());
            if (spec.Descending) c = -c;
            if (c != 0) return c;
        }
        return string.CompareOrdinal(a.FactId, b.FactId);
    }

    private static bool? CompareValue(RuleValue left, string op, RuleValue right)
    {
        if (op == "contains" && left.Kind == RuleValueKind.String && right.Kind == RuleValueKind.String) return left.StringValue!.Contains(right.StringValue!, StringComparison.Ordinal);
        if (op is "startsWith" or "endsWith" && left.Kind == RuleValueKind.String && right.Kind == RuleValueKind.String) return op == "startsWith" ? left.StringValue!.StartsWith(right.StringValue!, StringComparison.Ordinal) : left.StringValue!.EndsWith(right.StringValue!, StringComparison.Ordinal);
        if (op is "contains" or "in")
        {
            if (left.Kind == RuleValueKind.Array) return left.ArrayValue!.Any(v => v.Equals(right));
            if (left.Kind == RuleValueKind.Object && right.Kind == RuleValueKind.String) return left.ObjectValue!.ContainsKey(right.StringValue!);
            if (op == "in") return left.Equals(right);
            return null;
        }
        if (left.Kind == RuleValueKind.Number && right.Kind == RuleValueKind.Number)
        {
            return op switch
            {
                "eq" => left.NumberValue == right.NumberValue,
                "neq" => left.NumberValue != right.NumberValue,
                "gt" => left.NumberValue > right.NumberValue,
                "gte" => left.NumberValue >= right.NumberValue,
                "lt" => left.NumberValue < right.NumberValue,
                "lte" => left.NumberValue <= right.NumberValue,
                _ => null
            };
        }
        if (op is "eq" or "neq")
        {
            if (left.Kind != right.Kind) return null;
            var equal = left.Equals(right);
            return op == "eq" ? equal : !equal;
        }
        return null;
    }

    private static bool CompareNumber(decimal measured, string op, RuleValue threshold)
    {
        if (threshold.Kind != RuleValueKind.Number) return false;
        return op switch
        {
            "eq" => measured == threshold.NumberValue,
            "neq" => measured != threshold.NumberValue,
            "gt" => measured > threshold.NumberValue,
            "gte" => measured >= threshold.NumberValue,
            "lt" => measured < threshold.NumberValue,
            "lte" => measured <= threshold.NumberValue,
            _ => false
        };
    }

    private static AuditFinding BuildFinding(CompiledRule rule, FactsSnapshot snapshot, long nowMs, EvaluationOptions? options, RuleEvaluationOutcome outcome, string verdict, string status, string? suppression, string[] evidenceIds, FactBase? first, RuleStateEntry? existingState)
    {
        var paramsMap = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var pair in rule.Emit.TypedParams) paramsMap[pair.Key] = JsonSerializer.SerializeToElement(pair.Value.ToObject(), AuditJson.Options);
        if (rule.Emit.ParamsFrom is not null)
        {
            foreach (var pair in rule.Emit.ParamsFrom)
            {
                object? value = pair.Value switch
                {
                    "aggregate.value" => outcome.Measured.HasValue ? (object)outcome.Measured.Value : null,
                    "window.durationMs" => outcome.Window?.DurationMs,
                    "window.withinMs" => outcome.Window?.DurationMs,
                    "consecutive.count" => outcome.Measured.HasValue ? (object)outcome.Measured.Value : null,
                    "facts.count" => outcome.Evidence.Count,
                    "rule.id" => rule.RuleId,
                    _ => null
                };
                if (value is not null) paramsMap[pair.Key] = JsonSerializer.SerializeToElement(value, AuditJson.Options);
            }
        }
        if (!paramsMap.ContainsKey("count") && outcome.Measured.HasValue) paramsMap["count"] = JsonSerializer.SerializeToElement(outcome.Measured.Value, AuditJson.Options);
        if (!paramsMap.ContainsKey("windowMs") && outcome.Window?.DurationMs.HasValue == true) paramsMap["windowMs"] = JsonSerializer.SerializeToElement(outcome.Window.DurationMs.Value, AuditJson.Options);
        if (!paramsMap.ContainsKey("groupKey") && !string.IsNullOrEmpty(outcome.GroupKey)) paramsMap["groupKey"] = JsonSerializer.SerializeToElement(outcome.GroupKey, AuditJson.Options);
        var subject = first is null
            ? JsonSerializer.SerializeToElement(new Dictionary<string, object?> { ["ruleId"] = rule.RuleId, ["snapshotRevision"] = snapshot.Revision, ["groupKey"] = outcome.GroupKey }, AuditJson.Options)
            : JsonSerializer.SerializeToElement(new Dictionary<string, object?>
            {
                ["factId"] = first.FactId,
                ["factType"] = first.Type,
                ["sessionId"] = first.SessionId,
                ["turnId"] = first.TurnId,
                ["toolCallId"] = first.ToolCallId,
                ["decisionId"] = first.DecisionId,
                ["commandId"] = first.CommandId,
                ["eventId"] = first.EventId,
                ["groupKey"] = outcome.GroupKey,
                ["snapshotRevision"] = snapshot.Revision
            }, AuditJson.Options);
        var dedupeKey = AuditJson.Sha256Hex(string.Join("|", rule.RuleId, rule.RuleVersion, outcome.GroupKey ?? string.Empty, outcome.Window?.FromMs?.ToString(CultureInfo.InvariantCulture), outcome.Window?.ToMs?.ToString(CultureInfo.InvariantCulture), verdict)).Substring(0, 24);
        var identity = AuditJson.Sha256Hex(string.Join("|", rule.RuleId, rule.RuleVersion, rule.SourceHash, snapshot.Revision, options?.PolicyRevision ?? string.Empty, outcome.GroupKey ?? string.Empty, verdict, outcome.Window?.FromMs?.ToString(CultureInfo.InvariantCulture), outcome.Window?.ToMs?.ToString(CultureInfo.InvariantCulture), string.Join(",", evidenceIds))).Substring(0, 24);
        var measured = outcome.Measured.HasValue ? new FindingMeasurement
        {
            Aggregate = outcome.Aggregate == AggregateOperation.None ? null : outcome.Aggregate.ToString().ToLowerInvariant(),
            Value = outcome.Measured,
            Unit = rule.Aggregate?.Unit,
            Comparator = rule.Aggregate?.Comparator,
            Threshold = rule.Aggregate?.Threshold.NumberValue,
            ThresholdMet = verdict is "hit" or "shadow_hit",
            BasisPoints = rule.Aggregate?.Unit is "bp" or "ratioBp" or "percentBp" ? outcome.Measured : null
        } : null;
        var failedClosed = rule.OnUnknown == UnknownBehavior.Deny && verdict == "not_evaluated";
        return new AuditFinding
        {
            FindingId = "finding-" + identity,
            Type = nameof(AuditFinding),
            SchemaVersion = AuditVersions.SchemaVersion,
            OccurredAtMs = first is not null ? FactsSnapshot.TimeKey(first) : nowMs,
            RecordedAtMs = null,
            CreatedAtMs = nowMs,
            TeamId = first?.TeamId ?? snapshot.TeamId,
            SessionId = first?.SessionId,
            TurnId = first?.TurnId,
            ToolCallId = first?.ToolCallId,
            DecisionId = first?.DecisionId,
            CommandId = first?.CommandId,
            EventId = first?.EventId,
            RuleId = rule.RuleId,
            RuleVersion = rule.RuleVersion,
            RuleSchemaVersion = rule.RuleSchemaVersion,
            PolicyRevision = options?.PolicyRevision,
            Severity = rule.Emit.Severity,
            Status = status,
            Verdict = verdict,
            Shadow = rule.Shadow,
            Effect = rule.Emit.Effect,
            ReasonCode = failedClosed ? (rule.Emit.ReasonCode ?? "fail-closed") : rule.Emit.ReasonCode,
            Subject = subject,
            EvidenceRefs = evidenceIds.ToList(),
            TypedParams = paramsMap,
            MessageCode = rule.Emit.MessageCode,
            TemplateId = rule.Emit.TemplateId,
            DedupeKey = dedupeKey,
            GroupKey = outcome.GroupKey,
            Window = outcome.Window,
            Measured = measured,
            ConsecutiveCount = outcome.Aggregate == AggregateOperation.Consecutive ? (int)(outcome.Measured ?? 0) : null,
            SampleIds = evidenceIds.Take(32).ToList(),
            Suppression = suppression,
            DiagnosticCode = outcome.DiagnosticCode,
            CorrelationId = first?.CorrelationId,
            CausationId = first?.CausationId,
            TraceId = first?.TraceId
        };
    }

    private static void AddFinding(CompiledRule rule, AuditFinding finding, bool shadow, List<AuditFinding> online, List<AuditFinding> shadowList, ref int emittedOnline, EvaluationOptions? options, MutableCounters counters, List<RuleDiagnostic> diagnostics)
    {
        var limit = Math.Min(rule.Limits.MaxFindingsPerEval, options?.MaxFindingsPerEval ?? RuleLimits.MaxFindingsPerEval);
        if (shadow)
        {
            if (shadowList.Count >= limit) { counters.LimitReached++; diagnostics.Add(new RuleDiagnostic { Code = "LIMIT_FINDINGS", Message = "shadow finding limit reached", Pointer = "/" + rule.RuleId, RuleId = rule.RuleId }); return; }
            shadowList.Add(finding);
            return;
        }
        if (emittedOnline >= limit)
        {
            counters.LimitReached++;
            diagnostics.Add(new RuleDiagnostic { Code = "LIMIT_FINDINGS", Message = "maxFindingsPerEval reached", Pointer = "/" + rule.RuleId, RuleId = rule.RuleId });
            return;
        }
        online.Add(finding);
        emittedOnline++;
    }

    private sealed class MutableCounters
    {
        public int FactsScanned;
        public int GroupsEvaluated;
        public int Hits;
        public int ShadowHits;
        public int NoHits;
        public int NotEvaluated;
        public int Suppressed;
        public int LimitReached;
        public int UnknownFields;
    }
}
