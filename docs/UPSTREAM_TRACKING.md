# 方解石（Calcite）上游依赖分层跟进清单与升级规范

> **机器可读唯一真相源**：[scripts/upstream-manifest.mjs](../scripts/upstream-manifest.mjs)  
> **3 天发版节奏与执行总手册**：[docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md](./MAINTENANCE_AND_RELEASE_PLAYBOOK.md)  
> **一键巡检命令**：`pnpm upstream:check`（联网） / `pnpm upstream:check:offline`（离线）  
> **自动化契约门禁**：[tests/unit/upstream-pi-and-cua-contract.test.ts](../tests/unit/upstream-pi-and-cua-contract.test.ts) + [tests/unit/pi-bundle-assets.test.ts](../tests/unit/pi-bundle-assets.test.ts)

当方解石进入**稳定维持 + 功能增量**阶段后，不能对所有上游一视同仁地“全追新”或“全锁死”。本规范将全仓外部依赖、本机驱动与外部协议明确分为三档：

---

## 一、三层上游治理名单（全仓 100% 覆盖）

### Tier 1 · 核心重依赖上游（高频积极跟进 · 每 1–2 周巡检）

直接决定 AI Agent 运行时体验、**模型列表与协议适配**、无头桌面操控和桌面安全底座，必须小步、频繁、有门禁地持续跟进。

| 上游 | 当前锁版 | 来源 | 核心影响面 | 关键耦合点 / 升级红线 |
| --- | --- | --- | --- | --- |
| **`@earendil-works/pi-coding-agent`** | `1.12.0` (`catalog:`) | npm | Agent Session、工具调用/中断、Compaction、Prompt Caching、Skills、桌面 WASM/Worker 资产 | [pnpm-workspace.yaml](../pnpm-workspace.yaml)、[esbuild-pi-compat.mjs](../scripts/esbuild-pi-compat.mjs)、[apps/desktop/scripts/build.mjs](../apps/desktop/scripts/build.mjs)（`asarWorkerUrlPlugin`、`image-resize-worker.js`、`photon_rs_bg.wasm`） |
| **`@earendil-works/pi-ai`** | `1.12.0` (`catalog:`) | npm | **44 家内置厂商 / 1,767+ 内置模型 / 11 种线协议 / OAuth 订阅通道 / 思考与定价元数据** | [model-service.ts](../packages/node-agent/src/model-service.ts)、[provider-catalog-helpers.ts](../packages/node-agent/src/models-and-network/provider-catalog-helpers.ts)、[model-classification.ts](../packages/contract/src/model-classification.ts)、[account-channels.ts](../packages/node-agent/src/account-channels.ts)、[gemini-account-provider.ts](../packages/node-agent/src/gemini-account-provider.ts) |
| **`cua-driver`** | 本机 `0.73.7` | 本机二进制 / MCP | 无头桌面操控、WGC 后台抓屏、UIA 辅助功能树、应用专员操控 | [system-capabilities.ts](../apps/daemon/src/system-capabilities.ts)、[cua-runner.ts](../packages/node-agent/src/app-specialist/cua-runner.ts)、[onboarding.ts](../packages/node-agent/src/app-specialist/onboarding.ts) |
| **`electron`** | `44.2.0` | npm (`apps/desktop`) | 桌面壳 Chromium 内核、内置浏览器 `<webview>`、HTML5/WebGL 预览、安全隔离 | [apps/desktop/src/main.ts](../apps/desktop/src/main.ts)、[browser-bridge.ts](../apps/desktop/src/browser-bridge.ts)、[work-browser-host.ts](../apps/desktop/src/work-browser-host.ts)；跨主版本必联测 `@lydell/node-pty` ABI |
| **`@lydell/node-pty`** | `1.2.0-beta.18` | npm (`apps/daemon`) | 终端后端 ConPTY / PTY 原生二进制 | [terminal-session-manager.ts](../apps/daemon/src/terminal-session-manager.ts)、[apps/desktop/scripts/build.mjs](../apps/desktop/scripts/build.mjs)；仅跟进后端 ConPTY 与 ABI 修复（终端前端页面已自研冻结） |
| **外部 CLI & MCP 协议** | 协议适配 | 无 npm 依赖 | Claude Code / Codex / Gemini CLI 一键导入登录、外部 Agent JSONL 流解析、MCP 桥接 | [account-channels.ts](../packages/node-agent/src/account-channels.ts)、[external-agent-parsers.ts](../packages/node-agent/src/external-agent-parsers.ts)、[mcp-bridge.ts](../packages/node-agent/src/mcp-bridge.ts) |

---

### Tier 2 · 功能增量上游（按季度或按需跟进）

画布与富文档编辑器主力内核：不追周更，仅在明确需要新特性、性能优化或修复阻塞 Bug 时升级。

| 上游 | 当前锁版 | 职责 | 升级注意点 |
| --- | --- | --- | --- |
| `typebox` | `1.3.27` (`catalog:`) | 工具参数 JSON Schema | 保持与 `pi-coding-agent` 兼容大版本一致 |
| `monaco-editor` | `0.58.0` | 代码与 Diff 编辑器主核 | 注意释放生命周期与 Worker chunk 体积 |
| `@xyflow/react` | `13.0.3` | 多 Agent 编排画布引擎 | 验证边渲染、缩放拖拽与暗黑样式 |
| `dockview-react` | `8.11.1` | 顶层/编辑器停靠分屏引擎 | 验证分屏持久化和拖拽释放 |
| `@excalidraw/excalidraw` | `0.18.1` | 无限画板与图像标注引擎 | 必测 [vite.config.ts](../apps/workbench/vite.config.ts) 离线字体自托管插件 |
| `@tiptap/*`（9 子包） | `3.35.3` | Markdown 所见即所得内核 | 9 个子包必须同版本联动升级 |
| `@fortune-sheet/react` | `1.0.4` | 在线电子表格编辑器 | 验证 CSV/XLSX 双向回写 |
| `mermaid` | `13.0.0` | Markdown 架构/流程图渲染 | 验证离线渲染与暗黑主题 |
| `typescript` | `5.9.3` | 编译器 + 离线 Open LSP 引擎 | 同时影响 `apps/desktop/dist/typescript-runtime/`，慎跨大版本（如 5→7） |
| `playwright-core` | `1.66.1` | 测试床自动化引擎 | 随 Electron/Chromium 调试协议需要升级 |

---

### Tier 3 · 稳定维持 / 已自研替代上游（默认冻结，仅安全补丁）

这些上游已经深度自研封装替代（**例如终端页面不再借用原版壳**）或属于高稳定性基础库，升级收益极低、回归风险高，原则上**冻结锁版**：

- **终端前端**：`@xterm/xterm` (`6.0.0`) + `@xterm/addon-{fit,unicode11,web-links}`（终端多标签、底栏集成、快捷键、重放、主题已全量自研封装）
- **轻量代码辅核**：`@codemirror/*` (`6.x`) + `@lezer/highlight`（主编辑器已切换 Monaco）
- **Office / PDF / 电子书渲染**：`docx-preview` (`0.4.1`)、`pptx-preview` (`1.0.7`)、`pdf-lib` (`1.17.1`)、`@pdf-lib/fontkit`、`epubjs`、`react-markdown`、`remark-gfm`、`lz-string`（已完成深度暗黑模式定制）
- **前端基础框架**：`react` / `react-dom` (`18.3.1`，刻意稳在 18.3 规避 React 19 生态破坏)、`@radix-ui/react-*`
- **构建 / 打包 / 静态媒体与虚拟屏**：`esbuild`（刻意锁 `0.21.5` 防 Windows 临时文件 `Access denied`）、`vite` (`5.4.11`)、`electron-builder` (`25.1.8`)、`ffmpeg-static` (`5.3.0`)、`parsec-vdd`（可选用户自装第三方虚拟屏驱动，不随开源仓库/安装包分发）、`vitest` / `happy-dom` / `@testing-library/*` / `@types/*`

---

## 二、Pi 升级专项核查清单（模型列表与适配重点）

每次升级 `@earendil-works/pi-coding-agent` + `@earendil-works/pi-ai` 时，按以下 5 步执行：

1. **巡检上游差异**：运行 `pnpm upstream:check --tier=1`，确认最新版本号（如 `1.10.0 → 1.12.0`）。
2. **单一入口改版**：仅修改 [pnpm-workspace.yaml](../pnpm-workspace.yaml) 中的 `catalog:`（`pi-ai` + `pi-coding-agent`）与 `minimumReleaseAgeExclude`，运行 `pnpm install`。
3. **审查模型列表与协议 Diff**：运行 `pnpm upstream:check:offline`，重点看「Pi 模型列表与协议适配审计」输出：
   - **新增/移除内置厂商** → 检查 [provider-catalog-helpers.ts](../packages/node-agent/src/models-and-network/provider-catalog-helpers.ts) 的 `FEATURED_PROVIDERS` / `BUILTIN_RESERVED` 和设置页分组是否需同步；
   - **新增/变更线协议 (`apis`)** → 检查 [model-service.ts](../packages/node-agent/src/model-service.ts) 网络代理上下文包装及自定义厂商 `CustomProviderApi` 枚举；
   - **OAuth 厂商变动** → 检查 [account-channels.ts](../packages/node-agent/src/account-channels.ts) 与原生 [gemini-account-provider.ts](../packages/node-agent/src/gemini-account-provider.ts)（确认上游是否已原生合入或变更 `Provider` / `AuthInteraction` 类型）；
   - **未分类新模型家族** → 补充 [model-classification.ts](../packages/contract/src/model-classification.ts) 的 `FAMILY_RULES` / `inferModelModality`；
   - **打包内部路径健康度** → 若 `image-resize.js` / `package-manager.js` / `photon_rs_bg.wasm` 任一项变红，立即适配 [esbuild-pi-compat.mjs](../scripts/esbuild-pi-compat.mjs) 和 [apps/desktop/scripts/build.mjs](../apps/desktop/scripts/build.mjs)。
4. **跑四道门禁**：
   - `node --test tests/unit/upstream-pi-and-cua-contract.test.ts tests/unit/pi-bundle-assets.test.ts`
   - `pnpm typecheck && pnpm --dir apps/desktop typecheck`
   - `node apps/desktop/scripts/build.mjs`
   - `pnpm test:pr`
5. **刷新基线并记账**：确认全部模型适配更新到位后，运行 `node scripts/check-upstreams.mjs --offline --update-baseline` 更新 [pi-model-catalog-baseline.json](./pi-model-catalog-baseline.json)，并在下方升级台账登记。

---

## 三、升级记录台账

| 日期 | 涉及上游 | 版本变化 | 模型/适配与验证摘要 |
| --- | --- | --- | --- |
| 2026-12-29 | 全仓建档（基线 `v1.2.2`） | `pi@1.10.0`、`cua-driver@0.73.7`、`electron@44.2.0`、`node-pty@1.2.0-beta.18` | 完成三层清单 100% 分类、`pnpm catalog:` 收口、生成 `pi@1.10.0` 模型基线（44 厂商 / 1,693 模型 / 11 线协议 / 10 OAuth 厂商）。 |
| 2026-12-29 | `pi-coding-agent` + `pi-ai`（随 `v1.2.3`） | `1.10.0` → `1.12.0` | 内置模型 **1,693 → 1,767（+74）**，新增 `claude-opus-5-6` / `claude-sonnet-5-6` / `gemini-helium` / `gpt-6-*`；44 厂商 / 11 线协议 / 10 OAuth 厂商无破坏性漂移；桌面打包内部路径 5/5 PASS；三端类型检查与模型/WASM 契约测试全绿。 |
