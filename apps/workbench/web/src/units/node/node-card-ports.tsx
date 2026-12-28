/**
 * U03 Node card handles, management ring anchors, appearance-edit banner,
 * floating quickbar, and compact chevron/quickbar icons.
 */
import { Handle, Position } from "@xyflow/react";
import { useRef, type CSSProperties, type Dispatch, type SetStateAction } from "react";
import type { FlowHandleSpec, QuickbarActionId, QuickbarActionSpec } from "../../lib/flow-graph.ts";
import type { SocketEdgeSide } from "../../types.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { CalciteFlowNodeData } from "./node-card-types.ts";
import {
  collapsedPortHandleOffset,
  formatPortMetaTags,
  handleOffsetStyle,
} from "./node-card-helpers.ts";
import { localizeHandleDisplay, localizeQuickbarAction } from "./node-card-i18n.tsx";
import { INK, NODE_BG, tintBg, tintBorder, tintFg } from "./node-card-tokens.ts";
import type { CompiledSocketSlot } from "./geometry/grid-geometry-compiler.ts";
import type { CompiledRailDockTile, CompiledRailTrack } from "./geometry/welded-rail-geometry.ts";
import { SocketTypeLogo } from "./geometry/socket-type-icons.tsx";
import { NodeRailEmptySlots } from "./node-card-rail-empty-handles.tsx";

function socketSideToPosition(side: SocketEdgeSide): Position {
  if (side === "right") return Position.Right;
  if (side === "top") return Position.Top;
  if (side === "bottom") return Position.Bottom;
  return Position.Left;
}

export function QuickbarIcon({
  id,
  pinned,
  isChamberBus,
}: {
  id: QuickbarActionId;
  pinned?: boolean;
  isChamberBus?: boolean;
}) {
  if (id === "run") return <UiIcon name="play" size={14} />;
  if (id === "edit") return <UiIcon name="edit" size={14} />;
  if (id === "settings") return <UiIcon name={isChamberBus ? "plug" : "sliders"} size={14} />;
  if (id === "pin") return <UiIcon name={pinned ? "lock" : "pin"} size={14} />;
  if (id === "reset_session") return <UiIcon name="rotate-ccw" size={14} />;
  if (id === "session") return <UiIcon name="message" size={14} />;
  if (id === "spawn_child") return <UiIcon name="users" size={14} />;
  if (id === "spawn_worker") return <UiIcon name="robot" size={14} />;
  if (id === "mission_room") return <UiIcon name="layout" size={14} />;
  if (id === "connect") return <UiIcon name="link" size={14} />;
  if (id === "collection") return <UiIcon name="archive" size={14} />;
  if (id === "enter") return <UiIcon name="door-open" size={14} />;
  if (id === "annotate") return <UiIcon name="pen-tool" size={14} />;
  if (id === "fit_aspect") return <UiIcon name="maximize" size={14} />;
  if (id === "rotate") return <UiIcon name="refresh" size={14} />;
  return null;
}

export function NodeChevronIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{
        display: "block",
        transform: collapsed ? "rotate(-90deg)" : "rotate(0deg)",
        transition: "transform .14s ease",
      }}
    >
      <polyline points="4 6 8 10 12 6" />
    </svg>
  );
}

export interface NodeCardHandlesProps {
  readonly data: CalciteFlowNodeData;
  readonly isManagementNode: boolean;
  readonly managementRing?: string;
  readonly showManagementSurface: boolean;
  readonly connectMode: boolean;
  readonly handles: { targets: FlowHandleSpec[]; sources: FlowHandleSpec[] };
  readonly compiledSockets?: readonly CompiledSocketSlot[];
  readonly compiledRails?: readonly CompiledRailTrack[];
  readonly onScrollRailStep?: (direction: "in" | "out", delta: number) => void;
  readonly onTogglePortGroup?: (groupKey: string) => void;
  readonly sideSpec: { target: Position; source: Position; vertical: boolean };
  readonly chamberBus?: "in" | "out";
  readonly isCollapsed: boolean;
  readonly showPortLabels: boolean;
  readonly hoveredHandle: string | null;
  readonly setHoveredHandle: Dispatch<SetStateAction<string | null>>;
  readonly locale: LocaleId;
}

export function NodeCardHandles({
  data,
  isManagementNode,
  managementRing,
  showManagementSurface,
  connectMode,
  handles,
  compiledSockets,
  compiledRails,
  onScrollRailStep,
  onTogglePortGroup,
  sideSpec,
  chamberBus,
  isCollapsed,
  showPortLabels,
  hoveredHandle,
  setHoveredHandle,
  locale,
}: NodeCardHandlesProps) {
  const wheelAccumRef = useRef<{ in: number; out: number }>({ in: 0, out: 0 });
  const WHEEL_STEP_THRESHOLD = 36;
  const mgmtRing = managementRing ?? "var(--violet)";
  const compiledSocketMap = new Map<string, CompiledSocketSlot>();
  if (compiledSockets) {
    for (const slot of compiledSockets) {
      compiledSocketMap.set(`${slot.direction}:${slot.portId}`, slot);
    }
  }
  const railByDir = {
    in: compiledRails?.find((r) => r.direction === "in"),
    out: compiledRails?.find((r) => r.direction === "out"),
  };
  const railOverflowByDir = {
    in: Boolean(railByDir.in?.overflowing),
    out: Boolean(railByDir.out?.overflowing),
  };
  const makeRailWheelHandler = (direction: "in" | "out") => {
    const rail = railByDir[direction];
    if (!rail?.overflowing) return undefined;
    const isHorizontal = rail.side === "top" || rail.side === "bottom";
    return (e: { deltaX?: number; deltaY: number; stopPropagation(): void }) => {
      e.stopPropagation();
      const rawDelta =
        isHorizontal && Math.abs(e.deltaX ?? 0) > Math.abs(e.deltaY)
          ? (e.deltaX ?? 0)
          : e.deltaY;
      if (rawDelta === 0) return;
      if (
        wheelAccumRef.current[direction] !== 0 &&
        Math.sign(rawDelta) !== Math.sign(wheelAccumRef.current[direction])
      ) {
        wheelAccumRef.current[direction] = 0;
      }
      wheelAccumRef.current[direction] += rawDelta;
      if (Math.abs(wheelAccumRef.current[direction]) >= WHEEL_STEP_THRESHOLD) {
        const step = wheelAccumRef.current[direction] > 0 ? 1 : -1;
        wheelAccumRef.current[direction] = 0;
        onScrollRailStep?.(direction, step);
      }
    };
  };

  const renderDockTile = (tile: CompiledRailDockTile) => {
    const isEllipsis = tile.kind === "ellipsis-top" || tile.kind === "ellipsis-bottom";
    const isExpandedCat = tile.kind === "category-expanded";
    const tipTitle = isEllipsis
      ? `${pickLocale(locale, tile.label, tile.labelEn)}：${tile.portLabels.join("、")}`
      : `${pickLocale(locale, tile.label, tile.labelEn)} (${tile.count}) · ${pickLocale(locale, isExpandedCat ? "点击折叠" : "点击展开", isExpandedCat ? "Click to fold" : "Click to expand")}`;
    return (
      <button
        key={tile.id}
        type="button"
        className={`calcite-rail-dock-tile nodrag nopan nowheel${isEllipsis ? ` is-ellipsis ${tile.kind}` : ` is-category${isExpandedCat ? " is-expanded" : ""}`}`}
        data-testid={`calcite-rail-dock-${tile.id}`}
        data-dock-kind={tile.kind}
        data-dock-count={String(tile.count)}
        title={tipTitle}
        aria-label={tipTitle}
        onPointerDown={(e) => e.stopPropagation()}
        onWheel={makeRailWheelHandler(tile.direction)}
        onClick={(e) => {
          e.stopPropagation();
          if (isEllipsis && data.onRailDockClick) {
            data.onRailDockClick(tile.direction, {
              id: tile.id,
              kind: tile.kind,
              portIds: tile.portIds,
              portLabels: tile.portLabels,
              count: tile.count,
              x: tile.x,
              y: tile.y,
              size: tile.size,
            });
            return;
          }
          if (tile.kind === "ellipsis-top") onScrollRailStep?.(tile.direction, -1);
          else if (tile.kind === "ellipsis-bottom") onScrollRailStep?.(tile.direction, 1);
          else if (tile.groupKey) onTogglePortGroup?.(tile.groupKey);
        }}
        style={{
          left: tile.x,
          top: tile.y,
          width: tile.size,
          height: tile.size,
        }}
      >
        {isEllipsis ? (
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="calcite-dock-dots-svg">
            <circle cx="3" cy="7" r="1.4" fill="currentColor" />
            <circle cx="7" cy="7" r="1.4" fill="currentColor" />
            <circle cx="11" cy="7" r="1.4" fill="currentColor" />
          </svg>
        ) : (
          <SocketTypeLogo dataType={tile.dataType} size={12} />
        )}
        <span className="calcite-dock-count-badge">
          {isEllipsis ? `+${tile.count}` : tile.count}
        </span>
      </button>
    );
  };

  return (
    <>
      {/* Node v2.1：轨槽滚轮捕获层（外侧内缩 6px 不遮挡外边拖拉带） + 滚条微指示器 + 空槽位快捷加口 + 省略/分类槽 + 拖拽插入线 */}
      {!isManagementNode && compiledRails && compiledRails.length > 0 && compiledRails.map((rail) => {
        const isHoriz = rail.side === "top" || rail.side === "bottom";
        const inset = rail.overflowing ? 6 : 0;
        const zoneStyle: CSSProperties =
          rail.side === "left"
            ? { left: rail.x + inset, top: rail.y, width: Math.max(8, rail.width - inset), height: rail.height }
            : rail.side === "right"
              ? { left: rail.x, top: rail.y, width: Math.max(8, rail.width - inset), height: rail.height }
              : rail.side === "top"
                ? { left: rail.x, top: rail.y + inset, width: rail.width, height: Math.max(8, rail.height - inset) }
                : { left: rail.x, top: rail.y, width: rail.width, height: Math.max(8, rail.height - inset) };
        const thumbRatio = Math.max(20, Math.round((rail.visibleCapacity / Math.max(1, rail.totalItems)) * 100));
        const thumbPos = Math.round((rail.scrollOffset / Math.max(1, rail.maxScroll)) * (100 - thumbRatio));
        const isRailStageHover =
          data.hoveredStagePart?.kind === "rail" && data.hoveredStagePart.direction === rail.direction;
        return (
          <div key={`rail-ui-${rail.direction}-${rail.side}`}>
            <div
              className={`calcite-rail-wheel-zone nodrag nopan${rail.overflowing ? " nowheel is-scrollable" : ""}${isRailStageHover ? " is-stage-highlighted" : ""}`}
              data-testid={`calcite-rail-zone-${rail.direction}`}
              data-rail-side={rail.side}
              data-rail-overflow={rail.overflowing ? "true" : "false"}
              data-rail-scroll={String(rail.scrollOffset)}
              data-rail-max-scroll={String(rail.maxScroll)}
              style={zoneStyle}
              onWheel={makeRailWheelHandler(rail.direction)}
            />
            {rail.overflowing && (
              <div
                className="calcite-rail-indicator-host"
                aria-hidden="true"
                style={{ left: rail.x, top: rail.y, width: rail.width, height: rail.height }}
              >
                <div className="calcite-rail-scroll-indicator" data-rail-side={rail.side}>
                  <span
                    className="calcite-rail-scroll-thumb"
                    style={
                      isHoriz
                        ? { width: `${thumbRatio}%`, left: `${thumbPos}%` }
                        : { height: `${thumbRatio}%`, top: `${thumbPos}%` }
                    }
                  />
                </div>
              </div>
            )}
            <NodeRailEmptySlots
              rail={rail}
              data={data}
              locale={locale}
              onWheel={makeRailWheelHandler(rail.direction)}
            />
            {data.railInsertIndicator && data.railInsertIndicator.direction === rail.direction && (
              <div
                className={`calcite-rail-insert-bar ${isHoriz ? "is-horizontal" : "is-vertical"}`}
                data-testid={`calcite-rail-insert-bar-${rail.direction}`}
                aria-hidden="true"
                style={
                  isHoriz
                    ? {
                        left: data.railInsertIndicator.coordPx ?? rail.x + 6 + data.railInsertIndicator.slotIndex * rail.slotPitch - 2,
                        top: rail.y + 3,
                        width: 2,
                        height: Math.max(8, rail.height - 6),
                      }
                    : {
                        left: rail.x + 3,
                        top: data.railInsertIndicator.coordPx ?? rail.y + 6 + data.railInsertIndicator.slotIndex * rail.slotPitch - 2,
                        width: Math.max(8, rail.width - 6),
                        height: 2,
                      }
                }
              />
            )}
          </div>
        );
      })}
      {!isManagementNode && compiledRails && compiledRails.flatMap((rail) => rail.dockTiles).map(renderDockTile)}
      {isManagementNode &&
        data.managementAnchors?.map((anchor) => (
          <Handle
            key={anchor.id}
            id={anchor.id}
            type={anchor.kind === "in" ? "target" : "source"}
            position={Position.Top}
            className="calcite-port-handle calcite-mgmt-anchor"
            title={anchor.kind === "in" ? "关系接触点 · 接收" : "关系接触点 · 发出"}
            style={{
              position: "absolute",
              left: `${50 + 50 * Math.cos(anchor.angle)}%`,
              top: `${50 + 50 * Math.sin(anchor.angle)}%`,
              right: "auto",
              bottom: "auto",
              transform: "translate(-50%, -50%)",
              width: 12,
              height: 12,
              borderRadius: 999,
              background: NODE_BG,
              border: `2px solid ${mgmtRing}`,
              boxShadow: `0 0 0 2px color-mix(in srgb, ${mgmtRing} 13%, transparent)`,
              zIndex: 6,
            }}
          >
            <span aria-hidden="true" className="calcite-port-hit" />
          </Handle>
        ))}

      {showManagementSurface && (
        <Handle
          type="target"
          id="mgmt_surface_target"
          position={Position.Top}
          className="calcite-mgmt-surface-target"
          title="拖到球体表面建立关系"
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            transform: "none",
            borderRadius: "50%",
            background: `color-mix(in srgb, ${mgmtRing} 8%, transparent)`,
            border: `2px dashed color-mix(in srgb, ${mgmtRing} 53%, transparent)`,
            zIndex: 5,
          }}
        />
      )}

      {isManagementNode && connectMode && (
        <Handle
          type="source"
          id="mgmt_surface_source"
          position={Position.Top}
          className="calcite-mgmt-surface-source"
          title="从球体表面拉出双向关系线"
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            transform: "none",
            borderRadius: "50%",
            background: `color-mix(in srgb, ${mgmtRing} 6%, transparent)`,
            border: `2px dashed ${mgmtRing}`,
            cursor: "crosshair",
            zIndex: 5,
          }}
        />
      )}

      {!isManagementNode && handles.targets.map((handle, idx) => {
        const isStagePartHovered =
          data.hoveredStagePart?.kind === "port" &&
          data.hoveredStagePart.side === "in" &&
          data.hoveredStagePart.portId === handle.id;
        const showLabel = showPortLabels || hoveredHandle === `t:${handle.id}` || isStagePartHovered;
        const metaSuffix = formatPortMetaTags(handle, locale);
        const { fullLabel, cleanLabel } = localizeHandleDisplay(handle, locale);
        const compiledSlot = compiledSocketMap.get(`in:${handle.id}`);
        const effectivePosition = compiledSlot ? socketSideToPosition(compiledSlot.side) : sideSpec.target;
        let outBusTop = 57;
        if (chamberBus === "out" && !sideSpec.vertical) {
          for (let j = 0; j < idx; j++) {
            const prevId = handles.targets[j]?.id;
            const prevHasOut = Boolean(prevId && data.busPinOutputs?.[prevId]);
            outBusTop += prevHasOut ? 56 : 36;
          }
        }
        const positionStyle: CSSProperties = compiledSlot
          ? {
              left: `${compiledSlot.x}px`,
              top: `${compiledSlot.y}px`,
              right: "auto",
              bottom: "auto",
            }
          : chamberBus === "out" && !sideSpec.vertical
            ? {
                ...(sideSpec.target === Position.Left ? { left: -10 } : { right: -10 }),
                top: `${outBusTop}px`,
              }
            : handleOffsetStyle(
                sideSpec.target,
                isCollapsed ? collapsedPortHandleOffset(idx, handles.targets.length) : (handle.offsetY ?? 0),
              );
        const isPortSelected = data.selectedPort?.side === "in" && data.selectedPort.id === handle.id;
        const isHovered = hoveredHandle === `t:${handle.id}` || isStagePartHovered;
        const isDockedHidden = Boolean(compiledSlot?.dockedTo);
        const isRailSlot = Boolean(compiledSlot?.inRailSlot);
        const badgeOffset = isRailSlot ? 32 : 24;
        return (
          <Handle
            key={handle.id}
            id={handle.id}
            type="target"
            position={effectivePosition}
            title={isDockedHidden ? undefined : `${fullLabel}${metaSuffix}`}
            className={`calcite-port-handle calcite-port-target calcite-socket-box${compiledSlot ? " has-geo-coord" : ""}${isRailSlot ? " is-rail-slot" : ""}${isRailSlot && railOverflowByDir.in ? " nowheel" : ""}${isDockedHidden ? " is-docked-hidden" : ""}${handle.isParamSocket ? " is-param-socket" : ""}${isHovered ? " is-hovered" : ""}${isStagePartHovered ? " is-stage-highlighted" : ""}${isPortSelected ? " is-selected" : ""}`}
            data-testid={data.onSelectPort ? `pf-preview-port-in-${handle.id}` : undefined}
            data-port-role={handle.role ?? "required"}
            data-port-type={handle.dataType ?? "any"}
            data-port-param={handle.isParamSocket ? "true" : undefined}
            data-port-docked={compiledSlot?.dockedTo}
            data-port-delivery={handle.delivery}
            data-port-bundle={handle.bundleMode}
            onMouseEnter={() => {
              if (!isDockedHidden) {
                setHoveredHandle(`t:${handle.id}`);
                data.onHoverStagePart?.({ kind: "port", side: "in", portId: handle.id });
              }
            }}
            onMouseLeave={() => {
              setHoveredHandle((cur) => (cur === `t:${handle.id}` ? null : cur));
              if (!isDockedHidden) data.onHoverStagePart?.(null);
            }}
            onWheel={!isDockedHidden && isRailSlot ? makeRailWheelHandler("in") : undefined}
            onPointerDown={
              !isDockedHidden && data.onPortPointerDown
                ? (event) => {
                    data.onPortPointerDown?.("in", handle.id, event);
                  }
                : undefined
            }
            onClick={
              !isDockedHidden && data.onSelectPort
                ? (event) => {
                    event.stopPropagation();
                    data.onSelectPort?.("in", handle.id);
                  }
                : undefined
            }
            style={{
              width: 13,
              height: 13,
              cursor: isDockedHidden ? "default" : data.onPortPointerDown ? "grab" : data.onSelectPort ? "pointer" : undefined,
              "--socket-color": handle.color,
              ...positionStyle,
            } as CSSProperties}
          >
            {!isDockedHidden && (
              <SocketTypeLogo
                dataType={handle.dataType}
                role={handle.role}
                portId={handle.id}
                isParamSocket={handle.isParamSocket}
                size={isCollapsed ? 9 : isRailSlot ? 13 : 11}
              />
            )}
            {/* 真实 DOM 命中热区：嵌槽块本体已达 26px，经典圆点维持 36px 命中盒。 */}
            {!isDockedHidden && <span aria-hidden="true" className="calcite-port-hit" />}
            {!isDockedHidden && showLabel && (
              <span
                className="calcite-port-badge"
                style={{
                  position: "absolute",
                  pointerEvents: "none",
                  whiteSpace: "nowrap",
                  fontSize: 9.5,
                  fontWeight: 600,
                  padding: "2px 6px",
                  borderRadius: 999,
                  background: "var(--surface-1)",
                  border: `1px solid ${tintBorder(handle.color, 55)}`,
                  color: INK,
                  boxShadow: "0 2px 8px rgba(23,23,26,.14)",
                  zIndex: isHovered ? 60 : 40,
                  ...(effectivePosition === Position.Left
                    ? { right: badgeOffset, top: "50%", transform: "translateY(-50%)" }
                    : effectivePosition === Position.Right
                      ? { left: badgeOffset, top: "50%", transform: "translateY(-50%)" }
                      : effectivePosition === Position.Top
                        ? { bottom: badgeOffset, left: "50%", transform: "translateX(-50%)" }
                        : { top: badgeOffset, left: "50%", transform: "translateX(-50%)" }),
                }}
              >
                {isHovered ? `${fullLabel}${metaSuffix}` : `${cleanLabel}${metaSuffix}`}
              </span>
            )}
          </Handle>
        );
      })}

      {!isManagementNode && handles.sources.map((handle, idx) => {
        const isStagePartHovered =
          data.hoveredStagePart?.kind === "port" &&
          data.hoveredStagePart.side === "out" &&
          data.hoveredStagePart.portId === handle.id;
        const showLabel = showPortLabels || hoveredHandle === `s:${handle.id}` || isStagePartHovered;
        const isSemanticFill = handle.role === "reject" || handle.role === "error" || handle.role === "route" || handle.role === "artifact";
        const metaSuffix = formatPortMetaTags(handle, locale);
        const { fullLabel, cleanLabel } = localizeHandleDisplay(handle, locale);
        const compiledSlot = compiledSocketMap.get(`out:${handle.id}`);
        const effectivePosition = compiledSlot ? socketSideToPosition(compiledSlot.side) : sideSpec.source;
        const positionStyle: CSSProperties = compiledSlot
          ? {
              left: `${compiledSlot.x}px`,
              top: `${compiledSlot.y}px`,
              right: "auto",
              bottom: "auto",
            }
          : chamberBus === "in" && !sideSpec.vertical
            ? {
                ...(sideSpec.source === Position.Right ? { right: -10 } : { left: -10 }),
                top: `${57 + idx * 36}px`,
              }
            : handleOffsetStyle(
                sideSpec.source,
                isCollapsed ? collapsedPortHandleOffset(idx, handles.sources.length) : (handle.offsetY ?? 0),
              );
        const isPortSelected = data.selectedPort?.side === "out" && data.selectedPort.id === handle.id;
        const isHovered = hoveredHandle === `s:${handle.id}` || isStagePartHovered;
        const isDockedHidden = Boolean(compiledSlot?.dockedTo);
        const isRailSlot = Boolean(compiledSlot?.inRailSlot);
        const badgeOffset = isRailSlot ? 32 : 24;
        return (
          <Handle
            key={handle.id}
            id={handle.id}
            type="source"
            position={effectivePosition}
            title={isDockedHidden ? undefined : `${fullLabel}${metaSuffix}`}
            className={`calcite-port-handle calcite-port-source calcite-socket-box${compiledSlot ? " has-geo-coord" : ""}${isRailSlot ? " is-rail-slot" : ""}${isRailSlot && railOverflowByDir.out ? " nowheel" : ""}${isDockedHidden ? " is-docked-hidden" : ""}${isSemanticFill ? " is-semantic-fill" : ""}${isHovered ? " is-hovered" : ""}${isStagePartHovered ? " is-stage-highlighted" : ""}${isPortSelected ? " is-selected" : ""}`}
            data-testid={data.onSelectPort ? `pf-preview-port-out-${handle.id}` : undefined}
            data-port-role={handle.role ?? "normal"}
            data-port-type={handle.dataType ?? "any"}
            data-port-docked={compiledSlot?.dockedTo}
            data-port-delivery={handle.delivery}
            data-port-bundle={handle.bundleMode}
            onMouseEnter={() => {
              if (!isDockedHidden) {
                setHoveredHandle(`s:${handle.id}`);
                data.onHoverStagePart?.({ kind: "port", side: "out", portId: handle.id });
              }
            }}
            onMouseLeave={() => {
              setHoveredHandle((cur) => (cur === `s:${handle.id}` ? null : cur));
              if (!isDockedHidden) data.onHoverStagePart?.(null);
            }}
            onWheel={!isDockedHidden && isRailSlot ? makeRailWheelHandler("out") : undefined}
            onPointerDown={
              !isDockedHidden && data.onPortPointerDown
                ? (event) => {
                    data.onPortPointerDown?.("out", handle.id, event);
                  }
                : undefined
            }
            onClick={
              !isDockedHidden && data.onSelectPort
                ? (event) => {
                    event.stopPropagation();
                    data.onSelectPort?.("out", handle.id);
                  }
                : undefined
            }
            style={{
              width: 13,
              height: 13,
              cursor: isDockedHidden ? "default" : data.onPortPointerDown ? "grab" : data.onSelectPort ? "pointer" : undefined,
              "--socket-color": handle.color,
              ...positionStyle,
            } as CSSProperties}
          >
            {!isDockedHidden && (
              <SocketTypeLogo
                dataType={handle.dataType}
                role={handle.role}
                portId={handle.id}
                size={isCollapsed ? 9 : isRailSlot ? 13 : 11}
              />
            )}
            {/* 真实 DOM 命中热区 */}
            {!isDockedHidden && <span aria-hidden="true" className="calcite-port-hit" />}
            {!isDockedHidden && showLabel && (
              <span
                className="calcite-port-badge"
                style={{
                  position: "absolute",
                  pointerEvents: "none",
                  whiteSpace: "nowrap",
                  fontSize: 9.5,
                  fontWeight: 600,
                  padding: "2px 6px",
                  borderRadius: 999,
                  background: "var(--surface-1)",
                  border: `1px solid ${tintBorder(handle.color, 55)}`,
                  color: INK,
                  boxShadow: "0 2px 8px rgba(23,23,26,.14)",
                  zIndex: isHovered ? 60 : 40,
                  ...(effectivePosition === Position.Right
                    ? { left: badgeOffset, top: "50%", transform: "translateY(-50%)" }
                    : effectivePosition === Position.Left
                      ? { right: badgeOffset, top: "50%", transform: "translateY(-50%)" }
                      : effectivePosition === Position.Bottom
                        ? { top: badgeOffset, left: "50%", transform: "translateX(-50%)" }
                        : { bottom: badgeOffset, left: "50%", transform: "translateX(-50%)" }),
                }}
              >
                {isHovered ? `${fullLabel}${metaSuffix}` : `${cleanLabel}${metaSuffix}`}
              </span>
            )}
          </Handle>
        );
      })}
    </>
  );
}

export interface NodeEditAppearanceBannerProps {
  readonly data: CalciteFlowNodeData;
  readonly editingAppearance: boolean;
  readonly locale: LocaleId;
}

export function NodeEditAppearanceBanner({ data, editingAppearance, locale }: NodeEditAppearanceBannerProps) {
  return (
    <>
      {/* Wave 13：进入右键「编辑节点外观与端口」模式时显示精巧退出条 */}
      {editingAppearance ? (
        <div
          className="nodrag nopan"
          data-testid={`flow-node-edit-banner-${data.uid}`}
          style={{
            position: "absolute",
            bottom: "100%",
            right: 0,
            width: "max-content",
            paddingBottom: 10,
            display: "flex",
            alignItems: "center",
            gap: 6,
            zIndex: 35,
          }}
        >
          <span
            style={{
              padding: "3px 8px",
              borderRadius: 7,
              background: tintBg("var(--yellow)", 16, "var(--surface-1)"),
              border: `1px solid ${tintBorder("var(--yellow)", 55)}`,
              color: tintFg("var(--warn-ink)", 36),
              fontSize: 9.5,
              fontWeight: 700,
              boxShadow: "0 3px 10px rgba(58,48,24,.12)",
              whiteSpace: "nowrap",
            }}
          >
            <UiIcon name="focus" size={10} /> {pickLocale(locale, "拖拽四角调大小", "Drag corners to resize")}
          </span>
          <button
            type="button"
            className="nodrag nopan"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              data.onExitAppearanceEdit?.();
            }}
            style={{
              padding: "3px 8px",
              borderRadius: 7,
              background: "var(--primary-bg, #17171A)",
              border: "1px solid var(--primary-bg, #17171A)",
              color: "var(--primary-fg, var(--surface-1))",
              fontSize: 9.5,
              fontWeight: 600,
              cursor: "pointer",
              boxShadow: "0 3px 10px rgba(58,48,24,.14)",
              whiteSpace: "nowrap",
            }}
          >
            {pickLocale(locale, "完成", "Done")}
          </button>
        </div>
      ) : null}
    </>
  );
}

export interface NodeQuickbarProps {
  readonly data: CalciteFlowNodeData;
  readonly quickbarItems: QuickbarActionSpec[];
  readonly quickbarVisible: boolean;
  readonly quickbarFlippedBottom: boolean;
  readonly chamberBus?: "in" | "out";
  readonly locale: LocaleId;
  readonly resolveQuickbarHandler: (id: QuickbarActionId) => (() => void) | undefined;
}

export function NodeQuickbar({
  data,
  quickbarItems,
  quickbarVisible,
  quickbarFlippedBottom,
  chamberBus,
  locale,
  resolveQuickbarHandler,
}: NodeQuickbarProps) {
  return (
      <div
        className={`flow-node-quickbar${quickbarFlippedBottom ? " quickbar-flipped-bottom" : ""}`}
        data-testid={`flow-node-quickbar-${data.uid}`}
        data-quickbar-placement={quickbarFlippedBottom ? "bottom" : "top"}
        aria-hidden={!quickbarVisible}
        style={{
          position: "absolute",
          ...(quickbarFlippedBottom
            ? { top: "100%", paddingTop: 10 }
            : { bottom: "100%", paddingBottom: 10 }),
          right: 0,
          width: "max-content",
          display: "flex",
          justifyContent: "flex-end",
          gap: 4,
          opacity: quickbarVisible ? 1 : 0,
          pointerEvents: quickbarVisible ? "auto" : "none",
          transition: "opacity .14s ease",
          zIndex: 30,
        }}
      >
        {quickbarItems.map((item) => {
          const action = resolveQuickbarHandler(item.id);
          const isPinnedBtn = item.id === "pin" && Boolean(data.pinned);
          const localizedAction = localizeQuickbarAction(item, locale);
          return (
            <button
              key={item.id}
              type="button"
              className={`nodrag nopan calcite-quickbar-icon-btn${item.primary ? " is-primary" : ""}${isPinnedBtn ? " is-pinned" : ""}`}
              data-testid={`quickbar-btn-${item.id}`}
              data-quickbar-action={item.id}
              disabled={!action}
              title={localizedAction.title}
              aria-label={localizedAction.label}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                action?.();
              }}
            >
              <QuickbarIcon id={item.id} pinned={data.pinned} isChamberBus={Boolean(chamberBus)} />
            </button>
          );
        })}
      </div>
  );
}
