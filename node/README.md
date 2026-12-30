# dsh-moss-team

dsh-moss-team 是 DeepSeek Harness 的团队协作插件。它把单个 DSH 会话扩展为有分工的团队，用共享任务板推进工作，并在流程关键节点自动检查与提醒。Orleans 服务保存权威状态，Node 适配层连接 DSH 会话、工具和面板。

## 团队成员

**设计意图**：让多个 Agent 像团队一样长期协作。leader 负责拆任务、派活和收口，成员按角色执行；会话绑定保证动作有可信归属，leader 模式与协同模式调节人、leader 和成员的分工，唤醒、休息和会话重置管理成员的生命周期。

- 成员角色：`developer`、`analyst`、`reviewer`，按 `<角色>-<序号>` 命名；leader 不占成员名额。
- Leader 模式：普通、指挥官、英雄；协同模式下更频繁地把判断交给用户。
- 会话绑定、成员消息与执行提示、上下文休息/恢复、leader 会话重置。

## 任务面板

**设计意图**：用一块共享任务板承载团队协作事实，替代聊天里的口头约定。任务状态、产出、评论和事件有唯一权威来源，leader、成员、用户和面板看到同一份状态。

- 任务树：L1 场景、L2 模块、L3 任务；支持认领、进度、验收、打回、阻塞、阶段调整、归档。
- 任务内容：评论、事件时间线、产出路径、附件与标签库。
- 讨论板：把待用户拍板的事项整理成结构化问卷，按轮次提交和处置。
- 面板与工具：MOSS Team 侧边栏提供任务和事件视图；Agent 通过 `dmt_*` 工具读写任务板。

## 约束引擎

**设计意图**：把团队流程中反复出现的检查做成版本化、可配置、可解释的规则。引擎在关键节点检查团队状态，发现偏差就提醒或修复，让 leader 不必靠记忆维持流程，用户不必逐项提醒。

- 规则集支持 shadow / enforce、团队级提示文案覆盖和实时下发。
- 触发点覆盖轮次、工具调用、上下文准备和定时巡检；命中后提醒、归档、压缩、剪枝或限制工具。
- 同一触发点的提醒按会话合并，提示驱动的轮次跳过重复检查，避免提示风暴。

## 安装与支持

当前正式版为 `0.4.2`，已发布到 npm `latest`；内置 Host 为未签名 win-x64 产物，随包分发，运行不依赖系统 .NET。

- 平台：目前仅支持 Windows x64（`win32-x64`），macOS/Linux 后续通过新增平台框架子包支持。
- 包结构：应用主包 `@550w/dsh-moss-team` 和平台框架子包 `@550w/dsh-moss-team-framework-win32-x64@1.0.0`；主包通过 `optionalDependencies` 自动安装对应平台框架。
- 运行时：首次启动把应用 DLL/exe 与框架 DLL 合并到用户目录后运行，不要求系统预装 .NET。

## 更新说明

### 0.4.2

- 旧 UI BFF 的 Host/Origin 校验对齐 DSH 远程访问规范：在 loopback 与 legacyAllowedHosts 之外，接受 DSH `connection.isTrustedRequest` 放行的可信 authority（profile 的 `connection.trustedHosts`）。
- 修复经公网域名/同源反向代理访问时 `/moss-team/*`、`/tasks-*`、`/workspace-team/*` 等旧 UI 接口被误判 `403 invalid-host`，导致 Leader 模式/模型策略显示不可用、面板打不开的问题；Origin、Sec-Fetch-Site 与写请求 JSON 边界保持不变。

### 0.4.1

- 未绑定/待接手的会话不再拦截所有工具：只有 `dmt_*` 团队工具被拒绝并提示从右侧 MOSS Team 面板接手；`pwsh`、文件、搜索、智能体等普通工具直接放行。
- 工作区团队缓存只作提示：旧 leader 的本地缓存不再永久拒绝新会话，由 Host 重新判定；孤立或已清空的团队可正常重新绑定。
- 默认工作区模式支持面板接手：`pending_claim` 携带候选，面板「接手」通过 Host leader-takeover 把现有面板 leader 切到当前会话。
- 归档/会话重置恢复：当前会话未绑定但原 leader 已不在活跃会话时，新会话自动接手面板；原 leader 仍活跃时不抢占。

### 0.4.0

- 汇总 `0.3.1-rc.1`～`rc.4` 的全部修复与能力：英雄模式工具限制在模型请求前生效、孤立工作区团队可重新认领、Leader 模式/会话重置/约束与面板对齐、DSH 0.3/0.4 兼容。
- 磁盘 I/O 降噪：热审计缓存改为 WAL 追加 + 4 MB 阈值后台压缩，`Orleans`/`Polly` 日志过滤到 Warning，空转调度 tick 不再提交写事务。
- 事件流与 Outbox：事件注册表与 payload schema 内嵌进 Platform 程序集，修复打包 Host 事件投递全量失败；Outbox 死信 60 秒退避并自动重试，空批次不再先写 lease，消除每秒重试造成的 grain 全量重写与 SQLite WAL 写放大。
- 事件面板：全板事件流改为「最近 100 条」且不按时间过滤；事件成员显示归一为 leader / 成员 / 用户 / 系统。
- 旧引用与测试基线收尾：原版 UI 基线入仓，补丁清单可完整回放；清理旧路径与过期断言。

### 0.3.1-rc.4

- 修复英雄模式下工具清单的回合内抖动：Leader 模式工具限制提前到 `agent/pre-step`（模型请求前）应用，新回合的首条请求就不再暴露 `team_member`、`send_message`、`wait_agent`、`list_agents`，不再出现「新增 4 个 → 移除 4 个」。
- 执行层仍保持 fail-closed：即使宿主未完成可见性同步，英雄模式下这四个工具调用也会在预执行阶段被拒绝。

- 磁盘 I/O：热审计缓存不再在每次 turn seal 时同步重写并回读整份 checkpoint，改为 WAL 追加 + 4 MB 阈值后台压缩；内置 Host 将 `Orleans`、`Polly` 日志过滤到 Warning；空转的调度 tick 先只读检查，没有到期任务或待清理项时不再提交写事务。
- 事件流与 Outbox：事件注册表与 payload schema 内嵌进 Platform 程序集，修复打包 Host 因缺少 `contracts/events/v1/registry.json` 导致事件投递全量失败；Outbox 死信改为 60 秒退避、到期自动重试，空批次不再先写 lease，消除每秒重试造成的 grain 全量重写与 SQLite WAL 写放大。
- 事件面板：全板事件流改为「最近 100 条」且不再按 24 小时过滤；事件成员显示归一为 leader / 成员 / 用户 / 系统。
### 0.3.1-rc.3

- 修复工作区团队登记丢失、团队库仍残留旧 leader 绑定时新会话无法认领的问题：孤立团队可由当前已认证会话重新绑定，登记表内已绑定其它 leader 的团队仍拒绝抢占。
- 内置 Host 将 ASP.NET Core 逐请求日志过滤到 Warning 并随包重新编译，消除空闲时的持续日志刷盘 IO。

### 0.3.1-rc.2

- 英雄模式只隐藏 `team_member`、`send_message`、`wait_agent`、`list_agents` 四个团队协作工具，其余继承工具保持可用；指挥官白名单与英雄黑名单固定为代码预设，不可通过接口或工作流配置改写。MOSS 团队设置里以只读标签展示这两份名单。
- Leader 模式与会话注入：会话重置只按 `moss-team` 预设门控；每轮按需注入当前 Leader 模式与协同模式状态；英雄模式下不再触发成员错配与协同待确认提醒，改为提醒 leader 处理进行中的任务。
- 约束与面板：上下文按角色剪枝默认关闭；英雄模式下的提醒与工具面保持一致；设置侧栏不再单列 MOSS 团队分节；内置 Host 降低逐请求日志噪音，附件路径提醒只针对图片与文档。

### 0.3.1-rc.1

- 内置 Host 拆分为应用主包与 win32-x64 平台框架子包，主包通过 `optionalDependencies` 自动安装框架子包。
- 首次启动按版本合并到用户目录后运行，不要求系统预装 .NET。
- 当前仅支持 Windows x64；候选版发布在 npm 的 `rc` dist-tag，不是 `latest`。

## 随包文档

- [升级到 0.4.2](docs/upgrade-0.4.2.md)
- [从 0.4.2 回滚](docs/rollback-0.4.2.md)
- [已知限制与验证边界](docs/known-limitations-0.4.2.md)

## 仓库结构

| 目录 | 职责 |
| --- | --- |
| `dotnet/` | Orleans / .NET 服务源码、方案、测试与构建配置。 |
| `node/` | Node 适配器、约束引擎、工具、面板与打包脚本。 |
| `contracts/` | 跨语言、版本化的 HTTP API 与 JSON Schema 契约。 |
| `docs/` | 架构、协议、升级与发布文档。 |
| `.agents/skills/` | 工程协作技能，包括 `moss-team-release-skill` 发布流程。 |
