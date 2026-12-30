using DshMossTeam.Hooks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using System.Text.Json;

namespace DshMossTeam.Host;

public static class ToolFacadeHosting
{
    public static IServiceCollection AddDshMossTeamToolFacade(this IServiceCollection services)
    {
        services.TryAddSingleton<ToolFacade>();
        services.AddSingleton<IStartupFilter, ToolFacadeStartupFilter>();
        return services;
    }

    public static void RegisterHandlers(AuthorizedToolDispatcher dispatcher, ToolFacade facade)
    {
        foreach (var toolName in ToolPolicyCatalog.FixedToolNames.OrderBy(name => name, StringComparer.Ordinal))
        {
            dispatcher.RegisterHandler(toolName, (args, context, ct) => facade.ExecuteAsync(toolName, args, context, ct));
        }
    }
}

public sealed class ToolFacadeStartupFilter : IStartupFilter
{
    private readonly IServiceProvider _services;

    public ToolFacadeStartupFilter(IServiceProvider services)
    {
        _services = services;
    }

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        ToolFacadeHosting.RegisterHandlers(_services.GetRequiredService<AuthorizedToolDispatcher>(), _services.GetRequiredService<ToolFacade>());
        app.Use(async (context, nextMiddleware) =>
        {
            string? topLevel = null;
            var path = context.Request.Path.Value ?? "";
            var isToolRoute = HttpMethods.IsPost(context.Request.Method) &&
                (path.StartsWith("/v1/tools/", StringComparison.Ordinal) || path.StartsWith("/v1/teams/", StringComparison.Ordinal) && path.Contains("/tools/", StringComparison.Ordinal));
            if (isToolRoute)
            {
                var options = context.RequestServices.GetService<HooksOptions>();
                var contentLength = context.Request.ContentLength;
                if (options is not null && contentLength is > 0 && contentLength <= options.MaxToolRequestBytes)
                {
                    try
                    {
                        context.Request.EnableBuffering();
                        using var doc = await JsonDocument.ParseAsync(context.Request.Body, cancellationToken: context.RequestAborted);
                        if (doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("commandId", out var commandId) && commandId.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(commandId.GetString()))
                            topLevel = commandId.GetString();
                        context.Request.Body.Position = 0;
                    }
                    catch
                    {
                        try { context.Request.Body.Position = 0; } catch { }
                    }
                }
            }
            ToolRequestContext.TopLevelCommandId.Value = topLevel;
            try { await nextMiddleware(); }
            finally { ToolRequestContext.TopLevelCommandId.Value = null; }
        });
        next(app);
    };
}
