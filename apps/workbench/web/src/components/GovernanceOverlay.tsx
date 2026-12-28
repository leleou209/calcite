/**
 * G21 · 画布治理叠加层（只读）。
 *
 * 只消费 `flow-graph` 的纯投影：
 *  - 实色外框 = 显式直属成员（ownerCommanderId / parentCommanderId）；
 *  - 琥珀虚线 = 旧图推断提示（待确认，绝不当作已授权辖区）；
 *  - 紫色虚线 = 管理线；灰色点线 = 工作边（默认不画，避免覆盖原画布边）；
 *  - 图例同时给文字与颜色，不靠颜色单独传达含义。
 *
 * G22 才接线到 FlowCanvas；本组件不修改任何现有画布行为，也不写回拓扑。
 */
import { useMemo } from "react";
import { useViewport } from "@xyflow/react";
import type { LayoutEntry, Prefab, Topology } from "../types.ts";
import type { LiveCommanderState } from "../store/server-truth.ts";
import {
  buildGovernanceOverlayModel,
  type GovernanceInferenceHint,
  type GovernanceLegendItem,
  type GovernanceOwnershipBand,
} from "../lib/flow-graph.ts";
import { resolveNodeSize } from "../lib/canvas-constants.ts";
import { pickLocale, useLocale, type LocaleId } from "../lib/i18n.ts";
import "./governance.css";

/** 叠加层文案的英文映射；中文仍来自 flow-graph 的治理模型。 */
const OVERLAY_LEGEND_LABELS_EN: Record<GovernanceLegendItem["key"], string> = {
  direct: "Direct ownership",
  inferred: "Inference hint · Unconfirmed",
  management: "Management line",
  work: "Work edge",
};

const OVERLAY_RELATION_LABELS_EN: Readonly<Record<string, string>> = Object.freeze({
  监督: "Supervises",
  汇报: "Reports",
  任务: "Task",
  协作: "Collaborate",
  调度: "Dispatches",
  管辖: "Commands",
  服从: "Follows",
  关联: "Linked",
});

function localizeRelationLabel(label: string | undefined, locale: LocaleId): string | undefined {
  if (!label) return label;
  return pickLocale(locale, label, OVERLAY_RELATION_LABELS_EN[label] ?? label);
}

function liveCommanderStatusLabel(status: LiveCommanderState["status"], locale: LocaleId): string {
  switch (status) {
    case "planning":
      return pickLocale(locale, "规划中", "Planning");
    case "working":
      return pickLocale(locale, "执行中", "Working");
    case "waiting":
      return pickLocale(locale, "等待中", "Waiting");
    case "awaiting_review":
      return pickLocale(locale, "待验收", "Review");
    case "blocked":
      return pickLocale(locale, "受阻", "Blocked");
    case "done":
      return pickLocale(locale, "已完成", "Done");
    default:
      return pickLocale(locale, "待命", "Idle");
  }
}

export interface GovernanceOverlayProps {
  topology: Topology;
  layout?: Record<string, LayoutEntry>;
  prefabs?: readonly Prefab[];
  visible?: boolean;
  showLegend?: boolean;
  /** 默认只画管理线；打开后额外用灰色点线标出工作边。 */
  showWorkEdges?: boolean;
  activeCommanderUid?: string | null;
  focusedNodeUid?: string | null;
  /** SW-3：按指挥官节点 uid / commanderId 索引的实时状态，用于在包络顶栏显示活态标签。 */
  liveCommanderStates?: Readonly<Record<string, LiveCommanderState>>;
}

export function GovernanceOverlay({
  topology,
  layout = {},
  prefabs,
  visible = true,
  showLegend = true,
  showWorkEdges = false,
  activeCommanderUid,
  focusedNodeUid,
  liveCommanderStates,
}: GovernanceOverlayProps) {
  const [locale] = useLocale();
  const { x, y, zoom } = useViewport();
  const model = useMemo(
    () => buildGovernanceOverlayModel({ topology, layout, ...(prefabs ? { prefabs } : {}) }),
    [topology, layout, prefabs],
  );

  const positionOf = (uid: string): { x: number; y: number; width: number; height: number } | null => {
    const entry = layout[uid];
    if (!entry) return null;
    const size = resolveNodeSize(entry);
    return { x: entry.x, y: entry.y, width: size.width, height: size.height };
  };
  const centerOf = (uid: string): { x: number; y: number } | null => {
    const position = positionOf(uid);
    if (!position) return null;
    return {
      x: position.x + position.width / 2,
      y: position.y + position.height / 2,
    };
  };

  if (!visible) return null;
  const showWork = showWorkEdges;
  return (
    <>
      <svg className="gov-overlay" aria-hidden="true" data-testid="governance-overlay">
        <g transform={`translate(${x}, ${y}) scale(${zoom})`}>
          {model.bands.map((band) => {
            const liveState =
              liveCommanderStates?.[band.commanderUid] ??
              liveCommanderStates?.[band.commanderId];
            return (
              <GovernanceBandShape
                key={band.commanderUid}
                band={band}
                dimmed={Boolean(activeCommanderUid && activeCommanderUid !== band.commanderUid)}
                liveState={liveState}
                locale={locale}
              />
            );
          })}
          {model.analysis.inferredHints.map((hint) => {
            const position = positionOf(hint.uid);
            if (!position) return null;
            return (
              <InferredHintShape
                key={hint.uid}
                hint={hint}
                locale={locale}
                x={position.x}
                y={position.y}
                width={position.width}
                height={position.height}
              />
            );
          })}
          {model.analysis.edges.map((edge) => {
            if (!edge.enabled) return null;
            if (edge.role === "work" && !showWork) return null;
            const from = centerOf(edge.sourceUid);
            const to = centerOf(edge.targetUid);
            if (!from || !to) return null;
            return (
              <g key={edge.edgeId} className={`gov-edge gov-edge-${edge.role}`}>
                <line
                  x1={from.x}
                  y1={from.y}
                  x2={to.x}
                  y2={to.y}
                  className={`gov-edge-line gov-edge-line-${edge.role}`}
                />
                {edge.relationLabel ? (
                  <text
                    x={(from.x + to.x) / 2}
                    y={(from.y + to.y) / 2 - 5}
                    className="gov-edge-label"
                    textAnchor="middle"
                  >
                    {localizeRelationLabel(edge.relationLabel, locale)}
                  </text>
                ) : null}
              </g>
            );
          })}
          {focusedNodeUid ? (() => {
            const position = positionOf(focusedNodeUid);
            if (!position) return null;
            return (
              <rect
                x={position.x - 6}
                y={position.y - 6}
                width={position.width + 12}
                height={position.height + 12}
                rx={18}
                className="gov-focus-ring"
              />
            );
          })() : null}
        </g>
      </svg>
      {showLegend ? (
        <div className="gov-overlay-legend" data-testid="governance-overlay-legend">
          <div className="gov-overlay-legend-title">{pickLocale(locale, "治理图例", "Governance Legend")}</div>
          {model.legend.map((item) => (
            <span key={item.key} className={`gov-overlay-legend-item gov-legend-${item.key}`}>
              <i className={item.dashed ? "dashed" : "solid"} style={{ borderColor: item.color }} />
              {pickLocale(locale, item.label, OVERLAY_LEGEND_LABELS_EN[item.key])}
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

function GovernanceBandShape({
  band,
  dimmed,
  liveState,
  locale,
}: {
  band: GovernanceOwnershipBand;
  dimmed: boolean;
  liveState?: LiveCommanderState;
  locale: LocaleId;
}) {
  const points = band.points
    ?.map((point) => `${point.x - band.x},${point.y - band.y}`)
    .join(" ");
  const hasLiveBadge = Boolean(liveState && liveState.status !== "idle");
  const liveStatus = liveState?.status ?? "idle";
  const statusText = hasLiveBadge
    ? `${liveCommanderStatusLabel(liveStatus, locale)}${liveState?.progressLabel ? ` ${liveState.progressLabel}` : ""}`
    : "";
  const isPulsing = liveStatus === "working" || liveStatus === "planning";
  const headerWidth = hasLiveBadge
    ? Math.max(132, band.commanderId.length * 8 + statusText.length * 8 + 56)
    : Math.max(96, band.commanderId.length * 9 + 54);
  return (
    <g
      className={`gov-band${dimmed ? " dimmed" : ""}${hasLiveBadge ? ` is-live status-${liveStatus}` : ""}`}
      data-testid={`governance-band-${band.commanderUid}`}
      data-commander-id={band.commanderId}
      data-live-status={hasLiveBadge ? liveStatus : undefined}
      opacity={dimmed ? 0.32 : 1}
    >
      {points ? (
        <polygon
          points={points}
          transform={`translate(${band.x}, ${band.y})`}
          fill={withAlpha(band.color, 0.075)}
          stroke={withAlpha(band.color, hasLiveBadge && liveStatus === "blocked" ? 0.72 : 0.46)}
          strokeWidth={hasLiveBadge && isPulsing ? 2 : 1.6}
          strokeLinejoin="round"
        />
      ) : null}
      <g transform={`translate(${band.x + 10}, ${band.y + 8})`}>
        <rect
          width={headerWidth}
          height={22}
          rx={7}
          fill={withAlpha(band.color, 0.92)}
        />
        {hasLiveBadge ? (
          <circle
            cx={11}
            cy={11}
            r={3.5}
            className={`gov-band-status-dot gov-band-dot-${liveStatus}${isPulsing ? " is-pulsing" : ""}`}
          />
        ) : null}
        <text x={hasLiveBadge ? 20 : 10} y={15} className="gov-band-label">
          {band.commanderId}
        </text>
        {hasLiveBadge ? (
          <text
            x={headerWidth - 26}
            y={15}
            textAnchor="end"
            className="gov-band-status"
            data-testid={`governance-band-status-${band.commanderUid}`}
          >
            {statusText}
          </text>
        ) : null}
        <text
          x={headerWidth - 9}
          y={15}
          textAnchor="end"
          className="gov-band-count"
        >
          {band.memberUids.length}
        </text>
      </g>
    </g>
  );
}

function InferredHintShape({
  hint,
  locale,
  x,
  y,
  width,
  height,
}: {
  hint: GovernanceInferenceHint;
  locale: LocaleId;
  x: number;
  y: number;
  width: number;
  height: number;
}) {
  const suggestion = hint.suggestedCommanderId ? ` → ${hint.suggestedCommanderId}` : "";
  const label = hint.ambiguous
    ? pickLocale(locale, "归属不唯一 · 待确认", "Ownership ambiguous · Unconfirmed")
    : pickLocale(locale, `待确认${suggestion}`, `Unconfirmed${suggestion}`);
  return (
    <g
      className="gov-inferred-hint"
      data-testid={`governance-inferred-${hint.uid}`}
      data-suggested-commander={hint.suggestedCommanderId ?? ""}
    >
      <rect
        x={x - 4}
        y={y - 4}
        width={width + 8}
        height={height + 8}
        rx={16}
        fill="none"
        stroke="var(--warn, #D97706)"
        strokeWidth={1.6}
        strokeDasharray="6 4"
      />
      <g transform={`translate(${x + 2}, ${y - 20})`}>
        <rect width={hint.ambiguous ? 112 : 128} height={18} rx={6} fill="var(--amber, #B45309)" />
        <text x={8} y={13} className="gov-inferred-label">
          {label}
        </text>
      </g>
    </g>
  );
}

function withAlpha(hex: string, alpha: number): string {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return `rgba(124, 58, 237, ${alpha})`;
  const raw = match[1]!;
  const full =
    raw.length === 3
      ? raw.split("").map((part) => `${part}${part}`).join("")
      : raw;
  const value = Number.parseInt(full, 16);
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
