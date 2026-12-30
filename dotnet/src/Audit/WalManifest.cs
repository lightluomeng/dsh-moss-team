using System.Security.Cryptography;
using System.Text;

namespace DshMossTeam.Audit;

public sealed class WalSegmentEntry
{
    public string Id { get; set; } = "";
    public long MaxSeq { get; set; }
    public bool Sealed { get; set; }
    public string FileName { get; set; } = "";
}

public sealed class WalManifest
{
    public int SchemaVersion { get; set; } = 2;
    public string TeamId { get; set; } = "";
    public string ScopeKey { get; set; } = "";
    public long Generation { get; set; }
    public string ActiveId { get; set; } = "";
    public string ActiveFileName { get; set; } = "";
    public long ActiveMaxSeq { get; set; }
    public List<WalSegmentEntry> Sealed { get; set; } = new();
    public long CommittedCheckpointAppliedWalSequence { get; set; }
    public string Checksum { get; set; } = "";
}

public readonly record struct WalManifestLoad(bool Exists, bool Valid, WalManifest? Manifest, string Error);

public static class WalManifestCodec
{
    public static string Checksum(WalManifest manifest)
    {
        var copy = AuditJson.Deserialize<WalManifest>(AuditJson.SerializeInternal(manifest))!;
        copy.Checksum = "";
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(AuditJson.Canonicalize(AuditJson.SerializeInternal(copy)))));
    }

    public static string Serialize(WalManifest manifest)
    {
        if (!ValidateShape(manifest, out var error)) throw new InvalidDataException(error);
        manifest.Checksum = Checksum(manifest);
        return AuditJson.Canonicalize(AuditJson.SerializeInternal(manifest));
    }

    public static bool TryParse(string json, string teamId, string scopeKey, out WalManifest? manifest, out string error)
    {
        manifest = null;
        try { manifest = AuditJson.Deserialize<WalManifest>(json); } catch { error = "manifest-json-invalid"; return false; }
        if (manifest is null) { error = "manifest-null"; return false; }
        if (manifest.SchemaVersion != 2) { error = "manifest-schema"; return false; }
        if (manifest.TeamId != teamId || manifest.ScopeKey != scopeKey) { error = "manifest-scope"; return false; }
        if (string.IsNullOrEmpty(manifest.Checksum) || manifest.Checksum != Checksum(manifest)) { error = "manifest-checksum"; return false; }
        if (!ValidateShape(manifest, out error)) return false;
        return true;
    }

    private static bool ValidateShape(WalManifest m, out string error)
    {
        error = "";
        if (string.IsNullOrEmpty(m.TeamId) || string.IsNullOrEmpty(m.ScopeKey) || string.IsNullOrEmpty(m.ActiveId) || m.Generation < 1 || m.ActiveMaxSeq < 0 || m.CommittedCheckpointAppliedWalSequence < 0) { error = "manifest-fields"; return false; }
        if (!ValidFileName(m.ActiveFileName)) { error = "manifest-file-name"; return false; }
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var fileNames = new HashSet<string>(StringComparer.Ordinal);
        long prior = m.CommittedCheckpointAppliedWalSequence;
        foreach (var s in m.Sealed)
        {
            if (string.IsNullOrEmpty(s.Id) || !s.Sealed || !ValidFileName(s.FileName) || s.FileName == m.ActiveFileName || !ids.Add(s.Id) || !fileNames.Add(s.FileName) || s.MaxSeq <= prior) { error = "manifest-segment-order"; return false; }
            prior = s.MaxSeq;
        }
        if (!ids.Add(m.ActiveId) || m.ActiveMaxSeq < prior) { error = "manifest-active"; return false; }
        return true;
    }

    private static bool ValidFileName(string name) => !string.IsNullOrEmpty(name) && name == Path.GetFileName(name) && name != "." && name != ".." && !name.Contains('\\') && !name.Contains('/');
}

public sealed class WalManifestStore
{
    private readonly Func<string, string, string> directory;

    public WalManifestStore(Func<string, string, string> directory) { this.directory = directory; }

    private static string Hash(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value))).ToLowerInvariant();

    internal string PathFor(string teamId, string scopeKey) => Path.Combine(directory(teamId, scopeKey), "wal-manifest-" + Hash(teamId + "\n" + scopeKey) + ".json");

    public void Save(WalManifest manifest)
    {
        var target = PathFor(manifest.TeamId, manifest.ScopeKey);
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        var temp = target + ".tmp-" + Guid.NewGuid().ToString("N");
        var bytes = Encoding.UTF8.GetBytes(WalManifestCodec.Serialize(manifest));
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            File.Move(temp, target, true);
            FileTurnAuditCheckpointStore.SyncDirectory(Path.GetDirectoryName(target)!);
        }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    public WalManifestLoad Load(string teamId, string scopeKey)
    {
        var target = PathFor(teamId, scopeKey);
        if (!File.Exists(target)) return new(false, true, null, "");
        try
        {
            if (new FileInfo(target).Length > 4 * 1024 * 1024) return new(true, false, null, "manifest-too-large");
            var parsed = WalManifestCodec.TryParse(File.ReadAllText(target), teamId, scopeKey, out var manifest, out var error);
            if (!parsed) return new(true, false, null, error);
            var root = Path.GetDirectoryName(target)!;
            if (!File.Exists(Path.Combine(root, manifest!.ActiveFileName))) return new(true, false, null, "manifest-active-missing");
            if (manifest.Sealed.Any(s => !File.Exists(Path.Combine(root, s.FileName)))) return new(true, false, null, "manifest-sealed-missing");
            return new(true, true, manifest, "");
        }
        catch (Exception ex) { return new(true, false, null, ex.GetType().Name); }
    }
}
