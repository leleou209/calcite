/**
 * Calcite 前端零依赖国际化语言包与预制件双语本地化模块。
 *
 * 设计原则：
 * 1. 底层节点库 / 图元契约保持精炼英文（`canonical.nameEn` / `canonical.descriptionEn`）供 AI 省 Token 读取；
 * 2. UI 展示层支持 `zh-CN`（默认）与 `en-US` 无缝实时切换，跨标签与桌面偏好持久化；
 * 3. 用户自定义工作区预制件（`ws:*`）在任意语言下原样保留用户输入的名称与说明。
 */
import { useCallback, useEffect, useState } from "react";
import type { NodeClassId, Prefab } from "../types.ts";
import { writeDesktopPref } from "./desktop-bridge.ts";
import { W29_NODE_CLASS_EN, W29_NODE_CLASS_KEYS, W29_NODE_CLASS_ZH } from "./persistent-app-meta.ts";

export type LocaleId = "zh-CN" | "en-US";
export const DEFAULT_LOCALE: LocaleId = "zh-CN";
export const CALCITE_LOCALE_CHANGED_EVENT = "calcite:locale-changed";
const LOCALE_STORAGE_KEY = "calcite.locale.v1";

export interface LocaleOption {
  id: LocaleId;
  label: string;
  nativeLabel: string;
  description: string;
}

export const LOCALE_OPTIONS: readonly LocaleOption[] = Object.freeze([
  {
    id: "zh-CN",
    label: "简体中文",
    nativeLabel: "简体中文",
    description: "中文界面语言包（底层节点库仍以精炼英文供 AI 省 Token 读取）",
  },
  {
    id: "en-US",
    label: "English",
    nativeLabel: "English",
    description: "Canonical English UI & node catalog (zero translation layer)",
  },
]);

const ZH_CN_MESSAGES = Object.freeze({
  // Topbar 5 primary spaces
  "nav.canvas": "画布",
  "nav.graphs": "产线与版本",
  "nav.factory": "预制件工厂",
  "nav.runRoom": "运行室",
  "nav.settings": "设置",

  // Topbar controls & actions
  "topbar.resources": "资源",
  "topbar.assistant": "AI 助手",
  "topbar.governance": "治理",
  "topbar.save": "保存版本",
  "topbar.dirtySave": "有改动 · 保存版本",
  "topbar.saving": "保存中…",
  "topbar.saved": "已保存",
  "topbar.run": "运行",
  "topbar.running": "运行中",
  "topbar.switchWorkspace": "切换项目",
  "topbar.brandName": "方解石",
  "topbar.brandTitle": "方解石 · Calcite",
  "topbar.noProject": "未选择项目",
  "topbar.selectProject": "选择项目目录",
  "topbar.switchGraph": "切换产线",
  "topbar.noGraph": "暂无产线",
  "topbar.newGraph": "+ 新建产线…",
  "topbar.switchBranch": "切换分支",
  "topbar.draftTag": " · 草稿",
  "topbar.canvasHint": "编辑 + 运行",
  "topbar.guide": "手册",
  "topbar.guideTitle": "查看工作台结构图与当前界面快捷键",
  "topbar.editor": "编辑器",
  "topbar.editorTitle": "打开大窗编辑器（Ctrl+E）",
  "topbar.connected": "已连接",
  "topbar.disconnected": "未连接本地服务",
  "topbar.connectionSettings": "本地服务连接设置",
  "topbar.resume": "继续",
  "topbar.resumeTitle": "继续当前暂停的运行",
  "topbar.stop": "停止",
  "topbar.stopTitle": "停止当前运行",
  "topbar.preparing": "准备中…",
  "topbar.preparingTitle": "运行正在准备中",
  "topbar.runTitle": "运行当前产线",
  "topbar.assistantTitle": "AI 助手（Ctrl/Cmd+I）",
  "topbar.governanceTitle": "监督治理面板：组织、验收、预算与急停",
  "topbar.runModeLabel": "选择运行方式",
  "topbar.runFull": "全量运行",
  "topbar.runFullHint": "从任务输入完整跑一遍",
  "topbar.runDirty": "仅重跑改动过的步骤",
  "topbar.runDirtyHint": "复用未受影响的结果",
  "topbar.runFromNode": "从选中步骤重跑下游",
  "topbar.runFromNodeHint": "保留上游结果",
  "topbar.stopConfirmTitle": "确认停止当前运行？",
  "topbar.stopConfirmMessage": "当前已完成的步骤输出会保留，正在执行中的任务将被中止。",
  "topbar.stopConfirmOk": "确认停止",
  "topbar.stopConfirmCancel": "继续运行",
  "topbar.navAria": "视图切换",
  "topbar.saveDirtyTitle": "点击保存为历史版本（Ctrl+S）；平时编辑会自动保存草稿",
  "topbar.saveCleanTitle": "当前草稿与最新版本一致；点击可手动保存新版本（Ctrl+S）",
  "topbar.windowControls": "窗口控制",
  "topbar.winMinimize": "最小化",
  "topbar.winMaximize": "最大化",
  "topbar.winRestore": "还原窗口",
  "topbar.winClose": "关闭窗口",
  "topbar.winCloseToTray": "最小化到托盘",
  "topbar.retryNow": "立即重试",
  "topbar.reconnectNow": "立即重连",
  "topbar.reconnecting": "重连中…",
  "topbar.tokenPlaceholder": "粘贴新的访问密钥",
  "topbar.tokenAria": "新访问密钥",
  "topbar.browser": "浏览器",
  "topbar.browserTitle": "打开或收起内置实时浏览器（支持 AI 操控与随时人工接管）",
  "topbar.desktopEstop": "急停桌面",
  "topbar.desktopEstopTitle": "立即急停所有电脑键鼠操控（快捷键 Ctrl+Shift+Alt+X）",
  "topbar.desktopResume": "桌面已急停 · 恢复",
  "topbar.desktopResumeTitle": "点击解除电脑操控急停状态",

  // Embedded Live Browser Dock
  "browser.title": "内置浏览器",
  "browser.agentBusy": "AI 正在操控",
  "browser.agentTakeoverHint": "点击页面可随时接管",
  "browser.idle": "手动浏览 / 就绪",
  "browser.go": "前往",
  "browser.back": "后退",
  "browser.forward": "前进",
  "browser.reload": "刷新",
  "browser.saveAsNode": "保存为网页节点",
  "browser.screenshot": "截屏",
  "browser.close": "收起内置浏览器",
  "browser.urlPlaceholder": "搜索或输入网址",
  "browser.fetchPreview": "快速抓取预览",
  "browser.fetchingPreview": "抓取中…",
  "browser.webFallbackNote": "当前为 Web 预览模式，完整交互式内置 WebView 浏览器将在方解石桌面版（Calcite Desktop）中自动激活。",
  "browser.statusConnected": "WebView 桥接就绪",
  "browser.statusStandalone": "仅抓取预览（未附着桌面 WebView）",
  "browser.screenshotSaved": "已截取当前浏览器画面",
  "browser.screenshotUnavailable": "截屏失败：当前未连接桌面内置浏览器",
  "browser.savedNodeToast": "已发送创建网页节点请求",
  "browser.loading": "页面加载中…",
  "browser.noPreviewYet": "输入目标网址并点击「快速抓取预览」，即可在侧栏预览标题与 Markdown 正文。",
  "browser.resizeHint": "拖拽调整浏览器面板宽度（双击复位）",
  "browser.invalidUrl": "请先输入有效的网页地址",
  "browser.refreshStatus": "刷新状态",

  // Settings appearance & language
  "settings.appearance": "外观与主题",
  "settings.lightThemes": "浅色主题",
  "settings.darkThemes": "深色主题",
  "settings.uiStyle": "界面质感",
  "settings.density": "界面密度",
  "settings.language": "界面语言",
  "settings.languageHint": "仅切换界面语言包；底层节点库与图元契约保持精炼英文以节省 AI Token",
  "settings.customColors": "自定义配色",
  "settings.resetTheme": "恢复默认主题",

  // Graphs & Versions hub + StudioGallery + Versions + Branches
  "graphs.hubTitle": "产线与版本",
  "graphs.hubDesc": "管理项目产线、历史版本与实验分支。",
  "graphs.tabGallery": "全部产线",
  "graphs.tabVersions": "历史版本",
  "graphs.tabBranches": "分支管理",
  "graphs.newGraph": "新建产线",
  "graphs.galleryTitle": "产线库",
  "graphs.galleryDesc": "一个项目可以并存多条产线；点击卡片即可进入画布编辑与运行。",
  "graphs.searchPlaceholder": "搜索产线名称、标识或标签…",
  "graphs.assistantTemplate": "需求助手闭环模板",
  "graphs.assistantTemplateHint": "需求访谈（就地提问）→ 规划 → 编码 → 质检回流 → 交付，一条流程跑通人机协作。",
  "graphs.open": "打开",
  "graphs.clone": "克隆",
  "graphs.rename": "重命名",
  "graphs.delete": "删除",
  "graphs.save": "保存",
  "graphs.cancel": "取消",
  "graphs.noDesc": "未填写描述",
  "graphs.gotoDiff": "前往运行对比 →",
  "graphs.gotoDiffShort": "前往运行对比",
  "graphs.saveSnapshotNow": "保存当前版本",
  "graphs.savingSnapshot": "保存中…",
  "graphs.newSnapshot": "保存新版本",
  "graphs.projectDirEyebrow": "当前项目目录",
  "graphs.noProject": "尚未选择项目",
  "graphs.noWorkspacePath": "（尚未连接到本地目录）",
  "graphs.switchProject": "切换项目",
  "graphs.openGuide": "打开 1 分钟导览",
  "graphs.modelsPending": "待配置：尚未载入可用模型",

  // Run Room hub + History + Artifacts + Compare + Approvals
  "runRoom.hubTitle": "运行室",
  "runRoom.hubDesc": "集中查看运行记录、产物与证据链、双运行/双分支对比，以及人工确认审批队列。",
  "runRoom.tabHistory": "运行记录",
  "runRoom.tabArtifacts": "产物与证据",
  "runRoom.tabDiff": "运行对比",
  "runRoom.tabApprovals": "人工审批",
  "runRoom.customLaunch": "定制启动（目标/预算）",
  "runRoom.customLaunchShort": "定制启动",
  "runRoom.gotoCanvas": "前往画布运行",
  "runRoom.emptyHistory": "还没有运行记录。去画布直接运行一次流程，或通过定制启动指定目标与预算。",
  "runRoom.emptySupervise": "当前没有待审批项。当工作流命中人工确认或超出预算时，审批任务会出现在这里。",
  "runRoom.returnCanvasRun": "返回画布运行工作流",
  "runRoom.artifactsTitle": "产物与证据链",
  "runRoom.artifactsDesc": "按运行类型筛选历史运行，逐个产物查看正文、文件变更与验收依据。",
  "runRoom.refresh": "刷新",
  "runRoom.tabPreview": "正文预览",
  "runRoom.tabFileDiff": "文件变更",
  "runRoom.tabEvidence": "验收证据",
  "runRoom.compareRuns": "任意两次运行对比",
  "runRoom.compareBranches": "分支产出对比",
  "runRoom.startCompare": "开始对比",
  "runRoom.comparing": "对比中…",
  "runRoom.emptyArtifactsCta": "前往画布启动一次运行",

  // Settings page tabs & headings
  "settings.titleDesktop": "模型、工具与工作台设置",
  "settings.titleWeb": "模型、工具与本地服务设置",
  "settings.descDesktop": "管理模型服务商、工具与扩展仓库、默认模型及画布操作习惯；所有配置保存在本机 ~/.calcite/agent。",
  "settings.descWeb": "管理模型服务商与扩展工具仓库；密钥只保存在本机，不会上传。",
  "settings.tabModels": "模型与路由",
  "settings.tabTools": "工具与 MCP 仓库",
  "settings.tabNetwork": "网络代理",
  "settings.tabEnvironment": "环境检测",
  "settings.tabAppearance": "外观与习惯",
  "settings.connectConfig": "连接配置",
  "settings.themeSectionTitle": "外观与色彩主题",
  "settings.themeSectionDesc": "支持 4 套浅色与 3 套夜间模式画布主题，可一键切换明暗并微调背景色、点状纹与强调色，实时生效。",
  "settings.customBadge": "当前：自定义配色",
  "settings.schemeLight": "浅色",
  "settings.schemeDark": "夜间",
  "settings.resetPreset": "恢复该主题默认配色",
  "settings.uiStyleSectionTitle": "UI 风格类型与界面密度",
  "settings.uiStyleSectionDesc": "自由搭配卡片圆角、边框质感与布局密度，浅色与夜间模式均可任意组合。",
  "settings.languageSectionTitle": "界面语言（Language Pack）",
  "settings.languageSectionDesc": "实时切换工作台界面语言，偏好自动保存在本机并同步桌面端配置。",
  "settings.canvasHabitsTitle": "画布操作习惯",
  "settings.wheelBehavior": "鼠标滚轮行为",
  "settings.providersEyebrow": "模型服务商",
  "settings.defaultModelEyebrow": "默认模型设置",

  // Node classes (all 13 NodeClassId)
  "nodeClass.resource": "素材 / 资源",
  "nodeClass.trigger": "触发器",
  "nodeClass.delivery": "交付 / 预览",
  "nodeClass.agent": "AI 角色",
  "nodeClass.verifier": "验收 / 对比台",
  "nodeClass.media_image": "绘图节点",
  "nodeClass.media_video": "视频生成节点",
  "nodeClass.bundle_ops": "打包与分流",
  "nodeClass.knowledge": "知识 / 记忆库",
  "nodeClass.collection": "集合 / 篮",
  "nodeClass.script": "工具与脚本", ...W29_NODE_CLASS_ZH,
  "nodeClass.gate": "人工闸门",
  "nodeClass.chamber": "子流程",
  "nodeClass.subgraph": "引用产线",
  "nodeClass.wiring": "布线元件",

  // Palette groups (all 7 groups)
  "palette.management": "管理协助",
  "palette.inputs": "输入与素材",
  "palette.knowledge": "文档与知识库",
  "palette.triggers": "感知与触发器",
  "palette.agents": "AI 角色",
  "palette.judges": "评审与分支",
  "palette.scripts": "脚本与工具",
  "palette.control": "流程控制",
  "palette.outputs": "预览与交付",
  "palette.custom": "我的自定义",
});

export type I18nKey = keyof typeof ZH_CN_MESSAGES;

const EN_US_MESSAGES: Readonly<Record<I18nKey, string>> = Object.freeze({
  // Topbar 5 primary spaces
  "nav.canvas": "Canvas",
  "nav.graphs": "Pipelines & Versions",
  "nav.factory": "Prefab Factory",
  "nav.runRoom": "Run Room",
  "nav.settings": "Settings",

  // Topbar controls & actions
  "topbar.resources": "Resources",
  "topbar.assistant": "AI Assistant",
  "topbar.governance": "Governance",
  "topbar.save": "Save Version",
  "topbar.dirtySave": "Modified · Save Version",
  "topbar.saving": "Saving…",
  "topbar.saved": "Saved",
  "topbar.run": "Run",
  "topbar.running": "Running",
  "topbar.switchWorkspace": "Switch Project",
  "topbar.brandName": "Calcite",
  "topbar.brandTitle": "Calcite",
  "topbar.noProject": "No Project",
  "topbar.selectProject": "Select project folder",
  "topbar.switchGraph": "Switch Pipeline",
  "topbar.noGraph": "No Pipelines",
  "topbar.newGraph": "+ New Pipeline…",
  "topbar.switchBranch": "Switch Branch",
  "topbar.draftTag": " · Draft",
  "topbar.canvasHint": "Edit + Run",
  "topbar.guide": "Guide",
  "topbar.guideTitle": "View architecture map & shortcuts",
  "topbar.editor": "Editor",
  "topbar.editorTitle": "Open Full Editor (Ctrl+E)",
  "topbar.connected": "Connected",
  "topbar.disconnected": "Daemon Offline",
  "topbar.connectionSettings": "Local daemon connection settings",
  "topbar.resume": "Resume",
  "topbar.resumeTitle": "Resume paused run",
  "topbar.stop": "Stop",
  "topbar.stopTitle": "Stop current run",
  "topbar.preparing": "Preparing…",
  "topbar.preparingTitle": "Preparing run",
  "topbar.runTitle": "Run current pipeline",
  "topbar.assistantTitle": "AI Assistant (Ctrl/Cmd+I)",
  "topbar.governanceTitle": "Supervision governance: organization, review, budget and stop",
  "topbar.runModeLabel": "Run Mode",
  "topbar.runFull": "Full Run",
  "topbar.runFullHint": "Run full workflow from task inputs",
  "topbar.runDirty": "Dirty Steps Only",
  "topbar.runDirtyHint": "Reuse unaffected upstream outputs",
  "topbar.runFromNode": "Replay Downstream",
  "topbar.runFromNodeHint": "Keep upstream results from selected node",
  "topbar.stopConfirmTitle": "Stop current run?",
  "topbar.stopConfirmMessage": "Completed step outputs will be preserved; active tasks will be aborted.",
  "topbar.stopConfirmOk": "Stop Run",
  "topbar.stopConfirmCancel": "Keep Running",
  "topbar.navAria": "Primary Navigation",
  "topbar.saveDirtyTitle": "Save as a version (Ctrl+S); edits auto-save as draft",
  "topbar.saveCleanTitle": "Draft matches latest version; click to save a new version (Ctrl+S)",
  "topbar.windowControls": "Window Controls",
  "topbar.winMinimize": "Minimize",
  "topbar.winMaximize": "Maximize",
  "topbar.winRestore": "Restore Window",
  "topbar.winClose": "Close Window",
  "topbar.winCloseToTray": "Minimize to Tray",
  "topbar.retryNow": "Retry Now",
  "topbar.reconnectNow": "Reconnect",
  "topbar.reconnecting": "Reconnecting…",
  "topbar.tokenPlaceholder": "Paste new access token",
  "topbar.tokenAria": "New access token",
  "topbar.browser": "Browser",
  "topbar.browserTitle": "Toggle embedded Live Browser (AI-assisted with instant human takeover)",
  "topbar.desktopEstop": "Stop Desktop",
  "topbar.desktopEstopTitle": "Emergency stop all desktop mouse/keyboard control (Ctrl+Shift+Alt+X)",
  "topbar.desktopResume": "Desktop Stopped · Resume",
  "topbar.desktopResumeTitle": "Click to clear desktop emergency stop",

  // Embedded Live Browser Dock
  "browser.title": "Live Browser",
  "browser.agentBusy": "AI Controlling",
  "browser.agentTakeoverHint": "Click page to take over",
  "browser.idle": "Manual / Ready",
  "browser.go": "Go",
  "browser.back": "Back",
  "browser.forward": "Forward",
  "browser.reload": "Reload",
  "browser.saveAsNode": "Save as Web Node",
  "browser.screenshot": "Screenshot",
  "browser.close": "Close Live Browser",
  "browser.urlPlaceholder": "Search or enter URL",
  "browser.fetchPreview": "Quick Fetch Preview",
  "browser.fetchingPreview": "Fetching…",
  "browser.webFallbackNote": "Running in Web preview mode. Full interactive embedded WebView activates automatically inside Calcite Desktop.",
  "browser.statusConnected": "WebView Bridge Ready",
  "browser.statusStandalone": "Fetch Preview Mode (Desktop WebView not attached)",
  "browser.screenshotSaved": "Captured current browser viewport",
  "browser.screenshotUnavailable": "Screenshot unavailable: desktop embedded browser is not attached",
  "browser.savedNodeToast": "Requested Web Source node creation",
  "browser.loading": "Loading…",
  "browser.noPreviewYet": "Enter a URL and click Quick Fetch Preview to inspect the page title and Markdown here.",
  "browser.resizeHint": "Drag to resize browser dock (double-click to reset)",
  "browser.invalidUrl": "Enter a valid URL first",
  "browser.refreshStatus": "Refresh Status",

  // Settings appearance & language
  "settings.appearance": "Appearance & Theme",
  "settings.lightThemes": "Light Themes",
  "settings.darkThemes": "Dark Themes",
  "settings.uiStyle": "UI Surface Style",
  "settings.density": "Layout Density",
  "settings.language": "Language",
  "settings.languageHint": "Switches UI language pack only; underlying node catalog remains concise English for AI token efficiency",
  "settings.customColors": "Custom Colors",
  "settings.resetTheme": "Reset Theme",

  // Graphs & Versions hub + StudioGallery + Versions + Branches
  "graphs.hubTitle": "Pipelines & Versions",
  "graphs.hubDesc": "Manage project pipelines, saved versions, and experiment branches in one place.",
  "graphs.tabGallery": "All Pipelines",
  "graphs.tabVersions": "Versions",
  "graphs.tabBranches": "Branches",
  "graphs.newGraph": "New Pipeline",
  "graphs.galleryTitle": "Pipeline Library",
  "graphs.galleryDesc": "Multiple pipelines can coexist in one project; open any card to edit and run on canvas.",
  "graphs.searchPlaceholder": "Search pipeline name, ID, or tags…",
  "graphs.assistantTemplate": "Spec Assistant Loop Template",
  "graphs.assistantTemplateHint": "Interview (in-canvas Q&A) → Plan → Code → Verify (reject loop) → Deliver.",
  "graphs.open": "Open",
  "graphs.clone": "Clone",
  "graphs.rename": "Rename",
  "graphs.delete": "Delete",
  "graphs.save": "Save",
  "graphs.cancel": "Cancel",
  "graphs.noDesc": "No description",
  "graphs.gotoDiff": "Compare Runs →",
  "graphs.gotoDiffShort": "Compare Runs",
  "graphs.saveSnapshotNow": "Save Version",
  "graphs.savingSnapshot": "Saving…",
  "graphs.newSnapshot": "New Version",
  "graphs.projectDirEyebrow": "Active Project Directory",
  "graphs.noProject": "No Project Selected",
  "graphs.noWorkspacePath": "(Not connected to a local directory)",
  "graphs.switchProject": "Switch Project",
  "graphs.openGuide": "1-Min Guide",
  "graphs.modelsPending": "Setup Needed: No Loaded Models",

  // Run Room hub + History + Artifacts + Compare + Approvals
  "runRoom.hubTitle": "Run Room",
  "runRoom.hubDesc": "Inspect run history, artifacts & evidence chains, side-by-side diffs, and human approval gates.",
  "runRoom.tabHistory": "Run History",
  "runRoom.tabArtifacts": "Artifacts & Evidence",
  "runRoom.tabDiff": "Compare Runs",
  "runRoom.tabApprovals": "Approvals",
  "runRoom.customLaunch": "Custom Launch (Goal / Budget)",
  "runRoom.customLaunchShort": "Custom Launch",
  "runRoom.gotoCanvas": "Go to Canvas & Run",
  "runRoom.emptyHistory": "No runs yet. Run a workflow from the canvas or use Custom Launch to set a goal and budget.",
  "runRoom.emptySupervise": "No pending approvals. Human confirmation gates and budget pauses will appear here.",
  "runRoom.returnCanvasRun": "Return to Canvas to Run",
  "runRoom.artifactsTitle": "Artifacts & Evidence",
  "runRoom.artifactsDesc": "Filter past runs by type and inspect artifact previews, file diffs, and verification evidence.",
  "runRoom.refresh": "Refresh",
  "runRoom.tabPreview": "Preview",
  "runRoom.tabFileDiff": "File Diff",
  "runRoom.tabEvidence": "Evidence",
  "runRoom.compareRuns": "Compare Two Runs",
  "runRoom.compareBranches": "Compare Branches",
  "runRoom.startCompare": "Compare",
  "runRoom.comparing": "Comparing…",
  "runRoom.emptyArtifactsCta": "Run Workflow on Canvas",

  // Settings page tabs & headings
  "settings.titleDesktop": "Models, Tools & Workbench Settings",
  "settings.titleWeb": "Models, Tools & Local Service Settings",
  "settings.descDesktop": "Configure AI providers, MCP tool servers, default routing, appearance, and language; stored locally in ~/.calcite/agent.",
  "settings.descWeb": "Configure AI providers and MCP tool servers; API keys are stored locally and never uploaded.",
  "settings.tabModels": "Models & Routing",
  "settings.tabTools": "Tools & MCP",
  "settings.tabNetwork": "Network Proxy",
  "settings.tabEnvironment": "Environment",
  "settings.tabAppearance": "Appearance & Habits",
  "settings.connectConfig": "Connection",
  "settings.themeSectionTitle": "Appearance & Color Theme",
  "settings.themeSectionDesc": "Choose from 4 light and 3 dark themes, toggle color scheme, or fine-tune canvas background, dot grid, and accent color.",
  "settings.customBadge": "Active: Custom Colors",
  "settings.schemeLight": "Light",
  "settings.schemeDark": "Dark",
  "settings.resetPreset": "Reset Theme Defaults",
  "settings.uiStyleSectionTitle": "UI Surface Style & Layout Density",
  "settings.uiStyleSectionDesc": "Combine corner style, surface material, and spacing density freely across light and dark themes.",
  "settings.languageSectionTitle": "Interface Language (Language Pack)",
  "settings.languageSectionDesc": "Switch workbench UI language in real time; synced automatically with local desktop preferences.",
  "settings.canvasHabitsTitle": "Canvas Interaction Habits",
  "settings.wheelBehavior": "Mouse Wheel Behavior",
  "settings.providersEyebrow": "Model Providers",
  "settings.defaultModelEyebrow": "Default Model Routing",

  // Node classes (all 13 NodeClassId)
  "nodeClass.resource": "Resource",
  "nodeClass.trigger": "Trigger",
  "nodeClass.delivery": "Delivery",
  "nodeClass.agent": "AI Agent",
  "nodeClass.verifier": "Verifier",
  "nodeClass.media_image": "Image Gen",
  "nodeClass.media_video": "Video Gen",
  "nodeClass.bundle_ops": "Bundle Ops",
  "nodeClass.knowledge": "Knowledge",
  "nodeClass.collection": "Collection",
  "nodeClass.script": "Script", ...W29_NODE_CLASS_EN,
  "nodeClass.gate": "Human Gate",
  "nodeClass.chamber": "Subflow",
  "nodeClass.subgraph": "Pipeline Ref",
  "nodeClass.wiring": "Wiring",

  // Palette groups (all 7 groups)
  "palette.management": "Management",
  "palette.inputs": "Inputs & Media",
  "palette.knowledge": "Docs & Knowledge",
  "palette.triggers": "Sensors & Triggers",
  "palette.agents": "AI Agents",
  "palette.judges": "Review & Routing",
  "palette.scripts": "Scripts & Tools",
  "palette.control": "Flow Control",
  "palette.outputs": "Preview & Delivery",
  "palette.custom": "Custom Prefabs",
});

const MESSAGES: Readonly<Record<LocaleId, Readonly<Record<I18nKey, string>>>> = Object.freeze({
  "zh-CN": ZH_CN_MESSAGES,
  "en-US": EN_US_MESSAGES,
});

const BUILTIN_PREFAB_EN_FALLBACK: Readonly<Record<string, { name: string; description: string }>> = Object.freeze({
  "builtin:source-task": {
    name: "Task Input",
    description: "Boundary input source for task goals, parameters, and file lists",
  },
  "builtin:assistant-spec": {
    name: "Spec Assistant",
    description: "Read-only requirements analyst that clarifies ambiguities and outputs structured specs",
  },
  "builtin:planner": {
    name: "Planner",
    description: "Read-only planner that breaks goals into expandable subtask plans",
  },
  "builtin:reader": {
    name: "Reader",
    description: "Strict read-only researcher that gathers context for downstream nodes",
  },
  "builtin:engineer": {
    name: "Code Engineer",
    description: "Reads/writes files and runs commands with automatic pre-run workspace snapshots",
  },
  "builtin:inspector": {
    name: "Inspector",
    description: "Structured PASS/REJECT verifier with frozen acceptance criteria and human Q&A",
  },
  "builtin:router": {
    name: "Router",
    description: "Structured routing judge that directs conditional downstream branches",
  },
  "builtin:script-test": {
    name: "Test Script",
    description: "Deterministic test runner producing PASS/REJECT from exit codes and test counts",
  },
  "builtin:gate-approve": {
    name: "Approval Gate",
    description: "Pauses execution for human approval, payload edits, or branch selection",
  },
  "builtin:sink-artifact": {
    name: "Artifact Output",
    description: "Aggregates upstream output and atomically writes versioned workspace files",
  },
  "builtin:agent": {
    name: "General Agent",
    description: "General-purpose AI agent node for flexible prompts, reasoning, and tool execution.",
  },
  "builtin:source-media": {
    name: "Image / Media Input",
    description: "References workspace or mounted images/videos to inject multimodal context",
  },
  "builtin:source-text": {
    name: "Text Snippet",
    description: "Provides read-only text or code snippets to downstream nodes",
  },
  "builtin:sink-preview": {
    name: "Canvas Preview",
    description: "Previews upstream Markdown, images, or JSON directly on canvas without writing files",
  },
  "builtin:source-video": {
    name: "Video Input",
    description: "Displays and passes video assets downstream with inline playback",
  },
  "builtin:source-audio": {
    name: "Audio Input",
    description: "Displays and passes audio assets downstream with inline audio player",
  },
  "builtin:source-document": {
    name: "Document / Data File",
    description: "References Markdown, JSON, CSV, or code files as structured inputs",
  },
  "builtin:script-js": {
    name: "JavaScript Script",
    description: "Runs custom JS/TS functions on built-in Node 24 with multi-port I/O",
  },
  "builtin:script-split-json": {
    name: "JSON Splitter",
    description: "Parses upstream JSON and splits fields into named downstream outputs",
  },
  "builtin:script-merge-text": {
    name: "Text Merger",
    description: "Combines multiple text input ports into a single merged output",
  },
  "builtin:source-board": {
    name: "Excalidraw Board",
    description: "Sketch, diagram, or annotate visually; exports HD PNG image and semantic text",
  },
  "builtin:source-web": {
    name: "Web Source",
    description: "Fetches live web page Markdown, metadata, and optional viewport screenshots as workflow input",
  },
  "builtin:sys-doc-parse": {
    name: "Document Parser",
    description: "Zero-code structured parser for PDF, DOCX, PPTX, XLSX, and CSV to Markdown/JSON",
  },
  "builtin:sys-table-ops": {
    name: "Table Processor",
    description: "Zero-code column picking, filtering, and deduplication for CSV, Excel, and JSON tables",
  },
  "builtin:sys-template-merge": {
    name: "Template Merger",
    description: "Zero-code multi-input assembly via {{in_1}} / {{in_2}} templates with zero token cost",
  },
  "builtin:sys-rule-router": {
    name: "Rule Router",
    description: "Zero-code deterministic PASS/REJECT routing via contains, regex, non-empty, or JSON field",
  },
  "builtin:sys-http-request": {
    name: "HTTP Request",
    description: "Zero-code GET/POST requests to external webhooks or APIs outputting JSON and text",
  },
  "builtin:sys-file-export": {
    name: "File Exporter",
    description: "Zero-code file writer supporting {{date}}/{{timestamp}} path templates in workspace",
  },
  "builtin:script-py": {
    name: "Python Script",
    description: "Runs custom Python 3 scripts with calcite_io multi-input/multi-output helpers",
  },
  "builtin:chamber": {
    name: "Chamber (Chip Subgraph)",
    description: "Expandable inline subgraph container supporting arbitrary nesting and I/O buses",
  },
  "builtin:media-image": {
    name: "Image Generator",
    description: "Parameterized image generation with reference slots, prompts, aspect ratio, resolution, and seed",
  },
  "builtin:media-video": {
    name: "Video Generator",
    description: "Parameterized video generation with first/last frame references, duration, FPS, and aspect ratio",
  },
  "builtin:bundle-pack": {
    name: "Bundle Packer",
    description: "Deterministic zero-model packer combining inputs into homogeneous collections or typed packets",
  },
  "builtin:bundle-unpack": {
    name: "Bundle Unpacker",
    description: "Deterministic zero-model unpacker splitting bundles by data type or JSON fields",
  },
  "builtin:bundle-switch": {
    name: "Conditional Switch",
    description: "Zero-model switch routing data to matching branches by keyword, regex, data type, or JSON",
  },
  "builtin:judge-compare": {
    name: "Compare & Pick Verifier",
    description: "Side-by-side comparison verifier with human selection or quota-based auto-refill loops",
  },
  "builtin:knowledge-library": {
    name: "Knowledge Library",
    description: "Search cabinet documents, loose files, and knowledge books",
  },
  "builtin:knowledge-cabinet": {
    name: "File Cabinet",
    description: "Find documents and memories in a selected library cabinet",
  },
  "builtin:knowledge-rag": {
    name: "RAG Knowledge Base",
    description: "Persistent document retrieval container injecting Top-K relevant chunks into context",
  },
  "builtin:knowledge-memory": {
    name: "Memory / Mistake Book",
    description: "Persistent writable memory and lessons-learned store supporting automatic feedback capture",
  },
  "builtin:knowledge-dir": {
    name: "Workspace Directory Index",
    description: "Indexes workspace or mounted directory structure and file summaries as explicit context",
  },
  "builtin:wiring-reroute": {
    name: "Reroute Dot",
    description: "Pure wiring bend and local fan-out node (1-in N-out); transparently compiled with zero runtime cost",
  },
  "builtin:wiring-hub": {
    name: "Cable Hub",
    description: "Multi-channel wired bus that mirrors connected inputs to matching colored outputs",
  },
  "builtin:wiring-relay-in": {
    name: "Relay Receiver",
    description: "Wireless relay input box mirroring connected channels to all paired relay senders in the same group",
  },
  "builtin:wiring-relay-out": {
    name: "Relay Sender",
    description: "Wireless relay output box mirroring all channels from its bound receiver group",
  },
});

const NODE_CLASS_KEYS: Readonly<Record<NodeClassId, I18nKey>> = Object.freeze({
  resource: "nodeClass.resource",
  trigger: "nodeClass.trigger",
  delivery: "nodeClass.delivery",
  agent: "nodeClass.agent",
  verifier: "nodeClass.verifier",
  media_image: "nodeClass.media_image",
  media_video: "nodeClass.media_video",
  bundle_ops: "nodeClass.bundle_ops",
  knowledge: "nodeClass.knowledge",
  collection: "nodeClass.collection",
  script: "nodeClass.script", ...W29_NODE_CLASS_KEYS,
  gate: "nodeClass.gate",
  chamber: "nodeClass.chamber",
  subgraph: "nodeClass.subgraph",
  wiring: "nodeClass.wiring",
});

const PALETTE_GROUP_KEYS_MAP: Readonly<Record<string, I18nKey>> = Object.freeze({
  management: "palette.management",
  inputs: "palette.inputs",
  knowledge: "palette.knowledge",
  triggers: "palette.triggers",
  agents: "palette.agents",
  judges: "palette.judges",
  scripts: "palette.scripts",
  control: "palette.control",
  outputs: "palette.outputs",
  custom: "palette.custom",
});

function normalizeLocale(value: unknown): LocaleId {
  if (value === "en-US") return "en-US";
  if (value === "zh-CN") return "zh-CN";
  return DEFAULT_LOCALE;
}

export function readLocale(): LocaleId {
  if (typeof window === "undefined") return DEFAULT_LOCALE;
  try {
    const raw = window.localStorage?.getItem(LOCALE_STORAGE_KEY);
    return normalizeLocale(raw);
  } catch {
    return DEFAULT_LOCALE;
  }
}

export function applyLocaleToDocument(locale: LocaleId): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  const clean = normalizeLocale(locale);
  document.documentElement.lang = clean;
  document.documentElement.dataset.locale = clean;
}

export function saveLocale(locale: LocaleId): LocaleId {
  const clean = normalizeLocale(locale);
  if (typeof window !== "undefined") {
    try { window.localStorage?.setItem(LOCALE_STORAGE_KEY, clean); } catch (err) { console.debug("[i18n] persist locale failed:", err); }
    applyLocaleToDocument(clean);
    if (typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
      window.dispatchEvent(new CustomEvent<LocaleId>(CALCITE_LOCALE_CHANGED_EVENT, { detail: clean }));
    }
  }
  void writeDesktopPref("locale", clean);
  return clean;
}

export function useLocale(): readonly [LocaleId, (next: LocaleId) => void] {
  const [locale, setLocale] = useState<LocaleId>(() => {
    const initial = readLocale();
    applyLocaleToDocument(initial);
    return initial;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onLocaleChanged = (event: Event): void => {
      const detail = (event as CustomEvent<LocaleId>).detail;
      setLocale(detail ? normalizeLocale(detail) : readLocale());
    };
    const onStorage = (event: StorageEvent): void => {
      if (event.key === LOCALE_STORAGE_KEY) {
        const next = normalizeLocale(event.newValue);
        applyLocaleToDocument(next);
        setLocale(next);
      }
    };
    window.addEventListener(CALCITE_LOCALE_CHANGED_EVENT, onLocaleChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CALCITE_LOCALE_CHANGED_EVENT, onLocaleChanged);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const updateLocale = useCallback((next: LocaleId): void => {
    const saved = saveLocale(next);
    setLocale(saved);
  }, []);

  return [locale, updateLocale] as const;
}

export function t(key: I18nKey, locale?: LocaleId): string {
  const active = normalizeLocale(locale ?? readLocale());
  return MESSAGES[active][key] ?? MESSAGES[DEFAULT_LOCALE][key] ?? key;
}

const stripLeadingEmoji = (s: string): string => (s ?? "").trim().replace(/^[\p{Extended_Pictographic}\u2600-\u27BF]\uFE0F?\s+/u, "") || (s ?? "").trim();

export function localizePrefab(prefab: Prefab, locale?: LocaleId): { name: string; description: string } {
  const active = normalizeLocale(locale ?? readLocale());
  if (active === "zh-CN") return { name: stripLeadingEmoji(prefab.name), description: prefab.description };
  const fallback = BUILTIN_PREFAB_EN_FALLBACK[prefab.id];
  const nameEn = prefab.canonical?.nameEn?.trim();
  const descriptionEn = prefab.canonical?.descriptionEn?.trim();
  return { name: stripLeadingEmoji(nameEn || fallback?.name || prefab.name), description: descriptionEn || fallback?.description || prefab.description };
}

export function localizeNodeClass(nodeClass: NodeClassId, locale?: LocaleId): string {
  const key = NODE_CLASS_KEYS[nodeClass];
  if (!key) return nodeClass;
  return t(key, locale);
}

export function localizePaletteGroup(groupKey: string, locale?: LocaleId): string {
  const key = PALETTE_GROUP_KEYS_MAP[groupKey];
  if (!key) return groupKey;
  return t(key, locale);
}

/**
 * 轻量双语直选辅助函数（供各业务面板无缝接入 zh-CN / en-US 而不膨胀全局大字典）。
 */
export function pickLocale(locale: LocaleId | undefined, zh: string, en: string): string {
  return locale === "en-US" ? en : zh;
}
