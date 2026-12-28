# 更新日志（Changelog）

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与语义化版本规范。  
方解石每 **3 天** 为一个稳定迭代周期，所有已完成且通过测试的改动先记入 `[Unreleased]`，发版时归档为正式版本号并自动复用为 GitHub Release 说明。

---

## [Unreleased]

---

## [1.2.3] - 2026-12-29

### Added
- **在线更新与版本管理（获取更新 / 流式下载安装 / 安装包清理）**：
  - 新增后端受控更新服务 `AppUpdaterService` 与鉴权端点 `/api/updates/{state,check,config,download,cancel,install,cleanup}`（保持 `RPC_V2_METHODS === 253` 不变）；支持代理跟随、ETag 防限流、下载镜像前缀、流式 SHA-256 完整性校验、篡改包拦截、一键拉起安装并优雅退出，以及升级后自动清理旧安装包；
  - 设置页新增「版本与更新（Updates）」三分区工作区：在线检查更新、多版本发行版与更新日志浏览、实时进度条下载安装，以及本地安装包空间统计与一键清理（清理旧包与临时文件 / 单文件删除 / 清空全部）。
- **开源合规与双许可体系（AGPL-3.0 + 商业双许可）**：
  - 彻底清理历史遗留第三方版权素材、商业字体、闭源驱动二进制与本机个人路径，新增 `LICENSE`（AGPL-3.0）、`COMMERCIAL-LICENSE.md`、`THIRD_PARTY_NOTICES.md`、`SECURITY.md` 与 `CONTRIBUTING.md`。
- **HTML5 实时沙箱预览与内置浏览器一键联动**：
  - Daemon 新增只读路径内联票据预览端点（`/api/mounts/:alias/preview/:ticket/*`）与未保存草稿缓存（`/api/mounts/:alias/preview-draft`），完整支持相对 JS/CSS、ES Modules、Canvas/WebGL、Audio、WASM、`fetch()`、`localStorage` 沙箱兜底、顶层 `.calcite/apps/*` 预览及运行时脚本错误捕获抽屉；
  - HTML 预览工具栏新增「实时运行 / 静态预览」切换、刷新、一键交接至「内置浏览器」与「系统浏览器」。
- **上游核心引擎跟进（`pi 1.10.0 → 1.12.0`）与三层上游治理**：
  - 升级 `@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-ai` 至 `1.12.0`，内置模型目录扩展至 **44 家厂商 / 1,767 个模型**（+74，新增 `claude-opus-5-6`、`claude-sonnet-5-6`、`gemini-helium`、`gpt-6-*` 等）；
  - 通过 `pnpm catalog:` 统一收口 `pi` 与 `typebox` 版本，新增 `pnpm upstream:check`（模型目录与协议适配 diff 审计）、`docs/UPSTREAM_TRACKING.md` 及上游契约门禁。
- **全系统压力测试床与安全/并发回归矩阵**：
  - 新增 `tests/stress/`（`S01` 工作流/Graph-App 并发压测、`S02` AI 集群监督压测、`S04` 安全渗透与沙箱逃逸压测）、`tests/testbed/specs/stress/s03-workbench-full-stress.spec.ts`（工作台全量真机 UI 压测）与常驻快速回归套件 `tests/unit/stress-hotfix-regressions.test.ts`（`REG-01`..`REG-15`）；新增 `pnpm test:stress` 与 `pnpm test:stress:ui`。
- **不绑定特定 Agent 的 3 天稳定更新与发布体系**：
  - 新增 [docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md](./docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md)、`.github/ISSUE_TEMPLATE/`、`.github/pull_request_template.md`、`.github/workflows/ci.yml`；
  - 新增 `pnpm cycle:triage`、`pnpm gate:release`、`pnpm release:pack`、`pnpm release:publish`。
- **工作流与工作台增强**：支持文件化代码节点与图应用模块（`work_browser` Web Tab 桥接、`workspace-module-runner`）、资源库到知识库导入打包与助手 3 层 Goal-Plan-Step 规划。

### Fixed
- **安全渗透与沙箱隔离加固（`SEC-01`..`SEC-10` / `PERF-GOV-1` / `REG-01`..`REG-15`）**：
  - 加固 `MountRegistry` 大小写/尾点/悬空符号链接写入拦截、Python PEP 578 + `sqlite3` 只读挂载防护、`GraphEditor` 原型污染与结构篡改拦截、`RpcRouterV2` 敏感脱敏与 `isSafeId` NUL 校验、`LocalAppHostService` 混合编码穿越拦截、`/api/workspace/file/import-discrete` 凭据拦截；
  - 修复 Electron 主进程 `webRequest` 鉴权拦截器，严禁向沙箱预览及自定义 App `iframe` 注入主 Bearer Token；
  - 修复配额恢复探针覆盖、跨线程黑板隔离、`StalenessEngine` XOR 合并保鲜、多轮持久 `FlowLoop` 重置与 WorkBrowser FIFO 多跳上游失败防死锁。
- **编辑器、布局与桌面打包缺陷修复**：
  - 修复 HTML 预览与 AI 助手分割栏拖拽宽度时鼠标进入 `iframe` 触发锁定/粘滞的问题（全局拖拽护盾）；
  - 修复 `WorkbenchRightDock` 在编辑器/终端页签下隐藏内置浏览器浮窗的问题；
  - 修复 Windows `apps/desktop/release` 继承 `Low Mandatory Level` 导致 NSIS 安装包报 `Error writing temporary file` 的缺陷，固化 `%TEMP%` 中转 + `Medium Mandatory Level` 强制校验 + 安装向导自动冒烟；
  - 修复 Monaco 释放期 `AbstractContextKeyService` 异常、`docx-preview` 暗黑模式炫白、`useCanvasGraphState` 边样式空值异常等 25 项实操 QA 缺陷。

---

## [1.2.1] - 2026-12-26

### Fixed
- 完成 6 套件全局测试床（Global Testbed）与 5 轮自用狗粮打磨，累计修复 64 项缺陷，达成 `AG-13c=0`、`0 DEP0190`，加固富文档冲突保存保护、Markdown 脏态判定与分屏浮层协调。

---

## [1.1.0] - 2026-12-22

### Added
- 完成 Waves A–F：无图工作区 AI 助手、`/skills` 与 `/goal` 自主循环、文件检查点一键回滚、多语言 Stdio LSP（符号/引用/重命名）、Git 分支/日志/暂存管理、图画布断点调试器与 `PillarErrorBoundary`。

---

## [1.0.3] - 2026-12-18

### Fixed
- 统一编辑器右键菜单、修复 Monaco 字体与视口裁切、完善 Markdown TOC 快捷插入标题与 Office 离线编辑内核。

---

## [1.0.0] - 2026-12-15

### Added
- 方解石 v1.0.0 首个桌面端正式版：可视化多 Agent 编排画布（75+ 预制件）、槽位留档与时间旅行、Dockview 工作台与 Office/E-Book Studio、App Studio `.calcite-pkg` 生态、253 项 JSON-RPC v2 接口与 Electron Windows 安装包/便携版。
