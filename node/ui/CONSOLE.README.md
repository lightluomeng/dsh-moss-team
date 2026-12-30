# S2-C3 设置、协同与运维控制台

`createWorkspaceConsole` / `renderConsole` / `mountConsole` 复用 C2 的 `errors/view/dom/styles`，在 `node/ui/` 独立提供设置、协同、运维、审计四个分区；不修改旧插件、`node/adapter/*`、`client-bundle.js`、`package.json`、contracts、Host 或用户数据。

## 模块

| 文件 | 职责 |
| --- | --- |
| `ops-client.js` | 按 41a0225/m129.76 冻结 owner 路由实现的同源浏览器 client、`OpsError`（保留 `executed:true|false|undefined` 与安全 `code/retryable/retryAfterMs/requestId`）、全部运维 DTO 归一、安全 ID 校验（含 Windows 保留名）。 |
| `ops-controller.js` | 运维资源加载/部分失败保留旧数据、备份/导出/清理/恢复预览与应用对话框、两步确认、幂等/对账、`audit_sink_failed executed` 处理、备份校验。 |
| `console-dto.js` | 设置/模型策略/指挥官/协同/运行摘要/成员角色会话/审计诊断与分页归一；`CONSOLE_CONTRACT.proposedOwnerRoutes`。 |
| `console-controller.js` | 设置/协同/审计控制器与 ops 组合：配置 CAS/409/字段错误/复制/重启提示、模型策略校验、commander/coop/runtime 仅服务端回读后变更、成员/角色/权限 CAS 与权威重读、审计只读诊断/分页；缺失 gateway 明确 unavailable。 |
| `console-view.js` | 四分区虚拟视图、旧布局卡片/表单/表格/抽屉/对话框标记、确认/错误/executed/对账/stale 明示。 |
| `dom.js` 的 `mountConsole` | 零依赖 DOM 挂载、受控配置输入焦点定位与清理、样式注入。 |
| `harness/console-demo.js` + `console-smoke.mjs` | 真实 Chrome 控制台夹具：ops 走默认 `createBrowserOpsClient` + fake fetch；settings/collaboration/audit 用注入 gateway；生成 7 张截图与读数。 |

## 使用

```js
import { createWorkspaceConsole } from './ui/index.js';

const consoleApp = createWorkspaceConsole({
  teamId: 'team-1',
  settings, collaboration, audit,
  fetchImpl: globalThis.fetch
});
const mounted = consoleApp.mount(container);
```

`settings`、`collaboration`、`audit` 为注入 gateway；不传时对应分区显示「代理尚未接入」，不显示伪造成功或默认值。`opsClient` 可显式注入，否则用 `createBrowserOpsClient`。浏览器只发同源相对请求，不携带 Owner/Adapter token、不自判角色权限、不计算 rev；owner 认证、CSRF 与 token 注入只在 Node owner-only 代理层。

## 已冻结 ops 路由（41a0225 / m129.76）

Node 浏览器路由均带 `?teamId=`，Host 目标为 `/v1/teams/{teamId}/ops/...`：

| 方法/路径 | 请求体 | 成功响应要点 |
| --- | --- | --- |
| `GET /moss-team/client/ops/health` | 无 | `status/code/retryable/coreReady/degraded/reason/backupBarrierActive/legacyBoardDetected/schemaVersion/incarnation/recovery` |
| `GET /ops/inventory` | 无 | `schemaVersion/incarnation/lastShutdown/journalMode/grainRows/walSizeBytes/dbSizeBytes/tables/grainStateCounts/migrationVersions/legacyBoardDetected` |
| `GET /ops/recovery` | 无 | 恢复状态；无记录时 `recovery_not_available` → UI 显示尚未恢复 |
| `GET /ops/backups` / `GET /ops/exports` | 无 | `{items,count}` 摘要/任务列表 |
| `POST /ops/backups` | `{backupId,reason?,materials?:[{refId,relativePath,copyIntoBackup,required}]}` | `{ok:true,backup,executed:true}`；`backupId` 即幂等/冲突标识 |
| `POST /ops/backups/{backupId}/verify` | `{}` | `{ok,coreValid,degraded,state,errors,warnings,missingMaterialRefs,manifest?,executed:false}` |
| `POST /ops/restores/preview` | `{backupId}` | `{ok,canApply,coreValid,degraded,state,proposedIncarnation,currentIncarnation,errors,warnings,executed:false}` |
| `POST /ops/restores/apply` | `{backupId,confirm:true,confirmTeamId}` | `{ok,applied,alreadyApplied?,incarnation,previousIncarnation,degraded,state,tokensInvalidated,snapshotRequired,warnings,executed}`；已应用时 `executed:false` |
| `POST /ops/exports` | `{commandId,exportId?,format:"jsonl",maxRows?,maxBytes?,maxAttempts?}` | `{ok:true,job,executed:true}`；同 commandId 同请求重放同 job，异请求 `export_idempotency_conflict` |
| `POST /ops/cleanup` | `{mode:"backups",keepCount,olderThanMs?,protectedBackupIds?}` 或 `{mode:"exports",retentionMs?,protectedExportIds?}` 或 `{mode:"staging",staleAfterMs?}` | `{ok:true,mode,removed,kept,protected,failed,removedIds,executed:true}` |

错误为 `{error:{code,message,retryable,executed?,httpStatus?,retryAfterMs?,targetId?,idempotencyKey?,requestId?}}`。`audit_sink_failed` 的 `executed:true|false` 决定是否已产生副作用；UI 保留错误、展示 executed 标记并在 `executed !== false` 时自动 GET 核对健康/恢复/列表，不自动重放恢复或清理。恢复/清理/创建备份/创建导出均须显式对话框第二步确认；导出创建失败且参数未变时复用同一 `commandId`，修改参数生成新 `commandId`。

## 设置/协同/审计建议 owner 契约（m129.78 Host + m129.77 Node 扩展，待冻结）

所有路由由 Node owner-only 代理校验 loopback Host/Origin/Sec-Fetch-Site、JSON Content-Type、owner principal 后注入内部 OwnerToken 与 `X-Moss-Owner-Session-Id` 转发到 Host owner-only `/v1/teams/{teamId}/...`；浏览器不接触 token，不本地判权。写操作均带 `commandId` 幂等与 leaderEpoch/rosterRevision/configRevision 等 CAS；冲突返回 409 安全码，审计/错误不含 raw 配置正文、成员消息、工具参数或令牌。

| 方法/路径（Node） | 请求 | 响应/错误/幂等/CAS |
| --- | --- | --- |
| `GET /moss-team/client/settings/config` | 无 | `{revision,source,readOnly,restartRequiredFields:[],fields:[{key,label,type:"text|textarea|boolean|number|select|json",value,options?,help?,required?,readOnly?,restartRequired?}]}`；不含 secret |
| `POST /settings/config` | `{expectedRevision,commandId,patch:{key:value}}` | `{ok:true,revision,changedFields,restartRequired,executed:true}`；同 commandId 同请求返回原回执；异请求 `command_id_conflict`；409 `revision_conflict`（可带 `fields`）；400 `invalid_field` + `fields:{key:message}` |
| `GET /settings/model-policy` | 无 | `{revision,readOnly,defaultModel,availableModels:[{id,label}],roles:[{role,label,defaultModel,allowedModels}]}` |
| `POST /settings/model-policy` | `{expectedRevision,commandId,policy:{defaultModel,roles:[{role,defaultModel,allowedModels}]}}` | `{ok:true,revision,executed:true}`；409 `revision_conflict`；模型/角色仅服务端目录权威 |
| `GET /settings/leader-mode` | 无 | `{mode(normal|commander|hero),valid,modes,ownerSessionId,leaderEpoch,revision,toolPolicyRevision,commander:{enabled,defaultWhitelist,whitelist,effectiveWhitelist,whitelistRevision},hero:{toolBlacklist,fallbackToDefault,rejectedEntries}}`；Node BFF 路由为 `/moss-team/client/settings/leader-mode`。 |
| `POST /settings/leader-mode` | `{mode,expectedLeaderEpoch,commandId,heroToolBlacklist?}` | `{ok:true,state,executed:true}`；仅绑定 leader；非乐观更新，失败保留旧态，重试复用 commandId；英雄态不显示白名单。 |
| `GET /settings/commander` | 无 | `{enabled,ownerSessionId?,leaderEpoch,whitelistRevision,whitelist,defaultWhitelist,updatedAtMs,readOnly}` |
| `POST /settings/commander` | `{enabled,whitelist?,expectedLeaderEpoch,commandId}` | `{ok:true,state,executed:true}`；409 `stale_leader_epoch`/`leader_epoch_required`；403 `forbidden`；仅响应回读后切 ON/OFF |
| `GET /settings/coop` / `POST /settings/coop` | GET 无；POST `{enabled,ttlMs?,expectedLeaderEpoch,commandId}` | GET `{enabled,status:"on|off|expired",ownerSessionId?,leaderEpoch,expiresAtMs?,ttlMs,updatedAtMs}`；POST `{ok:true,state,executed:true}`；TTL/到期/leaderEpoch 失效由服务端判定 |
| `GET /settings/runtime` / `POST /settings/runtime` | POST `{key:"patrol"|"behavior",enabled,expectedLeaderEpoch,commandId}` | GET `{leaderEpoch,patrol:{enabled,want,own,ownPaused,boardOpen,nextDueAtMs?,reason,updatedAtMs},behavior:{enabled,mode,updatedAtMs},readouts:[{label,value}],readOnly}`；POST `{ok:true,state,executed:true}`；readouts 为脱敏只读诊断 |
| `GET /moss-team/client/collaboration` | 无 | `{rosterRevision,readOnly,leader:{sessionId,memberId?,leaderEpoch,authoritySeq,boundAtMs},currentSession:{sessionId?,memberId?,role?,bound},members:[{memberId,name,role,status,sessionId?,running?,lastSeenAtMs?}],roles:[{role,label,permissions,availablePermissions}]}` |
| `POST /collaboration/members/upsert` | `{memberId,name,role,sessionId?,expectedRosterRevision,expectedLeaderEpoch,commandId}` | `{ok:true,rosterRevision,executed:true}`；409 `roster_revision_conflict`/`member_name_conflict`/`session_already_bound`/`stale_leader_epoch`；400 `member_not_found` 等安全码；成功后 UI 重读 GET |
| `POST /collaboration/members/role` | `{memberId,role,expectedRosterRevision,expectedLeaderEpoch,commandId}` | 同上；仅服务端校验角色权限/leader 变更 |
| `POST /collaboration/roles/permissions` | `{role,permissions,expectedLeaderEpoch,commandId}` | `{ok:true,executed:true}`；成功后重读 GET；403/409 |
| `GET /moss-team/client/audit/diagnostics` | 无 | `{projectorVersion,throughFeedSeq,projectedEvents,projectedFacts,notEvaluatedCount,duplicates,feedGaps,lastErrorCode?,ruleStateEntries,cooldownRuleIds,revision}`；仅脱敏计数/规则 ID |
| `GET /audit/query?kind=&cursor=&limit=&ruleId=&eventType=&fromFeedSeq=&toFeedSeq=` | 仅查询参数 | `{allowed,items:[{itemKind,id,type?,eventType?,feedSeq?,occurredAtMs,ruleId?,verdict?,severity?,messageCode?,code?,field?,round?,revision?,discussionStatus?}],nextCursor,hasMore,limit,totalMatched}`；`kind∈domain|discussion|finding|not_evaluated`；limit 1..100（UI 50）；cursor 为服务端不透明游标，`invalid_cursor`→重新第一页；权限拒绝 `forbidden`；不返回 raw payload/正文 |

以上 Node 路径是 C3 UI 与 m129.77 对接的建议冻结名；实现方可在保持 gateway 方法/DTO/CAS/错误语义不变的前提下调整路径，届时只替换注入 gateway 适配。

## 验证

```powershell
cd Repos/dsh-moss-team/node
node --test test/ui-*.test.mjs
node --test test/*.test.mjs
node ui/harness/browser-smoke.mjs --out-dir ../../../.temp/ui-browser-smoke
node ui/harness/console-smoke.mjs --out-dir ../../../.temp/console-smoke
```

## 边界

- m129.76 ops Node 代理已提交/验收独立进行；m129.78 Host 设置/协同/审计后端与 m129.77 Node 扩展未完成，本轮 settings/collab/audit 用注入 gateway + fake。真实 rc.4 注入、真实 DSH owner 会话与 CSRF 头端到端归宿主集成/D1/S3。
- 配置编辑器按服务端返回的 field schema 渲染，不内置旧 workflow 文件导入/写回；模型策略仅展示服务端目录，不含 API key；模型选择与 DSH 原生模型选择的协同归 m129.78/C3 集成。
- 协同页管理成员/角色/权限与成员会话绑定；leader 会话重置/绑定的宿主操作不在本控制台伪装执行。审计页只读展示规则状态/冷却与分页，不修改规则。
- 运维页导出只展示受限 inventory 摘要任务；不提供文件下载/打开（附件预览由 m129.76 另接）、不显示绝对路径。多 Team 并发、长稳、真实 restore 强杀恢复由 D1/S3。
