using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class TeamRegistryTests
{
    [Fact]
    public void Single_team_defaults_to_workspace_moss_team_file_and_multi_team_uses_per_team_subdir()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var single = TeamRegistryStore.NormalizeTeams(new[] { new TeamRegistration { TeamId = "alpha", WorkspaceRoot = root } }, "dsh-moss-team.sqlite");
        Assert.Single(single);
        Assert.Equal(Path.Combine(root, ".moss-team", "dsh-moss-team.sqlite"), single[0].DbPathResolved);

        var multi = TeamRegistryStore.NormalizeTeams(new[]
        {
            new TeamRegistration { TeamId = "alpha", WorkspaceRoot = root },
            new TeamRegistration { TeamId = "beta", WorkspaceRoot = root },
        }, "dsh-moss-team.sqlite");
        Assert.Equal(Path.Combine(root, ".moss-team", "teams", "alpha", "dsh-moss-team.sqlite"), multi.Single(t => t.TeamId == "alpha").DbPathResolved);
        Assert.Equal(Path.Combine(root, ".moss-team", "teams", "beta", "dsh-moss-team.sqlite"), multi.Single(t => t.TeamId == "beta").DbPathResolved);
    }

    [Fact]
    public void Rejects_bad_ids_paths_outside_workspace_traversal_and_duplicates()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var other = ws.Workspace("other");
        foreach (var bad in new[] { "", "..", "../x", "a/b", "a\\b", ".hidden", "default", "team" })
            Assert.Throws<TeamRegistryException>(() => TeamPathPolicy.ValidateTeamId(bad));
        Assert.Throws<TeamRegistryException>(() => TeamRegistryStore.NormalizeTeams(new[] { new TeamRegistration { TeamId = "a", WorkspaceRoot = root, DbPath = Path.Combine(other, "x.sqlite") } }, "dsh-moss-team.sqlite"));
        Assert.Throws<TeamRegistryException>(() => TeamRegistryStore.NormalizeTeams(new[] { new TeamRegistration { TeamId = "a", WorkspaceRoot = root, DbPath = Path.Combine(root, "not-moss-team", "x.sqlite") } }, "dsh-moss-team.sqlite"));
        Assert.Throws<TeamRegistryException>(() => TeamRegistryStore.NormalizeTeams(new[] { new TeamRegistration { TeamId = "a", WorkspaceRoot = root, DbPath = Path.Combine(root, ".moss-team", "..", "x.sqlite") } }, "dsh-moss-team.sqlite"));
        Assert.Throws<TeamRegistryException>(() => TeamRegistryStore.NormalizeTeams(new[]
        {
            new TeamRegistration { TeamId = "a", WorkspaceRoot = root, DbPath = Path.Combine(root, ".moss-team", "shared.sqlite") },
            new TeamRegistration { TeamId = "b", WorkspaceRoot = root, DbPath = Path.Combine(root, ".moss-team", "shared.sqlite") },
        }, "dsh-moss-team.sqlite"));
        Assert.Throws<TeamRegistryException>(() => TeamRegistryStore.NormalizeTeams(new[] { new TeamRegistration { TeamId = "a", WorkspaceRoot = root } }, "..\\escape.sqlite"));
        // Windows case-insensitive duplicate alias check
        Assert.Throws<TeamRegistryException>(() => TeamRegistryStore.NormalizeTeams(new[]
        {
            new TeamRegistration { TeamId = "a", WorkspaceRoot = root, DbPath = Path.Combine(root, ".moss-team", "Case.sqlite") },
            new TeamRegistration { TeamId = "b", WorkspaceRoot = root, DbPath = Path.Combine(root, ".moss-team", "case.sqlite") },
        }, "dsh-moss-team.sqlite"));
    }

    [Fact]
    public void Rejects_junction_reparse_escape_under_workspace()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var target = ws.Workspace("outside");
        var link = Path.Combine(root, ".moss-team");
        var psi = new System.Diagnostics.ProcessStartInfo("cmd", $"/c mklink /J \"{link}\" \"{target}\"") { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true };
        using var proc = System.Diagnostics.Process.Start(psi)!;
        proc.WaitForExit(5000);
        if (proc.ExitCode != 0 || !Directory.Exists(link)) throw Xunit.Sdk.SkipException.ForSkip("mklink /J unavailable in this environment; reparse escape check skipped");
        try
        {
            var ex = Assert.Throws<TeamRegistryException>(() => TeamRegistryStore.NormalizeTeams(new[] { new TeamRegistration { TeamId = "a", WorkspaceRoot = root } }, "dsh-moss-team.sqlite"));
            Assert.Contains("reparse", ex.Code);
        }
        finally { try { Directory.Delete(link); } catch { } }
    }

    [Fact]
    public async Task Registry_store_saves_atomically_roundtrips_and_detects_binding_mismatch()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var options = ws.Options(new[] { new TeamRegistration { TeamId = "alpha", WorkspaceRoot = root } });
        var store = new TeamRegistryStore(options);
        var merged = await store.LoadMergedAsync();
        Assert.True(File.Exists(store.RegistryPath));
        Assert.Single(merged.Teams);
        Assert.Empty(Directory.GetFiles(Path.GetDirectoryName(store.RegistryPath)!, "*.tmp"));
        var reloadedStore = new TeamRegistryStore(ws.Options());
        var reloaded = await reloadedStore.LoadMergedAsync();
        Assert.Single(reloaded.Teams);
        Assert.Equal(merged.Teams[0].DbPathResolved, reloaded.Teams[0].DbPathResolved);

        var other = ws.Workspace("other");
        var changed = ws.Options(new[] { new TeamRegistration { TeamId = "alpha", WorkspaceRoot = other } });
        await Assert.ThrowsAsync<TeamRegistryException>(() => new TeamRegistryStore(changed).LoadMergedAsync());
        var changedDb = ws.Options(new[] { new TeamRegistration { TeamId = "alpha", WorkspaceRoot = root, DbPath = Path.Combine(root, ".moss-team", "different.sqlite") } });
        await Assert.ThrowsAsync<TeamRegistryException>(() => new TeamRegistryStore(changedDb).LoadMergedAsync());
    }

    [Fact]
    public async Task Opening_database_for_different_team_binding_is_rejected()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace();
        var options = ws.Options();
        var a = TeamRegistryStore.NormalizeTeams(new[] { new TeamRegistration { TeamId = "team-a", WorkspaceRoot = root } }, "dsh-moss-team.sqlite")[0];
        await using var dbA = new TeamDatabase(a, options);
        await dbA.OpenAsync();
        await dbA.WriteRawAsync("team", "team/team-a", new byte[] { 1 }, null);
        await dbA.ShutdownGracefullyAsync();
        var b = new TeamRegistration { TeamId = "team-b", WorkspaceRoot = root, DbPath = a.DbPathResolved, DbPathResolved = a.DbPathResolved };
        await using var dbB = new TeamDatabase(b, options);
        var ex = await Assert.ThrowsAsync<TeamRegistryException>(() => dbB.OpenAsync());
        Assert.Equal("db-team-mismatch", ex.Code);
    }
}
