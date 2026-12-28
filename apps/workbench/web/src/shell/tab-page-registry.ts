/**
 * U02 · Authoritative Workbench Tab-Page Registry (`D-25` / `D-28` / `AG-11`).
 *
 * Single source of truth for all 12 canonical workbench tab-page classes:
 * - Zero direct imports of business page components (pure metadata + optional
 *   runtime renderer registration via `registerTabPageRenderer`).
 * - Pure Node-testable module (no runtime `.tsx` imports).
 * - Merges legacy `"knowledge"` + `"collab-table"` into `"data-knowledge"`.
 */
import type { ComponentType } from "react";

export type CanonicalWorkbenchTabKind =
  | "canvas"
  | "versions"
  | "factory"
  | "missions"
  | "data-knowledge"
  | "triggers"
  | "editor"
  | "browser"
  | "terminal"
  | "app-specialists"
  | "desktop"
  | "settings";

export type LegacyWorkbenchTabKind = "knowledge" | "collab-table";

export type DataKnowledgeSubtab = "overview" | "vault" | "library" | "tables";

export type TabInstanceMode = "singleton" | "per-graph" | "multi";
export type TabScope = "graph" | "workspace" | "global";
export type TabViewportMode = "viewport-fill" | "page-scroll";
export type TabChromeMode = "bare" | "hub-shell" | "settings-subnav";
export type TabKeepAliveMode = "unmount-on-blur" | "keep-alive-while-open";
export type TabWorkspaceSwitchPolicy = "close" | "reset" | "keep";

export type TabEntrySurface =
  | "tab-add"
  | "empty-view"
  | "left-sidebar"
  | "builtin-menu"
  | "command-palette";

export type TabPageIconName =
  | "workflow"
  | "git-branch"
  | "box"
  | "layers"
  | "database"
  | "clock"
  | "code"
  | "browser"
  | "terminal"
  | "robot"
  | "monitor"
  | "settings";

export interface TabPageLabels {
  readonly zh: string;
  readonly en: string;
}

export interface WorkbenchTabRecord {
  id: string;
  kind: CanonicalWorkbenchTabKind;
  title: string;
  graphId?: string;
  dirty?: boolean;
  /** Optional non-sensitive locator params (e.g. `{ subtab: "tables" }`). */
  params?: Record<string, string>;
}

export interface WorkbenchTabCollection {
  tabs: WorkbenchTabRecord[];
  activeTabId: string | null;
  explicitEmpty?: boolean;
}

export interface WorkbenchTabPageMeta {
  readonly labelKey: string;
  readonly labels: TabPageLabels;
  readonly shortHintKey?: string;
  readonly shortHints?: TabPageLabels;
  readonly icon: TabPageIconName;
  readonly shortcut?: string;
  readonly entries: readonly TabEntrySurface[];
  readonly order: number;
  readonly featureToggleKey?: "editor" | "browser" | "terminal" | "collabTable";
}

export interface WorkbenchTabPageLayout {
  readonly viewportMode: TabViewportMode;
  readonly chrome: TabChromeMode;
  readonly allowRightDock: boolean;
}

export interface WorkbenchTabPageLifecycle {
  readonly keepAlive: TabKeepAliveMode;
  readonly checkBeforeClose?: (tabId: string) => { dirty: boolean; promptKey?: string } | null;
  readonly onWorkspaceSwitch: TabWorkspaceSwitchPolicy;
}

export interface WorkbenchTabPageRendererProps {
  tab: WorkbenchTabRecord;
  params?: Record<string, string>;
  onClose: () => void;
}

export interface WorkbenchTabPageSpec {
  readonly kind: CanonicalWorkbenchTabKind;
  readonly ownerUnit: string;
  readonly instanceMode: TabInstanceMode;
  readonly scope: TabScope;
  readonly makeTabId?: (params?: Record<string, string>) => string;
  readonly meta: WorkbenchTabPageMeta;
  readonly layout: WorkbenchTabPageLayout;
  readonly lifecycle: WorkbenchTabPageLifecycle;
}

/**
 * Authoritative specification table for all 12 canonical workbench tab kinds.
 */
export const WORKBENCH_TAB_PAGE_SPECS: readonly WorkbenchTabPageSpec[] = [
  {
    kind: "canvas",
    ownerUnit: "U04",
    instanceMode: "per-graph",
    scope: "graph",
    makeTabId: (params) => (params?.graphId ? `canvas:${params.graphId}` : "canvas"),
    meta: {
      labelKey: "tab.canvas.label",
      labels: { zh: "画布", en: "Canvas" },
      shortHintKey: "tab.canvas.hint",
      shortHints: { zh: "画布", en: "Canvas" },
      icon: "workflow",
      entries: ["left-sidebar", "command-palette"],
      order: 10,
    },
    layout: {
      viewportMode: "viewport-fill",
      chrome: "bare",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "unmount-on-blur",
      onWorkspaceSwitch: "close",
    },
  },
  {
    kind: "versions",
    ownerUnit: "U05",
    instanceMode: "per-graph",
    scope: "graph",
    makeTabId: (params) => (params?.graphId ? `versions:${params.graphId}` : "versions"),
    meta: {
      labelKey: "tab.versions.label",
      labels: { zh: "版本与分支", en: "Versions & Branches" },
      shortHintKey: "tab.versions.hint",
      shortHints: { zh: "版本", en: "Versions" },
      icon: "git-branch",
      entries: ["left-sidebar", "command-palette"],
      order: 20,
    },
    layout: {
      viewportMode: "page-scroll",
      chrome: "hub-shell",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "unmount-on-blur",
      onWorkspaceSwitch: "close",
    },
  },
  {
    kind: "factory",
    ownerUnit: "U03",
    instanceMode: "singleton",
    scope: "workspace",
    meta: {
      labelKey: "tab.factory.label",
      labels: { zh: "预制件工厂", en: "Prefab Factory" },
      shortHintKey: "tab.factory.hint",
      shortHints: { zh: "工厂", en: "Factory" },
      icon: "box",
      entries: ["tab-add", "empty-view", "left-sidebar", "command-palette"],
      order: 30,
    },
    layout: {
      viewportMode: "viewport-fill",
      chrome: "hub-shell",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "unmount-on-blur",
      onWorkspaceSwitch: "reset",
    },
  },
  {
    kind: "missions",
    ownerUnit: "U13",
    instanceMode: "singleton",
    scope: "workspace",
    meta: {
      labelKey: "tab.missions.label",
      labels: { zh: "任务作战室", en: "Missions" },
      shortHintKey: "tab.missions.hint",
      shortHints: { zh: "作战室", en: "Missions" },
      icon: "layers",
      entries: ["tab-add", "empty-view", "left-sidebar", "command-palette"],
      order: 35,
    },
    layout: {
      viewportMode: "viewport-fill",
      chrome: "bare",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "unmount-on-blur",
      onWorkspaceSwitch: "reset",
    },
  },
  {
    kind: "data-knowledge",
    ownerUnit: "U09",
    instanceMode: "singleton",
    scope: "workspace",
    meta: {
      labelKey: "tab.dataKnowledge.label",
      labels: { zh: "数据知识库", en: "Data & Knowledge" },
      shortHintKey: "tab.dataKnowledge.hint",
      shortHints: { zh: "总览 / 图书馆 / 表格", en: "Overview / KB / Tables" },
      icon: "database",
      entries: ["tab-add", "empty-view", "left-sidebar", "builtin-menu", "command-palette"],
      order: 40,
      featureToggleKey: "collabTable",
    },
    layout: {
      viewportMode: "page-scroll",
      chrome: "hub-shell",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "unmount-on-blur",
      onWorkspaceSwitch: "reset",
    },
  },
  {
    kind: "triggers",
    ownerUnit: "U11",
    instanceMode: "singleton",
    scope: "workspace",
    meta: {
      labelKey: "tab.triggers.label",
      labels: { zh: "定时任务与触发器", en: "Schedules & Triggers" },
      shortHintKey: "tab.triggers.hint",
      shortHints: { zh: "定时 / 触发", en: "Triggers" },
      icon: "clock",
      entries: ["tab-add", "empty-view", "left-sidebar", "command-palette"],
      order: 50,
    },
    layout: {
      viewportMode: "page-scroll",
      chrome: "hub-shell",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "unmount-on-blur",
      onWorkspaceSwitch: "reset",
    },
  },
  {
    kind: "editor",
    ownerUnit: "U10",
    instanceMode: "singleton",
    scope: "workspace",
    meta: {
      labelKey: "tab.editor.label",
      labels: { zh: "编辑器", en: "Editor" },
      shortHints: { zh: "Ctrl+E", en: "Ctrl+E" },
      icon: "code",
      shortcut: "Ctrl+E",
      entries: ["tab-add", "empty-view", "left-sidebar", "builtin-menu", "command-palette"],
      order: 60,
      featureToggleKey: "editor",
    },
    layout: {
      viewportMode: "viewport-fill",
      chrome: "bare",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "keep-alive-while-open",
      onWorkspaceSwitch: "reset",
    },
  },
  {
    kind: "browser",
    ownerUnit: "U12",
    instanceMode: "singleton",
    scope: "workspace",
    meta: {
      labelKey: "tab.browser.label",
      labels: { zh: "浏览器", en: "Browser" },
      shortHints: { zh: "WebView", en: "WebView" },
      icon: "browser",
      entries: ["tab-add", "empty-view", "left-sidebar", "builtin-menu", "command-palette"],
      order: 70,
      featureToggleKey: "browser",
    },
    layout: {
      viewportMode: "viewport-fill",
      chrome: "bare",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "keep-alive-while-open",
      onWorkspaceSwitch: "keep",
    },
  },
  {
    kind: "terminal",
    ownerUnit: "U10",
    instanceMode: "singleton",
    scope: "workspace",
    meta: {
      labelKey: "tab.terminal.label",
      labels: { zh: "终端", en: "Terminal" },
      shortHints: { zh: "Ctrl+`", en: "Ctrl+`" },
      icon: "terminal",
      shortcut: "Ctrl+`",
      entries: ["tab-add", "empty-view", "left-sidebar", "builtin-menu", "command-palette"],
      order: 80,
      featureToggleKey: "terminal",
    },
    layout: {
      viewportMode: "viewport-fill",
      chrome: "bare",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "keep-alive-while-open",
      onWorkspaceSwitch: "reset",
    },
  },
  {
    kind: "app-specialists",
    ownerUnit: "U12",
    instanceMode: "singleton",
    scope: "workspace",
    meta: {
      labelKey: "tab.appSpecialists.label",
      labels: { zh: "应用专员", en: "App Specialists" },
      shortHintKey: "tab.appSpecialists.hint",
      shortHints: { zh: "专员", en: "Specialists" },
      icon: "robot",
      entries: ["tab-add", "empty-view", "left-sidebar", "builtin-menu", "command-palette"],
      order: 90,
    },
    layout: {
      viewportMode: "page-scroll",
      chrome: "hub-shell",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "unmount-on-blur",
      onWorkspaceSwitch: "reset",
    },
  },
  {
    kind: "desktop",
    ownerUnit: "U12",
    instanceMode: "singleton",
    scope: "workspace",
    meta: {
      labelKey: "tab.desktop.label",
      labels: { zh: "桌面操控", en: "Desktop Control" },
      shortHintKey: "tab.desktop.hint",
      shortHints: { zh: "桌面", en: "Desktop" },
      icon: "monitor",
      entries: ["tab-add", "empty-view", "left-sidebar", "builtin-menu", "command-palette"],
      order: 100,
    },
    layout: {
      viewportMode: "page-scroll",
      chrome: "hub-shell",
      allowRightDock: true,
    },
    lifecycle: {
      keepAlive: "unmount-on-blur",
      onWorkspaceSwitch: "keep",
    },
  },
  {
    kind: "settings",
    ownerUnit: "U02",
    instanceMode: "singleton",
    scope: "global",
    meta: {
      labelKey: "tab.settings.label",
      labels: { zh: "工作台设置", en: "Settings" },
      shortHintKey: "tab.settings.hint",
      shortHints: { zh: "设置", en: "Settings" },
      icon: "settings",
      shortcut: "Ctrl+,",
      entries: ["tab-add", "empty-view", "left-sidebar", "command-palette"],
      order: 110,
    },
    layout: {
      viewportMode: "page-scroll",
      chrome: "settings-subnav",
      allowRightDock: false,
    },
    lifecycle: {
      keepAlive: "unmount-on-blur",
      onWorkspaceSwitch: "keep",
    },
  },
];

const SPEC_BY_KIND = new Map<CanonicalWorkbenchTabKind, WorkbenchTabPageSpec>(
  WORKBENCH_TAB_PAGE_SPECS.map((spec) => [spec.kind, spec]),
);

const CANONICAL_KIND_SET = new Set<string>(WORKBENCH_TAB_PAGE_SPECS.map((s) => s.kind));

export function isCanonicalTabKind(raw: string): raw is CanonicalWorkbenchTabKind {
  return CANONICAL_KIND_SET.has(raw);
}

export function getTabPageSpec(kind: CanonicalWorkbenchTabKind): WorkbenchTabPageSpec {
  const spec = SPEC_BY_KIND.get(kind);
  if (!spec) {
    throw new Error(`Unknown canonical workbench tab kind: ${String(kind)}`);
  }
  return spec;
}

export function getTabPageSpecsByEntry(entry: TabEntrySurface): readonly WorkbenchTabPageSpec[] {
  return WORKBENCH_TAB_PAGE_SPECS
    .filter((spec) => spec.meta.entries.includes(entry))
    .sort((a, b) => a.meta.order - b.meta.order);
}

export function getAddMenuTabSpecs(): readonly WorkbenchTabPageSpec[] {
  return getTabPageSpecsByEntry("tab-add");
}

export function getEmptyQuickCardSpecs(): readonly WorkbenchTabPageSpec[] {
  return getTabPageSpecsByEntry("empty-view");
}

export function getSidebarTabSpecs(): readonly WorkbenchTabPageSpec[] {
  return getTabPageSpecsByEntry("left-sidebar");
}

export function getTabPageLabel(kind: CanonicalWorkbenchTabKind, isZh: boolean): string {
  const spec = SPEC_BY_KIND.get(kind);
  if (!spec) return kind;
  return isZh ? spec.meta.labels.zh : spec.meta.labels.en;
}

export function getTabPageHint(kind: CanonicalWorkbenchTabKind, isZh: boolean): string | null {
  const spec = SPEC_BY_KIND.get(kind);
  if (!spec) return null;
  if (spec.meta.shortHints) return isZh ? spec.meta.shortHints.zh : spec.meta.shortHints.en;
  return spec.meta.shortcut ?? null;
}

export interface NormalizedTabKindResult {
  kind: CanonicalWorkbenchTabKind;
  subtab?: DataKnowledgeSubtab;
}

/**
 * Normalize canonical or legacy persisted tab kinds.
 * - `"knowledge"` -> `{ kind: "data-knowledge", subtab: "library" }`
 * - `"collab-table"` -> `{ kind: "data-knowledge", subtab: "tables" }`
 * - Unknown kinds -> `null` (safely ignored without crashing workbench restore).
 */
export function normalizeLegacyTabKind(rawKind: string): NormalizedTabKindResult | null {
  if (rawKind === "knowledge") {
    return { kind: "data-knowledge", subtab: "library" };
  }
  if (rawKind === "collab-table") {
    return { kind: "data-knowledge", subtab: "tables" };
  }
  if (isCanonicalTabKind(rawKind)) {
    return { kind: rawKind };
  }
  return null;
}

// ── Runtime renderer registration (decouples U02 shell from U03–U13 views) ──

type TabPageRenderer = ComponentType<WorkbenchTabPageRendererProps>;

const RENDERER_MAP = new Map<CanonicalWorkbenchTabKind, TabPageRenderer>();

export function registerTabPageRenderer(kind: CanonicalWorkbenchTabKind, renderer: TabPageRenderer): void {
  RENDERER_MAP.set(kind, renderer);
}

export function getTabPageRenderer(kind: CanonicalWorkbenchTabKind): TabPageRenderer | undefined {
  return RENDERER_MAP.get(kind);
}

export function clearTabPageRenderers(): void {
  RENDERER_MAP.clear();
}

// ── Pure batch-close & keyboard-cycle reducers ───────────────────────────────

export function closeTabById<T extends { id: string }>(
  state: { tabs: T[]; activeTabId: string | null; explicitEmpty?: boolean },
  tabId: string,
): { tabs: T[]; activeTabId: string | null; explicitEmpty?: boolean } {
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return state;
  const nextTabs = state.tabs.filter((t) => t.id !== tabId);
  if (state.activeTabId !== tabId) {
    return { tabs: nextTabs, activeTabId: state.activeTabId };
  }
  const fallback = nextTabs[idx] ?? nextTabs[idx - 1] ?? null;
  return {
    tabs: nextTabs,
    activeTabId: fallback ? fallback.id : null,
    explicitEmpty: nextTabs.length === 0,
  };
}

export function closeOtherTabs<T extends { id: string }>(
  state: { tabs: T[]; activeTabId: string | null; explicitEmpty?: boolean },
  keepTabId: string,
): { tabs: T[]; activeTabId: string | null; explicitEmpty?: boolean } {
  const keep = state.tabs.find((t) => t.id === keepTabId);
  if (!keep) return state;
  return {
    tabs: [keep],
    activeTabId: keep.id,
    explicitEmpty: false,
  };
}

export function closeTabsToRight<T extends { id: string }>(
  state: { tabs: T[]; activeTabId: string | null; explicitEmpty?: boolean },
  pivotTabId: string,
): { tabs: T[]; activeTabId: string | null; explicitEmpty?: boolean } {
  const idx = state.tabs.findIndex((t) => t.id === pivotTabId);
  if (idx < 0 || idx === state.tabs.length - 1) return state;
  const nextTabs = state.tabs.slice(0, idx + 1);
  const activeStillOpen =
    state.activeTabId !== null && nextTabs.some((t) => t.id === state.activeTabId);
  return {
    tabs: nextTabs,
    activeTabId: activeStillOpen ? state.activeTabId : pivotTabId,
    explicitEmpty: false,
  };
}

export function closeAllTabs<T extends { id: string }>(): {
  tabs: T[];
  activeTabId: null;
  explicitEmpty: true;
} {
  return {
    tabs: [],
    activeTabId: null,
    explicitEmpty: true,
  };
}

export function cycleActiveTab<T extends { id: string }>(
  state: { tabs: T[]; activeTabId: string | null; explicitEmpty?: boolean },
  delta: 1 | -1,
): { tabs: T[]; activeTabId: string | null; explicitEmpty?: boolean } {
  if (state.tabs.length === 0) return state;
  if (state.tabs.length === 1) {
    const onlyId = state.tabs[0]!.id;
    return state.activeTabId === onlyId ? state : { ...state, activeTabId: onlyId };
  }
  const currentIdx = state.tabs.findIndex((t) => t.id === state.activeTabId);
  const baseIdx = currentIdx < 0 ? 0 : currentIdx;
  const nextIdx = (baseIdx + delta + state.tabs.length) % state.tabs.length;
  const nextId = state.tabs[nextIdx]!.id;
  if (nextId === state.activeTabId) return state;
  return { ...state, activeTabId: nextId };
}
