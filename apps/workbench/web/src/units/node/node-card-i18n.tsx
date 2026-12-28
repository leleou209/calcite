/**
 * U03 Node card localization tables & run-state badge mark.
 */
import type { ExposedControlDef, NodeClassId, Primitive } from "../../types.ts";
import type { FlowHandleSpec, FlowNodeData, QuickbarActionSpec } from "../../lib/flow-graph.ts";
import { emptySummaryForPrimitive } from "../../lib/flow-graph.ts";
import { formatGateOption, formatPortDataType, formatPreviewMode, formatToolAction } from "../../lib/ui-labels.ts";
import { getNodeClassSpec } from "../../lib/node-kind-registry.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { UiIcon } from "../../components/icons.tsx";

export const NODE_CLASS_EN_LABELS: Readonly<Record<NodeClassId, string>> = Object.freeze({
  resource: "Resource",
  trigger: "Trigger",
  delivery: "Delivery",
  agent: "AI Role",
  verifier: "Verifier",
  media_image: "Image Gen",
  media_video: "Video Gen",
  bundle_ops: "Bundle / Switch",
  knowledge: "Knowledge",
  collection: "Collection",
  script: "Script",
  work_terminal: "Work Terminal",
  work_browser: "Work Browser",
  flow_loop: "Loop / Return",
  gate: "Approval Gate",
  chamber: "Subflow",
  subgraph: "Pipeline Ref",
  wiring: "Wiring Hub",
});

export const CLASS_TAG_EN_MAP: Readonly<Record<string, string>> = Object.freeze({
  "对比台": "Compare & Pick",
  "触发": "Trigger",
  "素材": "Resource",
  "交付": "Delivery",
  "绘图": "Image Gen",
  "视频": "Video Gen",
  "封包": "Bundle / Switch",
  "知识库": "Knowledge",
  "集合": "Collection",
  "验收": "Verifier",
  "AI 角色": "AI Role",
  "脚本": "Script",
  "工作终端": "Work Terminal",
  "工作浏览器": "Work Browser",
  "循环": "Loop / Return",
  "闸门": "Approval Gate",
  "子流程": "Subflow",
  "引用产线": "Pipeline Ref",
  "布线": "Wiring Hub",
});

const PORT_DATA_TYPE_EN_MAP: Readonly<Record<string, string>> = Object.freeze({
  text: "Text",
  json: "Structured Data",
  image: "Image",
  document: "Document",
  video: "Video",
  audio: "Audio",
  file: "File",
  bundle: "Packet",
  any: "Any",
});

const PORT_ROLE_EN_MAP: Readonly<Record<string, string>> = Object.freeze({
  required: "Required",
  optional: "Optional",
  context: "Ref",
  feedback: "Feedback",
  normal: "Normal",
  reject: "Reject",
  error: "Error",
  route: "Route",
  artifact: "Artifact",
});

const PORT_LABEL_EN_MAP: Readonly<Record<string, string>> = Object.freeze({
  "主输入": "Main Input",
  "主输出": "Main Output",
  "出错时": "On Error",
  "输入": "Input",
  "输出": "Output",
  "通过": "Pass",
  "打回重做": "Reject / Revise",
  "交付输入": "Delivery Input",
  "待审输入": "Review Input",
  "待确认输入": "Approval Input",
  "批准继续": "Approve",
  "人工打回": "Reject",
  "素材输出": "Resource Output",
  "画板图像与语义": "Board Image & Semantics",
  "提示词": "Prompt",
  "画面提示词": "Prompt",
  "正向提示词": "Prompt",
  "参考底图": "Reference Image",
  "参考图": "Reference Image",
  "参考图 1": "Reference Image 1",
  "参考图 2": "Reference Image 2",
  "首帧": "First Frame",
  "尾帧": "Last Frame",
  "生成图像": "Generated Image",
  "生成视频": "Generated Video",
  "网页正文": "Page Text",
  "页面截图": "Screenshot",
  "页面元信息": "Page Metadata",
  "参考": "Ref",
  "参考资料": "Reference",
  "封包": "Packet",
  "方案 A": "Option A",
  "方案 B": "Option B",
  "任意类型": "Any",
  "文本": "Text",
  "图片": "Image",
  "结构化数据": "Structured Data",
  "文档": "Document",
  "视频": "Video",
  "音频": "Audio",
  "文件": "File",
});

const EXPOSED_CONTROL_EN_BY_LABEL: Readonly<Record<string, { label: string; placeholder?: string }>> = Object.freeze({
  "起始网址": { label: "Start URL", placeholder: "Enter start URL…" },
  "敏感操作需人工确认": { label: "Confirm Sensitive Actions" },
  "窗口作用域锁": { label: "Window Scope Lock", placeholder: "Enter window title lock…" },
  "最大操控步数": { label: "Max Steps" },
  "每步自动截屏": { label: "Auto-Screenshot Each Step" },
  "允许域名白名单": { label: "Allowed Domains", placeholder: "Comma-separated domains…" },
  "抓取模式": { label: "Fetch Mode" },
  "画幅比例": { label: "Aspect Ratio" },
  "分辨率": { label: "Resolution" },
  "生成张数": { label: "Count" },
  "随机种子": { label: "Seed" },
  "提示词": { label: "Prompt", placeholder: "Enter prompt…" },
  "视频时长": { label: "Duration" },
  "帧率": { label: "FPS" },
  "保存路径": { label: "Output Path", placeholder: "output/result.md" },
  "同时保存文件": { label: "Save to File" },
});

const EXPOSED_CONTROL_EN_BY_KEY: Readonly<Record<string, { label: string; placeholder?: string }>> = Object.freeze({
  startUrl: { label: "Start URL", placeholder: "Enter start URL…" },
  confirmSensitive: { label: "Confirm Sensitive Actions" },
  windowScope: { label: "Window Scope Lock", placeholder: "Enter window title lock…" },
  maxSteps: { label: "Max Steps" },
  captureEveryStep: { label: "Auto-Screenshot Each Step" },
  allowedDomains: { label: "Allowed Domains", placeholder: "Comma-separated domains…" },
  fetchMode: { label: "Fetch Mode" },
  aspectRatio: { label: "Aspect Ratio" },
  resolution: { label: "Resolution" },
  count: { label: "Count" },
  seed: { label: "Seed" },
  prompt: { label: "Prompt", placeholder: "Enter prompt…" },
  durationSec: { label: "Duration" },
  fps: { label: "FPS" },
});

const HAS_CJK_RE = /[\u4e00-\u9fff]/;

export function localizeExposedControlMeta(
  control: ExposedControlDef,
  locale: LocaleId,
): { label: string; title: string; placeholder: string } {
  if (locale !== "en-US") {
    return {
      label: control.label,
      title: control.description || control.label,
      placeholder: control.description || `输入${control.label}…`,
    };
  }
  const byLabel = EXPOSED_CONTROL_EN_BY_LABEL[control.label.trim()];
  const byKey = EXPOSED_CONTROL_EN_BY_KEY[control.key.trim()];
  const matched = byLabel ?? byKey;
  const label = matched?.label ?? control.label;
  const desc = control.description?.trim() ?? "";
  const safeDesc = desc && !HAS_CJK_RE.test(desc) ? desc : "";
  const placeholder = safeDesc || matched?.placeholder || `Enter ${label}…`;
  return {
    label,
    title: safeDesc || label,
    placeholder,
  };
}

export function localizePortDataTypeText(dt: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatPortDataType(dt);
  if (!dt) return "Any";
  return PORT_DATA_TYPE_EN_MAP[dt.trim().toLowerCase()] ?? dt;
}

export function localizePortNameText(raw: string, locale: LocaleId): string {
  if (locale !== "en-US") return raw;
  const trimmed = raw.trim();
  if (PORT_LABEL_EN_MAP[trimmed]) return PORT_LABEL_EN_MAP[trimmed]!;
  const inMatch = /^输入\s*(\d+)$/.exec(trimmed);
  if (inMatch) return `Input ${inMatch[1]}`;
  const outMatch = /^输出\s*(\d+)$/.exec(trimmed);
  if (outMatch) return `Output ${outMatch[1]}`;
  const optMatch = /^方案\s*([A-Za-z0-9]+)$/.exec(trimmed);
  if (optMatch) return `Option ${optMatch[1]}`;
  const refMatch = /^参考图\s*(\d+)$/.exec(trimmed);
  if (refMatch) return `Reference Image ${refMatch[1]}`;
  return raw;
}

export function localizeHandleDisplay(
  handle: FlowHandleSpec,
  locale: LocaleId,
): { fullLabel: string; cleanLabel: string } {
  const rawBase = handle.rawLabel ?? handle.label.replace(/\s*\([^)]+\)$/, "");
  if (locale !== "en-US") {
    return { fullLabel: handle.label, cleanLabel: rawBase };
  }
  const cleanLabel = localizePortNameText(rawBase, locale);
  if (!handle.label.includes(" · ")) {
    return { fullLabel: cleanLabel, cleanLabel };
  }
  const typeText = localizePortDataTypeText(handle.dataType, locale);
  const roleTag =
    handle.kind === "target"
      ? handle.role && handle.role !== "required"
        ? ` · ${PORT_ROLE_EN_MAP[handle.role] ?? handle.role}`
        : ""
      : handle.role && handle.role !== "normal"
        ? ` · ${PORT_ROLE_EN_MAP[handle.role] ?? handle.role}`
        : "";
  return {
    fullLabel: `${cleanLabel} · ${typeText}${roleTag}`,
    cleanLabel,
  };
}

export function localizeQuickbarAction(
  item: QuickbarActionSpec,
  locale: LocaleId,
): { label: string; title: string } {
  if (locale !== "en-US") return { label: item.label, title: item.title || item.label };
  switch (item.id) {
    case "enter":
      return { label: "Enter", title: "Open inline subflow" };
    case "run":
      if (item.title.includes("子流程")) return { label: "Run Node", title: "Run this subflow" };
      if (item.title.includes("脚本")) return { label: "Run Node", title: "Run script node" };
      return { label: "Run Node", title: "Run single node" };
    case "edit":
      if (item.label.includes("代码")) return { label: "</> Code", title: "Open script editor" };
      if (item.label.includes("指令")) return { label: "Prompt", title: "Edit core prompt in full editor" };
      if (item.label.includes("画板")) return { label: "Board", title: "Edit whiteboard" };
      if (item.label.includes("预览")) return { label: "Preview", title: "Play in Media Studio" };
      if (item.label.includes("试听")) return { label: "Listen", title: "Play in Audio Studio" };
      if (item.label.includes("素材")) return { label: "Asset", title: "Open editor or drag assets from Resources" };
      if (item.label.includes("编辑")) return { label: "Edit", title: "Crop, rotate, or resize in Image Studio" };
      return { label: "Edit", title: "Edit source text in full editor" };
    case "annotate":
      return { label: "Annotate", title: "Annotate on whiteboard" };
    case "fit_aspect":
      return { label: "Fit", title: "Fit card size to media aspect ratio" };
    case "rotate":
      return { label: "Rotate", title: "Rotate port orientation" };
    case "pin":
      return item.label === "已锁定"
        ? { label: "Unlock", title: "Unpin output" }
        : { label: "Lock", title: "Pin current output for downstream nodes" };
    case "reset_session":
      return { label: "Reset Chat", title: "Clear multi-turn conversation memory for this node" };
    case "mission_room":
      return { label: "Mission Room", title: "Open Mission Room for live board, stream, and diff" };
    case "settings":
      if (item.label.includes("接口")) return { label: "Ports", title: "Manage input/output ports" };
      if (item.label.includes("规则")) return { label: "Rules", title: "Configure approval rules in properties panel" };
      if (item.label.includes("产物")) return { label: "Output", title: "View delivery settings and latest output" };
      return { label: "Properties", title: "Inspect and configure node properties" };
    default:
      return { label: item.label, title: item.title || item.label };
  }
}

export function localizeRunStatusLabel(
  statusLabel: string,
  runState: FlowNodeData["runState"],
  diffState: FlowNodeData["diffState"],
  lastVerdict: FlowNodeData["lastVerdict"],
  locale: LocaleId,
): string {
  if (locale !== "en-US") return statusLabel;
  if (diffState === "added") return "+ Added";
  if (diffState === "modified") return "~ Modified";
  if (diffState === "deleted") return "− Deleted";
  if (runState === "complete" && lastVerdict === "REJECT") return "Rejected";
  if (runState === "complete" && lastVerdict === "PASS") return "Passed";
  switch (runState) {
    case "ready":
      return "Ready";
    case "pending":
      return "Pending";
    case "running":
      return "Running…";
    case "sustained":
      return "Live";
    case "waiting":
      return "Waiting";
    case "complete":
      return "Done";
    case "failed":
      return "Failed";
    case "skipped":
      return "Skipped";
    default:
      return statusLabel;
  }
}

export function RunStateMark({
  runState,
  diffState,
  lastVerdict,
  size = 9,
}: {
  runState: FlowNodeData["runState"];
  diffState: FlowNodeData["diffState"];
  lastVerdict: FlowNodeData["lastVerdict"];
  size?: number;
}) {
  if (diffState === "added") return <UiIcon name="plus" size={size} strokeWidth={2.2} />;
  if (diffState === "modified") return <UiIcon name="edit" size={size} strokeWidth={2.2} />;
  if (diffState === "deleted") return <UiIcon name="trash" size={size} strokeWidth={2.2} />;
  if (runState === "complete") {
    return <UiIcon name={lastVerdict === "REJECT" ? "x-circle" : "check-circle"} size={size} strokeWidth={2.2} />;
  }
  if (runState === "failed") return <UiIcon name="alert-circle" size={size} strokeWidth={2.2} />;
  if (runState === "waiting") return <UiIcon name="timer" size={size} strokeWidth={2.2} />;
  if (runState === "pending") return <UiIcon name="clock" size={size} strokeWidth={2.2} />;
  if (runState === "skipped") return <UiIcon name="minus" size={size} strokeWidth={2.2} />;
  if (runState === "running" || runState === "sustained") return <UiIcon name="activity" size={size} strokeWidth={2.2} />;
  return null;
}

export function localizeEmptySummaryForPrimitive(primitive: Primitive, locale: LocaleId): string {
  if (locale !== "en-US") return emptySummaryForPrimitive(primitive);
  switch (primitive) {
    case "source":
      return "No resource content or attachments yet.";
    case "sink":
      return "Waiting for upstream output.";
    case "script":
      return "No script or command configured yet.";
    case "gate":
      return "Waiting for approval configuration.";
    case "subgraph":
      return "No target pipeline bound yet.";
    default:
      return "No node instructions yet.";
  }
}

export function localizeFallbackBodyText(text: string, primitive: Primitive, locale: LocaleId): string {
  if (locale !== "en-US" || !text) return text;
  const trimmed = text.trim();
  if (trimmed === "尚未填写节点指令。") return "No node instructions yet.";
  if (trimmed === "尚未填写素材内容或附件。") return "No resource content or attachments yet.";
  if (trimmed === "等待上游产物交付。") return "Waiting for upstream output.";
  if (trimmed === "尚未配置执行命令。") return "No script or command configured yet.";
  if (trimmed === "等待人工审批配置。") return "Waiting for approval configuration.";
  if (trimmed === "尚未绑定目标子图。" || trimmed === "尚未绑定目标产线。") return "No target pipeline bound yet.";
  if (trimmed === "运行后在此预览最终结果") return "Final output will preview here after running.";
  if (trimmed === "人工对比择优台 · 等待多路候选输入") return "Side-by-side picker · waiting for candidate inputs.";
  if (trimmed === "确认提示：等待人工确认") return "Approval prompt: Waiting for human confirmation";
  if (trimmed.startsWith("确认提示：")) return `Approval prompt: ${trimmed.slice("确认提示：".length)}`;
  if (trimmed === "调用子流程：未绑定" || trimmed === "引用产线：未绑定") return "Pipeline Ref: Unbound";
  if (trimmed.startsWith("调用子流程：")) return `Pipeline Ref: ${trimmed.slice("调用子流程：".length)}`;
  if (trimmed.startsWith("引用产线：")) return `Pipeline Ref: ${trimmed.slice("引用产线：".length)}`;
  if (trimmed === emptySummaryForPrimitive(primitive)) return localizeEmptySummaryForPrimitive(primitive, locale);
  return text;
}

export function localizeGateOptionText(option: string, locale: LocaleId): string {
  if (locale !== "en-US") return formatGateOption(option);
  switch (option.trim().toLowerCase()) {
    case "approve":
      return "Approve";
    case "reject":
      return "Reject";
    case "revise":
      return "Revise & Rerun";
    default:
      return option;
  }
}

export function localizePreviewModeText(mode: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatPreviewMode(mode);
  switch ((mode ?? "").trim().toLowerCase()) {
    case "markdown":
    case "":
      return "Markdown";
    case "text":
      return "Plain Text";
    case "json":
      return "JSON";
    case "html":
      return "HTML";
    case "image":
      return "Image";
    case "video":
      return "Video";
    default:
      return mode ?? "Markdown";
  }
}

export function localizeToolActionText(toolName: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatToolAction(toolName);
  if (!toolName) return "Running tool…";
  return `Running ${toolName.trim()}…`;
}
