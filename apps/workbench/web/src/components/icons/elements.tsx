/**
 * 元素 / 节点图标库（自定义预制件的「图标名」单一事实源）。
 *
 * 设计目标：
 * - 所有节点、预制件、素材、工具、交付物都有结构化矢量图标，替代 emoji 与 Unicode 颜文字；
 * - `Prefab.icon` 只存 ASCII 图标名（如 `agent` / `media-image`），展示层统一走 `ElementIcon`；
 * - 兼容历史工作区里已经落盘的 emoji（通过码点解析表映射到新图标名，绝不把 emoji 直接渲染出来）；
 * - 图标目录按功能分组，供「元素自定义 → 图标选择器」直接消费，并预留尚未用到的扩展元素。
 */
import type { ReactNode } from "react";
import type { NodeClassId, PrefabAssetKind } from "../../types.ts";
import { CalciteMark } from "./brand.tsx";
import { IconSvg, type IconProps } from "./base.tsx";
import { UI_ICON_DEFS, type UiIconName } from "./ui.tsx";

const u = (name: UiIconName): ReactNode => UI_ICON_DEFS[name];

const sparkle = (
  <path
    d="M18.6 2.8l.9 2.2 2.2.9-2.2.9-.9 2.2-.9-2.2-2.2-.9 2.2-.9.9-2.2Z"
    fill="currentColor"
    stroke="none"
  />
);

export const ELEMENT_ICON_DEFS = {
  /* ── AI 与角色 ─────────────────────────────────────────────── */
  agent: u("robot"),
  assistant: u("sparkles"),
  planner: u("clipboard-list"),
  researcher: u("compass"),
  coder: u("code"),
  writer: u("edit"),
  translator: u("messages"),
  critic: u("badge-check"),
  verifier: u("shield-check"),
  judge: u("scale"),
  model: u("brain"),
  prompt: u("message"),
  experiment: u("flask"),
  "media-image": (
    <>
      <rect x="3" y="4" width="16" height="16" rx="2.6" />
      <circle cx="8.6" cy="9.4" r="1.5" />
      <path d="m19 15.4-5-5-6.6 6.6M14 14l-2-2-5.4 5.4" />
      {sparkle}
    </>
  ),
  "media-video": (
    <>
      <path d="M3 9.4h16v10.2H3V9.4Z" />
      <path d="m3.6 9.4 1.3-4.1 15.4-1.2-1.4 5.3" />
      <path d="m8.6 3.9 3.1 4.8M14.2 3.5l3.1 4.8" />
      {sparkle}
    </>
  ),
  "media-audio": (
    <>
      <path d="M4 10.2v3.6M7.2 7.4v9.2M10.4 4.6v14.8M13.6 7.8v8.4M16.8 5.4v13.2" />
      {sparkle}
    </>
  ),

  /* ── 输入与素材 ───────────────────────────────────────────── */
  resource: u("inbox"),
  text: u("file-text"),
  document: u("file"),
  table: u("table"),
  slides: u("presentation"),
  image: u("image"),
  gallery: u("images"),
  video: u("video"),
  film: u("film"),
  audio: u("audio-wave"),
  music: u("music"),
  voice: u("mic"),
  file: u("files"),
  attachment: u("paperclip"),
  folder: u("folder"),
  archive: u("archive"),
  database: u("database"),
  knowledge: u("book-open"),
  memory: (
    <>
      <ellipse cx="12" cy="5.5" rx="7" ry="2.5" />
      <path d="M5 5.5v6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-6M5 11.5v6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-6" />
      {sparkle}
    </>
  ),
  web: u("globe"),
  browser: u("browser"),
  api: u("server"),
  clipboard: u("clipboard"),
  inbox: u("inbox"),

  /* ── 工具与脚本 ───────────────────────────────────────────── */
  script: u("terminal"),
  tool: u("wrench"),
  code: u("code"),
  git: u("git-branch"),
  package: u("package"),
  search: u("search"),
  transform: u("wand"),
  split: u("split"),
  merge: u("merge"),
  filter: u("filter"),
  loop: u("repeat"),
  timer: u("timer"),
  schedule: u("calendar"),
  trigger: u("zap"),
  wiring: u("plug"),
  cable: u("cable"),

  /* ── 流程与编排 ───────────────────────────────────────────── */
  chamber: u("cpu"),
  subgraph: u("workflow"),
  gate: u("user-check"),
  board: (
    <>
      <rect x="3" y="4" width="18" height="14" rx="2.2" />
      <path d="m7 13 3-3 2.4 2.2 4.6-4.8M3 18h18M8 21h8" />
    </>
  ),
  vision: (
    <>
      <path d="M2.6 12S6 5.7 12 5.7 21.4 12 21.4 12 18 18.3 12 18.3 2.6 12 2.6 12Z" />
      <circle cx="12" cy="12" r="3.1" />
      <path d="M4 4.2V8M4 4.2h3.8M20 4.2V8M20 4.2h-3.8M4 19.8V16M4 19.8h3.8M20 19.8V16M20 19.8h-3.8" />
    </>
  ),
  ocr: (
    <>
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
      <path d="M7.4 11.4h9.2M7.4 14.4h9.2M7.4 17.4h5.4" />
    </>
  ),
  vector: u("pen-tool"),
  "3d": u("box"),
  "audio-gen": u("audio-wave"),

  /* ── 输出与交付 ───────────────────────────────────────────── */
  delivery: u("send"),
  output: u("package"),
  save: u("save"),
  download: u("download"),
  preview: u("eye"),
  print: u("printer"),
  share: u("share"),
  cloud: u("cloud"),
  email: u("mail"),
  message: u("message"),
  notification: u("bell"),
  security: u("shield"),
  key: u("key"),
  analytics: u("chart-bar"),
  report: u("chart-line"),
  monitor: u("activity"),

  /* ── 媒体与设备 ───────────────────────────────────────────── */
  camera: u("camera"),
  screen: u("monitor"),
  desktop: (
    <>
      <rect x="3" y="4" width="18" height="12.4" rx="2.2" />
      <path d="M8.4 20h7.2M12 16.4V20" />
      <path d="M14.6 9.8 20 13.2l-2.2.7 1.1 2.4-1.5.7-1.1-2.4-1.7 1.7-1-6.5Z" fill="currentColor" stroke="none" />
    </>
  ),
  mobile: u("smartphone"),
  server: u("server"),
  storage: u("hard-drive"),
  network: u("network"),
  wifi: u("wifi"),
  bug: u("bug"),
  test: u("test-tube"),
  deploy: u("rocket"),

  /* ── 团队与通用 ───────────────────────────────────────────── */
  team: u("users"),
  human: u("user"),
  approval: u("badge-check"),
  alert: u("alert"),
  spark: u("sparkles"),
  box: u("box"),
  crystal: null,
} as const satisfies Record<string, ReactNode | null>;

export type ElementIconName = keyof typeof ELEMENT_ICON_DEFS;

export type ElementIconCategoryId = "ai" | "input" | "media" | "tool" | "flow" | "output" | "system" | "general";

export interface ElementIconCategory {
  id: ElementIconCategoryId;
  label: string;
  labelEn: string;
}

export const ELEMENT_ICON_CATEGORIES: readonly ElementIconCategory[] = Object.freeze([
  { id: "ai", label: "AI 与角色", labelEn: "AI & Roles" },
  { id: "input", label: "输入与素材", labelEn: "Inputs & Assets" },
  { id: "media", label: "媒体与创作", labelEn: "Media & Creation" },
  { id: "tool", label: "工具与脚本", labelEn: "Tools & Scripts" },
  { id: "flow", label: "流程与编排", labelEn: "Flow & Orchestration" },
  { id: "output", label: "输出与交付", labelEn: "Output & Delivery" },
  { id: "system", label: "系统与连接", labelEn: "System & Connectivity" },
  { id: "general", label: "通用与品牌", labelEn: "General & Brand" },
]);

export interface ElementIconMeta {
  name: ElementIconName;
  label: string;
  labelEn: string;
  category: ElementIconCategoryId;
  keywords?: readonly string[];
}

/** 图标选择器目录：顺序即展示顺序，覆盖当前全部节点类别并预留扩展元素。 */
export const ELEMENT_ICON_CATALOG: readonly ElementIconMeta[] = Object.freeze([
  { name: "agent", label: "AI 角色", labelEn: "AI Agent", category: "ai", keywords: ["bot", "worker", "角色"] },
  { name: "assistant", label: "AI 助手", labelEn: "AI Assistant", category: "ai", keywords: ["spark", "助手"] },
  { name: "planner", label: "规划器", labelEn: "Planner", category: "ai", keywords: ["plan", "计划"] },
  { name: "researcher", label: "调研员", labelEn: "Researcher", category: "ai", keywords: ["research", "检索"] },
  { name: "coder", label: "代码工程师", labelEn: "Coder", category: "ai", keywords: ["code", "开发"] },
  { name: "writer", label: "写作角色", labelEn: "Writer", category: "ai", keywords: ["write", "文案"] },
  { name: "translator", label: "翻译角色", labelEn: "Translator", category: "ai", keywords: ["translate", "双语"] },
  { name: "critic", label: "评审员", labelEn: "Critic", category: "ai", keywords: ["review", "审阅"] },
  { name: "verifier", label: "验收台", labelEn: "Verifier", category: "ai", keywords: ["verify", "质检"] },
  { name: "judge", label: "对比评审", labelEn: "Judge", category: "ai", keywords: ["judge", "择优"] },
  { name: "model", label: "模型", labelEn: "Model", category: "ai", keywords: ["llm", "推理"] },
  { name: "prompt", label: "提示词", labelEn: "Prompt", category: "ai", keywords: ["instruction", "指令"] },
  { name: "experiment", label: "实验", labelEn: "Experiment", category: "ai", keywords: ["lab", "试跑"] },
  { name: "media-image", label: "图像生成", labelEn: "Image Gen", category: "ai", keywords: ["draw", "绘图"] },
  { name: "media-video", label: "视频生成", labelEn: "Video Gen", category: "ai", keywords: ["film", "成片"] },
  { name: "media-audio", label: "音频生成", labelEn: "Audio Gen", category: "ai", keywords: ["voice", "配音"] },

  { name: "resource", label: "素材源", labelEn: "Resource", category: "input", keywords: ["source", "输入"] },
  { name: "text", label: "文本", labelEn: "Text", category: "input", keywords: ["txt", "文案"] },
  { name: "document", label: "文档", labelEn: "Document", category: "input", keywords: ["doc", "pdf"] },
  { name: "table", label: "表格", labelEn: "Table", category: "input", keywords: ["sheet", "excel"] },
  { name: "slides", label: "演示文稿", labelEn: "Slides", category: "input", keywords: ["ppt", "幻灯片"] },
  { name: "image", label: "图片", labelEn: "Image", category: "input", keywords: ["photo", "图片"] },
  { name: "gallery", label: "图片组", labelEn: "Gallery", category: "input", keywords: ["album", "图集"] },
  { name: "video", label: "视频素材", labelEn: "Video", category: "input", keywords: ["movie", "视频"] },
  { name: "film", label: "影片", labelEn: "Film", category: "media", keywords: ["movie", "成片"] },
  { name: "audio", label: "音频素材", labelEn: "Audio", category: "input", keywords: ["sound", "声音"] },
  { name: "music", label: "音乐", labelEn: "Music", category: "media", keywords: ["music", "配乐"] },
  { name: "voice", label: "语音", labelEn: "Voice", category: "media", keywords: ["mic", "录音"] },
  { name: "file", label: "文件组", labelEn: "Files", category: "input", keywords: ["files", "附件"] },
  { name: "attachment", label: "附件", labelEn: "Attachment", category: "input", keywords: ["clip", "回形针"] },
  { name: "folder", label: "目录", labelEn: "Folder", category: "input", keywords: ["dir", "文件夹"] },
  { name: "archive", label: "归档", labelEn: "Archive", category: "input", keywords: ["zip", "存档"] },
  { name: "database", label: "数据库", labelEn: "Database", category: "input", keywords: ["db", "数据"] },
  { name: "knowledge", label: "知识库", labelEn: "Knowledge", category: "input", keywords: ["book", "资料"] },
  { name: "memory", label: "记忆库", labelEn: "Memory", category: "input", keywords: ["memory", "错题本"] },
  { name: "web", label: "网页", labelEn: "Web", category: "input", keywords: ["url", "链接"] },
  { name: "browser", label: "浏览器", labelEn: "Browser", category: "input", keywords: ["web", "网页"] },
  { name: "api", label: "接口", labelEn: "API", category: "input", keywords: ["http", "服务"] },
  { name: "clipboard", label: "剪贴板", labelEn: "Clipboard", category: "input", keywords: ["paste", "粘贴"] },
  { name: "inbox", label: "收件箱", labelEn: "Inbox", category: "input", keywords: ["inbox", "收件"] },

  { name: "board", label: "白板", labelEn: "Whiteboard", category: "media", keywords: ["draw", "画板"] },
  { name: "vision", label: "视觉识别", labelEn: "Vision", category: "media", keywords: ["eye", "看图"] },
  { name: "ocr", label: "文字识别", labelEn: "OCR", category: "media", keywords: ["scan", "扫描"] },
  { name: "vector", label: "矢量绘制", labelEn: "Vector", category: "media", keywords: ["pen", "路径"] },
  { name: "3d", label: "三维资产", labelEn: "3D Asset", category: "media", keywords: ["mesh", "模型"] },
  { name: "audio-gen", label: "音频处理", labelEn: "Audio Tool", category: "media", keywords: ["wave", "波形"] },
  { name: "camera", label: "相机", labelEn: "Camera", category: "media", keywords: ["photo", "拍摄"] },

  { name: "script", label: "工具与脚本", labelEn: "Script", category: "tool", keywords: ["terminal", "命令"] },
  { name: "tool", label: "工具", labelEn: "Tool", category: "tool", keywords: ["wrench", "扳手"] },
  { name: "code", label: "代码", labelEn: "Code", category: "tool", keywords: ["code", "程序"] },
  { name: "git", label: "版本分支", labelEn: "Git", category: "tool", keywords: ["branch", "分支"] },
  { name: "package", label: "打包", labelEn: "Package", category: "tool", keywords: ["pack", "组合"] },
  { name: "search", label: "检索", labelEn: "Search", category: "tool", keywords: ["find", "查找"] },
  { name: "transform", label: "转换", labelEn: "Transform", category: "tool", keywords: ["transform", "处理"] },
  { name: "split", label: "分流", labelEn: "Split", category: "tool", keywords: ["split", "拆分"] },
  { name: "merge", label: "合流", labelEn: "Merge", category: "tool", keywords: ["merge", "合并"] },
  { name: "filter", label: "筛选", labelEn: "Filter", category: "tool", keywords: ["filter", "条件"] },
  { name: "loop", label: "循环", labelEn: "Loop", category: "tool", keywords: ["repeat", "返工"] },
  { name: "timer", label: "计时", labelEn: "Timer", category: "tool", keywords: ["timer", "超时"] },
  { name: "schedule", label: "定时", labelEn: "Schedule", category: "tool", keywords: ["cron", "日历"] },
  { name: "trigger", label: "触发器", labelEn: "Trigger", category: "tool", keywords: ["zap", "事件"] },

  { name: "chamber", label: "预制室", labelEn: "Chamber", category: "flow", keywords: ["chip", "芯片"] },
  { name: "subgraph", label: "子流程", labelEn: "Subgraph", category: "flow", keywords: ["subgraph", "引用"] },
  { name: "gate", label: "人工闸门", labelEn: "Human Gate", category: "flow", keywords: ["approve", "审批"] },
  { name: "wiring", label: "布线", labelEn: "Wiring", category: "flow", keywords: ["plug", "接线"] },
  { name: "cable", label: "线缆", labelEn: "Cable", category: "flow", keywords: ["wire", "走线"] },

  { name: "delivery", label: "交付", labelEn: "Delivery", category: "output", keywords: ["deliver", "成果"] },
  { name: "output", label: "产物", labelEn: "Output", category: "output", keywords: ["result", "结果"] },
  { name: "save", label: "保存", labelEn: "Save", category: "output", keywords: ["disk", "落盘"] },
  { name: "download", label: "下载", labelEn: "Download", category: "output", keywords: ["export", "导出"] },
  { name: "preview", label: "预览", labelEn: "Preview", category: "output", keywords: ["eye", "查看"] },
  { name: "print", label: "打印", labelEn: "Print", category: "output", keywords: ["paper", "纸质"] },
  { name: "share", label: "分享", labelEn: "Share", category: "output", keywords: ["share", "分发"] },
  { name: "cloud", label: "云端", labelEn: "Cloud", category: "output", keywords: ["cloud", "远程"] },

  { name: "email", label: "邮件", labelEn: "Email", category: "system", keywords: ["mail", "通知"] },
  { name: "message", label: "消息", labelEn: "Message", category: "system", keywords: ["chat", "对话"] },
  { name: "notification", label: "通知", labelEn: "Notification", category: "system", keywords: ["bell", "提醒"] },
  { name: "security", label: "安全", labelEn: "Security", category: "system", keywords: ["shield", "防护"] },
  { name: "key", label: "密钥", labelEn: "Key", category: "system", keywords: ["token", "凭证"] },
  { name: "analytics", label: "分析", labelEn: "Analytics", category: "system", keywords: ["chart", "统计"] },
  { name: "report", label: "报告", labelEn: "Report", category: "system", keywords: ["chart", "报表"] },
  { name: "monitor", label: "监控", labelEn: "Monitor", category: "system", keywords: ["activity", "指标"] },
  { name: "screen", label: "屏幕", labelEn: "Screen", category: "system", keywords: ["display", "显示"] },
  { name: "desktop", label: "桌面", labelEn: "Desktop", category: "system", keywords: ["pc", "电脑"] },
  { name: "mobile", label: "移动端", labelEn: "Mobile", category: "system", keywords: ["phone", "手机"] },
  { name: "server", label: "服务端", labelEn: "Server", category: "system", keywords: ["host", "主机"] },
  { name: "storage", label: "存储", labelEn: "Storage", category: "system", keywords: ["disk", "磁盘"] },
  { name: "network", label: "网络", labelEn: "Network", category: "system", keywords: ["net", "节点"] },
  { name: "wifi", label: "无线", labelEn: "Wireless", category: "system", keywords: ["wifi", "连接"] },
  { name: "bug", label: "缺陷", labelEn: "Bug", category: "system", keywords: ["debug", "排障"] },
  { name: "test", label: "测试", labelEn: "Test", category: "system", keywords: ["tube", "验证"] },
  { name: "deploy", label: "发布", labelEn: "Deploy", category: "system", keywords: ["rocket", "上线"] },

  { name: "team", label: "团队", labelEn: "Team", category: "general", keywords: ["users", "成员"] },
  { name: "human", label: "成员", labelEn: "Human", category: "general", keywords: ["user", "用户"] },
  { name: "approval", label: "认证", labelEn: "Approval", category: "general", keywords: ["badge", "通过"] },
  { name: "alert", label: "告警", labelEn: "Alert", category: "general", keywords: ["warning", "异常"] },
  { name: "spark", label: "智能", labelEn: "Spark", category: "general", keywords: ["ai", "灵感"] },
  { name: "box", label: "节点包", labelEn: "Node Pack", category: "general", keywords: ["prefab", "组合"] },
  { name: "crystal", label: "方解石", labelEn: "Calcite", category: "general", keywords: ["brand", "品牌"] },
]);

export const ELEMENT_ICON_NAMES = ELEMENT_ICON_CATALOG.map((item) => item.name);

const CATALOG_BY_NAME = new Map(ELEMENT_ICON_CATALOG.map((item) => [item.name, item]));

export function getElementIconMeta(name: ElementIconName): ElementIconMeta | undefined {
  return CATALOG_BY_NAME.get(name);
}

export function getElementIconLabel(name: ElementIconName, locale: "zh-CN" | "en-US" = "zh-CN"): string {
  const meta = CATALOG_BY_NAME.get(name);
  if (!meta) return name;
  return locale === "en-US" ? meta.labelEn : meta.label;
}

const RAW_ASCII_ICON_RE = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/;

/** 历史落盘 emoji → 新图标名。全部使用码点构造，源码中不再出现 emoji 字面量。 */
const glyph = (codePoint: number): string => String.fromCodePoint(codePoint);

export const LEGACY_GLYPH_TO_ELEMENT: Readonly<Record<string, ElementIconName>> = Object.freeze({
  [glyph(0x2726)]: "agent", // ✦
  [glyph(0x1f916)]: "agent", // 🤖
  [glyph(0x1f4c4)]: "text", // 📄
  [glyph(0x1f4c1)]: "folder", // 📁
  [glyph(0x1f4c2)]: "folder", // 📂
  [glyph(0x1f4e6)]: "package", // 📦
  [glyph(0x1f4da)]: "knowledge", // 📚
  [glyph(0x270b)]: "gate", // ✋
  [glyph(0x2b21)]: "chamber", // ⬡
  [glyph(0x1f50c)]: "wiring", // 🔌
  [glyph(0x1f5bc)]: "image", // 🖼
  [glyph(0x1f3ac)]: "video", // 🎬
  [glyph(0x1f3a7)]: "audio", // 🎧
  [glyph(0x1f3b5)]: "music", // 🎵
  [glyph(0x1f3a8)]: "media-image", // 🎨
  [glyph(0x1f4ce)]: "attachment", // 📎
  [glyph(0x1f4be)]: "save", // 💾
  [glyph(0x1f5a5)]: "screen", // 🖥
  [glyph(0x1f4bb)]: "script", // 💻
  [glyph(0x2328)]: "code", // ⌨
  [glyph(0x1f527)]: "tool", // 🔧
  [glyph(0x1f6e0)]: "tool", // 🛠
  [glyph(0x1f50d)]: "search", // 🔍
  [glyph(0x1f4ca)]: "analytics", // 📊
  [glyph(0x1f9e9)]: "package", // 🧩
  [glyph(0x1f310)]: "web", // 🌐
  [glyph(0x1f517)]: "merge", // 🔗
  [glyph(0x2702)]: "split", // ✂
  [glyph(0x270f)]: "writer", // ✏
  [glyph(0x270e)]: "board", // ✎
  [glyph(0x1f4cb)]: "clipboard", // 📋
  [glyph(0x1f4e5)]: "inbox", // 📥
  [glyph(0x1f5c4)]: "database", // 🗄
  [glyph(0x1f5c3)]: "archive", // 🗃
  [glyph(0x1f512)]: "security", // 🔒
  [glyph(0x1f6e1)]: "security", // 🛡
  [glyph(0x2705)]: "verifier", // ✅
  [glyph(0x2713)]: "verifier", // ✓
  [glyph(0x1f501)]: "loop", // 🔁
  [glyph(0x1f504)]: "loop", // 🔄
  [glyph(0x26a0)]: "alert", // ⚠
  [glyph(0x26d4)]: "alert", // ⛔
  [glyph(0x1f4ac)]: "message", // 💬
  [glyph(0x1f4e7)]: "email", // 📧
  [glyph(0x1f514)]: "notification", // 🔔
  [glyph(0x1f4f7)]: "camera", // 📷
  [glyph(0x1f9ea)]: "test", // 🧪
  [glyph(0x1f680)]: "deploy", // 🚀
  [glyph(0x1f4c5)]: "schedule", // 📅
  [glyph(0x23f1)]: "timer", // ⏱
  [glyph(0x26a1)]: "trigger", // ⚡
  [glyph(0x1f9e0)]: "model", // 🧠
  [glyph(0x1f465)]: "team", // 👥
  [glyph(0x1f464)]: "human", // 👤
  [glyph(0x1f3c6)]: "approval", // 🏆
});

/** 旧 `PREFAB_ICON_EMOJI_MAP` 的 ASCII 名称 → 新元素图标名。 */
export const LEGACY_ICON_NAME_TO_ELEMENT: Readonly<Record<string, ElementIconName>> = Object.freeze({
  inbox: "inbox",
  "file-text": "text",
  "list-tree": "clipboard",
  search: "search",
  wrench: "tool",
  "check-circle": "verifier",
  "git-branch": "git",
  terminal: "script",
  "user-check": "gate",
  archive: "archive",
  bot: "agent",
  image: "image",
  eye: "preview",
  video: "video",
  audio: "audio",
  split: "split",
  merge: "merge",
  "pen-tool": "vector",
  table: "table",
  layers: "package",
  globe: "web",
  download: "download",
  cpu: "chamber",
  shield: "security",
  "book-open": "knowledge",
  folder: "folder",
  sparkles: "spark",
  box: "box",
  code: "code",
  play: "trigger",
  settings: "tool",
  database: "database",
  sliders: "tool",
  package: "package",
  zap: "trigger",
  file: "document",
  "message-square": "message",
});

const CLASS_DEFAULT_ELEMENT: Readonly<Record<NodeClassId, ElementIconName>> = Object.freeze({
  resource: "resource",
  trigger: "trigger",
  delivery: "delivery",
  agent: "agent",
  verifier: "verifier",
  media_image: "media-image",
  media_video: "media-video",
  bundle_ops: "package",
  knowledge: "knowledge",
  collection: "inbox",
  script: "script",
  work_terminal: "script",
  work_browser: "web",
  flow_loop: "gate",
  gate: "gate",
  chamber: "chamber",
  subgraph: "subgraph",
  wiring: "wiring",
});

export function defaultElementIconForClass(nodeClass?: NodeClassId | null): ElementIconName {
  return (nodeClass && CLASS_DEFAULT_ELEMENT[nodeClass]) || "spark";
}

/**
 * 把任意历史 icon 值（ASCII 名 / emoji / 未知英文标识符）解析为合法元素图标名。
 * 绝不把原始英文标识符或 emoji 透出到界面。
 */
export function resolveElementIconName(
  icon?: string | null,
  nodeClass?: NodeClassId | null,
  assetKind?: PrefabAssetKind | null,
): ElementIconName {
  const trimmed = (icon ?? "").trim();
  if (trimmed) {
    const lower = trimmed.toLowerCase();
    if (lower in ELEMENT_ICON_DEFS) return lower as ElementIconName;
    const normalized = trimmed.replace(/[\uFE0E\uFE0F]/g, "");
    const legacyGlyph = LEGACY_GLYPH_TO_ELEMENT[normalized] ?? LEGACY_GLYPH_TO_ELEMENT[trimmed];
    if (legacyGlyph) return legacyGlyph;
    const legacyName = LEGACY_ICON_NAME_TO_ELEMENT[lower];
    if (legacyName) return legacyName;
    if (!RAW_ASCII_ICON_RE.test(trimmed)) {
      // 未知 emoji：按节点类别兜底，避免裸奔。
      return defaultElementIconForClass(nodeClass);
    }
  }
  if (assetKind === "pack") return "package";
  if (assetKind === "chamber") return "chamber";
  return defaultElementIconForClass(nodeClass);
}

/** 元素/节点图标：`name` 优先，否则根据历史 icon 值自动解析。 */
export function ElementIcon({
  name,
  icon,
  nodeClass,
  assetKind,
  size = 18,
  ...props
}: IconProps & {
  name?: ElementIconName | null;
  icon?: string | null;
  nodeClass?: NodeClassId | null;
  assetKind?: PrefabAssetKind | null;
}) {
  const resolved = name ?? resolveElementIconName(icon, nodeClass, assetKind);
  if (resolved === "crystal") {
    return <CalciteMark size={size} tile={false} {...props} />;
  }
  return (
    <IconSvg size={size} {...props}>
      {ELEMENT_ICON_DEFS[resolved]}
    </IconSvg>
  );
}

/** 节点大类图标（含网页源 / 浏览器操作员 / 桌面操作员的专属覆盖）。 */
export function NodeClassIcon({
  nodeClass,
  size = 16,
  isWebSource,
  isBrowserOperator,
  isDesktopOperator,
  ...props
}: IconProps & {
  nodeClass: NodeClassId;
  isWebSource?: boolean;
  isBrowserOperator?: boolean;
  isDesktopOperator?: boolean;
}) {
  if (isWebSource || isBrowserOperator) return <ElementIcon name="browser" size={size} {...props} />;
  if (isDesktopOperator) return <ElementIcon name="desktop" size={size} {...props} />;
  return <ElementIcon name={defaultElementIconForClass(nodeClass)} size={size} {...props} />;
}

export type AttachmentKind = "image" | "video" | "audio" | "text" | "document" | "file";

/** 附件 / 文件类型图标：资源库、节点附件、Inspector 共用。 */
export function AttachmentIcon({
  kind,
  size = 14,
  ...props
}: IconProps & { kind?: AttachmentKind | string | null }) {
  const name: ElementIconName =
    kind === "image" ? "image" : kind === "video" ? "film" : kind === "audio" ? "audio" : kind === "document" || kind === "text" ? "text" : "attachment";
  return <ElementIcon name={name} size={size} {...props} />;
}