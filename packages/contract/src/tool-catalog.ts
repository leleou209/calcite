/**
 * @calcite/contract —— 内置工具双通道注册表（Single Source of Truth）。
 *
 * 严格分离两套受众与生命周期完全不同的元数据：
 * 1. `annotation`（人类注释）：中/英文可读说明、风险等级、使用场景，仅用于 UI 展示，永不注入 LLM（0 Token）。
 * 2. `aiPrompt`（AI 提示词）：极简英文调用契约（触发条件、参数不变量、安全约束），专供模型 Tool Schema 使用。
 *
 * 解析优先级（从高到低）：
 *   单节点 `node.config.toolPromptOverrides[toolKey]`
 *   → 全局仓库 `toolMetadataOverrides[toolKey].aiPrompt`
 *   → 本文件内置 `aiPrompt`（或 MCP 远端原始 description）
 */
import type {
  DesktopControlSettings,
  ToolCategory,
  ToolHumanAnnotation,
  ToolMetadataOverride,
} from "./v2-types.ts";

export interface BuiltinToolCatalogItem {
  id: string;
  name: string;
  category: ToolCategory;
  /** 兼容旧版 UI/测试字段（等价于 annotation.summary）。 */
  description: string;
  /** 给人类看的注释（仅用于 UI 展示，永不发送给 LLM）。 */
  annotation: ToolHumanAnnotation;
  /** 专给 AI 模型看的精简英文调用提示词（支持在全局仓库与节点级单独覆写）。 */
  aiPrompt: string;
}

export const BROWSER_TOOL_IDS = [
  "browser_navigate",
  "browser_snapshot",
  "browser_screenshot",
  "browser_click",
  "browser_type",
  "browser_select",
  "browser_scroll",
  "browser_wait",
  "browser_eval",
] as const;

export type BrowserToolId = (typeof BROWSER_TOOL_IDS)[number];

export const DESKTOP_TOOL_IDS = [
  "desktop_observe",
  "desktop_list_windows",
  "desktop_ui_tree",
  "desktop_screenshot",
  "desktop_inspect_region",
  "desktop_compare",
  "desktop_recall_frame",
  "desktop_focus_window",
  "desktop_click",
  "desktop_click_element",
  "desktop_type",
  "desktop_hotkey",
  "desktop_scroll",
  "desktop_drag",
  "desktop_launch_app",
  "desktop_clipboard",
  "desktop_wait_for_change",
  "desktop_wait_for_stable",
  "desktop_wait_for_element",
  "desktop_wait_for_window",
] as const;

export type DesktopToolId = (typeof DESKTOP_TOOL_IDS)[number];

/** 全局知识图书馆渐进披露与高速操机工具集（Level 1 目录 → Level 2 章节 → Level 3 正文/高速执行 → 动态回写）。 */
export const KNOWLEDGE_LIBRARY_TOOL_IDS = [
  "kb_catalog",
  "kb_open_book",
  "kb_search",
  "kb_read_entry",
  "kb_record",
  "kb_click_anchor",
  "kb_run_recipe",
] as const;

export type KnowledgeLibraryToolId = (typeof KNOWLEDGE_LIBRARY_TOOL_IDS)[number];

/** 全局 Obsidian 式记忆知识仓库（Vault）工具集（L1 目录 → L2 检索/大纲 → L3 按需精读 → 动态回写）。 */
export const VAULT_TOOL_IDS = [
  "vault_tree",
  "vault_search",
  "vault_outline",
  "vault_read",
  "vault_write",
  "vault_append",
  "vault_kv_set",
] as const;

export type VaultToolId = (typeof VAULT_TOOL_IDS)[number];

export const DEFAULT_DESKTOP_CONTROL_SETTINGS: DesktopControlSettings = {
  enabled: false,
  defaultWindowScope: "",
  defaultMaxSteps: 30,
  captureEveryStep: true,
  killSwitchHint: "Ctrl+Shift+Alt+X 或将鼠标移至屏幕左上角 (0,0)",
};

export const BUILTIN_TOOL_CATALOG: readonly BuiltinToolCatalogItem[] = [
  // ── 文件读写与检索 ──
  {
    id: "read",
    name: "read · 读取文件",
    category: "file",
    description: "读取工作区或授权目录中的代码与文本文件",
    annotation: {
      summary: "读取工作区或授权目录中的代码与文本文件",
      summaryEn: "Read text or source files within the workspace or mounted directories",
      notes: "只读安全操作，适合代码分析、配置检查与文档阅读。",
      riskLevel: "readonly",
    },
    aiPrompt: "Read a file inside the workspace or authorized mount URI. Prefer line ranges for large files.",
  },
  {
    id: "write",
    name: "write · 写入文件",
    category: "file",
    description: "创建或覆盖工作区内的目标文件",
    annotation: {
      summary: "创建或覆盖工作区内的目标文件",
      summaryEn: "Create or overwrite a file in the workspace",
      notes: "会完整覆盖已有文件内容；若只需局部修改，建议优先使用 edit。",
      riskLevel: "write",
    },
    aiPrompt: "Create or overwrite a file inside the workspace. Use edit for targeted partial changes.",
  },
  {
    id: "edit",
    name: "edit · 精准替换",
    category: "file",
    description: "按上下文片段精准局部修改代码",
    annotation: {
      summary: "按上下文片段精准局部修改代码",
      summaryEn: "Apply exact snippet replacements to an existing file",
      notes: "要求匹配原文精确片段，降低整文件覆写出错风险。",
      riskLevel: "write",
    },
    aiPrompt: "Replace exact text snippets in an existing workspace file. Read surrounding lines first to ensure uniqueness.",
  },
  {
    id: "grep",
    name: "grep · 全文检索",
    category: "file",
    description: "正则/关键词高速搜索工作区源码",
    annotation: {
      summary: "正则/关键词高速搜索工作区源码",
      summaryEn: "Search workspace files by keyword or regular expression",
      notes: "只读安全操作，自动遵循工作区沙箱与忽略规则。",
      riskLevel: "readonly",
    },
    aiPrompt: "Search workspace files with regex or literal patterns. Narrow path/glob to minimize output noise.",
  },
  {
    id: "find",
    name: "find · 文件查找",
    category: "file",
    description: "按通配符列出目录与文件树",
    annotation: {
      summary: "按通配符列出目录与文件树",
      summaryEn: "Find files by glob pattern across workspace directories",
      notes: "只读安全操作，用于快速定位目录结构与文件名。",
      riskLevel: "readonly",
    },
    aiPrompt: "Find file paths matching a glob pattern inside the workspace.",
  },
  {
    id: "ls",
    name: "ls · 列目录",
    category: "file",
    description: "查看指定目录的条目清单",
    annotation: {
      summary: "查看指定目录的条目清单",
      summaryEn: "List direct entries of a directory",
      notes: "只读安全操作，仅列出目标目录当前层级的子项。",
      riskLevel: "readonly",
    },
    aiPrompt: "List direct files and subdirectories in a workspace directory.",
  },
  // ── 终端执行 ──
  {
    id: "bash",
    name: "bash · 终端命令",
    category: "exec",
    description: "在受控工作区内执行构建、单测与脚本命令",
    annotation: {
      summary: "在受控工作区内执行构建、单测与脚本命令",
      summaryEn: "Run shell commands for builds, tests, or scripts inside the workspace",
      notes: "具备命令执行权限，只读模式节点会自动剥离此工具。",
      riskLevel: "exec",
    },
    aiPrompt: "Execute a non-interactive shell command inside the workspace cwd. Keep commands bounded and check exit codes.",
  },
  // ── 办公文档 ──
  {
    id: "office_parse",
    name: "office_parse · 办公文档解析",
    category: "office",
    description: "自动提取 PDF / Word / PPT / Excel / CSV 的结构化文本与表格",
    annotation: {
      summary: "自动提取 PDF / Word / PPT / Excel / CSV 的结构化文本与表格",
      summaryEn: "Extract structured text and tables from PDF/Word/PPT/Excel/CSV",
      notes: "只读解析本地办公文档，支持工作区路径与 mount:// 挂载路径。",
      riskLevel: "readonly",
    },
    aiPrompt: "Parse a local PDF, DOCX, PPTX, XLSX, or CSV file into clean structured Markdown text and tables.",
  },
  // ── 人工协同 ──
  {
    id: "ask_human",
    name: "ask_human · 人工澄清",
    category: "human",
    description: "在关键分歧点暂停并向人类发起就地交互提问",
    annotation: {
      summary: "在关键分歧点暂停并向人类发起就地交互提问",
      summaryEn: "Pause execution and ask the human operator for confirmation or input",
      notes: "适用于登录/支付确认、关键业务分歧或需求补全场景。",
      riskLevel: "readonly",
    },
    aiPrompt: "Pause and request human decision or confirmation when blocked by ambiguity, login, payment, or destructive actions.",
  },
  // ── 图流程契约工具 ──
  {
    id: "submit_plan",
    name: "submit_plan · 提交规划",
    category: "graph",
    description: "规划师提交结构化任务清单与验收条款",
    annotation: {
      summary: "规划师提交结构化任务清单与验收条款",
      summaryEn: "Submit structured task plan and acceptance items",
      notes: "供规划类节点输出结构化清单，确保下游稳定消费。",
      riskLevel: "readonly",
    },
    aiPrompt: "Submit the structured executable task list required by this node's output contract.",
  },
  {
    id: "judge_decision",
    name: "judge_decision · 质检裁决",
    category: "graph",
    description: "质检员输出 PASS / REJECT 与可执行修复意见",
    annotation: {
      summary: "质检员输出 PASS / REJECT 与可执行修复意见",
      summaryEn: "Emit structured PASS/REJECT/ROUTE verdict with evidence",
      notes: "供验收/对比台/路由节点驱动条件分支或打回重做。",
      riskLevel: "readonly",
    },
    aiPrompt: "Submit the structured PASS/REJECT/ROUTE verdict with concise evidence and actionable rework instructions if rejecting.",
  },
  // ── 内置浏览器控制（Electron 内嵌 WebView）──
  {
    id: "browser_navigate",
    name: "browser_navigate · 浏览器跳转",
    category: "browser",
    description: "在内置浏览器面板中打开指定网址并等待加载完成",
    annotation: {
      summary: "在内置浏览器面板中打开指定网址并等待加载完成",
      summaryEn: "Navigate the embedded live browser panel to a target URL",
      notes: "受节点域名白名单/黑名单约束；在桌面端会实时呈现在右侧内置浏览器面板，用户可随时接管。",
      riskLevel: "browser",
    },
    aiPrompt: "Navigate the embedded browser to an http/https URL and wait for page load. Respect node domain allow/block lists.",
  },
  {
    id: "browser_snapshot",
    name: "browser_snapshot · 页面结构快照",
    category: "browser",
    description: "提取当前网页的精简正文 Markdown 与带编号的可交互元素清单",
    annotation: {
      summary: "提取当前网页的精简正文 Markdown 与带编号的可交互元素清单",
      summaryEn: "Extract clean page Markdown and numbered interactive DOM elements",
      notes: "优先用此工具感知页面（比纯截图更精准且极省 Token），再根据元素编号调用 click/type。",
      riskLevel: "readonly",
    },
    aiPrompt: "Capture clean page text (Markdown) and numbered interactive elements [ref] from the embedded browser. Call this before clicking or typing.",
  },
  {
    id: "browser_screenshot",
    name: "browser_screenshot · 网页截屏",
    category: "browser",
    description: "截取当前内置浏览器页面画面并保存为图片产物",
    annotation: {
      summary: "截取当前内置浏览器页面画面并保存为图片产物",
      summaryEn: "Capture a PNG screenshot of the embedded browser page as an image artifact",
      notes: "截图会自动落盘到工作区并作为图片产物透传给下游视觉分析或验收节点。",
      riskLevel: "readonly",
    },
    aiPrompt: "Capture a PNG screenshot of the current embedded browser view and attach it as an image artifact.",
  },
  {
    id: "browser_click",
    name: "browser_click · 点击网页元素",
    category: "browser",
    description: "按快照编号（ref）、CSS 选择器或文本点击网页按钮/链接",
    annotation: {
      summary: "按快照编号（ref）、CSS 选择器或文本点击网页按钮/链接",
      summaryEn: "Click a page element by snapshot ref, CSS selector, or visible text",
      notes: "推荐传入 browser_snapshot 返回的数字 ref；开启敏感确认后，支付/提交类操作会先提醒人工确认。",
      riskLevel: "browser",
    },
    aiPrompt: "Click an element in the embedded browser using snapshot ref (preferred), CSS selector, or text. Re-snapshot after navigation.",
  },
  {
    id: "browser_type",
    name: "browser_type · 网页输入文本",
    category: "browser",
    description: "向网页输入框填写内容并可选自动回车提交",
    annotation: {
      summary: "向网页输入框填写内容并可选自动回车提交",
      summaryEn: "Type text into an input/textarea by ref or selector",
      notes: "支持先清空再输入（clear=true）以及输入后自动按 Enter。",
      riskLevel: "browser",
    },
    aiPrompt: "Type text into a form input/textarea in the embedded browser by ref or selector. Set clear=true to replace existing text.",
  },
  {
    id: "browser_select",
    name: "browser_select · 下拉框选择",
    category: "browser",
    description: "在网页下拉选择器中选中指定值",
    annotation: {
      summary: "在网页下拉选择器中选中指定值",
      summaryEn: "Select an option value in a <select> dropdown",
      notes: "按 ref 或 CSS 选择器定位下拉框并触发 change 事件。",
      riskLevel: "browser",
    },
    aiPrompt: "Select an option by value or visible label in a <select> element by ref or selector.",
  },
  {
    id: "browser_scroll",
    name: "browser_scroll · 滚动网页",
    category: "browser",
    description: "向上、向下或跳转至网页顶部/底部以加载更多内容",
    annotation: {
      summary: "向上、向下或跳转至网页顶部/底部以加载更多内容",
      summaryEn: "Scroll the browser viewport up, down, top, or bottom",
      notes: "长列表或懒加载页面滚动后再调用 browser_snapshot 获取新元素。",
      riskLevel: "browser",
    },
    aiPrompt: "Scroll the embedded browser page (up/down/top/bottom) and optionally a specific element ref.",
  },
  {
    id: "browser_wait",
    name: "browser_wait · 等待网页就绪",
    category: "browser",
    description: "等待指定毫秒、CSS 选择器出现或目标文本渲染完成",
    annotation: {
      summary: "等待指定毫秒、CSS 选择器出现或目标文本渲染完成",
      summaryEn: "Wait for a duration, CSS selector, or visible text in the browser",
      notes: "适用于异步加载、筛选刷新与 SPA 路由切换场景。",
      riskLevel: "readonly",
    },
    aiPrompt: "Wait for a CSS selector, text substring, or bounded milliseconds in the embedded browser before next action.",
  },
  {
    id: "browser_eval",
    name: "browser_eval · 执行页面只读脚本",
    category: "browser",
    description: "在当前网页上下文运行 JS 表达式提取结构化 JSON 数据",
    annotation: {
      summary: "在当前网页上下文运行 JS 表达式提取结构化 JSON 数据",
      summaryEn: "Evaluate a JS expression in the embedded page to extract structured data",
      notes: "建议仅用于数据提取（表格/列表/元信息），避免破坏页面状态。",
      riskLevel: "browser",
    },
    aiPrompt: "Evaluate a concise JavaScript expression in the embedded browser page and return JSON-serializable data.",
  },
  // ── 内置电脑控制（Windows Win32 + UI Automation + 持续视觉感知闭环）──
  {
    id: "desktop_observe",
    name: "desktop_observe · 持续视觉观测",
    category: "desktop",
    description: "获取当前执行环境的真实视觉截图、窗口坐标元数据与可选 UIA 交互控件摘要",
    annotation: {
      summary: "获取当前执行环境的真实视觉截图、窗口坐标元数据与可选 UIA 交互控件摘要",
      summaryEn: "Observe current environment with live multimodal image, bounds, and optional UI elements",
      notes: "多模态视觉感知入口：返回 frameId 与真实图像，后续点击/放大均基于该 frameId 精准换算坐标。",
      riskLevel: "readonly",
    },
    aiPrompt: "Observe the target desktop window or environment and return a live image, frameId, bounds, stability, and optional UI elements.",
  },
  {
    id: "desktop_list_windows",
    name: "desktop_list_windows · 列出桌面窗口",
    category: "desktop",
    description: "枚举当前桌面可见窗口的标题、进程名、坐标尺寸与焦点状态",
    annotation: {
      summary: "枚举当前桌面可见窗口的标题、进程名、坐标尺寸与焦点状态",
      summaryEn: "List visible desktop windows with process name, title, and bounds",
      notes: "只读感知；在操作任何桌面应用前先列出窗口以确认目标与作用域锁。",
      riskLevel: "readonly",
    },
    aiPrompt: "List visible desktop windows (title, processName, pid, bounds, isForeground). Call before focusing or clicking desktop apps.",
  },
  {
    id: "desktop_ui_tree",
    name: "desktop_ui_tree · 读取窗口控件树",
    category: "desktop",
    description: "通过 Windows UI Automation 提取目标窗口的按钮/输入框等控件坐标",
    annotation: {
      summary: "通过 Windows UI Automation 提取目标窗口的按钮/输入框等控件坐标",
      summaryEn: "Inspect Windows UI Automation accessibility tree of the target window",
      notes: "优先于纯视觉盲点：可直接获得精确按钮名称、AutomationId 与中心坐标，大幅提升点击准确率并省 Token。",
      riskLevel: "readonly",
    },
    aiPrompt: "Inspect the Windows UI Automation element tree of the foreground or named window to get exact control names and bounding boxes.",
  },
  {
    id: "desktop_screenshot",
    name: "desktop_screenshot · 桌面/窗口截屏",
    category: "desktop",
    description: "截取指定应用窗口或环境的 PNG 画面并直接返回给模型看图",
    annotation: {
      summary: "截取指定应用窗口或环境的 PNG 画面并直接返回给模型看图",
      summaryEn: "Capture a PNG screenshot of a target window or environment as multimodal image content",
      notes: "严格遵守窗口作用域锁，找不到目标窗口时拒绝退回全屏。",
      riskLevel: "readonly",
    },
    aiPrompt: "Capture a PNG screenshot of a named window or current environment and return both frame metadata and live image.",
  },
  {
    id: "desktop_inspect_region",
    name: "desktop_inspect_region · 局部高清放大观察",
    category: "desktop",
    description: "对指定历史帧的局部矩形区域做 2x–3x 放大观察细节",
    annotation: {
      summary: "对指定历史帧的局部矩形区域做 2x–3x 放大观察细节",
      summaryEn: "Zoom into a rectangular region of a captured frame at 2x-3x resolution",
      notes: "适用于阅读 Blender/Unity 细节面板、微小文字或复杂按钮，新帧仍支持精确坐标点击。",
      riskLevel: "readonly",
    },
    aiPrompt: "Crop and zoom a region (x, y, width, height, zoom) of an existing frameId and return a high-detail image.",
  },
  {
    id: "desktop_compare",
    name: "desktop_compare · 比较两帧画面差异",
    category: "desktop",
    description: "计算两个 frameId 之间的变化区域、变化比例与切窗状态",
    annotation: {
      summary: "计算两个 frameId 之间的变化区域、变化比例与切窗状态",
      summaryEn: "Compare two captured frames and report changed regions and diff ratio",
      notes: "本地 32x18 分块比对，零额外视觉 Token 消耗。",
      riskLevel: "readonly",
    },
    aiPrompt: "Compare two frameIds locally and return visual diff ratio, changed regions, and window change status.",
  },
  {
    id: "desktop_recall_frame",
    name: "desktop_recall_frame · 回看历史视觉帧",
    category: "desktop",
    description: "从帧缓存或工作区留档重新调出指定 frameId 的历史画面",
    annotation: {
      summary: "从帧缓存或工作区留档重新调出指定 frameId 的历史画面",
      summaryEn: "Recall a previous visual frame by frameId from buffer or workspace artifacts",
      notes: "配合视觉短期记忆裁剪使用，需要对比早先步骤时按需回看。",
      riskLevel: "readonly",
    },
    aiPrompt: "Recall a previously captured frameId from the frame buffer or workspace artifacts and return its image.",
  },
  {
    id: "desktop_focus_window",
    name: "desktop_focus_window · 切换窗口焦点",
    category: "desktop",
    description: "将匹配标题或进程名的桌面窗口置顶并还原激活",
    annotation: {
      summary: "将匹配标题或进程名的桌面窗口置顶并还原激活",
      summaryEn: "Restore and bring a matching desktop window to the foreground",
      notes: "受节点窗口作用域锁约束，无法切到作用域之外的窗口。",
      riskLevel: "system",
    },
    aiPrompt: "Focus and bring a window matching title/process query to the foreground. Must satisfy windowScope if configured.",
  },
  {
    id: "desktop_click",
    name: "desktop_click · 桌面鼠标点击",
    category: "desktop",
    description: "按 frameId 图像坐标或屏幕坐标点击并自动等待稳定回传新画面",
    annotation: {
      summary: "按 frameId 图像坐标或屏幕坐标点击并自动等待稳定回传新画面",
      summaryEn: "Click at frame-relative or screen coordinates with automatic visual feedback",
      notes: "系统高危动作：自动处理窗口偏移、DPI 与局部放大换算；受窗口作用域锁、人为动鼠暂停与急停保护。",
      riskLevel: "system",
    },
    aiPrompt: "Click at (x, y) mapped via frameId (or screen coords), wait for visual stability, and return the updated image.",
  },
  {
    id: "desktop_click_element",
    name: "desktop_click_element · 控件精准点击",
    category: "desktop",
    description: "通过 frameId 与 elementId 优先调用 UIA 控件模式触发，不支持时自动坐标点击",
    annotation: {
      summary: "通过 frameId 与 elementId 优先调用 UIA 控件模式触发，不支持时自动坐标点击",
      summaryEn: "Invoke a UI element by frameId and elementId via UIA patterns or coordinate fallback",
      notes: "标准 Windows 软件优先走无焦点后台 UIA InvokePattern，不抢占用户鼠标。",
      riskLevel: "system",
    },
    aiPrompt: "Click or invoke a UI element by frameId and elementId using UIA patterns when supported, then return updated image.",
  },
  {
    id: "desktop_type",
    name: "desktop_type · 桌面键入文本",
    category: "desktop",
    description: "向当前聚焦控件输入文本（支持中英文剪贴板安全粘贴）",
    annotation: {
      summary: "向当前聚焦控件输入文本（支持中英文剪贴板安全粘贴）",
      summaryEn: "Type Unicode text into the focused desktop control",
      notes: "系统高危动作：会校验当前前景窗口是否处于窗口作用域锁内。",
      riskLevel: "system",
    },
    aiPrompt: "Type text into the currently focused desktop control. Ensure the target input is focused and within windowScope.",
  },
  {
    id: "desktop_hotkey",
    name: "desktop_hotkey · 发送快捷键组合",
    category: "desktop",
    description: "向当前窗口发送组合键（如 Ctrl+S、Ctrl+C、Enter、Alt+F4）",
    annotation: {
      summary: "向当前窗口发送组合键（如 Ctrl+S、Ctrl+C、Enter、Alt+F4）",
      summaryEn: "Send a keyboard shortcut chord to the active window",
      notes: "系统高危动作：受窗口作用域锁与急停开关保护。",
      riskLevel: "system",
    },
    aiPrompt: "Send a keyboard chord such as ['ctrl','s'] or ['enter'] to the active window within windowScope.",
  },
  {
    id: "desktop_scroll",
    name: "desktop_scroll · 桌面滚轮滚动",
    category: "desktop",
    description: "在当前或指定坐标位置滚动鼠标滚轮",
    annotation: {
      summary: "在当前或指定坐标位置滚动鼠标滚轮",
      summaryEn: "Scroll the mouse wheel at the current or given screen position",
      notes: "正数向上滚，负数向下滚。",
      riskLevel: "system",
    },
    aiPrompt: "Scroll the mouse wheel (positive=up, negative=down), optionally moving to (x, y) first.",
  },
  {
    id: "desktop_drag",
    name: "desktop_drag · 桌面鼠标拖拽",
    category: "desktop",
    description: "按住左键从起点坐标平滑拖动到终点坐标",
    annotation: {
      summary: "按住左键从起点坐标平滑拖动到终点坐标",
      summaryEn: "Drag with the left mouse button from (fromX, fromY) to (toX, toY)",
      notes: "系统高危动作：适用于滑块、列表排序、窗口拖动等场景。",
      riskLevel: "system",
    },
    aiPrompt: "Drag with the left mouse button from (fromX, fromY) to (toX, toY).",
  },
  {
    id: "desktop_launch_app",
    name: "desktop_launch_app · 启动本地应用",
    category: "desktop",
    description: "按可执行路径或应用名称启动本地桌面程序（需节点显式允许）",
    annotation: {
      summary: "按可执行路径或应用名称启动本地桌面程序（需节点显式允许）",
      summaryEn: "Launch a local desktop application (requires allowLaunchApp=true)",
      notes: "默认禁止；仅在节点护栏中开启「允许启动应用」后才可调用。",
      riskLevel: "system",
    },
    aiPrompt: "Launch a local desktop application by executable name/path. Requires node desktop.allowLaunchApp=true.",
  },
  {
    id: "desktop_clipboard",
    name: "desktop_clipboard · 读写系统剪贴板",
    category: "desktop",
    description: "读取或写入系统纯文本剪贴板，便于跨应用交换数据",
    annotation: {
      summary: "读取或写入系统纯文本剪贴板，便于跨应用交换数据",
      summaryEn: "Read or write plain text from/to the OS clipboard",
      notes: "受桌面控制总开关保护。",
      riskLevel: "system",
    },
    aiPrompt: "Read or write plain text on the system clipboard (action='read' or 'write').",
  },
  {
    id: "desktop_wait_for_change",
    name: "desktop_wait_for_change · 等待画面变化",
    category: "desktop",
    description: "本地高频监测直到目标窗口画面发生显著变化并趋于稳定后回传新图",
    annotation: {
      summary: "本地高频监测直到目标窗口画面发生显著变化并趋于稳定后回传新图",
      summaryEn: "Wait locally until the target visual frame changes and stabilizes",
      notes: "适用于等待弹窗出现、页面切换或耗时操作产生结果，不浪费大模型轮询成本。",
      riskLevel: "readonly",
    },
    aiPrompt: "Wait locally until the observed window changes meaningfully from baselineFrameId and stabilizes, returning the new image.",
  },
  {
    id: "desktop_wait_for_stable",
    name: "desktop_wait_for_stable · 等待界面稳定",
    category: "desktop",
    description: "等待正在加载或播放过渡动画的界面连续稳定后回传清晰画面",
    annotation: {
      summary: "等待正在加载或播放过渡动画的界面连续稳定后回传清晰画面",
      summaryEn: "Wait until ongoing UI animations or loading settle into a stable frame",
      notes: "本地内存级检测，连续稳定后一次回传关键帧。",
      riskLevel: "readonly",
    },
    aiPrompt: "Wait until the target window stops changing for the required stability window and return the settled image.",
  },
  {
    id: "desktop_wait_for_element",
    name: "desktop_wait_for_element · 等待控件出现",
    category: "desktop",
    description: "轮询 UI Automation 控件树直到匹配名称或 AutomationId 的控件出现",
    annotation: {
      summary: "轮询 UI Automation 控件树直到匹配名称或 AutomationId 的控件出现",
      summaryEn: "Poll UI Automation tree until a matching control appears",
      notes: "适合等待按钮可点击或对话框控件渲染完毕。",
      riskLevel: "readonly",
    },
    aiPrompt: "Wait until a UI Automation element matching query appears in the target window, then return the observed image.",
  },
  {
    id: "desktop_wait_for_window",
    name: "desktop_wait_for_window · 等待窗口出现",
    category: "desktop",
    description: "轮询窗口列表直到匹配标题或进程名的目标窗口出现",
    annotation: {
      summary: "轮询窗口列表直到匹配标题或进程名的目标窗口出现",
      summaryEn: "Poll visible windows until a window matching title or process appears",
      notes: "适合等待应用启动或新子窗口弹出（受 windowScope 约束）。",
      riskLevel: "readonly",
    },
    aiPrompt: "Wait until a visible window matching query appears within windowScope, then return its window info and image.",
  },
  // ── 全局知识图书馆（渐进披露 + 高速软件控制） ──
  {
    id: "kb_catalog",
    name: "kb_catalog · 查看全局知识书目",
    category: "knowledge",
    description: "列出全局知识图书馆的总书目（仅含书名、适用软件与条目统计，不展开全文）",
    annotation: {
      summary: "查看全局知识图书馆书目（Level 1 渐进披露）",
      summaryEn: "List global knowledge library books (Level 1 catalog)",
      notes: "极省 Token，先找书再翻目录。",
      riskLevel: "readonly",
    },
    aiPrompt: "Level-1 catalog of the Global Knowledge Library. List books (titles, appProcess, counts) before opening any book.",
  },
  {
    id: "kb_open_book",
    name: "kb_open_book · 翻看知识书目录",
    category: "knowledge",
    description: "打开指定知识书，返回 L1 界面锚点 / L2 动作配方 / L3 经验规则的紧凑目录索引",
    annotation: {
      summary: "打开某本知识书的章节索引（Level 2 渐进披露）",
      summaryEn: "Open a book table of contents (Level 2 TOC)",
      notes: "可按 windowTitle 过滤当前界面相关的锚点与配方。",
      riskLevel: "readonly",
    },
    aiPrompt: "Level-2 table of contents for one book. Returns compact keys, titles, window patterns, and success rates without full bodies.",
  },
  {
    id: "kb_search",
    name: "kb_search · 跨书检索索引",
    category: "knowledge",
    description: "按关键词或进程名跨全部全局知识书检索匹配的锚点、配方与经验指针",
    annotation: {
      summary: "跨全局知识库检索紧凑索引指针",
      summaryEn: "Search across all global knowledge books for compact entry pointers",
      notes: "返回轻量索引，需要详情时再调用 kb_read_entry。",
      riskLevel: "readonly",
    },
    aiPrompt: "Search across global knowledge books by keyword or appProcess. Returns compact index hits; fetch full details via kb_read_entry.",
  },
  {
    id: "kb_read_entry",
    name: "kb_read_entry · 读取条目正文",
    category: "knowledge",
    description: "按 ID 或语义 key 精准读取指定锚点坐标、动作配方步骤或经验全文",
    annotation: {
      summary: "按需读取具体条目正文（Level 3 渐进披露）",
      summaryEn: "Read full details of specific anchor, recipe, or rule entries (Level 3)",
      notes: "只读需要的条目，保持上下文轻盈。",
      riskLevel: "readonly",
    },
    aiPrompt: "Level-3 read exact anchor specs, recipe step sequences, or full rule content by bookId and idsOrKeys.",
  },
  {
    id: "kb_record",
    name: "kb_record · 动态记录与校准知识",
    category: "knowledge",
    description: "免审批直接新增或按 key 原地校准全局知识书、界面锚点、高速配方与经验规则",
    annotation: {
      summary: "动态写入或原地校准全局知识条目（免审批）",
      summaryEn: "Dynamically record or recalibrate a book, UI anchor, recipe, or rule in the global library",
      notes: "相同 key 会原地覆盖校准并递增版本号，不会产生重复垃圾。",
      riskLevel: "write",
    },
    aiPrompt: "Dynamically upsert a book, UI anchor (UIA + normalized rx/ry), action recipe, or experience rule in the global library. Same key updates in place.",
  },
  {
    id: "kb_click_anchor",
    name: "kb_click_anchor · 高速锚点点击",
    category: "knowledge",
    description: "直接复用知识库 L1 控件锚点（优先 UIA 语义定位，自动降级窗口归一化坐标）毫秒级精准点击",
    annotation: {
      summary: "按知识库 L1 锚点高速点击软件控件（免视觉往返）",
      summaryEn: "High-speed deterministic click using a recorded L1 UI anchor (UIA first, then normalized window ratio)",
      notes: "自动适应窗口移动与缩放，并自动记录命中率；失败时返回诊断信息便于视觉兜底并校准。",
      riskLevel: "write",
    },
    aiPrompt: "Execute a high-speed click on a recorded L1 UI anchor (UIA match first, then normalized rx/ry window coordinates). Auto-updates success stats.",
  },
  {
    id: "kb_run_recipe",
    name: "kb_run_recipe · 高速执行操作配方",
    category: "knowledge",
    description: "单次确定性批量执行知识库 L2 多步操机配方（快捷键 + 锚点点击 + 输入 + 验真）",
    annotation: {
      summary: "单次高速执行多步软件控制配方（L2 宏）",
      summaryEn: "Execute a multi-step L2 software control recipe deterministically in one call",
      notes: "大幅降低视觉大模型调用次数；遇界面变化导致步骤失败时立即停在失败步并回报，方便视觉自愈与更新配方。",
      riskLevel: "write",
    },
    aiPrompt: "Run a multi-step L2 action recipe (focus, hotkeys, anchor clicks, typing, verification) in one fast call. Returns step telemetry and auto-records stats.",
  },
  // ── 全局记忆知识仓库（Obsidian 式多格式 Vault：md / csv / txt / kv）──
  {
    id: "vault_tree",
    name: "vault_tree · 仓库目录树（L1）",
    category: "vault",
    description: "浏览全局记忆知识仓库的目录树、文件格式（md/csv/txt/kv）、标签与热度摘要（不含全文）",
    annotation: {
      summary: "浏览全局记忆仓库 L1 目录树与标签索引",
      summaryEn: "Browse Level-1 folder tree, file formats (md/csv/txt/kv), tags, and summaries in the Global Vault",
      notes: "渐进披露第一步：零正文开销快速定位已有全局记忆、方法与手册。",
      riskLevel: "readonly",
    },
    aiPrompt: "Level-1 browse the Global Memory & Knowledge Vault folder tree (md, csv, txt, kv files with titles, tags, and hit counts, without full contents).",
  },
  {
    id: "vault_search",
    name: "vault_search · 跨仓库全文检索（L2）",
    category: "vault",
    description: "按关键词、标签、目录或格式（md/csv/txt/kv）检索全局仓库，返回精简命中片段与路径",
    annotation: {
      summary: "跨格式检索全局记忆与知识仓库（L2 索引）",
      summaryEn: "Search across all md, csv, txt, and kv files in the Global Vault by keyword, tag, or format",
      notes: "支持按标签与格式过滤，命中后再用 vault_read 按需读全文或切片。",
      riskLevel: "readonly",
    },
    aiPrompt: "Level-2 search across the Global Vault (md/csv/txt/kv) returning compact matched snippets, line numbers, or KV keys.",
  },
  {
    id: "vault_outline",
    name: "vault_outline · 笔记大纲与双链（L2）",
    category: "vault",
    description: "查看单个文件的结构大纲（MD 标题与反链 / CSV 表头 / KV 键名清单 / TXT 预览）",
    annotation: {
      summary: "查看仓库文件的 L2 结构大纲与双向链接关系",
      summaryEn: "Inspect Level-2 outline (headings, backlinks, CSV headers, or KV key index) before reading full text",
      notes: "类似 Obsidian 大纲与反向链接面板，适合长文档按章节精准读取。",
      riskLevel: "readonly",
    },
    aiPrompt: "Level-2 inspect a Vault file's structure (Markdown headings + [[wikilinks]] + backlinks, CSV columns, KV keys, or TXT preview).",
  },
  {
    id: "vault_read",
    name: "vault_read · 读取仓库文件（L3）",
    category: "vault",
    description: "按需读取全局仓库中指定 md/csv/txt/kv 文件全文、指定章节、行区间或指定 KV 键",
    annotation: {
      summary: "按需读取仓库文件全文或精准切片（L3）",
      summaryEn: "Level-3 read a Vault file (full content, Markdown section, line slice, or specific KV keys)",
      notes: "每次读取自动累计命中热度，供总览高频排行统计。",
      riskLevel: "readonly",
    },
    aiPrompt: "Level-3 read a Vault file (md/csv/txt/kv). Supports optional section heading, line range, or KV key filtering. Auto-tracks usage hits.",
  },
  {
    id: "vault_write",
    name: "vault_write · 写入/新建记忆文件",
    category: "vault",
    description: "免审批在全局仓库新建或覆写 md/csv/txt/kv 文件，自动留存历史修订快照支持回滚",
    annotation: {
      summary: "免审批新建或更新全局记忆/方法文件（自动留痕）",
      summaryEn: "Create or update any md/csv/txt/kv file in the Global Vault (no approval needed, auto-saves revision snapshot)",
      notes: "内容不限，可用 [[文件名]] 建立双向链接；覆写前自动保存上一版本供一键回滚。",
      riskLevel: "write",
    },
    aiPrompt: "Create or overwrite a global memory/method file (md, csv, txt, or kv) in the Vault with zero approval. Use [[wikilinks]] and #tags to organize. Automatically saves revision history.",
  },
  {
    id: "vault_append",
    name: "vault_append · 追加记忆/日志/表格行",
    category: "vault",
    description: "向全局仓库的 md（可指定章节）、txt 或 csv 文件无损追加新记录，避免重写整文件",
    annotation: {
      summary: "向 md/txt/csv 文件快速追加新记忆或数据行",
      summaryEn: "Append a memory entry, Markdown section item, plain text line, or CSV row without rewriting the whole file",
      notes: "最适合持续累积新经验、踩坑记录和批次台账行。",
      riskLevel: "write",
    },
    aiPrompt: "Append a new memory/method note (optionally under a Markdown ## section), text line, or CSV row to an existing or new Vault file.",
  },
  {
    id: "vault_kv_set",
    name: "vault_kv_set · 读写全局键值（KV）",
    category: "vault",
    description: "对全局仓库中任意 .kv.json 文件原子写入、更新或删除指定键值对（适合偏好/映射/配置）",
    annotation: {
      summary: "原子读写全局 KV 存储中的指定键值对",
      summaryEn: "Atomically upsert or delete key-value entries inside a Vault .kv.json store",
      notes: "传入 null 即可删除对应键；比整文件重写更安全高效。",
      riskLevel: "write",
    },
    aiPrompt: "Atomically set, update, or delete (value=null) key-value entries in a Vault .kv.json file (great for global preferences, mappings, shortcuts, and structured memories).",
  },
];

const BUILTIN_TOOL_MAP = new Map<string, BuiltinToolCatalogItem>(
  BUILTIN_TOOL_CATALOG.map((item) => [item.id, item]),
);

export function getBuiltinToolCatalogItem(toolId: string): BuiltinToolCatalogItem | undefined {
  return BUILTIN_TOOL_MAP.get(toolId);
}

/**
 * 解析最终注入 LLM 的工具提示词（绝不混入人类注释 humanNote / annotation）。
 * 优先级：节点级覆写 > 全局工具仓库覆写 > 内置 aiPrompt / 远端原始 description。
 */
export function resolveEffectiveToolAiPrompt(params: {
  toolKey: string;
  defaultPrompt: string;
  globalOverrides?: Record<string, ToolMetadataOverride>;
  nodeOverrides?: Record<string, string>;
}): string {
  const nodeOverride = params.nodeOverrides?.[params.toolKey]?.trim();
  if (nodeOverride) return nodeOverride;
  const globalOverride = params.globalOverrides?.[params.toolKey]?.aiPrompt?.trim();
  if (globalOverride) return globalOverride;
  const builtinDefault = BUILTIN_TOOL_MAP.get(params.toolKey)?.aiPrompt?.trim();
  if (builtinDefault) return builtinDefault;
  return params.defaultPrompt.trim();
}

/** 粗略估算给 AI 的提示词 Token 消耗（仅用于 UI 提示，不参与计费）。 */
export function estimatePromptTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii * 1.5));
}
