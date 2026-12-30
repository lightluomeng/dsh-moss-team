using System.Text;
using System.Text.RegularExpressions;
using Orleans;

namespace DshMossTeam.Platform;

[GenerateSerializer]
public sealed class LeaderBindingState
{
    [Id(0)] public string SessionId { get; set; } = "";
    [Id(1)] public string? MemberId { get; set; }
    [Id(2)] public long Epoch { get; set; }
    [Id(3)] public long BoundAtMs { get; set; }
    [Id(4)] public long? ReplacedAtMs { get; set; }
    [Id(5)] public string? Reason { get; set; }
}

[GenerateSerializer]
public sealed class LeaderModeState
{
    [Id(0)] public string Mode { get; set; } = "normal";
    [Id(1)] public string? OwnerSessionId { get; set; }
    [Id(2)] public long LeaderEpoch { get; set; }
    [Id(3)] public long Revision { get; set; }
    [Id(4)] public List<string> HeroToolBlacklist { get; set; } = new();
    [Id(5)] public long UpdatedAtMs { get; set; }
    [Id(6)] public bool HeroBlacklistFallback { get; set; }
    [Id(7)] public int HeroBlacklistRejected { get; set; }
}

public static class LeaderModes
{
    public const string Normal = "normal";
    public const string Commander = "commander";
    public const string Hero = "hero";
    public static readonly string[] All = [Normal, Commander, Hero];
    public static readonly string[] DefaultCommanderWhitelist = ["dmt_*", "tdb_recall"];
    public static readonly string[] DefaultHeroToolBlacklist = ["team_member", "send_message", "wait_agent", "list_agents"];
    public static bool IsMode(string? mode) => mode is not null && All.Contains(mode, StringComparer.Ordinal);
}

public static class LeaderPolicy
{
    public static IReadOnlyList<string> CommanderPatterns(AuthoritySnapshot snapshot)
    {
        return new List<string>(LeaderModes.DefaultCommanderWhitelist);
    }

    public static bool WhitelistAllows(IReadOnlyList<string> patterns, string toolName)
    {
        if (string.IsNullOrEmpty(toolName)) return false;
        foreach (var pattern in patterns)
        {
            if (string.IsNullOrEmpty(pattern)) continue;
            if (pattern.EndsWith("*", StringComparison.Ordinal) && pattern.Length > 1)
            {
                if (toolName.StartsWith(pattern[..^1], StringComparison.Ordinal)) return true;
            }
            else if (string.Equals(pattern, toolName, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    public static bool CommanderAllows(AuthoritySnapshot snapshot, string toolName) => WhitelistAllows(CommanderPatterns(snapshot), toolName);

    public static IReadOnlyList<string> HeroBlacklist(AuthoritySnapshot snapshot) => LeaderModes.DefaultHeroToolBlacklist;

    public static bool HeroAllows(AuthoritySnapshot snapshot, string toolName) => !HeroBlacklist(snapshot).Contains(toolName, StringComparer.Ordinal);

    public static (bool Allowed, string? DenyCode, string? MessageCode) EvaluateLeaderTool(AuthoritySnapshot snapshot, string role, string toolName)
    {
        if (!string.Equals(role, "leader", StringComparison.Ordinal) || string.IsNullOrEmpty(toolName)) return (true, null, null);
        if (!snapshot.LeaderModeValid) return (false, "leader_mode_state_invalid", "LEADER_MODE_STATE_INVALID");
        var mode = snapshot.LeaderMode ?? LeaderModes.Normal;
        if (string.Equals(mode, LeaderModes.Commander, StringComparison.Ordinal) && !CommanderAllows(snapshot, toolName))
            return (false, "commander-tool-forbidden", "COMMANDER_TOOL_FORBIDDEN");
        if (string.Equals(mode, LeaderModes.Hero, StringComparison.Ordinal) && !HeroAllows(snapshot, toolName))
            return (false, "hero-tool-forbidden", "HERO_TOOL_FORBIDDEN");
        return (true, null, null);
    }
}

[GenerateSerializer]
public sealed class CommanderState
{
    [Id(0)] public bool Enabled { get; set; }
    [Id(1)] public string? OwnerSessionId { get; set; }
    [Id(2)] public long LeaderEpoch { get; set; }
    [Id(3)] public long WhitelistRevision { get; set; }
    [Id(4)] public List<string> Whitelist { get; set; } = new();
    [Id(5)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class CoopState
{
    [Id(0)] public bool Enabled { get; set; }
    [Id(1)] public string? OwnerSessionId { get; set; }
    [Id(2)] public long LeaderEpoch { get; set; }
    [Id(3)] public long? ExpiresAtMs { get; set; }
    [Id(4)] public string Status { get; set; } = "off";
    [Id(5)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class PatrolSummaryState
{
    [Id(0)] public bool Want { get; set; }
    [Id(1)] public int Own { get; set; }
    [Id(2)] public int OwnPaused { get; set; }
    [Id(3)] public int BoardOpen { get; set; }
    [Id(4)] public bool Enabled { get; set; }
    [Id(5)] public long? NextDueAtMs { get; set; }
    [Id(6)] public long? LastPatrolAtMs { get; set; }
    [Id(7)] public string? Reason { get; set; }
    [Id(8)] public long Revision { get; set; }
    [Id(9)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class BehaviorSummaryState
{
    [Id(0)] public bool Enabled { get; set; }
    [Id(1)] public string? Mode { get; set; }
    [Id(2)] public long? LastReminderAtMs { get; set; }
    [Id(3)] public Dictionary<string, string> Settings { get; set; } = new();
    [Id(4)] public string? Reason { get; set; }
    [Id(5)] public long Revision { get; set; }
    [Id(6)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class AuditSummaryState
{
    [Id(0)] public long DecisionCount { get; set; }
    [Id(1)] public long FindingCount { get; set; }
    [Id(2)] public string? LastDecisionId { get; set; }
    [Id(3)] public string? LastFindingId { get; set; }
    [Id(4)] public long LastAuditAtMs { get; set; }
    [Id(5)] public long Revision { get; set; }
    [Id(6)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class MemberIndexEntryState
{
    [Id(0)] public string MemberId { get; set; } = "";
    [Id(1)] public string Name { get; set; } = "";
    [Id(2)] public string NormalizedName { get; set; } = "";
    [Id(3)] public string Role { get; set; } = "member";
    [Id(4)] public string Status { get; set; } = "active";
    [Id(5)] public List<string> ActiveSessionIds { get; set; } = new();
    [Id(6)] public long Rev { get; set; }
    [Id(7)] public long UpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class MemberSessionBindingState
{
    [Id(0)] public string SessionId { get; set; } = "";
    [Id(1)] public string? Descriptor { get; set; }
    [Id(2)] public string State { get; set; } = "active";
    [Id(3)] public long BoundAtMs { get; set; }
    [Id(4)] public long? UnboundAtMs { get; set; }
    [Id(5)] public long? LeaderEpoch { get; set; }
}

public sealed class TeamCommandException : Exception
{
    public string Code { get; }

    public TeamCommandException(string code, string message, Exception? inner = null) : base(message, inner)
    {
        Code = code;
    }
}

public static class TeamCommandErrors
{
    public const string Prefix = "team_command:";

    public static InvalidOperationException Fail(string code, string message) => new(Prefix + code + ": " + message);

    public static string? ExtractCode(string? message)
    {
        if (string.IsNullOrEmpty(message) || !message.StartsWith(Prefix, StringComparison.Ordinal)) return null;
        var rest = message.Substring(Prefix.Length);
        var separator = rest.IndexOf(':');
        return separator <= 0 ? null : rest.Substring(0, separator);
    }

    public static TeamCommandException? Find(Exception? exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is TeamCommandException command) return command;
            var code = ExtractCode(current.Message);
            if (code is not null) return new TeamCommandException(code, current.Message, current);
        }
        return null;
    }

    public static string? CodeOf(Exception? exception) => Find(exception)?.Code;

    public static bool IsBusiness(Exception exception)
    {
        if (Find(exception) is not null) return true;
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is ArgumentException or InvalidOperationException or TeamCommandException || ExtractCode(current.Message) is not null) return true;
        }
        return false;
    }
}

public static class TeamAuthority
{
    public const int CurrentStateVersion = 2;
    public static readonly string[] NonLeaderMemberRoles = ["member", "reviewer", "analyst"];
    public static readonly string[] AllRoles = ["leader", "member", "reviewer", "analyst", "system"];
    private static readonly Regex Whitespace = new(@"\s+", RegexOptions.Compiled);

    public static void Normalize(TeamState state, string teamId, TeamRegistryProvider? registry, long nowMs)
    {
        state.TeamId = teamId;
        state.Facets ??= new Dictionary<string, string>();
        state.Features ??= new Dictionary<string, string>();
        state.ConfigValues ??= new Dictionary<string, string>();
        state.MemberIndex ??= new Dictionary<string, MemberIndexEntryState>(StringComparer.Ordinal);
        state.SessionIndex ??= new Dictionary<string, string>(StringComparer.Ordinal);
        state.RolePermissions ??= new Dictionary<string, List<string>>(StringComparer.Ordinal);
        state.LeaderHistory ??= new List<LeaderBindingState>();
        state.Commander ??= new CommanderState();
        state.LeaderMode ??= new LeaderModeState();
        state.Coop ??= new CoopState();
        state.Patrol ??= new PatrolSummaryState();
        state.Behavior ??= new BehaviorSummaryState();
        state.Audit ??= new AuditSummaryState();
        TeamOutbox.Normalize(state);
        foreach (var role in AllRoles)
        {
            if (!state.RolePermissions.ContainsKey(role)) state.RolePermissions[role] = new List<string>();
        }
        if (state.StateVersion < CurrentStateVersion)
        {
            if (state.Commander.UpdatedAtMs == 0 && state.CommanderEnabled)
            {
                state.Commander.Enabled = true;
                state.Commander.OwnerSessionId = state.LeaderSessionId;
                state.Commander.LeaderEpoch = state.LeaderEpoch;
                state.Commander.WhitelistRevision = state.WhitelistRevision;
                state.Commander.UpdatedAtMs = nowMs;
            }
            if (state.Coop.UpdatedAtMs == 0 && state.CooperativeEnabled)
            {
                state.Coop.Enabled = true;
                state.Coop.OwnerSessionId = state.LeaderSessionId;
                state.Coop.LeaderEpoch = state.LeaderEpoch;
                state.Coop.Status = "on";
                state.Coop.UpdatedAtMs = nowMs;
            }
            state.StateVersion = CurrentStateVersion;
        }
        if (state.LeaderMode.UpdatedAtMs == 0)
        {
            var legacyCommander = state.Commander.Enabled || state.CommanderEnabled;
            state.LeaderMode.Mode = legacyCommander ? LeaderModes.Commander : LeaderModes.Normal;
            state.LeaderMode.OwnerSessionId = state.LeaderSessionId;
            state.LeaderMode.LeaderEpoch = state.LeaderEpoch;
        }
        if (string.IsNullOrWhiteSpace(state.WorkspaceRoot) && registry is not null)
        {
            try
            {
                if (registry.Loaded && registry.Current.TryGet(teamId, out var registration)) state.WorkspaceRoot = registration.WorkspaceRoot;
            }
            catch { }
        }
        if (!string.IsNullOrWhiteSpace(state.LeaderSessionId) && state.LeaderHistory.Count == 0)
        {
            state.LeaderHistory.Add(new LeaderBindingState { SessionId = state.LeaderSessionId!, MemberId = state.LeaderMemberId, Epoch = state.LeaderEpoch, BoundAtMs = state.LeaderBoundAtMs > 0 ? state.LeaderBoundAtMs : state.UpdatedAtMs, Reason = "recovered" });
        }
        state.CommanderEnabled = state.Commander.Enabled;
        state.CooperativeEnabled = EffectiveCoop(state.Coop, nowMs);
        if (state.Coop.Enabled) state.Coop.Status = state.CooperativeEnabled ? "on" : "expired";
    }

    public static bool EffectiveCoop(CoopState? coop, long nowMs) => coop is not null && coop.Enabled && (coop.ExpiresAtMs is null || coop.ExpiresAtMs > nowMs);

    public static AuthoritySnapshot SnapshotOf(TeamState state, long? nowMs = null)
    {
        var now = nowMs ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var commander = state.Commander ?? new CommanderState();
        var coop = state.Coop ?? new CoopState();
        var legacyCoop = coop.UpdatedAtMs == 0 && !coop.Enabled && state.CooperativeEnabled;
        var coopEffective = legacyCoop || EffectiveCoop(coop, now);
        var coopStatus = legacyCoop ? "on" : !coop.Enabled ? "off" : coopEffective ? "on" : "expired";
        var leaderModeState = state.LeaderMode ?? new LeaderModeState();
        var legacyCommanderEnabled = commander.UpdatedAtMs > 0 || commander.Enabled ? commander.Enabled : state.CommanderEnabled;
        var leaderModeRaw = leaderModeState.UpdatedAtMs > 0 ? (leaderModeState.Mode ?? "") : (legacyCommanderEnabled ? LeaderModes.Commander : LeaderModes.Normal);
        var leaderModeValid = LeaderModes.IsMode(leaderModeRaw);
        var heroBlacklist = LeaderModes.DefaultHeroToolBlacklist.ToList();
        return new AuthoritySnapshot
        {
            TeamId = state.TeamId,
            Incarnation = state.Incarnation,
            Initialized = state.Initialized,
            LeaderSessionId = state.LeaderSessionId,
            LeaderMemberId = state.LeaderMemberId,
            LeaderEpoch = state.LeaderEpoch,
            AuthoritySeq = state.AuthoritySeq,
            ConfigRevision = state.ConfigRevision,
            ToolPolicyRevision = state.ToolPolicyRevision,
            PolicyRevision = state.PolicyRevision,
            RuleSetRevision = state.RuleSetRevision,
            WhitelistRevision = state.WhitelistRevision,
            ModelPolicyRevision = state.ModelPolicyRevision,
            ModelPolicyId = state.ModelPolicyId,
            CommanderEnabled = commander.UpdatedAtMs > 0 || commander.Enabled ? commander.Enabled : state.CommanderEnabled,
            CommanderOwnerSessionId = commander.OwnerSessionId,
            CommanderLeaderEpoch = commander.LeaderEpoch,
            CommanderWhitelistRevision = commander.WhitelistRevision,
            CommanderWhitelist = new List<string>(LeaderModes.DefaultCommanderWhitelist),
            LeaderMode = leaderModeValid ? leaderModeRaw : "invalid",
            LeaderModeValid = leaderModeValid,
            LeaderModeOwnerSessionId = leaderModeState.OwnerSessionId,
            LeaderModeRevision = leaderModeState.Revision,
            HeroToolBlacklist = new List<string>(heroBlacklist),
            CooperativeEnabled = coopEffective,
            CoopStatus = coopStatus,
            CoopOwnerSessionId = coop.OwnerSessionId,
            CoopLeaderEpoch = coop.LeaderEpoch,
            CoopExpiresAtMs = coop.ExpiresAtMs,
            RosterRevision = state.RosterRevision,
            Facets = new Dictionary<string, string>(state.Facets ?? new Dictionary<string, string>()),
            Features = new Dictionary<string, string>(state.Features ?? new Dictionary<string, string>()),
            GeneratedAtMs = now,
            Status = state.Status,
        };
    }

    public static bool Equivalent(AuthoritySnapshot a, AuthoritySnapshot b)
    {
        if (!string.Equals(a.TeamId, b.TeamId, StringComparison.Ordinal)) return false;
        if (!string.Equals(a.Incarnation, b.Incarnation, StringComparison.Ordinal)) return false;
        if (a.Initialized != b.Initialized) return false;
        if (!string.Equals(a.LeaderSessionId, b.LeaderSessionId, StringComparison.Ordinal)) return false;
        if (!string.Equals(a.LeaderMemberId, b.LeaderMemberId, StringComparison.Ordinal)) return false;
        if (a.LeaderEpoch != b.LeaderEpoch || a.AuthoritySeq != b.AuthoritySeq || a.ConfigRevision != b.ConfigRevision) return false;
        if (a.ToolPolicyRevision != b.ToolPolicyRevision || a.PolicyRevision != b.PolicyRevision || a.RuleSetRevision != b.RuleSetRevision || a.WhitelistRevision != b.WhitelistRevision || a.ModelPolicyRevision != b.ModelPolicyRevision) return false;
        if (!string.Equals(a.ModelPolicyId, b.ModelPolicyId, StringComparison.Ordinal)) return false;
        if (a.CommanderEnabled != b.CommanderEnabled || !string.Equals(a.CommanderOwnerSessionId, b.CommanderOwnerSessionId, StringComparison.Ordinal) || a.CommanderLeaderEpoch != b.CommanderLeaderEpoch || a.CommanderWhitelistRevision != b.CommanderWhitelistRevision) return false;
        if (!(a.CommanderWhitelist ?? new List<string>()).SequenceEqual(b.CommanderWhitelist ?? new List<string>(), StringComparer.Ordinal)) return false;
        if (!string.Equals(a.LeaderMode, b.LeaderMode, StringComparison.Ordinal) || a.LeaderModeValid != b.LeaderModeValid || a.LeaderModeRevision != b.LeaderModeRevision || !string.Equals(a.LeaderModeOwnerSessionId, b.LeaderModeOwnerSessionId, StringComparison.Ordinal) || !(a.HeroToolBlacklist ?? new List<string>()).SequenceEqual(b.HeroToolBlacklist ?? new List<string>(), StringComparer.Ordinal)) return false;
        if (a.CooperativeEnabled != b.CooperativeEnabled || !string.Equals(a.CoopStatus, b.CoopStatus, StringComparison.Ordinal) || !string.Equals(a.CoopOwnerSessionId, b.CoopOwnerSessionId, StringComparison.Ordinal) || a.CoopLeaderEpoch != b.CoopLeaderEpoch || a.CoopExpiresAtMs != b.CoopExpiresAtMs) return false;
        if (a.RosterRevision != b.RosterRevision || !string.Equals(a.Status, b.Status, StringComparison.Ordinal)) return false;
        return DictionaryEqual(a.Facets, b.Facets) && DictionaryEqual(a.Features, b.Features);
    }

    private static bool DictionaryEqual(Dictionary<string, string>? a, Dictionary<string, string>? b)
    {
        var left = a ?? new Dictionary<string, string>();
        var right = b ?? new Dictionary<string, string>();
        return left.Count == right.Count && left.All(kv => right.TryGetValue(kv.Key, out var value) && string.Equals(kv.Value, value, StringComparison.Ordinal));
    }

    public static string NormalizeMemberName(string name)
    {
        var trimmed = (name ?? "").Trim().Normalize(NormalizationForm.FormC);
        var collapsed = Whitespace.Replace(trimmed, " ").Trim();
        if (collapsed.Length == 0 || collapsed.Length > 120 || collapsed.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_member_name", "member name is empty, too long, or contains control characters");
        return collapsed.ToLowerInvariant();
    }

    public static string DisplayMemberName(string name)
    {
        var trimmed = (name ?? "").Trim().Normalize(NormalizationForm.FormC);
        var collapsed = Whitespace.Replace(trimmed, " ").Trim();
        if (collapsed.Length == 0 || collapsed.Length > 120 || collapsed.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_member_name", "member name is empty, too long, or contains control characters");
        return collapsed;
    }

    public static string ValidateMemberId(string? memberId)
    {
        var value = memberId ?? "";
        if (value.Length == 0 || value.Length > 64 || value != value.Trim()) throw TeamCommandErrors.Fail("invalid_member_id", "memberId must be 1-64 ASCII characters without surrounding whitespace");
        if (!char.IsLetterOrDigit(value[0]) || value[0] > 127) throw TeamCommandErrors.Fail("invalid_member_id", "memberId must start with an ASCII letter or digit");
        if (value.Any(c => !(char.IsLetterOrDigit(c) || c is '.' or '_' or '-') || c > 127)) throw TeamCommandErrors.Fail("invalid_member_id", "memberId may contain only ASCII letters, digits, dot, underscore and hyphen");
        if (value.All(c => c == '.')) throw TeamCommandErrors.Fail("invalid_member_id", "memberId is invalid");
        return value;
    }

    public static string ValidateMemberRole(string? role)
    {
        var value = (role ?? "").Trim();
        if (!NonLeaderMemberRoles.Contains(value, StringComparer.Ordinal)) throw TeamCommandErrors.Fail("invalid_member_role", $"member role must be one of: {string.Join(", ", NonLeaderMemberRoles)}");
        return value;
    }

    public static string ValidateSessionId(string? sessionId)
    {
        var value = (sessionId ?? "").Trim();
        if (value.Length == 0 || value.Length > 128 || value.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_session_id", "sessionId must be 1-128 non-control characters");
        return value;
    }

    public static List<string> ValidateWhitelist(IEnumerable<string>? values)
    {
        var result = new List<string>();
        foreach (var raw in values ?? Array.Empty<string>())
        {
            var value = (raw ?? "").Trim();
            if (value.Length == 0 || value.Length > 128 || value.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_whitelist", "commander whitelist entries must be 1-128 non-control characters");
            if (!result.Contains(value, StringComparer.Ordinal)) result.Add(value);
            if (result.Count > 128) throw TeamCommandErrors.Fail("invalid_whitelist", "commander whitelist is limited to 128 entries");
        }
        return result;
    }

    public static List<string> ValidatePermissions(IEnumerable<string>? values)
    {
        var result = new List<string>();
        foreach (var raw in values ?? Array.Empty<string>())
        {
            var value = (raw ?? "").Trim();
            if (value.Length == 0 || value.Length > 128 || value.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_permissions", "permission entries must be 1-128 non-control characters");
            if (!result.Contains(value, StringComparer.Ordinal)) result.Add(value);
            if (result.Count > 64) throw TeamCommandErrors.Fail("invalid_permissions", "role permissions are limited to 64 entries");
        }
        return result;
    }

    public static Dictionary<string, string> ValidateSettings(Dictionary<string, string>? values, int maxEntries = 32)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var pair in values ?? new Dictionary<string, string>())
        {
            var key = (pair.Key ?? "").Trim();
            if (key.Length == 0 || key.Length > 64 || key.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_settings", "setting key must be 1-64 non-control characters");
            var value = pair.Value ?? "";
            if (value.Length > 512 || value.Any(char.IsControl)) throw TeamCommandErrors.Fail("invalid_settings", "setting value exceeds 512 characters or contains control characters");
            if (result.Count >= maxEntries) throw TeamCommandErrors.Fail("invalid_settings", $"settings are limited to {maxEntries} entries");
            result[key] = value;
        }
        return result;
    }

    public static string? ValidateOptionalText(string? value, int maxLength, string code, string field)
    {
        if (value is null) return null;
        var trimmed = value.Trim();
        if (trimmed.Length > maxLength || trimmed.Any(char.IsControl)) throw TeamCommandErrors.Fail(code, $"{field} exceeds {maxLength} characters or contains control characters");
        return trimmed;
    }
}
