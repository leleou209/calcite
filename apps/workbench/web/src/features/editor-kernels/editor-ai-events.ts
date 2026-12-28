/**
 * 跨支柱轻量化事件桥（编辑器 / Git / 终端 / 聊天 / 运行室 ↔ AI 助手 & 编辑器）。
 *
 * 避免 10+ 层 props 透传导致核心视图膨胀，同时让任意表面一键：
 * 1. 向 AI 助手发起带上下文的结构化指令（解释 / 修复 / 重构 / 审查 Diff / 生成提交信息 / 诊断日志）；
 * 2. 在内置编辑器中打开任意工作区文件（支持精确行号）或并排 Git Diff。
 */

export const CALCITE_ASSISTANT_PROMPT_EVENT = "calcite:assistant-prompt";
export const CALCITE_OPEN_WORKSPACE_FILE_EVENT = "calcite:open-workspace-file";

export interface AssistantPromptEventDetail {
  prompt: string;
}

export interface OpenWorkspaceFileEventDetail {
  path: string;
  line?: number;
  diff?: boolean;
  staged?: boolean;
}

export function dispatchAssistantPrompt(prompt: string): void {
  const trimmed = prompt.trim();
  if (!trimmed || typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<AssistantPromptEventDetail>(CALCITE_ASSISTANT_PROMPT_EVENT, {
      detail: { prompt: trimmed },
    }),
  );
}

export function dispatchOpenWorkspaceFile(detail: OpenWorkspaceFileEventDetail): void {
  const cleanPath = detail.path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleanPath || typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenWorkspaceFileEventDetail>(CALCITE_OPEN_WORKSPACE_FILE_EVENT, {
      detail: { ...detail, path: cleanPath },
    }),
  );
}

const WORKSPACE_FILE_REF_RE =
  /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.@+-]+)+\.[A-Za-z0-9]{1,10}|[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|cpp|c|h|cs|css|scss|html|json|yaml|yml|toml|md|sql|sh|ps1))(?:(?::|#L)(\d+)(?::\d+)?)?$/;

export function parseWorkspaceFileRef(raw: string): { path: string; line?: number } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 220 || trimmed.includes("..") || /^https?:\/\//i.test(trimmed)) return null;
  const m = WORKSPACE_FILE_REF_RE.exec(trimmed);
  if (!m) return null;
  const line = m[2] ? Math.max(1, Number(m[2])) : undefined;
  return { path: m[1]!, ...(line ? { line } : {}) };
}
