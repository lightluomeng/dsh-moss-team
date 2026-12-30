# S2-B1 工具 HTTP Facade 与 pending-delivery HTTP 适配

## 接线

Host 单点接线由 developer-1 合入，模块提供两个扩展点：

```csharp
builder.Services.AddDshMossTeamToolFacade();
app.MapDshMossTeamPendingDeliveries();
```

固定工具仍走 Hooks 既有路由 `POST /v1/teams/{teamId}/tools/{toolName}` 与 `POST /v1/tools/{toolName}`，由 `AuthorizedToolDispatcher` 先完成 Orleans authority/策略/审计门，再调用 `ToolFacade`。模块只注册固定 33 个 handler，不修改 Hooks、contracts、Audit 或共享 `HostApp`。

## 33 工具映射

- 任务写命令：`dmt_create/change/block/unblock/start/progress/submit/complete/accept/reopen/stage_to/arrange/move/remove/archive/purge` 映射到 A2/A3 `IBoardGrain`/`ITaskGrain` 公开命令；`dmt_board_init/board_maintain` 映射 A3 Board 命令，`board_init` 在空板补建根节点。
- 任务评论：`dmt_comment` 映射 A6 `ITaskCommentGrain.AppendAsync`；`dmt_detail` 的 comments section 调用 `ListAsync`；`dmt_content_read` 读取 A6 讨论长文本 blob。
- 讨论板：`dmt_discussion_read/write` 映射 A6 `IDiscussionGrain.ReadAsync/WriteAsync`，包含 publish/patch/resolve/keep/remove、answers/schema 输入映射与 counts/revision 回执。
- 读工具：`dmt_summary/list/detail/tree/archivable/board_maintain/discussion_read` 经 `ProgressiveReads` 显式 `SyncFromFeedAsync` 消费 A5 `ITaskCardIndexGrain`（TaskCard/TreeDigest/RecentEvents/latestEvent/GetCard/TurnProjection/AuditInputs）；`dmt_events` 从 A4 TeamEvents Feed 做有界游标扫描；`dmt_content_read` 读取 A6 讨论长文本与 A8 附件 blob。结果按 S0 `result.schema.json` 封闭形状输出，不返回旧全量兼容 shape。
- 检查/运维：`dmt_archivable` 按 removed 节点与 days 列出可清理候选；`dmt_purge` 经 A3 `PurgeTaskAsync` 清理到期 removed 叶子；`dmt_archive` 支持显式根/到期根 dry-run 与确认归档。
- 宿主边界：`dmt_agent_archive`、`dmt_session_reset` 返回结构化 `host_retained` 错误，`dmt_export` 返回 `host_required`，由 B3 host bridge 执行，不在 Orleans HTTP facade 冒充宿主动作。
- 跨团队：`dmt_report_bug` 在当前板创建 analysis 任务（优先挂到标题为 `插件问题` 的 module）；`dmt_report_issue` 仅支持当前团队 target，其他目标显式拒绝。

`commandId` 以 `arguments.commandId` 为准；Node 薄转发在缺失时把 `dsh:<callId>` 同时注入 arguments 与顶层 envelope，调用方显式传入 `arguments.commandId` 时顶层 envelope 使用同一值，不覆盖显式输入。facade 通过请求边界中间件读取顶层 envelope（如有）：两者同时存在且不一致时拒绝 `command_id_mismatch`，仅一种存在时使用该值，二者均缺失时按 S0 生成新的服务端 commandId；不双重生成，不绕过可信层。Node 对嵌套 `result.ok=false` 做规范化返回，不自动重试；策略/健康/认证失败仍由 Hooks 以 403/503/401 direct-error 返回。

## Pending-delivery HTTP

`MapDshMossTeamPendingDeliveries()` 只接受 loopback + adapter bearer token：

- `GET /v1/teams/{teamId}/pending-deliveries?limit=1..100`：A6 `ListPendingDeliveriesAsync` 待投递请求。
- `GET /v1/teams/{teamId}/pending-deliveries/{requestId}`：A6 `GetRequestAsync`。
- `POST /v1/teams/{teamId}/pending-deliveries/{requestId}/claim`：body `{deliveryId?,attempt}`，A6 `ClaimDeliveryAsync`。
- `POST /v1/teams/{teamId}/pending-deliveries/{requestId}/outcome`：body `{deliveryId,attempt,status:"delivered"|"failed",errorCode?,error?,providerMessageId?}`，A6 `RecordDeliveryOutcomeAsync`。
- `GET /v1/teams/{teamId}/outbox/pending-deliveries`：A4 `IOutboxPumpGrain.ListPendingDeliveriesAsync` 元数据（不含 raw content）。
- `POST /v1/teams/{teamId}/outbox/dead-letter/{batchId}/requeue`：A4 `RequeueDeadLetterAsync`。

本模块只做 HTTP 适配，不复制 A6 Request 状态机或 A4 pump/outbox 权威。B3 host prompt 发送/重试/dedupe 消费 claim/outcome；C1 的 long-poll/snapshot 路由不在本模块。

## 已知边界

- `AuthorizedToolDispatcher` 当前不把 HTTP body `commandId` 放进 `ToolDispatchContext`，由 facade 自带请求边界中间件读取顶层 envelope 并与 `arguments.commandId` 校验一致性；domain 幂等键始终是最终解析的 commandId，不使用第二个生成键。
- dispatcher 将 handler 异常兜底为 `tool_failed`；facade 把领域/参数错误转为 S0 `{ok:false,data:null,error:{code,message,retryable,source}}` 结果（由既有 Hooks 外层包裹），不伪造成策略 deny/allow。
- 未绑定 session 的 `dmt_board_init` bootstrap 目前被 OrleansAuthorityGate 的 initialized/leaderBound 前提挡住；已绑定 leader 路径可用。
- A5 读模型在 `Stale`/`ThroughFeedSeq`/incarnation 不一致时 fail-closed（`read_model_stale`/`read_model_incarnation_changed`，retryable），不回退旧快照；读前显式同步 Feed，Board 树版本推进时触发重建；任务字段型未入 Feed 的写仍依赖 A4 outbox pump 的投递时延。`ProgressiveReads` 公开 `AcquireSnapshotAsync`/`ListAllCardsAsync`/`ListCardsAsync`/`GetRecentEventsAsync`/`GetCardAsync`/`GetTurnAsync`/`GetAuditInputsAsync` 供 C1/C2/B3 复用。
- `dmt_content_read` 支持 `blob:discussion/<sha256>`（A6 会话 `RequireReader` 后校验内容哈希）与 `blob:attachments/...`（A8 `GetContentAsync` 授权/完整性，仅当前版本；二进制返回元数据、`content=null`）；文本按 UTF-8 码点边界分页，单码点宽于 `maxBytes` 时返回该完整码点，非法 continuation 起始 offset 拒绝。`dmt_detail.attachments` 因 A8 无按 taskId 列附件的公开接口，显式返回空页；`TaskCard`/`TreeNode` 的 `attachmentsCount` 当前恒为 0，不代表真实计数，待 A8 只读计数/索引接口后接入。任务 `refs` 仅列出 ref/DetailRef 描述，任意文件路径与 `artifact:`/导出产物不开放，以 `unsupported_ref` 拒绝；A10 产物读取边界与 B3 export 仍由对应任务承担。
- 完整响应 UTF-8 字节预算（summary/list/tree 的默认/硬上限与按预算裁剪回执）尚未强制实现；当前只保证条目/字段上限与分页信号，预算实现与压力读数由后续条件跟踪。
- `dmt_purge` 只经 A3 清理 Board 索引，不删除附件/材料产物；宿主产物清理与 B3 export 由对应后续任务承担。
