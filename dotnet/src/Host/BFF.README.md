# S2-C1 BFF events / snapshot / pending 接缝

## Host 单点接线（dev1 m129.65）

```csharp
builder.Services.AddDshMossTeamToolFacade();
app.MapDshMossTeamBff();
```

`MapDshMossTeamBff()` 同时挂载：

- `GET /v1/teams/{teamId}/events/long-poll?sinceRev=&incarnation=&waitMs=&limit=`
- `GET /v1/teams/{teamId}/events/snapshot?incarnation=&sinceRev=&cursor=`
- B1 adapter-only `pending-deliveries` / `outbox/pending-deliveries` / dead-letter requeue 路由（`PendingDeliveryHttpModule`）。

Events 两路由仅接受回环地址 + Hooks `PanelToken`/`AdminToken`/`AdapterToken` 之一；无 token 401，非回环 403，错误不回显 team/target 细节。Node BFF owner 门在代理前置（见 `node/adapter/bff-events.js`），上游调用使用内部 panel/admin/adapter token，不将 token 透给浏览器/模型参数。

HostApp 接线未包含在本任务自有文件内，由 developer-1 m129.65 单点合入；A4 pump 周期 driver 同样由 Host 集成任务调用 `IOutboxPumpGrain.PumpOnceAsync`。

## 契约语义

- long-poll：`sinceRev`/`incarnation` 缺失、incarnation 不匹配、since>rev、Feed 返回 `fullSnapshotRequired`、或返回事件达到 limit 且仍有更多（慢消费者）时，响应 `fullSnapshotRequired:true` + `snapshotCursor`（当前 rev 字符串），events 最多 limit 条并标 `truncated/hasMore/omittedCount`；不无限回放。无新事件挂起至 `waitMs`（0..30000，默认 25000；limit 1..256，默认 64）后返回空 events+当前 rev，nextCursor 保持 since。响应固定 `incarnation,rev,fromRev,toRev,events,nextCursor,hasMore,truncated,omittedCount,fullSnapshotRequired,snapshotCursor`。
- 取消/断连：每个长轮询请求生成 waiterId，`HttpContext.RequestAborted` 触发 `ITeamEventFeedGrain.CancelWaitAsync(waiterId)` 释放等待者；waiter 上限由 A4 `TeamEventLimits.MaxWaiters=256` 控制，超限映射 HTTP 429 `{error:{code:"waiter_limit_exceeded",retryable:true,retryAfterMs:1000}}`。
- snapshot：经 B2 `ProgressiveReads.AcquireListSnapshotAsync`（内部显式 SyncFromFeed、校验 stale/ThroughFeedSeq/incarnation，无旧 LKG）返回同一 `(Snapshot,Status,Cards)` 元组后构造整份响应，不再二次 `ListAllCardsAsync`；`board/treeDigest/focus` 与 `taskCards`（含 treeDigest/childrenCount）来自同一一致性快照。`allCards` 仅用于 graph 统计；`taskCards` 只取 `!Archived && !Removed` 的可见卡（上限 200），`truncated/omittedCount` 按可见总数计算，隐藏卡不占预算、不调用附件计数。返回 `{incarnation,rev,cursor,snapshot:{board,taskCards,treeDigest,focus,discussion},truncated,omittedCount}`，`cursor=rev` 为后续 long-poll 起点；不返回旧全量兼容形状。`read_model_stale/unavailable` → 503 retryable；`read_model_incarnation_changed` → 409 retryable；不返回陈旧缓存。snapshot 省略可选 events（不伪增量），客户端从 cursor 重新长轮询。
- 响应中 `events` 为 B2 同款轻 EventPreview（eventId/type/at/by/summary/preview/taskId/panelVisible/truncated），不包含 `payloadJson`/正文/长评论；snapshot `taskCards[].attachmentsCount` 只对返回的可见卡（≤200 有界）由 A8 `IAttachmentTaskIndexGrain.CountAsync(DiscussionActor.System())` 查询真实可见计数，只有 A8 成功确认的 0 才是 0；`AttachmentErrors` 返回 503 `read_model_stale` retryable，其他异常返回 503 `read_model_unavailable` retryable，均不回退 0。A8 按 task 的计数/索引变更后，snapshot 重新查询实时计数（实时 Count 可能比 snapshot rev 新，客户端勿与后续事件重复累加）；m129.72 已提交真实 B2 附件 DTO，后续可收敛为读取 B2 DTO 字段。

## Node BFF 与 §10.2 全链路

- `node/adapter/bff-events.js`：`createBffEventsClient` 透传固定 query/signal，不做本地 rev 计算/权限判断；`createBffEventsPlugin` 注册 owner-only `/moss-team/client/events/long-poll?teamId=...`、`/moss-team/client/events/snapshot?teamId=...`，每条请求先 `connection.admit` 要求 `peer.principal.kind==="owner"`，失败 403 无目标信息；上游 abort 与客户端断连绑定，400 校验 waitMs/limit/teamId，错误映射保留 code/retryable/status，不缓存 allow。
- B3 pending worker：`attachHost` 已有 `pendingDeliveries.enabled/teams` + adapterToken + `workspaceRoot`/`workspaceRoots` + `resolveLeaderSessionId` 配置；调用 B1 adapter-only pending HTTP（`/v1/teams/{teamId}/pending-deliveries` claim/outcome）经 A6 公开权威，再经 host `sessionController.prompt` 闭集模板发送。
- C1 实际协同条件：HostApp 挂载 `MapDshMossTeamBff()`、A4 pump 周期 driver、Node 组合加载 `createBffEventsPlugin` 与既有 host plugin（adapterToken/workspaceRoot 配置）、C2 UI 使用 BFF owner 路由或 `createBffEventsClient`、D1 集成验证。当前未在真实 rc.4 DSH Web 端到端运行，不冒充已验。
