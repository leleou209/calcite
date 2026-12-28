/**
 * 终端网格工作台共享类型与常量（迁自 TerminalDock.tsx，U10 内部拆分）。
 */
import type { TerminalGridPresetId, TerminalShellId } from "../../lib/terminal-grid-model.ts";

export interface TerminalSessionSummary {
  id: string;
  title: string;
  shell: TerminalShellId;
  mode?: "pty" | "exec";
  cwd: string;
  cols?: number;
  rows?: number;
  pid?: number;
  status: "idle" | "running" | "exited" | "closed";
  lastExitCode?: number;
  latestSeq: number;
  rawSeq?: number;
  commandCount: number;
}

export const TERMINAL_DEFAULT_HEIGHT = 340;
export const TERMINAL_MIN_HEIGHT = 200;
export const TERMINAL_MAX_HEIGHT = 720;

export const QUICK_LAUNCH_COMMANDS: ReadonlyArray<{ id: string; label: string; command: string }> = [
  { id: "pi", label: "pi", command: "pi" },
  { id: "claude", label: "claude", command: "claude" },
  { id: "git-status", label: "git status", command: "git status" },
  { id: "clear", label: "clear", command: "clear" },
];

export const QUICK_PRESETS: ReadonlyArray<{ id: TerminalGridPresetId; labelZh: string; labelEn: string }> = [
  { id: "1x1", labelZh: "1×1", labelEn: "1x1" },
  { id: "1x2", labelZh: "1×2", labelEn: "1x2" },
  { id: "2x1", labelZh: "2×1", labelEn: "2x1" },
  { id: "2x2", labelZh: "2×2", labelEn: "2x2" },
  { id: "1+2", labelZh: "左主右二", labelEn: "1+2" },
];

export function shellShortTag(shell: TerminalShellId): string {
  if (shell === "powershell") return "PS";
  if (shell === "cmd") return "CMD";
  return "BASH";
}

export function isTerminalPresetMatch(
  activeTab: { rows: number; cols: number; cells: Array<{ rowSpan: number }> } | null,
  presetId: TerminalGridPresetId,
): boolean {
  if (!activeTab) return false;
  if (presetId === "1+2") {
    return (
      activeTab.rows === 2 &&
      activeTab.cols === 2 &&
      activeTab.cells.length === 3 &&
      activeTab.cells.some((c) => c.rowSpan === 2)
    );
  }
  const [rStr, cStr] = presetId.split("x");
  return (
    activeTab.rows === Number(rStr) &&
    activeTab.cols === Number(cStr) &&
    activeTab.cells.length === Number(rStr) * Number(cStr)
  );
}

export function startTerminalDrawerResize(
  startY: number,
  startH: number,
  setHeight: (h: number) => void,
): void {
  const onMove = (e: MouseEvent): void => {
    setHeight(Math.max(TERMINAL_MIN_HEIGHT, Math.min(TERMINAL_MAX_HEIGHT, startH + (startY - e.clientY))));
  };
  const onUp = (): void => {
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
  };
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
}
