/**
 * Prefab Factory 2.0 · 预制室（Chamber）与节点包（Node Pack）工作室双画布模块。
 * - 统一 36px 顶部下拉控制栏 + 26px 底部等宽状态条（零旧教学横幅、零按钮堆砌）；
 * - 完整可搜索分类 `+ 添加` 浮层（解除 28 项截断）；
 * - 预制室支持「内部电路 / 外层芯片 / 内外双屏」三视图与单节点 100% 对等试调。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ReactFlowProvider } from "@xyflow/react";
import type { GridSymmetryMode, PortOverflowMode, Prefab } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { isDarkTheme, useThemePrefs } from "../../lib/theme-prefs.ts";
import { CalciteMenu, CalciteSelect, type CalciteMenuItem } from "../../components/CalciteUi.tsx";
import { SearchInput } from "../../components/SearchInput.tsx";
import { ElementIcon, UiIcon } from "../../components/icons.tsx";
import { BackdropPatternSvg } from "../../components/canvas/CanvasBackdrop.tsx";
import { CalciteFlowNode } from "../../components/CalciteFlowNode.tsx";
import { buildSinglePrefabPreviewNode } from "../../lib/factory-flow-bridge.ts";
import { getNodeClassSpec, resolveNodeClass } from "../../lib/node-kind-registry.ts";
import { isChamberBusUid } from "../../lib/port-wiring.ts";
import { buildCategoryBuckets } from "../../lib/prefab-category-view.ts";
import { resolveAssetKind } from "../../lib/prefab-factory-logic.ts";
import type { StageHoveredPart } from "../canvas/model/flow-graph-types.ts";
import { blueprintToPolygon, createWeldedCartridgeBlueprint, normalizeRailConfig } from "../node/geometry/index.ts";
import { getLocalizedAssetKindMeta, getLocalizedPrefabName } from "./factory-helpers.ts";
import { MiniFlowDropCanvas } from "./MiniFlowDropCanvas.tsx";
import { PrefabLiveLabBar } from "./PrefabLiveLabBar.tsx";
import { StageGeometryEditorOverlay } from "./StageGeometryEditorOverlay.tsx";
import type { PrefabFactoryCtx } from "./usePrefabFactoryCanvas.tsx";

type ChamberViewMode = "internal" | "chip" | "split";

interface SearchAddExtraAction {
  readonly key: string;
  readonly label: string;
  readonly testId?: string;
  readonly icon: ReactNode;
  readonly onSelect: () => void;
}

const POPOVER_POS_BASE: CSSProperties = { position: "fixed", width: 280, maxHeight: 420 };

function parseStagePart(raw: string | null): StageHoveredPart {
  if (!raw) return null;
  if (raw.startsWith("port:")) {
    const [, side, ...rest] = raw.split(":");
    if ((side === "in" || side === "out") && rest.length > 0) return { kind: "port", side, portId: rest.join(":") };
  }
  if (raw === "shoulder-left") return { kind: "shoulder", side: "left" };
  if (raw === "shoulder-right") return { kind: "shoulder", side: "right" };
  if (raw === "rail:in") return { kind: "rail", direction: "in" };
  if (raw === "rail:out") return { kind: "rail", direction: "out" };
  return { kind: "edge", role: raw };
}

function serializeStagePart(part: StageHoveredPart): string | null {
  if (!part) return null;
  if (part.kind === "port") return `port:${part.side}:${part.portId}`;
  if (part.kind === "rail") return `rail:${part.direction}`;
  if (part.kind === "shoulder") return part.side ? `shoulder-${part.side}` : "shoulder-left";
  if (part.kind === "edge") return part.role ?? (part.edgeIndex !== undefined ? `edge:${part.edgeIndex}` : null);
  return null;
}

function PrefabAddSearchPopover({
  locale, prefabs, buttonLabel, buttonTestId, onPickPrefab, extraActions,
}: {
  readonly locale: LocaleId;
  readonly prefabs: readonly Prefab[];
  readonly buttonLabel: string;
  readonly buttonTestId: string;
  readonly onPickPrefab: (prefab: Prefab) => void;
  readonly extraActions?: readonly SearchAddExtraAction[];
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 16, top: 88 });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const syncPos = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
      const vh = typeof window !== "undefined" ? window.innerHeight : 800;
      setPos({ left: Math.max(8, Math.min(rect.left, vw - 320)), top: Math.max(8, Math.min(rect.bottom + 6, vh - 360)) });
    };
    syncPos();
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (triggerRef.current?.contains(t) || popoverRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", syncPos);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", syncPos);
    };
  }, [open]);

  const buckets = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? prefabs.filter((p) => {
          const locName = getLocalizedPrefabName(p, locale).toLowerCase();
          return locName.includes(q) || p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)
            || (p.description ?? "").toLowerCase().includes(q) || (p.category ?? "").toLowerCase().includes(q);
        })
      : prefabs;
    return buildCategoryBuckets(filtered, locale, { nameOf: (p) => getLocalizedPrefabName(p, locale) });
  }, [locale, prefabs, query]);

  const totalCount = useMemo(() => buckets.reduce((acc, b) => acc + b.count, 0), [buckets]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`pf-lab-btn${open ? " is-active" : ""}`}
        data-testid={buttonTestId}
        onClick={() => setOpen((v) => !v)}
      >
        <UiIcon name="plus" size={11} /> {buttonLabel} <UiIcon name="chevron-down" size={10} />
      </button>
      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={popoverRef}
          className="pf-searchable-add-popover"
          data-testid={`${buttonTestId}-popover`}
          onPointerDown={(e) => e.stopPropagation()}
          style={{ ...POPOVER_POS_BASE, left: pos.left, top: pos.top }}
        >
          <SearchInput
            autoFocus
            value={query}
            onChange={setQuery}
            placeholder={pickLocale(locale, "搜索可添加节点…", "Search prefabs to add…")}
            testId={`${buttonTestId}-search`}
          />
          {extraActions && extraActions.length > 0 && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 5, paddingBottom: 6, borderBottom: "1px solid var(--border)" }}>
              {extraActions.map((act) => (
                <button
                  key={act.key}
                  type="button"
                  className="pf-lab-btn"
                  data-testid={act.testId}
                  onClick={() => { act.onSelect(); setOpen(false); }}
                  style={{ justifyContent: "center" }}
                >
                  {act.icon} {act.label}
                </button>
              ))}
            </div>
          )}
          <div className="pf-searchable-add-list">
            {buckets.map((bucket) => (
              <div key={bucket.key} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <div className="pf-add-search-group-label" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "2px 6px", fontSize: 10.5, fontWeight: 700, color: "var(--text-3)" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <span className="pf-cat-dot" style={{ "--pf-cat-color": bucket.color } as CSSProperties} />
                    {bucket.label}
                  </span>
                  <span className="mono" style={{ fontVariantNumeric: "tabular-nums" }}>{bucket.count}</span>
                </div>
                {bucket.prefabs.map((p) => {
                  const kind = resolveAssetKind(p);
                  const cls = kind === "chamber" ? "chamber" : resolveNodeClass(p.primitive, p.defaults);
                  const hint =
                    kind === "node"
                      ? getNodeClassSpec(cls).shortTag
                      : kind === "chamber"
                        ? pickLocale(locale, "子流程", "Subflow")
                        : getLocalizedAssetKindMeta(kind, locale).shortLabel;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className="pf-searchable-add-item"
                      data-testid={`${buttonTestId}-item-${p.id}`}
                      onClick={() => { onPickPrefab(p); setOpen(false); setQuery(""); }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1 }}>
                        <ElementIcon icon={p.icon} nodeClass={cls} assetKind={kind} size={13} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {getLocalizedPrefabName(p, locale)}
                        </span>
                      </span>
                      <span style={{ fontSize: 10, color: "var(--text-3)", flex: "none" }}>{hint}</span>
                    </button>
                  );
                })}
              </div>
            ))}
            {totalCount === 0 && <div className="pf-empty-hint">{pickLocale(locale, "没有匹配的节点", "No matching prefabs")}</div>}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

/** 预制室（芯片）工作室 2.0：支持内部电路 / 外层芯片（100% 单节点对等） / 内外双屏。 */
export function ChamberStudioCanvas({ ctx }: { readonly ctx: PrefabFactoryCtx }) {
  const {
    locale, server, interactionStore, setInspectorTab, draft, selectedPort, setSelectedPort,
    selectedSubNodeId, setSelectedSubNodeId, selectedSubEdgeId, setSelectedSubEdgeId,
    previewControlValues, setPreviewControlValues, setShowChamberCardPreview, packFitViewNonce,
    labViewMode, setLabViewMode, labRunState, setLabRunState, labSelected, setLabSelected,
    labExecMode, setLabExecMode, labCollapsed, setLabCollapsed, labShowSimWires, setLabShowSimWires,
    labExtraInPorts, setLabExtraInPorts, labExtraOutPorts, setLabExtraOutPorts,
    labSocketizedParams, setLabSocketizedParams, labRailScroll, setLabRailScroll,
    labExpandedGroups, setLabExpandedGroups, labOverflowOverride, setLabOverflowOverride,
    stageTool, setStageTool, stageSnapStep, setStageSnapStep, stageSpacePanning,
    hoveredStagePart, setHoveredStagePart, ensureEditableDraft, updatePresentation,
    beginDragTx, commitDragTx, abortDragTx, isBuiltin, appearanceSpec, presentation, effectivePorts,
    handleAddPort, handleApplyLabValuesAsDefaults, handleAutoArrangeChamber,
    handleStartPortPerimeterDrag, handleStartRailPortDrag, wasRecentPortDrag, railInsertIndicator,
    addableNodePrefabs, handleAddNodeToChamber, handleDropIntoChamber, chamberFlowData,
    handleChamberNodeDragStop, handleChamberConnect, handleDeleteChamberSelected, handleChamberContextMenu,
  } = ctx;

  const theme = useThemePrefs();
  const [chamberViewMode, setChamberViewMode] = useState<ChamberViewMode>("internal");
  const [localFitNonce, setLocalFitNonce] = useState(0);
  const chipCardRef = useRef<HTMLDivElement | null>(null);
  const splitChipHostRef = useRef<HTMLDivElement | null>(null);
  const [splitChipPane, setSplitChipPane] = useState<{ w: number; h: number }>({ w: 340, h: 420 });

  useEffect(() => {
    if (chamberViewMode !== "split") return;
    const el = splitChipHostRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 40 && r.height > 40) setSplitChipPane({ w: r.width, h: r.height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [chamberViewMode]);

  const innerNodesCount = Math.max(
    0,
    Object.values(draft.defaults.subgraph?.inlineGraph?.nodes ?? {}).filter(
      (n) => n.lifecycle === "active" && !isChamberBusUid(n.uid),
    ).length,
  );
  const innerEdgesCount = Object.keys(draft.defaults.subgraph?.inlineGraph?.edges ?? {}).length;
  const accent = presentation.accentColor || "var(--theme-accent)";
  const hasLabOverrides = Object.keys(previewControlValues).length > 0;
  const effectiveBackdrop = theme.backdrop.syncSubCanvas ? theme.backdrop : { ...theme.backdrop, pattern: "dots" as const };
  const vignetteOpacity = theme.fx.canvasVignette;
  const flowRailInsert = railInsertIndicator
    ? { direction: railInsertIndicator.side, slotIndex: railInsertIndicator.index, coordPx: railInsertIndicator.y }
    : null;

  const buildChamberChipPreview = (pass: "shaded" | "clay") => {
    const base = buildSinglePrefabPreviewNode(draft, server.prefabs, {
      previewControlValues,
      selectedPort,
      displayLabelOverride: getLocalizedPrefabName(draft, locale),
      renderPass: pass,
      alwaysCompileGeometry: true,
      showGeometryCoordinates: pass === "clay",
      runStateOverride: labRunState,
      execModeOverride: labExecMode,
      collapsedOverride: labCollapsed,
      selectedOverride: labSelected,
      extraSimInputCount: labExtraInPorts,
      extraSimOutputCount: labExtraOutPorts,
      socketizedParams: labSocketizedParams,
      railScroll: labRailScroll,
      onChangeRailScroll: (dir, nextOffset) => setLabRailScroll((prev) => ({ ...prev, [dir]: nextOffset })),
      expandedPortGroups: labExpandedGroups,
      onTogglePortGroup: (groupKey) =>
        setLabExpandedGroups((prev) => {
          const next = new Set(prev);
          if (next.has(groupKey)) next.delete(groupKey);
          else next.add(groupKey);
          return next;
        }),
      overflowModeOverride: labOverflowOverride,
      onRailEmptySlotClick: stageTool !== "interact" ? (side) => handleAddPort(side) : undefined,
      hoveredStagePart: parseStagePart(hoveredStagePart),
      onHoverStagePart: (part) => setHoveredStagePart(serializeStagePart(part)),
      railInsertIndicator: flowRailInsert,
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
        if (geoRef.mode === "welded") handleStartRailPortDrag(side, portId, geoRef, chipCardRef.current, event);
        else handleStartPortPerimeterDrag(side, portId, geoRef, bpRef, chipCardRef.current, event);
      };
    }
    return base;
  };

  const chamberActionItems: CalciteMenuItem[] = [
    { key: "arrange", label: pickLocale(locale, "自动排列", "Auto Arrange"), icon: <UiIcon name="workflow" size={11} />, testId: "pf-chamber-arrange-item", onSelect: handleAutoArrangeChamber },
    { key: "fit", label: pickLocale(locale, "适应视口", "Fit View"), icon: <UiIcon name="maximize" size={11} />, disabled: chamberViewMode === "chip", testId: "pf-chamber-fit-item", onSelect: () => setLocalFitNonce((n) => n + 1) },
    { kind: "separator", key: "sep-del" },
    { key: "delete", label: pickLocale(locale, "删除选中", "Delete Selected"), icon: <UiIcon name="trash" size={11} />, danger: true, disabled: !selectedSubEdgeId && (!selectedSubNodeId || isChamberBusUid(selectedSubNodeId)), testId: "pf-chamber-delete-item", onSelect: handleDeleteChamberSelected },
  ];

  const renderInternalFlow = () => (
    <ReactFlowProvider>
      <MiniFlowDropCanvas
        nodes={chamberFlowData.nodes}
        edges={chamberFlowData.edges}
        isBuiltin={isBuiltin}
        fitPadding={0.25}
        fitViewNonce={packFitViewNonce + localFitNonce}
        onNodeDragStop={handleChamberNodeDragStop}
        onConnect={handleChamberConnect}
        onNodeClick={(id) => {
          if (isChamberBusUid(id)) {
            setSelectedSubNodeId(null);
            setSelectedSubEdgeId(null);
            setInspectorTab("interface");
            return;
          }
          setSelectedSubNodeId(id);
          setSelectedSubEdgeId(null);
          setInspectorTab("basics");
        }}
        onEdgeClick={(id) => { setSelectedSubEdgeId(id); setSelectedSubNodeId(null); setInspectorTab("basics"); }}
        onPaneClick={() => { setSelectedSubNodeId(null); setSelectedSubEdgeId(null); }}
        onDropPrefab={handleDropIntoChamber}
        onDeleteSelected={handleDeleteChamberSelected}
        onOpenContextMenu={handleChamberContextMenu}
      />
    </ReactFlowProvider>
  );

  const renderFullChipStage = () => {
    const chipPreview = buildChamberChipPreview(labViewMode === "clay" ? "clay" : "shaded");
    const activeBp = chipPreview.flowData.geometry;
    const isWelded = activeBp?.mode === "welded" || Boolean(activeBp?.rail?.enabled);
    const activeSymmetry: GridSymmetryMode = activeBp?.symmetry ?? "horizontal";
    const activeOverflow: PortOverflowMode = labOverflowOverride ?? activeBp?.rail?.overflowMode ?? "elongate_then_scroll";
    return (
      <div className="pf-node-canvas" style={{ flex: 1, minHeight: 0 }}>
        <PrefabLiveLabBar
          locale={locale} labViewMode={labViewMode} setLabViewMode={setLabViewMode}
          labRunState={labRunState} setLabRunState={setLabRunState} labSelected={labSelected} setLabSelected={setLabSelected}
          labExecMode={labExecMode} setLabExecMode={setLabExecMode} labCollapsed={labCollapsed} setLabCollapsed={setLabCollapsed}
          labShowSimWires={labShowSimWires} setLabShowSimWires={setLabShowSimWires}
          labExtraInPorts={labExtraInPorts} setLabExtraInPorts={setLabExtraInPorts}
          labExtraOutPorts={labExtraOutPorts} setLabExtraOutPorts={setLabExtraOutPorts}
          onQuickAddPort={(side) => handleAddPort(side)} isWeldedMode={isWelded}
          onConvertToFreeform={activeBp ? () => {
            const poly = blueprintToPolygon(activeBp, chipPreview.width, chipPreview.height, chipPreview.compiledGeometry?.vertices);
            updatePresentation({ geometry: poly }, ensureEditableDraft());
            interactionStore.notify(pickLocale(locale, "已转为自由轮廓，可按 Ctrl+Z 撤销", "Converted to freeform outline (Ctrl+Z to undo)"), "info");
          } : undefined}
          hasLabValueOverrides={hasLabOverrides} onApplyLabValuesAsDefaults={handleApplyLabValuesAsDefaults}
          stageTool={stageTool} setStageTool={setStageTool} stageSnapStep={stageSnapStep} setStageSnapStep={setStageSnapStep}
          activeSymmetry={activeSymmetry}
          onSetSymmetry={activeBp ? (sym) => updatePresentation({ geometry: { ...activeBp, symmetry: sym } }, ensureEditableDraft()) : undefined}
          activeOverflowMode={activeOverflow}
          onSetOverflowMode={(nextMode) => {
            setLabOverflowOverride(undefined);
            setLabRailScroll({ in: 0, out: 0 });
            const editable = ensureEditableDraft();
            const baseGeo = isWelded && activeBp ? activeBp : createWeldedCartridgeBlueprint({
              bodyWidth: Math.max(220, chipPreview.width - 68),
              bodyHeight: Math.max(168, chipPreview.height),
              cornerRadius: presentation.borderRadius ?? appearanceSpec.defaultBorderRadius,
            });
            updatePresentation({ geometry: { ...baseGeo, mode: "welded", rail: { ...normalizeRailConfig(baseGeo.rail), overflowMode: nextMode } } }, editable);
          }}
          onResetCustomShape={presentation.geometry ? () => updatePresentation({ geometry: undefined, w: undefined, h: undefined }, ensureEditableDraft()) : undefined}
        />
        <div className="pf-node-stage" data-testid="pf-chamber-chip-stage" style={{ background: "var(--calcite-canvas-bg)" }}>
          <div className="pf-stage-backdrop-mask" aria-hidden="true">
          <BackdropPatternSvg backdrop={effectiveBackdrop} viewport={{ x: 0, y: 0, zoom: 1 }} />
        </div>
          {vignetteOpacity > 0.005 && (
            <div
              className="calcite-canvas-vignette"
              aria-hidden="true"
              style={{ background: `radial-gradient(ellipse at center, transparent 54%, ${isDarkTheme(theme) ? `rgba(0, 0, 0, ${Math.min(0.6, vignetteOpacity * 1.45)})` : `rgba(15, 23, 42, ${Math.min(0.28, vignetteOpacity * 0.6)})`} 100%)` }}
            />
          )}
          <div
            ref={chipCardRef}
            className={`pf-preview-card is-live-canvas-host shape-${chipPreview.shape}`}
            data-testid="pf-chamber-chip-card"
            style={{ width: chipPreview.width, height: chipPreview.height, position: "relative", zIndex: 2, "--pf-accent": accent } as CSSProperties}
          >
            <ReactFlowProvider>
              <CalciteFlowNode
                id={`${chipPreview.node.id}_chip`} type="calcite" data={chipPreview.flowData}
                selected={labSelected} dragging={false} draggable={false} selectable={false} deletable={false}
                isConnectable={false} zIndex={1} positionAbsoluteX={0} positionAbsoluteY={0}
              />
            </ReactFlowProvider>
            {stageTool === "select" && !labCollapsed && chipPreview.compiledGeometry && activeBp && (
              <StageGeometryEditorOverlay
                locale={locale} tool="select" geometry={activeBp} compiledGeometry={chipPreview.compiledGeometry}
                stageZoom={1} snapStep={stageSnapStep} spacePanning={stageSpacePanning}
                cornerRadius={presentation.borderRadius ?? appearanceSpec.defaultBorderRadius}
                hoveredStagePart={hoveredStagePart} onHoverStagePart={setHoveredStagePart}
                onEnsureEditable={ensureEditableDraft}
                onCommitGeometry={(nextGeo, baseDraft) => updatePresentation({ geometry: nextGeo }, baseDraft)}
                onBeginDragTx={(label) => beginDragTx(label)}
                onUpdateDragTx={(nextGeo, baseDraft) => updatePresentation({ geometry: nextGeo }, baseDraft, { skipHistory: true })}
                onCommitDragTx={() => commitDragTx()} onAbortDragTx={() => { abortDragTx(); }}
                onCommitCornerRadius={(r, baseDraft) => updatePresentation({ borderRadius: r }, baseDraft, { skipHistory: true })}
                onFinishPenTool={() => setStageTool("select")} onCancelPenTool={() => setStageTool("select")}
                onNotify={(msg, tone) => interactionStore.notify(msg, tone ?? "info")}
              />
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderSplitChipCard = () => {
    const chipPreview = buildChamberChipPreview("shaded");
    const splitChipFlowData = { ...chipPreview.flowData, showPortLabels: false };
    const scale = Math.max(0.5, Math.min(0.92, (splitChipPane.w - 48) / Math.max(1, chipPreview.width), (splitChipPane.h - 64) / Math.max(1, chipPreview.height)));
    return (
      <div
        ref={splitChipHostRef}
        data-testid="pf-chamber-split-chip-pane"
        style={{
          flex: "0 0 clamp(260px, 38%, 420px)", minWidth: 0, borderLeft: "1px solid var(--border)",
          background: "var(--calcite-canvas-bg)", position: "relative", display: "flex",
          flexDirection: "column", alignItems: "center", justifyContent: "center", overflow: "hidden", padding: 16,
        }}
      >
        <div className="pf-stage-backdrop-mask" aria-hidden="true">
          <BackdropPatternSvg backdrop={effectiveBackdrop} viewport={{ x: 0, y: 0, zoom: 1 }} />
        </div>
        <span className="pf-stage-caption" style={{ position: "absolute", top: 10, left: 12, zIndex: 3 }}>
          {pickLocale(locale, "外层节点实时预览", "Live Node Preview")}
        </span>
        <div
          ref={chipCardRef}
          style={{ width: chipPreview.width, height: chipPreview.height, position: "relative", zIndex: 2, transform: `scale(${scale})`, transformOrigin: "center center", flex: "none" }}
        >
          <ReactFlowProvider>
            <CalciteFlowNode
              id={`${chipPreview.node.id}_split_chip`} type="calcite" data={splitChipFlowData}
              selected={false} dragging={false} draggable={false} selectable={false} deletable={false}
              isConnectable={false} zIndex={1} positionAbsoluteX={0} positionAbsoluteY={0}
            />
          </ReactFlowProvider>
        </div>
      </div>
    );
  };

  return (
    <div className="pf-flow-canvas-wrap" data-testid="pf-chamber-canvas">
      <div className="pf-lab-bar" data-testid="pf-chamber-lab-bar" onPointerDown={(e) => e.stopPropagation()}>
        <div className="pf-lab-group">
          <PrefabAddSearchPopover
            locale={locale}
            prefabs={addableNodePrefabs}
            buttonLabel={pickLocale(locale, "添加", "Add")}
            buttonTestId="pf-chamber-add-menu-btn"
            onPickPrefab={(p) => handleAddNodeToChamber(p)}
            extraActions={[
              { key: "add-in-pin", label: pickLocale(locale, "+ 输入引脚", "+ In Pin"), testId: "pf-chamber-add-in-pin-btn", icon: <UiIcon name="plug" size={11} />, onSelect: () => handleAddPort("in") },
              { key: "add-out-pin", label: pickLocale(locale, "+ 输出引脚", "+ Out Pin"), testId: "pf-chamber-add-out-pin-btn", icon: <UiIcon name="plug" size={11} />, onSelect: () => handleAddPort("out") },
            ]}
          />
          <CalciteSelect
            compact
            className="pf-lab-select"
            data-testid="pf-chamber-view-select"
            ariaLabel={pickLocale(locale, "子流程视图", "Subflow View")}
            value={chamberViewMode}
            options={[
              { value: "internal", label: pickLocale(locale, "内部流程", "Internal Flow"), icon: <UiIcon name="workflow" size={11} /> },
              { value: "chip", label: pickLocale(locale, "外层节点", "Outer Node"), icon: <UiIcon name="cpu" size={11} /> },
              { value: "split", label: pickLocale(locale, "内外双屏", "Split"), icon: <UiIcon name="split" size={11} /> },
            ]}
            onValueChange={(v) => {
              const next = v as ChamberViewMode;
              setChamberViewMode(next);
              setShowChamberCardPreview(next !== "internal");
            }}
          />
        </div>
        <div className="pf-lab-group">
          <CalciteMenu
            align="end"
            testId="pf-chamber-actions-menu"
            items={chamberActionItems}
            trigger={
              <button type="button" className="pf-lab-btn" data-testid="pf-chamber-actions-btn">
                {pickLocale(locale, "操作", "Actions")} <UiIcon name="chevron-down" size={10} />
              </button>
            }
          />
        </div>
      </div>

      <div className="pf-chamber-stage">
        {chamberViewMode === "internal" && renderInternalFlow()}
        {chamberViewMode === "chip" && renderFullChipStage()}
        {chamberViewMode === "split" && (
          <div style={{ display: "flex", flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden" }}>
            <div style={{ flex: "1 1 62%", minWidth: 0, minHeight: 0, display: "flex", position: "relative" }}>
              {renderInternalFlow()}
            </div>
            {renderSplitChipCard()}
          </div>
        )}
      </div>

      <div className="pf-canvas-statusbar" data-testid="pf-chamber-statusbar" style={{ fontVariantNumeric: "tabular-nums" }}>
        <span className="pf-status-badge" style={{ "--pf-accent": accent } as CSSProperties}>
          {pickLocale(locale, "子流程", "Subflow")}
        </span>
        <span className="pf-status-sep">·</span>
        <span className="pf-status-muted mono">{pickLocale(locale, `${innerNodesCount} 节点`, `${innerNodesCount} nodes`)}</span>
        <span className="pf-status-sep">·</span>
        <span className="pf-status-muted mono">{pickLocale(locale, `${innerEdgesCount} 连线`, `${innerEdgesCount} edges`)}</span>
        <span className="pf-status-sep">·</span>
        <span className="pf-status-dim mono">
          {pickLocale(locale, `${effectivePorts.inputs.length}入/${effectivePorts.outputs.length}出引脚`, `${effectivePorts.inputs.length} in / ${effectivePorts.outputs.length} out pins`)}
        </span>
      </div>
    </div>
  );
}

/** 节点包（Node Pack）工作室 2.0：可搜索添加 + 布局操作下拉 + 26px 展开占位状态条。 */
export function PackStudioCanvas({ ctx }: { readonly ctx: PrefabFactoryCtx }) {
  const {
    locale, setInspectorTab, draft, selectedSubNodeId, setSelectedSubNodeId, selectedSubEdgeId,
    setSelectedSubEdgeId, packFitViewNonce, setPackFitViewNonce, isBuiltin, addablePackPrefabs,
    handleAddNodeToPack, handleDropIntoPack, packFlowData, handlePackNodeDragStop, handlePackConnect,
    handleDeletePackSelected, handleAutoArrangePack, handlePackContextMenu,
  } = ctx;

  const packNodes = draft.pack?.nodes ?? [];
  const nodeCount = packNodes.length;
  const edgeCount = draft.pack?.edges.length ?? 0;

  const { footprintW, footprintH } = useMemo(() => {
    if (packNodes.length === 0) return { footprintW: 0, footprintH: 0 };
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const pn of packNodes) {
      const pw = pn.layout.w ?? 268;
      const ph = pn.layout.h ?? 152;
      if (pn.layout.x < minX) minX = pn.layout.x;
      if (pn.layout.y < minY) minY = pn.layout.y;
      if (pn.layout.x + pw > maxX) maxX = pn.layout.x + pw;
      if (pn.layout.y + ph > maxY) maxY = pn.layout.y + ph;
    }
    return { footprintW: Math.max(0, Math.round(maxX - minX)), footprintH: Math.max(0, Math.round(maxY - minY)) };
  }, [packNodes]);

  const packActionItems: CalciteMenuItem[] = [
    { key: "arrange", label: pickLocale(locale, "自动排列", "Auto Arrange"), icon: <UiIcon name="workflow" size={11} />, disabled: nodeCount === 0, testId: "pf-pack-arrange-item", onSelect: handleAutoArrangePack },
    { key: "fit", label: pickLocale(locale, "适应视口", "Fit View"), icon: <UiIcon name="maximize" size={11} />, testId: "pf-pack-fit-item", onSelect: () => setPackFitViewNonce((n) => n + 1) },
    { kind: "separator", key: "sep-del" },
    { key: "delete", label: pickLocale(locale, "删除选中", "Delete Selected"), icon: <UiIcon name="trash" size={11} />, danger: true, disabled: !selectedSubNodeId && !selectedSubEdgeId, testId: "pf-pack-delete-item", onSelect: handleDeletePackSelected },
  ];

  return (
    <div className="pf-flow-canvas-wrap" data-testid="pf-pack-canvas">
      <div className="pf-lab-bar" data-testid="pf-pack-lab-bar" onPointerDown={(e) => e.stopPropagation()}>
        <div className="pf-lab-group">
          <PrefabAddSearchPopover
            locale={locale}
            prefabs={addablePackPrefabs}
            buttonLabel={pickLocale(locale, "添加节点", "Add Node")}
            buttonTestId="pf-pack-add-menu-btn"
            onPickPrefab={(p) => handleAddNodeToPack(p)}
          />
        </div>
        <div className="pf-lab-group">
          <CalciteMenu
            align="end"
            testId="pf-pack-actions-menu"
            items={packActionItems}
            trigger={
              <button type="button" className="pf-lab-btn" data-testid="pf-pack-actions-btn">
                {pickLocale(locale, "布局与操作", "Layout & Actions")} <UiIcon name="chevron-down" size={10} />
              </button>
            }
          />
        </div>
      </div>

      <ReactFlowProvider>
        <MiniFlowDropCanvas
          nodes={packFlowData.nodes}
          edges={packFlowData.edges}
          isBuiltin={isBuiltin}
          fitPadding={0.28}
          fitViewNonce={packFitViewNonce}
          onNodeDragStop={handlePackNodeDragStop}
          onConnect={handlePackConnect}
          onNodeClick={(id) => { setSelectedSubNodeId(id); setSelectedSubEdgeId(null); setInspectorTab("basics"); }}
          onEdgeClick={(id) => { setSelectedSubEdgeId(id); setSelectedSubNodeId(null); setInspectorTab("basics"); }}
          onPaneClick={() => { setSelectedSubNodeId(null); setSelectedSubEdgeId(null); }}
          onDropPrefab={handleDropIntoPack}
          onDeleteSelected={handleDeletePackSelected}
          onOpenContextMenu={handlePackContextMenu}
        />
      </ReactFlowProvider>

      <div className="pf-canvas-statusbar" data-testid="pf-pack-statusbar" style={{ fontVariantNumeric: "tabular-nums" }}>
        <span className="pf-status-badge" style={{ "--pf-accent": "var(--theme-accent)" } as CSSProperties}>
          {pickLocale(locale, "节点包", "Node Pack")}
        </span>
        <span className="pf-status-sep">·</span>
        <span className="pf-status-muted mono">{pickLocale(locale, `${nodeCount} 节点`, `${nodeCount} nodes`)}</span>
        <span className="pf-status-sep">·</span>
        <span className="pf-status-muted mono">{pickLocale(locale, `${edgeCount} 连线`, `${edgeCount} edges`)}</span>
        <span className="pf-status-sep">·</span>
        <span className="pf-status-dim mono">
          {pickLocale(locale, `展开占位约 ${footprintW} × ${footprintH} px`, `Expands ~ ${footprintW} × ${footprintH} px`)}
        </span>
      </div>
    </div>
  );
}
