# S2-C2 UI 核心与旧布局兼容层

`node/ui/` 是独立于旧插件的前端模块，不修改 `Copilots/dsh-plugins/dsh-moss-team/ui/lib/client.js`、`node/adapter/*`、`node/client-bundle.js` 或 `node/package.json`。它提供任务面板核心体验、C1 owner BFF 消费、B2 渐进读 DTO 映射、旧布局标记/主题兼容与可注入的 owner tool/attachment 接口；Host/Node 组合与正式入口由后续集成任务单点合入。

## 模块

| 文件 | 职责 |
| --- | --- |
| `errors.js` | 统一 `UiError`、取消/超时/网络/服务错误归一、错误码到安全中文文案；`HarnessError` 归为 `harness_error` 且可重试，不渲染内部消息或路径。 |
| `dto.js` | C1 snapshot/long-poll 响应校验与映射、B2 detail/comments/attachments/content/discussion 归一、旧 summary/list 视图 DTO；附件计数缺失直接拒绝而不是补 0；截断/omitted/nextCursor/hasMore 保留；历史 reviews 只读。 |
| `actions.js` | 冻结工具名与参数构建、破坏性操作确认门、讨论写参数约束、界面允许工具集合与附件标签规范化（NFC、空白折叠、去重、8 项/32 码点）；延迟操作映射 `dmt_change(field:"delayedUntil")`，ISO 校验与空值清除。 |
| `transport.js` | 同源浏览器 fetch：C1 `/moss-team/client/events/snapshot`、`/moss-team/client/events/long-poll`；owner tool 代理默认 `POST /moss-team/client/tools/{toolName}`；工具响应同时解包真实 `ToolResults.Ok` 的 `{ok:true,data}`、兼容 `{ok:true,result}` 与直接对象，错误保留安全 code/retryable；不读取或写入任何浏览器 token，不本地判权、不计算 rev。 |
| `controller.js` | 快照/长轮询状态机、重连/退避/取消、详情与分页、评论 UTF-8 全文读取、讨论读取与回答/处置、任务写命令确认/幂等/回执、列表与事件分页、附件上传抽象。 |
| `selectors.js` | 活动/已完成/全部、活动多态、焦点分组、祖先保留、树/平铺、折叠、事件类型过滤、附件真实计数与已加载页区分。 |
| `view.js` | 返回纯虚拟节点：旧面板结构、指标、筛选/活动菜单、行/树/进度/状态/附件计数、事件流、详情抽屉、评论、附件、讨论、对话框、状态提示。 |
| `dom.js` | 零依赖 DOM 挂载与增量更新，受控输入保持焦点/值，样式自动注入一次，可选 ResizeObserver 适配容器宽度。 |
| `styles.js` | DSH 主题 token 兼容 CSS、紧凑行布局、右侧抽屉宽/窄档、对话框、讨论栏、粗指针与 reduced-motion 规则。 |
| `harness/browser-demo.js` | 仅浏览器冒烟夹具：真实 Chrome 内挂载同一 UI，以 fake fetch/tools 提供真实形状的 C1/B2 响应。 |
| `harness/browser-smoke.mjs` | 可复跑真实 Chrome smoke：注入临时页面并驱动筛选、树折叠、抽屉、附件分页、UTF-8 评论、输入焦点、评论提交、删除二次确认、上传标签、讨论、窄屏，输出 PNG 截图与 JSON 读数。 |

## 使用

```js
import { createTaskPanel } from './ui/index.js';

const panel = createTaskPanel({
  teamId: 'team-1',
  fetchImpl: globalThis.fetch,
  attachments: null
});
const mounted = panel.mount(container);
```

`attachments` 需要 owner 附件代理适配器，形状为 `{ upload({ taskId, file, tags }) }`；未提供时上传区明确显示「上传代理尚未接入（m129.76）」，不伪装成功。`tools` 默认使用 `transport.tools`；如后续 m129.77 冻结的路由/请求体与本实现默认值不同，可在创建 controller 时注入 `tools: { call(toolName, args, { signal, commandId }) }`，无需改 UI 核心。

`mount` 返回 `{ unmount }`，默认自动 `start()` 长轮询；外部持有 controller 时可调用 `stop()`、`refresh()`、`dispose()`。根容器需要自身给定高度（面板填满容器）。

## C1 长轮询与快照状态机

- 首屏只取 `/moss-team/client/events/snapshot?teamId=...`，保存服务端 `incarnation/rev/cursor` 与整份 `snapshot`；不读取浏览器缓存、localStorage、旧 LKG 或旧 `/tasks-*` 路由。
- 仅将服务端 `cursor` 回传 long-poll；空超时窗口保持原 cursor 与显示数据；事件的 `rev/toRev/fromRev` 不被前端重算。
- 非空 delta 先记录轻量 EventPreview 用于事件流，再取新快照作为任务板/计数权威；不在预览上猜字段，也不按事件累加 `attachmentsCount`。新快照 rev 领先写操作时记录同步完成。
- `fullSnapshotRequired:true`（含慢消费者 `truncated/hasMore`）丢弃该窗口的部分 events，按 `snapshotCursor` 重新取快照；事件缺口不静默补齐。
- `incarnation` 变化触发新代快照并清空旧代事件流；团队/事件实现按 `teamId` 隔离，前端不缓存其他团队数据。
- 长轮询 429 读取 `retryAfterMs` 并保留 cursor 重试；可重试网络/503 走指数退避，窗口内保留上次确认数据并显示重连/stale 提示；非重试 401/403 停止自动重试并给手动刷新。
- `AbortController` 贯穿首屏、long-poll、详情、分页、内容读取与写命令；`stop()`/刷新/关闭详情会取消在途请求且不把取消显示为错误；同步 `dispose` 清理订阅与控制器。
- 刷新失败时若内存中已有成功快照，仅保留该快照并明确标 `stale/retrying`，不更新计数或伪称 fresh；新建 controller 没有跨实例 LKG。

## 核心任务体验与旧布局映射

- 面板顺序：标题/连接状态/讨论入口/刷新 → 指标卡 → 主筛选/活动多选/视图/事件/新建 → 列表 → 详情抽屉（覆盖层）→ 对话框/讨论栏。DOM 继续使用 `data-moss-panel`、`data-moss-metrics`、`data-moss-list-toolbar`、`data-moss-task-row`、`data-moss-task-progress`、`data-moss-drawer*`、`data-moss-detail-section` 等旧标记，CSS 使用旧 DSH token `--dsw-alias-*` 与紧凑行/侧栏抽屉语义。
- 主筛选保留活动/已完成/全部；活动多选支持待办/进行中/受阻，祖先节点保留并自动展开，切到已完成或全部不丢视图状态；平铺/树形各自独立，树形折叠不影响平铺。
- 行显示标题、类型、流程/阶段、brief/descPreview 截断标记、状态、受阻与等待对象、直接子项进度、权重、执行者、可信附件计数；加载卡片受 C1 首屏 200 限制时明确显示截断与 omittedCount，并可通过 `dmt_list` 游标分页追加，错误游标不静默重复/跳过。
- 焦点指标使用 snapshot focus/treeDigest；在做/待办在快照完整时按工作节点口径计算，截断快照不伪造工作/容器派生值。
- 详情抽屉宽档 75% 最大 900px、窄容器全屏；段顺序 `core,detail,comments,attachments,refs,children,reviews`，底部操作区固定。核心属性来自 B2 `dmt_detail`，附件计数使用 C1 真实计数或同次 detail 数据，未知显示未知。长文本默认折叠、可展开，不隐藏数据。
- 评论：首屏/后续页沿用 B2 `nextCursor/hasMore/truncated` 并去重追加；`ref` 评论通过 `dmt_content_read` 按服务端 UTF-8 边界分片读取，追加到完整文本；中途失败保留已读部分可重试；超长内容分片继续；二进制只显示安全元数据；输入框受控且 patch 保持焦点与草稿。
- 附件：首屏 20 条，保留 `nextCursor/hasMore/truncated`；有更多时明确显示「仍有更多，当前页不是全部」，加载完才显示「全部 N 条」；标签来自 B2 安全 `tags`；`read_model_stale` 保留已有列表与真实计数并显示错误/重试，不归零；上传抽象校验标签后调用 owner 网关。
- 讨论：展示 snapshot 摘要、轮次/讨论点/选项/回答/处置，支持读取、单选项回答、resolve/keep/remove 调用与 CAS baseRevision；读取失败保留旧数据并标错。
- 操作区：开始、进度、提交、验收、阻塞/解除、委派、编辑、延迟、调整顺序、打回、删除、归档。延迟对话框真实发起 `dmt_change` 并带 `taskId/field:"delayedUntil"/value/delayedUntil` 与 `commandId`，空值清为 `null`。删除/归档首次提交只进入确认态，再次提交才调用工具；不提供旧 `/tasks-review`/verified 或旧 `/tasks-reopen` 按钮，历史 reviews 只读。写失败不改任务板、不乐观更新，保留同一 `commandId` 供重试；成功后回执进入「等待事件同步」，不假称板面已更新。
- 错误/空/加载/降级：首屏加载与失败重试、空板/筛选空态、stale/重连/重建/截断/等待同步/回执、HarnessError 重试、详情与各分页区的独立错误均可见。

## 验证

```powershell
cd Repos/dsh-moss-team/node
node --test test/ui-*.test.mjs
node --test test/*.test.mjs
node ui/harness/browser-smoke.mjs --out-dir ../../../.temp/ui-browser-smoke
```

`browser-smoke.mjs` 使用本机 Chrome（可用 `CHROME_PATH` 指定）与真实 DOM/CSS/事件循环，输出 `ui-browser-smoke.json` 及宽/窄屏截图；它不启动用户 live DSH，也不访问真实业务数据。

旧插件只读基线可在工作区根运行旧 UI 脚本，例如 `node Copilots/dsh-plugins/dsh-moss-team/ui/test/test-m68-panel-ui.mjs`、`test-m73-inline-tree.mjs`、`test-drawer-detail.mjs`、`test-drawer-attachments.mjs`、`test-drawer-ia-order.mjs`、`test-drawer-comment-persist.mjs`、`test-m114-discussion-ui.mjs`；本轮未改旧插件源码。

## 边界与条件

- owner task 读/写代理（detail/comments/attachments/discussion/commands/list/events）尚无 Host/Node 路由，m129.77 待建；本层按注入工具网关测试，默认假设 `POST /moss-team/client/tools/{toolName}` + `{arguments, commandId}`，路由/包络以 m129.77 冻结为准。
- 附件上传/预览与 ops 路由由 m129.76 提供；当前只有接口与 fake/缺失提示，未宣称生产附件或运维全链路。
- 未修改 `client-bundle.js`/`package.json`，因此本面板尚未自动注入真实 DSH Web profile；真实 rc.4 owner-only 会话、真实 Host `MapDshMossTeamBff`/OwnerToken 代理端到端由宿主集成与 m129.77/D1 验证。真实 Chrome smoke 使用真实 UI 模块与真实 DOM，数据为注入 fake。
- C1 snapshot 只含活动文件的可见卡片（不含 archived/removed 列表），本增量未新增归档/软删独立视图；归档意图写操作已支持确认与回执，归档历史列表/DTO 读取待 owner gateway/后续页落地。
- 详情正文/评论按纯文本安全渲染并保留换行，不含旧版富 Markdown/附件内联预览器；旧图标字形用文字符号与主题 token 保持信息层级。它们不改变布局/交互主链，但属于旧逐屏视觉细节残余。
- 评论/附件/事件共享 B2 `cursor` 能力按分区分次读取；首屏只取第一页，未一次性拉全历史。讨论本增量提供回答与处置 UI，完整发布/编辑多选/other 输入表单和旧请求编排未移植。
- 多 Team 浏览器并发、重启恢复、真实网络抖动与长时间稳定性归 D1/S3；Node 单测覆盖取消/429/慢消费/incarnation/退避/刷新失败，真实 Chrome smoke 覆盖 DOM 交互与焦点。详情分页/内容读取与打开任务并发时以 `detailToken/taskId` 复核，忽略旧任务迟到响应。
