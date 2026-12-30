namespace DshMossTeam.Audit;

public sealed class TurnAuditCheckpoint
{
    public int SchemaVersion { get; set; } = 1;
    public string TeamId { get; set; } = "";
    public string ScopeKey { get; set; } = "";
    public List<FactBase> ActiveFacts { get; set; } = new();
    public List<AuditFinding> ActiveFindings { get; set; } = new();
    public List<AuditReceipt> Receipts { get; set; } = new();
    public Dictionary<string, long> Cooldowns { get; set; } = new();
    public Dictionary<string, List<long>> ToolFailureWindows { get; set; } = new();
    public List<string> WarningKeys { get; set; } = new();
    public List<string> ActiveTools { get; set; } = new();
    public List<string> ActiveRules { get; set; } = new();
    public Dictionary<string, int> ActiveFactIds { get; set; } = new();
    public List<string> RetainedControlIds { get; set; } = new();
    public string ActiveDigest { get; set; } = "";
    public int ActiveFactCount { get; set; }
    public int ActiveFindingCount { get; set; }
    public int ActiveDecisionCount { get; set; }
    public long ActiveSeq { get; set; }
    public int ActiveToolCalls { get; set; }
    public int ActiveErrors { get; set; }
    public long SealGeneration { get; set; }
    public string CurrentTurnId { get; set; } = "";
    public string CurrentTurnRevision { get; set; } = "";
    public TurnAuditSummary? LastSealed { get; set; }
    public TurnAuditSummary? PendingSeal { get; set; }
    public List<TurnAuditSummary> RecentSummaries { get; set; } = new();
    public string Checksum { get; set; } = "";
    public long WriteVersion { get; set; }
    public long AppliedWalSequence { get; set; }
}

public readonly record struct TurnAuditCheckpointLoad(bool Exists, bool Valid, TurnAuditCheckpoint? Checkpoint, string Error);

public sealed class TurnAuditWalRecord
{
    public int SchemaVersion { get; set; } = 1;
    public string TeamId { get; set; } = "";
    public string ScopeKey { get; set; } = "";
    public long Sequence { get; set; }
    public string TurnId { get; set; } = "";
    public string TurnRevision { get; set; } = "";
    public string IdempotencyKey { get; set; } = "";
    public string RequestHash { get; set; } = "";
    public string Kind { get; set; } = "";
    public List<FactBase> Facts { get; set; } = new();
    public List<AuditFinding> Findings { get; set; } = new();
    public long NowMs { get; set; }
    public string Checksum { get; set; } = "";
}

public readonly record struct TurnAuditWalLoad(bool Exists, bool Valid, List<TurnAuditWalRecord> Records, string Error);

public interface ITurnAuditCheckpointStore
{
    TurnAuditCheckpointLoad Load(string teamId, string scopeKey);
    bool TryGetKnownCommit(string teamId, string scopeKey, out long writeVersion, out long appliedWalSequence, out string error) { writeVersion = 0; appliedWalSequence = 0; error = ""; return false; }
    bool TryGetKnownWalSequence(string teamId, string scopeKey, out long sequence) { sequence = 0; return false; }
    void Save(TurnAuditCheckpoint checkpoint);
    IDisposable? Acquire(string teamId, string scopeKey) => null;
    TurnAuditWalLoad LoadWal(string teamId, string scopeKey) => new(false, true, new(), "");
    long GetWalSequence(string teamId, string scopeKey) => 0;
    long GetWalLength(string teamId, string scopeKey) => 0;
    void ResetWal(string teamId, string scopeKey, long appliedSequence) => throw new NotSupportedException("wal reset unavailable");
    long RotateWal(string teamId, string scopeKey) => throw new NotSupportedException("wal rotate unavailable");
    void AppendWal(string teamId, string scopeKey, TurnAuditWalRecord record) => throw new NotSupportedException("wal unavailable");
}

public sealed class FileTurnAuditCheckpointStore : ITurnAuditCheckpointStore
{
    private const long MaxCheckpointBytes = 64L * 1024 * 1024;
    private const long MaxWalSegmentBytes = 16L * 1024 * 1024;
    private readonly Func<string, string> directoryResolver;
    private readonly bool groupCommit;
    private readonly object walBatchGate = new();
    private readonly Queue<WalBatchItem> walBatch = new();
    private bool walBatchLeaderActive;
    private int walBatchPending;
    private long walFsyncCount;
    public Action? WalBeforeFlush { get; set; }
    private sealed class WalBatchItem
    {
        public required byte[] Bytes { get; init; }
        public required long Sequence { get; init; }
        public TaskCompletionSource Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }
    private readonly object knownCommitGate = new();
    private (string Path, long Length, long LastWriteTicks, long WriteVersion, long AppliedWalSequence)? knownCommit;
    private long walAppendCount;
    private long walBytesWritten;
    private long walFlushTicks;
    private long walFlushMaxTicks;
    private long checkpointSaveCount;
    private long checkpointSaveTicks;
    private long walResetCount;
    private long walResetTicks;
    private readonly object knownWalGate = new();
    private (string Path, long Length, long LastWriteTicks, long Sequence)? knownWalSequence;
    public long WalAppendCount => Interlocked.Read(ref walAppendCount);
    public int PendingWalBatchCount => Volatile.Read(ref walBatchPending);
    public long WalFsyncCount => Interlocked.Read(ref walFsyncCount);
    public long WalBytesWritten => Interlocked.Read(ref walBytesWritten);
    public long WalFlushTicks => Interlocked.Read(ref walFlushTicks);
    public long WalFlushMaxTicks => Interlocked.Read(ref walFlushMaxTicks);
    public long CheckpointSaveCount => Interlocked.Read(ref checkpointSaveCount);
    public long CheckpointSaveTicks => Interlocked.Read(ref checkpointSaveTicks);
    public long WalResetCount => Interlocked.Read(ref walResetCount);
    public long WalResetTicks => Interlocked.Read(ref walResetTicks);

    public bool TryGetKnownWalSequence(string teamId, string scopeKey, out long sequence)
    {
        sequence = 0;
        var file = WalFor(teamId, scopeKey, ensureDirectory: false);
        var info = new FileInfo(file);
        if (!info.Exists) return false;
        lock (knownWalGate)
        {
            if (knownWalSequence is { } known && known.Path == file && known.Length == info.Length && known.LastWriteTicks == info.LastWriteTimeUtc.Ticks)
            {
                sequence = known.Sequence;
                return true;
            }
        }
        return false;
    }

    private void RememberWalSequence(string file, long sequence)
    {
        var info = new FileInfo(file);
        lock (knownWalGate) knownWalSequence = (file, info.Length, info.LastWriteTimeUtc.Ticks, sequence);
    }
    public Action<string>? StageFault { get; set; }

    public bool TryGetKnownCommit(string teamId, string scopeKey, out long writeVersion, out long appliedWalSequence, out string error)
    {
        writeVersion = 0;
        appliedWalSequence = 0;
        error = "";
        var file = PathFor(teamId, scopeKey, ensureDirectory: false);
        var info = new FileInfo(file);
        if (!info.Exists) return false;
        lock (knownCommitGate)
        {
            if (knownCommit is { } known && known.Path == file && known.Length == info.Length && known.LastWriteTicks == info.LastWriteTimeUtc.Ticks)
            {
                writeVersion = known.WriteVersion;
                appliedWalSequence = known.AppliedWalSequence;
                return true;
            }
        }
        return false;
    }

    private void RememberCommit(string file, TurnAuditCheckpoint checkpoint)
    {
        var info = new FileInfo(file);
        lock (knownCommitGate) knownCommit = (file, info.Length, info.LastWriteTimeUtc.Ticks, checkpoint.WriteVersion, checkpoint.AppliedWalSequence);
    }

    public FileTurnAuditCheckpointStore(Func<string, string> directoryResolver) : this(directoryResolver, false) { }

    public FileTurnAuditCheckpointStore(Func<string, string> directoryResolver, bool groupCommit)
    {
        this.directoryResolver = directoryResolver ?? throw new ArgumentNullException(nameof(directoryResolver));
        this.groupCommit = groupCommit;
    }

    private string PathFor(string teamId, string scopeKey, bool ensureDirectory = true)
    {
        if (string.IsNullOrWhiteSpace(teamId) || string.IsNullOrWhiteSpace(scopeKey)) throw new ArgumentException("checkpoint team/scope required");
        var directory = directoryResolver(teamId);
        if (string.IsNullOrWhiteSpace(directory)) throw new InvalidOperationException("checkpoint directory unavailable; fail-closed");
        if (ensureDirectory) Directory.CreateDirectory(directory);
        return Path.Combine(directory, AuditJson.Sha256Hex(teamId + "\n" + scopeKey) + ".checkpoint.json");
    }

    private static string Checksum(TurnAuditCheckpoint checkpoint)
    {
        var copy = AuditJson.Deserialize<TurnAuditCheckpoint>(AuditJson.SerializeInternal(checkpoint)) ?? throw new InvalidOperationException("checkpoint copy failed");
        copy.Checksum = "";
        return AuditJson.Sha256Hex(AuditJson.Canonicalize(AuditJson.SerializeInternal(copy)));
    }

    public TurnAuditCheckpointLoad Load(string teamId, string scopeKey)
    {
        StageFault?.Invoke("load-before-read");
        var file = PathFor(teamId, scopeKey);
        if (!File.Exists(file)) return new(false, false, null, "missing");
        try
        {
            if (new FileInfo(file).Length > MaxCheckpointBytes) return new(true, false, null, "checkpoint-too-large");
            var checkpoint = AuditJson.Deserialize<TurnAuditCheckpoint>(File.ReadAllText(file));
            if (checkpoint is null || checkpoint.SchemaVersion != 1 || checkpoint.TeamId != teamId || checkpoint.ScopeKey != scopeKey) return new(true, false, null, "invalid-identity");
            if (string.IsNullOrWhiteSpace(checkpoint.Checksum) || checkpoint.Checksum != Checksum(checkpoint)) return new(true, false, null, "checksum-mismatch");
            RememberCommit(file, checkpoint);
            return new(true, true, checkpoint, "");
        }
        catch (Exception ex) { return new(true, false, null, ex.GetType().Name); }
    }

    public void Save(TurnAuditCheckpoint checkpoint)
    {
        if (checkpoint.SchemaVersion != 1 || string.IsNullOrWhiteSpace(checkpoint.TeamId) || string.IsNullOrWhiteSpace(checkpoint.ScopeKey)) throw new InvalidOperationException("invalid checkpoint identity; fail-closed");
        var file = PathFor(checkpoint.TeamId, checkpoint.ScopeKey);
        long priorVersion = 0;
        if (File.Exists(file))
        {
            if (new FileInfo(file).Length > MaxCheckpointBytes) throw new IOException("existing checkpoint too large; refusing overwrite");
            var prior = AuditJson.Deserialize<TurnAuditCheckpoint>(File.ReadAllText(file));
            if (prior is null || prior.SchemaVersion != 1 || prior.TeamId != checkpoint.TeamId || prior.ScopeKey != checkpoint.ScopeKey || prior.Checksum != Checksum(prior)) throw new IOException("existing checkpoint invalid; refusing overwrite");
            priorVersion = prior.WriteVersion;
        }
        checkpoint.WriteVersion = priorVersion + 1;
        checkpoint.Checksum = Checksum(checkpoint);
        var json = AuditJson.Canonicalize(AuditJson.SerializeInternal(checkpoint));
        if (System.Text.Encoding.UTF8.GetByteCount(json) > MaxCheckpointBytes) throw new InvalidOperationException("checkpoint-too-large");
        var saveStarted = System.Diagnostics.Stopwatch.GetTimestamp();
        var temp = file + ".tmp-" + Environment.ProcessId + "-" + Guid.NewGuid().ToString("N");
        try
        {
            StageFault?.Invoke("save-before-write");
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                var bytes = System.Text.Encoding.UTF8.GetBytes(json);
                stream.Write(bytes, 0, bytes.Length);
                StageFault?.Invoke("save-after-write");
                StageFault?.Invoke("save-before-flush");
                stream.Flush(flushToDisk: true);
                StageFault?.Invoke("save-after-flush");
            }
            StageFault?.Invoke("save-before-move");
            File.Move(temp, file, overwrite: true);
            StageFault?.Invoke("save-after-move");
            StageFault?.Invoke("save-before-dir-sync");
            SyncDirectory(Path.GetDirectoryName(file)!);
            RememberCommit(file, checkpoint);
            StageFault?.Invoke("save-after-dir-sync");
        }
        finally
        {
            if (File.Exists(temp)) File.Delete(temp);
            Interlocked.Increment(ref checkpointSaveCount);
            Interlocked.Add(ref checkpointSaveTicks, System.Diagnostics.Stopwatch.GetTimestamp() - saveStarted);
        }
    }

    internal static void SyncDirectory(string directory)
    {
        if (!OperatingSystem.IsWindows()) return;
        using var handle = CreateFileW(directory, 0x40000000, 0x00000007, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
        if (handle.IsInvalid) throw new IOException("directory fsync open failed");
        if (!FlushFileBuffers(handle)) throw new IOException("directory fsync failed");
    }

    private string WalFor(string teamId, string scopeKey, bool ensureDirectory = true) => PathFor(teamId, scopeKey, ensureDirectory) + ".wal";

    private string WalBaseFor(string teamId, string scopeKey) => WalFor(teamId, scopeKey) + ".base";

    private static string WalChecksum(TurnAuditWalRecord record)
    {
        var checksum = record.Checksum;
        record.Checksum = "";
        try { return AuditJson.Sha256Hex(AuditJson.Canonicalize(AuditJson.SerializeInternal(record))); }
        finally { record.Checksum = checksum; }
    }

    public TurnAuditWalLoad LoadWal(string teamId, string scopeKey)
    {
        var file = WalFor(teamId, scopeKey);
        var baseFile = WalBaseFor(teamId, scopeKey);
        var baseline = 0L;
        if (File.Exists(baseFile) && (new FileInfo(baseFile).Length > 64 || !long.TryParse(File.ReadAllText(baseFile), System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out baseline) || baseline < 0)) return new(true, false, new(), "wal-base-invalid");
        var root = Path.GetDirectoryName(file)!;
        var manifestLoad = new WalManifestStore((_, _) => root).Load(teamId, scopeKey);
        List<string> segments;
        if (manifestLoad.Exists)
        {
            if (!manifestLoad.Valid || manifestLoad.Manifest is null) return new(true, false, new(), manifestLoad.Error);
            segments = manifestLoad.Manifest.Sealed.Select(x => Path.Combine(root, x.FileName)).Concat(new[] { Path.Combine(root, manifestLoad.Manifest.ActiveFileName) }).ToList();
        }
        else segments = Directory.GetFiles(root, Path.GetFileName(file) + ".sealed.*").OrderBy(x => x, StringComparer.Ordinal).Concat(new[] { file }).Where(File.Exists).ToList();
        if (segments.Count == 0) return new(false, true, new(), "");
        try
        {
            var records = new List<TurnAuditWalRecord>();
            foreach (var segment in segments)
            {
            if (new FileInfo(segment).Length > MaxWalSegmentBytes) return new(true, false, new(), "wal-segment-too-large");
            var raw = File.ReadAllText(segment);
            if (!raw.EndsWith('\n'))
            {
                return new(true, false, new(), "wal-torn-tail");
            }
            var lines = raw.Split('\n');
            for (var i = 0; i < lines.Length; i++)
            {
                var line = lines[i];
                if (line.Length == 0) continue;
                if (i == lines.Length - 1 && !raw.EndsWith('\n')) break;
                var record = AuditJson.Deserialize<TurnAuditWalRecord>(line);
                if (record is null || record.SchemaVersion != 1 || record.TeamId != teamId || record.ScopeKey != scopeKey || string.IsNullOrEmpty(record.Checksum) || record.Checksum != WalChecksum(record)) return new(true, false, new(), "wal-record-invalid");
                if (record.Sequence <= baseline) continue;
                if (record.Sequence != baseline + records.Count + 1) return new(true, false, new(), "wal-sequence-invalid");
                records.Add(record);
            }
            }
            if (!manifestLoad.Exists && segments.Count > 0)
            {
                try
                {
                    var activeName = Path.GetFileName(file);
                    var sealedEntries = Directory.GetFiles(root, activeName + ".sealed.*").Select(x => Path.GetFileName(x)).Select(x => new WalSegmentEntry { Id = x, FileName = x, Sealed = true, MaxSeq = long.Parse(x[(x.LastIndexOf(".sealed.", StringComparison.Ordinal) + ".sealed.".Length)..]) }).OrderBy(x => x.MaxSeq).ToList();
                    var manifest = new WalManifest { TeamId = teamId, ScopeKey = scopeKey, Generation = 1, ActiveId = activeName, ActiveFileName = activeName, ActiveMaxSeq = Math.Max(baseline, records.Count == 0 ? 0 : records[^1].Sequence), CommittedCheckpointAppliedWalSequence = baseline, Sealed = sealedEntries };
                    new WalManifestStore((_, _) => root).Save(manifest);
                }
                catch { }
            }
            return new(true, true, records, "");
        }
        catch (Exception ex) { return new(true, false, new(), ex.GetType().Name); }
    }

    public void AppendWal(string teamId, string scopeKey, TurnAuditWalRecord record)
    {
        if (record.SchemaVersion != 1 || record.TeamId != teamId || record.ScopeKey != scopeKey || record.Sequence <= 0) throw new IOException("wal identity invalid");
        record.Checksum = "";
        var canonicalEmpty = AuditJson.Canonicalize(AuditJson.SerializeInternal(record));
        var marker = "\"checksum\":\"\"";
        var markerAt = canonicalEmpty.IndexOf(marker, StringComparison.Ordinal);
        if (markerAt < 0) throw new IOException("wal canonical checksum field unavailable");
        var checksum = AuditJson.Sha256Hex(canonicalEmpty);
        record.Checksum = checksum;
        var canonical = canonicalEmpty[..markerAt] + "\"checksum\":\"" + checksum + "\"" + canonicalEmpty[(markerAt + marker.Length)..];
        var bytes = System.Text.Encoding.UTF8.GetBytes(canonical + "\n");
        if (groupCommit)
        {
            var item = new WalBatchItem { Bytes = bytes, Sequence = record.Sequence };
            var leader = false;
            lock (walBatchGate)
            {
                walBatch.Enqueue(item);
                Interlocked.Increment(ref walBatchPending);
                if (!walBatchLeaderActive) { walBatchLeaderActive = true; leader = true; }
            }
            if (leader) FlushWalBatches(teamId, scopeKey);
            item.Completion.Task.GetAwaiter().GetResult();
            return;
        }
        var created = !File.Exists(WalFor(teamId, scopeKey)) || new FileInfo(WalFor(teamId, scopeKey)).Length == 0;
        using var stream = new FileStream(WalFor(teamId, scopeKey), FileMode.Append, FileAccess.Write, FileShare.None, 4096, FileOptions.None);
        stream.Write(bytes, 0, bytes.Length);
        var flushStarted = System.Diagnostics.Stopwatch.GetTimestamp();
        stream.Flush(flushToDisk: true);
        Interlocked.Increment(ref walAppendCount);
        Interlocked.Add(ref walBytesWritten, bytes.Length);
        var flushElapsed = System.Diagnostics.Stopwatch.GetTimestamp() - flushStarted;
        Interlocked.Increment(ref walFsyncCount);
        Interlocked.Add(ref walFlushTicks, flushElapsed);
        long priorFlushMax;
        while (flushElapsed > (priorFlushMax = Interlocked.Read(ref walFlushMaxTicks)) && Interlocked.CompareExchange(ref walFlushMaxTicks, flushElapsed, priorFlushMax) != priorFlushMax) { }
        if (created) SyncDirectory(Path.GetDirectoryName(WalFor(teamId, scopeKey))!);
        RememberWalSequence(WalFor(teamId, scopeKey), record.Sequence);
    }

    private void FlushWalBatches(string teamId, string scopeKey)
    {
        while (true)
        {
            List<WalBatchItem> items = [];
            try
            {
                WalBeforeFlush?.Invoke();
                lock (walBatchGate)
                {
                    items = new List<WalBatchItem>(walBatch);
                    walBatch.Clear();
                }
                items.Sort((left, right) => left.Sequence.CompareTo(right.Sequence));
                var file = WalFor(teamId, scopeKey);
                var created = !File.Exists(file) || new FileInfo(file).Length == 0;
                using var stream = new FileStream(file, FileMode.Append, FileAccess.Write, FileShare.None, 65536, FileOptions.None);
                var byteCount = 0;
                foreach (var item in items) { stream.Write(item.Bytes, 0, item.Bytes.Length); byteCount += item.Bytes.Length; }
                var flushStarted = System.Diagnostics.Stopwatch.GetTimestamp();
                stream.Flush(flushToDisk: true);
                var flushElapsed = System.Diagnostics.Stopwatch.GetTimestamp() - flushStarted;
                Interlocked.Add(ref walAppendCount, items.Count);
                Interlocked.Add(ref walBytesWritten, byteCount);
                Interlocked.Add(ref walFlushTicks, flushElapsed);
                Interlocked.Increment(ref walFsyncCount);
                long priorFlushMax;
                while (flushElapsed > (priorFlushMax = Interlocked.Read(ref walFlushMaxTicks)) && Interlocked.CompareExchange(ref walFlushMaxTicks, flushElapsed, priorFlushMax) != priorFlushMax) { }
                if (created) SyncDirectory(Path.GetDirectoryName(file)!);
                RememberWalSequence(file, items.Max(x => x.Sequence));
                foreach (var item in items) item.Completion.TrySetResult();
            }
            catch (Exception error)
            {
                foreach (var item in items) item.Completion.TrySetException(error);
            }
            Interlocked.Add(ref walBatchPending, -items.Count);
            lock (walBatchGate)
            {
                if (walBatch.Count == 0) { walBatchLeaderActive = false; return; }
            }
        }
    }

    public long GetWalSequence(string teamId, string scopeKey)
    {
        var file = WalFor(teamId, scopeKey);
        if (TryGetKnownWalSequence(teamId, scopeKey, out var knownSequence)) return knownSequence;
        var baseFile = WalBaseFor(teamId, scopeKey);
        var baseline = File.Exists(baseFile) && long.TryParse(File.ReadAllText(baseFile), out var parsed) ? parsed : 0;
        if (!File.Exists(file))
        {
            var sealedMax = Directory.GetFiles(Path.GetDirectoryName(file)!, Path.GetFileName(file) + ".sealed.*").Select(x => x[(x.LastIndexOf(".sealed.", StringComparison.Ordinal) + ".sealed.".Length)..]).Where(x => x.All(char.IsDigit)).Select(long.Parse).DefaultIfEmpty(0).Max();
            return Math.Max(baseline, sealedMax);
        }
        using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        for (long size = 4096; ; size *= 2)
        {
            var take = (int)Math.Min(size, stream.Length);
            if (take == 0) return baseline;
            stream.Seek(-take, SeekOrigin.End);
            var buffer = new byte[take];
            stream.ReadExactly(buffer);
            var text = System.Text.Encoding.UTF8.GetString(buffer).TrimEnd('\n');
            var start = text.LastIndexOf('\n') + 1;
            var tail = text[start..];
            if (tail.StartsWith('{'))
            {
                try
                {
                    var found = Math.Max(baseline, AuditJson.Deserialize<TurnAuditWalRecord>(tail)?.Sequence ?? 0);
                    RememberWalSequence(file, found);
                    return found;
                }
                catch { return baseline; }
            }
            if (take == stream.Length) return baseline;
        }
    }

    public long GetWalLength(string teamId, string scopeKey)
    {
        var file = WalFor(teamId, scopeKey);
        return File.Exists(file) ? new FileInfo(file).Length : 0;
    }

    public void ResetWal(string teamId, string scopeKey, long appliedSequence)
    {
        if (appliedSequence <= 0) throw new IOException("wal reset requires durable applied sequence");
        var resetStarted = System.Diagnostics.Stopwatch.GetTimestamp();
        lock (knownWalGate) knownWalSequence = null;
        var manifestPath = new WalManifestStore((_, _) => Path.GetDirectoryName(WalFor(teamId, scopeKey))!).PathFor(teamId, scopeKey);
        if (File.Exists(manifestPath)) File.Delete(manifestPath);
        var baseFile = WalBaseFor(teamId, scopeKey);
        var temp = baseFile + ".tmp-" + Guid.NewGuid().ToString("N");
        using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 64, FileOptions.WriteThrough))
        {
            var bytes = System.Text.Encoding.UTF8.GetBytes(appliedSequence.ToString());
            stream.Write(bytes, 0, bytes.Length);
            stream.Flush(true);
        }
        File.Move(temp, baseFile, true);
        SyncDirectory(Path.GetDirectoryName(baseFile)!);
        var file = WalFor(teamId, scopeKey);
        foreach (var segment in Directory.GetFiles(Path.GetDirectoryName(file)!, Path.GetFileName(file) + ".sealed.*"))
        {
            var suffix = segment[(segment.LastIndexOf(".sealed.", StringComparison.Ordinal) + ".sealed.".Length)..];
            if (long.TryParse(suffix, out var sealedMax) && sealedMax <= appliedSequence) File.Delete(segment);
        }
        SyncDirectory(Path.GetDirectoryName(file)!);
        Interlocked.Increment(ref walResetCount);
        Interlocked.Add(ref walResetTicks, System.Diagnostics.Stopwatch.GetTimestamp() - resetStarted);
    }

    public long RotateWal(string teamId, string scopeKey)
    {
        lock (knownWalGate) knownWalSequence = null;
        var file = WalFor(teamId, scopeKey);
        var manifestPath = new WalManifestStore((_, _) => Path.GetDirectoryName(file)!).PathFor(teamId, scopeKey);
        if (File.Exists(manifestPath)) File.Delete(manifestPath);
        if (!File.Exists(file)) return GetWalSequence(teamId, scopeKey);
        var max = GetWalSequence(teamId, scopeKey);
        File.Move(file, file + ".sealed." + max.ToString("D20"));
        SyncDirectory(Path.GetDirectoryName(file)!);
        return max;
    }

    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)]
    private static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    private static extern bool FlushFileBuffers(Microsoft.Win32.SafeHandles.SafeFileHandle handle);

    public IDisposable? Acquire(string teamId, string scopeKey)
    {
        var path = PathFor(teamId, scopeKey);
        var name = "Local\\moss-hot-" + AuditJson.Sha256Hex(path).Substring(0, 32);
        var mutex = new Mutex(false, name);
        try
        {
            if (!mutex.WaitOne(TimeSpan.FromSeconds(10))) { mutex.Dispose(); throw new TimeoutException("hot checkpoint lock timeout"); }
        }
        catch (AbandonedMutexException) { }
        return new Lease(mutex);
    }

    private sealed class Lease : IDisposable
    {
        private Mutex? mutex;
        public Lease(Mutex mutex) { this.mutex = mutex; }
        public void Dispose() { var held = Interlocked.Exchange(ref mutex, null); if (held is not null) { held.ReleaseMutex(); held.Dispose(); } }
    }
}
