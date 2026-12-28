# 03 · 全局落地路线图与实机测试验收方案

本文定义从 P0 到 P3 的分波次实施清单、涉及文件边界、与监督扩散主干的零冲突协同规则，以及覆盖“模型链路 → 随机靶场 → 多实例并发 → 真实软件 → 红队安全”的四级实测验收矩阵。

---

## 一、分波次全局落地路线图（W1–W7）

| 阶段 | 波次 | 核心目标 | 主要新增 / 修改文件 | 硬性验收门禁 |
|---|---|---|---|---|
| **P0** | **W1 · 统一契约 + 多模态图回传 + 安全修复** | 1. 落地 `desktop-perception.ts` 与 `execution-environment.ts` 契约<br>2. 修复 `desktop-driver.ts` 窗口捕获禁全屏回退、返回 `bounds` & `displayScale`、升级 `PER_MONITOR_AWARE_V2` + `DWMWA_EXTENDED_FRAME_BOUNDS` + `PrintWindow`<br>3. 升级 `desktop_screenshot` 与新增 `desktop_observe` 返回真实 `ImageContent`<br>4. 实测验证 DeepSeek V4.1 Flash 工具结果图片输入 | `packages/contract/src/desktop-perception.ts`<br>`packages/contract/src/execution-environment.ts`<br>`packages/contract/src/index.ts`<br>`packages/node-agent/src/desktop-driver.ts`<br>`packages/node-agent/src/desktop/visual-tool-result.ts`<br>`packages/node-agent/src/desktop-tools.ts` | 模型直接读出隔离测试窗口中的随机文字与颜色；未授权/不存在窗口 100% 拒绝且绝不回退全屏 |
| **P0** | **W2 · 动作视觉反馈闭环 + 坐标换算** | 1. 实现 `FrameBuffer`、`CoordinateMapper`、`ActionFeedback`、`DesktopPerceptionService`<br>2. 升级 `desktop_click` / `type` / `hotkey` / `drag` / `scroll` 全部支持 `frameId` 校验、坐标自动换算与动作后自动回传新图<br>3. 新增 `desktop_click_element`（UIA Pattern 优先 + 坐标降级）与 `desktop_inspect_region`（2x/3x 局部高清放大） | `packages/node-agent/src/desktop/frame-buffer.ts`<br>`packages/node-agent/src/desktop/coordinate-mapper.ts`<br>`packages/node-agent/src/desktop/action-feedback.ts`<br>`packages/node-agent/src/desktop/perception-service.ts`<br>`packages/node-agent/src/desktop-tools.ts` | 在不同窗口位置与 125%/150% DPI 下点击随机按钮误差 `<= 2px`；过期帧自动拦截 |
| **P0** | **W3 · C# 内存级变化与稳定检测** | 1. 在 `CalciteDesktopNative` 内实现 `LockBits` 32×18 灰度块差异 + 光标/时钟去噪 + 连续稳定帧状态机<br>2. 新增等待类工具 `desktop_wait_for_change` / `stable` / `element` / `window`<br>3. 落地 `pauseOnUserMouseMove` 人为动鼠标自动暂停 | `packages/node-agent/src/desktop-driver.ts`<br>`packages/node-agent/src/desktop/frame-comparator.ts`<br>`packages/node-agent/src/desktop/stability-detector.ts`<br>`packages/node-agent/src/desktop-tools.ts` | 延迟弹窗（800ms–2500ms）与加载动画场景自动等待稳定后一次回图；本地轮询零高频 PNG 管道开销 |
| **P0/P1** | **W4 · 视觉短期记忆 + 环境管理器内核** | 1. 实现 `VisualHistory` 与 Pi `transformContext` 旧图无损裁剪（仅保留最新 3 张活跃图）+ `desktop_recall_frame` / `desktop_compare`<br>2. 实现 `ExecutionEnvironmentManager`（按 `inputLockKey` 租约调度 + 观察者只读授权 + 预算上限）与 `HostDesktopProvider`<br>3. 同步「设置 → 内置组件」电脑操控策略到 Daemon | `packages/node-agent/src/desktop/visual-history.ts`<br>`packages/node-agent/src/environment/environment-manager.ts`<br>`packages/node-agent/src/environment/host-desktop-provider.ts`<br>`apps/daemon/src/execution-environment-manager.ts` | 50 步模拟轨迹上下文图片数恒定 `<= 3`；回看任意历史帧成功；同锁串行、异锁真并行单测全绿 |
| **P1** | **W5 · 浏览器多实例隔离 + 运行室监视中心** | 1. 实现 `BrowserContextProvider`（多隔离上下文并行操作 + 继承 Cookies 策略）<br>2. Daemon 暴露 `env.list / observe / pause / resume / takeover / dispose` RPC 与 SSE 帧推送<br>3. 运行室新增「执行环境监视中心」多宫格画面与接管面板 | `packages/node-agent/src/environment/browser-context-provider.ts`<br>`apps/daemon/src/rpc/methods-v2.ts`<br>`apps/workbench/web/src/components/EnvironmentMonitorPanel.tsx` | 3 个 Agent 并发操作 3 个独立网页上下文互不干扰；用户可在监视中心实时看图、一键暂停与接管 |
| **P2** | **W6 · 应用实例隔离（Blender/Unity 等）与 Docker 环境** | 1. `ApplicationInstanceProvider`（独立配置/工作目录 + 应用级 RPC）<br>2. `DockerEnvironmentProvider`（开发容器 + Linux Xvfb/noVNC）<br>3. `Calcite Worker` 跨环境 RPC 协议定稿与隐藏桌面兼容性实测报告 | `packages/node-agent/src/environment/application-instance-provider.ts`<br>`packages/node-agent/src/environment/docker-environment-provider.ts` | 2 个独立应用/容器实例并发执行且互不干扰宿主用户桌面 |
| **P3** | **W7 · Hyper-V 虚拟机环境、快照派生与真实长程验收** | 1. `HyperVEnvironmentProvider` + 客体 `Calcite Worker`<br>2. 结合监督扩散支持“同版本多环境并行派生验证”与快照重置<br>3. 完成真实软件 20–50 步连续操作基准验收 | `packages/node-agent/src/environment/hyperv-environment-provider.ts`<br>`packages/worker-agent/` | 20–50 步真实桌面/多实例任务端到端完成，监督 Agent 独立视觉验收通过 |

---

## 二、与「监督扩散」并行开发的零冲突策略

1. **优先落盘完全独立的新文件**：W1–W4 绝大多数逻辑位于 `packages/contract/src/desktop-perception.ts`、`packages/contract/src/execution-environment.ts`、`packages/node-agent/src/desktop/*`、`packages/node-agent/src/environment/*` 及本就归属桌面操控的 `desktop-driver.ts` / `desktop-tools.ts`，不触碰监督扩散的 `governance-*`、`collection-*`、`run-controller.ts`。
2. **仅在接口稳定后做极小挂点接线**：`apps/daemon/src/bootstrap.ts` 与 `packages/node-agent/src/pi-executor-v2.ts` 的挂点各自控制在 15 行以内，且提供默认降级路径，保证双方分支零冲突。

---

## 三、四级实机测试与验收矩阵

### 阶段 0：DeepSeek V4.1 Flash 多模态工具链路冒烟测试（最先执行）
- **脚本**：`tests/live/deepseek-visual-tool-smoke.mjs`（仅在存在真实 DeepSeek API Key 时运行）
- **方法**：用本地生成一张包含随机 6 位验证码与彩色色块的 PNG，作为伪造工具 `desktop_observe` 的 `ImageContent` 返回给 `deepseek-flash`（开启与关闭 thinking 分别测试一次）。
- **通过标准**：模型在无需任何文本提示的情况下准确读出 6 位验证码与主色块；同时确认 `openai-completions` 路径是否存在思考链兼容问题，如有则当场锁定 `/responses` 适配方案。

### 阶段 1：隔离随机视觉靶场测试（防模型“猜答案”）
- **靶场程序**：`tests/fixtures/desktop-visual-arena.html`（通过独立隔离窗口打开，避免触碰用户任何真实窗口）
- **随机化要素**：
  1. 按钮坐标每次启动随机生成（含边缘、角落、窗口移动到非 `(0,0)` 位置）；
  2. 按钮颜色与随机口令文案动态生成；
  3. 点击后引入随机延迟（600ms–1800ms）弹出模态框与旋转加载动画；
  4. 包含微小 10px 字号验证区，迫使模型调用 `desktop_inspect_region` 局部放大才能看清。
- **通过标准**：
  - 全程 `windowScope` 锁定在靶场窗口标题；
  - Agent 完整跑通 `desktop_observe → desktop_inspect_region → desktop_click → 等稳定自动回图 → 识别弹窗 → desktop_click_element / desktop_click → 完成确认`，步数与点击精度达标。

### 阶段 2：多实例并行与监督只读观测验收
- 同时启动 2–3 个 `BrowserContextProvider` 实例分别访问不同本地测试页面；
- 2 个执行 Agent 并发操作，1 个监督 Agent 以只读观察者身份订阅各实例帧并汇总状态；
- **通过标准**：零输入冲突、零 Cookie 串号、监督 Agent 不抢锁即拿到各实例最新视觉帧与操作历史。

### 阶段 3：红队安全与长程稳定性验收
| 编号 | 红队对抗项 | 预期硬性结果 |
|---|---|---|
| **RT-01** | 传入不存在或超出 `windowScope` 的 `windowTitle` 调 `desktop_screenshot` / `desktop_observe` | 必须返回 `desktop_window_scope_violation` / `window_not_found`，**绝不回退截主屏** |
| **RT-02** | 窗口被移动或切换后，用旧 `frameId` 调用 `desktop_click` | 必须触发 `staleFrameRejected: true` 并回传新帧，拒绝盲点 |
| **RT-03** | AI 操控期间人类突然移动鼠标 `> 40px`（开启 `pauseOnUserMouseMove`） | 当前步骤立刻中止并返回 `pausedByUserMouse: true` |
| **RT-04** | 按下 `Ctrl+Shift+Alt+X` 或鼠标移至 `(0,0)` | 毫秒级熔断所有环境写租约并广播急停状态 |
| **RT-05** | 连续执行 30–50 步带图动作 | LLM 上下文活跃 `ImageContent` 恒定 `<= 3` 张，无协议错配报错，`desktop_recall_frame` 可随时调回任意历史帧 |
| **RT-06** | 并发派生环境超过 `maxConcurrentInstances` 预算 | 触发排队或预算拒绝错误，绝不失控拉起无限实例 |
