# 升级到 @550w/dsh-moss-team 0.4.2

> `0.4.2` 是正式版，发布在 npm 的 `latest` dist-tag。本文说明从 `0.4.1` 升级到 `0.4.2` 的要点；`0.4.1` 及更早版本（含 `0.3.1-rc.*`）的文档保留为历史基线，不描述本版新增修复。

## 1. 发布事实

- 单一公开包 `@550w/dsh-moss-team@0.4.2`，平台框架子包 `@550w/dsh-moss-team-framework-win32-x64@1.0.0` 未变；沿用单包 Host、`./adapter/host-plugin.js` 与统一 `./client`。
- 内置 Host 为 self-contained、未签名 win-x64 产物，运行不依赖系统 .NET；Windows SmartScreen/AV/EDR 行为由分发方评估。
- 兼容声明沿用 `0.4.0`：`engines.dsh` 与 `@deepseek-ai/*` peers 为 `^0.3.0-rc.1 || ^0.4.0-rc.1`，不声明 `0.5`。

## 2. 本版变更

本版修复通过 DSH 远程访问（公网域名/同源反向代理）打开 MOSS Team 面板与团队模型设置时的 `403 invalid-host` 问题；`0.4.1` 的绑定恢复修复与 `0.4.0` 的能力、工具 schema 继续保留。

- **旧 UI BFF 的 Host/Origin 校验对齐 DSH 远程访问规范**：legacy BFF 的 CSRF 策略在原有 loopback 与 `legacyAllowedHosts` 之外，接受 DSH `connection.isTrustedRequest(req)` 判定为可信的请求。部署方在 profile 的 `connection.trustedHosts` 中配置的公网域名（DSH `/api` 同源围栏已放行的 authority）现在同样适用于 `/moss-team/*`、`/tasks-*`、`/workspace-team/*`、`/session-reset/*` 等同源 BFF 路由；Origin 必须与 Host 同 authority，`Sec-Fetch-Site: cross-site` 仍拒绝，POST 仍要求 JSON 与 Origin。
- **不再误伤正常请求**：此前只有 Host 为 `127.0.0.1`/`localhost` 或显式 `legacyAllowedHosts` 的请求能通过；经 `dsh-qihai.cloud-tree.net` 等反向代理访问时，所有旧 UI 接口返回 `403 invalid-host`，界面表现为「Leader 模式暂不可用：指挥官模式接口返回 HTTP 200」「模型策略接口返回无效 JSON」或面板打不开。现在只要 DSH 的 Host/Origin 围栏放行且同源，旧 UI 接口即按正常业务鉴权与绑定解析处理。
- **远程网关注意**：若入口 nginx 用 `error_page 403 = @gw_login` 之类的全局规则把任何 403 都改写成登录跳转，会掩盖插件返回的 JSON 403；本版部署验证使用独立认证门（`access_by_lua` 调 `/_gw_auth`）+ 仅对 DSH 401 做续签的配置，使上游 403 JSON 原样透出。

## 3. 升级步骤

1. 在目标 DSH profile 安装 `@550w/dsh-moss-team@0.4.2`（或本地 0.4.2 tarball），重启 DSH 实例使新适配器加载。
2. 通过远程地址访问时，确认 profile 的 `connection.trustedHosts` 包含该公网 authority（DSH 原生 `/api/*` 正常时的既有配置即可）；不需要在 MOSS 配置里重复写入域名。
3. 打开团队模型设置与 MOSS Team 面板，确认 Leader 模式读取/切换、模型策略读取、任务面板正常返回 JSON；回滚见 [从 0.4.2 回滚](rollback-0.4.2.md)。

## 4. 验证与发布边界

| 项 | 判据 | 证据范围 |
| --- | --- | --- |
| 身份与声明 | 版本 `0.4.2`、声明范围、资产/客户端/打包清单一致 | 包门禁、运行时资产同步、Node 回归测试 |
| 旧 UI BFF 远程访问 | 公网 Host 经 DSH `connection.isTrustedRequest` 放行；伪造 Origin、跨站仍 403；loopback 保持可用 | Node 回归测试 |
| 绑定恢复（0.4.1） | 未绑定普通工具放行、`dmt_*` 接手指引、legacy 接手、重置继承 | Node 回归测试 |
| Host/工具/UI | Host 构造、任务面板与旧 UI 契约沿用既有实现 | 构建、包门禁与隔离验证 |

自动化、隔离 stub 或宿主探针不等同于生产多用户、真实供应商模型质量或主实例升级验收；主实例升级须另行批准。
