# Schedule job 接入矩阵（S2 A7）

`AddDshMossTeamSchedule` 只注册已实现真实业务路径的 `IScheduleJobHandler`。`ScheduleRuntimeOptions.Enabled` 默认 true，但 Host m129.65 生产接线使用 `Enabled=false`；D1 启用 governor 后，已实现的 `delayedTask` 生效，其他 kind 不冒充可用。

## Kind 矩阵

| kind | S2 状态 | 接入 |
|---|---|---|
| `delayedTask` | 已实现（仅此 kind） | A3 `TaskStateGrain` 事务内 producer/cancel；Host `DelayedTaskScheduleHandler` 真实消费；`AutoRegisterPatrol=false`。 |
| `patrol` | 禁用 | 无真实 H09 patrol driver/state/reminder/backfill；不注册 handler、不自动建 job；`AutoRegisterPatrol` 默认 false。 |
| `archiveSweep` | 禁用 | 无安全候选扫描/引用保护 sweeper；A3 仍只有命令式 `ArchiveTaskBatch`。不注册 handler/job。 |
| `purge` | 禁用 | 无安全候选扫描/引用保护 sweeper；A10 cleanup 清 ops 工件，不是任务 purge。不注册 handler/job。 |
| `ttlGC` | 禁用 | A8 只有显式 attachmentId 的单附件 GC；无全附件/标签枚举安全索引。不注册 handler/job。 |
| `export` | 禁用 | 无 Schedule export producer/payloadRef 映射；A10 ops export 与 B3 host-retained export 是各自权威，不双写。不注册 handler/job。 |

`ScheduleKindAvailability.Kinds` 暴露同一矩阵文案供可观测/文档使用；未实现 kind 没有 handler，若被非生产路径手工注册，governor 按既有 A7 语义以 `no_handler` 失败/死信，不伪成功。

## delayedTask 真实链路

- **Producer/cancel**：A3 `TaskStateGrain`（`ITransactionalState<TaskState>` + `[Transaction]`）在 Create、Change delayedUntil/清除、UpdateTaskFields、生命周期（Complete/Reopen/StageTo 等状态或 delayedUntil 变化）、Archive/Restore、Remove 成功后，按前后权威状态在同一 Orleans 事务内调用 A7 `IScheduleGrain.ScheduleDelayedTaskAsync` / `CancelDelayedTaskAsync`。只有任务 active（非 Archived/Removed/completed）且 `DelayedUntilMs>0` 才保持 job；改期重新登记，清除/完成/归档/删除取消；Restore 恢复 future/仍存在的 delayedUntil 时重建。无 delayedUntil 不建 job。
- **幂等/回滚**：schedule commandId 由 `teamId|taskId|task commandId|dueAtMs`（取消用 `teamId|taskId|task commandId`）SHA-256 派生；状态命令 replay 不再重复同步。同步调用加入 A3 同一 Orleans 事务，注入异常回滚时 TaskState 与 ScheduleState 一起回滚，不残留 job；A7 `EnsureDirectoryAsync` 的 Directory 登记在回滚后可留 ghost source，A4 pump 扫到空 outbox 正常跳过，不产生 fired，也不影响同 task 后续重建。
- **到期消费**：A7 governor `TickAsync` 在 claim 时按既有 A7 写 `schedule.job.fired` outbox（至少一次；每次 lease attempt 均会写，`DispatchKey=schedule:<jobId>:<dueAtMs>` 稳定）。Host `ScheduleGovernorService` 在分派时设置仅在 Host 内部的 `ScheduleDispatchContext.TeamId`，`DelayedTaskScheduleHandler` 校验 JobId/PayloadRef，读取该 team 的权威 `ITaskGrain.GetAsync`：不存在/Archived/Removed/completed、`DelayedUntilMs` 已清或已改期（与 job.DueAtMs 不等）、跨 team 上下文 → no-op，不误发提醒、不改状态。仍 active 且 delayedUntil 等于 job due 时，以 system actor + `ExpectedRev` CAS 调 A3 `ChangeTaskAsync(ClearDelayedUntil=true)`：同事务清 delayedUntil、写 `task.delay.cleared`、取消对应 Schedule job（controller 再 `CompleteJob` 收到 A7 `ignored` 状态，不报错）。该命令 commandId 由 `teamId|taskId|jobId|dueAtMs` 派生，重试幂等；`task.delay.cleared` 成功后只发生一次。若 CAS 冲突转 `task_rev_conflict` 交 A7 重试；任务被并发删除/归档则 no-op；Schedule outbox/任务 outbox 背压使事务失败，A7 按 lease/retry 处理。
- **可观测/消费者**：使用既有已登记事件类型 `schedule.job.created` / `schedule.job.fired` / `schedule.job.cancelled` / `task.delay.set` / `task.delay.cleared`；不新增 contracts/S0 工具/事件类型。A4 pump 将 task + schedule outbox 写入 TeamEvents Feed；C1 snapshot/long-poll 可交付；A5 snapshot 的 task latestEvent 可观测到 `task.delay.cleared`。`schedule.job.fired` 为至少一次投递，客户端/消费者应按 `DispatchKey`（jobId+dueAt）去重；业务状态清理由幂等 CAS 保证不重复。
- **多 team/重启**：Schedule key、Task key 均按 team 隔离；重启后 TaskState 的 delayedUntil 与 ScheduleState job 持久化保持，governor 继续消费；`DelayedTaskScheduleHandler` 只解析分派上下文 team 的 task，不跨 team。

## 非目标/边界

- 本任务未实现 patrol/archiveSweep/purge/ttlGC/export 的真实业务，且不注册这些 kind 的 handler；不宣称 A7 生产全启用。
- S2 的 A7 启用由 Host m129.65/D1 开关决定；本库的 `ScheduleRuntimeOptions` 与 handler 已就绪。实时提醒仅由 `schedule.job.fired` + `task.delay.cleared` 事件链交付，不引入宿主级系统通知。
- 与 m129.75 的 Board/Task cold-reader Take 自死锁修复解耦：该缺陷属 m129.75，本任务测试通过不代表该缺陷已修复。
