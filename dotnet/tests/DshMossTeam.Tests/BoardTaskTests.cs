using System.Diagnostics;
using System.Text;
using System.Text.Json;
using DshMossTeam.Platform;
using Microsoft.Extensions.DependencyInjection;
using Orleans;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class BoardTaskTests
{
    private static class EventContractValidator
    {
        private static readonly Lazy<(string Root, Dictionary<string, JsonElement> Events)> Registry = new(() =>
        {
            var dir = new DirectoryInfo(AppContext.BaseDirectory);
            while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "contracts", "events", "v1", "registry.json"))) dir = dir.Parent;
            if (dir is null) throw new InvalidOperationException("contracts/events/v1/registry.json not found above test output directory");
            var root = Path.Combine(dir.FullName, "contracts", "events", "v1");
            using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(root, "registry.json")));
            var events = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
            foreach (var item in doc.RootElement.GetProperty("events").EnumerateArray()) events[item.GetProperty("type").GetString()!] = item.Clone();
            return (root, events);
        });

        public static void Validate(string eventType, string payloadJson)
        {
            var (root, events) = Registry.Value;
            Assert.True(events.TryGetValue(eventType, out var registration), $"event type '{eventType}' is not registered in contracts/events/v1/registry.json");
            Assert.Equal(1, registration.GetProperty("typeVersion").GetInt32());
            Assert.True(registration.GetProperty("writable").GetBoolean());
            using var payload = JsonDocument.Parse(payloadJson);
            using var schema = JsonDocument.Parse(File.ReadAllText(Path.Combine(root, registration.GetProperty("payloadSchema").GetString()!)));
            ValidateSchema(payload.RootElement, schema.RootElement, "$");
        }

        private static void ValidateSchema(JsonElement value, JsonElement schema, string path)
        {
            if (schema.TryGetProperty("anyOf", out var anyOf))
            {
                foreach (var option in anyOf.EnumerateArray())
                {
                    try { ValidateSchema(value, option, path); return; }
                    catch (Exception) { }
                }
                throw new InvalidOperationException($"{path} does not match anyOf schema");
            }
            if (schema.TryGetProperty("type", out var typeElement))
            {
                var types = typeElement.ValueKind == JsonValueKind.Array ? typeElement.EnumerateArray().Select(t => t.GetString()!).ToArray() : new[] { typeElement.GetString()! };
                bool matches = types.Any(t => t switch
                {
                    "null" => value.ValueKind == JsonValueKind.Null,
                    "string" => value.ValueKind == JsonValueKind.String,
                    "boolean" => value.ValueKind is JsonValueKind.True or JsonValueKind.False,
                    "number" => value.ValueKind == JsonValueKind.Number,
                    "integer" => value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out _),
                    "object" => value.ValueKind == JsonValueKind.Object,
                    "array" => value.ValueKind == JsonValueKind.Array,
                    _ => false,
                });
                if (!matches) throw new InvalidOperationException($"{path} type mismatch: expected {string.Join('|', types)}, got {value.ValueKind}");
            }
            if (schema.TryGetProperty("const", out var constant) && !JsonElementEquals(value, constant)) throw new InvalidOperationException($"{path} const mismatch");
            if (schema.TryGetProperty("enum", out var enumValues) && !enumValues.EnumerateArray().Any(v => JsonElementEquals(value, v))) throw new InvalidOperationException($"{path} enum mismatch: {value}");
            if (value.ValueKind == JsonValueKind.String)
            {
                var text = value.GetString() ?? "";
                if (schema.TryGetProperty("minLength", out var minLength) && text.Length < minLength.GetInt32()) throw new InvalidOperationException($"{path} shorter than minLength");
                if (schema.TryGetProperty("maxLength", out var maxLength) && BoardTaskValidation.CountRunes(text) > maxLength.GetInt32()) throw new InvalidOperationException($"{path} longer than maxLength");
            }
            if (value.ValueKind == JsonValueKind.Number)
            {
                if (!value.TryGetInt64(out var integer)) throw new InvalidOperationException($"{path} non-integer number");
                if (schema.TryGetProperty("minimum", out var minimum) && integer < minimum.GetInt64()) throw new InvalidOperationException($"{path} below minimum");
                if (schema.TryGetProperty("maximum", out var maximum) && integer > maximum.GetInt64()) throw new InvalidOperationException($"{path} above maximum");
            }
            if (value.ValueKind == JsonValueKind.Object)
            {
                var properties = schema.TryGetProperty("properties", out var props) ? props : default;
                if (schema.TryGetProperty("required", out var required))
                {
                    foreach (var requiredName in required.EnumerateArray().Select(e => e.GetString()!)) Assert.True(value.TryGetProperty(requiredName, out _), $"{path} missing required property '{requiredName}'");
                }
                foreach (var property in value.EnumerateObject())
                {
                    if (properties.ValueKind == JsonValueKind.Object && properties.TryGetProperty(property.Name, out var propertySchema)) ValidateSchema(property.Value, propertySchema, $"{path}.{property.Name}");
                    else if (schema.TryGetProperty("additionalProperties", out var additional) && additional.ValueKind == JsonValueKind.False) throw new InvalidOperationException($"{path} unexpected property '{property.Name}'");
                }
            }
            if (value.ValueKind == JsonValueKind.Array)
            {
                if (schema.TryGetProperty("minItems", out var minItems) && value.GetArrayLength() < minItems.GetInt32()) throw new InvalidOperationException($"{path} too few items");
                if (schema.TryGetProperty("maxItems", out var maxItems) && value.GetArrayLength() > maxItems.GetInt32()) throw new InvalidOperationException($"{path} too many items");
                if (schema.TryGetProperty("uniqueItems", out var unique) && unique.GetBoolean())
                {
                    var seen = new HashSet<string>(StringComparer.Ordinal);
                    foreach (var item in value.EnumerateArray()) Assert.True(seen.Add(item.GetRawText()), $"{path} duplicate array item");
                }
                if (schema.TryGetProperty("items", out var itemSchema))
                {
                    var index = 0;
                    foreach (var item in value.EnumerateArray()) ValidateSchema(item, itemSchema, $"{path}[{index++}]");
                }
            }
        }

        private static bool JsonElementEquals(JsonElement a, JsonElement b) => a.ValueKind == b.ValueKind && a.GetRawText() == b.GetRawText();
    }

    private sealed class TestOutboxReader : IOutboxCommittedReader
    {
        private readonly Dictionary<string, OutboxSourceCommittedSnapshot> _snapshots = new(StringComparer.Ordinal);
        public void Set(OutboxSourceCommittedSnapshot snapshot) => _snapshots[snapshot.SourceGrainKey] = snapshot;
        public Task<OutboxSourceCommittedSnapshot?> ReadAsync(string sourceGrainKey) => Task.FromResult(_snapshots.TryGetValue(sourceGrainKey, out var snapshot) ? snapshot : null);
    }

    private static OutboxContractException? FindOutboxException(Exception? exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is OutboxContractException contract) return contract;
        }
        return null;
    }

    private static async Task<OutboxContractException> AssertOutboxCodeAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected OutboxContractException '{code}' but call succeeded");
        var contract = FindOutboxException(caught);
        Assert.True(contract is not null, $"expected OutboxContractException '{code}', got {caught!.GetType().Name}: {caught.Message}" + (caught.InnerException is null ? "" : " / inner " + caught.InnerException.GetType().Name + ": " + caught.InnerException.Message));
        Assert.Equal(code, contract!.Code);
        return contract;
    }

    private static void AssertValidEnvelope(OutboxEnvelope envelope)
    {
        Assert.Equal(1, envelope.TypeVersion);
        Assert.True(envelope.LocalSeq > 0);
        Assert.StartsWith("evt-", envelope.EventId);
        Assert.False(string.IsNullOrEmpty(envelope.ActorKind));
        Assert.Equal(envelope.PayloadHash, OutboxCanonicalizer.PayloadHash(envelope.PayloadJson));
        BoardTaskEventCatalog.ValidatePayload(envelope.EventType, envelope.PayloadJson);
        EventContractValidator.Validate(envelope.EventType, envelope.PayloadJson);
        Assert.True(OutboxCanonicalizer.EnvelopeBytes(envelope) <= BoardTaskOutboxLimits.MaxEnvelopeBytes);
        Assert.True(Encoding.UTF8.GetByteCount(envelope.PayloadJson) <= BoardTaskOutboxLimits.MaxPayloadBytes);
    }

    private static OutboxSourceCommittedSnapshot SnapshotOf(BoardState state) => new()
    {
        SourceGrainKey = TeamKeys.BoardKey("team1"), StreamId = "board", Generation = state.OutboxGeneration, OutboxBytes = state.OutboxBytes,
        NextLocalSeq = state.NextLocalSeq, LastAckedBatchGeneration = state.LastAckedBatchGeneration,
        Entries = state.Outbox.Select(OutboxEngine.CopyEnvelope).ToList(), RecentAckedBatches = state.RecentAckedBatches.Select(OutboxEngine.CopyAckedBatch).ToList(),
    };

    private static OutboxSourceCommittedSnapshot SnapshotOf(TaskState state) => new()
    {
        SourceGrainKey = TeamKeys.TaskKey("team1", state.TaskId), StreamId = $"task:{state.TaskId}", Generation = state.OutboxGeneration, OutboxBytes = state.OutboxBytes,
        NextLocalSeq = state.NextLocalSeq, LastAckedBatchGeneration = state.LastAckedBatchGeneration,
        Entries = state.Outbox.Select(OutboxEngine.CopyEnvelope).ToList(), RecentAckedBatches = state.RecentAckedBatches.Select(OutboxEngine.CopyAckedBatch).ToList(),
    };

    private static List<OutboxDeliveryReceipt> ReceiptsFor(OutboxBatch batch, long startFeedSeq = 1) =>
        batch.Entries.Select((e, i) => new OutboxDeliveryReceipt { EventId = e.EventId, LocalSeq = e.LocalSeq, FeedSeq = startFeedSeq + i, PayloadHash = e.PayloadHash }).ToList();

    private static async Task<BoardTaskCommandException> AssertBoardCodeAsync(Func<Task> action, string code)
    {
        Exception? caught = null;
        try { await action().ConfigureAwait(false); }
        catch (Exception ex) { caught = ex; }
        Assert.True(caught is not null, $"expected BoardTaskCommandException '{code}' but command succeeded");
        var command = BoardTaskErrors.Find(caught);
        Assert.True(command is not null, $"expected BoardTaskCommandException '{code}', got {caught!.GetType().Name}: {caught.Message}" + (caught.InnerException is null ? "" : " / inner " + caught.InnerException.GetType().Name + ": " + caught.InnerException.Message));
        Assert.Equal(code, command!.Code);
        return command;
    }

    private static async Task<(HostHandle Host, IBoardGrain Board, string Root)> StartAsync(TestWorkspace ws, string rootName = "ws")
    {
        var root = ws.Workspace(rootName);
        var host = await HostHandle.StartAsync(ws, new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } });
        await host.WaitReadyAsync();
        return (host, host.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1")), root);
    }

    private static ITaskGrain TaskOf(HostHandle host, string taskId) => host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", taskId));

    [Fact]
    public async Task Create_persists_full_task_state_card_outbox_and_parent_progress()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        var dueAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 60000;
        const string secretBody = "SECRET_DETAIL_BODY_A2_9f3c";
        var root = await board.CreateTaskAsync(new TaskCreateRequest
        {
            CommandId = "cmd-root-1", Title = "Root Scenario", Brief = "A brief", Detail = secretBody, DetailRef = "refs/root-detail", Kind = "scenario", Weight = 3,
            Agent = "agent-1", OwnerMemberId = "member-1", OwnerSessionId = "sess-1", Mailbox = true, DelayedUntilMs = dueAt, Refs = new List<string> { "refs/a.md", "materials/b.txt" }, Status = "todo",
        });
        Assert.Equal("m1", root.TaskId);
        Assert.Null(root.ParentId);
        Assert.Equal(1, root.TaskRev);
        Assert.Equal(1, root.TreeRev);
        Assert.Equal(0, root.SiblingRank);
        Assert.Equal("todo", root.Status);
        Assert.False(root.Replayed);

        var rootTask = await TaskOf(host, "m1").GetAsync();
        Assert.Equal("m1", rootTask.TaskId);
        Assert.Equal("Root Scenario", rootTask.Title);
        Assert.Equal("A brief", rootTask.Brief);
        Assert.Equal(secretBody, rootTask.Detail);
        Assert.Equal("refs/root-detail", rootTask.DetailRef);
        Assert.Equal("scenario", rootTask.Kind);
        Assert.Equal(3, rootTask.Weight);
        Assert.Equal("scenario", rootTask.Flow);
        Assert.Equal("development", rootTask.Stage);
        Assert.Equal("kind", rootTask.FlowSource);
        Assert.Equal("agent-1", rootTask.Agent);
        Assert.Equal("member-1", rootTask.OwnerMemberId);
        Assert.Equal("sess-1", rootTask.OwnerSessionId);
        Assert.False(rootTask.Blocked);
        Assert.Equal(dueAt, rootTask.DelayedUntilMs);
        Assert.True(rootTask.Mailbox);
        Assert.Equal(new[] { "refs/a.md", "materials/b.txt" }, rootTask.Refs);
        Assert.Equal("todo", rootTask.Status);
        Assert.Equal(1, rootTask.Rev);
        Assert.Equal(4, rootTask.StateVersion);
        Assert.True(rootTask.CreatedAtMs > 0);
        Assert.Equal("m1", rootTask.CardProjection.TaskId);
        Assert.Equal("Root Scenario", rootTask.CardProjection.Title);
        Assert.Equal("A brief", rootTask.CardProjection.DescPreview);
        Assert.False(rootTask.CardProjection.DescPreviewTruncated);
        Assert.Equal(3, rootTask.CardProjection.Weight);
        Assert.Equal("scenario", rootTask.CardProjection.Flow);
        Assert.Equal("development", rootTask.CardProjection.Stage);
        Assert.Equal("agent-1", rootTask.CardProjection.Agent);
        Assert.Equal("member-1", rootTask.CardProjection.OwnerMemberId);
        Assert.Equal(dueAt, rootTask.CardProjection.DelayedUntilMs);
        Assert.True(rootTask.CardProjection.Mailbox);
        Assert.Equal(2, rootTask.CardProjection.RefsCount);
        Assert.Equal(1, rootTask.CardProjection.Rev);
        Assert.Empty(rootTask.CardProjection.WaitFor);
        Assert.Null(rootTask.CardProjection.BlockedBy);
        Assert.Empty(rootTask.CardProjection.PreTask);
        Assert.False(rootTask.CardProjection.PreTaskTruncated);
        var rootCard = await TaskOf(host, "m1").GetCardAsync();
        Assert.Equal(rootTask.CardProjection.DescPreview, rootCard.DescPreview);
        Assert.Single(rootTask.CommandResults);
        Assert.Contains(rootTask.CommandResults.Keys, k => k == "cmd-root-1");
        var rootEnvelope = Assert.Single(rootTask.Outbox);
        AssertValidEnvelope(rootEnvelope);
        Assert.Equal("task.created", rootEnvelope.EventType);
        Assert.Equal("team/team1/task/m1", rootEnvelope.SourceGrainKey);
        Assert.Equal("task:m1", rootEnvelope.StreamId);
        Assert.Equal(1UL, rootEnvelope.LocalSeq);
        Assert.Equal("system", rootEnvelope.ActorKind);
        Assert.Equal("system", rootEnvelope.ActorSessionId);
        Assert.Null(rootEnvelope.ActorMemberId);
        Assert.Equal("cmd-root-1", rootEnvelope.CommandId);
        Assert.True(rootEnvelope.OccurredAtMs > 0);
        using (var payload = JsonDocument.Parse(rootEnvelope.PayloadJson))
        {
            var p = payload.RootElement;
            Assert.Equal("m1", p.GetProperty("taskId").GetString());
            Assert.Equal(JsonValueKind.Null, p.GetProperty("parentId").ValueKind);
            Assert.Equal("Root Scenario", p.GetProperty("titleShort").GetString());
            Assert.Equal("scenario", p.GetProperty("kind").GetString());
            Assert.Equal(0, p.GetProperty("order").GetInt32());
            Assert.Equal(3, p.GetProperty("weight").GetInt32());
            Assert.Equal("todo", p.GetProperty("status").GetString());
            Assert.Equal("development", p.GetProperty("stage").GetString());
            Assert.Equal("scenario", p.GetProperty("flow").GetString());
            Assert.Equal("agent-1", p.GetProperty("owner").GetString());
        }
        Assert.DoesNotContain("A brief", rootEnvelope.PayloadJson);
        Assert.DoesNotContain(secretBody, rootEnvelope.PayloadJson);
        Assert.Equal(2UL, rootTask.NextLocalSeq);
        Assert.Equal(1UL, rootTask.OutboxGeneration);
        Assert.Equal(OutboxCanonicalizer.EnvelopeBytes(rootEnvelope), rootTask.OutboxBytes);
        Assert.Empty(rootTask.RecentAckedBatches);
        var board1 = await board.GetBoardAsync();
        var node = board1.Nodes["m1"];
        Assert.Equal("Root Scenario", node.TitleShort);
        Assert.Equal("scenario", node.Kind);
        Assert.Equal(3, node.Weight);
        Assert.Equal("todo", node.StatusShort);
        Assert.Equal("development", node.StageShort);
        Assert.Equal("scenario", node.FlowShort);
        Assert.Equal("agent-1", node.Agent);
        Assert.Equal("m1", node.RootId);
        Assert.Null(node.ParentId);
        Assert.Equal(0, node.SiblingRank);
        Assert.Equal(1, node.TaskRev);
        Assert.Equal(new[] { "m1" }, board1.RootIds);
        Assert.Equal(1, board1.RootIdSeq);
        Assert.Equal(1, board1.IdSeq["/"]);
        Assert.Equal(1, board1.TreeRev);
        Assert.Equal(1, board1.ParentProgress["/"].ChildrenCount);
        Assert.Equal(1, board1.ParentProgress["/"].ActiveChildren);
        Assert.Equal(3, board1.ParentProgress["/"].TotalWeight);
        Assert.Equal(1, board1.Summary.TotalNodes);
        Assert.Equal(1, board1.Summary.ActiveNodes);
        Assert.Equal(1, board1.Summary.ContainerNodes);
        Assert.Equal(3, board1.Summary.TotalWeight);
        Assert.Empty(board1.Outbox);
        Assert.Equal(0UL, board1.OutboxGeneration);
        Assert.Equal(1UL, board1.NextLocalSeq);
        Assert.Contains("cmd-root-1", board1.CommandResults.Keys);

        var child = await board.CreateTaskAsync(new TaskCreateRequest
        {
            CommandId = "cmd-child-1", ParentId = "m1", Title = "Child Module", Kind = "module", Weight = 4, Status = "inprocess", Detail = "child detail",
            Blocked = true, BlockReason = "waiting on owner", BlockedBy = "leader-1", WaitFor = new List<string> { "user" }, PreTask = new List<string> { "m0.1" },
        });
        Assert.Equal("m1.1", child.TaskId);
        Assert.Equal("m1", child.ParentId);
        Assert.Equal(0, child.SiblingRank);
        Assert.Equal(2, child.TreeRev);
        var childTask = await TaskOf(host, "m1.1").GetAsync();
        Assert.Equal("module", childTask.Kind);
        Assert.Equal(4, childTask.Weight);
        Assert.Equal("common", childTask.Flow);
        Assert.Equal("container", childTask.Stage);
        Assert.Equal("inprocess", childTask.Status);
        Assert.True(childTask.Blocked);
        Assert.Equal("waiting on owner", childTask.BlockReason);
        Assert.Equal("leader-1", childTask.BlockedBy);
        Assert.Equal(new[] { "user" }, childTask.WaitFor);
        Assert.Equal(new[] { "m0.1" }, childTask.PreTask);
        Assert.True(childTask.CardProjection.Blocked);
        Assert.Equal(1, childTask.CardProjection.WaitForCount);
        Assert.Equal(1, childTask.CardProjection.PreTaskCount);
        Assert.Equal(new[] { "user" }, childTask.CardProjection.WaitFor);
        Assert.Equal("leader-1", childTask.CardProjection.BlockedBy);
        Assert.Equal(new[] { "m0.1" }, childTask.CardProjection.PreTask);
        Assert.False(childTask.CardProjection.PreTaskTruncated);
        var childEnvelope = Assert.Single(childTask.Outbox);
        AssertValidEnvelope(childEnvelope);
        Assert.Equal("task.created", childEnvelope.EventType);
        Assert.Equal("team/team1/task/m1.1", childEnvelope.SourceGrainKey);
        Assert.Equal("task:m1.1", childEnvelope.StreamId);
        Assert.Equal(1UL, childEnvelope.LocalSeq);
        using (var childPayload = JsonDocument.Parse(childEnvelope.PayloadJson))
        {
            Assert.Equal("m1", childPayload.RootElement.GetProperty("parentId").GetString());
            Assert.Equal("Child Module", childPayload.RootElement.GetProperty("titleShort").GetString());
            Assert.Equal(0, childPayload.RootElement.GetProperty("order").GetInt32());
            Assert.Equal("inprocess", childPayload.RootElement.GetProperty("status").GetString());
        }
        var board2 = await board.GetBoardAsync();
        Assert.Equal("m1", board2.Nodes["m1.1"].RootId);
        Assert.Equal("m1", board2.Nodes["m1.1"].ParentId);
        Assert.Equal("container", board2.Nodes["m1.1"].StageShort);
        Assert.Equal(1, board2.ParentProgress["m1"].ChildrenCount);
        Assert.Equal(1, board2.ParentProgress["m1"].ActiveChildren);
        Assert.Equal(1, board2.ParentProgress["m1"].BlockedChildren);
        Assert.Equal(1, board2.ParentProgress["m1"].InProcessChildren);
        Assert.Equal(4, board2.ParentProgress["m1"].TotalWeight);
        Assert.Equal(2, board2.Summary.TotalNodes);
        Assert.Equal(2, board2.Summary.ActiveNodes);
        Assert.Equal(1, board2.Summary.BlockedNodes);
        Assert.Equal(2, board2.Summary.ContainerNodes);
        Assert.Equal(7, board2.Summary.TotalWeight);

        var grand = await board.CreateTaskAsync(new TaskCreateRequest
        {
            CommandId = "cmd-child-2", ParentId = "m1", Title = "Done Child", Kind = "impl", Weight = 5, Status = "completed", Brief = "Completed brief", Detail = secretBody,
        });
        Assert.Equal("m1.2", grand.TaskId);
        Assert.Equal(1, grand.SiblingRank);
        Assert.Equal(3, grand.TreeRev);
        var grandTask = await TaskOf(host, "m1.2").GetAsync();
        Assert.Equal("impl", grandTask.Kind);
        Assert.Equal("imp", grandTask.Flow);
        Assert.Equal("development", grandTask.Stage);
        Assert.Equal("completed", grandTask.Status);
        Assert.True(grandTask.DoneAtMs.HasValue);
        Assert.Equal("Completed brief", grandTask.CardProjection.DescPreview);
        var board3 = await board.GetBoardAsync();
        Assert.Equal(new[] { "m1.1", "m1.2" }, board3.ChildrenOrder["m1"]);
        Assert.Equal(2, board3.ParentProgress["m1"].ChildrenCount);
        Assert.Equal(2, board3.ParentProgress["m1"].ActiveChildren);
        Assert.Equal(1, board3.ParentProgress["m1"].DoneChildren);
        Assert.Equal(1, board3.ParentProgress["m1"].InProcessChildren);
        Assert.Equal(1, board3.ParentProgress["m1"].BlockedChildren);
        Assert.Equal(9, board3.ParentProgress["m1"].TotalWeight);
        Assert.Equal(5, board3.ParentProgress["m1"].DoneWeight);
        Assert.Equal(3, board3.Summary.TotalNodes);
        Assert.Equal(1, board3.Summary.DoneNodes);
        Assert.Equal(5, board3.Summary.DoneWeight);
        Assert.Equal(12, board3.Summary.TotalWeight);

        var tree = await board.GetTreeSkeletonAsync(new TreeQuery { Depth = 2, Limit = 100 });
        Assert.Equal(new[] { "m1", "m1.1", "m1.2" }, tree.Nodes.Select(n => n.TaskId).ToArray());
        Assert.Equal(new[] { 1, 2, 2 }, tree.Nodes.Select(n => n.Depth).ToArray());
        Assert.Equal(2, tree.Nodes[0].ChildCount);
        Assert.Equal(3, tree.TotalVisible);
        var treeJson = JsonSerializer.Serialize(tree);
        Assert.DoesNotContain(secretBody, treeJson);
        Assert.DoesNotContain("Completed brief", treeJson);
        var boardJson = JsonSerializer.Serialize(board3);
        Assert.DoesNotContain(secretBody, boardJson);
    }

    [Fact]
    public async Task Concurrent_root_and_child_creates_never_duplicate_ids_or_sequence()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        var root = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "cmd-root", ParentId = null, Title = "Root", Kind = "scenario", Weight = 2 });
        Assert.Equal("m1", root.TaskId);
        var childTasks = Enumerable.Range(0, 12).Select(i => board.CreateTaskAsync(new TaskCreateRequest
        {
            CommandId = $"cmd-child-{i}", ParentId = "m1", Title = $"Child {i}", Kind = "impl", Weight = 2,
        })).ToArray();
        var children = await Task.WhenAll(childTasks);
        var ids = children.Select(c => c.TaskId).ToArray();
        Assert.Equal(12, ids.Distinct().Count());
        Assert.Equal(Enumerable.Range(1, 12).Select(i => $"m1.{i}").OrderBy(x => x, StringComparer.Ordinal), ids.OrderBy(x => x, StringComparer.Ordinal));
        Assert.All(children, c => Assert.Equal("m1", c.ParentId));
        Assert.Equal(13, children.Max(c => c.TreeRev));
        var state = await board.GetBoardAsync();
        Assert.Equal(13, state.Nodes.Count);
        Assert.Equal(12, state.ChildrenOrder["m1"].Count);
        Assert.Equal(12, state.ChildrenOrder["m1"].Distinct().Count());
        Assert.Equal(Enumerable.Range(0, 12).ToArray(), state.ChildrenOrder["m1"].Select(id => state.Nodes[id].SiblingRank).OrderBy(x => x).ToArray());
        Assert.Equal(12, state.IdSeq["m1"]);
        Assert.Equal(12, state.ParentProgress["m1"].ChildrenCount);
        Assert.Equal(13, state.Summary.TotalNodes);

        var rootTasks = Enumerable.Range(0, 8).Select(i => board.CreateTaskAsync(new TaskCreateRequest
        {
            CommandId = $"cmd-root-{i}", ParentId = null, Title = $"Root {i}", Kind = "scenario", Weight = 2,
        })).ToArray();
        var roots = await Task.WhenAll(rootTasks);
        var rootIds = roots.Select(r => r.TaskId).ToArray();
        Assert.Equal(8, rootIds.Distinct().Count());
        Assert.Equal(Enumerable.Range(2, 8).Select(i => $"m{i}").OrderBy(x => x, StringComparer.Ordinal), rootIds.OrderBy(x => x, StringComparer.Ordinal));
        var final = await board.GetBoardAsync();
        Assert.Equal(9, final.RootIds.Count);
        Assert.Equal(9, final.RootIds.Distinct().Count());
        Assert.Equal(9, final.RootIdSeq);
        Assert.Equal(9, final.IdSeq["/"]);
        Assert.Equal(21, final.Nodes.Count);
        Assert.Equal(21, final.TreeRev);
        Assert.Equal(9, final.ParentProgress["/"].ChildrenCount);
        Assert.Equal(21, final.Summary.TotalNodes);
        var concurrentDirectory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
        var discovered = await concurrentDirectory.ScanAsync(256);
        Assert.Contains(discovered, e => e.SourceGrainKey == "team/team1/board" && e.StreamId == "board");
        foreach (var taskId in final.Nodes.Keys)
        {
            Assert.Contains(discovered, e => e.SourceGrainKey == TeamKeys.TaskKey("team1", taskId) && e.StreamId == $"task:{taskId}");
        }
    }

    [Fact]
    public async Task Move_validates_cycle_parent_order_and_updates_root_progress()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c1", Title = "Root A", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c2", ParentId = "m1", Title = "Module A", Kind = "module", Weight = 4 });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c3", ParentId = "m1.1", Title = "Leaf A", Kind = "impl", Weight = 5, Status = "completed" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c4", ParentId = "m1", Title = "Desc Container", Kind = "module", Weight = 2 });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c5", Title = "Root B", Kind = "scenario", Weight = 3 });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c6", ParentId = "m2", Title = "Module B", Kind = "module", Weight = 2 });

        await AssertBoardCodeAsync(() => board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bad-child-1", ParentId = "m1.1.1", Title = "Under Leaf", Kind = "impl" }), "parent_not_container");
        await AssertBoardCodeAsync(() => board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bad-child-2", ParentId = "m9.9", Title = "Under Ghost", Kind = "impl" }), "parent_not_found");
        await AssertBoardCodeAsync(() => board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bad-child-3", ParentId = "m1", Title = "Under Ghost 2", Kind = "impl", ExpectedTreeRev = 1 }), "tree_rev_conflict");
        var before = await board.GetBoardAsync();
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-cycle-1", TaskId = "m1", ParentId = "m1.2" }), "cycle_detected");
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-cycle-2", TaskId = "m1", ParentId = "m1.1" }), "cycle_detected");
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-cycle-3", TaskId = "m1", ParentId = "m1" }), "cycle_detected");
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-container", TaskId = "m1.1", ParentId = "m1.1.1" }), "parent_not_container");
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-missing-parent", TaskId = "m1", ParentId = "m9.9" }), "parent_not_found");
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-missing-task", TaskId = "m9.8", ParentId = "m2" }), "task_not_found");
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-order-both", TaskId = "m2", BeforeId = "m1", AfterId = "m1" }), "invalid_order");
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-order-sib", TaskId = "m2", BeforeId = "m1.1" }), "invalid_order");
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-order-self", TaskId = "m2", BeforeId = "m2" }), "invalid_order");
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-order-index", TaskId = "m2", Index = 99 }), "invalid_order");
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-cas", TaskId = "m2", ParentId = "m1", ExpectedTreeRev = before.TreeRev - 1 }), "tree_rev_conflict");
        var afterInvalid = await board.GetBoardAsync();
        Assert.Equal(before.TreeRev, afterInvalid.TreeRev);
        Assert.Equal(before.RootIds, afterInvalid.RootIds);
        Assert.Equal(before.Summary.TotalNodes, afterInvalid.Summary.TotalNodes);
        Assert.Empty(afterInvalid.Outbox);
        Assert.Equal(0UL, afterInvalid.OutboxGeneration);
        Assert.False(afterInvalid.CommandResults.ContainsKey("mv-cycle-1"));

        var movedRoot = await board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-root-reorder", TaskId = "m2", BeforeId = "m1", ExpectedTreeRev = afterInvalid.TreeRev });
        Assert.Equal("m2", movedRoot.TaskId);
        Assert.Null(movedRoot.ParentId);
        Assert.Equal(0, movedRoot.SiblingRank);
        Assert.Equal(before.TreeRev + 1, movedRoot.TreeRev);
        var reordered = await board.GetBoardAsync();
        Assert.Equal(new[] { "m2", "m1" }, reordered.RootIds);
        Assert.Equal(0, reordered.Nodes["m2"].SiblingRank);
        Assert.Equal(1, reordered.Nodes["m1"].SiblingRank);
        var movedEnvelope = Assert.Single(reordered.Outbox);
        AssertValidEnvelope(movedEnvelope);
        Assert.Equal("task.moved", movedEnvelope.EventType);
        Assert.Equal("team/team1/board", movedEnvelope.SourceGrainKey);
        Assert.Equal("board", movedEnvelope.StreamId);
        Assert.Equal("mv-root-reorder", movedEnvelope.CommandId);
        using (var movedPayload = JsonDocument.Parse(movedEnvelope.PayloadJson))
        {
            Assert.Equal("m2", movedPayload.RootElement.GetProperty("taskId").GetString());
            Assert.Equal(JsonValueKind.Null, movedPayload.RootElement.GetProperty("parentId").ValueKind);
            Assert.Equal(JsonValueKind.Null, movedPayload.RootElement.GetProperty("oldParentId").ValueKind);
            Assert.Equal(0, movedPayload.RootElement.GetProperty("order").GetInt32());
            Assert.Equal(1, movedPayload.RootElement.GetProperty("oldOrder").GetInt32());
        }
        Assert.Equal(1UL, reordered.OutboxGeneration);
        Assert.Equal(2UL, reordered.NextLocalSeq);
        Assert.Equal(OutboxCanonicalizer.EnvelopeBytes(movedEnvelope), reordered.OutboxBytes);
        var taskBefore = await TaskOf(host, "m1.1").GetAsync();

        var reparent = await board.MoveTaskAsync(new MoveTaskRequest { CommandId = "mv-reparent", TaskId = "m1.1", ParentId = "m2", Index = 0, ExpectedTreeRev = reordered.TreeRev });
        Assert.Equal("m2", reparent.ParentId);
        Assert.Equal(0, reparent.SiblingRank);
        Assert.Equal(reordered.TreeRev + 1, reparent.TreeRev);
        var afterReparent = await board.GetBoardAsync();
        Assert.Equal("m2", afterReparent.Nodes["m1.1"].RootId);
        Assert.Equal("m2", afterReparent.Nodes["m1.1.1"].RootId);
        Assert.DoesNotContain("m1.1", afterReparent.ChildrenOrder["m1"]);
        Assert.Equal(new[] { "m1.1", "m2.1" }, afterReparent.ChildrenOrder["m2"]);
        Assert.Equal(0, afterReparent.Nodes["m1.1"].SiblingRank);
        Assert.Equal(1, afterReparent.Nodes["m2.1"].SiblingRank);
        Assert.Equal(1, afterReparent.ParentProgress["m1"].ChildrenCount);
        Assert.Equal(2, afterReparent.ParentProgress["m2"].ChildrenCount);
        Assert.Equal(6, afterReparent.ParentProgress["m2"].TotalWeight);
        Assert.Equal(2, afterReparent.Outbox.Count);
        Assert.Equal(new[] { "task.moved", "task.reparented" }, afterReparent.Outbox.Select(e => e.EventType).ToArray());
        var reparentEnvelope = afterReparent.Outbox[1];
        AssertValidEnvelope(reparentEnvelope);
        using (var reparentPayload = JsonDocument.Parse(reparentEnvelope.PayloadJson))
        {
            Assert.Equal("m1.1", reparentPayload.RootElement.GetProperty("taskId").GetString());
            Assert.Equal("m2", reparentPayload.RootElement.GetProperty("parentId").GetString());
            Assert.Equal("m1", reparentPayload.RootElement.GetProperty("oldParentId").GetString());
            Assert.Equal(0, reparentPayload.RootElement.GetProperty("order").GetInt32());
            Assert.Equal(0, reparentPayload.RootElement.GetProperty("oldOrder").GetInt32());
        }
        Assert.Equal(2UL, afterReparent.OutboxGeneration);
        Assert.Equal(3UL, afterReparent.NextLocalSeq);
        var taskAfter = await TaskOf(host, "m1.1").GetAsync();
        Assert.Equal(taskBefore.Rev, taskAfter.Rev);
        Assert.Equal(taskBefore.Title, taskAfter.Title);

        var tree = await board.GetTreeSkeletonAsync(new TreeQuery { Depth = 3, Limit = 100 });
        Assert.Equal(new[] { "m2", "m1.1", "m1.1.1", "m2.1", "m1", "m1.2" }, tree.Nodes.Select(n => n.TaskId).ToArray());
        Assert.Equal(new[] { 1, 2, 3, 2, 1, 2 }, tree.Nodes.Select(n => n.Depth).ToArray());
        Assert.Equal("m2", tree.Nodes[1].ParentId);
    }

    [Fact]
    public async Task Task_patch_cow_cas_idempotency_clears_and_card_preview_bounds()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c-root", Title = "Patch Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "c-task", ParentId = "m1", Title = "Original", Kind = "impl", Weight = 2, Brief = "old brief", Detail = "old detail" });
        var grain = TaskOf(host, "m1.1");
        var due = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 120000;
        var longBrief = new string('界', 170) + " trailing";
        var patch = new TaskFieldPatchRequest
        {
            CommandId = "patch-1", TaskId = "m1.1", ExpectedRev = 1, Title = " Updated  Title ", Brief = longBrief, Detail = "new detail", DetailRef = "ref/new",
            Weight = 5, Agent = "agent-x", OwnerMemberId = "member-x", OwnerSessionId = "sess-x", Blocked = true, BlockReason = "needs input", BlockedBy = "leader-x",
            WaitFor = new List<string> { "leader", "user" }, PreTask = new List<string> { "m1.1.0" }, DelayedUntilMs = due, Mailbox = true, Refs = new List<string> { "r/1", "r/2" },
        };
        var update = await grain.UpdateTaskFieldsAsync(patch);
        Assert.Equal("m1.1", update.TaskId);
        Assert.Equal(2, update.Rev);
        Assert.False(update.Replayed);
        var task = await grain.GetAsync();
        Assert.Equal("Updated  Title", task.Title);
        Assert.Equal(longBrief, task.Brief);
        Assert.Equal("new detail", task.Detail);
        Assert.Equal("ref/new", task.DetailRef);
        Assert.Equal(5, task.Weight);
        Assert.Equal("agent-x", task.Agent);
        Assert.Equal("member-x", task.OwnerMemberId);
        Assert.Equal("sess-x", task.OwnerSessionId);
        Assert.True(task.Blocked);
        Assert.Equal("needs input", task.BlockReason);
        Assert.Equal("leader-x", task.BlockedBy);
        Assert.Equal(new[] { "leader", "user" }, task.WaitFor);
        Assert.Equal(new[] { "m1.1.0" }, task.PreTask);
        Assert.Equal(due, task.DelayedUntilMs);
        Assert.True(task.Mailbox);
        Assert.Equal(new[] { "r/1", "r/2" }, task.Refs);
        Assert.Equal(2, task.Rev);
        Assert.True(task.CardProjection.DescPreviewTruncated);
        Assert.True(BoardTaskValidation.CountRunes(task.CardProjection.DescPreview) <= 160);
        Assert.True(Encoding.UTF8.GetByteCount(task.CardProjection.DescPreview) <= 512);
        Assert.Equal(2, task.CardProjection.RefsCount);
        Assert.Equal(2, task.CardProjection.WaitForCount);
        Assert.Equal(1, task.CardProjection.PreTaskCount);
        Assert.Equal(new[] { "leader", "user" }, task.CardProjection.WaitFor);
        Assert.Equal("leader-x", task.CardProjection.BlockedBy);
        Assert.Equal(new[] { "m1.1.0" }, task.CardProjection.PreTask);
        Assert.False(task.CardProjection.PreTaskTruncated);
        Assert.Contains(task.Outbox, e => e.EventType == "task.field.changed");
        Assert.DoesNotContain(task.Outbox, e => e.EventType is "task.blocked" or "task.unblocked");
        Assert.All(task.Outbox, AssertValidEnvelope);
        Assert.DoesNotContain(task.Outbox, e => e.EventType.StartsWith("board.node.", StringComparison.Ordinal));
        Assert.DoesNotContain(task.Outbox, e => e.PayloadJson.Contains(longBrief, StringComparison.Ordinal));
        var changedEnvelope = task.Outbox.First(e => e.EventType == "task.field.changed");
        using (var changedPayload = JsonDocument.Parse(changedEnvelope.PayloadJson))
        {
            Assert.Equal("m1.1", changedPayload.RootElement.GetProperty("taskId").GetString());
            Assert.True(changedPayload.RootElement.TryGetProperty("changed", out var changedObj));
            Assert.True(changedObj.TryGetProperty("field", out _));
            Assert.True(changedObj.TryGetProperty("valuePreview", out _));
        }
        var outboxAfterFirst = task.Outbox.Count;

        var replay = await grain.UpdateTaskFieldsAsync(patch);
        Assert.True(replay.Replayed);
        Assert.Equal(2, replay.Rev);
        Assert.Equal(update.UpdatedAtMs, replay.UpdatedAtMs);
        var afterReplay = await grain.GetAsync();
        Assert.Equal(2, afterReplay.Rev);
        Assert.Equal(outboxAfterFirst, afterReplay.Outbox.Count);

        await AssertBoardCodeAsync(() => grain.UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "patch-1", TaskId = "m1.1", ExpectedRev = 1, Weight = 3 }), "idempotency_conflict");
        await AssertBoardCodeAsync(() => grain.UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "patch-stale", TaskId = "m1.1", ExpectedRev = 1, Weight = 3 }), "rev_conflict");
        foreach (var (bad, code) in new (TaskFieldPatchRequest Req, string Code)[]
        {
            (new TaskFieldPatchRequest { CommandId = "bad-weight", TaskId = "m1.1", Weight = 9 }, "invalid_weight"),
            (new TaskFieldPatchRequest { CommandId = "bad-refs", TaskId = "m1.1", Refs = new List<string> { "bad\u0001ref" } }, "invalid_refs"),
            (new TaskFieldPatchRequest { CommandId = "bad-title", TaskId = "m1.1", Title = "  " }, "invalid_title"),
            (new TaskFieldPatchRequest { CommandId = "bad-delay", TaskId = "m1.1", DelayedUntilMs = 0 }, "invalid_delayed_until"),
            (new TaskFieldPatchRequest { CommandId = "bad-clear-delay", TaskId = "m1.1", ClearDelayedUntil = true, DelayedUntilMs = 12345 }, "invalid_field_patch"),
            (new TaskFieldPatchRequest { CommandId = "bad-block", TaskId = "m1.1", Blocked = false, BlockReason = "conflict" }, "invalid_field_patch"),
        })
        {
            await AssertBoardCodeAsync(() => grain.UpdateTaskFieldsAsync(bad), code);
            var unchanged = await grain.GetAsync();
            Assert.Equal(2, unchanged.Rev);
            Assert.Equal("Updated  Title", unchanged.Title);
            Assert.Equal(5, unchanged.Weight);
            Assert.Equal(outboxAfterFirst, unchanged.Outbox.Count);
            Assert.Equal(2, unchanged.CommandResults.Count);
        }

        var cleared = await grain.UpdateTaskFieldsAsync(new TaskFieldPatchRequest
        {
            CommandId = "patch-clear", TaskId = "m1.1", ExpectedRev = 2, Brief = "", Blocked = false, ClearDelayedUntil = true, Mailbox = false, Agent = "", OwnerMemberId = "", OwnerSessionId = "", Refs = new List<string>(),
        });
        Assert.Equal(3, cleared.Rev);
        var afterClear = await grain.GetAsync();
        Assert.Equal("", afterClear.Brief);
        Assert.False(afterClear.Blocked);
        Assert.Null(afterClear.BlockReason);
        Assert.Null(afterClear.BlockedBy);
        Assert.Empty(afterClear.WaitFor);
        Assert.Empty(afterClear.PreTask);
        Assert.Null(afterClear.DelayedUntilMs);
        Assert.False(afterClear.Mailbox);
        Assert.Null(afterClear.Agent);
        Assert.Null(afterClear.OwnerMemberId);
        Assert.Null(afterClear.OwnerSessionId);
        Assert.Empty(afterClear.Refs);
        Assert.Equal("new detail", afterClear.CardProjection.DescPreview);
        Assert.Equal(0, afterClear.CardProjection.RefsCount);
        Assert.Empty(afterClear.CardProjection.WaitFor);
        Assert.Null(afterClear.CardProjection.BlockedBy);
        Assert.Empty(afterClear.CardProjection.PreTask);
        Assert.Equal(3, afterClear.CardProjection.Rev);
        Assert.DoesNotContain(afterClear.Outbox, e => e.EventType is "task.blocked" or "task.unblocked");
        Assert.All(afterClear.Outbox, AssertValidEnvelope);

        var ghost = host.Grains.GetGrain<ITaskGrain>(TeamKeys.TaskKey("team1", "m9.9"));
        await AssertBoardCodeAsync(() => ghost.UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "ghost-patch", TaskId = "m9.9", Title = "Ghost" }), "task_not_found");
        var ghostState = await ghost.GetAsync();
        Assert.True(string.IsNullOrEmpty(ghostState.TaskId));
        Assert.Equal(0, ghostState.Rev);
    }

    [Fact]
    public async Task Create_rollback_and_in_doubt_safe_retry_or_move_replay_is_idempotent()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        var ghost = TaskOf(host, "m1.1");
        await ghost.InitializeAsync("Ghost Existing");
        var firstReq = new TaskCreateRequest { CommandId = "create-first", Title = "First Root", Kind = "scenario", Weight = 2 };
        var first = await board.CreateTaskAsync(firstReq);
        Assert.Equal("m1", first.TaskId);
        var before = await board.GetBoardAsync();
        var failureRequest = new TaskCreateRequest { CommandId = "create-rollback", ParentId = "m1", Title = "Must Roll Back", Kind = "impl", Weight = 2 };
        await AssertBoardCodeAsync(() => board.CreateTaskAsync(failureRequest), "task_exists");
        var after = await board.GetBoardAsync();
        Assert.Equal(before.RootIds, after.RootIds);
        Assert.Equal(before.Nodes.Keys.OrderBy(k => k, StringComparer.Ordinal), after.Nodes.Keys.OrderBy(k => k, StringComparer.Ordinal));
        Assert.Equal(1, after.IdSeq["/"]);
        Assert.Equal(before.TreeRev, after.TreeRev);
        Assert.Equal(1, after.RootIdSeq);
        Assert.True(!after.IdSeq.ContainsKey("m1") || after.IdSeq["m1"] == 0);
        Assert.Empty(after.ChildrenOrder["m1"]);
        Assert.Equal(before.TreeRev, after.Nodes["m1"].TaskRev);
        Assert.Equal(before.Summary.TotalNodes, after.Summary.TotalNodes);
        Assert.True(!after.ParentProgress.ContainsKey("m1") || after.ParentProgress["m1"].ChildrenCount == 0);
        Assert.Equal(before.Outbox.Count, after.Outbox.Count);
        Assert.False(after.CommandResults.ContainsKey("create-rollback"));
        Assert.True(after.CommandResults.ContainsKey("create-first"));
        var ghostState = await ghost.GetAsync();
        Assert.Equal("Ghost Existing", ghostState.Title);
        Assert.Equal(1, ghostState.Rev);

        var retryFirst = await board.CreateTaskAsync(firstReq);
        Assert.True(retryFirst.Replayed);
        Assert.Equal("m1", retryFirst.TaskId);
        Assert.Equal(first.TreeRev, retryFirst.TreeRev);
        await AssertBoardCodeAsync(() => board.CreateTaskAsync(new TaskCreateRequest { CommandId = "create-first", Title = "Different Payload", Kind = "scenario" }), "idempotency_conflict");
        var afterRetry = await board.GetBoardAsync();
        Assert.Single(afterRetry.RootIds);
        Assert.Equal(before.TreeRev, afterRetry.TreeRev);
        Assert.Equal(before.Outbox.Count, afterRetry.Outbox.Count);

        var second = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "create-second", Title = "Second Root", Kind = "scenario", Weight = 3 });
        Assert.Equal("m2", second.TaskId);
        var child = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "create-child", ParentId = "m2", Title = "Child", Kind = "impl", Weight = 2 });
        Assert.Equal("m2.1", child.TaskId);
        var moveReq = new MoveTaskRequest { CommandId = "move-idem", TaskId = "m2", BeforeId = "m1", ExpectedTreeRev = child.TreeRev };
        var moved = await board.MoveTaskAsync(moveReq);
        Assert.False(moved.Replayed);
        var afterMove = await board.GetBoardAsync();
        Assert.Equal(new[] { "m2", "m1" }, afterMove.RootIds);
        Assert.Contains("task.moved", afterMove.Outbox.Select(e => e.EventType));
        var movedRetry = await board.MoveTaskAsync(moveReq);
        Assert.True(movedRetry.Replayed);
        Assert.Equal(moved.TreeRev, movedRetry.TreeRev);
        Assert.Equal("m2", movedRetry.TaskId);
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "move-idem", TaskId = "m2", AfterId = "m1", ExpectedTreeRev = child.TreeRev }), "idempotency_conflict");
        var afterMoveRetry = await board.GetBoardAsync();
        Assert.Equal(afterMove.TreeRev, afterMoveRetry.TreeRev);
        Assert.Equal(afterMove.Outbox.Count, afterMoveRetry.Outbox.Count);
        Assert.Equal(new[] { "m2", "m1" }, afterMoveRetry.RootIds);
    }

    [Fact]
    public async Task Tree_query_depth_cursor_filters_and_purity()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        const string secret = "TREE_SHOULD_NOT_INCLUDE_BODY_55a1";
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "t1", Title = "Root Tree", Kind = "scenario", Detail = secret });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "t2", ParentId = "m1", Title = "Module Tree", Kind = "module", Detail = secret });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "t3", ParentId = "m1.1", Title = "Leaf Tree", Kind = "impl", Detail = secret });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "t4", ParentId = "m1", Title = "Second Child", Kind = "impl", Detail = secret });
        var boardState = await board.GetBoardAsync();
        Assert.Equal(4, boardState.TreeRev);

        var d1 = await board.GetTreeSkeletonAsync(new TreeQuery { Depth = 1, Limit = 100 });
        Assert.Equal(new[] { "m1" }, d1.Nodes.Select(n => n.TaskId).ToArray());
        Assert.Equal(1, d1.TotalVisible);
        Assert.False(d1.HasMore);
        Assert.Equal(2, d1.Nodes[0].ChildCount);
        var d2 = await board.GetTreeSkeletonAsync(new TreeQuery { Depth = 2, Limit = 100 });
        Assert.Equal(new[] { "m1", "m1.1", "m1.2" }, d2.Nodes.Select(n => n.TaskId).ToArray());
        Assert.Equal(new[] { 1, 2, 2 }, d2.Nodes.Select(n => n.Depth).ToArray());
        var d3 = await board.GetTreeSkeletonAsync(new TreeQuery { Depth = 3, Limit = 100 });
        Assert.Equal(new[] { "m1", "m1.1", "m1.1.1", "m1.2" }, d3.Nodes.Select(n => n.TaskId).ToArray());
        Assert.Equal(4, d3.TotalVisible);
        var page1 = await board.GetTreeSkeletonAsync(new TreeQuery { Depth = 3, Limit = 2 });
        Assert.Equal(new[] { "m1", "m1.1" }, page1.Nodes.Select(n => n.TaskId).ToArray());
        Assert.True(page1.HasMore);
        Assert.True(page1.Truncated);
        Assert.Equal(2, page1.OmittedCount);
        Assert.Equal(4, page1.TotalVisible);
        Assert.NotNull(page1.NextCursor);
        var page2 = await board.GetTreeSkeletonAsync(new TreeQuery { Depth = 3, Limit = 2, Cursor = page1.NextCursor });
        Assert.Equal(new[] { "m1.1.1", "m1.2" }, page2.Nodes.Select(n => n.TaskId).ToArray());
        Assert.False(page2.HasMore);
        Assert.Equal(0, page2.OmittedCount);
        Assert.Null(page2.NextCursor);
        var subtree = await board.GetTreeSkeletonAsync(new TreeQuery { RootTaskId = "m1.1", Depth = 2, Limit = 100 });
        Assert.Equal(new[] { "m1.1", "m1.1.1" }, subtree.Nodes.Select(n => n.TaskId).ToArray());
        Assert.Equal(new[] { 1, 2 }, subtree.Nodes.Select(n => n.Depth).ToArray());
        Assert.Equal(2, subtree.TotalVisible);
        var treeJson = JsonSerializer.Serialize(d3);
        Assert.DoesNotContain(secret, treeJson);

        await AssertBoardCodeAsync(() => board.GetTreeSkeletonAsync(new TreeQuery { Depth = 0, Limit = 100 }), "invalid_tree_query");
        await AssertBoardCodeAsync(() => board.GetTreeSkeletonAsync(new TreeQuery { Depth = 9, Limit = 100 }), "invalid_tree_query");
        await AssertBoardCodeAsync(() => board.GetTreeSkeletonAsync(new TreeQuery { Depth = 2, Limit = 0 }), "invalid_tree_query");
        await AssertBoardCodeAsync(() => board.GetTreeSkeletonAsync(new TreeQuery { Depth = 2, Limit = 1001 }), "invalid_tree_query");
        await AssertBoardCodeAsync(() => board.GetTreeSkeletonAsync(new TreeQuery { Cursor = "not-a-cursor", Depth = 3, Limit = 2 }), "cursor_invalid");
        await AssertBoardCodeAsync(() => board.GetTreeSkeletonAsync(new TreeQuery { RootTaskId = "m9.9", Depth = 2, Limit = 100 }), "task_not_found");
        await board.MoveTaskAsync(new MoveTaskRequest { CommandId = "tree-move", TaskId = "m1.2", ParentId = "m1.1" });
        var afterMove = await board.GetBoardAsync();
        Assert.Equal(5, afterMove.TreeRev);
        await AssertBoardCodeAsync(() => board.GetTreeSkeletonAsync(new TreeQuery { Depth = 3, Limit = 2, Cursor = page1.NextCursor }), "cursor_stale");
        var movedSubtree = await board.GetTreeSkeletonAsync(new TreeQuery { RootTaskId = "m1.1", Depth = 3, Limit = 100 });
        Assert.Equal(new[] { "m1.1", "m1.1.1", "m1.2" }, movedSubtree.Nodes.Select(n => n.TaskId).ToArray());
    }

    [Fact]
    public async Task Ten_thousand_node_skeleton_paginates_without_task_bodies_or_task_grain_loads()
    {
        var state = new BoardState { TeamId = "team1", TreeRev = 42, StateVersion = 2 };
        var rootIds = new List<string>();
        var nodes = new Dictionary<string, BoardNode>(StringComparer.Ordinal);
        var childrenOrder = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        for (var r = 1; r <= 10; r++)
        {
            var rootId = $"m{r}";
            rootIds.Add(rootId);
            nodes[rootId] = new BoardNode
            {
                TaskId = rootId, ParentId = null, SiblingRank = r - 1, RootId = rootId, TitleShort = $"Root {r}", Kind = "scenario", Weight = 2,
                StatusShort = "todo", StageShort = "container", FlowShort = "common", TaskRev = 1,
            };
            var children = new List<string>();
            for (var c = 1; c <= 999; c++)
            {
                var childId = $"{rootId}.{c}";
                children.Add(childId);
                nodes[childId] = new BoardNode
                {
                    TaskId = childId, ParentId = rootId, SiblingRank = c - 1, RootId = rootId, TitleShort = $"Child {r}-{c}", Kind = "impl", Weight = 2,
                    StatusShort = "todo", StageShort = "development", FlowShort = "imp", TaskRev = 1,
                };
            }
            childrenOrder[rootId] = children;
        }
        state.Nodes = nodes;
        state.RootIds = rootIds;
        state.ChildrenOrder = childrenOrder;
        state.IdSeq = new Dictionary<string, long> { ["/"] = 10 };
        state.RootIdSeq = 10;
        var sw = Stopwatch.StartNew();
        var collected = new List<string>();
        string? cursor = null;
        var pages = 0;
        do
        {
            var page = BoardTaskQueries.BuildTreeSkeleton(state, new TreeQuery { Depth = 2, Limit = 500, Cursor = cursor });
            pages++;
            Assert.True(page.Nodes.Count <= 500);
            Assert.Equal(10000, page.TotalVisible);
            collected.AddRange(page.Nodes.Select(n => n.TaskId));
            cursor = page.NextCursor;
            if (!page.HasMore) Assert.Null(cursor);
        } while (cursor is not null);
        sw.Stop();
        Assert.Equal(20, pages);
        Assert.Equal(10000, collected.Count);
        Assert.Equal(10000, collected.Distinct().Count());
        Assert.Contains("m10.999", collected);
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(5), $"10k skeleton query took {sw.Elapsed}");
        var first = BoardTaskQueries.BuildTreeSkeleton(state, new TreeQuery { Depth = 2, Limit = 1 }).Nodes[0];
        Assert.Equal("m1", first.TaskId);
        Assert.Equal("Root 1", first.TitleShort);
        Assert.Equal(999, first.ChildCount);
        Assert.DoesNotContain("Detail", JsonSerializer.Serialize(first));
        Assert.DoesNotContain("Brief", JsonSerializer.Serialize(first));
    }

    [Fact]
    public async Task Create_before_and_after_inserts_in_requested_order()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "o1", Title = "R1", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "o2", Title = "R2", Kind = "scenario" });
        var before = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "o3", Title = "R3 Before R1", Kind = "scenario", BeforeId = "m1" });
        Assert.Equal("m3", before.TaskId);
        Assert.Equal(0, before.SiblingRank);
        var after = await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "o4", Title = "R4 After R1", Kind = "scenario", AfterId = "m1" });
        Assert.Equal("m4", after.TaskId);
        var state = await board.GetBoardAsync();
        Assert.Equal(new[] { "m3", "m1", "m4", "m2" }, state.RootIds);
        Assert.Equal(new[] { 0, 1, 2, 3 }, state.RootIds.Select(id => state.Nodes[id].SiblingRank).ToArray());
        var tree = await board.GetTreeSkeletonAsync(new TreeQuery { Depth = 1, Limit = 100 });
        Assert.Equal(new[] { "m3", "m1", "m4", "m2" }, tree.Nodes.Select(n => n.TaskId).ToArray());
        await AssertBoardCodeAsync(() => board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bad-order", Title = "Bad", Kind = "scenario", BeforeId = "m2", AfterId = "m1" }), "invalid_order");
        await AssertBoardCodeAsync(() => board.CreateTaskAsync(new TaskCreateRequest { CommandId = "bad-sib", Title = "Bad 2", Kind = "scenario", BeforeId = "m9.9" }), "invalid_order");
        var afterBad = await board.GetBoardAsync();
        Assert.Equal(new[] { "m3", "m1", "m4", "m2" }, afterBad.RootIds);
        Assert.Equal(4, afterBad.RootIds.Count);
    }

    [Fact]
    public void Tree_query_filters_archived_and_removed_subtrees()
    {
        var state = new BoardState
        {
            TeamId = "team1", TreeRev = 7, StateVersion = 2, RootIds = new List<string> { "m1" }, RootIdSeq = 1, IdSeq = new Dictionary<string, long> { ["/"] = 1 },
            Nodes = new Dictionary<string, BoardNode>(StringComparer.Ordinal)
            {
                ["m1"] = new BoardNode { TaskId = "m1", RootId = "m1", TitleShort = "Root", Kind = "scenario", SiblingRank = 0 },
                ["m1.1"] = new BoardNode { TaskId = "m1.1", ParentId = "m1", RootId = "m1", TitleShort = "Archived Module", Kind = "module", SiblingRank = 0, ArchivedMarker = true },
                ["m1.1.1"] = new BoardNode { TaskId = "m1.1.1", ParentId = "m1.1", RootId = "m1", TitleShort = "Under Archived", Kind = "impl", SiblingRank = 0 },
                ["m1.2"] = new BoardNode { TaskId = "m1.2", ParentId = "m1", RootId = "m1", TitleShort = "Removed", Kind = "impl", SiblingRank = 1, RemovedMarker = true },
                ["m1.3"] = new BoardNode { TaskId = "m1.3", ParentId = "m1", RootId = "m1", TitleShort = "Active", Kind = "impl", SiblingRank = 2 },
            },
            ChildrenOrder = new Dictionary<string, List<string>>(StringComparer.Ordinal)
            {
                ["m1"] = new List<string> { "m1.1", "m1.2", "m1.3" },
                ["m1.1"] = new List<string> { "m1.1.1" },
                ["m1.3"] = new List<string>(),
            },
        };
        var defaults = BoardTaskQueries.BuildTreeSkeleton(state, new TreeQuery { Depth = 8, Limit = 100 });
        Assert.Equal(new[] { "m1", "m1.3" }, defaults.Nodes.Select(n => n.TaskId).ToArray());
        Assert.Equal(2, defaults.TotalVisible);
        var withArchived = BoardTaskQueries.BuildTreeSkeleton(state, new TreeQuery { Depth = 8, Limit = 100, IncludeArchived = true });
        Assert.Equal(new[] { "m1", "m1.1", "m1.1.1", "m1.3" }, withArchived.Nodes.Select(n => n.TaskId).ToArray());
        Assert.Equal(4, withArchived.TotalVisible);
        var withRemoved = BoardTaskQueries.BuildTreeSkeleton(state, new TreeQuery { Depth = 8, Limit = 100, IncludeRemoved = true });
        Assert.Equal(new[] { "m1", "m1.2", "m1.3" }, withRemoved.Nodes.Select(n => n.TaskId).ToArray());
        var both = BoardTaskQueries.BuildTreeSkeleton(state, new TreeQuery { Depth = 8, Limit = 100, IncludeArchived = true, IncludeRemoved = true });
        Assert.Equal(new[] { "m1", "m1.1", "m1.1.1", "m1.2", "m1.3" }, both.Nodes.Select(n => n.TaskId).ToArray());
        Assert.Throws<InvalidOperationException>(() => BoardTaskQueries.BuildTreeSkeleton(state, new TreeQuery { Depth = 2, Limit = 10, RootTaskId = "m1.1" }));
        var archivedSubtree = BoardTaskQueries.BuildTreeSkeleton(state, new TreeQuery { Depth = 2, Limit = 10, RootTaskId = "m1.1", IncludeArchived = true });
        Assert.Equal(new[] { "m1.1", "m1.1.1" }, archivedSubtree.Nodes.Select(n => n.TaskId).ToArray());
        var rootTasks = new[] { "m1.1", "m1.2", "m1.3" };
        Assert.All(rootTasks, id =>
        {
            var node = state.Nodes[id];
            Assert.Equal("m1", node.RootId);
        });
        var cursor = BoardTaskQueries.BuildTreeSkeleton(state, new TreeQuery { Depth = 8, Limit = 1 }).NextCursor;
        Assert.NotNull(cursor);
        Assert.Throws<InvalidOperationException>(() => BoardTaskQueries.BuildTreeSkeleton(state, new TreeQuery { Depth = 8, Limit = 1, Cursor = cursor, IncludeArchived = true }));
    }

    [Fact]
    public async Task Board_and_task_state_and_progress_survive_restart_with_no_business_tables()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var first = await HostHandle.StartAsync(ws, teams);
        long treeRev;
        try
        {
            await first.WaitReadyAsync();
            var board = first.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "persist-root", Title = "Persist Root", Kind = "scenario", Weight = 2 });
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "persist-child", ParentId = "m1", Title = "Persist Child", Kind = "impl", Weight = 3, Detail = "durable detail" });
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "persist-child2", ParentId = "m1", Title = "Persist Child Two", Kind = "impl", Weight = 2 });
            await TaskOf(first, "m1.1").UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "persist-patch", TaskId = "m1.1", ExpectedRev = 1, Title = "Persist Child Updated", Brief = "durable brief", Weight = 4, Agent = "agent-p" });
            var beforeMove = await board.GetBoardAsync();
            await board.MoveTaskAsync(new MoveTaskRequest { CommandId = "persist-move", TaskId = "m1.1", ParentId = "m1", AfterId = "m1.2", ExpectedTreeRev = beforeMove.TreeRev });
            var projection = await board.ApplyTaskProjectionAsync(new TaskProjectionUpdate { CommandId = "persist-proj", TaskId = "m1.1", TitleShort = "Persist Child Updated", StatusShort = "inprocess", StageShort = "development", Agent = "agent-p", Weight = 4, Blocked = true, TaskRev = 2, ExpectedTreeRev = (await board.GetBoardAsync()).TreeRev });
            treeRev = projection.TreeRev;
            var dbPath = Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite");
            await using var conn = new Microsoft.Data.Sqlite.SqliteConnection($"Data Source={dbPath};Mode=ReadOnly;Pooling=False");
            await conn.OpenAsync();
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name";
            var tables = new List<string>();
            await using (var reader = await cmd.ExecuteReaderAsync()) { while (await reader.ReadAsync()) tables.Add(reader.GetString(0)); }
            Assert.Equal(new[] { "grain_state", "schema_migrations", "team_meta" }, tables);
        }
        finally { await first.StopAsync(); }

        await using var second = await HostHandle.StartAsync(ws, teams);
        await second.WaitReadyAsync();
        var board2 = second.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        var state = await board2.GetBoardAsync();
        Assert.Equal(1, state.IdSeq["/"]);
        Assert.Equal(new[] { "m1" }, state.RootIds);
        Assert.Equal(new[] { "m1.2", "m1.1" }, state.ChildrenOrder["m1"]);
        var node = state.Nodes["m1.1"];
        Assert.Equal("Persist Child Updated", node.TitleShort);
        Assert.Equal("inprocess", node.StatusShort);
        Assert.Equal("agent-p", node.Agent);
        Assert.Equal(4, node.Weight);
        Assert.True(node.Blocked);
        Assert.Equal(2, node.TaskRev);
        Assert.Equal(treeRev, state.TreeRev);
        Assert.Equal(2, state.ParentProgress["m1"].ChildrenCount);
        Assert.Equal(1, state.ParentProgress["m1"].BlockedChildren);
        Assert.Equal(1, state.ParentProgress["m1"].InProcessChildren);
        Assert.Equal(3, state.Summary.TotalNodes);
        Assert.Equal(1, state.Summary.BlockedNodes);
        Assert.Contains("persist-proj", state.CommandResults.Keys);
        Assert.Contains("persist-move", state.CommandResults.Keys);
        Assert.Contains("task.moved", state.Outbox.Select(e => e.EventType));
        Assert.DoesNotContain(state.Outbox, e => e.EventType.StartsWith("board.", StringComparison.Ordinal));
        Assert.All(state.Outbox, AssertValidEnvelope);
        Assert.Equal(1UL, state.OutboxGeneration);
        Assert.Equal(2UL, state.NextLocalSeq);
        var task = await TaskOf(second, "m1.1").GetAsync();
        Assert.Equal("durable detail", task.Detail);
        Assert.Equal("durable brief", task.Brief);
        Assert.Equal("Persist Child Updated", task.Title);
        Assert.Equal("agent-p", task.Agent);
        Assert.Equal(4, task.Weight);
        Assert.Equal(2, task.Rev);
        Assert.Equal(2, task.CardProjection.Rev);
        Assert.Equal("durable brief", task.CardProjection.DescPreview);
        Assert.Contains("persist-patch", task.CommandResults.Keys);
        Assert.Contains("task.field.changed", task.Outbox.Select(e => e.EventType));
        Assert.All(task.Outbox, AssertValidEnvelope);
        Assert.True(task.OutboxGeneration > 0);
        Assert.True(task.NextLocalSeq > 1);
        Assert.Equal(task.Outbox.Sum(OutboxCanonicalizer.EnvelopeBytes), task.OutboxBytes);
        var tree = await board2.GetTreeSkeletonAsync(new TreeQuery { Depth = 2, Limit = 100 });
        Assert.Equal(new[] { "m1", "m1.2", "m1.1" }, tree.Nodes.Select(n => n.TaskId).ToArray());
        Assert.Equal("inprocess", tree.Nodes[2].StatusShort);
        var card = await TaskOf(second, "m1.1").GetCardAsync();
        Assert.Equal("durable brief", card.DescPreview);
    }

    [Fact]
    public void Outbox_canonicalizer_golden_and_plan_append_limits_are_pre_mutation()
    {
        const string goldenPayload = "{\"kind\":\"impl\",\"parentId\":null,\"status\":\"inprocess\",\"taskId\":\"m0.1\",\"weight\":3}";
        Assert.Equal("d3f504f67d54c53828e9474a581efd92901cd31ecd81eab39536699deb90afe4", OutboxCanonicalizer.PayloadHash(goldenPayload));
        var canonical = OutboxCanonicalizer.CanonicalizeObject(new Dictionary<string, object?> { ["b"] = 1, ["a"] = "x\n", ["c"] = null });
        Assert.Equal("{\"a\":\"x\\n\",\"b\":1,\"c\":null}", canonical);
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var draft = BoardTaskEventPayloads.MoveEvent(false, "m1", null, null, 0, 1);
        var plannedOne = OutboxEngine.PlanAppend(Array.Empty<OutboxEnvelope>(), 0, 1, 0, 1, BoardTaskOutboxLimits.DefaultMaxBytes, "team/team1/board", "board", new[] { draft }, null, "system", null, now, "cmd-1");
        var first = Assert.Single(plannedOne.Events);
        AssertValidEnvelope(first);
        var existing = new List<OutboxEnvelope> { first };
        var bytes = OutboxCanonicalizer.EnvelopeBytes(first);
        var eventsFull = AssertBoardBackpressure(() => OutboxEngine.PlanAppend(existing, bytes, 2, 1, 1, BoardTaskOutboxLimits.DefaultMaxBytes, "team/team1/board", "board", new[] { draft }, null, "system", null, now, "cmd-2"));
        Assert.Contains("retryable=true", eventsFull.Message);
        Assert.Single(existing);
        Assert.Equal(bytes, OutboxCanonicalizer.EnvelopeBytes(existing[0]));
        var bytesFull = AssertBoardBackpressure(() => OutboxEngine.PlanAppend(existing, bytes, 2, 1, 10, bytes + 1, "team/team1/board", "board", new[] { draft }, null, "system", null, now, "cmd-3"));
        Assert.Contains("retryable=true", bytesFull.Message);
        Assert.Single(existing);
        var oversized = "{\"detail\":\"" + new string('x', 1100) + "\"}";
        var tooLarge = Assert.Throws<OutboxContractException>(() => BoardTaskEventCatalog.ValidatePayload("task.field.changed", oversized));
        Assert.Equal(OutboxErrorCodes.EventTooLarge, tooLarge.Code);
    }

    private static Exception AssertBoardBackpressure(Func<PlannedOutboxAppend> action)
    {
        var ex = Assert.ThrowsAny<Exception>(() => action());
        Assert.Equal("outbox_backpressure", BoardTaskErrors.CodeOf(ex));
        Assert.Contains("retryable=true", ex.Message);
        Assert.Contains("retryAfterMs=", ex.Message);
        return ex;
    }

    [Fact]
    public async Task Task_patch_backpressure_is_pre_mutation_and_ack_prefix_frees_capacity_for_same_command()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "fill-create", Title = "Fill Root", Kind = "scenario" });
        var grain = TaskOf(host, "m1");
        var baseNow = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var revision = 1L;
        TaskFieldPatchRequest? failing = null;
        for (var n = 0; n < 60; n++)
        {
            var request = new TaskFieldPatchRequest
            {
                CommandId = $"fill-{n}", TaskId = "m1", ExpectedRev = revision, Title = $"Fill {n}", Brief = $"brief-{n}", Detail = $"detail-{n}",
                Weight = n % 2 == 0 ? 4 : 2, Agent = n % 2 == 0 ? "agent-even" : "agent-odd", Refs = new List<string> { $"ref/{n}" },
                Mailbox = n % 2 == 1, DelayedUntilMs = n % 2 == 1 ? baseNow + n * 1000 : null,
            };
            try
            {
                var updated = await grain.UpdateTaskFieldsAsync(request);
                Assert.False(updated.Replayed);
                revision = updated.Rev;
            }
            catch (Exception ex) when (BoardTaskErrors.CodeOf(ex) == "outbox_backpressure")
            {
                failing = request;
                break;
            }
        }
        Assert.NotNull(failing);
        var beforeFail = await grain.GetAsync();
        Assert.Equal(revision, beforeFail.Rev);
        Assert.True(beforeFail.Outbox.Count >= 248);
        Assert.True(beforeFail.Outbox.Count <= 256);
        Assert.All(beforeFail.Outbox, AssertValidEnvelope);
        var beforeBytes = beforeFail.OutboxBytes;
        var beforeGen = beforeFail.OutboxGeneration;
        var beforeNext = beforeFail.NextLocalSeq;
        var beforeCommands = beforeFail.CommandResults.Count;
        var beforeTitle = beforeFail.Title;
        var beforeCardTitle = beforeFail.CardProjection.Title;
        var failure = await AssertBoardCodeAsync(() => grain.UpdateTaskFieldsAsync(failing!), "outbox_backpressure");
        Assert.Contains("retryable=true", failure.Message);
        Assert.Contains("retryAfterMs=", failure.Message);
        var afterFail = await grain.GetAsync();
        Assert.Equal(beforeFail.Rev, afterFail.Rev);
        Assert.Equal(beforeFail.UpdatedAtMs, afterFail.UpdatedAtMs);
        Assert.Equal(beforeFail.Outbox.Count, afterFail.Outbox.Count);
        Assert.Equal(beforeBytes, afterFail.OutboxBytes);
        Assert.Equal(beforeGen, afterFail.OutboxGeneration);
        Assert.Equal(beforeNext, afterFail.NextLocalSeq);
        Assert.Equal(beforeCommands, afterFail.CommandResults.Count);
        Assert.False(afterFail.CommandResults.ContainsKey(failing!.CommandId));
        Assert.Equal(beforeTitle, afterFail.Title);
        Assert.Equal(beforeCardTitle, afterFail.CardProjection.Title);
        Assert.Equal(beforeFail.Outbox.Select(e => e.PayloadHash).ToArray(), afterFail.Outbox.Select(e => e.PayloadHash).ToArray());

        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var reader = new TestOutboxReader();
        registry.Reader = reader;
        reader.Set(SnapshotOf(afterFail));
        var batch = await grain.TakeOutboxSnapshotAsync("lease-task-fill", 16, BoardTaskOutboxLimits.DefaultMaxBytes);
        Assert.False(batch.IsEmpty);
        Assert.Equal(16, batch.Entries.Count);
        Assert.Equal(1UL, batch.Entries[0].LocalSeq);
        Assert.Equal(16UL, batch.Entries[^1].LocalSeq);
        Assert.Equal(afterFail.OutboxGeneration, batch.Generation);
        Assert.Equal("team/team1/task/m1", batch.SourceGrainKey);
        Assert.Equal("task:m1", batch.StreamId);
        Assert.StartsWith("ob1-", batch.BatchId);
        Assert.Equal(68, batch.BatchId.Length);
        Assert.Equal(batch.Entries.Sum(OutboxCanonicalizer.EnvelopeBytes), batch.ByteCount);
        var receipts = ReceiptsFor(batch);
        var hashes = batch.Entries.Select(e => e.PayloadHash).ToList();
        var ackBaseline = await grain.GetAsync();
        await AssertOutboxCodeAsync(() => grain.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "wrong-lease"), "outbox_lease_mismatch");
        await AssertOutboxCodeAsync(() => grain.AckOutboxAsync(batch.BatchId, receipts.Take(1).ToList(), hashes.Take(1).ToList(), batch.Generation, "lease-task-fill"), "ack_batch_incomplete");
        var wrongHashes = hashes.ToList();
        wrongHashes[0] = new string('0', 64);
        await AssertOutboxCodeAsync(() => grain.AckOutboxAsync(batch.BatchId, receipts, wrongHashes, batch.Generation, "lease-task-fill"), "ack_payload_hash_mismatch");
        await AssertOutboxCodeAsync(() => grain.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation + 1, "lease-task-fill"), "snapshot_generation_invalid");
        var afterInvalidAcks = await grain.GetAsync();
        Assert.Equal(ackBaseline.Outbox.Count, afterInvalidAcks.Outbox.Count);
        Assert.Equal(ackBaseline.OutboxGeneration, afterInvalidAcks.OutboxGeneration);
        Assert.Equal(ackBaseline.OutboxBytes, afterInvalidAcks.OutboxBytes);
        Assert.Equal(ackBaseline.NextLocalSeq, afterInvalidAcks.NextLocalSeq);
        Assert.Empty(afterInvalidAcks.RecentAckedBatches);

        var acked = await grain.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "lease-task-fill");
        Assert.Equal("acked", acked.Status);
        Assert.Equal(16, acked.AckedCount);
        Assert.Equal(16UL, acked.AckedThroughLocalSeq);
        Assert.Equal(batch.Generation + 1, acked.AckedGeneration);
        Assert.Equal(afterFail.Outbox.Count - 16, acked.RemainingCount);
        Assert.False(acked.OutboxEmpty);
        var afterAck = await grain.GetAsync();
        Assert.Equal(afterFail.Outbox.Count - 16, afterAck.Outbox.Count);
        Assert.Equal(17UL, afterAck.Outbox[0].LocalSeq);
        Assert.Equal(afterFail.OutboxBytes - batch.ByteCount, afterAck.OutboxBytes);
        Assert.Equal(batch.Generation + 1, afterAck.OutboxGeneration);
        Assert.Equal(batch.Generation, afterAck.LastAckedBatchGeneration);
        Assert.Equal(beforeNext, afterAck.NextLocalSeq);
        Assert.Single(afterAck.RecentAckedBatches);
        Assert.Equal(batch.BatchId, afterAck.RecentAckedBatches[0].BatchId);
        var replayAck = await grain.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "lease-task-fill");
        Assert.Equal("already_acked", replayAck.Status);
        Assert.Equal(0, replayAck.AckedCount);
        Assert.Equal(afterAck.OutboxGeneration, replayAck.AckedGeneration);
        var afterAckReplay = await grain.GetAsync();
        Assert.Equal(afterAck.Outbox.Count, afterAckReplay.Outbox.Count);
        Assert.Equal(afterAck.OutboxGeneration, afterAckReplay.OutboxGeneration);
        Assert.Equal(afterAck.OutboxBytes, afterAckReplay.OutboxBytes);

        var retried = await grain.UpdateTaskFieldsAsync(failing);
        Assert.False(retried.Replayed);
        Assert.Equal(beforeFail.Rev + 1, retried.Rev);
        var afterRetry = await grain.GetAsync();
        Assert.True(afterRetry.Outbox.Count > afterAck.Outbox.Count);
        Assert.Equal(afterAck.Outbox.Count + afterRetry.Outbox.Skip(afterAck.Outbox.Count).Count(), afterRetry.Outbox.Count);
        Assert.Contains(afterRetry.Outbox, e => e.LocalSeq == beforeNext);
        Assert.True(afterRetry.OutboxGeneration > afterAck.OutboxGeneration);
        Assert.True(afterRetry.CommandResults.ContainsKey(failing.CommandId));
        Assert.All(afterRetry.Outbox, AssertValidEnvelope);
    }

    [Fact]
    public async Task Board_move_backpressure_then_prefix_ack_preserves_concurrent_tail()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "mv-bp-root-1", Title = "Root One", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "mv-bp-root-2", Title = "Root Two", Kind = "scenario" });
        var treeRev = 2L;
        var successes = 0;
        MoveTaskRequest? failing = null;
        for (var n = 0; n < 270; n++)
        {
            var request = new MoveTaskRequest
            {
                CommandId = $"mv-bp-{n}", TaskId = "m2", BeforeId = n % 2 == 0 ? "m1" : null, AfterId = n % 2 == 0 ? null : "m1", ExpectedTreeRev = treeRev,
            };
            try
            {
                var moved = await board.MoveTaskAsync(request);
                Assert.False(moved.Replayed);
                treeRev = moved.TreeRev;
                successes++;
            }
            catch (Exception ex) when (BoardTaskErrors.CodeOf(ex) == "outbox_backpressure")
            {
                failing = request;
                break;
            }
        }
        Assert.NotNull(failing);
        Assert.Equal(256, successes);
        await AssertBoardCodeAsync(() => board.MoveTaskAsync(failing!), "outbox_backpressure");
        var afterFail = await board.GetBoardAsync();
        Assert.Equal(new[] { "m1", "m2" }, afterFail.RootIds);
        Assert.Equal(0, afterFail.Nodes["m1"].SiblingRank);
        Assert.Equal(1, afterFail.Nodes["m2"].SiblingRank);
        Assert.Equal(2 + successes, afterFail.TreeRev);
        Assert.Equal(successes, afterFail.Outbox.Count);
        Assert.Equal((ulong)successes, afterFail.OutboxGeneration);
        Assert.Equal((ulong)successes + 1, afterFail.NextLocalSeq);
        Assert.False(afterFail.CommandResults.ContainsKey(failing!.CommandId));
        Assert.All(afterFail.Outbox, AssertValidEnvelope);
        Assert.DoesNotContain(afterFail.Outbox, e => e.EventType.StartsWith("board.", StringComparison.Ordinal));

        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var reader = new TestOutboxReader();
        registry.Reader = reader;
        reader.Set(SnapshotOf(afterFail));
        var batch = await board.TakeOutboxSnapshotAsync("lease-board-tail", 3, BoardTaskOutboxLimits.DefaultMaxBytes);
        Assert.Equal(3, batch.Entries.Count);
        Assert.Equal(new ulong[] { 1, 2, 3 }, batch.Entries.Select(e => e.LocalSeq).ToArray());
        var receipts = ReceiptsFor(batch);
        var hashes = batch.Entries.Select(e => e.PayloadHash).ToList();
        await AssertOutboxCodeAsync(() => board.AckOutboxAsync(batch.BatchId, receipts.Take(1).ToList(), hashes.Take(1).ToList(), batch.Generation, "lease-board-tail"), "ack_batch_incomplete");
        var acked = await board.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "lease-board-tail");
        Assert.Equal("acked", acked.Status);
        Assert.Equal(3, acked.AckedCount);
        Assert.Equal(253, acked.RemainingCount);
        Assert.Equal(afterFail.Outbox.Count - 3, (await board.GetBoardAsync()).Outbox.Count);
        var afterAck = await board.GetBoardAsync();
        Assert.Equal(4UL, afterAck.Outbox[0].LocalSeq);
        Assert.Equal((ulong)successes + 1, afterAck.NextLocalSeq);
        Assert.Equal((ulong)successes + 1, afterAck.OutboxGeneration);
        Assert.Equal((ulong)successes, afterAck.LastAckedBatchGeneration);

        var retried = await board.MoveTaskAsync(failing);
        Assert.False(retried.Replayed);
        Assert.Equal(2 + successes + 1, retried.TreeRev);
        var afterRetry = await board.GetBoardAsync();
        Assert.Equal(new[] { "m2", "m1" }, afterRetry.RootIds);
        Assert.Equal(successes - 3 + 1, afterRetry.Outbox.Count);
        Assert.Equal((ulong)successes + 2, afterRetry.OutboxGeneration);
        Assert.Equal(afterAck.NextLocalSeq, afterRetry.Outbox[^1].LocalSeq);
        Assert.Equal("task.moved", afterRetry.Outbox[^1].EventType);
        Assert.Equal(new ulong[] { 4, 5, 6 }, afterRetry.Outbox.Take(3).Select(e => e.LocalSeq).ToArray());
        Assert.True(afterRetry.CommandResults.ContainsKey(failing.CommandId));
        Assert.All(afterRetry.Outbox, AssertValidEnvelope);
    }

    [Fact]
    public async Task Create_rolls_back_board_when_task_participant_outbox_is_full_or_task_exists()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        var ghost = TaskOf(host, "m1.1");
        await ghost.InitializeAsync("Ghost Full");
        var baseRev = 1L;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        for (var n = 0; n < 80; n++)
        {
            var patch = new TaskFieldPatchRequest
            {
                CommandId = $"ghost-fill-{n}", TaskId = "m1.1", ExpectedRev = baseRev, Title = $"Ghost {n}", Brief = $"ghost-brief-{n}", Detail = $"ghost-detail-{n}",
                Weight = n % 2 == 0 ? 4 : 2, Agent = n % 2 == 0 ? "ghost-even" : "ghost-odd", Refs = new List<string> { $"ghost/{n}" },
                Mailbox = n % 2 == 1, DelayedUntilMs = n % 2 == 1 ? now + n * 1000 : null,
            };
            try
            {
                var updated = await ghost.UpdateTaskFieldsAsync(patch);
                baseRev = updated.Rev;
            }
            catch (Exception ex) when (BoardTaskErrors.CodeOf(ex) == "outbox_backpressure") { break; }
        }
        var fullGhost = await ghost.GetAsync();
        Assert.InRange(fullGhost.Outbox.Count, 248, 256);
        Assert.All(fullGhost.Outbox, AssertValidEnvelope);
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "cb-root", Title = "Create Rollback Root", Kind = "scenario" });
        var boardBefore = await board.GetBoardAsync();
        var failure = await AssertBoardCodeAsync(() => board.CreateTaskAsync(new TaskCreateRequest { CommandId = "cb-child", ParentId = "m1", Title = "Cannot Create", Kind = "impl" }), "task_exists");
        Assert.Contains("task_exists", failure.Message);
        var boardAfter = await board.GetBoardAsync();
        Assert.Equal(boardBefore.RootIds, boardAfter.RootIds);
        Assert.Equal(boardBefore.Nodes.Keys.OrderBy(k => k, StringComparer.Ordinal), boardAfter.Nodes.Keys.OrderBy(k => k, StringComparer.Ordinal));
        Assert.Empty(boardAfter.ChildrenOrder["m1"]);
        Assert.True(!boardAfter.IdSeq.ContainsKey("m1") || boardAfter.IdSeq["m1"] == 0);
        Assert.Equal(boardBefore.TreeRev, boardAfter.TreeRev);
        Assert.Equal(boardBefore.Outbox.Count, boardAfter.Outbox.Count);
        Assert.Equal(boardBefore.OutboxGeneration, boardAfter.OutboxGeneration);
        Assert.Equal(boardBefore.CommandResults.Count, boardAfter.CommandResults.Count);
        Assert.False(boardAfter.CommandResults.ContainsKey("cb-child"));
        Assert.True(!boardAfter.ParentProgress.ContainsKey("m1") || boardAfter.ParentProgress["m1"].ChildrenCount == 0);
        Assert.Equal(boardBefore.ParentProgress.TryGetValue("m1", out var beforeProgress) ? beforeProgress.ChildrenCount : 0, boardAfter.ParentProgress.TryGetValue("m1", out var afterProgress) ? afterProgress.ChildrenCount : 0);
        var ghostAfter = await ghost.GetAsync();
        Assert.Equal(fullGhost.Outbox.Count, ghostAfter.Outbox.Count);
        Assert.Equal(fullGhost.NextLocalSeq, ghostAfter.NextLocalSeq);
        Assert.Equal(fullGhost.OutboxGeneration, ghostAfter.OutboxGeneration);
        Assert.Equal(fullGhost.Rev, ghostAfter.Rev);
    }

    [Fact]
    public async Task Outbox_take_and_ack_contract_errors_are_top_level_without_unwrapping()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "top-root", Title = "Top Root", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "top-root-2", Title = "Top Root Two", Kind = "scenario" });
        await TaskOf(host, "m1").UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "top-patch", TaskId = "m1", ExpectedRev = 1, Title = "Top Root Updated" });
        var grain = TaskOf(host, "m1");
        var boardTake = await Assert.ThrowsAsync<OutboxContractException>(() => board.TakeOutboxSnapshotAsync("lease-top-board", 10, BoardTaskOutboxLimits.DefaultMaxBytes));
        Assert.Equal(OutboxErrorCodes.SnapshotRebuilding, boardTake.Code);
        Assert.True(boardTake.Retryable);
        Assert.Equal(1000, boardTake.RetryAfterMs);
        var taskTake = await Assert.ThrowsAsync<OutboxContractException>(() => grain.TakeOutboxSnapshotAsync("lease-top-task", 10, BoardTaskOutboxLimits.DefaultMaxBytes));
        Assert.Equal(OutboxErrorCodes.SnapshotRebuilding, taskTake.Code);
        Assert.True(taskTake.Retryable);
        var registry = host.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var reader = new TestOutboxReader();
        registry.Reader = reader;
        reader.Set(SnapshotOf(await grain.GetAsync()));
        var batch = await grain.TakeOutboxSnapshotAsync("lease-top-ack", 10, BoardTaskOutboxLimits.DefaultMaxBytes);
        Assert.Equal(2, batch.Entries.Count);
        var receipts = ReceiptsFor(batch);
        var hashes = batch.Entries.Select(e => e.PayloadHash).ToList();
        var nullLease = await Assert.ThrowsAsync<OutboxContractException>(() => grain.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, null));
        Assert.Equal(OutboxErrorCodes.LeaseMismatch, nullLease.Code);
        Assert.False(nullLease.Retryable);
        var wrongLease = await Assert.ThrowsAsync<OutboxContractException>(() => grain.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation, "wrong-lease"));
        Assert.Equal(OutboxErrorCodes.LeaseMismatch, wrongLease.Code);
        var emptyReceipts = await Assert.ThrowsAsync<OutboxContractException>(() => grain.AckOutboxAsync(batch.BatchId, new List<OutboxDeliveryReceipt>(), new List<string>(), batch.Generation, "lease-top-ack"));
        Assert.Equal(OutboxErrorCodes.ReceiptsRequired, emptyReceipts.Code);
        var badGeneration = await Assert.ThrowsAsync<OutboxContractException>(() => grain.AckOutboxAsync(batch.BatchId, receipts, hashes, batch.Generation + 1, "lease-top-ack"));
        Assert.Equal(OutboxErrorCodes.SnapshotGenerationInvalid, badGeneration.Code);
        var partial = await Assert.ThrowsAsync<OutboxContractException>(() => grain.AckOutboxAsync(batch.BatchId, receipts.Take(1).ToList(), hashes.Take(1).ToList(), batch.Generation, "lease-top-ack"));
        Assert.Equal(OutboxErrorCodes.BatchIncomplete, partial.Code);
        var invalidBatch = await Assert.ThrowsAsync<OutboxContractException>(() => grain.AckOutboxAsync("ob1-" + new string('0', 64), receipts, hashes, batch.Generation, "lease-top-ack"));
        Assert.Equal(OutboxErrorCodes.InvalidBatch, invalidBatch.Code);
        var unchanged = await grain.GetAsync();
        Assert.Equal(2, unchanged.Outbox.Count);
        Assert.Equal(2UL, unchanged.OutboxGeneration);
        Assert.Empty(unchanged.RecentAckedBatches);
        await board.MoveTaskAsync(new MoveTaskRequest { CommandId = "top-move", TaskId = "m2", BeforeId = "m1", ExpectedTreeRev = 2 });
        reader.Set(SnapshotOf(await board.GetBoardAsync()));
        var boardBatch = await board.TakeOutboxSnapshotAsync("lease-top-board-ack", 10, BoardTaskOutboxLimits.DefaultMaxBytes);
        Assert.Single(boardBatch.Entries);
        var boardLeaseError = await Assert.ThrowsAsync<OutboxContractException>(() => board.AckOutboxAsync(boardBatch.BatchId, ReceiptsFor(boardBatch), boardBatch.Entries.Select(e => e.PayloadHash).ToList(), boardBatch.Generation, "wrong-board-lease"));
        Assert.Equal(OutboxErrorCodes.LeaseMismatch, boardLeaseError.Code);
    }

    [Fact]
    public async Task Directory_scan_bounds_errors_sorting_and_entry_fields_follow_contract()
    {
        using var ws = new TestWorkspace();
        var (host, _, _) = await StartAsync(ws);
        await using var _h = host;
        var directory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
        foreach (var invalid in new[] { 0, -1, 257, 1000 })
        {
            var error = await Assert.ThrowsAsync<OutboxContractException>(() => directory.ScanAsync(invalid));
            Assert.Equal(OutboxErrorCodes.DirectoryInvalidRequest, error.Code);
            Assert.False(error.Retryable);
        }
        var badRegistrations = new (string? Source, string? Stream)[]
        {
            (null, "board"), ("", "board"), ("team/team2/board", "board"), ("team/team1/board", "task:m1"), ("team/team1/board", "bad stream"),
            ("team/team1/task/", "task:"), ("team/team1/task/m1", "board"), ("team/team1/task/m1", "task:m2"), ("team/team1/task/m1/comments", "task:m2"),
            ("team/team1/discussion", "discussion:other"), ("team/team1/board", null), ("team/team1/task/m1", ""),
            ("team/team1/team", "team"), ("team/team1/member/m1", "member:m2"), ("team/team1/unknown", "unknown"),
        };
        foreach (var (source, stream) in badRegistrations)
        {
            var error = await Assert.ThrowsAsync<OutboxContractException>(() => directory.EnsureRegisteredAsync(source!, stream!));
            Assert.Equal(OutboxErrorCodes.DirectoryInvalidRequest, error.Code);
            Assert.False(error.Retryable);
        }
        var baseline = await directory.ScanAsync(256);
        var initializedTeam = Assert.Single(baseline);
        Assert.Equal("team/team1", initializedTeam.SourceGrainKey);
        Assert.Equal("team", initializedTeam.StreamId);
        await directory.EnsureRegisteredAsync("team/team1/task/m2", "task:m2");
        await directory.EnsureRegisteredAsync("team/team1/board", "board");
        await directory.EnsureRegisteredAsync("team/team1/task/m1", "task:m1");
        await directory.EnsureRegisteredAsync("team/team1/task/m1/comments", "task:m1");
        await directory.EnsureRegisteredAsync("team/team1/discussion", "discussion:team1");
        await directory.EnsureRegisteredAsync("team/team1", "team");
        var all = await directory.ScanAsync(256);
        Assert.Equal(6, all.Count);
        var expectedOrder = all.OrderBy(e => e.RegisteredAtMs).ThenBy(e => e.SourceGrainKey, StringComparer.Ordinal).ThenBy(e => e.StreamId, StringComparer.Ordinal).Select(e => e.SourceGrainKey + "|" + e.StreamId).ToArray();
        Assert.Equal(expectedOrder, all.Select(e => e.SourceGrainKey + "|" + e.StreamId).ToArray());
        var repeated = await directory.ScanAsync(256);
        Assert.Equal(expectedOrder, repeated.Select(e => e.SourceGrainKey + "|" + e.StreamId).ToArray());
        var one = await directory.ScanAsync(1);
        Assert.Single(one);
        Assert.Equal(all[0].SourceGrainKey, one[0].SourceGrainKey);
        Assert.Equal(all[0].StreamId, one[0].StreamId);
        Assert.All(all, e =>
        {
            Assert.Equal("team1", e.TeamId);
            Assert.Equal("pending", e.Hint);
            Assert.Null(e.LeaseId);
            Assert.Null(e.LeaseUntilMs);
            Assert.Null(e.LastSeenLocalSeq);
            Assert.True(e.RegisteredAtMs > 0);
            Assert.True(e.UpdatedAtMs >= e.RegisteredAtMs);
        });
        var boardEntry = all.Single(e => e.SourceGrainKey == "team/team1/board");
        await Task.Delay(2);
        await directory.EnsureRegisteredAsync("team/team1/board", "board");
        var afterRefresh = await directory.ScanAsync(256);
        var refreshed = afterRefresh.Single(e => e.SourceGrainKey == "team/team1/board");
        Assert.Equal(boardEntry.RegisteredAtMs, refreshed.RegisteredAtMs);
        Assert.True(refreshed.UpdatedAtMs >= boardEntry.UpdatedAtMs);
        Assert.Equal("pending", refreshed.Hint);
        await directory.UnregisterBestEffortAsync("team/team1/task/m2", "task:m2");
        await directory.UnregisterBestEffortAsync("team/team1/task/m2", "task:m2");
        var afterUnregister = await directory.ScanAsync(256);
        Assert.Equal(5, afterUnregister.Count);
        Assert.DoesNotContain(afterUnregister, e => e.SourceGrainKey == "team/team1/task/m2");
    }

    [Fact]
    public async Task Directory_registration_precedes_business_state_and_actual_task_failure_leaves_zero_state()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        var observations = new List<(string Source, string Roots, long TreeRev, bool TaskPresent, string TaskTitle, long TaskRev)>();
        OutboxDirectoryTestHooks.BeforeEnsure = async (source, stream) =>
        {
            var boardState = await host.Grains.GetGrain<IBoardStateGrain>(TeamKeys.BoardKey("team1")).GetBoardAsync();
            var taskPresent = false;
            var taskTitle = "";
            long taskRev = 0;
            if (source.StartsWith("team/team1/task/", StringComparison.Ordinal) && !source.EndsWith("/comments", StringComparison.Ordinal))
            {
                var taskState = await host.Grains.GetGrain<ITaskStateGrain>(source).GetAsync();
                taskPresent = !string.IsNullOrEmpty(taskState.TaskId);
                taskTitle = taskState.Title;
                taskRev = taskState.Rev;
            }
            observations.Add((source, string.Join(",", boardState.RootIds), boardState.TreeRev, taskPresent, taskTitle, taskRev));
        };
        try
        {
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "seq-root-1", Title = "Root One", Kind = "scenario" });
            Assert.Equal(new[] { "team/team1/board", "team/team1/task/m1" }, observations.Select(o => o.Source).ToArray());
            Assert.All(observations, o => { Assert.Equal("", o.Roots); Assert.Equal(0, o.TreeRev); Assert.False(o.TaskPresent); });
            observations.Clear();
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "seq-root-2", Title = "Root Two", Kind = "scenario" });
            Assert.Equal(new[] { "team/team1/board", "team/team1/task/m2" }, observations.Select(o => o.Source).ToArray());
            Assert.All(observations, o => { Assert.Equal("m1", o.Roots); Assert.Equal(1, o.TreeRev); Assert.False(o.TaskPresent); });
            observations.Clear();
            await board.MoveTaskAsync(new MoveTaskRequest { CommandId = "seq-move", TaskId = "m2", BeforeId = "m1", ExpectedTreeRev = 2 });
            var moveObservation = Assert.Single(observations);
            Assert.Equal("team/team1/board", moveObservation.Source);
            Assert.Equal("m1,m2", moveObservation.Roots);
            Assert.Equal(2, moveObservation.TreeRev);
            var moved = await board.GetBoardAsync();
            Assert.Equal(new[] { "m2", "m1" }, moved.RootIds);
            Assert.Equal(3, moved.TreeRev);
            observations.Clear();
            await TaskOf(host, "m1").UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "seq-patch", TaskId = "m1", ExpectedRev = 1, Title = "Root One Updated" });
            var patchObservation = Assert.Single(observations);
            Assert.Equal("team/team1/task/m1", patchObservation.Source);
            Assert.True(patchObservation.TaskPresent);
            Assert.Equal("Root One", patchObservation.TaskTitle);
            Assert.Equal(1, patchObservation.TaskRev);
            var patched = await TaskOf(host, "m1").GetAsync();
            Assert.Equal("Root One Updated", patched.Title);
            Assert.Equal(2, patched.Rev);

            observations.Clear();
            var boardBefore = await board.GetBoardAsync();
            OutboxDirectoryTestHooks.BeforeEnsure = (source, stream) =>
            {
                if (source == "team/team1/task/m1.1") throw new InvalidOperationException("injected actual Task directory failure");
                return Task.CompletedTask;
            };
            await AssertBoardCodeAsync(() => board.CreateTaskAsync(new TaskCreateRequest { CommandId = "seq-child-fail", ParentId = "m1", Title = "Child Failed", Kind = "impl" }), "directory_unavailable");
            var boardAfter = await board.GetBoardAsync();
            Assert.Equal(boardBefore.Nodes.Keys.OrderBy(k => k, StringComparer.Ordinal), boardAfter.Nodes.Keys.OrderBy(k => k, StringComparer.Ordinal));
            Assert.DoesNotContain("m1.1", boardAfter.Nodes.Keys);
            Assert.Empty(boardAfter.ChildrenOrder["m1"]);
            Assert.True(!boardAfter.IdSeq.ContainsKey("m1") || boardAfter.IdSeq["m1"] == 0);
            Assert.Equal(boardBefore.TreeRev, boardAfter.TreeRev);
            Assert.Equal(boardBefore.Outbox.Count, boardAfter.Outbox.Count);
            Assert.Equal(boardBefore.OutboxGeneration, boardAfter.OutboxGeneration);
            Assert.Equal(boardBefore.CommandResults.Count, boardAfter.CommandResults.Count);
            Assert.False(boardAfter.CommandResults.ContainsKey("seq-child-fail"));
            var ghost = await host.Grains.GetGrain<ITaskStateGrain>(TeamKeys.TaskKey("team1", "m1.1")).GetAsync();
            Assert.True(string.IsNullOrEmpty(ghost.TaskId));
            Assert.Empty(ghost.Outbox);
            var directory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
            var entries = await directory.ScanAsync(256);
            Assert.DoesNotContain(entries, e => e.SourceGrainKey == "team/team1/task/m1.1");
            Assert.Contains(entries, e => e.SourceGrainKey == "team/team1/task/m1" && e.StreamId == "task:m1");
            Assert.Contains(entries, e => e.SourceGrainKey == "team/team1/task/m2" && e.StreamId == "task:m2");
        }
        finally { OutboxDirectoryTestHooks.BeforeEnsure = null; }
    }

    [Fact]
    public void Command_results_are_bounded_lru()
    {
        var results = new Dictionary<string, CommandResultState>(StringComparer.Ordinal);
        for (var i = 0; i < 300; i++)
        {
            BoardStateOps.AddCommandResult(results, new CommandResultState { CommandId = $"cmd-{i}", Operation = "create", PayloadHash = "h", ResultCode = "ok", TaskId = "m1", TreeRev = i, AtMs = i });
        }
        Assert.Equal(256, results.Count);
        Assert.False(results.ContainsKey("cmd-0"));
        Assert.True(results.ContainsKey("cmd-299"));
    }

    [Fact]
    public async Task P0_neutral_snapshot_rebuilding_and_restart_drain_continue_local_seq()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ws");
        var teams = new[] { new TeamRegistration { TeamId = "team1", WorkspaceRoot = root } };
        var first = await HostHandle.StartAsync(ws, teams);
        var board = first.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        try
        {
            await first.WaitReadyAsync();
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p0-root1", Title = "P0 Root One", Kind = "scenario" });
            await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "p0-root2", Title = "P0 Root Two", Kind = "scenario" });
            var move = await board.MoveTaskAsync(new MoveTaskRequest { CommandId = "p0-move", TaskId = "m2", BeforeId = "m1", ExpectedTreeRev = 2 });
            Assert.Equal(3, move.TreeRev);
            Assert.Null(first.Services.GetRequiredService<OutboxCommittedReaderRegistry>().Reader);
            var rebuildBoard = await AssertOutboxCodeAsync(() => board.TakeOutboxSnapshotAsync("lease-p0-board", 10, BoardTaskOutboxLimits.DefaultMaxBytes), "snapshot_rebuilding");
            Assert.True(rebuildBoard.Retryable);
            Assert.Equal(1000, rebuildBoard.RetryAfterMs);
            var rebuildTask = await AssertOutboxCodeAsync(() => TaskOf(first, "m1").TakeOutboxSnapshotAsync("lease-p0-task", 10, BoardTaskOutboxLimits.DefaultMaxBytes), "snapshot_rebuilding");
            Assert.True(rebuildTask.Retryable);
            var boardUnchanged = await board.GetBoardAsync();
            Assert.Single(boardUnchanged.Outbox);
            Assert.Equal(1UL, boardUnchanged.OutboxGeneration);
            var taskUnchanged = await TaskOf(first, "m1").GetAsync();
            Assert.Single(taskUnchanged.Outbox);
            Assert.Equal(1UL, taskUnchanged.OutboxGeneration);
        }
        finally { await first.StopAsync(); }

        await using var second = await HostHandle.StartAsync(ws, teams);
        await second.WaitReadyAsync();
        var board2 = second.Grains.GetGrain<IBoardGrain>(TeamKeys.BoardKey("team1"));
        await AssertOutboxCodeAsync(() => board2.TakeOutboxSnapshotAsync("lease-after-restart", 10, BoardTaskOutboxLimits.DefaultMaxBytes), "snapshot_rebuilding");
        var registry = second.Services.GetRequiredService<OutboxCommittedReaderRegistry>();
        var reader = new TestOutboxReader();
        registry.Reader = reader;
        var persistedBoard = await board2.GetBoardAsync();
        reader.Set(SnapshotOf(persistedBoard));
        var boardBatch = await board2.TakeOutboxSnapshotAsync("lease-board-restart", 10, BoardTaskOutboxLimits.DefaultMaxBytes);
        Assert.Single(boardBatch.Entries);
        Assert.Equal("task.moved", boardBatch.Entries[0].EventType);
        var boardAck = await board2.AckOutboxAsync(boardBatch.BatchId, ReceiptsFor(boardBatch), boardBatch.Entries.Select(e => e.PayloadHash).ToList(), boardBatch.Generation, "lease-board-restart");
        Assert.True(boardAck.OutboxEmpty);
        var afterBoardAck = await board2.GetBoardAsync();
        Assert.Empty(afterBoardAck.Outbox);
        Assert.Equal(2UL, afterBoardAck.NextLocalSeq);
        Assert.Equal(2UL, afterBoardAck.OutboxGeneration);
        reader.Set(SnapshotOf(await TaskOf(second, "m1").GetAsync()));
        var taskBatch = await TaskOf(second, "m1").TakeOutboxSnapshotAsync("lease-task-restart", 10, BoardTaskOutboxLimits.DefaultMaxBytes);
        Assert.Single(taskBatch.Entries);
        Assert.Equal("task.created", taskBatch.Entries[0].EventType);
        var taskAck = await TaskOf(second, "m1").AckOutboxAsync(taskBatch.BatchId, ReceiptsFor(taskBatch), taskBatch.Entries.Select(e => e.PayloadHash).ToList(), taskBatch.Generation, "lease-task-restart");
        Assert.True(taskAck.OutboxEmpty);
        var taskAfterAck = await TaskOf(second, "m1").GetAsync();
        Assert.Empty(taskAfterAck.Outbox);
        Assert.Equal(2UL, taskAfterAck.NextLocalSeq);
        Assert.Equal(2UL, taskAfterAck.OutboxGeneration);
        reader.Set(SnapshotOf(taskAfterAck));
        var empty = await TaskOf(second, "m1").TakeOutboxSnapshotAsync("lease-empty", 10, BoardTaskOutboxLimits.DefaultMaxBytes);
        Assert.True(empty.IsEmpty);
        Assert.Equal("", empty.BatchId);
        Assert.Empty(empty.Entries);
        Assert.Equal(2UL, empty.Generation);
        var patched = await TaskOf(second, "m1").UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "p0-after-drain", TaskId = "m1", ExpectedRev = 1, Title = "After Drain" });
        Assert.Equal(2, patched.Rev);
        var taskAfterPatch = await TaskOf(second, "m1").GetAsync();
        var newEvent = Assert.Single(taskAfterPatch.Outbox);
        Assert.Equal(2UL, newEvent.LocalSeq);
        Assert.Equal(3UL, taskAfterPatch.NextLocalSeq);
        Assert.Equal(3UL, taskAfterPatch.OutboxGeneration);
        AssertValidEnvelope(newEvent);
    }

    [Fact]
    public async Task Directory_failure_leaves_zero_state_and_registered_sources_are_discoverable()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        OutboxDirectoryTestHooks.BeforeEnsure = (_, _) => throw new InvalidOperationException("injected directory failure");
        try
        {
            await AssertBoardCodeAsync(() => board.CreateTaskAsync(new TaskCreateRequest { CommandId = "dir-fail-create", Title = "No State", Kind = "scenario" }), "directory_unavailable");
            var state = await board.GetBoardAsync();
            Assert.Empty(state.RootIds);
            Assert.Empty(state.Nodes);
            Assert.Empty(state.Outbox);
            Assert.Empty(state.CommandResults);
            Assert.Equal(0, state.TreeRev);
            Assert.Equal(0UL, state.OutboxGeneration);
            var task = await TaskOf(host, "m1").GetAsync();
            Assert.True(string.IsNullOrEmpty(task.TaskId));
        }
        finally { OutboxDirectoryTestHooks.BeforeEnsure = null; }
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "dir-root1", Title = "Dir Root One", Kind = "scenario" });
        await board.CreateTaskAsync(new TaskCreateRequest { CommandId = "dir-root2", Title = "Dir Root Two", Kind = "scenario" });
        var directory = host.Grains.GetGrain<IOutboxDirectory>(TeamKeys.OutboxDirectoryKey("team1"));
        var entries = await directory.ScanAsync(100);
        Assert.Contains(entries, e => e.SourceGrainKey == "team/team1/board" && e.StreamId == "board");
        Assert.Contains(entries, e => e.SourceGrainKey == "team/team1/task/m1" && e.StreamId == "task:m1");
        Assert.Contains(entries, e => e.SourceGrainKey == "team/team1/task/m2" && e.StreamId == "task:m2");
        var boardBefore = await board.GetBoardAsync();
        var taskBefore = await TaskOf(host, "m1").GetAsync();
        OutboxDirectoryTestHooks.BeforeEnsure = (_, _) => throw new InvalidOperationException("injected directory failure");
        try
        {
            await AssertBoardCodeAsync(() => board.MoveTaskAsync(new MoveTaskRequest { CommandId = "dir-fail-move", TaskId = "m2", BeforeId = "m1" }), "directory_unavailable");
            await AssertBoardCodeAsync(() => TaskOf(host, "m1").UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "dir-fail-patch", TaskId = "m1", Title = "No Change" }), "directory_unavailable");
            var boardAfter = await board.GetBoardAsync();
            var taskAfter = await TaskOf(host, "m1").GetAsync();
            Assert.Equal(boardBefore.RootIds, boardAfter.RootIds);
            Assert.Equal(boardBefore.TreeRev, boardAfter.TreeRev);
            Assert.Equal(boardBefore.Outbox.Count, boardAfter.Outbox.Count);
            Assert.Equal(boardBefore.OutboxGeneration, boardAfter.OutboxGeneration);
            Assert.Equal(boardBefore.CommandResults.Count, boardAfter.CommandResults.Count);
            Assert.Equal(taskBefore.Rev, taskAfter.Rev);
            Assert.Equal(taskBefore.Title, taskAfter.Title);
            Assert.Equal(taskBefore.Outbox.Count, taskAfter.Outbox.Count);
            Assert.Equal(taskBefore.OutboxGeneration, taskAfter.OutboxGeneration);
            Assert.Equal(taskBefore.CommandResults.Count, taskAfter.CommandResults.Count);
        }
        finally { OutboxDirectoryTestHooks.BeforeEnsure = null; }
    }

    [Fact]
    public async Task Outbox_actor_registered_closed_payloads_waitfor_card_and_unregistered_rejection()
    {
        using var ws = new TestWorkspace();
        var (host, board, _) = await StartAsync(ws);
        await using var _h = host;
        var secretDetail = "ACTOR_SECRET_DETAIL_" + new string('d', 180);
        var secretBrief = "ACTOR_SECRET_BRIEF_" + new string('b', 180);
        await board.CreateTaskAsync(new TaskCreateRequest
        {
            CommandId = "actor-create", Title = "Actor Root", Kind = "scenario", Brief = secretBrief, Detail = secretDetail,
            ActorKind = "session", ActorSessionId = "sess-create", ActorMemberId = "member-1",
        });
        var task = await TaskOf(host, "m1").GetAsync();
        var createdEnvelope = Assert.Single(task.Outbox);
        AssertValidEnvelope(createdEnvelope);
        Assert.Equal("session", createdEnvelope.ActorKind);
        Assert.Equal("sess-create", createdEnvelope.ActorSessionId);
        Assert.Equal("member-1", createdEnvelope.ActorMemberId);
        Assert.DoesNotContain(secretBrief, createdEnvelope.PayloadJson);
        Assert.DoesNotContain(secretDetail, createdEnvelope.PayloadJson);
        Assert.DoesNotContain("feedSeq", createdEnvelope.PayloadJson);
        Assert.DoesNotContain("actorSessionId", createdEnvelope.PayloadJson);

        var preTasks = Enumerable.Range(1, 20).Select(i => $"m1.{i}").ToList();
        var patch = new TaskFieldPatchRequest
        {
            CommandId = "actor-patch", TaskId = "m1", ExpectedRev = 1, Title = "Actor Edited", Brief = secretBrief, Detail = secretDetail,
            Blocked = true, WaitFor = new List<string> { "leader", "user" }, BlockReason = "waiting for owner", BlockedBy = "leader-1", PreTask = preTasks,
            ActorKind = "session", ActorSessionId = "sess-edit", ActorMemberId = "member-2",
        };
        await TaskOf(host, "m1").UpdateTaskFieldsAsync(patch);
        var updated = await TaskOf(host, "m1").GetAsync();
        Assert.Equal(2, updated.Rev);
        Assert.All(updated.Outbox, AssertValidEnvelope);
        Assert.All(updated.Outbox.Skip(1), e =>
        {
            Assert.Equal("session", e.ActorKind);
            Assert.Equal("sess-edit", e.ActorSessionId);
            Assert.Equal("member-2", e.ActorMemberId);
            Assert.DoesNotContain("feedSeq", e.PayloadJson);
        });
        Assert.DoesNotContain(updated.Outbox, e => e.PayloadJson.Contains(secretBrief, StringComparison.Ordinal) || e.PayloadJson.Contains(secretDetail, StringComparison.Ordinal));
        Assert.DoesNotContain(updated.Outbox, e => e.EventType is "task.blocked" or "task.unblocked");
        Assert.All(updated.Outbox, e => Assert.Contains(e.EventType, new[] { "task.created", "task.field.changed", "task.moved", "task.reparented" }));
        var card = await TaskOf(host, "m1").GetCardAsync();
        Assert.Equal(new[] { "leader", "user" }, card.WaitFor);
        Assert.Equal("leader-1", card.BlockedBy);
        Assert.Equal(16, card.PreTask.Count);
        Assert.True(card.PreTaskTruncated);
        Assert.Equal(2, card.WaitForCount);
        Assert.Equal(20, card.PreTaskCount);

        await AssertBoardCodeAsync(() => TaskOf(host, "m1").UpdateTaskFieldsAsync(new TaskFieldPatchRequest { CommandId = "actor-bad", TaskId = "m1", Title = "Bad Actor", ActorKind = "session", ActorSessionId = null }), "outbox_actor_invalid");
        var afterBadActor = await TaskOf(host, "m1").GetAsync();
        Assert.Equal(2, afterBadActor.Rev);
        Assert.Equal(updated.Outbox.Count, afterBadActor.Outbox.Count);
        Assert.Throws<OutboxContractException>(() => BoardTaskEventCatalog.ValidatePayload("board.node.created", "{\"taskId\":\"m1\"}"));
        var badDraft = new OutboxEventDraft { EventType = "board.node.created", PayloadJson = "{\"taskId\":\"m1\"}" };
        var rejected = Assert.Throws<OutboxContractException>(() => OutboxEngine.PlanAppend(Array.Empty<OutboxEnvelope>(), 0, 1, 0, 10, 1024 * 1024, "team/team1/board", "board", new[] { badDraft }, null, "system", null, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), "bad-event"));
        Assert.Equal(OutboxErrorCodes.EventTypeUnregistered, rejected.Code);
        var nonCanonical = createdEnvelope.PayloadJson.Replace(",", ", ");
        var canonicalError = Assert.Throws<OutboxContractException>(() => BoardTaskEventCatalog.ValidatePayload("task.created", nonCanonical));
        Assert.Equal(OutboxErrorCodes.PayloadNotCanonical, canonicalError.Code);
        Assert.All(updated.Outbox, e => Assert.False(e.EventType.StartsWith("board.", StringComparison.Ordinal)));
    }
}
