/**
 * Node v2 · 形状无关的双通道渲染外表面（Clay 白模通道 × Shaded 最终材质与 6 态着色器通道）。
 *
 * 支持：
 * - `bridged`（默认）：独立圆角主卡 + 独立圆角轨槽舱 + 6px 结构桥接与微总线针脚；
 * - `welded`：一体焊接凸肩轮廓 + 共享 `<clipPath>` + 4px 隔墙内阴影；
 * - `grid` / `polygon`：自由方格与顶点多边形。
 *
 * 所有视觉颜色均通过语义 CSS 变量驱动，零硬编码色值（严格遵守 AG-02）。
 */
import { useId, type CSSProperties } from "react";
import type { FlowRunState } from "../../../lib/flow-graph.ts";
import type { StageHoveredPart } from "../../canvas/model/flow-graph-types.ts";
import type { CompiledNodeGeometry } from "./grid-geometry-compiler.ts";
import type { CompiledRailTrack } from "./welded-rail-geometry.ts";

export type NodeRenderPass = "shaded" | "clay";

export interface NodeGeometrySurfaceProps {
  readonly geometry: CompiledNodeGeometry;
  readonly renderPass: NodeRenderPass;
  readonly runState: FlowRunState;
  readonly selected: boolean;
  readonly isBypassed: boolean;
  readonly isMuted: boolean;
  readonly editingAppearance: boolean;
  readonly accentColor?: string;
  readonly surfaceColor?: string;
  readonly showCoordinates?: boolean;
  readonly hoveredStagePart?: StageHoveredPart;
}

function railPodOutlineFor(
  rail: CompiledRailTrack,
  wb: NonNullable<CompiledNodeGeometry["weldedBody"]>,
): string | undefined {
  if (rail.side === "left") return wb.leftRailOutlinePath;
  if (rail.side === "right") return wb.rightRailOutlinePath;
  if (rail.side === "top") return wb.topRailOutlinePath;
  return wb.bottomRailOutlinePath;
}

export function NodeGeometrySurface({
  geometry,
  renderPass,
  runState,
  selected,
  isBypassed,
  isMuted,
  editingAppearance,
  accentColor,
  surfaceColor,
  showCoordinates = false,
  hoveredStagePart = null,
}: NodeGeometrySurfaceProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const patternId = `calcite-elastic-hatch-${uid}`;
  const polyGridPatternId = `calcite-poly-grid-${uid}`;
  const polyClipId = `calcite-poly-clip-${uid}`;
  const bodyClipId = `calcite-body-clip-${uid}`;
  const seamShadowL = `calcite-seam-shadow-l-${uid}`;
  const seamShadowR = `calcite-seam-shadow-r-${uid}`;
  const seamShadowT = `calcite-seam-shadow-t-${uid}`;
  const seamShadowB = `calcite-seam-shadow-b-${uid}`;

  const isClay = renderPass === "clay";
  const wb = geometry.weldedBody;
  const isBridged = geometry.mode === "welded" && wb?.railStyle === "bridged";
  const stateClass =
    runState === "running"
      ? "state-running"
      : runState === "sustained"
        ? "state-sustained"
        : runState === "waiting"
        ? "state-waiting"
        : runState === "complete"
          ? "state-complete"
          : runState === "failed"
            ? "state-failed"
            : selected
              ? "state-selected"
              : editingAppearance
                ? "state-editing"
                : "state-idle";

  const svgStyle = {
    width: geometry.width,
    height: geometry.height,
    ...(accentColor ? { "--geo-accent": accentColor } : {}),
    ...(surfaceColor ? { "--geo-surface": surfaceColor } : {}),
  } as CSSProperties;

  const mainOutlinePath = isBridged && wb ? wb.bodyOutlinePath : geometry.outlinePath;

  const highlightedEdges =
    hoveredStagePart?.kind === "edge"
      ? geometry.edges.filter(
          (e) =>
            (hoveredStagePart.edgeIndex !== undefined && e.index === hoveredStagePart.edgeIndex) ||
            (hoveredStagePart.role !== undefined && e.role === hoveredStagePart.role),
        )
      : hoveredStagePart?.kind === "shoulder"
        ? geometry.edges.filter((e) =>
            hoveredStagePart.side
              ? e.role === `shoulder-${hoveredStagePart.side}`
              : e.role === "shoulder-left" || e.role === "shoulder-right",
          )
        : [];
  const highlightedVertex =
    hoveredStagePart?.kind === "vertex"
      ? geometry.vertices.find((v) => v.index === hoveredStagePart.vertexIndex)
      : undefined;

  return (
    <svg
      className={`calcite-node-geo-svg pass-${renderPass} ${stateClass}${isBridged ? " is-bridged-rails" : ""}${selected ? " is-selected" : ""}${isBypassed ? " is-bypassed" : ""}${isMuted ? " is-muted" : ""}`}
      data-testid="node-geometry-surface"
      data-render-pass={renderPass}
      data-rail-style={wb?.railStyle}
      data-geo-cols={geometry.cols}
      data-geo-rows={geometry.rows}
      viewBox={`0 0 ${geometry.width} ${geometry.height}`}
      width={geometry.width}
      height={geometry.height}
      aria-hidden="true"
      style={svgStyle}
    >
      <defs>
        <clipPath id={polyClipId}>
          <path d={geometry.outlinePath} />
        </clipPath>
        {isBridged && wb && (
          <clipPath id={bodyClipId}>
            <path d={wb.bodyOutlinePath} />
          </clipPath>
        )}
        {!isBridged && geometry.rails && geometry.rails.length > 0 && (
          <>
            <linearGradient id={seamShadowL} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" className="calcite-geo-rail-shadow-stop" stopOpacity={0} />
              <stop offset="100%" className="calcite-geo-rail-shadow-stop" stopOpacity={0.14} />
            </linearGradient>
            <linearGradient id={seamShadowR} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" className="calcite-geo-rail-shadow-stop" stopOpacity={0.14} />
              <stop offset="100%" className="calcite-geo-rail-shadow-stop" stopOpacity={0} />
            </linearGradient>
            <linearGradient id={seamShadowT} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" className="calcite-geo-rail-shadow-stop" stopOpacity={0} />
              <stop offset="100%" className="calcite-geo-rail-shadow-stop" stopOpacity={0.14} />
            </linearGradient>
            <linearGradient id={seamShadowB} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" className="calcite-geo-rail-shadow-stop" stopOpacity={0.14} />
              <stop offset="100%" className="calcite-geo-rail-shadow-stop" stopOpacity={0} />
            </linearGradient>
          </>
        )}
        {isClay && (
          <>
            <pattern id={patternId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="6" className="calcite-geo-elastic-line" />
            </pattern>
            <pattern
              id={polyGridPatternId}
              width={geometry.cellSize}
              height={geometry.cellSize}
              patternUnits="userSpaceOnUse"
            >
              <path
                d={`M ${geometry.cellSize} 0 L 0 0 0 ${geometry.cellSize}`}
                fill="none"
                className="calcite-geo-poly-grid-line"
              />
            </pattern>
          </>
        )}
      </defs>

      {/* 0. 分离桥接模式：6px 间隙内的结构耦合支架 + 端口微总线针脚 */}
      {isBridged && wb && wb.bridges.length > 0 && (
        <g className="calcite-geo-bridges-layer">
          {wb.bridges.map((cue, idx) => {
            const isHorizGap = cue.side === "left" || cue.side === "right";
            if (cue.kind === "brace") {
              const isRailHover =
                hoveredStagePart?.kind === "rail" && hoveredStagePart.direction === cue.direction;
              return (
                <g
                  key={`brace-${cue.side}-${idx}`}
                  className={`calcite-geo-bridge-brace-group${isRailHover ? " is-highlighted" : ""}`}
                >
                  {isHorizGap ? (
                    <>
                      <rect
                        x={Math.min(cue.x1, cue.x2) - 0.5}
                        y={cue.y1}
                        width={Math.abs(cue.x2 - cue.x1) + 1}
                        height={Math.max(4, cue.y2 - cue.y1)}
                        className="calcite-geo-bridge-brace"
                      />
                      <line x1={cue.x1} y1={cue.y1} x2={cue.x2} y2={cue.y1} className="calcite-geo-bridge-hairline" />
                      <line x1={cue.x1} y1={cue.y2} x2={cue.x2} y2={cue.y2} className="calcite-geo-bridge-hairline" />
                    </>
                  ) : (
                    <>
                      <rect
                        x={cue.x1}
                        y={Math.min(cue.y1, cue.y2) - 0.5}
                        width={Math.max(4, cue.x2 - cue.x1)}
                        height={Math.abs(cue.y2 - cue.y1) + 1}
                        className="calcite-geo-bridge-brace"
                      />
                      <line x1={cue.x1} y1={cue.y1} x2={cue.x1} y2={cue.y2} className="calcite-geo-bridge-hairline" />
                      <line x1={cue.x2} y1={cue.y1} x2={cue.x2} y2={cue.y2} className="calcite-geo-bridge-hairline" />
                    </>
                  )}
                </g>
              );
            }
            const isPinHighlighted =
              (hoveredStagePart?.kind === "port" &&
                cue.portId !== undefined &&
                hoveredStagePart.portId === cue.portId &&
                hoveredStagePart.side === cue.direction) ||
              (hoveredStagePart?.kind === "rail" && hoveredStagePart.direction === cue.direction);
            const pinStyle = cue.color ? ({ "--socket-color": cue.color } as CSSProperties) : undefined;
            return (
              <g
                key={`pin-${cue.side}-${cue.portId ?? idx}`}
                className={`calcite-geo-bridge-pin${isPinHighlighted ? " is-highlighted" : ""}`}
                data-port-type={cue.dataType ?? "any"}
                style={pinStyle}
              >
                <line x1={cue.x1} y1={cue.y1} x2={cue.x2} y2={cue.y2} className="calcite-geo-bridge-pin-line" />
                <circle cx={cue.x1} cy={cue.y1} r={1.35} className="calcite-geo-bridge-pin-pad" />
                <circle cx={cue.x2} cy={cue.y2} r={1.35} className="calcite-geo-bridge-pin-pad" />
              </g>
            );
          })}
        </g>
      )}

      {/* 1. 轮廓底色填充（Bridged 独立主卡 / Welded 一体轮廓 / Clay 工程灰白模） */}
      <path d={mainOutlinePath} className="calcite-geo-fill" />

      {/* 1.5 轨槽层：Bridged 独立圆角轨槽舱 OR Welded 共享 <clipPath> 内凹通道 + 4px 隔墙阴影 */}
      {geometry.rails && geometry.rails.length > 0 && isBridged && wb && (
        <g className="calcite-geo-rails-layer is-bridged-pods">
          {geometry.rails.map((rail) => {
            const podPath = railPodOutlineFor(rail, wb);
            const isRailHover =
              hoveredStagePart?.kind === "rail" && hoveredStagePart.direction === rail.direction;
            return (
              <g key={`rail-pod-${rail.direction}-${rail.side}`}>
                {podPath ? (
                  <path
                    d={podPath}
                    className={`calcite-geo-rail-pod${isRailHover ? " is-stage-highlighted" : ""}`}
                  />
                ) : (
                  <rect
                    x={rail.x}
                    y={rail.y}
                    width={rail.width}
                    height={rail.height}
                    rx={8}
                    className={`calcite-geo-rail-pod${isRailHover ? " is-stage-highlighted" : ""}`}
                  />
                )}
                {rail.emptySlots.map((slot, idx) => (
                  <g key={`empty-${rail.direction}-${idx}`}>
                    <rect
                      x={slot.x + 1}
                      y={slot.y + 1}
                      width={Math.max(4, slot.size - 2)}
                      height={Math.max(4, slot.size - 2)}
                      rx={5}
                      className="calcite-geo-empty-slot"
                    />
                    <circle
                      cx={slot.x + slot.size / 2}
                      cy={slot.y + slot.size / 2}
                      r={1.5}
                      className="calcite-geo-empty-slot-dot"
                    />
                  </g>
                ))}
              </g>
            );
          })}
        </g>
      )}

      {geometry.rails && geometry.rails.length > 0 && !isBridged && (
        <g className="calcite-geo-rails-layer" clipPath={`url(#${polyClipId})`}>
          {geometry.rails.map((rail) => {
            const isHorizRail = rail.side === "top" || rail.side === "bottom";
            const isRailHover =
              hoveredStagePart?.kind === "rail" && hoveredStagePart.direction === rail.direction;
            const seamY = rail.seamY ?? (rail.side === "top" ? rail.y + rail.height : rail.y);
            return (
              <g key={`rail-${rail.direction}-${rail.side}`}>
                <rect
                  x={rail.x}
                  y={rail.y}
                  width={rail.width}
                  height={rail.height}
                  className={`calcite-geo-rail-channel${isRailHover ? " is-stage-highlighted" : ""}`}
                />
                {!isHorizRail ? (
                  <rect
                    x={rail.side === "left" ? rail.seamX - 4 : rail.seamX}
                    y={rail.y}
                    width={4}
                    height={rail.height}
                    fill={`url(#${rail.side === "left" ? seamShadowL : seamShadowR})`}
                    className="calcite-geo-rail-seam-shadow"
                  />
                ) : (
                  <rect
                    x={rail.x}
                    y={rail.side === "top" ? seamY - 4 : seamY}
                    width={rail.width}
                    height={4}
                    fill={`url(#${rail.side === "top" ? seamShadowT : seamShadowB})`}
                    className="calcite-geo-rail-seam-shadow"
                  />
                )}
                {!isHorizRail ? (
                  <line
                    x1={rail.seamX}
                    y1={rail.seamY1}
                    x2={rail.seamX}
                    y2={rail.seamY2}
                    className="calcite-geo-rail-seam"
                  />
                ) : (
                  <line
                    x1={rail.seamX1 ?? rail.x}
                    y1={seamY}
                    x2={rail.seamX2 ?? rail.x + rail.width}
                    y2={seamY}
                    className="calcite-geo-rail-seam"
                  />
                )}
                {rail.emptySlots.map((slot, idx) => (
                  <g key={`empty-${rail.direction}-${idx}`}>
                    <rect
                      x={slot.x + 1}
                      y={slot.y + 1}
                      width={Math.max(4, slot.size - 2)}
                      height={Math.max(4, slot.size - 2)}
                      rx={5}
                      className="calcite-geo-empty-slot"
                    />
                    <circle
                      cx={slot.x + slot.size / 2}
                      cy={slot.y + slot.size / 2}
                      r={1.5}
                      className="calcite-geo-empty-slot-dot"
                    />
                  </g>
                ))}
              </g>
            );
          })}
        </g>
      )}

      {/* 2. 白模辅助层：网格、弹性带斜纹、对称轴、安全内容区与 CAD 工程尺寸线 */}
      {isClay && (
        <g className="calcite-geo-clay-overlay">
          {geometry.cells.length > 0 ? (
            geometry.cells.map((cell) => (
              <rect
                key={`${cell.col}-${cell.row}`}
                x={cell.x + 1}
                y={cell.y + 1}
                width={cell.size - 2}
                height={cell.size - 2}
                rx={3}
                className={`calcite-geo-cell role-${cell.role}${cell.chamfer ? " has-chamfer" : ""}`}
              />
            ))
          ) : (
            <rect
              x={0}
              y={0}
              width={geometry.width}
              height={geometry.height}
              fill={`url(#${polyGridPatternId})`}
              clipPath={`url(#${isBridged ? bodyClipId : polyClipId})`}
            />
          )}

          {geometry.cells.length > 0 &&
            geometry.elasticCols.map((col) => (
              <rect
                key={`ec-${col}`}
                x={col * geometry.cellSize}
                y={0}
                width={geometry.cellSize}
                height={geometry.height}
                fill={`url(#${patternId})`}
                clipPath={`url(#${polyClipId})`}
                className="calcite-geo-elastic-band"
              />
            ))}
          {geometry.cells.length > 0 &&
            geometry.elasticRows.map((row) => (
              <rect
                key={`er-${row}`}
                x={0}
                y={row * geometry.cellSize}
                width={geometry.width}
                height={geometry.cellSize}
                fill={`url(#${patternId})`}
                clipPath={`url(#${polyClipId})`}
                className="calcite-geo-elastic-band"
              />
            ))}

          {(geometry.symmetry === "horizontal" || geometry.symmetry === "both") && (
            <line
              x1={geometry.width / 2}
              y1={-6}
              x2={geometry.width / 2}
              y2={geometry.height + 6}
              className="calcite-geo-symmetry-axis"
            />
          )}
          {(geometry.symmetry === "vertical" || geometry.symmetry === "both") && (
            <line
              x1={-6}
              y1={geometry.height / 2}
              x2={geometry.width + 6}
              y2={geometry.height / 2}
              className="calcite-geo-symmetry-axis"
            />
          )}

          <rect
            x={geometry.safeContentRect.x}
            y={geometry.safeContentRect.y}
            width={geometry.safeContentRect.w}
            height={geometry.safeContentRect.h}
            rx={6}
            className="calcite-geo-safe-rect"
          />

          {showCoordinates && geometry.mode === "welded" && wb ? (
            <g className="calcite-geo-ruler is-cad-dims">
              {/* bodyW 顶部尺寸线 */}
              <line x1={wb.x} y1={-10} x2={wb.x + wb.width} y2={-10} className="calcite-geo-cad-line" />
              <line x1={wb.x} y1={-13} x2={wb.x} y2={-7} className="calcite-geo-cad-line" />
              <line x1={wb.x + wb.width} y1={-13} x2={wb.x + wb.width} y2={-7} className="calcite-geo-cad-line" />
              <text x={wb.x + wb.width / 2} y={-14} textAnchor="middle" className="calcite-geo-ruler-text">
                {Math.round(wb.width)}px
              </text>

              {/* totalH 右侧总高尺寸线 */}
              <line x1={geometry.width + 10} y1={0} x2={geometry.width + 10} y2={geometry.height} className="calcite-geo-cad-line" />
              <line x1={geometry.width + 7} y1={0} x2={geometry.width + 13} y2={0} className="calcite-geo-cad-line" />
              <line x1={geometry.width + 7} y1={geometry.height} x2={geometry.width + 13} y2={geometry.height} className="calcite-geo-cad-line" />
              <text x={geometry.width + 15} y={geometry.height / 2 + 3} textAnchor="start" className="calcite-geo-ruler-text">
                {Math.round(geometry.height)}px
              </text>

              {/* railW 底部轨槽宽刻度 */}
              {wb.leftRailWidth > 0 && (
                <>
                  <line x1={0} y1={geometry.height + 10} x2={wb.leftRailWidth} y2={geometry.height + 10} className="calcite-geo-cad-line" />
                  <line x1={0} y1={geometry.height + 7} x2={0} y2={geometry.height + 13} className="calcite-geo-cad-line" />
                  <line x1={wb.leftRailWidth} y1={geometry.height + 7} x2={wb.leftRailWidth} y2={geometry.height + 13} className="calcite-geo-cad-line" />
                  <text x={wb.leftRailWidth / 2} y={geometry.height + 21} textAnchor="middle" className="calcite-geo-ruler-text">
                    {Math.round(wb.leftRailWidth)}
                  </text>
                </>
              )}
              {wb.leftRailWidth === 0 && wb.rightRailWidth > 0 && (
                <>
                  <line
                    x1={geometry.width - wb.rightRailWidth}
                    y1={geometry.height + 10}
                    x2={geometry.width}
                    y2={geometry.height + 10}
                    className="calcite-geo-cad-line"
                  />
                  <line
                    x1={geometry.width - wb.rightRailWidth}
                    y1={geometry.height + 7}
                    x2={geometry.width - wb.rightRailWidth}
                    y2={geometry.height + 13}
                    className="calcite-geo-cad-line"
                  />
                  <line x1={geometry.width} y1={geometry.height + 7} x2={geometry.width} y2={geometry.height + 13} className="calcite-geo-cad-line" />
                  <text x={geometry.width - wb.rightRailWidth / 2} y={geometry.height + 21} textAnchor="middle" className="calcite-geo-ruler-text">
                    {Math.round(wb.rightRailWidth)}
                  </text>
                </>
              )}

              {/* shoulder 左侧凸肩高度刻度 */}
              {wb.shoulderDrop >= 8 && (wb.leftRailWidth > 0 || wb.rightRailWidth > 0) && (
                <>
                  <line x1={-10} y1={0} x2={-10} y2={wb.shoulderDrop} className="calcite-geo-cad-line" />
                  <line x1={-13} y1={0} x2={-7} y2={0} className="calcite-geo-cad-line" />
                  <line x1={-13} y1={wb.shoulderDrop} x2={-7} y2={wb.shoulderDrop} className="calcite-geo-cad-line" />
                  <text x={-14} y={wb.shoulderDrop / 2 + 3} textAnchor="end" className="calcite-geo-ruler-text">
                    {Math.round(wb.shoulderDrop)}
                  </text>
                </>
              )}
            </g>
          ) : showCoordinates ? (
            <g className="calcite-geo-ruler">
              {Array.from({ length: geometry.cols }, (_, col) => (
                <text
                  key={`rx-${col}`}
                  x={(col + 0.5) * geometry.cellSize}
                  y={-6}
                  textAnchor="middle"
                  className="calcite-geo-ruler-text"
                >
                  {col}
                </text>
              ))}
              {Array.from({ length: geometry.rows }, (_, row) => (
                <text
                  key={`ry-${row}`}
                  x={-8}
                  y={(row + 0.5) * geometry.cellSize + 3}
                  textAnchor="end"
                  className="calcite-geo-ruler-text"
                >
                  {row}
                </text>
              ))}
            </g>
          ) : null}
        </g>
      )}

      {/* 3. 统一主卡轮廓描边 */}
      <path d={mainOutlinePath} className="calcite-geo-stroke" />

      {/* 3.5 舞台悬停部件联动高亮（边 / 肩部 / 顶点） */}
      {highlightedEdges.map((edge) => (
        <line
          key={`hl-edge-${edge.index}`}
          x1={edge.ax}
          y1={edge.ay}
          x2={edge.bx}
          y2={edge.by}
          className="calcite-geo-stage-edge-highlight"
        />
      ))}
      {highlightedVertex && (
        <circle
          cx={highlightedVertex.x}
          cy={highlightedVertex.y}
          r={6}
          className="calcite-geo-stage-vertex-highlight"
        />
      )}

      {/* 4. 运行态流光：沿主轮廓全周长匀速奔跑 */}
      {!isClay && runState === "running" && (
        <path
          d={mainOutlinePath}
          pathLength={100}
          className="calcite-geo-shimmer"
        />
      )}
    </svg>
  );
}
