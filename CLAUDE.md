# calcite（方解石）工程入口指针

请直接遵循同目录 [AGENTS.md](./AGENTS.md) 的全局工程契约（不绑定特定 Agent）。

按任务类型优先阅读以下 3 份核心手册：
- **每 3 天发布周期、Issue 分诊、上游更新与打包推送**：[docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md](./docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md)
- **三层上游依赖名单与 Pi 模型目录/协议适配台账**：[docs/UPSTREAM_TRACKING.md](./docs/UPSTREAM_TRACKING.md)
- **开发规范与工程模范总纲**：[docs/standards/README.md](./docs/standards/README.md)

常用验证与发版命令：
- 快速自检：`node scripts/run-gates.mjs --tier=fast`
- PR 门禁：`node scripts/run-gates.mjs --tier=pr`
- 发版全检：`node scripts/run-gates.mjs --tier=release`
- 上游巡检：`pnpm upstream:check`（离线：`pnpm upstream:check:offline`）
- 周期分诊 / 打包 / 发布：`pnpm cycle:triage`、`pnpm release:pack`、`pnpm release:publish`
