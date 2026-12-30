$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$project = Join-Path $repo 'dotnet\src\Hooks.Harness\DshMossTeam.Hooks.Harness.csproj'
$script = Join-Path $PSScriptRoot 'harness-security.mjs'
$bin = Join-Path ([IO.Path]::GetTempPath()) ('dmt-harness-security-' + [Guid]::NewGuid().ToString('N'))
try {
    dotnet build $project -c Release -r win-x64 --self-contained true -o $bin
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    node $script (Join-Path $bin 'DshMossTeam.Hooks.Harness.exe')
    exit $LASTEXITCODE
} finally {
    if (Test-Path $bin) { Remove-Item $bin -Recurse -Force }
}
