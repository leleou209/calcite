# 02 · 多环境分级隔离、调度与产品界面设计

本文定义方解石「执行环境管理层（ExecutionEnvironmentManager）」的分级隔离策略、输入资源分锁机制、环境派生预算、与「设置 → 内置组件」的联动，以及运行室「执行环境监视中心」的产品形态。

---

## 一、五级分级隔离架构与能力矩阵

不强制所有 Agent 启动完整虚拟机，而是按任务特征选择成本最低、隔离最合适的环境后端，所有后端统一实现 `ExecutionEnvironment` 契约：

| 级别 | Provider | `kind` | 资源消耗 | `backgroundCapture` | `independentInput` | `inputLockKey` | 典型适用场景 |
|---|---|---|---|---|---|---|---|
| **L1** | `BrowserContextProvider` | `browser` | 极低 | 是 | **是** | `env:<envId>` | 多 Agent 并行网页调研、表单操作、Web UI 自动化测试（P1 首选验证） |
| **L2** | `ApplicationInstanceProvider` | `application` | 低 | 视应用 API | **是（API 级）** | `env:<envId>` | 多实例 Blender (Python RPC)、Unity (Editor 扩展/MCP)、VS Code、Godot |
| **L3** | `HostDesktopProvider` | `host` | 极低 | 有条件（`PrintWindow`） | 否（UIA直操除外） | `host:win32-input` | 宿主机标准 Windows 软件、记事本、文件管理器、单任务桌面操控（P0 立即落地） |
| **L3b** | `WindowsHiddenDesktopProvider` | `hidden-desktop` | 较低 | 实验性 | 否（受 Win32 限制） | `host:win32-input` | 实验性隐藏桌面隔离（仅验证兼容性，不作并发键鼠承诺） |
| **L4** | `DockerEnvironmentProvider` | `container` | 较低 | 是（Xvfb） | **是** | `env:<envId>` | 多编程 Agent 依赖隔离、自动化测试、Linux GUI（Xvfb + noVNC） |
| **L5** | `HyperVEnvironmentProvider` / `RemoteEnvironmentProvider` | `virtual-machine` / `remote` | 高 | 是（客体 Worker） | **是** | `env:<envId>` | 完整 Windows 桌面软件/Unity/游戏并行操控、快照回滚、远程算力复用 |

### 必须明示的 Windows 系统级技术约束
1. **隐藏桌面限制**：根据微软 Windows Desktops 规范，同一交互式 Window Station 同一时刻仅允许一个活动 Desktop 接收硬件键鼠输入，因此 `CreateDesktop` 不能替代 VM 实现多个传统 Win32 软件的并发物理键鼠操控。
2. **隐藏/最小化窗口渲染限制**：最小化窗口可能停止重绘；DirectX / Raw Input 游戏窗口可能拒绝非前台输入或 `PrintWindow` 返回黑帧。所有应用级/隐藏窗口能力均需通过兼容性探针实测打标，并在 `capabilities` 中如实声明。
3. **Windows 容器限制**：Windows 原生容器不包含完整桌面会话，不用于跑 Windows GUI；Windows 完整 GUI 并发隔离走 Hyper-V + 客体 `Calcite Worker`。

---

## 二、`ExecutionEnvironmentManager` 调度与安全规则

核心代码位置：
- `packages/node-agent/src/environment/environment-manager.ts`（纯调度核心，零 Daemon 耦合，可独立单测）
- `apps/daemon/src/execution-environment-manager.ts`（Daemon 托管实例 + RPC + SSE 事件推送）

### 2.1 按 `inputLockKey` 分锁的租约调度
- 每个环境实例声明自己的 `inputLockKey`：
  - 两个 `HostDesktopProvider` 环境共享 `"host:win32-input"` → 同一时刻只允许 1 个 Agent 持有写租约，另一个自动进入公平等待队列；
  - 三个 `BrowserContextProvider` 或两个 `HyperVEnvironmentProvider` 各自持有 `"env:<envId>"` → **完全并行执行，互不阻塞**。
- **租约安全铁律**：
  1. 写租约强制带 TTL（默认 30s，动作执行中自动续期）；Agent 崩溃、取消或超时后自动回收租约；
  2. 租约持有者切换时，强制标记旧 `frameId` 失效，要求新持有者先 `observe()` 获取最新画面；
  3. 用户触发全局急停（`Ctrl+Shift+Alt+X` / 左上角 `(0,0)` / 顶栏急停按钮）时，所有环境立刻进入 `paused` 状态并取消排队中的写动作；
  4. 运行时强制把 Agent 绑定的 `envId` 注入工具上下文，**模型无法通过伪造参数越权操控其他 Agent 的环境**。

### 2.2 与监督扩散的观测权限联动（单写多读）
- 每个 `ExecutionEnvironment` 的 `descriptor.authorizedObservers` 记录被授权的监督 Agent ID 列表；
- 基层执行 Agent 持有 `write` 租约执行任务，同时每帧关键画面写入该环境专属的 `PerceptionService`；
- 监督 Agent 以 `mode: "observe"` 调用 `observe()` / `recallFrame()` / `getVisualHistory()`，**不抢占输入租约、不打断执行者**，直接基于真实画面独立验收（例如核查测试结果弹窗、渲染输出图或页面状态）。

### 2.3 环境派生与资源预算控制
当监督扩散需要并行验收同一项目版本（例如基于版本 V1 同时拉起功能测试、视觉验收、性能测试 3 个隔离环境）时：
- 支持按环境类型选择派生机制：
  - 代码开发：`git worktree` + 独立工作目录；
  - 网页测试：独立 `BrowserContext`（独立 Cookie 分区）；
  - Linux 服务/GUI：Docker 容器克隆；
  - Windows 完整 GUI：Hyper-V 差分磁盘 / 快照模板。
- **硬性预算护栏**（直接读取「设置 → 内置组件」的配置并同步到 Daemon）：
  - `multiInstance.enabled`：是否允许派生多实例；
  - `multiInstance.maxConcurrentInstances`（1–6）：并发实例硬上限，超出则排队而非无限制创建；
  - `multiInstance.isolationMode`：默认派生隔离级别（`isolated_windows` / `shared_desktop` / `virtual_desktop`）；
  - `multiInstance.autoCleanupTestWindows`：任务完成/失败后自动销毁临时环境与临时用户目录；
  - `executionVisibility`：`background_preferred` / `foreground_hud` / `foreground_confirm`；
  - `pauseOnUserMouseMove`：人为动鼠标自动暂停操控；
  - 浏览器 `cookiePolicy`：`persistent` / `session` / `incognito` 同步传递给新建的 `BrowserContextProvider`。

---

## 三、产品 UI 分工：静态设置 vs 运行态监视中心

### 3.1 静态策略与预算 ——「设置 → 内置组件」（已完成初版）
已在 [BuiltinComponentsWorkspace.tsx](../../apps/workbench/web/src/components/BuiltinComponentsWorkspace.tsx) 落地，负责：
- 各内置组件总开关；
- 浏览器三档全局 Cookies 政策与一键清除；
- 电脑操控显隐模式、窗口作用域锁、步数上限、人为动鼠自动暂停与多实例并发预算。

### 3.2 运行态观测与接管 —— 运行室「执行环境监视中心」（P1/P2 落地）
放在 **运行室（Run Room）** 新增子标签「执行环境（Environments）」中，通过新增 RPC 与 SSE 实时同步：

- **拟新增 RPC（`apps/daemon/src/rpc/methods-v2.ts`）**：
  - `env.list`：列出全部活跃/等待/已暂停的执行环境及其最新关键帧缩略图 URI、归属 Agent、资源占用；
  - `env.observe`：拉取指定 `envId` 的最新一帧与近期操作历史；
  - `env.pause` / `env.resume`：暂停或恢复某个环境中的 Agent 操控；
  - `env.takeover` / `env.release_takeover`：用户接管指定环境（挂起 Agent 写租约，拉起该实例窗口或 noVNC 视图供人工介入，完毕后交还）；
  - `env.dispose`：手动销毁临时测试环境。
- **卡片交互**：每个运行中环境展示实时缩略图、环境类型徽章（Browser / Host / Blender / Docker / VM）、当前动作摘要与 `[观察] [接管] [暂停] [销毁]` 按钮。
