/**
 * Unified Keyboard Shortcuts Registry (Single Source of Truth).
 *
 * Consumed by:
 * - `shell/useWorkbenchModalsAndHotkeys.ts` (Global Workbench hotkeys)
 * - `units/canvas/interaction/canvas-shortcuts.ts` (Canvas & Node Edit hotkeys)
 * - `units/canvas/view/CanvasContextOverlays.tsx` (Live `?` canvas cheatsheet overlay)
 * - `components/settings/HabitsShortcutsWorkspace.tsx` (Settings -> Habits & Shortcuts page)
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { readDesktopPrefs, writeDesktopPref } from "./desktop-bridge.ts";

export type ShortcutScope = "global" | "canvas" | "node";

export type ShortcutActionId =
  | "global.commandPalette"
  | "global.toggleAssistant"
  | "global.toggleConsole"
  | "global.toggleEditor"
  | "global.toggleSidebar"
  | "global.openSettings"
  | "global.saveSnapshot"
  | "global.toggleTerminal"
  | "canvas.spacePan"
  | "canvas.fitView"
  | "canvas.zoomIn"
  | "canvas.zoomOut"
  | "canvas.toggleHelp"
  | "canvas.cancel"
  | "node.undo"
  | "node.redo"
  | "node.selectAll"
  | "node.copy"
  | "node.paste"
  | "node.duplicate"
  | "node.delete"
  | "node.rotatePorts"
  | "node.toggleBypass"
  | "node.nudge";

export interface ShortcutDefinition {
  readonly id: ShortcutActionId;
  readonly scope: ShortcutScope;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly descriptionZh: string;
  readonly descriptionEn: string;
  readonly defaultCombo: string;
  readonly altDefaultCombos?: readonly string[];
  readonly editable: boolean;
}

/** Map of actionId -> custom combo string ("" means explicitly unbound after conflict overwrite). */
export type ShortcutOverrides = Partial<Record<ShortcutActionId, string>>;

export interface KeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export const SHORTCUTS_STORAGE_KEY = "calcite.workbench.shortcuts.v1";
export const CALCITE_SHORTCUTS_CHANGED_EVENT = "calcite:shortcuts-changed";

function def(
  id: ShortcutActionId,
  scope: ShortcutScope,
  labelZh: string,
  labelEn: string,
  descriptionZh: string,
  descriptionEn: string,
  defaultCombo: string,
  opts?: { alt?: readonly string[]; editable?: boolean },
): ShortcutDefinition {
  return {
    id,
    scope,
    labelZh,
    labelEn,
    descriptionZh,
    descriptionEn,
    defaultCombo,
    ...(opts?.alt ? { altDefaultCombos: opts.alt } : {}),
    editable: opts?.editable ?? true,
  };
}

export const SHORTCUT_CATALOG: readonly ShortcutDefinition[] = Object.freeze([
  // Global Workbench
  def("global.commandPalette", "global", "命令面板", "Command Palette", "快速搜索命令、聚焦节点或原地创建预制件节点", "Search commands, jump to nodes, or spawn prefabs on canvas", "Mod+K"),
  def("global.toggleAssistant", "global", "开关 AI 助手", "Toggle AI Assistant", "展开或收起右侧 AI 助手与治理协同抽屉", "Open or collapse the right-hand AI Assistant drawer", "Mod+I"),
  def("global.toggleConsole", "global", "开关底部控制台", "Toggle Bottom Console", "展开或折叠底部变量、运行历史与审批控制台", "Expand or collapse the bottom variables, runs & approvals console", "Mod+J"),
  def("global.toggleEditor", "global", "开关统一编辑器", "Toggle Multi-Tab Editor", "打开或关闭代码、Markdown、媒体与白板多标签编辑器", "Open or close the code, Markdown, media & board editor", "Mod+E"),
  def("global.toggleSidebar", "global", "收放左侧工作区栏", "Toggle Left Sidebar", "展开或收起左侧项目、产线与资源树侧边栏", "Expand or collapse the left workspace & resources sidebar", "Mod+B"),
  def("global.openSettings", "global", "打开工作台设置", "Open Workbench Settings", "打开或聚焦「工作台设置」标签页", "Open or focus the Workbench Settings tab", "Mod+,"),
  def("global.saveSnapshot", "global", "保存版本存档", "Save Snapshot", "将当前产线草稿固化为一个可回溯的版本快照", "Commit current pipeline draft into a version snapshot", "Mod+S"),
  def("global.toggleTerminal", "global", "开关内置终端", "Toggle Embedded Terminal", "打开或收起内置工作区 Shell 终端浮层", "Open or collapse the embedded workspace shell terminal", "Mod+`"),
  // Canvas Navigation
  def("canvas.spacePan", "canvas", "临时抓手平移画布", "Hold to Pan Canvas", "按住空格键并拖拽左键以抓手方式平移画布（固定手势）", "Hold Space and drag with left button to pan the canvas (fixed gesture)", "Space", { editable: false }),
  def("canvas.fitView", "canvas", "适配整图视野", "Fit Canvas View", "自动缩放并居中显示当前画布全部节点", "Auto-zoom and center all nodes in the active canvas", "F", { alt: ["Mod+0"] }),
  def("canvas.zoomIn", "canvas", "放大画布", "Zoom In Canvas", "按步进放大当前画布缩放比例", "Step zoom in on the active canvas", "Mod+=", { alt: ["Mod++"] }),
  def("canvas.zoomOut", "canvas", "缩小画布", "Zoom Out Canvas", "按步进缩小当前画布缩放比例", "Step zoom out on the active canvas", "Mod+-"),
  def("canvas.toggleHelp", "canvas", "画布快捷键速查浮卡", "Canvas Shortcuts Overlay", "在画布左下角展开或关闭实时快捷键速查卡片", "Toggle the live keyboard & mouse cheatsheet card on canvas", "?"),
  def("canvas.cancel", "canvas", "取消选择 / 关闭浮层", "Cancel / Close Overlay", "退出当前浮层、右键菜单或清空节点/连线选择（固定系统键）", "Dismiss active popovers/menus or clear canvas selection (fixed key)", "Escape", { editable: false }),
  // Node Editing
  def("node.undo", "node", "撤销拓扑或布局", "Undo Topology or Layout", "撤销上一次节点拓扑变更或画布布局拖拽", "Undo the last topology operation or canvas layout batch", "Mod+Z"),
  def("node.redo", "node", "重做拓扑变更", "Redo Topology Change", "恢复已撤销的节点拓扑修改", "Redo the previously undone topology change", "Mod+Y", { alt: ["Mod+Shift+Z"] }),
  def("node.selectAll", "node", "全选活动节点", "Select All Active Nodes", "选中当前画布层全部活动节点（不含总线引脚）", "Select all active nodes in the current canvas layer", "Mod+A"),
  def("node.copy", "node", "复制选中节点", "Copy Selected Nodes", "将当前选中的节点复制到画布剪贴板", "Copy selected nodes to the canvas clipboard", "Mod+C"),
  def("node.paste", "node", "粘贴节点", "Paste Nodes", "将剪贴板中的节点错位粘贴到当前画布", "Paste copied nodes onto the active canvas", "Mod+V"),
  def("node.duplicate", "node", "原地克隆选中节点", "Duplicate Selected Nodes", "在当前画布就地克隆所选节点并保持选中", "Clone currently selected nodes in place", "Mod+D"),
  def("node.delete", "node", "删除选中节点或连线", "Delete Selected Nodes or Edge", "删除当前选中的节点或连线并回收演化端口", "Delete selected nodes or edge with safe port cleanup", "Delete", { alt: ["Backspace"] }),
  def("node.rotatePorts", "node", "顺时针旋转端口 90°", "Rotate Ports 90° Clockwise", "按 0° -> 90° -> 180° -> 270° 旋转选中节点端口朝向", "Cycle selected node port orientation clockwise in 90° steps", "R"),
  def("node.toggleBypass", "node", "旁路 / 恢复选中节点", "Toggle Node Bypass", "有选中节点时切换旁路直通态（无选中节点时回退至左侧栏快捷键）", "Toggle bypass passthrough on selected nodes (yields to sidebar when none selected)", "Mod+B"),
  def("node.nudge", "node", "微调选中节点位置", "Nudge Selected Nodes", "方向键 8px、Shift+方向键 32px 精细微调选中节点位置（固定方向键组）", "Move selected nodes by 8px (or 32px with Shift) using arrow keys (fixed group)", "Arrows", { editable: false }),
]);

export const SHORTCUT_BY_ID: Readonly<Record<ShortcutActionId, ShortcutDefinition>> = Object.freeze(
  Object.fromEntries(SHORTCUT_CATALOG.map((item) => [item.id, item])) as Record<ShortcutActionId, ShortcutDefinition>,
);

const RESERVED_COMBOS = new Set<string>(["Mod+W", "Mod+Q", "Mod+R", "Alt+F4"]);
/** OS clipboard & text-edit shortcuts that must never be hijacked by `global`-scope commands. */
const GLOBAL_RESERVED_EDIT_COMBOS = new Set<string>(["Mod+C", "Mod+V", "Mod+X", "Mod+A", "Mod+Z"]);

/** Documented built-in fallback pair where `node.toggleBypass` yields to `global.toggleSidebar` on `Mod+B`. */
function isAllowedCrossScopePair(a: ShortcutActionId, b: ShortcutActionId, normalizedCombo: string): boolean {
  return (
    normalizedCombo === "Mod+B" &&
    ((a === "global.toggleSidebar" && b === "node.toggleBypass") ||
      (a === "node.toggleBypass" && b === "global.toggleSidebar"))
  );
}

const SHIFTED_SYMBOLS = new Set<string>([
  "?", "+", "~", "!", "@", "#", "$", "%", "^", "&", "*", "(", ")", "_", "{", "}", "|", ":", "\"", "<", ">",
]);

const BARE_MODIFIER_KEYS = new Set<string>([
  "Control", "Shift", "Alt", "Meta", "OS", "Dead", "Process", "Unidentified", "AltGraph", "CapsLock", "NumLock", "ScrollLock",
]);

const KEY_ALIAS_MAP: Readonly<Record<string, string>> = Object.freeze({
  esc: "Escape",
  escape: "Escape",
  del: "Delete",
  delete: "Delete",
  backspace: "Backspace",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  space: "Space",
  arrows: "Arrows",
  arrowup: "ArrowUp",
  up: "ArrowUp",
  arrowdown: "ArrowDown",
  down: "ArrowDown",
  arrowleft: "ArrowLeft",
  left: "ArrowLeft",
  arrowright: "ArrowRight",
  right: "ArrowRight",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
});

function normalizeKeyToken(rawKey: string, code?: string): string | null {
  if (rawKey === " " || rawKey === "Spacebar" || code === "Space") return "Space";
  const trimmed = rawKey.trim();
  if (!trimmed || BARE_MODIFIER_KEYS.has(trimmed)) return null;
  const alias = KEY_ALIAS_MAP[trimmed.toLowerCase()];
  if (alias) return alias;
  if (/^f([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
  if (trimmed.length === 1) return /^[a-z]$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
  return null;
}

export interface ParsedCombo {
  mod: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

export function parseCombo(rawCombo: string): ParsedCombo | null {
  const input = String(rawCombo ?? "").trim();
  if (!input) return null;

  let mod = false;
  let alt = false;
  let shift = false;
  const parts: string[] = [];
  if (input === "+") {
    parts.push("+");
  } else if (input.endsWith("++")) {
    const prefix = input.slice(0, -2);
    if (prefix) parts.push(...prefix.split("+").filter(Boolean));
    parts.push("+");
  } else {
    parts.push(...input.split("+").filter(Boolean));
  }
  if (parts.length === 0) return null;

  const keyRaw = parts[parts.length - 1]!;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const token = parts[i]!.toLowerCase();
    if (token === "mod" || token === "ctrl" || token === "control" || token === "cmd" || token === "meta") mod = true;
    else if (token === "alt" || token === "option") alt = true;
    else if (token === "shift") shift = true;
    else return null;
  }

  const key = normalizeKeyToken(keyRaw);
  if (!key) return null;
  if (SHIFTED_SYMBOLS.has(key)) shift = false;
  return { mod, alt, shift, key };
}

export function normalizeCombo(rawCombo: string): string | null {
  const parsed = parseCombo(rawCombo);
  if (!parsed) return null;
  const out: string[] = [];
  if (parsed.mod) out.push("Mod");
  if (parsed.alt) out.push("Alt");
  if (parsed.shift) out.push("Shift");
  out.push(parsed.key);
  return out.join("+");
}

export function eventToCombo(event: KeyboardEventLike): string | null {
  if (event.isComposing || event.keyCode === 229) return null;
  const key = normalizeKeyToken(event.key, event.code);
  if (!key) return null;
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("Mod");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey && !SHIFTED_SYMBOLS.has(key)) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

export function isReservedCombo(combo: string, scope?: ShortcutScope): boolean {
  const normalized = normalizeCombo(combo);
  if (!normalized) return false;
  if (RESERVED_COMBOS.has(normalized)) return true;
  if (scope === "global" && GLOBAL_RESERVED_EDIT_COMBOS.has(normalized)) return true;
  return false;
}

export function matchesCombo(event: KeyboardEventLike, combo: string): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  const parsed = parseCombo(combo);
  if (!parsed) return false;

  const evMod = Boolean(event.ctrlKey || event.metaKey);
  const evAlt = Boolean(event.altKey);
  const evShift = Boolean(event.shiftKey);

  if (parsed.key === "?" && !parsed.mod && !parsed.alt) {
    return !evMod && !evAlt && (event.key === "?" || (evShift && event.key === "/"));
  }
  if ((parsed.key === "=" || parsed.key === "+") && parsed.mod && !parsed.alt) {
    return evMod && !evAlt && (event.key === "=" || event.key === "+");
  }
  if (parsed.key === "Space") {
    return evMod === parsed.mod && evAlt === parsed.alt && evShift === parsed.shift && (event.code === "Space" || event.key === " ");
  }
  if (evMod !== parsed.mod || evAlt !== parsed.alt) return false;
  if (!SHIFTED_SYMBOLS.has(parsed.key) && evShift !== parsed.shift) return false;

  return normalizeKeyToken(event.key, event.code) === parsed.key;
}

export function sanitizeShortcutOverrides(raw: unknown): ShortcutOverrides {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const clean: ShortcutOverrides = {};
  for (const item of SHORTCUT_CATALOG) {
    if (!item.editable || !Object.prototype.hasOwnProperty.call(rec, item.id)) continue;
    const value = rec[item.id];
    if (typeof value !== "string") continue;
    if (value.trim() === "") {
      clean[item.id] = "";
      continue;
    }
    const normalized = normalizeCombo(value);
    if (!normalized || isReservedCombo(normalized, item.scope)) continue;
    if (normalized !== normalizeCombo(item.defaultCombo)) clean[item.id] = normalized;
  }
  return clean;
}

export function readShortcutOverrides(): ShortcutOverrides {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(SHORTCUTS_STORAGE_KEY);
    return raw ? sanitizeShortcutOverrides(JSON.parse(raw)) : {};
  } catch (err) {
    console.warn("[shortcuts-registry] failed to read overrides:", err);
    return {};
  }
}

export function writeShortcutOverrides(
  overrides: ShortcutOverrides,
  options?: { skipDesktopMirror?: boolean },
): ShortcutOverrides {
  const clean = sanitizeShortcutOverrides(overrides);
  if (typeof localStorage !== "undefined") {
    try {
      if (Object.keys(clean).length === 0) localStorage.removeItem(SHORTCUTS_STORAGE_KEY);
      else localStorage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(clean));
    } catch (err) {
      console.warn("[shortcuts-registry] failed to persist overrides:", err);
    }
  }
  if (!options?.skipDesktopMirror) void writeDesktopPref("shortcuts", clean);
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(CALCITE_SHORTCUTS_CHANGED_EVENT, { detail: clean }));
  }
  return clean;
}

let desktopHydratedOnce = false;

export async function hydrateDesktopShortcuts(): Promise<ShortcutOverrides> {
  if (desktopHydratedOnce) return readShortcutOverrides();
  desktopHydratedOnce = true;
  try {
    const prefs = await readDesktopPrefs();
    if (prefs.shortcuts && typeof prefs.shortcuts === "object" && !Array.isArray(prefs.shortcuts)) {
      if (Object.keys(readShortcutOverrides()).length === 0) {
        return writeShortcutOverrides(prefs.shortcuts as ShortcutOverrides, { skipDesktopMirror: true });
      }
    }
  } catch (err) {
    console.warn("[shortcuts-registry] failed to hydrate desktop shortcuts:", err);
  }
  return readShortcutOverrides();
}

export function getEffectiveBinding(actionId: ShortcutActionId, overrides?: ShortcutOverrides): string {
  const item = SHORTCUT_BY_ID[actionId];
  const map = overrides ?? readShortcutOverrides();
  if (item.editable && Object.prototype.hasOwnProperty.call(map, actionId)) return map[actionId] ?? "";
  return item.defaultCombo;
}

export function isShortcutCustomized(actionId: ShortcutActionId, overrides?: ShortcutOverrides): boolean {
  const item = SHORTCUT_BY_ID[actionId];
  if (!item.editable) return false;
  return Object.prototype.hasOwnProperty.call(overrides ?? readShortcutOverrides(), actionId);
}

export function getEffectiveCombosForAction(actionId: ShortcutActionId, overrides?: ShortcutOverrides): string[] {
  const item = SHORTCUT_BY_ID[actionId];
  const map = overrides ?? readShortcutOverrides();
  if (item.editable && Object.prototype.hasOwnProperty.call(map, actionId)) {
    const custom = map[actionId] ?? "";
    return custom ? [custom] : [];
  }
  return [item.defaultCombo, ...(item.altDefaultCombos ?? [])];
}

export function matchesShortcut(
  event: KeyboardEventLike,
  actionId: ShortcutActionId,
  overrides?: ShortcutOverrides,
): boolean {
  for (const combo of getEffectiveCombosForAction(actionId, overrides)) {
    if (matchesCombo(event, combo)) return true;
  }
  return false;
}

export function findShortcutConflicts(
  actionId: ShortcutActionId,
  combo: string,
  overrides?: ShortcutOverrides,
): ShortcutDefinition[] {
  const normalized = normalizeCombo(combo);
  if (!normalized) return [];
  const target = SHORTCUT_BY_ID[actionId];
  const map = overrides ?? readShortcutOverrides();
  return SHORTCUT_CATALOG.filter((candidate) => {
    if (candidate.id === actionId) return false;
    const sameScope = candidate.scope === target.scope;
    const involvesGlobal = target.scope === "global" || candidate.scope === "global";
    if (!sameScope && !involvesGlobal) return false;
    if (!sameScope && isAllowedCrossScopePair(actionId, candidate.id, normalized)) return false;
    return getEffectiveCombosForAction(candidate.id, map).some((c) => normalizeCombo(c) === normalized);
  });
}

export interface SetShortcutResult {
  ok: boolean;
  overrides: ShortcutOverrides;
  conflicts?: ShortcutDefinition[];
  reason?: "not-editable" | "invalid-combo" | "reserved-combo" | "conflict";
}

export function setCustomShortcut(
  actionId: ShortcutActionId,
  rawCombo: string,
  opts?: { resolveConflict?: "error" | "overwrite" },
): SetShortcutResult {
  const item = SHORTCUT_BY_ID[actionId];
  const current = readShortcutOverrides();
  if (!item.editable) return { ok: false, overrides: current, reason: "not-editable" };
  const normalized = normalizeCombo(rawCombo);
  if (!normalized) return { ok: false, overrides: current, reason: "invalid-combo" };
  if (isReservedCombo(normalized, item.scope)) return { ok: false, overrides: current, reason: "reserved-combo" };

  const conflicts = findShortcutConflicts(actionId, normalized, current);
  if (conflicts.length > 0 && (conflicts.some((c) => !c.editable) || opts?.resolveConflict !== "overwrite")) {
    return { ok: false, overrides: current, conflicts, reason: "conflict" };
  }

  const next: ShortcutOverrides = { ...current };
  if (conflicts.length > 0 && opts?.resolveConflict === "overwrite") {
    for (const conflictDef of conflicts) {
      const defaults = [conflictDef.defaultCombo, ...(conflictDef.altDefaultCombos ?? [])].map((c) => normalizeCombo(c));
      if (defaults.includes(normalized)) next[conflictDef.id] = "";
      else delete next[conflictDef.id];
    }
  }

  if (normalized === normalizeCombo(item.defaultCombo)) delete next[actionId];
  else next[actionId] = normalized;

  return { ok: true, overrides: writeShortcutOverrides(next) };
}

export function resetShortcut(actionId: ShortcutActionId): ShortcutOverrides {
  const current = readShortcutOverrides();
  if (!Object.prototype.hasOwnProperty.call(current, actionId)) return current;
  const next: ShortcutOverrides = { ...current };
  delete next[actionId];
  return writeShortcutOverrides(next);
}

export function resetAllShortcuts(): ShortcutOverrides {
  return writeShortcutOverrides({});
}

export function exportShortcutsJson(overrides?: ShortcutOverrides): string {
  return JSON.stringify({ calciteShortcuts: 1, overrides: sanitizeShortcutOverrides(overrides ?? readShortcutOverrides()) }, null, 2);
}

export function importShortcutsJson(rawJson: string): { overrides: ShortcutOverrides; importedCount: number } {
  const parsed = JSON.parse(rawJson) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid shortcuts JSON payload");
  }
  const rec = parsed as Record<string, unknown>;
  const source = rec.overrides && typeof rec.overrides === "object" && !Array.isArray(rec.overrides) ? rec.overrides : rec;
  const saved = writeShortcutOverrides(sanitizeShortcutOverrides(source));
  return { overrides: saved, importedCount: Object.keys(saved).length };
}

export function detectMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "");
}

const DISPLAY_KEY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  Escape: "Esc",
  Delete: "Del",
  Backspace: "Backspace",
  Space: "Space",
  Arrows: "Arrows",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
});

export function formatComboTokens(combo: string, platform?: "mac" | "other"): string[] {
  const trimmed = String(combo ?? "").trim();
  if (!trimmed) return [];
  const isMac = platform ? platform === "mac" : detectMacPlatform();
  const parsed = parseCombo(trimmed);
  if (!parsed) return [trimmed];

  const tokens: string[] = [];
  if (parsed.mod) tokens.push(isMac ? "Cmd" : "Ctrl");
  if (parsed.alt) tokens.push(isMac ? "Opt" : "Alt");
  if (parsed.shift) tokens.push("Shift");
  tokens.push(DISPLAY_KEY_LABELS[parsed.key] ?? parsed.key);
  return tokens;
}

export function formatComboLabel(combo: string, platform?: "mac" | "other"): string {
  return formatComboTokens(combo, platform).join("+");
}

export function useShortcutsRegistry() {
  const [overrides, setOverrides] = useState<ShortcutOverrides>(() => readShortcutOverrides());

  useEffect(() => {
    void hydrateDesktopShortcuts().then((hydrated) => setOverrides(hydrated));
    const onChanged = (ev: Event): void => {
      const detail = (ev as CustomEvent<ShortcutOverrides>).detail;
      setOverrides(detail ? sanitizeShortcutOverrides(detail) : readShortcutOverrides());
    };
    const onStorage = (ev: StorageEvent): void => {
      if (ev.key === SHORTCUTS_STORAGE_KEY) setOverrides(readShortcutOverrides());
    };
    window.addEventListener(CALCITE_SHORTCUTS_CHANGED_EVENT, onChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CALCITE_SHORTCUTS_CHANGED_EVENT, onChanged);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const getBinding = useCallback((actionId: ShortcutActionId): string => getEffectiveBinding(actionId, overrides), [overrides]);
  const isCustomized = useCallback((actionId: ShortcutActionId): boolean => isShortcutCustomized(actionId, overrides), [overrides]);
  const customCount = useMemo(() => Object.keys(overrides).length, [overrides]);

  return {
    catalog: SHORTCUT_CATALOG,
    overrides,
    customCount,
    getBinding,
    isCustomized,
    setBinding: setCustomShortcut,
    resetBinding: resetShortcut,
    resetAll: resetAllShortcuts,
    exportJson: () => exportShortcutsJson(overrides),
    importJson: importShortcutsJson,
  };
}
