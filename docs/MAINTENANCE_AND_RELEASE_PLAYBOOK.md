# 方解石（Calcite）稳定演进、3 天发版节奏与上游更新执行手册

> **本文档面向任何开发者与任何 AI 编程 Agent（不绑定特定 Agent / IDE / 插件生态）。**  
> 无论你是人类维护者，还是 Claude Code、Codex、Pi、Cursor、Gemini CLI 或其它任意 Agent，只要按本手册中的标准仓库命令与约定文件操作，就可以无损接力完成每一轮 **3 天周期的收集 → 修复 → 上游跟进 → 全检 → 打包 → 推送** 闭环。

---

## 一、项目所处阶段与核心原则

方解石（`v1.2.x` 起）已从「0→1 架构大建期」进入 **「稳定维持 + 高频小步增量 + 定期发版推送」阶段**：

1. **固定 3 天一个发布周期（72h Cadence）**：小步快跑、每轮有界、不攒大债、不烂尾。
2. **主干（`main`）永远可构建、可发布**：任何未通过门禁的改动不得直接推上 `main`；并发任务必须使用独立分支或 `git worktree` 隔离，禁止多人/多 Agent 同时在 `main` 上交错修改导致全仓 `typecheck` 损坏。
3. **所有状态落仓内纯文本，零 Agent 私有依赖**：本周期排期写在 `docs/cycles/cycle-YYYYMMDD.md`，变更记录写在 `CHANGELOG.md` 的 `[Unreleased]`，上游模型基线写在 `docs/pi-model-catalog-baseline.json`。任何新接手的 Agent 读这 3 个文件即可 100% 接续上下文。
4. **每个 Issue 修复必须附带回归防线**：修 Bug 时同步补充最小复现单元测试或 `tests/testbed/` E2E 用例，杜绝同问题反复回归。

---

## 二、每 3 天发布周期标准执行节奏

```text
Day 1（收集与分诊）           Day 2（隔离修复与回归）         Day 3（冻结、全检、打包与推送）
─────────────────────        ────────────────────────        ──────────────────────────────
1. 拉取近 72h Issue/反馈      1. 从 main 切出周期/修复分支     1. 代码冻结（不再合新需求）
2. 分级排序 P0/P1/P2          2. 逐条修复 + 补最小回归测试     2. 跑全量发布门禁 (--tier=release)
3. 锁定本期范围（控量）        3. 涉及内置节点必做 AI 适配      3. 安全打包 + 自动安装向导冒烟
4. 按周期轮询 Tier 1 上游     4. 同步写入 CHANGELOG.md         4. 切版本号、打 Tag、推 Release
5. 生成 docs/cycles/ 看板     5. 分支自检通过后合入发布分支     5. 关闭已解决 Issue 并回复下载链接
```

### Day 1 · 收集、分诊与范围锁定

1. 运行标准分诊脚本，生成本期周期看板：
   ```bash
   pnpm cycle:triage
   # 无网络或未登录 gh CLI 时，可先离线生成空白看板模板：
   node scripts/triage-cycle.mjs --offline
   ```
   输出文件：`docs/cycles/cycle-YYYYMMDD.md`（若当天已存在，支持 `--force` 覆盖或手工编辑）。
2. **优先级分诊标准**：
   - **P0（必须本期修）**：崩溃、数据/文件丢失、安装包无法运行、安全越界、主流程完全不可用；
   - **P1（优先纳入本期）**：高频功能缺陷、编辑器/画布/预览/AI 助手核心体验阻塞；
   - **P2（按容量择优纳入）**：视觉微调、次要功能增强、文档补全；
   - **范围冻结红线**：Day 1 结束后锁定本期看板；周期中新增的非 P0 意见统一归入下一轮 3 天周期，绝不在 Day 3 临发版前塞新功能。
3. **周期上游巡检触发点**（见第三节）：每 **3–4 个周期（约 9–12 天）** 在 Day 1 顺带跑一次 `pnpm upstream:check --tier=1`，将评估可行的 Tier 1 上游更新纳入本期看板。

### Day 2 · 隔离修复、回归测试与 Changelog 同步

1. **分支隔离**：基于最新绿灯 `main` 创建 `release/vX.Y.Z`（或按 Issue 拆 `fix/issue-<id>` 分支再合入 `release/vX.Y.Z`）。
2. **修复闭环检查项**：
   - 复现问题 → 修复实现 → 补充最小回归测试（后端放 `tests/unit/` 或 `tests/integration/`，前端放 `apps/workbench/web/src/tests/`，交互放 `tests/testbed/specs/`）；
   - 如涉及新增或重大修改内置预制件（`BUILTIN_PREFABS`），必须同步完成 AI 助手适配并通过 `tests/unit/ai-prefab-docs-and-wiring-guard.test.ts`；
   - 如涉及 RPC 方法增删，运行 `node scripts/generate-rpc-surface.mjs` 同步契约文档；
   - 每完成一条，立即在 `CHANGELOG.md` 的 `## [Unreleased]` 下记一行用户可读说明（附 `(#issue号)`），并在 `docs/cycles/cycle-YYYYMMDD.md` 勾选完成状态。
3. **开发中快速自检**：
   ```bash
   node scripts/run-gates.mjs --tier=fast
   ```

### Day 3 · 代码冻结、全量检查、打包验收与推送

1. **版本号升级与 Changelog 归档**：
   - 更新 `apps/desktop/package.json` 的 `"version"`（例：`1.2.2` → `1.2.3`）；
   - 将 `CHANGELOG.md` 的 `## [Unreleased]` 内容归档到 `## [1.2.3] - YYYY-MM-DD`，并保留一个新的空 `## [Unreleased]` 节。
2. **执行发版级全量门禁（硬性要求，全绿才允许打包）**：
   ```bash
   node scripts/run-gates.mjs --tier=release
   ```
   包含：RPC 契约校验、Pi WASM 打包资产门禁、上游分层与模型基线离线审计、三端 `typecheck`、桌面与工作台构建、全量后端 unit/integration、全量工作台单测与组件测、性能基准、Mock 全场景、全量 Playwright UI Sweep（含 `global-suite`、`tests/testbed/specs/stress/s03` 与真实 Electron 桌面端 E2E）以及全系统后端压力测试套 `pnpm test:stress`（`tests/stress/s01, s02, s04`）。
3. **一键安全打包 + 成品冒烟验证**：
   ```bash
   pnpm release:pack
   ```
   脚本自动完成：中转 `%TEMP%` 打包（杜绝 Windows `Low Mandatory Level` 继承导致 NSIS 报错）、离线复用本地 `electronDist`、回写 `apps/desktop/release/` 后强制设置 `Medium Mandatory Level` 完整性标签、生成 `SHA256SUMS.txt` 与 `latest.yml`、**自动拉起 NSIS 安装向导校验弹出 `方解石 安装` 窗口并清理进程**、写入 `apps/desktop/release/release-verification.json`。
4. **提交、打标与推送发布**：
   ```bash
   # 1) 提交版本与文档变更，合并到 main
   # 2) 先演练检查（默认 dry-run，绝不误推）：
   pnpm release:publish
   # 3) 确认全部校验通过后执行真实推送（打 tag + git push + gh release create 上传安装包与校验文件）：
   node scripts/release-publish.mjs --execute
   ```
5. **周期收尾**：在 `docs/cycles/cycle-YYYYMMDD.md` 标记「已发布 `vX.Y.Z`」，并在本周期关闭的 GitHub Issue 下回复已修复版本号与 Release 下载页链接。

---

## 三、上游更新的配置方式与执行节奏

方解石对所有外部依赖实施**三层分级治理**（避免全追新引发无谓回归，也避免重依赖长期失联）。完整名单、影响面与历史记录以机器可读清单 [scripts/upstream-manifest.mjs](../scripts/upstream-manifest.mjs) 和台账 [docs/UPSTREAM_TRACKING.md](./UPSTREAM_TRACKING.md) 为唯一真相源。

### 1. 配置位置（单一真相源）

| 配置项 | 文件路径 | 作用 |
| --- | --- | --- |
| 三层上游分层清单 | [scripts/upstream-manifest.mjs](../scripts/upstream-manifest.mjs) | 唯一 SSOT：定义全部外部依赖的 `tier`（`heavy-active` / `feature-driven` / `stable-frozen`）、耦合点与升级说明；新增未分类依赖会被单测直接拦截 |
| Pi / TypeBox 统一版本入口 | [pnpm-workspace.yaml](../pnpm-workspace.yaml)（`catalog:` 与 `minimumReleaseAgeExclude`） | 5 个工作区子包统一引用 `"catalog:"`，升版只需改 1 处 |
| Pi 内置模型目录验证基线 | [docs/pi-model-catalog-baseline.json](./pi-model-catalog-baseline.json) | 锁定已验证的内置厂商数、模型数、线协议清单、OAuth 厂商清单与重点厂商模型 ID，用于升级时精确 diff |
| Electron / Node-PTY 版本 | `apps/desktop/package.json`、`apps/daemon/package.json` | 桌面运行时与终端后端 PTY 原生二进制 |
| 桌面壳发布源配置 | [apps/desktop/electron-builder.yml](../apps/desktop/electron-builder.yml) | GitHub Releases 发布目标与 `asarUnpack` 资产规则 |

### 2. 三层上游跟进节奏

| 分层 | 代表上游 | 巡检与跟进频率 | 原则 |
| --- | --- | --- | --- |
| **Tier 1 · 核心重依赖** | `@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai`、`cua-driver`、`electron`、`@lydell/node-pty`、外部 CLI/MCP 协议 | **每 3–4 个发布周期（9–12 天）** 在 Day 1 巡检，小步试升 | 直接决定 AI 能力、**模型列表与线协议适配**、桌面操控与渲染安全；严禁拖延多个大版本 |
| **Tier 2 · 功能增量** | `typebox`、`monaco-editor`、`@xyflow/react`、`dockview-react`、`@excalidraw/excalidraw`、`@tiptap/*`、`@fortune-sheet/react`、`mermaid`、`typescript`、`playwright-core` | **按季度**，或本期有明确新功能 / 严重 Bug 修复需求时 | 不追周更；升级时必测对应子系统补丁（如 Excalidraw 离线字体、TS 离线 LSP） |
| **Tier 3 · 稳定维持 / 已自研替代** | `@xterm/xterm`（终端页面已全量自研封装）、`@codemirror/*`、Office/PDF 解析库、`react@18.3`、`esbuild@0.21.5`、`vite`、`ffmpeg-static`、`parsec-vdd`（可选用户自装驱动，不随仓分发） | **默认冻结**，仅高危 CVE 或操作系统破坏性变更时升级 | 避免零业务收益的破坏性升级 |

### 3. 上游升级标准执行步骤（以 Pi 升级为例）

任何 Agent 在独立分支执行 Pi 升级时，严格遵循以下步骤：

```bash
# 1) 联网查看 Tier 1 上游最新版本
pnpm upstream:check --tier=1

# 2) 修改 pnpm-workspace.yaml 中的 catalog 与 minimumReleaseAgeExclude 到目标版本，然后安装
pnpm install

# 3) 运行离线模型目录与协议适配 Diff 审计（重点核查新增厂商、新增线协议、OAuth 变动、未分类新模型家族、打包内部路径）
pnpm upstream:check:offline

# 4) 根据 Diff 结果补齐适配代码：
#    - 新模型家族/模态 → packages/contract/src/model-classification.ts
#    - 重点/保留厂商列表 → packages/node-agent/src/models-and-network/provider-catalog-helpers.ts
#    - OAuth / 原生 Gemini 通道 → packages/node-agent/src/account-channels.ts & gemini-account-provider.ts
#    - 打包内部路径变动 → scripts/esbuild-pi-compat.mjs & apps/desktop/scripts/build.mjs

# 5) 跑上游契约门禁 + WASM 打包资产门禁 + 桌面构建
node --test tests/unit/upstream-pi-and-cua-contract.test.ts tests/unit/pi-bundle-assets.test.ts
node apps/desktop/scripts/build.mjs

# 6) 确认适配完成后，更新模型目录验证基线并在 docs/UPSTREAM_TRACKING.md 记账
node scripts/check-upstreams.mjs --offline --update-baseline
```

升级 `cua-driver` 时，在宿主机更新二进制后核查 `cua-driver --version`、`list_windows` 输出格式与 MCP 工具清单，并跑通 `tests/unit/upstream-pi-and-cua-contract.test.ts` 与 `pnpm test:desktop`。

---

## 四、紧急热修复（Hotfix）与回滚协议

若某版本推送后发现 **P0 级严重缺陷**（安装失败、启动白屏/崩溃、数据损坏）：

1. **无需等下一个 3 天周期**，立即从对应发布 Tag（如 `v1.2.2`）切出 `hotfix/v1.2.3`；
2. 仅包含最小精准修复 + 对应回归测试；
3. 跑通 `node scripts/run-gates.mjs --tier=release` + `pnpm release:pack` 验收；
4. 发布 `v1.2.3` 并合回 `main`；若暂时无法在 2 小时内修复，先在 GitHub Releases 将问题版本标记为 `Pre-release` 并在正文置顶回退至上一稳定版链接。

---

## 五、常用命令速查（跨平台 / 不依赖特定 Agent）

| 场景 | 标准命令 |
| --- | --- |
| Day 1 拉取 Issue 并生成 3 天周期看板 | `pnpm cycle:triage`（离线：`node scripts/triage-cycle.mjs --offline`） |
| 联网巡检 Tier 1/2 上游与 Pi 模型目录 Diff | `pnpm upstream:check`（仅 Tier 1：`pnpm upstream:check -- --tier=1`） |
| 离线校验上游分类、catalog 收口与模型基线 | `pnpm upstream:check:offline` |
| 开发中快速自检 | `node scripts/run-gates.mjs --tier=fast` |
| PR 合并前标准门禁 | `node scripts/run-gates.mjs --tier=pr` |
| Day 3 发版前全量门禁（含全压测与桌面端 E2E） | `node scripts/run-gates.mjs --tier=release` |
| 专项全系统压力测试（后端 / UI） | `pnpm test:stress` / `pnpm test:stress:ui` |
| Day 3 安全打包 + 完整性标签校验 + NSIS 安装冒烟 | `pnpm release:pack` |
| Day 3 发布预演（只检不推） | `pnpm release:publish` |
| Day 3 正式打标、推送并创建 GitHub Release | `node scripts/release-publish.mjs --execute` |
