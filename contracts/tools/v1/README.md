# tools/v1

**S0 真正冻结字段级逐工具接口（m129.23 / contract 1.1.0；旧 m129.17 通用信封占位已废止）。**

- 33 个固定 DSH 方法：旧 30 `dmt_*`（T01–T30）+ `dmt_tree`（T33）+ `dmt_events` + `dmt_content_read`。`team_member`、`tdb_recall` 及 DSH 原生工具为 host-retained，不在 33 内。
- 每个工具：`<tool>.params.schema.json` 与 `<tool>.result.schema.json`，字段级 properties/required/type/default/enum/min/max/alias/roles/permissions/limits；**additionalProperties:false**（命名空间 `x-*` extensions 显式 allowlist）；结果 `data` 为逐工具 typed `$defs/Data`（非空 object/any），公共 `Error/Page/Hint/Warning/TaskCard/TreeDigest/TreeNode/RecentEvent/EventPreview/AttachmentTag/Ref/AttachmentMeta` 在 `common.defs.schema.json`。
- `catalog.json` 每工具含 `fields.params` / `fields.result.data` 字段表（类型/required/default/enum/min/max/alias）、roles/permissions/audit/limits/hints/errors 与结构化 `rolePolicy`；`changed-defaults.json` 30 项含 `dmt_discussion_write`。
- 角色：leader 全量；member 11 旧 + 新三读；reviewer = member + `dmt_accept`/`dmt_reopen`（二者**仅 leader/reviewer**，不含 member）；`dmt_board_init` 允许 leader 或 unbound bootstrap；host/管理类特殊工具 leader only；服务端仍按当前 role/leaderEpoch/commander 权威校验。
- o3：旧写工具保留旧参数名/别名/核心回执字段/错误语义；读工具只按新渐进 shape 输出，无旧全量/旧大响应兼容。参数以 `id` 为主，`taskId` 为 alias（`x-alias=id`），服务端规范化。R06 上传时指定 tags 的 HTTP/AttachmentMeta/tag 校验契约见 `../http/v1/attachments.json`（不在 33 工具内）。
- 预算：功能优先、默认宽松，P0/P1 实测调优；显式 `truncated/hasMore/nextCursor/omittedCount`，不静默截断、不砍功能。默认轻量事实；必要参数/正文/诊断可由 per-tool/字段白名单或显式本地 debug/audit 采集，仅本地、retention/redaction 可配、不外传。
