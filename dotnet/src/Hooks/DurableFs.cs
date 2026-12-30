using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace DshMossTeam.Hooks;

internal static class DurableFs
{
    internal static Action<string>? DirectoryFlushFaultInjector;
    private static int testFlushCalls;
    private const uint GenericWrite = 0x40000000;
    private const uint OpenExisting = 3;
    private const uint FileFlagBackupSemantics = 0x02000000;

    internal static void FlushDirectory(string? directory)
    {
        if (string.IsNullOrEmpty(directory)) throw new IOException("directory path required for durable flush");
        var testFailSuffix = Environment.GetEnvironmentVariable("MOSS_TEAM_DURABLE_TEST_FLUSH_FAIL_SUFFIX");
        if (!string.IsNullOrEmpty(testFailSuffix))
        {
            var normalizedSuffix = Path.GetFullPath(testFailSuffix).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            var normalizedDirectory = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (string.Equals(normalizedDirectory, normalizedSuffix, StringComparison.OrdinalIgnoreCase))
            {
                testFlushCalls += 1;
                var testFailCall = Environment.GetEnvironmentVariable("MOSS_TEAM_DURABLE_TEST_FLUSH_FAIL_CALL");
                if (string.IsNullOrEmpty(testFailCall) || (int.TryParse(testFailCall, out var failCall) && testFlushCalls == failCall)) throw new IOException("injected directory flush failure");
            }
        }
        DirectoryFlushFaultInjector?.Invoke(directory);
        if (OperatingSystem.IsWindows())
        {
            using var handle = CreateFileW(directory, GenericWrite, 7, IntPtr.Zero, OpenExisting, FileFlagBackupSemantics, IntPtr.Zero);
            if (handle.IsInvalid) throw new IOException("directory flush open failed: " + Marshal.GetLastWin32Error());
            if (!FlushFileBuffers(handle)) throw new IOException("directory flush failed: " + Marshal.GetLastWin32Error());
            return;
        }
        var fd = open(directory, 0);
        if (fd < 0) throw new IOException("directory fsync open failed");
        if (fsync(fd) != 0) { _ = close(fd); throw new IOException("directory fsync failed"); }
        if (close(fd) != 0) throw new IOException("directory close failed");
    }

    internal static void RestrictPermissions(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            var info = new FileInfo(path);
            var security = info.GetAccessControl();
            security.SetAccessRuleProtection(true, false);
            var user = WindowsIdentity.GetCurrent().User;
            if (user is null) throw new IOException("current user SID unavailable");
            security.ResetAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl, AccessControlType.Allow));
            info.SetAccessControl(security);
            return;
        }
        File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FlushFileBuffers(SafeFileHandle hFile);

    [DllImport("libc", SetLastError = true)]
    private static extern int open(string path, int flags);

    [DllImport("libc", SetLastError = true)]
    private static extern int fsync(int fd);

    [DllImport("libc", SetLastError = true)]
    private static extern int close(int fd);
}
