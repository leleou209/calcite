## 变更摘要

- 关联 Issue：#（若无请写 N/A）
- 变更类型：`fix` / `feat` / `upstream` / `chore`
- 影响模块：

## 自检清单（合并前必勾）

- [ ] 已补充最小复现单元测试或 `tests/testbed/` E2E 回归用例
- [ ] 已在 `CHANGELOG.md` 的 `## [Unreleased]` 登记用户可读说明
- [ ] 如涉及新增/修改内置预制件（`BUILTIN_PREFABS`），已同步完成 AI 助手适配并通过 `ai-prefab-docs-and-wiring-guard`
- [ ] 如涉及新增外部依赖或升级 Tier 1 上游，已同步更新 `scripts/upstream-manifest.mjs` 与 `docs/UPSTREAM_TRACKING.md`（Pi 升级已核查模型基线 diff）
- [ ] 已通过本地门禁：`node scripts/run-gates.mjs --tier=pr`（或 `--tier=release`）
