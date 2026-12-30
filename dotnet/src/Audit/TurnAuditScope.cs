using System.Security.Cryptography;
using System.Text;
using System.Globalization;

namespace DshMossTeam.Audit;

public sealed class AuditScopeKey : IEquatable<AuditScopeKey>
{
    public string TeamId { get; }

    public string RoleScope { get; }

    public string AgentId { get; }

    public string SessionId { get; }

    public string RootSessionId { get; }

    public string ParentSessionId { get; }

    public string Canonical { get; }

    public string ScopeHash { get; }

    private AuditScopeKey(string teamId, string roleScope, string agentId, string sessionId, string rootSessionId, string parentSessionId)
    {
        TeamId = teamId;
        RoleScope = roleScope;
        AgentId = agentId;
        SessionId = sessionId;
        RootSessionId = rootSessionId;
        ParentSessionId = parentSessionId;
        Canonical = string.Join("\n", Field(teamId), Field(roleScope), Field(agentId), Field(sessionId), Field(rootSessionId), Field(parentSessionId));
        ScopeHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Canonical))).ToLowerInvariant()[..32];
    }

    public static bool TryCreate(string? teamId, string? role, string? sessionId, out AuditScopeKey? scope, out string? error, string? agentId = null, string? rootSessionId = null, string? parentSessionId = null)
    {
        scope = null;
        error = null;
        var t = Normalize(teamId);
        var r = Normalize(role);
        var s = Normalize(sessionId);
        if (t.Length == 0 || r.Length == 0 || s.Length == 0) { error = "teamId/role/sessionId are required for isolated audit scope"; return false; }
        var a = Normalize(agentId);
        var root = Normalize(rootSessionId);
        var parent = Normalize(parentSessionId);
        scope = new AuditScopeKey(t, r, a.Length == 0 ? s : a, s, root.Length == 0 ? s : root, parent);
        return true;
    }

    public string Key(string prefix) => (TeamId.StartsWith("session-", StringComparison.Ordinal) ? $"session/{TeamId}" : $"team/{TeamId}") + $"/{prefix}/{ScopeHash}";

    public string TurnKey(string kind, string turnId) => Key(kind) + "/" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Field(turnId)))).ToLowerInvariant()[..24];

    public bool Equals(AuditScopeKey? other) => other is not null && string.Equals(Canonical, other.Canonical, StringComparison.Ordinal);

    public override bool Equals(object? obj) => Equals(obj as AuditScopeKey);

    public override int GetHashCode() => StringComparer.Ordinal.GetHashCode(Canonical);

    private static string Normalize(string? value) => (value ?? "").Trim().ToLowerInvariant();

    private static string Field(string value) => value.Length.ToString() + ":" + value;
}

public sealed class TurnAuditSummary
{
    public const string LegacyDigestVersion = "legacy-sorted-sha256-v1";
    public const string HotChainDigestVersion = "hot-chain-content-sha256-v1";
    public const string DigestProtocolRevision = "m159-digest-protocol-v2";
    public string TurnId { get; set; } = "";

    public string TurnRevision { get; set; } = "";

    public long SealedAtMs { get; set; }

    public int EntryCount { get; set; }

    public int FactCount { get; set; }

    public int DecisionCount { get; set; }

    public int FindingCount { get; set; }

    public int ToolCallCount { get; set; }

    public int ErrorCount { get; set; }

    public List<string> ToolNames { get; set; } = new();

    public List<string> RuleIds { get; set; } = new();

    public string Digest { get; set; } = "";

    public string DigestVersion { get; set; } = LegacyDigestVersion;

    public string ScopeKey { get; set; } = "";

    public string TeamId { get; set; } = "";

    public string WorkspaceId { get; set; } = "";

    public string ScopeCanonical { get; set; } = "";

    public long SealGeneration { get; set; }
}

public sealed class TurnAuditHotProjection
{
    public static string ExpectedDigestVersion(int factCount) => factCount <= RecentFactLimit ? TurnAuditSummary.LegacyDigestVersion : TurnAuditSummary.HotChainDigestVersion;

    public static bool IsSupportedDigest(TurnAuditSummary summary) =>
        summary is not null && string.Equals(summary.DigestVersion, ExpectedDigestVersion(summary.FactCount), StringComparison.Ordinal)
        && (summary.DigestVersion == TurnAuditSummary.LegacyDigestVersion || summary.DigestVersion == TurnAuditSummary.HotChainDigestVersion)
        && summary.Digest.Length == 64 && summary.Digest.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    public static bool VerifyDigest(IReadOnlyList<FactBase> facts, TurnAuditSummary summary)
    {
        if (facts is null || !IsSupportedDigest(summary) || summary.FactCount != facts.Count) return false;
        string expected;
        if (summary.DigestVersion == TurnAuditSummary.LegacyDigestVersion)
        {
            expected = AuditJson.Sha256Hex(string.Join("|", facts.Select(f => f.Type + ":" + f.FactId).OrderBy(x => x, StringComparer.Ordinal)));
        }
        else
        {
            var prev = new byte[32];
            for (var i = 0; i < facts.Count; i++)
            {
                var canonical = AuditJson.Canonicalize(AuditJson.SerializeInternal(facts[i]));
                var contentHash = AuditJson.Sha256Hex(canonical);
                var chainInput = "dsh-moss-hot-chain-sha256-v1\n" + Convert.ToHexString(prev) + "\n" + (i + 1).ToString(CultureInfo.InvariantCulture) + "\n" + contentHash;
                prev = SHA256.HashData(Encoding.UTF8.GetBytes(chainInput));
            }
            expected = Convert.ToHexString(prev).ToLowerInvariant();
        }
        byte[] actualBytes;
        try { actualBytes = Convert.FromHexString(summary.Digest); } catch { return false; }
        return CryptographicOperations.FixedTimeEquals(actualBytes, Convert.FromHexString(expected));
    }

    public static void EnsureDigest(IReadOnlyList<FactBase> facts, TurnAuditSummary summary)
    {
        if (facts is null || !VerifyDigest(facts, summary)) throw new InvalidOperationException("audit sealed digest verification failed; fail-closed");
    }

    public const int RecentTurnLimit = 50;
    public const int RecentFactLimit = 128;
    public const long ToolFailureWindowMs = 900000;
    public const int ToolFailureThreshold = 3;

    public AuditScopeKey? Scope { get; }

    public string CurrentTurnId { get; private set; } = "";

    public string CurrentTurnRevision { get; private set; } = "";

    private readonly List<AuditReceipt> receipts = new();

    public IReadOnlyList<AuditReceipt> Receipts => receipts.Select(CloneReceipt).ToList();

    private readonly List<TurnAuditSummary> recentSummaries = new();

    public IReadOnlyList<TurnAuditSummary> RecentSummaries => recentSummaries.Select(CopySummary).ToList();

    public Dictionary<string, List<long>> ToolFailureWindows { get; } = new(StringComparer.Ordinal);

    public HashSet<string> WarningKeys { get; } = new(StringComparer.Ordinal);

    public const int WarningKeyLimit = 512;

    private readonly LinkedList<string> warningKeyOrder = new();
    private readonly Dictionary<string, LinkedListNode<string>> warningKeyNodes = new(StringComparer.Ordinal);

    private void AddWarningKey(string key)
    {
        if (warningKeyNodes.ContainsKey(key)) return;
        WarningKeys.Add(key);
        warningKeyNodes[key] = warningKeyOrder.AddLast(key);
        while (warningKeyNodes.Count > WarningKeyLimit)
        {
            var evicted = warningKeyOrder.First!.Value;
            warningKeyOrder.RemoveFirst();
            warningKeyNodes.Remove(evicted);
            WarningKeys.Remove(evicted);
        }
    }

    private void RemoveWarningKey(string key)
    {
        if (!warningKeyNodes.Remove(key, out var node)) return;
        warningKeyOrder.Remove(node);
        WarningKeys.Remove(key);
    }

    public Dictionary<string, long> Cooldowns { get; } = new(StringComparer.Ordinal);

    private readonly List<FactBase> activeFacts = new();
    private readonly List<AuditFinding> activeFindings = new();
    private readonly Dictionary<string, int> activeFactIds = new(StringComparer.Ordinal);
    private readonly HashSet<string> retainedControlIds = new(StringComparer.Ordinal);
    private readonly Dictionary<string, AuditReceipt> receiptsByKey = new(StringComparer.Ordinal);
    private readonly byte[] activeDigest = new byte[32];
    private TurnAuditSummary? lastSealed;
    private TurnAuditSummary? pendingSeal;
    private long sealGeneration;
    private int activeFactCount;
    private int activeFindingCount;
    private int activeDecisionCount;
    private long activeSeq;
    private int activeToolCalls;
    private int activeErrors;
    private readonly List<string> activeTools = new();
    private readonly List<string> activeRules = new();

    private TurnAuditHotProjection(AuditScopeKey scope) { Scope = scope; }

    public static TurnAuditHotProjection Create(AuditScopeKey scope) => new(scope ?? throw new ArgumentNullException(nameof(scope)));

    public IReadOnlyList<FactBase> ActiveFacts => activeFacts.Select(CloneFact).ToList();

    internal IReadOnlyList<FactBase> ActiveFactsForEvaluation => activeFacts;

    public Action<TurnAuditSummary>? OnSeal { get; set; }

    public IReadOnlyList<AuditFinding> ActiveFindings => activeFindings.Select(CloneFinding).ToList();

    public int ActiveFactCount => activeFactCount;

    public int ActiveFindingCount => activeFindingCount;

    public bool HasFact(string type, string factId)
    {
        var id = type + "\n" + factId;
        return activeFactIds.ContainsKey(id) || retainedControlIds.Contains(id);
    }

    public bool HasReceipt(string idempotencyKey) => receiptsByKey.ContainsKey(idempotencyKey);

    public bool TrySeedPersisted(IReadOnlyList<FactBase> facts, IReadOnlyList<AuditFinding> findings, IReadOnlyList<AuditReceipt> receipts, string currentTurnId, string currentTurnRevision, long nowMs)
    {
        if (activeFactCount != 0 || activeFindings.Count != 0 || this.receipts.Count != 0 || CurrentTurnId.Length != 0) return false;
        if (receipts.Any(r => r.TeamId != Scope!.TeamId || string.IsNullOrWhiteSpace(r.IdempotencyKey) || receiptsByKey.ContainsKey(r.IdempotencyKey))) return false;
        var ownedFacts = facts.Select(CloneFact).ToList();
        var ownedFindings = findings.Select(CloneFinding).ToList();
        foreach (var fact in ownedFacts)
        {
            activeFactCount++;
            if (fact is DecisionRecord) activeDecisionCount++;
            var id = fact.Type + "\n" + fact.FactId;
            activeFactIds[id] = activeFactIds.TryGetValue(id, out var count) ? count + 1 : 1;
            if (fact is SessionFact or TurnFact) retainedControlIds.Add(id);
            activeFacts.Add(fact);
            var canonical = AuditJson.Canonicalize(AuditJson.SerializeInternal(fact));
            var contentHash = AuditJson.Sha256Hex(canonical);
            var chainInput = "dsh-moss-hot-chain-sha256-v1\n" + Convert.ToHexString(activeDigest) + "\n" + activeFactCount.ToString(CultureInfo.InvariantCulture) + "\n" + contentHash;
            var nextDigest = SHA256.HashData(Encoding.UTF8.GetBytes(chainInput));
            Array.Copy(nextDigest, activeDigest, activeDigest.Length);
        }
        while (activeFacts.Count > RecentFactLimit) activeFacts.RemoveAt(0);
        activeFindings.AddRange(ownedFindings.TakeLast(RecentFactLimit));
        activeFindingCount = ownedFindings.Count;
        foreach (var finding in ownedFindings)
        {
            if (!activeRules.Contains(finding.RuleId)) activeRules.Add(finding.RuleId);
            AddWarningKey(finding.RuleId + "|" + finding.FindingId);
            if (finding.Status == "suppressed") Cooldowns[finding.RuleId + "|" + (finding.SessionId ?? "")] = finding.CreatedAtMs;
        }
        foreach (var fact in ownedFacts)
        {
            if (fact is not ToolCallFact tool) continue;
            activeToolCalls++;
            if (!activeTools.Contains(tool.ToolName)) activeTools.Add(tool.ToolName);
            var bucketKey = tool.ToolName + "|" + (tool.SessionId ?? "");
            if (tool.Outcome is not ("error" or "deny")) continue;
            activeErrors++;
            if (!ToolFailureWindows.TryGetValue(bucketKey, out var list)) ToolFailureWindows[bucketKey] = list = new List<long>();
            list.Add(fact.OccurredAtMs);
        }
        foreach (var bucket in ToolFailureWindows.ToList())
        {
            bucket.Value.RemoveAll(ts => nowMs - ts > ToolFailureWindowMs);
            if (bucket.Value.Count == 0) { ToolFailureWindows.Remove(bucket.Key); RemoveWarningKey("tool-failure-window|" + bucket.Key); }
            else if (bucket.Value.Count >= ToolFailureThreshold) AddWarningKey("tool-failure-window|" + bucket.Key);
            else RemoveWarningKey("tool-failure-window|" + bucket.Key);
        }
        foreach (var receipt in receipts.Select(r => AuditJson.Deserialize<AuditReceipt>(AuditJson.SerializeInternal(r)) ?? throw new InvalidOperationException("audit receipt clone failed")).OrderBy(r => r.Revision))
        {
            this.receipts.Add(receipt);
            receiptsByKey[receipt.IdempotencyKey] = receipt;
            if (receipt.Revision > activeSeq) activeSeq = receipt.Revision;
        }
        while (this.receipts.Count > 1024) { receiptsByKey.Remove(this.receipts[0].IdempotencyKey); this.receipts.RemoveAt(0); }
        var latestTurn = facts.OfType<TurnFact>().LastOrDefault(t => !string.IsNullOrWhiteSpace(t.TurnId));
        CurrentTurnId = latestTurn is not null && string.Equals(latestTurn.TurnId, currentTurnId, StringComparison.Ordinal) ? currentTurnId : latestTurn?.TurnId ?? "";
        CurrentTurnRevision = CurrentTurnId == currentTurnId ? currentTurnRevision : "";
        return true;
    }

    public (bool Ok, AuditReceipt? Receipt, bool Conflict) TryAppend(string turnId, string turnRevision, string idempotencyKey, string requestHash, string kind, IEnumerable<FactBase> facts, IEnumerable<AuditFinding> findings, long nowMs)
    {
        if (Scope is null) throw new InvalidOperationException("audit scope required");
        if (string.IsNullOrWhiteSpace(turnId) || string.IsNullOrWhiteSpace(idempotencyKey) || string.IsNullOrWhiteSpace(requestHash)) throw new ArgumentException("turnId/idempotencyKey/requestHash required");
        if (receiptsByKey.TryGetValue(idempotencyKey, out var existing))
        {
            if (existing.Kind == kind && existing.RequestHash == requestHash) return (true, existing, false);
            return (false, existing, true);
        }
        if (pendingSeal is not null)
        {
            pendingSeal = null;
            sealGeneration++;
        }
        if (CurrentTurnId.Length > 0 && (!string.Equals(CurrentTurnId, turnId, StringComparison.Ordinal) || !string.Equals(CurrentTurnRevision, turnRevision, StringComparison.Ordinal)))
        {
            Seal(turnId: CurrentTurnId, turnRevision: CurrentTurnRevision, nowMs: nowMs);
        }
        CurrentTurnId = turnId;
        CurrentTurnRevision = turnRevision;
        activeSeq++;
        var factList = facts.Select(CloneFact).ToList();
        var findingList = findings.Select(CloneFinding).ToList();
        foreach (var bucket in ToolFailureWindows.ToList())
        {
            bucket.Value.RemoveAll(ts => nowMs - ts > ToolFailureWindowMs);
            if (bucket.Value.Count == 0)
            {
                ToolFailureWindows.Remove(bucket.Key);
                RemoveWarningKey("tool-failure-window|" + bucket.Key);
            }
            else if (bucket.Value.Count < ToolFailureThreshold)
            {
                RemoveWarningKey("tool-failure-window|" + bucket.Key);
            }
        }
        foreach (var fact in factList)
        {
            activeFactCount++;
            if (fact is DecisionRecord) activeDecisionCount++;
            var id = fact.Type + "\n" + fact.FactId;
            activeFactIds[id] = activeFactIds.TryGetValue(id, out var count) ? count + 1 : 1;
            if (fact is SessionFact or TurnFact) retainedControlIds.Add(id);
            activeFacts.Add(fact);
            var canonical = AuditJson.Canonicalize(AuditJson.SerializeInternal(fact));
            var contentHash = AuditJson.Sha256Hex(canonical);
            var chainInput = "dsh-moss-hot-chain-sha256-v1\n" + Convert.ToHexString(activeDigest) + "\n" + activeFactCount.ToString(CultureInfo.InvariantCulture) + "\n" + contentHash;
            var nextDigest = SHA256.HashData(Encoding.UTF8.GetBytes(chainInput));
            Array.Copy(nextDigest, activeDigest, activeDigest.Length);
        }
        while (activeFacts.Count > RecentFactLimit)
        {
            var removed = activeFacts[0];
            activeFacts.RemoveAt(0);
            var id = removed.Type + "\n" + removed.FactId;
            if (activeFactIds.TryGetValue(id, out var remaining) && remaining > 1) activeFactIds[id] = remaining - 1;
            else activeFactIds.Remove(id);
        }
        activeFindings.AddRange(findingList);
        activeFindingCount += findingList.Count;
        while (activeFindings.Count > RecentFactLimit) activeFindings.RemoveAt(0);
        foreach (var fact in factList)
        {
            if (fact is not ToolCallFact tool) continue;
            activeToolCalls++;
            if (!activeTools.Contains(tool.ToolName)) activeTools.Add(tool.ToolName);
            var bucketKey = tool.ToolName + "|" + (tool.SessionId ?? "");
            if (tool.Outcome is "error" or "deny")
            {
                activeErrors++;
                if (!ToolFailureWindows.TryGetValue(bucketKey, out var list)) ToolFailureWindows[bucketKey] = list = new List<long>();
                list.Add(fact.OccurredAtMs);
                list.RemoveAll(ts => nowMs - ts > ToolFailureWindowMs);
                var ruleKey = "tool-failure-window|" + bucketKey;
                if (list.Count >= ToolFailureThreshold) AddWarningKey(ruleKey);
            }
        }
        foreach (var finding in findingList)
        {
            if (!activeRules.Contains(finding.RuleId)) activeRules.Add(finding.RuleId);
            AddWarningKey(finding.RuleId + "|" + finding.FindingId);
            if (finding.Status == "suppressed") Cooldowns[finding.RuleId + "|" + (finding.SessionId ?? "")] = nowMs;
        }
        var receipt = new AuditReceipt
        {
            ReceiptId = "rcpt-" + AuditJson.Sha256Hex(string.Join("|", Scope.Canonical, turnId, turnRevision, idempotencyKey, kind, requestHash, activeSeq)).Substring(0, 20),
            TeamId = Scope.TeamId, IdempotencyKey = idempotencyKey, Kind = kind, RequestHash = requestHash, Revision = activeSeq,
            StateHash = AuditJson.Sha256Hex(string.Join("|", Scope.ScopeHash, turnId, turnRevision, activeSeq)), RefIds = new List<string>(),
        };
        receipts.Add(receipt);
        receiptsByKey[idempotencyKey] = receipt;
        if (receipts.Count > 1024)
        {
            receiptsByKey.Remove(receipts[0].IdempotencyKey);
            receipts.RemoveAt(0);
        }
        return (true, receipt, false);
    }

    public TurnAuditSummary Seal(string turnId, string turnRevision, long nowMs)
    {
        if (activeFactCount == 0 && lastSealed is not null && string.Equals(lastSealed.TurnId, turnId, StringComparison.Ordinal) && string.Equals(lastSealed.TurnRevision, turnRevision, StringComparison.Ordinal))
        {
            if (!IsSupportedDigest(lastSealed)) throw new InvalidOperationException("audit sealed digest version/protocol mismatch; fail-closed");
            return lastSealed;
        }
        var legacy = activeFactCount <= RecentFactLimit;
        var digest = legacy
            ? AuditJson.Sha256Hex(string.Join("|", activeFacts.Select(f => f.Type + ":" + f.FactId).OrderBy(x => x, StringComparer.Ordinal)))
            : Convert.ToHexString(activeDigest).ToLowerInvariant();
        var summary = pendingSeal is not null && string.Equals(pendingSeal.TurnId, turnId, StringComparison.Ordinal) && string.Equals(pendingSeal.TurnRevision, turnRevision, StringComparison.Ordinal)
            ? pendingSeal
            : new TurnAuditSummary
        {
            TurnId = turnId, TurnRevision = turnRevision, SealedAtMs = nowMs, EntryCount = (int)activeSeq, FactCount = activeFactCount,
            DecisionCount = activeDecisionCount, FindingCount = activeFindingCount, ToolCallCount = activeToolCalls,
            ErrorCount = activeErrors, ToolNames = activeTools.OrderBy(x => x, StringComparer.Ordinal).Take(32).ToList(),
            RuleIds = activeRules.OrderBy(x => x, StringComparer.Ordinal).Take(32).ToList(), Digest = digest,
            DigestVersion = ExpectedDigestVersion(activeFactCount),
            ScopeKey = Scope.Key("hot") + "/turn/" + Uri.EscapeDataString(turnId) + "/rev/" + Uri.EscapeDataString(turnRevision),
            TeamId = Scope.TeamId,
            ScopeCanonical = Scope.Canonical,
            SealGeneration = sealGeneration,
        };
        try { OnSeal?.Invoke(summary); }
        catch
        {
            pendingSeal = summary;
            throw;
        }
        pendingSeal = null;
        sealGeneration++;
        recentSummaries.Add(summary);
        lastSealed = summary;
        while (recentSummaries.Count > RecentTurnLimit) recentSummaries.RemoveAt(0);
        activeFacts.Clear();
        activeFindings.Clear();
        activeFactIds.Clear();
        retainedControlIds.Clear();
        Array.Clear(activeDigest);
        activeFactCount = 0;
        activeFindingCount = 0;
        activeDecisionCount = 0;
        activeToolCalls = 0;
        activeErrors = 0;
        activeTools.Clear();
        activeRules.Clear();
        return summary;
    }

    public TurnAuditCheckpoint CaptureCheckpoint() => new()
    {
        TeamId = Scope!.TeamId, ScopeKey = Scope.Key("hot"), ActiveFacts = activeFacts.ToList(), ActiveFindings = activeFindings.ToList(), Receipts = receipts.Select(r => r with { RefIds = new List<string>(r.RefIds) }).ToList(),
        Cooldowns = new Dictionary<string, long>(Cooldowns, StringComparer.Ordinal), ToolFailureWindows = ToolFailureWindows.ToDictionary(k => k.Key, v => v.Value.ToList(), StringComparer.Ordinal),
        WarningKeys = WarningKeys.ToList(), ActiveTools = activeTools.ToList(), ActiveRules = activeRules.ToList(), ActiveFactIds = new Dictionary<string, int>(activeFactIds, StringComparer.Ordinal),
        RetainedControlIds = retainedControlIds.ToList(), ActiveDigest = Convert.ToHexString(activeDigest), ActiveFactCount = activeFactCount, ActiveFindingCount = activeFindingCount,
        ActiveDecisionCount = activeDecisionCount, ActiveSeq = activeSeq, ActiveToolCalls = activeToolCalls, ActiveErrors = activeErrors, SealGeneration = sealGeneration,
        CurrentTurnId = CurrentTurnId, CurrentTurnRevision = CurrentTurnRevision, LastSealed = CopySummary(lastSealed), PendingSeal = CopySummary(pendingSeal), RecentSummaries = recentSummaries.Select(CopySummary).ToList(),
    };

    public TurnAuditHotVersion CaptureVersion(long walSequence) => new(CaptureCheckpoint(), walSequence);

    public bool RestoreCheckpoint(TurnAuditCheckpoint checkpoint)
    {
        if (checkpoint.SchemaVersion != 1 || checkpoint.TeamId != Scope!.TeamId || checkpoint.ScopeKey != Scope.Key("hot")) return false;
        if (activeFactCount != 0 || activeFindings.Count != 0 || receipts.Count != 0 || CurrentTurnId.Length != 0) return false;
        if (checkpoint.SealGeneration < 0 || checkpoint.ActiveSeq < 0 || checkpoint.ActiveFactCount < 0 || checkpoint.ActiveFindingCount < 0 || checkpoint.ActiveDecisionCount < 0 || checkpoint.ActiveToolCalls < 0 || checkpoint.ActiveErrors < 0) return false;
        byte[] digest;
        try { digest = Convert.FromHexString(checkpoint.ActiveDigest); } catch { return false; }
        if (digest.Length != activeDigest.Length) return false;
        if (checkpoint.Receipts.Any(r => r.TeamId != Scope.TeamId || string.IsNullOrWhiteSpace(r.IdempotencyKey) || receiptsByKey.ContainsKey(r.IdempotencyKey))) return false;
        Array.Copy(digest, activeDigest, activeDigest.Length);
        activeFacts.AddRange(checkpoint.ActiveFacts); activeFindings.AddRange(checkpoint.ActiveFindings);
        foreach (var pair in checkpoint.ActiveFactIds) activeFactIds[pair.Key] = pair.Value;
        foreach (var id in checkpoint.RetainedControlIds) retainedControlIds.Add(id);
        activeTools.AddRange(checkpoint.ActiveTools); activeRules.AddRange(checkpoint.ActiveRules);
        foreach (var key in checkpoint.WarningKeys) AddWarningKey(key);
        foreach (var pair in checkpoint.Cooldowns) Cooldowns[pair.Key] = pair.Value;
        foreach (var pair in checkpoint.ToolFailureWindows) ToolFailureWindows[pair.Key] = pair.Value.ToList();
        foreach (var receipt in checkpoint.Receipts) { var owned = CloneReceipt(receipt); receipts.Add(owned); receiptsByKey[owned.IdempotencyKey] = owned; }
        ActiveFactCountSetter(checkpoint.ActiveFactCount); activeFindingCount = checkpoint.ActiveFindingCount; activeDecisionCount = checkpoint.ActiveDecisionCount; activeSeq = checkpoint.ActiveSeq;
        activeToolCalls = checkpoint.ActiveToolCalls; activeErrors = checkpoint.ActiveErrors; sealGeneration = checkpoint.SealGeneration;
        CurrentTurnId = checkpoint.CurrentTurnId ?? ""; CurrentTurnRevision = checkpoint.CurrentTurnRevision ?? ""; lastSealed = checkpoint.LastSealed; pendingSeal = checkpoint.PendingSeal;
        recentSummaries.AddRange(checkpoint.RecentSummaries.Select(CopySummary));
        return true;
    }

    private void ActiveFactCountSetter(int value) => activeFactCount = value;

    private static FactBase CloneFact(FactBase fact) => fact switch
    {
        SessionFact s => s with { },
        TurnFact t => t with
        {
            SelfIds = new List<string>(t.SelfIds ?? new()),
            Usage = t.Usage is null ? null : t.Usage with { NullReasons = new List<string>(t.Usage.NullReasons ?? new()) },
        },
        ToolCallFact tool => tool with { ParamFacts = tool.ParamFacts is null ? null : tool.ParamFacts.Select(p => p with { }).ToList() },
        DecisionRecord decision => decision with
        {
            EvidenceRefs = new List<string>(decision.EvidenceRefs ?? new()),
            ResolvedActions = new List<string>(decision.ResolvedActions ?? new()),
            TypedParams = decision.TypedParams is null ? null : new Dictionary<string, System.Text.Json.JsonElement>(decision.TypedParams, StringComparer.Ordinal),
            ContextFlags = decision.ContextFlags is null ? null : decision.ContextFlags with { Extra = decision.ContextFlags.Extra is null ? null : new Dictionary<string, System.Text.Json.JsonElement>(decision.ContextFlags.Extra, StringComparer.Ordinal) },
        },
        _ => AuditJson.Deserialize<FactBase>(AuditJson.SerializeInternal(fact)) ?? throw new InvalidOperationException("audit fact clone failed"),
    };

    private static AuditFinding CloneFinding(AuditFinding finding) => AuditJson.Deserialize<AuditFinding>(AuditJson.SerializeInternal(finding)) ?? throw new InvalidOperationException("audit finding clone failed");

    private static AuditReceipt CloneReceipt(AuditReceipt receipt) => AuditJson.Deserialize<AuditReceipt>(AuditJson.SerializeInternal(receipt)) ?? throw new InvalidOperationException("audit receipt clone failed");

    internal static TurnAuditSummary? CopySummary(TurnAuditSummary? summary) => summary is null ? null : new TurnAuditSummary
    {
        TurnId = summary.TurnId, TurnRevision = summary.TurnRevision, SealedAtMs = summary.SealedAtMs, EntryCount = summary.EntryCount, FactCount = summary.FactCount,
        DecisionCount = summary.DecisionCount, FindingCount = summary.FindingCount, ToolCallCount = summary.ToolCallCount, ErrorCount = summary.ErrorCount,
        ToolNames = new List<string>(summary.ToolNames), RuleIds = new List<string>(summary.RuleIds), Digest = summary.Digest, DigestVersion = summary.DigestVersion,
        ScopeKey = summary.ScopeKey, TeamId = summary.TeamId, WorkspaceId = summary.WorkspaceId, ScopeCanonical = summary.ScopeCanonical, SealGeneration = summary.SealGeneration,
    };
}
