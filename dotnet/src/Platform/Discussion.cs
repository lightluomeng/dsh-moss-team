using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Orleans;

namespace DshMossTeam.Platform;

public static class DiscussionRules
{
    public const int MaxItems = 50;
    public const int MinOptions = 2;
    public const int MaxOptions = 12;
    public const int MaxSourceRefs = 8;
    public const int MaxRoundTitle = 120;
    public const int MaxIntro = 2000;
    public const int MaxItemTitle = 200;
    public const int MaxContext = 4000;
    public const int MaxOptionLabel = 120;
    public const int MaxOptionDescription = 500;
    public const int MaxOtherText = 500;
    public const int MaxNote = 500;
    public const int MaxDispositionText = 500;
    public const int MaxItemIds = 50;
    public const int MaxAnswerBatch = 50;
    public const int MaxScopeTaskIds = 200;
    public const int MaxRequests = 100;
    public const int MaxOutbox = 128;
    public const int MaxProcessedCommands = 128;
    public const int DefaultPageLimit = 20;
    public const int MaxPageLimit = 50;
    public const int CommentMaxLength = 2000;
    public const int CommentInlineMaxBytes = 1024;
    public const int CommentPreviewMax = 120;
    public static readonly Regex ItemIdPattern = new(@"^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$", RegexOptions.Compiled);
    public static readonly string[] AnswerKinds = ["choose", "exclude", "shelve", "explain"];
    public static readonly string[] Modes = ["discussion", "review"];
    public static readonly string[] Actions = ["publish", "patch", "resolve", "keep", "remove"];
    public static readonly string[] Dispositions = ["open", "resolved", "kept", "removed"];
    public static readonly string[] Decisions = ["accept", "reject", "neutral"];
}

public sealed class DiscussionException : Exception
{
    public string Code { get; }
    public int Status { get; }
    public Dictionary<string, string> Details { get; }

    public DiscussionException(string code, string message, int status = 400, Dictionary<string, string>? details = null, Exception? inner = null) : base(message, inner)
    {
        Code = code;
        Status = status;
        Details = details ?? new Dictionary<string, string>(StringComparer.Ordinal);
    }
}

public static class DiscussionErrors
{
    public const string Prefix = "discussion_command:";
    private const char DetailSeparator = '\u001f';

    public static int StatusOf(string code) => code switch
    {
        "forbidden" => 403,
        "no-board" or "not-found" or "item-not-found" or "comment-not-found" => 404,
        "round-immutable" or "revision-conflict" or "item-removed" or "command-id-conflict" or "stale_leader_epoch" => 409,
        "team-unavailable" => 503,
        "too-many-requests" => 429,
        "outbox_backpressure" or "directory_unavailable" or "snapshot_rebuilding" => 503,
        "outbox_event_too_large" => 422,
        "invalid_batch" or "stale_batch" or "snapshot_generation_invalid" or "outbox_lease_mismatch" or "outbox_prefix_mismatch" or "ack_payload_hash_mismatch" or "ack_gap" or "ack_unknown_entry" or "ack_batch_incomplete" or "ack_receipts_required" or "outbox_payload_hash_mismatch" or "outbox_payload_not_canonical" or "outbox_actor_invalid" or "event_type_unregistered" or "event_type_version_unsupported" => 409,
        _ => 400,
    };

    public static InvalidOperationException Fail(string code, string message, Dictionary<string, string>? details = null)
    {
        var suffix = details is { Count: > 0 } ? DetailSeparator + JsonSerializer.Serialize(details) : "";
        return new InvalidOperationException(Prefix + code + ":" + message + suffix);
    }

    public static DiscussionException? Find(Exception? exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is DiscussionException discussion) return discussion;
            var message = current.Message;
            if (string.IsNullOrEmpty(message) || !message.StartsWith(Prefix, StringComparison.Ordinal)) continue;
            var rest = message.Substring(Prefix.Length);
            var separator = rest.IndexOf(':');
            if (separator <= 0) continue;
            var code = rest.Substring(0, separator);
            var body = rest.Substring(separator + 1);
            var details = new Dictionary<string, string>(StringComparer.Ordinal);
            var detailAt = body.IndexOf(DetailSeparator);
            if (detailAt >= 0)
            {
                var json = body.Substring(detailAt + 1);
                body = body.Substring(0, detailAt);
                try
                {
                    var parsed = JsonSerializer.Deserialize<Dictionary<string, string>>(json);
                    if (parsed is not null) foreach (var pair in parsed) details[pair.Key] = pair.Value;
                }
                catch { }
            }
            return new DiscussionException(code, body, StatusOf(code), details, current);
        }
        return null;
    }

    public static string? CodeOf(Exception? exception) => Find(exception)?.Code;

    public static void Require(bool condition, string code, string message, Dictionary<string, string>? details = null)
    {
        if (!condition) throw Fail(code, message, details);
    }
}

[GenerateSerializer]
public sealed class DiscussionActor
{
    [Id(0)] public string? SessionId { get; set; }
    [Id(1)] public string ActorKind { get; set; } = "session";

    public static DiscussionActor Session(string sessionId) => new() { SessionId = sessionId, ActorKind = "session" };
    public static DiscussionActor User(string actorId) => new() { SessionId = actorId, ActorKind = "user" };
    public static DiscussionActor System() => new() { SessionId = "system", ActorKind = "system" };
}

[GenerateSerializer]
public sealed class DiscussionScopeState
{
    [Id(0)] public List<string> TaskIds { get; set; } = new();
    [Id(1)] public bool IncludeDescendants { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionScopeInput
{
    [Id(0)] public List<string>? TaskIds { get; set; }
    [Id(1)] public bool IncludeDescendants { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionOptionState
{
    [Id(0)] public string Id { get; set; } = "";
    [Id(1)] public string Label { get; set; } = "";
    [Id(2)] public string Description { get; set; } = "";
    [Id(3)] public string Decision { get; set; } = "neutral";
}

[GenerateSerializer]
public sealed class DiscussionOptionInput
{
    [Id(0)] public string? Id { get; set; }
    [Id(1)] public string? Label { get; set; }
    [Id(2)] public string? Description { get; set; }
    [Id(3)] public string? Decision { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionItemInput
{
    [Id(0)] public string? Id { get; set; }
    [Id(1)] public int? Order { get; set; }
    [Id(2)] public string? Title { get; set; }
    [Id(3)] public string? Context { get; set; }
    [Id(4)] public List<string>? SourceRefs { get; set; }
    [Id(5)] public string? Selection { get; set; }
    [Id(6)] public bool? AllowOther { get; set; }
    [Id(7)] public List<DiscussionOptionInput>? Options { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionAnswerState
{
    [Id(0)] public string Kind { get; set; } = "choose";
    [Id(1)] public List<string> Selected { get; set; } = new();
    [Id(2)] public string? OtherText { get; set; }
    [Id(3)] public string? Note { get; set; }
    [Id(4)] public int AnswerRevision { get; set; }
    [Id(5)] public long AnsweredAtMs { get; set; }
    [Id(6)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionAnswerInput
{
    [Id(0)] public string ItemId { get; set; } = "";
    [Id(1)] public string Kind { get; set; } = "choose";
    [Id(2)] public List<string>? Selected { get; set; }
    [Id(3)] public string? OtherText { get; set; }
    [Id(4)] public string? Note { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionItemState
{
    [Id(0)] public string Id { get; set; } = "";
    [Id(1)] public int Order { get; set; }
    [Id(2)] public string Title { get; set; } = "";
    [Id(3)] public string Context { get; set; } = "";
    [Id(4)] public List<string> SourceRefs { get; set; } = new();
    [Id(5)] public string Selection { get; set; } = "single";
    [Id(6)] public bool AllowOther { get; set; } = true;
    [Id(7)] public List<DiscussionOptionState> Options { get; set; } = new();
    [Id(8)] public DiscussionAnswerState? Answer { get; set; }
    [Id(9)] public string Disposition { get; set; } = "open";
    [Id(10)] public string? Resolution { get; set; }
    [Id(11)] public long? DispositionAtMs { get; set; }
    [Id(12)] public string? DispositionBy { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionRoundState
{
    [Id(0)] public int Round { get; set; }
    [Id(1)] public string Mode { get; set; } = "discussion";
    [Id(2)] public string Status { get; set; } = "open";
    [Id(3)] public string Title { get; set; } = "";
    [Id(4)] public string Intro { get; set; } = "";
    [Id(5)] public DiscussionScopeState Scope { get; set; } = new();
    [Id(6)] public string? ExpiresAt { get; set; }
    [Id(7)] public List<DiscussionItemState> Items { get; set; } = new();
    [Id(8)] public long BaseRevision { get; set; }
    [Id(9)] public long PublishedAtMs { get; set; }
    [Id(10)] public long UpdatedAtMs { get; set; }
    [Id(11)] public long? ArchivedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionRequestState
{
    [Id(0)] public string Kind { get; set; } = "";
    [Id(1)] public string Status { get; set; } = "";
    [Id(2)] public string At { get; set; } = "";
    [Id(3)] public string RequestId { get; set; } = "";
    [Id(4)] public string RequestKey { get; set; } = "";
    [Id(5)] public string Action { get; set; } = "";
    [Id(6)] public string RequestedBy { get; set; } = "";
    [Id(7)] public long BaseRevision { get; set; }
    [Id(8)] public int Round { get; set; }
    [Id(9)] public long CreatedAtMs { get; set; }
    [Id(10)] public long UpdatedAtMs { get; set; }
    [Id(11)] public int Attempts { get; set; }
    [Id(12)] public string? DeliveryId { get; set; }
    [Id(13)] public long? DeliveredAtMs { get; set; }
    [Id(14)] public long? ConsumedAtMs { get; set; }
    [Id(15)] public long? ConsumedByRevision { get; set; }
    [Id(16)] public string? ErrorCode { get; set; }
    [Id(17)] public string? Error { get; set; }
    [Id(18)] public string? Note { get; set; }
    [Id(19)] public string? ProviderMessageId { get; set; }
    [Id(20)] public long? CancelledAtMs { get; set; }
    [Id(21)] public string? SupersededByRequestId { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionStaleRequestState
{
    [Id(0)] public string RequestId { get; set; } = "";
    [Id(1)] public long RequestedAtMs { get; set; }
    [Id(2)] public long BaseRevision { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionDeliverySummary
{
    [Id(0)] public int PendingCount { get; set; }
    [Id(1)] public string? LastRequestId { get; set; }
    [Id(2)] public string? LastRequestKind { get; set; }
    [Id(3)] public string? LastRequestStatus { get; set; }
    [Id(4)] public long? LastRequestAtMs { get; set; }
    [Id(5)] public int Attempts { get; set; }
    [Id(6)] public string? LastErrorCode { get; set; }
    [Id(7)] public string? LastError { get; set; }
    [Id(8)] public string? DeliveryId { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionRoundDetail
{
    [Id(0)] public int Round { get; set; }
    [Id(1)] public string Mode { get; set; } = "discussion";
    [Id(2)] public string Status { get; set; } = "active";
    [Id(3)] public string Title { get; set; } = "";
    [Id(4)] public string Intro { get; set; } = "";
    [Id(5)] public DiscussionScopeState Scope { get; set; } = new();
    [Id(6)] public string? ExpiresAt { get; set; }
    [Id(7)] public long PublishedAtMs { get; set; }
    [Id(8)] public long UpdatedAtMs { get; set; }
    [Id(9)] public long? ArchivedAtMs { get; set; }
    [Id(10)] public long BaseRevision { get; set; }
    [Id(11)] public bool ReadOnly { get; set; }
    [Id(12)] public bool ExpiredNow { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionRequestCommand
{
    [Id(0)] public string Action { get; set; } = "";
    [Id(1)] public string? RequestKey { get; set; }
    [Id(2)] public string? Note { get; set; }
    [Id(3)] public string? RequestId { get; set; }
    [Id(4)] public long? ExpectedLeaderEpoch { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionRequestReceipt
{
    [Id(0)] public bool Ok { get; set; } = true;
    [Id(1)] public bool Deduped { get; set; }
    [Id(2)] public DiscussionRequestState Request { get; set; } = new();
    [Id(3)] public long Revision { get; set; }
    [Id(4)] public int Round { get; set; }
    [Id(5)] public DiscussionStaleRequestState? StaleRequest { get; set; }
    [Id(6)] public bool Retry { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionRequestDeliveryUpdate
{
    [Id(0)] public string RequestId { get; set; } = "";
    [Id(1)] public string? DeliveryId { get; set; }
    [Id(2)] public int Attempt { get; set; }
    [Id(3)] public string Status { get; set; } = "";
    [Id(4)] public string? ErrorCode { get; set; }
    [Id(5)] public string? Error { get; set; }
    [Id(6)] public string? ProviderMessageId { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionRequestsQuery
{
    [Id(0)] public bool IncludeTerminal { get; set; } = true;
    [Id(1)] public int Limit { get; set; } = 50;
    [Id(2)] public string? Action { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionDeliveryOutcome
{
    [Id(0)] public bool Ok { get; set; } = true;
    [Id(1)] public string RequestId { get; set; } = "";
    [Id(2)] public string Status { get; set; } = "";
    [Id(3)] public bool Ignored { get; set; }
    [Id(4)] public bool Retained { get; set; }
    [Id(5)] public int Attempts { get; set; }
    [Id(6)] public string? DeliveryId { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionProcessedCommandState
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string Fingerprint { get; set; } = "";
    [Id(2)] public string Kind { get; set; } = "write";
    [Id(3)] public DiscussionWriteReceipt Receipt { get; set; } = new();
    [Id(4)] public long StoredAtMs { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionState
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public int CurrentRound { get; set; }
    [Id(2)] public long Revision { get; set; }
    [Id(3)] public int NextRoundSeq { get; set; } = 1;
    [Id(4)] public List<DiscussionRoundState> Rounds { get; set; } = new();
    [Id(5)] public List<DiscussionProcessedCommandState> ProcessedCommands { get; set; } = new();
    [Id(6)] public List<OutboxEnvelope> Outbox { get; set; } = new();
    [Id(9)] public List<DiscussionRequestState> Requests { get; set; } = new();
    [Id(10)] public long CreatedAtMs { get; set; }
    [Id(11)] public long UpdatedAtMs { get; set; }
    [Id(12)] public ulong NextLocalSeq { get; set; } = 1;
    [Id(13)] public ulong OutboxGeneration { get; set; }
    [Id(14)] public int OutboxBytes { get; set; }
    [Id(15)] public ulong LastAckedBatchGeneration { get; set; }
    [Id(16)] public List<AckedOutboxBatch> RecentAckedBatches { get; set; } = new();
    [Id(17)] public long NextRequestSeq { get; set; } = 1;
    [Id(18)] public DiscussionStaleRequestState? StaleRequest { get; set; }
    [Id(19)] public int OutboxMaxEvents { get; set; } = OutboxRules.DefaultMaxEvents;
    [Id(20)] public int OutboxMaxBytes { get; set; } = OutboxRules.DefaultMaxBytes;
}

[GenerateSerializer]
public sealed class DiscussionReadQuery
{
    [Id(0)] public int? Round { get; set; }
    [Id(1)] public bool IncludeArchived { get; set; }
    [Id(2)] public bool IncludeRequests { get; set; } = true;
    [Id(3)] public List<string>? Sections { get; set; }
    [Id(4)] public int? Limit { get; set; }
    [Id(5)] public string? Cursor { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionCounts
{
    [Id(0)] public int Items { get; set; }
    [Id(1)] public int Answers { get; set; }
    [Id(2)] public int Pending { get; set; }
    [Id(3)] public int Answered { get; set; }
    [Id(4)] public int Excluded { get; set; }
    [Id(5)] public int Shelved { get; set; }
    [Id(6)] public int Explained { get; set; }
    [Id(7)] public int Resolved { get; set; }
    [Id(8)] public int Removed { get; set; }
    [Id(9)] public int AwaitingLeader { get; set; }
    [Id(10)] public int Total { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionItemView
{
    [Id(0)] public string Id { get; set; } = "";
    [Id(1)] public int Order { get; set; }
    [Id(2)] public string Title { get; set; } = "";
    [Id(3)] public string Context { get; set; } = "";
    [Id(4)] public List<string> SourceRefs { get; set; } = new();
    [Id(5)] public string Selection { get; set; } = "single";
    [Id(6)] public bool AllowOther { get; set; }
    [Id(7)] public List<DiscussionOptionState> Options { get; set; } = new();
    [Id(8)] public DiscussionAnswerState? Answer { get; set; }
    [Id(9)] public string? AnswerSummary { get; set; }
    [Id(10)] public string Disposition { get; set; } = "open";
    [Id(11)] public string? Resolution { get; set; }
    [Id(12)] public string DisplayState { get; set; } = "pending";
    [Id(13)] public string? DerivedVerdict { get; set; }
    [Id(14)] public int AnswerRevision { get; set; }
    [Id(15)] public string? DispositionBy { get; set; }
    [Id(16)] public long? DispositionAtMs { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionItemsPage
{
    [Id(0)] public List<DiscussionItemView> Items { get; set; } = new();
    [Id(1)] public string? NextCursor { get; set; }
    [Id(2)] public bool HasMore { get; set; }
    [Id(3)] public bool Truncated { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionRoundSummary
{
    [Id(0)] public int Round { get; set; }
    [Id(1)] public string Title { get; set; } = "";
    [Id(2)] public string Status { get; set; } = "open";
    [Id(3)] public string Mode { get; set; } = "discussion";
    [Id(4)] public bool Archived { get; set; }
    [Id(5)] public long BaseRevision { get; set; }
    [Id(6)] public string? ExpiresAt { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionReadResult
{
    [Id(0)] public bool HasBoard { get; set; }
    [Id(1)] public int? Round { get; set; }
    [Id(2)] public bool IsArchived { get; set; }
    [Id(3)] public long Revision { get; set; }
    [Id(4)] public List<DiscussionRoundSummary> Rounds { get; set; } = new();
    [Id(5)] public DiscussionCounts Counts { get; set; } = new();
    [Id(6)] public int PendingCount { get; set; }
    [Id(7)] public int AwaitingLeaderCount { get; set; }
    [Id(8)] public DiscussionItemsPage Page { get; set; } = new();
    [Id(9)] public List<DiscussionRequestState> Requests { get; set; } = new();
    [Id(10)] public DiscussionRoundDetail? RoundDetail { get; set; }
    [Id(11)] public DiscussionStaleRequestState? StaleRequest { get; set; }
    [Id(12)] public DiscussionDeliverySummary Delivery { get; set; } = new();
}

[GenerateSerializer]
public sealed class DiscussionItemResult
{
    [Id(0)] public string ItemId { get; set; } = "";
    [Id(1)] public string Status { get; set; } = "";
    [Id(2)] public string? Message { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionAnswersReceipt
{
    [Id(0)] public int Received { get; set; }
    [Id(1)] public List<string> ItemIds { get; set; } = new();
}

[GenerateSerializer]
public sealed class DiscussionWriteReceipt
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string Action { get; set; } = "";
    [Id(2)] public long Revision { get; set; }
    [Id(3)] public int Round { get; set; }
    [Id(4)] public List<string> ItemIds { get; set; } = new();
    [Id(5)] public DiscussionAnswersReceipt Answers { get; set; } = new();
    [Id(6)] public DiscussionCounts Counts { get; set; } = new();
    [Id(7)] public int PendingCount { get; set; }
    [Id(8)] public int AwaitingLeaderCount { get; set; }
    [Id(9)] public bool Republished { get; set; }
    [Id(10)] public List<DiscussionItemResult> Results { get; set; } = new();
    [Id(11)] public bool Replayed { get; set; }
    [Id(12)] public bool Unchanged { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionWriteCommand
{
    [Id(0)] public string Action { get; set; } = "";
    [Id(1)] public long? BaseRevision { get; set; }
    [Id(2)] public int? Round { get; set; }
    [Id(3)] public string? Mode { get; set; }
    [Id(4)] public string? Title { get; set; }
    [Id(5)] public string? Intro { get; set; }
    [Id(6)] public string? ExpiresAt { get; set; }
    [Id(7)] public bool ExpiresAtSpecified { get; set; }
    [Id(8)] public DiscussionScopeInput? Scope { get; set; }
    [Id(9)] public List<DiscussionItemInput>? Items { get; set; }
    [Id(10)] public List<DiscussionItemInput>? AddItems { get; set; }
    [Id(11)] public List<string>? ItemIds { get; set; }
    [Id(12)] public List<DiscussionAnswerInput>? Answers { get; set; }
    [Id(13)] public string? Resolution { get; set; }
    [Id(14)] public string? Note { get; set; }
    [Id(15)] public string? Reason { get; set; }
    [Id(16)] public string? CommandId { get; set; }
    [Id(17)] public long? ExpectedLeaderEpoch { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionAnswerCommand
{
    [Id(0)] public long? BaseRevision { get; set; }
    [Id(1)] public List<DiscussionAnswerInput> Answers { get; set; } = new();
    [Id(2)] public string? CommandId { get; set; }
    [Id(3)] public long? ExpectedLeaderEpoch { get; set; }
}

[GenerateSerializer]
public sealed class DiscussionSummary
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public bool HasBoard { get; set; }
    [Id(2)] public bool HasActiveRound { get; set; }
    [Id(3)] public int Round { get; set; }
    [Id(4)] public long Revision { get; set; }
    [Id(5)] public string Status { get; set; } = "none";
    [Id(6)] public int Total { get; set; }
    [Id(7)] public int Pending { get; set; }
    [Id(8)] public int Answered { get; set; }
    [Id(9)] public int AwaitingLeader { get; set; }
    [Id(10)] public DiscussionCounts Counts { get; set; } = new();
    [Id(11)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class TaskCommentCommand
{
    [Id(0)] public string Text { get; set; } = "";
    [Id(1)] public string? CommandId { get; set; }
}

[GenerateSerializer]
public sealed class CommentAppendReceipt
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public string CommentId { get; set; } = "";
    [Id(3)] public int TextLength { get; set; }
    [Id(4)] public string TextSha256 { get; set; } = "";
    [Id(5)] public string Preview { get; set; } = "";
    [Id(6)] public string? Ref { get; set; }
    [Id(7)] public string EventId { get; set; } = "";
    [Id(8)] public long Rev { get; set; }
    [Id(9)] public bool Replayed { get; set; }
}

[GenerateSerializer]
public sealed class CommentPageQuery
{
    [Id(0)] public string? Cursor { get; set; }
    [Id(1)] public int? Limit { get; set; }
    [Id(2)] public string Order { get; set; } = "asc";
}

[GenerateSerializer]
public sealed class CommentView
{
    [Id(0)] public string CommentId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public string AuthorSessionId { get; set; } = "";
    [Id(3)] public string TextPreview { get; set; } = "";
    [Id(4)] public int TextLength { get; set; }
    [Id(5)] public string TextSha256 { get; set; } = "";
    [Id(6)] public string? Ref { get; set; }
    [Id(7)] public string? InlineText { get; set; }
    [Id(8)] public long CreatedAtMs { get; set; }
    [Id(9)] public long Rev { get; set; }
}

[GenerateSerializer]
public sealed class CommentPage
{
    [Id(0)] public List<CommentView> Items { get; set; } = new();
    [Id(1)] public string? NextCursor { get; set; }
    [Id(2)] public bool HasMore { get; set; }
}

[GenerateSerializer]
public sealed class CommentBody
{
    [Id(0)] public CommentView Summary { get; set; } = new();
    [Id(1)] public string Text { get; set; } = "";
}

[GenerateSerializer]
public sealed class CommentPreflightState
{
    [Id(0)] public int Count { get; set; }
    [Id(1)] public int Bytes { get; set; }
    [Id(2)] public long Seq { get; set; }
    [Id(3)] public long Rev { get; set; }
}

[GenerateSerializer]
public sealed class TaskCommentEntryState
{
    [Id(0)] public string CommentId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public string AuthorSessionId { get; set; } = "";
    [Id(3)] public string? InlineText { get; set; }
    [Id(4)] public string? Ref { get; set; }
    [Id(5)] public string Preview { get; set; } = "";
    [Id(6)] public int TextLength { get; set; }
    [Id(7)] public string TextSha256 { get; set; } = "";
    [Id(8)] public long CreatedAtMs { get; set; }
    [Id(9)] public long Rev { get; set; }
}

[GenerateSerializer]
public sealed class CommentProcessedCommandState
{
    [Id(0)] public string CommandId { get; set; } = "";
    [Id(1)] public string Fingerprint { get; set; } = "";
    [Id(2)] public CommentAppendReceipt Receipt { get; set; } = new();
    [Id(3)] public long StoredAtMs { get; set; }
}

[GenerateSerializer]
public sealed class TaskCommentThreadState
{
    [Id(0)] public string TeamId { get; set; } = "";
    [Id(1)] public string TaskId { get; set; } = "";
    [Id(2)] public long NextSeq { get; set; } = 1;
    [Id(3)] public long Rev { get; set; }
    [Id(4)] public List<TaskCommentEntryState> Comments { get; set; } = new();
    [Id(5)] public List<CommentProcessedCommandState> ProcessedCommands { get; set; } = new();
    [Id(6)] public List<OutboxEnvelope> Outbox { get; set; } = new();
    [Id(9)] public long UpdatedAtMs { get; set; }
    [Id(10)] public ulong NextLocalSeq { get; set; } = 1;
    [Id(11)] public ulong OutboxGeneration { get; set; }
    [Id(12)] public int OutboxBytes { get; set; }
    [Id(13)] public ulong LastAckedBatchGeneration { get; set; }
    [Id(14)] public List<AckedOutboxBatch> RecentAckedBatches { get; set; } = new();
    [Id(15)] public int OutboxMaxEvents { get; set; } = OutboxRules.DefaultMaxEvents;
    [Id(16)] public int OutboxMaxBytes { get; set; } = OutboxRules.DefaultMaxBytes;
}

public static class DiscussionKeys
{
    public static string DiscussionKey(string teamId) => $"{TeamKeys.TeamKey(teamId)}/discussion";
    public static string TaskCommentKey(string teamId, string taskId) => $"{TeamKeys.TaskKey(teamId, ValidateTaskId(taskId))}/comments";

    public static string TeamIdOfDiscussionKey(string key)
    {
        if (string.IsNullOrEmpty(key) || !key.EndsWith("/discussion", StringComparison.Ordinal)) throw new ArgumentException("无效的 discussion grain key", nameof(key));
        return TeamKeys.TeamIdOfKey(key);
    }

    public static (string TeamId, string TaskId) ParseCommentKey(string key)
    {
        const string marker = "/task/";
        const string suffix = "/comments";
        if (string.IsNullOrEmpty(key) || !key.EndsWith(suffix, StringComparison.Ordinal)) throw new ArgumentException("无效的 comments grain key", nameof(key));
        var teamId = TeamKeys.TeamIdOfKey(key);
        var start = key.IndexOf(marker, StringComparison.Ordinal);
        if (start < 0) throw new ArgumentException("无效的 comments grain key", nameof(key));
        var taskStart = start + marker.Length;
        var taskId = key.Substring(taskStart, key.Length - taskStart - suffix.Length);
        return (teamId, ValidateTaskId(taskId));
    }

    public static string ValidateTaskId(string? taskId)
    {
        var value = (taskId ?? "").Trim();
        if (value.Length == 0 || value.Length > 128 || value.Any(char.IsControl) || value.Contains('/') || value.Contains('\\')) throw DiscussionErrors.Fail("invalid-input", "taskId 非法");
        return value;
    }
}

public static class DiscussionCodec
{
    private static readonly UTF8Encoding Utf8NoBom = new(false);

    public static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public static int CpLen(string? value)
    {
        if (string.IsNullOrEmpty(value)) return 0;
        var count = 0;
        foreach (var _ in value.EnumerateRunes()) count += 1;
        return count;
    }

    public static string PreviewOf(string text, int maxCodePoints = DiscussionRules.CommentPreviewMax)
    {
        var value = text ?? "";
        var builder = new StringBuilder();
        var count = 0;
        foreach (var rune in value.EnumerateRunes())
        {
            if (count >= maxCodePoints) break;
            builder.Append(rune.ToString());
            count += 1;
        }
        return builder.ToString();
    }

    public static string Sha256Hex(string text) => Convert.ToHexString(SHA256.HashData(Utf8NoBom.GetBytes(text ?? ""))).ToLowerInvariant();

    public static string StableHash(string text) => Sha256Hex(text);

    public static bool HasDisallowedControl(string? text, bool allowLineBreaks = false)
    {
        if (string.IsNullOrEmpty(text)) return false;
        foreach (var ch in text)
        {
            if (ch == '\u0000') return true;
            if (!char.IsControl(ch)) continue;
            if (allowLineBreaks && (ch == '\n' || ch == '\r' || ch == '\t')) continue;
            return true;
        }
        return false;
    }

    public static string? NormalizeText(string? value, int maxCodePoints, string code, string field, bool allowLineBreaks = true, bool trim = true)
    {
        if (value is null) return null;
        var text = trim ? value.Trim() : value;
        if (maxCodePoints >= 0 && CpLen(text) > maxCodePoints) throw DiscussionErrors.Fail(code, $"{field} 超过 {maxCodePoints} 字符", new Dictionary<string, string> { ["field"] = field });
        if (HasDisallowedControl(text, allowLineBreaks)) throw DiscussionErrors.Fail("invalid-input", $"{field} 含非法控制字符", new Dictionary<string, string> { ["field"] = field });
        return text;
    }

    public static string? ValidateExpiresAt(string? value)
    {
        if (value is null) return null;
        var text = value.Trim();
        if (text.Length == 0) throw DiscussionErrors.Fail("invalid-input", "expiresAt 必须是 ISO 8601 时间或 null");
        if (!DateTimeOffset.TryParse(text, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind, out _)) throw DiscussionErrors.Fail("invalid-input", "expiresAt 必须是 ISO 8601 时间或 null");
        return text;
    }

    public static void EnsureActorShape(DiscussionActor? actor)
    {
        DiscussionErrors.Require(actor is not null, "forbidden", "forbidden");
        var kind = string.IsNullOrWhiteSpace(actor!.ActorKind) ? "session" : actor.ActorKind.Trim().ToLowerInvariant();
        DiscussionErrors.Require(kind is "session" or "user" or "system", "forbidden", "forbidden");
        if (kind == "session") DiscussionErrors.Require(!string.IsNullOrWhiteSpace(actor.SessionId), "forbidden", "forbidden");
        if (kind == "user") DiscussionErrors.Require(!string.IsNullOrWhiteSpace(actor.SessionId), "forbidden", "forbidden");
        if (kind == "system") DiscussionErrors.Require(string.Equals(actor.SessionId, "system", StringComparison.Ordinal), "forbidden", "forbidden");
    }

    public static bool IsUserActor(DiscussionActor actor) => string.Equals(actor.ActorKind?.Trim(), "user", StringComparison.OrdinalIgnoreCase);
}

public static class DiscussionDomain
{
    public static List<DiscussionOptionState> NormalizeOptions(List<DiscussionOptionInput>? rawOptions, int itemIndex)
    {
        if (rawOptions is null || rawOptions.Count < DiscussionRules.MinOptions || rawOptions.Count > DiscussionRules.MaxOptions)
            throw DiscussionErrors.Fail("invalid-item", $"第 {itemIndex + 1} 个讨论点的 options 必须是 {DiscussionRules.MinOptions}–{DiscussionRules.MaxOptions} 项");
        var result = new List<DiscussionOptionState>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        for (var i = 0; i < rawOptions.Count; i += 1)
        {
            var raw = rawOptions[i] ?? new DiscussionOptionInput();
            var id = string.IsNullOrEmpty(raw.Id) ? $"o{i + 1}" : raw.Id!;
            if (!DiscussionRules.ItemIdPattern.IsMatch(id)) throw DiscussionErrors.Fail("invalid-option", $"选项 id 非法：{raw.Id}");
            if (!seen.Add(id)) throw DiscussionErrors.Fail("invalid-option", $"选项 id 重复：{id}");
            var label = (raw.Label ?? "").Trim();
            if (label.Length == 0) throw DiscussionErrors.Fail("invalid-option", $"选项 {id} 的 label 不能为空");
            if (DiscussionCodec.CpLen(label) > DiscussionRules.MaxOptionLabel) throw DiscussionErrors.Fail("invalid-option", $"选项 {id} 的 label 超过 {DiscussionRules.MaxOptionLabel} 字符");
            var description = raw.Description ?? "";
            if (DiscussionCodec.CpLen(description) > DiscussionRules.MaxOptionDescription) throw DiscussionErrors.Fail("invalid-option", $"选项 {id} 的 description 超过 {DiscussionRules.MaxOptionDescription} 字符");
            if (DiscussionCodec.HasDisallowedControl(description, true)) throw DiscussionErrors.Fail("invalid-option", $"选项 {id} 的 description 含非法控制字符");
            var decision = string.IsNullOrEmpty(raw.Decision) ? "neutral" : raw.Decision!;
            if (!DiscussionRules.Decisions.Contains(decision, StringComparer.Ordinal)) throw DiscussionErrors.Fail("invalid-option", $"选项 {id} 的 decision 非法：{raw.Decision}");
            result.Add(new DiscussionOptionState { Id = id, Label = label, Description = description, Decision = decision });
        }
        return result;
    }

    public static List<string> ValidateSourceRefs(List<string>? rawRefs)
    {
        var result = new List<string>();
        if (rawRefs is null) return result;
        if (rawRefs.Count > DiscussionRules.MaxSourceRefs) throw DiscussionErrors.Fail("invalid-source-ref", $"sourceRefs 最多 {DiscussionRules.MaxSourceRefs} 项");
        foreach (var raw in rawRefs)
        {
            var value = (raw ?? "").Trim();
            if (value.Length == 0 || DiscussionCodec.CpLen(value) > 256 || DiscussionCodec.HasDisallowedControl(value, false)) throw DiscussionErrors.Fail("invalid-source-ref", "sourceRefs 必须是非空且 ≤256 字符的字符串");
            if (value.StartsWith("/") || value.StartsWith("\\") || value.Contains("..") || (value.Length > 1 && value[1] == ':')) throw DiscussionErrors.Fail("invalid-source-ref", "sourceRefs 不得是绝对路径或越界路径");
            result.Add(value);
        }
        return result;
    }

    public static List<DiscussionItemState> NormalizeItems(List<DiscussionItemInput>? rawItems, int nextIndex, HashSet<string> existingIds, string requiredCode = "items-required")
    {
        if (rawItems is null || rawItems.Count == 0) throw DiscussionErrors.Fail(requiredCode, "items 至少需要 1 项");
        if (rawItems.Count > DiscussionRules.MaxItems) throw DiscussionErrors.Fail("too-many-items", $"items 最多 {DiscussionRules.MaxItems} 项");
        if (existingIds.Count + rawItems.Count > DiscussionRules.MaxItems) throw DiscussionErrors.Fail("too-many-items", $"追加后讨论点总数不能超过 {DiscussionRules.MaxItems}");
        var ids = new HashSet<string>(existingIds, StringComparer.Ordinal);
        var result = new List<DiscussionItemState>();
        for (var i = 0; i < rawItems.Count; i += 1)
        {
            var raw = rawItems[i] ?? new DiscussionItemInput();
            var id = string.IsNullOrEmpty(raw.Id) ? GenerateItemId(nextIndex + i, ids) : raw.Id!;
            if (!DiscussionRules.ItemIdPattern.IsMatch(id)) throw DiscussionErrors.Fail("invalid-item", $"讨论点 id 非法：{raw.Id}");
            if (!ids.Add(id)) throw DiscussionErrors.Fail("duplicate-item-id", $"讨论点 id 重复：{id}");
            var title = (raw.Title ?? "").Trim();
            if (title.Length == 0) throw DiscussionErrors.Fail("invalid-item", $"讨论点 {id} 的 title 不能为空");
            if (DiscussionCodec.CpLen(title) > DiscussionRules.MaxItemTitle) throw DiscussionErrors.Fail("invalid-item", $"讨论点 {id} 的 title 超过 {DiscussionRules.MaxItemTitle} 字符");
            if (DiscussionCodec.HasDisallowedControl(title, false)) throw DiscussionErrors.Fail("invalid-item", $"讨论点 {id} 的 title 含非法控制字符");
            var context = raw.Context ?? "";
            if (DiscussionCodec.CpLen(context) > DiscussionRules.MaxContext) throw DiscussionErrors.Fail("text-too-long", $"讨论点 {id} 的 context 超过 {DiscussionRules.MaxContext} 字符");
            if (DiscussionCodec.HasDisallowedControl(context, true)) throw DiscussionErrors.Fail("invalid-item", $"讨论点 {id} 的 context 含非法控制字符");
            var selection = string.IsNullOrEmpty(raw.Selection) ? "single" : raw.Selection!;
            if (selection != "single" && selection != "multi") throw DiscussionErrors.Fail("invalid-item", $"讨论点 {id} 的 selection 必须是 single 或 multi");
            var options = NormalizeOptions(raw.Options, nextIndex + i);
            var sourceRefs = ValidateSourceRefs(raw.SourceRefs);
            result.Add(new DiscussionItemState
            {
                Id = id,
                Order = nextIndex + i + 1,
                Title = title,
                Context = context,
                SourceRefs = sourceRefs,
                Selection = selection,
                AllowOther = raw.AllowOther != false,
                Options = options,
                Answer = null,
                Disposition = "open",
                Resolution = null,
                DispositionAtMs = null,
                DispositionBy = null,
            });
        }
        return result;
    }

    public static string GenerateItemId(int index, HashSet<string> existing)
    {
        var n = index + 1;
        while (existing.Contains($"q{n}")) n += 1;
        return $"q{n}";
    }

    public static DiscussionScopeState NormalizeScope(DiscussionScopeInput? input)
    {
        var scope = new DiscussionScopeState();
        if (input?.TaskIds is null) return scope;
        if (input.TaskIds.Count > DiscussionRules.MaxScopeTaskIds) throw DiscussionErrors.Fail("invalid-input", $"scope.taskIds 最多 {DiscussionRules.MaxScopeTaskIds} 项");
        foreach (var raw in input.TaskIds)
        {
            var value = (raw ?? "").Trim();
            if (value.Length == 0 || value.Length > 128 || value.Any(char.IsControl)) throw DiscussionErrors.Fail("invalid-input", "scope.taskIds 必须是非空非控制字符串");
            if (!scope.TaskIds.Contains(value, StringComparer.Ordinal)) scope.TaskIds.Add(value);
        }
        scope.IncludeDescendants = input.IncludeDescendants;
        return scope;
    }

    public static DiscussionAnswerState NormalizeAnswerInput(DiscussionItemState item, DiscussionAnswerInput raw)
    {
        var kind = raw.Kind ?? "";
        if (!DiscussionRules.AnswerKinds.Contains(kind, StringComparer.Ordinal))
            throw DiscussionErrors.Fail("invalid-answer", "kind 必须是 choose / exclude / shelve / explain", new Dictionary<string, string> { ["field"] = "kind", ["reason"] = "invalid" });
        var selectedRaw = raw.Selected ?? new List<string>();
        if (selectedRaw.Any(s => s is null)) throw DiscussionErrors.Fail("invalid-answer", "selected 必须是字符串数组", new Dictionary<string, string> { ["field"] = "selected", ["reason"] = "type" });
        if (item.AllowOther == false && selectedRaw.Contains("other", StringComparer.Ordinal))
            throw DiscussionErrors.Fail("invalid-answer", "该讨论点不允许选择「其他」", new Dictionary<string, string> { ["field"] = "selected", ["reason"] = "other-not-allowed" });
        var presetIds = item.Options.Select(o => o.Id).ToList();
        var hasPresetOther = presetIds.Contains("other", StringComparer.Ordinal);
        var allowOther = item.AllowOther != false;
        var optionIds = new List<string>(presetIds);
        if (allowOther && !hasPresetOther) optionIds.Add("other");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var id in selectedRaw)
        {
            if (!seen.Add(id)) throw DiscussionErrors.Fail("invalid-answer", $"选项重复：{id}", new Dictionary<string, string> { ["field"] = "selected", ["reason"] = "duplicate" });
            if (!optionIds.Contains(id, StringComparer.Ordinal))
            {
                if (id == "other" && !allowOther) throw DiscussionErrors.Fail("invalid-answer", "该讨论点不允许选择「其他」", new Dictionary<string, string> { ["field"] = "selected", ["reason"] = "other-not-allowed" });
                throw DiscussionErrors.Fail("invalid-answer", $"未知选项：{id}", new Dictionary<string, string> { ["field"] = "selected", ["reason"] = "unknown-option" });
            }
        }
        var selected = optionIds.Where(id => seen.Contains(id)).ToList();
        var otherText = (raw.OtherText ?? "").Trim();
        if (otherText.Length == 0) otherText = null;
        if (kind == "choose")
        {
            if (!allowOther && otherText is not null) throw DiscussionErrors.Fail("invalid-answer", "该讨论点不允许填写其他内容", new Dictionary<string, string> { ["field"] = "otherText", ["reason"] = "not-allowed" });
            if (otherText is not null && DiscussionCodec.CpLen(otherText) > DiscussionRules.MaxOtherText) throw DiscussionErrors.Fail("invalid-answer", "otherText 不能超过 500 字", new Dictionary<string, string> { ["field"] = "otherText", ["reason"] = "too-long" });
            if (DiscussionCodec.HasDisallowedControl(otherText, true)) throw DiscussionErrors.Fail("invalid-answer", "otherText 含非法控制字符", new Dictionary<string, string> { ["field"] = "otherText", ["reason"] = "control" });
            var hasOther = selected.Contains("other", StringComparer.Ordinal);
            var legacyOther = otherText is not null && !hasOther;
            if (item.Selection == "single")
            {
                if (legacyOther)
                {
                    if (selected.Count > 0) throw DiscussionErrors.Fail("invalid-answer", "单选时「其他」不能与预设选项同时选择", new Dictionary<string, string> { ["field"] = "selected", ["reason"] = "other-exclusive" });
                }
                else if (selected.Count != 1)
                {
                    throw DiscussionErrors.Fail("invalid-answer", "单选题必须且只能选择 1 个选项（可包括「其他」）", new Dictionary<string, string> { ["field"] = "selected", ["reason"] = "single-required" });
                }
            }
            else if (selected.Count + (legacyOther ? 1 : 0) < 1)
            {
                throw DiscussionErrors.Fail("invalid-answer", "多选题至少选择 1 个选项（可包括「其他」）", new Dictionary<string, string> { ["field"] = "selected", ["reason"] = "multi-required" });
            }
            var note = NormalizeAnswerNote(raw.Note);
            return new DiscussionAnswerState { Kind = kind, Selected = selected, OtherText = otherText, Note = note };
        }
        if (selected.Count > 0) throw DiscussionErrors.Fail("invalid-answer", "该回答类型不能同时选择选项", new Dictionary<string, string> { ["field"] = "selected", ["reason"] = "not-allowed" });
        if (otherText is not null) throw DiscussionErrors.Fail("invalid-answer", "请用 note 填写补充说明而不是 otherText", new Dictionary<string, string> { ["field"] = "otherText", ["reason"] = "not-allowed" });
        return new DiscussionAnswerState { Kind = kind, Selected = new List<string>(), OtherText = null, Note = NormalizeAnswerNote(raw.Note) };
    }

    public static string? NormalizeAnswerNote(string? note)
    {
        var text = (note ?? "").Trim();
        if (text.Length == 0) return null;
        if (DiscussionCodec.CpLen(text) > DiscussionRules.MaxNote) throw DiscussionErrors.Fail("invalid-answer", "note 不能超过 500 字", new Dictionary<string, string> { ["field"] = "note", ["reason"] = "too-long" });
        if (DiscussionCodec.HasDisallowedControl(text, true)) throw DiscussionErrors.Fail("invalid-answer", "note 含非法控制字符", new Dictionary<string, string> { ["field"] = "note", ["reason"] = "control" });
        return text;
    }

    public static bool AnswersEqual(DiscussionAnswerState? a, DiscussionAnswerState? b)
    {
        if (a is null && b is null) return true;
        if (a is null || b is null) return false;
        if (!string.Equals(a.Kind, b.Kind, StringComparison.Ordinal)) return false;
        var sa = a.Selected.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();
        var sb = b.Selected.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();
        if (!sa.SequenceEqual(sb, StringComparer.Ordinal)) return false;
        return string.Equals(a.OtherText ?? null, b.OtherText ?? null, StringComparison.Ordinal)
            && string.Equals(a.Note ?? null, b.Note ?? null, StringComparison.Ordinal);
    }

    public static string DeriveVerdict(DiscussionItemState item)
    {
        var answer = item.Answer;
        if (answer is null) return "neutral";
        if (answer.Kind == "exclude") return "excluded";
        if (answer.Kind == "shelve") return "shelved";
        if (answer.Kind == "explain") return "explained";
        var byId = item.Options.ToDictionary(o => o.Id, o => string.IsNullOrEmpty(o.Decision) ? "neutral" : o.Decision, StringComparer.Ordinal);
        var decisions = answer.Selected.Select(id => byId.TryGetValue(id, out var d) ? d : "neutral").ToList();
        if (decisions.Count == 0) return "neutral";
        if (decisions.Count == 1) return decisions[0];
        var hasAccept = decisions.Contains("accept");
        var hasReject = decisions.Contains("reject");
        if (hasAccept && hasReject) return "mixed";
        if (hasAccept) return decisions.All(d => d == "accept") ? "accept" : "mixed";
        if (hasReject) return decisions.All(d => d == "reject") ? "reject" : "mixed";
        return "neutral";
    }

    public static string DisplayStateOf(DiscussionItemState item)
    {
        if (item.Disposition == "removed") return "removed";
        if (item.Disposition == "resolved") return "resolved";
        if (item.Answer is null) return "pending";
        return item.Answer.Kind switch
        {
            "choose" => "answered",
            "exclude" => "excluded",
            "shelve" => "shelved",
            "explain" => "explained",
            _ => "pending",
        };
    }

    public static string AnswerSummaryOf(DiscussionItemState item)
    {
        var answer = item.Answer;
        if (answer is null) return "";
        if (answer.Kind == "choose")
        {
            var labels = new List<string>();
            var map = item.Options.ToDictionary(o => o.Id, o => o.Label, StringComparer.Ordinal);
            foreach (var id in answer.Selected)
            {
                if (id == "other")
                {
                    var other = answer.OtherText ?? "";
                    labels.Add(other.Length > 0 ? "其他：" + other : "其他");
                }
                else labels.Add(map.TryGetValue(id, out var label) ? label : id);
            }
            if (answer.Selected.Count == 0 && !string.IsNullOrEmpty(answer.OtherText)) labels.Add("其他：" + answer.OtherText);
            return string.Join("；", labels);
        }
        return answer.Kind switch { "exclude" => "剔除", "shelve" => "搁置", "explain" => "解释", _ => answer.Kind };
    }

    public static DiscussionCounts CountsOf(DiscussionRoundState? round)
    {
        var counts = new DiscussionCounts();
        if (round?.Items is null) return counts;
        counts.Total = round.Items.Count;
        counts.Items = counts.Total;
        foreach (var item in round.Items)
        {
            var disp = string.IsNullOrEmpty(item.Disposition) ? "open" : item.Disposition;
            var answer = item.Answer;
            if (answer is not null) counts.Answers += 1;
            if (disp == "removed") { counts.Removed += 1; continue; }
            if (disp == "resolved") counts.Resolved += 1;
            if (answer is null)
            {
                counts.Pending += 1;
                continue;
            }
            if (disp != "resolved" && disp != "removed")
            {
                switch (answer.Kind)
                {
                    case "choose": counts.Answered += 1; break;
                    case "exclude": counts.Excluded += 1; break;
                    case "shelve": counts.Shelved += 1; break;
                    case "explain": counts.Explained += 1; break;
                }
            }
            if (disp is "open" or "kept") counts.AwaitingLeader += 1;
        }
        return counts;
    }

    public static DiscussionItemState CloneItem(DiscussionItemState item) => new()
    {
        Id = item.Id,
        Order = item.Order,
        Title = item.Title,
        Context = item.Context,
        SourceRefs = new List<string>(item.SourceRefs ?? new List<string>()),
        Selection = item.Selection,
        AllowOther = item.AllowOther,
        Options = (item.Options ?? new List<DiscussionOptionState>()).Select(o => new DiscussionOptionState { Id = o.Id, Label = o.Label, Description = o.Description, Decision = o.Decision }).ToList(),
        Answer = item.Answer is null ? null : new DiscussionAnswerState { Kind = item.Answer.Kind, Selected = new List<string>(item.Answer.Selected ?? new List<string>()), OtherText = item.Answer.OtherText, Note = item.Answer.Note, AnswerRevision = item.Answer.AnswerRevision, AnsweredAtMs = item.Answer.AnsweredAtMs, UpdatedAtMs = item.Answer.UpdatedAtMs },
        Disposition = item.Disposition,
        Resolution = item.Resolution,
        DispositionAtMs = item.DispositionAtMs,
        DispositionBy = item.DispositionBy,
    };

    public static DiscussionItemView ToView(DiscussionItemState item) => new()
    {
        Id = item.Id,
        Order = item.Order,
        Title = item.Title,
        Context = item.Context,
        SourceRefs = new List<string>(item.SourceRefs ?? new List<string>()),
        Selection = item.Selection,
        AllowOther = item.AllowOther,
        Options = (item.Options ?? new List<DiscussionOptionState>()).Select(o => new DiscussionOptionState { Id = o.Id, Label = o.Label, Description = o.Description, Decision = o.Decision }).ToList(),
        Answer = item.Answer is null ? null : new DiscussionAnswerState { Kind = item.Answer.Kind, Selected = new List<string>(item.Answer.Selected ?? new List<string>()), OtherText = item.Answer.OtherText, Note = item.Answer.Note, AnswerRevision = item.Answer.AnswerRevision, AnsweredAtMs = item.Answer.AnsweredAtMs, UpdatedAtMs = item.Answer.UpdatedAtMs },
        AnswerSummary = AnswerSummaryOf(item),
        Disposition = item.Disposition,
        Resolution = item.Resolution,
        DisplayState = DisplayStateOf(item),
        DerivedVerdict = DeriveVerdict(item),
        AnswerRevision = item.Answer?.AnswerRevision ?? 0,
        DispositionBy = item.DispositionBy,
        DispositionAtMs = item.DispositionAtMs,
    };

    public static DiscussionWriteReceipt CloneReceipt(DiscussionWriteReceipt receipt) => new()
    {
        CommandId = receipt.CommandId,
        Action = receipt.Action,
        Revision = receipt.Revision,
        Round = receipt.Round,
        ItemIds = new List<string>(receipt.ItemIds ?? new List<string>()),
        Answers = new DiscussionAnswersReceipt { Received = receipt.Answers?.Received ?? 0, ItemIds = new List<string>(receipt.Answers?.ItemIds ?? new List<string>()) },
        Counts = new DiscussionCounts
        {
            Items = receipt.Counts?.Items ?? 0, Answers = receipt.Counts?.Answers ?? 0, Pending = receipt.Counts?.Pending ?? 0, Answered = receipt.Counts?.Answered ?? 0,
            Excluded = receipt.Counts?.Excluded ?? 0, Shelved = receipt.Counts?.Shelved ?? 0, Explained = receipt.Counts?.Explained ?? 0, Resolved = receipt.Counts?.Resolved ?? 0,
            Removed = receipt.Counts?.Removed ?? 0, AwaitingLeader = receipt.Counts?.AwaitingLeader ?? 0, Total = receipt.Counts?.Total ?? 0,
        },
        PendingCount = receipt.PendingCount,
        AwaitingLeaderCount = receipt.AwaitingLeaderCount,
        Republished = receipt.Republished,
        Results = (receipt.Results ?? new List<DiscussionItemResult>()).Select(r => new DiscussionItemResult { ItemId = r.ItemId, Status = r.Status, Message = r.Message }).ToList(),
        Replayed = receipt.Replayed,
        Unchanged = receipt.Unchanged,
    };

    public static string FingerprintOf(object value) => DiscussionCodec.Sha256Hex(JsonSerializer.Serialize(value));

    public static string FingerprintWrite(DiscussionWriteCommand command)
    {
        var canonical = new
        {
            kind = "write",
            action = (command.Action ?? "").Trim().ToLowerInvariant(),
            command.BaseRevision,
            command.Round,
            mode = command.Mode?.Trim().ToLowerInvariant(),
            title = command.Title?.Trim(),
            intro = command.Intro,
            expiresAtSpecified = command.ExpiresAtSpecified,
            expiresAt = command.ExpiresAt?.Trim(),
            scope = command.Scope is null ? null : new { taskIds = command.Scope.TaskIds ?? new List<string>(), command.Scope.IncludeDescendants },
            items = command.Items?.Select(i => ItemInputFingerprint(i)).ToList(),
            addItems = command.AddItems?.Select(i => ItemInputFingerprint(i)).ToList(),
            itemIds = command.ItemIds?.Select(s => (s ?? "").Trim()).ToList(),
            answers = command.Answers?.Select(a => AnswerInputFingerprint(a)).ToList(),
            resolution = command.Resolution?.Trim(),
            note = command.Note?.Trim(),
            reason = command.Reason?.Trim(),
        };
        return DiscussionCodec.Sha256Hex(JsonSerializer.Serialize(canonical));
    }

    public static string FingerprintAnswer(DiscussionAnswerCommand command)
    {
        var canonical = new
        {
            kind = "answer",
            command.BaseRevision,
            answers = command.Answers?.Select(a => AnswerInputFingerprint(a)).ToList(),
        };
        return DiscussionCodec.Sha256Hex(JsonSerializer.Serialize(canonical));
    }

    private static object ItemInputFingerprint(DiscussionItemInput? raw)
    {
        if (raw is null) return new { };
        return new
        {
            id = raw.Id?.Trim(),
            order = raw.Order,
            title = raw.Title?.Trim(),
            context = raw.Context,
            sourceRefs = raw.SourceRefs,
            selection = raw.Selection?.Trim().ToLowerInvariant(),
            allowOther = raw.AllowOther,
            options = raw.Options?.Select(o => new { id = o.Id?.Trim(), label = o.Label?.Trim(), description = o.Description, decision = o.Decision?.Trim().ToLowerInvariant() }).ToList(),
        };
    }

    private static object AnswerInputFingerprint(DiscussionAnswerInput? raw)
    {
        if (raw is null) return new { };
        return new
        {
            itemId = raw.ItemId?.Trim(),
            kind = raw.Kind?.Trim().ToLowerInvariant(),
            selected = raw.Selected,
            otherText = raw.OtherText?.Trim(),
            note = raw.Note?.Trim(),
        };
    }
}
