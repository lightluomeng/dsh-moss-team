# @550w/dsh-moss-team 0.3.1-rc-alpha.2 已知限制与验证边界

> 版本为评估版预发布，发布在 `eval` dist-tag，非 `latest`；不切换 live。本页只说明 0.3.1-rc-alpha.2 的边界；0.3.1-rc.1 的完整历史限制清单见 [known-limitations-0.3.1-rc.1.md](known-limitations-0.3.1-rc.1.md)，其中 rc.1 的版本号、测试计数与验证结论不代表本版。

## 1. 平台与分发

- 当前仅支持 Windows x64：主包声明 `os:["win32"]`、`cpu:["x64"]`，平台框架子包 `@550w/dsh-moss-team-framework-win32-x64@1.0.0` 也仅支持 win32-x64；未打包 Linux/macOS 子包与 apphost，macOS 需后续新增平台子包。
- 框架子包版本独立于主包：主包 `optionalDependencies` 固定到 `1.0.0`；新增/升级/降级 NuGet、修改 TFM/RID 或 .NET runtime 时必须同步升框架子包并验证旧主包兼容性。
- 内置 Host 为未签名 win-x64 产物，拆分为应用层（8 文件）与框架层（384 文件），首次启动合并到 `~/.dsh/moss-team/host/runtime/win-x64/<app>-<fw>/`；运行无需系统 .NET。Windows SmartScreen/AV/EDR 行为由分发方评估。
- 版本 `0.3.1-rc-alpha.2` 是评估版预发布，已发布 npm 的 `eval` dist-tag，未改 `latest`/live。实际候选 tarball 的大小、SHA-256 与验证读数记入候选验证说明。
- 默认 Host/数据库只面向本机回环与隔离测试；不得把隔离 stub、探针或自动化的结果写成真实供应商模型质量或生产多用户验收。

## 2. DSH 运行时兼容

- 声明范围为 `engines.dsh` 与全部 `@deepseek-ai/*` peers：`^0.3.0-rc.1 || ^0.4.0-rc.1`，不声明 0.5。声明覆盖不等于每个未来的 0.4.x 预发布均已实测；本候选的隔离实测版本是 0.3.0-rc.4、0.3.0-rc.5 与 0.4.0-rc.1。
- DSH 0.4.0-rc.1 已移除 `dsh-workflow-ptc` 与 `dsh-tool-workflow`。条件 `disabled: !!js` 只在这两行按有效 semver `>=0.4` 生效，0.4 下不加载已移除插件；因此 0.4 下不提供依赖这两行的 workflow/PTC 委派能力，`tool-team-member` 仍保留。0.3.x 的 `runtimeVersion` 缺失时两行保持启用。
- 条件表达式对非字符串/缺失/格式不符的 runtime 值不报错地视为“不禁用”；0.4 下这是兼容基线，未来 0.5+ 不自动成为受支持运行时。
- 0.4 升级指南中的其它契约变化（例如 Cordis 事件参数、timer 服务键、会话历史/工作区文件 API、工具展示等）未以本包新增适配替代；本版仅做两行预设的条件禁用及声明更新，不放宽授权、角色/预设守卫或约束。

## 3. 团队行为与 authority

- `moss-team` 预设提供 36 个 `dmt_*`（33 固定 + 3 个 leader-only 准备休息工具）；成员与审阅者不显示也不可调用 leader-only 工具，standard/未知预设仍零 `dmt_*` 且 fail-closed。实际可见原生工具随 DSH 运行时变化。
- 统一 client 不渲染准备休息面板/按钮/tooltip/挂件，不自动轮询成员状态；`readyToRest` 由 leader-only 工具修改，成员下一回合开始时仍按既有约束归档其上下文并清除标记。工具不直接归档、解绑或改成员 status。
- 默认约束 authority 仅当 primary `policyRevision` 严格缺失（`undefined`/`null`/`''`）时回退到 `toolPolicyRevision`；primary 存在但非法即使备值合法也 `AUTHORITY_INVALID`。数值 revision 只接受非负安全整数；既有字符串 revision 的空白/形似数值宽松与只检查部分 `authorizable`/`leaderModeValid` 边界沿用父实现，不在本版收紧。
- 约束 fail-closed、13 条内置规则、规则 9 冻结、规则 12/13、成员归档清除以及旧数据保留语义沿用 rc.1 实现与限制；相关残余、F4–F7 与未实测项按 rc.1 历史限制清单及候选验证说明披露。

## 4. 验证边界

- 串行 Node 测试、打包门禁、真实隔离 Host 集成、隔离 DSH 安装/预设/会话/HTTP 探针、浏览器 UI 探针、真实模型回合属于不同证据层次；各自覆盖范围与未验项在候选验证说明中逐项列明。
- 真实模型供应商、真实用户账号或生产会话的凭据不用于候选开发验收；若隔离环境缺少独立模型凭据，真实模型回合/工具 hooks 标为未验证，不冒充通过。
- 主实例与外围第三方插件不在本候选安装范围内；本版不升级主实例、不迁移真实任务数据、不发布 npm。
