# 升级到 @550w/dsh-moss-team 0.4.0

> `0.4.0` 是正式版，发布在 npm 的 `latest` dist-tag。本文说明从 0.3.x 升级到 0.4.0 的要点；`0.3.1-rc.1`～`0.3.1-rc.4` 的文档保留为历史基线，不描述本版新增修复。

## 1. 发布事实

- 单一公开包 `@550w/dsh-moss-team@0.4.0`；沿用新线单包 Host、`./adapter/host-plugin.js` 与统一 `./client`（gate + vendored 任务面板，单模块单注册）。
- 内置 Host 为 self-contained、未签名 win-x64 产物，运行不依赖系统 .NET；Windows SmartScreen/AV/EDR 行为由分发方评估。
- 本版为正式版，发布在 npm 的 `latest` dist-tag；`rc`、`eval` 保留历史候选。实际 tarball 的大小、SHA-256 与验证读数见发布验证说明，不在随包文档写入会自失效的自身哈希。

## 2. 本版变更

本版汇总 0.3.1-rc.1～rc.4 的全部修复与能力，并补齐事件流、Outbox 与旧引用收尾。

- **事件流与 Outbox**：事件注册表与 payload schema 内嵌进 Platform 程序集，修复打包 Host 因缺少 `contracts/events/v1/registry.json` 导致事件投递全量失败；Outbox 死信改为 60 秒退避并在到期后自动重试，空批次不再先写 lease，消除每秒重试造成的 grain 全量重写与 SQLite WAL 写放大。
- **事件面板**：全板事件流改为「最近 100 条」且不再按 24 小时过滤；事件成员显示归一为 leader / 成员 / 用户 / 系统。

- **磁盘 I/O 降噪**：`TurnAuditHotCache` 在 seal 时只追加 WAL，不再同步执行 RotateWal→Save 全量 checkpoint→Load 回读→ResetWal；checkpoint 交由后台在 WAL 达到阈值（生产配置 4 MB）时压缩。`ScheduleGrain.TickAsync` 先用 `PerformRead` 判断是否存在到期任务或超限终态任务，空转直接返回不进入 `PerformUpdate`。Host 日志额外过滤 `Orleans` 与 `Polly` 到 Warning。
- **英雄模式限制在模型请求前生效**：此前 Leader 模式限制只在第一次 `tools/pre-execute` 时应用，新回合首条模型请求会先看到四个协作工具，第一次工具调用后才被隐藏，界面表现为「新增 4 个 → 移除 4 个」。现在在 `agent/pre-step`（模型请求前）就跟踪当前 agent 并应用 `tools.restrict({ deny })`；同策略命中缓存不重复施加，agent 实例更换时在同一 pre-step 内释放旧实例限制并挂上新实例限制。执行层仍在预执行阶段拒绝这四个工具。
- **孤立工作区团队重新认领**：当团队库已存在、但 Host 团队登记表没有该团队记录时，新 moss-team 会话的自动认领会因库内残留旧 leader 而得到 `workspace_already_bound`，随后工具调用被「会话缺少可信团队绑定」拦截、右侧面板无法读取任务数据。现在这类无登记的孤立团队可由当前已认证会话重新绑定；登记表内已存在且绑定其它 leader 的团队仍拒绝抢占。
- **Host 请求日志降噪**：内置 Host 对 `Microsoft.AspNetCore` 类别启用 Warning 级别过滤并随包重新编译，请求日志不再逐条写入日志文件，消除空闲时持续的磁盘写入。
- **Leader 模式工具面**：英雄模式只隐藏 `team_member`、`send_message`、`wait_agent`、`list_agents` 四个团队协作工具，其余继承工具保持可用。指挥官白名单固定为 `dmt_*`、`tdb_recall`，英雄黑名单固定为上述四项，两者均为代码预设；`/settings/commander`、`/settings/leader-mode` 与工作区 `moss-team-workflow.json` 传入的名单不再扩大或改写授权。
- **会话与提醒按模式对齐**：会话重置只对 `moss-team` 预设的会话生效，未绑定团队的会话跳过 leader 重绑与成员同步。每轮按需注入当前 Leader 模式与协同模式状态。英雄模式下不再触发成员错配与协同待确认提醒，改为提醒 leader 处理进行中的任务；`moss.state.board.missing-runner` 在英雄模式下不生效。
- **约束与面板**：上下文按角色剪枝（`moss.context.prune.by-role`）默认关闭，团队可在配置中显式开启。MOSS 团队设置新增只读的「Leader 模式工具名单」分组，以标签展示指挥官白名单、英雄黑名单与普通模式不过滤；设置侧栏不再单列 MOSS 团队分节。
- **Host 与提醒降噪**：内置 Host 把 `Microsoft.AspNetCore` 逐请求日志降到 Warning；未附加文件的路径提醒只识别图片与文档扩展名，接口路径、目录与日志文件不再误报。成员协同的最近工具结果年龄统计在部分消息未被追踪时仍能给出读数。
- **DSH 0.4.0-rc.1 兼容**：`engines.dsh` 与全部 `@deepseek-ai/*` peers 为 `^0.3.0-rc.1 || ^0.4.0-rc.1`；保留 `engines.node >=24`、React `^18.2.0` 与原有 0.3 范围，不声明 0.5。包内 `./client`、工具 schema 与 Host 路由契约不变。
- **预设条件禁用两行**：`moss-team` 预设在 `workflow-ptc`（`@deepseek-ai/dsh-workflow-ptc`）与 `tool-workflow`（`@deepseek-ai/dsh-tool-workflow`）上保留原行与原配置，新增按 `profileContext.runtimeVersion` 判定的 `disabled: !!js`。仅有效的 `>= 0.4` semver 会禁用两行；`runtimeVersion` 缺失（0.3.x/rc.4/rc.5）或格式不符时两行保持启用。条件只作用于这两行，不放宽工具授权、角色/预设守卫或约束。
- **团队能力保留**：`moss-team` 仍暴露 36 个 `dmt_*`（33 固定工具 + 3 个 leader-only `dmt_rest_list`/`dmt_rest_set`/`dmt_rest_clear`）；成员、审阅者与 standard/未知预设看不到 leader-only 工具，standard 仍零 `dmt_*`。
- **无准备休息前端入口**：统一 client 不渲染准备休息按钮、面板、tooltip、挂件，也不自动请求成员协作/准备休息状态；准备休息只由上述 leader-only 工具查询和修改，复用既有 `readyToRest` 与 member 下一回合开始时的归档清除约束。
- **authority 回退收紧**：默认约束 authority 的 primary `policyRevision` 仅当为 `undefined`/`null`/`''` 时才回退到 `toolPolicyRevision`；primary 存在但非法即使备值合法也 `AUTHORITY_INVALID`。数值 revision 仅接受非负安全整数并精确转换为十进制字符串；字符串 revision 保持非空且不超过 128 字符。仅 `normalizeAuthorityPolicyRevision`/`normalizeDefaultConstraintAuthority` 两处变化，不改 authorizer、角色、epoch 或约束规则。

## 3. 按当前 DSH 版本升级

1. 记录当前 DSH 版本、已装 MOSS 版本与 tarball 哈希；备份隔离 `DSH_HOME`、profile 的 manifest/配置、工作区任务与附件目录。不要打印或复制凭据。
2. 停自有旧实例，确认自有 Host 端口释放；不要影响其它运行实例。
3. 在隔离 profile 用 DSH `plugin --profile <隔离profile> add <0.4.0 tgz>` 安装。0.3.x 环境沿用 rc.1 的 Host/配置；0.4.0-rc.1 环境应直接通过包声明兼容门，不依赖逐版本豁免。若隔离模板中与本包无关的基础包被 0.4 兼容门拦截，仅可对该外部包使用 DSH 官方精确版本豁免并单独记录；不得豁免被测 MOSS 包。
4. 核对 `pluginManager/listBundles`：`@550w/dsh-moss-team@0.4.0` 为 `installed:true`、`enabled:true`、`official:false`、可移除；`pluginInventory/list` 的包行与预设行 `fiberPhase:"active"`、无 diagnostic；`agentPresets/list` 中 `moss-team` 的 `broken` 为空，`standard` 在列。
5. 核对 `moss-team` 与 `standard` 会话均可创建；在绑定 leader/工作区的隔离实例中，经统一 client 或授权 BFF 检查任务读写、leader 非降级、`authority` 字段（运行时 numeric `toolPolicyRevision` 应规范化）与工具面；`standard` 不出现 `dmt_*`。
6. 0.4.0-rc.1 下两行 workflow 由条件禁用，团队成员的委派由 `tool-team-member` 承担；不期待已移除的 workflow/PTC 工具存在。0.3.x 下两行仍启用。
7. 回滚见 [rollback-0.4.0.md](rollback-0.4.0.md)；已知边界见 [known-limitations-0.4.0.md](known-limitations-0.4.0.md)。

## 4. 验证与发布边界

| 项 | 判据 | 证据范围 |
| --- | --- | --- |
| 身份与声明 | 版本 `0.4.0`、声明范围、条件行形状、资产/客户端/打包清单一致 | 包门禁、运行时资产同步、串行 Node 测试 |
| DSH 安装/预设/会话 | 0.4 不豁免可安装；0.3 rc.4/rc.5 条件表达式正常；预设健康 | 隔离候选验证说明 |
| Host/路由/工具/UI | 独立 Host 凭据与端口下授权路由、任务板、leader 工具面、无休息 UI | 隔离验证范围与未验边界以候选验证说明为准 |

自动化、隔离 stub 或宿主探针不等同于生产多用户、真实供应商模型质量或主实例升级验收；未验项不构成发布声明。
