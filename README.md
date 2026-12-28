# calcite（方解石）

> 把「一个 Agent 怎么想/动手」交给 [pi](https://pi.dev) 与外置 CLI 内核，把「一群 Agent 怎么协作」留给自己：  
> **可视化多 Agent 图编排 + 节点槽位留档 + 双哈希标脏 + 时间旅行分叉 + 一体化富文档/HTML5 实时预览编辑器 + 内置 Chromium 浏览器 + Electron 桌面端**。

[![CI Gates](https://github.com/leleou209/calcite/actions/workflows/ci.yml/badge.svg)](https://github.com/leleou209/calcite/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](./LICENSE)
[![Commercial License](https://img.shields.io/badge/Commercial-Dual_License-amber.svg)](./COMMERCIAL-LICENSE.md)
[![Release Cadence](https://img.shields.io/badge/release%20cadence-every%203%20days-blue)](./docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md)

---

## 核心能力

- **图即真相与 75+ 内置预制件**：节点原语（`source` / `worker` / `judge` / `script` / `gate` / `sink` / `subgraph` / `chamber`），支持多类连线语义（`required` / `conditional` / `optional` / `reject` / `error` / `return`）、断点调试、Mock Pin 与外置 CLI（Codex / Claude Code / Pi CLI）。
- **槽位留档、双哈希标脏与时间旅行**：不可变槽位历史（`entries/000N.json`）、分支分叉（`forkBranch` / `diffBranches` / `promoteBranch`）、`asOfSeq` 只读回放，以及 `GitShadowVcs` + Worktree 并行写隔离。
- **一体化工作台编辑器 & 实时 HTML5 预览**：
  - Monaco 代码/Diff 编辑器 + 离线 Open-Standard LSP（TS / JSON / Markdown 诊断、悬停、跳转定义、引用与重命名）；
  - Tiptap 所见即所得 Markdown、FortuneSheet 表格、Office（`.docx`/`.xlsx`/`.pptx`/`.pdf`）与电子书预览编辑、Excalidraw 无限画板与图像标注；
  - **隔离沙箱 HTML5 实时预览**：通过路径内联只读票据托管本地相对 JS/CSS/ES Modules/Canvas/WebGL/Audio/WASM 与未保存草稿实时热重载，支持一键交接至内置浏览器或系统浏览器。
- **内置 Chromium 浏览器与应用专员（CUA）**：桌面端集成隔离分区 `<webview>` 多标签内置浏览器，支持 `builtin:browser-operator` 与 `work_browser` 节点联动操控；可选接入 `cua-driver` 解锁 WGC 后台穿透抓屏与原生桌面应用操控。
- **AI 助手、子智能体与 44+ 厂商 / 1,767+ 模型目录**：支持无图工作区助手、`/skills` 与 `/goal` 自主循环、多厂商 API Key / 本机 CLI OAuth 一键导入、模型家族与世代自动推荐、配额可用性熔断与智能网络分流。
- **App Studio & `.calcite-pkg` 生态**：自研 App 四类模板脚手架、标准 PKZIP 打包、受控沙箱 `iframe` 托管与权限白名单。
- **内置在线更新、版本管理与安装包清理**：设置页内置「版本与更新」工作区，自动沿用系统/智能代理拉取 GitHub Releases、展示历史版本与更新日志、流式下载并强制 SHA-256 校验、一键拉起安装升级，并支持升级后自动清理或一键清理旧版本安装包释放磁盘空间。

---

## 快速开始

### 桌面端安装包（推荐）

前往 [GitHub Releases](https://github.com/leleou209/calcite/releases) 下载最新 Windows 产物：
- `calcite-desktop-<version>-x64.exe`（标准 NSIS 安装包）
- `calcite-desktop-<version>-portable.exe`（免安装便携版）
- `SHA256SUMS.txt`（完整性校验清单）

### 源码 30 秒运行

环境要求：Node.js 22+、`pnpm@11.7+`。

```bash
pnpm install
pnpm start                 # 构建工作台 + 启动本地 Daemon（默认 19420，占用自动回退随机口）
# 浏览器打开终端输出的 uiUrl（一次性 ?bootstrap=<nonce> 自动换 Token 并擦除地址栏）
```

- 仅启动后端 Daemon：`pnpm up`
- 启动 Electron 桌面开发态：`pnpm --dir apps/desktop dev`

---

## 稳定更新节奏、反馈与贡献

方解石采用 **每 3 天一个稳定发布周期**（收集 Issue/意见 → 隔离修复与回归测试 → 全量发布门禁 → 打包验收 → GitHub Release 推送），详细规范与全套跨 Agent 可执行的标准命令见：

- **3 天发版节奏与上游更新执行手册**：[docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md](./docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md)
- **上游依赖三层清单与模型适配台账**：[docs/UPSTREAM_TRACKING.md](./docs/UPSTREAM_TRACKING.md)
- **版本更新日志**：[CHANGELOG.md](./CHANGELOG.md)
- **全局工程契约**：[AGENTS.md](./AGENTS.md)
- **参与贡献**：请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [SECURITY.md](./SECURITY.md)
- **提交 Bug / 建议**：请使用 [GitHub Issues 模板](https://github.com/leleou209/calcite/issues/new/choose)（附上版本号、复现步骤与 `~/.calcite/agent/logs/` 日志片段）

---

## 常用开发、测试与发布命令

```bash
# 门禁编排器（Windows PowerShell 5.1 & POSIX 通用）
node scripts/run-gates.mjs --tier=fast       # 快速自检（RPC/Pi/上游基线 + 三端快检）
node scripts/run-gates.mjs --tier=pr         # PR 门禁（三端 typecheck + 单测 + 性能 + UI 冒烟）
node scripts/run-gates.mjs --tier=release    # 发版全量门禁（含全系统压测 S01–S04、UI Sweep 与真实桌面端 E2E）
pnpm test:stress                             # 专项全系统后端/安全/并发压测（tests/stress）
pnpm test:stress:ui                          # 专项工作台全量真机 UI 压测（s03-workbench-full-stress）

# 3 天周期与上游巡检
pnpm cycle:triage                            # 拉取近期 Issue 生成本期周期看板
pnpm upstream:check                          # 联网巡检 Tier 1/2 上游版本与 Pi 模型目录 Diff
pnpm upstream:check:offline                  # 离线校验上游分类、catalog 收口与模型基线

# 打包与发布
pnpm release:pack                            # 安全中转打包 + Medium 完整性校验 + NSIS 向导冒烟
pnpm release:publish                         # 发布预演（只校验不推送；加 --execute 执行正式发布）
```

---

## 目录结构

```text
packages/
  contract/     领域契约、错误体系、模型自动分类与 Plugin/App 规范
  prefab/       预制件/Variant/Override（75+ 内置预制件）
  graph/        诊断、编译、GraphEditor、室节点展开与画布映射
  archive/      槽位留档、Pin、双哈希标脏与时间旅行分叉
  runtime/      MessageFlowRuntimeV2 执行引擎
  node-agent/   Pi / 外置 CLI / MCP / 模型服务 / Office / LSP / 浏览器与 CUA 执行器
  audit/        脱敏、验收、RunView 投影与工具留痕
  vcs/          Git 影子快照与 Worktree 隔离池
  copilot/      工作台 AI 助手、技能、Goal 循环与子智能体编排
  openui/       结构化交互卡片契约
  supervision/  计划、预检、人工闸门与治理
  rpc/          JSON-RPC v2 路由器（253 规范方法）
  store/        事件日志、检查点与工作区目录
  artifacts/    产物与大文件存储
  tools/        内置安全工具集
apps/
  daemon/       本地守护进程（HTTP/SSE/RPC/预览沙箱/IDE/LSP/Apps 服务）
  workbench/    Dockview 工作台（Studio / Run Deck / Editor / Office / Browser）
  desktop/      Electron 桌面壳与 Windows 安装包/便携版构建
  runner/       Headless CLI 运行器
scripts/        门禁编排、上游巡检、周期分诊、安全打包与发布脚本
tests/          unit / integration / perf / live / testbed（Playwright + Electron 实机测试床）
docs/           维护发布手册、上游台账、工程标准与架构详设
```

---

## 许可协议与商业授权（License）

- **开源协议**：本项目采用 **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)** 开源发布。个人或组织可免费学习、使用、修改与分发；若分发修改版本或基于修改版本对外提供网络/云托管服务（SaaS），须遵守 AGPL-3.0 完整开源修改源码。
- **商业双许可与商标保留**：如需闭源集成、闭源商业 SaaS 部署或 OEM/白标授权，请参阅 **[COMMERCIAL-LICENSE.md](./COMMERCIAL-LICENSE.md)**。
- **第三方致谢**：内置免费商用字体与开源依赖授权清单见 **[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)**。
