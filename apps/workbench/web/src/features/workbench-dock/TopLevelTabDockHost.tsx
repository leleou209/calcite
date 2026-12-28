/**
 * Top-Level Workbench Tab Free-Docking Host (`TopLevelTabDockHost`).
 *
 * Mounted ONLY when 2+ top-level workbench tabs are split (`dockState.active === true`),
 * providing full Dockview drag/rearrange/split/resize, Swap Panes, Flip H↔V,
 * per-group Maximize/Restore, Merge-to-Single, and close-to-collapse.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type DockviewTheme,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelProps,
} from "dockview-react";
import "dockview-react/dist/styles/dockview.css";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { attachDelegatedHorizontalWheel } from "../../lib/horizontal-wheel-scroll.ts";
import type { WorkbenchTab } from "../../lib/workbench-tabs.ts";
import { dispatchTopLevelDockAction } from "./dock-layout-helpers.ts";
import type { TopLevelDockPaneEntry, TopLevelDockState, TopLevelSplitDirection } from "./top-level-dock-state.ts";
import "../../styles/05-features/calcite-dockview.css";

export interface TopLevelTabDockHostProps {
  tabs: readonly WorkbenchTab[];
  dockState: TopLevelDockState;
  renderTabContent: (tab: WorkbenchTab) => ReactNode;
  onFocusPane: (tabId: string) => void;
  onRemovePane: (tabId: string) => void;
  onMergeAll?: () => void;
  onSwapPanes?: () => void;
  onFlipSplitDirection?: () => void;
}

interface TopLevelDockPanelParams {
  tabId: string;
}

interface TopLevelDockContextValue {
  tabsById: ReadonlyMap<string, WorkbenchTab>;
  renderTabContent: (tab: WorkbenchTab) => ReactNode;
  paneCount: number;
  isVerticalSplit: boolean;
  onMergeAll?: () => void;
  onSwapPanes: () => void;
  onFlipSplitDirection: () => void;
}

const TopLevelDockContext = createContext<TopLevelDockContextValue | null>(null);

const CALCITE_TOP_DOCK_THEME_DARK: DockviewTheme = {
  name: "calcite-top-dark",
  className: "dockview-theme-calcite-dark",
  colorScheme: "dark",
  gap: 1,
  dndTabIndicator: "line",
  tabAnimation: "smooth",
};

const CALCITE_TOP_DOCK_THEME_LIGHT: DockviewTheme = {
  name: "calcite-top-light",
  className: "dockview-theme-calcite-light",
  colorScheme: "light",
  gap: 1,
  dndTabIndicator: "line",
  tabAnimation: "smooth",
};

const readDomDarkMode = (): boolean =>
  typeof document !== "undefined" && document.documentElement.dataset.colorScheme === "dark";

function paneGeometrySignature(panes: readonly TopLevelDockPaneEntry[]): string {
  return panes.map((p) => `${p.tabId}:${p.direction ?? ""}:${p.anchorTabId ?? ""}`).join("|");
}

function TopLevelDockGroupActions(props: IDockviewHeaderActionsProps) {
  const ctx = useContext(TopLevelDockContext);
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [maximized, setMaximized] = useState(() => props.group.api.isMaximized());

  useEffect(() => {
    const sub = props.group.api.onDidActiveChange(() => setMaximized(props.group.api.isMaximized()));
    return () => sub.dispose();
  }, [props.group.api]);

  const toggleMaximize = () => {
    if (props.group.api.isMaximized()) {
      props.group.api.exitMaximized();
      setMaximized(false);
    } else {
      props.group.api.maximize();
      setMaximized(true);
    }
  };

  return (
    <div className="calcite-dock-group-actions">
      {ctx && ctx.paneCount >= 2 && (
        <>
          <button
            type="button"
            className="ide-icon-btn"
            data-testid="dock-split-swap-btn"
            title={L("交换分屏窗格位置", "Swap Split Panes")}
            aria-label={L("交换分屏窗格位置", "Swap Split Panes")}
            onClick={ctx.onSwapPanes}
          >
            <UiIcon name="repeat" size={12} />
          </button>
          <button
            type="button"
            className="ide-icon-btn"
            data-testid="dock-split-flip-btn"
            title={ctx.isVerticalSplit ? L("切换为左右分屏 (H↔V)", "Switch to Horizontal Split (H↔V)") : L("切换为上下分屏 (H↔V)", "Switch to Vertical Split (H↔V)")}
            aria-label={L("切换左右/上下分屏", "Flip Split Direction")}
            onClick={ctx.onFlipSplitDirection}
          >
            <UiIcon name={ctx.isVerticalSplit ? "panel-right" : "panel-bottom"} size={12} />
          </button>
        </>
      )}
      {ctx?.onMergeAll && (
        <button
          type="button"
          className="ide-icon-btn"
          data-testid="dock-group-unsplit-btn"
          title={L("退出分屏，恢复单页签", "Merge to Single Pane")}
          onClick={ctx.onMergeAll}
        >
          <UiIcon name="merge" size={12} />
        </button>
      )}
      <button
        type="button"
        className="ide-icon-btn"
        data-testid="dock-group-maximize-btn"
        title={maximized ? L("还原窗格", "Restore Group") : L("最大化窗格", "Maximize Group")}
        onClick={toggleMaximize}
      >
        <UiIcon name={maximized ? "minimize" : "maximize"} size={12} />
      </button>
    </div>
  );
}

function TopLevelTabPanelRenderer(panelProps: IDockviewPanelProps<TopLevelDockPanelParams>) {
  const ctx = useContext(TopLevelDockContext);
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const tabId = panelProps.params?.tabId ?? panelProps.api.id;
  const tab = ctx?.tabsById.get(tabId);

  if (!ctx || !tab) {
    return (
      <div className="ide-empty-state" data-testid="top-level-dock-missing-tab">
        <p className="ide-empty-desc">{L("该页签已关闭", "Tab is no longer open")}</p>
      </div>
    );
  }

  return (
    <div
      className="top-level-dock-pane-shell"
      data-testid={`top-level-dock-pane-${tab.id}`}
      data-tab-kind={tab.kind}
    >
      {ctx.renderTabContent(tab)}
    </div>
  );
}

const TOP_LEVEL_DOCK_COMPONENTS: Record<string, React.FunctionComponent<IDockviewPanelProps>> = {
  "top-level-tab": TopLevelTabPanelRenderer as React.FunctionComponent<IDockviewPanelProps>,
};

function syncDockviewPanels(
  api: DockviewApi,
  dockState: TopLevelDockState,
  tabsById: ReadonlyMap<string, WorkbenchTab>,
  suppressRemoveRef: { current: boolean },
  suppressFocusRef: { current: boolean },
  lastSigRef: { current: string },
): void {
  const desiredIds = new Set(dockState.panes.map((p) => p.tabId));
  const nextSig = paneGeometrySignature(dockState.panes);
  const prevSig = lastSigRef.current;
  const existingIds = new Set(api.panels.map((p) => p.id));
  const needsGeometryRebuild =
    Boolean(prevSig) &&
    prevSig !== nextSig &&
    dockState.panes.length === api.panels.length &&
    dockState.panes.every((p) => existingIds.has(p.tabId));

  // 1. Remove stale panels (or all panels when swap/flip changed pane geometry).
  suppressRemoveRef.current = true;
  suppressFocusRef.current = true;
  try {
    for (const panel of [...api.panels]) {
      if (needsGeometryRebuild || !desiredIds.has(panel.id) || !tabsById.has(panel.id)) {
        api.removePanel(panel);
      }
    }
  } finally {
    suppressRemoveRef.current = false;
    suppressFocusRef.current = false;
  }

  // 2. Add missing panes cleanly in their requested split direction, or sync titles.
  suppressFocusRef.current = true;
  try {
    for (const entry of dockState.panes) {
      const tab = tabsById.get(entry.tabId);
      if (!tab) continue;
      const existing = api.getPanel(tab.id);
      if (existing) {
        if (existing.title !== tab.title) existing.api.setTitle(tab.title);
        continue;
      }
      const anchorPanel =
        (entry.anchorTabId ? api.getPanel(entry.anchorTabId) : undefined) ??
        api.activePanel ??
        api.panels[0];
      const dir: TopLevelSplitDirection = entry.direction ?? "right";
      api.addPanel<TopLevelDockPanelParams>({
        id: tab.id,
        component: "top-level-tab",
        title: tab.title,
        params: { tabId: tab.id },
        ...(anchorPanel ? { position: { referencePanel: anchorPanel.id, direction: dir } } : {}),
      });
    }
  } finally {
    suppressFocusRef.current = false;
  }

  lastSigRef.current = nextSig;

  // 3. Synchronize focused pane if changed externally.
  if (dockState.focusedTabId) {
    const target = api.getPanel(dockState.focusedTabId);
    if (target && api.activePanel?.id !== target.id) {
      suppressFocusRef.current = true;
      try {
        target.api.setActive();
      } finally {
        suppressFocusRef.current = false;
      }
    }
  }
}

export function TopLevelTabDockHost(props: TopLevelTabDockHostProps) {
  const { tabs, dockState, renderTabContent, onFocusPane, onRemovePane, onMergeAll, onSwapPanes, onFlipSplitDirection } = props;
  const [isDark, setIsDark] = useState<boolean>(readDomDarkMode);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const apiRef = useRef<DockviewApi | null>(null);
  const suppressRemoveRef = useRef(false);
  const suppressFocusRef = useRef(false);
  const lastSigRef = useRef("");

  const onFocusRef = useRef(onFocusPane);
  onFocusRef.current = onFocusPane;
  const onRemoveRef = useRef(onRemovePane);
  onRemoveRef.current = onRemovePane;

  const tabsById = useMemo(() => {
    const map = new Map<string, WorkbenchTab>();
    for (const tab of tabs) map.set(tab.id, tab);
    return map;
  }, [tabs]);

  const dockStateRef = useRef(dockState);
  dockStateRef.current = dockState;
  const tabsByIdRef = useRef(tabsById);
  tabsByIdRef.current = tabsById;

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    setIsDark(readDomDarkMode());
    const obs = new MutationObserver(() => setIsDark(readDomDarkMode()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme"] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    return attachDelegatedHorizontalWheel(el, ".dv-tabs-container");
  }, []);

  useEffect(() => {
    if (!apiRef.current) return;
    syncDockviewPanels(apiRef.current, dockState, tabsById, suppressRemoveRef, suppressFocusRef, lastSigRef);
  }, [dockState, tabsById]);

  const handleReady = (event: DockviewReadyEvent) => {
    const api = event.api;
    apiRef.current = api;
    lastSigRef.current = "";

    syncDockviewPanels(api, dockStateRef.current, tabsByIdRef.current, suppressRemoveRef, suppressFocusRef, lastSigRef);

    api.onDidActivePanelChange((ev) => {
      if (suppressFocusRef.current) return;
      const activeId = ev.panel?.id;
      if (activeId) onFocusRef.current(activeId);
    });

    api.onDidRemovePanel((panel) => {
      if (suppressRemoveRef.current) return;
      onRemoveRef.current(panel.id);
    });
  };

  const isVerticalSplit = dockState.panes[1]?.direction === "below" || dockState.panes[1]?.direction === "above";

  const ctxValue = useMemo<TopLevelDockContextValue>(
    () => ({
      tabsById,
      renderTabContent,
      paneCount: dockState.panes.length,
      isVerticalSplit,
      onMergeAll,
      onSwapPanes: onSwapPanes ?? (() => dispatchTopLevelDockAction({ action: "swap" })),
      onFlipSplitDirection: onFlipSplitDirection ?? (() => dispatchTopLevelDockAction({ action: "flip" })),
    }),
    [tabsById, renderTabContent, dockState.panes.length, isVerticalSplit, onMergeAll, onSwapPanes, onFlipSplitDirection],
  );

  return (
    <TopLevelDockContext.Provider value={ctxValue}>
      <div
        ref={hostRef}
        className="calcite-dock-host top-level-dock-host"
        data-testid="top-level-dock-host"
        data-dock-theme={isDark ? "dark" : "light"}
        data-pane-count={dockState.panes.length}
        data-split-orientation={isVerticalSplit ? "vertical" : "horizontal"}
      >
        <DockviewReact
          theme={isDark ? CALCITE_TOP_DOCK_THEME_DARK : CALCITE_TOP_DOCK_THEME_LIGHT}
          components={TOP_LEVEL_DOCK_COMPONENTS}
          rightHeaderActionsComponent={TopLevelDockGroupActions}
          onReady={handleReady}
        />
      </div>
    </TopLevelDockContext.Provider>
  );
}
