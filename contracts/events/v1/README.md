# events/v1

TeamEvents S2 新增契约（contract 1.1.0；S0 `s0-1.2.0` 既有工具/审计/hooks 语义不变）。

- `registry.json`：design-v8 §5.6 已登记 **50** 个 TeamEvents 类型（`type,typeVersion,aggregateType,panelVisible,payloadSchema,payloadSchemaRef,payloadSchemaId,description,streamTemplate,legacyOnly,writable,auditProjection`）。没有 `board.node.*`、`discussion.published/patched/resolved/kept/removed/answered`、`attachment.completed/attachment.tags.changed` 等未登记类型。
- `payloads/*.schema.json`：50 个封闭 payloadDelta Schema（additionalProperties:false、required/长度/枚举）；preview ≤120 码点，正文/大文本/配置全文不进事件（仅 ref/blob/hash）。`task.comment.added` 含 commentId/authorRef/textPreview≤120/textLength/textSha256/editedAt/removedBy；`discussion.updated` 含 round/revision/totalCount/pendingCount/awaitingLeaderCount/status(+mode)。
- `task.legacy.event` 仅 §5.6 历史 registry 标记（legacyOnly=true,writable=false）；无导入器、不导入旧板 payload/事件、不新增旧迁移/导入类型；仅正常新 DB `schema.migrated` 保留。
- **A9 DomainFact 边界**：events/v1 TeamEvents 与 audit/v1 DomainFact 是不同 registry，不 1:1。每个 registry entry 的 `auditProjection.allowedPayloadFields/allowedEnvelopeFields` 是唯一白名单；只能裁剪白名单字段，禁止整包 `payloadDelta`/event、`textPreview/preview/reasonPreview/progressPreview/commentPreview/titleShort`、body/content/refs preview/args 进入 facts；未登记/未就绪 -> `not_evaluated`，不得 loose fallback 或发明新 audit eventType。现有 audit/v1 的 `attachment.completed`/`attachment.tags.changed` 不在 §5.6 TeamEvents；`attachment.indexed/version.added/status.changed` 暂无 audit/v1 typed schema，A9 不得假设 1:1。
- `fixtures/valid` 正例；`fixtures/invalid` 未知 type/超长/额外字段/缺 required/非法枚举等反例，由 `contracts/scripts/validate-s0.mjs` 校验（新增 events check；S0 18 项保持 + events 1 项 = 19/19 PASS）。
