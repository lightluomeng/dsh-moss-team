using System.Runtime.CompilerServices;

internal static class TestAssembly
{
    [ModuleInitializer]
    internal static void Initialize()
    {
        Environment.SetEnvironmentVariable("MOSS_AUDIT_HOT_MIN_FACTS", "2147483647");
    }
}
