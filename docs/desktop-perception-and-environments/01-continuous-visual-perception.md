# 01 · 持续视觉感知与闭环控制详设

本文详细规定 `DesktopPerceptionService`、C# 原生驱动升级、多模态工具图片回传链路、动作-视觉反馈闭环、视觉短期记忆裁剪与完整 `desktop_*` 工具集规范。

---

## 一、`DesktopPerceptionService` 内部模块结构

所有实现收敛在 `packages/node-agent/src/desktop/` 目录：

```text
packages/node-agent/src/desktop/
├── perception-service.ts   # 按执行环境实例化的持续感知门面（observe / feedback / wait / recall）
├── capture-manager.ts      # 捕获调度：按任务状态动态调节采样策略与窗口校验
├── frame-buffer.ts         # 环状关键帧缓存（内存持图像字节 + 元数据分离 + LRU 淘汰）
├── frame-comparator.ts     # 32×18 分块差异聚合、变化矩形合并与噪声掩码（光标/时钟）
├── stability-detector.ts   # 动作后连续稳定帧状态机（首帧延迟 / 稳定帧数 / 超时判定）
├── coordinate-mapper.ts    # 帧图像像素 ↔ 局部放大裁剪 ↔ 窗口偏移 ↔ 多屏 DPI 物理坐标换算
├── window-tracker.ts       # 窗口句柄追踪、作用域校验与切窗检测
├── visual-tool-result.ts   # 构造 Pi 多模态 ToolResult（TextContent + ImageContent）
├── action-feedback.ts      # 动作前校验 → 执行 → 等变化与稳定 → 打包视觉回传的统一中间件
└── visual-history.ts       # 视觉短期记忆、操作历史摘要与 Pi transformContext 图片裁剪器
```

---

## 二、底层原生驱动升级（`packages/node-agent/src/desktop-driver.ts`）

基于现有常驻温热 PowerShell + 编译 C# `CalciteDesktopNative` 架构，第一阶段**无需引入 Sharp / OpenCV / 独立守护进程**，直接在 C# 内存层完成以下 6 项核心升级：

### 2.1 多屏混合 DPI 与精准窗口边界
- 启动时调用 `SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)`（降级 `SetProcessDPIAware()`），并暴露 `GetDpiForWindow(hWnd)` 计算真实 `displayScale`（`dpi / 96.0`）。
- 窗口矩形优先调用 `DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS)` 去除 Win10/11 约 7px 的不可见阴影边距，避免坐标整体偏斜。
- 全屏/多屏查询改用 `SystemInformation.VirtualScreen`，完整支持主屏左侧/上方的负坐标显示器。

### 2.2 严格窗口作用域捕获 + `PrintWindow` 优先防遮挡
- **修复隐私泄露缺陷**：当调用方指定了 `windowTitle` 或处于 `windowScope` 约束下时，若 `FindWindowByQuery` 返回 `IntPtr.Zero`，**直接返回 `window_not_found` 错误，严禁回退截主屏全屏**。
- **后台/非遮挡捕获**：捕获指定窗口时，优先调用 `PrintWindow(hWnd, hdc, PW_RENDERFULLCONTENT (0x00000002))`；若捕获结果为纯黑/空帧（部分硬件加速 DirectX/Vulkan 窗口）且窗口当前处于前台未遮挡，再按 `executionVisibility` 策略回退至 `Graphics.CopyFromScreen`。
- 每帧捕获同步返回 `{ bounds: { x, y, width, height }, displayScale, captureSource, window }`，彻底解决窗口局部坐标点击错位。

### 2.3 C# 内存级 32×18 差异与稳定检测（零高频 PNG-IPC 瓶颈）
- **核心优化**：绝不以 5–10 FPS 把完整 PNG 转 Base64 通过 stdout 管道传给 Node.js。
- 在 `CalciteDesktopNative` 内新增 `WaitForVisualStability` 原生方法：
  1. 在 C# 内存中用 `Bitmap.LockBits` 直接遍历像素，计算 **32×18 灰度块均值数组（576 字节）** 与快速内容哈希；单帧耗时约 2–5ms，零 PNG 编码；
  2. 对比相邻帧与基准帧的 32×18 块差值，自动屏蔽**鼠标指针所在邻域（±24px）**与**任务栏时钟区**；
  3. 当满足「连续 `stableFramesRequired` 帧（默认 3）变化占比 `< minChangeRatio`（默认 0.002）且持续 `>= minStableDurationMs`（默认 300ms）」或达到 `timeoutMs`（默认 3000ms）时，**仅对最终稳定帧执行一次 PNG/JPEG 编码**并连同 `changedRegions`、`changeRatio`、`stability`、`elapsedMs` 一次返回给 Node.js。
- 采样频率策略由 `CaptureManager` 动态下发参数控制：

| 任务阶段 | 本地内存采样间隔 | 是否触发模型推理 |
|---|---|---|
| 未执行任务 / 已结束 | 停止（0 FPS） | 否 |
| 常规观察 | 500ms（2 FPS） | 按需 |
| 动作执行后等待反馈 | 100–150ms（6–10 FPS） | 稳定后发送 1 帧关键帧 |
| 等待下载 / 编译 / 渲染 | 500–2000ms（0.5–2 FPS） | 仅发生显著变化或超时时发送 |
| 精细局部定位 | 100–200ms + `inspect_region` | 仅发送高清局部放大帧 |

### 2.4 局部高清观察（`CropRegion`）
- 新增原生操作 `captureRegion(windowTitle, x, y, width, height, zoom)`：
  - 基于原始高分辨率窗口/屏幕位图裁剪 `[x, y, width, height]`，再按 `zoom`（默认 `2`，上限 `3`）双线性/高清放大后返回；
  - `CoordinateMapper` 自动记录 `regionOf = { parentFrameId, cropRect, zoom }`，模型在放大图上返回的 `(rx, ry)` 可精确反算回真实屏幕绝对坐标：
    `screenX = parentBounds.x + cropRect.x + rx / zoom`
    `screenY = parentBounds.y + cropRect.y + ry / zoom`

### 2.5 UIA 控件无焦点直操（Control Patterns）
- 扩展 `GetUiTree`，同时探测每个控件支持的 UIA Pattern（`InvokePattern` / `ValuePattern` / `SelectionItemPattern` / `TogglePattern`），为每个控件分配帧内短引用 `e1, e2, ...`。
- 新增原生 `InvokeElement`：在支持 `InvokePattern` / `TogglePattern` / `ValuePattern` 的标准 Windows 软件上，允许直接通过 UIA 触发按钮或填值，**无需移动宿主鼠标、无需抢占焦点**；若目标控件不支持 Pattern（如自绘/游戏/Unity/Blender），则平滑降级到 `CoordinateMapper` 视觉坐标点击（并遵守 `executionVisibility` 策略）。

### 2.6 人为移动鼠标防干扰检测（衔接「设置 → 内置组件」）
- 驱动记录上一次由 AI 主动设置的指针坐标 `lastAgentCursorPos`；每次动作前检查 `GetCursorPos()`：若与 `lastAgentCursorPos` 距离超过阈值（如 `> 40px`）且启用了 `pauseOnUserMouseMove`，则立即暂停本步动作并返回 `{ ok: false, pausedByUserMouse: true }`，把控制权让还给人类用户。

---

## 三、让模型真正看到画面（Pi 1.10.0 多模态工具链路）

### 3.1 工具返回标准格式（`visual-tool-result.ts`）
所有返回画面的工具（`desktop_observe`、`desktop_screenshot`、`desktop_inspect_region`、`desktop_recall_frame` 以及带反馈的动作工具）统一使用：

```ts
return {
  content: [
    {
      type: "text" as const,
      text: JSON.stringify({
        ok: true,
        envId: frame.envId,
        frameId: frame.frameId,
        window: frame.window?.title,
        imageSize: { width: frame.image.width, height: frame.image.height },
        bounds: frame.bounds,
        displayScale: frame.displayScale,
        stability: frame.stability,
        visualChanged: feedback?.visualChanged,
        changedRegions: frame.changedRegions,
        elements: frame.elements,
      }),
    },
    {
      type: "image" as const,
      data: imageBase64,
      mimeType: frame.image.mimeType,
    },
  ],
  details: {
    envId: frame.envId,
    frameId: frame.frameId,
    artifactUri: frame.image.artifactUri,
    feedback,
  },
};
```

### 3.2 DeepSeek V4.1 Flash 链路校验策略
- 已核实 `pi-ai@1.10.0`：
  - `deepseek-flash` 模型定义包含 `input: ["text", "image"]` 与自动缩放配置；
  - `openai-completions.js` 自动把 `toolResult` 中的 `ImageContent` 拆成 `role: "tool"` + 紧随其后的 `role: "user"`（含 `image_url`）。
- **W1 实测兜底策略**：
  - 优先直接复用现有 `openai-completions` 链路做真实 API 冒烟测试；
  - 若实测发现 DeepSeek `chat/completions` 在开启 `thinking` 时拒绝 `tool -> user(image_url)` 或忽略图片，则检查/切换至 DeepSeek `/responses` 兼容接口，绝不盲目假设。

---

## 四、动作与视觉反馈闭环（`action-feedback.ts`）

每次动作工具调用（例如 `desktop_click({ frameId: "frame_102", x: 825, y: 430 })`）在框架内自动走完 7 步闭环：

```mermaid
flowchart TD
  A["1. 校验权限 / 急停 / 租约 / 人为动鼠"] --> B["2. 校验 frameId 是否属于当前 envId 且未过期"]
  B -- "窗口切换或帧已严重过期" --> C["拒绝盲点 · 返回最新观测帧让模型重判"]
  B -- "有效" --> D["3. CoordinateMapper 反算物理屏幕坐标"]
  D --> E["4. 执行键鼠 / UIA 动作"]
  E --> F["5. C# 内存级等待变化与稳定（WaitForVisualStability）"]
  F --> G["6. 生成 afterFrame + 落盘 Artifact + 写入 FrameBuffer & VisualHistory"]
  G --> H["7. 返回 ActionFeedbackResult + 最新画面 ImageContent"]
```

- **过期帧保护**：如果调用方传入了 `frameId`，而当前目标窗口句柄已变更、或窗口位置尺寸已改变超过 8px、或帧年龄超过配置阈值（默认 15s）且 `allowStaleFrame !== true`，框架拒绝盲目点击，直接返回 `staleFrameRejected: true` 并附带最新截图。

---

## 五、视觉短期记忆与 Pi 上下文图片裁剪（`visual-history.ts`）

仅清理本地 `FrameBuffer` 无法控制大模型上下文 Token 膨胀。采用**双层策略**：

| 记忆层 | 存储位置 | 保留策略 |
|---|---|---|
| **原始帧缓存** | `FrameBuffer`（内存环状缓存） | 最近 20 帧（含原始字节），支持秒级 `desktop_recall_frame` |
| **持久化证据** | `<workspace>/.calcite/desktop-shots/<envId>/` | 关键帧与异常帧落盘为 Artifact，供监督 Agent 与人工回放 |
| **操作历史轨迹** | `VisualHistory` | 全程保留结构化文本摘要（`frame_101 → click(825,430) → changedRegions[...] → frame_102`） |
| **LLM 活跃视觉工作记忆** | Pi `transformContext` 钩子 | **仅保留最新 3 张 `toolResult` 中的 `ImageContent`**；更早的 `toolResult` 图片替换为单行文本 `[Image pruned: frame_101 (1280x720, Notepad). Call desktop_recall_frame({ frameId: "frame_101" }) to re-inspect]` |

该裁剪严格保持每条 `assistant(toolCall)` 与 `toolResult` 的协议配对完整，使 50 步长任务的视觉 Token 恒定在 3 张图以内。

---

## 六、升级后的 `desktop_*` 完整工具目录

所有工具描述仍走 `resolveEffectiveToolAiPrompt`（双通道分离），并按预制件权限动态装载；日常默认仅暴露精简常用集（标 ★），避免工具列表挤占上下文。

| 分类 | 工具名 | 状态 | 默认精简集 | 功能摘要 |
|---|---|---|---|---|
| **感知** | `desktop_observe` | 新增 | ★ | 获取当前环境截图（真实图片）+ 窗口元数据 + 可选 UIA 控件摘要 |
| **感知** | `desktop_screenshot` | 升级 | — | 捕获指定窗口/环境截图并返回真实 `ImageContent`（严格禁止越界回退全屏） |
| **感知** | `desktop_list_windows` | 已有 | ★ | 列出可见窗口（支持 `windowScope` 过滤） |
| **感知** | `desktop_ui_tree` | 已有 | ★ | 获取目标窗口 UIA 控件树及可直操 Pattern |
| **感知** | `desktop_inspect_region` | 新增 | ★ | 对指定 `frameId` 的局部矩形区域做 2x/3x 高清放大观察 |
| **感知** | `desktop_compare` | 新增 | — | 比较两个 `frameId` 的变化区域与差异比例 |
| **感知** | `desktop_recall_frame` | 新增 | ★ | 从帧缓存/Artifact 回看历史 `frameId` 画面 |
| **动作** | `desktop_click` | 升级 | ★ | 基于 `frameId` 坐标换算点击，自动等稳定并返回最新画面 |
| **动作** | `desktop_click_element` | 新增 | ★ | 按 `frameId` + `elementId` 优先 UIA 控件直操，不支持时自动坐标降级 |
| **动作** | `desktop_type` | 升级 | ★ | 输入文本（支持 `elementId` `ValuePattern` 直填或剪贴板粘贴）并回传新图 |
| **动作** | `desktop_hotkey` | 升级 | ★ | 发送组合键并等稳定回传新图 |
| **动作** | `desktop_drag` | 升级 | — | 基于 `frameId` 拖拽并等稳定回传新图 |
| **动作** | `desktop_scroll` | 升级 | ★ | 滚轮滚动并等稳定回传新图 |
| **动作** | `desktop_focus_window` | 已有 | ★ | 切换聚焦窗口（受 `windowScope` 校验） |
| **动作** | `desktop_clipboard` | 已有 | — | 读写剪贴板 |
| **等待** | `desktop_wait_for_change` | 新增 | ★ | 本地高频采样等待画面产生有效变化并返回新图 |
| **等待** | `desktop_wait_for_stable` | 新增 | — | 等待动画/加载稳定并返回新图 |
| **等待** | `desktop_wait_for_element` | 新增 | — | 轮询 UIA 等待指定名称/类型控件出现 |
| **等待** | `desktop_wait_for_window` | 新增 | — | 等待指定标题/进程窗口出现 |
