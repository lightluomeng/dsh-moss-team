# contracts/

S0 冻结的跨语言、版本化契约与夹具。基线为 `tasks/m129.15/design-v8.md`（m129.16 复核通过）；本目录只含契约/矩阵/Schema/夹具/校验脚本，**不含业务服务实现、不启动服务、不改旧插件**。

## 索引

| 路径 | 内容 |
|---|---|
| `coverage/matrix.json` / `.schema.json` | 156 条 oldEntry（T33/R40/H25/U28/D30，保留历史 ID/证据/行为/落点/状态/阶段/决策引用）+ M01–M10 新验收（共 166）；迁移 D28 标 `superseded`（由 M01–M10 替代），D29 启动/恢复仍为交付范围 |
| `tools/v1/catalog.json` / `.schema.json` | 33 个固定 DSH 方法：旧 30 `dmt_*` + `dmt_tree`、`dmt_events`、`dmt_content_read`；角色、渐进式默认、预算、hints、截断、审计、错误、o3 兼容 |
| `tools/v1/changed-defaults.json` | 旧 30 个方法的 changedDefaults（含 `dmt_discussion_write`）；读工具直接新渐进默认、无旧全量兼容；写/宿主核心语义保持 |
| `tools/v1/*.params.schema.json` / `*.result.schema.json` | **33×2=66 个字段级逐工具 params/result Schema（S0 真正冻结，contract 1.1.0）**：required/type/default/enum/alias/limits、严格 additionalProperties:false、typed `$defs/Data`；公共 DTO/Error/Page 在 `common.defs.schema.json`；不再有通用占位 |
| `tools/v1/README.md` | 33 方法、o3 兼容、预算口径 |
| `audit/v1/schemas/*.schema.json` | 12 个闭合 typed fact Schema（additionalProperties:false + namespaced extensions + optional local diagnostics）：SessionFact、TurnFact、ToolCallFact、DecisionRecord、AuditFinding、BoardFact、TeamRosterFact、PatrolFact、DiscussionFact、AuthorityContextFact、DomainFactDraft、DomainFact |
| `audit/v1/field-registry.json` | 公共字段与各 Fact 字段/类型/单位/枚举；默认轻量，允许可选本地诊断字段 `rawArgsDiagnostics` 等（仅本地、retention/redaction 可配、不外传），不写“永不记录/不可配”硬禁令 |
| `audit/v1/rules/` | `rule.schema.json` **闭合递归 AST**（additionalProperties:false/有限操作符/深度≤16/节点≤128/字段路径限制；拒绝 eval/io/反射/动态路径）；2 正例 + 5 负例；`migration-map.json` 覆盖全部旧 workflow constraints/turnRules/patrol/compaction/archive/commander/guard（15 条） |
| `hooks/v1/contract.json` / `.schema.json` / `envelope.schema.json` | HTTP hooks v1 完整 envelope/actions/effects/extensions/error 闭合 Schema；5 值 outcome；非策略 error 不伪装 deny/allow；正例按 schema 校验、负例必须拒绝；fail-safe/limits/幂等/health 引用 |
| `http/v1/attachments.json` / `.schema.json` / `README.md` | R06 字段级 HTTP 契约：routes 经 `$ref Route`（POST/PATCH/GET suggestions/GET/retired），请求/响应 $ref `AttachmentWriteRequest`/`AttachmentTagsPatchRequest`/`AttachmentMeta`/`ErrorResponse`；tags≤8、label≤32码点、operation 枚举、NFC/trim/去重、未知标签/失败不半写/权限/审计/事件；正例通过/负例拒绝；旧标签库只读不导入；旧路由 retired |
| `events/v1/registry.json` + `payloads/*.schema.json` + `fixtures/` | **S2 新增 TeamEvents registry（events/v1，contract 1.0.0，非 S0 冻结变更）**：design-v8 §5.6 已登记 **50** 类型（team 6/member 6/task 基础6/状态9/评论3/结构归档6/legacy历史1/协同配置附件日程10/系统回合3）；每 type 封闭 payloadDelta Schema（additionalProperties:false/required/长度/枚举/no body）；`task.comment.added` 含 commentId/authorRef/textPreview≤120/textLength/textSha256/editedAt/removedBy；`discussion.updated` counts/status/mode；无未登记 `board.node.*`、`discussion.published/...`、`attachment.completed/tags.changed`；`task.legacy.event` legacyOnly/writable=false 无导入；`auditProjection` 白名单（A9 只可裁剪，不得整包/预览/正文进 facts）；正/负例 fixtures；**S0 18 checks 保持 +1 events check =19/19** |
| `audit/v1/domain-events/` | **13 个 typed DomainFact eventTypes（S0 12 + S2 `discussion.updated`）**：新增 `discussion.updated.schema.json`（round/revision/totalCount/pendingCount/awaitingLeaderCount/status active|closed|archived，closed，无 answers/items/options/body/preview/mode）；`domain-events/whitelist.json`（50 TeamEvents 投影白名单；ready5：task.created/task.field.changed/task.comment.added/task.removed/discussion.updated）；`projection-status.json`（ready5/existingAuditNotReady6/noAuditSchema39/audit-only attachment.completed/tags.changed）；DiscussionFact schema/field-registry S0 required 保持；S2 增可选 summary 字段 total/pending/awaitingLeader/status/available/hasActiveRound 并由 whitelist requiredOutputFields 强制投影；**S0 既有12类不删/不改语义，S2 仅 additive** |
| `audit/v1/domain-events/registry.json` + `*.schema.json` | 原 S0 12 个 per-eventType DomainFact payload Schema（task.created/field.changed/comment.added/blocked/unblocked/submitted/accepted/reopened/removed/archived/attachment.completed/tags.changed） |
| `fixtures/golden/facts/` | 12 Fact 合成样例 + 可选本地诊断样例 |
| `fixtures/golden/rules/` | 规则合成预期 findings |
| `fixtures/golden/hooks/` | pre-execute continue/deny/fail-closed-error、health-not-ready 样例 |
| `fixtures/golden/tools/` | 读渐进 expected、写回执核心 expected、错误矩阵 |
| `fixtures/golden/migration-mixed/` | 纯合成旧板+新库混合夹具：封闭 allowlist 三文件、13 个受保护非 allowlist 文件（新 SQLite/WAL/SHM、state/config/roster/log/attachment/material/task artifact/backup/root user file）hash 清单；提示文本 N=1；**仅检测/提示/删除测试，不做导入器/保真/fixture 对拍** |
| `scripts/validate-s0.mjs` | 零依赖 Node 校验器（JSON Schema 子集校验 + 矩阵/工具/事实/规则/hooks/夹具/密钥扫描 + 临时副本安全删除模拟） |
| `S0-GATE.md` / generated `S0-GATE-REPORT.json` | S0 gate checklist；validator 生成的 `S0-GATE-REPORT.json` 为运行产物（`.gitignore` 忽略、**不纳入 manifest/不参与自引用**），每次运行按实际读数生成 |
| `FREEZE-MANIFEST.json` / `version.json` | 仅冻结**已提交契约资产**的 SHA-256/字节清单（不含 manifest 自身与生成报告）；`contracts/.gitattributes` 固定字节/禁止 EOL 转换；`contracts/.gitignore` 仅忽略生成报告并受控保留合成迁移夹具 |

## 版本与口径

- 版本：`contracts/version.json` 记录 `contractsVersion: s0-1.0.0`、design baseline、S0 gate 状态、每个子契约版本。
- **o3 工具兼容**：旧 30 个名称/输入/别名/核心业务语义/写回执核心字段/错误码文案保持；读工具默认直接切到新渐进响应（summary/list/detail/tree/events/content_read 等），不留旧全量/旧大响应运行时兼容；旧 prompts/commander/帮助随插件同步迁移。
- **预算/本地数据**：功能优先、默认宽松，P0/P1 实测调优；分页/preview/truncated/hasMore/nextCursor/omittedCount 显式，不静默截断、不砍功能。默认采轻量 typed facts；需要时 per-tool/字段白名单或显式本地 debug/audit 可采必要参数/正文/诊断，仅本地存储、retention/轮转/redaction 可选、不外传。
- **权限/健康**：Orleans 是核心依赖。受管团队全量调用路径须经 Orleans 权威（DSH pre-execute 或工具/dispatch 入口授权门）；不可达/超时/5xx/未知/权限无法确认/health 未过一律非策略 error 并中止工具，不返回 allow/deny、不用 LKG/旧缓存/旧快照；observation 仅本地 spool+告警不参与准入；非团队按可信 session→team 绑定 passthrough。`/health/live` 仅存活，`/health/ready` 未就绪 503；health 未过禁用 leader 输入（S1 必须验证 DSH 宿主受支持接口，缺则阻断上报）。
- **events/v1（S2 增量）**：TeamEvents registry 为业务领域事件唯一目录；TeamEvents 与 audit DomainFact 是不同 registry，不 1:1；A9 只按 `auditProjection.allowedPayloadFields/allowedEnvelopeFields` 白名单裁剪，禁止整包 payloadDelta/event、textPreview/preview/reasonPreview/commentPreview/titleShort、body/content/refs/args 进入 facts；无 typed audit schema 的事件 `not_evaluated`，不新增 audit eventType；既有 audit `attachment.completed`/`attachment.tags.changed` 不是 TeamEvents，TeamEvents `attachment.indexed/version.added/status.changed` 暂无 audit typed schema（歧义清单见 m129.58 报告），不得假设 1:1。
- **迁移**：仅旧格式只读检测→提示文本/可信宿主发送/面板确认→确认删除 allowlist 三文件；旧文件确认前原样保留、新板正常启动；不做导入器/迁移引擎/锁写/对拍/回滚/全量旧板 fixtures/P0 迁移基准；正常新 SQLite `schema_migrations` 升级保留，health 用 `schema_upgrade_in_progress`。
- **非交付/AI 边界**：不含旧插件源码/业务实现/依赖/密钥/真实用户数据；mock 数据全为合成；不包含真实数据库（`.sqlite` 仅为占位字节，供删除排除/hash 验证）。

## 生成方式与校验命令

在 `Repos/dsh-moss-team` 根目录执行：

```powershell
node contracts/scripts/validate-s0.mjs
```

校验器只读仓库文件；仅对临时目录副本模拟删除 allowlist，不触碰真实工作区/用户数据。矩阵由 `tasks/m129.6/feature-parity-matrix.md` 156 行解析并叠加已签决议映射（R06=redesigned；R16/R17/R12/R30/R40=confirmed-drop；T31/T32=host-retained；T33=covered；D28=superseded；M01–M10=signed），脚本生成后以本目录冻结 JSON 为准。Fact 12 Schema 与 field registry 由同一份字段定义生成并校验，Draft 明确禁止 `feedSeq`、frozen Fact 必填 `feedSeq`。

最近读回（validator 运行生成 `S0-GATE-REPORT.json`，不入 manifest）：**PASS，20/20 checks，0 failed**（S0 18 项保持 + events/v1 + audit S2 discussion 契约各 1 项）（干净 clone 验证另见 m129.26 报告）；`matrixOld=156`、`matrixM=10`、`matrixTotal=166`、`tools=33`（old30+new3）、`changedDefaults=30`、`factSchemas=12`、`ruleExamples=2`、`hookOutcomes=5`、`migrationAllowlist=3`、`migrationProtected=13`，并含逐工具字段数/引用解析/负例拒绝/角色/R06/规则 AST/DomainFact payload/manifest hash 断言。

## S0 gate checklist（详见 `S0-GATE.md`）

- [x] 156 oldEntry + M01–M10（166）机器矩阵，无重复/悬空/非法状态/阶段
- [x] 33 固定 DSH 方法目录 + 66 个字段级参数/结果 Schema（非占位，严格闭合/typed data）+ 30 changedDefaults（含 dmt_discussion_write）+ 字段表/catalog 一致性
- [x] 12 typed fact Schema + field registry + fixtures；Draft/Fact 两阶段；规则 AST/示例/映射
- [x] hooks v1 闭合 envelope Schema，4 正例通过/6 负例拒绝；非策略 error 不伪装 deny/allow
- [x] R06 上传 tags HTTP/AttachmentMeta/词表/校验/错误/审计契约；旧标签库只读不导入；roles 修正（dmt_accept/dmt_reopen 仅 leader/reviewer）
- [x] 规则闭合递归 AST + 负例拒绝；12 per-eventType DomainFact payload；旧 JS 约束 15 条映射；12 facts 闭合 + 可选本地诊断；matrix 语义断言
- [x] 合成迁移 mixed fixture（封闭 allowlist 三文件、13 个受保护文件 hash、N=1、提示文本、删除模拟；4 个被根 .gitignore 命中的合成夹具已 force-add，clean clone 存在且 hash 一致）
- [x] `.gitattributes` 固定字节（`* -text` + json/md/mjs/jsonl/txt LF + sqlite binary/-text）；manifest 仅覆盖已提交资产、报告移出清单；clean clone validator PASS
- [x] 密钥扫描 0 命中；JSON 全部可解析；校验报告 PASS
- [ ] **未完成（S1 / 实现阶段条件，不属 S0 缺失）**：S1 真实 DSH 宿主 `health` 禁用 leader 输入接口验证 + 可信提示发送接口验证；缺则上报阻断
- [ ] 未进入业务服务实现、未启动服务、未改旧插件；未触及真实旧板/当前会话
