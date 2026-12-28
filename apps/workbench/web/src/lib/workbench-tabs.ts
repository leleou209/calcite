/**
 * VS Code / 浏览器风格工作台多标签页纯逻辑（零 React 依赖，可独立单测）。
 *
 * 已与 `shell/tab-page-registry.ts`（12 类规范页签，`D-25` / `AG-11`）对齐：
 * - 支持多个不同画布标签页共存，以及预制件工厂、任务作战室、数据知识库（合并原 knowledge + collab-table）、
 *   触发器、编辑器、浏览器、终端、应用专员、电脑操控、版本分支管理与设置；
 * - 从 `localStorage` 恢复旧布局时自动通过 `normalizeLegacyTabKind` 无损迁移
 *   `knowledge` → `data-knowledge (subtab: "library")` 与
 *   `collab-table` → `data-knowledge (subtab: "tables")`。
 */
import {
  WORKBENCH_TAB_PAGE_SPECS,
  closeAllTabs,
  closeOtherTabs,
  closeTabById,
  closeTabsToRight,
  cycleActiveTab,
  getTabPageLabel,
  normalizeLegacyTabKind,
  type CanonicalWorkbenchTabKind,
  type DataKnowledgeSubtab,
  type LegacyWorkbenchTabKind,
} from "../shell/tab-page-registry.ts";
import type { LocaleId } from "./i18n.ts";

export type WorkbenchTabKind = CanonicalWorkbenchTabKind;
export type AnyWorkbenchTabKind = CanonicalWorkbenchTabKind | LegacyWorkbenchTabKind;

export interface WorkbenchTab {
  id: string;
  kind: WorkbenchTabKind;
  title: string;
  /** 画布 / 版本页签绑定的产线 ID；支持复数画布页签共存。 */
  graphId?: string;
  /** 画布草稿未保存提示点。 */
  dirty?: boolean;
  /** 仅保存恢复定位所需的非敏感参数（如 `{ subtab: "tables" }`）。 */
  params?: Record<string, string>;
}

export interface WorkbenchTabState {
  tabs: WorkbenchTab[];
  activeTabId: string | null;
  /** 用户主动关闭了全部页签：保持干净空态起始页，不被自动同步强行弹回画布。 */
  explicitEmpty?: boolean;
}

export const CANONICAL_TAB_KINDS: readonly WorkbenchTabKind[] = WORKBENCH_TAB_PAGE_SPECS.map((s) => s.kind);

export function makeCanvasTabId(graphId: string): string {
  return `canvas:${graphId}`;
}

export function makeVersionsTabId(graphId?: string | null): string {
  return graphId ? `versions:${graphId}` : "versions";
}

export function createEmptyTabState(explicitEmpty = false): WorkbenchTabState {
  return { tabs: [], activeTabId: null, ...(explicitEmpty ? { explicitEmpty: true } : {}) };
}

/**
 * 打开或聚焦指定标签页：
 * - 若同 `id` 已存在，保持原位并更新 `title`/`dirty`/`params`，直接设为激活态；
 * - 若新开 `versions` 页签且同一产线的父 `canvas` 页签已打开，紧贴其右侧停靠；
 * - 否则追加到末尾并激活。
 */
export function openOrFocusTab(state: WorkbenchTabState, incoming: WorkbenchTab): WorkbenchTabState {
  const existingIdx = state.tabs.findIndex((t) => t.id === incoming.id);
  if (existingIdx >= 0) {
    const nextTabs = state.tabs.slice();
    const prev = nextTabs[existingIdx]!;
    nextTabs[existingIdx] = {
      ...prev,
      title: incoming.title || prev.title,
      graphId: incoming.graphId ?? prev.graphId,
      dirty: incoming.dirty ?? prev.dirty,
      params: incoming.params ? { ...(prev.params ?? {}), ...incoming.params } : prev.params,
    };
    return { tabs: nextTabs, activeTabId: incoming.id, explicitEmpty: false };
  }
  if (incoming.kind === "versions" && incoming.graphId) {
    const parentIdx = state.tabs.findIndex((t) => t.kind === "canvas" && t.graphId === incoming.graphId);
    if (parentIdx >= 0) {
      const nextTabs = [
        ...state.tabs.slice(0, parentIdx + 1),
        incoming,
        ...state.tabs.slice(parentIdx + 1),
      ];
      return { tabs: nextTabs, activeTabId: incoming.id, explicitEmpty: false };
    }
  }
  return {
    tabs: [...state.tabs, incoming],
    activeTabId: incoming.id,
    explicitEmpty: false,
  };
}

/**
 * 激活已有标签页；不存在时保持原状态不变。
 */
export function activateTab(state: WorkbenchTabState, tabId: string): WorkbenchTabState {
  if (state.activeTabId === tabId) return state;
  if (!state.tabs.some((t) => t.id === tabId)) return state;
  return { ...state, activeTabId: tabId };
}

/**
 * 关闭指定标签页：
 * - 若关闭的是当前激活标签，优先聚焦右侧相邻标签，其次左侧相邻标签；
 * - 若全部关闭，`activeTabId` 变为 `null` 且 `explicitEmpty` 置 `true`。
 */
export function closeTab(state: WorkbenchTabState, tabId: string): WorkbenchTabState {
  return closeTabById(state, tabId);
}

export { closeAllTabs, closeOtherTabs, closeTabsToRight, cycleActiveTab };

/**
 * Dynamically localize tab display titles for builtin non-graph tab kinds
 * and the ` · 版本与分支` / ` · Versions` suffix on `versions` tabs.
 */
export function resolveTabDisplayTitle(
  tab: Pick<WorkbenchTab, "title" | "graphId" | "params"> & { kind: string },
  locale: LocaleId,
): string {
  const isZh = locale !== "en-US";
  if (tab.params?.customAppId) {
    return (tab.params.customAppTitle || tab.title).trim() || tab.params.customAppId;
  }
  if (tab.kind === "editor" && tab.params?.editorMode) {
    if (tab.params.editorMode === "file") {
      return (tab.params.fileName || tab.title).trim() || (isZh ? "编辑器" : "Editor");
    }
    if (tab.params.editorMode === "diff" || tab.params.editorMode === "node") {
      return (tab.params.title || tab.title).trim() || (isZh ? "编辑器" : "Editor");
    }
  }
  if (tab.kind === "canvas") {
    return tab.title;
  }
  if (tab.kind === "versions") {
    const base = tab.title
      .replace(/\s*·\s*(?:版本与分支|存档|Versions(?:\s*&\s*Branches)?)\s*$/i, "")
      .trim();
    const isGeneric =
      !base ||
      base === "版本" ||
      base === "版本与分支" ||
      base === "Graph" ||
      base === "Pipeline" ||
      base === "Versions" ||
      base === "Versions & Branches";
    if (isGeneric) {
      return isZh ? "版本与分支" : "Versions & Branches";
    }
    return isZh ? `${base} · 版本与分支` : `${base} · Versions`;
  }
  if (tab.kind === "gallery") return isZh ? "产线列表" : "Pipelines";
  if (tab.kind === "knowledge") return isZh ? "知识库" : "Knowledge";
  if (tab.kind === "collab-table") return isZh ? "协作表" : "Collab Tables";
  if (tab.kind === "new-tab") return isZh ? "新建标签页" : "New Tab";
  const normalized = normalizeLegacyTabKind(tab.kind);
  if (normalized) return getTabPageLabel(normalized.kind, isZh);
  return tab.title;
}

/**
 * 与项目真实产线列表同步：
 * - 同步重命名后的画布与版本页签标题；
 * - 移除已被删除的画布与版本页签；
 * - 同步当前活动画布的草稿脏标记。
 */
export function syncCanvasTabsWithGraphs(
  state: WorkbenchTabState,
  graphs: Array<{ graphId: string; name: string }>,
  activeGraphId?: string | null,
  hasDraftChanges?: boolean,
  options?: { pruneWhenEmpty?: boolean },
): WorkbenchTabState {
  const byId = new Map(graphs.map((g) => [g.graphId, g.name]));
  const canPruneMissing = graphs.length > 0 || Boolean(options?.pruneWhenEmpty);
  let changed = false;
  const nextTabs: WorkbenchTab[] = [];
  for (const tab of state.tabs) {
    if (tab.kind === "canvas" && tab.graphId) {
      if (canPruneMissing && !byId.has(tab.graphId)) {
        changed = true;
        continue;
      }
      const nextTitle = byId.get(tab.graphId) ?? tab.title;
      const nextDirty = tab.graphId === activeGraphId ? Boolean(hasDraftChanges) : Boolean(tab.dirty);
      if (nextTitle !== tab.title || nextDirty !== Boolean(tab.dirty)) {
        changed = true;
        nextTabs.push({ ...tab, title: nextTitle, dirty: nextDirty });
        continue;
      }
    } else if (tab.kind === "versions" && tab.graphId) {
      if (canPruneMissing && !byId.has(tab.graphId)) {
        changed = true;
        continue;
      }
      const graphName = byId.get(tab.graphId);
      if (graphName) {
        const suffixMatch = tab.title.match(/(\s*·\s*(?:版本与分支|存档|Versions(?:\s*&\s*Branches)?)\s*)$/i);
        const suffix = suffixMatch && /Versions/i.test(suffixMatch[1]!) ? " · Versions" : " · 版本与分支";
        const nextTitle = `${graphName}${suffix}`;
        if (nextTitle !== tab.title) {
          changed = true;
          nextTabs.push({ ...tab, title: nextTitle });
          continue;
        }
      }
    }
    nextTabs.push(tab);
  }
  if (!changed) return state;
  const activeStillExists = state.activeTabId !== null && nextTabs.some((t) => t.id === state.activeTabId);
  return {
    tabs: nextTabs,
    activeTabId: activeStillExists ? state.activeTabId : (nextTabs[0]?.id ?? null),
  };
}

export interface PersistedTabStateInput {
  tabs?: Array<{
    id?: unknown;
    kind?: unknown;
    title?: unknown;
    graphId?: unknown;
    params?: unknown;
  }>;
  activeTabId?: unknown;
  explicitEmpty?: unknown;
}

/**
 * Pure migration helper: normalize persisted tab list (merging legacy
 * `knowledge` + `collab-table` into single `data-knowledge` tab while
 * preserving active tab focus and subtab preference).
 */
export function migratePersistedTabState(parsed: PersistedTabStateInput | null | undefined): WorkbenchTabState {
  if (!parsed || typeof parsed !== "object") return createEmptyTabState();
  const rawTabs = Array.isArray(parsed.tabs) ? parsed.tabs : [];
  const rawActiveId = typeof parsed.activeTabId === "string" ? parsed.activeTabId : null;

  const seen = new Set<string>();
  const legacyIdMap = new Map<string, string>();
  const tabs: WorkbenchTab[] = [];
  let activeSubtabOverride: DataKnowledgeSubtab | undefined;

  for (const item of rawTabs) {
    if (!item || typeof item.id !== "string" || !item.id || typeof item.kind !== "string") continue;
    const normalized = normalizeLegacyTabKind(item.kind);
    if (!normalized) continue;

    const isLegacyMerged = normalized.kind === "data-knowledge" && item.kind !== "data-knowledge";
    const nextId = isLegacyMerged ? "data-knowledge" : item.id;
    legacyIdMap.set(item.id, nextId);

    const rawParams =
      item.params && typeof item.params === "object" && !Array.isArray(item.params)
        ? Object.fromEntries(
            Object.entries(item.params as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : undefined;

    const mergedParams: Record<string, string> | undefined = normalized.subtab
      ? { ...(rawParams ?? {}), subtab: normalized.subtab }
      : rawParams;

    if (isLegacyMerged && item.id === rawActiveId && normalized.subtab) {
      activeSubtabOverride = normalized.subtab;
    }

    if (seen.has(nextId)) {
      if (isLegacyMerged && item.id === rawActiveId && normalized.subtab) {
        const existingIdx = tabs.findIndex((t) => t.id === nextId);
        if (existingIdx >= 0) {
          const prev = tabs[existingIdx]!;
          tabs[existingIdx] = {
            ...prev,
            params: { ...(prev.params ?? {}), subtab: normalized.subtab },
          };
        }
      }
      continue;
    }

    seen.add(nextId);
    const fallbackTitle = isLegacyMerged
      ? "数据知识库"
      : (typeof item.title === "string" && item.title.trim() ? item.title : nextId);

    tabs.push({
      id: nextId,
      kind: normalized.kind,
      title: isLegacyMerged
        ? (typeof item.title === "string" && item.title.trim() ? item.title : fallbackTitle)
        : fallbackTitle,
      ...(typeof item.graphId === "string" ? { graphId: item.graphId } : {}),
      ...(mergedParams && Object.keys(mergedParams).length > 0 ? { params: mergedParams } : {}),
    });
  }

  if (activeSubtabOverride) {
    const dk = tabs.find((t) => t.id === "data-knowledge");
    if (dk) {
      dk.params = { ...(dk.params ?? {}), subtab: activeSubtabOverride };
    }
  }

  const mappedActiveId = rawActiveId ? (legacyIdMap.get(rawActiveId) ?? rawActiveId) : null;
  const activeTabId =
    mappedActiveId && tabs.some((t) => t.id === mappedActiveId)
      ? mappedActiveId
      : (tabs[0]?.id ?? null);
  const explicitEmpty = tabs.length === 0 && Boolean(parsed.explicitEmpty);
  return { tabs, activeTabId, ...(explicitEmpty ? { explicitEmpty: true } : {}) };
}
