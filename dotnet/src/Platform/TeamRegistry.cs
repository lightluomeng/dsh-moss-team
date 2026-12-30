using System.Text.Json;
using System.Text.Json.Serialization;

namespace DshMossTeam.Platform;

public sealed class TeamRegistrySnapshot
{
    public int Version { get; set; } = 1;
    public List<TeamRegistration> Teams { get; set; } = new();
}

public static class TeamPathPolicy
{
    private static readonly char[] InvalidTeamChars = Path.GetInvalidFileNameChars();
    private static readonly HashSet<string> ReservedTeamIds = new(StringComparer.OrdinalIgnoreCase) { "board", "task", "member", "team", "registry", "default" };

    public static string DefaultRegistryPath()
    {
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        return Path.Combine(local, "dsh-moss-team", "teams.json");
    }

    public static string DefaultBackupDirectory() => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "dsh-moss-team", "backups");

    public static string ValidateTeamId(string? teamId)
    {
        var value = (teamId ?? string.Empty).Trim();
        if (value.Length == 0 || value.Length > 64) throw new TeamRegistryException("invalid-team-id", "teamId 必须为 1-64 个字符");
        if (value is "." or ".." || value.All(c => c == '.')) throw new TeamRegistryException("invalid-team-id", "teamId 非法");
        if (value.IndexOfAny(InvalidTeamChars) >= 0 || value.Contains('/') || value.Contains('\\')) throw new TeamRegistryException("invalid-team-id", "teamId 不能包含路径分隔符或非法字符");
        if (!char.IsLetterOrDigit(value[0]) || value[0] > 127) throw new TeamRegistryException("invalid-team-id", "teamId 必须以 ASCII 字母或数字开头");
        if (value.Any(c => !(char.IsLetterOrDigit(c) || c is '-' or '_' or '.')) || value.Any(c => c > 127)) throw new TeamRegistryException("invalid-team-id", "teamId 仅允许 ASCII 字母数字 . _ -");
        if (ReservedTeamIds.Contains(value)) throw new TeamRegistryException("invalid-team-id", "teamId 使用了保留名");
        return value;
    }

    public static string NormalizePath(string path)
    {
        var full = Path.GetFullPath(path);
        var root = Path.GetPathRoot(full);
        if (!string.Equals(full, root, StringComparison.OrdinalIgnoreCase)) full = full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return full;
    }

    public static bool HasReparsePointInExistingPath(string path, string? stopAt = null)
    {
        var current = NormalizePath(path);
        var stop = stopAt is null ? null : NormalizePath(stopAt);
        while (!string.IsNullOrEmpty(current))
        {
            try
            {
                if (Directory.Exists(current) || File.Exists(current))
                {
                    var attrs = File.GetAttributes(current);
                    if ((attrs & FileAttributes.ReparsePoint) != 0) return true;
                }
            }
            catch { return true; }
            if (stop is not null && string.Equals(current, stop, StringComparison.OrdinalIgnoreCase)) break;
            var parent = Directory.GetParent(current)?.FullName;
            if (parent is null || string.Equals(parent, current, StringComparison.OrdinalIgnoreCase)) break;
            if (stop is not null && current.Length <= stop.Length) break;
            current = parent;
        }
        return false;
    }

    public static string ValidateStorageFileName(string? fileName)
    {
        var value = (fileName ?? string.Empty).Trim();
        if (value.Length == 0 || value.Length > 128) throw new TeamRegistryException("invalid-storage-file", "storage file name 非法");
        if (Path.GetFileName(value) != value || value.Contains('/') || value.Contains('\\') || value is "." or "..") throw new TeamRegistryException("invalid-storage-file", "storage file name 不能包含路径");
        if (value.IndexOfAny(InvalidTeamChars) >= 0) throw new TeamRegistryException("invalid-storage-file", "storage file name 非法字符");
        if (!value.EndsWith(".sqlite", StringComparison.OrdinalIgnoreCase) && !value.EndsWith(".db", StringComparison.OrdinalIgnoreCase)) throw new TeamRegistryException("invalid-storage-file", "storage file 必须以 .sqlite 或 .db 结尾");
        return value;
    }

    public static TeamRegistration ResolveTeam(TeamRegistration source, string fileName, IReadOnlyDictionary<string, string>? otherExplicitDbPaths = null)
    {
        var teamId = ValidateTeamId(source.TeamId);
        if (string.IsNullOrWhiteSpace(source.WorkspaceRoot)) throw new TeamRegistryException("invalid-workspace", "workspaceRoot 不能为空");
        var root = NormalizePath(source.WorkspaceRoot);
        if (!Directory.Exists(root)) throw new TeamRegistryException("workspace-missing", "workspaceRoot 不存在或不是目录");
        if (HasReparsePointInExistingPath(root)) throw new TeamRegistryException("workspace-reparse", "workspaceRoot 或其路径段是符号链接/联接点");
        var storageFile = ValidateStorageFileName(fileName);
        string dbPath;
        if (!string.IsNullOrWhiteSpace(source.DbPath))
        {
            dbPath = NormalizePath(source.DbPath);
        }
        else if (!string.IsNullOrWhiteSpace(source.DbPathResolved))
        {
            dbPath = NormalizePath(source.DbPathResolved);
        }
        else
        {
            dbPath = Path.Combine(root, ".moss-team", storageFile);
        }
        EnsureInsideRoot(root, dbPath);
        if (Directory.Exists(dbPath)) throw new TeamRegistryException("db-path-directory", "dbPath 不能是目录");
        if (HasReparsePointInExistingPath(Path.GetDirectoryName(dbPath) ?? dbPath, root)) throw new TeamRegistryException("db-path-reparse", "dbPath 经过符号链接/联接点");
        if (File.Exists(dbPath) && (File.GetAttributes(dbPath) & FileAttributes.ReparsePoint) != 0) throw new TeamRegistryException("db-path-reparse", "dbPath 是符号链接/联接点");
        return new TeamRegistration { TeamId = teamId, WorkspaceRoot = root, DbPath = dbPath, DbPathResolved = dbPath, Enabled = source.Enabled };
    }

    public static void EnsureInsideRoot(string root, string dbPath)
    {
        var normalizedRoot = NormalizePath(root);
        var normalizedDb = NormalizePath(dbPath);
        var rootWithSep = normalizedRoot.EndsWith(Path.DirectorySeparatorChar) ? normalizedRoot : normalizedRoot + Path.DirectorySeparatorChar;
        if (!normalizedDb.StartsWith(rootWithSep, StringComparison.OrdinalIgnoreCase)) throw new TeamRegistryException("db-path-outside-workspace", "dbPath 必须位于 workspaceRoot 内");
        var rel = Path.GetRelativePath(normalizedRoot, normalizedDb);
        if (rel.StartsWith("..", StringComparison.Ordinal) || Path.IsPathRooted(rel)) throw new TeamRegistryException("db-path-outside-workspace", "dbPath 逃逸 workspaceRoot");
        var parts = rel.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
        if (parts.Any(p => p == "..")) throw new TeamRegistryException("db-path-traversal", "dbPath 不允许 ..");
        if (parts.Length < 2 || !string.Equals(parts[0], ".moss-team", StringComparison.OrdinalIgnoreCase)) throw new TeamRegistryException("db-path-not-allowed", "dbPath 必须位于 workspaceRoot/.moss-team 下");
    }
}

public sealed class TeamRegistryStore
{
    private readonly DshMossTeamOptions _options;
    public string RegistryPath { get; }

    public TeamRegistryStore(DshMossTeamOptions options)
    {
        _options = options;
        RegistryPath = string.IsNullOrWhiteSpace(options.RegistryPath) ? TeamPathPolicy.DefaultRegistryPath() : TeamPathPolicy.NormalizePath(options.RegistryPath!);
    }

    public async Task<TeamRegistrySnapshot> LoadMergedAsync(CancellationToken ct = default)
    {
        TeamRegistrySnapshot? existing = null;
        if (File.Exists(RegistryPath))
        {
            await using var stream = new FileStream(RegistryPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 4096, useAsync: true);
            existing = await JsonSerializer.DeserializeAsync<TeamRegistrySnapshot>(stream, JsonOptions, ct) ?? new TeamRegistrySnapshot();
            if (existing.Version != 1) throw new TeamRegistryException("registry-version", "teams.json 版本不支持");
        }
        var source = new List<TeamRegistration>();
        if (_options.Teams.Count > 0)
        {
            var configuredById = _options.Teams.GroupBy(t => (t.TeamId ?? "").Trim(), StringComparer.OrdinalIgnoreCase).ToList();
            if (configuredById.Any(g => g.Count() > 1)) throw new TeamRegistryException("duplicate-team-id", "配置中存在重复 teamId");
foreach (var configured in _options.Teams)
{
                var prior = existing?.Teams?.FirstOrDefault(t => string.Equals(t.TeamId, configured.TeamId, StringComparison.OrdinalIgnoreCase));
                if (prior is not null)
                {
                    var priorRoot = TeamPathPolicy.NormalizePath(prior.WorkspaceRoot);
                    var newRoot = TeamPathPolicy.NormalizePath(configured.WorkspaceRoot);
                    if (!string.Equals(priorRoot, newRoot, StringComparison.OrdinalIgnoreCase)) throw new TeamRegistryException("team-binding-mismatch", $"team {configured.TeamId} 的 workspaceRoot 与注册表不一致");
                    var priorDb = string.IsNullOrWhiteSpace(prior.DbPathResolved) ? prior.DbPath : prior.DbPathResolved;
                    if (!string.IsNullOrWhiteSpace(configured.DbPath) && !string.IsNullOrWhiteSpace(priorDb) && !string.Equals(TeamPathPolicy.NormalizePath(priorDb), TeamPathPolicy.NormalizePath(configured.DbPath), StringComparison.OrdinalIgnoreCase)) throw new TeamRegistryException("team-binding-mismatch", $"team {configured.TeamId} 的 dbPath 与注册表不一致");
                    if (!string.IsNullOrWhiteSpace(configured.DbPathResolved) && !string.IsNullOrWhiteSpace(priorDb) && !string.Equals(TeamPathPolicy.NormalizePath(priorDb), TeamPathPolicy.NormalizePath(configured.DbPathResolved), StringComparison.OrdinalIgnoreCase)) throw new TeamRegistryException("team-binding-mismatch", $"team {configured.TeamId} 的 dbPath 与注册表不一致");
                    if (string.IsNullOrWhiteSpace(configured.DbPath)) configured.DbPathResolved = priorDb;
                }
source.Add(configured);
}
if (existing?.Teams is not null)
{
var configuredIds = new HashSet<string>(_options.Teams.Select(t => (t.TeamId ?? string.Empty).Trim()), StringComparer.OrdinalIgnoreCase);
foreach (var prior in existing.Teams)
{
if (!configuredIds.Contains((prior.TeamId ?? string.Empty).Trim())) source.Add(prior);
}
}
}
        else if (existing is not null)
        {
            source.AddRange(existing.Teams ?? new());
        }

        var normalized = NormalizeTeams(source, _options.StorageFileName);
        ValidateUnique(normalized);
        var snapshot = new TeamRegistrySnapshot { Version = 1, Teams = normalized };
        if (_options.Teams.Count > 0 || !File.Exists(RegistryPath)) await SaveAsync(snapshot, ct);
        return snapshot;
    }

    public static List<TeamRegistration> NormalizeTeams(IReadOnlyList<TeamRegistration> input, string storageFileName)
    {
        var fileName = TeamPathPolicy.ValidateStorageFileName(storageFileName);
        var pre = input.Select(t => new TeamRegistration
        {
            TeamId = TeamPathPolicy.ValidateTeamId(t.TeamId),
            WorkspaceRoot = TeamPathPolicy.NormalizePath(t.WorkspaceRoot),
            DbPath = string.IsNullOrWhiteSpace(t.DbPath) ? null : TeamPathPolicy.NormalizePath(t.DbPath!),
            DbPathResolved = string.IsNullOrWhiteSpace(t.DbPathResolved) ? null : TeamPathPolicy.NormalizePath(t.DbPathResolved!),
            Enabled = t.Enabled,
        }).ToList();
        var groups = pre.GroupBy(t => t.WorkspaceRoot, StringComparer.OrdinalIgnoreCase).ToList();
        var result = new List<TeamRegistration>();
        foreach (var group in groups)
        {
            var isMulti = group.Count() > 1;
            foreach (var team in group)
            {
                var resolved = team;
                if (string.IsNullOrWhiteSpace(resolved.DbPath) && string.IsNullOrWhiteSpace(resolved.DbPathResolved))
                {
                    resolved.DbPathResolved = isMulti
                        ? Path.Combine(resolved.WorkspaceRoot, ".moss-team", "teams", resolved.TeamId, fileName)
                        : Path.Combine(resolved.WorkspaceRoot, ".moss-team", fileName);
                }
                result.Add(TeamPathPolicy.ResolveTeam(resolved, fileName));
            }
        }
        ValidateUnique(result);
        return result;
    }

    public static void ValidateUnique(IReadOnlyList<TeamRegistration> teams)
    {
        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var team in teams)
        {
            if (!ids.Add(team.TeamId)) throw new TeamRegistryException("duplicate-team-id", $"重复 teamId: {team.TeamId}");
            var db = team.DbPathResolved ?? team.DbPath ?? string.Empty;
            if (string.IsNullOrWhiteSpace(db)) throw new TeamRegistryException("invalid-db-path", $"team {team.TeamId} 缺少 dbPath");
            var full = TeamPathPolicy.NormalizePath(db);
            if (!paths.Add(full)) throw new TeamRegistryException("duplicate-db-path", $"多个 Team 指向同一数据库文件: {full}");
        }
    }

    public async Task SaveAsync(TeamRegistrySnapshot snapshot, CancellationToken ct = default)
    {
        ValidateUnique(snapshot.Teams);
        var dir = Path.GetDirectoryName(RegistryPath) ?? ".";
        Directory.CreateDirectory(dir);
        var lockPath = RegistryPath + ".lock";
        using var lockStream = await AcquireLockAsync(lockPath, ct);
        var tmp = Path.Combine(dir, $".{Path.GetFileName(RegistryPath)}.{Environment.ProcessId}.{Guid.NewGuid():N}.tmp");
        try
        {
            await using (var stream = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, useAsync: true))
            {
                await JsonSerializer.SerializeAsync(stream, snapshot, JsonOptions, ct);
                await stream.FlushAsync(ct);
                stream.Flush(true);
            }
            File.Move(tmp, RegistryPath, overwrite: true);
        }
        catch
        {
            try { File.Delete(tmp); } catch { }
            throw;
        }
    }

    private static async Task<FileStream> AcquireLockAsync(string lockPath, CancellationToken ct)
    {
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            try { return new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose); }
            catch (IOException) when (DateTime.UtcNow < deadline) { await Task.Delay(15, ct); }
            catch (UnauthorizedAccessException) when (DateTime.UtcNow < deadline) { await Task.Delay(15, ct); }
        }
    }

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        ReadCommentHandling = JsonCommentHandling.Skip,
        AllowTrailingCommas = true,
    };
}

public sealed class TeamRegistry
{
    private readonly Dictionary<string, TeamRegistration> _teams;
    public IReadOnlyList<TeamRegistration> Teams { get; }
    public TeamRegistry(IEnumerable<TeamRegistration> teams)
    {
        var list = teams.ToList();
        TeamRegistryStore.ValidateUnique(list);
        Teams = list;
        _teams = list.ToDictionary(t => t.TeamId, StringComparer.OrdinalIgnoreCase);
    }
    public static TeamRegistry Empty { get; } = new(Array.Empty<TeamRegistration>());
    public bool TryGet(string teamId, out TeamRegistration registration) => _teams.TryGetValue(teamId ?? string.Empty, out registration!);
    public TeamRegistration Get(string teamId) => TryGet(teamId, out var r) ? r : throw new TeamRegistryException("unknown-team", $"未知 teamId: {teamId}");
    public string GetDbPath(TeamRegistration registration) => registration.DbPathResolved ?? registration.DbPath ?? throw new TeamRegistryException("invalid-db-path", "缺少 dbPath");
}
