# http/v1

R06 上传/添加附件时指定 tag 的 HTTP 契约见 `attachments.json` / `attachments.schema.json`。旧 `/tasks-attachment-tags` 路由不实现/410 retired，旧标签库仅可选只读盘点，不导入、不映射、不照搬。附件上传/init/complete/add 入参 tags[]，响应 AttachmentMeta.tags[]{tagId,label}；≤8 项、label≤32 Unicode 码点、NFC/trim/去重、未知标签策略、失败不半写、权限/审计见契约。
