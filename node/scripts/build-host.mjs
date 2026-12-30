import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.dirname(packageDir);
const project = path.join(repoDir, 'dotnet', 'src', 'Host', 'DshMossTeam.Host.csproj');
const outputDir = path.join(packageDir, 'host', 'win-x64');
const manifestPath = path.join(packageDir, 'host', 'host-build.manifest.json');
const frameworkPackageName = '@550w/dsh-moss-team-framework-win32-x64';
const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
const frameworkVersion = pkg.optionalDependencies?.[frameworkPackageName] || '1.0.0';
const frameworkRoot = path.join(packageDir, 'framework', 'win32-x64');
const frameworkHostDir = path.join(frameworkRoot, 'host', 'win-x64');
const stageDir = path.join(packageDir, '.tmp-host-publish');
fs.rmSync(stageDir, { recursive: true, force: true });
fs.rmSync(outputDir, { recursive: true, force: true });
fs.rmSync(frameworkRoot, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });
fs.mkdirSync(outputDir, { recursive: true });
fs.mkdirSync(frameworkHostDir, { recursive: true });
const args = [
  'publish', project, '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true', '-o', stageDir,
  '-p:DebugType=None', '-p:DebugSymbols=false', '-p:PublishReadyToRun=false', '-p:PublishAot=false', '-p:PublishTrimmed=false',
  '-p:GenerateDocumentationFile=false', '-p:IncludeSourceRevisionInInformationalVersion=false', '-p:ContinuousIntegrationBuild=true', '--nologo',
];
const result = spawnSync('dotnet', args, { cwd: repoDir, stdio: 'inherit', windowsHide: true, timeout: 280000 });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(full) : [full];
});
const fileEntry = (file, base) => {
  const bytes = fs.readFileSync(file);
  return { path: path.relative(base, file).split(path.sep).join('/'), bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
};
const files = walk(stageDir).map(file => fileEntry(file, stageDir)).sort((a, b) => a.path.localeCompare(b.path));
const forbidden = files.filter(file => /(^|\/)(M132PumpHarness|Hooks\.Harness|.*\.Tests\.)|\.(pdb|cs|csproj|nupkg|snupkg)$/i.test(file.path));
if (forbidden.length > 0) throw new Error('forbidden_host_publish_output:' + forbidden.map(file => file.path).join(','));
const executable = files.find(file => file.path === 'DshMossTeam.Host.exe');
if (!executable) throw new Error('host_executable_missing_after_publish');
const isAppFile = file => !file.path.includes('/') && file.path.startsWith('DshMossTeam.');
const appFiles = files.filter(isAppFile);
const frameworkFiles = files.filter(file => !isAppFile(file));
for (const file of appFiles) fs.copyFileSync(path.join(stageDir, ...file.path.split('/')), path.join(outputDir, ...file.path.split('/')));
for (const file of frameworkFiles) {
  const target = path.join(frameworkHostDir, ...file.path.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(path.join(stageDir, ...file.path.split('/')), target);
}
fs.rmSync(stageDir, { recursive: true, force: true });
const runtimeconfig = JSON.parse(fs.readFileSync(path.join(outputDir, 'DshMossTeam.Host.runtimeconfig.json'), 'utf8'));
const tfm = runtimeconfig.runtimeOptions?.tfm || 'net10.0';
const runtimeVersion = runtimeconfig.runtimeOptions?.includedFrameworks?.[0]?.version || '';
const manifest = {
  schema: 'moss-team-host-build/v1',
  package: pkg.name,
  version: pkg.version,
  runtimeIdentifier: 'win-x64',
  configuration: 'Release',
  selfContained: true,
  split: true,
  executablePath: executable.path,
  fileCount: appFiles.length,
  totalBytes: appFiles.reduce((sum, file) => sum + file.bytes, 0),
  files: appFiles,
  framework: {
    package: frameworkPackageName,
    version: frameworkVersion,
    manifest: 'framework-manifest.json',
    runtimeIdentifier: 'win-x64',
    tfm,
    runtimeVersion,
    fileCount: frameworkFiles.length,
    totalBytes: frameworkFiles.reduce((sum, file) => sum + file.bytes, 0),
  },
};
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
const frameworkPackage = {
  name: frameworkPackageName,
  version: frameworkVersion,
  description: 'Bundled .NET runtime and third-party libraries for @550w/dsh-moss-team (win32-x64).',
  license: 'MIT',
  os: ['win32'],
  cpu: ['x64'],
  files: ['host/win-x64/**', 'framework-manifest.json'],
};
fs.writeFileSync(path.join(frameworkRoot, 'package.json'), JSON.stringify(frameworkPackage, null, 2) + '\n');
const frameworkManifest = {
  schema: 'moss-team-host-framework/v1',
  package: frameworkPackageName,
  version: frameworkVersion,
  runtimeIdentifier: 'win-x64',
  tfm,
  runtimeVersion,
  fileCount: frameworkFiles.length,
  totalBytes: frameworkFiles.reduce((sum, file) => sum + file.bytes, 0),
  files: frameworkFiles,
};
fs.writeFileSync(path.join(frameworkRoot, 'framework-manifest.json'), JSON.stringify(frameworkManifest, null, 2) + '\n');
process.stdout.write(JSON.stringify({ ok: true, manifest: 'host/host-build.manifest.json', runtimeIdentifier: manifest.runtimeIdentifier, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes, frameworkPackage: frameworkPackageName, frameworkVersion, frameworkFileCount: frameworkManifest.fileCount, frameworkTotalBytes: frameworkManifest.totalBytes, executableBytes: executable.bytes, executableSha256: executable.sha256 }) + '\n');
