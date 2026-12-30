using System.Text.RegularExpressions;
using Orleans;
using Orleans.Runtime;

namespace DshMossTeam.Platform;

[GenerateSerializer]
public sealed class OutboxDirectoryState
{
    [Id(0)] public List<OutboxDirectoryEntry> Entries { get; set; } = new();
}

public sealed class OutboxDirectoryGrain : Grain, IOutboxDirectory
{
    private static readonly Regex StreamPattern = new(@"^[A-Za-z0-9_.:\{\}-]{1,160}$", RegexOptions.Compiled);
    private readonly IPersistentState<OutboxDirectoryState> _state;

    public OutboxDirectoryGrain([PersistentState("outboxDirectory")] IPersistentState<OutboxDirectoryState> state)
    {
        _state = state;
    }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());

    private static OutboxContractException Invalid(string message) => new(OutboxErrorCodes.DirectoryInvalidRequest, message);

    private static bool IsValidMemberId(string memberId)
    {
        if (memberId.Length == 0 || memberId.Length > 64 || memberId[0] > 127 || !char.IsLetterOrDigit(memberId[0])) return false;
        if (memberId.Any(c => c > 127 || !(char.IsLetterOrDigit(c) || c is '.' or '_' or '-'))) return false;
        return !memberId.All(c => c == '.');
    }

    private static bool IsValidAttachmentId(string attachmentId)
    {
        if (attachmentId.Length == 0 || attachmentId.Length > 64) return false;
        if (!((attachmentId[0] >= 'a' && attachmentId[0] <= 'z') || char.IsAsciiDigit(attachmentId[0]))) return false;
        return attachmentId.All(c => (c >= 'a' && c <= 'z') || char.IsAsciiDigit(c) || c == '_' || c == '-');
    }

    private void ValidateRegistration(string sourceGrainKey, string streamId)
    {
        if (string.IsNullOrWhiteSpace(sourceGrainKey) || sourceGrainKey.Length > 160 || sourceGrainKey.Any(char.IsControl)) throw Invalid("invalid sourceGrainKey");
        var teamKey = TeamKeys.TeamKey(TeamId);
        if (string.Equals(sourceGrainKey, teamKey, StringComparison.Ordinal))
        {
            if (!string.Equals(streamId, "team", StringComparison.Ordinal)) throw Invalid("team source requires stream 'team'");
            return;
        }
        var prefix = teamKey + "/";
        if (!sourceGrainKey.StartsWith(prefix, StringComparison.Ordinal)) throw Invalid("sourceGrainKey does not belong to this team directory");
        if (string.IsNullOrWhiteSpace(streamId) || streamId.Length > 160 || !StreamPattern.IsMatch(streamId)) throw Invalid("invalid streamId");
        var relative = sourceGrainKey.Substring(prefix.Length);
        if (relative == "board")
        {
            if (!string.Equals(streamId, "board", StringComparison.Ordinal)) throw Invalid("board source requires stream 'board'");
            return;
        }
        if (relative == "discussion")
        {
            if (!string.Equals(streamId, $"discussion:{TeamId}", StringComparison.Ordinal)) throw Invalid("discussion source requires stream 'discussion:{teamId}'");
            return;
        }
        if (relative == "schedule")
        {
            if (!string.Equals(streamId, $"schedule:{TeamId}", StringComparison.Ordinal)) throw Invalid("schedule source requires stream 'schedule:{teamId}'");
            return;
        }
        if (relative.StartsWith("attachment/", StringComparison.Ordinal))
        {
            var attachmentId = relative.Substring("attachment/".Length);
            if (!IsValidAttachmentId(attachmentId)) throw Invalid("invalid attachment source key");
            if (!string.Equals(streamId, $"attachment:{attachmentId}", StringComparison.Ordinal)) throw Invalid("attachment source requires stream 'attachment:{attachmentId}'");
            return;
        }
        if (relative.StartsWith("task/", StringComparison.Ordinal))
        {
            var rest = relative.Substring("task/".Length);
            if (rest.EndsWith("/comments", StringComparison.Ordinal))
            {
                var commentTaskId = rest.Substring(0, rest.Length - "/comments".Length);
                if (commentTaskId.Length == 0) throw Invalid("task comment source requires a taskId");
                if (!string.Equals(streamId, $"task:{commentTaskId}", StringComparison.Ordinal)) throw Invalid("task comment source stream does not match taskId");
                return;
            }
            if (rest.Length == 0) throw Invalid("task source requires a taskId");
            if (!string.Equals(streamId, $"task:{rest}", StringComparison.Ordinal)) throw Invalid("task source requires stream 'task:{taskId}'");
            return;
        }
        if (relative.StartsWith("member/", StringComparison.Ordinal))
        {
            var memberId = relative.Substring("member/".Length);
            if (!IsValidMemberId(memberId)) throw Invalid("invalid member source key");
            if (!string.Equals(streamId, $"member:{memberId}", StringComparison.Ordinal)) throw Invalid("member source requires stream 'member:{memberId}'");
            return;
        }
        throw Invalid("unknown outbox source");
    }

    public async Task EnsureRegisteredAsync(string sourceGrainKey, string streamId)
    {
        var hook = OutboxDirectoryTestHooks.BeforeEnsure;
        if (hook is not null) await hook(sourceGrainKey, streamId).ConfigureAwait(true);
        ValidateRegistration(sourceGrainKey, streamId);
        _state.State.Entries ??= new List<OutboxDirectoryEntry>();
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var entry = _state.State.Entries.FirstOrDefault(e => string.Equals(e.SourceGrainKey, sourceGrainKey, StringComparison.Ordinal) && string.Equals(e.StreamId, streamId, StringComparison.Ordinal));
        if (entry is null)
        {
            _state.State.Entries.Add(new OutboxDirectoryEntry
            {
                SourceGrainKey = sourceGrainKey, StreamId = streamId, TeamId = TeamId, RegisteredAtMs = now, UpdatedAtMs = now, Hint = "pending",
            });
        }
        else
        {
            entry.TeamId = TeamId;
            entry.UpdatedAtMs = now;
            entry.Hint = "pending";
        }
        await _state.WriteStateAsync().ConfigureAwait(true);
    }

    public async Task UnregisterBestEffortAsync(string sourceGrainKey, string streamId)
    {
        ValidateRegistration(sourceGrainKey, streamId);
        _state.State.Entries ??= new List<OutboxDirectoryEntry>();
        var removed = _state.State.Entries.RemoveAll(e => string.Equals(e.SourceGrainKey, sourceGrainKey, StringComparison.Ordinal) && string.Equals(e.StreamId, streamId, StringComparison.Ordinal));
        if (removed > 0) await _state.WriteStateAsync().ConfigureAwait(true);
    }

    public Task<List<OutboxDirectoryEntry>> ScanAsync(int maxEntries)
    {
        if (maxEntries < 1 || maxEntries > 256) throw Invalid("maxEntries must be 1..256");
        var entries = (_state.State.Entries ?? new List<OutboxDirectoryEntry>())
            .OrderBy(e => e.RegisteredAtMs)
            .ThenBy(e => e.SourceGrainKey, StringComparer.Ordinal)
            .ThenBy(e => e.StreamId, StringComparer.Ordinal)
            .Take(maxEntries)
            .Select(e => new OutboxDirectoryEntry
            {
                SourceGrainKey = e.SourceGrainKey, StreamId = e.StreamId, TeamId = e.TeamId, RegisteredAtMs = e.RegisteredAtMs, UpdatedAtMs = e.UpdatedAtMs, Hint = e.Hint,
                LastSeenLocalSeq = e.LastSeenLocalSeq, LeaseId = e.LeaseId, LeaseUntilMs = e.LeaseUntilMs,
            })
            .ToList();
        return Task.FromResult(entries);
    }
}
