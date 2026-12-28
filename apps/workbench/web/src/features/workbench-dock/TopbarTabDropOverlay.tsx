/**
 * Drag-from-Topbar Directional Split Drop Overlay (`TopbarTabDropOverlay`).
 *
 * Mounted ONLY while a top-level workbench tab is being dragged (`draggingTabId !== null`),
 * providing 4 crisp Calcite directional drop zones (`left` | `right` | `above` | `below`)
 * to enter or expand top-level Dockview split panes with zero double tab bars.
 */
import { useEffect, useState, type DragEvent } from "react";
import { UiIcon, type UiIconName } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { CALCITE_TAB_DRAG_MIME, type TopLevelSplitDirection } from "./top-level-dock-state.ts";
import "../../styles/05-features/calcite-dockview.css";

export interface TopbarTabDropOverlayProps {
  draggingTabId: string | null;
  draggingTabTitle?: string;
  onDropTab: (tabId: string, direction: TopLevelSplitDirection) => void;
  onCancel?: () => void;
}

interface DropZoneSpec {
  readonly direction: TopLevelSplitDirection;
  readonly icon: UiIconName;
  readonly zh: string;
  readonly en: string;
}

const DROP_ZONES: readonly DropZoneSpec[] = [
  { direction: "left", icon: "panel-left", zh: "左侧分屏", en: "Split Left" },
  { direction: "right", icon: "panel-right", zh: "右侧分屏", en: "Split Right" },
  { direction: "above", icon: "chevron-up", zh: "上方分屏", en: "Split Above" },
  { direction: "below", icon: "panel-bottom", zh: "下方分屏", en: "Split Below" },
];

export function TopbarTabDropOverlay(props: TopbarTabDropOverlayProps) {
  const { draggingTabId, draggingTabTitle, onDropTab, onCancel } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [hovered, setHovered] = useState<TopLevelSplitDirection | null>(null);

  useEffect(() => {
    if (!draggingTabId) setHovered(null);
  }, [draggingTabId]);

  if (!draggingTabId) return null;

  const handleDragOver = (ev: DragEvent<HTMLDivElement>, direction: TopLevelSplitDirection) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
    if (hovered !== direction) setHovered(direction);
  };

  const handleDrop = (ev: DragEvent<HTMLDivElement>, direction: TopLevelSplitDirection) => {
    ev.preventDefault();
    ev.stopPropagation();
    const transferred = ev.dataTransfer?.getData(CALCITE_TAB_DRAG_MIME)?.trim();
    const resolvedTabId = transferred || draggingTabId;
    setHovered(null);
    if (resolvedTabId) {
      onDropTab(resolvedTabId, direction);
    }
  };

  return (
    <div
      className="topbar-tab-drop-overlay"
      data-testid="topbar-tab-drop-overlay"
      role="region"
      aria-label={L("拖拽标签页到边缘区域进行分屏", "Drop tab onto an edge zone to split")}
      onDragOver={(ev) => {
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
      }}
      onDrop={(ev) => {
        ev.preventDefault();
        setHovered(null);
        onCancel?.();
      }}
    >
      {DROP_ZONES.map((zone) => {
        const isActive = hovered === zone.direction;
        return (
          <div
            key={zone.direction}
            className={`topbar-drop-zone is-${zone.direction}${isActive ? " is-active" : ""}`}
            data-testid={`topbar-drop-zone-${zone.direction}`}
            data-active={isActive ? "true" : "false"}
            onDragEnter={(ev) => handleDragOver(ev, zone.direction)}
            onDragOver={(ev) => handleDragOver(ev, zone.direction)}
            onDragLeave={() => setHovered((cur) => (cur === zone.direction ? null : cur))}
            onDrop={(ev) => handleDrop(ev, zone.direction)}
          >
            <div className="topbar-drop-zone-pill">
              <UiIcon name={zone.icon} size={15} />
              <span>{L(zone.zh, zone.en)}</span>
            </div>
          </div>
        );
      })}

      <div className="topbar-drop-center-hint" aria-hidden="true">
        <UiIcon name="split" size={14} />
        <span>
          {draggingTabTitle
            ? L(`松手分屏：${draggingTabTitle}`, `Drop to split: ${draggingTabTitle}`)
            : L("拖放到四边任意区域进行分屏", "Drop on any edge zone to split")}
        </span>
      </div>
    </div>
  );
}
