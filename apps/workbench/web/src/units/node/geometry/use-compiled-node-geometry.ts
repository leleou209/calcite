/**
 * Node v2 · 节点卡几何编译 Hook（将 NodeGeometryBlueprint + 实时槽位 + 轨槽滚轮/分类折叠状态编译为轮廓路径与安全区边距）。
 */
import { useCallback, useMemo, useState } from "react";
import type { FlowHandleSpec } from "../../../lib/flow-graph.ts";
import type { NodeGeometryBlueprint, NodeOrientation, NodeShapeMode, PortOverflowMode } from "../../../types.ts";
import { computeGeometryBandInsets, type GeometryBandInsets } from "../node-card-helpers.ts";
import { blueprintFromLegacyPresentation } from "./grid-geometry-presets.ts";
import { compileNodeGeometry, type CompiledNodeGeometry } from "./grid-geometry-compiler.ts";
import type { NodeRenderPass } from "./NodeGeometrySurface.tsx";

export interface UseCompiledNodeGeometryInput {
  readonly chamberBus?: "in" | "out";
  readonly isManagementNode: boolean;
  readonly geometry?: NodeGeometryBlueprint;
  readonly gridResizeDelta?: { cols?: number; rows?: number };
  readonly renderPass: NodeRenderPass;
  readonly shape: NodeShapeMode;
  readonly orientation: NodeOrientation;
  readonly isCollapsed: boolean;
  readonly fallbackW?: number;
  readonly fallbackH?: number;
  readonly fallbackBorderRadius?: number;
  readonly railScroll?: { in: number; out: number };
  readonly onChangeRailScroll?: (direction: "in" | "out", nextOffset: number) => void;
  readonly expandedPortGroups?: ReadonlySet<string>;
  readonly onTogglePortGroup?: (groupKey: string) => void;
  readonly overflowModeOverride?: PortOverflowMode;
  readonly handles: { targets: FlowHandleSpec[]; sources: FlowHandleSpec[] };
}

export interface UseCompiledNodeGeometryResult {
  readonly compiledGeometry: CompiledNodeGeometry | undefined;
  readonly geoBandInsets: GeometryBandInsets;
  readonly geoLayoutKey: string;
  readonly onScrollRailStep: (direction: "in" | "out", delta: number) => void;
  readonly onTogglePortGroup: (groupKey: string) => void;
}

export function useCompiledNodeGeometry({
  chamberBus,
  isManagementNode,
  geometry,
  gridResizeDelta,
  renderPass,
  shape,
  orientation,
  isCollapsed,
  fallbackW,
  fallbackH,
  fallbackBorderRadius,
  railScroll,
  onChangeRailScroll,
  expandedPortGroups,
  onTogglePortGroup,
  overflowModeOverride,
  handles,
}: UseCompiledNodeGeometryInput): UseCompiledNodeGeometryResult {
  const [localScroll, setLocalScroll] = useState<{ in: number; out: number }>({ in: 0, out: 0 });
  const [localExpanded, setLocalExpanded] = useState<ReadonlySet<string>>(() => new Set());

  const effectiveScroll = railScroll ?? localScroll;
  const effectiveExpanded = expandedPortGroups ?? localExpanded;
  const expandedKey = useMemo(
    () => (effectiveExpanded.size > 0 ? [...effectiveExpanded].sort().join(",") : ""),
    [effectiveExpanded],
  );

  const compiledGeometry = useMemo(() => {
    if (chamberBus || isManagementNode) return undefined;
    if (!geometry && renderPass !== "clay") return undefined;
    const blueprint =
      geometry ??
      blueprintFromLegacyPresentation({
        shape,
        w: fallbackW,
        h: fallbackH,
        borderRadius: fallbackBorderRadius,
      });
    return compileNodeGeometry(blueprint, {
      orientation,
      collapsed: isCollapsed,
      resizeDelta: gridResizeDelta,
      railScroll: effectiveScroll,
      expandedPortGroups: effectiveExpanded,
      overflowModeOverride,
      sockets: [
        ...handles.targets.map((h) => ({
          portId: h.id,
          direction: "in" as const,
          label: h.rawLabel ?? h.label,
          dataType: h.dataType,
          role: h.role,
          isParamSocket: h.isParamSocket,
        })),
        ...handles.sources.map((h) => ({
          portId: h.id,
          direction: "out" as const,
          label: h.rawLabel ?? h.label,
          dataType: h.dataType,
          role: h.role,
        })),
      ],
    });
  }, [
    chamberBus,
    isManagementNode,
    geometry,
    gridResizeDelta,
    renderPass,
    shape,
    orientation,
    isCollapsed,
    fallbackW,
    fallbackH,
    fallbackBorderRadius,
    effectiveScroll.in,
    effectiveScroll.out,
    expandedKey,
    overflowModeOverride,
    handles.targets,
    handles.sources,
  ]);

  const onScrollRailStep = useCallback(
    (direction: "in" | "out", delta: number) => {
      const rail = compiledGeometry?.rails?.find((r) => r.direction === direction);
      const maxScroll = rail?.maxScroll ?? 0;
      const cur = effectiveScroll[direction] ?? 0;
      const next = Math.max(0, Math.min(maxScroll, cur + delta));
      if (next === cur) return;
      if (onChangeRailScroll) {
        onChangeRailScroll(direction, next);
      } else {
        setLocalScroll((prev) => ({ ...prev, [direction]: next }));
      }
    },
    [compiledGeometry?.rails, effectiveScroll, onChangeRailScroll],
  );

  const handleTogglePortGroup = useCallback(
    (groupKey: string) => {
      const dir: "in" | "out" = groupKey.startsWith("out:") ? "out" : "in";
      const rail = compiledGeometry?.rails?.find((r) => r.direction === dir);
      if (rail && !rail.overflowing && (effectiveScroll[dir] ?? 0) > 0) {
        if (onChangeRailScroll) onChangeRailScroll(dir, 0);
        else setLocalScroll((prev) => ({ ...prev, [dir]: 0 }));
      }
      if (onTogglePortGroup) {
        onTogglePortGroup(groupKey);
      } else {
        setLocalExpanded((prev) => {
          const next = new Set(prev);
          if (next.has(groupKey)) next.delete(groupKey);
          else next.add(groupKey);
          return next;
        });
      }
    },
    [compiledGeometry?.rails, effectiveScroll, onChangeRailScroll, onTogglePortGroup],
  );

  const geoBandInsets = useMemo(() => {
    if (compiledGeometry?.weldedBody) {
      const wb = compiledGeometry.weldedBody;
      const leftGap = wb.leftRailWidth > 0 ? wb.railGap : 0;
      const rightGap = wb.rightRailWidth > 0 ? wb.railGap : 0;
      return {
        headerLeft: wb.leftRailWidth + leftGap,
        headerRight: wb.rightRailWidth + rightGap,
        bodyLeft: wb.leftRailWidth + leftGap,
        bodyRight: wb.rightRailWidth + rightGap,
        bodyBottom: 0,
      };
    }
    return computeGeometryBandInsets(isCollapsed ? undefined : compiledGeometry);
  }, [compiledGeometry, isCollapsed]);

  const geoLayoutKey = useMemo(
    () =>
      compiledGeometry
        ? `${compiledGeometry.width}x${compiledGeometry.height}:${compiledGeometry.sockets
            .map((s) => `${s.direction}:${s.portId}@${Math.round(s.x)},${Math.round(s.y)}${s.dockedTo ? `:${s.dockedTo}` : ""}`)
            .join(";")}|empty:${(compiledGeometry.rails ?? []).map((r) => `${r.direction}:${r.emptySlots.length}`).join(",")}`
        : "",
    [compiledGeometry],
  );

  return {
    compiledGeometry,
    geoBandInsets,
    geoLayoutKey,
    onScrollRailStep,
    onTogglePortGroup: handleTogglePortGroup,
  };
}
