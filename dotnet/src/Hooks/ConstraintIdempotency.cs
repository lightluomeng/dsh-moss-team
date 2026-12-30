using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;

namespace DshMossTeam.Hooks;

public sealed class ConstraintIdempotency
{
    private const long MaxReceiptBytes = 2_000_000;
    private readonly object gate = new();
    private readonly Dictionary<string, Receipt> memory = new(StringComparer.Ordinal);
    public long ReceiptTtlMs { get; set; }
    public int ReceiptMaxCount { get; set; }

    public ConstraintIdempotency()
    {
        if (long.TryParse(Environment.GetEnvironmentVariable("MOSS_TEAM_CONSTRAINT_RECEIPT_TTL_MS"), out var ttl) && ttl > 0) ReceiptTtlMs = ttl;
        if (int.TryParse(Environment.GetEnvironmentVariable("MOSS_TEAM_CONSTRAINT_RECEIPT_MAX_COUNT"), out var max) && max > 0) ReceiptMaxCount = max;
    }

    private sealed record Receipt(string Fingerprint, string State, int Status, string ResponseJson, string Checksum);

    public IResult Execute(HttpContext ctx, ConstraintRuleSetStore store, string action, string payload, Func<(int Status, object Body)> operation)
    {
        var key = ctx.Request.Headers["Idempotency-Key"].ToString().Trim();
        if (key.Length == 0) { var (status, body) = operation(); return Results.Json(body, statusCode: status); }
        if (key.Length > 128 || key.Any(c => c < 0x21 || c > 0x7e))
            return Conflict("invalid_idempotency_key", "Idempotency-Key must be 1-128 printable ASCII characters", 400);
        var fingerprint = SHA256.HashData(Encoding.UTF8.GetBytes(action + "\n" + payload));
        var fp = Convert.ToHexString(fingerprint).ToLowerInvariant();
        var keyHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();
        var path = store.RuleSetFilePath is null ? null : store.RuleSetFilePath + ".receipt-" + keyHash + ".json";
        lock (gate)
        {
            store.EnsureWriter();
            var existing = Load(path, key, fp);
            if (existing is not null)
            {
                if (!string.Equals(existing.Fingerprint, fp, StringComparison.Ordinal)) return Conflict("idempotency_conflict", "Idempotency-Key was already used with a different action or payload", 409);
                if (existing.State == "done") return Json(existing.Status, existing.ResponseJson);
                return Conflict("idempotency_reconcile_required", "previous attempt with this Idempotency-Key did not record an outcome; reconcile real state before retry", 503);
            }
            if (store.RuleSetFilePath is not null) CollectExpiredReceipts(store.RuleSetFilePath + ".receipt-");
            var pending = Make(fp, "pending", 0, "");
            if (!TrySave(path, key, pending)) return Conflict("idempotency_receipt_write_failed", "cannot persist idempotency receipt", 500);
            if (int.TryParse(Environment.GetEnvironmentVariable("MOSS_TEAM_CONSTRAINT_TEST_PENDING_HOLD_MS"), out var holdMs) && holdMs > 0) Thread.Sleep(Math.Min(holdMs, 30000));
            (int Status, object Body) result;
            string json;
            try
            {
                result = operation();
                json = JsonSerializer.Serialize(result.Body);
            }
            catch
            {
                try { if (path is not null) { File.Delete(path); DurableFs.FlushDirectory(Path.GetDirectoryName(path)); } else memory.Remove(key); } catch { }
                throw;
            }
            var done = Make(fp, "done", result.Status, json);
            if (!TrySave(path, key, done))
            {
                if (path is null) memory[key] = pending;
                return Conflict("idempotency_receipt_write_failed", "operation committed but idempotency receipt could not be finalized; reconcile state before retry", 500);
            }
            return Json(result.Status, json);
        }
    }

    private static Receipt Make(string fingerprint, string state, int status, string responseJson)
    {
        var checksum = Checksum(fingerprint, state, status, responseJson);
        return new Receipt(fingerprint, state, status, responseJson, checksum);
    }

    private static string Checksum(string fingerprint, string state, int status, string responseJson) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(fingerprint + "\n" + state + "\n" + status + "\n" + responseJson))).ToLowerInvariant();

    private void CollectExpiredReceipts(string receiptPrefix)
    {
        try
        {
            if (ReceiptTtlMs <= 0 || ReceiptMaxCount <= 0) return;
            var directory = Path.GetDirectoryName(receiptPrefix);
            if (string.IsNullOrEmpty(directory) || !Directory.Exists(directory)) return;
            var prefix = Path.GetFileName(receiptPrefix);
            var receipts = Directory.EnumerateFiles(directory)
                .Where(candidate =>
                {
                    var name = Path.GetFileName(candidate);
                    if (!name.StartsWith(prefix, StringComparison.Ordinal) || !name.EndsWith(".json", StringComparison.Ordinal)) return false;
                    var hash = name.Substring(prefix.Length, name.Length - prefix.Length - 5);
                    return hash.Length == 64 && hash.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));
                })
                .Select(candidate => new { Path = candidate, Modified = File.GetLastWriteTimeUtc(candidate) })
                .OrderBy(candidate => candidate.Modified)
                .ToList();
            var total = receipts.Count;
            var removed = false;
            var cutoff = DateTime.UtcNow - TimeSpan.FromMilliseconds(Math.Min(ReceiptTtlMs, TimeSpan.FromDays(3650).TotalMilliseconds));
            foreach (var candidate in receipts)
            {
                if (total < ReceiptMaxCount) break;
                if (candidate.Modified > cutoff) continue;
                Receipt? receipt;
                try { receipt = Load(candidate.Path, "", ""); }
                catch { continue; }
                if (receipt is null || receipt.State != "done") continue;
                try
                {
                    File.Delete(candidate.Path);
                    if (File.Exists(candidate.Path)) continue;
                    total -= 1;
                    removed = true;
                }
                catch { }
            }
            if (removed) { try { DurableFs.FlushDirectory(directory); } catch { } }
        }
        catch { }
    }

    private Receipt? Load(string? path, string key, string expectedFingerprint)
    {
        if (path is null)
        {
            if (!memory.TryGetValue(key, out var item)) return null;
            Validate(item.Fingerprint, item.State, item.Status, item.ResponseJson, item.Checksum);
            return item;
        }
        if (!File.Exists(path)) return null;
        try
        {
            var info = new FileInfo(path);
            if (info.Length > MaxReceiptBytes) throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "idempotency receipt is oversized");
            using var document = JsonDocument.Parse(File.ReadAllText(path));
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object) throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "idempotency receipt must be an object");
            var names = root.EnumerateObject().Select(p => p.Name).OrderBy(n => n, StringComparer.Ordinal).ToArray();
            var expected = new[] { "Checksum", "Fingerprint", "ResponseJson", "State", "Status" };
            if (!names.SequenceEqual(expected)) throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "idempotency receipt schema invalid");
            var fingerprint = root.GetProperty("Fingerprint").GetString();
            var state = root.GetProperty("State").GetString();
            var status = root.GetProperty("Status").GetInt32();
            var response = root.GetProperty("ResponseJson").GetString();
            var checksum = root.GetProperty("Checksum").GetString();
            if (fingerprint is null || state is null || response is null || checksum is null) throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "idempotency receipt has null fields");
            Validate(fingerprint, state, status, response, checksum);
            return new Receipt(fingerprint, state, status, response, checksum);
        }
        catch (ConstraintSupplyException) { throw; }
        catch (JsonException) { throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "idempotency receipt is corrupt"); }
        catch (Exception error) when (error is InvalidOperationException or FormatException or OverflowException or KeyNotFoundException) { throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "idempotency receipt schema types invalid"); }
        catch (IOException) { throw new ConstraintSupplyException(500, "idempotency_receipt_io_error", "cannot read idempotency receipt"); }
        catch (UnauthorizedAccessException) { throw new ConstraintSupplyException(500, "idempotency_receipt_io_error", "cannot read idempotency receipt"); }
    }

    private static void Validate(string fingerprint, string state, int status, string response, string checksum)
    {
        if (fingerprint.Length != 64 || !fingerprint.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "idempotency receipt fingerprint invalid");
        if (state is not ("pending" or "done")) throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "idempotency receipt state invalid");
        if (state == "pending" && (status != 0 || response.Length != 0)) throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "pending receipt invariant invalid");
        if (state == "done")
        {
            if (status < 200 || status > 299 || response.Length == 0) throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "done receipt status or body invalid");
            try { using var parsed = JsonDocument.Parse(response); } catch (JsonException) { throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "done receipt response is not JSON"); }
        }
        if (!string.Equals(checksum, Checksum(fingerprint, state, status, response), StringComparison.Ordinal)) throw new ConstraintSupplyException(500, "idempotency_receipt_corrupt", "idempotency receipt checksum mismatch");
    }

    private bool TrySave(string? path, string key, Receipt receipt)
    {
        if (path is null) { memory[key] = receipt; return true; }
        var temp = path + ".tmp-" + Guid.NewGuid().ToString("N");
        try
        {
            var directory = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(receipt);
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                stream.Write(bytes);
                stream.Flush(true);
            }
            DurableFs.RestrictPermissions(temp);
            File.Move(temp, path, overwrite: true);
            DurableFs.FlushDirectory(Path.GetDirectoryName(path));
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            try { if (File.Exists(temp)) { File.Delete(temp); DurableFs.FlushDirectory(Path.GetDirectoryName(temp)); } } catch { }
            return false;
        }
    }

    private static IResult Json(int status, string json) => Results.Text(json, "application/json", Encoding.UTF8, status);

    private static IResult Conflict(string code, string message, int status) => Results.Json(new { ok = false, error = new { code, message, retryable = status >= 500 } }, statusCode: status);
}
