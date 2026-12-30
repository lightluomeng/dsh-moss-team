using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Orleans;
using Orleans.Transactions.Abstractions;

namespace DshMossTeam.Platform;

public interface IDiscussionGrain : IGrainWithStringKey, IOutboxSource
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionReadResult> ReadAsync(DiscussionActor actor, DiscussionReadQuery query);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionRoundDetail?> GetRoundAsync(DiscussionActor actor, int? round = null);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionWriteReceipt> WriteAsync(DiscussionActor actor, DiscussionWriteCommand command);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionWriteReceipt> AnswerAsync(DiscussionActor actor, DiscussionAnswerCommand command);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionSummary> GetSummaryAsync();
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionRequestReceipt> RequestAsync(DiscussionActor actor, DiscussionRequestCommand command);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<List<DiscussionRequestState>> ReadRequestsAsync(DiscussionActor actor, DiscussionRequestsQuery query);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<List<DiscussionRequestState>> ListPendingDeliveriesAsync(DiscussionActor actor, int limit, bool includeFailed = false);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionRequestState?> GetRequestAsync(DiscussionActor actor, string requestId);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionDeliveryOutcome?> ClaimDeliveryAsync(DiscussionActor actor, string requestId, string deliveryId, int attempt);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionDeliveryOutcome> RecordDeliveryOutcomeAsync(DiscussionActor actor, DiscussionRequestDeliveryUpdate update);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionDeliveryOutcome?> CancelRequestAsync(DiscussionActor actor, string requestId, string? reason = null);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<DiscussionDeliverySummary> GetDeliverySummaryAsync(DiscussionActor actor);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync();
}

public interface ITaskCommentGrain : IGrainWithStringKey, IOutboxSource
{
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<CommentAppendReceipt> AppendAsync(DiscussionActor actor, TaskCommentCommand command);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<CommentPage> ListAsync(DiscussionActor actor, CommentPageQuery query);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<CommentBody?> GetAsync(DiscussionActor actor, string commentId);
    [Transaction(TransactionOption.CreateOrJoin)]
    Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync();
}

internal static class DiscussionAuthority
{
    public static async Task<TeamState> LoadTeamAsync(IGrainFactory grains, string teamId)
    {
        try
        {
            return await grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(teamId)).GetStateAsync().ConfigureAwait(true);
        }
        catch (Exception ex) when (DiscussionErrors.Find(ex) is null)
        {
            throw DiscussionErrors.Fail("team-unavailable", "team authority unavailable");
        }
    }

    public static bool IsLeader(TeamState team, DiscussionActor actor) =>
        actor is not null
        && !DiscussionCodec.IsUserActor(actor)
        && !string.Equals(actor.ActorKind, "system", StringComparison.OrdinalIgnoreCase)
        && !string.IsNullOrWhiteSpace(team.LeaderSessionId)
        && string.Equals(team.LeaderSessionId, actor.SessionId, StringComparison.Ordinal);

    public static bool IsActiveTeamSession(TeamState team, DiscussionActor actor)
    {
        if (actor is null || DiscussionCodec.IsUserActor(actor) || string.Equals(actor.ActorKind, "system", StringComparison.OrdinalIgnoreCase) || string.IsNullOrWhiteSpace(actor.SessionId)) return false;
        if (IsLeader(team, actor)) return true;
        if (team.SessionIndex is null || team.MemberIndex is null) return false;
        return team.SessionIndex.TryGetValue(actor.SessionId!, out var memberId)
            && team.MemberIndex.TryGetValue(memberId, out var entry)
            && string.Equals(entry.Status, "active", StringComparison.Ordinal);
    }

    public static void RequireLeader(TeamState team, DiscussionActor actor, long? expectedLeaderEpoch)
    {
        DiscussionCodec.EnsureActorShape(actor);
        DiscussionErrors.Require(!DiscussionCodec.IsUserActor(actor) && !string.Equals(actor.ActorKind, "system", StringComparison.OrdinalIgnoreCase), "forbidden", "forbidden");
        DiscussionErrors.Require(IsLeader(team, actor), "forbidden", "forbidden");
        if (expectedLeaderEpoch.HasValue)
            DiscussionErrors.Require(expectedLeaderEpoch.Value == team.LeaderEpoch, "stale_leader_epoch", $"expected leader epoch {expectedLeaderEpoch.Value}, current {team.LeaderEpoch}");
    }

    public static void RequireReader(TeamState team, DiscussionActor actor)
    {
        DiscussionCodec.EnsureActorShape(actor);
        if (DiscussionCodec.IsUserActor(actor) || string.Equals(actor.ActorKind, "system", StringComparison.OrdinalIgnoreCase)) return;
        DiscussionErrors.Require(IsActiveTeamSession(team, actor), "forbidden", "forbidden");
    }

    public static void RequireCommentWriter(TeamState team, DiscussionActor actor)
    {
        DiscussionCodec.EnsureActorShape(actor);
        DiscussionErrors.Require(!DiscussionCodec.IsUserActor(actor) && !string.Equals(actor.ActorKind, "system", StringComparison.OrdinalIgnoreCase), "forbidden", "forbidden");
        DiscussionErrors.Require(IsActiveTeamSession(team, actor), "forbidden", "forbidden");
    }

    public static void RequireAnswerActor(TeamState team, DiscussionActor actor, long? expectedLeaderEpoch)
    {
        DiscussionCodec.EnsureActorShape(actor);
        if (DiscussionCodec.IsUserActor(actor)) return;
        RequireLeader(team, actor, expectedLeaderEpoch);
    }

    public static void RequireHostActor(DiscussionActor actor)
    {
        DiscussionCodec.EnsureActorShape(actor);
        DiscussionErrors.Require(DiscussionCodec.IsUserActor(actor) || string.Equals(actor.ActorKind, "system", StringComparison.OrdinalIgnoreCase), "forbidden", "forbidden");
    }

    public static void RequireRequestActor(TeamState team, DiscussionActor actor, long? expectedLeaderEpoch)
    {
        DiscussionCodec.EnsureActorShape(actor);
        if (DiscussionCodec.IsUserActor(actor) || string.Equals(actor.ActorKind, "system", StringComparison.OrdinalIgnoreCase)) return;
        RequireLeader(team, actor, expectedLeaderEpoch);
    }

    public static string? MemberIdOf(TeamState team, DiscussionActor actor)
    {
        if (actor.SessionId is null || string.Equals(actor.ActorKind, "system", StringComparison.OrdinalIgnoreCase)) return null;
        if (IsLeader(team, actor)) return team.LeaderMemberId;
        if (team.SessionIndex is not null && team.SessionIndex.TryGetValue(actor.SessionId, out var memberId)) return memberId;
        return null;
    }

    public static string KindOf(TeamState team, DiscussionActor actor)
    {
        if (DiscussionCodec.IsUserActor(actor)) return "user";
        if (string.Equals(actor.ActorKind, "system", StringComparison.OrdinalIgnoreCase)) return "system";
        return "session";
    }
}

internal sealed class DiscussionActorInfo
{
    public string Kind { get; init; } = "system";
    public string? SessionId { get; init; }
    public string? MemberId { get; init; }
}

public sealed class DiscussionGrain : Grain, IDiscussionGrain
{
    public const int MaxOutboxEvents = OutboxRules.DefaultMaxEvents;
    public const int MaxOutboxBytes = OutboxRules.DefaultMaxBytes;
    private readonly ITransactionalState<DiscussionState> _state;
    private readonly IGrainFactory _grains;
    private readonly IServiceProvider _services;
    private readonly OutboxCommittedReaderRegistry _outboxReader;
    private readonly Dictionary<string, DiscussionIssuedOutboxBatch> _issuedBatches = new(StringComparer.Ordinal);

    public DiscussionGrain([TransactionalState("discussion")] ITransactionalState<DiscussionState> state, IGrainFactory grains, IServiceProvider services, OutboxCommittedReaderRegistry outboxReader)
    {
        _state = state;
        _grains = grains;
        _services = services;
        _outboxReader = outboxReader;
    }

    private string TeamId => DiscussionKeys.TeamIdOfDiscussionKey(this.GetPrimaryKeyString());
    private string SourceGrainKey => DiscussionKeys.DiscussionKey(TeamId);
    private string StreamId => "discussion:" + TeamId;

    private static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static int LimitEvents(DiscussionState state) => Math.Clamp(DiscussionOutboxTestHooks.MaxEvents ?? (state.OutboxMaxEvents > 0 ? state.OutboxMaxEvents : MaxOutboxEvents), 1, OutboxRules.MaxEventsHard);
    private static int LimitBytes(DiscussionState state) => Math.Clamp(DiscussionOutboxTestHooks.MaxBytes ?? (state.OutboxMaxBytes > 0 ? state.OutboxMaxBytes : MaxOutboxBytes), 1, OutboxRules.MaxBytesHard);

    private async Task EnsureDirectoryAsync()
    {
        await OutboxDirectoryHelper.EnsureRegisteredAsync(_services, _grains, TeamId, SourceGrainKey, StreamId).ConfigureAwait(true);
    }

    private static void NormalizeState(DiscussionState state, string teamId, long now)
    {
        state.TeamId = teamId;
        state.Rounds ??= new List<DiscussionRoundState>();
        state.ProcessedCommands ??= new List<DiscussionProcessedCommandState>();
        state.Outbox ??= new List<OutboxEnvelope>();
        state.Requests ??= new List<DiscussionRequestState>();
        state.RecentAckedBatches ??= new List<AckedOutboxBatch>();
        if (state.CreatedAtMs <= 0) state.CreatedAtMs = now;
        if (state.NextRoundSeq < 1) state.NextRoundSeq = Math.Max(1, state.Rounds.Count == 0 ? 1 : state.Rounds.Max(r => r.Round) + 1);
        if (state.NextRequestSeq < 1) state.NextRequestSeq = 1;
        if (state.NextLocalSeq < 1) state.NextLocalSeq = 1;
        if (state.OutboxMaxEvents <= 0) state.OutboxMaxEvents = OutboxRules.DefaultMaxEvents;
        if (state.OutboxMaxBytes <= 0) state.OutboxMaxBytes = OutboxRules.DefaultMaxBytes;
        state.OutboxMaxEvents = Math.Clamp(state.OutboxMaxEvents, 1, OutboxRules.MaxEventsHard);
        state.OutboxMaxBytes = Math.Clamp(state.OutboxMaxBytes, 1, OutboxRules.MaxBytesHard);
        if (state.Outbox.Count > 0)
        {
            state.OutboxBytes = OutboxStateOps.BytesOf(state.Outbox);
            state.NextLocalSeq = Math.Max(state.NextLocalSeq, state.Outbox.Max(e => e.LocalSeq) + 1);
        }
        else state.OutboxBytes = 0;
        foreach (var round in state.Rounds)
        {
            round.Scope ??= new DiscussionScopeState();
            round.Scope.TaskIds ??= new List<string>();
            round.Items ??= new List<DiscussionItemState>();
            if (round.Status == "open") round.Status = "active";
            foreach (var item in round.Items)
            {
                item.SourceRefs ??= new List<string>();
                item.Options ??= new List<DiscussionOptionState>();
                if (item.Answer is not null) item.Answer.Selected ??= new List<string>();
            }
        }
    }

    private static DiscussionRoundState? FindCurrent(DiscussionState state) => state.Rounds.FirstOrDefault(r => r.Round == state.CurrentRound);

    private static string NormalizeCommandId(string? raw)
    {
        var value = (raw ?? "").Trim();
        if (value.Length == 0) return "dcmd-" + Guid.NewGuid().ToString("N");
        DiscussionErrors.Require(value.Length <= 128 && !DiscussionCodec.HasDisallowedControl(value, false), "invalid-input", "commandId 非法");
        return value;
    }

    private static DiscussionProcessedCommandState? FindProcessed(DiscussionState state, string commandId) =>
        state.ProcessedCommands.FirstOrDefault(p => string.Equals(p.CommandId, commandId, StringComparison.Ordinal));

    private static void StoreProcessed(DiscussionState state, string commandId, string fingerprint, string kind, DiscussionWriteReceipt receipt, long now)
    {
        state.ProcessedCommands.Add(new DiscussionProcessedCommandState { CommandId = commandId, Fingerprint = fingerprint, Kind = kind, Receipt = DiscussionDomain.CloneReceipt(receipt), StoredAtMs = now });
        if (state.ProcessedCommands.Count > DiscussionRules.MaxProcessedCommands) state.ProcessedCommands.RemoveRange(0, state.ProcessedCommands.Count - DiscussionRules.MaxProcessedCommands);
    }

    private static DiscussionWriteReceipt ReceiptOf(DiscussionWriteReceipt stored, bool replayed)
    {
        var clone = DiscussionDomain.CloneReceipt(stored);
        clone.Replayed = replayed;
        return clone;
    }

    private static void Conflict(DiscussionState state)
    {
        throw DiscussionErrors.Fail("revision-conflict", $"讨论板已更新到 revision {state.Revision}（可能有新的回答或发布）。请先重读最新板面，再基于最新结果重试；不要覆盖已有答案。", new Dictionary<string, string>
        {
            ["revision"] = state.Revision.ToString(),
            ["round"] = state.CurrentRound.ToString(),
        });
    }

    private static string EventStatusOf(DiscussionRoundState round)
    {
        if (round.ArchivedAtMs.HasValue || round.Status == "archived") return "archived";
        if (round.Status == "closed") return "closed";
        return "active";
    }

    private OutboxEnvelope BuildDiscussionUpdated(string sourceGrainKey, DiscussionRoundState round, DiscussionCounts counts, long revision, long now, ulong localSeq, DiscussionActorInfo actor, string commandId)
    {
        var payload = new Dictionary<string, object?>
        {
            ["round"] = round.Round,
            ["revision"] = revision,
            ["totalCount"] = counts.Total,
            ["pendingCount"] = counts.Pending,
            ["awaitingLeaderCount"] = counts.AwaitingLeader,
            ["status"] = EventStatusOf(round),
            ["mode"] = string.IsNullOrEmpty(round.Mode) ? "discussion" : round.Mode,
        };
        return OutboxEnvelopeFactory.BuildEnvelope(sourceGrainKey, StreamId, localSeq, OutboxEvents.DiscussionUpdated, OutboxEvents.V1, now, actor.Kind, actor.SessionId, actor.MemberId, commandId, payload);
    }

    private static void AppendEnvelopes(DiscussionState state, IReadOnlyList<OutboxEnvelope> drafts)
    {
        if (drafts.Count == 0) return;
        var bytes = OutboxStateOps.BytesOf(drafts);
        state.Outbox.AddRange(drafts);
        state.OutboxBytes += bytes;
        state.OutboxGeneration += 1;
        state.NextLocalSeq = Math.Max(state.NextLocalSeq, drafts.Max(d => d.LocalSeq) + 1);
    }

    private static List<DiscussionItemInput> RequireAddItems(List<DiscussionItemInput>? raw)
    {
        if (raw is null || raw.Count == 0) throw DiscussionErrors.Fail("invalid-input", "addItems 必须是非空数组");
        if (raw.Count > DiscussionRules.MaxItems) throw DiscussionErrors.Fail("too-many-items", $"addItems 最多 {DiscussionRules.MaxItems} 项");
        return raw;
    }

    private static List<string> NormalizeItemIds(List<string>? raw)
    {
        var list = raw ?? new List<string>();
        if (list.Count == 0 || list.Count > DiscussionRules.MaxItemIds) throw DiscussionErrors.Fail("invalid-input", "itemIds 必须是 1–50 个非空字符串");
        var result = new List<string>();
        foreach (var item in list)
        {
            var value = (item ?? "").Trim();
            if (value.Length == 0) throw DiscussionErrors.Fail("invalid-input", "itemIds 必须是 1–50 个非空字符串");
            if (!result.Contains(value, StringComparer.Ordinal)) result.Add(value);
        }
        return result;
    }

    private static string? NormalizeDispositionText(string? raw)
    {
        if (raw is null) return null;
        var value = raw.Trim();
        if (value.Length == 0) return null;
        if (DiscussionCodec.CpLen(value) > DiscussionRules.MaxDispositionText) throw DiscussionErrors.Fail("text-too-long", "处置说明不能超过 500 字");
        if (DiscussionCodec.HasDisallowedControl(value, true)) throw DiscussionErrors.Fail("invalid-input", "处置说明含非法控制字符");
        return value;
    }

    private static List<(DiscussionItemState Item, DiscussionAnswerState Answer)> PrepareAnswers(DiscussionRoundState round, List<DiscussionAnswerInput>? raw)
    {
        var prepared = new List<(DiscussionItemState, DiscussionAnswerState)>();
        if (raw is null) return prepared;
        if (raw.Count == 0) throw DiscussionErrors.Fail("invalid-input", "answers 必须是非空数组");
        if (raw.Count > DiscussionRules.MaxAnswerBatch) throw DiscussionErrors.Fail("invalid-input", $"answers 最多 {DiscussionRules.MaxAnswerBatch} 项");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var answer in raw)
        {
            if (answer is null) throw DiscussionErrors.Fail("invalid-answer", "answer 必须是对象", new Dictionary<string, string> { ["field"] = "answer", ["reason"] = "type" });
            var itemId = (answer.ItemId ?? "").Trim();
            if (itemId.Length == 0) throw DiscussionErrors.Fail("invalid-input", "answers[].itemId 必填");
            if (!seen.Add(itemId)) throw DiscussionErrors.Fail("invalid-input", $"answers 中 itemId 重复：{itemId}");
            var item = round.Items.FirstOrDefault(i => string.Equals(i.Id, itemId, StringComparison.Ordinal)) ?? throw DiscussionErrors.Fail("item-not-found", $"讨论点不存在：{itemId}");
            if (item.Disposition == "removed") throw DiscussionErrors.Fail("item-removed", $"讨论点 {itemId} 已被移除");
            var normalized = DiscussionDomain.NormalizeAnswerInput(item, answer);
            prepared.Add((item, normalized));
        }
        return prepared;
    }

    private static bool ApplyPreparedAnswers(List<(DiscussionItemState Item, DiscussionAnswerState Answer)> prepared, long now, out List<string> changedItemIds, out List<DiscussionItemResult> results)
    {
        changedItemIds = new List<string>();
        results = new List<DiscussionItemResult>();
        var changed = false;
        foreach (var pair in prepared)
        {
            var item = pair.Item;
            var incoming = pair.Answer;
            if (DiscussionDomain.AnswersEqual(item.Answer, incoming))
            {
                results.Add(new DiscussionItemResult { ItemId = item.Id, Status = DiscussionDomain.DisplayStateOf(item), Message = DiscussionDomain.AnswerSummaryOf(item) });
                continue;
            }
            item.Answer = new DiscussionAnswerState
            {
                Kind = incoming.Kind,
                Selected = new List<string>(incoming.Selected),
                OtherText = incoming.OtherText,
                Note = incoming.Note,
                AnswerRevision = (item.Answer?.AnswerRevision ?? 0) + 1,
                AnsweredAtMs = item.Answer?.AnsweredAtMs is > 0 ? item.Answer!.AnsweredAtMs : now,
                UpdatedAtMs = now,
            };
            changed = true;
            changedItemIds.Add(item.Id);
            results.Add(new DiscussionItemResult { ItemId = item.Id, Status = DiscussionDomain.DisplayStateOf(item), Message = DiscussionDomain.AnswerSummaryOf(item) });
        }
        return changed;
    }

    private static void CheckTargetRound(DiscussionState state, int? requestedRound, DiscussionRoundState current)
    {
        if (!requestedRound.HasValue) return;
        if (requestedRound.Value == current.Round) return;
        var target = state.Rounds.FirstOrDefault(r => r.Round == requestedRound.Value) ?? throw DiscussionErrors.Fail("not-found", $"讨论轮不存在：{requestedRound.Value}");
        if (target.Round != state.CurrentRound || target.ArchivedAtMs.HasValue) throw DiscussionErrors.Fail("round-immutable", $"第 {target.Round} 轮已归档（只读）");
        throw DiscussionErrors.Fail("round-immutable", $"必须针对当前轮（第 {state.CurrentRound} 轮）操作");
    }

    private static DiscussionWriteReceipt BuildReceipt(DiscussionState state, DiscussionRoundState round, string commandId, string action, List<string> itemIds, int answersReceived, List<string> answerItemIds, bool republished, List<DiscussionItemResult> results, bool unchanged)
    {
        var counts = DiscussionDomain.CountsOf(round);
        return new DiscussionWriteReceipt
        {
            CommandId = commandId,
            Action = action,
            Revision = state.Revision,
            Round = round.Round,
            ItemIds = new List<string>(itemIds),
            Answers = new DiscussionAnswersReceipt { Received = answersReceived, ItemIds = new List<string>(answerItemIds) },
            Counts = counts,
            PendingCount = counts.Pending,
            AwaitingLeaderCount = counts.AwaitingLeader,
            Republished = republished,
            Results = results,
            Replayed = false,
            Unchanged = unchanged,
        };
    }

    private OutboxEnvelope DraftEnvelope(DiscussionState state, DiscussionRoundState round, DiscussionCounts counts, long revision, long now, DiscussionActorInfo actor, string commandId)
    {
        var localSeq = Math.Max(1UL, state.NextLocalSeq);
        return BuildDiscussionUpdated(SourceGrainKey, round, counts, revision, now, localSeq, actor, commandId);
    }

    private static void ApplyStaleOnPublish(DiscussionState state, long now, long newRevision)
    {
        foreach (var request in state.Requests)
        {
            if (request.Status != "pending") continue;
            request.Status = "superseded";
            request.ConsumedAtMs = now;
            request.ConsumedByRevision = newRevision;
            request.UpdatedAtMs = now;
            if (string.IsNullOrEmpty(request.SupersededByRequestId)) request.SupersededByRequestId = "round:" + state.CurrentRound;
        }
        state.StaleRequest = null;
    }

    private DiscussionWriteReceipt ApplyPublish(DiscussionState state, DiscussionWriteCommand command, string commandId, long now, DiscussionActorInfo actor)
    {
        var baseRevision = command.BaseRevision!.Value;
        if (baseRevision != state.Revision) Conflict(state);
        var mode = (command.Mode ?? "").Trim().ToLowerInvariant();
        if (!DiscussionRules.Modes.Contains(mode, StringComparer.Ordinal)) throw DiscussionErrors.Fail("invalid-input", "mode 必须是 discussion 或 review");
        var title = (command.Title ?? "").Trim();
        if (title.Length == 0) throw DiscussionErrors.Fail("invalid-input", "title 必须是非空字符串");
        if (DiscussionCodec.CpLen(title) > DiscussionRules.MaxRoundTitle) throw DiscussionErrors.Fail("text-too-long", "title 不能超过 120 字符");
        if (DiscussionCodec.HasDisallowedControl(title, false)) throw DiscussionErrors.Fail("invalid-input", "title 含非法控制字符");
        var intro = command.Intro ?? "";
        if (DiscussionCodec.CpLen(intro) > DiscussionRules.MaxIntro) throw DiscussionErrors.Fail("text-too-long", "intro 不能超过 2000 字符");
        if (DiscussionCodec.HasDisallowedControl(intro, true)) throw DiscussionErrors.Fail("invalid-input", "intro 含非法控制字符");
        var expiresAt = command.ExpiresAtSpecified || command.ExpiresAt is not null ? DiscussionCodec.ValidateExpiresAt(command.ExpiresAt) : null;
        var scope = DiscussionDomain.NormalizeScope(command.Scope);
        var items = DiscussionDomain.NormalizeItems(command.Items, 0, new HashSet<string>(StringComparer.Ordinal), "items-required");
        var oldCurrent = state.Rounds.FirstOrDefault(r => r.Round == state.CurrentRound);
        var newRound = new DiscussionRoundState
        {
            Round = Math.Max(1, state.NextRoundSeq),
            Mode = mode,
            Status = "active",
            Title = title,
            Intro = intro,
            Scope = scope,
            ExpiresAt = expiresAt,
            Items = items,
            PublishedAtMs = now,
            UpdatedAtMs = now,
        };
        var preparedAnswers = PrepareAnswers(newRound, command.Answers);
        ApplyPreparedAnswers(preparedAnswers, now, out var changedAnswerIds, out var answerResults);
        var newRevision = state.Revision + 1;
        newRound.BaseRevision = newRevision;
        var counts = DiscussionDomain.CountsOf(newRound);
        var draft = DraftEnvelope(state, newRound, counts, newRevision, now, actor, commandId);
        OutboxStateOps.EnsureCapacity(state.Outbox, state.OutboxBytes, LimitEvents(state), LimitBytes(state), new[] { draft });
        if (oldCurrent is not null)
        {
            oldCurrent.ArchivedAtMs = now;
            oldCurrent.Status = "archived";
            oldCurrent.UpdatedAtMs = now;
        }
        state.NextRoundSeq = Math.Max(1, state.NextRoundSeq) + 1;
        state.CurrentRound = newRound.Round;
        state.Rounds.Add(newRound);
        state.Revision = newRevision;
        state.UpdatedAtMs = now;
        ApplyStaleOnPublish(state, now, newRevision);
        var itemIds = newRound.Items.Select(i => i.Id).ToList();
        var receipt = BuildReceipt(state, newRound, commandId, "publish", itemIds, preparedAnswers.Count, changedAnswerIds, oldCurrent is not null, answerResults, false);
        AppendEnvelopes(state, new[] { draft });
        StoreProcessed(state, commandId, DiscussionDomain.FingerprintWrite(command), "write", receipt, now);
        return receipt;
    }

    private DiscussionWriteReceipt ApplyPatch(DiscussionState state, DiscussionWriteCommand command, string commandId, long now, DiscussionActorInfo actor)
    {
        var baseRevision = command.BaseRevision!.Value;
        var current = FindCurrent(state) ?? throw DiscussionErrors.Fail("no-board", "当前没有讨论板；请先用 publish（baseRevision=0）发布新一轮");
        if (baseRevision != state.Revision) Conflict(state);
        CheckTargetRound(state, command.Round, current);
        var hasTitle = command.Title is not null;
        var hasIntro = command.Intro is not null;
        var hasExpires = command.ExpiresAtSpecified;
        var hasAdd = command.AddItems is not null;
        var hasAnswers = command.Answers is not null;
        if (!hasTitle && !hasIntro && !hasExpires && !hasAdd && !hasAnswers) throw DiscussionErrors.Fail("invalid-input", "patch 至少提供一个修改字段：title / intro / expiresAt / addItems / answers");
        string? title = null;
        if (hasTitle)
        {
            title = command.Title!.Trim();
            if (title.Length == 0) throw DiscussionErrors.Fail("invalid-input", "title 必须是非空字符串");
            if (DiscussionCodec.CpLen(title) > DiscussionRules.MaxRoundTitle) throw DiscussionErrors.Fail("text-too-long", "title 不能超过 120 字符");
            if (DiscussionCodec.HasDisallowedControl(title, false)) throw DiscussionErrors.Fail("invalid-input", "title 含非法控制字符");
        }
        string? intro = null;
        if (hasIntro)
        {
            intro = command.Intro!;
            if (DiscussionCodec.CpLen(intro) > DiscussionRules.MaxIntro) throw DiscussionErrors.Fail("text-too-long", "intro 不能超过 2000 字符");
            if (DiscussionCodec.HasDisallowedControl(intro, true)) throw DiscussionErrors.Fail("invalid-input", "intro 含非法控制字符");
        }
        var expiresAt = hasExpires ? DiscussionCodec.ValidateExpiresAt(command.ExpiresAt) : current.ExpiresAt;
        var prospectiveItems = current.Items.Select(DiscussionDomain.CloneItem).ToList();
        List<DiscussionItemState> added = new();
        if (hasAdd)
        {
            var addRaw = RequireAddItems(command.AddItems);
            var existingIds = new HashSet<string>(prospectiveItems.Select(i => i.Id), StringComparer.Ordinal);
            added = DiscussionDomain.NormalizeItems(addRaw, prospectiveItems.Count, existingIds, "invalid-input");
            prospectiveItems.AddRange(added);
        }
        for (var i = 0; i < prospectiveItems.Count; i += 1) prospectiveItems[i].Order = i + 1;
        var prospectiveRound = new DiscussionRoundState { Round = current.Round, Mode = current.Mode, Status = current.Status, Title = title ?? current.Title, Intro = intro ?? current.Intro, ExpiresAt = expiresAt, Scope = current.Scope, Items = prospectiveItems };
        var preparedAnswers = hasAnswers ? PrepareAnswers(prospectiveRound, command.Answers) : new List<(DiscussionItemState, DiscussionAnswerState)>();
        ApplyPreparedAnswers(preparedAnswers, now, out var changedAnswerIds, out var answerResults);
        var newRevision = state.Revision + 1;
        var counts = DiscussionDomain.CountsOf(prospectiveRound);
        var draft = DraftEnvelope(state, prospectiveRound, counts, newRevision, now, actor, commandId);
        OutboxStateOps.EnsureCapacity(state.Outbox, state.OutboxBytes, LimitEvents(state), LimitBytes(state), new[] { draft });
        if (hasTitle) current.Title = title!;
        if (hasIntro) current.Intro = intro!;
        if (hasExpires) current.ExpiresAt = expiresAt;
        current.Items = prospectiveItems;
        current.UpdatedAtMs = now;
        state.Revision = newRevision;
        state.UpdatedAtMs = now;
        current.BaseRevision = state.Revision;
        var addedIds = added.Select(i => i.Id).ToList();
        var receiptItemIds = addedIds.Concat(changedAnswerIds).Distinct(StringComparer.Ordinal).ToList();
        var receipt = BuildReceipt(state, current, commandId, "patch", receiptItemIds, preparedAnswers.Count, changedAnswerIds, false, answerResults, false);
        AppendEnvelopes(state, new[] { draft });
        StoreProcessed(state, commandId, DiscussionDomain.FingerprintWrite(command), "write", receipt, now);
        return receipt;
    }

    private DiscussionWriteReceipt ApplyDispose(DiscussionState state, DiscussionWriteCommand command, string action, string commandId, long now, DiscussionActorInfo actor)
    {
        var baseRevision = command.BaseRevision!.Value;
        var current = FindCurrent(state) ?? throw DiscussionErrors.Fail("no-board", "当前没有讨论板；请先用 publish（baseRevision=0）发布新一轮");
        if (baseRevision != state.Revision) Conflict(state);
        CheckTargetRound(state, command.Round, current);
        var itemIds = NormalizeItemIds(command.ItemIds);
        var textField = action == "resolve" ? command.Resolution : action == "keep" ? command.Note : command.Reason;
        var text = NormalizeDispositionText(textField);
        var workItems = current.Items.Select(DiscussionDomain.CloneItem).ToList();
        var targets = new List<DiscussionItemState>();
        foreach (var id in itemIds)
        {
            var item = workItems.FirstOrDefault(i => string.Equals(i.Id, id, StringComparison.Ordinal)) ?? throw DiscussionErrors.Fail("item-not-found", $"讨论点不存在：{id}");
            if (action != "remove")
            {
                if (item.Disposition == "removed") throw DiscussionErrors.Fail("item-removed", $"讨论点 {id} 已被移除");
                if (item.Answer is null) throw DiscussionErrors.Fail("item-not-answered", $"讨论点 {id} 还没有用户回答，不能 {action}；请先等待用户决策或使用 remove");
            }
            targets.Add(item);
        }
        var changed = false;
        var changedIds = new List<string>();
        var results = new List<DiscussionItemResult>();
        foreach (var item in targets)
        {
            if (action == "resolve")
            {
                var same = item.Disposition == "resolved" && string.Equals(item.Resolution ?? null, text ?? null, StringComparison.Ordinal);
                if (!same)
                {
                    item.Disposition = "resolved";
                    item.Resolution = text;
                    item.DispositionAtMs = now;
                    item.DispositionBy = "leader";
                    changed = true;
                    changedIds.Add(item.Id);
                }
                results.Add(new DiscussionItemResult { ItemId = item.Id, Status = "resolved", Message = item.Resolution });
            }
            else if (action == "keep")
            {
                var same = item.Disposition == "kept" && string.Equals(item.Resolution ?? null, text ?? null, StringComparison.Ordinal);
                if (!same)
                {
                    item.Disposition = "kept";
                    item.Resolution = text;
                    item.DispositionAtMs = now;
                    item.DispositionBy = "leader";
                    changed = true;
                    changedIds.Add(item.Id);
                }
                results.Add(new DiscussionItemResult { ItemId = item.Id, Status = "kept", Message = item.Resolution });
            }
            else
            {
                if (item.Disposition == "removed")
                {
                    results.Add(new DiscussionItemResult { ItemId = item.Id, Status = "removed", Message = item.Resolution });
                    continue;
                }
                item.Disposition = "removed";
                item.Resolution = text;
                item.DispositionAtMs = now;
                item.DispositionBy = "leader";
                changed = true;
                changedIds.Add(item.Id);
                results.Add(new DiscussionItemResult { ItemId = item.Id, Status = "removed", Message = item.Resolution });
            }
        }
        if (!changed)
        {
            var unchangedReceipt = BuildReceipt(state, current, commandId, action, itemIds, 0, new List<string>(), false, results, true);
            StoreProcessed(state, commandId, DiscussionDomain.FingerprintWrite(command), "write", unchangedReceipt, now);
            return unchangedReceipt;
        }
        var newRevision = state.Revision + 1;
        var prospectiveRound = new DiscussionRoundState { Round = current.Round, Mode = current.Mode, Status = current.Status, Title = current.Title, Items = workItems };
        var counts = DiscussionDomain.CountsOf(prospectiveRound);
        var draft = DraftEnvelope(state, prospectiveRound, counts, newRevision, now, actor, commandId);
        OutboxStateOps.EnsureCapacity(state.Outbox, state.OutboxBytes, LimitEvents(state), LimitBytes(state), new[] { draft });
        current.Items = workItems;
        current.UpdatedAtMs = now;
        state.Revision = newRevision;
        state.UpdatedAtMs = now;
        current.BaseRevision = state.Revision;
        var receipt = BuildReceipt(state, current, commandId, action, changedIds, 0, new List<string>(), false, results, false);
        AppendEnvelopes(state, new[] { draft });
        StoreProcessed(state, commandId, DiscussionDomain.FingerprintWrite(command), "write", receipt, now);
        return receipt;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionWriteReceipt> WriteAsync(DiscussionActor actor, DiscussionWriteCommand command)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireLeader(team, actor, command?.ExpectedLeaderEpoch);
        if (command is null) throw DiscussionErrors.Fail("invalid-input", "command 必填");
        var action = (command.Action ?? "").Trim().ToLowerInvariant();
        if (!DiscussionRules.Actions.Contains(action, StringComparer.Ordinal)) throw DiscussionErrors.Fail("invalid-input", "action 必须是 publish / patch / resolve / keep / remove");
        if (!command.BaseRevision.HasValue || command.BaseRevision.Value < 0) throw DiscussionErrors.Fail("invalid-input", "baseRevision 必填且必须是非负整数");
        var commandId = NormalizeCommandId(command.CommandId);
        var fingerprint = DiscussionDomain.FingerprintWrite(command);
        await EnsureDirectoryAsync().ConfigureAwait(true);
        var teamId = TeamId;
        var actorInfo = new DiscussionActorInfo { Kind = DiscussionAuthority.KindOf(team, actor), SessionId = actor.SessionId, MemberId = DiscussionAuthority.MemberIdOf(team, actor) };
        var writeReceipt = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            NormalizeState(s, teamId, now);
            s.TeamId = teamId;
            var replay = FindProcessed(s, commandId);
            if (replay is not null)
            {
                if (replay.Kind != "write" || !string.Equals(replay.Fingerprint, fingerprint, StringComparison.Ordinal)) throw DiscussionErrors.Fail("command-id-conflict", $"commandId {commandId} 已被不同内容使用");
                return ReceiptOf(replay.Receipt, true);
            }
            if (action == "publish") return ApplyPublish(s, command, commandId, now, actorInfo);
            if (action == "patch") return ApplyPatch(s, command, commandId, now, actorInfo);
            return ApplyDispose(s, command, action, commandId, now, actorInfo);
        }).ConfigureAwait(true);
        await RefreshTestSnapshotAsync().ConfigureAwait(true);
        return writeReceipt;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionWriteReceipt> AnswerAsync(DiscussionActor actor, DiscussionAnswerCommand command)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireAnswerActor(team, actor, command?.ExpectedLeaderEpoch);
        if (command is null) throw DiscussionErrors.Fail("invalid-input", "command 必填");
        if (!command.BaseRevision.HasValue || command.BaseRevision.Value < 0) throw DiscussionErrors.Fail("invalid-input", "baseRevision 必填且必须是非负整数");
        if (command.Answers is null || command.Answers.Count == 0) throw DiscussionErrors.Fail("invalid-input", "answers 必须是非空数组");
        var commandId = NormalizeCommandId(command.CommandId);
        var fingerprint = DiscussionDomain.FingerprintAnswer(command);
        await EnsureDirectoryAsync().ConfigureAwait(true);
        var teamId = TeamId;
        var actorInfo = new DiscussionActorInfo { Kind = DiscussionAuthority.KindOf(team, actor), SessionId = actor.SessionId, MemberId = DiscussionAuthority.MemberIdOf(team, actor) };
        var answerReceipt = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            NormalizeState(s, teamId, now);
            s.TeamId = teamId;
            var replay = FindProcessed(s, commandId);
            if (replay is not null)
            {
                if (replay.Kind != "answer" || !string.Equals(replay.Fingerprint, fingerprint, StringComparison.Ordinal)) throw DiscussionErrors.Fail("command-id-conflict", $"commandId {commandId} 已被不同内容使用");
                return ReceiptOf(replay.Receipt, true);
            }
            if (command.BaseRevision!.Value != s.Revision) Conflict(s);
            var current = FindCurrent(s) ?? throw DiscussionErrors.Fail("no-board", "当前没有讨论板；请先用 publish（baseRevision=0）发布新一轮");
            var workItems = current.Items.Select(DiscussionDomain.CloneItem).ToList();
            var workRound = new DiscussionRoundState { Round = current.Round, Mode = current.Mode, Status = current.Status, Title = current.Title, Items = workItems };
            var prepared = PrepareAnswers(workRound, command.Answers);
            var changed = ApplyPreparedAnswers(prepared, now, out var changedIds, out var results);
            var submittedIds = prepared.Select(p => p.Item.Id).ToList();
            DiscussionWriteReceipt receipt;
            if (!changed)
            {
                receipt = BuildReceipt(s, current, commandId, "answer", submittedIds, prepared.Count, changedIds, false, results, true);
                StoreProcessed(s, commandId, fingerprint, "answer", receipt, now);
                return receipt;
            }
            var newRevision = s.Revision + 1;
            var counts = DiscussionDomain.CountsOf(workRound);
            var draft = DraftEnvelope(s, workRound, counts, newRevision, now, actorInfo, commandId);
            OutboxStateOps.EnsureCapacity(s.Outbox, s.OutboxBytes, LimitEvents(s), LimitBytes(s), new[] { draft });
            current.Items = workItems;
            current.UpdatedAtMs = now;
            s.Revision = newRevision;
            s.UpdatedAtMs = now;
            current.BaseRevision = s.Revision;
            receipt = BuildReceipt(s, current, commandId, "answer", submittedIds, prepared.Count, changedIds, false, results, false);
            AppendEnvelopes(s, new[] { draft });
            StoreProcessed(s, commandId, fingerprint, "answer", receipt, now);
            return receipt;
        }).ConfigureAwait(true);
        await RefreshTestSnapshotAsync().ConfigureAwait(true);
        return answerReceipt;
    }

    private static DiscussionRoundDetail DetailOf(DiscussionRoundState round, int currentRound, long nowMs)
    {
        var archived = round.Round != currentRound || round.ArchivedAtMs.HasValue;
        var expired = false;
        if (!string.IsNullOrEmpty(round.ExpiresAt) && DateTimeOffset.TryParse(round.ExpiresAt, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind, out var expires)) expired = expires.ToUnixTimeMilliseconds() <= nowMs;
        return new DiscussionRoundDetail
        {
            Round = round.Round,
            Mode = round.Mode,
            Status = EventStatusOf(round),
            Title = round.Title,
            Intro = round.Intro,
            Scope = new DiscussionScopeState { TaskIds = new List<string>(round.Scope?.TaskIds ?? new List<string>()), IncludeDescendants = round.Scope?.IncludeDescendants ?? false },
            ExpiresAt = round.ExpiresAt,
            PublishedAtMs = round.PublishedAtMs,
            UpdatedAtMs = round.UpdatedAtMs,
            ArchivedAtMs = round.ArchivedAtMs,
            BaseRevision = round.BaseRevision,
            ReadOnly = archived || expired,
            ExpiredNow = expired,
        };
    }

    private static DiscussionDeliverySummary DeliveryOf(DiscussionState state)
    {
        var requests = state.Requests ?? new List<DiscussionRequestState>();
        var pending = requests.Where(r => r.Status == "pending").ToList();
        var last = requests.OrderByDescending(r => r.CreatedAtMs).ThenByDescending(r => r.RequestId, StringComparer.Ordinal).FirstOrDefault();
        var lastError = requests.Where(r => !string.IsNullOrEmpty(r.Error) || !string.IsNullOrEmpty(r.ErrorCode)).OrderByDescending(r => r.UpdatedAtMs).FirstOrDefault();
        return new DiscussionDeliverySummary
        {
            PendingCount = pending.Count,
            LastRequestId = last?.RequestId,
            LastRequestKind = last?.Kind,
            LastRequestStatus = last?.Status,
            LastRequestAtMs = last?.CreatedAtMs,
            Attempts = last?.Attempts ?? 0,
            LastErrorCode = lastError?.ErrorCode ?? lastError?.Error,
            LastError = lastError?.Error,
            DeliveryId = last?.DeliveryId,
        };
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionReadResult> ReadAsync(DiscussionActor actor, DiscussionReadQuery query)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireReader(team, actor);
        query ??= new DiscussionReadQuery();
        var limit = query.Limit ?? DiscussionRules.DefaultPageLimit;
        if (limit < 1 || limit > DiscussionRules.MaxPageLimit) throw DiscussionErrors.Fail("invalid-input", $"limit 必须在 1–{DiscussionRules.MaxPageLimit} 之间");
        var offset = 0;
        if (!string.IsNullOrEmpty(query.Cursor))
        {
            if (!int.TryParse(query.Cursor, out offset) || offset < 0) throw DiscussionErrors.Fail("invalid-input", "cursor 非法");
        }
        return await _state.PerformRead(s => BuildReadResult(s, query, limit, offset)).ConfigureAwait(true);
    }

    private static DiscussionReadResult BuildReadResult(DiscussionState? s, DiscussionReadQuery query, int limit, int offset)
    {
        var now = NowMs;
        var result = new DiscussionReadResult { Delivery = DeliveryOf(s ?? new DiscussionState()) };
        if (s is null || s.Rounds is null || s.Rounds.Count == 0 || s.CurrentRound <= 0)
        {
            if (query.Round.HasValue) throw DiscussionErrors.Fail("not-found", $"讨论轮不存在：{query.Round.Value}");
            result.HasBoard = false;
            result.Round = null;
            result.Revision = s?.Revision ?? 0;
            return result;
        }
        var current = s.Rounds.FirstOrDefault(r => r.Round == s.CurrentRound);
        if (current is null)
        {
            result.HasBoard = false;
            result.Round = null;
            result.Revision = s.Revision;
            return result;
        }
        DiscussionRoundState target;
        if (query.Round.HasValue) target = s.Rounds.FirstOrDefault(r => r.Round == query.Round.Value) ?? throw DiscussionErrors.Fail("not-found", $"讨论轮不存在：{query.Round.Value}");
        else target = current;
        var isArchived = target.Round != s.CurrentRound || target.ArchivedAtMs.HasValue;
        var counts = DiscussionDomain.CountsOf(target);
        var ordered = (target.Items ?? new List<DiscussionItemState>()).OrderBy(i => i.Order).ThenBy(i => i.Id, StringComparer.Ordinal).ToList();
        var pageItems = ordered.Skip(offset).Take(limit).Select(DiscussionDomain.ToView).ToList();
        var hasMore = offset + limit < ordered.Count;
        result.HasBoard = true;
        result.Round = target.Round;
        result.IsArchived = isArchived;
        result.Revision = s.Revision;
        result.Counts = counts;
        result.PendingCount = counts.Pending;
        result.AwaitingLeaderCount = counts.AwaitingLeader;
        result.Page = new DiscussionItemsPage { Items = pageItems, NextCursor = hasMore ? (offset + limit).ToString() : null, HasMore = hasMore, Truncated = hasMore };
        result.RoundDetail = DetailOf(target, s.CurrentRound, now);
        result.StaleRequest = isArchived ? null : (s.StaleRequest is null ? null : new DiscussionStaleRequestState { RequestId = s.StaleRequest.RequestId, RequestedAtMs = s.StaleRequest.RequestedAtMs, BaseRevision = s.StaleRequest.BaseRevision });
        var summaries = query.IncludeArchived ? s.Rounds.OrderBy(r => r.Round) : s.Rounds.Where(r => r.Round == s.CurrentRound);
        result.Rounds = summaries.Select(r => new DiscussionRoundSummary
        {
            Round = r.Round,
            Title = r.Title,
            Status = EventStatusOf(r),
            Mode = r.Mode,
            Archived = r.Round != s.CurrentRound || r.ArchivedAtMs.HasValue,
            BaseRevision = r.BaseRevision,
            ExpiresAt = r.ExpiresAt,
        }).ToList();
        var requests = (s.Requests ?? new List<DiscussionRequestState>()).OrderBy(r => r.CreatedAtMs).ThenBy(r => r.RequestId, StringComparer.Ordinal).ToList();
        result.Requests = query.IncludeRequests ? (isArchived ? new List<DiscussionRequestState>() : requests.Select(CloneRequest).ToList()) : new List<DiscussionRequestState>();
        return result;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionRoundDetail?> GetRoundAsync(DiscussionActor actor, int? round = null)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireReader(team, actor);
        return await _state.PerformRead(s =>
        {
            if (s is null || s.Rounds is null || s.Rounds.Count == 0 || s.CurrentRound <= 0) return null;
            var target = round.HasValue ? s.Rounds.FirstOrDefault(r => r.Round == round.Value) ?? throw DiscussionErrors.Fail("not-found", $"讨论轮不存在：{round.Value}") : s.Rounds.FirstOrDefault(r => r.Round == s.CurrentRound);
            return target is null ? null : DetailOf(target, s.CurrentRound, NowMs);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionSummary> GetSummaryAsync()
    {
        var teamId = TeamId;
        return await _state.PerformRead(s =>
        {
            var summary = new DiscussionSummary { TeamId = teamId };
            if (s is null || s.Rounds is null || s.CurrentRound <= 0) return summary;
            var current = s.Rounds.FirstOrDefault(r => r.Round == s.CurrentRound);
            if (current is null) return summary;
            var counts = DiscussionDomain.CountsOf(current);
            summary.HasBoard = true;
            summary.HasActiveRound = true;
            summary.Round = current.Round;
            summary.Revision = s.Revision;
            summary.Status = EventStatusOf(current);
            summary.Total = counts.Total;
            summary.Pending = counts.Pending;
            summary.Answered = counts.Answered;
            summary.AwaitingLeader = counts.AwaitingLeader;
            summary.Counts = counts;
            summary.UpdatedAtMs = s.UpdatedAtMs;
            return summary;
        }).ConfigureAwait(true);
    }

    private static DiscussionRequestState CloneRequest(DiscussionRequestState request) => new()
    {
        Kind = request.Kind,
        Status = request.Status,
        At = request.At,
        RequestId = request.RequestId,
        RequestKey = request.RequestKey,
        Action = request.Action,
        RequestedBy = request.RequestedBy,
        BaseRevision = request.BaseRevision,
        Round = request.Round,
        CreatedAtMs = request.CreatedAtMs,
        UpdatedAtMs = request.UpdatedAtMs,
        Attempts = request.Attempts,
        DeliveryId = request.DeliveryId,
        DeliveredAtMs = request.DeliveredAtMs,
        ConsumedAtMs = request.ConsumedAtMs,
        ConsumedByRevision = request.ConsumedByRevision,
        ErrorCode = request.ErrorCode,
        Error = request.Error,
        Note = request.Note,
        ProviderMessageId = request.ProviderMessageId,
        CancelledAtMs = request.CancelledAtMs,
        SupersededByRequestId = request.SupersededByRequestId,
    };

    private static string RequestIdOf(long seq, string requestKey)
    {
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(requestKey))).ToLowerInvariant();
        return $"dreq-{seq}-{hash.Substring(0, 8)}";
    }

    private void TrimRequests(DiscussionState state)
    {
        if (state.Requests.Count <= DiscussionRules.MaxRequests) return;
        var terminal = state.Requests.Where(r => r.Status is "delivered" or "failed" or "cancelled" or "superseded").OrderBy(r => r.CreatedAtMs).ToList();
        var excess = state.Requests.Count - DiscussionRules.MaxRequests;
        foreach (var request in terminal.Take(excess)) state.Requests.Remove(request);
        if (state.Requests.Count > DiscussionRules.MaxRequests) throw DiscussionErrors.Fail("too-many-requests", "待投递请求过多，请稍后重试", new Dictionary<string, string> { ["retryable"] = "true", ["retryAfterMs"] = "1000" });
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionRequestReceipt> RequestAsync(DiscussionActor actor, DiscussionRequestCommand command)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireRequestActor(team, actor, command?.ExpectedLeaderEpoch);
        if (command is null) throw DiscussionErrors.Fail("invalid-input", "command 必填");
        var action = (command.Action ?? "").Trim().ToLowerInvariant();
        if (action is not ("prepare-discussion" or "prepare-review" or "expired-reorganize" or "deliver-result")) throw DiscussionErrors.Fail("invalid-input", "action 必须是 prepare-discussion / prepare-review / expired-reorganize / deliver-result");
        var note = DiscussionCodec.NormalizeText(command.Note, 500, "text-too-long", "note", true, true);
        var teamId = TeamId;
        var requestedBy = DiscussionAuthority.KindOf(team, actor) + ":" + (actor.SessionId ?? "system");
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            NormalizeState(s, teamId, now);
            s.TeamId = teamId;
            var current = FindCurrent(s);
            var key = (command.RequestKey ?? "").Trim();
            if (key.Length == 0)
            {
                key = action switch
                {
                    "prepare-discussion" => $"prepare:discussion:{s.CurrentRound}",
                    "prepare-review" => $"prepare:review:{s.CurrentRound}",
                    "expired-reorganize" => $"reorganize:{s.CurrentRound}",
                    _ => $"results:{s.CurrentRound}:{s.Revision}",
                };
            }
            if (key.Length > 160 || DiscussionCodec.HasDisallowedControl(key, false)) throw DiscussionErrors.Fail("invalid-input", "requestKey 非法");
            var existing = s.Requests.FirstOrDefault(r => string.Equals(r.RequestKey, key, StringComparison.Ordinal) && string.Equals(r.Action, action, StringComparison.Ordinal));
            if (existing is not null && existing.Status is "pending" or "failed")
            {
                var retry = existing.Status == "failed";
                if (retry)
                {
                    existing.Status = "pending";
                    existing.Error = null;
                    existing.ErrorCode = null;
                    existing.UpdatedAtMs = now;
                }
                if (action == "expired-reorganize") s.StaleRequest = new DiscussionStaleRequestState { RequestId = existing.RequestId, RequestedAtMs = existing.CreatedAtMs, BaseRevision = existing.BaseRevision };
                return new DiscussionRequestReceipt { Ok = true, Deduped = true, Request = CloneRequest(existing), Revision = s.Revision, Round = s.CurrentRound, StaleRequest = s.StaleRequest is null ? null : new DiscussionStaleRequestState { RequestId = s.StaleRequest.RequestId, RequestedAtMs = s.StaleRequest.RequestedAtMs, BaseRevision = s.StaleRequest.BaseRevision }, Retry = retry };
            }
            if (action == "deliver-result" && current is not null)
            {
                var pendingResult = s.Requests.FirstOrDefault(r => r.Kind == "results_updated" && r.Status == "pending" && r.Round == current.Round && r.BaseRevision == s.Revision);
                if (pendingResult is not null)
                    return new DiscussionRequestReceipt { Ok = true, Deduped = true, Request = CloneRequest(pendingResult), Revision = s.Revision, Round = s.CurrentRound, StaleRequest = null, Retry = false };
            }
            if (action == "expired-reorganize" && current is null) throw DiscussionErrors.Fail("no-board", "当前没有讨论板，可直接用任务行菜单请求准备");
            var seq = Math.Max(1, s.NextRequestSeq);
            s.NextRequestSeq = seq + 1;
            var kind = action switch { "expired-reorganize" => "reorganize", "deliver-result" => "results_updated", _ => "prepare" };
            var request = new DiscussionRequestState
            {
                Kind = kind,
                Status = "pending",
                At = DateTimeOffset.FromUnixTimeMilliseconds(now).ToString("O"),
                RequestId = RequestIdOf(seq, key),
                RequestKey = key,
                Action = action,
                RequestedBy = requestedBy,
                BaseRevision = s.Revision,
                Round = s.CurrentRound,
                CreatedAtMs = now,
                UpdatedAtMs = now,
                Attempts = 0,
                Note = note,
            };
            s.Requests.Add(request);
            TrimRequests(s);
            if (action == "expired-reorganize") s.StaleRequest = new DiscussionStaleRequestState { RequestId = request.RequestId, RequestedAtMs = request.CreatedAtMs, BaseRevision = request.BaseRevision };
            s.UpdatedAtMs = now;
            return new DiscussionRequestReceipt { Ok = true, Deduped = false, Request = CloneRequest(request), Revision = s.Revision, Round = s.CurrentRound, StaleRequest = s.StaleRequest is null ? null : new DiscussionStaleRequestState { RequestId = s.StaleRequest.RequestId, RequestedAtMs = s.StaleRequest.RequestedAtMs, BaseRevision = s.StaleRequest.BaseRevision }, Retry = false };
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<List<DiscussionRequestState>> ReadRequestsAsync(DiscussionActor actor, DiscussionRequestsQuery query)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireReader(team, actor);
        query ??= new DiscussionRequestsQuery();
        var limit = Math.Clamp(query.Limit, 1, DiscussionRules.MaxRequests);
        return await _state.PerformRead(s =>
        {
            var list = (s?.Requests ?? new List<DiscussionRequestState>()).AsEnumerable();
            if (!query.IncludeTerminal) list = list.Where(r => r.Status == "pending");
            if (!string.IsNullOrWhiteSpace(query.Action)) list = list.Where(r => string.Equals(r.Action, query.Action, StringComparison.OrdinalIgnoreCase));
            return list.OrderBy(r => r.CreatedAtMs).ThenBy(r => r.RequestId, StringComparer.Ordinal).Take(limit).Select(CloneRequest).ToList();
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<List<DiscussionRequestState>> ListPendingDeliveriesAsync(DiscussionActor actor, int limit, bool includeFailed = false)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireHostActor(actor);
        if (limit < 1 || limit > DiscussionRules.MaxRequests) throw DiscussionErrors.Fail("invalid-input", $"limit 必须在 1–{DiscussionRules.MaxRequests} 之间");
        return await _state.PerformRead(s => (s?.Requests ?? new List<DiscussionRequestState>()).Where(r => (r.Status == "pending" || (includeFailed && r.Status == "failed")) && !r.ConsumedAtMs.HasValue).OrderBy(r => r.CreatedAtMs).ThenBy(r => r.RequestId, StringComparer.Ordinal).Take(limit).Select(CloneRequest).ToList()).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionRequestState?> GetRequestAsync(DiscussionActor actor, string requestId)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireReader(team, actor);
        var id = (requestId ?? "").Trim();
        if (id.Length == 0) return null;
        return await _state.PerformRead(s =>
        {
            var request = s?.Requests?.FirstOrDefault(r => string.Equals(r.RequestId, id, StringComparison.Ordinal));
            return request is null ? null : CloneRequest(request);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionDeliveryOutcome?> ClaimDeliveryAsync(DiscussionActor actor, string requestId, string deliveryId, int attempt)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireHostActor(actor);
        var id = (requestId ?? "").Trim();
        var delivery = (deliveryId ?? "").Trim();
        if (id.Length == 0) throw DiscussionErrors.Fail("invalid-input", "requestId 必填");
        if (delivery.Length == 0 || delivery.Length > 128 || DiscussionCodec.HasDisallowedControl(delivery, false)) throw DiscussionErrors.Fail("invalid-input", "deliveryId 非法");
        if (attempt < 1) throw DiscussionErrors.Fail("invalid-input", "attempt 必须 ≥1");
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            NormalizeState(s, teamId, now);
            var request = s.Requests.FirstOrDefault(r => string.Equals(r.RequestId, id, StringComparison.Ordinal));
            if (request is null) return null;
            if (request.Status is "delivered" or "cancelled" or "superseded") return OutcomeOf(request, ignored: true);
            if (request.Status == "failed")
            {
                if (attempt <= request.Attempts) return OutcomeOf(request, ignored: true);
                request.Status = "pending";
                request.DeliveryId = delivery;
                request.Attempts = attempt;
                request.Error = null;
                request.ErrorCode = null;
                request.UpdatedAtMs = now;
                return OutcomeOf(request, ignored: false);
            }
            if (attempt <= request.Attempts) return OutcomeOf(request, ignored: true);
            request.DeliveryId = delivery;
            request.Attempts = attempt;
            request.UpdatedAtMs = now;
            return OutcomeOf(request, ignored: false);
        }).ConfigureAwait(true);
    }

    private static DiscussionDeliveryOutcome OutcomeOf(DiscussionRequestState request, bool ignored, bool retained = false) => new()
    {
        Ok = true,
        RequestId = request.RequestId,
        Status = request.Status,
        Ignored = ignored,
        Retained = retained || request.Status == "pending" || request.Status == "failed",
        Attempts = request.Attempts,
        DeliveryId = request.DeliveryId,
    };

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionDeliveryOutcome> RecordDeliveryOutcomeAsync(DiscussionActor actor, DiscussionRequestDeliveryUpdate update)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireHostActor(actor);
        if (update is null) throw DiscussionErrors.Fail("invalid-input", "update 必填");
        var id = (update.RequestId ?? "").Trim();
        if (id.Length == 0) throw DiscussionErrors.Fail("invalid-input", "requestId 必填");
        var status = (update.Status ?? "").Trim().ToLowerInvariant();
        if (status is not ("delivered" or "failed")) throw DiscussionErrors.Fail("invalid-input", "status 必须是 delivered 或 failed");
        if (update.Attempt < 1) throw DiscussionErrors.Fail("invalid-input", "attempt 必须 ≥1");
        var delivery = (update.DeliveryId ?? "").Trim();
        var errorCode = DiscussionCodec.NormalizeText(update.ErrorCode, 120, "text-too-long", "errorCode", false, true);
        var error = DiscussionCodec.NormalizeText(update.Error, 500, "text-too-long", "error", true, true);
        var providerId = DiscussionCodec.NormalizeText(update.ProviderMessageId, 200, "text-too-long", "providerMessageId", false, true);
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            NormalizeState(s, teamId, now);
            var request = s.Requests.FirstOrDefault(r => string.Equals(r.RequestId, id, StringComparison.Ordinal)) ?? throw DiscussionErrors.Fail("not-found", $"请求不存在：{id}");
            if (request.Status is "delivered" or "cancelled" or "superseded") return OutcomeOf(request, ignored: true);
            if (request.Status == "failed")
            {
                if (delivery.Length > 0 && request.DeliveryId == delivery && request.Attempts == update.Attempt && status == "failed" && request.ErrorCode == errorCode)
                    return OutcomeOf(request, ignored: true);
                return OutcomeOf(request, ignored: true);
            }
            if (string.IsNullOrEmpty(request.DeliveryId) || !string.Equals(request.DeliveryId, delivery, StringComparison.Ordinal) || request.Attempts != update.Attempt)
                return OutcomeOf(request, ignored: true);
            if (status == "delivered")
            {
                request.Status = "delivered";
                request.DeliveredAtMs = now;
                request.ProviderMessageId = providerId;
                request.ErrorCode = null;
                request.Error = null;
                request.UpdatedAtMs = now;
                if (s.StaleRequest?.RequestId == request.RequestId) s.StaleRequest = null;
                s.UpdatedAtMs = now;
                return OutcomeOf(request, ignored: false);
            }
            request.Status = "failed";
            request.ErrorCode = errorCode;
            request.Error = error ?? errorCode;
            request.UpdatedAtMs = now;
            s.UpdatedAtMs = now;
            return OutcomeOf(request, ignored: false);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionDeliveryOutcome?> CancelRequestAsync(DiscussionActor actor, string requestId, string? reason = null)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireRequestActor(team, actor, null);
        var id = (requestId ?? "").Trim();
        if (id.Length == 0) throw DiscussionErrors.Fail("invalid-input", "requestId 必填");
        var note = DiscussionCodec.NormalizeText(reason, 500, "text-too-long", "reason", true, true);
        var teamId = TeamId;
        return await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            NormalizeState(s, teamId, now);
            var request = s.Requests.FirstOrDefault(r => string.Equals(r.RequestId, id, StringComparison.Ordinal));
            if (request is null) return null;
            if (request.Status is "delivered" or "cancelled" or "superseded") return OutcomeOf(request, ignored: true);
            request.Status = "cancelled";
            request.CancelledAtMs = now;
            request.ErrorCode = "cancelled";
            request.Error = note;
            request.UpdatedAtMs = now;
            if (s.StaleRequest?.RequestId == request.RequestId) s.StaleRequest = null;
            s.UpdatedAtMs = now;
            return OutcomeOf(request, ignored: false);
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<DiscussionDeliverySummary> GetDeliverySummaryAsync(DiscussionActor actor)
    {
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, TeamId).ConfigureAwait(true);
        DiscussionAuthority.RequireReader(team, actor);
        return await _state.PerformRead(s => DeliveryOf(s ?? new DiscussionState())).ConfigureAwait(true);
    }

    private static OutboxSourceCommittedSnapshot SnapshotOf(DiscussionState state, string sourceGrainKey, string streamId) => new()
    {
        SourceGrainKey = sourceGrainKey,
        StreamId = streamId,
        Generation = state.OutboxGeneration,
        OutboxBytes = state.OutboxBytes,
        NextLocalSeq = Math.Max(1, state.NextLocalSeq),
        LastAckedBatchGeneration = state.LastAckedBatchGeneration,
        Entries = (state.Outbox ?? new List<OutboxEnvelope>()).Select(OutboxEnvelopeFactory.CloneEnvelope).ToList(),
        RecentAckedBatches = state.RecentAckedBatches ?? new List<AckedOutboxBatch>(),
    };

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes)
    {
        OutboxSourceCommittedSnapshot? snapshot = null;
        var reader = _outboxReader?.Reader;
        if (reader is not null)
        {
            try { snapshot = await _state.PerformRead(s => { var state = s ?? new DiscussionState(); NormalizeState(state, TeamId, NowMs); return SnapshotOf(state, SourceGrainKey, StreamId); }).ConfigureAwait(true); }
            catch (Exception ex) when (ex is not OutboxContractException) { throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed snapshot reader failed", retryable: true, details: "reader_failed", retryAfterMs: 1000, inner: ex); }
            if (snapshot is null) throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot is rebuilding", retryable: true, details: "snapshot_absent", retryAfterMs: 1000);
        }
        else if (DiscussionOutboxTestHooks.AllowDirectRead)
        {
            snapshot = DiscussionOutboxTestHooks.TestSnapshots.TryGetValue(SourceGrainKey, out var cached)
                ? cached
                : new OutboxSourceCommittedSnapshot { SourceGrainKey = SourceGrainKey, StreamId = StreamId, Generation = 0, OutboxBytes = 0, NextLocalSeq = 1, Entries = new List<OutboxEnvelope>(), RecentAckedBatches = new List<AckedOutboxBatch>() };
        }
        else
        {
            throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot reader is not available", retryable: true, details: "reader_absent", retryAfterMs: 1000);
        }
        if (!string.Equals(snapshot.SourceGrainKey, SourceGrainKey, StringComparison.Ordinal) || !string.Equals(snapshot.StreamId, StreamId, StringComparison.Ordinal))
            throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "committed snapshot source/stream mismatch");
        var batch = OutboxStateOps.TakeSnapshot(snapshot.Entries ?? new List<OutboxEnvelope>(), SourceGrainKey, StreamId, leaseId, maxEvents, maxBytes, snapshot.Generation);
        RememberIssued(batch);
        return batch;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync()
    {
        var teamId = TeamId;
        return await _state.PerformRead(s =>
        {
            var state = s ?? new DiscussionState();
            NormalizeState(state, teamId, NowMs);
            return SnapshotOf(state, SourceGrainKey, StreamId);
        }).ConfigureAwait(true);
    }

    private async Task RefreshTestSnapshotAsync()
    {
        if (!DiscussionOutboxTestHooks.AllowDirectRead) return;
        var teamId = TeamId;
        var snapshot = await _state.PerformRead(s =>
        {
            var state = s ?? new DiscussionState();
            NormalizeState(state, teamId, NowMs);
            return SnapshotOf(state, SourceGrainKey, StreamId);
        }).ConfigureAwait(true);
        DiscussionOutboxTestHooks.TestSnapshots[SourceGrainKey] = snapshot;
    }

    private void RememberIssued(OutboxBatch batch)
    {
        if (batch.IsEmpty) return;
        _issuedBatches[batch.BatchId] = new DiscussionIssuedOutboxBatch
        {
            BatchId = batch.BatchId,
            LeaseId = batch.LeaseId,
            Generation = batch.Generation,
            Entries = batch.Entries.Select(e => new AckedOutboxEntry { EventId = e.EventId, LocalSeq = e.LocalSeq, PayloadHash = e.PayloadHash }).ToList(),
        };
        if (_issuedBatches.Count > OutboxRules.MaxRecentAckedBatches) _issuedBatches.Remove(_issuedBatches.Keys.First());
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null)
    {
        var teamId = TeamId;
        var ackResult = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            NormalizeState(s, teamId, now);
            s.TeamId = teamId;
            _issuedBatches.TryGetValue(batchId ?? "", out var issued);
            var plan = OutboxStateOps.ComputeAck(s.Outbox, s.OutboxBytes, s.OutboxGeneration, s.LastAckedBatchGeneration, s.RecentAckedBatches, SourceGrainKey, StreamId, batchId ?? "", receipts, payloadHashes, generation, leaseId, now, issued);
            if (!plan.Mutated) return plan.Result;
            s.Outbox = plan.Remaining;
            s.OutboxBytes = plan.OutboxBytes;
            s.OutboxGeneration = plan.OutboxGeneration;
            s.LastAckedBatchGeneration = plan.LastAckedBatchGeneration;
            s.RecentAckedBatches = plan.RecentAckedBatches;
            s.UpdatedAtMs = now;
            return plan.Result;
        }).ConfigureAwait(true);
        await RefreshTestSnapshotAsync().ConfigureAwait(true);
        return ackResult;
    }
}

internal static class OutboxDirectoryHelper
{
    public static async Task EnsureRegisteredAsync(IServiceProvider services, IGrainFactory grains, string teamId, string sourceGrainKey, string streamId)
    {
        try
        {
            IOutboxDirectory? directory = services?.GetService(typeof(IOutboxDirectory)) as IOutboxDirectory;
            if (directory is null)
            {
                directory = grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey(teamId));
            }
            await directory.EnsureRegisteredAsync(sourceGrainKey, streamId).ConfigureAwait(true);
        }
        catch (Exception ex) when (DiscussionErrors.Find(ex) is null)
        {
            throw DiscussionErrors.Fail("directory_unavailable", "outbox directory unavailable: " + ex.GetType().Name + ": " + ex.Message);
        }
    }
}

public sealed class TaskCommentGrain : Grain, ITaskCommentGrain
{
    public const int MaxOutboxEvents = OutboxRules.DefaultMaxEvents;
    public const int MaxOutboxBytes = OutboxRules.DefaultMaxBytes;
    private readonly ITransactionalState<TaskCommentThreadState> _state;
    private readonly IGrainFactory _grains;
    private readonly IServiceProvider _services;
    private readonly IDiscussionBlobStore _blobs;
    private readonly OutboxCommittedReaderRegistry _outboxReader;
    private readonly Dictionary<string, DiscussionIssuedOutboxBatch> _issuedBatches = new(StringComparer.Ordinal);

    public TaskCommentGrain([TransactionalState("comments")] ITransactionalState<TaskCommentThreadState> state, IGrainFactory grains, TeamRegistryProvider registryProvider, IServiceProvider services, OutboxCommittedReaderRegistry outboxReader)
    {
        _state = state;
        _grains = grains;
        _services = services;
        _blobs = new FileDiscussionBlobStore(registryProvider);
        _outboxReader = outboxReader;
    }

    private (string TeamId, string TaskId) KeyParts => DiscussionKeys.ParseCommentKey(this.GetPrimaryKeyString());
    private string SourceGrainKey => this.GetPrimaryKeyString();
    private static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static int LimitEvents(TaskCommentThreadState state) => Math.Clamp(DiscussionOutboxTestHooks.MaxEvents ?? (state.OutboxMaxEvents > 0 ? state.OutboxMaxEvents : MaxOutboxEvents), 1, OutboxRules.MaxEventsHard);
    private static int LimitBytes(TaskCommentThreadState state) => Math.Clamp(DiscussionOutboxTestHooks.MaxBytes ?? (state.OutboxMaxBytes > 0 ? state.OutboxMaxBytes : MaxOutboxBytes), 1, OutboxRules.MaxBytesHard);

    private static void NormalizeState(TaskCommentThreadState state, string teamId, string taskId, long now)
    {
        state.TeamId = teamId;
        if (string.IsNullOrEmpty(state.TaskId)) state.TaskId = taskId;
        state.Comments ??= new List<TaskCommentEntryState>();
        state.ProcessedCommands ??= new List<CommentProcessedCommandState>();
        state.Outbox ??= new List<OutboxEnvelope>();
        state.RecentAckedBatches ??= new List<AckedOutboxBatch>();
        if (state.NextSeq < 1) state.NextSeq = Math.Max(1, state.Comments.Count + 1);
        if (state.NextLocalSeq < 1) state.NextLocalSeq = 1;
        if (state.OutboxMaxEvents <= 0) state.OutboxMaxEvents = OutboxRules.DefaultMaxEvents;
        if (state.OutboxMaxBytes <= 0) state.OutboxMaxBytes = OutboxRules.DefaultMaxBytes;
        state.OutboxMaxEvents = Math.Clamp(state.OutboxMaxEvents, 1, OutboxRules.MaxEventsHard);
        state.OutboxMaxBytes = Math.Clamp(state.OutboxMaxBytes, 1, OutboxRules.MaxBytesHard);
        if (state.Outbox.Count > 0)
        {
            state.OutboxBytes = OutboxStateOps.BytesOf(state.Outbox);
            state.NextLocalSeq = Math.Max(state.NextLocalSeq, state.Outbox.Max(e => e.LocalSeq) + 1);
        }
        else state.OutboxBytes = 0;
        if (state.UpdatedAtMs <= 0) state.UpdatedAtMs = now;
    }

    private static string NormalizeCommandId(string? raw)
    {
        var value = (raw ?? "").Trim();
        if (value.Length == 0) return "ccmd-" + Guid.NewGuid().ToString("N");
        DiscussionErrors.Require(value.Length <= 128 && !DiscussionCodec.HasDisallowedControl(value, false), "invalid-input", "commandId 非法");
        return value;
    }

    private static CommentView ViewOf(TaskCommentEntryState entry) => new()
    {
        CommentId = entry.CommentId,
        TaskId = entry.TaskId,
        AuthorSessionId = entry.AuthorSessionId,
        TextPreview = entry.Preview,
        TextLength = entry.TextLength,
        TextSha256 = entry.TextSha256,
        Ref = entry.Ref,
        InlineText = entry.InlineText,
        CreatedAtMs = entry.CreatedAtMs,
        Rev = entry.Rev,
    };

    private static CommentAppendReceipt CloneReceipt(CommentAppendReceipt receipt) => new()
    {
        CommandId = receipt.CommandId,
        TaskId = receipt.TaskId,
        CommentId = receipt.CommentId,
        TextLength = receipt.TextLength,
        TextSha256 = receipt.TextSha256,
        Preview = receipt.Preview,
        Ref = receipt.Ref,
        EventId = receipt.EventId,
        Rev = receipt.Rev,
        Replayed = receipt.Replayed,
    };

    private static OutboxEnvelope BuildCommentEnvelope(string sourceGrainKey, string streamId, string taskId, TaskCommentEntryState entry, ulong localSeq, long now, string actorKind, string? actorSessionId, string? actorMemberId, string commandId, string? reference, bool includeRefInEvent)
    {
        var authorRef = "session:" + (actorSessionId ?? "unknown");
        if (authorRef.Length > 128) throw DiscussionErrors.Fail("outbox_event_too_large", "authorRef 超过 128");
        var payload = new Dictionary<string, object?>
        {
            ["commentId"] = entry.CommentId,
            ["authorRef"] = authorRef,
            ["textPreview"] = entry.Preview,
            ["textLength"] = entry.TextLength,
            ["textSha256"] = entry.TextSha256,
            ["editedAt"] = null,
            ["removedBy"] = null,
        };
        return OutboxEnvelopeFactory.BuildEnvelope(sourceGrainKey, streamId, localSeq, OutboxEvents.TaskCommentAdded, OutboxEvents.V1, now, actorKind, actorSessionId, actorMemberId, commandId, payload);
    }

    private static string StreamIdOf(string taskId) => "task:" + taskId;

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<CommentAppendReceipt> AppendAsync(DiscussionActor actor, TaskCommentCommand command)
    {
        var (teamId, taskId) = KeyParts;
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, teamId).ConfigureAwait(true);
        DiscussionAuthority.RequireCommentWriter(team, actor);
        if (command is null) throw DiscussionErrors.Fail("invalid-input", "command 必填");
        var text = CommentStore.NormalizeText(command.Text);
        var commandId = NormalizeCommandId(command.CommandId);
        var fingerprintSeed = new { kind = "comment", taskId, author = actor.SessionId ?? "", text };
        var fingerprint = DiscussionCodec.Sha256Hex(JsonSerializer.Serialize(fingerprintSeed));
        await OutboxDirectoryHelper.EnsureRegisteredAsync(_services, _grains, teamId, SourceGrainKey, StreamIdOf(taskId)).ConfigureAwait(true);
        var priorCommand = await _state.PerformRead(s => s?.ProcessedCommands?.FirstOrDefault(p => string.Equals(p.CommandId, commandId, StringComparison.Ordinal))).ConfigureAwait(true);
        if (priorCommand is not null)
        {
            if (!string.Equals(priorCommand.Fingerprint, fingerprint, StringComparison.Ordinal)) throw DiscussionErrors.Fail("command-id-conflict", $"commandId {commandId} 已被不同内容使用");
            var replay = CloneReceipt(priorCommand.Receipt);
            replay.Replayed = true;
            return replay;
        }
        var actorInfo = (Kind: DiscussionAuthority.KindOf(team, actor), SessionId: actor.SessionId, MemberId: DiscussionAuthority.MemberIdOf(team, actor));
        var basePlan = CommentStore.Plan(text);
        var pre = await _state.PerformRead(s =>
        {
            var state = s ?? new TaskCommentThreadState();
            var seq = Math.Max(1, state.NextSeq);
            var commentId = $"c-{seq}";
            var rev = state.Rev + 1;
            var now = NowMs;
            var candidate = new TaskCommentEntryState { CommentId = commentId, TaskId = taskId, Preview = basePlan.Preview, TextLength = basePlan.TextLength, TextSha256 = basePlan.TextSha256, InlineText = basePlan.InlineText, Ref = basePlan.Utf8Bytes > DiscussionRules.CommentInlineMaxBytes ? FileDiscussionBlobStore.RefPrefix + basePlan.TextSha256 : null, Rev = rev };
            var draft = BuildCommentEnvelope(SourceGrainKey, StreamIdOf(taskId), taskId, candidate, Math.Max(1UL, state.NextLocalSeq), now, actorInfo.Kind, actorInfo.SessionId, actorInfo.MemberId, commandId, candidate.Ref, false);
            OutboxStateOps.EnsureCapacity(state.Outbox ?? new List<OutboxEnvelope>(), state.OutboxBytes, LimitEvents(state), LimitBytes(state), new[] { draft });
            return new CommentPreflightState { Count = state.Outbox?.Count ?? 0, Bytes = state.OutboxBytes, Seq = seq, Rev = rev };
        }).ConfigureAwait(true);
        var plan = await CommentStore.StoreAsync(_blobs, teamId, text).ConfigureAwait(true);
        var appendReceipt = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            NormalizeState(s, teamId, taskId, now);
            s.TeamId = teamId;
            s.TaskId = taskId;
            var prior = s.ProcessedCommands.FirstOrDefault(p => string.Equals(p.CommandId, commandId, StringComparison.Ordinal));
            if (prior is not null)
            {
                if (!string.Equals(prior.Fingerprint, fingerprint, StringComparison.Ordinal)) throw DiscussionErrors.Fail("command-id-conflict", $"commandId {commandId} 已被不同内容使用");
                var replay = CloneReceipt(prior.Receipt);
                replay.Replayed = true;
                return replay;
            }
            var seq = Math.Max(1, s.NextSeq);
            var commentId = $"c-{seq}";
            var rev = s.Rev + 1;
            var entry = new TaskCommentEntryState
            {
                CommentId = commentId,
                TaskId = taskId,
                AuthorSessionId = actor.SessionId ?? "",
                InlineText = plan.InlineText,
                Ref = plan.Ref,
                Preview = plan.Preview,
                TextLength = plan.TextLength,
                TextSha256 = plan.TextSha256,
                CreatedAtMs = now,
                Rev = rev,
            };
            var draft = BuildCommentEnvelope(SourceGrainKey, StreamIdOf(taskId), taskId, entry, Math.Max(1UL, s.NextLocalSeq), now, actorInfo.Kind, actorInfo.SessionId, actorInfo.MemberId, commandId, plan.Ref, false);
            OutboxStateOps.EnsureCapacity(s.Outbox, s.OutboxBytes, LimitEvents(s), LimitBytes(s), new[] { draft });
            s.NextSeq = seq + 1;
            s.Rev = rev;
            s.Comments.Add(entry);
            s.UpdatedAtMs = now;
            s.Outbox.Add(draft);
            s.OutboxBytes += OutboxStateOps.BytesOf(new[] { draft });
            s.OutboxGeneration += 1;
            s.NextLocalSeq = Math.Max(s.NextLocalSeq, draft.LocalSeq + 1);
            var receipt = new CommentAppendReceipt
            {
                CommandId = commandId,
                TaskId = taskId,
                CommentId = commentId,
                TextLength = plan.TextLength,
                TextSha256 = plan.TextSha256,
                Preview = plan.Preview,
                Ref = plan.Ref,
                EventId = draft.EventId,
                Rev = rev,
                Replayed = false,
            };
            s.ProcessedCommands.Add(new CommentProcessedCommandState { CommandId = commandId, Fingerprint = fingerprint, Receipt = CloneReceipt(receipt), StoredAtMs = now });
            if (s.ProcessedCommands.Count > DiscussionRules.MaxProcessedCommands) s.ProcessedCommands.RemoveRange(0, s.ProcessedCommands.Count - DiscussionRules.MaxProcessedCommands);
            return receipt;
        }).ConfigureAwait(true);
        await RefreshTestSnapshotAsync().ConfigureAwait(true);
        return appendReceipt;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<CommentPage> ListAsync(DiscussionActor actor, CommentPageQuery query)
    {
        var (teamId, _) = KeyParts;
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, teamId).ConfigureAwait(true);
        DiscussionAuthority.RequireReader(team, actor);
        query ??= new CommentPageQuery();
        var limit = query.Limit ?? DiscussionRules.DefaultPageLimit;
        if (limit < 1 || limit > DiscussionRules.MaxPageLimit) throw DiscussionErrors.Fail("invalid-input", $"limit 必须在 1–{DiscussionRules.MaxPageLimit} 之间");
        var order = string.IsNullOrWhiteSpace(query.Order) ? "asc" : query.Order.Trim().ToLowerInvariant();
        if (order != "asc" && order != "desc") throw DiscussionErrors.Fail("invalid-input", "order 必须是 asc 或 desc");
        var offset = 0;
        if (!string.IsNullOrEmpty(query.Cursor))
        {
            if (!int.TryParse(query.Cursor, out offset) || offset < 0) throw DiscussionErrors.Fail("invalid-input", "cursor 非法");
        }
        return await _state.PerformRead(s =>
        {
            var all = (s?.Comments ?? new List<TaskCommentEntryState>()).AsEnumerable();
            if (order == "desc") all = all.Reverse();
            var list = all.ToList();
            var page = list.Skip(offset).Take(limit).Select(ViewOf).ToList();
            var hasMore = offset + limit < list.Count;
            return new CommentPage { Items = page, NextCursor = hasMore ? (offset + limit).ToString() : null, HasMore = hasMore };
        }).ConfigureAwait(true);
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<CommentBody?> GetAsync(DiscussionActor actor, string commentId)
    {
        var (teamId, _) = KeyParts;
        var team = await DiscussionAuthority.LoadTeamAsync(_grains, teamId).ConfigureAwait(true);
        DiscussionAuthority.RequireReader(team, actor);
        var id = (commentId ?? "").Trim();
        if (id.Length == 0) return null;
        var entry = await _state.PerformRead(s => s?.Comments?.FirstOrDefault(c => string.Equals(c.CommentId, id, StringComparison.Ordinal))).ConfigureAwait(true);
        if (entry is null) return null;
        var text = await CommentStore.ResolveTextAsync(_blobs, teamId, entry.InlineText, entry.Ref).ConfigureAwait(true);
        if (text is null) throw DiscussionErrors.Fail("not-found", $"评论正文不可读：{id}");
        return new CommentBody { Summary = ViewOf(entry), Text = text };
    }

    private static OutboxSourceCommittedSnapshot SnapshotOf(TaskCommentThreadState state, string sourceGrainKey, string streamId) => new()
    {
        SourceGrainKey = sourceGrainKey,
        StreamId = streamId,
        Generation = state.OutboxGeneration,
        OutboxBytes = state.OutboxBytes,
        NextLocalSeq = Math.Max(1, state.NextLocalSeq),
        LastAckedBatchGeneration = state.LastAckedBatchGeneration,
        Entries = (state.Outbox ?? new List<OutboxEnvelope>()).Select(OutboxEnvelopeFactory.CloneEnvelope).ToList(),
        RecentAckedBatches = state.RecentAckedBatches ?? new List<AckedOutboxBatch>(),
    };

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxBatch> TakeOutboxSnapshotAsync(string leaseId, int maxEvents, int maxBytes)
    {
        var (teamId, taskId) = KeyParts;
        OutboxSourceCommittedSnapshot? snapshot = null;
        var reader = _outboxReader?.Reader;
        if (reader is not null)
        {
            try { snapshot = await _state.PerformRead(s => { var state = s ?? new TaskCommentThreadState(); NormalizeState(state, teamId, taskId, NowMs); return SnapshotOf(state, SourceGrainKey, StreamIdOf(taskId)); }).ConfigureAwait(true); }
            catch (Exception ex) when (ex is not OutboxContractException) { throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed snapshot reader failed", retryable: true, details: "reader_failed", retryAfterMs: 1000, inner: ex); }
            if (snapshot is null) throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot is rebuilding", retryable: true, details: "snapshot_absent", retryAfterMs: 1000);
        }
        else if (DiscussionOutboxTestHooks.AllowDirectRead)
        {
            snapshot = DiscussionOutboxTestHooks.TestSnapshots.TryGetValue(SourceGrainKey, out var cached)
                ? cached
                : new OutboxSourceCommittedSnapshot { SourceGrainKey = SourceGrainKey, StreamId = StreamIdOf(taskId), Generation = 0, OutboxBytes = 0, NextLocalSeq = 1, Entries = new List<OutboxEnvelope>(), RecentAckedBatches = new List<AckedOutboxBatch>() };
        }
        else
        {
            throw new OutboxContractException(OutboxErrorCodes.SnapshotRebuilding, "committed outbox snapshot reader is not available", retryable: true, details: "reader_absent", retryAfterMs: 1000);
        }
        if (!string.Equals(snapshot.SourceGrainKey, SourceGrainKey, StringComparison.Ordinal) || !string.Equals(snapshot.StreamId, StreamIdOf(taskId), StringComparison.Ordinal))
            throw new OutboxContractException(OutboxErrorCodes.OutboxCorrupt, "committed snapshot source/stream mismatch");
        var batch = OutboxStateOps.TakeSnapshot(snapshot.Entries ?? new List<OutboxEnvelope>(), SourceGrainKey, StreamIdOf(taskId), leaseId, maxEvents, maxBytes, snapshot.Generation);
        RememberIssued(batch);
        return batch;
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxSourceCommittedSnapshot> ReadCommittedOutboxSnapshotAsync()
    {
        var (teamId, taskId) = KeyParts;
        return await _state.PerformRead(s =>
        {
            var state = s ?? new TaskCommentThreadState();
            NormalizeState(state, teamId, taskId, NowMs);
            return SnapshotOf(state, SourceGrainKey, StreamIdOf(taskId));
        }).ConfigureAwait(true);
    }

    private async Task RefreshTestSnapshotAsync()
    {
        if (!DiscussionOutboxTestHooks.AllowDirectRead) return;
        var (teamId, taskId) = KeyParts;
        var snapshot = await _state.PerformRead(s =>
        {
            var state = s ?? new TaskCommentThreadState();
            NormalizeState(state, teamId, taskId, NowMs);
            return SnapshotOf(state, SourceGrainKey, StreamIdOf(taskId));
        }).ConfigureAwait(true);
        DiscussionOutboxTestHooks.TestSnapshots[SourceGrainKey] = snapshot;
    }

    private void RememberIssued(OutboxBatch batch)
    {
        if (batch.IsEmpty) return;
        _issuedBatches[batch.BatchId] = new DiscussionIssuedOutboxBatch
        {
            BatchId = batch.BatchId,
            LeaseId = batch.LeaseId,
            Generation = batch.Generation,
            Entries = batch.Entries.Select(e => new AckedOutboxEntry { EventId = e.EventId, LocalSeq = e.LocalSeq, PayloadHash = e.PayloadHash }).ToList(),
        };
        if (_issuedBatches.Count > OutboxRules.MaxRecentAckedBatches) _issuedBatches.Remove(_issuedBatches.Keys.First());
    }

    [Transaction(TransactionOption.CreateOrJoin)]
    public async Task<OutboxAckResult> AckOutboxAsync(string batchId, List<OutboxDeliveryReceipt> receipts, List<string> payloadHashes, ulong generation, string? leaseId = null)
    {
        var (teamId, taskId) = KeyParts;
        var ackResult = await _state.PerformUpdate(s =>
        {
            var now = NowMs;
            NormalizeState(s, teamId, taskId, now);
            s.TeamId = teamId;
            s.TaskId = taskId;
            _issuedBatches.TryGetValue(batchId ?? "", out var issued);
            var plan = OutboxStateOps.ComputeAck(s.Outbox, s.OutboxBytes, s.OutboxGeneration, s.LastAckedBatchGeneration, s.RecentAckedBatches, SourceGrainKey, StreamIdOf(taskId), batchId ?? "", receipts, payloadHashes, generation, leaseId, now, issued);
            if (!plan.Mutated) return plan.Result;
            s.Outbox = plan.Remaining;
            s.OutboxBytes = plan.OutboxBytes;
            s.OutboxGeneration = plan.OutboxGeneration;
            s.LastAckedBatchGeneration = plan.LastAckedBatchGeneration;
            s.RecentAckedBatches = plan.RecentAckedBatches;
            s.UpdatedAtMs = now;
            return plan.Result;
        }).ConfigureAwait(true);
        await RefreshTestSnapshotAsync().ConfigureAwait(true);
        return ackResult;
    }
}
