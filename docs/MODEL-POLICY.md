# 团队模型策略后端契约

## 路由

所有路由使用 owner 认证。Host 路由：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/v1/teams/{teamId}/settings/model-policy` | 读取策略、目录快照、可选模型和 CAS token |
| POST | `/v1/teams/{teamId}/settings/model-policy` | 保存或清除策略，leader + `expectedRevision` + `commandId` |
| POST | `/v1/teams/{teamId}/settings/model-policy/catalog` | 同步真实 DSH 模型目录快照，leader |

owner-bff 暴露对应的 `/moss-team/client/settings/model-policy`、`/moss-team/client/settings/model-policy/catalog`，仅代理固定路由并附加 owner 凭据；浏览器不接触 owner token。

`node/adapter/model-policy.js` 提供 `normalizeDshModelCatalog`、`loadDshModelCatalog`、`createModelPolicyAdapter`。目录来源只接受 DSH 运行时 `modelDirectories.directoryFor(sessionId)` 或 `remote.models.catalog()` 的真实返回值，代码不内嵌模型清单。DSH 0.3.0-rc.4 的 `reasoning.efforts` 可能是字符串，也可能是 `{id,name,description}` 对象数组；adapter 统一取合法非空 `id`（非空、去控制字符、最长 256、按首次出现去重）映射为字符串列表，对象的 `name`/`description` 不进入持久化契约。`createModelPolicyAdapter` 可用 `leaderSessionId` 选项在 owner-bff 请求上带 `x-moss-leader-session-id`（owner-bff 的真实所有者准入后校验收件 leader）。

## 策略

GET 返回 `supported:true`、`ok:true`、`revision`（别名 `policyRevision`）、`catalogRevision`、`leaderEpoch`、`readOnly`/`canEdit`、`policy`、`catalogStatus`、`catalog`、`availableModels`、`roles`、`policyValidAgainstCatalog`、`unavailable`。

`policy` 为 `null` 或：

```json
{
  "schemaVersion": 1,
  "mode": "role",
  "roles": {
    "leader": { "provider": "deepseek", "model": "deepseek-chat", "reasoningEffort": "medium" },
    "member": { "provider": "deepseek", "model": "deepseek-reasoner", "reasoningEffort": "high" }
  },
  "members": {
    "member-session-1": { "provider": "deepseek", "model": "deepseek-reasoner", "reasoningEffort": "high" }
  }
}
```

`mode:"role"` 要求同时提供 leader 与 member 默认模型；`mode:"member"` 要求至少一个 `members` 覆盖。旧版 `{"mode":"role","leader":{...},"member":{...}}` 可直接提交并读回；响应同时带旧兼容的顶层 `leader`/`member` 与规范化的 `roles`/`members`。选择对象只允许 `provider`、`model`、可选的 `reasoningEffort`；未知字段、控制字符、超长值拒绝。

POST 成功响应包含完整 GET 视图以及 `ok:true`、`executed:true`、`changed`、`cleared:true`（清除时）、`commandId`。清除提交 `policy:null`，保留已同步目录并递增策略 revision。

## 目录与可用性

同步的目录规范化为 `{schemaVersion:1,source,capturedAtMs,default,groups:[{id,name,models:[{id,name,description,reasoning:{defaultEffort,efforts}}]}]}`。`efforts` 在规范化契约中是字符串数组；Node adapter 与 Host 原始目录解析都接受字符串或带 `id` 的对象，Host 持久化与返回统一为 id 字符串。`defaultEffort` 必须是字符串；当 `efforts` 非空时 `defaultEffort` 必须在 `efforts` 中，否则 `invalid_catalog`。缺少 `id`、空 `id`、超长或含控制字符的对象 effort 明确拒绝。摘要按稳定排序计算，同内容重复同步不改 `catalogRevision`。

没有目录时 GET 返回 `catalogStatus:"unavailable"`、`catalogEmpty:false`、`availableModels:[]` 和 `reason:"catalog_not_synced"`，不返回假模型。此时保存非空策略以 409 `catalog_not_synced` 拒绝；清除策略允许。目录已同步但没有任何 provider/model（例如全新 DSH 尚未配置凭据，runtime 返回 `ready/groups:[]`）时，`loadDshModelCatalog` 返回 `status:"ready"`、`empty:true`、`modelCount:0`；Host GET/同步响应返回 `catalogStatus:"ready"`、`catalogEmpty:true`、`catalog.empty:true`、`availableModels:[]`、`reason:"catalog_empty"`。UI 必须把这种状态展示为“目录已加载但没有可用模型”，不得显示可选模型或允许应用非空策略。目录存在且非空时，所有保存的模型必须在目录中；若目录声明 `efforts`/`defaultEffort`，`reasoningEffort` 必须在允许集合内。目录更新后若已有策略引用消失的模型，GET 保留策略并返回 `policyValidAgainstCatalog:false`、`reason:"policy_contains_unavailable_models"` 与 `unavailable` 路径，不自动替换。

## 并发与持久化

- 策略 revision 从 0 开始；每次成功保存或清除递增。POST 必须带整数 `expectedRevision >= 0`，不匹配返回 409 `revision_conflict`。
- `commandId` 经 owner 命令账本幂等重放；同 id 不同请求返回 409 `command_id_conflict`。
- 写路由要求当前 leader owner session；可选 `expectedLeaderEpoch` 与实际 leader epoch 不符返回 409 `stale_leader_epoch`；非 leader 返回 403 `forbidden_leader`，未认证返回 401。
- 每次写策略调用要求 `policy_revision` 与团队状态更新一致；状态存于 per-team SQLite grain `team/{teamId}/model-policy` 的 `modelPolicy` 状态，Host 重启后策略、目录、revision 保留。`TeamState.ModelPolicyRevision` 随策略 revision 同步。
- 错误返回 `{ok:false,error:{code,message,retryable}}`；不返回内部异常、owner token 或未处理输入。

## UI 接线边界

模型配置 UI 的目录入口使用 `loadDshModelCatalog`/`syncCatalogFromRuntime`；策略保存后由 Node 运行时消费者应用，并在 owner-bff 的 POST 响应附带 `runtimeApply` 真实逐项回执。UI 的现有文案/展示尚未消费该回执（另行接线）；后端不伪称跨会话原子切换，不可切换成员与逐项失败由回执 `targets` 列出。

## 运行时消费者

`node/adapter/model-policy-runtime.js` 的 `createModelPolicyRuntime` 在 DSH host plugin 内运行，并由 owner-bff 的模型策略 POST 成功响应触发；不依赖 UI 是否读取回执。

- **策略保存后即时应用**：owner-bff 在 Host POST `/settings/model-policy` 返回 2xx 后，调用 `onPolicySaved({teamId, leaderSessionId, response})`，在响应 JSON 附加 `runtimeApply` 回执。按模式解析：`roles.leader` 调真实 `sessionController.selectModel({sessionId, provider, model, reasoningEffort?})`；`roles.member` 枚举真实 `subagents.listDescendants(leaderSessionId)` 中 `kind:"child", mode:"continuable"` 的成员并调 `subagents.selectModelByUser({childSessionId, ...selection}, signal)`；`members` 逐成员覆盖优先于 `roles.member`。`mode:"member"` 没有 `roles` 时只应用覆盖，不改 leader 或无关成员。非 continuable 的显式覆盖、把 leader 当成员目标都会在回执中显式失败；缺失成员的运行时拒绝原样映射为失败目标。
- **新建成员默认**：包装 `subagents.startActivation`；在调用真实创建前，根据 `spec.parent` 的根会话与绑定/团队状态读取最新 Host 策略，取 `roles.member`（无则按 DSH 原生继承），把 `provider/model/reasoningEffort` 并入 `agentOptions`（策略优先于已有模型字段；未指定 effort 时删除旧 effort 以使用模型默认），provider 不支持 `agentOptions` 或默认模型不可用时显式报错，不静默回退。新建成员没有已有 sessionId，不能预测逐成员覆盖，按角色成员默认或原生继承。
- **清除策略**：`policy:null` 回执 `cleared:true`、`applied:0`，不改当前会话/成员模型（与旧插件清除持久策略一致）；之后新建成员不再注入，回退 DSH 原生继承，直到新策略重新应用。
- **启动/绑定重应用**：host plugin 监听 `agent/created`，对绑定为 leader 的根会话异步读取 Host 策略（owner token + leader session header），重应用策略到该根会话及可达 continuable 成员；不阻塞 Agent 创建。绑定来源为 `bindingsFile`/`resolveBinding` 或策略保存时捕获的 leader 会话。
- **幂等、CAS 与失败**：同 revision、同策略摘要、同 leader 的成功应用再次触发返回 `replayed:true` 且不再调用 runtime；同 revision 部分失败时仅重试失败目标（已成功目标 cached），新 revision 重新应用全部目标。未知模型/非法 effort 在调用 runtime 前失败；运行时拒绝、超时、回执缺失或回执与请求不一致记为目标失败，回执 `ok:false`，不伪称成功。Host 的 4xx 保存拒绝不会触发消费者。
- **回执边界**：`runtimeApply` 为 `{ok, teamId, leaderSessionId, trigger, revision, policyDigest, policyMode, cleared, replayed, applied, cached, failed, targets[], error?}`；目标是顺序执行的逐项结果。策略先持久化，部分运行时失败不回滚 Host 策略；不宣称跨会话原子。消费者不调用模型、不发送消息，只验证运行时选择。
