using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Orleans;
using Orleans.Runtime;

namespace DshMossTeam.Platform;

public static class ModelPolicyErrors
{
    public const string Prefix = "model_policy:";

    public static InvalidOperationException Fail(string code, string message) => new(Prefix + code + ": " + message);

    public static (string Code, string Message)? Find(Exception? exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            var message = current.Message;
            if (string.IsNullOrEmpty(message) || !message.StartsWith(Prefix, StringComparison.Ordinal)) continue;
            var rest = message.Substring(Prefix.Length);
            var separator = rest.IndexOf(':');
            if (separator <= 0) continue;
            return (rest.Substring(0, separator), rest.Substring(separator + 1).Trim());
        }
        return null;
    }
}

public static class ModelPolicyKeys
{
    public static string GrainKey(string teamId) => TeamKeys.TeamKey(teamId) + "/model-policy";
}

[GenerateSerializer]
public sealed class ModelSelectionState
{
    [Id(0)] public string Provider { get; set; } = "";
    [Id(1)] public string Model { get; set; } = "";
    [Id(2)] public string? ReasoningEffort { get; set; }
}

[GenerateSerializer]
public sealed class ModelPolicyDocument
{
    [Id(0)] public int SchemaVersion { get; set; } = 1;
    [Id(1)] public string Mode { get; set; } = "role";
    [Id(2)] public ModelSelectionState? Leader { get; set; }
    [Id(3)] public ModelSelectionState? Member { get; set; }
    [Id(4)] public Dictionary<string, ModelSelectionState> Members { get; set; } = new(StringComparer.Ordinal);
}

[GenerateSerializer]
public sealed class ModelCatalogModelState
{
    [Id(0)] public string Id { get; set; } = "";
    [Id(1)] public string Name { get; set; } = "";
    [Id(2)] public string? Description { get; set; }
    [Id(3)] public string? DefaultEffort { get; set; }
    [Id(4)] public List<string> Efforts { get; set; } = new();
}

[GenerateSerializer]
public sealed class ModelCatalogGroupState
{
    [Id(0)] public string Id { get; set; } = "";
    [Id(1)] public string Name { get; set; } = "";
    [Id(2)] public List<ModelCatalogModelState> Models { get; set; } = new();
}

[GenerateSerializer]
public sealed class ModelCatalogState
{
    [Id(0)] public int SchemaVersion { get; set; } = 1;
    [Id(1)] public string Source { get; set; } = "dsh-model-catalog";
    [Id(2)] public long CapturedAtMs { get; set; }
    [Id(3)] public string Digest { get; set; } = "";
    [Id(4)] public ModelSelectionState? Default { get; set; }
    [Id(5)] public List<ModelCatalogGroupState> Groups { get; set; } = new();
}

[GenerateSerializer]
public sealed class ModelPolicyState
{
    [Id(0)] public int SchemaVersion { get; set; } = 1;
    [Id(1)] public string TeamId { get; set; } = "";
    [Id(2)] public long Revision { get; set; }
    [Id(3)] public bool HasPolicy { get; set; }
    [Id(4)] public string Mode { get; set; } = "role";
    [Id(5)] public ModelSelectionState? Leader { get; set; }
    [Id(6)] public ModelSelectionState? Member { get; set; }
    [Id(7)] public Dictionary<string, ModelSelectionState> Members { get; set; } = new(StringComparer.Ordinal);
    [Id(8)] public long UpdatedAtMs { get; set; }
    [Id(9)] public long UpdatedByLeaderEpoch { get; set; }
    [Id(10)] public ModelCatalogState? Catalog { get; set; }
    [Id(11)] public long CatalogRevision { get; set; }
    [Id(12)] public long CatalogUpdatedAtMs { get; set; }
}

[GenerateSerializer]
public sealed class ModelPolicyMutation
{
    [Id(0)] public bool Changed { get; set; }
    [Id(1)] public ModelPolicyState State { get; set; } = new();
}

public static class ModelPolicyCodec
{
    public const int CurrentSchemaVersion = 1;
    public const int MaxProviders = 128;
    public const int MaxModelsPerProvider = 512;
    public const int MaxTotalModels = 4096;
    public const int MaxSelections = 512;
    public const int MaxFieldLength = 256;
    public const int MaxDescriptionLength = 1024;

    private static readonly HashSet<string> SelectionKeys = new(["provider", "model", "reasoningEffort"], StringComparer.Ordinal);

    private static InvalidOperationException Invalid(string code, string message) => ModelPolicyErrors.Fail(code, message);

    private static string RequiredText(JsonElement value, string label, int maxLength = MaxFieldLength)
    {
        if (value.ValueKind != JsonValueKind.String) throw Invalid("invalid_policy", label + " must be a non-empty string");
        var text = value.GetString()?.Trim() ?? "";
        if (text.Length == 0) throw Invalid("invalid_policy", label + " must be a non-empty string");
        if (text.Length > maxLength) throw Invalid("invalid_policy", label + " exceeds length limit");
        if (text.Any(char.IsControl)) throw Invalid("invalid_policy", label + " contains control characters");
        return text;
    }

    private static string CatalogText(JsonElement value, string label, int maxLength, bool allowLayoutControls = false)
    {
        if (value.ValueKind != JsonValueKind.String) throw Invalid("invalid_catalog", label + " must be a string");
        var text = value.GetString()?.Trim() ?? "";
        if (text.Length == 0) throw Invalid("invalid_catalog", label + " must be a non-empty string");
        if (text.Length > maxLength) throw Invalid("invalid_catalog", label + " exceeds length limit");
        if (text.Any(c => char.IsControl(c) && !(allowLayoutControls && (c == '\n' || c == '\t')))) throw Invalid("invalid_catalog", label + " contains control characters");
        return text;
    }

    public static ModelSelectionState ParseSelection(JsonElement value, string label)
    {
        if (value.ValueKind != JsonValueKind.Object) throw Invalid("invalid_policy", label + " must be a model selection object");
        foreach (var property in value.EnumerateObject())
            if (!SelectionKeys.Contains(property.Name)) throw Invalid("unknown_field", label + " contains unsupported field");
        if (!value.TryGetProperty("provider", out var providerEl)) throw Invalid("invalid_policy", label + ".provider required");
        if (!value.TryGetProperty("model", out var modelEl)) throw Invalid("invalid_policy", label + ".model required");
        var selection = new ModelSelectionState { Provider = RequiredText(providerEl, label + ".provider"), Model = RequiredText(modelEl, label + ".model") };
        if (value.TryGetProperty("reasoningEffort", out var effortEl)) selection.ReasoningEffort = RequiredText(effortEl, label + ".reasoningEffort");
        return selection;
    }

    public static ModelPolicyDocument? ParsePolicy(JsonElement value)
    {
        if (value.ValueKind == JsonValueKind.Null) return null;
        if (value.ValueKind != JsonValueKind.Object) throw Invalid("invalid_policy", "policy must be null or an object");
        var allowed = new HashSet<string>(["schemaVersion", "mode", "leader", "member", "roles", "members", "memberOverrides"], StringComparer.Ordinal);
        foreach (var property in value.EnumerateObject())
            if (!allowed.Contains(property.Name)) throw Invalid("unknown_field", "policy contains unsupported field");
        if (value.TryGetProperty("schemaVersion", out var versionEl) && (versionEl.ValueKind != JsonValueKind.Number || !versionEl.TryGetInt32(out var version) || version != CurrentSchemaVersion))
            throw Invalid("invalid_policy", "policy.schemaVersion must be 1");
        var mode = value.TryGetProperty("mode", out var modeEl) && modeEl.ValueKind == JsonValueKind.String ? modeEl.GetString()?.Trim() : null;
        if (mode is not ("role" or "member")) throw Invalid("invalid_policy", "policy.mode must be role or member");
        ModelSelectionState? leader = null;
        ModelSelectionState? member = null;
        var hasTopLeader = value.TryGetProperty("leader", out var topLeaderEl);
        var hasTopMember = value.TryGetProperty("member", out var topMemberEl);
        if (hasTopLeader) leader = ParseSelection(topLeaderEl, "policy.leader");
        if (hasTopMember) member = ParseSelection(topMemberEl, "policy.member");
        if (value.TryGetProperty("roles", out var rolesEl))
        {
            if (rolesEl.ValueKind != JsonValueKind.Object) throw Invalid("invalid_policy", "policy.roles must be an object");
            foreach (var property in rolesEl.EnumerateObject())
                if (property.Name is not ("leader" or "member")) throw Invalid("unknown_field", "policy.roles contains unsupported field");
            if (rolesEl.TryGetProperty("leader", out var roleLeaderEl))
            {
                if (roleLeaderEl.ValueKind != JsonValueKind.Null)
                {
                    var parsed = ParseSelection(roleLeaderEl, "policy.roles.leader");
                    if (leader is not null && !SelectionEquals(leader, parsed)) throw Invalid("invalid_policy", "policy.leader conflicts with policy.roles.leader");
                    leader = parsed;
                }
            }
            if (rolesEl.TryGetProperty("member", out var roleMemberEl))
            {
                if (roleMemberEl.ValueKind != JsonValueKind.Null)
                {
                    var parsed = ParseSelection(roleMemberEl, "policy.roles.member");
                    if (member is not null && !SelectionEquals(member, parsed)) throw Invalid("invalid_policy", "policy.member conflicts with policy.roles.member");
                    member = parsed;
                }
            }
        }
        if (value.TryGetProperty("members", out var membersEl) && value.TryGetProperty("memberOverrides", out _)) throw Invalid("invalid_policy", "use only one of members or memberOverrides");
        if (!value.TryGetProperty("members", out membersEl) && !value.TryGetProperty("memberOverrides", out membersEl)) membersEl = default;
        var members = new Dictionary<string, ModelSelectionState>(StringComparer.Ordinal);
        if (membersEl.ValueKind != JsonValueKind.Undefined)
        {
            if (membersEl.ValueKind != JsonValueKind.Object) throw Invalid("invalid_policy", "policy.members must be an object");
            foreach (var property in membersEl.EnumerateObject())
            {
                var id = property.Name.Trim();
                if (id.Length is 0 or > MaxFieldLength || id.Any(char.IsControl)) throw Invalid("invalid_policy", "policy.members contains invalid member id");
                if (members.ContainsKey(id)) throw Invalid("invalid_policy", "policy.members contains duplicate member id");
                if (members.Count >= MaxSelections) throw Invalid("invalid_policy", "policy.members exceeds limit");
                members[id] = ParseSelection(property.Value, "policy.members." + id);
            }
        }
        if (mode == "role")
        {
            if (leader is null || member is null) throw Invalid("invalid_policy", "policy mode role requires both leader and member");
        }
        else if (members.Count == 0) throw Invalid("invalid_policy", "policy mode member requires at least one member override");
        if (members.Count >= MaxSelections) throw Invalid("invalid_policy", "policy.members exceeds limit");
        return new ModelPolicyDocument { SchemaVersion = CurrentSchemaVersion, Mode = mode, Leader = leader, Member = member, Members = members };
    }

    public static ModelCatalogState ParseCatalog(JsonElement value, string defaultSource, long nowMs)
    {
        if (value.ValueKind == JsonValueKind.Object && value.TryGetProperty("value", out var wrappedValue) && wrappedValue.ValueKind == JsonValueKind.Object && wrappedValue.TryGetProperty("groups", out _)) value = wrappedValue;
        if (value.ValueKind == JsonValueKind.Object && value.TryGetProperty("catalog", out var wrappedCatalog) && wrappedCatalog.ValueKind == JsonValueKind.Object) value = wrappedCatalog;
        if (value.ValueKind != JsonValueKind.Object) throw Invalid("invalid_catalog", "catalog must be an object");
        if (value.TryGetProperty("schemaVersion", out var schemaEl) && (schemaEl.ValueKind != JsonValueKind.Number || !schemaEl.TryGetInt32(out var schema) || schema != CurrentSchemaVersion))
            throw Invalid("invalid_catalog", "catalog.schemaVersion must be 1");
        var source = defaultSource;
        if (value.TryGetProperty("source", out var sourceEl) && sourceEl.ValueKind != JsonValueKind.Null) source = CatalogText(sourceEl, "catalog.source", 64);
        var capturedAtMs = nowMs;
        if (value.TryGetProperty("capturedAtMs", out var capturedEl) && capturedEl.ValueKind != JsonValueKind.Null)
        {
            if (capturedEl.ValueKind != JsonValueKind.Number || !capturedEl.TryGetInt64(out var captured) || captured <= 0 || captured > nowMs + 86_400_000) throw Invalid("invalid_catalog", "catalog.capturedAtMs is invalid");
            capturedAtMs = captured;
        }
        ModelSelectionState? defaultSelection = null;
        if (value.TryGetProperty("default", out var defaultEl) && defaultEl.ValueKind != JsonValueKind.Null)
        {
            try { defaultSelection = ParseSelection(defaultEl, "catalog.default"); }
            catch (InvalidOperationException ex) { throw Invalid("invalid_catalog", ModelPolicyErrors.Find(ex)?.Message ?? "catalog.default is invalid"); }
        }
        else if (value.TryGetProperty("current", out var currentEl) && currentEl.ValueKind != JsonValueKind.Null)
        {
            try { defaultSelection = ParseSelection(currentEl, "catalog.current"); }
            catch (InvalidOperationException ex) { throw Invalid("invalid_catalog", ModelPolicyErrors.Find(ex)?.Message ?? "catalog.current is invalid"); }
        }
        if (!value.TryGetProperty("groups", out var groupsEl) || groupsEl.ValueKind != JsonValueKind.Array) throw Invalid("invalid_catalog", "catalog.groups array required");
        var groups = new List<ModelCatalogGroupState>();
        var groupIds = new HashSet<string>(StringComparer.Ordinal);
        var totalModels = 0;
        foreach (var groupEl in groupsEl.EnumerateArray())
        {
            if (groups.Count >= MaxProviders) throw Invalid("catalog_too_large", "catalog provider limit exceeded");
            if (groupEl.ValueKind != JsonValueKind.Object) throw Invalid("invalid_catalog", "catalog group must be an object");
            var groupId = CatalogText(groupEl.TryGetProperty("id", out var idEl) ? idEl : default, "catalog.groups[].id", MaxFieldLength);
            if (!groupIds.Add(groupId)) throw Invalid("invalid_catalog", "catalog contains duplicate provider id");
            var groupName = groupEl.TryGetProperty("name", out var nameEl) && nameEl.ValueKind != JsonValueKind.Null ? CatalogText(nameEl, "catalog.groups[].name", MaxFieldLength) : groupId;
            if (!groupEl.TryGetProperty("models", out var modelsEl) || modelsEl.ValueKind != JsonValueKind.Array) throw Invalid("invalid_catalog", "catalog group models array required");
            var models = new List<ModelCatalogModelState>();
            var modelIds = new HashSet<string>(StringComparer.Ordinal);
            foreach (var modelEl in modelsEl.EnumerateArray())
            {
                if (models.Count >= MaxModelsPerProvider || totalModels >= MaxTotalModels) throw Invalid("catalog_too_large", "catalog model limit exceeded");
                if (modelEl.ValueKind != JsonValueKind.Object) throw Invalid("invalid_catalog", "catalog model must be an object");
                var modelId = CatalogText(modelEl.TryGetProperty("id", out var modelIdEl) ? modelIdEl : default, "catalog.models[].id", MaxFieldLength);
                if (!modelIds.Add(modelId)) throw Invalid("invalid_catalog", "catalog contains duplicate model id in provider");
                var modelName = modelEl.TryGetProperty("name", out var modelNameEl) && modelNameEl.ValueKind != JsonValueKind.Null ? CatalogText(modelNameEl, "catalog.models[].name", MaxFieldLength) : modelId;
                string? description = null;
                if (modelEl.TryGetProperty("description", out var descEl) && descEl.ValueKind != JsonValueKind.Null)
                {
                    if (descEl.ValueKind != JsonValueKind.String) throw Invalid("invalid_catalog", "catalog model description must be a string");
                    var desc = descEl.GetString()?.Trim() ?? "";
                    if (desc.Length > MaxDescriptionLength) throw Invalid("invalid_catalog", "catalog model description exceeds limit");
                    if (desc.Any(c => char.IsControl(c) && c != '\n' && c != '\t')) throw Invalid("invalid_catalog", "catalog model description contains control characters");
                    description = desc.Length == 0 ? null : desc;
                }
                var reasoningEl = modelEl.TryGetProperty("reasoning", out var reasoningValue) && reasoningValue.ValueKind == JsonValueKind.Object ? reasoningValue : default;
                string? defaultEffort = null;
                if (reasoningEl.ValueKind == JsonValueKind.Object && reasoningEl.TryGetProperty("defaultEffort", out var effortEl) && effortEl.ValueKind != JsonValueKind.Null)
                    defaultEffort = CatalogText(effortEl, "catalog.models[].reasoning.defaultEffort", MaxFieldLength);
                else if (modelEl.TryGetProperty("defaultEffort", out var flatEffortEl) && flatEffortEl.ValueKind != JsonValueKind.Null)
                    defaultEffort = CatalogText(flatEffortEl, "catalog.models[].defaultEffort", MaxFieldLength);
                var efforts = new List<string>();
                var effortSet = new HashSet<string>(StringComparer.Ordinal);
                if ((reasoningEl.ValueKind == JsonValueKind.Object && reasoningEl.TryGetProperty("efforts", out var effortsEl) && effortsEl.ValueKind != JsonValueKind.Null) || (modelEl.TryGetProperty("efforts", out effortsEl) && effortsEl.ValueKind != JsonValueKind.Null))
                {
                    if (effortsEl.ValueKind != JsonValueKind.Array) throw Invalid("invalid_catalog", "catalog model efforts must be an array");
                    foreach (var effort in effortsEl.EnumerateArray())
                    {
                        if (efforts.Count >= 64) throw Invalid("catalog_too_large", "catalog model efforts limit exceeded");
                        string text;
                        if (effort.ValueKind == JsonValueKind.String) text = CatalogText(effort, "catalog.models[].reasoning.efforts[]", MaxFieldLength);
                        else if (effort.ValueKind == JsonValueKind.Object && effort.TryGetProperty("id", out var effortIdEl)) text = CatalogText(effortIdEl, "catalog.models[].reasoning.efforts[].id", MaxFieldLength);
                        else throw Invalid("invalid_catalog", "catalog.models[].reasoning.efforts[] must be a string or an effort object with a non-empty id");
                        if (effortSet.Add(text)) efforts.Add(text);
                    }
                }
                if (defaultEffort is not null && efforts.Count > 0 && !efforts.Contains(defaultEffort)) throw Invalid("invalid_catalog", "catalog.models[].reasoning.defaultEffort must be one of efforts");
                models.Add(new ModelCatalogModelState { Id = modelId, Name = modelName, Description = description, DefaultEffort = defaultEffort, Efforts = efforts });
                totalModels++;
            }
            groups.Add(new ModelCatalogGroupState { Id = groupId, Name = groupName, Models = models });
        }
        var catalog = new ModelCatalogState { SchemaVersion = CurrentSchemaVersion, Source = source, CapturedAtMs = capturedAtMs, Default = defaultSelection, Groups = groups };
        catalog.Digest = CatalogDigest(catalog);
        return catalog;
    }

    public static string CatalogDigest(ModelCatalogState catalog)
    {
        var builder = new StringBuilder();
        builder.Append("v1|").Append(catalog.Default is null ? "-" : SelectionKey(catalog.Default)).Append('|');
        foreach (var group in catalog.Groups.OrderBy(g => g.Id, StringComparer.Ordinal))
        {
            builder.Append("G:").Append(group.Id).Append('|').Append(group.Name).Append('|');
            foreach (var model in group.Models.OrderBy(m => m.Id, StringComparer.Ordinal))
            {
                builder.Append("M:").Append(model.Id).Append('|').Append(model.Name).Append('|').Append(model.Description ?? "").Append('|').Append(model.DefaultEffort ?? "").Append('|');
                foreach (var effort in model.Efforts) builder.Append(effort).Append(',');
                builder.Append(';');
            }
            builder.Append(';');
        }
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(builder.ToString()))).ToLowerInvariant();
    }

    public static string SelectionKey(ModelSelectionState selection) => selection.Provider + "/" + selection.Model;

    public static bool SelectionEquals(ModelSelectionState? left, ModelSelectionState? right)
    {
        if (left is null || right is null) return left is null && right is null;
        return string.Equals(left.Provider, right.Provider, StringComparison.Ordinal)
            && string.Equals(left.Model, right.Model, StringComparison.Ordinal)
            && string.Equals(left.ReasoningEffort ?? "", right.ReasoningEffort ?? "", StringComparison.Ordinal);
    }

    public static List<string> UnavailableSelections(ModelCatalogState? catalog, ModelPolicyDocument policy)
    {
        var unavailable = new List<string>();
        if (catalog is null)
        {
            if (policy.Mode == "role") unavailable.Add("leader");
            if (policy.Mode == "role") unavailable.Add("member");
            unavailable.AddRange(policy.Members.Keys.OrderBy(k => k, StringComparer.Ordinal).Select(id => "members." + id));
            return unavailable;
        }
        var models = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        foreach (var group in catalog.Groups)
        foreach (var model in group.Models)
        {
            var allowed = new HashSet<string>(model.Efforts, StringComparer.Ordinal);
            if (!string.IsNullOrEmpty(model.DefaultEffort)) allowed.Add(model.DefaultEffort);
            models[group.Id + "/" + model.Id] = allowed;
        }
        void Check(string path, ModelSelectionState? selection)
        {
            if (selection is null) return;
            if (!models.TryGetValue(SelectionKey(selection), out var allowed)) { unavailable.Add(path); return; }
            if (selection.ReasoningEffort is not null && allowed.Count > 0 && !allowed.Contains(selection.ReasoningEffort)) unavailable.Add(path + ".reasoningEffort");
        }
        Check("leader", policy.Leader);
        Check("member", policy.Member);
        foreach (var pair in policy.Members.OrderBy(p => p.Key, StringComparer.Ordinal)) Check("members." + pair.Key, pair.Value);
        return unavailable;
    }

    public static ModelSelectionState? CloneSelection(ModelSelectionState? selection) => selection is null ? null : new ModelSelectionState { Provider = selection.Provider, Model = selection.Model, ReasoningEffort = selection.ReasoningEffort };

    public static ModelCatalogState CloneCatalog(ModelCatalogState? catalog)
    {
        if (catalog is null) return null!;
        return new ModelCatalogState
        {
            SchemaVersion = catalog.SchemaVersion, Source = catalog.Source, CapturedAtMs = catalog.CapturedAtMs, Digest = catalog.Digest, Default = CloneSelection(catalog.Default),
            Groups = catalog.Groups.Select(g => new ModelCatalogGroupState
            {
                Id = g.Id, Name = g.Name,
                Models = g.Models.Select(m => new ModelCatalogModelState { Id = m.Id, Name = m.Name, Description = m.Description, DefaultEffort = m.DefaultEffort, Efforts = m.Efforts.ToList() }).ToList()
            }).ToList()
        };
    }

    public static ModelPolicyState CloneState(ModelPolicyState state) => new()
    {
        SchemaVersion = state.SchemaVersion, TeamId = state.TeamId, Revision = state.Revision, HasPolicy = state.HasPolicy, Mode = state.Mode,
        Leader = CloneSelection(state.Leader), Member = CloneSelection(state.Member), Members = state.Members.ToDictionary(p => p.Key, p => CloneSelection(p.Value)!, StringComparer.Ordinal),
        UpdatedAtMs = state.UpdatedAtMs, UpdatedByLeaderEpoch = state.UpdatedByLeaderEpoch, Catalog = CloneCatalog(state.Catalog), CatalogRevision = state.CatalogRevision, CatalogUpdatedAtMs = state.CatalogUpdatedAtMs
    };

    public static void CopyInto(ModelPolicyState target, ModelPolicyState source)
    {
        target.SchemaVersion = source.SchemaVersion; target.TeamId = source.TeamId; target.Revision = source.Revision; target.HasPolicy = source.HasPolicy; target.Mode = source.Mode;
        target.Leader = CloneSelection(source.Leader); target.Member = CloneSelection(source.Member); target.Members = source.Members.ToDictionary(p => p.Key, p => CloneSelection(p.Value)!, StringComparer.Ordinal);
        target.UpdatedAtMs = source.UpdatedAtMs; target.UpdatedByLeaderEpoch = source.UpdatedByLeaderEpoch; target.Catalog = CloneCatalog(source.Catalog); target.CatalogRevision = source.CatalogRevision; target.CatalogUpdatedAtMs = source.CatalogUpdatedAtMs;
    }
}

public interface IModelPolicyGrain : IGrainWithStringKey
{
    Task<ModelPolicyState> GetAsync();
    Task<ModelPolicyMutation> SavePolicyAsync(string actorSessionId, long expectedLeaderEpoch, long expectedRevision, ModelPolicyDocument? policy);
    Task<ModelPolicyMutation> SyncCatalogAsync(string actorSessionId, long expectedLeaderEpoch, ModelCatalogState catalog);
}

public sealed class ModelPolicyGrain : Grain, IModelPolicyGrain
{
    private readonly IPersistentState<ModelPolicyState> _state;
    private readonly IGrainFactory _grains;

    public ModelPolicyGrain([PersistentState("modelPolicy")] IPersistentState<ModelPolicyState> state, IGrainFactory grains)
    {
        _state = state;
        _grains = grains;
    }

    private string TeamId => TeamKeys.TeamIdOfKey(this.GetPrimaryKeyString());

    private static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private ModelPolicyState NormalizedState()
    {
        _state.State ??= new ModelPolicyState();
        var s = _state.State;
        s.SchemaVersion = ModelPolicyCodec.CurrentSchemaVersion;
        s.TeamId = TeamId;
        s.Mode ??= "role";
        s.Members ??= new Dictionary<string, ModelSelectionState>(StringComparer.Ordinal);
        s.Catalog ??= null;
        return s;
    }

    private async Task RequireLeaderAsync(string actorSessionId, long expectedLeaderEpoch)
    {
        if (string.IsNullOrWhiteSpace(actorSessionId)) throw ModelPolicyErrors.Fail("forbidden_leader", "leader authority required");
        TeamState team;
        try { team = await _grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(TeamId)).GetStateAsync().ConfigureAwait(true); }
        catch { throw ModelPolicyErrors.Fail("authority_unavailable", "team authority unavailable"); }
        if (string.IsNullOrWhiteSpace(team.LeaderSessionId) || !string.Equals(team.LeaderSessionId, actorSessionId, StringComparison.Ordinal))
            throw ModelPolicyErrors.Fail("forbidden_leader", "leader authority required");
        if (team.LeaderEpoch != expectedLeaderEpoch) throw ModelPolicyErrors.Fail("stale_leader_epoch", "leader epoch changed");
    }

    public Task<ModelPolicyState> GetAsync()
    {
        return Task.FromResult(ModelPolicyCodec.CloneState(NormalizedState()));
    }

    public async Task<ModelPolicyMutation> SavePolicyAsync(string actorSessionId, long expectedLeaderEpoch, long expectedRevision, ModelPolicyDocument? policy)
    {
        var state = NormalizedState();
        await RequireLeaderAsync(actorSessionId, expectedLeaderEpoch).ConfigureAwait(true);
        if (expectedRevision != state.Revision) throw ModelPolicyErrors.Fail("revision_conflict", "policy revision conflict");
        if (policy is not null)
        {
            if (state.Catalog is null) throw ModelPolicyErrors.Fail("catalog_not_synced", "model catalog must be synchronized before saving model policy");
            var unavailable = ModelPolicyCodec.UnavailableSelections(state.Catalog, policy);
            if (unavailable.Count > 0)
            {
                if (unavailable.Any(p => p.EndsWith(".reasoningEffort", StringComparison.Ordinal))) throw ModelPolicyErrors.Fail("invalid_reasoning_effort", "selected reasoning effort is not available for model");
                throw ModelPolicyErrors.Fail("model_unavailable", "one or more selected models are unavailable in the synced catalog");
            }
        }
        var before = ModelPolicyCodec.CloneState(state);
        var now = NowMs;
        var next = ModelPolicyCodec.CloneState(state);
        next.SchemaVersion = ModelPolicyCodec.CurrentSchemaVersion;
        next.TeamId = TeamId;
        next.Revision = checked(state.Revision + 1);
        next.UpdatedAtMs = now;
        next.UpdatedByLeaderEpoch = expectedLeaderEpoch;
        if (policy is null)
        {
            next.HasPolicy = false;
            next.Mode = "role";
            next.Leader = null;
            next.Member = null;
            next.Members = new Dictionary<string, ModelSelectionState>(StringComparer.Ordinal);
        }
        else
        {
            next.HasPolicy = true;
            next.Mode = policy.Mode;
            next.Leader = ModelPolicyCodec.CloneSelection(policy.Leader);
            next.Member = ModelPolicyCodec.CloneSelection(policy.Member);
            next.Members = policy.Members.ToDictionary(p => p.Key, p => ModelPolicyCodec.CloneSelection(p.Value)!, StringComparer.Ordinal);
        }
        ModelPolicyCodec.CopyInto(state, next);
        try
        {
            await _state.WriteStateAsync().ConfigureAwait(true);
            try { await _grains.GetGrain<ITeamGrain>(TeamKeys.TeamKey(TeamId)).SetConfigRevisionsAsync(null, null, null, null, next.Revision, expectedLeaderEpoch).ConfigureAwait(true); }
            catch
            {
                ModelPolicyCodec.CopyInto(state, before);
                try { await _state.WriteStateAsync().ConfigureAwait(true); } catch { }
                throw;
            }
        }
        catch (Exception ex)
        {
            var teamError = TeamCommandErrors.Find(ex);
            if (teamError is not null && teamError.Code == "stale_leader_epoch") throw ModelPolicyErrors.Fail("stale_leader_epoch", "leader epoch changed");
            if (ModelPolicyErrors.Find(ex) is not null) throw;
            ModelPolicyCodec.CopyInto(state, before);
            throw ModelPolicyErrors.Fail("model_policy_unavailable", "model policy persistence unavailable");
        }
        var changed = !PolicyEquals(before, next);
        return new ModelPolicyMutation { Changed = changed, State = ModelPolicyCodec.CloneState(next) };
    }

    public async Task<ModelPolicyMutation> SyncCatalogAsync(string actorSessionId, long expectedLeaderEpoch, ModelCatalogState catalog)
    {
        var state = NormalizedState();
        await RequireLeaderAsync(actorSessionId, expectedLeaderEpoch).ConfigureAwait(true);
        var incoming = ModelPolicyCodec.CloneCatalog(catalog);
        incoming.Digest = ModelPolicyCodec.CatalogDigest(incoming);
        var before = ModelPolicyCodec.CloneState(state);
        var now = NowMs;
        if (state.Catalog is not null && string.Equals(state.Catalog.Digest, incoming.Digest, StringComparison.Ordinal))
        {
            if (state.Catalog.CapturedAtMs == incoming.CapturedAtMs) return new ModelPolicyMutation { Changed = false, State = ModelPolicyCodec.CloneState(state) };
            state.Catalog.CapturedAtMs = incoming.CapturedAtMs;
            state.CatalogUpdatedAtMs = now;
            try { await _state.WriteStateAsync().ConfigureAwait(true); }
            catch
            {
                ModelPolicyCodec.CopyInto(state, before);
                throw ModelPolicyErrors.Fail("model_policy_unavailable", "model policy persistence unavailable");
            }
            return new ModelPolicyMutation { Changed = false, State = ModelPolicyCodec.CloneState(state) };
        }
        var next = ModelPolicyCodec.CloneState(state);
        next.Catalog = incoming;
        next.CatalogRevision = checked(state.CatalogRevision + 1);
        next.CatalogUpdatedAtMs = now;
        ModelPolicyCodec.CopyInto(state, next);
        try { await _state.WriteStateAsync().ConfigureAwait(true); }
        catch
        {
            ModelPolicyCodec.CopyInto(state, before);
            throw ModelPolicyErrors.Fail("model_policy_unavailable", "model policy persistence unavailable");
        }
        return new ModelPolicyMutation { Changed = true, State = ModelPolicyCodec.CloneState(next) };
    }

    private static bool PolicyEquals(ModelPolicyState left, ModelPolicyState right)
    {
        if (left.HasPolicy != right.HasPolicy || left.Mode != right.Mode) return false;
        if (!ModelPolicyCodec.SelectionEquals(left.Leader, right.Leader) || !ModelPolicyCodec.SelectionEquals(left.Member, right.Member)) return false;
        if (left.Members.Count != right.Members.Count) return false;
        foreach (var pair in left.Members)
        {
            if (!right.Members.TryGetValue(pair.Key, out var other) || !ModelPolicyCodec.SelectionEquals(pair.Value, other)) return false;
        }
        return true;
    }
}
