# calcite（方解石）全局工程契约（Agent-Agnostic）

> 本文档适用于所有人类维护者与任意 AI 编程 Agent（Claude Code、Codex、Pi、Cursor、Gemini CLI 等），不绑定任何特定 Agent 平台。

## 1. 当前阶段与必读入口

方解石已进入 **稳定维持 + 每 3 天一轮小步更新与发布阶段**。动手前按场景先读：

- **3 天发版节奏与上游更新执行手册（维护期必读）**：[docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md](./docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md)
- **三层上游依赖清单与 Pi 模型目录适配台账**：[docs/UPSTREAM_TRACKING.md](./docs/UPSTREAM_TRACKING.md)（机器清单：[scripts/upstream-manifest.mjs](./scripts/upstream-manifest.mjs)）
- **开发规范与工程模范总纲（强制遵守）**：[docs/standards/README.md](./docs/standards/README.md)
  - 报错、诊断与可恢复性：[docs/standards/01-error-and-diagnostics-standard.md](./docs/standards/01-error-and-diagnostics-standard.md)
  - UI 视觉、布局与交互模范：[docs/standards/02-ui-visual-and-interaction-standard.md](./docs/standards/02-ui-visual-and-interaction-standard.md)
  - 节点/预制件/工具/RPC/双语扩展范式：[docs/standards/03-extension-and-feature-playbooks.md](./docs/standards/03-extension-and-feature-playbooks.md)
  - 架构健康、状态分层与安全红线：[docs/standards/04-architecture-and-state-standard.md](./docs/standards/04-architecture-and-state-standard.md)
  - 节点、输入与工具职责分工语义：[docs/standards/07-node-input-tool-semantics.md](./docs/standards/07-node-input-tool-semantics.md)
  - Agent 提示词编写标准：[docs/standards/agent提示词编写标准说明.md](./docs/standards/agent提示词编写标准说明.md)
- **架构蓝图与 QA 验收标准**：`docs/ARCHITECTURE_MASTER_PLAN.md`、`docs/WAVE_STANDARD.md`、`docs/FUNCTIONAL_UX_QA_STANDARD.md`

## 2. 稳定发布与协作铁律

1. **主干洁净与分支隔离**：严禁把未验证的半成品直接留在 `main`；并行改动必须在独立分支或 `git worktree` 内完成，验绿后再合入。
2. **Issue 必带回归测试与 Changelog**：每个缺陷修复必须补齐最小复现测试（`tests/unit/`、`tests/integration/`、`apps/workbench/web/src/tests/` 或 `tests/testbed/specs/`），并在 [CHANGELOG.md](./CHANGELOG.md) 的 `[Unreleased]` 登记用户可读条目。
3. **遵循 3 天发版节奏与周期交接**：通过 `docs/cycles/cycle-YYYYMMDD.md` 同步本期范围与进度（`pnpm cycle:triage` 生成），Day 3 冻结后必须通过 `node scripts/run-gates.mjs --tier=release` 与 `pnpm release:pack` 才允许执行 `node scripts/release-publish.mjs --execute`。
4. **上游分层跟进**：新增外部依赖必须登记到 [scripts/upstream-manifest.mjs](./scripts/upstream-manifest.mjs)（`heavy-active` / `feature-driven` / `stable-frozen`）；`pi-ai` / `pi-coding-agent` / `typebox` 统一通过 [pnpm-workspace.yaml](./pnpm-workspace.yaml) `catalog:` 管理，严禁在子包散写硬编码版本号；每 3–4 个周期（9–12 天）巡检 Tier 1 上游并校验 [docs/pi-model-catalog-baseline.json](./docs/pi-model-catalog-baseline.json)。

## 3. 工作边界、隐私与技术基座

1. **工作边界与隐私红线**：只修改 `calcite/` 目录内任务相关文件；严禁改动父目录其他仓库；严禁读取、打印或修改宿主真实 `~/.calcite/agent/*`（Windows 下 `C:\Users\<user>\.calcite\agent\*`）或 `~/.pi/*`。
2. **技术基座**：Node 22+ 原生 TypeScript（`type: "module"` + `allowImportingTsExtensions: true`，同包相对 import 必须带 `.ts` 后缀）；测试统一使用 Node 原生 `node:test` + `node:assert/strict`（严禁混用 Vitest 编写后端测试）。
3. **单 Agent 归 `pi`、工具双通道分离**：不重复造单 Agent 循环；所有内置工具、MCP 工具与预制件必须严格分离「人类注释（0 Token，仅 UI 展示）」与「AI 提示词（精简英文，注入模型）」。
4. **新增内置节点必须同步完成 AI 助手适配（强制门禁）**：凡新增或重大增强 `BUILTIN_PREFABS`，必须同步完成：
   - 预制件冻结英文 `canonical`、`aiPrompt`、精确 `ports`/`exposedControls` 与 0-Token 人类 `annotation`；
   - `packages/copilot/src/tools/asset-and-prefab.tools.ts`（`CORE_DEFAULT_KEYS`、`inspect_node`、`list_prefabs`）；
   - `packages/copilot/src/context.ts`（`GRAPH_OP_SPEC`）；
   - `packages/copilot/src/tools/*`、`apps/daemon/src/modules/assistant/*` 与 `packages/copilot/src/core/prompt-composer.ts`；
   - 通过 `tests/unit/ai-prefab-docs-and-wiring-guard.test.ts` 自动化校验。
5. **UI 与安全底线（自动化门禁守门）**：全站零原生 `<select>`、暗色模式 `glareWhite = 0`、零裸 hex、零静默空 `catch {}`（`[AG-13c]`）、节点装饰一律放 `.calcite-node-clip`、多分页中心页用 `.hub-page-head` + `.hub-head-bar` 零漂移、拖拽热区 ≥ `8–12px`、中文 IME 失焦保存；禁止向用户裸露 `node_failed` / `ENOENT` 等内部枚举，必须透出具体来源 + 可读原因 + 恢复出口；沙箱预览 `iframe` 严禁授予 `allow-same-origin` 或 `allow-top-navigation`。
6. **防巨石文件膨胀**：禁止继续往超 200KB 的大文件（`styles.css`、`FlowCanvas.tsx`、`PrefabFactory.tsx`、`Inspector.tsx`）硬塞超 120 行的新模块，新能力必须拆文件后组合引入。
7. **向后兼容与诚实原则**：损坏文件/非法参数 fail-loud 抛明确错误，不留未接线假配置，不删改既有测试掩盖缺陷。
8. **Windows PowerShell 5.1 规范**：链式命令使用 `;` 与 `$LASTEXITCODE`（禁止 `&&` / `||`）；打包桌面端统一使用 `pnpm release:pack` 避免目录低完整性标签继承。
