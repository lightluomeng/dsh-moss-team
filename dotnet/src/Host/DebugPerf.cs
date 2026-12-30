using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Channels;
using DshMossTeam.Platform;

namespace DshMossTeam.Host;

/// <summary>Local-only debug performance observer. Disabled by default: hot paths only check <see cref="Enabled"/>; no timer, file, channel, windows or sampling are created until started with Enabled=true.</summary>
public sealed class DebugPerfObserver : IHostedService, IDisposable, DshMossTeam.Platform.IDebugPerfSink
{
    public const string Schema = "moss.perf@1";
    private static readonly string[] Modules = ["debug-hook", "tool-http", "http", "grain", "tx", "sqlite", "longpoll", "outbox", "segment", "projection", "migration", "resource"];

    private readonly DshMossDebugOptions _options;
    private readonly ILogger<DebugPerfObserver> _logger;
    private readonly bool _enabled;
    private readonly int _windowMs;
    private readonly int _maxWindows;
    private readonly int _maxLineBytes;
    private readonly int _minSamples;
    private readonly int _maxSamples;
    private readonly long _maxBytes;
    private readonly int _maxRotated;
    private readonly double _sampleRate;
    private readonly string _dir;
    private readonly string _fileName;
    private readonly object _gate = new();
    private readonly Dictionary<string, Agg> _current = new(StringComparer.Ordinal);
    private readonly Queue<WindowRecord> _ring = new();
    private readonly Dictionary<string, long> _routeHits = new(StringComparer.Ordinal);
    private Channel<string>? _lines;
    private CancellationTokenSource? _cts;
    private Task? _writer;
    private Timer? _timer;
    private FileStream? _stream;
    private long _startedAtMs;
    private long _writeErrors;
    private long _droppedLines;
    private long _linesWritten;
    private long _rotations;
    private long _recordedCalls;
    private long _flushes;
    private long _cpuWallPrevMs;
    private double _cpuPrevMs;
    private bool _cpuPrevValid;
    private int _warnedWriteFailure;
    private bool _disposed;

    public DebugPerfObserver(DshMossDebugOptions options, ILogger<DebugPerfObserver> logger)
    {
        _options = options ?? new DshMossDebugOptions();
        _logger = logger;
        _enabled = _options.Enabled;
        _windowMs = Math.Clamp(_options.WindowMs <= 0 ? 5000 : _options.WindowMs, 1000, 60000);
        _maxWindows = Math.Clamp(_options.MaxWindows <= 0 ? 20 : _options.MaxWindows, 1, 100);
        _maxLineBytes = Math.Clamp(_options.MaxLineBytes <= 0 ? 4096 : _options.MaxLineBytes, 256, 4096);
        _minSamples = Math.Max(1, _options.MinSamplesForPercentiles <= 0 ? 5 : _options.MinSamplesForPercentiles);
        _maxSamples = Math.Clamp(_options.MaxSamplesPerKey <= 0 ? 2048 : _options.MaxSamplesPerKey, 1, 65536);
        _maxBytes = Math.Max(1024, _options.MaxBytesPerFile <= 0 ? 2 * 1024 * 1024 : _options.MaxBytesPerFile);
        _maxRotated = Math.Clamp(_options.MaxRotatedFiles < 0 ? 1 : _options.MaxRotatedFiles, 0, 10);
        _sampleRate = _options.SampleRate <= 0 ? 1.0 : Math.Min(1.0, _options.SampleRate);
        _dir = ResolveDirectory(_options.Directory);
        _fileName = SafeFileName(_options.FileName);
    }

    public bool Enabled => _enabled;
    public int WindowMs => _windowMs;
    public int MaxWindows => _maxWindows;
    public long MaxBytesPerFile => _maxBytes;
    public int MaxRotatedFiles => _maxRotated;
    public long RecordedCalls => Interlocked.Read(ref _recordedCalls);

    private static string ResolveDirectory(string? configured)
    {
        if (!string.IsNullOrWhiteSpace(configured)) return configured!;
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrWhiteSpace(local)) local = Path.GetTempPath();
        return Path.Combine(local, "dsh-moss-team", "logs");
    }

    private static string SafeFileName(string? name)
    {
        var raw = string.IsNullOrWhiteSpace(name) ? "perf-debug.jsonl" : Path.GetFileName(name.Trim());
        var sb = new StringBuilder(raw.Length);
        foreach (var ch in raw) sb.Append(char.IsLetterOrDigit(ch) || ch is '.' or '_' or '-' ? ch : '_');
        var safe = sb.ToString().Trim('.');
        return safe.Length == 0 ? "perf-debug.jsonl" : safe;
    }

    private static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static string Sanitize(string? value, int max = 64)
    {
        if (string.IsNullOrEmpty(value)) return "other";
        var sb = new StringBuilder(Math.Min(value.Length, max));
        foreach (var ch in value)
        {
            if (sb.Length >= max) break;
            sb.Append((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch is '_' or '.' or ':' or '-' or '/' ? ch : '_');
        }
        return sb.Length == 0 ? "other" : sb.ToString();
    }

    public static string HashId(string? id)
    {
        if (string.IsNullOrWhiteSpace(id)) return string.Empty;
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(id));
        return Convert.ToHexString(hash).ToLowerInvariant()[..12];
    }

    /// <summary>Hot-path record. Callers gate on Enabled; when disabled this returns before any allocation.</summary>
    public void Record(string module, string op, string outcome, double durationMs, int errors = 0, int timeouts = 0, int retries = 0, long bytes = 0, long rows = 0, int queueDepth = 0, int backpressure = 0, string? toolName = null, string? commandId = null, string? correlationId = null)
    {
        if (!_enabled || _disposed) return;
        Interlocked.Increment(ref _recordedCalls);
        if (_sampleRate < 1.0 && errors == 0 && timeouts == 0 && Random.Shared.NextDouble() > _sampleRate) return;
        var key = string.Concat(module, "|", op, "|", outcome, "|", toolName ?? "", "|", commandId is null ? "" : HashId(commandId), "|", correlationId is null ? "" : HashId(correlationId));
        lock (_gate)
        {
            if (!_current.TryGetValue(key, out var agg))
            {
                agg = new Agg { Module = module, Op = op, Outcome = outcome, ToolName = toolName, CommandId = commandId is null ? null : HashId(commandId), CorrelationId = correlationId is null ? null : HashId(correlationId) };
                _current[key] = agg;
            }
            agg.Count += 1;
            agg.Errors += Math.Max(0, errors);
            agg.Timeouts += Math.Max(0, timeouts);
            agg.Retries += Math.Max(0, retries);
            agg.Bytes += Math.Max(0, bytes);
            agg.Rows += Math.Max(0, rows);
            if (queueDepth > agg.MaxQueueDepth) agg.MaxQueueDepth = queueDepth;
            agg.Backpressure += Math.Max(0, backpressure);
            double ms = double.IsFinite(durationMs) && durationMs >= 0 ? Math.Round(durationMs, 3) : 0;
            if (agg.Samples.Count < _maxSamples) agg.Samples.Add(ms);
            if (ms > agg.MaxMs) agg.MaxMs = ms;
        }
    }

    public void RecordRouteHit(string? routeKey)
    {
        if (!_enabled || _disposed || string.IsNullOrEmpty(routeKey)) return;
        lock (_gate)
        {
            _routeHits.TryGetValue(routeKey, out var count);
            _routeHits[routeKey] = count + 1;
        }
    }

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        if (!_enabled) return;
        _startedAtMs = NowMs();
        _cpuWallPrevMs = _startedAtMs;
        try { _cpuPrevMs = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds; _cpuPrevValid = true; } catch { _cpuPrevValid = false; }
        _lines = Channel.CreateBounded<string>(new BoundedChannelOptions(1024) { SingleReader = true, SingleWriter = false, FullMode = BoundedChannelFullMode.Wait });
        _cts = new CancellationTokenSource();
        _writer = Task.Run(() => WriterLoopAsync(_cts.Token), CancellationToken.None);
        _timer = new Timer(_ => FlushWindow(final: false), null, _windowMs, _windowMs);
        await Task.CompletedTask;
    }

    private void FlushWindow(bool final)
    {
        if (!_enabled) return;
        if (_disposed && !final) return;
        List<Agg> aggs;
        lock (_gate)
        {
            if (_current.Count == 0 && !final) { /* still emit resource sample below */ aggs = []; }
            else { aggs = _current.Values.ToList(); _current.Clear(); }
        }
        var atMs = NowMs();
        var record = new WindowRecord { AtMs = atMs, WindowMs = _windowMs, Entries = aggs };
        lock (_gate)
        {
            _ring.Enqueue(record);
            while (_ring.Count > _maxWindows) _ring.Dequeue();
            _flushes += 1;
        }
        foreach (var agg in aggs)
        {
            if (!TryEmit(BuildLine(agg, atMs), final)) break;
        }
        TryEmit(BuildResourceLine(atMs), final);
    }

    private bool TryEmit(string line, bool final)
    {
        var channel = _lines;
        if (channel is null) return false;
        if (channel.Writer.TryWrite(line)) return true;
        Interlocked.Increment(ref _droppedLines);
        return false;
    }

    private static string Num(double value) => Math.Round(value, 3).ToString("0.###", CultureInfo.InvariantCulture);
    private static string J(string value) => "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";

    private string BuildLine(Agg agg, long atMs)
    {
        var module = Modules.Contains(agg.Module) ? agg.Module : "resource";
        var op = Sanitize(string.IsNullOrEmpty(agg.ToolName) ? agg.Op : agg.Op, 64);
        var outcome = Sanitize(agg.Outcome, 48);
        double max = agg.Count == 0 ? 0 : agg.MaxMs;
        var (p50, p95, p99, reason) = PercentilesOf(agg.Samples, agg.Count, _minSamples);
        var sb = new StringBuilder(384);
        sb.Append("{\"schema\":\"").Append(Schema).Append("\",\"module\":").Append(J(module)).Append(",\"atMs\":").Append(atMs.ToString(CultureInfo.InvariantCulture))
          .Append(",\"windowMs\":").Append(_windowMs.ToString(CultureInfo.InvariantCulture))
          .Append(",\"op\":").Append(J(op)).Append(",\"outcome\":").Append(J(outcome))
          .Append(",\"count\":").Append(agg.Count.ToString(CultureInfo.InvariantCulture))
          .Append(",\"errors\":").Append(agg.Errors.ToString(CultureInfo.InvariantCulture))
          .Append(",\"timeout\":").Append(agg.Timeouts.ToString(CultureInfo.InvariantCulture))
          .Append(",\"retries\":").Append(agg.Retries.ToString(CultureInfo.InvariantCulture))
          .Append(",\"queueDepth\":").Append(agg.MaxQueueDepth.ToString(CultureInfo.InvariantCulture))
          .Append(",\"p50Ms\":").Append(p50 is null ? "null" : Num(p50.Value))
          .Append(",\"p95Ms\":").Append(p95 is null ? "null" : Num(p95.Value))
          .Append(",\"p99Ms\":").Append(p99 is null ? "null" : Num(p99.Value))
          .Append(",\"maxMs\":").Append(agg.Count == 0 ? "null" : Num(max))
          .Append(",\"sampleCount\":").Append(agg.Samples.Count.ToString(CultureInfo.InvariantCulture))
          .Append(",\"bytes\":").Append(agg.Bytes.ToString(CultureInfo.InvariantCulture))
          .Append(",\"rows\":").Append(agg.Rows.ToString(CultureInfo.InvariantCulture))
          .Append(",\"backpressure\":").Append(agg.Backpressure.ToString(CultureInfo.InvariantCulture));
        if (reason is not null) sb.Append(",\"percentilesReason\":").Append(J(reason));
        if (agg.CorrelationId is not null) sb.Append(",\"correlationId\":").Append(J(Sanitize(agg.CorrelationId, 12)));
        if (agg.CommandId is not null) sb.Append(",\"commandId\":").Append(J(Sanitize(agg.CommandId, 12)));
        if (!string.IsNullOrEmpty(agg.ToolName)) sb.Append(",\"toolName\":").Append(J(Sanitize(agg.ToolName, 64)));
        sb.Append('}');
        return FitLine(sb.ToString());
    }

    private string BuildResourceLine(long atMs)
    {
        var sb = new StringBuilder(384);
        sb.Append("{\"schema\":\"").Append(Schema).Append("\",\"module\":\"resource\",\"atMs\":").Append(atMs.ToString(CultureInfo.InvariantCulture))
          .Append(",\"windowMs\":").Append(_windowMs.ToString(CultureInfo.InvariantCulture))
          .Append(",\"op\":\"sample\",\"outcome\":\"observed\",\"count\":1,\"errors\":0,\"timeout\":0,\"retries\":0,\"queueDepth\":0,\"p50Ms\":null,\"p95Ms\":null,\"p99Ms\":null,\"maxMs\":null,\"percentilesReason\":\"not-applicable\",\"sampleCount\":1,\"bytes\":0,\"rows\":0,\"backpressure\":0,\"memory\":{\"workingSetBytes\":").Append(Environment.WorkingSet.ToString(CultureInfo.InvariantCulture))
          .Append(",\"gcHeapBytes\":").Append(GC.GetTotalMemory(false).ToString(CultureInfo.InvariantCulture))
          .Append(",\"threadPoolThreads\":").Append(ThreadPool.ThreadCount.ToString(CultureInfo.InvariantCulture))
          .Append(",\"gcGen0\":").Append(GC.CollectionCount(0).ToString(CultureInfo.InvariantCulture))
          .Append(",\"gcGen1\":").Append(GC.CollectionCount(1).ToString(CultureInfo.InvariantCulture))
          .Append(",\"gcGen2\":").Append(GC.CollectionCount(2).ToString(CultureInfo.InvariantCulture));
        try
        {
            var proc = Process.GetCurrentProcess();
            var cpuMs = proc.TotalProcessorTime.TotalMilliseconds;
            var intervalMs = atMs - _cpuWallPrevMs;
            if (_cpuPrevValid && intervalMs > 0)
            {
                var percent = (cpuMs - _cpuPrevMs) / (intervalMs * Math.Max(1, Environment.ProcessorCount)) * 100.0;
                if (percent < 0) percent = 0;
                sb.Append(",\"cpuPercent\":").Append(Math.Round(percent, 2).ToString("0.##", CultureInfo.InvariantCulture))
                  .Append(",\"cpuProcessorTimeMs\":").Append(Math.Round(cpuMs, 1).ToString("0.#", CultureInfo.InvariantCulture))
                  .Append(",\"cpuIntervalMs\":").Append(intervalMs.ToString(CultureInfo.InvariantCulture))
                  .Append(",\"cpuCores\":").Append(Environment.ProcessorCount.ToString(CultureInfo.InvariantCulture));
            }
            _cpuPrevMs = cpuMs;
            _cpuWallPrevMs = atMs;
            _cpuPrevValid = true;
        }
        catch { _cpuPrevValid = false; }
        sb.Append("}}");
        return FitLine(sb.ToString());
    }

    private string FitLine(string line)
    {
        if (Encoding.UTF8.GetByteCount(line) <= _maxLineBytes) return line;
        var fallback = "{\"schema\":\"" + Schema + "\",\"module\":\"resource\",\"atMs\":" + NowMs().ToString(CultureInfo.InvariantCulture) + ",\"windowMs\":" + _windowMs.ToString(CultureInfo.InvariantCulture) + ",\"op\":\"truncated\",\"outcome\":\"line_too_long\",\"count\":1,\"errors\":0,\"timeout\":0,\"retries\":0,\"queueDepth\":0,\"p50Ms\":null,\"p95Ms\":null,\"p99Ms\":null,\"maxMs\":null,\"percentilesReason\":\"not-applicable\",\"sampleCount\":1,\"bytes\":0,\"rows\":0,\"backpressure\":0}";
        return fallback;
    }

    public static (double? P50, double? P95, double? P99, string? Reason) PercentilesOf(IReadOnlyList<double> samples, long count, int minSamples)
    {
        if (samples.Count < minSamples || count < minSamples) return (null, null, null, "insufficient-samples");
        var sorted = samples.OrderBy(x => x).ToArray();
        return (Percentile(sorted, 0.50), Percentile(sorted, 0.95), Percentile(sorted, 0.99), null);
    }

    private static double Percentile(double[] sorted, double rank)
    {
        if (sorted.Length == 0) return 0;
        var idx = (int)Math.Ceiling(rank * sorted.Length) - 1;
        if (idx < 0) idx = 0;
        if (idx >= sorted.Length) idx = sorted.Length - 1;
        return sorted[idx];
    }

    private async Task WriterLoopAsync(CancellationToken ct)
    {
        try
        {
            await foreach (var line in _lines!.Reader.ReadAllAsync(ct).ConfigureAwait(false))
            {
                await AppendLineAsync(line, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { RecordWriteFailure(ex); }
    }

    private void RecordWriteFailure(Exception ex)
    {
        Interlocked.Increment(ref _writeErrors);
        if (Interlocked.Exchange(ref _warnedWriteFailure, 1) == 0)
        {
            try { _logger?.LogWarning("[moss-team/debug-perf] local perf log write failed ({Code}); diagnostics dropped, business path unaffected", ex.GetType().Name); } catch { }
        }
    }

    private async Task AppendLineAsync(string line, CancellationToken ct)
    {
        var bytes = Encoding.UTF8.GetBytes(line + "\n");
        try
        {
            if (_stream is null)
            {
                Directory.CreateDirectory(_dir);
                var path = Path.Combine(_dir, _fileName);
                _stream = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite, 8192, FileOptions.Asynchronous);
            }
            if (_stream.Length > 0 && _stream.Length + bytes.Length > _maxBytes)
            {
                await RotateAsync(Path.Combine(_dir, _fileName)).ConfigureAwait(false);
            }
            if (_stream is null) return;
            await _stream.WriteAsync(bytes, ct).ConfigureAwait(false);
            await _stream.FlushAsync(ct).ConfigureAwait(false);
            Interlocked.Increment(ref _linesWritten);
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            Interlocked.Increment(ref _droppedLines);
            RecordWriteFailure(ex);
            try { _stream?.Dispose(); } catch { }
            _stream = null;
        }
    }

    private async Task RotateAsync(string path)
    {
        try { _stream?.Dispose(); } catch { }
        _stream = null;
        if (_maxRotated > 0)
        {
            var oldest = path + "." + _maxRotated.ToString(CultureInfo.InvariantCulture);
            if (File.Exists(oldest)) File.Delete(oldest);
            for (var i = _maxRotated - 1; i >= 1; i--)
            {
                var from = path + "." + i.ToString(CultureInfo.InvariantCulture);
                var to = path + "." + (i + 1).ToString(CultureInfo.InvariantCulture);
                if (File.Exists(from)) File.Move(from, to, overwrite: true);
            }
            if (File.Exists(path)) File.Move(path, path + ".1", overwrite: true);
        }
        else if (File.Exists(path)) File.Delete(path);
        Interlocked.Increment(ref _rotations);
        await Task.CompletedTask;
    }

    public DebugPerfSnapshot Snapshot()
    {
        List<WindowRecord> windows;
        Dictionary<string, long> hits;
        lock (_gate)
        {
            windows = _ring.ToList();
            hits = new Dictionary<string, long>(_routeHits, StringComparer.Ordinal);
        }
        return new DebugPerfSnapshot
        {
            Enabled = _enabled, Schema = Schema, Pid = Environment.ProcessId, StartedAtMs = _startedAtMs, WindowMs = _windowMs, MaxWindows = _maxWindows,
            MaxBytesPerFile = _maxBytes, MaxRotatedFiles = _maxRotated, FileName = _fileName, LinesWritten = Interlocked.Read(ref _linesWritten), Rotations = Interlocked.Read(ref _rotations),
            WriteErrors = Interlocked.Read(ref _writeErrors), DroppedLines = Interlocked.Read(ref _droppedLines), RecordedCalls = Interlocked.Read(ref _recordedCalls), Flushes = Interlocked.Read(ref _flushes),
            Windows = windows, RouteHits = hits,
        };
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        if (!_enabled) return;
        try { _timer?.Change(Timeout.Infinite, Timeout.Infinite); } catch { }
        try { FlushWindow(final: true); } catch { }
        try { _lines?.Writer.TryComplete(); } catch { }
        try { if (_writer is not null) await Task.WhenAny(_writer, Task.Delay(2000, cancellationToken)).ConfigureAwait(false); } catch { }
        try { _cts?.Cancel(); } catch { }
        // Drain anything remaining after completion.
        if (_lines is not null && _writer is not null)
        {
            try
            {
                while (_lines.Reader.TryRead(out var line)) await AppendLineAsync(line, CancellationToken.None).ConfigureAwait(false);
            }
            catch { }
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        try { _timer?.Dispose(); } catch { }
        try { _stream?.Dispose(); } catch { }
        try { _cts?.Cancel(); } catch { }
        try { _cts?.Dispose(); } catch { }
        _stream = null;
    }

    public sealed class Agg
    {
        public string Module = string.Empty;
        public string Op = string.Empty;
        public string Outcome = string.Empty;
        public string? ToolName;
        public string? CommandId;
        public string? CorrelationId;
        public long Count;
        public long Errors;
        public long Timeouts;
        public long Retries;
        public long Bytes;
        public long Rows;
        public int MaxQueueDepth;
        public long Backpressure;
        public double MaxMs;
        public List<double> Samples { get; } = new();
    }

    public sealed class WindowRecord
    {
        public long AtMs { get; init; }
        public int WindowMs { get; init; }
        public IReadOnlyList<Agg> Entries { get; init; } = Array.Empty<Agg>();
    }

    public sealed class DebugPerfSnapshot
    {
        public bool Enabled { get; init; }
        public string Schema { get; init; } = DebugPerfObserver.Schema;
        public int Pid { get; init; }
        public long StartedAtMs { get; init; }
        public int WindowMs { get; init; }
        public int MaxWindows { get; init; }
        public long MaxBytesPerFile { get; init; }
        public int MaxRotatedFiles { get; init; }
        public string FileName { get; init; } = string.Empty;
        public long LinesWritten { get; init; }
        public long Rotations { get; init; }
        public long WriteErrors { get; init; }
        public long DroppedLines { get; init; }
        public long RecordedCalls { get; init; }
        public long Flushes { get; init; }
        public IReadOnlyList<WindowRecord> Windows { get; init; } = Array.Empty<WindowRecord>();
        public IReadOnlyDictionary<string, long> RouteHits { get; init; } = new Dictionary<string, long>();
    }
}
