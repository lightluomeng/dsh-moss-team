namespace DshMossTeam.Platform;

/// <summary>Startup-fixed local debug performance sink; null when debug observation is off (single null/bool gate on hot paths).</summary>
public interface IDebugPerfSink
{
    bool Enabled { get; }
    void Record(string module, string op, string outcome, double durationMs, int errors = 0, int timeouts = 0, int retries = 0, long bytes = 0, long rows = 0, int queueDepth = 0, int backpressure = 0, string? toolName = null, string? commandId = null, string? correlationId = null);
}

public sealed class TeamRegistration
{
    public string TeamId { get; set; } = string.Empty;
    public string WorkspaceRoot { get; set; } = string.Empty;
    public string? DbPath { get; set; }
    public bool Enabled { get; set; } = true;
    public string? DbPathResolved { get; set; }
}

public sealed class DshMossTeamOptions
{
    public string ServiceInstanceId { get; set; } = Guid.NewGuid().ToString("N");
    public string BindAddress { get; set; } = "127.0.0.1";
    public int Port { get; set; } = 39410;
    public int SiloPort { get; set; } = 11111;
    public int GatewayPort { get; set; } = 30000;
    public string ServiceId { get; set; } = "dsh-moss-team";
    public string ClusterId { get; set; } = "dsh-moss-team";
    public string? RegistryPath { get; set; }
    public string StorageFileName { get; set; } = "dsh-moss-team.sqlite";
    public string? BackupDirectory { get; set; }
    public int MaxReadConnectionsPerTeam { get; set; } = 2;
    public int BusyTimeoutMs { get; set; } = 1000;
    public int SchemaUpgradeBusyTimeoutMs { get; set; } = 5000;
    public int StartupRetryDelayMs { get; set; } = 500;
    public int HealthCheckIntervalMs { get; set; } = 2000;
    public int ShutdownGraceSeconds { get; set; } = 30;
    public int IntakeDrainTimeoutMs { get; set; } = 2000;
    public int CheckpointTimeoutMs { get; set; } = 5000;
    public long WalSizeLimitBytes { get; set; } = 16 * 1024 * 1024;
    public long CacheSizePages { get; set; } = -2000;
    public long? SqliteMaxPageCount { get; set; }
    public bool ReadOnlyForTests { get; set; } = false;
    public bool SessionTeamIdentityEnabled { get; set; } = false;
    public string? AuditSpoolDirectory { get; set; }
    public int AuditSpoolMaxEntriesPerStream { get; set; } = 2048;
    public long AuditSpoolMaxBytesPerStream { get; set; } = 8 * 1024 * 1024;
    public long AuditSpoolRotateAfterBytes { get; set; } = 1024 * 1024;
    public int AuditSpoolMaxRotatedFiles { get; set; } = 2;
    public long AuditSpoolRetentionMs { get; set; } = 24 * 60 * 60 * 1000;
    public List<TeamRegistration> Teams { get; set; } = new();
    public DshMossDebugOptions DebugPerf { get; set; } = new();
    public IDebugPerfSink? DebugSink { get; set; }
}

/// <summary>Local-only debug performance observation (default off: single boolean gate, no timer/file/observer work).</summary>
public sealed class DshMossDebugOptions
{
    public bool Enabled { get; set; } = false;
    public string? Directory { get; set; }
    public string FileName { get; set; } = "perf-debug.jsonl";
    public int WindowMs { get; set; } = 5000;
    public int MaxWindows { get; set; } = 20;
    public long MaxBytesPerFile { get; set; } = 2 * 1024 * 1024;
    public int MaxRotatedFiles { get; set; } = 1;
    public int MaxLineBytes { get; set; } = 4096;
    public int MinSamplesForPercentiles { get; set; } = 5;
    public int MaxSamplesPerKey { get; set; } = 2048;
    public double SampleRate { get; set; } = 1.0;
}

public class TeamStorageException : Exception
{
    public string Code { get; }
    public int SqliteErrorCode { get; }
    public TeamStorageException(string code, string message, int sqliteErrorCode = 0, Exception? inner = null) : base(message, inner)
    {
        Code = code;
        SqliteErrorCode = sqliteErrorCode;
    }
}

public sealed class EtagConflictException : TeamStorageException
{
    public string? Expected { get; }
    public string? Actual { get; }
    public EtagConflictException(string? expected, string? actual)
        : base("etag-conflict", $"ETag conflict: expected '{expected ?? "<none>"}', actual '{actual ?? "<none>"}'")
    {
        Expected = expected;
        Actual = actual;
    }
}

public sealed class TeamRegistryException : Exception
{
    public string Code { get; }
    public TeamRegistryException(string code, string message) : base(message) { Code = code; }
}

public sealed class SchemaUpgradeException : Exception
{
    public SchemaUpgradeException(string message, Exception? inner = null) : base(message, inner) { }
}
