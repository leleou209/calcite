/**
 * Terminal Grid Pro 纯逻辑模型（网格矩阵、单元格合并/拆分、预设布局、跟随全局主题配色与持久化）。
 * 零 DOM / 第三方类型依赖，便于 Node 端单测与浏览器端共用。
 */

export interface TerminalXtermTheme {
  background?: string;
  foreground?: string;
  cursor?: string;
  cursorAccent?: string;
  selectionBackground?: string;
  black?: string;
  red?: string;
  green?: string;
  yellow?: string;
  blue?: string;
  magenta?: string;
  cyan?: string;
  white?: string;
  brightBlack?: string;
  brightRed?: string;
  brightGreen?: string;
  brightYellow?: string;
  brightBlue?: string;
  brightMagenta?: string;
  brightCyan?: string;
  brightWhite?: string;
}

export type TerminalShellId = "powershell" | "cmd" | "bash";
export type TerminalThemeId = "auto" | "calcite-dark" | "obsidian" | "tokyo-night" | "calcite-paper";
export type TerminalGridPresetId = "1x1" | "1x2" | "2x1" | "2x2" | "1+2" | "2x3";

export interface GridBlueprintCell {
  id: string;
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
}

export interface TerminalGridCell extends GridBlueprintCell {
  sessionId: string;
  label?: string;
}

export interface TerminalGridTab {
  id: string;
  title: string;
  name: string;
  rows: number;
  cols: number;
  cells: TerminalGridCell[];
  colFractions: number[];
  rowFractions: number[];
}

export interface TerminalGridPrefs {
  themeId: TerminalThemeId;
  zoomPct: number;
  fontFamily: string;
  defaultShell: TerminalShellId;
  sidebarOpen: boolean;
}

export interface AppThemeSurfaceSnapshot {
  colorScheme: "light" | "dark";
  surfaceBg: string;
  surfaceSubtle: string;
  textPrimary: string;
  accentColor: string;
}

export interface TerminalThemeOption {
  id: TerminalThemeId;
  labelZh: string;
  labelEn: string;
}

export const TERMINAL_FONT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '"Cascadia Mono", "JetBrains Mono", Consolas, monospace', label: "Cascadia / JetBrains" },
  { value: '"JetBrains Mono", "Fira Code", Consolas, monospace', label: "JetBrains Mono" },
  { value: 'Consolas, "Courier New", monospace', label: "Consolas" },
  { value: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', label: "System Mono" },
];

export const TERMINAL_THEME_OPTIONS: readonly TerminalThemeOption[] = [
  { id: "auto", labelZh: "跟随界面主题（默认）", labelEn: "Follow App Theme" },
  { id: "calcite-paper", labelZh: "暖纸浅色画布", labelEn: "Warm Paper Canvas" },
  { id: "calcite-dark", labelZh: "暖炭深色画布", labelEn: "Charcoal Dark Canvas" },
  { id: "obsidian", labelZh: "深空极夜画布", labelEn: "Obsidian Canvas" },
  { id: "tokyo-night", labelZh: "Tokyo Night", labelEn: "Tokyo Night" },
];

const STATIC_XTERM_THEMES: Readonly<Record<Exclude<TerminalThemeId, "auto">, TerminalXtermTheme>> = {
  "calcite-dark": {
    background: "#16171B",
    foreground: "#E7E3D8",
    cursor: "#EAB308",
    cursorAccent: "#16171B",
    selectionBackground: "rgba(234, 179, 8, 0.28)",
    black: "#1E2028",
    red: "#F87171",
    green: "#34D399",
    yellow: "#FBBF24",
    blue: "#60A5FA",
    magenta: "#C084FC",
    cyan: "#22D3EE",
    white: "#E7E3D8",
    brightBlack: "#646978",
    brightRed: "#FCA5A5",
    brightGreen: "#6EE7B7",
    brightYellow: "#FDE68A",
    brightBlue: "#93C5FD",
    brightMagenta: "#D8B4FE",
    brightCyan: "#67E8F9",
    brightWhite: "#F5F2EA",
  },
  obsidian: {
    background: "#0F1117",
    foreground: "#DCE2EE",
    cursor: "#60A5FA",
    cursorAccent: "#0F1117",
    selectionBackground: "rgba(96, 165, 250, 0.28)",
    black: "#151821",
    red: "#F43F5E",
    green: "#10B981",
    yellow: "#F59E0B",
    blue: "#3B82F6",
    magenta: "#A855F7",
    cyan: "#06B6D4",
    white: "#DCE2EE",
    brightBlack: "#555E70",
    brightRed: "#FB7185",
    brightGreen: "#34D399",
    brightYellow: "#FBBF24",
    brightBlue: "#60A5FA",
    brightMagenta: "#C084FC",
    brightCyan: "#22D3EE",
    brightWhite: "#F1F5F9",
  },
  "tokyo-night": {
    background: "#1A1B26",
    foreground: "#C0CAF5",
    cursor: "#7AA2F7",
    cursorAccent: "#1A1B26",
    selectionBackground: "rgba(122, 162, 247, 0.28)",
    black: "#15161E",
    red: "#F7768E",
    green: "#9ECE6A",
    yellow: "#E0AF68",
    blue: "#7AA2F7",
    magenta: "#BB9AF7",
    cyan: "#7DCFFF",
    white: "#A9B1D6",
    brightBlack: "#414868",
    brightRed: "#F7768E",
    brightGreen: "#9ECE6A",
    brightYellow: "#E0AF68",
    brightBlue: "#7AA2F7",
    brightMagenta: "#BB9AF7",
    brightCyan: "#7DCFFF",
    brightWhite: "#C0CAF5",
  },
  "calcite-paper": {
    background: "#FAF8F3",
    foreground: "#1E1D1A",
    cursor: "#CA8A04",
    cursorAccent: "#FAF8F3",
    selectionBackground: "rgba(202, 138, 4, 0.22)",
    black: "#27251F",
    red: "#DC2626",
    green: "#059669",
    yellow: "#B45309",
    blue: "#2563EB",
    magenta: "#7C3AED",
    cyan: "#0891B2",
    white: "#E5DFD0",
    brightBlack: "#736D60",
    brightRed: "#EF4444",
    brightGreen: "#10B981",
    brightYellow: "#D97706",
    brightBlue: "#3B82F6",
    brightMagenta: "#8B5CF6",
    brightCyan: "#06B6D4",
    brightWhite: "#FAF8F3",
  },
};

/**
 * 解析终端画布 xterm 配色：
 * - `auto`（默认）：严格跟随当前方解石全局主题（浅色主题使用柔和同步亮底+深墨字，暗色主题使用当前暗底+暖白字，光标随强调色）；
 * - 显式预设：仅调整 xterm 画布内景，外层工具栏/侧栏/单元格顶条始终与全站主题保持一致。
 */
export function resolveTerminalCanvasTheme(
  themeId: TerminalThemeId,
  appTheme: AppThemeSurfaceSnapshot,
): TerminalXtermTheme {
  if (themeId !== "auto") {
    return STATIC_XTERM_THEMES[themeId] ?? STATIC_XTERM_THEMES["calcite-paper"];
  }
  const accent = appTheme.accentColor || "#D97706";
  if (appTheme.colorScheme === "dark") {
    const bg = appTheme.surfaceBg || "#16171B";
    const fg = appTheme.textPrimary || "#E7E3D8";
    return {
      ...STATIC_XTERM_THEMES["calcite-dark"],
      background: bg,
      foreground: fg,
      cursor: accent,
      cursorAccent: bg,
    };
  }
  const bg = appTheme.surfaceBg || "#FAF8F3";
  const fg = appTheme.textPrimary || "#1E1D1A";
  return {
    ...STATIC_XTERM_THEMES["calcite-paper"],
    background: bg,
    foreground: fg,
    cursor: accent,
    cursorAccent: bg,
  };
}

export const DEFAULT_TERMINAL_GRID_PREFS: TerminalGridPrefs = {
  themeId: "auto",
  zoomPct: 100,
  fontFamily: TERMINAL_FONT_OPTIONS[0]!.value,
  defaultShell: "powershell",
  sidebarOpen: false,
};

const PREFS_STORAGE_KEY = "calcite.terminalGrid.prefs.v2";

export function readTerminalGridPrefs(fallbackShell?: TerminalShellId): TerminalGridPrefs {
  const base: TerminalGridPrefs = {
    ...DEFAULT_TERMINAL_GRID_PREFS,
    ...(fallbackShell ? { defaultShell: fallbackShell } : {}),
  };
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(PREFS_STORAGE_KEY) : null;
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<TerminalGridPrefs>;
    const validTheme = TERMINAL_THEME_OPTIONS.some((o) => o.id === parsed.themeId);
    const themeId: TerminalThemeId = validTheme && parsed.themeId ? parsed.themeId : base.themeId;
    const zoomPct =
      typeof parsed.zoomPct === "number" && Number.isFinite(parsed.zoomPct)
        ? Math.max(75, Math.min(160, Math.round(parsed.zoomPct)))
        : base.zoomPct;
    const defaultShell: TerminalShellId =
      parsed.defaultShell === "powershell" || parsed.defaultShell === "cmd" || parsed.defaultShell === "bash"
        ? parsed.defaultShell
        : base.defaultShell;
    const fontFamily =
      typeof parsed.fontFamily === "string" && parsed.fontFamily.trim().length > 0
        ? parsed.fontFamily
        : base.fontFamily;
    return {
      themeId,
      zoomPct,
      fontFamily,
      defaultShell,
      sidebarOpen: typeof parsed.sidebarOpen === "boolean" ? parsed.sidebarOpen : base.sidebarOpen,
    };
  } catch {
    return base;
  }
}

export function writeTerminalGridPrefs(prefs: TerminalGridPrefs): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch (err) {
    console.debug("[terminal-grid-model] persist grid prefs failed:", err);
  }
}

export function createBlueprintCells(rows: number, cols: number): GridBlueprintCell[] {
  const safeR = Math.max(1, Math.min(4, Math.round(rows)));
  const safeC = Math.max(1, Math.min(4, Math.round(cols)));
  const out: GridBlueprintCell[] = [];
  for (let r = 0; r < safeR; r += 1) {
    for (let c = 0; c < safeC; c += 1) {
      out.push({ id: `cell_${r}_${c}`, row: r, col: c, rowSpan: 1, colSpan: 1 });
    }
  }
  return out;
}

export function buildPresetBlueprint(preset: TerminalGridPresetId): {
  rows: number;
  cols: number;
  cells: GridBlueprintCell[];
} {
  if (preset === "1x1") return { rows: 1, cols: 1, cells: createBlueprintCells(1, 1) };
  if (preset === "1x2") return { rows: 1, cols: 2, cells: createBlueprintCells(1, 2) };
  if (preset === "2x1") return { rows: 2, cols: 1, cells: createBlueprintCells(2, 1) };
  if (preset === "2x2") return { rows: 2, cols: 2, cells: createBlueprintCells(2, 2) };
  if (preset === "2x3") return { rows: 2, cols: 3, cells: createBlueprintCells(2, 3) };
  return {
    rows: 2,
    cols: 2,
    cells: [
      { id: "cell_0_0", row: 0, col: 0, rowSpan: 2, colSpan: 1 },
      { id: "cell_0_1", row: 0, col: 1, rowSpan: 1, colSpan: 1 },
      { id: "cell_1_1", row: 1, col: 1, rowSpan: 1, colSpan: 1 },
    ],
  };
}

/** 校验所选单元格集合是否恰好拼成一个无缺口的完整矩形（Terminal Grid 经典合并语义）。 */
export function canMergeBlueprintCells(
  cells: readonly GridBlueprintCell[],
  selectedIds: readonly string[],
): { ok: true; row: number; col: number; rowSpan: number; colSpan: number } | { ok: false } {
  const uniqueIds = new Set(selectedIds);
  if (uniqueIds.size < 2) return { ok: false };
  const picked = cells.filter((c) => uniqueIds.has(c.id));
  if (picked.length < 2) return { ok: false };

  let minR = Infinity;
  let minC = Infinity;
  let maxR = -Infinity;
  let maxC = -Infinity;
  let area = 0;
  for (const cell of picked) {
    minR = Math.min(minR, cell.row);
    minC = Math.min(minC, cell.col);
    maxR = Math.max(maxR, cell.row + cell.rowSpan);
    maxC = Math.max(maxC, cell.col + cell.colSpan);
    area += cell.rowSpan * cell.colSpan;
  }
  const rowSpan = maxR - minR;
  const colSpan = maxC - minC;
  if (area !== rowSpan * colSpan) return { ok: false };

  for (const cell of cells) {
    if (uniqueIds.has(cell.id)) continue;
    const overlapR = cell.row < maxR && cell.row + cell.rowSpan > minR;
    const overlapC = cell.col < maxC && cell.col + cell.colSpan > minC;
    if (overlapR && overlapC) return { ok: false };
  }
  return { ok: true, row: minR, col: minC, rowSpan, colSpan };
}

export function mergeBlueprintCells(
  cells: readonly GridBlueprintCell[],
  selectedIds: readonly string[],
): GridBlueprintCell[] | null {
  const verdict = canMergeBlueprintCells(cells, selectedIds);
  if (!verdict.ok) return null;
  const uniqueIds = new Set(selectedIds);
  const kept = cells.filter((c) => !uniqueIds.has(c.id));
  kept.push({
    id: `cell_${verdict.row}_${verdict.col}_${verdict.rowSpan}x${verdict.colSpan}`,
    row: verdict.row,
    col: verdict.col,
    rowSpan: verdict.rowSpan,
    colSpan: verdict.colSpan,
  });
  return kept.sort((a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col));
}

export function splitBlueprintCell(
  cells: readonly GridBlueprintCell[],
  cellId: string,
): GridBlueprintCell[] | null {
  const target = cells.find((c) => c.id === cellId);
  if (!target || (target.rowSpan === 1 && target.colSpan === 1)) return null;
  const next = cells.filter((c) => c.id !== cellId);
  for (let r = target.row; r < target.row + target.rowSpan; r += 1) {
    for (let c = target.col; c < target.col + target.colSpan; c += 1) {
      next.push({ id: `cell_${r}_${c}`, row: r, col: c, rowSpan: 1, colSpan: 1 });
    }
  }
  return next.sort((a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col));
}

export function equalFractions(count: number): number[] {
  return Array.from({ length: Math.max(1, count) }, () => 1);
}

export function gridTemplateFromFractions(fractions: readonly number[]): string {
  return fractions.map((f) => `${Math.max(0.25, f).toFixed(3)}fr`).join(" ");
}
