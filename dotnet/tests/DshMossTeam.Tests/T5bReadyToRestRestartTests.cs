using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Xunit;

namespace DshMossTeam.Tests;

public sealed class T5bReadyToRestRestartTests
{
    private const string OwnerToken = "owner-m284-3-16-restart-synthetic-only";
    private const string AdapterToken = "adapter-m284-3-16-restart-synthetic-only";
    private const string PanelToken = "panel-m284-3-16-restart-synthetic-only";
    private const string AdminToken = "admin-m284-3-16-restart-synthetic-only";

    private static string ResolveBundledHostExe()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(dir.FullName, "node", "host", "win-x64", "DshMossTeam.Host.exe");
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        throw new FileNotFoundException("bundled win-x64 Host exe not found from test output; expected node/host/win-x64/DshMossTeam.Host.exe in the repository checkout");
    }

    private static int FreeLoopbackPort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    private static string TeamIdFor(string root)
    {
        var key = root.Replace('\\', '/').TrimEnd('/').ToLowerInvariant();
        var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();
        return "ws-" + digest[..24];
    }

    private static object UpsertBody(long rosterRevision, long epoch, string commandId) => new
    {
        memberId = "dev-1", name = "dev-1", role = "member", sessionId = "sess-dev",
        expectedRosterRevision = rosterRevision, expectedLeaderEpoch = epoch, commandId,
    };

    private static object ReadyBody(bool ready, long rosterRevision, long epoch) => new
    {
        memberId = "dev-1", sessionId = "sess-dev", ready, expectedRosterRevision = rosterRevision, expectedLeaderEpoch = epoch,
    };

    private sealed class RealHostProcess : IAsyncDisposable
    {
        private readonly Process _process;
        private readonly StringBuilder _stdout = new();
        private readonly StringBuilder _stderr = new();
        private bool _stopped;
        private bool _exited;

        public HttpClient Client { get; }
        public string BaseUrl { get; }
        public int HttpPort { get; }
        public bool HasExited => _exited;

        private RealHostProcess(Process process, HttpClient client, string baseUrl, int httpPort)
        {
            _process = process; Client = client; BaseUrl = baseUrl; HttpPort = httpPort;
        }

        public static async Task<RealHostProcess> StartAsync(string hostDataRoot, string workspaceRoot)
        {
            var exe = ResolveBundledHostExe();
            var httpPort = FreeLoopbackPort();
            var siloPort = FreeLoopbackPort();
            var gatewayPort = FreeLoopbackPort();
            var psi = new ProcessStartInfo(exe)
            {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
                WorkingDirectory = workspaceRoot,
            };
            foreach (var key in psi.Environment.Keys.ToList())
                if (key.StartsWith("MOSS_TEAM_", StringComparison.OrdinalIgnoreCase) || key.StartsWith("DshMossTeam__", StringComparison.OrdinalIgnoreCase) || key.Equals("ASPNETCORE_URLS", StringComparison.OrdinalIgnoreCase))
                    psi.Environment.Remove(key);
            psi.Environment["DshMossTeam__ServiceId"] = "dsh-moss-t5b-restart-tests";
            psi.Environment["DshMossTeam__ClusterId"] = "dsh-moss-t5b-restart-" + Guid.NewGuid().ToString("N");
            psi.Environment["DshMossTeam__BindAddress"] = "127.0.0.1";
            psi.Environment["DshMossTeam__Port"] = httpPort.ToString();
            psi.Environment["DshMossTeam__SiloPort"] = siloPort.ToString();
            psi.Environment["DshMossTeam__GatewayPort"] = gatewayPort.ToString();
            psi.Environment["DshMossTeam__RegistryPath"] = Path.Combine(hostDataRoot, "registry", "teams.json");
            psi.Environment["DshMossTeam__BackupDirectory"] = Path.Combine(hostDataRoot, "backups");
            psi.Environment["DshMossTeam__AuditSpoolDirectory"] = Path.Combine(hostDataRoot, "audit-spool");
            psi.Environment["DshMossTeam__HealthCheckIntervalMs"] = "100";
            psi.Environment["DshMossTeam__StartupRetryDelayMs"] = "100";
            psi.Environment["DshMossTeam__BusyTimeoutMs"] = "500";
            psi.Environment["DshMossTeam__IntakeDrainTimeoutMs"] = "500";
            psi.Environment["DshMossTeam__ShutdownGraceSeconds"] = "10";
            psi.Environment["DshMossTeam__OwnerToken"] = OwnerToken;
            psi.Environment["MOSS_TEAM_OWNER_TOKEN"] = OwnerToken;
            psi.Environment["DshMossTeam__Hooks__AdapterToken"] = AdapterToken;
            psi.Environment["DshMossTeam__Hooks__PanelToken"] = PanelToken;
            psi.Environment["DshMossTeam__Hooks__AdminToken"] = AdminToken;
            var process = new Process { StartInfo = psi, EnableRaisingEvents = true };
            if (!process.Start()) throw new InvalidOperationException("failed to start isolated bundled Host process");
            var instance = new RealHostProcess(process, new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{httpPort}"), Timeout = TimeSpan.FromSeconds(10) }, $"http://127.0.0.1:{httpPort}", httpPort);
            process.OutputDataReceived += (_, e) => { if (e.Data is not null) lock (instance._stdout) instance._stdout.AppendLine(e.Data); };
            process.ErrorDataReceived += (_, e) => { if (e.Data is not null) lock (instance._stderr) instance._stderr.AppendLine(e.Data); };
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            await instance.WaitReadyAsync();
            return instance;
        }

        public async Task WaitReadyAsync(int timeoutMs = 40000)
        {
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (DateTime.UtcNow < deadline)
            {
                if (_process.HasExited) throw new InvalidOperationException($"isolated Host exited before ready (exit={_process.ExitCode})");
                try
                {
                    using var response = await Client.GetAsync("/health/ready").ConfigureAwait(false);
                    if (response.StatusCode == HttpStatusCode.OK) return;
                }
                catch (HttpRequestException) { }
                catch (TaskCanceledException) { }
                await Task.Delay(150).ConfigureAwait(false);
            }
            throw new TimeoutException("isolated Host did not become ready in time");
        }

        public async Task StopGracefullyAsync()
        {
            if (_stopped) return;
            _stopped = true;
            try
            {
                using var request = new HttpRequestMessage(HttpMethod.Post, "/v1/host/shutdown");
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", OwnerToken);
                request.Headers.Add("x-moss-owner-session-id", "sess-leader");
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                using var response = await Client.SendAsync(request, cts.Token).ConfigureAwait(false);
            }
            catch { }
            var exited = false;
            try { exited = await Task.Run(() => _process.WaitForExit(15000)); } catch { }
            if (!exited)
            {
                try { _process.Kill(entireProcessTree: true); } catch { }
                try { _process.WaitForExit(10000); } catch { }
            }
            try { _exited = _process.HasExited; } catch { _exited = false; }
            Client.Dispose();
            try { _process.Dispose(); } catch { }
        }

        public async ValueTask DisposeAsync()
        {
            try { await StopGracefullyAsync().ConfigureAwait(false); } catch { }
        }
    }

    private static HttpRequestMessage OwnerRequest(HttpMethod method, string path, string session, object? body = null)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", OwnerToken);
        request.Headers.Add("x-moss-owner-session-id", session);
        if (body is not null) request.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return request;
    }

    private static HttpRequestMessage AdapterRequest(HttpMethod method, string path, object? body = null)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", AdapterToken);
        if (body is not null) request.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        return request;
    }

    private static async Task<(int Status, string Body, JsonElement Json)> SendAsync(HttpClient client, HttpRequestMessage request)
    {
        using var response = await client.SendAsync(request);
        var body = await response.Content.ReadAsStringAsync();
        JsonElement json = default;
        try { using var doc = JsonDocument.Parse(body); json = doc.RootElement.Clone(); } catch { }
        return ((int)response.StatusCode, body, json);
    }

    private static async Task RegisterBindingsAsync(HttpClient client, string teamId, string adapterInstanceId)
    {
        var registered = await SendAsync(client, AdapterRequest(HttpMethod.Post, "/v1/bootstrap", new
        {
            adapterInstanceId,
            bindings = new[] { new { sessionId = "sess-leader", teamId, role = "leader" }, new { sessionId = "sess-dev", teamId, role = "member" } },
        }));
        Assert.True(registered.Status == 200, "adapter session binding registration failed after Host restart");
    }

    [Fact]
    public async Task Ready_to_rest_and_member_revisions_persist_across_real_bundled_host_process_restart()
    {
        using var ws = new TestWorkspace();
        var root = ws.Workspace("ready-rest-restart");
        var dataRoot = Path.Combine(ws.Root, "host-data");
        Directory.CreateDirectory(dataRoot);
        var teamId = TeamIdFor(root);
        var path = $"/v1/teams/{teamId}/members/ready-to-rest";
        var query = path + "?memberId=dev-1&sessionId=sess-dev";
        RealHostProcess? host = null;
        try
        {
            host = await RealHostProcess.StartAsync(dataRoot, root);
            var boot = await SendAsync(host.Client, OwnerRequest(HttpMethod.Post, "/v1/workspace-teams/bootstrap", "sess-leader", new { workspaceRoot = root }));
            Assert.True(boot.Status == 200, "owner bootstrap failed on isolated Host");
            Assert.Equal(teamId, boot.Json.GetProperty("teamId").GetString());
            await RegisterBindingsAsync(host.Client, teamId, "t5b-restart-adapter-1");

            var collab = await SendAsync(host.Client, OwnerRequest(HttpMethod.Get, $"/v1/teams/{teamId}/collaboration", "sess-leader"));
            Assert.True(collab.Status == 200, "collaboration read failed before restart");
            var epoch = collab.Json.GetProperty("leader").GetProperty("leaderEpoch").GetInt64();
            var roster0 = collab.Json.GetProperty("rosterRevision").GetInt64();
            var upsert = await SendAsync(host.Client, OwnerRequest(HttpMethod.Post, $"/v1/teams/{teamId}/collaboration/members/upsert", "sess-leader", UpsertBody(roster0, epoch, "t5b-restart-upsert-1")));
            Assert.True(upsert.Status == 200, "member upsert failed before restart");
            var rosterAfter = upsert.Json.GetProperty("rosterRevision").GetInt64();
            Assert.True(rosterAfter > roster0);

            var initial = await SendAsync(host.Client, OwnerRequest(HttpMethod.Get, query, "sess-leader"));
            Assert.True(initial.Status == 200, "initial ready-to-rest GET failed");
            Assert.False(initial.Json.GetProperty("readyToRest").GetBoolean());
            var rev0 = initial.Json.GetProperty("memberRevision").GetInt64();
            Assert.Equal(rev0, initial.Json.GetProperty("membershipRevision").GetInt64());
            Assert.Equal(rosterAfter, initial.Json.GetProperty("rosterRevision").GetInt64());
            Assert.Equal(epoch, initial.Json.GetProperty("leaderEpoch").GetInt64());

            var setTrue = await SendAsync(host.Client, OwnerRequest(HttpMethod.Post, path, "sess-leader", ReadyBody(true, rosterAfter, epoch)));
            Assert.True(setTrue.Status == 200, "POST ready=true failed");
            Assert.True(setTrue.Json.GetProperty("readyToRest").GetBoolean());
            Assert.True(setTrue.Json.GetProperty("changed").GetBoolean());
            var rev1 = setTrue.Json.GetProperty("memberRevision").GetInt64();
            Assert.True(rev1 > rev0);

            await host.StopGracefullyAsync();
            Assert.True(host.HasExited, "isolated Host process did not fully exit before restart");
            host = null;

            host = await RealHostProcess.StartAsync(dataRoot, root);
            await RegisterBindingsAsync(host.Client, teamId, "t5b-restart-adapter-2");
            var afterRestartTrue = await SendAsync(host.Client, OwnerRequest(HttpMethod.Get, query, "sess-leader"));
            Assert.True(afterRestartTrue.Status == 200, "GET after real process restart failed");
            Assert.True(afterRestartTrue.Json.GetProperty("readyToRest").GetBoolean());
            Assert.Equal(rev1, afterRestartTrue.Json.GetProperty("memberRevision").GetInt64());
            Assert.Equal(rev1, afterRestartTrue.Json.GetProperty("membershipRevision").GetInt64());
            Assert.Equal(rosterAfter, afterRestartTrue.Json.GetProperty("rosterRevision").GetInt64());
            Assert.Equal(epoch, afterRestartTrue.Json.GetProperty("leaderEpoch").GetInt64());

            var stranger = await SendAsync(host.Client, OwnerRequest(HttpMethod.Get, query, "sess-intruder"));
            Assert.True(stranger.Status == 401 || stranger.Status == 403);
            var adapterCall = await SendAsync(host.Client, AdapterRequest(HttpMethod.Post, path, ReadyBody(false, rosterAfter, epoch)));
            Assert.True(adapterCall.Status == 401 || adapterCall.Status == 403);
            var badSession = await SendAsync(host.Client, OwnerRequest(HttpMethod.Post, path, "sess-leader", new { memberId = "dev-1", sessionId = "sess-other", ready = false, expectedRosterRevision = rosterAfter, expectedLeaderEpoch = epoch }));
            Assert.Equal(409, badSession.Status);
            Assert.Equal("member_session_mismatch", badSession.Json.GetProperty("error").GetProperty("code").GetString());

            var setFalse = await SendAsync(host.Client, OwnerRequest(HttpMethod.Post, path, "sess-leader", ReadyBody(false, rosterAfter, epoch)));
            Assert.True(setFalse.Status == 200, "POST ready=false after restart failed");
            Assert.False(setFalse.Json.GetProperty("readyToRest").GetBoolean());
            Assert.True(setFalse.Json.GetProperty("changed").GetBoolean());
            var rev2 = setFalse.Json.GetProperty("memberRevision").GetInt64();
            Assert.True(rev2 > rev1);
            var replayFalse = await SendAsync(host.Client, OwnerRequest(HttpMethod.Post, path, "sess-leader", ReadyBody(false, rosterAfter, epoch)));
            Assert.True(replayFalse.Status == 200, "POST ready=false replay failed");
            Assert.False(replayFalse.Json.GetProperty("changed").GetBoolean());
            Assert.Equal(rev2, replayFalse.Json.GetProperty("memberRevision").GetInt64());

            await host.StopGracefullyAsync();
            host = null;
            host = await RealHostProcess.StartAsync(dataRoot, root);
            await RegisterBindingsAsync(host.Client, teamId, "t5b-restart-adapter-3");
            var afterRestartFalse = await SendAsync(host.Client, OwnerRequest(HttpMethod.Get, query, "sess-leader"));
            Assert.True(afterRestartFalse.Status == 200, "GET after second real process restart failed");
            Assert.False(afterRestartFalse.Json.GetProperty("readyToRest").GetBoolean());
            Assert.Equal(rev2, afterRestartFalse.Json.GetProperty("memberRevision").GetInt64());
            Assert.Equal(rev2, afterRestartFalse.Json.GetProperty("membershipRevision").GetInt64());
            Assert.Equal(rosterAfter, afterRestartFalse.Json.GetProperty("rosterRevision").GetInt64());
            Assert.Equal(epoch, afterRestartFalse.Json.GetProperty("leaderEpoch").GetInt64());
        }
        finally
        {
            if (host is not null) await host.DisposeAsync();
        }
    }
}
