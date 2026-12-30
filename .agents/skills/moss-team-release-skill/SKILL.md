---
name: moss-team-release-skill
description: 发布 @550w/dsh-moss-team 的应用主包与平台框架子包（拆分构建、打包、按序发布、预览验证），以及新增平台兼容声明时使用。触发：发版、改动 build-host/pack/runtime 合并逻辑、或新增 macOS/Linux 平台框架子包。
---

# MOSS Team 双子包发布流程

工程根目录：`D:/DEV/yunshu-station/Repos/dsh-moss-team`。以下命令默认工作目录为工程根目录，使用 git bash。

## 产物与版本

一个发布由两个 npm 包组成：

- **应用主包** `@550w/dsh-moss-team`：应用 DLL/exe、`DshMossTeam.Host.deps.json`、`DshMossTeam.Host.runtimeconfig.json` 以及 Node 适配器、约束、UI、文档等插件代码。版本在 `node/package.json` 的 `version`。
- **平台框架子包** `@550w/dsh-moss-team-framework-<平台>`：.NET 运行时、ASP.NET Core、第三方 NuGet/原生库及卫星资源目录，附 `framework-manifest.json`。当前实现为 `@550w/dsh-moss-team-framework-win32-x64`，版本来自主包 `node/package.json` 的 `optionalDependencies` 中该包的值。

版本规则：
- 纯应用代码更新：只升主包版本，框架子包不动。
- 新增/升级/降级 NuGet、改 `TargetFramework`/RID、更新 .NET runtime：升框架子包版本（先改主包 `optionalDependencies` 里的框架版本，再运行 `node scripts/build-host.mjs`，脚本会读取该值），并验证旧主包与框架子包的兼容性。
- 主包当前只支持 win32-x64 时，主包保留 `os:["win32"]`、`cpu:["x64"]`。支持多平台后，主包不写 `os`/`cpu`（或只写确需放行的并集），由各平台框架子包声明 `os`/`cpu`；主包 `optionalDependencies` 列出所有平台子包，平台 apphost（很小）按 RID 放主包或子包。不要把多个 RID 的运行时塞进同一个框架子包：npm 的 `os`/`cpu` 是包级的，会导致所有平台下载全部运行时。

## 构建与门禁

```bash
cd node
node scripts/build-client.mjs      # 仅当 client 改动或怀疑产物过期
node scripts/build-host.mjs
node scripts/sync-runtime-assets.mjs
node scripts/package-gate.mjs --stage t4 --json
node scripts/pack-selfcheck.mjs --stage t4
```

`build-host.mjs` 的产物：
- 主包应用层：`node/host/win-x64/` 下 8 个顶层 `DshMossTeam.*` 文件；
- 平台框架层：`node/framework/win32-x64/` 下 384 个运行时/依赖文件 + `package.json` + `framework-manifest.json`（该目录被 `.gitignore` 忽略，不提交）；
- 主包 `node/host/host-build.manifest.json` 记录应用层文件哈希及框架包名/版本/运行时版本；框架层由 `framework-manifest.json` 记录自身文件哈希。

注意：`package-gate` 的 `release` 阶段仍有既有阻断（T5b/T9 等），不要绕过；评估版发布目前走 `t4` 门禁。`sync-runtime-assets.mjs` 必须在校验前运行，否则 `runtime-assets.manifest.json` 会过期。

## 本地打两个包

```bash
mkdir -p dist
cd node
npm pack --pack-destination ../dist
cd framework/win32-x64
npm pack --ignore-scripts --pack-destination ../../../dist
```

预期（当前 win32-x64）：
- 主包约 2.4 MB / 160 文件，包含 `DshMossTeam.Host.exe`、应用 DLL、deps/runtimeconfig，不包含 `coreclr.dll`、`hostfxr.dll`、`System.*` 或第三方运行时 DLL；
- 框架子包约 57 MB / 386 文件，包含 `framework-manifest.json`、`host/win-x64/` 下的运行时/依赖和卫星资源目录，不包含 `DshMossTeam.Host.exe` 或 `DshMossTeam.*.dll`。

## 本地与预览验证

1. 在隔离 profile（例如 m163 预览 profile `D:/DEV/yunshu-station/.moss-team/tasks/m163/runtime/dsh-home/profiles/m163-preview`）安装两个本地 tarball。本地验证时把框架子包作为直接 `file:` 依赖并加 `--no-optional`，避免 pnpm 去 registry 找尚未发布的 optional 子包：

```bash
cd /d/DEV/yunshu-station/.moss-team/tasks/m163/runtime/dsh-home/profiles/m163-preview
pnpm remove @550w/dsh-moss-team @550w/dsh-moss-team-framework-win32-x64
pnpm add "file:<主包.tgz>" "file:<框架子包.tgz>" --no-optional
```

2. 验证合并 Host：用已安装的 `host/runtime.mjs` 调 `ensureEmbeddedHost`，设置临时 `MOSS_TEAM_HOST_HOME` 以及互不冲突的 `MOSS_TEAM_PORT` / `MOSS_TEAM_SILO_PORT` / `MOSS_TEAM_GATEWAY_PORT`。检查：
   - `host-home/runtime/win-x64/<主包版本>-<框架版本>/` 生成合并目录，含 `merged.manifest.json`，文件与原发布产物逐文件 sha256 一致；
   - `/health/ready` 返回 200；
   - 用 `started.stop('validation')` 停止（不要留下 supervisor 进程；不要直接改 `node_modules`）。

3. 验证预览 Web：重启预览 web（`m310.14/scripts/restart-web-040.mjs --label=...`），确认 `59821 /health/ready=200`、`59820 /=401`；用 Playwright 打开已绑定的 leader 会话，确认 MOSS Team 面板加载、发消息正常、会话扫描无 violation、`host-diag.jsonl` 无 `observation_rejected`。本地验证结束后，预览 profile 改回正式 registry 依赖，避免把 `file:` tarball 留在预览环境。

## 发布顺序

先发布平台框架子包，再发布主包；主包的 `optionalDependencies` 版本必须在 registry 已可见。

发布说明文件保持简洁：发布 README 直接使用仓库根 `README.md`（复制到 `node/README.md`），只在根 README 的「更新说明」小节追加本版本的简短变更（1–3 条），不另行维护长篇 package README，不把能力清单、内部验证记录或实现细节堆进 README；技术细节放 `docs/`。根 README 需保留随包文档链接及 `预发布候选` / `未签名` 等发布门禁检查所需的措辞。

```bash
npm publish <框架子包.tgz> --tag=eval --access=public --registry=https://registry.npmjs.org/ --ignore-scripts --//registry.npmjs.org/:_authToken=${NPM_TOKEN}
npm view @550w/dsh-moss-team-framework-win32-x64 version --registry=https://registry.npmjs.org
npm publish <主包.tgz> --tag=eval --access=public --registry=https://registry.npmjs.org/ --ignore-scripts --//registry.npmjs.org/:_authToken=${NPM_TOKEN}
```

规则：
- token 只能从机密库注入（如 `dsh_secret_use` 的 `NPM_TOKEN`），不要打印、不要写进文件或 argv 明文。
- 默认 registry 可能是 npmmirror；校验和发布都显式指定 `--registry=https://registry.npmjs.org/` 或直接查 npmjs packument。
- npm 发布可能异步“staged”：版本尚未出现在 packument 时不要重复上传同版本；遇到 `409 Cannot publish over previously staged version` 视为等待传播，不要重试上传，轮询 registry 可见后再继续。
- 发布后核对 `dist-tags`：评估版只让 `eval` 指向新版本，`latest` / `rc` 保持不变；只有明确要切正式候选时才改其他 tag。

## 约束与常见坑

- 不修改 `node_modules` 内的宿主文件：运行时把应用层和框架层合并到用户可写的 `host-home/runtime/win-x64/<appVer>-<fwVer>/`，使用临时目录 + 原子 rename；启动中的 host 不能覆盖 DLL。
- `deps.json` / `runtimeconfig.json` 永远归主包；框架子包只放运行时和第三方依赖。框架版本变化后，必须验证旧主包 `deps.json` 与新框架的兼容性。
- 多平台声明：主包多平台时不写 `os`/`cpu`，各平台子包分别写 `os`/`cpu`；主包不能靠 `os`/`cpu` 表达“仅 win32-x64 与 darwin-arm64”这类非笛卡尔组合，组合不支持时由启动器明确报错。
- 新增平台 RID 时，`build-host.mjs` 当前只构建 `win-x64`，需要按平台扩展发布命令、`framework/` 目录名、框架包名、`HOST_BINARY_RELATIVE`/运行时合并路径和 apphost；Swift/平台权限、macOS Gatekeeper 与 .NET 10 的 macOS 14+ 限制要在真机验证。
- 不提交 `node/framework/`、不提交临时 tarball；不触碰主实例 3080；不把本地 `file:` 依赖当作发布产物。
