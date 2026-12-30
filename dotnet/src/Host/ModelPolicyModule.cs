using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Microsoft.AspNetCore.Http;
using Orleans;

namespace DshMossTeam.Host;

public static partial class HostOwnerModules
{
    private static IModelPolicyGrain ModelPolicyGrainOf(HttpContext ctx, string teamId) =>
        ctx.RequestServices.GetRequiredService<IGrainFactory>().GetGrain<IModelPolicyGrain>(ModelPolicyKeys.GrainKey(teamId));

    private static object? ModelSelectionView(ModelSelectionState? selection)
    {
        if (selection is null) return null;
        return new Dictionary<string, object?>
        {
            ["provider"] = selection.Provider,
            ["model"] = selection.Model,
            ["reasoningEffort"] = selection.ReasoningEffort,
        };
    }

    private static string? ModelRefOf(ModelSelectionState? selection) => selection is null ? null : ModelPolicyCodec.SelectionKey(selection);

    private static object? ModelPolicyDocumentView(ModelPolicyState state)
    {
        if (!state.HasPolicy) return null;
        var leader = ModelPolicyCodec.CloneSelection(state.Leader);
        var member = ModelPolicyCodec.CloneSelection(state.Member);
        return new Dictionary<string, object?>
        {
            ["schemaVersion"] = ModelPolicyCodec.CurrentSchemaVersion,
            ["mode"] = state.Mode,
            ["leader"] = ModelSelectionView(leader),
            ["member"] = ModelSelectionView(member),
            ["roles"] = new Dictionary<string, object?>
            {
                ["leader"] = ModelSelectionView(leader),
                ["member"] = ModelSelectionView(member),
            },
            ["members"] = state.Members.OrderBy(p => p.Key, StringComparer.Ordinal).ToDictionary(p => p.Key, p => ModelSelectionView(p.Value)),
            ["updatedAtMs"] = state.UpdatedAtMs,
            ["updatedByLeaderEpoch"] = state.UpdatedByLeaderEpoch,
        };
    }

    private static Dictionary<string, object?> ModelPolicyView(TeamContext c, ModelPolicyState state)
    {
        var catalog = state.Catalog;
        var flattened = new List<Dictionary<string, object?>>();
        var groupsView = new List<object>();
        if (catalog is not null)
        {
            foreach (var group in catalog.Groups)
            {
                var modelsView = new List<object>();
                foreach (var model in group.Models)
                {
                    var hasReasoning = model.DefaultEffort is not null || model.Efforts.Count > 0;
                    var reasoningView = hasReasoning
                        ? new Dictionary<string, object?> { ["defaultEffort"] = model.DefaultEffort, ["efforts"] = model.Efforts }
                        : null;
                    modelsView.Add(new Dictionary<string, object?>
                    {
                        ["id"] = model.Id,
                        ["name"] = model.Name,
                        ["description"] = model.Description,
                        ["reasoning"] = reasoningView,
                    });
                    var reference = group.Id + "/" + model.Id;
                    flattened.Add(new Dictionary<string, object?>
                    {
                        ["id"] = reference,
                        ["provider"] = group.Id,
                        ["model"] = model.Id,
                        ["label"] = group.Name + " / " + model.Name,
                        ["name"] = model.Name,
                        ["description"] = model.Description,
                        ["defaultEffort"] = model.DefaultEffort,
                        ["allowedEfforts"] = model.Efforts,
                    });
                }
                groupsView.Add(new Dictionary<string, object?>
                {
                    ["id"] = group.Id,
                    ["name"] = group.Name,
                    ["models"] = modelsView,
                });
            }
        }
        var allowedRefs = flattened.Select(item => (string)item["id"]!).ToList();
        var hasPolicy = state.HasPolicy;
        var catalogEmpty = catalog is not null && flattened.Count == 0;
        var unavailable = new List<string>();
        if (catalog is not null && hasPolicy)
        {
            var document = new ModelPolicyDocument
            {
                Mode = state.Mode,
                Leader = ModelPolicyCodec.CloneSelection(state.Leader),
                Member = ModelPolicyCodec.CloneSelection(state.Member),
                Members = state.Members.ToDictionary(p => p.Key, p => ModelPolicyCodec.CloneSelection(p.Value)!, StringComparer.Ordinal),
            };
            unavailable = ModelPolicyCodec.UnavailableSelections(catalog, document);
        }
        var catalogView = catalog is null ? null : new Dictionary<string, object?>
        {
            ["schemaVersion"] = ModelPolicyCodec.CurrentSchemaVersion,
            ["source"] = catalog.Source,
            ["revision"] = state.CatalogRevision,
            ["capturedAtMs"] = catalog.CapturedAtMs,
            ["digest"] = catalog.Digest,
            ["providerCount"] = catalog.Groups.Count,
            ["modelCount"] = flattened.Count,
            ["empty"] = flattened.Count == 0,
            ["default"] = ModelSelectionView(catalog.Default),
            ["groups"] = groupsView,
        };
        var leaderSelection = hasPolicy ? state.Leader : null;
        var memberSelection = hasPolicy ? state.Member : null;
        var roles = new List<object>
        {
            new Dictionary<string, object?>
            {
                ["role"] = "leader", ["label"] = "Leader", ["defaultModel"] = ModelRefOf(leaderSelection), ["allowedModels"] = allowedRefs,
            },
            new Dictionary<string, object?>
            {
                ["role"] = "member", ["label"] = "Member", ["defaultModel"] = ModelRefOf(memberSelection), ["allowedModels"] = allowedRefs,
            },
        };
        var view = new Dictionary<string, object?>
        {
            ["ok"] = true,
            ["supported"] = true,
            ["schemaVersion"] = ModelPolicyCodec.CurrentSchemaVersion,
            ["readOnly"] = !IsLeader(c),
            ["canEdit"] = IsLeader(c),
            ["revision"] = state.Revision,
            ["policyRevision"] = state.Revision,
            ["catalogRevision"] = state.CatalogRevision,
            ["leaderEpoch"] = c.State.LeaderEpoch,
            ["updatedAtMs"] = state.UpdatedAtMs,
            ["updatedByLeaderEpoch"] = state.UpdatedByLeaderEpoch,
            ["policy"] = ModelPolicyDocumentView(state),
            ["catalogStatus"] = catalog is null ? "unavailable" : "ready",
            ["catalogEmpty"] = catalogEmpty,
            ["catalog"] = catalogView,
            ["availableModels"] = flattened,
            ["defaultModel"] = null,
            ["roles"] = roles,
            ["reason"] = catalog is null ? "catalog_not_synced" : (hasPolicy && unavailable.Count > 0 ? "policy_contains_unavailable_models" : (catalogEmpty ? "catalog_empty" : null)),
            ["policyValidAgainstCatalog"] = catalog is null || !hasPolicy ? null : unavailable.Count == 0,
            ["unavailable"] = unavailable,
        };
        return view;
    }

    private static IResult ModelPolicyErrorResult(Exception exception, string fallbackMessage = "model policy request failed")
    {
        var error = ModelPolicyErrors.Find(exception);
        if (error is not null)
        {
            var (code, message) = error.Value;
            var status = code switch
            {
                "revision_conflict" => 409,
                "stale_leader_epoch" => 409,
                "catalog_not_synced" => 409,
                "model_unavailable" => 409,
                "forbidden_leader" => 403,
                "invalid_policy" or "unknown_field" or "invalid_field" or "invalid_reasoning_effort" or "invalid_catalog" or "catalog_too_large" => 400,
                "authority_unavailable" or "model_policy_unavailable" => 503,
                _ => 500,
            };
            var retryable = status >= 500 || code == "catalog_not_synced" || code == "model_policy_unavailable";
            return Json(new { ok = false, error = new { code, message, retryable } }, status);
        }
        var command = TeamCommandErrors.Find(exception);
        if (command is not null)
        {
            var status = command.Code == "stale_leader_epoch" ? 409 : command.Code == "forbidden" ? 403 : 400;
            var code = command.Code == "stale_leader_epoch" ? "stale_leader_epoch" : command.Code;
            return Json(new { ok = false, error = new { code, message = code == "stale_leader_epoch" ? "leader epoch changed" : "model policy rejected", retryable = false } }, status);
        }
        return Json(new { ok = false, error = new { code = "model_policy_unavailable", message = fallbackMessage, retryable = true } }, 503);
    }

    private static IResult ModelPolicyInputError(Exception exception)
    {
        var error = ModelPolicyErrors.Find(exception);
        var code = error?.Code ?? "invalid_policy";
        var message = error?.Message ?? "invalid model policy request";
        return Json(new { ok = false, error = new { code, message, retryable = false } }, 400);
    }

    private static async Task<(long Epoch, IResult? Error)> ModelPolicyExpectedEpochAsync(HttpContext ctx, TeamContext c, Dictionary<string, JsonElement> body)
    {
        if (!body.TryGetValue("expectedLeaderEpoch", out var epochEl)) return (c.State.LeaderEpoch, null);
        if (epochEl.ValueKind != JsonValueKind.Number || !epochEl.TryGetInt64(out var epoch) || epoch <= 0) return (0, Error("invalid_field", "expectedLeaderEpoch must be a positive integer", 400));
        return (epoch, null);
    }

    private static async Task<IResult> ModelPolicyGetAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx);
        if (error is not null) return error;
        ModelPolicyState state;
        try { state = await ModelPolicyGrainOf(ctx, c!.TeamId).GetAsync().ConfigureAwait(false); }
        catch (Exception ex) { return ModelPolicyErrorResult(ex, "model policy read failed"); }
        return Json(ModelPolicyView(c!, state));
    }

    private static async Task<IResult> ModelPolicyCatalogPostAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx);
        if (error is not null) return error;
        if (!IsLeader(c!)) return Json(new { ok = false, error = new { code = "forbidden_leader", message = "leader authority required", retryable = false } }, 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx);
        if (bodyError is not null) return bodyError;
        if (Unknown(body!, "catalog", "expectedLeaderEpoch")) return Error("invalid_request", "invalid request", 400);
        if (!body!.TryGetValue("catalog", out var catalogEl) || catalogEl.ValueKind != JsonValueKind.Object) return Error("invalid_catalog", "catalog object required", 400);
        var (expectedEpoch, epochError) = await ModelPolicyExpectedEpochAsync(ctx, c!, body);
        if (epochError is not null) return epochError;
        ModelCatalogState catalog;
        try { catalog = ModelPolicyCodec.ParseCatalog(catalogEl, "dsh-model-catalog", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()); }
        catch (Exception ex) { return ModelPolicyInputError(ex); }
        try
        {
            var result = await ModelPolicyGrainOf(ctx, c!.TeamId).SyncCatalogAsync(c.Owner.OwnerSessionId, expectedEpoch, catalog).ConfigureAwait(false);
            var view = ModelPolicyView(c, result.State);
            view["executed"] = true;
            view["changed"] = result.Changed;
            return Json(view);
        }
        catch (Exception ex) { return ModelPolicyErrorResult(ex, "model catalog sync failed"); }
    }

    private static async Task<IResult> ModelPolicyPostAsync(HttpContext ctx)
    {
        var (c, error) = await RequireTeamAsync(ctx);
        if (error is not null) return error;
        if (!IsLeader(c!)) return Json(new { ok = false, error = new { code = "forbidden_leader", message = "leader authority required", retryable = false } }, 403);
        var (raw, body, bodyError) = await ReadObjectAsync(ctx);
        if (bodyError is not null) return bodyError;
        if (Unknown(body!, "expectedRevision", "commandId", "policy", "expectedLeaderEpoch")) return Error("invalid_request", "invalid request", 400);
        var (commandId, cmdError) = RequireCommandId(body!);
        if (cmdError is not null) return cmdError;
        var expectedRevision = Long(body!, "expectedRevision");
        if (expectedRevision is null || expectedRevision < 0) return Error("revision_required", "expectedRevision required", 400);
        if (!body!.TryGetValue("policy", out var policyEl)) return Error("invalid_policy", "policy field required", 400);
        var (expectedEpoch, epochError) = await ModelPolicyExpectedEpochAsync(ctx, c!, body);
        if (epochError is not null) return epochError;
        ModelPolicyDocument? policy;
        try { policy = ModelPolicyCodec.ParsePolicy(policyEl); }
        catch (Exception ex) { return ModelPolicyInputError(ex); }
        return await RunLedgerAsync(ctx, c!.TeamId, "settings.model-policy", commandId!, raw, async () =>
        {
            try
            {
                var result = await ModelPolicyGrainOf(ctx, c.TeamId).SavePolicyAsync(c.Owner.OwnerSessionId, expectedEpoch, expectedRevision.Value, policy).ConfigureAwait(false);
                var cache = ctx.RequestServices.GetService<AuthoritySnapshotCache>();
                if (cache is not null) await cache.RefreshAsync(c.TeamId, ctx.RequestAborted).ConfigureAwait(false);
                var latestTeam = await c.Grain.GetStateAsync().ConfigureAwait(false);
                var view = ModelPolicyView(c with { State = latestTeam }, result.State);
                view["executed"] = true;
                view["changed"] = result.Changed;
                view["cleared"] = policy is null;
                view["commandId"] = commandId;
                return (200, Ser(view));
            }
            catch (Exception ex)
            {
                return (StatusCodeOf(ex), SerializeErrorOf(ex, "model policy save failed"));
            }
        }).ConfigureAwait(false);
    }

    private static int StatusCodeOf(Exception exception)
    {
        var error = ModelPolicyErrors.Find(exception);
        if (error is not null)
        {
            return error.Value.Code switch
            {
                "revision_conflict" or "stale_leader_epoch" or "catalog_not_synced" or "model_unavailable" => 409,
                "forbidden_leader" => 403,
                "invalid_policy" or "unknown_field" or "invalid_field" or "invalid_reasoning_effort" => 400,
                "authority_unavailable" or "model_policy_unavailable" => 503,
                _ => 500,
            };
        }
        return TeamCommandErrors.CodeOf(exception) == "stale_leader_epoch" ? 409 : 503;
    }

    private static string SerializeErrorOf(Exception exception, string fallbackMessage)
    {
        var error = ModelPolicyErrors.Find(exception);
        if (error is not null)
        {
            var (code, message) = error.Value;
            var retryable = code is "catalog_not_synced" or "model_policy_unavailable" or "authority_unavailable";
            return Ser(new { ok = false, error = new { code, message, retryable } });
        }
        if (TeamCommandErrors.CodeOf(exception) == "stale_leader_epoch") return Ser(new { ok = false, error = new { code = "stale_leader_epoch", message = "leader epoch changed", retryable = false } });
        return Ser(new { ok = false, error = new { code = "model_policy_unavailable", message = fallbackMessage, retryable = true } });
    }
}
