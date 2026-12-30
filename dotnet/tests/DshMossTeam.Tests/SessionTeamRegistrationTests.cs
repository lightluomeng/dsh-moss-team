using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using DshMossTeam.Platform;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class SessionTeamRegistrationTests
{
    private const string LeaderA = "session-11111111-2222-3333-4444-555555555555";
    private const string LeaderB = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    [Fact]
    public async Task Registry_StagesAndCommitsLeaderSessionIdsAsTeamIdsAlongsideLegacyWorkspaceTeams()
    {
        var root = Path.Combine(Path.GetTempPath(), "moss-m361-registry-" + Guid.NewGuid().ToString("N"));
        var workspace = Path.Combine(root, "ws");
        Directory.CreateDirectory(workspace);
        try
        {
            var options = new DshMossTeamOptions
            {
                RegistryPath = Path.Combine(root, "teams.json"),
                BackupDirectory = Path.Combine(root, "backups"),
                StorageFileName = "teams.sqlite",
                Teams = new List<TeamRegistration> { new() { TeamId = "ws-0123456789abcdef01234567", WorkspaceRoot = workspace } },
            };
            var provider = new TeamRegistryProvider(options);
            var (stagedA, createdA) = await provider.StageWorkspaceTeamAsync(LeaderA, workspace);
            Assert.True(createdA);
            Assert.Equal(LeaderA, stagedA.TeamId);
            var committedA = await provider.CommitStagedWorkspaceTeamAsync(LeaderA);
            Assert.Equal(LeaderA, committedA.TeamId);
            Assert.Contains(LeaderA, committedA.DbPathResolved ?? committedA.DbPath ?? string.Empty);
            Assert.True(provider.TryGetRegistration(LeaderA, out _));

            var (stagedB, createdB) = await provider.StageWorkspaceTeamAsync(LeaderB, workspace);
            Assert.True(createdB);
            var committedB = await provider.CommitStagedWorkspaceTeamAsync(LeaderB);
            Assert.NotEqual(committedA.DbPathResolved, committedB.DbPathResolved);
            Assert.NotEqual(committedA.DbPathResolved, provider.Current.Teams.First(t => t.TeamId == "ws-0123456789abcdef01234567").DbPathResolved);
            Assert.True(provider.TryGetRegistration(LeaderB, out _));
            Assert.True(provider.TryGetRegistration("ws-0123456789abcdef01234567", out _));
        }
        finally
        {
            try { Directory.Delete(root, true); } catch { }
        }
    }
}
