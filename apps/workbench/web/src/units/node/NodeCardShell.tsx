/**
 * U03 NodeCardShell —— 画布与预制件工厂 100% 共用的唯一强制双壳节点卡。
 *
 * - 外层 `.calcite-flow-node-card`：5 态执行边框、Bypass 虚线态、`<NodeResizer>` 与外部 `<Handle>` 端口层；
 * - 内层 `.calcite-node-clip`：`overflow: hidden` + `computeInnerBorderRadius(outer, 1.5)` 自动内弧裁切；
 * - 所有 15 个 `NodeClassId` 的差异主体通过 `NODE_UNIT_REGISTRY` / `kinds/*` 装配。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { NodeResizer, useConnection, useUpdateNodeInternals } from "@xyflow/react";
import type { NodeConfig } from "../../types.ts";
import { CATEGORY_COLORS, handlesForNode, quickbarActionsForNode } from "../../lib/flow-graph.ts";
import { extractScriptErrorDetail, formatNodeFailureSnippet, redactErrorSecrets } from "../../lib/error-diagnostics-ui.ts";
import { MEDIA_NODE_MIN_H, MEDIA_NODE_MIN_W } from "../../lib/canvas-constants.ts";
import { getNodeClassSpec, getNodeKindSpec, resolveNodeClass } from "../../lib/node-kind-registry.ts";
import { isCardSectionVisible } from "../../lib/node-presentation.ts";
import { useLocale } from "../../lib/i18n.ts";
import { openMediaLightbox } from "../../lib/media-preview.ts";
import { resolveMediaUrl as resolveWorkspaceMediaUrl } from "../../lib/media-url.ts";
import type { CalciteFlowNodeData } from "./node-card-types.ts";
import {
  collapsedPortHandleOffset,
  computeInnerBorderRadius,
  handlePositionsFor,
  pseudoNode,
} from "./node-card-helpers.ts";
import { NodeGeometrySurface, type NodeRenderPass } from "./geometry/NodeGeometrySurface.tsx";
import { useCompiledNodeGeometry } from "./geometry/use-compiled-node-geometry.ts";
import {
  CLASS_TAG_EN_MAP,
  NODE_CLASS_EN_LABELS,
  localizeRunStatusLabel,
} from "./node-card-i18n.tsx";
import {
  DIFF_TONES,
  INK,
  LINE,
  NODE_BG,
  QUICKBAR_TOP_FLIP_THRESHOLD,
  STATUS_TONES,
  tintBg,
  tintBorder,
  tintFg,
} from "./node-card-tokens.ts";
import {
  resolveCardBackground,
  resolveCollectionDisplayMeta,
  resolveDisplayAttachments,
  resolveManagementWorkStatus,
  resolveNodeBorderRadius,
} from "./node-card-style-helpers.ts";
import {
  dispatchOpenCollectionEditor,
  handleChamberCardDoubleClick,
  resolveQuickbarActionHandler,
  startCollectionItemDragEvent,
} from "./node-card-interactions.ts";
import "./node-unit-views.tsx";
import { NodeLivePeekStrip } from "./NodeLivePeekStrip.tsx";
import { NodeCardHandles, NodeEditAppearanceBanner, NodeQuickbar } from "./node-card-ports.tsx";
import { NodeSelectionRing } from "./NodeSelectionRing.tsx";
import { ChamberBusView } from "./kinds/chamber-bus-view.tsx";
import { CompactPillView, MediaFrameView } from "./kinds/media-frame-view.tsx";
import { NodeCardHeaderBar } from "./kinds/node-card-header.tsx";
import { CollectionNodeBody, ManagementNodeBody } from "./kinds/management-and-collection-views.tsx";
import { ChamberChipBar, MediaImageCardBody, MediaVideoCardBody } from "./kinds/media-and-source-cards.tsx";
import { SpecialistControlSections } from "./kinds/specialist-and-control-cards.tsx";
import { DeliveryAndPreviewSections } from "./kinds/agent-trigger-delivery-cards.tsx";

export interface NodeCardShellProps {
  readonly id?: string;
  readonly data: CalciteFlowNodeData;
  readonly selected?: boolean;
  /** Render mode: `"canvas"` (live interactive) or `"preview"` (PrefabFactory stage). */
  readonly mode?: "canvas" | "preview";
}

export const NodeCardShell = memo(function NodeCardShell({
  id,
  data,
  selected,
  mode,
}: NodeCardShellProps) {
  const isPreviewMode = mode === "preview" || Boolean(data.isFactoryPreview);
  const updateNodeInternals = useUpdateNodeInternals();
  const nodeInternalId = id || String(data.uid);
  const [locale] = useLocale();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState(false);
  const [connectMode, setConnectMode] = useState(false);
  const wasConnectingRef = useRef(false);
  const [quickbarFlippedBottom, setQuickbarFlippedBottom] = useState(false);
  const [hoveredHandle, setHoveredHandle] = useState<string | null>(null);
  const [mediaLoadError, setMediaLoadError] = useState(false);
  const [videoPoster, setVideoPoster] = useState<string | null>(null);
  const [naturalDims, setNaturalDims] = useState<{ w: number; h: number } | null>(null);
  const autoFittedUrlRef = useRef<string | null>(null);

  useEffect(() => {
    setMediaLoadError(false);
    setVideoPoster(null);
    setNaturalDims(null);
  }, [data.mediaPreviewUrl]);

  const category = data.category;
  const kind = getNodeKindSpec(data.primitive);
  const nodeClass = data.nodeClass ?? resolveNodeClass(data.primitive);
  const classSpec = getNodeClassSpec(nodeClass);
  const classBadge =
    locale === "en-US"
      ? (data.classTag ? (CLASS_TAG_EN_MAP[data.classTag] ?? data.classTag) : NODE_CLASS_EN_LABELS[nodeClass])
      : (data.classTag || classSpec.shortTag);
  const localizedStatusLabel = localizeRunStatusLabel(
    data.statusLabel,
    data.runState,
    data.diffState,
    data.lastVerdict,
    locale,
  );
  const color =
    data.accentColor ||
    (nodeClass !== "agent" && nodeClass !== "verifier" ? classSpec.color : CATEGORY_COLORS[category]) ||
    kind.color ||
    "var(--blue)";
  const handles = useMemo(
    () =>
      handlesForNode(pseudoNode(String(data.uid), data.primitive), category, data.ports, {
        isBoard: data.isBoardNode,
        sourceMode: data.sourceMode,
        busPinUsage: data.busPinUsage,
        isChamberBus: data.isChamberBus,
        authorityRole: data.authorityRole,
        socketizedParams: data.socketizedParams,
        exposedControls: data.exposedControls,
      }),
    [
      data.uid,
      data.primitive,
      category,
      data.ports,
      data.isBoardNode,
      data.sourceMode,
      data.busPinUsage,
      data.isChamberBus,
      data.authorityRole,
      data.socketizedParams,
      data.exposedControls,
    ],
  );
  const boardPreviewUrl = data.boardPreviewUrl ?? data.boardSourceUrl;
  const orientation = data.orientation ?? 0;
  const shape = data.shape ?? "card";
  const mediaRotation = data.mediaRotation ?? 0;
  const sideSpec = handlePositionsFor(orientation);
  const isSelected = Boolean(selected || data.selected);
  const isBypassed = data.execMode === "bypass";
  const isMuted = data.execMode === "mute";
  const editingAppearance = Boolean(data.editingAppearance);
  const showSection = (sectionId: string): boolean => isCardSectionVisible(data.cardSections, sectionId);
  const hasExplicitCardSections = Array.isArray(data.cardSections);
  const quickbarVisible = (hovered || isSelected) && !editingAppearance && !isPreviewMode && !data.multiSelectActive;

  useEffect(() => {
    if (!quickbarVisible) {
      setQuickbarFlippedBottom(false);
      return;
    }
    const rafId = requestAnimationFrame(() => {
      const rect = cardRef.current?.getBoundingClientRect();
      if (!rect) return;
      const shouldFlip = rect.top < QUICKBAR_TOP_FLIP_THRESHOLD;
      setQuickbarFlippedBottom((prev) => (prev === shouldFlip ? prev : shouldFlip));
    });
    return () => cancelAnimationFrame(rafId);
  }, [quickbarVisible]);

  const diff = data.diffState !== "none" ? DIFF_TONES[data.diffState as keyof typeof DIFF_TONES] : null;
  const isAssistantAuthority = data.authorityRole === "assistant";
  const isCommanderAuthority = data.authorityRole === "commander";
  const isManagementNode = !data.isChamberBus && (isAssistantAuthority || isCommanderAuthority);
  const isCollectionNode = nodeClass === "collection";

  const activeConnectKey = useConnection((c) => {
    if (!c.inProgress) return "";
    if (isManagementNode) return c.fromNode?.id ?? "__in_progress__";
    return connectMode ? "__reset__" : "";
  });
  const connectionInProgress = activeConnectKey !== "";
  const showManagementSurface =
    isManagementNode && connectionInProgress && activeConnectKey !== String(data.uid);

  useEffect(() => {
    if (connectionInProgress) {
      wasConnectingRef.current = true;
      return;
    }
    if (wasConnectingRef.current) {
      wasConnectingRef.current = false;
      setConnectMode(false);
    }
  }, [connectionInProgress]);

  const managementRing = isAssistantAuthority
    ? "var(--yellow)"
    : isCommanderAuthority
      ? (data.authorityColor ?? "var(--violet)")
      : undefined;
  const managementBusy =
    isManagementNode &&
    (data.runState === "running" ||
      (isCommanderAuthority &&
        ["parsing_order", "planning", "executing", "working", "reporting", "rework"].includes(data.commanderStatus ?? "")));
  const tone =
    data.runState === "complete" && data.lastVerdict === "REJECT"
      ? { bg: tintBg("var(--coral)", 16), fg: tintFg("var(--red)", 36), border: tintBorder("var(--coral)", 48) }
      : (STATUS_TONES[data.runState] ?? STATUS_TONES.ready);
  const borderColor = managementRing ?? (editingAppearance
    ? (data.accentColor || "var(--accent)")
    : isSelected
      ? `color-mix(in oklab, ${data.accentColor || "var(--accent)"} 46%, var(--node-border))`
      : isBypassed
        ? "var(--border-strong)"
        : data.accentColor
          ? `color-mix(in srgb, ${data.accentColor} 60%, transparent)`
          : diff?.border ?? tintBorder(color, 36));
  const rootOpacity = data.diffState === "deleted" ? 0.56 : undefined;
  const attachments = Array.isArray(data.attachments) ? data.attachments : [];
  const displayAttachments = resolveDisplayAttachments(data, attachments);
  const fullText = data.summaryFull || data.summary || "";
  const collectionMeta = resolveCollectionDisplayMeta(data, displayAttachments, locale);

  const resolveMarkdownImageSrc = useCallback(
    (src: string): string | null =>
      resolveWorkspaceMediaUrl(src, {
        baseUrl: data.mediaBaseUrl ?? window.location.origin,
        ...(data.mediaTicket ? { ticket: data.mediaTicket } : {}),
        ...(data.mediaGraphId ? { graphId: data.mediaGraphId } : {}),
      }),
    [data.mediaBaseUrl, data.mediaTicket, data.mediaGraphId],
  );
  const openMarkdownImage = useCallback(
    (src: string, alt: string): void => {
      openMediaLightbox({
        src,
        title: alt || data.label,
        kind: "image",
        nodeUid: String(data.uid),
      });
    },
    [data.label, data.uid],
  );

  const mediaPointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const recordMediaPointerDown = (event: { clientX: number; clientY: number }): void => {
    mediaPointerDownRef.current = { x: event.clientX, y: event.clientY };
  };
  const wasMediaPointerDrag = (event: { clientX: number; clientY: number }): boolean => {
    const start = mediaPointerDownRef.current;
    mediaPointerDownRef.current = null;
    if (!start) return false;
    return Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5;
  };
  const openCollectionEditor = () => dispatchOpenCollectionEditor(String(data.uid));
  const handleCollectionItemMouseDown = (event: {
    altKey: boolean;
    clientX: number;
    clientY: number;
    currentTarget: HTMLElement;
    stopPropagation(): void;
  }): void => {
    recordMediaPointerDown(event);
    if (event.altKey) {
      event.currentTarget.draggable = true;
      event.stopPropagation();
    } else {
      event.currentTarget.draggable = false;
    }
  };
  const resetCollectionItemDraggable = (event: { currentTarget: HTMLElement }): void => {
    event.currentTarget.draggable = false;
  };

  const showResizer = Boolean(data.resizable !== false && (editingAppearance || isSelected) && data.mode === "studio" && !isPreviewMode);
  const isChamber = Boolean(data.isChamber);
  const chamberBus = data.isChamberBus;
  const isWebSource =
    !chamberBus &&
    nodeClass === "resource" &&
    (data.sourceMode === "web" || data.prefabId === "builtin:source-web" || Boolean(data.webSource));
  const isBrowserOperator =
    !chamberBus &&
    (data.prefabId === "builtin:browser-operator" ||
      (Array.isArray(data.toolIds) && data.toolIds.some((t) => t.startsWith("browser_"))));
  const isDesktopOperator =
    !chamberBus &&
    (data.prefabId === "builtin:desktop-operator" ||
      (Array.isArray(data.toolIds) && data.toolIds.some((t) => t.startsWith("desktop_"))));
  const isCollapsed = Boolean(data.collapsed && !chamberBus && !isManagementNode);
  const renderPass: NodeRenderPass = data.renderPass ?? "shaded";
  const { compiledGeometry, geoBandInsets, geoLayoutKey, onScrollRailStep, onTogglePortGroup } = useCompiledNodeGeometry({
    chamberBus, isManagementNode, geometry: data.geometry, gridResizeDelta: data.gridResizeDelta,
    renderPass, shape, orientation, isCollapsed, railScroll: data.railScroll,
    onChangeRailScroll: data.onChangeRailScroll, expandedPortGroups: data.expandedPortGroups,
    onTogglePortGroup: data.onTogglePortGroup, overflowModeOverride: data.overflowModeOverride, handles,
  });
  const wb = compiledGeometry?.weldedBody;
  const topRailInset = wb?.topRailHeight ? wb.topRailHeight + wb.railGap : 0;
  const bottomRailInset = wb?.bottomRailHeight ? wb.bottomRailHeight + wb.railGap : 0;

  const handleLayoutKey = useMemo(() => {
    const tKey = handles.targets
      .map((h, idx) => `${h.id}:${isCollapsed ? collapsedPortHandleOffset(idx, handles.targets.length) : (h.offsetY ?? 0)}`)
      .join(",");
    const sKey = handles.sources
      .map((h, idx) => `${h.id}:${isCollapsed ? collapsedPortHandleOffset(idx, handles.sources.length) : (h.offsetY ?? 0)}`)
      .join(",");
    const mKey = isManagementNode
      ? (data.managementAnchors ?? [])
          .map((a) => `${a.id}:${a.kind}:${Math.round(a.angle * 1000)}`)
          .join(",")
      : "";
    const bKey =
      chamberBus === "out"
        ? handles.targets.map((h) => (data.busPinOutputs?.[h.id] ? "1" : "0")).join("")
        : "";
    return `${orientation}|${isCollapsed ? 1 : 0}|${isManagementNode ? 1 : 0}|${showManagementSurface ? 1 : 0}|${connectMode ? 1 : 0}|${chamberBus ?? ""}|${tKey}|${sKey}|${mKey}|${bKey}|${geoLayoutKey}`;
  }, [
    handles.targets,
    handles.sources,
    isCollapsed,
    orientation,
    isManagementNode,
    showManagementSurface,
    connectMode,
    chamberBus,
    data.managementAnchors,
    data.busPinOutputs,
    geoLayoutKey,
  ]);
  const lastHandleLayoutKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (lastHandleLayoutKeyRef.current === handleLayoutKey) return;
    lastHandleLayoutKeyRef.current = handleLayoutKey;
    updateNodeInternals(nodeInternalId);
    const rafId = requestAnimationFrame(() => updateNodeInternals(nodeInternalId));
    return () => cancelAnimationFrame(rafId);
  }, [handleLayoutKey, nodeInternalId, updateNodeInternals]);

  const rawNodeError = (data.errorMessage ?? data.lastError ?? "").trim();
  const nodeErrorTitle = rawNodeError ? redactErrorSecrets(rawNodeError) : "";
  const nodeErrorSnippet =
    data.runState === "failed" && rawNodeError
      ? formatNodeFailureSnippet(rawNodeError, locale)
      : "";
  const scriptErrorDetail =
    nodeClass === "script" && data.runState === "failed" && rawNodeError
      ? extractScriptErrorDetail(rawNodeError)
      : "";
  const isMediaFrame = !chamberBus && shape === "media";
  const isCompact = !chamberBus && shape === "compact";
  const isDiamond = !chamberBus && shape === "diamond";
  const isCircle = !chamberBus && shape === "circle";
  const isEllipse = !chamberBus && shape === "ellipse";
  const visibleExposedControls = !chamberBus && !isCollapsed && Array.isArray(data.exposedControls)
    ? data.exposedControls.filter((c) => c.showOnCard !== false)
    : [];
  const hasVisibleExposedControls = visibleExposedControls.length > 0;
  const canEditExposedControls = data.mode === "studio" && typeof data.onUpdateExposedControl === "function";
  const canInlineEdit = data.mode === "studio" && typeof data.onPatchNodeConfig === "function";
  const patchConfigInline = (patch: Partial<NodeConfig>, label?: string): void => {
    data.onPatchNodeConfig?.(patch, label);
  };
  const bundleMode = data.classCard?.bundleMode;
  const { borderRadius, resolvedBorderRadius } = resolveNodeBorderRadius({
    data,
    nodeClass,
    isCircle,
    isEllipse,
    isCompact,
    isDiamond,
    isChamber,
    isMediaFrame,
    isCollapsed,
    chamberBus,
    bundleMode,
  });
  const authorityTint = data.authorityColor ?? (isEllipse ? "var(--yellow)" : undefined);
  const managementDetailRaw = String(data.authoritySummary ?? "").replace(/\s+/g, " ").trim();
  const managementWorkStatus = resolveManagementWorkStatus({
    data,
    isAssistantAuthority,
    managementBusy,
    locale,
  });
  const cardBackground = resolveCardBackground({
    data,
    nodeClass,
    authorityTint,
    chamberBus,
    isChamber,
    isDiamond,
    isMediaFrame,
    diffBg: diff?.bg,
  });
  const badgeSurface = NODE_BG;
  const badgeInk = INK;
  const badgeBorderBase = LINE;
  const showPortLabels = Boolean(data.showPortLabels || editingAppearance);

  const quickbarItems = quickbarActionsForNode({
    primitive: data.primitive,
    shape,
    nodeClass,
    verifierMode: data.classCard?.verifierMode,
    isBoardNode: data.isBoardNode,
    isChamber,
    isChamberBus: chamberBus,
    mediaPreviewKind: data.mediaPreviewKind,
    hasAttachments: attachments.length > 0,
    pinned: data.pinned,
    orientation,
    canFitAspect: Boolean(naturalDims && data.onFitMediaAspect),
    authorityRole: data.authorityRole,
    hasMissionRoom: Boolean(data.onOpenMissionRoom),
  });
  const resolveQuickbarHandler = (actionId: (typeof quickbarItems)[number]["id"]) =>
    resolveQuickbarActionHandler({
      actionId,
      data,
      naturalDims,
      toggleConnectMode: () => setConnectMode((value) => !value),
    });

  return (
    <div
      ref={cardRef}
      className={`calcite-node calcite-flow-node-card calcite-node-card shape-${shape}${compiledGeometry ? ` has-v2-geometry pass-${renderPass}` : ""} ${isCollapsed ? "is-collapsed" : ""} ${isBypassed ? "is-bypassed" : ""} ${isBypassed ? "is-exec-bypass" : ""} ${isMuted ? "is-muted is-exec-muted" : ""} ${isChamber ? "is-chamber" : ""} ${chamberBus ? `is-chamber-bus bus-${chamberBus}` : ""} ${data.diffState !== "none" ? `diff-${data.diffState}` : ""} ${isSelected ? "selected" : ""} ${editingAppearance ? "editing-appearance" : ""} ${data.dropConnectHighlight ? "drop-connect-target" : ""} ${isManagementNode ? "is-management" : ""} ${managementBusy ? "is-management-busy" : ""}`}
      data-testid={`flow-node-${data.uid}`}
      data-node-uid={data.uid}
      data-node-class={nodeClass}
      data-signature-color={color}
      data-v2-geometry={compiledGeometry ? "true" : undefined}
      data-render-pass={compiledGeometry ? renderPass : undefined}
      data-management={isManagementNode ? "true" : undefined}
      data-bundle-mode={nodeClass === "bundle_ops" ? (bundleMode ?? "pack") : undefined}
      data-run-state={data.runState}
      data-exec-mode={data.execMode ?? "active"}
      data-bypassed={isBypassed ? "true" : undefined}
      data-diff-state={data.diffState}
      data-custom-sized={data.customSized ? "true" : "false"}
      data-collapsed={isCollapsed ? "true" : undefined}
      data-editing-appearance={editingAppearance ? "true" : "false"}
      data-is-chamber={isChamber ? "true" : undefined}
      data-chamber-bus={chamberBus}
      data-shape={shape}
      data-orientation={String(orientation)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onDoubleClick={(event) => handleChamberCardDoubleClick(event, isChamber, data.onEnterChamber)}
      style={{
        position: "relative",
        width: "100%",
        height: isManagementNode || isCollapsed || isCollectionNode || (isMediaFrame && !hasVisibleExposedControls) || isCompact || Boolean(chamberBus) || editingAppearance || Boolean(compiledGeometry) ? "100%" : "auto",
        minHeight: "100%",
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        ...(rootOpacity !== undefined ? { opacity: rootOpacity } : {}),
        background: cardBackground,
        border: `${isManagementNode ? (managementBusy ? 3 : 2.5) : editingAppearance ? 2 : isSelected || isBypassed || data.diffState === "added" || data.accentColor ? 1.5 : 1}px ${editingAppearance || isBypassed || data.diffState === "added" ? "dashed" : "solid"} ${borderColor}`,
        borderRadius: resolvedBorderRadius,
        boxShadow: isManagementNode
          ? managementBusy
            ? `0 0 0 4px color-mix(in srgb, ${managementRing} 20%, transparent), 0 0 26px color-mix(in srgb, ${managementRing} 60%, transparent), 0 10px 24px color-mix(in srgb, ${managementRing} 20%, transparent)`
            : `0 0 0 2px color-mix(in srgb, ${managementRing} 13%, transparent), 0 10px 22px color-mix(in srgb, ${managementRing} 14%, transparent)`
          : editingAppearance
            ? `0 0 0 2px color-mix(in oklab, ${data.accentColor || "var(--theme-accent, var(--accent))"} 24%, transparent), 0 12px 26px rgba(15,23,42,.12)`
            : isSelected
              ? `0 0 0 1px color-mix(in oklab, var(--theme-accent, var(--accent)) 16%, transparent), var(--node-shadow, 0 6px 18px rgba(15,23,42,.08))`
              : "var(--node-shadow, 0 6px 18px rgba(58,48,24,.08))",
        color: INK,
        fontFamily: "var(--sans, system-ui, sans-serif)",
        transition: "box-shadow .16s ease, border-color .16s ease",
        ...(managementRing ? ({ "--management-ring": managementRing } as CSSProperties) : {}),
      }}
    >
      {isSelected && !isPreviewMode && (
        <NodeSelectionRing shape={shape} borderRadius={borderRadius} editingAppearance={editingAppearance} accentColor={managementRing} />
      )}
      <NodeResizer
        isVisible={showResizer}
        minWidth={isCircle ? 120 : isEllipse ? 160 : isCompact ? 168 : isMediaFrame ? MEDIA_NODE_MIN_W : 240}
        minHeight={isCircle ? 120 : isEllipse ? 80 : isCompact ? 60 : isMediaFrame ? MEDIA_NODE_MIN_H : 124}
        color="var(--theme-accent, var(--accent))"
        handleStyle={{ width: 8, height: 8, borderRadius: 999 }}
        lineStyle={{ borderColor: "transparent" }}
        onResizeEnd={(_, params) =>
          data.onResizeNode?.(String(data.uid), { width: params.width, height: params.height, x: params.x, y: params.y })
        }
      />

      {compiledGeometry && (
        <NodeGeometrySurface
          geometry={compiledGeometry}
          renderPass={renderPass}
          runState={data.runState}
          selected={isSelected}
          isBypassed={isBypassed}
          isMuted={isMuted}
          editingAppearance={editingAppearance}
          accentColor={data.accentColor || color}
          surfaceColor={data.surfaceColor}
          showCoordinates={Boolean(data.showGeometryCoordinates)}
          hoveredStagePart={data.hoveredStagePart}
        />
      )}

      <NodeCardHandles
        data={data} isManagementNode={isManagementNode} managementRing={managementRing}
        showManagementSurface={showManagementSurface} connectMode={connectMode} handles={handles}
        compiledSockets={compiledGeometry?.sockets} compiledRails={compiledGeometry?.rails}
        onScrollRailStep={onScrollRailStep} onTogglePortGroup={onTogglePortGroup}
        sideSpec={sideSpec} chamberBus={chamberBus} isCollapsed={isCollapsed}
        showPortLabels={showPortLabels} hoveredHandle={hoveredHandle} setHoveredHandle={setHoveredHandle} locale={locale}
      />

      <NodeEditAppearanceBanner data={data} editingAppearance={editingAppearance} locale={locale} />

      <NodeQuickbar
        data={data}
        quickbarItems={quickbarItems}
        quickbarVisible={quickbarVisible}
        quickbarFlippedBottom={quickbarFlippedBottom}
        chamberBus={chamberBus}
        locale={locale}
        resolveQuickbarHandler={resolveQuickbarHandler}
      />

      <div
        className="calcite-node-clip"
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          ...(compiledGeometry
            ? {
                borderRadius: 0,
                clipPath: `path('${compiledGeometry.clipPath}')`,
              }
            : {
                borderRadius: computeInnerBorderRadius(resolvedBorderRadius, 1.5),
              }),
        }}
      >
        {data.runState === "running" && (
          <div className="calcite-node-progress-bar" data-testid={`node-progress-${data.uid}`} aria-hidden="true" />
        )}
        {chamberBus ? (
          <ChamberBusView
            data={data}
            chamberBus={chamberBus}
            borderRadius={borderRadius}
            handles={handles}
            locale={locale}
          />
        ) : isCompact ? (
          <CompactPillView
            data={data}
            nodeClass={nodeClass}
            color={color}
            classBadge={classBadge}
            isBypassed={isBypassed}
            tone={tone}
            localizedStatusLabel={localizedStatusLabel}
            nodeErrorSnippet={nodeErrorSnippet}
            nodeErrorTitle={nodeErrorTitle}
            locale={locale}
          />
        ) : (
          <>
            <div
              style={
                geoBandInsets.headerLeft || geoBandInsets.headerRight || topRailInset || (isCollapsed && bottomRailInset)
                  ? {
                      paddingLeft: geoBandInsets.headerLeft,
                      paddingRight: geoBandInsets.headerRight,
                      paddingTop: topRailInset,
                      paddingBottom: isCollapsed ? bottomRailInset : 0,
                      minWidth: 0,
                    }
                  : undefined
              }
            >
              <NodeCardHeaderBar
                data={data}
                nodeClass={nodeClass}
                locale={locale}
                color={color}
                tone={tone}
                diff={diff}
                localizedStatusLabel={localizedStatusLabel}
                isCollapsed={isCollapsed}
                isBypassed={isBypassed}
                isManagementNode={isManagementNode}
                isWebSource={isWebSource}
                isMediaFrame={isMediaFrame}
                attachmentCount={attachments.length}
                isBrowserOperator={isBrowserOperator}
                isDesktopOperator={isDesktopOperator}
                isChamber={isChamber}
                classBadge={classBadge}
                showSection={showSection}
              />
            </div>
            {!isCollapsed && isMediaFrame ? (
              <MediaFrameView
                data={data}
                nodeClass={nodeClass}
                locale={locale}
                borderRadius={borderRadius}
                isBypassed={isBypassed}
                isCollapsed={isCollapsed}
                boardPreviewUrl={boardPreviewUrl}
                attachments={attachments}
                mediaLoadError={mediaLoadError}
                setMediaLoadError={setMediaLoadError}
                videoPoster={videoPoster}
                setVideoPoster={setVideoPoster}
                setNaturalDims={setNaturalDims}
                mediaRotation={mediaRotation}
                autoFittedUrlRef={autoFittedUrlRef}
                nodeErrorSnippet={nodeErrorSnippet}
                nodeErrorTitle={nodeErrorTitle}
                hasVisibleExposedControls={hasVisibleExposedControls}
                visibleExposedControls={visibleExposedControls}
                canEditExposedControls={canEditExposedControls}
                recordMediaPointerDown={recordMediaPointerDown}
                wasMediaPointerDrag={wasMediaPointerDrag}
              />
            ) : !isCollapsed && (
              <>
                {isManagementNode && (
                  <ManagementNodeBody
                    data={data}
                    nodeClass={nodeClass}
                    locale={locale}
                    isAssistantAuthority={isAssistantAuthority}
                    isCommanderAuthority={isCommanderAuthority}
                    authorityTint={authorityTint}
                    managementRing={managementRing}
                    managementBusy={managementBusy}
                    managementWorkStatus={managementWorkStatus}
                    managementDetailRaw={managementDetailRaw}
                  />
                )}
                {isCollectionNode && (
                  <CollectionNodeBody
                    data={data}
                    locale={locale}
                    color={color}
                    {...collectionMeta}
                    openCollectionEditor={openCollectionEditor}
                    handleCollectionItemMouseDown={handleCollectionItemMouseDown}
                    resetCollectionItemDraggable={resetCollectionItemDraggable}
                    startCollectionItemDrag={startCollectionItemDragEvent}
                    wasMediaPointerDrag={wasMediaPointerDrag}
                  />
                )}
                <div
                  className={compiledGeometry ? "calcite-v2-body-scroll" : undefined}
                  onWheel={
                    compiledGeometry
                      ? (e) => {
                          const el = e.currentTarget;
                          if (el.scrollHeight > el.clientHeight + 1) {
                            e.stopPropagation();
                          }
                        }
                      : undefined
                  }
                  style={{
                    display: isManagementNode || isCollectionNode ? "none" : "flex",
                    paddingTop: nodeClass === "bundle_ops" ? 2 : 4,
                    paddingRight: (nodeClass === "bundle_ops" ? 11 : 12) + geoBandInsets.bodyRight,
                    paddingBottom: (nodeClass === "bundle_ops" ? 8 : 9) + geoBandInsets.bodyBottom + bottomRailInset,
                    paddingLeft: (nodeClass === "bundle_ops" ? 11 : 12) + geoBandInsets.bodyLeft,
                    flex: compiledGeometry ? "1 1 0" : "1 0 auto",
                    minHeight: 0,
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  {data.runState === "running" && data.interactionStore && (
                    <NodeLivePeekStrip store={data.interactionStore} nodeUid={String(data.uid)} runState={data.runState} locale={locale} />
                  )}
                  {isChamber && showSection("innerCount") && <ChamberChipBar data={data} locale={locale} />}
                  {nodeClass === "media_image" && (
                    <MediaImageCardBody
                      data={data}
                      locale={locale}
                      displayAttachments={displayAttachments}
                      fullText={fullText}
                      mediaLoadError={mediaLoadError}
                      setMediaLoadError={setMediaLoadError}
                      canInlineEdit={canInlineEdit}
                      showSection={showSection}
                      patchConfigInline={patchConfigInline}
                      recordMediaPointerDown={recordMediaPointerDown}
                      wasMediaPointerDrag={wasMediaPointerDrag}
                    />
                  )}
                  {nodeClass === "media_video" && (
                    <MediaVideoCardBody
                      data={data}
                      locale={locale}
                      displayAttachments={displayAttachments}
                      fullText={fullText}
                      mediaLoadError={mediaLoadError}
                      setMediaLoadError={setMediaLoadError}
                      canInlineEdit={canInlineEdit}
                      showSection={showSection}
                      patchConfigInline={patchConfigInline}
                      recordMediaPointerDown={recordMediaPointerDown}
                      wasMediaPointerDrag={wasMediaPointerDrag}
                    />
                  )}
                  <SpecialistControlSections
                    data={data}
                    nodeClass={nodeClass}
                    locale={locale}
                    handles={handles}
                    fullText={fullText}
                    showSection={showSection}
                    badgeSurface={badgeSurface}
                    badgeInk={badgeInk}
                    badgeBorderBase={badgeBorderBase}
                    isBrowserOperator={isBrowserOperator}
                    isDesktopOperator={isDesktopOperator}
                    resolveMarkdownImageSrc={resolveMarkdownImageSrc}
                    openMarkdownImage={openMarkdownImage}
                  />
                  <DeliveryAndPreviewSections
                    data={data}
                    nodeClass={nodeClass}
                    locale={locale}
                    color={color}
                    isMediaFrame={isMediaFrame}
                    isWebSource={isWebSource}
                    isCollapsed={isCollapsed}
                    isChamber={isChamber}
                    canInlineEdit={canInlineEdit}
                    canEditExposedControls={canEditExposedControls}
                    hasVisibleExposedControls={hasVisibleExposedControls}
                    visibleExposedControls={visibleExposedControls}
                    hasExplicitCardSections={hasExplicitCardSections}
                    showSection={showSection}
                    badgeSurface={badgeSurface}
                    badgeInk={badgeInk}
                    badgeBorderBase={badgeBorderBase}
                    attachments={attachments}
                    displayAttachments={displayAttachments}
                    boardPreviewUrl={boardPreviewUrl}
                    fullText={fullText}
                    rawNodeError={rawNodeError}
                    nodeErrorSnippet={nodeErrorSnippet}
                    nodeErrorTitle={nodeErrorTitle}
                    scriptErrorDetail={scriptErrorDetail}
                    mediaLoadError={mediaLoadError}
                    setMediaLoadError={setMediaLoadError}
                    mediaRotation={mediaRotation}
                    patchConfigInline={patchConfigInline}
                    resolveMarkdownImageSrc={resolveMarkdownImageSrc}
                    openMarkdownImage={openMarkdownImage}
                    recordMediaPointerDown={recordMediaPointerDown}
                    wasMediaPointerDrag={wasMediaPointerDrag}
                    bodySummaryText={fullText}
                    showGenericSummary={true}
                    inputPortCount={handles.targets.length}
                    outputPortCount={handles.sources.length}
                  />
                </div>
                {nodeClass === "gate" && <div className="calcite-gate-hazard-bar bottom" aria-hidden="true" />}
                {nodeClass === "media_video" && <div className="calcite-film-sprockets bottom" aria-hidden="true" />}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
});
