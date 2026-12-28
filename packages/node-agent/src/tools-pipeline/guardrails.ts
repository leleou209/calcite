/**
 * @calcite/node-agent —— 工具管线唯一安全护栏（AG-07 单一权威）。
 *
 * 1. `WRITE_TOOL_NAMES`：全执行器唯一只读剥离名单。
 * 2. `stripWriteToolsForReadonly` / `stripWriteToolNamesForReadonly`：只读态强制剥离写/执行/操控类工具。
 * 3. `stripHumanNoteFromToolDescription`：双通道隔离硬门禁，确保 `humanNote` 绝不进入发给 LLM 的工具 description。
 */
import {
  BROWSER_TOOL_IDS,
  DESKTOP_TOOL_IDS,
  resolveEffectiveToolAiPrompt,
} from "@calcite/contract";
import type { ToolDescriptor, ToolProviderContext } from "./types.ts";

/** 只读模式下必须被剥离的写/执行/操控类工具（单一权威集合）。 */
export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "bash",
  "powershell",
  "spawn_agent",
  "blackboard_write",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_select",
  "browser_scroll",
  "browser_eval",
  "desktop_focus_window",
  "desktop_click",
  "desktop_click_element",
  "desktop_type",
  "desktop_hotkey",
  "desktop_scroll",
  "desktop_drag",
  "desktop_launch_app",
  "desktop_clipboard",
]);

export const READONLY_BROWSER_TOOL_SET: ReadonlySet<string> = new Set([
  "browser_snapshot",
  "browser_screenshot",
  "browser_wait",
]);

export const READONLY_DESKTOP_TOOL_SET: ReadonlySet<string> = new Set([
  "desktop_list_windows",
  "desktop_ui_tree",
  "desktop_screenshot",
  "desktop_observe",
  "desktop_inspect_region",
  "desktop_compare",
  "desktop_recall_frame",
  "desktop_wait_for_change",
]);

export const BROWSER_TOOL_SET: ReadonlySet<string> = new Set(BROWSER_TOOL_IDS);
export const DESKTOP_TOOL_SET: ReadonlySet<string> = new Set(DESKTOP_TOOL_IDS);

export const READONLY_DEFAULT = ["read", "grep", "find", "ls"] as const;
export const READWRITE_DEFAULT = ["read", "write", "bash", "edit"] as const;
export const READONLY_MODES: ReadonlySet<string> = new Set(["readonly", "none"]);

/** 治理回合允许挂载的内置工具：只保留纯读取工具；bash/powershell 等执行类一律不在此列。 */
export const GOVERNANCE_READONLY_BUILTINS: ReadonlySet<string> = new Set(READONLY_DEFAULT);

/** 只读模式剥离写工具名。 */
export function stripWriteToolNamesForReadonly(
  names: readonly string[],
  readOnly: boolean,
): string[] {
  if (!readOnly) return [...names];
  return names.filter((name) => !WRITE_TOOL_NAMES.has(name));
}

/** 只读模式剥离写工具对象（支持 ToolDefinition 或 ToolDescriptor）。 */
export function stripWriteToolsForReadonly<
  T extends { name: string; readOnly?: boolean; source?: string; metadata?: Record<string, unknown> },
>(tools: readonly T[], readOnly: boolean): T[] {
  if (!readOnly) return [...tools];
  return tools.filter((entry) => {
    if (WRITE_TOOL_NAMES.has(entry.name)) return false;
    if (entry.source === "governance") return true;
    if (entry.metadata?.scopedCabinetWrite === true) return true;
    if (entry.readOnly === false) return false;
    return true;
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * AG-07 双通道隔离：从发给 LLM 的工具 description 中强力剥离任何人类备注（humanNote）。
 *
 * - 移除显式标记段（如 `humanNote: ...` / `[humanNote: ...]` / `人类备注：...`）；
 * - 若传入了具体 `humanNote`（或多个备注），精确剥离其原文及空白折叠变体；
 * - 清理剥离后残留的多余空行与尾随分隔符。
 */
export function stripHumanNoteFromToolDescription(
  description: string,
  humanNote?: string | readonly (string | undefined)[],
): string {
  if (!description) return "";
  let out = description;

  // 1. 剥离显式 humanNote / 人类备注标记块。
  out = out.replace(/\[\s*humanNote\s*:[^\]]*\]/gi, "");
  out = out.replace(/(?:^|\n)\s*(?:humanNote|human[_ -]?note|人类备注|人类注释)\s*[:：][^\n]*/gi, "");

  // 2. 精确剥离传入的 humanNote 文本（含逐行与空白归一化匹配）。
  const notes: string[] = [];
  if (typeof humanNote === "string") {
    notes.push(humanNote);
  } else if (Array.isArray(humanNote)) {
    for (const n of humanNote) {
      if (typeof n === "string") notes.push(n);
    }
  }

  for (const rawNote of notes) {
    const note = rawNote.trim();
    if (!note) continue;
    out = out.split(note).join("");
    const normalizedPattern = note
      .split(/\s+/)
      .filter(Boolean)
      .map(escapeRegExp)
      .join("\\s+");
    if (normalizedPattern) {
      out = out.replace(new RegExp(normalizedPattern, "g"), "");
    }
  }

  // 3. 清理多余空白与孤立分隔符。
  return out
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n[ \t]*\n{2,}/g, "\n\n")
    .replace(/^[\s|·•—–-]+|[\s|·•—–-]+$/g, "")
    .trim();
}

/**
 * 收集某工具在双通道覆写表中可能关联的所有 humanNote，
 * 确保无论是通过稳定 `id` 还是工具 `name` 登记的人类备注都会被剥离。
 */
function collectHumanNotesForDescriptor(
  descriptor: ToolDescriptor,
  ctx: ToolProviderContext,
): string[] {
  const notes: string[] = [];
  if (descriptor.humanNote) notes.push(descriptor.humanNote);
  const overrides = ctx.globalToolOverrides;
  if (overrides) {
    const byId = overrides[descriptor.id]?.humanNote;
    if (byId) notes.push(byId);
    const byName = overrides[descriptor.name]?.humanNote;
    if (byName) notes.push(byName);
    const byToolName = overrides[descriptor.tool.name]?.humanNote;
    if (byToolName) notes.push(byToolName);
  }
  return notes;
}

/**
 * 对候选工具描述符统一执行只读剥离、AI 提示词解析与双通道 humanNote 零泄露护栏。
 */
export function applyToolGuardrails(
  descriptors: readonly ToolDescriptor[],
  ctx: ToolProviderContext,
): ToolDescriptor[] {
  const effectiveReadOnly = ctx.readOnly || ctx.toolMode === "readonly" || ctx.isGovernance;
  const filtered = stripWriteToolsForReadonly(descriptors, effectiveReadOnly);

  return filtered.map((descriptor) => {
    const humanNotes = collectHumanNotesForDescriptor(descriptor, ctx);
    const effectivePrompt = resolveEffectiveToolAiPrompt({
      toolKey: descriptor.tool.name,
      defaultPrompt: descriptor.tool.description ?? "",
      globalOverrides: ctx.globalToolOverrides,
      nodeOverrides: ctx.nodeToolOverrides,
    });
    const sanitizedDescription = stripHumanNoteFromToolDescription(effectivePrompt, humanNotes);
    return {
      ...descriptor,
      tool: {
        ...descriptor.tool,
        description: sanitizedDescription,
      },
    };
  });
}
