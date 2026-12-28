/**
 * Canvas-Exclusive Collapsible Node Library Drawer (`CanvasNodesDrawer`).
 *
 * Lives strictly inside FlowCanvas (keeping the global Left Sidebar clean for workspace
 * navigation: Project / Resources / Search / Git), exposing a sleek top-left pill toggle
 * (`canvas-nodes-drawer-btn`) and collapsible drawer (`canvas-nodes-drawer`) wrapping
 * `SidebarNodesTree` + the Prefab Factory CTA (`sidebar-open-factory-btn`).
 */
import { useState } from "react";
import { IconBox, UiIcon } from "../../../components/icons.tsx";
import { SidebarNodesTree } from "../../../components/SidebarNodesTree.tsx";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import type { Prefab } from "../../../types.ts";
import "../../../styles/05-features/calcite-dockview.css";

export interface CanvasNodesDrawerProps {
  prefabs: readonly Prefab[];
  onPlacePrefab: (prefabId: string) => void;
  onOpenFactoryTab: () => void;
  onOpenInFactory?: (prefabId: string) => void;
  factoryTabOpen?: boolean;
  factoryTabActive?: boolean;
  initialOpen?: boolean;
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
}

export function CanvasNodesDrawer(props: CanvasNodesDrawerProps) {
  const {
    prefabs,
    onPlacePrefab,
    onOpenFactoryTab,
    onOpenInFactory,
    factoryTabOpen = false,
    factoryTabActive = false,
    initialOpen = false,
    open: controlledOpen,
    onOpenChange,
  } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(initialOpen);

  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <>
      <button
        type="button"
        className={`canvas-nodes-drawer-trigger${isOpen ? " is-open" : ""}`}
        data-testid="canvas-nodes-drawer-btn"
        aria-expanded={isOpen}
        title={isOpen ? L("收起画布节点库", "Hide Node Library") : L("展开画布节点库", "Open Node Library")}
        onClick={() => setOpen(!isOpen)}
      >
        <IconBox size={13} />
        <span>{L("节点库", "Nodes")}</span>
        <span className="ide-count-pill">{prefabs.length}</span>
      </button>

      {isOpen && (
        <aside
          className="canvas-nodes-drawer"
          data-testid="canvas-nodes-drawer"
          aria-label={L("画布节点库", "Canvas Node Library")}
        >
          <header className="canvas-nodes-drawer-head">
            <span className="canvas-nodes-drawer-title">
              <IconBox size={13} />
              <span>{L("节点库", "Node Library")}</span>
            </span>
            <button
              type="button"
              className="ide-icon-btn"
              data-testid="canvas-nodes-drawer-close"
              aria-label={L("关闭节点库", "Close Node Library")}
              onClick={() => setOpen(false)}
            >
              <UiIcon name="close" size={12} />
            </button>
          </header>

          <div className="canvas-nodes-drawer-cta-wrap">
            <button
              type="button"
              className={`sidebar-factory-cta${factoryTabActive ? " active" : ""}${factoryTabOpen ? " is-open" : ""}`}
              data-testid="sidebar-open-factory-btn"
              data-tab-open={factoryTabOpen ? "true" : undefined}
              onClick={onOpenFactoryTab}
            >
              <IconBox size={13} />
              <span className="sidebar-list-label">{L("预制件工厂", "Prefab Factory")}</span>
              {factoryTabOpen && (
                <span className="sidebar-open-dot" aria-label={L("已打开页签", "Open in tab")} />
              )}
            </button>
          </div>

          <div className="canvas-nodes-drawer-body">
            <SidebarNodesTree
              prefabs={prefabs}
              locale={locale}
              onPlacePrefab={onPlacePrefab}
              onOpenFactoryTab={onOpenFactoryTab}
              onOpenInFactory={onOpenInFactory}
            />
          </div>
        </aside>
      )}
    </>
  );
}
