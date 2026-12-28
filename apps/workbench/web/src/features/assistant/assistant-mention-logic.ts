/**
 * AI 助手输入框行内 `@` 上下文联想纯逻辑模块（零 JSX，可直接由 node:test 单测）。
 */
import type { AssistantContextRef } from "../../api/transport.ts";
import type { MountTreeEntry } from "../../types.ts";
import { workbenchContextBus } from "../../shell/workbench-context-bus.ts";

export type MentionIconKey = "code" | "alert-circle" | "git-branch" | "terminal" | "workflow" | "folder" | "file-text";

export interface MentionCandidate {
  id: string;
  label: string;
  detail: string;
  icon: MentionIconKey;
  insertText: string;
  contextRef?: AssistantContextRef;
}

/** 提取光标前正在输入的 `@token`（仅限行首或空白之后，避免邮箱地址误触发）。 */
export function extractActiveAtQuery(text: string, caret: number): { start: number; end: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(?:^|[\s\n])@([^\s@]{0,64})$/.exec(before);
  if (!m) return null;
  const query = m[1] ?? "";
  const start = caret - query.length - 1;
  return { start, end: caret, query };
}

export function buildMentionCandidates(opts: {
  query: string;
  hasActiveGraph: boolean;
  workspaceEntries: readonly MountTreeEntry[];
  L: (zh: string, en: string) => string;
}): MentionCandidate[] {
  const { query, hasActiveGraph, workspaceEntries, L } = opts;
  const q = query.trim().toLowerCase();
  const snap = workbenchContextBus.get();
  const builtins: MentionCandidate[] = [
    {
      id: "sel",
      label: "@selection",
      detail: snap?.filePath
        ? L(`当前编辑器：${snap.filePath}`, `Active file: ${snap.filePath}`)
        : L("当前编辑器文件与选区", "Active editor file & selection"),
      icon: "code",
      insertText: snap?.filePath ? `@${snap.filePath} ` : "@selection ",
      ...(snap?.filePath ? { contextRef: { kind: "file", id: snap.filePath, label: snap.filePath } } : {}),
    },
    {
      id: "problems",
      label: "@problems",
      detail: L(
        `当前诊断报错（${snap?.diagnostics?.length ?? 0} 条）`,
        `Active LSP diagnostics (${snap?.diagnostics?.length ?? 0})`,
      ),
      icon: "alert-circle",
      insertText: "@problems ",
    },
    {
      id: "git",
      label: "@git",
      detail: L("工作区 Git 改动与 Diff", "Workspace Git status & diff"),
      icon: "git-branch",
      insertText: "@git ",
    },
    {
      id: "terminal",
      label: "@terminal",
      detail: L("最近终端会话输出与报错", "Recent terminal output & errors"),
      icon: "terminal",
      insertText: "@terminal ",
    },
  ];
  if (hasActiveGraph) {
    builtins.push({
      id: "graph",
      label: "@graph",
      detail: L("当前画布产线结构与节点", "Current pipeline topology & nodes"),
      icon: "workflow",
      insertText: "@graph ",
    });
  }

  const fileCandidates: MentionCandidate[] = workspaceEntries
    .filter((e) => e.kind === "file" || e.kind === "dir")
    .map((e) => {
      const rel = e.relativePath || e.name;
      return {
        id: `f:${rel}`,
        label: `@${rel}`,
        detail: e.kind === "dir" ? L("工作区文件夹", "Workspace folder") : L("工作区文件", "Workspace file"),
        icon: e.kind === "dir" ? "folder" : "file-text",
        insertText: `@${rel} `,
        contextRef: { kind: e.kind === "dir" ? "folder" : "file", id: rel, label: e.name || rel },
      };
    });

  const combined = [...builtins, ...fileCandidates];
  if (!q) return combined.slice(0, 10);
  return combined
    .filter((c) => c.label.toLowerCase().includes(q) || c.detail.toLowerCase().includes(q))
    .slice(0, 10);
}
