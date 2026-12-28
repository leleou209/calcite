import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ReactFlowProvider, type NodeProps } from "@xyflow/react";
import type { GridSymmetryMode, PortOverflowMode } from "../../types.ts";
import { localizeNodeClass, pickLocale } from "../../lib/i18n.ts";
import { isDarkTheme, useThemePrefs } from "../../lib/theme-prefs.ts";
import { CalciteMenu, type CalciteMenuItem } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { BackdropPatternSvg } from "../../components/canvas/CanvasBackdrop.tsx";
import { CalciteFlowNode, type CalciteFlowNodeType } from "../../components/CalciteFlowNode.tsx";
import { WiringFlowNode, type WiringFlowNodeData, type WiringFlowNodeType } from "../../components/WiringFlowNodes.tsx";
import { buildSinglePrefabPreviewNode } from "../../lib/factory-flow-bridge.ts";
import { getCleanPrefabDisplayName } from "../../lib/prefab-factory-logic.ts";
import type { StageHoveredPart } from "../canvas/model/flow-graph-types.ts";
import { blueprintToPolygon, createWeldedCartridgeBlueprint, normalizeRailConfig } from "../node/geometry/index.ts";
import { getLocalizedPrefabName } from "./factory-helpers.ts";
import { clampStageZoom } from "./MiniFlowDropCanvas.tsx";
import { ChamberStudioCanvas, PackStudioCanvas } from "./MultiAssetStudioCanvas.tsx";
import { PrefabLiveLabBar } from "./PrefabLiveLabBar.tsx";
import { FullStagePenOverlay, StageGeometryEditorOverlay } from "./StageGeometryEditorOverlay.tsx";
import type { PrefabFactoryCtx } from "./usePrefabFactoryCanvas.tsx";

interface DockPopoverState {
  readonly pass: "shaded" | "clay";
  readonly direction: "in" | "out";
  readonly tile: {
    readonly id: string;
    readonly kind: "ellipsis-top" | "ellipsis-bottom" | "category-collapsed" | "category-expanded";
    readonly portIds: string[];
    readonly portLabels: string[];
    readonly count: number;
    readonly x: number;
    readonly y: number;
    readonly size: number;
  };
}

const DOCK_POPOVER_BASE: CSSProperties = { position: "absolute", zIndex: 200 };

const CROSS_SIDE_PILL_STYLE: CSSProperties = { top: -28, left: "50%", transform: "translateX(-50%)" };

function parseStageHoveredPart(raw: string | null): StageHoveredPart {
  if (!raw) return null;
  if (raw.startsWith("port:")) {
    const [, side, ...rest] = raw.split(":");
    if ((side === "in" || side === "out") && rest.length > 0) return { kind: "port", side, portId: rest.join(":") };
  }
  if (raw.startsWith("vertex:")) {
    const idx = Number(raw.slice(7));
    if (Number.isFinite(idx)) return { kind: "vertex", vertexIndex: idx };
  }
  if (raw.startsWith("edge:")) {
    const idx = Number(raw.slice(5));
    if (Number.isFinite(idx)) return { kind: "edge", edgeIndex: idx };
  }
  if (raw === "shoulder-left") return { kind: "shoulder", side: "left" };
  if (raw === "shoulder-right") return { kind: "shoulder", side: "right" };
  if (raw === "rail:in") return { kind: "rail", direction: "in" };
  if (raw === "rail:out") return { kind: "rail", direction: "out" };
  if (raw === "body") return { kind: "body" };
  if (raw.startsWith("control:")) return { kind: "control", key: raw.slice(8) };
  return { kind: "edge", role: raw };
}

function serializeStageHoveredPart(part: StageHoveredPart): string | null {
  if (!part) return null;
  if (part.kind === "port") return `port:${part.side}:${part.portId}`;
  if (part.kind === "vertex") return `vertex:${part.vertexIndex}`;
  if (part.kind === "edge") return part.role ?? (part.edgeIndex !== undefined ? `edge:${part.edgeIndex}` : null);
  if (part.kind === "shoulder") return part.side ? `shoulder-${part.side}` : "shoulder-left";
  if (part.kind === "rail") return `rail:${part.direction}`;
  if (part.kind === "control") return `control:${part.key}`;
  if (part.kind === "body") return "body";
  return null;
}

export function usePrefabPreviewRenderers(ctx: PrefabFactoryCtx) {
  const {
    locale, server, interactionStore, setInspectorTab, draft, selectedPort, setSelectedPort,
    previewControlValues, setPreviewControlValues, stageZoom, stagePan, stageSpacePanning,
    stageDraggingPan, nodeStageRef, resetStageViewport, anchorDriftOffset, setAnchorDriftOffset,
    hoveredStagePart, setHoveredStagePart, labViewMode, setLabViewMode, labRunState, setLabRunState,
    labSelected, setLabSelected, labExecMode, setLabExecMode, labCollapsed, setLabCollapsed,
    labShowSimWires, setLabShowSimWires, labExtraInPorts, setLabExtraInPorts, labExtraOutPorts,
    setLabExtraOutPorts, labSocketizedParams, setLabSocketizedParams, labRailScroll, setLabRailScroll,
    labExpandedGroups, setLabExpandedGroups, labOverflowOverride, setLabOverflowOverride,
    stageTool, setStageTool, stageSnapStep, setStageSnapStep, ensureEditableDraft, updatePresentation,
    beginDragTx, commitDragTx, abortDragTx, isBuiltin, assetKind, nodeClass, appearanceSpec,
    nodeClassSpec, exposedControls, presentation, effectivePorts, handleAddPort,
    handleApplyLabValuesAsDefaults, animateStageTo, handleStagePointerDownCapture, handleStartResize,
    handleStartPortPerimeterDrag, handleStartRailPortDrag, wasRecentPortDrag, portSnapGuide,
    portDragBadge, railInsertIndicator, crossSideTarget, handleSingleNodeContextMenu,
  } = ctx;

  const theme = useThemePrefs();
  const cardHostRefs = useRef<{ clay: HTMLDivElement | null; shaded: HTMLDivElement | null }>({ clay: null, shaded: null });
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [dockPopover, setDockPopover] = useState<DockPopoverState | null>(null);

  useEffect(() => {
    if (assetKind !== "node") return;
    const el = nodeStageRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 40 && r.height > 40) setStageSize({ w: Math.round(r.width), h: Math.round(r.height) });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [assetKind, nodeStageRef]);

  useEffect(() => {
    if (!dockPopover) return;
    const onDown = (e: PointerEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-testid="pf-rail-dock-popover"]')) return;
      setDockPopover(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setDockPopover(null); };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [dockPopover]);

  useEffect(() => { setDockPopover(null); }, [draft.id, labViewMode]);

  const parsedStageHover = useMemo(() => parseStageHoveredPart(hoveredStagePart), [hoveredStagePart]);
  const handleCardHoverStagePart = useCallback(
    (part: StageHoveredPart) => setHoveredStagePart(serializeStageHoveredPart(part)),
    [setHoveredStagePart],
  );
  const flowRailInsertIndicator = useMemo(
    () => (railInsertIndicator ? { direction: railInsertIndicator.side, slotIndex: railInsertIndicator.index, coordPx: railInsertIndicator.y } : null),
    [railInsertIndicator],
  );

  const renderSingleNodeCanvas = () => {
    const displayLabelOverride = isBuiltin
      ? getLocalizedPrefabName(draft, locale)
      : getCleanPrefabDisplayName(draft.defaults.label || draft.name);
    const hasLabValueOverrides = Object.keys(previewControlValues).length > 0;
    const handleLabRailScroll = (direction: "in" | "out", nextOffset: number) =>
      setLabRailScroll((prev) => ({ ...prev, [direction]: nextOffset }));
    const handleLabToggleGroup = (groupKey: string) =>
      setLabExpandedGroups((prev) => {
        const next = new Set(prev);
        if (next.has(groupKey)) next.delete(groupKey);
        else next.add(groupKey);
        return next;
      });

    const isStageEditMode = stageTool !== "interact";
    const buildPreviewForPass = (pass: "shaded" | "clay") => {
      const base = buildSinglePrefabPreviewNode(draft, server.prefabs, {
        previewControlValues, selectedPort, displayLabelOverride, renderPass: pass,
        alwaysCompileGeometry: true, showGeometryCoordinates: pass === "clay",
        runStateOverride: labRunState, execModeOverride: labExecMode, collapsedOverride: labCollapsed,
        selectedOverride: labSelected, extraSimInputCount: labExtraInPorts, extraSimOutputCount: labExtraOutPorts,
        socketizedParams: labSocketizedParams, railScroll: labRailScroll, onChangeRailScroll: handleLabRailScroll,
        expandedPortGroups: labExpandedGroups, onTogglePortGroup: handleLabToggleGroup,
        overflowModeOverride: labOverflowOverride,
        onRailEmptySlotClick: isStageEditMode ? (side) => handleAddPort(side) : undefined,
        onRailDockClick: (direction, tile) => setDockPopover({ pass, direction, tile }),
        hoveredStagePart: parsedStageHover, onHoverStagePart: handleCardHoverStagePart,
        railInsertIndicator: flowRailInsertIndicator,
        onSelectPort: (side, portId) => {
          if (wasRecentPortDrag()) return;
          setSelectedPort({ side, id: portId });
          setInspectorTab("interface");
        },
        onUpdateExposedControl: (_uid, control, value) => setPreviewControlValues((prev) => ({ ...prev, [control.key]: value })),
        onToggleParamSocket: (_uid, paramKey) =>
          setLabSocketizedParams((prev) => (prev.includes(paramKey) ? prev.filter((k) => k !== paramKey) : [...prev, paramKey])),
      });
      if (base.compiledGeometry && base.flowData.geometry && stageTool === "select" && !labCollapsed) {
        const geoRef = base.compiledGeometry;
        const bpRef = base.flowData.geometry;
        base.flowData.onPortPointerDown = (side, portId, event) => {
          if (portId.startsWith("sim_")) return;
          if (geoRef.mode === "welded") handleStartRailPortDrag(side, portId, geoRef, cardHostRefs.current[pass], event);
          else handleStartPortPerimeterDrag(side, portId, geoRef, bpRef, cardHostRefs.current[pass], event);
        };
      }
      return base;
    };

    const shadedPreview = buildPreviewForPass("shaded");
    const clayPreview = labViewMode === "clay" || labViewMode === "split" ? buildPreviewForPass("clay") : null;
    const preview = labViewMode === "clay" && clayPreview ? clayPreview : shadedPreview;
    const w = preview.width;
    const h = preview.height;
    const accent = presentation.accentColor || nodeClassSpec.color;
    const isRerouteWiring = preview.wiringData?.wiring?.kind === "reroute";
    const activeBlueprint = preview.flowData.geometry;
    const isWeldedMode = activeBlueprint?.mode === "welded" || Boolean(activeBlueprint?.rail?.enabled);
    const activeSymmetry: GridSymmetryMode = activeBlueprint?.symmetry ?? "horizontal";
    const activeOverflowMode: PortOverflowMode = labOverflowOverride ?? activeBlueprint?.rail?.overflowMode ?? "elongate_then_scroll";
    const splitFitScale =
      labViewMode === "split" && stageSize.w > 0
        ? Math.max(0.46, Math.min(1, (stageSize.w - 36) / Math.max(1, w * 2 + 112), stageSize.h > 0 ? (stageSize.h - 48) / Math.max(1, h + 72) : 1))
        : 1;
    const effectiveStageZoom = stageZoom * splitFitScale;

    const handleFitStage = () => {
      if (stageSize.w <= 0 || stageSize.h <= 0) { resetStageViewport(); return; }
      const sx = (stageSize.w - 72) / Math.max(1, labViewMode === "split" ? w * 2 + 72 : w);
      const sy = (stageSize.h - 88) / Math.max(1, h + (labViewMode === "split" ? 54 : 0));
      animateStageTo(clampStageZoom(Math.round(Math.min(1.25, sx, sy) * 100) / 100), { x: 0, y: 0 });
    };

    const zoomMenuItems: CalciteMenuItem[] = [
      { key: "z-50", label: "50%", onSelect: () => animateStageTo(0.5) },
      { key: "z-75", label: "75%", onSelect: () => animateStageTo(0.75) },
      { key: "z-100", label: "100%", onSelect: () => animateStageTo(1) },
      { key: "z-150", label: "150%", onSelect: () => animateStageTo(1.5) },
      { kind: "separator", key: "z-sep" },
      { key: "z-fit", label: pickLocale(locale, "适应视口", "Fit View"), icon: <UiIcon name="maximize" size={11} />, testId: "pf-stage-zoom-fit", onSelect: handleFitStage },
      { key: "z-reset", label: pickLocale(locale, "复位居中", "Reset 100%"), icon: <UiIcon name="rotate-ccw" size={11} />, testId: "pf-stage-zoom-reset", onSelect: resetStageViewport },
    ];

    const setSymmetryMode = (nextSym: GridSymmetryMode) => {
      if (!activeBlueprint) return;
      updatePresentation({ geometry: { ...activeBlueprint, symmetry: nextSym } }, ensureEditableDraft());
    };

    const setOverflowMode = (nextMode: PortOverflowMode) => {
      setLabOverflowOverride(undefined);
      setLabRailScroll({ in: 0, out: 0 });
      setLabExpandedGroups(new Set());
      const editable = ensureEditableDraft();
      const baseGeo = isWeldedMode && activeBlueprint
        ? activeBlueprint
        : createWeldedCartridgeBlueprint({
            bodyWidth: Math.max(220, w - 68),
            bodyHeight: Math.max(168, h),
            cornerRadius: presentation.borderRadius ?? appearanceSpec.defaultBorderRadius,
          });
      updatePresentation({ geometry: { ...baseGeo, mode: "welded", rail: { ...normalizeRailConfig(baseGeo.rail), overflowMode: nextMode } } }, editable);
    };

    const handleConvertToFreeform = () => {
      if (!activeBlueprint) return;
      const poly = blueprintToPolygon(activeBlueprint, w, h, preview.compiledGeometry?.vertices);
      updatePresentation({ geometry: poly }, ensureEditableDraft());
      interactionStore.notify(pickLocale(locale, "已转为自由轮廓，可按 Ctrl+Z 撤销", "Converted to freeform outline (Ctrl+Z to undo)"), "info");
    };

    const resetCustomShape = () => {
      updatePresentation({ geometry: undefined, w: undefined, h: undefined }, ensureEditableDraft());
      setStageTool("select");
      interactionStore.notify(pickLocale(locale, "已还原为默认节点形状与端口布局", "Reset to default node shape and port layout"), "info");
    };

    const effectiveBackdrop = theme.backdrop.syncSubCanvas ? theme.backdrop : { ...theme.backdrop, pattern: "dots" as const };
    const vignetteOpacity = theme.fx.canvasVignette;

    const renderLiveCardBox = (item: typeof preview, keyTag: "shaded" | "clay", interactiveResize: boolean, showGeometryOverlay: boolean) => {
      const boxW = item.width;
      const boxH = item.height;
      const boxShape = item.shape;
      const isCurvedShape = boxShape === "circle" || boxShape === "ellipse" || boxShape === "compact" || boxShape === "diamond";
      const boxProps = {
        id: `${item.node.id}_${keyTag}`, selected: labSelected, dragging: false, draggable: false,
        selectable: false, deletable: false, isConnectable: false, zIndex: 1, positionAbsoluteX: 0, positionAbsoluteY: 0,
      };
      const showDock = dockPopover && dockPopover.pass === keyTag;
      return (
        <div
          ref={(el) => { cardHostRefs.current[keyTag] = el; }}
          className={`pf-preview-card is-live-canvas-host shape-${boxShape}${isCurvedShape ? " is-curved-shape" : ""}${isStageEditMode ? " is-stage-edit" : ""}${labRunState !== "ready" ? ` run-${labRunState}` : ""}`}
          data-testid={keyTag === "clay" && labViewMode === "split" ? "pf-preview-card-clay" : "pf-preview-card"}
          data-render-pass={keyTag}
          data-shape={boxShape}
          data-orientation={item.orientation}
          style={{
            width: boxW,
            height: isRerouteWiring || Boolean(item.flowData.geometry) || keyTag === "clay" || labCollapsed || boxShape === "circle" || boxShape === "ellipse" || boxShape === "compact" ? boxH : undefined,
            minHeight: boxH,
            "--pf-accent": accent,
          } as CSSProperties}
        >
          {labShowSimWires && !isRerouteWiring && item.compiledGeometry && (
            <svg className="pf-sim-wire-svg" viewBox={`0 0 ${boxW + 192} ${boxH + 96}`} aria-hidden="true">
              {item.compiledGeometry.sockets.map((sock, sIdx) => {
                const isIn = sock.direction === "in";
                const tx = sock.x + 96;
                const ty = sock.y + 48;
                const sx = isIn ? 8 : boxW + 184;
                const fanSpan = Math.max(boxH * 0.72, 96);
                const sameDir = item.compiledGeometry!.sockets.filter((s) => s.direction === sock.direction);
                const idxInDir = sameDir.indexOf(sock);
                const sy = sameDir.length <= 1 ? ty : 48 + (boxH - fanSpan) / 2 + (idxInDir / Math.max(1, sameDir.length - 1)) * fanSpan;
                return (
                  <path
                    key={`simwire-${sock.direction}-${sock.portId}-${sIdx}`}
                    d={`M ${sx} ${sy} C ${isIn ? sx + 44 : sx - 44} ${sy}, ${isIn ? tx - 44 : tx + 44} ${ty}, ${tx} ${ty}`}
                    className={`pf-sim-wire-path${sock.dockedTo ? " is-docked" : ""}${labRunState === "running" || (!isIn && labRunState === "complete") ? " is-flowing" : ""}`}
                  />
                );
              })}
            </svg>
          )}
          <ReactFlowProvider>
            {item.wiringData ? (
              <WiringFlowNode {...(boxProps as Omit<NodeProps<WiringFlowNodeType>, "type" | "data">)} type="wiring" data={item.wiringData as WiringFlowNodeData} />
            ) : (
              <CalciteFlowNode {...(boxProps as Omit<NodeProps<CalciteFlowNodeType>, "type" | "data">)} type="calcite" data={item.flowData} />
            )}
          </ReactFlowProvider>

          {showGeometryOverlay && stageTool === "select" && !isRerouteWiring && !labCollapsed && item.compiledGeometry && item.flowData.geometry && (
            <StageGeometryEditorOverlay
              locale={locale} tool="select" geometry={item.flowData.geometry} compiledGeometry={item.compiledGeometry}
              stageZoom={effectiveStageZoom} snapStep={stageSnapStep}
              idSuffix={labViewMode === "split" && keyTag === "shaded" ? "-shaded" : ""}
              spacePanning={stageSpacePanning} cornerRadius={presentation.borderRadius ?? appearanceSpec.defaultBorderRadius}
              hoveredStagePart={hoveredStagePart} onHoverStagePart={setHoveredStagePart}
              onEnsureEditable={ensureEditableDraft}
              onCommitGeometry={(nextGeo, baseDraft) => updatePresentation({ geometry: nextGeo }, baseDraft)}
              onBeginDragTx={(label) => beginDragTx(label)}
              onUpdateDragTx={(nextGeo, baseDraft) => updatePresentation({ geometry: nextGeo }, baseDraft, { skipHistory: true })}
              onCommitDragTx={() => commitDragTx()} onAbortDragTx={() => { abortDragTx(); }}
              onAnchorDriftChange={(delta) => setAnchorDriftOffset((prev) => ({ x: prev.x + delta.x, y: prev.y + delta.y }))}
              onCommitCornerRadius={(r, baseDraft) => updatePresentation({ borderRadius: r }, baseDraft, { skipHistory: true })}
              onConvertToFreeform={handleConvertToFreeform}
              onFinishPenTool={() => setStageTool("select")} onCancelPenTool={() => setStageTool("select")}
              onNotify={(msg, tone) => interactionStore.notify(msg, tone ?? "info")}
            />
          )}

          {showGeometryOverlay && (portSnapGuide || portDragBadge) && (
            <svg className="pf-port-drag-overlay" width={boxW} height={boxH} viewBox={`0 0 ${boxW} ${boxH}`} style={{ position: "absolute", inset: 0, overflow: "visible", pointerEvents: "none", zIndex: 42 }}>
              {portSnapGuide && (portSnapGuide.axis === "y"
                ? <line x1={-14} y1={portSnapGuide.coord} x2={boxW + 14} y2={portSnapGuide.coord} stroke="var(--accent-solid)" strokeWidth={1.2} strokeDasharray="4 3" />
                : <line x1={portSnapGuide.coord} y1={-14} x2={portSnapGuide.coord} y2={boxH + 14} stroke="var(--accent-solid)" strokeWidth={1.2} strokeDasharray="4 3" />)}
              {portDragBadge && (
                <g transform={`translate(${portDragBadge.x}, ${portDragBadge.y - 18})`}>
                  <rect x={-(Math.max(54, portDragBadge.label.length * 6.5 + 12) / 2)} y={-10} width={Math.max(54, portDragBadge.label.length * 6.5 + 12)} height={19} rx={6} fill="var(--surface-1)" stroke="var(--accent-solid)" strokeWidth={1.2} />
                  <text x={0} y={3} textAnchor="middle" fill="var(--text-1)" fontSize={10} fontWeight={700} fontFamily="var(--mono, monospace)">{portDragBadge.label}</text>
                </g>
              )}
            </svg>
          )}

          {showGeometryOverlay && crossSideTarget && (
            <div className="pf-cad-pill pf-cross-side-pill" data-testid="pf-cross-side-badge" style={CROSS_SIDE_PILL_STYLE}>
              {crossSideTarget === "in" ? pickLocale(locale, "松手移至输入轨", "Release to move to Inputs") : pickLocale(locale, "松手移至输出轨", "Release to move to Outputs")}
            </div>
          )}

          {showDock && (
            <div
              className="pf-rail-dock-popover"
              data-testid="pf-rail-dock-popover"
              onPointerDown={(e) => e.stopPropagation()}
              style={{ ...DOCK_POPOVER_BASE, left: dockPopover.direction === "in" ? Math.max(-224, dockPopover.tile.x - 220) : dockPopover.tile.x + dockPopover.tile.size + 8, top: Math.max(0, dockPopover.tile.y - 8) }}
            >
              <div style={{ fontSize: 10, fontWeight: 700, color: "var(--text-3)", padding: "1px 6px 2px" }}>
                {pickLocale(locale, `隐藏端口 (${dockPopover.tile.count})`, `Hidden Ports (${dockPopover.tile.count})`)}
              </div>
              <div className="pf-rail-dock-popover-list">
                {dockPopover.tile.portIds.map((pid, idx) => (
                  <button
                    key={pid}
                    type="button"
                    className="pf-rail-dock-popover-item"
                    onClick={() => {
                      const rail = item.compiledGeometry?.rails?.find((r) => r.direction === dockPopover.direction);
                      const sameDir = item.compiledGeometry?.sockets.filter((s) => s.direction === dockPopover.direction) ?? [];
                      const portIdx = sameDir.findIndex((s) => s.portId === pid);
                      if (rail && portIdx >= 0) {
                        handleLabRailScroll(dockPopover.direction, Math.max(0, Math.min(rail.maxScroll, portIdx - Math.floor(Math.max(1, rail.visibleCapacity - 1) / 2))));
                      }
                      setSelectedPort({ side: dockPopover.direction, id: pid });
                      setInspectorTab("interface");
                      setDockPopover(null);
                    }}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{dockPopover.tile.portLabels[idx] ?? pid}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {interactiveResize && !item.compiledGeometry && stageTool === "select" && !labCollapsed && !isRerouteWiring && (
            <>
              <div className="pf-resize-handle-e" data-testid="pf-resize-handle-e" title={pickLocale(locale, "横向拖拽弹性拉伸宽度", "Drag horizontally to stretch width")} onPointerDown={(e) => handleStartResize("e", e, item.flowData.geometry, { w: boxW, h: boxH })} />
              <div className="pf-resize-handle-s" data-testid="pf-resize-handle-s" title={pickLocale(locale, "纵向拖拽弹性拉伸高度", "Drag vertically to stretch height")} onPointerDown={(e) => handleStartResize("s", e, item.flowData.geometry, { w: boxW, h: boxH })} />
              <div className="pf-resize-handle" data-testid="pf-resize-handle" title={pickLocale(locale, "拖拽右下角自由弹性拉伸宽高", "Drag corner to stretch width & height")} onPointerDown={(e) => handleStartResize("se", e, item.flowData.geometry, { w: boxW, h: boxH })} />
            </>
          )}
        </div>
      );
    };

    return (
      <div className="pf-node-canvas" data-testid="pf-node-canvas">
        {!isRerouteWiring && (
          <PrefabLiveLabBar
            locale={locale} labViewMode={labViewMode} setLabViewMode={setLabViewMode}
            labRunState={labRunState} setLabRunState={setLabRunState} labSelected={labSelected} setLabSelected={setLabSelected}
            labExecMode={labExecMode} setLabExecMode={setLabExecMode} labCollapsed={labCollapsed} setLabCollapsed={setLabCollapsed}
            labShowSimWires={labShowSimWires} setLabShowSimWires={setLabShowSimWires}
            labExtraInPorts={labExtraInPorts} setLabExtraInPorts={setLabExtraInPorts}
            labExtraOutPorts={labExtraOutPorts} setLabExtraOutPorts={setLabExtraOutPorts}
            onQuickAddPort={(side) => handleAddPort(side)} isWeldedMode={isWeldedMode}
            onConvertToFreeform={activeBlueprint ? handleConvertToFreeform : undefined}
            hasLabValueOverrides={hasLabValueOverrides} onApplyLabValuesAsDefaults={handleApplyLabValuesAsDefaults}
            stageTool={stageTool} setStageTool={setStageTool} stageSnapStep={stageSnapStep} setStageSnapStep={setStageSnapStep}
            activeSymmetry={activeSymmetry} onSetSymmetry={activeBlueprint ? setSymmetryMode : undefined}
            activeOverflowMode={activeOverflowMode} onSetOverflowMode={setOverflowMode}
            onResetCustomShape={presentation.geometry ? resetCustomShape : undefined}
          />
        )}
        <div
          ref={nodeStageRef}
          className={`pf-node-stage${stageSpacePanning ? " is-space-panning" : ""}${stageDraggingPan ? " is-panning" : ""}${isStageEditMode ? " is-edit-mode" : ""}`}
          data-stage-mode={isStageEditMode ? "edit" : "interact"}
          data-stage-zoom={stageZoom.toFixed(2)}
          style={{ background: "var(--calcite-canvas-bg)" }}
          onPointerDownCapture={handleStagePointerDownCapture}
          onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
          onAuxClick={(e) => { if (e.button === 1) e.preventDefault(); }}
          onContextMenu={handleSingleNodeContextMenu}
        >
          <div className="pf-stage-backdrop-mask" aria-hidden="true">
            <BackdropPatternSvg backdrop={effectiveBackdrop} viewport={{ x: stagePan.x + anchorDriftOffset.x, y: stagePan.y + anchorDriftOffset.y, zoom: stageZoom }} />
          </div>
          {vignetteOpacity > 0.005 && (
            <div
              className="calcite-canvas-vignette"
              aria-hidden="true"
              style={{ background: `radial-gradient(ellipse at center, transparent 54%, ${isDarkTheme(theme) ? `rgba(0, 0, 0, ${Math.min(0.6, vignetteOpacity * 1.45)})` : `rgba(15, 23, 42, ${Math.min(0.28, vignetteOpacity * 0.6)})`} 100%)` }}
            />
          )}

          {stageTool === "pen" && !isRerouteWiring && activeBlueprint && (
            <FullStagePenOverlay
              locale={locale} geometry={activeBlueprint} snapStep={stageSnapStep} stageZoom={stageZoom} stagePan={stagePan}
              originalOutlinePath={preview.compiledGeometry?.outlinePath}
              originalSize={preview.compiledGeometry ? { width: preview.compiledGeometry.width, height: preview.compiledGeometry.height } : undefined}
              ports={effectivePorts} symmetry={activeSymmetry === "horizontal" || activeSymmetry === "both"}
              onEnsureEditable={ensureEditableDraft}
              onCommitGeometry={(nextGeo, baseDraft) => updatePresentation({ geometry: nextGeo }, baseDraft)}
              onFinishPenTool={() => setStageTool("select")} onCancelPenTool={() => setStageTool("select")}
              onNotify={(msg, tone) => interactionStore.notify(msg, tone ?? "info")}
            />
          )}
          <div
            className="pf-preview-frame-wrap"
            style={{
              width: labViewMode === "split" ? "auto" : w, minHeight: h, zIndex: 2,
              transform: `translate(${stagePan.x + anchorDriftOffset.x}px, ${stagePan.y + anchorDriftOffset.y}px) scale(${effectiveStageZoom})`,
              transformOrigin: "center center",
            }}
          >
            {labViewMode === "split" && clayPreview ? (
              <div className={`pf-split-stage${stageTool === "pen" ? " is-pen-active" : ""}`} data-testid="pf-split-stage">
                <div className="pf-stage-column pf-split-col-clay">
                  <span className="pf-stage-caption">{pickLocale(locale, "白模结构 · Clay Blueprint", "Clay Blueprint")}</span>
                  {renderLiveCardBox(clayPreview, "clay", true, true)}
                </div>
                <div className="pf-stage-column pf-split-col-shaded">
                  <span className="pf-stage-caption">{pickLocale(locale, "最终渲染 · Shaded Live", "Shaded Live")}</span>
                  {renderLiveCardBox(shadedPreview, "shaded", false, false)}
                </div>
              </div>
            ) : (
              renderLiveCardBox(preview, labViewMode === "clay" ? "clay" : "shaded", true, true)
            )}
          </div>

          <div className="pf-stage-zoom-pill" data-testid="pf-stage-zoom-pill" style={{ zIndex: 40 }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.stopPropagation()}>
            <button type="button" className="pf-stage-zoom-btn" data-testid="pf-stage-zoom-out" title={pickLocale(locale, "缩小画布", "Zoom out")} aria-label={pickLocale(locale, "缩小画布", "Zoom out")} onClick={() => animateStageTo(clampStageZoom(Math.round((stageZoom - 0.15) * 100) / 100))}>
              <UiIcon name="minus" size={11} />
            </button>
            <CalciteMenu
              side="top"
              align="center"
              testId="pf-stage-zoom-menu"
              items={zoomMenuItems}
              trigger={
                <button type="button" className="pf-stage-zoom-btn pf-stage-zoom-val mono" data-testid="pf-stage-zoom-label" title={pickLocale(locale, "缩放预设与视口重置", "Zoom presets & reset")} style={{ fontVariantNumeric: "tabular-nums" }}>
                  {Math.round(stageZoom * 100)}% <UiIcon name="chevron-down" size={9} />
                </button>
              }
            />
            <button type="button" className="pf-stage-zoom-btn" data-testid="pf-stage-zoom-in" title={pickLocale(locale, "放大画布", "Zoom in")} aria-label={pickLocale(locale, "放大画布", "Zoom in")} onClick={() => animateStageTo(clampStageZoom(Math.round((stageZoom + 0.15) * 100) / 100))}>
              <UiIcon name="plus" size={11} />
            </button>
          </div>
        </div>

        <div className="pf-canvas-statusbar" data-testid="pf-node-statusbar" style={{ fontVariantNumeric: "tabular-nums" }}>
          <button
            type="button"
            className={`pf-status-mode-pill${isStageEditMode ? " is-edit" : ""}`}
            data-testid="pf-status-mode-pill"
            title={pickLocale(locale, "点击切换互动预览 / 编辑塑形模式（快捷键 I / E）", "Click to toggle Interact / Edit mode (I / E)")}
            onClick={() => setStageTool(isStageEditMode ? "interact" : "select")}
          >
            <UiIcon name={isStageEditMode ? "edit" : "hand"} size={10} />
            <span>
              {stageTool === "pen"
                ? pickLocale(locale, "连线画形", "Pen Mode")
                : isStageEditMode
                  ? pickLocale(locale, "编辑模式", "Edit Mode")
                  : pickLocale(locale, "互动模式", "Interact Mode")}
            </span>
          </button>
          <span className="pf-status-sep">·</span>
          <span className="pf-status-dim mono">{Math.round(w)} × {Math.round(h)} px</span>
          {preview.compiledGeometry && (
            <>
              <span className="pf-status-sep">·</span>
              <span className="pf-status-muted mono">
                {preview.compiledGeometry.mode === "welded"
                  ? preview.compiledGeometry.weldedBody?.railStyle === "welded"
                    ? pickLocale(locale, "一体焊接轨槽", "Welded Rails")
                    : pickLocale(locale, "分体桥接轨翼", "Bridged Rails")
                  : preview.compiledGeometry.mode === "polygon"
                    ? pickLocale(locale, `${preview.compiledGeometry.vertices.length} 顶点`, `${preview.compiledGeometry.vertices.length} vertices`)
                    : `${preview.compiledGeometry.cols}×${preview.compiledGeometry.rows}`}
              </span>
            </>
          )}
          <span className="pf-status-sep">·</span>
          <span className="pf-status-badge" style={{ "--pf-accent": accent } as CSSProperties}>
            {locale === "en-US" ? localizeNodeClass(nodeClass, locale) : nodeClassSpec.label}
          </span>
          {exposedControls.length > 0 && (
            <>
              <span className="pf-status-sep">·</span>
              <span className="pf-status-controls-pill">
                <UiIcon name="sliders" size={10} /> {pickLocale(locale, `${exposedControls.length} 项调值`, `${exposedControls.length} control(s)`)}
              </span>
            </>
          )}
        </div>
      </div>
    );
  };

  const renderChamberCanvas = () => <ChamberStudioCanvas ctx={ctx} />;
  const renderPackCanvas = () => <PackStudioCanvas ctx={ctx} />;

  return { renderSingleNodeCanvas, renderChamberCanvas, renderPackCanvas };
}
