# 附件 refs / 导出 / 旧 materials 兼容规范（P5 m129.83.7）

## 1. 逻辑附件 ref 规范

- 唯一规范格式沿用既有外部逻辑契约：`blob:attachments/<teamId>/<attachmentId>/v<version>-<sha256>.bin`。物理 `relativePath` 只存在 metadata/导出清单，逻辑 ref 不等于磁盘路径。
- `AttachmentRefCodec` 是唯一解析/格式化入口：teamId 直接复用 `TeamPathPolicy.ValidateTeamId`（单一真源：1-64 字符、ASCII 字母数字开头、允许内部 `.` `_` `-`、拒保留名/全点/路径分隔符），支持 `team.one` 等平台合法含点团队；attachmentId 走 `AttachmentKeys.ValidateAttachmentId`；version 为正整数无前导零；sha256 为 64 位小写 hex；整串必须等于规范 formatter 输出，拒绝 `..`、反斜杠、额外段、大写/畸形 sha、ADS/控制字符等。
- `TaskState.Refs` 中仅规范逻辑 ref 由 `AttachmentRefResolver` 作为 typed attachment 解析：调用真实 `IAttachmentGrain.GetAsync(actor)`，按内容身份门控要求 `Status=ready`、`TaskId/AttachmentId` 归属当前任务与附件、`meta.Sha256 == logical.Sha256`、`meta.BlobRef == logical.Canonical` 才在 `dmt_detail(refs)` 输出 `kind="attachment"` 与真实 bytes/sha256。顶层 `meta.Version` 是含 tag 更新的行版本（`UpdateTagsAsync` 会递增但 BlobRef/内容版本不变），**不**用于判定内容版本；返回的内容 `version` 取逻辑 ref/BlobRef 的内容版本。`BlobRef` 已同时承载当前活跃内容版本与 sha。
- `report.md`、`tasks/<id>/report.md`、`artifact:report.md`、URL 等普通/其它 ref 不解析为附件、不读文件，`dmt_detail` 保持 `kind="ref"` 与 null bytes/sha；`artifact:` 仍非 `dmt_content_read` 支持目标（按原样未支持，不新称支持）。非法/跨 team/旧版本/伪造新版本/未 ready/归属或 sha/BlobRef 不一致的附件形态 ref 标 `kind="unresolved_attachment"`，**bytes 与 sha256 均为 null**，不读正文。

## 2. 旧 `.moss-team/materials` 长期兼容

- `.moss-team/materials`（含 `.orleans-blobs/`、`.orleans-archive/`）继续属 TeamOps materials 体系；`LegacyMaterialsNormalizer` 只读枚举、计算 sha256/bytes，不创建/移动/删除任何文件，`WorkspaceMutated=false`。
- 仅当文件内容 sha256+大小与显式附件证明（manifest/逻辑附件 ref/显式引用给出的 `LegacyMaterialAttachmentProof`，含规范逻辑 ref、sha、size、可选目标 L1 路径）唯一匹配时，分类 `proven_attachment_candidate` 并给出迁移映射 `materials 相对路径 → 附件逻辑 ref/attachmentId/version → 可选目标 relativePath`；是否执行迁入由 P3 迁移流程决定，本规范化不搬。证明必须与 `Normalize` 的 teamId 同团队（含点团队同走单一真源），异团队证明被忽略；`TargetRelativePath` 非空时必须通过附件相对路径白名单（L1/`_root` 的 attachments 布局、非根/无 `..`/无保留目录等），不合规整项证明被拒、该文件标 `unresolved_external/invalid_target_relative_path` 且不输出原始越界目标。
- 其余全部 `unresolved_external`（含无证明、异团队、目标越界、证明歧义/大小不符、reparse 跳过、不可读），原位只读保留为 TeamOps materials；不静默搬走/删除。证明 sha 与文件不符不会降级为附件候选。

## 3. 导出清单与包

- `AttachmentExportManifest`（`schema=moss-attachment-export/v1`）逐附件记录：`logicalRef`、`attachmentId`、`taskId`、`version`、`sha256`、`bytes`、`mime`、`name`、`l1Id`、`relativePath`、`packagePath`。`PlanFromStates` 只接受 ready typed attachment 元数据（新 `Versions` 或旧单版本），路径必须符合 L1/`_root` 的 `attachments/` 布局；普通工作区 `report.md`/非 ready 项不会进入计划或被读取。`Versions` 非空按独立内容版本记录；旧单版本 `Versions` 为空且 `BlobRef` 存在时，从规范 `BlobRef` 解析内容版本与 sha（要求 sha 与 state 一致、团队/附件一致），`entry.version` 为内容版本（如 tag 更新后顶层 Version 3 仍产 v1 计划），不拿被 `UpdateTagsAsync` 递增的顶层 Version 拼 logical。
- `AttachmentExportPackager.ExportAsync(includeContent)`：默认可仅输出 manifest（无附件正文）；`includeContent=true` 时只复制清单列出的 typed attachment，写入包内 `attachments/<relativePath>`，流式复制同时复算 sha256/bytes，与 manifest 不一致/缺失即失败（`attachment_integrity_failed`/`attachment_source_missing`）。导出包默认只含 `attachments-manifest.json` 与列出的附件文件，不打包 runtime logs、credentials、backup、quarantine（也不读取这些目录）；manifest 固定 `includesRuntimeLogs=false` 等标志。
- 路径安全：只接受非根、非反斜杠/冒号/控制字符的相对路径，拒绝 `.`/`..`/尾点空格/保留目录；逐段拒绝 reparse/symlink/junction，canonical root containment 按目录分隔边界；`taskId` 走 `AttachmentTaskIndexKeys.ValidateTaskId`，`attachmentId` 走 `AttachmentKeys.ValidateAttachmentId`，teamId 走 `TeamPathPolicy.ValidateTeamId`。`VerifyAsync` fail-closed：必须显式 `schema=moss-attachment-export/v1`（省略→`manifest_schema_invalid`）；完全重复附件条目→`duplicate_attachment_entry`；畸形 `attachments:null`→`attachments_missing`、`[null]`→`attachment_entry_null` 不抛异常；四个 include 日志/凭据/备份/quarantine 标志任一为 true→`unsafe_manifest_flag_*` 即失败；复算 manifest 逻辑 ref/team/路径、每个条目 `packagePath` 必须严格等于 `attachments/<relativePath>`、包内字节/sha；枚举实际包文件与目录（逐段拒 reparse）必须与清单期望集合完全一致，任何未列出文件→`unlisted_package_file`，命中 credentials/runtime/logs/backups/quarantine 等禁止类别另报 `forbidden_package_file`；任何意外空目录→`unlisted_package_directory`，命中禁止类别另报 `forbidden_package_directory`；缺失→`package_file_missing`。篡改/缺失均返回 `Ok=false` 与错误列表，不轻信 manifest flags。
- 旧备份：`LegacyBackupAttachmentInspector.InspectManifest` 只读检查备份 manifest。缺 `attachments`/`attachmentManifest` 的旧备份标 `status=degraded-attachments`、`reason=legacy-missing-attachment-manifest`、`handledByP4Restore=true`，不重写备份；实际恢复/degraded 状态机由 P4 处理。新备份/导出由 P4 调用本清单格式记录附件。

## 4. 与 P3/P4 边界

- P3：reconcile、迁移执行/回滚/dual-read、journal/quarantine 状态机；本切片只提供只读分类/映射、不执行迁入。
- P4：TeamOps 备份/恢复/GC/配额；本切片不修改 TeamOps，不重复实现恢复状态机；旧备份 compatibility 仅返回分类。
- 导出失败会清理本次新建的半成品输出目录后重抛；`PlanFromStates` 跳过损坏/非规范 AttachmentId/版本/team 元数据而不中断整次计划。本切片最小共享增量仅 `Host/ToolFacadeProgressive.cs` 的 refs section 改为调用 resolver；其余为独立新文件 `Platform/AttachmentRefsExport.cs` 与测试，不触旧插件/live/client-bundle、P3b/P4 分支。
