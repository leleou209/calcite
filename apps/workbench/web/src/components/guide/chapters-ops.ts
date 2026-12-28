/**
 * 使用手册 · 第五大类（底部运行控制台 / 工作台设置与排障）、界面速查表与页签映射器。
 */
import type { WorkbenchTabKind } from "../../lib/workbench-tabs.ts";
import type { BuiltinComponentTab } from "../../store/interaction-store.ts";
import type { UiIconName } from "../icons.tsx";
import type {
  GuideConcreteChapterId,
  GuideManualCategory,
  GuideManualChapter,
  GuideManualChapterId,
  GuideScreenSection,
  ScreenCheatSheetDef,
} from "./types.ts";

export const GUIDE_MANUAL_CATEGORIES: readonly GuideManualCategory[] = [
  {
    id: "onboarding",
    code: "01",
    icon: "compass",
    titleZh: "一、工作台总览与上手",
    titleEn: "1. Overview & Getting Started",
    summaryZh: "4 步跑通首条产线，摸清顶栏、左侧三书签、多页签、右侧抽屉与底部常驻栏的分工。",
    summaryEn: "Run your first pipeline in 4 steps and learn how the five workbench zones connect.",
  },
  {
    id: "pipelines",
    code: "02",
    icon: "workflow",
    titleZh: "二、项目、产线与节点编排",
    titleEn: "2. Projects, Pipelines & Prefabs",
    summaryZh: "本地目录与多根资源挂载、画布编排与检查器覆写、版本分支快照、预制件工厂与组合复用。",
    summaryEn: "Local projects, multi-root resources, canvas authoring, version/branch history, and Prefab Factory.",
  },
  {
    id: "automation",
    code: "03",
    icon: "activity",
    titleZh: "三、多 Agent 协作与自动化",
    titleEn: "3. Multi-Agent Swarm & Automation",
    summaryZh: "任务作战室并发写码与 Worktree 验收、AI 助手 5 档改图与选区批注、定时与事件触发器。",
    summaryEn: "Parallel Mission Room with worktree landing, 5-tier AI Assistant & annotations, and scheduled/event triggers.",
  },
  {
    id: "workbench-tools",
    code: "04",
    icon: "layers",
    titleZh: "四、六大内置工作台工具",
    titleEn: "4. Six Built-in Workbench Tools",
    summaryZh: "原生整页工具：编辑器、数据知识库、终端网格、内嵌浏览器、应用专员与本机桌面操控。",
    summaryEn: "Native full-tab tools: Editor, Data & Knowledge, Terminal Grid, Browser, App Specialists, and Desktop Control.",
  },
  {
    id: "runtime-settings",
    code: "05",
    icon: "settings",
    titleZh: "五、运行控制台、设置与排障",
    titleEn: "5. Run Console, Settings & Diagnostics",
    summaryZh: "底部全局常驻控制台（7 大观测视图）、工作台 6 大设置分区与高频问题快速定位。",
    summaryEn: "Global persistent bottom console (7 views), all 6 Settings areas, and quick troubleshooting.",
  },
];

export const OPS_MANUAL_CHAPTERS: readonly GuideManualChapter[] = [
  {
    id: "bottom-console",
    categoryId: "runtime-settings",
    icon: "sliders",
    navZh: "底部运行控制台",
    navEn: "Bottom Run Console",
    entryZh: "窗口底部全局常驻控制条 · 快捷键 Ctrl+J 展开/收起",
    entryEn: "Persistent bottom bar across all tabs · Ctrl+J to toggle",
    titleZh: "跨页签全局常驻控制条与 7 大观测验收视图",
    titleEn: "Global Persistent Bar & 7 Execution Views",
    summaryZh: "无论切到编辑器、终端还是浏览器，底栏始终常驻显示当前项目/产线的运行态，按 Ctrl+J 一键拉起全套运行观测台。",
    summaryEn: "Stay on top of active runs from any tab via the persistent bottom dock, expanding via Ctrl+J into 7 inspection views.",
    steps: [
      {
        titleZh: "折叠态底栏：一眼掌控全局状态",
        titleEn: "Collapsed Dock Bar: Always-On Telemetry",
        detailZh: "底栏左侧显示当前作用范围胶囊「项目 / 产线」（点击跳回对应画布）以及一键「运行 / 恢复 / 停止」按钮；右侧实时显示「待处理审批」数量与「操机就绪 / 已急停」状态灯，拉动顶边可自由拖拽控制台高度。",
        detailEn: "The left side shows your active `Project / Pipeline` scope pill (click to jump back) and Run/Resume/Stop controls; the right tracks pending approvals and Desktop Control status. Drag the top edge to resize.",
      },
      {
        titleZh: "执行态三视图：步骤输出 / 实时过程 / 耗时与费用",
        titleEn: "Live Views: Step Outputs, Live Stream & Timing/Cost",
        detailZh: "①「步骤输出」：查看每个节点吐出的文本与端口值，支持就地改写输出并 Pin 锁定，之后局部重跑下游验证；②「实时过程」：流式观看模型思考与工具调用；③「耗时与费用」：效率瀑布图一目了然定位慢节点与 Token 消耗大户。",
        detailEn: "Inspect/edit/Pin node outputs in Step Outputs to replay downstream cheaply, watch live tool calls in Live Stream, and spot latency or token hotspots in Timing & Cost.",
      },
      {
        titleZh: "留档验收四视图：运行记录 / 产物与证据 / 运行对比 / 人工审批",
        titleEn: "Ledger Views: Run History, Artifacts, Run Diff & Approvals",
        detailZh: "④「运行记录」：回溯全项目历次运行状态；⑤「产物与证据」：集中浏览生成的文件、图片与代码 Diff；⑥「运行对比」：左右并排比较两次执行的输出与费用变化；⑦「人工审批」：集中处理所有暂停等待人工放行或驳回的闸门节点。",
        detailEn: "Review past executions in Run History, browse files/diffs in Artifacts, compare two runs side by side in Run Diff, and approve or reject paused gates in Approvals.",
      },
    ],
    actions: [
      { target: "console", labelZh: "展开底部控制台", labelEn: "Open Bottom Console", primary: true },
    ],
  },
  {
    id: "settings-troubleshooting",
    categoryId: "runtime-settings",
    icon: "settings",
    navZh: "工作台设置与排障",
    navEn: "Settings & Diagnostics",
    entryZh: "空页签中心 / 左下角设置齿轮 · 快捷键 Ctrl+,",
    entryEn: "Empty hub / Bottom-left gear · Ctrl+,",
    titleZh: "6 大设置分区与高频问题快速排障",
    titleEn: "All 6 Settings Areas & Common Troubleshooting",
    summaryZh: "所有模型密钥、代理分流、MCP 扩展、内置组件偏好与外观主题全部本机落盘；遇到缓存、限流或快捷键疑惑按下方排查。",
    summaryEn: "All keys, proxy rules, MCP extensions, component preferences, and themes stay local on disk—plus answers to the most frequent runtime questions.",
    steps: [
      {
        titleZh: "工作台设置 6 大分区一览",
        titleEn: "Six Settings Sections at a Glance",
        detailZh: "按 Ctrl+, 打开工作台设置：①「模型与密钥」管理服务商 Key/订阅、载入模型清单、默认/助手/指挥官模型与思考深度；②「扩展与 MCP」接入外部 MCP 服务与自定义工具；③「内置组件」配置编辑器、终端、浏览器与协同表开关和偏好；④「网络代理」设定只让指定模型或域名走代理的分流规则；⑤「运行环境」查看本机能力与电脑操控护栏；⑥「外观与语言」切换主题配色、画布点阵与中英文。",
        detailEn: "Press Ctrl+, to configure (1) Models & Keys (providers, loaded catalog, default/assistant/commander routing, thinking level), (2) Extensions & MCP, (3) Built-in Component prefs, (4) Network Proxy routing, (5) Environment & Desktop Guardrails, and (6) Appearance & Language.",
      },
      {
        titleZh: "为什么点击运行后某些节点直接跳过？",
        titleEn: "Why Did Some Nodes Skip During Execution?",
        detailZh: "方解石默认按上游输入与配置哈希复用已有步骤缓存；若在底部控制台给某节点点了「Pin 锁定」，也会固定沿用锁定输出。如需强制重算，右键节点选「从该节点重跑」或在底部「步骤输出」取消 Pin。",
        detailEn: "Calcite reuses cached step outputs when inputs/config are unchanged or when a node is Pinned. Right-click -> Replay From Here or unpin the node in Step Outputs to recompute.",
      },
      {
        titleZh: "模型超时、422 未配置或额度耗尽怎么办？",
        titleEn: "Model Timeout, Unconfigured 422, or Quota Errors",
        detailZh: "先到「模型与密钥」确认对应服务商已配置且模型已勾选载入，再到「网络代理」检查对应服务商域名是否走通。给节点或指挥官配好备用模型后，单凭据限流只隔离该凭据，不会阻塞其他健康模型。",
        detailEn: "Verify provider keys and loaded models in Models & Keys, check proxy rules in Network Proxy, and configure ordered fallback models for credential-scoped failover.",
      },
      {
        titleZh: "改了画布参数没同步 & 快捷键冲突说明",
        titleEn: "Node Override Sync & Key Shortcut Rules",
        detailZh: "画布修改默认是「本节点个性覆写」，点检查器底部「推回预制件」才会更新其他产线。快捷键方面：Ctrl+B 在未选中节点时收放左侧栏（选中节点时切换旁路）；Esc 逐层关闭弹窗或退出预制件工厂编辑模式。",
        detailEn: "Canvas edits are per-node overrides until you click Push to Prefab. Ctrl+B toggles the left sidebar when nothing is selected (or bypasses selected nodes); Esc closes modals or exits Factory Edit mode.",
      },
    ],
    actions: [
      { target: "settings", labelZh: "打开工作台设置", labelEn: "Open Settings", primary: true },
      { target: "console", labelZh: "查看运行日志", labelEn: "Inspect Console" },
    ],
  },
];

export const BUILTIN_TOOLS: ReadonlyArray<{
  tab: BuiltinComponentTab;
  icon: UiIconName;
  zh: string;
  en: string;
}> = [
  { tab: "editor", icon: "code", zh: "编辑器", en: "Editor" },
  { tab: "browser", icon: "browser", zh: "浏览器", en: "Browser" },
  { tab: "terminal", icon: "terminal", zh: "终端", en: "Terminal" },
  { tab: "collab-table", icon: "database", zh: "数据知识库", en: "Data & Knowledge" },
  { tab: "app-specialists", icon: "robot", zh: "应用专员", en: "App Specialists" },
  { tab: "desktop", icon: "monitor", zh: "桌面操控", en: "Desktop Control" },
];

export const SCREEN_SHEETS: readonly ScreenCheatSheetDef[] = [
  {
    id: "canvas",
    labelZh: "画布",
    labelEn: "Canvas",
    anchors: [
      {
        zh: "双击画布空白或按 Ctrl+K 快速添加节点，也可点画布左上角「节点库」拖拽预制件入图。",
        en: "Double-click empty canvas or press Ctrl+K to add nodes, or drag prefabs from the top-left Node Library drawer.",
      },
      {
        zh: "拖出端口放到空白处按类型推荐下游节点；选中连线按 Delete 即可断开。",
        en: "Drop a wire onto empty canvas for type-matched next nodes; select a wire and press Delete to remove.",
      },
      {
        zh: "点左下角或底部常驻栏「运行」直跑产线；双击子流程下钻，选中节点在右侧调整配置或推回预制件。",
        en: "Run from the canvas dock or persistent bottom bar; double-click subflows to drill in, and override or push prefab changes in the Inspector.",
      },
    ],
    shortcuts: [
      { keys: ["Ctrl+K", "双击空白"], zh: "命令面板 / 快速添加节点", en: "Command palette / add node" },
      { keys: ["Space + 拖拽"], zh: "临时平移画布视口", en: "Pan canvas viewport" },
      { keys: ["F", "Ctrl+0"], zh: "自适应缩放至全图", en: "Fit pipeline to viewport" },
      { keys: ["Ctrl+S"], zh: "保存产线新版本", en: "Save pipeline version" },
      { keys: ["Ctrl+B"], zh: "有选中节点旁路 / 无选中收放左栏", en: "Bypass selected node / toggle left sidebar" },
      { keys: ["Ctrl+I"], zh: "收放右侧 AI 助手 / 治理面板", en: "Toggle right AI Assistant / Governance" },
      { keys: ["Ctrl+J"], zh: "展开或收起底部控制台", en: "Toggle bottom console" },
      { keys: ["R"], zh: "顺时针旋转选中节点端口 90°", en: "Rotate selected node ports 90°" },
      { keys: ["?"], zh: "查看画布快捷键浮层", en: "Show canvas shortcuts overlay" },
    ],
  },
  {
    id: "missions",
    labelZh: "任务作战室",
    labelEn: "Mission Room",
    anchors: [
      {
        zh: "顶部一句话发起任务，选「自动组队」（临时工人池不污染画布）或「当前画布团队」。",
        en: "Launch with one goal using Auto-Assemble (ephemeral worker pool) or Current Canvas Team.",
      },
      {
        zh: "中间「共享协作留言板」实时流式呈现成员动态，用 @成员 或 @all 随时唤醒或中途纠偏。",
        en: "Watch live tool streams on the shared board and mention @member or @all to steer mid-flight.",
      },
      {
        zh: "右侧核对证据引用、运行日志与 Worktree Diff，确认后一键三路合并落盘，丢弃副本零脏文件。",
        en: "Inspect clickable proofs and worktree diffs on the right, then 3-way merge or discard cleanly.",
      },
    ],
    shortcuts: [
      { keys: ["Ctrl+Enter"], zh: "发送留言板指令 / 中途纠偏", en: "Post board message / steer mission" },
      { keys: ["Ctrl+J"], zh: "展开或收起底部运行控制台", en: "Toggle bottom run console" },
    ],
  },
  {
    id: "factory",
    labelZh: "预制件工厂",
    labelEn: "Prefab Factory",
    anchors: [
      {
        zh: "左侧区分项目预制件与内置预制件，可派生新预制件并在右侧按状态预览外观。",
        en: "Separate Project Prefabs from Built-in Prefabs, fork freely, and preview visual states on the right.",
      },
      {
        zh: "默认互动模式（I）试调控件，切编辑模式（E）调尺寸端口，钢笔模式（P）绘自定义轮廓。",
        en: "Test controls in Interact (I), adjust geometry/ports in Edit (E), or draw shapes in Pen (P).",
      },
      {
        zh: "完成后点「放入当前画布」即可在产线中连线使用。",
        en: "Click Place on Canvas to drop your prefab straight into the active pipeline.",
      },
    ],
    shortcuts: [
      { keys: ["I"], zh: "互动模式（测试露出控件）", en: "Interact mode (test controls)" },
      { keys: ["E", "V"], zh: "编辑模式（调整元素与端口）", en: "Edit mode (layout & ports)" },
      { keys: ["P"], zh: "钢笔工具（绘制自定义轮廓）", en: "Pen tool (custom shape)" },
      { keys: ["G"], zh: "切换对齐辅助网格", en: "Toggle alignment grid" },
      { keys: ["C"], zh: "切换白模线框 / 渲染预览", en: "Toggle wireframe / render view" },
      { keys: ["0", "1"], zh: "重置视图 / 100% 原始缩放", en: "Reset view / 100% zoom" },
      { keys: ["Ctrl+S"], zh: "保存预制件修改", en: "Save prefab changes" },
      { keys: ["Ctrl+Z", "Ctrl+Shift+Z"], zh: "撤销 / 重做编辑步骤", en: "Undo / Redo edits" },
    ],
  },
  {
    id: "versions",
    labelZh: "版本与运行",
    labelEn: "Versions & Runs",
    anchors: [
      {
        zh: "Ctrl+S 固化不可变快照，可回溯节点变动或一键恢复；分支隔离并行实验。",
        en: "Ctrl+S freezes immutable snapshots; branches isolate parallel drafts and runs.",
      },
      {
        zh: "底部控制台聚合步骤输出、Pin 局部重跑、运行历史、产物、运行对比与人工审批。",
        en: "The bottom console combines step outputs, Pin replays, run history, artifacts, diffs, and approvals.",
      },
    ],
    shortcuts: [
      { keys: ["Ctrl+S"], zh: "保存当前产线为新版本", en: "Save pipeline as a new version" },
      { keys: ["Ctrl+J"], zh: "展开或收起底部运行控制台", en: "Toggle bottom run console" },
    ],
  },
  {
    id: "triggers",
    labelZh: "定时与触发",
    labelEn: "Triggers",
    anchors: [
      {
        zh: "按产线与助手归类统一管理 Cron 定时、挂载目录文件监听与本地 Webhook，支持画布触发节点与独立任务双模式。",
        en: "Manage Cron schedules, folder watchers, and local webhooks grouped by Pipeline and Assistant across both canvas nodes and standalone tasks.",
      },
      {
        zh: "支持防抖合并、冷却防环、并发策略（跳过/排队/并行）与失败自动升级 AI 诊断；点击触发项可定位画布节点或直达触发历史。",
        en: "Configure debounce, cooldown, concurrency (skip/queue/parallel), and auto-escalation to AI diagnosis; jump straight to canvas nodes or fire history.",
      },
      {
        zh: "按 Ctrl+I 打开 AI 助手即可口述创建、预览 Cron、启停、试跑或排查触发器（经 manage_triggers，Webhook 密钥全程脱敏）。",
        en: "Press Ctrl+I to create, preview Cron, toggle, test-fire, or audit triggers conversationally via manage_triggers with masked secrets.",
      },
    ],
    shortcuts: [
      { keys: ["Ctrl+I"], zh: "呼出 AI 助手口述编排/排查触发器", en: "Open AI Assistant to author/audit triggers" },
      { keys: ["Ctrl+J"], zh: "展开底部控制台查看触发后运行详情", en: "Toggle bottom console for triggered run details" },
    ],
  },
  {
    id: "editor-knowledge",
    labelZh: "编辑器与知识库",
    labelEn: "Editor & Knowledge",
    anchors: [
      {
        zh: "编辑器支持代码/Markdown 补全、图片裁剪旋转、音视频预览、白板、脚本假数据试跑与划词 AI 批注。",
        en: "Editor handles code/Markdown autocomplete, image crop/rotate, media, whiteboard, script dry-runs, and AI annotations.",
      },
      {
        zh: "数据知识库统一管理全局文件柜、项目文档、CSV/KV 表格、知识专著与项目协同表。",
        en: "Data & Knowledge unifies vault files, project docs, CSV/KV tables, playbooks, and Collab Tables.",
      },
    ],
    shortcuts: [
      { keys: ["Ctrl+E"], zh: "打开或切换工作区编辑器", en: "Open or switch to Editor" },
      { keys: ["Ctrl+S"], zh: "保存当前文档 / 表格修改", en: "Save active file or table" },
    ],
  },
  {
    id: "terminal-browser",
    labelZh: "终端与浏览器",
    labelEn: "Terminal & Browser",
    anchors: [
      {
        zh: "终端支持多页签网格分格布局、单格放大聚焦，以及顶栏群发广播一次下发多格命令。",
        en: "Terminal supports multi-tab split grids, cell zoom, and broadcast commands to multiple shells at once.",
      },
      {
        zh: "内嵌浏览器支持多标签、书签历史检索与独立登录分区，一键把当前网页存为画布网页源节点。",
        en: "Browser offers multi-tab browsing, bookmark/history search, session partitions, and one-click Web Source capture.",
      },
    ],
    shortcuts: [
      { keys: ["Ctrl+`"], zh: "打开或切换终端网格", en: "Open or switch to Terminal Grid" },
      { keys: ["Ctrl+C"], zh: "中断当前聚焦终端格进程", en: "Interrupt focused terminal cell" },
    ],
  },
  {
    id: "specialists-desktop",
    labelZh: "专员与桌面操控",
    labelEn: "Specialists & Desktop",
    anchors: [
      {
        zh: "应用专员支持观察 / 画布接管 / 框选标注三种舞台模式、带坐标派单与虚拟显示器（VDD）托管。",
        en: "App Specialists provide Watch/Takeover/Annotate modes, annotated ticket dispatch, and VDD staging.",
      },
      {
        zh: "桌面操控总开关默认关闭，仅对显式授予 desktop_* 的节点生效，并支持窗口作用域锁与截屏留痕。",
        en: "Desktop Control is off by default, requires explicit desktop_* node opt-in, and supports window locks & step screenshots.",
      },
    ],
    shortcuts: [
      { keys: ["Ctrl+Shift+Alt+X"], zh: "全局急停桌面操控（瞬间拦截全部键鼠）", en: "Global emergency stop for Desktop Control" },
    ],
  },
  {
    id: "tools",
    labelZh: "设置与全局",
    labelEn: "Settings & Global",
    anchors: [
      {
        zh: "工作台设置涵盖 6 大分区：模型与密钥、扩展与 MCP、内置组件、网络代理、运行环境、外观与语言。",
        en: "Settings covers 6 areas: Models & Keys, Extensions & MCP, Built-in Components, Network Proxy, Environment, and Appearance.",
      },
      {
        zh: "全部配置均保存在本机工作区目录；多页签与底部运行控制台跨视图持续保活。",
        en: "All configuration is stored locally; tabs and the global bottom console stay live across views.",
      },
    ],
    shortcuts: [
      { keys: ["Ctrl+1~9"], zh: "按序切换顶部工作台页签", en: "Switch workbench tabs by index" },
      { keys: ["Ctrl+W", "Ctrl+Tab"], zh: "关闭当前页签 / 轮切页签", en: "Close tab / cycle active tab" },
      { keys: ["Ctrl+,"], zh: "打开工作台设置页签", en: "Open Workbench Settings" },
      { keys: ["Ctrl+I"], zh: "收放右侧 AI 助手抽屉", en: "Toggle AI Assistant drawer" },
      { keys: ["Ctrl+J"], zh: "展开或收起底部运行控制台", en: "Toggle bottom run console" },
      { keys: ["Ctrl+Shift+Alt+X"], zh: "急停桌面操控（全局拦截键鼠）", en: "Emergency stop Desktop Control" },
    ],
  },
];

export function resolveGuideScreenSection(tabKind: WorkbenchTabKind | null | undefined): GuideScreenSection {
  if (tabKind === "missions") return "missions";
  if (tabKind === "factory") return "factory";
  if (tabKind === "versions") return "versions";
  if (tabKind === "triggers") return "triggers";
  if (tabKind === "editor" || tabKind === "data-knowledge") return "editor-knowledge";
  if (tabKind === "terminal" || tabKind === "browser") return "terminal-browser";
  if (tabKind === "app-specialists" || tabKind === "desktop") return "specialists-desktop";
  if (tabKind === "settings") return "tools";
  return "canvas";
}

export function resolveInitialManualChapter(tabKind: WorkbenchTabKind | null | undefined): GuideManualChapterId {
  const map: Partial<Record<WorkbenchTabKind, GuideConcreteChapterId>> = {
    missions: "missions",
    factory: "prefab-factory",
    versions: "versions-branches",
    triggers: "triggers",
    editor: "tool-editor",
    "data-knowledge": "tool-knowledge",
    terminal: "tool-terminal",
    browser: "tool-browser",
    "app-specialists": "tool-specialists",
    desktop: "tool-desktop",
    settings: "settings-troubleshooting",
  };
  if (tabKind && map[tabKind]) return map[tabKind]!;
  return "overview";
}
