import "../styles/05-features/prefab-factory-view.css";
import "../styles/05-features/prefab-factory-studio.css";
import {
  lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type PointerEvent as ReactPointerEvent,
} from "react";
import { pickLocale } from "../lib/i18n.ts";
import { CalciteMenu, type CalciteMenuItem } from "./CalciteUi.tsx";
import { ElementIcon, UiIcon } from "./icons.tsx";
import { LiquidSegmentedControl } from "../ui-kit/motion/LiquidSegmentedControl.tsx";
import { type InspectorTabId, type PrefabFactoryProps, getLocalizedPrefabName } from "../units/prefab-factory/factory-helpers.ts";
import { isReducedMotion } from "../units/prefab-factory/ola-camera.ts";
import {
  usePrefabFactoryCore, usePrefabFactoryCanvas, usePrefabPreviewRenderers,
  renderPrefabBasicsTab, renderPrefabAppearanceTab, createPortsAndInstancesRenderers, createCatalogRenderers,
} from "../units/prefab-factory/index.ts";

export type { PrefabFactoryProps };

const QuickAuthorView = lazy(() =>
  import("../units/prefab-factory/QuickAuthorView.tsx").then((m) => ({ default: m.QuickAuthorView })),
);

const DEFAULT_LIBRARY_WIDTH = 238;
const DEFAULT_INSPECTOR_WIDTH = 294;
const clampPane = (v: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(v)));

export function PrefabFactory(props: PrefabFactoryProps) {
  const core = usePrefabFactoryCore(props);
  const canvas = usePrefabFactoryCanvas(core);
  const ctx = { ...core, ...canvas };
  const {
    locale, confirmDialog, inspectorTab, setInspectorTab, draft, dirty, saving, syncingInstances,
    canvasContextMenu, setCanvasContextMenu, isBuiltin, assetKind, nodeClass, visibleTabs,
    activeInstances, outdatedInstances, draftCategory, canUndo, canRedo, handleUndo, handleRedo,
    newMenuItems, handleCreateVariant, handleCloneStandalone, handleSavePrefab, handlePlaceOnCanvas,
    handleSyncCanvasInstances, handleArchivePrefab,
  } = ctx;

  const [authorMode, setAuthorMode] = useState<"quick" | "studio">("quick");
  const [libraryOpen, setLibraryOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [libraryWidth, setLibraryWidth] = useState(DEFAULT_LIBRARY_WIDTH);
  const [inspectorWidth, setInspectorWidth] = useState(DEFAULT_INSPECTOR_WIDTH);
  const [draggingSplitter, setDraggingSplitter] = useState<"library" | "inspector" | null>(null);

  const splitterCleanupRef = useRef<(() => void) | null>(null);
  const resetAnimRafRef = useRef<number | null>(null);
  const saveBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevSaveStateRef = useRef<{ key: string; width: number } | null>(null);

  useEffect(() => () => {
    splitterCleanupRef.current?.();
    if (resetAnimRafRef.current !== null) cancelAnimationFrame(resetAnimRafRef.current);
  }, []);

  // Save button 220ms WAAPI width morph on Saved / Save / Saving label transitions
  const saveStateKey = isBuiltin ? "builtin" : saving ? "saving" : dirty ? "dirty" : "saved";
  useLayoutEffect(() => {
    const el = saveBtnRef.current;
    if (!el || saveStateKey === "builtin") { prevSaveStateRef.current = null; return; }
    const nextWidth = el.getBoundingClientRect().width;
    const prev = prevSaveStateRef.current;
    prevSaveStateRef.current = { key: saveStateKey, width: nextWidth };
    if (
      prev && prev.key !== saveStateKey && prev.width > 0 && nextWidth > 0 &&
      Math.abs(nextWidth - prev.width) >= 1 && !isReducedMotion() && typeof el.animate === "function"
    ) {
      el.animate(
        [{ width: `${prev.width}px`, overflow: "hidden" }, { width: `${nextWidth}px`, overflow: "hidden" }],
        { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      );
    }
  }, [saveStateKey]);

  const startSplitterDrag = useCallback((side: "library" | "inspector", e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (resetAnimRafRef.current !== null) { cancelAnimationFrame(resetAnimRafRef.current); resetAnimRafRef.current = null; }
    splitterCleanupRef.current?.();

    const hostEl = e.currentTarget;
    const pointerId = e.pointerId;
    let captured = false;
    try { hostEl.setPointerCapture(pointerId); captured = true; } catch { captured = false; }

    const startX = e.clientX;
    const startW = side === "library" ? libraryWidth : inspectorWidth;
    setDraggingSplitter(side);
    if (typeof document !== "undefined") document.documentElement.dataset.pfDragCursor = "col-resize";

    const onMove = (ev: PointerEvent) => {
      if ((ev.buttons & 1) === 0) { finish(); return; }
      const dx = ev.clientX - startX;
      if (side === "library") setLibraryWidth(clampPane(startW + dx, 196, 340));
      else setInspectorWidth(clampPane(startW - dx, 260, 420));
    };

    const finish = () => {
      setDraggingSplitter(null);
      if (typeof document !== "undefined" && document.documentElement.dataset.pfDragCursor === "col-resize") {
        delete document.documentElement.dataset.pfDragCursor;
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      if (captured) {
        hostEl.removeEventListener("lostpointercapture", finish);
        try {
          if (typeof hostEl.hasPointerCapture !== "function" || hostEl.hasPointerCapture(pointerId)) {
            hostEl.releasePointerCapture(pointerId);
          }
        } catch {
          captured = false;
        }
        captured = false;
      }
      splitterCleanupRef.current = null;
    };

    splitterCleanupRef.current = finish;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
    if (captured) hostEl.addEventListener("lostpointercapture", finish);
  }, [libraryWidth, inspectorWidth]);

  const resetSplitterWidth = useCallback((side: "library" | "inspector") => {
    if (resetAnimRafRef.current !== null) { cancelAnimationFrame(resetAnimRafRef.current); resetAnimRafRef.current = null; }
    const from = side === "library" ? libraryWidth : inspectorWidth;
    const to = side === "library" ? DEFAULT_LIBRARY_WIDTH : DEFAULT_INSPECTOR_WIDTH;
    const setter = side === "library" ? setLibraryWidth : setInspectorWidth;
    if (from === to || isReducedMotion() || typeof requestAnimationFrame !== "function") { setter(to); return; }
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / 180);
      setter(Math.round(from + (to - from) * (1 - Math.pow(1 - t, 3))));
      resetAnimRafRef.current = t < 1 ? requestAnimationFrame(step) : null;
    };
    resetAnimRafRef.current = requestAnimationFrame(step);
  }, [libraryWidth, inspectorWidth]);

  const { renderSingleNodeCanvas, renderChamberCanvas, renderPackCanvas } = usePrefabPreviewRenderers(ctx);
  const renderBasicsTab = () => renderPrefabBasicsTab(ctx);
  const renderAppearanceTab = () => renderPrefabAppearanceTab(ctx);
  const { renderInterfaceTab, renderPackMembersTab } = createPortsAndInstancesRenderers(ctx);
  const { renderCategoryBadges, renderLibraryPane } = createCatalogRenderers(ctx);

  const activeTitle = isBuiltin
    ? getLocalizedPrefabName(draft, locale)
    : draft.name || pickLocale(locale, "未命名预制件", "Untitled Prefab");

  const showInstanceCapsule = (assetKind === "node" || assetKind === "chamber") && activeInstances.length > 0;
  const instanceSyncMenuItems = useMemo<CalciteMenuItem[]>(() => {
    if (!showInstanceCapsule) return [];
    const items: CalciteMenuItem[] = [{
      kind: "label",
      key: "sync-summary",
      label: outdatedInstances.length > 0
        ? pickLocale(locale, `画布引用 ${activeInstances.length} 处 · ${outdatedInstances.length} 处待同步 (v${draft.version})`, `${activeInstances.length} on canvas · ${outdatedInstances.length} outdated (v${draft.version})`)
        : pickLocale(locale, `画布引用 ${activeInstances.length} 处 · 全部已同步至 v${draft.version}`, `${activeInstances.length} on canvas · All synced to v${draft.version}`),
    }];
    if (outdatedInstances.length > 0) {
      items.push(
        {
          key: "sync-all-outdated",
          icon: <UiIcon name="refresh" size={12} />,
          label: pickLocale(locale, `一键同步全部旧实例 (${outdatedInstances.length})`, `Sync All Outdated (${outdatedInstances.length})`),
          hint: `v${draft.version}`,
          disabled: syncingInstances,
          testId: "pf-sync-all-instances-btn",
          onSelect: () => { void handleSyncCanvasInstances(); },
        },
        { kind: "separator", key: "sync-sep" },
      );
    }
    for (const inst of activeInstances) {
      const fromVer = inst.syncedPrefabVersion ?? draft.version;
      items.push({
        key: `inst-${inst.uid}`,
        icon: <UiIcon name={inst.isOutdated ? "refresh" : "check"} size={11} />,
        label: inst.label,
        hint: inst.isOutdated ? `v${fromVer} → v${draft.version}` : `v${fromVer}`,
        disabled: !inst.isOutdated || syncingInstances,
        testId: `pf-instance-sync-item-${inst.uid}`,
        onSelect: () => { if (inst.isOutdated) void handleSyncCanvasInstances([inst.uid]); },
      });
    }
    return items;
  }, [showInstanceCapsule, activeInstances, outdatedInstances.length, draft.version, syncingInstances, handleSyncCanvasInstances, locale]);

  const tabOptions = useMemo(
    () => visibleTabs.map((t) => ({ value: t.id, label: t.label, count: t.badge, testId: `pf-tab-${t.id}` })),
    [visibleTabs],
  );

  const normalizedInspectorTab: InspectorTabId =
    inspectorTab === "ports" || inspectorTab === "controls"
      ? "interface"
      : inspectorTab === "guide"
        ? "pack-members"
        : inspectorTab;

  return (
    <div className="pf-root pf-studio-shell" data-testid="prefab-factory">
      {/* Calm Studio 2.0 38px 极简工作区顶栏 */}
      <header className="pf-topbar pf-studio-topbar">
        <div className="pf-topbar-left">
          <button
            type="button"
            className={`pf-bar-btn pf-pane-toggle${libraryOpen ? " is-active" : ""}`}
            data-testid="pf-toggle-library-btn"
            aria-pressed={libraryOpen}
            onClick={() => setLibraryOpen((v) => !v)}
            title={pickLocale(locale, "展开/收起左侧预制件库", "Toggle prefab library sidebar")}
          >
            <UiIcon name="panel-left" size={13} />
            <span>{pickLocale(locale, "预制件库", "Library")}</span>
          </button>

          <span className="pf-topbar-divider" />

          <span className="pf-active-identity" title={activeTitle}>
            <span className="pf-active-icon">
              <ElementIcon icon={draft.icon} nodeClass={nodeClass} assetKind={assetKind} size={14} />
            </span>
            <strong className="pf-active-name">{activeTitle}</strong>
          </span>

          <span className="pf-topbar-cat-row" data-testid="pf-detail-category">
            {renderCategoryBadges(draftCategory, { showClass: false })}
            <span className={`pf-origin-badge${draftCategory.origin === "custom" ? " is-custom" : ""}`} data-testid="pf-origin-badge">
              {draftCategory.origin === "custom" ? pickLocale(locale, "自定义", "Custom") : pickLocale(locale, "内置", "Built-in")}
            </span>
          </span>
        </div>

        <div className="pf-topbar-actions">
          <div className="pf-mode-switch" role="tablist" aria-label={pickLocale(locale, "预制件编辑模式", "Prefab Authoring Mode")} data-testid="pf-author-mode-toggle">
            <button
              type="button"
              role="tab"
              aria-selected={authorMode === "quick"}
              className={`pf-mode-btn${authorMode === "quick" ? " is-active" : ""}`}
              data-testid="pf-mode-quick-btn"
              onClick={() => setAuthorMode("quick")}
            >
              <UiIcon name="sparkles" size={11} /> {pickLocale(locale, "快速制作", "Quick Author")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authorMode === "studio"}
              className={`pf-mode-btn${authorMode === "studio" ? " is-active" : ""}`}
              data-testid="pf-mode-studio-btn"
              onClick={() => setAuthorMode("studio")}
            >
              <UiIcon name="sliders" size={11} /> {pickLocale(locale, "几何与外观工坊", "Shape Studio")}
            </button>
          </div>
          <span className="pf-topbar-divider" />
          <button
            type="button"
            className="pf-bar-btn is-icon-only is-subtle"
            data-testid="pf-undo-btn"
            disabled={!canUndo}
            onClick={handleUndo}
            title={pickLocale(locale, "撤销 (Ctrl+Z)", "Undo (Ctrl+Z)")}
            aria-label={pickLocale(locale, "撤销 (Ctrl+Z)", "Undo (Ctrl+Z)")}
          >
            <UiIcon name="undo" size={12} />
          </button>
          <button
            type="button"
            className="pf-bar-btn is-icon-only is-subtle"
            data-testid="pf-redo-btn"
            disabled={!canRedo}
            onClick={handleRedo}
            title={pickLocale(locale, "重做 (Ctrl+Shift+Z)", "Redo (Ctrl+Shift+Z)")}
            aria-label={pickLocale(locale, "重做 (Ctrl+Shift+Z)", "Redo (Ctrl+Shift+Z)")}
          >
            <UiIcon name="redo" size={12} />
          </button>

          <CalciteMenu
            align="end"
            testId="pf-new-menu"
            items={newMenuItems}
            trigger={
              <button type="button" className="pf-bar-btn" data-testid="pf-new-menu-btn">
                <UiIcon name="plus" size={11} /> {pickLocale(locale, "新建", "New")} <UiIcon name="chevron-down" size={10} />
              </button>
            }
          />

          {showInstanceCapsule && (
            <CalciteMenu
              align="end"
              testId="pf-instance-sync-menu"
              items={instanceSyncMenuItems}
              trigger={
                <button
                  type="button"
                  className={`pf-instance-sync-btn${outdatedInstances.length > 0 ? " is-outdated" : ""}`}
                  data-testid="pf-instance-sync-btn"
                  disabled={syncingInstances}
                  title={pickLocale(
                    locale,
                    outdatedInstances.length > 0 ? `当前画布引用 ${activeInstances.length} 处，${outdatedInstances.length} 处待同步` : `当前画布引用 ${activeInstances.length} 处，均已同步`,
                    outdatedInstances.length > 0 ? `${activeInstances.length} canvas instance(s), ${outdatedInstances.length} outdated` : `${activeInstances.length} canvas instance(s), all synced`,
                  )}
                >
                  {outdatedInstances.length > 0 ? <span className="pf-instance-sync-dot" aria-hidden="true" /> : <UiIcon name="layers" size={11} />}
                  <span>
                    {outdatedInstances.length > 0
                      ? pickLocale(locale, `引用 ${activeInstances.length} · ${outdatedInstances.length} 待同步`, `${activeInstances.length} Used · ${outdatedInstances.length} outdated`)
                      : pickLocale(locale, `引用 ${activeInstances.length}`, `${activeInstances.length} Used`)}
                  </span>
                  <UiIcon name="chevron-down" size={10} />
                </button>
              }
            />
          )}

          {isBuiltin ? (
            <>
              <button type="button" className="pf-bar-btn is-accent" data-testid="pf-create-variant-btn" onClick={handleCreateVariant}>
                {pickLocale(locale, "创建自定义版", "Fork Custom")}
              </button>
              <CalciteMenu
                align="end"
                testId="pf-more-menu"
                items={[{
                  key: "clone-standalone",
                  icon: <UiIcon name="copy" size={12} />,
                  label: pickLocale(locale, "复制为独立预制件", "Duplicate as Standalone"),
                  testId: "pf-clone-standalone-btn",
                  onSelect: handleCloneStandalone,
                }]}
                trigger={
                  <button
                    type="button"
                    className="pf-bar-btn is-icon-only"
                    data-testid="pf-more-menu-btn"
                    title={pickLocale(locale, "更多操作", "More actions")}
                    aria-label={pickLocale(locale, "更多操作", "More actions")}
                  >
                    <UiIcon name="more-horizontal" size={13} />
                  </button>
                }
              />
            </>
          ) : (
            <>
              <button
                ref={saveBtnRef}
                type="button"
                className={`pf-bar-btn${dirty ? " is-accent" : ""}`}
                data-testid="pf-save-btn"
                disabled={saving}
                onClick={() => void handleSavePrefab()}
              >
                {saving
                  ? pickLocale(locale, "保存中…", "Saving…")
                  : dirty
                    ? <><UiIcon name="record" size={7} /> {pickLocale(locale, "保存", "Save")}</>
                    : pickLocale(locale, "已保存", "Saved")}
              </button>
              <CalciteMenu
                align="end"
                testId="pf-more-menu"
                items={[
                  {
                    key: "save-as-variant",
                    icon: <UiIcon name="copy" size={12} />,
                    label: pickLocale(locale, "另存为自定义副本", "Fork as Custom Copy"),
                    testId: "pf-save-as-variant-btn",
                    onSelect: handleCreateVariant,
                  },
                  { kind: "separator", key: "more-sep" },
                  {
                    key: "archive-prefab",
                    icon: <UiIcon name="trash" size={12} />,
                    label: pickLocale(locale, "删除预制件", "Delete Prefab"),
                    danger: true,
                    // CalciteMenu forwards testId to data-testid="pf-archive-btn" on the rendered menu item
                    testId: "pf-archive-btn",
                    onSelect: handleArchivePrefab,
                  },
                ]}
                trigger={
                  <button
                    type="button"
                    className="pf-bar-btn is-icon-only"
                    data-testid="pf-more-menu-btn"
                    title={pickLocale(locale, "更多操作", "More actions")}
                    aria-label={pickLocale(locale, "更多操作", "More actions")}
                  >
                    <UiIcon name="more-horizontal" size={13} />
                  </button>
                }
              />
            </>
          )}

          <button
            type="button"
            className="pf-bar-btn is-primary"
            data-testid="pf-place-on-canvas-btn"
            disabled={saving}
            onClick={() => void handlePlaceOnCanvas()}
          >
            <span>{pickLocale(locale, "放入当前画布", "Insert to Canvas")}</span>
            <UiIcon name="chevron-right" size={11} />
          </button>

          <span className="pf-topbar-divider" />

          <button
            type="button"
            className={`pf-bar-btn is-icon-only pf-pane-toggle${inspectorOpen ? " is-active" : ""}`}
            data-testid="pf-toggle-inspector-btn"
            aria-pressed={inspectorOpen}
            onClick={() => setInspectorOpen((v) => !v)}
            title={pickLocale(locale, "展开/收起右侧属性检查器", "Toggle right inspector")}
            aria-label={pickLocale(locale, "展开/收起右侧属性检查器", "Toggle right inspector")}
          >
            <UiIcon name="sliders" size={12} />
          </button>
        </div>
      </header>

      {/* 可拖拽调节宽度的三栏主体 */}
      <div
        className={`pf-body${draggingSplitter ? " is-resizing-panes" : ""}`}
        style={{ "--pf-library-w": `${libraryWidth}px`, "--pf-inspector-w": `${inspectorWidth}px` } as CSSProperties}
      >
        {libraryOpen && (
          <>
            {renderLibraryPane()}
            <div
              className={`pf-pane-splitter${draggingSplitter === "library" ? " is-dragging" : ""}`}
              role="separator"
              aria-orientation="vertical"
              aria-label={pickLocale(locale, "调整左侧预制件库宽度", "Resize library sidebar")}
              data-testid="pf-splitter-library"
              title={pickLocale(locale, "拖拽调整宽度，双击恢复默认", "Drag to resize, double-click to reset")}
              onPointerDown={(e) => startSplitterDrag("library", e)}
              onDoubleClick={() => resetSplitterWidth("library")}
            />
          </>
        )}

        {authorMode === "quick" ? (
          <main className="pf-center is-quick-author">
            <Suspense fallback={<div className="boot-screen"><span className="crystal-loader" /></div>}>
              <QuickAuthorView ctx={ctx} onSwitchToShapeStudio={() => setAuthorMode("studio")} />
            </Suspense>
          </main>
        ) : (
          <>
            <main className="pf-center">
              {assetKind === "node" && renderSingleNodeCanvas()}
              {assetKind === "chamber" && renderChamberCanvas()}
              {assetKind === "pack" && renderPackCanvas()}
            </main>

            {inspectorOpen && (
              <>
                <div
                  className={`pf-pane-splitter${draggingSplitter === "inspector" ? " is-dragging" : ""}`}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={pickLocale(locale, "调整右侧检查器宽度", "Resize inspector sidebar")}
                  data-testid="pf-splitter-inspector"
                  title={pickLocale(locale, "拖拽调整宽度，双击恢复默认", "Drag to resize, double-click to reset")}
                  onPointerDown={(e) => startSplitterDrag("inspector", e)}
                  onDoubleClick={() => resetSplitterWidth("inspector")}
                />
                <aside className="pf-inspector" data-testid="pf-inspector">
                  <div className="pf-tabs" style={{ display: "flex", alignItems: "stretch" }}>
                    <LiquidSegmentedControl
                      variant="underline"
                      kind="tabs"
                      size="sm"
                      fullWidth
                      className="pf-tabs-seg"
                      aria-label={pickLocale(locale, "预制件检查器页签", "Prefab inspector tabs")}
                      options={tabOptions}
                      value={normalizedInspectorTab}
                      onChange={(next) => setInspectorTab(next)}
                    />
                  </div>
                  <div className="pf-inspector-body">
                    {inspectorTab === "basics" && renderBasicsTab()}
                    {(inspectorTab === "interface" || inspectorTab === "controls" || inspectorTab === "ports") && renderInterfaceTab()}
                    {inspectorTab === "appearance" && renderAppearanceTab()}
                    {inspectorTab === "pack-members" && renderPackMembersTab()}
                  </div>
                </aside>
              </>
            )}
          </>
        )}
      </div>

      {canvasContextMenu && (() => {
        const menuW = 196;
        const menuH = Math.max(44, canvasContextMenu.items.length * 34 + 12);
        const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
        const vh = typeof window !== "undefined" ? window.innerHeight : 800;
        const left = Math.max(8, Math.min(canvasContextMenu.x, vw - menuW - 8));
        const top = Math.max(8, Math.min(canvasContextMenu.y, vh - menuH - 8));
        return (
          <div
            className="pf-canvas-context-menu"
            data-testid="pf-canvas-context-menu"
            role="menu"
            style={{ left, top, width: menuW }}
            onContextMenu={(e) => e.preventDefault()}
          >
            {canvasContextMenu.items.map((item) => (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                className={`pf-ctx-item${item.danger ? " is-danger" : ""}`}
                disabled={item.disabled}
                onClick={() => { setCanvasContextMenu(null); item.onSelect(); }}
              >
                {item.label}
              </button>
            ))}
          </div>
        );
      })()}

      {confirmDialog.dialog}
    </div>
  );
}
