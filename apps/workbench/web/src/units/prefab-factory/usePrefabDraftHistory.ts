/**
 * Prefab Factory 2.0 · 80 步事务式撤销 / 重做历史栈与纯草稿变换辅助。
 *
 * 设计要点：
 * - 离散编辑（文本、配色、端口、能力模块等）通过 `pushSnapshot` 入栈；
 * - 连续拖拽（顶点塑形、边推拉、缩放、端口沿周长拖放）通过
 *   `beginTransaction` -> (skipHistory 临时更新) -> `commitTransaction` 合并为单步撤销；
 * - 拖拽中途按 Escape / 取消时，`abortTransaction` 完整回滚到拖拽前状态，
 *   若该次拖拽触发了内置预制件自动派生（auto-fork），同时回退自动派生。
 */
import { useCallback, useMemo, useRef, useState } from "react";
import type {
  NodeConfig,
  NodePortsConfig,
  PortDef,
  Prefab,
  PrefabAssetKind,
  PrefabPresentationDefaults,
} from "../../types.ts";
import { localizePrefab, pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { resolveNodeClass } from "../../lib/node-kind-registry.ts";
import { countPrefabsByCategory, matchesCategoryFilter, type PrefabCategoryFilter } from "../../lib/prefab-category-view.ts";
import { resolveEffectivePrefabPresentation } from "../../lib/node-presentation.ts";
import { defaultDeliveryForType } from "../../lib/port-wiring.ts";
import {
  getCleanPrefabDisplayName,
  getPrefabExposedControls,
  makeUniqueWorkspacePrefabId,
  resolveAssetKind,
  setPrefabExposedControls,
  syncChamberPrefabPorts,
} from "../../lib/prefab-factory-logic.ts";
import { nextPortId, type LibraryFilter } from "./factory-helpers.ts";

export const MAX_HISTORY = 80;

export interface PrefabDraftHistoryState {
  past: Prefab[];
  future: Prefab[];
  txBase: Prefab | null;
  txDirtyBase: boolean;
  txForkedFromBuiltin: boolean;
}

export interface AbortedDraftTransaction {
  restoreDraft: Prefab;
  restoreDirty: boolean;
  revertedFork: boolean;
}

export interface PrefabDraftHistorySummary {
  canUndo: boolean;
  canRedo: boolean;
  historyCount: number;
}

export interface PrefabDraftHistoryController {
  readonly state: PrefabDraftHistoryState;
  readonly pushSnapshot: (prevDraft: Prefab) => void;
  readonly beginTransaction: (baseDraft: Prefab, wasDirty: boolean, forkedFromBuiltin: boolean) => void;
  readonly commitTransaction: (currentDraft?: Prefab) => boolean;
  readonly abortTransaction: () => AbortedDraftTransaction | null;
  readonly undo: (currentDraft: Prefab) => Prefab | null;
  readonly redo: (currentDraft: Prefab) => Prefab | null;
  readonly resetHistory: () => void;
  readonly isTransactionActive: () => boolean;
  readonly getSummary: () => PrefabDraftHistorySummary;
}

export interface PrefabDraftHistoryApi {
  readonly pushSnapshot: (prevDraft: Prefab) => void;
  readonly beginTransaction: (baseDraft: Prefab, wasDirty: boolean, forkedFromBuiltin: boolean) => void;
  readonly commitTransaction: (currentDraft?: Prefab) => boolean;
  readonly abortTransaction: () => AbortedDraftTransaction | null;
  readonly undo: (currentDraft: Prefab) => Prefab | null;
  readonly redo: (currentDraft: Prefab) => Prefab | null;
  readonly resetHistory: () => void;
  readonly isTransactionActive: () => boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly historyCount: number;
}

function draftsDiffer(a: Prefab, b: Prefab): boolean {
  if (a === b) return false;
  return JSON.stringify(a) !== JSON.stringify(b);
}

/** 创建可脱离 React 独立运行的 80 步事务式历史栈（便于单元测试与 Hook 复用）。 */
export function createPrefabDraftHistoryController(
  getCurrentDraft?: () => Prefab | undefined,
  maxHistory = MAX_HISTORY,
): PrefabDraftHistoryController {
  const cap = Math.max(1, maxHistory);
  const state: PrefabDraftHistoryState = {
    past: [],
    future: [],
    txBase: null,
    txDirtyBase: false,
    txForkedFromBuiltin: false,
  };

  const pushPast = (snapshot: Prefab) => {
    state.past.push(snapshot);
    while (state.past.length > cap) state.past.shift();
  };

  const pushFuture = (snapshot: Prefab) => {
    state.future.push(snapshot);
    while (state.future.length > cap) state.future.shift();
  };

  const clearTx = () => {
    state.txBase = null;
    state.txDirtyBase = false;
    state.txForkedFromBuiltin = false;
  };

  const pushSnapshot = (prevDraft: Prefab) => {
    pushPast(structuredClone(prevDraft));
    state.future = [];
  };

  const commitTransaction = (currentDraft?: Prefab): boolean => {
    if (!state.txBase) return false;
    const base = state.txBase;
    const latest = currentDraft ?? getCurrentDraft?.();
    clearTx();
    const changed = latest === undefined ? true : draftsDiffer(latest, base);
    if (!changed) return false;
    pushPast(base);
    state.future = [];
    return true;
  };

  const beginTransaction = (baseDraft: Prefab, wasDirty: boolean, forkedFromBuiltin: boolean) => {
    if (state.txBase) commitTransaction();
    state.txBase = structuredClone(baseDraft);
    state.txDirtyBase = wasDirty;
    state.txForkedFromBuiltin = forkedFromBuiltin;
  };

  const abortTransaction = (): AbortedDraftTransaction | null => {
    if (!state.txBase) return null;
    const result: AbortedDraftTransaction = {
      restoreDraft: structuredClone(state.txBase),
      restoreDirty: state.txDirtyBase,
      revertedFork: state.txForkedFromBuiltin,
    };
    clearTx();
    return result;
  };

  const undo = (currentDraft: Prefab): Prefab | null => {
    if (state.txBase) clearTx();
    if (state.past.length === 0) return null;
    const target = state.past.pop()!;
    pushFuture(structuredClone(currentDraft));
    return structuredClone(target);
  };

  const redo = (currentDraft: Prefab): Prefab | null => {
    if (state.txBase) clearTx();
    if (state.future.length === 0) return null;
    const target = state.future.pop()!;
    pushPast(structuredClone(currentDraft));
    return structuredClone(target);
  };

  const resetHistory = () => {
    state.past = [];
    state.future = [];
    clearTx();
  };

  return {
    state,
    pushSnapshot,
    beginTransaction,
    commitTransaction,
    abortTransaction,
    undo,
    redo,
    resetHistory,
    isTransactionActive: () => state.txBase !== null,
    getSummary: () => ({
      canUndo: state.past.length > 0,
      canRedo: state.future.length > 0,
      historyCount: state.past.length,
    }),
  };
}

export function usePrefabDraftHistory(
  getCurrentDraft?: () => Prefab | undefined,
  maxHistory = MAX_HISTORY,
): PrefabDraftHistoryApi {
  const getCurrentDraftRef = useRef(getCurrentDraft);
  getCurrentDraftRef.current = getCurrentDraft;

  const controllerRef = useRef<PrefabDraftHistoryController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createPrefabDraftHistoryController(() => getCurrentDraftRef.current?.(), maxHistory);
  }

  const [summary, setSummary] = useState<PrefabDraftHistorySummary>(() => controllerRef.current!.getSummary());

  const syncSummary = useCallback(() => {
    const next = controllerRef.current!.getSummary();
    setSummary((prev) =>
      prev.canUndo === next.canUndo && prev.canRedo === next.canRedo && prev.historyCount === next.historyCount
        ? prev
        : next,
    );
  }, []);

  const pushSnapshot = useCallback((prevDraft: Prefab) => {
    controllerRef.current!.pushSnapshot(prevDraft);
    syncSummary();
  }, [syncSummary]);

  const beginTransaction = useCallback((baseDraft: Prefab, wasDirty: boolean, forkedFromBuiltin: boolean) => {
    controllerRef.current!.beginTransaction(baseDraft, wasDirty, forkedFromBuiltin);
    syncSummary();
  }, [syncSummary]);

  const commitTransaction = useCallback((currentDraft?: Prefab): boolean => {
    const committed = controllerRef.current!.commitTransaction(currentDraft ?? getCurrentDraftRef.current?.());
    syncSummary();
    return committed;
  }, [syncSummary]);

  const abortTransaction = useCallback((): AbortedDraftTransaction | null => {
    const res = controllerRef.current!.abortTransaction();
    syncSummary();
    return res;
  }, [syncSummary]);

  const undo = useCallback((currentDraft: Prefab): Prefab | null => {
    const restored = controllerRef.current!.undo(currentDraft);
    syncSummary();
    return restored;
  }, [syncSummary]);

  const redo = useCallback((currentDraft: Prefab): Prefab | null => {
    const restored = controllerRef.current!.redo(currentDraft);
    syncSummary();
    return restored;
  }, [syncSummary]);

  const resetHistory = useCallback(() => {
    controllerRef.current!.resetHistory();
    syncSummary();
  }, [syncSummary]);

  const isTransactionActive = useCallback(() => controllerRef.current!.isTransactionActive(), []);

  return useMemo(
    () => ({
      pushSnapshot, beginTransaction, commitTransaction, abortTransaction,
      undo, redo, resetHistory, isTransactionActive,
      canUndo: summary.canUndo, canRedo: summary.canRedo, historyCount: summary.historyCount,
    }),
    [pushSnapshot, beginTransaction, commitTransaction, abortTransaction, undo, redo, resetHistory, isTransactionActive, summary.canUndo, summary.canRedo, summary.historyCount],
  );
}

// ── 纯草稿与筛选辅助（供 usePrefabFactoryCore 复用与单元测试） ────────────

const SIMPLE_PATH_RE = /^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/;
const UNSAFE_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isBuiltinPrefab(p: Prefab): boolean {
  return Boolean(p.builtin || p.id.startsWith("builtin:"));
}

export function buildPresentationDefaults(
  effective: ReturnType<typeof resolveEffectivePrefabPresentation>,
): PrefabPresentationDefaults {
  return {
    w: effective.w,
    h: effective.h,
    shape: effective.shape,
    orientation: effective.orientation,
    accentColor: effective.accentColor,
    ...(effective.surfaceColor ? { surfaceColor: effective.surfaceColor } : {}),
    ...(typeof effective.borderRadius === "number" ? { borderRadius: effective.borderRadius } : {}),
    showPortLabels: effective.showPortLabels,
    ...(effective.aspectRatio ? { aspectRatio: effective.aspectRatio } : {}),
    ...(effective.cardSections !== undefined ? { cardSections: effective.cardSections } : {}),
    ...(effective.geometry ? { geometry: effective.geometry } : {}),
  };
}

export function matchesPrefabLibraryQuery(p: Prefab, queryLower: string, locale: LocaleId): boolean {
  if (!queryLower) return true;
  const loc = localizePrefab(p, locale);
  const cls = resolveAssetKind(p) === "chamber" ? "chamber" : resolveNodeClass(p.primitive, p.defaults);
  const tags = p.annotation?.tags?.join(" ") ?? "";
  return (
    p.name.toLowerCase().includes(queryLower) ||
    getCleanPrefabDisplayName(p.name).toLowerCase().includes(queryLower) ||
    loc.name.toLowerCase().includes(queryLower) ||
    loc.description.toLowerCase().includes(queryLower) ||
    (p.description ?? "").toLowerCase().includes(queryLower) ||
    p.id.toLowerCase().includes(queryLower) ||
    (p.category ?? "").toLowerCase().includes(queryLower) ||
    cls.toLowerCase().includes(queryLower) ||
    tags.toLowerCase().includes(queryLower)
  );
}

export function filterLibraryPrefabs(
  allPrefabs: readonly Prefab[],
  filter: LibraryFilter,
  searchQuery: string,
  categoryFilter: PrefabCategoryFilter,
  locale: LocaleId,
) {
  const q = searchQuery.trim().toLowerCase();
  const mine: Prefab[] = [];
  const builtins: Prefab[] = [];
  for (const p of allPrefabs) {
    if (!matchesPrefabLibraryQuery(p, q, locale)) continue;
    const kind = resolveAssetKind(p);
    if (isBuiltinPrefab(p)) {
      if (filter === "all" || (filter === "node" && kind === "node") || (filter === "chamber" && kind === "chamber")) {
        builtins.push(p);
      }
    } else if (filter === "all" || filter === kind) {
      mine.push(p);
    }
  }
  const counts = countPrefabsByCategory([...mine, ...builtins]);
  if (categoryFilter !== "all") {
    return {
      myPrefabs: mine.filter((p) => matchesCategoryFilter(p, categoryFilter)),
      builtinPrefabs: builtins.filter((p) => matchesCategoryFilter(p, categoryFilter)),
      categoryCounts: counts,
    };
  }
  return { myPrefabs: mine, builtinPrefabs: builtins, categoryCounts: counts };
}

export function applyPresentationPatch(prev: Prefab, patch: Partial<PrefabPresentationDefaults>): Prefab {
  const merged: PrefabPresentationDefaults = { ...(prev.presentation ?? {}), ...patch };
  if (patch.surfaceColor === undefined && "surfaceColor" in patch) delete merged.surfaceColor;
  if (patch.w === undefined && "w" in patch) delete merged.w;
  if (patch.h === undefined && "h" in patch) delete merged.h;
  if (patch.geometry === undefined && "geometry" in patch) delete merged.geometry;
  return { ...prev, presentation: merged };
}

export function normalizePrefabForSave(
  current: Prefab,
  isSavedOnServer: boolean,
  allPrefabIds: readonly string[],
): Prefab {
  const normalized: Prefab =
    resolveAssetKind(current) === "chamber"
      ? syncChamberPrefabPorts(current, "outer_to_inner")
      : structuredClone(current);
  if (!normalized.defaults.label || normalized.defaults.label.trim().length === 0) {
    normalized.defaults.label = normalized.name.trim();
  }
  if (normalized.annotation) {
    const summary = normalized.annotation.summary?.trim();
    const notes = normalized.annotation.notes?.trim();
    const tags = Array.isArray(normalized.annotation.tags)
      ? normalized.annotation.tags.map((t) => t.trim()).filter(Boolean)
      : undefined;
    if (summary || notes || (tags && tags.length > 0)) {
      normalized.annotation = {
        ...(summary ? { summary } : {}),
        ...(notes ? { notes } : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
      };
    } else {
      delete normalized.annotation;
    }
  }
  if (typeof normalized.aiPrompt === "string") {
    const trimmedAi = normalized.aiPrompt.trim();
    if (trimmedAi) normalized.aiPrompt = trimmedAi;
    else delete normalized.aiPrompt;
  }
  if (!isSavedOnServer && (!normalized.id.startsWith("ws:") || normalized.id.length <= 3)) {
    normalized.id = makeUniqueWorkspacePrefabId(normalized.name, allPrefabIds, resolveAssetKind(normalized));
  }
  return normalized;
}

function writeSimpleBindPath(target: Record<string, unknown>, path: string, value: unknown): void {
  if (!SIMPLE_PATH_RE.test(path)) return;
  const parts = path.split(".");
  if (parts.some((seg) => UNSAFE_PATH_KEYS.has(seg))) return;
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i]!;
    const existing = cursor[key];
    cursor[key] =
      existing && typeof existing === "object" && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>) }
        : {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]!] = value;
}

export function applyLabValuesToPrefabDraft(
  prev: Prefab,
  previewControlValues: Record<string, string | number | boolean>,
): { prefab: Prefab; updatedCount: number } {
  const controls = getPrefabExposedControls(prev);
  const nextDefaults = structuredClone(prev.defaults ?? {}) as Record<string, unknown>;
  let updatedCount = 0;
  const nextControls = controls.map((ctrl) => {
    if (!Object.prototype.hasOwnProperty.call(previewControlValues, ctrl.key)) return ctrl;
    const val = previewControlValues[ctrl.key]!;
    updatedCount += 1;
    const bindPath = ctrl.bindPath?.trim();
    if (bindPath) {
      if (bindPath.startsWith("chamber:")) {
        const rest = bindPath.slice("chamber:".length);
        const sep = rest.indexOf(":");
        const sub = nextDefaults.subgraph as Prefab["defaults"]["subgraph"] | undefined;
        if (sep > 0 && sub?.inlineGraph?.nodes) {
          const innerNode = sub.inlineGraph.nodes[rest.slice(0, sep).trim()];
          if (innerNode) {
            const overrides = structuredClone(innerNode.overrides ?? {}) as Record<string, unknown>;
            writeSimpleBindPath(overrides, rest.slice(sep + 1).trim(), val);
            innerNode.overrides = overrides as Partial<NodeConfig>;
          }
        }
      } else {
        writeSimpleBindPath(nextDefaults, bindPath, val);
      }
    }
    return { ...ctrl, defaultValue: val };
  });
  if (updatedCount === 0) return { prefab: prev, updatedCount: 0 };
  return {
    prefab: setPrefabExposedControls({ ...prev, defaults: nextDefaults as Partial<NodeConfig> }, nextControls),
    updatedCount,
  };
}

export function createPortForSide(
  side: "in" | "out",
  list: readonly PortDef[],
  assetKind: PrefabAssetKind,
  locale: LocaleId,
): PortDef {
  const cycleTypes = ["text", "image", "json", "file"] as const;
  const id = nextPortId(side, list);
  const dataType = cycleTypes[list.length % cycleTypes.length]!;
  if (side === "in") {
    return {
      id,
      label: assetKind === "chamber"
        ? pickLocale(locale, `输入引脚 ${list.length + 1}`, `Input Pin ${list.length + 1}`)
        : pickLocale(locale, `输入 ${list.length + 1}`, `Input ${list.length + 1}`),
      dataType,
      role: "required",
      origin: "declared",
      delivery: assetKind === "chamber" ? "bus_only" : defaultDeliveryForType(dataType),
      bundleMode: "single",
    };
  }
  return {
    id,
    label: assetKind === "chamber"
      ? pickLocale(locale, `输出引脚 ${list.length + 1}`, `Output Pin ${list.length + 1}`)
      : pickLocale(locale, `输出 ${list.length + 1}`, `Output ${list.length + 1}`),
    dataType,
    role: "normal",
    origin: "declared",
  };
}

export function patchPortInList(
  side: "in" | "out",
  ports: { inputs: PortDef[]; outputs: PortDef[] },
  index: number,
  patch: Partial<PortDef>,
): NodePortsConfig | null {
  const curIn = ports.inputs.map((p) => ({ ...p }));
  const curOut = ports.outputs.map((p) => ({ ...p }));
  const targetList = side === "in" ? curIn : curOut;
  const item = targetList[index];
  if (!item) return null;
  const merged = { ...item, ...patch };
  if (side === "in" && patch.role) merged.optional = patch.role === "optional" || patch.role === "context";
  if (side === "in" && patch.dataType && patch.delivery === undefined && item.delivery !== "bus_only") {
    merged.delivery = defaultDeliveryForType(patch.dataType);
  }
  if (side === "in" && patch.dataType === "bundle" && patch.bundleMode === undefined) {
    merged.bundleMode = "packet";
    merged.multiple = true;
  }
  targetList[index] = merged;
  return { inputs: curIn, outputs: curOut };
}

export function reorderPortsToIndex(
  side: "in" | "out",
  ports: { inputs: PortDef[]; outputs: PortDef[] },
  fromIndex: number,
  toIndex: number,
): NodePortsConfig | null {
  const curIn = [...ports.inputs];
  const curOut = [...ports.outputs];
  const list = side === "in" ? curIn : curOut;
  if (fromIndex < 0 || fromIndex >= list.length) return null;
  const clamped = Math.max(0, Math.min(list.length - 1, toIndex));
  if (fromIndex === clamped) return null;
  const [moved] = list.splice(fromIndex, 1);
  list.splice(clamped, 0, moved!);
  return { inputs: curIn, outputs: curOut };
}

export function movePortAcrossSides(
  fromSide: "in" | "out",
  portId: string,
  ports: { inputs: PortDef[]; outputs: PortDef[] },
  assetKind: PrefabAssetKind,
  targetIndex?: number,
): { nextPorts: NodePortsConfig; dstSide: "in" | "out"; nextId: string } | null {
  const curIn = ports.inputs.map((p) => ({ ...p }));
  const curOut = ports.outputs.map((p) => ({ ...p }));
  const srcList = fromSide === "in" ? curIn : curOut;
  const dstSide: "in" | "out" = fromSide === "in" ? "out" : "in";
  const dstList = dstSide === "in" ? curIn : curOut;
  const idx = srcList.findIndex((p) => p.id === portId);
  if (idx < 0) return null;
  const [removed] = srcList.splice(idx, 1);
  if (!removed) return null;
  const usedIds = new Set(dstList.map((p) => p.id));
  const nextId = usedIds.has(removed.id) ? nextPortId(dstSide, dstList) : removed.id;
  const moved: PortDef =
    dstSide === "in"
      ? {
          id: nextId,
          label: removed.label,
          dataType: removed.dataType,
          role: "required",
          origin: "declared",
          delivery: assetKind === "chamber" ? "bus_only" : defaultDeliveryForType(removed.dataType),
          bundleMode: removed.dataType === "bundle" ? "packet" : removed.multiple ? "collection" : "single",
          ...(removed.multiple ? { multiple: true } : {}),
        }
      : {
          id: nextId,
          label: removed.label,
          dataType: removed.dataType,
          role: "normal",
          origin: "declared",
          ...(removed.multiple ? { multiple: true } : {}),
        };
  if (typeof targetIndex === "number" && Number.isFinite(targetIndex)) {
    dstList.splice(Math.max(0, Math.min(dstList.length, Math.round(targetIndex))), 0, moved);
  } else {
    dstList.push(moved);
  }
  return { nextPorts: { inputs: curIn, outputs: curOut }, dstSide, nextId };
}
