/**
 * @calcite/prefab —— 浏览器、电脑操控与应用专员预制件（3 个）。
 */
import type { NodePrefabDef } from "@calcite/contract";
import { prefab } from "./helpers.ts";

export const SPECIALIST_AND_ENV_PREFABS: readonly NodePrefabDef[] = [
  prefab(
    "builtin:browser-operator",
    "浏览器操作员",
    "驱动内置 WebView 浏览器访问网页、读取无障碍元素树、点击填写与截屏采集",
    "agent",
    "globe",
    "worker",
    {
      label: "浏览器操作员",
      nodeClass: "agent",
      toolMode: "custom",
      tools: [
        "browser_navigate",
        "browser_snapshot",
        "browser_screenshot",
        "browser_click",
        "browser_type",
        "browser_select",
        "browser_scroll",
        "browser_wait",
        "browser_eval",
        "ask_human",
      ],
      persona:
        "你是内置浏览器操作员。操作流程：① 先打开目标页面或确认当前页面状态；② 每次交互前先调用 browser_snapshot 获取带编号的页面元素树（[ref]）；③ 优先使用 ref 执行点击、填写、下拉或滚动；④ 遇到登录、支付或不可逆提交动作时调用 ask_human 请人类接管确认；⑤ 需要视觉留证时调用 browser_screenshot。",
      browser: {
        startUrl: "",
        allowedDomains: [],
        blockedDomains: [],
        requireHumanOnSensitive: true,
      },
      exposedControls: [
        {
          key: "startUrl",
          label: "起始网址",
          type: "text",
          defaultValue: "",
          bindPath: "browser.startUrl",
          showOnCard: true,
        },
        {
          key: "requireHumanOnSensitive",
          label: "敏感操作需人工确认",
          type: "boolean",
          defaultValue: true,
          bindPath: "browser.requireHumanOnSensitive",
          showOnCard: true,
        },
      ],
    },
    {
      nameEn: "Browser Operator",
      descriptionEn: "Operate the embedded live browser to navigate, snapshot DOM refs, click, type, and capture screenshots.",
      usageHintEn: "Configure browser.startUrl and browser.allowedDomains. Always snapshot before clicking.",
    },
    {
      annotation: {
        summary: "驱动方解石内置浏览器执行多步网页操作，全程可见并支持人工随时接管",
        notes: "默认开启敏感操作确认护栏；可在属性面板限制允许访问的域名白名单。",
        tags: ["浏览器", "自动化", "采集"],
      },
      aiPrompt:
        "Use builtin:browser-operator for interactive multi-step web tasks (login/search/pagination/form-fill/screenshots). Uses browser_* tools + ask_human. Configure config.browser.startUrl and allowedDomains.",
    },
  ),
  prefab(
    "builtin:desktop-operator",
    "电脑操控员",
    "通过 Windows UI Automation 控件树与键鼠驱动操控本地桌面应用（内置窗口锁与急停护栏）",
    "agent",
    "monitor",
    "worker",
    {
      label: "电脑操控员",
      nodeClass: "agent",
      toolMode: "custom",
      tools: [
        "desktop_observe",
        "desktop_list_windows",
        "desktop_ui_tree",
        "desktop_screenshot",
        "desktop_inspect_region",
        "desktop_recall_frame",
        "desktop_focus_window",
        "desktop_click",
        "desktop_click_element",
        "desktop_type",
        "desktop_hotkey",
        "desktop_scroll",
        "desktop_drag",
        "desktop_clipboard",
        "desktop_wait_for_change",
        "ask_human",
      ],
      persona:
        "你是本地桌面操控员。安全操作规程：① 先调用 desktop_list_windows 与 desktop_ui_tree 获取目标窗口和精确控件坐标（优先控件树，辅以 desktop_screenshot 视觉核验）；② 严格遵守窗口作用域锁（windowScope）与步数上限（maxSteps）；③ 遇到敏感或不可逆系统操作先调用 ask_human 请人类确认。",
      desktop: {
        windowScope: "",
        maxSteps: 25,
        captureEveryStep: true,
        allowLaunchApp: false,
      },
      exposedControls: [
        {
          key: "windowScope",
          label: "窗口作用域锁",
          type: "text",
          defaultValue: "",
          bindPath: "desktop.windowScope",
          showOnCard: true,
        },
        {
          key: "maxSteps",
          label: "最大操控步数",
          type: "number",
          defaultValue: 25,
          min: 1,
          max: 200,
          step: 1,
          bindPath: "desktop.maxSteps",
          showOnCard: true,
        },
        {
          key: "captureEveryStep",
          label: "每步自动截屏",
          type: "boolean",
          defaultValue: true,
          bindPath: "desktop.captureEveryStep",
          showOnCard: true,
        },
      ],
    },
    {
      nameEn: "Desktop Operator",
      descriptionEn: "Control local Windows desktop applications via UI Automation tree, screenshots, and guarded mouse/keyboard actions.",
      usageHintEn: "Requires global desktop control enabled. Always configure desktop.windowScope to lock target window.",
    },
    {
      annotation: {
        summary: "带完整安全护栏的本地桌面操作员（高危能力，需在设置中开启桌面控制总开关）",
        notes: "强烈建议配置窗口作用域锁（如仅允许操作某软件），支持每步自动截屏与 Ctrl+Shift+Alt+X / 屏幕左上角急停。",
        tags: ["电脑控制", "桌面自动化", "CUA"],
      },
      aiPrompt:
        "Use builtin:desktop-operator for local OS GUI tasks via desktop_* tools (desktop_observe + UIA patterns first, visual coords + inspect_region fallback). Always set config.desktop.windowScope and reasonable maxSteps.",
    },
  ),
  prefab(
    "builtin:app-specialist",
    "应用专员服务节点",
    "按应用分设的独一桌面应用专员服务卡（同图内每个 appId 独一，与中控台及 AI 助手共用同一优先级工单队列与自主安全守门）",
    "agent",
    "robot",
    "worker",
    {
      label: "微信专员",
      persona: "向绑定的独一应用专员派发结构化工单，由专员自主排队、查手册、安全守门并验真回执。",
      toolMode: "readonly",
      tools: [],
      outputContract: { mode: "text" },
      appSpecialist: {
        appId: "wechat",
        defaultMode: "read",
        priority: "normal",
      },
      ports: {
        inputs: [{ id: "in", label: "工单任务", dataType: "text", multiple: true }],
        outputs: [{ id: "out", label: "专员回执", dataType: "text" }],
      },
    },
    {
      nameEn: "App Specialist Service Node",
      descriptionEn:
        "Unique per-app specialist service card on canvas (at most one per appId per graph). Routes incoming tasks into the singleton AppSpecialistRuntime priority queue with autonomous safety guarding.",
      usageHintEn:
        "Set overrides.appSpecialist.appId (e.g. 'wechat', 'netease', 'zcode') and defaultMode ('read' | 'write'). Multiple different appIds can coexist on one canvas.",
    },
    {
      annotation: {
        summary: "独一桌面应用专员服务卡（模式 4：按应用分设，同应用全图独一，跨应用自由共存并行）",
        notes: "画布上可为每款应用（如微信、网易云音乐、ZCode）各放置 1 张独一专员服务卡；业务节点既可连线派单，也可在运行时通过 app_specialist_dispatch 无线派单，统一走同一安全守门队列。",
        tags: ["应用专员", "无头操控", "独一服务", "模式4"],
      },
      aiPrompt:
        "Use builtin:app-specialist to place a unique per-app specialist service node (one per appId per graph). Configure overrides.appSpecialist = { appId, defaultMode, targetHint, priority }.",
    },
  ),
];
