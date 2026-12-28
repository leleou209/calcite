import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  resolveTabDisplayTitle,
  type AnyWorkbenchTabKind,
  type WorkbenchTab,
  type WorkbenchTabKind,
} from "../lib/workbench-tabs.ts";
export { resolveTabDisplayTitle };
import { CALCITE_TAB_DRAG_MIME } from "../features/workbench-dock/top-level-dock-state.ts";
import {
  TOP_LEVEL_SPLIT_PRESETS,
  dispatchTopLevelDockAction,
  isEditableEventTarget,
  type TopLevelSplitPresetId,
} from "../features/workbench-dock/dock-layout-helpers.ts";
import { useHorizontalWheelStrip } from "../lib/horizontal-wheel-scroll.ts";
import {
  getAddMenuTabSpecs,
  getTabPageHint,
  getTabPageSpec,
  normalizeLegacyTabKind,
  type TabPageIconName,
} from "../shell/tab-page-registry.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { CalciteMenu, type CalciteMenuItem } from "./CalciteUi.tsx";
import {
  IconClose,
  IconGraph,
  IconPlus,
  UiIcon,
} from "./icons.tsx";

export interface WorkbenchTabBarProps {
  tabs: WorkbenchTab[];
  activeTabId: string | null;
  projectName?: string;
  graphs: Array<{ graphId: string; name: string }>;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs?: (keepTabId: string) => void;
  onCloseTabsToRight?: (pivotTabId: string) => void;
  onCloseAllTabs?: () => void;
  onOpenGraphTab: (graphId: string) => void;
  onNewGraph: () => void;
  onOpenKindTab: (kind: Exclude<WorkbenchTabKind, "canvas" | "versions">) => void;
  /** Top-level tab free-docking integration (Track T2). */
  dockedTabIds?: readonly string[];
  splitActive?: boolean;
  onTabDragChange?: (tabId: string | null, title?: string) => void;
  onSplitTab?: (tabId: string, direction: "right" | "below") => void;
  onMergeSplit?: () => void;
  onApplySplitPreset?: (presetId: TopLevelSplitPresetId) => void;
}

export function hintForTabKind(kind: AnyWorkbenchTabKind, isZh: boolean): string | null {
  const normalized = normalizeLegacyTabKind(kind);
  if (!normalized) return null;
  return getTabPageHint(normalized.kind, isZh);
}

export function iconForTabName(name: TabPageIconName): ReactNode {
  return <UiIcon name={name} size={13} />;
}

export function iconForTabKind(kind: AnyWorkbenchTabKind): ReactNode {
  const normalized = normalizeLegacyTabKind(kind);
  if (!normalized) return <UiIcon name="layers" size={13} />;
  return iconForTabName(getTabPageSpec(normalized.kind).meta.icon);
}

interface ContextMenuState {
  tabId: string;
  x: number;
  y: number;
}

/**
 * 浏览器 / VS Code 风格顶栏多标签页栏（由 `shell/tab-page-registry.ts` 单一真相驱动）：
 * - 图标固定不收缩 + 文字随数量增加自动挤压截断（`text-overflow: ellipsis`）；
 * - 支持多画布共存、中键关闭、关闭按钮 `×`、右键批量关闭菜单（关闭 / 关闭其他 / 关闭右侧 / 关闭全部）；
 * - 支持标准键盘导航（`ArrowLeft` / `ArrowRight`、`Ctrl+W`、`Ctrl+Tab` / `Ctrl+Shift+Tab`），
 *   避开可编辑输入区与中文 IME 组词；
 * - 末尾 `+` 菜单由 `getAddMenuTabSpecs()` 自动生成。
 */
export function WorkbenchTabBar(props: WorkbenchTabBarProps) {
  const [locale] = useLocale();
  const isZh = locale !== "en-US";
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const {
    ref: stripRef,
    canScrollLeft,
    canScrollRight,
    overflowing,
    scrollByStep,
  } = useHorizontalWheelStrip<HTMLDivElement>(props.activeTabId, props.tabs.length);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const closeOther = useCallback((keepTabId: string): void => {
    if (props.onCloseOtherTabs) {
      props.onCloseOtherTabs(keepTabId);
      return;
    }
    for (const tab of props.tabs) {
      if (tab.id !== keepTabId) props.onCloseTab(tab.id);
    }
  }, [props]);

  const closeRight = useCallback((pivotTabId: string): void => {
    if (props.onCloseTabsToRight) {
      props.onCloseTabsToRight(pivotTabId);
      return;
    }
    const idx = props.tabs.findIndex((t) => t.id === pivotTabId);
    if (idx < 0) return;
    for (const tab of props.tabs.slice(idx + 1)) {
      props.onCloseTab(tab.id);
    }
  }, [props]);

  const closeAll = useCallback((): void => {
    if (props.onCloseAllTabs) {
      props.onCloseAllTabs();
      return;
    }
    for (const tab of props.tabs) {
      props.onCloseTab(tab.id);
    }
  }, [props]);

  // Global keyboard navigation: Ctrl+W (close active) & Ctrl+Tab / Ctrl+Shift+Tab (cycle).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      if (isEditableEventTarget(event.target)) return;

      const key = event.key.toLowerCase();
      if (key === "w" && props.activeTabId) {
        event.preventDefault();
        props.onCloseTab(props.activeTabId);
      } else if (key === "tab" && props.tabs.length > 1) {
        event.preventDefault();
        const delta = event.shiftKey ? -1 : 1;
        const curIdx = props.tabs.findIndex((t) => t.id === props.activeTabId);
        const base = curIdx < 0 ? 0 : curIdx;
        const nextIdx = (base + delta + props.tabs.length) % props.tabs.length;
        const next = props.tabs[nextIdx];
        if (next) props.onSelectTab(next.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [props.activeTabId, props.tabs, props.onCloseTab, props.onSelectTab]);

  // Close right-click context menu on outside pointer or Escape.
  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (menuRef.current && menuRef.current.contains(event.target as Node)) return;
      setContextMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [contextMenu]);

  const addMenuToolSpecs = getAddMenuTabSpecs();

  const addMenuItems: CalciteMenuItem[] = [
    { kind: "label", key: "lbl-graphs", label: L("打开或新建产线画布", "Open or Create Pipeline Canvas") },
    {
      key: "new-graph",
      testId: "wb-tab-add-new-graph",
      label: L("+ 新建产线…", "+ New Pipeline…"),
      icon: <IconPlus size={13} />,
      onSelect: props.onNewGraph,
    },
    ...props.graphs.slice(0, 12).map((g) => ({
      key: `open-graph-${g.graphId}`,
      label: g.name,
      icon: <IconGraph size={13} />,
      onSelect: () => props.onOpenGraphTab(g.graphId),
    } satisfies CalciteMenuItem)),
    { kind: "separator", key: "sep-tools" },
    { kind: "label", key: "lbl-tools", label: L("打开工作台工具页签", "Open Tool Tab") },
    ...addMenuToolSpecs.map((spec) => ({
      key: `open-${spec.kind}`,
      testId: `wb-tab-add-${spec.kind}`,
      label: isZh ? spec.meta.labels.zh : spec.meta.labels.en,
      hint: spec.meta.shortcut,
      icon: iconForTabName(spec.meta.icon),
      onSelect: () => {
        if (spec.kind !== "canvas" && spec.kind !== "versions") {
          props.onOpenKindTab(spec.kind);
        }
      },
    } satisfies CalciteMenuItem)),
    { kind: "separator", key: "sep-split-presets" },
    { kind: "label", key: "lbl-split-presets", label: L("一键分屏布局", "Split Layout Presets") },
    ...TOP_LEVEL_SPLIT_PRESETS.map((preset) => ({
      key: `preset-${preset.id}`,
      testId: preset.testId,
      label: isZh ? preset.labelZh : preset.labelEn,
      icon: <UiIcon name="split" size={13} />,
      onSelect: () => {
        if (props.onApplySplitPreset) props.onApplySplitPreset(preset.id);
        else dispatchTopLevelDockAction({ action: "preset", presetId: preset.id });
      },
    } satisfies CalciteMenuItem)),
  ];

  const focusTabByIndex = (idx: number): void => {
    const target = props.tabs[idx];
    if (!target) return;
    props.onSelectTab(target.id);
    const el = stripRef.current?.querySelector<HTMLElement>(`[data-testid="wb-tab-${CSS.escape(target.id)}"]`);
    el?.focus();
  };

  const contextTabIdx = contextMenu ? props.tabs.findIndex((t) => t.id === contextMenu.tabId) : -1;
  const hasOtherTabs = props.tabs.length > 1;
  const hasRightTabs = contextTabIdx >= 0 && contextTabIdx < props.tabs.length - 1;
  const dockedSet = useMemo(() => new Set(props.dockedTabIds ?? []), [props.dockedTabIds]);

  return (
    <div
      className="wb-tabbar"
      role="tablist"
      aria-label={L("工作台标签页", "Workbench Tabs")}
      data-testid="wb-tabbar"
      data-split-active={props.splitActive ? "true" : undefined}
    >
      <div
        className="wb-tabbar-scroll-shell"
        data-overflowing={overflowing ? "true" : undefined}
        data-overflow-left={canScrollLeft ? "true" : undefined}
        data-overflow-right={canScrollRight ? "true" : undefined}
      >
        {overflowing && (
          <button
            type="button"
            className="wb-tabbar-scroll-btn is-left"
            data-testid="wb-tabbar-scroll-left"
            disabled={!canScrollLeft}
            aria-label={L("向左滚动标签页", "Scroll tabs left")}
            title={L("向左滚动标签页（也可直接滚动鼠标滚轮）", "Scroll tabs left (or use mouse wheel)")}
            onClick={() => scrollByStep(-1)}
          >
            <UiIcon name="chevron-left" size={12} />
          </button>
        )}
        <div className="wb-tabbar-strip calcite-hstrip-scroller" ref={stripRef}>
        {props.tabs.map((tab, index) => {
          const active = tab.id === props.activeTabId;
          const docked = dockedSet.has(tab.id);
          const kindHint = hintForTabKind(tab.kind, isZh);
          const normalized = normalizeLegacyTabKind(tab.kind);
          const scope = normalized ? getTabPageSpec(normalized.kind).scope : "workspace";
          const prevTab = index > 0 ? props.tabs[index - 1] : null;
          const isDockedVersionsChild =
            tab.kind === "versions" &&
            Boolean(tab.graphId) &&
            prevTab?.kind === "canvas" &&
            prevTab.graphId === tab.graphId;
          const displayTitle = resolveTabDisplayTitle(tab, locale);
          const tabLabel = isDockedVersionsChild ? L("↳ 版本与分支", "↳ Versions") : displayTitle;
          const nativeTitle = props.projectName ? `${props.projectName} / ${displayTitle}` : displayTitle;
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              draggable
              className={`wb-tab kind-${tab.kind} ${active ? "active" : ""}${docked ? " is-docked" : ""}`}
              data-testid={`wb-tab-${tab.id}`}
              data-tab-kind={tab.kind}
              data-tab-scope={scope}
              data-docked={docked ? "true" : undefined}
              data-tab-child-docked={isDockedVersionsChild ? "true" : undefined}
              title={nativeTitle}
              onClick={() => props.onSelectTab(tab.id)}
              onDragStart={(event) => {
                event.dataTransfer.setData(CALCITE_TAB_DRAG_MIME, tab.id);
                event.dataTransfer.setData("text/plain", tab.id);
                event.dataTransfer.effectAllowed = "move";
                props.onTabDragChange?.(tab.id, displayTitle);
              }}
              onDragEnd={() => {
                props.onTabDragChange?.(null);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                setContextMenu({
                  tabId: tab.id,
                  x: Math.min(event.clientX, Math.max(8, window.innerWidth - 196)),
                  y: Math.min(event.clientY, Math.max(8, window.innerHeight - 250)),
                });
              }}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  props.onCloseTab(tab.id);
                }
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  props.onSelectTab(tab.id);
                } else if (event.key === "ArrowRight") {
                  event.preventDefault();
                  focusTabByIndex((index + 1) % props.tabs.length);
                } else if (event.key === "ArrowLeft") {
                  event.preventDefault();
                  focusTabByIndex((index - 1 + props.tabs.length) % props.tabs.length);
                } else if (event.key === "Home") {
                  event.preventDefault();
                  focusTabByIndex(0);
                } else if (event.key === "End") {
                  event.preventDefault();
                  focusTabByIndex(props.tabs.length - 1);
                }
              }}
            >
              <span className="wb-tab-icon-slot" aria-hidden="true">
                <span className="wb-tab-icon wb-tab-icon-base">{iconForTabKind(tab.kind)}</span>
                <span className="wb-tab-icon wb-tab-icon-hover">
                  {active ? <UiIcon name="check" size={12} /> : <UiIcon name="chevron-right" size={12} />}
                </span>
              </span>
              <span className="wb-tab-title">{tabLabel}</span>
              {docked && (
                <i
                  className="wb-tab-docked-dot"
                  aria-label={L("分屏中", "Split pane")}
                  title={L("正在分屏视图中", "Docked in split view")}
                />
              )}
              {tab.dirty && (
                <i
                  className="wb-tab-dirty-dot"
                  aria-label={L("有未保存改动", "Unsaved changes")}
                  title={L("有未保存改动", "Unsaved changes")}
                />
              )}
              <button
                type="button"
                className="wb-tab-close"
                data-testid={`wb-tab-close-${tab.id}`}
                aria-label={L(`关闭 ${displayTitle}`, `Close ${displayTitle}`)}
                title={L("关闭标签页", "Close tab")}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onCloseTab(tab.id);
                }}
              >
                <IconClose size={11} />
              </button>
              <span className="wb-tab-tip" role="tooltip">
                <span>{displayTitle}</span>
                {tab.dirty && <kbd className="dirty">{L("未保存", "Draft")}</kbd>}
                {kindHint && <kbd>{kindHint}</kbd>}
              </span>
            </div>
          );
        })}
        </div>
        {overflowing && (
          <button
            type="button"
            className="wb-tabbar-scroll-btn is-right"
            data-testid="wb-tabbar-scroll-right"
            disabled={!canScrollRight}
            aria-label={L("向右滚动标签页", "Scroll tabs right")}
            title={L("向右滚动标签页（也可直接滚动鼠标滚轮）", "Scroll tabs right (or use mouse wheel)")}
            onClick={() => scrollByStep(1)}
          >
            <UiIcon name="chevron-right" size={12} />
          </button>
        )}
      </div>

      <CalciteMenu
        align="start"
        testId="wb-tab-add-menu"
        items={addMenuItems}
        trigger={(
          <button
            type="button"
            className="wb-tab-add-btn"
            data-testid="wb-tab-add-btn"
            aria-label={L("新建或打开标签页", "Open or add tab")}
            title={L("新建或打开产线 / 工具标签页", "Open or add pipeline / tool tab")}
          >
            <IconPlus size={13} />
          </button>
        )}
      />

      {props.splitActive && props.onMergeSplit && (
        <button
          type="button"
          className="wb-tab-unsplit-btn"
          data-testid="tabbar-unsplit-btn"
          aria-label={L("合并为单栏视图", "Merge split panes into single view")}
          title={L("退出分屏，合并为单栏视图", "Exit split mode and merge to single pane")}
          onClick={() => props.onMergeSplit?.()}
        >
          <UiIcon name="merge" size={12} />
          <span>{L("合并单栏", "Unsplit")}</span>
        </button>
      )}

      {contextMenu && (
        <div
          ref={menuRef}
          className="calcite-menu-content wb-tab-context-menu"
          data-testid="wb-tab-context-menu"
          role="menu"
          style={{
            position: "fixed",
            left: contextMenu.x,
            top: contextMenu.y,
            zIndex: 260,
            minWidth: 168,
          }}
        >
          {props.onSplitTab && props.tabs.length >= 2 && (
            <>
              <button
                type="button"
                role="menuitem"
                className="calcite-menu-item"
                data-testid="tab-ctx-split-right"
                onClick={() => {
                  const id = contextMenu.tabId;
                  setContextMenu(null);
                  props.onSplitTab?.(id, "right");
                }}
              >
                <span>{L("向右分屏打开", "Split Right")}</span>
                <UiIcon name="panel-right" size={12} />
              </button>
              <button
                type="button"
                role="menuitem"
                className="calcite-menu-item"
                data-testid="tab-ctx-split-down"
                onClick={() => {
                  const id = contextMenu.tabId;
                  setContextMenu(null);
                  props.onSplitTab?.(id, "below");
                }}
              >
                <span>{L("向下分屏打开", "Split Down")}</span>
                <UiIcon name="panel-bottom" size={12} />
              </button>
            </>
          )}
          {props.splitActive && props.onMergeSplit && (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item"
              data-testid="tab-ctx-unsplit"
              onClick={() => {
                setContextMenu(null);
                props.onMergeSplit?.();
              }}
            >
              <span>{L("还原单栏视图", "Merge to Single Pane")}</span>
              <UiIcon name="merge" size={12} />
            </button>
          )}
          {((props.onSplitTab && props.tabs.length >= 2) || (props.splitActive && props.onMergeSplit)) && (
            <div className="calcite-menu-sep" role="separator" />
          )}
          <button
            type="button"
            role="menuitem"
            className="calcite-menu-item"
            data-testid="wb-tab-ctx-close"
            onClick={() => {
              const id = contextMenu.tabId;
              setContextMenu(null);
              props.onCloseTab(id);
            }}
          >
            <span>{L("关闭", "Close")}</span>
            <span className="calcite-menu-hint">Ctrl+W</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="calcite-menu-item"
            data-testid="wb-tab-ctx-close-others"
            disabled={!hasOtherTabs}
            onClick={() => {
              const id = contextMenu.tabId;
              setContextMenu(null);
              closeOther(id);
            }}
          >
            <span>{L("关闭其他", "Close Others")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="calcite-menu-item"
            data-testid="wb-tab-ctx-close-right"
            disabled={!hasRightTabs}
            onClick={() => {
              const id = contextMenu.tabId;
              setContextMenu(null);
              closeRight(id);
            }}
          >
            <span>{L("关闭右侧", "Close to the Right")}</span>
          </button>
          <div className="calcite-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="calcite-menu-item"
            data-testid="wb-tab-ctx-close-all"
            onClick={() => {
              setContextMenu(null);
              closeAll();
            }}
          >
            <span>{L("关闭全部", "Close All")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
