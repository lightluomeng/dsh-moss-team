using System.Text.Json;
using DshMossTeam.Hooks;
using DshMossTeam.Platform;
using Orleans;

namespace DshMossTeam.Host;

public sealed partial class ToolFacade
{
    private static List<DiscussionItemInput>? ParseDiscussionItems(JsonElement args, string name)
    {
        if (!args.TryGetProperty(name, out var array) || array.ValueKind != JsonValueKind.Array) return null;
        var items = new List<DiscussionItemInput>();
        foreach (var item in array.EnumerateArray())
        {
            var input = new DiscussionItemInput
            {
                Id = item.TryGetProperty("id", out var id) && id.ValueKind == JsonValueKind.String ? id.GetString() : null,
                Order = item.TryGetProperty("order", out var order) && order.ValueKind == JsonValueKind.Number && order.TryGetInt32(out var orderValue) ? orderValue : null,
                Title = item.TryGetProperty("title", out var title) && title.ValueKind == JsonValueKind.String ? title.GetString() : null,
                Context = item.TryGetProperty("context", out var context) && context.ValueKind == JsonValueKind.String ? context.GetString() : null,
                SourceRefs = item.TryGetProperty("sourceRefs", out var refs) && refs.ValueKind == JsonValueKind.Array ? refs.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList() : null,
                Selection = item.TryGetProperty("selection", out var selection) && selection.ValueKind == JsonValueKind.String ? selection.GetString() : null,
                AllowOther = item.TryGetProperty("allowOther", out var allow) && allow.ValueKind is JsonValueKind.True or JsonValueKind.False ? allow.GetBoolean() : null,
            };
            if (item.TryGetProperty("options", out var options) && options.ValueKind == JsonValueKind.Array)
            {
                input.Options = new List<DiscussionOptionInput>();
                foreach (var option in options.EnumerateArray())
                {
                    input.Options.Add(new DiscussionOptionInput
                    {
                        Id = option.TryGetProperty("id", out var oid) && oid.ValueKind == JsonValueKind.String ? oid.GetString() : null,
                        Label = option.TryGetProperty("label", out var label) && label.ValueKind == JsonValueKind.String ? label.GetString() : null,
                        Description = option.TryGetProperty("description", out var desc) && desc.ValueKind == JsonValueKind.String ? desc.GetString() : null,
                        Decision = option.TryGetProperty("decision", out var decision) && decision.ValueKind == JsonValueKind.String ? decision.GetString() : null,
                    });
                }
            }
            items.Add(input);
        }
        return items;
    }

    private static List<DiscussionAnswerInput>? ParseDiscussionAnswers(JsonElement args)
    {
        if (!args.TryGetProperty("answers", out var array) || array.ValueKind == JsonValueKind.Null) return null;
        if (array.ValueKind != JsonValueKind.Array) throw new ToolParamException("invalid_params", "answers 必须是数组");
        var list = new List<DiscussionAnswerInput>();
        foreach (var answer in array.EnumerateArray())
        {
            if (answer.ValueKind != JsonValueKind.Object) throw new ToolParamException("invalid_params", "answers[] 必须是对象");
            var itemId = answer.TryGetProperty("itemId", out var item) && item.ValueKind == JsonValueKind.String ? item.GetString() : null;
            if (string.IsNullOrWhiteSpace(itemId)) throw new ToolParamException("invalid_params", "answers[].itemId 必填");
            var kind = answer.TryGetProperty("kind", out var kindEl) && kindEl.ValueKind == JsonValueKind.String ? kindEl.GetString() : null;
            var selected = new List<string>();
            if (answer.TryGetProperty("selected", out var selectedEl) && selectedEl.ValueKind == JsonValueKind.Array)
                selected.AddRange(selectedEl.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!));
            if (answer.TryGetProperty("selection", out var selectionEl))
            {
                if (selectionEl.ValueKind == JsonValueKind.Array) selected.AddRange(selectionEl.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!));
                else if (selectionEl.ValueKind == JsonValueKind.String)
                {
                    var selection = selectionEl.GetString()!;
                    if (kind is null && selection is "exclude" or "shelve" or "explain") kind = selection;
                    else if (kind is null) kind = "choose";
                    if (selection is not ("exclude" or "shelve" or "explain")) selected.Add(selection);
                }
            }
            var other = answer.TryGetProperty("otherText", out var otherEl) && otherEl.ValueKind == JsonValueKind.String ? otherEl.GetString() : null;
            var note = answer.TryGetProperty("note", out var noteEl) && noteEl.ValueKind == JsonValueKind.String ? noteEl.GetString() : null;
            list.Add(new DiscussionAnswerInput { ItemId = itemId!, Kind = kind ?? "choose", Selected = selected, OtherText = other, Note = note });
        }
        return list;
    }

    private async Task<object> DiscussionWriteAsync(JsonElement args, ToolDispatchContext ctx)
    {
        var commandId = ServerCommandId(args);
        var action = ToolJson.RequiredString(args, "action");
        var request = new DiscussionWriteCommand
        {
            Action = action, BaseRevision = args.GetProperty("baseRevision").GetInt64(), Round = ToolJson.OptionalInt(args, "round"),
            Mode = ToolJson.OptionalString(args, "mode"), Title = ToolJson.OptionalString(args, "title"), Intro = ToolJson.OptionalString(args, "intro"),
            ItemIds = ToolJson.OptionalStringList(args, "itemIds"), Items = ParseDiscussionItems(args, "items"), AddItems = ParseDiscussionItems(args, "addItems"),
            Answers = ParseDiscussionAnswers(args), Resolution = ToolJson.OptionalString(args, "resolution"), Note = ToolJson.OptionalString(args, "note"),
            Reason = ToolJson.OptionalString(args, "reason"), CommandId = commandId, ExpectedLeaderEpoch = ctx.Snapshot.LeaderEpoch,
        };
        if (args.TryGetProperty("expiresAt", out var expires))
        {
            request.ExpiresAtSpecified = true;
            request.ExpiresAt = expires.ValueKind == JsonValueKind.Null ? null : expires.ValueKind == JsonValueKind.String ? expires.GetString() : throw new ToolParamException("invalid_params", "expiresAt 必须是字符串或 null");
        }
        if (args.TryGetProperty("scope", out var scope) && scope.ValueKind == JsonValueKind.Object)
        {
            request.Scope = new DiscussionScopeInput
            {
                TaskIds = scope.TryGetProperty("taskIds", out var taskIds) && taskIds.ValueKind == JsonValueKind.Array ? taskIds.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList() : null,
                IncludeDescendants = scope.TryGetProperty("includeDescendants", out var inc) && inc.ValueKind is JsonValueKind.True or JsonValueKind.False && inc.GetBoolean(),
            };
        }
        var grain = _grains.GetGrain<IDiscussionGrain>(DiscussionKeys.DiscussionKey(ctx.TeamId));
        var receipt = await grain.WriteAsync(DiscussionActor.Session(ctx.SessionId), request).ConfigureAwait(false);
        var results = receipt.Results.Select(r => (object)ToolJson.Map(("itemId", r.ItemId), ("status", r.Status), ("message", r.Message))).ToList();
        return ToolJson.Map(
            ("commandId", receipt.CommandId), ("revision", receipt.Revision), ("round", receipt.Round), ("action", receipt.Action),
            ("itemIds", receipt.ItemIds), ("answers", ToolJson.Map(("received", receipt.Answers.Received), ("itemIds", receipt.Answers.ItemIds))),
            ("counts", ToolJson.Map(("items", receipt.Counts.Items), ("answers", receipt.Counts.Answers), ("pending", receipt.Counts.Pending))),
            ("pendingCount", receipt.PendingCount), ("awaitingLeaderCount", receipt.AwaitingLeaderCount), ("republished", receipt.Republished), ("results", results));
    }
}
