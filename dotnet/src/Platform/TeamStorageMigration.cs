using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Data.Sqlite;

namespace DshMossTeam.Platform;

public sealed record TeamStorageMigrationResult(
    string SourcePath,
    string TargetPath,
    string? BackupPath,
    int GrainRowsRewritten,
    int GrainRowsUnchanged,
    int TeamRowsUpdated,
    int UnmappedMemberRows,
    int AuditLedgerRowsReset = 0);

public static class TeamStorageMigration
{
    public static async Task<TeamStorageMigrationResult> MigrateAsync(
        string sourceDbPath,
        string targetDbPath,
        string? backupDirectory,
        LegacyTeamIdentity identity,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(sourceDbPath)) throw new ArgumentException("source db path required", nameof(sourceDbPath));
        if (string.IsNullOrWhiteSpace(targetDbPath)) throw new ArgumentException("target db path required", nameof(targetDbPath));
        if (identity is null) throw new ArgumentNullException(nameof(identity));
        if (!SessionKeys.IsSessionId(identity.LeaderSessionId)) throw new ArgumentException("leader session id is not a session id", nameof(identity));
        var source = Path.GetFullPath(sourceDbPath);
        var target = Path.GetFullPath(targetDbPath);
        if (!File.Exists(source)) throw new FileNotFoundException("source team database not found", source);
        if (string.Equals(source, target, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("migration target must differ from source");
        if (File.Exists(target)) throw new IOException("migration target already exists: " + target);

        await using var sourceConnection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = source, Pooling = false, Mode = SqliteOpenMode.ReadOnly }.ToString());
        await sourceConnection.OpenAsync(ct).ConfigureAwait(false);
        string? backupPath = null;
        if (!string.IsNullOrWhiteSpace(backupDirectory))
        {
            Directory.CreateDirectory(backupDirectory);
            backupPath = Path.Combine(Path.GetFullPath(backupDirectory), Path.GetFileName(source) + ".pre-m361.bak");
            if (!File.Exists(backupPath))
            {
                await using var backupConnection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = backupPath, Pooling = false }.ToString());
                await backupConnection.OpenAsync(ct).ConfigureAwait(false);
                sourceConnection.BackupDatabase(backupConnection);
            }
        }
        Directory.CreateDirectory(Path.GetDirectoryName(target) ?? ".");
        await using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = target, Pooling = false }.ToString());
        await connection.OpenAsync(ct).ConfigureAwait(false);
        sourceConnection.BackupDatabase(connection);

        var plan = SessionKeyMigrationPlan.Build(identity)
            .GroupBy(pair => pair.Key, StringComparer.Ordinal)
            .ToDictionary(group => group.Key, group => group.Last().Value, StringComparer.Ordinal);
        var oldRoot = SessionKeys.IsSessionId(identity.TeamId) ? SessionKeys.LeaderKey(identity.TeamId) : $"team/{identity.TeamId}";
        var newRoot = SessionKeys.LeaderKey(identity.LeaderSessionId);
        var memberSessions = identity.MemberSessionsByMemberId ?? new Dictionary<string, string>();
        var rewritten = 0;
        var unchanged = 0;
        var unmapped = 0;
        var teamRows = 0;
        var auditReset = 0;
        var oldAuditKey = oldRoot + "/audit";

        await using var transaction = (SqliteTransaction)await connection.BeginTransactionAsync(ct).ConfigureAwait(false);

        var grainRows = new List<(string StateName, string GrainId)>();
        await using (var select = connection.CreateCommand())
        {
            select.Transaction = transaction;
            select.CommandText = "SELECT state_name, grain_id FROM grain_state";
            await using var reader = await select.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false)) grainRows.Add((reader.GetString(0), reader.GetString(1)));
        }
        foreach (var (stateName, grainId) in grainRows)
        {
            if (string.Equals(grainId, oldAuditKey, StringComparison.Ordinal) || grainId.StartsWith(oldAuditKey + "/", StringComparison.Ordinal))
            {
                await using var dropAudit = connection.CreateCommand();
                dropAudit.Transaction = transaction;
                dropAudit.CommandText = "DELETE FROM grain_state WHERE state_name=$s AND grain_id=$oldId";
                dropAudit.Parameters.AddWithValue("$s", stateName);
                dropAudit.Parameters.AddWithValue("$oldId", grainId);
                await dropAudit.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
                auditReset += 1;
                continue;
            }
            var mapped = MapGrainId(grainId, identity.TeamId, oldRoot, newRoot, plan, memberSessions, out var wasUnmappedMember);
            if (wasUnmappedMember) unmapped += 1;
            if (mapped == grainId) { unchanged += 1; continue; }
            await using var update = connection.CreateCommand();
            update.Transaction = transaction;
            update.CommandText = "INSERT INTO grain_state(state_name, grain_id, etag, payload, updated_at) SELECT state_name, $newId, etag, payload, updated_at FROM grain_state WHERE state_name=$s AND grain_id=$oldId";
            update.Parameters.AddWithValue("$newId", mapped);
            update.Parameters.AddWithValue("$s", stateName);
            update.Parameters.AddWithValue("$oldId", grainId);
            await update.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            await using var delete = connection.CreateCommand();
            delete.Transaction = transaction;
            delete.CommandText = "DELETE FROM grain_state WHERE state_name=$s AND grain_id=$oldId";
            delete.Parameters.AddWithValue("$s", stateName);
            delete.Parameters.AddWithValue("$oldId", grainId);
            await delete.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            rewritten += 1;
        }

        var tables = new List<string>();
        await using (var cmd = connection.CreateCommand())
        {
            cmd.Transaction = transaction;
            cmd.CommandText = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'";
            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false)) tables.Add(reader.GetString(0));
        }
        foreach (var table in tables)
        {
            if (!await HasTeamIdColumnAsync(connection, transaction, table, ct).ConfigureAwait(false)) continue;
            await using var update = connection.CreateCommand();
            update.Transaction = transaction;
            update.CommandText = $"UPDATE \"{table.Replace("\"", "\"\"")}\" SET team_id=$new WHERE team_id=$old";
            update.Parameters.AddWithValue("$new", identity.LeaderSessionId);
            update.Parameters.AddWithValue("$old", identity.TeamId);
            teamRows += await update.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }
        await transaction.CommitAsync(ct).ConfigureAwait(false);
        return new TeamStorageMigrationResult(source, target, backupPath, rewritten, unchanged, teamRows, unmapped, auditReset);
    }

    private static async Task<bool> HasTeamIdColumnAsync(SqliteConnection connection, SqliteTransaction transaction, string table, CancellationToken ct)
    {
        await using var cmd = connection.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = $"PRAGMA table_info(\"{table.Replace("\"", "\"\"")}\")";
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            if (string.Equals(reader.GetString(1), "team_id", StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    public static string MapGrainId(string grainId, string oldTeamId, string oldRoot, string newRoot, IReadOnlyDictionary<string, string> plan, IReadOnlyDictionary<string, string> memberSessions, out bool unmappedMember)
    {
        unmappedMember = false;
        if (string.IsNullOrEmpty(grainId) || !grainId.StartsWith(oldRoot, StringComparison.Ordinal)) return grainId;
        if (plan.TryGetValue(grainId, out var exact)) return exact;
        var rest = grainId.Substring(oldRoot.Length);
        if (!rest.StartsWith("/", StringComparison.Ordinal)) return grainId;
        var suffix = rest.Substring(1);
        const string memberPrefix = "member/";
        if (suffix.StartsWith(memberPrefix, StringComparison.Ordinal))
        {
            var memberRest = suffix.Substring(memberPrefix.Length);
            var slash = memberRest.IndexOf('/');
            var memberId = slash < 0 ? memberRest : memberRest.Substring(0, slash);
            var memberSuffix = slash < 0 ? string.Empty : memberRest.Substring(slash);
            if (memberSessions.TryGetValue(memberId, out var memberSessionId) && SessionKeys.IsSessionId(memberSessionId))
                return newRoot + "/member/" + memberSessionId + memberSuffix;
            unmappedMember = true;
            return newRoot + "/member/" + memberId + memberSuffix;
        }
        return newRoot + rest;
    }
}
