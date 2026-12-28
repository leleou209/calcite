# 执行环境与持续视觉感知设计（Desktop Perception & Execution Environments）

**为方解石建立统一的执行环境管理层（Execution Environment Manager）与持续视觉感知控制层（Desktop Perception & Control），让多个 Agent 拥有分级隔离的操作环境、持续共享的视觉观测能力与动作-反馈闭环，在不干扰宿主机用户的前提下并行协作，并让监督 Agent 能直接基于真实视觉证据独立验收成果。**

2026-12-13 定稿初版。基于当前方解石 v2 工作树与已安装的 Pi 1.10.0 源码核查结果编写；作为全局工程落地与实机测试的权威施工蓝图。

---

## 一、方解石三支柱基础架构

方解石的多智能体工作站由三个正交、松耦合的基础系统组成：

| 基础系统 | 解决的核心问题 | 设计文档入口 |
|---|---|---|
| **监督扩散系统** | 谁负责什么工作、如何建图/委派/返工、谁监督谁 | [docs/supervision-diffusion/README.md](../supervision-diffusion/README.md) |
| **执行环境系统** | 每个 Agent 在哪里工作、获得何种隔离级别与输入/算力资源 | [02 多环境分级隔离与调度](./02-multi-environment-isolation.md) |
| **持续视觉感知系统** | Agent 如何持续观察画面、精准定位、操作闭环与共享视觉证据 | [01 持续视觉感知与闭环控制](./01-continuous-visual-perception.md) |

三者协同关系：
- **Agent 可以扩散**（监督扩散按任务动态创建执行者与监督者）；
- **执行环境可以派生**（按资源预算为每个执行者分配隔离环境，如独立 `BrowserContext`、应用 RPC 实例、Docker 容器或 Hyper-V VM）；
- **视觉感知可以共享**（每个环境拥有独立感知会话与帧缓存；执行者持有输入租约，授权的监督 Agent 可只读订阅实时关键帧与操作历史）。

---

## 二、文档目录与阅读顺序

| 编号 | 文档 | 核心内容 |
|---|---|---|
| **00** | [总体架构与核心契约](./00-architecture-and-contracts.md) | 六层感知控制架构、`ExecutionEnvironment` / `DesktopFrame` / `ActionFeedbackResult` 等 TypeScript 契约、与现有 `DesktopBridge` / `BrowserBridge` / `bootstrap.ts` 的兼容与边界 |
| **01** | [持续视觉感知与闭环控制](./01-continuous-visual-perception.md) | `DesktopPerceptionService` 内部设计、C# Worker 内存级 32×18 差异与稳定检测、多屏 DPI / DWM / `PrintWindow` 升级、Pi 1.10.0 多模态工具图回传与 `transformContext` 视觉记忆裁剪、完整 `desktop_*` 工具集 |
| **02** | [多环境分级隔离与调度](./02-multi-environment-isolation.md) | 5 级隔离后端（宿主机 / 浏览器上下文 / 应用实例 RPC / Windows 隐藏桌面 / Docker / Hyper-V / Remote）、按 `inputLockKey` 分锁的租约调度、与「设置 → 内置组件」预算联动、运行室「执行环境监视中心」设计 |
| **03** | [全局落地路线图与实测方案](./03-implementation-plan-and-testing.md) | W1–W7 分波次代码文件清单、与监督扩散主干的零冲突边界、`DeepSeek V4.1 Flash` 多模态冒烟测试、随机视觉靶场、多实例并发与红队安全验收矩阵 |

---

## 三、现网代码基线核查结论（2026-12-13 实测）

在起草本套规范前，已对照当前工作树核实以下关键事实，避免“纸面设计踩坑”：

1. **Pi 1.10.0 已具备多模态工具结果能力**：
   - `pi-ai@1.10.0` 内置 `deepseek-flash`（DeepSeek V4.1 Flash），已声明 `input: ["text", "image"]`、1M 上下文及自动图片缩放（`maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5MB`）；
   - `openai-completions.js` 已内置将 `toolResult` 中的 `ImageContent` 拆分为 `role: "tool"`（文本）+ `role: "user"`（`image_url`）的转换逻辑（W1 首要实测验证其与 DeepSeek 思考模式 `reasoning_content` 的兼容性）。
2. **现网 `desktop-driver.ts` 存在 4 处必须在 W1–W4 修复的基线缺陷**：
   - `CaptureScreenshot(windowTitle)` 在目标窗口未命中时静默回退截主屏全屏，且 `maybeCaptureStepShot()` 未传窗口参数，存在未授权窗口画面泄露风险；
   - 窗口截图未返回 `bounds (x, y, width, height)` 与 `displayScale`，导致模型按窗口局部像素点击时坐标错位到主屏左上角；
   - 仅使用旧版 `SetProcessDPIAware()` + `GetWindowRect`，在多屏混 DPI、负坐标副屏与 Win10/11 窗口阴影边框场景下存在系统性偏移；
   - 仅使用 `Graphics.CopyFromScreen`，目标窗口被方解石或其他窗口遮挡时会拍到遮挡物，需优先引入 `PrintWindow(PW_RENDERFULLCONTENT)` 与 UIA Control Patterns。
3. **内置组件设置页已先行就位**：
   - 「设置 → 内置组件 → 内置浏览器 / 内置电脑操控」（[BuiltinComponentsWorkspace.tsx](../../apps/workbench/web/src/components/BuiltinComponentsWorkspace.tsx) 与 [builtin-components-prefs.ts](../../apps/workbench/web/src/lib/builtin-components-prefs.ts)）已实现 `executionVisibility`、`pauseOnUserMouseMove`、`multiInstance`（并发上限/隔离模式/自动清理）与浏览器三档 Cookies 策略，后续直接作为环境管理器的默认策略与资源预算源。

---

## 四、三阶段执行约定

1. **阶段一 · 定文件（当前）**：完成本目录 4 份规范文档，锁定公共接口契约、文件清单、隔离层级与验收标准；
2. **阶段二 · 全局落地**：按 [03 全局落地路线图](./03-implementation-plan-and-testing.md) 的 P0 → P1 顺序落地契约、驱动、感知服务、多模态工具集、环境管理器与监视 UI，全程保持与 `supervision-diffusion` 零冲突；
3. **阶段三 · 实际测试**：依次执行 DeepSeek V4.1 Flash 多模态实测 → 隔离随机视觉靶场验收 → 多实例并行观测验收 → 真实 Windows 软件 20–50 步长任务实测与红队安全验收。
