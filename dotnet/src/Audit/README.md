# DshMossTeam.Audit

S1c 审计垂直切片：typed facts、声明式规则核心、内置规则、最小持久账本/轮次投影/决策日志与本地诊断 spool。仅依赖 .NET BCL，目标框架 `net10.0`。

## 边界

- 纯核心：规则编译/求值、字段注册表、快照规范化、模板渲染不读时钟、不做文件/网络 IO、不使用反射/动态编译/eval。
- 规则集是不可变 `RuleSetSnapshot`，按 revision 缓存；`RuleRegistry.TryPublish` 非法配置拒绝且保留旧 Active，`RollbackAs`/`TryActivate` 支持回滚与旧 revision 重放。
- 默认事实轻量；`TelemetryPolicy` 仅在 per-tool/字段显式 opt-in 时采集必要本地诊断，强制脱敏、可关（KillSwitch）、可采样、带 retention；外部传输恒禁止。`AuditSpool` 仅接受 local-only 条目。
- `AuditLedger` 不自定义持久化时机/业务表：状态通过 `IAuditGrainStore.ReadAsync/WriteAsync(expectedRevision, nextState)` 注入；时间通过 `IAuditClock` 注入；spool 通过 `IAuditSpoolBackend` 注入。

## 使用

```csharp
var facts = FactsSnapshot.FromFacts("snap-1", new FactBase[] { authority, toolCall }, teamId);
var rules = RuleSetCompiler.Compile("rules-1", BuiltInRules.AllJson());
if (!rules.Ok) { /* rules.Diagnostics: Code/Pointer/RuleId/Expected/Actual/Available */ }

var result = RuleEvaluator.Evaluate(
    rules.Snapshot!,
    facts,
    new TimeProviderSnapshot { NowMs = nowMs },
    authority: null,
    state: RuleStateSnapshot.Empty,
    options: new EvaluationOptions { PolicyRevision = "pol-1" });

foreach (var finding in result.Findings) { /* AuditFinding typed; EvidenceRefs 仅 ID，最多64 */ }
```

- 规则 AST：`all/any/not/compare{field,op,value}/inSet{field,values}/exists{field}/count{field?,where?,op,value}/aggregate{fn,field?,groupBy?,op,value}/consecutive{field,equals?,count}/eventType`；根字段为 `ruleId/ruleVersion/title/scope{factTypes}/when/window{select?,ms?,seqSpan?}/groupBy/emit/fallback/shadow/enabled/limits`。未知键、`eval/io/reflection/constructor/prototype` 等节点、非法字段/类型/单位/枚举、超深度/节点/数组/分组/窗口限制均在编译期给出带 JSON Pointer 的诊断；不默认放行。
- S0 v1 契约路径严格限定 `scope.factTypes` 为 10 类（Session/Turn/ToolCall/DecisionRecord/AuditFinding/Board/TeamRoster/Patrol/Discussion/AuthorityContext，不含 DomainFact），规则字段按冻结 `rule.schema.json` 的 closed Field 正则校验（`eventType/type/sourceKind/toolName/toolCategory/role/outcome/phase/actor.{kind,id,role}/teamId/sessionId/turnId/commandId/decisionId/policyOutcome/authoritySeq/leaderEpoch/contextFlags.*/payload.*`）；`attempts/durationMs/status/errorCode` 等 design-v8 扩展字段不在 v1 白名单，Contract 编译与 `RuleRegistry.TryPublish` 热更新一律拒绝并给 `UNKNOWN_FIELD`/`UNKNOWN_FACT_TYPE` + Pointer；扩展字段只能留待 S2 新版本合同或独立 legacy 入口，不混入冻结 v1。`payload.*` 字段在 S0 语法层允许；若当前事实类型无该字段，求值返回 Unknown→`not_evaluated`。
- 缺字段/未知值三值逻辑：命中 `hit`；缺事实 `not_evaluated`（deny 型规则 `ReasonCode` 标记 fail-closed，调用方必须按拒绝处理，不可当 allow）；`fallback.onError=fail_closed` 同样升级为 fail-closed。快照有 gap/冲突/校验错误时默认 `SNAPSHOT_INCOMPLETE not_evaluated`；只有显式 `AllowIncompleteSnapshot` 才继续（仅用于诊断/回放对照）。
- 规则版本/配置 revision 变化会丢弃旧 cooldown 状态；shadow 规则只产出 `ShadowFindings`，不写在线 `NextState`；提升由发布 `shadow:false` 的新 revision 完成。
- `AuditTemplates.Render(templateId, revision, typedParams)` 只做固定模板占位符替换，未知模板/缺参数返回结构化失败与安全占位文本，不执行参数内容。

## 持久闭环

```csharp
var ledger = new AuditLedger(grainStore, clock); // grainStore 由 host 注入
var committed = await ledger.AppendFactsAsync(teamId, new FactBase[] { turn, toolCall, decision }, idempotencyKey);
var findings = await ledger.AppendFindingsAsync(teamId, result.Findings, findingsKey);
var trace = await ledger.GetTraceAsync(teamId, decisionId: "dec-1");
var recovery = await ledger.RecoverAsync(teamId); // 校验状态、重建 TurnProjection/DecisionJournal
await ledger.RepairAsync(teamId);                // 仅在投影/日志漂移时提交新 revision
```

- `AuditLedgerState` 包含 `Revision`、`Facts`、`Findings`、`Receipts`、`TurnProjection`、`Journal`（可由 JSON 序列化存 grain state）。
- 幂等键 + 请求 hash 持久 receipt：同 key 同内容返回 `AlreadyCommitted`（不重复写）；同 key 不同内容 `IDEMPOTENCY_KEY_REUSED`；同事实/决策 ID 不同内容不可变冲突；`toolCallId↔decisionId`、`decisionId↔recordId` 一旦建立不可改写。
- 写入失败：commit 前失败/提交后回包丢失均返回 `InDoubt`；调用方持同一幂等键重试即可经 receipt 收敛。revision 冲突自动重读重试最多 3 次。
- `TurnProjection`：终态锁（closed/aborted/failed 不可被非终态或不同终态改写，记录 `RejectedReopens`）；缺失 usage 保持 `null + NullReasons` 不估算 0；`attempts` 累加、错误仅统计 `error/timeout`；tool 先于 turn 落盘时进入 orphan，turn 到达后归并。
- `DecisionJournal`：`DecisionId ↔ ToolCallId ↔ CommandId/EventId` 双向关联，`GetTraceAsync` 汇总 finding IDs 与 evidence refs（仅 ID）。
- 权威快照（Auth-C3）：`EvaluationAuthority.IsAuthorizable` 仅当 `Initialized && Available && Status=="active"`、`TeamId/Incarnation` 为规范非空标识（无首尾空白、Trim 后大小写不敏感不等于 `uninitialized`）、`LeaderSessionId` 规范非空、`LeaderEpoch>0`、`AuthoritySeq>0`、`Role` 属于已知角色集 `{leader,member,reviewer,analyst,system}`（严格大小写；`unknown/attacker/LEADER/空/带空白` 拒绝）时为真。`AuthorityContextFact` 需带 `initialized/available/status/incarnation/leaderSessionId/role/leaderEpoch/authoritySeq` 投影字段；`DecisionRecord.contextFlags` 需带 `authorityInitialized/authorityAvailable/authorityStatus/incarnation/leaderSessionId` 等显式标记才可作为授权来源。缺字段、默认/baseline、seq0/epoch0、leader null、未初始化/未绑 leader、空白/大小写哨兵、注入快照 `Available=false` 即使 `HasSnapshot=true` 也一律 `not_evaluated` fail-closed；注入 `EvaluationAuthority` 一旦提供即优先且不回落事实快照。`scope.Roles` 仅在 `IsAuthorizable` 时使用角色；host 适配器只应在 `AuthoritySnapshotCache.TryGet(teamId)` 返回 `Available===true` 时填充 `EvaluationAuthority`；`IsWarm/TryGetWarmSnapshot/ready` 只能用于健康诊断，不能构造授权快照。
- **Wire 输出（C1）**：`AuditJson.Serialize(value)` / `AuditJson.Options` 是 **S0-1.2.0 wire-safe**：对 `FactBase`/具体 Fact/`AuditFinding`/`DomainFactDraft` 通过 `AuditWire` 按 `S0WireSchemaTable`（从冻结 contracts/audit/v1/schemas 生成）仅输出 closed schema 允许字段；内部扩展（`ruleSchemaVersion/verdict/shadow/sampleIds/createdAtMs/effect/reasonCode/window/measured`、`ToolCallFact.status/resultTruncated/teamReply/paramFacts/timing`、`DecisionRecord.hookName/ruleId/resolvedActions/factId`、`AuthorityContextFact.initialized/available/status/incarnation` 等）不泄漏到 wire；TurnFact 内部 open/closed 在 wire 归一为 S0 的 started/completed，DecisionRecord 的 outcome/policyOutcome 归一为 S0 枚举。`AuditJson.SerializeInternal(value)`/`AuditJson.InternalOptions` 仅用于 Audit grain state 持久化/内部幂等 hash（保留全部内部字段）；`AuditJson.Serialize(state)` 对 `AuditLedgerState` 自动走 internal，`AuditJson.Deserialize<T>` 两种格式均可读。新增 `S0WireAndConditionTests` 对每类 Fact/AuditFinding/DomainFactDraft 输出做 S0 closed schema 正例校验，并验证注入额外字段（如 `ruleSchemaVersion`/`hookName`/`feedSeq`）会被 closed schema 拒绝。
- `IAuditGrainStore` 的生产实现应由 S1a per-team grain provider/`TeamGrain` 包装（读取当前 grain state，使用其 ETag/事务/CAS 语义写入；不在 Audit 内自建表或独立落盘时机）。当前仓库的 Platform/Host 骨架由 developer-1 维护，本任务未修改；`dotnet/src/Audit` 只提供注入接口与内存测试实现 `InMemoryAuditGrainStore`。
- **DomainEvent payload（C3）**：`DomainEventSchemaTable` 从冻结的 12 个 `contracts/audit/v1/domain-events/*.schema.json` 生成封闭表；`DomainEventRegistry.ValidatePayload` 按 eventType 各自 required/properties(additionalProperties=false)/type/enum/const/min/max/minItems/maxItems/maxLength/uniqueItems/嵌套 tags 逐项校验（不再用全局字段并集）；`task.created` 多出 `attachment.*` 的 `tagIds` 等跨事件字段会被 `unknown-domain-payload-field` 拒绝；单位字段额外校验非负整数；测试逐事件对比冻结表与 contracts 并覆盖跨事件/错误类型/枚举/嵌套/数组/最小值负例。
- **Finding 校验（C4）**：`FieldRegistry.ValidateFinding` 完整校验 S0 必填 `findingId/type/schemaVersion/occurredAtMs(>0)/ruleId/ruleVersion/severity(S0枚举)/status(S0枚举)/subject(object)`，以及 evidenceRefs 非空列表/≤64/元素非空、recordedAtMs/teamId/sessionId 可选类型、内部 verdict 词表；`AuditLedger.AppendFindingsAsync` 与 `RecoverAsync` 共用同一校验，缺必填/错类型直接 `ValidationFailed` 不写 store。
- `IAuditSpoolBackend` 的持久实现由 host 提供（本地持久 spool，按 design-v8 观察类 spool 口径）；本库提供协议、幂等/保留/上限/ACK 逻辑与内存测试实现。

## 内置规则与迁移样例

- `guard-leader-ask-non-coop`：`ToolCallFact` 的 `ask_user_question` + 权威 `role=leader` + `contextFlags.coop=false` → `deny`（原因码取 `messageCode`，因为 b4f2530 `emit` 无独立 reasonCode 字段）；`fallback.onError=fail_closed`，缺权威/coop 未知时 `not_evaluated` 且带 fail-closed 标记。
- `guard-basic-permission`：未分类（`unknown`/`other`）工具仅允许 leader/system；Host `ToolPolicyCatalog.CategoryOf` 把已知原生工具映射到 `file`/`shell`/`subagent`/`web`/`ptc`/`host-builtin`，`dmt_*` 保持 `fixed`；另提供 `BuiltInRules.BasicPermissionRuleJson(ruleId, toolName, allowedRoles)` 生成按工具/角色配置的有限 AST 规则（不引入 Node 本地策略）。
- `tool-failure-window`：`window{select:atMs,ms:900000}` + `groupBy[sessionId,toolName]` + `count(where outcome in [error,deny]) >= 3`，输出 measured count/window/evidence。
- `turn-source-unknown`：`TurnFact.sourceKind=unknown` 的 audit 级冒烟规则。
- 契约样例 `contracts/audit/v1/rules/examples/*.json`（shadow/enabled=false）可编译但不启用；`rules/negative/*.json` 全部拒绝并带 Pointer。
- `contracts/audit/v1/rules/migration-map.json` 为 15 条旧约束映射的参考；S1 仅启用上述最小集合，S2 按映射扩展全部规则。

## 测试

```powershell
dotnet test dotnet/tests/DshMossTeam.Audit.Tests/DshMossTeam.Audit.Tests.csproj
```

测试覆盖：S0 事实 fixtures 反序列化/校验、字段类型/单位/枚举/nullability、DomainEventRegistry 12 类 payload、FactsSnapshot 去重/冲突/seq gap、规则编译正负例/热更新/缓存/回滚、三值求值/所有算子/窗口/分组/聚合/consecutive/cooldown/shadow/版本重置、重放与确定性、fuzz、千条事实基础性能、Ledger 幂等/receipt/InDoubt/冲突/恢复/投影终态锁/关联链、Telemetry 脱敏/采样/kill switch/spool、模板安全回退，以及规则核心无反射/外部 IO/墙钟扫描。

## S2-A9 增量（Audit 运行时）

- `DomainEventRegistry`：S0 12 类保留，新增 `discussion.updated`（共 13 类）及 m129.60 closed schema（六字段 `round/revision/totalCount/pendingCount/awaitingLeaderCount/status`；`round>=1`、其余非负、status `active|closed|archived`；拒绝 `mode/answers/items/options/body/preview` 等额外字段）。S0Wire 输出仍按 S0 closed schema 投影，不改变 S0 wire 兼容。
- `DomainFactProjector` / `DomainFactProjectionInput`：只接受 whitelist `projectionReady` 的 5 类：`task.created`、`task.field.changed`、`task.comment.added`、`task.removed`、`discussion.updated`。唯一输入为白名单 typed 字段（`DomainFactProjectionInput` 无 `Mode`/Payload 属性）；`Draft(input)` 只产 `DomainFactDraft`（无 feedSeq，不是 `FactBase`），`Project(input, recordedAtMs)` 必须 `FeedSeq>=1` 才 `Draft→ToFact`，并同时产出 `DiscussionFact` summary（`available=true`、`hasActiveRound=(status=="active" && round>=1)`、`round/revision/total/pending/awaitingLeader/status/observedAtMs`，`counts=null`，`totalCount→total`、`pendingCount→pending`、`awaitingLeaderCount→awaitingLeader`）。未 ready 类型（如 team.*/task.moved/attachment.*）返回 `NotEvaluated(not_projected_v1)`，非法缺字段返回 `NotEvaluated(invalid_projection_input)`，不造 loose DomainFact/Draft、不写 raw payload。
- 内置规则新增 `audit-discussion-awaiting-leader`（leader + available + hasActiveRound + total>0 + pending==0 + awaitingLeader>0 → remind）与 `discussion-state`（available + hasActiveRound + total>0 → remind）；新增模板 `audit.discussion.awaiting.leader`、`audit.discussion.state`。运行时 ruleId 使用 contract `^[a-z][a-z0-9-]{2,63}$` 合规的 `discussion-state`；`BuiltInRules.DiscussionStateLegacyMigrationId="discussion.state"` 保留到迁移表 legacy id 的映射（contracts/rule schema 未改）。规则 JSON 中 typed DiscussionFact 字段以 `DiscussionFact.discussion.<field>` / `DiscussionFact.role` 限定，编译器仅对 `DiscussionFact` 增量接受 `discussion.available/hasActiveRound/round/revision/total/pending/awaitingLeader/status`；S0 其余字段白名单保持不变。缺 authority/role 的 awaiting 规则安全 `not_evaluated`；authority 非 leader / pending>0 不命中；shadow 规则只产 `ShadowFindings`。
- `AuditLedgerState.S2` 持久投影状态：`ThroughFeedSeq`、计数、**全量已应用身份索引 `AppliedIdentities`（compact `{FeedSeq,EventId,Fingerprint=SHA-256(canonical input)}`，默认上限 50000 条，覆盖所有已应用 seq 不只 recent 窗口）**、bounded `RecentAppliedEvents`（2048，仅恢复/诊断用）、bounded `NotEvaluated`（512，仅 code/reason/seq/eventType 无 raw）、`RuleStateEntries`。`AuditLedger.ApplyS2DomainEventsAsync`：按 FeedSeq 连续应用，逐事件 `Draft→Fact`（discussion 同时写 DiscussionFact）；ready 事件写 typed facts，未 ready/非法事件只记 `not_evaluated` 诊断且游标继续推进；同幂等键同请求 `AlreadyCommitted` 不重写；同键异请求 `IDEMPOTENCY_KEY_REUSED`；新键重放旧事件必须对全量身份索引逐 seq 证明：同 EventId 且同 Fingerprint → duplicates 不增 facts/不推进；异 EventId → `FEED_SEQ_CONFLICT`，同 EventId 异 Fingerprint → `IDEMPOTENCY_CONFLICT`，均零写且不产生 fact/诊断/游标；身份索引缺失或与 ThroughFeedSeq 不连续 → `FEED_IDENTITY_UNVERIFIABLE`/`FEED_IDENTITY_CORRUPT` fail-safe 零写；索引容量达到上限 → `FEED_IDENTITY_CAPACITY` 零写（不静默淘汰/不降级为 duplicate）；重启后旧 seq 仍可证明；`FEED_GAP`/`FEED_SEQ_INVALID`/`PROJECTION_BACKPRESSURE`（batch>256 或 ledger 事实容量上限）零写；无 loose/raw 字段。
- `AuditLedger.EvaluateS2RulesAsync`：从持久 facts 构建快照、加载持久 `RuleStateEntries`，用 `RuleEvaluator.Evaluate` 求值并把 findings + NextState 原子写回同一 ledger state；cooldown 跨新 ledger 实例/重启持续抑制，幂等键重放不重复写；shadow 不进入 online findings。
- `AuditLedger.QueryS2Async`（只读）：仅 `AuditQueryPrincipal.IsAllowed`（非空 ActorId + role `owner|admin`）可查，其余 `Allowed=false/ErrorCode=forbidden` 无数据；`Kind=domain|discussion|finding|not_evaluated`（默认全部）， `EventType/RuleId/FromFeedSeq/ToFeedSeq` 过滤，Limit 1..100，opaque `s2:<offset>` cursor 稳定分页；只返回 typed 轻字段/诊断码，不返回 payload 原文、titleShort/textPreview/preview/body/raw 内容；非法 limit/cursor/kind 返回 `invalid_query`/`invalid_cursor`。`GetS2DiagnosticsAsync` 返回游标/计数/最近 64 条 not_evaluated/rule state 摘要；诊断码为通用原因，不含正文。
- 边界：A9 本增量仅 Audit 库与 Audit 测试；HTTP 路由/鉴权接线（受控 owner/admin 查询对外映射）、Host 后置审计 503 executed 标记、B1 direct ToolCall 无 Decision、`not_implemented` 映射、Observation pending 容量与 foreign-block/首失败 gate 属 Host/Hooks/Platform 接缝，未在本库内私改；A5 的 `AuditDomainFactInput` 由 Host 侧映射为 `DomainFactProjectionInput`（字段同名，discussion 六字段无 mode）。
