# 从 @550w/dsh-moss-team 0.3.1-rc-alpha.2 回滚

> 适用于隔离 profile/工作区；正式环境回滚须用户另行批准。回滚目标是恢复升级前的可用插件与配置，同时保留新版本数据。回滚不降级数据库，不自动导入或删除任务。

## 1. 回滚前记录

- 记录当前 DSH 版本、0.3.1-rc-alpha.2 tarball 的 SHA-256/大小、隔离 profile 与工作区路径、自有进程 PID/端口。
- 不打印、不复制 token、完整 capability URL 或真实用户正文；不触碰其它实例。

## 2. 隔离回滚步骤

1. 停止自有隔离 web/插件进程树，确认包内 Host 随父进程退出、自有端口关闭、锁释放。仅结束自有进程，不杀未知或其它实例进程。
2. 用 DSH `plugin --profile <隔离profile> remove @550w/dsh-moss-team` 移除 0.3.1-rc-alpha.2，或恢复升级前的 profile manifest、锁文件、bundle 列表、patch 与 overlay 备份；确保同包名不会新旧双载。
3. 恢复旧 profile 对应依赖与配置。若从 0.4.0-rc.1 回退到 0.3.x，还需恢复同批的 DSH 运行时与相关基础包；不要把 0.4 写入的会话或存储假定为 0.3 可直接读取。需要旧数据时用升级前的一致性备份恢复。
4. 保留新版本私有目录、SQLite、任务与归档文件及 host/runtime/win-x64/<app>-<fw>/ 合并缓存；旧插件不读取新库属预期。回滚到 alpha.1 时重新安装其自包含主包即可，npm 会自动移除 alpha.2 的框架子包依赖（若仍存在可单独移除）。旧 JSONL/meta/归档/设置/附件在升级前后的哈希与大小应保持一致。
5. 启动回退后的隔离实例，验证登录/旧预设/旧任务可读、无新 Host 同时监听、无重复进程。凭据使用旧实例自身来源，不复制新 Host 凭据。
6. 再次试装时重新 `plugin add <0.3.1-rc-alpha.2 tgz>`；0.4.0-rc.1 不应对被测 MOSS 使用逐版本豁免来替代兼容声明。

## 3. 边界

- 0.3.1-rc-alpha.2 的 authority 收紧只影响默认约束 authority 规范化，不回滚数据库结构；workspace 业务 SQLite 沿用既有 schema。
- 统一 client 不提供准备休息入口；若回退到含该 UI 的旧版，只影响自有隔离 profile，不修改其它实例。
- 未签名 win-x64 Host 的 SmartScreen/AV/EDR 行为需发布方评估。
- 回退往返的真机完成度以候选验证说明为准；未完成的项目标为未验证，不用设计或单测替代真机结论。
