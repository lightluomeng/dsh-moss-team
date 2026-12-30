using System.Text.Json;

namespace DshMossTeam.Audit;

public sealed record EvalContext(
    FactBase? Candidate,
    IReadOnlyList<FactBase> GroupFacts,
    IReadOnlyList<FactBase> SnapshotFacts,
    EvaluationAuthority Authority,
    FactsSnapshot Snapshot,
    long NowMs);

public static class FactFieldAccessor
{
    public static RuleValue Get(FactBase? fact, string field, EvalContext? context)
    {
        if (fact is null) return FromAuthority(field, context?.Authority) ?? RuleValue.Missing;
        var value = FromFact(fact, field, context);
        if (value.IsMissing)
        {
            var authority = FromAuthority(field, context?.Authority);
            if (authority is not null) return authority;
        }
        if (value.IsMissing && field.StartsWith("facets.", StringComparison.Ordinal))
        {
            var key = field["facets.".Length..];
            if (context?.Authority?.Facets != null && context.Authority.Facets.TryGetValue(key, out var facet)) return facet;
        }
        return value;
    }

    public static RuleValue GetElementField(RuleValue element, string field)
    {
        if (element.Kind != RuleValueKind.Object || element.ObjectValue is null) return RuleValue.Missing;
        if (element.ObjectValue.TryGetValue(field, out var direct)) return direct;
        var parts = field.Split('.');
        var current = element;
        foreach (var part in parts)
        {
            if (current.Kind != RuleValueKind.Object || current.ObjectValue is null || !current.ObjectValue.TryGetValue(part, out current)) return RuleValue.Missing;
        }
        return current;
    }

    private static RuleValue? FromAuthority(string field, EvaluationAuthority? authority)
    {
        if (authority is null || !authority.IsAuthorizable) return null;
        return field switch
        {
            "role" => RuleValue.From(authority.Role),
            "actorRole" => RuleValue.From(authority.Role),
            "leaderEpoch" => authority.LeaderEpoch.HasValue ? RuleValue.From(authority.LeaderEpoch.Value) : RuleValue.Null,
            "authoritySeq" => authority.AuthoritySeq.HasValue ? RuleValue.From(authority.AuthoritySeq.Value) : RuleValue.Null,
            "commander" => RuleValue.From(authority.CommanderEnabled.HasValue ? (authority.CommanderEnabled.Value ? "on" : "off") : null),
            "commanderEnabled" => authority.CommanderEnabled.HasValue ? RuleValue.From(authority.CommanderEnabled.Value) : RuleValue.Null,
            "coop.enabled" or "coopEnabled" or "contextFlags.coop" or "contextFlags.coopEnabled" => authority.CoopEnabled.HasValue ? RuleValue.From(authority.CoopEnabled.Value) : RuleValue.Null,
            "coopExpiresAtMs" or "coop.expiresAtMs" or "contextFlags.coopExpiresAtMs" => authority.CoopExpiresAtMs.HasValue ? RuleValue.From(authority.CoopExpiresAtMs.Value) : RuleValue.Null,
            "configRevision" or "contextFlags.configPolicyRevision" => RuleValue.From(authority.ConfigRevision),
            "toolsRevision" or "contextFlags.toolsRevision" => RuleValue.From(authority.ToolsRevision),
            "policyRevision" or "contextFlags.policyRevision" => RuleValue.From(authority.PolicyRevision),
            "ruleSetRevision" or "contextFlags.ruleSetRevision" => RuleValue.From(authority.RuleSetRevision),
            "contextFlags.commanderEnabled" => authority.CommanderEnabled.HasValue ? RuleValue.From(authority.CommanderEnabled.Value) : RuleValue.Null,
            "contextFlags.authoritySeq" => authority.AuthoritySeq.HasValue ? RuleValue.From(authority.AuthoritySeq.Value) : RuleValue.Null,
            "contextFlags.leaderEpoch" => authority.LeaderEpoch.HasValue ? RuleValue.From(authority.LeaderEpoch.Value) : RuleValue.Null,
            _ => null
        };
    }

    private static RuleValue FromFact(FactBase fact, string field, EvalContext? context)
    {
        var common = Common(fact, field);
        if (!common.IsMissing) return common;
        switch (fact)
        {
            case SessionFact s:
                return Session(s, field);
            case TurnFact t:
                return Turn(t, field, context);
            case ToolCallFact c:
                return ToolCall(c, field, context);
            case DecisionRecord d:
                return Decision(d, field, context);
            case AuthorityContextFact a:
                return Authority(a, field);
            case BoardFact b:
                return Board(b, field);
            case TeamRosterFact r:
                return Roster(r, field);
            case PatrolFact p:
                return Patrol(p, field);
            case DiscussionFact u:
                return Discussion(u, field);
            case DomainFact f:
                return Domain(f, field);
            default:
                return RuleValue.Missing;
        }
    }

    private static RuleValue Common(FactBase fact, string field)
    {
        return field switch
        {
            "factId" => RuleValue.From(fact.FactId),
            "type" => RuleValue.From(fact.Type),
            "schemaVersion" => RuleValue.From(fact.SchemaVersion),
            "occurredAtMs" => RuleValue.From(fact.OccurredAtMs),
            "recordedAtMs" => fact.RecordedAtMs.HasValue ? RuleValue.From(fact.RecordedAtMs.Value) : RuleValue.Null,
            "teamId" => RuleValue.From(fact.TeamId),
            "sessionId" => RuleValue.From(fact.SessionId),
            "turnId" => RuleValue.From(fact.TurnId),
            "toolCallId" => RuleValue.From(fact.ToolCallId),
            "decisionId" => RuleValue.From(fact.DecisionId),
            "commandId" => RuleValue.From(fact.CommandId),
            "eventId" => RuleValue.From(fact.EventId),
            "correlationId" => RuleValue.From(fact.CorrelationId),
            "causationId" => RuleValue.From(fact.CausationId),
            "traceId" => RuleValue.From(fact.TraceId),
            "sourceSeq" => fact.SourceSeq.HasValue ? RuleValue.From(fact.SourceSeq.Value) : RuleValue.Null,
            "actor.kind" => RuleValue.From(fact.Actor?.Kind ?? fact.ActorKind),
            "actor.id" => RuleValue.From(fact.Actor?.Id),
            "actor.role" => RuleValue.From(fact.Actor?.Role ?? fact.ActorRole),
            "actor.leaderEpoch" => fact.Actor?.LeaderEpoch.HasValue == true ? RuleValue.From(fact.Actor.LeaderEpoch.Value) : RuleValue.Null,
            "actorKind" => RuleValue.From(fact.ActorKind ?? fact.Actor?.Kind),
            "actorRole" => RuleValue.From(fact.ActorRole ?? fact.Actor?.Role),
            "atMs" => RuleValue.From(FactsSnapshot.TimeKey(fact)),
            _ => RuleValue.Missing
        };
    }

    private static RuleValue Session(SessionFact s, string field)
    {
        return field switch
        {
            "preset" => RuleValue.From(s.Preset),
            "status" => RuleValue.From(s.Status),
            "startedAtMs" => s.StartedAtMs.HasValue ? RuleValue.From(s.StartedAtMs.Value) : RuleValue.Null,
            "endedAtMs" => s.EndedAtMs.HasValue ? RuleValue.From(s.EndedAtMs.Value) : RuleValue.Null,
            "lastSeenAtMs" => s.LastSeenAtMs.HasValue ? RuleValue.From(s.LastSeenAtMs.Value) : RuleValue.Null,
            "roleHint" => RuleValue.From(s.RoleHint),
            "memberId" => RuleValue.From(s.MemberId),
            "rootSessionId" => RuleValue.From(s.RootSessionId),
            "parentSessionId" => RuleValue.From(s.ParentSessionId),
            "sourceWatermark.lastAppliedSourceSeq" => RuleValue.From(s.SourceWatermark?.LastAppliedSourceSeq ?? 0),
            "sourceWatermark.generation" => RuleValue.From(s.SourceWatermark?.Generation ?? 0),
            _ => RuleValue.Missing
        };
    }

    private static RuleValue Turn(TurnFact t, string field, EvalContext? context)
    {
        return field switch
        {
            "sessionTurnNo" => RuleValue.From(t.SessionTurnNo ?? 0),
            "startedAtMs" => RuleValue.From(t.StartedAtMs ?? t.OccurredAtMs),
            "endedAtMs" => t.EndedAtMs.HasValue ? RuleValue.From(t.EndedAtMs.Value) : RuleValue.Null,
            "durationMs" => t.DurationMs.HasValue ? RuleValue.From(t.DurationMs.Value) : (t.EndedAtMs.HasValue && t.StartedAtMs.HasValue ? RuleValue.From(t.EndedAtMs.Value - t.StartedAtMs.Value) : RuleValue.Null),
            "roleAtStart" => RuleValue.From(t.RoleAtStart ?? (context?.Authority is { IsAuthorizable: true } ? context.Authority.Role : null)),
            "status" => RuleValue.From(AuditVocabulary.NormalizeTurnStatus(t.Status)),
            "sourceKind" => RuleValue.From(t.SourceKind),
            "selfIds" => RuleValue.FromArray(t.SelfIds.Select(RuleValue.From)),
            "selfSessionId" => RuleValue.From(t.SelfSessionId),
            "selfMemberId" => RuleValue.From(t.SelfMemberId),
            "leaderEpochAtStart" => t.LeaderEpochAtStart.HasValue ? RuleValue.From(t.LeaderEpochAtStart.Value) : RuleValue.Null,
            "provider" => RuleValue.From(t.Provider),
            "model" => RuleValue.From(t.Model),
            "usage.inputTokens" => Nullable(t.Usage?.InputTokens),
            "usage.outputTokens" => Nullable(t.Usage?.OutputTokens),
            "usage.cacheRead" => Nullable(t.Usage?.CacheRead),
            "usage.cacheWrite" => Nullable(t.Usage?.CacheWrite),
            "usage.reasoning" => Nullable(t.Usage?.Reasoning),
            "usage.nullReasons" => RuleValue.FromArray((t.Usage?.NullReasons ?? new()).Select(RuleValue.From)),
            "timing.wallMs" => Nullable(t.Timing?.WallMs),
            "timing.firstTokenMs" => Nullable(t.Timing?.FirstTokenMs),
            "timing.modelMs" => Nullable(t.Timing?.ModelMs),
            "stepCount" => Nullable(t.StepCount),
            "toolCallCount" => Nullable(t.ToolCallCount),
            "errorCount" => Nullable(t.ErrorCount),
            "finalOutcome" => RuleValue.From(t.FinalOutcome),
            "sourceWatermark.lastAppliedSourceSeq" => RuleValue.From(t.SourceWatermark?.LastAppliedSourceSeq ?? 0),
            "sourceWatermark.generation" => RuleValue.From(t.SourceWatermark?.Generation ?? 0),
            _ => RuleValue.Missing
        };
    }

    private static RuleValue ToolCall(ToolCallFact c, string field, EvalContext? context)
    {
        return field switch
        {
            "toolName" => RuleValue.From(c.ToolName),
            "toolCategory" => RuleValue.From(c.ToolCategory),
            "status" => RuleValue.From(AuditVocabulary.NormalizeToolStatus(c)),
            "outcome" => RuleValue.From(AuditVocabulary.NormalizeToolOutcome(c)),
            "phase" => RuleValue.From(c.Phase),
            "startedAtMs" => RuleValue.From(c.StartedAtMs ?? c.OccurredAtMs),
            "endedAtMs" => c.EndedAtMs.HasValue ? RuleValue.From(c.EndedAtMs.Value) : RuleValue.Null,
            "durationMs" => c.DurationMs.HasValue ? RuleValue.From(c.DurationMs.Value) : RuleValue.Null,
            "attempts" => RuleValue.From(c.Attempts ?? 1),
            "errorCode" => RuleValue.From(c.ErrorCode),
            "role" => RuleValue.From(c.ActorRole ?? c.Actor?.Role ?? (context?.Authority is { IsAuthorizable: true } ? context.Authority.Role : null)),
            "actorRole" => RuleValue.From(c.ActorRole ?? c.Actor?.Role),
            "leaderEpoch" => c.LeaderEpoch.HasValue ? RuleValue.From(c.LeaderEpoch.Value) : RuleValue.Null,
            "stepNo" => Nullable(c.StepNo),
            "resultSizeBytes" => Nullable(c.ResultSizeBytes),
            "resultTruncated" => c.ResultTruncated.HasValue ? RuleValue.From(c.ResultTruncated.Value) : RuleValue.Null,
            "resultItemCount" => Nullable(c.ResultItemCount),
            "truncatedCount" => Nullable(c.TruncatedCount),
            "summaryHash" => RuleValue.From(c.SummaryHash),
            "paramFacts" => RuleValue.FromArray((c.ParamFacts ?? new()).Select(p => RuleValue.FromObjectMap(new Dictionary<string, RuleValue>
            {
                ["name"] = RuleValue.From(p.Name),
                ["value"] = p.Value.HasValue ? RuleValue.FromJson(p.Value.Value) : RuleValue.Null,
                ["policyRevision"] = RuleValue.From(p.PolicyRevision),
                ["extractorVersion"] = RuleValue.From(p.ExtractorVersion),
                ["redacted"] = RuleValue.From(p.Redacted)
            }))),
            "timing.wallMs" => Nullable(c.Timing?.WallMs),
            "timing.queueMs" => Nullable(c.Timing?.QueueMs),
            "timing.executeMs" => Nullable(c.Timing?.ExecuteMs),
            "source" => RuleValue.From(c.Source),
            "teamReply" => c.TeamReply.HasValue ? RuleValue.From(c.TeamReply.Value) : RuleValue.From(c.ToolCategory == "team-reply"),
            "targetSessionId" => RuleValue.From(c.TargetSessionId),
            "contextFlags.coop" or "contextFlags.coopEnabled" or "coop.enabled" or "coopEnabled" => AuthorityBool(context, a => a.CoopEnabled),
            "contextFlags.commanderEnabled" or "commanderEnabled" => AuthorityBool(context, a => a.CommanderEnabled),
            _ => RuleValue.Missing
        };
    }

    private static RuleValue Decision(DecisionRecord d, string field, EvalContext? context)
    {
        return field switch
        {
            "recordId" => RuleValue.From(d.RecordId),
            "decisionId" => RuleValue.From(string.IsNullOrEmpty(d.DecisionId) ? d.DecisionId : d.DecisionId),
            "outcome" => RuleValue.From(d.Outcome),
            "policyOutcome" => RuleValue.From(d.PolicyOutcome),
            "decidedAtMs" => RuleValue.From(d.DecidedAtMs),
            "latencyMs" => Nullable(d.LatencyMs),
            "hook.name" => RuleValue.From(d.HookName),
            "hook.kind" => RuleValue.From(d.HookKind),
            "hook.version" => RuleValue.From(d.HookVersion),
            "channel" => RuleValue.From(d.Channel),
            "policyRevision" => RuleValue.From(d.PolicyRevision ?? d.ContextFlags?.PolicyRevision),
            "configRevision" => RuleValue.From(d.ConfigRevision ?? d.ContextFlags?.ConfigPolicyRevision),
            "authoritySeq" => d.AuthoritySeq.HasValue ? RuleValue.From(d.AuthoritySeq.Value) : RuleValue.Null,
            "leaderEpoch" => d.LeaderEpoch.HasValue ? RuleValue.From(d.LeaderEpoch.Value) : RuleValue.Null,
            "role" => RuleValue.From(d.Role ?? d.Actor?.Role ?? (context?.Authority is { IsAuthorizable: true } ? context.Authority.Role : null)),
            "commander" => RuleValue.From(d.Commander),
            "commanderEnabled" => d.ContextFlags?.CommanderEnabled.HasValue == true ? RuleValue.From(d.ContextFlags.CommanderEnabled.Value) : AuthorityBool(context, a => a.CommanderEnabled),
            "toolsRevision" => RuleValue.From(d.ToolsRevision ?? d.ContextFlags?.ToolsRevision),
            "ruleSetRevision" => RuleValue.From(d.RuleSetRevision ?? d.ContextFlags?.RuleSetRevision),
            "ruleId" => RuleValue.From(d.RuleId),
            "ruleVersion" => RuleValue.From(d.RuleVersion),
            "reasonCode" => RuleValue.From(d.ReasonCode),
            "messageCode" => RuleValue.From(d.MessageCode),
            "templateId" => RuleValue.From(d.TemplateId),
            "templateRevision" => RuleValue.From(d.TemplateRevision),
            "typedParams" => d.TypedParams is null ? RuleValue.Null : RuleValue.FromJson(JsonSerializer.SerializeToElement(d.TypedParams, AuditJson.Options)),
            "subject" => d.Subject.HasValue ? RuleValue.FromJson(d.Subject.Value) : RuleValue.Null,
            "evidenceRefs" => RuleValue.FromArray(d.EvidenceRefs.Select(RuleValue.From)),
            "resolvedActions" => RuleValue.FromArray(d.ResolvedActions.Select(RuleValue.From)),
            "contextFlags.coop" or "contextFlags.coopEnabled" or "coop.enabled" or "coopEnabled" => d.ContextFlags?.CoopEnabled.HasValue == true ? RuleValue.From(d.ContextFlags.CoopEnabled.Value) : AuthorityBool(context, a => a.CoopEnabled),
            "contextFlags.commanderEnabled" => d.ContextFlags?.CommanderEnabled.HasValue == true ? RuleValue.From(d.ContextFlags.CommanderEnabled.Value) : AuthorityBool(context, a => a.CommanderEnabled),
            "contextFlags.coopExpiresAtMs" => Nullable(d.ContextFlags?.CoopExpiresAtMs),
            "contextFlags.toolsRevision" => RuleValue.From(d.ContextFlags?.ToolsRevision),
            "contextFlags.configPolicyRevision" => RuleValue.From(d.ContextFlags?.ConfigPolicyRevision),
            "contextFlags.ruleSetRevision" => RuleValue.From(d.ContextFlags?.RuleSetRevision),
            "contextFlags.authoritySeq" => Nullable(d.ContextFlags?.AuthoritySeq),
            "contextFlags.leaderEpoch" => Nullable(d.ContextFlags?.LeaderEpoch),
            "retryable" => d.Retryable.HasValue ? RuleValue.From(d.Retryable.Value) : RuleValue.Null,
            "applicationId" => RuleValue.From(d.ApplicationId),
            _ => RuleValue.Missing
        };
    }

    private static RuleValue Authority(AuthorityContextFact a, string field)
    {
        return field switch
        {
            "observedAtMs" => RuleValue.From(a.ObservedAtMs ?? a.OccurredAtMs),
            "initialized" => a.Initialized.HasValue ? RuleValue.From(a.Initialized.Value) : RuleValue.Null,
            "available" => a.Available.HasValue ? RuleValue.From(a.Available.Value) : RuleValue.Null,
            "status" => RuleValue.From(a.Status),
            "incarnation" => RuleValue.From(a.Incarnation),
            "authoritySeq" => RuleValue.From(a.AuthoritySeq),
            "leaderEpoch" => RuleValue.From(a.LeaderEpoch),
            "role" => RuleValue.From(a.Role ?? a.ActorRole),
            "actorRole" => RuleValue.From(a.ActorRole),
            "actorSessionId" => RuleValue.From(a.ActorSessionId),
            "leaderSessionId" => RuleValue.From(a.LeaderSessionId),
            "configRevision" => RuleValue.From(a.ConfigRevision),
            "toolsRevision" => RuleValue.From(a.ToolsRevision),
            "policyRevision" => RuleValue.From(a.PolicyRevision),
            "ruleSetRevision" => RuleValue.From(a.RuleSetRevision),
            "commander" => RuleValue.From(a.Commander),
            "commanderEnabled" => (a.CommanderEnabled ?? (a.Commander == null ? null : a.Commander.Equals("on", StringComparison.OrdinalIgnoreCase))).HasValue ? RuleValue.From((a.CommanderEnabled ?? (a.Commander == null ? null : a.Commander.Equals("on", StringComparison.OrdinalIgnoreCase))).Value) : RuleValue.Null,
            "coop.enabled" or "coopEnabled" => (a.Coop?.Enabled ?? a.CoopEnabled).HasValue ? RuleValue.From((a.Coop?.Enabled ?? a.CoopEnabled).Value) : RuleValue.Null,
            "coop.expiresAtMs" or "coopExpiresAtMs" => Nullable(a.Coop?.ExpiresAtMs ?? a.CoopExpiresAtMs),
            "coop.status" => RuleValue.From(a.Coop?.Status),
            "facets" => a.Facets is null ? RuleValue.Null : RuleValue.FromJson(JsonSerializer.SerializeToElement(a.Facets, AuditJson.Options)),
            "whitelistRevision" => RuleValue.From(a.WhitelistRevision),
            _ => RuleValue.Missing
        };
    }

    private static RuleValue Board(BoardFact b, string field)
    {
        return field switch
        {
            "observedAtMs" => RuleValue.From(b.ObservedAtMs),
            "treeRev" => RuleValue.From(b.TreeRev),
            "workNodes" => RuleValue.FromJson(JsonSerializer.SerializeToElement(b.WorkNodes, AuditJson.Options)),
            "workNodes.length" => RuleValue.From(b.WorkNodes.Count),
            "inconsistencies" => RuleValue.FromJson(JsonSerializer.SerializeToElement(b.Inconsistencies, AuditJson.Options)),
            "complete" => RuleValue.From(b.Complete),
            _ => RuleValue.Missing
        };
    }

    private static RuleValue Roster(TeamRosterFact r, string field)
    {
        return field switch
        {
            "observedAtMs" => RuleValue.From(r.ObservedAtMs),
            "available" => RuleValue.From(r.Available),
            "reason" => RuleValue.From(r.Reason),
            "members" => RuleValue.FromJson(JsonSerializer.SerializeToElement(r.Members, AuditJson.Options)),
            "runningNames" => RuleValue.FromArray(r.RunningNames.Select(RuleValue.From)),
            _ => RuleValue.Missing
        };
    }

    private static RuleValue Patrol(PatrolFact p, string field)
    {
        return field switch
        {
            "observedAtMs" => RuleValue.From(p.ObservedAtMs),
            "want" => p.Want.HasValue ? RuleValue.From(p.Want.Value) : RuleValue.Null,
            "own" => p.Own.HasValue ? RuleValue.From(p.Own.Value) : RuleValue.Null,
            "ownPaused" => p.OwnPaused.HasValue ? RuleValue.From(p.OwnPaused.Value) : RuleValue.Null,
            "boardOpen" => p.BoardOpen.HasValue ? RuleValue.From(p.BoardOpen.Value) : RuleValue.Null,
            "reason" => RuleValue.From(p.Reason),
            "snapshotId" => RuleValue.From(p.SnapshotId),
            _ => RuleValue.Missing
        };
    }

    private static RuleValue Discussion(DiscussionFact u, string field)
    {
        if (field.StartsWith("discussion.", StringComparison.Ordinal)) field = field["discussion.".Length..];
        return field switch
        {
            "observedAtMs" => RuleValue.From(u.ObservedAtMs),
            "available" => RuleValue.From(u.Available),
            "reason" => RuleValue.From(u.Reason),
            "hasActiveRound" => RuleValue.From(u.HasActiveRound),
            "round" => RuleValue.From(u.Round),
            "revision" => RuleValue.From(u.Revision),
            "total" => RuleValue.From(u.Total),
            "pending" => RuleValue.From(u.Pending),
            "answered" => RuleValue.From(u.Answered),
            "awaitingLeader" => RuleValue.From(u.AwaitingLeader),
            "counts" => u.Counts is null ? RuleValue.Null : RuleValue.FromJson(JsonSerializer.SerializeToElement(u.Counts, AuditJson.Options)),
            "status" => RuleValue.From(u.Status),
            _ => RuleValue.Missing
        };
    }

    private static RuleValue Domain(DomainFact f, string field)
    {
        if (field == "eventId") return RuleValue.From(f.EventId);
        if (field == "eventType") return RuleValue.From(f.EventType);
        if (field == "typeVersion") return RuleValue.From(f.TypeVersion);
        if (field == "schemaVersionOfEvent") return RuleValue.From(f.SchemaVersionOfEvent);
        if (field == "atMs") return RuleValue.From(f.AtMs);
        if (field == "feedSeq") return RuleValue.From(f.FeedSeq);
        if (field == "payloadSchemaVersion") return RuleValue.From(f.PayloadSchemaVersion);
        if (field == "sourceLocalSeq") return f.SourceLocalSeq.HasValue ? RuleValue.From(f.SourceLocalSeq.Value) : RuleValue.Null;
        if (field == "payload") return f.Payload.HasValue ? RuleValue.FromJson(f.Payload.Value) : RuleValue.Null;
        if (field.StartsWith("payload.", StringComparison.Ordinal))
        {
            if (!FieldRegistry.IsDomainEventType(f.EventType) || !f.Payload.HasValue || f.Payload.Value.ValueKind != JsonValueKind.Object) return RuleValue.Missing;
            var name = field["payload.".Length..];
            return f.Payload.Value.TryGetProperty(name, out var value) ? RuleValue.FromJson(value) : RuleValue.Missing;
        }
        return RuleValue.Missing;
    }

    private static RuleValue Nullable(long? value) => value.HasValue ? RuleValue.From(value.Value) : RuleValue.Null;
    private static RuleValue Nullable(int? value) => value.HasValue ? RuleValue.From(value.Value) : RuleValue.Null;

    private static RuleValue AuthorityBool(EvalContext? context, Func<EvaluationAuthority, bool?> getter)
    {
        var authority = context?.Authority;
        if (authority is null || !authority.IsAuthorizable) return RuleValue.Missing;
        var value = getter(authority);
        return value.HasValue ? RuleValue.From(value.Value) : RuleValue.Null;
    }
}
