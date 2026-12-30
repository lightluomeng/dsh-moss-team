using DshMossTeam.Platform;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace DshMossTeam.Host;

public sealed class Program
{
    public const string DefaultEnvTeamId = "team1";

    public static DshMossTeamOptions BuildOptions(IConfiguration configuration, Func<string, string?> getEnvironment)
    {
        var options = configuration.GetSection("DshMossTeam").Get<DshMossTeamOptions>() ?? new DshMossTeamOptions();
        if (int.TryParse(getEnvironment("MOSS_TEAM_PORT"), out var port)) options.Port = port;
        var registryPath = getEnvironment("MOSS_TEAM_REGISTRY_PATH");
        if (!string.IsNullOrWhiteSpace(registryPath)) options.RegistryPath = registryPath;
        var workspaceRoot = getEnvironment("MOSS_TEAM_WORKSPACE_ROOT");
        if (!string.IsNullOrWhiteSpace(workspaceRoot) && options.Teams.Count == 0)
        {
            var explicitTeamId = getEnvironment("MOSS_TEAM_TEAM_ID");
            var teamId = string.IsNullOrWhiteSpace(explicitTeamId) ? DefaultEnvTeamId : explicitTeamId.Trim();
            options.Teams.Add(new TeamRegistration { TeamId = teamId, WorkspaceRoot = workspaceRoot!.Trim() });
        }
        return options;
    }

    public static async Task<int> Main(string[] args)
    {
        var builder = WebApplication.CreateBuilder(args);
        var options = BuildOptions(builder.Configuration, Environment.GetEnvironmentVariable);
        var ownerToken = builder.Configuration["DshMossTeam:OwnerToken"] ?? Environment.GetEnvironmentVariable("MOSS_TEAM_OWNER_TOKEN") ?? "";
        var hostOperations = HostOperationsOptions.Production(ownerToken);
        if (builder.Configuration.GetValue<bool?>("DshMossTeam:HostOps:EnableRetentionGc") is bool retentionEnabled) hostOperations.EnableRetentionGc = retentionEnabled;
        var retentionTeams = builder.Configuration.GetSection("DshMossTeam:HostOps:RetentionTeamIds").Get<string[]>();
        if (retentionTeams is not null && retentionTeams.Length > 0) hostOperations.RetentionTeamIds = retentionTeams.Where(x => !string.IsNullOrWhiteSpace(x)).ToList();
        var app = HostApp.Build(builder, options, configureServices: services =>
        {
            services.AddSingleton(hostOperations);
            services.AddDshMossTeamToolFacade();
        });
        await app.RunAsync().ConfigureAwait(false);
        return Environment.ExitCode;
    }
}
