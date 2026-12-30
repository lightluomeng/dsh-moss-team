using System.Text.Json;

namespace DshMossTeam.Hooks;

internal sealed class ConstraintWriterLease
{
    internal const string FileSuffix = ".writer.lock";
    private static readonly object registryGate = new();
    private static readonly Dictionary<string, ConstraintWriterLease> held = new(StringComparer.Ordinal);
    private FileStream? stream;

    internal bool IsHeld => stream is not null;

    internal static string LockPathFor(string ruleSetFile) => ruleSetFile + FileSuffix;

    private static string KeyFor(string ruleSetFile)
    {
        var full = Path.GetFullPath(ruleSetFile);
        return OperatingSystem.IsWindows() ? full.ToUpperInvariant() : full;
    }

    internal static ConstraintWriterLease? TryAcquire(string ruleSetFile, out bool busy)
    {
        busy = false;
        var key = KeyFor(ruleSetFile);
        lock (registryGate)
        {
            if (held.TryGetValue(key, out var existing) && existing.IsHeld) return existing;
            var path = LockPathFor(ruleSetFile);
            try
            {
                var directory = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
                var share = OperatingSystem.IsWindows() ? FileShare.Read : FileShare.None;
                var opened = new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, share);
                var lease = new ConstraintWriterLease { stream = opened };
                held[key] = lease;
                lease.WriteOwner();
                return lease;
            }
            catch (IOException error) when (IsSharingViolation(error))
            {
                busy = true;
                return null;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or NotSupportedException)
            {
                return null;
            }
        }
    }

    private static bool IsSharingViolation(IOException error)
    {
        var code = error.HResult & 0xFFFF;
        return OperatingSystem.IsWindows() ? code is 32 or 33 : code is 11 or 35;
    }

    private void WriteOwner()
    {
        try
        {
            var bytes = JsonSerializer.SerializeToUtf8Bytes(new
            {
                pid = Environment.ProcessId,
                acquiredAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                machine = Environment.MachineName,
            });
            stream!.SetLength(0);
            stream.Write(bytes, 0, bytes.Length);
            stream.Flush(true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or NotSupportedException) { }
    }

    private void Release()
    {
        var opened = stream;
        stream = null;
        opened?.Dispose();
    }

    internal static void ReleaseAllForTests()
    {
        lock (registryGate)
        {
            foreach (var lease in held.Values) lease.Release();
            held.Clear();
        }
    }
}
