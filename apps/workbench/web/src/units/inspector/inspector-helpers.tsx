import type { MediaAttachmentKind, NodeConfig, NodeInstance, Prefab, RunView, Topology } from "../../types.ts";
import type { DaemonTransport } from "../../api/transport.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import type { ServerTruthState } from "../../store/server-truth.ts";
import { UiIcon } from "../../components/icons.tsx";
import type { LocaleId } from "../../lib/i18n.ts";
import type { ExposedControlDef } from "../../components/CalciteFlowNode.tsx";
import { formatAssurance, formatAttachmentKind, formatConfigValue, formatDuration, formatExecMode, formatNodeRoundArtifact, formatOutputContractMode, formatRoundLabel, formatRunStatus, formatToolMode, formatUpstreamArtifact, formatVerdict } from "../../lib/ui-labels.ts";

export interface InspectorProps {
  server: ServerTruthState;
  topology: Topology;
  /** 根图拓扑（在室节点内部编辑时与 `topology` 区分；主图时等于 `topology`）。 */
  rootTopology?: Topology;
  /** 当前所在室节点下钻路径（空数组 = 主图）。 */
  chamberPath?: string[];
  /** 室节点沙箱测试留档图 ID（仅在室节点内非空）。 */
  chamberGraphId?: string | null;
  prefabs: Prefab[];
  selectedNode?: NodeInstance;
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  onRefresh: () => Promise<void>;
  /** Stage 1：轻量刷新拓扑与草稿脏标记（由 App 传入，兼容旧调用方缺省）。 */
  onRefreshLight?: () => Promise<void>;
  /** 本地 graph.apply 成功后直接同步权威拓扑（避免同哈希 SSE 回声双刷新闪烁）。 */
  onTopologyApplied?: (graph: Topology, meta?: { hash?: string; draft?: boolean }) => void;
  onDraftDirty?: () => void;
  /** W2-5：时间旅行投影视图（Track C1 传入）。 */
  displayedRunView?: RunView | null;
  /** W2-5：当前锁定的事件 seq（null/undefined 表示实时）。 */
  timeTravelSeq?: number | null;
  /** Wave 10：关闭按需侧栏回调与在统一大编辑器打开节点回调。 */
  onClose?: () => void;
  onOpenEditor?: (nodeUid: string) => void;
  /** 跳转到节点与预制件工厂编辑指定预制件。 */
  onOpenInFactory?: (prefabId: string) => void;
  /** Wave 22：Web 端挂载写鉴权与只读媒体票据。 */
  authToken?: string;
  mediaTicket?: string;
}

export const BASE_CONFIG: NodeConfig = {
  label: "节点",
  persona: "",
  toolMode: "readwrite",
  tools: [],
  references: [],
  outputContract: { mode: "text" },
  joinPolicy: "AND",
  retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
  blackboardReads: [],
  blackboardWrites: [],
  workspaceIsolation: "shared",
  snapshotBeforeRun: false,
};

export const MODEL_SUGGESTIONS = [
  "claude-opus-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "gpt-5.1",
  "gemini-3-pro",
];

// W6-5 / W22-6：节点 Markdown 真源（"context.read" / "context.write"）已统一收口到大窗文件编辑器，Inspector 选节点不再发起冗余 RPC。

/** W5-3：把工程黑话换成自然产品中文（仅影响展示，不改变 RPC 字段）。 */
export const FIELD_LABEL_OVERRIDES: Record<string, string> = {
  label: "节点名称",
  provider: "服务商",
  toolMode: "工具权限",
  tools: "可用工具",
  workspaceIsolation: "文件隔离方式",
  snapshotBeforeRun: "运行前自动备份",
  references: "参考资料",
  joinPolicy: "多路等待方式",
  "retry.maxAttempts": "失败最多重试次数",
  "retry.backoffMs": "重试等待时间（毫秒）",
  "outputContract.mode": "输出格式",
  "outputContract.acceptance": "验收标准",
  "outputContract.routes": "可选分支",
  blackboardReads: "读取共享变量",
  blackboardWrites: "写入共享变量",
  script: "脚本命令",
  gate: "人工确认设置",
  "subgraph.targetGraphId": "关联子流程",
  execMode: "运行开关",
};

export const FIELD_LABEL_OVERRIDES_EN: Record<string, string> = {
  label: "Node Name",
  persona: "System Prompt",
  model: "Model",
  provider: "Provider",
  toolMode: "Tool Mode",
  tools: "Enabled Tools",
  thinkingLevel: "Thinking Depth",
  workspaceIsolation: "Workspace Isolation",
  snapshotBeforeRun: "Snapshot Before Run",
  references: "References",
  joinPolicy: "Join Policy",
  retry: "Retry Settings",
  "retry.maxAttempts": "Max Retry Attempts",
  "retry.backoffMs": "Retry Backoff (ms)",
  outputContract: "Output & Verification",
  "outputContract.mode": "Output Format",
  "outputContract.acceptance": "Acceptance Criteria",
  "outputContract.criteria": "Acceptance Criteria",
  "outputContract.routes": "Available Routes",
  blackboardReads: "Read Shared Variables",
  blackboardWrites: "Write Shared Variables",
  mountGrants: "Mounted Folder Grants",
  ports: "Inputs & Outputs",
  source: "Source Content",
  "source.mode": "Source Mode",
  "source.text": "Task Description",
  "source.defaultContent": "Source Content",
  "source.filePath": "Referenced File Path",
  "source.attachments": "Attachments",
  script: "Script Command",
  "script.runtime": "Runtime",
  "script.command": "Command",
  "script.code": "Script Code",
  "script.timeoutMs": "Timeout (ms)",
  "script.testPreset": "Test Preset",
  gate: "Human Gate Settings",
  "gate.promptTemplate": "Approval Prompt",
  "gate.allowEditPayload": "Allow Editing Payload",
  "gate.options": "Decision Options",
  subgraph: "Subgraph Settings",
  "subgraph.targetGraphId": "Target Subgraph",
  sink: "Delivery & Export",
  "sink.previewMode": "Preview Mode",
  "sink.writeFile": "Save to File",
  "sink.outputPath": "Output File Path",
  "sink.format": "Output Format",
  "sink.writeMode": "Write Mode",
  mediaGen: "Image / Video Parameters",
  bundleOps: "Bundle & Routing Settings",
  knowledge: "Knowledge & Memory",
  verifier: "Verification & Quota",
  mcpServers: "MCP Tool Servers",
  toolPromptOverrides: "Tool Prompt Overrides",
  exposedControls: "Exposed Controls",
  paramValues: "Control Values",
  browser: "Browser Policy",
  desktop: "Desktop Guardrails",
  wiring: "Wiring Channels",
  canvasStyle: "Card Appearance",
  execMode: "Execution Mode",
};

export const BUILTIN_EXPOSED_CONTROL_EN: Readonly<Record<string, { label: string; placeholder?: string }>> = Object.freeze({
  "起始网址": { label: "Start URL", placeholder: "Enter start URL…" },
  "敏感操作需人工确认": { label: "Require Human Confirmation on Sensitive Actions" },
  "窗口作用域锁": { label: "Window Scope Lock", placeholder: "Enter window scope lock…" },
  "最大操控步数": { label: "Max Steps" },
  "每步自动截屏": { label: "Capture Screenshot Every Step" },
  "运行参数": { label: "Run Arguments", placeholder: "Enter run arguments…" },
  "超时秒数": { label: "Timeout (s)" },
  "核心指令": { label: "System Prompt", placeholder: "Enter system prompt…" },
  "思考深度": { label: "Thinking Depth" },
  "自定义主题变量": { label: "Custom Topic Variable", placeholder: "Enter custom topic…" },
  "创造性系数": { label: "Creativity" },
  "画幅比例": { label: "Aspect Ratio" },
  "画面比例": { label: "Aspect Ratio" },
  "生成张数": { label: "Image Count" },
  "分辨率": { label: "Resolution" },
  "随机种子": { label: "Random Seed" },
  "视频时长": { label: "Video Duration" },
  "达标目标数": { label: "Target Pass Count" },
  "最大重绘轮次": { label: "Max Refill Rounds" },
  "检索条数": { label: "Top-K Results" },
  "素材内容": { label: "Source Content", placeholder: "Enter source content…" },
  "导出路径": { label: "Output Path", placeholder: "Enter output path…" },
  "自动写入文件": { label: "Auto-Save to File" },
  "允许人工修改": { label: "Allow Human Editing" },
});

export function localizeExposedControlLabel(control: ExposedControlDef, locale: LocaleId): { label: string; placeholder: string } {
  if (locale !== "en-US") {
    return {
      label: control.label,
      placeholder: control.description || `输入${control.label}…`,
    };
  }
  const mapped = BUILTIN_EXPOSED_CONTROL_EN[control.label.trim()];
  const label = mapped?.label ?? control.label;
  const placeholder = control.description || mapped?.placeholder || `Enter ${label}…`;
  return { label, placeholder };
}

export function formatAttachmentKindLocalized(kind: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatAttachmentKind(kind);
  switch ((kind ?? "").toLowerCase()) {
    case "image": return "Image";
    case "video": return "Video";
    case "audio": return "Audio";
    case "document": return "Document";
    case "text": return "Text";
    default: return "File";
  }
}

export function formatExecModeLocalized(mode: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatExecMode(mode);
  switch ((mode ?? "").toLowerCase()) {
    case "bypass": return "Bypass";
    case "mute": return "Muted";
    default: return "Active";
  }
}

export function formatToolModeLocalized(mode: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatToolMode(mode);
  switch ((mode ?? "").toLowerCase()) {
    case "readonly": return "Read-only";
    case "readwrite": return "Read & Write";
    case "custom": return "Custom Tools";
    case "none": return "No Tools";
    default: return mode ?? "Read-only";
  }
}

export function formatOutputContractModeLocalized(mode: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatOutputContractMode(mode);
  switch ((mode ?? "").toLowerCase()) {
    case "text": return "Plain Text";
    case "plan_json": return "Task Plan (JSON)";
    case "spec_json": return "Specification (JSON)";
    case "verdict": return "Verdict (Pass / Reject)";
    case "route": return "Conditional Route";
    case "custom_schema": return "Custom Schema";
    default: return mode ?? "Plain Text";
  }
}

export function formatRunStatusLocalized(status: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatRunStatus(status);
  if (!status) return "Idle";
  const key = status.trim().toLowerCase();
  const map: Record<string, string> = {
    idle: "Idle",
    ready: "Ready",
    pending: "Pending",
    queued: "Queued",
    running: "Running",
    waiting: "Waiting",
    waiting_human: "Awaiting Input",
    paused: "Paused",
    completed: "Completed",
    complete: "Completed",
    done: "Done",
    succeeded: "Succeeded",
    failed: "Failed",
    error: "Error",
    cancelled: "Cancelled",
    canceled: "Cancelled",
    aborted: "Aborted",
    skipped: "Skipped",
    rejected: "Rejected",
    cached: "Cached",
    fresh: "Fresh",
    stale: "Stale",
    pinned: "Pinned",
  };
  return map[key] ?? status;
}

export function formatAssuranceLocalized(assurance: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatAssurance(assurance);
  switch ((assurance ?? "").toLowerCase()) {
    case "attested": return "Attested";
    case "correlated": return "Correlated";
    default: return "Recorded";
  }
}

export function formatVerdictLocalized(verdict: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatVerdict(verdict);
  switch ((verdict ?? "").toLowerCase()) {
    case "pass": return "Pass";
    case "reject": return "Reject";
    case "error": return "Error";
    default: return verdict ?? "—";
  }
}

export function formatDurationLocalized(ms: number | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatDuration(ms);
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatRoundLabelLocalized(round: number | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatRoundLabel(round);
  if (typeof round !== "number" || !Number.isFinite(round) || round <= 0) return "No output";
  return `Round ${round}`;
}

export function formatNodeRoundArtifactLocalized(nodeName: string, round: number | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatNodeRoundArtifact(nodeName, round);
  const cleanName = nodeName.trim() || "Node";
  return typeof round === "number" && Number.isFinite(round) && round > 0
    ? `${cleanName} · Round ${round} Output`
    : `${cleanName} · Output`;
}

export function formatUpstreamArtifactLocalized(nodeName: string, round: number | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatUpstreamArtifact(nodeName, round);
  const cleanName = nodeName.trim() || "Upstream";
  return typeof round === "number" && Number.isFinite(round) && round > 0
    ? `From ${cleanName} (Round ${round})`
    : `From ${cleanName}`;
}

export const INSPECTOR_TAB_EN_MAP: Record<string, string> = {
  "角色与能力": "Role & Capabilities",
  "性质与内容": "Config",
  "输入输出": "Inputs & Outputs",
  "运行": "Run",
  "最新产出": "Latest Output",
  "素材与内容": "Source",
  "画布与参数": "Parameters",
  "规则与分流": "Rules",
  "知识与记忆": "Knowledge",
  "验收与标准": "Verification",
  "脚本与命令": "Script",
  "审核与分支": "Approval",
  "交付设置": "Delivery",
  "子流程": "Subgraph",
  "布线与通道": "Wiring",
};

export function localizeInspectorTabLabel(id: "config" | "io" | "slots", zhLabel: string, locale: LocaleId): string {
  if (locale !== "en-US") return zhLabel;
  if (INSPECTOR_TAB_EN_MAP[zhLabel]) return INSPECTOR_TAB_EN_MAP[zhLabel]!;
  if (id === "io") return "Inputs & Outputs";
  if (id === "slots") return "Run";
  return "Config";
}

export function localizeFieldLabel(path: string, fallback: string, locale: LocaleId): string {
  if (locale === "en-US") {
    return FIELD_LABEL_OVERRIDES_EN[path] ?? fallback;
  }
  return FIELD_LABEL_OVERRIDES[path] ?? fallback;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function readPath(record: unknown, path: string): unknown {
  let cur: unknown = record;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function writePath(record: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const parts = path.split(".");
  const root: Record<string, unknown> = { ...record };
  let cursor = root;
  for (let i = 0; i < parts.length; i++) {
    const key = parts[i]!;
    if (i === parts.length - 1) {
      cursor[key] = value;
    } else {
      cursor[key] = { ...asRecord(cursor[key]) };
      cursor = cursor[key] as Record<string, unknown>;
    }
  }
  return root;
}

export function listText(value: unknown): string {
  return Array.isArray(value) ? value.join(", ") : "";
}

export function lineText(value: unknown): string {
  return Array.isArray(value) ? value.join("\n") : "";
}

export function splitComma(value: string): string[] {
  return value.split(/[,\n]/).map((part) => part.trim()).filter(Boolean);
}

export function splitLines(value: string): string[] {
  return value.split(/\n/).map((part) => part.trim()).filter(Boolean);
}

/** W7：根据 URI 后缀推断素材类型（仅用于本地表单，真实类型由后端导入接口给出）。 */
export function attachmentKindFromUri(uri: string): MediaAttachmentKind {
  const ext = uri.toLowerCase().split(/[?#]/)[0]!.split(".").pop() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp"].includes(ext)) return "image";
  if (["mp4", "webm", "mov", "mkv", "avi"].includes(ext)) return "video";
  if (["mp3", "wav", "ogg", "m4a", "flac"].includes(ext)) return "audio";
  if (["txt", "md", "json", "yaml", "yml", "csv", "ts", "tsx", "js", "py"].includes(ext)) return "text";
  return "file";
}

export function attachmentMimeFromUri(uri: string): string {
  const ext = uri.toLowerCase().split(/[?#]/)[0]!.split(".").pop() ?? "";
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    mp4: "video/mp4",
    webm: "video/webm",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    txt: "text/plain",
    md: "text/markdown",
    json: "application/json",
  };
  return map[ext] ?? "application/octet-stream";
}

export const SOURCE_MODE_OPTIONS = [
  { value: "goal", label: "任务目标", hint: "运行时由用户输入" },
  { value: "text", label: "文本 / 片段", hint: "固定文本内容" },
  { value: "media", label: "媒体素材", hint: "图片 / 视频 / 音频" },
  { value: "files", label: "文件 / 目录", hint: "工作区或外部文件夹" },
  { value: "web", label: "网页链接", hint: "抓取网页正文与截图" },
];

export const WEB_FETCH_MODE_OPTIONS = [
  { value: "fast", label: "静态速抓 Markdown", hint: "轻量快速，适合文档与文章" },
  { value: "browser", label: "内置浏览器渲染 + 截图", hint: "支持动态 SPA 与页面截屏" },
];

export const WEB_REFRESH_POLICY_OPTIONS = [
  { value: "cached", label: "复用缓存快照", hint: "优先复用上次抓取结果" },
  { value: "always", label: "每次运行重新抓取", hint: "每次执行都获取最新网页" },
];

export const BROWSER_TOOL_GROUP: readonly string[] = [
  "browser_navigate",
  "browser_snapshot",
  "browser_screenshot",
  "browser_click",
  "browser_type",
  "browser_select",
  "browser_scroll",
  "browser_wait",
  "browser_eval",
];

export const DESKTOP_TOOL_GROUP: readonly string[] = [
  "desktop_list_windows",
  "desktop_ui_tree",
  "desktop_screenshot",
  "desktop_focus_window",
  "desktop_click",
  "desktop_type",
  "desktop_hotkey",
  "desktop_scroll",
  "desktop_drag",
  "desktop_launch_app",
  "desktop_clipboard",
];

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

export type ModelMediaCapability = "image" | "video" | "chat";

export const VIDEO_GEN_MODEL_RE =
  /(?:^|[\/._-])(?:veo(?:[-_.\d]|$)|sora(?:[-_.\d]|$)|kling|runway|gen[-_]?[34][a-z]?(?:[-_.\d]|$)|luma(?:[-_.\d]|$)|dream[-_]?machine|minimax[-_]?video|video[-_]?01|hailuo|wanx?[-_.]?(?:\d[\d.]*[-_]?)?(?:video|t2v|i2v)|seedance|cogvideo|hunyuan[-_]?video|vidu[-_\d]|pixverse|jimeng[-_]?video|pika[-_\d])|(?:text|image)[-_]to[-_]video|[-_](?:t2v|i2v)(?:$|[-_.\d])/i;

export const IMAGE_GEN_MODEL_RE =
  /(?:^|[\/._-])(?:dall[-_]?e|gpt[-_]?image|imagen(?:[-_.\d]|$)|flux(?:[-_.\d]|$)|sdxl|sd[-_]?xl|sd[-_]?3(?:\.\d)?(?:$|[-_])|stable[-_]?diffusion|stable[-_]?image|ideogram|recraft|kolors|qwen[-_]?image|wanx(?:[-_.\d]|$)|wan[-_.]?(?:\d[\d.]*[-_]?)?(?:image|t2i|i2i)|cogview|seedream|midjourney|moss(?:[-_]?image)?(?:[-_.\d]|$)|playground[-_]?v\d|kandinsky|hunyuan[-_]?(?:image|dit)|jimeng[-_]?image|nova[-_]?canvas|titan[-_]?image)|gemini[-_.\w]*image|grok[-_.\w]*image|(?:text|image)[-_]to[-_]image|image[-_]generation|[-_]t2i(?:$|[-_.\d])/i;

export const VIDEO_GEN_PROVIDER_RE = /^(?:runway|luma|kling|veo|pika|vidu|hailuo)$/i;
export const IMAGE_GEN_PROVIDER_RE = /^(?:stability|black-forest-labs|ideogram|recraft|midjourney|bfl)$/i;

/**
 * 识别模型的多模态生成能力：原生生图（image）、原生生视频（video）或仅对话/文本（chat）。
 * 注意：`inputModalities` 中的 `"image"` 仅代表视觉理解输入（如 gpt-4o），不代表能生图。
 */
export function classifyModelMediaCapability(
  modelId: string,
  providerId?: string,
  inputModalities?: readonly string[],
): ModelMediaCapability {
  const id = String(modelId ?? "").trim();
  const provider = String(providerId ?? "").trim();
  const modalities = (inputModalities ?? []).map((m) => String(m).toLowerCase());
  if (modalities.some((m) => m === "video_generation" || m === "video-gen" || m === "t2v" || m === "i2v")) {
    return "video";
  }
  if (modalities.some((m) => m === "image_generation" || m === "image-gen" || m === "t2i")) {
    return "image";
  }
  if (VIDEO_GEN_MODEL_RE.test(id)) return "video";
  if (IMAGE_GEN_MODEL_RE.test(id)) return "image";
  if (VIDEO_GEN_PROVIDER_RE.test(provider)) return "video";
  if (IMAGE_GEN_PROVIDER_RE.test(provider)) return "image";
  return "chat";
}

export const TEST_FRAMEWORK_OPTIONS = [
  { value: "", label: "自动识别" },
  { value: "pytest", label: "Pytest (Python)" },
  { value: "vitest", label: "Vitest" },
  { value: "jest", label: "Jest" },
  { value: "npm_test", label: "npm test" },
  { value: "go_test", label: "Go 测试" },
  { value: "cargo_test", label: "Cargo 测试" },
  { value: "make_test", label: "Make 测试" },
];

export function ToggleMark({ on, size = 9 }: { on: boolean; size?: number }) {
  return <UiIcon name={on ? "check" : "plus"} size={size} strokeWidth={2.2} />;
}

/** 原语专属核心区已经在「专属编辑器」中呈现，避免高级设置重复一遍。 */
export const KIND_CORE_PATHS: ReadonlySet<string> = new Set([
  "script",
  "gate",
  "source.mode",
  "source.defaultContent",
  "sink.outputPath",
  "sink.format",
  "sink.previewMode",
  "subgraph.targetGraphId",
]);

/** 兜底三页签标签（当某大类未显式声明页签时使用）。 */
export const DEFAULT_INSPECTOR_TABS: ReadonlyArray<readonly ["config" | "io" | "slots", string]> = [
  ["config", "性质与内容"],
  ["io", "输入输出"],
  ["slots", "运行"],
];

export function displayValue(value: unknown, locale: LocaleId): string {
  if (locale !== "en-US") return formatConfigValue(value);
  if (value === undefined || value === null || value === "") return "Unset";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    const map: Record<string, string> = {
      readonly: "Read-only",
      readwrite: "Read & Write",
      custom: "Custom Tools",
      none: "No Tools",
      text: "Plain Text",
      plan_json: "Task Plan",
      spec_json: "Spec",
      verdict: "Verdict",
      route: "Route",
      custom_schema: "Custom Schema",
      shared: "Shared Workspace",
      worktree: "Isolated Worktree",
      AND: "Wait All (AND)",
      XOR: "First Branch (XOR)",
      ANY: "Any Upstream (ANY)",
      active: "Active",
      bypass: "Bypass",
      mute: "Muted",
    };
    return map[value] ?? value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "None";
    const items = value.map((item) => (typeof item === "string" ? item : displayValue(item, locale)));
    return items.slice(0, 4).join(", ") + (items.length > 4 ? ` (+${items.length - 4})` : "");
  }
  return "Custom";
}

export function primitiveFallback(primitive: NodeInstance["primitive"]): NodeConfig {
  if (primitive === "source" || primitive === "sink") {
    return { ...BASE_CONFIG, toolMode: "none", snapshotBeforeRun: false };
  }
  if (primitive === "judge") return { ...BASE_CONFIG, toolMode: "readonly" };
  return BASE_CONFIG;
}
