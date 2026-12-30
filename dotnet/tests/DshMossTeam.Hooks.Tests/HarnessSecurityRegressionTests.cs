using System.Diagnostics;
using Xunit;

namespace DshMossTeam.Hooks.Tests;

public sealed class HarnessSecurityRegressionTests
{
    [Fact]
    public async Task Harness_gated_audit_routes_pass_security_regression()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "dotnet", "tests", "run-harness-security.ps1"))) dir = dir.Parent;
        Assert.NotNull(dir);
        var script = Path.Combine(dir!.FullName, "dotnet", "tests", "run-harness-security.ps1");
        using var process = new Process
        {
            StartInfo = new ProcessStartInfo("pwsh")
            {
                WorkingDirectory = dir.FullName,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            },
        };
        process.StartInfo.ArgumentList.Add("-NoProfile");
        process.StartInfo.ArgumentList.Add("-File");
        process.StartInfo.ArgumentList.Add(script);
        Assert.True(process.Start());
        var stdoutTask = process.StandardOutput.ReadToEndAsync();
        var stderrTask = process.StandardError.ReadToEndAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3));
        try { await process.WaitForExitAsync(timeout.Token); }
        catch (OperationCanceledException) { try { process.Kill(true); } catch { } Assert.Fail("harness security regression timed out"); }
        var output = await stdoutTask;
        var error = await stderrTask;
        Assert.True(process.ExitCode == 0, output + "\n" + error);
        Assert.Contains("\"total\": 43", output);
        Assert.Contains("\"passed\": 43", output);
        Assert.Contains("\"productionDispatcherSame\": true", output);
    }
}
