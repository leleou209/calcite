import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { ReactFlow, SelectionMode, useReactFlow, useViewport, type Connection, type Edge as XYEdge, type Node as XYNode, type NodeTypes } from "@xyflow/react";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { isDarkTheme, useThemePrefs } from "../../lib/theme-prefs.ts";
import { CalciteMenu, type CalciteMenuItem } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { CanvasBackdrop } from "../../components/canvas/CanvasBackdrop.tsx";
import { calciteNodeTypes } from "../../components/CalciteFlowNode.tsx";
import { WiringFlowNode } from "../../components/WiringFlowNodes.tsx";
import { CALCITE_PREFS_CHANGED_EVENT, CANVAS_ZOOM_BOUNDS, readCanvasWheelMode, type CanvasWheelMode } from "../../lib/canvas-prefs.ts";
import { FACTORY_DND_MIME } from "./factory-helpers.ts";

export const FACTORY_FLOW_NODE_TYPES: NodeTypes = {
  ...calciteNodeTypes,
  wiring: WiringFlowNode,
} as unknown as NodeTypes;

export interface PfContextMenuItem {
  key: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface PfContextMenuState {
  x: number;
  y: number;
  items: PfContextMenuItem[];
}

export interface MiniCanvasContextRequest {
  x: number;
  y: number;
  target: "pane" | "node" | "edge";
  targetId?: string;
  fitView: () => void;
}

export function isEditableTarget(el: EventTarget | null): boolean {
  const node = el as HTMLElement | null;
  if (!node || typeof node.closest !== "function") return false;
  const tag = node.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (node.isContentEditable) return true;
  return Boolean(node.closest("input, textarea, select, [contenteditable='true']"));
}

export function clampStageZoom(z: number): number {
  return Math.max(CANVAS_ZOOM_BOUNDS.minZoom, Math.min(CANVAS_ZOOM_BOUNDS.maxZoom, z));
}

export function useCanvasWheelMode(): CanvasWheelMode {
  const [wheelMode, setWheelMode] = useState<CanvasWheelMode>(() => readCanvasWheelMode());
  useEffect(() => {
    const sync = () => setWheelMode(readCanvasWheelMode());
    window.addEventListener(CALCITE_PREFS_CHANGED_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(CALCITE_PREFS_CHANGED_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return wheelMode;
}

/** 位于 ReactFlowProvider 内部的拖放画布壳：与主画布 100% 共享缩放区间、滚轮偏好、中键/Space 平移与右键菜单契约。 */
export function MiniFlowDropCanvas({
  nodes,
  edges,
  isBuiltin,
  fitPadding,
  fitViewNonce,
  onNodeDragStop,
  onConnect,
  onNodeClick,
  onEdgeClick,
  onPaneClick,
  onDropPrefab,
  onDeleteSelected,
  onOpenContextMenu,
}: {
  nodes: XYNode[];
  edges: XYEdge[];
  isBuiltin: boolean;
  fitPadding: number;
  fitViewNonce?: number;
  onNodeDragStop: (_event: unknown, node: XYNode) => void;
  onConnect: (conn: Connection) => void;
  onNodeClick: (id: string) => void;
  onEdgeClick: (id: string) => void;
  onPaneClick: () => void;
  onDropPrefab: (prefabId: string, flowPos: { x: number; y: number }) => void;
  onDeleteSelected: () => void;
  onOpenContextMenu: (req: MiniCanvasContextRequest) => void;
}) {
  const [locale] = useLocale();
  const theme = useThemePrefs();
  const rf = useReactFlow();
  const { zoom } = useViewport();
  const { screenToFlowPosition } = rf;
  const wheelMode = useCanvasWheelMode();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [spacePanning, setSpacePanning] = useState(false);
  const [middlePanning, setMiddlePanning] = useState(false);

  const runFitView = useCallback(() => {
    void rf.fitView({ padding: 0.24, maxZoom: 1.08, duration: 220 });
  }, [rf]);

  const zoomToLevel = useCallback(
    (next: number) => {
      void rf.zoomTo(clampStageZoom(Math.round(next * 100) / 100), { duration: 180 });
    },
    [rf],
  );

  const zoomMenuItems: CalciteMenuItem[] = useMemo(
    () => [
      { key: "z-50", label: "50%", onSelect: () => zoomToLevel(0.5) },
      { key: "z-75", label: "75%", onSelect: () => zoomToLevel(0.75) },
      { key: "z-100", label: "100%", onSelect: () => zoomToLevel(1) },
      { key: "z-150", label: "150%", onSelect: () => zoomToLevel(1.5) },
      { kind: "separator", key: "z-sep" },
      {
        key: "z-fit",
        label: pickLocale(locale, "适应视口", "Fit View"),
        icon: <UiIcon name="maximize" size={11} />,
        testId: "pf-stage-zoom-fit",
        onSelect: runFitView,
      },
    ],
    [locale, runFitView, zoomToLevel],
  );

  // 自动排列后立即自适应视口，防止底部节点被裁切
  const lastFitNonceRef = useRef(fitViewNonce ?? 0);
  useEffect(() => {
    if (fitViewNonce === undefined || fitViewNonce === lastFitNonceRef.current) return;
    lastFitNonceRef.current = fitViewNonce;
    const raf = requestAnimationFrame(() => {
      void rf.fitView({ padding: 0.24, maxZoom: 1.08, duration: 220 });
    });
    return () => cancelAnimationFrame(raf);
  }, [fitViewNonce, rf]);

  // Space 按住进入临时平移 + Delete / Backspace 删除当前选中内部节点或连线
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const targetEditable = isEditableTarget(event.target) || isEditableTarget(document.activeElement);
      if (targetEditable) return;

      if (event.code === "Space" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        setSpacePanning(true);
        return;
      }

      if (
        !isBuiltin &&
        (event.key === "Delete" || event.key === "Backspace") &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        const active = document.activeElement;
        const inCanvasOrBody =
          !active || active === document.body || Boolean(hostRef.current?.contains(active));
        if (!inCanvasOrBody) return;
        event.preventDefault();
        onDeleteSelected();
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") setSpacePanning(false);
    };
    const onWindowUp = (event: MouseEvent) => {
      if (event.button === 1) setMiddlePanning(false);
    };
    const onBlur = () => {
      setSpacePanning(false);
      setMiddlePanning(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("mouseup", onWindowUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("mouseup", onWindowUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [isBuiltin, onDeleteSelected]);

  const handleDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (isBuiltin) return;
      if (!e.dataTransfer.types.includes(FACTORY_DND_MIME)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!dragOver) setDragOver(true);
    },
    [isBuiltin, dragOver],
  );

  const handleDragLeave = useCallback((e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragOver(false);
      if (isBuiltin) return;
      const prefabId = e.dataTransfer.getData(FACTORY_DND_MIME);
      if (!prefabId) return;
      const pos = screenToFlowPosition({ x: e.clientX, y: e.clientY });
      onDropPrefab(prefabId, pos);
    },
    [isBuiltin, screenToFlowPosition, onDropPrefab],
  );

  return (
    <div
      ref={hostRef}
      tabIndex={0}
      className={`pf-reactflow-host${dragOver ? " is-drag-over" : ""}${spacePanning ? " space-panning" : ""}${middlePanning ? " middle-panning" : ""}`}
      data-panning={spacePanning || middlePanning ? "true" : undefined}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onMouseDown={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          setMiddlePanning(true);
        }
      }}
      onMouseUp={(e) => {
        if (e.button === 1) setMiddlePanning(false);
      }}
      onAuxClick={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
    >
      {dragOver && (
        <div className="pf-drop-overlay">
          {pickLocale(locale, "松开鼠标，即可放入画布当前位置", "Release mouse to drop onto canvas")}
        </div>
      )}
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={FACTORY_FLOW_NODE_TYPES}
        fitView
        fitViewOptions={{ padding: fitPadding, maxZoom: 1.08 }}
        minZoom={CANVAS_ZOOM_BOUNDS.minZoom}
        maxZoom={CANVAS_ZOOM_BOUNDS.maxZoom}
        zoomOnScroll={wheelMode === "zoom"}
        panOnScroll={wheelMode === "pan"}
        zoomOnDoubleClick={false}
        panOnDrag={spacePanning ? [0, 1] : [1]}
        panActivationKeyCode={null}
        selectionOnDrag={!spacePanning}
        selectionMode={SelectionMode.Partial}
        nodesDraggable={!isBuiltin}
        nodesConnectable={!isBuiltin}
        onNodeDragStop={onNodeDragStop}
        onConnect={onConnect}
        onNodeClick={(_e, node) => {
          hostRef.current?.focus({ preventScroll: true });
          onNodeClick(node.id);
        }}
        onEdgeClick={(_e, edge) => {
          hostRef.current?.focus({ preventScroll: true });
          onEdgeClick(edge.id);
        }}
        onPaneClick={() => {
          hostRef.current?.focus({ preventScroll: true });
          onPaneClick();
        }}
        onPaneContextMenu={(e) => {
          e.preventDefault();
          onOpenContextMenu({ x: e.clientX, y: e.clientY, target: "pane", fitView: runFitView });
        }}
        onNodeContextMenu={(e, node) => {
          e.preventDefault();
          onNodeClick(node.id);
          onOpenContextMenu({ x: e.clientX, y: e.clientY, target: "node", targetId: node.id, fitView: runFitView });
        }}
        onEdgeContextMenu={(e, edge) => {
          e.preventDefault();
          onEdgeClick(edge.id);
          onOpenContextMenu({ x: e.clientX, y: e.clientY, target: "edge", targetId: edge.id, fitView: runFitView });
        }}
      >
        <CanvasBackdrop
          backdrop={theme.backdrop}
          vignetteOpacity={theme.fx.canvasVignette}
          dark={isDarkTheme(theme)}
          forceNativeDots={!theme.backdrop.syncSubCanvas}
        />
      </ReactFlow>

      <div
        className="pf-stage-zoom-pill"
        data-testid="pf-stage-zoom-pill"
        style={{ zIndex: 40 }}
        onPointerDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="pf-stage-zoom-btn"
          data-testid="pf-stage-zoom-out"
          title={pickLocale(locale, "缩小画布", "Zoom out")}
          aria-label={pickLocale(locale, "缩小画布", "Zoom out")}
          onClick={() => zoomToLevel(zoom - 0.15)}
        >
          <UiIcon name="minus" size={11} />
        </button>
        <CalciteMenu
          side="top"
          align="center"
          testId="pf-stage-zoom-menu"
          items={zoomMenuItems}
          trigger={
            <button
              type="button"
              className="pf-stage-zoom-btn pf-stage-zoom-val mono"
              data-testid="pf-stage-zoom-label"
              title={pickLocale(locale, "缩放预设与适应视口", "Zoom presets & fit view")}
              style={{ fontVariantNumeric: "tabular-nums" }}
            >
              {Math.round(zoom * 100)}% <UiIcon name="chevron-down" size={9} />
            </button>
          }
        />
        <button
          type="button"
          className="pf-stage-zoom-btn"
          data-testid="pf-stage-zoom-in"
          title={pickLocale(locale, "放大画布", "Zoom in")}
          aria-label={pickLocale(locale, "放大画布", "Zoom in")}
          onClick={() => zoomToLevel(zoom + 0.15)}
        >
          <UiIcon name="plus" size={11} />
        </button>
      </div>
    </div>
  );
}
