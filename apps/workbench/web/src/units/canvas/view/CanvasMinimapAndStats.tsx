/**
 * U04 Layer 6 · GPU zoom controller, relay peek overlay, GovernanceOverlay, pluggable CanvasOverlaySlot, commander scopes & MiniMap.
 */
import { Suspense, lazy, memo, useMemo, type RefObject } from "react";
import { MiniMap, ViewportPortal, useViewport } from "@xyflow/react";
import { CanvasBackdrop } from "../../../components/canvas/CanvasBackdrop.tsx";

const GovernanceOverlay = lazy(() =>
  import("../../../components/GovernanceOverlay.tsx").then((m) => ({ default: m.GovernanceOverlay })),
);
import { shouldRenderBuiltCommanderScopes } from "../../../lib/governance-wiring.ts";
import { isDarkTheme } from "../../../lib/theme-prefs.ts";
import { hexToRgba } from "../interaction/canvas-selection.ts";
import { CanvasOverlaySlot, type CanvasOverlayContribution, type CanvasOverlayNodeRect } from "../overlays/CanvasOverlaySlot.tsx";
import { CanvasGpuZoomController, RelayPeekOverlay } from "./canvas-nodes-and-edges.tsx";
import { LINE, MINIMAP_STYLE, miniMapNodeColor, type CanvasNode, type FlowCanvasProps, type RelayPeekArcItem } from "./canvas-types.ts";

export interface CanvasMinimapAndStatsProps {
  canvasRef: RefObject<HTMLDivElement | null>;
  relayPeekArcs: RelayPeekArcItem[];
  props: FlowCanvasProps;
  topology: FlowCanvasProps["topology"];
  layoutNodes: FlowCanvasProps["layoutStore"] extends { getSnapshot: () => infer S } ? (S extends { nodes: infer N } ? N : never) : never;
  prefabs: FlowCanvasProps["prefabs"];
  theme: ReturnType<typeof import("../../../lib/theme-prefs.ts").useThemePrefs>;
  builtScopes: ReturnType<typeof import("../../../lib/flow-graph.ts").buildFlowGraph>["scopes"];
  nodes: CanvasNode[];
  inChamber: boolean;
}

const CanvasOverlayContributionsBridge = memo(function CanvasOverlayContributionsBridge({
  contributions,
  nodes,
  focusedNodeUid,
  inChamber,
}: {
  contributions: readonly CanvasOverlayContribution[];
  nodes: CanvasNode[];
  focusedNodeUid: string | null;
  inChamber: boolean;
}) {
  const viewport = useViewport();
  const overlayNodes = useMemo<CanvasOverlayNodeRect[]>(
    () =>
      nodes.map((n) => ({
        uid: n.id,
        x: n.position.x,
        y: n.position.y,
        width: typeof n.width === "number" ? n.width : typeof n.measured?.width === "number" ? n.measured.width : 192,
        height: typeof n.height === "number" ? n.height : typeof n.measured?.height === "number" ? n.measured.height : 104,
      })),
    [nodes],
  );
  return (
    <CanvasOverlaySlot
      contributions={contributions}
      context={{ viewport, nodes: overlayNodes, focusedNodeUid, inChamber }}
    />
  );
});

export const CanvasMinimapAndStats = memo(function CanvasMinimapAndStats({
  canvasRef,
  relayPeekArcs,
  props,
  topology,
  layoutNodes,
  prefabs,
  theme,
  builtScopes,
  nodes,
  inChamber,
}: CanvasMinimapAndStatsProps) {
  const built = { scopes: builtScopes };
  const layoutState = { nodes: layoutNodes };

  return (
    <>
        <CanvasGpuZoomController canvasRef={canvasRef} />
        {relayPeekArcs.length > 0 ? <RelayPeekOverlay arcs={relayPeekArcs} /> : null}
        {/* G22：治理叠加层必须在 ReactFlow 内渲染才能用 useViewport 跟随缩放/平移；
            pointer-events:none，绝不遮挡节点/边/端口的交互。 */}
        {props.governanceOverlay ? (
          <Suspense fallback={null}>
            <GovernanceOverlay
              topology={topology}
              layout={layoutState.nodes}
              prefabs={prefabs}
              showLegend
              focusedNodeUid={props.governanceFocusedNodeUid ?? null}
              liveCommanderStates={props.server.liveCommanderStates}
            />
          </Suspense>
        ) : null}
        <CanvasBackdrop
          backdrop={theme.backdrop}
          vignetteOpacity={theme.fx.canvasVignette}
          dark={isDarkTheme(theme)}
        />
        {shouldRenderBuiltCommanderScopes(props.governanceOverlay) && built.scopes?.map((scope) => {
          const pointsAttr = scope.points
            ?.map((point) => `${point.x - scope.x},${point.y - scope.y}`)
            .join(" ");
          return (
            <ViewportPortal key={scope.id}>
              {scope.points && pointsAttr ? (
                <svg
                  className="calcite-commander-scope"
                  data-testid={`commander-scope-${scope.commanderUid}`}
                  data-commander-id={scope.commanderId}
                  style={{
                    position: "absolute",
                    transform: `translate(${scope.x}px, ${scope.y}px)`,
                    width: scope.width,
                    height: scope.height,
                    overflow: "visible",
                    pointerEvents: "none",
                    zIndex: -1,
                  }}
                >
                  <polygon
                    points={pointsAttr}
                    fill={hexToRgba(scope.color, 0.055)}
                    stroke={hexToRgba(scope.color, 0.38)}
                    strokeWidth={1.5}
                    strokeDasharray="7 5"
                    strokeLinejoin="round"
                  />
                </svg>
              ) : (
                <div
                  className="calcite-commander-scope"
                  data-testid={`commander-scope-${scope.commanderUid}`}
                  data-commander-id={scope.commanderId}
                  style={{
                    position: "absolute",
                    transform: `translate(${scope.x}px, ${scope.y}px)`,
                    width: scope.width,
                    height: scope.height,
                    borderRadius: 28,
                    pointerEvents: "none",
                    zIndex: -1,
                    background: hexToRgba(scope.color, 0.055),
                    border: `1.5px dashed ${hexToRgba(scope.color, 0.38)}`,
                  }}
                />
              )}
            </ViewportPortal>
          );
        })}
        <MiniMap
          pannable
          zoomable
          position="bottom-right"
          style={MINIMAP_STYLE}
          maskColor={theme.colorScheme === "dark" ? "rgba(15, 23, 42, 0.65)" : "rgba(242, 239, 230, 0.62)"}
          nodeColor={miniMapNodeColor}
          nodeStrokeColor={LINE}
          nodeBorderRadius={6}
        />
      {props.overlayContributions && props.overlayContributions.length > 0 ? (
        <CanvasOverlayContributionsBridge
          contributions={props.overlayContributions}
          nodes={nodes}
          focusedNodeUid={props.governanceFocusedNodeUid ?? null}
          inChamber={inChamber}
        />
      ) : null}
    </>
  );
});
