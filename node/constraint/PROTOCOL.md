# Constraint Protocol 1.0：E11 动作能力与 durable 幂等

本文件补充 `spec/schemas/constraint-result.v1.schema.json` 与 `spec/registry/port-registry.v1.json` 在 E11 与持久幂等上的执行语义。不改 v1 控制面枚举、结果 schema 或规则 sourceHash 算法。

## 1. E11：规则级 required 动作能力

规则在 `when` 命中后、shadow 记录、frequency throttle、`matched` 入列及任何端口调用之前，按 `(type,version)` 对其全部 `actions` 做能力预检。预检只读 descriptor/request capabilities，不绑定具体 ruleId，不执行端口，不写回执或频控。

| 条件 | 结果 |
| --- | --- |
| 规则 `requires` 缺失 | 保持原语义：非 deny/fail-closed 规则 `skipped(reason=capability_unavailable)`+warning；deny/fail-closed error |
| 非 deny 且 `fallback.onCapabilityUnavailable != fail_closed`；某 `required` 动作未知 type | 整条规则不执行：`matched` 不含该规则、不贡献 `outcome`、`actions` 不产生该规则记录；`skipped[]` 含 `{ruleId,reason:"required_action_unavailable",missing:[...]}`；warning `ACTION_UNKNOWN`（带 ruleId/actionId/type/version/required:true） |
| 同上；已知 type 但版本未注册/不支持 | 同上；warning `ACTION_VERSION_UNSUPPORTED` |
| 同上；descriptor 已注册但 request.capabilities 无该 `(type,version)` | 同上；warning `CAPABILITY_UNAVAILABLE` |
| `required:false` 动作不可用（非 deny/fail-closed） | 规则仍 `matched` 并计 `outcome`；该动作不调用端口，结果为 `skipped` + warning（原因码为上述之一）；其余可用动作照常。warning 每动作每次求值只发一次 |
| 多动作中任一 `required` 缺失（非 deny/fail-closed） | 整条规则按 first unavailable 处置一致为 rule-level skipped；即使同规则还有可用/可选动作，也不预留/提交频控、不调用任何端口、不产出动作结果 |
| deny 或 `fallback.onCapabilityUnavailable=fail_closed` 且 required 缺失 | 保持受控 fail-closed `outcome:"error"`、`error.code` 为 first unavailable code、`source:"fail-closed"`；不调用端口。deny 的可选动作缺失仍可 deny，并给 warning |
| shadow/dry-run 规则 required 缺失且非 fail-closed | 同 rule-level skipped+warning；不产生 `shadow_matched` 或 planned 动作、无端口调用 |
| 多个候选规则中一条因 required 缺失跳过 | 其他可得规则仍正常 matched/算 outcome/执行自身动作；跳过规则不影响 outcome |
| 同一 requestId 重放 | 返回缓存结果 `replayed:true/source:"cache-replay"`，matched/skipped/warnings/actions 与原结果一致；不产生端口或频控副作用 |

`required` 缺省为 true。warning 只含 typed 元数据/id，不回显 params、payload、projection 原文。`missing` 每项最多 128 字符，形如 `<actionId>:<type>@<version>:<CODE>`，最多32项。结果/trace schema 不新增字段。

边界：本预检的 unavailable 指端口 descriptor/版本/request capability 不可用。若端口先声明 capability 可执行、运行时才返回 `{status:"unsupported"}`，那是已进入执行阶段的结果；非 deny 规则不会被追溯改写成 skipped，动作保持既有 `unsupported`/warning，且不提交成功回执或频控。规则作者应以准确 `requires`/宿主的真实 capability 清单避免把不可执行端口宣告为可用。

## 2. Durable 状态接口

```js
import { createDurableConstraintState } from './durable-state.js';
const durableState = createDurableConstraintState({
  dataDir: protectedPrivateDirectory,
  maxReceipts: 20000,
  maxBuckets: 20000,
  maxRequestCache: 1024,
  leaseMs: 30000,
  recoveryPolicies: { 'moss.notify.send': 'no-retry' },
  now: () => Date.now(),
});
const engine = createConstraintEngine({
  compiledRuleSet,
  authoritySnapshot,
  portHost,
  durableState,
});
// dispatcher/owner lifetime end:
durableState.close();
```

`dataDir` 必须显式传入；缺失抛 `CONSTRAINT_STATE_PATH_REQUIRED`。也支持 `createConstraintEngine({durable:{dataDir,...}})` 自行创建，或 `durable:true,durableOptions:{...}`。durableState 与显式 InMemory store 混用抛 `CONSTRAINT_DURABLE_CONFIG_CONFLICT`；不存在失败后改用内存 store 的路径。

- 文件：`<dataDir>/state.sqlite`（及 SQLite WAL/SHM），进程独占锁 `<dataDir>/constraint-state.lock`。目录强制私有；Windows 仅 SYSTEM/Administrators/当前运行账号最小ACL并校验，POSIX chmod 0700/0600尽力。
- SQLite `journal_mode=WAL`、`synchronous=FULL`、`foreign_keys=ON`、`busy_timeout=2000`、`secure_delete=ON`；打开执行 `quick_check`，损坏/非数据库抛 `CONSTRAINT_STATE_CORRUPT`，关闭锁文件不保留；live 第二 opener 抛 `CONSTRAINT_STATE_LOCKED`。
- 保存内容：receipt key/fingerprint/记录/过期时间；reservation owner/state/fingerprint/receiptId/action type/version/idempotencyKey/lease/attempts；throttle buckets/reservations；request cache 的SHA256指纹与结果JSON；sequence outerKey/seq/eventId。
- 不保存请求原文/payload/projection/正文/token：request cache 仅比较 `sha256(requestFingerprint)`；写入 receipt/cache 前递归拒绝凭据/正文类字段名及 Bearer/私钥/token查询字面量，抛 `DURABLE_SENSITIVE_CONTENT_REJECTED`，不静默截断或落盘。测试扫描 SQLite/WAL 文件确认 payload/body/token marker 不存在。
- 操作失败抛 `CONSTRAINT_STATE_UNAVAILABLE|CLOSED|CORRUPT|LOCKED` 等；engine 不缓存这些 fail-closed error，不退回内存。已提交 receipt 的 `get` 仍可校验返回。

## 3. 回执、频控、请求缓存与序列

- receipt：`key=(teamId,type,version,idempotencyKey)`。同键同 fingerprint 返回原 receipt（规则动作 `replayed`，不调端口）；不同 fingerprint `IDEMPOTENCY_KEY_REUSED`。`noop` 与 `applied` 都是成功 receipt，依赖动作可继续。保留期按 descriptor `receiptRetentionMs`。
- throttle：规则级 cooldown/dedupe bucket 持久保存，按 `request.occurredAtMs`/`turnId` 计算窗口；跨重启仍抑制，到期按窗口放行。只有整个规则 `plan.actionSuccess=true` 且至少执行成功/重放路径才 commit；端口确定失败、丢弃、preflight skip/E11 skipped、deny 不提交 bucket。reserve 在调用端口前，失败 finally 释放未开始 reserved。
- requestCache+sequence：成功求值通过 `commitEvaluation` 在同一 SQLite 事务原子写结果缓存与最大 seq/eventId。关闭重开后同 requestId 同指纹返回 cache replay；不同指纹 `REQUEST_ID_CONFLICT`；新 requestId 的 seq 小于已接收 `STALE_EVENT`、等于 `OUT_OF_ORDER_EVENT`，更大接受。错误结果缓存不含 store不可用/不确定幂等类 fail-closed。
- receipt与throttle是独立持久提交点，不宣称二者原子事务。若进程在最后动作 receipt已提交、规则 throttle尚未提交之间死亡：同 request 重试先命中 receipt 为 `replayed`、不调端口，并在本次完整 replay 成功后补提交 throttle；不同新事件若恰好抢先在该间隙到达，可能看到尚未落盘的 throttle。该微小窗口作为残余披露，需更强同事务 outbox 时另立协议版本。

## 4. In-flight 与崩溃恢复

preflight 为每个将执行的 `(type,version,idempotencyKey)` 写 `reserved` 行；真正调用端口前 `beginAttempt` 将同 `receiptId` 写为 `inflight`；端口成功立即 `commit`（同事务写 receipt、删 reservation）；确定非重试失败/`unsupported` 删除 reservation；可重试失败在规则 retry 循环中用同 key/同 receiptId 重试；最终超时/外部中止或 receipt commit 失败保留为 inflight 并将 lease 置0，供恢复策略判定。

| 崩溃点 | 重启后行为 |
| --- | --- |
| reserve 后、beginAttempt 前 | 新 opener 清除从未尝试的 reserved；同 key 可安全首次执行一次 |
| beginAttempt 后、端口效果前或调用中 | 旧 owner inflight lease 失效；按端口 recovery policy：replay-safe 用同 idempotencyKey（同 receiptId）再调用并提交；no-retry 返回 `IDEMPOTENCY_OUTCOME_UNKNOWN`，不再次调用 |
| 端口效果已发生、receipt提交前 | 同上。天然幂等或宿主按 key 去重者重复调用只返回 noop/已满足；非幂等或未证明幂等者保守不重放，结果不确定，绝不盲目再发 |
| receipt已提交、响应/缓存前 | 重放命中 receipt `replayed`，不调用端口；随后补 requestCache/sequence；规则 throttle在同次重放补提交 |
| 正常完成后重启 | requestCache 按 requestId 重放；新事件受持久 receipt/throttle/sequence约束 |

`resolveUncertain({teamId,type,version,idempotencyKey,resolution:"failed"})` 可人工确认未发生副作用后释放 uncertain inflight；引擎不伪造 `committed` receipt，`committed` 需宿主提供幂等证据后走正常恢复/重放。进程存活期间同 key 并发获得单 owner/lease，其他调用 `IDEMPOTENCY_IN_FLIGHT`。

## 5. 逐端口恢复策略与宿主依赖

`DEFAULT_PORT_RECOVERY_POLICIES` 是保守默认；`createDurableConstraintState({recoveryPolicies})` 可按宿主实测证据覆盖。未知新端口默认 `no-retry`。

| 端口 | 默认策略 | 幂等依据/宿主依赖 |
| --- | --- | --- |
| `moss.prompt.inject@1` | replay-safe | 现有Dsh绑定以SHA256(idempotencyKey)派生稳定`requestId`并`sessionController.prompt(queue)`；依赖DSH对同requestId只入队/投递一次。重放同key同receiptId，不产生新requestId。真实DSH重复requestId行为由T9真机核验 |
| `moss.notify.send@1` | **no-retry** | 外部通知通常非幂等；现有绑定虽向`hostServices.notify`转发idempotencyKey，默认投递未接，无法证明传输端去重。不确定崩溃不自动重发；T5b若实现并验证按key去重可覆写replay-safe |
| `moss.timer.sync@1` | replay-safe | 期望态active/none/keep，同状态返回noop已满足；T5b真实timerSync必须按期望态收敛，重复同key不重复启停/不翻倍 |
| `moss.context.archive@1` | replay-safe | 真实绑定检查持久`archivedSessionIds`，已归档直接noop；T5a真实探针已证归档持久/幂等 |
| `moss.context.pruneToolResults@1` | replay-safe（需T5b消费者保证） | 仅同scope+contextRevision的剪裁期望结果幂等；现有绑定未向hostServices传idempotencyKey，仅传revision/target。T5b消费者须按revision保证重复调用不二次剪裁；做不到则覆写no-retry |
| `moss.context.compact@1` | replay-safe（需T5b消费者保证） | 同上，同contextRevision压缩结果须可安全重复；未接真实消费者前不宣称已生效 |
| `moss.member.readyToRest@1` | replay-safe（需T5b消费者保证） | 将ready布尔赋到目标member/session/agent，同值重复应幂等；现有绑定未传key，T5b真实clear handler须做同值收敛，不能把重复当多次清理动作 |
| `moss.attach.suggestPaths@1` | **no-retry** | advisory建议可能重复展示且现有绑定未传key；不确定崩溃不自动重发，T5b若宿主按路径/key去重再覆写 |
| `moss.tool.restrict@1` | replay-safe（需T5b消费者保证） | 同turn/revision的denyTools按集合合并、到期revision取最大；重复同params应为同集合；T5b真实绑定须保持集合语义 |

正常已提交 receipt 的跨重启 replay 对九端口一致：不会再次调用端口。上表只影响“in-flight outcome unknown”的自动恢复；no-retry 表示 at-most-once + fail-closed uncertainty，不表示效果已达成。

## 6. T5b接线交接（不在本分支修改）

`ConstraintHostDispatcher` 当前在构造器固定创建四个 InMemory store 并逐一传给 engine。合并本 commit 后需由 T5b 在持有私有数据目录的层创建唯一 `durableState`（建议嵌入 Host 私有目录下独立 `data/constraint`），把四 store 换为同一 `durableState` 的 store（或直接向 engine 传 `durableState`），并在 dispatcher dispose 时 `close()`；再按真实宿主实现上述逐端口幂等保证。默认启用前若 durable 初始化/操作失败，保留 fail-closed error，不得 catch 后重建 InMemory。共享 `host-adapter.js`、`host-ports.js`、`projection-tracker.js`、宿主/默认文案/package/gate/manifest/README 均由 T5b 主线同步，本分支不触碰。
