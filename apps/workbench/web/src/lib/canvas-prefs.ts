/**
 * Wave 8 · 画布交互与桌面偏好（纯逻辑 + localStorage 持久化，零 React 依赖）。
 *
 * - 默认 `wheelMode = "zoom"`（桌面鼠标习惯：滚轮缩放、拖拽平移）；
 * - 可在设置页切换 `"pan"`（触控板习惯：滚轮平移、双指/Ctrl+滚轮缩放）。
 */

export type CanvasWheelMode = "zoom" | "pan";

/** 主画布与预制件工厂子画布共享的统一缩放区间。 */
export const CANVAS_ZOOM_BOUNDS = { minZoom: 0.22, maxZoom: 1.7 } as const;

export interface WorkbenchPanelSizes {
  leftDrawerWidth: number;
  rightDrawerWidth: number;
  bottomConsoleHeight: number;
}

export const DEFAULT_PANEL_SIZES: WorkbenchPanelSizes = {
  leftDrawerWidth: 232,
  rightDrawerWidth: 360,
  bottomConsoleHeight: 228,
};

/**
 * 左侧三段式书签竖条固定占位（.left-workspace-shell 的 44px）。
 * 右侧抽屉是同一 flex 行里的兄弟节点，窄视口必须为它留出空间，
 * 否则 390px 宽下“44 + 360”会超出视口约 14px，面板右侧被裁切。
 */
export const WORKBENCH_LEFT_RAIL_WIDTH = 44;

/** 将右侧抽屉宽度夹到“视口宽度 - 左侧书签栏”，不产生横向溢出。 */
export function clampRightDrawerWidth(
  width: number,
  viewportWidth?: number,
): number {
  const preferred = Number.isFinite(width) ? Math.max(0, Math.round(width)) : DEFAULT_PANEL_SIZES.rightDrawerWidth;
  const viewport = viewportWidth ?? (typeof window !== "undefined" ? window.innerWidth : 0);
  if (!Number.isFinite(viewport) || viewport <= 0) return preferred;
  return Math.max(0, Math.min(preferred, Math.max(0, Math.round(viewport - WORKBENCH_LEFT_RAIL_WIDTH))));
}

/**
 * 右侧抽屉内联尺寸：桌面保持用户拖拽宽度，窄视口用 CSS `min()` 自动让出书签栏。
 * 内联值是响应式的，无需 JS resize 监听，也不会覆盖后续媒体查询的移动端规则。
 */
export function rightDrawerSizeStyle(width: number): { width: string; flexBasis: string } {
  const size = `min(${Math.round(width)}px, calc(100vw - ${WORKBENCH_LEFT_RAIL_WIDTH}px))`;
  return { width: size, flexBasis: size };
}

const WHEEL_MODE_KEY = "calcite.workbench.canvasWheelMode";
const PANEL_SIZES_KEY = "calcite.workbench.panelSizes";
const INSPECTOR_AUTO_OPEN_KEY = "calcite.workbench.inspectorAutoOpen";
const WORKBENCH_MODULES_KEY = "calcite.workbench.modules.v1";
export const CALCITE_PREFS_CHANGED_EVENT = "calcite:prefs-changed";

export interface WorkbenchModulesPrefs {
  showAssistantDock: boolean;
  showMissionRoom: boolean;
}

export const DEFAULT_WORKBENCH_MODULES_PREFS: WorkbenchModulesPrefs = {
  showAssistantDock: true,
  showMissionRoom: true,
};

export function readWorkbenchModulesPrefs(): WorkbenchModulesPrefs {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(WORKBENCH_MODULES_KEY) : null;
    if (!raw) return { ...DEFAULT_WORKBENCH_MODULES_PREFS };
    const parsed = JSON.parse(raw) as Partial<WorkbenchModulesPrefs>;
    return {
      showAssistantDock: parsed.showAssistantDock !== false,
      showMissionRoom: parsed.showMissionRoom !== false,
    };
  } catch (err) {
    void err;
    return { ...DEFAULT_WORKBENCH_MODULES_PREFS };
  }
}

export function writeWorkbenchModulesPrefs(patch: Partial<WorkbenchModulesPrefs>): WorkbenchModulesPrefs {
  const next: WorkbenchModulesPrefs = { ...readWorkbenchModulesPrefs(), ...patch };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(WORKBENCH_MODULES_KEY, JSON.stringify(next));
    }
  } catch (err) {
    void err;
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(CALCITE_PREFS_CHANGED_EVENT, { detail: { modules: next } }));
  }
  return next;
}

export function readInspectorAutoOpen(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(INSPECTOR_AUTO_OPEN_KEY) === "1";
  } catch (err) {
    void err;
    return false;
  }
}

export function writeInspectorAutoOpen(enabled: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(INSPECTOR_AUTO_OPEN_KEY, enabled ? "1" : "0");
    }
  } catch (err) {
    void err;
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(CALCITE_PREFS_CHANGED_EVENT, { detail: { inspectorAutoOpen: enabled } }));
  }
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(v)));
}

/** 旧默认宽度：恰好等于它的存档视为“从未手动调过”，自动迁移到新的更窄默认值。 */
const LEGACY_LEFT_DRAWER_DEFAULT = 280;

export function clampPanelSizes(raw?: Partial<WorkbenchPanelSizes> | null): WorkbenchPanelSizes {
  const storedLeft = Number(raw?.leftDrawerWidth ?? DEFAULT_PANEL_SIZES.leftDrawerWidth);
  const leftDrawerWidth = storedLeft === LEGACY_LEFT_DRAWER_DEFAULT ? DEFAULT_PANEL_SIZES.leftDrawerWidth : storedLeft;
  return {
    leftDrawerWidth: clamp(leftDrawerWidth, 200, 520),
    rightDrawerWidth: clamp(Number(raw?.rightDrawerWidth ?? DEFAULT_PANEL_SIZES.rightDrawerWidth), 280, 960),
    bottomConsoleHeight: clamp(Number(raw?.bottomConsoleHeight ?? DEFAULT_PANEL_SIZES.bottomConsoleHeight), 140, 480),
  };
}

export function readPanelSizes(): WorkbenchPanelSizes {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(PANEL_SIZES_KEY) : null;
    if (raw) return clampPanelSizes(JSON.parse(raw) as Partial<WorkbenchPanelSizes>);
  } catch (err) {
    console.debug("[canvas-prefs] read panel sizes failed:", err);
  }
  return { ...DEFAULT_PANEL_SIZES };
}

let desktopPanelSizesTimer: ReturnType<typeof setTimeout> | null = null;
let pendingDesktopPanelSizes: WorkbenchPanelSizes | null = null;

function flushDesktopPanelSizes(): void {
  if (desktopPanelSizesTimer !== null) {
    clearTimeout(desktopPanelSizesTimer);
    desktopPanelSizesTimer = null;
  }
  const next = pendingDesktopPanelSizes;
  pendingDesktopPanelSizes = null;
  if (!next) return;
  try {
    const desktop = typeof window !== "undefined"
      ? (window as unknown as { calciteDesktop?: { writePref?: (k: string, v: unknown) => Promise<boolean> } }).calciteDesktop
      : undefined;
    void desktop?.writePref?.("panelSizes", next);
  } catch (err) {
    console.debug("[canvas-prefs] mirror panel sizes to desktop failed:", err);
  }
}

export function writePanelSizes(patch: Partial<WorkbenchPanelSizes>): WorkbenchPanelSizes {
  const next = clampPanelSizes({ ...readPanelSizes(), ...patch });
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(PANEL_SIZES_KEY, JSON.stringify(next));
  } catch (err) {
    console.debug("[canvas-prefs] persist panel sizes failed:", err);
  }
  // 面板拖拽会以 60fps 高频触发；桌面端落盘 IPC 合并为 150ms 防抖写入，避免主进程每像素 writeFileSync。
  pendingDesktopPanelSizes = next;
  if (desktopPanelSizesTimer !== null) clearTimeout(desktopPanelSizesTimer);
  desktopPanelSizesTimer = setTimeout(flushDesktopPanelSizes, 150);
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(CALCITE_PREFS_CHANGED_EVENT, { detail: { panelSizes: next } }));
  }
  return next;
}

export function readCanvasWheelMode(): CanvasWheelMode {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(WHEEL_MODE_KEY) : null;
    if (raw === "pan" || raw === "zoom") return raw;
  } catch (err) {
    console.debug("[canvas-prefs] read wheel mode failed:", err);
  }
  return "zoom";
}

export function writeCanvasWheelMode(mode: CanvasWheelMode): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(WHEEL_MODE_KEY, mode);
  } catch (err) {
    console.debug("[canvas-prefs] persist wheel mode failed:", err);
  }
  try {
    const desktop = typeof window !== "undefined"
      ? (window as unknown as { calciteDesktop?: { writePref?: (k: string, v: unknown) => Promise<boolean> } }).calciteDesktop
      : undefined;
    void desktop?.writePref?.("canvasWheelMode", mode);
  } catch (err) {
    console.debug("[canvas-prefs] mirror wheel mode to desktop failed:", err);
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(CALCITE_PREFS_CHANGED_EVENT, { detail: { wheelMode: mode } }));
  }
}

/** Wave 9：桌面启动时从 `~/.calcite/agent/workbench-prefs.json` 回填偏好，避免端口变化丢设置。 */
export async function hydrateDesktopPrefs(): Promise<void> {
  try {
    const desktop = typeof window !== "undefined"
      ? (window as unknown as { calciteDesktop?: { readPrefs?: () => Promise<Record<string, unknown>> } }).calciteDesktop
      : undefined;
    if (!desktop?.readPrefs) return;
    const prefs = await desktop.readPrefs();
    if (prefs.canvasWheelMode === "zoom" || prefs.canvasWheelMode === "pan") {
      if (typeof localStorage !== "undefined") localStorage.setItem(WHEEL_MODE_KEY, prefs.canvasWheelMode);
      window.dispatchEvent(new CustomEvent(CALCITE_PREFS_CHANGED_EVENT, { detail: { wheelMode: prefs.canvasWheelMode } }));
    }
    if (prefs.panelSizes && typeof prefs.panelSizes === "object") {
      const clamped = clampPanelSizes(prefs.panelSizes as Partial<WorkbenchPanelSizes>);
      if (typeof localStorage !== "undefined") localStorage.setItem(PANEL_SIZES_KEY, JSON.stringify(clamped));
      window.dispatchEvent(new CustomEvent(CALCITE_PREFS_CHANGED_EVENT, { detail: { panelSizes: clamped } }));
    }
  } catch (err) {
    console.debug("[canvas-prefs] hydrate desktop prefs failed:", err);
  }
}

/** 顺时针旋转 90°（0 → 90 → 180 → 270 → 0）。 */
export function nextOrientation(current: 0 | 90 | 180 | 270 = 0): 0 | 90 | 180 | 270 {
  if (current === 0) return 90;
  if (current === 90) return 180;
  if (current === 180) return 270;
  return 0;
}

/**
 * 从脚本源码头部注释自动解析 `@in` / `@out` 端口声明。
 * 例：
 *   // @in prompt:text 提示词
 *   // @out frames:image 关键帧
 */
export function parseScriptPortAnnotations(code: string): {
  inputs: Array<{ id: string; label: string; dataType: "text" | "image" | "video" | "audio" | "file" | "json" | "any" }>;
  outputs: Array<{ id: string; label: string; dataType: "text" | "image" | "video" | "audio" | "file" | "json" | "any" }>;
} {
  const validTypes = new Set(["text", "image", "video", "audio", "file", "json", "any"]);
  const inputs: Array<{ id: string; label: string; dataType: "text" | "image" | "video" | "audio" | "file" | "json" | "any" }> = [];
  const outputs: Array<{ id: string; label: string; dataType: "text" | "image" | "video" | "audio" | "file" | "json" | "any" }> = [];
  const lines = code.split(/\r?\n/).slice(0, 40);
  for (const line of lines) {
    const match = line.match(/@(in|out)\s+([a-zA-Z0-9_-]+)(?::([a-zA-Z]+))?(?:\s+(.+))?$/);
    if (!match) continue;
    const dir = match[1];
    const id = match[2]!;
    const rawType = (match[3] ?? "any").toLowerCase();
    const dataType = (validTypes.has(rawType) ? rawType : "any") as "text" | "image" | "video" | "audio" | "file" | "json" | "any";
    const label = (match[4] ?? id).trim();
    const target = dir === "in" ? inputs : outputs;
    if (!target.some((p) => p.id === id)) target.push({ id, label, dataType });
  }
  return { inputs, outputs };
}
