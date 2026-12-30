using System.Globalization;
using DshMossTeam.Audit;

namespace DshMossTeam.Host;

public static class TurnAuditSealBinding
{
    public static void Write(ITurnAuditJournalStore store, TurnAuditSummary summary)
    {
        var key = "seal:" + summary.TurnId + ":" + summary.TurnRevision + ":" + summary.SealGeneration.ToString(CultureInfo.InvariantCulture) + ":" + summary.DigestVersion + ":" + summary.Digest;
        try { store.AppendAsync(summary.TeamId, summary.ScopeKey, key, summary).GetAwaiter().GetResult(); }
        catch (InvalidOperationException ex) when (ex.Message.Contains("idempotency conflict", StringComparison.Ordinal))
        {
            var semantic = AuditJson.Deserialize<TurnAuditSummary>(AuditJson.SerializeInternal(summary)) ?? throw new InvalidOperationException("seal summary copy failed; fail-closed");
            semantic.SealedAtMs = 0;
            semantic.WorkspaceId = "";
            semantic.SealGeneration = 0;
            var semanticHash = AuditJson.Sha256Hex(AuditJson.Canonicalize(AuditJson.SerializeInternal(semantic)))[..16];
            var recoveryKey = "seal-recovery:" + summary.TurnId + ":" + summary.TurnRevision + ":" + summary.SealGeneration.ToString(CultureInfo.InvariantCulture) + ":" + summary.DigestVersion + ":" + summary.Digest + ":" + semanticHash;
            store.AppendAsync(summary.TeamId, summary.ScopeKey, recoveryKey, summary).GetAwaiter().GetResult();
        }
    }
}
